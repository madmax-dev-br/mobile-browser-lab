// Binary format: AOSP androidfw/ResourceTypes.h. Independent parser; no AndroidX emulation.
// https://android.googlesource.com/platform/frameworks/base/+/refs/heads/main/libs/androidfw/include/androidfw/ResourceTypes.h
import { openFrameworkResourcesBin } from './framework-resources-bin.js?v=c69b9d5d6e0e';
const NO_INDEX = 0xffffffff;
const ANDROID_NS = 'http://schemas.android.com/apk/res/android';
const utf16 = new TextDecoder('utf-16le', { fatal: true });
const MAX_BYTES = 64 * 1024 * 1024;
const FIND_ID_CACHE = new WeakMap();
export class AndroidResourceError extends Error { constructor(message) { super(message); this.name = 'AndroidResourceError'; } }
const fail = (message) => { throw new AndroidResourceError(message); };
class Reader {
  constructor(input) {
    this.bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    if (this.bytes.length > MAX_BYTES) fail('Resource data exceeds 64 MiB parser limit');
    this.view = new DataView(this.bytes.buffer, this.bytes.byteOffset, this.bytes.byteLength);
    this.length = this.bytes.length;
  }
  check(at, length, end = this.length) { if (!Number.isSafeInteger(at) || !Number.isSafeInteger(length) || at < 0 || length < 0 || at + length > end || end > this.length) fail(`Resource data out of bounds at 0x${at.toString(16)}`); }
  u8(at) { this.check(at, 1); return this.view.getUint8(at); }
  u16(at) { this.check(at, 2); return this.view.getUint16(at, true); }
  u32(at) { this.check(at, 4); return this.view.getUint32(at, true); }
  slice(at, count) { this.check(at, count); return this.bytes.subarray(at, at + count); }
  chunk(at, end = this.length) {
    this.check(at, 8, end); const type = this.u16(at), header = this.u16(at + 2), size = this.u32(at + 4);
    if (header < 8 || size < header) fail(`Invalid resource chunk at 0x${at.toString(16)}`);
    this.check(at, size, end); return { at, type, header, size, end: at + size };
  }
}
// Android string pools may encode UTF-16 surrogate pairs as CESU-8.
// Standard UTF-8 (what the build tools write for every string but CESU-8 surrogates and the overlong NUL) is decoded by the platform's strict decoder, which gives the same units:
// it accepts a subset of what the exact decoder below accepts (it refuses CESU-8, the overlong NUL and anything invalid, which then take the exact path, with its errors). The
// exact path alone cost ~50 ms of a large APK's load in a fresh Worker (resources.arsc and 800 compiled XML string pools, one array per string).
const utf8Strict = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
export function decodeAndroidUTF8(bytes) {
  if (!(typeof SharedArrayBuffer === 'function' && bytes.buffer instanceof SharedArrayBuffer)) { try { return utf8Strict.decode(bytes); } catch { /* not standard UTF-8: the exact path */ } }
  return decodeAndroidUTF8Exact(bytes);
}
export function decodeAndroidUTF8Exact(bytes) {
  const units = [];
  for (let i = 0; i < bytes.length;) {
    const first = bytes[i++]; let cp, count, minimum;
    if (first < 0x80) { units.push(first); continue; }
    if (first >= 0xc0 && first <= 0xdf) { cp = first & 31; count = 1; minimum = 0x80; }
    else if (first >= 0xe0 && first <= 0xef) { cp = first & 15; count = 2; minimum = 0x800; }
    else if (first >= 0xf0 && first <= 0xf4) { cp = first & 7; count = 3; minimum = 0x10000; }
    else fail('Invalid Android UTF-8 leading byte');
    if (i + count > bytes.length) fail('Truncated Android UTF-8 string');
    for (let j = 0; j < count; j++) { const next = bytes[i++]; if ((next & 0xc0) !== 0x80) fail('Invalid Android UTF-8 continuation'); cp = (cp << 6) | (next & 63); }
    if ((cp < minimum && !(first === 0xc0 && cp === 0)) || cp > 0x10ffff) fail('Invalid Android UTF-8 codepoint');
    if (cp > 0xffff) { cp -= 0x10000; units.push(0xd800 + (cp >> 10), 0xdc00 + (cp & 1023)); }
    else units.push(cp);
  }
  let value = ''; for (let i = 0; i < units.length; i += 8192) value += String.fromCharCode(...units.slice(i, i + 8192));
  return value;
}
const COMPLEX_RADIX = [1 / 256, 1 / 32768, 1 / 8388608, 1 / 2147483648];
const DIM_UNITS = ['px', 'dp', 'sp', 'pt', 'in', 'mm'];
const FRAC_UNITS = ['%', '%p'];
const DEFAULT_EMPTY_CONFIG = Object.freeze({ isDefault: true, bytes: Object.freeze([]) });

const S_KI = Symbol('ki'), S_CTX = Symbol('ctx'), S_MAP_BASE = Symbol('mb'), S_MAP_COUNT = Symbol('mc'), S_RAW_BYTES = Symbol('rb'), S_VIEW = Symbol('vw'), S_ITEMS = Symbol('it'), S_N = Symbol('n'), S_FN = Symbol('fn'), S_V = Symbol('v');

class LazyBagEntry {
  constructor(id, keyIdx, config, parent, mapBase, mapCount, rawBytes, view, ctx) {
    this.id = id; this.config = config; this.parent = parent;
    this[S_KI] = keyIdx; this[S_CTX] = ctx;
    this[S_MAP_BASE] = mapBase; this[S_MAP_COUNT] = mapCount; this[S_RAW_BYTES] = rawBytes; this[S_VIEW] = view;
    this[S_ITEMS] = null; this[S_N] = undefined; this[S_FN] = undefined;
  }
  get kind() { return 'bag'; }
  get value() { return null; }
  get sourceCookie() { return this[S_CTX].sourceCookie; }
  get packageName() { return this[S_CTX].packageName; }
  get resourceType() { return this[S_CTX].resourceType; }
  get reason() { return this[S_CTX].reasonBag; }
  get name() { return this[S_N] !== undefined ? this[S_N] : (this[S_N] = this[S_CTX].pkgKeys.get(this[S_KI])); }
  set name(v) { this[S_N] = v; }
  get fullName() { return this[S_FN] !== undefined ? this[S_FN] : (this[S_FN] = this[S_CTX].prefix + this.name); }
  set fullName(v) { this[S_FN] = v; }
  get _keyIdx() { return this[S_KI]; }
  get items() { return this._loadItems(); }
  set items(v) { this._setItems(v); }
  _loadItems() {
    let items = this[S_ITEMS];
    if (items !== null) return items;
    const mapCount = this[S_MAP_COUNT];
    if (mapCount === 0) return (this[S_ITEMS] = []);
    const mapBase = this[S_MAP_BASE], rawBytes = this[S_RAW_BYTES], view = this[S_VIEW], ctx = this[S_CTX];
    const globalStrings = ctx.globalStrings, dynamicRefs = ctx.dynamicRefs, sourceCookie = ctx.sourceCookie;
    items = new Array(mapCount);
    for (let j = 0; j < mapCount; j++) {
      const mapAt = mapBase + j * 12, valAt = mapAt + 4;
      const item = scalar(rawBytes[valAt + 3], view.getUint32(valAt + 4, true), globalStrings, dynamicRefs);
      item.sourceCookie = sourceCookie; item.name = view.getUint32(mapAt, true);
      items[j] = item;
    }
    this[S_RAW_BYTES] = this[S_VIEW] = null;
    return (this[S_ITEMS] = items);
  }
  _setItems(v) { this[S_ITEMS] = v; this[S_RAW_BYTES] = this[S_VIEW] = null; }
  toPlain() {
    const ctx = this[S_CTX];
    return { sourceCookie: ctx.sourceCookie, id: this.id, packageName: ctx.packageName, resourceType: ctx.resourceType, name: this.name, fullName: this.fullName, config: this.config, kind: 'bag', value: null, parent: this.parent, items: this._loadItems(), reason: ctx.reasonBag };
  }
  toJSON() { return this.toPlain(); }
}

class LazyStringEntry {
  constructor(id, keyIdx, config, rawData, ctx) {
    this.id = id; this.config = config; this.rawData = rawData;
    this[S_KI] = keyIdx; this[S_CTX] = ctx;
    this[S_V] = undefined; this[S_N] = undefined; this[S_FN] = undefined;
  }
  get dataType() { return 3; }
  get kind() { return 'string'; }
  get sourceCookie() { return this[S_CTX].sourceCookie; }
  get packageName() { return this[S_CTX].packageName; }
  get resourceType() { return this[S_CTX].resourceType; }
  get value() { return this[S_V] !== undefined ? this[S_V] : (this[S_V] = this[S_CTX].globalStrings.get(this.rawData)); }
  set value(v) { this[S_V] = v; }
  get name() { return this[S_N] !== undefined ? this[S_N] : (this[S_N] = this[S_CTX].pkgKeys.get(this[S_KI])); }
  set name(v) { this[S_N] = v; }
  get fullName() { return this[S_FN] !== undefined ? this[S_FN] : (this[S_FN] = this[S_CTX].prefix + this.name); }
  set fullName(v) { this[S_FN] = v; }
  get _keyIdx() { return this[S_KI]; }
  toPlain() {
    const ctx = this[S_CTX];
    return { dataType: 3, rawData: this.rawData, kind: 'string', value: this.value, sourceCookie: ctx.sourceCookie, id: this.id, packageName: ctx.packageName, resourceType: ctx.resourceType, name: this.name, fullName: this.fullName, config: this.config };
  }
  toJSON() { return this.toPlain(); }
}

class LazyScalarEntry {
  constructor(dataType, rawData, kind, value, id, keyIdx, config, ctx, extraKey, extraVal, extraKey2, extraVal2) {
    this.dataType = dataType; this.rawData = rawData; this.kind = kind; this.value = value;
    this.id = id; this.config = config; this[S_KI] = keyIdx; this[S_CTX] = ctx;
    this[S_N] = undefined; this[S_FN] = undefined;
    if (extraKey !== undefined) this[extraKey] = extraVal;
    if (extraKey2 !== undefined) this[extraKey2] = extraVal2;
  }
  get sourceCookie() { return this[S_CTX].sourceCookie; }
  get packageName() { return this[S_CTX].packageName; }
  get resourceType() { return this[S_CTX].resourceType; }
  get name() { return this[S_N] !== undefined ? this[S_N] : (this[S_N] = this[S_CTX].pkgKeys.get(this[S_KI])); }
  set name(v) { this[S_N] = v; }
  get fullName() { return this[S_FN] !== undefined ? this[S_FN] : (this[S_FN] = this[S_CTX].prefix + this.name); }
  set fullName(v) { this[S_FN] = v; }
  get _keyIdx() { return this[S_KI]; }
  toPlain() {
    const ctx = this[S_CTX];
    const out = { dataType: this.dataType, rawData: this.rawData, kind: this.kind, value: this.value, sourceCookie: ctx.sourceCookie, id: this.id, packageName: ctx.packageName, resourceType: ctx.resourceType, name: this.name, fullName: this.fullName, config: this.config };
    if (this.reference !== undefined) out.reference = this.reference;
    if (this.unit !== undefined) out.unit = this.unit;
    if (this.empty !== undefined) out.empty = this.empty;
    if (this.reason !== undefined) out.reason = this.reason;
    return out;
  }
  toJSON() { return this.toPlain(); }
}

class LazyStringPool {
  constructor(reader, chunk) {
    const { at, header, size, end } = chunk;
    if (chunk.type !== 1 || header < 28) fail('Expected resource string pool');
    const count = reader.u32(at + 8), styles = reader.u32(at + 12), flags = reader.u32(at + 16), start = reader.u32(at + 20), styleStart = reader.u32(at + 24);
    if (count > 250000 || styles > count || header + (count + styles) * 4 > size || start < header + (count + styles) * 4 || start > size) fail('Malformed/excessive resource string pool');
    const stringEnd = styleStart ? at + styleStart : end;
    if (stringEnd < at + start || stringEnd > end) fail('Invalid string pool style offset');
    const rawBytes = reader.bytes, view = reader.view, isUtf8 = (flags & 0x100) !== 0, baseOff = at + start, indexBase = at + header;
    let total = 0;
    if (isUtf8) {
      for (let i = 0; i < count; i++) {
        let cursor = baseOff + view.getUint32(indexBase + i * 4, true);
        if (cursor >= stringEnd) fail(`Resource data out of bounds at 0x${cursor.toString(16)}`);
        let units = rawBytes[cursor++];
        if (units & 0x80) {
          if (cursor >= stringEnd) fail(`Resource data out of bounds at 0x${cursor.toString(16)}`);
          units = ((units & 0x7f) << 8) | rawBytes[cursor++];
        }
        if (cursor >= stringEnd) fail(`Resource data out of bounds at 0x${cursor.toString(16)}`);
        let byteLen = rawBytes[cursor++];
        if (byteLen & 0x80) {
          if (cursor >= stringEnd) fail(`Resource data out of bounds at 0x${cursor.toString(16)}`);
          byteLen = ((byteLen & 0x7f) << 8) | rawBytes[cursor++];
        }
        if (cursor + byteLen + 1 > stringEnd) fail(`Resource data out of bounds at 0x${cursor.toString(16)}`);
        if (rawBytes[cursor + byteLen] !== 0) fail('Unterminated UTF-8 resource string');
        total += units; if (total > 16 * 1024 * 1024) fail('Decoded resource strings exceed limit');
      }
    } else {
      for (let i = 0; i < count; i++) {
        let cursor = baseOff + view.getUint32(indexBase + i * 4, true);
        if (cursor + 2 > stringEnd) fail(`Resource data out of bounds at 0x${cursor.toString(16)}`);
        let units = view.getUint16(cursor, true); cursor += 2;
        if (units & 0x8000) {
          if (cursor + 2 > stringEnd) fail(`Resource data out of bounds at 0x${cursor.toString(16)}`);
          units = (units & 0x7fff) * 65536 + view.getUint16(cursor, true); cursor += 2;
        }
        const byteLen = units * 2;
        if (cursor + byteLen + 2 > stringEnd) fail(`Resource data out of bounds at 0x${cursor.toString(16)}`);
        if (view.getUint16(cursor + byteLen, true) !== 0) fail('Unterminated UTF-16 resource string');
        total += units; if (total > 16 * 1024 * 1024) fail('Decoded resource strings exceed limit');
      }
    }
    this.length = count; this.rawBytes = rawBytes; this.view = view; this.isUtf8 = isUtf8;
    this.baseOff = baseOff; this.indexBase = indexBase; this.stringEnd = stringEnd;
    this.isSAB = typeof SharedArrayBuffer === 'function' && rawBytes.buffer instanceof SharedArrayBuffer;
    this.cache = new Array(count);
  }
  get(i) {
    if (i < 0 || i >= this.length) fail(`Invalid resource string index ${i}`);
    let value = this.cache[i];
    if (value !== undefined) return value;
    const rawBytes = this.rawBytes, view = this.view;
    let cursor = this.baseOff + view.getUint32(this.indexBase + i * 4, true);
    if (this.isUtf8) {
      let units = rawBytes[cursor++];
      if (units & 0x80) units = ((units & 0x7f) << 8) | rawBytes[cursor++];
      let byteLen = rawBytes[cursor++];
      if (byteLen & 0x80) byteLen = ((byteLen & 0x7f) << 8) | rawBytes[cursor++];
      if (byteLen === 0) value = '';
      else if (byteLen === units && byteLen <= 256) value = decodeAsciiSpanChecked(rawBytes, cursor, byteLen) ?? decodeAndroidUTF8(rawBytes.subarray(cursor, cursor + byteLen));
      else if (!this.isSAB) {
        try { value = utf8Strict.decode(rawBytes.subarray(cursor, cursor + byteLen)); }
        catch { value = decodeAndroidUTF8Exact(rawBytes.subarray(cursor, cursor + byteLen)); }
      } else value = decodeAndroidUTF8Exact(rawBytes.subarray(cursor, cursor + byteLen));
      if (value.length !== units) fail('Resource UTF-8 length mismatch');
    } else {
      let units = view.getUint16(cursor, true); cursor += 2;
      if (units & 0x8000) { units = (units & 0x7fff) * 65536 + view.getUint16(cursor, true); cursor += 2; }
      if (units === 0) value = '';
      else if (units <= 48) {
        let s = '';
        for (let k = 0; k < units; k++) s += String.fromCharCode(view.getUint16(cursor + k * 2, true));
        value = s;
      } else value = utf16.decode(rawBytes.subarray(cursor, cursor + units * 2));
    }
    return (this.cache[i] = value);
  }
  materialize() {
    const n = this.length, out = new Array(n);
    for (let i = 0; i < n; i++) out[i] = this.get(i);
    return out;
  }
}

function decodeAsciiSpanChecked(bytes, start, len) {
  if (len === 1) { const b0 = bytes[start]; return b0 < 0x80 ? String.fromCharCode(b0) : null; }
  if (len === 2) { const b0 = bytes[start], b1 = bytes[start + 1]; return (b0 | b1) < 0x80 ? String.fromCharCode(b0, b1) : null; }
  if (len === 3) { const b0 = bytes[start], b1 = bytes[start + 1], b2 = bytes[start + 2]; return (b0 | b1 | b2) < 0x80 ? String.fromCharCode(b0, b1, b2) : null; }
  if (len === 4) { const b0 = bytes[start], b1 = bytes[start + 1], b2 = bytes[start + 2], b3 = bytes[start + 3]; return (b0 | b1 | b2 | b3) < 0x80 ? String.fromCharCode(b0, b1, b2, b3) : null; }
  let out = '', i = start;
  const end = start + len, end8 = end - 7;
  for (; i < end8; i += 8) {
    const b0 = bytes[i], b1 = bytes[i + 1], b2 = bytes[i + 2], b3 = bytes[i + 3];
    const b4 = bytes[i + 4], b5 = bytes[i + 5], b6 = bytes[i + 6], b7 = bytes[i + 7];
    if ((b0 | b1 | b2 | b3 | b4 | b5 | b6 | b7) >= 0x80) return null;
    out += String.fromCharCode(b0, b1, b2, b3, b4, b5, b6, b7);
  }
  if (i < end - 3) {
    const b0 = bytes[i], b1 = bytes[i + 1], b2 = bytes[i + 2], b3 = bytes[i + 3];
    if ((b0 | b1 | b2 | b3) >= 0x80) return null;
    out += String.fromCharCode(b0, b1, b2, b3);
    i += 4;
  }
  for (; i < end; i++) {
    const b = bytes[i];
    if (b >= 0x80) return null;
    out += String.fromCharCode(b);
  }
  return out;
}

function pool(reader, chunk) {
  const { at, header, size, end } = chunk;
  if (chunk.type !== 1 || header < 28) fail('Expected resource string pool');
  const count = reader.u32(at + 8), styles = reader.u32(at + 12), flags = reader.u32(at + 16), start = reader.u32(at + 20), styleStart = reader.u32(at + 24);
  if (count > 250000 || styles > count || header + (count + styles) * 4 > size || start < header + (count + styles) * 4 || start > size) fail('Malformed/excessive resource string pool');
  const stringEnd = styleStart ? at + styleStart : end;
  if (stringEnd < at + start || stringEnd > end) fail('Invalid string pool style offset');
  const strings = new Array(count); let total = 0;
  const rawBytes = reader.bytes, view = reader.view, isUtf8 = (flags & 0x100) !== 0, baseOff = at + start, indexBase = at + header;
  const isSAB = typeof SharedArrayBuffer === 'function' && rawBytes.buffer instanceof SharedArrayBuffer;
  for (let i = 0; i < count; i++) {
    let cursor = baseOff + view.getUint32(indexBase + i * 4, true);
    let value;
    if (isUtf8) {
      if (cursor >= stringEnd) fail(`Resource data out of bounds at 0x${cursor.toString(16)}`);
      let units = rawBytes[cursor++];
      if (units & 0x80) {
        if (cursor >= stringEnd) fail(`Resource data out of bounds at 0x${cursor.toString(16)}`);
        units = ((units & 0x7f) << 8) | rawBytes[cursor++];
      }
      if (cursor >= stringEnd) fail(`Resource data out of bounds at 0x${cursor.toString(16)}`);
      let byteLen = rawBytes[cursor++];
      if (byteLen & 0x80) {
        if (cursor >= stringEnd) fail(`Resource data out of bounds at 0x${cursor.toString(16)}`);
        byteLen = ((byteLen & 0x7f) << 8) | rawBytes[cursor++];
      }
      if (cursor + byteLen + 1 > stringEnd) fail(`Resource data out of bounds at 0x${cursor.toString(16)}`);
      if (rawBytes[cursor + byteLen] !== 0) fail('Unterminated UTF-8 resource string');
      if (byteLen === 0) {
        value = '';
      } else if (byteLen === units && byteLen <= 256) {
        value = decodeAsciiSpanChecked(rawBytes, cursor, byteLen) ?? decodeAndroidUTF8(rawBytes.subarray(cursor, cursor + byteLen));
      } else if (!isSAB) {
        try { value = utf8Strict.decode(rawBytes.subarray(cursor, cursor + byteLen)); }
        catch { value = decodeAndroidUTF8Exact(rawBytes.subarray(cursor, cursor + byteLen)); }
      } else {
        value = decodeAndroidUTF8Exact(rawBytes.subarray(cursor, cursor + byteLen));
      }
      if (value.length !== units) fail('Resource UTF-8 length mismatch');
    } else {
      if (cursor + 2 > stringEnd) fail(`Resource data out of bounds at 0x${cursor.toString(16)}`);
      let units = view.getUint16(cursor, true); cursor += 2;
      if (units & 0x8000) {
        if (cursor + 2 > stringEnd) fail(`Resource data out of bounds at 0x${cursor.toString(16)}`);
        units = (units & 0x7fff) * 65536 + view.getUint16(cursor, true); cursor += 2;
      }
      const byteLen = units * 2;
      if (cursor + byteLen + 2 > stringEnd) fail(`Resource data out of bounds at 0x${cursor.toString(16)}`);
      if (view.getUint16(cursor + byteLen, true) !== 0) fail('Unterminated UTF-16 resource string');
      if (units === 0) value = '';
      else if (units <= 48) {
        let s = '';
        for (let k = 0; k < units; k++) s += String.fromCharCode(view.getUint16(cursor + k * 2, true));
        value = s;
      } else value = utf16.decode(rawBytes.subarray(cursor, cursor + byteLen));
    }
    total += value.length; if (total > 16 * 1024 * 1024) fail('Decoded resource strings exceed limit'); strings[i] = value;
  }
  return strings;
}
function stringAt(strings, index, optional = false) {
  if (optional && index === NO_INDEX) return null;
  if (!strings || index >= strings.length) fail(`Invalid resource string index ${index}`);
  return strings instanceof LazyStringPool ? strings.get(index) : strings[index];
}
/**
 * DynamicRefTable::lookupResourceValue / lookupResourceId (androidfw/ResourceTypes.cpp, android-13.0.0_r1) for a TYPE_DYNAMIC_REFERENCE / TYPE_DYNAMIC_ATTRIBUTE value: a build-time id of
 * the system package (0x01) or of the app package (0x7f) is already final, package 0x00 is "this package" and takes the id it was assigned, and any other build-time package id belongs to a
 * shared library and is translated through the table's library map. The lab loads no shared-library resource packages, so that last case has no mapping and stays unresolved, named.
 */
function dynamic(type, data, dynamicRefs) {
  const packageId = data >>> 24, resolvedType = type === 7 ? 1 : 2;
  if (data === 0 || packageId === 1 || packageId === 0x7f) return { type: resolvedType, data };
  if (packageId === 0) return { type: resolvedType, data: (((dynamicRefs?.assigned ?? 0x7f) << 24) | (data & 0xffffff)) >>> 0 };
  return { type, data, library: dynamicRefs?.libraries?.get(packageId) ?? null };
}
const FLOAT_VIEW = new DataView(new ArrayBuffer(4));
function scalar(type, data, strings, dynamicRefs = null) {
  if (type === 7 || type === 8) {
    const translated = dynamic(type, data, dynamicRefs);
    if (translated.type === type) return { dataType: type, rawData: data, kind: 'unresolved', value: null, reference: data, reason: `${type === 7 ? 'Dynamic reference' : 'Dynamic attribute reference'} 0x${data.toString(16)} names shared-library package 0x${(data >>> 24).toString(16).padStart(2, '0')}${translated.library ? ` (${translated.library})` : ''}: shared-library resource packages are not loaded, so the id has no run-time mapping (DynamicRefTable)` };
    type = translated.type; data = translated.data;
  }
  if (type === 0) return { dataType: type, rawData: data, kind: 'null', value: null, empty: data === 1 };
  if (type === 1 || type === 2) return { dataType: type, rawData: data, kind: type === 1 ? 'reference' : 'attribute', value: data, reference: data };
  if (type === 3) return { dataType: type, rawData: data, kind: 'string', value: stringAt(strings, data) };
  if (type === 4) { FLOAT_VIEW.setUint32(0, data, true); return { dataType: type, rawData: data, kind: 'float', value: FLOAT_VIEW.getFloat32(0, true) }; }
  if (type === 5 || type === 6) {
    const radix = COMPLEX_RADIX[(data >> 4) & 3];
    return { dataType: type, rawData: data, kind: type === 5 ? 'dimension' : 'fraction', value: (data & 0xffffff00) * radix, unit: (type === 5 ? DIM_UNITS : FRAC_UNITS)[data & 15] ?? `unknown-${data & 15}` };
  }
  if (type === 0x12) return { dataType: type, rawData: data, kind: 'boolean', value: data !== 0 };
  if (type >= 0x1c && type <= 0x1f) return { dataType: type, rawData: data, kind: 'color', value: `#${data.toString(16).padStart(8, '0')}` };
  if (type === 0x10 || type === 0x11) return { dataType: type, rawData: data, kind: 'integer', value: type === 0x10 ? data | 0 : data };
  return { dataType: type, rawData: data, kind: 'unresolved', value: null, reason: `Res_value data type 0x${type.toString(16)} is not a type of android-13.0.0_r1 ResourceTypes.h` };
}
const bagReasons = new Map();
const bagReason = resourceType => {
  let reason = bagReasons.get(resourceType);
  if (reason === undefined) { reason = `a ${resourceType} resource is a bag (a map of entries, as a style, an array, plurals and an attr are), not a single value`; bagReasons.set(resourceType, reason); }
  return reason;
};
function lazyScalarEntry(type, data, id, keyIdx, config, ctx) {
  if (type === 3) {
    if (!ctx.globalStrings || data >= ctx.globalStrings.length) fail(`Invalid resource string index ${data}`);
    return new LazyStringEntry(id, keyIdx, config, data, ctx);
  }
  if (type === 7 || type === 8) {
    const translated = dynamic(type, data, ctx.dynamicRefs);
    if (translated.type === type) return new LazyScalarEntry(type, data, 'unresolved', null, id, keyIdx, config, ctx, 'reference', data, 'reason', `${type === 7 ? 'Dynamic reference' : 'Dynamic attribute reference'} 0x${data.toString(16)} names shared-library package 0x${(data >>> 24).toString(16).padStart(2, '0')}${translated.library ? ` (${translated.library})` : ''}: shared-library resource packages are not loaded, so the id has no run-time mapping (DynamicRefTable)`);
    type = translated.type; data = translated.data;
  }
  if (type === 1 || type === 2) return new LazyScalarEntry(type, data, type === 1 ? 'reference' : 'attribute', data, id, keyIdx, config, ctx, 'reference', data);
  if (type === 0x10 || type === 0x11) return new LazyScalarEntry(type, data, 'integer', type === 0x10 ? data | 0 : data, id, keyIdx, config, ctx);
  if (type === 0x12) return new LazyScalarEntry(0x12, data, 'boolean', data !== 0, id, keyIdx, config, ctx);
  if (type >= 0x1c && type <= 0x1f) return new LazyScalarEntry(type, data, 'color', `#${data.toString(16).padStart(8, '0')}`, id, keyIdx, config, ctx);
  if (type === 5 || type === 6) {
    const radix = COMPLEX_RADIX[(data >> 4) & 3];
    return new LazyScalarEntry(type, data, type === 5 ? 'dimension' : 'fraction', (data & 0xffffff00) * radix, id, keyIdx, config, ctx, 'unit', (type === 5 ? DIM_UNITS : FRAC_UNITS)[data & 15] ?? `unknown-${data & 15}`);
  }
  if (type === 4) { FLOAT_VIEW.setUint32(0, data, true); return new LazyScalarEntry(4, data, 'float', FLOAT_VIEW.getFloat32(0, true), id, keyIdx, config, ctx); }
  if (type === 0) return new LazyScalarEntry(0, data, 'null', null, id, keyIdx, config, ctx, 'empty', data === 1);
  return new LazyScalarEntry(type, data, 'unresolved', null, id, keyIdx, config, ctx, 'reason', `Res_value data type 0x${type.toString(16)} is not a type of android-13.0.0_r1 ResourceTypes.h`);
}
function readValue(reader, at, end, strings, dynamicRefs = null) {
  reader.check(at, 8, end); const size = reader.u16(at);
  if (size < 8) fail('Invalid typed resource value size'); reader.check(at, size, end);
  return scalar(reader.u8(at + 3), reader.u32(at + 4), strings, dynamicRefs);
}

/** Scalars/strings/references and real binary XML; no theme, drawable, or AndroidX execution. */
export class AndroidResources {
  constructor(arscBytes = null, callbacks = {}) {
    this.options = callbacks; this.sourceCookie = callbacks.sourceCookie ?? 1; this.entries = new Map();
    this._names = new Map(); this._byType = null; this._byTypeIndex = null;
    this.packages = []; this.warnings = []; this._stringPool = null; this._strings = []; this.libraries = new Map();
    if (arscBytes != null) this.parseTable(arscBytes);
  }
  get strings() {
    if (this._stringPool !== null) { this._strings = this._stringPool.materialize(); this._stringPool = null; }
    return this._strings;
  }
  set strings(v) { this._strings = v; this._stringPool = null; }
  get names() {
    if (this._names === null) {
      const map = new Map();
      for (const [id, list] of this.entries) {
        const fn0 = list[0].fullName;
        map.set(fn0, id);
        for (let i = 1; i < list.length; i++) {
          const fni = list[i].fullName;
          if (fni !== fn0) map.set(fni, id);
        }
      }
      this._names = map;
    }
    return this._names;
  }
  set names(v) { this._names = v; this._byType = null; this._byTypeIndex = null; }
  /**
   * Adds the entries of a split APK's table (another resources.arsc of the same package: a configuration split's densities, languages or ABIs, or a feature split's own
   * resources), as AssetManager does when it adds every split of an installed package: each variant joins the resource's list, and resolution chooses among all of them.
   */
  merge(other) {
    for (const [id, variants] of other.entries) {
      if (!this.entries.has(id)) { if (this.entries.size >= 250000) fail('Resource entry count exceeds limit'); this.entries.set(id, []); }
      this.entries.get(id).push(...variants);
    }
    if (this._names !== null) {
      for (const [name, id] of other.names) if (!this._names.has(name)) this._names.set(name, id);
    } else {
      this._byType = null; this._byTypeIndex = null;
    }
    for (const pkg of other.packages) if (!this.packages.some(known => known.id === pkg.id)) this.packages.push(pkg);
    this.warnings.push(...other.warnings.filter(w => !this.warnings.includes(w)));
    FIND_ID_CACHE.delete(this);
    return this;
  }
  static fromJSON(data, callbacks = {}) {
    if (!data || data.schemaVersion !== 1 || !Array.isArray(data.entries) || data.entries.length > 100000 || !Array.isArray(data.packages)) fail('Invalid bounded resource JSON dataset');
    const ownData = callbacks.ownData === true;
    const table = new AndroidResources(null, callbacks); table.packages = data.packages.map(({ id, name }) => ({ id, name })); let count = 0;
    const configPool = new Map(), defaultConfigs = new Map(), sourceCookie = table.sourceCookie, entriesMap = table.entries, namesMap = table.names;
    const internConfig = cfg => {
      const b = cfg.bytes;
      if (cfg.isDefault) {
        const len = b ? b.length : 0;
        if (len === 0) return DEFAULT_EMPTY_CONFIG;
        let allZero = true;
        for (let i = 0; i < len; i++) if (b[i] !== 0) { allZero = false; break; }
        if (allZero) {
          let shared = defaultConfigs.get(len);
          if (shared === undefined) { shared = Object.freeze({ isDefault: true, bytes: Array.isArray(b) ? b : Array.from(b) }); defaultConfigs.set(len, shared); }
          return shared;
        }
      }
      const key = `${cfg.isDefault ? 1 : 0}:${Array.isArray(b) ? b.join(',') : ''}`;
      let shared = configPool.get(key);
      if (shared === undefined) { shared = Object.freeze({ isDefault: !!cfg.isDefault, bytes: Array.isArray(b) ? b : Array.from(b || []) }); configPool.set(key, shared); }
      return shared;
    };
    const rawEntries = data.entries;
    for (let p = 0; p < rawEntries.length; p++) {
      const pair = rawEntries[p];
      if (!Array.isArray(pair) || pair.length !== 2 || !Number.isInteger(pair[0]) || pair[0] <= 0 || pair[0] > 0xffffffff || !Array.isArray(pair[1]) || !pair[1].length) fail('Invalid resource JSON entry');
      const id = pair[0], list = pair[1];
      if (entriesMap.has(id)) fail('Duplicate resource JSON identifier');
      const variants = ownData ? list : new Array(list.length);
      for (let j = 0; j < list.length; j++) {
        const value = list[j];
        if (++count > 300000 || !value || value.id !== id || typeof value.kind !== 'string' || !value.config) fail('Invalid/excessive resource JSON variant');
        if (value.items && (!Array.isArray(value.items) || value.items.length > 65536)) fail('Invalid resource JSON bag');
        const entry = ownData ? value : { ...value };
        entry.config = internConfig(value.config);
        entry.sourceCookie = sourceCookie;
        if (entry.kind === 'bag') entry.reason = bagReason(entry.resourceType);
        const items = entry.items;
        if (items) {
          if (ownData) { for (let i = 0; i < items.length; i++) items[i].sourceCookie = sourceCookie; }
          else { const copied = new Array(items.length); for (let i = 0; i < items.length; i++) copied[i] = { ...items[i], sourceCookie }; entry.items = copied; }
        }
        if (!ownData) variants[j] = entry;
      }
      entriesMap.set(id, variants);
      namesMap.set(variants[0].fullName, id);
    }
    table.dataset = { source: data.source ?? null, profile: data.profile ?? data.selectedProfile ?? null, entryCount: table.entries.size };
    return table;
  }
  /** Opens a pre-compiled FWRS v1 binary framework resource dataset lazily per ID (identical entry objects to fromJSON). */
  static fromBinary(bytes, callbacks = {}) {
    const table = new AndroidResources(null, callbacks);
    const opened = openFrameworkResourcesBin(bytes, { sourceCookie: table.sourceCookie, bagReason });
    table.packages = opened.packages;
    table.entries = opened.entries;
    table.names = opened.names;
    table.dataset = opened.dataset;
    return table;
  }
  resolveBag(id, visited = new Set()) {
    id = Number(id) >>> 0; if (!id) return new Map();
    if (visited.has(id) || visited.size >= 64) fail(`Cyclic/excessive resource bag inheritance at 0x${id.toString(16)}`);
    const next = new Set(visited); next.add(id);
    let entry = this.resolve(id); while (entry.resolved) entry = entry.resolved;
    if (entry.kind !== 'bag' || !entry.items) fail(`Resource 0x${id.toString(16)} is not a style / array / plurals bag (${entry.kind === 'unresolved' ? entry.reason : `it is a ${entry.resourceType ?? entry.kind} ${entry.kind} value`})${visited.size ? `; it is in the parent chain of 0x${[...visited][0].toString(16)}` : ''}`);
    const values = entry.parent ? this.resolveBag(entry.parent, next) : new Map();
    for (const item of entry.items) values.set(item.name >>> 0, { ...item, sourceResourceId: entry.id, sourceCookie: item.sourceCookie ?? entry.sourceCookie ?? this.sourceCookie });
    return values;
  }
  resolveThemeValue(value, theme, { resolveReferences = true } = {}, visited = new Set()) {
    if (value?.resolved) { const original = value; while (value.resolved) value = value.resolved; return { ...this.resolveThemeValue(value, theme, { resolveReferences }, visited), resourceId: original.resourceId || original.reference || original.id, sourceResourceId: original.sourceResourceId }; }
    if (!value) return { kind: 'null', value: null, dataType: 0, rawData: 0 };
    if (visited.size >= 64) fail('Excessive theme resource chain');
    if (value.kind === 'attribute') {
      const id = value.reference >>> 0, token = `attr:${id}`;
      if (visited.has(token)) fail(`Cyclic theme attribute 0x${id.toString(16)}`);
      const next = new Set(visited); next.add(token);
      if (!theme.has(id)) return { ...value, kind: 'unresolved', value: null, reason: `Theme attribute 0x${id.toString(16)} has no declared value` };
      return this.resolveThemeValue(theme.get(id), theme, { resolveReferences }, next);
    }
    if (resolveReferences && value.kind === 'reference') {
      const id = value.reference >>> 0, token = `res:${id}`;
      if (!id) return { ...value, kind: 'null', value: null, dataType: 0, rawData: 0, resourceId: 0 };
      if (visited.has(token)) fail(`Cyclic theme resource 0x${id.toString(16)}`);
      const next = new Set(visited); next.add(token); let resolved = this.resolve(id);
      while (resolved.resolved) resolved = resolved.resolved;
      return { ...this.resolveThemeValue(resolved, theme, { resolveReferences }, next), resourceId: id, sourceResourceId: value.sourceResourceId };
    }
    return { ...value };
  }
  /**
   * Theme::GetAttribute + AssetManager2::ResolveReference as Resources.Theme.resolveAttribute reaches them (android-13.0.0_r1). `theme` maps attribute id -> value. A theme entry that is itself an
   * attribute reference (?attr/x) is followed at most 20 times (a cycle ends as "not found"); an attribute that is absent, or a @null entry, is "not found". With `resolveRefs`, a TYPE_REFERENCE value is
   * followed one resource per iteration for at most 20 iterations (kMaxIterations): a longer or cyclic chain ends as a TYPE_REFERENCE value to the next resource, still found; a reference to a resource
   * that does not exist is "not found". Returns null for "not found", else { value, ref } where ref is the last resource id followed (TypedValue.resourceId, 0 without resolveRefs or references).
   */
  getThemeAttribute(theme, attribute, resolveRefs) {
    let id = Number(attribute) >>> 0, value, count = 20;
    for (;;) {
      value = theme.get(id); if (!value) return null;
      if (value.kind === 'attribute') { if (count > 0) { count--; id = value.reference >>> 0; continue; } return null; }
      break;
    }
    if (value.kind === 'null' && !(value.rawData & 1) && !(value.dataType)) return null;   // @null (TYPE_NULL with DATA_NULL_EMPTY unset) is not a value; @empty is
    let ref = 0;
    if (resolveRefs) { const followed = this.followReferences(value); if (followed.missing) return null; value = followed.value; ref = followed.ref; }
    return { value, ref };
  }
  /** Why an id has no entry here, named by the package it belongs to (0x01 the framework, this table's own packages, anything else a package that is not loaded). */
  absentReason(id) {
    id = Number(id) >>> 0; const hex = `0x${id.toString(16)}`, packageId = id >>> 24;
    if (packageId === 1) return `android framework resource ${hex} is not in the lab's framework resource data (assets/framework-resources)`;
    if (this.packages.some(pkg => pkg.id === packageId)) return `resource ${hex} has no entry in this package's resources.arsc (a configuration split that is not installed may define it)`;
    return `resource ${hex} belongs to package 0x${packageId.toString(16).padStart(2, '0')}, which is not loaded (only the app package and the android framework package are; shared-library and feature-split resource packages are not)`;
  }
  /**
   * The `absence` of an unresolved lookup: what kind of absence absentReason describes: 'entry' (a package of this table has no entry for the id: AssetManager2 finds nothing, Resources throws NotFoundException),
   * 'framework' (an android framework id the lab's framework data lacks), 'package' (a shared library the table names, which the lab does not load) or 'unknown' (a package
   * id no table names, as View.NO_ID (-1) has: nothing on a device defines it either, NotFoundException). An unresolved lookup also carries 'variant' (entries,
   * none for the device configuration: NotFoundException on Android too) or 'selection' (no configuration selector was given). src/android-platform.js resourceNotFound reads it.
   */
  absentKind(id) { const packageId = (Number(id) >>> 0) >>> 24; return packageId === 1 ? 'framework' : this.packages.some(pkg => pkg.id === packageId) ? 'entry' : this.libraries.has(packageId) ? 'package' : 'unknown'; }
  /**
   * AssetManager2::ResolveReference (android-13.0.0_r1): while the value is a TYPE_REFERENCE to a resource, take that resource's value, one resource per iteration and at most
   * kMaxIterations (20) of them. A style / array / plurals / attr resource (a bag) is represented as a reference to itself. Returns the final value and `ref`, the id of the last
   * resource that was read (TypedValue.resourceId; 0 when the value was not a reference). A reference to a resource that cannot be read ends the walk: the value stays the last
   * reference that could be read, `ref` is the id that could not, and `missing` says why.
   */
  followReferences(value) {
    let ref = 0;
    for (let iteration = 0; value.kind === 'reference' && (value.reference >>> 0) !== 0; iteration++) {
      const id = value.reference >>> 0, raw = this.entries.has(id) ? this.selectVariant(id) : this.options.resolveExternal?.(id);
      if (!raw || raw.kind === 'unresolved') return { value, ref: id, missing: raw?.reason ?? (this.entries.has(id) ? `resource 0x${id.toString(16)} has no variant for the device configuration` : this.absentReason(id)) };
      ref = id;
      if (raw.kind === 'bag') return { value: { kind: 'reference', dataType: 1, rawData: id, reference: id, sourceCookie: raw.sourceCookie, sourceResourceId: raw.id }, ref };
      if (raw.reference !== undefined && raw.resolved !== undefined) value = { kind: 'reference', dataType: 1, rawData: raw.reference >>> 0, reference: raw.reference >>> 0, sourceCookie: raw.sourceCookie };   // an alias that came back already resolved: one more hop
      else value = typeof raw.toPlain === 'function' ? raw.toPlain() : { ...raw };
      if (iteration === 20 || (value.kind === 'reference' && (value.reference >>> 0) === id)) break;
    }
    return { value, ref };
  }
  /**
   * Theme::ResolveAttributeReference as ApplyStyle / ResolveAttrs / RetrieveAttributes fill a TypedArray (AttributeResolution.cpp, android-13.0.0_r1): a ?attr value is looked up in
   * `theme` (null: no theme, the attribute stays as it is) and resolved; a @reference is followed. What cannot be resolved is not an error there: the value stays the TYPE_ATTRIBUTE
   * or the last readable TYPE_REFERENCE, and the TypedArray getter that needs it is what fails. `missing` carries the reason for the diagnostics.
   */
  resolveAttributeReference(original, theme) {
    const NULL = { kind: 'null', value: null, dataType: 0, rawData: 0, resourceId: 0 };   // "Deal with the special @null value -- it turns back to TYPE_NULL" (a TYPE_REFERENCE whose data is 0, wherever the resolution ended on it)
    if (original.kind === 'attribute') {
      const id = original.reference >>> 0, found = theme ? this.getThemeAttribute(theme, id, true) : null;
      if (found) return found.value.kind === 'reference' && !(found.value.reference >>> 0) ? { value: { ...NULL } } : { value: { ...found.value, resourceId: found.ref } };
      return { value: { kind: 'attribute', dataType: 2, rawData: id, reference: id, sourceCookie: original.sourceCookie, resourceId: 0 }, missing: theme ? `theme attribute 0x${id.toString(16)} has no value that resolves in the current theme` : null };
    }
    if (original.kind === 'reference') {
      if (!(original.reference >>> 0)) return { value: { ...NULL } };
      const followed = this.followReferences({ kind: 'reference', dataType: 1, rawData: original.reference >>> 0, reference: original.reference >>> 0, sourceCookie: original.sourceCookie });
      if (!followed.missing && followed.value.kind === 'reference' && !(followed.value.reference >>> 0)) return { value: { ...NULL } };
      return { value: { ...followed.value, resourceId: followed.ref }, missing: followed.missing };
    }
    return { value: { ...original } };
  }
  warn(message) { if (!this.warnings.includes(message)) { this.warnings.push(message); this.options.onWarning?.(message); } }
  parseTable(bytes) {
    const r = new Reader(bytes), root = r.chunk(0);
    if (root.type !== 2 || root.header < 12 || root.end !== r.length) fail('Expected complete resources.arsc table');
    const count = r.u32(8); if (count > 255) fail('Resource package count exceeds limit');
    this._names = null; this._byType = new Map(); this._byTypeIndex = null;
    let havePool = false;
    for (let at = root.header; at < root.end;) {
      const c = r.chunk(at, root.end);
      if (c.type === 1) { if (havePool) fail('Duplicate global resource string pool'); this._stringPool = new LazyStringPool(r, c); this._strings = null; havePool = true; }
      else if (c.type === 0x200) { if (!havePool) fail('Package precedes global resource string pool'); this.parsePackage(r, c); }
      else this.warn(`Resource table chunk 0x${c.type.toString(16)} preserved only as unsupported metadata`);
      at = c.end;
    }
    if (this.packages.length !== count) fail('Resource package count mismatch');
    return this;
  }
  parsePackage(r, c) {
    if (c.header < 284) fail('Resource package header is truncated');
    const id = r.u32(c.at + 8), typeOffset = c.header >= 288 ? r.u32(c.at + 284) : 0;
    if (!id || id > 255 || typeOffset > 254) fail('Invalid resource package/type ID');
    let units = 0; while (units < 128 && r.u16(c.at + 12 + units * 2)) units++;
    const name = utf16.decode(r.slice(c.at + 12, units * 2));
    const typeAt = r.u32(c.at + 268), keyAt = r.u32(c.at + 276);
    if (!typeAt || !keyAt || typeAt < c.header || keyAt < c.header) fail('Inherited package string pools are not supported');
    const types = pool(r, r.chunk(c.at + typeAt, c.end)), keys = new LazyStringPool(r, r.chunk(c.at + keyAt, c.end));
    const pkg = { id, name, typeOffset, types, keys, dynamicRefs: { assigned: id, libraries: this.libraries } }; this.packages.push({ id, name });
    // ResTable_lib_header (RES_TABLE_LIBRARY_TYPE): build-time package id -> shared library package name. Read before the entries so a dynamic reference can name the library it needs.
    for (let at = c.at + c.header; at < c.end;) {
      const child = r.chunk(at, c.end);
      if (child.type === 0x203) { const count = r.u32(child.at + 8); if (count > 255 || child.header + count * 260 > child.size) fail('Malformed resource library table'); for (let i = 0; i < count; i++) { const entry = child.at + child.header + i * 260; let length = 0; while (length < 128 && r.u16(entry + 4 + length * 2)) length++; this.libraries.set(r.u32(entry) & 0xff, utf16.decode(r.slice(entry + 4, length * 2))); } }
      at = child.end;
    }
    for (let at = c.at + c.header; at < c.end;) {
      const child = r.chunk(at, c.end);
      if (child.type === 0x201) this.parseType(r, child, pkg);
      else if (![1, 0x202, 0x203].includes(child.type)) this.warn(`Package ${name} has unsupported chunk 0x${child.type.toString(16)}`);
      at = child.end;
    }
  }
  parseType(r, c, pkg) {
    if (c.header < 24) fail('Resource type header is truncated');
    const view = r.view, rawBytes = r.bytes, cAt = c.at, cEnd = c.end;
    const typeId = rawBytes[cAt + 8], flags = rawBytes[cAt + 9], count = view.getUint32(cAt + 12, true), start = view.getUint32(cAt + 16, true), configSize = view.getUint32(cAt + 20, true);
    if (!typeId || typeId + pkg.typeOffset > 255 || flags & ~3 || count > 65536 || configSize < 4 || 20 + configSize > c.header || start < c.header || start > c.size) fail('Malformed resource type/configuration');
    const cfgLen = configSize - 4, cfgStart = cAt + 24;
    let isDefault = true;
    for (let k = 0; k < cfgLen; k++) if (rawBytes[cfgStart + k] !== 0) { isDefault = false; break; }
    let config;
    if (isDefault) {
      if (cfgLen === 0) config = DEFAULT_EMPTY_CONFIG;
      else {
        const pool = this._defaultConfigs ??= new Map();
        config = pool.get(cfgLen);
        if (config === undefined) { config = Object.freeze({ isDefault: true, bytes: Object.freeze(new Array(cfgLen).fill(0)) }); pool.set(cfgLen, config); }
      }
    } else {
      let cfgKey = '';
      for (let k = 0; k < cfgLen; k++) cfgKey += String.fromCharCode(rawBytes[cfgStart + k]);
      const cfgPool = this._nonDefaultConfigs ??= new Map();
      config = cfgPool.get(cfgKey);
      if (config === undefined) {
        const cfgArr = new Array(cfgLen);
        for (let k = 0; k < cfgLen; k++) cfgArr[k] = rawBytes[cfgStart + k];
        config = Object.freeze({ isDefault: false, bytes: Object.freeze(cfgArr) });
        cfgPool.set(cfgKey, config);
      }
    }
    const sparse = (flags & 1) !== 0, offset16 = (flags & 2) !== 0;
    const offsetWidth = sparse ? 4 : offset16 ? 2 : 4;
    if (c.header + count * offsetWidth > start) fail('Resource entry offsets overlap entry data');
    if (count === 0) return;
    const resourceType = stringAt(pkg.types, typeId - 1);
    const seen = sparse ? new Set() : null;
    const slotsBase = cAt + c.header, dataBase = cAt + start;
    const idBase = ((pkg.id << 24) | ((typeId + pkg.typeOffset) << 16)) >>> 0;
    const sourceCookie = this.sourceCookie, pkgName = pkg.name, prefix = `${pkgName}:${resourceType}/`;
    const pkgKeys = pkg.keys, pkgKeysLen = pkgKeys.length, globalStrings = this._stringPool ?? this._strings, dynamicRefs = pkg.dynamicRefs;
    const entriesMap = this.entries, byType = this._byType;
    let typeBucket = byType !== null ? byType.get(prefix) : null;
    if (byType !== null && typeBucket === undefined) { typeBucket = []; byType.set(prefix, typeBucket); }
    const missingSentinel = offset16 ? 0xffff : NO_INDEX;
    const scaleShift = (flags & 3) ? 2 : 0;
    const typeCtx = { sourceCookie, packageName: pkgName, resourceType, prefix, pkgKeys, globalStrings, dynamicRefs, reasonBag: bagReason(resourceType) };
    for (let i = 0; i < count; i++) {
      const slot = slotsBase + i * offsetWidth;
      const index = sparse ? view.getUint16(slot, true) : i;
      const rawOffset = sparse ? view.getUint16(slot + 2, true) : offset16 ? view.getUint16(slot, true) : view.getUint32(slot, true);
      if (!sparse && rawOffset === missingSentinel) continue;
      if (sparse) { if (seen.has(index)) fail('Duplicate sparse resource entry'); seen.add(index); }
      const at = dataBase + (scaleShift ? rawOffset * 4 : rawOffset);
      if (at < dataBase || at + 8 > cEnd) fail(`Resource data out of bounds at 0x${at.toString(16)}`);
      const entryFlags = view.getUint16(at + 2, true), compact = (entryFlags & 8) !== 0, entrySize = compact ? 8 : view.getUint16(at, true);
      if (entrySize < 8 || (compact && (entryFlags & 1)) || at + entrySize > cEnd) fail('Invalid resource entry header');
      const key = compact ? view.getUint16(at, true) : view.getUint32(at + 4, true);
      if (key >= pkgKeysLen) fail(`Invalid resource string index ${key}`);
      const resourceId = (idBase | index) >>> 0;
      let entry;
      if (entryFlags & 1) {
        if (entrySize < 16) fail('Complex resource entry header is truncated');
        const parent = view.getUint32(at + 8, true), mapCount = view.getUint32(at + 12, true);
        if (mapCount > 65536) fail('Complex resource map exceeds limit');
        const mapBase = at + entrySize;
        if (mapBase + mapCount * 12 > cEnd) fail(`Resource data out of bounds at 0x${mapBase.toString(16)}`);
        for (let j = 0; j < mapCount; j++) {
          const valAt = mapBase + j * 12 + 4, vSize = view.getUint16(valAt, true);
          if (vSize < 8 || valAt + vSize > cEnd) fail('Invalid typed resource value size');
        }
        entry = new LazyBagEntry(resourceId, key, config, parent, mapBase, mapCount, rawBytes, view, typeCtx);
      } else {
        let vType, vData;
        if (compact) { vType = entryFlags >> 8; vData = view.getUint32(at + 4, true); }
        else {
          const valAt = at + entrySize;
          if (valAt + 8 > cEnd) fail(`Resource data out of bounds at 0x${valAt.toString(16)}`);
          const vSize = view.getUint16(valAt, true);
          if (vSize < 8 || valAt + vSize > cEnd) fail('Invalid typed resource value size');
          vType = rawBytes[valAt + 3]; vData = view.getUint32(valAt + 4, true);
        }
        entry = lazyScalarEntry(vType, vData, resourceId, key, config, typeCtx);
      }
      let list = entriesMap.get(resourceId);
      if (list === undefined) {
        if (entriesMap.size >= 250000) fail('Resource entry count exceeds limit');
        list = [entry]; entriesMap.set(resourceId, list);
        if (typeBucket !== null) typeBucket.push(resourceId);
      } else {
        list.push(entry);
        if (typeBucket !== null && list[0]._keyIdx !== key) typeBucket.push(resourceId);
      }
    }
  }
  _lookupTypeBucket(prefix, entryName) {
    let idx = this._byTypeIndex?.get(prefix);
    if (idx === undefined) {
      const bucket = this._byType?.get(prefix);
      if (bucket === undefined) return undefined;
      idx = new Map();
      const entriesMap = this.entries;
      for (let i = 0; i < bucket.length; i++) {
        const id = bucket[i], list = entriesMap.get(id);
        if (!list) continue;
        const n0 = list[0].name;
        idx.set(n0, id);
        for (let j = 1; j < list.length; j++) if (list[j]._keyIdx !== list[0]._keyIdx) idx.set(list[j].name, id);
      }
      (this._byTypeIndex ??= new Map()).set(prefix, idx);
    }
    return idx.get(entryName);
  }
  findId(name) {
    if (this._names !== null) {
      const direct = this._names.get(name);
      if (direct !== undefined) return direct;
    }
    let cache = FIND_ID_CACHE.get(this);
    if (cache) { const hit = cache.get(name); if (hit !== undefined) return hit; }
    let res = null;
    if (typeof name === 'string') {
      if (this._names === null && this._byType !== null) {
        const slash = name.indexOf('/');
        if (slash > 0) {
          const colon = name.indexOf(':');
          const entryName = name.slice(slash + 1);
          if (colon >= 0 && colon < slash) {
            const hit = this._lookupTypeBucket(name.slice(0, slash + 1), entryName);
            if (hit !== undefined) res = hit;
          } else if (colon < 0) {
            const suffix = `${name.slice(0, slash)}/`;
            for (let i = 0; i < this.packages.length; i++) {
              const hit = this._lookupTypeBucket(`${this.packages[i].name}:${suffix}`, entryName);
              if (hit !== undefined) { res = hit; break; }
            }
          }
        } else {
          const hit = this.names.get(name);
          if (hit !== undefined) res = hit;
        }
      } else {
        const namesMap = this.names;
        const direct = namesMap.get(name);
        if (direct !== undefined) res = direct;
        else if (!name.includes(':')) {
          for (let i = 0; i < this.packages.length; i++) {
            const qualified = namesMap.get(`${this.packages[i].name}:${name}`);
            if (qualified !== undefined) { res = qualified; break; }
          }
        }
      }
    }
    if (!cache) FIND_ID_CACHE.set(this, cache = new Map());
    if (cache.size < 4096) cache.set(name, res);
    return res;
  }
  selectVariant(id) {
    const variants = this.entries.get(Number(id) >>> 0); if (!variants) return null;
    const selected = typeof this.options.chooseConfiguration === 'function' ? this.options.chooseConfiguration(variants) : variants.find(entry => entry.config.isDefault);
    if (selected != null && !variants.includes(selected)) fail('Resource configuration selector returned a foreign variant');
    return selected ?? null;
  }
  resolve(id, visited = new Set()) {
    id = Number(id) >>> 0;
    if (!id) return { id, kind: 'null', value: null };
    if (visited.has(id) || visited.size >= 64) return { id, kind: 'unresolved', value: null, reason: 'Cyclic/excessive resource reference chain' };
    const variants = this.entries.get(id);
    if (!variants) return this.options.resolveExternal?.(id) ?? { id, kind: 'unresolved', value: null, reason: this.absentReason(id), absence: this.absentKind(id), absent: this.absentKind(id) === 'entry' }   // absent: an id of a loaded package that none of its installed tables defines;
    const selected = this.selectVariant(id), chooser = typeof this.options.chooseConfiguration === 'function';
    if (!selected || !variants.includes(selected)) return { id, kind: 'unresolved', value: null, reason: chooser ? 'No compatible resource variant for the explicit device configuration' : 'No unqualified resource variant; explicit configuration selection required', absence: chooser ? 'variant' : 'selection', absent: false, variants: variants.map((entry) => entry.config) };
    const plain = typeof selected.toPlain === 'function' ? selected.toPlain() : selected;
    if (plain.kind === 'bag') return plain;
    if (plain.kind !== 'reference') return plain === selected ? { ...selected } : plain;
    const chain = new Set(visited); chain.add(id);
    const resolved = this.resolve(plain.reference, chain);
    return { ...plain, kind: resolved.kind, value: resolved.value, reference: plain.reference, resolved, reason: resolved.reason, ...(resolved.absence ? { absence: resolved.absence, absent: resolved.absent } : {}) };
  }
  parseLayout(bytes) {
    const r = new Reader(bytes), root = r.chunk(0);
    if (root.type !== 3 || root.end !== r.length) fail('Expected complete binary Android XML layout');
    let strings = null, resourceMap = [], tree = null, nodes = 0;
    const dynamicRefs = { assigned: this.packages.find(pkg => pkg.id !== 1)?.id ?? 0x7f, libraries: this.libraries };   // a compiled XML file belongs to its package: package 0x00 in it is that package
    const stack = [], namespaces = [];
    for (let at = root.header; at < root.end;) {
      const c = r.chunk(at, root.end);
      if (c.type === 1) { if (strings) fail('Duplicate XML string pool'); strings = pool(r, c); }
      else if (c.type === 0x180) {
        if ((c.size - c.header) % 4 || resourceMap.length) fail('Malformed/duplicate XML resource map');
        resourceMap = Array.from({ length: (c.size - c.header) / 4 }, (_, i) => r.u32(at + c.header + i * 4));
      } else if (c.type === 0x100 || c.type === 0x101) {
        if (c.header < 16 || c.size < 24) fail('Truncated XML namespace');
        const ns = { prefix: stringAt(strings, r.u32(at + 16), true), uri: stringAt(strings, r.u32(at + 20)) };
        if (c.type === 0x100) namespaces.push(ns);
        else { const last = namespaces.pop(); if (!last || last.uri !== ns.uri || last.prefix !== ns.prefix) fail('Mismatched XML namespace'); }
      } else if (c.type === 0x102) {
        if (c.header < 16 || c.size < 36 || stack.length >= 64 || ++nodes > 4096) fail('Truncated/excessive XML elements');
        const ext = at + c.header;
        const namespace = stringAt(strings, r.u32(ext), true), name = stringAt(strings, r.u32(ext + 4));
        const attrStart = ext + r.u16(ext + 8), width = r.u16(ext + 10), count = r.u16(ext + 12);
        if (width < 20 || count > 4096 || attrStart < ext + 20) fail('Malformed XML attributes'); r.check(attrStart, count * width, c.end);
        const node = { name, namespace, lineNumber: r.u32(at + 8), namespaces: namespaces.length ? namespaces.map((ns) => ({ ...ns })) : [], attributes: new Array(count), children: [], text: '' };
        const view = r.view, rawBytes = r.bytes;
        for (let i = 0; i < count; i++) {
          const pos = attrStart + i * width, nameIndex = view.getUint32(pos + 4, true), rawIndex = view.getUint32(pos + 8, true);
          const valAt = pos + 12, vSize = view.getUint16(valAt, true);
          if (vSize < 8 || valAt + vSize > pos + width) fail('Invalid typed resource value size');
          const attribute = scalar(rawBytes[valAt + 3], view.getUint32(valAt + 4, true), strings, dynamicRefs);
          attribute.name = stringAt(strings, nameIndex);
          attribute.namespace = stringAt(strings, view.getUint32(pos, true), true);
          attribute.resourceId = resourceMap[nameIndex] || null;
          attribute.rawValue = stringAt(strings, rawIndex, true);
          if (attribute.kind === 'reference') attribute.resolved = this.resolve(attribute.reference);
          node.attributes[i] = attribute;
        }
        if (stack.length) stack.at(-1).children.push(node);
        else { if (tree) fail('Multiple XML roots'); tree = node; }
        stack.push(node);
      } else if (c.type === 0x103) {
        if (c.header < 16 || c.size < c.header + 8 || !stack.length) fail('Unexpected XML end element');
        const node = stack.pop();
        if (node.name !== stringAt(strings, r.u32(at + c.header + 4)) || node.namespace !== stringAt(strings, r.u32(at + c.header), true)) fail('Mismatched XML end element');
      } else if (c.type === 0x104) {
        if (c.header < 16 || c.size < c.header + 12 || !stack.length) fail('Unexpected XML text');
        stack.at(-1).text += stringAt(strings, r.u32(at + c.header));
      } else fail(`Unsupported binary XML chunk 0x${c.type.toString(16)}`);
      at = c.end;
    }
    if (!strings || !tree || stack.length || namespaces.length) fail('Incomplete binary XML layout');
    return tree;
  }
  getAttribute(node, name, namespace = ANDROID_NS) { return node.attributes.find((attribute) => attribute.name === name && attribute.namespace === namespace) ?? null; }
}
