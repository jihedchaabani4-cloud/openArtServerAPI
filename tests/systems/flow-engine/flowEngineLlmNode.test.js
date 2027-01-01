/**
 * Public-seam tests for System 7 (`flow-engine`) — Ticket #52:
 * `ai.llm@1` Public Node, per-node 60s timeout clamped to run budget,
 * strict fail-fast with zero engine retries & downstream `skipped` summaries,
 * `transient`/`permanent` error taxonomy, and real `#models/tools` `runModel` contract.
 *
 * Strictly obeys ADR-0020 / Rule R20: zero `internal/**` imports, zero `fs` reads.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  FlowExecutionError,
  FlowInfrastructureError,
  FlowTimeoutError,
  FlowValidationError,
  isFlowEngineError,
  isTransientFlowError,
} from "#flow-engine/tools";
import { getCatalog, runModel, validateModelInputs } from "#models/tools";
import { baseLogger } from "#shared";
import { createTestFlowEngine } from "../../helpers/flowEngineFakes.js";

describe("System 7: Flow Engine — ai.llm@1 Public Node, Timeouts & Fail-Fast Taxonomy (#52)", () => {
  describe("1. Multi-step core.text -> ai.llm execution & FlowModelsPort contract", () => {
    it("resolves $trigger and $node expressions across core.text -> ai.llm, passes default modelId, userId, systemPrompt, prompt, and returns { text }", async () => {
      const receivedCalls = [];
      const models = {
        async runModel(params) {
          receivedCalls.push(params);
          return {
            content: `Summary for ${params.prompt}`,
            raw: `Summary for ${params.prompt}`,
            model: params.modelId,
            durationMs: 42,
          };
        },
      };

      const { engine, queue, history } = createTestFlowEngine({ models });
      const worker = await engine.consumeJobs();

      try {
        const flow = {
          schemaVersion: 1,
          settings: { timeoutSeconds: 120 },
          nodes: [
            {
              id: "n_idea",
              type: "core.text",
              typeVersion: 1,
              params: { text: "Pitch for {{ $trigger.product }} in {{ $trigger.region }}" },
            },
            {
              id: "n_llm",
              type: "ai.llm",
              typeVersion: 1,
              params: {
                systemPrompt: "You are a concise {{ $trigger.role }}.",
                prompt: 'Summarize: {{ $node["n_idea"].json.text }}',
              },
            },
          ],
          connections: {
            n_idea: { main: [[{ node: "n_llm", type: "main", index: 0 }]] },
          },
        };

        const accepted = await engine.addJob({
          userId: "user-llm-1",
          flow,
          input: {
            product: "solar bikes",
            region: "Tunis",
            role: "editor",
          },
        });

        assert.equal(accepted.status, "pending");
        await queue.drain();

        const view = await engine.getStatus({ userId: "user-llm-1", runId: accepted.runId });
        assert.equal(view.status, "completed");
        assert.equal(view.isTerminal, true);
        assert.equal(view.errorSummary, null);
        assert.deepEqual(view.finalOutput, {
          n_llm: { text: "Summary for Summarize: Pitch for solar bikes in Tunis" },
        });
        assert.equal(view.nodeSummaries.n_idea.status, "completed");
        assert.equal(view.nodeSummaries.n_llm.status, "completed");

        assert.equal(receivedCalls.length, 1);
        const call = receivedCalls[0];
        assert.equal(call.modelId, "gemini-3.1-flash-lite");
        assert.equal(call.systemPrompt, "You are a concise editor.");
        assert.equal(call.prompt, "Summarize: Pitch for solar bikes in Tunis");
        assert.equal(call.userId, "user-llm-1");
        assert.equal(call.timeoutMs, 60_000);
        assert.ok(call.abortSignal instanceof AbortSignal);
        assert.equal(call.abortSignal.aborted, false);

        // Privacy: prompts & systemPrompt must never be persisted into node_summaries
        const rawRow = history.getRawRow(accepted.runId);
        const summariesJson = JSON.stringify(rawRow.node_summaries);
        assert.equal(summariesJson.includes("solar bikes"), false);
        assert.equal(summariesJson.includes("concise editor"), false);
      } finally {
        await worker.stop();
      }
    });

    it("omits systemPrompt when undefined and normalizes { content }, { text }, and { raw } responses into { text }", async () => {
      const responseQueue = [
        { content: "from-content" },
        { text: "from-text" },
        { raw: "from-raw" },
      ];
      const receivedCalls = [];
      const models = {
        async runModel(params) {
          receivedCalls.push(params);
          return responseQueue.shift();
        },
      };

      const { engine, queue } = createTestFlowEngine({ models });
      const worker = await engine.consumeJobs();

      try {
        for (const expected of ["from-content", "from-text", "from-raw"]) {
          const flow = {
            schemaVersion: 1,
            settings: { timeoutSeconds: 60 },
            nodes: [
              {
                id: "n_llm",
                type: "ai.llm",
                typeVersion: 1,
                params: { prompt: `ask-${expected}` },
              },
            ],
            connections: {},
          };

          const { runId } = await engine.addJob({ userId: "user-norm", flow });
          await queue.drain();

          const view = await engine.getStatus({ userId: "user-norm", runId });
          assert.equal(view.status, "completed");
          assert.deepEqual(view.finalOutput, { n_llm: { text: expected } });
        }

        assert.equal(receivedCalls.length, 3);
        for (const call of receivedCalls) {
          assert.equal(Object.prototype.hasOwnProperty.call(call, "systemPrompt"), false);
        }
      } finally {
        await worker.stop();
      }
    });

    it("fails closed with permanent FlowInfrastructureError (FLOW_MODELS_PORT_UNAVAILABLE) when ports.models is missing", async () => {
      for (const badModels of [null, {}]) {
        const { engine, queue } = createTestFlowEngine({ models: badModels });
        const worker = await engine.consumeJobs();

        try {
          const flow = {
            schemaVersion: 1,
            settings: { timeoutSeconds: 60 },
            nodes: [
              { id: "n_llm", type: "ai.llm", typeVersion: 1, params: { prompt: "hello" } },
              { id: "n_after", type: "core.text", typeVersion: 1, params: { text: "after" } },
            ],
            connections: {
              n_llm: { main: [[{ node: "n_after", type: "main", index: 0 }]] },
            },
          };

          const { runId } = await engine.addJob({ userId: "user-no-models", flow });
          await queue.drain();

          const view = await engine.getStatus({ userId: "user-no-models", runId });
          assert.equal(view.status, "failed");
          assert.equal(view.isTerminal, true);
          assert.equal(view.finalOutput, null);
          assert.equal(view.errorSummary.code, "FLOW_MODELS_PORT_UNAVAILABLE");
          assert.equal(view.errorSummary.kind, "permanent");
          assert.equal(view.errorSummary.nodeId, "n_llm");
          assert.equal(view.nodeSummaries.n_llm.status, "failed");
          assert.equal(view.nodeSummaries.n_after.status, "skipped");
          assert.equal(
            isTransientFlowError(
              new FlowInfrastructureError("missing", { code: "FLOW_MODELS_PORT_UNAVAILABLE", kind: "permanent" })
            ),
            false
          );
          assert.equal(
            isFlowEngineError(
              new FlowInfrastructureError("missing", { code: "FLOW_MODELS_PORT_UNAVAILABLE", kind: "permanent" })
            ),
            true
          );
        } finally {
          await worker.stop();
        }
      }
    });
  });

  describe("2. Cross-system boundary with real #models/tools runModel (zero live Google calls)", () => {
    it("wires real #models/tools runModel directly (NODE_ENV=test sdkClient injection) and delivers config.systemInstruction, prompt, default maxOutputTokens, and AbortSignal", async () => {
      const capturedSdkPayloads = [];
      const fakeGoogleClient = {
        models: {
          generateContent: async (sdkPayload) => {
            capturedSdkPayloads.push(sdkPayload);
            return { text: "Real models pipeline output" };
          },
        },
      };

      // Tiny test-only wrapper injecting sdkClient; zero argument renaming or output glue
      const models = {
        validateModelInputs,
        getCatalog,
        runModel: (args) => runModel({ ...args, sdkClient: fakeGoogleClient }),
      };

      const { engine, queue } = createTestFlowEngine({ models });
      const worker = await engine.consumeJobs();

      try {
        // 1. Default model ("gemini-3.1-flash-lite") + systemPrompt + upstream $node ref
        const explicitFlow = {
          schemaVersion: 1,
          settings: { timeoutSeconds: 60 },
          nodes: [
            {
              id: "n_idea",
              type: "core.text",
              typeVersion: 1,
              params: { text: "Wind-powered {{ $trigger.noun }}" },
            },
            {
              id: "n_llm",
              type: "ai.llm",
              typeVersion: 1,
              params: {
                systemPrompt: "Answer in one line.",
                prompt: 'Describe: {{ $node["n_idea"].json.text }}',
              },
            },
          ],
          connections: {
            n_idea: { main: [[{ node: "n_llm", type: "main", index: 0 }]] },
          },
        };

        const run1 = await engine.addJob({
          userId: "user-real-models",
          flow: explicitFlow,
          input: { noun: "ferries" },
        });
        await queue.drain();

        const view1 = await engine.getStatus({ userId: "user-real-models", runId: run1.runId });
        assert.equal(view1.status, "completed");
        assert.deepEqual(view1.finalOutput, { n_llm: { text: "Real models pipeline output" } });

        assert.equal(capturedSdkPayloads.length, 1);
        const payload1 = capturedSdkPayloads[0];
        assert.equal(payload1.config?.maxOutputTokens, 2048);
        assert.equal(payload1.config?.systemInstruction, "Answer in one line.");
        assert.ok(payload1.config?.abortSignal instanceof AbortSignal);
        const contents1 = JSON.stringify(payload1.contents);
        assert.equal(contents1.includes("Describe: Wind-powered ferries"), true);

        // 2. Prompt-only call without systemPrompt preserves default model & manifest maxOutputTokens
        const promptOnlyFlow = {
          schemaVersion: 1,
          settings: { timeoutSeconds: 60 },
          nodes: [
            {
              id: "n_llm_default",
              type: "ai.llm",
              typeVersion: 1,
              params: { prompt: "Default model check" },
            },
          ],
          connections: {},
        };

        const run2 = await engine.addJob({ userId: "user-real-models", flow: promptOnlyFlow });
        await queue.drain();

        const view2 = await engine.getStatus({ userId: "user-real-models", runId: run2.runId });
        assert.equal(view2.status, "completed");
        assert.equal(capturedSdkPayloads.length, 2);
        assert.equal(capturedSdkPayloads[1].config?.maxOutputTokens, 2048);
        assert.equal(capturedSdkPayloads[1].config?.systemInstruction, undefined);
      } finally {
        await worker.stop();
      }
    });
  });

  describe("3. Per-node AbortSignal timeout & run budget clamping", () => {
    it("aborts hung runModel on per-node timeout, fails with transient FlowTimeoutError, clears timers, and marks downstream nodes skipped", async () => {
      let llmCalls = 0;
      let capturedSignal = null;
      let downstreamExecuted = 0;

      const models = {
        runModel({ abortSignal }) {
          llmCalls += 1;
          capturedSignal = abortSignal;
          // Intentionally hung promise that never resolves on its own
          return new Promise(() => {});
        },
      };

      const downstreamProbe = {
        description: { name: "test.probe", version: 1, displayName: "Probe" },
        paramsSchema: { safeParse: (v) => ({ success: true, data: v ?? {} }) },
        async execute() {
          downstreamExecuted += 1;
          return { kind: "output", outputs: [[{ json: { ok: true } }]] };
        },
      };

      const { engine, queue } = createTestFlowEngine({ models, extraNodes: [downstreamProbe] });
      const worker = await engine.consumeJobs();

      try {
        const flow = {
          schemaVersion: 1,
          settings: { timeoutSeconds: 60 },
          nodes: [
            { id: "n_prep", type: "core.text", typeVersion: 1, params: { text: "ready" } },
            { id: "n_llm", type: "ai.llm", typeVersion: 1, params: { prompt: "hang forever", timeoutMs: 35 } },
            { id: "n_down_1", type: "test.probe", typeVersion: 1, params: {} },
            { id: "n_down_2", type: "core.text", typeVersion: 1, params: { text: "never" } },
          ],
          connections: {
            n_prep: { main: [[{ node: "n_llm", type: "main", index: 0 }]] },
            n_llm: { main: [[{ node: "n_down_1", type: "main", index: 0 }]] },
            n_down_1: { main: [[{ node: "n_down_2", type: "main", index: 0 }]] },
          },
        };

        const startedAt = performance.now();
        const { runId } = await engine.addJob({ userId: "user-timeout", flow });
        await queue.drain();
        const elapsedMs = performance.now() - startedAt;

        assert.ok(elapsedMs < 2000, `Expected fast per-node timeout, took ${elapsedMs}ms`);
        assert.equal(llmCalls, 1, "Engine must never retry a timed-out LLM node");
        assert.equal(downstreamExecuted, 0, "Downstream nodes must never execute after timeout");
        assert.ok(capturedSignal instanceof AbortSignal);
        assert.equal(capturedSignal.aborted, true, "Per-node AbortSignal must be aborted on timeout");

        const view = await engine.getStatus({ userId: "user-timeout", runId });
        assert.equal(view.status, "failed");
        assert.equal(view.isTerminal, true);
        assert.equal(view.finalOutput, null);
        assert.equal(view.errorSummary.code, "FLOW_NODE_TIMEOUT");
        assert.equal(view.errorSummary.kind, "transient");
        assert.equal(view.errorSummary.nodeId, "n_llm");

        assert.equal(view.nodeSummaries.n_prep.status, "completed");
        assert.equal(view.nodeSummaries.n_llm.status, "failed");
        assert.equal(view.nodeSummaries.n_llm.error.code, "FLOW_NODE_TIMEOUT");
        assert.equal(view.nodeSummaries.n_llm.error.kind, "transient");
        assert.deepEqual(view.nodeSummaries.n_down_1, {
          status: "skipped",
          cost: 0,
          error: null,
          startedAt: null,
          finishedAt: null,
        });
        assert.deepEqual(view.nodeSummaries.n_down_2, {
          status: "skipped",
          cost: 0,
          error: null,
          startedAt: null,
          finishedAt: null,
        });

        const sampleTimeout = new FlowTimeoutError("timed out", { code: "FLOW_NODE_TIMEOUT", nodeId: "n_llm" });
        assert.equal(isTransientFlowError(sampleTimeout), view.errorSummary.kind === "transient");
      } finally {
        await worker.stop();
      }
    });

    it("clamps ai.llm timeoutMs to remaining run deadline budget and fails fast if budget is already exhausted", async () => {
      const observedTimeouts = [];
      const models = {
        async runModel(params) {
          observedTimeouts.push(params.timeoutMs);
          return { content: "ok" };
        },
      };

      let advanceMs = 0;
      const { engine, queue, clock } = createTestFlowEngine({
        models,
        extraNodes: [
          {
            description: { name: "test.advance", version: 1, displayName: "Advance Clock" },
            paramsSchema: { safeParse: (v) => ({ success: true, data: v ?? {} }) },
            async execute() {
              if (advanceMs > 0) clock.advanceBy(advanceMs);
              return { kind: "output", outputs: [[{ json: { text: "stepped" } }]] };
            },
          },
        ],
      });

      const worker = await engine.consumeJobs();
      try {
        // 1. Run budget 30s < 60s default -> clamped to 30_000ms; after 25s spent -> clamped to 5_000ms
        advanceMs = 25_000;
        const clampedFlow = {
          schemaVersion: 1,
          settings: { timeoutSeconds: 30 },
          nodes: [
            { id: "n_step", type: "test.advance", typeVersion: 1, params: {} },
            { id: "n_llm", type: "ai.llm", typeVersion: 1, params: { prompt: "check budget" } },
          ],
          connections: {
            n_step: { main: [[{ node: "n_llm", type: "main", index: 0 }]] },
          },
        };

        const run1 = await engine.addJob({ userId: "user-budget", flow: clampedFlow });
        await queue.drain();
        const view1 = await engine.getStatus({ userId: "user-budget", runId: run1.runId });
        assert.equal(view1.status, "completed");
        assert.deepEqual(observedTimeouts, [5_000]);

        // 2. Run budget already exhausted before ai.llm starts -> fails with FLOW_RUN_TIMEOUT, runModel not called
        advanceMs = 31_000;
        const exhaustedFlow = {
          schemaVersion: 1,
          settings: { timeoutSeconds: 30 },
          nodes: [
            { id: "n_step", type: "test.advance", typeVersion: 1, params: {} },
            { id: "n_llm", type: "ai.llm", typeVersion: 1, params: { prompt: "too late" } },
            { id: "n_after", type: "core.text", typeVersion: 1, params: { text: "skip me" } },
          ],
          connections: {
            n_step: { main: [[{ node: "n_llm", type: "main", index: 0 }]] },
            n_llm: { main: [[{ node: "n_after", type: "main", index: 0 }]] },
          },
        };

        const run2 = await engine.addJob({ userId: "user-budget", flow: exhaustedFlow });
        await queue.drain();
        const view2 = await engine.getStatus({ userId: "user-budget", runId: run2.runId });
        assert.equal(view2.status, "failed");
        assert.equal(view2.errorSummary.code, "FLOW_RUN_TIMEOUT");
        assert.equal(view2.errorSummary.kind, "transient");
        assert.equal(view2.errorSummary.nodeId, "n_llm");
        assert.equal(view2.nodeSummaries.n_after.status, "skipped");
        assert.equal(observedTimeouts.length, 1, "runModel must not be invoked when run budget is exhausted");
      } finally {
        await worker.stop();
      }
    });
  });

  describe("4. Fail-fast zero-retry error taxonomy, validation & structured durationMs logging", () => {
    it("classifies upstream 429, 5xx, retryable, network, and timeout errors as transient with ZERO engine retries and skips downstream nodes", async () => {
      const transientCases = [
        {
          name: "HTTP 429 rate limit",
          makeError: () => Object.assign(new Error("Too Many Requests"), { statusCode: 429, code: "RATE_LIMITED" }),
          expectedCode: "FLOW_EXECUTION_ERROR",
        },
        {
          name: "HTTP 500 internal error",
          makeError: () => Object.assign(new Error("Internal Server Error"), { status: 500 }),
          expectedCode: "FLOW_EXECUTION_ERROR",
        },
        {
          name: "HTTP 502 bad gateway",
          makeError: () => Object.assign(new Error("Bad Gateway"), { statusCode: 502 }),
          expectedCode: "FLOW_EXECUTION_ERROR",
        },
        {
          name: "HTTP 503 service unavailable",
          makeError: () => Object.assign(new Error("Service Unavailable"), { statusCode: 503 }),
          expectedCode: "FLOW_EXECUTION_ERROR",
        },
        {
          name: "explicit retryable: true",
          makeError: () => Object.assign(new Error("Upstream temporarily overloaded"), { retryable: true }),
          expectedCode: "FLOW_EXECUTION_ERROR",
        },
        {
          name: "network ECONNRESET",
          makeError: () => Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }),
          expectedCode: "FLOW_EXECUTION_ERROR",
        },
        {
          name: "fetch wrapped cause ECONNRESET",
          makeError: () => new TypeError("fetch failed", { cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }) }),
          expectedCode: "FLOW_EXECUTION_ERROR",
        },
        {
          name: "network ETIMEDOUT",
          makeError: () => Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" }),
          expectedCode: "FLOW_EXECUTION_ERROR",
        },
        {
          name: "network EAI_AGAIN",
          makeError: () => Object.assign(new Error("getaddrinfo EAI_AGAIN"), { code: "EAI_AGAIN" }),
          expectedCode: "FLOW_EXECUTION_ERROR",
        },
        {
          name: "upstream AbortError",
          makeError: () => new DOMException("The operation was aborted", "AbortError"),
          expectedCode: "FLOW_EXECUTION_ERROR",
        },
        {
          name: "upstream PROVIDER_TIMEOUT (504)",
          makeError: () =>
            Object.assign(new Error("Provider timed out"), {
              code: "PROVIDER_TIMEOUT",
              statusCode: 504,
              retryable: true,
            }),
          expectedCode: "FLOW_NODE_TIMEOUT",
        },
      ];

      for (const tc of transientCases) {
        let llmCalls = 0;
        let downstreamCalls = 0;
        const models = {
          async runModel() {
            llmCalls += 1;
            throw tc.makeError();
          },
        };
        const probe = {
          description: { name: "test.after", version: 1, displayName: "After" },
          paramsSchema: { safeParse: (v) => ({ success: true, data: v ?? {} }) },
          async execute() {
            downstreamCalls += 1;
            return { kind: "output", outputs: [[{ json: { ok: true } }]] };
          },
        };

        const { engine, queue } = createTestFlowEngine({ models, extraNodes: [probe] });
        const worker = await engine.consumeJobs();
        try {
          const flow = {
            schemaVersion: 1,
            settings: { timeoutSeconds: 60 },
            nodes: [
              { id: "n_prep", type: "core.text", typeVersion: 1, params: { text: "seed" } },
              { id: "n_llm", type: "ai.llm", typeVersion: 1, params: { prompt: "run" } },
              { id: "n_down", type: "test.after", typeVersion: 1, params: {} },
            ],
            connections: {
              n_prep: { main: [[{ node: "n_llm", type: "main", index: 0 }]] },
              n_llm: { main: [[{ node: "n_down", type: "main", index: 0 }]] },
            },
          };

          const { runId } = await engine.addJob({ userId: "user-transient", flow });
          await queue.drain();

          assert.equal(llmCalls, 1, `Expected exactly 1 runModel call (0 retries) for ${tc.name}`);
          assert.equal(downstreamCalls, 0, `Downstream must not run for ${tc.name}`);

          const view = await engine.getStatus({ userId: "user-transient", runId });
          assert.equal(view.status, "failed", `Expected failed run for ${tc.name}`);
          assert.equal(view.finalOutput, null);
          assert.equal(view.errorSummary.kind, "transient", `Expected transient kind for ${tc.name}`);
          assert.equal(view.errorSummary.code, tc.expectedCode, `Wrong error code for ${tc.name}`);
          assert.equal(view.errorSummary.nodeId, "n_llm");
          assert.equal(view.nodeSummaries.n_prep.status, "completed");
          assert.equal(view.nodeSummaries.n_llm.status, "failed");
          assert.equal(view.nodeSummaries.n_down.status, "skipped");

          const sample =
            tc.expectedCode === "FLOW_NODE_TIMEOUT"
              ? new FlowTimeoutError(view.errorSummary.message, { code: tc.expectedCode, nodeId: "n_llm" })
              : new FlowExecutionError(view.errorSummary.message, { kind: "transient", nodeId: "n_llm" });
          assert.equal(isTransientFlowError(sample), view.errorSummary.kind === "transient");
        } finally {
          await worker.stop();
        }
      }
    });

    it("classifies upstream 4xx, validation, safety refusals, and explicit retryable: false as permanent with ZERO retries and skips downstream nodes", async () => {
      const permanentCases = [
        {
          name: "HTTP 400 bad request",
          makeError: () => Object.assign(new Error("Invalid argument"), { statusCode: 400 }),
          expectedCode: "FLOW_MODEL_PARAMS_INVALID",
        },
        {
          name: "HTTP 401 unauthorized",
          makeError: () => Object.assign(new Error("Invalid API key"), { statusCode: 401 }),
          expectedCode: "FLOW_EXECUTION_ERROR",
        },
        {
          name: "HTTP 403 forbidden",
          makeError: () => Object.assign(new Error("Model access denied"), { statusCode: 403 }),
          expectedCode: "FLOW_EXECUTION_ERROR",
        },
        {
          name: "HTTP 404 model not found",
          makeError: () => Object.assign(new Error("Model not found"), { statusCode: 404 }),
          expectedCode: "FLOW_MODEL_NOT_FOUND",
        },
        {
          name: "HTTP 422 provider safety refusal",
          makeError: () =>
            Object.assign(new Error("Content blocked by provider safety policy"), {
              code: "PROVIDER_CONTENT_POLICY_ERROR",
              statusCode: 422,
              retryable: false,
            }),
          expectedCode: "FLOW_EXECUTION_ERROR",
        },
        {
          name: "plain safety refusal without statusCode",
          makeError: () => new Error("Safety refusal: response blocked"),
          expectedCode: "FLOW_EXECUTION_ERROR",
        },
        {
          name: "explicit retryable: false on 503 quota exhaustion",
          makeError: () =>
            Object.assign(new Error("Provider account quota exhausted"), {
              code: "PROVIDER_QUOTA_EXCEEDED",
              statusCode: 503,
              retryable: false,
            }),
          expectedCode: "FLOW_EXECUTION_ERROR",
        },
      ];

      for (const tc of permanentCases) {
        let llmCalls = 0;
        let downstreamCalls = 0;
        const models = {
          async runModel() {
            llmCalls += 1;
            throw tc.makeError();
          },
        };
        const probe = {
          description: { name: "test.after", version: 1, displayName: "After" },
          paramsSchema: { safeParse: (v) => ({ success: true, data: v ?? {} }) },
          async execute() {
            downstreamCalls += 1;
            return { kind: "output", outputs: [[{ json: { ok: true } }]] };
          },
        };

        const { engine, queue } = createTestFlowEngine({ models, extraNodes: [probe] });
        const worker = await engine.consumeJobs();
        try {
          const flow = {
            schemaVersion: 1,
            settings: { timeoutSeconds: 60 },
            nodes: [
              { id: "n_llm", type: "ai.llm", typeVersion: 1, params: { prompt: "unsafe or invalid" } },
              { id: "n_down", type: "test.after", typeVersion: 1, params: {} },
            ],
            connections: {
              n_llm: { main: [[{ node: "n_down", type: "main", index: 0 }]] },
            },
          };

          const { runId } = await engine.addJob({ userId: "user-perm", flow });
          await queue.drain();

          assert.equal(llmCalls, 1, `Expected exactly 1 runModel call (0 retries) for ${tc.name}`);
          assert.equal(downstreamCalls, 0, `Downstream must not run for ${tc.name}`);

          const view = await engine.getStatus({ userId: "user-perm", runId });
          assert.equal(view.status, "failed", `Expected failed run for ${tc.name}`);
          assert.equal(view.finalOutput, null);
          assert.equal(view.errorSummary.kind, "permanent", `Expected permanent kind for ${tc.name}`);
          assert.equal(view.errorSummary.code, tc.expectedCode);
          assert.equal(view.errorSummary.nodeId, "n_llm");
          assert.equal(view.nodeSummaries.n_llm.status, "failed");
          assert.equal(view.nodeSummaries.n_down.status, "skipped");

          const sample = new FlowExecutionError(view.errorSummary.message, { kind: "permanent", nodeId: "n_llm" });
          assert.equal(isTransientFlowError(sample), view.errorSummary.kind === "transient");
        } finally {
          await worker.stop();
        }
      }
    });

    it("rejects invalid ai.llm params (missing/blank prompt, blank model, non-string systemPrompt) with permanent FlowValidationError without calling runModel", async () => {
      const invalidParamsCases = [
        { name: "missing prompt", params: {} },
        { name: "empty prompt", params: { prompt: "" } },
        { name: "blank prompt", params: { prompt: "   \n\t " } },
        { name: "blank model", params: { prompt: "hi", model: "   " } },
        { name: "non-string model", params: { prompt: "hi", model: 123 } },
        { name: "non-string systemPrompt", params: { prompt: "hi", systemPrompt: 42 } },
      ];

      for (const tc of invalidParamsCases) {
        let llmCalls = 0;
        const models = {
          async runModel() {
            llmCalls += 1;
            return { content: "should not run" };
          },
        };

        const { engine, queue } = createTestFlowEngine({ models });
        const worker = await engine.consumeJobs();
        try {
          const flow = {
            schemaVersion: 1,
            settings: { timeoutSeconds: 60 },
            nodes: [
              { id: "n_llm", type: "ai.llm", typeVersion: 1, params: tc.params },
              { id: "n_down", type: "core.text", typeVersion: 1, params: { text: "after" } },
            ],
            connections: {
              n_llm: { main: [[{ node: "n_down", type: "main", index: 0 }]] },
            },
          };

          const { runId } = await engine.addJob({ userId: "user-val", flow });
          await queue.drain();

          assert.equal(llmCalls, 0, `runModel must not run for ${tc.name}`);
          const view = await engine.getStatus({ userId: "user-val", runId });
          assert.equal(view.status, "failed");
          assert.equal(view.errorSummary.code, "FLOW_NODE_PARAMS_INVALID", `Wrong code for ${tc.name}`);
          assert.equal(view.errorSummary.kind, "permanent");
          assert.equal(view.errorSummary.nodeId, "n_llm");
          assert.equal(view.nodeSummaries.n_down.status, "skipped");
          assert.equal(isTransientFlowError(new FlowValidationError("invalid")), false);
        } finally {
          await worker.stop();
        }
      }
    });

    it("logs structured durationMs per completed node (runId, nodeId) without leaking prompts, systemPrompt, or model output", async () => {
      const capturedLogs = [];
      const origInfo = baseLogger.info;
      baseLogger.info = function (obj, msg) {
        capturedLogs.push({ obj, msg });
        return origInfo.call(this, obj, msg);
      };

      const models = {
        async runModel() {
          return {
            content: "SECRET_OUTPUT_SENTINEL_999",
            raw: "SECRET_OUTPUT_SENTINEL_999",
            durationMs: 73,
          };
        },
      };

      const { engine, queue } = createTestFlowEngine({ models });
      const worker = await engine.consumeJobs();
      try {
        const flow = {
          schemaVersion: 1,
          settings: { timeoutSeconds: 60 },
          nodes: [
            { id: "n_idea", type: "core.text", typeVersion: 1, params: { text: "SECRET_PROMPT_SENTINEL_111" } },
            {
              id: "n_llm",
              type: "ai.llm",
              typeVersion: 1,
              params: {
                systemPrompt: "SECRET_SYSTEM_SENTINEL_222",
                prompt: '{{ $node["n_idea"].json.text }}',
              },
            },
          ],
          connections: {
            n_idea: { main: [[{ node: "n_llm", type: "main", index: 0 }]] },
          },
        };

        const { runId } = await engine.addJob({ userId: "user-log", flow });
        await queue.drain();

        const nodeCompletedLogs = capturedLogs.filter((entry) => entry.msg === "FLOW_NODE_COMPLETED" || String(entry.msg).includes("FLOW_NODE_COMPLETED"));
        const ideaLog = nodeCompletedLogs.find((entry) => entry.obj?.runId === runId && entry.obj?.nodeId === "n_idea");
        const llmLog = nodeCompletedLogs.find((entry) => entry.obj?.runId === runId && entry.obj?.nodeId === "n_llm");

        assert.ok(ideaLog, "Expected structured FLOW_NODE_COMPLETED log for n_idea");
        assert.ok(llmLog, "Expected structured FLOW_NODE_COMPLETED log for n_llm");
        assert.equal(typeof ideaLog.obj.durationMs, "number");
        assert.ok(ideaLog.obj.durationMs >= 0);
        assert.equal(typeof llmLog.obj.durationMs, "number");
        assert.ok(llmLog.obj.durationMs >= 0);
        assert.equal(llmLog.obj.providerDurationMs, 73);

        const allSerializedLogs = JSON.stringify(capturedLogs);
        assert.equal(allSerializedLogs.includes("SECRET_PROMPT_SENTINEL_111"), false);
        assert.equal(allSerializedLogs.includes("SECRET_SYSTEM_SENTINEL_222"), false);
        assert.equal(allSerializedLogs.includes("SECRET_OUTPUT_SENTINEL_999"), false);
      } finally {
        baseLogger.info = origInfo;
        await worker.stop();
      }
    });
  });

  describe("5. Node Catalog (listNodeTypes) & Dynamic LLM Model Selection via #models/tools", () => {
    it("listNodeTypes exposes all registered nodes including ai.llm with 3 params and populates model.options dynamically from #models/tools getCatalog", async () => {
      const extraNode = {
        description: { name: "custom.helper", version: 1, displayName: "Custom Helper" },
        paramsSchema: { safeParse: (v) => ({ success: true, data: v ?? {} }) },
        async execute() {
          return { kind: "output", outputs: [[{ json: { ok: true } }]] };
        },
      };

      const { engine } = createTestFlowEngine({
        models: { getCatalog, validateModelInputs, runModel },
        extraNodes: [extraNode],
      });

      const allNodes = await engine.listNodeTypes();
      assert.equal(allNodes.some((n) => n.name === "custom.helper"), true, "All registered nodes must be exposed directly");
      assert.equal(allNodes.some((n) => n.name === "workspace.resolve_media"), true);
      assert.equal(allNodes.some((n) => n.name === "workspace.save_media"), true);

      const llmDesc = allNodes.find((n) => n.name === "ai.llm");
      assert.ok(llmDesc, "ai.llm must be listed in node catalog");
      assert.deepEqual(
        llmDesc.properties.map((p) => p.key),
        ["model", "systemPrompt", "prompt", "jsonMode", "temperature"],
        "ai.llm must expose model, systemPrompt, prompt, jsonMode, temperature"
      );

      const modelProp = llmDesc.properties[0];
      assert.equal(modelProp.type, "model_select");
      assert.equal(modelProp.modelDomain, "llm");
      assert.equal(modelProp.required, false);
      assert.equal(modelProp.default, "gemini-3.1-flash-lite");
      assert.ok(Array.isArray(modelProp.options) && modelProp.options.length >= 6);
      assert.ok(modelProp.options.some((o) => o.value === "gemini_3_1_flash_lite"));
      assert.ok(modelProp.options.some((o) => o.value === "gemini_3_flash"));
      assert.ok(modelProp.options.some((o) => o.value === "gemini_2_0_flash"));
      // Must NOT leak non-LLM models into ai.llm options
      assert.equal(modelProp.options.some((o) => o.value === "kling_3_0_pro"), false);
    });

    it("executes any model chosen from listNodeTypes() options via #models/tools runModel (static or expression)", async () => {
      const capturedPayloads = [];
      const fakeGoogleClient = {
        models: {
          generateContent: async (sdkPayload) => {
            capturedPayloads.push(sdkPayload);
            return { text: `Answered by ${sdkPayload.model}` };
          },
        },
      };

      const models = {
        getCatalog,
        validateModelInputs,
        runModel: (args) => runModel({ ...args, sdkClient: fakeGoogleClient }),
      };

      const { engine, queue } = createTestFlowEngine({ models });
      const worker = await engine.consumeJobs();
      try {
        const nodes = await engine.listNodeTypes();
        const llmOptions = nodes.find((n) => n.name === "ai.llm").properties.find((p) => p.key === "model").options;
        const chosenModel = llmOptions.find((o) => o.value === "gemini_3_flash").value;

        const flow = {
          schemaVersion: 1,
          settings: { timeoutSeconds: 60 },
          nodes: [
            {
              id: "n_llm",
              type: "ai.llm",
              typeVersion: 1,
              params: {
                model: "{{ $trigger.model }}",
                systemPrompt: "Be concise.",
                prompt: "Describe {{ $trigger.subject }}",
              },
            },
          ],
          connections: {},
        };

        const run1 = await engine.addJob({
          userId: "user-llm-select",
          flow,
          input: { model: chosenModel, subject: "harbor sunrise" },
        });
        await queue.drain();

        const view1 = await engine.getStatus({ userId: "user-llm-select", runId: run1.runId });
        assert.equal(view1.status, "completed");
        assert.deepEqual(view1.finalOutput, { n_llm: { text: "Answered by gemini-3.6-flash" } });
        assert.equal(capturedPayloads.length, 1);
        assert.equal(capturedPayloads[0].model, "gemini-3.6-flash");
        assert.equal(capturedPayloads[0].config?.systemInstruction, "Be concise.");

        const run2 = await engine.addJob({
          userId: "user-llm-select",
          flow,
          input: { model: "gemini_2_0_flash", subject: "desert dusk" },
        });
        await queue.drain();

        const view2 = await engine.getStatus({ userId: "user-llm-select", runId: run2.runId });
        assert.equal(view2.status, "completed");
        assert.deepEqual(view2.finalOutput, { n_llm: { text: "Answered by gemini-2.0-flash" } });
        assert.equal(capturedPayloads.length, 2);
        assert.equal(capturedPayloads[1].model, "gemini-2.0-flash");
      } finally {
        await worker.stop();
      }
    });

    it("rejects non-LLM domain models and unknown modelIds before calling runModel with permanent FlowValidationError", async () => {
      let runModelCalls = 0;
      const models = {
        validateModelInputs,
        async runModel() {
          runModelCalls += 1;
          return { content: "should-not-run" };
        },
      };

      const { engine, queue } = createTestFlowEngine({ models });
      const worker = await engine.consumeJobs();
      try {
        const cases = [
          { model: "kling_3_0_pro", expectedCode: "FLOW_MODEL_DOMAIN_MISMATCH" },
          { model: "nano_banana_2_1", expectedCode: "FLOW_MODEL_DOMAIN_MISMATCH" },
          { model: "nonexistent_llm_xyz_999", expectedCode: "FLOW_MODEL_NOT_FOUND" },
        ];

        for (const tc of cases) {
          const flow = {
            schemaVersion: 1,
            settings: { timeoutSeconds: 60 },
            nodes: [
              { id: "n_llm", type: "ai.llm", typeVersion: 1, params: { model: tc.model, prompt: "hello" } },
              { id: "n_down", type: "core.text", typeVersion: 1, params: { text: "after" } },
            ],
            connections: {
              n_llm: { main: [[{ node: "n_down", type: "main", index: 0 }]] },
            },
          };

          const { runId } = await engine.addJob({ userId: "user-domain-check", flow });
          await queue.drain();

          const view = await engine.getStatus({ userId: "user-domain-check", runId });
          assert.equal(view.status, "failed");
          assert.equal(view.errorSummary.code, tc.expectedCode, `Wrong code for model ${tc.model}`);
          assert.equal(view.errorSummary.kind, "permanent");
          assert.equal(view.errorSummary.nodeId, "n_llm");
          assert.equal(view.nodeSummaries.n_down.status, "skipped");
        }

        assert.equal(runModelCalls, 0, "runModel must never be called for wrong-domain or unknown models");
      } finally {
        await worker.stop();
      }
    });

    it("classifies BillingContextMissingError and configuration errors as permanent with 0 retries under retryOnFail (M1)", async () => {
      let calls = 0;
      const errors = [
        Object.assign(new Error("userId is required for charged operations"), {
          name: "BillingContextMissingError",
          code: "BILLING_CONTEXT_MISSING",
          statusCode: 500,
        }),
        Object.assign(new Error("Provider API key missing"), {
          name: "ModelsConfigurationError",
          code: "CONFIGURATION_ERROR",
          category: "CONFIGURATION",
          statusCode: 500,
        }),
      ];

      for (const upstreamErr of errors) {
        calls = 0;
        const { engine } = createTestFlowEngine({
          models: {
            getCatalog,
            validateModelInputs,
            async runModel() {
              calls += 1;
              throw upstreamErr;
            },
          },
        });

        // ai.llm@1 with retryOnFail: true -> 0 retries
        const llmRes = await engine.runFlow({
          flow: {
            schemaVersion: 1,
            nodes: [
              {
                id: "n_llm",
                type: "ai.llm",
                typeVersion: 1,
                retryOnFail: true,
                maxTries: 3,
                waitBetweenTries: 0,
                params: { prompt: "hello" },
              },
            ],
            connections: {},
          },
        });
        assert.equal(llmRes.status, "failed");
        assert.equal(llmRes.errorSummary.kind, "permanent");
        assert.equal(calls, 1, `ai.llm must NOT retry ${upstreamErr.code}`);

        // models.run@1 with retryOnFail: true -> 0 retries
        calls = 0;
        const runRes = await engine.runFlow({
          flow: {
            schemaVersion: 1,
            nodes: [
              {
                id: "n_run",
                type: "models.run",
                typeVersion: 1,
                retryOnFail: true,
                maxTries: 3,
                waitBetweenTries: 0,
                params: { model: "gemini_3_1_flash_lite", config: { prompt: "hello" } },
              },
            ],
            connections: {},
          },
        });
        assert.equal(runRes.status, "failed");
        assert.equal(runRes.errorSummary.kind, "permanent");
        assert.equal(calls, 1, `models.run must NOT retry ${upstreamErr.code}`);
      }
    });

    it("supports jsonMode + temperature (forwards args, parses preamble/fenced/res.json, retries transient FLOW_LLM_INVALID_JSON, blocks prototype keys)", async () => {
      const captured = [];
      let replyQueue = [
        { text: "not json at all" },
        { text: 'Sure! Here is JSON: {"safe": true, "tags": ["ok"]}' },
        { text: '{"ignored": true}', json: { fromResJson: 42 } },
        { text: '{"__proto__": {"polluted": true}}' },
      ];
      const { engine } = createTestFlowEngine({
        models: {
          async runModel(req) {
            captured.push(req);
            return replyQueue.shift();
          },
        },
      });

      // 1. Invalid JSON throws transient FLOW_LLM_INVALID_JSON -> retryOnFail recovers on attempt 2 with preamble JSON
      const retryRes = await engine.runFlow({
        userId: "u-json",
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_llm",
              type: "ai.llm",
              typeVersion: 1,
              retryOnFail: true,
              maxTries: 2,
              waitBetweenTries: 0,
              params: { prompt: "classify", jsonMode: true, temperature: 0 },
            },
          ],
          connections: {},
        },
      });
      assert.equal(retryRes.status, "completed");
      assert.equal(captured.length, 2);
      assert.equal(captured[0].jsonMode, true);
      assert.equal(captured[0].temperature, 0);
      assert.deepEqual(retryRes.finalOutput.n_llm.json, { safe: true, tags: ["ok"] });

      // 2. Prefers valid res.json when provider supplies it directly
      const directRes = await engine.runFlow({
        userId: "u-json",
        flow: {
          schemaVersion: 1,
          nodes: [{ id: "n_llm", type: "ai.llm", typeVersion: 1, params: { prompt: "direct", jsonMode: true } }],
          connections: {},
        },
      });
      assert.equal(directRes.status, "completed");
      assert.deepEqual(directRes.finalOutput.n_llm.json, { fromResJson: 42 });

      // 3. Rejects prototype-polluting keys in JSON output fail-closed
      const protoRes = await engine.runFlow({
        userId: "u-json",
        flow: {
          schemaVersion: 1,
          nodes: [{ id: "n_llm", type: "ai.llm", typeVersion: 1, params: { prompt: "proto", jsonMode: true } }],
          connections: {},
        },
      });
      assert.equal(protoRes.status, "failed");
      assert.equal(protoRes.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");
      assert.equal(({}).polluted, undefined);
    });

    it("fails fast in linear time on pathological unclosed JSON braces and rejects scalar JSON primitives in jsonMode", async () => {
      // 1. Pathological unclosed braces fail fast (< 250ms) with transient FLOW_LLM_INVALID_JSON
      const { engine: dosEngine } = createTestFlowEngine({
        models: { async runModel() { return { text: "{".repeat(25_000) }; } },
      });
      const startMs = Date.now();
      const dosRes = await dosEngine.runFlow({
        userId: "u-dos",
        flow: {
          schemaVersion: 1,
          nodes: [{ id: "n_llm", type: "ai.llm", typeVersion: 1, params: { prompt: "go", jsonMode: true } }],
          connections: {},
        },
      });
      assert.equal(dosRes.status, "failed");
      assert.equal(dosRes.errorSummary.code, "FLOW_LLM_INVALID_JSON");
      assert.equal(dosRes.errorSummary.kind, "transient");
      assert.ok(Date.now() - startMs < 250, `Expected linear-time failure, took ${Date.now() - startMs}ms`);

      // 2. Scalar JSON primitives ("null", "true", "123", '"sorry"') reject as transient FLOW_LLM_INVALID_JSON
      for (const scalar of ["null", "true", "123", '"sorry"']) {
        let attempts = 0;
        const { engine: primEngine } = createTestFlowEngine({
          models: {
            async runModel() {
              attempts += 1;
              return attempts === 1 ? { text: scalar } : { text: '{"safe":true}' };
            },
          },
        });
        const retryScalar = await primEngine.runFlow({
          userId: "u-prim",
          flow: {
            schemaVersion: 1,
            nodes: [
              {
                id: "n_llm",
                type: "ai.llm",
                typeVersion: 1,
                retryOnFail: true,
                maxTries: 2,
                waitBetweenTries: 0,
                params: { prompt: "classify", jsonMode: true },
              },
            ],
            connections: {},
          },
        });
        assert.equal(retryScalar.status, "completed", `Scalar ${scalar} should trigger retry and recover`);
        assert.equal(attempts, 2);
        assert.deepEqual(retryScalar.finalOutput.n_llm.json, { safe: true });
      }
    });

    it("passes temperature into validateModelInputs and maps runModel validation errors via maybeMapModelValidationError", async () => {
      const seenCandidateParams = [];
      let runModelCalls = 0;
      const { engine } = createTestFlowEngine({
        models: {
          validateModelInputs(_model, params) {
            seenCandidateParams.push(params);
          },
          async runModel() {
            runModelCalls += 1;
            const err = new Error("Unsupported temperature parameter");
            err.name = "UnknownParameterError";
            throw err;
          },
        },
      });

      const res = await engine.runFlow({
        userId: "u-temp",
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_llm",
              type: "ai.llm",
              typeVersion: 1,
              retryOnFail: true,
              maxTries: 3,
              waitBetweenTries: 0,
              params: { prompt: "hi", temperature: 0.7 },
            },
          ],
          connections: {},
        },
      });
      assert.equal(res.status, "failed");
      assert.equal(res.errorSummary.code, "FLOW_MODEL_PARAMS_INVALID");
      assert.equal(res.errorSummary.kind, "permanent");
      assert.equal(runModelCalls, 1, "mapped validation error must not retry");
      assert.equal(seenCandidateParams[0].temperature, 0.7);
    });
  });
});
