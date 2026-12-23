// Locales and wide characters of the lab's libSystem: only the C (POSIX) locale exists. Darwin's C locale has the "NONE" encoding: one byte per character,
// MB_CUR_MAX 1, byte b <-> wchar_t b for all 256 values (as FreeBSD's none.c). A locale_t is a handle the lab hands out; newlocale of any other name fails
// with ENOENT, as a device without that locale would. The *_l functions run their C-locale counterparts. Also __ulock_wait/__ulock_wake (the kernel's
// address wait that libc++'s atomic wait and os_unfair_lock use) and __chkstk_darwin.
import { APKError } from '../engine/apk-error.js';
import { BLOCKED } from '../engine/cpu.js';
import { n, s32, u32, setErrno, E } from './libc.js';
import { STARTS, WIDTHS, UTF8_LOCALES } from './wcwidth-utf8.js';
import { refuse } from './tolerant.js';

export function addLocale(lib, data, ctx) {
  lib.wmemchr = (p, c) => { const s = n(c, 0), w = u32(c, 1), len = n(c, 2); for (let i = 0; i < len; i++) if (p.memory.readU32(s + 4 * i) === w) return s + 4 * i; return 0; };
  lib.wmemcmp = (p, c) => { const a = n(c, 0), b = n(c, 1), len = n(c, 2); for (let i = 0; i < len; i++) { const x = p.memory.int32(a + 4 * i), y = p.memory.int32(b + 4 * i); if (x !== y) return x < y ? BigInt.asUintN(64, -1n) : 1; } return 0; };
  lib.wmemcpy = lib.wmemmove = (p, c) => { const len = 4 * n(c, 2); if (len) p.memory.copyIn(n(c, 0), p.memory.bytes(n(c, 1), len).slice()); return c.x[0]; };
  lib.wmemset = (p, c) => { for (let i = 0; i < n(c, 2); i++) p.memory.writeU32(n(c, 0) + 4 * i, u32(c, 1)); return c.x[0]; };
  // the _l variants of the C library: the C locale's behavior
  const alias = (to, from) => { if (lib[from]) lib[to] = lib[from]; };
  for (const name of ['strtol', 'strtoll', 'strtoul', 'strtoull', 'strtod', 'strtof', 'strtold', 'strcoll', 'strxfrm', 'tolower', 'toupper', 'isalpha', 'isdigit', 'isalnum', 'isspace', 'isupper', 'islower', 'ispunct', 'isxdigit', 'isprint', 'isgraph', 'iscntrl', 'isblank']) alias(`${name}_l`, name);
  lib.__tolower_l = lib.___tolower_l = lib.__tolower; lib.__toupper_l = lib.___toupper_l = lib.__toupper;
  lib.strcoll = lib.strcoll_l = lib.wcscoll_l = (p, c) => lib.strcmp(p, c);   // the C locale collates by byte value
  lib.wcscoll = lib.wcscoll_l = (p, c) => { let a = n(c, 0), b = n(c, 1); for (;; a += 4, b += 4) { const x = p.memory.int32(a), y = p.memory.int32(b); if (x !== y) return x < y ? BigInt.asUintN(64, -1n) : 1; if (!x) return 0; } };
  lib.strxfrm = lib.strxfrm_l = (p, c) => { const s = p.memory.cString(n(c, 1)).slice(), len = n(c, 2); if (len) { const k = Math.min(s.length, len - 1); p.memory.copyIn(n(c, 0), s.subarray(0, k)); p.memory.setByte(n(c, 0) + k, 0); } return s.length; };
  lib.wcsxfrm = lib.wcsxfrm_l = (p, c) => { const src = n(c, 1), dst = n(c, 0), len = n(c, 2); let k = 0; while (p.memory.readU32(src + 4 * k)) k++; if (len) { const m = Math.min(k, len - 1); for (let i = 0; i < m; i++) p.memory.writeU32(dst + 4 * i, p.memory.readU32(src + 4 * i)); p.memory.writeU32(dst + 4 * m, 0); } return k; };
  // the printf family with a locale: drop the locale argument and run the C-locale function with the registers shifted (snprintf_l(buf, n, loc, fmt, ...))
  const dropArg = (fn, index) => (p, c) => { for (let i = index; i < 7; i++) c.x[i] = c.x[i + 1]; return lib[fn](p, c); };
  lib.snprintf_l = dropArg('snprintf', 2); lib.asprintf_l = dropArg('asprintf', 1); lib.sprintf_l = dropArg('sprintf', 1); lib.vsnprintf_l = dropArg('vsnprintf', 2); lib.vasprintf_l = dropArg('vasprintf', 1); lib.printf_l = dropArg('printf', 0); lib.fprintf_l = dropArg('fprintf', 1);
  // ---- locales (macOS 27.2 measured: tests/src/locale-utf8.c). Each of the six categories has a name; the C library's behavior depends on LC_CTYPE only
  // (C: the NONE encoding, one byte per character; UTF-8: Unicode in UTF-8, MB_CUR_MAX 4, widths from macOS's tables). Accepted names: "C" and "POSIX" (C)
  // and "C.UTF-8" in every category (C.UTF-8 is C outside LC_CTYPE, as measured); for LC_CTYPE also "UTF-8" and every <region>.UTF-8 name macOS has. A
  // regional name for another category (its numeric, monetary, time and collation tables) is refused by name: setlocale answers NULL, as for a locale
  // the device does not have, and the run report says so. "" takes LC_ALL, then the category's variable, then LANG from the environment (a
  // launched app has none: "C", NOT YET MEASURED on a device). A locale_t is a handle with its own names; uselocale gives a thread its own.
  const CATS = ['LC_ALL', 'LC_COLLATE', 'LC_CTYPE', 'LC_MONETARY', 'LC_NUMERIC', 'LC_TIME', 'LC_MESSAGES'];   // 0..6, as <locale.h>
  const MASK_CAT = [[1, 1], [2, 2], [4, 6], [8, 3], [16, 4], [32, 5]];   // LC_*_MASK -> category (<_locale_posix2008.h>)
  const UTF8 = new Set(UTF8_LOCALES);
  const valid = (cat, name) => { if (name === 'C' || name === 'POSIX') return 'C'; if (name === 'C.UTF-8') return name; if (cat === 2 && (name === 'UTF-8' || UTF8.has(name))) return name; return null; };
  const isUtf8Name = name => name !== 'C';   // every accepted name other than C sets the UTF-8 encoding in LC_CTYPE (the others are only accepted for LC_CTYPE)
  const global = ['C', 'C', 'C', 'C', 'C', 'C', 'C'];   // index 1..6
  const strings = new Map(), str = (p, t) => strings.get(t) ?? (strings.set(t, p.allocString(t)), strings.get(t));
  const handles = new Map();   // locale_t -> names (index 1..6)
  const LC_GLOBAL = 0xffffffffffffffffn;
  const T = p => p.threads.current;
  const namesOf = (p, loc) => { if (loc === undefined) { const h = T(p).locale; return h ? handles.get(h) : global; } if (loc === LC_GLOBAL) return global; if (loc === 0n) return C_NAMES; return handles.get(Number(loc)) ?? (() => { throw new APKError(`locale: 0x${loc.toString(16)} is not a locale_t the lab made`, { kind: 'libsystem-locale' }); })(); };
  const C_NAMES = ['C', 'C', 'C', 'C', 'C', 'C', 'C'];
  const utf8 = (p, loc) => isUtf8Name(namesOf(p, loc)[2]);
  const fromEnv = (p, cat) => { const env = ctx.env ?? {}; return env.LC_ALL || env[CATS[cat]] || env.LANG || 'C'; };
  const queryAll = names => (names.slice(1).every(x => x === names[1]) ? names[1] : names.slice(1).join('/'));
  lib.setlocale = (p, c) => {
    const cat = s32(c, 0); if (cat < 0 || cat > 6) return (setErrno(p, E.INVAL), 0);
    if (!n(c, 1)) return str(p, cat === 0 ? queryAll(global) : global[cat]);
    const want = p.readString(n(c, 1)), next = global.slice();
    const set = (k, name) => { const v = valid(k, name === '' ? fromEnv(p, k) : name); if (v === null) return false; next[k] = v; return true; };
    let ok;
    if (cat === 0) {
      if (want.includes('/')) { const parts = want.split('/'); ok = parts.length === 6 && parts.every((x, i) => set(i + 1, x)); }   // a composite name setlocale(LC_ALL, NULL) answered
      else ok = [1, 2, 3, 4, 5, 6].every(k => set(k, want === '' ? '' : want)) && (want !== 'UTF-8');   // "UTF-8" is an LC_CTYPE name only (LC_ALL refuses it, as macOS)
    } else ok = set(cat, want);
    if (!ok) { refuse(p, 'locale', `setlocale(${CATS[cat]}, "${want}")`); return 0; }
    for (let k = 1; k <= 6; k++) global[k] = next[k];
    ctx.ctypeChanged?.(p, global[2]);   // _CurrentRuneLocale follows the global LC_CTYPE (libsystem/libc.js)
    return str(p, cat === 0 ? queryAll(global) : global[cat]);
  };
  lib.newlocale = (p, c) => {
    const mask = s32(c, 0), want = n(c, 1) ? p.readString(n(c, 1)) : 'C', base = c.x[2], names = (base === 0n ? C_NAMES : namesOf(p, base)).slice();
    for (const [bit, k] of MASK_CAT) if (mask & bit) { const v = valid(k, want === '' ? fromEnv(p, k) : want); if (v === null) { refuse(p, 'locale', `newlocale(0x${mask.toString(16)}, "${want}")`); setErrno(p, E.NOENT); return 0; } names[k] = v; }
    const h = p.malloc(64); p.memory.fill(h, 0, 64); handles.set(h, names); return h;
  };
  lib.duplocale = (p, c) => { const names = namesOf(p, c.x[0] === 0n ? undefined : c.x[0]).slice(),   // NULL: the calling thread's current locale (measured on macOS; NULL means C for the _l functions)
    h = p.malloc(64); p.memory.fill(h, 0, 64); handles.set(h, names); return h; };
  // <xlocale.h>: _c_locale, a locale_t of the C locale for every category (a handle of its own, as Apple's is not NULL); freelocale of it is ignored
  let cLocale = 0;
  data._c_locale = p => { const v = p.malloc(8); if (!cLocale) { cLocale = p.malloc(64); p.memory.fill(cLocale, 0, 64); handles.set(cLocale, C_NAMES.slice()); } p.memory.writePtr(v, cLocale); return v; };
  lib.freelocale = (p, c) => { if (n(c, 0) !== cLocale) handles.delete(n(c, 0)); return 0; };
  lib.uselocale = (p, c) => { const t = T(p), prev = t.locale ? BigInt(t.locale) : LC_GLOBAL, want = c.x[0]; if (want === LC_GLOBAL) t.locale = 0; else if (want !== 0n) { namesOf(p, want); t.locale = Number(want); } return prev; };
  lib.querylocale = (p, c) => { const mask = s32(c, 0), names = namesOf(p, c.x[1]); const k = MASK_CAT.find(([bit]) => mask & bit)?.[1] ?? 2; return str(p, names[k]); };
  // localeconv: C's (every accepted category formats as C: C.UTF-8 and LC_CTYPE-only UTF-8 names leave numeric and monetary as C)
  lib.localeconv = lib.localeconv_l = p => {
    if (ctx.lconv) return ctx.lconv;
    const l = p.malloc(96), mem = p.memory, dot = p.allocString('.'), empty = p.allocString(''); mem.fill(l, 0, 96);
    mem.writePtr(l, dot); for (let i = 1; i < 10; i++) mem.writePtr(l + 8 * i, empty); for (let i = 80; i < 96; i++) mem.setByte(l + i, 127);   // CHAR_MAX for the numeric fields
    return (ctx.lconv = l);
  };  lib.___mb_cur_max = p => (utf8(p) ? 4 : 1); lib.___mb_cur_max_l = (p, c) => (utf8(p, c.x[0]) ? 4 : 1);
  // ---- UTF-8 (strict, as macOS's: no overlong forms, no surrogates, nothing above U+10FFFF). An mbstate_t keeps a partial character: byte 0 the
  // count of bytes held, bytes 1..3 the bytes; mbsinit is true when it holds none. The functions without a state argument use their own static one.
  const EILSEQ = 92, NEG1 = 0xffffffffffffffffn, NEG2 = 0xfffffffffffffffen;
  const statics = new Map(), staticState = (p, key) => statics.get(key) ?? (() => { const a = p.malloc(128); p.memory.fill(a, 0, 128); statics.set(key, a); return a; })();
  const need = b0 => (b0 < 0x80 ? 1 : b0 >= 0xc2 && b0 <= 0xdf ? 2 : b0 >= 0xe0 && b0 <= 0xef ? 3 : b0 >= 0xf0 && b0 <= 0xf4 ? 4 : 0);
  const contOk = (b0, i, b) => { if (b < 0x80 || b > 0xbf) return false; if (i !== 1) return true; if (b0 === 0xe0) return b >= 0xa0; if (b0 === 0xed) return b <= 0x9f; if (b0 === 0xf0) return b >= 0x90; if (b0 === 0xf4) return b <= 0x8f; return true; };
  // decodes from the state's held bytes then s (at most len bytes): { r: bytes of s used (0 for NUL) | -1 | -2, w }
  const decode = (p, s, len, ps) => {
    const mem = p.memory, held = mem.byte(ps), bytes = []; for (let i = 0; i < held; i++) bytes.push(mem.byte(ps + 1 + i));
    let used = 0;
    for (;;) {
      if (bytes.length && need(bytes[0]) === 0) { mem.fill(ps, 0, 8); return { r: -1 }; }
      if (bytes.length >= 1 && bytes.length === need(bytes[0])) break;
      if (used >= len) { mem.setByte(ps, bytes.length); bytes.forEach((b, i) => mem.setByte(ps + 1 + i, b)); return { r: -2 }; }
      const b = mem.byte(s + used); used++;
      if (bytes.length && !contOk(bytes[0], bytes.length, b)) { mem.fill(ps, 0, 8); return { r: -1 }; }
      bytes.push(b);
    }
    mem.fill(ps, 0, 8);
    const k = bytes.length, w = k === 1 ? bytes[0] : k === 2 ? ((bytes[0] & 0x1f) << 6) | (bytes[1] & 0x3f) : k === 3 ? ((bytes[0] & 0x0f) << 12) | ((bytes[1] & 0x3f) << 6) | (bytes[2] & 0x3f) : ((bytes[0] & 0x07) << 18) | ((bytes[1] & 0x3f) << 12) | ((bytes[2] & 0x3f) << 6) | (bytes[3] & 0x3f);
    return { r: w === 0 ? 0 : used, w };
  };
  const encode = w => (w < 0 ? null : w < 0x80 ? [w] : w < 0x800 ? [0xc0 | (w >> 6), 0x80 | (w & 0x3f)] : w >= 0xd800 && w <= 0xdfff ? null : w < 0x10000 ? [0xe0 | (w >> 12), 0x80 | ((w >> 6) & 0x3f), 0x80 | (w & 0x3f)]
    : w <= 0x10ffff ? [0xf0 | (w >> 18), 0x80 | ((w >> 12) & 0x3f), 0x80 | ((w >> 6) & 0x3f), 0x80 | (w & 0x3f)] : null);
  const ret = r => (r === -1 ? NEG1 : r === -2 ? NEG2 : r); void ret;
  // for the other modules (printf's %lc / %ls, the wide streams, swprintf): the current LC_CTYPE's encoding of one character (null: none), and a strict
  // decoding of whole bytes (null at a bad sequence)
  ctx.ctypeUtf8 = (p, loc) => utf8(p, loc);
  ctx.isUtf8 = (p, loc) => utf8(p, loc);
  ctx.mbEncode = (p, w, loc) => (utf8(p, loc) ? encode(w | 0) : w > 255 ? null : [w]);
  ctx.mbDecodeAll = (p, bytes, loc) => {
    if (!utf8(p, loc)) return [...bytes];
    const out = []; for (let i = 0; i < bytes.length;) { const b0 = bytes[i], k = need(b0); if (!k || i + k > bytes.length) return null; for (let j = 1; j < k; j++) if (!contOk(b0, j, bytes[i + j])) return null;
      out.push(k === 1 ? b0 : k === 2 ? ((b0 & 0x1f) << 6) | (bytes[i + 1] & 0x3f) : k === 3 ? ((b0 & 0x0f) << 12) | ((bytes[i + 1] & 0x3f) << 6) | (bytes[i + 2] & 0x3f) : ((b0 & 0x07) << 18) | ((bytes[i + 1] & 0x3f) << 12) | ((bytes[i + 2] & 0x3f) << 6) | (bytes[i + 3] & 0x3f)); i += k; }
    return out;
  };
  // mbrtowc and its family: C (NONE: byte b is wchar_t b) or UTF-8
  const mbrtowc = (p, pwc, s, len, ps, loc) => {
    if (!s) { if (ps) p.memory.fill(ps, 0, 8); return 0; }
    if (!utf8(p, loc)) { if (!len) return NEG2; const b = p.memory.byte(s); if (pwc) p.memory.writeU32(pwc, b); return b ? 1 : 0; }
    if (!len) return NEG2;
    const d = decode(p, s, len, ps); if (d.r === -1) return (setErrno(p, EILSEQ), NEG1); if (d.r === -2) return NEG2; if (pwc) p.memory.writeU32(pwc, d.w); return d.r;
  };
  lib.mbrtowc = (p, c) => mbrtowc(p, n(c, 0), n(c, 1), n(c, 2), n(c, 3) || staticState(p, 'mbrtowc'));
  lib.mbrtowc_l = (p, c) => mbrtowc(p, n(c, 0), n(c, 1), n(c, 2), n(c, 3) || staticState(p, 'mbrtowc'), c.x[4]);
  lib.mbrlen = (p, c) => mbrtowc(p, 0, n(c, 0), n(c, 1), n(c, 2) || staticState(p, 'mbrlen'));
  lib.mbrlen_l = (p, c) => mbrtowc(p, 0, n(c, 0), n(c, 1), n(c, 2) || staticState(p, 'mbrlen'), c.x[3]);
  // mbtowc / mblen (FreeBSD's): a NULL string resets their state and answers 0 (the encodings are stateless); an incomplete character is -1 with EILSEQ
  const mbtowc = (p, pwc, s, len, key, loc) => { const ps = staticState(p, key); if (!s) { p.memory.fill(ps, 0, 8); return 0; } const r = mbrtowc(p, pwc, s, len, ps, loc); if (r === NEG2) { p.memory.fill(ps, 0, 8); setErrno(p, EILSEQ); return NEG1; } return r; };
  lib.mbtowc = (p, c) => mbtowc(p, n(c, 0), n(c, 1), n(c, 2), 'mbtowc'); lib.mbtowc_l = (p, c) => mbtowc(p, n(c, 0), n(c, 1), n(c, 2), 'mbtowc', c.x[3]);
  lib.mblen = (p, c) => mbtowc(p, 0, n(c, 0), n(c, 1), 'mblen'); lib.mblen_l = (p, c) => mbtowc(p, 0, n(c, 0), n(c, 1), 'mblen', c.x[2]);
  const wcrtomb = (p, s, w, ps, loc) => {
    if (ps) p.memory.fill(ps, 0, 8);
    if (!s) return 1;   // the initial shift sequence: one NUL byte in either encoding
    if (!utf8(p, loc)) { if (w > 255) return (setErrno(p, EILSEQ), NEG1); p.memory.setByte(s, w); return 1; }
    const b = encode(w | 0); if (!b) return (setErrno(p, EILSEQ), NEG1); b.forEach((x, i) => p.memory.setByte(s + i, x)); return b.length;
  };
  lib.wcrtomb = (p, c) => wcrtomb(p, n(c, 0), u32(c, 1), n(c, 2)); lib.wcrtomb_l = (p, c) => wcrtomb(p, n(c, 0), u32(c, 1), n(c, 2), c.x[3]);
  lib.wctomb = (p, c) => (n(c, 0) ? wcrtomb(p, n(c, 0), u32(c, 1), 0) : 0); lib.wctomb_l = (p, c) => (n(c, 0) ? wcrtomb(p, n(c, 0), u32(c, 1), 0, c.x[2]) : 0);
  lib.btowc = (p, c) => { const b = s32(c, 0); return b < 0 || b > 255 || (utf8(p) && b > 0x7f) ? 0xffffffffn : b; };   // WEOF
  lib.btowc_l = (p, c) => { const b = s32(c, 0); return b < 0 || b > 255 || (utf8(p, c.x[1]) && b > 0x7f) ? 0xffffffffn : b; };
  lib.wctob = (p, c) => { const w = u32(c, 0); return w > (utf8(p) ? 0x7f : 255) ? NEG1 : w; }; lib.wctob_l = (p, c) => { const w = u32(c, 0); return w > (utf8(p, c.x[1]) ? 0x7f : 255) ? NEG1 : w; };
  lib.mbsinit = lib.mbsinit_l = (p, c) => (!n(c, 0) || p.memory.byte(n(c, 0)) === 0 ? 1 : 0);
  // the string forms (FreeBSD's): *src advances past what was converted, to NULL after the terminating NUL; a bad sequence stops at it with EILSEQ
  const mbsToWcs = (p, dst, srcPtr, nms, len, ps, loc) => {
    const mem = p.memory; let src = mem.readPtr(srcPtr), out = 0, left = nms;
    while (dst ? out < len : true) {
      if (left <= 0) break;
      const r = mbrtowc(p, dst ? dst + 4 * out : 0, src, Math.min(left, 4), ps, loc);
      if (r === NEG1) { if (dst) mem.writePtr(srcPtr, src); return NEG1; }
      if (r === NEG2) { src += Math.min(left, 4); left = 0; break; }
      if (r === 0) { if (dst) mem.writePtr(srcPtr, 0); return out; }
      src += Number(r); left -= Number(r); out++;
    }
    if (dst) mem.writePtr(srcPtr, src); return out;
  };
  lib.mbsnrtowcs = (p, c) => mbsToWcs(p, n(c, 0), n(c, 1), n(c, 2), n(c, 3), n(c, 4) || staticState(p, 'mbsnrtowcs'));
  lib.mbsnrtowcs_l = (p, c) => mbsToWcs(p, n(c, 0), n(c, 1), n(c, 2), n(c, 3), n(c, 4) || staticState(p, 'mbsnrtowcs'), c.x[5]);
  lib.mbsrtowcs = (p, c) => mbsToWcs(p, n(c, 0), n(c, 1), Infinity, n(c, 2), n(c, 3) || staticState(p, 'mbsrtowcs'));
  lib.mbsrtowcs_l = (p, c) => mbsToWcs(p, n(c, 0), n(c, 1), Infinity, n(c, 2), n(c, 3) || staticState(p, 'mbsrtowcs'), c.x[4]);
  const mbstowcs = (p, c, loc) => { const tmp = p.malloc(136); p.memory.fill(tmp, 0, 136); p.memory.writePtr(tmp, n(c, 1)); const r = mbsToWcs(p, n(c, 0), tmp, Infinity, n(c, 2), tmp + 8, loc); p.free(tmp); return r; };
  lib.mbstowcs = (p, c) => mbstowcs(p, c); lib.mbstowcs_l = (p, c) => mbstowcs(p, c, c.x[3]);
  const wcsToMbs = (p, dst, srcPtr, nwc, len, loc) => {
    const mem = p.memory; let src = mem.readPtr(srcPtr), out = 0, left = nwc; const u = utf8(p, loc);
    while (left-- > 0) {
      const w = mem.readU32(src), b = u ? encode(w | 0) : w > 255 ? null : [w];
      if (!b) { if (dst) mem.writePtr(srcPtr, src); setErrno(p, EILSEQ); return NEG1; }
      if (w === 0) { if (dst) { if (out >= len) break; mem.setByte(dst + out, 0); mem.writePtr(srcPtr, 0); } return out; }
      if (dst) { if (out + b.length > len) break; b.forEach((x, i) => mem.setByte(dst + out + i, x)); }
      out += b.length; src += 4;
    }
    if (dst) mem.writePtr(srcPtr, src); return out;
  };
  lib.wcsnrtombs = (p, c) => wcsToMbs(p, n(c, 0), n(c, 1), n(c, 2), n(c, 0) ? n(c, 3) : Infinity); lib.wcsnrtombs_l = (p, c) => wcsToMbs(p, n(c, 0), n(c, 1), n(c, 2), n(c, 0) ? n(c, 3) : Infinity, c.x[5]);
  lib.wcsrtombs = (p, c) => wcsToMbs(p, n(c, 0), n(c, 1), Infinity, n(c, 0) ? n(c, 2) : Infinity); lib.wcsrtombs_l = (p, c) => wcsToMbs(p, n(c, 0), n(c, 1), Infinity, n(c, 0) ? n(c, 2) : Infinity, c.x[4]);
  const wcstombs = (p, c, loc) => { const tmp = p.malloc(8); p.memory.writePtr(tmp, n(c, 1)); const r = wcsToMbs(p, n(c, 0), tmp, Infinity, n(c, 0) ? n(c, 2) : Infinity, loc); p.free(tmp); return r; };
  lib.wcstombs = (p, c) => wcstombs(p, c); lib.wcstombs_l = (p, c) => wcstombs(p, c, c.x[3]);
  // wcwidth / wcswidth: C: NUL 0, printable ASCII 1, else -1; UTF-8: macOS's table (libsystem/wcwidth-utf8.js)
  const widthUtf8 = w => { let lo = 0, hi = STARTS.length - 1; if (w >= STARTS[hi]) return WIDTHS[hi]; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (STARTS[mid] <= w) lo = mid; else hi = mid - 1; } return WIDTHS[lo]; };
  const width = (p, w, loc) => (utf8(p, loc) ? (w > 0x10ffff ? -1 : widthUtf8(w)) : w === 0 ? 0 : w >= 0x20 && w < 0x7f ? 1 : -1);
  lib.wcwidth = (p, c) => width(p, u32(c, 0)); lib.wcwidth_l = (p, c) => width(p, u32(c, 0), c.x[1]);
  const wcswidth = (p, c, loc) => { let total = 0; for (let i = 0; i < n(c, 1); i++) { const w = p.memory.readU32(n(c, 0) + 4 * i); if (!w) break; const k = width(p, w, loc); if (k < 0) return -1; total += k; } return total; };
  lib.wcswidth = (p, c) => wcswidth(p, c); lib.wcswidth_l = (p, c) => wcswidth(p, c, c.x[2]);
  // the kernel's ulock (address wait): UL_COMPARE_AND_WAIT (1), UL_UNFAIR_LOCK (2), UL_COMPARE_AND_WAIT64 (5); ULF_NO_ERRNO 0x01000000
  lib.__ulock_wait = lib.__ulock_wait2 = (p, c) => {
    const op = u32(c, 0), kind = op & 0xff, addr = n(c, 1), value = c.x[2], wide = kind === 5 || kind === 6, mem = p.memory;
    const read = () => wide ? mem.read64(addr) : BigInt(mem.readU32(addr));
    const want = wide ? value : value & 0xffffffffn; if (read() !== want) return 0;
    const us = Number(c.x[3]), t = p.threads.current, deadline = us ? (t.ulockDeadline ??= p.now() + us / 1000) : Infinity;
    const got = p.threads.wait(c, () => read() !== want || p.now() >= deadline, { what: () => `__ulock_wait on ${p.describe(addr)}`, deadline });
    if (got === BLOCKED) return BLOCKED; t.ulockDeadline = undefined;
    if (read() === want) return op & 0x01000000 ? BigInt.asUintN(64, -60n) : setErrno(p, E.TIMEDOUT);
    return 0;
  };
  lib.__ulock_wake = (p, c) => { p.threads.wake(); return 0; };
  lib.__chkstk_darwin = () => {};   // a stack probe: the green threads' stacks are mapped in full, so touching them is unneeded; preserves every register
}
