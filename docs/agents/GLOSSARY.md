# apiOpenArt — Canonical Domain & Architectural Glossary

Canonical domain and architectural vocabulary for all 7 isolated Business Systems in `apiOpenArt` (a headless `/v1` developer API platform).

---

## Architecture & Boundaries

**Business System**:
A self-contained black-box module in `src/systems/<system>/` (`generation`, `models`, `billing`, `workspace`, `identity`, `workflow-engine`, `flow-engine`) that exposes HTTP routes only through `public/api.js` (HTTP-facing systems only) and cross-system functions only through `public/tools.js`.
_Avoid_: Domain, service layer, microservice

**Web Gateway (`public/api.js`)**:
The sole Express router for an HTTP-facing Business System, mounted under `/v1/*` by the Main API Router.
_Avoid_: Route file, endpoint controller

**Tools Interface (`public/tools.js`)**:
The public async contract imported via `#<system>/tools` by peer systems, workers, and `src/container.js`.
_Avoid_: Internal import, shared service

**Internal Boundary (`internal/`)**:
Strictly private controllers, services, database repositories, and errors inside a Business System that external modules may never import (`Rule R10`).
_Avoid_: Private helpers, lib

**Shared Technical Kernel (`src/shared/`)**:
Pure technical utilities (`#shared` and lazy `#shared/redis`) with zero domain logic or eager database/Redis coupling.
_Avoid_: Common, core domain

**Main API Router (`src/api/v1/routes.js`)**:
The single `/v1/*` HTTP entry point mounting active Business System Web Gateways alongside the OpenAPI 3.1 endpoint (`GET /v1/openapi.json`), interactive Scalar docs (`/v1/docs`), and root `/health` and `/ready` infrastructure probes.
_Avoid_: Legacy `/api` router

---

## Core Domain Language

**Workspace System (`workspace`)**:
System 4 (`src/systems/workspace/`), the unified standalone-portable data, media, and organization black-box system governed by `Rule R10` (7-module 5-layer DAG: `media` L0 ← `projects` L1 ← `{folders, characters, elements}` L2 ← `assets` L3 ← `trash` L4) and `Rule R19` (zero `#identity/*`, `#models/*`, `#shared/redis`, or peer-system imports; host auth and vision LLM injected via `createWorkspaceSystem`).
_Avoid_: Separate media system, media+workspace split

**Media**:
A raw multimodal file primitive (`image`, `video`, or `audio`) owned by the `media` Layer 0 peer module inside `workspace`, with stored binary/URL and technical metadata, carrying no versioning, folder, or container state of its own.
_Avoid_: Asset, attachment, upload item

**Asset**:
A persistent, versioned creative container inside a Project that groups one or more `Media` items as ordered versions (`original`, `output`, `edit`) with a single selectable primary version, optional folder placement, and soft-delete Trash support.
_Avoid_: Workflow, generation record, project item

**Generation**:
An asynchronous AI execution record tracking a client request, lifecycle status (`queued`, `processing`, `succeeded`, `failed`, `canceled`), and produced `Media` outputs via the unified `POST /v1/generations` entry point; image/video/edit operations target an `Asset`, while `character_sheet` targets a `Character`.
_Avoid_: Workflow, job, task, asset

**Workflow**:
An immutable declarative V3 DAG blueprint inside `workflow-engine` (e.g., `image-generation-v3`, `character-sheet-v3`, `image-relight-v3`) defining execution steps and rules—never a stored user data container.
_Avoid_: Asset, generation

**Workflow Run**:
A single ephemeral execution instance of a `Workflow` inside the stateless `workflow-engine` during a worker job.
_Avoid_: Asset, generation history

**Standalone Workflow Engine (`workflow-engine`) — DEPRECATED (Planned for Future Removal)**:
Legacy System 6 (`src/systems/workflow-engine/`), a queue-free, database-free, domain-agnostic DAG executor governed by `Rule R18` that receives external capabilities solely through injected adapters. Frozen legacy scheduled to be removed in the future once remaining `generation` consumers cut over to System 7 (`Flow Engine`, `src/systems/flow-engine/`).
_Avoid_: Job runner, generation service, active flow engine

**Character**:
A standalone persistent AI persona belonging to a Project with typed media relations (`sheet` or `detail`) managed purely by the `characters` Layer 2 peer module inside `workspace`, with zero queue-dispatch coupling; generating a new sheet runs through `Generation` (`POST /v1/generations`).
_Avoid_: Asset, actor, profile

**Element**:
A standalone reusable visual reference (outfit, prop, style, background) holding up to 6 flat reference images with an optional single cover flag (`is_cover`) and optional synchronous Vision LLM description enrichment (`POST /v1/elements/:id/analyze`) powered by an injected vision port.
_Avoid_: Asset, preset, template

**Project**:
The top-level ownership container inside `workspace` grouping a user's `Asset`, `Folder`, `Character`, `Element`, `Media`, and `Generation` records; every user has one protected default Project that cannot be deleted.
_Avoid_: Organization

**Folder**:
A cycle-safe hierarchical container inside a `Project` used to organize `Asset` records; deleting a Folder permanently removes the Folder subtree and moves its contained `Asset` records into `Trash`.
_Avoid_: Directory, collection

**Trash**:
The two-stage soft-delete lifecycle scoped exclusively to `Asset` records (`assets.deleted_at`); `Character`, `Element`, `Folder`, and raw `Media` records delete permanently immediately and never enter `Trash`.
_Avoid_: Recycle bin, workspace trash

**In-Place Image Edit**:
An image transformation (`relight`, `angles`, `edit`, `remove_background`) submitted via `POST /v1/generations` against an existing `Asset` (`asset_id`), appending the result as a new version on that same `Asset` and promoting it as primary rather than creating a duplicate `Asset`.
_Avoid_: Workflow edit

**Model Catalog Taxonomy**:
The three-axis stateless model classification in System 2 (`models`) categorizing providers by `domain` (output type), `tasks` (closed backend task vocabulary), and auto-derived `modalities` / `requiredInputs`, plus static pricing metadata. All model execution (LLM, Vision, Image, Video) goes exclusively through the single unified `#models/tools` `runModel` entry point (`executeLLM` and `executeGeneration` have been removed).
_Avoid_: Frontend model registry, `executeLLM`, `executeGeneration`

**Dormant Billing System (`billing`)**:
System 3 (`src/systems/billing/`), the standalone wallet, credit-ledger, and checkout subsystem intentionally kept intact in the repository but completely unwired from HTTP routes, workers, `identity`, `workspace`, and `generation` while core domain architecture is consolidated; no credit holds, settlements, or rollbacks execute on active requests.
_Avoid_: Deleted billing, active credit hold

---

## Flow Engine Domain Language

**Flow Engine**:
The isolated, transport-agnostic Business System (`flow-engine`) that executes declarative node graphs through pure tool contracts, independently of HTTP layers, frontends, user quotas, or legacy `workflow-engine`.
_Avoid_: Legacy workflow-engine, job runner, HTTP workflow service

**Flow**:
A user- or system-authored declarative execution graph of typed nodes, directional connections, and run settings without workflow versioning.
_Avoid_: Legacy Workflow, Asset, Generation

**Flow Run**:
A single isolated execution instance of a `Flow` running against a start-time snapshot of that graph with temporary runtime state and strict fail-fast semantics.
_Avoid_: Legacy Workflow Run, Generation, job

**Run History**:
The append-and-finalize persistence record of a `Flow Run` capturing run status, cost, final output references, error summary, timestamps, and per-node outcome summaries without storing raw prompts or payloads.
_Avoid_: Live run state, checkpoint store, prompt log

**Text Node**:
A `Public Node` that evaluates a text parameter (with optional expressions) and outputs a structured text value for downstream nodes.
_Avoid_: Code node, template engine

**System Node**:
A restricted node usable exclusively inside internal platform flows and future team-authored composites, rejected by the backend whenever referenced in a user-authored `Flow`.
_Avoid_: Hidden UI node, private node

**Public Node**:
A node permitted inside user-authored `Flow` graphs and exposed in the public node catalog.
_Avoid_: Custom node, user script

**Save Node**:
A dedicated destination node that persists an external or generated output into a chosen storage target and returns a permanent reference, keeping the `Flow Engine` itself agnostic to where outputs are saved.
_Avoid_: Auto-save, generation node
