import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";

import * as identityApi from "#identity/api";
import * as identityTools from "#identity/tools";
import { authRouter } from "#identity/api";
import {
  requireAuth,
  configureIdentityHooks,
  getAuthUserById,
} from "#identity/tools";
import { supabase, supabaseAdmin } from "#shared/db/supabase.js";
import { buildTestApp, startTestServer } from "../../helpers/testHttpServer.js";

const USER_1 = {
  id: "11111111-1111-4111-8111-111111111111",
  email: "alice@example.com",
  role: "authenticated",
  app_metadata: {},
  user_metadata: { name: "Alice" },
};

describe("System 5: Identity Auth API & Session Lifecycle (#identity/api & #identity/tools)", () => {
  let server;
  let origGetUser;
  let origSignInWithPassword;
  let origSignUp;
  let origRefreshSession;
  let origSignInWithOAuth;
  let origExchangeCodeForSession;
  let origAdminGetUserById;
  let ensureAccountCalls;

  before(async () => {
    origGetUser = supabase.auth.getUser;
    origSignInWithPassword = supabase.auth.signInWithPassword;
    origSignUp = supabase.auth.signUp;
    origRefreshSession = supabase.auth.refreshSession;
    origSignInWithOAuth = supabase.auth.signInWithOAuth;
    origExchangeCodeForSession = supabase.auth.exchangeCodeForSession;
    origAdminGetUserById = supabaseAdmin.auth.admin.getUserById;

    configureIdentityHooks({
      ensureDefaultProject: async (userId) => {
        ensureAccountCalls.push(userId);
      },
    });

    const app = buildTestApp({
      routers: [
        { path: "/v1/auth", router: authRouter },
        {
          path: "/v1/protected",
          router: (req, res, next) =>
            requireAuth(req, res, (err) => {
              if (err) return next(err);
              res.status(200).json({ data: { user_id: req.user.id, email: req.user.email } });
            }),
        },
      ],
    });
    server = await startTestServer(app);
  });

  after(async () => {
    supabase.auth.getUser = origGetUser;
    supabase.auth.signInWithPassword = origSignInWithPassword;
    supabase.auth.signUp = origSignUp;
    supabase.auth.refreshSession = origRefreshSession;
    supabase.auth.signInWithOAuth = origSignInWithOAuth;
    supabase.auth.exchangeCodeForSession = origExchangeCodeForSession;
    supabaseAdmin.auth.admin.getUserById = origAdminGetUserById;
    configureIdentityHooks({ ensureDefaultProject: null });
    if (server) await server.close();
  });

  beforeEach(() => {
    ensureAccountCalls = [];
    supabase.auth.getUser = async (token) => {
      if (token === "valid-access-token") return { data: { user: USER_1 }, error: null };
      if (token === "refreshed-access-token") return { data: { user: USER_1 }, error: null };
      return { data: { user: null }, error: { message: "Invalid or expired JWT" } };
    };
    supabase.auth.refreshSession = async ({ refresh_token }) => {
      if (refresh_token === "valid-refresh-token") {
        return {
          data: {
            user: USER_1,
            session: {
              access_token: "refreshed-access-token", // gate:allow-secret
              refresh_token: "new-refresh-token", // gate:allow-secret
              expires_in: 3600,
            },
          },
          error: null,
        };
      }
      return { data: { user: null, session: null }, error: { message: "Refresh expired" } };
    };
  });

  it("seals #identity/api and #identity/tools without leaking internal test hooks", () => {
    assert.deepEqual(Object.keys(identityApi).sort(), ["authRouter", "v1OpenApiRoutes"]);
    for (const forbidden of [
      "resetLimitersForTest",
      "setLimiterForTest",
      "setJwksFetcherForTest",
      "setJwtClockForTest",
    ]) {
      assert.equal(forbidden in identityTools, false, `${forbidden} must not be exported on #identity/tools`);
    }
    assert.equal(typeof identityTools.requireAuth, "function");
    assert.equal(typeof identityTools.rateLimit, "function");
    assert.equal(typeof identityTools.walletRateLimit, "function");
    assert.equal(typeof identityTools.getAuthUserById, "function");
  });

  it("handles signup, login, getMe (no-store), and logout cookie clearing over real HTTP", async () => {
    supabase.auth.signUp = async ({ email }) => ({
      data: { user: { ...USER_1, email }, session: null },
      error: null,
    });
    supabase.auth.signInWithPassword = async ({ email }) => ({
      data: {
        user: { ...USER_1, email },
        session: { access_token: "valid-access-token", refresh_token: "valid-refresh-token" }, // gate:allow-secret
      },
      error: null,
    });

    const signupRes = await server.fetchJson("/v1/auth/signup", {
      method: "POST",
      json: { email: "new@example.com", password: "StrongPassword123!" }, // gate:allow-secret
    });
    assert.equal(signupRes.status, 201);
    assert.equal(signupRes.headers.get("cache-control"), "no-store");
    assert.equal(signupRes.body.data.requires_email_confirmation, true);

    const loginRes = await server.fetchJson("/v1/auth/login", {
      method: "POST",
      json: { email: "alice@example.com", password: "StrongPassword123!" }, // gate:allow-secret
    });
    assert.equal(loginRes.status, 200);
    assert.equal(loginRes.body.data.user.id, USER_1.id);
    const setCookies = loginRes.headers.getSetCookie?.() || [];
    assert.ok(setCookies.some((c) => /HttpOnly/i.test(c)), "Expected HttpOnly auth cookie");

    const meAnon = await server.fetchJson("/v1/auth/me");
    assert.equal(meAnon.status, 200);
    assert.equal(meAnon.body.data.user, null);

    const meBearer = await server.fetchJson("/v1/auth/me", {
      headers: { Authorization: "Bearer valid-access-token" },
    });
    assert.equal(meBearer.status, 200);
    assert.equal(meBearer.body.data.user.id, USER_1.id);
    assert.ok(ensureAccountCalls.includes(USER_1.id));

    const logoutRes = await server.fetchJson("/v1/auth/logout", { method: "POST" });
    assert.equal(logoutRes.status, 200);
    assert.equal(logoutRes.body.data.logged_out, true);
  });

  it("rejects ?api_key= query params and refuses cookie fallback when explicit Bearer token is invalid", async () => {
    const apiKeyRes = await server.fetchJson("/v1/protected?api_key=secret-key", {
      headers: { Authorization: "Bearer valid-access-token" },
    });
    assert.equal(apiKeyRes.status, 401);
    assert.equal(apiKeyRes.body.error.code, "api_key_in_query_forbidden");

    const apiKeyMe = await server.fetchJson("/v1/auth/me?api_key=secret-key");
    assert.equal(apiKeyMe.status, 401);
    assert.equal(apiKeyMe.body.error.code, "api_key_in_query_forbidden");

    const badBearerWithGoodCookie = await server.fetchJson("/v1/protected", {
      headers: {
        Authorization: "Bearer bogus-token",
        Cookie: "sb-access-token=valid-access-token; sb-refresh-token=valid-refresh-token",
      },
    });
    assert.equal(badBearerWithGoodCookie.status, 401);
    assert.equal(badBearerWithGoodCookie.body.error.code, "invalid_token");

    const malformedAuth = await server.fetchJson("/v1/auth/me", {
      headers: {
        Authorization: "Basic abc123",
        Cookie: "sb-access-token=valid-access-token",
      },
    });
    assert.equal(malformedAuth.status, 401);
  });

  it("refreshes expired cookie session on requireAuth and clears cookies when refresh fails", async () => {
    const refreshed = await server.fetchJson("/v1/protected", {
      headers: {
        Cookie: "access_token=expired-token; refresh_token=valid-refresh-token",
      },
    });
    assert.equal(refreshed.status, 200);
    assert.equal(refreshed.body.data.user_id, USER_1.id);
    const rotated = refreshed.headers.getSetCookie?.() || [];
    assert.ok(rotated.some((c) => /access_token=refreshed-access-token/.test(c)), "Expected rotated access_token cookie");

    const refreshFailed = await server.fetchJson("/v1/protected", {
      headers: {
        Cookie: "access_token=expired-token; refresh_token=dead-refresh-token",
      },
    });
    assert.equal(refreshFailed.status, 401);
    const cleared = refreshFailed.headers.getSetCookie?.() || [];
    assert.ok(
      cleared.some((c) => /access_token=;/.test(c) || /Max-Age=0/i.test(c) || /Expires=Thu, 01 Jan 1970/i.test(c)),
      "Expected auth cookies to be cleared when refresh fails"
    );
  });

  it("handles OAuth redirect endpoints (google, microsoft) with PKCE challenge and callback validation", async () => {
    const gRes = await fetch(`${server.baseUrl}/v1/auth/google`, { redirect: "manual" });
    assert.equal(gRes.status, 302);
    const gLoc = gRes.headers.get("location") || "";
    assert.match(gLoc, /\/auth\/v1\/authorize\?provider=google/);
    assert.match(gLoc, /code_challenge_method=s256/);

    const mRes = await fetch(`${server.baseUrl}/v1/auth/microsoft`, { redirect: "manual" });
    assert.equal(mRes.status, 302);
    const mLoc = mRes.headers.get("location") || "";
    assert.match(mLoc, /\/auth\/v1\/authorize\?provider=azure/);
    assert.match(mLoc, /code_challenge_method=s256/);

    const cbMissing = await server.fetchJson("/v1/auth/callback");
    assert.equal(cbMissing.status, 400);

    supabase.auth.exchangeCodeForSession = async () => ({
      data: {
        user: USER_1,
        session: { access_token: "valid-access-token", refresh_token: "valid-refresh-token" }, // gate:allow-secret
      },
      error: null,
    });
    const pkceCookie = (gRes.headers.getSetCookie?.() || [])
      .map((c) => c.split(";")[0])
      .join("; ");
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (String(url).includes("placeholder-test-project.supabase.co/auth/v1/token")) {
        return new Response(
          JSON.stringify({
            access_token: "valid-access-token", // gate:allow-secret
            token_type: "bearer",
            expires_in: 3600,
            refresh_token: "valid-refresh-token", // gate:allow-secret
            user: USER_1,
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return origFetch(url, init);
    };
    try {
      const cbOk = await origFetch(`${server.baseUrl}/v1/auth/callback?code=test-oauth-code`, {
        headers: { Cookie: pkceCookie },
        redirect: "manual",
      });
      assert.equal(cbOk.status, 302);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("retrieves auth user DTO via getAuthUserById and returns null on missing/error", async () => {
    supabaseAdmin.auth.admin.getUserById = async (id) => {
      if (id === USER_1.id) return { data: { user: USER_1 }, error: null };
      return { data: { user: null }, error: { message: "Not found" } };
    };

    assert.equal(await getAuthUserById(""), null);
    assert.deepEqual(await getAuthUserById(USER_1.id), { id: USER_1.id, email: USER_1.email });
    assert.equal(await getAuthUserById("missing-id"), null);
  });
});
