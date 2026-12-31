/**
 * Flow Document v1 Zod Schema (ADR-0021 / ADR-0022).
 */
import { z } from "#shared";
import { FlowValidationError } from "../errors.js";

export const MAX_FLOW_NODES = 50;
export const MAX_TIMEOUT_SECONDS = 1800;
export const MAX_PRELOADED_SUBFLOWS = 20;
export const MAX_SUBFLOW_DEPTH = 3;
export const MAX_BUNDLE_NODES = 200;
export const MAX_RUN_NODE_EXECUTIONS = 200;
export const MAX_FLOW_ID_LENGTH = 128;
export const MAX_SUBFLOW_OUTPUT_ITEMS = 1_000;
export const FORBIDDEN_PROTOTYPE_KEYS = Object.freeze(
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

export const MAX_NODE_INPUT_INDEX = 31;
export const DEFAULT_RETRY_MAX_TRIES = 3;
export const MIN_RETRY_MAX_TRIES = 2;
export const MAX_RETRY_MAX_TRIES = 5;
export const DEFAULT_RETRY_WAIT_MS = 1000;
export const MAX_RETRY_WAIT_MS = 5000;

export const FlowConnectionTargetSchema = z.object({
  node: z.string().min(1),
  type: z.literal("main").default("main"),
  index: z.number().int().min(0).max(MAX_NODE_INPUT_INDEX).default(0),
});

export const FlowNodeSchema = z
  .object({
    id: z
      .string()
      .min(1)
      .refine((v) => v.trim().length > 0, "Node id must not be blank")
      .refine((v) => !FORBIDDEN_PROTOTYPE_KEYS.has(v), "Node id must not use a forbidden prototype key"),
    type: z.string().min(1),
    typeVersion: z.number().int().min(1),
    params: z.record(z.string(), z.unknown()).default({}),
    disabled: z.boolean().optional(),
    onError: z.enum(["stopWorkflow", "continueRegularOutput", "continueErrorOutput"]).optional(),
    alwaysOutputData: z.boolean().optional(),
    executeOnce: z.boolean().optional(),
    retryOnFail: z.boolean().optional(),
    maxTries: z.number().int().min(MIN_RETRY_MAX_TRIES).max(MAX_RETRY_MAX_TRIES).optional(),
    waitBetweenTries: z.number().int().min(0).max(MAX_RETRY_WAIT_MS).optional(),
  })
  .strict();

export const FlowSettingsSchema = z
  .object({
    timeoutSeconds: z.number().int().min(1).max(MAX_TIMEOUT_SECONDS).default(MAX_TIMEOUT_SECONDS),
  })
  .default({ timeoutSeconds: MAX_TIMEOUT_SECONDS });

export const FlowDocumentSchema = z.object({
  schemaVersion: z.literal(1),
  settings: FlowSettingsSchema,
  nodes: z.array(FlowNodeSchema).min(1).max(MAX_FLOW_NODES),
  connections: z
    .record(
      z.string(),
      z
        .object({
          main: z.array(z.array(FlowConnectionTargetSchema)).optional(),
        })
        .strict()
    )
    .default({}),
});

export function parseFlowDocument(rawFlow) {
  if (rawFlow && typeof rawFlow === "object" && !Array.isArray(rawFlow) && Array.isArray(rawFlow.nodes)) {
    if (rawFlow.nodes.length > MAX_FLOW_NODES) {
      throw new FlowValidationError(
        `Flow exceeds maximum allowed node limit of ${MAX_FLOW_NODES} (got ${rawFlow.nodes.length})`,
        {
          code: "FLOW_LIMIT_EXCEEDED",
          context: { maxNodes: MAX_FLOW_NODES, nodeCount: rawFlow.nodes.length },
        }
      );
    }
  }

  const result = FlowDocumentSchema.safeParse(rawFlow);
  if (!result.success) {
    const issues = (result.error?.issues || []).map((issue) => ({
      path: Array.isArray(issue.path) ? issue.path.map(String).join(".") : "",
      message: String(issue.message || "Invalid value"),
    }));
    const first = issues[0];
    const detail = first ? (first.path ? `${first.path}: ${first.message}` : first.message) : "Invalid flow document";
    throw new FlowValidationError(`Invalid flow document: ${detail}`, {
      code: "FLOW_SCHEMA_INVALID",
      context: { issues },
    });
  }

  const seen = new Set();
  for (const node of result.data.nodes) {
    if (seen.has(node.id)) {
      throw new FlowValidationError(`Duplicate node id "${node.id}"`, {
        code: "FLOW_DUPLICATE_NODE_ID",
        nodeId: node.id,
      });
    }
    seen.add(node.id);
  }

  return result.data;
}
