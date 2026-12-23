// Live iOS App Data & Storage engine for iOS Browser Lab (Controls › Files and data › App data).
// Mirrors APK Browser Lab's app-storage.js design while targeting Apple's iOS runtime stack directly:
//   - Preferences: NSUserDefaults / CFPreferences (live in-memory domains via NSUserDefaults + CFPropertyListCreateData,
//     firing NSUserDefaultsDidChangeNotification & KVO observers and synchronizing Library/Preferences/<domain>.plist)
//     plus SwiftUI @AppStorage (host key-value store). Also supports offline XML/bplist editing when the app is stopped.
//   - SQLite: every SQLite 3 database anywhere inside the app container (detected by the "SQLite format 3\0" header —
//     Documents, Library/Application Support, CoreData, SwiftData, GRDB, FMDB, caches), opened as a second connection
//     through the guest's real /usr/lib/libsqlite3.dylib (sqlite3_open_v2 / prepare_v2 / bind_* / step / column_*).
//   - Keychain: Security.framework items (genp, inet, keys, cert) read from the stored keychain plist and edited live
//     through SecItemAdd / SecItemUpdate / SecItemDelete (or offline XML plist when stopped).
//   - Files: live sandbox explorer & editor over the running process's writable container (ctx.scratch: Documents,
//     Library, tmp) or the persisted IndexedDB snapshot when stopped.
//
// DOM-free, zero external dependencies, no process.*. Works identically in the ARM64 interpreter and Wasm translator.

import { parsePlist } from './plist.js';
import { utf8 as safeUtf8 } from '../engine/text.js';

export const PREF_TYPES = ['string', 'int', 'float', 'boolean', 'date', 'data', 'json'];
export const MAX_ROWS = 500;
export const MAX_CELL_CHARS = 20000;
export const MAX_TEXT_EDIT_BYTES = 512 * 1024;
export const MAX_HEX_PREVIEW_BYTES = 4096;

const SQLITE_MAGIC = [0x53, 0x51, 0x4c, 0x69, 0x74, 0x65, 0x20, 0x66, 0x6f, 0x72, 0x6d, 0x61, 0x74, 0x20, 0x33, 0x00];
const DB_SIDECAR_SUFFIXES = ['-wal', '-shm', '-journal', '-mj'];
const SQLITE_OK = 0;
const SQLITE_ROW = 100;
const SQLITE_DONE = 101;
const SQLITE_INTEGER = 1;
const SQLITE_FLOAT = 2;
const SQLITE_TEXT = 3;
const SQLITE_BLOB = 4;
const SQLITE_NULL = 5;
const SQLITE_OPEN_READONLY = 1;
const SQLITE_OPEN_READWRITE = 2;
const SQLITE_TRANSIENT = -1n;
const READ_SQL_RE = /^\s*(select|pragma|with|explain|values)\b/i;

const KEYCHAIN_CLASS_LABELS = {
  genp: 'Generic Password',
  inet: 'Internet Password',
  keys: 'Key',
  cert: 'Certificate',
  idnt: 'Identity',
};

const rawUtf8DecStrict = new TextDecoder('utf-8', { fatal: true });
const needsCopy = (b) => b?.buffer?.resizable === true || (typeof SharedArrayBuffer !== 'undefined' && b?.buffer instanceof SharedArrayBuffer);
const utf8Dec = { decode: (b) => safeUtf8.decode(b) };
const utf8DecStrict = { decode: (b) => rawUtf8DecStrict.decode(needsCopy(b) ? b.slice() : b) };
const utf8Enc = new TextEncoder();

function fail(message) {
  throw Object.assign(new Error(String(message)), { kind: 'app-data' });
}

function quoteSqlIdent(name) {
  return `"${String(name).replaceAll('"', '""')}"`;
}

function bytesToHex(bytes, maxLen = bytes.length) {
  const n = Math.min(bytes.length, maxLen);
  let out = '';
  for (let i = 0; i < n; i++) out += bytes[i].toString(16).padStart(2, '0');
  return out;
}

function hexToBytes(hexStr) {
  const clean = String(hexStr ?? '').replace(/\s+/g, '');
  if (!/^([0-9a-f]{2})*$/i.test(clean)) fail('Binary data must be valid hexadecimal bytes');
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToBase64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return globalThis.btoa(bin);
}

function base64ToBytes(b64) {
  const clean = String(b64 ?? '').replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) fail('Invalid base64 data');
  const bin = globalThis.atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function isSqliteBytes(bytes) {
  if (!bytes || bytes.length < 16) return false;
  for (let i = 0; i < 16; i++) if (bytes[i] !== SQLITE_MAGIC[i]) return false;
  return true;
}

function isBinaryPlistBytes(bytes) {
  return !!(bytes && bytes.length >= 8
    && bytes[0] === 0x62 && bytes[1] === 0x70 && bytes[2] === 0x6c && bytes[3] === 0x69
    && bytes[4] === 0x73 && bytes[5] === 0x74 && bytes[6] === 0x30 && bytes[7] === 0x30);
}

function looksUtf8Text(bytes) {
  if (!bytes || !bytes.length) return true;
  const sample = bytes.length > 8192 ? bytes.subarray(0, 8192) : bytes;
  let ctrl = 0;
  for (let i = 0; i < sample.length; i++) {
    const b = sample[i];
    if (b === 0) return false;
    if (b < 0x09 || (b > 0x0d && b < 0x20)) ctrl++;
  }
  if (ctrl / sample.length > 0.05) return false;
  try { utf8DecStrict.decode(sample); return true; } catch { return false; }
}

// ---- Full Property List parser (XML with <data> + bplist00) & XML serializer ---------------------------------------

const XML_ENTITIES = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
function decodeXmlEntities(s) {
  return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (m, e) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : m;
    }
    return XML_ENTITIES[e] ?? m;
  });
}

function escapeXml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** Parses binary (bplist00) or XML property list bytes preserving Date, Uint8Array (<data>), boolean, numbers, arrays, dicts. */
export function parsePlistFull(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (!bytes.length) return {};
  if (isBinaryPlistBytes(bytes)) return parsePlist(bytes);
  const text = utf8Dec.decode(bytes);
  const tokens = [];
  let i = 0;
  const n = text.length;
  while (i < n) {
    const lt = text.indexOf('<', i);
    if (lt < 0) {
      const rest = text.slice(i);
      if (rest.trim()) tokens.push({ type: 'text', text: rest });
      break;
    }
    if (lt > i) {
      const t = text.slice(i, lt);
      if (t.trim()) tokens.push({ type: 'text', text: t });
    }
    if (text.startsWith('<!--', lt)) { const e = text.indexOf('-->', lt + 4); if (e < 0) fail('Unterminated XML comment'); i = e + 3; continue; }
    if (text.startsWith('<![CDATA[', lt)) { const e = text.indexOf(']]>', lt + 9); if (e < 0) fail('Unterminated CDATA'); tokens.push({ type: 'text', text: text.slice(lt + 9, e), raw: true }); i = e + 3; continue; }
    if (text.startsWith('<?', lt)) { const e = text.indexOf('?>', lt + 2); if (e < 0) fail('Unterminated XML declaration'); i = e + 2; continue; }
    if (text.startsWith('<!', lt)) {
      let depth = 0, j = lt + 2;
      for (; j < n; j++) { const c = text[j]; if (c === '[') depth++; else if (c === ']') depth--; else if (c === '>' && depth <= 0) break; }
      if (j >= n) fail('Unterminated DOCTYPE');
      i = j + 1;
      continue;
    }
    const gt = text.indexOf('>', lt + 1);
    if (gt < 0) fail('Unterminated XML tag');
    let body = text.slice(lt + 1, gt);
    if (body[0] === '/') { tokens.push({ type: 'close', name: body.slice(1).trim() }); i = gt + 1; continue; }
    const selfClosing = body.endsWith('/');
    if (selfClosing) body = body.slice(0, -1);
    const name = /^[^\s/]+/.exec(body)?.[0];
    if (!name) fail('Empty XML tag');
    tokens.push({ type: 'open', name, selfClosing });
    i = gt + 1;
  }
  let pos = 0;
  const next = () => tokens[pos++];
  const peek = () => tokens[pos];
  const leaf = (name, tok) => {
    if (tok.selfClosing) return '';
    let out = '';
    for (;;) {
      const t = next();
      if (!t) fail(`Unterminated <${name}>`);
      if (t.type === 'text') out += t.raw ? t.text : decodeXmlEntities(t.text);
      else if (t.type === 'close' && t.name === name) return out;
      else fail(`Unexpected <${t.name}> inside <${name}>`);
    }
  };
  const readVal = (tok) => {
    if (!tok || tok.type !== 'open') fail('Malformed XML plist value');
    switch (tok.name) {
      case 'dict': {
        const d = {};
        if (tok.selfClosing) return d;
        for (;;) {
          const t = next();
          if (!t) fail('Unterminated <dict>');
          if (t.type === 'close') { if (t.name !== 'dict') fail(`Mismatched </${t.name}>`); return d; }
          if (t.type !== 'open' || t.name !== 'key') fail('Expected <key> in <dict>');
          const k = leaf('key', t);
          d[k] = readVal(next());
        }
      }
      case 'array': {
        const arr = [];
        if (tok.selfClosing) return arr;
        for (;;) {
          const t = peek();
          if (!t) fail('Unterminated <array>');
          if (t.type === 'close') { next(); if (t.name !== 'array') fail(`Mismatched </${t.name}>`); return arr; }
          arr.push(readVal(next()));
        }
      }
      case 'string': return leaf('string', tok);
      case 'integer': {
        const s = leaf('integer', tok).trim();
        const big = BigInt(s);
        return (big >= BigInt(Number.MIN_SAFE_INTEGER) && big <= BigInt(Number.MAX_SAFE_INTEGER)) ? Number(big) : big;
      }
      case 'real': return Number(leaf('real', tok).trim());
      case 'true': leaf('true', tok); return true;
      case 'false': leaf('false', tok); return false;
      case 'date': return new Date(leaf('date', tok).trim());
      case 'data': return base64ToBytes(leaf('data', tok));
      default: fail(`Unknown plist element <${tok.name}>`);
    }
  };
  const rootTok = next();
  if (!rootTok || rootTok.type !== 'open' || rootTok.name !== 'plist') fail('Not a property list');
  if (rootTok.selfClosing) return {};
  return readVal(next());
}

/**
 * Serializes a JS object/array/value to a UTF-8 Apple XML 1.0 Property List Uint8Array.
 * Supports explicit typed wrappers { __plistFloat: number } so 1.0 can stay <real>1.0</real> instead of <integer>.
 */
export function serializeXmlPlist(value) {
  const render = (v, indent) => {
    const pad = '  '.repeat(indent);
    if (v === true) return `${pad}<true/>`;
    if (v === false) return `${pad}<false/>`;
    if (typeof v === 'bigint') return `${pad}<integer>${v.toString()}</integer>`;
    if (v && typeof v === 'object' && typeof v.__plistFloat === 'number') {
      const n = v.__plistFloat;
      const s = Number.isInteger(n) ? `${n}.0` : String(n);
      return `${pad}<real>${s}</real>`;
    }
    if (typeof v === 'number') {
      if (Number.isInteger(v) && Number.isSafeInteger(v)) return `${pad}<integer>${v}</integer>`;
      return `${pad}<real>${Number.isFinite(v) ? v : 0}</real>`;
    }
    if (v instanceof Date) {
      const iso = Number.isNaN(v.getTime()) ? new Date(0).toISOString() : v.toISOString();
      return `${pad}<date>${iso.replace(/\.\d{3}Z$/, 'Z')}</date>`;
    }
    if (v instanceof Uint8Array) {
      return `${pad}<data>${bytesToBase64(v)}</data>`;
    }
    if (typeof v === 'string') return `${pad}<string>${escapeXml(v)}</string>`;
    if (Array.isArray(v)) {
      if (!v.length) return `${pad}<array/>`;
      return `${pad}<array>\n${v.map((item) => render(item, indent + 1)).join('\n')}\n${pad}</array>`;
    }
    if (v && typeof v === 'object') {
      const entries = Object.entries(v).filter(([, val]) => val !== undefined && val !== null);
      if (!entries.length) return `${pad}<dict/>`;
      const body = entries.map(([k, val]) => `${pad}  <key>${escapeXml(k)}</key>\n${render(val, indent + 1)}`).join('\n');
      return `${pad}<dict>\n${body}\n${pad}</dict>`;
    }
    return `${pad}<string>${escapeXml(String(v ?? ''))}</string>`;
  };
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n${render(value, 0)}\n</plist>\n`;
  return utf8Enc.encode(xml);
}

function plistValToPrefEntry(key, val) {
  if (typeof val === 'boolean') return { key, type: 'boolean', value: val };
  if (typeof val === 'bigint') return { key, type: 'int', value: val.toString() };
  if (typeof val === 'number') {
    return Number.isInteger(val)
      ? { key, type: 'int', value: val }
      : { key, type: 'float', value: val };
  }
  if (val instanceof Date) {
    return { key, type: 'date', value: Number.isNaN(val.getTime()) ? '' : val.toISOString() };
  }
  if (val instanceof Uint8Array) {
    return { key, type: 'data', value: bytesToHex(val) };
  }
  if (typeof val === 'string') return { key, type: 'string', value: val };
  if (val && typeof val === 'object') {
    const plain = JSON.stringify(val, (_k, x) => {
      if (x instanceof Uint8Array) return `<${x.length} bytes: ${bytesToHex(x, 32)}>`;
      if (x instanceof Date) return x.toISOString();
      if (typeof x === 'bigint') return x.toString();
      return x;
    });
    return { key, type: 'json', value: plain };
  }
  return { key, type: 'string', value: String(val ?? '') };
}

function coercePrefValue(type, value) {
  if (type === 'string') return String(value ?? '');
  if (type === 'boolean') {
    if (value === true || value === 'true' || value === 'YES' || value === '1') return true;
    if (value === false || value === 'false' || value === 'NO' || value === '0') return false;
    fail('A boolean must be true or false');
  }
  if (type === 'int') {
    const s = String(value ?? '').trim();
    if (!/^-?\d+$/.test(s)) fail('An int must be an integer');
    const big = BigInt(s);
    if (big < -(2n ** 63n) || big >= 2n ** 63n) fail('An int must fit in 64-bit signed integer range');
    return (big >= BigInt(Number.MIN_SAFE_INTEGER) && big <= BigInt(Number.MAX_SAFE_INTEGER)) ? Number(big) : big;
  }
  if (type === 'float') {
    const n = Number(String(value ?? '').trim());
    if (!Number.isFinite(n)) fail('A float must be a finite number');
    return { __plistFloat: n };
  }
  if (type === 'date') {
    const d = new Date(String(value ?? '').trim());
    if (Number.isNaN(d.getTime())) fail('A date must be valid ISO-8601 (e.g. 2026-01-01T00:00:00Z)');
    return d;
  }
  if (type === 'data') {
    return hexToBytes(String(value ?? ''));
  }
  if (type === 'json') {
    try {
      const parsed = JSON.parse(String(value ?? ''));
      if (parsed === null || typeof parsed !== 'object') fail('JSON preference value must be an array or object');
      return parsed;
    } catch (e) {
      fail(`Invalid JSON: ${e.message}`);
    }
  }
  fail(`Unknown preference type: ${type} (use ${PREF_TYPES.join(', ')})`);
}

function dictToEntries(dict) {
  if (!dict || typeof dict !== 'object') return [];
  return Object.entries(dict)
    .map(([k, v]) => plistValToPrefEntry(k, v))
    .sort((a, b) => a.key.localeCompare(b.key));
}

// ---- Low-level ARM64 safe guest interop (same mapped NOP return sentinel as google-ads-host.js) --------------------

function ptrOf(v) {
  if (!v) return 0;
  return Number(BigInt.asUintN(64, BigInt(v)) & 0x00ffffffffffffffn);
}

function getReturnSentinel(process) {
  let addr = process._adsReturnSentinel || process._storageReturnSentinel;
  if (addr) return addr;
  addr = process.mapRegion(0x4000, 0x4000, 'storage-return-sentinel', 5);
  process.memory.write64(addr, 0xd503201fd503201fn); // ARM64 NOP; NOP
  process._storageReturnSentinel = addr;
  return addr;
}

function callGuest(process, address, args = [], opts = {}) {
  const cpu = process.activeCpu;
  const sentinel = getReturnSentinel(process);
  const context = cpu.parked === true ? cpu.saveContext() : null;
  const args0 = cpu.x.slice(0, 19);
  const vargs0 = cpu.vbuf.slice(0, 128);
  const saved = cpu.beginCall(address, args, opts);
  cpu.x[30] = BigInt(sentinel);
  cpu.nested = (cpu.nested ?? 0) + 1;
  let ended = false;
  let result = 0n;
  try {
    const outcome = cpu.run(sentinel);
    if (outcome !== 'done') {
      throw new Error(`AppStorage: native call ended as '${outcome}' (pc 0x${cpu.pc.toString(16)})`);
    }
    result = cpu.endCall(saved, opts.returns);
    ended = true;
  } finally {
    cpu.nested--;
    if (!ended) cpu.endCall(saved);
    if (context !== null) cpu.restoreContext(context);
    else {
      for (let i = 0; i < 19; i++) cpu.x[i] = args0[i];
      cpu.vbuf.set(vargs0, 0);
    }
  }
  return result;
}

function lookupSym(process, name) {
  const dyld = process?.dyld;
  if (!dyld) return 0;
  return dyld.flatLookup(name)?.value ?? dyld.flatLookup(`_${name}`)?.value ?? 0;
}

function getObjcSyms(process) {
  let c = process._storageObjcSyms;
  if (c) return c;
  const s = (name) => lookupSym(process, name);
  c = {
    objc_msgSend: s('_objc_msgSend'),
    objc_lookUpClass: s('_objc_lookUpClass') || s('_objc_getClass'),
    sel_registerName: s('_sel_registerName'),
    objc_release: s('_objc_release'),
    CFRelease: s('_CFRelease'),
    CFDataCreate: s('_CFDataCreate'),
    CFDataGetBytePtr: s('_CFDataGetBytePtr'),
    CFDataGetLength: s('_CFDataGetLength'),
    CFPropertyListCreateWithData: s('_CFPropertyListCreateWithData'),
    CFPropertyListCreateData: s('_CFPropertyListCreateData'),
    CFStringCreateWithCString: s('_CFStringCreateWithCString'),
    CFDictionaryGetValue: s('_CFDictionaryGetValue'),
    sels: new Map(),
  };
  process._storageObjcSyms = c;
  return c;
}

function sel(process, name) {
  const syms = getObjcSyms(process);
  let cached = syms.sels.get(name);
  if (cached) return cached;
  if (!syms.sel_registerName) return 0;
  const cstr = process.allocString(name);
  try {
    cached = ptrOf(callGuest(process, syms.sel_registerName, [BigInt(cstr)]));
    if (cached) syms.sels.set(name, cached);
    return cached;
  } finally {
    process.free(cstr);
  }
}

function cls(process, name) {
  const syms = getObjcSyms(process);
  if (!syms.objc_lookUpClass) return 0;
  const cstr = process.allocString(name);
  try {
    return ptrOf(callGuest(process, syms.objc_lookUpClass, [BigInt(cstr)]));
  } finally {
    process.free(cstr);
  }
}

function msgSend(process, target, selName, args = [], opts = {}) {
  const obj = ptrOf(target);
  if (!obj) return 0n;
  const syms = getObjcSyms(process);
  const s = sel(process, selName);
  if (!syms.objc_msgSend || !s) return 0n;
  return callGuest(process, syms.objc_msgSend, [BigInt(obj), BigInt(s), ...args.map((a) => BigInt.asUintN(64, BigInt(a ?? 0)))], opts);
}

function makeCFString(process, str) {
  const syms = getObjcSyms(process);
  if (!syms.CFStringCreateWithCString) return 0;
  const cstr = process.allocString(String(str ?? ''));
  try {
    return ptrOf(callGuest(process, syms.CFStringCreateWithCString, [0n, BigInt(cstr), 0x08000100n])); // kCFStringEncodingUTF8
  } finally {
    process.free(cstr);
  }
}

function makeCFPlistFromValue(process, jsVal) {
  const syms = getObjcSyms(process);
  if (!syms.CFDataCreate || !syms.CFPropertyListCreateWithData) return 0;
  const xmlBytes = serializeXmlPlist(jsVal);
  const buf = process.malloc(Math.max(1, xmlBytes.length));
  let cfData = 0;
  try {
    process.memory.copyIn(buf, xmlBytes);
    cfData = ptrOf(callGuest(process, syms.CFDataCreate, [0n, BigInt(buf), BigInt(xmlBytes.length)]));
    if (!cfData) return 0;
    // CFPropertyListCreateWithData(NULL, data, kCFPropertyListMutableContainers(1), NULL, NULL)
    return ptrOf(callGuest(process, syms.CFPropertyListCreateWithData, [0n, BigInt(cfData), 1n, 0n, 0n]));
  } finally {
    if (cfData && syms.CFRelease) callGuest(process, syms.CFRelease, [BigInt(cfData)]);
    process.free(buf);
  }
}

function readCFPlistToJS(process, plistPtr) {
  const p = ptrOf(plistPtr);
  if (!p) return null;
  const syms = getObjcSyms(process);
  if (!syms.CFPropertyListCreateData || !syms.CFDataGetBytePtr || !syms.CFDataGetLength) return null;
  // format 200 = kCFPropertyListBinaryFormat_v1_0
  const cfData = ptrOf(callGuest(process, syms.CFPropertyListCreateData, [0n, BigInt(p), 200n, 0n, 0n]));
  if (!cfData) return null;
  try {
    const len = Number(callGuest(process, syms.CFDataGetLength, [BigInt(cfData)]));
    if (len <= 0) return null;
    const ptr = ptrOf(callGuest(process, syms.CFDataGetBytePtr, [BigInt(cfData)]));
    if (!ptr) return null;
    const bytes = process.memory.bytes(ptr, len).slice();
    return parsePlistFull(bytes);
  } finally {
    if (syms.CFRelease) callGuest(process, syms.CFRelease, [BigInt(cfData)]);
  }
}

// ---- Guest libsqlite3.dylib interop --------------------------------------------------------------------------------

function getSqliteSyms(process) {
  if (!lookupSym(process, '_sqlite3_open_v2')) {
    try {
      process.dyld?.dlopen('/usr/lib/libsqlite3.dylib', process.dyld.main);
    } catch (e) {
      fail(`Could not load /usr/lib/libsqlite3.dylib: ${e?.message ?? e}`);
    }
  }
  const s = (name) => lookupSym(process, name);
  const syms = {
    open_v2: s('_sqlite3_open_v2'),
    close_v2: s('_sqlite3_close_v2') || s('_sqlite3_close'),
    prepare_v2: s('_sqlite3_prepare_v2'),
    step: s('_sqlite3_step'),
    finalize: s('_sqlite3_finalize'),
    column_count: s('_sqlite3_column_count'),
    column_name: s('_sqlite3_column_name'),
    column_type: s('_sqlite3_column_type'),
    column_int64: s('_sqlite3_column_int64'),
    column_double: s('_sqlite3_column_double'),
    column_text: s('_sqlite3_column_text'),
    column_blob: s('_sqlite3_column_blob'),
    column_bytes: s('_sqlite3_column_bytes'),
    bind_null: s('_sqlite3_bind_null'),
    bind_int64: s('_sqlite3_bind_int64'),
    bind_double: s('_sqlite3_bind_double'),
    bind_text: s('_sqlite3_bind_text'),
    bind_blob: s('_sqlite3_bind_blob'),
    changes: s('_sqlite3_changes'),
    last_insert_rowid: s('_sqlite3_last_insert_rowid'),
    errmsg: s('_sqlite3_errmsg'),
  };
  if (!syms.open_v2 || !syms.prepare_v2 || !syms.step || !syms.finalize) {
    fail('SQLite C API (libsqlite3.dylib) is unavailable in this process');
  }
  return syms;
}

function sqliteErr(process, syms, db, fallback) {
  if (db && syms.errmsg) {
    const p = ptrOf(callGuest(process, syms.errmsg, [BigInt(db)]));
    if (p) {
      try { const msg = process.readString(p); if (msg) return msg; } catch { /* ignore */ }
    }
  }
  return fallback;
}

function withSqliteDb(process, absPath, readOnly, use) {
  const syms = getSqliteSyms(process);
  const pathPtr = process.allocString(absPath);
  const dbPtrBox = process.malloc(8);
  process.memory.write64(dbPtrBox, 0n);
  let db = 0;
  try {
    const flags = readOnly ? SQLITE_OPEN_READONLY : SQLITE_OPEN_READWRITE;
    const rc = Number(BigInt.asIntN(32, callGuest(process, syms.open_v2, [BigInt(pathPtr), BigInt(dbPtrBox), BigInt(flags), 0n])));
    db = ptrOf(process.memory.read64(dbPtrBox));
    if (rc !== SQLITE_OK || !db) {
      fail(`SQLite open failed (${rc}): ${sqliteErr(process, syms, db, absPath)}`);
    }
    return use(db, syms);
  } finally {
    if (db && syms.close_v2) {
      try { callGuest(process, syms.close_v2, [BigInt(db)]); } catch { /* ignore */ }
    }
    process.free(dbPtrBox);
    process.free(pathPtr);
  }
}

function sqliteBindParam(process, syms, stmt, idx, value) {
  if (value === null || value === undefined) {
    return Number(BigInt.asIntN(32, callGuest(process, syms.bind_null, [BigInt(stmt), BigInt(idx)])));
  }
  if (typeof value === 'boolean') {
    return Number(BigInt.asIntN(32, callGuest(process, syms.bind_int64, [BigInt(stmt), BigInt(idx), value ? 1n : 0n])));
  }
  if (typeof value === 'bigint' || (typeof value === 'object' && value.long !== undefined)) {
    const v = BigInt.asIntN(64, BigInt(typeof value === 'bigint' ? value : value.long));
    return Number(BigInt.asIntN(32, callGuest(process, syms.bind_int64, [BigInt(stmt), BigInt(idx), BigInt.asUintN(64, v)])));
  }
  if (typeof value === 'number') {
    if (Number.isInteger(value) && Number.isSafeInteger(value)) {
      return Number(BigInt.asIntN(32, callGuest(process, syms.bind_int64, [BigInt(stmt), BigInt(idx), BigInt.asUintN(64, BigInt(value))])));
    }
    return Number(BigInt.asIntN(32, callGuest(process, syms.bind_double, [BigInt(stmt), BigInt(idx)], { floats: [value] })));
  }
  if (typeof value === 'object' && typeof value.hex === 'string') {
    const bytes = hexToBytes(value.hex);
    const buf = process.malloc(Math.max(1, bytes.length));
    try {
      if (bytes.length) process.memory.copyIn(buf, bytes);
      return Number(BigInt.asIntN(32, callGuest(process, syms.bind_blob, [BigInt(stmt), BigInt(idx), BigInt(buf), BigInt(bytes.length), BigInt.asUintN(64, SQLITE_TRANSIENT)])));
    } finally {
      process.free(buf);
    }
  }
  const bytes = utf8Enc.encode(String(value));
  const buf = process.malloc(bytes.length + 1);
  try {
    if (bytes.length) process.memory.copyIn(buf, bytes);
    process.memory.setByte(buf + bytes.length, 0);
    return Number(BigInt.asIntN(32, callGuest(process, syms.bind_text, [BigInt(stmt), BigInt(idx), BigInt(buf), BigInt(bytes.length), BigInt.asUintN(64, SQLITE_TRANSIENT)])));
  } finally {
    process.free(buf);
  }
}

function sqliteExecStmt(process, db, syms, sql, params = [], { limit = 200, expectRows = null } = {}) {
  const text = String(sql ?? '').trim();
  if (!text) fail('Write an SQL statement');
  const sqlBytes = utf8Enc.encode(text);
  const sqlPtr = process.malloc(sqlBytes.length + 1);
  const stmtBox = process.malloc(8);
  process.memory.write64(stmtBox, 0n);
  let stmt = 0;
  try {
    process.memory.copyIn(sqlPtr, sqlBytes);
    process.memory.setByte(sqlPtr + sqlBytes.length, 0);
    const prc = Number(BigInt.asIntN(32, callGuest(process, syms.prepare_v2, [BigInt(db), BigInt(sqlPtr), BigInt(sqlBytes.length), BigInt(stmtBox), 0n])));
    stmt = ptrOf(process.memory.read64(stmtBox));
    if (prc !== SQLITE_OK || !stmt) {
      fail(`SQLite error: ${sqliteErr(process, syms, db, `prepare failed (${prc})`)}`);
    }
    for (let i = 0; i < params.length; i++) {
      const brc = sqliteBindParam(process, syms, stmt, i + 1, params[i]);
      if (brc !== SQLITE_OK) fail(`SQLite bind error (${brc}): ${sqliteErr(process, syms, db, 'bind failed')}`);
    }
    const colCount = Number(BigInt.asIntN(32, callGuest(process, syms.column_count, [BigInt(stmt)])));
    const isRead = expectRows !== null ? expectRows : (colCount > 0 || READ_SQL_RE.test(text));
    if (isRead && colCount > 0) {
      const columns = [];
      for (let i = 0; i < colCount; i++) {
        const np = ptrOf(callGuest(process, syms.column_name, [BigInt(stmt), BigInt(i)]));
        columns.push(np ? process.readString(np) : `col${i}`);
      }
      const rows = [];
      let more = false;
      const cap = Math.max(1, Math.min(MAX_ROWS, Number(limit) || 200));
      for (;;) {
        const sr = Number(BigInt.asIntN(32, callGuest(process, syms.step, [BigInt(stmt)])));
        if (sr === SQLITE_DONE) break;
        if (sr !== SQLITE_ROW) fail(`SQLite step error (${sr}): ${sqliteErr(process, syms, db, 'step failed')}`);
        if (rows.length >= cap) { more = true; break; }
        const row = [];
        for (let i = 0; i < colCount; i++) {
          const t = Number(BigInt.asIntN(32, callGuest(process, syms.column_type, [BigInt(stmt), BigInt(i)])));
          if (t === SQLITE_NULL) {
            row.push(null);
          } else if (t === SQLITE_INTEGER) {
            const v = BigInt.asIntN(64, callGuest(process, syms.column_int64, [BigInt(stmt), BigInt(i)]));
            const num = Number(v);
            row.push(Number.isSafeInteger(num) && BigInt(num) === v ? num : { long: v.toString() });
          } else if (t === SQLITE_FLOAT) {
            row.push(callGuest(process, syms.column_double, [BigInt(stmt), BigInt(i)], { returns: 'd' }));
          } else if (t === SQLITE_BLOB) {
            const blen = Number(BigInt.asIntN(32, callGuest(process, syms.column_bytes, [BigInt(stmt), BigInt(i)])));
            const bptr = blen > 0 ? ptrOf(callGuest(process, syms.column_blob, [BigInt(stmt), BigInt(i)])) : 0;
            const preview = bptr && blen > 0 ? process.memory.bytes(bptr, Math.min(blen, 64)).slice() : new Uint8Array(0);
            row.push({ blob: blen, hex: bytesToHex(preview) });
          } else {
            const tlen = Number(BigInt.asIntN(32, callGuest(process, syms.column_bytes, [BigInt(stmt), BigInt(i)])));
            const tptr = tlen > 0 ? ptrOf(callGuest(process, syms.column_text, [BigInt(stmt), BigInt(i)])) : 0;
            const raw = tptr && tlen > 0 ? utf8Dec.decode(process.memory.bytes(tptr, Math.min(tlen, MAX_CELL_CHARS * 4)).slice()) : '';
            row.push(raw.length > MAX_CELL_CHARS ? `${raw.slice(0, MAX_CELL_CHARS)}…` : raw);
          }
        }
        rows.push(row);
      }
      return { kind: 'rows', columns, rows, more };
    }
    const sr = Number(BigInt.asIntN(32, callGuest(process, syms.step, [BigInt(stmt)])));
    if (sr !== SQLITE_DONE && sr !== SQLITE_ROW) {
      fail(`SQLite step error (${sr}): ${sqliteErr(process, syms, db, 'execution failed')}`);
    }
    const isDml = /^\s*(insert|update|delete|replace)\b/i.test(text);
    const changes = isDml && syms.changes ? Number(BigInt.asIntN(32, callGuest(process, syms.changes, [BigInt(db)]))) : null;
    const out = { kind: 'changes', changes };
    if (/^\s*insert\b/i.test(text) && syms.last_insert_rowid) {
      out.rowid = Number(BigInt.asIntN(64, callGuest(process, syms.last_insert_rowid, [BigInt(db)])));
    }
    return out;
  } finally {
    if (stmt) { try { callGuest(process, syms.finalize, [BigInt(stmt)]); } catch { /* ignore */ } }
    process.free(stmtBox);
    process.free(sqlPtr);
  }
}

function describeSqliteDb(process, absPath) {
  return withSqliteDb(process, absPath, true, (db, syms) => {
    const master = sqliteExecStmt(
      process, db, syms,
      "SELECT name, type FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY type, name",
      [], { limit: MAX_ROWS, expectRows: true },
    ).rows;
    return master.map(([table, type]) => {
      const cols = sqliteExecStmt(process, db, syms, `PRAGMA table_info(${quoteSqlIdent(table)})`, [], { limit: 1000, expectRows: true }).rows
        .map((row) => ({ name: String(row[1]), type: String(row[2] ?? ''), notNull: !!row[3], primaryKey: !!row[5] }));
      let rows = null;
      try {
        rows = sqliteExecStmt(process, db, syms, `SELECT count(*) FROM ${quoteSqlIdent(table)}`, [], { limit: 1, expectRows: true }).rows[0]?.[0] ?? 0;
      } catch { rows = null; }
      let rowid = false;
      if (type === 'table') {
        try {
          sqliteExecStmt(process, db, syms, `SELECT rowid FROM ${quoteSqlIdent(table)} LIMIT 0`, [], { limit: 1, expectRows: true });
          rowid = true;
        } catch { rowid = false; }
      }
      return { name: String(table), type: String(type), rows, columns: cols, rowid };
    });
  });
}

// ---- Keychain decoding & live Security.framework interop -----------------------------------------------------------

function parseKeychainItems(keychainBytes) {
  if (!keychainBytes || !keychainBytes.length) return [];
  let raw;
  try { raw = parsePlistFull(keychainBytes); } catch { return []; }
  if (!Array.isArray(raw)) return [];
  return raw.map((item, idx) => {
    const secClass = String(item?.class ?? 'genp');
    const data = item?.v_Data instanceof Uint8Array ? item.v_Data : null;
    const isText = data ? looksUtf8Text(data) : true;
    const valueText = data ? (isText ? utf8Dec.decode(data) : '') : '';
    const strOf = (k) => {
      const v = item?.[k];
      if (v === undefined || v === null) return '';
      if (v instanceof Uint8Array) return looksUtf8Text(v) ? utf8Dec.decode(v) : bytesToHex(v, 32);
      return String(v);
    };
    const persistRefHex = item?.persistref instanceof Uint8Array ? bytesToHex(item.persistref) : String(idx);
    return {
      id: persistRefHex,
      index: idx,
      secClass,
      classLabel: KEYCHAIN_CLASS_LABELS[secClass] ?? secClass,
      service: strOf('svce'),
      account: strOf('acct'),
      server: strOf('srvr'),
      port: typeof item?.port === 'number' ? item.port : null,
      path: strOf('path'),
      label: strOf('labl'),
      description: strOf('desc'),
      accessGroup: strOf('agrp'),
      accessible: strOf('pdmn'),
      valueSize: data?.length ?? 0,
      isBinary: !!(data && !isText),
      value: valueText,
      valueHex: data ? bytesToHex(data, 4096) : '',
      editable: (secClass === 'genp' || secClass === 'inet') && (isText || (data?.length ?? 0) <= 4096),
    };
  });
}

function getSecuritySyms(process) {
  if (!lookupSym(process, '_SecItemAdd')) {
    try {
      process.dyld?.dlopen('/System/Library/Frameworks/Security.framework/Security', process.dyld.main);
    } catch { /* Security.framework unavailable */ }
  }
  const s = (name) => lookupSym(process, name);
  return {
    SecItemAdd: s('_SecItemAdd'),
    SecItemUpdate: s('_SecItemUpdate'),
    SecItemDelete: s('_SecItemDelete'),
    SecItemCopyMatching: s('_SecItemCopyMatching'),
  };
}

// ---- Container normalization & file helpers ------------------------------------------------------------------------

function normalizeRelPath(relPath) {
  const parts = String(relPath ?? '').replace(/^\/+/, '').split('/').filter((p) => p && p !== '.');
  if (!parts.length || parts.some((p) => p === '..' || p.includes('\0'))) fail('Invalid container path');
  return parts.join('/');
}

function fileKind(relPath, bytes) {
  if (isSqliteBytes(bytes)) return 'sqlite';
  if (/\.plist$/i.test(relPath) || isBinaryPlistBytes(bytes)) return 'plist';
  if (/\.json$/i.test(relPath)) return 'json';
  if (looksUtf8Text(bytes)) return 'text';
  return 'binary';
}

/**
 * Creates the iOS App Storage controller over either a live running MachProcess or an offline IndexedDB snapshot.
 * Context shape:
 *   - process: MachProcess | null (live guest when running)
 *   - home: string (canonical HOME path)
 *   - bundleId: string
 *   - snapshot: { [absPath]: { dir, mode, mtime, data: Uint8Array } } | null (used when process is null)
 *   - kvStore: { entries(), get(k), set(k, v), remove(k), clear?() } | null (SwiftUI @AppStorage)
 *   - keychain: { load() -> Uint8Array | null, save(bytes) } | null
 *   - onContainerChanged: (snapshot) => void (called after live or offline container writes so Worker persists to IndexedDB)
 *   - onKvChanged: (kvObj) => void
 *   - onRedraw: () => void
 */
export function createIosAppStorage(ctx) {
  const home = String(ctx.home || '/private/var/mobile/Containers/Data/Application/00000000-0000-4000-8000-000000000001').replace(/\/+$/, '');
  const bundleId = String(ctx.bundleId || '');
  const proc = ctx.process ?? null;
  const isLive = !!(proc && proc.ctx?.scratch);

  const liveNodes = () => (isLive ? proc.ctx.scratch : null);
  const offlineSnap = () => (ctx.snapshot ??= {});

  function listWritableEntries() {
    const out = [];
    const prefix = `${home}/`;
    const nodes = liveNodes();
    if (nodes) {
      for (const [absPath, node] of nodes) {
        if (!absPath.startsWith(prefix)) continue;
        const rel = absPath.slice(prefix.length);
        if (!rel) continue;
        out.push({
          absPath,
          path: rel,
          dir: !!node.dir,
          link: node.link,
          size: node.dir ? 0 : (node.data?.length ?? 0),
          mtime: node.mtime ?? 0,
          data: node.dir ? null : (node.data ?? new Uint8Array(0)),
        });
      }
    } else {
      for (const [absPath, node] of Object.entries(offlineSnap())) {
        if (!absPath.startsWith(prefix)) continue;
        const rel = absPath.slice(prefix.length);
        if (!rel) continue;
        const data = node.dir ? null : (node.data instanceof Uint8Array ? node.data : new Uint8Array(node.data ?? []));
        out.push({
          absPath,
          path: rel,
          dir: !!node.dir,
          link: node.link,
          size: node.dir ? 0 : (data?.length ?? 0),
          mtime: node.mtime ?? 0,
          data,
        });
      }
    }
    out.sort((a, b) => a.path.localeCompare(b.path));
    return out;
  }

  function flushContainer() {
    if (isLive) {
      try { proc.ctx.saveContainer?.(); } catch { /* ignore */ }
      const snap = {};
      for (const [k, v] of liveNodes()) {
        if ((k === home || k.startsWith(`${home}/`)) && !k.startsWith(`${home}/tmp/`)) {
          snap[k] = v.dir
            ? { dir: true, mode: v.mode ?? 0o40755, mtime: v.mtime ?? 0 }
            : v.link !== undefined
              ? { link: v.link, mode: v.mode ?? 0o120755, mtime: v.mtime ?? 0 }
              : { dir: false, mode: v.mode ?? 0o100644, mtime: v.mtime ?? 0, data: new Uint8Array(v.data ?? []) };
        }
      }
      ctx.onContainerChanged?.(snap);
    } else {
      ctx.onContainerChanged?.(offlineSnap());
    }
    ctx.onRedraw?.();
  }

  function ensureParentDirs(absPath) {
    const parts = absPath.slice(home.length + 1).split('/');
    parts.pop();
    let cur = home;
    const nodes = liveNodes();
    const snap = offlineSnap();
    const nowSec = Math.floor(Date.now() / 1000);
    if (nodes) {
      if (!nodes.has(home)) nodes.set(home, { dir: true, mode: 0o40755, mtime: nowSec });
      for (const p of parts) {
        cur = `${cur}/${p}`;
        if (!nodes.has(cur)) nodes.set(cur, { dir: true, mode: 0o40755, mtime: nowSec });
      }
    } else {
      if (!snap[home]) snap[home] = { dir: true, mode: 0o40755, mtime: nowSec };
      for (const p of parts) {
        cur = `${cur}/${p}`;
        if (!snap[cur]) snap[cur] = { dir: true, mode: 0o40755, mtime: nowSec };
      }
    }
  }

  function readContainerBytes(relPath) {
    const clean = normalizeRelPath(relPath);
    const absPath = `${home}/${clean}`;
    const nodes = liveNodes();
    if (nodes) {
      const node = nodes.get(absPath);
      if (!node || node.dir) return null;
      return node.data ?? new Uint8Array(0);
    }
    const entry = offlineSnap()[absPath];
    if (!entry || entry.dir) return null;
    return entry.data instanceof Uint8Array ? entry.data : new Uint8Array(entry.data ?? []);
  }

  function writeContainerBytes(relPath, bytes) {
    const clean = normalizeRelPath(relPath);
    const absPath = `${home}/${clean}`;
    const data = bytes instanceof Uint8Array ? new Uint8Array(bytes) : new Uint8Array(bytes ?? []);
    ensureParentDirs(absPath);
    const nowSec = Math.floor(Date.now() / 1000);
    const nodes = liveNodes();
    if (nodes) {
      const existing = nodes.get(absPath);
      if (existing?.dir) fail(`${clean} is a directory`);
      if (existing) {
        existing.data = data;
        existing.mtime = nowSec;
      } else {
        nodes.set(absPath, { data, mode: 0o100644, mtime: nowSec, birthtime: nowSec });
      }
    } else {
      const snap = offlineSnap();
      if (snap[absPath]?.dir) fail(`${clean} is a directory`);
      snap[absPath] = { dir: false, mode: 0o100644, mtime: nowSec, data };
    }
    flushContainer();
    return { path: clean, absPath, size: data.length };
  }

  function deleteContainerFile(relPath) {
    const clean = normalizeRelPath(relPath);
    const absPath = `${home}/${clean}`;
    const nodes = liveNodes();
    if (nodes) {
      const existing = nodes.get(absPath);
      if (!existing) fail(`File not found: ${clean}`);
      if (existing.dir) {
        const prefix = `${absPath}/`;
        for (const k of nodes.keys()) if (k.startsWith(prefix)) fail(`Directory is not empty: ${clean}`);
      }
      nodes.delete(absPath);
    } else {
      const snap = offlineSnap();
      const existing = snap[absPath];
      if (!existing) fail(`File not found: ${clean}`);
      if (existing.dir) {
        const prefix = `${absPath}/`;
        for (const k of Object.keys(snap)) if (k.startsWith(prefix)) fail(`Directory is not empty: ${clean}`);
      }
      delete snap[absPath];
    }
    flushContainer();
    return { deleted: true, path: clean };
  }

  // ---- Preferences (NSUserDefaults + @AppStorage) ------------------------------------------------------------------

  function prefDomainNames() {
    const names = new Set();
    if (bundleId) names.add(bundleId);
    for (const e of listWritableEntries()) {
      const m = /^Library\/Preferences\/(.+)\.plist$/i.exec(e.path);
      if (m && !e.dir) names.add(m[1]);
    }
    const kv = ctx.kvStore?.entries?.() ?? {};
    if (Object.keys(kv).length > 0) names.add('@AppStorage');
    return [...names].sort((a, b) => {
      if (a === bundleId) return -1;
      if (b === bundleId) return 1;
      if (a === '@AppStorage') return -1;
      if (b === '@AppStorage') return 1;
      return a.localeCompare(b);
    });
  }

  function getLiveUserDefaults(domainName) {
    if (!isLive) return { ud: 0, owned: false };
    const udCls = cls(proc, 'NSUserDefaults');
    if (!udCls) return { ud: 0, owned: false };
    if (!domainName || domainName === bundleId) {
      return { ud: ptrOf(msgSend(proc, udCls, 'standardUserDefaults')), owned: false };
    }
    const alloc = ptrOf(msgSend(proc, udCls, 'alloc'));
    const suiteStr = makeCFString(proc, domainName);
    try {
      const inst = ptrOf(msgSend(proc, alloc, 'initWithSuiteName:', [suiteStr]));
      return { ud: inst, owned: !!inst };
    } finally {
      const syms = getObjcSyms(proc);
      if (suiteStr && syms.CFRelease) callGuest(proc, syms.CFRelease, [BigInt(suiteStr)]);
    }
  }

  function readPrefs(name) {
    if (name === '@AppStorage') {
      const kv = ctx.kvStore?.entries?.() ?? {};
      return Object.entries(kv)
        .map(([key, value]) => ({ key, type: 'string', value: String(value) }))
        .sort((a, b) => a.key.localeCompare(b.key));
    }
    // Live path: read through real NSUserDefaults persistentDomainForName: so unsaved in-memory keys show up immediately
    if (isLive) {
      const { ud, owned } = getLiveUserDefaults(name);
      const syms = getObjcSyms(proc);
      if (ud) {
        const domStr = makeCFString(proc, name);
        try {
          const dictPtr = ptrOf(msgSend(proc, ud, 'persistentDomainForName:', [domStr]));
          if (dictPtr) {
            const parsed = readCFPlistToJS(proc, dictPtr);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              return dictToEntries(parsed);
            }
          }
          // Fall through to plist file if persistentDomainForName returned nil (empty domain)
          const bytes = readContainerBytes(`Library/Preferences/${name}.plist`);
          return bytes?.length ? dictToEntries(parsePlistFull(bytes)) : [];
        } finally {
          if (domStr && syms.CFRelease) callGuest(proc, syms.CFRelease, [BigInt(domStr)]);
          if (owned && syms.objc_release) callGuest(proc, syms.objc_release, [BigInt(ud)]);
        }
      }
    }
    const bytes = readContainerBytes(`Library/Preferences/${name}.plist`);
    if (!bytes || !bytes.length) return [];
    const parsed = parsePlistFull(bytes);
    return dictToEntries(parsed);
  }

  function editPrefs(name, changes) {
    if (!name || !/^[^/\0]{1,200}$/.test(String(name))) fail('Invalid preference domain name');
    const list = Array.isArray(changes) ? changes : [changes];
    if (name === '@AppStorage') {
      if (!ctx.kvStore) fail('SwiftUI @AppStorage store is unavailable');
      for (const ch of list) {
        if (ch.clear) {
          for (const k of Object.keys(ctx.kvStore.entries())) ctx.kvStore.remove(k);
          continue;
        }
        const key = String(ch.key ?? '');
        if (!key) fail('The key cannot be empty');
        if (ch.remove) ctx.kvStore.remove(key);
        else ctx.kvStore.set(key, String(ch.value ?? ''));
      }
      ctx.onKvChanged?.(ctx.kvStore.entries());
      ctx.onRedraw?.();
      return { committed: true, name, entries: readPrefs(name) };
    }

    // Live NSUserDefaults edit: mutates in-memory domain, fires NSUserDefaultsDidChangeNotification & KVO, synchronizes plist
    if (isLive) {
      const { ud, owned } = getLiveUserDefaults(name);
      const syms = getObjcSyms(proc);
      if (ud) {
        try {
          for (const ch of list) {
            if (ch.clear) {
              const domStr = makeCFString(proc, name);
              try { msgSend(proc, ud, 'removePersistentDomainForName:', [domStr]); }
              finally { if (domStr && syms.CFRelease) callGuest(proc, syms.CFRelease, [BigInt(domStr)]); }
              continue;
            }
            const key = String(ch.key ?? '');
            if (!key) fail('The key cannot be empty');
            const keyStr = makeCFString(proc, key);
            try {
              if (ch.remove) {
                msgSend(proc, ud, 'removeObjectForKey:', [keyStr]);
              } else {
                const coerced = coercePrefValue(ch.type, ch.value);
                const wrapperDict = makeCFPlistFromValue(proc, { v: coerced });
                if (!wrapperDict) fail(`Could not encode value for ${key}`);
                const vKey = makeCFString(proc, 'v');
                try {
                  const valPtr = ptrOf(callGuest(proc, syms.CFDictionaryGetValue, [BigInt(wrapperDict), BigInt(vKey)]));
                  if (!valPtr) fail(`Could not extract encoded value for ${key}`);
                  msgSend(proc, ud, 'setObject:forKey:', [valPtr, keyStr]);
                } finally {
                  if (vKey && syms.CFRelease) callGuest(proc, syms.CFRelease, [BigInt(vKey)]);
                  if (syms.CFRelease) callGuest(proc, syms.CFRelease, [BigInt(wrapperDict)]);
                }
              }
            } finally {
              if (keyStr && syms.CFRelease) callGuest(proc, syms.CFRelease, [BigInt(keyStr)]);
            }
          }
          const synced = Number(msgSend(proc, ud, 'synchronize')) !== 0;
          flushContainer();
          return { committed: synced, name, entries: readPrefs(name) };
        } finally {
          if (owned && syms.objc_release) callGuest(proc, syms.objc_release, [BigInt(ud)]);
        }
      }
    }

    // Offline / stopped edit: mutate XML plist directly in container snapshot
    const rel = `Library/Preferences/${name}.plist`;
    const existing = readContainerBytes(rel);
    const dict = existing?.length ? { ...parsePlistFull(existing) } : {};
    for (const ch of list) {
      if (ch.clear) { for (const k of Object.keys(dict)) delete dict[k]; continue; }
      const key = String(ch.key ?? '');
      if (!key) fail('The key cannot be empty');
      if (ch.remove) delete dict[key];
      else dict[key] = coercePrefValue(ch.type, ch.value);
    }
    writeContainerBytes(rel, serializeXmlPlist(dict));
    return { committed: true, name, entries: readPrefs(name) };
  }

  // ---- SQLite (any SQLite 3 file anywhere in the container) --------------------------------------------------------

  function findDatabases() {
    const dbs = [];
    for (const e of listWritableEntries()) {
      if (e.dir || e.link !== undefined) continue;
      if (DB_SIDECAR_SUFFIXES.some((suf) => e.path.endsWith(suf))) continue;
      if (isSqliteBytes(e.data)) {
        dbs.push({ name: e.path, absPath: e.absPath, size: e.size });
      }
    }
    return dbs;
  }

  function resolveDb(name) {
    const clean = normalizeRelPath(name);
    const found = findDatabases().find((d) => d.name === clean);
    if (!found) fail(`SQLite database "${clean}" was not found in the app container`);
    return found;
  }

  function sqlQuery(dbName, sql, params = [], options = {}) {
    if (!isLive) fail('Start the app to query or edit SQLite databases in runtime (libsqlite3 runs inside the app process)');
    const db = resolveDb(dbName);
    const res = withSqliteDb(proc, db.absPath, false, (handle, syms) => sqliteExecStmt(proc, handle, syms, sql, params, options));
    if (res.kind !== 'rows') flushContainer();
    return res;
  }

  function tableRows(dbName, table, { offset = 0, limit = 100 } = {}) {
    if (!isLive) fail('Start the app to browse SQLite tables in runtime');
    const db = resolveDb(dbName);
    const info = describeSqliteDb(proc, db.absPath).find((t) => t.name === table)
      ?? fail(`Table ${table} does not exist in ${dbName}`);
    const lim = Math.max(1, Math.min(MAX_ROWS, Number(limit) || 100));
    const off = Math.max(0, Number(offset) || 0);
    const select = `SELECT ${info.rowid ? 'rowid AS "rowid", ' : ''}* FROM ${quoteSqlIdent(table)} LIMIT ${lim} OFFSET ${off}`;
    const res = withSqliteDb(proc, db.absPath, true, (handle, syms) => sqliteExecStmt(proc, handle, syms, select, [], { limit: lim, expectRows: true }));
    return { table: info, ...res };
  }

  function editRow(dbName, table, { rowid = null, key = null, set = null, insert = null, remove = false } = {}) {
    if (!isLive) fail('Start the app to edit SQLite rows in runtime');
    const db = resolveDb(dbName);
    const info = describeSqliteDb(proc, db.absPath).find((t) => t.name === table && t.type === 'table')
      ?? fail(`Table ${table} does not exist in ${dbName}`);
    const colSet = new Set(info.columns.map((c) => c.name));
    const checkCols = (obj) => {
      for (const col of Object.keys(obj)) if (!colSet.has(col)) fail(`Table ${table} has no column ${col}`);
    };
    const where = () => {
      if (info.rowid && rowid !== null && rowid !== undefined) {
        return [' WHERE rowid = ?', [typeof rowid === 'object' ? BigInt(rowid.long) : rowid]];
      }
      const pkCols = info.columns.filter((c) => c.primaryKey);
      if (!pkCols.length || !key) fail('Specify rowid or primary key columns');
      checkCols(key);
      return [` WHERE ${pkCols.map((c) => `${quoteSqlIdent(c.name)} = ?`).join(' AND ')}`, pkCols.map((c) => key[c.name])];
    };
    if (insert) {
      checkCols(insert);
      const cols = Object.keys(insert);
      const stmt = cols.length
        ? `INSERT INTO ${quoteSqlIdent(table)} (${cols.map(quoteSqlIdent).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`
        : `INSERT INTO ${quoteSqlIdent(table)} DEFAULT VALUES`;
      return sqlQuery(dbName, stmt, cols.map((c) => insert[c]), { expectRows: false });
    }
    if (remove) {
      const [clause, args] = where();
      return sqlQuery(dbName, `DELETE FROM ${quoteSqlIdent(table)}${clause}`, args, { expectRows: false });
    }
    if (set) {
      checkCols(set);
      const cols = Object.keys(set);
      if (!cols.length) fail('Nothing to change');
      const [clause, args] = where();
      return sqlQuery(dbName, `UPDATE ${quoteSqlIdent(table)} SET ${cols.map((c) => `${quoteSqlIdent(c)} = ?`).join(', ')}${clause}`, [...cols.map((c) => set[c]), ...args], { expectRows: false });
    }
    fail('Specify set, insert, or remove');
  }

  // ---- Keychain (Security.framework) -------------------------------------------------------------------------------

  function readKeychain() {
    const bytes = ctx.keychain?.load?.() ?? null;
    return parseKeychainItems(bytes);
  }

  function editKeychain(change) {
    const action = String(change?.action ?? '');
    const secClass = ['genp', 'inet', 'keys', 'cert'].includes(change?.secClass) ? change.secClass : 'genp';
    const encodeSecret = (ch) => (ch.isBinary ? hexToBytes(ch.value ?? '') : utf8Enc.encode(String(ch.value ?? '')));

    // Live Security.framework path (keeps in-memory SecItem.c cache + persisted keychain in lockstep!)
    if (isLive) {
      const sec = getSecuritySyms(proc);
      const syms = getObjcSyms(proc);
      if (sec.SecItemAdd && sec.SecItemUpdate && sec.SecItemDelete) {
        const buildMatchQuery = (ch) => {
          const q = { class: secClass };
          if (secClass === 'genp') {
            if (ch.service !== undefined) q.svce = String(ch.service);
            if (ch.account !== undefined) q.acct = String(ch.account);
          } else if (secClass === 'inet') {
            if (ch.server !== undefined) q.srvr = String(ch.server);
            if (ch.account !== undefined) q.acct = String(ch.account);
            if (ch.port !== undefined && ch.port !== null && ch.port !== '') q.port = Number(ch.port);
            if (ch.path !== undefined && ch.path !== '') q.path = String(ch.path);
          }
          if (ch.accessGroup) q.agrp = String(ch.accessGroup);
          return q;
        };
        const callSec = (fn, args) => Number(BigInt.asIntN(32, callGuest(proc, fn, args)));
        if (action === 'add') {
          const item = { ...buildMatchQuery(change), v_Data: encodeSecret(change) };
          if (change.label) item.labl = String(change.label);
          const cfDict = makeCFPlistFromValue(proc, item);
          if (!cfDict) fail('Could not construct Keychain item dictionary');
          try {
            const st = callSec(sec.SecItemAdd, [BigInt(cfDict), 0n]);
            if (st !== 0) fail(`SecItemAdd failed (OSStatus ${st}${st === -25299 ? ': duplicate item' : ''})`);
          } finally {
            if (syms.CFRelease) callGuest(proc, syms.CFRelease, [BigInt(cfDict)]);
          }
          ctx.onRedraw?.();
          return { ok: true, items: readKeychain() };
        }
        if (action === 'update') {
          const qDict = makeCFPlistFromValue(proc, buildMatchQuery(change));
          const upd = { v_Data: encodeSecret(change) };
          if (change.label !== undefined) upd.labl = String(change.label);
          const uDict = makeCFPlistFromValue(proc, upd);
          if (!qDict || !uDict) fail('Could not construct Keychain update dictionary');
          try {
            const st = callSec(sec.SecItemUpdate, [BigInt(qDict), BigInt(uDict)]);
            if (st !== 0) fail(`SecItemUpdate failed (OSStatus ${st})`);
          } finally {
            if (syms.CFRelease) {
              callGuest(proc, syms.CFRelease, [BigInt(qDict)]);
              callGuest(proc, syms.CFRelease, [BigInt(uDict)]);
            }
          }
          ctx.onRedraw?.();
          return { ok: true, items: readKeychain() };
        }
        if (action === 'delete') {
          const q = change.id && /^[0-9a-f]+$/i.test(change.id) && change.id.length >= 8
            ? { class: secClass, persistref: hexToBytes(change.id) }
            : buildMatchQuery(change);
          const qDict = makeCFPlistFromValue(proc, q);
          if (!qDict) fail('Could not construct Keychain delete query');
          try {
            const st = callSec(sec.SecItemDelete, [BigInt(qDict)]);
            if (st !== 0 && st !== -25300) fail(`SecItemDelete failed (OSStatus ${st})`);
          } finally {
            if (syms.CFRelease) callGuest(proc, syms.CFRelease, [BigInt(qDict)]);
          }
          ctx.onRedraw?.();
          return { ok: true, items: readKeychain() };
        }
        fail(`Unknown keychain action: ${action}`);
      }
    }

    // Offline fallback: mutate stored keychain plist directly (SecItem.c loads XML & bplist via CFPropertyListCreateWithData)
    if (!ctx.keychain) fail('Keychain store is unavailable');
    const bytes = ctx.keychain.load?.() ?? null;
    let items = [];
    if (bytes?.length) {
      try { const p = parsePlistFull(bytes); if (Array.isArray(p)) items = p; } catch { items = []; }
    }
    const matchItem = (it, ch) => {
      if (String(it?.class ?? 'genp') !== secClass) return false;
      if (secClass === 'genp') return String(it?.svce ?? '') === String(ch.service ?? '') && String(it?.acct ?? '') === String(ch.account ?? '');
      if (secClass === 'inet') return String(it?.srvr ?? '') === String(ch.server ?? '') && String(it?.acct ?? '') === String(ch.account ?? '');
      return false;
    };
    if (action === 'add') {
      if (items.some((it) => matchItem(it, change))) fail('Duplicate Keychain item already exists');
      const now = new Date();
      const rec = {
        class: secClass,
        acct: String(change.account ?? ''),
        ...(secClass === 'genp' ? { svce: String(change.service ?? '') } : { srvr: String(change.server ?? ''), port: Number(change.port || 0), path: String(change.path ?? '') }),
        ...(change.label ? { labl: String(change.label) } : {}),
        agrp: String(change.accessGroup || bundleId || 'default'),
        pdmn: 'ak',
        sync: 0,
        cdat: now,
        mdat: now,
        v_Data: encodeSecret(change),
      };
      items.push(rec);
    } else if (action === 'update') {
      const idx = Number.isInteger(change.index) && items[change.index] ? change.index : items.findIndex((it) => matchItem(it, change));
      if (idx < 0) fail('Keychain item not found');
      items[idx] = { ...items[idx], v_Data: encodeSecret(change), mdat: new Date(), ...(change.label !== undefined ? { labl: String(change.label) } : {}) };
    } else if (action === 'delete') {
      const idx = Number.isInteger(change.index) && items[change.index] ? change.index : items.findIndex((it) => matchItem(it, change));
      if (idx < 0) fail('Keychain item not found');
      items.splice(idx, 1);
    } else {
      fail(`Unknown keychain action: ${action}`);
    }
    ctx.keychain.save(serializeXmlPlist(items));
    return { ok: true, items: readKeychain() };
  }

  // ---- Files (App Sandbox explorer & live editor) ------------------------------------------------------------------

  function listFiles() {
    return listWritableEntries()
      .filter((e) => !e.dir && e.link === undefined)
      .map((e) => ({
        path: e.path,
        name: e.path.slice(e.path.lastIndexOf('/') + 1),
        folder: e.path.includes('/') ? e.path.slice(0, e.path.lastIndexOf('/')) : '',
        size: e.size,
        mtime: e.mtime,
        kind: fileKind(e.path, e.data),
      }));
  }

  function readFile(relPath) {
    const clean = normalizeRelPath(relPath);
    const bytes = readContainerBytes(clean);
    if (bytes === null) fail(`File not found: ${clean}`);
    const kind = fileKind(clean, bytes);
    const res = { path: clean, name: clean.slice(clean.lastIndexOf('/') + 1), size: bytes.length, kind, editable: false, truncated: false };
    if (kind === 'plist' && isBinaryPlistBytes(bytes)) {
      res.isBinaryPlist = true;
      try {
        const parsed = parsePlistFull(bytes);
        res.plistXml = utf8Dec.decode(serializeXmlPlist(parsed));
        res.plistJson = JSON.stringify(parsed, (_k, v) => (v instanceof Uint8Array ? `<${v.length} bytes: ${bytesToHex(v, 32)}>` : v instanceof Date ? v.toISOString() : typeof v === 'bigint' ? v.toString() : v), 2);
        res.editable = true;
      } catch (e) {
        res.plistError = e.message;
      }
      res.hex = bytesToHex(bytes, MAX_HEX_PREVIEW_BYTES);
      return res;
    }
    if (kind === 'text' || kind === 'json' || kind === 'plist') {
      res.truncated = bytes.length > MAX_TEXT_EDIT_BYTES;
      res.text = utf8Dec.decode(res.truncated ? bytes.subarray(0, MAX_TEXT_EDIT_BYTES) : bytes);
      res.editable = !res.truncated;
      return res;
    }
    res.hex = bytesToHex(bytes, MAX_HEX_PREVIEW_BYTES);
    res.truncated = bytes.length > MAX_HEX_PREVIEW_BYTES;
    return res;
  }

  function downloadFile(relPath) {
    const clean = normalizeRelPath(relPath);
    const bytes = readContainerBytes(clean);
    if (bytes === null) fail(`File not found: ${clean}`);
    return { path: clean, name: clean.slice(clean.lastIndexOf('/') + 1), bytes: new Uint8Array(bytes) };
  }

  function writeFile(relPath, { text = undefined, base64 = undefined } = {}) {
    let bytes;
    if (typeof base64 === 'string') bytes = base64ToBytes(base64);
    else if (typeof text === 'string') bytes = utf8Enc.encode(text);
    else fail('Provide text or base64 content');
    return writeContainerBytes(relPath, bytes);
  }

  // ---- Overview & dispatcher ---------------------------------------------------------------------------------------

  function overview() {
    const prefs = prefDomainNames().map((name) => {
      try { return { name, entries: readPrefs(name), isAppStorage: name === '@AppStorage' }; }
      catch (e) { return { name, error: String(e?.message ?? e), entries: [], isAppStorage: name === '@AppStorage' }; }
    });
    const databases = findDatabases().map((db) => {
      if (!isLive) {
        return { name: db.name, size: db.size, tables: [], offline: true };
      }
      try {
        return { name: db.name, size: db.size, tables: describeSqliteDb(proc, db.absPath) };
      } catch (e) {
        return { name: db.name, size: db.size, error: String(e?.message ?? e), tables: [] };
      }
    });
    const keychain = readKeychain();
    const files = listFiles();
    return { bundleId, live: isLive, prefs, databases, keychain, files };
  }

  return {
    overview,
    prefs: (name) => ({ name, entries: readPrefs(name), isAppStorage: name === '@AppStorage' }),
    editPrefs,
    tableRows,
    sql: (db, sql, params, options) => sqlQuery(db, sql, params, options),
    editRow,
    keychain: () => ({ items: readKeychain() }),
    editKeychain,
    files: () => ({ files: listFiles() }),
    readFile,
    writeFile,
    deleteFile: deleteContainerFile,
    downloadFile,
  };
}

/** Dispatches a single RPC payload `{ op, ... }` (exact contract mirrored from APK Browser Lab's appStorage op). */
export function handleAppStorageOp(ctx, payload = {}) {
  const storage = createIosAppStorage(ctx);
  const op = String(payload?.op ?? 'overview');
  switch (op) {
    case 'overview': return storage.overview();
    case 'prefs': return storage.prefs(String(payload.name ?? ''));
    case 'edit-prefs': return storage.editPrefs(String(payload.name ?? ''), payload.changes ?? []);
    case 'rows': return storage.tableRows(String(payload.db ?? ''), String(payload.table ?? ''), { offset: payload.offset, limit: payload.limit });
    case 'sql': return storage.sql(String(payload.db ?? ''), String(payload.sql ?? ''), payload.params ?? [], { limit: payload.limit });
    case 'edit-row': return storage.editRow(String(payload.db ?? ''), String(payload.table ?? ''), payload.change ?? {});
    case 'keychain': return storage.keychain();
    case 'edit-keychain': return storage.editKeychain(payload.change ?? {});
    case 'files': return storage.files();
    case 'read-file': return storage.readFile(String(payload.path ?? ''));
    case 'write-file': return storage.writeFile(String(payload.path ?? ''), { text: payload.text, base64: payload.base64 });
    case 'delete-file': return storage.deleteFile(String(payload.path ?? ''));
    case 'download-file': return storage.downloadFile(String(payload.path ?? ''));
    default: fail(`Unknown appStorage op: ${op}`);
  }
}
