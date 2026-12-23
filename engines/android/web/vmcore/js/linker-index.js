// The engine's JavaScript tables rebuilt from the core's memory (docs/SNAPSHOT-RESTORE.md, stage 2). The linker's tables (vmcore/js/linker.js: a record object per class
// laid out and per method record, the string literals, the reference statics), the handle table (vmcore/js/handles.js), the string boundary's cache and the call sites mirror
// what the core's linear memory holds. A snapshot carries the memory as it is (section 4); these tables are not saved as objects but as a compact index of what memory does
// not name, and are made again from memory and the DEX model, lazily, on first use. Nothing here lays a class out, links a method, resolves a constant or runs Java code:
// materializing a record reads memory and the DEX model and writes nothing (linking runs class initializers through the host, so replaying it could not rebuild the tables:
// the design's replay measurement).
//
//   captureEngineIndex(engine)        the index, at a quiescent point (no run, no host call in flight): plain data and typed arrays, no object of the linker. What memory does
//                                     not hold and the index does: each class's descriptor and whether it was laid out from the DEX model; the direct interfaces of the classes
//                                     without DEX code (the JavaScript VM's interface lists filtered when they were laid out); each method record's name and signature and of
//                                     which table it is (a class's methods, a host-dispatch record, a host-call record, an invoke-polymorphic record, a raw method); the
//                                     address of every reference static slot (the host-modelled statics' slots are nowhere else); the string literals' addresses by slot;
//                                     the classes whose layout failed (their error's message); the bound natives' method ids (engine.patched: which records the trampoline
//                                     bound, which memory cannot tell from the records bound by key); the handle table as two arrays; the string cache's record addresses.
//                                     Refused, by name, when a table holds what the index cannot describe (engineIndexRefusals).
//   dropEngineTables(engine)          the tables go (null); `poison: true` (tests) also makes every dropped record object throw when anything still holding it reads it.
//   rebuildEngineTables(engine, i)    the index built (a class by descriptor, a method by address, a literal by text: Maps of strings and typed arrays), the handle table
//                                     filled again from the index; the linker's tables and the string cache become lazy views that materialize a record (a text) on first
//                                     use. Returns counts and the time of each part. Records laid out after the rebuild are ordinary. The call sites, the DEX lookups and the
//                                     facades' layout cache start empty and are learned again (a learned site reads the host clock once more than the path that learns it:
//                                     docs/SNAPSHOT-RESTORE.md, stage 2 result).
//
// A materialized class or method record has the same fields, with the same values, as the one the linker made: every field is either read from its record in memory (super,
// instance size, reference map, flags, display, vtable, itable, statics' address, method kinds, flags, slots, registers, code and pool addresses) or computed from the DEX
// model by the linker's own pure functions (instance fields, statics' offsets, a method's definition and starting kind, a linked method's pool, computed on first read). What
// the host linking hangs on a record is read back by host-linking.js (materializeHost). A normal run never drops its tables: nothing here runs unless a caller asks.
import { CLASS, METHOD, MethodInfo, ClassInfo } from './linker.js?v=c69b9d5d6e0e';
import { methodReference } from './host-linking.js?v=c69b9d5d6e0e';
import { STRING_LAYOUT, stringHash, stringText } from './strings.js?v=c69b9d5d6e0e';

const CLASS_ARRAY = 1, CLASS_INTERFACE = 4, CLASS_PRIMITIVE = 8, CLASS_MISSING = 64, M_INTERFACE = 32, ACC_STATIC = 0x8, ACC_PRIVATE = 0x2;
const TAG_METHODS = 0, TAG_DISPATCH = 1, TAG_CALL = 2, TAG_POLYMORPHIC = 3, TAG_RAW = 4, TAG_VTABLE = 5;
const TABLES = ['classes', 'classList', 'methodList', 'methodsAt', 'strings', 'staticRoots', 'extraRoots', 'polymorphic', 'interfaceRecords', 'hostInterfaces', 'linkErrors'];

/** Why the engine's tables cannot be described by an index now (empty: they can). Cheap: no table is walked. */
export function engineIndexRefusals(engine) {
  const out = [], L = engine.linker;
  if (L.onLinked !== null) out.push('the debugger is attached (it keeps breakpoints in linked code)');
  if (engine.routedRecords?.size) out.push(`${engine.routedRecords.size} method(s) routed to the host (a method change is active)`);
  if (engine.bodyRecords) out.push(`${engine.bodyRecords} body record(s) of routed or hooked methods (a method change was active in this process)`);
  if (engine.realThreads !== null && engine.realThreads !== undefined) out.push('real multithreading (other Workers serve the linker)');
  if (engine.hostDepth !== 0) out.push('a host call is in flight');
  if (engine.suspended !== null || engine.suspendableRun !== null || engine.parked !== null) out.push('a run of the core is in progress');
  if (L.classes === null) out.push('the tables were dropped');
  return out;
}

export class IndexRefused extends Error { constructor(reasons) { super(`engine index refused: ${reasons.join('; ')}`); this.name = 'IndexRefused'; this.reasons = reasons; } }

/** The index of the engine's tables (see the header). Throws IndexRefused naming why when it cannot be made. */
export function captureEngineIndex(engine) {
  const refused = engineIndexRefusals(engine); if (refused.length) throw new IndexRefused(refused);
  const L = engine.linker, classList = L.classList, methodList = L.methodList, classCount = classList.length, methodCount = methodList.length;
  const types = new Array(classCount), dexClasses = new Uint8Array(classCount), failed = [], ifaceStart = new Uint32Array(classCount + 1), ifaceIds = [];
  for (let id = 0; id < classCount; id++) {
    const info = classList[id]; types[id] = info.type;
    if (info.cls) dexClasses[id] = 1;
    else for (const it of info.interfaces) ifaceIds.push(it.id);
    ifaceStart[id + 1] = ifaceIds.length;
    if (info.failed !== null) failed.push([id, String(info.failed?.message ?? info.failed), info.failed?.kind ?? null]);
  }
  const names = [], nameIds = new Map(), nameIndex = new Uint32Array(methodCount), tags = new Uint8Array(methodCount), raw = [], unknown = [];
  for (let id = 0; id < methodCount; id++) {
    const mi = methodList[id], owner = mi.owner, nameSig = mi.nameSig;
    let n = nameIds.get(nameSig); if (n === undefined) { n = names.length; names.push(nameSig); nameIds.set(nameSig, n); }
    nameIndex[id] = n;
    if (owner.methods.get(nameSig) === mi) tags[id] = TAG_METHODS;
    else if (owner.declaredMethod?.(nameSig) === mi) tags[id] = TAG_VTABLE;
    else if (owner.hostDispatch?.get(nameSig) === mi) tags[id] = TAG_DISPATCH;
    else if (owner.hostCalls?.get(nameSig) === mi) tags[id] = TAG_CALL;
    else if (L.polymorphic?.get(`${owner.type}->${nameSig}#polymorphic`) === mi) tags[id] = TAG_POLYMORPHIC;
    else if (!mi.dex && (mi._def === undefined ? mi.def === null : mi._def === null) && /^raw\d+$/.test(mi.name) && Array.isArray(mi.pool) && mi.pool.length === 0) { tags[id] = TAG_RAW; raw.push(id, mi.original.length); }
    else unknown.push(mi.key);
  }
  if (unknown.length) throw new IndexRefused([`${unknown.length} method record(s) of no known table (${unknown.slice(0, 3).join(', ')})`]);
  const literals = new Uint32Array(L.strings.size); let slot = 0;
  for (const literal of L.strings.values()) { if (literal.slot !== L.stringTable + 4 * slot) throw new IndexRefused([`string literal ${slot} is not in its slot`]); literals[slot++] = literal.address; }
  const handles = engine.handles, handleIds = new Uint32Array(handles.idByAddress.size), handleAddresses = new Uint32Array(handles.idByAddress.size); let h = 0;
  for (const [address, id] of handles.idByAddress) { handleAddresses[h] = address; handleIds[h++] = id; }
  const strings = engine.space.strings;
  return {
    classCount, methodCount, types, dexClasses, ifaceStart, ifaceIds: Uint32Array.from(ifaceIds), failed,
    names, nameIndex, tags, raw: Uint32Array.from(raw), literals, staticRoots: Uint32Array.from(L.staticRoots), extraRoots: L.extraRoots.map(range => range.slice()),
    interfaceRecords: [...(L.interfaceRecords ?? [])], hostInterfaces: L.hostInterfaces === undefined ? null : [...L.hostInterfaces], linkErrors: [...L.linkErrors],
    scalars: { top: L.top, error: L.error, thread: L.thread, enumOrdinalDeclared: L.enumOrdinalDeclared ?? false, sbAppendObjHelper: L.sbAppendObjHelper ?? 0 },
    patched: Uint32Array.from(engine.patched, mi => mi.id),
    handles: { ids: handleIds, addresses: handleAddresses, nextId: handles.nextId, released: handles.released, issuedSinceCollection: handles.issuedSinceCollection },
    stringCache: { addresses: Uint32Array.from(strings.cache.keys()), byText: Uint32Array.from(strings.byText.values()) },
  };
}

/** Drops the engine's tables (see the header). `poison`: every dropped class and method record throws when read afterwards (a holder the rebuild did not reach). */
export function dropEngineTables(engine, { poison = false } = {}) {
  const L = engine.linker, records = poison ? [...L.classList, ...L.methodList, ...(engine.patched ?? [])] : [];
  for (const key of TABLES) L[key] = null;
  L.clearDexCaches?.();
  delete L.view; delete L.view8; delete L.view8Of;
  engine.sites = null; engine.fieldSites = null; engine.methodInfos = null; engine.patched = null; delete engine.classTypes; delete engine.classTypesFor;
  const handles = engine.handles; handles.idByAddress.clear(); handles.handleByAddress.clear(); handles.addressById.chunks = []; handles.addressById.live = []; handles.addressById.size = 0;
  engine.space.strings.cache = new Map(); engine.space.strings.byText = new Map();
  const layouts = engine.space.layouts; layouts.clear(); layouts.byAddress = new Map(); layouts.infoAt = () => { throw new Error('vmcore: the engine\'s tables were dropped and not rebuilt'); };
  const unique = [...new Set(records)], names = unique.map(record => record.key ?? record.type);
  for (let i = 0; i < unique.length; i++) {
    const record = unique[i], name = names[i];
    for (const key of Object.keys(record)) Object.defineProperty(record, key, { configurable: true, enumerable: true, get() { throw new Error(`vmcore: a dropped linker record (${name}) was read (.${key}) after the rebuild`); } });
  }
}

/** Rebuilds the engine's tables from `index` and memory (see the header). Returns the counts and the time of each part (`phases`, ms). */
export function rebuildEngineTables(engine, index) {
  const L = engine.linker;
  if (L.classes !== null) throw new Error('vmcore: rebuildEngineTables on an engine whose tables were not dropped');
  const t0 = performance.now(), tables = new LinkerTables(L, index);
  L.classList = tables.classList; L.methodList = tables.methodList; L.classes = new LazyClassMap(tables); L.methodsAt = new LazyMethodsAt(tables); L.strings = new LazyStrings(tables);
  L.polymorphic = tables.polymorphic(); L.interfaceRecords = new Map(index.interfaceRecords); if (index.hostInterfaces === null) delete L.hostInterfaces; else L.hostInterfaces = new Set(index.hostInterfaces);
  L.staticRoots = Array.from(index.staticRoots); L.extraRoots = index.extraRoots.map(range => range.slice()); L.linkErrors = new Map(index.linkErrors);
  Object.assign(L, index.scalars);
  L.describe = address => tables.methodAt(address)?.key ?? tables.classAt(address)?.type ?? null;
  L.classAt = address => tables.classAt(address);
  // the engine: call sites and DEX-method lookups are caches (made again on first use); the bound natives are the records the index names
  engine.sites = new Map(); engine.fieldSites = new Map(); engine.methodInfos = new WeakMap();
  engine.patched = Array.from(index.patched, id => { const mi = tables.methodById(id); mi.kind = tables.word(mi.address + METHOD.kind); return mi; });
  const layouts = engine.space.layouts; layouts.infoAt = address => tables.classAt(address);
  const t1 = performance.now();
  // the handle table: ids by address, in the order they were issued (an id is never reused, so the arrays are in id order)
  const handles = engine.handles, { ids, addresses } = index.handles;
  handles.idByAddress.clear(); handles.handleByAddress.clear(); handles.addressById.chunks = []; handles.addressById.live = []; handles.addressById.size = 0;
  for (let i = 0; i < ids.length; i++) { handles.idByAddress.set(addresses[i], ids[i]); handles.addressById.set(ids[i], addresses[i]); }
  Object.assign(handles, { nextId: index.handles.nextId, released: index.handles.released, issuedSinceCollection: index.handles.issuedSinceCollection });
  const t2 = performance.now();
  // the string boundary: the String records that crossed (address -> text, and the record a text crossing again answers), their text decoded from memory when asked
  const strings = engine.space.strings;
  strings.cache = new LazyTextByAddress(engine.space, index.stringCache.addresses); strings.byText = new LazyAddressByText(engine.space, index.stringCache.byText);
  const t3 = performance.now();
  return { classes: index.classCount, methods: index.methodCount, strings: index.literals.length, handles: ids.length, stringCache: index.stringCache.addresses.length,
    phases: { linkerMs: t1 - t0, handlesMs: t2 - t1, stringCacheMs: t3 - t2 } };
}

/** A list (the linker's classList, methodList) whose missing entries are materialized when read. `target` holds what is materialized and what is added later. */
function lazyList(target, materialize) {
  return new Proxy(target, {
    get(t, key, receiver) {
      if (typeof key === 'string') { const c = key.charCodeAt(0); if (c >= 48 && c <= 57) { const i = +key, v = t[i]; return v !== undefined || !(i < t.length) ? v : materialize(i); } }
      return Reflect.get(t, key, receiver);
    },
  });
}

class LinkerTables {
  constructor(linker, index) {
    this.L = linker; this.index = index; this.r = linker.r;
    this.baseClasses = index.classCount; this.baseMethods = index.methodCount;
    this.classArray = new Array(index.classCount); this.methodArray = new Array(index.methodCount);
    this.classList = lazyList(this.classArray, id => this.materializeClass(id));
    this.methodList = lazyList(this.methodArray, id => this.materializeMethod(id));
    this.typeIds = new Map(); for (let id = 0; id < index.classCount; id++) this.typeIds.set(index.types[id], id);
    this.failed = new Map(index.failed.map(([id, message, kind]) => [id, { message, kind }]));
    this.failedAt = new Map(index.failed.map(([id]) => [this.u32[(linker.classTable >>> 2) + id], id]));
    this.interfaceRecordOf = new Map(index.interfaceRecords);
    // methods by owner, in id order (the order every table of a class was filled in): counts, then starts, then the ids
    const n = index.methodCount, u32 = this.u32, table = linker.methodTable >>> 2, owners = new Uint32Array(n), starts = new Uint32Array(index.classCount + 1);
    const classTable = linker.classTable >>> 2, classCount = index.classCount;
    for (let id = 0; id < n; id++) {   // classIdAt, inlined (one view read for the whole loop: this runs for every method record)
      const at = u32[(u32[table + id] + METHOD.owner) >>> 2], c = u32[(at + CLASS.id) >>> 2];
      const owner = c < classCount && u32[classTable + c] === at ? c : this.failedAt.get(at) ?? -1;
      if (owner < 0) throw new Error(`vmcore rebuild: method ${id} has no class record as its owner`); owners[id] = owner; starts[owner + 1]++;
    }
    for (let c = 0; c < index.classCount; c++) starts[c + 1] += starts[c];
    const fill = starts.slice(0, index.classCount), byOwner = new Uint32Array(n);
    for (let id = 0; id < n; id++) byOwner[fill[owners[id]]++] = id;
    this.methodStarts = starts; this.methodsByOwner = byOwner;
    this.rawUnits = new Map(); for (let i = 0; i < index.raw.length; i += 2) this.rawUnits.set(index.raw[i], index.raw[i + 1]);
  }
  get u32() { return this.L.u32; }   // the linker's view, renewed when the memory grows (an unshared memory detaches the old one)
  word(at) { return this.L.u32[at >>> 2]; }
  /** The class id of the Class record at `address` (-1: not a class record): its record's id word, checked against the class table. */
  classIdAt(address) {
    const id = this.u32[(address + CLASS.id) >>> 2], count = this.classArray.length;
    if (id < count && this.u32[(this.L.classTable >>> 2) + id] === address) return id;
    return this.failedAt.get(address) ?? -1;
  }
  classAt(address) { if (!address) return undefined; const id = this.classIdAt(address); return id < 0 ? undefined : this.classById(id); }
  classById(id) { const known = this.classArray[id]; return known !== undefined ? known : id < this.baseClasses ? this.materializeClass(id) : undefined; }
  methodAt(address) {
    if (!address || (address & 3) || address >= this.L.top) return undefined;
    const id = this.u32[(address + METHOD.id) >>> 2];
    return id < this.methodArray.length && this.u32[(this.L.methodTable >>> 2) + id] === address ? this.methodById(id) : undefined;
  }
  methodById(id) { const known = this.methodArray[id]; return known !== undefined ? known : id < this.baseMethods ? this.materializeMethod(id) : undefined; }
  nameOf(id) { return this.index.names[this.index.nameIndex[id]]; }
  /** The ids of `owner`'s method records of table `tag`, in id order. */
  ownedIds(owner, tag) {
    const out = [], tags = this.index.tags;
    for (let i = this.methodStarts[owner], end = this.methodStarts[owner + 1]; i < end; i++) { const id = this.methodsByOwner[i]; if (tags[id] === tag) out.push(id); }
    return out;
  }
  polymorphic() {
    const map = new LazyKeyed(this), tags = this.index.tags;
    for (let id = 0; id < this.baseMethods; id++) if (tags[id] === TAG_POLYMORPHIC) map.keyIds.set(`${this.index.types[this.methodOwner(id)]}->${this.nameOf(id)}#polymorphic`, id);
    return map;
  }
  methodOwner(id) { return this.classIdAt(this.word(this.word((this.L.methodTable) + 4 * id) + METHOD.owner)); }

  materializeClass(id) {
    const L = this.L, index = this.index, type = index.types[id], address = this.word(L.classTable + 4 * id), dex = index.dexClasses[id] === 1;
    const cls = dex ? this.r.classes.get(type) : null;
    if (dex && !cls) throw new Error(`vmcore rebuild: ${type} was laid out from the DEX model, which has no such class now`);
    const failure = this.failed.get(id);
    const info = new ClassInfo(id, address, type, cls, dex ? cls.dex : undefined, null, [], false, 0, [], [], new Map(), undefined);
    info.methods = new LazyMethods(this, this.ownedIds(id, TAG_METHODS));
    info.interfaceMethods = []; info.allInterfaces = []; info.display = [];
    this.classArray[id] = info;
    if (failure !== undefined) {   // a layout that failed after its record was registered: the record is not written; whoever asks gets the same error (linker.classOf)
      const error = new Error(failure.message); if (failure.kind !== null) error.kind = failure.kind; info.failed = error;
      return info;
    }
    const at = address, flags = this.word(at + CLASS.flags), superAddress = this.word(at + CLASS.super);
    info.isInterface = (flags & CLASS_INTERFACE) !== 0; info.instanceSize = this.word(at + CLASS.instanceSize);
    info.superInfo = superAddress ? this.classAt(superAddress) : null;
    const refMap = this.word(at + CLASS.refMap), parent = info.superInfo;
    if (refMap !== 0 && parent && this.word(parent.address + CLASS.refMap) === refMap) info.refs = parent.refs;   // the superclass's own list (a host class shares it: linker.writeClass)
    else if (refMap !== 0) { const n = this.word(refMap); for (let i = 1; i <= n; i++) info.refs.push(this.word(refMap + 4 * i)); }
    else if (parent && !dex && !(flags & (CLASS_ARRAY | CLASS_PRIMITIVE)) && parent.refs.length === 0) info.refs = parent.refs;
    if (flags & CLASS_ARRAY) { info.component = this.classAt(this.word(at + CLASS.component)); info.missing = info.component.missing; }
    else if (!dex && !(flags & CLASS_PRIMITIVE)) info.missing = (flags & CLASS_MISSING) !== 0;
    if (dex) {
      info.interfaces = cls.interfaces.map(t => this.classByType(t));
      L.layInstanceFields(info, cls);
      if (info.instanceSize !== this.word(at + CLASS.instanceSize)) throw new Error(`vmcore rebuild: ${type}'s fields lay out to ${info.instanceSize} bytes, its record says ${this.word(at + CLASS.instanceSize)}`);
      const { staticFields, offsets } = L.staticLayout(cls); L.layStatics(info, staticFields, offsets, this.word(at + CLASS.statics));
      if (info.isInterface) info.hasDefaults = cls.hasDefaultMethod ? cls.hasDefaultMethod() : [...cls.methods.values()].some(d => d.method.name !== '<clinit>' && !(d.flags & (ACC_STATIC | 0x400 | ACC_PRIVATE)) && d.code);
    } else for (let i = index.ifaceStart[id], end = index.ifaceStart[id + 1]; i < end; i++) info.interfaces.push(this.classById(index.ifaceIds[i]));
    const facadeType = this.interfaceRecordOf.get(type); if (facadeType !== undefined) info.facadeType = facadeType;
    const dispatch = this.ownedIds(id, TAG_DISPATCH), calls = this.ownedIds(id, TAG_CALL);
    if (dispatch.length) info.hostDispatch = new LazyMethods(this, dispatch);
    if (calls.length) info.hostCalls = new LazyMethods(this, calls);
    const vLen = this.word(at + CLASS.vtableLength), vAt = this.word(at + CLASS.vtable);
    if (parent && vAt !== 0 && vAt === this.word(parent.address + CLASS.vtable) && vLen === this.word(parent.address + CLASS.vtableLength)) {
      info.vtable = parent.vtable; info.vmap = parent.vmap;
    } else {
      for (let i = 0; i < vLen; i++) { const mi = this.methodAt(this.word(vAt + 4 * i)); info.vtable.push(mi); info.vmap.set(mi.nameSig, i); }
    }
    for (let i = 0, n = this.word(at + CLASS.itableLength), t = this.word(at + CLASS.itable); i < n; i++) info.allInterfaces.push(this.classAt(this.word(t + 8 * i)));
    for (let i = 0, n = this.word(at + CLASS.depth) + 1, d = this.word(at + CLASS.display); i < n && d; i++) info.display.push(this.word(d + 4 * i));   // the supertypes' Class record addresses (linker.writeClass)
    if (info.isInterface) {
      if (dex) info.interfaceMethods = [...info.methods.values()].filter(mi => !(mi.accessFlags & (ACC_STATIC | ACC_PRIVATE)) && mi.name !== '<clinit>');
      else info.interfaceMethods = info.methods.ids.filter(m => this.word(this.word(L.methodTable + 4 * m) + METHOD.flags) & M_INTERFACE).map(m => this.methodById(m));
    }
    info.hasClinitInOrder = this.word(at + CLASS.initList) !== 0 || this.word(at + CLASS.clinit) !== 0;
    info.vtableBuilt = !dex ? true : info.isInterface ? (info.interfaceMethods.length > 0 || cls._rawVirtual === null) : (this.word(at + CLASS.vtableLength) > 0);
    L.materializeHost?.(info);
    return info;
  }
  classByType(type) { const known = this.L.classes.get(type); if (known === undefined) throw new Error(`vmcore rebuild: ${type} is named by a laid-out class and was never laid out`); return known; }

  materializeMethod(id) {
    const L = this.L, at = this.word(L.methodTable + 4 * id), tag = this.index.tags[id], nameSig = this.nameOf(id), paren = nameSig.indexOf('('), name = nameSig.slice(0, paren);
    const ownerAt = this.word(at + METHOD.owner), ownerId = this.classIdAt(ownerAt), isDex = (tag === TAG_METHODS || tag === TAG_VTABLE) && ownerId >= 0 && this.index.dexClasses[ownerId] === 1;
    // the record is in the table before its owner is read: materializing the owner reads its vtable, which may name this very record (one object per record, always)
    const accessFlags = this.word(at + METHOD.accessFlags), vtableIndex = this.word(at + METHOD.vtableIndex), poolAddress = this.word(at + METHOD.pool),
      kind = this.word(at + METHOD.kind), flags = this.word(at + METHOD.flags), registers = this.word(at + METHOD.registers), ins = this.word(at + METHOD.ins);
    const mi = isDex
      ? new MethodInfo(id, at, null, name, nameSig, null, accessFlags, kind, flags, registers, ins, undefined)
      : { id, address: at, owner: null, name, nameSig, key: null, def: null, accessFlags, vtableIndex, pool: null, poolAddress, kind, flags, registers, ins };
    if (isDex) { mi.vtableIndex = vtableIndex; mi.poolAddress = poolAddress; }
    this.methodArray[id] = mi;
    const owner = mi.owner = this.classAt(ownerAt);
    if (!isDex) mi.key = `${owner.type}->${nameSig}`;
    if (isDex) {
      const def = owner.cls.getMethod ? owner.cls.getMethod(nameSig, name) : owner.cls.methods.get(nameSig); if (!def) throw new Error(`vmcore rebuild: ${mi.key} is not a method of the DEX class`);
      mi.def = def; mi.kind = L.dexMethodKind(def);   // the record object keeps the kind it was made with (linkCode changes the record's, not the object's)
      if (this.word(at + METHOD.code) !== 0) lazyCode(L, mi);
    } else if (tag === TAG_RAW) {
      const units = this.rawUnits.get(id), code = this.word(at + METHOD.code);
      mi.original = Uint16Array.from(new Uint16Array(L.memory.buffer, code, units)); mi.pool = [];
    } else {
      mi.parameters = methodReference(name, nameSig.slice(paren)).parameters;
      if (tag === TAG_DISPATCH) mi.hostDispatch = true; else if (tag === TAG_CALL) mi.hostCall = true;
    }
    return mi;
  }
}

/** A linked method's `pool` (and `original` on plain method objects), computed from its DEX code (linker.codeConstants) the first time either is read. */
function lazyCode(linker, mi) {
  if (mi instanceof MethodInfo) {
    Object.defineProperty(mi, 'pool', { configurable: true, enumerable: true, get() { const { pool } = linker.codeConstants(mi); return settle(mi, 'pool', pool); }, set(value) { settle(mi, 'pool', value); } });
    return;
  }
  const compute = () => { const { original, pool } = linker.codeConstants(mi); settle(mi, 'original', original); settle(mi, 'pool', pool); };
  for (const key of ['pool', 'original']) Object.defineProperty(mi, key, { configurable: true, enumerable: true, get() { compute(); return mi[key]; }, set(value) { settle(mi, key, value); } });
}
const settle = (object, key, value) => { Object.defineProperty(object, key, { value, writable: true, configurable: true, enumerable: true }); return value; };

/** A class's method table (methods, hostDispatch, hostCalls): the records of the index by name and signature, materialized when read, then what is added after the rebuild. */
class LazyMethods extends Map {
  constructor(tables, ids) { super(); this.tables = tables; this.ids = ids; this.keyIds = null; }
  idOf(key) {
    if (this.keyIds === null) { this.keyIds = new Map(); for (const id of this.ids) this.keyIds.set(this.tables.nameOf(id), id); }
    return this.keyIds.get(key);
  }
  get(key) { const id = this.idOf(key); return id === undefined ? super.get(key) : this.tables.methodById(id); }
  has(key) { return this.idOf(key) !== undefined || super.has(key); }
  set(key, value) { if (this.idOf(key) !== undefined) throw new Error(`vmcore rebuild: ${key} is in this table already`); return super.set(key, value); }
  delete(key) { if (this.idOf(key) !== undefined) throw new Error(`vmcore rebuild: a rebuilt table does not drop ${key}`); return super.delete(key); }
  get size() { return this.ids.length + super.size; }
  *entries() { for (const id of this.ids) { const mi = this.tables.methodById(id); yield [mi.nameSig, mi]; } yield* super.entries(); }
  *keys() { for (const [key] of this.entries()) yield key; }
  *values() { for (const [, value] of this.entries()) yield value; }
  [Symbol.iterator]() { return this.entries(); }
  forEach(fn, self) { for (const [key, value] of this.entries()) fn.call(self, value, key, this); }
}

/** A Map whose keys of the index (`keyIds`: key -> method id) answer materialized records (the linker's polymorphic records). */
class LazyKeyed extends Map {
  constructor(tables) { super(); this.tables = tables; this.keyIds = new Map(); }
  get(key) { const id = this.keyIds.get(key); return id === undefined ? super.get(key) : this.tables.methodById(id); }
  has(key) { return this.keyIds.has(key) || super.has(key); }
  get size() { return this.keyIds.size + super.size; }
  *entries() { for (const [key, id] of this.keyIds) yield [key, this.tables.methodById(id)]; yield* super.entries(); }
  [Symbol.iterator]() { return this.entries(); }
  *values() { for (const [, value] of this.entries()) yield value; }
}

/** linker.classes: descriptor -> record, the index's classes materialized when read; classes laid out after the rebuild are stored as usual. */
class LazyClassMap extends Map {
  constructor(tables) { super(); this.tables = tables; }
  get(type) { const id = this.tables.typeIds.get(type); return id === undefined ? super.get(type) : this.tables.classById(id); }
  has(type) { return this.tables.typeIds.has(type) || super.has(type); }
  get size() { return this.tables.typeIds.size + super.size; }
  *entries() { for (let id = 0; id < this.tables.baseClasses; id++) { const info = this.tables.classById(id); yield [info.type, info]; } yield* super.entries(); }
  *keys() { for (const [key] of this.entries()) yield key; }
  *values() { for (const [, value] of this.entries()) yield value; }
  [Symbol.iterator]() { return this.entries(); }
  forEach(fn, self) { for (const [key, value] of this.entries()) fn.call(self, value, key, this); }
}

/** linker.methodsAt: Method record address -> record (the record's id word, checked against the method table). */
class LazyMethodsAt extends Map {
  constructor(tables) { super(); this.tables = tables; }
  get(address) { return super.get(address) ?? this.tables.methodAt(address); }
  has(address) { return super.has(address) || this.hasAddr(address); }
  hasAddr(address) {
    if (!address || (address & 3) || address >= this.tables.L.top) return false;
    const t = this.tables, id = t.u32[(address + METHOD.id) >>> 2];
    return id < t.methodArray.length && t.u32[(t.L.methodTable >>> 2) + id] === address;
  }
  get size() { return this.tables.methodArray.length; }
  *entries() { for (let id = 0; id < this.tables.methodArray.length; id++) { const mi = this.tables.methodById(id); yield [mi.address, mi]; } }
  *values() { for (const [, value] of this.entries()) yield value; }
  [Symbol.iterator]() { return this.entries(); }
}

/**
 * linker.strings: text -> { slot, address }. The literals of the index are found by their hash in memory (strings.h StringLiteral: length, String.hashCode, units), in an
 * open-addressing table of slots built from memory, and their text compared unit by unit; literals made after the rebuild are stored as usual.
 */
class LazyStrings extends Map {
  constructor(tables) {
    super(); this.tables = tables; const literals = tables.index.literals, n = literals.length, u32 = tables.u32;
    let size = 16; while (size < 2 * n) size <<= 1;
    this.mask = size - 1; this.slots = new Int32Array(size).fill(-1); this.found = new Map();
    for (let i = 0; i < n; i++) { let h = u32[(literals[i] + 4) >>> 2] & this.mask; while (this.slots[h] !== -1) h = (h + 1) & this.mask; this.slots[h] = i; }
  }
  literalOf(i) { let literal = this.found.get(i); if (literal === undefined) this.found.set(i, literal = { slot: this.tables.L.stringTable + 4 * i, address: this.tables.index.literals[i] }); return literal; }
  find(text) {
    const literals = this.tables.index.literals, u32 = this.tables.u32, u16 = new Uint16Array(u32.buffer), hash = stringHash(text) >>> 0;
    for (let h = hash & this.mask; this.slots[h] !== -1; h = (h + 1) & this.mask) {
      const i = this.slots[h], at = literals[i];
      if (u32[(at + 4) >>> 2] !== hash || u32[at >>> 2] !== text.length) continue;
      let same = true; for (let k = 0, start = (at + 8) >>> 1; k < text.length; k++) if (u16[start + k] !== text.charCodeAt(k)) { same = false; break; }
      if (same) return i;
    }
    return -1;
  }
  get(text) { const known = super.get(text); if (known !== undefined) return known; const i = this.find(text); return i < 0 ? undefined : this.literalOf(i); }
  has(text) { return super.has(text) || this.find(text) >= 0; }
  get size() { return this.tables.index.literals.length + super.size; }
  *entries() {
    const literals = this.tables.index.literals, u32 = this.tables.u32, u16 = new Uint16Array(u32.buffer);
    for (let i = 0; i < literals.length; i++) { const at = literals[i], n = u32[at >>> 2], start = (at + 8) >>> 1; let text = ''; for (let k = 0; k < n; k += 4096) text += String.fromCharCode.apply(null, u16.subarray(start + k, start + Math.min(n, k + 4096))); yield [text, this.literalOf(i)]; }
    yield* super.entries();
  }
  *values() { for (const [, value] of this.entries()) yield value; }
  [Symbol.iterator]() { return this.entries(); }
}


/**
 * The string boundary's cache (record-facade.js StringCache.cache: String record address -> text) over the index's addresses: an address of the index is decoded from memory
 * the first time it is read (a String is immutable), then held as usual. Iterating decodes what is left first.
 */
class LazyTextByAddress extends Map {
  constructor(space, addresses) {
    super(); this.space = space; this.addresses = addresses; this.left = addresses.length; this.gone = new Uint8Array(addresses.length);
    let size = 16; while (size < 2 * addresses.length) size <<= 1;
    this.mask = size - 1; this.slots = new Int32Array(size).fill(-1);
    for (let i = 0; i < addresses.length; i++) { let h = Math.imul(addresses[i] >>> 3, 0x9e3779b1) & this.mask; while (this.slots[h] !== -1) h = (h + 1) & this.mask; this.slots[h] = i; }
  }
  /** The index's entry for `address` not read yet (-1: none). */
  base(address) {
    for (let h = Math.imul(address >>> 3, 0x9e3779b1) & this.mask; this.slots[h] !== -1; h = (h + 1) & this.mask) { const i = this.slots[h]; if (this.addresses[i] === address) return this.gone[i] ? -1 : i; }
    return -1;
  }
  take(i) { this.gone[i] = 1; this.left--; const address = this.addresses[i], text = stringText(this.space.fresh(), address); super.set(address, text); return text; }
  get(address) { const known = super.get(address); if (known !== undefined || this.left === 0) return known; const i = this.base(address); return i < 0 ? undefined : this.take(i); }
  has(address) { return super.has(address) || (this.left !== 0 && this.base(address) >= 0); }
  set(address, text) { if (this.left !== 0) { const i = this.base(address); if (i >= 0) { this.gone[i] = 1; this.left--; } } return super.set(address, text); }
  delete(address) { if (this.left !== 0) { const i = this.base(address); if (i >= 0) { this.gone[i] = 1; this.left--; return super.delete(address) || true; } } return super.delete(address); }
  clear() { this.gone.fill(1); this.left = 0; super.clear(); }
  get size() { return this.left + super.size; }
  settle() { if (this.left !== 0) for (let i = 0; i < this.addresses.length; i++) if (!this.gone[i]) this.take(i); }
  entries() { this.settle(); return super.entries(); }
  keys() { this.settle(); return super.keys(); }
  values() { this.settle(); return super.values(); }
  [Symbol.iterator]() { return this.entries(); }
  forEach(fn, self) { this.settle(); return super.forEach(fn, self); }
}

/**
 * The string boundary's text -> String record (StringCache.byText: the record a text crossing to the core again answers, so that `==` holds as on ART) over the index's
 * addresses: found by a hash of the length and the first and last 16 units, read from the record in memory, in an open-addressing table, the text then compared unit
 * by unit; no text is decoded until asked.
 */
class LazyAddressByText extends Map {
  constructor(space, addresses) {
    super(); this.space = space; this.addresses = addresses; this.left = addresses.length; this.gone = new Uint8Array(addresses.length); this.hashes = new Int32Array(addresses.length);
    let size = 16; while (size < 2 * addresses.length) size <<= 1;
    this.mask = size - 1; this.slots = new Int32Array(size).fill(-1);
    const { u32, u16 } = space.fresh();
    for (let i = 0; i < addresses.length; i++) {
      const at = addresses[i], n = u32[(at + STRING_LAYOUT.length) >>> 2], start = (at + STRING_LAYOUT.units) >>> 1; let hash = n;
      for (let k = 0, head = Math.min(n, 16); k < head; k++) hash = (Math.imul(hash, 31) + u16[start + k]) | 0;
      for (let k = Math.max(16, n - 16); k < n; k++) hash = (Math.imul(hash, 31) + u16[start + k]) | 0;
      this.hashes[i] = hash; let h = hash & this.mask; while (this.slots[h] !== -1) h = (h + 1) & this.mask; this.slots[h] = i;
    }
  }
  /** The index's entry holding `text` (-1: none, or dropped). */
  base(text) {
    const n = text.length, { u32, u16 } = this.space.fresh(); let hash = n;
    for (let k = 0, head = Math.min(n, 16); k < head; k++) hash = (Math.imul(hash, 31) + text.charCodeAt(k)) | 0;
    for (let k = Math.max(16, n - 16); k < n; k++) hash = (Math.imul(hash, 31) + text.charCodeAt(k)) | 0;
    for (let h = hash & this.mask; this.slots[h] !== -1; h = (h + 1) & this.mask) {
      const i = this.slots[h], at = this.addresses[i];
      if (this.hashes[i] !== hash || this.gone[i] || u32[(at + STRING_LAYOUT.length) >>> 2] !== text.length) continue;
      let same = true; for (let k = 0, start = (at + STRING_LAYOUT.units) >>> 1; k < text.length; k++) if (u16[start + k] !== text.charCodeAt(k)) { same = false; break; }
      if (same) return i;
    }
    return -1;
  }
  get(text) { const known = super.get(text); if (known !== undefined || this.left === 0) return known; const i = this.base(text); return i < 0 ? undefined : this.addresses[i]; }
  has(text) { return super.has(text) || (this.left !== 0 && this.base(text) >= 0); }
  set(text, address) { if (this.left !== 0) { const i = this.base(text); if (i >= 0) { this.gone[i] = 1; this.left--; } } return super.set(text, address); }
  delete(text) { if (this.left !== 0) { const i = this.base(text); if (i >= 0) { this.gone[i] = 1; this.left--; super.delete(text); return true; } } return super.delete(text); }
  clear() { this.gone.fill(1); this.left = 0; super.clear(); }
  get size() { return this.left + super.size; }
  settle() { if (this.left === 0) return; const space = this.space.fresh(); for (let i = 0; i < this.addresses.length; i++) if (!this.gone[i]) { this.gone[i] = 1; this.left--; super.set(stringText(space, this.addresses[i]), this.addresses[i]); } }
  entries() { this.settle(); return super.entries(); }
  keys() { this.settle(); return super.keys(); }
  values() { this.settle(); return super.values(); }
  [Symbol.iterator]() { return this.entries(); }
  forEach(fn, self) { this.settle(); return super.forEach(fn, self); }
}
