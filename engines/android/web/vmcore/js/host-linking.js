// What the linker (vmcore/js/linker.js) does differently when a real APKRuntime is the host side of the core (vmcore/js/host-bridge.js; vmcore/host.h). Installed on one Linker
// instance by wrapping four of its methods; linker.js itself is unchanged, and a core without a host attached keeps its behaviour (a host method stops with UNBOUND_NATIVE).
//
//  1. Host classes select nothing themselves. A class without DEX code other than java.lang.Object and java.lang.String (whose records keep their C natives and their bridged
//     virtuals, natives.js HOST_VIRTUALS) gets, in every vtable slot it inherits, a host-dispatch record of its own (host.h): METHOD_UNBOUND with METHOD_HOST_DISPATCH. A call
//     on such a receiver goes through the trampoline to APKRuntime.dispatch, which selects by the receiver's class exactly as the JavaScript VM does -- a bridge of the class, a DEX
//     body of a superclass (java.lang.Number's byteValue), an interface default, NoSuchMethodError. (Inherited C natives would be wrong there: java.lang.Integer.equals is not
//     Object's identity.) The class's itable maps to those records too.
//  2. Calls the class model cannot select. invoke-virtual of a method no vtable slot of the named class holds (StringBuilder.append: host classes have no slots of their own
//     methods) resolves to a host-dispatch record of the named class with no slot (constant b = ~0: interp.c calls the record itself); invoke-interface of a method the
//     interface does not list (a host interface, natives.js HOST_INTERFACE_METHODS lists only Comparable's) resolves to a host-dispatch record of the interface, which
//     invoke-interface calls without an itable lookup. Both reach APKRuntime.dispatch with the call site's reference.
//  3. new-instance of a host class allocates its record (instance size: its superclass chain's fields), as the JavaScript VM's allocate() does; what the host constructor keeps
//     about the object goes to its JavaScript companion (vmcore/js/record-facade.js). Refused, with the JavaScript VM's own check (APKRuntime.allocatable), for what it
//     refuses. (java.lang.String is the linker's own: new-instance makes an empty record and every String constructor is INVOKE_STRING_INIT, classes.h -- a C native, or the
//     host's constructor bridge through the trampoline, host-bridge.js constructString -- which answers the new String.)
//  4. sget of a static that no DEX class declares (a host-modelled static: Boolean.TRUE, Build.VERSION.SDK_INT): the constant gets a slot of its own in metaspace holding
//     APKRuntime.readStatic's value, read when the instruction first runs (a reference slot is a root). An sput to such a static stays unresolved (the JavaScript VM refuses it).
//  6. A static, direct or super call whose class chain the linker walks without finding the method, in a class that is not code of the app or its libraries (the linker answers
//     UNRESOLVED, not a link error): a host-call record of the referenced class (kind METHOD_UNBOUND, no slot), so the trampoline asks APKRuntime.dispatch, which takes the bridge
//     the JavaScript VM takes there (a SHIM bridge of a framework class whose DEX lacks the method: resolveInvoke's deferred bridge), or fails as it fails. Link errors the linker
//     answers (RESOLVE_THROW: NoClassDefFoundError, NoSuchMethodError...) stand: the JavaScript VM throws them at the same instruction.
//  7. The java.lang box classes get a payload (natives.h: the value and a state word; 16 bytes, 24 for Long and Double) and the HostState record (VM.hostState) names their
//     Class records and the boxPrimitive caches, so the box natives (natives.c, bound by vmcore/js/host-bridge.js to the bridges the JavaScript VM selects) and the record
//     facades' `boxed` (host-bridge.js) share one value. AtomicInteger gets the same payload for its `atomicValue` (its get/compareAndSet natives); AtomicReference a reference
//     payload for its `atomicValue` (its get native); AtomicReferenceArray one for its `atomicArray`; the field updaters a payload of the field's offset and its owner's Class record (atomics.c), written by the facade's
//     `updaterField` setter (host-bridge.js). java.lang.Enum gets an Integer's payload for its `enumOrdinal` (the ordinal native), inherited by every enum class.
//  8. An interface method of the app that only a host superclass implements (linker.buildVtable leaves the abstract interface method in the slot): a host-dispatch record of
//     the nearest host superclass, selected by APKRuntime.dispatch.
//  9. android.graphics.Paint (a host class) is laid out with the paint payload (vmcore/paint.h: its state, its references in the Class's reference map, and the field mBidiFlags
//     as a field of its own) and the CLASS_PAINT_RECORD flag; the HostState's paintEnums table (a root range) holds the enum constants its natives answer; a DEX class below
//     it (TextPaint, an app's Paint) inherits the payload, its own fields after it, and the flag only when neither it nor a superclass declares one of the methods the paint
//     natives stand for (natives.js PAINT_NATIVES): the natives then answer only where the JavaScript VM's routing selects the paint host's own bridge. `paintRecord` on the
//     linker's record of every class with the payload (vmcore/js/paint-record.js finds records by it).
// 10. android.graphics.Canvas (a host class) is laid out with the canvas payload (vmcore/canvas.h: its matrix and save stack, no reference) and the CLASS_CANVAS_RECORD flag; a
//     DEX class below it (BaseRecordingCanvas, RecordingCanvas, an app's Canvas) inherits the payload and the flags on the same rule as Paint's (natives.js CANVAS_NATIVES), with
//     isHardwareAccelerated() a group of its own (CLASS_CANVAS_HARDWARE: RecordingCanvas declares it and keeps CLASS_CANVAS_RECORD).
//     `canvasRecord` on the linker's record of every class with the payload (vmcore/js/canvas-record.js finds records by it).
//  5. Constructors of Throwable classes without DEX code are host methods like any other (not METHOD_THROWABLE_INIT): the JavaScript VM's constructor bridges keep the message,
//     cause and captured stack on the record, which here is the companion, where Throwable's host methods read them.

import { BOX_CLASSES, ATOMIC_INTEGER, ATOMIC_REFERENCE, PAINT, PAINT_NATIVES, CANVAS, CANVAS_NATIVES, UPDATER_CLASSES, ATOMIC_REFERENCE_ARRAY, ATOMIC_LONG, ATOMIC_BOOLEAN, ENUM, ENUM_ORDINAL_METHOD, STRING_BUILDER, STRING_BUFFER, THREAD_LOCAL, RANDOM } from './natives.js?v=c69b9d5d6e0e';
import { PAINT_RECORD, CLASS_PAINT_RECORD, PAINT_REFERENCES, PAINT_ENUM_SLOTS, HOST_STATE_PAINT_ENUMS } from './paint-record.js?v=c69b9d5d6e0e';
import { CANVAS_RECORD, CLASS_CANVAS_RECORD, CLASS_CANVAS_HARDWARE } from './canvas-record.js?v=c69b9d5d6e0e';
import { setInfoMethod } from './linker.js?v=c69b9d5d6e0e';

const OBJECT = 'Ljava/lang/Object;', STRING = 'Ljava/lang/String;';
// natives.h HostState: boxClass[8] then boxCache[8], atomicIntegerClass, the thread identity (HOST_STATE_THREAD); the box payload sizes; the kinds with a boxPrimitive cache (B S C I J)
export const HOST_STATE_THREAD = { valid: 72, object: 76, idValid: 80, id: 88 };
export const HOST_STATE_STRING_BUILDER = 140, HOST_STATE_CHAR_ARRAY = 144, HOST_STATE_ACCESSIBILITY_MGR = 148, HOST_STATE_ACCESSIBILITY_ENABLED = 152;
export const HOST_STATE_BINDER_TX = 156, HOST_STATE_CLOCK_FAST = 160, HOST_STATE_CLOCK_SKEW = 168;
export const HOST_STATE_THREAD_LOCAL = 176, HOST_STATE_UNSAFE_FIELDS = 180, HOST_STATE_UNSAFE_FIELD_COUNT = 184, HOST_STATE_CLOCK_READS = 188, HOST_STATE_CLOCK_ORIGIN = 192, HOST_STATE_CLOCK_FROZEN_AT = 200, HOST_STATE_OBJECT_CLASS = 208, HOST_STATE_SB_APPEND_OBJ_HELPER = 212, HOST_STATE_RANDOM = 216, HOST_STATE_STRING_BUFFER = 220, HOST_STATE_INTERN_TABLE = 224, HOST_STATE_TIER_ENTER = 228, HOST_STATE_SAFE_LOCALES = 232;
export const INTERN_TABLE_SLOTS = 1024;
const CLASS_THREAD_LOCAL_RECORD = 1 << 19;
const THREAD_LOCAL_METHODS = new Set(['get()Ljava/lang/Object;', 'set(Ljava/lang/Object;)V', 'remove()V']);
const VM_HOST_STATE = 44, HOST_STATE_BYTES = 248, HOST_STATE_ENUM = 136, HOST_STATE_BOOLEANS = 128, HOST_STATE_ATOMIC_LONG = 120, HOST_STATE_ATOMIC_BOOLEAN = 124, HOST_STATE_ATOMIC_ARRAY = 116, HOST_STATE_ATOMIC_INTEGER = 64, HOST_STATE_ATOMIC_REFERENCE = 96, HOST_STATE_UPDATERS = 104, UPDATER_BYTES = 16, CLASS_REF_MAP = 8, BOX_CACHE_SLOTS = 256, CACHED_KINDS = [1, 2, 3, 4, 5], CLASS_INSTANCE_SIZE = 4;
const CLASS_VTABLE = 24, CLASS_ITABLE = 32, METHOD_KIND = 12, METHOD_FLAGS = 20, METHOD_VTABLE_INDEX = 24, METHOD_ID = 32;
const METHOD_UNBOUND = 0x7fff0003, METHOD_THROWABLE_INIT = 0x7fff0004, METHOD_HOST_DISPATCH = 64, M_INTERFACE = 32, M_ABSTRACT = 16, NO_SLOT = 0xffffffff;
const K_NEW = 3, K_IFIELD = 4, K_SFIELD = 5, K_VIRTUAL = 6, K_SUPER = 7, K_DIRECT = 8, K_STATIC = 9, K_INTERFACE = 10, RESOLVE_CODE = 0xffffffff, RESOLVE_WELL_KNOWN = 0xffffff00, UNRESOLVED = 34;
const M_STATIC = 1, M_CONSTRUCTOR = 2, CLASS_FLAGS = 12, OBJECT_HEADER = 8;

// Code units of each instruction (DEX formats, as linker.js), and of the payload pseudo-instructions.
const UNITS = new Uint8Array(256).fill(1);
for (const op of [0x02, 0x05, 0x08, 0x13, 0x15, 0x16, 0x19, 0x1a, 0x1c, 0x1f, 0x20, 0x22, 0x23, 0x29, 0xfe, 0xff]) UNITS[op] = 2;
for (const [from, to] of [[0x2d, 0x3d], [0x44, 0x6d], [0x90, 0xaf], [0xd0, 0xe2]]) for (let op = from; op <= to; op++) UNITS[op] = 2;
for (const op of [0x03, 0x06, 0x09, 0x14, 0x17, 0x1b, 0x24, 0x25, 0x26, 0x2a, 0x2b, 0x2c, 0xfc, 0xfd, 0x6e, 0x6f, 0x70, 0x71, 0x72, 0x74, 0x75, 0x76, 0x77, 0x78]) UNITS[op] = 3;
UNITS[0xfa] = 4; UNITS[0xfb] = 4; UNITS[0x18] = 5;
function instructionUnits(units, pc) {
  const w = units[pc];
  if (w === 0x0100) return units[pc + 1] * 2 + 4;
  if (w === 0x0200) return units[pc + 1] * 4 + 2;
  if (w === 0x0300) return Math.ceil((units[pc + 1] * (units[pc + 2] | (units[pc + 3] << 16))) / 2) + 4;
  return UNITS[w & 255];
}

/** { name, signature, parameters } of a name and signature ('append(I)Ljava/lang/StringBuilder;'). */
export function methodReference(name, signature) {
  const params = signature.slice(1, signature.indexOf(')')), parameters = [];
  for (let i = 0; i < params.length; i++) { const at = i; while (params[i] === '[') i++; if (params[i] === 'L') i = params.indexOf(';', i); parameters.push(params.slice(at, i + 1)); }
  return { name, signature, parameters };
}

/**
 * Installs the host linking on `linker` for `runtime`. `staticValue(reference, type, slot)` writes the value of a host-modelled static into its metaspace slot (the engine's
 * encoding: a reference becomes a record address). Returns nothing; the linker's records get `hostDispatch` maps of the records made here.
 */
const HOST_FIELD = 0x80000000;
const OBJECT_MONITOR_METHODS = new Set(['notify()V', 'notifyAll()V', 'wait()V', 'wait(J)V', 'wait(JI)V']);
const CLASS_OBJECT_METHODS = new Set(['getClass()Ljava/lang/Class;', 'hashCode()I', 'equals(Ljava/lang/Object;)Z']);

export function installHostLinking(linker, runtime, { staticValue }) {
  const dispatchRecord = (info, name, signature, { slot = NO_SLOT, isInterface = false } = {}) => {
    const nameSig = name + signature, table = info.hostDispatch ??= new Map(), known = table.get(nameSig); if (known) return known;
    const mi = linker.newMethod(info, name, signature, { kind: METHOD_UNBOUND, parameters: methodReference(name, signature).parameters, flags: 8 | METHOD_HOST_DISPATCH | (isInterface ? M_INTERFACE | M_ABSTRACT : 0),
      accessFlags: 0x101, registers: 0, ins: methodReference(name, signature).parameters.reduce((n, t) => n + (t === 'J' || t === 'D' ? 2 : 1), 1), vtableIndex: slot, hostDispatch: true });
    table.set(nameSig, mi); return mi;
  };

  // (5) Throwable constructors without DEX code: host methods
  const hostMethod = linker.hostMethod;
  linker.hostMethod = function (owner, reference, isStatic, referencedKey = null) {
    const mi = hostMethod.call(this, owner, reference, isStatic, referencedKey);
    if (mi.kind === METHOD_THROWABLE_INIT) { mi.kind = METHOD_UNBOUND; this.w32(mi.address + METHOD_KIND, METHOD_UNBOUND); }
    return mi;
  };

  // (7) the host state: box classes and caches
  const hostState = linker.hostState = linker.alloc(HOST_STATE_BYTES); linker.w32(linker.vm + VM_HOST_STATE, hostState);
  for (const kind of CACHED_KINDS) { const cache = linker.alloc(4 * BOX_CACHE_SLOTS); linker.w32(hostState + 32 + 4 * kind, cache); linker.extraRoots.push([cache, BOX_CACHE_SLOTS]); }
  // Boolean.FALSE / Boolean.TRUE (natives.h HostState.booleanBox): filled by the host when boxPrimitive answers them; a root range
  linker.extraRoots.push([hostState + HOST_STATE_BOOLEANS, 2]); linker.hostStateBooleans = hostState + HOST_STATE_BOOLEANS;
  // (9) the Paint enum constants the paint natives answer (natives.h HostState.paintEnums, paint.h PAINT_ENUM_*): filled by the paint host as it reads them; a root range
  { const table = linker.alloc(4 * PAINT_ENUM_SLOTS); linker.w32(hostState + HOST_STATE_PAINT_ENUMS, table); linker.extraRoots.push([table, PAINT_ENUM_SLOTS]); }
  // 2-way cache of canonical interned String records for String.intern() (cleared on every GC: not a root range)
  { const internTable = linker.alloc(4 * INTERN_TABLE_SLOTS); linker.w32(hostState + HOST_STATE_INTERN_TABLE, internTable); }
  const origArrayClass = linker.arrayClass;
  linker.arrayClass = function (type) {
    const info = origArrayClass.call(this, type);
    if (type === '[C') this.w32(hostState + HOST_STATE_CHAR_ARRAY, info.address);
    return info;
  };

  // (1) host classes: every slot a host-dispatch record of the class
  const hostClass = linker.hostClass;
  linker.hostClass = function (type) {
    const info = hostClass.call(this, type), box = BOX_CLASSES.indexOf(type);
    if (box >= 0) {   // (7)
      info.instanceSize = box === 5 || box === 7 ? 24 : 16; this.w32(info.address + CLASS_INSTANCE_SIZE, info.instanceSize);
      this.w32(hostState + 4 * box, info.address); info.boxKind = box;
    } else if (type === ATOMIC_INTEGER) {   // (7): `atomicValue` as an Integer's payload
      info.instanceSize = 16; this.w32(info.address + CLASS_INSTANCE_SIZE, 16); this.w32(hostState + HOST_STATE_ATOMIC_INTEGER, info.address); info.memoryProperty = 'atomicValue';
    } else if (type === ATOMIC_LONG && !info.isInterface) {   // (7): `atomicValue` as a Long's payload
      info.instanceSize = 24; this.w32(info.address + CLASS_INSTANCE_SIZE, 24); this.w32(hostState + HOST_STATE_ATOMIC_LONG, info.address); info.memoryProperty = 'atomicLong';
    } else if (type === ATOMIC_BOOLEAN && !info.isInterface) {   // (7): `atomicValue` as an Integer's payload (0 or 1)
      info.instanceSize = 16; this.w32(info.address + CLASS_INSTANCE_SIZE, 16); this.w32(hostState + HOST_STATE_ATOMIC_BOOLEAN, info.address); info.memoryProperty = 'atomicBoolean';
    } else if (type === ATOMIC_REFERENCE) {   // (7): `atomicValue` as a reference at +8 (in the refMap: the collector traces it, subclasses inherit it) with a state word at +12
      info.instanceSize = 16; info.refs = [8]; this.w32(info.address + CLASS_INSTANCE_SIZE, 16); this.w32(info.address + CLASS_REF_MAP, this.countedList(info.refs));
      this.w32(hostState + HOST_STATE_ATOMIC_REFERENCE, info.address); info.memoryProperty = 'atomicReference';
    } else if (type === ATOMIC_REFERENCE_ARRAY && !info.isInterface) {   // (7): `atomicArray`, the Object[] its constructor made, as a reference at +8 (the collector traces it) with a state word at +12
      info.instanceSize = 16; info.refs = [8]; this.w32(info.address + CLASS_INSTANCE_SIZE, 16); this.w32(info.address + CLASS_REF_MAP, this.countedList(info.refs));
      this.w32(hostState + HOST_STATE_ATOMIC_ARRAY, info.address); info.memoryProperty = 'atomicArray';
    } else if (type === ENUM && !info.isInterface) {   // (7): `enumOrdinal` (+8/+12) and `enumName` (+16/+20, GC-traced); every enum class below it inherits it
      info.instanceSize = 24; info.refs = [16]; this.w32(info.address + CLASS_INSTANCE_SIZE, 24); this.w32(info.address + CLASS_REF_MAP, this.countedList(info.refs));
      if (!this.enumOrdinalDeclared) this.w32(hostState + HOST_STATE_ENUM, info.address); info.memoryProperty = 'enumOrdinal';
    } else if (type === THREAD_LOCAL && !info.isInterface) {   // 4-slot inline (thread, value) cache at +8..+39, state at +40, dirty mask at +44; subclasses inherit it
      info.instanceSize = 48; info.refs = [8, 12, 16, 20, 24, 28, 32, 36]; this.w32(info.address + CLASS_INSTANCE_SIZE, 48); this.w32(info.address + CLASS_REF_MAP, this.countedList(info.refs));
      this.w32(info.address + CLASS_FLAGS, this.r32(info.address + CLASS_FLAGS) | CLASS_THREAD_LOCAL_RECORD);
      this.w32(hostState + HOST_STATE_THREAD_LOCAL, info.address); info.memoryProperty = 'threadLocal'; info.threadLocalRecord = true;
    } else if (info.superInfo?.threadLocalRecord && !info.isInterface) {
      info.threadLocalRecord = true;
      if (type === 'Ljava/lang/InheritableThreadLocal;') this.w32(info.address + CLASS_FLAGS, this.r32(info.address + CLASS_FLAGS) | CLASS_THREAD_LOCAL_RECORD);
    } else if (UPDATER_CLASSES.has(type) && !info.isInterface) {   // (7): the updaters' payload: the field's offset and the owner's Class record (atomics.c), written when newUpdater made the updater
      info.instanceSize = UPDATER_BYTES; this.w32(info.address + CLASS_INSTANCE_SIZE, UPDATER_BYTES); this.w32(hostState + HOST_STATE_UPDATERS + 4 * UPDATER_CLASSES.get(type), info.address); info.memoryProperty = 'updater';
    } else if (type === RANDOM && !info.isInterface) {
      info.instanceSize = 24; this.w32(info.address + CLASS_INSTANCE_SIZE, 24); this.w32(hostState + HOST_STATE_RANDOM, info.address); info.memoryProperty = 'random';
    } else if (type === STRING_BUILDER && !info.isInterface) {
      info.instanceSize = 24; info.refs = [8]; this.w32(info.address + CLASS_INSTANCE_SIZE, 24); this.w32(info.address + CLASS_REF_MAP, this.countedList(info.refs));
      this.w32(hostState + HOST_STATE_STRING_BUILDER, info.address); this.w32(hostState + HOST_STATE_CHAR_ARRAY, this.classOf('[C').address); info.memoryProperty = 'stringBuilder';
      // Synthetic helper for StringBuilder.append(Object) on DEX objects with overridden toString():
      //   v1=sb, v2=obj -> invoke-virtual {v2}, Object.toString() -> move-result-object v0 -> invoke-virtual {v1,v0}, sb.append(String) -> move-result-object v0 -> return-object v0
      const objInfo = this.classOf(OBJECT);
      const objToString = objInfo.vtable[3];
      const sbAppendStr = dispatchRecord(info, 'append', `(Ljava/lang/String;)${STRING_BUILDER}`);
      if (objToString && sbAppendStr) {
        const code = this.alloc(18), u16 = new Uint16Array(this.u32.buffer, code, 9);
        u16[0] = 0x106e; u16[1] = 0; u16[2] = 0x0002;
        u16[3] = 0x000c;
        u16[4] = 0x206e; u16[5] = 1; u16[6] = 0x0001;
        u16[7] = 0x000c;
        u16[8] = 0x0011;
        const pool = this.alloc(32);
        this.w32(pool + 0, objToString.address); this.w32(pool + 4, 3);
        this.w32(pool + 16, sbAppendStr.address); this.w32(pool + 20, NO_SLOT);
        const helper = this.alloc(48);
        this.w32(helper + 0, code); this.w32(helper + 4, 3); this.w32(helper + 8, 2); this.w32(helper + 12, 0);
        this.w32(helper + 16, info.address); this.w32(helper + 20, 128); this.w32(helper + 24, NO_SLOT);
        this.w32(helper + 28, pool); this.w32(helper + 32, 0); this.w32(helper + 36, 0); this.w32(helper + 40, 0); this.w32(helper + 44, 0);
        this.w32(hostState + HOST_STATE_SB_APPEND_OBJ_HELPER, helper);
        this.sbAppendObjHelper = helper;
      }
    } else if (type === STRING_BUFFER && !info.isInterface) {
      info.instanceSize = 24; info.refs = [8]; this.w32(info.address + CLASS_INSTANCE_SIZE, 24); this.w32(info.address + CLASS_REF_MAP, this.countedList(info.refs));
      this.w32(hostState + HOST_STATE_STRING_BUFFER, info.address); this.w32(hostState + HOST_STATE_CHAR_ARRAY, this.classOf('[C').address); info.memoryProperty = 'stringBuilder';
    } else if (type === OBJECT) {
      this.w32(hostState + HOST_STATE_OBJECT_CLASS, info.address);
    } else if (type === PAINT && !info.isInterface && info.instanceSize === OBJECT_HEADER) {   // (9)
      info.instanceSize = PAINT_RECORD.end; this.w32(info.address + CLASS_INSTANCE_SIZE, info.instanceSize);
      this.w32(info.address + CLASS_FLAGS, this.r32(info.address + CLASS_FLAGS) | CLASS_PAINT_RECORD); info.paintRecord = true;
      info.refs = PAINT_REFERENCES.slice(); this.w32(info.address + CLASS_REF_MAP, this.countedList(info.refs));   // the references a paint holds: traced by the collector
      if (info.fields.size === 0) info.fields = new Map();
      info.fields.set('mBidiFlags:I', { owner: info, static: false, offset: PAINT_RECORD.bidiFlags, type: 'I', key: `${PAINT}->mBidiFlags:I` });   // a real field: iget/iput and the facade read memory
    } else if (info.superInfo?.paintRecord) info.paintRecord = true;   // (9) a host class below Paint: the payload (its instance size counts it), not the flag
    else if (type === CANVAS && !info.isInterface && info.instanceSize === OBJECT_HEADER) {   // (10)
      info.instanceSize = CANVAS_RECORD.end; this.w32(info.address + CLASS_INSTANCE_SIZE, info.instanceSize);
      this.w32(info.address + CLASS_FLAGS, this.r32(info.address + CLASS_FLAGS) | CLASS_CANVAS_RECORD | CLASS_CANVAS_HARDWARE); info.canvasRecord = true;
    } else if (info.superInfo?.canvasRecord) info.canvasRecord = true;   // (10) a host class below Canvas: the payload, not the flag
    if (type === OBJECT || type === STRING || info.isInterface) return info;
    let changed = false;
    info.vtable = info.vtable.map((mi, slot) => {
      if (mi.owner === info && mi.hostDispatch) return mi;
      if (OBJECT_MONITOR_METHODS.has(mi.nameSig) && mi.owner.type === OBJECT) return mi;   // final in java.lang.Object: no class overrides them; the core's monitors serve every receiver (vmcore/threads.c)
      if (type === 'Ljava/lang/Class;' && CLASS_OBJECT_METHODS.has(mi.nameSig) && mi.owner.type === OBJECT) return mi;
      changed = true; return dispatchRecord(info, mi.name, mi.nameSig.slice(mi.name.length), { slot });
    });
    if (changed) {
      this.w32(info.address + CLASS_VTABLE, info.vtable.length ? this.words(info.vtable.map(mi => mi.address)) : 0);
      const itable = info.allInterfaces.map(it => [it, this.words(it.interfaceMethods.map(im => info.vtable[info.vmap.get(im.nameSig)].address))]);
      this.w32(info.address + CLASS_ITABLE, itable.length ? this.words(itable.flatMap(([it, map]) => [it.address, map])) : 0);
    }
    return info;
  };

  // The linker's record of a class rebuilt from memory (vmcore/js/linker-index.js, docs/SNAPSHOT-RESTORE.md stage 2): what (1), (7), (9) and (10) hang on the record, read back
  // from what they wrote in memory (the HostState slots, the Class flags) and from the superclass's record, never by laying anything out again.
  linker.materializeHost = info => {
    const parent = info.superInfo, flags = linker.r32(info.address + CLASS_FLAGS);
    if (info.cls) {
      if (parent?.paintRecord && !info.isInterface) info.paintRecord = true;
      if (parent?.canvasRecord && !info.isInterface) info.canvasRecord = true;
      if (parent?.threadLocalRecord && !info.isInterface) info.threadLocalRecord = true;
      return;
    }
    if (info.type[0] === '[' || info.type.length === 1) return;
    const box = BOX_CLASSES.indexOf(info.type), slot = offset => linker.r32(hostState + offset) === info.address;
    if (box >= 0) info.boxKind = box;
    else if (info.type === ATOMIC_INTEGER) info.memoryProperty = 'atomicValue';
    else if (info.type === ATOMIC_LONG && slot(HOST_STATE_ATOMIC_LONG)) info.memoryProperty = 'atomicLong';
    else if (info.type === ATOMIC_BOOLEAN && slot(HOST_STATE_ATOMIC_BOOLEAN)) info.memoryProperty = 'atomicBoolean';
    else if (info.type === ATOMIC_REFERENCE) info.memoryProperty = 'atomicReference';
    else if (info.type === ATOMIC_REFERENCE_ARRAY && slot(HOST_STATE_ATOMIC_ARRAY)) info.memoryProperty = 'atomicArray';
    else if (info.type === ENUM && linker.r32(info.address + CLASS_INSTANCE_SIZE) === 24) info.memoryProperty = 'enumOrdinal';   // laid out as a class: its payload
    else if (info.type === THREAD_LOCAL && slot(HOST_STATE_THREAD_LOCAL)) { info.memoryProperty = 'threadLocal'; info.threadLocalRecord = true; }
    else if (parent?.threadLocalRecord && !info.isInterface) info.threadLocalRecord = true;
    else if (UPDATER_CLASSES.has(info.type) && slot(HOST_STATE_UPDATERS + 4 * UPDATER_CLASSES.get(info.type))) info.memoryProperty = 'updater';
    else if (info.type === RANDOM && slot(HOST_STATE_RANDOM)) info.memoryProperty = 'random';
    else if (info.type === STRING_BUILDER && slot(HOST_STATE_STRING_BUILDER)) { info.memoryProperty = 'stringBuilder'; linker.sbAppendObjHelper = linker.r32(hostState + HOST_STATE_SB_APPEND_OBJ_HELPER); }
    else if (info.type === STRING_BUFFER && slot(HOST_STATE_STRING_BUFFER)) { info.memoryProperty = 'stringBuilder'; }
    else if (info.type === PAINT && flags & CLASS_PAINT_RECORD) {
      info.paintRecord = true;
      if (info.fields.size === 0) info.fields = new Map();
      info.fields.set('mBidiFlags:I', { owner: info, static: false, offset: PAINT_RECORD.bidiFlags, type: 'I', key: `${PAINT}->mBidiFlags:I` });
    } else if (parent?.paintRecord) info.paintRecord = true;
    else if (info.type === CANVAS && flags & CLASS_CANVAS_RECORD) info.canvasRecord = true;
    else if (parent?.canvasRecord) info.canvasRecord = true;
  };

  // (9) a class with DEX code below Paint/Canvas/ThreadLocal/Enum: direct callback on Linker instead of a monkey-patched wrapper closure.
  const PAINT_METHODS = new Set(PAINT_NATIVES), CANVAS_METHODS = new Set(CANVAS_NATIVES), CANVAS_HARDWARE_METHOD = 'isHardwareAccelerated()Z';
  const declaresMethod = (info, nameSig) => {
    const cls = info.cls;
    if (cls !== null) return cls.hasMethod ? cls.hasMethod(nameSig) : cls.methods.has(nameSig);
    return info.methods.has(nameSig);
  };
  const declaresAny = (info, set, exclude = null) => {
    const cls = info.cls;
    if (cls !== null) {
      if (cls.hasAnyMethod) return cls.hasAnyMethod(set, exclude);
      for (const ns of cls.methods.keys()) if (ns !== exclude && set.has(ns)) return true;
      return false;
    }
    for (const nameSig of info.methods.keys()) if (nameSig !== exclude && set.has(nameSig)) return true;
    return false;
  };
  linker.onDexClass = function (info) {
    if (info.isInterface) return;
    const parent = info.superInfo;
    if (parent === null) return;
    if (!this.enumOrdinalDeclared) {
      for (let c = parent; c; c = c.superInfo) if (c.type === ENUM) {
        if (declaresMethod(info, ENUM_ORDINAL_METHOD) || declaresMethod(info, 'name()Ljava/lang/String;')) {
          this.enumOrdinalDeclared = true; this.w32(hostState + HOST_STATE_ENUM, 0);
        }
        break;
      }
    }
    if (parent.paintRecord) {
      info.paintRecord = true;
      if (!declaresAny(info, PAINT_METHODS) && (this.r32(parent.address + CLASS_FLAGS) & CLASS_PAINT_RECORD)) this.w32(info.address + CLASS_FLAGS, this.r32(info.address + CLASS_FLAGS) | CLASS_PAINT_RECORD);
    }
    if (parent.canvasRecord) {   // (10) the same rule below Canvas
      info.canvasRecord = true;
      const declares = declaresAny(info, CANVAS_METHODS, CANVAS_HARDWARE_METHOD);
      const inherited = this.r32(parent.address + CLASS_FLAGS);
      const flags = (declares ? 0 : inherited & CLASS_CANVAS_RECORD) | (declaresMethod(info, CANVAS_HARDWARE_METHOD) ? 0 : inherited & CLASS_CANVAS_HARDWARE);
      if (flags) this.w32(info.address + CLASS_FLAGS, this.r32(info.address + CLASS_FLAGS) | flags);
    }
    if (parent.threadLocalRecord) {
      info.threadLocalRecord = true;
      if (!declaresAny(info, THREAD_LOCAL_METHODS) && (this.r32(parent.address + CLASS_FLAGS) & CLASS_THREAD_LOCAL_RECORD)) this.w32(info.address + CLASS_FLAGS, this.r32(info.address + CLASS_FLAGS) | CLASS_THREAD_LOCAL_RECORD);
    }
  };

  // (8) + (10): single buildVtable wrapper — avoids extra closure and skips LAB_HELPERS scan for the >99.9% of DEX classes without a lab helper.
  const buildVtable = linker.buildVtable;
  const hasHelped = typeof runtime.hasHelpedDexClass === 'function';
  const checkHelped = typeof runtime.helpedDexMethod === 'function';
  linker.buildVtable = function (info) {
    buildVtable.call(this, info);
    let host = info.superInfo; while (host && host.cls) host = host.superInfo;
    if (host && host.type !== OBJECT) {
      const vt = info.vtable;
      for (let slot = 0; slot < vt.length; slot++) {
        const mi = vt[slot];
        if (mi.owner.isInterface && !mi.hasCode && !mi.hostDispatch) {
          if (info.superInfo && info.vtable === info.superInfo.vtable) info.vtable = info.vtable.slice();
          info.vtable[slot] = dispatchRecord(host, mi.name, mi.nameSig.slice(mi.name.length));
        }
      }
    }
    if (info.cls && !info.isInterface && checkHelped && (!hasHelped || runtime.hasHelpedDexClass(info.type))) {
      const vt = info.vtable;
      for (let slot = 0; slot < vt.length; slot++) {
        const mi = vt[slot];
        if (mi.owner === info && !mi.hostDispatch && runtime.helpedDexMethod(info.type, mi.name, mi.nameSig.slice(mi.name.length))) {
          if (info.superInfo && info.vtable === info.superInfo.vtable) info.vtable = info.vtable.slice();
          setInfoMethod(info, mi.nameSig, mi);
          info.vtable[slot] = dispatchRecord(info, mi.name, mi.nameSig.slice(mi.name.length), { slot });
        }
      }
    }
  };

  // (6) a static, direct or super call the class chain does not answer: a host-call record of the referenced class (no slot), served by APKRuntime.dispatch with the site's reference
  const callRecord = (info, reference, isStatic) => {
    const nameSig = reference.name + reference.signature, table = info.hostCalls ??= new Map(), known = table.get(nameSig); if (known) return known;
    const parameters = methodReference(reference.name, reference.signature).parameters;
    const mi = linker.newMethod(info, reference.name, reference.signature, { kind: METHOD_UNBOUND, parameters, flags: (isStatic ? M_STATIC : 0) | (reference.name === '<init>' ? M_CONSTRUCTOR : 0) | 8,
      accessFlags: (isStatic ? 0x8 : 0) | 0x101, registers: 0, ins: parameters.reduce((n, t) => n + (t === 'J' || t === 'D' ? 2 : 1), isStatic ? 0 : 1), hostCall: true });
    table.set(nameSig, mi); return mi;
  };

  // (2), (3), (4), (6): what the linker's own resolution refuses as a gap of the core (UNRESOLVED). Installed as a direct fallback callback (zero wrapper overhead on the normal path).
  linker.hostFallback = true;
  linker.hostFallbackResolve = function (mi, what, entry, eKind, eIndex, dex, at) {
    if (!mi.dex && !mi.def) return UNRESOLVED;
    const refused = this.error;
    try {
      let a = 0, b = 0, cacheable = typeof entry === 'number';
      switch (eKind) {
        case K_VIRTUAL: {
          const reference = dex.method(eIndex), info = this.classOf(reference.owner);
          if (!info.vtableBuilt) this.ensureVtable(info);
          if (info.vmap.has(reference.name + reference.signature)) return UNRESOLVED;
          a = dispatchRecord(info, reference.name, reference.signature).address; b = NO_SLOT; break;
        }
        case K_INTERFACE: {
          const reference = dex.method(eIndex), info = this.classOf(reference.owner);
          if (!info.vtableBuilt) this.ensureVtable(info);
          a = dispatchRecord(info, reference.name, reference.signature, { isInterface: true }).address; break;
        }
        case K_STATIC: case K_DIRECT: case K_SUPER: {   // (6): e.g. a SHIM bridge of a framework class whose DEX lacks the method (APKRuntime.resolveInvoke's deferred bridge)
          const reference = dex.method(eIndex), info = this.classOf(reference.owner);
          a = callRecord(info, reference, eKind === K_STATIC).address;
          if (eKind === K_SUPER) cacheable = false;
          break;
        }
        case K_IFIELD: {   // a field of a class the lab models in JavaScript: the record's `fields` map, as the JavaScript VM keeps it (vmcore/host.h HOST_FIELD)
          const reference = dex.field(eIndex), info = this.classOf(reference.owner);
          if (this.appCode(info)) { this.error = refused ?? `${mi.key} constant ${what}: no field ${reference.owner}->${reference.name}:${reference.type}`; return UNRESOLVED; }
          a = HOST_FIELD; break;
        }
        case K_NEW: {
          const type = dex.typeAt(eIndex), info = this.classOf(type);
          if (info.cls || info.isInterface || type[0] === '[') { this.error = refused ?? `${mi.key} constant ${what}: new-instance of ${type}`; return UNRESOLVED; }
          if (runtime.allocatable(type) === false) throw new Error(`the JavaScript VM cannot allocate ${type} either (APKRuntime.allocatable)`);
          a = info.address; break;
        }
        case K_SFIELD: {
          cacheable = false;   // never prefill host-modelled statics so an sput always runs the check below
          const reference = dex.field(eIndex);
          const units = new Uint16Array(this.memory.buffer, this.r32(mi.address), mi.original.length);
          for (let pc = 0; pc < units.length; pc += instructionUnits(units, pc))
            if ((units[pc] & 255) >= 0x67 && (units[pc] & 255) <= 0x6d && units[pc + 1] === what) throw new Error(`sput to ${reference.owner}->${reference.name}, a static no DEX class declares (the JavaScript VM refuses it)`);
          const slot = this.alloc(8);
          staticValue(reference, slot);
          if (reference.type[0] === 'L' || reference.type[0] === '[') this.staticRoots.push(slot);
          a = slot; break;
        }
        default: return UNRESOLVED;
      }
      const au = a >>> 0, bu = b >>> 0;
      if (cacheable) this.cacheConstant(dex, entry, au, bu);
      const u32 = this.u32;
      u32[(at + 4) >>> 2] = bu;
      if (this.unsharedMemory) u32[at >>> 2] = au;
      else Atomics.store(u32, at >>> 2, au);
      this.error = null;
      return 0;
    } catch (error) {
      this.error = `${refused ?? `${mi.key} constant ${what}`}; host linking: ${error?.message ?? error}`;
      return UNRESOLVED;
    }
  };
}
