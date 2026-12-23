// The binary draw list: a frame's op stream as tagged binary records instead of JSON text (PERFORMANCE-STUDY.md §4.3).
// The guest writes it into a buffer (OpenSwiftUICore WebCanvasOpWriter.swift, UIKit's UIGeometry.m) and hands the host a
// pointer and a length; the host copies the bytes once and the page decodes them here into exactly the value
// JSON.parse gives for the text form of the same frame (the painter then makes the same calls). Little-endian.
//
//   frame     "WCB1" value                 the whole frame (an object: width, height, commands, unsupported, ...)
//   fragment  "WCBF" u32 n  values (n bytes)   ops another renderer painted (a hosted SwiftUI view inside UIKit), spliced
//                                          into the enclosing array as they are
//   value     0x01 object: then (key value)* 0x00. key: u8 1...254 = NAMES[k]; 0xFF u16 n utf8 (a name not in the table)
//             0x03 array: value* 0x04
//             0x05 null  0x06 true  0x07 false
//             0x08 i32   0x09 f64
//             0x0A string: u32 n utf8          0x0B a name as a string value: u8 k (NAMES[k])
//             0x0C number array: u32 n, n f64
//             0x0D JSON text: u32 n utf8: zero or more comma-separated JSON values spliced into the enclosing array (an op
//                  list another renderer wrote as text: a UIKit view inside SwiftUI)
//             0x0E fragment: u32 n, n bytes of values spliced into the enclosing array (as "WCBF")
// Numbers: what the text form writes for a value is what JSON.parse reads back, so -0 decodes as 0 and a non-finite
// f64 as null (the text writers write integral values without a sign of zero and non-finite ones as null).
// NAMES is the same table, in the same order, as WebCanvasName in WebCanvasOpWriter.swift and uikitNames in UIKit's
// UIGeometry.m (checked by ios-swiftui/test/frame-codec.test.mjs).

export const NAMES = [null,
  'kind', 'x', 'y', 'w', 'h', 'd', 'rule', 'rgba', 'transform', 'scale', 'blend', 'alpha', 'filters', 'shadow', 'mask', 'maskInverse',
  'f', 'r', 'opaque', 'm', 'dx', 'dy', 'rx', 'ry', 'corners', 'stroke', 'cap', 'join', 'miter', 'dash', 'phase', 'paint', 't', 'p0', 'p1',
  'stops', 'c', 'r0', 'r1', 'angle', 'text', 'ascent', 'descent', 'font', 'size', 'weight', 'italic', 'family', 'letterSpacing', 'id',
  'name', 'opacity', 'quality', 'pixelSize', 'imageScale', 'template', 'smooth', 'insets', 'mode', 'width', 'height', 'time', 'version',
  'displayScale', 'commands', 'unsupported', 'nextUpdate', 'statusBar', 'style', 'hidden', 'launchScreen', 'extend', 'c0', 'c1', 'aa',
  'bytesPerRow', 'save', 'restore', 'clip', 'layer', 'endLayer', 'rect', 'ellipse', 'roundedRect', 'path', 'image', 'symbolPlaceholder',
  'bitmap', 'evenodd', 'continuous', 'circular', 'linear', 'radial', 'radial2', 'elliptical', 'conic', 'blur', 'matrix', 'tile', 'stretch',
  'none', 'low', 'medium', 'high', 'lightContent', 'darkContent'];

export const FRAME_MAGIC = 0x31424357;      // "WCB1"
export const FRAGMENT_MAGIC = 0x46424357;   // "WCBF"
/** The bits a host answers to *_host_frame_formats: 1 = this binary draw list (version 1). */
export const FRAME_FORMAT_BINARY = 1;

const utf8 = new TextDecoder('utf-8');
const num = (v) => (v === 0 ? 0 : Number.isFinite(v) ? v : null);

/** True when `bytes` (Uint8Array or ArrayBuffer) starts with the frame magic. */
export function isBinaryFrame(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return u8.length >= 4 && u8[0] === 0x57 && u8[1] === 0x43 && u8[2] === 0x42 && u8[3] === 0x31;
}

/** Decodes a binary frame ("WCB1" + value) into the value JSON.parse gives for its text form. */
export function decodeFrame(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (!isBinaryFrame(u8)) throw new Error('binary draw list: not a frame (no WCB1 magic)');
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const r = reader(u8, dv, 4, u8.length);
  const v = r.value();
  if (r.at() !== u8.length) throw new Error(`binary draw list: ${u8.length - r.at()} bytes after the frame's value`);
  return v;
}

function reader(u8, dv, start, end) {
  let p = start;
  const need = (n) => { if (p + n > end) throw new Error(`binary draw list: truncated at byte ${p} (needs ${n} more of ${end})`); };
  const u8at = () => { need(1); return u8[p++]; };
  const u32 = () => { need(4); const v = dv.getUint32(p, true); p += 4; return v; };
  const text = (n) => { need(n); const s = utf8.decode(u8.subarray(p, p + n)); p += n; return s; };
  const name = (k) => { const s = NAMES[k]; if (s === undefined || s === null) throw new Error(`binary draw list: name ${k} is not in the table (byte ${p - 1})`); return s; };
  // the values of a spliced run (a fragment's payload, a text op list) pushed into `out`, reusing `dv`
  const splice = (out, from, to) => {
    const savedEnd = end; end = to; p = from;
    while (p < end) element(out);
    p = to; end = savedEnd;
  };
  function element(out) {
    need(1);
    const tag = u8[p];
    if (tag === 0x0D) { p++; const s = text(u32()); if (s.trim()) for (const v of JSON.parse(`[${s}]`)) out.push(v); return; }
    if (tag === 0x0E) { p++; const n = u32(); need(n); splice(out, p, p + n); return; }
    out.push(value());
  }
  function value() {
    const tag = u8at();
    switch (tag) {
    case 0x01: {
      const o = {};
      for (;;) {
        const k = u8at(); if (k === 0) return o;
        let key;
        if (k === 0xFF) { need(2); const n = dv.getUint16(p, true); p += 2; key = text(n); } else key = name(k);
        o[key] = value();
      }
    }
    case 0x03: { const a = []; for (;;) { need(1); if (u8[p] === 0x04) { p++; return a; } element(a); } }
    case 0x05: return null;
    case 0x06: return true;
    case 0x07: return false;
    case 0x08: { need(4); const v = dv.getInt32(p, true); p += 4; return v; }
    case 0x09: { need(8); const v = dv.getFloat64(p, true); p += 8; return num(v); }
    case 0x0A: return text(u32());
    case 0x0B: return name(u8at());
    case 0x0C: { const n = u32(); need(8 * n); const a = new Array(n); for (let i = 0; i < n; i++) a[i] = num(dv.getFloat64(p + 8 * i, true)); p += 8 * n; return a; }
    default: throw new Error(`binary draw list: unknown tag 0x${tag.toString(16)} at byte ${p - 1}`);
    }
  }
  return {
    value, element, at: () => p,
  };
}

/** Fast content fingerprint of a binary draw list (two 32-bit FNV-1a lanes + byte length) to detect identical consecutive frames before decoding/painting. */
export function binaryFrameHash(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const len = u8.length;
  let a = 0x811c9dc5 ^ len, b = 0x9e3779b9 ^ len;
  const words = len >>> 2;
  if ((u8.byteOffset & 3) === 0) {
    const u32 = new Uint32Array(u8.buffer, u8.byteOffset, words);
    for (let i = 0; i < words; i++) {
      const w = u32[i];
      a = Math.imul(a ^ w, 0x01000193) >>> 0;
      b = (Math.imul(b ^ ((w >>> 16) | (w << 16)), 0x85ebca6b) + a) >>> 0;
    }
  } else {
    for (let i = 0; i < words * 4; i += 4) {
      const w = (u8[i] | (u8[i + 1] << 8) | (u8[i + 2] << 16) | (u8[i + 3] << 24)) >>> 0;
      a = Math.imul(a ^ w, 0x01000193) >>> 0;
      b = (Math.imul(b ^ ((w >>> 16) | (w << 16)), 0x85ebca6b) + a) >>> 0;
    }
  }
  for (let i = words * 4; i < len; i++) {
    a = Math.imul(a ^ u8[i], 0x01000193) >>> 0;
    b = (Math.imul(b ^ u8[i], 0x85ebca6b) + a) >>> 0;
  }
  return `${len}:${a.toString(36)}_${b.toString(36)}`;
}

/** Decodes the frame a page event carries in place: { binary: ArrayBuffer, ...host fields } or { rawJson: string, ...host fields } becomes the frame the text path
 *  sends ({ unsupported: [], nextUpdate: null, ...decoded, ...host fields }); a frame without `binary` or `rawJson` is returned as it is. */
export function decodeFrameInPlace(frame) {
  if (!frame || (!frame.binary && !frame.rawJson)) return frame;
  const decoded = frame.binary ? decodeFrame(frame.binary) : JSON.parse(frame.rawJson);
  if ('binary' in frame) delete frame.binary;
  if ('rawJson' in frame) delete frame.rawJson;
  if (Array.isArray(decoded)) {
    if (!('commands' in frame)) frame.commands = decoded;
  } else if (decoded && typeof decoded === 'object') {
    for (const k in decoded) {
      if (!(k in frame)) frame[k] = decoded[k];
    }
  }
  if (!('unsupported' in frame)) frame.unsupported = [];
  if (!('nextUpdate' in frame)) frame.nextUpdate = null;
  return frame;
}

// ---- an encoder of JSON values in the same format (tests: a value round-trips through it as through JSON text)
export function encodeFrame(value) {
  const parts = []; let size = 0;
  const push = (u) => { parts.push(u); size += u.length; };
  const enc = new TextEncoder(), index = new Map(NAMES.map((n, i) => [n, i]));
  const b1 = (v) => push(Uint8Array.of(v));
  const u32 = (v) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, v, true); push(b); };
  const f64 = (v) => { const b = new Uint8Array(8); new DataView(b.buffer).setFloat64(0, v, true); push(b); };
  const str = (s) => { const b = enc.encode(s); b1(0x0A); u32(b.length); push(b); };
  const val = (v) => {
    if (v === null || v === undefined) b1(0x05);
    else if (v === true) b1(0x06);
    else if (v === false) b1(0x07);
    else if (typeof v === 'number') { if (Number.isInteger(v) && v >= -0x80000000 && v <= 0x7FFFFFFF) { b1(0x08); const b = new Uint8Array(4); new DataView(b.buffer).setInt32(0, v, true); push(b); } else { b1(0x09); f64(v); } }
    else if (typeof v === 'string') { const k = index.get(v); if (k) { b1(0x0B); b1(k); } else str(v); }
    else if (Array.isArray(v)) {
      if (v.length && v.every((x) => typeof x === 'number')) { b1(0x0C); u32(v.length); for (const x of v) f64(x); }
      else { b1(0x03); for (const x of v) val(x); b1(0x04); }
    } else {
      b1(0x01);
      for (const [k, x] of Object.entries(v)) { const i = index.get(k); if (i) b1(i); else { const b = enc.encode(k); b1(0xFF); const l = new Uint8Array(2); new DataView(l.buffer).setUint16(0, b.length, true); push(l); push(b); } val(x); }
      b1(0x00);
    }
  };
  push(Uint8Array.of(0x57, 0x43, 0x42, 0x31)); val(value);
  const out = new Uint8Array(size); let o = 0; for (const u of parts) { out.set(u, o); o += u.length; }
  return out;
}

/** Deep equality of two decoded frames (key order does not matter, as for the painter). Returns null or the first path that differs. */
export function frameDifference(a, b, path = '$') {
  if (a === b) return null;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return `${path}: ${JSON.stringify(a)?.slice(0, 80)} vs ${JSON.stringify(b)?.slice(0, 80)}`;
  if (Array.isArray(a) !== Array.isArray(b)) return `${path}: array vs object`;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return `${path}: length ${a.length} vs ${b.length}`;
    for (let i = 0; i < a.length; i++) { const d = frameDifference(a[i], b[i], `${path}[${i}]`); if (d) return d; }
    return null;
  }
  const ka = Object.keys(a).sort(), kb = Object.keys(b).sort();
  if (ka.join() !== kb.join()) return `${path}: keys ${ka.join(',')} vs ${kb.join(',')}`;
  for (const k of ka) { const d = frameDifference(a[k], b[k], `${path}.${k}`); if (d) return d; }
  return null;
}
