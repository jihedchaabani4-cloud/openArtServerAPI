/**
 * Workspace System HTTP Auth & Rate-Limit Port (`internal/httpAuth.js`)
 *
 * Isolates `public/api.js` from `#identity/tools` (Rule R19) while preserving:
 *   1. Static Express router exports in `public/api.js` (`projectsRouter`, `foldersRouter`, etc.)
 *   2. Exact middleware function names (`requireAuth` and `rateLimit`) so `scripts/dump-routes.js`
 *      accurately detects auth and rate-limiting metadata on every mounted route.
 *   3. Cached per-policy rateLimit middleware (keyed by factory identity) compatible with
 *      per-request dynamic test limiter overrides (`setLimiterForTest`).
 *   4. Fail-closed `500 WORKSPACE_AUTH_NOT_CONFIGURED` if a host mounts workspace routers
 *      without calling `createWorkspaceSystem({ auth })`.
 */

import { WorkspaceError } from "./errors.js";

let _configured = false;
let _requireAuth = null;
let _rateLimitFactory = null;

/**
 * Configures HTTP auth and rate-limit middleware ports at bootstrap (`createWorkspaceSystem`).
 *
 * @param {object} options
 * @param {Function} options.requireAuth - Express `(req, res, next)` auth middleware
 * @param {Function|null} [options.rateLimit=null] - Express `(policy) => (req, res, next)` factory, or `null` to disable rate-limiting in standalone Redis-free hosts
 */
export function configureWorkspaceHttpAuth({ requireAuth, rateLimit = null } = {}) {
    if (typeof requireAuth !== "function") {
        throw new WorkspaceError(
            "WORKSPACE_AUTH_CONFIGURATION_ERROR",
            "configureWorkspaceHttpAuth requires a requireAuth middleware function",
            { type: "PROGRAMMER", category: "SERVER_FAULT", statusCode: 500 }
        );
    }
    _requireAuth = requireAuth;
    _rateLimitFactory = typeof rateLimit === "function" ? rateLimit : null;
    _configured = true;
}

export function resetWorkspaceHttpAuthForTest() {
    _configured = false;
    _requireAuth = null;
    _rateLimitFactory = null;
}

/**
 * Named Express auth middleware delegating to the host-injected `requireAuth` port.
 */
export function requireAuth(req, res, next) {
    if (!_configured || typeof _requireAuth !== "function") {
        return next(
            new WorkspaceError(
                "WORKSPACE_AUTH_NOT_CONFIGURED",
                "Workspace auth middleware is not configured. Call createWorkspaceSystem({ auth }) at bootstrap.",
                { type: "PROGRAMMER", category: "SERVER_FAULT", statusCode: 500 }
            )
        );
    }
    return _requireAuth(req, res, next);
}

/**
 * Returns a named Express rate-limit middleware delegating lazily to the host-injected
 * `rateLimit(policy)` factory (cached per factory identity to avoid per-request churn).
 *
 * @param {string|object} policy
 */
export function rateLimit(policy) {
    let cachedFactory = null;
    let cachedMiddleware = null;

    return function rateLimit(req, res, next) {
        if (!_configured) {
            return next(
                new WorkspaceError(
                    "WORKSPACE_AUTH_NOT_CONFIGURED",
                    "Workspace rate-limit middleware is not configured. Call createWorkspaceSystem({ auth }) at bootstrap.",
                    { type: "PROGRAMMER", category: "SERVER_FAULT", statusCode: 500 }
                )
            );
        }

        if (_rateLimitFactory === null) {
            return next();
        }

        if (cachedFactory !== _rateLimitFactory || typeof cachedMiddleware !== "function") {
            cachedFactory = _rateLimitFactory;
            cachedMiddleware = _rateLimitFactory(policy);
        }

        return cachedMiddleware(req, res, next);
    };
}
