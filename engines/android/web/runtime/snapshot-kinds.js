// What a snapshot re-makes by kind (docs/SNAPSHOT-RESTORE.md, stage 4): the hosts declare here how a closure, a cleaner, a Skia object or a symbol of theirs is described as
// data and made again, so that src/snapshot-host-state.js can capture it and put it back. A normal run makes its closures and Skia objects through the same makers, so there is
// one code path; the descriptions cost one property or one WeakMap entry per object. No imports: every host may import this module.

/** The symbol under which a closure carries its description: { kind, data }. */
export const SNAPSHOT_KIND = Symbol.for('apkweb snapshot kind');
const closureKinds = new Map(), cleanerKinds = new Map(), skiaKinds = new Map(), moduleFunctions = new Map(), functionNames = new Map(), symbols = new Map(), symbolNames = new Map(), skiaDescriptions = new WeakMap();
const accessorKinds = [];

/** A closure made from `data` by `make(runtime, data)`: declared once per kind; `closure(runtime, kind, data)` makes one (in a normal run and on restore alike). */
export function defineClosureKind(kind, make) { closureKinds.set(kind, make); }
/** A closure of `kind` made from `data`. `fn`: the function itself when the caller already has it (the same behavior the kind's maker gives; a restore makes it again by the kind). */
export function closure(runtime, kind, data, fn = null) { const make = closureKinds.get(kind); if (!make) throw new Error(`snapshot: no closure kind ${kind}`); fn ??= make(runtime, data); fn[SNAPSHOT_KIND] = { kind, data }; return fn; }
export const closureKind = kind => closureKinds.get(kind);
/** A function of a module with no state of its own (the same in every runtime): named so that a snapshot names it. */
export function moduleFunction(name, fn) { moduleFunctions.set(name, fn); functionNames.set(fn, name); return fn; }
export const moduleFunctionName = fn => functionNames.get(fn);
export const moduleFunctionNamed = name => moduleFunctions.get(name);
/** A symbol of a module (not of the global registry), named so that a snapshot names it. */
export function snapshotSymbol(name, symbol) { symbols.set(name, symbol); symbolNames.set(symbol, name); return symbol; }
export const symbolName = symbol => Symbol.keyFor(symbol) !== undefined ? `for:${Symbol.keyFor(symbol)}` : symbolNames.get(symbol);
export const symbolNamed = name => name.startsWith('for:') ? Symbol.for(name.slice(4)) : symbols.get(name);

/**
 * Cleaners (NativeAllocationRegistry: `record.onFree`, run when the collector frees the record). A host adds one by kind and data; the record's onFree runs every cleaner it
 * was given, oldest first, as the hosts' chained closures did. `make(runtime, data)` returns the function that releases the native resource.
 */
export function defineCleanerKind(kind, make, holds = null) { cleanerKinds.set(kind, make); if (holds) cleanerHolders.set(kind, holds); }
/** `holds(runtime, data)`: whether the native resource a cleaner of `kind` frees is live (a restore checks every cleaner it makes again against its kind). */
const cleanerHolders = new Map();
export const cleanerHolds = kind => cleanerHolders.get(kind);
export function addCleaner(runtime, record, kind, data) {
  const make = cleanerKinds.get(kind); if (!make) throw new Error(`snapshot: no cleaner kind ${kind}`);
  const previous = record.onFree, list = typeof previous === 'function' ? (previous.cleaners ?? [{ kind: null, data: null, run: previous }]) : [];
  record.onFree = cleanerChain([...list, { kind, data, run: make(runtime, data) }]);
}
/** A record's onFree made of `cleaners` ([{ kind, data, run }]). */
export function cleanerChain(cleaners) { const onFree = () => { for (const cleaner of cleaners) cleaner.run(); }; onFree.cleaners = cleaners; return onFree; }
export const cleanerKind = kind => cleanerKinds.get(kind);

/** Skia objects by descriptor: `make(runtime, data)` makes the object again; `describeSkia(object, kind, data)` records how (at creation). */
export function defineSkiaKind(kind, make) { skiaKinds.set(kind, make); }
export function describeSkia(object, kind, data) { if (object) skiaDescriptions.set(object, { kind, data }); return object; }
/** A Skia class whose objects are described by their contents when captured (a PathBuilder by its verbs, points and fill type): `describe(object)`, `make(runtime, data)`. */
const skiaClasses = new Map();
export function defineSkiaClass(name, { describe, make }) { skiaClasses.set(name, { describe }); skiaKinds.set(`class ${name}`, make); }
export function skiaDescription(object) {
  const known = skiaDescriptions.get(object); if (known) return known;
  const name = Object.getPrototypeOf(object)?.constructor?.name, cls = skiaClasses.get(name);
  return cls ? { kind: `class ${name}`, data: cls.describe(object) } : undefined;
}
export function remakeSkia(runtime, kind, data) { const make = skiaKinds.get(kind); if (!make) throw new Error(`snapshot: no Skia kind ${kind}`); const object = make(runtime, data); return kind.startsWith('class ') ? object : describeSkia(object, kind, data); }

/**
 * Accessors a host installs on a record's companion (its own properties that read and write the record's Java fields): `flag` is the companion's plain property that says
 * they are installed, `keys` the accessor properties, `install(runtime, facade)` installs them again on a restored companion without writing any field.
 */
export function defineCompanionAccessors(flag, keys, install) { accessorKinds.push({ flag, keys: new Set(keys), install }); }
export const companionAccessors = () => accessorKinds;

/**
 * A part of a companion that a host keeps in its own properties outside the plain ones (non-enumerable properties, accessors over a deferred value): `owns(facade)` lists the
 * own keys it holds on that companion (none: null), `capture(facade, refuse)` describes it as data, `restore(runtime, facade, data)` puts it back on a restored companion.
 */
const companionPartKinds = [];
export function defineCompanionPart(name, { owns, capture, restore }) { companionPartKinds.push({ name, owns, capture, restore }); }
export const companionParts = () => companionPartKinds;
