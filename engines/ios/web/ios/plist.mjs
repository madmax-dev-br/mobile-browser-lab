// Property lists: binary (bplist00) and XML, parsed in the browser (and Node) with no DOM.
// Values: dict -> object with a null prototype, array -> Array, string -> string, integer -> number (bigint past 2^53),
// real -> number, true/false -> boolean, date -> Date, data -> Uint8Array, bplist UID -> { uid }.
// Errors are PlistError with a message that names what was malformed.

export class PlistError extends Error { constructor(message) { super(message); this.name = 'PlistError'; } }
const fail = (message) => { throw new PlistError(message); };

const rawUtf8 = new TextDecoder('utf-8');
const needsCopy = (b) => b?.buffer?.resizable === true || (typeof SharedArrayBuffer !== 'undefined' && b?.buffer instanceof SharedArrayBuffer);
const utf8 = { decode: (b) => rawUtf8.decode(needsCopy(b) ? b.slice() : b) };
const APPLE_EPOCH_MS = Date.UTC(2001, 0, 1);

/** Parses a plist given as bytes, whatever its form (bplist00 or XML). */
export function parsePlist(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.length >= 8 && String.fromCharCode(...bytes.subarray(0, 6)) === 'bplist') return parseBinaryPlist(bytes);
  // skip a UTF-8 byte order mark and leading whitespace; XML plists start with '<'
  let i = 0;
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) i = 3;
  while (i < bytes.length && (bytes[i] === 0x20 || bytes[i] === 0x0a || bytes[i] === 0x0d || bytes[i] === 0x09)) i++;
  if (bytes[i] === 0x3c) return parseXmlPlist(utf8.decode(bytes.subarray(i)));
  if (bytes[i] === 0xfe && bytes[i + 1] === 0xff || bytes[i] === 0xff && bytes[i + 1] === 0xfe) fail('UTF-16 XML plists are not supported');
  fail('Not a property list: it is neither bplist00 nor XML (an old OpenStep text plist is not supported)');
}

// ---------------------------------------------------------------------------------------------------------------- binary
export function parseBinaryPlist(bytes) {
  if (bytes.length < 8 + 32) fail('bplist is too short');
  const magic = String.fromCharCode(...bytes.subarray(0, 8));
  if (magic !== 'bplist00') fail(`Unsupported binary plist version "${magic.slice(6)}" (only bplist00 is supported)`);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const t = bytes.length - 32;
  const offsetIntSize = bytes[t + 6], objectRefSize = bytes[t + 7];
  const numObjects = Number(view.getBigUint64(t + 8)), topObject = Number(view.getBigUint64(t + 16)), tableOffset = Number(view.getBigUint64(t + 24));
  if (!offsetIntSize || offsetIntSize > 8 || !objectRefSize || objectRefSize > 8) fail('bplist trailer has an invalid integer size');
  if (!Number.isSafeInteger(numObjects) || numObjects < 1 || numObjects > bytes.length) fail('bplist trailer has an invalid object count');
  if (tableOffset + numObjects * offsetIntSize > t || topObject >= numObjects) fail('bplist offset table is out of range');
  const uint = (pos, size) => { let v = 0; for (let k = 0; k < size; k++) v = v * 256 + bytes[pos + k]; return v; };
  const offsetOf = (index) => { const o = uint(tableOffset + index * offsetIntSize, offsetIntSize); if (o < 8 || o >= t) fail(`bplist object ${index} has an offset outside the file`); return o; };
  const cache = new Map();
  const active = new Set();   // objects being parsed: a reference cycle is malformed
  const readCount = (low, pos) => {   // returns [count, positionAfterCountBytes]
    if (low !== 0xf) return [low, pos];
    const marker = bytes[pos]; if ((marker & 0xf0) !== 0x10) fail('bplist length is not an integer object');
    const size = 1 << (marker & 0xf); if (size > 8) fail('bplist length is too large');
    return [uint(pos + 1, size), pos + 1 + size];
  };
  function parse(index) {
    if (cache.has(index)) return cache.get(index);
    if (active.has(index)) fail('bplist contains a reference cycle');
    active.add(index);
    let pos = offsetOf(index);
    const marker = bytes[pos++], high = marker >> 4, low = marker & 0xf;
    let value;
    switch (high) {
      case 0x0:
        value = low === 0x8 ? false : low === 0x9 ? true : low === 0x0 ? null : low === 0xf ? undefined : fail(`bplist marker 0x${marker.toString(16)} is not supported`);
        break;
      case 0x1: {
        const size = 1 << low;
        if (size > 16) fail('bplist integer too large');
        if (size === 16) {   // CoreFoundation writes an unsigned value above 2^63 as 16 bytes: the high half must be zero
          if (view.getBigUint64(pos) !== 0n) fail('bplist integers beyond 64 bits are not supported');
          const lo = view.getBigUint64(pos + 8); value = lo <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(lo) : lo;
        } else if (size === 8) { const big = view.getBigInt64(pos); value = (big >= BigInt(Number.MIN_SAFE_INTEGER) && big <= BigInt(Number.MAX_SAFE_INTEGER)) ? Number(big) : big; }
        else value = uint(pos, size);
        break;
      }
      case 0x2: value = low === 2 ? view.getFloat32(pos) : low === 3 ? view.getFloat64(pos) : fail('bplist real has an unsupported size'); break;
      case 0x3: value = new Date(APPLE_EPOCH_MS + view.getFloat64(pos) * 1000); break;
      case 0x4: { const [n, p] = readCount(low, pos); if (p + n > t) fail('bplist data runs past the file'); value = bytes.slice(p, p + n); break; }
      case 0x5: { const [n, p] = readCount(low, pos); if (p + n > t) fail('bplist string runs past the file'); value = String.fromCharCode(...bytes.subarray(p, p + n)); break; }
      case 0x6: {
        const [n, p] = readCount(low, pos); if (p + n * 2 > t) fail('bplist string runs past the file');
        let s = ''; for (let k = 0; k < n; k++) s += String.fromCharCode((bytes[p + 2 * k] << 8) | bytes[p + 2 * k + 1]);
        value = s; break;
      }
      case 0x8: value = { uid: uint(pos, low + 1) }; break;
      case 0xa: case 0xc: {
        const [n, p] = readCount(low, pos); if (p + n * objectRefSize > t) fail('bplist array runs past the file');
        const list = []; for (let k = 0; k < n; k++) list.push(parse(uint(p + k * objectRefSize, objectRefSize)));
        value = list; break;
      }
      case 0xd: {
        const [n, p] = readCount(low, pos); if (p + 2 * n * objectRefSize > t) fail('bplist dictionary runs past the file');
        const dict = Object.create(null);
        for (let k = 0; k < n; k++) {
          const key = parse(uint(p + k * objectRefSize, objectRefSize));
          if (typeof key !== 'string') fail('bplist dictionary key is not a string');
          dict[key] = parse(uint(p + (n + k) * objectRefSize, objectRefSize));
        }
        value = dict; break;
      }
      default: fail(`bplist marker 0x${marker.toString(16)} is not supported`);
    }
    active.delete(index);
    cache.set(index, value);
    return value;
  }
  return parse(topObject);
}

// ------------------------------------------------------------------------------------------------------------------ XML
const ENTITIES = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
const decodeEntities = (s) => s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (m, e) => {
  if (e[0] === '#') { const code = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : m; }
  return ENTITIES[e] ?? m;
});

function* xmlTokens(text) {
  let i = 0; const n = text.length;
  while (i < n) {
    const lt = text.indexOf('<', i);
    if (lt < 0) { const rest = text.slice(i); if (rest.trim()) yield { type: 'text', text: rest }; return; }
    if (lt > i) { const t = text.slice(i, lt); if (t.trim()) yield { type: 'text', text: t }; }
    if (text.startsWith('<!--', lt)) { const e = text.indexOf('-->', lt + 4); if (e < 0) fail('Unterminated XML comment'); i = e + 3; continue; }
    if (text.startsWith('<![CDATA[', lt)) { const e = text.indexOf(']]>', lt + 9); if (e < 0) fail('Unterminated CDATA'); yield { type: 'text', text: text.slice(lt + 9, e), raw: true }; i = e + 3; continue; }
    if (text.startsWith('<?', lt)) { const e = text.indexOf('?>', lt + 2); if (e < 0) fail('Unterminated XML declaration'); i = e + 2; continue; }
    if (text.startsWith('<!', lt)) {   // DOCTYPE (may hold an internal subset in [...])
      let depth = 0, j = lt + 2;
      for (; j < n; j++) { const c = text[j]; if (c === '[') depth++; else if (c === ']') depth--; else if (c === '>' && depth <= 0) break; }
      if (j >= n) fail('Unterminated DOCTYPE'); i = j + 1; continue;
    }
    const gt = text.indexOf('>', lt + 1); if (gt < 0) fail('Unterminated XML tag');
    let body = text.slice(lt + 1, gt);
    if (body[0] === '/') { yield { type: 'close', name: body.slice(1).trim() }; i = gt + 1; continue; }
    const selfClosing = body.endsWith('/'); if (selfClosing) body = body.slice(0, -1);
    const name = /^[^\s/]+/.exec(body)?.[0]; if (!name) fail('Empty XML tag');
    yield { type: 'open', name, selfClosing };
    i = gt + 1;
  }
}

export function parseXmlPlist(text) {
  const tokens = [...xmlTokens(text)];
  let pos = 0;
  const next = () => tokens[pos++];
  const peek = () => tokens[pos];
  const textOf = (name, token) => {   // the text content of a leaf element, up to its close tag
    if (token.selfClosing) return '';
    let out = '';
    for (;;) {
      const t = next(); if (!t) fail(`Unterminated <${name}>`);
      if (t.type === 'text') out += t.raw ? t.text : decodeEntities(t.text);
      else if (t.type === 'close' && t.name === name) return out;
      else fail(`Unexpected <${t.name}> inside <${name}>`);
    }
  };
  function value(token) {
    if (!token) fail('The plist ended where a value was expected');
    if (token.type !== 'open') fail(`Expected a value, found ${token.type === 'close' ? `</${token.name}>` : 'text'}`);
    switch (token.name) {
      case 'dict': {
        const dict = Object.create(null);
        if (token.selfClosing) return dict;
        for (;;) {
          const t = next(); if (!t) fail('Unterminated <dict>');
          if (t.type === 'close') { if (t.name !== 'dict') fail(`</${t.name}> closes a <dict>`); return dict; }
          if (t.type !== 'open' || t.name !== 'key') fail('A <dict> holds <key> then a value');
          const key = textOf('key', t);
          dict[key] = value(next());
        }
      }
      case 'array': {
        const list = [];
        if (token.selfClosing) return list;
        for (;;) {
          const t = peek(); if (!t) fail('Unterminated <array>');
          if (t.type === 'close') { next(); if (t.name !== 'array') fail(`</${t.name}> closes an <array>`); return list; }
          list.push(value(next()));
        }
      }
      case 'string': return textOf('string', token);
      case 'key': fail('A <key> outside a <dict>'); break;
      case 'integer': {
        const s = textOf('integer', token).trim();
        if (!/^[-+]?(0x[0-9a-fA-F]+|[0-9]+)$/.test(s)) fail(`Invalid <integer>: ${s}`);
        const big = BigInt(s); return big >= BigInt(Number.MIN_SAFE_INTEGER) && big <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(big) : big;
      }
      case 'real': { const s = textOf('real', token).trim(); const v = s === 'nan' ? NaN : s === 'infinity' ? Infinity : s === '-infinity' ? -Infinity : Number(s); if (Number.isNaN(v) && s !== 'nan') fail(`Invalid <real>: ${s}`); return v; }
      case 'true': textOf('true', token); return true;
      case 'false': textOf('false', token); return false;
      case 'date': { const s = textOf('date', token).trim(); const d = new Date(s); if (Number.isNaN(d.getTime())) fail(`Invalid <date>: ${s}`); return d; }
      case 'data': {
        const s = textOf('data', token).replace(/\s+/g, '');
        if (!/^[A-Za-z0-9+/]*={0,2}$/.test(s)) fail('Invalid base64 in <data>');
        const bin = atob(s); const out = new Uint8Array(bin.length); for (let k = 0; k < bin.length; k++) out[k] = bin.charCodeAt(k); return out;
      }
      default: fail(`Unknown plist element <${token.name}>`);
    }
  }
  const first = next();
  if (!first || first.type !== 'open' || first.name !== 'plist') fail('An XML plist starts with <plist>');
  if (first.selfClosing) fail('Empty <plist>');
  const root = value(next());
  const end = next();
  if (!end || end.type !== 'close' || end.name !== 'plist') fail('Missing </plist>');
  return root;
}

/** Plain-JSON view of a parsed plist (Date -> ISO string, Uint8Array -> { data: base64 }, bigint -> string), for display and tests. */
export function plistToJSON(value) {
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Uint8Array) { let s = ''; for (const b of value) s += String.fromCharCode(b); return { data: btoa(s) }; }
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) return value.map(plistToJSON);
  if (value && typeof value === 'object') { const out = {}; for (const [k, v] of Object.entries(value)) out[k] = plistToJSON(v); return out; }
  return value;
}

/** Custom schemes an installed app can open, as declared in its Info.plist. */
export function urlSchemesFromPlist(plist) {
  const types = plist?.CFBundleURLTypes;
  if (!Array.isArray(types)) return [];
  return types.flatMap((type) => Array.isArray(type?.CFBundleURLSchemes) ? type.CFBundleURLSchemes : [])
    .filter((scheme) => typeof scheme === 'string');
}
