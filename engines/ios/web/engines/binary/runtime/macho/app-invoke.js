// The app's own methods for a page extension / MCP (matching apk-browser-lab's src/app-invoke.js contract):
//   - listAppMethods(process, args): reads Objective-C methods (class_ro_t, class_rw_ext_t, metaclass class methods)
//     and Swift 5 mangled methods / property getters & setters from Mach-O symtabs without executing guest code.
//   - invokeAppMethod(process, args): executes an ObjC selector (via objc_msgSend) or Swift method/accessor
//     (via ARM64 swiftcc: self in x20, swifterror in x21, sret in x8) on the app's main thread, marshalling JSON
//     arguments and handles, trapping Swift errors and uncaught NSExceptions into { exception }, and decoding
//     the return value into the plugin Values JSON format.
import {
  PluginQueryError,
  handleOf,
  demangleClassName,
  makeMem,
  getClassIndex,
  createReader,
  liveAddress,
} from './plugin-queries.js';
import { RETURN_SENTINEL } from '../engine/cpu.js';
import { utf8 } from '../engine/text.js';

export const INVOKE_LIMITS = Object.freeze({ methods: 200, maxMethods: 2000, args: 32, string: 100_000 });
const fail = (code, message) => new PluginQueryError(code, message);

const fBuf = new DataView(new ArrayBuffer(8));
const f64ToBits = (v) => { fBuf.setFloat64(0, Number(v), true); return fBuf.getBigUint64(0, true); };
const f32ToBits = (v) => { fBuf.setFloat32(0, Number(v), true); return BigInt(fBuf.getUint32(0, true)); };
const bitsToF64 = (u) => { fBuf.setBigUint64(0, BigInt.asUintN(64, u), true); return fBuf.getFloat64(0, true); };
const bitsToF32 = (u) => { fBuf.setUint32(0, Number(BigInt.asUintN(32, u)), true); return fBuf.getFloat32(0, true); };

const SYSTEM_PREFIXES = ['/System/', '/usr/lib/', '/Library/'];
const isSystemImage = (img) => !img || (img.main !== true && SYSTEM_PREFIXES.some((p) => (img.path ?? '').startsWith(p)));

const matcher = (match) => {
  if (match === undefined || match === null || match === '') return () => true;
  const text = String(match).slice(0, 200);
  const regex = /^\/(.+)\/([a-z]*)$/.exec(text);
  if (regex) {
    let re;
    try { re = new RegExp(regex[1], regex[2].replace(/[^imsu]/g, '')); }
    catch { throw fail('bad-args', `Invalid regular expression: ${text}`); }
    return (name) => re.test(name);
  }
  const lower = text.toLowerCase();
  return (name) => name.toLowerCase().includes(lower);
};

// ---- Objective-C type encoding parser -----------------------------------------------------------------------------
const OBJC_TYPE_NAMES = {
  v: 'Void', B: 'Bool', c: 'Int8', C: 'UInt8', s: 'Int16', S: 'UInt16',
  i: 'Int32', I: 'UInt32', l: 'Int32', L: 'UInt32', q: 'Int', Q: 'UInt',
  f: 'Float', d: 'Double', '*': 'CString', '@': 'AnyObject', '#': 'Class', ':': 'Selector',
};

function splitObjcEncodings(enc) {
  const s = String(enc ?? '');
  const parts = [];
  let i = 0;
  while (i < s.length) {
    while (i < s.length && /[0-9rnNoORV]/.test(s[i])) i++;
    if (i >= s.length) break;
    const start = i;
    const ch = s[i];
    if (ch === '^') {
      i++;
      while (i < s.length && /[rnNoORV]/.test(s[i])) i++;
      if (s[i] === '{' || s[i] === '(' || s[i] === '[') {
        const open = s[i], close = open === '{' ? '}' : open === '(' ? ')' : ']';
        let depth = 1; i++;
        while (i < s.length && depth > 0) { if (s[i] === open) depth++; else if (s[i] === close) depth--; i++; }
      } else if (i < s.length) i++;
      parts.push(s.slice(start, i));
      continue;
    }
    if (ch === '{' || ch === '(' || ch === '[') {
      const close = ch === '{' ? '}' : ch === '(' ? ')' : ']';
      let depth = 1; i++;
      while (i < s.length && depth > 0) { if (s[i] === ch) depth++; else if (s[i] === close) depth--; i++; }
      parts.push(s.slice(start, i));
      continue;
    }
    if (ch === '@' && s[i + 1] === '?') {
      i += 2;
      parts.push('@?');
      continue;
    }
    if (ch === '@' && s[i + 1] === '"') {
      i += 2;
      while (i < s.length && s[i] !== '"') i++;
      if (s[i] === '"') i++;
      parts.push(s.slice(start, i));
      continue;
    }
    i++;
    parts.push(s.slice(start, i));
  }
  return parts;
}

function objcTypeLabel(enc) {
  const clean = String(enc ?? '').replace(/^[rnNoORV]+/, '');
  if (!clean) return 'Any';
  if (clean.startsWith('@"')) return clean.slice(2, -1) || 'AnyObject';
  if (clean === '@?') return 'Block';
  if (clean.startsWith('{CGPoint=')) return 'CGPoint';
  if (clean.startsWith('{CGSize=')) return 'CGSize';
  if (clean.startsWith('{CGRect=')) return 'CGRect';
  if (clean.startsWith('{UIEdgeInsets=')) return 'UIEdgeInsets';
  if (clean.startsWith('^')) return `Pointer<${objcTypeLabel(clean.slice(1))}>`;
  return OBJC_TYPE_NAMES[clean] ?? clean;
}

function parseObjcMethodEncoding(enc, selector) {
  const tokens = splitObjcEncodings(enc);
  if (!tokens.length) {
    // Fallback to selector colon count when type encoding is absent
    const colons = (selector.match(/:/g) ?? []).length;
    return { ret: 'v', params: Array(colons).fill('@') };
  }
  const ret = tokens[0] ?? 'v';
  // tokens[1] = self ('@'), tokens[2] = _cmd (':')
  const params = tokens.slice(1).filter((t, idx) => !(idx === 0 && t.startsWith('@')) && !(idx === 1 && t === ':'));
  // More reliably: ObjC method encodings always have ret, @ (self), : (_cmd), then params
  if (tokens.length >= 3 && tokens[1].startsWith('@') && tokens[2] === ':') {
    return { ret, params: tokens.slice(3) };
  }
  return { ret, params };
}

// ---- Swift 5 mangled symbol parser (context + member + parameter/return ABI types) ---------------------------------
const SWIFT_STD_TYPES = {
  y: { code: 'V', label: 'Void' },
  Sb: { code: 'Z', label: 'Bool' },
  Si: { code: 'I64', label: 'Int' },
  Su: { code: 'U64', label: 'UInt' },
  Sd: { code: 'D', label: 'Double' },
  Sf: { code: 'F', label: 'Float' },
  SS: { code: 'SS', label: 'String' },
  s5Int64V: { code: 'I64', label: 'Int64' },
  s6UInt64V: { code: 'U64', label: 'UInt64' },
  s5Int32V: { code: 'I32', label: 'Int32' },
  s6UInt32V: { code: 'U32', label: 'UInt32' },
  s5Int16V: { code: 'I16', label: 'Int16' },
  s6UInt16V: { code: 'U16', label: 'UInt16' },
  s4Int8V: { code: 'I8', label: 'Int8' },
  s5UInt8V: { code: 'U8', label: 'UInt8' },
  '12CoreGraphics7CGFloatV': { code: 'D', label: 'CGFloat' },
  '14CoreFoundation7CGFloatV': { code: 'D', label: 'CGFloat' },
  So7CGPointV: { code: 'CGPoint', label: 'CGPoint' },
  So6CGSizeV: { code: 'CGSize', label: 'CGSize' },
  So6CGRectV: { code: 'CGRect', label: 'CGRect' },
};

const SKIP_SWIFT_SUFFIX = /(?:TA|Ta|To|TO|Tq|TW|Tj|TR|Tr|Tm|WO[a-z]?|Wo[a-z]?|Mn|Ma|MN|Mf|Mm|MF|MV|MXM|WV|WP|Wvd|Mc|Mp|TL|Wl|WL|MR|Md|Ml|ML|vpfi|vpACTK|vpACTk|fA\d*_|\.resume\.\d+|vM)$/;

/**
 * Parses a Swift 5 mangled method or accessor symbol (_$s... / $s...).
 * Returns { contextName, name, labels, isStatic, isGetter, isSetter, params, ret, throws, async, synthetic } or null.
 */
export function parseSwiftMethodSymbol(sym) {
  const raw = String(sym ?? '');
  const m = /^_?\$[sS]/.exec(raw);
  if (!m) return null;
  const text = raw.slice(m[0].length);
  if (SKIP_SWIFT_SUFFIX.test(text) || /f[Uu]\d*_/.test(text) || /\$deferL_/.test(text)) return null;

  let pos = 0;
  const words = [], subs = [];
  const peek = (k = 0) => text[pos + k] ?? '';
  const isDigit = (c) => c >= '0' && c <= '9';
  const isLower = (c) => c >= 'a' && c <= 'z';
  const isUpper = (c) => c >= 'A' && c <= 'Z';
  const natural = () => { let n = ''; while (isDigit(peek())) n += text[pos++]; return n === '' ? -1 : Number(n); };
  const addWords = (slice) => {
    let start = -1;
    for (let i = 0; i <= slice.length; i++) {
      const c = i < slice.length ? slice[i] : '';
      if (start >= 0 && (c === '_' || c === '' || (!isUpper(slice[i - 1]) && isUpper(c)))) {
        if (i - start >= 2 && words.length < 26) words.push(slice.slice(start, i));
        start = -1;
      }
      if (start < 0 && c !== '' && !isDigit(c) && c !== '_') start = i;
    }
  };
  const readIdentifier = () => {
    if (!isDigit(peek())) return null;
    let subst = false;
    if (peek() === '0') { if (peek(1) === '0') return null; pos++; subst = true; }
    let out = '';
    do {
      while (subst && /[A-Za-z]/.test(peek())) {
        const c = text[pos++], i = isLower(c) ? c.charCodeAt(0) - 97 : c.charCodeAt(0) - 65;
        if (isUpper(c)) subst = false;
        if (i >= words.length) return null;
        out += words[i];
      }
      if (peek() === '0') { pos++; break; }
      const n = natural();
      if (n <= 0) { if (out) break; return null; }
      const slice = text.slice(pos, pos + n);
      if (slice.length < n) return null;
      out += slice; addWords(slice); pos += n;
    } while (subst);
    subs.push(out);
    return out;
  };
  const readSubst = () => {
    pos++;
    const got = [];
    let repeat = -1;
    for (;;) {
      const c = peek();
      if (isLower(c) || isUpper(c)) {
        pos++;
        const v = subs[c.charCodeAt(0) - (isLower(c) ? 97 : 65)];
        if (v === undefined) return null;
        for (let k = 0; k < Math.max(1, repeat); k++) got.push(v);
        repeat = -1;
        if (isUpper(c)) return got;
        continue;
      }
      if (c === '_') {
        pos++;
        const v = subs[repeat + 27];
        if (v === undefined) return null;
        got.push(v);
        return got;
      }
      repeat = natural();
      if (repeat < 0) return null;
    }
  };

  // 1. Read nominal context (Module.Type[.NestedType])
  let context = null;
  const mod = readIdentifier();
  if (!mod) return null;
  let curCtx = mod;
  while (pos < text.length) {
    const c = peek();
    if (isDigit(c)) {
      const saved = pos;
      const id = readIdentifier();
      if (!id) { pos = saved; break; }
      const kind = peek();
      if ('CVO'.includes(kind)) {
        pos++;
        curCtx = `${curCtx}.${id}`;
        subs.push(curCtx);
        context = curCtx;
        continue;
      }
      // This identifier is the member name (unless private discriminator follows inside entity)
      pos = saved;
      break;
    }
    break;
  }
  if (!context) return null;

  // 2. Read member name
  const memberName = readIdentifier();
  if (!memberName) return null;
  let synthetic = false;
  if (/^_/.test(memberName) && peek() === 'L' && peek(1) === 'L') {
    pos += 2;
    synthetic = true;
  }
  // Skip generic signatures / extensions on member if present
  if (peek() === 'E') pos++;

  // 3. Determine kind from tail: property getter/setter (`vg`/`vs`/`vgZ`/`vsZ`) or method (`F`/`FZ`/`KF`/`KFZ`/`YaF`)
  const tail = text.slice(pos);
  const propMatch = /^(.*?)v([gs])(Z?)$/.exec(tail);
  if (propMatch) {
    const typeSlice = propMatch[1];
    const kind = propMatch[2];
    const isStatic = propMatch[3] === 'Z';
    const parsedType = parseSwiftTypeExpr(typeSlice, subs, curCtx);
    if (!parsedType) return null;
    if (kind === 'g') {
      return {
        contextName: context, name: memberName, labels: [], isStatic,
        isGetter: true, isSetter: false, params: [], ret: parsedType,
        throws: false, async: false, synthetic, symbol: raw,
      };
    }
    return {
      contextName: context, name: memberName, labels: ['_'], isStatic,
      isGetter: false, isSetter: true, params: [parsedType], ret: { code: 'V', label: 'Void' },
      throws: false, async: false, synthetic, symbol: raw,
    };
  }

  // Method: check trailing modifiers
  let rest = tail;
  let isStatic = false, isThrows = false, isAsync = false;
  if (rest.endsWith('Z')) { isStatic = true; rest = rest.slice(0, -1); }
  if (!rest.endsWith('F')) return null;
  rest = rest.slice(0, -1);
  if (rest.endsWith('Ya')) { isAsync = true; rest = rest.slice(0, -2); }
  if (rest.endsWith('K')) { isThrows = true; rest = rest.slice(0, -1); }
  // Generic method marker `l` at end (cannot invoke arbitrary generic witness calls directly without specialization)
  if (rest.endsWith('l')) return null;

  // Read argument labels before return+param types:
  // Either 'y' (all unlabeled or 0 params) or label identifiers/'_' up to type start
  const labels = [];
  let lp = 0;
  if (rest[0] === 'y') {
    lp = 1;
  } else {
    while (lp < rest.length) {
      if (rest[lp] === '_') {
        labels.push('_');
        lp++;
        if (rest[lp] === '_' || isDigit(rest[lp])) continue;
        break;
      }
      if (isDigit(rest[lp])) {
        const subText = rest.slice(lp);
        const lm = /^(\d+)/.exec(subText);
        const len = Number(lm[1]);
        const end = lm[1].length + len;
        if (len > 0 && end <= subText.length) {
          // Heuristic: if followed by 'V'/'C'/'O' it's a type, not a label!
          const after = subText[end];
          if ('CVO'.includes(after)) break;
          labels.push(subText.slice(lm[1].length, end));
          lp += end;
          if (rest[lp] === '_' || isDigit(rest[lp])) continue;
          break;
        }
      }
      break;
    }
  }

  const sigBody = rest.slice(lp);
  const sig = parseSwiftSignaturePair(sigBody, subs, curCtx);
  if (!sig) return null;
  return {
    contextName: context,
    name: memberName,
    labels: labels.length ? labels : Array(sig.params.length).fill('_'),
    isStatic,
    isGetter: false,
    isSetter: false,
    params: sig.params,
    ret: sig.ret,
    throws: isThrows,
    async: isAsync,
    synthetic,
    symbol: raw,
  };
}

function parseSwiftTypeAt(src, start, subs, curCtx) {
  if (start >= src.length) return null;
  for (const [prefix, info] of Object.entries(SWIFT_STD_TYPES)) {
    if (src.startsWith(prefix, start)) {
      return { type: { ...info }, next: start + prefix.length };
    }
  }
  const c = src[start];
  if (c === 'A') {
    // Substitution like AA / AC / AB
    const nextChar = src[start + 1];
    if (nextChar && /[A-Z]/.test(nextChar)) {
      const idx = nextChar.charCodeAt(0) - 65;
      const resolved = subs[idx] ?? curCtx;
      if (src[start + 2] === 'C') return { type: { code: '@', label: resolved, className: resolved }, next: start + 3 };
      if (src[start + 2] === 'O' || src[start + 2] === 'V') return { type: { code: 'STRUCT', label: resolved, className: resolved }, next: start + 3 };
      return { type: { code: '@', label: resolved, className: resolved }, next: start + 2 };
    }
  }
  if (c === 'S') {
    const k = src[start + 1];
    if (k === 'o') {
      // ObjC type So<len><Name>C|V
      const m = /^So(\d+)([A-Za-z_]\w*)([CV])/.exec(src.slice(start));
      if (m) {
        const clsName = m[2].slice(0, Number(m[1]));
        const code = m[3] === 'C' ? '@' : 'STRUCT';
        return { type: { code, label: clsName, className: clsName }, next: start + m[0].length };
      }
    }
    if (k === 'a' && src[start + 2] === 'y') {
      // Array<T>: Say<T>G
      const inner = parseSwiftTypeAt(src, start + 3, subs, curCtx);
      if (inner && src[inner.next] === 'G') {
        return { type: { code: 'ARRAY', label: `[${inner.type.label}]`, elem: inner.type }, next: inner.next + 1 };
      }
    }
    if (k === 'h' && src[start + 2] === 'y') {
      const inner = parseSwiftTypeAt(src, start + 3, subs, curCtx);
      if (inner && src[inner.next] === 'G') {
        return { type: { code: 'SET', label: `Set<${inner.type.label}>`, elem: inner.type }, next: inner.next + 1 };
      }
    }
    if (k === 'q') {
      // Optional<T>: <T>Sg ... handled postfix, or prefix
    }
  }
  if (c === 'y' && src.startsWith('yXl', start)) {
    return { type: { code: '@', label: 'AnyObject' }, next: start + 3 };
  }
  if (isDigitStr(c)) {
    // Module + Type or Type in same module (with AA prefix handled above)
    const m1 = /^(\d+)/.exec(src.slice(start));
    const l1 = Number(m1[1]);
    const s1 = src.slice(start + m1[1].length, start + m1[1].length + l1);
    let at = start + m1[1].length + l1;
    if (src[at] && 'CVO'.includes(src[at])) {
      const kind = src[at];
      return { type: { code: kind === 'C' ? '@' : 'STRUCT', label: s1, className: s1 }, next: at + 1 };
    }
    const m2 = /^(\d+)/.exec(src.slice(at));
    if (m2) {
      const l2 = Number(m2[1]);
      const s2 = src.slice(at + m2[1].length, at + m2[1].length + l2);
      at += m2[1].length + l2;
      if (src[at] && 'CVO'.includes(src[at])) {
        const full = `${s1}.${s2}`;
        return { type: { code: src[at] === 'C' ? '@' : 'STRUCT', label: full, className: full }, next: at + 1 };
      }
    }
  }
  return null;
}

const isDigitStr = (c) => c >= '0' && c <= '9';

function parseSwiftTypeExpr(src, subs, curCtx) {
  const first = parseSwiftTypeAt(src, 0, subs, curCtx);
  if (!first) return null;
  let cur = first;
  while (cur.next < src.length && src[cur.next] === 'S' && src[cur.next + 1] === 'g') {
    cur = { type: { code: 'OPT', label: `${cur.type.label}?`, inner: cur.type }, next: cur.next + 2 };
  }
  return cur.next === src.length ? cur.type : null;
}

function parseSwiftSignaturePair(sigBody, subs, curCtx) {
  const retParsed = parseSwiftTypeAt(sigBody, 0, subs, curCtx);
  if (!retParsed) return null;
  let at = retParsed.next;
  let ret = retParsed.type;
  while (at < sigBody.length && sigBody[at] === 'S' && sigBody[at + 1] === 'g') {
    ret = { code: 'OPT', label: `${ret.label}?`, inner: ret };
    at += 2;
  }
  const paramStr = sigBody.slice(at);
  if (!paramStr || paramStr === 'y') return { ret, params: [] };
  if (paramStr.endsWith('t')) {
    // Tuple of 2+ params: parse elements left-to-right until trailing 't'
    const inner = paramStr.slice(0, -1);
    const params = [];
    let p = 0;
    while (p < inner.length) {
      const t = parseSwiftTypeAt(inner, p, subs, curCtx);
      if (!t) return null;
      let type = t.type;
      p = t.next;
      while (p < inner.length && inner[p] === 'S' && inner[p + 1] === 'g') {
        type = { code: 'OPT', label: `${type.label}?`, inner: type };
        p += 2;
      }
      if (inner[p] === '_') p++; // tuple element separator
      params.push(type);
    }
    return { ret, params };
  }
  const single = parseSwiftTypeExpr(paramStr, subs, curCtx);
  if (!single) return null;
  return { ret, params: [single] };
}

// ---- Per-process Swift method index from Mach-O symtabs -----------------------------------------------------------
function getSwiftMethodIndex(process) {
  const dyld = process.dyld;
  const imgCount = dyld?.images?.length ?? 0;
  if (process._pluginSwiftMethodIndex && process._pluginSwiftMethodIndex.imgCount === imgCount) {
    return process._pluginSwiftMethodIndex;
  }
  const byContext = new Map(); // contextName -> method[]
  for (const img of dyld?.images ?? []) {
    if (isSystemImage(img)) continue;
    const symtab = img.m?.symtab;
    const bytes = img.m?.bytes;
    if (!symtab || !bytes) continue;
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const strEnd = symtab.stroff + symtab.strsize;
    if (symtab.symoff + 16 * symtab.nsyms > bytes.length || strEnd > bytes.length) continue;
    for (let i = 0, off = symtab.symoff; i < symtab.nsyms; i++, off += 16) {
      const nType = bytes[off + 4];
      if ((nType & 0xe0) !== 0 || (nType & 0x0e) !== 0x0e) continue; // defined in section
      const strx = dv.getUint32(off, true);
      if (!strx) continue;
      let end = symtab.stroff + strx;
      while (end < strEnd && bytes[end] !== 0) end++;
      const name = utf8.decode(bytes.subarray(symtab.stroff + strx, end));
      if (!name.startsWith('_$s') && !name.startsWith('$s')) continue;
      const parsed = parseSwiftMethodSymbol(name);
      if (!parsed) continue;
      const addr = Number(dv.getBigUint64(off + 8, true)) + img.slide;
      if (!addr || addr < 0x10000000) continue;
      parsed.address = addr;
      parsed.image = img.shortName ?? null;
      let list = byContext.get(parsed.contextName);
      if (!list) byContext.set(parsed.contextName, (list = []));
      list.push(parsed);
    }
  }
  const index = { imgCount, byContext };
  process._pluginSwiftMethodIndex = index;
  return index;
}

// ---- Target resolution & method listing ---------------------------------------------------------------------------
function resolveTargetClass(process, { handle, className }) {
  const idx = getClassIndex(process);
  const m = makeMem(process);
  if (className !== undefined && className !== null && String(className).trim() !== '') {
    const q = String(className).trim();
    const low = q.toLowerCase();
    const cls = idx.byName.get(q)?.[0]
      ?? [...idx.byAddr.values()].find((c) => c.name === q || c.rawName === q || c.name.toLowerCase() === low || c.name.split('.').pop()?.toLowerCase() === low)
      ?? null;
    const swiftIdx = getSwiftMethodIndex(process);
    const swiftCtx = swiftIdx.byContext.has(q)
      ? q
      : [...swiftIdx.byContext.keys()].find((k) => k === q || k.toLowerCase() === low || k.split('.').pop()?.toLowerCase() === low) ?? null;
    if (!cls && !swiftCtx) throw fail('no-class', `Class or type not found: ${q}`);
    return { cls, swiftCtx: swiftCtx ?? cls?.name ?? q, receiverAddr: 0 };
  }
  if (!handle) throw fail('bad-args', 'Pass a handle (from lab.viewModels(), lab.instances(), ...) or { static: "Module.Class" }.');
  const addr = liveAddress(process, handle);
  const cls = idx.resolveIsa(m.u64(addr));
  if (!cls) throw fail('bad-handle', `Handle ${handle} does not point to a known ObjC/Swift object.`);
  return { cls, swiftCtx: cls.name, receiverAddr: addr };
}

function collectMethods(process, start, { inherited = true, synthetic = false } = {}) {
  const idx = getClassIndex(process);
  const swiftIdx = getSwiftMethodIndex(process);
  const out = [];
  const seen = new Set();

  const addSwiftFor = (ctxName, isSuper = false) => {
    const list = swiftIdx.byContext.get(ctxName) ?? [];
    for (const sm of list) {
      if (!synthetic && sm.synthetic) continue;
      if (sm.isGetter) {
        const sig = `()->${sm.ret.label}`;
        const key = `swift:get:${sm.name}:${sig}`;
        if (!seen.has(key)) {
          seen.add(key);
          out.push({
            kind: 'swift',
            name: sm.name,
            aliases: [sm.name],
            signature: sig,
            parameters: [],
            paramSpecs: [],
            retSpec: sm.ret,
            returns: sm.ret.label,
            static: sm.isStatic,
            visibility: 'public',
            declaredIn: ctxName,
            abstract: false,
            async: false,
            throws: false,
            symbol: sm.symbol,
            address: sm.address,
            accessor: 'getter',
          });
        }
      } else if (sm.isSetter) {
        const setterName = `set${sm.name[0].toUpperCase()}${sm.name.slice(1)}`;
        const sig = `(${sm.params[0].label})->Void`;
        const key = `swift:set:${sm.name}:${sig}`;
        if (!seen.has(key)) {
          seen.add(key);
          out.push({
            kind: 'swift',
            name: setterName,
            aliases: [setterName, sm.name],
            signature: sig,
            parameters: [sm.params[0].label],
            paramSpecs: sm.params,
            retSpec: sm.ret,
            returns: 'Void',
            static: sm.isStatic,
            visibility: 'public',
            declaredIn: ctxName,
            abstract: false,
            async: false,
            throws: false,
            symbol: sm.symbol,
            address: sm.address,
            accessor: 'setter',
          });
        }
      } else {
        const sig = `(${sm.params.map((p) => p.label).join(',')})->${sm.ret.label}`;
        const labeled = sm.labels.every((l) => l === '_')
          ? sm.name
          : `${sm.name}(${sm.labels.map((l) => `${l}:`).join('')})`;
        const key = `swift:${sm.isStatic ? '+' : '-'}:${labeled}:${sig}`;
        if (!seen.has(key)) {
          seen.add(key);
          out.push({
            kind: 'swift',
            name: sm.name,
            aliases: [...new Set([sm.name, labeled, sm.symbol])],
            signature: sig,
            parameters: sm.params.map((p) => p.label),
            paramSpecs: sm.params,
            retSpec: sm.ret,
            returns: sm.ret.label,
            static: sm.isStatic,
            visibility: 'public',
            declaredIn: ctxName,
            abstract: false,
            async: sm.async,
            throws: sm.throws,
            symbol: sm.symbol,
            address: sm.address,
          });
        }
      }
    }
    void isSuper;
  };

  if (start.swiftCtx) addSwiftFor(start.swiftCtx, false);

  let cur = start.cls;
  const targetIsSystem = !!start.cls?.library;
  for (let depth = 0; cur && depth < (inherited === false ? 1 : 24); depth++) {
    if (cur !== start.cls && cur.library && inherited !== 'all' && !targetIsSystem) break;
    if (cur.name && cur.name !== start.swiftCtx) addSwiftFor(cur.name, depth > 0);
    const allObjc = [...(cur.methods ?? []), ...(cur.classMethods ?? [])];
    for (const om of allObjc) {
      const parsed = parseObjcMethodEncoding(om.signature, om.name);
      const isStatic = !!om.static;
      const key = `objc:${isStatic ? '+' : '-'}:${om.name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        kind: 'objc',
        name: om.name,
        aliases: [om.name, `${isStatic ? '+' : '-'}[${cur.name} ${om.name}]`],
        selector: om.name,
        signature: om.signature || '',
        parameters: parsed.params.map(objcTypeLabel),
        paramEncs: parsed.params,
        retEnc: parsed.ret,
        returns: objcTypeLabel(parsed.ret),
        static: isStatic,
        visibility: 'public',
        declaredIn: cur.name,
        abstract: false,
        async: false,
        throws: false,
        imp: om.imp || 0,
      });
    }
    cur = cur.superAddr ? idx.inspectClass(cur.superAddr) : null;
  }

  return out;
}

/**
 * Lists Swift & Objective-C methods of a handle or class name.
 * Contract matches apk-browser-lab's listMethods: { className, methods, more }.
 */
export function listAppMethods(process, args = {}) {
  if (!process || !process.memory) throw fail('no-app', 'No app is running.');
  const start = resolveTargetClass(process, args);
  const all = collectMethods(process, start, { inherited: args.inherited, synthetic: !!args.synthetic });
  const named = matcher(args.match);
  const limit = Math.max(1, Math.min(INVOKE_LIMITS.maxMethods, Math.floor(Number(args.limit) || INVOKE_LIMITS.methods)));
  const methods = [];
  let more = 0;
  for (const m of all) {
    if (args.static === true && !m.static) continue;
    if (args.static === false && m.static) continue;
    if (Number.isFinite(args.parameters) && m.parameters.length !== args.parameters) continue;
    if (!named(m.name) && !(m.aliases?.some(named))) continue;
    if (methods.length >= limit) { more++; continue; }
    methods.push({
      name: m.name,
      signature: m.signature,
      parameters: m.parameters,
      returns: m.returns,
      static: m.static,
      visibility: m.visibility,
      declaredIn: m.declaredIn,
      abstract: false,
      async: m.async,
      throws: m.throws,
      kind: m.kind,
      ...(m.symbol ? { symbol: m.symbol } : {}),
    });
  }
  return { className: start.cls?.name ?? start.swiftCtx, methods, more };
}

// ---- Method resolution for invoke ---------------------------------------------------------------------------------
export function resolveInvokableMethod(process, args = {}) {
  const start = resolveTargetClass(process, args);
  const className = start.cls?.name ?? start.swiftCtx;
  const rawMethod = String(args.method ?? '').trim();
  if (!rawMethod || rawMethod.length > 300) throw fail('bad-args', 'Pass the method name or selector.');
  const all = collectMethods(process, start, { inherited: 'all', synthetic: true });
  const wantedSig = args.signature ? String(args.signature).replace(/\s+/g, '') : null;
  const hasExplicitArgs = Array.isArray(args.args);
  const count = hasExplicitArgs ? args.args.length : 0;

  let candidates = all.filter((m) =>
    m.name === rawMethod ||
    m.symbol === rawMethod ||
    m.selector === rawMethod ||
    m.aliases?.includes(rawMethod)
  );
  if (wantedSig) {
    const bySig = candidates.filter((m) => m.signature.replace(/\s+/g, '') === wantedSig || m.symbol === wantedSig || m.accessor === wantedSig);
    if (bySig.length === 1) return { start, method: bySig[0], className };
    if (bySig.length > 1) {
      const byCount = hasExplicitArgs ? bySig.filter((m) => m.parameters.length === count) : bySig;
      if (byCount.length === 1) return { start, method: byCount[0], className };
      return { start, method: bySig[0], className };
    }
    throw fail('no-method', `${className}.${rawMethod} does not match signature ${wantedSig}${candidates.length ? `; available: ${candidates.map((c) => c.signature).join(', ')}` : ''}`);
  }
  if (!candidates.length) {
    throw fail('no-method', `Method not found: ${className}.${rawMethod} (use lab.methods to list available methods)`);
  }
  if (candidates.length === 1) return { start, method: candidates[0], className };
  if (args.forHook && !hasExplicitArgs) {
    throw fail('ambiguous', `${className}.${rawMethod} has ${candidates.length} overloads: pass { signature } (${candidates.map((c) => c.signature).join(', ')})`);
  }
  const byCount = candidates.filter((m) => m.parameters.length === count);
  if (byCount.length === 1) return { start, method: byCount[0], className };
  // Prefer non-synthetic, non-getter when ambiguous by count (e.g. setter vs getter)
  const nonGetter = byCount.filter((m) => m.accessor !== 'getter');
  if (nonGetter.length === 1) return { start, method: nonGetter[0], className };
  if (!byCount.length) {
    const expected = [...new Set(candidates.map((c) => c.parameters.length))].join(' or ');
    throw fail('bad-args', `${className}.${rawMethod} expects ${expected} argument(s), not ${count}`);
  }
  throw fail('ambiguous', `${className}.${rawMethod} has ${byCount.length} overloads for ${count} argument(s): pass { signature } (${byCount.map((c) => c.signature).join(', ')})`);
}

// ---- Guest call helpers (CFString, Swift String, NSNumber, AutoreleasePool) ---------------------------------------
export function lookupSym(process, name) {
  const dyld = process.dyld;
  if (!dyld) return 0;
  return dyld.flatLookup(name)?.value ?? dyld.flatLookup(`_${name}`)?.value ?? 0;
}

function makeSwiftSmallString(str) {
  const bytes = new TextEncoder().encode(str);
  if (bytes.length > 15) return null;
  let lo = 0n, hi = 0x2000000000000000n | (BigInt(bytes.length) << 56n);
  for (let i = 0; i < bytes.length; i++) {
    if (i < 8) lo |= BigInt(bytes[i]) << BigInt(i * 8);
    else hi |= BigInt(bytes[i]) << BigInt((i - 8) * 8);
  }
  return [lo, hi];
}

export function makeObjcString(process, str, tempAllocs) {
  const bytes = new TextEncoder().encode(str);
  const cfCreate = lookupSym(process, '_CFStringCreateWithBytes');
  if (cfCreate) {
    const buf = process.malloc(Math.max(1, bytes.length));
    if (bytes.length) process.memory.copyIn(buf, bytes);
    tempAllocs.push(buf);
    const cfStr = Number(process.call(cfCreate, [0n, BigInt(buf), BigInt(bytes.length), 0x08000100n /* kCFStringEncodingUTF8 */, 0n]));
    if (cfStr) return cfStr;
  }
  const nsStringCls = lookupSym(process, '_OBJC_CLASS_$_NSString');
  const msgSend = lookupSym(process, '_objc_msgSend');
  const selAlloc = registerSelector(process, 'stringWithUTF8String:');
  if (nsStringCls && msgSend && selAlloc) {
    const cstr = process.allocString(str);
    tempAllocs.push(cstr);
    return Number(process.call(msgSend, [BigInt(nsStringCls), BigInt(selAlloc), BigInt(cstr)]));
  }
  throw fail('unsupported', 'Cannot allocate NSString in this process (CFStringCreateWithBytes / NSString unavailable).');
}

function makeSwiftStringPair(process, str, tempAllocs, immortalAllocs) {
  const small = makeSwiftSmallString(str);
  if (small) return small;
  const bridgeFn = lookupSym(process, '_$sSS10FoundationE36_unconditionallyBridgeFromObjectiveCySSSo8NSStringCSgFZ');
  if (bridgeFn) {
    const cfStr = makeObjcString(process, str, tempAllocs);
    const cpu = process.cpu;
    const saved = cpu.saveContext();
    try {
      cpu.x[0] = BigInt(cfStr);
      cpu.x[30] = BigInt(RETURN_SENTINEL);
      cpu.pc = bridgeFn;
      const out = cpu.run(RETURN_SENTINEL);
      if (out === 'done') {
        const pair = [cpu.x[0], cpu.x[1]];
        const cfRelease = lookupSym(process, '_CFRelease');
        if (cfRelease) process.call(cfRelease, [BigInt(cfStr)]);
        return pair;
      }
    } finally {
      cpu.restoreContext(saved);
    }
  }
  // Pure Swift fallback without Foundation: immortal UTF-8 buffer via builtinStringLiteral
  const bytes = new TextEncoder().encode(str);
  const ascii = bytes.every((b) => b < 0x80) ? 1n : 0n;
  const buf = process.malloc(bytes.length + 1);
  process.memory.copyIn(buf, bytes);
  process.memory.setByte(buf + bytes.length, 0);
  immortalAllocs.push(buf);
  const litFn = lookupSym(process, '_$sSS21_builtinStringLiteral17utf8CodeUnitCount7isASCIISSBp_BwBi1_tcfC');
  if (litFn) {
    const cpu = process.cpu;
    const saved = cpu.saveContext();
    try {
      cpu.x[0] = BigInt(buf);
      cpu.x[1] = BigInt(bytes.length);
      cpu.x[2] = ascii;
      cpu.x[30] = BigInt(RETURN_SENTINEL);
      cpu.pc = litFn;
      if (cpu.run(RETURN_SENTINEL) === 'done') return [cpu.x[0], cpu.x[1]];
    } finally {
      cpu.restoreContext(saved);
    }
  }
  throw fail('unsupported', 'Cannot construct >15-byte Swift String in this process.');
}

export function registerSelector(process, selName) {
  const selFn = lookupSym(process, '_sel_registerName') || lookupSym(process, '__dyld_lab_register_selector');
  if (!selFn) return 0;
  const s = process.allocString(selName);
  const sel = Number(process.call(selFn, [BigInt(s), 1n]));
  return sel;
}

function marshalSwiftArg(process, spec, value, index, tempAllocs, immortalAllocs) {
  const where = index < 0 ? `return value (${spec.label})` : `argument ${index + 1} (${spec.label})`;
  const bad = (msg) => fail('bad-args', `${where}: ${msg}`);
  const code = spec.code;
  if (code === 'OPT') {
    if (value === null || value === undefined) {
      if (spec.inner.code === 'SS') return { gpr: [0n, 0xe000000000000000n] };
      if (spec.inner.code === '@') return { gpr: [0n] };
      if (spec.inner.code === 'Z') return { gpr: [2n] };
    }
    if (spec.inner.code === 'SS' || spec.inner.code === '@') {
      return marshalSwiftArg(process, spec.inner, value, index, tempAllocs, immortalAllocs);
    }
    const innerRes = marshalSwiftArg(process, spec.inner, value, index, tempAllocs, immortalAllocs);
    if (innerRes.gpr) return { gpr: [...innerRes.gpr, 0n] };
    return innerRes;
  }
  if (code === 'Z') {
    if (typeof value !== 'boolean' && value !== 0 && value !== 1) throw bad('expected true or false');
    return { gpr: [value ? 1n : 0n] };
  }
  if (/^[IU](?:8|16|32|64)$/.test(code)) {
    const raw = value && typeof value === 'object' && value.long !== undefined ? value.long : value;
    if (typeof raw === 'number' && !Number.isSafeInteger(raw)) throw bad('integer beyond 2^53 must be passed as string or { long: "..." }');
    let big;
    try { big = BigInt(raw); } catch { throw bad('expected an integer'); }
    return { gpr: [BigInt.asUintN(64, big)] };
  }
  if (code === 'F') {
    if (typeof value !== 'number') throw bad('expected a number');
    return { fpr: [{ kind: 's', bits: f32ToBits(value) }] };
  }
  if (code === 'D') {
    if (typeof value !== 'number') throw bad('expected a number');
    return { fpr: [{ kind: 'd', bits: f64ToBits(value) }] };
  }
  if (code === 'SS') {
    if (typeof value !== 'string') throw bad('expected a string');
    if (value.length > INVOKE_LIMITS.string) throw bad(`string longer than ${INVOKE_LIMITS.string} chars`);
    return { gpr: makeSwiftStringPair(process, value, tempAllocs, immortalAllocs) };
  }
  if (code === 'CGPoint' || code === 'CGSize') {
    if (!value || typeof value !== 'object') throw bad(`expected { x, y } or { width, height }`);
    const a = code === 'CGPoint' ? Number(value.x) : Number(value.width);
    const b = code === 'CGPoint' ? Number(value.y) : Number(value.height);
    if (!Number.isFinite(a) || !Number.isFinite(b)) throw bad('expected finite numbers');
    return { fpr: [{ kind: 'd', bits: f64ToBits(a) }, { kind: 'd', bits: f64ToBits(b) }] };
  }
  if (code === 'CGRect') {
    if (!value || typeof value !== 'object') throw bad('expected { x, y, width, height }');
    const nums = [value.x, value.y, value.width, value.height].map(Number);
    if (!nums.every(Number.isFinite)) throw bad('expected finite x, y, width, height');
    return { fpr: nums.map((n) => ({ kind: 'd', bits: f64ToBits(n) })) };
  }
  if (code === '@') {
    if (value === null || value === undefined) return { gpr: [0n] };
    if (typeof value === 'string' && !/^h[0-9a-f]+\./i.test(value)) {
      return { gpr: [BigInt(makeObjcString(process, value, tempAllocs))] };
    }
    const handle = typeof value === 'string' ? value : value?.$handle ?? value?.handle;
    if (!handle) throw bad('expected an object handle or null');
    const addr = liveAddress(process, handle);
    return { gpr: [BigInt(addr)] };
  }
  throw fail('unsupported', `${where}: parameter type "${spec.label}" is not supported by lab.invoke`);
}

function marshalObjcArg(process, enc, value, index, tempAllocs) {
  const clean = String(enc ?? '').replace(/^[rnNoORV]+/, '');
  const where = index < 0 ? `return value (${objcTypeLabel(clean)})` : `argument ${index + 1} (${objcTypeLabel(clean)})`;
  const bad = (msg) => fail('bad-args', `${where}: ${msg}`);
  const intArg = (min, max) => {
    const raw = value && typeof value === 'object' && value.long !== undefined ? value.long : value;
    if (typeof raw === 'number' && !Number.isSafeInteger(raw)) throw bad('integer beyond 2^53 must be passed as string or { long: "..." }');
    let big;
    try { big = BigInt(raw); } catch { throw bad('expected an integer'); }
    if (big < min || big > max) throw bad(`expected integer between ${min} and ${max}`);
    return { gpr: [BigInt.asUintN(64, big)] };
  };
  switch (clean) {
    case 'B': case 'c':
      if (typeof value === 'boolean') return { gpr: [value ? 1n : 0n] };
      if (clean === 'B') { if (value !== 0 && value !== 1) throw bad('expected true or false'); return { gpr: [value ? 1n : 0n] }; }
      return intArg(-128n, 127n);
    case 'C': return intArg(0n, 255n);
    case 's': return intArg(-32768n, 32767n);
    case 'S': return intArg(0n, 65535n);
    case 'i': case 'l': return intArg(-2147483648n, 2147483647n);
    case 'I': case 'L': return intArg(0n, 4294967295n);
    case 'q': return intArg(-(2n ** 63n), (2n ** 63n) - 1n);
    case 'Q': return intArg(0n, (2n ** 64n) - 1n);
    case 'f':
      if (typeof value !== 'number') throw bad('expected a number');
      return { fpr: [{ kind: 's', bits: f32ToBits(value) }] };
    case 'd':
      if (typeof value !== 'number') throw bad('expected a number');
      return { fpr: [{ kind: 'd', bits: f64ToBits(value) }] };
    case '*': {
      if (value === null || value === undefined) return { gpr: [0n] };
      if (typeof value !== 'string') throw bad('expected a string or null');
      const p = process.allocString(value);
      tempAllocs.push(p);
      return { gpr: [BigInt(p)] };
    }
    case ':': {
      if (typeof value !== 'string') throw bad('expected selector string');
      return { gpr: [BigInt(registerSelector(process, value))] };
    }
  }
  if (clean.startsWith('{CGPoint=')) {
    if (!value || typeof value !== 'object') throw bad('expected { x, y }');
    return { fpr: [{ kind: 'd', bits: f64ToBits(value.x) }, { kind: 'd', bits: f64ToBits(value.y) }] };
  }
  if (clean.startsWith('{CGSize=')) {
    if (!value || typeof value !== 'object') throw bad('expected { width, height }');
    return { fpr: [{ kind: 'd', bits: f64ToBits(value.width) }, { kind: 'd', bits: f64ToBits(value.height) }] };
  }
  if (clean.startsWith('{CGRect=')) {
    if (!value || typeof value !== 'object') throw bad('expected { x, y, width, height }');
    return { fpr: [value.x, value.y, value.width, value.height].map((n) => ({ kind: 'd', bits: f64ToBits(n) })) };
  }
  if (clean.startsWith('@') || clean === '#') {
    if (value === null || value === undefined) return { gpr: [0n] };
    if (typeof value === 'string' && !/^h[0-9a-f]+\./i.test(value)) {
      return { gpr: [BigInt(makeObjcString(process, value, tempAllocs))] };
    }
    if (typeof value === 'number' || typeof value === 'boolean') {
      const cfNum = lookupSym(process, '_CFNumberCreate');
      if (typeof value === 'boolean') {
        const kTrue = lookupSym(process, '_kCFBooleanTrue'), kFalse = lookupSym(process, '_kCFBooleanFalse');
        if (kTrue && kFalse) {
          const ptr = process.memory.readPtr(value ? kTrue : kFalse);
          if (ptr) return { gpr: [BigInt(ptr)] };
        }
      }
      if (cfNum) {
        const buf = process.malloc(8); tempAllocs.push(buf);
        const isInt = Number.isInteger(value) && value >= -2147483648 && value <= 2147483647;
        if (isInt) process.memory.write64(buf, BigInt(value));
        else process.memory.setFloat64(buf, value);
        const numPtr = Number(process.call(cfNum, [0n, isInt ? 4n /* kCFNumberSInt64Type */ : 6n /* kCFNumberFloat64Type */, BigInt(buf)]));
        if (numPtr) return { gpr: [BigInt(numPtr)] };
      }
    }
    const handle = typeof value === 'string' ? value : value?.$handle ?? value?.handle;
    if (!handle) throw bad('expected a handle, string, number, or null');
    const addr = liveAddress(process, handle);
    return { gpr: [BigInt(addr)] };
  }
  throw fail('unsupported', `${where}: parameter encoding "${clean}" is not supported by lab.invoke`);
}

export function decodeReturnValue(process, method, cpu, options = {}) {
  const reader = createReader(process);
  const m = reader.m;
  const decodeObj = (addr) => {
    if (!addr) return { value: null, handle: null };
    if (!m.ok(addr, 8)) return { value: `0x${addr.toString(16)}`, handle: null };
    const res = reader.viewObject(addr, { depth: 1, ...options });
    return { value: res.value, handle: handleOf(process, addr) };
  };

  if (method.kind === 'swift') {
    const code = method.retSpec.code;
    if (code === 'V') return { value: null, returns: 'void' };
    if (code === 'Z') return { value: (cpu.x[0] & 1n) !== 0n, returns: 'Bool' };
    if (/^I(8|16|32|64)$/.test(code)) {
      const signed = BigInt.asIntN(64, cpu.x[0]);
      const val = signed >= BigInt(Number.MIN_SAFE_INTEGER) && signed <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(signed) : String(signed);
      return { value: val, returns: method.retSpec.label };
    }
    if (/^U(8|16|32|64)$/.test(code)) {
      const u = BigInt.asUintN(64, cpu.x[0]);
      const val = u <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(u) : String(u);
      return { value: val, returns: method.retSpec.label };
    }
    if (code === 'F') return { value: cpu.getS(0), returns: method.retSpec.label };
    if (code === 'D') return { value: cpu.getD(0), returns: method.retSpec.label };
    if (code === 'CGPoint') return { value: { x: cpu.getD(0), y: cpu.getD(1) }, returns: 'CGPoint' };
    if (code === 'CGSize') return { value: { width: cpu.getD(0), height: cpu.getD(1) }, returns: 'CGSize' };
    if (code === 'CGRect') return { value: { x: cpu.getD(0), y: cpu.getD(1), width: cpu.getD(2), height: cpu.getD(3) }, returns: 'CGRect' };
    if (code === 'SS') {
      const tmp = process.malloc(16);
      try {
        m.mem.write64(tmp, cpu.x[0]);
        m.mem.write64(tmp + 8, cpu.x[1]);
        return { value: reader.readSwiftString(tmp, INVOKE_LIMITS.string) ?? null, returns: 'String' };
      } finally {
        process.free(tmp);
      }
    }
    if (code === '@') {
      const addr = Number(cpu.x[0] & 0x00ffffffffffffffn);
      const { value, handle } = decodeObj(addr);
      return { value, returns: method.retSpec.label, ...(handle ? { handle } : {}) };
    }
    if (code === 'OPT') {
      if (method.retSpec.inner.code === 'SS') {
        if ((cpu.x[1] & 0xf000000000000000n) === 0xe000000000000000n && cpu.x[0] === 0n) return { value: null, returns: method.retSpec.label };
        const tmp = process.malloc(16);
        try {
          m.mem.write64(tmp, cpu.x[0]);
          m.mem.write64(tmp + 8, cpu.x[1]);
          return { value: reader.readSwiftString(tmp, INVOKE_LIMITS.string) ?? null, returns: method.retSpec.label };
        } finally {
          process.free(tmp);
        }
      }
      if (method.retSpec.inner.code === '@') {
        const addr = Number(cpu.x[0] & 0x00ffffffffffffffn);
        const { value, handle } = decodeObj(addr);
        return { value, returns: method.retSpec.label, ...(handle ? { handle } : {}) };
      }
    }
    return { value: Number(cpu.x[0]), returns: method.retSpec.label };
  }

  // Objective-C return decoding
  const clean = String(method.retEnc ?? 'v').replace(/^[rnNoORV]+/, '');
  switch (clean) {
    case 'v': return { value: null, returns: 'void' };
    case 'B': return { value: (cpu.x[0] & 1n) !== 0n, returns: 'Bool' };
    case 'c': { const v = Number(BigInt.asIntN(8, cpu.x[0])); return { value: v === 0 || v === 1 ? !!v : v, returns: 'Int8' }; }
    case 'C': return { value: Number(BigInt.asUintN(8, cpu.x[0])), returns: 'UInt8' };
    case 's': return { value: Number(BigInt.asIntN(16, cpu.x[0])), returns: 'Int16' };
    case 'S': return { value: Number(BigInt.asUintN(16, cpu.x[0])), returns: 'UInt16' };
    case 'i': case 'l': return { value: Number(BigInt.asIntN(32, cpu.x[0])), returns: 'Int32' };
    case 'I': case 'L': return { value: Number(BigInt.asUintN(32, cpu.x[0])), returns: 'UInt32' };
    case 'q': { const s = BigInt.asIntN(64, cpu.x[0]); return { value: s >= BigInt(Number.MIN_SAFE_INTEGER) && s <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(s) : String(s), returns: 'Int' }; }
    case 'Q': { const u = BigInt.asUintN(64, cpu.x[0]); return { value: u <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(u) : String(u), returns: 'UInt' }; }
    case 'f': return { value: cpu.getS(0), returns: 'Float' };
    case 'd': return { value: cpu.getD(0), returns: 'Double' };
    case '*': {
      const ptr = Number(cpu.x[0] & 0x00ffffffffffffffn);
      return { value: ptr ? m.cstr(ptr, INVOKE_LIMITS.string) : null, returns: 'CString' };
    }
  }
  if (clean.startsWith('{CGPoint=')) return { value: { x: cpu.getD(0), y: cpu.getD(1) }, returns: 'CGPoint' };
  if (clean.startsWith('{CGSize=')) return { value: { width: cpu.getD(0), height: cpu.getD(1) }, returns: 'CGSize' };
  if (clean.startsWith('{CGRect=')) return { value: { x: cpu.getD(0), y: cpu.getD(1), width: cpu.getD(2), height: cpu.getD(3) }, returns: 'CGRect' };
  if (clean.startsWith('@') || clean === '#') {
    const addr = Number(cpu.x[0] & 0x00ffffffffffffffn);
    const { value, handle } = decodeObj(addr);
    return { value, returns: objcTypeLabel(clean), ...(handle ? { handle } : {}) };
  }
  return { value: Number(cpu.x[0]), returns: objcTypeLabel(clean) };
}

export function describeSwiftError(process, errPtr) {
  try {
    const reader = createReader(process);
    const m = reader.m;
    const addr = Number(BigInt(errPtr) & 0x00ffffffffffffffn);
    const cls = m.ok(addr, 8) ? reader.idx.resolveIsa(m.u64(addr)) : null;
    if (cls && (cls.name.includes('NSError') || reader.idx.isSubclassOf(cls, 'NSError'))) {
      const ivs = reader.idx.allIvars(cls);
      const domIv = ivs.find((x) => x.name === '_domain');
      const codeIv = ivs.find((x) => x.name === '_code');
      const domain = domIv ? reader.readNSString(m.ptr(addr + domIv.offset), 200) : null;
      const code = codeIv ? Number(BigInt.asIntN(64, m.u64(addr + codeIv.offset))) : null;
      return { type: domain || cls.name, message: code !== null ? `code ${code}` : 'Error thrown', stack: [] };
    }
    const obj = reader.viewObject(addr, { depth: 1 });
    return { type: obj?.value?.$type ?? cls?.name ?? 'Swift.Error', message: JSON.stringify(obj?.value?.fields ?? {}), stack: [] };
  } catch {
    return { type: 'Swift.Error', message: 'Error thrown', stack: [] };
  }
}

/**
 * Marshals a JS return value into guest registers (x0../v0..) for method hooks `{ returns }`.
 * Allocations intentionally persist for the caller (immortalAllocs).
 */
export function marshalReturnToCpu(process, method, value, cpu) {
  const immortalAllocs = [];
  if (method.kind === 'swift') {
    if (!method.retSpec || method.retSpec.code === 'V') {
      cpu.x[0] = 0n;
      return;
    }
    const res = marshalSwiftArg(process, method.retSpec, value, -1, immortalAllocs, immortalAllocs);
    if (res.gpr) res.gpr.forEach((w, i) => { if (i < 8) cpu.x[i] = w; });
    if (res.fpr) res.fpr.forEach((f, i) => { if (i < 8) cpu.vWriteBig(i, f.bits, f.kind === 's' ? 4 : 8); });
    return;
  }
  const clean = String(method.retEnc ?? 'v').replace(/^[rnNoORV]+/, '');
  if (clean === 'v') {
    cpu.x[0] = 0n;
    return;
  }
  const res = marshalObjcArg(process, clean, value, -1, immortalAllocs);
  if (res.gpr) res.gpr.forEach((w, i) => { if (i < 8) cpu.x[i] = w; });
  if (res.fpr) res.fpr.forEach((f, i) => { if (i < 8) cpu.vWriteBig(i, f.bits, f.kind === 's' ? 4 : 8); });
}

/**
 * Decodes live guest arguments from `cpu` on entry to a hooked Objective-C or Swift method.
 * Never throws; unreadable values become descriptive strings.
 */
export function decodeCpuArgs(process, method, cpu) {
  try {
    const reader = createReader(process);
    const m = reader.m;
    const scratch = (process._hookScratch ??= process.malloc(16));
    let gprIdx = method.kind === 'objc' ? 2 : 0;
    let fprIdx = 0;
    const readGpr = () => {
      if (gprIdx < 8) return cpu.x[gprIdx++];
      const off = (gprIdx++ - 8) * 8;
      return m.mem.read64(Number(cpu.sp) + off);
    };
    const decodeObj = (raw) => {
      const addr = Number(BigInt(raw) & 0x00ffffffffffffffn);
      if (!addr) return null;
      if (!m.ok(addr, 8)) return `0x${addr.toString(16)}`;
      try {
        const res = reader.viewObject(addr, { depth: 1 });
        const h = handleOf(process, addr);
        if (res.value && typeof res.value === 'object' && h) return { ...res.value, $handle: h };
        return res.value ?? h ?? `0x${addr.toString(16)}`;
      } catch {
        return handleOf(process, addr) ?? `0x${addr.toString(16)}`;
      }
    };
    const decodeSwiftBySpec = (spec) => {
      const code = spec?.code ?? 'U64';
      if (code === 'OPT') {
        if (spec.inner.code === 'SS') {
          const lo = readGpr(), hi = readGpr();
          if ((hi & 0xf000000000000000n) === 0xe000000000000000n && lo === 0n) return null;
          m.mem.write64(scratch, lo);
          m.mem.write64(scratch + 8, hi);
          return reader.readSwiftString(scratch, 2000) ?? null;
        }
        if (spec.inner.code === '@') return decodeObj(readGpr());
        const v = decodeSwiftBySpec(spec.inner);
        const tag = readGpr();
        return (tag & 1n) !== 0n ? null : v;
      }
      if (code === 'Z') return (readGpr() & 1n) !== 0n;
      if (/^I(8|16|32|64)$/.test(code)) {
        const s = BigInt.asIntN(64, readGpr());
        return s >= BigInt(Number.MIN_SAFE_INTEGER) && s <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(s) : String(s);
      }
      if (/^U(8|16|32|64)$/.test(code)) {
        const u = BigInt.asUintN(64, readGpr());
        return u <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(u) : String(u);
      }
      if (code === 'F') return fprIdx < 8 ? cpu.getS(fprIdx++) : 0;
      if (code === 'D') return fprIdx < 8 ? cpu.getD(fprIdx++) : 0;
      if (code === 'CGPoint') return { x: cpu.getD(fprIdx++), y: cpu.getD(fprIdx++) };
      if (code === 'CGSize') return { width: cpu.getD(fprIdx++), height: cpu.getD(fprIdx++) };
      if (code === 'CGRect') return { x: cpu.getD(fprIdx++), y: cpu.getD(fprIdx++), width: cpu.getD(fprIdx++), height: cpu.getD(fprIdx++) };
      if (code === 'SS') {
        const lo = readGpr(), hi = readGpr();
        m.mem.write64(scratch, lo);
        m.mem.write64(scratch + 8, hi);
        return reader.readSwiftString(scratch, 2000) ?? null;
      }
      if (code === '@') return decodeObj(readGpr());
      const r = readGpr();
      return `0x${BigInt.asUintN(64, r).toString(16)}`;
    };

    const selfAddr = method.kind === 'objc'
      ? Number(cpu.x[0] & 0x00ffffffffffffffn)
      : (!method.static ? Number(cpu.x[20] & 0x00ffffffffffffffn) : 0);
    const target = !method.static && selfAddr ? (handleOf(process, selfAddr) ?? `0x${selfAddr.toString(16)}`) : null;

    const values = [];
    if (method.kind === 'swift') {
      for (const spec of method.paramSpecs ?? []) values.push(decodeSwiftBySpec(spec));
    } else {
      for (const enc of method.paramEncs ?? []) {
        const clean = String(enc ?? '').replace(/^[rnNoORV]+/, '');
        switch (clean) {
          case 'B': values.push((readGpr() & 1n) !== 0n); break;
          case 'c': { const v = Number(BigInt.asIntN(8, readGpr())); values.push(v === 0 || v === 1 ? !!v : v); break; }
          case 'C': values.push(Number(BigInt.asUintN(8, readGpr()))); break;
          case 's': values.push(Number(BigInt.asIntN(16, readGpr()))); break;
          case 'S': values.push(Number(BigInt.asUintN(16, readGpr()))); break;
          case 'i': case 'l': values.push(Number(BigInt.asIntN(32, readGpr()))); break;
          case 'I': case 'L': values.push(Number(BigInt.asUintN(32, readGpr()))); break;
          case 'q': { const s = BigInt.asIntN(64, readGpr()); values.push(s >= BigInt(Number.MIN_SAFE_INTEGER) && s <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(s) : String(s)); break; }
          case 'Q': { const u = BigInt.asUintN(64, readGpr()); values.push(u <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(u) : String(u)); break; }
          case 'f': values.push(fprIdx < 8 ? cpu.getS(fprIdx++) : 0); break;
          case 'd': values.push(fprIdx < 8 ? cpu.getD(fprIdx++) : 0); break;
          case '*': { const p = Number(readGpr() & 0x00ffffffffffffffn); values.push(p ? m.cstr(p, 2000) : null); break; }
          case ':': values.push(`@selector(${Number(readGpr() & 0x00ffffffffffffffn)})`); break;
          default:
            if (clean.startsWith('{CGPoint=')) values.push({ x: cpu.getD(fprIdx++), y: cpu.getD(fprIdx++) });
            else if (clean.startsWith('{CGSize=')) values.push({ width: cpu.getD(fprIdx++), height: cpu.getD(fprIdx++) });
            else if (clean.startsWith('{CGRect=')) values.push({ x: cpu.getD(fprIdx++), y: cpu.getD(fprIdx++), width: cpu.getD(fprIdx++), height: cpu.getD(fprIdx++) });
            else if (clean.startsWith('@') || clean === '#') values.push(decodeObj(readGpr()));
            else values.push(`0x${BigInt.asUintN(64, readGpr()).toString(16)}`);
        }
      }
    }
    return { target, args: values };
  } catch {
    return { target: null, args: [] };
  }
}

/**
 * Invokes an Objective-C or Swift method on the app's main thread.
 * Contract: { handle | className, method, signature?, args, options? } ->
 *   { value, returns, method, static, ms, handle? } or { exception: { type, message, stack }, method, static, ms }.
 */
export function invokeAppMethod(process, args = {}, { now = () => performance.now() } = {}) {
  if (!process || !process.memory) throw fail('no-app', 'No app is running.');
  const values = Array.isArray(args.args) ? args.args : [];
  if (values.length > INVOKE_LIMITS.args) throw fail('bad-args', `At most ${INVOKE_LIMITS.args} arguments.`);

  const { start, method, className } = resolveInvokableMethod(process, { ...args, args: values });
  const label = `${className}.${method.name}(${method.parameters.join(', ')})`;
  if (!method.static && !start.receiverAddr) {
    throw fail('bad-args', `${label} is an instance method: pass an object handle, not the class.`);
  }
  if (method.async) {
    throw fail('unsupported', `${label} is an async Swift function: call the synchronous action that starts it.`);
  }
  if (values.length !== method.parameters.length) {
    throw fail('bad-args', `${label} expects ${method.parameters.length} argument(s), got ${values.length}.`);
  }

  const tempAllocs = [], immortalAllocs = [];
  const cpu = process.cpu;
  const savedCtx = cpu.saveContext();
  const savedParked = cpu.parked;
  const savedNested = cpu.nested ?? 0;

  // Push autorelease pool so temporary ObjC objects returned/created during invoke stay valid until decode completes
  const poolPush = lookupSym(process, '_objc_autoreleasePoolPush');
  const poolPop = lookupSym(process, '_objc_autoreleasePoolPop');
  const pool = poolPush ? process.call(poolPush, []) : 0n;

  const began = now();
  const prevThrownCount = process.thrown?.records?.length ?? 0;
  try {
    const gpr = [], fpr = [];
    let targetPc = 0;

    if (method.kind === 'objc') {
      const msgSend = lookupSym(process, '_objc_msgSend');
      if (!msgSend) throw fail('unsupported', 'objc_msgSend is not loaded in this process.');
      const sel = registerSelector(process, method.selector);
      if (!sel) throw fail('unsupported', `Could not register Objective-C selector "${method.selector}".`);
      let receiver = start.receiverAddr;
      if (method.static && !receiver) {
        if (start.cls?.addr) receiver = start.cls.addr;
        else receiver = lookupSym(process, `_OBJC_CLASS_$_${className}`);
      }
      if (!receiver) throw fail('no-class', `Objective-C class pointer unavailable for ${className}.`);
      gpr.push(BigInt(receiver), BigInt(sel));
      for (let i = 0; i < values.length; i++) {
        const marshalled = marshalObjcArg(process, method.paramEncs[i], values[i], i, tempAllocs);
        if (marshalled.gpr) gpr.push(...marshalled.gpr);
        if (marshalled.fpr) fpr.push(...marshalled.fpr);
      }
      targetPc = msgSend;
    } else {
      // Swift swiftcc calling convention
      for (let i = 0; i < values.length; i++) {
        const marshalled = marshalSwiftArg(process, method.paramSpecs[i], values[i], i, tempAllocs, immortalAllocs);
        if (marshalled.gpr) gpr.push(...marshalled.gpr);
        if (marshalled.fpr) fpr.push(...marshalled.fpr);
      }
      if (!method.static) {
        cpu.x[20] = BigInt(start.receiverAddr);
      }
      if (method.throws) cpu.x[21] = 0n;
      targetPc = method.address;
    }

    // Place GPRs into x0..x7 (+ stack) and FPRs into v0..v7
    for (let i = 0; i < 8 && i < gpr.length; i++) cpu.x[i] = gpr[i];
    if (gpr.length > 8) {
      const extra = gpr.slice(8);
      let sp = Number(cpu.sp) - 8 * extra.length;
      sp -= sp % 16;
      cpu.sp = sp;
      extra.forEach((w, i) => process.memory.write64(sp + 8 * i, w));
    }
    for (let i = 0; i < 8 && i < fpr.length; i++) {
      if (fpr[i].kind === 's') cpu.vWriteBig(i, fpr[i].bits, 4);
      else cpu.vWriteBig(i, fpr[i].bits, 8);
    }

    cpu.x[30] = BigInt(RETURN_SENTINEL);
    cpu.pc = targetPc;
    cpu.parked = false;
    cpu.nested = savedNested + 1;

    let outcome;
    try {
      outcome = cpu.run(RETURN_SENTINEL);
    } catch (err) {
      const kind = err?.details?.kind;
      const newThrown = (process.thrown?.records?.length ?? 0) > prevThrownCount ? process.thrown.records[process.thrown.records.length - 1] : null;
      if (newThrown && (kind === 'process-abort' || kind === 'arm64-brk')) {
        return {
          exception: {
            type: newThrown.type ?? 'NSException',
            message: newThrown.reason ?? newThrown.name ?? newThrown.text ?? err.message,
            stack: (newThrown.frames ?? []).map((f) => f.text),
          },
          method: label,
          static: method.static,
          ms: Math.round(now() - began),
        };
      }
      if (kind === 'process-abort' || kind === 'arm64-brk') {
        return {
          exception: { type: kind === 'arm64-brk' ? 'SwiftTrap' : 'SIGABRT', message: err.message, stack: [] },
          method: label,
          static: method.static,
          ms: Math.round(now() - began),
        };
      }
      throw err;
    }

    if (outcome !== 'done') {
      throw fail('failed', `${label} stopped unexpectedly (${outcome}) during lab.invoke.`);
    }

    if (method.kind === 'swift' && method.throws && cpu.x[21] !== 0n) {
      const errPtr = cpu.x[21];
      const desc = describeSwiftError(process, errPtr);
      const errRel = lookupSym(process, '_swift_errorRelease');
      if (errRel) process.call(errRel, [errPtr]);
      return { exception: desc, method: label, static: method.static, ms: Math.round(now() - began) };
    }

    const decoded = decodeReturnValue(process, method, cpu, args.options ?? {});
    if (decoded.handle && method.kind === 'objc') {
      const addr = Number(cpu.x[0] & 0x00ffffffffffffffn);
      const objcRetain = lookupSym(process, '_objc_retain');
      if (addr && objcRetain) {
        try {
          process.call(objcRetain, [BigInt(addr)]);
          const ring = (process._invokeRetained ??= []);
          ring.push(addr);
          if (ring.length > 128) {
            const old = ring.shift();
            const objcRel = lookupSym(process, '_objc_release');
            if (old && objcRel) { try { process.call(objcRel, [BigInt(old)]); } catch { /* ignore */ } }
          }
        } catch { /* ignore */ }
      }
    }
    return {
      ...decoded,
      method: label,
      static: method.static,
      ms: Math.round(now() - began),
    };
  } finally {
    cpu.nested = savedNested;
    cpu.parked = savedParked;
    cpu.restoreContext(savedCtx);
    if (poolPop && pool) {
      try { process.call(poolPop, [pool]); } catch { /* ignore */ }
    }
    for (const ptr of tempAllocs) {
      try { process.free(ptr); } catch { /* ignore */ }
    }
  }
}
