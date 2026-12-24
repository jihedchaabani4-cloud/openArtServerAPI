import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";

import { rateLimit, walletRateLimit } from "#identity/tools";
import { buildTestApp, startTestServer } from "../../helpers/testHttpServer.js";

describe("System 5: Identity Rate Limit Middleware (#identity/tools — real production middleware)", () => {
  const servers = [];

  after(async () => {
    for (const s of servers) await s.close();
  });

  it("throws immediately for an unknown rate-limit policy", () => {
    assert.throws(() => rateLimit("nonExistentPolicy"), /unknown.*policy/i);
  });

  it("emits RateLimit-* headers on allowed requests, retains tightest bucket across chained limiters, and returns 429 + Retry-After with canonical v1 envelope", async () => {
    const app = buildTestApp({
      routers: [
        {
          path: "/v1/rl-test",
          router: [
            rateLimit("loginIp"),
            rateLimit("loginEmail"),
            (req, res) => res.status(200).json({ data: { ok: true } }),
          ],
        },
        {
          path: "/v1/wallet-rl",
          router: [
            walletRateLimit("walletRead"),
            (req, res) => res.status(200).json({ data: { ok: true } }),
          ],
        },
      ],
    });
    const server = await startTestServer(app);
    servers.push(server);

    const first = await server.fetchJson("/v1/rl-test", {
      method: "POST",
      json: { email: "  Alice@Example.COM " },
    });
    assert.equal(first.status, 200);
    assert.ok(Number(first.headers.get("ratelimit-limit")) > 0);
    assert.ok(first.headers.get("ratelimit-remaining") !== null);
    assert.ok(Number(first.headers.get("ratelimit-reset")) >= 1);

    // Exhaust loginEmail using mixed-case email normalization (Alice@Example.COM == alice@example.com)
    let hit429 = null;
    for (let i = 0; i < 30; i += 1) {
      const res = await server.fetchJson("/v1/rl-test", {
        method: "POST",
        json: { email: i % 2 === 0 ? "alice@example.com" : "ALICE@example.com" },
      });
      if (res.status === 429) {
        hit429 = res;
        break;
      }
    }
    assert.ok(hit429, "Expected 429 after exhausting loginEmail bucket with normalized emails");
    assert.equal(hit429.body.error.code, "rate_limit_exceeded");
    assert.ok(Number(hit429.headers.get("retry-after")) >= 1);
    assert.equal(hit429.headers.get("ratelimit-remaining"), "0");

    const walletOk = await server.fetchJson("/v1/wallet-rl");
    assert.equal(walletOk.status, 200);
  });

  it("enforces in-memory insurance limiter when Redis is unavailable (Wave 1 outage-bypass fix)", async () => {
    const script = `
      import express from "express";
      import http from "node:http";
      import { rateLimit } from "#identity/tools";
      import { rateLimitRedisConnection } from "#shared/redis";
      import { v1Headers } from "./src/api/v1/middleware/v1Headers.js";

      // Force Redis outage through the external Redis boundary
      rateLimitRedisConnection.eval = async () => { throw new Error("Redis ECONNREFUSED"); };
      rateLimitRedisConnection.sendCommand = async () => { throw new Error("Redis ECONNREFUSED"); };

      const app = express();
      app.use(express.json());
      app.use(v1Headers);
      app.post("/v1/auth/login", rateLimit("loginIp"), (req, res) => res.status(200).json({ ok: true }));

      const server = http.createServer(app);
      await new Promise((r) => server.listen(0, "127.0.0.1", r));
      const { port } = server.address();

      const statuses = [];
      let retryAfter = null;
      let errCode = null;
      for (let i = 0; i < 40; i += 1) {
        const res = await fetch(\`http://127.0.0.1:\${port}/v1/auth/login\`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email: "a@b.com" }),
        });
        statuses.push(res.status);
        if (res.status === 429) {
          retryAfter = res.headers.get("retry-after");
          const body = await res.json();
          errCode = body?.error?.code;
          break;
        }
      }
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
      await rateLimitRedisConnection.quit().catch(() => rateLimitRedisConnection.disconnect());
      console.log(JSON.stringify({ statuses, retryAfter, errCode }));
    `;

    const out = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
        env: {
          ...process.env,
          NODE_ENV: "production",
          RATE_LIMIT_STORE: "redis",
          REDIS_URL: "redis://127.0.0.1:1",
          JWT_SECRET: "a".repeat(32),
          RATE_LIMIT_TIMEOUT_MS: "25",
          SUPABASE_URL: "https://test.supabase.co",
          SUPABASE_ANON_KEY: "test-anon-key",
          SUPABASE_SERVICE_ROLE_KEY: "test-service-role-key",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    });

    assert.equal(out.code, 0, out.stderr);
    const jsonLine = out.stdout.trim().split(/\r?\n/).filter((l) => l.startsWith("{")).pop();
    const parsed = JSON.parse(jsonLine);
    assert.ok(parsed.statuses.includes(200), "Expected initial requests to succeed via insurance limiter");
    assert.ok(parsed.statuses.includes(429), "Expected Redis outage on insurance policy to enforce 429 cap (not fail wide open)");
    assert.equal(parsed.errCode, "rate_limit_exceeded");
    assert.ok(Number(parsed.retryAfter) >= 1);
  });
});
