/**
 * Pure Start-Time Sub-Flow RAM Preloader & Preloaded Bundle Verifier (ADR-0023 / Rule R21).
 *
 * Scans node-owned sub-flow references via generic `nodeDef.subflowRefExtractor(node)` hooks,
 * detects cycles before depth bounds, enforces static unique-subflow and unique-node caps,
 * validates every scope under its own privilege boundary (`trust: "platform"` vs `"user"`;
 * inline sub-flows are ALWAYS untrusted), and produces a flat deduplicated `preloadedSubflows`
 * map (`{ byId }`) ready to be frozen into Worker RAM or the BullMQ delivery envelope.
 */
import {
  FORBIDDEN_PROTOTYPE_KEYS,
  MAX_BUNDLE_NODES,
  MAX_FLOW_ID_LENGTH,
  MAX_PRELOADED_SUBFLOWS,
  MAX_SUBFLOW_DEPTH,
} from "./flowSchema.js";
import { validateFlow } from "./flowValidator.js";
import {
  FlowEngineError,
  FlowInfrastructureError,
  FlowNotFoundError,
  FlowValidationError,
} from "../errors.js";

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function setOwnProp(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function assertNoForbiddenKeys(obj, label) {
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (FORBIDDEN_PROTOTYPE_KEYS.has(key)) {
      throw new FlowValidationError(`${label} contains forbidden prototype key "${key}"`, {
        code: "FLOW_SCHEMA_INVALID",
        context: { key },
      });
    }
  }
}

function normalizeAndValidateWorkflowId(rawId, nodeId) {
  if (typeof rawId !== "string") {
    throw new FlowValidationError(`Subflow workflowId on node "${nodeId}" must be a non-empty string`, {
      code: "FLOW_SUBFLOW_INVALID_TARGET",
      nodeId,
    });
  }
  if (rawId.includes("{{") || rawId.includes("}}")) {
    throw new FlowValidationError(
      `Subflow workflowId on node "${nodeId}" must be a static literal; expressions are not allowed`,
      {
        code: "FLOW_SUBFLOW_ID_EXPRESSION_FORBIDDEN",
        nodeId,
      }
    );
  }
  const workflowId = rawId.trim();
  if (
    workflowId.length === 0 ||
    workflowId.length > MAX_FLOW_ID_LENGTH ||
    FORBIDDEN_PROTOTYPE_KEYS.has(workflowId)
  ) {
    throw new FlowValidationError(
      `Subflow workflowId on node "${nodeId}" is invalid or exceeds ${MAX_FLOW_ID_LENGTH} characters`,
      {
        code: "FLOW_SUBFLOW_INVALID_TARGET",
        nodeId,
      }
    );
  }
  return workflowId;
}

function extractNodeRefs(node, registry) {
  const def = registry.get(node.type, node.typeVersion);
  if (typeof def?.subflowRefExtractor !== "function") {
    return [];
  }
  const refs = def.subflowRefExtractor(node);
  if (refs === null || refs === undefined) {
    return [];
  }
  if (!Array.isArray(refs)) {
    throw new FlowValidationError(`Subflow reference extractor for node "${node.id}" returned invalid refs`, {
      code: "FLOW_SUBFLOW_INVALID_TARGET",
      nodeId: node.id,
    });
  }
  return refs;
}

function buildPreloadedMap(resolvedById) {
  if (resolvedById.size === 0) {
    return null;
  }
  const byId = {};
  for (const [workflowId, entry] of resolvedById.entries()) {
    const cleanEntry = {};
    setOwnProp(cleanEntry, "flow", entry.flow);
    setOwnProp(cleanEntry, "trust", entry.trust);
    setOwnProp(byId, workflowId, cleanEntry);
  }
  const result = {};
  setOwnProp(result, "byId", byId);
  return result;
}

export async function preloadSubflows(
  rawFlow,
  { registry, flowLoader = null, userId = null, rootFlowId = null, allowSystemNodes = false } = {}
) {
  const rootResult = validateFlow(rawFlow, {
    registry,
    allowSystemNodes: allowSystemNodes === true,
  });

  let uniqueNodeCount = rootResult.flow.nodes.length;
  if (uniqueNodeCount > MAX_BUNDLE_NODES) {
    throw new FlowValidationError(
      `Flow bundle exceeds maximum unique node limit of ${MAX_BUNDLE_NODES} (got ${uniqueNodeCount})`,
      {
        code: "FLOW_BUNDLE_LIMIT_EXCEEDED",
        context: { maxBundleNodes: MAX_BUNDLE_NODES, nodeCount: uniqueNodeCount },
      }
    );
  }

  const normalizedUserId = typeof userId === "string" && userId.trim().length > 0 ? userId.trim() : null;
  const visitingIds = new Set();
  if (typeof rootFlowId === "string" && rootFlowId.trim().length > 0) {
    visitingIds.add(rootFlowId.trim());
  }
  const visitingInlineRefs = new Set();
  if (isPlainObject(rawFlow)) {
    visitingInlineRefs.add(rawFlow);
  }
  visitingInlineRefs.add(rootResult.flow);

  const preloadedIds = new Set();
  const resolvedById = new Map();

  async function walkScope(flowDoc, currentDepth) {
    let maxSubtreeDepth = 0;

    for (const node of flowDoc.nodes) {
      const refs = extractNodeRefs(node, registry);
      for (const ref of refs) {
        if (!isPlainObject(ref) || (ref.kind !== "id" && ref.kind !== "inline")) {
          throw new FlowValidationError(`Node "${node.id}" produced an invalid subflow reference`, {
            code: "FLOW_SUBFLOW_INVALID_TARGET",
            nodeId: node.id,
          });
        }

        const childDepth = currentDepth + 1;

        if (ref.kind === "id") {
          const workflowId = normalizeAndValidateWorkflowId(ref.workflowId, node.id);

          // Check cycle BEFORE depth so cycles at depth boundary report FLOW_SUBFLOW_CYCLE.
          if (visitingIds.has(workflowId)) {
            throw new FlowValidationError(
              `Circular subflow reference detected involving workflow "${workflowId}"`,
              {
                code: "FLOW_SUBFLOW_CYCLE",
                nodeId: node.id,
                context: { workflowId },
              }
            );
          }

          if (childDepth > MAX_SUBFLOW_DEPTH) {
            throw new FlowValidationError(
              `Subflow nesting depth exceeds maximum allowed depth of ${MAX_SUBFLOW_DEPTH}`,
              {
                code: "FLOW_SUBFLOW_DEPTH_EXCEEDED",
                nodeId: node.id,
                context: { maxDepth: MAX_SUBFLOW_DEPTH, depth: childDepth, workflowId },
              }
            );
          }

          const cached = resolvedById.get(workflowId);
          if (cached) {
            if (childDepth + cached.maxSubtreeDepth > MAX_SUBFLOW_DEPTH) {
              throw new FlowValidationError(
                `Subflow nesting depth exceeds maximum allowed depth of ${MAX_SUBFLOW_DEPTH}`,
                {
                  code: "FLOW_SUBFLOW_DEPTH_EXCEEDED",
                  nodeId: node.id,
                  context: {
                    maxDepth: MAX_SUBFLOW_DEPTH,
                    depth: childDepth + cached.maxSubtreeDepth,
                    workflowId,
                  },
                }
              );
            }
            const candidateDepth = 1 + cached.maxSubtreeDepth;
            if (candidateDepth > maxSubtreeDepth) {
              maxSubtreeDepth = candidateDepth;
            }
            continue;
          }

          if (!preloadedIds.has(workflowId) && preloadedIds.size >= MAX_PRELOADED_SUBFLOWS) {
            throw new FlowValidationError(
              `Flow exceeds maximum preloaded subflows limit of ${MAX_PRELOADED_SUBFLOWS}`,
              {
                code: "FLOW_SUBFLOW_LIMIT_EXCEEDED",
                nodeId: node.id,
                context: { maxPreloadedSubflows: MAX_PRELOADED_SUBFLOWS, workflowId },
              }
            );
          }

          if (typeof flowLoader !== "function") {
            throw new FlowInfrastructureError(
              `Cannot preload subflow "${workflowId}" because flowLoader is not configured`,
              {
                code: "FLOW_LOADER_UNAVAILABLE",
                kind: "permanent",
                statusCode: 500,
                nodeId: node.id,
                context: { workflowId },
              }
            );
          }

          let loaded;
          try {
            loaded = await flowLoader({ flowId: workflowId, userId: normalizedUserId });
          } catch (err) {
            if (err instanceof FlowEngineError) {
              throw err;
            }
            throw new FlowInfrastructureError(`Failed to load subflow "${workflowId}"`, {
              code: "FLOW_LOADER_FAILED",
              kind: "transient",
              statusCode: 503,
              nodeId: node.id,
              context: { workflowId },
              cause: err,
            });
          }

          if (loaded === null || loaded === undefined) {
            throw new FlowNotFoundError(`Subflow "${workflowId}" not found`, {
              code: "FLOW_SUBFLOW_NOT_FOUND",
              nodeId: node.id,
              context: { workflowId },
            });
          }

          if (
            !isPlainObject(loaded) ||
            !isPlainObject(loaded.flow) ||
            (loaded.trust !== "user" && loaded.trust !== "platform")
          ) {
            throw new FlowInfrastructureError(
              `flowLoader returned an invalid result for subflow "${workflowId}"`,
              {
                code: "FLOW_LOADER_INVALID_RESULT",
                kind: "permanent",
                statusCode: 500,
                nodeId: node.id,
                context: { workflowId },
              }
            );
          }

          preloadedIds.add(workflowId);
          visitingIds.add(workflowId);
          let childSubtreeDepth = 0;
          try {
            const childResult = validateFlow(loaded.flow, {
              registry,
              allowSystemNodes: loaded.trust === "platform",
            });
            uniqueNodeCount += childResult.flow.nodes.length;
            if (uniqueNodeCount > MAX_BUNDLE_NODES) {
              throw new FlowValidationError(
                `Flow bundle exceeds maximum unique node limit of ${MAX_BUNDLE_NODES} (got ${uniqueNodeCount})`,
                {
                  code: "FLOW_BUNDLE_LIMIT_EXCEEDED",
                  nodeId: node.id,
                  context: { maxBundleNodes: MAX_BUNDLE_NODES, nodeCount: uniqueNodeCount },
                }
              );
            }
            childSubtreeDepth = await walkScope(childResult.flow, childDepth);
            resolvedById.set(workflowId, {
              flow: childResult.flow,
              trust: loaded.trust,
              maxSubtreeDepth: childSubtreeDepth,
            });
          } finally {
            visitingIds.delete(workflowId);
          }

          const candidateDepth = 1 + childSubtreeDepth;
          if (candidateDepth > maxSubtreeDepth) {
            maxSubtreeDepth = candidateDepth;
          }
          continue;
        }

        // ref.kind === "inline" (always untrusted: allowSystemNodes = false)
        if (!isPlainObject(ref.flow)) {
          throw new FlowValidationError(`Inline subflow on node "${node.id}" must be a plain FlowDocument object`, {
            code: "FLOW_SUBFLOW_INVALID_TARGET",
            nodeId: node.id,
          });
        }

        if (visitingInlineRefs.has(ref.flow)) {
          throw new FlowValidationError(`Circular inline subflow reference detected on node "${node.id}"`, {
            code: "FLOW_SUBFLOW_CYCLE",
            nodeId: node.id,
          });
        }

        if (childDepth > MAX_SUBFLOW_DEPTH) {
          throw new FlowValidationError(
            `Subflow nesting depth exceeds maximum allowed depth of ${MAX_SUBFLOW_DEPTH}`,
            {
              code: "FLOW_SUBFLOW_DEPTH_EXCEEDED",
              nodeId: node.id,
              context: { maxDepth: MAX_SUBFLOW_DEPTH, depth: childDepth },
            }
          );
        }

        visitingInlineRefs.add(ref.flow);
        let inlineSubtreeDepth = 0;
        try {
          const childResult = validateFlow(ref.flow, {
            registry,
            allowSystemNodes: false,
          });
          uniqueNodeCount += childResult.flow.nodes.length;
          if (uniqueNodeCount > MAX_BUNDLE_NODES) {
            throw new FlowValidationError(
              `Flow bundle exceeds maximum unique node limit of ${MAX_BUNDLE_NODES} (got ${uniqueNodeCount})`,
              {
                code: "FLOW_BUNDLE_LIMIT_EXCEEDED",
                nodeId: node.id,
                context: { maxBundleNodes: MAX_BUNDLE_NODES, nodeCount: uniqueNodeCount },
              }
            );
          }
          inlineSubtreeDepth = await walkScope(childResult.flow, childDepth);
        } finally {
          visitingInlineRefs.delete(ref.flow);
        }

        const candidateDepth = 1 + inlineSubtreeDepth;
        if (candidateDepth > maxSubtreeDepth) {
          maxSubtreeDepth = candidateDepth;
        }
      }
    }

    return maxSubtreeDepth;
  }

  await walkScope(rootResult.flow, 0);

  return {
    rootFlow: rootResult.flow,
    executionOrder: rootResult.executionOrder,
    nodeById: rootResult.nodeById,
    directUpstream: rootResult.directUpstream,
    terminalNodeIds: rootResult.terminalNodeIds,
    preloadedSubflows: buildPreloadedMap(resolvedById),
  };
}

export function validatePreloadedSubflows(
  rawFlow,
  preloadedSubflows,
  { registry, rootFlowId = null, allowSystemNodes = false } = {}
) {
  if (!isPlainObject(preloadedSubflows)) {
    throw new FlowValidationError("preloadedSubflows must be a plain object", {
      code: "FLOW_SCHEMA_INVALID",
    });
  }
  assertNoForbiddenKeys(preloadedSubflows, "preloadedSubflows");

  if (!isPlainObject(preloadedSubflows.byId)) {
    throw new FlowValidationError("preloadedSubflows.byId must be a plain object", {
      code: "FLOW_SCHEMA_INVALID",
    });
  }
  assertNoForbiddenKeys(preloadedSubflows.byId, "preloadedSubflows.byId");

  const rawById = preloadedSubflows.byId;
  const entryKeys = Object.keys(rawById);
  if (entryKeys.length > MAX_PRELOADED_SUBFLOWS) {
    throw new FlowValidationError(
      `preloadedSubflows exceeds maximum preloaded subflows limit of ${MAX_PRELOADED_SUBFLOWS}`,
      {
        code: "FLOW_SUBFLOW_LIMIT_EXCEEDED",
        context: { maxPreloadedSubflows: MAX_PRELOADED_SUBFLOWS, count: entryKeys.length },
      }
    );
  }

  for (const key of entryKeys) {
    if (
      key.trim() !== key ||
      key.length === 0 ||
      key.length > MAX_FLOW_ID_LENGTH ||
      FORBIDDEN_PROTOTYPE_KEYS.has(key)
    ) {
      throw new FlowValidationError(`Invalid preloaded subflow id "${key}"`, {
        code: "FLOW_SCHEMA_INVALID",
        context: { workflowId: key },
      });
    }
    const entry = rawById[key];
    if (!isPlainObject(entry)) {
      throw new FlowValidationError(`Invalid preloaded subflow entry for "${key}"`, {
        code: "FLOW_SCHEMA_INVALID",
        context: { workflowId: key },
      });
    }
    assertNoForbiddenKeys(entry, `preloadedSubflows.byId["${key}"]`);
    if (!isPlainObject(entry.flow) || (entry.trust !== "user" && entry.trust !== "platform")) {
      throw new FlowValidationError(
        `Preloaded subflow entry for "${key}" must provide a plain flow and trust ("user" | "platform")`,
        {
          code: "FLOW_SCHEMA_INVALID",
          context: { workflowId: key },
        }
      );
    }
  }

  const rootResult = validateFlow(rawFlow, {
    registry,
    allowSystemNodes: allowSystemNodes === true,
  });

  let uniqueNodeCount = rootResult.flow.nodes.length;
  if (uniqueNodeCount > MAX_BUNDLE_NODES) {
    throw new FlowValidationError(
      `Flow bundle exceeds maximum unique node limit of ${MAX_BUNDLE_NODES} (got ${uniqueNodeCount})`,
      {
        code: "FLOW_BUNDLE_LIMIT_EXCEEDED",
        context: { maxBundleNodes: MAX_BUNDLE_NODES, nodeCount: uniqueNodeCount },
      }
    );
  }

  const visitingIds = new Set();
  if (typeof rootFlowId === "string" && rootFlowId.trim().length > 0) {
    visitingIds.add(rootFlowId.trim());
  }
  const visitingInlineRefs = new Set();
  if (isPlainObject(rawFlow)) {
    visitingInlineRefs.add(rawFlow);
  }
  visitingInlineRefs.add(rootResult.flow);

  const resolvedById = new Map();

  function walkScopeSync(flowDoc, currentDepth) {
    let maxSubtreeDepth = 0;

    for (const node of flowDoc.nodes) {
      const refs = extractNodeRefs(node, registry);
      for (const ref of refs) {
        if (!isPlainObject(ref) || (ref.kind !== "id" && ref.kind !== "inline")) {
          throw new FlowValidationError(`Node "${node.id}" produced an invalid subflow reference`, {
            code: "FLOW_SUBFLOW_INVALID_TARGET",
            nodeId: node.id,
          });
        }

        const childDepth = currentDepth + 1;

        if (ref.kind === "id") {
          const workflowId = normalizeAndValidateWorkflowId(ref.workflowId, node.id);

          if (visitingIds.has(workflowId)) {
            throw new FlowValidationError(
              `Circular subflow reference detected involving workflow "${workflowId}"`,
              {
                code: "FLOW_SUBFLOW_CYCLE",
                nodeId: node.id,
                context: { workflowId },
              }
            );
          }

          if (childDepth > MAX_SUBFLOW_DEPTH) {
            throw new FlowValidationError(
              `Subflow nesting depth exceeds maximum allowed depth of ${MAX_SUBFLOW_DEPTH}`,
              {
                code: "FLOW_SUBFLOW_DEPTH_EXCEEDED",
                nodeId: node.id,
                context: { maxDepth: MAX_SUBFLOW_DEPTH, depth: childDepth, workflowId },
              }
            );
          }

          const cached = resolvedById.get(workflowId);
          if (cached) {
            if (childDepth + cached.maxSubtreeDepth > MAX_SUBFLOW_DEPTH) {
              throw new FlowValidationError(
                `Subflow nesting depth exceeds maximum allowed depth of ${MAX_SUBFLOW_DEPTH}`,
                {
                  code: "FLOW_SUBFLOW_DEPTH_EXCEEDED",
                  nodeId: node.id,
                  context: {
                    maxDepth: MAX_SUBFLOW_DEPTH,
                    depth: childDepth + cached.maxSubtreeDepth,
                    workflowId,
                  },
                }
              );
            }
            const candidateDepth = 1 + cached.maxSubtreeDepth;
            if (candidateDepth > maxSubtreeDepth) {
              maxSubtreeDepth = candidateDepth;
            }
            continue;
          }

          if (!Object.prototype.hasOwnProperty.call(rawById, workflowId)) {
            throw new FlowNotFoundError(`Preloaded subflow "${workflowId}" not found`, {
              code: "FLOW_SUBFLOW_NOT_FOUND",
              nodeId: node.id,
              context: { workflowId },
            });
          }

          const entry = rawById[workflowId];
          visitingIds.add(workflowId);
          let childSubtreeDepth = 0;
          try {
            const childResult = validateFlow(entry.flow, {
              registry,
              allowSystemNodes: entry.trust === "platform",
            });
            uniqueNodeCount += childResult.flow.nodes.length;
            if (uniqueNodeCount > MAX_BUNDLE_NODES) {
              throw new FlowValidationError(
                `Flow bundle exceeds maximum unique node limit of ${MAX_BUNDLE_NODES} (got ${uniqueNodeCount})`,
                {
                  code: "FLOW_BUNDLE_LIMIT_EXCEEDED",
                  nodeId: node.id,
                  context: { maxBundleNodes: MAX_BUNDLE_NODES, nodeCount: uniqueNodeCount },
                }
              );
            }
            childSubtreeDepth = walkScopeSync(childResult.flow, childDepth);
            resolvedById.set(workflowId, {
              flow: childResult.flow,
              trust: entry.trust,
              maxSubtreeDepth: childSubtreeDepth,
            });
          } finally {
            visitingIds.delete(workflowId);
          }

          const candidateDepth = 1 + childSubtreeDepth;
          if (candidateDepth > maxSubtreeDepth) {
            maxSubtreeDepth = candidateDepth;
          }
          continue;
        }

        if (!isPlainObject(ref.flow)) {
          throw new FlowValidationError(`Inline subflow on node "${node.id}" must be a plain FlowDocument object`, {
            code: "FLOW_SUBFLOW_INVALID_TARGET",
            nodeId: node.id,
          });
        }

        if (visitingInlineRefs.has(ref.flow)) {
          throw new FlowValidationError(`Circular inline subflow reference detected on node "${node.id}"`, {
            code: "FLOW_SUBFLOW_CYCLE",
            nodeId: node.id,
          });
        }

        if (childDepth > MAX_SUBFLOW_DEPTH) {
          throw new FlowValidationError(
            `Subflow nesting depth exceeds maximum allowed depth of ${MAX_SUBFLOW_DEPTH}`,
            {
              code: "FLOW_SUBFLOW_DEPTH_EXCEEDED",
              nodeId: node.id,
              context: { maxDepth: MAX_SUBFLOW_DEPTH, depth: childDepth },
            }
          );
        }

        visitingInlineRefs.add(ref.flow);
        let inlineSubtreeDepth = 0;
        try {
          const childResult = validateFlow(ref.flow, {
            registry,
            allowSystemNodes: false,
          });
          uniqueNodeCount += childResult.flow.nodes.length;
          if (uniqueNodeCount > MAX_BUNDLE_NODES) {
            throw new FlowValidationError(
              `Flow bundle exceeds maximum unique node limit of ${MAX_BUNDLE_NODES} (got ${uniqueNodeCount})`,
              {
                code: "FLOW_BUNDLE_LIMIT_EXCEEDED",
                nodeId: node.id,
                context: { maxBundleNodes: MAX_BUNDLE_NODES, nodeCount: uniqueNodeCount },
              }
            );
          }
          inlineSubtreeDepth = walkScopeSync(childResult.flow, childDepth);
        } finally {
          visitingInlineRefs.delete(ref.flow);
        }

        const candidateDepth = 1 + inlineSubtreeDepth;
        if (candidateDepth > maxSubtreeDepth) {
          maxSubtreeDepth = candidateDepth;
        }
      }
    }

    return maxSubtreeDepth;
  }

  walkScopeSync(rootResult.flow, 0);

  return {
    rootFlow: rootResult.flow,
    executionOrder: rootResult.executionOrder,
    nodeById: rootResult.nodeById,
    directUpstream: rootResult.directUpstream,
    terminalNodeIds: rootResult.terminalNodeIds,
    preloadedSubflows: buildPreloadedMap(resolvedById),
  };
}
