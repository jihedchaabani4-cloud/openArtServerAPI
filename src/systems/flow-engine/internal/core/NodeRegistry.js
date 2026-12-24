/**
 * Versioned Node Registry (`name@version`) with fail-fast boot meta-schema validation.
 */
import { z } from "#shared";
import { FlowInfrastructureError } from "../errors.js";

const CANONICAL_NODE_NAME_RE = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/;

const NodeDescriptionMetaSchema = z.object({
  name: z.string().regex(CANONICAL_NODE_NAME_RE, "Node name must match <namespace>.<action>"),
  version: z.number().int().min(1),
  visibility: z.enum(["public", "system"]),
  displayName: z.string().min(1),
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

  if (hasFunctionValues(def.description)) {
    throw new FlowInfrastructureError(
      `Node description for "${parsed.data.name}@${parsed.data.version}" must be pure JSON without functions`,
      { code: "FLOW_INVALID_NODE_DEFINITION", kind: "permanent", statusCode: 500 }
    );
  }

  if (!def.paramsSchema || typeof def.paramsSchema.safeParse !== "function") {
    throw new FlowInfrastructureError(
      `Node "${parsed.data.name}@${parsed.data.version}" must define a paramsSchema with safeParse()`,
      { code: "FLOW_INVALID_NODE_DEFINITION", kind: "permanent", statusCode: 500 }
    );
  }

  if (typeof def.execute !== "function") {
    throw new FlowInfrastructureError(
      `Node "${parsed.data.name}@${parsed.data.version}" must define an execute(ctx) function`,
      { code: "FLOW_INVALID_NODE_DEFINITION", kind: "permanent", statusCode: 500 }
    );
  }

  return `${parsed.data.name}@${parsed.data.version}`;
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
      map.set(key, Object.freeze({ ...def, description: Object.freeze(structuredClone(def.description)) }));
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
