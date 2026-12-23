// Read-only runtime inspector for page plugins (matching apk-browser-lab's src/plugin-queries.js contract).
// Reads guest ARM64 memory, Mach-O ObjC class metadata (__objc_classlist, class_ro_t, ivar_list_t, property_list_t,
// method_list_t), Swift 5 reflection metadata (__swift5_types, __swift5_fieldmd, ClassMetadata FieldOffsetVector),
// and MachProcess heap blocks (16-byte header with HEAP_USED = 0x4d42414c) without ever executing a guest instruction,
// mutating guest memory, or calling any ObjC/Swift method.
//
// Handles: "h<hexAddr>.<epoch>" (e.g. "h1102a4000.k4f1z"). Keeping a handle does not retain the object; if the
// address is freed (HEAP_FREE) or belongs to an earlier process epoch, queries reject with code 'collected'. A heap
// address freed and given to another object since the handle was made is rejected the same way when the new object's
// class differs (the class word read when the handle was made, handleClasses below); a new object of the same class at
// the same address is not told apart.

const HEAP_USED = 0x4d42414c;
const HEAP_FREE = 0x4642414c;
const ISA_MASK = 0x0000000ffffffff8n;   // objc4 non-pointer isa mask on arm64 (36-bit ADDRESS_LIMIT in process.js)
const ISA_MASK_WIDE = 0x00007ffffffffff8n;
const FAST_DATA_MASK = 0x00007ffffffffff8n;
const RW_REALIZED = 0x80000000;
const SWIFT_FLAG_MASK = 0x3n;   // FAST_IS_SWIFT_LEGACY (1) | FAST_IS_SWIFT_STABLE (2)

export const QUERY_LIMITS = {
  depth: 2, maxDepth: 6,
  maxFields: 200, maxFieldsLimit: 2000,
  maxItems: 20, maxItemsLimit: 500,
  maxString: 1000, maxStringLimit: 20000,
  maxNodes: 4000, budgetMs: 30,
};

export class PluginQueryError extends Error {
  constructor(code, message) { super(message); this.name = 'PluginQueryError'; this.code = code; }
}

const epochs = new WeakMap();
export function handleEpoch(process) {
  let epoch = epochs.get(process);
  if (!epoch) {
    epoch = (Math.floor(Math.random() * 0x7fffffff) || 1).toString(36);
    epochs.set(process, epoch);
  }
  return epoch;
}
// The class word (isa & ISA_MASK) of each heap object a handle was made for, per process (the most recent HANDLE_CLASSES).
const handleClasses = new WeakMap(), HANDLE_CLASSES = 1 << 16;
const heapClassWord = (process, addr) => {
  const mem = process.memory;
  if (!mem || !Number.isSafeInteger(addr) || addr < 0x10000010 || (addr & 15) !== 0 || !mem.contains(addr - 16, 24)) return 0;
  if (mem.readU32(addr - 8) !== HEAP_USED) return 0;
  return Number(BigInt.asUintN(64, mem.read64(addr)) & ISA_MASK);
};
// the class an object has now against the one it had: the same, a subclass of it, or its superclass (an object whose class
// is changed in place, as key-value observing does with a subclass it makes and later removes, is the same object)
const superOf = (process, cls) => (process.memory.contains(cls + 8, 8) ? Number(BigInt.asUintN(64, process.memory.read64(cls + 8)) & ISA_MASK_WIDE) : 0);
const sameObjectClass = (process, now, was) => {
  if (!now) return false;
  for (let c = now, i = 0; c && i < 64; i++, c = superOf(process, c)) if (c === was) return true;
  return now === superOf(process, was);
};
export const handleOf = (process, addr) => {
  const a = Number(addr), cls = heapClassWord(process, a);
  if (cls) {
    let m = handleClasses.get(process); if (!m) { m = new Map(); handleClasses.set(process, m); }
    m.delete(a); m.set(a, cls);
    if (m.size > HANDLE_CLASSES) m.delete(m.keys().next().value);
  }
  return `h${BigInt(addr).toString(16)}.${handleEpoch(process)}`;
};
export function parseHandle(process, handle) {
  const match = /^h([0-9a-f]{1,16})\.([0-9a-z]{1,8})$/i.exec(String(handle ?? ''));
  if (!match) throw new PluginQueryError('bad-handle', `Invalid handle: ${String(handle).slice(0, 40)}`);
  if (match[2] !== handleEpoch(process)) {
    throw new PluginQueryError('collected', `object collected: ${String(handle)} is from an earlier run`);
  }
  const addr = parseInt(match[1], 16);
  if (!Number.isSafeInteger(addr) || addr < 0x1000) {
    throw new PluginQueryError('bad-handle', `Invalid handle address: ${String(handle).slice(0, 40)}`);
  }
  return addr;
}

/** Resolves a handle string ("h<hex>.<epoch>"), hex string ("0x..."), decimal string, number, or BigInt to a guest BigInt pointer (0n if empty). */
export function resolvePointerHandle(process, raw) {
  if (raw === null || raw === undefined || raw === '' || raw === 0 || raw === 0n) return 0n;
  if (typeof raw === 'bigint') return raw > 0n ? raw : 0n;
  if (typeof raw === 'number') return Number.isSafeInteger(raw) && raw > 0 ? BigInt(raw) : 0n;
  const s = String(raw).trim();
  if (!s || s === '0' || s === '0x0') return 0n;
  if (/^h[0-9a-f]{1,16}\.[0-9a-z]{1,8}$/i.test(s)) return BigInt(parseHandle(process, s));
  if (/^0x[0-9a-f]+$/i.test(s) || /^\d+$/.test(s)) return BigInt(s);
  throw new PluginQueryError('bad-handle', `Invalid pointer handle: ${s.slice(0, 40)}`);
}

export function limits(options = {}) {
  const bounded = (v, fb, max, min = 0) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.floor(n))) : fb;
  };
  return {
    depth: bounded(options.depth, QUERY_LIMITS.depth, QUERY_LIMITS.maxDepth),
    maxFields: bounded(options.maxFields, QUERY_LIMITS.maxFields, QUERY_LIMITS.maxFieldsLimit, 1),
    maxItems: bounded(options.maxItems, QUERY_LIMITS.maxItems, QUERY_LIMITS.maxItemsLimit),
    maxString: bounded(options.maxString, QUERY_LIMITS.maxString, QUERY_LIMITS.maxStringLimit, 16),
    maxNodes: QUERY_LIMITS.maxNodes,
    budgetMs: bounded(options.budgetMs, QUERY_LIMITS.budgetMs, 150, 1),
  };
}

const f32Buf = new DataView(new ArrayBuffer(8));
const bitsToF32 = (u32) => { f32Buf.setUint32(0, u32 >>> 0, true); return f32Buf.getFloat32(0, true); };
const bitsToF64 = (u64) => { f32Buf.setBigUint64(0, BigInt.asUintN(64, u64), true); return f32Buf.getFloat64(0, true); };
const safeInt64 = (big) => {
  const s = BigInt.asIntN(64, big);
  return s >= BigInt(Number.MIN_SAFE_INTEGER) && s <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(s) : String(s);
};
const safeUInt64 = (big) => {
  const u = BigInt.asUintN(64, big);
  return u <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(u) : String(u);
};
const jsonNum = (n) => (Number.isFinite(n) ? n : String(n));
const clip = (text, max) => (text.length > max ? `${text.slice(0, max)}… (+${text.length - max})` : text);
const rawUtf8Dec = new TextDecoder('utf-8', { fatal: false });
const rawUtf16Dec = new TextDecoder('utf-16le', { fatal: false });
const nonSharedBytes = (b) => (b?.buffer?.resizable === true || (typeof SharedArrayBuffer !== 'undefined' && b?.buffer instanceof SharedArrayBuffer) ? b.slice() : b);
const utf8Dec = { decode: (b) => rawUtf8Dec.decode(nonSharedBytes(b)) };
const utf16Dec = { decode: (b) => rawUtf16Dec.decode(nonSharedBytes(b)) };

/** Simplifies Swift mangled ObjC class names (_TtC6MyApp14HomeViewModel -> MyApp.HomeViewModel). */
export function demangleClassName(raw) {
  if (!raw || typeof raw !== 'string') return '';
  if (raw.startsWith('_TtC') || raw.startsWith('_TtGC')) {
    let i = raw.startsWith('_TtGC') ? 5 : 4;
    const parts = [];
    while (i < raw.length) {
      if (raw[i] === 's' && i === 4) { parts.push('Swift'); i++; continue; }
      const m = /^(\d+)/.exec(raw.slice(i));
      if (!m) break;
      const len = Number(m[1]);
      i += m[1].length;
      if (len <= 0 || i + len > raw.length) break;
      parts.push(raw.slice(i, i + len));
      i += len;
    }
    if (parts.length) return parts.join('.');
  }
  return raw;
}

const SYSTEM_PREFIXES = ['/System/', '/usr/lib/', '/Library/'];
const isSystemImage = (img) => !img || img.main !== true && SYSTEM_PREFIXES.some((p) => (img.path ?? '').startsWith(p));

// ---- Safe memory reader helpers -----------------------------------------------------------------------------------
export function makeMem(process) {
  const mem = process.memory;
  const ok = (addr, len = 8) => Number.isSafeInteger(addr) && addr >= 0x10000000 && mem.contains(addr, len);
  const u8 = (addr) => (ok(addr, 1) ? mem.byte(addr) : 0);
  const u16 = (addr) => (ok(addr, 2) ? (mem.byte(addr) | (mem.byte(addr + 1) << 8)) : 0);
  const u32 = (addr) => (ok(addr, 4) ? mem.readU32(addr) : 0);
  const i32 = (addr) => (u32(addr) | 0);
  const u64 = (addr) => (ok(addr, 8) ? BigInt.asUintN(64, mem.read64(addr)) : 0n);
  const ptr = (addr) => {
    if (!ok(addr, 8)) return 0;
    const raw = u64(addr);
    const stripped = Number(raw & 0x00ffffffffffffffn);
    return stripped >= 0x10000000 ? stripped : 0;
  };
  const cstr = (addr, maxLen = 256) => {
    if (!ok(addr, 1)) return '';
    const bytes = [];
    for (let i = 0; i < maxLen && ok(addr + i, 1); i++) {
      const b = mem.byte(addr + i);
      if (b === 0) break;
      bytes.push(b);
    }
    return utf8Dec.decode(Uint8Array.from(bytes));
  };
  const bytesAt = (addr, len) => {
    if (len <= 0 || !ok(addr, len)) return new Uint8Array(0);
    return mem.bytes(addr, len).slice();
  };
  const relPtr = (addr) => {
    if (!ok(addr, 4)) return 0;
    const off = i32(addr);
    if (off === 0) return 0;
    const target = addr + off;
    return ok(target, 4) ? target : 0;
  };
  const isFreedHeap = (addr) => {
    if (!Number.isSafeInteger(addr) || addr < 0x10000010 || (addr & 15) !== 0) return false;
    return mem.contains(addr - 16, 16) && mem.readU32(addr - 8) === HEAP_FREE;
  };
  const isUsedHeap = (addr) => {
    if (!Number.isSafeInteger(addr) || addr < 0x10000010 || (addr & 15) !== 0) return false;
    return mem.contains(addr - 16, 16) && mem.readU32(addr - 8) === HEAP_USED;
  };
  return { mem, ok, u8, u16, u32, i32, u64, ptr, cstr, bytesAt, relPtr, isFreedHeap, isUsedHeap };
}

// ---- ObjC + Swift Class & Reflection Metadata Index ---------------------------------------------------------------
export function getClassIndex(process) {
  const dyld = process.dyld;
  const imgCount = dyld?.images?.length ?? 0;
  if (process._pluginClassIndex && process._pluginClassIndex.imgCount === imgCount) {
    return process._pluginClassIndex;
  }
  const m = makeMem(process);
  const byAddr = new Map();     // clsAddr -> ClassInfo
  const byName = new Map();     // rawName | demangledName -> ClassInfo[]
  const swiftDescs = new Map(); // descAddr -> SwiftDescriptorInfo

  const imageOf = (addr) => dyld?.imageAt?.(addr) ?? null;

  function parseSwiftFieldDescriptor(fdAddr) {
    if (!m.ok(fdAddr, 16)) return [];
    const recSize = m.u16(fdAddr + 10);
    const numFields = m.u32(fdAddr + 12);
    if (!recSize || recSize > 64 || numFields > 512) return [];
    const fields = [];
    for (let i = 0; i < numFields; i++) {
      const rec = fdAddr + 16 + i * recSize;
      if (!m.ok(rec, recSize)) break;
      const flags = m.u32(rec);
      const typePtr = m.relPtr(rec + 4);
      const namePtr = m.relPtr(rec + 8);
      const name = namePtr ? m.cstr(namePtr, 160) : '';
      const mangledType = typePtr ? readSwiftMangledType(typePtr) : '';
      if (name) fields.push({ name, mangledType, isVar: (flags & 2) !== 0, index: i });
    }
    return fields;
  }

  function readSwiftMangledType(addr) {
    if (!m.ok(addr, 1)) return '';
    // Swift symbolic references start with 0x01..0x1f; read printable ASCII prefix/suffix when present
    const out = [];
    for (let i = 0; i < 96 && m.ok(addr + i, 1); i++) {
      const b = m.u8(addr + i);
      if (b === 0) break;
      if (b >= 0x01 && b <= 0x17) {
        // Symbolic reference: 1 byte kind + 4 byte relative offset
        const symTarget = m.relPtr(addr + i + 1);
        if (symTarget && m.ok(symTarget, 12)) {
          const symNamePtr = m.relPtr(symTarget + 8);
          const symName = symNamePtr ? m.cstr(symNamePtr, 80) : '';
          if (symName) out.push(`@${symName}`);
        }
        i += 4;
        continue;
      }
      if (b >= 0x20 && b < 0x7f) out.push(String.fromCharCode(b));
    }
    return out.join('');
  }

  function parseSwiftDescriptor(descAddr) {
    if (!m.ok(descAddr, 44)) return null;
    if (swiftDescs.has(descAddr)) return swiftDescs.get(descAddr);
    const flags = m.u32(descAddr);
    const kind = flags & 0x1f;   // 16 = Class, 17 = Struct, 18 = Enum
    if (kind !== 16 && kind !== 17 && kind !== 18) return null;
    const namePtr = m.relPtr(descAddr + 8);
    const shortName = namePtr ? m.cstr(namePtr, 160) : '';
    if (!shortName || !/^[\x20-\x7e]+$/.test(shortName)) return null;
    // Walk parent chain for module / enclosing type name
    const parts = [shortName];
    let cur = descAddr;
    for (let guard = 0; guard < 8; guard++) {
      const parentAddr = m.relPtr(cur + 4);
      if (!parentAddr || parentAddr === cur) break;
      const pFlags = m.u32(parentAddr);
      const pKind = pFlags & 0x1f;
      if (pKind === 0 || pKind === 16 || pKind === 17 || pKind === 18) {   // 0 = Module
        const pNamePtr = m.relPtr(parentAddr + 8);
        const pName = pNamePtr ? m.cstr(pNamePtr, 120) : '';
        if (pName && /^[\x20-\x7e]+$/.test(pName)) parts.unshift(pName);
        if (pKind === 0) break;
      } else break;
      cur = parentAddr;
    }
    const fdAddr = m.relPtr(descAddr + 16);
    const fields = fdAddr ? parseSwiftFieldDescriptor(fdAddr) : [];
    const fieldOffsetVectorOffset = kind === 16 ? m.u32(descAddr + 40) : 0;
    const numFields = kind === 16 ? m.u32(descAddr + 36) : fields.length;
    const info = {
      descAddr, kind, name: parts.join('.'), shortName,
      fields, numFields, fieldOffsetVectorOffset,
      image: imageOf(descAddr),
    };
    swiftDescs.set(descAddr, info);
    return info;
  }

  function resolveRo(clsAddr) {
    const bits = m.u64(clsAddr + 32);
    const dataPtr = Number(bits & FAST_DATA_MASK);
    if (!m.ok(dataPtr, 32)) return { ro: 0, rwe: 0, isSwift: false, bits };
    const isSwift = (bits & SWIFT_FLAG_MASK) !== 0n;
    const flags = m.u32(dataPtr);
    if ((flags & RW_REALIZED) !== 0) {
      const roOrRwe = m.u64(dataPtr + 8);
      if (!roOrRwe) return { ro: 0, rwe: 0, isSwift, bits };
      if ((roOrRwe & 1n) !== 0n) {
        const rwe = Number(roOrRwe & ~1n & 0x00ffffffffffffffn);
        const ro = m.ok(rwe, 8) ? m.ptr(rwe) : 0;
        return { ro, rwe, isSwift, bits };
      }
      return { ro: Number(roOrRwe & 0x00ffffffffffffffn), rwe: 0, isSwift, bits };
    }
    return { ro: dataPtr, rwe: 0, isSwift, bits };
  }

  function readObjcIvars(ro) {
    const ivarsPtr = m.ptr(ro + 48);
    if (!ivarsPtr || !m.ok(ivarsPtr, 8)) return [];
    const entsize = m.u32(ivarsPtr) & 0xffff;
    const count = m.u32(ivarsPtr + 4);
    if (entsize < 24 || entsize > 64 || count > 1024) return [];
    const out = [];
    for (let i = 0; i < count; i++) {
      const e = ivarsPtr + 8 + i * entsize;
      if (!m.ok(e, entsize)) break;
      const offPtr = m.ptr(e);
      const namePtr = m.ptr(e + 8);
      const typePtr = m.ptr(e + 16);
      const size = m.u32(e + 28);
      const name = namePtr ? m.cstr(namePtr, 160) : '';
      const type = typePtr ? m.cstr(typePtr, 160) : '';
      const offset = offPtr && m.ok(offPtr, 4) ? m.u32(offPtr) : -1;
      if (name && offset >= 0 && offset < 0x100000) out.push({ name, type, offset, size, source: 'objc' });
    }
    return out;
  }

  function readObjcProperties(ro) {
    const propPtr = m.ptr(ro + 64);
    if (!propPtr || !m.ok(propPtr, 8)) return [];
    const entsize = m.u32(propPtr) & 0xffff;
    const count = m.u32(propPtr + 4);
    if (entsize < 16 || entsize > 64 || count > 1024) return [];
    const out = [];
    for (let i = 0; i < count; i++) {
      const e = propPtr + 8 + i * entsize;
      if (!m.ok(e, entsize)) break;
      const name = m.cstr(m.ptr(e), 160);
      const attrs = m.cstr(m.ptr(e + 8), 200);
      if (name) out.push({ name, attrs });
    }
    return out;
  }

  function readMethodList(listPtr, isStatic = false) {
    if (!listPtr || !m.ok(listPtr, 8)) return [];
    const entsizeAndFlags = m.u32(listPtr);
    const isSmall = (entsizeAndFlags & 0x80000000) !== 0;
    const entsize = entsizeAndFlags & 0xfffc;
    const count = m.u32(listPtr + 4);
    if (count > 2048 || entsize < 12 || entsize > 64) return [];
    const out = [];
    for (let i = 0; i < count; i++) {
      const e = listPtr + 8 + i * entsize;
      if (!m.ok(e, entsize)) break;
      let name = '', types = '', imp = 0;
      if (isSmall) {
        const selRef = m.relPtr(e);
        // small method: relative offset to selref pointer or direct char*
        if (selRef) {
          const maybePtr = m.ptr(selRef);
          name = maybePtr && m.ok(maybePtr, 1) ? m.cstr(maybePtr, 160) : m.cstr(selRef, 160);
        }
        const typesPtr = m.relPtr(e + 4);
        if (typesPtr) types = m.cstr(typesPtr, 120);
        if (entsize >= 12) imp = m.relPtr(e + 8);
      } else {
        name = m.cstr(m.ptr(e), 160);
        types = m.cstr(m.ptr(e + 8), 120);
        if (entsize >= 24) imp = m.ptr(e + 16);
      }
      if (name && /^[\x20-\x7e]+$/.test(name)) out.push({ name, signature: types, imp, static: isStatic });
    }
    return out;
  }

  function readMethodArray(rwe, isStatic = false) {
    if (!rwe || !m.ok(rwe + 8, 8)) return [];
    const raw = m.u64(rwe + 8);
    if (!raw) return [];
    const tag = Number(raw & 3n);
    const ptr = Number(raw & ~3n & 0x00ffffffffffffffn);
    if (!ptr || !m.ok(ptr, 8)) return [];
    if (tag === 0) return readMethodList(ptr, isStatic);
    if (tag === 1) {
      const count = m.u32(ptr);
      if (!count || count > 256) return [];
      const out = [];
      for (let i = 0; i < count; i++) {
        const listPtr = m.ptr(ptr + 8 + i * 8);
        if (listPtr) out.push(...readMethodList(listPtr, isStatic));
      }
      return out;
    }
    return [];
  }

  function readObjcMethods(ro, rwe = 0, isStatic = false) {
    const out = rwe ? readMethodArray(rwe, isStatic) : [];
    const baseList = ro ? m.ptr(ro + 32) : 0;
    if (baseList && !rwe) return readMethodList(baseList, isStatic);
    if (baseList && rwe && !out.length) return readMethodList(baseList, isStatic);
    return out;
  }

  function readMetaclassMethods(clsAddr) {
    if (!clsAddr || !m.ok(clsAddr, 8)) return [];
    const rawIsa = m.u64(clsAddr);
    const metaAddr = Number(rawIsa & ISA_MASK);
    if (!metaAddr || metaAddr === clsAddr || !m.ok(metaAddr, 40)) return [];
    const { ro, rwe } = resolveRo(metaAddr);
    if (!ro && !rwe) return [];
    return readObjcMethods(ro, rwe, true);
  }

  function inspectClass(clsAddr) {
    if (!clsAddr || !m.ok(clsAddr, 40)) return null;
    if (byAddr.has(clsAddr)) return byAddr.get(clsAddr);
    const { ro, rwe, isSwift } = resolveRo(clsAddr);
    let rawName = '', instanceSize = 0, ivars = [], properties = [], methods = [], classMethods = [], swiftDesc = null;
    if (ro && m.ok(ro, 72)) {
      instanceSize = m.u32(ro + 8);
      const namePtr = m.ptr(ro + 24);
      if (namePtr) rawName = m.cstr(namePtr, 200);
      ivars = readObjcIvars(ro);
      properties = readObjcProperties(ro);
      methods = readObjcMethods(ro, rwe, false);
      classMethods = readMetaclassMethods(clsAddr);
    }
    // Check Swift ClassMetadata descriptor at +64 (and fallback +80) on arm64 Darwin
    if (m.ok(clsAddr, 72)) {
      const descPtr = m.ptr(clsAddr + 64) || (m.ok(clsAddr, 88) ? m.ptr(clsAddr + 80) : 0);
      if (descPtr) {
        const desc = parseSwiftDescriptor(descPtr);
        if (desc && desc.kind === 16) {
          swiftDesc = desc;
          if (!rawName) rawName = desc.name;
          if (!instanceSize) instanceSize = m.u32(clsAddr + 48);
          // Enrich ObjC ivars by name first, then fill any missing Swift stored properties via FieldOffsetVector
          const fov = desc.fieldOffsetVectorOffset;
          const vecAddr = fov > 0 && fov < 4096 ? clsAddr + fov * 8 : 0;
          const seenOffsets = new Set(ivars.map((iv) => iv.offset));
          for (let i = 0; i < desc.fields.length; i++) {
            const f = desc.fields[i];
            const byNameMatch = ivars.find((iv) => iv.name === f.name);
            if (byNameMatch) {
              if (!byNameMatch.mangledType && f.mangledType) byNameMatch.mangledType = f.mangledType;
              continue;
            }
            const off = vecAddr && m.ok(vecAddr + i * 8, 8) ? Number(m.u64(vecAddr + i * 8)) : -1;
            if (off >= 16 && off < Math.max(instanceSize, 0x10000) && !seenOffsets.has(off)) {
              seenOffsets.add(off);
              ivars.push({ name: f.name, type: f.mangledType || '@', offset: off, size: 8, source: 'swift', mangledType: f.mangledType });
            } else if (off >= 16) {
              const existing = ivars.find((iv) => iv.offset === off);
              if (existing && !existing.mangledType && f.mangledType) existing.mangledType = f.mangledType;
            }
          }
        }
      }
    }
    if (!rawName || !/^[\x20-\x7e]+$/.test(rawName)) return null;
    const superAddr = m.ptr(clsAddr + 8);
    const img = swiftDesc?.image ?? imageOf(clsAddr) ?? imageOf(ro);
    const name = swiftDesc ? swiftDesc.name : demangleClassName(rawName);
    const info = {
      addr: clsAddr,
      rawName,
      name,
      superAddr: superAddr && superAddr !== clsAddr ? superAddr : 0,
      instanceSize,
      isSwift: isSwift || !!swiftDesc || rawName.startsWith('_Tt'),
      swiftDesc,
      ivars,
      properties,
      methods,
      classMethods,
      image: img?.shortName ?? null,
      imagePath: img?.path ?? null,
      library: isSystemImage(img),
    };
    byAddr.set(clsAddr, info);
    for (const key of new Set([name, rawName])) {
      let arr = byName.get(key);
      if (!arr) byName.set(key, (arr = []));
      if (!arr.includes(info)) arr.push(info);
    }
    return info;
  }

  // Index all __objc_classlist classes across mapped Mach-O images
  for (const img of dyld?.images ?? []) {
    try {
      const ptrs = dyld.sectionPointers(img, '__objc_classlist');
      for (const clsAddr of ptrs) inspectClass(clsAddr);
    } catch { /* unreadable section */ }
    // Also index __swift5_types descriptors for name lookup
    for (const sect of img.m?.sections ?? []) {
      if (sect.name === '__swift5_types' && sect.size > 0) {
        const base = sect.addr + img.slide;
        const count = Math.min(4096, Math.floor(sect.size / 4));
        for (let i = 0; i < count; i++) {
          const descAddr = m.relPtr(base + i * 4);
          if (descAddr) parseSwiftDescriptor(descAddr);
        }
      }
    }
  }

  function resolveIsa(rawIsa) {
    if (!rawIsa || rawIsa === 0n) return null;
    // Direct class pointer or arm64 non-pointer isa
    let clsAddr = Number(rawIsa & ISA_MASK);
    if (byAddr.has(clsAddr)) return byAddr.get(clsAddr);
    if ((rawIsa & 1n) === 0n) {
      const direct = Number(rawIsa & ISA_MASK_WIDE);
      if (byAddr.has(direct)) return byAddr.get(direct);
      if (m.ok(direct, 40)) {
        const info = inspectClass(direct);
        if (info) return info;
      }
    }
    if (clsAddr >= 0x10000000 && m.ok(clsAddr, 40)) {
      return inspectClass(clsAddr);
    }
    return null;
  }

  function allIvars(cls) {
    const out = [], seen = new Set();
    let cur = cls;
    for (let guard = 0; cur && guard < 32; guard++) {
      for (const iv of cur.ivars) {
        const key = `${iv.offset}:${iv.name}`;
        if (!seen.has(key)) { seen.add(key); out.push({ ...iv, owner: cur.name }); }
      }
      cur = cur.superAddr ? inspectClass(cur.superAddr) : null;
    }
    return out;
  }

  function isSubclassOf(cls, targetName) {
    let cur = cls;
    const want = targetName.toLowerCase();
    for (let guard = 0; cur && guard < 32; guard++) {
      if (cur.name === targetName || cur.rawName === targetName || cur.name.toLowerCase() === want || cur.name.split('.').pop()?.toLowerCase() === want) return true;
      cur = cur.superAddr ? inspectClass(cur.superAddr) : null;
    }
    return false;
  }

  /** Builds a synthetic class-like info object for a pure Swift struct/enum/generic class from __swift5_types. */
  function swiftDescAsInfo(desc) {
    const kind = desc.kind === 17 ? 'struct' : desc.kind === 18 ? 'enum' : 'class';
    return {
      addr: 0,
      rawName: desc.name,
      name: desc.name,
      superAddr: 0,
      instanceSize: 0,
      isSwift: true,
      kind,
      swiftDesc: desc,
      ivars: (desc.fields ?? []).map((f, i) => ({ name: f.name, type: f.mangledType || 'Any', offset: i * 8, size: 8, source: 'swift', mangledType: f.mangledType })),
      properties: [],
      methods: [],
      classMethods: [],
      image: desc.image?.shortName ?? null,
      imagePath: desc.image?.path ?? null,
      library: isSystemImage(desc.image),
    };
  }

  function resolveByName(queryName) {
    const q = String(queryName ?? '').trim();
    if (!q) return [];
    const exact = byName.get(q);
    if (exact?.length) return [...exact];
    const low = q.toLowerCase();
    const out = [];
    const seen = new Set();
    for (const cls of byAddr.values()) {
      if (cls.name === q || cls.rawName === q || cls.name.toLowerCase() === low || cls.name.split('.').pop()?.toLowerCase() === low) {
        if (!seen.has(cls.name)) { seen.add(cls.name); out.push(cls); }
      }
    }
    for (const desc of swiftDescs.values()) {
      if (!desc?.name || seen.has(desc.name)) continue;
      if (desc.name === q || desc.name.toLowerCase() === low || desc.name.split('.').pop()?.toLowerCase() === low) {
        seen.add(desc.name);
        out.push(swiftDescAsInfo(desc));
      }
    }
    out.sort((a, b) => Number(a.library) - Number(b.library) || a.name.localeCompare(b.name));
    return out;
  }

  const index = { imgCount, byAddr, byName, swiftDescs, inspectClass, resolveIsa, allIvars, isSubclassOf, resolveByName, swiftDescAsInfo };
  process._pluginClassIndex = index;
  return index;
}

// ---- Value Decoders (ObjC NSString/NSNumber/Collections + Swift String/Array/Wrappers) ----------------------------
export function createReader(process, { now = () => performance.now() } = {}) {
  const m = makeMem(process);
  const idx = getClassIndex(process);

  /** Reads an ObjC NSString / __NSCFString / __NSCFConstantString or Swift String object pointer. */
  function readNSString(addr, maxLen = 1000) {
    if (!addr || !m.ok(addr, 16)) return null;
    const cls = idx.resolveIsa(m.u64(addr));
    if (!cls) return null;
    const cn = cls.rawName;
    if (!cn.includes('String') && !idx.isSubclassOf(cls, 'NSString')) return null;

    // 1. __NSCFConstantString: { isa (+0), flags (+8), char *ptr (+16), length (+24) }
    if (cn === '__NSCFConstantString' || cn === 'NSConstantString') {
      const flags = m.u32(addr + 8);
      const dataPtr = m.ptr(addr + 16);
      const len = Number(m.u64(addr + 24));
      if (!dataPtr || len > 1000000) return '';
      const isUtf16 = (flags & 0x10) !== 0;
      const take = Math.min(len, maxLen);
      const raw = m.bytesAt(dataPtr, isUtf16 ? take * 2 : take);
      const text = isUtf16 ? utf16Dec.decode(raw) : utf8Dec.decode(raw);
      return len > take ? `${text}… (+${len - take})` : text;
    }

    // 2. __NSCFString (CFString.c, 64-bit): +8 the info byte: 0x01 mutable, 0x04 length byte, 0x08 null byte, 0x10 Unicode (UTF-16),
    //    0x60 contents (0x00 inline, else a pointer). Inline: [length (8, when explicit)] then the characters; not inline (and every
    //    mutable string): +16 the buffer pointer, +24 the length. The length is explicit unless the string is immutable with a length byte
    //    (then the first content byte is the length, a Pascal string).
    if (cn === '__NSCFString' || cn === 'NSCFString') {
      const info = m.u8(addr + 8);
      const mutable = (info & 0x01) !== 0, lengthByte = (info & 0x04) !== 0, isUnicode = (info & 0x10) !== 0, inline = !mutable && (info & 0x60) === 0;
      const explicitLength = mutable || !lengthByte;
      let contents, len;
      if (inline) { contents = addr + 16 + (explicitLength ? 8 : 0); len = explicitLength ? Number(m.u64(addr + 16)) : m.u8(contents); }
      else { contents = m.ptr(addr + 16); len = explicitLength ? Number(m.u64(addr + 24)) : (contents ? m.u8(contents) : 0); }
      if (lengthByte && !isUnicode && contents) contents += 1;
      if (!contents || !(len >= 0 && len < 1000000)) return null;
      const take = Math.min(len, maxLen);
      const raw = m.bytesAt(contents, isUnicode ? take * 2 : take);
      const text = isUnicode ? utf16Dec.decode(raw) : utf8Dec.decode(raw);
      return len > take ? `${text}… (+${len - take})` : text;
    }

    // 3. Swift __StringStorage / _SwiftNativeNSString / __SharedStringStorage:
    //    +0: isa, +8: refCounts, +16: _countAndFlags (low 48 bits = byte count), +24: capacity, +32: UTF-8 bytes
    if (cn.includes('StringStorage') || cn.includes('SwiftNativeNSString')) {
      const countAndFlags = m.u64(addr + 16);
      const len = Number(countAndFlags & 0x0000ffffffffffffn);
      if (len >= 0 && len < 1000000 && m.ok(addr + 32, Math.min(len, maxLen))) {
        const take = Math.min(len, maxLen);
        const text = utf8Dec.decode(m.bytesAt(addr + 32, take));
        return len > take ? `${text}… (+${len - take})` : text;
      }
    }
    return null;
  }

  /** Decodes a 16-byte inline Swift String struct at `addr` ([countAndFlags, object]). */
  function readSwiftString(addr, maxLen = 1000) {
    if (!m.ok(addr, 16)) return null;
    const lo = m.u64(addr);
    const hi = m.u64(addr + 8);
    if (lo === 0n && hi === 0n) return '';
    // Swift 5 64-bit small string: bit 61 of hi (0x2000_0000_0000_0000) is set; length in bits 56..59
    if ((hi & 0x2000000000000000n) !== 0n) {
      const len = Number((hi >> 56n) & 0x0fn);
      if (len > 15) return null;
      const buf = new Uint8Array(len);
      for (let i = 0; i < len; i++) {
        buf[i] = i < 8 ? Number((lo >> BigInt(i * 8)) & 0xffn) : Number((hi >> BigInt((i - 8) * 8)) & 0xffn);
      }
      return utf8Dec.decode(buf);
    }
    // Bridged ObjC NSString: bit 62 (0x4000_0000_0000_0000) set
    if ((hi & 0x4000000000000000n) !== 0n) {
      const obj = Number(hi & 0x00ffffffffffffffn);
      return readNSString(obj, maxLen);
    }
    // Native or immortal UTF-8 string: bit 63 set (immortal) or bit 63=0 & object pointer to __StringStorage
    const len = Number(lo & 0x0000ffffffffffffn);
    if (len > 1000000) return null;
    if (len === 0) return '';
    const ptrBits = Number(hi & 0x00ffffffffffffffn);
    if (ptrBits < 0x10000000) return null;
    // In Swift 5 ABI, _StringObject stores (utf8Start - 32) for immortal/small-header strings AND __StringStorage has UTF-8 at +32!
    const dataPtr = ptrBits + 32;
    if (m.ok(dataPtr, Math.min(len, maxLen))) {
      const take = Math.min(len, maxLen);
      const raw = m.bytesAt(dataPtr, take);
      const text = utf8Dec.decode(raw);
      return len > take ? `${text}… (+${len - take})` : text;
    }
    return null;
  }

  /** Decodes an ObjC NSNumber / NSConstant*Number / __NSCFNumber. */
  function readNSNumber(addr) {
    if (!addr || !m.ok(addr, 16)) return undefined;
    const cls = idx.resolveIsa(m.u64(addr));
    if (!cls) return undefined;
    const cn = cls.rawName;
    if (cn === 'NSConstantIntegerNumber') {
      const enc = m.cstr(m.ptr(addr + 8), 4);
      const v = m.u64(addr + 16);
      if (enc === 'B' || enc === 'c') return v !== 0n;
      if (enc === 'Q' || enc === 'I' || enc === 'S' || enc === 'C') return safeUInt64(v);
      return safeInt64(v);
    }
    if (cn === 'NSConstantFloatNumber') return jsonNum(bitsToF32(m.u32(addr + 8)));
    if (cn === 'NSConstantDoubleNumber') return jsonNum(bitsToF64(m.u64(addr + 8)));
    if (cn === '__NSCFBoolean') return addr === process.dyld?.flatLookup?.('___kCFBooleanTrue')?.value;
    if (cn === '__NSCFNumber') {
      const cfinfo = m.u32(addr + 8);
      const numType = cfinfo & 0x1f;
      if (numType === 1) return (m.u8(addr + 16) << 24) >> 24;
      if (numType === 2) return (m.u16(addr + 16) << 16) >> 16;
      if (numType === 3) return m.i32(addr + 16);
      if (numType === 4) return safeInt64(m.u64(addr + 16));
      if (numType === 5) return jsonNum(bitsToF32(m.u32(addr + 16)));
      if (numType === 6) return jsonNum(bitsToF64(m.u64(addr + 16)));
      return safeInt64(m.u64(addr + 16));
    }
    return undefined;
  }

  /** Reads an NSArray / __NSCFArray / Swift _ContiguousArrayStorage into { kind, size, items }. */
  function readCollection(addr, maxItems) {
    if (!addr || !m.ok(addr, 24)) return null;
    const cls = idx.resolveIsa(m.u64(addr));
    if (!cls) return null;
    const cn = cls.rawName;

    // Swift _ContiguousArrayStorage / __EmptyArrayStorage / _SetStorage / _DictionaryStorage
    if (cn.includes('EmptyArrayStorage')) return { kind: 'list', size: 0, items: [] };
    if (cn.includes('EmptySetSingleton')) return { kind: 'set', size: 0, items: [] };
    if (cn.includes('EmptyDictionarySingleton')) return { kind: 'map', size: 0, entries: [] };
    if (cn.includes('ContiguousArrayStorage')) {
      const count = Number(m.u64(addr + 16));
      if (count < 0 || count > 1000000) return null;
      const take = Math.min(count, maxItems);
      // Read Element Swift metadata from generic argument slot (+144 on arm64 _ContiguousArrayStorage metadata, with bounded scan fallback)
      let elemMeta = 0;
      for (const off of [144, 152, 136, 128, 120, 112, 104, 96, 88, 80]) {
        if (!m.ok(cls.addr + off, 8)) continue;
        const cand = m.ptr(cls.addr + off);
        if (!cand || !m.ok(cand - 8, 24)) continue;
        const k = Number(m.u64(cand));
        if (k === 0x200 || k === 0x201 || k === 0x202 || idx.resolveIsa(BigInt(cand))) { elemMeta = cand; break; }
      }
      let elemStride = 8, elemKind = 'ptr', elemDesc = null;
      if (elemMeta && m.ok(elemMeta - 8, 16)) {
        const vwt = m.ptr(elemMeta - 8);
        if (vwt && m.ok(vwt + 80, 8)) {
          const st = Number(m.u64(vwt + 72));
          if (st > 0 && st <= 4096) elemStride = st;
        }
        const metaKind = Number(m.u64(elemMeta));
        if (metaKind === 0x200) {
          // Struct metadata: +8 is TargetStructDescriptor
          const sdPtr = m.ptr(elemMeta + 8);
          if (sdPtr && m.ok(sdPtr, 28)) {
            const flags = m.u32(sdPtr);
            if ((flags & 0x1f) === 17) {
              const namePtr = m.relPtr(sdPtr + 8);
              const sName = namePtr ? m.cstr(namePtr, 120) : '';
              if (sName === 'String') elemKind = 'swift-string';
              else if (sName === 'Int' || sName === 'Int64') elemKind = 'int64';
              else if (sName === 'Double' || sName === 'CGFloat') elemKind = 'double';
              else if (sName === 'Bool') elemKind = 'bool';
              else {
                const fdPtr = m.relPtr(sdPtr + 16);
                const fov = m.u32(sdPtr + 24);
                const sFields = [];
                if (fdPtr && m.ok(fdPtr, 16)) {
                  const rs = m.u16(fdPtr + 10), nf = m.u32(fdPtr + 12);
                  for (let k = 0; k < Math.min(nf, 64); k++) {
                    const r = fdPtr + 16 + k * rs;
                    const fnPtr = m.relPtr(r + 8), ftPtr = m.relPtr(r + 4);
                    const fn = fnPtr ? m.cstr(fnPtr, 100) : '';
                    let ft = '';
                    if (ftPtr && m.ok(ftPtr, 1)) {
                      for (let j = 0; j < 48 && m.ok(ftPtr + j, 1); j++) {
                        const b = m.u8(ftPtr + j); if (b === 0) break;
                        if (b >= 0x01 && b <= 0x17) { j += 4; continue; }
                        if (b >= 0x20 && b < 0x7f) ft += String.fromCharCode(b);
                      }
                    }
                    const fOff = fov > 0 && fov < 256 && m.ok(elemMeta + fov * 8 + k * 4, 4) ? m.u32(elemMeta + fov * 8 + k * 4) : -1;
                    if (fn && fOff >= 0 && fOff < elemStride) sFields.push({ name: fn, mangledType: ft, offset: fOff });
                  }
                }
                if (sFields.length) { elemKind = 'struct'; elemDesc = { name: sName, fields: sFields }; }
              }
            }
          }
        }
      }
      const items = [];
      for (let i = 0; i < take; i++) {
        const elAddr = addr + 32 + i * elemStride;
        if (!m.ok(elAddr, Math.min(elemStride, 8))) break;
        if (elemKind === 'swift-string') items.push({ decoded: readSwiftString(elAddr, 500) });
        else if (elemKind === 'int64') items.push({ decoded: safeInt64(m.u64(elAddr)) });
        else if (elemKind === 'double') items.push({ decoded: jsonNum(bitsToF64(m.u64(elAddr))) });
        else if (elemKind === 'bool') items.push({ decoded: m.u8(elAddr) !== 0 });
        else if (elemKind === 'struct' && elemDesc) items.push({ structAddr: elAddr, structDesc: elemDesc });
        else items.push({ rawPtr: m.ptr(elAddr), rawU64: m.u64(elAddr) });
      }
      return { kind: 'list', size: count, items };
    }
    if (cn.includes('_SetStorage') || cn.includes('_DictionaryStorage')) {
      const count = Number(m.u64(addr + 16));
      if (count >= 0 && count < 1000000) return { kind: cn.includes('Set') ? 'set' : 'map', size: count, items: [] };
    }

    // CoreFoundation __NSCFArray (CFArray.c, 64-bit): +16 _count, +24 _mutations, +32 _mutInProgress, +40 _store; the type in the info word's
    // low 2 bits (0 immutable: buckets inline after the 48-byte struct; 2 deque: _store -> { _leftIdx, _capacity, buckets[] })
    if (cn === '__NSCFArray' || cn === 'NSCFArray') {
      const count = Number(m.u64(addr + 16));
      if (count < 0 || count > 1000000) return null;
      if (count === 0) return { kind: 'list', size: 0, items: [] };
      const items = [];
      const take = Math.min(count, maxItems);
      const type = m.u32(addr + 8) & 3;
      let buckets = 0;
      if (type === 0) buckets = addr + 48;
      else if (type === 2) {
        const store = m.ptr(addr + 40);
        if (store && m.ok(store, 16)) {
          const left = Number(m.u64(store)), cap = Number(m.u64(store + 8));
          if (left >= 0 && cap >= count && left + count <= cap) buckets = store + 16 + left * 8;
        }
      }
      if (buckets && m.ok(buckets, take * 8)) for (let i = 0; i < take; i++) items.push({ rawPtr: m.ptr(buckets + i * 8) });
      return { kind: 'list', size: count, items };
    }

    // Constant NSArray (__NSArrayI / NSConstantArray): try ivars _count / _objects
    if (cn === 'NSConstantArray' || cn === '__NSArrayI' || cn === '__NSArray0__') {
      if (cn === '__NSArray0__') return { kind: 'list', size: 0, items: [] };
      const count = Number(m.u64(addr + 8));
      if (count >= 0 && count <= 100000) {
        const take = Math.min(count, maxItems);
        const base = cn === 'NSConstantArray' ? m.ptr(addr + 16) : addr + 16;
        const items = [];
        if (base && m.ok(base, take * 8)) {
          for (let i = 0; i < take; i++) items.push({ rawPtr: m.ptr(base + i * 8) });
        }
        return { kind: 'list', size: count, items };
      }
    }

    return null;
  }

  /** Reads an ivar / stored property value at `fieldAddr` according to its ObjC encoding or Swift mangled type. */
  function readTypedValue(fieldAddr, typeEnc, mangledType, depth, o, state, fieldSize = 8) {
    if (!m.ok(fieldAddr, 1)) return null;
    const mt = mangledType ?? '';
    const enc = (typeEnc ?? '').replace(/^[rnNoORV]+/, '');

    // Swift-specific inline value types
    if (mt === 'SS' || mt === 'SSS' || mt.endsWith('String')) {
      const s = readSwiftString(fieldAddr, o.maxString);
      if (s !== null) return clip(s, o.maxString);
    }
    if (mt === 'Sb') return m.u8(fieldAddr) !== 0;
    if (mt === 'Si' || mt === 's5Int64V') return safeInt64(m.u64(fieldAddr));
    if (mt === 'Su' || mt === 's6UInt64V') return safeUInt64(m.u64(fieldAddr));
    if (mt === 's5Int32V') return m.i32(fieldAddr);
    if (mt === 's6UInt32V') return m.u32(fieldAddr);
    if (mt === 'Sf') return jsonNum(bitsToF32(m.u32(fieldAddr)));
    if (mt === 'Sd' || mt.includes('CGFloat')) return jsonNum(bitsToF64(m.u64(fieldAddr)));
    // Swift Optional<String> (16B): if high tag byte indicates nil (0xe0..0xef) return null, else readSwiftString
    if (mt === 'SSSg') {
      const hi = m.u64(fieldAddr + 8);
      if (hi === 0n && m.u64(fieldAddr) === 0n) return null;
      const s = readSwiftString(fieldAddr, o.maxString);
      return s !== null ? clip(s, o.maxString) : null;
    }
    // Swift 1-byte Bool / small enum without ObjC encoding
    if (enc === '' && fieldSize === 1) {
      const b = m.u8(fieldAddr);
      return mt === 'Sb' ? b !== 0 : b;
    }
    // Swift 16-byte inline String without ObjC encoding
    if (enc === '' && fieldSize === 16 && !mt.includes('Optional')) {
      const s = readSwiftString(fieldAddr, o.maxString);
      if (s !== null) return clip(s, o.maxString);
    }

    // Swift @Published / State / StateObject / ObservedObject wrappers stored inline
    if (mt.includes('Published') || mt.includes('StateObject') || mt.includes('ObservedObject') || mt.includes('State') && !mt.includes('UIControl')) {
      const innerPtr = m.ptr(fieldAddr);
      const innerObj = innerPtr ? describeObject(innerPtr, depth, o, state) : null;
      const kind = mt.includes('Published') ? 'Published' : mt.includes('StateObject') ? 'StateObject' : mt.includes('ObservedObject') ? 'ObservedObject' : 'State';
      if (innerObj !== null) return { $kind: kind, value: innerObj };
    }

    // ObjC type encodings
    switch (enc[0]) {
      case 'B': return m.u8(fieldAddr) !== 0;
      case 'c': {
        const v = (m.u8(fieldAddr) << 24) >> 24;
        return v === 0 || v === 1 ? Boolean(v) : v;
      }
      case 'C': return m.u8(fieldAddr);
      case 's': return (m.u16(fieldAddr) << 16) >> 16;
      case 'S': return m.u16(fieldAddr);
      case 'i': return m.i32(fieldAddr);
      case 'I': return m.u32(fieldAddr);
      case 'l': case 'q': return safeInt64(m.u64(fieldAddr));
      case 'L': case 'Q': return safeUInt64(m.u64(fieldAddr));
      case 'f': return jsonNum(bitsToF32(m.u32(fieldAddr)));
      case 'd': return jsonNum(bitsToF64(m.u64(fieldAddr)));
      case '*': {
        const p = m.ptr(fieldAddr);
        return p ? clip(m.cstr(p, o.maxString), o.maxString) : null;
      }
      case ':': {
        const p = m.ptr(fieldAddr);
        return p ? `@selector(${m.cstr(p, 160)})` : null;
      }
      case '#': {
        const p = m.ptr(fieldAddr);
        const cls = p ? idx.inspectClass(p) : null;
        return cls ? { $kind: 'class', name: cls.name } : null;
      }
      case '{': {
        // Common Geometry structs: CGRect, CGSize, CGPoint, UIEdgeInsets
        if (enc.startsWith('{CGRect=')) {
          return { x: jsonNum(bitsToF64(m.u64(fieldAddr))), y: jsonNum(bitsToF64(m.u64(fieldAddr + 8))), width: jsonNum(bitsToF64(m.u64(fieldAddr + 16))), height: jsonNum(bitsToF64(m.u64(fieldAddr + 24))) };
        }
        if (enc.startsWith('{CGSize=')) {
          return { width: jsonNum(bitsToF64(m.u64(fieldAddr))), height: jsonNum(bitsToF64(m.u64(fieldAddr + 8))) };
        }
        if (enc.startsWith('{CGPoint=')) {
          return { x: jsonNum(bitsToF64(m.u64(fieldAddr))), y: jsonNum(bitsToF64(m.u64(fieldAddr + 8))) };
        }
        if (enc.startsWith('{UIEdgeInsets=')) {
          return { top: jsonNum(bitsToF64(m.u64(fieldAddr))), left: jsonNum(bitsToF64(m.u64(fieldAddr + 8))), bottom: jsonNum(bitsToF64(m.u64(fieldAddr + 16))), right: jsonNum(bitsToF64(m.u64(fieldAddr + 24))) };
        }
        return { $kind: 'struct', type: enc.slice(1, enc.indexOf('=') > 0 ? enc.indexOf('=') : 40) };
      }
      case '@':
      default: {
        const raw = m.u64(fieldAddr);
        if (raw === 0n) return null;
        // Try object pointer first
        const p = Number(raw & 0x00ffffffffffffffn);
        if (p >= 0x10000000 && m.ok(p, 8)) {
          const obj = describeObject(p, depth, o, state);
          if (obj !== undefined) return obj;
        }
        // Fallback: if Swift field with unknown encoding, check if it looks like a small Swift String or integer
        if (mt === '' && m.ok(fieldAddr, 16)) {
          const hi = m.u64(fieldAddr + 8);
          if ((hi & 0x2000000000000000n) !== 0n && Number((hi >> 56n) & 0x0fn) <= 15) {
            const s = readSwiftString(fieldAddr, o.maxString);
            if (s !== null && /^[\x09\x0a\x0d\x20-\x7e\u00a0-\uffff]*$/.test(s)) return s;
          }
        }
        return safeInt64(raw);
      }
    }
  }

  /** Describes an ObjC/Swift heap or static object at `addr` in the apk-browser-lab Values JSON format. */
  function describeObject(addr, depth, o, state) {
    if (!addr || !m.ok(addr, 8)) return null;
    if (++state.nodes > o.maxNodes || (state.nodes % 64 === 0 && now() > state.deadline)) {
      state.truncated = true;
      return { $truncated: true };
    }
    if (m.isFreedHeap(addr)) return { $handle: handleOf(process, addr), $collected: true };
    const cls = idx.resolveIsa(m.u64(addr));
    if (!cls) return undefined;

    if (cls.rawName === 'NSNull') return null;

    // Strings
    const str = readNSString(addr, o.maxString);
    if (str !== null) return str;

    // Numbers
    const num = readNSNumber(addr);
    if (num !== undefined) return num;

    const base = { $type: cls.name, $handle: handleOf(process, addr) };

    // Collections
    const col = readCollection(addr, o.maxItems);
    if (col) {
      if (col.kind === 'map') {
        return { ...base, $kind: 'map', size: col.size, entries: col.entries ?? [] };
      }
      const items = col.items.map((it) => {
        if ('decoded' in it) return it.decoded;
        if (it.structDesc) {
          if (depth <= 0) return { $type: it.structDesc.name };
          const sf = {};
          for (const f of it.structDesc.fields) {
            sf[f.name] = readTypedValue(it.structAddr + f.offset, '', f.mangledType, depth - 1, o, state, 8);
          }
          return { $type: it.structDesc.name, fields: sf };
        }
        if (it.rawPtr && m.ok(it.rawPtr, 8)) {
          const d = describeObject(it.rawPtr, depth, o, state);
          if (d !== undefined) return d;
        }
        return it.rawU64 !== undefined ? safeInt64(it.rawU64) : null;
      });
      return { ...base, $kind: col.kind, size: col.size, items, ...(col.size > items.length ? { $more: col.size - items.length } : {}) };
    }

    // Swift Observable/Published/Subject box classes
    if (cls.name.includes('Published.Publisher') || cls.name.includes('CurrentValueSubject')) {
      const valIvar = idx.allIvars(cls).find((iv) => iv.name === 'currentValue' || iv.name === '_value' || iv.name === 'value');
      if (valIvar) {
        return { ...base, $kind: 'Published', value: readTypedValue(addr + valIvar.offset, valIvar.type, valIvar.mangledType, depth, o, state, valIvar.size) };
      }
    }

    if (depth <= 0) return base;
    if (state.expanded.has(addr)) return { ...base, $seen: true };
    state.expanded.add(addr);

    const out = { ...base, fields: {} };
    const ivars = idx.allIvars(cls);
    let shown = 0;
    for (const iv of ivars) {
      if (iv.name === 'isa' || iv.name === 'refCounts' || iv.name === '_$observationRegistrar') continue;
      if (state.fields >= o.maxFields) { out.$more = ivars.length - shown; state.truncated = true; break; }
      const fieldName = iv.name;
      if (fieldName in out.fields) continue;
      state.fields++;
      shown++;
      out.fields[fieldName] = readTypedValue(addr + iv.offset, iv.type, iv.mangledType, depth - 1, o, state, iv.size);
    }
    return out;
  }

  function viewObject(addr, options = {}) {
    const o = limits(options);
    const state = { fields: 0, nodes: 0, truncated: false, deadline: now() + o.budgetMs, expanded: new Set() };
    const value = describeObject(addr, o.depth, o, state);
    return { value: value === undefined ? null : value, truncated: state.truncated, nodes: state.nodes };
  }

  /** Reads a field by path ('user.name', 'items.0.title', 'count', 'items.size') starting from `addr`. */
  function readFieldPath(addr, rawPath, options = {}) {
    const parts = Array.isArray(rawPath) ? rawPath.map(String) : String(rawPath ?? '').split('.').filter(Boolean);
    const o = limits(options);
    const state = { fields: 0, nodes: 0, truncated: false, deadline: now() + o.budgetMs, expanded: new Set() };
    if (!parts.length) return viewObject(addr, options).value;

    let curAddr = addr;
    let curVal = undefined; // set when we stepped into a primitive/inline value

    for (let i = 0; i < parts.length; i++) {
      const seg = parts[i];
      if (curVal !== undefined) {
        if (curVal && typeof curVal === 'object' && seg in curVal) { curVal = curVal[seg]; continue; }
        throw new PluginQueryError('bad-path', `Cannot read '${seg}' on value at '${parts.slice(0, i).join('.')}'`);
      }
      if (!curAddr || !m.ok(curAddr, 8)) {
        throw new PluginQueryError('bad-path', `Null object before '${seg}'`);
      }
      const cls = idx.resolveIsa(m.u64(curAddr));
      if (!cls) throw new PluginQueryError('bad-handle', `Address 0x${curAddr.toString(16)} is not a valid object`);

      // Collections: .size / .count or numeric index
      const col = readCollection(curAddr, o.maxItems);
      if (col) {
        if (seg === 'size' || seg === 'count') { curVal = col.size; continue; }
        if (/^\d+$/.test(seg)) {
          const ix = Number(seg);
          const fullCol = ix >= col.items.length ? readCollection(curAddr, ix + 1) : col;
          const item = fullCol?.items?.[ix];
          if (!item) return null;
          if ('decoded' in item) { curVal = item.decoded; continue; }
          if (item.structDesc) {
            const sf = {};
            for (const f of item.structDesc.fields) sf[f.name] = readTypedValue(item.structAddr + f.offset, '', f.mangledType, o.depth, o, state, 8);
            curVal = i === parts.length - 1 ? { $type: item.structDesc.name, fields: sf } : sf;
            continue;
          }
          if (item.rawPtr && m.ok(item.rawPtr, 8) && idx.resolveIsa(m.u64(item.rawPtr))) {
            curAddr = item.rawPtr;
            continue;
          }
          curVal = item.rawU64 !== undefined ? safeInt64(item.rawU64) : null;
          continue;
        }
      }

      // Find matching ivar / Swift stored property (also matches leading underscore `_prop` or Swift `$prop` backing storage)
      const ivars = idx.allIvars(cls);
      let iv = ivars.find((x) => x.name === seg)
        ?? ivars.find((x) => x.name === `_${seg}`)
        ?? ivars.find((x) => x.name === `__${seg}`)
        ?? ivars.find((x) => x.name === `$__lazy_storage_$_${seg}`);

      // Transparent unwrap if current object is a Published/Subject/State wrapper and caller asked for inner field
      if (!iv && (cls.name.includes('Published') || cls.name.includes('Subject') || cls.name.includes('State'))) {
        const innerIv = ivars.find((x) => x.name === 'currentValue' || x.name === '_value' || x.name === 'value' || x.name === 'storage');
        if (innerIv) {
          const innerPtr = m.ptr(curAddr + innerIv.offset);
          if (innerPtr && m.ok(innerPtr, 8)) {
            curAddr = innerPtr;
            if (seg === 'value') continue;
            i--; // retry same segment on unwrapped object
            continue;
          }
        }
      }

      if (!iv) {
        if (seg === 'value') {
          // Allow `.value` as identity on plain values
          continue;
        }
        throw new PluginQueryError('bad-path', `Field '${seg}' not found on ${cls.name} (available: ${ivars.slice(0, 12).map((x) => x.name).join(', ') || 'none'})`);
      }

      const fAddr = curAddr + iv.offset;
      const isLast = i === parts.length - 1;
      if (isLast) {
        return readTypedValue(fAddr, iv.type, iv.mangledType, o.depth, o, state, iv.size);
      }

      // Step into nested object or inline struct
      const enc = (iv.type ?? '').replace(/^[rnNoORV]+/, '');
      if (enc[0] === '{') {
        curVal = readTypedValue(fAddr, iv.type, iv.mangledType, 0, o, state, iv.size);
        continue;
      }
      const nextPtr = m.ptr(fAddr);
      if (!nextPtr) return null;
      curAddr = nextPtr;
    }

    if (curVal !== undefined) return curVal;
    return describeObject(curAddr, o.depth, o, state) ?? null;
  }

  /** Walks live MachProcess heap blocks (16-byte headers in malloc arenas & large regions), paginated by cursor. */
  function scanHeap({ match = null, limit = 50, after = 0, budgetMs = 40 } = {}) {
    const deadline = now() + Math.max(5, Math.min(150, Number(budgetMs) || 40));
    const maxItems = Math.max(1, Math.min(500, Number(limit) || 50));
    const regions = process.regions.filter((r) => r.name === 'malloc (arena)' || r.name === 'malloc (large)');
    const items = [];
    let scanned = 0;
    let cursor = Math.max(0, Number(after) || 0);
    // Encode cursor as a monotonically increasing block index across regions
    let blockIdx = 0;

    for (const reg of regions) {
      if (reg.name === 'malloc (arena)') {
        let pos = reg.start;
        while (pos + 32 <= reg.end) {
          if (!m.ok(pos, 16)) break;
          const size = Number(m.u64(pos));
          const mark = m.u32(pos + 8);
          if (mark === 0 || size < 16 || (size & 15) !== 0 || pos + 16 + size > reg.end) break;
          const addr = pos + 16;
          pos += 16 + size;
          if (mark !== HEAP_USED) continue;
          if (blockIdx++ < cursor) continue;
          scanned++;
          if (m.ok(addr, 8)) {
            const cls = idx.resolveIsa(m.u64(addr));
            if (cls && (!match || match(addr, cls, size))) {
              items.push({ addr, cls, size });
              if (items.length >= maxItems) return { items, scanned, done: false, next: blockIdx };
            }
          }
          if ((scanned & 255) === 0 && now() > deadline) {
            return { items, scanned, done: false, next: blockIdx };
          }
        }
      } else {
        // malloc (large): find header near reg.start
        for (let off = 0; off < 64 && reg.start + off + 16 < reg.end; off += 16) {
          const pos = reg.start + off;
          if (!m.ok(pos, 16)) break;
          if (m.u32(pos + 8) === HEAP_USED) {
            const size = Number(m.u64(pos));
            const addr = pos + 16;
            if (blockIdx++ >= cursor) {
              scanned++;
              const cls = m.ok(addr, 8) ? idx.resolveIsa(m.u64(addr)) : null;
              if (cls && (!match || match(addr, cls, size))) {
                items.push({ addr, cls, size });
                if (items.length >= maxItems) return { items, scanned, done: false, next: blockIdx };
              }
            }
            break;
          }
        }
      }
    }
    return { items, scanned, done: true, next: null };
  }

  return { m, idx, readNSString, readSwiftString, readNSNumber, readCollection, readTypedValue, describeObject, viewObject, readFieldPath, scanHeap };
}

// ---- Query Handlers (matching apk-browser-lab plugin-queries.js API) ----------------------------------------------
export function liveAddress(process, handle) {
  const addr = parseHandle(process, handle);
  const m = makeMem(process);
  if (m.isFreedHeap(addr)) {
    throw new PluginQueryError('collected', `object collected: ${handle} was freed (the app no longer references it)`);
  }
  if (!m.ok(addr, 8)) {
    throw new PluginQueryError('bad-handle', `Address for handle ${handle} is not mapped`);
  }
  const was = handleClasses.get(process)?.get(addr);
  if (was !== undefined && !sameObjectClass(process, heapClassWord(process, addr), was)) {
    throw new PluginQueryError('collected', `object collected: ${handle} was freed and its memory now holds another object`);
  }
  return addr;
}

/** Walks active UIWindow -> rootViewController -> presented / top / selected VC. */
export function readScreenControllers(process, reader = createReader(process)) {
  const { m, idx, readNSString, readCollection, scanHeap } = reader;
  const winScan = scanHeap({
    match: (_addr, cls) => idx.isSubclassOf(cls, 'UIWindow'),
    limit: 16,
    budgetMs: 40,
  });

  const roots = [];
  for (const { addr: winAddr, cls: winCls } of winScan.items) {
    const rootIv = idx.allIvars(winCls).find((iv) => iv.name === '_root' || iv.name === '_rootViewController');
    const rootVc = rootIv ? m.ptr(winAddr + rootIv.offset) : 0;
    if (rootVc && m.ok(rootVc, 8)) roots.push({ winAddr, rootVc });
  }

  const visited = new Set();
  function walkVC(vcAddr, depth = 0) {
    if (!vcAddr || depth > 16 || visited.has(vcAddr) || !m.ok(vcAddr, 8)) return null;
    const cls = idx.resolveIsa(m.u64(vcAddr));
    if (!cls) return null;
    visited.add(vcAddr);
    const ivars = idx.allIvars(cls);
    const ptrIvar = (names) => {
      for (const n of names) {
        const iv = ivars.find((x) => x.name === n);
        if (iv) { const p = m.ptr(vcAddr + iv.offset); if (p) return p; }
      }
      return 0;
    };
    const titlePtr = ptrIvar(['_title', 'title']);
    const title = titlePtr ? readNSString(titlePtr, 120) : null;
    const children = [];
    const childArrPtr = ptrIvar(['_children', '_childViewControllers', '_viewControllers']);
    if (childArrPtr) {
      const col = readCollection(childArrPtr, 64);
      for (const it of col?.items ?? []) {
        const child = it.rawPtr ? walkVC(it.rawPtr, depth + 1) : null;
        if (child) children.push(child);
      }
    }
    const presentedPtr = ptrIvar(['_presented', '_presentedViewController']);
    const presented = presentedPtr ? walkVC(presentedPtr, depth + 1) : null;
    if (presented) children.push(presented);
    return {
      addr: vcAddr,
      handle: handleOf(process, vcAddr),
      className: cls.name,
      library: cls.library,
      title,
      hidden: false,
      isSwiftUI: cls.name.includes('UIHostingController') || cls.name.includes('HostingController'),
      children,
      presented,
    };
  }

  const trees = roots.map((r) => walkVC(r.rootVc)).filter(Boolean);
  // Find active / topmost controller (prefer presented, else last nav/child, else root)
  let top = trees[trees.length - 1] ?? null;
  while (top) {
    if (top.presented) { top = top.presented; continue; }
    if (top.children.length && (top.className.includes('NavigationController') || top.className.includes('TabBarController'))) {
      top = top.children[top.children.length - 1];
      continue;
    }
    break;
  }
  return { top, trees, windows: winScan.items.map((w) => ({ handle: handleOf(process, w.addr), className: w.cls.name })) };
}

/**
 * The UIKit view hierarchy of the running app, read from guest memory (the Layout tab): every UIWindow on the heap, then each view's subviews
 * (UIView `_subviews`), its CALayer geometry (`_bounds`, `_position`, `_anchorPoint`, `_hidden`, `_opacity`), its text when it keeps one
 * (`_text`, `_title`, `_placeholder`) and the view controller whose view it is (walked from the window's `_root` through `_children`,
 * `_presented`, `_view`). These are the lab UIKit's own ivars; a view whose geometry cannot be read keeps `frame: null` and says why in `note`.
 * Nothing runs in the guest. The heap scan for windows is paged: `after` continues it; `done: false` with `next` means it stopped at its budget.
 * `windows` (handles from an earlier answer) skips the scan; `stale: true` answers that one of them is no longer a live UIWindow.
 * Returns { windows: [node], scan: { scanned, done, next, ms }, stale, maxNodes, truncated }.
 *   node: { handle, className, library, frame: [x, y, w, h] | null (superview coordinates), boundsOrigin: [x, y] | null, hidden, alpha, text, controller, children, childCount, note }
 */
export function readViewTree(process, { after = 0, budgetMs = 150, maxNodes = 3000, maxDepth = 64, windows: known = null } = {}, reader = createReader(process)) {
  const { m, idx, readNSString, readCollection, readTypedValue, scanHeap } = reader;
  const t0 = performance.now();
  const windows = [];
  const gesturesByView = new Map();
  let cursor = Math.max(0, Number(after) || 0), done = false, scanned = 0;

  const CONTROL_EVENTS = [
    [1 << 0, 'touchDown'], [1 << 1, 'touchDownRepeat'], [1 << 2, 'touchDragInside'], [1 << 3, 'touchDragOutside'],
    [1 << 6, 'touchUpInside'], [1 << 7, 'touchUpOutside'], [1 << 8, 'touchCancel'],
    [1 << 12, 'valueChanged'], [1 << 13, 'primaryActionTriggered'], [1 << 14, 'menuActionTriggered'],
    [1 << 16, 'editingDidBegin'], [1 << 17, 'editingChanged'], [1 << 18, 'editingDidEnd'], [1 << 19, 'editingDidEndOnExit'],
  ];
  const decodeControlEvents = (mask) => {
    const out = [];
    for (const [bit, label] of CONTROL_EVENTS) if ((mask & bit) !== 0) out.push(label);
    return out.length ? out : (mask ? [`0x${mask.toString(16)}`] : []);
  };
  const UI_HOOK_SELECTORS = new Set([
    'drawRect:', 'drawLayer:inContext:', 'layoutSubviews', 'updateConstraints', 'sizeThatFits:', 'intrinsicContentSize',
    'hitTest:withEvent:', 'pointInside:withEvent:', 'touchesBegan:withEvent:', 'touchesMoved:withEvent:', 'touchesEnded:withEvent:',
    'didMoveToWindow', 'didMoveToSuperview', 'traitCollectionDidChange:', 'tintColorDidChange',
    'viewDidLoad', 'viewWillAppear:', 'viewDidAppear:', 'viewWillDisappear:', 'viewWillLayoutSubviews', 'viewDidLayoutSubviews', 'loadView',
  ]);
  const SWIFTUI_HOST_RE = /Hosting(View|Controller)|_UIHostingView|_LabHosting/;

  const superChainCache = new Map();
  const superclassesOf = (cls) => {
    if (!cls) return [];
    if (superChainCache.has(cls.addr)) return superChainCache.get(cls.addr);
    const out = [];
    let cur = cls.superAddr ? idx.inspectClass(cls.superAddr) : null;
    for (let i = 0; cur && i < 10; i++) {
      out.push(cur.name);
      if (cur.name === 'NSObject' || !cur.superAddr || cur.superAddr === cur.addr) break;
      cur = idx.inspectClass(cur.superAddr);
    }
    superChainCache.set(cls.addr, out);
    return out;
  };
  const overridesCache = new Map();
  const appOverridesOf = (cls) => {
    if (!cls || cls.library) return [];
    if (overridesCache.has(cls.addr)) return overridesCache.get(cls.addr);
    const out = [], seen = new Set();
    let cur = cls;
    for (let i = 0; cur && !cur.library && i < 6; i++) {
      for (const meth of cur.methods ?? []) {
        if (!UI_HOOK_SELECTORS.has(meth.name) || seen.has(meth.name)) continue;
        seen.add(meth.name);
        out.push({
          selector: meth.name,
          definedIn: cur.name,
          image: cur.image ?? null,
          ...(meth.imp ? { addr: `0x${BigInt(meth.imp).toString(16)}` } : {}),
        });
      }
      if (!cur.superAddr || cur.superAddr === cur.addr) break;
      cur = idx.inspectClass(cur.superAddr);
    }
    overridesCache.set(cls.addr, out);
    return out;
  };

  // `windows`: handles of the windows an earlier full scan found: read again without scanning the heap, when every one is still a live UIWindow
  // (else `stale: true` and nothing is read: the caller scans again)
  if (Array.isArray(known) && known.length) {
    for (const h of known) {
      let addr = 0; try { addr = parseHandle(process, h); } catch { addr = 0; }
      const cls = addr && m.isUsedHeap(addr) ? idx.resolveIsa(m.u64(addr)) : null;
      if (!cls || !idx.isSubclassOf(cls, 'UIWindow')) return { windows: [], scan: { scanned: 0, done: false, next: null, ms: Math.round(performance.now() - t0) }, stale: true, maxNodes, truncated: false };
      windows.push({ addr, cls });
    }
    done = true;
  }
  const f64 = (addr) => bitsToF64(m.u64(addr));
  const ivarOf = (cls, names) => { const all = idx.allIvars(cls); for (const n of names) { const iv = all.find((x) => x.name === n); if (iv) return iv; } return null; };
  const recordGesture = (addr, cls) => {
    const vIv = ivarOf(cls, ['_view']);
    const viewPtr = vIv ? m.ptr(addr + vIv.offset) : 0;
    if (!viewPtr) return;
    const enIv = ivarOf(cls, ['_enabled']), nmIv = ivarOf(cls, ['_name']), tgtIv = ivarOf(cls, ['_targets']);
    const enabled = enIv ? m.u8(addr + enIv.offset) !== 0 : true;
    const namePtr = nmIv ? m.ptr(addr + nmIv.offset) : 0;
    const name = namePtr ? readNSString(namePtr, 120) : null;
    const targets = [];
    const arrPtr = tgtIv ? m.ptr(addr + tgtIv.offset) : 0;
    const col = arrPtr ? readCollection(arrPtr, 16) : null;
    for (const it of col?.items ?? []) {
      const pair = it.rawPtr ? readCollection(it.rawPtr, 4) : null;
      const valPtr = pair?.items?.[0]?.rawPtr ?? 0;
      const selPtr = pair?.items?.[1]?.rawPtr ?? 0;
      const selector = selPtr ? readNSString(selPtr, 160) : null;
      let targetPtr = 0;
      if (valPtr && m.ok(valPtr, 8)) {
        const vcls = idx.resolveIsa(m.u64(valPtr));
        const bIv = vcls && ivarOf(vcls, ['_bytes']);
        const bp = bIv ? m.ptr(valPtr + bIv.offset) : 0;
        if (bp && m.ok(bp, 8)) targetPtr = m.ptr(bp);
      }
      const tcls = targetPtr && m.ok(targetPtr, 8) ? idx.resolveIsa(m.u64(targetPtr)) : null;
      if (selector || tcls) {
        targets.push({
          targetClass: tcls?.name ?? null,
          targetHandle: targetPtr ? handleOf(process, targetPtr) : null,
          targetImage: tcls?.image ?? null,
          targetLibrary: tcls ? !!tcls.library : null,
          selector,
        });
      }
    }
    let list = gesturesByView.get(viewPtr);
    if (!list) { list = []; gesturesByView.set(viewPtr, list); }
    list.push({
      handle: handleOf(process, addr),
      className: cls.name,
      image: cls.image ?? null,
      library: !!cls.library,
      enabled,
      ...(name ? { name } : {}),
      targets,
    });
  };
  const deadline = t0 + Math.max(10, Math.min(2000, Number(budgetMs) || 150));
  while (!done && performance.now() < deadline) {
    const r = scanHeap({
      match: (_a, cls) => idx.isSubclassOf(cls, 'UIWindow') || idx.isSubclassOf(cls, 'UIGestureRecognizer'),
      limit: 256,
      after: cursor,
      budgetMs: Math.max(5, deadline - performance.now()),
    });
    scanned += r.scanned;
    for (const item of r.items) {
      if (idx.isSubclassOf(item.cls, 'UIWindow')) windows.push(item);
      else recordGesture(item.addr, item.cls);
    }
    if (r.done) done = true; else cursor = r.next;
  }
  if (Array.isArray(known) && known.length) {
    // Fast bounded gesture pass when reusing known windows
    const gr = scanHeap({ match: (_a, cls) => idx.isSubclassOf(cls, 'UIGestureRecognizer'), limit: 64, budgetMs: 20 });
    for (const item of gr.items) recordGesture(item.addr, item.cls);
  }
  // which controller owns which view (with full controller metadata: handle, image, title, overrides)
  const controllerOfView = new Map(), seenVC = new Set();
  const walkVC = (vc, depth) => {
    if (!vc || depth > 32 || seenVC.has(vc) || !m.ok(vc, 8)) return;
    const cls = idx.resolveIsa(m.u64(vc)); if (!cls) return;
    seenVC.add(vc);
    const titleIv = ivarOf(cls, ['_title', 'title']);
    const titlePtr = titleIv ? m.ptr(vc + titleIv.offset) : 0;
    const title = titlePtr ? readNSString(titlePtr, 120) : null;
    const vcInfo = {
      className: cls.name,
      handle: handleOf(process, vc),
      image: cls.image ?? null,
      library: !!cls.library,
      isSwift: !!cls.isSwift,
      ...(title ? { title } : {}),
      superclasses: superclassesOf(cls),
      overrides: appOverridesOf(cls),
    };
    const view = ivarOf(cls, ['_view']); const v = view ? m.ptr(vc + view.offset) : 0;
    if (v && !controllerOfView.has(v)) controllerOfView.set(v, vcInfo);
    for (const n of ['_children', '_childViewControllers', '_viewControllers', '_vcs']) {
      const iv = ivarOf(cls, [n]); const arr = iv ? m.ptr(vc + iv.offset) : 0;
      for (const it of (arr ? readCollection(arr, 256)?.items : null) ?? []) if (it.rawPtr) walkVC(it.rawPtr, depth + 1);
    }
    for (const n of ['_presented', '_presentedViewController']) { const iv = ivarOf(cls, [n]); const p = iv ? m.ptr(vc + iv.offset) : 0; if (p) walkVC(p, depth + 1); }
  };
  for (const { addr, cls } of windows) { const iv = ivarOf(cls, ['_root', '_rootViewController']); const root = iv ? m.ptr(addr + iv.offset) : 0; if (root) walkVC(root, 0); }

  const colorHexOf = (colorPtr) => {
    if (!colorPtr || !m.ok(colorPtr, 8)) return null;
    const ccls = idx.resolveIsa(m.u64(colorPtr)); if (!ccls) return null;
    if (!idx.isSubclassOf(ccls, 'UIColor')) return null;
    const nameIv = ivarOf(ccls, ['_name']);
    const namePtr = nameIv ? m.ptr(colorPtr + nameIv.offset) : 0;
    const colorName = namePtr ? readNSString(namePtr, 80) : null;
    const cIv = ivarOf(ccls, ['_c']), grayIv = ivarOf(ccls, ['_gray']);
    if (!cIv || !m.ok(colorPtr + cIv.offset, 32)) return colorName ? { name: colorName } : null;
    const isGray = grayIv ? m.u8(colorPtr + grayIv.offset) !== 0 : false;
    let r, g, b, a;
    if (isGray) {
      r = g = b = f64(colorPtr + cIv.offset);
      a = f64(colorPtr + cIv.offset + 8);
    } else {
      r = f64(colorPtr + cIv.offset);
      g = f64(colorPtr + cIv.offset + 8);
      b = f64(colorPtr + cIv.offset + 16);
      a = f64(colorPtr + cIv.offset + 24);
    }
    if (![r, g, b, a].every(Number.isFinite)) return colorName ? { name: colorName } : null;
    const clamp = (x) => Math.max(0, Math.min(255, Math.round(x * 255)));
    const hex = `#${clamp(r).toString(16).padStart(2, '0')}${clamp(g).toString(16).padStart(2, '0')}${clamp(b).toString(16).padStart(2, '0')}`;
    const alpha = Math.round(Math.max(0, Math.min(1, a)) * 100) / 100;
    if (alpha === 0 && !colorName) return null;
    return { hex, alpha, ...(colorName ? { name: colorName } : {}) };
  };
  const fontInfoOf = (fontPtr) => {
    if (!fontPtr || !m.ok(fontPtr, 8)) return null;
    const fcls = idx.resolveIsa(m.u64(fontPtr)); if (!fcls) return null;
    const szIv = ivarOf(fcls, ['_size']), nmIv = ivarOf(fcls, ['_name']), famIv = ivarOf(fcls, ['_family']), stIv = ivarOf(fcls, ['_textStyle']);
    const size = szIv ? Math.round(f64(fontPtr + szIv.offset) * 100) / 100 : null;
    const namePtr = nmIv ? m.ptr(fontPtr + nmIv.offset) : 0;
    const famPtr = famIv ? m.ptr(fontPtr + famIv.offset) : 0;
    const stPtr = stIv ? m.ptr(fontPtr + stIv.offset) : 0;
    const name = namePtr ? readNSString(namePtr, 100) : null;
    const family = famPtr ? readNSString(famPtr, 100) : null;
    const textStyle = stPtr ? readNSString(stPtr, 80) : null;
    if (!size && !name) return null;
    return { ...(name ? { name } : {}), ...(family ? { family } : {}), ...(size ? { size } : {}), ...(textStyle ? { textStyle: textStyle.replace(/^UICTFontTextStyle/, '') } : {}) };
  };
  const refSummaryOf = (ptr) => {
    if (!ptr || !m.ok(ptr, 8)) return null;
    const rcls = idx.resolveIsa(m.u64(ptr)); if (!rcls) return null;
    return { className: rcls.name, handle: handleOf(process, ptr), image: rcls.image ?? null, library: !!rcls.library };
  };
  const controlActionsOf = (view, cls) => {
    if (!idx.isSubclassOf(cls, 'UIControl')) return null;
    const actIv = ivarOf(cls, ['_actions']);
    const arrPtr = actIv ? m.ptr(view + actIv.offset) : 0;
    const col = arrPtr ? readCollection(arrPtr, 32) : null;
    if (!col?.items?.length) return null;
    const out = [];
    for (const it of col.items) {
      const itemPtr = it.rawPtr; if (!itemPtr || !m.ok(itemPtr, 8)) continue;
      const icls = idx.resolveIsa(m.u64(itemPtr)); if (!icls) continue;
      const tIv = ivarOf(icls, ['_target']), sIv = ivarOf(icls, ['_action']), evIv = ivarOf(icls, ['_events']), aoIv = ivarOf(icls, ['_actionObject']);
      const targetPtr = tIv ? m.ptr(itemPtr + tIv.offset) : 0;
      const selPtr = sIv ? m.ptr(itemPtr + sIv.offset) : 0;
      const selector = selPtr ? m.cstr(selPtr, 160) : null;
      const eventsMask = evIv ? Number(m.u64(itemPtr + evIv.offset)) : 0;
      const aoPtr = aoIv ? m.ptr(itemPtr + aoIv.offset) : 0;
      let actionId = null, actionTitle = null;
      if (aoPtr && m.ok(aoPtr, 8)) {
        const acls = idx.resolveIsa(m.u64(aoPtr));
        if (acls) {
          const idIv = ivarOf(acls, ['_identifier']), tiIv = ivarOf(acls, ['_title']);
          if (idIv) actionId = readNSString(m.ptr(aoPtr + idIv.offset), 120);
          if (tiIv) actionTitle = readNSString(m.ptr(aoPtr + tiIv.offset), 120);
        }
      }
      const tcls = targetPtr && m.ok(targetPtr, 8) ? idx.resolveIsa(m.u64(targetPtr)) : null;
      out.push({
        targetClass: tcls?.name ?? null,
        targetHandle: targetPtr ? handleOf(process, targetPtr) : null,
        targetImage: tcls?.image ?? null,
        targetLibrary: tcls ? !!tcls.library : null,
        selector: selector || null,
        events: decodeControlEvents(eventsMask),
        ...(actionTitle ? { actionTitle } : {}),
        ...(actionId ? { actionId } : {}),
      });
    }
    return out.length ? out : null;
  };
  const appFieldsOf = (addr, cls) => {
    if (!cls || cls.library) return null;
    const previewLimits = limits({ depth: 1, maxFields: 10, maxItems: 4, maxString: 80, budgetMs: 8 });
    const fState = { fields: 0, nodes: 0, truncated: false, deadline: performance.now() + 8, expanded: new Set() };
    const fields = [];
    let cur = cls;
    for (let g = 0; cur && !cur.library && g < 4 && fields.length < 10; g++) {
      for (const iv of cur.ivars ?? []) {
        if (fields.length >= 10 || performance.now() > fState.deadline) break;
        if (iv.name.startsWith('_$')) continue;
        try {
          const val = readTypedValue(addr + iv.offset, iv.type, iv.mangledType, 0, previewLimits, fState, iv.size || 8);
          let text;
          if (val === null || val === undefined) text = 'nil';
          else if (typeof val === 'string') text = `"${val.length > 64 ? `${val.slice(0, 64)}…` : val}"`;
          else if (typeof val === 'number' || typeof val === 'boolean') text = String(val);
          else if (typeof val === 'object' && val.className) text = val.preview ? `${val.className}(${val.preview})` : val.className;
          else text = JSON.stringify(val).slice(0, 80);
          fields.push({ name: iv.name, value: text, definedIn: cur.name });
        } catch { /* skip unreadable ivar */ }
      }
      if (!cur.superAddr || cur.superAddr === cur.addr) break;
      cur = idx.inspectClass(cur.superAddr);
    }
    return fields.length ? fields : null;
  };

  let nodes = 0, truncated = false;
  const visited = new Set();
  const round2 = (x) => Math.round(x * 100) / 100;
  const textOf = (addr, cls) => {
    for (const n of ['_text', '_title', '_placeholder']) {
      const iv = ivarOf(cls, [n]); if (!iv || !(iv.type ?? '').startsWith('@')) continue;
      const p = m.ptr(addr + iv.offset); const s = p ? readNSString(p, 200) : null;
      if (s) return s;
    }
    const cfgIv = ivarOf(cls, ['_config']);
    if (cfgIv && (cfgIv.type ?? '').startsWith('@')) {
      const cfg = m.ptr(addr + cfgIv.offset);
      if (cfg && m.ok(cfg, 8)) {
        const ccls = idx.resolveIsa(m.u64(cfg));
        const tIv = ccls && ivarOf(ccls, ['_title']);
        const tp = tIv ? m.ptr(cfg + tIv.offset) : 0;
        const ts = tp ? readNSString(tp, 200) : null;
        if (ts) return ts;
      }
    }
    return null;
  };
  const imageInfoOf = (imgAddr) => {
    if (!imgAddr || !m.ok(imgAddr, 8)) return null;
    const icls = idx.resolveIsa(m.u64(imgAddr)); if (!icls) return null;
    for (const field of ['_catalogName', '_glyphName', '_symbol']) {
      const iv = ivarOf(icls, [field]); if (!iv) continue;
      const p = m.ptr(imgAddr + iv.offset);
      const s = p ? readNSString(p, 160) : null;
      if (s) return { imageName: s, isSymbol: field === '_symbol' || field === '_glyphName' };
    }
    return null;
  };
  const layerGeometry = (layer, lcls) => {
    const b = lcls && ivarOf(lcls, ['_bounds']), pos = lcls && ivarOf(lcls, ['_position']), ap = lcls && ivarOf(lcls, ['_anchorPoint']);
    if (!b || !pos || !ap) return { frame: null, note: `its layer (${lcls?.name ?? 'unknown class'}) has no _bounds/_position/_anchorPoint ivars: the frame is not readable` };
    const w = f64(layer + b.offset + 16), h = f64(layer + b.offset + 24), px = f64(layer + pos.offset), py = f64(layer + pos.offset + 8);
    const ax = f64(layer + ap.offset), ay = f64(layer + ap.offset + 8);
    const hid = ivarOf(lcls, ['_hidden']), op = ivarOf(lcls, ['_opacity']);
    return {
      frame: [round2(px - ax * w), round2(py - ay * h), round2(w), round2(h)],
      bounds: [round2(f64(layer + b.offset)), round2(f64(layer + b.offset + 8))],
      hidden: hid ? m.u8(layer + hid.offset) !== 0 : false,
      alpha: op ? Math.round(bitsToF32(m.u32(layer + op.offset)) * 100) / 100 : 1,
    };
  };
  function geometry(view, cls) {
    const layerIv = ivarOf(cls, ['_layer']);
    const layer = layerIv ? m.ptr(view + layerIv.offset) : 0;
    if (!layer) return { layer: 0, lcls: null, frame: null, note: 'no _layer ivar on this view: its frame is not readable' };
    const lcls = idx.resolveIsa(m.u64(layer));
    return { layer, lcls, ...layerGeometry(layer, lcls) };
  }
  const rectFromNSValue = (valAddr) => {
    if (!valAddr || !m.ok(valAddr, 8)) return null;
    const vcls = idx.resolveIsa(m.u64(valAddr)); if (!vcls) return null;
    const bIv = ivarOf(vcls, ['_bytes']), sIv = ivarOf(vcls, ['_size']);
    const sz = sIv ? Number(m.u64(valAddr + sIv.offset)) : 0;
    const bp = bIv ? m.ptr(valAddr + bIv.offset) : 0;
    if (!bp || (sz && sz < 32) || !m.ok(bp, 32)) return null;
    return [round2(f64(bp)), round2(f64(bp + 8)), round2(f64(bp + 16)), round2(f64(bp + 24))];
  };
  let subNodeCount = 0;
  const maxSubNodes = Math.max(500, maxNodes);
  function collectLayerSubitems(layer, lcls, childViewSet, depth) {
    if (!layer || !lcls || depth > 16 || subNodeCount >= maxSubNodes) return [];
    const subIv = ivarOf(lcls, ['_sublayers']);
    const arr = subIv ? m.ptr(layer + subIv.offset) : 0;
    const col = arr ? readCollection(arr, 512) : null;
    if (!col?.items?.length) return [];
    const out = [];
    for (const it of col.items) {
      if (subNodeCount >= maxSubNodes) break;
      const sl = it.rawPtr; if (!sl || !m.ok(sl, 8)) continue;
      const slCls = idx.resolveIsa(m.u64(sl)); if (!slCls) continue;
      const delIv = ivarOf(slCls, ['_delegate']);
      const del = delIv ? m.ptr(sl + delIv.offset) : 0;
      if (del && childViewSet.has(del)) continue;   // view-backed layers are already listed as UIView children
      subNodeCount++;
      const g = layerGeometry(sl, slCls);
      const strIv = ivarOf(slCls, ['_string']);
      const strPtr = strIv && (strIv.type ?? '').startsWith('@') ? m.ptr(sl + strIv.offset) : 0;
      const txt = strPtr ? readNSString(strPtr, 200) : null;
      const kids = collectLayerSubitems(sl, slCls, childViewSet, depth + 1);
      out.push({ kind: 'layer', handle: handleOf(process, sl), className: slCls.name, frame: g.frame, boundsOrigin: g.bounds ?? null, hidden: g.hidden ?? false, alpha: g.alpha ?? 1, text: txt, subitems: kids });
    }
    return out;
  }
  function controlSubitems(view, cls, frame) {
    if (subNodeCount >= maxSubNodes) return [];
    const out = [];
    if (idx.isSubclassOf(cls, 'UITabBar')) {
      const itemsIv = ivarOf(cls, ['_items']), selIv = ivarOf(cls, ['_selected']);
      const arr = itemsIv ? m.ptr(view + itemsIv.offset) : 0;
      const col = arr ? readCollection(arr, 64) : null;
      const items = col?.items ?? [];
      const sel = selIv ? Number(m.u64(view + selIv.offset)) : -1;
      const n = Math.max(items.length, 1), w = frame?.[2] ?? 402;
      const capW = n === 2 ? 188 : n === 3 ? 275 : n >= 4 ? Math.max(80, w - 42) : 103.33;
      const pillW = n <= 3 ? 94 : n === 4 ? 97.33 : 76.33;
      const firstCenter = (w - capW) / 2 + 4.67 + pillW / 2, lastCenter = (w + capW) / 2 - 4.67 - pillW / 2;
      for (let i = 0; i < items.length && subNodeCount < maxSubNodes; i++) {
        const ptr = items[i].rawPtr; if (!ptr || !m.ok(ptr, 8)) continue;
        const icls = idx.resolveIsa(m.u64(ptr)); if (!icls) continue;
        const tIv = ivarOf(icls, ['_title']), imIv = ivarOf(icls, ['_image']);
        const title = tIv ? readNSString(m.ptr(ptr + tIv.offset), 120) : null;
        const img = imIv ? imageInfoOf(m.ptr(ptr + imIv.offset)) : null;
        const cx = items.length > 1 ? firstCenter + (lastCenter - firstCenter) * i / (items.length - 1) : w / 2;
        subNodeCount++;
        out.push({ kind: 'item', handle: handleOf(process, ptr), className: icls.name, frame: [round2(cx - pillW / 2), 4, round2(pillW), 53.67], text: title, ...(img ?? {}), detail: i === sel ? 'selected' : null });
      }
    } else if (idx.isSubclassOf(cls, 'UINavigationBar')) {
      const backIv = ivarOf(cls, ['_back']), itemIv = ivarOf(cls, ['_item']), slotsIv = ivarOf(cls, ['_slots']);
      const navItem = itemIv ? m.ptr(view + itemIv.offset) : 0;
      let showsBack = backIv ? m.u8(view + backIv.offset) !== 0 : false;
      if (showsBack && navItem && m.ok(navItem, 8)) {
        const nicls = idx.resolveIsa(m.u64(navItem));
        const hidesIv = nicls && ivarOf(nicls, ['_hidesBack']);
        const leftIv = nicls && ivarOf(nicls, ['_left']), supIv = nicls && ivarOf(nicls, ['_supplementBack']);
        const leftCol = leftIv ? readCollection(m.ptr(navItem + leftIv.offset), 32) : null;
        if (hidesIv && m.u8(navItem + hidesIv.offset) !== 0) showsBack = false;
        else if (leftCol?.size && !(supIv && m.u8(navItem + supIv.offset) !== 0)) showsBack = false;
      }
      if (showsBack && subNodeCount < maxSubNodes) {
        subNodeCount++;
        out.push({ kind: 'item', className: 'UINavigationBarBackButton', frame: [16, 0, 44, 44], imageName: 'chevron.backward', isSymbol: true });
      }
      const slotsArr = slotsIv ? m.ptr(view + slotsIv.offset) : 0;
      const slotsCol = slotsArr ? readCollection(slotsArr, 64) : null;
      for (const s of slotsCol?.items ?? []) {
        if (subNodeCount >= maxSubNodes) break;
        const pairCol = s.rawPtr ? readCollection(s.rawPtr, 4) : null;
        const btn = pairCol?.items?.[0]?.rawPtr, val = pairCol?.items?.[1]?.rawPtr;
        if (!btn || !m.ok(btn, 8)) continue;
        const bcls = idx.resolveIsa(m.u64(btn)); if (!bcls) continue;
        const cvIv = ivarOf(bcls, ['_customView']);
        if (cvIv && m.ptr(btn + cvIv.offset)) continue;   // customView is already in _subviews
        const tIv = ivarOf(bcls, ['_title']), imIv = ivarOf(bcls, ['_image']);
        const title = tIv ? readNSString(m.ptr(btn + tIv.offset), 120) : null;
        const img = imIv ? imageInfoOf(m.ptr(btn + imIv.offset)) : null;
        subNodeCount++;
        out.push({ kind: 'item', handle: handleOf(process, btn), className: bcls.name, frame: rectFromNSValue(val), text: title, ...(img ?? {}) });
      }
    } else if (idx.isSubclassOf(cls, 'UISegmentedControl')) {
      const titlesIv = ivarOf(cls, ['_titles']), selIv = ivarOf(cls, ['_selected']);
      const arr = titlesIv ? m.ptr(view + titlesIv.offset) : 0;
      const col = arr ? readCollection(arr, 64) : null;
      const segs = col?.items ?? [];
      const sel = selIv ? Number(BigInt.asIntN(64, m.u64(view + selIv.offset))) : -1;
      const w = frame?.[2] ?? 0, h = frame?.[3] ?? 32, n = segs.length;
      for (let i = 0; i < n && subNodeCount < maxSubNodes; i++) {
        const ptr = segs[i].rawPtr;
        const title = ptr ? readNSString(ptr, 120) : null;
        const img = !title && ptr ? imageInfoOf(ptr) : null;
        subNodeCount++;
        out.push({ kind: 'item', className: 'UISegment', frame: w > 0 ? [round2(i * w / n), 0, round2(w / n), round2(h)] : null, text: title, ...(img ?? {}), detail: i === sel ? 'selected' : null });
      }
    }
    return out;
  }
  function node(view, depth, activeController = null) {
    if (!view || !m.ok(view, 8)) return null;
    const cls = idx.resolveIsa(m.u64(view)); if (!cls) return null;
    if (visited.has(view)) return { handle: handleOf(process, view), className: cls.name, frame: null, children: [], childCount: 0, note: 'already shown above (a cycle in _subviews)' };
    visited.add(view); nodes++;
    const g = geometry(view, cls);
    const vcInfo = controllerOfView.get(view) ?? null;
    const nextController = vcInfo ?? activeController;
    const overrides = appOverridesOf(cls);
    const supers = superclassesOf(cls);
    const out = {
      handle: handleOf(process, view),
      className: cls.name,
      library: cls.library,
      image: cls.image ?? null,
      isSwift: !!cls.isSwift,
      ...(supers.length ? { superclasses: supers } : {}),
      ...(overrides.length ? { overrides } : {}),
      frame: g.frame,
      boundsOrigin: g.bounds ?? null,
      hidden: g.hidden ?? false,
      alpha: g.alpha ?? 1,
      text: textOf(view, cls),
      controller: vcInfo?.className ?? null,
      ...(vcInfo ? { controllerInfo: vcInfo } : {}),
      ...(nextController ? { ownerController: { className: nextController.className, handle: nextController.handle, image: nextController.image, library: nextController.library, ...(nextController.title ? { title: nextController.title } : {}) } } : {}),
      ...(SWIFTUI_HOST_RE.test(cls.name) ? { isSwiftUIHost: true } : {}),
      children: [],
      childCount: 0,
      note: g.note ?? null,
    };

    // Visual, typography, tag & layer details
    const tagIv = ivarOf(cls, ['_tag']);
    if (tagIv) { const tVal = Number(BigInt.asIntN(64, m.u64(view + tagIv.offset))); if (tVal !== 0) out.tag = tVal; }
    const uieIv = ivarOf(cls, ['_userInteractionEnabled']);
    if (uieIv && m.u8(view + uieIv.offset) === 0) out.userInteractionEnabled = false;
    const bgIv = ivarOf(cls, ['_backgroundColor']);
    if (bgIv) { const bg = colorHexOf(m.ptr(view + bgIv.offset)); if (bg) out.backgroundColor = bg; }
    if (g.layer && g.lcls) {
      const crIv = ivarOf(g.lcls, ['_cornerRadius']), bwIv = ivarOf(g.lcls, ['_borderWidth']), mtbIv = ivarOf(g.lcls, ['_masksToBounds']);
      const cornerRadius = crIv ? round2(f64(g.layer + crIv.offset)) : 0;
      const borderWidth = bwIv ? round2(f64(g.layer + bwIv.offset)) : 0;
      const masksToBounds = mtbIv ? m.u8(g.layer + mtbIv.offset) !== 0 : false;
      if (masksToBounds) out.clipsToBounds = true;
      if (cornerRadius > 0 || borderWidth > 0 || (g.lcls.name !== 'CALayer' && !g.lcls.library)) {
        out.layer = { className: g.lcls.name, ...(cornerRadius > 0 ? { cornerRadius } : {}), ...(borderWidth > 0 ? { borderWidth } : {}) };
      }
    }

    // View-specific typography, control actions, delegates & reuse ids
    if (idx.isSubclassOf(cls, 'UILabel') || idx.isSubclassOf(cls, 'UITextField')) {
      const fIv = ivarOf(cls, ['_font']), tcIv = ivarOf(cls, ['_textColor']), nlIv = ivarOf(cls, ['_numberOfLines']);
      const fi = fIv ? fontInfoOf(m.ptr(view + fIv.offset)) : null;
      if (fi) out.font = fi;
      const tc = tcIv ? colorHexOf(m.ptr(view + tcIv.offset)) : null;
      if (tc) out.textColor = tc;
      if (nlIv) { const nl = Number(BigInt.asIntN(64, m.u64(view + nlIv.offset))); if (nl !== 1) out.numberOfLines = nl; }
    } else if (idx.isSubclassOf(cls, 'UIButton')) {
      const tlIv = ivarOf(cls, ['_titleLabel']);
      const tlPtr = tlIv ? m.ptr(view + tlIv.offset) : 0;
      if (tlPtr && m.ok(tlPtr, 8)) {
        const tlCls = idx.resolveIsa(m.u64(tlPtr));
        const fIv = tlCls && ivarOf(tlCls, ['_font']);
        const fi = fIv ? fontInfoOf(m.ptr(tlPtr + fIv.offset)) : null;
        if (fi) out.font = fi;
      }
    }
    if (idx.isSubclassOf(cls, 'UIImageView')) {
      const imIv = ivarOf(cls, ['_configured']) || ivarOf(cls, ['_image']);
      const imPtr = (ivarOf(cls, ['_configured']) && m.ptr(view + ivarOf(cls, ['_configured']).offset)) || (ivarOf(cls, ['_image']) ? m.ptr(view + ivarOf(cls, ['_image']).offset) : 0);
      const imInfo = imPtr ? imageInfoOf(imPtr) : null;
      if (imInfo) Object.assign(out, imInfo);
      void imIv;
    } else if (idx.isSubclassOf(cls, 'UISwitch')) {
      const onIv = ivarOf(cls, ['_on']);
      if (onIv) out.detail = m.u8(view + onIv.offset) !== 0 ? 'on' : 'off';
    }
    if (idx.isSubclassOf(cls, 'UIControl')) {
      const enIv = ivarOf(cls, ['_enabled']), selIv = ivarOf(cls, ['_selected']);
      const flags = [];
      if (enIv && m.u8(view + enIv.offset) === 0) flags.push('disabled');
      if (selIv && m.u8(view + selIv.offset) !== 0) flags.push('selected');
      if (flags.length) out.controlState = flags.join(', ');
      const actions = controlActionsOf(view, cls);
      if (actions) out.actions = actions;
    }
    const gestures = gesturesByView.get(view);
    if (gestures?.length) out.gestures = gestures;

    const dsIv = ivarOf(cls, ['_dataSource']);
    if (dsIv) { const ds = refSummaryOf(m.ptr(view + dsIv.offset)); if (ds) out.dataSource = ds; }
    const delIv = ivarOf(cls, ['_tvDelegate', '_delegate']);
    if (delIv) { const del = refSummaryOf(m.ptr(view + delIv.offset)); if (del && del.handle !== out.handle) out.delegate = del; }
    const ridIv = ivarOf(cls, ['_reuseIdentifier']);
    if (ridIv) { const rid = readNSString(m.ptr(view + ridIv.offset), 120); if (rid) out.reuseIdentifier = rid; }

    // App-defined subclass live ivars (shows live data driving custom UIViews)
    if (!cls.library && !out.isSwiftUIHost) {
      const af = appFieldsOf(view, cls);
      if (af) out.appFields = af;
    }

    const sub = ivarOf(cls, ['_subviews']); const arr = sub ? m.ptr(view + sub.offset) : 0;
    const col = arr ? readCollection(arr, 4096) : null;
    if (sub && arr && !col) out.note = [out.note, 'its _subviews array could not be read'].filter(Boolean).join('; ');
    out.childCount = col?.size ?? 0;
    const childPtrs = new Set();
    for (const it of col?.items ?? []) if (it.rawPtr) childPtrs.add(it.rawPtr);
    if (depth >= maxDepth && out.childCount) { truncated = true; out.note = [out.note, `children not read: depth limit ${maxDepth}`].filter(Boolean).join('; '); return out; }
    for (const it of col?.items ?? []) {
      if (nodes >= maxNodes) { truncated = true; break; }
      const c = it.rawPtr ? node(it.rawPtr, depth + 1, nextController) : null;
      if (c) out.children.push(c);
    }
    const subitems = [...controlSubitems(view, cls, g.frame), ...collectLayerSubitems(g.layer, g.lcls, childPtrs, 0)];
    if (subitems.length) out.subitems = subitems;
    return out;
  }
  const trees = windows.map(({ addr, cls }) => {
    const n = node(addr, 0, null); if (!n) return null;
    const lvl = ivarOf(cls, ['_level']); if (lvl && (lvl.type ?? '') === 'd') n.level = f64(addr + lvl.offset);
    return n;
  }).filter(Boolean);
  return { windows: trees, scan: { scanned, done, next: done ? null : cursor, ms: Math.round(performance.now() - t0) }, maxNodes, truncated };
}

const NON_CODE_SWIFT_SUFFIX = /(?:Mn|Ma|MN|Mf|Mm|MF|MV|MXM|WV|WP|Wvd|Mc|Mp|TL|M[RdLl]|H[nrc]|_WZ|_Wz|W[lL]|WO[chy]|WT|w[A-Za-z]{2}|fA\d*_)$/;

/** Extracts CamelCase / underscore-delimited words (>= 2 chars) matching Swift 5 mangling word-substitution table. */
function pushSwiftWords(id, words) {
  let i = 0;
  const n = id.length;
  const isUpper = (c) => c >= 'A' && c <= 'Z';
  const isLower = (c) => c >= 'a' && c <= 'z';
  const isDigit = (c) => c >= '0' && c <= '9';
  while (i < n) {
    while (i < n && id[i] === '_') i++;
    if (i >= n) break;
    const start = i;
    if (isDigit(id[i])) {
      while (i < n && isDigit(id[i])) i++;
    } else if (isUpper(id[i])) {
      i++;
      if (i < n && isUpper(id[i])) {
        while (i < n && isUpper(id[i])) i++;
        if (i < n && isLower(id[i])) i--;
      } else {
        while (i < n && isLower(id[i])) i++;
      }
    } else if (isLower(id[i])) {
      while (i < n && isLower(id[i])) i++;
    } else {
      i++;
    }
    if (i - start >= 2) words.push(id.slice(start, i));
  }
}

/** Reads one Swift 5 mangled identifier (plain `<len><chars>` or `0`-prefixed word-substituted) at `state.pos`. */
function readSwiftIdentifier(str, state, words) {
  const isDigit = (c) => c >= '0' && c <= '9';
  if (state.pos >= str.length || !isDigit(str[state.pos])) return null;
  if (str[state.pos] !== '0') {
    let digits = '';
    while (state.pos < str.length && isDigit(str[state.pos])) digits += str[state.pos++];
    const len = Number(digits);
    if (!(len > 0) || state.pos + len > str.length) return null;
    const id = str.slice(state.pos, state.pos + len);
    state.pos += len;
    pushSwiftWords(id, words);
    return id;
  }
  state.pos++; // consume leading '0'
  let out = '';
  let hasWordSubsts = true;
  while (state.pos < str.length) {
    const ch = str[state.pos];
    if (ch === '0') {
      state.pos++;
      return out || null;
    }
    if (isDigit(ch)) {
      let digits = '';
      while (state.pos < str.length && isDigit(str[state.pos])) digits += str[state.pos++];
      const len = Number(digits);
      if (!(len > 0) || state.pos + len > str.length) return null;
      const chunk = str.slice(state.pos, state.pos + len);
      state.pos += len;
      out += chunk;
      pushSwiftWords(chunk, words);
      if (!hasWordSubsts) return out;
      continue;
    }
    if (hasWordSubsts && ch >= 'a' && ch <= 'z') {
      const idx = ch.charCodeAt(0) - 97;
      if (idx >= words.length) return null;
      out += words[idx];
      state.pos++;
      continue;
    }
    if (hasWordSubsts && ch >= 'A' && ch <= 'Z') {
      const idx = ch.charCodeAt(0) - 65;
      if (idx >= words.length) return null;
      out += words[idx];
      state.pos++;
      hasWordSubsts = false;
      continue;
    }
    return null;
  }
  return out || null;
}

/**
 * Decodes the owning Swift module + nominal type path from a Swift 5 mangled symbol (including word-substituted names
 * like `_$s10LabCounter0B4ViewV4bodyQrvg` -> `{ owner: 'LabCounter.CounterView', tail: '4bodyQrvg', words }`).
 */
export function decodeSwiftSymbolOwner(sym) {
  let start = 0;
  if (sym.startsWith('_$s')) start = 3;
  else if (sym.startsWith('$s')) start = 2;
  else if (sym.startsWith('_$S')) start = 3;
  else if (sym.startsWith('$S')) start = 2;
  else return null;

  const state = { pos: start };
  const words = [];
  const mod = readSwiftIdentifier(sym, state, words);
  if (!mod) return null;

  const parts = [mod];
  let lastOwner = null;
  let lastTailPos = state.pos;
  while (parts.length < 5) {
    const saved = state.pos;
    const savedWordsLen = words.length;
    const seg = readSwiftIdentifier(sym, state, words);
    if (!seg) { state.pos = saved; words.length = savedWordsLen; break; }
    const kind = sym[state.pos];
    if (kind === 'C' || kind === 'V' || kind === 'O') {
      state.pos++;
      parts.push(seg);
      lastOwner = parts.join('.');
      lastTailPos = state.pos;
    } else {
      state.pos = saved;
      words.length = savedWordsLen;
      break;
    }
  }
  if (!lastOwner) return null;
  return {
    owner: lastOwner,
    module: mod,
    parts,
    tail: sym.slice(lastTailPos),
    words,
  };
}

/** Extracts a concise human-readable member name from a Swift 5 mangled symbol after its `Module.Type[CVO]` prefix. */
export function parseSwiftMemberTail(tail, sym, words = []) {
  if (!tail || NON_CODE_SWIFT_SUFFIX.test(tail)) return null;
  const state = { pos: 0 };
  const localWords = words.slice();
  const peek = (k = 0) => tail[state.pos + k] ?? '';
  const isDigit = (c) => c >= '0' && c <= '9';
  const readId = () => readSwiftIdentifier(tail, state, localWords);

  if (isDigit(peek())) {
    const saved = state.pos, wl = localWords.length;
    const maybeMod = readId();
    if (maybeMod && peek() === 'E') state.pos++;
    else { state.pos = saved; localWords.length = wl; }
  } else if (peek() === 'E') {
    state.pos++;
  }

  const skipPrivateDisc = () => {
    if (!isDigit(peek())) return false;
    const saved = state.pos, wl = localWords.length;
    const id = readId();
    if (id && id.startsWith('_') && peek() === 'L' && peek(1) === 'L') { state.pos += 2; return true; }
    state.pos = saved; localWords.length = wl;
    return false;
  };
  skipPrivateDisc();

  const member = readId();
  if (member) skipPrivateDisc();

  const rest = tail.slice(state.pos);
  const closureMatches = [...tail.matchAll(/f[Uu](\d*)_/g)];
  const isClosure = closureMatches.length > 0;
  const isThunk = /(?:TA|Ta|To|TW|Tj|TR|Tr)$/.test(tail);
  const isStatic = /Z(?:[A-Z]|$)/.test(rest);

  let closureSuffix = '';
  if (isClosure) {
    const isAction = /yyScMYccfU|yyccfU/.test(tail);
    const nums = closureMatches.map((m) => (Number(m[1] || 0)) + 1);
    const tag = nums.join('.');
    closureSuffix = isAction ? ` (action #${tag})` : ` (closure #${tag})`;
  }

  if (member) {
    let accessor = null;
    if (/v[gG](?:[A-Z]|$)/.test(rest) || /vg$/.test(rest) || /Qrvg/.test(rest) || rest.includes('vg')) accessor = 'getter';
    else if (/v[sS](?:[A-Z]|$)/.test(rest) || rest.includes('vs')) accessor = 'setter';
    else if (/v[iI](?:[A-Z]|$)/.test(rest) || rest.endsWith('vi')) accessor = 'init';
    else if (/vM(?:[A-Z]|$)/.test(rest)) accessor = 'modify';
    else if (/vW(?:[A-Z]|$)/.test(rest)) accessor = 'didSet';
    else if (/vw(?:[A-Z]|$)/.test(rest)) accessor = 'willSet';
    else if (/f[Cc]/.test(rest) && !isClosure) accessor = 'init';
    const label = accessor === 'init' && !member.startsWith('_') && !rest.endsWith('vi') ? `init(${member}:)${closureSuffix}`
      : accessor === 'init' && rest.endsWith('vi') ? `${member}.defaultValue`
      : accessor && !isClosure ? `${member}.${accessor}`
      : `${member}${closureSuffix}`;
    return { name: member, displayName: label, accessor: rest.endsWith('vi') ? 'getter' : accessor, isClosure, isThunk, isStatic, symbol: sym };
  }
  if (/^(?:AC)?[A-Za-z0-9_]*f[Cc]/.test(tail)) {
    return { name: 'init', displayName: `init${closureSuffix}`, accessor: 'init', isClosure, isThunk, isStatic: false, symbol: sym };
  }
  if (/^fD/.test(tail)) {
    return { name: 'deinit', displayName: 'deinit', accessor: 'deinit', isClosure: false, isThunk, isStatic: false, symbol: sym };
  }
  return null;
}

/**
 * Enriches SwiftUI ViewGraph tree nodes (returned by _swiftui_lab_copy_view_tree_json) with Mach-O image provenance,
 * Swift declared stored fields (__swift5_fieldmd), and compiled Swift methods (body, init, handlers) from symtab.
 * Cached per process so repeated layout captures stay < 1 ms.
 */
export function enrichSwiftUITree(process, roots) {
  if (!process || !Array.isArray(roots) || !roots.length) return roots;
  const idx = getClassIndex(process);
  const dyld = process.dyld;
  const imgCount = dyld?.images?.length ?? 0;

  let cache = process._swiftuiProvCache;
  if (!cache || cache.imgCount !== imgCount) {
    const byType = new Map(); // "Module.Name" or "Name" -> { image, fields, methods }
    const addDesc = (d) => {
      if (!d?.name) return;
      const entry = byType.get(d.name) ?? { image: d.image?.shortName ?? null, fields: [], methods: [] };
      if (!entry.image && d.image?.shortName) entry.image = d.image.shortName;
      if (!entry.fields.length && d.fields?.length) {
        entry.fields = d.fields.slice(0, 16).map((f) => f.name).filter(Boolean);
      }
      byType.set(d.name, entry);
      const short = d.name.split('.').pop();
      if (short && !byType.has(short)) byType.set(short, entry);
    };
    for (const d of idx.swiftDescs.values()) addDesc(d);
    for (const c of idx.byAddr.values()) {
      if (c.library) continue;
      const entry = byType.get(c.name) ?? { image: c.image ?? null, fields: [], methods: [] };
      if (!entry.image && c.image) entry.image = c.image;
      if (!entry.fields.length && c.ivars?.length) entry.fields = c.ivars.slice(0, 16).map((iv) => iv.name);
      byType.set(c.name, entry);
    }

    // Index executable Swift symbols in non-system Mach-O images using full Swift 5 word-substitution decoding
    const nonSysImages = (dyld?.images ?? []).filter((img) => !isSystemImage(img));
    for (const img of nonSysImages) {
      const symtab = img.m?.symtab;
      if (!symtab || !img.m?.bytes) continue;
      try {
        const bytes = img.m.bytes, dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const end = symtab.stroff + symtab.strsize;
        if (symtab.symoff + 16 * symtab.nsyms > bytes.length || end > bytes.length) continue;
        const textSeg = img.m?.segments?.find((s) => s.name === '__TEXT');
        const textSec = textSeg?.sections?.find((s) => (s.name ?? s.sectname) === '__text');
        const textStart = textSec ? textSec.addr : (textSeg ? textSeg.vmaddr : 0);
        const textEnd = textSec ? textSec.addr + textSec.size : (textSeg ? textSeg.vmaddr + textSeg.vmsize : Infinity);
        for (let i = 0, off = symtab.symoff; i < symtab.nsyms; i++, off += 16) {
          const type = bytes[off + 4];
          if ((type & 0xe0) !== 0 || (type & 0x0e) !== 0x0e) continue;
          const strx = dv.getUint32(off, true);
          if (!strx) continue;
          const vmaddr = Number(dv.getBigUint64(off + 8, true));
          if (!vmaddr || vmaddr < textStart || vmaddr >= textEnd) continue;
          let e = symtab.stroff + strx;
          if (e + 4 > end || bytes[e] !== 0x5f || bytes[e + 1] !== 0x24 || (bytes[e + 2] !== 0x73 && bytes[e + 2] !== 0x53)) continue;
          while (e < end && bytes[e] !== 0) e++;
          const len = e - (symtab.stroff + strx);
          if (len < 10 || len > 1024) continue;
          let sym = '';
          for (let k = symtab.stroff + strx; k < e; k++) sym += String.fromCharCode(bytes[k]);
          const decoded = decodeSwiftSymbolOwner(sym);
          if (!decoded?.owner) continue;
          const member = parseSwiftMemberTail(decoded.tail, sym, decoded.words);
          if (!member || member.isThunk) continue;
          // Skip anonymous non-action ViewBuilder closures when we already have body/methods; keep explicit actions & named members
          const isActionClosure = member.isClosure && member.displayName.includes('(action');
          if (member.isClosure && !isActionClosure) continue;
          const full = decoded.owner;
          let entry = byType.get(full);
          if (!entry) {
            entry = { image: img.shortName ?? decoded.module, fields: [], methods: [] };
            byType.set(full, entry);
            const short = full.split('.').pop();
            if (short && !byType.has(short)) byType.set(short, entry);
          }
          if (!entry.image) entry.image = img.shortName ?? decoded.module;
          const label = member.displayName;
          if (!entry.methods.some((x) => x.name === label)) {
            const addr = vmaddr + (img.slide ?? 0);
            entry.methods.push({
              name: label,
              member: member.name,
              isAction: isActionClosure,
              symbol: sym,
              addr: `0x${BigInt(addr).toString(16)}`,
            });
          }
        }
      } catch { /* skip unreadable symtab */ }
    }
    // Sort methods per type: body first, then named methods/init, then action closures, capped at 12
    const rankMethod = (m) => (m.member === 'body' && !m.isAction ? 0 : !m.isAction ? 1 : 2);
    for (const entry of new Set(byType.values())) {
      if (entry.methods.length > 1) entry.methods.sort((a, b) => rankMethod(a) - rankMethod(b));
      if (entry.methods.length > 12) entry.methods.length = 12;
    }
    cache = { imgCount, byType, mainImage: dyld?.main?.shortName ?? null };
    process._swiftuiProvCache = cache;
  }

  const walk = (list) => {
    for (const n of list ?? []) {
      if (!n) continue;
      const mod = n.module || '';
      if (mod && mod !== 'SwiftUI' && mod !== 'Swift' && mod !== 'Foundation' && mod !== 'UIKit') {
        const full = `${mod}.${n.name}`;
        const info = cache.byType.get(full) ?? cache.byType.get(n.name);
        if (info?.image) n.image = info.image;
        else if (cache.mainImage && n.kind === 'app-view') n.image = cache.mainImage;
        if (info?.methods?.length) n.swiftMethods = info.methods;
        if (info?.fields?.length) n.declaredFields = info.fields;
      }
      if (Array.isArray(n.children) && n.children.length) walk(n.children);
    }
  };
  walk(roots);
  return roots;
}

/**
 * Active screen's ViewModels / ObservableObjects / @Observable / Stores.
 * Matches apk-browser-lab's listViewModels contract:
 *   [{ handle, className, key, library, owner: { kind, label, className, handle } }]
 */
export function listViewModels(process, reader = createReader(process)) {
  const { m, idx, scanHeap } = reader;
  const out = [];
  const seen = new Set();
  const isVmClass = (cls) => {
    if (!cls || cls.library) return false;
    const n = cls.name;
    if (/ViewModel|Store|State|Presenter|Coordinator|Interactor|Observable|Repository|Manager|Service|Session|Model$/i.test(n)) return true;
    const ivars = idx.allIvars(cls);
    return ivars.some((iv) => iv.name === '_$observationRegistrar' || iv.name.includes('observationRegistrar') || (iv.mangledType ?? '').includes('Published'));
  };

  const addVm = (addr, cls, key, owner) => {
    if (!addr || seen.has(addr)) return;
    seen.add(addr);
    out.push({
      handle: handleOf(process, addr),
      className: cls.name,
      key: key ?? cls.name,
      library: !!cls.library,
      owner,
    });
  };

  // 1. Walk fields of active ViewControllers on screen to find ViewModels / app models owned by them
  const { trees } = readScreenControllers(process, reader);
  const walkVcFields = (vcNode) => {
    const cls = idx.resolveIsa(m.u64(vcNode.addr));
    if (cls) {
      for (const iv of idx.allIvars(cls)) {
        const p = m.ptr(vcNode.addr + iv.offset);
        if (!p || !m.ok(p, 8)) continue;
        const fCls = idx.resolveIsa(m.u64(p));
        if (fCls && !fCls.library && !idx.isSubclassOf(fCls, 'UIView') && !idx.isSubclassOf(fCls, 'UIViewController')) {
          addVm(p, fCls, iv.name, { kind: 'viewController', label: vcNode.className, className: vcNode.className, handle: vcNode.handle });
        }
      }
    }
    for (const child of vcNode.children) walkVcFields(child);
  };
  for (const t of trees) walkVcFields(t);

  // 2. Scan live heap for app-defined ViewModels / ObservableObjects / @Observable stores (e.g. SwiftUI @StateObject / @EnvironmentObject)
  const heapScan = scanHeap({
    match: (addr, cls) => !seen.has(addr) && isVmClass(cls),
    limit: 64,
    budgetMs: 45,
  });
  for (const { addr, cls } of heapScan.items) {
    addVm(addr, cls, cls.name.split('.').pop() ?? cls.name, { kind: 'heap', label: cls.image ?? 'app', className: cls.name, handle: null });
  }

  return out;
}

/** Searches loaded ObjC & Swift classes, structs and enums by substring or /regex/. */
export function searchClasses(process, { match = '', includeLibraries = true, limit = 100 } = {}) {
  const idx = getClassIndex(process);
  const max = Math.max(1, Math.min(2000, Number(limit) || 100));
  const q = String(match ?? '').trim();
  let test;
  const reMatch = /^\/(.+)\/([a-z]*)$/.exec(q);
  if (reMatch) {
    try { const re = new RegExp(reMatch[1], reMatch[2] || 'i'); test = (name) => re.test(name); }
    catch { throw new PluginQueryError('bad-args', `Invalid regex: ${q}`); }
  } else if (q) {
    const low = q.toLowerCase();
    test = (name) => name.toLowerCase().includes(low);
  } else {
    test = () => true;
  }

  const items = [];
  const seen = new Set();
  let matched = 0;
  for (const cls of idx.byAddr.values()) {
    if (!includeLibraries && cls.library) continue;
    if (seen.has(cls.name)) continue;
    if (!test(cls.name) && !test(cls.rawName)) continue;
    seen.add(cls.name);
    matched++;
    if (items.length < max) {
      items.push({
        className: cls.name,
        rawName: cls.rawName,
        kind: cls.isSwift ? 'swift-class' : 'objc-class',
        status: 'loaded',
        library: cls.library,
        image: cls.image,
        imagePath: cls.imagePath ?? null,
        swift: cls.isSwift,
        ivars: cls.ivars.length,
        properties: cls.properties.length,
        staticFields: 0,
      });
    }
  }
  // Include pure Swift structs, enums, and generic classes from __swift5_types
  for (const desc of idx.swiftDescs.values()) {
    if (!desc?.name || seen.has(desc.name)) continue;
    const isLib = isSystemImage(desc.image);
    if (!includeLibraries && isLib) continue;
    if (!test(desc.name)) continue;
    seen.add(desc.name);
    matched++;
    if (items.length < max) {
      const k = desc.kind === 17 ? 'swift-struct' : desc.kind === 18 ? 'swift-enum' : 'swift-class';
      items.push({
        className: desc.name,
        rawName: desc.name,
        kind: k,
        status: 'loaded',
        library: isLib,
        image: desc.image?.shortName ?? null,
        imagePath: desc.image?.path ?? null,
        swift: true,
        ivars: desc.fields?.length ?? 0,
        properties: 0,
        staticFields: 0,
      });
    }
  }
  // App classes first, then alphabetical
  items.sort((a, b) => Number(a.library) - Number(b.library) || a.className.localeCompare(b.className));
  return { items, matched };
}

/** Lists live instances of `className` on the heap (paginated). */
export function listInstances(process, { className = '', subclasses = true, limit = 50, after = 0, budgetMs = 40 } = {}) {
  const q = String(className ?? '').trim();
  if (!q) throw new PluginQueryError('bad-class', 'className is required.');
  const reader = createReader(process);
  const { idx, scanHeap } = reader;
  const low = q.toLowerCase();
  const scan = scanHeap({
    match: (_addr, cls) => {
      if (subclasses) return idx.isSubclassOf(cls, q);
      return cls.name === q || cls.rawName === q || cls.name.toLowerCase() === low || cls.name.split('.').pop()?.toLowerCase() === low;
    },
    limit,
    after,
    budgetMs,
  });
  return {
    items: scan.items.map(({ addr, cls }) => ({ handle: handleOf(process, addr), className: cls.name })),
    scanned: scan.scanned,
    done: scan.done,
    next: scan.next,
  };
}

/** Finds live objects and __DATA globals holding a pointer to `handle`. */
export function listReferrers(process, { handle = '', limit = 50, after = 0, budgetMs = 40 } = {}) {
  const target = liveAddress(process, handle);
  const reader = createReader(process);
  const { m, idx, scanHeap } = reader;
  const targetBig = BigInt(target);
  const out = [];
  const max = Math.max(1, Math.min(200, Number(limit) || 50));

  const scan = scanHeap({
    match: (addr, cls, size) => {
      if (addr === target) return false;
      const words = Math.min(Math.floor(size / 8), 256);
      for (let w = 1; w < words; w++) {
        if ((m.u64(addr + w * 8) & 0x00ffffffffffffffn) === targetBig) return true;
      }
      return false;
    },
    limit: max,
    after,
    budgetMs,
  });

  for (const { addr, cls, size } of scan.items) {
    const ivars = idx.allIvars(cls);
    let via = null;
    const words = Math.min(Math.floor(size / 8), 256);
    for (let w = 1; w < words; w++) {
      if ((m.u64(addr + w * 8) & 0x00ffffffffffffffn) === targetBig) {
        const off = w * 8;
        const iv = ivars.find((x) => x.offset === off);
        via = iv ? iv.name : `+0x${off.toString(16)}`;
        break;
      }
    }
    out.push({ kind: 'object', handle: handleOf(process, addr), className: cls.name, via: via ?? 'field' });
  }
  return { items: out, scanned: scan.scanned, done: scan.done, next: scan.next };
}

/** Reads static/global variables exported by a class (e.g. Swift `ClassName.shared` via Mach-O static storage symbols). */
export function readStatics(process, { className = '', options = {} } = {}) {
  const q = String(className ?? '').trim();
  if (!q) throw new PluginQueryError('bad-class', 'className is required.');
  const reader = createReader(process);
  const { m, idx } = reader;
  const o = limits(options);
  const state = { fields: 0, nodes: 0, truncated: false, deadline: performance.now() + o.budgetMs, expanded: new Set() };
  const fields = {};
  const short = q.split('.').pop();
  const dyld = process.dyld;

  // Scan exported / symtab Swift static property storage symbols (_$s...<Class>...<field>...vpZ)
  for (const img of dyld?.images ?? []) {
    if (isSystemImage(img) && !q.startsWith('UI') && !q.startsWith('NS')) continue;
    const symtab = img.m?.symtab;
    if (!symtab || !img.m?.bytes) continue;
    // Check symbols matching class short name and static storage suffix `vpZ` or `vau`
    try {
      const bytes = img.m.bytes, dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const end = symtab.stroff + symtab.strsize;
      if (symtab.symoff + 16 * symtab.nsyms > bytes.length || end > bytes.length) continue;
      for (let i = 0, off = symtab.symoff; i < symtab.nsyms && Object.keys(fields).length < o.maxFields; i++, off += 16) {
        const type = bytes[off + 4];
        if ((type & 0xe0) !== 0 || (type & 0x0e) !== 0x0e) continue;
        const strx = dv.getUint32(off, true);
        if (!strx) continue;
        let e = symtab.stroff + strx;
        while (e < end && bytes[e] !== 0) e++;
        let sym = '';
        for (let k = symtab.stroff + strx; k < e; k++) sym += String.fromCharCode(bytes[k]);
        if (!sym.includes(short) || !sym.endsWith('vpZ')) continue;
        const addr = Number(dv.getBigUint64(off + 8, true)) + img.slide;
        if (!m.ok(addr, 8)) continue;
        // Extract property name right before `vpZ` (e.g. `6shared`)
        const pm = /(\d+)([A-Za-z_]\w*)[^A-Za-z0-9_]*vpZ$/.exec(sym);
        const propName = pm ? pm[2].slice(0, Number(pm[1])) : sym;
        const raw = m.u64(addr);
        const ptr = Number(raw & 0x00ffffffffffffffn);
        if (ptr >= 0x10000000 && m.ok(ptr, 8) && idx.resolveIsa(m.u64(ptr))) {
          fields[propName] = reader.describeObject(ptr, o.depth, o, state);
        } else {
          fields[propName] = safeInt64(raw);
        }
      }
    } catch { /* skip unreadable symtab */ }
  }

  return { className: q, status: 'initialized', fields };
}

/** Lists ObjC selectors / methods of a handle or class name. */
export function listMethods(process, { handle = null, className = null, match = null, inherited = true, limit = 100 } = {}) {
  const idx = getClassIndex(process);
  const m = makeMem(process);
  let cls = null;
  if (handle) {
    const addr = liveAddress(process, handle);
    cls = idx.resolveIsa(m.u64(addr));
  } else if (className) {
    const q = String(className).trim();
    cls = idx.byName.get(q)?.[0] ?? [...idx.byAddr.values()].find((c) => c.name.toLowerCase() === q.toLowerCase() || c.name.split('.').pop()?.toLowerCase() === q.toLowerCase()) ?? null;
  }
  if (!cls) throw new PluginQueryError('no-class', `Class not found: ${className || handle}`);
  const max = Math.max(1, Math.min(500, Number(limit) || 100));
  const filter = match ? String(match).toLowerCase() : null;
  const methods = [], seen = new Set();
  let cur = cls;
  for (let guard = 0; cur && guard < (inherited ? 16 : 1); guard++) {
    for (const meth of cur.methods) {
      if (seen.has(meth.name)) continue;
      if (filter && !meth.name.toLowerCase().includes(filter)) continue;
      seen.add(meth.name);
      methods.push({ name: meth.name, signature: meth.signature, declaredIn: cur.name, static: false });
      if (methods.length >= max) break;
    }
    if (methods.length >= max) break;
    cur = cur.superAddr ? idx.inspectClass(cur.superAddr) : null;
  }
  return { className: cls.name, methods };
}

/**
 * Reads live scrollables on the heap (UIKit UIScrollView subclasses and SwiftUI ScrollViewModel instances).
 * Used uncached by lab.scrollInfo / lab.scrollTo / lab.scrollToPercent.
 */
export function readScrollState(process, args = {}, reader = createReader(process)) {
  const { m, idx, scanHeap, readCollection } = reader;
  const f64 = (addr) => (m.ok(addr, 8) ? bitsToF64(m.u64(addr)) : 0);
  const ivarOf = (cls, names) => { const all = idx.allIvars(cls); for (const n of names) { const iv = all.find((x) => x.name === n); if (iv) return iv; } return null; };
  const round2 = (x) => (Number.isFinite(x) ? Math.round(x * 100) / 100 : 0);

  const readUiScrollView = (addr, cls) => {
    const layerIv = ivarOf(cls, ['_layer']);
    const layer = layerIv ? m.ptr(addr + layerIv.offset) : 0;
    const lcls = layer ? idx.resolveIsa(m.u64(layer)) : null;
    const bIv = lcls && ivarOf(lcls, ['_bounds']);
    const ox = bIv ? f64(layer + bIv.offset) : 0;
    const oy = bIv ? f64(layer + bIv.offset + 8) : 0;
    const vw = bIv ? f64(layer + bIv.offset + 16) : 0;
    const vh = bIv ? f64(layer + bIv.offset + 24) : 0;
    const csIv = ivarOf(cls, ['_contentSize']);
    const cw = csIv ? f64(addr + csIv.offset) : vw;
    const ch = csIv ? f64(addr + csIv.offset + 8) : vh;
    const adjIv = ivarOf(cls, ['_adjustedSeen', '_contentInset']);
    const top = adjIv ? f64(addr + adjIv.offset) : 0;
    const left = adjIv ? f64(addr + adjIv.offset + 8) : 0;
    const bottom = adjIv ? f64(addr + adjIv.offset + 16) : 0;
    const right = adjIv ? f64(addr + adjIv.offset + 24) : 0;
    const minX = -left, minY = -top;
    const maxX = Math.max(0, cw + left + right - vw);
    const maxY = Math.max(0, ch + top + bottom - vh);
    const x = Math.max(0, ox - minX);
    const y = Math.max(0, oy - minY);
    return {
      handle: handleOf(process, addr),
      kind: 'view',
      className: cls.name,
      x: round2(x),
      y: round2(y),
      maxX: round2(maxX),
      maxY: round2(maxY),
      viewport: { width: round2(vw), height: round2(vh) },
      content: { width: round2(cw), height: round2(ch) },
      horizontal: maxX > 0.5,
      vertical: maxY > 0.5,
      lazy: false,
    };
  };

  const readSwiftUiScroll = (addr, cls) => {
    const ivs = idx.allIvars(cls);
    const readPair = (name) => {
      const iv = ivs.find((x) => x.name === name);
      if (!iv) return null;
      return [f64(addr + iv.offset), f64(addr + iv.offset + 8)];
    };
    const vp = readPair('viewport') ?? [0, 0];
    const ct = readPair('content') ?? [0, 0];
    const cur = readPair('current') ?? readPair('layoutOverride') ?? readPair('displayedOffset') ?? [0, 0];
    const insetsIv = ivs.find((x) => x.name === 'insets');
    const top = insetsIv ? f64(addr + insetsIv.offset) : 0;
    const leading = insetsIv ? f64(addr + insetsIv.offset + 8) : 0;
    const bottom = insetsIv ? f64(addr + insetsIv.offset + 16) : 0;
    const trailing = insetsIv ? f64(addr + insetsIv.offset + 24) : 0;
    const axesIv = ivs.find((x) => x.name === 'axes');
    const axesBits = axesIv ? m.u8(addr + axesIv.offset) : 2;
    const lazyIv = ivs.find((x) => x.name === 'lazyCollections');
    let lazy = false;
    if (lazyIv) {
      const lp = m.ptr(addr + lazyIv.offset);
      const col = lp ? readCollection(lp, 8) : null;
      if ((col?.size ?? 0) > 0) lazy = true;
    }
    const maxX = Math.max(0, ct[0] + leading + trailing - vp[0]);
    const maxY = Math.max(0, ct[1] + top + bottom - vp[1]);
    return {
      handle: handleOf(process, addr),
      kind: 'swiftui',
      className: cls.name,
      x: round2(Math.max(0, cur[0])),
      y: round2(Math.max(0, cur[1])),
      maxX: round2(maxX),
      maxY: round2(maxY),
      viewport: { width: round2(vp[0]), height: round2(vp[1]) },
      content: { width: round2(ct[0]), height: round2(ct[1]) },
      horizontal: (axesBits & 1) !== 0 || maxX > 0.5,
      vertical: (axesBits & 2) !== 0 || maxY > 0.5,
      lazy,
    };
  };

  if (args?.handle) {
    const addr = liveAddress(process, args.handle);
    const cls = idx.resolveIsa(m.u64(addr));
    if (!cls) return null;
    if (idx.isSubclassOf(cls, 'UIScrollView')) return readUiScrollView(addr, cls);
    if (cls.name.includes('ScrollViewModel')) return readSwiftUiScroll(addr, cls);
    return null;
  }

  const scan = scanHeap({
    match: (_addr, cls) => idx.isSubclassOf(cls, 'UIScrollView') || cls.name.includes('ScrollViewModel'),
    limit: 32,
    budgetMs: 40,
  });
  const items = [];
  for (const { addr, cls } of scan.items) {
    const info = idx.isSubclassOf(cls, 'UIScrollView') ? readUiScrollView(addr, cls) : readSwiftUiScroll(addr, cls);
    if (info && (info.viewport.width > 0 || info.viewport.height > 0)) items.push(info);
  }
  return args?.all ? { items } : (items[0] ?? null);
}

/** Single entry point for all read-only plugin queries in the binary Worker. */
export function runPluginQuery(process, query, args = {}, { budgetMs = 30 } = {}) {
  if (!process || !process.memory) {
    throw new PluginQueryError('no-app', 'No app is running.');
  }
  switch (query) {
    case 'activity': {
      const { top } = readScreenControllers(process);
      return top ? { handle: top.handle, className: top.className, title: top.title, isSwiftUI: top.isSwiftUI } : null;
    }
    case 'fragments': {
      const { trees } = readScreenControllers(process);
      const strip = (n) => ({ handle: n.handle, className: n.className, title: n.title, hidden: n.hidden, isSwiftUI: n.isSwiftUI, children: n.children.map(strip) });
      return trees.map(strip);
    }
    case 'viewModels':
      return listViewModels(process);
    case 'viewTree':
      return readViewTree(process, args);
    case 'scrollState':
      return readScrollState(process, args);
    case 'inspect': {
      const addr = liveAddress(process, args.handle);
      const res = createReader(process).viewObject(addr, args.options ?? {});
      if (res.value === null) throw new PluginQueryError('bad-handle', `Handle ${args.handle} does not point to a known ObjC/Swift object`);
      return res.value;
    }
    case 'field': {
      const addr = liveAddress(process, args.handle);
      return createReader(process).readFieldPath(addr, args.path ?? '', args.options ?? {});
    }
    case 'classes':
      return searchClasses(process, args);
    case 'instances':
      return listInstances(process, args);
    case 'referrers':
      return listReferrers(process, args);
    case 'statics':
      return readStatics(process, args);
    case 'staticField': {
      const st = readStatics(process, { className: args.className, options: { depth: 1 } });
      const parts = Array.isArray(args.path) ? args.path.map(String) : String(args.path ?? '').split('.').filter(Boolean);
      if (!parts.length) return st.fields;
      const first = st.fields[parts[0]];
      if (first === undefined) throw new PluginQueryError('bad-path', `Static field '${parts[0]}' not found on ${args.className}`);
      if (parts.length === 1) return first;
      if (first && typeof first === 'object' && typeof first.$handle === 'string') {
        const addr = liveAddress(process, first.$handle);
        return createReader(process).readFieldPath(addr, parts.slice(1), args.options ?? {});
      }
      let cur = first;
      for (const seg of parts.slice(1)) {
        if (cur && typeof cur === 'object' && seg in cur) cur = cur[seg];
        else throw new PluginQueryError('bad-path', `Cannot read '${seg}' on static '${parts[0]}'`);
      }
      return cur;
    }
    case 'methods':
      return listMethods(process, args);
    case 'batch': {
      const queries = Array.isArray(args.queries) ? args.queries.slice(0, 50) : [];
      const deadline = performance.now() + Math.max(5, Number(budgetMs) || 30);
      const results = [];
      for (let i = 0; i < queries.length; i++) {
        if (i > 0 && performance.now() > deadline) {
          results.push({ skipped: true });
          continue;
        }
        const item = queries[i];
        try {
          const value = runPluginQuery(process, item.query, item.args ?? {}, { budgetMs: Math.max(5, deadline - performance.now()) });
          results.push({ ok: true, value });
        } catch (error) {
          results.push({ ok: false, error: { code: error?.code ?? 'failed', message: String(error?.message ?? error) } });
        }
      }
      return { results };
    }
    default:
      throw new PluginQueryError('bad-query', `Unknown plugin query: ${String(query).slice(0, 40)}`);
  }
}
