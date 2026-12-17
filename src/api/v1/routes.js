/**
 * Headless Developer Platform Router (`/v1/*`)
 *
 * Exclusively mounts clean `/v1` HTTP routers from Business Systems' public/api.js gateways,
 * wrapped with standard `/v1` headers, 404 handler, and canonical `{ error }` error handler.
 *
 * Governed by Rules R1, R10, R13, R17.
 */

import express from "express";

import { authRouter } from "#identity/api";
import { projectsRouter, foldersRouter, trashRouter } from "#workspace/api";
import {
    mediaRouter,
    assetsRouter,
    charactersRouter,
    elementsRouter,
} from "#media/api";

import { v1Headers } from "./middleware/v1Headers.js";
import { v1NotFoundHandler, v1ErrorHandler } from "./middleware/v1ErrorHandler.js";

const v1Router = express.Router();

// Standard `/v1` response headers (`X-API-Version`, `X-Content-Type-Options`)
v1Router.use(v1Headers);

// ── System 5: Identity (/v1/auth) ────────────────────────────────────────────
v1Router.use("/auth",       authRouter);

// ── System 6: Workspace (/v1/projects, /v1/folders, /v1/trash) ───────────────
v1Router.use("/projects",   projectsRouter);
v1Router.use("/folders",    foldersRouter);
v1Router.use("/trash",      trashRouter);

// ── System 4: Media & Media-Bearing Entities ─────────────────────────────────
v1Router.use("/media",      mediaRouter);
v1Router.use("/assets",     assetsRouter);
v1Router.use("/characters", charactersRouter);
v1Router.use("/elements",   elementsRouter);

// ── Terminal `/v1` 404 & Canonical Error Envelope Handlers ───────────────────
v1Router.use(v1NotFoundHandler);
v1Router.use(v1ErrorHandler);

export default v1Router;
