// The libSystem functions an app imports and the lab lacks, grouped by WHY (macho libsystem/unavailable.js missingLibSystemSymbol): unavailable by design (a family, with its reason), a public API of libSystem named with its
// header that is not implemented yet, a private interface, or a name the SDK's libSystem does not export at all. `missing(symbol)` -> { id, reason } | null is the engine's.
export function groupByReason(names, missing, { limit = 12 } = {}) {
  const by = new Map();
  for (const name of names) { const m = missing(name) ?? { id: 'not exported by the SDK\'s libSystem', reason: 'no libSystem of the SDK exports this name' }; const e = by.get(m.id) ?? by.set(m.id, { id: m.id, reason: m.reason, names: [] }).get(m.id); e.names.push(name); }
  return [...by.values()].map((e) => ({ id: e.id, reason: e.reason, count: e.names.length, names: e.names.slice(0, limit * 4) })).sort((a, b) => b.count - a.count);
}
