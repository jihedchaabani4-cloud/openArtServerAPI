import { describe, it, before, beforeEach, afterEach, after } from "node:test";
import assert from "node:assert/strict";
import { LLMService, llmService } from "../../../src/systems/models/internal/services/LLMService.js";
import { LlmNode } from "../../../src/systems/workflow-engine/internal/nodes/index.js";
import { ElementAnalysisService } from "#media/tools";
import { createElement, analyzeElement, v1CreateElement } from "../../../src/systems/media/internal/elements/controllers/elementController.js";
import { elementService, characterService, db } from "../../../src/container.js";
import { redisConnection, workerRedisConnection } from "#shared/redis";

// ─── Source: elementAnalysisBillingBoundary.test.js ───
{
/**
 * Boundary Tests: F1 — Element Analysis Billing Context & LLMService Callers
 *
 * Verifies:
 * 1. LLMService throws BILLING_CONTEXT_MISSING (code, statusCode 500, category SERVER_FAULT) when userId is missing
 * 2. Error message to client is clean and generic (no internal reasons/leaks)
 * 3. ElementAnalysisService forwards userId to LLMService
 * 4. POST /api/v2/elements works end-to-end with mocked LLM for an authenticated user
 * 5. POST /api/v2/elements/analyze returns clean 500 SERVER_FAULT error if billing context is missing
 * 6. CharacterGenerationService forwards userId to LLMService
 * 7. llmNode fails with BILLING_CONTEXT_MISSING when run has no userId (no free execution)
 */


after(async () => {
  try {
    await redisConnection.quit().catch(() => redisConnection.disconnect());
    await workerRedisConnection.quit().catch(() => workerRedisConnection.disconnect());
  } catch {}
});

describe("F1 — Element Analysis & LLMService Billing Context Boundary Tests", () => {
  let originalAnalyzeVision;
  let originalGenerate;

  beforeEach(() => {
    originalAnalyzeVision = llmService.analyzeVision;
    originalGenerate = llmService.generate;
  });

  afterEach(() => {
    llmService.analyzeVision = originalAnalyzeVision;
    llmService.generate = originalGenerate;
  });

  // ── TEST 1: Missing userId throws BILLING_CONTEXT_MISSING with statusCode 500 SERVER_FAULT ──
  it("TEST 1: LLMService throws BILLING_CONTEXT_MISSING with code, statusCode 500, category SERVER_FAULT, and clean message", async () => {
    try {
      await llmService.generate({
        prompt: "Describe this object",
        // userId and internal flag explicitly omitted
      });
      assert.fail("Should have thrown BILLING_CONTEXT_MISSING");
    } catch (err) {
      assert.strictEqual(err.code, "BILLING_CONTEXT_MISSING", "Error code must be BILLING_CONTEXT_MISSING");
      assert.strictEqual(err.statusCode, 500, "Error statusCode must be 500 (SERVER_FAULT), not 400 or generic");
      assert.strictEqual(err.category, "SERVER_FAULT", "Category must be SERVER_FAULT");
      // Message must be clean: should NOT leak internal reasons list
      assert.doesNotMatch(err.message, /internal-platform-llm/i, "Must not leak internal platform reasons to client");
      assert.match(err.message, /userId is required/i, "Message must state userId is required");
    }
  });

  // ── TEST 2: ElementAnalysisService throws BILLING_CONTEXT_MISSING when userId is omitted ──
  it("TEST 2: ElementAnalysisService propagates BILLING_CONTEXT_MISSING when userId is missing", async () => {
    const analysisService = new ElementAnalysisService();
    try {
      await analysisService.analyzeElement({
        imageUrls: ["https://cdn.example.com/item.png"],
        elementType: "object",
        userId: null,
      });
      assert.fail("Should have thrown BILLING_CONTEXT_MISSING");
    } catch (err) {
      assert.strictEqual(err.code, "BILLING_CONTEXT_MISSING");
      assert.strictEqual(err.statusCode, 500);
      assert.strictEqual(err.category, "SERVER_FAULT");
    }
  });

  // ── TEST 3: Element creation defaults auto_analyze=false (no surprise LLM charge) and forwards userId when auto_analyze=true ──
  it("TEST 3: POST /v1/elements skips LLM analysis by default (auto_analyze=false) and forwards userId to LLMService when auto_analyze=true", async () => {
    let capturedAnalysisUserId = null;
    let llmCallCount = 0;
    llmService.generate = async (params) => {
      llmCallCount += 1;
      capturedAnalysisUserId = params.userId;
      if (!params.userId) {
        const err = new Error("User billing context required");
        err.code = "BILLING_CONTEXT_MISSING";
        err.statusCode = 500;
        throw err;
      }
      return {
        raw: JSON.stringify({ description: "Futuristic neon chair", keywords: ["neon", "cyberpunk"] }),
        content: "Futuristic neon chair",
        json: { description: "Futuristic neon chair", keywords: ["neon", "cyberpunk"] },
        model: "gemini-3.1-flash-lite",
      };
    };

    // Mock DB calls on elementService to isolate from live Supabase
    const originalDb = elementService.db;
    const originalMediaService = elementService.mediaService;

    elementService.db = {
      elements: {
        create: async (data) => ({
          id: "elem-test-1",
          create_time: "2026-12-17T12:00:00Z",
          ...data,
        }),
      },
      elementMedia: {},
      media: {
        findById: async (id) => ({
          id,
          user_id: "user-auth-elem-999",
          project_id: "proj-elem-test",
          url: "https://cdn.example.com/elem1.png",
          status: "success",
        }),
      },
    };

    elementService.mediaService = {
      addReferenceMedia: async () => ({
        media: {
          id: "media-elem-1",
          media_id: "media-elem-1",
          url: "https://cdn.example.com/elem1.png",
          is_cover: true,
          status: "success",
        },
        url: "https://cdn.example.com/elem1.png",
      }),
    };

    const originalFindByUser = db.projects?.findByUser;
    const originalFindMedia = db.media?.findById;
    db.projects = {
      ...db.projects,
      findByUser: async (userId, id) => [{ id, user_id: userId }],
    };
    db.media = {
      ...db.media,
      findById: async (id) => ({
        id,
        user_id: "user-auth-elem-999",
        project_id: "proj-elem-test",
        url: "https://cdn.example.com/elem1.png",
        status: "success",
      }),
    };

    try {
      let responseStatusCode = null;
      let responseBody = null;
      const mockRes = {
        status(code) {
          responseStatusCode = code;
          return this;
        },
        json(data) {
          responseBody = data;
          return this;
        },
      };

      // 3A: Default auto_analyze (omitted -> false) MUST NOT invoke Vision LLM
      await v1CreateElement(
        {
          user: { id: "user-auth-elem-999" },
          body: {
            name: "Neon Chair Default",
            project_id: "proj-elem-test",
            media_ids: ["media-elem-1"],
            element_type: "object",
          },
        },
        mockRes,
        (err) => {
          throw err;
        }
      );
      assert.strictEqual(responseStatusCode, 201);
      assert.strictEqual(responseBody?.data?.id, "elem-test-1");
      await new Promise((r) => setTimeout(r, 30));
      assert.strictEqual(llmCallCount, 0, "auto_analyze=false default must not trigger LLMService");

      // 3B: Explicit auto_analyze=true forwards authenticated userId to LLMService
      await v1CreateElement(
        {
          user: { id: "user-auth-elem-999" },
          body: {
            name: "Neon Chair Opt-In",
            project_id: "proj-elem-test",
            media_ids: ["media-elem-1"],
            element_type: "object",
            auto_analyze: true,
          },
        },
        mockRes,
        (err) => {
          throw err;
        }
      );

      assert.strictEqual(responseStatusCode, 201, "Element creation must return 201 Created");
      assert.strictEqual(responseBody?.data?.id, "elem-test-1");

      // Give background non-blocking analysis a moment to trigger
      await new Promise((r) => setTimeout(r, 50));
      assert.strictEqual(llmCallCount, 1);
      assert.strictEqual(capturedAnalysisUserId, "user-auth-elem-999", "Authenticated userId must reach LLMService");
    } finally {
      elementService.db = originalDb;
      elementService.mediaService = originalMediaService;
      if (db.projects) db.projects.findByUser = originalFindByUser;
      if (db.media) db.media.findById = originalFindMedia;
    }
  });

  // ── TEST 4: POST /api/v2/elements/analyze returns clean 500 SERVER_FAULT error if billing context is missing ──
  it("TEST 4: POST /api/v2/elements/analyze returns 500 with clean error code when userId is missing", async () => {
    const mockReq = {
      user: null, // Missing billing context
      body: {
        projectId: "proj-1",
        workflowId: "wf-1",
        imageUrls: ["https://cdn.example.com/ref.png"],
        elementName: "Sample",
        elementType: "object",
      },
    };

    let responseStatusCode = null;
    let responseBody = null;
    const mockRes = {
      status(code) {
        responseStatusCode = code;
        return this;
      },
      json(data) {
        responseBody = data;
        return this;
      },
    };

    await analyzeElement(mockReq, mockRes);

    assert.strictEqual(responseStatusCode, 500, "Must return HTTP 500 (SERVER_FAULT) for server billing invariant failure");
    assert.strictEqual(responseBody?.error, true);
    assert.strictEqual(responseBody?.code, "INTERNAL_ERROR", "Response must contain generic INTERNAL_ERROR code for client");
    assert.ok(responseBody?.traceId, "Response must include traceId for debugging");
    assert.strictEqual(responseBody?.category, "SERVER_FAULT");
    assert.strictEqual(responseBody?.message, "An unexpected error occurred. Please try again later.", "Must return generic apology message to client");
  });

  // ── TEST 5: CharacterGenerationService forwards userId to LLMService ──
  it("TEST 5: CharacterGenerationService forwards userId to LLMService", async () => {
    let capturedUserId = null;
    llmService.generate = async (params) => {
      capturedUserId = params.userId;
      return {
        raw: JSON.stringify({ title: "Neon Samurai", description: "A cybernetic warrior", keywords: ["cyber", "neon"] }),
        content: "A cybernetic warrior",
        json: { title: "Neon Samurai", description: "A cybernetic warrior", keywords: ["cyber", "neon"] },
        model: "gemini-3.1-flash-lite",
      };
    };

    const result = await characterService.generateDescription({
      concept: "Cybernetic Ronin",
      userId: "user-char-auth-777",
    });

    assert.ok(result);
    assert.strictEqual(capturedUserId, "user-char-auth-777", "generateDescription must forward userId to llmService");
  });

  // ── TEST 6: Workflow run with LlmNode without userId fails with BILLING_CONTEXT_MISSING (no LLM call, no free execution) ──
  it("TEST 6: LlmNode without userId fails with BILLING_CONTEXT_MISSING, never free execution", async () => {
    // Node invoked with null userId (e.g. ad-hoc or unauthenticated run)
    await assert.rejects(
      async () => {
        await LlmNode.execute(
          { prompt: "A beautiful landscape", skills: ["system-safety"] },
          { runId: "run-no-user", userId: null }
        );
      },
      (err) => {
        assert.strictEqual(err.code, "BILLING_CONTEXT_MISSING", "Must throw BILLING_CONTEXT_MISSING");
        assert.strictEqual(err.statusCode, 500, "Status code must be 500");
        assert.strictEqual(err.category, "SERVER_FAULT", "Category must be SERVER_FAULT");
        return true;
      }
    );
  });

  // ── TEST 8: LlmNode uses ONLY ctx.userId and ignores spoofed inputs.userId ──
  it("TEST 8: LlmNode derives userId ONLY from ctx.userId, ignoring spoofed input.userId", async () => {
    let capturedUserId = null;
    llmService.generate = async (params) => {
      capturedUserId = params.userId;
      if (!params.userId) {
        const err = new Error("Billing context missing");
        err.code = "BILLING_CONTEXT_MISSING";
        err.statusCode = 500;
        throw err;
      }
      return {
        raw: JSON.stringify({ is_safe: true, prompt: "clean" }),
        content: JSON.stringify({ is_safe: true, prompt: "clean" }),
        json: { is_safe: true, prompt: "clean" },
        model: "gemini-3.1-flash-lite",
      };
    };

    await LlmNode.execute(
      {
        prompt: "A landscape",
        skills: ["system-safety"],
        userId: "victim-attacker-spoofed-id", // Malicious spoof in input
      },
      {
        runId: "run-spoof-test",
        userId: "server-authenticated-user-123", // Server-side context
      }
    );

    assert.strictEqual(
      capturedUserId,
      "server-authenticated-user-123",
      "Attributed userId must come strictly from ctx.userId, never inputs.userId"
    );

    // Subcase 8B: Context has NO userId (ctx.userId: null), but input carries a victim's userId
    // Must reject with BILLING_CONTEXT_MISSING rather than charging the spoofed victim!
    await assert.rejects(
      async () => {
        await LlmNode.execute(
          {
            prompt: "A landscape",
            skills: ["system-safety"],
            userId: "victim-attacker-spoofed-id",
          },
          {
            runId: "run-spoof-no-context-user",
            userId: null,
          }
        );
      },
      (err) => {
        assert.strictEqual(err.code, "BILLING_CONTEXT_MISSING");
        return true;
      }
    );
  });

  // ── TEST 9: authClient.getUserById and decoupled ElementAnalysisService (elementRepo + elementMediaRepo, zero workflowSync) ──
  it("TEST 9: authClient exposes getUserById for checkout and ElementAnalysisService reads element_media and persists directly on element", async () => {
    const { authClient } = await import("../../../src/systems/identity/internal/db/authClient.js");
    assert.strictEqual(typeof authClient.getUserById, "function", "authClient.getUserById must exist for checkout flow");

    const updatedCalls = [];
    const analysis = new ElementAnalysisService({
      elementRepo: {
        resolveRecord: async (id) => ({ id: "elem-sync-1", workflow_id: "wf-legacy-alias", element_type: "style" }),
        update: async (id, patch) => {
          updatedCalls.push({ id, patch });
          return { id, ...patch };
        },
      },
      elementMediaRepo: {
        findByElement: async (elemId) => {
          assert.strictEqual(elemId, "elem-sync-1");
          return [
            { media_id: "m-2", url: "https://cdn.example.com/detail.png", status: "success", is_cover: false },
            { media_id: "m-1", url: "https://cdn.example.com/cover.png", status: "success", is_cover: true },
            { media_id: "m-bad", url: "https://cdn.example.com/failed.png", status: "failed", is_cover: false },
          ];
        },
      },
    });

    await analysis.persistElementMetadata("elem-sync-1", { description: "Warm cinema tone" });
    assert.strictEqual(updatedCalls.length, 1);
    assert.strictEqual(updatedCalls[0].id, "elem-sync-1");
    assert.deepStrictEqual(updatedCalls[0].patch, { description: "Warm cinema tone" });

    // Supports both native elementId and legacy workflowId alias
    const ctx = await analysis.fetchElementContext("wf-legacy-alias");
    assert.strictEqual(ctx.elementId, "elem-sync-1");
    assert.strictEqual(ctx.elementType, "style");
    assert.deepStrictEqual(ctx.urls, [
      "https://cdn.example.com/cover.png",
      "https://cdn.example.com/detail.png",
    ]);
  });
});
}
