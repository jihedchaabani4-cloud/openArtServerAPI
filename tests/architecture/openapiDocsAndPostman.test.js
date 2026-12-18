import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import express from "express";
import { fileURLToPath } from "node:url";

import v1Router from "../../src/api/v1/routes.js";
import { buildOpenApiSpec, getAllV1OpenApiRoutes } from "../../src/api/docs/openapi.js";
import { extractRoutes } from "../../scripts/dump-routes.js";
import { redisConnection, workerRedisConnection, rateLimitRedisConnection } from "#shared/redis";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const IGNORED_EXPRESS_ROUTES = new Set([
  "GET /health",
  "GET /ready",
  "GET /v1/openapi.json",
  "GET /v1/docs",
]);

function expressPathToOpenApi(expressPath) {
  return String(expressPath).replace(/:([A-Za-z0-9_]+)/g, "{$1}");
}

function collectEmbeddedDollarSchemaKeys(node, trail = [], hits = []) {
  if (!node || typeof node !== "object") return hits;
  if (Array.isArray(node)) {
    node.forEach((item, i) => collectEmbeddedDollarSchemaKeys(item, [...trail, `[${i}]`], hits));
    return hits;
  }
  for (const [k, v] of Object.entries(node)) {
    if (k === "$schema") hits.push(trail.join("."));
    collectEmbeddedDollarSchemaKeys(v, [...trail, k], hits);
  }
  return hits;
}

describe("OpenAPI 3.1 Specification, Scalar /v1/docs UI & Postman Collection Parity", () => {
  let server;
  let baseUrl;

  before(async () => {
    const app = express();
    app.use(express.json());
    app.use("/v1", v1Router);
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    baseUrl = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await Promise.allSettled([
      rateLimitRedisConnection?.quit().catch(() => rateLimitRedisConnection?.disconnect()),
      redisConnection?.quit().catch(() => redisConnection?.disconnect()),
      workerRedisConnection?.quit().catch(() => workerRedisConnection?.disconnect()),
    ]);
  });

  it("achieves 100% bidirectional route parity between live Express v1Router and OpenAPI 3.1 paths", () => {
    const spec = buildOpenApiSpec();
    const expressRoutes = extractRoutes();

    const liveSet = new Set();
    for (const r of expressRoutes) {
      const rawKey = `${r.method.toUpperCase()} ${r.path}`;
      if (IGNORED_EXPRESS_ROUTES.has(rawKey)) continue;
      liveSet.add(`${r.method.toUpperCase()} ${expressPathToOpenApi(r.path)}`);
    }

    const specSet = new Set();
    for (const [p, methodsObj] of Object.entries(spec.paths)) {
      for (const m of Object.keys(methodsObj)) {
        specSet.add(`${m.toUpperCase()} ${p}`);
      }
    }

    const undocumented = [...liveSet].filter((r) => !specSet.has(r)).sort();
    const phantom = [...specSet].filter((r) => !liveSet.has(r)).sort();

    assert.deepEqual(undocumented, [], `Undocumented Express routes: ${undocumented.join(", ")}`);
    assert.deepEqual(phantom, [], `Phantom OpenAPI routes not mounted in Express: ${phantom.join(", ")}`);
    assert.equal(specSet.size, getAllV1OpenApiRoutes().length);
    assert.ok(specSet.size >= 58, `Expected at least 58 documented /v1 operations, got ${specSet.size}`);
  });

  it("compiles valid OpenAPI 3.1.0 with Draft 2020-12 dialect, unique operationIds, zero embedded $schema, and zero dormant billing/legacy paths", () => {
    const spec = buildOpenApiSpec();

    assert.equal(spec.openapi, "3.1.0");
    assert.equal(spec.jsonSchemaDialect, "https://json-schema.org/draft/2020-12/schema");
    assert.ok(spec.components?.securitySchemes?.BearerAuth);
    assert.ok(spec.components?.schemas?.V1ErrorResponse);

    const dollarSchemaHits = collectEmbeddedDollarSchemaKeys(spec.paths);
    assert.deepEqual(dollarSchemaHits, [], `Embedded $schema keys found: ${dollarSchemaHits.join(", ")}`);

    const opIds = new Set();
    for (const [p, methodsObj] of Object.entries(spec.paths)) {
      assert.ok(p.startsWith("/v1/"), `OpenAPI path must start with /v1/: ${p}`);
      assert.ok(!p.startsWith("/v1/wallet"), `Dormant billing path must not be exposed: ${p}`);
      assert.ok(!p.startsWith("/v1/billing"), `Dormant billing path must not be exposed: ${p}`);
      assert.ok(!p.includes("/generate-sheet"), `Removed legacy character generate-sheet must not exist: ${p}`);
      for (const [m, op] of Object.entries(methodsObj)) {
        assert.ok(op.operationId, `Missing operationId for ${m.toUpperCase()} ${p}`);
        assert.equal(opIds.has(op.operationId), false, `Duplicate operationId ${op.operationId}`);
        opIds.add(op.operationId);
      }
    }
  });

  it("GET /v1/openapi.json returns 200 OpenAPI 3.1 JSON with Cache-Control, X-API-Version, weak ETag, and 304 on If-None-Match", async () => {
    const res = await fetch(`${baseUrl}/v1/openapi.json`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") || "", /application\/json/i);
    assert.equal(res.headers.get("cache-control"), "public, max-age=300");
    assert.ok(res.headers.get("x-api-version"), "Must emit X-API-Version header");
    const etag = res.headers.get("etag");
    assert.ok(etag && etag.startsWith('W/"'), `Expected weak ETag, got ${etag}`);

    const spec = await res.json();
    assert.equal(spec.openapi, "3.1.0");
    assert.ok(spec.paths["/v1/generations"]?.post);
    assert.ok(spec.paths["/v1/models"]?.get);

    const cachedRes = await fetch(`${baseUrl}/v1/openapi.json`, {
      headers: { "If-None-Match": etag },
    });
    assert.equal(cachedRes.status, 304);
  });

  it("GET /v1/docs renders interactive Scalar API Reference HTML pointing to /v1/openapi.json", async () => {
    const res = await fetch(`${baseUrl}/v1/docs`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") || "", /text\/html/i);
    const html = await res.text();
    assert.match(html, /\/v1\/openapi\.json/);
    assert.match(html, /scalar/i);
  });

  it("generated docs/api/openapi.json and Postman Collection + Environment stay valid, complete, and credential-free", () => {
    const openApiFile = path.join(ROOT, "docs", "api", "openapi.json");
    const collectionFile = path.join(ROOT, "postman", "apiOpenArt-v1.postman_collection.json");
    const envFile = path.join(ROOT, "postman", "apiOpenArt-local.postman_environment.json");

    assert.equal(fs.existsSync(openApiFile), true, "docs/api/openapi.json must exist");
    assert.equal(fs.existsSync(collectionFile), true, "postman/apiOpenArt-v1.postman_collection.json must exist");
    assert.equal(fs.existsSync(envFile), true, "postman/apiOpenArt-local.postman_environment.json must exist");

    const openApiJson = JSON.parse(fs.readFileSync(openApiFile, "utf8"));
    const collectionJson = JSON.parse(fs.readFileSync(collectionFile, "utf8"));
    const envJson = JSON.parse(fs.readFileSync(envFile, "utf8"));

    assert.equal(openApiJson.openapi, "3.1.0");
    assert.equal(
      collectionJson.info?.schema,
      "https://schema.getpostman.com/json/collection/v2.1.0/collection.json"
    );
    assert.equal(collectionJson.auth?.type, "bearer");

    const totalItems = (collectionJson.item || []).reduce(
      (sum, folder) => sum + (Array.isArray(folder.item) ? folder.item.length : 0),
      0
    );
    const totalSpecOps = Object.values(openApiJson.paths || {}).reduce(
      (sum, methodsObj) => sum + Object.keys(methodsObj).length,
      0
    );
    assert.equal(totalItems, totalSpecOps, "Postman collection item count must match OpenAPI operation count 1:1");
    assert.equal(collectionJson.item.length, 10, "Postman collection must organize requests into 10 domain folders");

    // Verify Idempotency-Key header is pre-configured on POST /v1/generations
    const genFolder = collectionJson.item.find((f) => f.name.includes("Generations"));
    assert.ok(genFolder, "Generations folder must exist");
    const postGen = genFolder.item.find((i) => i.request?.method === "POST" && i.request?.url?.raw === "{{base_url}}/v1/generations");
    assert.ok(postGen, "POST /v1/generations request must exist in Postman collection");
    assert.ok(
      postGen.request.header.some((h) => h.key === "Idempotency-Key" && h.value === "{{$guid}}"),
      "POST /v1/generations must include Idempotency-Key: {{$guid}}"
    );

    // Environment has secret access_token placeholder (empty, zero hardcoded secrets)
    const tokenVar = (envJson.values || []).find((v) => v.key === "access_token");
    assert.ok(tokenVar && tokenVar.value === "" && tokenVar.type === "secret");
  });
});
