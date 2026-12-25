/**
 * OpenAPI 3.1 Route Contracts for `/v1/flows` Direct-Run Test Endpoints.
 *
 * Pure Zod v4 schema definitions (zero Express/DB/Redis coupling) compiled into
 * `docs/api/openapi.json` and `postman/apiOpenArt-v1.postman_collection.json`.
 */
import { z } from "#shared";

const FlowNodeSchema = z.object({
  id: z.string().min(1),
  type: z.string().min(1),
  typeVersion: z.number().int().min(1),
  params: z.record(z.string(), z.unknown()).default({}),
});

const FlowDocumentSchema = z.object({
  schemaVersion: z.literal(1),
  settings: z
    .object({
      timeoutSeconds: z.number().int().min(1).max(1800).optional(),
    })
    .optional(),
  nodes: z.array(FlowNodeSchema).min(1).max(50),
  connections: z.record(z.string(), z.unknown()).default({}),
});

const DirectRunRequestSchema = z.object({
  flow: FlowDocumentSchema.describe("Flow Document v1 JSON schema to execute directly."),
  input: z.record(z.string(), z.unknown()).default({}).optional().describe("Optional JSON input exposed as $trigger."),
});

const DirectRunResponseSchema = z.object({
  data: z.object({
    runId: z.string(),
    userId: z.string(),
    flowId: z.string().nullable(),
    status: z.enum(["completed", "failed"]),
    isTerminal: z.boolean(),
    currentNode: z.string().nullable(),
    totalCostCredits: z.number(),
    finalOutput: z.record(z.string(), z.unknown()).nullable(),
    nodeSummaries: z.record(z.string(), z.unknown()),
    errorSummary: z.record(z.string(), z.unknown()).nullable(),
    startedAt: z.string().nullable(),
    finishedAt: z.string().nullable(),
    createdAt: z.string().nullable(),
  }),
});

export const flowsOpenApiRoutes = [
  {
    method: "get",
    path: "/v1/flows/nodes",
    operationId: "listFlowNodes",
    tags: ["Flows"],
    summary: "List public Flow Engine nodes and selectable LLM models",
    description:
      "Returns the public Flow Engine node catalog (`core.text`, `ai.llm`) with `model_select` options dynamically hydrated from `#models/tools`.",
    auth: "none",
    responses: {
      200: {
        description: "List of public node definitions with hydrated model options.",
        schema: z.object({
          data: z.array(z.record(z.string(), z.unknown())),
        }),
      },
    },
    errors: [500],
  },
  {
    method: "post",
    path: "/v1/flows/runs/direct",
    operationId: "runFlowDirect",
    tags: ["Flows"],
    summary: "Direct-run a Flow JSON schema (testing endpoint)",
    description:
      "Validates and executes a Flow Document v1 JSON schema directly in-process via `#flow-engine/tools` (`directTools.runFlowDirect`, no Redis/Worker/DB required) and returns the terminal execution result synchronously.",
    auth: "required",
    requestBody: {
      required: true,
      json: {
        schema: DirectRunRequestSchema,
        example: {
          flow: {
            schemaVersion: 1,
            settings: {
              timeoutSeconds: 60,
            },
            nodes: [
              {
                id: "n_idea",
                type: "core.text",
                typeVersion: 1,
                params: {
                  text: "Write a 2-sentence cinematic scene about {{ $trigger.topic }}.",
                },
              },
              {
                id: "n_llm",
                type: "ai.llm",
                typeVersion: 1,
                params: {
                  model: "gemini_3_1_flash_lite",
                  systemPrompt: "You are a concise film director.",
                  prompt: '{{ $node["n_idea"].json.text }}',
                },
              },
            ],
            connections: {
              n_idea: {
                main: [[{ node: "n_llm", type: "main", index: 0 }]],
              },
            },
          },
          input: {
            topic: "a sunrise over Tunis medina",
          },
        },
      },
    },
    responses: {
      200: {
        description: "Direct Flow Run result including terminal node outputs and per-node summaries.",
        schema: DirectRunResponseSchema,
      },
    },
    errors: [400, 401, 403, 500],
  },
];

export default flowsOpenApiRoutes;
