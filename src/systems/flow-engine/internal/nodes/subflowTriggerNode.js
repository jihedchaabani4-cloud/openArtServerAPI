/**
 * Built-in Sub-workflow Input Trigger Base Node (`core.subflow_trigger@1`).
 *
 * Pure n8n-aligned `Execute Sub-workflow Trigger` ("When Executed by Another Workflow") under Rule R21:
 *   - `inputSource: "passthrough"` ("Accept all data" — default)
 *   - `inputSource: "workflowInputs"` ("Define using fields below": typed required/optional fields + defaults)
 *   - `inputSource: "jsonExample"` ("Define using JSON example": infers top-level field names & types)
 *
 * Entry-point trigger node (`isTrigger: true`): accepts zero incoming connections, allows at most
 * one per flow, validates its static schema contract at `validateFlow`/`saveFlow` time, and updates
 * `$trigger` when execution succeeds cleanly.
 */
import {
  SUBFLOW_INPUT_SOURCES,
  SUBFLOW_TRIGGER_NODE_TYPE,
  SubflowTriggerParamsSchema,
  validateAndProjectSubflowItem,
} from "../schema/subflowContract.js";

export const subflowTriggerNode = Object.freeze({
  description: {
    name: SUBFLOW_TRIGGER_NODE_TYPE,
    version: 1,
    layer: "base",
    displayName: "When Executed by Another Workflow",
    category: "core",
    summary: "Define and validate the input contract for a reusable sub-workflow (n8n Execute Sub-workflow Trigger).",
    capabilities: [SUBFLOW_TRIGGER_NODE_TYPE],
    defaultTimeoutMs: 5000,
    inputs: [],
    outputs: [{ key: "main", type: "main", displayName: "Output" }],
    properties: [
      {
        key: "inputSource",
        type: "options",
        displayName: "Input Data Mode",
        default: "passthrough",
        required: false,
        supportsExpressions: false,
        options: [
          { value: "workflowInputs", label: "Define using fields below" },
          { value: "jsonExample", label: "Define using JSON example" },
          { value: "passthrough", label: "Accept all data" },
        ],
      },
      {
        key: "workflowInputs",
        type: "json",
        displayName: "Workflow Input Schema",
        required: false,
        supportsExpressions: false,
      },
      {
        key: "jsonExample",
        type: "json",
        displayName: "JSON Example",
        required: false,
        supportsExpressions: false,
      },
    ],
  },
  executionMode: "batch",
  isTrigger: true,
  rawParamKeys: Object.freeze(["workflowInputs", "jsonExample"]),
  literalEnumParams: Object.freeze({
    inputSource: SUBFLOW_INPUT_SOURCES,
  }),
  paramsSchema: SubflowTriggerParamsSchema,

  async execute(ctx) {
    const rawItems = typeof ctx.getInputItems === "function" ? ctx.getInputItems() : [];
    const items = Array.isArray(rawItems) ? rawItems : [];
    if (items.length === 0) {
      return { outputs: [[]] };
    }

    const validated = [];
    for (let i = 0; i < items.length; i += 1) {
      validated.push(
        validateAndProjectSubflowItem(items[i], ctx.params, {
          nodeId: ctx.nodeId,
          itemIndex: i,
        })
      );
    }

    return { outputs: [validated] };
  },
});
