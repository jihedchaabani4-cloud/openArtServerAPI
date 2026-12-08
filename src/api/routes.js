/**
 * Main Central Routing Aggregator
 *
 * Exclusively mounts HTTP routers from the Business Systems' public/api.js gateways:
 * 1. #generation/api (images, video, v2/workflows, workflows library/query/items)
 * 2. #models/api (models)
 * 3. #billing/api (payments, wallet)
 * 4. #media/api (media, assets, workflows CRUD, characters, v2/elements)
 * 5. #identity/api (auth)
 * 6. #workspace/api (projects, folders, trash, workspace)
 *
 * Plus system-wide liveness and readiness probes (/health, /ready).
 *
 * Governed by:
 * - docs/architecture/SYSTEMS_ARCHITECTURE.md
 * - docs/architecture/ARCHITECTURE_RULES.md (Rule 1, Rule 10, Rule 13)
 */

import express from 'express';

// System 1: Generation & Workflows (#generation/api)
import {
    imagesRouter,
    videoRouter,
    v2WorkflowsRouter,
    workflowsRouter as generationWorkflowsRouter,
} from '#generation/api';

// System 2: Models Management (#models/api)
import { modelsRouter } from '#models/api';

// System 3: Billing & Wallet (#billing/api)
import {
    paymentsRouter,
    walletRouter,
} from '#billing/api';

// System 4: Media & Storage (#media/api — Core, Assets CRUD, Characters, Elements)
import {
    mediaIngestRouter,
    assetsRouter,
    workflowsRouter,
    charactersRouter,
    elementRoutes,
} from '#media/api';

// System 5: Identity & Auth (#identity/api)
import { authRouter } from '#identity/api';

// System 8: Workspace (#workspace/api)
import {
    projectsRouter,
    foldersRouter,
    trashRouter,
    workspaceBulkRouter,
} from '#workspace/api';

// System-wide Infrastructure Probes
import healthRouter from './probes/health.js';
import readyRouter from './probes/ready.js';

const router = express.Router();

// ── System 4: Media ──────────────────────────────────────────────────────────
router.use('/media',        mediaIngestRouter);

// ── System 5: Identity ───────────────────────────────────────────────────────
router.use('/auth',         authRouter);

// ── Probes ───────────────────────────────────────────────────────────────────
router.use('/health',       healthRouter);
router.use('/ready',        readyRouter);

// ── System 4: Assets CRUD & System 1: Generation Workflows ─────────────────────
router.use('/workflows',    workflowsRouter);
router.use('/workflows',    generationWorkflowsRouter);
router.use('/images',       imagesRouter);
router.use('/video',        videoRouter);

// ── System 4: Characters (Media System) ──────────────────────────────────────
router.use('/characters',   charactersRouter);

// ── System 8: Workspace ──────────────────────────────────────────────────────
router.use('/projects',     projectsRouter);
router.use('/folders',      foldersRouter);
router.use('/workspace',    workspaceBulkRouter);

// ── System 2: Models Management ──────────────────────────────────────────────
router.use('/models',       modelsRouter);

// ── System 4: Assets (Media System) ──────────────────────────────────────────
router.use('/assets',       assetsRouter);

// ── System 3: Billing & Wallet ───────────────────────────────────────────────
router.use('/payments',     paymentsRouter);
router.use('/wallet',       walletRouter);

// ── System 1: V2 Workflows (Generation System) ───────────────────────────────
router.use('/v2/workflows', v2WorkflowsRouter);

// ── System 4: Elements (Media System) ────────────────────────────────────────
router.use('/v2/elements',  elementRoutes);

// ── System 8: Trash (Workspace System) ───────────────────────────────────────
router.use('/trash',        trashRouter);

export default router;
