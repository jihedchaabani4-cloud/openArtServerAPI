/**
 * Built-in Prepare Prompt Public Base Node (`core.prepare_prompt@1`, visibility: "public").
 *
 * 100% pure, DB-free, and model-agnostic under Rule R21 (imports ONLY `#shared` and `./urlUtils.js`):
 *   - Takes raw `prompt` + typed reference lists (`characters`, `elements`, `media`)
 *     plus optional `maxMedia`.
 *   - Resolves fixed `<type:id>` tags (`<character:id>`, `<element:id>`, `<media:id>`,
 *     `<asset:id>`) by exact ID and cleanly strips unresolved tags.
 *   - Organizes unique public HTTP(S) URLs cleanly by media kind:
 *       - `images[]` -> `@image1..N`
 *       - `videos[]` -> `@video1..M`
 *       - `audio[]`  -> `@audio1..K`
 *   - Disambiguates colliding entity names, deduplicates shared URLs across entities
 *     without redundant standalone entries, and appends a clean `[Reference Guide]`.
 *   - Outputs `{ prompt, images, videos, audio, status: "completed" }`.
 */
import { z, inferMediaType } from "#shared";
import { createPublicHttpUrlSchema } from "./urlUtils.js";

export const DEFAULT_PREPARE_PROMPT_TIMEOUT_MS = 10_000;
export const MAX_PREPARE_PROMPT_BYTES = 32_768;
export const MAX_PREPARE_MEDIA_LIMIT = 50;

const INLINE_REF_TAG_RE = /<(character|element|media|asset):([^>\s]+)>/gi;
const PUBLIC_URL_SCHEMA = createPublicHttpUrlSchema("Media URL");

const CHARACTER_ENTRY_SCHEMA = z.object({
  id: z.string().trim().min(1).optional(),
  name: z.string().trim().optional().default(""),
  description: z.string().nullish(),
  traits: z
    .union([z.array(z.string()), z.record(z.string(), z.unknown())])
    .nullish(),
  media: z.array(PUBLIC_URL_SCHEMA).optional().default([]),
});

const ELEMENT_ENTRY_SCHEMA = z.object({
  id: z.string().trim().min(1).optional(),
  name: z.string().trim().optional().default(""),
  description: z.string().nullish(),
  guidelines: z.string().nullish(),
  media: z.array(PUBLIC_URL_SCHEMA).optional().default([]),
});

const MEDIA_ENTRY_SCHEMA = z.union([
  PUBLIC_URL_SCHEMA,
  z.object({
    id: z.string().trim().min(1).optional(),
    url: PUBLIC_URL_SCHEMA,
    name: z.string().trim().optional(),
    mediaType: z.string().trim().optional(),
  }),
]);

function normalizeTraits(traits) {
  if (Array.isArray(traits)) {
    return traits.map((t) => (typeof t === "string" ? t.trim() : "")).filter(Boolean);
  }
  if (traits && typeof traits === "object") {
    const out = [];
    for (const [k, v] of Object.entries(traits)) {
      if (v === null || v === undefined) continue;
      const valStr = Array.isArray(v) ? v.filter(Boolean).join(", ") : String(v).trim();
      if (valStr) out.push(`${k}: ${valStr}`);
    }
    return out;
  }
  return [];
}

function assignUniqueDisplayLabels(entities) {
  const counts = new Map();
  for (const entity of entities) {
    const key = entity.baseName.toLowerCase();
    counts.set(key, (counts.get(key) || 0) + 1);
  }

  const seen = new Map();
  for (const entity of entities) {
    const key = entity.baseName.toLowerCase();
    if (counts.get(key) > 1) {
      const idx = (seen.get(key) || 0) + 1;
      seen.set(key, idx);
      entity.displayName = `${entity.baseName} #${idx}`;
    } else {
      entity.displayName = entity.baseName;
    }
  }
}

export const preparePromptNode = {
  defaultTimeoutMs: DEFAULT_PREPARE_PROMPT_TIMEOUT_MS,

  description: {
    name: "core.prepare_prompt",
    version: 1,
    visibility: "public",
    layer: "base",
    displayName: "Prepare Prompt",
    category: "core",
    summary:
      "Pure DB-free prompt organizer that resolves <character:id>, <element:id>, <media:id>, and <asset:id> tags from characters[], elements[], and media[], groups unique URLs into images[] (@image1..N), videos[] (@video1..M), and audio[] (@audio1..K), appends [Reference Guide], and returns { prompt, images, videos, audio, status }.",
    capabilities: ["core.prepare_prompt"],
    defaultTimeoutMs: DEFAULT_PREPARE_PROMPT_TIMEOUT_MS,
    inputs: [{ key: "main", type: "main", displayName: "Input", required: false }],
    outputs: [{ key: "main", type: "main", displayName: "Prepared Prompt" }],
    properties: [
      {
        key: "prompt",
        displayName: "Prompt",
        type: "string",
        multiline: true,
        supportsExpressions: true,
        required: false,
      },
      {
        key: "characters",
        displayName: "Characters",
        type: "json",
        supportsExpressions: true,
        required: false,
      },
      {
        key: "elements",
        displayName: "Elements",
        type: "json",
        supportsExpressions: true,
        required: false,
      },
      {
        key: "media",
        displayName: "Media References",
        type: "json",
        supportsExpressions: true,
        required: false,
      },
      {
        key: "maxMedia",
        displayName: "Max Media URLs",
        type: "number",
        supportsExpressions: true,
        required: false,
      },
    ],
  },

  paramsSchema: z
    .object({
      prompt: z
        .string()
        .nullish()
        .transform((v) => (typeof v === "string" ? v.trim() : ""))
        .refine(
          (v) => Buffer.byteLength(v, "utf8") <= MAX_PREPARE_PROMPT_BYTES,
          `prompt must not exceed ${MAX_PREPARE_PROMPT_BYTES} UTF-8 bytes`
        ),
      characters: z
        .array(CHARACTER_ENTRY_SCHEMA)
        .nullish()
        .transform((v) => (Array.isArray(v) ? v : [])),
      elements: z
        .array(ELEMENT_ENTRY_SCHEMA)
        .nullish()
        .transform((v) => (Array.isArray(v) ? v : [])),
      media: z
        .array(MEDIA_ENTRY_SCHEMA)
        .nullish()
        .transform((v) => (Array.isArray(v) ? v : [])),
      maxMedia: z
        .number()
        .int()
        .min(1)
        .max(MAX_PREPARE_MEDIA_LIMIT)
        .nullish(),
      timeoutMs: z.number().positive().optional(),
    })
    .strict(),

  async execute(ctx) {
    const { prompt: rawPrompt, characters, elements, media, maxMedia } = ctx.params;
    const cap = typeof maxMedia === "number" ? maxMedia : null;

    const images = [];
    const videos = [];
    const audio = [];
    const urlToTag = new Map();
    const entityClaimedTags = new Set();

    const buckets = {
      image: { list: images, prefix: "@image" },
      video: { list: videos, prefix: "@video" },
      audio: { list: audio, prefix: "@audio" },
    };

    const registerUrl = (url, { mediaType = null, claimedByEntity = false } = {}) => {
      const clean = typeof url === "string" ? url.trim() : "";
      if (!clean) return null;

      let tag = urlToTag.get(clean) || null;
      if (!tag) {
        const total = images.length + videos.length + audio.length;
        if (cap !== null && total >= cap) {
          return null;
        }
        const kind = inferMediaType({ url: clean, mediaType });
        const bucket = buckets[kind] || buckets.image;
        const idx = bucket.list.push(clean);
        tag = `${bucket.prefix}${idx}`;
        urlToTag.set(clean, tag);
      }

      if (claimedByEntity) {
        entityClaimedTags.add(tag);
      }
      return tag;
    };

    const charLookup = new Map();
    const elemLookup = new Map();
    const mediaLookup = new Map();

    const preparedCharacters = characters.map((char, idx) => {
      const refTags = [];
      for (const u of char.media || []) {
        const tag = registerUrl(u, { claimedByEntity: true });
        if (tag && !refTags.includes(tag)) refTags.push(tag);
      }
      const normalized = {
        baseName: char.name || `Character ${idx + 1}`,
        displayName: "",
        description: typeof char.description === "string" ? char.description.trim() : "",
        traits: normalizeTraits(char.traits),
        refTags,
      };
      if (char.id) charLookup.set(char.id, normalized);
      return normalized;
    });

    const preparedElements = elements.map((elem, idx) => {
      const refTags = [];
      for (const u of elem.media || []) {
        const tag = registerUrl(u, { claimedByEntity: true });
        if (tag && !refTags.includes(tag)) refTags.push(tag);
      }
      const normalized = {
        baseName: elem.name || `Element ${idx + 1}`,
        displayName: "",
        description: typeof elem.description === "string" ? elem.description.trim() : "",
        guidelines: typeof elem.guidelines === "string" ? elem.guidelines.trim() : "",
        refTags,
      };
      if (elem.id) elemLookup.set(elem.id, normalized);
      return normalized;
    });

    assignUniqueDisplayLabels([...preparedCharacters, ...preparedElements]);

    const standaloneMediaEntries = [];
    const seenStandaloneTags = new Set();
    for (const entry of media) {
      const url = typeof entry === "string" ? entry : entry.url;
      const explicitType = typeof entry === "object" ? entry.mediaType || null : null;
      const mediaKind = inferMediaType({ url, mediaType: explicitType });
      const refTag = registerUrl(url, { mediaType: mediaKind, claimedByEntity: false });
      const customName = typeof entry === "object" && entry.name ? entry.name.trim() : "";
      const normalized = {
        customName,
        kindLabel: `${mediaKind} reference`,
        refTag,
        url,
      };

      if (typeof entry === "object" && entry.id) {
        mediaLookup.set(entry.id, normalized);
      }

      if (refTag && !entityClaimedTags.has(refTag) && !seenStandaloneTags.has(refTag)) {
        seenStandaloneTags.add(refTag);
        standaloneMediaEntries.push(normalized);
      }
    }

    // Rewrite fixed-format `<type:id>` inline tags (unknown tags are cleanly stripped)
    const rewrittenPrompt = rawPrompt
      ? rawPrompt
          .replace(INLINE_REF_TAG_RE, (_match, rawKind, rawId) => {
            const kind = rawKind.toLowerCase();
            const id = rawId.trim();
            if (kind === "character") {
              const found = charLookup.get(id);
              return found ? `@${found.displayName}` : "";
            }
            if (kind === "element") {
              const found = elemLookup.get(id);
              return found ? `@${found.displayName}` : "";
            }
            const found = mediaLookup.get(id);
            return found?.refTag || "";
          })
          .replace(/[ \t]{2,}/g, " ")
          .replace(/ *\n */g, "\n")
          .trim()
      : "";

    const guideLines = [];

    for (const char of preparedCharacters) {
      const card = [`@${char.displayName} (character)`];
      if (char.description) card.push(`  description: ${char.description}`);
      if (char.traits.length > 0) card.push(`  traits: ${char.traits.join(", ")}`);
      if (char.refTags.length > 0) card.push(`  visual references: ${char.refTags.join(", ")}`);
      guideLines.push(card.join("\n"));
    }

    for (const elem of preparedElements) {
      const card = [`@${elem.displayName} (element)`];
      if (elem.description) card.push(`  description: ${elem.description}`);
      if (elem.guidelines) card.push(`  guidelines: ${elem.guidelines}`);
      if (elem.refTags.length > 0) card.push(`  visual references: ${elem.refTags.join(", ")}`);
      guideLines.push(card.join("\n"));
    }

    for (const item of standaloneMediaEntries) {
      if (item.customName) {
        guideLines.push(`${item.customName} (${item.kindLabel}) — ${item.refTag}`);
      } else {
        guideLines.push(`${item.refTag} (${item.kindLabel})`);
      }
    }

    const referenceGuide = guideLines.length > 0 ? `[Reference Guide]\n${guideLines.join("\n\n")}` : "";
    const finalPrompt = referenceGuide
      ? `${rewrittenPrompt}${rewrittenPrompt ? "\n\n" : ""}${referenceGuide}`.trim()
      : rewrittenPrompt;

    return {
      kind: "output",
      outputs: [
        [
          {
            json: {
              prompt: finalPrompt,
              images,
              videos,
              audio,
              status: "completed",
            },
          },
        ],
      ],
    };
  },
};

export default preparePromptNode;
