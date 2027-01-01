/**
 * Zero-eval Recursive-Descent Expression Parser & Pre-Execution Resolver (Rule R21 compliant).
 *
 * Security invariants (ADR-0021 / ADR-0022 / Spec #68):
 * - Zero `eval`, zero `Function`, zero `vm`, zero `RegExp` (zero ReDoS), zero arbitrary calls.
 * - Allowed roots:
 *     {{ $trigger.<path> }}
 *     {{ $json.<path> }}
 *     {{ $node["<nodeId>"].json.<path> }}
 *     {{ $input.item.json.<path> }} / {{ $input.first.json.<path> }} / {{ $input.last.json.<path> }}
 *     {{ $input.all[<idx>].json.<path> }} / {{ $input.length }}
 *     {{ $itemIndex }} / {{ $now }} / {{ $today }}
 * - Exact ECMAScript / n8n operator precedence:
 *     1. Ternary (`cond ? a : b`, right-associative, short-circuit)
 *     2. Nullish coalescing (`??`, max 16 operands) vs Logical OR (`||`) / Logical AND (`&&`)
 *        (mixing `??` with `&&`/`||` without parentheses throws `EXPRESSION_SYNTAX_ERROR`)
 *     3. Equality (`===`, `!==`, `==`, `!=`)
 *     4. Relational (`<=`, `>=`, `<`, `>`)
 *     5. Additive (`+`, `-`)
 *     6. Multiplicative (`*`, `/`, `%`)
 *     7. Unary prefix (`!`, `-`, `+`)
 *     8. Postfix chain (`.field`, `[nonNegInt]`, `.nonNegInt`, `.allowlistedMethod(...)`)
 *     9. Primaries (`(expr)`, literals, `$ifEmpty(value, fallback)`, `Math.<allowed>(...)`, roots)
 * - Closed static method allowlists validated at parse time (`ALLOWED_METHODS`, `ALLOWED_MATH_METHODS`).
 * - Bounded by MAX_EXPRESSION_BYTES (2048), MAX_AST_DEPTH (12), MAX_AST_NODES (128),
 *   MAX_METHOD_ARGS (8), MAX_EXPR_STRING_BYTES (65536), MAX_SPLIT_PARTS (1000),
 *   MAX_COALESCE_OPERANDS (16), and MAX_PARAMS_NESTING_DEPTH (32).
 * - Blocks prototype-pollution keys and uses `Object.prototype.hasOwnProperty.call` exclusively.
 * - Standalone expressions preserve native JSON types; mixed strings interpolate to strings.
 * - Missing/undefined paths fail immediately with `EXPRESSION_VALUE_MISSING` unless
 *   `allowMissingValues: true` or handled by a `??` / `$ifEmpty` fallback.
 */
import { FlowValidationError } from "../errors.js";
import { FORBIDDEN_PROTOTYPE_KEYS, isPlainObject, setOwnProp } from "./objectUtils.js";

export const MAX_EXPRESSION_BYTES = 2048;
export const MAX_AST_DEPTH = 12;
export const MAX_AST_NODES = 128;
export const MAX_METHOD_ARGS = 8;
export const MAX_EXPR_STRING_BYTES = 65_536;
export const MAX_TEMPLATE_SEGMENTS = 128;
export const MAX_SPLIT_PARTS = 1_000;

const MAX_COALESCE_OPERANDS = 16;
const MAX_PARAMS_NESTING_DEPTH = 32;

const ALLOWED_METHODS = Object.freeze(
  Object.assign(Object.create(null), {
    // String methods
    trim: Object.freeze([0, 0]),
    toLowerCase: Object.freeze([0, 0]),
    toUpperCase: Object.freeze([0, 0]),
    includes: Object.freeze([1, 1]), // String | Array
    startsWith: Object.freeze([1, 1]),
    endsWith: Object.freeze([1, 1]),
    slice: Object.freeze([1, 2]), // String | Array
    split: Object.freeze([1, 1]),
    replaceAll: Object.freeze([2, 2]),
    toNumber: Object.freeze([0, 0]), // String | Number
    // Number methods
    round: Object.freeze([0, 1]),
    floor: Object.freeze([0, 0]),
    ceil: Object.freeze([0, 0]),
    abs: Object.freeze([0, 0]),
    // Array methods
    first: Object.freeze([0, 0]),
    last: Object.freeze([0, 0]),
    join: Object.freeze([0, 1]),
    compact: Object.freeze([0, 0]),
  })
);

const ALLOWED_MATH_METHODS = Object.freeze(
  Object.assign(Object.create(null), {
    round: Object.freeze([1, 1]),
    floor: Object.freeze([1, 1]),
    ceil: Object.freeze([1, 1]),
    abs: Object.freeze([1, 1]),
    min: Object.freeze([1, MAX_METHOD_ARGS]),
    max: Object.freeze([1, MAX_METHOD_ARGS]),
  })
);

const HAS_OWN = Object.prototype.hasOwnProperty;

function isEmptyHelperValue(val) {
  if (val === undefined || val === null || val === "") return true;
  if (Array.isArray(val)) return val.length === 0;
  if (isPlainObject(val)) return Object.keys(val).length === 0;
  return false;
}

function isWs(ch) {
  return ch === " " || ch === "\t" || ch === "\r" || ch === "\n";
}

function isDigit(ch) {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return code >= 48 && code <= 57; // 0-9
}

function isIdentStart(ch) {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    code === 95 || // _
    code === 36 // $
  );
}

function isIdentPart(ch) {
  return isIdentStart(ch) || isDigit(ch);
}

function syntaxError(message, { nodeId = null, expression = null } = {}) {
  return new FlowValidationError(message, {
    code: "EXPRESSION_SYNTAX_ERROR",
    nodeId,
    context: expression ? { expression } : {},
  });
}

function evalError(message, evalCtx, extra = {}) {
  return new FlowValidationError(message, {
    code: "EXPRESSION_EVALUATION_ERROR",
    nodeId: evalCtx.nodeId,
    context: { expression: evalCtx.rawToken, ...extra },
  });
}

function limitError(message, evalCtx, extra = {}) {
  return new FlowValidationError(message, {
    code: "EXPRESSION_LIMIT_EXCEEDED",
    nodeId: evalCtx.nodeId,
    context: { expression: evalCtx.rawToken, ...extra },
  });
}

function assertFiniteNumber(val, label, evalCtx) {
  if (typeof val !== "number" || !Number.isFinite(val)) {
    throw evalError(
      `${label} requires a finite number in expression ${evalCtx.rawToken} (got ${typeof val})`,
      evalCtx
    );
  }
  return val;
}

function normalizeZero(num) {
  return num === 0 ? 0 : num;
}

function parseExpressionAst(inner, rawToken, nodeId = null) {
  let pos = 0;
  const len = inner.length;
  let astNodeCount = 0;
  let exprNestingDepth = 0;

  const makeNode = (node) => {
    astNodeCount += 1;
    if (astNodeCount > MAX_AST_NODES) {
      throw new FlowValidationError(
        `Expression ${rawToken} exceeds maximum AST node limit of ${MAX_AST_NODES}`,
        {
          code: "EXPRESSION_LIMIT_EXCEEDED",
          nodeId,
          context: { maxNodes: MAX_AST_NODES, expression: rawToken },
        }
      );
    }
    return node;
  };

  const withNesting = (fn) => {
    exprNestingDepth += 1;
    if (exprNestingDepth > MAX_AST_DEPTH) {
      throw new FlowValidationError(
        `Expression ${rawToken} exceeds maximum AST depth of ${MAX_AST_DEPTH}`,
        {
          code: "EXPRESSION_DEPTH_EXCEEDED",
          nodeId,
          context: { maxDepth: MAX_AST_DEPTH, expression: rawToken },
        }
      );
    }
    try {
      return fn();
    } finally {
      exprNestingDepth -= 1;
    }
  };

  const skipWs = () => {
    while (pos < len && isWs(inner[pos])) pos += 1;
  };

  const readIdent = () => {
    if (pos >= len || !isIdentStart(inner[pos])) return null;
    const start = pos;
    pos += 1;
    while (pos < len && isIdentPart(inner[pos])) pos += 1;
    return inner.slice(start, pos);
  };

  const readNonNegInt = (contextLabel) => {
    if (pos >= len || !isDigit(inner[pos])) {
      throw syntaxError(`Expected non-negative integer index in ${contextLabel} of expression ${rawToken}`, {
        nodeId,
        expression: rawToken,
      });
    }
    const start = pos;
    while (pos < len && isDigit(inner[pos])) pos += 1;
    const digits = inner.slice(start, pos);
    const num = Number(digits);
    if (!Number.isSafeInteger(num) || num < 0) {
      throw syntaxError(`Invalid array index "${digits}" in expression ${rawToken}`, {
        nodeId,
        expression: rawToken,
      });
    }
    return num;
  };

  const readQuotedString = ({ allowEmpty = false, allowControlEscapes = false, label = "string literal" } = {}) => {
    const quote = inner[pos];
    if (quote !== '"' && quote !== "'") {
      throw syntaxError(`Expected quoted ${label} in expression ${rawToken}`, {
        nodeId,
        expression: rawToken,
      });
    }
    pos += 1;
    let out = "";
    while (pos < len) {
      const ch = inner[pos];
      if (ch === "\r" || ch === "\n") {
        throw syntaxError(`Unescaped newline inside ${label} in expression ${rawToken}`, {
          nodeId,
          expression: rawToken,
        });
      }
      if (ch === "\\") {
        pos += 1;
        if (pos >= len) {
          throw syntaxError(`Unterminated escape sequence in expression ${rawToken}`, {
            nodeId,
            expression: rawToken,
          });
        }
        const escaped = inner[pos];
        if (escaped === quote || escaped === "\\") {
          out += escaped;
        } else if (allowControlEscapes && escaped === "n") {
          out += "\n";
        } else if (allowControlEscapes && escaped === "t") {
          out += "\t";
        } else if (allowControlEscapes && escaped === "r") {
          out += "\r";
        } else {
          throw syntaxError(`Unsupported escape sequence "\\${escaped}" in expression ${rawToken}`, {
            nodeId,
            expression: rawToken,
          });
        }
        pos += 1;
        continue;
      }
      if (ch === quote) {
        pos += 1;
        if (!allowEmpty && out.length === 0) {
          throw syntaxError(`Empty ${label} is not allowed in expression ${rawToken}`, {
            nodeId,
            expression: rawToken,
          });
        }
        return out;
      }
      out += ch;
      pos += 1;
    }
    throw syntaxError(`Unterminated ${label} in expression ${rawToken}`, {
      nodeId,
      expression: rawToken,
    });
  };

  const readUnsignedNumberLiteral = () => {
    const start = pos;
    if (pos >= len || !isDigit(inner[pos])) {
      throw syntaxError(`Invalid numeric literal in expression ${rawToken}`, {
        nodeId,
        expression: rawToken,
      });
    }
    while (pos < len && isDigit(inner[pos])) pos += 1;
    // Consume decimal point ONLY when followed by a digit so `12.5.round()` chains cleanly.
    if (pos < len && inner[pos] === "." && pos + 1 < len && isDigit(inner[pos + 1])) {
      pos += 1;
      while (pos < len && isDigit(inner[pos])) pos += 1;
    }
    if (pos < len && (inner[pos] === "e" || inner[pos] === "E")) {
      pos += 1;
      if (pos < len && (inner[pos] === "+" || inner[pos] === "-")) {
        pos += 1;
      }
      if (pos >= len || !isDigit(inner[pos])) {
        throw syntaxError(`Invalid exponent in numeric literal of expression ${rawToken}`, {
          nodeId,
          expression: rawToken,
        });
      }
      while (pos < len && isDigit(inner[pos])) pos += 1;
    }
    if (pos < len && isIdentPart(inner[pos])) {
      throw syntaxError(`Unexpected character "${inner[pos]}" in numeric literal of expression ${rawToken}`, {
        nodeId,
        expression: rawToken,
      });
    }
    const rawNum = inner.slice(start, pos);
    const parsed = Number(rawNum);
    if (!Number.isFinite(parsed)) {
      throw syntaxError(`Non-finite numeric literal "${rawNum}" in expression ${rawToken}`, {
        nodeId,
        expression: rawToken,
      });
    }
    return makeNode({ type: "Literal", value: parsed });
  };

  const parseArgList = (callLabel, minArgs, maxArgs) => {
    if (inner[pos] !== "(") {
      throw syntaxError(`Expected "(" after ${callLabel} in expression ${rawToken}`, {
        nodeId,
        expression: rawToken,
      });
    }
    pos += 1;
    const args = [];
    skipWs();

    if (pos < len && inner[pos] === ")") {
      pos += 1;
    } else {
      while (true) {
        if (args.length >= MAX_METHOD_ARGS) {
          throw syntaxError(
            `${callLabel} exceeds maximum argument count (${MAX_METHOD_ARGS}) in expression ${rawToken}`,
            { nodeId, expression: rawToken }
          );
        }
        const argExpr = withNesting(() => parseTernary());
        args.push(argExpr);
        skipWs();
        if (pos < len && inner[pos] === ",") {
          pos += 1;
          skipWs();
          if (pos < len && inner[pos] === ")") {
            throw syntaxError(`Trailing comma is not allowed in ${callLabel} of expression ${rawToken}`, {
              nodeId,
              expression: rawToken,
            });
          }
          continue;
        }
        if (pos < len && inner[pos] === ")") {
          pos += 1;
          break;
        }
        throw syntaxError(`Expected "," or ")" in ${callLabel} of expression ${rawToken}`, {
          nodeId,
          expression: rawToken,
        });
      }
    }

    if (args.length < minArgs || args.length > maxArgs) {
      const expected = minArgs === maxArgs ? `${minArgs}` : `${minArgs}..${maxArgs}`;
      throw syntaxError(
        `${callLabel} expects ${expected} argument(s) (got ${args.length}) in expression ${rawToken}`,
        { nodeId, expression: rawToken }
      );
    }

    return args;
  };

  const parsePostfixChain = (baseAst, { requireAccess = false, knownType = null } = {}) => {
    let curr = baseAst;
    let chainDepth = 0;
    let currentKnownType = knownType;

    while (pos < len && (inner[pos] === "." || inner[pos] === "[")) {
      const nextChainDepth = chainDepth + 1;
      if (exprNestingDepth + nextChainDepth > MAX_AST_DEPTH) {
        throw new FlowValidationError(
          `Expression ${rawToken} exceeds maximum AST depth of ${MAX_AST_DEPTH}`,
          {
            code: "EXPRESSION_DEPTH_EXCEEDED",
            nodeId,
            context: { maxDepth: MAX_AST_DEPTH, expression: rawToken },
          }
        );
      }

      if (inner[pos] === ".") {
        pos += 1;
        if (pos < len && isDigit(inner[pos])) {
          if (currentKnownType === "number" || currentKnownType === "string") {
            throw syntaxError(`Numeric dot indexing is not allowed on ${currentKnownType} in expression ${rawToken}`, {
              nodeId,
              expression: rawToken,
            });
          }
          const idx = readNonNegInt("dot index");
          if (pos < len && isIdentPart(inner[pos])) {
            throw syntaxError(`Invalid field identifier after "." in expression ${rawToken}`, {
              nodeId,
              expression: rawToken,
            });
          }
          curr = makeNode({ type: "IndexAccess", object: curr, index: idx, notation: "dot" });
          currentKnownType = null;
        } else {
          const field = readIdent();
          if (!field) {
            throw syntaxError(`Expected field identifier after "." in expression ${rawToken}`, {
              nodeId,
              expression: rawToken,
            });
          }
          if (FORBIDDEN_PROTOTYPE_KEYS.has(field)) {
            throw new FlowValidationError(
              `Forbidden property "${field}" in expression ${rawToken}`,
              {
                code: "EXPRESSION_FORBIDDEN_KEY",
                nodeId,
                context: { property: field, expression: rawToken },
              }
            );
          }

          if (pos < len && inner[pos] === "(") {
            if (requireAccess && chainDepth === 0) {
              throw syntaxError(
                `Expression ${rawToken} must reference at least one field before calling ".${field}()"`,
                { nodeId, expression: rawToken }
              );
            }
            if (!HAS_OWN.call(ALLOWED_METHODS, field)) {
              throw syntaxError(`Method ".${field}()" is not allowed in expression ${rawToken}`, {
                nodeId,
                expression: rawToken,
              });
            }
            const [minArgs, maxArgs] = ALLOWED_METHODS[field];
            exprNestingDepth += chainDepth;
            let args;
            try {
              args = parseArgList(`.${field}()`, minArgs, maxArgs);
            } finally {
              exprNestingDepth -= chainDepth;
            }
            curr = makeNode({ type: "MethodCall", receiver: curr, method: field, args });
            currentKnownType = null;
          } else {
            if (currentKnownType === "number") {
              throw syntaxError(`Property ".${field}" is not allowed on numeric value in expression ${rawToken}`, {
                nodeId,
                expression: rawToken,
              });
            }
            if (currentKnownType === "string" && field !== "length") {
              throw syntaxError(`Property ".${field}" is not allowed on string value in expression ${rawToken}`, {
                nodeId,
                expression: rawToken,
              });
            }
            curr = makeNode({ type: "MemberAccess", object: curr, property: field });
            currentKnownType = null;
          }
        }
        chainDepth = nextChainDepth;
        continue;
      }

      // Bracket indexing `[<nonNegInt>]`
      if (currentKnownType === "number" || currentKnownType === "string") {
        throw syntaxError(`Bracket indexing is not allowed on ${currentKnownType} in expression ${rawToken}`, {
          nodeId,
          expression: rawToken,
        });
      }
      pos += 1;
      skipWs();
      const idx = readNonNegInt("bracket index");
      skipWs();
      if (inner[pos] !== "]") {
        throw syntaxError(`Expected "]" after array index in expression ${rawToken}`, {
          nodeId,
          expression: rawToken,
        });
      }
      pos += 1;
      curr = makeNode({ type: "IndexAccess", object: curr, index: idx, notation: "bracket" });
      currentKnownType = null;
      chainDepth = nextChainDepth;
    }

    if (requireAccess && chainDepth === 0) {
      throw syntaxError(`Expression ${rawToken} must reference at least one field (.<field>)`, {
        nodeId,
        expression: rawToken,
      });
    }

    return curr;
  };

  const parseInputRoot = () => {
    if (inner[pos] !== ".") {
      throw syntaxError(
        `Expected ".item.json.<field>", ".first.json.<field>", ".last.json.<field>", ".all[<idx>].json.<field>", or ".length" after $input in expression ${rawToken}`,
        { nodeId, expression: rawToken }
      );
    }
    pos += 1;
    const selector = readIdent();
    if (selector === "length") {
      return parsePostfixChain(makeNode({ type: "InputLengthRoot" }), {
        requireAccess: false,
        knownType: "number",
      });
    }
    if (selector === "item" || selector === "first" || selector === "last") {
      if (inner[pos] !== ".") {
        throw syntaxError(`Expected ".json.<field>" after $input.${selector} in expression ${rawToken}`, {
          nodeId,
          expression: rawToken,
        });
      }
      pos += 1;
      const channel = readIdent();
      if (channel !== "json") {
        throw syntaxError(
          `Expected ".json.<field>" after $input.${selector} (got ".${channel || ""}") in expression ${rawToken}`,
          { nodeId, expression: rawToken }
        );
      }
      const rootType =
        selector === "item"
          ? "InputItemJsonRoot"
          : selector === "first"
            ? "InputFirstJsonRoot"
            : "InputLastJsonRoot";
      return parsePostfixChain(makeNode({ type: rootType }), { requireAccess: false });
    }
    if (selector === "all") {
      if (inner[pos] !== "[") {
        throw syntaxError(`Expected "[<idx>].json.<field>" after $input.all in expression ${rawToken}`, {
          nodeId,
          expression: rawToken,
        });
      }
      pos += 1;
      skipWs();
      const idx = readNonNegInt("$input.all[...]");
      skipWs();
      if (inner[pos] !== "]") {
        throw syntaxError(`Expected "]" after $input.all index in expression ${rawToken}`, {
          nodeId,
          expression: rawToken,
        });
      }
      pos += 1;
      if (inner[pos] !== ".") {
        throw syntaxError(`Expected ".json.<field>" after $input.all[${idx}] in expression ${rawToken}`, {
          nodeId,
          expression: rawToken,
        });
      }
      pos += 1;
      const channel = readIdent();
      if (channel !== "json") {
        throw syntaxError(
          `Expected ".json.<field>" after $input.all[${idx}] (got ".${channel || ""}") in expression ${rawToken}`,
          { nodeId, expression: rawToken }
        );
      }
      return parsePostfixChain(makeNode({ type: "InputAllItemJsonRoot", index: idx }), { requireAccess: false });
    }
    throw syntaxError(
      `Unsupported $input selector ".${selector || ""}" in expression ${rawToken}; allowed: item, first, last, all[<idx>], length`,
      { nodeId, expression: rawToken }
    );
  };

  const parseMathCall = () => {
    if (inner[pos] !== ".") {
      throw syntaxError(`Expected ".<method>(...)" after Math in expression ${rawToken}`, {
        nodeId,
        expression: rawToken,
      });
    }
    pos += 1;
    const methodName = readIdent();
    if (!methodName) {
      throw syntaxError(`Expected Math method name after "Math." in expression ${rawToken}`, {
        nodeId,
        expression: rawToken,
      });
    }
    if (FORBIDDEN_PROTOTYPE_KEYS.has(methodName)) {
      throw new FlowValidationError(`Forbidden property "${methodName}" on Math in expression ${rawToken}`, {
        code: "EXPRESSION_FORBIDDEN_KEY",
        nodeId,
        context: { property: methodName, expression: rawToken },
      });
    }
    if (!HAS_OWN.call(ALLOWED_MATH_METHODS, methodName)) {
      throw syntaxError(`Math.${methodName} is not allowed in expression ${rawToken}`, {
        nodeId,
        expression: rawToken,
      });
    }
    const [minArgs, maxArgs] = ALLOWED_MATH_METHODS[methodName];
    const args = parseArgList(`Math.${methodName}()`, minArgs, maxArgs);
    return parsePostfixChain(makeNode({ type: "MathCall", method: methodName, args }), {
      requireAccess: false,
      knownType: "number",
    });
  };

  const parsePostfix = () => {
    skipWs();
    if (pos >= len) {
      throw syntaxError(`Empty expression or missing operand in ${rawToken}`, {
        nodeId,
        expression: rawToken,
      });
    }

    const ch = inner[pos];
    if (ch === "(") {
      pos += 1;
      const grouped = withNesting(() => parseTernary());
      skipWs();
      if (pos >= len || inner[pos] !== ")") {
        throw syntaxError(`Expected ")" to close parenthesized expression in ${rawToken}`, {
          nodeId,
          expression: rawToken,
        });
      }
      pos += 1;
      return parsePostfixChain(grouped, { requireAccess: false });
    }

    if (ch === '"' || ch === "'") {
      const value = readQuotedString({
        allowEmpty: true,
        allowControlEscapes: true,
        label: "string literal",
      });
      return parsePostfixChain(makeNode({ type: "Literal", value }), {
        requireAccess: false,
        knownType: "string",
      });
    }

    if (isDigit(ch)) {
      const numNode = readUnsignedNumberLiteral();
      return parsePostfixChain(numNode, { requireAccess: false, knownType: "number" });
    }

    const rootIdent = readIdent();
    if (!rootIdent) {
      throw syntaxError(`Unexpected token "${inner[pos]}" in expression ${rawToken}`, {
        nodeId,
        expression: rawToken,
      });
    }

    if (rootIdent === "true") return makeNode({ type: "Literal", value: true });
    if (rootIdent === "false") return makeNode({ type: "Literal", value: false });
    if (rootIdent === "null") return makeNode({ type: "Literal", value: null });

    if (rootIdent === "$itemIndex") {
      return parsePostfixChain(makeNode({ type: "ItemIndexRoot" }), {
        requireAccess: false,
        knownType: "number",
      });
    }
    if (rootIdent === "$now") {
      return parsePostfixChain(makeNode({ type: "NowRoot" }), {
        requireAccess: false,
        knownType: "string",
      });
    }
    if (rootIdent === "$today") {
      return parsePostfixChain(makeNode({ type: "TodayRoot" }), {
        requireAccess: false,
        knownType: "string",
      });
    }

    if (rootIdent === "$ifEmpty") {
      const args = parseArgList("$ifEmpty()", 2, 2);
      return parsePostfixChain(
        makeNode({ type: "IfEmptyCall", value: args[0], fallback: args[1] }),
        { requireAccess: false }
      );
    }

    if (rootIdent === "Math") {
      return parseMathCall();
    }

    if (rootIdent === "$trigger") {
      return parsePostfixChain(makeNode({ type: "TriggerRoot" }), { requireAccess: false });
    }
    if (rootIdent === "$json") {
      return parsePostfixChain(makeNode({ type: "JsonRoot" }), { requireAccess: false });
    }
    if (rootIdent === "$input") {
      return parseInputRoot();
    }
    if (rootIdent === "$node") {
      if (inner[pos] !== "[") {
        throw syntaxError(`Expected "[" after $node in expression ${rawToken}`, {
          nodeId,
          expression: rawToken,
        });
      }
      pos += 1;
      const targetNodeId = readQuotedString({
        allowEmpty: false,
        allowControlEscapes: false,
        label: "node id inside $node[...]",
      });
      if (inner[pos] !== "]") {
        throw syntaxError(`Expected "]" after node id in expression ${rawToken}`, {
          nodeId,
          expression: rawToken,
        });
      }
      pos += 1;
      if (inner[pos] !== ".") {
        throw syntaxError(`Expected ".json.<field>" after $node["${targetNodeId}"] in expression ${rawToken}`, {
          nodeId,
          expression: rawToken,
        });
      }
      pos += 1;
      const channelIdent = readIdent();
      if (channelIdent !== "json") {
        throw syntaxError(
          `Expected ".json.<field>" after $node["${targetNodeId}"] (got ".${channelIdent || ""}") in expression ${rawToken}`,
          { nodeId, expression: rawToken }
        );
      }
      return parsePostfixChain(makeNode({ type: "NodeJsonRoot", nodeId: targetNodeId }), { requireAccess: false });
    }

    throw new FlowValidationError(
      `Disallowed expression root "${rootIdent}" in ${rawToken}; allowed roots are $trigger, $json, $node["<nodeId>"].json, $input, $itemIndex, $now, $today, $ifEmpty, and Math`,
      {
        code: "EXPRESSION_DISALLOWED_ROOT",
        nodeId,
        context: { root: rootIdent, expression: rawToken },
      }
    );
  };

  const parseUnary = () => {
    skipWs();
    if (pos + 1 < len && ((inner[pos] === "+" && inner[pos + 1] === "+") || (inner[pos] === "-" && inner[pos + 1] === "-"))) {
      throw syntaxError(`Increment/decrement operator "${inner.slice(pos, pos + 2)}" is not supported in expression ${rawToken}`, {
        nodeId,
        expression: rawToken,
      });
    }
    if (pos < len && (inner[pos] === "!" || inner[pos] === "-" || inner[pos] === "+")) {
      const operator = inner[pos];
      pos += 1;
      const argument = withNesting(() => parseUnary());
      return makeNode({ type: "Unary", operator, argument });
    }
    return parsePostfix();
  };

  const parseMultiplicative = () => {
    let left = parseUnary();
    while (true) {
      skipWs();
      if (pos >= len) break;
      const ch = inner[pos];
      if (ch === "*") {
        if (pos + 1 < len && inner[pos + 1] === "*") {
          throw syntaxError(`Exponentiation operator "**" is not supported in expression ${rawToken}`, {
            nodeId,
            expression: rawToken,
          });
        }
        pos += 1;
        const right = parseUnary();
        left = makeNode({ type: "Binary", operator: "*", left, right });
        continue;
      }
      if (ch === "/" || ch === "%") {
        pos += 1;
        const right = parseUnary();
        left = makeNode({ type: "Binary", operator: ch, left, right });
        continue;
      }
      break;
    }
    return left;
  };

  const parseAdditive = () => {
    let left = parseMultiplicative();
    while (true) {
      skipWs();
      if (pos >= len) break;
      const ch = inner[pos];
      if (ch === "+" || ch === "-") {
        if (pos + 1 < len && inner[pos + 1] === ch) {
          throw syntaxError(`Operator "${ch}${ch}" is not supported in expression ${rawToken}`, {
            nodeId,
            expression: rawToken,
          });
        }
        pos += 1;
        const right = parseMultiplicative();
        left = makeNode({ type: "Binary", operator: ch, left, right });
        continue;
      }
      break;
    }
    return left;
  };

  const parseRelational = () => {
    let left = parseAdditive();
    while (true) {
      skipWs();
      if (pos >= len) break;
      const ch = inner[pos];
      if (ch === "<" || ch === ">") {
        let operator = ch;
        if (pos + 1 < len && inner[pos + 1] === "=") {
          operator = `${ch}=`;
          pos += 2;
        } else {
          pos += 1;
        }
        const right = parseAdditive();
        left = makeNode({ type: "Binary", operator, left, right });
        continue;
      }
      break;
    }
    return left;
  };

  const parseEquality = () => {
    let left = parseRelational();
    while (true) {
      skipWs();
      if (pos + 1 >= len) break;
      if (inner[pos] === "=" && inner[pos + 1] === "=") {
        if (pos + 2 < len && inner[pos + 2] === "=") {
          pos += 3;
          const right = parseRelational();
          left = makeNode({ type: "Binary", operator: "===", left, right });
        } else {
          pos += 2;
          const right = parseRelational();
          left = makeNode({ type: "Binary", operator: "==", left, right });
        }
        continue;
      }
      if (inner[pos] === "!" && inner[pos + 1] === "=") {
        if (pos + 2 < len && inner[pos + 2] === "=") {
          pos += 3;
          const right = parseRelational();
          left = makeNode({ type: "Binary", operator: "!==", left, right });
        } else {
          pos += 2;
          const right = parseRelational();
          left = makeNode({ type: "Binary", operator: "!=", left, right });
        }
        continue;
      }
      break;
    }
    return left;
  };

  const parseNullishOrLogical = () => {
    const left = parseEquality();
    skipWs();

    if (pos + 1 < len && inner[pos] === "?" && inner[pos + 1] === "?") {
      const operands = [left];
      while (pos + 1 < len && inner[pos] === "?" && inner[pos + 1] === "?") {
        pos += 2;
        if (operands.length >= MAX_COALESCE_OPERANDS) {
          throw syntaxError(
            `Expression ${rawToken} exceeds maximum ?? fallback chain length (${MAX_COALESCE_OPERANDS})`,
            { nodeId, expression: rawToken }
          );
        }
        operands.push(parseEquality());
        skipWs();
      }
      if (
        pos + 1 < len &&
        ((inner[pos] === "&" && inner[pos + 1] === "&") ||
          (inner[pos] === "|" && inner[pos + 1] === "|"))
      ) {
        throw syntaxError(
          `Cannot mix "??" with "&&" or "||" without parentheses in expression ${rawToken}`,
          { nodeId, expression: rawToken }
        );
      }
      return makeNode({ type: "Coalesce", operands });
    }

    if (
      pos + 1 < len &&
      ((inner[pos] === "&" && inner[pos + 1] === "&") ||
        (inner[pos] === "|" && inner[pos + 1] === "|"))
    ) {
      let currentAnd = left;
      while (pos + 1 < len && inner[pos] === "&" && inner[pos + 1] === "&") {
        pos += 2;
        const rhs = parseEquality();
        currentAnd = makeNode({ type: "Binary", operator: "&&", left: currentAnd, right: rhs });
        skipWs();
      }
      let currentOr = currentAnd;
      while (pos + 1 < len && inner[pos] === "|" && inner[pos + 1] === "|") {
        pos += 2;
        let rhsAnd = parseEquality();
        skipWs();
        while (pos + 1 < len && inner[pos] === "&" && inner[pos + 1] === "&") {
          pos += 2;
          const nextRhs = parseEquality();
          rhsAnd = makeNode({ type: "Binary", operator: "&&", left: rhsAnd, right: nextRhs });
          skipWs();
        }
        currentOr = makeNode({ type: "Binary", operator: "||", left: currentOr, right: rhsAnd });
      }
      if (pos + 1 < len && inner[pos] === "?" && inner[pos + 1] === "?") {
        throw syntaxError(
          `Cannot mix "??" with "&&" or "||" without parentheses in expression ${rawToken}`,
          { nodeId, expression: rawToken }
        );
      }
      return currentOr;
    }

    return left;
  };

  const parseTernary = () => {
    const cond = parseNullishOrLogical();
    skipWs();
    if (pos < len && inner[pos] === "?" && inner[pos + 1] !== "?") {
      pos += 1;
      const consequent = withNesting(() => parseTernary());
      skipWs();
      if (pos >= len || inner[pos] !== ":") {
        throw syntaxError(`Expected ":" in ternary expression ${rawToken}`, {
          nodeId,
          expression: rawToken,
        });
      }
      pos += 1;
      const alternate = withNesting(() => parseTernary());
      return makeNode({ type: "Ternary", test: cond, consequent, alternate });
    }
    return cond;
  };

  const ast = parseTernary();
  skipWs();
  if (pos < len) {
    throw syntaxError(
      `Unexpected token "${inner.slice(pos).trim()}" in expression ${rawToken}`,
      { nodeId, expression: rawToken }
    );
  }

  return ast;
}

export function tokenizeTemplate(str, nodeId = null) {
  const segments = [];
  const pushSegment = (segment) => {
    segments.push(segment);
    if (segments.length > MAX_TEMPLATE_SEGMENTS) {
      throw new FlowValidationError(
        `Template exceeds maximum allowed segment count of ${MAX_TEMPLATE_SEGMENTS}`,
        {
          code: "EXPRESSION_LIMIT_EXCEEDED",
          nodeId,
          context: { maxSegments: MAX_TEMPLATE_SEGMENTS },
        }
      );
    }
  };
  let cursor = 0;
  let literalStart = 0;
  const len = str.length;

  while (cursor < len) {
    if (str[cursor] === "}" && str[cursor + 1] === "}") {
      throw syntaxError(`Unmatched closing delimiter "}}" in template`, { nodeId });
    }

    if (str[cursor] === "{" && str[cursor + 1] === "{") {
      if (cursor > literalStart) {
        pushSegment({ kind: "literal", value: str.slice(literalStart, cursor) });
      }

      const openIdx = cursor;
      cursor += 2;
      let quote = null;
      let closeIdx = -1;

      while (cursor < len) {
        const ch = str[cursor];
        if (quote) {
          if (ch === "\\") {
            cursor += 2;
            continue;
          }
          if (ch === quote) {
            quote = null;
          }
          cursor += 1;
          continue;
        }

        if (ch === '"' || ch === "'") {
          quote = ch;
          cursor += 1;
          continue;
        }
        if (ch === "{" && str[cursor + 1] === "{") {
          throw syntaxError(`Nested "{{" delimiter is not allowed inside an expression`, { nodeId });
        }
        if (ch === "}" && str[cursor + 1] === "}") {
          closeIdx = cursor;
          break;
        }
        cursor += 1;
      }

      if (closeIdx === -1) {
        throw syntaxError(`Unclosed expression delimiter "{{" in template`, { nodeId });
      }

      const rawToken = str.slice(openIdx, closeIdx + 2);
      const byteLen = Buffer.byteLength(rawToken, "utf8");
      if (byteLen > MAX_EXPRESSION_BYTES) {
        throw new FlowValidationError(
          `Expression exceeds maximum allowed length of ${MAX_EXPRESSION_BYTES} UTF-8 bytes (got ${byteLen})`,
          {
            code: "EXPRESSION_LIMIT_EXCEEDED",
            nodeId,
            context: { maxBytes: MAX_EXPRESSION_BYTES, actualBytes: byteLen },
          }
        );
      }

      const inner = str.slice(openIdx + 2, closeIdx);
      const ast = parseExpressionAst(inner, rawToken, nodeId);
      pushSegment({ kind: "expr", raw: rawToken, ast });

      cursor = closeIdx + 2;
      literalStart = cursor;
      continue;
    }

    cursor += 1;
  }

  if (literalStart < len) {
    pushSegment({ kind: "literal", value: str.slice(literalStart) });
  }

  const isStandalone = segments.length === 1 && segments[0].kind === "expr";
  return { segments, isStandalone };
}

export function getReferencedNodeIds(ast, out = []) {
  if (!ast || typeof ast !== "object") return out;
  if (ast.type === "Ternary") {
    getReferencedNodeIds(ast.test, out);
    getReferencedNodeIds(ast.consequent, out);
    getReferencedNodeIds(ast.alternate, out);
    return out;
  }
  if (ast.type === "Coalesce" && Array.isArray(ast.operands)) {
    for (const operand of ast.operands) {
      getReferencedNodeIds(operand, out);
    }
    return out;
  }
  if (ast.type === "Binary") {
    getReferencedNodeIds(ast.left, out);
    getReferencedNodeIds(ast.right, out);
    return out;
  }
  if (ast.type === "Unary") {
    return getReferencedNodeIds(ast.argument, out);
  }
  if (ast.type === "MethodCall") {
    getReferencedNodeIds(ast.receiver, out);
    if (Array.isArray(ast.args)) {
      for (const arg of ast.args) {
        getReferencedNodeIds(arg, out);
      }
    }
    return out;
  }
  if (ast.type === "MathCall" && Array.isArray(ast.args)) {
    for (const arg of ast.args) {
      getReferencedNodeIds(arg, out);
    }
    return out;
  }
  if (ast.type === "IfEmptyCall") {
    getReferencedNodeIds(ast.value, out);
    getReferencedNodeIds(ast.fallback, out);
    return out;
  }
  if (ast.type === "MemberAccess" || ast.type === "IndexAccess") {
    return getReferencedNodeIds(ast.object, out);
  }
  if (ast.type === "NodeJsonRoot" && typeof ast.nodeId === "string") {
    if (!out.includes(ast.nodeId)) {
      out.push(ast.nodeId);
    }
  }
  return out;
}

export function getReferencedNodeId(ast) {
  const ids = getReferencedNodeIds(ast, []);
  return ids.length > 0 ? ids[0] : null;
}

function walkCollectParamExpressions(value, { nodeId, depth, out, stack, completed }) {
  if (depth > MAX_PARAMS_NESTING_DEPTH) {
    throw new FlowValidationError(`Node parameters exceed maximum nesting depth of ${MAX_PARAMS_NESTING_DEPTH}`, {
      code: "EXPRESSION_DEPTH_EXCEEDED",
      nodeId,
    });
  }

  if (typeof value === "string") {
    if (!value.includes("{{") && !value.includes("}}")) {
      return { height: 0, sawCycle: false };
    }
    const { segments } = tokenizeTemplate(value, nodeId);
    for (const seg of segments) {
      if (seg.kind === "expr") {
        const referencedNodeIds = getReferencedNodeIds(seg.ast, []);
        if (referencedNodeIds.length === 0) {
          out.push({
            raw: seg.raw,
            ast: seg.ast,
            referencedNodeId: null,
          });
        } else {
          for (const referencedNodeId of referencedNodeIds) {
            out.push({
              raw: seg.raw,
              ast: seg.ast,
              referencedNodeId,
            });
          }
        }
      }
    }
    return { height: 0, sawCycle: false };
  }

  if (value === null || typeof value !== "object") {
    return { height: 0, sawCycle: false };
  }

  if (stack.has(value)) {
    return { height: 0, sawCycle: true };
  }

  if (completed.has(value)) {
    const cachedHeight = completed.get(value);
    if (depth + cachedHeight > MAX_PARAMS_NESTING_DEPTH) {
      throw new FlowValidationError(`Node parameters exceed maximum nesting depth of ${MAX_PARAMS_NESTING_DEPTH}`, {
        code: "EXPRESSION_DEPTH_EXCEEDED",
        nodeId,
      });
    }
    return { height: cachedHeight, sawCycle: false };
  }

  stack.add(value);
  try {
    let maxHeight = 0;
    let sawCycle = false;

    if (Array.isArray(value)) {
      for (const item of value) {
        const res = walkCollectParamExpressions(item, { nodeId, depth: depth + 1, out, stack, completed });
        if (res.sawCycle) sawCycle = true;
        if (1 + res.height > maxHeight) maxHeight = 1 + res.height;
      }
    } else if (isPlainObject(value)) {
      for (const child of Object.values(value)) {
        const res = walkCollectParamExpressions(child, { nodeId, depth: depth + 1, out, stack, completed });
        if (res.sawCycle) sawCycle = true;
        if (1 + res.height > maxHeight) maxHeight = 1 + res.height;
      }
    }

    if (!sawCycle) {
      completed.set(value, maxHeight);
    }
    return { height: maxHeight, sawCycle };
  } finally {
    stack.delete(value);
  }
}

export function collectParamExpressions(value, { nodeId = null, depth = 0, out = [] } = {}) {
  walkCollectParamExpressions(value, {
    nodeId,
    depth,
    out,
    stack: new Set(),
    completed: new Map(),
  });
  return out;
}

function getAllInputItems(evalCtx) {
  if (Array.isArray(evalCtx.allInputItems)) {
    return evalCtx.allInputItems;
  }
  return evalCtx.json !== undefined ? [{ json: evalCtx.json }] : [];
}

function resolveNowMs(evalCtx) {
  return typeof evalCtx.nowMs === "number" && Number.isFinite(evalCtx.nowMs) ? evalCtx.nowMs : Date.now();
}

function evaluateMethodCall(receiver, method, args, evalCtx) {
  if ((receiver === undefined || receiver === null) && evalCtx.allowMissingValues === true) {
    return undefined;
  }

  if (typeof receiver === "string") {
    if (method === "trim") return receiver.trim();
    if (method === "toLowerCase") return receiver.toLowerCase();
    if (method === "toUpperCase") return receiver.toUpperCase();
    if (method === "includes") {
      if (typeof args[0] !== "string") {
        throw evalError(`String.includes() requires a string argument in expression ${evalCtx.rawToken}`, evalCtx);
      }
      return receiver.includes(args[0]);
    }
    if (method === "startsWith") {
      if (typeof args[0] !== "string") {
        throw evalError(`String.startsWith() requires a string argument in expression ${evalCtx.rawToken}`, evalCtx);
      }
      return receiver.startsWith(args[0]);
    }
    if (method === "endsWith") {
      if (typeof args[0] !== "string") {
        throw evalError(`String.endsWith() requires a string argument in expression ${evalCtx.rawToken}`, evalCtx);
      }
      return receiver.endsWith(args[0]);
    }
    if (method === "slice") {
      const start = args[0];
      if (!Number.isSafeInteger(start)) {
        throw evalError(`String.slice() start index must be an integer in expression ${evalCtx.rawToken}`, evalCtx);
      }
      if (args.length === 2) {
        const end = args[1];
        if (!Number.isSafeInteger(end)) {
          throw evalError(`String.slice() end index must be an integer in expression ${evalCtx.rawToken}`, evalCtx);
        }
        return receiver.slice(start, end);
      }
      return receiver.slice(start);
    }
    if (method === "split") {
      const sep = args[0];
      if (typeof sep !== "string") {
        throw evalError(`String.split() separator must be a string in expression ${evalCtx.rawToken}`, evalCtx);
      }
      const parts = receiver.split(sep, MAX_SPLIT_PARTS + 1);
      if (parts.length > MAX_SPLIT_PARTS) {
        throw limitError(
          `String.split() exceeds maximum allowed part count of ${MAX_SPLIT_PARTS} in expression ${evalCtx.rawToken}`,
          evalCtx,
          { maxParts: MAX_SPLIT_PARTS }
        );
      }
      return parts;
    }
    if (method === "replaceAll") {
      const search = args[0];
      const repl = args[1];
      if (typeof search !== "string" || typeof repl !== "string") {
        throw evalError(`String.replaceAll() requires string arguments in expression ${evalCtx.rawToken}`, evalCtx);
      }
      if (search.length === 0) {
        throw evalError(`String.replaceAll() search string must not be empty in expression ${evalCtx.rawToken}`, evalCtx);
      }
      // Count matches BEFORE allocating to defend against string amplification bombs.
      let matchCount = 0;
      let searchPos = 0;
      while (true) {
        const found = receiver.indexOf(search, searchPos);
        if (found === -1) break;
        matchCount += 1;
        searchPos = found + search.length;
      }
      const baseBytes = Buffer.byteLength(receiver, "utf8");
      const searchBytes = Buffer.byteLength(search, "utf8");
      const replBytes = Buffer.byteLength(repl, "utf8");
      const projectedBytes = baseBytes + matchCount * (replBytes - searchBytes);
      if (projectedBytes > MAX_EXPR_STRING_BYTES) {
        throw limitError(
          `String.replaceAll() output would exceed maximum allowed length of ${MAX_EXPR_STRING_BYTES} UTF-8 bytes in expression ${evalCtx.rawToken}`,
          evalCtx,
          { maxBytes: MAX_EXPR_STRING_BYTES, projectedBytes }
        );
      }
      // Pass a function replacement so `$'`, `` $` ``, `$&`, and `$$` are NEVER expanded (prevents O(N^2) bombs).
      return receiver.replaceAll(search, () => repl);
    }
    if (method === "toNumber") {
      const trimmed = receiver.trim();
      if (trimmed.length === 0) {
        throw evalError(`String.toNumber() cannot parse empty string in expression ${evalCtx.rawToken}`, evalCtx);
      }
      const parsed = Number(trimmed);
      if (!Number.isFinite(parsed)) {
        throw evalError(`String.toNumber() cannot parse "${receiver}" as a finite number in expression ${evalCtx.rawToken}`, evalCtx);
      }
      return normalizeZero(parsed);
    }
    throw evalError(`Method ".${method}()" is not valid on string receiver in expression ${evalCtx.rawToken}`, evalCtx);
  }

  if (typeof receiver === "number") {
    assertFiniteNumber(receiver, `Method ".${method}()" receiver`, evalCtx);
    if (method === "round") {
      if (args.length === 0) {
        return normalizeZero(Math.round(receiver));
      }
      const decimals = args[0];
      if (!Number.isInteger(decimals) || decimals < 0 || decimals > 10) {
        throw evalError(
          `Number.round() decimals must be an integer between 0 and 10 in expression ${evalCtx.rawToken}`,
          evalCtx
        );
      }
      if (decimals === 0) {
        return normalizeZero(Math.round(receiver));
      }
      const factor = 10 ** decimals;
      const scaled = receiver * factor;
      if (!Number.isFinite(scaled)) {
        throw evalError(`Number.round() overflow in expression ${evalCtx.rawToken}`, evalCtx);
      }
      return normalizeZero(Math.round(scaled) / factor);
    }
    if (method === "floor") return normalizeZero(Math.floor(receiver));
    if (method === "ceil") return normalizeZero(Math.ceil(receiver));
    if (method === "abs") return normalizeZero(Math.abs(receiver));
    if (method === "toNumber") return normalizeZero(receiver);
    throw evalError(`Method ".${method}()" is not valid on number receiver in expression ${evalCtx.rawToken}`, evalCtx);
  }

  if (Array.isArray(receiver)) {
    if (method === "first") {
      if (receiver.length === 0 || receiver[0] === undefined) {
        if (evalCtx.allowMissingValues === true) return undefined;
        throw new FlowValidationError(
          `Unresolved expression ${evalCtx.rawToken}: Array.first() called on empty array`,
          {
            code: "EXPRESSION_VALUE_MISSING",
            nodeId: evalCtx.nodeId,
            context: { expression: evalCtx.rawToken },
          }
        );
      }
      return receiver[0];
    }
    if (method === "last") {
      if (receiver.length === 0 || receiver[receiver.length - 1] === undefined) {
        if (evalCtx.allowMissingValues === true) return undefined;
        throw new FlowValidationError(
          `Unresolved expression ${evalCtx.rawToken}: Array.last() called on empty array`,
          {
            code: "EXPRESSION_VALUE_MISSING",
            nodeId: evalCtx.nodeId,
            context: { expression: evalCtx.rawToken },
          }
        );
      }
      return receiver[receiver.length - 1];
    }
    if (method === "join") {
      const sep = args.length === 0 ? "," : args[0];
      if (typeof sep !== "string") {
        throw evalError(`Array.join() separator must be a string in expression ${evalCtx.rawToken}`, evalCtx);
      }
      const sepBytes = Buffer.byteLength(sep, "utf8");
      let totalBytes = 0;
      const parts = [];
      for (let i = 0; i < receiver.length; i += 1) {
        if (i > 0) {
          totalBytes += sepBytes;
          if (totalBytes > MAX_EXPR_STRING_BYTES) {
            throw limitError(
              `Array.join() output exceeds maximum allowed length of ${MAX_EXPR_STRING_BYTES} UTF-8 bytes in expression ${evalCtx.rawToken}`,
              evalCtx,
              { maxBytes: MAX_EXPR_STRING_BYTES }
            );
          }
        }
        const el = receiver[i];
        const part =
          el === null || el === undefined ? "" : typeof el === "object" ? JSON.stringify(el) : String(el);
        totalBytes += Buffer.byteLength(part, "utf8");
        if (totalBytes > MAX_EXPR_STRING_BYTES) {
          throw limitError(
            `Array.join() output exceeds maximum allowed length of ${MAX_EXPR_STRING_BYTES} UTF-8 bytes in expression ${evalCtx.rawToken}`,
            evalCtx,
            { maxBytes: MAX_EXPR_STRING_BYTES }
          );
        }
        parts.push(part);
      }
      return parts.join(sep);
    }
    if (method === "slice") {
      const start = args[0];
      if (!Number.isSafeInteger(start)) {
        throw evalError(`Array.slice() start index must be an integer in expression ${evalCtx.rawToken}`, evalCtx);
      }
      if (args.length === 2) {
        const end = args[1];
        if (!Number.isSafeInteger(end)) {
          throw evalError(`Array.slice() end index must be an integer in expression ${evalCtx.rawToken}`, evalCtx);
        }
        return receiver.slice(start, end);
      }
      return receiver.slice(start);
    }
    if (method === "includes") {
      return receiver.includes(args[0]);
    }
    if (method === "compact") {
      return receiver.filter((el) => el !== null && el !== undefined && el !== "");
    }
    throw evalError(`Method ".${method}()" is not valid on array receiver in expression ${evalCtx.rawToken}`, evalCtx);
  }

  throw evalError(
    `Method ".${method}()" cannot be called on ${receiver === null ? "null" : typeof receiver} in expression ${evalCtx.rawToken}`,
    evalCtx
  );
}

function requireDefinedRoot(val, evalCtx) {
  if (val === undefined && evalCtx.allowMissingValues !== true) {
    throw new FlowValidationError(
      `Unresolved expression ${evalCtx.rawToken}: root value is undefined`,
      {
        code: "EXPRESSION_VALUE_MISSING",
        nodeId: evalCtx.nodeId,
        context: { expression: evalCtx.rawToken },
      }
    );
  }
  return val;
}

function evaluateAst(ast, evalCtx) {
  if (ast.type === "Literal") {
    return ast.value;
  }
  if (ast.type === "Ternary") {
    const cond = evaluateAst(ast.test, evalCtx);
    return Boolean(cond) ? evaluateAst(ast.consequent, evalCtx) : evaluateAst(ast.alternate, evalCtx);
  }
  if (ast.type === "Coalesce") {
    const lastIdx = ast.operands.length - 1;
    for (let i = 0; i < lastIdx; i += 1) {
      const candidate = evaluateAst(ast.operands[i], {
        ...evalCtx,
        allowMissingValues: true,
      });
      if (candidate !== undefined && candidate !== null) {
        return candidate;
      }
    }
    return evaluateAst(ast.operands[lastIdx], evalCtx);
  }
  if (ast.type === "IfEmptyCall") {
    const candidate = evaluateAst(ast.value, {
      ...evalCtx,
      allowMissingValues: true,
    });
    if (!isEmptyHelperValue(candidate)) {
      return candidate;
    }
    return evaluateAst(ast.fallback, evalCtx);
  }
  if (ast.type === "Unary") {
    const val = evaluateAst(ast.argument, evalCtx);
    if (ast.operator === "!") {
      return !Boolean(val);
    }
    const num = assertFiniteNumber(val, `Unary "${ast.operator}"`, evalCtx);
    return ast.operator === "-" ? normalizeZero(-num) : normalizeZero(num);
  }
  if (ast.type === "Binary") {
    const op = ast.operator;
    if (op === "||") {
      const left = evaluateAst(ast.left, evalCtx);
      return Boolean(left) ? left : evaluateAst(ast.right, evalCtx);
    }
    if (op === "&&") {
      const left = evaluateAst(ast.left, evalCtx);
      return !Boolean(left) ? left : evaluateAst(ast.right, evalCtx);
    }

    const left = evaluateAst(ast.left, evalCtx);
    const right = evaluateAst(ast.right, evalCtx);

    if (op === "===") return left === right;
    if (op === "!==") return left !== right;
    if (op === "==" || op === "!=") {
      const leftIsObj = left !== null && typeof left === "object";
      const rightIsObj = right !== null && typeof right === "object";
      // eslint-disable-next-line eqeqeq
      const eq = leftIsObj || rightIsObj ? left === right : left == right;
      return op === "==" ? eq : !eq;
    }

    if (op === "<" || op === "<=" || op === ">" || op === ">=") {
      const bothNum =
        typeof left === "number" &&
        Number.isFinite(left) &&
        typeof right === "number" &&
        Number.isFinite(right);
      const bothStr = typeof left === "string" && typeof right === "string";
      if (!bothNum && !bothStr) {
        throw evalError(
          `Operator "${op}" requires two finite numbers or two strings in expression ${evalCtx.rawToken}`,
          evalCtx
        );
      }
      if (op === "<") return left < right;
      if (op === "<=") return left <= right;
      if (op === ">") return left > right;
      return left >= right;
    }

    if (op === "+") {
      if (typeof left === "number" && typeof right === "number") {
        assertFiniteNumber(left, 'Operator "+"', evalCtx);
        assertFiniteNumber(right, 'Operator "+"', evalCtx);
        const sum = left + right;
        if (!Number.isFinite(sum)) {
          throw evalError(`Numeric overflow in "+" of expression ${evalCtx.rawToken}`, evalCtx);
        }
        return normalizeZero(sum);
      }
      if (typeof left === "string" || typeof right === "string") {
        if ((left !== null && typeof left === "object") || (right !== null && typeof right === "object")) {
          throw evalError(
            `Cannot concatenate object or array with string in expression ${evalCtx.rawToken}`,
            evalCtx
          );
        }
        if (typeof left === "number" && !Number.isFinite(left)) {
          throw evalError(`Cannot concatenate non-finite number in expression ${evalCtx.rawToken}`, evalCtx);
        }
        if (typeof right === "number" && !Number.isFinite(right)) {
          throw evalError(`Cannot concatenate non-finite number in expression ${evalCtx.rawToken}`, evalCtx);
        }
        const leftStr = String(left);
        const rightStr = String(right);
        const totalBytes = Buffer.byteLength(leftStr, "utf8") + Buffer.byteLength(rightStr, "utf8");
        if (totalBytes > MAX_EXPR_STRING_BYTES) {
          throw limitError(
            `String concatenation exceeds maximum allowed length of ${MAX_EXPR_STRING_BYTES} UTF-8 bytes in expression ${evalCtx.rawToken}`,
            evalCtx,
            { maxBytes: MAX_EXPR_STRING_BYTES, actualBytes: totalBytes }
          );
        }
        return leftStr + rightStr;
      }
      throw evalError(
        `Operator "+" requires two finite numbers or string concatenation with primitives in expression ${evalCtx.rawToken}`,
        evalCtx
      );
    }

    // Arithmetic: -, *, /, %
    const leftNum = assertFiniteNumber(left, `Operator "${op}"`, evalCtx);
    const rightNum = assertFiniteNumber(right, `Operator "${op}"`, evalCtx);
    if ((op === "/" || op === "%") && rightNum === 0) {
      throw evalError(`Division or modulo by zero in expression ${evalCtx.rawToken}`, evalCtx);
    }
    let result;
    if (op === "-") result = leftNum - rightNum;
    else if (op === "*") result = leftNum * rightNum;
    else if (op === "/") result = leftNum / rightNum;
    else result = leftNum % rightNum;

    if (!Number.isFinite(result)) {
      throw evalError(`Non-finite numeric result in "${op}" of expression ${evalCtx.rawToken}`, evalCtx);
    }
    return normalizeZero(result);
  }
  if (ast.type === "MathCall") {
    const nums = ast.args.map((arg) =>
      assertFiniteNumber(evaluateAst(arg, evalCtx), `Math.${ast.method}() argument`, evalCtx)
    );
    let result;
    if (ast.method === "round") result = Math.round(nums[0]);
    else if (ast.method === "floor") result = Math.floor(nums[0]);
    else if (ast.method === "ceil") result = Math.ceil(nums[0]);
    else if (ast.method === "abs") result = Math.abs(nums[0]);
    else if (ast.method === "min") result = Math.min(...nums);
    else if (ast.method === "max") result = Math.max(...nums);
    else throw evalError(`Unsupported Math method "${ast.method}"`, evalCtx);

    assertFiniteNumber(result, `Math.${ast.method}() result`, evalCtx);
    return normalizeZero(result);
  }
  if (ast.type === "MethodCall") {
    const receiver = evaluateAst(ast.receiver, evalCtx);
    const args = ast.args.map((arg) => evaluateAst(arg, evalCtx));
    return evaluateMethodCall(receiver, ast.method, args, evalCtx);
  }
  if (ast.type === "ItemIndexRoot") {
    return Number.isInteger(evalCtx.itemIndex) && evalCtx.itemIndex >= 0 ? evalCtx.itemIndex : 0;
  }
  if (ast.type === "NowRoot") {
    return new Date(resolveNowMs(evalCtx)).toISOString();
  }
  if (ast.type === "TodayRoot") {
    return `${new Date(resolveNowMs(evalCtx)).toISOString().slice(0, 10)}T00:00:00.000Z`;
  }
  if (ast.type === "InputLengthRoot") {
    return getAllInputItems(evalCtx).length;
  }
  if (ast.type === "InputItemJsonRoot") {
    return requireDefinedRoot(evalCtx.json, evalCtx);
  }
  if (ast.type === "InputFirstJsonRoot") {
    const all = getAllInputItems(evalCtx);
    return requireDefinedRoot(all.length > 0 ? all[0]?.json : undefined, evalCtx);
  }
  if (ast.type === "InputLastJsonRoot") {
    const all = getAllInputItems(evalCtx);
    return requireDefinedRoot(all.length > 0 ? all[all.length - 1]?.json : undefined, evalCtx);
  }
  if (ast.type === "InputAllItemJsonRoot") {
    const all = getAllInputItems(evalCtx);
    return requireDefinedRoot(ast.index < all.length ? all[ast.index]?.json : undefined, evalCtx);
  }
  if (ast.type === "TriggerRoot") {
    return requireDefinedRoot(evalCtx.trigger, evalCtx);
  }
  if (ast.type === "JsonRoot") {
    return requireDefinedRoot(evalCtx.json, evalCtx);
  }
  if (ast.type === "NodeJsonRoot") {
    let resolved;
    if (typeof evalCtx.resolveNodeItemJson === "function") {
      resolved = evalCtx.resolveNodeItemJson(ast.nodeId);
    } else {
      const items = evalCtx.runData?.get(ast.nodeId);
      if (!Array.isArray(items) || items.length === 0) {
        resolved = undefined;
      } else {
        const idx = Number.isInteger(evalCtx.itemIndex) && evalCtx.itemIndex >= 0 ? evalCtx.itemIndex : 0;
        resolved = idx < items.length ? items[idx]?.json : items[0]?.json;
      }
    }
    return requireDefinedRoot(resolved, evalCtx);
  }
  if (ast.type === "IndexAccess") {
    const parent = evaluateAst(ast.object, evalCtx);
    if (Array.isArray(parent)) {
      if (ast.index >= 0 && ast.index < parent.length && HAS_OWN.call(parent, ast.index)) {
        const val = parent[ast.index];
        if (val !== undefined) return val;
      }
      if (evalCtx.allowMissingValues === true) {
        return undefined;
      }
      throw new FlowValidationError(
        `Unresolved expression ${evalCtx.rawToken}: array index ${ast.index} is out of bounds or undefined`,
        {
          code: "EXPRESSION_VALUE_MISSING",
          nodeId: evalCtx.nodeId,
          context: { expression: evalCtx.rawToken, index: ast.index },
        }
      );
    }

    if (ast.notation === "dot" && isPlainObject(parent)) {
      const key = String(ast.index);
      if (HAS_OWN.call(parent, key) && parent[key] !== undefined) {
        return parent[key];
      }
    }

    if (evalCtx.allowMissingValues === true) {
      return undefined;
    }
    throw new FlowValidationError(
      `Unresolved expression ${evalCtx.rawToken}: index ${ast.index} cannot be read from non-array value`,
      {
        code: "EXPRESSION_VALUE_MISSING",
        nodeId: evalCtx.nodeId,
        context: { expression: evalCtx.rawToken, index: ast.index },
      }
    );
  }
  if (ast.type === "MemberAccess") {
    if (FORBIDDEN_PROTOTYPE_KEYS.has(ast.property)) {
      throw new FlowValidationError(
        `Forbidden property "${ast.property}" in expression ${evalCtx.rawToken}`,
        {
          code: "EXPRESSION_FORBIDDEN_KEY",
          nodeId: evalCtx.nodeId,
          context: { property: ast.property, expression: evalCtx.rawToken },
        }
      );
    }

    const parent = evaluateAst(ast.object, evalCtx);
    if (typeof parent === "string" && ast.property === "length") {
      return parent.length;
    }
    if (parent === null || parent === undefined || typeof parent !== "object") {
      if (evalCtx.allowMissingValues === true) {
        return undefined;
      }
      throw new FlowValidationError(
        `Unresolved expression ${evalCtx.rawToken}: missing value at "${ast.property}"`,
        {
          code: "EXPRESSION_VALUE_MISSING",
          nodeId: evalCtx.nodeId,
          context: { expression: evalCtx.rawToken, property: ast.property },
        }
      );
    }

    if (!HAS_OWN.call(parent, ast.property)) {
      if (evalCtx.allowMissingValues === true) {
        return undefined;
      }
      throw new FlowValidationError(
        `Unresolved expression ${evalCtx.rawToken}: property "${ast.property}" does not exist`,
        {
          code: "EXPRESSION_VALUE_MISSING",
          nodeId: evalCtx.nodeId,
          context: { expression: evalCtx.rawToken, property: ast.property },
        }
      );
    }

    const val = parent[ast.property];
    if (val === undefined) {
      if (evalCtx.allowMissingValues === true) {
        return undefined;
      }
      throw new FlowValidationError(
        `Unresolved expression ${evalCtx.rawToken}: property "${ast.property}" is undefined`,
        {
          code: "EXPRESSION_VALUE_MISSING",
          nodeId: evalCtx.nodeId,
          context: { expression: evalCtx.rawToken, property: ast.property },
        }
      );
    }
    return val;
  }

  throw syntaxError(`Unknown AST node type "${ast?.type}"`, { nodeId: evalCtx.nodeId });
}

function interpolateValue(val) {
  if (val === undefined) return "";
  if (typeof val === "string") return val;
  if (val === null) return "null";
  if (typeof val === "object") return JSON.stringify(val);
  return String(val);
}

export function resolveTemplateString(
  str,
  {
    trigger,
    json,
    allInputItems = null,
    itemIndex = 0,
    nowMs = Date.now(),
    runData,
    nodeId = null,
    allowMissingValues = false,
    resolveNodeItemJson = null,
  }
) {
  if (!str.includes("{{") && !str.includes("}}")) {
    return str;
  }

  const { segments, isStandalone } = tokenizeTemplate(str, nodeId);

  if (isStandalone) {
    const seg = segments[0];
    const resolved = evaluateAst(seg.ast, {
      trigger,
      json,
      allInputItems,
      itemIndex,
      nowMs,
      runData,
      rawToken: seg.raw,
      nodeId,
      allowMissingValues,
      resolveNodeItemJson,
    });
    return resolved !== null && typeof resolved === "object" ? structuredClone(resolved) : resolved;
  }

  const parts = [];
  let totalBytes = 0;
  for (const seg of segments) {
    const piece =
      seg.kind === "literal"
        ? seg.value
        : interpolateValue(
            evaluateAst(seg.ast, {
              trigger,
              json,
              allInputItems,
              itemIndex,
              nowMs,
              runData,
              rawToken: seg.raw,
              nodeId,
              allowMissingValues,
              resolveNodeItemJson,
            })
          );
    totalBytes += Buffer.byteLength(piece, "utf8");
    if (totalBytes > MAX_EXPR_STRING_BYTES) {
      throw new FlowValidationError(
        `Interpolated template exceeds maximum allowed length of ${MAX_EXPR_STRING_BYTES} UTF-8 bytes`,
        {
          code: "EXPRESSION_LIMIT_EXCEEDED",
          nodeId,
          context: { maxBytes: MAX_EXPR_STRING_BYTES, actualBytes: totalBytes },
        }
      );
    }
    parts.push(piece);
  }
  return parts.join("");
}

export function resolveNodeParams(value, evalCtx, depth = 0) {
  if (depth > MAX_PARAMS_NESTING_DEPTH) {
    throw new FlowValidationError(`Node parameters exceed maximum nesting depth of ${MAX_PARAMS_NESTING_DEPTH}`, {
      code: "EXPRESSION_DEPTH_EXCEEDED",
      nodeId: evalCtx?.nodeId ?? null,
    });
  }

  if (typeof value === "string") {
    return resolveTemplateString(value, evalCtx);
  }

  if (Array.isArray(value)) {
    return value.map((item) => resolveNodeParams(item, evalCtx, depth + 1));
  }

  if (isPlainObject(value)) {
    const resolved = {};
    for (const [k, v] of Object.entries(value)) {
      setOwnProp(resolved, k, resolveNodeParams(v, evalCtx, depth + 1));
    }
    return resolved;
  }

  if (value !== null && typeof value === "object") {
    try {
      return structuredClone(value);
    } catch {
      return value;
    }
  }

  return value;
}
