import "dotenv/config";
import express from "express";
import cors from "cors";
import cookieParser from "cookie-parser";
import {
    requestLogger,
    createLogger,
    LogErrorCodes,
    envConfig,
} from "#shared";
import { waitForRedis, waitForRateLimitRedis } from "#shared/redis";
import { requireAuth, rateLimit } from "#identity/tools";
import apiRouter from "./src/api/routes.js";
import v1Router from "./src/api/v1/routes.js";
import { v1NotFoundHandler, v1ErrorHandler } from "./src/api/v1/middleware/v1ErrorHandler.js";
import healthRouter from "./src/api/probes/health.js";
import readyRouter from "./src/api/probes/ready.js";
import "./src/container.js";

const systemLogger = createLogger("system");

const app = express();
const PORT = envConfig.port;

// ── Proxy Trust Configuration ────────────────────────────────
// Configurable via TRUST_PROXY env var; defaults safe to false (direct connection).
// When behind a reverse proxy (e.g. AWS ALB, Nginx, Cloudflare), set TRUST_PROXY=1.
const isProd = envConfig.isProduction;
const isStagingOrProd = isProd || envConfig.isStaging;

if (envConfig.trustProxy !== undefined && envConfig.trustProxy !== "") {
    const rawTrust = envConfig.trustProxy;
    if (rawTrust === "true") app.set("trust proxy", true);
    else if (rawTrust === "false") app.set("trust proxy", false);
    else if (!isNaN(Number(rawTrust))) app.set("trust proxy", Number(rawTrust));
    else app.set("trust proxy", rawTrust);
} else {
    app.set("trust proxy", false);
    if (isProd) {
        systemLogger.warn({
            event: "boot.warning",
            trustProxy: false,
        }, "TRUST_PROXY is unset in production: all clients will share one rate-limit bucket if behind a proxy");
    }
}

if (isStagingOrProd) {
    systemLogger.info({
        event: "boot.config",
        effectiveTrustProxy: app.get("trust proxy"),
    }, `Server proxy trust configured: ${app.get("trust proxy")}`);
}

// ── Middleware ──────────────────────────────────────────────
const allowedOrigins = [
    envConfig.frontendUrl ? envConfig.frontendUrl.replace(/\/$/, '') : null,
    ...(!isProd ? [
        "http://localhost:3000",
        "http://127.0.0.1:3000",
        "http://localhost:3001", // In case Next.js moved to 3001
        "http://127.0.0.1:3001",
    ] : []),
].filter(Boolean);

app.use(
    cors({
        origin: (origin, callback) => {
            if (!origin || allowedOrigins.includes(origin)) {
                callback(null, true);
            } else {
                callback(new Error('Not allowed by CORS'));
            }
        },
        methods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
        allowedHeaders: ["Authorization", "Content-Type", "Idempotency-Key", "X-Request-Id"],
        exposedHeaders: [
            "X-Request-Id",
            "X-API-Version",
            "RateLimit-Limit",
            "RateLimit-Remaining",
            "RateLimit-Reset",
            "Retry-After",
            "Idempotency-Replayed",
        ],
        credentials: true,
    })
);
// Billing webhook raw body parser MUST be mounted before any JSON parser
app.use("/v1/billing/webhooks/lemonsqueezy", express.raw({ type: "application/json", limit: "1mb" }));

// Cookie parser (lightweight header parsing only, zero body buffering, needed for JWT auth)
app.use(cookieParser());
app.use(requestLogger());

// Defense-in-depth: Ensure all responses have nosniff to prevent MIME type sniffing attacks
app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    next();
});

// ── Body Size Parsers: Scoped 30MB for base64/media ingestion, Global 1MB for all others ──
const scopedJsonParser = express.json({ limit: "30mb" });
const scopedUrlencodedParser = express.urlencoded({ extended: true, limit: "30mb" });
const globalJsonParser = express.json({ limit: "1mb" });
const globalUrlencodedParser = express.urlencoded({ extended: true, limit: "1mb" });
const scopedLargeBodyLimiter = rateLimit("scopedLargeBodyIp");

export function normalizeRoutePath(rawPath) {
    if (!rawPath || typeof rawPath !== "string") return "/";
    let p = rawPath.split("?")[0].split("#")[0];
    try {
        p = decodeURIComponent(p);
    } catch {
        // Fallback to raw if decodeURIComponent fails
    }
    // Collapse consecutive slashes
    p = p.replace(/\/+/g, "/");
    // Lowercase
    p = p.toLowerCase();
    // Strip trailing slash if path is longer than 1 char
    if (p.length > 1 && p.endsWith("/")) {
        p = p.replace(/\/+$/, "");
    }
    return p;
}

const EXACT_LARGE_BODY_ROUTES = new Set([
    "/v1/media",
    "/v1/assets",
    "/v1/characters",
    "/v1/elements",
]);

const PARAM_LARGE_BODY_ROUTES = [
    /^\/v1\/assets\/[^/]+\/versions$/,
    /^\/v1\/characters\/[^/]+\/media$/,
    /^\/v1\/elements\/[^/]+\/media$/,
];

export function isScopedLargeBodyRoute(path) {
    if (!path) return false;
    const normalized = normalizeRoutePath(path);
    if (EXACT_LARGE_BODY_ROUTES.has(normalized)) return true;
    for (const pattern of PARAM_LARGE_BODY_ROUTES) {
        if (pattern.test(normalized)) return true;
    }
    return false;
}

app.use((req, res, next) => {
    const rawPath = req.originalUrl?.split("?")[0] || req.path;
    const normalized = normalizeRoutePath(rawPath);
    if (normalized === "/v1/billing/webhooks/lemonsqueezy") {
        return next();
    }
    if (isScopedLargeBodyRoute(rawPath)) {
        // Enforce IP rate limiting and authentication BEFORE buffering/parsing 30MB payload
        return scopedLargeBodyLimiter(req, res, (limiterErr) => {
            if (limiterErr) return next(limiterErr);
            requireAuth(req, res, (authErr) => {
                if (authErr) return next(authErr);
                scopedJsonParser(req, res, (jsonErr) => {
                    if (jsonErr) return next(jsonErr);
                    scopedUrlencodedParser(req, res, next);
                });
            });
        });
    }

    // Global 1MB parser for standard routes
    globalJsonParser(req, res, (err) => {
        if (err) return next(err);
        globalUrlencodedParser(req, res, next);
    });
});

// ── Routes ──────────────────────────────────────────────────
app.use("/health", healthRouter);
app.use("/ready", readyRouter);
app.use("/v1", v1Router);
app.use("/api", apiRouter);

function isV1Path(req) {
    const raw = req?.originalUrl || req?.url || req?.path || "";
    const normalized = normalizeRoutePath(raw);
    return normalized === "/v1" || normalized.startsWith("/v1/");
}

// ── 404 handler ─────────────────────────────────────────────
app.use((req, res, next) => {
    if (isV1Path(req)) {
        return v1NotFoundHandler(req, res, next);
    }
    return res.status(404).json({ ok: false, message: "Route not found" });
});

// ── Global error handler ─────────────────────────────────────
app.use((err, req, res, next) => {
    if (isV1Path(req)) {
        return v1ErrorHandler(err, req, res, next);
    }
    // 413 Payload Too Large / Multer LIMIT_FILE_SIZE handling
    if (err.type === "entity.too.large" || err.statusCode === 413 || err.status === 413 || err.code === "LIMIT_FILE_SIZE") {
        return res.status(413).json({
            ok: false,
            code: "PAYLOAD_TOO_LARGE",
            message: err.code === "LIMIT_FILE_SIZE" ? "Uploaded file exceeds maximum allowed size" : "Request payload exceeds allowed limit",
        });
    }

    const statusCode = err.statusCode || 500;

    // An in-flight-cap / rate-limit 503 is an intentional public contract (the
    // client is told to retry after a delay). Every other 5xx is unexpected:
    // its internals must be logged server-side but masked from the client.
    const intentionalRetry = statusCode === 503 && (err.retryAfter || err.code === "SERVICE_UNAVAILABLE");
    const isUnexpectedInternal = statusCode >= 500 && !intentionalRetry;
    const publicMessage = isUnexpectedInternal
        ? "Internal server error"
        : (err.message || "Internal Server Error");
    const errorCode = isUnexpectedInternal
        ? "INTERNAL_ERROR"
        : (err.code || (statusCode >= 500 ? LogErrorCodes.INTERNAL_UNEXPECTED_ERROR : "REQUEST_ERROR"));

    // 503 Service Unavailable / In-Flight Memory Cap with Retry-After
    if (statusCode === 503 && (err.retryAfter || err.code === "SERVICE_UNAVAILABLE")) {
        res.setHeader("Retry-After", String(err.retryAfter || 5));
    }

    if (statusCode >= 500) {
        systemLogger.error({
            event: "http.error",
            errorCode,
            statusCode,
            err,
        }, `${statusCode} - ${err.message}`);
    } else {
        systemLogger.warn({
            event: "http.warning",
            errorCode,
            statusCode,
            err: { message: err.message, code: errorCode },
        }, `${statusCode} - ${err.message}`);
    }

    res.status(statusCode).json({
        ok: false,
        status: err.status || 'error',
        errorCode,
        message: publicMessage,
    });
});

// ── Start server ─────────────────────────────────────────────
if (!envConfig.isTest) {
    const isRedisLimiter = (envConfig.rateLimitStore || "").trim().toLowerCase() === "redis";
    systemLogger.info(
        { event: "boot.redis_wait", rateLimitStore: isRedisLimiter ? "redis" : "memory" },
        isRedisLimiter
            ? "Waiting for queue and rate-limit Redis connections to become ready..."
            : "Waiting for queue Redis connection to become ready..."
    );

    const [queueRedisReady, rateLimitRedisReady] = await Promise.all([
        waitForRedis(5000),
        isRedisLimiter ? waitForRateLimitRedis(5000) : Promise.resolve(true),
    ]);

    if (!queueRedisReady || !rateLimitRedisReady) {
        systemLogger.warn(
            {
                event: "boot.redis_wait_timeout",
                queueRedisReady,
                ...(isRedisLimiter ? { rateLimitRedisReady } : {}),
            },
            "Redis readiness wait timed out during startup; proceeding with server start"
        );
    }

    app.listen(PORT, () => {
        const appName = envConfig.appName;
        systemLogger.info({ port: PORT, appName }, `${appName} API running on http://localhost:${PORT}`);
    });
}

export default app;
