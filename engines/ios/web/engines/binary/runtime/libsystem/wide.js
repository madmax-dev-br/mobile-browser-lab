// Wide-character functions of the lab's libSystem in the C locale (libsystem/locale.js: the NONE encoding, one byte per character, wchar_t b <-> byte b for
// 0..0xff, EILSEQ above): the wcsto* conversions (the narrow functions run on the same characters, so they parse exactly as strtol / strtod do: a wide
// character above 0xff is no digit, sign or space and ends the number), swprintf / vswprintf (Apple's: the wide format is converted to bytes, formatted by
// printf, converted back; EILSEQ for a character the encoding lacks, EOVERFLOW when the result does not fit), the stream functions (fputwc, getwc, ungetwc),
// wcstombs, and sscanf_l. Checked against macOS by tests/src/wide.c.
import { n, s32, u32, setErrno } from './libc.js';
import { APKError } from '../engine/apk-error.js';
import { formatC, slots, varargs, latinToBytes, EncodingError } from './format.js';
import { fpHostCall, hasFloatConversion } from './fp-host.js';

const EILSEQ = 92, EOVERFLOW = 84, WEOF = 0xffffffffn;

export function addWide(lib, data, ctx) {
  const wideAt = (mem, ptr) => { const out = []; for (let a = ptr; ; a += 4) { const w = mem.readU32(a); if (!w) break; out.push(w); } return out; };
  // the wide string as bytes for a narrow parser: each character above 0xff becomes 0xff, which no narrow conversion accepts (and NUL stays NUL)
  const narrowCopy = (p, ptr) => { const w = wideAt(p.memory, ptr), b = new Uint8Array(w.length + 1); w.forEach((cp, i) => { b[i] = cp > 0xff ? 0xff : cp; }); const a = p.malloc(b.length); p.memory.copyIn(a, b); return a; };
  const viaNarrow = name => (p, c) => {
    const src = n(c, 0), endp = n(c, 1), tmp = narrowCopy(p, src), slot = endp ? p.malloc(8) : 0;
    const r = lib[name](p, { x: [BigInt(tmp), BigInt(slot), c.x[2], c.x[3]], getD: c.getD?.bind(c), setD: c.setD?.bind(c) });
    if (endp) p.memory.writePtr(endp, src + 4 * (p.memory.readPtr(slot) - tmp));
    p.free(tmp); if (slot) p.free(slot); return r; };
  // one difference from the narrow functions, Apple's wcstol family (FreeBSD's older wcstol.c): with base 0 or 16 a "0x" is taken as the prefix even when no
  // hex digit follows, so "0x" alone converts nothing (0, the end at the start, EINVAL) where strtol converts the "0"
  const isHex = w => (w >= 48 && w <= 57) || ((w | 32) >= 97 && (w | 32) <= 102);
  const bareHexPrefix = (p, ptr, base) => { if (base !== 0 && base !== 16) return false; const w = wideAt(p.memory, ptr); let i = 0; while (w[i] === 32 || (w[i] >= 9 && w[i] <= 13)) i++; if (w[i] === 43 || w[i] === 45) i++; return w[i] === 48 && (w[i + 1] | 32) === 120 && !isHex(w[i + 2] ?? 0); };
  for (const [wide, narrow] of [['wcstol', 'strtol'], ['wcstoll', 'strtoll'], ['wcstoul', 'strtoul'], ['wcstoull', 'strtoull'], ['wcstoimax', 'strtoll'], ['wcstoumax', 'strtoull'], ['wcstod', 'strtod'], ['wcstof', 'strtof'], ['wcstold', 'strtold']]) {
    const convert = viaNarrow(narrow), integer = !['wcstod', 'wcstof', 'wcstold'].includes(wide);
    lib[wide] = integer ? (p, c) => { if (bareHexPrefix(p, n(c, 0), s32(c, 2))) { if (n(c, 1)) p.memory.writePtr(n(c, 1), n(c, 0)); setErrno(p, 22); return 0; } return convert(p, c); } : convert;
    lib[`${wide}_l`] = lib[wide];   // (…, locale): the C locale
  }
  // ---- swprintf
  const wideFormat = (p, ws, size, fmtPtr, args) => {
    // Apple's: the wide format converted to the locale's bytes, formatted, and the result converted back (EILSEQ where either has no encoding)
    const fw = wideAt(p.memory, fmtPtr), enc = fw.map(w => ctx.mbEncode(p, w)); if (enc.some(b => !b)) return setErrno(p, EILSEQ);
    if (p.memory.fpPrecise === true && hasFloatConversion(String.fromCharCode(...fw.map(w => (w > 0xffff ? 0x3f : w))))) fpHostCall(p.activeCpu, 'swprintf');
    const mem = p.memory, fmtBytes = Uint8Array.from(enc.flat()), utf8 = ctx.ctypeUtf8(p);
    let text; try { text = formatC(fmtBytes, args, { wide: utf8 ? 'utf8' : 'c', readString: (ptr, max) => { const all = mem.cString(ptr); return max !== undefined && max < all.length ? all.subarray(0, max) : all; }, readWide: (ptr, max) => { const out = []; for (let a = ptr; out.length < (max ?? Infinity); a += 4) { const cp = mem.readU32(a); if (!cp) break; out.push(cp); } return out; }, storeCount: (at, count, sz) => mem.write(at, BigInt(count), sz) }); }
    catch (error) { if (!(error instanceof EncodingError)) throw error; return setErrno(p, EILSEQ); }
    const bytes = ctx.mbDecodeAll(p, latinToBytes(text)); if (!bytes) return setErrno(p, EILSEQ);
    if (bytes.length >= size) { if (size > 0) mem.writeU32(ws, 0); return setErrno(p, EOVERFLOW); }   // the result and its NUL must fit
    bytes.forEach((b, i) => mem.writeU32(ws + 4 * i, b)); mem.writeU32(ws + 4 * bytes.length, 0); return bytes.length;
  };
  lib.swprintf = (p, c) => wideFormat(p, n(c, 0), n(c, 1), n(c, 2), varargs(c));
  lib.vswprintf = (p, c) => wideFormat(p, n(c, 0), n(c, 1), n(c, 2), slots(p.memory, c.x[3]));
  lib.swprintf_l = (p, c) => wideFormat(p, n(c, 0), n(c, 1), n(c, 3), varargs(c));
  lib.vswprintf_l = (p, c) => wideFormat(p, n(c, 0), n(c, 1), n(c, 3), slots(p.memory, c.x[4]));
  // ---- streams: a wide character is its one byte
  const fileFlags = (p, f) => ctx.fileState?.(p, f);
  lib.fputwc = lib.putwc = lib.fputwc_l = lib.putwc_l = (p, c) => {
    { const st = fileFlags(p, n(c, 1)); if (st) st.orient ||= 1; }   // a wide operation orients the stream wide (fwide)
    const w = u32(c, 0), b = ctx.mbEncode(p, w); if (!b) { setErrno(p, EILSEQ); const s = fileFlags(p, n(c, 1)); if (s) s.error = true; return WEOF; }
    for (const x of b) if (Number(BigInt.asIntN(64, BigInt(lib.fputc(p, { x: [BigInt(x), c.x[1]] })))) < 0) return WEOF;
    return w; };
  lib.putwchar = (p, c) => lib.fputwc(p, { x: [c.x[0], BigInt(ctx.stdFiles(p)[1])] });
  // fgetwc: one character in the locale's encoding (UTF-8: its bytes read one at a time; a bad sequence is EILSEQ with the stream's error set)
  lib.fgetwc = lib.getwc = lib.fgetwc_l = lib.getwc_l = (p, c) => {
    { const st = fileFlags(p, n(c, 0)); if (st) st.orient ||= 1; }
    const get = () => Number(BigInt.asIntN(64, BigInt(lib.fgetc(p, { x: [c.x[0]] })))), b0 = get(); if (b0 < 0) return WEOF;
    if (!ctx.ctypeUtf8(p) || b0 < 0x80) return b0;
    const k = b0 >= 0xc2 && b0 <= 0xdf ? 2 : b0 >= 0xe0 && b0 <= 0xef ? 3 : b0 >= 0xf0 && b0 <= 0xf4 ? 4 : 0, bytes = [b0];
    for (let i = 1; i < k; i++) { const b = get(); if (b < 0) break; bytes.push(b); }
    const w = k ? ctx.mbDecodeAll(p, bytes) : null; if (!w || w.length !== 1) { setErrno(p, EILSEQ); const s = fileFlags(p, n(c, 0)); if (s) s.error = true; return WEOF; }
    return w[0];
  };
  lib.getwchar = p => lib.fgetwc(p, { x: [BigInt(ctx.stdFiles(p)[0])] });
  lib.ungetwc = lib.ungetwc_l = (p, c) => { const w = u32(c, 0), b = w === 0xffffffff ? null : ctx.mbEncode(p, w); if (!b) return WEOF; for (const x of b.slice().reverse()) if (Number(BigInt.asIntN(64, BigInt(lib.ungetc(p, { x: [BigInt(x), c.x[1]] })))) < 0) return WEOF; return w; };
  // ---- the wide printf family on streams (fwprintf, wprintf, vfwprintf, vwprintf and the _l forms): the text formatted, then written one character at a
  // time in the locale's encoding, as macOS writes it: a character the encoding lacks fails there (EILSEQ, -1, the stream's error set) after what came
  // before it was written. The stream becomes wide-oriented (fwide), although macOS does not refuse a byte-oriented one (measured: wprintf after printf).
  const wideChars = (p, fmtPtr, args) => {
    const mem = p.memory, fw = wideAt(mem, fmtPtr), utf8 = ctx.ctypeUtf8(p);
    if (p.memory.fpPrecise === true && hasFloatConversion(String.fromCharCode(...fw.map(w => (w > 0xffff ? 0x3f : w))))) fpHostCall(p.activeCpu, 'fwprintf');
    const fmt = utf8 ? fw.map(w => ctx.mbEncode(p, w)) : fw.map(w => [w]);
    if (fmt.some(b => !b)) return null;
    const flat = fmt.flat(); if (!utf8 && flat.some(b => b > 0xff)) {   // a literal the C locale lacks: what precedes the first one is written, then EILSEQ
      const cut = flat.findIndex(b => b > 0xff); return { chars: wideChars(p, null, args, flat.slice(0, cut))?.chars ?? [], fail: true };
    }
    const opts = { wide: utf8 ? 'utf8' : 'raw', readString: (ptr, max) => { const all = mem.cString(ptr); return max !== undefined && max < all.length ? all.subarray(0, max) : all; }, readWide: (ptr, max) => { const out = []; for (let a = ptr; out.length < (max ?? Infinity); a += 4) { const cp = mem.readU32(a); if (!cp) break; out.push(cp); } return out; } };
    const text = formatC(Uint8Array.from(flat), args, opts);
    if (utf8) { const chars = ctx.mbDecodeAll(p, latinToBytes(text)); return chars ? { chars, fail: false } : null; }
    return { chars: [...text].map(ch => ch.codePointAt(0)), fail: false };
  };
  const wideOut = (p, f, args, fmtPtr) => {
    const s = fileFlags(p, f); if (s) s.orient ||= 1;
    const r = wideChars(p, fmtPtr, args); if (!r) { setErrno(p, EILSEQ); if (s) s.error = true; return -1n; }
    let count = 0;
    for (const w of r.chars) { const b = ctx.mbEncode(p, w); if (!b) { setErrno(p, EILSEQ); if (s) s.error = true; return -1n; } if (ctx.fileWrite(p, f, Uint8Array.from(b)) < 0) return -1n; count++; }
    if (r.fail) { setErrno(p, EILSEQ); if (s) s.error = true; return -1n; }
    return BigInt(count);
  };
  const stdout = p => BigInt(ctx.stdFiles(p)[1]);
  lib.fwprintf = (p, c) => wideOut(p, n(c, 0), varargs(c), n(c, 1)); lib.vfwprintf = (p, c) => wideOut(p, n(c, 0), slots(p.memory, c.x[2]), n(c, 1));
  lib.wprintf = (p, c) => wideOut(p, stdout(p), varargs(c), n(c, 0)); lib.vwprintf = (p, c) => wideOut(p, stdout(p), slots(p.memory, c.x[1]), n(c, 0));
  lib.fwprintf_l = (p, c) => wideOut(p, n(c, 0), varargs(c), n(c, 2)); lib.vfwprintf_l = (p, c) => wideOut(p, n(c, 0), slots(p.memory, c.x[3]), n(c, 2));
  lib.wprintf_l = (p, c) => wideOut(p, stdout(p), varargs(c), n(c, 1)); lib.vwprintf_l = (p, c) => wideOut(p, stdout(p), slots(p.memory, c.x[2]), n(c, 1));
  // fputws: each character in the locale's encoding; 0, or -1 with EILSEQ (macOS writes what precedes the bad character)
  lib.fputws = lib.fputws_l = (p, c) => { const f = n(c, 1), s = fileFlags(p, f); if (s) s.orient ||= 1;
    for (const w of wideAt(p.memory, n(c, 0))) { const b = ctx.mbEncode(p, w); if (!b) { setErrno(p, EILSEQ); if (s) s.error = true; return -1n; } if (ctx.fileWrite(p, f, Uint8Array.from(b)) < 0) return -1n; }
    return 0; };
  lib.putwchar_l = (p, c) => lib.putwchar(p, c); lib.getwchar_l = p => lib.getwchar(p);
  // fgetws: up to n - 1 characters through the first newline, NUL-terminated; NULL at end of file (or an error) before any character
  const getw = (p, f) => { const s = fileFlags(p, f); if (s) s.orient ||= 1; return lib.fgetwc(p, { x: [BigInt(f)] }); };
  lib.fgetws = lib.fgetws_l = (p, c) => {
    const ws = n(c, 0), max = s32(c, 1), f = n(c, 2); if (max <= 0) { setErrno(p, 22); return 0; }
    let k = 0; while (k < max - 1) { const w = getw(p, f); if (w === WEOF) { if (k === 0) return 0; const st = fileFlags(p, f); if (st?.error) return 0; break; } p.memory.writeU32(ws + 4 * k++, Number(w)); if (Number(w) === 10) break; }
    p.memory.writeU32(ws + 4 * k, 0); return ws;
  };
  // fgetwln: the next line (with its newline, not NUL-terminated) in a buffer of the stream's, valid until the next call; NULL at end of file
  const lineBuffers = new Map();
  lib.fgetwln = lib.fgetwln_l = (p, c) => {
    const f = n(c, 0), chars = []; for (;;) { const w = getw(p, f); if (w === WEOF) break; chars.push(Number(w)); if (Number(w) === 10) break; }
    if (n(c, 1)) p.memory.write64(n(c, 1), BigInt(chars.length));
    if (!chars.length) return 0;
    let b = lineBuffers.get(f); if (!b || b.size < chars.length) { if (b) p.free(b.ptr); b = { ptr: p.malloc(4 * chars.length + 4), size: chars.length }; lineBuffers.set(f, b); }
    chars.forEach((w, i) => p.memory.writeU32(b.ptr + 4 * i, w)); return b.ptr;
  };
  // fwide: the orientation (> 0 wide, < 0 byte, 0 none); mode sets it only while the stream has none
  lib.fwide = (p, c) => { const s = fileFlags(p, n(c, 0)); if (!s) return 0; const mode = s32(c, 1); if (!s.orient && mode) s.orient = mode > 0 ? 1 : -1; return BigInt.asUintN(64, BigInt(s.orient || 0)); };
  // ---- the wscanf family: the wide input and format in the locale's encoding, scanned by the byte scanf (%ls, %lc and %l[ store wide characters, %s, %c
  // and %[ the encoding's bytes, as the wide forms do). A field width counts characters in the wide forms and bytes here: with a width, %c or %[ and a
  // character above U+007F in UTF-8 the two can differ, and the call stops by name rather than answer differently
  const toBytes = (p, ws) => { const out = []; for (const w of ws) { const b = ctx.mbEncode(p, w); if (!b) return null; out.push(...b); } return out; };
  const widthRisk = (p, fmtWide, inputWide) => ctx.ctypeUtf8(p) && (inputWide === null || inputWide.some(w => w > 0x7f)) && [...String.fromCharCode(...fmtWide.map(w => (w > 0xffff ? 0x3f : w))).matchAll(/%(\*?)(\d*)(hh|h|ll|l|q|j|z|t|L)?(.)/g)].some(m => m[4] !== '%' && (m[2] || ((m[4] === 'c' || m[4] === '[') && m[3] !== 'l')));   // the byte forms %c and %[ and any width (the wide %lc / %l[ count characters here too)
  const refuseWidth = name => { throw new APKError(`${name}: a field width, %c or %[ over a character above U+007F in a UTF-8 locale counts characters in the wide scanf and bytes in the lab's (which scans the encoded text); not implemented`, { kind: 'libsystem-unimplemented', symbol: '_' + name }); };
  const swscan = (p, name, wsPtr, fmtPtr, args) => {
    const input = wideAt(p.memory, wsPtr), fw = wideAt(p.memory, fmtPtr); if (widthRisk(p, fw, input)) refuseWidth(name);
    const ib = toBytes(p, input), fb = toBytes(p, fw); if (!ib || !fb) { setErrno(p, EILSEQ); return -1n; }
    const tmp = p.malloc(ib.length + fb.length + 2); p.memory.copyIn(tmp, Uint8Array.from(ib)); p.memory.setByte(tmp + ib.length, 0); const ft = tmp + ib.length + 1; p.memory.copyIn(ft, Uint8Array.from(fb)); p.memory.setByte(ft + fb.length, 0);
    try { return ctx.scanString(p, tmp, ft, args); } finally { p.free(tmp); }
  };
  const fwscan = (p, name, f, fmtPtr, args) => {
    const fw = wideAt(p.memory, fmtPtr); if (widthRisk(p, fw, null)) refuseWidth(name);
    const s = fileFlags(p, f); if (s) s.orient ||= 1;
    const fb = toBytes(p, fw); if (!fb) { setErrno(p, EILSEQ); return -1n; }
    const ft = p.malloc(fb.length + 1); p.memory.copyIn(ft, Uint8Array.from(fb)); p.memory.setByte(ft + fb.length, 0);
    try { return ctx.scanFile(p, f, ft, args); } finally { p.free(ft); }
  };
  const stdin = p => ctx.stdFiles(p)[0];
  lib.swscanf = (p, c) => swscan(p, 'swscanf', n(c, 0), n(c, 1), varargs(c)); lib.vswscanf = (p, c) => swscan(p, 'vswscanf', n(c, 0), n(c, 1), slots(p.memory, c.x[2]));
  lib.swscanf_l = (p, c) => swscan(p, 'swscanf_l', n(c, 0), n(c, 2), varargs(c)); lib.vswscanf_l = (p, c) => swscan(p, 'vswscanf_l', n(c, 0), n(c, 2), slots(p.memory, c.x[3]));
  lib.fwscanf = (p, c) => fwscan(p, 'fwscanf', n(c, 0), n(c, 1), varargs(c)); lib.vfwscanf = (p, c) => fwscan(p, 'vfwscanf', n(c, 0), n(c, 1), slots(p.memory, c.x[2]));
  lib.fwscanf_l = (p, c) => fwscan(p, 'fwscanf_l', n(c, 0), n(c, 2), varargs(c)); lib.vfwscanf_l = (p, c) => fwscan(p, 'vfwscanf_l', n(c, 0), n(c, 2), slots(p.memory, c.x[3]));
  lib.wscanf = (p, c) => fwscan(p, 'wscanf', stdin(p), n(c, 0), varargs(c)); lib.vwscanf = (p, c) => fwscan(p, 'vwscanf', stdin(p), n(c, 0), slots(p.memory, c.x[1]));
  lib.wscanf_l = (p, c) => fwscan(p, 'wscanf_l', stdin(p), n(c, 1), varargs(c)); lib.vwscanf_l = (p, c) => fwscan(p, 'vwscanf_l', stdin(p), n(c, 1), slots(p.memory, c.x[2]));
  // wcsftime: strftime of the format in the locale's encoding, the result decoded; 0 when it does not fit in max characters (with the NUL)
  const wcsftime = (p, c) => {
    const ws = n(c, 0), max = n(c, 1), fb = toBytes(p, wideAt(p.memory, n(c, 2))); if (!fb) { setErrno(p, EILSEQ); return 0; }
    const room = 4 * (max + 1) + 64, buf = p.malloc(room + fb.length + 1), ft = buf + room; p.memory.copyIn(ft, Uint8Array.from(fb)); p.memory.setByte(ft + fb.length, 0);
    try {
      const k = Number(lib.strftime(p, { x: [BigInt(buf), BigInt(room), BigInt(ft), c.x[3]] }));
      const chars = k ? ctx.mbDecodeAll(p, p.memory.bytes(buf, k).slice()) : []; if (!chars || (k === 0 && fb.length)) return 0;
      if (chars.length + 1 > max) return 0;
      chars.forEach((w, i) => p.memory.writeU32(ws + 4 * i, w)); p.memory.writeU32(ws + 4 * chars.length, 0); return chars.length;
    } finally { p.free(buf); }
  };
  lib.wcsftime = wcsftime; lib.wcsftime_l = wcsftime;
  // wcstombs: libsystem/locale.js (both encodings)

  // ---- sscanf_l (str, locale, format, ...): the C locale's sscanf (the variadic arguments are on the stack, so only the registers shift)
  const dropArg = (fn, index) => (p, c) => { for (let i = index; i < 7; i++) c.x[i] = c.x[i + 1]; return lib[fn](p, c); };
  lib.sscanf_l = dropArg('sscanf', 1); lib.vsscanf_l = dropArg('vsscanf', 1); lib.fscanf_l = dropArg('fscanf', 1); lib.scanf_l = dropArg('scanf', 0);
}
