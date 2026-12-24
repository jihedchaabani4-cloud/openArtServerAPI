import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as workflowEngineTools from "#workflow-engine/tools";
import {
  verifyInput,
  calculateCost,
  createWorkflowEngine,
  runWorkflow,
  configureWorkflowAdapters,
  WorkflowEngineError,
  WorkflowValidationError,
  WorkflowCompilationError,
  WorkflowUpstreamError,
  WorkflowNotFoundError,
  WorkflowSafetyError,
} from "#workflow-engine/tools";

const EXPECTED_EXPORTS = [
  "WorkflowCompilationError",
  "WorkflowEngineError",
  "WorkflowNotFoundError",
  "WorkflowSafetyError",
  "WorkflowUpstreamError",
  "WorkflowValidationError",
  "calculateCost",
  "configureWorkflowAdapters",
  "createWorkflowEngine",
  "runWorkflow",
  "verifyInput",
].sort();

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeSimpleSaveBlueprint(id = "simple-save-bp", extraNodes = [], assetUrlBinding = { fromInput: "asset_url" }) {
  return Object.freeze({
    id,
    requiredInputs: ["media_id"],
    nodes: [
      ...extraNodes,
      {
        id: "save_media",
        type: "base.save_media",
        inputs: {
          media_id: { fromInput: "media_id" },
          asset_url: assetUrlBinding,
          final_prompt: { fromInput: "prompt", default: "" },
        },
      },
    ],
  });
}

describe("System 6: Workflow Engine (#workflow-engine/tools) Contract & Isolation", () => {
  it("seals #workflow-engine/tools to exact 11 exports with zero queue/Redis/internal leaks", () => {
    assert.deepEqual(Object.keys(workflowEngineTools).sort(), EXPECTED_EXPORTS);

    for (const forbidden of [
      "notifyWorkflowFailure",
      "sanitizeWorkflowError",
      "jobQueueService",
      "ExecutionEngine",
      "GraphCompiler",
      "WorkflowExecutor",
      "NodeRegistry",
      "V3_WORKFLOWS",
      "default",
    ]) {
      assert.equal(workflowEngineTools[forbidden], undefined, `Must not export ${forbidden}`);
    }
  });

  it("boots and runs a declarative workflow in NODE_ENV=production with zero Redis and exits cleanly", () => {
    const script = `
      import * as m from "#workflow-engine/tools";

      const bp = Object.freeze({
        id: "standalone-zero-redis-bp",
        requiredInputs: ["prompt", "media_id"],
        nodes: [
          {
            id: "render_prompt",
            type: "base.text_template",
            inputs: {
              template: "Rendered: {{prompt}}",
              variables: { prompt: { fromInput: "prompt" } },
            },
          },
          {
            id: "save_media",
            type: "base.save_media",
            inputs: {
              media_id: { fromInput: "media_id" },
              asset_url: "https://cdn.example.com/zero-redis.png",
              final_prompt: { fromNode: "render_prompt", output: "text" },
            },
          },
        ],
      });

      const validation = m.verifyInput(bp, { prompt: "hello", media_id: "m-zero" });
      const cost = m.calculateCost(bp, { prompt: "hello", media_id: "m-zero" });
      const out = await m.runWorkflow(
        bp,
        { prompt: "hello", media_id: "m-zero" },
        {
          adapters: {
            persistExternalMedia: async (args) => ({
              id: args.mediaId,
              url: args.source,
              finalPrompt: args.finalPrompt,
              status: "success",
            }),
          },
        }
      );

      console.log(JSON.stringify({
        valid: validation.valid,
        totalCredits: cost.totalCredits,
        status: out.status,
        saved: out.terminalOutputs.save_media.saved_media,
      }));
    `;

    const res = spawnSync(process.execPath, ["--input-type=module"], {
      input: script,
      env: {
        ...process.env,
        NODE_ENV: "production",
        REDIS_URL: "",
        REDIS_HOST: "127.0.0.1",
        REDIS_PORT: "1",
      },
      encoding: "utf8",
      timeout: 8000,
    });

    assert.equal(res.status, 0, `Expected exit 0, got ${res.status}. stderr: ${res.stderr}`);
    const parsed = JSON.parse(res.stdout.trim().split(/\r?\n/).pop());
    assert.deepEqual(parsed, {
      valid: true,
      totalCredits: 0,
      status: "completed",
      saved: {
        id: "m-zero",
        url: "https://cdn.example.com/zero-redis.png",
        finalPrompt: "Rendered: hello",
        status: "success",
      },
    });
  });

  it("creates distinct isolated engine instances and resolves frozen blueprint plans consistently", async () => {
    const e1 = createWorkflowEngine();
    const e2 = createWorkflowEngine();
    assert.notStrictEqual(e1, e2);

    const e1Hooks = [];
    const e2Hooks = [];
    e1.onSuccess((p) => e1Hooks.push(p.runId));
    e2.onSuccess((p) => e2Hooks.push(p.runId));

    const bp = makeSimpleSaveBlueprint("isolated-engines-bp");
    const saveStub = { completeMedia: async (args) => ({ id: args.mediaId, url: args.url }) };

    const r1 = await e1.runWorkflow(bp, { media_id: "m-1", asset_url: "https://cdn.example.com/1.png" }, { adapters: saveStub });
    const r2 = await e2.runWorkflow(bp, { media_id: "m-2", asset_url: "https://cdn.example.com/2.png" }, { adapters: saveStub });

    assert.notEqual(r1.runId, r2.runId);
    assert.deepEqual(e1Hooks, [r1.runId]);
    assert.deepEqual(e2Hooks, [r2.runId]);
  });

  it("prunes dead/disconnected nodes backward from OUTPUT_NODE during compilation and cost estimation", async () => {
    let deadNodeExecuted = false;
    const bp = {
      id: "pruning-bp",
      nodes: [
        {
          id: "active_tpl",
          type: "base.text_template",
          inputs: { template: "Active {{x}}", variables: { x: { fromInput: "x" } } },
        },
        {
          id: "dead_expensive_gen",
          type: "base.image_generate",
          inputs: { model: "nano_banana_2_1", prompt: "unused branch" },
        },
        {
          id: "save_media",
          type: "base.save_media",
          inputs: {
            media_id: { fromInput: "media_id" },
            asset_url: "https://cdn.example.com/active.png",
            final_prompt: { fromNode: "active_tpl", output: "text" },
          },
        },
      ],
    };

    const cost = calculateCost(bp, { x: "ok", media_id: "m-prune" });
    assert.equal(cost.totalCredits, 0, "Pruned paid node must not contribute to cost");
    assert.deepEqual(
      cost.breakdown.map((b) => b.nodeId).sort(),
      ["active_tpl", "save_media"]
    );

    const out = await runWorkflow(
      bp,
      { x: "ok", media_id: "m-prune" },
      {
        adapters: { completeMedia: async (args) => ({ id: args.mediaId, url: args.url, finalPrompt: args.finalPrompt }) },
        nodeContext: {
          executeProvider: async () => {
            deadNodeExecuted = true;
            return { assets: [{ url: "https://cdn.example.com/dead.png" }] };
          },
        },
      }
    );

    assert.equal(out.status, "completed");
    assert.equal(deadNodeExecuted, false, "Pruned branch must never execute");
    assert.equal(out.nodeOutputs.dead_expensive_gen, undefined);
    assert.equal(out.terminalOutputs.save_media.saved_media.finalPrompt, "Active ok");
  });

  it("detects cycles, missing OUTPUT_NODE, duplicate IDs, bad output ports, port mismatches, and missing required node inputs", async () => {
    const invalidBlueprints = [
      {
        label: "cycle",
        bp: {
          id: "cyclic-bp",
          nodes: [
            { id: "a", type: "base.extract", inputs: { data: { fromNode: "b", output: "value" }, path: "x" } },
            { id: "b", type: "base.extract", inputs: { data: { fromNode: "a", output: "value" }, path: "x" } },
            { id: "save", type: "base.save_media", inputs: { media_id: "m", asset_url: { fromNode: "a", output: "text" } } },
          ],
        },
        pattern: /Circular dependency detected/i,
      },
      {
        label: "no OUTPUT_NODE",
        bp: {
          id: "no-output-bp",
          nodes: [{ id: "tpl", type: "base.text_template", inputs: { template: "hello" } }],
        },
        pattern: /has no OUTPUT_NODE/i,
      },
      {
        label: "duplicate node id",
        bp: {
          id: "dup-id-bp",
          nodes: [
            { id: "same", type: "base.text_template", inputs: { template: "a" } },
            { id: "same", type: "base.save_media", inputs: { media_id: "m", asset_url: "https://cdn.example.com/a.png" } },
          ],
        },
        pattern: /Duplicate node id/i,
      },
      {
        label: "missing referenced node",
        bp: {
          id: "missing-node-bp",
          nodes: [
            { id: "save", type: "base.save_media", inputs: { media_id: "m", asset_url: { fromNode: "ghost", output: "text" } } },
          ],
        },
        pattern: /missing node "ghost"/i,
      },
      {
        label: "invalid output port",
        bp: {
          id: "bad-port-bp",
          nodes: [
            { id: "tpl", type: "base.text_template", inputs: { template: "hello" } },
            { id: "save", type: "base.save_media", inputs: { media_id: "m", asset_url: { fromNode: "tpl", output: "no_such_port" } } },
          ],
        },
        pattern: /does not produce output "no_such_port"/i,
      },
      {
        label: "incompatible port type",
        bp: {
          id: "bad-port-type-bp",
          nodes: [
            { id: "tpl", type: "base.text_template", inputs: { template: "hello" } },
            { id: "save", type: "base.save_media", inputs: { media_id: "m", asset_url: { fromNode: "tpl", output: "missing_variables" } } },
          ],
        },
        pattern: /Port type mismatch/i,
      },
      {
        label: "missing required node input",
        bp: {
          id: "missing-req-input-bp",
          nodes: [{ id: "save", type: "base.save_media", inputs: { media_id: "m" } }],
        },
        pattern: /missing required input "asset_url"/i,
      },
    ];

    for (const { label, bp, pattern } of invalidBlueprints) {
      const check = verifyInput(bp, {});
      assert.equal(check.valid, false, `${label}: verifyInput must return valid=false`);
      assert.ok(
        check.errors.some((e) => e.code === "COMPILATION_ERROR" && pattern.test(e.message)),
        `${label}: expected COMPILATION_ERROR matching ${pattern}, got ${JSON.stringify(check.errors)}`
      );

      await assert.rejects(
        () => runWorkflow(bp, {}, { adapters: { completeMedia: async () => ({}) } }),
        (err) => err instanceof WorkflowCompilationError || err instanceof WorkflowValidationError,
        `${label}: runWorkflow must reject invalid blueprint`
      );
    }
  });

  it("executes independent nodes in the same wave concurrently", async () => {
    const bp = {
      id: "parallel-wave-bp",
      nodes: [
        { id: "branch_a", type: "base.llm", inputs: { prompt: "branch A" } },
        { id: "branch_b", type: "base.llm", inputs: { prompt: "branch B" } },
        {
          id: "save_media",
          type: "base.save_media",
          inputs: {
            media_id: "m-par",
            asset_url: { fromNode: "branch_a", output: "text" },
            final_prompt: { fromNode: "branch_b", output: "text" },
          },
        },
      ],
    };

    const gateA = createDeferred();
    const gateB = createDeferred();
    let started = 0;

    const out = await runWorkflow(
      bp,
      {},
      {
        adapters: {
          completeMedia: async (args) => ({ id: args.mediaId, url: args.url, finalPrompt: args.finalPrompt }),
        },
        nodeContext: {
          executeLLM: async ({ prompt }) => {
            started += 1;
            if (started === 2) {
              // Both branches are in flight simultaneously before either resolves
              gateA.resolve();
              gateB.resolve();
            }
            if (prompt === "branch A") {
              await gateA.promise;
              return { content: "https://cdn.example.com/branch-a.png" };
            }
            await gateB.promise;
            return { content: "prompt-from-b" };
          },
        },
      }
    );

    assert.equal(started, 2);
    assert.equal(out.wavesExecuted, 2);
    assert.equal(out.terminalOutputs.save_media.saved_media.url, "https://cdn.example.com/branch-a.png");
    assert.equal(out.terminalOutputs.save_media.saved_media.finalPrompt, "prompt-from-b");
  });

  it("isolates per-run cache and prevents cross-run and cross-tenant leakage", async () => {
    const engine = createWorkflowEngine();
    let resolveLookups = 0;
    let genCalls = 0;

    const bp = {
      id: "cache-isolation-bp",
      nodes: [
        {
          id: "resolve_refs",
          type: "base.resolve_references",
          inputs: { prompt: { fromInput: "prompt" }, references: { fromInput: "references", default: [] } },
        },
        {
          id: "gen",
          type: "base.image_generate",
          inputs: { model: "nano_banana_2_1", prompt: { fromNode: "resolve_refs", output: "prepared_prompt" } },
        },
        {
          id: "save_media",
          type: "base.save_media",
          inputs: {
            media_id: { fromInput: "media_id" },
            asset_url: { fromNode: "gen", output: "image_url" },
            final_prompt: { fromNode: "resolve_refs", output: "prepared_prompt" },
          },
        },
      ],
    };

    const makeAdapters = (tenantTag) => ({
      assertOwnsAny: async () => true,
      getMediaById: async () => null,
      getMediaUrls: async (ids) => {
        resolveLookups += 1;
        return ids.map((id) => ({ mediaId: id, url: `https://cdn.example.com/${tenantTag}/${id}.png`, status: "success" }));
      },
      getCharacterPromptContext: async () => null,
      getElementPromptContext: async () => ({ elements: [] }),
      getAssetPrimaryMedia: async () => null,
      completeMedia: async (args) => ({ id: args.mediaId, url: args.url, tenant: tenantTag }),
    });

    const runOptions = (tenantTag) => ({
      userId: `user-${tenantTag}`,
      adapters: makeAdapters(tenantTag),
      nodeContext: {
        executeProvider: async () => {
          genCalls += 1;
          return { assets: [{ url: `https://cdn.example.com/${tenantTag}/out-${genCalls}.png` }] };
        },
      },
    });

    const [runA, runB] = await Promise.all([
      engine.runWorkflow(bp, { prompt: "sunset beach", references: ["ref-1"], media_id: "m-a" }, runOptions("A")),
      engine.runWorkflow(bp, { prompt: "sunset beach", references: ["ref-1"], media_id: "m-b" }, runOptions("B")),
    ]);

    assert.equal(resolveLookups, 2, "Identical inputs across independent runs must never share cache");
    assert.equal(genCalls, 2, "Non-cacheable generation nodes must run fresh per execution");
    assert.deepEqual(runA.cacheHits, []);
    assert.deepEqual(runB.cacheHits, []);
    assert.deepEqual(runA.nodeOutputs.resolve_refs.reference_urls, ["https://cdn.example.com/A/ref-1.png"]);
    assert.deepEqual(runB.nodeOutputs.resolve_refs.reference_urls, ["https://cdn.example.com/B/ref-1.png"]);
    assert.notEqual(runA.terminalOutputs.save_media.saved_media.url, runB.terminalOutputs.save_media.saved_media.url);

    // Repeat run for the same user on the same engine instance still executes fresh
    const runA2 = await engine.runWorkflow(bp, { prompt: "sunset beach", references: ["ref-1"], media_id: "m-a2" }, runOptions("A"));
    assert.equal(resolveLookups, 3);
    assert.equal(genCalls, 3);
    assert.deepEqual(runA2.cacheHits, []);
  });

  it("validates inputs BEFORE pre-Wave-1 adapter checks (Wave 1 fix) and fails fast when adapter is missing", async () => {
    let paidNodeCalled = false;
    const engine = createWorkflowEngine();

    // 1. Invalid input + missing adapters -> MUST throw WorkflowValidationError, NOT WORKFLOW_ADAPTER_NOT_CONFIGURED
    await assert.rejects(
      () =>
        engine.runWorkflow("video-generation-v3", {
          prompt: "Cinema dolly shot",
          model: "cinema_studio_4",
          media_id: "m-invalid-first",
        }),
      (err) => err instanceof WorkflowValidationError && err.code === "MODEL_TASK_MISMATCH"
    );

    // 2. Valid input + missing required save_media adapter -> fails fast BEFORE Wave 1 (zero paid AI calls)
    await assert.rejects(
      () =>
        engine.runWorkflow(
          "image-remove-background-v3",
          { source_image_url: "https://cdn.example.com/in.png", media_id: "m-no-adapter" },
          {
            nodeContext: {
              executeProvider: async () => {
                paidNodeCalled = true;
                return { assets: [{ url: "https://cdn.example.com/out.png" }] };
              },
            },
          }
        ),
      (err) =>
        err instanceof WorkflowEngineError &&
        err.code === "WORKFLOW_ADAPTER_NOT_CONFIGURED" &&
        err.statusCode === 500
    );
    assert.equal(paidNodeCalled, false, "Must fail before Wave 1 executes paid model node");

    // 3. useExternalPersistence: true requires persistExternalMedia specifically
    await assert.rejects(
      () =>
        engine.runWorkflow(
          "image-remove-background-v3",
          { source_image_url: "https://cdn.example.com/in.png", media_id: "m-ext-missing" },
          {
            adapters: { completeMedia: async () => ({}) },
            nodeContext: {
              useExternalPersistence: true,
              executeProvider: async () => {
                paidNodeCalled = true;
                return { assets: [{ url: "https://cdn.example.com/out.png" }] };
              },
            },
          }
        ),
      (err) =>
        err instanceof WorkflowEngineError &&
        err.code === "WORKFLOW_ADAPTER_NOT_CONFIGURED" &&
        /persistExternalMedia/.test(err.message)
    );
    assert.equal(paidNodeCalled, false);

    // 4. nodeContext.markMediaStatus satisfies save_media without completeMedia/persistExternalMedia
    const marked = [];
    const okRes = await engine.runWorkflow(
      "image-remove-background-v3",
      { source_image_url: "https://cdn.example.com/in.png", media_id: "m-hook" },
      {
        nodeContext: {
          markMediaStatus: async (id, status, payload) => {
            marked.push({ id, status, url: payload.url });
            return { id, status, url: payload.url };
          },
          executeProvider: async () => ({ assets: [{ url: "https://cdn.example.com/cutout.png" }] }),
        },
      }
    );
    assert.equal(okRes.status, "completed");
    assert.deepEqual(marked, [{ id: "m-hook", status: "success", url: "https://cdn.example.com/cutout.png" }]);
  });

  it("enforces adapter precedence (nodeContext > run > engine > global) and locks global config outside test mode", () => {
    const precedenceScript = `
      import {
        configureWorkflowAdapters,
        createWorkflowEngine,
        runWorkflow,
      } from "#workflow-engine/tools";

      const calls = [];
      configureWorkflowAdapters({
        completeMedia: async (args) => {
          calls.push("global:" + args.mediaId);
          return { id: args.mediaId, source: "global" };
        },
      });

      const provider = async () => ({ assets: [{ url: "https://cdn.example.com/out.png" }] });
      const wfId = "image-remove-background-v3";
      const baseInput = { model: "bria_remove_background_2_0", source_image_url: "https://cdn.example.com/in.png" };

      await runWorkflow(wfId, { ...baseInput, media_id: "m-global" }, { nodeContext: { executeProvider: provider } });

      const engine = createWorkflowEngine({
        adapters: {
          completeMedia: async (args) => {
            calls.push("engine:" + args.mediaId);
            return { id: args.mediaId, source: "engine" };
          },
        },
      });
      await engine.runWorkflow(wfId, { ...baseInput, media_id: "m-engine" }, { nodeContext: { executeProvider: provider } });

      await engine.runWorkflow(
        wfId,
        { ...baseInput, media_id: "m-run" },
        {
          adapters: {
            completeMedia: async (args) => {
              calls.push("run:" + args.mediaId);
              return { id: args.mediaId, source: "run" };
            },
          },
          nodeContext: { executeProvider: provider },
        }
      );

      await engine.runWorkflow(
        wfId,
        { ...baseInput, media_id: "m-ctx" },
        {
          adapters: {
            completeMedia: async (args) => {
              calls.push("run-ignored:" + args.mediaId);
              return { id: args.mediaId, source: "run" };
            },
          },
          nodeContext: {
            completeMedia: async (args) => {
              calls.push("nodeContext:" + args.mediaId);
              return { id: args.mediaId, source: "nodeContext" };
            },
            executeProvider: provider,
          },
        }
      );

      console.log(JSON.stringify(calls));
    `;

    const precRes = spawnSync(process.execPath, ["--import", "./tests/setup-env.js", "--input-type=module"], {
      input: precedenceScript,
      encoding: "utf8",
      timeout: 8000,
    });
    assert.equal(precRes.status, 0, `Precedence subprocess failed: ${precRes.stderr}`);
    assert.deepEqual(JSON.parse(precRes.stdout.trim().split(/\r?\n/).pop()), [
      "global:m-global",
      "engine:m-engine",
      "run:m-run",
      "nodeContext:m-ctx",
    ]);

    // Validation errors on configureWorkflowAdapters
    assert.throws(
      () => configureWorkflowAdapters(null),
      (err) => err instanceof WorkflowValidationError && err.field === "adapters"
    );
    assert.throws(
      () => configureWorkflowAdapters({ unknownKey: async () => {} }),
      (err) => err instanceof WorkflowValidationError && err.field === "unknownKey"
    );
    assert.throws(
      () => configureWorkflowAdapters({ completeMedia: "not-a-function" }),
      (err) => err instanceof WorkflowValidationError && err.field === "completeMedia"
    );

    // Production lock check in isolated subprocess
    const lockScript = `
      import { configureWorkflowAdapters } from "#workflow-engine/tools";
      configureWorkflowAdapters({ completeMedia: async () => ({}) });
      try {
        configureWorkflowAdapters({ completeMedia: async () => ({}) });
        console.log(JSON.stringify({ locked: false }));
      } catch (err) {
        console.log(JSON.stringify({ locked: true, code: err.code, statusCode: err.statusCode }));
      }
    `;
    const lockRes = spawnSync(process.execPath, ["--input-type=module"], {
      input: lockScript,
      env: { ...process.env, NODE_ENV: "production" },
      encoding: "utf8",
      timeout: 8000,
    });
    assert.equal(lockRes.status, 0, `Lock subprocess failed: ${lockRes.stderr}`);
    assert.deepEqual(JSON.parse(lockRes.stdout.trim().split(/\r?\n/).pop()), {
      locked: true,
      code: "WORKFLOW_ADAPTERS_LOCKED",
      statusCode: 403,
    });
  });

  it("fires onSuccess/onFailure hooks, supports unsubscribe, isolates hook errors, and stays billing-neutral", async () => {
    const events = [];
    const engine = createWorkflowEngine({
      onSuccess: () => {
        events.push("ctor:success");
      },
      onFailure: () => {
        events.push("ctor:failure");
      },
    });

    const unsubSuccess = engine.onSuccess(() => {
      events.push("instance:success");
    });
    engine.onSuccess(async () => {
      events.push("instance:success-throw");
      throw new Error("hook boom");
    });
    engine.onFailure((payload) => {
      events.push(`instance:failure:${payload.errorCode}`);
    });
    engine.onFailure(async () => {
      events.push("instance:failure-throw");
      throw new Error("failure hook boom");
    });

    const bp = makeSimpleSaveBlueprint("hooks-bp");
    const okRes = await engine.runWorkflow(
      bp,
      { media_id: "m-ok", asset_url: "https://cdn.example.com/ok.png" },
      {
        adapters: { completeMedia: async (args) => ({ id: args.mediaId, url: args.url }) },
        onSuccess: (payload) => {
          events.push(`perRun:success:${payload.workflowId}`);
        },
      }
    );
    assert.equal(okRes.status, "completed");
    assert.deepEqual(events, [
      "ctor:success",
      "instance:success",
      "instance:success-throw",
      "perRun:success:hooks-bp",
    ]);

    events.length = 0;
    unsubSuccess();

    let capturedFailure = null;
    await assert.rejects(
      () =>
        engine.runWorkflow(
          "image-remove-background-v3",
          { model: "bria_remove_background_2_0", source_image_url: "https://cdn.example.com/in.png", media_id: "m-fail" },
          {
            adapters: { completeMedia: async () => ({}) },
            nodeContext: {
              executeProvider: async () => {
                throw new WorkflowUpstreamError("Provider 502 error");
              },
            },
            onFailure: (payload) => {
              capturedFailure = payload;
            },
          }
        ),
      (err) => err instanceof WorkflowUpstreamError && err.nodeId === "generate_image"
    );

    assert.deepEqual(events, [
      "ctor:failure",
      "instance:failure:WORKFLOW_UPSTREAM_ERROR",
      "instance:failure-throw",
    ]);
    assert.ok(capturedFailure);
    assert.equal(capturedFailure.stage, "execute");
    assert.equal(capturedFailure.workflowId, "image-remove-background-v3");
    assert.equal(capturedFailure.nodeId, "generate_image");
    assert.ok(capturedFailure.errorReport);
    assert.doesNotMatch(capturedFailure.errorMessage, /refund/i, "workflow-engine must remain billing-neutral");
  });

  it("throws WORKFLOW_INCOMPLETE and invokes onFailure when executor returns a non-completed status", async () => {
    for (const badResult of [{ status: "partial" }, null]) {
      let failurePayload = null;
      const engine = createWorkflowEngine({
        executor: { execute: async () => badResult },
        onFailure: (payload) => {
          failurePayload = payload;
        },
      });

      await assert.rejects(
        () =>
          engine.runWorkflow(
            "image-remove-background-v3",
            { source_image_url: "https://cdn.example.com/in.png", media_id: "m-incomplete" },
            { adapters: { completeMedia: async () => ({}) } }
          ),
        (err) =>
          err instanceof WorkflowEngineError &&
          err.code === "WORKFLOW_INCOMPLETE" &&
          err.statusCode === 500
      );

      assert.ok(failurePayload, "onFailure must fire on non-completed status");
      assert.equal(failurePayload.workflowId, "image-remove-background-v3");
      assert.equal(failurePayload.error.code, "WORKFLOW_INCOMPLETE");
    }
  });

  it("exposes a consistent billing-neutral error hierarchy and separates serverContext.assetId from blueprint workflowId", async () => {
    const errors = [
      new WorkflowEngineError("CODE_A", "msg", { statusCode: 500 }),
      new WorkflowValidationError("bad input", { field: "prompt" }),
      new WorkflowCompilationError("bad graph"),
      new WorkflowUpstreamError("upstream down"),
      new WorkflowNotFoundError("not found", { resourceId: "wf-x" }),
      new WorkflowSafetyError("unsafe prompt"),
    ];

    for (const err of errors) {
      assert.ok(err instanceof Error);
      assert.ok(err instanceof WorkflowEngineError);
      assert.equal(err.billingAction, "NONE");
    }

    const safetyErr = errors[5];
    assert.equal(safetyErr.statusCode, 422);
    assert.equal(safetyErr.code, "CONTENT_SAFETY_VIOLATION");
    assert.equal(safetyErr.is_safe, false);
    assert.equal(safetyErr.safetyCategory, "CONTENT_SAFETY_VIOLATION");

    assert.equal(errors[1].statusCode, 400);
    assert.equal(errors[2].statusCode, 422);
    assert.equal(errors[3].statusCode, 502);
    assert.equal(errors[3].retryable, true);
    assert.equal(errors[4].statusCode, 404);

    // Invalid workflow input handling
    assert.equal(verifyInput(null, {}).valid, false);
    assert.equal(verifyInput("does-not-exist", {}).errors[0].code, "USE_CASE_NOT_FOUND");
    await assert.rejects(() => runWorkflow(null, {}), WorkflowValidationError);
    await assert.rejects(
      () => runWorkflow("does-not-exist", {}),
      (err) => err instanceof WorkflowNotFoundError && err.code === "USE_CASE_NOT_FOUND"
    );

    // serverContext.assetId passes through to save_media while result.workflowId stays blueprint ID
    const savedCalls = [];
    const out = await runWorkflow(
      "image-remove-background-v3",
      { source_image_url: "https://cdn.example.com/in.png", media_id: "m-ctx-sep" },
      {
        userId: "user-sep",
        serverContext: { assetId: "asset-uuid-999" },
        adapters: {
          completeMedia: async (args) => {
            savedCalls.push(args);
            return { id: args.mediaId, url: args.url };
          },
        },
        nodeContext: {
          executeProvider: async () => ({ assets: [{ url: "https://cdn.example.com/out.png" }] }),
        },
      }
    );

    assert.equal(out.workflowId, "image-remove-background-v3");
    assert.equal(savedCalls[0].assetId, "asset-uuid-999");
    assert.equal(savedCalls[0].workflowId, "asset-uuid-999");
  });
});
