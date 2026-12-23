// printf formatting for the lab's libSystem, with Apple's arm64 variadic convention: every argument after the last named one is in its own 8-byte stack slot
// (integers of any size, pointers, doubles; float is promoted to double), starting at the caller's SP; a va_list is a plain pointer to the next slot.
// Floating-point conversions are exact (BigInt arithmetic over the double's bits, round-half-even as Apple's libc does in the default rounding mode).
import { APKError } from '../engine/apk-error.js';

/** Argument reader over consecutive 8-byte slots at `address`. */
export function slots(mem, address) {
  let at = Number(address);
  return { int() { const v = mem.read64(at); at += 8; return v; }, double() { const v = mem.float64(at); at += 8; return v; }, get address() { return at; } };
}
/** The variadic arguments of the call that is running (after `fixed` named arguments): they are on the stack, never in registers, on Apple arm64. */
export const varargs = cpu => slots(cpu.mem, cpu.sp);

const DIGITS = '0123456789abcdef';
function bigPow10(n) { return 10n ** BigInt(n); }
/** |x| as m * 2^e (m a BigInt), for finite x != 0. */
function decompose(x) {
  const dv = new DataView(new ArrayBuffer(8)); dv.setFloat64(0, x); const bits = dv.getBigUint64(0);
  const exp = Number((bits >> 52n) & 0x7ffn), frac = bits & 0xfffffffffffffn;
  return exp === 0 ? { m: frac, e: -1074 } : { m: frac | (1n << 52n), e: exp - 1075 };
}
/** round-half-even(num / den) for positive BigInts. */
function divRound(num, den) { const q = num / den, r = num % den, twice = 2n * r; if (twice > den || (twice === den && (q & 1n))) return q + 1n; return q; }
/** round(|x| * 10^p) as a BigInt (p may be negative). */
function scaled(x, p) {
  const { m, e } = decompose(x); let num = m, den = 1n;
  if (e >= 0) num <<= BigInt(e); else den <<= BigInt(-e);
  if (p >= 0) num *= bigPow10(p); else den *= bigPow10(-p);
  return divRound(num, den);
}
/** Fixed notation with `prec` fraction digits of |x|. */
export function fixedDigits(x, prec) {
  if (x === 0) return prec ? '0.' + '0'.repeat(prec) : '0';
  const s = scaled(x, prec).toString().padStart(prec + 1, '0');
  return prec ? s.slice(0, -prec) + '.' + s.slice(-prec) : s;
}
/** The decimal exponent of |x| exactly: the E with 10^E <= |x| < 10^(E+1), from the exact binary value (an estimate from log10 can be one off near a power of ten). */
function exactExp(x) {
  const { m, e } = decompose(x); let num = m, den = 1n;
  if (e >= 0) num <<= BigInt(e); else den <<= BigInt(-e);
  let E = Math.floor(Math.log10(Math.abs(x)));
  const atLeast = k => k >= 0 ? num >= den * bigPow10(k) : num * bigPow10(-k) >= den;   // |x| >= 10^k
  while (!atLeast(E)) E--;
  while (atLeast(E + 1)) E++;
  return E;
}
/** Scientific notation digits of |x| with `prec` fraction digits: { digits (prec + 1 of them), exp }. The exponent is that of the exact value; only a
 *  rounding that carries into a new digit (9.99... rounding up to 10.0...) moves it up by one. */
export function sciDigits(x, prec) {
  if (x === 0) return { digits: '0'.repeat(prec + 1), exp: 0 };
  let exp = exactExp(x); const s = scaled(x, prec - exp).toString();
  if (s.length === prec + 2) return { digits: s.slice(0, prec + 1), exp: exp + 1 };   // the carry: 10...0, one digit longer
  if (s.length !== prec + 1) throw new APKError(`printf: could not place the decimal exponent of ${x}`, { kind: 'libsystem-printf' });
  return { digits: s, exp };
}
function expPart(exp, upper) { return (upper ? 'E' : 'e') + (exp < 0 ? '-' : '+') + String(Math.abs(exp)).padStart(2, '0'); }
function hexFloat(x, prec, upper) {
  if (x === 0) return (upper ? '0X0' : '0x0') + (prec > 0 ? '.' + '0'.repeat(prec) : '') + (upper ? 'P+0' : 'p+0');
  let { m, e } = decompose(x);
  while (m < (1n << 52n)) { m <<= 1n; e--; }   // normalize subnormals: 1.xxx
  let frac = m & ((1n << 52n) - 1n), exp = e + 52, digits;
  if (prec === undefined) { digits = frac.toString(16).padStart(13, '0').replace(/0+$/, ''); }
  else {
    // Apple's libc (measured on macOS arm64, the same libc as iOS): the value is cut after `prec` hex digits and rounded up only when the first dropped digit
    // is 9..f (8 rounds down, whatever follows); a carry out of the leading 1 gives 0x2.000 (not renormalized)
    const all = frac.toString(16).padStart(13, '0'); let lead = 1n;
    if (prec < 13) { let kept = prec ? BigInt('0x' + all.slice(0, prec)) : 0n; if (parseInt(all[prec], 16) >= 9) { kept++; if (kept >> BigInt(4 * prec)) { lead = 2n; kept = 0n; } } digits = prec ? kept.toString(16).padStart(prec, '0') : ''; }
    else digits = all.padEnd(prec, '0');
    const s = (upper ? '0X' : '0x') + lead.toString() + (digits ? '.' + digits : '') + (upper ? 'P' : 'p') + (exp < 0 ? '-' : '+') + Math.abs(exp);
    return upper ? s.toUpperCase().replace('0X', '0X') : s;
  }
  const s = '0x1' + (digits ? '.' + digits : '') + 'p' + (exp < 0 ? '-' : '+') + Math.abs(exp);
  return upper ? s.toUpperCase() : s;
}
/** One floating-point conversion (f F e E g G a A) of `x`, without the sign or the padding: { body, negative }. */
export function formatFloat(x, conv, prec, alt) {
  const negative = x < 0 || Object.is(x, -0), upper = conv === conv.toUpperCase(), lower = conv.toLowerCase();
  if (!Number.isFinite(x)) return { body: Number.isNaN(x) ? (upper ? 'NAN' : 'nan') : (upper ? 'INF' : 'inf'), negative: Number.isNaN(x) ? false : negative };
  const a = Math.abs(x);
  if (lower === 'a') return { body: hexFloat(a, prec, upper), negative };
  if (prec === undefined) prec = 6;
  if (lower === 'f') { let s = fixedDigits(a, prec); if (alt && prec === 0) s += '.'; return { body: s, negative }; }
  if (lower === 'e') { const { digits, exp } = sciDigits(a, prec); return { body: digits[0] + (prec || alt ? '.' : '') + digits.slice(1) + expPart(exp, upper), negative }; }
  // %g: precision P (0 means 1); the exponent X of the %e form decides
  const P = prec === 0 ? 1 : prec, { exp: X } = sciDigits(a, P - 1);
  let body;
  if (P > X && X >= -4) { body = fixedDigits(a, P - 1 - X); if (alt && !body.includes('.')) body += '.'; }
  else { const { digits, exp } = sciDigits(a, P - 1); body = digits[0] + (P - 1 || alt ? '.' : '') + digits.slice(1) + '\u0000' + expPart(exp, upper); }
  if (!alt) { const [mant, ex = ''] = body.split('\u0000'); body = (mant.includes('.') ? mant.replace(/0+$/, '').replace(/\.$/, '') : mant) + ex; }
  else body = body.replace('\u0000', '');
  return { body, negative };
}

/**
 * Formats a C format string. `format` is the bytes of the format (Uint8Array), `args` an argument reader ({ int() -> BigInt, double() -> Number }),
 * `readString(address, max)` the bytes of a C string. Returns a Latin-1 string (one char per output byte). `%n` stores through `storeCount(address, count, size)`.
 */
// a wide character the C locale's encoding cannot represent (%lc / %ls of a value above 0xff): printf fails with EILSEQ, as Apple's does in the C locale
export class EncodingError extends Error { constructor(cp) { super(`printf: wide character U+${cp.toString(16).toUpperCase().padStart(4, '0')} has no encoding in the C locale (EILSEQ)`); this.errno = 92; } }
// `wide`: how %lc / %ls become bytes: 'c' (the C locale's NONE encoding: one byte per character, EILSEQ above 0xff) or 'utf8' (os_log's text)
export function formatC(format, args, { readString, readWide = null, storeCount = null, wide = 'c' } = {}) {
  const encode = cp => { if (wide === 'utf8') return utf8Latin(cp); if (wide === 'raw') return String.fromCodePoint(cp);   // 'raw': the character itself (the wide printf family in the C locale, libsystem/wide.js)
    if (cp > 0xff) throw new EncodingError(cp); return String.fromCharCode(cp); };
  let out = '';
  for (let i = 0; i < format.length; i++) {
    const ch = format[i];
    if (ch !== 37) { out += String.fromCharCode(ch); continue; }
    i++;
    if (format[i] === 37) { out += '%'; continue; }
    // positional arguments (%1$d) are not implemented: they fail by name
    { let j = i; while (format[j] >= 48 && format[j] <= 57) j++; if (format[j] === 36 && j > i) throw new APKError('printf: positional arguments (%n$) are not implemented', { kind: 'libsystem-printf' }); }
    let left = false, plus = false, space = false, alt = false, zero = false;
    for (;; i++) { const f = format[i]; if (f === 45) left = true; else if (f === 43) plus = true; else if (f === 32) space = true; else if (f === 35) alt = true; else if (f === 48) zero = true; else if (f === 39) { /* grouping: none in the C locale */ } else break; }
    let width = 0, prec;
    if (format[i] === 42) { width = Number(BigInt.asIntN(32, args.int())); if (width < 0) { left = true; width = -width; } i++; }
    else while (format[i] >= 48 && format[i] <= 57) width = width * 10 + format[i++] - 48;
    if (format[i] === 46) {
      i++; prec = 0;
      if (format[i] === 42) { prec = Number(BigInt.asIntN(32, args.int())); if (prec < 0) prec = undefined; i++; }
      else while (format[i] >= 48 && format[i] <= 57) prec = prec * 10 + format[i++] - 48;
    }
    let len = '';
    for (;;) { const c = String.fromCharCode(format[i]); if ('hlLqjzt'.includes(c)) { len += c; i++; } else break; }
    const conv = String.fromCharCode(format[i]);
    if (i >= format.length) break;
    const bits = len === 'hh' ? 8 : len === 'h' ? 16 : len === '' ? 32 : 64;
    let body = '', sign = '', prefix = '', numeric = false;
    switch (conv) {
      case 'd': case 'i': {
        const v = BigInt.asIntN(bits, args.int()); numeric = true;
        sign = v < 0n ? '-' : plus ? '+' : space ? ' ' : ''; body = (v < 0n ? -v : v).toString();
        if (prec !== undefined) { body = prec === 0 && v === 0n ? '' : body.padStart(prec, '0'); }
        break;
      }
      case 'u': case 'o': case 'x': case 'X': case 'U': case 'O': case 'D': {
        const b = conv === 'U' || conv === 'O' || conv === 'D' ? 64 : bits;
        if (conv === 'D') { const v = BigInt.asIntN(64, args.int()); sign = v < 0n ? '-' : plus ? '+' : space ? ' ' : ''; body = (v < 0n ? -v : v).toString(); numeric = true; break; }
        const v = BigInt.asUintN(b, args.int()); numeric = true;
        const radix = conv === 'o' || conv === 'O' ? 8 : conv === 'x' || conv === 'X' ? 16 : 10;
        body = v.toString(radix); if (conv === 'X') body = body.toUpperCase();
        if (prec !== undefined) body = prec === 0 && v === 0n ? '' : body.padStart(prec, '0');
        if (alt && radix === 16 && v !== 0n) prefix = conv === 'X' ? '0X' : '0x';
        if (alt && radix === 8 && body[0] !== '0') body = '0' + body;
        break;
      }
      case 'p': { const v = BigInt.asUintN(64, args.int()); prefix = '0x'; body = v.toString(16); numeric = true; if (prec !== undefined) body = body.padStart(prec, '0'); break; }
      case 'c': case 'C': {
        if (len === 'l' || conv === 'C') { const cp = Number(args.int() & 0xffffffffn); body = encode(cp); }
        else body = String.fromCharCode(Number(args.int() & 0xffn));
        break;
      }
      case 's': case 'S': {
        const ptr = Number(args.int());
        if (len === 'l' || conv === 'S') { if (!ptr) body = '(null)'; else { let s = ''; for (const cp of readWide(ptr, prec)) s += encode(cp); body = s; } }
        else if (!ptr) body = prec !== undefined ? '(null)'.slice(0, prec) : '(null)';
        else { const bytes = readString(ptr, prec); let s = ''; for (let k = 0; k < bytes.length; k++) s += String.fromCharCode(bytes[k]); body = s; }
        break;
      }
      case 'f': case 'F': case 'e': case 'E': case 'g': case 'G': case 'a': case 'A': {
        const value = args.double(), r = formatFloat(value, conv, prec, alt); numeric = Number.isFinite(value);
        sign = r.negative ? '-' : plus ? '+' : space ? ' ' : ''; body = r.body;
        if ((conv === 'a' || conv === 'A') && body.startsWith('0')) { prefix = body.slice(0, 2); body = body.slice(2); }
        prec = undefined;   // the precision is in the body already (zero padding still applies)
        break;
      }
      case 'n': { const at = Number(args.int()); storeCount?.(at, out.length, bits === 32 ? 4 : bits / 8); continue; }
      default: throw new APKError(`printf: conversion %${len}${conv} is not implemented`, { kind: 'libsystem-printf' });
    }
    const total = sign.length + prefix.length + body.length;
    if (total >= width) out += sign + prefix + body;
    else if (left) out += sign + prefix + body + ' '.repeat(width - total);
    else if (zero && numeric && prec === undefined) out += sign + prefix + '0'.repeat(width - total) + body;
    else out += ' '.repeat(width - total) + sign + prefix + body;
  }
  return out;
}
function utf8Latin(cp) { const bytes = new TextEncoder().encode(String.fromCodePoint(cp)); let s = ''; for (const b of bytes) s += String.fromCharCode(b); return s; }
export function latinToBytes(s) { const out = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i); return out; }
