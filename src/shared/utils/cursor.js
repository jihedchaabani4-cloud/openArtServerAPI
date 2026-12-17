/**
 * Opaque Keyset Pagination Cursor & Query Parameter Utilities (#shared)
 *
 * Pure kernel module: zero Express, DB, or Redis coupling.
 * Supports:
 *   - mode === "timestamp": { v: 1, t: <strict ISO-8601 UTC>, id: <strict UUID> }
 *   - mode === "folder":    { v: 1, p: <non-negative int>, n: <string 1..100>, id: <strict UUID> }
 */
import { ValidationError } from "../errors/AppError.js";

const BASE64URL_REGEX = /^[A-Za-z0-9_-]+$/;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_UTC_REGEX = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|\+00:00)$/;
const MAX_CURSOR_LENGTH = 1024;
const POSITIVE_INT_REGEX = /^\d+$/;

function createInvalidCursorError(message = "Invalid pagination cursor.") {
  const err = new ValidationError("invalid_cursor", message, {
    statusCode: 400,
    context: { param: "cursor" },
  });
  err.param = "cursor";
  return err;
}

function isStrictIsoUtcTimestamp(value) {
  if (typeof value !== "string") return false;
  const match = ISO_UTC_REGEX.exec(value);
  if (!match) return false;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);

  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return false;
  }

  const parsedDate = new Date(value);
  if (Number.isNaN(parsedDate.getTime())) return false;

  return (
    parsedDate.getUTCFullYear() === year &&
    parsedDate.getUTCMonth() + 1 === month &&
    parsedDate.getUTCDate() === day &&
    parsedDate.getUTCHours() === hour &&
    parsedDate.getUTCMinutes() === minute &&
    parsedDate.getUTCSeconds() === second
  );
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasExactKeys(obj, expectedKeys) {
  const keys = Object.keys(obj);
  if (keys.length !== expectedKeys.length) return false;
  return expectedKeys.every((k) => Object.prototype.hasOwnProperty.call(obj, k));
}

/**
 * Encodes a pagination cursor payload object as a base64url string.
 *
 * @param {object} payload
 * @returns {string}
 */
export function encodeCursor(payload) {
  if (!isPlainObject(payload)) {
    throw createInvalidCursorError("Cursor payload must be a plain object.");
  }
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

/**
 * Decodes and strictly validates an opaque base64url pagination cursor.
 * Throws ValidationError (400, code: "invalid_cursor", param: "cursor") on any tamper or malformed input.
 *
 * @param {string} rawCursor
 * @param {{ mode?: "timestamp" | "folder" }} [options]
 * @returns {{ v: 1, t: string, id: string } | { v: 1, p: number, n: string, id: string }}
 */
export function decodeCursor(rawCursor, { mode = "timestamp" } = {}) {
  if (
    typeof rawCursor !== "string" ||
    rawCursor.length === 0 ||
    rawCursor.length > MAX_CURSOR_LENGTH ||
    !BASE64URL_REGEX.test(rawCursor)
  ) {
    throw createInvalidCursorError();
  }

  let decodedStr;
  try {
    const buf = Buffer.from(rawCursor, "base64url");
    if (buf.length === 0 || buf.toString("base64url") !== rawCursor) {
      throw createInvalidCursorError();
    }
    decodedStr = buf.toString("utf8");
  } catch (err) {
    if (err instanceof ValidationError) throw err;
    throw createInvalidCursorError();
  }

  let parsed;
  try {
    parsed = JSON.parse(decodedStr);
  } catch {
    throw createInvalidCursorError();
  }

  if (!isPlainObject(parsed) || parsed.v !== 1) {
    throw createInvalidCursorError();
  }

  if (mode === "timestamp") {
    if (!hasExactKeys(parsed, ["v", "t", "id"])) {
      throw createInvalidCursorError();
    }
    if (!isStrictIsoUtcTimestamp(parsed.t)) {
      throw createInvalidCursorError();
    }
    if (typeof parsed.id !== "string" || !UUID_REGEX.test(parsed.id)) {
      throw createInvalidCursorError();
    }
    return { v: 1, t: parsed.t, id: parsed.id };
  }

  if (mode === "folder") {
    if (!hasExactKeys(parsed, ["v", "p", "n", "id"])) {
      throw createInvalidCursorError();
    }
    if (
      typeof parsed.p !== "number" ||
      !Number.isInteger(parsed.p) ||
      !Number.isSafeInteger(parsed.p) ||
      parsed.p < 0
    ) {
      throw createInvalidCursorError();
    }
    if (typeof parsed.n !== "string" || parsed.n.length < 1 || parsed.n.length > 100) {
      throw createInvalidCursorError();
    }
    if (typeof parsed.id !== "string" || !UUID_REGEX.test(parsed.id)) {
      throw createInvalidCursorError();
    }
    return { v: 1, p: parsed.p, n: parsed.n, id: parsed.id };
  }

  throw createInvalidCursorError();
}

/**
 * Parses and validates standard /v1 pagination query parameters (`limit` and `cursor`).
 *
 * @param {Record<string, unknown>} [query]
 * @param {{ defaultLimit?: number, maxLimit?: number, mode?: "timestamp" | "folder" }} [options]
 * @returns {{ limit: number, cursor: string | null, decodedCursor: object | null }}
 */
export function parsePaginationParams(
  query = {},
  { defaultLimit = 20, maxLimit = 100, mode = "timestamp" } = {}
) {
  const safeQuery = query && typeof query === "object" ? query : {};

  let limit = defaultLimit;
  const rawLimit = safeQuery.limit;
  if (rawLimit !== undefined && rawLimit !== null && rawLimit !== "") {
    let parsedLimit = NaN;
    if (typeof rawLimit === "number" && Number.isInteger(rawLimit)) {
      parsedLimit = rawLimit;
    } else if (typeof rawLimit === "string" && POSITIVE_INT_REGEX.test(rawLimit.trim())) {
      parsedLimit = Number.parseInt(rawLimit.trim(), 10);
    }

    if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > maxLimit) {
      const err = new ValidationError(
        "invalid_parameter",
        `limit must be an integer between 1 and ${maxLimit}.`,
        {
          statusCode: 400,
          context: { param: "limit", max: maxLimit },
        }
      );
      err.param = "limit";
      err.details = { max: maxLimit };
      throw err;
    }
    limit = parsedLimit;
  }

  const rawCursor = safeQuery.cursor;
  if (rawCursor === undefined || rawCursor === null || rawCursor === "") {
    return { limit, cursor: null, decodedCursor: null };
  }

  const decodedCursor = decodeCursor(rawCursor, { mode });
  return { limit, cursor: rawCursor, decodedCursor };
}

export default {
  encodeCursor,
  decodeCursor,
  parsePaginationParams,
};
