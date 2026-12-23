// Assets.car (compiled asset catalog) reader. Independent implementation; the format
// was established from catalogs generated with actool here (FORMAT.md). No dependencies:
// runs in Node and in browser Workers. Does not call any Apple code.
//
//   const car = openCar(bytes);
//   car.colors()                 -> [{name, appearance, idiom, colorSpace, components, ...}]
//   car.images()                 -> [{name, scale, idiom, appearance, width, height, ...}]
//   car.decodeImage(rendition)   -> {width, height, rgba (premultiplied RGBA8), straightRGBA()}
//   car.select(name, traits)     -> the rendition iOS would pick (see select.mjs)
//   car.appIcon(name, traits)    -> { rendition, why }: the app icon's bitmap for the home screen (select.mjs)
//   car.undecodable()            -> what cannot be decoded, by name
//   car.heifFile(rendition)      -> the HEIF file of a HEVC-coded rendition (heif.mjs reads it, heif-decode.mjs decodes it
//                                   asynchronously with the browser's HEVC decoder; decodeImage refuses it by name)
import { BomStore } from './bom.mjs';
import { lzfseDecode, lzvnDecode } from './lzfse.mjs';
import { decodeDmp2 } from './deepmap.mjs';
import { selectRendition, selectAppIcon } from './select.mjs';

export class CarError extends Error {}
/** thrown for a rendition whose payload kind the reader does not decode; .kind names it */
export class Undecodable extends CarError { constructor(kind, detail) { super(`undecodable: ${kind}${detail ? ' (' + detail + ')' : ''}`); this.kind = kind; } }

const latin1 = new TextDecoder('latin1');
const utf8 = new TextDecoder('utf-8');
const cstr = (b) => { const z = b.indexOf(0); return utf8.decode(z >= 0 ? b.subarray(0, z) : b); };
const fourcc = (v) => String.fromCharCode(v >>> 24 & 255, v >>> 16 & 255, v >>> 8 & 255, v & 255);

// Rendition key attribute identifiers (as listed by `assetutil --info` "Key Format").
export const ATTRIBUTES = {
  1: 'element', 2: 'part', 3: 'size', 4: 'direction', 5: 'placeholder', 6: 'value', 7: 'appearance',
  8: 'dimension1', 9: 'dimension2', 10: 'state', 11: 'layer', 12: 'scale', 13: 'localization',
  14: 'presentationState', 15: 'idiom', 16: 'subtype', 17: 'identifier', 18: 'previousValue',
  19: 'previousState', 20: 'sizeClassHorizontal', 21: 'sizeClassVertical', 22: 'memoryClass',
  23: 'graphicsClass', 24: 'displayGamut', 25: 'deploymentTarget', 26: 'glyphWeight', 27: 'glyphSize',
};
export const IDIOMS = { 0: 'universal', 1: 'phone', 2: 'pad', 3: 'tv', 4: 'car', 5: 'watch', 6: 'marketing', 7: 'mac', 8: 'vision' };
export const COMPRESSION = { 0: 'uncompressed', 1: 'rle', 2: 'zip', 3: 'lzvn', 4: 'lzfse', 5: 'jpeg-lzfse', 6: 'blurred', 7: 'astc', 8: 'palette-img', 9: 'hevc', 10: 'deepmap-lzfse', 11: 'deepmap2' };
// names `assetutil --info` prints for key values (observed; values not seen are reported raw)
export const DEPLOYMENT_TARGETS = { 1: '2016', 3: '2018', 5: '2019' };
export const DISPLAY_GAMUTS = { 0: 'sRGB', 1: 'P3' };
export const SIZE_CLASSES = { 0: 'any', 1: 'compact', 2: 'regular' };
export const GLYPH_SIZES = { 1: 'Small', 2: 'Medium', 3: 'Large' };
export const GLYPH_WEIGHTS = { 1: 'Ultralight', 2: 'Thin', 3: 'Light', 4: 'Regular', 5: 'Medium', 6: 'Semibold', 7: 'Bold', 8: 'Heavy', 9: 'Black' };
// CSI layout values (names after the public descriptions of the format)
export const LAYOUTS = {
  6: 'gradient', 7: 'effect', 9: 'vector', 10: 'one-part-fixed', 11: 'one-part-tile', 12: 'one-part-scale',
  20: 'three-part-horizontal-tile', 21: 'three-part-horizontal-scale', 22: 'three-part-horizontal-uniform',
  23: 'three-part-vertical-tile', 24: 'three-part-vertical-scale', 25: 'three-part-vertical-uniform',
  30: 'nine-part-tile', 31: 'nine-part-scale', 32: 'nine-part-horizontal-uniform', 33: 'nine-part-vertical-uniform',
  34: 'nine-part-edges-only', 40: 'six-part', 50: 'animation-filmstrip',
  1000: 'data', 1001: 'external-link', 1002: 'layer-stack', 1003: 'internal-link', 1004: 'packed-image',
  1005: 'name-list', 1007: 'texture', 1008: 'texture-image', 1009: 'color', 1010: 'multisize-image',
  1011: 'layer-reference', 1012: 'content-rendition', 1013: 'recognition-object', 1017: 'vector-glyph',
  // an Icon Composer icon (Xcode 27.2): named after assetutil's AssetType of the same renditions; their contents are not read
  1019: 'icon-image-stack', 1020: 'icon-group', 1021: 'named-gradient',
};
// colour space ids used by colour renditions (RLOC) and by bitmap renditions (low nibble)
export const COLOR_SPACES = { 0: 'generic', 1: 'srgb', 2: 'gray gamma 22', 3: 'p3', 4: 'extended srgb', 5: 'extended linear srgb', 6: 'extended gray' };

class Reader {
  constructor(b) { this.b = b; this.dv = new DataView(b.buffer, b.byteOffset, b.byteLength); }
  u8(p) { return this.b[p]; }
  u16(p) { return this.dv.getUint16(p, true); }
  u32(p) { return this.dv.getUint32(p, true); }
  i32(p) { return this.dv.getInt32(p, true); }
  f32(p) { return this.dv.getFloat32(p, true); }
  f64(p) { return this.dv.getFloat64(p, true); }
  tag(p) { return latin1.decode(this.b.subarray(p, p + 4)); }
}

function parseCarHeader(b) {
  const r = new Reader(b);
  if (r.tag(0) !== 'RATC') throw new CarError('CARHEADER: missing "RATC" tag');
  return {
    coreUIVersion: r.u32(4), storageVersion: r.u32(8), storageTimestamp: r.u32(12), renditionCount: r.u32(16),
    mainVersion: cstr(b.subarray(20, 148)), versionString: cstr(b.subarray(148, 404)),
    uuid: [...b.subarray(404, 420)].map((x) => x.toString(16).padStart(2, '0')).join(''),
    associatedChecksum: r.u32(420), schemaVersion: r.u32(424), colorSpaceID: r.u32(428), keySemantics: r.u32(432),
  };
}

function parseExtendedMetadata(b) {
  if (!b || latin1.decode(b.subarray(0, 4)) !== 'META') return null;
  return { thinningArguments: cstr(b.subarray(4, 260)), deploymentPlatformVersion: cstr(b.subarray(260, 516)), deploymentPlatform: cstr(b.subarray(516, 772)), authoringTool: cstr(b.subarray(772, 1028)) };
}

function parseKeyFormat(b) {
  const r = new Reader(b);
  if (r.tag(0) !== 'tmfk') throw new CarError('KEYFORMAT: missing "kfmt" tag');
  const n = r.u32(8), out = [];
  for (let i = 0; i < n; i++) out.push(r.u32(12 + 4 * i));
  return out;
}

// ---------- CSI rendition header ('CTSI' stored as "ISTC")
function parseCSI(b) {
  const r = new Reader(b);
  if (r.tag(0) !== 'ISTC') throw new CarError('rendition: missing "CTSI" header');
  const flags = r.u32(8);
  const h = {
    version: r.u32(4), flags,
    width: r.u32(12), height: r.u32(16), scale: r.u32(20) / 100,
    pixelFormat: fourcc(r.u32(24)).replace(/ +$/, ''), colorSpaceID: r.u32(28) & 0xf, colorSpaceRaw: r.u32(28),
    modTime: r.u32(32), layout: r.u16(36), name: cstr(b.subarray(40, 168)),
    tlvLength: r.u32(168), bitmapCount: r.u32(172), payloadSize: r.u32(180),
  };
  h.layoutName = LAYOUTS[h.layout] || `layout-${h.layout}`;
  // rendition flags as observed against assetutil (FORMAT.md): bit 2 vector-based,
  // bit 3 template, bit 4 automatic rendering (neither: original), bit 8 preserved vector
  h.isVector = !!(flags & 4);
  h.templateRenderingIntent = flags & 8 ? 'template' : flags & 0x10 ? 'automatic' : 'original';
  h.preservesVector = !!(flags & 0x100);
  const tlv = [];
  let p = 184;
  const end = 184 + h.tlvLength;
  while (p + 8 <= end) {
    const t = r.u32(p), l = r.u32(p + 4);
    tlv.push({ type: t, data: b.subarray(p + 8, p + 8 + l) });
    p += 8 + l;
  }
  h.tlv = tlv;
  h.payload = b.subarray(end);
  for (const t of tlv) {
    const tr = new Reader(t.data);
    if (t.type === 0x3e9) { // slices: count, then {x, y, w, h}
      const n = tr.u32(0); h.slices = [];
      for (let i = 0; i < n; i++) h.slices.push({ x: tr.u32(4 + 16 * i), y: tr.u32(8 + 16 * i), width: tr.u32(12 + 16 * i), height: tr.u32(16 + 16 * i) });
    } else if (t.type === 0x3eb) { // metrics: count, then {edgeTopLeft w,h, edgeBottomRight w,h, size w,h}
      const n = tr.u32(0); h.metrics = [];
      for (let i = 0; i < n; i++) { const q = 4 + 24 * i; h.metrics.push({ edgeTopLeft: [tr.u32(q), tr.u32(q + 4)], edgeBottomRight: [tr.u32(q + 8), tr.u32(q + 12)], size: [tr.u32(q + 16), tr.u32(q + 20)] }); }
    } else if (t.type === 0x3ec) { h.blendMode = tr.u32(0); h.opacity = tr.f32(4); }
    else if (t.type === 0x3ed) { const n = tr.u32(0); h.uti = cstr(t.data.subarray(8, 8 + n)); }
    else if (t.type === 0x3ee) { h.exifOrientation = tr.u32(0); }
    else if (t.type === 0x3ef) { h.bytesPerRow = tr.u32(0); }
    else if (t.type === 0x3f2) { h.link = parseInternalLink(t.data); }
  }
  return h;
}

// internal link ('INLK' stored as "KLNI"): rect in the referenced (packed) rendition, the
// layout the linked image has (its slicing mode) and the referenced rendition's key
function parseInternalLink(d) {
  const r = new Reader(d);
  if (r.tag(0) !== 'KLNI') throw new CarError('internal link: missing "INLK" tag');
  const link = { rect: { x: r.u32(8), y: r.u32(12), width: r.u32(16), height: r.u32(20) }, layout: r.u16(24), key: {} };
  link.layoutName = LAYOUTS[link.layout] || `layout-${link.layout}`;
  const n = r.u16(26);
  // key bytes: u16 (0), then (attribute u16, value u16) pairs, ended by attribute 0
  for (let q = 30; q + 4 <= 28 + n; q += 4) {
    const a = r.u16(q), v = r.u16(q + 2);
    if (!a) break;
    link.key[ATTRIBUTES[a] || `attr${a}`] = v;
  }
  return link;
}

// ---------- bitmap payloads ('CELM' stored as "MLEC")
const BPP = { ARGB: 4, BGRA: 4, 'GA8': 2, RGB5: 2, GA16: 4, 'RGBW': 8, A8: 1 };

/** split a CELM payload into chunks of rows: [{rows, data}] */
function celmChunks(p, height) {
  const r = new Reader(p);
  if (r.tag(0) !== 'MLEC') throw new CarError('bitmap: missing "CELM" header');
  const compression = r.u32(8);
  const chunks = [];
  if (p.length >= 20 && r.tag(16) === 'KCBC') {
    const n = r.u32(12);
    let q = 16;
    for (let i = 0; i < n; i++) {
      if (r.tag(q) !== 'KCBC') throw new CarError(`bitmap: chunk ${i} missing "BCBK" tag`);
      const rows = r.u32(q + 12), len = r.u32(q + 16);
      chunks.push({ rows, data: p.subarray(q + 20, q + 20 + len) });
      q += 20 + len;
    }
  } else {
    const len = r.u32(12);
    chunks.push({ rows: height, data: p.subarray(16, 16 + len) });
  }
  return { compression, celmFlags: r.u32(4), chunks };
}

function inflateGeneric(stream, hint) {
  if (stream[0] === 0x62 && stream[1] === 0x76 && stream[2] === 0x78) return lzfseDecode(stream, hint);
  return lzvnDecode(stream, hint);
}

// RLE: u32 format, u32 width, u32 height, height u32 row offsets (from the RLE start);
// each row: runs of u32 header (bit 31 = repeat one pixel, low bits = count) + pixel(s)
function decodeRLE(d, W, rows, bpp) {
  const r = new Reader(d);
  const w = r.u32(4), h = r.u32(8);
  if (w !== W || h !== rows) throw new CarError(`rle: header ${w}x${h} for ${W}x${rows}`);
  const out = new Uint8Array(W * rows * bpp);
  for (let y = 0; y < rows; y++) {
    let q = r.u32(12 + 4 * y), x = 0;
    while (x < W) {
      const hd = r.u32(q); q += 4;
      const n = hd & 0x7fffffff;
      if (x + n > W) throw new CarError(`rle: run overflows row ${y}`);
      if (hd & 0x80000000) { for (let i = 0; i < n; i++) out.set(d.subarray(q, q + bpp), (y * W + x + i) * bpp); q += bpp; }
      else { out.set(d.subarray(q, q + n * bpp), (y * W + x) * bpp); q += n * bpp; }
      x += n;
    }
  }
  return out;
}

// palette-img: u32 0xCAFEF00D, u32 version 1, u16 count, count x [A,R,G,B], then indices
function decodePaletteImg(raw, W, rows) {
  const r = new Reader(raw);
  if (r.u32(0) !== 0xcafef00d) throw new CarError('palette-img: missing 0xCAFEF00D magic');
  const count = r.u16(8);
  const pal = raw.subarray(10, 10 + count * 4);
  const idx = raw.subarray(10 + count * 4);
  const n = W * rows;
  // index width from the palette size; indices narrower than 16 bits are packed MSB first into 16-bit
  // little-endian words, each row padded to a whole word (FORMAT.md, palette-img)
  const bits = count <= 2 ? 1 : count <= 4 ? 2 : count <= 16 ? 4 : count <= 256 ? 8 : 16;
  const stride = Math.ceil((W * bits) / 16) * 2;
  if (idx.length < stride * rows) throw new CarError(`palette-img: ${idx.length} index bytes for ${W}x${rows} at ${bits} bits`);
  const out = new Uint8Array(n * 4);
  for (let i = 0; i < n; i++) {
    const x = i % W, y = (i / W) | 0, row = y * stride;
    let k;
    if (bits === 16) k = idx[row + 2 * x] | (idx[row + 2 * x + 1] << 8);

    else { const bp = x * bits, q = row + 2 * (bp >> 4), word = idx[q] | (idx[q + 1] << 8); k = (word >> (16 - bits - (bp & 15))) & ((1 << bits) - 1); }
    if (k >= count) throw new CarError(`palette-img: index ${k} >= ${count}`);
    out[i * 4] = pal[k * 4 + 3]; out[i * 4 + 1] = pal[k * 4 + 2]; out[i * 4 + 2] = pal[k * 4 + 1]; out[i * 4 + 3] = pal[k * 4];
  }
  return out; // B,G,R,A like the other ARGB payloads
}

function decodeChunk(compression, data, W, rows, fmt, info = {}, bytesPerRow = 0) {
  const bpp = BPP[fmt];
  if (!bpp) throw new Undecodable(`pixel-format/${fmt}`);
  const need = W * rows * bpp;
  // plain bitmaps are stored with the row stride of TLV 1007 (bytes per row) when it is larger
  const take = (raw, what) => {
    const tight = W * bpp;
    if (bytesPerRow > tight && raw.length >= bytesPerRow * (rows - 1) + tight) {
      const o = new Uint8Array(need);
      for (let y = 0; y < rows; y++) o.set(raw.subarray(y * bytesPerRow, y * bytesPerRow + tight), y * tight);
      return o;
    }
    if (raw.length < need) throw new CarError(`${what}: ${raw.length} bytes for ${need}`);
    return raw.length === need ? raw : raw.subarray(0, need);
  };
  switch (compression) {
    case 0: return take(data, 'uncompressed');
    case 1: return decodeRLE(data, W, rows, bpp);
    case 3: return take(lzvnDecode(data, need), 'lzvn');
    case 4: return take(inflateGeneric(data, need), 'lzfse');
    case 8: if (bpp !== 4) throw new Undecodable(`palette-img/${fmt}`); return decodePaletteImg(inflateGeneric(data, need), W, rows);
    case 10: case 11: {
      // 16-bit extended-range renditions ('RGBW', "ARGB-16" in assetutil) use a deepmap
      // variant whose sample scale is not established (FORMAT.md): refused by name
      if (fmt !== 'ARGB' && fmt !== 'GA8') throw new Undecodable(`${COMPRESSION[compression]}/${fmt}`);
      // u32 (1 for dmp2, 5 for dmap), u32 bytes per pixel, u32 length, u32 0, then the container
      const r = new Reader(data);
      const inner = data.subarray(16, 16 + r.u32(8));
      const kind = inner[4];
      info.containers = info.containers || new Set();
      info.containers.add(`${latin1.decode(inner.subarray(0, 4))}/${['', 'raw', 'predicted', 'plain', 'palette'][kind] || 'kind' + kind}`);
      if (kind === 2) info.lossy = true; // the predicted (YCbCr) kind quantises colour, see FORMAT.md
      const px = decodeDmp2(inner, rows, W);
      if (px.length !== need) throw new CarError(`${COMPRESSION[compression]}: ${px.length} bytes for ${need}`);
      return px;
    }
    default: throw new Undecodable(COMPRESSION[compression] || `compression-${compression}`);
  }
}

/** convert stored pixels (format fmt) to premultiplied RGBA8 */
function toRGBA(px, n, fmt) {
  const out = new Uint8Array(n * 4);
  if (fmt === 'ARGB' || fmt === 'BGRA') for (let i = 0; i < n; i++) { out[i * 4] = px[i * 4 + 2]; out[i * 4 + 1] = px[i * 4 + 1]; out[i * 4 + 2] = px[i * 4]; out[i * 4 + 3] = px[i * 4 + 3]; }
  else if (fmt === 'GA8') for (let i = 0; i < n; i++) { out[i * 4] = out[i * 4 + 1] = out[i * 4 + 2] = px[i * 2]; out[i * 4 + 3] = px[i * 2 + 1]; }
  else if (fmt === 'A8') for (let i = 0; i < n; i++) out[i * 4 + 3] = px[i];
  else if (fmt === 'RGB5') for (let i = 0; i < n; i++) {
    // 16-bit little-endian x1r5g5b5 (see FORMAT.md); 5-bit -> 8-bit by bit replication
    const v = px[i * 2] | (px[i * 2 + 1] << 8);
    const e = (c) => (c << 3) | (c >> 2);
    out[i * 4] = e((v >> 10) & 31); out[i * 4 + 1] = e((v >> 5) & 31); out[i * 4 + 2] = e(v & 31); out[i * 4 + 3] = 255;
  } else throw new Undecodable(`pixel-format/${fmt}`);
  return out;
}

export function unpremultiply(rgba) {
  const o = new Uint8Array(rgba.length);
  for (let i = 0; i < rgba.length; i += 4) {
    const a = rgba[i + 3];
    o[i + 3] = a;
    if (a === 0) continue;
    for (let k = 0; k < 3; k++) o[i + k] = Math.min(255, Math.round((rgba[i + k] * 255) / a));
  }
  return o;
}

// ---------- the catalog
export class CarFile {
  constructor(bytes) {
    if (!(bytes instanceof Uint8Array)) bytes = new Uint8Array(bytes);
    this.bom = new BomStore(bytes);
    const hb = this.bom.varBlock('CARHEADER');
    if (!hb) throw new CarError('not an asset catalog: no CARHEADER');
    this.header = parseCarHeader(hb);
    this.extended = parseExtendedMetadata(this.bom.varBlock('EXTENDED_METADATA'));
    this.keyFormat = parseKeyFormat(this.bom.varBlock('KEYFORMAT'));
    this.keyFormatNames = this.keyFormat.map((a) => ATTRIBUTES[a] || `attr${a}`);
    this.appearances = new Map(); // id -> name
    for (const e of this.bom.tree('APPEARANCEKEYS')) this.appearances.set(new Reader(e.value).u16(0), latin1.decode(e.key));
    this.localizations = new Map();
    for (const e of this.bom.tree('LOCALIZATIONKEYS')) this.localizations.set(new Reader(e.value).u16(0), latin1.decode(e.key));
    this.facets = new Map(); // name -> {hotspot, attributes}
    for (const e of this.bom.tree('FACETKEYS')) {
      const v = new Reader(e.value), n = v.u16(4), attrs = {};
      for (let i = 0; i < n; i++) attrs[ATTRIBUTES[v.u16(6 + 4 * i)] || `attr${v.u16(6 + 4 * i)}`] = v.u16(8 + 4 * i);
      this.facets.set(utf8.decode(e.key), { hotspot: [v.u16(0), v.u16(2)], attributes: attrs });
    }
    this.identifierNames = new Map();
    for (const [name, f] of this.facets) if (f.attributes.identifier !== undefined) this.identifierNames.set(f.attributes.identifier, name);
    this.renditions = [];
    this._packed = [];
    this._packedByDim = new Map();
    const keyNames = this.keyFormatNames;
    for (const e of this.bom.tree('RENDITIONS')) {
      const kr = new Reader(e.key), key = {};
      for (let i = 0; i < keyNames.length; i++) key[keyNames[i]] = kr.u16(2 * i);
      const csi = parseCSI(e.value);
      const r = this._describe(key, csi, e.value.length);
      this.renditions.push(r);
      if (r.type === 'packed') {
        this._packed.push(r);
        const dim = r.key.dimension1 ?? 0;
        let bucket = this._packedByDim.get(dim);
        if (!bucket) { bucket = []; this._packedByDim.set(dim, bucket); }
        bucket.push(r);
      }
    }
    this._cache = new Map();
    this._cacheBytes = 0;
    this._cacheMaxBytes = 16 * 1048576;
    const car = this;
    for (const r of this.renditions) if (r.type === 'image' || r.type === 'packed') {
      Object.defineProperty(r, 'opaque', {
        enumerable: true, configurable: true,
        get() { const v = car.isOpaque(this); Object.defineProperty(this, 'opaque', { value: v, writable: true, enumerable: true, configurable: true }); return v; },
      });
    }
  }

  _describe(key, csi, size) {
    const r = { key, csi, sizeOnDisk: size };
    r.facet = this.identifierNames.get(key.identifier) ?? null;
    r.name = r.facet ?? csi.name;
    r.renditionName = csi.name;
    r.scale = key.scale ?? 1;
    r.idiom = IDIOMS[key.idiom ?? 0] ?? `idiom-${key.idiom}`;
    r.appearance = this.appearances.get(key.appearance ?? 0) ?? (key.appearance ? `appearance-${key.appearance}` : 'UIAppearanceAny');
    r.layout = csi.layoutName;
    const nm = (tab, v) => (v ? tab[v] ?? `value-${v}` : undefined);
    r.traits = {
      deploymentTarget: nm(DEPLOYMENT_TARGETS, key.deploymentTarget), displayGamut: key.displayGamut ? DISPLAY_GAMUTS[key.displayGamut] ?? `value-${key.displayGamut}` : undefined,
      sizeClassHorizontal: nm(SIZE_CLASSES, key.sizeClassHorizontal), sizeClassVertical: nm(SIZE_CLASSES, key.sizeClassVertical),
      graphicsClass: key.graphicsClass ? `APPLE${key.graphicsClass}` : undefined, memoryClass: key.memoryClass || undefined,
      glyphSize: nm(GLYPH_SIZES, key.glyphSize), glyphWeight: nm(GLYPH_WEIGHTS, key.glyphWeight),
    };
    const p = csi.payload;
    const t = p.length >= 4 ? latin1.decode(p.subarray(0, 4)) : '';
    if (csi.layout === 1009 || t === 'RLOC') { r.type = 'color'; r.color = parseColor(p); }
    else if (csi.layout === 1003 && csi.link) { r.type = 'image'; r.link = csi.link; r.slicing = slicing(csi.link.layout, csi); }
    else if (csi.layout === 1004) { r.type = 'packed'; r.compression = t === 'MLEC' ? COMPRESSION[new Reader(p).u32(8)] : null; }
    else if (csi.layout === 1000) { r.type = 'data'; r.uti = csi.uti; }
    else if (csi.layout === 1010) { r.type = 'multisize'; r.sizes = parseMultisize(p); }
    else if (csi.layout === 1017) { r.type = 'vector-glyph'; r.vectorFormat = csi.pixelFormat; }
    // an Icon Composer icon's layer stack per appearance, its groups and its gradients: the parts the system composites; the
    // flattened icon images actool writes next to them are what the lab reads (select.mjs selectAppIcon)
    else if (csi.layout === 1019 || csi.layout === 1020 || csi.layout === 1021) { r.type = LAYOUTS[csi.layout]; }
    // layout 9 holds the vector source (a PDF or SVG file in 'RAWD'). The flag "vector-based" (bit 2) is also set on the
    // bitmaps actool rasterises from a vector source when they are stored on their own (layout 12, not packed into an
    // atlas: large images, appearance or idiom variants): those are images (assetutil: AssetType Image, Encoding ARGB,
    // "Preserved Vector Representation"), told apart by their 'MLEC' payload.
    else if (csi.layout === 9 || (csi.isVector && t !== 'MLEC')) { r.type = 'vector'; r.vectorFormat = csi.pixelFormat; }
    else if (t === 'MLEC') { r.type = 'image'; r.compression = COMPRESSION[new Reader(p).u32(8)] ?? `compression-${new Reader(p).u32(8)}`; r.slicing = slicing(csi.layout, csi); }
    else if (t === 'DWAR') { r.type = csi.pixelFormat === 'JPEG' || csi.pixelFormat === 'HEIF' ? 'image' : 'data'; r.compression = csi.pixelFormat === 'JPEG' ? 'jpeg' : csi.pixelFormat === 'HEIF' ? 'heif' : null; r.slicing = slicing(csi.layout, csi); }
    else r.type = `layout-${csi.layout}`;
    if (r.type === 'image') {
      r.width = csi.width; r.height = csi.height;
      // encoded images (JPEG) carry 0x0 in the header; the size is in the metrics TLV
      if (!r.width && csi.metrics && csi.metrics[0]) [r.width, r.height] = csi.metrics[0].size;
      r.pixelFormat = csi.pixelFormat; r.colorSpace = COLOR_SPACES[csi.colorSpaceID] ?? `colorspace-${csi.colorSpaceID}`;
      r.templateRenderingIntent = csi.templateRenderingIntent;
      r.preservesVector = csi.preservesVector;
      r.vectorBased = csi.isVector;
    }
    if (r.type === 'packed') { r.width = csi.width; r.height = csi.height; r.pixelFormat = csi.pixelFormat; }
    return r;
  }

  /** CELM flags bit 1 marks an opaque bitmap; a linked image takes it from its atlas */
  isOpaque(r) {
    const src = r.link ? this.linkTarget(r.link, r) : r;
    if (!src) return null;
    const p = src.csi.payload;
    if (p.length < 16 || latin1.decode(p.subarray(0, 4)) !== 'MLEC') return null;
    return !!(new Reader(p).u32(4) & 2);
  }

  colors() { return this.renditions.filter((r) => r.type === 'color').map((r) => ({ name: r.name, appearance: r.appearance, idiom: r.idiom, key: r.key, ...r.color })); }
  images() { return this.renditions.filter((r) => r.type === 'image'); }
  dataSets() { return this.renditions.filter((r) => r.type === 'data'); }

  /** find the rendition an internal link points to */
  // The link names some attributes (element, part, scale, dimension1...); the others are
  // those of the linking rendition when such an atlas exists (an image thinned for a
  // deployment target links to the atlas of the same target), else 0.
  linkTarget(link, from) {
    const pool = link.key.dimension1 !== undefined ? (this._packedByDim?.get(link.key.dimension1) ?? []) : (this._packed ?? this.renditions);
    const linkEntries = Object.entries(link.key);
    const fits = [];
    for (let i = 0; i < pool.length; i++) {
      const c = pool[i];
      if (c.type !== 'packed') continue;
      let ok = true;
      for (let j = 0; j < linkEntries.length; j++) { const [k, v] = linkEntries[j]; if ((c.key[k] ?? 0) !== v) { ok = false; break; } }
      if (ok) fits.push(c);
    }
    if (fits.length <= 1 || !from) return fits[0] ?? null;
    const agree = (c) => this.keyFormatNames.filter((k) => !(k in link.key) && k !== 'identifier' && (c.key[k] ?? 0) === (from.key[k] ?? 0)).length;
    return fits.reduce((a, c) => (agree(c) > agree(a) ? c : a));
  }

  _cacheGet(r) {
    const v = this._cache.get(r);
    if (v !== undefined) { this._cache.delete(r); this._cache.set(r, v); }
    return v;
  }
  _cacheSet(r, res) {
    const prev = this._cache.get(r);
    if (prev) { this._cacheBytes -= prev.rgba?.byteLength ?? 0; this._cache.delete(r); }
    const sz = res.rgba?.byteLength ?? 0;
    this._cache.set(r, res);
    this._cacheBytes += sz;
    while (this._cacheBytes > this._cacheMaxBytes && this._cache.size > 1) {
      const [oldKey, oldVal] = this._cache.entries().next().value;
      if (oldKey === r) break;
      this._cache.delete(oldKey);
      this._cacheBytes -= oldVal.rgba?.byteLength ?? 0;
    }
  }
  clearCache() { this._cache.clear(); this._cacheBytes = 0; }

  /** decode the bitmap of a rendition ('image' or 'packed') -> {width, height, rgba (premultiplied), format} */
  decodeImage(r) {
    const cached = this._cacheGet(r);
    if (cached) return cached;
    let res;
    if (r.type === 'image' && r.link) {
      const atlas = this.linkTarget(r.link, r);
      if (!atlas) throw new CarError(`internal link of "${r.name}" points to a missing rendition ${JSON.stringify(r.link.key)}`);
      const a = this.decodeImage(atlas);
      const { x, y, width, height } = r.link.rect;
      // the link rect's y is measured from the bottom of the atlas (FORMAT.md)
      const top = a.height - y - height;
      if (x + width > a.width || top < 0) throw new CarError(`internal link rect outside atlas for "${r.name}"`);
      const rgba = new Uint8Array(width * height * 4);
      for (let row = 0; row < height; row++) rgba.set(a.rgba.subarray(((top + row) * a.width + x) * 4, ((top + row) * a.width + x + width) * 4), row * width * 4);
      res = { width, height, rgba, source: 'packed', atlas: atlas.csi.name, compression: a.compression, containers: a.containers, lossy: a.lossy };
    } else if (r.type === 'image' || r.type === 'packed') {
      const p = r.csi.payload;
      if (r.compression === 'jpeg') throw new Undecodable(r.compression, 'encoded image data, see rawData()');
      if (r.compression === 'heif' || r.compression === 'hevc') throw new Undecodable(r.compression, 'HEVC-coded HEIF image: decoded asynchronously by a browser HEVC decoder (heifFile(), heif-decode.mjs), not by decodeImage()');
      const W = r.csi.width, H = r.csi.height, fmt = r.csi.pixelFormat;
      const { compression, chunks } = celmChunks(p, H);
      const px = new Uint8Array(W * H * (BPP[fmt] || 4));
      let y = 0;
      const info = {};
      for (const c of chunks) {
        const d = decodeChunk(compression, c.data, W, c.rows, fmt, info, r.csi.bytesPerRow || 0);
        px.set(d, y * W * BPP[fmt]); y += c.rows;
      }
      if (y !== H) throw new CarError(`bitmap chunks cover ${y} of ${H} rows`);
      res = { width: W, height: H, rgba: toRGBA(px, W * H, fmt), stored: fmt, compression: COMPRESSION[compression], chunks: chunks.length, containers: info.containers ? [...info.containers] : [], lossy: !!info.lossy };
    } else throw new CarError(`rendition "${r.name}" (${r.type}) is not a bitmap`);
    res.straightRGBA = () => unpremultiply(res.rgba);
    this._cacheSet(r, res);
    return res;
  }

  /** raw bytes of a data/vector/JPEG rendition ('RAWD'), decompressed when flagged */
  rawData(r) {
    const p = r.csi.payload, rd = new Reader(p);
    if (rd.tag(0) !== 'DWAR') throw new CarError(`rendition "${r.name}" has no raw data`);
    const flags = rd.u32(4), len = rd.u32(8), d = p.subarray(12, 12 + len);
    return flags & 1 ? inflateGeneric(d, len * 4) : d;
  }

  /** true for a rendition whose pixels are a HEVC-coded HEIF image ('RAWD' pixel format 'HEIF', or 'CELM' compression 9) */
  isHeif(r) { return !r.link && (r.compression === 'heif' || r.compression === 'hevc'); }

  /** the rendition whose HEIF image must be decoded for r: r itself, or the packed atlas it links to; null when none is HEIF */
  heifSource(r) { const src = r.link ? this.linkTarget(r.link, r) : r; return src && this.isHeif(src) ? src : null; }

  /** hand over the pixels a HEVC decoder produced for a HEIF rendition (straight RGBA8): decodeImage() of it, and of the
   * images linked into it, answers them from then on */
  provideDecoded(src, { width, height, rgba, ...info }) {
    if (width !== src.width || height !== src.height) throw new CarError(`HEIF rendition "${src.name}" decoded to ${width}x${height}, its header says ${src.width}x${src.height}`);
    const pm = new Uint8Array(rgba.length);
    for (let i = 0; i < rgba.length; i += 4) { const a = rgba[i + 3]; pm[i + 3] = a; for (let k = 0; k < 3; k++) pm[i + k] = a === 255 ? rgba[i + k] : Math.round(rgba[i + k] * a / 255); }
    const res = { width, height, rgba: pm, stored: 'HEIF', compression: src.compression, chunks: 1, containers: [], lossy: true, ...info };
    res.straightRGBA = () => unpremultiply(res.rgba);   // compute on demand instead of pinning a second full RGBA copy in a closure
    this._cacheSet(src, res);
    for (const [r, v] of this._cache) if (r !== src && r.link && this.linkTarget(r.link, r) === src && v !== res) { this._cacheBytes -= v.rgba?.byteLength ?? 0; this._cache.delete(r); }
    return res;
  }

  /** the HEIF file of such a rendition: the 'RAWD' data as it is, or the file inside the 'CELM' payload, which is
   * `u32 1, u32 length` then the file (FORMAT.md section 10) */
  heifFile(r) {
    if (r.compression === 'heif') return this.rawData(r);
    if (r.compression !== 'hevc') throw new CarError(`rendition "${r.name}" is not a HEIF image (${r.compression})`);
    const p = r.csi.payload, rd = new Reader(p);
    if (rd.tag(0) !== 'MLEC') throw new CarError(`rendition "${r.name}": missing "CELM" header`);
    const n = rd.u32(12), d = p.subarray(16, 16 + n), dr = new Reader(d);
    if (d.length < 8 || dr.u32(0) !== 1) throw new CarError(`rendition "${r.name}": hevc payload starts with ${dr.u32(0)}, not 1`);
    const len = dr.u32(4);
    if (8 + len > d.length) throw new CarError(`rendition "${r.name}": hevc payload of ${len} bytes in ${d.length - 8}`);
    return d.subarray(8, 8 + len);
  }

  /** the rendition iOS would pick; traits {scale, idiom, appearance, gamut, sizeClassHorizontal, sizeClassVertical, deploymentTarget} */
  select(name, traits = {}) { return selectRendition(this, name, traits); }
  /** the app icon's bitmap rendition for the home screen: { rendition, why } (see select.mjs selectAppIcon) */
  appIcon(name, traits = {}) { return selectAppIcon(this, name, traits); }

  /** true when decodeImage(r) succeeds (cached) */
  canDecode(r) { try { this.decodeImage(r); return true; } catch { return false; } }

  /** every rendition this reader does not decode, by name and kind */
  undecodable() {
    const out = [];
    for (const r of this.renditions) {
      if (r.type !== 'image' && r.type !== 'packed') continue;
      try { this.decodeImage(r); } catch (e) { out.push({ name: r.name, rendition: r.renditionName, key: r.key, kind: e instanceof Undecodable ? e.kind : 'error', message: e.message }); }
    }
    return out;
  }

  /** NSAccentColorName from the app's Info.plist, resolved to its colour renditions */
  accentColor(accentName = 'AccentColor') { return this.colors().filter((c) => c.name === accentName); }
}

// colour ('COLR' stored as "RLOC"): u32 version, u32 flags (low byte colour space,
// bit 8 a system colour name follows), u32 count, count f64 components
function parseColor(p) {
  const r = new Reader(p);
  const flags = r.u32(8), n = r.u32(12);
  const comps = [];
  for (let i = 0; i < n; i++) comps.push(r.f64(16 + 8 * i));
  const c = { colorSpaceID: flags & 0xff, colorSpace: COLOR_SPACES[flags & 0xff] ?? `colorspace-${flags & 0xff}`, components: comps };
  let q = 16 + 8 * n;
  if (flags & 0x100 && q + 12 <= p.length && r.tag(q) === 'RLOC') { const len = r.u32(q + 8); c.systemColorName = utf8.decode(p.subarray(q + 12, q + 12 + len)); }
  return c;
}

// multisize image set ('SISM' stored as "MSIS"): sizes of the member images
function parseMultisize(p) {
  const r = new Reader(p);
  const tag = r.tag(0);
  if (tag !== 'SISM') return { tag };
  const n = r.u32(8), out = [];
  for (let i = 0; i < n; i++) { const q = 12 + 12 * i; out.push({ width: r.u32(q), height: r.u32(q + 4), index: r.u16(q + 8), idiom: IDIOMS[r.u16(q + 10)] ?? r.u16(q + 10) }); }
  return out;
}

function slicing(layout, csi) {
  const name = LAYOUTS[layout] || `layout-${layout}`;
  if (!/part/.test(name) || /one-part/.test(name)) return null;
  const s = csi.slices || [];
  const res = { mode: name, center: /tile/.test(name) ? 'tile' : 'stretch' };
  // slice rects are in a bottom-up coordinate space; insets from their sizes
  if (s.length === 9) { res.capInsets = { top: s[0].height, left: s[0].width, bottom: s[6].height, right: s[2].width }; }
  else if (s.length === 3 && /horizontal/.test(name)) { res.capInsets = { top: 0, left: s[0].width, bottom: 0, right: s[2].width }; }
  else if (s.length === 3 && /vertical/.test(name)) { res.capInsets = { top: s[0].height, left: 0, bottom: s[2].height, right: 0 }; }
  res.slices = s;
  return res;
}

export function openCar(bytes) { return new CarFile(bytes); }
