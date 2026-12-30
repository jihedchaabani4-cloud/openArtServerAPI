/**
 * Zero-eval Recursive-Descent Expression Parser & Pre-Execution Resolver (Rule R21 compliant).
 *
 * Security invariants (ADR-0021 / ADR-0022):
 * - Zero `eval`, zero `Function`, zero `vm`, zero user regex (zero ReDoS), zero function calls.
 * - Allowed roots:
 *     {{ $trigger.<path> }}
 *     {{ $json.<path> }}
 *     {{ $node["<nodeId>"].json.<path> }}
 *     {{ $input.item.json.<path> }} / {{ $input.first.json.<path> }} / {{ $input.last.json.<path> }}
 *     {{ $input.all[<idx>].json.<path> }} / {{ $input.length }}
 *     {{ $itemIndex }} / {{ $now }} / {{ $today }}
 * - Supports integer array indexing (`items[0]`, `matrix[0][1]`, `items.0`), string `.length`,
 *   inline nullish coalescing (`expr ?? fallback`), and paired-item `$node["id"].json` alignment.
 * - Bounded by MAX_AST_DEPTH (12), MAX_EXPRESSION_BYTES (2048), MAX_COALESCE_OPERANDS (16),
 *   and MAX_PARAMS_NESTING_DEPTH (32).
 * - Blocks prototype-pollution keys and uses `Object.prototype.hasOwnProperty.call` exclusively.
 * - Standalone expressions preserve native JSON types; mixed strings interpolate to strings.
 * - Missing/undefined paths fail immediately with `EXPRESSION_VALUE_MISSING` unless
 *   `allowMissingValues: true` or handled by a `??` fallback.
 */
import { FlowValidationError } from "../errors.js";

export const MAX_EXPRESSION_BYTES = 2048;
export const MAX_AST_DEPTH = 12;
const MAX_COALESCE_OPERANDS = 16;
const MAX_PARAMS_NESTING_DEPTH = 32;

const FORBIDDEN_KEYS = Object.freeze(
  new Set([
    "__proto__",
    "constructor",
    "prototype",
    "__defineGetter__",
    "__lookupGetter__",
    "__defineSetter__",
    "__lookupSetter__",
  ])
);

const HAS_OWN = Object.prototype.hasOwnProperty;

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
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

function parseExpressionAst(inner, rawToken, nodeId = null) {
  let pos = 0;
  const len = inner.length;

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

  const readNumberLiteral = () => {
    const start = pos;
    if (inner[pos] === "-") {
      pos += 1;
    }
    if (pos >= len || !isDigit(inner[pos])) {
      throw syntaxError(`Invalid numeric literal in expression ${rawToken}`, {
        nodeId,
        expression: rawToken,
      });
    }
    while (pos < len && isDigit(inner[pos])) pos += 1;
    if (inner[pos] === ".") {
      pos += 1;
      if (pos >= len || !isDigit(inner[pos])) {
        throw syntaxError(`Invalid decimal literal in expression ${rawToken}`, {
          nodeId,
          expression: rawToken,
        });
      }
      while (pos < len && isDigit(inner[pos])) pos += 1;
    }
    if (pos < len && (isIdentPart(inner[pos]) || inner[pos] === ".")) {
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
    return { type: "Literal", value: parsed };
  };

  const parseAccessChain = (baseAst) => {
    let curr = baseAst;
    let depth = 0;

    while (pos < len && (inner[pos] === "." || inner[pos] === "[")) {
      const nextDepth = depth + 1;
      if (nextDepth > MAX_AST_DEPTH) {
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
          const idx = readNonNegInt("dot index");
          if (pos < len && isIdentPart(inner[pos])) {
            throw syntaxError(`Invalid field identifier after "." in expression ${rawToken}`, {
              nodeId,
              expression: rawToken,
            });
          }
          curr = { type: "IndexAccess", object: curr, index: idx, notation: "dot" };
        } else {
          const field = readIdent();
          if (!field) {
            throw syntaxError(`Expected field identifier after "." in expression ${rawToken}`, {
              nodeId,
              expression: rawToken,
            });
          }
          if (FORBIDDEN_KEYS.has(field)) {
            throw new FlowValidationError(
              `Forbidden property "${field}" in expression ${rawToken}`,
              {
                code: "EXPRESSION_FORBIDDEN_KEY",
                nodeId,
                context: { property: field, expression: rawToken },
              }
            );
          }
          curr = { type: "MemberAccess", object: curr, property: field };
        }
        depth = nextDepth;
        continue;
      }

      // Bracket indexing `[<nonNegInt>]`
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
      curr = { type: "IndexAccess", object: curr, index: idx, notation: "bracket" };
      depth = nextDepth;
    }

    if (depth === 0) {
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
      return { type: "InputLengthRoot" };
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
      return parseAccessChain({ type: rootType });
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
      return parseAccessChain({ type: "InputAllItemJsonRoot", index: idx });
    }
    throw syntaxError(
      `Unsupported $input selector ".${selector || ""}" in expression ${rawToken}; allowed: item, first, last, all[<idx>], length`,
      { nodeId, expression: rawToken }
    );
  };

  const parseOperand = () => {
    skipWs();
    if (pos >= len) {
      throw syntaxError(`Empty expression or missing operand in ${rawToken}`, {
        nodeId,
        expression: rawToken,
      });
    }

    const ch = inner[pos];
    if (ch === '"' || ch === "'") {
      const value = readQuotedString({
        allowEmpty: true,
        allowControlEscapes: true,
        label: "string literal",
      });
      return { type: "Literal", value };
    }
    if (ch === "-" || isDigit(ch)) {
      return readNumberLiteral();
    }

    const rootIdent = readIdent();
    if (!rootIdent) {
      throw syntaxError(`Unexpected token "${inner[pos]}" in expression ${rawToken}`, {
        nodeId,
        expression: rawToken,
      });
    }

    if (rootIdent === "true") return { type: "Literal", value: true };
    if (rootIdent === "false") return { type: "Literal", value: false };
    if (rootIdent === "null") return { type: "Literal", value: null };

    if (rootIdent === "$itemIndex") return { type: "ItemIndexRoot" };
    if (rootIdent === "$now") return { type: "NowRoot" };
    if (rootIdent === "$today") return { type: "TodayRoot" };

    if (rootIdent === "$trigger") {
      return parseAccessChain({ type: "TriggerRoot" });
    }
    if (rootIdent === "$json") {
      return parseAccessChain({ type: "JsonRoot" });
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
      return parseAccessChain({ type: "NodeJsonRoot", nodeId: targetNodeId });
    }

    throw new FlowValidationError(
      `Disallowed expression root "${rootIdent}" in ${rawToken}; allowed roots are $trigger, $json, $node["<nodeId>"].json, $input, $itemIndex, $now, and $today`,
      {
        code: "EXPRESSION_DISALLOWED_ROOT",
        nodeId,
        context: { root: rootIdent, expression: rawToken },
      }
    );
  };

  const firstOperand = parseOperand();
  skipWs();

  let ast = firstOperand;
  if (pos < len && inner[pos] === "?" && inner[pos + 1] === "?") {
    const operands = [firstOperand];
    while (pos < len && inner[pos] === "?" && inner[pos + 1] === "?") {
      pos += 2;
      if (operands.length >= MAX_COALESCE_OPERANDS) {
        throw syntaxError(
          `Expression ${rawToken} exceeds maximum ?? fallback chain length (${MAX_COALESCE_OPERANDS})`,
          { nodeId, expression: rawToken }
        );
      }
      operands.push(parseOperand());
      skipWs();
    }
    ast = { type: "Coalesce", operands };
  }

  skipWs();
  if (pos < len) {
    throw syntaxError(
      `Unexpected token "${inner.slice(pos).trim()}" in expression ${rawToken}; operators and function calls are not supported`,
      { nodeId, expression: rawToken }
    );
  }

  return ast;
}

export function tokenizeTemplate(str, nodeId = null) {
  const segments = [];
  let cursor = 0;
  let literalStart = 0;
  const len = str.length;

  while (cursor < len) {
    if (str[cursor] === "}" && str[cursor + 1] === "}") {
      throw syntaxError(`Unmatched closing delimiter "}}" in template`, { nodeId });
    }

    if (str[cursor] === "{" && str[cursor + 1] === "{") {
      if (cursor > literalStart) {
        segments.push({ kind: "literal", value: str.slice(literalStart, cursor) });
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
      segments.push({ kind: "expr", raw: rawToken, ast });

      cursor = closeIdx + 2;
      literalStart = cursor;
      continue;
    }

    cursor += 1;
  }

  if (literalStart < len) {
    segments.push({ kind: "literal", value: str.slice(literalStart) });
  }

  const isStandalone = segments.length === 1 && segments[0].kind === "expr";
  return { segments, isStandalone };
}

export function getReferencedNodeIds(ast, out = []) {
  if (!ast || typeof ast !== "object") return out;
  if (ast.type === "Coalesce" && Array.isArray(ast.operands)) {
    for (const operand of ast.operands) {
      getReferencedNodeIds(operand, out);
    }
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

export function collectParamExpressions(value, { nodeId = null, depth = 0, out = [] } = {}) {
  if (depth > MAX_PARAMS_NESTING_DEPTH) {
    throw new FlowValidationError(`Node parameters exceed maximum nesting depth of ${MAX_PARAMS_NESTING_DEPTH}`, {
      code: "EXPRESSION_DEPTH_EXCEEDED",
      nodeId,
    });
  }

  if (typeof value === "string") {
    if (!value.includes("{{") && !value.includes("}}")) {
      return out;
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
    return out;
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      collectParamExpressions(item, { nodeId, depth: depth + 1, out });
    }
    return out;
  }

  if (isPlainObject(value)) {
    for (const child of Object.values(value)) {
      collectParamExpressions(child, { nodeId, depth: depth + 1, out });
    }
  }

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

function evaluateAst(ast, evalCtx) {
  if (ast.type === "Literal") {
    return ast.value;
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
    return evalCtx.json;
  }
  if (ast.type === "InputFirstJsonRoot") {
    const all = getAllInputItems(evalCtx);
    return all.length > 0 ? all[0]?.json : undefined;
  }
  if (ast.type === "InputLastJsonRoot") {
    const all = getAllInputItems(evalCtx);
    return all.length > 0 ? all[all.length - 1]?.json : undefined;
  }
  if (ast.type === "InputAllItemJsonRoot") {
    const all = getAllInputItems(evalCtx);
    return ast.index < all.length ? all[ast.index]?.json : undefined;
  }
  if (ast.type === "TriggerRoot") {
    return evalCtx.trigger;
  }
  if (ast.type === "JsonRoot") {
    return evalCtx.json;
  }
  if (ast.type === "NodeJsonRoot") {
    const items = evalCtx.runData?.get(ast.nodeId);
    if (!Array.isArray(items) || items.length === 0) {
      return undefined;
    }
    const idx = Number.isInteger(evalCtx.itemIndex) && evalCtx.itemIndex >= 0 ? evalCtx.itemIndex : 0;
    return idx < items.length ? items[idx]?.json : items[0]?.json;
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
    if (FORBIDDEN_KEYS.has(ast.property)) {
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
    });
    return resolved !== null && typeof resolved === "object" ? structuredClone(resolved) : resolved;
  }

  let output = "";
  for (const seg of segments) {
    if (seg.kind === "literal") {
      output += seg.value;
    } else {
      const val = evaluateAst(seg.ast, {
        trigger,
        json,
        allInputItems,
        itemIndex,
        nowMs,
        runData,
        rawToken: seg.raw,
        nodeId,
        allowMissingValues,
      });
      output += interpolateValue(val);
    }
  }
  return output;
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
      Object.defineProperty(resolved, k, {
        value: resolveNodeParams(v, evalCtx, depth + 1),
        enumerable: true,
        writable: true,
        configurable: true,
      });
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
