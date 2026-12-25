import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";

import v1Router from "../../src/api/v1/routes.js";
import { buildOpenApiSpec } from "../../src/api/docs/openapi.js";
import { redisConnection, workerRedisConnection, rateLimitRedisConnection } from "#shared/redis";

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
    assert.equal(spec.paths["/v1/generations"], undefined);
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
});
