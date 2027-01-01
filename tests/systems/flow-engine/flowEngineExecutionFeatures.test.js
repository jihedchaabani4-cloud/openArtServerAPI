/**
 * Public-seam tests for P0 n8n-aligned Flow Engine execution upgrades:
 *   1. Zero-eval expression language upgrades (integer array indexing, string `.length`,
 *      `$itemIndex`, `$now`, `$today`, `$input`, inline `??` coalescing, paired-item
 *      `$node["id"].json` alignment, non-plain literal param preservation).
 *   2. n8n node-level execution settings (`FlowNodeSchema.strict()`, `disabled`, `onError`,
 *      `alwaysOutputData`, `executeOnce`).
 *   3. Clean zero-item handling (no phantom `{}` on `core.if` / `core.switch`) & multi-item
 *      terminal `finalOutput`.
 *   4. Static graph connection validation (`FLOW_INVALID_OUTPUT_PORT`, `FLOW_INVALID_INPUT_PORT`,
 *      `FLOW_DUPLICATE_CONNECTION`).
 *
 * Strictly obeys ADR-0020 / Rule R20:
 *   - Imports ONLY `#flow-engine/tools`, `node:*`, and `tests/helpers/*`.
 *   - Zero `internal/**`, zero `src/container.js`, zero `fs` reads.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createFlowEngineSystem,
  FlowInfrastructureError,
  FlowValidationError,
} from "#flow-engine/tools";
import { createTestFlowEngine, createFakeClock } from "../../helpers/flowEngineFakes.js";

const emitListNode = {
  description: {
    name: "test.emit_list",
    version: 1,
    displayName: "Emit List",
  },
  paramsSchema: { safeParse: (v) => ({ success: true, data: v ?? {} }) },
  async execute(ctx) {
    return {
      kind: "output",
      outputs: [(ctx.params.items || []).map((json) => ({ json }))],
    };
  },
};

const collectAllNode = {
  executionMode: "batch",
  description: {
    name: "test.collect_all",
    version: 1,
    displayName: "Collect All",
  },
  paramsSchema: { safeParse: (v) => ({ success: true, data: v ?? {} }) },
  async execute(ctx) {
    return {
      kind: "output",
      outputs: [[{ json: { items: ctx.getInputItems().map((it) => it.json) } }]],
    };
  },
};

const emptyOutputNode = {
  description: {
    name: "test.empty_out",
    version: 1,
    displayName: "Empty Output",
  },
  paramsSchema: { safeParse: (v) => ({ success: true, data: v ?? {} }) },
  async execute() {
    return { kind: "output", outputs: [[]] };
  },
};

describe("System 7: Flow Engine — P0 n8n-Aligned Execution & Expression Upgrades", () => {
  describe("1. Zero-eval expression language upgrades", () => {
    it("supports integer bracket & dot array indexing and string .length while rejecting string brackets and invalid indices", async () => {
      const { engine } = createTestFlowEngine();

      const res = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_prep",
              type: "core.set",
              typeVersion: 1,
              params: {
                mode: "raw",
                jsonOutput: {
                  images: ["https://cdn/1.png", "https://cdn/2.png"],
                },
              },
            },
            {
              id: "n_out",
              type: "core.set",
              typeVersion: 1,
              params: {
                mode: "manual",
                assignments: [
                  { name: "firstBracket", value: "{{ $trigger.items[0] }}" },
                  { name: "nestedMatrix", value: "{{ $trigger.matrix[1][0] }}" },
                  { name: "dotIndex", value: "{{ $trigger.items.1 }}" },
                  { name: "dotObjectProp", value: "{{ $trigger.objs.0.url }}" },
                  { name: "nodeArrayIndex", value: '{{ $node["n_prep"].json.images[1] }}' },
                  { name: "titleLen", value: "{{ $trigger.title.length }}" },
                  { name: "arrLen", value: "{{ $trigger.items.length }}" },
                ],
              },
            },
          ],
          connections: {
            n_prep: { main: [[{ node: "n_out", type: "main", index: 0 }]] },
          },
        },
        input: {
          items: ["alpha", "beta"],
          matrix: [
            [10, 20],
            [30, 40],
          ],
          objs: [{ url: "https://cdn/a.png" }],
          title: "OpenArt",
        },
      });

      assert.equal(res.status, "completed");
      assert.deepEqual(res.finalOutput.n_out, {
        firstBracket: "alpha",
        nestedMatrix: 30,
        dotIndex: "beta",
        dotObjectProp: "https://cdn/a.png",
        nodeArrayIndex: "https://cdn/2.png",
        titleLen: 7,
        arrLen: 2,
      });

      // Out-of-bounds fails with EXPRESSION_VALUE_MISSING under allowMissingValues: false
      const oobRes = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            { id: "n1", type: "core.text", typeVersion: 1, params: { text: "{{ $trigger.items[5] }}" } },
          ],
          connections: {},
        },
        input: { items: ["only-one"] },
      });
      assert.equal(oobRes.status, "failed");
      assert.equal(oobRes.errorSummary.code, "EXPRESSION_VALUE_MISSING");

      // String methods must remain blocked (never exposed)
      const strMethod = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            { id: "n1", type: "core.text", typeVersion: 1, params: { text: "{{ $trigger.title.toUpperCase }}" } },
          ],
          connections: {},
        },
        input: { title: "hello" },
      });
      assert.equal(strMethod.status, "failed");
      assert.equal(strMethod.errorSummary.code, "EXPRESSION_VALUE_MISSING");

      // Invalid bracket / index syntax rejected statically
      for (const badExpr of [
        '{{ $trigger["a"] }}',
        "{{ $trigger.items[-1] }}",
        "{{ $trigger.items[1.5] }}",
        "{{ $trigger.items[foo] }}",
        "{{ $trigger.items[] }}",
        "{{ $trigger.items.0abc }}",
      ]) {
        await assert.rejects(
          () =>
            engine.validateFlow({
              flow: {
                schemaVersion: 1,
                nodes: [{ id: "n1", type: "core.text", typeVersion: 1, params: { text: badExpr } }],
                connections: {},
              },
            }),
          (err) => err instanceof FlowValidationError && err.code === "EXPRESSION_SYNTAX_ERROR",
          `Expected EXPRESSION_SYNTAX_ERROR for ${badExpr}`
        );
      }
    });

    it("supports $itemIndex, deterministic $now / $today, $input selectors, and paired-item $node['id'].json alignment", async () => {
      const fixedClock = createFakeClock(Date.parse("2026-07-15T14:32:10.000Z"));
      const { engine } = createTestFlowEngine({
        clock: fixedClock,
        extraNodes: [emitListNode, collectAllNode],
      });

      const res = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_cfg",
              type: "core.set",
              typeVersion: 1,
              params: { mode: "raw", jsonOutput: { env: "prod" } },
            },
            {
              id: "n_src",
              type: "test.emit_list",
              typeVersion: 1,
              params: {
                items: [
                  { id: "a", tag: "first-tag" },
                  { id: "b", tag: "second-tag" },
                  { id: "c", tag: "third-tag" },
                ],
              },
            },
            {
              id: "n_transform",
              type: "core.set",
              typeVersion: 1,
              params: {
                mode: "manual",
                assignments: [
                  { name: "idx", value: "{{ $itemIndex }}" },
                  { name: "now", value: "{{ $now }}" },
                  { name: "today", value: "{{ $today }}" },
                  { name: "currentId", value: "{{ $input.item.json.id }}" },
                  { name: "firstId", value: "{{ $input.first.json.id }}" },
                  { name: "lastId", value: "{{ $input.last.json.id }}" },
                  { name: "secondId", value: "{{ $input.all[1].json.id }}" },
                  { name: "total", value: "{{ $input.length }}" },
                  // Paired-item alignment with multi-item n_src AND fallback to single-item n_cfg!
                  { name: "pairedTag", value: '{{ $node["n_src"].json.tag }}' },
                  { name: "sharedEnv", value: '{{ $node["n_cfg"].json.env }}' },
                ],
              },
            },
          ],
          connections: {
            n_cfg: { main: [[{ node: "n_src", type: "main", index: 0 }]] },
            n_src: { main: [[{ node: "n_transform", type: "main", index: 0 }]] },
          },
        },
        input: {},
      });

      assert.equal(res.status, "completed");
      // Terminal multi-item output returns full array (Upgrade 3!)
      assert.ok(Array.isArray(res.finalOutput.n_transform));
      assert.equal(res.finalOutput.n_transform.length, 3);
      assert.deepEqual(res.finalOutput.n_transform, [
        {
          idx: 0,
          now: "2026-07-15T14:32:10.000Z",
          today: "2026-07-15T00:00:00.000Z",
          currentId: "a",
          firstId: "a",
          lastId: "c",
          secondId: "b",
          total: 3,
          pairedTag: "first-tag",
          sharedEnv: "prod",
        },
        {
          idx: 1,
          now: "2026-07-15T14:32:10.000Z",
          today: "2026-07-15T00:00:00.000Z",
          currentId: "b",
          firstId: "a",
          lastId: "c",
          secondId: "b",
          total: 3,
          pairedTag: "second-tag",
          sharedEnv: "prod",
        },
        {
          idx: 2,
          now: "2026-07-15T14:32:10.000Z",
          today: "2026-07-15T00:00:00.000Z",
          currentId: "c",
          firstId: "a",
          lastId: "c",
          secondId: "b",
          total: 3,
          pairedTag: "third-tag",
          sharedEnv: "prod",
        },
      ]);

      // Bare $input.*.json expressions resolve full item objects, fail on out-of-bounds root, and support ?? fallback
      const bareInputRes = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            { id: "src", type: "test.emit_list", typeVersion: 1, params: { items: [{ id: "a" }, { id: "b" }] } },
            {
              id: "bare",
              type: "core.set",
              typeVersion: 1,
              params: {
                mode: "manual",
                assignments: [
                  { name: "item", value: "{{ $input.item.json }}" },
                  { name: "first", value: "{{ $input.first.json }}" },
                  { name: "last", value: "{{ $input.last.json }}" },
                  { name: "idx1", value: "{{ $input.all[1].json }}" },
                  { name: "oobFallback", value: "{{ $input.all[99].json ?? $input.first.json }}" },
                ],
              },
            },
          ],
          connections: { src: { main: [[{ node: "bare", type: "main", index: 0 }]] } },
        },
        input: {},
      });
      assert.equal(bareInputRes.status, "completed");
      assert.deepEqual(bareInputRes.finalOutput.bare[0], {
        item: { id: "a" },
        first: { id: "a" },
        last: { id: "b" },
        idx1: { id: "b" },
        oobFallback: { id: "a" },
      });

      const oobMissing = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            { id: "src", type: "test.emit_list", typeVersion: 1, params: { items: [{ id: "a" }] } },
            { id: "bare", type: "core.set", typeVersion: 1, params: { mode: "raw", jsonOutput: "{{ $input.all[5].json }}" } },
          ],
          connections: { src: { main: [[{ node: "bare", type: "main", index: 0 }]] } },
        },
        input: {},
      });
      assert.equal(oobMissing.status, "failed");
      assert.equal(oobMissing.errorSummary.code, "EXPRESSION_VALUE_MISSING");

      // Reject truly invalid bare $input & function call forms
      for (const badExpr of [
        "{{ $input }}",
        "{{ $input.item }}",
        "{{ $input.first() }}",
        "{{ $input.all[0] }}",
        "{{ $itemIndex.foo }}",
        "{{ $now.foo }}",
      ]) {
        await assert.rejects(
          () =>
            engine.validateFlow({
              flow: {
                schemaVersion: 1,
                nodes: [{ id: "n1", type: "core.text", typeVersion: 1, params: { text: badExpr } }],
                connections: {},
              },
            }),
          (err) => err instanceof FlowValidationError && err.code === "EXPRESSION_SYNTAX_ERROR",
          `Expected EXPRESSION_SYNTAX_ERROR for ${badExpr}`
        );
      }
    });

    it("supports inline ?? nullish coalescing with native literals, chained fallbacks, and static node-ref checks across all operands", async () => {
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
                assignments: [
                  { name: "missingStr", value: '{{ $trigger.missing ?? "default-str" }}' },
                  { name: "singleQuote", value: "{{ $trigger.nullVal ?? 'single-str' }}" },
                  { name: "keepZero", value: "{{ $trigger.zero ?? 99 }}" },
                  { name: "keepFalse", value: "{{ $trigger.flag ?? true }}" },
                  { name: "keepEmpty", value: '{{ $trigger.empty ?? "non-empty" }}' },
                  { name: "negFloat", value: "{{ $trigger.missing ?? -3.5 }}" },
                  { name: "nullLiteral", value: "{{ $trigger.missing ?? null }}" },
                  { name: "oobFallback", value: '{{ $trigger.arr[9] ?? "oob-default" }}' },
                  { name: "chain", value: '{{ $trigger.a ?? $trigger.b ?? $trigger.c ?? "last" }}' },
                  { name: "mixed", value: 'Hello {{ $trigger.user ?? "guest" }}!' },
                ],
              },
            },
          ],
          connections: {},
        },
        input: {
          nullVal: null,
          zero: 0,
          flag: false,
          empty: "",
          arr: ["x"],
          c: "from-c",
        },
      });

      assert.equal(res.status, "completed");
      assert.deepEqual(res.finalOutput.n_set, {
        missingStr: "default-str",
        singleQuote: "single-str",
        keepZero: 0,
        keepFalse: false,
        keepEmpty: "",
        negFloat: -3.5,
        nullLiteral: null,
        oobFallback: "oob-default",
        chain: "from-c",
        mixed: "Hello guest!",
      });

      // Final missing operand still fails with EXPRESSION_VALUE_MISSING
      const allMissing = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            { id: "n1", type: "core.text", typeVersion: 1, params: { text: "{{ $trigger.a ?? $trigger.b }}" } },
          ],
          connections: {},
        },
        input: {},
      });
      assert.equal(allMissing.status, "failed");
      assert.equal(allMissing.errorSummary.code, "EXPRESSION_VALUE_MISSING");

      // Static validation catches unknown & forward $node references inside fallback branches of ??
      await assert.rejects(
        () =>
          engine.validateFlow({
            flow: {
              schemaVersion: 1,
              nodes: [
                {
                  id: "n1",
                  type: "core.text",
                  typeVersion: 1,
                  params: { text: '{{ $trigger.a ?? $node["ghost"].json.x }}' },
                },
              ],
              connections: {},
            },
          }),
        (err) => err instanceof FlowValidationError && err.code === "UNKNOWN_NODE_REFERENCE"
      );

      await assert.rejects(
        () =>
          engine.validateFlow({
            flow: {
              schemaVersion: 1,
              nodes: [
                {
                  id: "n1",
                  type: "core.text",
                  typeVersion: 1,
                  params: { text: '{{ $trigger.a ?? $node["n2"].json.text }}' },
                },
                { id: "n2", type: "core.text", typeVersion: 1, params: { text: "later" } },
              ],
              connections: { n1: { main: [[{ node: "n2", type: "main", index: 0 }]] } },
            },
          }),
        (err) => err instanceof FlowValidationError && err.code === "FORWARD_REFERENCE_FORBIDDEN"
      );
    });

    it("preserves non-plain literal objects (Date) inside node.params without turning them into {}", async () => {
      const { engine } = createTestFlowEngine();
      const literalDate = new Date("2026-08-01T00:00:00.000Z");

      const res = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_set",
              type: "core.set",
              typeVersion: 1,
              params: {
                mode: "raw",
                jsonOutput: { createdAt: literalDate, label: "ok" },
              },
            },
          ],
          connections: {},
        },
        input: {},
      });

      assert.equal(res.status, "completed");
      assert.ok(res.finalOutput.n_set.createdAt instanceof Date);
      assert.equal(res.finalOutput.n_set.createdAt.toISOString(), literalDate.toISOString());
    });
  });

  describe("2. n8n node-level execution settings (strict schema, disabled, onError, alwaysOutputData, executeOnce)", () => {
    it("rejects unknown typo keys on node objects via FlowNodeSchema.strict()", async () => {
      const { engine } = createTestFlowEngine();
      await assert.rejects(
        () =>
          engine.validateFlow({
            flow: {
              schemaVersion: 1,
              nodes: [
                {
                  id: "n1",
                  type: "core.text",
                  typeVersion: 1,
                  params: { text: "hi" },
                  disabld: true,
                },
              ],
              connections: {},
            },
          }),
        (err) => err instanceof FlowValidationError && err.code === "FLOW_SCHEMA_INVALID"
      );
    });

    it("bypasses disabled nodes, records status 'skipped', and passes incoming data unchanged to downstream", async () => {
      let sideEffectRan = false;
      const failIfExecutedNode = {
        description: {
          name: "test.boom_if_run",
          version: 1,
          displayName: "Boom If Run",
          outputs: [{ key: "main", type: "main", displayName: "Out" }],
        },
        paramsSchema: { safeParse: (v) => ({ success: true, data: v ?? {} }) },
        async execute() {
          sideEffectRan = true;
          throw new Error("Disabled node must NEVER execute");
        },
      };

      const { engine } = createTestFlowEngine({ extraNodes: [failIfExecutedNode] });
      const res = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_seed",
              type: "core.set",
              typeVersion: 1,
              params: { mode: "raw", jsonOutput: { msg: "passed-through" } },
            },
            {
              id: "n_disabled",
              type: "test.boom_if_run",
              typeVersion: 1,
              disabled: true,
              onError: "continueErrorOutput",
              params: { bad: "{{ $trigger.missingDoesNotEvenResolve }}" },
            },
            {
              id: "n_after",
              type: "core.text",
              typeVersion: 1,
              params: { text: "got:{{ $json.msg }}" },
            },
            {
              id: "n_err_port",
              type: "core.text",
              typeVersion: 1,
              params: { text: "err-must-skip" },
            },
          ],
          connections: {
            n_seed: { main: [[{ node: "n_disabled", type: "main", index: 0 }]] },
            n_disabled: {
              main: [
                [{ node: "n_after", type: "main", index: 0 }],
                [{ node: "n_err_port", type: "main", index: 0 }],
              ],
            },
          },
        },
        input: {},
      });

      assert.equal(res.status, "completed");
      assert.equal(sideEffectRan, false);
      assert.equal(res.nodeSummaries.n_disabled.status, "skipped");
      assert.equal(res.nodeSummaries.n_err_port.status, "skipped");
      assert.deepEqual(res.finalOutput, { n_after: { text: "got:passed-through" } });
    });

    it("supports onError: 'continueRegularOutput' in both single-item and runPerItem modes", async () => {
      const { engine } = createTestFlowEngine({ extraNodes: [emitListNode, collectAllNode] });

      // Single-item operational error continues on port 0 with { error }
      const singleRes = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_fail",
              type: "core.text",
              typeVersion: 1,
              onError: "continueRegularOutput",
              params: { text: "{{ $trigger.missingKey }}" },
            },
            {
              id: "n_after",
              type: "core.text",
              typeVersion: 1,
              params: { text: "recovered:{{ $json.error.code }}" },
            },
          ],
          connections: {
            n_fail: { main: [[{ node: "n_after", type: "main", index: 0 }]] },
          },
        },
        input: {},
      });

      assert.equal(singleRes.status, "completed");
      assert.equal(singleRes.nodeSummaries.n_fail.status, "completed");
      assert.equal(singleRes.nodeSummaries.n_fail.error.code, "EXPRESSION_VALUE_MISSING");
      assert.deepEqual(singleRes.finalOutput, { n_after: { text: "recovered:EXPRESSION_VALUE_MISSING" } });

      // runPerItem mixed batch: item 0 succeeds, item 1 fails type conversion, item 2 succeeds
      const batchRes = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_src",
              type: "test.emit_list",
              typeVersion: 1,
              params: { items: [{ v: "10" }, { v: "bad-num" }, { v: "30" }] },
            },
            {
              id: "n_set",
              type: "core.set",
              typeVersion: 1,
              onError: "continueRegularOutput",
              params: {
                mode: "manual",
                assignments: [{ name: "num", value: "{{ $json.v }}", type: "number" }],
              },
            },
          ],
          connections: {
            n_src: { main: [[{ node: "n_set", type: "main", index: 0 }]] },
          },
        },
        input: {},
      });

      assert.equal(batchRes.status, "completed");
      assert.equal(batchRes.finalOutput.n_set.length, 3);
      assert.deepEqual(batchRes.finalOutput.n_set[0], { num: 10 });
      assert.equal(batchRes.finalOutput.n_set[1].error.code, "FLOW_SET_TYPE_CONVERSION_FAILED");
      assert.deepEqual(batchRes.finalOutput.n_set[2], { num: 30 });
    });

    it("supports onError: 'continueErrorOutput' (single-item, core.if port 2, and runPerItem split) and NEVER catches forbidden/timeout/stop errors", async () => {
      const slowNode = {
        description: {
          name: "test.slow",
          version: 1,
          displayName: "Slow Node",
          outputs: [{ key: "main", type: "main", displayName: "Out" }],
        },
        paramsSchema: { safeParse: (v) => ({ success: true, data: v ?? {} }) },
        async execute(ctx) {
          await new Promise((resolve) => {
            const t = setTimeout(resolve, ctx.params.delayMs ?? 500);
            ctx.signal.addEventListener("abort", () => {
              clearTimeout(t);
              resolve();
            });
          });
          return { kind: "output", outputs: [[{ json: { ok: true } }]] };
        },
      };

      const { engine } = createTestFlowEngine({ extraNodes: [emitListNode, collectAllNode, slowNode] });

      // 1. Single-item 1-output node: success -> port 0 active, error port 1 skipped; failure -> port 0 skipped, error port 1 active
      const makeSingleErrorPortFlow = (input) =>
        engine.runFlow({
          flow: {
            schemaVersion: 1,
            nodes: [
              {
                id: "n_op",
                type: "core.text",
                typeVersion: 1,
                onError: "continueErrorOutput",
                params: { text: "{{ $trigger.val }}" },
              },
              { id: "n_ok", type: "core.text", typeVersion: 1, params: { text: "ok:{{ $json.text }}" } },
              { id: "n_err", type: "core.text", typeVersion: 1, params: { text: "err:{{ $json.error.code }}" } },
            ],
            connections: {
              n_op: {
                main: [
                  [{ node: "n_ok", type: "main", index: 0 }],
                  [{ node: "n_err", type: "main", index: 0 }],
                ],
              },
            },
          },
          input,
        });

      const okCase = await makeSingleErrorPortFlow({ val: "hello" });
      assert.equal(okCase.status, "completed");
      assert.deepEqual(okCase.finalOutput, { n_ok: { text: "ok:hello" } });
      assert.equal(okCase.nodeSummaries.n_err.status, "skipped");

      const errCase = await makeSingleErrorPortFlow({});
      assert.equal(errCase.status, "completed");
      assert.deepEqual(errCase.finalOutput, { n_err: { text: "err:EXPRESSION_VALUE_MISSING" } });
      assert.equal(errCase.nodeSummaries.n_ok.status, "skipped");

      // 2. 2-output core.if with onError: 'continueErrorOutput' -> error routes to port 2
      const ifErrRes = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_if",
              type: "core.if",
              typeVersion: 1,
              onError: "continueErrorOutput",
              params: { conditions: [] }, // triggers FLOW_NODE_PARAMS_INVALID
            },
            { id: "n_true", type: "core.text", typeVersion: 1, params: { text: "t" } },
            { id: "n_false", type: "core.text", typeVersion: 1, params: { text: "f" } },
            { id: "n_err", type: "core.text", typeVersion: 1, params: { text: "if-err:{{ $json.error.code }}" } },
          ],
          connections: {
            n_if: {
              main: [
                [{ node: "n_true", type: "main", index: 0 }],
                [{ node: "n_false", type: "main", index: 0 }],
                [{ node: "n_err", type: "main", index: 0 }],
              ],
            },
          },
        },
        input: {},
      });
      assert.equal(ifErrRes.status, "completed");
      assert.deepEqual(ifErrRes.finalOutput, { n_err: { text: "if-err:FLOW_NODE_PARAMS_INVALID" } });
      assert.equal(ifErrRes.nodeSummaries.n_true.status, "skipped");
      assert.equal(ifErrRes.nodeSummaries.n_false.status, "skipped");

      // 3. runPerItem split: valid items -> port 0, failed item -> error port 1
      const splitErrRes = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_src",
              type: "test.emit_list",
              typeVersion: 1,
              params: { items: [{ v: "1" }, { v: "nope" }, { v: "3" }] },
            },
            {
              id: "n_set",
              type: "core.set",
              typeVersion: 1,
              onError: "continueErrorOutput",
              params: {
                mode: "manual",
                assignments: [{ name: "n", value: "{{ $json.v }}", type: "number" }],
              },
            },
            { id: "n_ok_col", type: "test.collect_all", typeVersion: 1, params: {} },
            { id: "n_err_col", type: "test.collect_all", typeVersion: 1, params: {} },
          ],
          connections: {
            n_src: { main: [[{ node: "n_set", type: "main", index: 0 }]] },
            n_set: {
              main: [
                [{ node: "n_ok_col", type: "main", index: 0 }],
                [{ node: "n_err_col", type: "main", index: 0 }],
              ],
            },
          },
        },
        input: {},
      });
      assert.equal(splitErrRes.status, "completed");
      assert.deepEqual(splitErrRes.finalOutput.n_ok_col.items, [{ n: 1 }, { n: 3 }]);
      assert.equal(splitErrRes.finalOutput.n_err_col.items.length, 1);
      assert.equal(splitErrRes.finalOutput.n_err_col.items[0].error.code, "FLOW_SET_TYPE_CONVERSION_FAILED");

      // 4. Run budget invariant: FLOW_RUN_TIMEOUT (via external AbortSignal) is NEVER swallowed by onError
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 30);
      const runTimeoutRes = await engine.runFlow({
        signal: ac.signal,
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_slow",
              type: "test.slow",
              typeVersion: 1,
              onError: "continueRegularOutput",
              params: { delayMs: 2000 },
            },
          ],
          connections: {},
        },
        input: {},
      });
      assert.equal(runTimeoutRes.status, "failed");
      assert.equal(runTimeoutRes.errorSummary.code, "FLOW_RUN_TIMEOUT");
    });

    it("supports alwaysOutputData (without overriding error port routing) and executeOnce on runPerItem nodes", async () => {
      const { engine } = createTestFlowEngine({ extraNodes: [emitListNode, emptyOutputNode] });

      // alwaysOutputData: true emits [{ json: {} }] when output port 0 is empty so downstream runs
      const alwaysRes = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            { id: "n_l", type: "test.emit_list", typeVersion: 1, params: { items: [{ id: 1 }] } },
            { id: "n_r", type: "test.emit_list", typeVersion: 1, params: { items: [{ id: 2 }] } },
            {
              id: "n_merge",
              type: "core.merge",
              typeVersion: 1,
              alwaysOutputData: true,
              params: {
                mode: "combine",
                combineBy: "combineByFields",
                joinMode: "keepMatches",
                mergeByFields: [{ field1: "id", field2: "id" }],
              },
            },
            { id: "n_after", type: "core.text", typeVersion: 1, params: { text: "continued" } },
          ],
          connections: {
            n_l: { main: [[{ node: "n_merge", type: "main", index: 0 }]] },
            n_r: { main: [[{ node: "n_merge", type: "main", index: 1 }]] },
            n_merge: { main: [[{ node: "n_after", type: "main", index: 0 }]] },
          },
        },
        input: {},
      });
      assert.equal(alwaysRes.status, "completed");
      assert.deepEqual(alwaysRes.finalOutput, { n_after: { text: "continued" } });

      // alwaysOutputData: true must NOT synthesize {} on port 0 when error routed to error port
      const alwaysWithErr = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_op",
              type: "core.text",
              typeVersion: 1,
              onError: "continueErrorOutput",
              alwaysOutputData: true,
              params: { text: "{{ $trigger.missing }}" },
            },
            { id: "n_ok", type: "core.text", typeVersion: 1, params: { text: "should-skip" } },
            { id: "n_err", type: "core.text", typeVersion: 1, params: { text: "err:{{ $json.error.code }}" } },
          ],
          connections: {
            n_op: {
              main: [
                [{ node: "n_ok", type: "main", index: 0 }],
                [{ node: "n_err", type: "main", index: 0 }],
              ],
            },
          },
        },
        input: {},
      });
      assert.equal(alwaysWithErr.status, "completed");
      assert.equal(alwaysWithErr.nodeSummaries.n_ok.status, "skipped");
      assert.deepEqual(alwaysWithErr.finalOutput, { n_err: { text: "err:EXPRESSION_VALUE_MISSING" } });

      // alwaysOutputData: true on core.if(false) must NOT inject {} into port 0 when port 1 already has output
      const ifFalseAlways = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_if",
              type: "core.if",
              typeVersion: 1,
              alwaysOutputData: true,
              params: { conditions: [{ leftValue: "{{ $trigger.ok }}", operator: "equals", rightValue: true }] },
            },
            { id: "n_true", type: "core.text", typeVersion: 1, params: { text: "branch-true" } },
            { id: "n_false", type: "core.text", typeVersion: 1, params: { text: "branch-false" } },
          ],
          connections: {
            n_if: {
              main: [
                [{ node: "n_true", type: "main", index: 0 }],
                [{ node: "n_false", type: "main", index: 0 }],
              ],
            },
          },
        },
        input: { ok: false },
      });
      assert.equal(ifFalseAlways.status, "completed");
      assert.equal(ifFalseAlways.nodeSummaries.n_true.status, "skipped");
      assert.equal(ifFalseAlways.nodeSummaries.n_false.status, "completed");
      assert.deepEqual(ifFalseAlways.finalOutput, { n_false: { text: "branch-false" } });

      // alwaysOutputData: true on a 0-producing node (or subflow root receiving 0 items) injects {} on port 0
      const ifZeroAlways = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            { id: "n_empty", type: "test.empty_out", typeVersion: 1, alwaysOutputData: true, params: {} },
            {
              id: "n_if",
              type: "core.if",
              typeVersion: 1,
              params: { conditions: [{ leftValue: 1, operator: "equals", rightValue: 1 }] },
            },
            { id: "n_true", type: "core.text", typeVersion: 1, params: { text: "always-emitted" } },
            { id: "n_false", type: "core.text", typeVersion: 1, params: { text: "branch-false" } },
          ],
          connections: {
            n_empty: { main: [[{ node: "n_if", type: "main", index: 0 }]] },
            n_if: {
              main: [
                [{ node: "n_true", type: "main", index: 0 }],
                [{ node: "n_false", type: "main", index: 0 }],
              ],
            },
          },
        },
        input: {},
      });
      assert.equal(ifZeroAlways.status, "completed");
      assert.equal(ifZeroAlways.nodeSummaries.n_true.status, "completed");
      assert.equal(ifZeroAlways.nodeSummaries.n_false.status, "skipped");
      assert.deepEqual(ifZeroAlways.finalOutput, { n_true: { text: "always-emitted" } });

      // executeOnce: true runs runPerItem core.set ONCE using item 0 only
      const onceRes = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n_src",
              type: "test.emit_list",
              typeVersion: 1,
              params: { items: [{ id: 1 }, { id: 2 }, { id: 3 }] },
            },
            {
              id: "n_set",
              type: "core.set",
              typeVersion: 1,
              executeOnce: true,
              params: {
                mode: "manual",
                assignments: [{ name: "only", value: "{{ $json.id }}" }],
              },
            },
          ],
          connections: {
            n_src: { main: [[{ node: "n_set", type: "main", index: 0 }]] },
          },
        },
        input: {},
      });
      assert.equal(onceRes.status, "completed");
      assert.deepEqual(onceRes.finalOutput.n_set, { only: 1 });
    });
  });

  describe("3. Zero-item phantom fix & multi-item terminal output", () => {
    it("emits empty branches (zero phantom {}) from core.if and core.switch when upstream emits 0 items", async () => {
      const { engine } = createTestFlowEngine({ extraNodes: [emptyOutputNode] });

      const ifZero = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            { id: "n_empty", type: "test.empty_out", typeVersion: 1, params: {} },
            {
              id: "n_if",
              type: "core.if",
              typeVersion: 1,
              params: { conditions: [{ leftValue: 1, operator: "equals", rightValue: 1 }] },
            },
            { id: "n_t", type: "core.text", typeVersion: 1, params: { text: "ran_t" } },
            { id: "n_f", type: "core.text", typeVersion: 1, params: { text: "ran_f" } },
          ],
          connections: {
            n_empty: { main: [[{ node: "n_if", type: "main", index: 0 }]] },
            n_if: {
              main: [
                [{ node: "n_t", type: "main", index: 0 }],
                [{ node: "n_f", type: "main", index: 0 }],
              ],
            },
          },
        },
        input: {},
      });
      assert.equal(ifZero.status, "completed");
      assert.deepEqual(ifZero.finalOutput, {});
      assert.equal(ifZero.nodeSummaries.n_t.status, "skipped");
      assert.equal(ifZero.nodeSummaries.n_f.status, "skipped");

      const switchZero = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            { id: "n_empty", type: "test.empty_out", typeVersion: 1, params: {} },
            {
              id: "n_sw",
              type: "core.switch",
              typeVersion: 1,
              params: {
                options: { fallbackOutput: "extra" },
                rules: [{ conditions: [{ leftValue: 1, operator: "equals", rightValue: 2 }] }],
              },
            },
            { id: "n_r0", type: "core.text", typeVersion: 1, params: { text: "r0" } },
            { id: "n_fb", type: "core.text", typeVersion: 1, params: { text: "fb" } },
          ],
          connections: {
            n_empty: { main: [[{ node: "n_sw", type: "main", index: 0 }]] },
            n_sw: {
              main: [
                [{ node: "n_r0", type: "main", index: 0 }],
                [{ node: "n_fb", type: "main", index: 0 }],
              ],
            },
          },
        },
        input: {},
      });
      assert.equal(switchZero.status, "completed");
      assert.deepEqual(switchZero.finalOutput, {});
      assert.equal(switchZero.nodeSummaries.n_r0.status, "skipped");
      assert.equal(switchZero.nodeSummaries.n_fb.status, "skipped");
    });

    it("returns a plain object for 1-item terminal output and full array for multi-item terminal output", async () => {
      const { engine } = createTestFlowEngine({ extraNodes: [emitListNode] });

      const single = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [{ id: "n1", type: "test.emit_list", typeVersion: 1, params: { items: [{ id: 1 }] } }],
          connections: {},
        },
        input: {},
      });
      assert.equal(single.status, "completed");
      assert.deepEqual(single.finalOutput, { n1: { id: 1 } });

      const multi = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "n1",
              type: "test.emit_list",
              typeVersion: 1,
              params: { items: [{ id: 1 }, { id: 2 }, { id: 3 }] },
            },
          ],
          connections: {},
        },
        input: {},
      });
      assert.equal(multi.status, "completed");
      assert.deepEqual(multi.finalOutput, { n1: [{ id: 1 }, { id: 2 }, { id: 3 }] });
    });
  });

  describe("4. Static graph connection validation", () => {
    it("enforces output port bounds, input port bounds, and duplicate connection rejection", async () => {
      const { engine } = createTestFlowEngine();

      // Output port 1 on 1-output core.text without continueErrorOutput -> FLOW_INVALID_OUTPUT_PORT
      await assert.rejects(
        () =>
          engine.validateFlow({
            flow: {
              schemaVersion: 1,
              nodes: [
                { id: "a", type: "core.text", typeVersion: 1, params: { text: "1" } },
                { id: "b", type: "core.text", typeVersion: 1, params: { text: "2" } },
              ],
              connections: {
                a: { main: [[], [{ node: "b", type: "main", index: 0 }]] },
              },
            },
          }),
        (err) => err instanceof FlowValidationError && err.code === "FLOW_INVALID_OUTPUT_PORT"
      );

      // Output port 1 on core.text WITH onError: 'continueErrorOutput' -> valid!
      const validErrPort = await engine.validateFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "a",
              type: "core.text",
              typeVersion: 1,
              onError: "continueErrorOutput",
              params: { text: "1" },
            },
            { id: "b", type: "core.text", typeVersion: 1, params: { text: "2" } },
          ],
          connections: {
            a: { main: [[], [{ node: "b", type: "main", index: 0 }]] },
          },
        },
      });
      assert.equal(validErrPort.valid, true);

      // Input port > 0 on single-input node -> FLOW_INVALID_INPUT_PORT
      await assert.rejects(
        () =>
          engine.validateFlow({
            flow: {
              schemaVersion: 1,
              nodes: [
                { id: "a", type: "core.text", typeVersion: 1, params: { text: "1" } },
                { id: "b", type: "core.text", typeVersion: 1, params: { text: "2" } },
              ],
              connections: {
                a: { main: [[{ node: "b", type: "main", index: 1 }]] },
              },
            },
          }),
        (err) => err instanceof FlowValidationError && err.code === "FLOW_INVALID_INPUT_PORT"
      );

      // Duplicate exact connection into multi-input core.merge -> FLOW_DUPLICATE_CONNECTION
      await assert.rejects(
        () =>
          engine.validateFlow({
            flow: {
              schemaVersion: 1,
              nodes: [
                { id: "a", type: "core.text", typeVersion: 1, params: { text: "1" } },
                { id: "m", type: "core.merge", typeVersion: 1, params: { mode: "append" } },
              ],
              connections: {
                a: {
                  main: [
                    [
                      { node: "m", type: "main", index: 0 },
                      { node: "m", type: "main", index: 0 },
                    ],
                  ],
                },
              },
            },
          }),
        (err) => err instanceof FlowValidationError && err.code === "FLOW_DUPLICATE_CONNECTION"
      );

      // Distinct input ports on core.merge from same source -> valid!
      const distinctPorts = await engine.validateFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            { id: "a", type: "core.text", typeVersion: 1, params: { text: "1" } },
            { id: "m", type: "core.merge", typeVersion: 1, params: { mode: "append" } },
          ],
          connections: {
            a: {
              main: [
                [
                  { node: "m", type: "main", index: 0 },
                  { node: "m", type: "main", index: 1 },
                ],
              ],
            },
          },
        },
      });
      assert.equal(distinctPorts.valid, true);
    });
  });

  describe("5. n8n Node-Level retryOnFail & Node Description Settings Metadata", () => {
    it("defaults to zero retries unless retryOnFail is enabled, exposes settings metadata in listNodeTypes(), and honors description.retry defaults with instance overrides", async () => {
      let flakyCalls = 0;
      const flakyNode = {
        description: {
          name: "test.flaky_transient",
          version: 1,
          displayName: "Flaky Transient Node",
        },
        paramsSchema: { safeParse: (v) => ({ success: true, data: v ?? {} }) },
        async execute(ctx) {
          flakyCalls += 1;
          const failCount = ctx.params.failCount ?? 2;
          if (flakyCalls <= failCount) {
            const err = new Error("Upstream 503 unavailable");
            err.code = "PROVIDER_UNAVAILABLE";
            throw err;
          }
          return { kind: "output", outputs: [[{ json: { attempts: flakyCalls } }]] };
        },
      };

      let autoRetryCalls = 0;
      const defaultRetryNode = {
        description: {
          name: "test.desc_retry",
          version: 1,
          displayName: "Node With Description Retry",
          retry: { retryOnFail: true, maxTries: 3, waitBetweenTries: 5 },
        },
        paramsSchema: { safeParse: (v) => ({ success: true, data: v ?? {} }) },
        async execute() {
          autoRetryCalls += 1;
          if (autoRetryCalls < 3) {
            const err = new Error("Rate limited");
            err.code = "RATE_LIMITED";
            throw err;
          }
          return { kind: "output", outputs: [[{ json: { ok: true, attempts: autoRetryCalls } }]] };
        },
      };

      const { engine } = createTestFlowEngine({
        extraNodes: [flakyNode, defaultRetryNode],
      });

      // 1. listNodeTypes() exposes standard n8n settings metadata with accurate per-node retry defaults
      const catalog = await engine.listNodeTypes();
      const textMeta = catalog.find((n) => n.name === "core.text");
      const textRetrySetting = textMeta.settings.find((s) => s.key === "retryOnFail");
      assert.equal(textRetrySetting.default, false, "Built-in nodes default to retryOnFail: false");
      assert.equal(textMeta.settings.find((s) => s.key === "maxTries").default, 3);
      assert.equal(textMeta.settings.find((s) => s.key === "waitBetweenTries").default, 1000);

      const descRetryMeta = catalog.find((n) => n.name === "test.desc_retry");
      assert.equal(descRetryMeta.settings.find((s) => s.key === "retryOnFail").default, true);
      assert.equal(descRetryMeta.settings.find((s) => s.key === "maxTries").default, 3);
      assert.equal(descRetryMeta.settings.find((s) => s.key === "waitBetweenTries").default, 5);

      // 2. Default behavior: NO retry -> fails immediately on attempt 1
      flakyCalls = 0;
      const noRetryRun = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [{ id: "f1", type: "test.flaky_transient", typeVersion: 1, params: { failCount: 2 } }],
          connections: {},
        },
      });
      assert.equal(noRetryRun.status, "failed");
      assert.equal(flakyCalls, 1, "Must not retry when retryOnFail is omitted");

      // 3. Explicit retryOnFail: true on Flow JSON node -> recovers on attempt 3
      flakyCalls = 0;
      const retriedRun = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "f1",
              type: "test.flaky_transient",
              typeVersion: 1,
              retryOnFail: true,
              maxTries: 3,
              waitBetweenTries: 5,
              params: { failCount: 2 },
            },
          ],
          connections: {},
        },
      });
      assert.equal(retriedRun.status, "completed");
      assert.equal(flakyCalls, 3);
      assert.deepEqual(retriedRun.finalOutput.f1, { attempts: 3 });

      // 4. Exhausted retries fall through cleanly into onError: continueErrorOutput
      flakyCalls = 0;
      const fallthroughRun = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "f1",
              type: "test.flaky_transient",
              typeVersion: 1,
              retryOnFail: true,
              maxTries: 2,
              waitBetweenTries: 5,
              onError: "continueErrorOutput",
              params: { failCount: 5 },
            },
            { id: "ok_branch", type: "core.text", typeVersion: 1, params: { text: "ok" } },
            {
              id: "err_branch",
              type: "core.set",
              typeVersion: 1,
              params: {
                mode: "manual",
                assignments: [
                  { name: "caught", value: "{{ $json.error.code }}" },
                  { name: "kind", value: "{{ $json.error.kind }}" },
                ],
              },
            },
          ],
          connections: {
            f1: {
              main: [
                [{ node: "ok_branch", type: "main", index: 0 }],
                [{ node: "err_branch", type: "main", index: 0 }],
              ],
            },
          },
        },
      });
      assert.equal(fallthroughRun.status, "completed");
      assert.equal(flakyCalls, 2);
      assert.deepEqual(fallthroughRun.finalOutput, {
        err_branch: { caught: "FLOW_EXECUTION_ERROR", kind: "transient" },
      });

      // 5. Node description.retry enables retry by default, and node.retryOnFail: false overrides it off
      autoRetryCalls = 0;
      const descDefaultRun = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [{ id: "d1", type: "test.desc_retry", typeVersion: 1, params: {} }],
          connections: {},
        },
      });
      assert.equal(descDefaultRun.status, "completed");
      assert.equal(autoRetryCalls, 3);

      autoRetryCalls = 0;
      const overrideOffRun = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [{ id: "d1", type: "test.desc_retry", typeVersion: 1, retryOnFail: false, params: {} }],
          connections: {},
        },
      });
      assert.equal(overrideOffRun.status, "failed");
      assert.equal(autoRetryCalls, 1, "Explicit retryOnFail: false must override description.retry");
    });

    it("never retries permanent/validation/stop_and_error failures, validates schema bounds, and supports per-item retry", async () => {
      let permCalls = 0;
      const permanentFailNode = {
        description: {
          name: "test.perm_fail",
          version: 1,
          displayName: "Permanent Fail",
        },
        paramsSchema: { safeParse: (v) => ({ success: true, data: v ?? {} }) },
        async execute() {
          permCalls += 1;
          throw new FlowValidationError("Bad business payload", { code: "FLOW_NODE_PARAMS_INVALID" });
        },
      };

      const itemAttempts = new Map();
      const flakyPerItemNode = {
        description: {
          name: "test.flaky_item",
          version: 1,
          displayName: "Flaky Per Item",
        },
        paramsSchema: { safeParse: (v) => ({ success: true, data: v ?? {} }) },
        async execute(ctx) {
          const key = ctx.getInputItems()[0]?.json?.id;
          const count = (itemAttempts.get(key) || 0) + 1;
          itemAttempts.set(key, count);
          if (key === "b" && count === 1) {
            const err = new Error("Transient hiccup on b");
            err.code = "ETIMEDOUT";
            throw err;
          }
          return { kind: "output", outputs: [[{ json: { id: key, tries: count } }]] };
        },
      };

      const { engine } = createTestFlowEngine({
        extraNodes: [emitListNode, permanentFailNode, flakyPerItemNode],
      });

      // Permanent error is NEVER retried even with retryOnFail: true
      const permRun = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "p1",
              type: "test.perm_fail",
              typeVersion: 1,
              retryOnFail: true,
              maxTries: 5,
              waitBetweenTries: 5,
              params: {},
            },
          ],
          connections: {},
        },
      });
      assert.equal(permRun.status, "failed");
      assert.equal(permCalls, 1, "Permanent validation errors must never be retried");

      // Invalid maxTries / waitBetweenTries bounds rejected statically at validateFlow()
      for (const badNodeProps of [
        { retryOnFail: true, maxTries: 1 },
        { retryOnFail: true, maxTries: 6 },
        { retryOnFail: true, waitBetweenTries: -1 },
        { retryOnFail: true, waitBetweenTries: 5001 },
      ]) {
        await assert.rejects(
          () =>
            engine.validateFlow({
              flow: {
                schemaVersion: 1,
                nodes: [{ id: "n1", type: "core.text", typeVersion: 1, ...badNodeProps, params: { text: "x" } }],
                connections: {},
              },
            }),
          (err) => err instanceof FlowValidationError && err.code === "FLOW_SCHEMA_INVALID"
        );
      }

      // Per-item execution retries ONLY the failing item
      const perItemRun = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "emit",
              type: "test.emit_list",
              typeVersion: 1,
              params: { items: [{ id: "a" }, { id: "b" }, { id: "c" }] },
            },
            {
              id: "proc",
              type: "test.flaky_item",
              typeVersion: 1,
              retryOnFail: true,
              maxTries: 3,
              waitBetweenTries: 5,
              params: {},
            },
          ],
          connections: {
            emit: { main: [[{ node: "proc", type: "main", index: 0 }]] },
          },
        },
      });
      assert.equal(perItemRun.status, "completed");
      assert.deepEqual(perItemRun.finalOutput.proc, [
        { id: "a", tries: 1 },
        { id: "b", tries: 2 },
        { id: "c", tries: 1 },
      ]);
    });
  });

  describe("7. True n8n pairedItem lineage & dynamic branch reconvergence (ADR-0024)", () => {
    it("traces exact ancestor items via $node['id'].json across core.filter, core.sort, core.limit (lastItems), core.remove_duplicates, and core.split_out", async () => {
      const { engine } = createTestFlowEngine({
        extraNodes: [emitListNode],
      });

      // 1. Filter drops index 0 -> Sort reverses remaining -> $node['src'].json MUST match exact ancestor (never raw index 0!)
      const filterSortRes = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "src",
              type: "test.emit_list",
              typeVersion: 1,
              params: {
                items: [
                  { id: 1, score: 10, secret: "alpha" },
                  { id: 2, score: 50, secret: "beta" },
                  { id: 3, score: 90, secret: "gamma" },
                ],
              },
            },
            {
              id: "flt",
              type: "core.filter",
              typeVersion: 1,
              params: {
                conditions: [{ leftValue: "{{ $json.score }}", operator: "gt", rightValue: 20 }],
              },
            },
            {
              id: "srt",
              type: "core.sort",
              typeVersion: 1,
              params: {
                type: "simple",
                sortFields: [{ fieldName: "score", order: "descending" }],
              },
            },
            {
              id: "strip",
              type: "core.set",
              typeVersion: 1,
              params: {
                mode: "manual",
                assignments: [{ name: "onlyId", value: "{{ $json.id }}" }],
                includeOtherFields: false,
              },
            },
            {
              id: "lookup",
              type: "core.set",
              typeVersion: 1,
              params: {
                mode: "manual",
                assignments: [
                  { name: "id", value: "{{ $json.onlyId }}" },
                  { name: "originSecret", value: '{{ $node["src"].json.secret }}' },
                ],
                includeOtherFields: false,
              },
            },
          ],
          connections: {
            src: { main: [[{ node: "flt", type: "main", index: 0 }]] },
            flt: { main: [[{ node: "srt", type: "main", index: 0 }]] },
            srt: { main: [[{ node: "strip", type: "main", index: 0 }]] },
            strip: { main: [[{ node: "lookup", type: "main", index: 0 }]] },
          },
        },
      });
      assert.equal(filterSortRes.status, "completed");
      assert.deepEqual(filterSortRes.finalOutput.lookup, [
        { id: 3, originSecret: "gamma" },
        { id: 2, originSecret: "beta" },
      ]);

      // 2. Split Out expands 2 parents into 3 child items -> $node['src'].json maps each child back to its exact parent
      const splitRes = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "src",
              type: "test.emit_list",
              typeVersion: 1,
              params: {
                items: [
                  { owner: "Ali", tags: ["t1", "t2"] },
                  { owner: "Sara", tags: ["t3"] },
                ],
              },
            },
            {
              id: "sp",
              type: "core.split_out",
              typeVersion: 1,
              params: { fieldToSplitOut: "tags", include: "noOtherFields" },
            },
            {
              id: "enrich",
              type: "core.set",
              typeVersion: 1,
              params: {
                mode: "manual",
                assignments: [
                  { name: "tag", value: "{{ $json.tags }}" },
                  { name: "owner", value: '{{ $node["src"].json.owner }}' },
                ],
                includeOtherFields: false,
              },
            },
          ],
          connections: {
            src: { main: [[{ node: "sp", type: "main", index: 0 }]] },
            sp: { main: [[{ node: "enrich", type: "main", index: 0 }]] },
          },
        },
      });
      assert.equal(splitRes.status, "completed");
      assert.deepEqual(splitRes.finalOutput.enrich, [
        { tag: "t1", owner: "Ali" },
        { tag: "t2", owner: "Ali" },
        { tag: "t3", owner: "Sara" },
      ]);

      // 3. Limit (lastItems) + Remove Duplicates preserve exact ancestor lineage
      const limitDedupRes = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "src",
              type: "test.emit_list",
              typeVersion: 1,
              params: {
                items: [
                  { key: "dup", tag: "first-dup" },
                  { key: "dup", tag: "second-dup" },
                  { key: "keep1", tag: "origin-k1" },
                  { key: "keep2", tag: "origin-k2" },
                ],
              },
            },
            {
              id: "dedup",
              type: "core.remove_duplicates",
              typeVersion: 1,
              params: { compare: "selectedFields", fieldsToCompare: ["key"] },
            },
            {
              id: "lim",
              type: "core.limit",
              typeVersion: 1,
              params: { maxItems: 2, keep: "lastItems" },
            },
            {
              id: "strip",
              type: "core.set",
              typeVersion: 1,
              params: {
                mode: "manual",
                assignments: [{ name: "k", value: "{{ $json.key }}" }],
                includeOtherFields: false,
              },
            },
            {
              id: "out",
              type: "core.set",
              typeVersion: 1,
              params: {
                mode: "manual",
                assignments: [
                  { name: "k", value: "{{ $json.k }}" },
                  { name: "originTag", value: '{{ $node["src"].json.tag }}' },
                ],
                includeOtherFields: false,
              },
            },
          ],
          connections: {
            src: { main: [[{ node: "dedup", type: "main", index: 0 }]] },
            dedup: { main: [[{ node: "lim", type: "main", index: 0 }]] },
            lim: { main: [[{ node: "strip", type: "main", index: 0 }]] },
            strip: { main: [[{ node: "out", type: "main", index: 0 }]] },
          },
        },
      });
      assert.equal(limitDedupRes.status, "completed");
      assert.deepEqual(limitDedupRes.finalOutput.out, [
        { k: "keep1", originTag: "origin-k1" },
        { k: "keep2", originTag: "origin-k2" },
      ]);
    });

    it("traces pairedItem across core.merge combineByFields back to BOTH upstream branches", async () => {
      const { engine } = createTestFlowEngine({
        extraNodes: [emitListNode],
      });

      const res = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "users",
              type: "test.emit_list",
              typeVersion: 1,
              params: {
                items: [
                  { uid: 1, name: "Nadia", secretU: "u-secret-1" },
                  { uid: 2, name: "Omar", secretU: "u-secret-2" },
                ],
              },
            },
            {
              id: "orders",
              type: "test.emit_list",
              typeVersion: 1,
              params: {
                items: [
                  { uid: 2, total: 99, secretO: "o-secret-2" },
                  { uid: 1, total: 42, secretO: "o-secret-1" },
                ],
              },
            },
            {
              id: "join",
              type: "core.merge",
              typeVersion: 1,
              params: {
                mode: "combine",
                combineBy: "combineByFields",
                mergeByFields: [{ field1: "uid", field2: "uid" }],
                joinMode: "keepMatches",
              },
            },
            {
              id: "project",
              type: "core.set",
              typeVersion: 1,
              params: {
                mode: "manual",
                assignments: [
                  { name: "name", value: "{{ $json.name }}" },
                  { name: "total", value: "{{ $json.total }}" },
                  { name: "fromUsers", value: '{{ $node["users"].json.secretU }}' },
                  { name: "fromOrders", value: '{{ $node["orders"].json.secretO }}' },
                ],
                includeOtherFields: false,
              },
            },
          ],
          connections: {
            users: { main: [[{ node: "join", type: "main", index: 0 }]] },
            orders: { main: [[{ node: "join", type: "main", index: 1 }]] },
            join: { main: [[{ node: "project", type: "main", index: 0 }]] },
          },
        },
      });

      assert.equal(res.status, "completed");
      assert.deepEqual(res.finalOutput.project, [
        { name: "Nadia", total: 42, fromUsers: "u-secret-1", fromOrders: "o-secret-1" },
        { name: "Omar", total: 99, fromUsers: "u-secret-2", fromOrders: "o-secret-2" },
      ]);
    });
  });

  describe("8. Batch 5 n8n perItem semantics, H8 timeout recovery, M4 multi-port BFS, and M5 empty-port skip", () => {
    it("runs core.text, ai.llm, and models.run per item after core.split_out on 3 items (H3)", async () => {
      const llmPrompts = [];
      const runModelPrompts = [];
      const fakeModels = {
        getModelSchema(modelId) {
          if (modelId === "mock-img") {
            return {
              id: "mock-img",
              displayName: "Mock Image",
              domain: "image",
              status: "active",
              parameters: { prompt: { type: "string", required: true } },
            };
          }
          return null;
        },
        async runModel({ modelId, prompt }) {
          if (modelId === "mock-img") {
            runModelPrompts.push(prompt);
            return { images: [`https://cdn.example.com/${encodeURIComponent(prompt)}.png`] };
          }
          llmPrompts.push(prompt);
          return { text: `llm:${prompt}` };
        },
      };

      const { engine } = createTestFlowEngine({ models: fakeModels });
      const res = await engine.runFlow({
        userId: "u-h3",
        input: {
          prompts: [{ p: "cat" }, { p: "dog" }, { p: "fox" }],
        },
        flow: {
          schemaVersion: 1,
          nodes: [
            { id: "split", type: "core.split_out", typeVersion: 1, params: { fieldToSplitOut: "prompts" } },
            { id: "txt", type: "core.text", typeVersion: 1, params: { text: "txt:{{ $json.p }}" } },
            { id: "llm", type: "ai.llm", typeVersion: 1, params: { prompt: "{{ $json.text }}" } },
            {
              id: "img",
              type: "models.run",
              typeVersion: 1,
              params: { model: "mock-img", config: { prompt: "{{ $json.text }}" } },
            },
            {
              id: "final",
              type: "core.set",
              typeVersion: 1,
              params: {
                mode: "manual",
                assignments: [
                  { name: "orig", value: '{{ $node["split"].json.p }}' },
                  { name: "url", value: "{{ $json.result }}" },
                ],
              },
            },
          ],
          connections: {
            split: { main: [[{ node: "txt", type: "main", index: 0 }]] },
            txt: { main: [[{ node: "llm", type: "main", index: 0 }]] },
            llm: { main: [[{ node: "img", type: "main", index: 0 }]] },
            img: { main: [[{ node: "final", type: "main", index: 0 }]] },
          },
        },
      });

      assert.equal(res.status, "completed");
      assert.deepEqual(llmPrompts, ["txt:cat", "txt:dog", "txt:fox"]);
      assert.deepEqual(runModelPrompts, ["llm:txt:cat", "llm:txt:dog", "llm:txt:fox"]);
      assert.deepEqual(res.finalOutput.final, [
        { orig: "cat", url: "https://cdn.example.com/llm%3Atxt%3Acat.png" },
        { orig: "dog", url: "https://cdn.example.com/llm%3Atxt%3Adog.png" },
        { orig: "fox", url: "https://cdn.example.com/llm%3Atxt%3Afox.png" },
      ]);
    });

    it("emits FLOW_NODE_TIMEOUT error items for all remaining items on perItem timeout under continueErrorOutput & continueRegularOutput (H8)", async () => {
      const slowItemNode = {
        description: {
          name: "test.slow_item",
          version: 1,
          displayName: "Slow On Item 1",
          outputs: [{ key: "main", type: "main", displayName: "Out" }],
        },
        paramsSchema: { safeParse: (v) => ({ success: true, data: v ?? {} }) },
        async execute(ctx) {
          const item = ctx.getInputItems()[0]?.json;
          if (item?.hang) {
            await new Promise((resolve, reject) => {
              const t = setTimeout(resolve, 5_000);
              t.unref?.();
              ctx.signal.addEventListener("abort", () => {
                clearTimeout(t);
                reject(ctx.signal.reason || new Error("aborted"));
              });
            });
          }
          return { outputs: [[{ json: { okId: item?.id } }]] };
        },
      };

      const { engine } = createTestFlowEngine({ extraNodes: [emitListNode, slowItemNode] });
      const items = [
        { id: "i0", hang: false },
        { id: "i1", hang: true },
        { id: "i2", hang: false },
        { id: "i3", hang: false },
      ];

      // 1. continueErrorOutput: item 0 succeeds on port 0; items 1, 2, 3 emit FLOW_NODE_TIMEOUT on port 1 with exact pairedItem
      const errPortRes = await engine.runFlow({
        userId: "u-h8",
        flow: {
          schemaVersion: 1,
          nodes: [
            { id: "src", type: "test.emit_list", typeVersion: 1, params: { items } },
            {
              id: "work",
              type: "test.slow_item",
              typeVersion: 1,
              onError: "continueErrorOutput",
              params: { timeoutMs: 35 },
            },
            {
              id: "ok_tag",
              type: "core.set",
              typeVersion: 1,
              params: {
                mode: "manual",
                assignments: [
                  { name: "okId", value: "{{ $json.okId }}" },
                  { name: "srcId", value: '{{ $node["src"].json.id }}' },
                ],
              },
            },
            {
              id: "err_tag",
              type: "core.set",
              typeVersion: 1,
              params: {
                mode: "manual",
                assignments: [
                  { name: "code", value: "{{ $json.error.code }}" },
                  { name: "srcId", value: '{{ $node["src"].json.id }}' },
                ],
              },
            },
          ],
          connections: {
            src: { main: [[{ node: "work", type: "main", index: 0 }]] },
            work: {
              main: [
                [{ node: "ok_tag", type: "main", index: 0 }],
                [{ node: "err_tag", type: "main", index: 0 }],
              ],
            },
          },
        },
      });
      assert.equal(errPortRes.status, "completed");
      assert.deepEqual(errPortRes.finalOutput.ok_tag, { okId: "i0", srcId: "i0" });
      assert.deepEqual(errPortRes.finalOutput.err_tag, [
        { code: "FLOW_NODE_TIMEOUT", srcId: "i1" },
        { code: "FLOW_NODE_TIMEOUT", srcId: "i2" },
        { code: "FLOW_NODE_TIMEOUT", srcId: "i3" },
      ]);

      // 2. continueRegularOutput: all 4 items present in port 0 (1 success + 3 timeout errors)
      const regPortRes = await engine.runFlow({
        userId: "u-h8",
        flow: {
          schemaVersion: 1,
          nodes: [
            { id: "src", type: "test.emit_list", typeVersion: 1, params: { items } },
            {
              id: "work",
              type: "test.slow_item",
              typeVersion: 1,
              onError: "continueRegularOutput",
              params: { timeoutMs: 35 },
            },
            {
              id: "tag",
              type: "core.set",
              typeVersion: 1,
              params: {
                mode: "manual",
                assignments: [
                  { name: "srcId", value: '{{ $node["src"].json.id }}' },
                  { name: "status", value: "{{ $ifEmpty($json.error.code, 'OK') }}" },
                ],
              },
            },
          ],
          connections: {
            src: { main: [[{ node: "work", type: "main", index: 0 }]] },
            work: { main: [[{ node: "tag", type: "main", index: 0 }]] },
          },
        },
      });
      assert.equal(regPortRes.status, "completed");
      assert.deepEqual(regPortRes.finalOutput.tag, [
        { srcId: "i0", status: "OK" },
        { srcId: "i1", status: "FLOW_NODE_TIMEOUT" },
        { srcId: "i2", status: "FLOW_NODE_TIMEOUT" },
        { srcId: "i3", status: "FLOW_NODE_TIMEOUT" },
      ]);
    });

    it("resolves secondary wired input-port $node pairedItem lineage via BFS and preserves ports under executeOnce: true (M4)", async () => {
      const twoPortReader = {
        executionMode: "batch",
        description: {
          name: "test.two_port_reader",
          version: 1,
          displayName: "Two Port Reader",
          inputs: [
            { key: "in0", type: "main", displayName: "In 0" },
            { key: "in1", type: "main", displayName: "In 1" },
          ],
          outputs: [{ key: "main", type: "main", displayName: "Out" }],
        },
        paramsSchema: { safeParse: (v) => ({ success: true, data: v ?? {} }) },
        async execute(ctx) {
          const ports = ctx.getInputPorts();
          return {
            outputs: [
              [
                {
                  json: {
                    resolvedFromPort1: ctx.params.fromPort1,
                    port0Count: Array.isArray(ports[0]) ? ports[0].length : -1,
                    port1Count: Array.isArray(ports[1]) ? ports[1].length : -1,
                  },
                },
              ],
            ],
          };
        },
      };

      const { engine } = createTestFlowEngine({ extraNodes: [emitListNode, twoPortReader] });

      // Port 1 carries items filtered down to item 1 ("secret-B") while branch_p1 runData[0] is "secret-A".
      // BFS across secondary input port 1 must find "secret-B" via pairedItem lineage instead of runData[0].
      const res = await engine.runFlow({
        userId: "u-m4",
        flow: {
          schemaVersion: 1,
          nodes: [
            {
              id: "branch_p0",
              type: "test.emit_list",
              typeVersion: 1,
              params: { items: [{ k: "p0-0" }, { k: "p0-1" }] },
            },
            {
              id: "branch_p1",
              type: "test.emit_list",
              typeVersion: 1,
              params: {
                items: [
                  { keep: false, secret: "secret-A" },
                  { keep: true, secret: "secret-B" },
                ],
              },
            },
            {
              id: "filt_p1",
              type: "core.filter",
              typeVersion: 1,
              params: { conditions: [{ leftValue: "{{ $json.keep }}", operator: "equals", rightValue: true }] },
            },
            {
              id: "reader",
              type: "test.two_port_reader",
              typeVersion: 1,
              executeOnce: true,
              params: { fromPort1: '{{ $node["branch_p1"].json.secret }}' },
            },
          ],
          connections: {
            branch_p0: { main: [[{ node: "reader", type: "main", index: 0 }]] },
            branch_p1: { main: [[{ node: "filt_p1", type: "main", index: 0 }]] },
            filt_p1: { main: [[{ node: "reader", type: "main", index: 1 }]] },
          },
        },
      });

      assert.equal(res.status, "completed");
      assert.deepEqual(res.finalOutput.reader, {
        resolvedFromPort1: "secret-B",
        port0Count: 1,
        port1Count: 1,
      });
    });

    it("skips downstream core.set unconditionally when a non-branch upstream emits 0 items (M5)", async () => {
      const { engine } = createTestFlowEngine({ extraNodes: [emptyOutputNode] });
      const res = await engine.runFlow({
        userId: "u-m5",
        flow: {
          schemaVersion: 1,
          nodes: [
            { id: "n_empty", type: "test.empty_out", typeVersion: 1, params: {} },
            {
              id: "n_set",
              type: "core.set",
              typeVersion: 1,
              params: {
                mode: "manual",
                assignments: [{ name: "phantom", value: "should-never-run" }],
              },
            },
          ],
          connections: {
            n_empty: { main: [[{ node: "n_set", type: "main", index: 0 }]] },
          },
        },
      });

      assert.equal(res.status, "completed");
      assert.equal(res.nodeSummaries.n_set.status, "skipped");
      assert.deepEqual(res.finalOutput, {});
    });
  });

  describe("6. Batch 5 & final review regression guards", () => {
    it("prevents onError continue* from swallowing FLOW_RUN_TIMEOUT on perItem nodes without defaultTimeoutMs", async () => {
      const clock = createFakeClock();
      const advanceNode = {
        description: { name: "test.adv_clock", version: 1, displayName: "Advance Clock" },
        paramsSchema: { safeParse: (v) => ({ success: true, data: v ?? {} }) },
        async execute() {
          clock.advanceBy(990);
          return { outputs: [[{ json: { id: 1 } }, { json: { id: 2 } }]] };
        },
      };
      const slowPerItem = {
        description: { name: "test.slow_per_item_no_default", version: 1, displayName: "Slow PerItem" },
        paramsSchema: { safeParse: (v) => ({ success: true, data: v ?? {} }) },
        async execute(ctx) {
          await new Promise((resolve) => {
            const t = setTimeout(resolve, 200);
            ctx.signal.addEventListener("abort", () => { clearTimeout(t); resolve(); }, { once: true });
          });
          return { outputs: [[{ json: { ok: true } }]] };
        },
      };

      const { engine } = createTestFlowEngine({ clock, extraNodes: [advanceNode, slowPerItem] });
      for (const onError of ["continueRegularOutput", "continueErrorOutput"]) {
        const res = await engine.runFlow({
          flow: {
            schemaVersion: 1,
            settings: { timeoutSeconds: 1 },
            nodes: [
              { id: "n_adv", type: "test.adv_clock", typeVersion: 1, params: {} },
              {
                id: "n_slow",
                type: "test.slow_per_item_no_default",
                typeVersion: 1,
                onError,
                params: { timeoutMs: 5_000 },
              },
            ],
            connections: { n_adv: { main: [[{ node: "n_slow", type: "main", index: 0 }]] } },
          },
        });
        assert.equal(res.status, "failed", `onError=${onError} must not swallow FLOW_RUN_TIMEOUT`);
        assert.equal(res.errorSummary.code, "FLOW_RUN_TIMEOUT");
      }
    });

    it("guards ctx.evaluateParam against prototype keys, invalid/out-of-bounds itemIndex, and defaults to enclosing perItem itemIndex", async () => {
      const seenDefault = [];
      const evalNode = {
        description: { name: "test.eval_param_probe", version: 1, displayName: "EvalParam Probe" },
        paramsSchema: { safeParse: (v) => ({ success: true, data: v ?? {} }) },
        async execute(ctx) {
          if (ctx.params.probeKey !== undefined) {
            ctx.evaluateParam(ctx.params.probeKey, ctx.params.probeIndex);
          } else {
            seenDefault.push(ctx.evaluateParam("label"));
          }
          return { outputs: [[{ json: { label: ctx.params.label } }]] };
        },
      };
      const { engine } = createTestFlowEngine({ extraNodes: [emitListNode, evalNode] });

      // Default itemIndex matches enclosing perItem index across items 0 and 1
      const okRes = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            { id: "src", type: "test.emit_list", typeVersion: 1, params: { items: [{ v: "a" }, { v: "b" }] } },
            { id: "p", type: "test.eval_param_probe", typeVersion: 1, params: { label: "v={{ $json.v }}" } },
          ],
          connections: { src: { main: [[{ node: "p", type: "main", index: 0 }]] } },
        },
      });
      assert.equal(okRes.status, "completed");
      assert.deepEqual(seenDefault, ["v=a", "v=b"]);

      // Rejects prototype keys and invalid/out-of-bounds itemIndex
      const badCases = [
        { probeKey: "__proto__" },
        { probeKey: "constructor" },
        { probeKey: "prototype" },
        { probeKey: "label", probeIndex: -1 },
        { probeKey: "label", probeIndex: 1.5 },
        { probeKey: "label", probeIndex: Number.NaN },
        { probeKey: "label", probeIndex: 5 },
      ];
      for (const bad of badCases) {
        const failRes = await engine.runFlow({
          flow: {
            schemaVersion: 1,
            nodes: [
              { id: "src", type: "test.emit_list", typeVersion: 1, params: { items: [{ v: "a" }] } },
              { id: "p", type: "test.eval_param_probe", typeVersion: 1, params: { label: "ok", ...bad } },
            ],
            connections: { src: { main: [[{ node: "p", type: "main", index: 0 }]] } },
          },
        });
        assert.equal(failRes.status, "failed");
        assert.equal(failRes.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");
      }
    });

    it("maps perItem local pairedItem { item: 0 } to the enclosing itemIndex lineage for itemIndex >= 1", async () => {
      const localPairedNode = {
        description: { name: "test.local_paired", version: 1, displayName: "Local Paired" },
        paramsSchema: { safeParse: (v) => ({ success: true, data: v ?? {} }) },
        async execute(ctx) {
          const item = ctx.getInputItems()[0].json;
          return { outputs: [[{ json: { seen: item.v }, pairedItem: { item: 0 } }]] };
        },
      };
      const { engine } = createTestFlowEngine({ extraNodes: [emitListNode, localPairedNode, collectAllNode] });

      const res = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            { id: "src", type: "test.emit_list", typeVersion: 1, params: { items: [{ v: "first" }, { v: "second" }] } },
            { id: "mid", type: "test.local_paired", typeVersion: 1, params: {} },
            {
              id: "tag",
              type: "core.set",
              typeVersion: 1,
              params: { mode: "manual", assignments: [{ name: "fromSrc", value: '{{ $node["src"].json.v }}' }] },
            },
            { id: "col", type: "test.collect_all", typeVersion: 1, params: {} },
          ],
          connections: {
            src: { main: [[{ node: "mid", type: "main", index: 0 }]] },
            mid: { main: [[{ node: "tag", type: "main", index: 0 }]] },
            tag: { main: [[{ node: "col", type: "main", index: 0 }]] },
          },
        },
      });
      assert.equal(res.status, "completed");
      assert.deepEqual(res.finalOutput.col.items, [{ fromSrc: "first" }, { fromSrc: "second" }]);
    });

    it("rejects non-plain/non-enumerable node definitions and invalid dynamic executionMode values with FLOW_INVALID_NODE_DEFINITION", async () => {
      class CustomNodeDef {
        constructor() {
          this.description = { name: "test.class_node", version: 1, displayName: "Class" };
          this.paramsSchema = { safeParse: (v) => ({ success: true, data: v ?? {} }) };
          this.execute = async () => ({ outputs: [[{ json: {} }]] });
        }
      }
      assert.throws(
        () => createFlowEngineSystem({ extraNodes: [new CustomNodeDef()] }),
        (err) => err instanceof FlowInfrastructureError && err.code === "FLOW_INVALID_NODE_DEFINITION"
      );

      const nonEnumDef = {
        description: { name: "test.non_enum", version: 1, displayName: "NonEnum" },
        paramsSchema: { safeParse: (v) => ({ success: true, data: v ?? {} }) },
      };
      Object.defineProperty(nonEnumDef, "execute", {
        value: async () => ({ outputs: [[{ json: {} }]] }),
        enumerable: false,
      });
      assert.throws(
        () => createFlowEngineSystem({ extraNodes: [nonEnumDef] }),
        (err) => err instanceof FlowInfrastructureError && err.code === "FLOW_INVALID_NODE_DEFINITION"
      );

      const badDynMode = {
        description: { name: "test.bad_dyn_mode", version: 1, displayName: "BadDynMode" },
        executionMode: () => "streaming",
        paramsSchema: { safeParse: (v) => ({ success: true, data: v ?? {} }) },
        async execute() { return { outputs: [[{ json: {} }]] }; },
      };
      const { engine } = createTestFlowEngine({ extraNodes: [badDynMode] });
      const res = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [{ id: "bad", type: "test.bad_dyn_mode", typeVersion: 1, onError: "continueRegularOutput", params: {} }],
          connections: {},
        },
      });
      assert.equal(res.status, "failed");
      assert.equal(res.errorSummary.code, "FLOW_INVALID_NODE_DEFINITION");
    });

    it("handles non-configurable properties (arr.length, RegExp.lastIndex, Uint8Array, frozen props) in core.remove_duplicates allFieldsExcept without throwing TypeError", async () => {
      const emitSpecialNode = {
        description: { name: "test.emit_special", version: 1, displayName: "Emit Special" },
        paramsSchema: { safeParse: (v) => ({ success: true, data: v ?? {} }) },
        async execute() {
          const frozenBox = Object.freeze({ locked: 1 });
          return {
            outputs: [[
              { json: { id: 1, arr: [1, 2], re: /abc/g, bytes: new Uint8Array([9, 8]), box: frozenBox } },
              { json: { id: 1, arr: [1, 2], re: /abc/g, bytes: new Uint8Array([9, 8]), box: frozenBox } },
            ]],
          };
        },
      };
      const { engine } = createTestFlowEngine({ extraNodes: [emitSpecialNode, collectAllNode] });

      const res = await engine.runFlow({
        flow: {
          schemaVersion: 1,
          nodes: [
            { id: "src", type: "test.emit_special", typeVersion: 1, params: {} },
            {
              id: "dedup",
              type: "core.remove_duplicates",
              typeVersion: 1,
              params: {
                compare: "allFieldsExcept",
                fieldsToExclude: ["arr.length", "re.lastIndex", "bytes.0", "box.locked"],
              },
            },
            { id: "col", type: "test.collect_all", typeVersion: 1, params: {} },
          ],
          connections: {
            src: { main: [[{ node: "dedup", type: "main", index: 0 }]] },
            dedup: { main: [[{ node: "col", type: "main", index: 0 }]] },
          },
        },
      });
      assert.equal(res.status, "completed");
      assert.equal(res.finalOutput.col.items.length, 1);
      assert.equal(res.finalOutput.col.items[0].id, 1);
    });
  });
});
