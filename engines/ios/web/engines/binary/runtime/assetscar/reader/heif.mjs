// HEIF (ISO/IEC 23008-12) container reader for the HEIF images an asset catalog holds: a 'RAWD' rendition of pixel
// format 'HEIF' (an imageset whose source is a .heic file) and a 'CELM' bitmap of compression 9 "hevc" (actool's
// "compact" compression). Our own code from the ISO base media file format (ISO/IEC 14496-12) and HEIF box
// definitions; no dependency, runs in Node and in browser Workers. It reads the structure only: the HEVC bitstreams
// of the coded items are handed to a decoder (heif-decode.mjs).
//
//   const h = parseHeif(bytes);
//   h.brands, h.primary                        -> major/compatible brands, the primary item id
//   h.items                                    -> Map id -> { id, type, name, hidden, props: {...}, refs: {dimg:[...], auxl:[...]}, data() }
//   describeHeif(h)                            -> { width, height (ispe of the primary, after clap/irot), kind: 'hvc1'|'grid',
//                                                  grid {rows, columns, outputWidth, outputHeight}, tiles [item...],
//                                                  alpha {kind, tiles, grid, ...} | null, colr, irot, imir, clap, hvcC... }
//   hvcCodecString(hvcC)                       -> 'hvc1.1.6.L93.B0' (ISO/IEC 14496-15 annex E)
export class HeifError extends Error {}

const latin1 = new TextDecoder('latin1');
const utf8 = new TextDecoder('utf-8');

class R {
  constructor(b) { this.b = b; this.dv = new DataView(b.buffer, b.byteOffset, b.byteLength); }
  u8(p) { return this.b[p]; }
  u16(p) { return this.dv.getUint16(p, false); }
  u32(p) { return this.dv.getUint32(p, false); }
  u64(p) { const hi = this.dv.getUint32(p, false), lo = this.dv.getUint32(p + 4, false); return hi * 4294967296 + lo; }
  uN(p, n) { return n === 0 ? 0 : n === 1 ? this.u8(p) : n === 2 ? this.u16(p) : n === 4 ? this.u32(p) : n === 8 ? this.u64(p) : (() => { throw new HeifError(`field of ${n} bytes`); })(); }
  tag(p) { return latin1.decode(this.b.subarray(p, p + 4)); }
  cstr(p, end) { let z = p; while (z < end && this.b[z]) z++; return { s: utf8.decode(this.b.subarray(p, z)), next: Math.min(end, z + 1) }; }
}

/** the boxes of b[start..end): [{type, start (of the header), body (offset of the payload), end}] */
function boxes(r, start, end) {
  const out = [];
  let p = start;
  while (p + 8 <= end) {
    let size = r.u32(p), body = p + 8;
    const type = r.tag(p + 4);
    if (size === 1) { size = r.u64(p + 8); body = p + 16; } else if (size === 0) size = end - p;
    if (size < body - p || p + size > end) throw new HeifError(`box '${type}' at ${p}: size ${size} runs past its parent (${end - p} bytes left)`);
    out.push({ type, start: p, body, end: p + size });
    p += size;
  }
  return out;
}
const full = (r, b) => ({ version: r.u8(b.body), flags: (r.u8(b.body + 1) << 16) | r.u16(b.body + 2), body: b.body + 4 });

// ---------- item properties (ipco children)
function parseProperty(r, b) {
  const p = { type: b.type };
  switch (b.type) {
    case 'ispe': { const f = full(r, b); p.width = r.u32(f.body); p.height = r.u32(f.body + 4); break; }
    case 'hvcC': p.hvcC = parseHvcC(r.b.subarray(b.body, b.end)); break;
    case 'colr': {
      p.colourType = r.tag(b.body);
      if (p.colourType === 'nclx') { p.colourPrimaries = r.u16(b.body + 4); p.transferCharacteristics = r.u16(b.body + 6); p.matrixCoefficients = r.u16(b.body + 8); p.fullRange = !!(r.u8(b.body + 10) & 0x80); }
      else if (p.colourType === 'prof' || p.colourType === 'rICC') { p.icc = r.b.subarray(b.body + 4, b.end); p.iccDescription = iccDescription(p.icc); }
      break;
    }
    case 'pixi': { const f = full(r, b); const n = r.u8(f.body); p.bitsPerChannel = []; for (let i = 0; i < n; i++) p.bitsPerChannel.push(r.u8(f.body + 1 + i)); break; }
    case 'irot': p.angle = (r.u8(b.body) & 3) * 90; break;   // anticlockwise, in units of 90 degrees
    case 'imir': p.axis = r.u8(b.body) & 1; break;            // 0: vertical axis (left and right swap), 1: horizontal axis (top and bottom swap)
    case 'clap': { const v = (q) => r.dv.getInt32(q, false); p.widthN = r.u32(b.body); p.widthD = r.u32(b.body + 4); p.heightN = r.u32(b.body + 8); p.heightD = r.u32(b.body + 12); p.hOffN = v(b.body + 16); p.hOffD = r.u32(b.body + 20); p.vOffN = v(b.body + 24); p.vOffD = r.u32(b.body + 28); break; }
    case 'auxC': { const f = full(r, b); p.auxType = r.cstr(f.body, b.end).s; break; }
    case 'pasp': p.hSpacing = r.u32(b.body); p.vSpacing = r.u32(b.body + 4); break;
    default: p.bytes = r.b.subarray(b.body, b.end);
  }
  return p;
}

// the profile's 'desc' tag text (ICC v2 textDescriptionType or v4 multiLocalizedUnicodeType), for the report only
function iccDescription(icc) {
  try {
    const r = new R(icc), n = r.u32(128);
    for (let i = 0; i < n; i++) {
      const q = 132 + 12 * i;
      if (r.tag(q) !== 'desc') continue;
      const off = r.u32(q + 4), t = r.tag(off);
      if (t === 'desc') { const len = r.u32(off + 8); return latin1.decode(icc.subarray(off + 12, off + 12 + len)).replace(/\0+$/, ''); }
      if (t === 'mluc') { const rec = off + 16, len = r.u32(rec + 4), at = r.u32(rec + 8); let s = ''; for (let k = 0; k < len; k += 2) s += String.fromCharCode(r.u16(off + at + k)); return s; }
    }
  } catch { /* not a profile this reads */ }
  return null;
}

/** HEVCDecoderConfigurationRecord (ISO/IEC 14496-15 8.3.3.1) */
export function parseHvcC(b) {
  const r = new R(b);
  if (b.length < 23) throw new HeifError(`hvcC: ${b.length} bytes`);
  const c = {
    bytes: b,
    configurationVersion: r.u8(0),
    profileSpace: r.u8(1) >> 6, tierFlag: (r.u8(1) >> 5) & 1, profileIdc: r.u8(1) & 31,
    profileCompatibilityFlags: r.u32(2),
    constraintIndicatorFlags: [...b.subarray(6, 12)],
    levelIdc: r.u8(12),
    chromaFormat: r.u8(16) & 3,
    bitDepthLuma: (r.u8(17) & 7) + 8, bitDepthChroma: (r.u8(18) & 7) + 8,
    lengthSize: (r.u8(21) & 3) + 1,
    arrays: [],
  };
  const n = r.u8(22);
  let p = 23;
  for (let i = 0; i < n; i++) {
    const type = r.u8(p) & 63, count = r.u16(p + 1); p += 3;
    const nalus = [];
    for (let k = 0; k < count; k++) { const len = r.u16(p); nalus.push(b.subarray(p + 2, p + 2 + len)); p += 2 + len; }
    c.arrays.push({ type, nalus });
  }
  return c;
}

/** the codec string of an hvcC for WebCodecs (ISO/IEC 14496-15 annex E.3) */
export function hvcCodecString(c) {
  const space = ['', 'A', 'B', 'C'][c.profileSpace];
  let rev = 0;   // the 32 compatibility flags in reverse bit order
  for (let i = 0; i < 32; i++) if (c.profileCompatibilityFlags & (1 << i)) rev |= 1 << (31 - i);
  const cons = [...c.constraintIndicatorFlags];
  while (cons.length && cons[cons.length - 1] === 0) cons.pop();
  return [`hvc1`, `${space}${c.profileIdc}`, (rev >>> 0).toString(16).toUpperCase(), `${c.tierFlag ? 'H' : 'L'}${c.levelIdc}`, ...cons.map((x) => x.toString(16).toUpperCase())].join('.');
}

/** the HEIF file's structure */
export function parseHeif(bytes) {
  if (!(bytes instanceof Uint8Array)) bytes = new Uint8Array(bytes);
  const r = new R(bytes);
  const top = boxes(r, 0, bytes.length);
  const ftyp = top.find((b) => b.type === 'ftyp');
  if (!ftyp) throw new HeifError('no ftyp box: not an ISO base media file');
  const brands = { major: r.tag(ftyp.body), minor: r.u32(ftyp.body + 4), compatible: [] };
  for (let p = ftyp.body + 8; p + 4 <= ftyp.end; p += 4) brands.compatible.push(r.tag(p));
  if (![brands.major, ...brands.compatible].some((x) => x === 'mif1' || x === 'msf1' || x === 'heic' || x === 'heix')) throw new HeifError(`brands ${brands.major} [${brands.compatible.join(' ')}] are not HEIF`);
  const metaBox = top.find((b) => b.type === 'meta');
  if (!metaBox) throw new HeifError('no meta box');
  const meta = full(r, metaBox);
  const kids = boxes(r, meta.body, metaBox.end);
  const one = (t) => kids.find((b) => b.type === t);
  const hdlr = one('hdlr');
  const handler = hdlr ? r.tag(full(r, hdlr).body + 4) : null;
  if (handler !== 'pict') throw new HeifError(`meta handler '${handler}' is not 'pict'`);

  // pitm
  const pitmB = one('pitm');
  let primary = null;
  if (pitmB) { const f = full(r, pitmB); primary = f.version === 0 ? r.u16(f.body) : r.u32(f.body); }

  // iinf / infe
  const items = new Map();
  const iinfB = one('iinf');
  if (!iinfB) throw new HeifError('no iinf box');
  {
    const f = full(r, iinfB), cnt = f.version === 0 ? 2 : 4;
    for (const e of boxes(r, f.body + cnt, iinfB.end)) {
      if (e.type !== 'infe') continue;
      const g = full(r, e);
      if (g.version < 2) throw new HeifError(`infe version ${g.version} (items without a type)`);
      const id = g.version === 2 ? r.u16(g.body) : r.u32(g.body);
      let q = g.body + (g.version === 2 ? 2 : 4) + 2;   // item_ID, item_protection_index
      const type = r.tag(q); q += 4;
      const name = r.cstr(q, e.end);
      const it = { id, type, name: name.s, hidden: !!(g.flags & 1), props: {}, propList: [], refs: {}, refsFrom: {} };
      if (type === 'mime') { const ct = r.cstr(name.next, e.end); it.contentType = ct.s; }
      if (type === 'uri ') it.uri = r.cstr(name.next, e.end).s;
      items.set(id, it);
    }
  }

  // iloc
  const ilocB = one('iloc');
  const idatB = one('idat');
  if (ilocB) {
    const f = full(r, ilocB);
    let q = f.body;
    const offsetSize = r.u8(q) >> 4, lengthSize = r.u8(q) & 15, baseOffsetSize = r.u8(q + 1) >> 4, indexSize = f.version >= 1 ? r.u8(q + 1) & 15 : 0;
    q += 2;
    const count = f.version < 2 ? r.u16(q) : r.u32(q); q += f.version < 2 ? 2 : 4;
    for (let i = 0; i < count; i++) {
      const id = f.version < 2 ? r.u16(q) : r.u32(q); q += f.version < 2 ? 2 : 4;
      let method = 0;
      if (f.version >= 1) { method = r.u16(q) & 15; q += 2; }
      const dataRef = r.u16(q); q += 2;
      const base = r.uN(q, baseOffsetSize); q += baseOffsetSize;
      const n = r.u16(q); q += 2;
      const extents = [];
      for (let k = 0; k < n; k++) {
        if (indexSize) q += indexSize;
        const off = r.uN(q, offsetSize); q += offsetSize;
        const len = r.uN(q, lengthSize); q += lengthSize;
        extents.push({ offset: base + off, length: len });
      }
      const it = items.get(id);
      if (it) { it.construction = method; it.dataReference = dataRef; it.extents = extents; }
    }
  }
  const dataOf = (it) => {
    if (!it.extents) throw new HeifError(`item ${it.id} (${it.type}) has no location`);
    if (it.dataReference !== 0) throw new HeifError(`item ${it.id}: data in another file (data reference ${it.dataReference})`);
    let src;
    if (it.construction === 0) src = bytes;
    else if (it.construction === 1) { if (!idatB) throw new HeifError(`item ${it.id}: in idat, but there is no idat box`); src = bytes.subarray(idatB.body, idatB.end); }
    else throw new HeifError(`item ${it.id}: construction method ${it.construction} (item offsets) is not read`);
    const total = it.extents.reduce((a, e) => a + (e.length || src.length - e.offset), 0);
    if (it.extents.length === 1) { const e = it.extents[0]; const len = e.length || src.length - e.offset; if (e.offset + len > src.length) throw new HeifError(`item ${it.id}: extent runs past the file`); return src.subarray(e.offset, e.offset + len); }
    const out = new Uint8Array(total); let p = 0;
    for (const e of it.extents) { const len = e.length || src.length - e.offset; if (e.offset + len > src.length) throw new HeifError(`item ${it.id}: extent runs past the file`); out.set(src.subarray(e.offset, e.offset + len), p); p += len; }
    return out;
  };
  for (const it of items.values()) it.data = () => dataOf(it);

  // iref
  const irefB = one('iref');
  if (irefB) {
    const f = full(r, irefB), w = f.version === 0 ? 2 : 4;
    for (const b of boxes(r, f.body, irefB.end)) {
      let q = b.body;
      const from = r.uN(q, w); q += w;
      const n = r.u16(q); q += 2;
      const to = [];
      for (let k = 0; k < n; k++) { to.push(r.uN(q, w)); q += w; }
      const it = items.get(from);
      if (it) (it.refs[b.type] ??= []).push(...to);
      for (const t of to) { const target = items.get(t); if (target) (target.refsFrom[b.type] ??= []).push(from); }
    }
  }

  // iprp: ipco + ipma
  const iprpB = one('iprp');
  if (iprpB) {
    const sub = boxes(r, iprpB.body, iprpB.end);
    const ipcoB = sub.find((b) => b.type === 'ipco');
    const props = ipcoB ? boxes(r, ipcoB.body, ipcoB.end).map((b) => parseProperty(r, b)) : [];
    for (const ipmaB of sub.filter((b) => b.type === 'ipma')) {
      const f = full(r, ipmaB);
      let q = f.body;
      const n = r.u32(q); q += 4;
      for (let i = 0; i < n; i++) {
        const id = f.version < 1 ? r.u16(q) : r.u32(q); q += f.version < 1 ? 2 : 4;
        const k = r.u8(q); q += 1;
        const it = items.get(id);
        for (let j = 0; j < k; j++) {
          let v, essential;
          if (f.flags & 1) { v = r.u16(q); essential = !!(v & 0x8000); v &= 0x7fff; q += 2; } else { v = r.u8(q); essential = !!(v & 0x80); v &= 0x7f; q += 1; }
          if (!v || !it) continue;
          const p = props[v - 1];
          if (!p) throw new HeifError(`item ${id}: property index ${v} past the ${props.length} properties`);
          it.propList.push({ ...p, essential });
          if (p.type === 'colr') (it.props.colr ??= []).push(p); else it.props[p.type] = p;
        }
      }
    }
  }
  if (primary === null) throw new HeifError('no primary item (pitm)');
  if (!items.has(primary)) throw new HeifError(`primary item ${primary} is not in iinf`);
  return { bytes, brands, primary, items, handler };
}

const ALPHA_AUX = ['urn:mpeg:hevc:2015:auxid:1', 'urn:mpeg:mpegB:cicp:systems:auxiliary:alpha'];

// a coded image item (hvc1, or a grid of hvc1 tiles): its tiles and layout
function codedImage(h, it) {
  if (it.type === 'hvc1') {
    if (!it.props.hvcC) throw new HeifError(`item ${it.id} (hvc1) has no hvcC property`);
    const ispe = it.props.ispe;
    return { kind: 'hvc1', item: it, tiles: [it], grid: null, width: ispe?.width ?? null, height: ispe?.height ?? null };
  }
  if (it.type === 'grid') {
    const d = it.data(), r = new R(d);
    const version = r.u8(0), flags = r.u8(1), wide = flags & 1;
    if (version !== 0) throw new HeifError(`grid item ${it.id}: version ${version}`);
    const rows = r.u8(2) + 1, columns = r.u8(3) + 1;
    const outputWidth = wide ? r.u32(4) : r.u16(4), outputHeight = wide ? r.u32(8) : r.u16(6);
    const ids = it.refs.dimg ?? [];
    if (ids.length !== rows * columns) throw new HeifError(`grid item ${it.id}: ${ids.length} tiles for ${rows}x${columns}`);
    const tiles = ids.map((id) => { const t = h.items.get(id); if (!t) throw new HeifError(`grid item ${it.id}: tile ${id} missing`); if (t.type !== 'hvc1') throw new HeifError(`grid item ${it.id}: tile ${id} is '${t.type}', not hvc1`); if (!t.props.hvcC) throw new HeifError(`tile ${id} has no hvcC`); return t; });
    const tw = tiles[0].props.ispe?.width, th = tiles[0].props.ispe?.height;
    if (!tw || !th) throw new HeifError(`grid item ${it.id}: tiles have no ispe`);
    for (const t of tiles) if (t.props.ispe?.width !== tw || t.props.ispe?.height !== th) throw new HeifError(`grid item ${it.id}: tiles of different sizes`);
    if (tw * columns < outputWidth || th * rows < outputHeight) throw new HeifError(`grid item ${it.id}: ${columns}x${rows} tiles of ${tw}x${th} do not cover ${outputWidth}x${outputHeight}`);
    return { kind: 'grid', item: it, tiles, grid: { rows, columns, tileWidth: tw, tileHeight: th, outputWidth, outputHeight }, width: outputWidth, height: outputHeight };
  }
  throw new HeifError(`item ${it.id} is of type '${it.type}' (only hvc1 and grid images are read)`);
}

/** what a decoder needs to rebuild the primary image */
export function describeHeif(h) {
  const it = h.items.get(h.primary);
  const img = codedImage(h, it);
  const essentials = it.propList.filter((p) => p.essential && !['hvcC', 'ispe', 'irot', 'imir', 'clap', 'colr', 'pixi', 'auxC'].includes(p.type));
  if (essentials.length) throw new HeifError(`primary item ${it.id}: essential property ${essentials.map((p) => `'${p.type}'`).join(', ')} is not applied by this reader`);
  // the alpha plane: an auxiliary image (auxl reference to the primary) whose auxC names alpha
  let alpha = null;
  for (const a of h.items.values()) {
    if (!(a.refs.auxl ?? []).includes(it.id)) continue;
    const aux = a.props.auxC?.auxType;
    if (!ALPHA_AUX.includes(aux)) continue;
    alpha = { ...codedImage(h, a), auxType: aux, premultiplied: (it.refs.prem ?? []).includes(a.id) || (a.refsFrom.prem ?? []).includes(it.id) };
    break;
  }
  const colr = it.props.colr ?? [];
  const nclx = colr.find((c) => c.colourType === 'nclx') ?? null;
  const icc = colr.find((c) => c.colourType === 'prof' || c.colourType === 'rICC') ?? null;
  const hvcC = img.tiles[0].props.hvcC.hvcC;
  // transformations apply in the order the properties are listed: clean aperture, then rotation, then mirror (HEIF 6.5.x);
  // the order this reader applies is clap -> irot -> imir, and any other order is refused by name
  const transforms = it.propList.filter((p) => ['clap', 'irot', 'imir'].includes(p.type)).map((p) => p.type);
  const order = ['clap', 'irot', 'imir'];
  if (transforms.some((t, i) => i > 0 && order.indexOf(t) < order.indexOf(transforms[i - 1]))) throw new HeifError(`primary item ${it.id}: transformations in the order ${transforms.join(', ')} (this reader applies clap, irot, imir)`);
  let clap = null;
  if (it.props.clap) {
    const c = it.props.clap, W = img.width, H = img.height;
    const cw = c.widthN / c.widthD, ch = c.heightN / c.heightD;
    const left = (c.hOffN / c.hOffD) + (W - 1) / 2 - (cw - 1) / 2, top = (c.vOffN / c.vOffD) + (H - 1) / 2 - (ch - 1) / 2;
    if (![cw, ch, left, top].every(Number.isInteger) || left < 0 || top < 0 || left + cw > W || top + ch > H) throw new HeifError(`primary item ${it.id}: clean aperture ${cw}x${ch} at ${left},${top} is not a whole-pixel rectangle inside ${W}x${H}`);
    clap = { x: left, y: top, width: cw, height: ch };
  }
  const angle = it.props.irot?.angle ?? 0, mirrorAxis = it.props.imir ? it.props.imir.axis : null;
  const cw = clap ? clap.width : img.width, ch = clap ? clap.height : img.height;
  const [width, height] = angle % 180 ? [ch, cw] : [cw, ch];
  return {
    primary: it.id, kind: img.kind, codedWidth: img.width, codedHeight: img.height, width, height,
    grid: img.grid, tiles: img.tiles.map((t) => ({ id: t.id, width: t.props.ispe?.width, height: t.props.ispe?.height, hvcC: t.props.hvcC.hvcC })),
    hvcC, codec: hvcCodecString(hvcC), bitDepth: hvcC.bitDepthLuma, chromaFormat: ['4:0:0', '4:2:0', '4:2:2', '4:4:4'][hvcC.chromaFormat],
    alpha: alpha && { id: alpha.item.id, kind: alpha.kind, codedWidth: alpha.width, codedHeight: alpha.height, grid: alpha.grid, auxType: alpha.auxType, premultiplied: alpha.premultiplied,
      tiles: alpha.tiles.map((t) => ({ id: t.id, width: t.props.ispe?.width, height: t.props.ispe?.height, hvcC: t.props.hvcC.hvcC })), codec: hvcCodecString(alpha.tiles[0].props.hvcC.hvcC) },
    nclx, icc: icc && { description: icc.iccDescription, bytes: icc.icc }, clap, rotation: angle, mirrorAxis,
    pixi: it.props.pixi?.bitsPerChannel ?? null,
    data: (id) => h.items.get(id).data(),
  };
}
