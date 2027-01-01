/**
 * System 7 (`flow-engine`) — n8n List Base Nodes Tests:
 *   - `core.sort@1` (Sort)
 *   - `core.limit@1` (Limit)
 *   - `core.remove_duplicates@1` (Remove Duplicates)
 *
 * Spec/Ticket: #72 | Strictly Rule R20 public-seam: imports ONLY `#flow-engine/tools`,
 * `node:*`, and `tests/helpers/*`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createTestFlowEngine } from "../../helpers/flowEngineFakes.js";

function makePipeline(midNodes) {
  const nodes = [
    { id: "split", type: "core.split_out", typeVersion: 1, params: { fieldToSplitOut: "items" } },
    ...midNodes,
    {
      id: "agg",
      type: "core.aggregate",
      typeVersion: 1,
      params: { aggregate: "aggregateAllItemData", destinationFieldName: "result" },
    },
  ];
  const connections = {};
  for (let i = 0; i < nodes.length - 1; i += 1) {
    connections[nodes[i].id] = { main: [[{ node: nodes[i + 1].id, type: "main", index: 0 }]] };
  }
  return { schemaVersion: 1, nodes, connections };
}

describe("System 7: Flow Engine — List Base Nodes (core.sort@1, core.limit@1, core.remove_duplicates@1)", () => {
  it("exposes exact n8n catalog metadata for core.sort@1, core.limit@1, and core.remove_duplicates@1", async () => {
    const { engine } = createTestFlowEngine();
    const types = await engine.listNodeTypes();

    const sortDef = types.find((n) => n.name === "core.sort");
    assert.ok(sortDef);
    assert.equal(sortDef.version, 1);
    assert.equal(sortDef.layer, "base");
    assert.equal(sortDef.category, "core");
    assert.deepEqual(sortDef.properties.map((p) => p.key), ["type", "sortFields", "options"]);

    const limitDef = types.find((n) => n.name === "core.limit");
    assert.ok(limitDef);
    assert.equal(limitDef.version, 1);
    assert.equal(limitDef.layer, "base");
    assert.equal(limitDef.category, "core");
    assert.deepEqual(limitDef.properties.map((p) => p.key), ["maxItems", "keep"]);

    const dedupDef = types.find((n) => n.name === "core.remove_duplicates");
    assert.ok(dedupDef);
    assert.equal(dedupDef.version, 1);
    assert.equal(dedupDef.layer, "base");
    assert.equal(dedupDef.category, "core");
    assert.deepEqual(dedupDef.properties.map((p) => p.key), [
      "compare",
      "fieldsToExclude",
      "fieldsToCompare",
      "options",
    ]);
  });

  it("core.sort@1 supports multi-field ascending/descending, dot notation, disableDotNotation, Dates, nulls, stability, random, and validation guards", async () => {
    const { engine } = createTestFlowEngine();

    // Multi-field sort (score desc, then name asc) with stable ties and null placement
    const multiRun = await engine.runFlow({
      userId: "u-sort",
      input: {
        items: [
          { id: 1, name: "C", meta: { score: 80 } },
          { id: 2, name: "A", meta: { score: null } },
          { id: 3, name: "B", meta: { score: 95 } },
          { id: 4, name: "A", meta: { score: 80 } },
          { id: 5, name: "A", meta: { score: 80 } }, // tie with id 4 -> stable order 4 before 5
        ],
      },
      flow: makePipeline([
        {
          id: "s1",
          type: "core.sort",
          typeVersion: 1,
          params: {
            type: "simple",
            sortFields: [
              { fieldName: "meta.score", order: "descending" },
              { fieldName: "name", order: "ascending" },
            ],
          },
        },
      ]),
    });
    assert.equal(multiRun.status, "completed");
    assert.deepEqual(
      multiRun.finalOutput.agg.result.map((r) => r.id),
      [2, 3, 4, 5, 1]
    );

    // Ascending puts null/missing at end and sorts Dates chronologically
    const d1 = new Date("2026-01-01T00:00:00.000Z");
    const d2 = new Date("2026-06-01T00:00:00.000Z");
    const ascRun = await engine.runFlow({
      userId: "u-sort",
      input: {
        items: [
          { id: "missing" },
          { id: "later", at: d2 },
          { id: "earlier", at: d1 },
        ],
      },
      flow: makePipeline([
        {
          id: "s_asc",
          type: "core.sort",
          typeVersion: 1,
          params: { type: "simple", sortFields: [{ fieldName: "at", order: "ascending" }] },
        },
      ]),
    });
    assert.equal(ascRun.status, "completed");
    assert.deepEqual(
      ascRun.finalOutput.agg.result.map((r) => r.id),
      ["earlier", "later", "missing"]
    );
    assert.ok(ascRun.finalOutput.agg.result[0].at instanceof Date);

    // disableDotNotation: true sorts by literal dotted key
    const literalRun = await engine.runFlow({
      userId: "u-sort",
      input: {
        items: [
          { "a.b": 30 },
          { "a.b": 10 },
          { "a.b": 20 },
        ],
      },
      flow: makePipeline([
        {
          id: "s_lit",
          type: "core.sort",
          typeVersion: 1,
          params: {
            type: "simple",
            sortFields: [{ fieldName: "a.b", order: "ascending" }],
            options: { disableDotNotation: true },
          },
        },
      ]),
    });
    assert.equal(literalRun.status, "completed");
    assert.deepEqual(
      literalRun.finalOutput.agg.result.map((r) => r["a.b"]),
      [10, 20, 30]
    );

    // Random preserves exact item multiset
    const randRun = await engine.runFlow({
      userId: "u-sort",
      input: { items: [{ n: 1 }, { n: 2 }, { n: 3 }, { n: 4 }] },
      flow: makePipeline([
        { id: "s_rand", type: "core.sort", typeVersion: 1, params: { type: "random" } },
      ]),
    });
    assert.equal(randRun.status, "completed");
    assert.deepEqual(
      randRun.finalOutput.agg.result.map((r) => r.n).sort((a, b) => a - b),
      [1, 2, 3, 4]
    );

    // Validation & prototype-key rejections
    for (const badParams of [
      { type: "simple" },
      { type: "random", sortFields: [{ fieldName: "a" }] },
      { type: "simple", sortFields: [{ fieldName: "__proto__" }] },
      { type: "simple", sortFields: [{ fieldName: "a.b.c.d.e.f.g.h.i.j.k" }] },
      { type: "code" },
      { type: "random", unknownKey: true },
    ]) {
      const badRun = await engine.runFlow({
        userId: "u-sort",
        input: { items: [{ a: 1 }] },
        flow: makePipeline([{ id: "s_bad", type: "core.sort", typeVersion: 1, params: badParams }]),
      });
      assert.equal(badRun.status, "failed");
      assert.equal(badRun.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");
    }
  });

  it("core.limit@1 supports firstItems, lastItems, expression maxItems, oversized maxItems, and bounds validation", async () => {
    const { engine } = createTestFlowEngine();

    const firstRun = await engine.runFlow({
      userId: "u-limit",
      input: { topN: 2, items: [{ n: 1 }, { n: 2 }, { n: 3 }, { n: 4 }] },
      flow: makePipeline([
        {
          id: "lim1",
          type: "core.limit",
          typeVersion: 1,
          params: { maxItems: "{{ $trigger.topN }}", keep: "firstItems" },
        },
      ]),
    });
    assert.equal(firstRun.status, "completed");
    assert.deepEqual(firstRun.finalOutput.agg.result, [{ n: 1 }, { n: 2 }]);

    const lastRun = await engine.runFlow({
      userId: "u-limit",
      input: { items: [{ n: 1 }, { n: 2 }, { n: 3 }, { n: 4 }] },
      flow: makePipeline([
        { id: "lim2", type: "core.limit", typeVersion: 1, params: { maxItems: 2, keep: "lastItems" } },
      ]),
    });
    assert.equal(lastRun.status, "completed");
    assert.deepEqual(lastRun.finalOutput.agg.result, [{ n: 3 }, { n: 4 }]);

    // maxItems > incoming length returns all items cleanly
    const allRun = await engine.runFlow({
      userId: "u-limit",
      input: { items: [{ n: 1 }, { n: 2 }] },
      flow: makePipeline([
        { id: "lim3", type: "core.limit", typeVersion: 1, params: { maxItems: 10, keep: "lastItems" } },
      ]),
    });
    assert.equal(allRun.status, "completed");
    assert.deepEqual(allRun.finalOutput.agg.result, [{ n: 1 }, { n: 2 }]);

    // Bounds & invalid params
    for (const badParams of [
      { maxItems: 0 },
      { maxItems: -2 },
      { maxItems: 10_001 },
      { maxItems: 1.5 },
      { maxItems: 1, keep: "middle" },
      { maxItems: 1, extra: true },
    ]) {
      const badRun = await engine.runFlow({
        userId: "u-limit",
        input: { items: [{ n: 1 }] },
        flow: makePipeline([{ id: "lim_bad", type: "core.limit", typeVersion: 1, params: badParams }]),
      });
      assert.equal(badRun.status, "failed");
      assert.equal(badRun.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");
    }
  });

  it("core.remove_duplicates@1 supports allFields (key-order canonical), allFieldsExcept, selectedFields, comma-string lists, removeOtherFields, disableDotNotation, and security guards", async () => {
    const { engine } = createTestFlowEngine();

    // allFields: key-order independent + Date equality
    const dt = new Date("2026-05-01T10:00:00.000Z");
    const allFieldsRun = await engine.runFlow({
      userId: "u-dedup",
      input: {
        items: [
          { a: 1, b: 2, at: new Date(dt.getTime()) },
          { b: 2, a: 1, at: new Date(dt.getTime()) }, // duplicate with reversed keys
          { a: 1, b: 3, at: new Date(dt.getTime()) },
        ],
      },
      flow: makePipeline([
        { id: "d_all", type: "core.remove_duplicates", typeVersion: 1, params: { compare: "allFields" } },
      ]),
    });
    assert.equal(allFieldsRun.status, "completed");
    assert.equal(allFieldsRun.finalOutput.agg.result.length, 2);
    assert.equal(allFieldsRun.finalOutput.agg.result[0].b, 2);
    assert.equal(allFieldsRun.finalOutput.agg.result[1].b, 3);

    // selectedFields with dot notation + comma-separated string + removeOtherFields
    const selectedRun = await engine.runFlow({
      userId: "u-dedup",
      input: {
        items: [
          { id: 1, meta: { prompt: "cat" }, score: 90 },
          { id: 2, meta: { prompt: "cat" }, score: 70 }, // dup by meta.prompt -> dropped, keeps id 1
          { id: 3, meta: { prompt: "dog" }, score: 85 },
        ],
      },
      flow: makePipeline([
        {
          id: "d_sel",
          type: "core.remove_duplicates",
          typeVersion: 1,
          params: {
            compare: "selectedFields",
            fieldsToCompare: "meta.prompt",
            options: { removeOtherFields: true },
          },
        },
      ]),
    });
    assert.equal(selectedRun.status, "completed");
    assert.deepEqual(selectedRun.finalOutput.agg.result, [
      { meta: { prompt: "cat" } },
      { meta: { prompt: "dog" } },
    ]);

    // allFieldsExcept with array + removeOtherFields
    const exceptRun = await engine.runFlow({
      userId: "u-dedup",
      input: {
        items: [
          { name: "Ali", ts: 100 },
          { name: "Ali", ts: 200 }, // same except ts -> dropped
          { name: "Sara", ts: 300 },
        ],
      },
      flow: makePipeline([
        {
          id: "d_exc",
          type: "core.remove_duplicates",
          typeVersion: 1,
          params: {
            compare: "allFieldsExcept",
            fieldsToExclude: ["ts"],
            options: { removeOtherFields: true },
          },
        },
      ]),
    });
    assert.equal(exceptRun.status, "completed");
    assert.deepEqual(exceptRun.finalOutput.agg.result, [{ name: "Ali" }, { name: "Sara" }]);

    // disableDotNotation: true compares literal dotted key
    const literalRun = await engine.runFlow({
      userId: "u-dedup",
      input: {
        items: [
          { "a.b": "same", v: 1 },
          { "a.b": "same", v: 2 },
          { "a.b": "diff", v: 3 },
        ],
      },
      flow: makePipeline([
        {
          id: "d_lit",
          type: "core.remove_duplicates",
          typeVersion: 1,
          params: {
            compare: "selectedFields",
            fieldsToCompare: ["a.b"],
            options: { disableDotNotation: true },
          },
        },
      ]),
    });
    assert.equal(literalRun.status, "completed");
    assert.deepEqual(
      literalRun.finalOutput.agg.result.map((r) => r.v),
      [1, 3]
    );

    // selectedFields supports array-indexed dot paths (e.g. "tags.0") without silently dropping distinct items
    const arrayIndexRun = await engine.runFlow({
      userId: "u-dedup",
      input: {
        items: [
          { id: 1, tags: ["alpha", "x"] },
          { id: 2, tags: ["alpha", "y"] },
          { id: 3, tags: ["beta", "x"] },
        ],
      },
      flow: makePipeline([
        {
          id: "d_arr",
          type: "core.remove_duplicates",
          typeVersion: 1,
          params: {
            compare: "selectedFields",
            fieldsToCompare: ["tags.0"],
          },
        },
      ]),
    });
    assert.equal(arrayIndexRun.status, "completed");
    assert.deepEqual(
      arrayIndexRun.finalOutput.agg.result.map((r) => r.id),
      [1, 3]
    );

    // Sparse array holes and non-canonical array indices ("-0", "00", " 0 ") must resolve as notFound
    const sparseTags = [];
    sparseTags[1] = "tail";
    const sparseRun = await engine.runFlow({
      userId: "u-dedup",
      input: {
        items: [
          { id: 1, tags: sparseTags }, // hole at index 0 -> notFound
          { id: 2, tags: [undefined, "tail"] }, // explicit undefined own property at index 0 -> distinct from hole
          { id: 3, tags: ["alpha"] }, // array index 0
        ],
      },
      flow: makePipeline([
        {
          id: "d_sparse",
          type: "core.remove_duplicates",
          typeVersion: 1,
          params: { compare: "selectedFields", fieldsToCompare: ["tags.0"] },
        },
      ]),
    });
    assert.equal(sparseRun.status, "completed");
    assert.deepEqual(
      sparseRun.finalOutput.agg.result.map((r) => r.id),
      [1, 2, 3]
    );

    for (const [nonCanonicalPath, objKey] of [
      ["tags.-0", "-0"],
      ["tags.00", "00"],
      ["tags. 0 .v", " 0 "],
    ]) {
      const isNested = nonCanonicalPath.endsWith(".v");
      const ncRun = await engine.runFlow({
        userId: "u-dedup",
        input: {
          items: [
            { id: 1, tags: isNested ? [{ v: "alpha" }] : ["alpha"] }, // array: non-canonical index -> notFound
            { id: 2, tags: { [objKey]: isNested ? { v: "alpha" } : "alpha" } }, // plain object: literal key matches
          ],
        },
        flow: makePipeline([
          {
            id: "d_nc",
            type: "core.remove_duplicates",
            typeVersion: 1,
            params: { compare: "selectedFields", fieldsToCompare: [nonCanonicalPath] },
          },
        ]),
      });
      assert.equal(ncRun.status, "completed");
      assert.deepEqual(
        ncRun.finalOutput.agg.result.map((r) => r.id),
        [1, 2]
      );
    }

    // Validation & prototype-key rejections
    for (const badParams of [
      { compare: "selectedFields" },
      { compare: "allFieldsExcept" },
      { compare: "allFields", fieldsToCompare: ["a"] },
      { compare: "selectedFields", fieldsToCompare: ["a"], fieldsToExclude: ["b"] },
      { compare: "selectedFields", fieldsToCompare: ["constructor"] },
      { compare: "selectedFields", fieldsToCompare: ["a.b.c.d.e.f.g.h.i.j.k"] },
      { compare: "allFields", unknownKey: 1 },
    ]) {
      const badRun = await engine.runFlow({
        userId: "u-dedup",
        input: { items: [{ a: 1 }] },
        flow: makePipeline([
          { id: "d_bad", type: "core.remove_duplicates", typeVersion: 1, params: badParams },
        ]),
      });
      assert.equal(badRun.status, "failed");
      assert.equal(badRun.errorSummary.code, "FLOW_NODE_PARAMS_INVALID");
    }
  });

  it("composes end-to-end (split_out -> remove_duplicates -> sort -> limit -> aggregate) and handles zero-item upstream cleanly", async () => {
    const { engine } = createTestFlowEngine();

    // Realistic AI-candidate ranking pipeline: dedup by prompt -> sort by score desc -> keep top 3
    const composed = await engine.runFlow({
      userId: "u-e2e",
      input: {
        items: [
          { prompt: "cyberpunk cat", score: 7.5 },
          { prompt: "neon samurai", score: 9.4 },
          { prompt: "cyberpunk cat", score: 6.0 }, // duplicate prompt -> removed (keeps 7.5)
          { prompt: "desert storm", score: 8.8 },
          { prompt: "ocean waves", score: 9.1 },
          { prompt: "forest mist", score: 5.2 },
        ],
      },
      flow: makePipeline([
        {
          id: "dedup",
          type: "core.remove_duplicates",
          typeVersion: 1,
          params: { compare: "selectedFields", fieldsToCompare: ["prompt"] },
        },
        {
          id: "rank",
          type: "core.sort",
          typeVersion: 1,
          params: { type: "simple", sortFields: [{ fieldName: "score", order: "descending" }] },
        },
        {
          id: "top3",
          type: "core.limit",
          typeVersion: 1,
          params: { maxItems: 3, keep: "firstItems" },
        },
      ]),
    });
    assert.equal(composed.status, "completed");
    assert.deepEqual(composed.finalOutput.agg.result, [
      { prompt: "neon samurai", score: 9.4 },
      { prompt: "ocean waves", score: 9.1 },
      { prompt: "desert storm", score: 8.8 },
    ]);

    // Zero-item upstream (core.filter drops all items -> cascades skipped cleanly; alwaysOutputData honored)
    const emptyFlow = {
      schemaVersion: 1,
      nodes: [
        { id: "split", type: "core.split_out", typeVersion: 1, params: { fieldToSplitOut: "items" } },
        {
          id: "drop_all",
          type: "core.filter",
          typeVersion: 1,
          params: { conditions: [{ leftValue: "{{ $json.keep }}", operator: "equals", rightValue: true }] },
        },
        { id: "dedup", type: "core.remove_duplicates", typeVersion: 1, params: { compare: "allFields" } },
        {
          id: "rank",
          type: "core.sort",
          typeVersion: 1,
          params: { type: "simple", sortFields: [{ fieldName: "score", order: "descending" }] },
        },
        { id: "top1", type: "core.limit", typeVersion: 1, params: { maxItems: 1 }, alwaysOutputData: true },
      ],
      connections: {
        split: { main: [[{ node: "drop_all", type: "main", index: 0 }]] },
        drop_all: { main: [[{ node: "dedup", type: "main", index: 0 }]] },
        dedup: { main: [[{ node: "rank", type: "main", index: 0 }]] },
        rank: { main: [[{ node: "top1", type: "main", index: 0 }]] },
      },
    };

    const emptyRun = await engine.runFlow({
      userId: "u-e2e",
      input: { items: [{ keep: false, score: 10 }] },
      flow: emptyFlow,
    });
    assert.equal(emptyRun.status, "completed");
    assert.equal(emptyRun.nodeSummaries.dedup.status, "skipped");
    assert.equal(emptyRun.nodeSummaries.rank.status, "skipped");
    assert.equal(emptyRun.nodeSummaries.top1.status, "skipped");
  });
});
