/**
 * System 2: Models Management — Public HTTP API Gateway (#models/api)
 *
 * Sealed /v1/models router exposing ONLY the 4 canonical endpoints:
 *   - GET  /               (listModels)
 *   - GET  /:key           (getModelDetail)
 *   - GET  /:key/schema    (getModelSchema — JSON Schema Draft 2020-12)
 *   - POST /:key/estimate  (estimateModel)
 *
 * Governed by Rule R13: Express isolated strictly to public/api.js.
 */

import { Router } from "express";
import {
  listModels,
  getModelDetail,
  getModelSchema,
  estimateModel,
} from "../internal/controllers/modelsController.js";

const router = Router();

router.get("/", listModels);
router.get("/:key", getModelDetail);
router.get("/:key/schema", getModelSchema);
router.post("/:key/estimate", estimateModel);

export const modelsRouter = router;
export { v1OpenApiRoutes } from "../internal/schemas/v1OpenApiRoutes.js";
export default router;
