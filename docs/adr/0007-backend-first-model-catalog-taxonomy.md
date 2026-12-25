---
status: accepted
---

# Backend-First 3-Axis Model Catalog Taxonomy (`models`)

- **Status:** Accepted

## Context

As the model catalog inside System 2 (`src/systems/models/`) scaled past 100 manifests spanning standard image/video generators, upscalers, background removers, layered image composers, ad-studio generators, motion-control models, video editors, cinema pipelines, and internal LLMs, relying solely on a single coarse `domain` field caused three structural problems:

1. **Cross-task contamination inside coarse domains:** `domain` is required by runtime output validation (`src/systems/models/internal/mapping/outputValidator.js`) to represent the output media type (`image`, `video`, `upscale`, `remove_background`, `llm`). Grouping every video-producing model under `domain: "video"` mixed standard T2V/I2V generators together with video upscalers, motion-control transfers, video editors, and Cinema Studio — distorting pricing comparisons (`src/systems/billing/internal/controllers/payments/paymentsUtils.js`). Similarly, grouping every image-producing model under `domain: "image"` caused `ads_studio`, `marketing_studio_image*`, and `seedream_*_layers` to be misclassified as general editable image models (`src/systems/generation/internal/services/imageEditContract.js`). <!-- no-check -->
2. **Shallow, fragmented catalog projections and silent field drops:** `catalogQueries.js`, `catalogPresentation.js`, and `modelsController.js` maintained overlapping projections that dropped `badge`, left casing inconsistent across manifests, omitted cached `defaultCost`, and returned `404` on valid model aliases in `GET /api/models/:key`.
3. **Risk of leaking frontend UI structure into the Backend:** Without an explicit backend-first taxonomy, callers are tempted to embed UI page names, tabs, widgets, or frontend feature flags into model manifests — coupling backend domain contracts to transient frontend layouts.

## Decision

System 2 (`src/systems/models/`) remains **100% frontend-agnostic** and organizes all models through a **3-Axis Backend-First Model Catalog Taxonomy** served by a single deep, cached Catalog projection:

1. **Zero UI/Page/Widget Concepts in the Backend:**
   - Model manifests and catalog DTOs never encode frontend pages, tabs, widgets, studio layouts, or UI feature flags. Clients map canonical backend domain attributes (`domain`, `tasks`, `modalities`, `requiredInputs`, `badge`, `defaultCost`, `parameters`) to their own presentation structures.
2. **3-Axis Backend Domain Taxonomy:**
   - **Axis 1 — `domain` (Output Media Type):** Preserved unchanged (`image`, `video`, `upscale`, `remove_background`, `llm`) as the canonical output media classification used by runtime execution and `src/systems/models/internal/mapping/outputValidator.js`.
   - **Axis 2 — `tasks` (Closed Backend Domain Vocabulary):** Every model manifest declares a non-empty `tasks` array drawn exclusively from the closed 11-task vocabulary validated fail-fast on load in `src/systems/models/internal/registry/modelRegistry.js` (throwing `ConfigIntegrityError` on any invalid or unknown task, with a safe domain-derived fallback only when synthetic test manifests omit `tasks`):
     - Image domain: `image_generation`, `image_upscale`, `remove_background`, `image_layers`, `ads_studio`
     - Video domain: `video_generation`, `video_upscale`, `video_edit`, `motion_control`, `cinema_studio`
     - Internal LLM (`systemOnly: true`): `llm`
   - **Axis 3 — Auto-Derived `modalities` & `requiredInputs`:** `src/systems/models/internal/services/catalogQueries.js` deterministically derives `modalities: { input, output }` (`text`, `image`, `video`, `audio`) and `requiredInputs` (parameter keys with `required === true`) from `model.domain` and resolved canonical `parameters`, so manifests never manually duplicate modality flags.
3. **Normalized Metadata & Single Deep Catalog Projection:**
   - `modelRegistry.js` normalizes optional `badge` values to uppercase against a closed allowlist (`PRO`, `FAST`, `ULTRA`, `RECOMMENDED`), throwing `ConfigIntegrityError` on invalid badges.
   - `catalogQueries.js` builds and caches one canonical catalog projection (invalidated on `reloadRegistry()`), computing `defaultCost` once from canonical schema defaults and exposing `{ id, modelId, modelFamily, displayName, description, iconUrl, domain, tasks, modalities, requiredInputs, badge, defaultCost, parameters, retailPricing, status, version }` without leaking `capabilities`, `activeProviders`, or `providers`.
   - `getCatalog(filters)` on `#models/tools` (`src/systems/models/public/tools.js`) supports filtering by `task`, `domain`, `status`, `includeSystem`, and `systemOnly` while preserving the sealed 13-export Tools Interface.
   - `src/systems/models/internal/services/catalogPresentation.js` delegates thinly to the unified cached catalog projection, and `src/systems/models/internal/controllers/modelsController.js` exposes `GET /api/models` (`?task=`, `?domain=`, `?category=`, returning `grouped` and `byTask`) and alias-resolving `GET /api/models/:key` (rejecting `systemOnly` models with `404`).
4. **Server-Bound Workflows Remain Outside the Model Catalog Taxonomy:**
   - Direct workflow use-cases (`characters`, `elements`, `relight`, `angles`, `image-edit`) are orchestrated, server-bound workflows owned by `src/systems/workflow-engine/internal/workflows/` (`characterSheetV3.js`, `imageRelightV3.js`, `imageAnglesV3.js`, `imageEditV3.js`) and intake contracts such as `src/systems/generation/internal/services/imageEditContract.js` (see `docs/adr/0003-in-place-image-edits.md` and `docs/adr/0006-standalone-queue-free-workflow-engine.md`). They are intentionally excluded from `ALLOWED_MODEL_TASKS` so workflow orchestration stays cleanly separated from atomic model capabilities. <!-- no-check -->
5. **Downstream Consumer Alignment via `#models/tools`:**
   - `src/systems/billing/internal/controllers/payments/paymentsUtils.js` queries `getCatalog({ task: "video_generation" | "image_generation" })` (falling back to `domain` if empty), prefers cached `defaultCost`, and uses canonical `{ duration: 5, resolution: "720p" }` when falling back to `calculateCost()`.
   - `src/systems/generation/internal/services/imageEditContract.js` scopes `getEditableImageModels()` to `getCatalog({ task: "image_generation", status: "active" })` (falling back to `domain: "image"` only if empty), excluding `ads_studio` and `image_layers` models while keeping ADR-0003 server-locked edit models (`relight`, `angles`, `edit`) intact. <!-- no-check -->

## Alternatives Considered

1. **Encode frontend page/widget identifiers directly in manifests (e.g., `uiSections`, `studioTabs`):** Rejected. Couples backend model registries and tests to frontend IA changes and violates the frontend-agnostic API boundary.
2. **Replace `domain` with fine-grained task strings:** Rejected. Breaks output media validation (`outputValidator.js`) and existing `domain`-scoped API contracts.
3. **Add `characters`, `elements`, `relight`, and `angles` as model `tasks`:** Rejected. Those are server-bound multi-node or model-locked workflows (`workflow-engine`), not model catalog categories; mixing them into `models` blurs System 2 and System 9 boundaries.
4. **Manually declare `modalities` and `requiredInputs` in every manifest JSON:** Rejected. Duplicates information already authoritative in `domain` and `parameters`, inviting drift across 100+ manifests.

## Consequences

- **Clean task-level discovery without UI coupling:** Internal systems (`billing`, `generation`) and external clients can query exact backend capabilities (`?task=video_upscale`, `?task=image_generation`, `byTask`) with zero frontend terminology in `src/systems/models/`.
- **Fail-fast manifest integrity:** Invalid `tasks` or `badge` values fail immediately during registry load in `modelRegistry.js` instead of silently disappearing at runtime.
- **Single source of truth for catalog metadata & default pricing:** Caching the unified projection in `catalogQueries.js` eliminates projection drift between `#models/tools`, `catalogPresentation.js`, and `modelsController.js` while keeping `#models/tools` sealed to 13 exports with zero provider leaks.
- **Preserved workflow separation:** Server-locked edit and character/element workflows remain governed by `docs/adr/0003-in-place-image-edits.md` and `docs/adr/0006-standalone-queue-free-workflow-engine.md` outside the model catalog taxonomy.
