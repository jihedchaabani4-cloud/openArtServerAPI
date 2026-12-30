/**
 * Zero-eval Recursive-Descent Expression Parser & Pre-Execution Resolver (Rule R21 compliant).
 *
 * Security invariants (ADR-0021 / ADR-0022):
 * - Zero `eval`, zero `Function`, zero `vm`, zero user regex (zero ReDoS).
 * - Allowed V1 roots ONLY:
 *     {{ $trigger.<field> }}
 *     {{ $json.<field> }}
 *     {{ $node["<nodeId>"].json.<field> }}
 * - Nested dot-field traversal bounded by MAX_AST_DEPTH (12) and MAX_EXPRESSION_BYTES (2048).
 * - Blocks prototype-pollution keys and uses `Object.prototype.hasOwnProperty.call` exclusively.
 * - Standalone expressions preserve native JSON types; mixed strings interpolate to strings.
 * - Missing/undefined paths fail immediately with `EXPRESSION_VALUE_MISSING`.
 */
import { FlowValidationError } from "../errors.js";

export const MAX_EXPRESSION_BYTES = 2048;
export const MAX_AST_DEPTH = 12;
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

function isWs(ch) {
  return ch === " " || ch === "\t" || ch === "\r" || ch === "\n";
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
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return isIdentStart(ch) || (code >= 48 && code <= 57); // 0-9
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

  const readQuotedString = () => {
    const quote = inner[pos];
    if (quote !== '"' && quote !== "'") {
      throw syntaxError(`Expected quoted node id inside $node[...] in expression ${rawToken}`, {
        nodeId,
        expression: rawToken,
      });
    }
    pos += 1;
    let out = "";
    while (pos < len) {
      const ch = inner[pos];
      if (ch === "\r" || ch === "\n") {
        throw syntaxError(`Unescaped newline inside node id literal in expression ${rawToken}`, {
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
        if (escaped !== quote && escaped !== "\\") {
          throw syntaxError(`Unsupported escape sequence "\\${escaped}" in expression ${rawToken}`, {
            nodeId,
            expression: rawToken,
          });
        }
        out += escaped;
        pos += 1;
        continue;
      }
      if (ch === quote) {
        pos += 1;
        if (out.length === 0) {
          throw syntaxError(`Node id in $node[...] must not be empty in expression ${rawToken}`, {
            nodeId,
            expression: rawToken,
          });
        }
        return out;
      }
      out += ch;
      pos += 1;
    }
    throw syntaxError(`Unterminated string literal inside $node[...] in expression ${rawToken}`, {
      nodeId,
      expression: rawToken,
    });
  };

  const parseRoot = () => {
    skipWs();
    if (pos >= len) {
      throw syntaxError(`Empty expression ${rawToken}`, { nodeId, expression: rawToken });
    }

    const rootIdent = readIdent();
    if (!rootIdent) {
      throw syntaxError(`Unexpected token "${inner[pos]}" in expression ${rawToken}`, {
        nodeId,
        expression: rawToken,
      });
    }

    if (rootIdent === "$trigger") {
      return { type: "TriggerRoot" };
    }
    if (rootIdent === "$json") {
      return { type: "JsonRoot" };
    }
    if (rootIdent === "$node") {
      if (inner[pos] !== "[") {
        throw syntaxError(`Expected "[" after $node in expression ${rawToken}`, {
          nodeId,
          expression: rawToken,
        });
      }
      pos += 1;
      const targetNodeId = readQuotedString();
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
      return { type: "NodeJsonRoot", nodeId: targetNodeId };
    }

    throw new FlowValidationError(
      `Disallowed expression root "${rootIdent}" in ${rawToken}; allowed roots are $trigger, $json, and $node["<nodeId>"].json`,
      {
        code: "EXPRESSION_DISALLOWED_ROOT",
        nodeId,
        context: { root: rootIdent, expression: rawToken },
      }
    );
  };

  const parsePropertyChain = (objectAst, depth) => {
    if (inner[pos] !== ".") {
      if (depth === 0) {
        throw syntaxError(`Expression ${rawToken} must reference at least one field (.<field>)`, {
          nodeId,
          expression: rawToken,
        });
      }
      return objectAst;
    }

    pos += 1;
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

    const memberAst = { type: "MemberAccess", object: objectAst, property: field };
    if (inner[pos] === ".") {
      return parsePropertyChain(memberAst, nextDepth);
    }
    return memberAst;
  };

  const rootAst = parseRoot();
  const ast = parsePropertyChain(rootAst, 0);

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

export function getReferencedNodeId(ast) {
  let curr = ast;
  while (curr && curr.type === "MemberAccess") {
    curr = curr.object;
  }
  return curr && curr.type === "NodeJsonRoot" ? curr.nodeId : null;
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
        out.push({
          raw: seg.raw,
          ast: seg.ast,
          referencedNodeId: getReferencedNodeId(seg.ast),
        });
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

  if (value && typeof value === "object") {
    for (const child of Object.values(value)) {
      collectParamExpressions(child, { nodeId, depth: depth + 1, out });
    }
  }

  return out;
}

function evaluateAst(ast, evalCtx) {
  if (ast.type === "TriggerRoot") {
    return evalCtx.trigger;
  }
  if (ast.type === "JsonRoot") {
    return evalCtx.json;
  }
  if (ast.type === "NodeJsonRoot") {
    const items = evalCtx.runData?.get(ast.nodeId);
    return Array.isArray(items) && items.length > 0 ? items[0]?.json : undefined;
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
  { trigger, json, runData, nodeId = null, allowMissingValues = false }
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

  if (value && typeof value === "object") {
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

  return value;
}
