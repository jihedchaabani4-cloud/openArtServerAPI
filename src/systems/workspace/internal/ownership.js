/**
 * Workspace System Leaf Ownership Port (`internal/ownership.js`)
 *
 * Leaf module (imports ONLY `#shared` and `./errors.js`) so every peer module in
 * `src/systems/workspace/internal/<mod>/**` can assert resource ownership without
 * importing `#identity/tools` (Rule R19) or causing static file cycles (Rule R14).
 *
 * Two seamless operating modes:
 *   1. Host-delegated mode (`apiOpenArt`): `createWorkspaceSystem({ auth: { assertOwns, assertOwnsAny } })`
 *      delegates to the host's single unified ownership registry (`#identity/tools`), keeping
 *      one source of truth across all systems and tests.
 *   2. Standalone mode (external host app): when `auth.assertOwns` is omitted, automatically
 *      resolves against the built-in `_resolvers` map built by `createWorkspaceOwnershipResolvers`.
 */

import { AppError, createLogger } from "#shared";
import { WorkspaceError } from "./errors.js";

const securityLogger = createLogger("workspace:ownership");

const _resolvers = new Map();
let _delegateAssertOwns = null;
let _delegateAssertOwnsAny = null;

/**
 * Configures the workspace ownership port (called by `createWorkspaceSystem` at bootstrap).
 *
 * @param {object} options
 * @param {Record<string, Function>|null} [options.resolvers]
 * @param {Function|null} [options.assertOwns]
 * @param {Function|null} [options.assertOwnsAny]
 */
export function configureWorkspaceOwnership({
    resolvers = undefined,
    assertOwns = undefined,
    assertOwnsAny = undefined,
} = {}) {
    if (resolvers !== undefined) {
        _resolvers.clear();
        if (resolvers && typeof resolvers === "object") {
            for (const [type, fn] of Object.entries(resolvers)) {
                if (typeof fn === "function") {
                    _resolvers.set(type, fn);
                }
            }
        }
    }
    if (assertOwns !== undefined) {
        _delegateAssertOwns = typeof assertOwns === "function" ? assertOwns : null;
    }
    if (assertOwnsAny !== undefined) {
        _delegateAssertOwnsAny = typeof assertOwnsAny === "function" ? assertOwnsAny : null;
    }
}

export function resetWorkspaceOwnershipForTest() {
    _resolvers.clear();
    _delegateAssertOwns = null;
    _delegateAssertOwnsAny = null;
}

/**
 * Asserts that `userId` owns the workspace resource `(resourceType, id)`.
 * Always throws 404 (never 403) when foreign or missing to prevent enumeration.
 */
export async function assertWorkspaceOwns(resourceType, id, userId) {
    if (_delegateAssertOwns) {
        return _delegateAssertOwns(resourceType, id, userId);
    }

    if (!userId) {
        throw new AppError("Authentication required", 401);
    }
    if (!id) {
        throw new AppError("Resource ID is required", 400);
    }

    const resolver = _resolvers.get(resourceType);
    if (!resolver) {
        throw new WorkspaceError(
            "WORKSPACE_OWNERSHIP_NOT_CONFIGURED",
            `No ownership resolver configured for resource type "${resourceType}"`,
            { type: "PROGRAMMER", category: "SERVER_FAULT", statusCode: 500 }
        );
    }

    const owned = await resolver(id, userId, { assertOwns: assertWorkspaceOwns });
    if (!owned) {
        securityLogger.warn(
            { event: "ownership.denied", resourceType, resourceId: id, userId },
            `Ownership check failed for ${resourceType} "${id}" for user "${userId}"`
        );
        throw new AppError("Resource not found", 404);
    }
    return owned;
}

/**
 * Asserts that `userId` owns `id` under at least one of `resourceTypes`.
 */
export async function assertWorkspaceOwnsAny(resourceTypes, id, userId) {
    if (_delegateAssertOwnsAny) {
        return _delegateAssertOwnsAny(resourceTypes, id, userId);
    }

    if (!userId) {
        throw new AppError("Authentication required", 401);
    }
    if (!id) {
        throw new AppError("Reference ID is required", 400);
    }

    for (const type of resourceTypes) {
        try {
            const record = await assertWorkspaceOwns(type, id, userId);
            if (record) return { type, record };
        } catch (err) {
            if (err?.statusCode === 404 || err?.status === 404) {
                continue;
            }
            throw err;
        }
    }

    securityLogger.warn(
        { event: "ownership.denied", resourceTypes, resourceId: id, userId },
        `Ownership check failed for any of [${resourceTypes.join(", ")}] with ID "${id}" for user "${userId}"`
    );
    throw new AppError("Reference not found", 404);
}
