/**
 * Public-seam tests for `core.stop_and_error@1` (n8n-style Stop and Error Public Base Node).
 *
 * Strictly obeys ADR-0020 / Rule R20:
 *   - Imports ONLY `#flow-engine/tools`, `node:*`, and `tests/helpers/*`.
 *   - Zero `internal/**`, zero `src/container.js`, zero `fs` reads.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { FlowValidationError } from "#flow-engine/tools";
import { createTestFlowEngine } from "../../helpers/flowEngineFakes.js";

describe("System 7: Flow Engine — core.stop_and_error@1 Stop and Error Base Node", () => {
  describe("1. Catalog contract", () => {
    it("exposes core.stop_and_error@1 publicly as a terminal base node with n8n Stop and Error metadata", async () => {
      const { engine } = createTestFlowEngine();
      const nodes = await engine.listNodeTypes();
      const stopNode = nodes.find((n) => n.name === "core.stop_and_error");

      assert.ok(stopNode, "core.stop_and_error must be registered in public node catalog");
      assert.equal(stopNode.version, 1);
      assert.equal(stopNode.visibility, "public");
      assert.equal(stopNode.layer, "base");
      assert.equal(stopNode.displayName, "Stop and Error");
      assert.equal(stopNode.category, "core");
      assert.deepEqual(stopNode.capabilities, ["core.stop_and_error"]);
      assert.equal(stopNode.defaultTimeoutMs, 5_000);
      assert.deepEqual(stopNode.inputs, [
        { key: "main", type: "main", displayName: "Input", required: false },
      ]);
      assert.deepEqual(stopNode.outputs, []);
      assert.deepEqual(
        stopNode.properties.map((p) => p.key),
        ["errorType", "errorMessage", "errorObject"]
      );
      assert.equal(stopNode.properties[0].type, "options");
      assert.equal(stopNode.properties[0].default, "errorMessage");
      assert.deepEqual(
        stopNode.properties[0].options.map((o) => o.value),
        ["errorMessage", "errorObject"]
      );
      assert.equal(stopNode.properties[1].type, "string");
      assert.equal(stopNode.properties[1].supportsExpressions, true);
      assert.equal(stopNode.properties[2].type, "json");
      assert.equal(stopNode.properties[2].supportsExpressions, true);
    });
  });

  describe("2. errorMessage mode", () => {
    it("rejects wiring outgoing edges directly out of core.stop_and_error (outputs: []) and skips subsequent nodes when triggered", async () => {
      const { engine, models } = createTestFlowEngine();

      // Static validation rejects wiring an outgoing edge directly off terminal outputs: [] node
      await assert.rejects(
        () =>
          engine.validateFlow({
            flow: {
              schemaVersion: 1,
              nodes: [
                {
                  id: "n_stop",
                  type: "core.stop_and_error",
                  typeVersion: 1,
                  params: { errorMessage: "Manual abort" },
                },
                {
                  id: "n_downstream",
                  type: "ai.llm",
                  typeVersion: 1,
                  params: { prompt: "Should never run" },
                },
              ],
              connections: {
                n_stop: { main: [[{ node: "n_downstream", type: "main", index: 0 }]] },
              },
            },
          }),
        (err) => err instanceof FlowValidationError && err.code === "FLOW_INVALID_OUTPUT_PORT"
      );

      // Subsequent node in topological order is skipped when n_stop fires
      const flow = {
        schemaVersion: 1,
        nodes: [
          {
            id: "n_stop",
            type: "core.stop_and_error",
            typeVersion: 1,
            params: {
              errorMessage: "   Manual abort requested   ",
            },
          },
          {
            id: "n_downstream",
            type: "ai.llm",
            typeVersion: 1,
            params: {
              prompt: "Should never run",
            },
          },
        ],
        connections: {},
      };

      const res = await engine.runFlow({ flow, input: {} });

      assert.equal(res.status, "failed");
      assert.equal(res.finalOutput, null);
      assert.deepEqual(res.errorSummary, {
        code: "FLOW_STOPPED_WITH_ERROR",
        kind: "permanent",
        message: "Manual abort requested",
        nodeId: "n_stop",
      });
      assert.equal(res.nodeSummaries.n_stop.status, "failed");
      assert.equal(res.nodeSummaries.n_downstream.status, "skipped");
      assert.equal(models.calls.length, 0);
    });

    it("resolves {{ $trigger.* }} and {{ $json.* }} expressions in errorMessage", async () => {
      const { engine } = createTestFlowEngine();
      const flow = {
        schemaVersion: 1,
        nodes: [
          {
            id: "n_prep",
            type: "core.set",
            typeVersion: 1,
            params: {
              mode: "manual",
              assignments: [{ name: "reason", value: "missing_subject" }],
            },
          },
          {
            id: "n_stop",
            type: "core.stop_and_error",
            typeVersion: 1,
            params: {
              errorType: "errorMessage",
              errorMessage: "Blocked job {{ $trigger.jobId }}: {{ $json.reason }}",
            },
          },
          {
            id: "n_after",
            type: "core.text",
            typeVersion: 1,
            params: { text: "never reached" },
          },
        ],
        connections: {
          n_prep: {
            main: [
              [
                { node: "n_stop", type: "main", index: 0 },
                { node: "n_after", type: "main", index: 0 },
              ],
            ],
          },
        },
      };

      const res = await engine.runFlow({
        flow,
        input: { jobId: "job-42" },
      });

      assert.equal(res.status, "failed");
      assert.equal(res.finalOutput, null);
      assert.deepEqual(res.errorSummary, {
        code: "FLOW_STOPPED_WITH_ERROR",
        kind: "permanent",
        message: "Blocked job job-42: missing_subject",
        nodeId: "n_stop",
      });
      assert.equal(res.nodeSummaries.n_prep.status, "completed");
      assert.equal(res.nodeSummaries.n_stop.status, "failed");
      assert.equal(res.nodeSummaries.n_after.status, "skipped");
    });
  });

  describe("3. errorObject mode — plain objects, JSON strings, precedence, and truncation", () => {
    it("enforces exact n8n StopAndError precedence: message -> description -> error -> JSON.stringify fallback", async () => {
      const { engine } = createTestFlowEngine();

      const runWithObj = (errorObject, input = {}) =>
        engine.runFlow({
          flow: {
            schemaVersion: 1,
            nodes: [
              {
                id: "n_stop",
                type: "core.stop_and_error",
                typeVersion: 1,
                params: {
                  errorType: "errorObject",
                  errorObject,
                },
              },
            ],
            connections: {},
          },
          input,
        });

      // 1. message wins over description and error (and trims whitespace + resolves expressions)
      const resMsg = await runWithObj(
        {
          message: "  Primary: {{ $trigger.detail }}  ",
          description: "Secondary description",
          error: "Tertiary error",
        },
        { detail: "invalid ratio" }
      );
      assert.equal(resMsg.status, "failed");
      assert.equal(resMsg.errorSummary.code, "FLOW_STOPPED_WITH_ERROR");
      assert.equal(resMsg.errorSummary.kind, "permanent");
      assert.equal(resMsg.errorSummary.message, "Primary: invalid ratio");

      // 2. blank message falls through to description
      const resDesc = await runWithObj({
        message: "   ",
        description: "  Fallback description  ",
        error: "Tertiary error",
      });
      assert.equal(resDesc.status, "failed");
      assert.equal(resDesc.errorSummary.code, "FLOW_STOPPED_WITH_ERROR");
      assert.equal(resDesc.errorSummary.message, "Fallback description");

      // 3. non-string message & null description fall through to error
      const resErr = await runWithObj({
        message: 500,
        description: null,
        error: "  Upstream error string  ",
      });
      assert.equal(resErr.status, "failed");
      assert.equal(resErr.errorSummary.code, "FLOW_STOPPED_WITH_ERROR");
      assert.equal(resErr.errorSummary.message, "Upstream error string");

      // 4. missing/blank/non-string message, description, error fall back to JSON.stringify(sanitizedObj)
      const resFallback = await runWithObj({
        message: "",
        description: "   ",
        error: { nested: true },
        code: "E_GUARD",
        status: 422,
      });
      assert.equal(resFallback.status, "failed");
      assert.equal(resFallback.errorSummary.code, "FLOW_STOPPED_WITH_ERROR");
      assert.equal(
        resFallback.errorSummary.message,
        JSON.stringify({
          message: "",
          description: "   ",
          error: { nested: true },
          code: "E_GUARD",
          status: 422,
        })
      );
    });

    it("accepts JSON strings passed via $trigger (avoiding }} template collisions) and flat literal JSON strings", async () => {
      const { engine } = createTestFlowEngine();

      // Nested JSON string via $trigger (contains "}}" at the end)
      const viaTrigger = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_stop",
              type: "core.stop_and_error",
              typeVersion: 1,
              params: {
                errorType: "errorObject",
                errorObject: "{{ $trigger.rawErrorJson }}",
              },
            },
          ],
          connections: {},
        },
        input: {
          rawErrorJson: '{"meta":{"step":"validate"},"description":"Invalid aspect ratio"}',
        },
      });
      assert.equal(viaTrigger.status, "failed");
      assert.deepEqual(viaTrigger.errorSummary, {
        code: "FLOW_STOPPED_WITH_ERROR",
        kind: "permanent",
        message: "Invalid aspect ratio",
        nodeId: "n_stop",
      });

      // Fallback stringify from nested JSON string via $trigger
      const viaTriggerFallback = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_stop",
              type: "core.stop_and_error",
              typeVersion: 1,
              params: {
                errorType: "errorObject",
                errorObject: "{{ $trigger.rawErrorJson }}",
              },
            },
          ],
          connections: {},
        },
        input: {
          rawErrorJson: '{"code":"E_CUSTOM","meta":{"nested":1}}',
        },
      });
      assert.equal(viaTriggerFallback.status, "failed");
      assert.equal(viaTriggerFallback.errorSummary.code, "FLOW_STOPPED_WITH_ERROR");
      assert.equal(
        viaTriggerFallback.errorSummary.message,
        '{"code":"E_CUSTOM","meta":{"nested":1}}'
      );

      // Flat JSON string literal directly in params
      const flatLiteral = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_stop",
              type: "core.stop_and_error",
              typeVersion: 1,
              params: {
                errorType: "errorObject",
                errorObject: '{"error":"Literal JSON error"}',
              },
            },
          ],
          connections: {},
        },
        input: {},
      });
      assert.equal(flatLiteral.status, "failed");
      assert.equal(flatLiteral.errorSummary.code, "FLOW_STOPPED_WITH_ERROR");
      assert.equal(flatLiteral.errorSummary.message, "Literal JSON error");
    });

    it("cleanly truncates extracted errorObject messages and stringified fallbacks to <= 2048 chars", async () => {
      const { engine } = createTestFlowEngine();

      // Long message field (3000 chars, total object bytes <= 4096)
      const longMsgRes = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_stop",
              type: "core.stop_and_error",
              typeVersion: 1,
              params: {
                errorType: "errorObject",
                errorObject: { message: "M".repeat(3000) },
              },
            },
          ],
          connections: {},
        },
        input: {},
      });
      assert.equal(longMsgRes.status, "failed");
      assert.equal(longMsgRes.errorSummary.code, "FLOW_STOPPED_WITH_ERROR");
      assert.equal(longMsgRes.errorSummary.kind, "permanent");
      assert.ok(longMsgRes.errorSummary.message.length <= 2048);
      assert.ok(longMsgRes.errorSummary.message.endsWith("..."));

      // Long fallback stringified payload (total bytes ~3020 <= 4096)
      const longFallbackRes = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_stop",
              type: "core.stop_and_error",
              typeVersion: 1,
              params: {
                errorType: "errorObject",
                errorObject: { payload: "P".repeat(3000) },
              },
            },
          ],
          connections: {},
        },
        input: {},
      });
      assert.equal(longFallbackRes.status, "failed");
      assert.equal(longFallbackRes.errorSummary.code, "FLOW_STOPPED_WITH_ERROR");
      assert.ok(longFallbackRes.errorSummary.message.length <= 2048);
      assert.ok(longFallbackRes.errorSummary.message.endsWith("..."));
    });
  });

  describe("4. Guardrail composition with core.if@1 and core.switch@1", () => {
    it("composes with core.if@1: skips stop node on inactive branch and halts on active branch", async () => {
      const { engine } = createTestFlowEngine();
      const flow = {
        schemaVersion: 1,
        nodes: [
          {
            id: "n_if",
            type: "core.if",
            typeVersion: 1,
            params: {
              conditions: [
                {
                  leftValue: "{{ $trigger.prompt }}",
                  operator: "notEmpty",
                },
              ],
            },
          },
          {
            id: "n_ok",
            type: "core.text",
            typeVersion: 1,
            params: { text: "ok: {{ $trigger.prompt }}" },
          },
          {
            id: "n_stop",
            type: "core.stop_and_error",
            typeVersion: 1,
            params: {
              errorType: "errorMessage",
              errorMessage: "Prompt cannot be empty",
            },
          },
        ],
        connections: {
          n_if: {
            main: [
              [{ node: "n_ok", type: "main", index: 0 }],
              [{ node: "n_stop", type: "main", index: 0 }],
            ],
          },
        },
      };

      // Valid path: core.stop_and_error is skipped and flow completes
      const okRes = await engine.runFlow({ flow, input: { prompt: "sunset over ocean" } });
      assert.equal(okRes.status, "completed");
      assert.deepEqual(okRes.finalOutput, { n_ok: { text: "ok: sunset over ocean" } });
      assert.equal(okRes.nodeSummaries.n_ok.status, "completed");
      assert.equal(okRes.nodeSummaries.n_stop.status, "skipped");

      // Invalid path: core.stop_and_error fires and fails flow permanently
      const failRes = await engine.runFlow({ flow, input: { prompt: "" } });
      assert.equal(failRes.status, "failed");
      assert.equal(failRes.finalOutput, null);
      assert.deepEqual(failRes.errorSummary, {
        code: "FLOW_STOPPED_WITH_ERROR",
        kind: "permanent",
        message: "Prompt cannot be empty",
        nodeId: "n_stop",
      });
      assert.equal(failRes.nodeSummaries.n_ok.status, "skipped");
      assert.equal(failRes.nodeSummaries.n_stop.status, "failed");
    });

    it("composes with core.switch@1 fallbackOutput: 'extra' to reject unsupported modes cleanly", async () => {
      const { engine } = createTestFlowEngine();
      const flow = {
        schemaVersion: 1,
        nodes: [
          {
            id: "n_switch",
            type: "core.switch",
            typeVersion: 1,
            params: {
              options: { fallbackOutput: "extra" },
              rules: [
                {
                  conditions: [
                    { leftValue: "{{ $trigger.mode }}", operator: "equals", rightValue: "fast" },
                  ],
                },
                {
                  conditions: [
                    { leftValue: "{{ $trigger.mode }}", operator: "equals", rightValue: "quality" },
                  ],
                },
              ],
            },
          },
          {
            id: "n_fast",
            type: "core.text",
            typeVersion: 1,
            params: { text: "mode=fast" },
          },
          {
            id: "n_quality",
            type: "core.text",
            typeVersion: 1,
            params: { text: "mode=quality" },
          },
          {
            id: "n_reject",
            type: "core.stop_and_error",
            typeVersion: 1,
            params: {
              errorType: "errorObject",
              errorObject: {
                code: "UNSUPPORTED_MODE",
                message: "Unsupported mode: {{ $trigger.mode }}",
              },
            },
          },
        ],
        connections: {
          n_switch: {
            main: [
              [{ node: "n_fast", type: "main", index: 0 }],
              [{ node: "n_quality", type: "main", index: 0 }],
              [{ node: "n_reject", type: "main", index: 0 }],
            ],
          },
        },
      };

      // Supported branch completes and skips stop node
      const supported = await engine.runFlow({ flow, input: { mode: "fast" } });
      assert.equal(supported.status, "completed");
      assert.deepEqual(supported.finalOutput, { n_fast: { text: "mode=fast" } });
      assert.equal(supported.nodeSummaries.n_reject.status, "skipped");

      // Unmatched mode hits fallback stop node
      const rejected = await engine.runFlow({ flow, input: { mode: "turbo_invalid" } });
      assert.equal(rejected.status, "failed");
      assert.equal(rejected.finalOutput, null);
      assert.deepEqual(rejected.errorSummary, {
        code: "FLOW_STOPPED_WITH_ERROR",
        kind: "permanent",
        message: "Unsupported mode: turbo_invalid",
        nodeId: "n_reject",
      });
      assert.equal(rejected.nodeSummaries.n_fast.status, "skipped");
      assert.equal(rejected.nodeSummaries.n_quality.status, "skipped");
      assert.equal(rejected.nodeSummaries.n_reject.status, "failed");
    });
  });

  describe("5. Validation, size/depth limits, and prototype-pollution security", () => {
    it("rejects blank/missing/oversized errorMessage, missing/invalid/array errorObject, and unknown keys", async () => {
      const { engine } = createTestFlowEngine();
      const runParams = (params, input = {}) =>
        engine.runFlow({
          flow: {
            schemaVersion: 1,
            nodes: [{ id: "n_stop", type: "core.stop_and_error", typeVersion: 1, params }],
            connections: {},
          },
          input,
        });

      const invalidCases = [
        { label: "missing errorMessage", params: {} },
        { label: "blank errorMessage", params: { errorType: "errorMessage", errorMessage: "   \t\n  " } },
        {
          label: ">2048 char errorMessage",
          params: { errorType: "errorMessage", errorMessage: "x".repeat(2049) },
        },
        { label: "missing errorObject", params: { errorType: "errorObject" } },
        {
          label: "invalid JSON string errorObject",
          params: { errorType: "errorObject", errorObject: "{not-json" },
        },
        {
          label: "array errorObject",
          params: { errorType: "errorObject", errorObject: [1, 2, 3] },
        },
        {
          label: "JSON array string errorObject",
          params: { errorType: "errorObject", errorObject: "[1, 2, 3]" },
        },
        {
          label: "JSON primitive string errorObject",
          params: { errorType: "errorObject", errorObject: '"just a string"' },
        },
        {
          label: "unknown extra param key",
          params: { errorType: "errorMessage", errorMessage: "valid", extraField: true },
        },
      ];

      for (const tc of invalidCases) {
        const res = await runParams(tc.params);
        assert.equal(res.status, "failed", `${tc.label}: expected failed run`);
        assert.equal(
          res.errorSummary.code,
          "FLOW_NODE_PARAMS_INVALID",
          `${tc.label}: expected FLOW_NODE_PARAMS_INVALID, got ${JSON.stringify(res.errorSummary)}`
        );
        assert.equal(res.errorSummary.nodeId, "n_stop");
      }
    });

    it("enforces 4096 UTF-8 byte cap and max nesting depth 20 on errorObject (object & JSON string)", async () => {
      const { engine } = createTestFlowEngine();

      // Oversized plain object (>4096 UTF-8 bytes via multi-byte chars: 2050 * 2 = 4100 bytes)
      const oversizedObj = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_stop",
              type: "core.stop_and_error",
              typeVersion: 1,
              params: {
                errorType: "errorObject",
                errorObject: { message: "é".repeat(2050) },
              },
            },
          ],
          connections: {},
        },
        input: {},
      });
      assert.equal(oversizedObj.status, "failed");
      assert.equal(oversizedObj.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");

      // Oversized JSON string (>4096 UTF-8 bytes) via $trigger
      const oversizedJsonStr = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_stop",
              type: "core.stop_and_error",
              typeVersion: 1,
              params: {
                errorType: "errorObject",
                errorObject: "{{ $trigger.raw }}",
              },
            },
          ],
          connections: {},
        },
        input: { raw: JSON.stringify({ detail: "z".repeat(4100) }) },
      });
      assert.equal(oversizedJsonStr.status, "failed");
      assert.equal(oversizedJsonStr.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");

      // Exceeding max nesting depth 20 (plain object & JSON string)
      let deepObj = { leaf: "x" };
      for (let i = 0; i < 21; i += 1) {
        deepObj = { a: deepObj };
      }

      const deepPlainRes = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_stop",
              type: "core.stop_and_error",
              typeVersion: 1,
              params: {
                errorType: "errorObject",
                errorObject: deepObj,
              },
            },
          ],
          connections: {},
        },
        input: {},
      });
      assert.equal(deepPlainRes.status, "failed");
      assert.equal(deepPlainRes.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");
      assert.match(deepPlainRes.errorSummary.message, /nesting depth/i);

      const deepStrRes = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_stop",
              type: "core.stop_and_error",
              typeVersion: 1,
              params: {
                errorType: "errorObject",
                errorObject: "{{ $trigger.raw }}",
              },
            },
          ],
          connections: {},
        },
        input: { raw: JSON.stringify(deepObj) },
      });
      assert.equal(deepStrRes.status, "failed");
      assert.equal(deepStrRes.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");
      assert.match(deepStrRes.errorSummary.message, /nesting depth/i);
    });

    it("blocks __proto__, constructor, and prototype keys at every depth in both plain objects and JSON strings without masking errors", async () => {
      const { engine } = createTestFlowEngine();

      const plainPayloads = [
        { label: "top-level __proto__", obj: JSON.parse('{"__proto__":{"polluted":true},"message":"hi"}') },
        { label: "nested __proto__", obj: { nested: JSON.parse('{"__proto__":{"polluted":true}}'), message: "hi" } },
        { label: "top-level constructor", obj: { constructor: { prototype: { polluted: true } }, message: "hi" } },
        { label: "nested prototype", obj: { nested: { prototype: { polluted: true } }, message: "hi" } },
        { label: "array-nested __proto__", obj: { items: [JSON.parse('{"__proto__":{"polluted":true}}')] } },
      ];

      for (const tc of plainPayloads) {
        const res = await engine.runFlow({
          flow: {
            schemaVersion: 1,
            nodes: [
              {
                id: "n_stop",
                type: "core.stop_and_error",
                typeVersion: 1,
                params: {
                  errorType: "errorObject",
                  errorObject: tc.obj,
                },
              },
            ],
            connections: {},
          },
          input: {},
        });
        assert.equal(res.status, "failed", `${tc.label}: expected failed`);
        assert.equal(res.errorSummary.code, "FLOW_NODE_PARAMS_INVALID", `${tc.label}: expected FLOW_NODE_PARAMS_INVALID`);
        assert.match(res.errorSummary.message, /Forbidden key/i, `${tc.label}: must report Forbidden key`);
        assert.equal(({}).polluted, undefined);
      }

      const jsonStringPayloads = [
        { label: "JSON string top-level __proto__", raw: '{"__proto__":{"polluted":true},"message":"hi"}' },
        { label: "JSON string nested __proto__", raw: '{"a":{"b":{"__proto__":{"polluted":true}}}}' },
        { label: "JSON string constructor", raw: '{"constructor":{"prototype":{"polluted":true}}}' },
        { label: "JSON string prototype", raw: '{"nested":{"prototype":{"polluted":true}}}' },
      ];

      for (const tc of jsonStringPayloads) {
        const res = await engine.runFlow({
          flow: {
            schemaVersion: 1,
            nodes: [
              {
                id: "n_stop",
                type: "core.stop_and_error",
                typeVersion: 1,
                params: {
                  errorType: "errorObject",
                  errorObject: "{{ $trigger.raw }}",
                },
              },
            ],
            connections: {},
          },
          input: { raw: tc.raw },
        });
        assert.equal(res.status, "failed", `${tc.label}: expected failed`);
        assert.equal(res.errorSummary.code, "FLOW_NODE_PARAMS_INVALID", `${tc.label}: expected FLOW_NODE_PARAMS_INVALID`);
        assert.match(
          res.errorSummary.message,
          /Forbidden key/i,
          `${tc.label}: security error must NOT be masked as invalid JSON`
        );
        assert.equal(({}).polluted, undefined);
      }
    });
  });
});
