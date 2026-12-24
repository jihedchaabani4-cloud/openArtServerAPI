/**
 * Reusable Express HTTP test server helper for boundary tests (ADR-0020).
 * Binds strictly to 127.0.0.1 ephemeral port 0 and closes all connections cleanly
 * so Node test runners exit with zero open handles (no process.exit hacks).
 */
import express from "express";
import cookieParser from "cookie-parser";
import { v1Headers } from "../../src/api/v1/middleware/v1Headers.js";
import {
  v1NotFoundHandler,
  v1ErrorHandler,
} from "../../src/api/v1/middleware/v1ErrorHandler.js";

/**
 * Builds an Express app with real JSON/cookie parsing, v1Headers, mounted routers,
 * canonical 404 handler, and v1ErrorHandler (or caller-supplied handlers).
 */
export function buildTestApp({
  routers = [],
  middleware = [],
  notFoundHandler = v1NotFoundHandler,
  errorHandler = v1ErrorHandler,
} = {}) {
  const app = express();
  app.use(express.json({ limit: "10mb" }));
  app.use(cookieParser());
  app.use(v1Headers);

  for (const mw of middleware) {
    app.use(mw);
  }

  for (const entry of routers) {
    if (Array.isArray(entry)) {
      app.use(entry[0], entry[1]);
    } else if (entry && typeof entry === "object" && entry.router) {
      app.use(entry.path || "/", entry.router);
    } else if (entry) {
      app.use(entry);
    }
  }

  if (typeof notFoundHandler === "function") {
    app.use(notFoundHandler);
  }
  if (typeof errorHandler === "function") {
    app.use(errorHandler);
  }

  return app;
}

/**
 * Starts an HTTP server on 127.0.0.1 port 0 and returns `{ baseUrl, fetchJson, close }`.
 */
export async function startTestServer(app) {
  const server = await new Promise((resolve, reject) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
    s.once("error", reject);
  });
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  async function fetchJson(path, opts = {}) {
    const { json, headers = {}, ...rest } = opts;
    const finalHeaders = { ...headers };
    let body = rest.body;
    if (json !== undefined) {
      body = JSON.stringify(json);
      finalHeaders["content-type"] = finalHeaders["content-type"] || "application/json";
    }
    const res = await fetch(`${baseUrl}${path}`, { ...rest, headers: finalHeaders, body });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    return { status: res.status, headers: res.headers, body: data, text };
  }

  async function close() {
    if (typeof server.closeAllConnections === "function") {
      server.closeAllConnections();
    }
    await new Promise((resolve) => server.close(() => resolve()));
  }

  return { server, baseUrl, fetchJson, close };
}
