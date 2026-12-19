import { describe, it, beforeEach, afterEach, after } from "node:test";
import assert from "node:assert/strict";
import { ExecutionEngine } from "../../../src/systems/workflow-engine/internal/core/ExecutionEngine.js";
import { WorkflowExecutor } from "../../../src/systems/workflow-engine/internal/core/WorkflowExecutor.js";
import { GraphCompiler } from "../../../src/systems/workflow-engine/internal/core/GraphCompiler.js";
import { SaveMediaNode, ImageGenerateNode, createDefaultV3NodeRegistry } from "../../../src/systems/workflow-engine/internal/nodes/index.js";
import { imageGenerationV3, videoGenerationV3, characterSheetV3 } from "../../../src/systems/workflow-engine/internal/workflows/index.js";
import { ERROR_CODES } from "../../../src/systems/generation/internal/errors.js";
import { db } from "../../../src/container.js";
import { WorkflowDispatchService } from "#generation/tools";
import { reserveCredits, BillingValidationError } from "#billing/tools";
import { redisConnection, workerRedisConnection } from "#shared/redis";
import { InMemoryWalletService } from "../../helpers/inMemoryWalletService.js";

after(async () => {
  try {
    await redisConnection?.quit().catch(() => redisConnection?.disconnect());
    await workerRedisConnection?.quit().catch(() => workerRedisConnection?.disconnect());
  } catch {}
});

function createDefaultMockNodeContext(overrides = {}) {
  return {
    executeLLM: async ({ prompt }) => ({
      raw: JSON.stringify({
        is_safe: true,
        safety_reason: null,
        sanitized_prompt: prompt,
        description: "Cyberpunk character with cybernetic arm.",
        character_description: "Cyberpunk character with cybernetic arm.",
      }),
      content: prompt || "Processed prompt text",
      json: {
        is_safe: true,
        safety_reason: null,
        sanitized_prompt: prompt,
        description: "Cyberpunk character with cybernetic arm.",
        character_description: "Cyberpunk character with cybernetic arm.",
      },
      model: "gemini-3.1-flash-lite",
      durationMs: 5,
    }),
    executeProvider: async (modelId) => {
      if (String(modelId).includes("wan") || String(modelId).includes("seedance") || String(modelId).includes("ltx")) {
        return {
          url: "https://mock-storage.example.com/e2e-video.mp4",
          videos: ["https://mock-storage.example.com/e2e-video.mp4"],
          metadata: { model: modelId, provider: "wavespeed" },
        };
      }
      return {
        assets: [{ url: "https://mock-storage.example.com/e2e-image.png", width: 1024, height: 1024 }],
        metadata: { model: modelId, provider: "wavespeed", width: 1024, height: 1024 },
      };
    },
    ...overrides,
  };
}

// ─── Source: useCaseWorkflowAndSettlementBoundary.test.js ───
{
describe("F2.1 — Fail-Closed Targets, Exploit Regression & Settlement Invariants (V3)", () => {
  let originalMediaFindByWorkflow;
  let originalMediaUpdateMedia;
  let originalMediaCreateMedia;
  let originalCharacterUpdateCharacter;
  let mediaUpdateCalls = [];
  let mediaCreateCalls = [];
  let characterUpdateCalls = [];
  let mediaFindByWorkflowCalls = [];

  beforeEach(() => {
    mediaUpdateCalls = [];
    mediaCreateCalls = [];
    characterUpdateCalls = [];
    mediaFindByWorkflowCalls = [];

    originalMediaFindByWorkflow = db.media?.findByWorkflow;
    originalMediaUpdateMedia = db.media?.updateMedia;
    originalMediaCreateMedia = db.media?.createMedia;
    originalCharacterUpdateCharacter = db.characters?.updateCharacter;

    if (db.media) {
      db.media.findByWorkflow = async (workflowId) => {
        mediaFindByWorkflowCalls.push(workflowId);
        return [
          {
            id: "placeholder-media-authorized",
            workflow_id: workflowId,
            step_id: "image_generation",
            status: "processing",
          },
        ];
      };
      db.media.updateMedia = async (id, patch) => {
        mediaUpdateCalls.push({ id, patch });
        return { id, ...patch };
      };
      db.media.createMedia = async (data) => {
        mediaCreateCalls.push(data);
        return { id: "new-fallback-media", ...data };
      };
    }

    if (db.characters) {
      db.characters.updateCharacter = async (id, patch) => {
        characterUpdateCalls.push({ id, patch });
        return { id, ...patch };
      };
    }
  });

  afterEach(() => {
    if (db.media) {
      db.media.findByWorkflow = originalMediaFindByWorkflow;
      db.media.updateMedia = originalMediaUpdateMedia;
      db.media.createMedia = originalMediaCreateMedia;
    }
    if (db.characters) {
      db.characters.updateCharacter = originalCharacterUpdateCharacter;
    }
  });

  it("F2.1-b TEST 1: SaveMediaNode fails when media_id is missing (no DB write, no createMedia fallback)", async () => {
    await assert.rejects(
      async () => {
        await SaveMediaNode.execute(
          {
            asset_url: "https://example.com/generated.png",
          },
          { db }
        );
      },
      (err) => {
        assert.match(err.message, /media_id is required/i);
        return true;
      }
    );

    assert.equal(mediaUpdateCalls.length, 0, "No media update must be executed");
    assert.equal(mediaCreateCalls.length, 0, "No media create fallback must be executed");
  });

  it("F2.1-c TEST 2: WorkflowExecutor updates explicit media_id and fails closed when media_id binding is missing", async () => {
    const executor = new WorkflowExecutor(createDefaultV3NodeRegistry());

    await assert.rejects(
      async () => {
        await executor.execute({
          workflow: imageGenerationV3,
          input: {
            prompt: "A futuristic city",
            model: "nanobana_2",
            serverMediaIds: ["unmapped-media-id"],
          },
          context: {
            db,
            useExternalPersistence: false,
            ...createDefaultMockNodeContext(),
          },
        });
      },
      /missing required input "media_id"/i
    );

    await executor.execute({
      workflow: imageGenerationV3,
      input: {
        prompt: "A futuristic city",
        model: "nanobana_2",
        media_id: "explicit-media-id",
      },
      context: {
        db,
        useExternalPersistence: false,
        ...createDefaultMockNodeContext(),
      },
    });

    assert.equal(mediaCreateCalls.length, 0, "createMedia fallback must NOT be called");
    assert.equal(mediaUpdateCalls.length, 1, "Exactly one media update");
    assert.equal(mediaUpdateCalls[0].id, "explicit-media-id");
    assert.equal(mediaUpdateCalls[0].patch.status, "success");
  });

  it("F2.1-d TEST 3: onSuccess hook fires on success; onFailure hook fires on failure (Black-Box)", async () => {
    let successCount = 0;
    let failureCount = 0;

    const engine = new ExecutionEngine({
      onSuccess: async () => { successCount++; },
      onFailure: async () => { failureCount++; },
    });

    // Case 1: Successful run
    engine.executor = {
      execute: async () => ({
        executionId: "exec-success",
        status: "completed",
        outputs: { test: true },
      }),
    };

    await engine.runWorkflow("image-generation-v3", { prompt: "test prompt", workflow_id: "wf-1", media_id: "m-1" }, {
      userId: "00000000-0000-0000-0000-000000000001",
    });

    assert.equal(successCount, 1, "onSuccess must fire exactly 1 time on success");
    assert.equal(failureCount, 0, "onFailure must NOT fire on success");

    // Case 2: Failed run
    engine.executor = {
      execute: async () => {
        const failErr = new Error("Provider timeout");
        failErr.code = "UPSTREAM_TIMEOUT";
        throw failErr;
      },
    };

    await assert.rejects(
      async () => {
        await engine.runWorkflow("image-generation-v3", { prompt: "test prompt", workflow_id: "wf-2", media_id: "m-2" }, {
          userId: "00000000-0000-0000-0000-000000000001",
        });
      },
      /Provider timeout/
    );

    assert.equal(successCount, 1, "onSuccess must still be 1 (0 calls on failed run)");
    assert.equal(failureCount, 1, "onFailure must fire exactly 1 time on failed run");
  });

  it("F2.1-f TEST 4: End-to-end happy path for imageGeneration (image-generation-v3)", async () => {
    let successPayload = null;

    const engine = new ExecutionEngine({
      onSuccess: async (payload) => { successPayload = payload; },
    });

    const result = await engine.runWorkflow(
      "image-generation-v3",
      {
        prompt: "A beautiful mountain landscape at sunset",
        model: "gpt-image-2",
        parameters: { aspect_ratio: "16:9" },
        workflow_id: "wf-img-e2e",
        media_id: "media-img-e2e",
        serverWorkflowId: "wf-img-e2e",
        serverMediaIds: ["media-img-e2e"],
      },
      {
        userId: "00000000-0000-0000-0000-000000000001",
        nodeContext: { ...createDefaultMockNodeContext({ db }), useExternalPersistence: false },
      }
    );

    assert.equal(result.status, "completed");
    assert.ok(successPayload, "onSuccess hook must fire on completed run");
    assert.equal(mediaUpdateCalls.length, 1, "Placeholder media must be updated to success");
    assert.equal(mediaUpdateCalls[0].id, "media-img-e2e");
    assert.equal(mediaUpdateCalls[0].patch.status, "success");
  });

  it("F2.1-f TEST 5: End-to-end happy path for videoGeneration (video-generation-v3)", async () => {
    let successPayload = null;

    const engine = new ExecutionEngine({
      onSuccess: async (payload) => { successPayload = payload; },
    });

    const result = await engine.runWorkflow(
      "video-generation-v3",
      {
        prompt: "A drone shot flying over waves crashing on rocks",
        model: "wan_3_0",
        parameters: { duration: 5 },
        workflow_id: "wf-vid-e2e",
        media_id: "media-vid-e2e",
        serverWorkflowId: "wf-vid-e2e",
        serverMediaIds: ["media-vid-e2e"],
      },
      {
        userId: "00000000-0000-0000-0000-000000000001",
        nodeContext: { ...createDefaultMockNodeContext({ db }), useExternalPersistence: false },
      }
    );

    assert.equal(result.status, "completed");
    assert.ok(successPayload, "onSuccess hook must fire on completed run");
    assert.equal(mediaUpdateCalls.length, 1, "Placeholder media must be updated to success");
    assert.equal(mediaUpdateCalls[0].id, "media-vid-e2e");
    assert.equal(mediaUpdateCalls[0].patch.status, "success");
  });

  it("F2.1-f TEST 6: End-to-end happy path for characterSheet (character-sheet-v3)", async () => {
    let successPayload = null;

    const engine = new ExecutionEngine({
      onSuccess: async (payload) => { successPayload = payload; },
    });

    const result = await engine.runWorkflow("character-sheet-v3", {
        prompt: "Futuristic cyberpunk warrior with cybernetic arm",
        name: "CyberHero",
        character_id: "char-e2e-123",
        characterId: "char-e2e-123",
        workflow_id: "wf-char-e2e",
        media_id: "media-char-e2e",
        serverWorkflowId: "wf-char-e2e",
        serverMediaIds: ["media-char-e2e"],
      }, {
      userId: "00000000-0000-0000-0000-000000000001",
      nodeContext: { ...createDefaultMockNodeContext({ db }), useExternalPersistence: false },
    });

    assert.equal(result.status, "completed");
    assert.ok(successPayload, "onSuccess hook must fire on completed run");
    assert.equal(characterUpdateCalls.length, 0, "V3 save_media node must not touch characters table directly");
    assert.equal(mediaUpdateCalls.length, 1, "Placeholder media must be updated to success");
    assert.equal(mediaUpdateCalls[0].id, "media-char-e2e");
    assert.equal(mediaUpdateCalls[0].patch.status, "success");
    assert.equal(
      mediaUpdateCalls[0].patch.generation_config?.character_description,
      "Cyberpunk character with cybernetic arm."
    );
  });
});
}

// ─── Source: serverContextFailClosedAndBillingReleaseBoundary.test.js ───
{
describe("F2.3 — ServerContext Fail-Closed, Hold Release, and Multi-Asset Output Boundary Tests (V3)", () => {
  let origDbMedia;
  let origDbAssetMedia;
  let origDbAssets;
  let origDbProjects;
  let origDbCharacters;

  beforeEach(() => {
    origDbMedia = db.media;
    origDbAssetMedia = db.assetMedia;
    origDbAssets = db.assets;
    origDbProjects = db.projects;
    origDbCharacters = db.characters;
  });

  afterEach(() => {
    db.media = origDbMedia;
    db.assetMedia = origDbAssetMedia;
    db.assets = origDbAssets;
    db.projects = origDbProjects;
    db.characters = origDbCharacters;
  });

  it("TEST 1 (F2.3-a): job payload with workflow_id/media_id/characterId in input but no server* fields — onFailure hook receives input targets", async () => {
    const failedPayloads = [];

    const mockMediaRepo = {
      findById: async (id) => ({ id, workflow_id: "wf-legacy-target", status: "processing" }),
      findByWorkflow: async (wfId) => [
        { id: "media-legacy-target", workflow_id: wfId, step_id: "image_generation", status: "processing" },
      ],
      updateMedia: async (id, fields) => ({ id, ...fields }),
    };

    db.media = mockMediaRepo;

    const engine = new ExecutionEngine({
      onFailure: async (payload) => { failedPayloads.push(payload); },
    });

    const legacyPayload = {
      useCaseId: "image-generation-v3",
      input: {
        prompt: "test unverified input targets",
        model: "nanobana_2",
        workflow_id: "wf-legacy-target",
        media_id: "media-legacy-target",
        characterId: "char-legacy-target",
      },
      userId: "user-attacker",
    };

    let caughtError = null;
    try {
      await engine.runWorkflow(legacyPayload.useCaseId, legacyPayload.input, {
        userId: legacyPayload.userId,
      });
    } catch (err) {
      caughtError = err;
    }

    assert.ok(caughtError, "Job must fail when no server-verified targets exist");
    assert.equal(failedPayloads.length, 1, "onFailure hook must fire on fail-closed rejection");
    assert.equal(failedPayloads[0].input.media_id, "media-legacy-target", "onFailure must receive original input targets");
  });

  it("TEST 2 (F2.4-b1): ImageGenerateNode with 4 surplus assets and 1 target placeholder — maps FIRST asset, run SUCCEEDS", async () => {
    const multiAssets = [
      { url: "https://mock-storage.example.com/asset-1.png", width: 1024, height: 1024 },
      { url: "https://mock-storage.example.com/asset-2.png", width: 1024, height: 1024 },
      { url: "https://mock-storage.example.com/asset-3.png", width: 1024, height: 1024 },
      { url: "https://mock-storage.example.com/asset-4.png", width: 1024, height: 1024 },
    ];

    const updatedMediaRows = [];
    const createdMediaRows = [];

    const mockMediaRepo = {
      findById: async (id) => ({ id, workflow_id: "wf-multi", status: "processing" }),
      findByWorkflow: async (wfId) => [
        { id: "media-placeholder-1", workflow_id: wfId, step_id: "image_generation", status: "processing" },
      ],
      updateMedia: async (id, fields) => {
        updatedMediaRows.push({ id, ...fields });
        return { id, ...fields };
      },
      createMedia: async (payload) => {
        createdMediaRows.push(payload);
        return { id: `media-created-${randomUUID()}`, ...payload };
      },
    };

    db.media = mockMediaRepo;

    const engine = new ExecutionEngine();

    const result = await engine.runWorkflow(
      "image-generation-v3",
      {
        prompt: "four variations of cat",
        model: "nanobana_2",
        parameters: {},
        media_id: "media-placeholder-1",
        serverWorkflowId: "wf-multi",
        serverMediaIds: ["media-placeholder-1"],
      },
      {
        userId: "user-multi",
        nodeContext: {
          ...createDefaultMockNodeContext({
            db,
            executeProvider: async () => ({
              assets: multiAssets,
            }),
          }),
          useExternalPersistence: false,
        },
      }
    );

    assert.equal(result.status, "completed");

    const completedUpdate = updatedMediaRows.find((m) => m.status === "success");
    assert.ok(completedUpdate, "Placeholder must be completed with first asset");
    assert.strictEqual(
      completedUpdate.url,
      "https://mock-storage.example.com/asset-1.png",
      "First asset URL must be used (surplus assets 2-4 are dropped)"
    );
    assert.strictEqual(createdMediaRows.length, 0, "No extra media rows created");
  });

  describe("TEST 3 (F2.3-e): Table-driven onFailure hook fires across ALL error codes", () => {
    const allCodes = Array.from(
      new Set([
        ...Object.values(ERROR_CODES),
        "SOME_UNKNOWN_ERROR_CODE",
        "ANOTHER_UNREGISTERED_ERROR",
        undefined,
      ])
    );

    for (const testCode of allCodes) {
      it(`error code "${testCode}" fires onFailure with correct input targets`, async () => {
        const failurePayloads = [];

        const engine = new ExecutionEngine({
          onFailure: async (payload) => { failurePayloads.push(payload); },
        });

        engine.executor = {
          execute: async () => {
            const simulatedErr = new Error(`Simulated failure for code: ${testCode}`);
            if (testCode) simulatedErr.code = testCode;
            throw simulatedErr;
          },
        };

        const payload = {
          useCaseId: "image-generation-v3",
          input: {
            prompt: "error test prompt",
            model: "nanobana_2",
            serverWorkflowId: "wf-err-target",
            serverMediaIds: ["m-err-1"],
          },
          userId: "user-err-test",
        };

        let threw = false;
        try {
          await engine.runWorkflow(payload.useCaseId, payload.input, payload);
        } catch {
          threw = true;
        }

        assert.ok(threw, "Execution must throw on error");
        assert.equal(failurePayloads.length, 1, `onFailure must fire for error code "${testCode}"`);
        assert.deepStrictEqual(
          failurePayloads[0].input.serverMediaIds,
          ["m-err-1"],
          `onFailure must receive input targets for error code "${testCode}"`
        );
      });
    }
  });
});
}

// ─── Source: orchestrationFailureBillingBoundary.test.js ───
{
describe("Execution Error & Hook Propagation Boundary Tests (BUG-01 / V3)", () => {
  let failurePayloads = [];
  let engine;

  beforeEach(() => {
    failurePayloads = [];

    engine = new ExecutionEngine({
      onFailure: async (payload) => { failurePayloads.push(payload); },
    });
  });

  it("TEST 1: WorkflowExecutor throws when given invalid workflow structure", async () => {
    const executor = new WorkflowExecutor(createDefaultV3NodeRegistry());
    await assert.rejects(
      async () => {
        await executor.execute({
          workflow: { id: "test-wf-bug01", nodes: null },
          input: { prompt: "test prompt" },
        });
      },
      /must include a nodes array/i
    );
  });

  it("TEST 2: ExecutionEngine throws and fires onFailure when workflow run ends in non-completed status (e.g. running)", async () => {
    engine.executor = {
      execute: async () => ({
        executionId: "run-failed-swallowed",
        status: "running",
        outputs: null,
      }),
    };

    await assert.rejects(
      async () => {
        await engine.runWorkflow("image-generation-v3", {
            prompt: "test prompt",
            workflow_id: "wf-bug01-media",
            media_id: "media-placeholder-1",
          }, {
          userId: "user-victim-123",
        });
      },
      /(did not complete|WORKFLOW_INCOMPLETE|failed)/i
    );

    assert.strictEqual(failurePayloads.length, 1, "onFailure must fire when run did not complete");
    assert.strictEqual(failurePayloads[0].stage, "execute");
    assert.strictEqual(failurePayloads[0].input.media_id, "media-placeholder-1");
  });

  it("TEST 3: End-to-end execution failure: onFailure fires with input targets, NO onSuccess", async () => {
    engine.executor = {
      execute: async () => {
        const err = new TypeError("Cannot read properties of undefined (reading 'filter')");
        err.code = "ORCHESTRATION_ERROR";
        throw err;
      },
    };

    await assert.rejects(
      async () => {
        await engine.runWorkflow("image-generation-v3", {
            prompt: "test prompt",
            workflow_id: "wf-bug01-e2e",
            media_id: "media-placeholder-e2e",
          }, {
          userId: "user-audit-123",
        });
      },
      /Cannot read properties|filter|ORCHESTRATION_ERROR/i
    );

    assert.strictEqual(failurePayloads.length, 1, "onFailure must fire on execution failure");
    assert.strictEqual(failurePayloads[0].input.media_id, "media-placeholder-e2e");
  });
});
}

// ─── Source: walletMisconfigurationBoundary.test.js ───
{
describe("F2.4-a — Dormant Billing Tool Validation & EstimateCost Invariants (V3)", () => {
  it("TEST 2: #billing/tools reserveCredits throws BillingValidationError for invalid amounts (undefined, null, NaN, -1, 'abc')", async () => {
    const invalidAmounts = [undefined, null, NaN, -1, -5, "abc", "0", {}, []];

    for (const invalidAmount of invalidAmounts) {
      await assert.rejects(
        async () => {
          await reserveCredits(
            {
              userId: "user-test",
              amount: invalidAmount,
              referenceId: `ref-invalid-${String(invalidAmount)}`,
            },
            { walletService: new InMemoryWalletService() }
          );
        },
        (err) => {
          assert.ok(err instanceof BillingValidationError);
          return true;
        }
      );
    }
  });

  it("TEST 5: WalletService.reserve throws PRICING_CONFIG_ERROR for invalid amounts (undefined, null, NaN, -1, 'abc')", async () => {
    const { WalletService } = await import("../../../src/systems/billing/internal/services/WalletService.js");
    const wallet = new WalletService("https://mock.supabase.co", "mock-key");
    const invalidAmounts = [undefined, null, NaN, -1, -5, "abc", "0", {}, []];

    for (const invalidAmount of invalidAmounts) {
      await assert.rejects(
        async () => {
          await wallet.reserve({
            userId: "user-test",
            amount: invalidAmount,
            referenceId: `ref-ws-${String(invalidAmount)}`,
          });
        },
        (err) => {
          assert.strictEqual(err.code, "PRICING_CONFIG_ERROR");
          assert.strictEqual(err.category, "SERVER_FAULT");
          return true;
        }
      );
    }
  });

  it("TEST 6: ImageGenerateNode.estimateCost throws on missing or invalid model", () => {
    assert.throws(
      () => ImageGenerateNode.estimateCost({ prompt: "test" }),
      /Missing required model/i
    );
  });
});
}

// ─── Source: useCasePendingMediaZombieCleanup.test.js ───
{
describe("Sprint R2: ExecutionEngine Failure Hook Propagation", () => {
  it("when Redis queue.add throws, WorkflowDispatchService throws 503 QUEUE_DISPATCH_FAILED for single-owner intake compensation", async () => {
    const mockQueue = {
      add: async () => {
        throw new Error("Redis cluster connection lost during dispatch");
      },
    };

    const dispatcher = new WorkflowDispatchService({ queue: mockQueue });
    const serverMediaIds = ["media-pending-1", "media-pending-2"];
    let caughtError = null;

    try {
      await dispatcher.dispatch({
        useCaseId: "image-generation-v3",
        input: {
          prompt: "A neon cyborg cat",
          model: "nanobana_2",
          serverMediaIds,
          serverWorkflowId: "wf-test-1",
        },
        userId: "user-1",
        serverContext: {
          workflowId: "wf-test-1",
          mediaIds: serverMediaIds,
        },
      });
    } catch (err) {
      caughtError = err;
    }

    assert.ok(caughtError, "dispatch should throw when queue dispatch fails");
    assert.equal(caughtError.code, "QUEUE_DISPATCH_FAILED");
    assert.equal(caughtError.statusCode, 503);
  });

  it("when standalone execution fails with workflowId = null, onFailure hook receives input targets", async () => {
    const failures = [];

    const service = new ExecutionEngine({
      onFailure: async (payload) => {
        failures.push(payload);
      },
    });

    service.executor = {
      execute: async () => {
        throw new Error("Provider GPU timeout during rendering");
      },
    };

    let caughtError = null;
    try {
      await service.runWorkflow("image-generation-v3", {
          serverMediaIds: ["media-standalone-1", "media-standalone-2"],
        }, {
        userId: "user-2",
      });
    } catch (err) {
      caughtError = err;
    }

    assert.ok(caughtError, "execute should re-throw execution error");
    assert.equal(failures.length, 1, "onFailure hook must be notified once");
    assert.equal(failures[0].stage, "execute");
    assert.deepEqual(failures[0].input.serverMediaIds, ["media-standalone-1", "media-standalone-2"]);
  });
});
}

after(() => {
  setTimeout(() => process.exit(0), 100);
});
