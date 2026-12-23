// Usage and size of the running APK (docs/USAGE-CLEANUP.md): what the app's code reached in this VM, how big each folder, file, DEX and package of the APK is, and a trimmed
// copy of the APK without the classes nothing reached, for the user to test how small the app gets when the parts a run never touched are left out.
//
//   usageReport(rt, archive)   sizes of the APK's folders and files (compressed and expanded), of its DEX files and packages (the bytes each class's own items take), and per
//                              class whether the run reached it. A class is "reached" when any of these saw it: the WebAssembly core's linker laid it out (an instruction named
//                              it, it is the superclass, an interface or an array component of one that was, a host call asked for it, or the first-use profile of an earlier
//                              run of the same APK prepared it), the JavaScript engine called one of its methods or initialized it, or a java.lang.Class object was made for it
//                              (reflection, const-class). "Kept" adds what the trimmed copy must keep for the reached ones to load: their superclasses and interfaces, and
//                              every class the manifest names (components, the Application, meta-data values that are class names).
//   trimApk(rt, archive)       the APK rebuilt with those classes only: each DEX of the base APK has the class definitions of the others and the data only they used removed
//                              (code, class data, debug information, annotations, static values); the identifier tables (strings, types, methods, fields) are kept as they are,
//                              so no instruction changes. The ZIP is rewritten aligned (4 bytes, 16 KiB for stored native libraries) and UNSIGNED: the old signature
//                              no longer matches, so META-INF's v1 signature files are dropped and the APK Signing Block is not copied. Sign it (apksigner) to install it.
// What it does not do: remove methods or fields of a kept class, shrink the identifier tables, or touch resources. Classes the run did not reach may still be needed by a path the
// run did not take (another screen, a push, an error path, reflection on a name built at run time): the copy is a test of how small the app gets, not a release build.
// Imported by src/code-service.js on its first 'usage-*' operation only. Worker and Node tests: no DOM, no process.*.
import { APKError } from './apk-error.js?v=c69b9d5d6e0e';
import { crc32 } from './zip-entry.js?v=c69b9d5d6e0e';
import { parseManifest } from './apk-loader.js?v=c69b9d5d6e0e';
import { sha1 } from './websocket-bridge.js?v=c69b9d5d6e0e';

const fail = (code, message) => Object.assign(new APKError(message), { code });
const dotted = descriptor => descriptor.slice(1, -1).replaceAll('/', '.');
const NO_INDEX = 0xffffffff, UTF8 = new TextDecoder();
const SIGNATURE_FILE = /^META-INF\/(?:MANIFEST\.MF|[^/]+\.(?:SF|RSA|DSA|EC))$/i;

// ---- DEX reading ------------------------------------------------------------------------------------------------------------------------------------------------------
class Reader {
  constructor(bytes) { this.bytes = bytes; this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength); }
  u8(p) { return this.bytes[p]; }
  u16(p) { return this.view.getUint16(p, true); }
  u32(p) { return this.view.getUint32(p, true); }
  /** [value, next position] */
  uleb(p) { let value = 0, shift = 0, b; do { b = this.bytes[p++]; value |= (b & 0x7f) << shift; shift += 7; } while (b & 0x80 && shift < 35); return [value >>> 0, p]; }
  sleb(p) { let value = 0, shift = 0, b; do { b = this.bytes[p++]; value |= (b & 0x7f) << shift; shift += 7; } while (b & 0x80 && shift < 35); if (shift < 32 && (b & 0x40)) value |= -1 << shift; return [value | 0, p]; }
  skipUleb(p) { while (this.bytes[p++] & 0x80); return p; }
}
// encoded_value / encoded_array / encoded_annotation (dex-format.html): the end of each
function skipValue(r, p) {
  const head = r.u8(p++), type = head & 0x1f, arg = head >> 5;
  if (type === 0x1c) return skipArray(r, p);
  if (type === 0x1d) return skipAnnotation(r, p);
  if (type === 0x1e || type === 0x1f) return p;
  return p + arg + 1;
}
function skipArray(r, p) { let size; [size, p] = r.uleb(p); for (let i = 0; i < size; i++) p = skipValue(r, p); return p; }
function skipAnnotation(r, p) { p = r.skipUleb(p); let size; [size, p] = r.uleb(p); for (let i = 0; i < size; i++) { p = r.skipUleb(p); p = skipValue(r, p); } return p; }
function debugInfoEnd(r, p) {
  p = r.skipUleb(p); let params; [params, p] = r.uleb(p); for (let i = 0; i < params; i++) p = r.skipUleb(p);
  for (;;) {
    const op = r.u8(p++);
    switch (op) {
      case 0x00: return p;
      case 0x01: case 0x02: case 0x05: case 0x06: case 0x09: p = r.skipUleb(p); break;
      case 0x03: p = r.skipUleb(r.skipUleb(r.skipUleb(p))); break;
      case 0x04: p = r.skipUleb(r.skipUleb(r.skipUleb(r.skipUleb(p)))); break;
      default: break;   // 0x07, 0x08 and the special opcodes: no operands
    }
  }
}
function codeItemEnd(r, p) {
  const tries = r.u16(p + 6), insns = r.u32(p + 12); let q = p + 16 + insns * 2;
  if (tries > 0) {
    if (insns & 1) q += 2; q += tries * 8;
    let handlers; [handlers, q] = r.uleb(q);
    for (let i = 0; i < handlers; i++) { let size; [size, q] = r.sleb(q); for (let k = 0; k < Math.abs(size); k++) q = r.skipUleb(r.skipUleb(q)); if (size <= 0) q = r.skipUleb(q); }
  }
  return q;
}
function readClassData(r, p) {
  const start = p, counts = [];
  for (let i = 0; i < 4; i++) { let n; [n, p] = r.uleb(p); counts.push(n); }
  const fields = [], methods = [];
  for (let i = 0; i < counts[0] + counts[1]; i++) { let diff, flags; [diff, p] = r.uleb(p); [flags, p] = r.uleb(p); fields.push([diff, flags]); }
  for (let i = 0; i < counts[2] + counts[3]; i++) { let diff, flags, code; [diff, p] = r.uleb(p); [flags, p] = r.uleb(p); [code, p] = r.uleb(p); methods.push([diff, flags, code]); }
  return { counts, fields, methods, start, end: p };
}

/** The header, identifier tables and map of a DEX. */
function dexLayout(bytes) {
  const r = new Reader(bytes);
  const magic = String.fromCharCode(...bytes.subarray(0, 8));
  if (!/^dex\n0(35|36|37|38|39|40)\0$/.test(magic)) throw fail('unsupported', 'The DEX is not version 035 to 040');
  if (r.u32(32) !== bytes.length || r.u32(36) !== 0x70 || r.u32(40) !== 0x12345678) throw fail('unsupported', 'Malformed DEX header');
  const table = at => ({ size: r.u32(at), off: r.u32(at + 4) });
  const L = { r, magic: bytes.subarray(0, 8), strings: table(56), types: table(64), protos: table(72), fields: table(80), methods: table(88), classes: table(96), callSites: { size: 0, off: 0 }, handles: { size: 0, off: 0 } };
  const mapOff = r.u32(52), n = r.u32(mapOff);
  for (let i = 0; i < n; i++) {
    const at = mapOff + 4 + 12 * i, type = r.u16(at), size = r.u32(at + 4), off = r.u32(at + 8);
    if (type === 0x0007) L.callSites = { size, off };
    else if (type === 0x0008) L.handles = { size, off };
    else if (type === 0xf000) throw fail('unsupported', 'The DEX has hidden-API data (a platform DEX): not trimmed');
    else if (![0x0000, 0x0001, 0x0002, 0x0003, 0x0004, 0x0005, 0x0006, 0x1000, 0x1001, 0x1002, 0x1003, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006].includes(type))
      throw fail('unsupported', `The DEX has a map item of type 0x${type.toString(16)} this trimmer does not know`);
  }
  return L;
}
const typeName = (L, typeIndex, cache) => {
  let name = cache.get(typeIndex); if (name !== undefined) return name;
  const r = L.r, stringIndex = r.u32(L.types.off + 4 * typeIndex); let [, p] = r.uleb(r.u32(L.strings.off + 4 * stringIndex)); const start = p; while (r.bytes[p]) p++;
  name = UTF8.decode(r.bytes.subarray(start, p)); cache.set(typeIndex, name); return name;   // descriptors are ASCII in practice; MUTF-8 differs from UTF-8 only for NUL and supplementary characters
};

/** Per class of a DEX: { descriptor, superclass, interfaces, annotationTypes (visible at run time), bytes, methods } (methods: those with code) where bytes counts the class definition and the data items it points to (shared items once per class). */
export function dexClasses(bytes) {
  const L = dexLayout(bytes), r = L.r, names = new Map(), out = [];
  for (let i = 0; i < L.classes.size; i++) {
    const at = L.classes.off + 32 * i, descriptor = typeName(L, r.u32(at), names);
    const superIndex = r.u32(at + 8), interfacesOff = r.u32(at + 12), annotationsOff = r.u32(at + 20), dataOff = r.u32(at + 24), staticsOff = r.u32(at + 28);
    const interfaces = [];
    if (interfacesOff) { const n = r.u32(interfacesOff); for (let k = 0; k < n; k++) interfaces.push(typeName(L, r.u16(interfacesOff + 4 + 2 * k), names)); }
    let size = 32, methods = 0;
    if (dataOff) {
      const data = readClassData(r, dataOff); size += data.end - data.start;
      for (const [, , code] of data.methods) if (code) { methods++; size += codeItemEnd(r, code) - code; const debug = r.u32(code + 8); if (debug) size += debugInfoEnd(r, debug) - debug; }
    }
    if (staticsOff) size += skipArray(r, staticsOff) - staticsOff;
    const annotationTypes = [];
    if (annotationsOff) size += annotationBytes(r, annotationsOff, typeIndex => annotationTypes.push(typeName(L, typeIndex, names)));
    out.push({ descriptor, superclass: superIndex === NO_INDEX ? null : typeName(L, superIndex, names), interfaces, annotationTypes, bytes: size, methods });
  }
  return out;
}
/** The bytes of an annotations directory and what it points to; `runtimeType(typeIndex)` for each annotation visible at run time (reflection can read it). */
function annotationBytes(r, dir, runtimeType) {
  const sets = new Set(), lists = new Set(); let size = 16;
  const classSet = r.u32(dir), fields = r.u32(dir + 4), methods = r.u32(dir + 8), params = r.u32(dir + 12);
  if (classSet) sets.add(classSet);
  let p = dir + 16;
  for (let i = 0; i < fields + methods; i++, p += 8) sets.add(r.u32(p + 4));
  for (let i = 0; i < params; i++, p += 8) lists.add(r.u32(p + 4));
  size += 8 * (fields + methods + params);
  for (const list of lists) { const n = r.u32(list); size += 4 + 4 * n; for (let k = 0; k < n; k++) { const set = r.u32(list + 4 + 4 * k); if (set) sets.add(set); } }
  const items = new Set();
  for (const set of sets) { const n = r.u32(set); size += 4 + 4 * n; for (let k = 0; k < n; k++) items.add(r.u32(set + 4 + 4 * k)); }
  for (const item of items) { size += skipAnnotation(r, item + 1) - item; if (r.u8(item) === 1) runtimeType(r.uleb(item + 1)[0]); }
  return size;
}

// ---- DEX writing ------------------------------------------------------------------------------------------------------------------------------------------------------
class Writer {
  constructor(capacity) { this.bytes = new Uint8Array(Math.max(1024, capacity)); this.length = 0; }
  room(n) { if (this.length + n <= this.bytes.length) return; let size = this.bytes.length * 2; while (size < this.length + n) size *= 2; const next = new Uint8Array(size); next.set(this.bytes.subarray(0, this.length)); this.bytes = next; }
  u8(v) { this.room(1); this.bytes[this.length++] = v; }
  u16(v) { this.room(2); this.bytes[this.length++] = v & 0xff; this.bytes[this.length++] = (v >>> 8) & 0xff; }
  u32(v) { this.room(4); for (let i = 0; i < 4; i++) this.bytes[this.length++] = (v >>> (8 * i)) & 0xff; }
  uleb(v) { v >>>= 0; do { let b = v & 0x7f; v >>>= 7; if (v) b |= 0x80; this.u8(b); } while (v); }
  copy(source) { this.room(source.length); this.bytes.set(source, this.length); this.length += source.length; }
  align4() { while (this.length & 3) this.u8(0); }
  set32(at, v) { for (let i = 0; i < 4; i++) this.bytes[at + i] = (v >>> (8 * i)) & 0xff; }
  done() { return this.bytes.slice(0, this.length); }
}
function adler32(bytes, from) {
  let a = 1, b = 0;
  for (let p = from; p < bytes.length;) { const end = Math.min(bytes.length, p + 3800); for (; p < end; p++) { a += bytes[p]; b += a; } a %= 65521; b %= 65521; }
  return ((b << 16) | a) >>> 0;
}

/**
 * The DEX with only the classes `keep(descriptor)` accepts. Identifier tables stay as they are (no instruction is rewritten); the data the removed classes alone used goes.
 * Returns { bytes, kept, removed }.
 */
export function trimDex(bytes, keep) {
  const L = dexLayout(bytes), r = L.r, names = new Map();
  const keptDefs = [];
  for (let i = 0; i < L.classes.size; i++) { const at = L.classes.off + 32 * i; if (keep(typeName(L, r.u32(at), names))) keptDefs.push(at); }
  // what the kept data reaches, per kind (old offsets)
  const stringData = [], typeLists = new Set(), annotationDirs = new Set(), annotationSets = new Set(), refLists = new Set(), annotationItems = new Set(), arrays = new Set(), codes = new Set(), debugs = new Set(), classData = new Set();
  for (let i = 0; i < L.strings.size; i++) stringData.push(r.u32(L.strings.off + 4 * i));
  for (let i = 0; i < L.protos.size; i++) { const off = r.u32(L.protos.off + 12 * i + 8); if (off) typeLists.add(off); }
  for (let i = 0; i < L.callSites.size; i++) arrays.add(r.u32(L.callSites.off + 4 * i));
  const parsedData = new Map();
  for (const at of keptDefs) {
    const interfaces = r.u32(at + 12), annotations = r.u32(at + 20), data = r.u32(at + 24), statics = r.u32(at + 28);
    if (interfaces) typeLists.add(interfaces);
    if (statics) arrays.add(statics);
    if (data && !parsedData.has(data)) { const cd = readClassData(r, data); parsedData.set(data, cd); classData.add(data); for (const [, , code] of cd.methods) if (code) { codes.add(code); const debug = r.u32(code + 8); if (debug) debugs.add(debug); } }
    if (annotations && !annotationDirs.has(annotations)) {
      annotationDirs.add(annotations);
      const classSet = r.u32(annotations), fields = r.u32(annotations + 4), methods = r.u32(annotations + 8), params = r.u32(annotations + 12);
      if (classSet) annotationSets.add(classSet);
      let p = annotations + 16;
      for (let k = 0; k < fields + methods; k++, p += 8) annotationSets.add(r.u32(p + 4));
      for (let k = 0; k < params; k++, p += 8) refLists.add(r.u32(p + 4));
    }
  }
  for (const list of refLists) { const n = r.u32(list); for (let k = 0; k < n; k++) { const set = r.u32(list + 4 + 4 * k); if (set) annotationSets.add(set); } }
  for (const set of annotationSets) { const n = r.u32(set); for (let k = 0; k < n; k++) annotationItems.add(r.u32(set + 4 + 4 * k)); }

  const w = new Writer(bytes.length), sorted = set => [...set].sort((a, b) => a - b);
  // identifier area: header, string_ids, type_ids, proto_ids, field_ids, method_ids, class_defs, call_site_ids, method_handles
  w.copy(new Uint8Array(0x70));
  const at = {}; const reserve = (name, count, width) => { at[name] = count ? w.length : 0; w.copy(new Uint8Array(count * width)); };
  reserve('strings', L.strings.size, 4); reserve('types', L.types.size, 4); reserve('protos', L.protos.size, 12); reserve('fields', L.fields.size, 8); reserve('methods', L.methods.size, 8);
  reserve('classes', keptDefs.length, 32); reserve('callSites', L.callSites.size, 4); reserve('handles', L.handles.size, 8);
  w.bytes.set(bytes.subarray(L.types.off, L.types.off + 4 * L.types.size), at.types);
  w.bytes.set(bytes.subarray(L.fields.off, L.fields.off + 8 * L.fields.size), at.fields);
  w.bytes.set(bytes.subarray(L.methods.off, L.methods.off + 8 * L.methods.size), at.methods);
  if (L.handles.size) w.bytes.set(bytes.subarray(L.handles.off, L.handles.off + 8 * L.handles.size), at.handles);
  w.align4();
  const dataOff = w.length, map = [];
  const section = (type, offsets, end, align) => {
    const moved = new Map(); if (offsets.length === 0) return moved;
    if (align) w.align4();
    const start = w.length;
    for (const off of offsets) { if (align) w.align4(); moved.set(off, w.length); w.copy(bytes.subarray(off, end(off))); }
    map.push([type, offsets.length, start]); return moved;
  };
  const writeTable = (type, offsets, rewrite) => {   // items of u32 offsets that point to other items: rewritten
    const moved = new Map(); if (offsets.length === 0) return moved;
    w.align4(); const start = w.length;
    for (const off of offsets) { w.align4(); moved.set(off, w.length); rewrite(off); }
    map.push([type, offsets.length, start]); return moved;
  };
  // code first, as d8 lays it out: class_data's uleb code offsets stay as short as they were. The debug_info offsets are written once that section is placed.
  const codePatches = [];
  const codesMoved = writeTable(0x2001, sorted(codes), off => {
    const end = codeItemEnd(r, off), debug = r.u32(off + 8), start = w.length;
    w.copy(bytes.subarray(off, end)); codePatches.push([start + 8, debug]);
  });
  const debugMoved = section(0x2003, sorted(debugs), off => debugInfoEnd(r, off), false);
  for (const [at, debug] of codePatches) w.set32(at, debug ? debugMoved.get(debug) : 0);
  // string data in string_ids order (each string's own item; identical offsets are written once)
  const strings = section(0x2002, sorted(new Set(stringData)), off => { let p = r.skipUleb(off); while (bytes[p]) p++; return p + 1; }, false);
  for (let i = 0; i < L.strings.size; i++) w.set32(at.strings + 4 * i, strings.get(stringData[i]));
  const lists = section(0x1001, sorted(typeLists), off => off + 4 + 2 * r.u32(off), true);
  const itemsMoved = section(0x2004, sorted(annotationItems), off => skipAnnotation(r, off + 1), false);
  const setsMoved = writeTable(0x1003, sorted(annotationSets), off => { const n = r.u32(off); w.u32(n); for (let k = 0; k < n; k++) w.u32(itemsMoved.get(r.u32(off + 4 + 4 * k))); });
  const refsMoved = writeTable(0x1002, sorted(refLists), off => { const n = r.u32(off); w.u32(n); for (let k = 0; k < n; k++) { const set = r.u32(off + 4 + 4 * k); w.u32(set ? setsMoved.get(set) : 0); } });
  const dirsMoved = writeTable(0x2006, sorted(annotationDirs), off => {
    const classSet = r.u32(off), fields = r.u32(off + 4), methods = r.u32(off + 8), params = r.u32(off + 12);
    w.u32(classSet ? setsMoved.get(classSet) : 0); w.u32(fields); w.u32(methods); w.u32(params);
    let p = off + 16;
    for (let k = 0; k < fields + methods; k++, p += 8) { w.u32(r.u32(p)); w.u32(setsMoved.get(r.u32(p + 4))); }
    for (let k = 0; k < params; k++, p += 8) { w.u32(r.u32(p)); w.u32(refsMoved.get(r.u32(p + 4))); }
  });
  const arraysMoved = section(0x2005, sorted(arrays), off => skipArray(r, off), false);
  const dataMoved = new Map();
  { const offsets = sorted(classData); if (offsets.length) { const start = w.length;
    for (const off of offsets) {
      const cd = parsedData.get(off); dataMoved.set(off, w.length);
      for (const n of cd.counts) w.uleb(n);
      for (const [diff, flags] of cd.fields) { w.uleb(diff); w.uleb(flags); }
      for (const [diff, flags, code] of cd.methods) { w.uleb(diff); w.uleb(flags); w.uleb(code ? codesMoved.get(code) : 0); }
    }
    map.push([0x2000, offsets.length, start]); } }
  // the identifier entries that point into the data
  for (let i = 0; i < L.protos.size; i++) {
    const from = L.protos.off + 12 * i, to = at.protos + 12 * i, params = r.u32(from + 8);
    w.set32(to, r.u32(from)); w.set32(to + 4, r.u32(from + 4)); w.set32(to + 8, params ? lists.get(params) : 0);
  }
  keptDefs.forEach((from, i) => {
    const to = at.classes + 32 * i, interfaces = r.u32(from + 12), annotations = r.u32(from + 20), data = r.u32(from + 24), statics = r.u32(from + 28);
    for (const k of [0, 4, 8, 16]) w.set32(to + k, r.u32(from + k));
    w.set32(to + 12, interfaces ? lists.get(interfaces) : 0); w.set32(to + 20, annotations ? dirsMoved.get(annotations) : 0);
    w.set32(to + 24, data ? dataMoved.get(data) : 0); w.set32(to + 28, statics ? arraysMoved.get(statics) : 0);
  });
  for (let i = 0; i < L.callSites.size; i++) w.set32(at.callSites + 4 * i, arraysMoved.get(r.u32(L.callSites.off + 4 * i)));
  // the map
  w.align4(); const mapOff = w.length;
  const ids = [[0x0000, 1, 0], [0x0001, L.strings.size, at.strings], [0x0002, L.types.size, at.types], [0x0003, L.protos.size, at.protos], [0x0004, L.fields.size, at.fields],
    [0x0005, L.methods.size, at.methods], [0x0006, keptDefs.length, at.classes], [0x0007, L.callSites.size, at.callSites], [0x0008, L.handles.size, at.handles]].filter(([, count]) => count > 0);
  const entries = [...ids, ...map, [0x1000, 1, mapOff]].sort((a, b) => a[2] - b[2]);
  w.u32(entries.length); for (const [type, count, off] of entries) { w.u16(type); w.u16(0); w.u32(count); w.u32(off); }
  const out = w.done();
  // header
  out.set(L.magic, 0);
  const put = (p, v) => { out[p] = v & 0xff; out[p + 1] = (v >>> 8) & 0xff; out[p + 2] = (v >>> 16) & 0xff; out[p + 3] = (v >>> 24) & 0xff; };
  put(32, out.length); put(36, 0x70); put(40, 0x12345678); put(44, 0); put(48, 0); put(52, mapOff);
  const header = [[56, 'strings', L.strings.size], [64, 'types', L.types.size], [72, 'protos', L.protos.size], [80, 'fields', L.fields.size], [88, 'methods', L.methods.size], [96, 'classes', keptDefs.length]];
  for (const [p, name, count] of header) { put(p, count); put(p + 4, count ? at[name] : 0); }
  put(104, out.length - dataOff); put(108, dataOff);
  out.set(sha1(out.subarray(32)), 12);
  put(8, adler32(out, 12));
  return { bytes: out, kept: keptDefs.length, removed: L.classes.size - keptDefs.length };
}

// ---- ZIP writing ------------------------------------------------------------------------------------------------------------------------------------------------------
async function deflateRaw(bytes) {
  if (typeof CompressionStream !== 'function') return null;
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
/**
 * The archive rewritten: `replace` maps entry names to new contents, signature files are dropped, every entry is written with its sizes in the local header (no data descriptor)
 * and stored entries are aligned as zipalign -p does (4 bytes; 16 KiB for native libraries) with an alignment extra field (0xd935). No signature: apksigner signs it.
 */
export async function rebuildApk(archive, replace = new Map()) {
  // `replace` values may be functions that make the new contents when the entry is written: one DEX is expanded, trimmed and compressed at a time, and only its compressed
  // bytes stay. The archive is assembled as a Blob of parts (the entries copied as they were are views of the original archive, not copies).
  const parts = [], central = []; let offset = 0, dropped = [];
  const encoder = new TextEncoder();
  for (const [name, entry] of archive.entries) {
    if (SIGNATURE_FILE.test(name)) { dropped.push(name); continue; }
    let method = entry.method, data, crc = entry.crc, size = entry.size;
    let replacement = replace.get(name); if (typeof replacement === 'function') replacement = replacement();
    if (replacement) {
      size = replacement.length; crc = crc32(replacement) >>> 0;
      const packed = method === 8 ? await deflateRaw(replacement) : null;
      if (packed && packed.length < replacement.length) data = packed; else { data = replacement; method = 0; }
    } else { const { start } = archive.payload(name); data = archive.reader.bytes.subarray(start, start + entry.compressed); }
    replacement = null;
    const nameBytes = encoder.encode(name), flags = entry.flags & 0x0800;   // keep only the UTF-8 name flag: sizes are in the header, no data descriptor
    let extra = new Uint8Array(0);
    if (method === 0) {
      const align = /^lib\/.+\.so$/.test(name) ? 16384 : 4, base = offset + 30 + nameBytes.length;
      if (base % align !== 0) { let length = 6; while ((base + length) % align !== 0) length++; extra = new Uint8Array(length); extra[0] = 0x35; extra[1] = 0xd9; extra[2] = (length - 4) & 0xff; extra[3] = (length - 4) >> 8; extra[4] = align & 0xff; extra[5] = align >> 8; }
    }
    const local = new Uint8Array(30 + nameBytes.length + extra.length), lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true); lv.setUint16(4, method === 0 ? 10 : 20, true); lv.setUint16(6, flags, true); lv.setUint16(8, method, true); lv.setUint16(10, 0, true); lv.setUint16(12, 0x21, true);
    lv.setUint32(14, crc, true); lv.setUint32(18, data.length, true); lv.setUint32(22, size, true); lv.setUint16(26, nameBytes.length, true); lv.setUint16(28, extra.length, true);
    local.set(nameBytes, 30); local.set(extra, 30 + nameBytes.length);
    parts.push(local, data);
    central.push({ nameBytes, flags, method, crc, compressed: data.length, size, offset });
    offset += local.length + data.length;
  }
  const directoryStart = offset;
  for (const c of central) {
    const record = new Uint8Array(46 + c.nameBytes.length), v = new DataView(record.buffer);
    v.setUint32(0, 0x02014b50, true); v.setUint16(4, 20, true); v.setUint16(6, c.method === 0 ? 10 : 20, true); v.setUint16(8, c.flags, true); v.setUint16(10, c.method, true); v.setUint16(12, 0, true); v.setUint16(14, 0x21, true);
    v.setUint32(16, c.crc, true); v.setUint32(20, c.compressed, true); v.setUint32(24, c.size, true); v.setUint16(28, c.nameBytes.length, true); v.setUint32(42, c.offset, true);
    record.set(c.nameBytes, 46); parts.push(record); offset += record.length;
  }
  const end = new Uint8Array(22), ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true); ev.setUint16(8, central.length, true); ev.setUint16(10, central.length, true); ev.setUint32(12, offset - directoryStart, true); ev.setUint32(16, directoryStart, true);
  parts.push(end); offset += 22;
  return { blob: new Blob(parts, { type: 'application/vnd.android.package-archive' }), size: offset, dropped };
}

// ---- what the run reached ---------------------------------------------------------------------------------------------------------------------------------------------
/** The base APK's DEX entries the VM loaded: [{ name, dex }] (splits and code loaded at run time are not in this archive). */
function baseDexes(rt, archive) {
  const out = [];
  for (const file of rt?.dex?.files ?? []) if (archive.entries.has(file.filename) && /^classes\d*\.dex$/.test(file.filename)) out.push({ name: file.filename, dex: file.dex });
  return out;
}
function reachedSets(rt) {
  const classes = new Set(), methods = new Set(), sources = { linkerTypes: [], preparedTypes: [], jsMethods: 0, initialized: 0, classObjects: 0, methodsTruncated: !!rt.methodEvidenceTruncated };
  const linker = rt.wasm?.linker ?? null, prepared = rt.prepareAhead?.preparedTypes ?? null;
  if (linker) {
    for (const info of linker.classList ?? []) if (info.cls && info.type?.[0] === 'L') { classes.add(info.type); (prepared?.has(info.type) ? sources.preparedTypes : sources.linkerTypes).push(info.type); }
    for (const mi of linker.methodList ?? []) if (mi.pool && mi.def?.code && mi.owner?.type) methods.add(`${mi.owner.type}->${mi.nameSig}`);
  }
  for (const evidence of rt.methodEvidence?.values?.() ?? []) if (evidence.origin === 'apk' && evidence.calls > 0) { classes.add(evidence.owner); methods.add(evidence.key); sources.jsMethods++; }
  for (const [type, state] of rt.initialized ?? []) if (state?.status === 'initialized' && type[0] === 'L') { classes.add(type); sources.initialized++; }
  for (const type of rt.classObjects?.keys?.() ?? []) if (typeof type === 'string' && type[0] === 'L') { classes.add(type); sources.classObjects++; }
  return { classes, methods, sources, engine: linker ? 'wasm' : 'js' };
}
/** Every class name the manifest gives (components, the Application, the factory, meta-data values that name a class of the APK). */
function manifestClasses(rt, defined) {
  const out = new Set();
  let manifest = null; try { manifest = parseManifest(rt.apkReader('AndroidManifest.xml')); } catch { return out; }
  const seen = new Set(), walk = value => {
    if (typeof value === 'string') { if (/^[A-Za-z_$][\w$]*(\.[\w$]+)+$/.test(value)) { const d = `L${value.replaceAll('.', '/')};`; if (defined.has(d)) out.add(d); } return; }
    if (!value || typeof value !== 'object' || seen.has(value)) return; seen.add(value);
    for (const item of Array.isArray(value) ? value : Object.values(value)) walk(item);
  };
  walk(manifest); return out;
}
const readDex = (archive, name) => archive.readEntrySync(name, 256 * 1024 * 1024);
function analyse(rt, archive) {
  const dexes = baseDexes(rt, archive);
  if (dexes.length === 0) throw fail('unsupported', 'No DEX file of the base APK is loaded');
  // measured again on every call (about 0.26 s for 22 MB of DEX): nothing is kept between two reports, so the view costs no memory while it is closed
  const perDex = dexes.map(({ name }) => { const bytes = readDex(archive, name); return { name, size: bytes.length, classes: dexClasses(bytes) }; });   // the class sizes are kept for this VM, not the bytes
  const all = new Map(); for (const d of perDex) for (const c of d.classes) if (!all.has(c.descriptor)) all.set(c.descriptor, { ...c, dex: d.name });
  const reached = reachedSets(rt), manifest = manifestClasses(rt, all);
  { const s = reached.sources; s.linker = s.linkerTypes.filter(t => all.has(t)).length; s.prepared = s.preparedTypes.filter(t => all.has(t)).length; delete s.linkerTypes; delete s.preparedTypes; }   // the APK's classes only
  const kept = new Set(), stack = [];
  const add = d => { if (all.has(d) && !kept.has(d)) { kept.add(d); stack.push(d); } };
  for (const d of reached.classes) add(d); for (const d of manifest) add(d);
  while (stack.length) { const c = all.get(stack.pop()); if (c.superclass) add(c.superclass); for (const i of c.interfaces) add(i); for (const a of c.annotationTypes) add(a); }
  return { perDex, all, reached, manifest, kept };
}

/** The report the Code tool's Usage view shows. `limit` rows per list. */
export function usageReport(rt, archive, { limit = 300 } = {}) {
  if (!archive?.entries) throw fail('unsupported', 'The APK archive is not available in this VM');
  const { perDex, all, reached, manifest, kept } = analyse(rt, archive);
  // folders and files
  const folders = new Map(); let total = 0, totalCompressed = 0;
  for (const [name, entry] of archive.entries) {
    total += entry.size; totalCompressed += entry.compressed;
    const parts = name.split('/'); for (let depth = 1; depth < parts.length; depth++) { const path = parts.slice(0, depth).join('/') + '/'; const f = folders.get(path) ?? { path, files: 0, size: 0, compressed: 0, depth }; f.files++; f.size += entry.size; f.compressed += entry.compressed; folders.set(path, f); }
  }
  const byCompressed = (a, b) => b.compressed - a.compressed || b.size - a.size;
  const files = [...archive.entries.values()].map(e => ({ path: e.name, size: e.size, compressed: e.compressed, stored: e.method === 0 })).sort(byCompressed);
  // DEX and packages
  const packages = new Map(), dex = [];
  for (const d of perDex) {
    let used = 0, keptHere = 0, keptBytes = 0;
    for (const c of d.classes) {
      if (all.get(c.descriptor)?.dex !== d.name) continue;
      const isKept = kept.has(c.descriptor), isReached = reached.classes.has(c.descriptor); if (isReached) used++; if (isKept) { keptHere++; keptBytes += c.bytes; }
      const slash = c.descriptor.lastIndexOf('/'), name = slash > 0 ? c.descriptor.slice(1, slash).replaceAll('/', '.') : '(default package)';
      const p = packages.get(name) ?? { name, classes: 0, reached: 0, kept: 0, bytes: 0, removableBytes: 0 }; p.classes++; p.bytes += c.bytes;
      if (isReached) p.reached++; if (isKept) p.kept++; else p.removableBytes += c.bytes; packages.set(name, p);
    }
    const entry = archive.entries.get(d.name);
    dex.push({ name: d.name, size: d.size, compressed: entry?.compressed ?? null, classes: d.classes.length, reached: used, kept: keptHere, keptClassBytes: keptBytes, classBytes: d.classes.reduce((s, c) => s + c.bytes, 0) });
  }
  const removable = [...all.values()].filter(c => !kept.has(c.descriptor)).sort((a, b) => b.bytes - a.bytes);
  let methodCount = 0; for (const c of all.values()) methodCount += c.methods;
  return {
    engine: reached.engine, sources: reached.sources, apk: { entries: archive.entries.size, size: total, compressed: totalCompressed },
    folders: [...folders.values()].sort(byCompressed).slice(0, limit), files: files.slice(0, limit), dex,
    packages: [...packages.values()].sort((a, b) => b.removableBytes - a.removableBytes || b.bytes - a.bytes).slice(0, limit),
    classes: { total: all.size, reached: [...reached.classes].filter(d => all.has(d)).length, manifest: manifest.size, kept: kept.size, removable: removable.length, removableBytes: removable.reduce((s, c) => s + c.bytes, 0) },
    methods: { reached: [...reached.methods].filter(key => all.has(key.slice(0, key.indexOf('->')))).length, total: methodCount },
    removable: removable.slice(0, limit).map(c => ({ descriptor: c.descriptor, bytes: c.bytes, dex: c.dex })),
  };
}
/** The full lists as text, one dotted class name per line: 'kept' (what the trimmed copy and the Gradle task keep), 'reached' or 'removable'. */
export function usageList(rt, archive, which = 'kept') {
  const { all, reached, kept } = analyse(rt, archive);
  const names = which === 'reached' ? [...reached.classes].filter(d => all.has(d)) : which === 'removable' ? [...all.keys()].filter(d => !kept.has(d)) : [...kept];
  return names.map(dotted).sort().join('\n') + '\n';
}
/** The trimmed, unsigned copy of the APK: { blob, before, after, dex: [{ name, before, after, kept, removed }], dropped }. One DEX in memory at a time. */
export async function trimApk(rt, archive) {
  const { perDex, kept } = analyse(rt, archive);
  const replace = new Map(), dex = [];
  for (const d of perDex) replace.set(d.name, () => { const t = trimDex(readDex(archive, d.name), descriptor => kept.has(descriptor)); dex.push({ name: d.name, before: d.size, after: t.bytes.length, kept: t.kept, removed: t.removed }); return t.bytes; });
  const { blob, size, dropped } = await rebuildApk(archive, replace);
  return { blob, before: archive.reader.length, after: size, dex, dropped, unsigned: true };
}
