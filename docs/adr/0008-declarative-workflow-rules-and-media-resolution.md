---
status: accepted
---

# Declarative Workflow Rules & Generic Media Parameter Resolution (`workflow-engine` & `generation`)

- **Status:** Accepted

## Context

With System 2 (`src/systems/models/`) organizing 100+ manifests under the 3-Axis Backend-First Model Catalog Taxonomy (`docs/adr/0007-backend-first-model-catalog-taxonomy.md`) and System 9 (`src/systems/workflow-engine/`) operating as a pure, standalone DAG engine (`docs/adr/0006-standalone-queue-free-workflow-engine.md`), three governance and reuse gaps remained between model capabilities, workflow blueprints, and intake services:

1. **Unenforced cross-task & model-visibility boundaries at the workflow contract level:** `ExecutionEngine.verifyInput()` (`src/systems/workflow-engine/internal/core/ExecutionEngine.js`) only verified `workflow.requiredInputs` and DAG compilation. It did not declare or enforce which catalog `tasks` a workflow permits, whether a workflow allows client-supplied model selection vs. a server-locked model, whether internal `systemOnly` or non-active models are blocked, or output cardinality caps (`maxOutputs`). As a result, task-scoping rules had to be duplicated piecemeal in controllers or intake services rather than living declaratively on each V3 workflow blueprint. <!-- no-check -->
2. **Ad-hoc media parameter resolution across workflows:** While `resolveRefsNode.js` (`src/systems/workflow-engine/internal/nodes/base/resolveRefsNode.js`) resolved top-level `references`, `characters`, `elements`, and inline `<character:id>`/`<element:id>` prompt tags, model-specific media parameter IDs inside `parameters` (such as `input_image`, `last_frame`, `input_video`, `reference_video`, `reference_images`, `reference_videos`, `audio_url`, and `audio_urls`) had no unified workflow-level resolution mechanism. Wiring image-to-video, first/last frame, audio/video reference, and future specialized workflows (`video-upscale-v3`, `cinema-studio-v3`, `motion-control-v3`, `clips-generator-v3`) would otherwise require duplicating media-lookup logic inside every workflow or node. <!-- no-check -->
3. **Intake & ownership parity for expanding media parameters and batch keys:** `GenerationRequestService.js` (`src/systems/generation/internal/services/GenerationRequestService.js`) must enforce fail-fast ownership across all media reference keys (including `audio_url`, `audio_urls`, and `reference_video`), strip unpriced client batch keys (including `batch_size` alongside `count`, `outputCount`, `output_count`), enforce model task/visibility eligibility via `#models/tools`, and avoid falsely rejecting optional-prompt models when their canonical schema marks `prompt` as optional or absent. <!-- no-check -->

## Decision

All AI generation and transformation flows remain **workflow-first** â€” clients and apps never invoke raw models directly â€” and every V3 workflow blueprint governs its own contract through **Declarative Workflow Rules** paired with **Generic Media Parameter Resolution**:

1. **Workflow-First Governance via Declarative `workflow.rules`:**
   - Every V3 workflow blueprint registered in `src/systems/workflow-engine/internal/workflows/index.js` (`imageGenerationV3.js`, `videoGenerationV3.js`, `characterSheetV3.js`, `imageRelightV3.js`, `imageAnglesV3.js`, `imageEditV3.js`, `imageRemoveBackgroundV3.js`) declares an immutable `rules` contract covering: <!-- no-check -->
     - `allowedTasks`: Closed list of catalog `tasks` permitted for the workflow (e.g., `["image_generation"]` for `image-generation-v3`, `["video_generation"]` for `video-generation-v3`, `["remove_background"]` for `image-remove-background-v3`).
     - `allowClientModelSelection` & `lockedModel`: Whether clients may pick a catalog model or whether the workflow is server-locked to a fixed model (preserving `docs/adr/0003-in-place-image-edits.md` for `image-relight-v3`, `image-angles-v3`, and `character-sheet-v3`).
     - `allowSystemOnlyModels`: Explicit opt-in flag (default `false`) preventing clients from invoking internal `systemOnly` models (such as LLMs) through user-facing workflows.
     - `promptPolicy`: Explicit prompt policy (`"required"`, `"optional"`, `"none"`, or `"model_driven"`) controlling when empty prompts are permitted.
     - `mediaParameters`: Declarative map of `parameters.*` keys accepted as workflow/media IDs along with their expected media types (`image`, `video`, `audio`) and cardinality (single vs. array).
     - `maxOutputs`: Explicit upper bound (currently `1`) preventing unpriced multi-output batch requests (`batch_size`, `count`, `outputCount`, `output_count`) before multi-output placeholder & billing support ships.
2. **Centralized, Pure Enforcement in `ExecutionEngine.verifyInput()` (Rule R18):**
   - `ExecutionEngine.verifyInput()` (`src/systems/workflow-engine/internal/core/ExecutionEngine.js`) centrally validates `workflow.rules` alongside `requiredInputs` and DAG compilation â€” returning structured `{ valid, workflowId, missing, errors }` results without throwing. <!-- no-check -->
   - `workflow-engine` remains **100% pure** under `Rule R18` (zero Redis, BullMQ, Supabase, Express, or peer-domain imports): model eligibility checks delegate strictly to `#models/tools` (`validateModelInputs(modelId, params, { allowSystemOnly, allowInactive, allowedTasks, allowedDomains })` and `getModelSchema(modelId)` in `src/systems/models/public/tools.js`), keeping the 11-export `#workflow-engine/tools` (`src/systems/workflow-engine/public/tools.js`) and 13-export `#models/tools` surfaces sealed. <!-- no-check -->
   - `WorkflowDispatchService.js` (`src/systems/generation/internal/services/WorkflowDispatchService.js`) continues to invoke `#workflow-engine/tools` `verifyInput()` fail-fast before enqueueing any BullMQ job. <!-- no-check -->
3. **Generic `mediaParameters` Resolution in `resolveRefsNode.js`:** <!-- no-check -->
   - `src/systems/workflow-engine/internal/nodes/base/resolveRefsNode.js` generically resolves workflow/media IDs declared in `mediaParameters` into verified asset URLs (enforcing allowed media types and completed asset status through the existing pure adapter seam). <!-- no-check -->
   - `videoGenerationV3.js` wires the resolved media outputs (`start_image_url`, `end_image_url`, `input_video_url`, and normalized `parameters`) directly into `videoGenerateNode.js`, and `imageGenerateNode.js` respects single-image (`input_image`) vs. multi-image (`images`) model schemas without injecting unknown array fields. <!-- no-check -->
   - Future specialized workflows (`video-upscale-v3`, `cinema-studio-v3`, `motion-control-v3`, `clips-generator-v3`) reuse the exact same `workflow.rules` + `resolveRefsNode.js` `mediaParameters` mechanism with zero custom URL-resolution boilerplate. <!-- no-check -->
4. **Aligned Fail-Fast Intake Guards in `GenerationRequestService.js`:** <!-- no-check -->
   - `src/systems/generation/internal/services/GenerationRequestService.js` expands `MEDIA_PARAM_KEYS` with `reference_video`, `audio_url`, and `audio_urls` (and `ARRAY_MEDIA_PARAM_KEYS` with `audio_urls`) so the 1x fail-fast ownership gate verifies every referenced audio/video asset before placeholder creation. <!-- no-check -->
   - `CLIENT_BATCH_KEYS` includes `batch_size` alongside `count`, `outputCount`, and `output_count` so unpriced batch overrides are stripped before schema validation.
   - Standard image and video generation intake passes `{ allowSystemOnly: false, allowInactive: false, allowedTasks: [expectedTask] }` into `#models/tools` `validateModelInputs()` (which also enforces canonical numeric bounds and `src/systems/models/internal/schema/conditionalRules.js` via `src/systems/models/internal/schema/schemaValidator.js`), and consults `getModelSchema()` so models with optional or absent `prompt` parameters are not falsely rejected with `MISSING_PROMPT`.

## Alternatives Considered

1. **Expose a generic `/api/models/:id/run` endpoint allowing clients to invoke models directly:** Rejected. Bypasses workflow-level safety pipelines, prompt translation, reference/entity resolution, ownership verification, and task-specific billing/placeholder lifecycles.
2. **Enforce workflow model/task rules solely inside HTTP controllers or `GenerationRequestService.js`:** Rejected. Leaves `WorkflowDispatchService.js` and direct `#workflow-engine/tools` `verifyInput()` callers unprotected and scatters workflow policy outside the workflow blueprints themselves. <!-- no-check -->
3. **Hard-code per-workflow media resolution nodes (e.g., separate I2V, upscale, and cinema resolver nodes):** Rejected. Duplicates ownership, status, and media-type verification logic across nodes instead of parameterizing the existing pure `resolveRefsNode.js` base node. <!-- no-check -->

## Consequences

- **Single source of truth for workflow governance:** Each V3 workflow declares its allowed catalog tasks, model locking, prompt policy, media parameters, and output cap right alongside its DAG nodes, enforced uniformly by `ExecutionEngine.verifyInput()` and mirrored fail-fast at intake in `GenerationRequestService.js`. <!-- no-check -->
- **Zero architecture-rule erosion:** `workflow-engine` stays strictly queue-free, DB-free, and pure under `Rule R18`, communicating with System 2 exclusively through `#models/tools` (`validateModelInputs` and `getModelSchema`).
- **Plug-and-play extensibility for new V3 workflows:** Supporting I2V, first/last frame, multi-reference video, and upcoming specialized workflows (`video-upscale-v3`, `cinema-studio-v3`, `motion-control-v3`, `clips-generator-v3`) requires declaring `rules` + `mediaParameters` on the workflow blueprint rather than writing new resolution or validation plumbing.
- **Defense-in-depth against privilege escalation & unpriced batches:** Internal `systemOnly` models, `maintenance`/`disabled` models, cross-task misuse, foreign audio/video reference IDs, and client `batch_size` overrides are rejected before placeholder creation or credit reservation.
