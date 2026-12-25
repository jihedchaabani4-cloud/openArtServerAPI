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
import { runModel, validateModelInputs } from "#models/tools";
import { baseLogger } from "#shared";
import { createTestFlowEngine } from "../../helpers/flowEngineFakes.js";

describe("System 7: Flow Engine — ai.llm@1 Public Node, Timeouts & Fail-Fast Taxonomy (#52)", () => {
  describe("1. Multi-step core.text -> ai.llm execution & FlowModelsPort contract", () => {
    it("resolves $trigger and $node expressions across core.text -> ai.llm, passes default modelId, userId, systemPrompt, prompt, maxTokens, and returns { text }", async () => {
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
      await engine.startFlowWorker();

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
                maxTokens: 256,
              },
            },
          ],
          connections: {
            n_idea: { main: [[{ node: "n_llm", type: "main", index: 0 }]] },
          },
        };

        const accepted = await engine.startRun({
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
        assert.equal(call.maxTokens, 256);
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
        await engine.stopFlowWorker();
      }
    });

    it("omits systemPrompt and maxTokens when undefined and normalizes { content }, { text }, and { raw } responses into { text }", async () => {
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
      await engine.startFlowWorker();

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

          const { runId } = await engine.startRun({ userId: "user-norm", flow });
          await queue.drain();

          const view = await engine.getStatus({ userId: "user-norm", runId });
          assert.equal(view.status, "completed");
          assert.deepEqual(view.finalOutput, { n_llm: { text: expected } });
        }

        assert.equal(receivedCalls.length, 3);
        for (const call of receivedCalls) {
          assert.equal(Object.prototype.hasOwnProperty.call(call, "systemPrompt"), false);
          assert.equal(Object.prototype.hasOwnProperty.call(call, "maxTokens"), false);
        }
      } finally {
        await engine.stopFlowWorker();
      }
    });

    it("fails closed with permanent FlowInfrastructureError (FLOW_MODELS_PORT_UNAVAILABLE) when ports.models is missing", async () => {
      for (const badModels of [null, {}]) {
        const { engine, queue } = createTestFlowEngine({ models: badModels });
        await engine.startFlowWorker();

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

          const { runId } = await engine.startRun({ userId: "user-no-models", flow });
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
          await engine.stopFlowWorker();
        }
      }
    });
  });

  describe("2. Cross-system boundary with real #models/tools runModel (zero live Google calls)", () => {
    it("wires real #models/tools runModel directly (NODE_ENV=test sdkClient injection) and delivers config.maxOutputTokens, config.systemInstruction, prompt, and AbortSignal", async () => {
      const capturedSdkPayloads = [];
      const fakeGoogleClient = {
        models: {
          generateContent: async (sdkPayload) => {
            capturedSdkPayloads.push(sdkPayload);
            return { text: "Real models pipeline output" };
          },
        },
      };

      // Tiny 3-line test-only wrapper injecting sdkClient; zero argument renaming or output glue
      const models = {
        runModel: (args) => runModel({ ...args, sdkClient: fakeGoogleClient }),
      };

      const { engine, queue } = createTestFlowEngine({ models });
      await engine.startFlowWorker();

      try {
        // 1. Explicit maxTokens + default model ("gemini-3.1-flash-lite") + systemPrompt + upstream $node ref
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
                maxTokens: 128,
              },
            },
          ],
          connections: {
            n_idea: { main: [[{ node: "n_llm", type: "main", index: 0 }]] },
          },
        };

        const run1 = await engine.startRun({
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
        assert.equal(payload1.config?.maxOutputTokens, 128);
        assert.equal(payload1.config?.systemInstruction, "Answer in one line.");
        assert.ok(payload1.config?.abortSignal instanceof AbortSignal);
        const contents1 = JSON.stringify(payload1.contents);
        assert.equal(contents1.includes("Describe: Wind-powered ferries"), true);

        // 2. Omitted maxTokens preserves manifest default 2048
        const defaultTokensFlow = {
          schemaVersion: 1,
          settings: { timeoutSeconds: 60 },
          nodes: [
            {
              id: "n_llm_default",
              type: "ai.llm",
              typeVersion: 1,
              params: { prompt: "Default token limit check" },
            },
          ],
          connections: {},
        };

        const run2 = await engine.startRun({ userId: "user-real-models", flow: defaultTokensFlow });
        await queue.drain();

        const view2 = await engine.getStatus({ userId: "user-real-models", runId: run2.runId });
        assert.equal(view2.status, "completed");
        assert.equal(capturedSdkPayloads.length, 2);
        assert.equal(capturedSdkPayloads[1].config?.maxOutputTokens, 2048);
      } finally {
        await engine.stopFlowWorker();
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
        description: { name: "test.probe", version: 1, visibility: "public", displayName: "Probe" },
        paramsSchema: { safeParse: (v) => ({ success: true, data: v ?? {} }) },
        async execute() {
          downstreamExecuted += 1;
          return { kind: "output", outputs: [[{ json: { ok: true } }]] };
        },
      };

      const { engine, queue } = createTestFlowEngine({ models, extraNodes: [downstreamProbe] });
      await engine.startFlowWorker();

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
        const { runId } = await engine.startRun({ userId: "user-timeout", flow });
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
        await engine.stopFlowWorker();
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
            description: { name: "test.advance", version: 1, visibility: "public", displayName: "Advance Clock" },
            paramsSchema: { safeParse: (v) => ({ success: true, data: v ?? {} }) },
            async execute() {
              if (advanceMs > 0) clock.advanceBy(advanceMs);
              return { kind: "output", outputs: [[{ json: { text: "stepped" } }]] };
            },
          },
        ],
      });

      await engine.startFlowWorker();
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

        const run1 = await engine.startRun({ userId: "user-budget", flow: clampedFlow });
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

        const run2 = await engine.startRun({ userId: "user-budget", flow: exhaustedFlow });
        await queue.drain();
        const view2 = await engine.getStatus({ userId: "user-budget", runId: run2.runId });
        assert.equal(view2.status, "failed");
        assert.equal(view2.errorSummary.code, "FLOW_RUN_TIMEOUT");
        assert.equal(view2.errorSummary.kind, "transient");
        assert.equal(view2.errorSummary.nodeId, "n_llm");
        assert.equal(view2.nodeSummaries.n_after.status, "skipped");
        assert.equal(observedTimeouts.length, 1, "runModel must not be invoked when run budget is exhausted");
      } finally {
        await engine.stopFlowWorker();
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
          description: { name: "test.after", version: 1, visibility: "public", displayName: "After" },
          paramsSchema: { safeParse: (v) => ({ success: true, data: v ?? {} }) },
          async execute() {
            downstreamCalls += 1;
            return { kind: "output", outputs: [[{ json: { ok: true } }]] };
          },
        };

        const { engine, queue } = createTestFlowEngine({ models, extraNodes: [probe] });
        await engine.startFlowWorker();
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

          const { runId } = await engine.startRun({ userId: "user-transient", flow });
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
          await engine.stopFlowWorker();
        }
      }
    });

    it("classifies upstream 4xx, validation, safety refusals, and explicit retryable: false as permanent with ZERO retries and skips downstream nodes", async () => {
      const permanentCases = [
        {
          name: "HTTP 400 bad request",
          makeError: () => Object.assign(new Error("Invalid argument"), { statusCode: 400 }),
        },
        {
          name: "HTTP 401 unauthorized",
          makeError: () => Object.assign(new Error("Invalid API key"), { statusCode: 401 }),
        },
        {
          name: "HTTP 403 forbidden",
          makeError: () => Object.assign(new Error("Model access denied"), { statusCode: 403 }),
        },
        {
          name: "HTTP 404 model not found",
          makeError: () => Object.assign(new Error("Model not found"), { statusCode: 404 }),
        },
        {
          name: "HTTP 422 provider safety refusal",
          makeError: () =>
            Object.assign(new Error("Content blocked by provider safety policy"), {
              code: "PROVIDER_CONTENT_POLICY_ERROR",
              statusCode: 422,
              retryable: false,
            }),
        },
        {
          name: "plain safety refusal without statusCode",
          makeError: () => new Error("Safety refusal: response blocked"),
        },
        {
          name: "explicit retryable: false on 503 quota exhaustion",
          makeError: () =>
            Object.assign(new Error("Provider account quota exhausted"), {
              code: "PROVIDER_QUOTA_EXCEEDED",
              statusCode: 503,
              retryable: false,
            }),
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
          description: { name: "test.after", version: 1, visibility: "public", displayName: "After" },
          paramsSchema: { safeParse: (v) => ({ success: true, data: v ?? {} }) },
          async execute() {
            downstreamCalls += 1;
            return { kind: "output", outputs: [[{ json: { ok: true } }]] };
          },
        };

        const { engine, queue } = createTestFlowEngine({ models, extraNodes: [probe] });
        await engine.startFlowWorker();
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

          const { runId } = await engine.startRun({ userId: "user-perm", flow });
          await queue.drain();

          assert.equal(llmCalls, 1, `Expected exactly 1 runModel call (0 retries) for ${tc.name}`);
          assert.equal(downstreamCalls, 0, `Downstream must not run for ${tc.name}`);

          const view = await engine.getStatus({ userId: "user-perm", runId });
          assert.equal(view.status, "failed", `Expected failed run for ${tc.name}`);
          assert.equal(view.finalOutput, null);
          assert.equal(view.errorSummary.kind, "permanent", `Expected permanent kind for ${tc.name}`);
          assert.equal(view.errorSummary.code, "FLOW_EXECUTION_ERROR");
          assert.equal(view.errorSummary.nodeId, "n_llm");
          assert.equal(view.nodeSummaries.n_llm.status, "failed");
          assert.equal(view.nodeSummaries.n_down.status, "skipped");

          const sample = new FlowExecutionError(view.errorSummary.message, { kind: "permanent", nodeId: "n_llm" });
          assert.equal(isTransientFlowError(sample), view.errorSummary.kind === "transient");
        } finally {
          await engine.stopFlowWorker();
        }
      }
    });

    it("rejects invalid ai.llm params (empty/blank prompt or invalid maxTokens) with permanent FlowValidationError without calling runModel", async () => {
      const invalidParamsCases = [
        { name: "missing prompt", params: {} },
        { name: "empty prompt", params: { prompt: "" } },
        { name: "blank prompt", params: { prompt: "   \n\t " } },
        { name: "maxTokens = 0", params: { prompt: "hi", maxTokens: 0 } },
        { name: "negative maxTokens", params: { prompt: "hi", maxTokens: -5 } },
        { name: "float maxTokens", params: { prompt: "hi", maxTokens: 12.5 } },
        { name: "string maxTokens", params: { prompt: "hi", maxTokens: "128" } },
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
        await engine.startFlowWorker();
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

          const { runId } = await engine.startRun({ userId: "user-val", flow });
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
          await engine.stopFlowWorker();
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
      await engine.startFlowWorker();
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

        const { runId } = await engine.startRun({ userId: "user-log", flow });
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
        await engine.stopFlowWorker();
      }
    });
  });

  describe("5. Dynamic LLM Model Selection, Multimodal Vision, Sampling & JSON Mode via #models/tools", () => {
    it("allows selecting any registered LLM model dynamically (including expression model), forwards images/temperature/topP/jsonMode to runModel, and exposes parsed json to downstream nodes", async () => {
      const capturedPayloads = [];
      const fakeGoogleClient = {
        models: {
          generateContent: async (sdkPayload) => {
            capturedPayloads.push(sdkPayload);
            return { text: '```json\n{"title":"Tunis Dawn","mood":"cinematic"}\n```' };
          },
        },
      };

      const models = {
        validateModelInputs,
        runModel: (args) => runModel({ ...args, sdkClient: fakeGoogleClient }),
      };

      const { engine, queue } = createTestFlowEngine({ models });
      await engine.startFlowWorker();
      try {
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
                systemPrompt: "Return strict JSON.",
                prompt: "Analyze {{ $trigger.subject }}",
                images: "{{ $trigger.images }}",
                temperature: 0.25,
                topP: 0.9,
                maxTokens: 200,
                jsonMode: true,
              },
            },
            {
              id: "n_format",
              type: "core.text",
              typeVersion: 1,
              params: {
                text: 'Title={{ $node["n_llm"].json.json.title }} | Mood={{ $node["n_llm"].json.json.mood }}',
              },
            },
          ],
          connections: {
            n_llm: { main: [[{ node: "n_format", type: "main", index: 0 }]] },
          },
        };

        const run1 = await engine.startRun({
          userId: "user-llm-select",
          flow,
          input: {
            model: "gemini_3_flash",
            subject: "harbor sunrise",
            images: ["https://cdn.example.com/harbor.png"],
          },
        });
        await queue.drain();

        const view1 = await engine.getStatus({ userId: "user-llm-select", runId: run1.runId });
        assert.equal(view1.status, "completed");
        assert.deepEqual(view1.finalOutput, {
          n_format: { text: "Title=Tunis Dawn | Mood=cinematic" },
        });
        assert.equal(capturedPayloads.length, 1);
        assert.equal(capturedPayloads[0].model, "gemini-3.6-flash");
        assert.equal(capturedPayloads[0].config?.systemInstruction, "Return strict JSON.");
        assert.equal(capturedPayloads[0].config?.temperature, 0.25);
        assert.equal(capturedPayloads[0].config?.topP, 0.9);
        assert.equal(capturedPayloads[0].config?.maxOutputTokens, 200);
        assert.deepEqual(capturedPayloads[0].images, ["https://cdn.example.com/harbor.png"]);

        // Switch to another registered LLM model (gemini_2_0_flash) via $trigger
        const run2 = await engine.startRun({
          userId: "user-llm-select",
          flow,
          input: {
            model: "gemini_2_0_flash",
            subject: "desert dusk",
            images: ["https://cdn.example.com/desert.png"],
          },
        });
        await queue.drain();

        const view2 = await engine.getStatus({ userId: "user-llm-select", runId: run2.runId });
        assert.equal(view2.status, "completed");
        assert.equal(capturedPayloads.length, 2);
        assert.equal(capturedPayloads[1].model, "gemini-2.0-flash");
      } finally {
        await engine.stopFlowWorker();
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
      await engine.startFlowWorker();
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

          const { runId } = await engine.startRun({ userId: "user-domain-check", flow });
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
        await engine.stopFlowWorker();
      }
    });

    it("rejects invalid temperature, topP, images, and jsonMode params with permanent FLOW_NODE_PARAMS_INVALID", async () => {
      const invalidCases = [
        { name: "temperature < 0", params: { prompt: "hi", temperature: -0.1 } },
        { name: "temperature > 2", params: { prompt: "hi", temperature: 2.1 } },
        { name: "topP < 0", params: { prompt: "hi", topP: -0.1 } },
        { name: "topP > 1", params: { prompt: "hi", topP: 1.5 } },
        { name: "images contains blank string", params: { prompt: "hi", images: ["   "] } },
        { name: "images > 16", params: { prompt: "hi", images: Array.from({ length: 17 }, (_, i) => `https://cdn.example.com/${i}.png`) } },
        { name: "jsonMode non-boolean", params: { prompt: "hi", jsonMode: "true" } },
      ];

      for (const tc of invalidCases) {
        let calls = 0;
        const { engine, queue } = createTestFlowEngine({
          models: {
            async runModel() {
              calls += 1;
              return { content: "nope" };
            },
          },
        });
        await engine.startFlowWorker();
        try {
          const flow = {
            schemaVersion: 1,
            settings: { timeoutSeconds: 60 },
            nodes: [{ id: "n_llm", type: "ai.llm", typeVersion: 1, params: tc.params }],
            connections: {},
          };
          const { runId } = await engine.startRun({ userId: "user-bad-llm-opts", flow });
          await queue.drain();

          assert.equal(calls, 0, `runModel must not run for ${tc.name}`);
          const view = await engine.getStatus({ userId: "user-bad-llm-opts", runId });
          assert.equal(view.status, "failed");
          assert.equal(view.errorSummary.code, "FLOW_NODE_PARAMS_INVALID", `Wrong code for ${tc.name}`);
          assert.equal(view.errorSummary.kind, "permanent");
        } finally {
          await engine.stopFlowWorker();
        }
      }
    });
  });
});
