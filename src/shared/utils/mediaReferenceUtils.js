/**
 * Pure media & entity reference ID normalization utilities.
 */

/**
 * Normalizes any media or reference parameter value into a flat array of string IDs/URLs.
 *
 * @param {unknown} value
 * @returns {string[]}
 */
export function toMediaIdList(value) {
  if (value === null || value === undefined) return [];

  const extractSingle = (item) => {
    if (typeof item === "string") {
      return item.trim();
    }
    if (item && typeof item === "object" && !Array.isArray(item)) {
      const candidate =
        item.asset_id ||
        item.assetId ||
        item.workflow_id ||
        item.workflowId ||
        item.id ||
        item.media_id ||
        item.mediaId ||
        item.url ||
        "";
      return typeof candidate === "string" ? candidate.trim() : "";
    }
    return "";
  };

  if (Array.isArray(value)) {
    const out = [];
    for (const entry of value) {
      const id = extractSingle(entry);
      if (id) out.push(id);
    }
    return out;
  }

  const single = extractSingle(value);
  return single ? [single] : [];
}
