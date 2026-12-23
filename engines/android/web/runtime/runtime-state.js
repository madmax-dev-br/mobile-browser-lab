// Per-runtime state that a host keeps outside the runtime object: a WeakMap keyed by the runtime (or by the Skia module, or by the platform) that no walk of the runtime reaches.
// A host makes such a map with runtimeStateMap(site) instead of `new WeakMap()`, so that the snapshot census (src/snapshot-census.js, docs/SNAPSHOT-RESTORE.md stage 1) can
// find and classify what it holds; a map it cannot find would be state a snapshot misses. The map itself is a plain WeakMap: no cost on any path that uses it.
const registered = [];   // { site, ref: WeakRef(map) }; a map made inside a host factory dies with its host, and its entry is pruned
let pruneAt = 64;

/** A WeakMap for per-runtime state, registered under `site` (the module and the name of the state, e.g. 'src/rendernode-native.js nodes'). */
export function runtimeStateMap(site) {
  const map = new WeakMap();
  registered.push({ site, ref: new WeakRef(map) });
  if (registered.length >= pruneAt) { for (let i = registered.length - 1; i >= 0; i--) if (registered[i].ref.deref() === undefined) registered.splice(i, 1); pruneAt = Math.max(64, registered.length * 2); }
  return map;
}

/**
 * A module-level WeakMap of side data keyed by a host's own objects (not by the runtime): what it holds for an object travels with that object in a snapshot
 * (src/snapshot-host-state.js), so a host keeps such data with sideTable(site) instead of `new WeakMap()`. A plain WeakMap: no cost on any path that uses it.
 */
const sideTables = [];
export function sideTable(site) { const map = new WeakMap(); sideTables.push({ site, map }); return map; }
export const registeredSideTables = () => sideTables;

/** The registered maps that are alive: [{ site, map }]. */
export function runtimeStateMaps() {
  const live = [];
  for (const { site, ref } of registered) { const map = ref.deref(); if (map) live.push({ site, map }); }
  return live;
}
