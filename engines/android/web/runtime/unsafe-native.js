import { APKError } from './apk-error.js?v=c69b9d5d6e0e';

// The VM's raw-memory model and the natives that expose it to the original libcore classes:
//   sun.misc.Unsafe / jdk.internal.misc.Unsafe     (get/put/compareAndSwap on (Object, offset) and on native addresses)
//   libcore.io.Memory                                (peek/poke/memmove behind DirectByteBuffer and ByteBuffer views)
//   java.nio.Bits.copy{From,To}*Array                (bulk typed copies behind the Buffer family)
//   sun.reflect.Reflection.getCallerClass            (caller-sensitive checks such as Unsafe.getUnsafe)
//
// Three kinds of memory exist, as on ART:
//   * Java arrays. Their byte image is the little-endian concatenation of the elements, with ART's layout constants: data starts at offset 12 (16 for long[]/double[]),
//     index scale = element size. Reads and writes of any width at any offset are served from the elements, so Unsafe.getLong(byte[], off) works like on a device.
//   * Plain objects. Field offsets are small stable integers handed out per field (Field.getOffset(), Unsafe.objectFieldOffset) and resolved back to the field slot.
//   * Native memory: the process's native heap (Unsafe.allocateMemory, ByteBuffer.allocateDirect, FileChannel.map) plus the address ranges of non-movable arrays (VMRuntime.addressOf).
//     The heap is the app's native process when it has one, as on a device, where all of these are ordinary native memory that any native code reads and writes at the same
//     address: the ARM64 process's malloc / mmap (src/arm64/), else the lab's wasm32 libraries' malloc (src/native-linker.js), else a lab arena. The VM never exposes host pointers.
const ARRAY_BASE = { '[Z': 12, '[B': 12, '[C': 12, '[S': 12, '[I': 12, '[F': 12, '[J': 16, '[D': 16 };
const ELEMENT_SIZE = { Z: 1, B: 1, C: 2, S: 2, I: 4, F: 4, J: 8, D: 8 };
const REFERENCE_BASE = 12, REFERENCE_SIZE = 4;
// The native address space, as one process's: every range is fixed and disjoint, so an address names one memory whichever side made it and however much each grows.
//   [0, 4 GiB)                     the wasm32 libraries' linear memory (src/native-linker.js): a wasm32 pointer is its own address
//   [4 GiB, 16 GiB)                pinned (non-movable) Java arrays (VMRuntime.addressOf)
//   [16 GiB, 32 GiB)               the arena (Unsafe.allocateMemory)
//   [ARM64_WINDOW, ARM64_WINDOW_LIMIT)  the ARM64 process's memory (src/arm64/): the process itself runs at these addresses (its libraries, heap and stacks are mapped
//                                  there, as a device's mmap regions are), so the pointers its code hands to Java (a jlong, a direct ByteBuffer) are already in the window
const WASM_LIMIT = 0x100000000n;
const ARENA_BASE = 0x400000000n, ARENA_LIMIT = 0x7ffffff00n, PAGE = 4096;
export const ARM64_WINDOW = 0x7000000000n, ARM64_WINDOW_LIMIT = ARM64_WINDOW + 0x400000000n;   // 16 GiB from 448 GiB, the largest address space src/arm64/memory.js reserves
const fieldView = new DataView(new ArrayBuffer(8));
const fail = (message, kind = 'unsafe-boundary') => { throw new APKError(message, { kind }); };

function state(runtime) {
  if (!runtime.nativeMemory) {
    runtime.nativeMemory = { arena: new Uint8Array(1 << 16), top: 0, blocks: new Map(), free: [], offsets: new Map(), fieldAt: new Map(), nextOffset: 16 };
  }
  return runtime.nativeMemory;
}

// ---- array byte image -------------------------------------------------------------------------------------------------------------------------------
const elementOf = type => type.slice(1);
const baseOffset = type => ARRAY_BASE[type] ?? REFERENCE_BASE;
const indexScale = type => ELEMENT_SIZE[elementOf(type)] ?? REFERENCE_SIZE;

/** Element value -> its little-endian bytes (written into `out` at `at`). */
function encode(component, value, out, at) {
  switch (component) {
    case 'Z': case 'B': out[at] = Number(value) & 0xff; break;
    case 'C': case 'S': out[at] = Number(value) & 0xff; out[at + 1] = (Number(value) >> 8) & 0xff; break;
    case 'I': case 'F': { const v = Number(value) | 0; out[at] = v & 0xff; out[at + 1] = (v >> 8) & 0xff; out[at + 2] = (v >> 16) & 0xff; out[at + 3] = (v >>> 24) & 0xff; break; }
    default: { let v = BigInt.asUintN(64, BigInt(value)); for (let i = 0; i < 8; i++) { out[at + i] = Number(v & 0xffn); v >>= 8n; } }
  }
}
function decode(component, bytes, at) {
  switch (component) {
    case 'Z': return bytes[at] ? 1 : 0;
    case 'B': return (bytes[at] << 24) >> 24;
    case 'C': return bytes[at] | (bytes[at + 1] << 8);
    case 'S': return ((bytes[at] | (bytes[at + 1] << 8)) << 16) >> 16;
    case 'I': case 'F': return bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16) | (bytes[at + 3] << 24);
    default: { let v = 0n; for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(bytes[at + i]); return BigInt.asIntN(64, v); }
  }
}
function arrayInfo(runtime, array) {
  const object = runtime.array(array), type = object.type, component = elementOf(type);
  if (!(component in ELEMENT_SIZE)) return { object, type, component: null };
  return { object, type, component, size: ELEMENT_SIZE[component], base: baseOffset(type) };
}
function readArray(info, offset, count) {
  const out = new Uint8Array(count);
  if (info.component === 'B') { const cells = info.object.cells, at = offset - info.base; if (ArrayBuffer.isView(cells)) out.set(new Uint8Array(cells.buffer, cells.byteOffset + at, count)); else for (let i = 0; i < count; i++) out[i] = cells[at + i] & 0xff; return out; }
  const first = Math.floor((offset - info.base) / info.size), last = Math.floor((offset - info.base + count - 1) / info.size), image = new Uint8Array((last - first + 1) * info.size);
  for (let i = first; i <= last; i++) encode(info.component, info.object.elements[i], image, (i - first) * info.size);
  out.set(image.subarray(offset - info.base - first * info.size, offset - info.base - first * info.size + count)); return out;
}
function writeArray(info, offset, bytes) {
  if (info.component === 'B') { const cells = info.object.cells, at = offset - info.base; if (ArrayBuffer.isView(cells)) cells.set(bytes, at); else for (let i = 0; i < bytes.length; i++) cells[at + i] = (bytes[i] << 24) >> 24; return; }
  const first = Math.floor((offset - info.base) / info.size), last = Math.floor((offset - info.base + bytes.length - 1) / info.size), image = new Uint8Array((last - first + 1) * info.size);
  for (let i = first; i <= last; i++) encode(info.component, info.object.elements[i], image, (i - first) * info.size);
  image.set(bytes, offset - info.base - first * info.size);
  for (let i = first; i <= last; i++) info.object.elements[i] = decode(info.component, image, (i - first) * info.size);
}
function checkRange(runtime, info, offset, count) {
  const end = info.base + info.object.elements.length * info.size;
  if (offset < info.base || offset + count > end) runtime.throwJava('Ljava/lang/ArrayIndexOutOfBoundsException;', `Unsafe array access at offset ${offset} (+${count}) outside [${info.base}, ${end})`);
}

// ---- native addresses (arena + pinned arrays) -------------------------------------------------------------------------------------------------------
function arenaGrow(memory, needed) {
  if (needed <= memory.arena.length) return;
  let size = memory.arena.length; while (size < needed) size *= 2;
  if (size > 512 * 1024 * 1024) fail('Native memory arena limit (512 MiB) exceeded', 'native-memory-exhausted');
  const grown = new Uint8Array(size); grown.set(memory.arena); memory.arena = grown;
}
/**
 * The native heap of the app's process (registerNativeHeap): the ARM64 process's (started on first use when the app has arm64-v8a libraries), else the wasm32 libraries' process
 * once it exists, else null (the arena).
 */
function nativeHeap(runtime) {
  const memory = state(runtime);
  if (!memory.heaps?.arm64) runtime.arm64?.startProcess?.();   // the app's native process exists from its start on a device
  return memory.heaps?.arm64 ?? memory.heaps?.wasm32 ?? null;
}
const heapOf = (runtime, address) => { const heaps = state(runtime).heaps; if (!heaps) return null; for (const heap of [heaps.arm64, heaps.wasm32]) if (heap?.owns(address)) return heap; return null; };
/** Registers a native process's heap: { kind, malloc(bytes) -> address, free(address), map(bytes, name) -> address, unmap(address, bytes), owns(address) } (src/arm64/glue.js, src/jni-host.js). */
export function registerNativeHeap(runtime, heap) { (state(runtime).heaps ??= {})[heap.kind] = heap; }
/** Where the process's native memory is: 'arm64', 'wasm32' or 'arena' (direct buffers follow it, src/jni-host.js). */
export function nativeHeapKind(runtime) { return nativeHeap(runtime)?.kind ?? 'arena'; }
function allocateNative(runtime, bytes, { name = null } = {}) {
  const memory = state(runtime), size = Number(bytes);
  if (!Number.isSafeInteger(size) || size < 0) runtime.throwJava('Ljava/lang/IllegalArgumentException;', `Unsafe.allocateMemory(${bytes})`);
  const heap = nativeHeap(runtime);
  if (heap) { const address = name !== null ? heap.map(Math.max(1, size), name) : heap.malloc(Math.max(1, size)); if (!address) runtime.throwJava('Ljava/lang/OutOfMemoryError;', `native allocation of ${size} bytes failed`); return BigInt(address); }
  const rounded = Math.max(16, (size + 15) & ~15);
  let start = null;
  const reuse = memory.free.findIndex(block => block.size >= rounded && block.size <= rounded * 2);
  if (reuse >= 0) { start = memory.free[reuse].start; memory.free.splice(reuse, 1); memory.arena.fill(0, start, start + rounded); }
  else { start = memory.top; memory.top += rounded; arenaGrow(memory, memory.top); }
  memory.blocks.set(start, rounded); return ARENA_BASE + BigInt(start);
}
function freeNative(runtime, address, { length = null } = {}) {
  { const heap = heapOf(runtime, Number(address)); if (heap) { if (length !== null) heap.unmap(Number(address), length); else heap.free(Number(address)); return; } }
  const memory = state(runtime), start = Number(BigInt(address) - ARENA_BASE);
  if (!memory.blocks.has(start)) { if (address === 0n) return; fail(`Unsafe.freeMemory of an address that is not a live allocation: ${address}`, 'native-memory-invalid-free'); }
  memory.free.push({ start, size: memory.blocks.get(start) }); memory.blocks.delete(start);
}
/** Resolves a native address to {array info, byte offset in its image} or an arena slice. */
function locate(runtime, address, count) {
  address = BigInt.asIntN(64, address);
  if (address >= ARENA_BASE && address < ARENA_LIMIT) {
    const memory = state(runtime), at = Number(address - ARENA_BASE);
    if (at + count > memory.arena.length) fail(`Native access beyond the arena: ${address} (+${count})`, 'native-memory-fault');
    return { arena: memory, at };
  }
  const arm64 = runtime.nativeMemory?.arm64;
  if (address >= ARM64_WINDOW && address < ARM64_WINDOW_LIMIT) {   // the ARM64 process's memory (a pointer its code returned, a direct ByteBuffer its JNI created): a live view, it grows as the process maps more
    if (!arm64) fail(`Native memory fault: address 0x${address.toString(16)} is in the ARM64 process's range and no ARM64 process runs`, 'native-memory-fault');
    if (!arm64.contains(Number(address), count)) fail(`Native access outside the ARM64 process memory: 0x${address.toString(16)} (+${count})`, 'native-memory-fault');
    return { wasm: arm64, at: Number(address - ARM64_WINDOW) };
  }
  const wasm = runtime.nativeMemory?.wasm;
  if (wasm && address > 0n && address < WASM_LIMIT) {   // the process's wasm linear memory (NewDirectByteBuffer): live view of whatever the memory is now, so memory.grow never leaves a stale buffer
    const at = Number(address);
    if (at + count > wasm.buffer.byteLength) fail(`Native access beyond the wasm memory: 0x${address.toString(16)} (+${count})`, 'native-memory-fault');
    return { wasm, at };
  }
  const range = runtime.nativeAddressRange(address);
  if (!range) fail(`Native memory fault: address 0x${address.toString(16)} is not mapped`, 'native-memory-fault');
  const info = arrayInfo(runtime, range.value), offset = Number(address - range.base) + info.base;
  checkRange(runtime, info, offset, count); return { info, offset };
}
function readNative(runtime, address, count) {
  const spot = locate(runtime, address, count);
  if (spot.wasm) return new Uint8Array(spot.wasm.buffer).slice(spot.at, spot.at + count);
  return spot.arena ? spot.arena.arena.slice(spot.at, spot.at + count) : readArray(spot.info, spot.offset, count);
}
function writeNative(runtime, address, bytes) {
  const spot = locate(runtime, address, bytes.length);
  if (spot.wasm) new Uint8Array(spot.wasm.buffer).set(bytes, spot.at);
  else if (spot.arena) spot.arena.arena.set(bytes, spot.at); else writeArray(spot.info, spot.offset, bytes);
}

// ---- object fields --------------------------------------------------------------------------------------------------------------------------------
/** Registers the process's wasm linear memory as native memory: addresses below 4 GiB then read and write it directly (direct ByteBuffers made by JNI NewDirectByteBuffer). */
export function registerWasmMemory(runtime, memory) { state(runtime).wasm = memory; }
/** Registers the ARM64 process's memory (src/arm64/memory.js, placed at ARM64_WINDOW): addresses in the window then read and write it directly. */
export function registerArm64Memory(runtime, memory) {
  if (BigInt(memory.base) !== ARM64_WINDOW) fail(`The ARM64 process memory starts at 0x${memory.base.toString(16)}, not at its window 0x${ARM64_WINDOW.toString(16)}`, 'internal');
  state(runtime).arm64 = memory;
}
/** Reads `count` bytes at a native address (arena or pinned array); used by natives that take a raw address, e.g. CRC32.updateByteBuffer. */
export function readNativeBytes(runtime, address, count) { return readNative(runtime, BigInt(address), count); }
/** Writes bytes at a native address (arena or pinned array); the counterpart of readNativeBytes for natives that fill a direct buffer. */
export function writeNativeBytes(runtime, address, bytes) { writeNative(runtime, BigInt(address), bytes); }
/** Allocates / frees a block of the process's native memory (as Unsafe.allocateMemory / freeMemory) for natives that hand a raw address to Java. `name`: a file mapping
 *  (FileChannel.map), page-aligned and listed under that name in /proc/self/maps; its free passes `length`. */
export function allocateNativeBlock(runtime, bytes, options) { return allocateNative(runtime, bytes, options); }
export function freeNativeBlock(runtime, address, options) { freeNative(runtime, address, options); }
export function fieldOffset(runtime, key) {
  const memory = state(runtime);
  let offset = memory.offsets.get(key);
  if (offset === undefined) { offset = memory.nextOffset; memory.nextOffset += 8; memory.offsets.set(key, offset); memory.fieldAt.set(offset, key); runtime.wasm?.registerUnsafeField?.(offset, key); }
  return offset;
}
function fieldKey(runtime, offset) {
  const key = state(runtime).fieldAt.get(Number(offset));
  if (!key) runtime.throwJava('Ljava/lang/IllegalArgumentException;', `Unsafe: offset ${offset} does not name an instance field`);
  return key;
}

// ---- Unsafe ---------------------------------------------------------------------------------------------------------------------------------------
const KINDS = [['Boolean', 'Z', 1], ['Byte', 'B', 1], ['Char', 'C', 2], ['Short', 'S', 2], ['Int', 'I', 4], ['Long', 'J', 8], ['Float', 'F', 4], ['Double', 'D', 8]];

function access(runtime, object, offset, component, size) {
  if (object === null || object === 0) return { native: true, address: BigInt(offset) };
  const target = runtime.object(object);
  if (target.elements) {
    const info = arrayInfo(runtime, object); if (info.component === null) fail('Unsafe primitive access to a reference array is not supported', 'unsafe-reference-array');
    checkRange(runtime, info, Number(offset), size); return { info, offset: Number(offset) };
  }
  return { field: fieldKey(runtime, offset), fields: target.fields, object: target };
}
function getValue(runtime, object, offset, component) {
  const size = ELEMENT_SIZE[component], spot = access(runtime, object, offset, component, size);
  if (spot.field) { const value = spot.fields.get(spot.field); return value === undefined ? (component === 'J' || component === 'D' ? 0n : 0) : value; }
  const bytes = spot.native ? readNative(runtime, spot.address, size) : readArray(spot.info, spot.offset, size);
  return decode(component, bytes, 0);
}
function putValue(runtime, object, offset, component, value) {
  const size = ELEMENT_SIZE[component], spot = access(runtime, object, offset, component, size);
  if (spot.field) { runtime.storeField(spot.fields, spot.field, value); return; }
  const bytes = new Uint8Array(size); encode(component, value, bytes, 0);
  if (spot.native) writeNative(runtime, spot.address, bytes); else writeArray(spot.info, spot.offset, bytes);
}
// Reference slots: an element of a reference array (record.cells is a plain Array of references; element i is at byte offset REFERENCE_BASE + i * REFERENCE_SIZE, the values
// arrayBaseOffset/arrayIndexScale report for any Object[] type) or an object field. These sit on the hottest path of the original ConcurrentHashMap (tabAt/casTabAt/setTabAt on
// every get and put), so they resolve the slot directly instead of building accessor objects.
function referenceIndex(runtime, target, offset) {
  if (ARRAY_BASE[target.type] !== undefined) fail('Unsafe reference access to a primitive array is not supported', 'unsafe-primitive-array');
  const at = Number(offset) - REFERENCE_BASE, index = at >> 2;
  if (at < 0 || (at & 3) !== 0 || index >= target.cells.length) runtime.throwJava('Ljava/lang/ArrayIndexOutOfBoundsException;', `Unsafe object-array access at offset ${offset}`);
  return index;
}
function getReference(runtime, object, offset) {
  const target = runtime.object(object);
  if (target.cells !== undefined) return target.cells[referenceIndex(runtime, target, offset)];
  return target.fields.get(fieldKey(runtime, offset)) ?? null;
}
function putReference(runtime, object, offset, value) {
  const target = runtime.object(object);
  if (target.cells !== undefined) { const index = referenceIndex(runtime, target, offset); runtime.checkArrayValue(target, value); target.cells[index] = value; return; }
  runtime.storeField(target.fields, fieldKey(runtime, offset), value);
}
const sameReference = (a, b) => a === b || (a !== null && b !== null && typeof a === 'object' && typeof b === 'object' && a.ref !== undefined && a.ref === b.ref) || ((a === null || a === 0) && (b === null || b === 0));

export function createUnsafeNativeBindings() {
  const bindings = new Map(), add = (owner, signature, callback) => bindings.set(`${owner}->${signature}`, callback);
  for (const owner of ['Lsun/misc/Unsafe;', 'Ljdk/internal/misc/Unsafe;']) {
    // static helpers behind arrayBaseOffset/arrayIndexScale
    add(owner, 'getArrayBaseOffsetForComponentType(Ljava/lang/Class;)I', (runtime, [component]) => baseOffset('[' + (runtime.object(component).classType ?? 'L')));
    add(owner, 'getArrayIndexScaleForComponentType(Ljava/lang/Class;)I', (runtime, [component]) => indexScale('[' + (runtime.object(component).classType ?? 'L')));
    for (const [name, component] of KINDS) {
      const wide = component === 'J' || component === 'D';
      for (const suffix of ['', 'Volatile']) {
        if (component === 'Z' && suffix) continue;
        add(owner, `get${name}${suffix}(Ljava/lang/Object;J)${component}`, (runtime, [, object, offset]) => getValue(runtime, object, offset, component));
        add(owner, `put${name}${suffix}(Ljava/lang/Object;J${component})V`, (runtime, [, object, offset, value]) => { putValue(runtime, object, offset, component, value); });
      }
      add(owner, `get${name}(J)${component}`, (runtime, [, address]) => getValue(runtime, null, address, component));
      add(owner, `put${name}(J${component})V`, (runtime, [, address, value]) => { putValue(runtime, null, address, component, value); });
      void wide;
    }
    for (const [name, component] of [['Int', 'I'], ['Long', 'J']]) add(owner, `putOrdered${name}(Ljava/lang/Object;J${component})V`, (runtime, [, object, offset, value]) => { putValue(runtime, object, offset, component, value); });
    add(owner, 'putOrderedObject(Ljava/lang/Object;JLjava/lang/Object;)V', (runtime, [, object, offset, value]) => { putReference(runtime, object, offset, value); });
    add(owner, 'getObject(Ljava/lang/Object;J)Ljava/lang/Object;', (runtime, [, object, offset]) => getReference(runtime, object, offset));
    add(owner, 'getObjectVolatile(Ljava/lang/Object;J)Ljava/lang/Object;', (runtime, [, object, offset]) => getReference(runtime, object, offset));
    add(owner, 'putObject(Ljava/lang/Object;JLjava/lang/Object;)V', (runtime, [, object, offset, value]) => { putReference(runtime, object, offset, value); });
    add(owner, 'putObjectVolatile(Ljava/lang/Object;JLjava/lang/Object;)V', (runtime, [, object, offset, value]) => { putReference(runtime, object, offset, value); });
    const cas = (name, component) => (runtime, [, object, offset, expected, value]) => {
      const current = getValue(runtime, object, offset, component); if (current !== (component === 'J' ? BigInt.asIntN(64, expected) : expected)) return 0;
      putValue(runtime, object, offset, component, value); return 1;
    };
    add(owner, 'compareAndSwapInt(Ljava/lang/Object;JII)Z', cas('Int', 'I')); add(owner, 'compareAndSwapLong(Ljava/lang/Object;JJJ)Z', cas('Long', 'J'));
    add(owner, 'compareAndSetInt(Ljava/lang/Object;JII)Z', cas('Int', 'I')); add(owner, 'compareAndSetLong(Ljava/lang/Object;JJJ)Z', cas('Long', 'J'));
    // One green thread runs at a time and a native is never preempted, so compare-then-store is atomic; the comparison is reference identity (null and the 0 of a null register are the same).
    const casObject = (runtime, [, object, offset, expected, value]) => {
      if (!sameReference(getReference(runtime, object, offset), expected)) return 0;
      putReference(runtime, object, offset, value); return 1;
    };
    add(owner, 'compareAndSwapObject(Ljava/lang/Object;JLjava/lang/Object;Ljava/lang/Object;)Z', casObject); add(owner, 'compareAndSetObject(Ljava/lang/Object;JLjava/lang/Object;Ljava/lang/Object;)Z', casObject);
    add(owner, 'allocateInstance(Ljava/lang/Class;)Ljava/lang/Object;', (runtime, [, cls]) => runtime.allocate(runtime.object(cls).classType));
    add(owner, 'addressSize()I', () => 4); add(owner, 'pageSize()I', () => PAGE);
    add(owner, 'allocateMemory(J)J', (runtime, [, bytes]) => allocateNative(runtime, bytes));
    add(owner, 'freeMemory(J)V', (runtime, [, address]) => { freeNative(runtime, address); });
    add(owner, 'setMemory(JJB)V', (runtime, [, address, bytes, value]) => { writeNative(runtime, address, new Uint8Array(Number(bytes)).fill(value & 0xff)); });
    for (const fence of ['loadFence', 'storeFence', 'fullFence']) add(owner, `${fence}()V`, () => {}); // one thread of execution at a time: every access is already ordered
    if (owner === 'Ljdk/internal/misc/Unsafe;') add(owner, 'copyMemory0(Ljava/lang/Object;JLjava/lang/Object;JJ)V', (runtime, [, srcBase, srcOffset, dstBase, dstOffset, bytes]) => {
      const count = Number(bytes), data = srcBase === null ? readNative(runtime, BigInt(srcOffset), count) : readArray(access(runtime, srcBase, srcOffset, 'B', count).info, Number(srcOffset), count);
      if (dstBase === null) writeNative(runtime, BigInt(dstOffset), data); else writeArray(access(runtime, dstBase, dstOffset, 'B', count).info, Number(dstOffset), data);
    });
    else add(owner, 'copyMemory(JJJ)V', (runtime, [, src, dst, bytes]) => { writeNative(runtime, dst, readNative(runtime, src, Number(bytes))); });
  }

  // ---- libcore.io.Memory
  const MEMORY = 'Llibcore/io/Memory;';
  add(MEMORY, 'peekByte(J)B', (runtime, [address]) => decode('B', readNative(runtime, address, 1), 0));
  add(MEMORY, 'pokeByte(JB)V', (runtime, [address, value]) => { writeNative(runtime, address, Uint8Array.of(value & 0xff)); });
  add(MEMORY, 'peekShortNative(J)S', (runtime, [address]) => decode('S', readNative(runtime, address, 2), 0));
  add(MEMORY, 'peekIntNative(J)I', (runtime, [address]) => decode('I', readNative(runtime, address, 4), 0));
  add(MEMORY, 'peekLongNative(J)J', (runtime, [address]) => decode('J', readNative(runtime, address, 8), 0));
  add(MEMORY, 'pokeShortNative(JS)V', (runtime, [address, value]) => { const b = new Uint8Array(2); encode('S', value, b, 0); writeNative(runtime, address, b); });
  add(MEMORY, 'pokeIntNative(JI)V', (runtime, [address, value]) => { const b = new Uint8Array(4); encode('I', value, b, 0); writeNative(runtime, address, b); });
  add(MEMORY, 'pokeLongNative(JJ)V', (runtime, [address, value]) => { const b = new Uint8Array(8); encode('J', value, b, 0); writeNative(runtime, address, b); });
  add(MEMORY, 'peekByteArray(J[BII)V', (runtime, [address, dst, offset, count]) => {
    const info = arrayInfo(runtime, dst), bytes = readNative(runtime, address, count); checkRange(runtime, info, info.base + offset, count); writeArray(info, info.base + offset, bytes);
  });
  add(MEMORY, 'pokeByteArray(J[BII)V', (runtime, [address, src, offset, count]) => {
    const info = arrayInfo(runtime, src); checkRange(runtime, info, info.base + offset, count); writeNative(runtime, address, readArray(info, info.base + offset, count));
  });
  const swapElements = (bytes, size) => { for (let i = 0; i < bytes.length; i += size) bytes.subarray(i, i + size).reverse(); return bytes; };
  for (const [name, component, array] of [['Char', 'C', '[C'], ['Double', 'D', '[D'], ['Float', 'F', '[F'], ['Int', 'I', '[I'], ['Long', 'J', '[J'], ['Short', 'S', '[S']]) {
    const size = ELEMENT_SIZE[component];
    add(MEMORY, `peek${name}Array(J${array}IIZ)V`, (runtime, [address, dst, offset, count, swap]) => {
      const info = arrayInfo(runtime, dst); let bytes = readNative(runtime, address, count * size); if (swap) swapElements(bytes, size);
      checkRange(runtime, info, info.base + offset * size, count * size); writeArray(info, info.base + offset * size, bytes);
    });
    add(MEMORY, `poke${name}Array(J${array}IIZ)V`, (runtime, [address, src, offset, count, swap]) => {
      const info = arrayInfo(runtime, src); checkRange(runtime, info, info.base + offset * size, count * size);
      const bytes = readArray(info, info.base + offset * size, count * size); if (swap) swapElements(bytes, size); writeNative(runtime, address, bytes);
    });
  }
  // memmove between any two array/native images (byte offsets measured from the start of the data)
  // Each side is a byte[] or a direct ByteBuffer (libcore_io_Memory.cpp ScopedBytes: the array's elements, else GetDirectBufferAddress of the buffer, whose address is its memory's)
  add(MEMORY, 'memmove(Ljava/lang/Object;ILjava/lang/Object;IJ)V', (runtime, [dst, dstOffset, src, srcOffset, byteCount]) => {
    const count = Number(byteCount), side = value => runtime.object(value).cells !== undefined ? { info: arrayInfo(runtime, value) } : { address: BigInt.asIntN(64, BigInt(runtime.object(value).fields.get('Ljava/nio/Buffer;->address:J') ?? 0n)) };
    const s = side(src), d = side(dst);
    if (s.info) checkRange(runtime, s.info, s.info.base + srcOffset, count); if (d.info) checkRange(runtime, d.info, d.info.base + dstOffset, count);
    const bytes = s.info ? readArray(s.info, s.info.base + srcOffset, count) : readNative(runtime, s.address + BigInt(srcOffset), count);
    if (d.info) writeArray(d.info, d.info.base + dstOffset, bytes); else writeNative(runtime, d.address + BigInt(dstOffset), bytes);
  });
  // libcore_io_Memory.cpp: the byte[] side's offset is in bytes, the other array's offset is an ELEMENT index (scaled by sizeofElements); byteCount is bytes on both sides.
  // (HeapByteBuffer.getUnchecked(pos, char[] dst, dstOffset, length) passes dstOffset in chars: a CharBuffer view's get(char[], off, len) with off > 0 lands at dst[off].)
  add(MEMORY, 'unsafeBulkGet(Ljava/lang/Object;II[BIIZ)V', (runtime, [dst, dstOffset, byteCount, src, srcOffset, sizeofElements, swap]) => {
    const s = arrayInfo(runtime, src), d = arrayInfo(runtime, dst), at = d.base + dstOffset * sizeofElements; checkRange(runtime, s, s.base + srcOffset, byteCount); checkRange(runtime, d, at, byteCount);
    const bytes = readArray(s, s.base + srcOffset, byteCount); if (swap) swapElements(bytes, sizeofElements); writeArray(d, at, bytes);
  });
  add(MEMORY, 'unsafeBulkPut([BIILjava/lang/Object;IIZ)V', (runtime, [dst, dstOffset, byteCount, src, srcOffset, sizeofElements, swap]) => {
    const s = arrayInfo(runtime, src), d = arrayInfo(runtime, dst), from = s.base + srcOffset * sizeofElements; checkRange(runtime, s, from, byteCount); checkRange(runtime, d, d.base + dstOffset, byteCount);
    const bytes = readArray(s, from, byteCount); if (swap) swapElements(bytes, sizeofElements); writeArray(d, d.base + dstOffset, bytes);
  });

  // ---- java.nio.Bits bulk copies: (array object, byte offset from the array object, native address, byte length)
  const BITS = 'Ljava/nio/Bits;';
  for (const [name, size] of [['Short', 2], ['Int', 4], ['Long', 8]]) {
    add(BITS, `copyFrom${name}Array(Ljava/lang/Object;JJJ)V`, (runtime, [src, srcPos, dstAddr, length]) => {
      const info = arrayInfo(runtime, src), count = Number(length); checkRange(runtime, info, Number(srcPos), count); writeNative(runtime, dstAddr, readArray(info, Number(srcPos), count));
    });
    add(BITS, `copyTo${name}Array(JLjava/lang/Object;JJ)V`, (runtime, [srcAddr, dst, dstPos, length]) => {
      const info = arrayInfo(runtime, dst), count = Number(length); checkRange(runtime, info, Number(dstPos), count); writeArray(info, Number(dstPos), readNative(runtime, srcAddr, count));
    });
    void size;
  }

  return bindings;
}
