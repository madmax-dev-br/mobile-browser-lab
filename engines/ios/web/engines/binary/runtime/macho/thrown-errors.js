// Errors the app throws, caught or not (NOTES-FOR-LAB-UI.md "Thrown errors"): an app that catches an error and shows its own error screen does not
// stop, so a run's stop report says nothing; this records every throw so the diagnostics summary can name it.
//
// Where the throws are seen (the same places a debugger breaks on), without patching any code and without running guest code:
//   - Swift: libswiftCore's swift_willThrow / swift_willThrowTypedImpl, which compiled Swift calls at every `throw` statement (also inside Foundation,
//     e.g. JSONDecoder's DecodingError), call the runtime's own hooks `_swift_willThrow` / `_swift_willThrowTypedImpl` when they are set (the runtime's
//     ErrorObjectCommon.cpp: "Breakpoint hook for debuggers"). The lab sets both hook words, after the images are mapped and before any initializer runs,
//     to lab functions. A rethrow (`try` propagating) does not call them; each error is seen once at its `throw`, and again only if code throws it again.
//     If the app sets its own handler (_swift_setWillThrowHandler, as a test framework does), the app's replaces the lab's and the lab says so.
//   - Objective-C: objc_exception_throw, bound for every image but libobjc itself to a lab function that records the exception and continues into
//     libobjc's own objc_exception_throw (a tail call: the registers and the return address are the caller's), so @try/@catch and -[NSException raise]
//     behave as they do without it.
// What a record holds, read from memory only (metadata, reflection records, the error's own bytes): the dynamic type's name; for an enum the case (no-
// payload enums; multi-payload enums through the image's __swift5_mpenum layout record, as the runtime's remote-inspection library reads them; single-
// payload enums whose payload is a standard scalar or String) and payload values of the standard types (String, integers, Bool, Double); for a struct its
// fields of those types; NSError / CFError domain and code (also CocoaError / URLError, which wrap one); DecodingError / EncodingError's case, coding path
// and debug description; an NSException's class, name and reason. Plus the thread, the time since launch and the frame-pointer chain, named as the
// crash reports name frames, with the app's frames marked. What it cannot read is said ("case not read: ..."), never guessed.
// Limits: the last THROWN_KEEP records in full, a count per (type, case, throw site) for every throw; after THROWN_DETAIL_PER_GROUP detailed records of
// one group a throw costs a map lookup and a counter (its frame chain is not walked). Nothing runs while nothing throws.

import { demangleClassName } from './plugin-queries.js';

export const THROWN_KEEP = 500, THROWN_DETAIL_PER_GROUP = 20, THROWN_GROUPS = 2000, THROWN_FRAMES = 12, THROWN_APP_FRAMES = 4, THROWN_WALK = 48;
const ISA_MASK = 0x0000000ffffffff8n, ISA_MASK_WIDE = 0x00007ffffffffff8n, FAST_DATA_MASK = 0x00007ffffffffff8n, RW_REALIZED = 0x80000000;
const SWIFTCORE = '/usr/lib/swift/libswiftCore.dylib', LIBOBJC = '/usr/lib/libobjc.A.dylib';
const utf8 = new TextDecoder('utf-8'), utf16 = new TextDecoder('utf-16le');
// metadata kinds (swift/ABI/MetadataKind.def)
const MK = { struct: 0x200, enum: 0x201, optional: 0x202, foreignClass: 0x203, opaque: 0x300, tuple: 0x301, function: 0x302, existential: 0x303, metatype: 0x304, objcWrapper: 0x305, existentialMetatype: 0x306 };
// standard payload types by mangled name: size, how to print, extra inhabitants (for a single-payload enum: none, Bool's 2..255, a String's object word below 2^31-1)
const SCALARS = { Si: [8, 'int'], Su: [8, 'uint'], Sd: [8, 'double'], Sf: [4, 'float'], Sb: [1, 'bool'], SS: [16, 'string'], s5Int64V: [8, 'int'], s6UInt64V: [8, 'uint'], s5Int32V: [4, 'int'], s6UInt32V: [4, 'uint'], s5Int16V: [2, 'int'], s6UInt16V: [2, 'uint'], s4Int8V: [1, 'int'], s5UInt8V: [1, 'uint'] };
const ALIGN = { 16: 8, 8: 8, 4: 4, 2: 2, 1: 1 };

/** Whether a group's throw gets a trace line: the first three, then at 10, 100, 1000... (the trace stays readable when a loop throws). */
export const traceWorthy = (count) => count <= 3 || (count >= 10 && /^10*$/.test(String(count)));

export class ThrownErrors {
  /** onThrow(record | null, group, thrownErrors): after each throw (record null once a group stopped keeping details); appDir: the bundle's directory. */
  constructor(process, { onThrow = null } = {}) {
    this.process = process; this.onThrow = onThrow; this.t0 = process.now();
    this.total = 0; this.seq = 0; this.records = []; this.groups = new Map(); this.groupsOverflow = 0; this.notes = [];
    this.types = new Map(); this.classNames = new Map(); this.mpenum = null; this.objcReal = 0; this.objcEntry = 0; this.nativeErrorClass = 0; this.recent = new Map(); this.swiftHooks = null; this.failures = 0;
  }
  // ---- installing (macho/launch.js): the Objective-C bind before the loader runs, the Swift hooks once the images are mapped
  /** The loader's bind of `name` for `image` (macho/dyld.js bindValue): the address to bind instead, or `value`. */
  interpose(name, value, image) {
    if (name !== '_objc_exception_throw' || !value || image?.installName === LIBOBJC) return value;
    if (this.objcReal && this.objcReal !== value) return value;   // another definition than the first one seen: left as it is
    this.objcReal = value;
    this.objcEntry ||= this.process.hostEntry('lab:objc_exception_throw (thrown errors)', (p, c) => { this.guard(() => this.objc(c)); c.jumpTo = this.objcReal; });
    return this.objcEntry;
  }
  attachSwift(dyld) {
    this.dyld = dyld; const main = dyld.main; this.appDir = main ? main.path.slice(0, main.path.lastIndexOf('/') + 1) : null;
    const core = dyld.images.find(i => i.installName === SWIFTCORE); if (!core) return;
    const mem = this.process.memory, untyped = dyld.lookupIn(core, '__swift_willThrow'), typed = dyld.lookupIn(core, '__swift_willThrowTypedImpl');
    const hooks = this.swiftHooks = { untyped: 0, typed: 0, untypedAt: untyped, typedAt: typed };
    if (typeof untyped === 'number' && mem.contains(untyped, 8)) {
      if (mem.readPtr(untyped) === 0) { hooks.untyped = this.process.hostEntry('lab:_swift_willThrow (thrown errors)', (p, c) => { this.guard(() => this.swift(c, Number(c.x[0]), false)); }); mem.writePtr(untyped, hooks.untyped); }
      else this.notes.push('libswiftCore\'s _swift_willThrow was already set before the app started: Swift throws are not recorded');
    }
    if (typeof typed === 'number' && mem.contains(typed, 8) && mem.readPtr(typed) === 0) { hooks.typed = this.process.hostEntry('lab:_swift_willThrowTypedImpl (thrown errors)', (p, c) => { this.guard(() => this.swift(c, Number(c.x[0]), true, Number(c.x[1]))); }); mem.writePtr(typed, hooks.typed); }
  }
  /** Whether the app replaced the lab's Swift hook (read when reporting). */
  replaced() { const h = this.swiftHooks, mem = this.process.memory; if (!h?.untyped) return false; try { return mem.readPtr(h.untypedAt) !== h.untyped; } catch { return false; } }
  guard(f) { try { f(); } catch (e) { if (this.failures++ < 3) this.notes.push(`a throw could not be read: ${e?.message ?? e}`); } }   // a record that cannot be read never stops the app

  // ---- one throw
  swift(cpu, ptr, typed, typeArg = 0) {
    let type = typeArg, value = ptr, objc = false;
    if (!typed) {   // a SwiftError box (swift/stdlib/public/runtime/ErrorObject.h): NSError-compatible header (isa, refcount, code, domain, userInfo), then type, conformance, hashable base, hashable conformance, the value
      const cls = this.isaClass(ptr);
      if (cls && (cls === this.nativeErrorClass || (!this.nativeErrorClass && this.objcClassName(cls) === '__SwiftNativeNSError' && (this.nativeErrorClass = cls)))) {   /* the runtime's box class (not exported: known by its name) */ type = this.ptr(ptr + 40); const vwt = this.ptr(type - 8), alignMask = vwt ? this.u32(vwt + 80) & 0xff : 7; value = alignUp(ptr + 72, alignMask); }
      else { objc = true; type = cls; }   // a pure NSError (or another Objective-C object) thrown as an Error: the box is the object
    }
    // the throw site: untyped, x30 is inside swift_willThrow and its frame record holds the thrower's return address; typed, the hook was tail-called (x30 is the thrower's)
    const first = typed ? Number(cpu.x[30]) : 0;
    const tag = objc ? -1 : this.caseTag(type, value);
    this.add(typed ? 'swift-typed' : 'swift', type, tag, this.site(cpu, first), () => this.chain(cpu, first), () => objc ? this.objcErrorDetail(ptr, type) : this.swiftDetail(type, value, tag), typed ? 0 : ptr);   // a box thrown again is the same error
  }
  objc(cpu) {
    const obj = Number(cpu.x[0]), cls = this.isaClass(obj), first = Number(cpu.x[30]);
    this.add('objc', cls, -1, this.site(cpu, first), () => this.chain(cpu, first), () => {
      const name = this.objcClassName(cls), ivars = this.ivarsOf(cls), str = (re) => { for (const iv of ivars) if (re.test(iv.name)) { const v = this.nsString(this.ptr(obj + iv.offset)); if (v !== null) return v; } return null; };   // the first such ivar that holds a string (a class may declare unused ones)
      return { type: name, name: str(/(^|_)name$/i), reason: str(/(^|_)reason$/i) };
    }, obj);
  }
  /** One throw: site is its first frame (chain()[0], or 0); pcsOf() walks the whole frame chain, only for a throw whose record is kept (a group's first
   *  THROWN_DETAIL_PER_GROUP), so a throw past that costs a map lookup and a counter, whatever the stack's depth. */
  add(kind, type, tag, site, pcsOf, detail, identity = 0) {
    this.total++;
    const key = `${kind}:${type}:${tag}:${site}`, at = Math.max(0, Math.round(this.process.now() - this.t0));
    // the same error object thrown again (a catch that rethrows it, a library that rethrows what it caught): counted with its first throw, the site named
    const again = identity ? this.recent.get(identity) : undefined;
    if (again && again.type === type && again.tag === tag && again.group.key !== key) {
      const g0 = again.group; g0.rethrows = (g0.rethrows ?? 0) + 1; g0.lastMs = at;
      if ((g0.rethrowSites ??= []).length < 4) { const text = site ? this.process.describe(site) : '?'; if (!g0.rethrowSites.includes(text)) g0.rethrowSites.push(text); }
      this.onThrow?.(null, g0, this); return;
    }
    let g = this.groups.get(key);
    if (g) { g.count++; g.lastMs = at; if (g.count > THROWN_DETAIL_PER_GROUP) { this.onThrow?.(null, g, this); return; } }
    const pcs = pcsOf(), d = detail() ?? {}, t = this.process.threads?.current, queue = this.process.ctx?.currentQueueLabel?.(this.process) ?? null;
    const frames = pcs.slice(0, THROWN_FRAMES).map(pc => ({ text: this.process.describe(pc), app: this.isApp(pc) }));
    if (!frames.some(f => f.app)) for (let i = THROWN_FRAMES, n = 0; i < pcs.length && n < THROWN_APP_FRAMES; i++) if (this.isApp(pcs[i])) { frames.push({ text: this.process.describe(pcs[i]), app: true, depth: i }); n++; }   // the app's frames below a deep library stack
    const record = { n: ++this.seq, kind, ms: at, thread: t ? (t.main ? 'main thread' : `thread ${t.tid}${t.name ? ` "${t.name}"` : ''}`) : 'main thread', queue, ...d, frames, group: key };
    try { record.text = thrownText(record); } catch (e) { record.text = `${d.type ?? kind} (not described: ${e?.message ?? e})`; }
    if (!g) {
      if (this.groups.size >= THROWN_GROUPS) { this.groupsOverflow++; g = { key, kind, type: d.type, case: d.case ?? null, site: frames[0]?.text ?? null, count: 1, firstMs: at, lastMs: at, overflow: true }; }
      else { g = { key, kind, type: d.type, case: d.case ?? null, site: frames[0]?.text ?? null, count: 1, firstMs: at, lastMs: at, sample: record }; this.groups.set(key, g); }
    }
    else if (!g.overflow) g.last = record;   // the newest detailed record of the group (its first stays the sample)
    this.records.push(record); if (this.records.length > THROWN_KEEP) this.records.shift();
    if (identity) { this.recent.set(identity, { type, tag, group: g }); if (this.recent.size > 16) this.recent.delete(this.recent.keys().next().value); }
    this.onThrow?.(record, g, this);
  }
  /** Everything recorded, for the run's report (and the page's store): the groups in order of their first throw, the last records. */
  snapshot() {
    return { total: this.total, groups: [...this.groups.values()].map(g => ({ ...g })), recent: this.records.slice(), groupsOverflow: this.groupsOverflow,
      notes: [...this.notes, ...(this.replaced() ? ['the app set its own will-throw handler (_swift_setWillThrowHandler): Swift throws after that are not recorded'] : [])],
      hooks: { swift: !!this.swiftHooks?.untyped, swiftTyped: !!this.swiftHooks?.typed, objc: !!this.objcEntry } };
  }

  // ---- frames: the return addresses of the frame-pointer chain (a Swift async frame's saved fp has bit 60 set: masked)
  /** The chain's first address alone (chain(cpu, first)[0] ?? 0): the throw site, which names the throw's group. */
  site(cpu, first) {
    if (first) return first - 4;
    const fp = Number(cpu.x[29]); if (!(fp > 0x1000)) return 0;
    const lr = this.ptrRaw(fp + 8); return lr && (this.dyld?.imageAt(lr - 4) || this.process.isLabFunction(lr - 4)) ? lr - 4 : 0;
  }
  chain(cpu, first) {
    const out = []; if (first) out.push(first - 4);
    let fp = Number(cpu.x[29]);
    for (let i = 0; i < THROWN_WALK && fp > 0x1000; i++) {
      const next = this.ptrRaw(fp), lr = this.ptrRaw(fp + 8); if (!lr || !(this.dyld?.imageAt(lr - 4) || this.process.isLabFunction(lr - 4))) break;   // the end of the chain (a thread's first frame)
      out.push(lr - 4);
      const n = Number(BigInt(next) & 0x0fffffffffffffffn); if (!(n > fp)) break; fp = n;
    }
    return out;
  }
  isApp(pc) { const img = this.dyld?.imageAt(pc); return !!img && (img.main === true || img === this.dyld.main || (this.appDir !== null && img.path?.startsWith(this.appDir))); }

  // ---- memory, read only (a bad address answers 0 / null, never faults)
  ok(a, n = 8) { return Number.isSafeInteger(a) && a > 0x1000 && this.process.memory.contains(a, n); }
  ptrRaw(a) { return this.ok(a) ? this.process.memory.readPtr(a) : 0; }
  ptr(a) { return this.ok(a) ? Number(BigInt(this.process.memory.read64(a)) & 0x00ffffffffffffffn) : 0; }
  u64(a) { return this.ok(a) ? BigInt.asUintN(64, BigInt(this.process.memory.read64(a))) : 0n; }
  u32(a) { return this.ok(a, 4) ? this.process.memory.readU32(a) >>> 0 : 0; }
  i32(a) { return this.u32(a) | 0; }
  u8(a) { return this.ok(a, 1) ? this.process.memory.byte(a) : 0; }
  bytes(a, n) { return n > 0 && this.ok(a, n) ? this.process.memory.bytes(a, n).slice() : new Uint8Array(0); }
  cstr(a, max = 200) { if (!this.ok(a, 1)) return ''; const b = []; for (let i = 0; i < max && this.ok(a + i, 1); i++) { const c = this.process.memory.byte(a + i); if (!c) break; b.push(c); } return utf8.decode(Uint8Array.from(b)); }
  rel(a) { const o = this.i32(a); return o ? a + o : 0; }   // RelativeDirectPointer
  relInd(a) { const o = this.i32(a); if (!o) return 0; const t = a + (o & ~1); return o & 1 ? this.ptr(t) : t; }   // RelativeIndirectablePointer
  uintLE(a, n) { let v = 0n; for (let i = n - 1; i >= 0; i--) v = (v << 8n) | BigInt(this.u8(a + i)); return v; }

  // ---- Objective-C objects and classes
  isaClass(obj) { if (!this.ok(obj)) return 0; const raw = this.u64(obj); return Number(raw & 1n ? raw & ISA_MASK : raw & ISA_MASK_WIDE); }
  objcRo(cls) { const data = Number(this.u64(cls + 32) & FAST_DATA_MASK); if (!this.ok(data)) return 0; if (this.u32(data) & RW_REALIZED) { const r = this.u64(data + 8); return r & 1n ? this.ptr(Number(r & ~1n)) : Number(r & 0x00ffffffffffffffn); } return data; }
  objcClassName(cls) {
    if (!cls) return 'nil'; let n = this.classNames.get(cls); if (n !== undefined) return n;
    const swiftDesc = (this.u64(cls + 32) & 3n) && this.ptr(cls + 64);   // a Swift class: its context descriptor names it with its module
    n = swiftDesc ? this.descName(swiftDesc) : null;
    if (!n) { const ro = this.objcRo(cls); n = ro ? demangleClassName(this.cstr(this.ptr(ro + 24), 200)) || `class at 0x${cls.toString(16)}` : `class at 0x${cls.toString(16)}`; }
    this.classNames.set(cls, n); return n;
  }
  /** The instance variables of a class and its superclasses: { name, offset }. */
  ivarsOf(cls) {
    const out = [];
    for (let c = cls, guard = 0; c && guard < 16; guard++, c = this.ptr(c + 8)) {
      const ro = this.objcRo(c), list = ro ? this.ptr(ro + 48) : 0; if (!list) continue;
      const entsize = this.u32(list) & 0xffff, count = this.u32(list + 4); if (entsize < 24 || count > 512) continue;
      for (let i = 0; i < count; i++) { const e = list + 8 + i * entsize, offPtr = this.ptr(e); out.push({ name: this.cstr(this.ptr(e + 8), 120), offset: offPtr ? this.u32(offPtr) : -1 }); }
    }
    return out.filter(v => v.offset >= 0);
  }
  isKindOf(cls, names) { for (let c = cls, g = 0; c && g < 16; g++, c = this.ptr(c + 8)) if (names.includes(this.objcClassName(c))) return true; return false; }
  /** An NSString's text: CF constant strings, __NSCFString (inline or not, 8-bit or UTF-16), Swift's string storage classes. Null when unknown. */
  nsString(obj, max = 400) {
    if (!this.ok(obj, 16)) return null;
    const cls = this.isaClass(obj), cn = this.objcClassName(cls), cut = (s, len) => (len > max ? `${s}… (+${len - max})` : s);
    if (cn === '__NSCFConstantString' || cn === 'NSConstantString') {
      const flags = this.u32(obj + 8), at = this.ptr(obj + 16), len = Number(this.u64(obj + 24)), wide = (flags & 0x10) !== 0, take = Math.min(len, max);
      return at && len < 1e7 ? cut((wide ? utf16 : utf8).decode(this.bytes(at, wide ? take * 2 : take)), len) : null;
    }
    if (cn === '__NSCFString' || cn === 'NSCFString') {   // CFString.c, 64-bit: the info byte at +8 (0x01 mutable, 0x04 length byte, 0x10 UTF-16, 0x60 contents: 0 inline)
      const info = this.u8(obj + 8), mutable = info & 1, lengthByte = info & 4, wide = info & 0x10, inline = !mutable && (info & 0x60) === 0, explicit = mutable || !lengthByte;
      let at, len;
      if (inline) { at = obj + 16 + (explicit ? 8 : 0); len = explicit ? Number(this.u64(obj + 16)) : this.u8(at); } else { at = this.ptr(obj + 16); len = explicit ? Number(this.u64(obj + 24)) : this.u8(at); }
      if (lengthByte && !wide && at) at += 1;
      const take = Math.min(len, max); return at && len >= 0 && len < 1e7 ? cut((wide ? utf16 : utf8).decode(this.bytes(at, wide ? take * 2 : take)), len) : null;
    }
    if (/StringStorage|SwiftNativeNSString/.test(cn)) {   // Swift's __StringStorage: count and flags at +16 (low 48 bits), UTF-8 at +32; __SharedStringStorage: start at +24, count and flags at +32
      if (/Shared/.test(cn)) { const len = Number(this.u64(obj + 32) & 0xffffffffffffn); return cut(utf8.decode(this.bytes(this.ptr(obj + 24), Math.min(len, max))), len); }
      const len = Number(this.u64(obj + 16) & 0xffffffffffffn); return cut(utf8.decode(this.bytes(obj + 32, Math.min(len, max))), len);
    }
    return null;
  }
  /** A Swift String's 16 bytes (stdlib/public/core/StringObject.swift, 64-bit): small (UTF-8 in the two words), native or literal (UTF-8 32 bytes past the
   *  object's address), shared (its start pointer), bridged (an NSString). */
  swiftString(a, max = 400) {
    if (!this.ok(a, 16)) return null;
    const w0 = this.u64(a), w1 = this.u64(a + 8), top = Number(w1 >> 56n);
    if (top & 0x20) {   // small: count in bits 56-59
      const len = top & 0xf; if (len > 15) return null; const b = new Uint8Array(len);
      for (let i = 0; i < len; i++) b[i] = Number(((i < 8 ? w0 : w1) >> BigInt((i % 8) * 8)) & 0xffn);
      return utf8.decode(b);
    }
    const address = Number(w1 & 0x0fffffffffffffffn), len = Number(w0 & 0xffffffffffffn);
    if (top & 0x40) return this.nsString(address, max);   // bridged
    if (top & 0x10) return null;   // foreign, not bridged
    if (len > 1e8) return null;
    const tail = (w0 >> 60n) & 1n, at = tail ? address + 32 : this.ptr(address + 24), take = Math.min(len, max);
    if (!this.ok(at, Math.max(1, take))) return len === 0 ? '' : null;
    const s = utf8.decode(this.bytes(at, take)); return len > max ? `${s}… (+${len - max})` : s;
  }

  // ---- Swift types: names, enum cases, values
  /** { name, kind, desc } of a type metadata pointer, cached. */
  typeInfo(meta) {
    let t = this.types.get(meta); if (t) return t;
    const k = Number(this.u64(meta));
    if (!meta) t = { name: 'unknown type', kind: 'none' };
    else if (k > 0x7ff) t = { name: this.objcClassName(meta), kind: 'class', desc: (this.u64(meta + 32) & 3n) ? this.ptr(meta + 64) : 0 };   // a class (its metadata is its isa)
    else if (k === MK.struct || k === MK.enum || k === MK.optional) { const desc = this.ptr(meta + 8); t = { name: this.descName(desc) ?? `type at 0x${meta.toString(16)}`, kind: k === MK.struct ? 'struct' : 'enum', desc }; }
    else if (k === MK.objcWrapper) t = { name: this.objcClassName(this.ptr(meta + 8)), kind: 'class' };
    else t = { name: { [MK.tuple]: 'a tuple', [MK.function]: 'a function', [MK.existential]: 'an existential', [MK.metatype]: 'a metatype', [MK.existentialMetatype]: 'an existential metatype', [MK.opaque]: 'an opaque type', [MK.foreignClass]: 'a foreign class' }[k] ?? `metadata kind 0x${k.toString(16)}`, kind: 'other' };
    this.types.set(meta, t); return t;
  }
  /** Module.Outer.Name of a context descriptor (swift/ABI/Metadata.h TargetContextDescriptor: flags, parent; a type's name at +8). */
  descName(desc) {
    if (!this.ok(desc, 12)) return null;
    const parts = []; let generic = false;
    for (let d = desc, guard = 0; d && guard < 12; guard++) {
      const flags = this.u32(d), kind = flags & 0x1f;
      if (kind === 0 || kind >= 16 || kind === 3) { const n = this.cstr(this.rel(d + 8), 160); if (!n || !/^[\x20-\x7e]+$/.test(n)) return null; parts.unshift(n); if (kind === 0) break; if (d === desc && (flags & 0x80)) generic = true; }
      d = this.relInd(d + 4);   // extensions (1) and anonymous contexts (2) are passed through to their parent
    }
    return parts.length ? `${parts.join('.')}${generic ? '<…>' : ''}` : null;
  }
  /** Field records of a type descriptor: [{ name, type (mangled, symbolic references as ?), indirect }]. */
  fields(desc) {
    const fd = this.rel(desc + 16); if (!fd) return [];
    const size = this.u16(fd + 10), n = this.u32(fd + 12), out = [];
    if (!size || size > 64 || n > 1024) return [];
    for (let i = 0; i < n; i++) { const r = fd + 16 + i * size; out.push({ name: this.cstr(this.rel(r + 8), 120), type: this.mangled(this.rel(r + 4)), indirect: (this.u32(r) & 1) !== 0 }); }
    return out;
  }
  u16(a) { return this.u8(a) | (this.u8(a + 1) << 8); }
  mangled(a) { if (!a) return null; let s = ''; for (let i = 0; i < 120; i++) { const b = this.u8(a + i); if (!b) break; if (b < 0x20) { s += '?'; i += b <= 0x17 ? 4 : 8; continue; } s += String.fromCharCode(b); } return s; }
  vwt(meta) { const v = this.ptr(meta - 8); return v ? { size: Number(this.u64(v + 64)), flags: this.u32(v + 80), xi: this.u32(v + 84) } : null; }
  /** The enum case index of a value (payload cases first, then the empty ones, as the field records list them), or -1 (not an enum, or not readable). */
  caseTag(meta, value) {
    const t = this.typeInfo(meta); if (t.kind !== 'enum' || !t.desc) return -1;
    const L = t.layout ??= this.enumLayout(t, meta); if (!L.ok) return -1;
    try { return L.read(value); } catch { return -1; }
  }
  enumLayout(t, meta) {
    const desc = t.desc, P = this.u32(desc + 20) & 0xffffff, E = this.u32(desc + 24), fields = this.fields(desc), w = this.vwt(meta);
    const names = fields.map(f => f.name), fail = (why) => ({ ok: false, why, names, P, E });
    if (!w || fields.length !== P + E) return fail('its reflection records are missing');
    if ((this.u32(desc) & 0x80)) return fail('a generic enum (its layout depends on the type arguments)');
    const size = w.size, num = (a, n) => Number(this.uintLE(a, n));
    if (P === 0) return { ok: true, names, P, E, read: (v) => (size ? num(v, Math.min(size, 4)) : 0) };
    if (P === 1) {
      if (E === 0) return { ok: true, names, P, E, read: () => 0 };
      const s = SCALARS[fields[0].type];
      if (!s) return fail(`a single-payload enum whose payload (${fields[0].type ?? '?'}) the lab does not lay out without running code`);
      const [psize, how] = s;
      if (how === 'string') return { ok: true, names, P, E, read: (v) => { const o = this.u64(v + 8); return o < 0x7fffffffn && size === 16 ? (Number(o) < E ? 1 + Number(o) : -1) : 0; } };   // XIs in the object word
      if (how === 'bool') return { ok: true, names, P, E, read: (v) => { const b = this.u8(v); return b < 2 ? 0 : b - 2 < E ? 1 + b - 2 : -1; } };
      if (size <= psize) return fail('an unexpected single-payload layout');
      return { ok: true, names, P, E, read: (v) => { const tag = num(v + psize, size - psize); return tag === 0 ? 0 : 1 + (psize >= 4 ? num(v, 4) : ((tag - 1) << (psize * 8)) | num(v, psize)); } };
    }
    const rec = this.mpenumFor(desc);
    if (!rec) return fail('a multi-payload enum without a layout record (__swift5_mpenum)');
    const countBytes = (sz) => { if (E === 0) return P; return P + (sz >= 4 ? 1 : Math.ceil(E / 2 ** (sz * 8))); }, tagBytes = (n) => (n <= 1 ? 0 : n < 256 ? 1 : n < 65536 ? 2 : 4);
    if (!rec.spare) {   // a tag byte (or more) after the payload area (stdlib/public/RemoteInspection/TypeLowering.cpp TaggedMultiPayloadEnumTypeInfo)
      const k = [1, 2, 4].find(k => size > k && tagBytes(countBytes(size - k)) === k); if (!k) return fail('an unexpected tagged layout');
      const ps = size - k;
      return { ok: true, names, P, E, read: (v) => { const tag = num(v + ps, k); if (tag < P) return tag; const pv = num(v, Math.min(ps, 4)); return ps >= 4 ? P + pv : P + (((tag - P) << (ps * 8)) | pv); } };
    }
    // the payload's common spare bits hold the tag, the most significant ones first (TypeLowering.cpp MultiPayloadEnumTypeInfo); an extra tag after the payload if they are too few
    const S = rec.mask.reduce((a, b) => a + popcount(b), 0);
    const tagBitsFor = (ps) => { const payloadBits = ps * 8 - S; let values = P - 1 + (E === 0 ? 0 : payloadBits >= 32 ? 1 : Math.ceil(E / 2 ** payloadBits)), bits = 0; while (values > 0) { values >>= 1; bits++; } return bits; };
    const ps = [0, 1, 2, 4].map(k => size - k).find(ps => { const bits = tagBitsFor(ps), extra = size - ps; return ps >= rec.end && (bits <= S ? extra === 0 : extra === (bits - S <= 8 ? 1 : bits - S <= 16 ? 2 : 4)); });
    if (ps === undefined) return fail('an unexpected spare-bit layout');
    const spare = new Uint8Array(ps); spare.set(rec.mask.subarray(0, Math.max(0, Math.min(rec.mask.length, ps - rec.offset))), rec.offset);
    const tagBits = Math.min(tagBitsFor(ps), S), tagMask = keepMostSignificant(spare, tagBits), occupied = spare.map(b => ~b & 0xff), occupiedCount = occupied.reduce((a, b) => a + popcount(b), 0);
    const masked = (v, mask) => { let r = 0n, bit = 1n; const b = this.bytes(v, mask.length); for (let i = 0; i < mask.length; i++) for (let m = 1; m < 256; m <<= 1) if (mask[i] & m) { if (b[i] & m) r |= bit; bit <<= 1n; } return Number(r); };
    return { ok: true, names, P, E, read: (v) => {
      const extra = size - ps ? num(v + ps, size - ps) : 0, tag = tagBits >= 32 ? masked(v, tagMask) : (extra * 2 ** tagBits) + masked(v, tagMask);
      if (tag < P) return tag;
      const pv = masked(v, occupied); return occupiedCount >= 32 ? pv + P : (((tag - P) * 2 ** occupiedCount) + pv) + P;
    } };
  }
  /** The __swift5_mpenum record of a type descriptor (swift/RemoteInspection/Records.h MultiPayloadEnumDescriptor), from every image, indexed once. */
  mpenumFor(desc) {
    if (!this.mpenum) {
      this.mpenum = new Map();
      for (const img of this.dyld?.images ?? []) for (const s of img.m?.sections ?? []) {
        if (s.name !== '__swift5_mpenum' || !s.size) continue;
        const base = s.addr + img.slide;
        for (let p = 0; p < s.size;) {
          const at = base + p, name = this.rel(at), sf = this.u32(at + 4), words = sf >>> 16; if (!words) break;
          const kind = this.u8(name), target = kind === 1 ? this.rel(name + 1) : kind === 2 ? this.ptr(this.rel(name + 1)) : 0;   // a direct (1) or indirect (2) symbolic reference to the type's descriptor
          if (target) {
            if (sf & 1) { const oc = this.u32(at + 8), count = oc & 0xffff, offset = oc >>> 16; this.mpenum.set(target, { spare: true, offset, end: offset + count, mask: this.bytes(at + 12, count) }); }
            else this.mpenum.set(target, { spare: false });
          }
          p += 4 + 4 * words;
        }
      }
    }
    return this.mpenum.get(desc) ?? null;
  }
  /** One value of a standard type at `a`, as Swift prints it, or null. */
  scalar(how, a) {
    switch (how) {
      case 'string': { const s = this.swiftString(a); return s === null ? null : JSON.stringify(s); }
      case 'double': return String(this.process.memory.float64(a));
      case 'float': return String(this.process.memory.float32(a));
      case 'bool': return this.u8(a) ? 'true' : 'false';
    }
    return null;
  }
  scalarAt(mangledName, a) {
    const s = SCALARS[mangledName]; if (!s || !this.ok(a, s[0])) return null;
    const [size, how] = s;
    if (how === 'int' || how === 'uint') { const v = this.uintLE(a, size); return String(how === 'int' ? BigInt.asIntN(size * 8, v) : v); }
    return this.scalar(how, a);
  }
  /** A payload of standard types: one (`SS`) or a tuple (`Si4code_SS7messaget`): "(code: 404, message: "…")"; null when a part is not one. */
  payloadText(mangledName, a) {
    if (!mangledName) return null;
    if (SCALARS[mangledName]) { const v = this.scalarAt(mangledName, a); return v === null ? null : `(${v})`; }
    const m = /^(.*)t$/.exec(mangledName); if (!m) return null;
    const parts = m[1].split('_').filter(Boolean), out = []; let off = 0;   // "Si2id_SS5shelft"; one labeled element: "Si5limit_t"
    for (const p of parts) {
      const e = /^(Si|Su|Sd|Sf|Sb|SS|s5Int64V|s6UInt64V|s5Int32V|s6UInt32V|s5Int16V|s6UInt16V|s4Int8V|s5UInt8V)(?:(\d+)([A-Za-z_]\w*))?$/.exec(p); if (!e) return null;
      const [size] = SCALARS[e[1]], align = ALIGN[size] ?? 8; off = (off + align - 1) & ~(align - 1);
      const label = e[3] && e[3].length === Number(e[2]) ? `${e[3]}: ` : ''; const v = this.scalarAt(e[1], a + off); if (v === null) return null;
      out.push(`${label}${v}`); off += size;
    }
    return `(${out.join(', ')})`;
  }
  /** The fields of a struct whose fields are standard types, read through its field offset vector: "name: value, ..."; null otherwise. */
  structText(meta, desc, value) {
    const fields = this.fields(desc), fov = this.u32(desc + 24); if (!fields.length || !fov || fov > 512 || fields.length > 16) return null;
    const out = [];
    for (let i = 0; i < fields.length; i++) {
      const f = fields[i], off = this.u32(meta + fov * 8 + i * 4), v = this.scalarAt(f.type, value + off);
      out.push(`${f.name}: ${v ?? '…'}`);
    }
    return out.join(', ');
  }
  /** What a Swift error value says: its type, its case and payload, and what the known error types carry (an NSError's domain and code, a decoding context). */
  swiftDetail(meta, value, tag) {
    const t = this.typeInfo(meta), d = { type: t.name };
    if (t.kind === 'enum' && t.desc) {
      const L = t.layout;
      if (tag >= 0 && L?.names?.[tag]) {
        d.case = L.names[tag];
        if (tag < L.P) { const f = this.fields(t.desc)[tag]; const p = f.indirect ? null : this.payloadText(f.type, value); if (p) d.payload = p; }
      } else d.caseNote = `case not read: ${L?.why ?? 'its tag is out of range'}${L?.names?.length ? ` (cases: ${L.names.join(', ')})` : ''}`;
      if (d.case && (t.name === 'Swift.DecodingError' || t.name === 'Swift.EncodingError')) Object.assign(d, this.codingContext(t.name, d.case, value));
    } else if (t.kind === 'struct' && t.desc) {
      const f = this.fields(t.desc);
      if (f.length && f[0].name === '_nsError') Object.assign(d, this.nsErrorFields(this.ptr(value)));   // CocoaError, URLError, ...: a struct around an NSError
      else { const s = this.structText(meta, t.desc, value); if (s) d.fields = s; }
    } else if (t.kind === 'class') {
      const obj = this.ptr(value); if (this.isKindOf(this.isaClass(obj), ['NSError', '__NSCFError'])) Object.assign(d, this.nsErrorFields(obj));
    }
    return d;
  }
  objcErrorDetail(obj, cls) {
    const d = { type: this.objcClassName(cls) };
    if (this.isKindOf(cls, ['NSError', '__NSCFError'])) Object.assign(d, this.nsErrorFields(obj));
    return d;
  }
  /** NSError (isa, reserved, code, domain, userInfo) and CFError (CFRuntimeBase, code, domain, userInfo): the same offsets. */
  nsErrorFields(obj) { if (!this.ok(obj, 40)) return {}; const domain = this.nsString(this.ptr(obj + 24)); return { domain: domain ?? 'domain not read', code: Number(BigInt.asIntN(64, this.u64(obj + 16))) }; }
  /** DecodingError's and EncodingError's payloads (Swift's stdlib Codable.swift; their layout is the stable ABI): the coding path's keys and the debug description. */
  codingContext(typeName, caseName, value) {
    // typeMismatch / valueNotFound (Any.Type, Context): the context at 8; keyNotFound (any CodingKey: 40 bytes, Context): at 40; dataCorrupted (Context): at 0; EncodingError.invalidValue (Any: 32, Context): at 32
    const at = { typeMismatch: 8, valueNotFound: 8, keyNotFound: 40, dataCorrupted: 0, invalidValue: 32 }[caseName]; if (at === undefined) return {};
    const ctx = value + at, out = {};
    out.codingPath = this.codingPath(this.ptr(ctx));
    const dd = this.swiftString(ctx + 8, 600); if (dd !== null) out.debugDescription = dd;
    if (caseName === 'keyNotFound') { const k = this.codingKey(value); if (k !== null) out.codingKey = k; }
    if (caseName === 'typeMismatch' || caseName === 'valueNotFound') { const m = this.ptr(value); if (m) out.expected = this.typeInfo(m).name; }
    if (this.ptr(ctx + 24)) out.underlying = true;
    return out;
  }
  /** [any CodingKey] (a Swift array: count at +16, elements from +32, 40 bytes each): each key's string value as far as memory says it. */
  codingPath(arr) {
    if (!this.ok(arr, 32)) return [];
    const n = Number(this.u64(arr + 16)); if (!(n >= 0 && n < 256)) return [];
    const out = []; for (let i = 0; i < n; i++) out.push(this.codingKey(arr + 32 + 40 * i) ?? '?');
    return out;
  }
  /** One `any CodingKey` existential (3 words of inline buffer, metadata, witness table): a synthesized CodingKeys case's name, or the stringValue / intValue field of a key struct. */
  codingKey(e) {
    const meta = this.ptr(e + 24), t = meta ? this.typeInfo(meta) : null; if (!t?.desc) return null;
    const w = this.vwt(meta), inline = w && !(w.flags & 0x20000), v = inline ? e : (() => { const box = this.ptr(e), mask = (w?.flags ?? 7) & 0xff; return alignUp(box + 16, mask); })();
    if (t.kind === 'enum') {   // a synthesized CodingKeys case (its name), or a key enum with a payload (an index: [n]; a string: the string)
      const tag = this.caseTag(meta, v), name = tag >= 0 ? t.layout.names[tag] ?? null : null; if (name === null || tag >= t.layout.P) return name;
      const type = this.fields(t.desc)[tag]?.type, one = type === 'Si' || type === 'SS' ? this.scalarAt(type, v) : null;
      if (one !== null) return type === 'Si' ? `[${one}]` : JSON.parse(one);
      const p = this.payloadText(type, v); return p ? `${name}${p}` : name;
    }
    if (t.kind === 'struct') {
      const fields = this.fields(t.desc), fov = this.u32(t.desc + 24), i = fields.findIndex(f => f.name === 'stringValue'), j = fields.findIndex(f => f.name === 'intValue');
      if (i >= 0 && fov) { const s = this.swiftString(v + this.u32(meta + fov * 8 + i * 4)); if (s !== null) {
        if (j >= 0) { const ia = v + this.u32(meta + fov * 8 + j * 4); if (fields[j].type === 'SiSg' && this.u8(ia + 8) === 0) return `Index ${BigInt.asIntN(64, this.u64(ia))}` === s ? `[${BigInt.asIntN(64, this.u64(ia))}]` : s; }
        return s; } }
    }
    return null;
  }
}

/** An address rounded up to an alignment (mask = alignment - 1); addresses pass 2^32, so not with 32-bit operators. */
const alignUp = (a, mask) => Math.ceil(a / (mask + 1)) * (mask + 1);
function popcount(b) { let n = 0; for (; b; b &= b - 1) n++; return n; }
/** A copy of a byte mask keeping only its `n` most significant set bits (TypeLowering's keepOnlyMostSignificantBits). */
function keepMostSignificant(mask, n) {
  const out = Uint8Array.from(mask); let count = 0;
  for (let i = out.length - 1; i >= 0; i--) for (let b = 128; b > 0; b >>= 1) { if (!(out[i] & b)) continue; if (count < n) count++; else out[i] &= ~b; }
  return out;
}

/** One record as a line: "Type.case(payload) [domain code] — detail", for traces and the summary. */
export function thrownText(r) {
  if (!r) return '';
  if (r.kind === 'objc') return `Objective-C exception ${r.type}${r.name ? ` ${r.name}` : ''}${r.reason ? `: ${r.reason}` : ''}`;
  let s = `${r.type}${r.case ? `.${r.case}` : ''}${r.payload ?? ''}${r.fields ? `(${r.fields})` : ''}`;
  if (r.domain !== undefined) s += ` (domain ${r.domain}, code ${r.code})`;
  if (r.codingPath) s += ` at coding path ${r.codingPath.length ? r.codingPath.reduce((p, k) => (/^\[\d+\]$/.test(k) ? `${p}${k}` : `${p}${p ? '.' : ''}${k}`), '') : '(top level)'}${r.codingKey ? ` (key ${JSON.stringify(r.codingKey)})` : ''}${r.expected ? ` (expected ${r.expected})` : ''}`;
  if (r.debugDescription) s += `: ${r.debugDescription}`;
  if (r.caseNote) s += ` (${r.caseNote})`;
  return s;
}
