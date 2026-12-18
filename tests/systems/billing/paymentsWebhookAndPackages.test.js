import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import express from "express";
import * as billingApiNamespace from "#billing/api";
import { billingRouter, walletRouter } from "#billing/api";
import {
  configureBilling,
  createWalletService,
  WalletError,
  BillingConfigurationError,
} from "#billing/tools";
import {
  toPublicPackage,
  PUBLIC_PACKAGE_FIELDS,
  buildDomainComparison,
  buildModelsComparison,
} from "../../../src/systems/billing/internal/controllers/payments/paymentsUtils.js";
import { v1Headers } from "../../../src/api/v1/middleware/v1Headers.js";
import { v1NotFoundHandler, v1ErrorHandler } from "../../../src/api/v1/middleware/v1ErrorHandler.js";
import { redisConnection, workerRedisConnection, rateLimitRedisConnection } from "#shared/redis";

function assertAllKeysSnakeCase(value, path = "$") {
  if (Array.isArray(value)) {
    value.forEach((item, idx) => assertAllKeysSnakeCase(item, `${path}[${idx}]`));
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [key, nested] of Object.entries(value)) {
    assert.match(
      key,
      /^[a-z0-9_]+$/,
      `Expected snake_case key at ${path}.${key}, got non-snake_case key "${key}"`
    );
    // Do not enforce snake_case inside arbitrary opaque transaction metadata blobs
    if (key !== "metadata") {
      assertAllKeysSnakeCase(nested, `${path}.${key}`);
    }
  }
}

function makeInMemoryBillingSupabase({ wallets = [], transactions = [] } = {}) {
  const walletRows = new Map(wallets.map((w) => [w.user_id, { ...w }]));
  const txRows = transactions.map((t) => ({ ...t }));

  function matchesOrClause(row, clause) {
    const match = /^created_at\.lt\.([^,]+),and\(created_at\.eq\.([^,]+),id\.lt\.([^)]+)\)$/.exec(clause);
    if (!match) return true;
    const [, t1, t2, idLt] = match;
    if (row.created_at < t1) return true;
    if (row.created_at === t2 && row.id < idLt) return true;
    return false;
  }

  return {
    walletRows,
    txRows,
    from(tableName) {
      const state = {
        filters: [],
        orClause: null,
        orders: [],
        limitCount: null,
        inserted: null,
      };
      const builder = {
        select() { return builder; },
        insert(record) { state.inserted = record; return builder; },
        eq(field, value) { state.filters.push({ field, value }); return builder; },
        or(clause) { state.orClause = clause; return builder; },
        order(field, { ascending = true } = {}) { state.orders.push({ field, ascending }); return builder; },
        limit(n) { state.limitCount = n; return builder; },
        async maybeSingle() {
          const { data, error } = await builder._run();
          if (error) return { data: null, error };
          return { data: Array.isArray(data) ? (data[0] ?? null) : data, error: null };
        },
        async single() {
          const { data, error } = await builder._run();
          if (error) return { data: null, error };
          return { data: Array.isArray(data) ? (data[0] ?? null) : data, error: null };
        },
        async then(resolve, reject) {
          try { resolve(await builder._run()); } catch (e) { reject(e); }
        },
        async _run() {
          if (tableName === "wallets") {
            if (state.inserted) {
              const row = {
                id: `wallet-${walletRows.size + 1}`,
                updated_at: "2026-12-18T00:00:00.000Z",
                ...state.inserted,
              };
              walletRows.set(row.user_id, row);
              return { data: row, error: null };
            }
            let rows = [...walletRows.values()];
            for (const f of state.filters) {
              rows = rows.filter((r) => r[f.field] === f.value);
            }
            return { data: rows, error: null };
          }

          let rows = [...txRows];
          for (const f of state.filters) {
            if (f.field === "metadata->>source") {
              rows = rows.filter((r) => r.metadata?.source === f.value);
            } else {
              rows = rows.filter((r) => r[f.field] === f.value);
            }
          }
          if (state.orClause) {
            rows = rows.filter((r) => matchesOrClause(r, state.orClause));
          }
          if (state.orders.length > 0) {
            rows.sort((a, b) => {
              for (const o of state.orders) {
                const av = String(a[o.field] ?? "");
                const bv = String(b[o.field] ?? "");
                if (av !== bv) {
                  return o.ascending ? av.localeCompare(bv) : bv.localeCompare(av);
                }
              }
              return 0;
            });
          }
          if (state.limitCount !== null) {
            rows = rows.slice(0, state.limitCount);
          }
          return { data: rows, error: null };
        },
      };
      return builder;
    },
  };
}

// ─── /v1/wallet & /v1/billing HTTP Boundary Suite ─────────────────────────────
{
describe("P2-T4 — /v1/wallet & /v1/billing Cutover HTTP Boundary Tests", () => {
  let server;
  let baseUrl;
  const WEBHOOK_SECRET = "lemon-secret-test-key-32-chars-long!!"; // gate:allow-secret
  let origSecret;
  let origRateTimeout;
  let origIncr;
  let origExpire;

  let creditCalls = [];
  let activeWalletService = null;
  let activePackageRepo = null;
  let simulatePackagesDbFailure = false;

  const USER_ALICE = "11111111-1111-4111-8111-111111111111";
  const USER_BOB = "22222222-2222-4222-8222-222222222222";
  const WALLET_ALICE = "aaaa1111-1111-4111-8111-111111111111";
  const WALLET_BOB = "bbbb2222-2222-4222-8222-222222222222";

  const TX_HOLD_1 = "10000000-0000-4000-8000-000000000001";
  const TX_HOLD_2 = "10000000-0000-4000-8000-000000000002";
  const TX_DEBIT_DONE = "10000000-0000-4000-8000-000000000003";
  const TX_PURCHASE_1 = "10000000-0000-4000-8000-000000000004";
  const TX_PURCHASE_2 = "10000000-0000-4000-8000-000000000005";
  const TX_BONUS = "10000000-0000-4000-8000-000000000006";
  const TX_BOB_FOREIGN = "20000000-0000-4000-8000-000000000001";

  const SEEDED_PACKAGES = [
    {
      id: "pack_100",
      label: "Starter Pack",
      credits: 100,
      price: 9.99,
      currency: "USD",
      variant_id: "variant_100",
      checkout_url: "https://checkout.lemonsqueezy.com/buy/starter-100",
      popular: false,
      is_trial: false,
      is_active: true,
      sort_order: 1,
      description: "100 starter credits",
      features: ["100 credits"],
      plan_type: "one-time",
      created_at: "2026-10-01T00:00:00.000Z",
      updated_at: "2026-10-01T00:00:00.000Z",
      secret_internal_margin: 0.42,
    },
    {
      id: "pack_500",
      label: "Creator Pack",
      credits: 500,
      price: 39.99,
      currency: "USD",
      variant_id: "variant_500",
      checkout_url: "https://checkout.lemonsqueezy.com/buy/creator-500",
      popular: true,
      is_trial: false,
      is_active: true,
      sort_order: 2,
      description: "500 creator credits",
      features: ["500 credits"],
      plan_type: "one-time",
      created_at: "2026-10-01T00:00:00.000Z",
      updated_at: "2026-10-01T00:00:00.000Z",
    },
    {
      id: "pack_no_checkout",
      label: "Unconfigured Pack",
      credits: 50,
      price: 5.0,
      currency: "USD",
      variant_id: "variant_50",
      checkout_url: null,
      popular: false,
      is_trial: false,
      is_active: true,
      sort_order: 3,
      description: "Missing checkout URL",
      features: [],
      plan_type: "one-time",
      created_at: "2026-10-01T00:00:00.000Z",
      updated_at: "2026-10-01T00:00:00.000Z",
    },
  ];

  function buildSeededWalletService() {
    const mockDb = makeInMemoryBillingSupabase({
      wallets: [
        {
          id: WALLET_ALICE,
          user_id: USER_ALICE,
          balance: 120.5,
          updated_at: "2026-12-18T12:00:00.000Z",
        },
        {
          id: WALLET_BOB,
          user_id: USER_BOB,
          balance: 500,
          updated_at: "2026-12-18T12:00:00.000Z",
        },
      ],
      transactions: [
        {
          id: TX_HOLD_1,
          wallet_id: WALLET_ALICE,
          type: "DEBIT",
          status: "PENDING",
          amount: "15.00",
          reference_id: "gen_hold_alpha",
          metadata: { generation_id: "gen_1" },
          expires_at: "2026-12-18T12:15:00.000Z",
          created_at: "2026-12-18T12:05:00.000Z",
          updated_at: "2026-12-18T12:05:00.000Z",
        },
        {
          id: TX_HOLD_2,
          wallet_id: WALLET_ALICE,
          type: "DEBIT",
          status: "PENDING",
          amount: "25.50",
          reference_id: "gen_hold_beta",
          metadata: { generation_id: "gen_2" },
          expires_at: "2026-12-18T12:14:00.000Z",
          created_at: "2026-12-18T12:04:00.000Z",
          updated_at: "2026-12-18T12:04:00.000Z",
        },
        {
          id: TX_DEBIT_DONE,
          wallet_id: WALLET_ALICE,
          type: "DEBIT",
          status: "COMPLETED",
          amount: "10.00",
          reference_id: "gen_done_gamma",
          metadata: { generation_id: "gen_3" },
          expires_at: "2026-12-18T11:50:00.000Z",
          created_at: "2026-12-18T12:03:00.000Z",
          updated_at: "2026-12-18T12:03:10.000Z",
        },
        {
          id: TX_PURCHASE_1,
          wallet_id: WALLET_ALICE,
          type: "CREDIT",
          status: "COMPLETED",
          amount: "500.00",
          reference_id: "ls_order_5001",
          metadata: { source: "lemon_squeezy", order_id: "5001", package_id: "pack_500" },
          expires_at: null,
          created_at: "2026-12-18T12:02:00.000Z",
          updated_at: "2026-12-18T12:02:00.000Z",
        },
        {
          id: TX_PURCHASE_2,
          wallet_id: WALLET_ALICE,
          type: "CREDIT",
          status: "COMPLETED",
          amount: "100.00",
          reference_id: "ls_order_5000",
          metadata: { source: "lemon_squeezy", orderId: "5000", packageId: "pack_100" },
          expires_at: null,
          created_at: "2026-12-18T12:01:00.000Z",
          updated_at: "2026-12-18T12:01:00.000Z",
        },
        {
          id: TX_BONUS,
          wallet_id: WALLET_ALICE,
          type: "CREDIT",
          status: "COMPLETED",
          amount: "20.00",
          reference_id: "welcome_bonus_1",
          metadata: { source: "signup_bonus" },
          expires_at: null,
          created_at: "2026-12-18T12:00:00.000Z",
          updated_at: "2026-12-18T12:00:00.000Z",
        },
        {
          id: TX_BOB_FOREIGN,
          wallet_id: WALLET_BOB,
          type: "DEBIT",
          status: "PENDING",
          amount: "77.00",
          reference_id: "bob_secret_hold",
          metadata: { secret: "bob-only" },
          expires_at: "2026-12-18T12:20:00.000Z",
          created_at: "2026-12-18T12:06:00.000Z",
          updated_at: "2026-12-18T12:06:00.000Z",
        },
      ],
    });

    const svc = createWalletService({ supabase: mockDb });
    svc.credit = async (params) => {
      creditCalls.push(params);
      return { id: "tx-credited", reference_id: params.referenceId, amount: params.amount };
    };
    return svc;
  }

  before(async () => {
    origSecret = process.env.LEMON_WEBHOOK_SECRET;
    origRateTimeout = process.env.WALLET_RATE_LIMIT_TIMEOUT_MS;
    process.env.LEMON_WEBHOOK_SECRET = WEBHOOK_SECRET;
    process.env.WALLET_RATE_LIMIT_TIMEOUT_MS = "50";

    if (rateLimitRedisConnection) {
      origIncr = rateLimitRedisConnection.incr;
      origExpire = rateLimitRedisConnection.expire;
      rateLimitRedisConnection.incr = async () => 1;
      rateLimitRedisConnection.expire = async () => 1;
    }

    const app = express();
    app.use(v1Headers);
    // Test harness auth injection: only attaches req.user when x-test-user-id header is sent
    app.use((req, _res, next) => {
      const uid = req.headers["x-test-user-id"];
      if (typeof uid === "string" && uid) {
        req.user = {
          id: uid,
          email: typeof req.headers["x-test-user-email"] === "string" ? req.headers["x-test-user-email"] : null,
        };
      }
      if (activeWalletService) {
        req.walletService = activeWalletService;
      }
      next();
    });

    // Mirror production index.js: raw parser for webhook BEFORE global express.json
    app.use((req, res, next) => {
      if (req.path === "/v1/billing/webhooks/lemonsqueezy") {
        return next();
      }
      return express.json({ limit: "1mb" })(req, res, next);
    });

    app.use("/v1/wallet", walletRouter);
    app.use("/v1/billing", billingRouter);
    app.use(v1NotFoundHandler);
    app.use(v1ErrorHandler);

    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    baseUrl = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    process.env.LEMON_WEBHOOK_SECRET = origSecret;
    if (origRateTimeout === undefined) {
      delete process.env.WALLET_RATE_LIMIT_TIMEOUT_MS;
    } else {
      process.env.WALLET_RATE_LIMIT_TIMEOUT_MS = origRateTimeout;
    }
    if (rateLimitRedisConnection && origIncr) {
      rateLimitRedisConnection.incr = origIncr;
      rateLimitRedisConnection.expire = origExpire;
    }
    configureBilling({ walletService: null, creditPackageRepo: null, packageFetcher: null });
    try {
      await redisConnection?.quit().catch(() => redisConnection?.disconnect());
      await workerRedisConnection?.quit().catch(() => workerRedisConnection?.disconnect());
      await rateLimitRedisConnection?.quit().catch(() => rateLimitRedisConnection?.disconnect());
    } catch {}
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  beforeEach(() => {
    creditCalls = [];
    simulatePackagesDbFailure = false;
    activeWalletService = buildSeededWalletService();
    activePackageRepo = {
      async listActivePackages() {
        if (simulatePackagesDbFailure) {
          throw new Error("Simulated packages DB outage");
        }
        return SEEDED_PACKAGES;
      },
      async findActiveById(id) {
        return SEEDED_PACKAGES.find((p) => p.id === id && p.is_active) || null;
      },
      async findCreditsByVariantId(vid) {
        const pkg = SEEDED_PACKAGES.find((p) => p.variant_id === String(vid));
        return pkg ? pkg.credits : null;
      },
      async findCreditsById(id) {
        const pkg = SEEDED_PACKAGES.find((p) => p.id === id);
        return pkg ? pkg.credits : null;
      },
    };
    configureBilling({
      walletService: activeWalletService,
      creditPackageRepo: activePackageRepo,
      packageFetcher: null,
    });
  });

  afterEach(() => {
    configureBilling({ walletService: null, creditPackageRepo: null, packageFetcher: null });
  });

  function signPayload(bodyStrOrBuf, secret = WEBHOOK_SECRET) {
    return crypto.createHmac("sha256", secret).update(bodyStrOrBuf).digest("hex");
  }

  // ── Sealed Surface & Retired Routes ─────────────────────────────────────────

  it("seals #billing/api to walletRouter & billingRouter and retires paymentsRouter, /price, and /balance", async () => {
    assert.deepEqual(Object.keys(billingApiNamespace).sort(), ["billingRouter", "walletRouter"]);
    assert.equal(billingApiNamespace.paymentsRouter, undefined);

    // Webhook route must NEVER have rateLimit or walletRateLimit middleware
    const webhookLayer = billingRouter.stack.find(
      (layer) => layer.route && layer.route.path === "/webhooks/lemonsqueezy"
    );
    assert.ok(webhookLayer, "POST /webhooks/lemonsqueezy must be registered on billingRouter");
    const mwNames = webhookLayer.route.stack.map((s) => s.name);
    assert.ok(!mwNames.includes("rateLimit"), "Webhook must NOT have rateLimit middleware");
    assert.ok(!mwNames.includes("walletRateLimit"), "Webhook must NOT have walletRateLimit middleware");

    const priceRes = await fetch(`${baseUrl}/v1/wallet/price?modelKey=kling`, {
      headers: { "x-test-user-id": USER_ALICE },
    });
    assert.equal(priceRes.status, 404);
    const priceBody = await priceRes.json();
    assert.equal(priceBody.error.code, "route_not_found");

    const balanceRes = await fetch(`${baseUrl}/v1/wallet/balance`, {
      headers: { "x-test-user-id": USER_ALICE },
    });
    assert.equal(balanceRes.status, 404);
    const balanceBody = await balanceRes.json();
    assert.equal(balanceBody.error.code, "route_not_found");
  });

  // ── /v1/wallet Endpoints ────────────────────────────────────────────────────

  it("GET /v1/wallet returns available_credits + held_credits with Cache-Control: no-store", async () => {
    const res = await fetch(`${baseUrl}/v1/wallet`, {
      headers: { "x-test-user-id": USER_ALICE },
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");

    const body = await res.json();
    assertAllKeysSnakeCase(body);
    assert.deepEqual(body, {
      data: {
        wallet_id: WALLET_ALICE,
        user_id: USER_ALICE,
        available_credits: 120.5,
        held_credits: 40.5,
        currency: "credits",
        updated_at: "2026-12-18T12:00:00.000Z",
      },
    });
  });

  it("GET /v1/wallet rejects unauthenticated requests with 401 and Cache-Control: no-store", async () => {
    const res = await fetch(`${baseUrl}/v1/wallet`);
    assert.equal(res.status, 401);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const body = await res.json();
    assert.equal(body.error.type, "authentication_error");
  });

  it("GET /v1/wallet/transactions supports opaque keyset pagination and type/status filters", async () => {
    // Page 1 (limit 2)
    const p1Res = await fetch(`${baseUrl}/v1/wallet/transactions?limit=2`, {
      headers: { "x-test-user-id": USER_ALICE },
    });
    assert.equal(p1Res.status, 200);
    assert.equal(p1Res.headers.get("cache-control"), "no-store");
    const p1 = await p1Res.json();
    assertAllKeysSnakeCase(p1);
    assert.equal(p1.data.length, 2);
    assert.deepEqual(p1.data.map((t) => t.id), [TX_HOLD_1, TX_HOLD_2]);
    assert.equal(p1.data[0].type, "debit");
    assert.equal(p1.data[0].status, "pending");
    assert.equal(p1.data[0].amount, 15);
    assert.equal(p1.meta.limit, 2);
    assert.equal(p1.meta.has_more, true);
    assert.ok(typeof p1.meta.next_cursor === "string");

    // Page 2 using next_cursor
    const p2Res = await fetch(
      `${baseUrl}/v1/wallet/transactions?limit=2&cursor=${encodeURIComponent(p1.meta.next_cursor)}`,
      { headers: { "x-test-user-id": USER_ALICE } }
    );
    assert.equal(p2Res.status, 200);
    const p2 = await p2Res.json();
    assertAllKeysSnakeCase(p2);
    assert.deepEqual(p2.data.map((t) => t.id), [TX_DEBIT_DONE, TX_PURCHASE_1]);
    assert.equal(p2.meta.has_more, true);

    // Filtered query (?type=debit&status=pending)
    const filteredRes = await fetch(`${baseUrl}/v1/wallet/transactions?type=debit&status=pending`, {
      headers: { "x-test-user-id": USER_ALICE },
    });
    assert.equal(filteredRes.status, 200);
    const filtered = await filteredRes.json();
    assert.deepEqual(filtered.data.map((t) => t.id), [TX_HOLD_1, TX_HOLD_2]);
    assert.equal(filtered.meta.has_more, false);
    assert.equal(filtered.meta.next_cursor, null);

    // Invalid filter & tampered cursor -> 400
    const badTypeRes = await fetch(`${baseUrl}/v1/wallet/transactions?type=bogus`, {
      headers: { "x-test-user-id": USER_ALICE },
    });
    assert.equal(badTypeRes.status, 400);
    const badTypeBody = await badTypeRes.json();
    assert.equal(badTypeBody.error.type, "validation_error");
    assert.equal(badTypeBody.error.code, "invalid_parameter");

    const badCursorRes = await fetch(`${baseUrl}/v1/wallet/transactions?cursor=not-valid-base64!`, {
      headers: { "x-test-user-id": USER_ALICE },
    });
    assert.equal(badCursorRes.status, 400);
    const badCursorBody = await badCursorRes.json();
    assert.equal(badCursorBody.error.type, "validation_error");
    assert.equal(badCursorBody.error.code, "invalid_cursor");
  });

  it("GET /v1/wallet/transactions/:id resolves owned UUID or reference_id and returns 404 on foreign/missing", async () => {
    const byIdRes = await fetch(`${baseUrl}/v1/wallet/transactions/${TX_HOLD_1}`, {
      headers: { "x-test-user-id": USER_ALICE },
    });
    assert.equal(byIdRes.status, 200);
    const byId = await byIdRes.json();
    assertAllKeysSnakeCase(byId);
    assert.equal(byId.data.id, TX_HOLD_1);
    assert.equal(byId.data.reference_id, "gen_hold_alpha");
    assert.equal(byId.data.type, "debit");
    assert.equal(byId.data.status, "pending");

    const byRefRes = await fetch(`${baseUrl}/v1/wallet/transactions/ls_order_5001`, {
      headers: { "x-test-user-id": USER_ALICE },
    });
    assert.equal(byRefRes.status, 200);
    const byRef = await byRefRes.json();
    assert.equal(byRef.data.id, TX_PURCHASE_1);
    assert.equal(byRef.data.type, "credit");

    // Foreign user's transaction -> 404 transaction_not_found
    const foreignRes = await fetch(`${baseUrl}/v1/wallet/transactions/${TX_BOB_FOREIGN}`, {
      headers: { "x-test-user-id": USER_ALICE },
    });
    assert.equal(foreignRes.status, 404);
    const foreignBody = await foreignRes.json();
    assert.equal(foreignBody.error.type, "not_found_error");
    assert.equal(foreignBody.error.code, "transaction_not_found");

    // Foreign user's reference_id -> 404 transaction_not_found
    const foreignRefRes = await fetch(`${baseUrl}/v1/wallet/transactions/bob_secret_hold`, {
      headers: { "x-test-user-id": USER_ALICE },
    });
    assert.equal(foreignRefRes.status, 404);
    const foreignRefBody = await foreignRefRes.json();
    assert.equal(foreignRefBody.error.code, "transaction_not_found");
  });

  // ── /v1/billing/packages ────────────────────────────────────────────────────

  it("GET /v1/billing/packages is public, sets Cache-Control: public, max-age=300, strips secrets, and omits models_comparison by default", async () => {
    const res = await fetch(`${baseUrl}/v1/billing/packages`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "public, max-age=300");

    const body = await res.json();
    assertAllKeysSnakeCase(body);
    assert.equal(body.meta, undefined, "models_comparison must be omitted unless include_comparison=true");
    assert.equal(body.data.length, 3);
    assert.equal(body.data[0].id, "pack_100");
    assert.equal(body.data[0].variant_id, undefined, "variant_id must never leak");
    assert.equal(body.data[0].checkout_url, undefined, "checkout_url must never leak");
    assert.equal(body.data[0].secret_internal_margin, undefined, "extra DB fields must never leak");
  });

  it("GET /v1/billing/packages?include_comparison=true includes snake_case meta.models_comparison", async () => {
    const res = await fetch(`${baseUrl}/v1/billing/packages?include_comparison=true`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "public, max-age=300");

    const body = await res.json();
    assertAllKeysSnakeCase(body);
    assert.ok(Array.isArray(body.meta?.models_comparison?.image));
    assert.ok(Array.isArray(body.meta?.models_comparison?.video));
    assert.ok(body.meta.models_comparison.image.length > 0);
    assert.ok(body.meta.models_comparison.video.length > 0);

    const invalidRes = await fetch(`${baseUrl}/v1/billing/packages?include_comparison=maybe`);
    assert.equal(invalidRes.status, 400);
    const invalidBody = await invalidRes.json();
    assert.equal(invalidBody.error.code, "invalid_parameter");
    assert.equal(invalidBody.error.param, "include_comparison");

    simulatePackagesDbFailure = true;
    const outageRes = await fetch(`${baseUrl}/v1/billing/packages`);
    assert.equal(outageRes.status, 503);
    assert.notEqual(outageRes.headers.get("cache-control"), "public, max-age=300");
    const outageBody = await outageRes.json();
    assert.equal(outageBody.error.type, "upstream_error");
    assert.equal(outageBody.error.code, "service_unavailable");
    assert.equal(outageBody.error.retryable, true);
  });

  // ── /v1/billing/checkout ────────────────────────────────────────────────────

  it("POST /v1/billing/checkout enforces strict snake_case package_id and returns 201 Created", async () => {
    // Unauthenticated -> 401
    const unauthRes = await fetch(`${baseUrl}/v1/billing/checkout`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ package_id: "pack_100" }),
    });
    assert.equal(unauthRes.status, 401);
    assert.equal(unauthRes.headers.get("cache-control"), "no-store");

    // Legacy camelCase packageId rejected strictly -> 400
    const camelRes = await fetch(`${baseUrl}/v1/billing/checkout`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-test-user-id": USER_ALICE,
        "x-test-user-email": "alice@example.com",
      },
      body: JSON.stringify({ packageId: "pack_100" }),
    });
    assert.equal(camelRes.status, 400);
    const camelBody = await camelRes.json();
    assert.equal(camelBody.error.type, "validation_error");
    assert.equal(camelBody.error.code, "invalid_parameter");

    // Valid snake_case -> 201 Created
    const okRes = await fetch(`${baseUrl}/v1/billing/checkout`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-test-user-id": USER_ALICE,
        "x-test-user-email": "alice@example.com",
      },
      body: JSON.stringify({ package_id: "pack_100" }),
    });
    assert.equal(okRes.status, 201);
    assert.equal(okRes.headers.get("cache-control"), "no-store");
    const okBody = await okRes.json();
    assertAllKeysSnakeCase(okBody);

    const parsedUrl = new URL(okBody.data.checkout_url);
    assert.equal(parsedUrl.origin + parsedUrl.pathname, "https://checkout.lemonsqueezy.com/buy/starter-100");
    assert.equal(parsedUrl.searchParams.get("checkout[email]"), "alice@example.com");
    assert.equal(parsedUrl.searchParams.get("checkout[custom][user_id]"), USER_ALICE);
    assert.equal(parsedUrl.searchParams.get("checkout[custom][package_id]"), "pack_100");
    assert.deepEqual(okBody.data.package, {
      id: "pack_100",
      label: "Starter Pack",
      credits: 100,
      price: 9.99,
      currency: "USD",
    });

    // Missing package -> 404 package_not_found
    const missingRes = await fetch(`${baseUrl}/v1/billing/checkout`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-test-user-id": USER_ALICE,
        "x-test-user-email": "alice@example.com",
      },
      body: JSON.stringify({ package_id: "pack_does_not_exist" }),
    });
    assert.equal(missingRes.status, 404);
    const missingBody = await missingRes.json();
    assert.equal(missingBody.error.code, "package_not_found");

    // Unconfigured checkout_url -> 503
    const uncfgRes = await fetch(`${baseUrl}/v1/billing/checkout`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-test-user-id": USER_ALICE,
        "x-test-user-email": "alice@example.com",
      },
      body: JSON.stringify({ package_id: "pack_no_checkout" }),
    });
    assert.equal(uncfgRes.status, 503);
    const uncfgBody = await uncfgRes.json();
    assert.equal(uncfgBody.error.code, "service_unavailable");
  });

  // ── /v1/billing/purchases (fixes live .filter crash) ────────────────────────

  it("GET /v1/billing/purchases fixes legacy .filter crash and returns cursor-paginated Lemon Squeezy purchases", async () => {
    const p1Res = await fetch(`${baseUrl}/v1/billing/purchases?limit=1`, {
      headers: { "x-test-user-id": USER_ALICE },
    });
    assert.equal(p1Res.status, 200);
    assert.equal(p1Res.headers.get("cache-control"), "no-store");
    const p1 = await p1Res.json();
    assertAllKeysSnakeCase(p1);
    assert.equal(p1.data.length, 1);
    assert.deepEqual(p1.data[0], {
      id: TX_PURCHASE_1,
      credits: 500,
      order_id: "5001",
      package_id: "pack_500",
      status: "completed",
      created_at: "2026-12-18T12:02:00.000Z",
    });
    assert.equal(p1.meta.limit, 1);
    assert.equal(p1.meta.has_more, true);
    assert.ok(typeof p1.meta.next_cursor === "string");

    // Page 2 confirms historical camelCase metadata (orderId/packageId) works AND non-lemon_squeezy bonus credit is excluded
    const p2Res = await fetch(
      `${baseUrl}/v1/billing/purchases?limit=1&cursor=${encodeURIComponent(p1.meta.next_cursor)}`,
      { headers: { "x-test-user-id": USER_ALICE } }
    );
    assert.equal(p2Res.status, 200);
    const p2 = await p2Res.json();
    assertAllKeysSnakeCase(p2);
    assert.equal(p2.data.length, 1);
    assert.deepEqual(p2.data[0], {
      id: TX_PURCHASE_2,
      credits: 100,
      order_id: "5000",
      package_id: "pack_100",
      status: "completed",
      created_at: "2026-12-18T12:01:00.000Z",
    });
    assert.equal(p2.meta.has_more, false);
    assert.equal(p2.meta.next_cursor, null);
  });

  // ── /v1/billing/webhooks/lemonsqueezy ───────────────────────────────────────

  it("TEST WEBHOOK-1: Invalid HMAC signature returns 401 invalid_signature and does not credit", async () => {
    const payload = JSON.stringify({
      meta: { event_name: "order_created" },
      data: { id: "order_1", attributes: { status: "paid" } },
    });

    const res = await fetch(`${baseUrl}/v1/billing/webhooks/lemonsqueezy`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Signature": "deadbeef00112233",
      },
      body: payload,
    });

    assert.equal(res.status, 401);
    const body = await res.json();
    assert.equal(body.error.type, "authentication_error");
    assert.equal(body.error.code, "invalid_signature");
    assert.equal(creditCalls.length, 0);
  });

  it("TEST WEBHOOK-2: Valid signature on unknown event returns 200 ignored and does not credit", async () => {
    const payload = JSON.stringify({
      meta: { event_name: "subscription_resumed" },
      data: { id: "sub_1", attributes: { status: "active" } },
    });
    const sig = signPayload(payload);

    const res = await fetch(`${baseUrl}/v1/billing/webhooks/lemonsqueezy`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Signature": sig,
      },
      body: payload,
    });

    assert.equal(res.status, 200);
    const body = await res.json();
    assertAllKeysSnakeCase(body);
    assert.deepEqual(body, {
      data: {
        received: true,
        ignored: true,
        event_name: "subscription_resumed",
      },
    });
    assert.equal(creditCalls.length, 0);
  });

  it("TEST WEBHOOK-3: Valid signature on non-paid order returns 200 skipped and does not credit", async () => {
    const payload = JSON.stringify({
      meta: {
        event_name: "order_created",
        custom_data: { user_id: USER_ALICE },
      },
      data: {
        id: "order_pending_1",
        attributes: { status: "pending" },
      },
    });
    const sig = signPayload(payload);

    const res = await fetch(`${baseUrl}/v1/billing/webhooks/lemonsqueezy`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Signature": sig,
      },
      body: payload,
    });

    assert.equal(res.status, 200);
    const body = await res.json();
    assertAllKeysSnakeCase(body);
    assert.deepEqual(body, {
      data: {
        received: true,
        skipped: true,
        order_id: "order_pending_1",
        status: "pending",
      },
    });
    assert.equal(creditCalls.length, 0);
  });

  it("TEST WEBHOOK-4: Valid signature on paid order credits wallet with ls_order_<id> and returns 200", async () => {
    const payload = JSON.stringify({
      meta: {
        event_name: "order_created",
        custom_data: { user_id: USER_ALICE, package_id: "pack_100" },
      },
      data: {
        id: "998811",
        attributes: {
          status: "paid",
          first_order_item: { variant_id: "variant_100" },
        },
      },
    });
    const sig = signPayload(payload);

    const res = await fetch(`${baseUrl}/v1/billing/webhooks/lemonsqueezy`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Signature": sig,
      },
      body: payload,
    });

    assert.equal(res.status, 200);
    const body = await res.json();
    assertAllKeysSnakeCase(body);
    assert.deepEqual(body, {
      data: {
        received: true,
        credited: true,
        order_id: "998811",
        credits: 100,
      },
    });

    assert.equal(creditCalls.length, 1);
    assert.equal(creditCalls[0].userId, USER_ALICE);
    assert.equal(creditCalls[0].amount, 100);
    assert.equal(creditCalls[0].referenceId, "ls_order_998811");
    assert.equal(creditCalls[0].metadata.source, "lemon_squeezy");
    assert.equal(creditCalls[0].metadata.order_id, "998811");
  });

  it("TEST WEBHOOK-5: Duplicate/replayed webhook (DUPLICATE_TRANSACTION) returns 200 { received: true, duplicate: true }", async () => {
    activeWalletService.credit = async ({ referenceId }) => {
      const err = new WalletError(`Transaction ${referenceId} already exists (duplicate)`, "DUPLICATE_TRANSACTION");
      err.code = "DUPLICATE_TRANSACTION";
      throw err;
    };

    const payload = JSON.stringify({
      meta: {
        event_name: "order_created",
        custom_data: { user_id: USER_ALICE, package_id: "pack_100" },
      },
      data: {
        id: "998811",
        attributes: {
          status: "paid",
          first_order_item: { variant_id: "variant_100" },
        },
      },
    });
    const sig = signPayload(payload);

    const res = await fetch(`${baseUrl}/v1/billing/webhooks/lemonsqueezy`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Signature": sig,
      },
      body: payload,
    });

    assert.equal(res.status, 200);
    const body = await res.json();
    assertAllKeysSnakeCase(body);
    assert.deepEqual(body, {
      data: {
        received: true,
        duplicate: true,
      },
    });
  });

  it("TEST WEBHOOK-6: Payload with whitespace, escaped slashes, unicode escapes, and custom key order signed over RAW bytes", async () => {
    const rawPayloadString =
      '{\n  "meta":   {\n    "event_name": "order_created",\n    "custom_data": {\n      "zeta_order": "first",\n      "user_id": "\\u0075ser-alice",\n      "package_id": "pack_100"\n    }\n  },\n  "data": {\n    "id": "998822",\n    "attributes": {\n      "status": "paid",\n      "invoice_url": "https:\\/\\/example.com\\/invoices\\/123",\n      "first_order_item": {\n        "variant_id": "variant_100"\n      }\n    }\n  }\n}';
    const rawBuffer = Buffer.from(rawPayloadString, "utf8");
    const sig = signPayload(rawBuffer);

    const res = await fetch(`${baseUrl}/v1/billing/webhooks/lemonsqueezy`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Signature": sig,
      },
      body: rawBuffer,
    });

    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body, {
      data: {
        received: true,
        credited: true,
        order_id: "998822",
        credits: 100,
      },
    });
    assert.equal(creditCalls.length, 1);
    assert.equal(creditCalls[0].userId, "user-alice");
  });

  it("TEST WEBHOOK-7: Webhook rejects non-Buffer body without falling back to JSON.stringify (forwards 400 to next)", async () => {
    const fakeReq = {
      body: { meta: { event_name: "order_created" } },
      headers: { "x-signature": "dummy" },
    };
    let forwardedErr = null;
    const fakeRes = {
      status() { throw new Error("Must forward error to next(err)"); },
      json() { throw new Error("Must forward error to next(err)"); },
    };

    const { handleWebhook } = await import("../../../src/systems/billing/internal/controllers/paymentsController.js");
    await handleWebhook(fakeReq, fakeRes, (err) => {
      forwardedErr = err;
    });

    assert.ok(forwardedErr, "handleWebhook must forward error to next(err)");
    assert.equal(forwardedErr.statusCode, 400);
    assert.equal(forwardedErr.code, "raw_body_required");
  });

  it("TEST WEBHOOK-8: Webhook returns HTTP 500 when credit() fails closed with BillingConfigurationError", async () => {
    activeWalletService.credit = async () => {
      throw new BillingConfigurationError("[WalletService] RPC credit_wallet missing (PGRST202 / schema cache): fail closed");
    };

    const payload = {
      meta: {
        event_name: "order_created",
        custom_data: { user_id: "user-webhook-err", package_id: "pack_100" },
      },
      data: {
        id: "order_99999",
        attributes: {
          status: "paid",
          first_order_item: { variant_id: "variant_100" },
        },
      },
    };
    const rawBuffer = Buffer.from(JSON.stringify(payload));
    const sig = signPayload(rawBuffer);

    const res = await fetch(`${baseUrl}/v1/billing/webhooks/lemonsqueezy`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Signature": sig,
      },
      body: rawBuffer,
    });

    assert.equal(res.status, 500, "Webhook must return HTTP 500 when credit() fails closed so payment provider retries");
    const body = await res.json();
    assert.equal(body.error.type, "internal_error");
    assert.equal(body.error.code, "internal_server_error");
  });
});
}

// ─── Source: paymentsUtils.test.js ────────────────────────────────────────────
{
describe("PaymentsUtils — toPublicPackage Allowlist & snake_case Model Comparison", () => {
    const legacyBlocklist = (pkg) => {
        const sensitive = new Set(["variant_id", "checkout_url"]);
        return Object.fromEntries(
            Object.entries(pkg).filter(([key]) => !sensitive.has(key))
        );
    };

    const fullPackage = {
        id: "pkg-1",
        label: "Starter Pack",
        credits: 100,
        price: 9.99,
        currency: "USD",
        variant_id: "var_12345",
        checkout_url: "https://lemon.squeezy/checkout/123",
        popular: false,
        is_trial: false,
        is_active: true,
        sort_order: 1,
        description: "Best for starters",
        features: ["feature 1", "feature 2"],
        plan_type: "one_time",
        created_at: "2026-10-01T00:00:00Z",
        updated_at: "2026-10-01T00:00:00Z",
    };

    it("matches legacy blocklist output for standard schema fields", () => {
        const expected = legacyBlocklist(fullPackage);
        const actual = toPublicPackage(fullPackage);

        assert.deepEqual(actual, expected);
        assert.equal(actual.variant_id, undefined);
        assert.equal(actual.checkout_url, undefined);
        assert.equal(actual.id, "pkg-1");
        assert.equal(actual.credits, 100);
    });

    it("drops unknown extra columns that legacy blocklist would have leaked", () => {
        const packageWithExtraColumns = {
            ...fullPackage,
            admin_profit_margin: 0.45,
            secret_billing_tag: "INTERNAL_ONLY",
            unexpected_database_field: "SHOULD_NOT_LEAK",
        };

        const leakedByLegacy = legacyBlocklist(packageWithExtraColumns);
        assert.equal(leakedByLegacy.admin_profit_margin, 0.45, "Legacy blocklist leaks unknown columns");

        const actual = toPublicPackage(packageWithExtraColumns);
        assert.equal(actual.admin_profit_margin, undefined, "Allowlist drops admin_profit_margin");
        assert.equal(actual.secret_billing_tag, undefined, "Allowlist drops secret_billing_tag");
        assert.equal(actual.unexpected_database_field, undefined, "Allowlist drops unexpected_database_field");
        assert.equal(actual.variant_id, undefined, "Allowlist drops variant_id");
        assert.equal(actual.checkout_url, undefined, "Allowlist drops checkout_url");
    });

    it("handles null, undefined, and non-object inputs safely", () => {
        assert.deepEqual(toPublicPackage(null), {});
        assert.deepEqual(toPublicPackage(undefined), {});
        assert.deepEqual(toPublicPackage("invalid"), {});
        assert.deepEqual(toPublicPackage(123), {});
    });

    it("PUBLIC_PACKAGE_FIELDS is frozen and contains all expected public fields", () => {
        assert.ok(Object.isFrozen(PUBLIC_PACKAGE_FIELDS));
        assert.ok(PUBLIC_PACKAGE_FIELDS.includes("id"));
        assert.ok(PUBLIC_PACKAGE_FIELDS.includes("label"));
        assert.ok(PUBLIC_PACKAGE_FIELDS.includes("credits"));
        assert.ok(PUBLIC_PACKAGE_FIELDS.includes("price"));
        assert.ok(PUBLIC_PACKAGE_FIELDS.includes("sort_order"));
        assert.ok(PUBLIC_PACKAGE_FIELDS.includes("is_active"));
        assert.ok(!PUBLIC_PACKAGE_FIELDS.includes("variant_id"));
        assert.ok(!PUBLIC_PACKAGE_FIELDS.includes("checkout_url"));
    });

    it("buildDomainComparison and buildModelsComparison scope by generation task and emit 100% snake_case sorted counts", () => {
        const packages = [
            { id: "pkg-starter", credits: 100 },
            { id: "pkg-pro", credits: 1000 },
        ];

        const videoComparison = buildDomainComparison({
            domain: "video",
            defaultParams: { duration: 5, resolution: "720p" },
            defaultCost: 20,
            unitLabel: "video",
            basis: { duration_seconds: 5, resolution: "720p" },
            packages,
        });

        assert.ok(videoComparison.length > 0, "Expected video_generation models in comparison");
        assertAllKeysSnakeCase(videoComparison);
        const videoKeys = new Set(videoComparison.map((m) => m.key));
        assert.ok(videoKeys.has("kling_3_0_pro"), "Expected kling_3_0_pro in video comparison");
        assert.equal(videoKeys.has("cinema_studio_4"), false, "cinema_studio_4 must not distort video_generation comparison");
        assert.equal(videoKeys.has("topaz_upscale_video_creative"), false, "video_upscale models must not distort video_generation comparison");

        for (let i = 0; i < videoComparison.length; i += 1) {
            const item = videoComparison[i];
            assert.ok(Number.isFinite(item.credits_per_generation) && item.credits_per_generation > 0);
            assert.equal(item.package_counts.length, 2);
            assert.equal(item.package_counts[1].package_id, "pkg-pro");
            assert.equal(item.package_counts[1].count, Math.floor(1000 / item.credits_per_generation));
            if (i > 0) {
                assert.ok(videoComparison[i - 1].credits_per_generation <= item.credits_per_generation);
            }
        }

        const fullComparison = buildModelsComparison(packages);
        assertAllKeysSnakeCase(fullComparison);
        const imageKeys = new Set(fullComparison.image.map((m) => m.key));
        assert.ok(imageKeys.has("nano_banana_2_1"));
        assert.equal(imageKeys.has("ads_studio"), false, "ads_studio must not distort image_generation comparison");
        assert.equal(imageKeys.has("seedream_5_5_layers"), false, "image_layers must not distort image_generation comparison");
        assert.equal(fullComparison.video.length, videoComparison.length);
    });
});
}
