/**
 * Higgsfield AI Provider Route Resolver
 *
 * Selects the matching concrete Higgsfield endpoint (e.g. text-to-video,
 * image-to-video, reference-to-video, video-edit, video-extend, edit) from
 * a binding's `operations`/`routes` array based on semantic input conditions.
 *
 * Single-endpoint Higgsfield bindings without `operations` are returned unchanged.
 */

function isParamPresent(val) {
  if (val === undefined || val === null || val === "") return false;
  if (Array.isArray(val) && val.length === 0) return false;
  if (typeof val === "object" && Object.keys(val).length === 0) return false;
  return true;
}

function matchesCondition(val, condition) {
  const present = isParamPresent(val);
  if (condition === "present") return present;
  if (condition === "absent") return !present;
  if (typeof condition === "object" && condition !== null && condition.equals !== undefined) {
    return val === condition.equals;
  }
  return val === condition;
}

function mergeRoute(binding, selectedRoute) {
  return {
    ...binding,
    ...selectedRoute,
    id: selectedRoute.id || binding.id,
    routeId: selectedRoute.id || null,
    operation: selectedRoute.operation || selectedRoute.id || binding.operation,
    requiredInputs: selectedRoute.requiredInputs || binding.requiredInputs || [],
    parameterMap: {
      ...(binding.parameterMap || {}),
      ...(selectedRoute.parameterMap || {}),
      ...(selectedRoute.parameterOverrides || {}),
    },
    passthroughParameters: [
      ...(binding.passthroughParameters || []),
      ...(selectedRoute.passthroughParameters || []),
    ],
    staticPayload: {
      ...(binding.staticPayload || {}),
      ...(selectedRoute.staticPayload || {}),
    },
    excludeFields: selectedRoute.excludeFields || binding.excludeFields || null,
    allowedFields: selectedRoute.allowedFields || binding.allowedFields || null,
    pricing: selectedRoute.pricing || binding.pricing,
    retailPricing: selectedRoute.retailPricing || binding.retailPricing,
    endpoint: selectedRoute.endpoint || binding.endpoint,
    providerModelId: selectedRoute.providerModelId || binding.providerModelId,
    outputMap: selectedRoute.outputMap || binding.outputMap,
    pollingConfig: selectedRoute.pollingConfig || binding.pollingConfig,
  };
}

export function resolveHiggsfieldRoute(binding, semanticInput = {}) {
  const ops = binding.operations || binding.routes;
  if (!Array.isArray(ops) || ops.length === 0) {
    return binding;
  }

  if (ops.length === 1) {
    return mergeRoute(binding, ops[0]);
  }

  const matched = [];
  for (const op of ops) {
    const when = op.when || {};
    const entries = Object.entries(when);
    if (entries.length === 0) {
      matched.push({ op, specificity: 0 });
      continue;
    }
    const ok = entries.every(([key, cond]) => matchesCondition(semanticInput[key], cond));
    if (ok) {
      matched.push({ op, specificity: entries.length });
    }
  }

  if (matched.length === 0) {
    const sorted = [...ops].sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99));
    return mergeRoute(binding, sorted[sorted.length - 1]);
  }

  matched.sort((a, b) => {
    if (b.specificity !== a.specificity) return b.specificity - a.specificity;
    return (a.op.priority ?? 99) - (b.op.priority ?? 99);
  });

  return mergeRoute(binding, matched[0].op);
}

export default { resolveHiggsfieldRoute };
