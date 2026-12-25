# ADR-0017: Phase 2 â€” Unified Async `/v1/generations`, 24h Idempotency, `/v1/models`, `/v1/wallet` & `/v1/billing`

- **Status:** Accepted
- **Date:** 2026-12-18
- **Supersedes / Updates:** Builds directly on `docs/adr/0016-v1-headless-api-platform-phase1.md`, completing the direct cutover of all business API routes from legacy `/api/*` onto canonical `/v1/*`.

## Context

After Phase 1 migrated core entity & workspace endpoints onto `/v1/*`, three remaining systems still ran on legacy `/api/*` surfaces with significant gaps:

1. **Fragmented Generation Intake & Unwired Two-Phase Billing:** Legacy `/api/images/*` and `/api/video/generated` created placeholder `assets`/`media` rows *before* checking credit balance (leaving dead `status: "saved"` orphan rows and returning `200 OK` `{ needsCredits: true }`), lacked a durable `public.generations` job table, and `WorkflowDispatchService` / `useCaseWorker` never invoked `calculateCost`, `reserveCredits`, `extendHold`, `settleCredits`, or `rollbackCredits` on V3 dispatches.
2. **No HTTP Idempotency:** Retrying a generation or checkout request on a network drop risked duplicate jobs or duplicate checkout sessions.
3. **Legacy Models & Billing Surfaces:** `/api/models` returned 3x duplicated `grouped`/`byTask` blobs, exposed deprecated `/:key/:operation/*` aliases, dumped all 96 model keys on 404, and lacked JSON Schema Draft 2020-12 output; `/api/payments/history` crashed at runtime calling `.filter(...)` on `{ transactions, nextCursor }`; `/api/wallet` exposed a legacy `/price` endpoint and omitted active `held_credits`.

## Decision

1. **Durable `public.generations` Table & Wallet Hold Indexes (Migration `20261218000000`):**
   - Created `public.generations` (exclusive System 1 owner via `src/systems/generation/internal/db/GenerationRepository.js`, Stage 1 & Rule R6 RLS locked to `service_role` only) with composite keyset cursor indexes, FK indexes, and `UNIQUE (user_id, idempotency_key)` for DB-level idempotency defense-in-depth. <!-- no-check -->
   - Added `idx_transactions_wallet_cursor` and partial index `idx_transactions_wallet_pending_debits` on `public.transactions` for O(log n) `held_credits` calculation.

2. **Stripe-Grade 24h `Idempotency-Key` (`#shared/redis` & `src/api/v1/middleware/idempotency.js`):**
   - Implemented pure 2-phase atomic Redis store (`SET NX EX 60` -> `EX 86400` on `2xx`; immediate `DEL` on `4xx`/`5xx` including `402` so callers can top up and safely retry with the same key) with sorted-key SHA-256 request payload fingerprinting.
   - Kept exclusively in `#shared/redis` (never imported from `#shared/index.js`), leaving System 7 (`workflow-engine`) 100% Redis-free (`Rule R18`).
   - Returns `422 idempotency_key_reused_with_different_payload` on payload mismatch, `409 idempotency_request_in_progress` + `Retry-After: 1` while in-flight, and `Idempotency-Replayed: true` on cached `2xx` replay.

3. **Unified Async `/v1/generations` & Real Two-Phase Billing Settlement (System 1: `generation`):**
   - Sealed `#generation/api` to `generationsRouter` (`POST /v1/generations` -> `202 Accepted` + `Location`, `GET /v1/generations`, `GET /v1/generations/:id` + `Cache-Control: no-store` + `Retry-After: 2` while in-flight, `POST /v1/generations/:id/cancel`), retiring `imagesRouter` and `videoRouter`.
   - Enforced **hold-first billing** in `GenerationV1Service`: computes cost via `#workflow-engine/tools.calculateCost()` and calls `#billing/tools.reserveCredits()` *before* creating any `assets`, `media`, or `generations` rows (`402 insufficient_credits` with `{ required_credits, available_credits, shortfall_credits, currency }` and zero orphan rows).
   - Wired real two-phase billing lifecycle in `useCaseWorker.js`: marks `processing`, runs 4-minute `.unref()` `extendHold` heartbeat, calls `settleCredits` + `markSucceeded` on completion, and `rollbackCredits` + `markMediaFailed` + `markFailed` on execution error or worker crash (with `FailedOpsService` fallback), without modifying a single line in `src/systems/workflow-engine/**` (`Rule R18`). <!-- no-check -->

4. **Models Discovery `/v1/models` (System 2: `models`):**
   - Added pure `src/systems/models/internal/schema/jsonSchemaMapper.js` emitting standard JSON Schema Draft 2020-12 (`$schema`, `properties`, `required`, `allOf` conditional `if`/`then` rules, `x-openart-resource-types`, zero provider leaks).
   - Sealed `#models/api` to 4 canonical endpoints (`GET /v1/models` with 3-axis filters + cursor pagination + `Cache-Control`/`ETag`/`304`, `GET /v1/models/:key`, `GET /v1/models/:key/schema`, `POST /v1/models/:key/estimate`), dropping `/:key/:operation/*`, `/:key/estimate-price`, `grouped`, `byTask`, and `available[]`.

5. **Wallet & Billing `/v1/wallet` & `/v1/billing` (System 3: `billing`):**
   - Sealed `#billing/api` to `walletRouter` (`GET /v1/wallet` with `available_credits` + `held_credits`, `GET /v1/wallet/transactions`, `GET /v1/wallet/transactions/:id`; dropped `/balance` and `/price`) and `billingRouter` (`GET /v1/billing/packages`, `POST /v1/billing/checkout` `201` with `Idempotency-Key`, `GET /v1/billing/purchases` fixing the `.filter` runtime bug via SQL-filtered pagination, `POST /v1/billing/webhooks/lemonsqueezy` with raw Buffer HMAC-SHA256 verification mounted before JSON parsing in `index.js`).

6. **Complete Legacy `/api/*` Retirement:**
   - Reduced `src/api/routes.js` to infrastructure probes (`/health`, `/ready`) only; 100% of business routes now live on `/v1/*`. <!-- no-check -->

## Consequences

- `apiOpenArt` exposes a complete, uniform, 100% `snake_case` `/v1/*` Headless Developer API across all 6 HTTP-facing Business Systems with zero legacy business routes remaining on `/api/*`.
- `src/systems/workflow-engine/**` remains 100% pure (`Rule R18`); `arch-baseline.json` stays `{}` (`0` violations across `R1â€“R18`).

## Verification

- `npm run gate` = 100% PASS (`arch-check` 0 violations, `service-catalog.md` synced, `check-doc-paths` PASS, secrets scan PASS, full `npm test` 100% PASS).
- Live Supabase (`labsArt`) migration `20261218000000_v1_generations_table_and_indexes.sql` applied and verified via linked Supabase CLI.
