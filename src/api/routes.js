/**
 * Legacy `/api/*` Probes-Only Router (All Business Routes Cut Over to `/v1/*`)
 *
 * Phase 1 retired `/api/{auth,projects,folders,trash,workspace,media,assets,characters,v2/elements,workflows,v2/workflows}`.
 * Phase 2 retired `/api/{images,video,models,payments,wallet}` in favor of
 * `/v1/{generations,models,wallet,billing}` (`src/api/v1/routes.js`).
 *
 * Only infrastructure liveness/readiness probes (`/health`, `/ready`) remain mounted here.
 */

import express from "express";

import healthRouter from "./probes/health.js";
import readyRouter from "./probes/ready.js";

const router = express.Router();

router.use("/health", healthRouter);
router.use("/ready",  readyRouter);

export default router;
