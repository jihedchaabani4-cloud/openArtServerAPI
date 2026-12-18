/**
 * Interactive API Documentation Router (`src/api/docs/router.js`)
 *
 * Mounted under `/v1` in `src/api/v1/routes.js`:
 *   - `GET /v1/openapi.json` — OpenAPI 3.1.0 machine-readable specification (`Cache-Control` + weak `ETag` / `304`)
 *   - `GET /v1/docs`         — Interactive Scalar API Reference UI
 *
 * Governed by Rules R10, R13, R17.
 */
import express from "express";
import { apiReference } from "@scalar/express-api-reference";
import { getCachedOpenApiSpec } from "./openapi.js";

const CACHE_CONTROL_HEADER = "public, max-age=300";

function isEtagMatch(ifNoneMatchHeader, etag) {
  if (typeof ifNoneMatchHeader !== "string" || !ifNoneMatchHeader.trim()) {
    return false;
  }
  const raw = ifNoneMatchHeader.trim();
  if (raw === "*") return true;
  const normalize = (t) => t.trim().replace(/^W\//, "");
  const expected = normalize(etag);
  return raw.split(",").some((candidate) => normalize(candidate) === expected);
}

const docsRouter = express.Router();

/**
 * GET /v1/openapi.json
 */
docsRouter.get("/openapi.json", (req, res) => {
  const { spec, etag } = getCachedOpenApiSpec();
  res.setHeader("Cache-Control", CACHE_CONTROL_HEADER);
  res.setHeader("ETag", etag);

  const ifNoneMatch = req.get?.("if-none-match") ?? req.headers?.["if-none-match"];
  if (isEtagMatch(ifNoneMatch, etag)) {
    return res.status(304).end();
  }

  return res.status(200).json(spec);
});

/**
 * GET /v1/docs
 */
docsRouter.get(
  "/docs",
  apiReference({
    url: "/v1/openapi.json",
    pageTitle: "apiOpenArt v1 — API Reference",
    theme: "kepler",
    layout: "modern",
    defaultHttpClient: {
      targetKey: "js",
      clientKey: "fetch",
    },
  })
);

export default docsRouter;
