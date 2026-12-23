// vmcore linker: lays out, in the WebAssembly core's linear memory, the classes and methods of the lab's loaded DEX model (an APKRuntime's class table and DexFile objects) as the
// records of vmcore/abi.h, lazily, as the running code reaches them.
//
// Design (abi.h has the record layouts and the meaning of every field):
//  - Metaspace. The linker owns one region of the memory, [metaStart, metaEnd), and bump-allocates every record it writes there: the VM record, the method/class/string tables,
//    Class records with their displays, vtables, itables, reference maps, initialization lists and static storage, Method records, the copied code units and the resolved-constant
//    tables, and the string literals (strings.h StringLiteral: each constant text's units; its String record is a heap record, made by the core). Nothing there is freed or
//    moved, and nothing there is a heap record: the collector (gc.h) never marks or frees it; what metaspace holds that can point into the heap (reference statics, the intern
//    table of String records) is handed to it as root ranges (rootRanges).
//  - Classes are laid out on demand (classOf): when a constant that names them is resolved, or as the superclass, an interface or an array component of a class being laid out.
//    Instance fields: the superclass's layout first, then the class's own fields by decreasing width (8, 4, 2, 1 bytes), each aligned to its width, so every subclass layout is a
//    prefix extension and 8-byte fields are 8-aligned; refMap lists every reference field, inherited ones included. Statics get 4 bytes (8 for long/double, 8-aligned) and the
//    DEX static initial values are written when the class is laid out (the JavaScript VM writes them when initialization starts; no code can read them earlier). Classes with no
//    DEX code (java.lang.Object, other host classes) get a record with no fields and no methods of their own, already initialized; java.lang.Object and java.lang.String get
//    vtable slots for the instance methods the JavaScript VM bridges for them, and String the record shape of strings.h (hostShape).
//  - Methods: every method a DEX class declares gets its record when the class is laid out (vtables need them), with registers and argument words from the code item, but its
//    code is copied and rewritten only when it is first called (kind METHOD_UNLINKED until then: the core calls env.resolve(t, method, RESOLVE_CODE)). Methods of host classes
//    get records when a call resolves to them: a native id from `natives` by method key (vmcore/js/natives.js: the C natives of vmcore/natives.c) or METHOD_UNBOUND.
//  - Code rewriting: every pool operand (string, type, field, method) becomes an index in the method's own resolved-constant table (deduplicated per method), so no operand is
//    limited by a global 16-bit index. An entry starts zeroed; the core asks env.resolve(t, method, index) the first time the instruction runs, and only then is what it names laid
//    out; new-array and filled-new-array name their array class the same way.
//  - Resolution follows the JavaScript VM (src/apk-runtime.js) so both engines run the same methods: fields by name and type in the class, its superinterfaces, then up the
//    superclass chain (resolveField); virtual methods by name and signature on the receiver's class chain, then interface defaults in findInterfaceDefault's order (vtable
//    construction below); static and direct methods up the chain from the referenced class; super calls from the caller's superclass, or in the named interface.
//  - Never runs Java code: class initialization is the core's (abi.h). A failure returns UNRESOLVED to the core and leaves the message in `linker.error`.
//
//  - Exceptions (vmcore/exceptions.h): linkCode copies the method's try/catch table (linkTries), each catch type an ordinary type constant of the method, resolved when a handler
//    is first tested; the classes of the exceptions the core throws are laid out on first use (resolveWellKnown, VM.exceptionClasses); the constructors of Throwable classes
//    without DEX code get kind METHOD_THROWABLE_INIT (the core reports their arguments and stack to vmcore/js/exceptions.js, as the JavaScript VM's host constructors keep them).
//
// Threads (vmcore/threads.h, vmcore/js/threads.js): the linker lives in one thread, its owner; Workers send their env.resolve requests to it through a slot in ThreadsState.
// Whatever a reader tests to see a record as published (a constant's `a`, Method.kind, the class and string counts) is written last, with Atomics.store.

import { CORE_NATIVES, HOST_VIRTUALS, HOST_INTERFACE_METHODS, STRING_CONSTRUCTORS } from './natives.js?v=c69b9d5d6e0e';
import { CLASS_STRING, STRING_LAYOUT, literalBytes, writeLiteral } from './strings.js?v=c69b9d5d6e0e';
import { WELL_KNOWN, RESOLVE_WELL_KNOWN } from './exceptions.js?v=c69b9d5d6e0e';

export const CLASS = { super: 0, instanceSize: 4, refMap: 8, flags: 12, depth: 16, display: 20, vtable: 24, vtableLength: 28, itable: 32, itableLength: 36, statics: 40, staticRefMap: 44,
  initState: 48, initThread: 52, initList: 56, clinit: 60, component: 64, accessFlags: 68, id: 72, nameAscii: 76, arrayClass: 80, SIZE: 88 };
export const METHOD = { code: 0, registers: 4, ins: 8, kind: 12, owner: 16, flags: 20, vtableIndex: 24, pool: 28, id: 32, accessFlags: 36, tries: 40, fast: 44, SIZE: 48 };
export const VM_RECORD = { methods: 0, strings: 4, classes: 8, heapTop: 12, heapEnd: 16, oldBound: 20, gc: 24, exceptionClasses: 28, stringClass: 32, classClass: 36, classObjects: 40, hostState: 44, classCount: 48, stringCount: 52, threads: 56, SIZE: 60 };
export const STATUS = { 0: 'ok', 1: 'instruction budget', 2: 'stack overflow', 3: 'null pointer', 4: 'index out of bounds', 5: 'out of memory', 6: 'unsupported opcode', 7: 'interrupted',
  8: 'negative array size', 9: 'arithmetic', 32: 'class cast', 33: 'abstract method', 34: 'unresolved', 35: 'unbound native', 36: 'incompatible class', 37: 'class initialization blocked', 48: 'uncaught exception', 64: 'host step not supported', 65: 'host failed', 80: 'thread blocked', 81: 'yielded' };
export const NATIVE = { FLOAT_BITS: 1, DOUBLE_BITS: 2, NOTHING: 3 };
/** Every native core.wasm runs in C (vmcore/js/natives.js). */
export const DEFAULT_NATIVES = CORE_NATIVES;
const METHOD_UNLINKED = 0x7fff0001, METHOD_ABSTRACT = 0x7fff0002, METHOD_UNBOUND = 0x7fff0003, METHOD_THROWABLE_INIT = 0x7fff0004;
const M_STATIC = 1, M_CONSTRUCTOR = 2, M_CLINIT = 4, M_NATIVE = 8, M_ABSTRACT = 16, M_INTERFACE = 32;
const CLASS_ARRAY = 1, CLASS_REF_ELEMENTS = 2, CLASS_INTERFACE = 4, CLASS_PRIMITIVE = 8, CLASS_ARRAY_SUPERTYPE = 16, CLASS_MISSING = 64, CLASS_DEX = 1 << 20, INITIALIZED = 2;
const PRIMITIVE_BINARY = { I: 'int', J: 'long', D: 'double', F: 'float', Z: 'boolean', B: 'byte', S: 'short', C: 'char', V: 'void' };
const CLASS_TYPE = 'Ljava/lang/Class;', CLASS_OBJECT_BYTES = 16;   // classes.h
const STRING = 'Ljava/lang/String;';
const RESOLVE_CODE = 0xffffffff, UNRESOLVED = 34, OBJECT_HEADER = 8, NO_SLOT = 0xffffffff;
// Link errors (exceptions.h): env.resolve returns RESOLVE_THROW + the exception kind, and the message waits here for the thread (the exceptions side asks for it when it builds the object).
const RESOLVE_THROW = 0x7fff0200, KIND_NO_CLASS_DEF = 8, KIND_INCOMPATIBLE_CLASS = 13, KIND_NO_SUCH_FIELD = 14, KIND_NO_SUCH_METHOD = 15;
class LinkError extends Error { constructor(kind, message) { super(message); this.kind = kind; } }
const OBJECT = 'Ljava/lang/Object;', ARRAY_SUPERTYPES = new Set(['Ljava/lang/Cloneable;', 'Ljava/io/Serializable;']);   // JLS 10.8: every array implements these two
const INVOKE_STRING_INIT = 0xf0;   // classes.h: INVOKE_STRING_INIT and, for the range form, +1
const ACC_PRIVATE = 0x2, ACC_STATIC = 0x8, ACC_NATIVE = 0x100, ACC_INTERFACE = 0x200, ACC_ABSTRACT = 0x400;
/** The method reference { name, signature, parameters } of a 'name(params)result' string (host methods named by natives.js lists). */
function hostReference(nameSig) {
  const paren = nameSig.indexOf('('), name = nameSig.slice(0, paren), signature = nameSig.slice(paren), params = signature.slice(1, signature.indexOf(')')), parameters = [];
  for (let i = 0; i < params.length; i++) { const at = i; while (params[i] === '[') i++; if (params[i] === 'L') i = params.indexOf(';', i); parameters.push(params.slice(at, i + 1)); }
  return { name, signature, parameters };
}

// Constant kinds (what a rewritten operand names)
const K_STRING = 1, K_TYPE = 2, K_NEW = 3, K_IFIELD = 4, K_SFIELD = 5, K_VIRTUAL = 6, K_SUPER = 7, K_DIRECT = 8, K_STATIC = 9, K_INTERFACE = 10, K_ARRAY = 11, K_CLASS = 12, K_POLY = 13;
const INVOKE_KIND = { 0x6e: K_VIRTUAL, 0x6f: K_SUPER, 0x70: K_DIRECT, 0x71: K_STATIC, 0x72: K_INTERFACE, 0x74: K_VIRTUAL, 0x75: K_SUPER, 0x76: K_DIRECT, 0x77: K_STATIC, 0x78: K_INTERFACE };

/** Code units of each instruction (DEX formats); payload pseudo-instructions (opcode 0 with an ident) are sized by `payloadUnits`. */
const UNITS = new Uint8Array(256).fill(1);
for (const op of [0x02, 0x05, 0x08, 0x13, 0x15, 0x16, 0x19, 0x1a, 0x1c, 0x1f, 0x20, 0x22, 0x23, 0x29, 0xfe, 0xff]) UNITS[op] = 2;
for (let op = 0x2d; op <= 0x3d; op++) UNITS[op] = 2;
for (let op = 0x44; op <= 0x6d; op++) UNITS[op] = 2;
for (let op = 0x90; op <= 0xaf; op++) UNITS[op] = 2;
for (let op = 0xd0; op <= 0xe2; op++) UNITS[op] = 2;
for (const op of [0x03, 0x06, 0x09, 0x14, 0x17, 0x1b, 0x24, 0x25, 0x26, 0x2a, 0x2b, 0x2c, 0xfc, 0xfd]) UNITS[op] = 3;
for (const op of [0x6e, 0x6f, 0x70, 0x71, 0x72, 0x74, 0x75, 0x76, 0x77, 0x78, 0xf0, 0xf1]) UNITS[op] = 3;
UNITS[0xfa] = 4; UNITS[0xfb] = 4; UNITS[0x18] = 5;
/** The constant kind of each opcode's pool operand (0: none): const-string(/jumbo), const-class, check-cast / instance-of, new-instance, the array allocations, field and invoke ops. */
const OPERAND_KIND = new Uint8Array(256);
OPERAND_KIND[0x1a] = K_STRING; OPERAND_KIND[0x1b] = K_STRING; OPERAND_KIND[0x1c] = K_CLASS; OPERAND_KIND[0x1f] = K_TYPE; OPERAND_KIND[0x20] = K_TYPE; OPERAND_KIND[0x22] = K_NEW;
for (const op of [0x23, 0x24, 0x25]) OPERAND_KIND[op] = K_ARRAY;
for (let op = 0x52; op <= 0x5f; op++) OPERAND_KIND[op] = K_IFIELD;
for (let op = 0x60; op <= 0x6d; op++) OPERAND_KIND[op] = K_SFIELD;
for (const [op, kind] of Object.entries(INVOKE_KIND)) OPERAND_KIND[op] = kind;
OPERAND_KIND[0xfa] = K_POLY; OPERAND_KIND[0xfb] = K_POLY;   // invoke-polymorphic: the method and the call site's proto (unit 3), one constant
const payloadUnits = (units, pc) => {
  const ident = units[pc];
  if (ident === 0x0100) return units[pc + 1] * 2 + 4;
  if (ident === 0x0200) return units[pc + 1] * 4 + 2;
  if (ident === 0x0300) { const width = units[pc + 1], size = units[pc + 2] | (units[pc + 3] << 16); return Math.ceil((size * width) / 2) + 4; }
  return 1;
};

const LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
const width = type => type === 'J' || type === 'D' ? 8 : type === 'B' || type === 'Z' ? 1 : type === 'S' || type === 'C' ? 2 : 4;
const isReference = type => type[0] === 'L' || type[0] === '[';
const wordCount = parameters => parameters.reduce((n, type) => n + (type === 'J' || type === 'D' ? 2 : 1), 0);
const align = (n, a) => (n + a - 1) & -a;

const ORIGINAL_OVERRIDES = new WeakMap();
const S_DEF = Symbol('def'), S_DEX = Symbol('dex'), S_MIDX = Symbol('midx'), S_CODE_OFF = Symbol('codeOff');
export class MethodInfo {
  constructor(id, address, owner, name, nameSig, def, accessFlags, kind, flags, registers, ins, parameters, dex = null, midx = -1, codeOff = 0) {
    this.id = id; this.address = address; this.owner = owner; this.name = name; this.nameSig = nameSig;
    this[S_DEF] = def; this[S_DEX] = dex; this[S_MIDX] = midx; this[S_CODE_OFF] = codeOff;
    this.accessFlags = accessFlags; this.vtableIndex = NO_SLOT; this.pool = null; this.poolAddress = 0;
    this.kind = kind; this.flags = flags; this.registers = registers; this.ins = ins;
    this.parameters = parameters; this.routed = false; this.routedKind = 0; this.routedBody = undefined;
  }
  get dex() { return this[S_DEX]; }
  set dex(v) { this[S_DEX] = v; }
  get midx() { return this[S_MIDX]; }
  set midx(v) { this[S_MIDX] = v; }
  get codeOff() { return this[S_CODE_OFF]; }
  set codeOff(v) { this[S_CODE_OFF] = v; }
  get _def() { return this[S_DEF]; }
  get hasCode() { return this[S_CODE_OFF] !== 0 || (this[S_DEF] !== null && this[S_DEF].code !== null); }
  get def() {
    let d = this[S_DEF];
    if (d !== null || this[S_DEX] === null) return d;
    const all = this.owner?.cls?._allMethods;
    if (all !== null && all !== undefined) {
      d = all.get(this.nameSig);
      if (d !== undefined) return this[S_DEF] = d;
    }
    const m = this[S_DEX].method(this[S_MIDX]);
    const code = this[S_CODE_OFF] ? this[S_DEX]._decodeCodeHeader(this[S_DEX].reader.view, this[S_CODE_OFF]) : null;
    return this[S_DEF] = { method: m, flags: this.accessFlags, code };
  }
  set def(v) { this[S_DEF] = v; }
  get key() { return this[S_DEF] !== null ? this[S_DEF].method.key : `${this.owner.type}->${this.nameSig}`; }
  get original() { return ORIGINAL_OVERRIDES.get(this) ?? readOriginalUnits(this); }
  set original(value) { ORIGINAL_OVERRIDES.set(this, value); }
}
function readOriginalUnits(mi) {
  let dex, offset, n;
  if (mi.codeOff) {
    dex = mi.dex;
    n = dex.reader.view.getUint32(mi.codeOff + 12, true);
    offset = mi.codeOff + 16;
  } else {
    const def = mi._def ?? mi.def, code = def?.code;
    if (!code) return undefined;
    dex = def.method.dex;
    n = code.units;
    offset = code.offset;
  }
  const bytes = dex.reader.bytes, at = bytes.byteOffset + offset;
  if (LITTLE_ENDIAN && (at & 1) === 0) return new Uint16Array(bytes.buffer, at, n).slice();
  const units = new Uint16Array(n);
  for (let i = 0; i < n; i++) units[i] = bytes[offset + 2 * i] | (bytes[offset + 2 * i + 1] << 8);
  return units;
}
function defineLazyOriginal(mi) {
  Object.defineProperty(mi, 'original', {
    configurable: true, enumerable: true,
    get() { const u = readOriginalUnits(this); Object.defineProperty(this, 'original', { value: u, writable: true, configurable: true, enumerable: true }); return u; },
    set(value) { Object.defineProperty(this, 'original', { value, writable: true, configurable: true, enumerable: true }); },
  });
}

class OverlayVMap {
  constructor(parent, depth) {
    this.parent = parent; this.depth = depth;
    this.k1 = undefined; this.v1 = 0;
    this.k2 = undefined; this.v2 = 0;
    this.k3 = undefined; this.v3 = 0;
    this.own = null;
  }
  get(key) {
    let cur = this;
    for (;;) {
      if (cur.own !== null) {
        const v = cur.own.get(key);
        if (v !== undefined) return v;
      } else {
        if (cur.k1 === key) return cur.v1;
        if (cur.k2 === key) return cur.v2;
        if (cur.k3 === key) return cur.v3;
      }
      const p = cur.parent;
      if (p === null) return undefined;
      if (p.depth === undefined) return p.get(key);
      cur = p;
    }
  }
  has(key) { return this.get(key) !== undefined; }
  set(key, val) {
    if (this.own !== null) { this.own.set(key, val); return this; }
    if (this.k1 === undefined || this.k1 === key) { this.k1 = key; this.v1 = val; return this; }
    if (this.k2 === undefined || this.k2 === key) { this.k2 = key; this.v2 = val; return this; }
    if (this.k3 === undefined || this.k3 === key) { this.k3 = key; this.v3 = val; return this; }
    const own = this.own = new Map();
    own.set(this.k1, this.v1);
    own.set(this.k2, this.v2);
    own.set(this.k3, this.v3);
    own.set(key, val);
    this.k1 = this.k2 = this.k3 = undefined;
    return this;
  }
  *[Symbol.iterator]() { yield* flattenVMap(this); }
  toMap() { return flattenVMap(this); }
}
function flattenVMap(vmap) {
  if (vmap.depth === undefined) return new Map(vmap);
  const chain = [];
  let cur = vmap;
  while (cur !== null && cur.depth !== undefined) { chain.push(cur); cur = cur.parent; }
  const out = cur !== null ? new Map(cur) : new Map();
  for (let i = chain.length - 1; i >= 0; i--) {
    const node = chain[i];
    if (node.own !== null) { for (const [k, v] of node.own) out.set(k, v); }
    else {
      if (node.k1 !== undefined) out.set(node.k1, node.v1);
      if (node.k2 !== undefined) out.set(node.k2, node.v2);
      if (node.k3 !== undefined) out.set(node.k3, node.v3);
    }
  }
  return out;
}

class InstanceFieldLayout {
  constructor(owner, offset, type, name) {
    this.owner = owner; this.static = false; this.offset = offset; this.type = type; this._name = name; this._key = undefined;
  }
  get key() { return this._key ??= `${this.owner.type}->${this._name}:${this.type}`; }
}
class StaticFieldLayout {
  constructor(owner, address, type, name) {
    this.owner = owner; this.static = true; this.address = address; this.type = type; this._name = name; this._key = undefined;
  }
  get key() { return this._key ??= `${this.owner.type}->${this._name}:${this.type}`; }
}
class StaticFieldInfo {
  constructor(ownerType, type, name, nameType) {
    this._ownerType = ownerType; this.type = type; this.name = name; this.nameType = nameType; this._key = undefined;
  }
  get key() { return this._key ??= `${this._ownerType}->${this.name}:${this.type}`; }
}

const nameSigOf = ref => ref.nameSig ?? (ref.name + ref.signature);
const nameTypeOf = ref => ref.nameType ?? (ref.name + ':' + ref.type);

const EMPTY_MAP = new Map();
const EMPTY_ARRAY = Object.freeze([]);
let FIELD_TYPES_SCRATCH = new Uint8Array(256);
const S_FIELDS = Symbol('fields'), S_STATICS = Symbol('statics'), S_FIELD_OFFSETS = Symbol('fieldOffsets'), S_STATIC_OFFSETS = Symbol('staticOffsets'), S_STATICS_ADDR = Symbol('staticsAddr'), S_VIRT_LIST = Symbol('virtList'), S_VTABLE_BUILT = Symbol('vtableBuilt');
export class ClassInfo {
  constructor(id, address, type, cls, dex, superInfo, interfaces, isInterface, instanceSize, refs, vtable, vmap, component) {
    this.id = id; this.address = address; this.type = type; this.failed = null;
    this.cls = cls; this.dex = dex; this.superInfo = superInfo;
    this.interfaces = interfaces; this.isInterface = isInterface;
    this.instanceSize = instanceSize; this.refs = refs;
    this[S_FIELDS] = EMPTY_MAP; this[S_STATICS] = EMPTY_MAP;
    this[S_FIELD_OFFSETS] = null; this[S_STATIC_OFFSETS] = null; this[S_STATICS_ADDR] = 0;
    this.methods = EMPTY_MAP;
    this.interfaceMethods = EMPTY_ARRAY;
    this.vtable = vtable; this.vmap = vmap;
    this.allInterfaces = EMPTY_ARRAY; this.display = EMPTY_ARRAY;
    this.hasDefaults = false; this.hasClinitInOrder = false;
    this.component = component; this.missing = false;
    this.boxKind = undefined; this.memoryProperty = undefined; this.facadeType = undefined;
    this.paintRecord = false; this.canvasRecord = false; this.threadLocalRecord = false;
    this.hostDispatch = null; this.hostCalls = null;
    this[S_VTABLE_BUILT] = true; this[S_VIRT_LIST] = undefined;
  }
  get _fields() { return this[S_FIELDS]; }
  set _fields(v) { this[S_FIELDS] = v; }
  get _statics() { return this[S_STATICS]; }
  set _statics(v) { this[S_STATICS] = v; }
  get _fieldOffsets() { return this[S_FIELD_OFFSETS]; }
  set _fieldOffsets(v) { this[S_FIELD_OFFSETS] = v; }
  get _staticOffsets() { return this[S_STATIC_OFFSETS]; }
  set _staticOffsets(v) { this[S_STATIC_OFFSETS] = v; }
  get _staticsAddr() { return this[S_STATICS_ADDR]; }
  set _staticsAddr(v) { this[S_STATICS_ADDR] = v; }
  get _virtList() { return this[S_VIRT_LIST]; }
  set _virtList(v) { this[S_VIRT_LIST] = v; }
  get vtableBuilt() { return this[S_VTABLE_BUILT]; }
  set vtableBuilt(v) { this[S_VTABLE_BUILT] = v; }
  get fields() {
    const f = this[S_FIELDS];
    return f !== null ? f : this._materializeFields();
  }
  set fields(v) { this[S_FIELDS] = v; }
  get statics() {
    const s = this[S_STATICS];
    return s !== null ? s : this._materializeStatics();
  }
  set statics(v) { this[S_STATICS] = v; }
  _materializeFields() {
    const cls = this.cls, raw = cls._rawFields, offsets = this[S_FIELD_OFFSETS];
    const n = offsets.length, dex = cls.dex, view = dex.reader.view, fo = dex.fieldIdsOffset;
    const ntArr = dex.fieldNameTypes ?? (dex.fieldNameTypes = new Array(dex.fields.length).fill(null));
    const map = new Map();
    for (let i = 0, r = 0; i < n; i++, r += 2) {
      const fidx = raw[r], fp = fo + fidx * 8;
      const ftype = dex.type(view.getUint16(fp + 2, true)), fname = dex.string(view.getUint32(fp + 4, true));
      const nt = ntArr[fidx] ?? (ntArr[fidx] = `${fname}:${ftype}`);
      map.set(nt, new InstanceFieldLayout(this, offsets[i], ftype, fname));
    }
    return this[S_FIELDS] = map;
  }
  _materializeStatics() {
    const cls = this.cls, raw = cls._rawStaticFields, offsets = this[S_STATIC_OFFSETS], staticsAddr = this[S_STATICS_ADDR];
    const n = offsets.length, dex = cls.dex, view = dex.reader.view, fo = dex.fieldIdsOffset;
    const ntArr = dex.fieldNameTypes ?? (dex.fieldNameTypes = new Array(dex.fields.length).fill(null));
    const map = new Map();
    for (let i = 0, r = 0; i < n; i++, r += 2) {
      const fidx = raw[r], fp = fo + fidx * 8;
      const ftype = dex.type(view.getUint16(fp + 2, true)), fname = dex.string(view.getUint32(fp + 4, true));
      const nt = ntArr[fidx] ?? (ntArr[fidx] = `${fname}:${ftype}`);
      map.set(nt, new StaticFieldLayout(this, staticsAddr + offsets[i], ftype, fname));
    }
    return this[S_STATICS] = map;
  }
  declaredMethod(nameSig) { return declaredMethodOf(this, nameSig); }
}
export function setInfoMethod(info, nameSig, mi) {
  if (info.methods === EMPTY_MAP) info.methods = new Map();
  info.methods.set(nameSig, mi);
}
export function declaredMethodOf(info, nameSig) {
  const mi = info.methods.get(nameSig);
  if (mi !== undefined) return mi;
  if (info.cls !== null && !info.isInterface && info.vtableBuilt) {
    const slot = info.vmap.get(nameSig);
    if (slot !== undefined) { const v = info.vtable[slot]; if (v.owner === info && !v.hostDispatch) return v; }
  }
  return undefined;
}

let nextDexCacheId = 1;
let nextLinkerEpoch = 1;
const CONST_CACHE_SIZE = 131072; // power of 2 (shift 15 from 32-bit hash -> 0..131071)
function dexCacheIdOf(dex) {
  let id = dex._linkerCacheId;
  if (id === undefined) { id = nextDexCacheId++; Object.defineProperty(dex, '_linkerCacheId', { value: id, writable: true, configurable: true }); }
  return id;
}
function dexClsCacheOf(dex, epoch) {
  let cache = dex._clsCache;
  if (cache === undefined || dex._clsCacheEpoch !== epoch) {
    cache = new Array(dex.typeTable.length).fill(null);
    Object.defineProperty(dex, '_clsCache', { value: cache, writable: true, configurable: true });
    Object.defineProperty(dex, '_clsCacheEpoch', { value: epoch, writable: true, configurable: true });
  }
  return cache;
}

/** Recognizes short side-effect-free DEX method bodies for core.wasm fast-call dispatch (vmcore/interp.c). */
function detectFastMethod(u16, base16, n, regs, ins) {
  const p0 = regs - ins;
  const u0 = u16[base16], op0 = u0 & 255;
  if (n === 1) {
    if (op0 === 0x0e) return 1; // FAST_RETURN_VOID
    if (op0 === 0x0f || op0 === 0x11) {
      const argIdx = (u0 >>> 8) - p0;
      if (argIdx >= 0 && argIdx < ins && argIdx < 5) return 2 | (argIdx << 8); // FAST_RETURN_PARAM32
    } else if (op0 === 0x10) {
      const argIdx = (u0 >>> 8) - p0;
      if (argIdx >= 0 && argIdx + 1 < ins && argIdx + 1 < 5) return 3 | (argIdx << 8); // FAST_RETURN_PARAM64
    }
    return 0;
  }
  if (n === 2) {
    if (op0 === 0x12) {
      const dst = (u0 >>> 8) & 15, u1 = u16[base16 + 1], op1 = u1 & 255;
      if ((op1 === 0x0f || op1 === 0x11) && (u1 >>> 8) === dst) {
        const lit = ((u0 >>> 12) << 28) >> 28;
        return 4 | ((lit & 0xffff) << 16); // FAST_RETURN_CONST32
      }
    }
    return 0;
  }
  if (n === 3) {
    const u2 = u16[base16 + 2], op2 = u2 & 255;
    if (op0 === 0x13) {
      if ((op2 === 0x0f || op2 === 0x11) && (u2 >>> 8) === (u0 >>> 8)) return 4 | (u16[base16 + 1] << 16); // FAST_RETURN_CONST32
    } else if (op0 === 0x15) {
      if ((op2 === 0x0f || op2 === 0x11) && (u2 >>> 8) === (u0 >>> 8)) return 16 | (u16[base16 + 1] << 16); // FAST_RETURN_CONST_HIGH16
    } else if (op0 >= 0x52 && op0 <= 0x58) {
      const dst = (u0 >>> 8) & 15, objArg = ((u0 >>> 12) & 15) - p0, poolIdx = u16[base16 + 1];
      const okRet = op0 === 0x53 ? op2 === 0x10 : (op2 === 0x0f || op2 === 0x11);
      if (okRet && (u2 >>> 8) === dst && objArg >= 0 && objArg < ins && objArg < 5) {
        const kind = op0 === 0x52 || op0 === 0x54 ? 5 : op0 === 0x53 ? 6 : op0 === 0x55 ? 7 : op0 === 0x56 ? 8 : op0 === 0x57 ? 9 : 10;
        return kind | (objArg << 8) | (poolIdx << 16);
      }
    } else if (op0 >= 0x59 && op0 <= 0x5f && op2 === 0x0e) {
      const valArg = ((u0 >>> 8) & 15) - p0, objArg = ((u0 >>> 12) & 15) - p0, poolIdx = u16[base16 + 1];
      const valEnd = op0 === 0x5a ? valArg + 1 : valArg;
      if (objArg >= 0 && objArg < ins && objArg < 5 && valArg >= 0 && valEnd < ins && valEnd < 5) {
        const kind = op0 === 0x5b ? 12 : op0 === 0x5a ? 13 : 11;
        return kind | ((op0 - 0x59) << 5) | (valArg << 8) | (objArg << 12) | (poolIdx << 16);
      }
    } else if (op0 >= 0x59 && op0 <= 0x5f && (op2 === 0x11 || op2 === 0x0f)) {
      const valArg = ((u0 >>> 8) & 15) - p0, objArg = ((u0 >>> 12) & 15) - p0, retArg = (u2 >>> 8) - p0, poolIdx = u16[base16 + 1];
      const valEnd = op0 === 0x5a ? valArg + 1 : valArg;
      if (objArg >= 0 && objArg < ins && objArg < 5 && valArg >= 0 && valEnd < ins && valEnd < 5 && (retArg === objArg || (op0 !== 0x5a && retArg === valArg))) {
        return 20 | ((op0 - 0x59) << 5) | (valArg << 8) | (objArg << 11) | ((retArg === objArg ? 0 : 1) << 14) | (poolIdx << 16); // FAST_IPUT_RET_OBJ
      }
    } else if (op0 >= 0x60 && op0 <= 0x66) {
      const dst = u0 >>> 8, poolIdx = u16[base16 + 1];
      const okRet = op0 === 0x61 ? op2 === 0x10 : (op2 === 0x0f || op2 === 0x11);
      if (okRet && (u2 >>> 8) === dst) return (op0 === 0x61 ? 15 : 14) | (poolIdx << 16);
    }
  } else if (n === 4 && u16[base16 + 3] === 0x000e && p0 < 16 && ins >= 1) {
    if (u0 === 0x1070 && u16[base16 + 2] === p0) return 18 | (u16[base16 + 1] << 16); // FAST_SUPER_INIT_VOID
    if ((op0 === 0x6e || op0 === 0x70 || op0 === 0x71) && ins <= 5 && p0 + ins <= 16 && (u0 >>> 12) === ins) {
      const u2 = u16[base16 + 2];
      if ((u2 & 15) === p0 && (ins < 2 || ((u2 >>> 4) & 15) === p0 + 1) && (ins < 3 || ((u2 >>> 8) & 15) === p0 + 2)
          && (ins < 4 || ((u2 >>> 12) & 15) === p0 + 3) && (ins < 5 || ((u0 >>> 8) & 15) === p0 + 4)) {
        const invKind = op0 === 0x6e ? 0 : op0 === 0x70 ? 1 : 2;
        return 22 | (invKind << 5) | (ins << 8) | (u16[base16 + 1] << 16); // FAST_FORWARD_NATIVE (void)
      }
    }
  } else if (n === 5 && p0 < 16 && ins >= 1) {
    const u3 = u16[base16 + 3], u4 = u16[base16 + 4], op3 = u3 & 255, op4 = u4 & 255;
    if (u0 === 0x106e && u16[base16 + 2] === p0 && ((op3 === 0x0c && op4 === 0x11) || (op3 === 0x0a && op4 === 0x0f)) && (u3 >>> 8) === (u4 >>> 8)) {
      return 21 | (u16[base16 + 1] << 16); // FAST_BRIDGE_VIRTUAL0
    }
    if ((op0 === 0x6e || op0 === 0x70 || op0 === 0x71) && ins <= 5 && p0 + ins <= 16 && (u0 >>> 12) === ins
        && ((op3 === 0x0c && op4 === 0x11) || (op3 === 0x0a && op4 === 0x0f) || (op3 === 0x0b && op4 === 0x10)) && (u3 >>> 8) === (u4 >>> 8)) {
      const u2 = u16[base16 + 2];
      if ((u2 & 15) === p0 && (ins < 2 || ((u2 >>> 4) & 15) === p0 + 1) && (ins < 3 || ((u2 >>> 8) & 15) === p0 + 2)
          && (ins < 4 || ((u2 >>> 12) & 15) === p0 + 3) && (ins < 5 || ((u0 >>> 8) & 15) === p0 + 4)) {
        const invKind = op0 === 0x6e ? 0 : op0 === 0x70 ? 1 : 2;
        return 22 | (invKind << 5) | (1 << 7) | (ins << 8) | (u16[base16 + 1] << 16); // FAST_FORWARD_NATIVE (ret)
      }
    }
  } else if (n === 6 && u16[base16 + 5] === 0x000e && p0 < 16 && ins >= 2) {
    if (u0 === 0x1070 && u16[base16 + 2] === p0 && u16[base16 + 1] === 0 && u16[base16 + 4] === 1) {
      const u3 = u16[base16 + 3], op3 = u3 & 255;
      if (op3 >= 0x59 && op3 <= 0x5f) {
        const valArg = ((u3 >>> 8) & 15) - p0, objArg = ((u3 >>> 12) & 15) - p0, valEnd = op3 === 0x5a ? valArg + 1 : valArg;
        if (objArg === 0 && valArg >= 0 && valEnd < ins && valEnd < 5) return 19 | ((op3 - 0x59) << 6) | (valArg << 9);
      }
    } else if (op0 >= 0x59 && op0 <= 0x5f && u16[base16 + 1] === 0 && u16[base16 + 2] === 0x1070 && u16[base16 + 3] === 1 && u16[base16 + 4] === p0) {
      const valArg = ((u0 >>> 8) & 15) - p0, objArg = ((u0 >>> 12) & 15) - p0, valEnd = op0 === 0x5a ? valArg + 1 : valArg;
      if (objArg === 0 && valArg >= 0 && valEnd < ins && valEnd < 5) return 19 | (1 << 5) | ((op0 - 0x59) << 6) | (valArg << 9);
    }
  }
  if (n >= 3) {
    if (op0 === 0x39) {
      const paramIdx = (u0 >>> 8) - p0, off = (u16[base16 + 1] << 16) >> 16;
      if (paramIdx >= 0 && paramIdx < ins && paramIdx < 5 && off > 0 && off < n && u16[base16 + off] === 0x000e) {
        return 17 | (paramIdx << 8); // FAST_IF_NEZ_RETURN_VOID
      }
    } else if (op0 === 0x38 && u16[base16 + 2] === 0x000e) {
      const paramIdx = (u0 >>> 8) - p0;
      if (paramIdx >= 0 && paramIdx < ins && paramIdx < 5) return 17 | (paramIdx << 8); // FAST_IF_NEZ_RETURN_VOID
    }
  }
  return 0;
}

export class Linker {
  /**
   * `runtime`: the lab's APKRuntime (its `classes` table, `parent`); `memory`: the shared WebAssembly.Memory; [metaStart, metaEnd): the region this linker owns. `natives`: method key
   * -> native id for methods without DEX code (the core's NATIVE_* ids).
   */
  constructor(runtime, { memory, metaStart, metaEnd, natives = DEFAULT_NATIVES, maxMethods = 1 << 16, maxClasses = 1 << 16, maxStrings = 1 << 16 }) {
    this.r = runtime; this.memory = memory; this.unsharedMemory = !(typeof SharedArrayBuffer === 'function' && memory.buffer instanceof SharedArrayBuffer); this.top = metaStart; this.end = metaEnd; this.natives = natives;
    const initBuf = memory.buffer;
    this.view = new Uint32Array(initBuf); this.view8 = new Uint8Array(initBuf); this.view16 = new Uint16Array(initBuf);
    this.maxMethods = maxMethods; this.maxClasses = maxClasses; this.maxStrings = maxStrings;
    this.onLinked = null; this.onDexClass = null; this.onRoutedDexClass = null; this.onMethodCreated = null; this.hostFallbackResolve = null;
    this.classes = new Map(); this.classList = []; this.methodList = [];
    this.cDex = new Uint32Array(CONST_CACHE_SIZE); this.cEntry = new Int32Array(CONST_CACHE_SIZE);
    this.cA = new Uint32Array(CONST_CACHE_SIZE); this.cB = new Uint32Array(CONST_CACHE_SIZE);
    this._dex = runtime.dex ?? null;
    this._dynEpoch = this._dex?.dynamicFiles?.length ?? 0;
    this._linkerEpoch = nextLinkerEpoch++;
    this._htKey = new Int32Array(256); this._htVal = new Int32Array(256); this._htGen = new Int32Array(256); this._htCurGen = 0;
    this._fastStaticAddr = 0;
    this.methodsAt = {
      get: addr => {
        if (!addr || (addr & 3) || addr >= this.top) return undefined;
        const id = this.u32[(addr + METHOD.id) >>> 2];
        const mi = this.methodList[id];
        return mi !== undefined && mi.address === addr ? mi : undefined;
      },
      has: addr => this.methodsAt.get(addr) !== undefined,
      set() {},
      clear() {},
    };
    this.strings = new Map(); this.error = null;
    this.core = null; this.thread = 0; this.defaultThread = 0;   // bindCore: the exports that make interned String records for static initial values, and a thread to allocate as
    this.staticRoots = [];   // addresses of every reference static slot laid out so far (collector roots: static storage is metaspace, never heap)
    this.extraRoots = [];    // [address, words] ranges of metaspace that hold heap references for others (the host state's box caches, vmcore/js/host-linking.js)
    this.vm = this.alloc(VM_RECORD.SIZE);
    this.methodTable = this.alloc(4 * maxMethods); this.classTable = this.alloc(4 * maxClasses); this.stringTable = this.alloc(4 * maxStrings);
    this.w32(this.vm + VM_RECORD.methods, this.methodTable); this.w32(this.vm + VM_RECORD.strings, this.stringTable); this.w32(this.vm + VM_RECORD.classes, this.classTable);
    this.exceptionTable = this.alloc(4 * WELL_KNOWN.length); this.w32(this.vm + VM_RECORD.exceptionClasses, this.exceptionTable);
    this.classObjectTable = this.alloc(4 * maxClasses); this.w32(this.vm + VM_RECORD.classObjects, this.classObjectTable);   // classes.h: the Class object of each class by id
    this.linkErrors = new Map();   // thread -> the message of the link error env.resolve just answered (takeLinkError)
    this.imports = { resolve: (t, method, what) => this.resolve(t >>> 0, method >>> 0, what >>> 0) };
  }
  dispose() {
    this.classes.clear(); this.classList.length = 0; this.methodList.length = 0; this.methodsAt.clear();
    this.strings.clear(); this.staticRoots.length = 0; this.extraRoots.length = 0; this.linkErrors.clear();
    this.cDex = this.cEntry = this.cA = this.cB = null;
    this._htKey = this._htVal = this._htGen = null;
    this.view = this.view8 = this.view8Of = this.view16 = this.view16Of = this.memory = this.core = null;
  }
  clearDexCaches() { this.cDex?.fill(0); this._linkerEpoch = nextLinkerEpoch++; }
  cacheConstant(dex, entry, au, bu) {
    if (this.cDex === null || entry > 0x7fffffff) return;
    const dyn = this._dex !== null ? this._dex.dynamicFiles : undefined;
    const epoch = dyn !== undefined ? dyn.length : 0;
    if (this._dynEpoch !== epoch) { this._dynEpoch = epoch; this.clearDexCaches(); }
    const dexId = dex._linkerCacheId ?? dexCacheIdOf(dex);
    const slot = Math.imul(entry ^ Math.imul(dexId, 0x9e3779b1), 0x85ebca6b) >>> 15;
    this.cDex[slot] = dexId; this.cEntry[slot] = entry; this.cA[slot] = au; this.cB[slot] = bu;
  }
  classOfTypeIdx(dex, ti) {
    const epoch = this._linkerEpoch;
    const cache = dex._clsCacheEpoch === epoch ? dex._clsCache : dexClsCacheOf(dex, epoch);
    let info = cache[ti];
    if (info !== null) {
      if (info.failed !== null) throw info.failed;
      return info;
    }
    info = this.classOf(dex.typeAt(ti));
    if (info.failed === null) cache[ti] = info;
    return info;
  }
  requireClassOfTypeIdx(dex, ti) {
    const epoch = this._linkerEpoch;
    const cache = dex._clsCacheEpoch === epoch ? dex._clsCache : dexClsCacheOf(dex, epoch);
    let info = cache[ti];
    if (info !== null) {
      if (info.failed !== null) throw info.failed;
      if (info.missing && this.unresolvable(info.type)) throw new LinkError(KIND_NO_CLASS_DEF, `Failed resolution of: ${info.type.replace(/^\[+/, '')}`);
      return info;
    }
    info = this.requireClassOf(dex.typeAt(ti));
    if (info.failed === null) cache[ti] = info;
    return info;
  }

  // ---- memory
  // The core's WebAssembly.Memory is allocated at its final size before the Linker is created and never grows afterwards (host-bridge.js). Unshared synthetic tests that
  // detach the buffer still trigger a lazy renew when view.length drops to 0, avoiding the C++ memory.buffer getter on every word access.
  get u32() {
    const view = this.view;
    if (view !== undefined && (!this.unsharedMemory || view.length !== 0)) return view;
    const buf = this.memory.buffer;
    this.view8 = new Uint8Array(buf); this.view16 = new Uint16Array(buf);
    return this.view = new Uint32Array(buf);
  }
  /** A byte view of the same buffer as `u32` (renewed with it). */
  get u8() { const v = this.view8; if (v !== undefined && (!this.unsharedMemory || v.length !== 0)) return v; this.u32; return this.view8; }
  /** A 16-bit view of the same buffer as `u32` (renewed with it). */
  get u16() { const v = this.view16; if (v !== undefined && (!this.unsharedMemory || v.length !== 0)) return v; this.u32; return this.view16; }
  w32(at, value) { this.u32[at >>> 2] = value >>> 0; }
  r32(at) { return this.u32[at >>> 2]; }
  w64(at, value) { const v = BigInt.asUintN(64, value); this.w32(at, Number(v & 0xffffffffn)); this.w32(at + 4, Number(v >> 32n)); }
  alloc(bytes, alignment = 8) {
    const at = align(this.top, alignment); if (at + bytes > this.end) throw new Error(`vmcore linker: metaspace exhausted (${this.end - at} bytes left, ${bytes} wanted)`);
    this.top = at + bytes; return at;
  }
  words(values) {
    const n = values.length, at = this.alloc(4 * Math.max(1, n), 4), u32 = this.u32, base = at >>> 2;
    for (let i = 0; i < n; i++) u32[base + i] = values[i] >>> 0;
    return at;
  }
  countedList(values) {
    const n = values.length; if (!n) return 0;
    const at = this.alloc(4 * (n + 1), 4), u32 = this.u32, base = at >>> 2;
    u32[base] = n >>> 0;
    for (let i = 0; i < n; i++) u32[base + 1 + i] = values[i] >>> 0;
    return at;
  }
  writeItableColumn(info, it) {
    const methods = it.interfaceMethods, n = methods.length;
    const at = this.alloc(4 * Math.max(1, n), 4), u32 = this.u32, base = at >>> 2;
    for (let i = 0; i < n; i++) u32[base + i] = info.vtable[info.vmap.get(methods[i].nameSig)].address >>> 0;
    return at;
  }
  /** The collector's roots that live in metaspace, as root-buffer entries (gc.h): [address, words] ranges of reference static slots, and the interned string table. */
  rootRanges() {
    return [...this.staticRoots.map(at => [at, 1]), ...(this.strings.size ? [[this.stringTable, this.strings.size]] : []), ...(this.classList.length ? [[this.classObjectTable, this.classList.length]] : []),
      ...this.extraRoots];
  }

  // ---- classes
  /** The laid-out class `type` (a descriptor), laying it out (and its supertypes) on first use. */
  classOf(type) {
    const known = this.classes.get(type); if (known !== undefined) { if (known.failed !== null) throw known.failed; return known; }
    if (type[0] === '[') return this.arrayClass(type);
    if (type.length === 1) return this.primitiveClass(type);
    const cls = this.r.classes.get(type); let info;
    // A layout that fails after its record was registered (newClass) leaves a record without methods or vtable. It stays failed: whoever asks for the class again -- the app's
    // own first use after a preparation ahead of it (src/prepare-ahead.js), a subclass, a later event -- gets the same explicit error, never the half-made record.
    try { info = cls ? this.dexClass(type, cls) : this.hostClass(type); } catch (error) { const partial = this.classes.get(type); if (partial !== undefined && partial.failed === null) partial.failed = error; throw error; }
    if (type === OBJECT) this.classOf(CLASS_TYPE);   // java.lang.Class exists (VM.classClass) as soon as any class does, so that Object.getClass and const-class have it
    return info;
  }
  /**
   * Would APKRuntime.assertResolvable throw NoClassDefFoundError for `type`: a class the code names that is in no DEX, not a platform namespace and not one the JavaScript VM's hosts
   * provide (arrays by their component). Such a class gets a bare host record marked CLASS_MISSING, and the instructions that need it throw (exceptions.h).
   */
  unresolvable(type) {
    if (typeof type !== 'string' || this.r.classes.has(type)) return false;
    const component = type.replace(/^\[+/, ''); if (component.length === 1 || this.r.classes.has(component)) return false;
    return !(this.r.constructor.isPlatformSpace(component) || this.r.classResolvable(component));
  }
  /** Throws the link error NoClassDefFoundError when `type` is unresolvable (APKRuntime.throwNoClassDef's message). */
  requireClass(type) {
    const known = this.classes.get(type);
    if (known !== undefined && !known.missing) return;
    if (this.unresolvable(type)) throw new LinkError(KIND_NO_CLASS_DEF, `Failed resolution of: ${type.replace(/^\[+/, '')}`);
  }
  /** Fast combined requireClass + classOf for resolved constant lookups. */
  requireClassOf(type) {
    const known = this.classes.get(type);
    if (known !== undefined) {
      if (known.failed !== null) throw known.failed;
      if (known.missing && this.unresolvable(type)) throw new LinkError(KIND_NO_CLASS_DEF, `Failed resolution of: ${type.replace(/^\[+/, '')}`);
      return known;
    }
    if (type.charCodeAt(0) === 76) {
      const cls = this.r.classes.get(type);
      if (cls !== undefined) {
        try { return this.dexClass(type, cls); } catch (error) { const partial = this.classes.get(type); if (partial !== undefined && partial.failed === null) partial.failed = error; throw error; }
      }
    }
    if (this.unresolvable(type)) throw new LinkError(KIND_NO_CLASS_DEF, `Failed resolution of: ${type.replace(/^\[+/, '')}`);
    return this.classOf(type);
  }
  /** Is every class from `info` up to (not including) java.lang.Object code of the app or its libraries (APKRuntime.resolveInvoke's test before NoSuchMethodError): no platform ancestor. */
  appCode(info) {
    if (this.r.constructor.isPlatformSpace(info.type)) return false;
    const boot = this.r.dex.bootDexes;
    for (let c = info, n = 0; c && c.type !== OBJECT && n < 64; c = c.superInfo, n++) if (!c.cls || boot?.has(c.cls.dex)) return false;
    return true;
  }
  /** Does class or interface `info` implement or extend, at any depth, an interface without DEX code (its methods unknown to the core's tables). */
  hostInterfaceAbove(info) { return this.interfaceSearchOrder(info).some(it => !it.cls); }
  /** The message the linker kept for `thread`'s last link error (consumed). */
  takeLinkError(thread) { const message = this.linkErrors.get(thread >>> 0) ?? null; this.linkErrors.delete(thread >>> 0); return message; }
  newClass(type, { cls = null, dex = undefined, superInfo = null, interfaces = EMPTY_ARRAY, isInterface = false, instanceSize = OBJECT_HEADER, refs = EMPTY_ARRAY, vtable = EMPTY_ARRAY, vmap = EMPTY_MAP, component = undefined } = {}) {
    if (this.classList.length >= this.maxClasses) throw new Error('vmcore linker: class table full');
    const id = this.classList.length, address = this.alloc(CLASS.SIZE);
    const info = new ClassInfo(id, address, type, cls, dex, superInfo, interfaces, isInterface, instanceSize, refs, vtable, vmap, component);
    this.classList.push(info);
    const u32 = this.u32;
    u32[(this.classTable >>> 2) + id] = address >>> 0;
    this.classes.set(type, info);
    // Write CLASS.nameAscii eagerly so Class.getName / Object.toString / StringBuilder.append(Object) stay in C without bridge deferrals.
    const desc = this.interfaceRecords?.get(type) ?? type, dlen = desc.length;
    if (dlen === 1) {
      const pName = PRIMITIVE_BINARY[desc];
      if (pName !== undefined) {
        const len = pName.length, nameAddr = this.alloc(4 + len);
        u32[nameAddr >>> 2] = len >>> 0;
        const bytes = this.u8;
        for (let i = 0; i < len; i++) bytes[nameAddr + 4 + i] = pName.charCodeAt(i);
        u32[(address + CLASS.nameAscii) >>> 2] = nameAddr >>> 0;
      }
    } else if (desc.charCodeAt(0) === 91) {
      const savedTop = this.top, nameAddr = this.alloc(4 + dlen), bytes = this.u8;
      let ascii = true;
      for (let i = 0; i < dlen; i++) {
        const c = desc.charCodeAt(i);
        if (c >= 128) { ascii = false; break; }
        bytes[nameAddr + 4 + i] = c === 47 ? 46 : c;
      }
      if (ascii) {
        u32[nameAddr >>> 2] = dlen >>> 0;
        u32[(address + CLASS.nameAscii) >>> 2] = nameAddr >>> 0;
      } else {
        bytes.fill(0, nameAddr, nameAddr + 4 + dlen);
        this.top = savedTop;
      }
    } else if (desc.charCodeAt(0) === 76 && desc.charCodeAt(dlen - 1) === 59) {
      let end = dlen - 1;
      if (end > 6) {
        let p = end - 1;
        while (p > 5 && desc.charCodeAt(p) >= 48 && desc.charCodeAt(p) <= 57) p--;
        if (p < end - 1 && p >= 5 && desc.charCodeAt(p) === 114 && desc.charCodeAt(p - 1) === 100 && desc.charCodeAt(p - 2) === 108 && desc.charCodeAt(p - 3) === 36 && desc.charCodeAt(p - 4) === 36) end = p - 4;
      }
      const len = end - 1, savedTop = this.top, nameAddr = this.alloc(4 + len), bytes = this.u8;
      let ascii = true;
      for (let i = 0; i < len; i++) {
        const c = desc.charCodeAt(i + 1);
        if (c >= 128) { ascii = false; break; }
        bytes[nameAddr + 4 + i] = c === 47 ? 46 : c;
      }
      if (ascii) {
        u32[nameAddr >>> 2] = len >>> 0;
        u32[(address + CLASS.nameAscii) >>> 2] = nameAddr >>> 0;
      } else {
        bytes.fill(0, nameAddr, nameAddr + 4 + len);
        this.top = savedTop;
      }
    }
    if (this.unsharedMemory) u32[(this.vm + VM_RECORD.classCount) >>> 2] = this.classList.length;
    else Atomics.store(u32, (this.vm + VM_RECORD.classCount) >>> 2, this.classList.length);   // a collection run by any thread walks VM.classes (vmcore/threads.h)
    return info;
  }
  primitiveClass(type) {
    const info = this.newClass(type, {}); info.display = [info.address];
    this.writeClass(info, { flags: CLASS_PRIMITIVE, initState: INITIALIZED });
    return info;
  }
  arrayClass(type) {
    const component = this.classOf(type.slice(1)), object = this.classOf(OBJECT), size = width(type[1]);
    const info = this.newClass(type, { superInfo: object, component, instanceSize: 0, vtable: object.vtable, vmap: object.vmap });
    info.display = [object.address, info.address];
    this.writeClass(info, { flags: CLASS_ARRAY | (isReference(type.slice(1)) ? CLASS_REF_ELEMENTS : 0) | (size << 8) | (component.missing ? CLASS_MISSING : 0), initState: INITIALIZED, component: component.address, accessFlags: 0x411 });
    const u32 = this.u32;
    if (this.unsharedMemory) u32[(component.address + CLASS.arrayClass) >>> 2] = info.address >>> 0;
    else Atomics.store(u32, (component.address + CLASS.arrayClass) >>> 2, info.address >>> 0);
    info.missing = component.missing;
    return info;
  }
  /**
   * A class without DEX code (java.lang.Object and the classes the lab's hosts implement): its superclass chain, the interfaces the JavaScript VM gives it (APKRuntime.interfaces,
   * e.g. String's CharSequence, Comparable and Serializable), no fields or methods of its own, initialized. A host type the JavaScript VM takes for an interface
   * (APKRuntime.isInterfaceType) is laid out as one, with the methods natives.js HOST_INTERFACE_METHODS lists as its itable columns. A host class's itable maps each interface
   * method to its vtable: a host virtual (HOST_VIRTUALS, a C native or unbound), else a slot added for the interface's first default method, else an unbound host method.
   */
  hostClass(type) {
    const recordOf = this.interfaceRecords?.get(type);   // interfaceRecordClass below
    const superType = type === OBJECT ? null : recordOf !== undefined ? OBJECT : (this.r.parent?.(type) ?? OBJECT);
    let superInfo = superType && superType !== type ? this.classOf(superType) : null;
    const isInterface = ARRAY_SUPERTYPES.has(type) || !!this.r.isInterfaceType?.(type) || this.hostInterfaceNames().has(type);
    const interfaces = this.interfaceInfos(recordOf !== undefined ? [recordOf] : (this.r.interfaces?.(type) ?? []).filter(it => it !== type)).filter(it => it.isInterface);
    // a host class whose parent the JavaScript VM names is an interface (a lab view object "extends" java.util.Set: APKRuntime.isSubtype walks parent() either way): it implements
    // it, and its superclass is java.lang.Object
    if (superInfo !== null && superInfo.isInterface && !isInterface) { if (!interfaces.includes(superInfo)) interfaces.push(superInfo); superInfo = this.classOf(OBJECT); }
    if (!isInterface && superInfo !== null && !superInfo.vtableBuilt) this.ensureVtable(superInfo);
    const info = this.newClass(type, { superInfo, isInterface, interfaces, instanceSize: superInfo && !isInterface ? superInfo.instanceSize : OBJECT_HEADER, refs: superInfo?.refs ?? [],
      vtable: isInterface ? [] : (superInfo?.vtable.slice() ?? []), vmap: isInterface || !superInfo ? new Map() : flattenVMap(superInfo.vmap) });
    info.display = [...(superInfo?.display ?? []), info.address];
    const shape = this.hostShape(info), missing = info.missing = this.unresolvable(type);
    if (type === CLASS_TYPE) { info.instanceSize = CLASS_OBJECT_BYTES; info.refs = [12]; }   // classes.h: Class* at +8, cached getName() String ref at +12
    if (isInterface) {
      info.interfaceMethods = (HOST_INTERFACE_METHODS.get(type) ?? []).map((nameSig, i) => {
        const mi = this.hostMethod(info, hostReference(nameSig), false); mi.vtableIndex = i; this.w32(mi.address + METHOD.vtableIndex, i);
        this.w32(mi.address + METHOD.flags, mi.flags |= M_INTERFACE | M_ABSTRACT); return mi;
      });
      info.allInterfaces = this.superinterfaces(info);
    } else {
      const supports = !missing ? this.r.platform?.supports : null;
      if (superInfo !== null) {
        for (let slot = 0; slot < info.vtable.length; slot++) {
          const prev = info.vtable[slot];
          if ((prev.flags & M_ABSTRACT) !== 0 || (superInfo.cls !== null && supports && supports.call(this.r.platform, `${type}->${prev.nameSig}`))) {
            const mi = this.hostMethod(info, hostReference(prev.nameSig), false);
            mi.vtableIndex = slot; this.w32(mi.address + METHOD.vtableIndex, slot);
            info.vtable[slot] = mi;
          }
        }
      }
      const order = info.allInterfaces = this.interfaceSearchOrder(info);
      for (let i = 0; i < order.length; i++) if (!order[i].vtableBuilt) this.ensureVtable(order[i]);
      const firstDefault = nameSig => { for (const it of order) { const mi = it.methods.get(nameSig); if (mi && mi.hasCode && !(mi.accessFlags & (ACC_STATIC | ACC_ABSTRACT))) return mi; } return null; };
      for (const it of order) for (const im of it.interfaceMethods) if (!info.vmap.has(im.nameSig)) {
        const slot = info.vtable.length, inherited = firstDefault(im.nameSig), mi = inherited ?? this.hostMethod(info, hostReference(im.nameSig), false);
        info.vmap.set(im.nameSig, slot); info.vtable.push(mi);
        if (!inherited) { mi.vtableIndex = slot; this.w32(mi.address + METHOD.vtableIndex, slot); }
      }
    }
    this.writeClass(info, { flags: (isInterface ? CLASS_INTERFACE | (ARRAY_SUPERTYPES.has(type) ? CLASS_ARRAY_SUPERTYPE : 0) : 0) | shape | (missing ? CLASS_MISSING : 0), initState: INITIALIZED,
      accessFlags: isInterface ? ACC_INTERFACE | ACC_ABSTRACT | 1 : 1,
      itable: isInterface ? info.allInterfaces.map(it => [it, 0]) : info.allInterfaces.map(it => [it, this.writeItableColumn(info, it)]) });
    if (type === STRING) this.w32(this.vm + VM_RECORD.stringClass, info.address);
    if (type === CLASS_TYPE) this.w32(this.vm + VM_RECORD.classClass, info.address);
    return info;
  }
  /**
   * Host types the platform's host registries use as interfaces (src/host-contract.js): every type named in the interface list of a type a registry declares. The JavaScript VM
   * never needs to know (its subtype test reads the lists); the core lays an interface out differently from a class, whichever of the two the code names first.
   */
  /**
   * The class of a record the JavaScript VM types as an interface (APKRuntime.annotationProxy: makeObject of an annotation type, whose methods its dispatch answers from the
   * record's annotationValues): a host class that implements it, every method a host-dispatch record (vmcore/js/host-linking.js), its facades typed as the interface itself.
   */
  interfaceRecordClass(iface) {
    const name = 'Lapkweb/vmcore/InterfaceRecord_' + iface.slice(1, -1).replaceAll('/', '_') + ';';
    let info = this.classes.get(name);
    if (info === undefined) { (this.interfaceRecords ??= new Map()).set(name, iface); info = this.classOf(name); info.facadeType = iface; }
    return info;
  }
  /** The records of the types a class implements: a host type named there is an interface (the JavaScript VM's subtype test reads the list; the core lays it out as one). */
  interfaceInfos(types) {
    const names = this.hostInterfaceNames();
    for (const t of types) {
      if (this.r.classes?.has?.(t)) continue;
      names.add(t);
      // a host type first met as a plain type (a field's or an array's type, before any class that implements it was laid out) is an interface from here on: the subtype test
      // of the core looks for an interface in the itables (a class laid out earlier does not list it, as it did not before)
      const known = this.classes.get(t);
      if (known !== undefined && !known.isInterface && !known.cls && t !== OBJECT && t[0] !== '[') {
        known.isInterface = true;
        this.w32(known.address + CLASS.flags, this.r32(known.address + CLASS.flags) | CLASS_INTERFACE); this.w32(known.address + CLASS.accessFlags, this.r32(known.address + CLASS.accessFlags) | ACC_INTERFACE | ACC_ABSTRACT);
      }
    }
    return types.map(t => this.classOf(t));
  }
  hostInterfaceNames() {
    if (this.hostInterfaces !== undefined) return this.hostInterfaces;
    const names = this.r.platform?.allHostInterfaces?.() ?? new Set();
    if (!this.r.platform?.allHostInterfaces) {
      for (const host of this.r.platform?.contractHosts ?? []) {
        const declared = host?.parents, listOf = host?.interfacesOf ?? (typeof host?.interfaces === 'function' ? host.interfaces : null);
        if (!(declared instanceof Map) || listOf === null) continue;
        for (const owner of declared.keys()) for (const it of listOf(owner) ?? []) names.add(it);
      }
    }
    for (const name of [...names]) if (this.r.classes?.has?.(name)) names.delete(name);   // DEX types are what their DEX says
    return (this.hostInterfaces = names);
  }
  dexClass(type, cls) {
    const superInfo = cls.superclass ? this.classOf(cls.superclass) : null, interfaces = cls.interfaces.length ? this.interfaceInfos(cls.interfaces) : EMPTY_ARRAY, isInterface = (cls.flags & ACC_INTERFACE) !== 0;
    const info = this.newClass(type, { cls, dex: cls.dex, superInfo, interfaces, isInterface });
    this.layInstanceFields(info, cls);
    // statics, with the DEX initial values (lazy Map on ClassInfo; zero string decoding unless queried)
    let statics = 0, staticRefs = EMPTY_ARRAY;
    if (cls._rawStaticFields !== undefined) {
      const raw = cls._rawStaticFields;
      if (raw !== null) {
        const n = raw.length >>> 1, dex = cls.dex, view = dex.reader.view, fo = dex.fieldIdsOffset;
        const offsets = new Int32Array(n);
        let staticBytes = 0;
        for (let i = 0, r = 0; i < n; i++, r += 2) {
          const ch = dex.typeFirstByte(view.getUint16(fo + raw[r] * 8 + 2, true));
          const w = (ch === 74 || ch === 68) ? 8 : 4;
          staticBytes = (staticBytes + w - 1) & -w;
          offsets[i] = staticBytes;
          if (ch === 76 || ch === 91) { if (staticRefs === EMPTY_ARRAY) staticRefs = []; staticRefs.push(staticBytes); }
          staticBytes += w;
        }
        if (staticBytes) statics = this.alloc(staticBytes);
        for (let i = 0; i < staticRefs.length; i++) this.staticRoots.push(statics + staticRefs[i]);
        info._staticOffsets = offsets;
        info._staticsAddr = statics;
        info._statics = null;
        if (cls.staticValuesOffset) {
          const cursor = { p: cls.staticValuesOffset }, count = dex.reader.uleb(cursor);
          if (count > n) throw new Error(`invalid encoded static values in ${type}`);
          for (let i = 0; i < count; i++) {
            const fidx = raw[i << 1], ch = dex.typeFirstByte(view.getUint16(fo + fidx * 8 + 2, true));
            this.writeStaticValueRaw(statics + offsets[i], ch, dex.encodedValue(cursor), cls, fidx);
          }
        }
      } else if (cls.staticValuesOffset) {
        const cursor = { p: cls.staticValuesOffset }, count = cls.dex.reader.uleb(cursor);
        if (count > 0) throw new Error(`invalid encoded static values in ${type}`);
      }
    } else if (cls.staticFields.length > 0) {
      const { staticFields, offsets, staticBytes } = this.staticLayout(cls);
      if (staticBytes) statics = this.alloc(staticBytes);
      this.layStatics(info, staticFields, offsets, statics);
      for (let i = 0; i < staticFields.length; i++) if (isReference(staticFields[i].type)) { if (staticRefs === EMPTY_ARRAY) staticRefs = []; staticRefs.push(offsets[i]); this.staticRoots.push(statics + offsets[i]); }
      if (cls.staticValuesOffset) {
        const cursor = { p: cls.staticValuesOffset }, count = cls.dex.reader.uleb(cursor);
        if (count > staticFields.length) throw new Error(`invalid encoded static values in ${type}`);
        for (let i = 0; i < count; i++) this.writeStaticValue(statics + offsets[i], staticFields[i], cls.dex.encodedValue(cursor));
      }
    } else if (cls.staticValuesOffset) {
      const cursor = { p: cls.staticValuesOffset }, count = cls.dex.reader.uleb(cursor);
      if (count > 0) throw new Error(`invalid encoded static values in ${type}`);
    }
    // methods: register <clinit> eagerly; virtual methods + vtable + itable columns are deferred to ensureVtable(info) on first K_NEW / K_VIRTUAL / K_SUPER / K_INTERFACE / makeObject!
    info.hasDefaults = false;
    let clinit = undefined;
    if (cls._rawVirtual !== undefined) {
      info.vtableBuilt = false;
      const rawV = cls._rawVirtual;
      if (isInterface && rawV !== null) {
        for (let r = 0; r < rawV.length; r += 3) {
          if (!(rawV[r + 1] & (ACC_STATIC | ACC_ABSTRACT | ACC_PRIVATE)) && rawV[r + 2] !== 0) { info.hasDefaults = true; break; }
        }
      }
      const clinitRow = cls._clinitRow;
      if (clinitRow >= 0) {
        const rawD = cls._rawDirect, dex = cls.dex;
        clinit = this.dexMethodRaw(info, dex, rawD[clinitRow], rawD[clinitRow + 1], rawD[clinitRow + 2], '<clinit>', '<clinit>()V');
        setInfoMethod(info, '<clinit>()V', clinit);
      }
      info.allInterfaces = isInterface
        ? (interfaces.length ? this.superinterfaces(info) : EMPTY_ARRAY)
        : (interfaces.length ? this.interfaceSearchOrder(info) : (superInfo ? superInfo.allInterfaces : EMPTY_ARRAY));
    } else {
      const eagerMap = cls.methods;
      const methodCount = eagerMap.size;
      if (methodCount > 0) {
        if (this.methodList.length + methodCount > this.maxMethods) throw new Error('vmcore linker: method table full');
        const stride = align(METHOD.SIZE, 8);
        let at = this.alloc(stride * methodCount);
        const u32 = this.u32, mtBase = this.methodTable >>> 2;
        for (const [nameSig, definition] of eagerMap) {
          const method = definition.method, aflags = definition.flags, isStatic = (aflags & ACC_STATIC) !== 0, code = definition.code;
          const kind = code ? METHOD_UNLINKED : aflags & ACC_NATIVE ? (this.natives.get(method.key) ?? METHOD_UNBOUND) : aflags & ACC_ABSTRACT ? METHOD_ABSTRACT : METHOD_UNBOUND;
          const mflags = (isStatic ? M_STATIC : 0) | (method.name === '<init>' ? M_CONSTRUCTOR : 0) | (method.name === '<clinit>' ? M_CLINIT : 0) | (aflags & ACC_NATIVE ? M_NATIVE : 0)
            | (aflags & ACC_ABSTRACT ? M_ABSTRACT : 0) | (isInterface ? M_INTERFACE : 0);
          const regs = code?.registers ?? 0, ins = code?.incoming ?? wordCount(method.parameters) + (isStatic ? 0 : 1);
          const id = this.methodList.length;
          const mi = new MethodInfo(id, at, info, method.name, nameSig, definition, aflags, kind, mflags, regs, ins, undefined, method.dex ?? null, method.index ?? -1, code ? code.offset - 16 : 0);
          this.methodList.push(mi); setInfoMethod(info, nameSig, mi);
          const base = at >>> 2;
          u32[mtBase + id] = at >>> 0;
          u32[base + (METHOD.registers >> 2)] = regs >>> 0;
          u32[base + (METHOD.ins >> 2)] = ins >>> 0;
          u32[base + (METHOD.kind >> 2)] = kind >>> 0;
          u32[base + (METHOD.owner >> 2)] = info.address >>> 0;
          u32[base + (METHOD.flags >> 2)] = mflags >>> 0;
          u32[base + (METHOD.vtableIndex >> 2)] = NO_SLOT >>> 0;
          u32[base + (METHOD.id >> 2)] = id >>> 0;
          u32[base + (METHOD.accessFlags >> 2)] = aflags >>> 0;
          at += stride;
          if (isInterface && !info.hasDefaults && method.name !== '<clinit>' && !(aflags & (ACC_STATIC | ACC_ABSTRACT | ACC_PRIVATE)) && code) info.hasDefaults = true;
        }
      }
      clinit = info.methods.get('<clinit>()V');
      if (isInterface) {
        const ifaceMethods = info.interfaceMethods = [];
        let idx = 0;
        const u32 = this.u32;
        for (const mi of info.methods.values()) {
          if (!(mi.accessFlags & (ACC_STATIC | ACC_PRIVATE)) && mi.name !== '<clinit>') {
            ifaceMethods.push(mi); mi.vtableIndex = idx; u32[(mi.address + METHOD.vtableIndex) >>> 2] = idx >>> 0; idx++;
          }
        }
        info.allInterfaces = interfaces.length ? this.superinterfaces(info) : EMPTY_ARRAY;
      } else this.buildVtable(info);
    }
    info.display = superInfo ? [...superInfo.display, info.address] : [info.address];
    let hasClinit = clinit !== undefined;
    if (!hasClinit && !isInterface) {
      if (superInfo?.hasClinitInOrder) hasClinit = true;
      else if (info.allInterfaces.length > 0) {
        const allI = info.allInterfaces;
        for (let i = 0; i < allI.length; i++) if (allI[i].hasDefaults && allI[i].hasClinitInOrder) { hasClinit = true; break; }
      }
    }
    info.hasClinitInOrder = hasClinit;
    const initList = hasClinit ? this.initOrderAddresses(info) : EMPTY_ARRAY;
    const reuseItable = !isInterface && superInfo && interfaces.length === 0 && (info.vtableBuilt ? info.vtable === superInfo.vtable : true);
    this.writeClass(info, { flags: (isInterface ? CLASS_INTERFACE : 0) | CLASS_DEX, initState: 0, accessFlags: cls.flags, statics, staticRefMap: staticRefs, initList,
      clinit: clinit?.address ?? 0,
      itable: reuseItable ? null : (info.allInterfaces.length === 0 ? EMPTY_ARRAY : (isInterface || !info.vtableBuilt) ? info.allInterfaces.map(it => [it, 0]) : info.allInterfaces.map(it => [it, this.writeItableColumn(info, it)])),
      sharedItablePtr: reuseItable ? this.r32(superInfo.address + CLASS.itable) : 0,
      sharedItableLength: reuseItable ? info.allInterfaces.length : 0 });
    if (info.vtableBuilt) {
      if (this.onDexClass !== null) this.onDexClass(info);
    } else if (!isInterface && superInfo !== null && (superInfo.paintRecord || superInfo.canvasRecord || superInfo.threadLocalRecord)) {
      this.ensureVtable(info);
    }
    if (this.onRoutedDexClass !== null) this.onRoutedDexClass(info);
    return info;
  }
  /** Materializes virtual methods, vtable, and itable columns for a DEX class lazily on first instantiation or virtual/super/interface dispatch. */
  ensureVtable(info) {
    if (info === null || info === undefined || info.vtableBuilt) return;
    info.vtableBuilt = true;
    const cls = info.cls;
    if (cls === null || cls._rawVirtual === undefined) return;
    const superInfo = info.superInfo, isInterface = info.isInterface;
    if (superInfo !== null && !superInfo.vtableBuilt) this.ensureVtable(superInfo);
    const allI = info.allInterfaces;
    for (let i = 0; i < allI.length; i++) if (!allI[i].vtableBuilt) this.ensureVtable(allI[i]);
    const rawV = cls._rawVirtual, nv = rawV !== null ? ((rawV.length / 3) | 0) : 0;
    let virtList = EMPTY_ARRAY;
    if (nv > 0) {
      if (this.methodList.length + nv > this.maxMethods) throw new Error('vmcore linker: method table full');
      const stride = align(METHOD.SIZE, 8);
      let at = this.alloc(stride * nv);
      const u32 = this.u32, mtBase = this.methodTable >>> 2;
      const dex = cls.dex, view = dex.reader.view, mo = dex.methodIdsOffset, type = info.type;
      const strArr = dex.strings, natives = this.natives;
      const nsArr = dex.methodNameSigs ?? (dex.methodNameSigs = new Array(dex.methods.length).fill(null));
      const protoSigs = dex.protoSigs ?? (dex.protoSigs = new Array(dex.protos.length).fill(null));
      const methodList = this.methodList;
      let infoMethods = null;
      if (isInterface) { if (info.methods === EMPTY_MAP) info.methods = new Map(); infoMethods = info.methods; }
      virtList = new Array(nv);
      for (let r = 0, vi = 0; r < rawV.length; r += 3, vi++) {
        const midx = rawV[r], aflags = rawV[r + 1], codeOff = rawV[r + 2];
        const mp = mo + midx * 8;
        const strIdx = view.getUint32(mp + 4, true);
        const name = strArr[strIdx] ?? dex.decodeString(strIdx);
        let nameSig = nsArr[midx], protoIdx = -1;
        if (nameSig === null) {
          protoIdx = view.getUint16(mp + 2, true);
          nameSig = nsArr[midx] = name + (protoSigs[protoIdx] ?? dex.protoSignature(protoIdx));
        }
        const isStatic = (aflags & ACC_STATIC) !== 0;
        const kind = codeOff !== 0 ? METHOD_UNLINKED : (aflags & ACC_NATIVE) ? (natives.get(`${type}->${nameSig}`) ?? METHOD_UNBOUND) : (aflags & ACC_ABSTRACT) ? METHOD_ABSTRACT : METHOD_UNBOUND;
        const mflags = (isStatic ? M_STATIC : 0) | (aflags & ACC_NATIVE ? M_NATIVE : 0) | (aflags & ACC_ABSTRACT ? M_ABSTRACT : 0) | (isInterface ? M_INTERFACE : 0);
        const regs = codeOff !== 0 ? view.getUint16(codeOff, true) : 0;
        const ins = codeOff !== 0 ? view.getUint16(codeOff + 2, true) : dex.protoWords(protoIdx >= 0 ? protoIdx : view.getUint16(mp + 2, true)) + (isStatic ? 0 : 1);
        const id = methodList.length;
        const mi = new MethodInfo(id, at, info, name, nameSig, null, aflags, kind, mflags, regs, ins, undefined, dex, midx, codeOff);
        methodList.push(mi);
        if (infoMethods !== null) infoMethods.set(nameSig, mi);
        else if ((aflags & (ACC_STATIC | ACC_PRIVATE)) !== 0) setInfoMethod(info, nameSig, mi);
        const base = at >>> 2;
        u32[mtBase + id] = at >>> 0;
        u32[base + (METHOD.registers >> 2)] = regs >>> 0;
        u32[base + (METHOD.ins >> 2)] = ins >>> 0;
        u32[base + (METHOD.kind >> 2)] = kind >>> 0;
        u32[base + (METHOD.owner >> 2)] = info.address >>> 0;
        u32[base + (METHOD.flags >> 2)] = mflags >>> 0;
        u32[base + (METHOD.vtableIndex >> 2)] = NO_SLOT >>> 0;
        u32[base + (METHOD.id >> 2)] = id >>> 0;
        u32[base + (METHOD.accessFlags >> 2)] = aflags >>> 0;
        at += stride;
        virtList[vi] = mi;
      }
    }
    const u32 = this.u32;
    if (isInterface) {
      const ifaceMethods = info.interfaceMethods = [];
      let idx = 0;
      for (let i = 0; i < virtList.length; i++) {
        const mi = virtList[i];
        if (!(mi.accessFlags & (ACC_STATIC | ACC_PRIVATE))) {
          ifaceMethods.push(mi); mi.vtableIndex = idx; u32[(mi.address + METHOD.vtableIndex) >>> 2] = idx >>> 0; idx++;
        }
      }
    } else {
      info._virtList = virtList;
      this.buildVtable(info);
      let vtablePtr = 0;
      if (info.vtable.length) {
        if (superInfo && info.vtable === superInfo.vtable) vtablePtr = this.r32(superInfo.address + CLASS.vtable);
        else {
          const vt = info.vtable, n = vt.length;
          vtablePtr = this.alloc(4 * n, 4);
          const u32w = this.u32, vb = vtablePtr >>> 2;
          for (let i = 0; i < n; i++) u32w[vb + i] = vt[i].address >>> 0;
        }
      }
      const base = info.address >>> 2;
      let u32w = this.u32;
      u32w[base + (CLASS.vtable >> 2)] = vtablePtr >>> 0;
      u32w[base + (CLASS.vtableLength >> 2)] = info.vtable.length >>> 0;
      if (allI.length > 0) {
        const reuseItable = superInfo && info.interfaces.length === 0 && info.vtable === superInfo.vtable;
        if (reuseItable) {
          u32w[base + (CLASS.itable >> 2)] = this.r32(superInfo.address + CLASS.itable);
          u32w[base + (CLASS.itableLength >> 2)] = allI.length >>> 0;
        } else {
          const n = allI.length, cols = new Array(n);
          for (let i = 0; i < n; i++) cols[i] = this.writeItableColumn(info, allI[i]);
          const itablePtr = this.alloc(8 * n, 4);
          u32w = this.u32;
          const ib = itablePtr >>> 2;
          for (let i = 0; i < n; i++) {
            u32w[ib + 2 * i] = allI[i].address >>> 0;
            u32w[ib + 2 * i + 1] = cols[i] >>> 0;
          }
          u32w[base + (CLASS.itable >> 2)] = itablePtr >>> 0;
          u32w[base + (CLASS.itableLength >> 2)] = n >>> 0;
        }
      }
      if (this.onDexClass !== null) this.onDexClass(info);
    }
    if (this.onRoutedDexClass !== null) this.onRoutedDexClass(info);
  }
  /**
   * The instance fields of DEX class `info` (its superInfo and isInterface set): the superclass's layout, then this class's fields by decreasing width, each aligned to its width.
   * Sets info.fields, info.instanceSize and info.refs; reads the DEX model and the superclass, writes nothing in memory (the rebuild of vmcore/js/linker-index.js uses it too).
   */
  layInstanceFields(info, cls) {
    const superInfo = info.superInfo, isInterface = info.isInterface;
    if (cls._rawFields !== undefined) {
      const raw = cls._rawFields;
      if (raw === null) {
        info.instanceSize = superInfo && !isInterface ? superInfo.instanceSize : OBJECT_HEADER;
        info.refs = superInfo && !isInterface ? superInfo.refs : EMPTY_ARRAY;
        return;
      }
      const n = raw.length >>> 1;
      let size = superInfo && !isInterface ? superInfo.instanceSize : OBJECT_HEADER;
      const superRefs = superInfo && !isInterface ? superInfo.refs : null;
      let refs = superRefs && superRefs.length ? superRefs.slice() : EMPTY_ARRAY;
      const dex = cls.dex, view = dex.reader.view, fo = dex.fieldIdsOffset;
      if (info instanceof ClassInfo) {
        const offsets = new Int32Array(n);
        if (n === 1) {
          const ch = dex.typeFirstByte(view.getUint16(fo + raw[0] * 8 + 2, true));
          const w = (ch === 74 || ch === 68) ? 8 : (ch === 66 || ch === 90) ? 1 : (ch === 83 || ch === 67) ? 2 : 4;
          size = (size + w - 1) & -w;
          offsets[0] = size;
          if (ch === 76 || ch === 91) { if (refs === EMPTY_ARRAY) refs = []; refs.push(size); }
          info.instanceSize = size + w; info.refs = refs; info._fieldOffsets = offsets; info._fields = null;
          return;
        }
        if (n > FIELD_TYPES_SCRATCH.length) FIELD_TYPES_SCRATCH = new Uint8Array(n);
        const types = FIELD_TYPES_SCRATCH;
        let mask = 0;
        for (let i = 0, r = 0; i < n; i++, r += 2) {
          const ch = dex.typeFirstByte(view.getUint16(fo + raw[r] * 8 + 2, true));
          types[i] = ch;
          mask |= (ch === 74 || ch === 68) ? 8 : (ch === 66 || ch === 90) ? 1 : (ch === 83 || ch === 67) ? 2 : 4;
        }
        if (mask & 8) {
          for (let i = 0; i < n; i++) {
            const ch = types[i];
            if (ch === 74 || ch === 68) { size = (size + 7) & -8; offsets[i] = size; size += 8; }
          }
        }
        if (mask & 4) {
          for (let i = 0; i < n; i++) {
            const ch = types[i];
            if (ch !== 74 && ch !== 68 && ch !== 66 && ch !== 90 && ch !== 83 && ch !== 67) {
              size = (size + 3) & -4; offsets[i] = size;
              if (ch === 76 || ch === 91) { if (refs === EMPTY_ARRAY) refs = []; refs.push(size); }
              size += 4;
            }
          }
        }
        if (mask & 2) {
          for (let i = 0; i < n; i++) {
            const ch = types[i];
            if (ch === 83 || ch === 67) { size = (size + 1) & -2; offsets[i] = size; size += 2; }
          }
        }
        if (mask & 1) {
          for (let i = 0; i < n; i++) {
            const ch = types[i];
            if (ch === 66 || ch === 90) { offsets[i] = size; size += 1; }
          }
        }
        info.instanceSize = size; info.refs = refs; info._fieldOffsets = offsets; info._fields = null;
        return;
      }
      const ntArr = dex.fieldNameTypes ?? (dex.fieldNameTypes = new Array(dex.fields.length).fill(null)), fields = info.fields = new Map();
      if (n === 1) {
        const fidx = raw[0], fp = fo + fidx * 8;
        const ftype = dex.type(view.getUint16(fp + 2, true)), fname = dex.string(view.getUint32(fp + 4, true));
        const nt = ntArr[fidx] ?? (ntArr[fidx] = `${fname}:${ftype}`), w = width(ftype);
        size = align(size, w);
        fields.set(nt, new InstanceFieldLayout(info, size, ftype, fname));
        if (isReference(ftype)) { if (refs === EMPTY_ARRAY) refs = []; refs.push(size); }
        info.instanceSize = size + w; info.refs = refs;
        return;
      }
      let b8 = null, b4 = null, b2 = null, b1 = null;
      for (let i = 0, r = 0; i < n; i++, r += 2) {
        const fidx = raw[r], ftype = dex.type(view.getUint16(fo + fidx * 8 + 2, true)), w = width(ftype);
        if (w === 8) (b8 ??= []).push(fidx);
        else if (w === 4) (b4 ??= []).push(fidx);
        else if (w === 2) (b2 ??= []).push(fidx);
        else (b1 ??= []).push(fidx);
      }
      const placeRaw = (bucket, w) => {
        if (!bucket) return;
        for (let i = 0; i < bucket.length; i++) {
          const fidx = bucket[i], fp = fo + fidx * 8;
          const ftype = dex.type(view.getUint16(fp + 2, true)), fname = dex.string(view.getUint32(fp + 4, true));
          const nt = ntArr[fidx] ?? (ntArr[fidx] = `${fname}:${ftype}`);
          size = align(size, w);
          fields.set(nt, new InstanceFieldLayout(info, size, ftype, fname));
          if (isReference(ftype)) { if (refs === EMPTY_ARRAY) refs = []; refs.push(size); }
          size += w;
        }
      };
      placeRaw(b8, 8); placeRaw(b4, 4); placeRaw(b2, 2); placeRaw(b1, 1);
      info.instanceSize = size; info.refs = refs;
      return;
    }
    const fieldEntries = cls.fields, n = fieldEntries.length;
    if (n === 0) {
      info.instanceSize = superInfo && !isInterface ? superInfo.instanceSize : OBJECT_HEADER;
      info.refs = superInfo && !isInterface ? superInfo.refs : EMPTY_ARRAY;
      return;
    }
    let size = superInfo && !isInterface ? superInfo.instanceSize : OBJECT_HEADER;
    const superRefs = superInfo && !isInterface ? superInfo.refs : null;
    let refs = superRefs && superRefs.length ? superRefs.slice() : EMPTY_ARRAY;
    const dex = cls.dex, fields = info.fields = new Map();
    if (n === 1) {
      const field = dex.field(fieldEntries[0].index), w = width(field.type);
      size = align(size, w);
      fields.set(nameTypeOf(field), { owner: info, static: false, offset: size, type: field.type, key: field.key });
      if (isReference(field.type)) { if (refs === EMPTY_ARRAY) refs = []; refs.push(size); }
      info.instanceSize = size + w; info.refs = refs;
      return;
    }
    let b8 = null, b4 = null, b2 = null, b1 = null;
    for (let i = 0; i < n; i++) {
      const field = dex.field(fieldEntries[i].index), w = width(field.type);
      if (w === 8) (b8 ??= []).push(field);
      else if (w === 4) (b4 ??= []).push(field);
      else if (w === 2) (b2 ??= []).push(field);
      else (b1 ??= []).push(field);
    }
    const place = (bucket, w) => {
      if (!bucket) return;
      for (let i = 0; i < bucket.length; i++) {
        const field = bucket[i];
        size = align(size, w);
        fields.set(nameTypeOf(field), { owner: info, static: false, offset: size, type: field.type, key: field.key });
        if (isReference(field.type)) { if (refs === EMPTY_ARRAY) refs = []; refs.push(size); }
        size += w;
      }
    };
    place(b8, 8); place(b4, 4); place(b2, 2); place(b1, 1);
    info.instanceSize = size; info.refs = refs;
  }
  /** The static fields of DEX class `cls` with their offsets in its static storage (4 bytes, 8 for long/double, 8-aligned) and the storage's size. Pure. */
  staticLayout(cls) {
    if (cls._rawStaticFields !== undefined) {
      const raw = cls._rawStaticFields;
      if (raw === null) return { staticFields: EMPTY_ARRAY, offsets: EMPTY_ARRAY, staticBytes: 0 };
      const n = raw.length >>> 1, dex = cls.dex, view = dex.reader.view, fo = dex.fieldIdsOffset, ntArr = dex.fieldNameTypes ?? (dex.fieldNameTypes = new Array(dex.fields.length).fill(null)), ownerType = cls.name;
      let staticBytes = 0;
      const staticFields = new Array(n), offsets = new Array(n);
      for (let i = 0, r = 0; i < n; i++, r += 2) {
        const fidx = raw[r], fp = fo + fidx * 8;
        const ftype = dex.type(view.getUint16(fp + 2, true)), fname = dex.string(view.getUint32(fp + 4, true));
        const nt = ntArr[fidx] ?? (ntArr[fidx] = `${fname}:${ftype}`);
        const w = width(ftype) === 8 ? 8 : 4;
        staticBytes = align(staticBytes, w);
        offsets[i] = staticBytes;
        staticBytes += w;
        staticFields[i] = new StaticFieldInfo(ownerType, ftype, fname, nt);
      }
      return { staticFields, offsets, staticBytes };
    }
    if (cls.staticFields.length === 0) return { staticFields: [], offsets: [], staticBytes: 0 };
    let staticBytes = 0; const staticFields = cls.staticFields.map(entry => cls.dex.field(entry.index)), offsets = [];
    for (const field of staticFields) { const w = width(field.type) === 8 ? 8 : 4; staticBytes = align(staticBytes, w); offsets.push(staticBytes); staticBytes += w; }
    return { staticFields, offsets, staticBytes };
  }
  /** info.statics of the static fields at `statics` (their storage's address). Writes nothing in memory. */
  layStatics(info, staticFields, offsets, statics) {
    if (staticFields.length === 0) return;
    const map = info.statics === EMPTY_MAP ? (info.statics = new Map()) : info.statics;
    for (let i = 0; i < staticFields.length; i++) {
      const field = staticFields[i];
      map.set(nameTypeOf(field), new StaticFieldLayout(info, statics + offsets[i], field.type, field.name));
    }
  }
  /** The kind a DEX method's record starts with: METHOD_UNLINKED with code, else a native id by key, METHOD_ABSTRACT or METHOD_UNBOUND. */
  dexMethodKind(def) {
    const flags = def.flags;
    return def.code ? METHOD_UNLINKED : flags & ACC_NATIVE ? (this.natives.get(def.method.key) ?? METHOD_UNBOUND) : flags & ACC_ABSTRACT ? METHOD_ABSTRACT : METHOD_UNBOUND;
  }
  /**
   * vtable of a class: its superclass's, overridden or extended by its own virtual methods (by name and signature, as the JavaScript VM resolves virtual calls), then a slot for
   * every interface method no class method provides, holding the first default method in findInterfaceDefault's order (or the abstract interface method).
   */
  buildVtable(info) {
    const superInfo = info.superInfo;
    const virtList = info._virtList;
    if (virtList !== undefined) info._virtList = undefined;
    if (superInfo && info.interfaces.length === 0) {
      let hasVirtual = false;
      if (virtList !== undefined) {
        hasVirtual = virtList.length > 0;
      } else if (info.methods.size > 0) {
        for (const mi of info.methods.values()) {
          if (!(mi.accessFlags & (ACC_STATIC | ACC_PRIVATE)) && mi.name !== '<init>' && mi.name !== '<clinit>') { hasVirtual = true; break; }
        }
      }
      if (!hasVirtual) {
        info.vtable = superInfo.vtable;
        info.vmap = superInfo.vmap;
        info.allInterfaces = superInfo.allInterfaces;
        return;
      }
    }
    const vtable = info.vtable = superInfo ? superInfo.vtable.slice() : [], u32 = this.u32;
    let vmap = superInfo ? superInfo.vmap : new Map(), vmapShared = !!superInfo;
    const ensureOwnVmap = () => {
      if (!vmapShared) return;
      if (vmap.depth !== undefined) vmap = vmap.depth >= 3 ? flattenVMap(vmap) : new OverlayVMap(vmap, vmap.depth + 1);
      else vmap = new OverlayVMap(vmap, 1);
      vmapShared = false;
    };
    if (virtList !== undefined) {
      for (let i = 0; i < virtList.length; i++) {
        const mi = virtList[i];
        if (mi.accessFlags & (ACC_STATIC | ACC_PRIVATE)) continue;
        let slot = vmap.get(mi.nameSig);
        if (slot === undefined) { ensureOwnVmap(); slot = vtable.length; vmap.set(mi.nameSig, slot); vtable.push(mi); }
        else vtable[slot] = mi;
        mi.vtableIndex = slot; u32[(mi.address + METHOD.vtableIndex) >>> 2] = slot >>> 0;
      }
    } else if (info.methods.size > 0) {
      for (const mi of info.methods.values()) {
        if (mi.accessFlags & (ACC_STATIC | ACC_PRIVATE) || mi.name === '<init>' || mi.name === '<clinit>') continue;
        let slot = vmap.get(mi.nameSig);
        if (slot === undefined) { ensureOwnVmap(); slot = vtable.length; vmap.set(mi.nameSig, slot); vtable.push(mi); }
        else vtable[slot] = mi;
        mi.vtableIndex = slot; u32[(mi.address + METHOD.vtableIndex) >>> 2] = slot >>> 0;
      }
    }
    if (superInfo && info.interfaces.length === 0) {
      info.allInterfaces = superInfo.allInterfaces;
      info.vmap = vmap;
      return;
    }
    const order = info.allInterfaces = this.interfaceSearchOrder(info);
    if (order.length === 0) { info.vmap = vmap; return; }
    let anyDefault = false;
    for (let i = 0; i < order.length; i++) if (order[i].hasDefaults) { anyDefault = true; break; }
    const superIfaces = !anyDefault && superInfo !== null && superInfo.allInterfaces.length > 0 ? superInfo.allInterfaces : null;
    const superIfaceSet = superIfaces !== null && superIfaces.length > 3 ? new Set(superIfaces) : null;
    for (let i = 0; i < order.length; i++) {
      const it = order[i];
      if (superIfaces !== null) {
        if (superIfaceSet !== null ? superIfaceSet.has(it) : superIfaces.includes(it)) continue;
      }
      const ims = it.interfaceMethods;
      for (let j = 0; j < ims.length; j++) {
        const im = ims[j], nameSig = im.nameSig;
        const slot = vmap.get(nameSig);
        if (slot === undefined) {
          let impl = im;
          if (anyDefault) {
            for (let k = 0; k < order.length; k++) {
              const cand = order[k].methods.get(nameSig);
              if (cand && cand.hasCode && !(cand.accessFlags & (ACC_STATIC | ACC_ABSTRACT))) { impl = cand; break; }
            }
          }
          ensureOwnVmap();
          vmap.set(nameSig, vtable.length);
          vtable.push(impl);
        } else if (anyDefault && vtable[slot].owner.isInterface) {
          for (let k = 0; k < order.length; k++) {
            const cand = order[k].methods.get(nameSig);
            if (cand && cand.hasCode && !(cand.accessFlags & (ACC_STATIC | ACC_ABSTRACT))) { vtable[slot] = cand; break; }
          }
        }
      }
    }
    info.vmap = vmap;
  }
  /** APKRuntime.findInterfaceDefault's search order: the interfaces of the class and of each superclass, then breadth-first through superinterfaces. */
  interfaceSearchOrder(info) {
    const ifaces = info.interfaces, n = ifaces.length, sup = info.superInfo;
    if (n === 0) return sup ? sup.allInterfaces : EMPTY_ARRAY;
    if (n === 1 && (!sup || sup.allInterfaces.length === 0) && ifaces[0].allInterfaces.length === 0) return ifaces;
    const queue = [], seen = new Set(), out = [];
    for (let c = info; c; c = c.superInfo) for (let i = 0; i < c.interfaces.length; i++) queue.push(c.interfaces[i]);
    for (let head = 0; head < queue.length; head++) {
      const it = queue[head]; if (seen.has(it)) continue; seen.add(it); out.push(it);
      for (let i = 0; i < it.interfaces.length; i++) queue.push(it.interfaces[i]);
    }
    return out;
  }
  superinterfaces(info) {
    const ifaces = info.interfaces;
    if (ifaces.length === 0) return EMPTY_ARRAY;
    if (ifaces.length === 1 && ifaces[0].allInterfaces.length === 0) return ifaces;
    const seen = new Set(), queue = ifaces.slice();
    for (let head = 0; head < queue.length; head++) {
      const it = queue[head];
      if (!seen.has(it)) { seen.add(it); for (let i = 0; i < it.interfaces.length; i++) queue.push(it.interfaces[i]); }
    }
    return [...seen];
  }
  /** APKRuntime.initStep's order for `info` with no class initialized yet (the core skips the ones that are): superclasses first, superinterfaces that declare default methods, the class. */
  initOrderAddresses(info) {
    if (!info.cls) return [];
    const cache = this._initAddrs ??= new WeakMap();
    const hit = cache.get(info);
    if (hit !== undefined) return hit;
    if (info.isInterface) { const out = [info.address]; cache.set(info, out); return out; }
    if (info.interfaces.length === 0) {
      const s = info.superInfo;
      if (!s || !s.cls) { const out = [info.address]; cache.set(info, out); return out; }
      const sAddrs = cache.get(s);
      if (sAddrs !== undefined) { const out = sAddrs.slice(); out.push(info.address); cache.set(info, out); return out; }
    }
    const order = this.initOrder(info), out = new Array(order.length);
    for (let i = 0; i < order.length; i++) out[i] = order[i].address;
    cache.set(info, out);
    return out;
  }
  initOrder(info) {
    const order = [], visiting = new Set();
    const visit = c => {
      if (!c.cls || visiting.has(c)) return; visiting.add(c);
      if (!c.isInterface) {
        if (c.superInfo) visit(c.superInfo);
        const seen = new Set();
        const defaults = it => { if (seen.has(it)) return; seen.add(it); if (!it.cls) return; for (const parent of it.interfaces) defaults(parent); if (it.hasDefaults) visit(it); };
        for (const it of c.interfaces) defaults(it);
      }
      order.push(c);
    };
    visit(info); return order;
  }
  writeClass(info, { flags = 0, initState = 0, accessFlags = 0, statics = 0, staticRefMap = [], initList = [], clinit = 0, component = 0, itable = [], sharedItablePtr = 0, sharedItableLength = 0 }) {
    const at = info.address, superAddress = info.superInfo?.address ?? 0;
    const refMap = info.refs.length ? (info.superInfo && info.superInfo.refs === info.refs ? this.r32(info.superInfo.address + CLASS.refMap) : this.countedList(info.refs)) : 0;
    const displayPtr = this.words(info.display);
    let vtablePtr = 0;
    if (info.vtable.length) {
      if (info.superInfo && info.vtable === info.superInfo.vtable) vtablePtr = this.r32(info.superInfo.address + CLASS.vtable);
      else {
        const vt = info.vtable, n = vt.length;
        vtablePtr = this.alloc(4 * n, 4);
        const u32w = this.u32, vb = vtablePtr >>> 2;
        for (let i = 0; i < n; i++) u32w[vb + i] = vt[i].address >>> 0;
      }
    }
    let itablePtr = sharedItablePtr, itableLength = sharedItableLength;
    if (itable !== null && itable.length) {
      const n = itable.length;
      itableLength = n;
      itablePtr = this.alloc(8 * n, 4);
      const u32w = this.u32, ib = itablePtr >>> 2;
      for (let i = 0; i < n; i++) {
        u32w[ib + 2 * i] = itable[i][0].address >>> 0;
        u32w[ib + 2 * i + 1] = itable[i][1] >>> 0;
      }
    }
    const staticRefMapPtr = this.countedList(staticRefMap);
    const initListPtr = this.countedList(initList);
    const u32 = this.u32, base = at >>> 2;
    u32[base + (CLASS.super >> 2)] = superAddress >>> 0;
    u32[base + (CLASS.instanceSize >> 2)] = info.instanceSize >>> 0;
    u32[base + (CLASS.refMap >> 2)] = refMap >>> 0;
    u32[base + (CLASS.flags >> 2)] = flags >>> 0;
    u32[base + (CLASS.depth >> 2)] = (info.display.length - 1) >>> 0;
    u32[base + (CLASS.display >> 2)] = displayPtr >>> 0;
    u32[base + (CLASS.vtable >> 2)] = vtablePtr >>> 0;
    u32[base + (CLASS.vtableLength >> 2)] = info.vtable.length >>> 0;
    u32[base + (CLASS.itable >> 2)] = itablePtr >>> 0;
    u32[base + (CLASS.itableLength >> 2)] = itableLength >>> 0;
    u32[base + (CLASS.statics >> 2)] = statics >>> 0;
    u32[base + (CLASS.staticRefMap >> 2)] = staticRefMapPtr >>> 0;
    u32[base + (CLASS.initList >> 2)] = initListPtr >>> 0;
    u32[base + (CLASS.clinit >> 2)] = clinit >>> 0;
    u32[base + (CLASS.component >> 2)] = component >>> 0;
    u32[base + (CLASS.accessFlags >> 2)] = accessFlags >>> 0;
    u32[base + (CLASS.id >> 2)] = info.id >>> 0;
    u32[base + (CLASS.initState >> 2)] = initState >>> 0;
  }
  /**
   * A DEX encoded static value into its slot (the encoded-value rules; APKRuntime.materialize): numbers by the field's type, a string its interned record, a type (a class constant) the
   * Class object of that class, null the default. What needs Java code or a host object -- an enum constant (the enum class would have to initialize), an annotation, an array (not a
   * valid static value), a method, a field, a method handle or type -- is an explicit error, not a guess.
   */
  writeStaticValue(at, field, value) { this.writeValue(at, field.type, value, field.key); }
  writeStaticValueRaw(at, ch, value, cls, fidx) {
    if (value !== null && typeof value === 'object') {
      if (value.encoded === 'class') { this.w32(at, this.classObjectOf(this.classOf(value.value))); return; }
      const f = cls.dex.field(fidx);
      throw new Error(`static initial value of ${f.key} (${value.encoded ?? 'object'}) is not supported by the core yet`);
    }
    if (typeof value === 'string') { this.w32(at, this.intern(value)); return; }
    if (value === null) return;
    if (typeof value === 'bigint') { this.w64(at, value); return; }
    this.w32(at, ch === 90 ? value & 1 : ch === 66 ? (value << 24) >> 24 : ch === 83 ? (value << 16) >> 16 : ch === 67 ? value & 0xffff : value);
  }
  writeValue(at, type, value, what) {
    if (value !== null && typeof value === 'object') {
      if (value.encoded === 'class') { this.w32(at, this.classObjectOf(this.classOf(value.value))); return; }
      throw new Error(`static initial value of ${what} (${value.encoded ?? 'object'}) is not supported by the core yet`);
    }
    if (typeof value === 'string') { this.w32(at, this.intern(value)); return; }
    if (value === null) return;
    if (typeof value === 'bigint') { this.w64(at, value); return; }
    this.w32(at, type === 'Z' ? value & 1 : type === 'B' ? (value << 24) >> 24 : type === 'S' ? (value << 16) >> 16 : type === 'C' ? value & 0xffff : value);
  }
  /** The Class object of laid-out class `info` (classes.h), made now on the heap if no const-class did yet. Needs bindCore. */
  classObjectOf(info) {
    const known = this.r32(this.classObjectTable + 4 * info.id); if (known) return known;
    if (!this.core) throw new Error(`vmcore linker: a class constant (${info.type}) needs the core bound (bindCore) to allocate its Class object`);
    const record = this.core.vm_class_object(this.thread || this.defaultThread, info.address) >>> 0;
    if (!record) throw new Error(`vmcore linker: no room on the heap for the Class object of ${info.type}`);
    return record;
  }
  // (no arrays: a DEX static_values holds none -- ART's verifier refuses them -- so an encoded array is an explicit error below)

  // ---- methods
  newMethod(owner, name, signature, fields) {
    if (this.methodList.length >= this.maxMethods) throw new Error('vmcore linker: method table full');
    const mi = { id: this.methodList.length, address: this.alloc(METHOD.SIZE), owner, name, nameSig: name + signature, key: `${owner.type}->${name}${signature}`, def: null, accessFlags: 0, vtableIndex: NO_SLOT, pool: null, poolAddress: 0, ...fields };
    this.methodList.push(mi);
    const u32 = this.u32, at = mi.address, base = at >>> 2;
    u32[(this.methodTable >>> 2) + mi.id] = at >>> 0;
    u32[base + (METHOD.registers >> 2)] = mi.registers >>> 0;
    u32[base + (METHOD.ins >> 2)] = mi.ins >>> 0;
    u32[base + (METHOD.kind >> 2)] = mi.kind >>> 0;
    u32[base + (METHOD.owner >> 2)] = owner.address >>> 0;
    u32[base + (METHOD.flags >> 2)] = mi.flags >>> 0;
    u32[base + (METHOD.vtableIndex >> 2)] = mi.vtableIndex >>> 0;
    u32[base + (METHOD.id >> 2)] = mi.id >>> 0;
    u32[base + (METHOD.accessFlags >> 2)] = mi.accessFlags >>> 0;
    return mi;
  }
  dexMethod(owner, nameSig, def) {
    const method = def.method, flags = def.flags, isStatic = (flags & ACC_STATIC) !== 0, code = def.code;
    const kind = this.dexMethodKind(def);
    const mflags = (isStatic ? M_STATIC : 0) | (method.name === '<init>' ? M_CONSTRUCTOR : 0) | (method.name === '<clinit>' ? M_CLINIT : 0) | (flags & ACC_NATIVE ? M_NATIVE : 0)
      | (flags & ACC_ABSTRACT ? M_ABSTRACT : 0) | (owner.isInterface ? M_INTERFACE : 0);
    const regs = code?.registers ?? 0, ins = code?.incoming ?? wordCount(method.parameters) + (isStatic ? 0 : 1);
    if (this.methodList.length >= this.maxMethods) throw new Error('vmcore linker: method table full');
    const id = this.methodList.length, at = this.alloc(METHOD.SIZE);
    const mi = new MethodInfo(id, at, owner, method.name, nameSig, def, flags, kind, mflags, regs, ins, undefined, method.dex ?? null, method.index ?? -1, code ? code.offset - 16 : 0);
    this.methodList.push(mi);
    const u32 = this.u32, base = at >>> 2;
    u32[(this.methodTable >>> 2) + id] = at >>> 0;
    u32[base + (METHOD.registers >> 2)] = regs >>> 0;
    u32[base + (METHOD.ins >> 2)] = ins >>> 0;
    u32[base + (METHOD.kind >> 2)] = kind >>> 0;
    u32[base + (METHOD.owner >> 2)] = owner.address >>> 0;
    u32[base + (METHOD.flags >> 2)] = mflags >>> 0;
    u32[base + (METHOD.vtableIndex >> 2)] = NO_SLOT >>> 0;
    u32[base + (METHOD.id >> 2)] = id >>> 0;
    u32[base + (METHOD.accessFlags >> 2)] = flags >>> 0;
    return mi;
  }
  dexMethodRaw(owner, dex, midx, aflags, codeOff, name, nameSig) {
    const isStatic = (aflags & ACC_STATIC) !== 0;
    const kind = codeOff !== 0 ? METHOD_UNLINKED : (aflags & ACC_NATIVE) ? (this.natives.get(`${owner.type}->${nameSig}`) ?? METHOD_UNBOUND) : (aflags & ACC_ABSTRACT) ? METHOD_ABSTRACT : METHOD_UNBOUND;
    const mflags = (isStatic ? M_STATIC : 0) | (name === '<init>' ? M_CONSTRUCTOR : 0) | (name === '<clinit>' ? M_CLINIT : 0) | (aflags & ACC_NATIVE ? M_NATIVE : 0)
      | (aflags & ACC_ABSTRACT ? M_ABSTRACT : 0) | (owner.isInterface ? M_INTERFACE : 0);
    const view = dex.reader.view;
    const regs = codeOff !== 0 ? view.getUint16(codeOff, true) : 0;
    const ins = codeOff !== 0 ? view.getUint16(codeOff + 2, true) : dex.protoWords(view.getUint16(dex.methodIdsOffset + midx * 8 + 2, true)) + (isStatic ? 0 : 1);
    if (this.methodList.length >= this.maxMethods) throw new Error('vmcore linker: method table full');
    const id = this.methodList.length, at = this.alloc(METHOD.SIZE);
    const mi = new MethodInfo(id, at, owner, name, nameSig, null, aflags, kind, mflags, regs, ins, undefined, dex, midx, codeOff);
    this.methodList.push(mi);
    const u32 = this.u32, base = at >>> 2;
    u32[(this.methodTable >>> 2) + id] = at >>> 0;
    u32[base + (METHOD.registers >> 2)] = regs >>> 0;
    u32[base + (METHOD.ins >> 2)] = ins >>> 0;
    u32[base + (METHOD.kind >> 2)] = kind >>> 0;
    u32[base + (METHOD.owner >> 2)] = owner.address >>> 0;
    u32[base + (METHOD.flags >> 2)] = mflags >>> 0;
    u32[base + (METHOD.vtableIndex >> 2)] = NO_SLOT >>> 0;
    u32[base + (METHOD.id >> 2)] = id >>> 0;
    u32[base + (METHOD.accessFlags >> 2)] = aflags >>> 0;
    return mi;
  }
  /** Looks up a method declared directly by `info`, materializing a lazy direct method (<init>, static, private) on demand. */
  getDeclaredMethod(info, nameSig, name = null, reference = null, directOnly = false) {
    let mi = info.methods.get(nameSig);
    if (mi !== undefined) return mi;
    const cls = info.cls;
    if (cls === null) return undefined;
    if (!directOnly && !info.isInterface && info.vtableBuilt) {
      const slot = info.vmap.get(nameSig);
      if (slot !== undefined) { const v = info.vtable[slot]; if (v.owner === info && !v.hostDispatch) return v; }
    }
    if (cls._rawDirect !== undefined && cls._allMethods === null) {
      const k = cls.findDirectRow(nameSig, name, reference?.dex ?? null, reference?.index ?? -1, reference !== null && reference.owner === cls.name);
      if (k >= 0) {
        const raw = cls._rawDirect, midx = raw[k];
        const mName = name ?? nameSig.slice(0, nameSig.indexOf('('));
        mi = this.dexMethodRaw(info, cls.dex, midx, raw[k + 1], raw[k + 2], mName, nameSig);
        setInfoMethod(info, nameSig, mi);
        if (this.onMethodCreated !== null) this.onMethodCreated(mi);
        return mi;
      }
      if (!directOnly && !info.vtableBuilt) { this.ensureVtable(info); return declaredMethodOf(info, nameSig); }
      return undefined;
    }
    if (!directOnly && !info.vtableBuilt) {
      this.ensureVtable(info);
      mi = declaredMethodOf(info, nameSig);
      if (mi !== undefined) return mi;
    }
    const def = cls._allMethods !== null ? cls._allMethods.get(nameSig) : cls.findDirectMethod(nameSig, name, reference);
    if (def === undefined) return undefined;
    mi = this.dexMethod(info, nameSig, def);
    setInfoMethod(info, nameSig, mi);
    if (this.onMethodCreated !== null) this.onMethodCreated(mi);
    return mi;
  }
  getDeclaredMethodRaw(info, nameSig, name, refDex, refMidx, refOwnerMatch, directOnly = false) {
    let mi = info.methods.get(nameSig);
    if (mi !== undefined) return mi;
    const cls = info.cls;
    if (cls === null) return undefined;
    if (!directOnly && !info.isInterface && info.vtableBuilt) {
      const slot = info.vmap.get(nameSig);
      if (slot !== undefined) { const v = info.vtable[slot]; if (v.owner === info && !v.hostDispatch) return v; }
    }
    if (cls._rawDirect !== undefined && cls._allMethods === null) {
      const k = cls.findDirectRow(nameSig, name, refDex, refMidx, refOwnerMatch);
      if (k >= 0) {
        const raw = cls._rawDirect;
        mi = this.dexMethodRaw(info, cls.dex, raw[k], raw[k + 1], raw[k + 2], name, nameSig);
        setInfoMethod(info, nameSig, mi);
        if (this.onMethodCreated !== null) this.onMethodCreated(mi);
        return mi;
      }
      if (!directOnly && !info.vtableBuilt) { this.ensureVtable(info); return declaredMethodOf(info, nameSig); }
      return undefined;
    }
    if (!directOnly && !info.vtableBuilt) {
      this.ensureVtable(info);
      mi = declaredMethodOf(info, nameSig);
      if (mi !== undefined) return mi;
    }
    const def = cls._allMethods !== null ? cls._allMethods.get(nameSig) : cls.findDirectMethod(nameSig, name, null);
    if (def === undefined) return undefined;
    mi = this.dexMethod(info, nameSig, def);
    setInfoMethod(info, nameSig, mi);
    if (this.onMethodCreated !== null) this.onMethodCreated(mi);
    return mi;
  }
  /** A method of a class without DEX code: a native id from `natives`, or METHOD_UNBOUND (calling it stops the run naming it). */
  hostMethod(owner, reference, isStatic, referencedKey = null) {
    const nameSig = reference.name + reference.signature, known = owner.methods.get(nameSig); if (known) return known;
    const key = `${owner.type}->${nameSig}`, kind = this.natives.get(key) ?? (referencedKey && this.natives.get(referencedKey))
      ?? (reference.name === '<init>' && this.isThrowable(owner) ? METHOD_THROWABLE_INIT : METHOD_UNBOUND);
    const mi = this.newMethod(owner, reference.name, reference.signature, { kind, parameters: reference.parameters, flags: (isStatic ? M_STATIC : 0) | (reference.name === '<init>' ? M_CONSTRUCTOR : 0) | M_NATIVE,
      accessFlags: (isStatic ? ACC_STATIC : 0) | ACC_NATIVE | 1, registers: 0, ins: wordCount(reference.parameters) + (isStatic ? 0 : 1) });
    setInfoMethod(owner, nameSig, mi); return mi;
  }
  /**
   * A method of hand-assembled code units (tests: what no Java source makes d8 emit), owned by java.lang.Object, static, already linked: `pool` gives the resolved constants
   * (the `a` word of each entry; a zero entry stops the run with UNRESOLVED, as nothing names what it means). Returns its id.
   */
  rawMethod(units, { registers, ins = 0, pool = [] }) {
    const owner = this.classOf(OBJECT), codeAt = this.alloc(2 * Math.max(1, units.length)), poolAt = this.alloc(16 * Math.max(1, pool.length));
    new Uint16Array(this.memory.buffer, codeAt, units.length).set(units);
    pool.forEach((entry, i) => { const [a, b = 0] = Array.isArray(entry) ? entry : [entry]; this.w32(poolAt + 16 * i + 4, b); this.w32(poolAt + 16 * i, a); });   // an entry: the a word, or [a, b]
    const mi = this.newMethod(owner, `raw${this.methodList.length}`, '()V', { kind: 0, flags: M_STATIC, accessFlags: ACC_STATIC, registers, ins });
    mi.original = Uint16Array.from(units); mi.pool = []; mi.poolAddress = poolAt;
    this.w32(mi.address + METHOD.code, codeAt); this.w32(mi.address + METHOD.pool, poolAt);
    return mi.id;
  }
  /** The method id (run()'s methodIndex) of static method `name` + `signature` of `owner`. */
  methodId(owner, name, signature) {
    const info = this.classOf(owner), mi = this.getDeclaredMethod(info, name + signature, name);
    if (!mi) throw new Error(`vmcore linker: no method ${owner}->${name}${signature}`);
    return mi.id;
  }
  /** Copies the method's code units into metaspace and rewrites every pool operand to an index in its resolved-constant table (`mi.original` is computed lazily from DEX bytes). */
  linkCode(mi) {
    if (this.r32(mi.address + METHOD.kind) !== METHOD_UNLINKED) return;
    let dex, reader, bytes, dexView, n, codeOffset, triesCount, regs, ins;
    if (mi.codeOff) {
      dex = mi.dex; reader = dex.reader; bytes = reader.bytes; dexView = reader.view;
      const off = mi.codeOff;
      regs = dexView.getUint16(off, true); ins = dexView.getUint16(off + 2, true);
      triesCount = dexView.getUint16(off + 6, true); n = dexView.getUint32(off + 12, true);
      codeOffset = off + 16;
    } else {
      const def = mi.def, code = def.code;
      dex = def.method.dex; reader = dex.reader; bytes = reader.bytes; dexView = reader.view;
      regs = code.registers; ins = code.incoming; triesCount = code.tries; n = code.units; codeOffset = code.offset;
    }
    const codeAt = this.alloc(2 * n), base16 = codeAt >>> 1, u16 = this.u16;
    const at = bytes.byteOffset + codeOffset;
    let srcU16 = null, srcBase = 0;
    if (LITTLE_ENDIAN && (at & 1) === 0) {
      let cachedU16 = dex._u16;
      if (cachedU16 === undefined) cachedU16 = dex._u16 = (bytes.byteOffset & 1) === 0 ? new Uint16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >>> 1) : null;
      if (cachedU16 !== null) {
        srcU16 = cachedU16;
        srcBase = codeOffset >>> 1;
        if (n <= 64) { for (let i = 0; i < n; i++) u16[base16 + i] = srcU16[srcBase + i]; }
        else u16.set(srcU16.subarray(srcBase, srcBase + n), base16);
      } else {
        u16.set(new Uint16Array(bytes.buffer, at, n), base16);
      }
    } else {
      for (let i = 0; i < n; i++) u16[base16 + i] = bytes[codeOffset + 2 * i] | (bytes[codeOffset + 2 * i + 1] << 8);
    }
    const methodIdsOff = dex.methodIdsOffset, methodCount = dex.methods.length;
    const pool = [], htKey = this._htKey, htVal = this._htVal, htGen = this._htGen;
    let gen = (this._htCurGen = (this._htCurGen + 1) | 0);
    if (gen === 0) { htGen.fill(0); gen = this._htCurGen = 1; }
    let entries = null, strType = -2;
    const addSlow = (kind, index, proto) => {
      const key = (proto + 1) * 0x100000 + index * 16 + kind;
      if (entries === null) {
        if (proto < 0 && index < 0x8000000 && pool.length < 128) {
          let h = Math.imul(key, 0x9e3779b1) >>> 24;
          for (;;) {
            if (htGen[h] !== gen) { const s = pool.length; htGen[h] = gen; htKey[h] = key; htVal[h] = s; pool.push(key); return s; }
            if (htKey[h] === key) return htVal[h];
            h = (h + 1) & 255;
          }
        }
        entries = this._rewriteEntries ??= new Map();
        entries.clear();
        for (let i = 0, plen = pool.length; i < plen; i++) entries.set(pool[i], i);
      }
      let slot = entries.get(key);
      if (slot === undefined) { slot = pool.length; if (slot > 0xffff) throw new Error(`${mi.key}: more than 65536 constants`); pool.push(proto < 0 ? index * 16 + kind : { kind, index, proto }); entries.set(key, slot); }
      return slot;
    };
    const readArr = srcU16 !== null ? srcU16 : u16;
    const readStart = srcU16 !== null ? srcBase : base16, delta = base16 - readStart;
    for (let r = readStart, endR = readStart + n; r < endR;) {
      const unit = readArr[r], op = unit & 255;
      if (op === 0 && unit !== 0) { r += payloadUnits(readArr, r); continue; }
      const kind = OPERAND_KIND[op];
      if (kind !== 0) {
        const wpc = r + delta;
        let cKind = kind, cIdx = readArr[r + 1], cProto = -1;
        if (op === 0x1b) { cKind = K_STRING; cIdx = (cIdx | (readArr[r + 2] << 16)) >>> 0; u16[wpc + 2] = 0; }
        else if (op === 0x70 || op === 0x76) {
          if (strType === -2) strType = dex._stringTypeIdx ??= dex.typeIndex(STRING);
          if (strType >= 0 && (cIdx < methodCount ? dexView.getUint16(methodIdsOff + cIdx * 8, true) === strType : dex.methodOwner(cIdx) === STRING) && this.stringConstructor(dex.method(cIdx))) {
            u16[wpc] = (unit & 0xff00) | (INVOKE_STRING_INIT + (op === 0x76 ? 1 : 0)); cKind = K_DIRECT;
          }
        } else if (kind === K_POLY) { cProto = readArr[r + 3]; }
        if (entries === null && cProto < 0 && cIdx < 0x8000000 && pool.length < 128) {
          const key = (cIdx << 4) | cKind;
          let h = Math.imul(key, 0x9e3779b1) >>> 24;
          for (;;) {
            if (htGen[h] !== gen) { const s = pool.length; htGen[h] = gen; htKey[h] = key; htVal[h] = s; pool.push(key); u16[wpc + 1] = s; break; }
            if (htKey[h] === key) { u16[wpc + 1] = htVal[h]; break; }
            h = (h + 1) & 255;
          }
        } else {
          u16[wpc + 1] = addSlow(cKind, cIdx, cProto);
        }
      }
      r += UNITS[op];
    }
    const tries = triesCount ? this.linkTries(mi, (k, idx, pr = -1) => addSlow(k, idx, pr)) : 0;
    if (entries !== null) entries.clear();
    const fast = tries === 0 && (mi.flags & M_CLINIT) === 0 && n >= 1 ? detectFastMethod(u16, base16, n, regs, ins) : 0;
    const poolAt = pool.length > 0 ? this.alloc(16 * pool.length) : 0;
    if (this.cDex !== null && pool.length > 0) {
      const dyn = this._dex !== null ? this._dex.dynamicFiles : undefined;
      const dynEpoch = dyn !== undefined ? dyn.length : 0;
      if (this._dynEpoch !== dynEpoch) { this._dynEpoch = dynEpoch; this.clearDexCaches(); }
      const dexId = dex._linkerCacheId ?? dexCacheIdOf(dex);
      const cDex = this.cDex, cEntry = this.cEntry, cA = this.cA, cB = this.cB;
      const dexMix = Math.imul(dexId, 0x9e3779b1);
      const u32p = this.u32, poolBase = poolAt >>> 2;
      for (let i = 0, plen = pool.length; i < plen; i++) {
        const entry = pool[i];
        if (typeof entry !== 'number' || entry > 0x7fffffff) continue;
        const eKind = entry & 15;
        if (eKind === K_SUPER) continue;
        const slot = Math.imul(entry ^ dexMix, 0x85ebca6b) >>> 15;
        if (cDex[slot] === dexId && cEntry[slot] === entry) {
          let cb = cB[slot];
          if (cb !== 0 && (eKind === K_SFIELD || eKind === K_STATIC) && u32p[(cb + CLASS.initState) >>> 2] === INITIALIZED) {
            cb = 0; cB[slot] = 0;
          }
          const off = poolBase + (i << 2);
          u32p[off + 1] = cb;
          u32p[off] = cA[slot];
        }
      }
    }
    if (!(mi instanceof MethodInfo)) defineLazyOriginal(mi);
    mi.pool = pool; mi.poolAddress = poolAt;
    const u32 = this.u32, base = mi.address >>> 2;
    u32[base + (METHOD.code >> 2)] = codeAt >>> 0;
    u32[base + (METHOD.pool >> 2)] = poolAt >>> 0;
    u32[base + (METHOD.tries >> 2)] = tries >>> 0;
    u32[base + (METHOD.fast >> 2)] = fast >>> 0;
    if (this.unsharedMemory) u32[base + (METHOD.kind >> 2)] = 0;
    else Atomics.store(u32, base + (METHOD.kind >> 2), 0);
    if (this.onLinked !== null) this.onLinked(mi);   // the debugger arms its pending breakpoints in the new code (vmcore/js/core-debug.js)
  }
  /**
   * What linkCode makes of a DEX method's code, without writing anything: the rewritten units, the DEX units (`original`), the resolved-constant table's entries (`pool`) and
   * the function that adds one. The constants of the try/catch table follow (linkTries). The rebuild of vmcore/js/linker-index.js computes a linked method's pool with it.
   */
  rewriteCode(mi) {
    let dex, codeOffset, n;
    if (mi.codeOff) {
      dex = mi.dex; n = dex.reader.view.getUint32(mi.codeOff + 12, true); codeOffset = mi.codeOff + 16;
    } else {
      const def = mi.def, code = def.code; dex = def.method.dex; n = code.units; codeOffset = code.offset;
    }
    const bytes = dex.reader.bytes;
    // the code units are little-endian in the file: on a little-endian host an aligned range is copied as it is
    let units; const at = bytes.byteOffset + codeOffset;
    if (LITTLE_ENDIAN && (at & 1) === 0) units = new Uint16Array(bytes.buffer, at, n).slice();
    else { units = new Uint16Array(n); for (let i = 0; i < n; i++) units[i] = bytes[codeOffset + 2 * i] | (bytes[codeOffset + 2 * i + 1] << 8); }
    const original = units.slice(), pool = [], entries = new Map();
    const constant = (kind, index, proto = -1) => {
      const key = (proto + 1) * 0x100000 + index * 16 + kind; let at = entries.get(key);   // kind < 16: one key per (kind, index[, proto]), an integer for every 16-bit index
      if (at === undefined) { at = pool.length; if (at > 0xffff) throw new Error(`${mi.key}: more than 65536 constants`); pool.push(proto < 0 ? index * 16 + kind : { kind, index, proto }); entries.set(key, at); }
      return at;
    };
    for (let pc = 0; pc < n;) {
      const unit = units[pc], op = unit & 255;
      if (op === 0 && unit !== 0) { pc += payloadUnits(units, pc); continue; }
      const kind = OPERAND_KIND[op];
      if (kind !== 0) {
        if (op === 0x1b) { units[pc + 1] = constant(K_STRING, units[pc + 1] | (units[pc + 2] << 16)); units[pc + 2] = 0; }
        // a String constructor: the core's own opcode (classes.h), a C native or the host's (the owner is read first: most direct calls are not String's, and their ids stay undecoded)
        else if ((op === 0x70 || op === 0x76) && dex.methodOwner(units[pc + 1]) === STRING && this.stringConstructor(dex.method(units[pc + 1]))) {
          units[pc] = (unit & 0xff00) | (INVOKE_STRING_INIT + (op === 0x76 ? 1 : 0)); units[pc + 1] = constant(K_DIRECT, units[pc + 1]);
        }
        else if (kind === K_POLY) units[pc + 1] = constant(K_POLY, units[pc + 1], units[pc + 3]);
        else units[pc + 1] = constant(kind, units[pc + 1]);
      }
      pc += UNITS[op];
    }
    return { units, original, pool, constant };
  }
  /** The pool and the DEX units of linked method `mi`, computed again from its DEX code as linkCode made them (the constants of its code, then of its catch types). Writes nothing. */
  codeConstants(mi) {
    const { original, pool, constant } = this.rewriteCode(mi);
    this.linkTries(mi, constant, false);
    return { original, pool };
  }

  /**
   * Is `reference` a constructor of java.lang.String as the core runs it (classes.h, INVOKE_STRING_INIT): every one when String has no DEX class -- the four of natives.js
   * STRING_CONSTRUCTORS in C, the others through the host trampoline (a host attached) or stopping with UNBOUND_NATIVE (none) -- since a String record is made from its text.
   */
  stringConstructor(reference) { return reference.owner === STRING && reference.name === '<init>' && (STRING_CONSTRUCTORS.has(reference.key) || !this.r.classes.has(STRING)); }

  // ---- exceptions (vmcore/exceptions.h)
  /**
   * The method's try/catch table in metaspace (exceptions.h layout), from the DEX code item's tries and encoded catch handlers (the JavaScript VM's decodeTries); every catch type
   * becomes a type constant of the method (`constant`, linkCode's). Handler lists shared by several ranges are written once. 0 when the method has no try.
   */
  linkTries(mi, constant, write = true) {
    let dex, triesCount, unitsCount, codeOffset;
    if (mi.codeOff) {
      dex = mi.dex;
      const view = dex.reader.view;
      triesCount = view.getUint16(mi.codeOff + 6, true);
      if (!triesCount) return 0;
      unitsCount = view.getUint32(mi.codeOff + 12, true);
      codeOffset = mi.codeOff + 16;
    } else {
      const def = mi.def, code = def.code;
      if (!code.tries) return 0;
      dex = def.method.dex; triesCount = code.tries; unitsCount = code.units; codeOffset = code.offset;
    }
    const b = dex.reader, start = codeOffset + unitsCount * 2 + (unitsCount & 1 ? 2 : 0), handlersAt = start + triesCount * 8;
    b.check(start, triesCount * 8);
    const lists = new Map(), ranges = [];
    for (let i = 0; i < triesCount; i++) {
      const entry = start + 8 * i, from = b.u32(entry), count = b.u16(entry + 4), offset = b.u16(entry + 6);
      let list = lists.get(offset);
      if (list === undefined) {
        const cursor = { p: handlersAt + offset }, size = b.sleb(cursor), words = [size];
        if (Math.abs(size) > 10000) throw new Error(`${mi.key}: exception handler limit exceeded`);
        for (let j = 0; j < Math.abs(size); j++) {
          const type = b.uleb(cursor), address = b.uleb(cursor);
          if (dex.typeAt(type) === undefined || address >= unitsCount) throw new Error(`${mi.key}: malformed exception handler`);
          words.push(constant(K_TYPE, type), address);
        }
        if (size <= 0) { const address = b.uleb(cursor); if (address >= unitsCount) throw new Error(`${mi.key}: invalid catch-all address`); words.push(address); }
        list = write ? this.words(words) : 0; lists.set(offset, list);
      }
      ranges.push(from, from + count, list);
    }
    return write ? this.words([triesCount, ...ranges]) : 0;
  }
  /** Whether class `info` (a laid-out class) is java.lang.Throwable or a subclass. */
  isThrowable(info) { for (let c = info; c; c = c.superInfo) if (c.type === 'Ljava/lang/Throwable;') return true; return false; }
  /** env.resolve(t, 0, RESOLVE_WELL_KNOWN + kind): lays out VM.exceptionClasses[kind]. */
  resolveWellKnown(kind) {
    const type = WELL_KNOWN[kind];
    try {
      if (type === undefined) throw new Error(`no well-known class ${kind}`);
      this.w32(this.exceptionTable + 4 * kind, this.classOf(type).address); return 0;
    } catch (error) { this.error = `vmcore exceptions: ${type ?? kind}: ${error.message}`; return UNRESOLVED; }
  }

  // ---- resolution (the env.resolve import)
  resolve(thread, method, what) {
    this.thread = thread;
    if (what >= RESOLVE_WELL_KNOWN && what !== RESOLVE_CODE) return this.resolveWellKnown(what - RESOLVE_WELL_KNOWN);
    const u32 = this.view !== undefined && (!this.unsharedMemory || this.view.length !== 0) ? this.view : this.u32;
    const mi = method && !(method & 3) && method < this.top ? this.methodList[u32[(method + METHOD.id) >>> 2]] : undefined;
    try {
      if (!mi || mi.address !== method) throw new Error(`no method record at ${method}`);
      if (what === RESOLVE_CODE) { this.linkCode(mi); return 0; }
      const entry = mi.pool?.[what]; if (entry === undefined) throw new Error(`no constant ${what}`);
      const isNum = typeof entry === 'number';
      const eKind = isNum ? (entry & 15) : entry.kind;
      const eIndex = isNum ? (entry <= 0x7fffffff ? (entry >>> 4) : Math.trunc(entry / 16)) : entry.index;
      const at = mi.poolAddress + 16 * what, dex = mi.dex ?? mi.def.method.dex;
      const dyn = this._dex !== null ? this._dex.dynamicFiles : undefined;
      const dynEpoch = dyn !== undefined ? dyn.length : 0;
      if (this._dynEpoch !== dynEpoch) { this._dynEpoch = dynEpoch; this.clearDexCaches(); }
      let cacheSlot = -1, dexId = 0;
      if (isNum && eKind !== K_SUPER && entry <= 0x7fffffff && this.cDex !== null) {
        dexId = dex._linkerCacheId ?? dexCacheIdOf(dex);
        cacheSlot = Math.imul(entry ^ Math.imul(dexId, 0x9e3779b1), 0x85ebca6b) >>> 15;
        if (this.cDex[cacheSlot] === dexId && this.cEntry[cacheSlot] === entry) {
          const ca = this.cA[cacheSlot];
          let cb = this.cB[cacheSlot];
          if (cb !== 0 && (eKind === K_SFIELD || eKind === K_STATIC) && u32[(cb + CLASS.initState) >>> 2] === INITIALIZED) { cb = 0; this.cB[cacheSlot] = 0; }
          u32[(at + 4) >>> 2] = cb;
          if (this.unsharedMemory) u32[at >>> 2] = ca;
          else Atomics.store(u32, at >>> 2, ca);
          return 0;
        }
      }
      let a = 0, b = 0;
      switch (eKind) {
        case K_STRING: { const literal = this.literal(dex.string(eIndex)); a = literal.slot; b = literal.address; break; }
        case K_TYPE: a = this.classOfTypeIdx(dex, eIndex).address; break;
        case K_CLASS: { const info = this.classOfTypeIdx(dex, eIndex); a = info.address; b = (this.view ?? this.u32)[(this.vm + VM_RECORD.classClass) >>> 2]; break; }   // const-class: the class and java.lang.Class
        case K_ARRAY: {
          let info = dex._clsCacheEpoch === this._linkerEpoch ? dex._clsCache?.[eIndex] : null;
          if (info !== null && info !== undefined && info.failed === null && info.type.charCodeAt(0) === 91) { a = info.address; break; }
          const type = dex.typeAt(eIndex); if (type[0] !== '[') throw new Error(`new-array of ${type}, not an array type`);
          a = this.classOfTypeIdx(dex, eIndex).address; break;
        }
        case K_NEW: {
          const info = this.requireClassOfTypeIdx(dex, eIndex);
          if (info.isInterface || info.cls?.flags & ACC_ABSTRACT || info.type[0] === '[' || !info.cls && info.type !== OBJECT && info.type !== STRING) {
            if (this.hostFallback && !info.cls && !info.isInterface && info.type[0] !== '[') { this.error = null; return this.hostFallbackResolve ? this.hostFallbackResolve(mi, what, entry, eKind, eIndex, dex, at) : UNRESOLVED; }
            throw new Error(`new-instance of ${info.type} (abstract, an interface, an array or a host class)`);
          }
          if (!info.vtableBuilt) this.ensureVtable(info);
          a = info.address; break;
        }
        case K_IFIELD: {
          let owner = null;
          if (eIndex < dex.fields.length) {
            const ownerTi = dex.reader.view.getUint16(dex.fieldIdsOffset + eIndex * 8, true);
            owner = this.requireClassOfTypeIdx(dex, ownerTi);
            if (owner.dex === dex && !dex.typeRename) {
              const offs = owner._fieldOffsets;
              if (offs !== null && offs !== undefined) {
                const rawI = owner.cls._rawFields, n = offs.length;
                if (n <= 8) {
                  for (let i = 0; i < n; i++) if (rawI[i << 1] === eIndex) { a = offs[i]; break; }
                } else {
                  let lo = 0, hi = n - 1;
                  while (lo <= hi) {
                    const mid = (lo + hi) >> 1, cur = rawI[mid << 1];
                    if (cur === eIndex) { a = offs[mid]; break; }
                    if (cur < eIndex) lo = mid + 1; else hi = mid - 1;
                  }
                }
                if (a !== 0) break;
              }
            }
          }
          const field = this.resolveFieldRaw(dex, eIndex, false, owner);
          if (field === null) { this.error = null; return this.hostFallbackResolve ? this.hostFallbackResolve(mi, what, entry, eKind, eIndex, dex, at) : UNRESOLVED; }
          if (field.static) throw new LinkError(KIND_INCOMPATIBLE_CLASS, `Expected field ${field.key} to be an instance field`);
          a = field.offset; break;
        }
        case K_SFIELD: {
          let owner = null;
          if (eIndex < dex.fields.length) {
            const ownerTi = dex.reader.view.getUint16(dex.fieldIdsOffset + eIndex * 8, true);
            owner = this.requireClassOfTypeIdx(dex, ownerTi);
            if (owner.dex === dex && !dex.typeRename) {
              const offs = owner._staticOffsets;
              if (offs !== null && offs !== undefined) {
                const rawS = owner.cls._rawStaticFields, n = offs.length;
                if (n <= 8) {
                  for (let i = 0; i < n; i++) if (rawS[i << 1] === eIndex) { a = owner._staticsAddr + offs[i]; break; }
                } else {
                  let lo = 0, hi = n - 1;
                  while (lo <= hi) {
                    const mid = (lo + hi) >> 1, cur = rawS[mid << 1];
                    if (cur === eIndex) { a = owner._staticsAddr + offs[mid]; break; }
                    if (cur < eIndex) lo = mid + 1; else hi = mid - 1;
                  }
                }
                if (a !== 0) { b = this.pendingInit(owner); break; }
              }
            }
          }
          const field = this.resolveFieldRaw(dex, eIndex, true, owner);
          if (field === null) { this.error = null; return this.hostFallbackResolve ? this.hostFallbackResolve(mi, what, entry, eKind, eIndex, dex, at) : UNRESOLVED; }
          if (!field.static) throw new LinkError(KIND_INCOMPATIBLE_CLASS, `Expected field ${field.key} to be a static field`);
          a = field.address; b = this.pendingInit(field.owner); break;
        }
        case K_STATIC: {
          const target = this.resolveUpRaw(dex, eIndex, true);
          if (target === null) { this.error = null; return this.hostFallbackResolve ? this.hostFallbackResolve(mi, what, entry, eKind, eIndex, dex, at) : UNRESOLVED; }
          a = target.address; b = this.pendingInit(target.owner); break;
        }
        case K_DIRECT: {
          const target = this.resolveUpRaw(dex, eIndex, false);
          if (target === null) { this.error = null; return this.hostFallbackResolve ? this.hostFallbackResolve(mi, what, entry, eKind, eIndex, dex, at) : UNRESOLVED; }
          a = target.address; break;
        }
        case K_SUPER: {
          const target = this.resolveSuperRaw(dex, eIndex, mi.owner);
          if (target === null) { this.error = null; return this.hostFallbackResolve ? this.hostFallbackResolve(mi, what, entry, eKind, eIndex, dex, at) : UNRESOLVED; }
          a = target.address; break;
        }
        case K_VIRTUAL: {
          if (!(eIndex < dex.methods.length)) dex.method(eIndex);
          const ownerTi = dex.reader.view.getUint16(dex.methodIdsOffset + eIndex * 8, true);
          const info = this.requireClassOfTypeIdx(dex, ownerTi);
          if (!info.vtableBuilt) this.ensureVtable(info);
          const slot = info.vmap.get(dex.methodNameSig(eIndex));
          if (slot === undefined) {
            const reference = dex.method(eIndex);
            if (this.noMethod(reference, info, 'virtual', `no virtual method ${reference.key} (receiver class ${info.type}${info.cls ? '' : ', a host class'})`) === null) { this.error = null; return this.hostFallbackResolve ? this.hostFallbackResolve(mi, what, entry, eKind, eIndex, dex, at) : UNRESOLVED; }
          }
          a = info.vtable[slot].address; b = slot; break;
        }
        case K_INTERFACE: {
          const target = this.resolveInterfaceRaw(dex, eIndex);
          if (target === null) { this.error = null; return this.hostFallbackResolve ? this.hostFallbackResolve(mi, what, entry, eKind, eIndex, dex, at) : UNRESOLVED; }
          a = target.address; break;
        }
        case K_POLY: a = this.polymorphicMethod(dex.method(eIndex), dex.proto(entry.proto)).address; break;
        default: throw new Error(`constant kind ${eKind}`);
      }
      const au = a >>> 0, bu = b >>> 0;
      if (cacheSlot >= 0) {
        this.cDex[cacheSlot] = dexId;
        this.cEntry[cacheSlot] = entry;
        this.cA[cacheSlot] = au;
        this.cB[cacheSlot] = bu;
      }
      const u32w = this.view !== undefined && (!this.unsharedMemory || this.view.length !== 0) ? this.view : this.u32;
      u32w[(at + 4) >>> 2] = bu;
      if (this.unsharedMemory) u32w[at >>> 2] = au;
      else Atomics.store(u32w, at >>> 2, au);
      return 0;
    } catch (error) {
      if (error instanceof LinkError) { this.linkErrors.set(thread, error.message); return RESOLVE_THROW + error.kind; }
      this.error = `${mi?.key ?? 'vmcore'}${what === RESOLVE_CODE ? ' (code)' : ` constant ${what}`}: ${error.message}`;
      return UNRESOLVED;
    }
  }
  pendingInit(info) { return (this.view !== undefined && (!this.unsharedMemory || this.view.length !== 0) ? this.view : this.u32)[(info.address + CLASS.initState) >>> 2] === INITIALIZED ? 0 : info.address; }
  lookupClassField(c, nt, fname, isStatic) {
    if (isStatic) {
      const map = c._statics;
      if (map !== null && map !== undefined) return map.get(nt);
      if (map === undefined) return c.statics.get(nt);
      const offs = c._staticOffsets;
      if (offs.length > 12) return c.statics.get(nt);
      const cls = c.cls, raw = cls._rawStaticFields, dex = cls.dex, view = dex.reader.view, fo = dex.fieldIdsOffset;
      for (let i = 0, r = 0, n = offs.length; i < n; i++, r += 2) {
        const fidx = raw[r], fp = fo + fidx * 8;
        if (dex.compareStringBytes(view.getUint32(fp + 4, true), fname) !== 0) continue;
        if (dex.fieldNameType(fidx) === nt) return new StaticFieldLayout(c, c._staticsAddr + offs[i], dex.type(view.getUint16(fp + 2, true)), fname);
      }
      return undefined;
    }
    const map = c._fields;
    if (map !== null && map !== undefined) return map.get(nt);
    if (map === undefined) return c.fields.get(nt);
    const offs = c._fieldOffsets;
    if (offs.length > 12) return c.fields.get(nt);
    const cls = c.cls, raw = cls._rawFields, dex = cls.dex, view = dex.reader.view, fo = dex.fieldIdsOffset;
    for (let i = 0, r = 0, n = offs.length; i < n; i++, r += 2) {
      const fidx = raw[r], fp = fo + fidx * 8;
      if (dex.compareStringBytes(view.getUint32(fp + 4, true), fname) !== 0) continue;
      if (dex.fieldNameType(fidx) === nt) return new InstanceFieldLayout(c, offs[i], dex.type(view.getUint16(fp + 2, true)), fname);
    }
    return undefined;
  }
  findFieldInInterfaces(c, nt, depth, fname = null) {
    if (depth > 32) return undefined;
    const ifaces = c.interfaces;
    const name = fname ?? nt.slice(0, nt.indexOf(':'));
    for (let i = 0; i < ifaces.length; i++) {
      const it = ifaces[i];
      const found = this.lookupClassField(it, nt, name, false) ?? this.lookupClassField(it, nt, name, true) ?? (it.interfaces.length ? this.findFieldInInterfaces(it, nt, depth + 1, name) : undefined);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  resolveFieldRaw(dex, eIndex, wantStatic, knownOwner = null) {
    if (!(eIndex < dex.fields.length)) dex.field(eIndex);
    const owner = knownOwner ?? this.requireClassOfTypeIdx(dex, dex.reader.view.getUint16(dex.fieldIdsOffset + eIndex * 8, true));
    const nt = dex.fieldNameType(eIndex);
    const fname = dex.string(dex.reader.view.getUint32(dex.fieldIdsOffset + eIndex * 8 + 4, true));
    if (wantStatic) {
      for (let c = owner; c; c = c.superInfo) {
        const found = this.lookupClassField(c, nt, fname, true) ?? this.lookupClassField(c, nt, fname, false) ?? (c.cls && c.interfaces.length ? this.findFieldInInterfaces(c, nt, 0, fname) : undefined);
        if (found !== undefined) return found;
      }
    } else {
      for (let c = owner; c; c = c.superInfo) {
        const found = this.lookupClassField(c, nt, fname, false) ?? this.lookupClassField(c, nt, fname, true) ?? (c.cls && c.interfaces.length ? this.findFieldInInterfaces(c, nt, 0, fname) : undefined);
        if (found !== undefined) return found;
      }
    }
    const reference = dex.field(eIndex);
    if (this.appCode(owner)) throw new LinkError(KIND_NO_SUCH_FIELD, `No ${wantStatic ? 'static' : 'instance'} field ${reference.name} of type ${reference.type} in class ${reference.owner} or its superclasses`);
    if (this.hostFallback) return null;
    throw new Error(`no field ${reference.owner}->${reference.name}:${reference.type}`);
  }
  resolveUpRaw(dex, eIndex, isStatic) {
    if (!(eIndex < dex.methods.length)) dex.method(eIndex);
    const view = dex.reader.view, mp = dex.methodIdsOffset + eIndex * 8;
    const ownerTi = view.getUint16(mp, true), nameIdx = view.getUint32(mp + 4, true);
    const start = this.requireClassOfTypeIdx(dex, ownerTi);
    const nameSig = dex.methodNameSig(eIndex), name = dex.strings[nameIdx] ?? dex.string(nameIdx);
    const mode = isStatic ? 'static' : 'direct';
    for (let c = start; c; c = c.superInfo) {
      if (!c.cls) {
        if (c.type === OBJECT && c !== start && !(HOST_VIRTUALS.get(OBJECT) ?? []).includes(nameSig)) break;
        const reference = dex.method(eIndex);
        return this.hostMethod(c, reference, isStatic, reference.key);
      }
      const mi = this.getDeclaredMethodRaw(c, nameSig, name, dex, eIndex, c === start, true);
      if (mi) { if (!!(mi.accessFlags & ACC_STATIC) !== isStatic) throw new LinkError(KIND_INCOMPATIBLE_CLASS, `The method ${mi.key} was expected to be of type ${mode} but instead was found to be of type ${isStatic ? 'direct' : 'static'}`); return mi; }
      if (name === '<init>') break;
    }
    // Error-path parity: check whether a virtual method with this nameSig exists on the chain so IncompatibleClassChangeError wins over NoSuchMethodError.
    if (name !== '<init>') {
      for (let c = start; c && c.cls; c = c.superInfo) {
        if (!c.vtableBuilt) this.ensureVtable(c);
        const mi = declaredMethodOf(c, nameSig);
        if (mi) { if (!!(mi.accessFlags & ACC_STATIC) !== isStatic) throw new LinkError(KIND_INCOMPATIBLE_CLASS, `The method ${mi.key} was expected to be of type ${mode} but instead was found to be of type ${isStatic ? 'direct' : 'static'}`); return mi; }
      }
    }
    const reference = dex.method(eIndex);
    return this.noMethod(reference, start, mode, `no ${mode} method ${reference.key}`);
  }
  resolveSuperRaw(dex, eIndex, caller) {
    if (!(eIndex < dex.methods.length)) dex.method(eIndex);
    const view = dex.reader.view, mp = dex.methodIdsOffset + eIndex * 8;
    const ownerTi = view.getUint16(mp, true);
    const named = this.requireClassOfTypeIdx(dex, ownerTi);
    const nameSig = dex.methodNameSig(eIndex);
    if (!named.isInterface) {
      const superInfo = caller.superInfo; if (!superInfo) throw new Error(`invoke-super in ${caller.type}, which has no superclass`);
      if (!superInfo.vtableBuilt) this.ensureVtable(superInfo);
      const slot = superInfo.vmap.get(nameSig); if (slot !== undefined) return superInfo.vtable[slot];
    }
    return this.resolveSuper(dex.method(eIndex), caller);
  }
  resolveInterfaceRaw(dex, eIndex) {
    if (!(eIndex < dex.methods.length)) dex.method(eIndex);
    const ownerTi = dex.reader.view.getUint16(dex.methodIdsOffset + eIndex * 8, true);
    const root = this.requireClassOfTypeIdx(dex, ownerTi), nameSig = dex.methodNameSig(eIndex);
    if (!root.vtableBuilt) this.ensureVtable(root);
    const rootIms = root.interfaceMethods;
    for (let i = 0; i < rootIms.length; i++) if (rootIms[i].nameSig === nameSig) return rootIms[i];
    if (root.interfaces.length > 0) {
      const queue = root.interfaces.slice(), seen = new Set([root]);
      for (let head = 0; head < queue.length; head++) {
        const it = queue[head]; if (seen.has(it)) continue; seen.add(it);
        const ims = it.interfaceMethods;
        for (let i = 0; i < ims.length; i++) if (ims[i].nameSig === nameSig) return ims[i];
        for (let i = 0; i < it.interfaces.length; i++) queue.push(it.interfaces[i]);
      }
    }
    const reference = dex.method(eIndex);
    return this.noMethod(reference, root, 'virtual', `no interface method ${reference.key}`);
  }
  /** APKRuntime.resolveFieldUncached: the class, its superinterfaces, then the superclass chain, by name and type. */
  resolveField(reference, wantStatic = null) {
    const owner = this.requireClassOf(reference.owner);
    const nt = nameTypeOf(reference);
    if (wantStatic === true) {
      for (let c = owner; c; c = c.superInfo) {
        const found = c.statics.get(nt) ?? c.fields.get(nt) ?? (c.cls && c.interfaces.length ? this.findFieldInInterfaces(c, nt, 0) : undefined);
        if (found !== undefined) return found;
      }
    } else {
      for (let c = owner; c; c = c.superInfo) {
        const found = c.fields.get(nt) ?? c.statics.get(nt) ?? (c.cls && c.interfaces.length ? this.findFieldInInterfaces(c, nt, 0) : undefined);
        if (found !== undefined) return found;
      }
    }
    // a field the code of the app or its libraries lacks does not exist (ART: NoSuchFieldError); a platform class's is the host boundary's to say
    if (wantStatic !== null && this.appCode(owner)) throw new LinkError(KIND_NO_SUCH_FIELD, `No ${wantStatic ? 'static' : 'instance'} field ${reference.name} of type ${reference.type} in class ${reference.owner} or its superclasses`);
    if (this.hostFallback && wantStatic !== null) return null;
    throw new Error(`no field ${reference.owner}->${reference.name}:${reference.type}`);
  }
  /**
   * A method the reference names is not there. APKRuntime.resolveInvoke: a class that exists nowhere is NoClassDefFoundError; a method missing from a class whose whole chain is the
   * app's or its libraries' code is NoSuchMethodError ("No <mode> method name(sig) in class Owner or its super classes"); a platform class's gap is a stop (the message `text`).
   */
  noMethod(reference, info, mode, text) {
    this.requireClass(reference.owner);
    // A virtual or interface method may also come from an interface without DEX code above the class (a JDK interface such as java.util.concurrent.Executor, whose methods
    // the core does not list: natives.js HOST_INTERFACE_METHODS): the receiver's class implements it, and the JavaScript VM finds it there at run time. Not a link error.
    if (this.appCode(info) && !(mode === 'virtual' && this.hostInterfaceAbove(info))) throw new LinkError(KIND_NO_SUCH_METHOD, `No ${mode} method ${reference.name}${reference.signature} in class ${reference.owner} or its super classes`);
    if (this.hostFallback) return null;
    throw new Error(text);
  }
  /** Static and direct calls: up the class chain from the referenced class (a constructor only in that class); a class without DEX code answers with a host method. */
  resolveStatic(reference) { return this.resolveUp(reference, true); }
  resolveDirect(reference) { return this.resolveUp(reference, false); }
  /**
   * invoke-polymorphic (MethodHandle.invoke / invokeExact, the VarHandle access modes): one host record per (method, call-site proto), owned by the declaring class but not one of
   * its methods (the declared ([Object)Object stays the method reflection sees). The host trampoline serves it (src/method-handles.js) with the proto's argument words.
   */
  polymorphicMethod(reference, proto) {
    const owner = this.requireClassOf(reference.owner), key = `${reference.owner}->${reference.name}${proto.signature}#polymorphic`, cache = this.polymorphic ??= new Map();
    let mi = cache.get(key);
    if (mi === undefined) {
      mi = this.newMethod(owner, reference.name, proto.signature, { kind: METHOD_UNBOUND, parameters: proto.parameters, flags: M_NATIVE, accessFlags: ACC_NATIVE | 1, registers: 0, ins: wordCount(proto.parameters) + 1 });
      cache.set(key, mi);
    }
    return mi;
  }
  resolveUp(reference, isStatic) {
    const nameSig = nameSigOf(reference), name = reference.name;
    const start = this.requireClassOf(reference.owner), mode = isStatic ? 'static' : 'direct';
    for (let c = start; c; c = c.superInfo) {
      if (!c.cls) {
        if (c.type === OBJECT && c !== start && !(HOST_VIRTUALS.get(OBJECT) ?? []).includes(nameSig)) return this.noMethod(reference, start, mode, `no ${mode} method ${reference.key}`);   // app code all the way up: Object has no such method
        return this.hostMethod(c, reference, isStatic, reference.key);
      }
      const mi = this.getDeclaredMethod(c, nameSig, name, reference);
      if (mi) { if (!!(mi.accessFlags & ACC_STATIC) !== isStatic) throw new LinkError(KIND_INCOMPATIBLE_CLASS, `The method ${mi.key} was expected to be of type ${mode} but instead was found to be of type ${isStatic ? 'direct' : 'static'}`); return mi; }
      if (name === '<init>') break;
    }
    return this.noMethod(reference, start, mode, `no ${mode} method ${reference.key}`);
  }
  /** invoke-super: in the named interface (Interface.super.m()), otherwise from the caller's superclass (its vtable holds what the chain and the interface defaults give). */
  resolveSuper(reference, caller) {
    const nameSig = nameSigOf(reference);
    const named = this.requireClassOf(reference.owner);
    if (named.isInterface) {   // Interface.super.method(): the interface's own method, or the default it inherits (the first concrete one in findInterfaceDefault's order, as the JavaScript VM resolves it)
      let mi = this.getDeclaredMethod(named, nameSig, reference.name, reference);
      if (!mi) for (const it of this.interfaceSearchOrder(named)) { const inherited = this.getDeclaredMethod(it, nameSig, reference.name, reference); if (inherited && !(inherited.flags & 16)) { mi = inherited; break; } }
      if (!mi) return this.noMethod(reference, named, 'virtual', `no method ${reference.key}`);
      return mi;
    }
    const superInfo = caller.superInfo; if (!superInfo) throw new Error(`invoke-super in ${caller.type}, which has no superclass`);
    if (!superInfo.vtableBuilt) this.ensureVtable(superInfo);
    const slot = superInfo.vmap.get(nameSig); if (slot !== undefined) return superInfo.vtable[slot];
    for (let c = superInfo; c; c = c.superInfo) if (!c.cls) { if (c.type === OBJECT && c !== superInfo) break; return this.hostMethod(c, reference, false, reference.key); }
    return this.noMethod(reference, named, 'virtual', `no super method ${reference.key} above ${caller.type}`);
  }
  /** invoke-interface: the interface method, declared in the named interface or (breadth-first) a superinterface. */
  resolveInterfaceMethod(reference) {
    const nameSig = nameSigOf(reference);
    const root = this.requireClassOf(reference.owner);
    if (!root.vtableBuilt) this.ensureVtable(root);
    const rootIms = root.interfaceMethods;
    for (let i = 0; i < rootIms.length; i++) if (rootIms[i].nameSig === nameSig) return rootIms[i];
    if (root.interfaces.length > 0) {
      const queue = root.interfaces.slice(), seen = new Set([root]);
      for (let head = 0; head < queue.length; head++) {
        const it = queue[head]; if (seen.has(it)) continue; seen.add(it);
        const ims = it.interfaceMethods;
        for (let i = 0; i < ims.length; i++) if (ims[i].nameSig === nameSig) return ims[i];
        for (let i = 0; i < it.interfaces.length; i++) queue.push(it.interfaces[i]);
      }
    }
    return this.noMethod(reference, root, 'virtual', `no interface method ${reference.key}`);
  }

  // ---- strings (vmcore/strings.h)
  /**
   * The literal of `text`: { slot, address } -- its slot in the intern table (VM.strings, a root range: it holds the String record on the heap once one is made, 0 before) and
   * its StringLiteral in metaspace (length, hash, units), what const-string's constant holds (abi.h). One per distinct text.
   */
  literal(text) {
    let literal = this.strings.get(text); if (literal !== undefined) return literal;
    if (this.strings.size >= this.maxStrings) throw new Error('vmcore linker: string table full');
    if (this.u32[(this.vm + VM_RECORD.stringClass) >>> 2] === 0) this.classOf(STRING);   // the String class exists (VM.stringClass) before any String record
    const address = this.alloc(literalBytes(text)); writeLiteral(this.u32, this.u16, address, text);
    literal = { slot: this.stringTable + 4 * this.strings.size, address }; this.strings.set(text, literal);
    if (this.unsharedMemory) this.u32[(this.vm + VM_RECORD.stringCount) >>> 2] = this.strings.size;
    else Atomics.store(this.u32, (this.vm + VM_RECORD.stringCount) >>> 2, this.strings.size);
    return literal;
  }
  /** The interned String record of `text` (the one const-string of that text gives), made now on the heap if no const-string did yet: static initial values. Needs bindCore. */
  intern(text) {
    const { slot, address } = this.literal(text), known = this.r32(slot); if (known) return known;
    if (!this.core) throw new Error(`vmcore linker: a String initial value (${JSON.stringify(text.slice(0, 40))}) needs the core bound (bindCore) to allocate its record`);
    const record = this.core.vm_string_intern(this.thread || this.defaultThread, slot, address) >>> 0;
    if (!record) throw new Error(`vmcore linker: no room on the heap for the String initial value ${JSON.stringify(text.slice(0, 40))}`);
    return record;
  }
  /** The instance (its exports) that allocates interned records for static initial values, and the thread they are allocated as outside a run. */
  bindCore(exports, defaultThread) { this.core = exports; this.defaultThread = defaultThread; }
  /** The String Class record's address (laid out now if no code reached it yet). */
  get stringClassAddress() { return this.classOf(STRING).address; }
  /**
   * Host classes with a shape of their own: java.lang.Object and java.lang.String get vtable slots for the instance methods the JavaScript VM bridges for them (natives.js
   * HOST_VIRTUALS; each a host method, bound to its C native or unbound), and String's records are CLASS_STRING with 2-byte units (strings.h). Returns extra Class flags.
   */
  hostShape(info) {
    const signatures = HOST_VIRTUALS.get(info.type); if (!signatures) return 0;
    for (const nameSig of signatures) {
      const mi = this.hostMethod(info, hostReference(nameSig), false);
      let slot = info.vmap.get(nameSig); if (slot === undefined) { slot = info.vtable.length; info.vmap.set(nameSig, slot); info.vtable.push(mi); } else info.vtable[slot] = mi;
      mi.vtableIndex = slot; this.w32(mi.address + METHOD.vtableIndex, slot);
    }
    if (info.type !== STRING) return 0;
    info.instanceSize = STRING_LAYOUT.units;
    return CLASS_STRING | (2 << 8);
  }

  /** Diagnostics: a descriptor for a Class address, a key for a Method address. */
  describe(address) { return this.methodsAt.get(address)?.key ?? this.classList.find(c => c.address === address)?.type ?? null; }
}
