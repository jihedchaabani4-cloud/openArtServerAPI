/**
 * Thin HTTP Test Adapter for System 7: Flow Engine (`/v1/flows`).
 *
 * Lives strictly inside `src/api/v1/` so `src/systems/flow-engine/` remains
 * 100% pure tools-only (ADR-0021 / Rule R21).
 *
 * Endpoints:
 *   GET  /v1/flows/nodes        — Lists public node types & hydrated LLM models
 *   POST /v1/flows/runs/direct  — Executes a submitted Flow JSON directly in-process
 */
import express from "express";
import { requireAuth } from "#identity/tools";
import { backendTools, directTools } from "#flow-engine/tools";

const flowsRouter = express.Router();

flowsRouter.get("/nodes", async (_req, res, next) => {
  try {
    const nodes = await backendTools.listNodeTypes();
    return res.status(200).json({ data: nodes });
  } catch (err) {
    return next(err);
  }
});

flowsRouter.post("/runs/direct", requireAuth, async (req, res, next) => {
  try {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const flow = body.flow !== undefined ? body.flow : body;
    const input = body.flow !== undefined ? (body.input ?? {}) : {};

    const result = await directTools.runFlowDirect({
      userId: req.user.id,
      flow,
      input,
      recordHistory: false,
    });

    return res.status(200).json({ data: result });
  } catch (err) {
    return next(err);
  }
});

export { flowsRouter };
export default flowsRouter;
