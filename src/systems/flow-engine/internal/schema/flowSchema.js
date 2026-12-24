/**
 * Flow Document v1 Zod Schema (Ticket #49 baseline; expanded with full DAG & expression checks in #51).
 */
import { z } from "#shared";
import { FlowValidationError } from "../errors.js";

export const MAX_FLOW_NODES = 50;
export const MAX_TIMEOUT_SECONDS = 1800;

export const FlowConnectionTargetSchema = z.object({
  node: z.string().min(1),
  type: z.literal("main").default("main"),
  index: z.number().int().min(0).default(0),
});

export const FlowNodeSchema = z.object({
  id: z.string().min(1),
  type: z.string().min(1),
  typeVersion: z.number().int().min(1),
  params: z.record(z.string(), z.unknown()).default({}),
});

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
      z.object({
        main: z.array(z.array(FlowConnectionTargetSchema)).optional(),
      })
    )
    .default({}),
});

export function parseFlowDocument(rawFlow) {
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
