# ADR-0016: Phase 1 — Headless `/v1/*` Developer API Platform & Direct Legacy Cutover

- **Status:** Accepted
- **Date:** 2026-12-17
- **Supersedes / Updates:** Updates `docs/adr/0014-media-peer-modules-and-media-tools-boundary.md` and `docs/adr/0015-assets-module-cleanup-and-canonical-asset-naming.md` (cuts over HTTP gateways from legacy `/api/*` routes to canonical `/v1/*`).

## Context

Previously, `apiOpenArt` exposed a frontend-coupled BFF surface under `/api/*` with inconsistent response envelopes (`{ ok: true }`, `{ status: "success" }`, tRPC `{ result: { data: { json } } }`, raw unwrapped objects), dual `camelCase`/`snake_case` mirrors, 30 duplicate/legacy route aliases (`/api/workflows/*`, `/api/v2/elements/*`, `/api/workspace/bulk-delete`, `/api/auth/wallet/balance`), mandatory `project_id` boilerplate on day-1 API calls, and several live runtime/security bugs:

1. `auth.js` checked cookies before `Authorization: Bearer`, silently falling back to cookie refresh on invalid Bearer tokens.
2. `rateLimit.js` discarded `RateLimiterRes` instead of emitting `RateLimit-Limit`, `RateLimit-Remaining`, and `RateLimit-Reset` headers.
3. `DELETE /api/media/:id` invoked `AssetService.deleteMedia` without an `assetId`, failing with `400` on every call, while `MediaService` dropped `media_type`, `mime_type`, `file_size`, and `metadata`.
4. `CharacterService.deleteCharacter`, `ElementService.deleteElement`, and `ElementMediaService.removeReferenceMedia` lacked `hasInFlightMedia` `409` guards before hard-deleting/unlinking.

To make `apiOpenArt` a standalone, UI-agnostic Headless Developer API Platform that any external app or SDK can consume over HTTP, we cut over Phase 1 core resources directly to `/v1/*`.

## Decision

1. **Unified `/v1` Wire Standard (`src/shared/` & `src/api/v1/`):**
   - **100% `snake_case`** across all `/v1/*` URIs, query params, request bodies, and response JSON (`create_time` -> `created_at`, `is_favorited` -> `favorited`, zero dual camel/snake mirrors).
   - **Disjoint Envelopes:** `{ data }` (`200`/`201`/`202`), `{ data, meta: { limit, has_more, next_cursor } }` for keyset-paginated lists, and `{ error: { type, code, message, param?, details?, retryable, request_id } }` via `src/shared/errors/v1ErrorMapper.js` across 9 coarse `error.type` categories.
   - **Opaque Keyset Cursors & Pure Zod Validation:** `src/shared/utils/cursor.js` (`encodeCursor`, `decodeCursor`, `parsePaginationParams`) and `src/shared/utils/validateSchema.js` (pure Zod v4, zero Express/DB/Redis coupling).
   - **Edge Middleware (`src/api/v1/middleware/`):** `v1Headers` (`X-API-Version: 2026-12-01`, `X-Content-Type-Options: nosniff`), `v1NotFoundHandler`, `v1ErrorHandler` (also branched in `index.js` for pre-router `/v1/*` errors such as malformed JSON `400` and payload-too-large `413`).
   - **Hardened `X-Request-Id`, `auth.js`, and `rateLimit.js`:** Inbound `X-Request-Id` validated against `^[A-Za-z0-9._-]{1,128}$`; explicit `Authorization: Bearer` strictly precedes cookies with zero cookie fallback; `?api_key=` rejected with `401`; `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset` emitted on both `2xx` and `429`.

2. **Optional `project_id` via Auto-Provisioned Default Project (Migration `20261217120000`):**
   - Added `public.project.is_default boolean NOT NULL DEFAULT false`, partial unique index `idx_project_single_default_per_user`, and atomic `SECURITY DEFINER` RPC `public.ensure_default_project(uuid)` (Rule R6 hardened: `REVOKE ALL FROM PUBLIC, anon, authenticated; GRANT EXECUTE TO service_role`).
   - Added `public.media.user_id` (backfilled from `public.project`, `NOT NULL`, FK to `auth.users`), synced `public.create_asset_placeholder_atomic(...)` to persist `media.user_id`, hardened `public.characters.project_id SET NOT NULL`, and added 10 composite keyset cursor indexes.
   - Exported `ensureDefaultProject` and `resolveProjectId` from `#workspace/tools` and injected them via IoC in `src/container.js` into `identity` and `media` (preserving zero circular imports under Rule R14).
   - `DELETE /v1/projects/:id` returns `409 default_project_protected` if `is_default === true`.

3. **Direct Legacy Cutover Across Core Systems (51 `/v1/*` Routes):**
   - **System 5 (`#identity/api` -> `/v1/auth`):** Clean `/v1` `{ data }` / `{ error }` envelopes with `Cache-Control: no-store`; retired `GET /auth/wallet/balance`.
   - **System 6 (`#workspace/api` -> `/v1/projects`, `/v1/folders`, `/v1/trash`):** Sealed to 3 routers (`projectsRouter`, `foldersRouter`, `trashRouter`); retired `workspaceBulkRouter` (`/api/workspace/bulk-delete`), `GET /:projectId/assets`, `POST /:projectId/folders`, and legacy `/trash/*` verbs.
   - **System 4 (`#media/api` -> `/v1/media`, `/v1/assets`, `/v1/characters`, `/v1/elements`):** Sealed to 4 equal peer-module routers (`mediaRouter`, `assetsRouter`, `charactersRouter`, `elementsRouter`) + `createUploadMiddleware`. Retired `mediaIngestRouter`, `workflowsRouter`, `elementRoutes`, and all legacy `/api/workflows/*`, `/api/assets/*`, `/api/characters/*`, and `/api/v2/elements/*` aliases.
   - **System 1 (`#generation/api`):** Retired `workflowsRouter` and `v2WorkflowsRouter`; retained `imagesRouter` and `videoRouter` on `/api/*` until Phase 2 replaces them with unified `/v1/generations`.
   - **Domain & Bug Fixes:** Pure `POST /v1/media` (zero hidden Asset creation), real `DELETE /v1/media/:id` (`409 media_processing` / `409 media_in_use` + orphan storage reap), pure sync `POST /v1/characters` (zero surprise AI billing), `auto_analyze=false` default on `POST /v1/elements`, `hasInFlightMedia` `409` guards on character & element deletion/unlink, and surfaced `was_cover` + `media_reaped` on element media unlink (zero cover auto-promote).

## Consequences

- Every core resource endpoint follows one uniform, developer-first `/v1/*` HTTP contract with opaque cursor pagination and strict tenant ownership (`100%` foreign-refusal `404` coverage in `TEST R4-GENERIC`).
- Zero new Business Systems or top-level directories were added (`Rule R17`); `workflow-engine` was untouched (`Rule R18`); `arch-baseline.json` remains `{}` (`0` violations across `R1–R18`).
- Phase 2 (`/v1/generations`, `/v1/models`, `/v1/wallet`, `/v1/billing`), Phase 3 (API keys + 15 scopes), and Phase 4 (OpenAPI 3.1 + Scalar docs + signed webhooks) layer directly onto `src/api/v1/routes.js`.

## Verification

- `npm run gate` = 100% PASS (`arch-check` 0 violations, `service-catalog.md` fresh, `check-doc-paths` PASS, secrets scan PASS, full `npm test` 100% PASS).
- Live Supabase (`labsArt`) migration `20261217120000_v1_default_project_media_user_and_cursors.sql` applied and verified.
