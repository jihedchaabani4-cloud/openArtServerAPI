/**
 * Catalog Presentation Helper
 * Thin delegate over the unified cached catalog projection in catalogQueries.js.
 */

import {
  getCatalog,
  getCatalogCacheVersion,
  invalidateCatalogCache,
} from "./catalogQueries.js";

let cachedModelConfig = null;
let cachedVersion = -1;

export function invalidateModelConfigCache() {
  cachedModelConfig = null;
  cachedVersion = -1;
  invalidateCatalogCache();
}

export function getModelConfig(options = {}) {
  if (options.fresh) {
    invalidateModelConfigCache();
  }

  const currentVersion = getCatalogCacheVersion();
  if (cachedModelConfig && !options.fresh && cachedVersion === currentVersion) {
    return cachedModelConfig;
  }

  const catalog = getCatalog();
  const models = catalog.map((m) => ({
    key:            m.modelFamily || m.id,
    displayName:    m.displayName,
    description:    m.description || "",
    category:       m.domain,
    tasks:          m.tasks || [],
    modalities:     m.modalities || { input: [], output: [] },
    requiredInputs: m.requiredInputs || [],
    tier:           m.badge || "standard",
    pricing:        { ...(m.retailPricing || {}), defaultCost: m.defaultCost ?? null },
    tags:           m.badge ? [m.badge.toLowerCase()] : [],
    supportedModes: m.domain ? [m.domain] : [],
    icon:           m.iconUrl || "",
    badge:          m.badge || null,
    parameters:     m.parameters || {},
  }));

  cachedModelConfig = { models };
  cachedVersion = currentVersion;
  return cachedModelConfig;
}
