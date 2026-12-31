/**
 * System 7 (`flow-engine`) — Safe Zero-eval Expression Operators & n8n Built-In Helpers Tests (Spec #68 / Ticket #69 / Rule R20).
 *
 * Strictly public-seam: imports ONLY `#flow-engine/tools`, `node:*`, and `tests/helpers/*`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { FlowValidationError } from "#flow-engine/tools";
import {
  createFakeClock,
  createInMemoryFlowLoader,
  createTestFlowEngine,
} from "../../helpers/flowEngineFakes.js";

function runSetAssignments(engine, assignments, input = {}) {
  return engine.runFlow({
    userId: "u-expr",
    input,
    flow: {
      schemaVersion: 1,
      nodes: [
        {
          id: "calc",
          type: "core.set",
          typeVersion: 1,
          params: { mode: "manual", assignments },
        },
      ],
      connections: {},
    },
  });
}

describe("System 7: Flow Engine — Safe Zero-Eval Expression Operators & n8n Built-In Helpers (#69)", () => {
  it("evaluates arithmetic, unary operators, parentheses, precedence, native number return, string concat, and template interpolation", async () => {
    const { engine } = createTestFlowEngine();

    const res = await runSetAssignments(
      engine,
      [
        { name: "add", value: "{{ $trigger.a + $trigger.b }}" },
        { name: "sub", value: "{{ $trigger.a - $trigger.b }}" },
        { name: "subNeg", value: "{{ $trigger.a - -3 }}" },
        { name: "mul", value: "{{ $trigger.a * $trigger.b }}" },
        { name: "div", value: "{{ 15 / 4 }}" },
        { name: "mod", value: "{{ 17 % 5 }}" },
        { name: "prec", value: "{{ 2 + 3 * 4 }}" },
        { name: "parens", value: "{{ (2 + 3) * 4 }}" },
        { name: "unaryNegNum", value: "{{ -$trigger.a }}" },
        { name: "unaryPosNum", value: "{{ +$trigger.b }}" },
        { name: "unaryNegLit", value: "{{ -5 }}" },
        { name: "unaryNot", value: "{{ !$trigger.disabled }}" },
        { name: "doubleNot", value: "{{ !!$trigger.a }}" },
        { name: "strConcat", value: '{{ "Score: " + ($trigger.a + $trigger.b) }}' },
        { name: "mixedInterp", value: "Total={{ $trigger.a + $trigger.b }} pts" },
      ],
      { a: 10, b: 4, disabled: false }
    );

    assert.equal(res.status, "completed");
    assert.deepEqual(res.finalOutput.calc, {
      add: 14,
      sub: 6,
      subNeg: 13,
      mul: 40,
      div: 3.75,
      mod: 2,
      prec: 14,
      parens: 20,
      unaryNegNum: -10,
      unaryPosNum: 4,
      unaryNegLit: -5,
      unaryNot: true,
      doubleNot: true,
      strConcat: "Score: 14",
      mixedInterp: "Total=14 pts",
    });
    assert.strictEqual(typeof res.finalOutput.calc.add, "number");
    assert.strictEqual(typeof res.finalOutput.calc.div, "number");
  });

  it("evaluates comparisons, short-circuit && / || / ternary (untaken missing branches never throw), and ?? precedence rules", async () => {
    const { engine } = createTestFlowEngine();

    const res = await runSetAssignments(
      engine,
      [
        { name: "strictEq", value: "{{ $trigger.n === 5 }}" },
        { name: "strictNeq", value: '{{ $trigger.n !== "5" }}' },
        { name: "looseEqPrim", value: '{{ $trigger.n == "5" }}' },
        { name: "looseNeqObj", value: '{{ $trigger.arr == "1" }}' },
        { name: "lt", value: "{{ $trigger.n < 10 }}" },
        { name: "lte", value: "{{ $trigger.n <= 5 }}" },
        { name: "gt", value: "{{ $trigger.n > 3 }}" },
        { name: "gte", value: "{{ $trigger.n >= 5 }}" },
        { name: "strCmp", value: '{{ "apple" < "banana" }}' },
        // Short-circuit: untaken branches reference missing fields and must NOT throw!
        { name: "orShort", value: "{{ $trigger.truthy || $trigger.doesNotExist }}" },
        { name: "orFallback", value: '{{ $trigger.falsy || "picked-rhs" }}' },
        { name: "andShort", value: "{{ $trigger.falsy && $trigger.doesNotExist }}" },
        { name: "andRhs", value: '{{ $trigger.truthy && "picked-and" }}' },
        { name: "andOverOr", value: "{{ true || false && false }}" },
        { name: "ternTrue", value: '{{ $trigger.n >= 5 ? "PASS" : $trigger.missingBranch }}' },
        { name: "ternFalse", value: '{{ $trigger.n > 100 ? $trigger.missingBranch : "LOW" }}' },
        { name: "ternRightAssoc", value: '{{ $trigger.n === 1 ? "one" : $trigger.n === 5 ? "five" : "other" }}' },
        // ?? precedence: $json.x ?? 0 + 1 === $json.x ?? (0 + 1); ($json.x ?? 0) + 1 adds 1!
        { name: "coalesceAddRhs", value: "{{ $trigger.missing ?? 2 + 3 }}" },
        { name: "coalesceParenAdd", value: "{{ ($trigger.missing ?? 2) + 3 }}" },
        { name: "coalesceNonNullParenAdd", value: "{{ ($trigger.n ?? 2) + 3 }}" },
        { name: "coalesceWithParenOr", value: '{{ ($trigger.falsy || null) ?? "ok" }}' },
      ],
      { n: 5, arr: [1], truthy: "yes", falsy: false }
    );

    assert.equal(res.status, "completed");
    assert.deepEqual(res.finalOutput.calc, {
      strictEq: true,
      strictNeq: true,
      looseEqPrim: true,
      looseNeqObj: false,
      lt: true,
      lte: true,
      gt: true,
      gte: true,
      strCmp: true,
      orShort: "yes",
      orFallback: "picked-rhs",
      andShort: false,
      andRhs: "picked-and",
      andOverOr: true,
      ternTrue: "PASS",
      ternFalse: "LOW",
      ternRightAssoc: "five",
      coalesceAddRhs: 5,
      coalesceParenAdd: 5,
      coalesceNonNullParenAdd: 8,
      coalesceWithParenOr: "ok",
    });

    // Mixing ?? with && or || without parentheses MUST throw EXPRESSION_SYNTAX_ERROR statically
    for (const badExpr of [
      "{{ $trigger.a ?? $trigger.b || $trigger.c }}",
      "{{ $trigger.a ?? $trigger.b && $trigger.c }}",
      "{{ $trigger.a || $trigger.b ?? $trigger.c }}",
      "{{ $trigger.a && $trigger.b ?? $trigger.c }}",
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

  it("supports every allowlisted String, Number, Array, Math.*, and $ifEmpty helper plus chained calls without mutating inputs", async () => {
    const fixedClock = createFakeClock(Date.parse("2026-08-20T09:15:00.000Z"));
    const { engine } = createTestFlowEngine({ clock: fixedClock });

    const originalTags = ["alpha", null, "", "beta", "gamma"];
    const inputPayload = {
      rawName: "  Ali Ben  ",
      csv: "red,green,blue",
      numStr: " 42.5 ",
      score: 87.649,
      bonus: 18.2,
      negVal: -9.4,
      tags: originalTags,
      emptyArr: [],
      emptyObj: {},
      emptyStr: "",
      zero: 0,
      flagFalse: false,
    };

    const res = await runSetAssignments(
      engine,
      [
        // String methods
        { name: "trimmed", value: "{{ $trigger.rawName.trim() }}" },
        { name: "lower", value: "{{ $trigger.rawName.trim().toLowerCase() }}" },
        { name: "upper", value: "{{ $trigger.rawName.trim().toUpperCase() }}" },
        { name: "strInc", value: '{{ $trigger.rawName.includes("Ali") }}' },
        { name: "starts", value: '{{ $trigger.rawName.trim().startsWith("Ali") }}' },
        { name: "ends", value: '{{ $trigger.rawName.trim().endsWith("Ben") }}' },
        { name: "strSlice1", value: "{{ $trigger.rawName.trim().slice(4) }}" },
        { name: "strSlice2", value: "{{ $trigger.rawName.trim().slice(0, 3) }}" },
        { name: "split", value: '{{ $trigger.csv.split(",") }}' },
        { name: "repAll", value: '{{ $trigger.csv.replaceAll(",", " | ") }}' },
        { name: "strToNum", value: "{{ $trigger.numStr.toNumber() + 7.5 }}" },
        // Number methods
        { name: "nRound0", value: "{{ $trigger.score.round() }}" },
        { name: "nRound2", value: "{{ $trigger.score.round(2) }}" },
        { name: "nFloor", value: "{{ $trigger.score.floor() }}" },
        { name: "nCeil", value: "{{ $trigger.score.ceil() }}" },
        { name: "nAbs", value: "{{ $trigger.negVal.abs() }}" },
        { name: "nToNum", value: "{{ $trigger.score.toNumber() }}" },
        // Array methods
        { name: "arrFirst", value: "{{ $trigger.tags.first() }}" },
        { name: "arrLast", value: "{{ $trigger.tags.last() }}" },
        { name: "arrCompact", value: "{{ $trigger.tags.compact() }}" },
        { name: "arrJoinDef", value: "{{ $trigger.tags.compact().join() }}" },
        { name: "arrJoinSep", value: '{{ $trigger.tags.compact().join(" - ") }}' },
        { name: "arrSlice", value: "{{ $trigger.tags.compact().slice(1, 3) }}" },
        { name: "arrInc", value: '{{ $trigger.tags.includes("beta") }}' },
        { name: "emptyFirstCoalesce", value: '{{ $trigger.emptyArr.first() ?? "fallback-first" }}' },
        { name: "emptyLastIfEmpty", value: '{{ $ifEmpty($trigger.emptyArr.last(), "fallback-last") }}' },
        // Math.*
        { name: "mRound", value: "{{ Math.round($trigger.score) }}" },
        { name: "mFloor", value: "{{ Math.floor($trigger.score) }}" },
        { name: "mCeil", value: "{{ Math.ceil($trigger.score) }}" },
        { name: "mAbs", value: "{{ Math.abs($trigger.negVal) }}" },
        { name: "mMin", value: "{{ Math.min(100, ($trigger.score + $trigger.bonus).round()) }}" },
        { name: "mMax", value: "{{ Math.max(10, 50, 25, 99, 4) }}" },
        // $ifEmpty (empty: undefined, null, "", [], {}; non-empty: 0, false)
        { name: "ifEmptyMiss", value: '{{ $ifEmpty($trigger.missing, "def-miss") }}' },
        { name: "ifEmptyStr", value: '{{ $ifEmpty($trigger.emptyStr, "def-str") }}' },
        { name: "ifEmptyArr", value: '{{ $ifEmpty($trigger.emptyArr, "def-arr") }}' },
        { name: "ifEmptyObj", value: '{{ $ifEmpty($trigger.emptyObj, "def-obj") }}' },
        { name: "ifEmptyKeepZero", value: "{{ $ifEmpty($trigger.zero, 99) }}" },
        { name: "ifEmptyKeepFalse", value: "{{ $ifEmpty($trigger.flagFalse, true) }}" },
        { name: "ifEmptyShortCircuit", value: '{{ $ifEmpty("present", $trigger.missingNeverEval) }}' },
        // Chained on parenthesized, $now, $ifEmpty
        { name: "chainedCoalesce", value: '{{ ($trigger.missing ?? "  ali  ").trim().toUpperCase() }}' },
        { name: "nowDatePart", value: '{{ $now.split("T").first() }}' },
        { name: "ifEmptyChained", value: '{{ $ifEmpty($trigger.emptyStr, "  hello ").trim().toUpperCase() }}' },
      ],
      inputPayload
    );

    assert.equal(res.status, "completed");
    assert.deepEqual(res.finalOutput.calc, {
      trimmed: "Ali Ben",
      lower: "ali ben",
      upper: "ALI BEN",
      strInc: true,
      starts: true,
      ends: true,
      strSlice1: "Ben",
      strSlice2: "Ali",
      split: ["red", "green", "blue"],
      repAll: "red | green | blue",
      strToNum: 50,
      nRound0: 88,
      nRound2: 87.65,
      nFloor: 87,
      nCeil: 88,
      nAbs: 9.4,
      nToNum: 87.649,
      arrFirst: "alpha",
      arrLast: "gamma",
      arrCompact: ["alpha", "beta", "gamma"],
      arrJoinDef: "alpha,beta,gamma",
      arrJoinSep: "alpha - beta - gamma",
      arrSlice: ["beta", "gamma"],
      arrInc: true,
      emptyFirstCoalesce: "fallback-first",
      emptyLastIfEmpty: "fallback-last",
      mRound: 88,
      mFloor: 87,
      mCeil: 88,
      mAbs: 9.4,
      mMin: 100,
      mMax: 99,
      ifEmptyMiss: "def-miss",
      ifEmptyStr: "def-str",
      ifEmptyArr: "def-arr",
      ifEmptyObj: "def-obj",
      ifEmptyKeepZero: 0,
      ifEmptyKeepFalse: false,
      ifEmptyShortCircuit: "present",
      chainedCoalesce: "ALI",
      nowDatePart: "2026-08-20",
      ifEmptyChained: "HELLO",
    });

    // Original array was never mutated
    assert.deepEqual(originalTags, ["alpha", null, "", "beta", "gamma"]);

    // Standalone empty array first()/last() without fallback fails with EXPRESSION_VALUE_MISSING
    for (const expr of ["{{ $trigger.emptyArr.first() }}", "{{ $trigger.emptyArr.last() }}"]) {
      const missRes = await runSetAssignments(engine, [{ name: "x", value: expr }], { emptyArr: [] });
      assert.equal(missRes.status, "failed");
      assert.equal(missRes.errorSummary.code, "EXPRESSION_VALUE_MISSING");
    }
  });

  it('statically catches unknown and forward $node["id"] references inside compound expressions before execution', async () => {
    const { engine } = createTestFlowEngine();

    const unknownExprs = [
      '{{ 1 + $node["ghost"].json.val }}',
      '{{ true ? "ok" : $node["ghost"].json.val }}',
      '{{ Math.max(1, $node["ghost"].json.val) }}',
      '{{ $ifEmpty($trigger.a, $node["ghost"].json.val) }}',
      '{{ $node["ghost"].json.text.trim() }}',
      '{{ "abc".includes($node["ghost"].json.needle) }}',
    ];
    for (const expr of unknownExprs) {
      await assert.rejects(
        () =>
          engine.validateFlow({
            flow: {
              schemaVersion: 1,
              nodes: [{ id: "n1", type: "core.text", typeVersion: 1, params: { text: expr } }],
              connections: {},
            },
          }),
        (err) => err instanceof FlowValidationError && err.code === "UNKNOWN_NODE_REFERENCE",
        `Expected UNKNOWN_NODE_REFERENCE for ${expr}`
      );
    }

    const forwardExprs = [
      '{{ ($node["n2"].json.text ?? "").toUpperCase() }}',
      '{{ $trigger.ok ? $node["n2"].json.text : "no" }}',
      '{{ Math.min(10, $node["n2"].json.score) }}',
      '{{ $ifEmpty($node["n2"].json.text, "x") }}',
    ];
    for (const expr of forwardExprs) {
      await assert.rejects(
        () =>
          engine.validateFlow({
            flow: {
              schemaVersion: 1,
              nodes: [
                { id: "n1", type: "core.text", typeVersion: 1, params: { text: expr } },
                { id: "n2", type: "core.text", typeVersion: 1, params: { text: "later" } },
              ],
              connections: {
                n1: { main: [[{ node: "n2", type: "main", index: 0 }]] },
              },
            },
          }),
        (err) => err instanceof FlowValidationError && err.code === "FORWARD_REFERENCE_FORBIDDEN",
        `Expected FORWARD_REFERENCE_FORBIDDEN for ${expr}`
      );
    }
  });

  it("defends against adversarial DoS bombs, arithmetic/type faults, disallowed methods/syntax, and prototype pollution", async () => {
    const { engine } = createTestFlowEngine();

    // 1. Static parse-time rejections (syntax, depth, node count, forbidden keys)
    const staticRejections = [
      { name: "deep parens > 12", expr: `{{ ${"(".repeat(13)}1${")".repeat(13)} }}`, code: "EXPRESSION_DEPTH_EXCEEDED" },
      { name: "deep unary > 12", expr: `{{ ${"!".repeat(13)}true }}`, code: "EXPRESSION_DEPTH_EXCEEDED" },
      { name: "deep ternary > 12", expr: `{{ ${"true ? 1 : ".repeat(13)}0 }}`, code: "EXPRESSION_DEPTH_EXCEEDED" },
      {
        name: "combined postfix chain + method arg nesting > 12",
        expr: `{{ "x"${".trim()".repeat(11)}.includes("x"${".trim()".repeat(10)}) }}`,
        code: "EXPRESSION_DEPTH_EXCEEDED",
      },
      { name: "AST nodes > 128", expr: `{{ ${Array.from({ length: 70 }, () => "1").join("+")} }}`, code: "EXPRESSION_LIMIT_EXCEEDED" },
      { name: "disallowed method .fn()", expr: "{{ $trigger.s.fn() }}", code: "EXPRESSION_SYNTAX_ERROR" },
      { name: "disallowed .toString()", expr: "{{ $trigger.s.toString() }}", code: "EXPRESSION_SYNTAX_ERROR" },
      { name: "disallowed .match()", expr: '{{ $trigger.s.match("a") }}', code: "EXPRESSION_SYNTAX_ERROR" },
      { name: "disallowed .replace()", expr: '{{ $trigger.s.replace("a", "b") }}', code: "EXPRESSION_SYNTAX_ERROR" },
      { name: "disallowed Math.random()", expr: "{{ Math.random() }}", code: "EXPRESSION_SYNTAX_ERROR" },
      { name: "bare Math", expr: "{{ Math }}", code: "EXPRESSION_SYNTAX_ERROR" },
      { name: "Math.constructor", expr: "{{ Math.constructor }}", code: "EXPRESSION_FORBIDDEN_KEY" },
      { name: "Math.min > 8 args", expr: "{{ Math.min(1,2,3,4,5,6,7,8,9) }}", code: "EXPRESSION_SYNTAX_ERROR" },
      { name: "wrong arity $ifEmpty(1)", expr: "{{ $ifEmpty($trigger.a) }}", code: "EXPRESSION_SYNTAX_ERROR" },
      { name: "wrong arity trim(1)", expr: "{{ $trigger.s.trim(1) }}", code: "EXPRESSION_SYNTAX_ERROR" },
      { name: "increment ++", expr: "{{ ++$trigger.n }}", code: "EXPRESSION_SYNTAX_ERROR" },
      { name: "decrement --", expr: "{{ $trigger.n-- }}", code: "EXPRESSION_SYNTAX_ERROR" },
      { name: "exponentiation **", expr: "{{ 2 ** 100 }}", code: "EXPRESSION_SYNTAX_ERROR" },
      { name: "assignment =", expr: "{{ $trigger.n = 5 }}", code: "EXPRESSION_SYNTAX_ERROR" },
      { name: "prototype call .constructor()", expr: "{{ $trigger.s.constructor() }}", code: "EXPRESSION_FORBIDDEN_KEY" },
    ];

    for (const tc of staticRejections) {
      await assert.rejects(
        () =>
          engine.validateFlow({
            flow: {
              schemaVersion: 1,
              nodes: [{ id: "n1", type: "core.text", typeVersion: 1, params: { text: tc.expr } }],
              connections: {},
            },
          }),
        (err) => err instanceof FlowValidationError && err.code === tc.code,
        `Expected ${tc.code} for ${tc.name}`
      );
    }

    // 2. Runtime fail-closed evaluation errors (EXPRESSION_EVALUATION_ERROR)
    const evalErrorCases = [
      { name: "divide by zero", expr: "{{ 10 / 0 }}" },
      { name: "modulo by zero", expr: "{{ 10 % 0 }}" },
      { name: "numeric overflow 1e308 * 10", expr: "{{ 1e308 * 10 }}" },
      { name: "non-numeric multiply", expr: '{{ "abc" * 2 }}' },
      { name: "non-numeric unary minus", expr: '{{ -"abc" }}' },
      { name: "object concat with string", expr: '{{ "x" + $trigger.obj }}' },
      { name: "array concat with string", expr: '{{ "x" + $trigger.arr }}' },
      { name: "mismatched relational types", expr: '{{ 5 < "10" }}' },
      { name: "receiver type mismatch (123).trim()", expr: "{{ (123).trim() }}" },
      { name: "invalid toNumber()", expr: '{{ "not-a-num".toNumber() }}' },
      { name: "empty toNumber()", expr: '{{ "   ".toNumber() }}' },
      { name: "round decimals out of range", expr: "{{ (1.23).round(11) }}" },
      { name: "round decimals non-integer", expr: "{{ (1.23).round(1.5) }}" },
      { name: "slice non-integer index", expr: '{{ "hello".slice(1.5) }}' },
      { name: "replaceAll empty search", expr: '{{ "abc".replaceAll("", "x") }}' },
    ];

    for (const tc of evalErrorCases) {
      const res = await runSetAssignments(engine, [{ name: "v", value: tc.expr }], {
        obj: { k: 1 },
        arr: [1, 2],
      });
      assert.equal(res.status, "failed", `Expected failure for ${tc.name}`);
      assert.equal(
        res.errorSummary.code,
        "EXPRESSION_EVALUATION_ERROR",
        `Expected EXPRESSION_EVALUATION_ERROR for ${tc.name} (got ${res.errorSummary.code}: ${res.errorSummary.message})`
      );
    }

    // 3. Runtime DoS / memory bomb caps (EXPRESSION_LIMIT_EXCEEDED)
    const bombCases = [
      {
        name: "replaceAll memory bomb",
        expr: "{{ $trigger.thousandA.replaceAll('a', $trigger.hundredB) }}",
        input: { thousandA: "a".repeat(1000), hundredB: "b".repeat(100) },
      },
      {
        name: "string + concatenation > 64 KB",
        expr: "{{ $trigger.big + $trigger.big }}",
        input: { big: "x".repeat(40_000) },
      },
      {
        name: "Array.join() > 64 KB",
        expr: '{{ $trigger.bigArr.join(",") }}',
        input: { bigArr: Array.from({ length: 100 }, () => "z".repeat(700)) },
      },
      {
        name: "String.split() > 1,000 parts",
        expr: '{{ $trigger.manyCommas.split(",") }}',
        input: { manyCommas: Array.from({ length: 1001 }, () => "a").join(",") },
      },
    ];

    for (const tc of bombCases) {
      const res = await runSetAssignments(engine, [{ name: "v", value: tc.expr }], tc.input);
      assert.equal(res.status, "failed", `Expected failure for ${tc.name}`);
      assert.equal(
        res.errorSummary.code,
        "EXPRESSION_LIMIT_EXCEEDED",
        `Expected EXPRESSION_LIMIT_EXCEEDED for ${tc.name} (got ${res.errorSummary.code})`
      );
    }

    // 4. replaceAll treats `$'`, `` $` ``, `$&`, and `$$` strictly as literals (no O(N^2) `$'` bomb or `$` corruption)
    const literalDollarRes = await runSetAssignments(
      engine,
      [
        { name: "doubleDollar", value: '{{ "helloXworld".replaceAll("X", "$$") }}' },
        { name: "ampersand", value: '{{ "helloXworld".replaceAll("X", "$&") }}' },
        { name: "backtick", value: '{{ "helloXworld".replaceAll("X", "$`") }}' },
        { name: "quoteBombSafe", value: '{{ $trigger.threeK.replaceAll("a", "$\'") }}' },
      ],
      { threeK: "a".repeat(3000) }
    );
    assert.equal(literalDollarRes.status, "completed");
    assert.equal(literalDollarRes.finalOutput.calc.doubleDollar, "hello$$world");
    assert.equal(literalDollarRes.finalOutput.calc.ampersand, "hello$&world");
    assert.equal(literalDollarRes.finalOutput.calc.backtick, "hello$`world");
    assert.equal(literalDollarRes.finalOutput.calc.quoteBombSafe, "$'".repeat(3000));
    assert.equal(Buffer.byteLength(literalDollarRes.finalOutput.calc.quoteBombSafe, "utf8"), 6000);
  });

  it("executes realistic core.set + core.if + core.execute_flow calculation workflow end-to-end", async () => {
    const scoreSubflow = {
      schemaVersion: 1,
      nodes: [
        {
          id: "compute",
          type: "core.set",
          typeVersion: 1,
          params: {
            mode: "manual",
            assignments: [
              { name: "totalScore", value: "{{ ($trigger.score + $trigger.bonus).round(1) }}" },
              {
                name: "badge",
                value: '{{ $trigger.score + $trigger.bonus >= 100 ? "PLATINUM" : "GOLD" }}',
              },
              {
                name: "displayName",
                value: '{{ $ifEmpty($trigger.name, "guest").trim().toUpperCase() }}',
              },
            ],
          },
        },
        {
          id: "check_platinum",
          type: "core.if",
          typeVersion: 1,
          params: {
            conditions: [{ leftValue: "{{ $json.badge }}", operator: "equals", rightValue: "PLATINUM" }],
          },
        },
        {
          id: "plat_format",
          type: "core.set",
          typeVersion: 1,
          params: {
            mode: "manual",
            assignments: [
              { name: "totalScore", value: "{{ $json.totalScore }}" },
              { name: "badge", value: "{{ $json.badge }}" },
              {
                name: "label",
                value: '[VIP] {{ $json.displayName }} - {{ $json.totalScore }} ({{ $json.badge }})',
              },
            ],
          },
        },
        {
          id: "gold_format",
          type: "core.set",
          typeVersion: 1,
          params: {
            mode: "manual",
            assignments: [
              { name: "totalScore", value: "{{ $json.totalScore }}" },
              { name: "badge", value: "{{ $json.badge }}" },
              {
                name: "label",
                value: '{{ $json.displayName }} - {{ $json.totalScore }} ({{ $json.badge }})',
              },
            ],
          },
        },
      ],
      connections: {
        compute: { main: [[{ node: "check_platinum", type: "main", index: 0 }]] },
        check_platinum: {
          main: [
            [{ node: "plat_format", type: "main", index: 0 }],
            [{ node: "gold_format", type: "main", index: 0 }],
          ],
        },
      },
    };

    const loader = createInMemoryFlowLoader({
      score_evaluator: { flow: scoreSubflow, trust: "user" },
    });
    const { engine } = createTestFlowEngine({ flowLoader: loader });

    const parentFlow = {
      schemaVersion: 1,
      nodes: [
        { id: "split", type: "core.split_out", typeVersion: 1, params: { fieldToSplitOut: "players" } },
        {
          id: "eval_player",
          type: "core.execute_flow",
          typeVersion: 1,
          params: {
            source: "database",
            workflowId: "score_evaluator",
            mode: "each",
            workflowInputs: {
              name: "{{ $json.name }}",
              score: "{{ $json.score }}",
              bonus: "{{ $json.bonus ?? 0 }}",
            },
          },
        },
      ],
      connections: {
        split: { main: [[{ node: "eval_player", type: "main", index: 0 }]] },
      },
    };

    const res = await engine.runFlow({
      userId: "u-calc",
      input: {
        players: [
          { name: "  ada  ", score: 88.5, bonus: 15 },
          { name: "", score: 72.34, bonus: 10 },
        ],
      },
      flow: parentFlow,
    });

    assert.equal(res.status, "completed");
    assert.deepEqual(res.finalOutput.eval_player, [
      { totalScore: 103.5, badge: "PLATINUM", label: "[VIP] ADA - 103.5 (PLATINUM)" },
      { totalScore: 82.3, badge: "GOLD", label: "GUEST - 82.3 (GOLD)" },
    ]);
  });
});
