# ADR-0018: V1 Domain Consolidation and Dormant Billing System

**Status:** accepted

During the headless `/v1` API consolidation we made three deliberate architectural boundary decisions so the core domain stays clean, uniform, and easy to evolve before re-enabling monetization:

1. **Dormant Billing System (`src/systems/billing/`):** System 3 (`billing`) remains intact in the repository with its unit tests and Supabase schema untouched, but is completely unwired from HTTP routes (`/v1/wallet`, `/v1/billing`), `worker.js`, `src/container.js`, `identity`, `media`, and `generation`. All active systems operate as if credits, holds, settlements, and rollbacks do not exist; only static `pricing` metadata remains inside System 2 (`models`). Stale `processing` media recovery (`sweepStalePlaceholders`) runs directly in the generation worker without any billing coupling. <!-- no-check -->
2. **Single Async Generation Entry Point (`POST /v1/generations`):** All asynchronous AI generationâ€”including `character_sheet`â€”enters exclusively through `POST /v1/generations`. The duplicate `POST /v1/characters/:id/generate-sheet` route and `CharacterGenerationService` are removed, eliminating System 4 (`media`) coupling to BullMQ queue dispatch (`WorkflowDispatchService`) and fixing broken `/v1/generations/:id` poll URLs. Synchronous Vision LLM metadata enrichment (`POST /v1/elements/:id/analyze`) stays on `elements`.
3. **Asset-Only Trash & Legacy Retirement:** `/v1/trash` (`TrashService`) is strictly scoped to `Asset` soft-deletes (`assets.deleted_at`); `Character`, `Element`, `Folder`, and raw `Media` delete permanently immediately. Legacy `/api` mounting (`src/api/routes.js`) and all unmounted pre-`/v1` controllers/services (`ProjectReadService`, `GenerationService`, `GenerationRequestService`, `AssetUploadService`, `promptBuilderProService`, and legacy controller handlers) are deleted so `src/api/v1/routes.js` is the sole Main API Router alongside root `/health` and `/ready`. <!-- no-check -->

## Considered Options

- **Delete `src/systems/billing/` and drop Supabase wallet tables:** Rejected because monetization will be re-enabled on top of the cleaned architecture; preserving the isolated system and schema avoids rebuilding the ledger from scratch while zero runtime wiring guarantees zero interference with core domain work.
- **Keep `POST /v1/characters/:id/generate-sheet` as an alias delegating to `GenerationV1Service`:** Rejected to avoid duplicate async generation entry points and cross-system `media -> generation` dispatch coupling.

## Consequences

- Future engineers and agents must not assume `src/systems/billing/` being unwired is a bug; re-enabling billing is an explicit future phase that will reconnect `#billing/api` and `#billing/tools` cleanly.
- `GET/POST /v1/generations` responses omit credit fields (`credits_held`, `usage`) while billing is dormant, keeping the API payload free of zero-value billing placeholders.
- `docs/agents/GLOSSARY.md` defines the canonical boundary between `Media`, `Asset`, `Generation`, `Workflow`, `Trash`, and the `Dormant Billing System`.
