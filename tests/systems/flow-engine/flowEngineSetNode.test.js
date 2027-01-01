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

  describe("5. Multi-item transformation, raw JSON strings, Date preservation, and top-level __proto__ security", () => {
    it("transforms every item in a multi-item input list instead of dropping items 1..N-1", async () => {
      const emitListNode = {
        description: { name: "test.emit_list", version: 1, visibility: "public", displayName: "Emit List" },
        paramsSchema: { safeParse: (v) => ({ success: true, data: v }) },
        async execute(ctx) {
          return { kind: "output", outputs: [(ctx.params.items || []).map((json) => ({ json }))] };
        },
      };
      const collectAllNode = {
        description: { name: "test.collect_all", version: 1, visibility: "public", displayName: "Collect All" },
        paramsSchema: { safeParse: (v) => ({ success: true, data: v }) },
        async execute(ctx) {
          return { kind: "output", outputs: [[{ json: { items: ctx.getInputItems().map((it) => it.json) } }]] };
        },
      };

      const { engine } = createTestFlowEngine({ extraNodes: [emitListNode, collectAllNode] });
      const res = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_src",
              type: "test.emit_list",
              typeVersion: 1,
              params: {
                items: [
                  { id: 1, name: "alpha" },
                  { id: 2, name: "beta" },
                  { id: 3, name: "gamma" },
                ],
              },
            },
            {
              id: "n_set",
              type: "core.set",
              typeVersion: 1,
              params: {
                mode: "manual",
                includeOtherFields: true,
                assignments: [{ name: "label", value: "item-{{ $json.id }}:{{ $json.name }}" }],
              },
            },
            { id: "n_collect", type: "test.collect_all", typeVersion: 1, params: {} },
          ],
          connections: {
            n_src: { main: [[{ node: "n_set", type: "main", index: 0 }]] },
            n_set: { main: [[{ node: "n_collect", type: "main", index: 0 }]] },
          },
        },
        input: {},
      });

      assert.equal(res.status, "completed");
      assert.deepEqual(res.finalOutput.n_collect.items, [
        { id: 1, name: "alpha", label: "item-1:alpha" },
        { id: 2, name: "beta", label: "item-2:beta" },
        { id: 3, name: "gamma", label: "item-3:gamma" },
      ]);
    });

    it("supports mode: 'raw' with JSON strings (n8n v3.5 parity) and preserves Date instances without turning them into {}", async () => {
      const { engine } = createTestFlowEngine();

      // Raw mode with JSON string via $trigger (avoids }} delimiter collisions)
      const rawJsonStr = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_set",
              type: "core.set",
              typeVersion: 1,
              params: {
                mode: "raw",
                jsonOutput: "{{ $trigger.payloadStr }}",
              },
            },
          ],
          connections: {},
        },
        input: { payloadStr: '{"status":"ready","nested":{"fps":24}}' },
      });
      assert.equal(rawJsonStr.status, "completed");
      assert.deepEqual(rawJsonStr.finalOutput.n_set, { status: "ready", nested: { fps: 24 } });

      // Preserves Date instances in manual mode, raw mode, and includeOtherFields
      const sampleDate = new Date("2026-06-15T12:30:00.000Z");
      const dateRes = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_set1",
              type: "core.set",
              typeVersion: 1,
              params: {
                mode: "manual",
                assignments: [{ name: "createdAt", value: "{{ $trigger.ts }}" }],
              },
            },
            {
              id: "n_set2",
              type: "core.set",
              typeVersion: 1,
              params: {
                mode: "raw",
                includeOtherFields: true,
                jsonOutput: { updatedAt: "{{ $trigger.ts }}" },
              },
            },
          ],
          connections: {
            n_set1: { main: [[{ node: "n_set2", type: "main", index: 0 }]] },
          },
        },
        input: { ts: sampleDate },
      });
      assert.equal(dateRes.status, "completed");
      assert.ok(dateRes.finalOutput.n_set2.createdAt instanceof Date);
      assert.ok(dateRes.finalOutput.n_set2.updatedAt instanceof Date);
      assert.equal(dateRes.finalOutput.n_set2.createdAt.toISOString(), sampleDate.toISOString());
      assert.equal(dateRes.finalOutput.n_set2.updatedAt.toISOString(), sampleDate.toISOString());
    });

    it("fails closed on top-level __proto__ in raw jsonOutput (object & JSON string), invalid raw JSON strings, and oversized JSON strings", async () => {
      const { engine } = createTestFlowEngine();

      // Top-level __proto__ on raw plain object (must NOT be silently stripped by Zod!)
      const topLevelProtoObj = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_set",
              type: "core.set",
              typeVersion: 1,
              params: {
                mode: "raw",
                jsonOutput: JSON.parse('{"__proto__":{"polluted":true},"ok":1}'),
              },
            },
          ],
          connections: {},
        },
        input: {},
      });
      assert.equal(topLevelProtoObj.status, "failed");
      assert.equal(topLevelProtoObj.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");
      assert.match(topLevelProtoObj.errorSummary.message, /Forbidden field key/i);
      assert.equal(({}).polluted, undefined);

      // Top-level __proto__ inside raw JSON string (error must NOT be masked as invalid JSON!)
      const topLevelProtoStr = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_set",
              type: "core.set",
              typeVersion: 1,
              params: {
                mode: "raw",
                jsonOutput: "{{ $trigger.raw }}",
              },
            },
          ],
          connections: {},
        },
        input: { raw: '{"__proto__":{"polluted":true},"ok":1}' },
      });
      assert.equal(topLevelProtoStr.status, "failed");
      assert.equal(topLevelProtoStr.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");
      assert.match(topLevelProtoStr.errorSummary.message, /Forbidden field key/i);
      assert.equal(({}).polluted, undefined);

      // Raw mode rejects JSON array strings and malformed JSON strings
      for (const badRaw of ["[1,2,3]", "{invalid"]) {
        const res = await engine.runFlow({
          flow: {
            schemaVersion: 1,
            nodes: [
              {
                id: "n_set",
                type: "core.set",
                typeVersion: 1,
                params: { mode: "raw", jsonOutput: "{{ $trigger.raw }}" },
              },
            ],
            connections: {},
          },
          input: { raw: badRaw },
        });
        assert.equal(res.status, "failed");
        assert.equal(res.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");
      }

      // Bounded 256 KB byte cap enforced BEFORE JSON.parse in both raw mode and assignment coercion (even with ignoreConversionErrors)
      const hugeJson = JSON.stringify({ data: "x".repeat(260 * 1024) });
      const hugeRawRes = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_set",
              type: "core.set",
              typeVersion: 1,
              params: { mode: "raw", jsonOutput: "{{ $trigger.huge }}" },
            },
          ],
          connections: {},
        },
        input: { huge: hugeJson },
      });
      assert.equal(hugeRawRes.status, "failed");
      assert.equal(hugeRawRes.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");

      const hugeAssignRes = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_set",
              type: "core.set",
              typeVersion: 1,
              params: {
                mode: "manual",
                options: { ignoreConversionErrors: true },
                assignments: [{ name: "obj", value: "{{ $trigger.huge }}", type: "object" }],
              },
            },
          ],
          connections: {},
        },
        input: { huge: hugeJson },
      });
      assert.equal(hugeAssignRes.status, "failed");
      assert.equal(hugeAssignRes.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");
    });

    it("rejects expanded 7-key prototype blocklist (__defineGetter__, __lookupGetter__, __defineSetter__, __lookupSetter__) in manual paths, raw JSON, and values", async () => {
      const { engine } = createTestFlowEngine();
      const getterSetterKeys = [
        "__defineGetter__",
        "__lookupGetter__",
        "__defineSetter__",
        "__lookupSetter__",
      ];

      for (const badKey of getterSetterKeys) {
        // 1. Manual dot-notation path
        const dotRes = await engine.runFlow({
          flow: {
            schemaVersion: 1,
            nodes: [
              {
                id: "n_set",
                type: "core.set",
                typeVersion: 1,
                params: {
                  mode: "manual",
                  assignments: [{ name: `safe.${badKey}`, value: 1 }],
                },
              },
            ],
            connections: {},
          },
          input: {},
        });
        assert.equal(dotRes.status, "failed", `manual dot path ${badKey} must fail`);
        assert.equal(dotRes.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");

        // 2. Manual with dotNotation disabled
        const literalRes = await engine.runFlow({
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
                  assignments: [{ name: badKey, value: 1 }],
                },
              },
            ],
            connections: {},
          },
          input: {},
        });
        assert.equal(literalRes.status, "failed", `manual literal ${badKey} must fail`);
        assert.equal(literalRes.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");

        // 3. Raw mode JSON string
        const rawRes = await engine.runFlow({
          flow: {
            schemaVersion: 1,
            nodes: [
              {
                id: "n_set",
                type: "core.set",
                typeVersion: 1,
                params: {
                  mode: "raw",
                  jsonOutput: "{{ $trigger.raw }}",
                },
              },
            ],
            connections: {},
          },
          input: { raw: JSON.stringify({ [badKey]: { bad: true } }) },
        });
        assert.equal(rawRes.status, "failed", `raw JSON ${badKey} must fail`);
        assert.equal(rawRes.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");

        // 4. Manual assignment value containing forbidden prototype key
        const valObj = {};
        Object.defineProperty(valObj, badKey, {
          value: 1,
          enumerable: true,
          writable: true,
          configurable: true,
        });
        const assignValRes = await engine.runFlow({
          flow: {
            schemaVersion: 1,
            nodes: [
              {
                id: "n_set",
                type: "core.set",
                typeVersion: 1,
                params: {
                  mode: "manual",
                  assignments: [{ name: "ok", value: valObj }],
                },
              },
            ],
            connections: {},
          },
          input: {},
        });
        assert.equal(assignValRes.status, "failed", `manual assignment value ${badKey} must fail`);
        assert.equal(assignValRes.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");

        // 5. includeOtherFields: true strips forbidden incoming top-level keys without copying them
        const incomingWithBadKey = { keep: "yes" };
        Object.defineProperty(incomingWithBadKey, badKey, {
          value: "evil",
          enumerable: true,
          writable: true,
          configurable: true,
        });
        const incOtherRes = await engine.runFlow({
          flow: {
            schemaVersion: 1,
            nodes: [
              {
                id: "n_set",
                type: "core.set",
                typeVersion: 1,
                params: {
                  mode: "manual",
                  includeOtherFields: true,
                  assignments: [{ name: "added", value: 1 }],
                },
              },
            ],
            connections: {},
          },
          input: incomingWithBadKey,
        });
        assert.equal(incOtherRes.status, "completed");
        assert.deepEqual(incOtherRes.finalOutput.n_set, { keep: "yes", added: 1 });
        assert.equal(Object.prototype.hasOwnProperty.call(incOtherRes.finalOutput.n_set, badKey), false);
      }
    });
  });
});
