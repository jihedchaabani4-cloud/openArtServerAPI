/**
 * Built-in Save Media System Base Node (`workspace.save_media@1`, visibility: "system").
 *
 * Pure under Rule R21 (zero static `#workspace/tools` import — delegates strictly to
 * the injected `ctx.workspace.saveMedia` port):
 *   - `url` (required): public http(s) media URL (SSRF-checked).
 *   - Update mode (`mediaId` provided): saves the uploaded permanent URL into that
 *     existing `media` row regardless of its current status, ignoring `projectId`
 *     and `folderId` even if sent alongside `mediaId`.
 *   - Create mode (`mediaId` omitted — default): requires an explicit `projectId`
 *     (no hidden default project fallback) and accepts optional `folderId` and
 *     optional `displayName`.
 *   - Returns `{ mediaId, assetId, url, status: "completed" }`.
 */
import { z } from "#shared";
import {
  FlowExecutionError,
  FlowInfrastructureError,
  FlowNotFoundError,
  FlowValidationError,
} from "../errors.js";
import { createPublicHttpUrlSchema } from "./urlUtils.js";

export const DEFAULT_SAVE_MEDIA_TIMEOUT_MS = 120_000;
export const MAX_DISPLAY_NAME_LENGTH = 200;

const OPTIONAL_ID_SCHEMA = z
  .string()
  .nullish()
  .transform((val) => {
    if (typeof val !== "string") return undefined;
    const trimmed = val.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  });

const OPTIONAL_DISPLAY_NAME_SCHEMA = z
  .string()
  .nullish()
  .transform((val) => {
    if (typeof val !== "string") return undefined;
    const trimmed = val.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  })
  .refine(
    (val) => val === undefined || val.length <= MAX_DISPLAY_NAME_LENGTH,
    `displayName must not exceed ${MAX_DISPLAY_NAME_LENGTH} characters`
  );

function maybeMapWorkspaceError(err, nodeId) {
  if (!err || typeof err !== "object") return null;
  if (err instanceof FlowValidationError || err instanceof FlowNotFoundError) return err;

  const status = err.statusCode ?? err.status ?? null;
  const name = err.name || "";

  if (
    status === 404 ||
    name === "WorkspaceNotFoundError" ||
    name === "MediaNotFoundError"
  ) {
    return new FlowNotFoundError(err.message || "Workspace target resource not found", {
      code: "FLOW_SAVE_MEDIA_NOT_FOUND",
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
    name === "ValidationError" ||
    name === "WorkspaceConflictError" ||
    name === "MediaConflictError"
  ) {
    return new FlowValidationError(err.message || "Invalid workspace save parameters", {
      code: status === 409 ? "FLOW_SAVE_MEDIA_CONFLICT" : "FLOW_SAVE_MEDIA_INVALID",
      statusCode: status === 409 ? 409 : 400,
      nodeId,
      context: err.code ? { upstreamCode: err.code } : {},
      cause: err,
    });
  }

  return null;
}

export const saveMediaNode = {
  defaultTimeoutMs: DEFAULT_SAVE_MEDIA_TIMEOUT_MS,

  description: {
    name: "workspace.save_media",
    version: 1,
    visibility: "system",
    layer: "base",
    displayName: "Save Media",
    category: "workspace",
    summary:
      "Persists a media URL to Workspace Storage and DB. Updates an existing mediaId (any status, ignoring projectId/folderId) or creates a new Asset + Media under a required projectId and optional folderId.",
    capabilities: ["workspace.save_media"],
    defaultTimeoutMs: DEFAULT_SAVE_MEDIA_TIMEOUT_MS,
    inputs: [{ key: "main", type: "main", displayName: "Input", required: false }],
    outputs: [{ key: "main", type: "main", displayName: "Saved Media" }],
    properties: [
      {
        key: "url",
        displayName: "Media URL",
        type: "string",
        supportsExpressions: true,
        required: true,
      },
      {
        key: "projectId",
        displayName: "Project ID",
        type: "string",
        supportsExpressions: true,
        required: false,
      },
      {
        key: "folderId",
        displayName: "Folder ID",
        type: "string",
        supportsExpressions: true,
        required: false,
      },
      {
        key: "mediaId",
        displayName: "Existing Media ID",
        type: "string",
        supportsExpressions: true,
        required: false,
      },
      {
        key: "displayName",
        displayName: "Display Name",
        type: "string",
        supportsExpressions: true,
        required: false,
      },
    ],
  },

  paramsSchema: z
    .object({
      url: createPublicHttpUrlSchema("url"),
      projectId: OPTIONAL_ID_SCHEMA,
      folderId: OPTIONAL_ID_SCHEMA,
      mediaId: OPTIONAL_ID_SCHEMA,
      displayName: OPTIONAL_DISPLAY_NAME_SCHEMA,
      timeoutMs: z.number().positive().optional(),
    })
    .strict()
    .superRefine((data, ctx) => {
      if (!data.mediaId && !data.projectId) {
        ctx.addIssue({
          code: "custom",
          path: ["projectId"],
          message: "projectId is required when mediaId is not provided",
        });
      }
    }),

  async execute(ctx) {
    if (!ctx.workspace || typeof ctx.workspace.saveMedia !== "function") {
      throw new FlowInfrastructureError("Flow workspace port (saveMedia) is not configured", {
        code: "FLOW_WORKSPACE_PORT_UNAVAILABLE",
        kind: "permanent",
        statusCode: 500,
        nodeId: ctx.nodeId,
      });
    }

    const userId = typeof ctx.userId === "string" ? ctx.userId.trim() : "";
    if (!userId) {
      throw new FlowValidationError("userId is required to execute workspace.save_media", {
        code: "FLOW_USER_ID_REQUIRED",
        statusCode: 400,
        nodeId: ctx.nodeId,
      });
    }

    const { url, projectId, folderId, mediaId, displayName } = ctx.params;

    // When mediaId is provided, update that existing row and ignore projectId/folderId.
    const savePayload = mediaId
      ? {
          userId,
          url,
          mediaId,
          ...(displayName ? { displayName } : {}),
        }
      : {
          userId,
          url,
          projectId,
          ...(folderId ? { folderId } : {}),
          ...(displayName ? { displayName } : {}),
        };

    let saved;
    try {
      saved = await ctx.workspace.saveMedia(savePayload);
    } catch (err) {
      const mapped = maybeMapWorkspaceError(err, ctx.nodeId);
      if (mapped) throw mapped;
      throw err;
    }

    const savedMediaId = typeof saved?.mediaId === "string" ? saved.mediaId.trim() : "";
    const savedUrl = typeof saved?.url === "string" ? saved.url.trim() : "";
    if (!savedMediaId || !savedUrl) {
      throw new FlowExecutionError("workspace.saveMedia did not return a valid mediaId and url", {
        code: "FLOW_SAVE_MEDIA_OUTPUT_MISSING",
        kind: "permanent",
        statusCode: 502,
        nodeId: ctx.nodeId,
      });
    }

    return {
      kind: "output",
      outputs: [
        [
          {
            json: {
              mediaId: savedMediaId,
              assetId: saved?.assetId ?? null,
              url: savedUrl,
              status: "completed",
            },
          },
        ],
      ],
    };
  },
};

export default saveMediaNode;
