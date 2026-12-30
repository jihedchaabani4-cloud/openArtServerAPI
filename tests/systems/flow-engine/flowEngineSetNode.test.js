/**
 * Public-seam tests for `core.set@1` (n8n v3.5-style Edit Fields / Set Public Base Node).
 *
 * Strictly obeys ADR-0020 / Rule R20:
 *   - Imports ONLY `#flow-engine/tools`, `node:*`, and `tests/helpers/*`.
 *   - Zero `internal/**`, zero `src/container.js`, zero `fs` reads.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createTestFlowEngine } from "../../helpers/flowEngineFakes.js";

describe("System 7: Flow Engine — core.set@1 Edit Fields (Set) Base Node", () => {
  describe("1. Catalog contract", () => {
    it("exposes core.set@1 publicly as a base node with n8n Edit Fields (Set) properties", async () => {
      const { engine } = createTestFlowEngine();
      const nodes = await engine.listNodeTypes();
      const setNode = nodes.find((n) => n.name === "core.set");

      assert.ok(setNode, "core.set must be registered in public node catalog");
      assert.equal(setNode.version, 1);
      assert.equal(setNode.visibility, "public");
      assert.equal(setNode.layer, "base");
      assert.equal(setNode.category, "core");
      assert.deepEqual(
        setNode.properties.map((p) => p.key),
        [
          "mode",
          "assignments",
          "jsonOutput",
          "includeOtherFields",
          "include",
          "includeFields",
          "excludeFields",
          "options",
        ]
      );
    });
  });

  describe("2. Manual mode, dotNotation, type conversion, and ignoreConversionErrors", () => {
    it("builds nested objects via dotNotation, coerces explicit types, and drops unmapped input fields by default", async () => {
      const { engine } = createTestFlowEngine();
      const flow = {
        schemaVersion: 1,
        nodes: [
          {
            id: "n_set",
            type: "core.set",
            typeVersion: 1,
            params: {
              mode: "manual",
              assignments: [
                { name: "style", value: "domain_expansion" },
                { name: "prompt", value: "Anime battle: {{ $trigger.subject }}" },
                { name: "config.aspect_ratio", value: "9:16" },
                { name: "config.duration", value: "{{ $trigger.duration }}", type: "number" },
                { name: "config.hd", value: "{{ $trigger.hd }}", type: "boolean" },
                { name: "meta", value: '{"fps":24}', type: "object" },
                { name: "tags", value: '["anime","vfx"]', type: "array" },
                { name: "codeStr", value: 42, type: "string" },
              ],
            },
          },
        ],
        connections: {},
      };

      const res = await engine.runFlow({
        flow,
        input: {
          subject: "warrior in rain",
          duration: "5",
          hd: "true",
          secretInternalField: "should-be-dropped",
        },
      });

      assert.equal(res.status, "completed");
      assert.deepEqual(res.finalOutput.n_set, {
        style: "domain_expansion",
        prompt: "Anime battle: warrior in rain",
        config: { aspect_ratio: "9:16", duration: 5, hd: true },
        meta: { fps: 24 },
        tags: ["anime", "vfx"],
        codeStr: "42",
      });
      assert.equal("secretInternalField" in res.finalOutput.n_set, false);
    });

    it("supports options.dotNotation: false for literal dotted keys", async () => {
      const { engine } = createTestFlowEngine();
      const res = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_set",
              type: "core.set",
              typeVersion: 1,
              params: {
                mode: "manual",
                options: { dotNotation: false },
                assignments: [{ name: "a.b.c", value: "literal" }],
              },
            },
          ],
          connections: {},
        },
        input: {},
      });

      assert.equal(res.status, "completed");
      assert.deepEqual(res.finalOutput.n_set, { "a.b.c": "literal" });
    });

    it("fails on type conversion mismatch by default and preserves raw value when ignoreConversionErrors is true", async () => {
      const { engine } = createTestFlowEngine();
      const makeFlow = (ignoreConversionErrors) => ({
        schemaVersion: 1,
        nodes: [
          {
            id: "n_set",
            type: "core.set",
            typeVersion: 1,
            params: {
              mode: "manual",
              options: { ignoreConversionErrors },
              assignments: [{ name: "count", value: "not-a-number", type: "number" }],
            },
          },
        ],
        connections: {},
      });

      const failed = await engine.runFlow({ flow: makeFlow(false), input: {} });
      assert.equal(failed.status, "failed");
      assert.equal(failed.errorSummary.code, "FLOW_SET_TYPE_CONVERSION_FAILED");

      const ignored = await engine.runFlow({ flow: makeFlow(true), input: {} });
      assert.equal(ignored.status, "completed");
      assert.deepEqual(ignored.finalOutput.n_set, { count: "not-a-number" });
    });
  });

  describe("3. Raw JSON mode and includeOtherFields (all / selected / except)", () => {
    it("supports mode: 'raw' with nested expressions and merges cleanly with includeOtherFields modes", async () => {
      const { engine } = createTestFlowEngine();

      // Upstream node creates a multi-field object, then downstream core.set shapes it
      const makePipeline = (setParams) => ({
        schemaVersion: 1,
        nodes: [
          {
            id: "n_upstream",
            type: "core.set",
            typeVersion: 1,
            params: {
              mode: "raw",
              jsonOutput: {
                id: "job-1",
                plan: "{{ $trigger.plan }}",
                internalToken: "secret-123",
                region: "EU",
              },
            },
          },
          {
            id: "n_out",
            type: "core.set",
            typeVersion: 1,
            params: setParams,
          },
        ],
        connections: {
          n_upstream: { main: [[{ node: "n_out", type: "main", index: 0 }]] },
        },
      });

      // include: "all" keeps all upstream fields and overlays raw jsonOutput
      const allRes = await engine.runFlow({
        flow: makePipeline({
          mode: "raw",
          includeOtherFields: true,
          include: "all",
          jsonOutput: { status: "ready", label: "plan:{{ $json.plan }}" },
        }),
        input: { plan: "pro" },
      });
      assert.equal(allRes.status, "completed");
      assert.deepEqual(allRes.finalOutput.n_out, {
        id: "job-1",
        plan: "pro",
        internalToken: "secret-123",
        region: "EU",
        status: "ready",
        label: "plan:pro",
      });

      // include: "selected" keeps only listed upstream keys
      const selectedRes = await engine.runFlow({
        flow: makePipeline({
          mode: "manual",
          includeOtherFields: true,
          include: "selected",
          includeFields: ["id", "region"],
          assignments: [{ name: "ready", value: true }],
        }),
        input: { plan: "pro" },
      });
      assert.equal(selectedRes.status, "completed");
      assert.deepEqual(selectedRes.finalOutput.n_out, {
        id: "job-1",
        region: "EU",
        ready: true,
      });

      // include: "except" strips sensitive upstream keys
      const exceptRes = await engine.runFlow({
        flow: makePipeline({
          mode: "manual",
          includeOtherFields: true,
          include: "except",
          excludeFields: ["internalToken"],
          assignments: [{ name: "sanitized", value: true }],
        }),
        input: { plan: "pro" },
      });
      assert.equal(exceptRes.status, "completed");
      assert.deepEqual(exceptRes.finalOutput.n_out, {
        id: "job-1",
        plan: "pro",
        region: "EU",
        sanitized: true,
      });
    });

    it("composes seamlessly with core.switch to produce clean per-branch presets", async () => {
      const { engine } = createTestFlowEngine();
      const flow = {
        schemaVersion: 1,
        nodes: [
          {
            id: "n_switch",
            type: "core.switch",
            typeVersion: 1,
            params: {
              rules: [
                { conditions: [{ leftValue: "{{ $trigger.preset }}", operator: "equals", rightValue: "jujutsu" }] },
                { conditions: [{ leftValue: "{{ $trigger.preset }}", operator: "equals", rightValue: "noir" }] },
              ],
            },
          },
          {
            id: "n_preset_jujutsu",
            type: "core.set",
            typeVersion: 1,
            params: {
              mode: "manual",
              assignments: [
                { name: "prompt", value: "Cursed energy anime VFX, {{ $trigger.subject }}" },
                { name: "config.aspect_ratio", value: "9:16" },
              ],
            },
          },
          {
            id: "n_preset_noir",
            type: "core.set",
            typeVersion: 1,
            params: {
              mode: "manual",
              assignments: [
                { name: "prompt", value: "Black and white film noir, {{ $trigger.subject }}" },
                { name: "config.aspect_ratio", value: "16:9" },
              ],
            },
          },
        ],
        connections: {
          n_switch: {
            main: [
              [{ node: "n_preset_jujutsu", type: "main", index: 0 }],
              [{ node: "n_preset_noir", type: "main", index: 0 }],
            ],
          },
        },
      };

      const res = await engine.runFlow({
        flow,
        input: { preset: "jujutsu", subject: "Tokyo street at night" },
      });
      assert.equal(res.status, "completed");
      assert.deepEqual(res.finalOutput, {
        n_preset_jujutsu: {
          prompt: "Cursed energy anime VFX, Tokyo street at night",
          config: { aspect_ratio: "9:16" },
        },
      });
      assert.equal(res.nodeSummaries.n_preset_noir.status, "skipped");
    });
  });

  describe("4. Schema validation & prototype-pollution security", () => {
    it("rejects missing mode payload, invalid dot paths, and forbidden prototype keys", async () => {
      const { engine } = createTestFlowEngine();

      // manual without assignments
      const missingAssign = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [{ id: "n_set", type: "core.set", typeVersion: 1, params: { mode: "manual" } }],
          connections: {},
        },
        input: {},
      });
      assert.equal(missingAssign.status, "failed");
      assert.equal(missingAssign.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");

      // raw without jsonOutput
      const missingRaw = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [{ id: "n_set", type: "core.set", typeVersion: 1, params: { mode: "raw" } }],
          connections: {},
        },
        input: {},
      });
      assert.equal(missingRaw.status, "failed");
      assert.equal(missingRaw.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");

      // prototype pollution attempt via dot notation
      const protoAttempt = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_set",
              type: "core.set",
              typeVersion: 1,
              params: {
                mode: "manual",
                assignments: [{ name: "safe.__proto__.polluted", value: true }],
              },
            },
          ],
          connections: {},
        },
        input: {},
      });
      assert.equal(protoAttempt.status, "failed");
      assert.equal(protoAttempt.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");
      assert.equal(({}).polluted, undefined);

      // invalid dot-notation path (empty segment)
      const badDotPath = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_set",
              type: "core.set",
              typeVersion: 1,
              params: {
                mode: "manual",
                assignments: [{ name: "a..b", value: 1 }],
              },
            },
          ],
          connections: {},
        },
        input: {},
      });
      assert.equal(badDotPath.status, "failed");
      assert.equal(badDotPath.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");

      // prototype pollution attempt inside stringified JSON object coercion (arriving via $trigger)
      const protoJsonStr = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_set",
              type: "core.set",
              typeVersion: 1,
              params: {
                mode: "manual",
                assignments: [{ name: "data", value: "{{ $trigger.rawJson }}", type: "object" }],
              },
            },
          ],
          connections: {},
        },
        input: { rawJson: '{"__proto__":{"pwn":1}}' },
      });
      assert.equal(protoJsonStr.status, "failed");
      assert.equal(protoJsonStr.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");
    });
  });
});
