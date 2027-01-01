/**
 * Pure n8n-grade `pairedItem` lineage extraction & backward ancestor resolution (Rule R21).
 *
 * Keeps `pairedItem` provenance strictly internal to Worker RAM so user-facing items remain
 * clean `{ json }` objects while `$node["<ancestor>"].json` traces exact item lineage across
 * Filter, Sort, Limit, Split Out, Remove Duplicates, If, Switch, Set, Merge, and Aggregate.
 */

const MAX_LINEAGE_HOPS = 128;

export function normalizePairedItemRefs(rawPairedItem, defaultInputPort = 0) {
  if (rawPairedItem === undefined || rawPairedItem === null) {
    return null;
  }
  const list = Array.isArray(rawPairedItem) ? rawPairedItem : [rawPairedItem];
  const refs = [];
  for (const entry of list) {
    if (Number.isInteger(entry) && entry >= 0) {
      refs.push({ item: entry, input: defaultInputPort });
    } else if (entry && typeof entry === "object" && Number.isInteger(entry.item) && entry.item >= 0) {
      const inputPort =
        Number.isInteger(entry.input) && entry.input >= 0 ? entry.input : defaultInputPort;
      refs.push({ item: entry.item, input: inputPort });
    }
  }
  return refs.length > 0 ? refs : null;
}

/**
 * Splits raw node output ports into:
 *   - `cleanPorts`: arrays of clean `{ json }` items (no internal `pairedItem` property leaked)
 *   - `portLineage`: parallel arrays of normalized `PairedItemRef[] | null`
 */
export function extractPortsAndLineage(
  rawPorts,
  { defaultItemIndex = null, defaultInputPort = 0, forceDefaultLineage = false } = {}
) {
  const safePorts = Array.isArray(rawPorts) ? rawPorts : [[]];
  const cleanPorts = [];
  const portLineage = [];

  for (let p = 0; p < safePorts.length; p += 1) {
    const portItems = Array.isArray(safePorts[p]) ? safePorts[p] : [];
    const cleanItems = [];
    const lineageItems = [];

    for (let i = 0; i < portItems.length; i += 1) {
      const raw = portItems[i];
      cleanItems.push({ json: raw?.json });
      const explicit = forceDefaultLineage ? null : normalizePairedItemRefs(raw?.pairedItem, defaultInputPort);
      if (explicit) {
        lineageItems.push(explicit);
      } else if (Number.isInteger(defaultItemIndex) && defaultItemIndex >= 0) {
        lineageItems.push([{ item: defaultItemIndex, input: defaultInputPort }]);
      } else {
        lineageItems.push(null);
      }
    }

    cleanPorts.push(cleanItems);
    portLineage.push(lineageItems);
  }

  return { cleanPorts, portLineage };
}

/**
 * Resolves the exact ancestor item `.json` for `{{ $node[targetNodeId].json }}` by walking
 * `pairedItem` provenance backwards from `(startInputOrigins, startInputPort, startItemIndex)`.
 *
 * Falls back to `runData.get(targetNodeId)[fallbackIndex]?.json ?? items[0]?.json` when
 * `targetNodeId` has no direct lineage path to the current node (matching n8n fallback semantics).
 */
export function resolvePairedItemJson({
  targetNodeId,
  startInputOrigins,
  startInputPort = 0,
  startItemIndex = 0,
  nodeExecutions,
  runData,
}) {
  const fallbackItems = runData?.get(targetNodeId);
  const fallbackResolve = () => {
    if (!Array.isArray(fallbackItems) || fallbackItems.length === 0) {
      return undefined;
    }
    const idx = Number.isInteger(startItemIndex) && startItemIndex >= 0 ? startItemIndex : 0;
    return idx < fallbackItems.length ? fallbackItems[idx]?.json : fallbackItems[0]?.json;
  };

  if (!Array.isArray(startInputOrigins) || startInputOrigins.length === 0 || !nodeExecutions) {
    return fallbackResolve();
  }

  const queue = [];
  const pushClampedOrigin = (originPort) => {
    if (!Array.isArray(originPort) || originPort.length === 0) return;
    const idx =
      Number.isInteger(startItemIndex) && startItemIndex >= 0 && startItemIndex < originPort.length
        ? startItemIndex
        : 0;
    const origin = originPort[idx];
    if (origin) {
      queue.push(origin);
    }
  };

  // Seed primary input port first, then append clamped origins from every other wired port.
  pushClampedOrigin(startInputOrigins[startInputPort]);
  for (let p = 0; p < startInputOrigins.length; p += 1) {
    if (p === startInputPort) continue;
    pushClampedOrigin(startInputOrigins[p]);
  }

  if (queue.length === 0) {
    return fallbackResolve();
  }

  const visited = new Set();
  let hops = 0;

  while (queue.length > 0 && hops < MAX_LINEAGE_HOPS) {
    const cur = queue.shift();
    if (!cur || typeof cur.sourceId !== "string") continue;

    const visitKey = `${cur.sourceId}#${cur.sourceRunIndex}:${cur.sourceOutputPort}:${cur.sourceItemIndex}`;
    if (visited.has(visitKey)) continue;
    visited.add(visitKey);
    hops += 1;

    const runs = nodeExecutions.get(cur.sourceId);
    const execRec = Array.isArray(runs) ? runs[cur.sourceRunIndex] : null;
    if (!execRec) continue;

    if (cur.sourceId === targetNodeId) {
      const portItems = execRec.outputPorts?.[cur.sourceOutputPort];
      if (Array.isArray(portItems) && cur.sourceItemIndex >= 0 && cur.sourceItemIndex < portItems.length) {
        return portItems[cur.sourceItemIndex]?.json;
      }
      return fallbackResolve();
    }

    const explicitRefs = execRec.outputLineage?.[cur.sourceOutputPort]?.[cur.sourceItemIndex] ?? null;
    if (Array.isArray(explicitRefs) && explicitRefs.length > 0) {
      for (const ref of explicitRefs) {
        const originPort = execRec.inputOrigins?.[ref.input];
        if (!Array.isArray(originPort) || originPort.length === 0) continue;
        const origin =
          ref.item >= 0 && ref.item < originPort.length ? originPort[ref.item] : originPort[0];
        if (origin) {
          queue.push(origin);
        }
      }
      continue;
    }

    // Implicit 1:1 lineage fallback for nodes that did not explicitly tag `pairedItem`
    const primaryOriginPort =
      execRec.inputOrigins?.find((port) => Array.isArray(port) && port.length > 0) || null;
    if (primaryOriginPort) {
      const idx =
        cur.sourceItemIndex >= 0 && cur.sourceItemIndex < primaryOriginPort.length
          ? cur.sourceItemIndex
          : 0;
      const origin = primaryOriginPort[idx];
      if (origin) {
        queue.push(origin);
      }
    }
  }

  return fallbackResolve();
}
