#!/usr/bin/env node
/**
 * Idempotent Platform Flows Seeder (`public.flows`, `trust: "platform"`).
 *
 * Reads declarative Base-Node workflow definitions from `scripts/flows/*.flow.json`,
 * validates each via `#flow-engine/tools`, and creates or updates the matching
 * `trust: "platform"` row by canonical name in Supabase `public.flows`.
 *
 * Usage:
 *   node scripts/seed-platform-flows.js
 */
import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createFlowEngineSystem } from "#flow-engine/tools";
import * as modelsTools from "#models/tools";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FLOWS_DIR = path.join(__dirname, "flows");

const PLATFORM_FLOW_SPECS = [
  {
    name: "platform_generate_image",
    description:
      "Base-Node image generation flow: inspects image model capabilities via models.schema@1, runs inline LLM JSON prompt safety check + 2-way core.if guard, resolves Workspace references & slots, prepares prompt tags, enforces capability guards, runs any active image model via models.run@1, and returns { url, status }.",
    file: "generate-image.flow.json",
  },
  {
    name: "platform_generate_video",
    description:
      "Base-Node video generation flow: inspects video model capabilities via models.schema@1, runs inline LLM JSON prompt safety check + 2-way core.if guard, resolves Workspace references & start/end frame slots, prepares prompt tags, enforces frame/reference guards, runs any active video model via models.run@1, and returns { url, status }.",
    file: "generate-video.flow.json",
  },
];

async function findPlatformFlowByName(engine, targetName) {
  let cursor = null;
  for (let page = 0; page < 20; page += 1) {
    const res = await engine.listFlows({ trust: "platform", limit: 100, cursor });
    const match = (res.items || []).find((item) => item.name === targetName);
    if (match) return match;
    if (!res.nextCursor) break;
    cursor = res.nextCursor;
  }
  return null;
}

async function main() {
  const engine = createFlowEngineSystem({
    models: modelsTools,
    queue: null,
    activeRuns: null,
    history: null,
  });

  const results = [];
  for (const spec of PLATFORM_FLOW_SPECS) {
    const fullPath = path.join(FLOWS_DIR, spec.file);
    const flow = JSON.parse(fs.readFileSync(fullPath, "utf8"));

    await engine.validateFlow({ flow, allowSystemNodes: true });

    const existing = await findPlatformFlowByName(engine, spec.name);
    let saved;
    let action;
    if (existing) {
      saved = await engine.updateFlow({
        flowId: existing.flowId,
        trust: "platform",
        name: spec.name,
        description: spec.description,
        flow,
      });
      action = "updated";
    } else {
      saved = await engine.saveFlow({
        trust: "platform",
        name: spec.name,
        description: spec.description,
        flow,
      });
      action = "created";
    }

    results.push({
      action,
      name: saved.name,
      flowId: saved.flowId,
      trust: saved.trust,
      nodeCount: saved.flow.nodes.length,
      inputContract: saved.inputContract,
    });
  }

  console.log(JSON.stringify({ seeded: results }, null, 2));
}

main().catch((err) => {
  console.error("Failed to seed platform flows:", err?.message || err);
  if (err?.context) {
    console.error("Context:", JSON.stringify(err.context, null, 2));
  }
  process.exit(1);
});
