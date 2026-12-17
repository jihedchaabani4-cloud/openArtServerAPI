import { authClient } from "../db/authClient.js";
import { AppError, setContext, createLogger, envConfig } from "#shared";
import { safeCompareSecret } from "../services/secretComparison.js";
import {
    shouldVerifyTokenLocally,
    verifySupabaseJwt,
    warnUnconfiguredFallbackOnce,
} from "../services/jwtVerifier.js";

const authLogger = createLogger("auth");

/**
 * Exact allowed method + path pairs for internal secret S2S caller (ElementVisionService).
 * Strictly requires INTERNAL_AUTH_ENABLED === "true".
 * Never allows generation, billing, characters or element-write routes.
 */
const INTERNAL_SECRET_ALLOWED_METHOD_PATH_PAIRS = [
    { method: "GET", pattern: /^\/api\/assets\/project-data\/[A-Za-z0-9_-]+$/, route: "/api/assets/project-data/:projectId" },
    { method: "PATCH", pattern: /^\/api\/assets\/[A-Za-z0-9_-]+$/, route: "/api/assets/:id" },
    { method: "GET", pattern: /^\/api\/workflows\/project-data\/[A-Za-z0-9_-]+$/, route: "/api/workflows/project-data/:projectId" },
    { method: "PATCH", pattern: /^\/api\/workflows\/workflows\/[A-Za-z0-9_-]+$/, route: "/api/workflows/workflows/:id" },
];

export const USER_ID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SESSION_AUTH_CONTEXT = Object.freeze({
    type: "session",
    keyId: null,
    keyPrefix: null,
    scopes: ["*"],
});

/**
 * Detects forbidden `api_key` query parameters on both parsed `req.query`
 * and raw `req.originalUrl` / `req.url` query strings.
 */
export function hasApiKeyQueryParam(req) {
    if (req?.query && typeof req.query === "object") {
        for (const key of Object.keys(req.query)) {
            if (key.toLowerCase() === "api_key") {
                return true;
            }
        }
    }

    const rawUrl = req?.originalUrl || req?.url || "";
    if (typeof rawUrl === "string") {
        const qIndex = rawUrl.indexOf("?");
        if (qIndex !== -1) {
            const params = new URLSearchParams(rawUrl.slice(qIndex + 1));
            for (const key of params.keys()) {
                if (key.toLowerCase() === "api_key") {
                    return true;
                }
            }
        }
    }

    return false;
}

export function isInternalSecretAllowedRequest(req) {
    if (!envConfig.internalAuthEnabled) {
        return false;
    }
    const method = req?.method?.toUpperCase();
    const rawPath = (req?.originalUrl || req?.url || req?.path || "").split("?")[0];
    if (!rawPath || typeof rawPath !== "string") return false;

    // Strict regex disallows trailing slash, traversal segments (.. or %2e)
    if (rawPath.length > 1 && rawPath.endsWith("/")) return false;
    if (rawPath.includes("..") || rawPath.toLowerCase().includes("%2e") || rawPath.toLowerCase().includes("%2f")) return false;

    return INTERNAL_SECRET_ALLOWED_METHOD_PATH_PAIRS.some(
        (pair) => pair.method === method && pair.pattern.test(rawPath)
    );
}

export function isInternalSecretAllowedRoute(rawPath, method = "GET") {
    return isInternalSecretAllowedRequest({ method, path: rawPath, originalUrl: rawPath });
}

async function verifyAccessToken(token, path) {
    if (!token) return null;

    if (shouldVerifyTokenLocally(token)) {
        const verification = await verifySupabaseJwt(token);
        if (verification.valid) {
            return verification.user;
        }
        authLogger.debug(
            { event: "auth.jwt_rejected", path, reason: verification.reason },
            "Local JWT verification rejected access token"
        );
        return null;
    }

    warnUnconfiguredFallbackOnce();
    const { data, error } = await authClient.getUser(token);
    if (!error && data?.user) {
        return data.user;
    }
    return null;
}

function attachAuthenticatedSession(req, user) {
    req.user = {
        id: user.id,
        email: user.email ?? null,
        role: user.role ?? null,
        app_metadata: user.app_metadata ?? {},
        user_metadata: user.user_metadata ?? {},
    };
    req.auth = {
        type: SESSION_AUTH_CONTEXT.type,
        keyId: SESSION_AUTH_CONTEXT.keyId,
        keyPrefix: SESSION_AUTH_CONTEXT.keyPrefix,
        scopes: [...SESSION_AUTH_CONTEXT.scopes],
    };
    setContext({ userId: user.id });
}

/**
 * Middleware to strictly authenticate users using Supabase Auth.
 * Blocks the request with 401 Unauthorized if token is missing or invalid.
 *
 * Security invariants:
 * - `?api_key=` query parameters are ALWAYS rejected immediately with 401 (`api_key_in_query_forbidden`).
 * - Explicit `Authorization` header takes strict precedence over ambient cookies;
 *   if an explicit `Authorization` header is present and fails verification, return 401 immediately
 *   with ZERO cookie fallback or cookie refresh.
 * - Cookies are ONLY inspected when NO `Authorization` header is present.
 */
export const requireAuth = async (req, res, next) => {
    // Reject API keys passed in query strings immediately (URLs leak into logs/proxies)
    if (hasApiKeyQueryParam(req)) {
        authLogger.warn(
            { event: "auth.api_key_in_query_rejected", path: req?.path },
            "Rejected request carrying api_key query parameter"
        );
        return next(
            new AppError(
                "api_key_in_query_forbidden",
                "API keys must not be passed in query parameters. Use the Authorization header.",
                { statusCode: 401, category: "USER_FAULT" }
            )
        );
    }

    // If request has already been authenticated (e.g. by index.js pre-parser), short-circuit
    if (req.user?.id) {
        if (!req.auth) {
            req.auth = {
                type: SESSION_AUTH_CONTEXT.type,
                keyId: SESSION_AUTH_CONTEXT.keyId,
                keyPrefix: SESSION_AUTH_CONTEXT.keyPrefix,
                scopes: [...SESSION_AUTH_CONTEXT.scopes],
            };
        }
        setContext({ userId: req.user.id });
        return next();
    }

    // S2S internal secret check:
    // Only processed if INTERNAL_AUTH_ENABLED === "true" and secret header is provided.
    const internalSecret = req.headers?.["x-internal-secret"];
    if (envConfig.internalAuthEnabled && internalSecret) {
        const method = req?.method?.toUpperCase();
        const rawPath = (req?.originalUrl || req?.url || req?.path || "").split("?")[0];
        const isPathClean = !(
            (rawPath.length > 1 && rawPath.endsWith("/")) ||
            rawPath.includes("..") ||
            rawPath.toLowerCase().includes("%2e") ||
            rawPath.toLowerCase().includes("%2f")
        );

        const matchedPair = isPathClean
            ? INTERNAL_SECRET_ALLOWED_METHOD_PATH_PAIRS.find(
                  (pair) => pair.method === method && pair.pattern.test(rawPath)
              )
            : null;

        if (!matchedPair) {
            authLogger.warn(
                { event: "auth.internal_secret_rejected", reason: "not_allowed", method, route: rawPath },
                "Internal secret rejected: method or path not allowed"
            );
        } else if (!safeCompareSecret(internalSecret, envConfig.internalSecret)) {
            authLogger.warn(
                { event: "auth.internal_secret_rejected", reason: "bad_secret", method, route: matchedPair.route },
                "Internal secret rejected: invalid secret"
            );
        } else {
            const headerUserId = req.headers?.["x-user-id"];
            if (typeof headerUserId === "string" && USER_ID_REGEX.test(headerUserId)) {
                req.user = { id: headerUserId };
                req.auth = { type: "internal", keyId: null, keyPrefix: null, scopes: ["*"] };
                setContext({ userId: headerUserId });
                authLogger.info(
                    { event: "auth.internal_secret_used", route: matchedPair.route, method, userId: headerUserId },
                    "Internal secret authentication accepted"
                );
                return next();
            } else {
                authLogger.warn(
                    { event: "auth.internal_secret_rejected", reason: "invalid_user_id", method, route: matchedPair.route },
                    "Internal secret rejected: invalid user id format"
                );
            }
        }
    }

    try {
        // ── 1. Explicit Authorization header ALWAYS takes precedence over cookies ──
        const rawAuthHeader = req.headers?.authorization ?? req.headers?.Authorization;
        if (typeof rawAuthHeader === "string") {
            const trimmedHeader = rawAuthHeader.trim();
            if (!trimmedHeader.toLowerCase().startsWith("bearer ")) {
                authLogger.warn(
                    { event: "auth.failed", path: req.path, reason: "malformed_authorization_header" },
                    "Rejecting malformed Authorization header without cookie fallback"
                );
                return next(
                    new AppError("invalid_token", "Invalid or malformed Authorization header.", {
                        statusCode: 401,
                        category: "USER_FAULT",
                    })
                );
            }

            const bearerToken = trimmedHeader.slice(7).trim();
            if (!bearerToken) {
                authLogger.warn(
                    { event: "auth.failed", path: req.path, reason: "empty_bearer_token" },
                    "Rejecting empty Bearer token without cookie fallback"
                );
                return next(
                    new AppError("invalid_token", "Invalid or expired authentication token.", {
                        statusCode: 401,
                        category: "USER_FAULT",
                    })
                );
            }

            const bearerUser = await verifyAccessToken(bearerToken, req.path);
            if (!bearerUser) {
                authLogger.warn(
                    { event: "auth.failed", path: req.path, reason: "invalid_bearer_token" },
                    "Invalid or expired Bearer token; refusing cookie fallback"
                );
                return next(
                    new AppError("invalid_token", "Invalid or expired authentication token.", {
                        statusCode: 401,
                        category: "USER_FAULT",
                    })
                );
            }

            attachAuthenticatedSession(req, bearerUser);
            authLogger.debug({ event: "auth.verified", userId: bearerUser.id }, `User ${bearerUser.id} authenticated`);
            return next();
        }

        // ── 2. Ambient cookies are ONLY inspected when NO Authorization header is present ──
        const cookieToken = req.cookies?.access_token;
        const refreshToken = req.cookies?.refresh_token;

        if (!cookieToken && !refreshToken) {
            authLogger.debug({ event: "auth.failed", path: req.path }, "Rejecting because no tokens found in cookies or headers");
            return next(new AppError("unauthorized", "Authentication required. Please log in.", { statusCode: 401, category: "USER_FAULT" }));
        }

        let user = null;

        if (cookieToken) {
            user = await verifyAccessToken(cookieToken, req.path);
        }

        // If cookie access token is missing or expired, try to refresh cookie session
        if (!user && refreshToken) {
            const { data: refreshData, error: refreshError } = await authClient.refreshSession(refreshToken);

            if (refreshError || !refreshData?.session) {
                res.clearCookie("access_token");
                res.clearCookie("refresh_token");
                return next(new AppError("session_expired", "Session expired. Please log in again.", { statusCode: 401, category: "USER_FAULT" }));
            }

            user = refreshData.user;

            res.cookie("access_token", refreshData.session.access_token, {
                httpOnly: true,
                secure: envConfig.isProduction,
                sameSite: "Lax",
                maxAge: 3600 * 1000, // 1 hour
            });

            res.cookie("refresh_token", refreshData.session.refresh_token, {
                httpOnly: true,
                secure: envConfig.isProduction,
                sameSite: "Lax",
                maxAge: 30 * 24 * 3600 * 1000, // 30 days
            });
        }

        if (!user) {
            authLogger.warn({ event: "auth.failed", path: req.path }, "Invalid or expired authentication token");
            return next(new AppError("invalid_token", "Invalid or expired authentication token.", { statusCode: 401, category: "USER_FAULT" }));
        }

        attachAuthenticatedSession(req, user);
        authLogger.debug({ event: "auth.verified", userId: user.id }, `User ${user.id} authenticated`);
        next();
    } catch (err) {
        authLogger.error({ event: "auth.failed", err }, `Authentication process failed: ${err.message}`);
        next(new AppError("Authentication process failed", 500));
    }
};
