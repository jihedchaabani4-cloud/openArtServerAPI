/**
 * System 1: Generation & Workflows — Headless /v1/generations HTTP Controller
 *
 * Thin HTTP adapter delegating exclusively to `GenerationV1Service`.
 * Zero DB/repository/Express imports (Rules R1, R12, R13).
 * Delegates all error serialization to the edge `v1ErrorHandler` via `next(err)`.
 */
import { validateSchema, z } from "#shared";
import { getGenerationServices } from "../services/serviceAccessor.js";
import { GENERATION_OPERATIONS, ALLOWED_WEBHOOK_EVENTS } from "../services/GenerationV1Service.js";
import { GenerationError } from "../errors.js";

function requireGenerationV1Service() {
  const { generationV1Service } = getGenerationServices();
  if (!generationV1Service) {
    throw new GenerationError(
      "GENERATION_CONFIGURATION_ERROR",
      "GenerationV1Service is not configured. Call configureGeneration() at bootstrap.",
      { statusCode: 500 }
    );
  }
  return generationV1Service;
}

const createGenerationBodySchema = z
  .object({
    model: z.string().trim().min(1).max(128).nullable().optional(),
    operation: z.enum(GENERATION_OPERATIONS).optional(),
    input: z.record(z.string(), z.unknown()).optional().default({}),
    characters: z.array(z.string().trim().min(1)).optional().default([]),
    elements: z.array(z.string().trim().min(1)).optional().default([]),
    references: z.array(z.string().trim().min(1)).optional().default([]),
    asset_id: z.string().trim().min(1).nullable().optional(),
    character_id: z.string().trim().min(1).nullable().optional(),
    project_id: z.string().trim().min(1).nullable().optional(),
    folder_id: z.string().trim().min(1).nullable().optional(),
    webhook_url: z.string().trim().min(1).max(2048).nullable().optional(),
    webhook_events: z.array(z.enum(ALLOWED_WEBHOOK_EVENTS)).min(1).optional(),
    metadata: z.record(z.string(), z.unknown()).optional().default({}),
  })
  .strict();

function extractIdempotencyKey(req) {
  if (typeof req?.idempotencyKey === "string" && req.idempotencyKey.trim()) {
    return req.idempotencyKey.trim();
  }
  const raw =
    typeof req?.get === "function"
      ? req.get("Idempotency-Key")
      : req?.headers?.["idempotency-key"];
  return typeof raw === "string" && raw.trim() ? raw.trim() : null;
}

/**
 * POST /v1/generations
 * Returns `202 Accepted` with `Location: /v1/generations/<id>` and `{ data }`.
 */
export async function createGeneration(req, res, next) {
  try {
    const userId = req.user?.id;
    const body = validateSchema(createGenerationBodySchema, req.body || {}, "body");
    const idempotencyKey = extractIdempotencyKey(req);

    const { generation, replayed } = await requireGenerationV1Service().createGeneration({
      userId,
      model: body.model ?? null,
      operation: body.operation ?? null,
      input: body.input ?? {},
      characters: body.characters ?? [],
      elements: body.elements ?? [],
      references: body.references ?? [],
      assetId: body.asset_id ?? null,
      characterId: body.character_id ?? null,
      projectId: body.project_id ?? null,
      folderId: body.folder_id ?? null,
      webhookUrl: body.webhook_url ?? null,
      webhookEvents: body.webhook_events ?? null,
      metadata: body.metadata ?? {},
      idempotencyKey,
    });

    res.setHeader("Location", `/v1/generations/${generation.id}`);
    if (idempotencyKey) {
      res.setHeader("Idempotency-Key", idempotencyKey);
    }
    if (replayed) {
      res.setHeader("Idempotency-Replayed", "true");
    }

    return res.status(202).json({ data: generation });
  } catch (err) {
    return next(err);
  }
}

/**
 * GET /v1/generations
 * Returns `200 OK` with cursor-paginated `{ data, meta }`.
 */
export async function listGenerations(req, res, next) {
  try {
    const userId = req.user?.id;
    const query = req.query || {};

    const result = await requireGenerationV1Service().listGenerations({
      userId,
      projectId: query.project_id ?? null,
      assetId: query.asset_id ?? null,
      status: query.status ?? null,
      modality: query.modality ?? null,
      model: query.model ?? null,
      limit: query.limit,
      cursor: query.cursor ?? null,
    });

    return res.status(200).json({
      data: result.data,
      meta: result.meta,
    });
  } catch (err) {
    return next(err);
  }
}

/**
 * GET /v1/generations/:id
 * Returns `200 OK` with `{ data }`, `Cache-Control: no-store`, and `Retry-After: 2`
 * while the generation is still `queued` or `processing`.
 */
export async function getGeneration(req, res, next) {
  try {
    const userId = req.user?.id;
    const { id } = req.params || {};

    const generation = await requireGenerationV1Service().getGeneration({
      generationId: id,
      userId,
    });

    res.setHeader("Cache-Control", "no-store");
    if (generation.status === "queued" || generation.status === "processing") {
      res.setHeader("Retry-After", "2");
    }

    return res.status(200).json({ data: generation });
  } catch (err) {
    return next(err);
  }
}

/**
 * POST /v1/generations/:id/cancel
 * Cancels a `queued` generation and returns `200 OK` with `{ data }`.
 */
export async function cancelGeneration(req, res, next) {
  try {
    const userId = req.user?.id;
    const { id } = req.params || {};

    const generation = await requireGenerationV1Service().cancelGeneration({
      generationId: id,
      userId,
    });

    return res.status(200).json({ data: generation });
  } catch (err) {
    return next(err);
  }
}
