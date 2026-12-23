// The Blocks runtime (libsystem_blocks: libclosure, open source, runtime.cpp) at the symbol boundary, following libclosure's algorithms and layouts:
// Block_layout { isa, int flags, int reserved, invoke, descriptor }, Block_descriptor_1 { reserved, size } then { copy, dispose } with BLOCK_HAS_COPY_DISPOSE,
// Block_byref { isa, forwarding, int flags, int size, keep, destroy }. Object fields are retained through _Block_retain_object (a no-op until libobjc sets the hooks
// with _Block_use_RR2, as on a device).
import { APKError } from '../engine/apk-error.js';
import { n, s32 } from './libc.js';

const BLOCK_DEALLOCATING = 0x1, REFCOUNT_MASK = 0xfffe, NEEDS_FREE = 1 << 24, HAS_COPY_DISPOSE = 1 << 25, IS_GC = 1 << 27, IS_GLOBAL = 1 << 28;
const FIELD_IS_OBJECT = 3, FIELD_IS_BLOCK = 7, FIELD_IS_BYREF = 8, FIELD_IS_WEAK = 16, BYREF_CALLER = 128;
const BYREF_NEEDS_FREE = 1 << 24, BYREF_HAS_COPY_DISPOSE = 1 << 25;

export function addBlocks(lib, data, ctx) {
  for (const name of ['_NSConcreteStackBlock', '_NSConcreteGlobalBlock', '_NSConcreteMallocBlock', '_NSConcreteAutoBlock', '_NSConcreteFinalizingBlock', '_NSConcreteWeakBlockVariable'])
    data[name] = p => { const a = p.malloc(256); p.memory.fill(a, 0, 256); (ctx.blockClasses ??= {})[name] = a; return a; };   // void *_NSConcrete...[32]: libobjc rewrites them into classes
  const cls = (p, name) => p.dyld.hle.get('/usr/lib/libSystem.B.dylib').lookup(name);
  const hooks = ctx.blockHooks = { retain: 0, release: 0 };
  const retainObject = (p, o) => { if (hooks.retain) p.call(hooks.retain, [o]); };
  const releaseObject = (p, o) => { if (hooks.release) p.call(hooks.release, [o]); };
  lib._Block_use_RR2 = (p, c) => { const cb = n(c, 0); hooks.retain = p.memory.readPtr(cb + 8); hooks.release = p.memory.readPtr(cb + 16); };   // Block_callbacks_RR { size, retain, release, destructInstance }
  const copy = (p, b) => {
    const mem = p.memory; if (!b) return 0;
    const flags = mem.readU32(b + 8);
    if (flags & NEEDS_FREE) { mem.writeU32(b + 8, (flags & ~REFCOUNT_MASK) | ((flags & REFCOUNT_MASK) + 2)); return b; }
    if (flags & IS_GLOBAL) return b;
    const desc = mem.readPtr(b + 24), size = mem.readPtr(desc + 8), r = p.malloc(size);
    mem.copyIn(r, mem.bytes(b, size).slice());
    mem.writeU32(r + 8, (flags & ~(REFCOUNT_MASK | BLOCK_DEALLOCATING)) | NEEDS_FREE | 2);
    mem.writePtr(r, cls(p, '_NSConcreteMallocBlock'));
    if (flags & HAS_COPY_DISPOSE) p.call(mem.readPtr(desc + 16), [r, b]);
    return r;
  };
  const release = (p, b) => {
    const mem = p.memory; if (!b) return;
    const flags = mem.readU32(b + 8); if (flags & IS_GLOBAL || !(flags & NEEDS_FREE)) return;
    const count = flags & REFCOUNT_MASK; if (!count) throw new APKError(`_Block_release of a block at ${p.describe(b)} whose reference count is already 0`, { kind: 'process-abort' });
    if (count === 2) { mem.writeU32(b + 8, (flags & ~REFCOUNT_MASK) | BLOCK_DEALLOCATING); if (flags & HAS_COPY_DISPOSE) p.call(mem.readPtr(mem.readPtr(b + 24) + 24), [b]); p.free(b); }
    else mem.writeU32(b + 8, (flags & ~REFCOUNT_MASK) | (count - 2));
  };
  const byrefCopy = (p, arg) => {
    const mem = p.memory, src = arg, fwdSrc = mem.readPtr(src + 8), flags = mem.readU32(src + 16);
    if ((flags & REFCOUNT_MASK) === 0) {   // on the stack: move it to the heap
      const size = mem.readU32(src + 20), copy = p.malloc(size); mem.fill(copy, 0, size);
      mem.writePtr(copy, 0); mem.writeU32(copy + 16, flags | BYREF_NEEDS_FREE | 4); mem.writePtr(copy + 8, copy); mem.writePtr(src + 8, copy); mem.writeU32(copy + 20, size);
      if (flags & BYREF_HAS_COPY_DISPOSE) {
        mem.writePtr(copy + 24, mem.readPtr(src + 24)); mem.writePtr(copy + 32, mem.readPtr(src + 32));
        if (flags & (1 << 28)) mem.copyIn(copy + 40, mem.bytes(src + 40, 8).slice());   // BLOCK_BYREF_LAYOUT_EXTENDED
        p.call(mem.readPtr(src + 24), [copy, src]);
      } else mem.copyIn(copy + 24, mem.bytes(src + 24, size - 24).slice());
      return copy;
    }
    if ((fwdSrc === src) && (flags & BYREF_NEEDS_FREE)) mem.writeU32(src + 16, (flags & ~REFCOUNT_MASK) | ((flags & REFCOUNT_MASK) + 2));
    return fwdSrc;
  };
  const byrefRelease = (p, b) => {
    const mem = p.memory; b = mem.readPtr(b + 8); const flags = mem.readU32(b + 16);
    if (!(flags & BYREF_NEEDS_FREE)) return;
    const count = flags & REFCOUNT_MASK;
    if (count <= 2) { if (flags & BYREF_HAS_COPY_DISPOSE) p.call(mem.readPtr(b + 32), [b]); p.free(b); }
    else mem.writeU32(b + 16, (flags & ~REFCOUNT_MASK) | (count - 2));
  };
  lib._Block_copy = (p, c) => copy(p, n(c, 0));
  lib._Block_release = (p, c) => { release(p, n(c, 0)); };
  lib._Block_object_assign = (p, c) => {
    const dest = n(c, 0), obj = n(c, 1), flags = s32(c, 2) & (FIELD_IS_OBJECT | FIELD_IS_BLOCK | FIELD_IS_BYREF | FIELD_IS_WEAK | BYREF_CALLER);
    switch (flags) {
      case FIELD_IS_OBJECT: retainObject(p, obj); p.memory.writePtr(dest, obj); return;
      case FIELD_IS_BLOCK: p.memory.writePtr(dest, copy(p, obj)); return;
      case FIELD_IS_BYREF: case FIELD_IS_BYREF | FIELD_IS_WEAK: p.memory.writePtr(dest, byrefCopy(p, obj)); return;
      case BYREF_CALLER | FIELD_IS_OBJECT: case BYREF_CALLER | FIELD_IS_BLOCK: case BYREF_CALLER | FIELD_IS_OBJECT | FIELD_IS_WEAK: case BYREF_CALLER | FIELD_IS_BLOCK | FIELD_IS_WEAK: p.memory.writePtr(dest, obj); return;
      default: throw new APKError(`_Block_object_assign with flags 0x${flags.toString(16)}`, { kind: 'libsystem-blocks' });
    }
  };
  lib._Block_object_dispose = (p, c) => {
    const obj = n(c, 0), flags = s32(c, 1) & (FIELD_IS_OBJECT | FIELD_IS_BLOCK | FIELD_IS_BYREF | FIELD_IS_WEAK | BYREF_CALLER);
    switch (flags) {
      case FIELD_IS_BYREF: case FIELD_IS_BYREF | FIELD_IS_WEAK: byrefRelease(p, obj); return;
      case FIELD_IS_BLOCK: release(p, obj); return;
      case FIELD_IS_OBJECT: releaseObject(p, obj); return;
      default: return;   // BYREF_CALLER forms: nothing to release
    }
  };
  lib._Block_signature = (p, c) => { const b = n(c, 0), mem = p.memory, flags = mem.readU32(b + 8); if (!(flags & (1 << 30))) return 0; const desc = mem.readPtr(b + 24); return mem.readPtr(desc + 16 + (flags & HAS_COPY_DISPOSE ? 16 : 0)); };
  lib._Block_has_signature = (p, c) => p.memory.readU32(n(c, 0) + 8) & (1 << 30) ? 1 : 0;
  lib._Block_isDeallocating = (p, c) => p.memory.readU32(n(c, 0) + 8) & BLOCK_DEALLOCATING ? 1 : 0;
  lib._Block_tryRetain = (p, c) => { const f = p.memory.readU32(n(c, 0) + 8); if (f & BLOCK_DEALLOCATING) return 0; copy(p, n(c, 0)); return 1; };
  void IS_GC;
}
