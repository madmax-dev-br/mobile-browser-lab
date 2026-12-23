import { runtimeStateMap } from './runtime-state.js?v=c69b9d5d6e0e';
import { procFdFile } from './libcore-io-native.js?v=c69b9d5d6e0e';
import { processCpuMs } from './process-memory.js?v=c69b9d5d6e0e';
import { gcRoot } from './heap-gc.js?v=c69b9d5d6e0e';
import { Invoke } from './interpreter.js?v=c69b9d5d6e0e';
import { APKError } from './apk-error.js?v=c69b9d5d6e0e';
import { createHostRegistry, doubleBits, floatBits, bitsFloat, bitsDouble as bitsDoubleLocal } from './host-contract.js?v=c69b9d5d6e0e';

// Process-level Android services needed by production apps' startup paths (StrictMode, telephony math, ...).
// Each entry is a contract reimplementation of the named AOSP method (android-13.0.0_r1 sources noted inline) over
// the browser VM's single virtual process. Nothing here pretends an effect happened: where the browser VM cannot
// observe a behavior (e.g. StrictMode violation detection) the policy is *stored* with Android semantics and the
// absence of detection is documented, never reported as detected/enforced.

const STRING_T = 'Ljava/lang/String;';
export function createSystemServicesHost(platform) {
  const registry = createHostRegistry(), { def } = registry, PARENTS = registry.parents;
  // ---- android.telephony.cdma.CdmaCellLocation (android-13.0.0_r1) ----------------------------------------------
  const CDMA = 'Landroid/telephony/cdma/CdmaCellLocation;';
  PARENTS.set(CDMA, 'Landroid/telephony/CellLocation;');
  def(CDMA, 'convertQuartSecToDecDegrees', '(I)D', (runtime, _m, [quartSec]) => {
    // if (Double.isNaN(quartSec) || quartSec < -2592000 || quartSec > 2592000) throw IAE("Invalid coordiante value:" + quartSec);
    if (quartSec < -2592000 || quartSec > 2592000) runtime.throwJava('Ljava/lang/IllegalArgumentException;', 'Invalid coordiante value:' + quartSec);
    return doubleBits(quartSec / (3600 * 4));
  }, { static: true });

  // android.os.Build / Build.VERSION: src/build-host.js, from the device identity's system properties (src/device-identity.js).

  // ---- Byte/Short/Long string parsing (java.lang.Long.parseLong semantics: optional sign, digits of the radix, range check; Integer.parseInt is a VM bridge) ----
  const parseWhole = (r, value, radix, min, max, withRadix) => {
    const fail = () => r.throwJava('Ljava/lang/NumberFormatException;', value === null ? 'Cannot parse null string: null' : `For input string: "${r.stringCharacters(value)}"${withRadix && radix !== 10 ? ` under radix ${radix}` : ''}`);
    if (value === null) fail();
    if (radix < 2 || radix > 36) r.throwJava('Ljava/lang/NumberFormatException;', `radix ${radix} ${radix < 2 ? 'less than Character.MIN_RADIX' : 'greater than Character.MAX_RADIX'}`);
    const text = r.stringCharacters(value), m = /^([+-]?)([0-9a-zA-Z]+)$/.exec(text); if (!m) fail();
    let n = 0n; for (const ch of m[2].toLowerCase()) { const d = parseInt(ch, 36); if (d >= radix) fail(); n = n * BigInt(radix) + BigInt(d); }
    if (m[1] === '-') n = -n;
    if (n < min || n > max) { if (max < 2n ** 31n) r.throwJava('Ljava/lang/NumberFormatException;', `Value out of range. Value:"${text}" Radix:${radix}`); fail(); }
    return n;
  };
  for (const [owner, name, ret, min, max] of [['Ljava/lang/Byte;', 'parseByte', 'B', -128n, 127n], ['Ljava/lang/Short;', 'parseShort', 'S', -32768n, 32767n], ['Ljava/lang/Long;', 'parseLong', 'J', -(2n ** 63n), 2n ** 63n - 1n]]) {
    const wrap = n => ret === 'J' ? n : Number(n);
    def(owner, name, `(Ljava/lang/String;)${ret}`, (r, _m, [v]) => wrap(parseWhole(r, v, 10, min, max, false)), { static: true });
    def(owner, name, `(Ljava/lang/String;I)${ret}`, (r, _m, [v, radix]) => wrap(parseWhole(r, v, radix, min, max, true)), { static: true });
  }

  // ---- java.lang.Math additions (the VM bridge covers the common subset; doubles travel as IEEE bits) ----------------------------------------------
  const MATH = 'Ljava/lang/Math;', dnum = bits => bitsDoubleLocal(bits);
  const unary = { tan: Math.tan, atan: Math.atan, asin: Math.asin, acos: Math.acos, log10: Math.log10, cbrt: Math.cbrt, toRadians: x => x / 180 * Math.PI, toDegrees: x => x * 180 / Math.PI };
  for (const [name, fn] of Object.entries(unary)) def(MATH, name, '(D)D', (_r, _m, [x]) => doubleBits(fn(dnum(x))), { static: true });
  def(MATH, 'atan2', '(DD)D', (_r, _m, [y, x]) => doubleBits(Math.atan2(dnum(y), dnum(x))), { static: true });
  def(MATH, 'randomLongInternal', '()J', () => { const words = new BigUint64Array(1); globalThis.crypto.getRandomValues(words); return BigInt.asIntN(64, words[0]); }, { static: true });   // libcore's Math.randomLongInternal(): the 64 random bits behind Math.random() and File.createTempFile
  def(MATH, 'random', '()D', () => doubleBits(Math.random()), { static: true }); // Math.random() seeds from the platform entropy, like java.util.Random's default seed
  const exact = (r, big, min, max, value) => { if (value < min || value > max) r.throwJava('Ljava/lang/ArithmeticException;', big ? 'long overflow' : 'integer overflow'); return big ? value : Number(value); };
  for (const [suffix, bigType, min, max] of [['I', false, -(2n ** 31n), 2n ** 31n - 1n], ['J', true, -(2n ** 63n), 2n ** 63n - 1n]]) {
    const sig = (n) => `(${suffix.repeat(n)})${suffix}`, B = v => BigInt(v);
    def(MATH, 'addExact', sig(2), (r, _m, [a, b]) => exact(r, bigType, min, max, B(a) + B(b)), { static: true });
    def(MATH, 'subtractExact', sig(2), (r, _m, [a, b]) => exact(r, bigType, min, max, B(a) - B(b)), { static: true });
    def(MATH, 'multiplyExact', sig(2), (r, _m, [a, b]) => exact(r, bigType, min, max, B(a) * B(b)), { static: true });
    def(MATH, 'negateExact', sig(1), (r, _m, [a]) => exact(r, bigType, min, max, -B(a)), { static: true });
    def(MATH, 'incrementExact', sig(1), (r, _m, [a]) => exact(r, bigType, min, max, B(a) + 1n), { static: true });
    def(MATH, 'decrementExact', sig(1), (r, _m, [a]) => exact(r, bigType, min, max, B(a) - 1n), { static: true });
    const floorDiv = (r, a, b) => { a = B(a); b = B(b); if (b === 0n) r.throwJava('Ljava/lang/ArithmeticException;', '/ by zero'); let q = a / b; if ((a % b !== 0n) && ((a < 0n) !== (b < 0n))) q -= 1n; return bigType ? BigInt.asIntN(64, q) : Number(BigInt.asIntN(32, q)); };
    def(MATH, 'floorDiv', sig(2), (r, _m, [a, b]) => floorDiv(r, a, b), { static: true });
    def(MATH, 'floorMod', sig(2), (r, _m, [a, b]) => { const q = B(floorDiv(r, a, b)), m = B(a) - q * B(b); return bigType ? m : Number(m); }, { static: true });
  }
  def(MATH, 'toIntExact', '(J)I', (r, _m, [v]) => exact(r, false, -(2n ** 31n), 2n ** 31n - 1n, BigInt(v)), { static: true });

  // ---- android.util.Base64 (frameworks/base/core/java/android/util/Base64.java) ---------------------------------------------------------------------
  const B64 = 'Landroid/util/Base64;', std = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/', urlSafe = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  for (const [name, value] of Object.entries({ DEFAULT: 0, NO_PADDING: 1, NO_WRAP: 2, CRLF: 4, URL_SAFE: 8, NO_CLOSE: 16 })) registry.staticField(B64, name, 'I', () => value);
  const checkRange = (r, array, offset, length) => { if (offset < 0 || length < 0 || offset + length > array.length) r.throwJava('Ljava/lang/IllegalArgumentException;', 'bad base-64'); };
  const b64encode = (bytes, flags) => {
    const alphabet = flags & 8 ? urlSafe : std; let out = '';
    for (let i = 0; i < bytes.length; i += 3) {
      const a = bytes[i], b = bytes[i + 1], c = bytes[i + 2], n = (a << 16) | ((b ?? 0) << 8) | (c ?? 0);
      out += alphabet[n >> 18 & 63] + alphabet[n >> 12 & 63] + (b === undefined ? (flags & 1 ? '' : '=') : alphabet[n >> 6 & 63]) + (c === undefined ? (flags & 1 ? '' : '=') : alphabet[n & 63]);
    }
    if (!(flags & 2)) { const eol = flags & 4 ? '\r\n' : '\n', lines = out.match(/.{1,76}/g) ?? []; out = lines.length ? lines.join(eol) + (bytes.length ? eol : '') : ''; }
    return out;
  };
  // android.util.Base64.Decoder (android-13.0.0_r1), ported state by state. NOT a strict decoder: every byte that is not in the alphabet (and not '=') is SKIPPED, not rejected -- '-', '_' in a standard
  // stream, spaces, tabs, line breaks, header text, any byte >= 0x80. "bad base-64" comes only from the state machine: a character after the padding, a lone final symbol (state 1), or a half-finished
  // padding (state 4). Missing padding is accepted. URL_SAFE swaps '+' '/' for '-' '_' (the other pair is then skipped).
  const DECODE = new Int8Array(256).fill(-1), DECODE_WEBSAFE = new Int8Array(256).fill(-1);
  for (let i = 0; i < 64; i++) { DECODE[std.charCodeAt(i)] = i; DECODE_WEBSAFE[urlSafe.charCodeAt(i)] = i; }
  DECODE[61] = -2; DECODE_WEBSAFE[61] = -2;
  const b64decodeBytes = (r, input, flags) => {
    const alphabet = flags & 8 ? DECODE_WEBSAFE : DECODE, output = [];
    let state = 0, value = 0;
    for (let p = 0; p < input.length; p++) {
      const d = alphabet[input[p] & 255];
      switch (state) {
        case 0: if (d >= 0) { value = d; state = 1; } else if (d !== -1) return r.throwJava('Ljava/lang/IllegalArgumentException;', 'bad base-64'); break;
        case 1: if (d >= 0) { value = (value << 6) | d; state = 2; } else if (d !== -1) return r.throwJava('Ljava/lang/IllegalArgumentException;', 'bad base-64'); break;
        case 2: if (d >= 0) { value = (value << 6) | d; state = 3; } else if (d === -2) { output.push((value >> 4) & 255); state = 4; } else if (d !== -1) return r.throwJava('Ljava/lang/IllegalArgumentException;', 'bad base-64'); break;
        case 3: if (d >= 0) { value = (value << 6) | d; output.push((value >> 16) & 255, (value >> 8) & 255, value & 255); state = 0; } else if (d === -2) { output.push((value >> 10) & 255, (value >> 2) & 255); state = 5; } else if (d !== -1) return r.throwJava('Ljava/lang/IllegalArgumentException;', 'bad base-64'); break;
        case 4: if (d === -2) state = 5; else if (d !== -1) return r.throwJava('Ljava/lang/IllegalArgumentException;', 'bad base-64'); break;
        default: if (d !== -1) return r.throwJava('Ljava/lang/IllegalArgumentException;', 'bad base-64');   // state 5: only skipped bytes may follow the padding
      }
    }
    switch (state) {   // finish
      case 1: case 4: return r.throwJava('Ljava/lang/IllegalArgumentException;', 'bad base-64');
      case 2: output.push((value >> 4) & 255); break;
      case 3: output.push((value >> 10) & 255, (value >> 2) & 255); break;
      default: break;
    }
    return Int8Array.from(output, v => (v << 24) >> 24);
  };
  const b64decode = (r, text, flags) => b64decodeBytes(r, new TextEncoder().encode(text), flags);   // String.getBytes(): UTF-8
  const toUnsigned = (r, ref, offset, length) => { const a = r.array(ref).elements; checkRange(r, a, offset, length); return a.slice(offset, offset + length).map(v => v & 255); };
  const bytesArray = (r, signed) => { const array = r.newArray('[B', signed.length); r.array(array).elements = Array.from(signed); return array; };
  def(B64, 'encodeToString', '([BI)Ljava/lang/String;', (r, _m, [a, flags]) => b64encode(toUnsigned(r, a, 0, r.array(a).elements.length), flags), { static: true });
  def(B64, 'encodeToString', '([BIII)Ljava/lang/String;', (r, _m, [a, o, l, flags]) => b64encode(toUnsigned(r, a, o, l), flags), { static: true });
  def(B64, 'encode', '([BI)[B', (r, _m, [a, flags]) => bytesArray(r, new TextEncoder().encode(b64encode(toUnsigned(r, a, 0, r.array(a).elements.length), flags))), { static: true });
  def(B64, 'encode', '([BIII)[B', (r, _m, [a, o, l, flags]) => bytesArray(r, new TextEncoder().encode(b64encode(toUnsigned(r, a, o, l), flags))), { static: true });
  def(B64, 'decode', '(Ljava/lang/String;I)[B', (r, _m, [s2, flags]) => bytesArray(r, b64decode(r, r.stringCharacters(s2), flags)), { static: true });
  // android.util.Base64OutputStream: written bytes are encoded (or decoded) with Base64's flags and reach the wrapped stream by close(),
  // which also closes it unless NO_CLOSE (16) is set. The output equals Base64.encode(all bytes, flags), as AOSP's incremental coder produces.
  const B64OS = 'Landroid/util/Base64OutputStream;', OUTPUT_STREAM = 'Ljava/io/OutputStream;', FILTER_OUT = 'Ljava/io/FilterOutputStream;';
  registry.type(B64OS, FILTER_OUT, [], { allocatable: true });
  const b64state = (r, self) => r.object(self).base64Stream ?? r.throwJava('Ljava/lang/IllegalStateException;', 'Base64OutputStream used before construction');
  const b64init = (r, self, out, flags, encode) => { r.storeField(r.object(self).fields, `${FILTER_OUT}->out:${OUTPUT_STREAM}`, out); r.object(self).base64Stream = { out, flags, encode, buffer: [], closed: false }; };
  def(B64OS, '<init>', `(${OUTPUT_STREAM}I)V`, (r, _m, [self, out, flags]) => b64init(r, self, out, flags, true));
  def(B64OS, '<init>', `(${OUTPUT_STREAM}IZ)V`, (r, _m, [self, out, flags, encode]) => b64init(r, self, out, flags, !!encode));
  def(B64OS, 'write', '(I)V', (r, _m, [self, value]) => { b64state(r, self).buffer.push(value & 255); });
  def(B64OS, 'write', '([BII)V', (r, _m, [self, array, offset, length]) => { const state = b64state(r, self); for (const v of toUnsigned(r, array, offset, length)) state.buffer.push(v); });
  def(B64OS, 'write', '([B)V', (r, _m, [self, array]) => { const state = b64state(r, self); for (const v of toUnsigned(r, array, 0, r.array(array).elements.length)) state.buffer.push(v); });
  def(B64OS, 'close', '()V', (r, _m, [self]) => {
    const state = b64state(r, self); if (state.closed) return; state.closed = true;
    const output = state.encode ? new TextEncoder().encode(b64encode(state.buffer, state.flags)) : Uint8Array.from(b64decodeBytes(r, state.buffer, state.flags), v => v & 255);
    const array = bytesArray(r, Int8Array.from(output, v => (v << 24) >> 24)), stream = (name, parameters, args2) => r.dispatch({ owner: OUTPUT_STREAM, name, parameters, result: 'V', signature: `(${parameters.join('')})V` }, args2, 'virtual');
    stream('write', ['[B', 'I', 'I'], [state.out, array, 0, output.length]);
    if (state.flags & 16) stream('flush', [], [state.out]); else stream('close', [], [state.out]);
  });
  def(B64, 'decode', '([BI)[B', (r, _m, [a, flags]) => bytesArray(r, b64decodeBytes(r, toUnsigned(r, a, 0, r.array(a).elements.length), flags)), { static: true });
  def(B64, 'decode', '([BIII)[B', (r, _m, [a, o, l, flags]) => bytesArray(r, b64decodeBytes(r, toUnsigned(r, a, o, l), flags)), { static: true });

  // ---- String regex helpers = Pattern.compile(regex).matcher(this)... (java.lang.String: replaceAll, replaceFirst, matches) -----------------------------------
  const PATTERN = 'Ljava/util/regex/Pattern;', MATCHER = 'Ljava/util/regex/Matcher;', CS = 'Ljava/lang/CharSequence;';
  const matcherOf = (r, self, regex) => { const pattern = r.dispatch({ owner: PATTERN, name: 'compile', parameters: ['Ljava/lang/String;'], result: PATTERN, signature: `(Ljava/lang/String;)${PATTERN}` }, [regex], 'static'); return r.dispatch({ owner: PATTERN, name: 'matcher', parameters: [CS], result: MATCHER, signature: `(${CS})${MATCHER}` }, [pattern, self], 'virtual'); };
  const viaMatcher = (name, extra) => (r, _m, [self, regex, replacement]) => r.dispatch({ owner: MATCHER, name: extra ?? name, parameters: extra === undefined && name === 'matches' ? [] : ['Ljava/lang/String;'], result: name === 'matches' ? 'Z' : 'Ljava/lang/String;', signature: name === 'matches' ? '()Z' : '(Ljava/lang/String;)Ljava/lang/String;' }, name === 'matches' ? [matcherOf(r, self, regex)] : [matcherOf(r, self, regex), replacement], 'virtual');
  def('Ljava/lang/String;', 'replaceAll', '(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;', viaMatcher('replaceAll'));
  def('Ljava/lang/String;', 'replaceFirst', '(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;', viaMatcher('replaceFirst'));
  def('Ljava/lang/String;', 'matches', '(Ljava/lang/String;)Z', (r, m, [self, regex]) => viaMatcher('matches')(r, m, [self, regex]));

  // ---- Throwable additions: the VM keeps no Java frame list, so stack traces are empty (documented gap); suppressed exceptions are tracked ---------------
  const THROWABLE = 'Ljava/lang/Throwable;', STE = 'Ljava/lang/StackTraceElement;';
  registry.type(STE, 'Ljava/lang/Object;', [], { allocatable: true });
  def(THROWABLE, 'getLocalizedMessage', '()Ljava/lang/String;', (r, _m, [self]) => r.dispatch({ owner: THROWABLE, name: 'getMessage', parameters: [], result: 'Ljava/lang/String;', signature: '()Ljava/lang/String;' }, [self], 'virtual'));
  const dotted = type => type.replace(/\$\$ldr\d+;$/, ';').slice(1, -1).replace(/\//g, '.');   // a companion's class is named without its loader alias
  const traceElements = (r, self) => {
    const o = r.object(self); if (o.stackElements) return o.stackElements;
    return o.stackElements = (o.stack ?? []).map(method => { const e = r.makeObject(STE); r.object(e).ste = { cls: dotted(method.owner), method: method.name, file: null, line: -1 }; return e; });
  };
  def(THROWABLE, 'getStackTrace', `()[${STE}`, (r, _m, [self]) => { const list = traceElements(r, self), array = r.newArray(`[${STE}`, list.length); r.array(array).elements = list.slice(); return array; });
  def(THROWABLE, 'setStackTrace', `([${STE})V`, (r, _m, [self, array]) => { if (array === null) r.throwJava('Ljava/lang/NullPointerException;', 'stackTrace == null'); r.object(self).stackElements = r.array(array).elements.slice(); });
  def(THROWABLE, 'fillInStackTrace', `()${THROWABLE}`, (r, _m, [self]) => { const o = r.object(self); o.stack = r.captureStack(); o.stackElements = undefined; return self; });
  def(STE, 'getClassName', '()Ljava/lang/String;', (r, _m, [self]) => r.object(self).ste.cls); def(STE, 'getMethodName', '()Ljava/lang/String;', (r, _m, [self]) => r.object(self).ste.method);
  def(STE, 'getFileName', '()Ljava/lang/String;', (r, _m, [self]) => r.object(self).ste.file); def(STE, 'getLineNumber', '()I', (r, _m, [self]) => r.object(self).ste.line);
  def(STE, 'isNativeMethod', '()Z', () => 0);
  // new StackTraceElement(declaringClass, methodName, fileName, lineNumber): the only public constructor on Android; the first two arguments must not be null (libcore message "Declaring class is null").
  def(STE, '<init>', '(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;I)V', (r, _m, [self, cls, method, file, line]) => {
    if (cls === null) r.throwJava('Ljava/lang/NullPointerException;', 'Declaring class is null');
    if (method === null) r.throwJava('Ljava/lang/NullPointerException;', 'Method name is null');
    r.object(self).ste = { cls: r.stringCharacters(cls), method: r.stringCharacters(method), file: file === null ? null : r.stringCharacters(file), line };
  });
  const steText = e => `${e.cls}.${e.method}(${e.file ? e.file + (e.line >= 0 ? ':' + e.line : '') : 'Unknown Source'})`;
  def(STE, 'toString', '()Ljava/lang/String;', (r, _m, [self]) => steText(r.object(self).ste));
  /** The lines printStackTrace writes: "Type: message", the frames, then "Caused by:" sections. */
  const traceLines = (r, self) => {
    const lines = [], seen = new Set(); let current = self, prefix = '';
    while (current && !seen.has(current.ref)) {
      seen.add(current.ref); const o = r.object(current);
      lines.push(prefix + dotted(o.type) + (o.message !== null && o.message !== undefined ? ': ' + o.message : ''));
      for (const e of traceElements(r, current)) lines.push('\tat ' + steText(r.object(e).ste));
      current = o.cause ?? null; prefix = 'Caused by: ';
    }
    return lines;
  };
  platform.throwableTraceLines = traceLines;   // used by src/concurrency-host.js to give logcat the full text of a fatal exception
  def(THROWABLE, 'printStackTrace', '()V', (r, _m, [self]) => { for (const line of traceLines(r, self)) r.record(`LOG W System.err: ${line}`); });
  for (const sink of ['Ljava/io/PrintStream;', 'Ljava/io/PrintWriter;'])
    def(THROWABLE, 'printStackTrace', `(${sink})V`, (r, _m, [self, out]) => { for (const line of traceLines(r, self)) r.dispatch({ owner: sink, name: 'println', parameters: ['Ljava/lang/String;'], result: 'V', signature: '(Ljava/lang/String;)V' }, [out, line], 'virtual'); });
  def(THROWABLE, 'addSuppressed', `(${THROWABLE})V`, (r, _m, [self, t]) => { if (t === null) r.throwJava('Ljava/lang/NullPointerException;', 'Cannot suppress a null exception.'); if (t.ref === self.ref) r.throwJava('Ljava/lang/IllegalArgumentException;', 'Self-suppression not permitted'); (r.object(self).suppressed ??= []).push(t); });
  def(THROWABLE, 'getSuppressed', `()[${THROWABLE}`, (r, _m, [self]) => { const list = r.object(self).suppressed ?? [], array = r.newArray(`[${THROWABLE}`, list.length); r.array(array).elements = list.slice(); return array; });

  // ---- android.os.Binder: in-process objects only. attachInterface/queryLocalInterface work (local AIDL stubs); transact needs android.os.Parcel and
  //      real IPC to other processes (there are none), so it fails explicitly. -------------------------------------------------------------------
  const BINDER = 'Landroid/os/Binder;', IINTERFACE = 'Landroid/os/IInterface;';
  registry.type(BINDER, 'Ljava/lang/Object;', ['Landroid/os/IBinder;'], { allocatable: true }); registry.interfaces.set('Landroid/os/IBinder;', []); registry.parents.set('Landroid/os/IBinder;', 'Ljava/lang/Object;');
  // With a companion package installed (src/package-registry.js, docs/MULTI-PACKAGE.md) every Binder records the package whose code created it. To another package it behaves as
  // a remote binder does: queryLocalInterface answers null (an AIDL Stub.asInterface builds its Proxy, so arguments really travel in the Parcel), and transact runs onTransact
  // as a transaction from the calling package (Binder.getCallingUid/Pid answer the caller's ids), a oneway one as a message on the main Looper over a copy of the data.
  const P = () => platform.packages?.multi ? platform.packages : null;
  const ownBinder = (r, self) => { const registry = P(); if (registry) r.object(self).binderPackage = registry.callerEntry(r); };
  const foreign = (r, self) => { const registry = P(); if (!registry) return null; const owner = r.object(self).binderPackage; if (!owner) return null; const caller = registry.callerEntry(r); return caller === owner ? null : { caller, owner }; };
  def(BINDER, '<init>', '()V', (r, _m, [self]) => ownBinder(r, self)); def(BINDER, '<init>', '(Ljava/lang/String;)V', (r, _m, [self, d]) => { r.object(self).binderDescriptor = d; ownBinder(r, self); });
  def(BINDER, 'attachInterface', `(${IINTERFACE}Ljava/lang/String;)V`, (r, _m, [self, owner, descriptor]) => { const o = r.object(self); o.binderOwner = owner; o.binderDescriptor = descriptor; });
  def(BINDER, 'queryLocalInterface', `(Ljava/lang/String;)${IINTERFACE}`, (r, _m, [self, descriptor]) => { const o = r.object(self); if (foreign(r, self)) return null; return o.binderDescriptor !== undefined && o.binderDescriptor !== null && descriptor !== null && r.stringCharacters(o.binderDescriptor) === r.stringCharacters(descriptor) ? o.binderOwner ?? null : null; });
  def(BINDER, 'getInterfaceDescriptor', '()Ljava/lang/String;', (r, _m, [self]) => r.object(self).binderDescriptor ?? null);
  def(BINDER, 'pingBinder', '()Z', () => 1); def(BINDER, 'isBinderAlive', '()Z', () => 1);
  // Local Binder transactions (Binder.transact -> execTransact -> onTransact): the VM is one process, so every Binder an app sees is a local object (AIDL Stub.asInterface returns the
  // implementation itself through queryLocalInterface; a Proxy only exists for a BinderProxy, which has no driver here). Exceptions the service throws travel back in the reply Parcel
  // like Binder.execTransact does: writeException for RemoteException/RuntimeException, with the call returning true.
  const PARCEL_T = 'Landroid/os/Parcel;';
  const vcall = (r, owner, name, parameters, result, args) => r.dispatch({ owner, name, parameters, result, signature: `(${parameters.join('')})${result}` }, args, 'virtual');
  def(BINDER, 'onTransact', `(I${PARCEL_T}${PARCEL_T}I)Z`, (r, _m, [self, code, data, reply]) => {
    if (code === 0x5f4e5446 && reply) { vcall(r, PARCEL_T, 'writeString', ['Ljava/lang/String;'], 'V', [reply, r.object(self).binderDescriptor ?? null]); return 1; }   // INTERFACE_TRANSACTION
    return 0;
  });
  def(BINDER, 'transact', `(I${PARCEL_T}${PARCEL_T}I)Z`, (r, _m, [self, code, data, reply, flags]) => {
    const cross = foreign(r, self);
    if (cross) return crossTransact(r, self, code, data, reply, flags, cross, true);
    if (data) vcall(r, PARCEL_T, 'setDataPosition', ['I'], 'V', [data, 0]);
    let result;
    try { result = vcall(r, r.typeOf(self), 'onTransact', ['I', PARCEL_T, PARCEL_T, 'I'], 'Z', [self, code, data, reply, flags]); }
    catch (error) {
      const value = error?.value; if (!value || !(r.isSubtype(r.typeOf(value), 'Ljava/lang/RuntimeException;') || r.isSubtype(r.typeOf(value), 'Landroid/os/RemoteException;'))) throw error;
      if (flags & 1) { r.record(`BINDER oneway call threw ${r.typeOf(value)}`); result = 1; }      // FLAG_ONEWAY: the exception is only logged
      else { vcall(r, PARCEL_T, 'setDataSize', ['I'], 'V', [reply, 0]); vcall(r, PARCEL_T, 'setDataPosition', ['I'], 'V', [reply, 0]); vcall(r, PARCEL_T, 'writeException', ['Ljava/lang/Exception;'], 'V', [reply, value]); result = 1; }
    }
    if (reply) vcall(r, PARCEL_T, 'setDataPosition', ['I'], 'V', [reply, 0]);
    return result ? 1 : 0;
  });
  // A oneway transaction to another package is served on a Binder thread of the callee's process, never on the caller's thread and never on the main Looper: a callee that blocks
  // (a network wait whose answer is delivered through the main Looper, as Volley does) would otherwise wait for the main thread it runs on. Oneway calls to the same binder run one
  // after the other in the order they were made (Binder's per-node oneway queue), each with the caller's identity; one thread serves a node's queue until it is empty.
  let binderThreads = 0;
  const onewayQueues = gcRoot([]);
  const enqueueOneway = (r, self, item) => {
    let queue = onewayQueues.find(q => q.binderRef.ref === self.ref);
    if (!queue) { queue = { binderRef: self, items: gcRoot([]), running: false }; onewayQueues.push(queue); }
    queue.items.push(item);
    if (!queue.running) { queue.running = true; startBinderThread(r, queue); }
  };
  const startBinderThread = (r, queue) => {
    const THREAD_T = 'Ljava/lang/Thread;', thread = r.allocate(THREAD_T);
    r.dispatch({ owner: THREAD_T, name: '<init>', parameters: [STRING_T], result: 'V', signature: `(${STRING_T})V` }, [thread, r.javaString(`Binder:${platform.virtualProcess.pid}_${++binderThreads}`)], 'direct');
    const st = r.object(thread).thread; st.javaObject = thread; st.daemon = true;
    const next = () => {
      const item = queue.items.shift();
      if (!item) { platform.packages.bindThreadCaller(st, null); queue.running = false; const at = onewayQueues.indexOf(queue); if (at >= 0) onewayQueues.splice(at, 1); return undefined; }
      platform.packages.bindThreadCaller(st, platform.packages.callerByName(item.callerName));
      const done = () => { vcall(r, PARCEL_T, 'recycle', [], 'V', [item.parcelRef]); return next(); };
      vcall(r, PARCEL_T, 'setDataPosition', ['I'], 'V', [item.parcelRef, 0]);
      const output = r.dispatch({ owner: PARCEL_T, name: 'obtain', parameters: [], result: PARCEL_T, signature: `()${PARCEL_T}` }, [], 'static');
      const finish = () => { vcall(r, PARCEL_T, 'recycle', [], 'V', [output]); return done(); };
      return new Invoke({ owner: r.typeOf(item.binderRef), name: 'onTransact', parameters: ['I', PARCEL_T, PARCEL_T, 'I'], result: 'Z', signature: `(I${PARCEL_T}${PARCEL_T}I)Z` }, [item.binderRef, item.code, item.parcelRef, output, item.flags], 'virtual', finish,
        error => {
          const value = error?.value; if (!value || !(r.isSubtype(r.typeOf(value), 'Ljava/lang/RuntimeException;') || r.isSubtype(r.typeOf(value), 'Landroid/os/RemoteException;'))) throw error;
          let where = ''; try { where = traceLines(r, value).slice(0, 4).join(' | '); } catch { /* no trace */ }
          r.record(`BINDER oneway call to ${item.ownerName} threw ${r.typeOf(value)}${where ? ': ' + where : ''}`); return finish();
        });
    };
    r.scheduler.start(st, (_rt, running) => { if (running.began) { if (running.lastOutcome?.error) throw running.lastOutcome.error; return undefined; } running.began = true; return next(); });
  };
  /** A transaction from another installed package: synchronous on the calling thread with the caller's identity; FLAG_ONEWAY (1) posts it to the main Looper over a copy of the data. */
  const crossTransact = (r, self, code, data, reply, flags, { caller, owner }, continuation = false) => {
    // Binder.execTransact in the callee's process always hands onTransact a reply Parcel (a oneway transaction's reply is discarded), so a Stub that writes a reply for a method
    // the caller's interface declares oneway still works; for a oneway call an exception is only logged, never written back.
    const obtain = () => r.dispatch({ owner: PARCEL_T, name: 'obtain', parameters: [], result: PARCEL_T, signature: `()${PARCEL_T}` }, [], 'static');
    const registry = platform.packages, serve = (input, given) => registry.withCaller(r, caller, () => {
      if (input) vcall(r, PARCEL_T, 'setDataPosition', ['I'], 'V', [input, 0]);
      const output = given ?? obtain(), oneway = !given;
      try { return vcall(r, r.typeOf(self), 'onTransact', ['I', PARCEL_T, PARCEL_T, 'I'], 'Z', [self, code, input, output, flags]) ? 1 : 0; }
      catch (error) {
        const value = error?.value; if (!value || !(r.isSubtype(r.typeOf(value), 'Ljava/lang/RuntimeException;') || r.isSubtype(r.typeOf(value), 'Landroid/os/RemoteException;'))) throw error;
        if (oneway) { let where = ''; try { where = traceLines(r, value).slice(0, 4).join(' | '); } catch { /* no trace */ } r.record(`BINDER oneway call to ${owner.name} threw ${r.typeOf(value)}${where ? ': ' + where : ''}`); return 1; }
        vcall(r, PARCEL_T, 'setDataSize', ['I'], 'V', [output, 0]); vcall(r, PARCEL_T, 'setDataPosition', ['I'], 'V', [output, 0]); vcall(r, PARCEL_T, 'writeException', ['Ljava/lang/Exception;'], 'V', [output, value]); return 1;
      } finally { if (!given) vcall(r, PARCEL_T, 'recycle', [], 'V', [output]); }
    });
    if (flags & 1) {
      const copy = r.dispatch({ owner: PARCEL_T, name: 'obtain', parameters: [], result: PARCEL_T, signature: `()${PARCEL_T}` }, [], 'static');
      if (data) vcall(r, PARCEL_T, 'appendFrom', [PARCEL_T, 'I', 'I'], 'V', [copy, data, 0, vcall(r, PARCEL_T, 'dataSize', [], 'I', [data])]);
      enqueueOneway(r, self, { binderRef: self, parcelRef: copy, code, flags, callerName: caller.name, ownerName: owner.name });
      return 1;
    }
    // Called from Java (an AIDL Proxy): the callee's onTransact runs as frames of this thread (a continuation), with the caller's identity until it returns. A callee that waits (a
    // lock, a future, the network) then parks this thread like any Java wait, instead of waiting inside a nested host call, where the VM cannot yield to the browser's event loop.
    if (continuation) {
      const registry = platform.packages, entered = registry.enterCaller(r, caller), output = reply ?? obtain();
      if (data) vcall(r, PARCEL_T, 'setDataPosition', ['I'], 'V', [data, 0]);
      const done = value => { registry.leaveCaller(r, entered); if (reply) vcall(r, PARCEL_T, 'setDataPosition', ['I'], 'V', [reply, 0]); else vcall(r, PARCEL_T, 'recycle', [], 'V', [output]); return value ? 1 : 0; };
      return new Invoke({ owner: r.typeOf(self), name: 'onTransact', parameters: ['I', PARCEL_T, PARCEL_T, 'I'], result: 'Z', signature: `(I${PARCEL_T}${PARCEL_T}I)Z` }, [self, code, data, output, flags], 'virtual', done,
        error => {
          registry.leaveCaller(r, entered);
          const value = error?.value; if (!value || !(r.isSubtype(r.typeOf(value), 'Ljava/lang/RuntimeException;') || r.isSubtype(r.typeOf(value), 'Landroid/os/RemoteException;'))) throw error;
          vcall(r, PARCEL_T, 'setDataSize', ['I'], 'V', [output, 0]); vcall(r, PARCEL_T, 'setDataPosition', ['I'], 'V', [output, 0]); vcall(r, PARCEL_T, 'writeException', ['Ljava/lang/Exception;'], 'V', [output, value]);
          if (reply) vcall(r, PARCEL_T, 'setDataPosition', ['I'], 'V', [reply, 0]); else vcall(r, PARCEL_T, 'recycle', [], 'V', [output]);
          return 1;
        });
    }
    const result = serve(data, reply);
    if (reply) vcall(r, PARCEL_T, 'setDataPosition', ['I'], 'V', [reply, 0]);
    return result;
  };
  // system_server's reference to a binder of a package (what a BinderProxy is in system_server): an AIDL Proxy built over it writes its Parcel and transact runs the binder's onTransact
  // as a transaction from the system (uid 1000; src/package-registry.js `system`), a oneway one on a Binder thread of the callee as above. Used by the device's own services that call
  // into a package (AccountManagerService calling an account authenticator, src/account-sessions.js), on a device with the app alone too.
  const SYSTEM_REF = 'Lapkweb/bridge/SystemBinderRef;';
  registry.type(SYSTEM_REF, 'Ljava/lang/Object;', ['Landroid/os/IBinder;'], { allocatable: true });
  def(SYSTEM_REF, 'queryLocalInterface', `(Ljava/lang/String;)${IINTERFACE}`, () => null);
  def(SYSTEM_REF, 'getInterfaceDescriptor', '()Ljava/lang/String;', (r, _m, [self]) => r.object(r.object(self).target).binderDescriptor ?? null);
  def(SYSTEM_REF, 'pingBinder', '()Z', () => 1); def(SYSTEM_REF, 'isBinderAlive', '()Z', () => 1);
  def(SYSTEM_REF, 'linkToDeath', '(Landroid/os/IBinder$DeathRecipient;I)V', () => {}); def(SYSTEM_REF, 'unlinkToDeath', '(Landroid/os/IBinder$DeathRecipient;I)Z', () => 1);
  def(SYSTEM_REF, 'transact', `(I${PARCEL_T}${PARCEL_T}I)Z`, (r, _m, [self, code, data, reply, flags]) => {
    const target = r.object(self).target, registry = platform.packages;
    return crossTransact(r, target, code, data, reply, flags, { caller: registry.system, owner: r.object(target).binderPackage ?? registry.main }, true);
  });
  platform.systemBinderRef = (r, binder) => { const ref = r.allocate(SYSTEM_REF); r.object(ref).target = binder; return ref; };
  def(BINDER, 'allowBlocking', `(${'Landroid/os/IBinder;'})Landroid/os/IBinder;`, (r, _m, [binder]) => binder, { static: true });
  def(BINDER, 'linkToDeath', '(Landroid/os/IBinder$DeathRecipient;I)V', () => {}); def(BINDER, 'unlinkToDeath', '(Landroid/os/IBinder$DeathRecipient;I)Z', () => 1);
  def(BINDER, 'flushPendingCommands', '()V', () => {}, { static: true });
  // the caller of the transaction this thread serves: another package's, or the system's (a device service calling into the app, which happens on a device with the app alone too)
  const identity = r => P() ?? (platform.packages?.inTransaction?.(r) ? platform.packages : null);
  def(BINDER, 'getCallingPid', '()I', r => identity(r) ? identity(r).callingIdentity(r).pid : r.platform.virtualProcess.pid, { static: true }); def(BINDER, 'getCallingUid', '()I', r => identity(r) ? identity(r).callingIdentity(r).uid : r.platform.virtualProcess.uid, { static: true });
  def(BINDER, 'clearCallingIdentity', '()J', r => identity(r) ? identity(r).clearCallingIdentity(r) : 0n, { static: true }); def(BINDER, 'restoreCallingIdentity', '(J)V', (r, _m, [token]) => { identity(r)?.restoreCallingIdentity(r, token); }, { static: true });

  // ---- java.lang.Number conversions (byteValue/shortValue/intValue/longValue/floatValue/doubleValue between all numeric boxes, Java narrowing rules) ------
  const NUMBER_BOXES = { 'Ljava/lang/Byte;': 'B', 'Ljava/lang/Short;': 'S', 'Ljava/lang/Integer;': 'I', 'Ljava/lang/Long;': 'J', 'Ljava/lang/Float;': 'F', 'Ljava/lang/Double;': 'D' };
  const numeric = (r, self) => { const o = r.object(self), code = NUMBER_BOXES[o.type] ?? o.primitiveType; return code === 'F' ? bitsFloat(o.boxed) : code === 'D' ? bitsDouble_(o.boxed) : code === 'J' ? BigInt(o.boxed) : Number(o.boxed); };
  const bitsDouble_ = bitsDoubleLocal;
  const toInteger = (v, bits) => { if (typeof v === 'bigint') return BigInt.asIntN(bits, v); if (Number.isNaN(v)) return 0n; const t = Math.trunc(v), lim = 2n ** BigInt(bits - 1); if (!Number.isFinite(t)) return t > 0 ? lim - 1n : -lim; const b = BigInt(t); return b >= lim ? lim - 1n : b < -lim ? -lim : b; };
  const wrapNarrow = (v, bits) => { // integral boxes narrow modulo 2^n from their own value; floating boxes saturate via int/long first
    if (typeof v === 'bigint' || Number.isInteger(v)) return Number(BigInt.asIntN(bits, BigInt(v)));
    return Number(BigInt.asIntN(bits, toInteger(v, 32)));
  };
  for (const owner of [...Object.keys(NUMBER_BOXES), 'Ljava/lang/Number;']) {
    def(owner, 'byteValue', '()B', (r, _m, [self]) => wrapNarrow(numeric(r, self), 8)); def(owner, 'shortValue', '()S', (r, _m, [self]) => wrapNarrow(numeric(r, self), 16));
    def(owner, 'intValue', '()I', (r, _m, [self]) => { const v = numeric(r, self); return typeof v === 'bigint' ? Number(BigInt.asIntN(32, v)) : Number.isInteger(v) ? Number(BigInt.asIntN(32, BigInt(v))) : Number(toInteger(v, 32)); });
    def(owner, 'longValue', '()J', (r, _m, [self]) => { const v = numeric(r, self); return typeof v === 'bigint' ? v : Number.isInteger(v) ? BigInt(v) : toInteger(v, 64); });
    def(owner, 'floatValue', '()F', (r, _m, [self]) => floatBits(Number(numeric(r, self)))); def(owner, 'doubleValue', '()D', (r, _m, [self]) => doubleBits(Number(numeric(r, self))));
  }

  // Float/Double instance predicates (the static Float.isNaN(F) etc. are bridged to the original libcore; these read the box)
  for (const [owner, code] of [['Ljava/lang/Float;', 'F'], ['Ljava/lang/Double;', 'D']]) {
    def(owner, 'isNaN', '()Z', (r, _m, [self]) => Number.isNaN(Number(numeric(r, self))) ? 1 : 0);
    def(owner, 'isInfinite', '()Z', (r, _m, [self]) => { const v = Number(numeric(r, self)); return v === Infinity || v === -Infinity ? 1 : 0; });
  }

  // ---- java.lang.Package (Android: derived from the class name, no manifest attributes) ---------------------------------------------------------------
  const PACKAGE = 'Ljava/lang/Package;'; registry.type(PACKAGE, 'Ljava/lang/Object;', [], { allocatable: true });
  const packages = runtimeStateMap('src/system-services-host.js packages');
  def('Ljava/lang/Class;', 'getPackage', `()${PACKAGE}`, (r, _m, [self]) => {
    const t = r.object(self).classType.replace(/\$\$ldr\d+;$/, ';'); if (t.length === 1 || t.startsWith('[')) return null;
    const name = t.slice(1, -1).replaceAll('/', '.'), dot = name.lastIndexOf('.'), pkgName = dot < 0 ? '' : name.slice(0, dot), table = packages.get(r) ?? packages.set(r, gcRoot(new Map())).get(r);
    if (!table.has(pkgName)) { const ref = r.allocate(PACKAGE); r.object(ref).packageName = pkgName; table.set(pkgName, ref); } return table.get(pkgName);
  });
  def(PACKAGE, 'getName', '()Ljava/lang/String;', (r, _m, [self]) => r.object(self).packageName); def(PACKAGE, 'toString', '()Ljava/lang/String;', (r, _m, [self]) => 'package ' + r.object(self).packageName);
  for (const name of ['getImplementationVersion', 'getSpecificationVersion', 'getImplementationTitle', 'getImplementationVendor', 'getSpecificationTitle', 'getSpecificationVendor']) def(PACKAGE, name, '()Ljava/lang/String;', () => null);

  // ---- android.text.format.Formatter.formatFileSize / formatShortFileSize -------------------------------------------------------------------------------
  // The lab's framework resources are the API 36 profile, which has byteShort and fileSizeSuffix but no longer the kilobyteShort..petabyteShort strings the android-13 source
  // reads: since Android 14 the unit names come from ICU (MeasureFormat SHORT). This follows that Formatter: RoundedBytesResult.roundBytes (units over 900, the same digits per
  // range, FLAG_SHORTER), a NumberFormat of the Configuration's first locale with exactly those fraction digits, no grouping and HALF_UP, the ICU short unit name (Intl's, the
  // same CLDR data) taken from the formatted measure, byteShort as the override for bytes, then fileSizeSuffix ("%1$s %2$s") and bidiWrap for a right-to-left locale.
  {
    const FORMATTER_T = 'Landroid/text/format/Formatter;', CONTEXT_T = 'Landroid/content/Context;', RES_T = 'Landroid/content/res/Resources;', STRING_T = 'Ljava/lang/String;';
    registry.type(FORMATTER_T, 'Ljava/lang/Object;', [], { allocatable: false });
    const vcall = (r, receiver, owner, name, parameters, result, args = []) => r.dispatch({ owner, name, parameters, result, signature: `(${parameters.join('')})${result}` }, [receiver, ...args], 'virtual');
    const scall = (r, owner, name, parameters, result, args = []) => r.dispatch({ owner, name, parameters, result, signature: `(${parameters.join('')})${result}` }, args, 'static');
    const FLAG_SHORTER = 1, FLAG_IEC_UNITS = 8, UNITS = ['byte', 'kilobyte', 'megabyte', 'gigabyte', 'terabyte', 'petabyte'];
    const roundBytes = (sizeBytes, flags) => {   // RoundedBytesResult.roundBytes: float arithmetic, as the original
      const unit = (flags & FLAG_IEC_UNITS) ? 1024 : 1000, negative = sizeBytes < 0n; let result = Math.fround(Number(negative ? -sizeBytes : sizeBytes)), units = 0, mult = 1;
      while (result > 900 && units < UNITS.length - 1) { units++; mult *= unit; result = Math.fround(result / unit); }
      const digits = mult === 1 || result >= 100 ? 0 : result < 1 ? 2 : result < 10 ? ((flags & FLAG_SHORTER) ? 1 : 2) : ((flags & FLAG_SHORTER) ? 0 : 2);
      return { value: negative ? -result : result, units, digits };
    };
    const INTERNAL_STRING = { byteShort: 0x010401c3, fileSizeSuffix: 0x01040422 };   // com.android.internal.R.string ids of the resource profile (framework-aosp/generated/com/android/internal/R.java)
    const frameworkString = (_r, _resources, name) => INTERNAL_STRING[name];
    const localeTag = (r, context) => {
      const configuration = vcall(r, vcall(r, context, CONTEXT_T, 'getResources', [], RES_T), RES_T, 'getConfiguration', [], 'Landroid/content/res/Configuration;');
      const locale = vcall(r, vcall(r, configuration, 'Landroid/content/res/Configuration;', 'getLocales', [], 'Landroid/os/LocaleList;'), 'Landroid/os/LocaleList;', 'get', ['I'], 'Ljava/util/Locale;', [0]);
      return { locale, tag: r.stringCharacters(vcall(r, locale, 'Ljava/util/Locale;', 'toLanguageTag', [], STRING_T)) };
    };
    const formatFileSize = (r, context, sizeBytes, flags) => {
      if (context === null) return '';
      const resources = vcall(r, context, CONTEXT_T, 'getResources', [], RES_T), { locale, tag } = localeTag(r, context), rounded = roundBytes(BigInt(sizeBytes), flags);
      const options = { minimumFractionDigits: rounded.digits, maximumFractionDigits: rounded.digits, useGrouping: false, roundingMode: 'halfExpand' };
      const number = new Intl.NumberFormat(tag, options).format(rounded.value);
      const units = rounded.units === 0 ? r.stringCharacters(vcall(r, resources, RES_T, 'getString', ['I'], STRING_T, [frameworkString(r, resources, 'byteShort')]))   // getSuffixOverride
        : new Intl.NumberFormat(tag, { ...options, style: 'unit', unit: UNITS[rounded.units], unitDisplay: 'short' }).formatToParts(rounded.value).filter(part => part.type === 'unit').map(part => part.value).join('');
      const args = r.newArray('[Ljava/lang/Object;', 2); r.array(args).elements = [number, units];
      const text = vcall(r, context, CONTEXT_T, 'getString', ['I', '[Ljava/lang/Object;'], STRING_T, [frameworkString(r, resources, 'fileSizeSuffix'), args]);
      const rtl = scall(r, 'Landroid/text/TextUtils;', 'getLayoutDirectionFromLocale', ['Ljava/util/Locale;'], 'I', [locale]) === 1;   // View.LAYOUT_DIRECTION_RTL
      return rtl ? vcall(r, scall(r, 'Landroid/text/BidiFormatter;', 'getInstance', ['Z'], 'Landroid/text/BidiFormatter;', [1]), 'Landroid/text/BidiFormatter;', 'unicodeWrap', [STRING_T], STRING_T, [text]) : text;
    };
    def(FORMATTER_T, 'formatFileSize', `(${CONTEXT_T}J)${STRING_T}`, (r, _m, [context, size]) => formatFileSize(r, context, size, 0x4), { static: true });                       // FLAG_SI_UNITS
    def(FORMATTER_T, 'formatShortFileSize', `(${CONTEXT_T}J)${STRING_T}`, (r, _m, [context, size]) => formatFileSize(r, context, size, 0x4 | FLAG_SHORTER), { static: true });
  }

  // ---- java.util.logging (libcore: the root logger's AndroidHandler forwards to android.util.Log; default level INFO) ----------------------------------
  const LOGGER = 'Ljava/util/logging/Logger;', LEVEL = 'Ljava/util/logging/Level;', levels = { OFF: 2147483647, SEVERE: 1000, WARNING: 900, INFO: 800, CONFIG: 700, FINE: 500, FINER: 400, FINEST: 300, ALL: -2147483648 };
  registry.type(LEVEL, 'Ljava/lang/Object;', [], { allocatable: true }); registry.type(LOGGER, 'Ljava/lang/Object;', [], { allocatable: true });
  const levelObjects = runtimeStateMap('src/system-services-host.js log levels'), loggers = runtimeStateMap('src/system-services-host.js loggers');
  const levelOf = (r, name) => { const m = levelObjects.get(r) ?? levelObjects.set(r, gcRoot(new Map())).get(r); if (!m.has(name)) { const ref = r.allocate(LEVEL); r.object(ref).level = { name, value: levels[name] }; m.set(name, ref); } return m.get(name); };
  for (const name of Object.keys(levels)) registry.staticField(LEVEL, name, LEVEL, r => levelOf(r, name));
  def(LEVEL, 'intValue', '()I', (r, _m, [self]) => r.object(self).level.value); def(LEVEL, 'getName', '()Ljava/lang/String;', (r, _m, [self]) => r.object(self).level.name); def(LEVEL, 'toString', '()Ljava/lang/String;', (r, _m, [self]) => r.object(self).level.name);
  // Logger hierarchy (LogManager): a logger's parent is the nearest existing ancestor by dotted name, else the root logger ""; handlers run up the chain while
  // useParentHandlers holds. The root's default handler is libcore's AndroidHandler, modelled by the "LOG" trace line (android.util.Log).
  const HANDLER = 'Ljava/util/logging/Handler;', LOG_RECORD = 'Ljava/util/logging/LogRecord;';
  registry.type(HANDLER, 'Ljava/lang/Object;', [], { allocatable: true }); registry.type(LOG_RECORD, 'Ljava/lang/Object;', [], { allocatable: true });
  const loggerNamed = (r, n) => {
    const table = loggers.get(r) ?? loggers.set(r, gcRoot(new Map())).get(r);
    if (!table.has(n)) { const ref = r.allocate(LOGGER); r.object(ref).logger = { name: n, level: null, handlers: [], useParent: true, parent: undefined }; table.set(n, ref); } return table.get(n);
  };
  def(LOGGER, 'getLogger', `(Ljava/lang/String;)${LOGGER}`, (r, _m, [name]) => loggerNamed(r, r.stringCharacters(name)), { static: true });
  const lg = (r, self) => r.object(self).logger;
  const parentOf = (r, self) => {
    const l = lg(r, self); if (l.parent !== undefined) return l.parent; if (l.name === '') return null;
    const table = loggers.get(r); for (let n = l.name; n.includes('.');) { n = n.slice(0, n.lastIndexOf('.')); if (table.has(n)) return table.get(n); }
    return loggerNamed(r, '');
  };
  const effective = (r, self) => { for (let l = self; l !== null; l = parentOf(r, l)) { const v = lg(r, l).level; if (v !== null) return v; } return levels.INFO; };
  const levelValue = (r, record) => r.object(r.object(record).record.level).level.value;
  const emitRecord = (r, self, record) => {
    const lv = levelValue(r, record); if (lv < effective(r, self) || effective(r, self) === levels.OFF) return;
    for (let l = self; l !== null; l = parentOf(r, l)) {
      for (const handler of [...lg(r, l).handlers]) if (lv >= (r.object(handler).handlerLevel ?? levels.ALL)) r.dispatch({ owner: HANDLER, name: 'publish', parameters: [LOG_RECORD], result: 'V', signature: `(${LOG_RECORD})V` }, [handler, record], 'virtual');
      if (!lg(r, l).useParent) return;
    }
    const { message, thrown } = r.object(record).record;
    r.record(`LOG ${lv >= 1000 ? 'E' : lv >= 900 ? 'W' : lv >= 800 ? 'I' : lv >= 500 ? 'D' : 'V'} ${lg(r, self).name}: ${message === null ? 'null' : r.stringCharacters(message)}${thrown ? ' [' + r.typeOf(thrown) + ']' : ''}`);
  };
  const newRecord = (r, level, message, thrown = null, loggerName = null, parameters = null) => { const ref = r.allocate(LOG_RECORD); r.object(ref).record = { level, message, thrown, loggerName, parameters, millis: BigInt(Math.trunc(platform.clock.now())) }; return ref; };
  const emit = (r, self, levelRef, message, thrown, parameters = null) => {
    if (r.object(levelRef).level.value < effective(r, self) || effective(r, self) === levels.OFF) return;
    emitRecord(r, self, newRecord(r, levelRef, message, thrown, lg(r, self).name, parameters));
  };
  def(LOGGER, 'log', `(${LOG_RECORD})V`, (r, _m, [self, record]) => emitRecord(r, self, record));
  def(LOGGER, 'log', `(${LEVEL}Ljava/lang/String;[Ljava/lang/Object;)V`, (r, _m, [self, level, msg, params]) => emit(r, self, level, msg, null, params));
  def(LOGGER, 'addHandler', `(${HANDLER})V`, (r, _m, [self, handler]) => { if (handler === null) r.throwJava('Ljava/lang/NullPointerException;', null); lg(r, self).handlers.push(handler); });
  def(LOGGER, 'removeHandler', `(${HANDLER})V`, (r, _m, [self, handler]) => { const l = lg(r, self), i = l.handlers.indexOf(handler); if (i >= 0) l.handlers.splice(i, 1); });
  def(LOGGER, 'getHandlers', `()[${HANDLER}`, (r, _m, [self]) => { const array = r.newArray(`[${HANDLER}`, lg(r, self).handlers.length); r.array(array).elements = [...lg(r, self).handlers]; return array; });
  def(LOGGER, 'getParent', `()${LOGGER}`, (r, _m, [self]) => parentOf(r, self));
  def(LOGGER, 'setParent', `(${LOGGER})V`, (r, _m, [self, parent]) => { if (parent === null) r.throwJava('Ljava/lang/NullPointerException;', null); lg(r, self).parent = parent; });
  def(LOGGER, 'getUseParentHandlers', '()Z', (r, _m, [self]) => lg(r, self).useParent ? 1 : 0);
  // java.util.logging.Handler (abstract: publish/flush/close come from the app's subclass) and LogRecord.
  const levelName = value => Object.keys(levels).find(k => levels[k] === value);
  def(HANDLER, '<init>', '()V', () => {});
  def(HANDLER, 'setLevel', `(${LEVEL})V`, (r, _m, [self, level]) => { if (level === null) r.throwJava('Ljava/lang/NullPointerException;', null); r.object(self).handlerLevel = r.object(level).level.value; });
  def(HANDLER, 'getLevel', `()${LEVEL}`, (r, _m, [self]) => levelOf(r, levelName(r.object(self).handlerLevel ?? levels.ALL)));
  def(HANDLER, 'isLoggable', `(${LOG_RECORD})Z`, (r, _m, [self, record]) => record !== null && levelValue(r, record) >= (r.object(self).handlerLevel ?? levels.ALL) ? 1 : 0);
  for (const [name, type] of [['Formatter', 'Ljava/util/logging/Formatter;'], ['Filter', 'Ljava/util/logging/Filter;']]) {
    def(HANDLER, 'set' + name, `(${type})V`, (r, _m, [self, value]) => { r.object(self)['handler' + name] = value; }); def(HANDLER, 'get' + name, `()${type}`, (r, _m, [self]) => r.object(self)['handler' + name] ?? null);
  }
  def(LOG_RECORD, '<init>', `(${LEVEL}Ljava/lang/String;)V`, (r, _m, [self, level, msg]) => { if (level === null) r.throwJava('Ljava/lang/NullPointerException;', null); r.object(self).record = { level, message: msg, thrown: null, loggerName: null, parameters: null, millis: BigInt(Math.trunc(platform.clock.now())) }; });
  for (const [name, type, key] of [['Level', LEVEL, 'level'], ['Message', 'Ljava/lang/String;', 'message'], ['LoggerName', 'Ljava/lang/String;', 'loggerName'], ['Thrown', 'Ljava/lang/Throwable;', 'thrown'], ['Parameters', '[Ljava/lang/Object;', 'parameters']]) {
    def(LOG_RECORD, 'get' + name, `()${type}`, (r, _m, [self]) => r.object(self).record[key]); def(LOG_RECORD, 'set' + name, `(${type})V`, (r, _m, [self, value]) => { r.object(self).record[key] = value; });
  }
  def(LOG_RECORD, 'getMillis', '()J', (r, _m, [self]) => r.object(self).record.millis);
  // java.util.logging.Formatter (abstract: format(LogRecord) comes from the app's subclass). getHead/getTail are "" and formatMessage is libcore's: the record's message, run through
  // MessageFormat.format(message, parameters) when there are parameters and the message has one of "{0" "{1" "{2" "{3"; any exception there leaves the message as it is.
  // (A LogRecord here never carries a ResourceBundle: setResourceBundle is not modelled, so there is no localization step.)
  const FORMATTER = 'Ljava/util/logging/Formatter;';
  registry.type(FORMATTER, 'Ljava/lang/Object;', [], { allocatable: true });
  def(FORMATTER, '<init>', '()V', () => {});
  def(FORMATTER, 'getHead', `(${HANDLER})Ljava/lang/String;`, () => '');
  def(FORMATTER, 'getTail', `(${HANDLER})Ljava/lang/String;`, () => '');
  def(FORMATTER, 'formatMessage', `(${LOG_RECORD})Ljava/lang/String;`, (r, _m, [, record]) => {
    if (record === null) r.throwJava('Ljava/lang/NullPointerException;', null);
    const { message, parameters } = r.object(record).record;
    if (message === null || parameters === null || !r.array(parameters).elements.length) return message;
    const text = r.stringCharacters(message);
    if (!['{0', '{1', '{2', '{3'].some(marker => text.includes(marker))) return message;
    try { return r.dispatch({ owner: 'Ljava/text/MessageFormat;', name: 'format', parameters: ['Ljava/lang/String;', '[Ljava/lang/Object;'], result: 'Ljava/lang/String;', signature: '(Ljava/lang/String;[Ljava/lang/Object;)Ljava/lang/String;' }, [message, parameters], 'static'); }
    catch (error) { if (error?.name === 'JavaException') return message; throw error; }   // catch (Exception ex) { return format; }
  });
  // setSourceClassName / setSourceMethodName keep what they are given; a record that was never told its source would infer it from the calling stack frame (LogRecord.inferCaller), which is not modelled
  for (const [name, key] of [['SourceClassName', 'sourceClass'], ['SourceMethodName', 'sourceMethod']]) {
    def(LOG_RECORD, 'set' + name, '(Ljava/lang/String;)V', (r, _m, [self, value]) => { r.object(self).record[key] = value; });
    def(LOG_RECORD, 'get' + name, '()Ljava/lang/String;', (r, _m, [self]) => { const value = r.object(self).record[key]; if (value === undefined) throw new APKError(`LogRecord.get${name}: inferring the caller of a log record from the stack is not modelled (set${name} was not called)`, { kind: 'log-record-source-unsupported' }); return value; });
  }
  def(LOGGER, 'log', `(${LEVEL}Ljava/lang/String;)V`, (r, _m, [self, level, msg]) => emit(r, self, level, msg, null));
  def(LOGGER, 'log', `(${LEVEL}Ljava/lang/String;Ljava/lang/Throwable;)V`, (r, _m, [self, level, msg, t]) => emit(r, self, level, msg, t));
  def(LOGGER, 'log', `(${LEVEL}Ljava/lang/String;Ljava/lang/Object;)V`, (r, _m, [self, level, msg]) => emit(r, self, level, msg, null));
  for (const [method, level] of [['severe', 'SEVERE'], ['warning', 'WARNING'], ['info', 'INFO'], ['config', 'CONFIG'], ['fine', 'FINE'], ['finer', 'FINER'], ['finest', 'FINEST']]) def(LOGGER, method, '(Ljava/lang/String;)V', (r, _m, [self, msg]) => emit(r, self, levelOf(r, level), msg, null));
  def(LOGGER, 'isLoggable', `(${LEVEL})Z`, (r, _m, [self, level]) => r.object(level).level.value >= effective(r, self) && effective(r, self) !== levels.OFF ? 1 : 0);
  def(LOGGER, 'getName', '()Ljava/lang/String;', (r, _m, [self]) => r.object(self).logger.name);
  def(LOGGER, 'setLevel', `(${LEVEL})V`, (r, _m, [self, level]) => { r.object(self).logger.level = level === null ? null : r.object(level).level.value; });
  def(LOGGER, 'getLevel', `()${LEVEL}`, (r, _m, [self]) => { const v = r.object(self).logger.level; return v === null ? null : levelOf(r, Object.keys(levels).find(k => levels[k] === v)); });
  def(LOGGER, 'setUseParentHandlers', '(Z)V', (r, _m, [self, value]) => { lg(r, self).useParent = !!value; });

  // ---- java.lang.System.getenv: environment of a zygote-forked Android 13 app process (system/core rootdir/init.environ.rc; PATH is bionic's _PATH_DEFPATH, which init sets) --
  const ENV = { ANDROID_ROOT: '/system', ANDROID_DATA: '/data', ANDROID_STORAGE: '/storage', ANDROID_ASSETS: '/system/app', ANDROID_ART_ROOT: '/apex/com.android.art', ANDROID_I18N_ROOT: '/apex/com.android.i18n', ANDROID_TZDATA_ROOT: '/apex/com.android.tzdata', ANDROID_RUNTIME_ROOT: '/apex/com.android.runtime', EXTERNAL_STORAGE: '/sdcard', ASEC_MOUNTPOINT: '/mnt/asec', PATH: '/product/bin:/apex/com.android.runtime/bin:/apex/com.android.art/bin:/system_ext/bin:/system/bin:/system/xbin:/odm/bin:/vendor/bin:/vendor/xbin', ANDROID_BOOTLOGO: '1' };
  platform.environment = ENV;   // the process environment libcore's Linux.getenv/environ report
  def('Ljava/lang/System;', 'getenv', '(Ljava/lang/String;)Ljava/lang/String;', (r, _m, [name]) => { if (name === null) r.throwJava('Ljava/lang/NullPointerException;', 'name == null'); return ENV[r.stringCharacters(name)] ?? null; }, { static: true });

  // System.exit(status): the app ends its own virtual process (Crashlytics' handler does this after reporting a crash). It is surfaced as an explicit process-exit stop, never ignored;
  // status 0 is an ordinary exit, not a crash (the page ends the app as it does for a force-stop, with no error window: a device shows none either).
  def('Ljava/lang/System;', 'exit', '(I)V', (r, _m, [status]) => { r.record(`RUNTIME System.exit(${status}): the app ended its own process`); throw new APKError(`System.exit(${status}): the app terminated its own virtual process`, { kind: 'process-exit', status }); }, { static: true });
  def('Ljava/lang/System;', 'mapLibraryName', '(Ljava/lang/String;)Ljava/lang/String;', (r, _m, [name]) => { if (name === null) r.throwJava('Ljava/lang/NullPointerException;', 'libname == null'); return 'lib' + r.stringCharacters(name) + '.so'; }, { static: true }); // libcore System.mapLibraryName

  // ---- java.lang.Runtime memory/processor accounting for the virtual heap ------------------------------------------------------------------
  // maxMemory/totalMemory describe the VM's declared heap (256 MiB limit, 128 MiB committed); freeMemory = committed - an estimate of live VM data
  // (object slots + field slots + array cells + collection cells at 16/8/8/16 bytes). The VM has no garbage collector, so used memory only grows.
  const RUNTIME = 'Ljava/lang/Runtime;', MAX_MEMORY = 256n * 1024n * 1024n, TOTAL_MEMORY = 128n * 1024n * 1024n;
  const used = runtime => BigInt(runtime.heap.size * 16 + runtime.fieldSlots * 8 + (runtime.arrayBytes ?? runtime.arrayCells * 8) + runtime.collectionCells * 16);   // arrayBytes: the exact storage of the arrays (typed for primitive arrays) counted by the last collection
  def(RUNTIME, 'maxMemory', '()J', () => MAX_MEMORY); def(RUNTIME, 'totalMemory', '()J', () => TOTAL_MEMORY);
  def(RUNTIME, 'freeMemory', '()J', (runtime) => { const free = TOTAL_MEMORY - used(runtime); return free > 0n ? free : 0n; });
  // Runtime.exec (libcore Runtime.java): tokenize a command line with StringTokenizer's default delimiters, then `new ProcessBuilder(cmdarray).environment(envp).directory(dir).start()`. The
  // original ProcessBuilder / UNIXProcess run; the fork itself (src/process-native.js) finds no executable in the virtual file system, so a program that is not there fails with the genuine
  // IOException "Cannot run program \"x\": error=2, No such file or directory" (RootBeer-style probes rely on exactly that), and nothing is faked.
  const JAVA_PROCESS = 'Ljava/lang/Process;', FILE_T = 'Ljava/io/File;', PB = 'Ljava/lang/ProcessBuilder;', STRINGS = `[${STRING_T}`;
  const startProcess = (runtime, cmdarray, envp, dir) => {
    const call = (receiver, name, parameters, result, values) => runtime.dispatch({ owner: PB, name, parameters, result, signature: `(${parameters.join('')})${result}` }, [receiver, ...values], 'virtual');
    const builder = runtime.allocate(PB);
    runtime.dispatch({ owner: PB, name: '<init>', parameters: [STRINGS], result: 'V', signature: `(${STRINGS})V` }, [builder, cmdarray], 'direct');
    call(builder, 'environment', [STRINGS], PB, [envp ?? null]); call(builder, 'directory', [FILE_T], PB, [dir ?? null]);
    return call(builder, 'start', [], JAVA_PROCESS, []);
  };
  const tokenize = (runtime, line) => {
    if (line === null || line === 0) runtime.throwJava('Ljava/lang/NullPointerException;', 'command == null');
    const text = runtime.stringCharacters(line);
    if (text.length === 0) runtime.throwJava('Ljava/lang/IllegalArgumentException;', 'Empty command');
    const parts = text.split(/[ \t\n\r\f]+/).filter(Boolean), array = runtime.newArray(STRINGS, parts.length);
    runtime.array(array).elements = parts; return array;
  };
  def(RUNTIME, 'exec', `(${STRING_T})${JAVA_PROCESS}`, (runtime, _m, [, line]) => startProcess(runtime, tokenize(runtime, line), null, null));
  def(RUNTIME, 'exec', `(${STRING_T}${STRINGS})${JAVA_PROCESS}`, (runtime, _m, [, line, envp]) => startProcess(runtime, tokenize(runtime, line), envp, null));
  def(RUNTIME, 'exec', `(${STRING_T}${STRINGS}${FILE_T})${JAVA_PROCESS}`, (runtime, _m, [, line, envp, dir]) => startProcess(runtime, tokenize(runtime, line), envp, dir));
  def(RUNTIME, 'exec', `(${STRINGS})${JAVA_PROCESS}`, (runtime, _m, [, commands]) => startProcess(runtime, commands, null, null));
  def(RUNTIME, 'exec', `(${STRINGS}${STRINGS})${JAVA_PROCESS}`, (runtime, _m, [, commands, envp]) => startProcess(runtime, commands, envp, null));
  def(RUNTIME, 'exec', `(${STRINGS}${STRINGS}${FILE_T})${JAVA_PROCESS}`, (runtime, _m, [, commands, envp, dir]) => startProcess(runtime, commands, envp, dir));
  def(RUNTIME, 'gc', '()V', (runtime) => { runtime.record('RUNTIME gc requested; the VM has no garbage collector (Runtime.gc is a hint)'); });

  // ---- Runtime.nativeLoad: the primitive under System.load and SoLoader's SoFileLoader (libcore Runtime.java; returns null on success, else the dlopen error text)
  const nativeLoad = (r, _m, [filename]) => {
    const link = procFdFile(r, r.stringCharacters(filename)), path = link?.path ?? r.stringCharacters(filename);   // a /proc/self/fd/<n> link: the file that descriptor has open (an unlinked one too)
    try {
      if (!link?.deleted && r.jni?.loadPath(path, 'Runtime.nativeLoad')) return null;
      if (r.arm64?.load('load', path, link?.deleted ? link.bytes() : null)) return null;   // an arm64-v8a library run by the ARM64 interpreter when that option is on (src/arm64/glue.js)
      if (r.stubNativeLibrary(path)) return null;
      return `dlopen failed: library "${path}" is not a native library of this device (no wasm32 module is registered for it)`;
    } catch (error) {
      if (error?.value && r.isSubtype(r.typeOf(error.value), 'Ljava/lang/UnsatisfiedLinkError;')) return r.object(error.value).message ?? 'dlopen failed';
      throw error;
    }
  };
  def('Ljava/lang/Runtime;', 'nativeLoad', '(Ljava/lang/String;Ljava/lang/ClassLoader;Ljava/lang/String;)Ljava/lang/String;', nativeLoad, { static: true });
  def('Ljava/lang/Runtime;', 'nativeLoad', '(Ljava/lang/String;Ljava/lang/ClassLoader;)Ljava/lang/String;', nativeLoad, { static: true });

  // ---- android.os.Process (android-13.0.0_r1 Process.java) ----------------------------------------------------------
  const PROCESS = 'Landroid/os/Process;';
  const threadPriorities = platform.threadPriorities ??= new Map(); // tid -> nice value; the single-threaded VM has no scheduler, so priorities are recorded, never enforced (/proc/self/stat reads the main thread's)
  for (const [name, value] of Object.entries({ THREAD_PRIORITY_DEFAULT: 0, THREAD_PRIORITY_LOWEST: 19, THREAD_PRIORITY_BACKGROUND: 10, THREAD_PRIORITY_FOREGROUND: -2, THREAD_PRIORITY_DISPLAY: -4, THREAD_PRIORITY_URGENT_DISPLAY: -8, THREAD_PRIORITY_AUDIO: -16, THREAD_PRIORITY_URGENT_AUDIO: -19, THREAD_PRIORITY_MORE_FAVORABLE: -1, THREAD_PRIORITY_LESS_FAVORABLE: 1, SYSTEM_UID: 1000, FIRST_APPLICATION_UID: 10000, LAST_APPLICATION_UID: 19999, ROOT_UID: 0 }))
    registry.staticField(PROCESS, name, 'I', () => value);
  // Process.myProcessName() (API 33): the app's process name, android:process on <application> (":x" is package-private) or the package name.
  def(PROCESS, 'myProcessName', '()Ljava/lang/String;', () => { const process = platform.manifest?.application?.process, pkg = platform.packageName; return process ? (process.startsWith(':') ? pkg + process : process) : pkg; }, { static: true });
  def(PROCESS, 'myUserHandle', '()Landroid/os/UserHandle;', r => r.dispatch({ owner: 'Landroid/os/UserHandle;', name: 'of', parameters: ['I'], result: 'Landroid/os/UserHandle;', signature: '(I)Landroid/os/UserHandle;' }, [0], 'static'), { static: true });   // the single user (0)
  def(PROCESS, 'is64Bit', '()Z', r => r.arm64 ? 1 : 0, { static: true }); // the VM's native word is wasm32 (Build.SUPPORTED_ABIS = wasm32), so VMRuntime.is64Bit() is false
  const processStart = platform.processStartMs ??= platform.clock.now(); // the virtual process starts when the VM is created; uptime/elapsed clocks both count from VM creation (SystemClock bridge uses platform.clock.now()); /proc/self/stat's starttime
  for (const name of ['getStartUptimeMillis', 'getStartElapsedRealtime', 'getStartRequestedUptimeMillis', 'getStartRequestedElapsedRealtime']) def(PROCESS, name, '()J', () => BigInt(Math.floor(processStart)), { static: true });
  // ---- android.text.TextUtils: the framework DEX carries only the span/ellipsis half of TextUtils; the plain string helpers apps call are reimplemented here from the AOSP bodies
  // (android-13.0.0_r1 TextUtils.java: join, isDigitsOnly, split, concat, getTrimmedLength, htmlEncode). isEmpty/equals stay VM bridges.
  const TEXT_UTILS = 'Landroid/text/TextUtils;', CHARSEQ = 'Ljava/lang/CharSequence;';
  const csText = (r, value) => value === null || value === 0 ? 'null' : r.javaString(value);
  def(TEXT_UTILS, 'join', `(${CHARSEQ}Ljava/lang/Iterable;)${STRING_T}`, (r, _m, [delimiter, tokens]) => {
    if (tokens === null || tokens === 0) r.throwJava('Ljava/lang/NullPointerException;', null);
    const holder = r.object(tokens), parts = [];
    if (holder.list || holder.set || holder.elements) for (const item of r.collectionValues(holder)) parts.push(csText(r, item));   // VM-native collections
    else {
      const call = (owner, name, result, receiver) => r.dispatch({ owner, name, parameters: [], result, signature: `()${result}` }, [receiver], 'virtual');
      const it = call(holder.type, 'iterator', 'Ljava/util/Iterator;', tokens), type = r.typeOf(it);
      while (call(type, 'hasNext', 'Z', it)) parts.push(csText(r, call(type, 'next', 'Ljava/lang/Object;', it)));
    }
    return parts.join(csText(r, delimiter));
  }, { static: true });
  def(TEXT_UTILS, 'join', `(${CHARSEQ}[Ljava/lang/Object;)${STRING_T}`, (r, _m, [delimiter, tokens]) => r.array(tokens).elements.map(item => csText(r, item)).join(csText(r, delimiter)), { static: true });
  def(TEXT_UTILS, 'isDigitsOnly', `(${CHARSEQ})Z`, (r, _m, [text]) => /^[\p{Nd}]*$/u.test(r.javaString(text)) ? 1 : 0, { static: true });
  def(TEXT_UTILS, 'getTrimmedLength', `(${CHARSEQ})I`, (r, _m, [text]) => { const value = r.javaString(text); let start = 0, end = value.length; while (start < end && value.charCodeAt(start) <= 32) start++; while (end > start && value.charCodeAt(end - 1) <= 32) end--; return end - start; }, { static: true });
  def(TEXT_UTILS, 'concat', `([${CHARSEQ})${CHARSEQ}`, (r, _m, [pieces]) => r.array(pieces).elements.map(item => csText(r, item)).join(''), { static: true });
  def(TEXT_UTILS, 'htmlEncode', `(${STRING_T})${STRING_T}`, (r, _m, [text]) => r.stringCharacters(text).replace(/[<>&'"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&#39;', '"': '&quot;' })[c]), { static: true });
  def(TEXT_UTILS, 'split', `(${STRING_T}${STRING_T})[${STRING_T}`, (r, _m, [text, expression]) => {   // String.split(regex): trailing empty strings removed, like TextUtils.split's fast path / Pattern split
    const value = r.stringCharacters(text); if (value.length === 0) { const empty = r.newArray(`[${STRING_T}`, 0); return empty; }
    const parts = value.split(new RegExp(r.stringCharacters(expression))); while (parts.length > 1 && parts.at(-1) === '') parts.pop();
    const array = r.newArray(`[${STRING_T}`, parts.length); r.array(array).elements = parts; return array;
  }, { static: true });
  // android.os.Debug and dalvik.system.VMDebug: src/vm-debug-host.js.
  // java.security.PrivilegedActionException: AccessController.doPrivileged(PrivilegedExceptionAction) wraps checked exceptions of the action in it.
  const PAE = 'Ljava/security/PrivilegedActionException;';
  registry.type(PAE, 'Ljava/lang/Exception;', [], { allocatable: true });
  def(PAE, '<init>', '(Ljava/lang/Exception;)V', (r, _m, [self, exception]) => { r.object(self).cause = exception; r.object(self).message = null; });
  def(PAE, 'getException', '()Ljava/lang/Exception;', (r, _m, [self]) => r.object(self).cause ?? null);
  def(PAE, 'getCause', '()Ljava/lang/Throwable;', (r, _m, [self]) => r.object(self).cause ?? null);

  // ---- android.os.Messenger over the process-local Handler (frameworks/base/core/java/android/os/Messenger.java + Handler.MessengerImpl): a Messenger made from a Handler
  // delivers send(Message) to that handler's queue after stamping Message.sendingUid with Binder.getCallingUid(). Remote messengers (Messenger(IBinder), Parcel
  // transport) need a Binder driver and are not available; they fail explicitly.
  const IMESSENGER = 'android.os.IMessenger', MESSENGER = 'Landroid/os/Messenger;', MESSENGER_IMPL = 'Landroid/os/Handler$MessengerImpl;', HANDLER_TYPE = 'Landroid/os/Handler;', MESSAGE_TYPE = 'Landroid/os/Message;', IBINDER = 'Landroid/os/IBinder;';
  registry.type(MESSENGER, 'Ljava/lang/Object;', ['Landroid/os/Parcelable;'], { allocatable: true }); registry.type(MESSENGER_IMPL, 'Landroid/os/Binder;', [IBINDER], { allocatable: true });
  // Handler.MessengerImpl extends IMessenger.Stub (the framework's class tables name that superclass): the Stub is a Binder implementing IMessenger, so the WebAssembly core lays
  // MessengerImpl out with IBinder in its interfaces (an invoke-interface IBinder.getInterfaceDescriptor on it dispatches).
  registry.type('Landroid/os/IMessenger$Stub;', 'Landroid/os/Binder;', ['Landroid/os/IMessenger;', IBINDER]); registry.interfaces.set('Landroid/os/IMessenger;', ['Landroid/os/IInterface;']);
  const messengerTarget = (runtime, self) => runtime.object(self).messengerTarget ?? runtime.throwJava('Ljava/lang/IllegalStateException;', 'Messenger used before construction');
  const impl = (runtime, handler) => { const object = runtime.object(handler); if (!object.messengerImpl) { object.messengerImpl = runtime.allocate(MESSENGER_IMPL); runtime.object(object.messengerImpl).messengerHandler = handler; runtime.object(object.messengerImpl).binderDescriptor = IMESSENGER; ownBinder(runtime, object.messengerImpl); } return object.messengerImpl; };
  def(MESSENGER, '<init>', `(${HANDLER_TYPE})V`, (r, _m, [self, handler]) => { if (handler === null) r.throwJava('Ljava/lang/NullPointerException;', null); r.object(self).messengerTarget = handler; });
  // Messenger(IBinder) = IMessenger.Stub.asInterface(target): a binder from this process (another Messenger's getBinder(), e.g. a bound
  // service's onBind result) answers queryLocalInterface with its Handler, so send() posts to it directly; only remote binders need a driver.
  def(MESSENGER, '<init>', `(${IBINDER})V`, (r, _m, [self, binder]) => {
    if (binder === null) r.throwJava('Ljava/lang/NullPointerException;', null);
    const handler = r.object(binder).messengerHandler;
    if (handler) { r.object(self).messengerTarget = handler; return; }
    throw new APKError('android.os.Messenger(IBinder): remote messengers need a Binder driver, which the browser VM does not have', { kind: 'binder-unavailable' });
  });
  // Messenger.send is IMessenger.send, a oneway transaction: to a Messenger of another installed package it runs as a transaction from the calling package (the receiving
  // Handler's sendMessageAtTime sees Binder.getCallingUid() of the caller), and Message.sendingUid is the caller's uid, as MessengerImpl.send stamps it.
  def(MESSENGER, 'send', `(${MESSAGE_TYPE})V`, (r, _m, [self, message]) => {
    if (message === null) r.throwJava('Ljava/lang/NullPointerException;', null);
    const target = messengerTarget(r, self), cross = P() ? foreign(r, impl(r, target)) : null;
    r.storeField(r.object(message).fields, `${MESSAGE_TYPE}->sendingUid:I`, cross ? cross.caller.uid : P() ? P().callerEntry(r).uid : platform.virtualProcess.uid);
    const post = () => r.dispatch({ owner: HANDLER_TYPE, name: 'sendMessage', parameters: [MESSAGE_TYPE], result: 'Z', signature: `(${MESSAGE_TYPE})Z` }, [target, message], 'virtual');
    if (cross) P().withCaller(r, cross.caller, post); else post();
  });
  def(MESSENGER_IMPL, 'getInterfaceDescriptor', '()Ljava/lang/String;', () => IMESSENGER);
  // Parcel form (Messenger.writeToParcel / CREATOR): the strong binder of its IMessenger, which a reader wraps again (Messenger(IBinder)); the binder of the VM's own Messenger is the
  // same object on the other side, so a Messenger handed to another package (an Intent extra, an AIDL argument) still reaches its Handler.
  const PARCEL_TYPE = 'Landroid/os/Parcel;', MESSENGER_CREATOR = 'Landroid/os/Messenger$1;', CREATOR_TYPE = 'Landroid/os/Parcelable$Creator;';
  const writeMessenger = (r, messenger, out) => r.dispatch({ owner: PARCEL_TYPE, name: 'writeStrongBinder', parameters: [IBINDER], result: 'V', signature: `(${IBINDER})V` }, [out, messenger === null || messenger === 0 ? null : impl(r, messengerTarget(r, messenger))], 'virtual');
  const readMessenger = (r, input) => {
    const binder = r.dispatch({ owner: PARCEL_TYPE, name: 'readStrongBinder', parameters: [], result: IBINDER, signature: `()${IBINDER}` }, [input], 'virtual');
    if (binder === null || binder === 0) return null;
    const messenger = r.allocate(MESSENGER); r.dispatch({ owner: MESSENGER, name: '<init>', parameters: [IBINDER], result: 'V', signature: `(${IBINDER})V` }, [messenger, binder], 'direct'); return messenger;
  };
  def(MESSENGER, 'writeToParcel', `(${PARCEL_TYPE}I)V`, (r, _m, [self, out]) => writeMessenger(r, self, out));
  def(MESSENGER, 'describeContents', '()I', () => 0);
  def(MESSENGER, 'writeMessengerOrNullToParcel', `(${MESSENGER}${PARCEL_TYPE})V`, (r, _m, [messenger, out]) => writeMessenger(r, messenger, out), { static: true });
  def(MESSENGER, 'readMessengerOrNullFromParcel', `(${PARCEL_TYPE})${MESSENGER}`, (r, _m, [input]) => readMessenger(r, input), { static: true });
  registry.type(MESSENGER_CREATOR, 'Ljava/lang/Object;', [CREATOR_TYPE], { allocatable: true });
  def(MESSENGER_CREATOR, 'createFromParcel', `(${PARCEL_TYPE})Ljava/lang/Object;`, (r, _m, [, input]) => readMessenger(r, input));
  def(MESSENGER_CREATOR, 'newArray', '(I)[Ljava/lang/Object;', (r, _m, [, size]) => r.newArray(`[${MESSENGER}`, size));
  registry.staticField(MESSENGER, 'CREATOR', CREATOR_TYPE, r => r.allocate(MESSENGER_CREATOR));
  def(MESSENGER, 'getBinder', `()${IBINDER}`, (r, _m, [self]) => impl(r, messengerTarget(r, self)));
  def(MESSENGER, 'equals', '(Ljava/lang/Object;)Z', (r, _m, [self, other]) => other !== null && typeof other === 'object' && r.typeOf(other) === MESSENGER && messengerTarget(r, self) === messengerTarget(r, other) ? 1 : 0);
  def(MESSENGER, 'hashCode', '()I', (r, _m, [self]) => r.object(impl(r, messengerTarget(r, self))).id | 0);
  def(PROCESS, 'myTid', '()I', () => platform.virtualProcess.pid, { static: true });
  def(PROCESS, 'setThreadPriority', '(I)V', (_r, _m, [priority]) => { if (priority < -20 || priority > 19) _r.throwJava('Ljava/lang/IllegalArgumentException;', 'Priority ' + priority + ' out of range'); threadPriorities.set(platform.virtualProcess.pid, priority); }, { static: true });
  def(PROCESS, 'setThreadPriority', '(II)V', (r, _m, [tid, priority]) => { if (priority < -20 || priority > 19) r.throwJava('Ljava/lang/IllegalArgumentException;', 'Priority ' + priority + ' out of range'); threadPriorities.set(tid, priority); }, { static: true });
  def(PROCESS, 'getThreadPriority', '(I)I', (_r, _m, [tid]) => threadPriorities.get(tid) ?? 0, { static: true });
  def(PROCESS, 'getElapsedCpuTime', '()J', r => BigInt(Math.floor(processCpuMs(r))), { static: true });   // the process's CPU time (src/process-memory.js), as /proc/self/stat's utime
  def(PROCESS, 'isApplicationUid', '(I)Z', (_r, _m, [uid]) => { const app = uid % 100000; return app >= 10000 && app <= 19999 ? 1 : 0; }, { static: true });
  def(PROCESS, 'killProcess', '(I)V', (r, _m, [pid]) => { throw new APKError(`Process.killProcess(${pid}): the app terminated its own virtual process`, { kind: 'process-killed', pid }); }, { static: true });

  // ---- hidden-API process accessors (android.app.ActivityThread / AppGlobals; android-13.0.0_r1) -------------------
  // ActivityThread.mInitialApplication is assigned after Application.attach() (attachBaseContext) and before Application.onCreate(),
  // so reflective callers inside attachBaseContext observe null exactly as on a device.
  const initialApplication = () => platform.applicationAttached ? platform.application : null;
  def('Landroid/app/ActivityThread;', 'currentApplication', '()Landroid/app/Application;', initialApplication, { static: true });
  def('Landroid/app/ActivityThread;', 'currentPackageName', '()Ljava/lang/String;', () => platform.applicationAttached ? platform.packageName : null, { static: true });
  def('Landroid/app/ActivityThread;', 'currentProcessName', '()Ljava/lang/String;', () => platform.applicationAttached ? platform.packageName : null, { static: true });
  def('Landroid/app/AppGlobals;', 'getInitialApplication', '()Landroid/app/Application;', initialApplication, { static: true });
  def('Landroid/app/AppGlobals;', 'getInitialPackage', '()Ljava/lang/String;', () => platform.applicationAttached ? platform.packageName : null, { static: true });

  // ---- android.widget.ExpandableListView packed-position statics (android-13.0.0_r1 ExpandableListView.java) ------------------------------
  const ELV = 'Landroid/widget/ExpandableListView;';
  const VALUE_NULL = 0x00000000FFFFFFFFn, MASK_TYPE = 0x8000000000000000n, MASK_GROUP = 0x7FFFFFFF00000000n, MASK_CHILD = 0x00000000FFFFFFFFn;
  for (const [name, value] of Object.entries({ PACKED_POSITION_TYPE_GROUP: 0, PACKED_POSITION_TYPE_CHILD: 1, PACKED_POSITION_TYPE_NULL: 2 })) registry.staticField(ELV, name, 'I', () => value);
  registry.staticField(ELV, 'PACKED_POSITION_VALUE_NULL', 'J', () => VALUE_NULL);
  def(ELV, 'getPackedPositionType', '(J)I', (_r, _m, [p]) => p === VALUE_NULL ? 2 : (BigInt.asUintN(64, p) & MASK_TYPE) === MASK_TYPE ? 1 : 0, { static: true });
  def(ELV, 'getPackedPositionGroup', '(J)I', (_r, _m, [p]) => p === VALUE_NULL ? -1 : Number(BigInt.asIntN(32, (BigInt.asUintN(64, p) & MASK_GROUP) >> 32n)), { static: true });
  def(ELV, 'getPackedPositionChild', '(J)I', (_r, _m, [p]) => p === VALUE_NULL || (BigInt.asUintN(64, p) & MASK_TYPE) !== MASK_TYPE ? -1 : Number(BigInt.asIntN(32, BigInt.asUintN(64, p) & MASK_CHILD)), { static: true });
  def(ELV, 'getPackedPositionForChild', '(II)J', (_r, _m, [group, child]) => BigInt.asIntN(64, (1n << 63n) | ((BigInt(group) & 0x7FFFFFFFn) << 32n) | (BigInt(child) & 0xFFFFFFFFn)), { static: true });
  def(ELV, 'getPackedPositionForGroup', '(I)J', (_r, _m, [group]) => BigInt.asIntN(64, (BigInt(group) & 0x7FFFFFFFn) << 32n), { static: true });

  // ---- android.view.KeyEvent static helpers (android-13.0.0_r1 KeyEvent.java) ------------------------------------
  const KEY_EVENT = 'Landroid/view/KeyEvent;';
  PARENTS.set(KEY_EVENT, 'Ljava/lang/Object;');
  // META_MODIFIER_MASK = SHIFT_ON|SHIFT_LEFT_ON|SHIFT_RIGHT_ON|ALT_ON|ALT_LEFT_ON|ALT_RIGHT_ON|SYM_ON|FUNCTION_ON|CTRL_ON|CTRL_LEFT_ON|CTRL_RIGHT_ON|META_ON|META_LEFT_ON|META_RIGHT_ON
  def(KEY_EVENT, 'getModifierMetaStateMask', '()I', () => 0x1 | 0x40 | 0x80 | 0x2 | 0x10 | 0x20 | 0x4 | 0x8 | 0x1000 | 0x2000 | 0x4000 | 0x10000 | 0x20000 | 0x40000, { static: true });

  // ---- android.graphics.PointF static helper (android-13.0.0_r1): length(x, y) = (float) Math.hypot(x, y) ------
  const POINTF = 'Landroid/graphics/PointF;';
  def(POINTF, 'length', '(FF)F', (_r, _m, [x, y]) => floatBits(Math.hypot(bitsFloat(x), bitsFloat(y))), { static: true });

  /** System.getProperty defaults of an Android 13 app process (libcore System.java initUnchangeableSystemProperties/setDefaultChangeableProperties + ActivityThread.setupGraphicsSupport). */
  function initializeSystemProperties(runtime) {
    const pkg = platform.packageName ?? 'app', properties = {
      'java.boot.class.path': '/apex/com.android.art/javalib/core-oj.jar:/apex/com.android.art/javalib/core-libart.jar:/system/framework/framework.jar', 'java.class.path': '.',
      'java.home': '/system', 'java.io.tmpdir': `/data/user/0/${pkg}/cache`, 'java.library.path': '/system/lib64:/system_ext/lib64:/product/lib64:/vendor/lib64',
      'java.runtime.name': 'Android Runtime', 'java.runtime.version': '0.9', 'java.specification.name': 'Dalvik Core Library', 'java.specification.vendor': 'The Android Project', 'java.specification.version': '0.9',
      'java.vendor': 'The Android Project', 'java.vendor.url': 'http://www.android.com/', 'java.version': '0', 'java.vm.info': 'compiled mode', 'java.vm.specification.name': 'Dalvik Virtual Machine Specification',
      'java.vm.specification.vendor': 'The Android Project', 'java.vm.specification.version': '0.9', 'java.vm.vendor': 'The Android Project', 'java.vm.version': '2.1.0',
      'file.encoding': 'UTF-8', 'user.dir': '/', 'user.home': '', 'user.language': 'en', 'user.region': 'US', 'user.locale': 'en-US', 'os.version': '5.15.0-apkweb', 'os.arch': 'wasm32',
      'http.keepAlive': 'false',
    };
    for (const [key, value] of Object.entries(properties)) if (!runtime.javaProperties.has(key)) runtime.javaProperties.set(key, value);
    runtime.javaProperties.set('os.name', 'Linux'); // System.getProperty("os.name") on Android is the kernel name (uname.sysname)
  }
  return { initializeSystemProperties, ...registry, interfaces: registry.interfacesOf };
}
