/**
 * Versioned Node Registry (`name@version`) with fail-fast boot meta-schema validation.
 */
import { z } from "#shared";
import { FlowInfrastructureError } from "../errors.js";
import {
  FORBIDDEN_PROTOTYPE_KEYS,
  MAX_RETRY_MAX_TRIES,
  MAX_RETRY_WAIT_MS,
  MIN_RETRY_MAX_TRIES,
} from "../schema/flowSchema.js";

const CANONICAL_NODE_NAME_RE = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/;

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

const NodeRetryPolicySchema = z
  .object({
    retryOnFail: z.boolean().default(false),
    maxTries: z.number().int().min(MIN_RETRY_MAX_TRIES).max(MAX_RETRY_MAX_TRIES).optional(),
    waitBetweenTries: z.number().int().min(0).max(MAX_RETRY_WAIT_MS).optional(),
  })
  .strict();

const NodeDescriptionMetaSchema = z.object({
  name: z.string().regex(CANONICAL_NODE_NAME_RE, "Node name must match <namespace>.<action>"),
  version: z.number().int().min(1),
  visibility: z.enum(["public", "system"]),
  displayName: z.string().min(1),
  retry: NodeRetryPolicySchema.optional(),
});

function hasFunctionValues(value) {
  if (typeof value === "function") return true;
  if (!value || typeof value !== "object") return false;
  for (const v of Object.values(value)) {
    if (hasFunctionValues(v)) return true;
  }
  return false;
}

function validateNodeDefinition(def) {
  if (!def || typeof def !== "object") {
    throw new FlowInfrastructureError("Node definition must be an object", {
      code: "FLOW_INVALID_NODE_DEFINITION",
      kind: "permanent",
      statusCode: 500,
    });
  }

  const parsed = NodeDescriptionMetaSchema.safeParse(def.description);
  if (!parsed.success) {
    const first = parsed.error?.issues?.[0];
    throw new FlowInfrastructureError(
      `Invalid node description: ${first?.path?.join(".") || "description"} ${first?.message || "invalid"}`,
      { code: "FLOW_INVALID_NODE_DEFINITION", kind: "permanent", statusCode: 500 }
    );
  }

  const nodeKey = `${parsed.data.name}@${parsed.data.version}`;

  if (hasFunctionValues(def.description)) {
    throw new FlowInfrastructureError(
      `Node description for "${nodeKey}" must be pure JSON without functions`,
      { code: "FLOW_INVALID_NODE_DEFINITION", kind: "permanent", statusCode: 500 }
    );
  }

  if (!def.paramsSchema || typeof def.paramsSchema.safeParse !== "function") {
    throw new FlowInfrastructureError(
      `Node "${nodeKey}" must define a paramsSchema with safeParse()`,
      { code: "FLOW_INVALID_NODE_DEFINITION", kind: "permanent", statusCode: 500 }
    );
  }

  if (typeof def.execute !== "function") {
    throw new FlowInfrastructureError(
      `Node "${nodeKey}" must define an execute(ctx) function`,
      { code: "FLOW_INVALID_NODE_DEFINITION", kind: "permanent", statusCode: 500 }
    );
  }

  if (def.usesSubflow !== undefined && typeof def.usesSubflow !== "boolean") {
    throw new FlowInfrastructureError(
      `Node "${nodeKey}" usesSubflow must be a boolean`,
      { code: "FLOW_INVALID_NODE_DEFINITION", kind: "permanent", statusCode: 500 }
    );
  }

  if (def.subflowRefExtractor !== undefined && typeof def.subflowRefExtractor !== "function") {
    throw new FlowInfrastructureError(
      `Node "${nodeKey}" subflowRefExtractor must be a function`,
      { code: "FLOW_INVALID_NODE_DEFINITION", kind: "permanent", statusCode: 500 }
    );
  }

  if (def.rawParamKeys !== undefined) {
    if (
      !Array.isArray(def.rawParamKeys) ||
      def.rawParamKeys.some((k) => typeof k !== "string" || k.trim().length === 0)
    ) {
      throw new FlowInfrastructureError(
        `Node "${nodeKey}" rawParamKeys must be an array of non-empty strings`,
        { code: "FLOW_INVALID_NODE_DEFINITION", kind: "permanent", statusCode: 500 }
      );
    }
  }

  if (def.literalEnumParams !== undefined) {
    if (!isPlainObject(def.literalEnumParams)) {
      throw new FlowInfrastructureError(
        `Node "${nodeKey}" literalEnumParams must be a plain object mapping param names to non-empty string arrays`,
        { code: "FLOW_INVALID_NODE_DEFINITION", kind: "permanent", statusCode: 500 }
      );
    }
    for (const key of Object.getOwnPropertyNames(def.literalEnumParams)) {
      if (key.trim().length === 0 || FORBIDDEN_PROTOTYPE_KEYS.has(key)) {
        throw new FlowInfrastructureError(
          `Node "${nodeKey}" literalEnumParams contains invalid param key "${key}"`,
          { code: "FLOW_INVALID_NODE_DEFINITION", kind: "permanent", statusCode: 500 }
        );
      }
      const allowed = def.literalEnumParams[key];
      if (
        !Array.isArray(allowed) ||
        allowed.length === 0 ||
        allowed.some((v) => typeof v !== "string" || v.length === 0)
      ) {
        throw new FlowInfrastructureError(
          `Node "${nodeKey}" literalEnumParams["${key}"] must be a non-empty array of non-empty strings`,
          { code: "FLOW_INVALID_NODE_DEFINITION", kind: "permanent", statusCode: 500 }
        );
      }
    }
  }

  if (def.isPerItem !== undefined && typeof def.isPerItem !== "function") {
    throw new FlowInfrastructureError(
      `Node "${nodeKey}" isPerItem must be a function`,
      { code: "FLOW_INVALID_NODE_DEFINITION", kind: "permanent", statusCode: 500 }
    );
  }

  if (def.skipOnEmptyItems !== undefined && typeof def.skipOnEmptyItems !== "boolean") {
    throw new FlowInfrastructureError(
      `Node "${nodeKey}" skipOnEmptyItems must be a boolean`,
      { code: "FLOW_INVALID_NODE_DEFINITION", kind: "permanent", statusCode: 500 }
    );
  }

  if (
    def.maxOutputItems !== undefined &&
    (!Number.isInteger(def.maxOutputItems) || def.maxOutputItems <= 0)
  ) {
    throw new FlowInfrastructureError(
      `Node "${nodeKey}" maxOutputItems must be a positive integer`,
      { code: "FLOW_INVALID_NODE_DEFINITION", kind: "permanent", statusCode: 500 }
    );
  }

  return nodeKey;
}

export class NodeRegistry {
  constructor(definitions = []) {
    const map = new Map();
    for (const def of definitions) {
      const key = validateNodeDefinition(def);
      if (map.has(key)) {
        throw new FlowInfrastructureError(`Duplicate node definition registered: "${key}"`, {
          code: "FLOW_DUPLICATE_NODE_DEFINITION",
          kind: "permanent",
          statusCode: 500,
        });
      }
      const normalizedDef = {
        ...def,
        description: Object.freeze(structuredClone(def.description)),
      };
      if (def.rawParamKeys !== undefined) {
        normalizedDef.rawParamKeys = Object.freeze([...def.rawParamKeys]);
      }
      if (def.literalEnumParams !== undefined) {
        const clonedEnums = Object.create(null);
        for (const [paramKey, allowed] of Object.entries(def.literalEnumParams)) {
          clonedEnums[paramKey] = Object.freeze([...allowed]);
        }
        normalizedDef.literalEnumParams = Object.freeze(clonedEnums);
      }
      map.set(key, Object.freeze(normalizedDef));
    }
    this._map = map;
    Object.freeze(this);
  }

  get(type, typeVersion) {
    return this._map.get(`${type}@${typeVersion}`) ?? null;
  }

  has(type, typeVersion) {
    return this._map.has(`${type}@${typeVersion}`);
  }

  list() {
    return [...this._map.values()];
  }

  listPublic() {
    return [...this._map.values()].filter((d) => d.description.visibility === "public");
  }
}
