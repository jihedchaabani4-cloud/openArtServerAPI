/**
 * Pure keyset pagination cursor timestamp & UUID validation helpers for `flow-engine` DB repositories.
 *
 * Strictly confined under Rule R21 (`internal/db/**` imports ONLY `../errors.js`).
 */
import { FlowValidationError } from "../errors.js";

export const STRICT_ISO_UTC_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|\+00:00)$/;
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function normalizeCursorTimestamp(raw) {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (STRICT_ISO_UTC_RE.test(trimmed)) return trimmed;
    const pgUtcNormalized = trimmed.replace(" ", "T").replace(/\+00$/, "+00:00");
    if (STRICT_ISO_UTC_RE.test(pgUtcNormalized)) return pgUtcNormalized;
  }
  const parsed = new Date(raw);
  if (!Number.isNaN(parsed.getTime())) {
    return parsed.toISOString();
  }
  return String(raw || "");
}

export function assertValidTimestampCursor(cursor) {
  const safeT = typeof cursor?.t === "string" ? cursor.t.trim() : "";
  const safeId = typeof cursor?.id === "string" ? cursor.id.trim() : "";
  if (
    !cursor ||
    typeof cursor !== "object" ||
    Array.isArray(cursor) ||
    !STRICT_ISO_UTC_RE.test(safeT) ||
    Number.isNaN(Date.parse(safeT)) ||
    !UUID_RE.test(safeId)
  ) {
    throw new FlowValidationError("Invalid pagination cursor.", {
      code: "FLOW_INVALID_CURSOR",
      statusCode: 400,
    });
  }
  return { safeT, safeId };
}
