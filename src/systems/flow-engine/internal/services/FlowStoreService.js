/**
 * @owns Isolated CRUD and sub-flow execution loader for public.flows saved Flow definitions.
 */
import { randomUUID } from "node:crypto";
import { parsePaginationParams } from "#shared";
import {
  FlowEngineError,
  FlowInfrastructureError,
  FlowNotFoundError,
  FlowValidationError,
} from "../errors.js";
import { preloadSubflows } from "../schema/flowSubflowPreloader.js";
import { extractSubflowInputContract } from "../schema/subflowContract.js";

export const MAX_FLOW_NAME_LENGTH = 120;
export const MAX_FLOW_DESCRIPTION_LENGTH = 1000;
export const MAX_FLOW_DEFINITION_BYTES = 256 * 1024;

function wrapRepositoryError(err, message, code) {
  if (err instanceof FlowEngineError) {
    return err;
  }
  return new FlowInfrastructureError(message, {
    code,
    kind: "transient",
    statusCode: 503,
    cause: err,
  });
}

function normalizeTrust(rawTrust) {
  const trust = rawTrust === undefined ? "user" : rawTrust;
  if (trust !== "user" && trust !== "platform") {
    throw new FlowValidationError('trust must be "user" or "platform"', {
      code: "FLOW_INVALID_TRUST",
    });
  }
  return trust;
}

function normalizeOwner(userId, trust) {
  if (trust === "platform") {
    if (userId !== null && userId !== undefined) {
      throw new FlowValidationError('Platform flows must not set a userId (use userId: null)', {
        code: "FLOW_INVALID_USER_ID",
      });
    }
    return null;
  }
  if (typeof userId !== "string" || !userId.trim()) {
    throw new FlowValidationError("userId must be a non-empty string", {
      code: "FLOW_INVALID_USER_ID",
    });
  }
  return userId.trim();
}

function normalizeName(name) {
  if (typeof name !== "string") {
    throw new FlowValidationError("name must be a non-empty string", {
      code: "FLOW_INVALID_NAME",
    });
  }
  const trimmed = name.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_FLOW_NAME_LENGTH) {
    throw new FlowValidationError(
      `name must be between 1 and ${MAX_FLOW_NAME_LENGTH} characters`,
      { code: "FLOW_INVALID_NAME" }
    );
  }
  return trimmed;
}

function normalizeDescription(description) {
  if (description === undefined || description === null) {
    return null;
  }
  if (typeof description !== "string") {
    throw new FlowValidationError("description must be a string or null", {
      code: "FLOW_INVALID_DESCRIPTION",
    });
  }
  if (description.length > MAX_FLOW_DESCRIPTION_LENGTH) {
    throw new FlowValidationError(
      `description must not exceed ${MAX_FLOW_DESCRIPTION_LENGTH} characters`,
      { code: "FLOW_INVALID_DESCRIPTION" }
    );
  }
  return description;
}

function assertDefinitionByteSize(definition) {
  const serialized = JSON.stringify(definition);
  if (typeof serialized !== "string") {
    throw new FlowValidationError("flow definition must be JSON-serializable", {
      code: "FLOW_SCHEMA_INVALID",
    });
  }
  const bytes = Buffer.byteLength(serialized, "utf8");
  if (bytes > MAX_FLOW_DEFINITION_BYTES) {
    throw new FlowValidationError(
      `flow definition exceeds maximum size of ${MAX_FLOW_DEFINITION_BYTES} UTF-8 bytes`,
      {
        code: "FLOW_LIMIT_EXCEEDED",
        context: { maxBytes: MAX_FLOW_DEFINITION_BYTES, actualBytes: bytes },
      }
    );
  }
}

function formatFlowRow(row, { includeDefinition = true } = {}) {
  const base = {
    flowId: row.id,
    userId: row.user_id ?? null,
    trust: row.trust === "platform" ? "platform" : "user",
    name: row.name,
    description: row.description ?? null,
    createdAt: row.created_at ?? null,
    updatedAt: row.updated_at ?? null,
  };
  if (includeDefinition) {
    const flowDef = row.definition ? structuredClone(row.definition) : null;
    return {
      ...base,
      flow: flowDef,
      inputContract: extractSubflowInputContract(flowDef),
    };
  }
  return base;
}

export class FlowStoreService {
  constructor({ repository, registry, clock = { now: () => Date.now() } } = {}) {
    this._repository = repository || null;
    this._registry = registry || null;
    this._clock = clock;
  }

  assertConfigured() {
    if (!this._repository) {
      throw new FlowInfrastructureError("Flow store repository is not configured", {
        code: "FLOW_STORE_PORT_UNAVAILABLE",
        kind: "permanent",
        statusCode: 500,
      });
    }
  }

  async _validateDefinition(flow, { userId, trust, rootFlowId = null }) {
    const bundle = await preloadSubflows(flow, {
      registry: this._registry,
      flowLoader: ({ flowId, userId: childUserId }) =>
        this.loadFlowForExecution({ flowId, userId: childUserId }),
      userId,
      rootFlowId,
      allowSystemNodes: trust === "platform",
    });
    assertDefinitionByteSize(bundle.rootFlow);
    return structuredClone(bundle.rootFlow);
  }

  async saveFlow({ userId = null, name, description = null, flow, trust = "user" } = {}) {
    this.assertConfigured();
    const normalizedTrust = normalizeTrust(trust);
    const normalizedUserId = normalizeOwner(userId, normalizedTrust);
    const normalizedName = normalizeName(name);
    const normalizedDescription = normalizeDescription(description);
    const validatedFlow = await this._validateDefinition(flow, {
      userId: normalizedUserId,
      trust: normalizedTrust,
    });

    const id = randomUUID();
    const nowIso = new Date(this._clock.now()).toISOString();
    try {
      const row = await this._repository.insertFlow({
        id,
        userId: normalizedUserId,
        trust: normalizedTrust,
        name: normalizedName,
        description: normalizedDescription,
        definition: validatedFlow,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      return formatFlowRow(row, { includeDefinition: true });
    } catch (err) {
      throw wrapRepositoryError(err, "Failed to save flow", "FLOW_STORE_WRITE_FAILED");
    }
  }

  async updateFlow({ flowId, userId = null, trust = "user", name, description, flow } = {}) {
    this.assertConfigured();
    if (typeof flowId !== "string" || !flowId.trim()) {
      throw new FlowValidationError("flowId must be a non-empty string", {
        code: "FLOW_INVALID_FLOW_ID",
      });
    }
    const normalizedFlowId = flowId.trim();
    const normalizedTrust = normalizeTrust(trust);
    const normalizedUserId = normalizeOwner(userId, normalizedTrust);

    const patch = {};
    if (name !== undefined) {
      patch.name = normalizeName(name);
    }
    if (description !== undefined) {
      patch.description = normalizeDescription(description);
    }
    if (flow !== undefined) {
      patch.definition = await this._validateDefinition(flow, {
        userId: normalizedUserId,
        trust: normalizedTrust,
        rootFlowId: normalizedFlowId,
      });
    }

    if (Object.keys(patch).length === 0) {
      throw new FlowValidationError("At least one of name, description, or flow must be provided", {
        code: "FLOW_UPDATE_EMPTY",
      });
    }
    patch.updated_at = new Date(this._clock.now()).toISOString();

    let updated;
    try {
      updated = await this._repository.updateFlow({
        flowId: normalizedFlowId,
        userId: normalizedUserId,
        trust: normalizedTrust,
        patch,
      });
    } catch (err) {
      throw wrapRepositoryError(err, "Failed to update flow", "FLOW_STORE_WRITE_FAILED");
    }

    if (!updated) {
      throw new FlowNotFoundError(`Flow "${normalizedFlowId}" was not found`, {
        code: "FLOW_NOT_FOUND",
        context: { flowId: normalizedFlowId },
      });
    }
    return formatFlowRow(updated, { includeDefinition: true });
  }

  async getFlow({ flowId, userId = null, includePlatform = true } = {}) {
    this.assertConfigured();
    if (typeof flowId !== "string" || !flowId.trim()) {
      throw new FlowValidationError("flowId must be a non-empty string", {
        code: "FLOW_INVALID_FLOW_ID",
      });
    }
    if (userId !== null && userId !== undefined && (typeof userId !== "string" || !userId.trim())) {
      throw new FlowValidationError("userId must be a non-empty string", {
        code: "FLOW_INVALID_USER_ID",
      });
    }
    const normalizedFlowId = flowId.trim();
    const normalizedUserId = typeof userId === "string" ? userId.trim() : null;

    let row;
    try {
      row = await this._repository.getFlowById(normalizedFlowId);
    } catch (err) {
      throw wrapRepositoryError(err, "Failed to read flow", "FLOW_STORE_READ_FAILED");
    }

    if (!row) {
      throw new FlowNotFoundError(`Flow "${normalizedFlowId}" was not found`, {
        code: "FLOW_NOT_FOUND",
        context: { flowId: normalizedFlowId },
      });
    }

    const rowTrust = row.trust === "platform" ? "platform" : "user";
    if (rowTrust === "platform") {
      if (includePlatform !== true) {
        throw new FlowNotFoundError(`Flow "${normalizedFlowId}" was not found`, {
          code: "FLOW_NOT_FOUND",
          context: { flowId: normalizedFlowId },
        });
      }
      return formatFlowRow(row, { includeDefinition: true });
    }

    if (!normalizedUserId || row.user_id !== normalizedUserId) {
      throw new FlowNotFoundError(`Flow "${normalizedFlowId}" was not found`, {
        code: "FLOW_NOT_FOUND",
        context: { flowId: normalizedFlowId },
      });
    }

    return formatFlowRow(row, { includeDefinition: true });
  }

  async listFlows({ userId = null, trust = "user", limit = 20, cursor = null } = {}) {
    this.assertConfigured();
    const normalizedTrust = normalizeTrust(trust);
    const normalizedUserId = normalizeOwner(userId, normalizedTrust);

    let parsed;
    try {
      parsed = parsePaginationParams(
        { cursor: cursor ?? undefined, limit: limit ?? undefined },
        { defaultLimit: 20, maxLimit: 100, mode: "timestamp" }
      );
    } catch (err) {
      throw new FlowValidationError(err?.message || "Invalid pagination parameters", {
        code: err?.code === "invalid_cursor" ? "FLOW_INVALID_CURSOR" : "FLOW_INVALID_LIMIT",
        statusCode: 400,
        context: err?.context || {},
        cause: err,
      });
    }

    try {
      const { items, nextCursor } = await this._repository.listFlows({
        userId: normalizedUserId,
        trust: normalizedTrust,
        limit: parsed.limit,
        cursor: parsed.decodedCursor,
      });
      return {
        items: items.map((row) => formatFlowRow(row, { includeDefinition: false })),
        nextCursor,
      };
    } catch (err) {
      throw wrapRepositoryError(err, "Failed to list flows", "FLOW_STORE_READ_FAILED");
    }
  }

  async deleteFlow({ flowId, userId = null, trust = "user" } = {}) {
    this.assertConfigured();
    if (typeof flowId !== "string" || !flowId.trim()) {
      throw new FlowValidationError("flowId must be a non-empty string", {
        code: "FLOW_INVALID_FLOW_ID",
      });
    }
    const normalizedFlowId = flowId.trim();
    const normalizedTrust = normalizeTrust(trust);
    const normalizedUserId = normalizeOwner(userId, normalizedTrust);

    let deleted;
    try {
      deleted = await this._repository.deleteFlow({
        flowId: normalizedFlowId,
        userId: normalizedUserId,
        trust: normalizedTrust,
      });
    } catch (err) {
      throw wrapRepositoryError(err, "Failed to delete flow", "FLOW_STORE_WRITE_FAILED");
    }

    if (!deleted) {
      throw new FlowNotFoundError(`Flow "${normalizedFlowId}" was not found`, {
        code: "FLOW_NOT_FOUND",
        context: { flowId: normalizedFlowId },
      });
    }
    return { deleted: true, flowId: normalizedFlowId };
  }

  /**
   * ADR-0023 `flowLoader` contract for `FlowManagerService` start-time RAM preloading.
   * Returns `{ flow, trust }` if accessible (`platform` or owned by `userId`), or `null`.
   */
  async loadFlowForExecution({ flowId, userId = null } = {}) {
    this.assertConfigured();
    if (typeof flowId !== "string" || !flowId.trim()) {
      return null;
    }
    const normalizedUserId = typeof userId === "string" && userId.trim() ? userId.trim() : null;
    let row;
    try {
      row = await this._repository.getFlowById(flowId.trim());
    } catch (err) {
      throw wrapRepositoryError(err, "Failed to load saved flow", "FLOW_LOADER_FAILED");
    }
    if (!row || !row.definition || typeof row.definition !== "object" || Array.isArray(row.definition)) {
      return null;
    }
    const rowTrust = row.trust === "platform" ? "platform" : "user";
    if (rowTrust === "platform") {
      return { flow: structuredClone(row.definition), trust: "platform" };
    }
    if (!normalizedUserId || row.user_id !== normalizedUserId) {
      return null;
    }
    return { flow: structuredClone(row.definition), trust: "user" };
  }
}
