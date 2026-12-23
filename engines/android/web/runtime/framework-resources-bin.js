// Compact binary format for framework-resources (FWRS v1): replaces gunzip + 6.2 MiB JSON.parse + eager fromJSON
// with a compact indexed binary decoded lazily per resource ID, producing identical JS entry objects.
// Zero external dependencies; DOM-free; no process.*.

const MAGIC = 0x53525746;   // 'FWRS'
const VERSION = 1;
const KINDS = ['bag', 'string', 'boolean', 'integer', 'reference', 'attribute', 'dimension', 'fraction', 'float', 'color', 'null', 'unresolved'];
const KIND_TO_CODE = new Map(KINDS.map((k, i) => [k, i]));
const utf8Enc = new TextEncoder();
const utf8Dec = new TextDecoder('utf-8', { fatal: true });

const F_HAS_REF = 1 << 0;
const F_HAS_UNIT = 1 << 1;
const F_HAS_REASON = 1 << 2;
const F_HAS_EMPTY = 1 << 3;
const F_HAS_DATATYPE = 1 << 4;
const F_VAL_STR = 1 << 5;
const F_VAL_NUM = 1 << 6;
const F_VAL_BOOL = 1 << 7;

class ByteBuilder {
  constructor(initial = 65536) { this.buf = new Uint8Array(initial); this.view = new DataView(this.buf.buffer); this.len = 0; }
  ensure(extra) {
    if (this.len + extra <= this.buf.length) return;
    let next = this.buf.length;
    while (next < this.len + extra) next <<= 1;
    const grown = new Uint8Array(next);
    grown.set(this.buf.subarray(0, this.len));
    this.buf = grown; this.view = new DataView(this.buf.buffer);
  }
  align4() { const rem = this.len & 3; if (rem) { const pad = 4 - rem; this.ensure(pad); this.len += pad; } }
  u8(v) { this.ensure(1); this.buf[this.len++] = v & 0xff; }
  u16(v) { this.ensure(2); this.view.setUint16(this.len, v & 0xffff, true); this.len += 2; }
  u32(v) { this.ensure(4); this.view.setUint32(this.len, v >>> 0, true); this.len += 4; }
  f64(v) { this.ensure(8); this.view.setFloat64(this.len, v, true); this.len += 8; }
  bytes(arr) { this.ensure(arr.length); this.buf.set(arr, this.len); this.len += arr.length; }
  finish() { return this.buf.slice(0, this.len); }
}

/** Encodes a parsed framework-resources JSON dataset into FWRS v1 binary bytes. */
export function encodeFrameworkResourcesBin(data) {
  if (!data || data.schemaVersion !== 1 || !Array.isArray(data.entries) || !Array.isArray(data.packages)) {
    throw new Error('Invalid framework resource JSON dataset for binary encoding');
  }
  const strMap = new Map(), strList = [];
  const internStr = s => {
    let idx = strMap.get(s);
    if (idx === undefined) { idx = strList.length; strMap.set(s, idx); strList.push(s); }
    return idx;
  };
  const cfgMap = new Map(), cfgList = [];
  const internCfg = cfg => {
    const bytes = Array.isArray(cfg.bytes) ? cfg.bytes : Array.from(cfg.bytes || []);
    const key = `${cfg.isDefault ? 1 : 0}:${bytes.join(',')}`;
    let idx = cfgMap.get(key);
    if (idx === undefined) { idx = cfgList.length; cfgMap.set(key, idx); cfgList.push({ isDefault: !!cfg.isDefault, bytes }); }
    return idx;
  };
  const unitMap = new Map(), unitList = [];
  const internUnit = u => {
    let idx = unitMap.get(u);
    if (idx === undefined) { idx = unitList.length; unitMap.set(u, idx); unitList.push(u); }
    return idx;
  };
  const reasonMap = new Map(), reasonList = [];
  const internReason = r => {
    let idx = reasonMap.get(r);
    if (idx === undefined) { idx = reasonList.length; reasonMap.set(r, idx); reasonList.push(r); }
    return idx;
  };

  const sortedEntries = data.entries.map(([id, vars]) => [id >>> 0, vars]).sort((a, b) => a[0] - b[0]);
  const entryCount = sortedEntries.length;
  const pkgRecords = data.packages.map(p => ({ id: p.id >>> 0, nameIdx: internStr(p.name) }));
  const sourceIdx = data.source != null ? internStr(String(data.source)) : 0xffffffff;
  const profileIdx = (data.profile ?? data.selectedProfile) != null ? internStr(String(data.profile ?? data.selectedProfile)) : 0xffffffff;

  const rec = new ByteBuilder(256 * 1024);
  const ids = new Uint32Array(entryCount);
  const offsets = new Uint32Array(entryCount);

  const writeValue = (b, v, isItem) => {
    const kindCode = KIND_TO_CODE.get(v.kind);
    if (kindCode === undefined) throw new Error(`Unsupported resource kind: ${v.kind}`);
    let flags = 0;
    if (v.reference !== undefined) flags |= F_HAS_REF;
    if (v.unit !== undefined) flags |= F_HAS_UNIT;
    if (v.reason !== undefined && v.kind !== 'bag') flags |= F_HAS_REASON;
    if (v.empty !== undefined) flags |= F_HAS_EMPTY;
    if (v.dataType !== undefined) flags |= F_HAS_DATATYPE;
    if (typeof v.value === 'string') flags |= F_VAL_STR;
    else if (typeof v.value === 'number') flags |= F_VAL_NUM;
    else if (typeof v.value === 'boolean') flags |= F_VAL_BOOL;

    b.u8(kindCode);
    b.u8(flags);
    if (isItem) {
      b.u32(v.name >>> 0);
    } else {
      b.u16(internCfg(v.config));
      b.u32(internStr(v.packageName));
      b.u32(internStr(v.resourceType));
      b.u32(internStr(v.name));
    }
    if (flags & F_HAS_DATATYPE) { b.u8(v.dataType & 0xff); b.u32(v.rawData >>> 0); }
    if (flags & F_HAS_REF) b.u32(v.reference >>> 0);
    if (flags & F_HAS_UNIT) b.u8(internUnit(v.unit));
    if (flags & F_HAS_REASON) b.u16(internReason(v.reason));
    if (flags & F_HAS_EMPTY) b.u8(v.empty ? 1 : 0);
    if (flags & F_VAL_STR) b.u32(internStr(v.value));
    else if (flags & F_VAL_NUM) b.f64(v.value);
    else if (flags & F_VAL_BOOL) b.u8(v.value ? 1 : 0);

    if (!isItem && kindCode === 0) {
      b.u32((v.parent ?? 0) >>> 0);
      const items = v.items ?? [];
      b.u32(items.length);
      for (let i = 0; i < items.length; i++) writeValue(b, items[i], true);
    }
  };

  // Deduplicate fullName -> id in data.entries order (exact match to fromJSON's namesMap.set(variants[0].fullName, id))
  const nameMap = new Map();
  for (let i = 0; i < data.entries.length; i++) {
    const [rawId, vars] = data.entries[i];
    nameMap.set(vars[0].fullName, rawId >>> 0);
  }
  const namePairs = [...nameMap.entries()].map(([fullName, id]) => ({ fullName, strIdx: internStr(fullName), id }));
  namePairs.sort((a, b) => (a.fullName < b.fullName ? -1 : a.fullName > b.fullName ? 1 : 0));
  const nameCount = namePairs.length;

  for (let i = 0; i < entryCount; i++) {
    const [id, vars] = sortedEntries[i];
    ids[i] = id;
    offsets[i] = rec.len;
    rec.u16(vars.length);
    for (let j = 0; j < vars.length; j++) writeValue(rec, vars[j], false);
  }

  const unitStrIndices = unitList.map(internStr);
  const reasonStrIndices = reasonList.map(internStr);
  const strChunks = new Array(strList.length);
  const strOffs = new Uint32Array(strList.length + 1);
  let totalStrBytes = 0;
  for (let i = 0; i < strList.length; i++) {
    const enc = utf8Enc.encode(strList[i]);
    strChunks[i] = enc;
    strOffs[i] = totalStrBytes;
    totalStrBytes += enc.length;
  }
  strOffs[strList.length] = totalStrBytes;

  const out = new ByteBuilder(64 * 1024 + totalStrBytes + rec.len + entryCount * 16);
  for (let i = 0; i < 21; i++) out.u32(0);   // 84-byte header

  const pkgOff = out.len;
  for (const p of pkgRecords) { out.u32(p.id); out.u32(p.nameIdx); }
  const cfgOff = out.len;
  for (const c of cfgList) {
    out.u8(c.isDefault ? 1 : 0);
    out.u16(c.bytes.length);
    for (let i = 0; i < c.bytes.length; i++) out.u8(c.bytes[i]);
  }
  out.align4();
  const unitOff = out.len;
  for (const si of unitStrIndices) out.u32(si);
  const reasonOff = out.len;
  for (const si of reasonStrIndices) out.u32(si);
  const idsOff = out.len;
  out.bytes(new Uint8Array(ids.buffer, ids.byteOffset, ids.byteLength));
  const offsetsOff = out.len;
  out.bytes(new Uint8Array(offsets.buffer, offsets.byteOffset, offsets.byteLength));
  const namesOff = out.len;
  for (let i = 0; i < nameCount; i++) { out.u32(namePairs[i].strIdx); out.u32(namePairs[i].id); }
  const strOffsOff = out.len;
  out.bytes(new Uint8Array(strOffs.buffer, strOffs.byteOffset, strOffs.byteLength));
  const strBlobOff = out.len;
  for (let i = 0; i < strChunks.length; i++) out.bytes(strChunks[i]);
  out.align4();
  const recOff = out.len;
  out.bytes(rec.finish());

  const h = out.view;
  h.setUint32(0, MAGIC, true);
  h.setUint32(4, VERSION, true);
  h.setUint32(8, entryCount, true);
  h.setUint32(12, strList.length, true);
  h.setUint32(16, cfgList.length, true);
  h.setUint32(20, pkgRecords.length, true);
  h.setUint32(24, unitStrIndices.length, true);
  h.setUint32(28, reasonStrIndices.length, true);
  h.setUint32(32, pkgOff, true);
  h.setUint32(36, cfgOff, true);
  h.setUint32(40, unitOff, true);
  h.setUint32(44, reasonOff, true);
  h.setUint32(48, idsOff, true);
  h.setUint32(52, offsetsOff, true);
  h.setUint32(56, namesOff, true);
  h.setUint32(60, strOffsOff, true);
  h.setUint32(64, strBlobOff, true);
  h.setUint32(68, recOff, true);
  h.setUint32(72, sourceIdx, true);
  h.setUint32(76, profileIdx, true);
  h.setUint32(80, nameCount, true);
  return out.finish();
}

/** Lazy binary-backed view of FWRS v1 bytes: O(log N) lookup by ID or fullName, decodes each ID on first access. */
export function openFrameworkResourcesBin(rawInput, { sourceCookie = 2, bagReason } = {}) {
  const bytes = rawInput instanceof Uint8Array ? rawInput : new Uint8Array(rawInput);
  if (bytes.byteLength < 84) throw new Error('Invalid binary framework resource dataset: truncated header');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== MAGIC || view.getUint32(4, true) !== VERSION) {
    throw new Error('Invalid binary framework resource dataset: bad magic/version');
  }
  const entryCount = view.getUint32(8, true);
  const strCount = view.getUint32(12, true);
  const cfgCount = view.getUint32(16, true);
  const pkgCount = view.getUint32(20, true);
  const unitCount = view.getUint32(24, true);
  const reasonCount = view.getUint32(28, true);
  const pkgOff = view.getUint32(32, true);
  const cfgOff = view.getUint32(36, true);
  const unitOff = view.getUint32(40, true);
  const reasonOff = view.getUint32(44, true);
  const idsOff = view.getUint32(48, true);
  const offsetsOff = view.getUint32(52, true);
  const namesOff = view.getUint32(56, true);
  const strOffsOff = view.getUint32(60, true);
  const strBlobOff = view.getUint32(64, true);
  const recOff = view.getUint32(68, true);
  const sourceIdx = view.getUint32(72, true);
  const profileIdx = view.getUint32(76, true);
  const nameCount = view.getUint32(80, true);

  const strCache = new Array(strCount).fill(null);
  const strAt = idx => {
    const cached = strCache[idx];
    if (cached !== null) return cached;
    const s0 = strBlobOff + view.getUint32(strOffsOff + idx * 4, true);
    const s1 = strBlobOff + view.getUint32(strOffsOff + (idx + 1) * 4, true);
    const len = s1 - s0;
    let out;
    if (len === 0) out = '';
    else if (len <= 64) {
      let ascii = true;
      for (let k = s0; k < s1; k++) if (bytes[k] >= 0x80) { ascii = false; break; }
      if (ascii) {
        let s = '', k = s0;
        const end4 = s1 - 3;
        for (; k < end4; k += 4) s += String.fromCharCode(bytes[k], bytes[k + 1], bytes[k + 2], bytes[k + 3]);
        for (; k < s1; k++) s += String.fromCharCode(bytes[k]);
        out = s;
      } else out = utf8Dec.decode(bytes.subarray(s0, s1));
    } else out = utf8Dec.decode(bytes.subarray(s0, s1));
    return (strCache[idx] = out);
  };

  // Zero-alloc ASCII compare of string table entry `idx` vs JS string `text`
  const cmpStr = (idx, text) => {
    const cached = strCache[idx];
    if (cached !== null) return cached === text ? 0 : cached < text ? -1 : 1;
    const s0 = strBlobOff + view.getUint32(strOffsOff + idx * 4, true);
    const s1 = strBlobOff + view.getUint32(strOffsOff + (idx + 1) * 4, true);
    const len = s1 - s0, tlen = text.length, lim = len < tlen ? len : tlen;
    for (let k = 0; k < lim; k++) {
      const b = bytes[s0 + k];
      if (b >= 0x80) { const s = strAt(idx); return s === text ? 0 : s < text ? -1 : 1; }
      const c = text.charCodeAt(k);
      if (b !== c) return b < c ? -1 : 1;
    }
    if (len === tlen) return 0;
    if (len < tlen) return -1;
    if (bytes[s0 + tlen] < 0x80) return 1;
    const s = strAt(idx);
    return s === text ? 0 : s < text ? -1 : 1;
  };

  const packages = new Array(pkgCount);
  for (let i = 0, p = pkgOff; i < pkgCount; i++, p += 8) {
    packages[i] = { id: view.getUint32(p, true), name: strAt(view.getUint32(p + 4, true)) };
  }
  const configs = new Array(cfgCount);
  for (let i = 0, p = cfgOff; i < cfgCount; i++) {
    const isDefault = bytes[p++] !== 0;
    const len = view.getUint16(p, true); p += 2;
    const arr = new Array(len);
    for (let k = 0; k < len; k++) arr[k] = bytes[p++];
    configs[i] = Object.freeze({ isDefault, bytes: arr });
  }
  const units = new Array(unitCount);
  for (let i = 0; i < unitCount; i++) units[i] = strAt(view.getUint32(unitOff + i * 4, true));
  const reasons = new Array(reasonCount);
  for (let i = 0; i < reasonCount; i++) reasons[i] = strAt(view.getUint32(reasonOff + i * 4, true));

  const findIdIndex = id => {
    id = id >>> 0;
    let lo = 0, hi = entryCount - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const cur = view.getUint32(idsOff + mid * 4, true);
      if (cur === id) return mid;
      if (cur < id) lo = mid + 1; else hi = mid - 1;
    }
    return -1;
  };

  const decodeAt = (id, idx) => {
    let p = recOff + view.getUint32(offsetsOff + idx * 4, true);
    const varCount = view.getUint16(p, true); p += 2;
    const list = new Array(varCount);
    for (let j = 0; j < varCount; j++) {
      const kindCode = bytes[p++], flags = bytes[p++];
      const kind = KINDS[kindCode];
      const cfg = configs[view.getUint16(p, true)]; p += 2;
      const packageName = strAt(view.getUint32(p, true)); p += 4;
      const resourceType = strAt(view.getUint32(p, true)); p += 4;
      const name = strAt(view.getUint32(p, true)); p += 4;
      const entry = { id, packageName, resourceType, name, fullName: `${packageName}:${resourceType}/${name}`, config: cfg, kind, value: null, sourceCookie };
      if (flags & F_HAS_DATATYPE) { entry.dataType = bytes[p++]; entry.rawData = view.getUint32(p, true); p += 4; }
      if (flags & F_HAS_REF) { entry.reference = view.getUint32(p, true); p += 4; }
      if (flags & F_HAS_UNIT) { entry.unit = units[bytes[p++]]; }
      if (flags & F_HAS_REASON) { entry.reason = reasons[view.getUint16(p, true)]; p += 2; }
      if (flags & F_HAS_EMPTY) { entry.empty = bytes[p++] !== 0; }
      if (flags & F_VAL_STR) { entry.value = strAt(view.getUint32(p, true)); p += 4; }
      else if (flags & F_VAL_NUM) { entry.value = view.getFloat64(p, true); p += 8; }
      else if (flags & F_VAL_BOOL) { entry.value = bytes[p++] !== 0; }
      if (kindCode === 0) {
        entry.parent = view.getUint32(p, true); p += 4;
        const itemCount = view.getUint32(p, true); p += 4;
        const items = new Array(itemCount);
        for (let k = 0; k < itemCount; k++) {
          const ik = KINDS[bytes[p++]], iflags = bytes[p++];
          const iname = view.getUint32(p, true); p += 4;
          const item = { name: iname, kind: ik, value: null, sourceCookie };
          if (iflags & F_HAS_DATATYPE) { item.dataType = bytes[p++]; item.rawData = view.getUint32(p, true); p += 4; }
          if (iflags & F_HAS_REF) { item.reference = view.getUint32(p, true); p += 4; }
          if (iflags & F_HAS_UNIT) { item.unit = units[bytes[p++]]; }
          if (iflags & F_HAS_REASON) { item.reason = reasons[view.getUint16(p, true)]; p += 2; }
          if (iflags & F_HAS_EMPTY) { item.empty = bytes[p++] !== 0; }
          if (iflags & F_VAL_STR) { item.value = strAt(view.getUint32(p, true)); p += 4; }
          else if (iflags & F_VAL_NUM) { item.value = view.getFloat64(p, true); p += 8; }
          else if (iflags & F_VAL_BOOL) { item.value = bytes[p++] !== 0; }
          items[k] = item;
        }
        entry.items = items;
        entry.reason = bagReason ? bagReason(resourceType) : `a ${resourceType} resource is a bag (a map of entries, as a style, an array, plurals and an attr are), not a single value`;
      }
      list[j] = entry;
    }
    return list;
  };

  const entryCache = new Map();
  const extraEntries = new Map();
  const entries = {
    get size() { return entryCount + extraEntries.size; },
    has(id) { return entryCache.has(id) || extraEntries.has(id) || findIdIndex(id) >= 0; },
    get(id) {
      let v = entryCache.get(id);
      if (v !== undefined) return v;
      if (extraEntries.has(id)) return extraEntries.get(id);
      const idx = findIdIndex(id);
      if (idx < 0) return undefined;
      v = decodeAt(id >>> 0, idx);
      entryCache.set(id >>> 0, v);
      return v;
    },
    set(id, v) {
      if (findIdIndex(id) >= 0) entryCache.set(id >>> 0, v);
      else extraEntries.set(id >>> 0, v);
      return this;
    },
    *keys() {
      for (let i = 0; i < entryCount; i++) yield view.getUint32(idsOff + i * 4, true);
      yield* extraEntries.keys();
    },
    *values() {
      for (let i = 0; i < entryCount; i++) yield this.get(view.getUint32(idsOff + i * 4, true));
      yield* extraEntries.values();
    },
    *entries() {
      for (let i = 0; i < entryCount; i++) { const id = view.getUint32(idsOff + i * 4, true); yield [id, this.get(id)]; }
      yield* extraEntries.entries();
    },
    [Symbol.iterator]() { return this.entries(); },
    forEach(cb, thisArg) { for (const [k, v] of this.entries()) cb.call(thisArg, v, k, this); },
  };

  const extraNames = new Map();
  const findNameId = name => {
    if (extraNames.has(name)) return extraNames.get(name);
    let lo = 0, hi = nameCount - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const si = view.getUint32(namesOff + mid * 8, true);
      const cmp = cmpStr(si, name);
      if (cmp === 0) return view.getUint32(namesOff + mid * 8 + 4, true);
      if (cmp < 0) lo = mid + 1; else hi = mid - 1;
    }
    return undefined;
  };
  const names = {
    get size() { return nameCount + extraNames.size; },
    has(name) { return findNameId(name) !== undefined; },
    get(name) { return findNameId(name); },
    set(name, id) { extraNames.set(name, id); return this; },
    *keys() {
      for (let i = 0; i < nameCount; i++) yield strAt(view.getUint32(namesOff + i * 8, true));
      yield* extraNames.keys();
    },
    *values() {
      for (let i = 0; i < nameCount; i++) yield view.getUint32(namesOff + i * 8 + 4, true);
      yield* extraNames.values();
    },
    *entries() {
      for (let i = 0; i < nameCount; i++) yield [strAt(view.getUint32(namesOff + i * 8, true)), view.getUint32(namesOff + i * 8 + 4, true)];
      yield* extraNames.entries();
    },
    [Symbol.iterator]() { return this.entries(); },
  };

  const dataset = {
    source: sourceIdx === 0xffffffff ? null : strAt(sourceIdx),
    profile: profileIdx === 0xffffffff ? null : strAt(profileIdx),
    entryCount,
  };
  return { packages, entries, names, dataset };
}
