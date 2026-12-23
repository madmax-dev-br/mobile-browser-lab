// The scanf family of the lab's libSystem (C11 7.21.6.2, as Darwin's libc, which is FreeBSD's vfscanf): sscanf, vsscanf, fscanf, vfscanf, scanf, vscanf.
// Conversions d i o u x X p (integers, with the strtol/strtoul rules and width limits), a e f g A E F G (floating point, converted once from the exact
// decimal or hexadecimal text, as strtod; "inf", "infinity", "nan" and "nan(...)"), s c [ (strings and scan sets, with ranges), n and %%; the
// assignment-suppressing '*', field widths and the length modifiers hh h l ll q j z t L. Wide forms (%lc, %ls, %l[, %C, %S) store wchar_t from the locale's encoding (the wscanf family of libsystem/wide.js scans through them); the rest are not
// provided: they stop the run by name. As in FreeBSD, a number that ends in a part that cannot complete it ("0x", "1e+", a lone sign) is taken up to the
// last point where it was a number, and the rest is left in the input.
// Arguments: Apple arm64 passes every variadic argument in its own 8-byte stack slot; a va_list points to the next slot (format.js slots).
import { APKError } from '../engine/apk-error.js';
import { parseCFloat, roundBinary, BINARY32, BINARY64 } from '../engine/strtod.js';

const isSpace = ch => ch === 32 || (ch >= 9 && ch <= 13);
const digitValue = ch => ch >= 48 && ch <= 57 ? ch - 48 : (ch | 32) >= 97 && (ch | 32) <= 122 ? (ch | 32) - 87 : 99;

/** An input over bytes in memory (sscanf): get() -> byte or -1 at the NUL, unget(); `consumed` counts bytes taken. */
export function stringInput(mem, at) {
  let pos = at; const start = at;
  return { get() { const ch = mem.byte(pos); if (ch === 0) return -1; pos++; return ch; }, unget() { pos--; }, get consumed() { return pos - start; } };
}
/** An input over a stdio stream: getc() / ungetc(ch) of stdio.js; `consumed` counts bytes taken. */
export function streamInput(getc, ungetc) {
  let consumed = 0, last = -1;
  return { get() { const ch = getc(); if (ch >= 0) consumed++; last = ch; return ch; }, unget(ch = last) { if (ch >= 0) { ungetc(ch); consumed--; } }, get consumed() { return consumed; } };
}

/**
 * Runs `format` (Uint8Array, no NUL) over `input`, storing through pointers read from `args` ({ int() -> BigInt }) into `mem`. Returns the number of
 * assignments, or -1 (EOF) when the input ends before the first conversion.
 */
/** One character of a UTF-8 input (its code point; -1 at the end, -2 for a bad sequence, whose bytes are given back). */
export function utf8Char(take, back) {
  const b0 = take(); if (b0 < 0x80) return b0;
  const k = b0 >= 0xc2 && b0 <= 0xdf ? 1 : b0 >= 0xe0 && b0 <= 0xef ? 2 : b0 >= 0xf0 && b0 <= 0xf4 ? 3 : -1; if (k < 0) { back(b0); return -2; }
  let cp = b0 & (0x3f >> k); const got = [b0];
  for (let i = 0; i < k; i++) { const b = take(); if (b < 0 || (b & 0xc0) !== 0x80) { if (b >= 0) back(b); for (let j = got.length - 1; j >= 0; j--) back(got[j]); return -2; } got.push(b); cp = (cp << 6) | (b & 0x3f); }
  return cp;
}
export function scanC(format, input, args, mem, opts = {}) {
  let fi = 0, assigned = 0, converted = false;
  const fail = () => (converted ? assigned : -1);   // an input failure: EOF if nothing was converted yet
  // a stream's unget needs the character; a string's does not (it steps back)
  const take = () => input.get(), back = ch => { if (ch >= 0) input.unget(ch); };
  const skipSpace = () => { let ch; do ch = take(); while (ch >= 0 && isSpace(ch)); if (ch < 0) return false; back(ch); return true; };
  while (fi < format.length) {
    const f = format[fi];
    if (isSpace(f)) { while (fi < format.length && isSpace(format[fi])) fi++; let ch; do ch = take(); while (ch >= 0 && isSpace(ch)); back(ch); continue; }
    if (f !== 37) { const ch = take(); if (ch < 0) return fail(); if (ch !== f) { back(ch); return assigned; } fi++; continue; }
    fi++;
    if (format[fi] === 37) { fi++; if (!skipSpace()) return fail(); const ch = take(); if (ch !== 37) { back(ch); return assigned; } continue; }
    let suppress = false; if (format[fi] === 42) { suppress = true; fi++; }
    let width = 0; while (format[fi] >= 48 && format[fi] <= 57) width = width * 10 + format[fi++] - 48;
    let len = '';
    for (;;) { const m = String.fromCharCode(format[fi] ?? 0); if (m === 'h' || m === 'l') { len += m; fi++; } else if ('qjztL'.includes(m) && m !== '\0') { len += m; fi++; } else break; }
    const conv = String.fromCharCode(format[fi++] ?? 0);
    if (conv === '\0') return assigned;   // a format that ends inside a conversion
    const store = (value, size) => { const ptr = Number(args.int()); if (size === 1) mem.setByte(ptr, Number(BigInt.asUintN(8, value))); else mem.write(ptr, BigInt.asUintN(size * 8, value), size); };
    const intSize = () => len === 'hh' ? 1 : len === 'h' ? 2 : len === '' ? 4 : 8;   // l ll q j z t (and L, which FreeBSD also takes as long long)
    if (conv === 'n') { if (!suppress) store(BigInt(input.consumed), intSize()); continue; }
    if ((len === 'l' && (conv === 'c' || conv === 's' || conv === '[')) || conv === 'C' || conv === 'S') {   // wide: characters of the locale's encoding stored as wchar_t
      const readChar = opts.utf8 ? () => utf8Char(take, ch => input.unget(ch)) : take, kind = conv === 'C' ? 'c' : conv === 'S' ? 's' : conv;
      const store4 = (ptr, k, w) => mem.writeU32(ptr + 4 * k, w);
      if (kind === 'c') {
        const w = width || 1, ptr = suppress ? 0 : Number(args.int()); let k = 0;
        for (; k < w; k++) { const ch = readChar(); if (ch === -2) return converted ? assigned : -1; if (ch < 0) break; if (!suppress) store4(ptr, k, ch); }
        if (k === 0) return fail(); converted = true; if (!suppress) assigned++; continue;
      }
      let set = null, negate = false;
      if (kind === '[') {
        set = new Set(); if (format[fi] === 94) { negate = true; fi++; }
        const first = fi; while (fi < format.length && (format[fi] !== 93 || fi === first)) {
          const a = format[fi];
          if (format[fi + 1] === 45 && fi + 2 < format.length && format[fi + 2] !== 93 && format[fi + 2] >= a) { for (let x = a; x <= format[fi + 2]; x++) set.add(x); fi += 3; } else { set.add(a); fi++; }
        }
        if (fi >= format.length) return assigned; fi++;
      } else if (!skipSpace()) return fail();
      const ok = ch => kind === 's' ? !isSpace(ch) : set.has(ch) !== negate;
      const ptr = suppress ? 0 : Number(args.int()); let k = 0;
      for (; !width || k < width; k++) { const ch = readChar(); if (ch === -2) break; if (ch < 0) break; if (!ok(ch)) { if (opts.utf8) { const enc = new TextEncoder().encode(String.fromCodePoint(ch)); for (let j = enc.length - 1; j >= 0; j--) input.unget(enc[j]); } else back(ch); break; } if (!suppress) store4(ptr, k, ch); }
      if (k === 0) { if (kind === '[') { const ch = take(); if (ch < 0) return fail(); back(ch); return assigned; } return fail(); }
      if (!suppress) { store4(ptr, k, 0); assigned++; } converted = true; continue;
    }
    if (conv === 'c') {
      const w = width || 1; let k = 0; const ptr = suppress ? 0 : Number(args.int());
      for (; k < w; k++) { const ch = take(); if (ch < 0) break; if (!suppress) mem.setByte(ptr + k, ch); }
      if (k === 0) return fail();
      converted = true; if (!suppress) assigned++; continue;
    }
    if (conv === 's' || conv === '[') {
      let set = null, negate = false;
      if (conv === '[') {   // the scan set: ^ negates, a ] first is a member, a-b is a range (FreeBSD), - first or last is itself
        set = new Uint8Array(256); if (format[fi] === 94) { negate = true; fi++; }
        const first = fi; while (fi < format.length && (format[fi] !== 93 || fi === first)) {
          const a = format[fi];
          if (format[fi + 1] === 45 && fi + 2 < format.length && format[fi + 2] !== 93 && format[fi + 2] >= a) { for (let x = a; x <= format[fi + 2]; x++) set[x] = 1; fi += 3; }
          else { set[a] = 1; fi++; }
        }
        if (fi >= format.length) return assigned;   // no closing ]: the format is malformed (FreeBSD stops here)
        fi++;
      } else if (!skipSpace()) return fail();
      const ok = ch => conv === 's' ? !isSpace(ch) : (set[ch] === 1) !== negate;
      const ptr = suppress ? 0 : Number(args.int()); let k = 0;
      for (; !width || k < width; k++) { const ch = take(); if (ch < 0) break; if (!ok(ch)) { back(ch); break; } if (!suppress) mem.setByte(ptr + k, ch); }
      if (k === 0) { if (conv === '[') { const ch = take(); if (ch < 0) return fail(); back(ch); return assigned; } return fail(); }
      if (!suppress) { mem.setByte(ptr + k, 0); assigned++; } converted = true; continue;
    }
    if (!skipSpace()) return fail();
    const max = width || Infinity;
    if ('dioupxX'.includes(conv)) {
      let base = conv === 'd' || conv === 'u' ? 10 : conv === 'o' ? 8 : conv === 'i' ? 0 : 16;
      const text = []; let ch = take(), good = 0;   // good: the length of the longest prefix that is a number
      const push = c => { text.push(c); ch = take(); };
      if ((ch === 43 || ch === 45) && text.length < max) push(ch);
      if (ch === 48 && text.length < max) {
        push(ch); good = text.length;
        if ((base === 0 || base === 16) && (ch | 32) === 120 && text.length < max) { push(ch); base = 16; }
        else if (base === 0) base = 8;
      } else if (base === 0) base = 10;
      while (ch >= 0 && text.length < max && digitValue(ch) < base) { push(ch); good = text.length; }
      back(ch); for (let k = text.length - 1; k >= good; k--) input.unget(text[k]);   // give back what did not complete the number
      if (!good) return assigned;   // a matching failure
      const s = String.fromCharCode(...text.slice(0, good)), neg = s[0] === '-';
      let digits = s.replace(/^[+-]/, ''); if (base === 16) digits = digits.replace(/^0[xX]/, '');
      let v = 0n; for (const d of digits) v = v * BigInt(base) + BigInt(digitValue(d.charCodeAt(0)));
      // as FreeBSD: %d %i convert with strtoimax, the others with strtoumax (both saturate on overflow), then the value is narrowed to the argument's size
      const MAX = (1n << 63n) - 1n, UMAX = (1n << 64n) - 1n;
      if (conv === 'd' || conv === 'i') v = neg ? (v > MAX + 1n ? -(MAX + 1n) : -v) : (v > MAX ? MAX : v);
      else v = v > UMAX ? UMAX : neg ? -v : v;
      if (!suppress) store(v, conv === 'p' ? 8 : intSize());
      converted = true; if (!suppress) assigned++; continue;
    }
    if ('aefgAEFG'.includes(conv)) {
      // collect the longest run of characters a float could use (within the width), then take the longest prefix of it that is a number
      const text = []; let ch = take();
      while (ch >= 0 && text.length < max && /[0-9a-zA-Z.+\-()_]/.test(String.fromCharCode(ch))) {
        // a sign is part of the number only at the start or after an exponent letter
        if ((ch === 43 || ch === 45) && text.length && !/[eEpP]/.test(String.fromCharCode(text[text.length - 1]))) break;
        text.push(ch); ch = take();
      }
      back(ch);
      const parsed = parseCFloat(String.fromCharCode(...text)), good = parsed.length;
      for (let k = text.length - 1; k >= good; k--) input.unget(text[k]);
      if (!good) return assigned;
      if (!suppress) {
        const double = len === 'l' || len === 'L', fmt = double ? BINARY64 : BINARY32, { bits } = roundBinary(parsed, fmt), ptr = Number(args.int());
        if (double) mem.write(ptr, bits, 8); else mem.write(ptr, bits, 4);
        assigned++;
      }
      converted = true; continue;
    }
    throw new APKError(`scanf: the conversion %${conv} is not one C defines`, { kind: 'libsystem-scanf' });
  }
  return assigned;
}
