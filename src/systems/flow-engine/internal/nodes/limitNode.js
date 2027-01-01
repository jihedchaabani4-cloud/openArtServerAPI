/**
 * Built-in Limit Public Base Node (`core.limit@1`, visibility: "public").
 *
 * Pure 100% n8n-aligned Limit node under Rule R21 (imports ONLY `#shared`):
 *   - Runs once across the full incoming item batch (NOT `runPerItem`).
 *   - Keeps at most `maxItems` (`1..10_000`, default `1`) from either the start
 *     (`keep: "firstItems"`, default) or end (`keep: "lastItems"`) of incoming items.
 *   - Never mutates incoming items; emits empty branch on zero incoming items.
 */
import { z } from "#shared";

export const DEFAULT_LIMIT_TIMEOUT_MS = 5_000;
export const MAX_LIMIT_ITEMS = 10_000;

const LimitParamsSchema = z
  .object({
    maxItems: z
      .number()
      .int("maxItems must be an integer")
      .min(1, "maxItems must be at least 1")
      .max(MAX_LIMIT_ITEMS, `maxItems must not exceed ${MAX_LIMIT_ITEMS}`)
      .default(1),
    keep: z.enum(["firstItems", "lastItems"]).default("firstItems"),
    timeoutMs: z.number().finite().positive().optional(),
  })
  .strict();

export const limitNode = Object.freeze({
  defaultTimeoutMs: DEFAULT_LIMIT_TIMEOUT_MS,
  description: {
    name: "core.limit",
    version: 1,
    visibility: "public",
    layer: "base",
    displayName: "Limit",
    category: "core",
    summary: "Keeps at most maxItems from either the beginning or end of the incoming items list.",
    capabilities: ["core.limit"],
    defaultTimeoutMs: DEFAULT_LIMIT_TIMEOUT_MS,
    inputs: [{ key: "main", type: "main", displayName: "Input", required: false }],
    outputs: [{ key: "main", type: "main", displayName: "Output" }],
    properties: [
      {
        key: "maxItems",
        type: "number",
        displayName: "Max Items",
        default: 1,
        required: false,
        supportsExpressions: true,
      },
      {
        key: "keep",
        type: "options",
        displayName: "Keep",
        default: "firstItems",
        required: false,
        supportsExpressions: false,
        options: [
          { value: "firstItems", label: "First Items" },
          { value: "lastItems", label: "Last Items" },
        ],
      },
    ],
  },
  paramsSchema: LimitParamsSchema,

  async execute(ctx) {
    const incoming = ctx.getInputItems();
    if (incoming.length === 0) {
      return { kind: "branch", outputs: [[]] };
    }

    const { maxItems, keep } = ctx.params;
    const startOffset =
      incoming.length <= maxItems
        ? 0
        : keep === "lastItems"
          ? incoming.length - maxItems
          : 0;
    const sliced =
      incoming.length <= maxItems
        ? incoming
        : keep === "lastItems"
          ? incoming.slice(-maxItems)
          : incoming.slice(0, maxItems);

    const out = sliced.map((item, idx) => ({
      json: item?.json !== undefined ? structuredClone(item.json) : {},
      pairedItem: { item: startOffset + idx },
    }));

    return { kind: "output", outputs: [out] };
  },
});
