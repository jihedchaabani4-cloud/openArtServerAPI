/**
 * Built-in Resolve Media System Base Node (`workspace.resolve_media@1`, visibility: "system").
 *
 * Symmetric IDs -> Data fetcher under Rule R21 (zero static `#workspace/tools` import —
 * calls the separate injected `#workspace/tools` getters directly):
 *   - `references`: `{ characterIds?, elementIds?, mediaIds?, assetIds? }`
 *       -> resolves into `references: { characters[], elements[], media[] }`
 *   - `slots`: open `{ [slotName]: { mediaId } | { assetId } | Array<...> | null }`
 *       -> resolves into `slots: { [slotName]: url | url[] | null }`
 *
 * Keeping `slots` open by key name lets any future media slot (`input_image`, `last_frame`,
 * `input_video`, `audio_url`, `audio_urls`, `mask_image`, ...) work with zero node edits.
 */
import { z, inferMediaType } from "#shared";
import {
  FlowInfrastructureError,
  FlowNotFoundError,
  FlowValidationError,
} from "../errors.js";
import {
  FORBIDDEN_PROTOTYPE_KEYS,
  isPlainObject,
  setOwnProp,
} from "../schema/objectUtils.js";

export const DEFAULT_RESOLVE_MEDIA_TIMEOUT_MS = 30_000;
export const MAX_RESOLVE_IDS_PER_TYPE = 50;
export const MAX_RESOLVE_SLOTS = 20;
export const MAX_SLOT_LIST_ITEMS = 20;

const NON_EMPTY_ID = z.string().trim().min(1, "ID must be a non-empty string");

const ID_LIST_SCHEMA = z
  .array(NON_EMPTY_ID)
  .max(MAX_RESOLVE_IDS_PER_TYPE, `At most ${MAX_RESOLVE_IDS_PER_TYPE} IDs are allowed per list`)
  .nullish()
  .transform((val) => {
    if (!Array.isArray(val)) return [];
    const seen = new Set();
    const out = [];
    for (const id of val) {
      if (!seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
    return out;
  });

const REFERENCES_INPUT_SCHEMA = z
  .object({
    characterIds: ID_LIST_SCHEMA,
    elementIds: ID_LIST_SCHEMA,
    mediaIds: ID_LIST_SCHEMA,
    assetIds: ID_LIST_SCHEMA,
  })
  .strict()
  .nullish()
  .transform((val) => ({
    characterIds: val?.characterIds ?? [],
    elementIds: val?.elementIds ?? [],
    mediaIds: val?.mediaIds ?? [],
    assetIds: val?.assetIds ?? [],
  }));

const SINGLE_SLOT_REF_SCHEMA = z
  .union([
    z.object({ mediaId: NON_EMPTY_ID }).strict(),
    z.object({ assetId: NON_EMPTY_ID }).strict(),
  ]);

const SLOT_VALUE_SCHEMA = z.union([
  z.null(),
  z.undefined(),
  SINGLE_SLOT_REF_SCHEMA,
  z
    .array(SINGLE_SLOT_REF_SCHEMA)
    .max(MAX_SLOT_LIST_ITEMS, `At most ${MAX_SLOT_LIST_ITEMS} items are allowed per slot list`),
]);

const SLOTS_INPUT_SCHEMA = z
  .unknown()
  .optional()
  .transform((val, ctx) => {
    if (val === null || val === undefined) return {};
    if (!isPlainObject(val)) {
      ctx.addIssue({ code: "custom", message: "Expected a plain JSON object" });
      return z.NEVER;
    }
    const ownKeys = Object.getOwnPropertyNames(val);
    let hasError = false;
    if (ownKeys.length > MAX_RESOLVE_SLOTS) {
      ctx.addIssue({ code: "custom", message: `At most ${MAX_RESOLVE_SLOTS} slots are allowed` });
      hasError = true;
    }
    const out = {};
    for (const key of ownKeys) {
      const trimmed = key.trim();
      if (FORBIDDEN_PROTOTYPE_KEYS.has(key) || FORBIDDEN_PROTOTYPE_KEYS.has(trimmed)) {
        ctx.addIssue({ code: "custom", path: [key], message: `Slot key "${key}" is forbidden` });
        hasError = true;
      } else if (trimmed.length === 0) {
        ctx.addIssue({ code: "custom", path: [key], message: "Slot name must be non-empty" });
        hasError = true;
      } else {
        const entryRes = SLOT_VALUE_SCHEMA.safeParse(val[key]);
        if (!entryRes.success) {
          hasError = true;
          for (const issue of entryRes.error.issues) ctx.addIssue({ ...issue, path: [key, ...issue.path] });
        } else {
          setOwnProp(out, trimmed, entryRes.data);
        }
      }
    }
    return hasError ? z.NEVER : out;
  });

function isCompletedHttpMediaRecord(record) {
  if (!record || typeof record !== "object") return false;
  if (typeof record.url !== "string") return false;
  const trimmed = record.url.trim();
  if (!trimmed.startsWith("http://") && !trimmed.startsWith("https://")) return false;
  if (typeof record.status === "string" && record.status.trim().toLowerCase() !== "success") {
    return false;
  }
  return true;
}

function normalizeCharacterTraits(rawTraits) {
  if (Array.isArray(rawTraits)) {
    return rawTraits.map((t) => (typeof t === "string" ? t.trim() : "")).filter(Boolean);
  }
  if (rawTraits && typeof rawTraits === "object") {
    const out = [];
    for (const [k, v] of Object.entries(rawTraits)) {
      if (v === null || v === undefined) continue;
      const valStr = Array.isArray(v) ? v.filter(Boolean).join(", ") : String(v).trim();
      if (valStr) out.push(`${k}: ${valStr}`);
    }
    return out;
  }
  return [];
}

function dedupeHttpUrls(rawUrls) {
  if (!Array.isArray(rawUrls)) return [];
  const seen = new Set();
  const out = [];
  for (const url of rawUrls) {
    if (typeof url !== "string") continue;
    const trimmed = url.trim();
    if (!trimmed || (!trimmed.startsWith("http://") && !trimmed.startsWith("https://"))) continue;
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function toMediaEntry(id, record) {
  const cleanUrl = record.url.trim();
  const mediaType =
    record.mediaType ||
    record.media_type ||
    inferMediaType({ url: cleanUrl, mimeType: record.mimeType || record.mime_type });
  return { id, url: cleanUrl, mediaType };
}

function requirePortFn(workspace, fnName, nodeId) {
  if (!workspace || typeof workspace[fnName] !== "function") {
    throw new FlowInfrastructureError(`Flow workspace port (${fnName}) is not configured`, {
      code: "FLOW_WORKSPACE_PORT_UNAVAILABLE",
      kind: "permanent",
      statusCode: 500,
      nodeId,
    });
  }
  return workspace[fnName];
}

function maybeMapWorkspaceResolveError(err, nodeId) {
  if (!err || typeof err !== "object") return null;
  if (
    err instanceof FlowValidationError ||
    err instanceof FlowNotFoundError ||
    err instanceof FlowInfrastructureError
  ) {
    return err;
  }

  const status = err.statusCode ?? err.status ?? null;
  const name = err.name || "";

  if (
    status === 404 ||
    name === "WorkspaceNotFoundError" ||
    name === "MediaNotFoundError" ||
    name === "CharactersNotFoundError" ||
    name === "ElementsNotFoundError"
  ) {
    return new FlowNotFoundError(err.message || "Referenced workspace resource not found", {
      code: "FLOW_RESOLVE_MEDIA_NOT_FOUND",
      nodeId,
      context: err.code ? { upstreamCode: err.code } : {},
      cause: err,
    });
  }

  if (
    status === 400 ||
    status === 409 ||
    name === "WorkspaceValidationError" ||
    name === "MediaValidationError" ||
    name === "CharactersValidationError" ||
    name === "ElementsValidationError" ||
    name === "ValidationError"
  ) {
    return new FlowValidationError(err.message || "Invalid workspace resolve parameters", {
      code: "FLOW_RESOLVE_MEDIA_INVALID",
      statusCode: status === 409 ? 409 : 400,
      nodeId,
      context: err.code ? { upstreamCode: err.code } : {},
      cause: err,
    });
  }

  return null;
}

export const resolveMediaNode = {
  defaultTimeoutMs: DEFAULT_RESOLVE_MEDIA_TIMEOUT_MS,

  description: {
    name: "workspace.resolve_media",
    version: 1,
    visibility: "system",
    layer: "base",
    displayName: "Resolve Workspace Media",
    category: "workspace",
    summary:
      "Symmetric Workspace ID resolver accepting `references` (characterIds, elementIds, mediaIds, assetIds) and open `slots` ({ [key]: { mediaId } | { assetId } | Array | null }) via separate Workspace getters with fail-closed userId ownership checks. Returns { references, slots, status }.",
    capabilities: ["workspace.resolve_media"],
    defaultTimeoutMs: DEFAULT_RESOLVE_MEDIA_TIMEOUT_MS,
    inputs: [{ key: "main", type: "main", displayName: "Input", required: false }],
    outputs: [{ key: "main", type: "main", displayName: "Resolved Media" }],
    properties: [
      {
        key: "references",
        displayName: "References (IDs)",
        type: "json",
        supportsExpressions: true,
        required: false,
      },
      {
        key: "slots",
        displayName: "Named Media Slots (IDs)",
        type: "json",
        supportsExpressions: true,
        required: false,
      },
    ],
  },

  paramsSchema: z
    .object({
      references: REFERENCES_INPUT_SCHEMA,
      slots: SLOTS_INPUT_SCHEMA,
      timeoutMs: z.number().positive().optional(),
    })
    .strict(),

  async execute(ctx) {
    const { references, slots } = ctx.params;
    const { characterIds, elementIds, mediaIds, assetIds } = references;
    const slotEntries = Object.entries(slots);

    let needsMediaPort = mediaIds.length > 0;
    let needsAssetPort = assetIds.length > 0;
    for (const [, spec] of slotEntries) {
      if (!spec) continue;
      const list = Array.isArray(spec) ? spec : [spec];
      for (const item of list) {
        if ("mediaId" in item) needsMediaPort = true;
        if ("assetId" in item) needsAssetPort = true;
      }
    }

    const hasAnyWork =
      characterIds.length > 0 ||
      elementIds.length > 0 ||
      needsMediaPort ||
      needsAssetPort;

    if (!hasAnyWork) {
      const emptySlots = {};
      for (const [key, spec] of slotEntries) {
        setOwnProp(emptySlots, key, Array.isArray(spec) ? [] : null);
      }
      return {
        kind: "output",
        outputs: [
          [
            {
              json: {
                references: { characters: [], elements: [], media: [] },
                slots: emptySlots,
                status: "completed",
              },
            },
          ],
        ],
      };
    }

    const userId = typeof ctx.userId === "string" ? ctx.userId.trim() : "";
    if (!userId) {
      throw new FlowValidationError("userId is required to execute workspace.resolve_media", {
        code: "FLOW_USER_ID_REQUIRED",
        statusCode: 400,
        nodeId: ctx.nodeId,
      });
    }

    const getCharacterPromptContext =
      characterIds.length > 0 ? requirePortFn(ctx.workspace, "getCharacterPromptContext", ctx.nodeId) : null;
    const getElementPromptContext =
      elementIds.length > 0 ? requirePortFn(ctx.workspace, "getElementPromptContext", ctx.nodeId) : null;
    const assertWorkspaceOwns =
      needsMediaPort || needsAssetPort
        ? requirePortFn(ctx.workspace, "assertWorkspaceOwns", ctx.nodeId)
        : null;
    const getMediaById = needsMediaPort ? requirePortFn(ctx.workspace, "getMediaById", ctx.nodeId) : null;
    const getAssetPrimaryMedia = needsAssetPort
      ? requirePortFn(ctx.workspace, "getAssetPrimaryMedia", ctx.nodeId)
      : null;

    const resolveSingleMedia = async (mId) => {
      const owned = await assertWorkspaceOwns("media", mId, userId);
      if (!owned || (owned.id && owned.id !== mId)) {
        throw new FlowNotFoundError(`Media "${mId}" not found`, {
          code: "FLOW_RESOLVE_MEDIA_NOT_FOUND",
          nodeId: ctx.nodeId,
        });
      }
      const record = await getMediaById(mId);
      if (!isCompletedHttpMediaRecord(record)) {
        throw new FlowValidationError(`Media "${mId}" is not ready or has no usable URL`, {
          code: "FLOW_RESOLVE_MEDIA_INVALID",
          statusCode: 400,
          nodeId: ctx.nodeId,
        });
      }
      return toMediaEntry(mId, record);
    };

    const resolveSingleAsset = async (aId) => {
      await assertWorkspaceOwns("asset", aId, userId);
      const primary = await getAssetPrimaryMedia(aId);
      if (!isCompletedHttpMediaRecord(primary)) {
        throw new FlowValidationError(`Asset "${aId}" has no ready primary media URL`, {
          code: "FLOW_RESOLVE_MEDIA_INVALID",
          statusCode: 400,
          nodeId: ctx.nodeId,
        });
      }
      return toMediaEntry(aId, primary);
    };

    const resolveSlotDescriptor = async (descriptor) => {
      const resolved = "mediaId" in descriptor
        ? await resolveSingleMedia(descriptor.mediaId)
        : await resolveSingleAsset(descriptor.assetId);
      return resolved.url;
    };

    try {
      const [characters, elements, directMedia, assetMedia, resolvedSlotPairs] = await Promise.all([
        Promise.all(
          characterIds.map(async (charId) => {
            const charCtx = await getCharacterPromptContext({ characterId: charId, userId });
            return {
              id: charId,
              name: charCtx?.name || "",
              description: charCtx?.description || "",
              traits: normalizeCharacterTraits(charCtx?.traits),
              media: dedupeHttpUrls(charCtx?.referenceMediaUrls),
            };
          })
        ),

        elementIds.length === 0
          ? Promise.resolve([])
          : getElementPromptContext({ elementIds, userId }).then((elemRes) =>
              (Array.isArray(elemRes?.elements) ? elemRes.elements : []).map((elem, i) => ({
                id: elementIds[i] || elem.id,
                name: elem?.name || "",
                description: elem?.description || "",
                guidelines: elem?.guidelines || "",
                media: dedupeHttpUrls(elem?.referenceMediaUrls),
              }))
            ),

        Promise.all(mediaIds.map(resolveSingleMedia)),
        Promise.all(assetIds.map(resolveSingleAsset)),

        Promise.all(
          slotEntries.map(async ([slotKey, spec]) => {
            if (spec === null || spec === undefined) {
              return [slotKey, null];
            }
            if (Array.isArray(spec)) {
              const urls = await Promise.all(spec.map(resolveSlotDescriptor));
              return [slotKey, urls];
            }
            const url = await resolveSlotDescriptor(spec);
            return [slotKey, url];
          })
        ),
      ]);

      const resolvedSlots = {};
      for (const [key, value] of resolvedSlotPairs) {
        setOwnProp(resolvedSlots, key, value);
      }

      return {
        kind: "output",
        outputs: [
          [
            {
              json: {
                references: {
                  characters,
                  elements,
                  media: [...directMedia, ...assetMedia],
                },
                slots: resolvedSlots,
                status: "completed",
              },
            },
          ],
        ],
      };
    } catch (err) {
      const mapped = maybeMapWorkspaceResolveError(err, ctx.nodeId);
      if (mapped) throw mapped;
      throw err;
    }
  },
};

export default resolveMediaNode;
