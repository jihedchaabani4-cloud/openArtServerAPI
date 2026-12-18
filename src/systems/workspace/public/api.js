/**
 * System 6: Workspace — Public API Gateway (#workspace/api)
 *
 * Sealed HTTP gateway exposing ONLY the 3 canonical /v1 Express routers:
 *   - projectsRouter (`/v1/projects`)
 *   - foldersRouter (`/v1/folders`)
 *   - trashRouter (`/v1/trash`)
 *
 * Isolates express web framework strictly to public/api.js per Rule R13.
 */

import express from "express";
import * as projectsController from "../internal/controllers/projectsController.js";
import * as foldersController from "../internal/controllers/foldersController.js";
import * as trashController from "../internal/controllers/trashController.js";
import { requireAuth, rateLimit } from "#identity/tools";
export { v1OpenApiRoutes } from "../internal/schemas/v1OpenApiRoutes.js";

// ── Projects Router (/v1/projects) ──────────────────────────────────
export const projectsRouter = express.Router();
projectsRouter.use(requireAuth);

projectsRouter.get("/", projectsController.listProjects);
projectsRouter.post("/", projectsController.createProject);
projectsRouter.get("/:id", projectsController.getProject);
projectsRouter.patch("/:id", projectsController.updateProject);
projectsRouter.delete("/:id", projectsController.deleteProject);

// ── Folders Router (/v1/folders) ────────────────────────────────────
export const foldersRouter = express.Router();
foldersRouter.use(requireAuth);

foldersRouter.get("/", foldersController.listFolders);
foldersRouter.post("/", rateLimit("folderWrite"), foldersController.createFolder);
foldersRouter.get("/:id", foldersController.getFolder);
foldersRouter.patch("/:id", rateLimit("folderWrite"), foldersController.updateFolder);
foldersRouter.delete("/:id", rateLimit("folderWrite"), foldersController.deleteFolder);

// ── Trash Router (/v1/trash) ────────────────────────────────────────
export const trashRouter = express.Router();
trashRouter.use(requireAuth);

trashRouter.get("/", trashController.listTrash);
trashRouter.post("/restore", trashController.restoreTrashBulk);
trashRouter.post("/:asset_id/restore", trashController.restoreTrashOne);
trashRouter.delete("/", rateLimit("bulkDelete"), trashController.deleteTrashBulk);
trashRouter.delete("/:asset_id", rateLimit("bulkDelete"), trashController.deleteTrashOne);
