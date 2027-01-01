/**
 * Pure V1 Flow Graph Compiler & Validator (Rule R21 compliant).
 *
 * Enforces:
 * - Zod v4 Flow Document v1 schema (`schemaVersion: 1`, `1..50` nodes, `timeoutSeconds` `1..1800`)
 * - Registered `(type, typeVersion)` lookup
 * - Deterministic Kahn topological ordering (rejects cycles with `CYCLE_DETECTED`)
 * - n8n-native fan-in across all nodes (rejects duplicate identical edges with `FLOW_DUPLICATE_CONNECTION`)
 * - Static pre-enqueue expression AST validation (syntax, roots, prototype safety, limits,
 *   unknown node refs `UNKNOWN_NODE_REFERENCE`, forward/self refs `FORWARD_REFERENCE_FORBIDDEN`)
 */
import { MAX_NODE_INPUT_INDEX, parseFlowDocument } from "./flowSchema.js";
import { collectParamExpressions } from "./expressionResolver.js";
import { setOwnProp } from "./objectUtils.js";
import { FlowValidationError } from "../errors.js";

export function isMultiInputNode(def) {
  if (!def || typeof def !== "object") return false;
  return (
    def.description?.dynamicInputs === true ||
    (Array.isArray(def.description?.inputs) && def.description.inputs.length > 1)
  );
}

export function computeTopologicalOrder(nodes, connections = {}, { registry = null } = {}) {
  const nodeById = new Map();
  const declarationIndex = new Map();
  const inDegree = new Map();
  const adjacency = new Map();
  const incomingEdges = new Map();

  const declaredDynamicInputs = new Map();

  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i];
    nodeById.set(node.id, node);
    declarationIndex.set(node.id, i);
    inDegree.set(node.id, 0);
    adjacency.set(node.id, []);
    incomingEdges.set(node.id, []);

    if (registry) {
      const def = registry.get(node.type, node.typeVersion);
      if (def?.description?.dynamicInputs === true) {
        const rawNumInputs = node.params?.numberInputs;
        const isExpr = typeof rawNumInputs === "string" && rawNumInputs.includes("{{");
        if (!isExpr) {
          const defaultNumInputs =
            Array.isArray(def.description?.inputs) && def.description.inputs.length > 0
              ? def.description.inputs.length
              : 2;
          const maxInputs =
            Number.isInteger(def.description?.maxInputs) && def.description.maxInputs >= 1
              ? def.description.maxInputs
              : MAX_NODE_INPUT_INDEX + 1;
          const declaredInputs = rawNumInputs === undefined ? defaultNumInputs : rawNumInputs;
          if (!Number.isInteger(declaredInputs) || declaredInputs < 1 || declaredInputs > maxInputs) {
            throw new FlowValidationError(
              `Node "${node.id}" parameter "numberInputs" must be an integer between 1 and ${maxInputs}`,
              {
                code: "FLOW_NODE_PARAMS_INVALID",
                nodeId: node.id,
                context: { param: "numberInputs", numberInputs: rawNumInputs, maxInputs },
              }
            );
          }
          declaredDynamicInputs.set(node.id, declaredInputs);
        }
      }
    }
  }

  const seenEdges = new Set();
  const duplicateEdges = [];

  for (const [sourceId, channels] of Object.entries(connections || {})) {
    if (!nodeById.has(sourceId)) {
      throw new FlowValidationError(`Connection references unknown source node "${sourceId}"`, {
        code: "FLOW_UNKNOWN_CONNECTION_SOURCE",
        context: { sourceId },
      });
    }
    const sourceNode = nodeById.get(sourceId);
    const sourceDef = registry ? registry.get(sourceNode.type, sourceNode.typeVersion) : null;
    const hasStaticOutputBounds =
      sourceDef &&
      sourceDef.description?.dynamicOutputs !== true &&
      Array.isArray(sourceDef.description?.outputs);
    const maxOutputs = hasStaticOutputBounds
      ? sourceDef.description.outputs.length + (sourceNode.onError === "continueErrorOutput" ? 1 : 0)
      : null;

    const mainPorts = channels?.main;
    if (!Array.isArray(mainPorts)) continue;

    for (let portIndex = 0; portIndex < mainPorts.length; portIndex += 1) {
      const portTargets = mainPorts[portIndex];
      if (!Array.isArray(portTargets)) continue;

      if (maxOutputs !== null && portIndex >= maxOutputs && portTargets.length > 0) {
        throw new FlowValidationError(
          `Connection from "${sourceId}" uses invalid output port index ${portIndex} (node supports ${maxOutputs} output port(s))`,
          {
            code: "FLOW_INVALID_OUTPUT_PORT",
            nodeId: sourceId,
            context: { sourceId, outputPort: portIndex, maxOutputs },
          }
        );
      }

      for (const target of portTargets) {
        const targetId = target?.node;
        if (!nodeById.has(targetId)) {
          throw new FlowValidationError(`Connection from "${sourceId}" references unknown target node "${targetId}"`, {
            code: "FLOW_UNKNOWN_CONNECTION_TARGET",
            nodeId: sourceId,
            context: { sourceId, targetId },
          });
        }
        const inputPort = Number.isInteger(target?.index) && target.index >= 0 ? target.index : 0;

        if (registry) {
          const targetNode = nodeById.get(targetId);
          const targetDef = registry.get(targetNode.type, targetNode.typeVersion);
          if (targetDef && targetDef.isTrigger === true) {
            throw new FlowValidationError(
              `Trigger node "${targetId}" does not accept incoming connections`,
              {
                code: "FLOW_INVALID_INPUT_PORT",
                nodeId: targetId,
                context: { sourceId, targetId, inputPort },
              }
            );
          }
          if (targetDef && !isMultiInputNode(targetDef) && inputPort > 0) {
            throw new FlowValidationError(
              `Connection to "${targetId}" uses invalid input port index ${inputPort} (single-input node only accepts input port 0)`,
              {
                code: "FLOW_INVALID_INPUT_PORT",
                nodeId: targetId,
                context: { sourceId, targetId, inputPort },
              }
            );
          }
          if (targetDef && isMultiInputNode(targetDef)) {
            if (targetDef.description?.dynamicInputs === true) {
              const declaredInputs = declaredDynamicInputs.get(targetId);
              if (declaredInputs !== undefined && inputPort >= declaredInputs) {
                throw new FlowValidationError(
                  `Connection to "${targetId}" uses invalid input port index ${inputPort} (node declares ${declaredInputs} input port(s))`,
                  {
                    code: "FLOW_INVALID_INPUT_PORT",
                    nodeId: targetId,
                    context: { sourceId, targetId, inputPort, numberInputs: declaredInputs },
                  }
                );
              }
            } else if (
              Array.isArray(targetDef.description?.inputs) &&
              inputPort >= targetDef.description.inputs.length
            ) {
              throw new FlowValidationError(
                `Connection to "${targetId}" uses invalid input port index ${inputPort} (node supports ${targetDef.description.inputs.length} input port(s))`,
                {
                  code: "FLOW_INVALID_INPUT_PORT",
                  nodeId: targetId,
                  context: { sourceId, targetId, inputPort },
                }
              );
            }
          }
        }

        const edgeKey = `${sourceId}:${portIndex}->${targetId}:${inputPort}`;
        if (seenEdges.has(edgeKey)) {
          duplicateEdges.push({ sourceId, outputPort: portIndex, targetId, inputPort });
        } else {
          seenEdges.add(edgeKey);
        }

        adjacency.get(sourceId).push(targetId);
        inDegree.set(targetId, inDegree.get(targetId) + 1);
        incomingEdges.get(targetId).push({ sourceId, outputPort: portIndex, inputPort });
      }
    }
  }

  // Kahn's topological sort with deterministic declaration-order tie breaking.
  // Checking cycles before fan-in ensures lasso cycles report CYCLE_DETECTED.
  const ready = [];
  for (const node of nodes) {
    if (inDegree.get(node.id) === 0) {
      ready.push(node.id);
    }
  }

  const isPriorityTrigger = (id) => {
    if (!registry) return false;
    const node = nodeById.get(id);
    if (!node) return false;
    const def = registry.get(node.type, node.typeVersion);
    return def?.isTrigger === true;
  };

  const orderedIds = [];
  while (ready.length > 0) {
    let bestPos = 0;
    let bestPriority = isPriorityTrigger(ready[0]) ? 0 : 1;
    let bestDecl = declarationIndex.get(ready[0]);
    for (let i = 1; i < ready.length; i += 1) {
      const priority = isPriorityTrigger(ready[i]) ? 0 : 1;
      const decl = declarationIndex.get(ready[i]);
      if (priority < bestPriority || (priority === bestPriority && decl < bestDecl)) {
        bestPriority = priority;
        bestDecl = decl;
        bestPos = i;
      }
    }
    const currentId = ready.splice(bestPos, 1)[0];
    orderedIds.push(currentId);

    for (const nextId of adjacency.get(currentId)) {
      const remaining = inDegree.get(nextId) - 1;
      inDegree.set(nextId, remaining);
      if (remaining === 0) {
        ready.push(nextId);
      }
    }
  }

  if (orderedIds.length < nodes.length) {
    const cycleNodes = nodes.filter((n) => inDegree.get(n.id) > 0).map((n) => n.id);
    throw new FlowValidationError(
      `Flow graph contains a cycle involving node(s): ${cycleNodes.join(", ")}`,
      {
        code: "CYCLE_DETECTED",
        nodeId: cycleNodes[0] ?? null,
        context: { cycleNodes },
      }
    );
  }

  if (duplicateEdges.length > 0) {
    const dup = duplicateEdges[0];
    throw new FlowValidationError(
      `Duplicate connection from "${dup.sourceId}" (port ${dup.outputPort}) to "${dup.targetId}" (port ${dup.inputPort})`,
      {
        code: "FLOW_DUPLICATE_CONNECTION",
        nodeId: dup.sourceId,
        context: dup,
      }
    );
  }

  return { orderedIds, nodeById, incomingEdges };
}

function hasOutgoingEdges(connections, nodeId) {
  if (!connections || !Object.prototype.hasOwnProperty.call(connections, nodeId)) {
    return false;
  }
  const mainPorts = connections[nodeId]?.main;
  if (!Array.isArray(mainPorts)) return false;
  return mainPorts.some((targets) => Array.isArray(targets) && targets.length > 0);
}

function filterRawParamKeys(params, rawParamKeys) {
  if (!Array.isArray(rawParamKeys) || rawParamKeys.length === 0 || !params || typeof params !== "object") {
    return params;
  }
  const skipSet = new Set(rawParamKeys);
  const filtered = {};
  for (const [k, v] of Object.entries(params)) {
    if (!skipSet.has(k)) {
      setOwnProp(filtered, k, v);
    }
  }
  return filtered;
}

export function validateFlow(rawFlow, { registry } = {}) {
  const flow = parseFlowDocument(rawFlow);

  const seenSingletonTypes = new Set();

  for (const node of flow.nodes) {
    const def = registry.get(node.type, node.typeVersion);
    if (!def) {
      throw new FlowValidationError(`Unknown node type "${node.type}@${node.typeVersion}"`, {
        code: "FLOW_UNKNOWN_NODE_TYPE",
        nodeId: node.id,
      });
    }
    if (def.isTrigger === true) {
      const singletonKey = `${node.type}@${node.typeVersion}`;
      if (seenSingletonTypes.has(singletonKey)) {
        throw new FlowValidationError(
          `Flow may contain at most one "${singletonKey}" node`,
          {
            code: "FLOW_DUPLICATE_TRIGGER",
            nodeId: node.id,
            context: { nodeType: singletonKey },
          }
        );
      }
      seenSingletonTypes.add(singletonKey);
    }
    if (def.literalEnumParams && typeof def.literalEnumParams === "object") {
      const nodeParams = node.params && typeof node.params === "object" ? node.params : {};
      for (const [paramKey, allowedValues] of Object.entries(def.literalEnumParams)) {
        if (!Object.prototype.hasOwnProperty.call(nodeParams, paramKey)) continue;
        const rawVal = nodeParams[paramKey];
        if (rawVal === undefined) continue;
        if (
          typeof rawVal !== "string" ||
          rawVal.includes("{{") ||
          rawVal.includes("}}") ||
          !allowedValues.includes(rawVal)
        ) {
          throw new FlowValidationError(
            `Node "${node.id}" parameter "${paramKey}" must be a static literal in [${allowedValues.join(", ")}]`,
            {
              code: "FLOW_NODE_PARAMS_INVALID",
              nodeId: node.id,
              context: { param: paramKey, allowedValues },
            }
          );
        }
      }
    }
    if (def.isTrigger === true && def.paramsSchema) {
      const parsed = def.paramsSchema.safeParse(node.params ?? {});
      if (!parsed.success) {
        const first = parsed.error?.issues?.[0];
        throw new FlowValidationError(
          `Invalid parameters for node "${node.id}": ${first?.message || "validation failed"}`,
          {
            code: "FLOW_NODE_PARAMS_INVALID",
            nodeId: node.id,
            context: { issues: parsed.error?.issues || [] },
          }
        );
      }
    }
  }

  const { orderedIds, nodeById } = computeTopologicalOrder(flow.nodes, flow.connections, {
    registry,
  });

  const topoIndex = new Map();
  for (let i = 0; i < orderedIds.length; i += 1) {
    topoIndex.set(orderedIds[i], i);
  }

  for (const nodeId of orderedIds) {
    const node = nodeById.get(nodeId);
    const def = registry.get(node.type, node.typeVersion);
    const currentIndex = topoIndex.get(nodeId);
    const paramsForScan = filterRawParamKeys(node.params, def?.rawParamKeys);
    const expressions = collectParamExpressions(paramsForScan, { nodeId });

    for (const expr of expressions) {
      if (expr.referencedNodeId === null) continue;
      if (!nodeById.has(expr.referencedNodeId)) {
        throw new FlowValidationError(
          `Node "${nodeId}" references unknown node "${expr.referencedNodeId}" in ${expr.raw}`,
          {
            code: "UNKNOWN_NODE_REFERENCE",
            nodeId,
            context: { referencedNodeId: expr.referencedNodeId, expression: expr.raw },
          }
        );
      }
      const refIndex = topoIndex.get(expr.referencedNodeId);
      if (refIndex >= currentIndex) {
        throw new FlowValidationError(
          `Node "${nodeId}" cannot reference node "${expr.referencedNodeId}" at or after its topological position in ${expr.raw}`,
          {
            code: "FORWARD_REFERENCE_FORBIDDEN",
            nodeId,
            context: { referencedNodeId: expr.referencedNodeId, expression: expr.raw },
          }
        );
      }
    }
  }

  const terminalNodeIds = orderedIds.filter((id) => !hasOutgoingEdges(flow.connections, id));

  return { flow, executionOrder: orderedIds, nodeById, terminalNodeIds };
}
