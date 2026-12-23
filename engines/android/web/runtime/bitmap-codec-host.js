import { gcRoot } from './heap-gc.js?v=c69b9d5d6e0e';
import { APKError } from './apk-error.js?v=c69b9d5d6e0e';
import { createHostRegistry } from './host-contract.js?v=c69b9d5d6e0e';
import { getVectorGraphics } from './vector-native.js?v=c69b9d5d6e0e';
import { jpegNativeScale, sampledDimension, samplePixels } from './image-codecs.js?v=c69b9d5d6e0e';
import { createBitmapOps } from './bitmap-ops-host.js?v=c69b9d5d6e0e';
import { encodeOpaqueStoredPng } from './png-store.js?v=c69b9d5d6e0e';
import { requireBitmapExtent } from './bitmap-extent.js?v=c69b9d5d6e0e';
import { primeDecodedImage } from './skia-canvas-host.js?v=c69b9d5d6e0e';
import { runtimeStateMap } from './runtime-state.js?v=c69b9d5d6e0e';

const DECODE_CACHE_MAX = 256, DECODE_CACHE_BYTES = 64 * 1024 * 1024;
const decodeCaches = runtimeStateMap('src/bitmap-codec-host.js decode cache');
let rawRasterSeq = 0, lastRasterCanvasKit = null;
const rawCanvasKits = new WeakMap(), cachedRasterDataURLs = new WeakMap();
/** Plain-data decoded raster keeping raw premul/opaque RGBA8 or original PNG bytes; computes `dataURL` lazily on demand via prototype getter so hot image draws never PNG-encode or base64-encode. */
class DecodedRaster {
  constructor(width, height, rawKey, rawPixels, rawAlpha, pngBytes, opaqueN32, premulN32) {
    this.kind = 'raster';
    this.width = width;
    this.height = height;
    this.rawKey = rawKey;
    if (rawPixels) {
      this.rawPixels = rawPixels;
      this.rawAlpha = rawAlpha;
      this.byteSize = rawPixels.byteLength;
    } else {
      this.pngBytes = pngBytes;
      this.byteSize = pngBytes.byteLength;
    }
    if (opaqueN32) this.opaqueN32 = true;
    if (premulN32) this.premulN32 = true;
  }
  get dataURL() {
    const buf = this.rawPixels ?? this.pngBytes;
    const hit = buf ? cachedRasterDataURLs.get(buf) : undefined;
    if (hit !== undefined) return hit;
    let png;
    if (this.pngBytes) png = this.pngBytes;
    else {
      png = !this.rawAlpha ? encodeOpaqueStoredPng(this.rawPixels, this.width, this.height) : null;
      if (!png) {
        const ck = rawCanvasKits.get(this.rawPixels) ?? lastRasterCanvasKit;
        if (!ck) fail('Skia backend unavailable for lazy PNG encoding');
        const img = ck.MakeImage({ width: this.width, height: this.height, colorType: ck.ColorType.RGBA_8888, alphaType: this.rawAlpha ? ck.AlphaType.Premul : ck.AlphaType.Opaque, colorSpace: ck.ColorSpace.SRGB }, this.rawPixels, this.width * 4);
        if (!img) fail('Skia rejected decoded pixels for lazy PNG encoding');
        try { png = img.encodeToBytes(ck.ImageFormat.PNG, 100); } finally { img.delete(); }
      }
    }
    const url = 'data:image/png;base64,' + base64(png);
    if (buf) cachedRasterDataURLs.set(buf, url);
    return url;
  }
  clone() {
    return new DecodedRaster(this.width, this.height, this.rawKey, this.rawPixels ?? null, !!this.rawAlpha, this.pngBytes ?? null, this.opaqueN32 === true, this.premulN32 === true);
  }
}
export function trimDecodeCache(CK, aggressive = false) {
  const cache = decodeCaches.get(CK);
  if (!cache) return;
  const maxBytes = aggressive ? 0 : 16 * 1024 * 1024;
  for (const [k, entry] of [...cache.entries]) {
    if (cache.bytes <= maxBytes) break;
    cache.entries.delete(k); cache.bytes -= entry.weight;
  }
}
function bytesDigest(b) {
  const n = b.length; let a = 0x811c9dc5 ^ n, c = 0x9747b28c ^ n;
  const step = n > 2048 ? (n >>> 9) : 1;
  for (let i = 0; i < n; i += step) { const x = b[i]; a = Math.imul(a ^ x, 0x01000193); c = Math.imul(c ^ (x + (i & 255)), 0x5bd1e995); }
  for (let i = Math.max(0, n - 16); i < n; i++) { a = Math.imul(a ^ b[i], 0x01000193); c = Math.imul(c ^ b[i], 0x27d4eb2f); }
  return `${(a >>> 0).toString(36)}.${(c >>> 0).toString(36)}.${n}`;
}
function bytesEqual(a, b) {
  const n = a.length; if (n !== b.length) return false;
  let i = 0;
  if (n >= 16 && (a.byteOffset & 3) === 0 && (b.byteOffset & 3) === 0) {
    const u32a = new Uint32Array(a.buffer, a.byteOffset, n >>> 2), u32b = new Uint32Array(b.buffer, b.byteOffset, n >>> 2);
    for (let k = 0; k < u32a.length; k++) if (u32a[k] !== u32b[k]) return false;
    i = u32a.length << 2;
  }
  for (; i < n; i++) if (a[i] !== b[i]) return false;
  return true;
}

// android.graphics.BitmapFactory (+ Options), Bitmap.CompressFormat and the Bitmap operations on top of the recorded-canvas Bitmap of bitmap-host.js: decoding PNG/JPEG/GIF/WebP/BMP
// with the official Skia codecs (CanvasKit), inSampleSize / density scaling / inJustDecodeBounds / inBitmap reuse as in frameworks/base BitmapFactory.cpp, pixel access
// (getPixel/getPixels/setPixel), scaled and cropped copies, and compress() through Skia's encoders.
// Known limits (explicit, not hidden): Config ARGB_4444 requests decode to ARGB_8888 and RGB_565 requests to ARGB_8888 for an image with alpha (outConfig reports it); HARDWARE requests produce an immutable bitmap that
// denies pixel access like Android's; EXIF orientation is never applied (BitmapFactory does not rotate): JPEG and WebP decode through the lab codec module (libjpeg-turbo, libwebp: src/image-codecs.js), which does not rotate, with libjpeg's DCT scaling for inSampleSize 2, 4 and 8 and Skia's sampler for the rest; PNG/GIF/BMP/ICO go through CanvasKit, whose decoder applies a PNG eXIf orientation (not corrected); animated GIF/WebP decode the first frame (as BitmapFactory does).
const OBJECT = 'Ljava/lang/Object;', STRING = 'Ljava/lang/String;', BITMAP = 'Landroid/graphics/Bitmap;', CONFIG = 'Landroid/graphics/Bitmap$Config;', CANVAS = 'Landroid/graphics/Canvas;', FACTORY = 'Landroid/graphics/BitmapFactory;';
const OPTIONS = 'Landroid/graphics/BitmapFactory$Options;', COMPRESS = 'Landroid/graphics/Bitmap$CompressFormat;', INPUT = 'Ljava/io/InputStream;', OUTPUT = 'Ljava/io/OutputStream;', RECT = 'Landroid/graphics/Rect;', RESOURCES = 'Landroid/content/res/Resources;', MATRIX = 'Landroid/graphics/Matrix;', PAINT = 'Landroid/graphics/Paint;', TYPED_VALUE = 'Landroid/util/TypedValue;', SPACE = 'Landroid/graphics/ColorSpace;';
const FORMATS = ['JPEG', 'PNG', 'WEBP', 'WEBP_LOSSY', 'WEBP_LOSSLESS'];
const DENSITY_DEFAULT = 160, DENSITY_NONE = 0xffff, MAX_ENCODED = 64 * 1024 * 1024;
const fail = (message, details = {}) => { throw new APKError(message, { kind: 'bitmap-codec-unsupported', ...details }); };
// base64 through a 12-bit table into ASCII bytes, read back by TextDecoder (every base64 character is ASCII): the same text as btoa over a binary string, at a fraction of the cost
// for the megabytes of a screen's first decoded images
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/', ASCII = new TextDecoder('ascii'), LITTLE = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
const B64_PAIRS = (() => { const t = new Uint16Array(4096); for (let i = 0; i < 4096; i++) { const hi = B64.charCodeAt(i >> 6), lo = B64.charCodeAt(i & 63); t[i] = LITTLE ? hi | (lo << 8) : (hi << 8) | lo; } return t; })();   // two output characters per entry, in memory order
export const base64 = bytes => {
  const n = bytes.length, out = new Uint8Array(4 * Math.ceil(n / 3)), pairs = new Uint16Array(out.buffer, 0, out.length >> 1); let i = 0, p = 0;
  for (const end = n - (n % 3); i < end; i += 3) { const v = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2]; pairs[p++] = B64_PAIRS[v >>> 12]; pairs[p++] = B64_PAIRS[v & 4095]; }
  const rest = n - i, at = 2 * p;
  if (rest) { const v = (bytes[i] << 16) | (rest > 1 ? bytes[i + 1] << 8 : 0); out[at] = B64.charCodeAt(v >>> 18); out[at + 1] = B64.charCodeAt((v >>> 12) & 63); out[at + 2] = rest > 1 ? B64.charCodeAt((v >>> 6) & 63) : 61; out[at + 3] = 61; }
  return ASCII.decode(out);
};
const bits = new DataView(new ArrayBuffer(4)), floatOf = raw => { bits.setInt32(0, raw | 0, true); return bits.getFloat32(0, true); };

/** BitmapFactory's encoded-format sniffing (SkCodec signatures) -> Android mime type. */
export function sniffMime(b) {
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return 'image/gif';
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
  if (b.length >= 2 && b[0] === 0x42 && b[1] === 0x4d) return 'image/bmp';
  if (b.length >= 4 && b[0] === 0 && b[1] === 0 && b[2] === 1 && b[3] === 0) return 'image/x-ico';
  if (b.length >= 12 && b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) {   // ISO BMFF 'ftyp': the major brand and the compatible brands tell AVIF from HEIF
    const brands = []; for (let at = 8; at + 4 <= Math.min(b.length, 8 + Math.max(4, (((b[0] * 256 + b[1]) * 256 + b[2]) * 256 + b[3]) - 8)); at += at === 8 ? 8 : 4) brands.push(String.fromCharCode(b[at], b[at + 1], b[at + 2], b[at + 3]));
    if (brands.includes('avif') || brands.includes('avis')) return 'image/avif';
    if (brands.some(brand => ['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1'].includes(brand))) return 'image/heif';
  }
  return null;
}

/** SkWbmpCodec's header check: type 0, fixed-header 0, then two multi-byte integers (width, height) both non-zero, with exactly the packed 1-bit rows after them. */
export function looksLikeWbmp(b) {
  if (b.length < 4 || b[0] !== 0 || (b[1] & 0x9f) !== 0) return false;
  let at = 2; const read = () => { let value = 0; for (let n = 0; n < 5 && at < b.length; n++) { const byte = b[at++]; value = value * 128 + (byte & 0x7f); if (!(byte & 0x80)) return value; } return -1; };
  const width = read(), height = read(); if (width <= 0 || height <= 0 || width > 65535 || height > 65535) return false;
  return b.length - at === Math.ceil(width / 8) * height;
}

export function createBitmapCodecHost(platform) {
  const registry = createHostRegistry(), { def, type } = registry;
  type(FACTORY, OBJECT, [], {}); type(OPTIONS, OBJECT, [], { allocatable: true }); type(COMPRESS, 'Ljava/lang/Enum;');
  const vcall = (r, receiver, owner, name, parameters, result, args = []) => r.dispatch({ owner, name, parameters, result, signature: `(${parameters.join('')})${result}` }, [receiver, ...args], 'virtual');
  const bitmaps = r => r.skiaHost?.bitmaps ?? fail('Bitmap decoding requires the verified Skia backend');
  const CK = r => r.skia?.CanvasKit ?? fail('Bitmap decoding requires the verified Skia CanvasKit backend');
  const optionsKey = (name, t) => `${OPTIONS}->${name}:${t}`;

  // ---- Bitmap.CompressFormat ----------------------------------------------------------------------------------------------------------------
  const formatValues = new WeakMap();
  const formatValue = (r, name) => { const table = formatValues.get(r) ?? formatValues.set(r, gcRoot(new Map())).get(r); if (!table.has(name)) { const ref = r.makeObject(COMPRESS), o = r.object(ref); o.enumName = name; o.enumOrdinal = FORMATS.indexOf(name); r.storeField(o.fields, `${COMPRESS}->nativeInt:I`, FORMATS.indexOf(name)); table.set(name, ref); } return table.get(name); };
  for (const name of FORMATS) registry.staticField(COMPRESS, name, COMPRESS, r => formatValue(r, name));
  def(COMPRESS, 'values', `()[${COMPRESS}`, r => { const a = r.newArray(`[${COMPRESS}`, FORMATS.length); r.array(a).elements = FORMATS.map(n => formatValue(r, n)); return a; }, { static: true });
  def(COMPRESS, 'valueOf', `(${STRING})${COMPRESS}`, (r, _m, [name]) => { const n = r.stringCharacters(name); if (!FORMATS.includes(n)) r.throwJava('Ljava/lang/IllegalArgumentException;', `No enum constant android.graphics.Bitmap.CompressFormat.${n}`); return formatValue(r, n); }, { static: true });

  // ---- BitmapFactory.Options ----------------------------------------------------------------------------------------------------------------
  const optionFields = [['inBitmap', BITMAP], ['inMutable', 'Z'], ['inJustDecodeBounds', 'Z'], ['inSampleSize', 'I'], ['inPreferredConfig', CONFIG], ['inPremultiplied', 'Z'], ['inDither', 'Z'], ['inDensity', 'I'], ['inTargetDensity', 'I'],
    ['inScreenDensity', 'I'], ['inScaled', 'Z'], ['inPurgeable', 'Z'], ['inInputShareable', 'Z'], ['inPreferQualityOverSpeed', 'Z'], ['outWidth', 'I'], ['outHeight', 'I'], ['outMimeType', STRING], ['outConfig', CONFIG],
    ['outColorSpace', SPACE], ['inTempStorage', '[B'], ['inPreferredColorSpace', SPACE], ['mCancel', 'Z']];
  for (const [name, t] of optionFields) registry.instanceField(OPTIONS, name, t, { reflect: true });
  def(OPTIONS, '<init>', '()V', (r, _m, [self]) => {
    const f = r.object(self).fields;
    r.storeField(f, optionsKey('inScaled', 'Z'), 1); r.storeField(f, optionsKey('inPremultiplied', 'Z'), 1);
    r.storeField(f, optionsKey('inPreferredConfig', CONFIG), bitmaps(r).enumValue(CONFIG, bitmaps(r).CONFIGS, 'ARGB_8888'));
  });
  def(OPTIONS, 'requestCancelDecode', '()V', (r, _m, [self]) => r.storeField(r.object(self).fields, optionsKey('mCancel', 'Z'), 1));
  def(OPTIONS, 'canceled', `(${OPTIONS})Z`, (r, _m, [options]) => options !== null && r.object(options).fields.get(optionsKey('mCancel', 'Z')) ? 1 : 0, { static: true });
  const readOptions = (r, ref) => {
    const f = ref ? r.object(ref).fields : new Map(), get = (name, t, fallback) => f.get(optionsKey(name, t)) ?? fallback, object = (name, t) => get(name, t, null) || null;   // a null reference may be stored as 0
    return { ref, inBitmap: object('inBitmap', BITMAP), inMutable: !!get('inMutable', 'Z', 0), justBounds: !!get('inJustDecodeBounds', 'Z', 0), inSampleSize: get('inSampleSize', 'I', 0), inPreferredConfig: object('inPreferredConfig', CONFIG),
      inDensity: get('inDensity', 'I', 0), inTargetDensity: get('inTargetDensity', 'I', 0), inScreenDensity: get('inScreenDensity', 'I', 0), inScaled: ref ? !!get('inScaled', 'Z', 1) : true, inPreferredColorSpace: object('inPreferredColorSpace', SPACE) };
  };
  const writeOptions = (r, ref, values) => { if (!ref) return; const f = r.object(ref).fields; for (const [name, t, value] of values) r.storeField(f, optionsKey(name, t), value); };

  // ---- decoding -----------------------------------------------------------------------------------------------------------------------------
  /** Decodes encoded `bytes` the way BitmapFactory.cpp doDecode does; returns a Bitmap reference, or null when the data is not a supported image (or only the bounds were requested). */
  /** JPEG and WebP through the lab codec module (libjpeg-turbo / libwebp). Returns null when CanvasKit should decode (other formats, animated WebP), false when the codec rejects the data, else
   *  { image, rgba, width, height, srcWidth, srcHeight, alpha, label }: `image` is a CanvasKit image already at the sampled size (null for justBounds) and `rgba` its pixels, width/height are outWidth/outHeight before density scaling. */
  const labDecoder = (r, bytes, mime, sample, justBounds) => {
    if (mime === 'image/heif') fail('HEIF/HEIC decoding is not available in the lab (it needs an HEVC decoder: libde265 is LGPL, Android uses MediaCodec); AVIF is supported', { mime });
    if (mime !== 'image/jpeg' && mime !== 'image/webp' && mime !== 'image/avif') return null;
    const codecs = r.skia?.codecs ?? fail(`${mime === 'image/jpeg' ? 'JPEG' : 'WebP'} decoding needs the lab codec module (vendor/lab-codecs)${r.skia?.codecsError ? ': ' + r.skia.codecsError.message : ''}`);
    const canvasKit = CK(r);
    if (mime === 'image/jpeg') {
      const info = codecs.jpegInfo(bytes); if (!info) return false;
      const { native, rest } = jpegNativeScale(sample), scaledWidth = Math.ceil(info.width / native), scaledHeight = Math.ceil(info.height / native);   // libjpeg's output size for scale 1/native
      const width = sampledDimension(scaledWidth, rest), height = sampledDimension(scaledHeight, rest), base = { width, height, srcWidth: info.width, srcHeight: info.height, alpha: false, label: `libjpeg-turbo 2.1.0${native > 1 ? ` DCT 1/${native}` : ''}${rest > 1 ? ` sampled ${rest}` : ''}` };
      if (justBounds) return { ...base, image: null };
      const decoded = codecs.jpegDecode(bytes, native); if (!decoded) return false;
      const picked = samplePixels(decoded.rgba, decoded.width, decoded.height, rest);
      return { ...base, image: canvasKit.MakeImage({ width: picked.width, height: picked.height, alphaType: canvasKit.AlphaType.Opaque, colorType: canvasKit.ColorType.RGBA_8888, colorSpace: canvasKit.ColorSpace.SRGB }, picked.rgba, picked.width * 4), rgba: picked.rgba };
    }
    if (mime === 'image/avif') {   // libavif + dav1d; the sampler does inSampleSize (SkAvifCodec has no native scaling)
      const info = codecs.avifInfo(bytes); if (!info) return false;
      const width = sampledDimension(info.width, sample), height = sampledDimension(info.height, sample), base = { width, height, srcWidth: info.width, srcHeight: info.height, alpha: info.hasAlpha, label: `libavif 1.0.4 + dav1d 1.4.3${sample > 1 ? ` sampled ${sample}` : ''}` };
      if (justBounds) return { ...base, image: null };
      const decoded = codecs.avifDecode(bytes, true); if (!decoded) return false;
      const picked = samplePixels(decoded.rgba, decoded.width, decoded.height, sample);
      return { ...base, image: canvasKit.MakeImage({ width: picked.width, height: picked.height, alphaType: info.hasAlpha ? canvasKit.AlphaType.Premul : canvasKit.AlphaType.Opaque, colorType: canvasKit.ColorType.RGBA_8888, colorSpace: canvasKit.ColorSpace.SRGB }, picked.rgba, picked.width * 4), rgba: picked.rgba };
    }
    const info = codecs.webpInfo(bytes); if (!info) return false;
    if (info.hasAnimation) return null;   // the first frame of an animated file: CanvasKit's decoder
    const width = sampledDimension(info.width, sample), height = sampledDimension(info.height, sample), base = { width, height, srcWidth: info.width, srcHeight: info.height, alpha: info.hasAlpha, label: `libwebp 1.2.2${sample > 1 ? ` sampled ${sample}` : ''}` };
    if (justBounds) return { ...base, image: null };
    const decoded = codecs.webpDecode(bytes, true); if (!decoded) return false;
    const picked = samplePixels(decoded.rgba, decoded.width, decoded.height, sample);
    return { ...base, image: canvasKit.MakeImage({ width: picked.width, height: picked.height, alphaType: info.hasAlpha ? canvasKit.AlphaType.Premul : canvasKit.AlphaType.Opaque, colorType: canvasKit.ColorType.RGBA_8888, colorSpace: canvasKit.ColorSpace.SRGB }, picked.rgba, picked.width * 4), rgba: picked.rgba };
  };
  function decode(r, bytes, optionsRef, paddingRef = null, defaultDensity = {}) {
    const o = readOptions(r, optionsRef), host = bitmaps(r), canvasKit = CK(r);
    if (paddingRef) { const f = r.object(paddingRef).fields; for (const edge of ['left', 'top', 'right', 'bottom']) r.storeField(f, `${RECT}->${edge}:I`, -1); }
    let mime = sniffMime(bytes);
    if (!mime && looksLikeWbmp(bytes)) mime = 'image/vnd.wap.wbmp';   // WBMP has no signature: Skia tries its codec last, on a valid header (type 0, fixed header 0, sizes)
    if (!mime) { r.record('LOG E BitmapFactory: Unable to decode stream: SkImageDecoder::Factory returned null'); return null; }
    if (o.inPreferredColorSpace && r.object(o.inPreferredColorSpace).colorSpaceName !== 'SRGB') fail('inPreferredColorSpace other than sRGB is not implemented');
    const requested = Math.max(1, o.inSampleSize | 0);
    const density = o.inDensity || defaultDensity.inDensity || 0, target = o.inTargetDensity || defaultDensity.inTargetDensity || 0;
    const scale = o.inScaled && density && target && density !== o.inScreenDensity ? target / density : 1;
    const configName = o.inPreferredConfig ? r.object(o.inPreferredConfig).enumName : 'ARGB_8888', hardware = configName === 'HARDWARE';
    // Exact content-addressed decode cache: repeated BitmapFactory.decode* on identical encoded bytes (e.g., recycled feed cards/avatars) skips redundant WebP/JPEG/PNG decoding and base64 encoding.
    let dCache = null, dKey = null;
    if (!o.justBounds && bytes.length <= 4 * 1024 * 1024) {
      dCache = decodeCaches.get(canvasKit);
      if (dCache === undefined) decodeCaches.set(canvasKit, dCache = { entries: new Map(), bytes: 0 });
      dKey = `${mime}|${requested}|${scale}|${configName}|${bytesDigest(bytes)}`;
      const hit = dCache.entries.get(dKey);
      if (hit !== undefined && bytesEqual(hit.bytes, bytes)) {
        dCache.entries.delete(dKey); dCache.entries.set(dKey, hit);
        const outConfig = hardware ? o.inPreferredConfig : host.enumValue(CONFIG, host.CONFIGS, hit.decoded);
        writeOptions(r, optionsRef, [['outWidth', 'I', hit.scaledWidth], ['outHeight', 'I', hit.scaledHeight], ['outMimeType', STRING, mime], ['outConfig', CONFIG, outConfig]]);
        requireBitmapExtent(r, hit.scaledWidth, hit.scaledHeight, hit.decoded === 'RGBA_F16' ? 8 : hit.decoded === 'RGB_565' ? 2 : 4, message => fail(message, { width: hit.scaledWidth, height: hit.scaledHeight }));
        let bitmap = o.inBitmap;
        if (bitmap) {
          const state = host.live(bitmap);
          if (state.mutable === false) r.throwJava('Ljava/lang/IllegalArgumentException;', 'Problem decoding into existing bitmap');
          if (hit.scaledWidth * hit.scaledHeight * host.CONFIG_INFO[hardware ? 'ARGB_8888' : hit.decoded].bytes > state.allocBytes) r.throwJava('Ljava/lang/IllegalArgumentException;', 'Problem decoding into existing bitmap');
          host.reset(state, hit.scaledWidth, hit.scaledHeight); state.config = hardware ? host.enumValue(CONFIG, host.CONFIGS, 'ARGB_8888') : outConfig; state.hasAlpha = hit.decoded === 'RGB_565' ? false : hit.alpha;
        } else bitmap = host.create(hit.scaledWidth, hit.scaledHeight, hardware ? host.enumValue(CONFIG, host.CONFIGS, 'ARGB_8888') : outConfig, hit.alpha, null, { mutable: o.inMutable && !hardware });
        const state = host.live(bitmap);
        if (hardware) host.makeHardware(state);
        state.density = scale !== 1 ? target : density || DENSITY_DEFAULT; r.storeField(r.object(bitmap).fields, `${BITMAP}->mDensity:I`, state.density);
        const raster = hit.rawKey
          ? new DecodedRaster(hit.scaledWidth, hit.scaledHeight, hit.rawKey, hit.rawPixels, hit.rawAlpha, hit.pngBytes, hit.opaqueN32, hit.premulN32)
          : { kind: 'raster', dataURL: hit.dataURL, width: hit.scaledWidth, height: hit.scaledHeight, ...(hit.opaqueN32 ? { opaqueN32: true } : {}) };
        host.recordNative(state.handle, { op: 'raster', raster, args: [0, 0] });
        r.record(`HOST BitmapFactory.decode ${mime} ${hit.srcWidth}x${hit.srcHeight} -> ${hit.scaledWidth}x${hit.scaledHeight} [${hit.label}]`);
        return bitmap;
      }
    }
    const lab = labDecoder(r, bytes, mime, requested, o.justBounds);
    if (lab === false) { r.record('LOG E BitmapFactory: Unable to decode stream: codec rejected the data'); return null; }
    let image = lab ? lab.image : canvasKit.MakeImageFromEncoded(bytes);
    if (!image && !(lab && o.justBounds)) { r.record('LOG E BitmapFactory: Unable to decode stream: codec rejected the data'); return null; }
    try {
      const sample = lab ? 1 : requested, srcWidth = lab ? lab.srcWidth : image.width(), srcHeight = lab ? lab.srcHeight : image.height();   // a lab decode is already at the sampled size
      const width = lab ? lab.width : Math.max(1, Math.floor(image.width() / sample)), height = lab ? lab.height : Math.max(1, Math.floor(image.height() / sample));
      const scaledWidth = scale === 1 ? width : Math.max(1, Math.trunc(width * scale + 0.5)), scaledHeight = scale === 1 ? height : Math.max(1, Math.trunc(height * scale + 0.5));
      const alpha = lab ? lab.alpha : image.getImageInfo().alphaType.value !== canvasKit.AlphaType.Opaque.value;
      // SkAndroidCodec::computeOutputColorType: ARGB_4444 -> N32; RGB_565 only for an opaque image; RGBA_F16 as requested; the rest N32. HARDWARE decodes as N32 and is then uploaded (immutable, no CPU pixel access).
      const decoded = configName === 'RGB_565' && !alpha ? 'RGB_565' : configName === 'RGBA_F16' ? 'RGBA_F16' : 'ARGB_8888';
      const outConfig = hardware ? o.inPreferredConfig : host.enumValue(CONFIG, host.CONFIGS, decoded);
      writeOptions(r, optionsRef, [['outWidth', 'I', scaledWidth], ['outHeight', 'I', scaledHeight], ['outMimeType', STRING, mime], ['outConfig', CONFIG, outConfig]]);
      if (o.justBounds) return null;
      requireBitmapExtent(r, scaledWidth, scaledHeight, decoded === 'RGBA_F16' ? 8 : decoded === 'RGB_565' ? 2 : 4, message => fail(message, { width: scaledWidth, height: scaledHeight }));   // as on Android: any size that fits (src/bitmap-extent.js)
      // Fast path for native-size decoded rasters (lab RGBA8 or original PNG bytes) and resampled rasters:
      // skip eager PNG encoding and base64; DecodedRaster encodes lazily if `.dataURL` is ever read.
      const nativeSize = scaledWidth === image.width() && scaledHeight === image.height();
      let useRawPixels = !!(lab && nativeSize && lab.rgba);
      const useNativePng = !useRawPixels && mime === 'image/png' && !lab && nativeSize;
      let rawPixelsOut = useRawPixels ? lab.rgba : null, primedImage = image, resampledImage = null;
      let png = null, encodedHere = false;
      if (!useRawPixels && !useNativePng) {
        encodedHere = true;
        if (lab && nativeSize) png = image.encodeToBytes(canvasKit.ImageFormat.PNG, 100);
        if (!png) {
          const surface = canvasKit.MakeSurface(scaledWidth, scaledHeight); if (!surface) fail('Skia raster allocation failed');
          try {
            const canvas = surface.getCanvas(), paint = new canvasKit.Paint();
            canvas.clear(canvasKit.TRANSPARENT);
            canvas.drawImageRectOptions(image, canvasKit.LTRBRect(0, 0, image.width(), image.height()), canvasKit.LTRBRect(0, 0, scaledWidth, scaledHeight), requested > 1 && scale === 1 ? canvasKit.FilterMode.Nearest : canvasKit.FilterMode.Linear, canvasKit.MipmapMode.None, paint);
            paint.delete(); surface.flush(); const snapshot = surface.makeImageSnapshot();
            try {
              const px = snapshot.readPixels(0, 0, { width: scaledWidth, height: scaledHeight, colorType: canvasKit.ColorType.RGBA_8888, alphaType: alpha ? canvasKit.AlphaType.Premul : canvasKit.AlphaType.Opaque, colorSpace: canvasKit.ColorSpace.SRGB });
              if (px) {
                rawPixelsOut = px; useRawPixels = true; resampledImage = snapshot; primedImage = snapshot;
              } else {
                const opaque = !alpha ? snapshot.readPixels(0, 0, { width: scaledWidth, height: scaledHeight, colorType: canvasKit.ColorType.RGBA_8888, alphaType: canvasKit.AlphaType.Unpremul, colorSpace: canvasKit.ColorSpace.SRGB }) : null;
                png = (opaque && encodeOpaqueStoredPng(opaque, scaledWidth, scaledHeight)) ?? snapshot.encodeToBytes(canvasKit.ImageFormat.PNG, 100);
              }
            } finally { if (resampledImage !== snapshot) snapshot.delete(); }
          } finally { surface.dispose(); }
        }
      }
      try {
        let bitmap = o.inBitmap;
        if (bitmap) {
          const state = host.live(bitmap);
          if (state.mutable === false) r.throwJava('Ljava/lang/IllegalArgumentException;', 'Problem decoding into existing bitmap');
          if (scaledWidth * scaledHeight * host.CONFIG_INFO[hardware ? 'ARGB_8888' : decoded].bytes > state.allocBytes) r.throwJava('Ljava/lang/IllegalArgumentException;', 'Problem decoding into existing bitmap');
          host.reset(state, scaledWidth, scaledHeight); state.config = hardware ? host.enumValue(CONFIG, host.CONFIGS, 'ARGB_8888') : outConfig; state.hasAlpha = decoded === 'RGB_565' ? false : alpha;
        } else bitmap = host.create(scaledWidth, scaledHeight, hardware ? host.enumValue(CONFIG, host.CONFIGS, 'ARGB_8888') : outConfig, alpha, null, { mutable: o.inMutable && !hardware });
        const state = host.live(bitmap);
        if (hardware) host.makeHardware(state);
        state.density = scale !== 1 ? target : density || DENSITY_DEFAULT; r.storeField(r.object(bitmap).fields, `${BITMAP}->mDensity:I`, state.density);
        const label = lab ? lab.label : 'official Skia codec';
        let raster, cacheEntryWeight, cacheRecord;
        if (useRawPixels || useNativePng) {
          const opaqueN32 = useRawPixels && !alpha && decoded === 'ARGB_8888';
          const premulN32 = useRawPixels && alpha && decoded === 'ARGB_8888';
          const rawKey = `raw:${++rawRasterSeq}:${scaledWidth}x${scaledHeight}`;
          const rawPixels = useRawPixels ? rawPixelsOut : null, pngBytes = useNativePng ? bytes : null;
          if (rawPixels) { rawCanvasKits.set(rawPixels, canvasKit); lastRasterCanvasKit = canvasKit; }
          if (primedImage && primeDecodedImage(canvasKit, rawKey, primedImage)) {
            if (primedImage === resampledImage) resampledImage = null;
            else if (primedImage === image) image = null;
          }
          raster = new DecodedRaster(scaledWidth, scaledHeight, rawKey, rawPixels, alpha, pngBytes, opaqueN32, premulN32);
          cacheEntryWeight = rawPixels ? bytes.length + rawPixels.byteLength : bytes.length;
          cacheRecord = { bytes, srcWidth, srcHeight, scaledWidth, scaledHeight, alpha, decoded, label, rawKey, rawPixels, rawAlpha: alpha, pngBytes, dataURL: null, opaqueN32, premulN32, weight: cacheEntryWeight };
        } else {
          const dataURL = 'data:image/png;base64,' + base64(png), opaqueN32 = encodedHere && !alpha && decoded === 'ARGB_8888';
          if (image && nativeSize && (lab || !alpha || mime === 'image/png')) {
            if (primeDecodedImage(canvasKit, dataURL, image)) image = null;
          }
          raster = { kind: 'raster', dataURL, width: scaledWidth, height: scaledHeight, ...(opaqueN32 ? { opaqueN32: true } : {}) };
          cacheEntryWeight = bytes.length + dataURL.length;
          cacheRecord = { bytes, srcWidth, srcHeight, scaledWidth, scaledHeight, alpha, decoded, label, rawKey: null, rawPixels: null, rawAlpha: alpha, pngBytes: null, dataURL, opaqueN32, premulN32: false, weight: cacheEntryWeight };
        }
        if (dCache && dKey && cacheEntryWeight <= DECODE_CACHE_BYTES / 3) {
          const prev = dCache.entries.get(dKey);
          if (prev !== undefined) { dCache.entries.delete(dKey); dCache.bytes -= prev.weight; }
          dCache.entries.set(dKey, cacheRecord);
          dCache.bytes += cacheEntryWeight;
          while (dCache.entries.size > DECODE_CACHE_MAX || dCache.bytes > DECODE_CACHE_BYTES) {
            const [oldKey, old] = dCache.entries.entries().next().value;
            if (oldKey === dKey) break;
            dCache.entries.delete(oldKey); dCache.bytes -= old.weight;
          }
        }
        host.recordNative(state.handle, { op: 'raster', raster, args: [0, 0] });
        r.record(`HOST BitmapFactory.decode ${mime} ${srcWidth}x${srcHeight} -> ${scaledWidth}x${scaledHeight} [${label}]`);
        return bitmap;
      } finally { resampledImage?.delete(); }
    } finally { image?.delete(); }
  }
  // A copy of `length` bytes of a byte[]'s elements from `offset`, as unsigned bytes: a byte-wide typed view (the WebAssembly core's cells) is copied as memory, anything else element by element
  const copyBytes = (e, offset, length) => ArrayBuffer.isView(e) && e.BYTES_PER_ELEMENT === 1 ? new Uint8Array(e.buffer, e.byteOffset + offset, length).slice() : Uint8Array.from(e.slice(offset, offset + length), v => v & 255);
  const bytesOf = (r, array, offset, length) => {
    if (array === null) r.throwJava('Ljava/lang/NullPointerException;', null);
    const e = r.array(array).elements; if ((offset | length) < 0 || offset + length > e.length) r.throwJava('Ljava/lang/ArrayIndexOutOfBoundsException;', null);
    return copyBytes(e, offset, length);
  };
  function readAll(r, stream) {
    // Fast path for exact java.io.ByteArrayInputStream (no subclass override): read remaining bytes directly from buf[pos..count] and advance pos.
    const so = r.object(stream);
    if (so.type === 'Ljava/io/ByteArrayInputStream;') {
      const bufRef = so.fields.get('Ljava/io/ByteArrayInputStream;->buf:[B');
      if (bufRef) {
        const pos = so.fields.get('Ljava/io/ByteArrayInputStream;->pos:I') | 0;
        const count = so.fields.get('Ljava/io/ByteArrayInputStream;->count:I') | 0;
        const e = r.array(bufRef).elements;
        const end = Math.min(count, e.length);
        if (pos >= 0 && pos <= end) {
          const len = end - pos;
          if (len > MAX_ENCODED) fail('Encoded image exceeds 64 MiB');
          r.storeField(so.fields, 'Ljava/io/ByteArrayInputStream;->pos:I', end);
          return len === 0 ? new Uint8Array(0) : copyBytes(e, pos, len);
        }
      }
    }
    const chunks = []; let total = 0;
    const buffer = r.newArray('[B', 16384);   // one read buffer for the whole stream, as the native decoder reuses its own
    for (;;) {
      const got = vcall(r, stream, INPUT, 'read', ['[B', 'I', 'I'], 'I', [buffer, 0, 16384]);
      if (got < 0) break; if (got === 0) continue;
      chunks.push(copyBytes(r.array(buffer).elements, 0, Math.min(got, 16384))); total += got; if (total > MAX_ENCODED) fail('Encoded image exceeds 64 MiB');
    }
    const all = new Uint8Array(total); let at = 0; for (const c of chunks) { all.set(c, at); at += c.length; } return all;
  }
  const streamBytes = (r, stream) => stream === null ? null : readAll(r, stream);
  def(FACTORY, 'decodeByteArray', `([BII${OPTIONS})${BITMAP}`, (r, _m, [a, o, l, options]) => decode(r, bytesOf(r, a, o, l), options), { static: true });
  def(FACTORY, 'decodeByteArray', `([BII)${BITMAP}`, (r, _m, [a, o, l]) => decode(r, bytesOf(r, a, o, l), null), { static: true });
  def(FACTORY, 'decodeStream', `(${INPUT}${RECT}${OPTIONS})${BITMAP}`, (r, _m, [stream, padding, options]) => { const bytes = streamBytes(r, stream); return bytes === null ? null : decode(r, bytes, options, padding); }, { static: true });
  def(FACTORY, 'decodeStream', `(${INPUT})${BITMAP}`, (r, _m, [stream]) => { const bytes = streamBytes(r, stream); return bytes === null ? null : decode(r, bytes, null); }, { static: true });
  const fileBytes = (r, path) => {
    const stream = r.allocate('Ljava/io/FileInputStream;');
    r.dispatch({ owner: 'Ljava/io/FileInputStream;', name: '<init>', parameters: [STRING], result: 'V', signature: `(${STRING})V` }, [stream, path], 'direct');
    try { return readAll(r, stream); } finally { vcall(r, stream, INPUT, 'close', [], 'V'); }
  };
  const tryFile = (r, path, options) => { try { return decode(r, fileBytes(r, path), options); } catch (error) { if (error?.value && r.isSubtype(r.typeOf(error.value), 'Ljava/io/IOException;')) { r.record(`LOG E BitmapFactory: Unable to decode stream: ${r.typeOf(error.value)}`); return null; } throw error; } };
  def(FACTORY, 'decodeFile', `(${STRING}${OPTIONS})${BITMAP}`, (r, _m, [path, options]) => tryFile(r, path, options), { static: true });
  def(FACTORY, 'decodeFile', `(${STRING})${BITMAP}`, (r, _m, [path]) => tryFile(r, path, null), { static: true });
  // Resources: the density of a drawable file comes from its resource directory qualifier (aapt2 stores it in the entry's config; the TypedValue carries it).
  const DPI = { ldpi: 120, mdpi: 160, tvdpi: 213, hdpi: 240, xhdpi: 320, xxhdpi: 480, xxxhdpi: 640 };
  const densityOfPath = path => { const dir = path.split('/').slice(-2, -1)[0] ?? ''; for (const q of dir.split('-')) if (q === 'nodpi') return DENSITY_NONE; else if (DPI[q]) return DPI[q]; return 0; };
  /** The file entry a resource id selects on this device: { path, density } -- density from the selected variant's ResTable_config (u16 at byte 14: 0 = unqualified = mdpi, 0xffff = nodpi), else from the directory qualifier. */
  // the file of the package whose resources are in scope: the app's APK, or a companion package's (its resources environment names it: src/package-registry.js resourcesEnvironment)
  const resourceFile = (r, id) => {
    let value = platform.resources.resolve(id >>> 0); while (value.resolved) value = value.resolved;
    const entry = platform.resources?.packageEntry ?? null, path = value.value;
    if (value.kind === 'unresolved' || typeof path !== 'string' || !(entry ? entry.entries?.has(path) : r.apkEntries.has(path))) return null;
    const bytes = value.config?.bytes, qualified = bytes && bytes.length >= 16 ? bytes[14] | (bytes[15] << 8) : 0;
    return { path, density: qualified || densityOfPath(path), read: () => (entry ? entry.reader(path) : r.apkReader(path)) };
  };
  const densityDefaults = density => ({ inDensity: density === 0 ? DENSITY_DEFAULT : density === DENSITY_NONE ? 0 : density, inTargetDensity: DENSITY_DEFAULT });
  const decodeResource = (r, resourceId, options) => {
    const file = resourceFile(r, resourceId); if (file === null) return null;
    const raw = file.read();
    return decode(r, raw instanceof Uint8Array ? raw : Uint8Array.from(raw), options, null, densityDefaults(file.density));
  };
  def(FACTORY, 'decodeResource', `(${RESOURCES}I${OPTIONS})${BITMAP}`, (r, _m, [, id, options]) => decodeResource(r, id, options), { static: true });
  def(FACTORY, 'decodeResource', `(${RESOURCES}I)${BITMAP}`, (r, _m, [, id]) => decodeResource(r, id, null), { static: true });
  def(FACTORY, 'decodeResourceStream', `(${RESOURCES}${TYPED_VALUE}${INPUT}${RECT}${OPTIONS})${BITMAP}`, (r, _m, [, value, stream, padding, options]) => {
    const bytes = streamBytes(r, stream); if (bytes === null) return null;
    const density = value === null ? 0 : r.object(value).fields.get(`${TYPED_VALUE}->density:I`) ?? 0;
    return decode(r, bytes, options, padding, { inDensity: density === 0 ? (value === null ? 0 : DENSITY_DEFAULT) : density === DENSITY_NONE ? 0 : density, inTargetDensity: DENSITY_DEFAULT });
  }, { static: true });
  // decodeFileDescriptor(fd[, outPadding, opts]): the bytes from the descriptor's current position, read through a FileInputStream of it (what BitmapFactory.java does for a descriptor
  // it cannot seek; for a seekable one the native reads the same bytes).
  const decodeDescriptor = (r, fd, padding, options) => {
    if (fd === null) r.throwJava('Ljava/lang/NullPointerException;', null);
    const FIS = 'Ljava/io/FileInputStream;', stream = r.allocate(FIS); r.dispatch({ owner: FIS, name: '<init>', parameters: ['Ljava/io/FileDescriptor;'], result: 'V', signature: '(Ljava/io/FileDescriptor;)V' }, [stream, fd], 'direct');
    const bytes = streamBytes(r, stream); return bytes === null ? null : decode(r, bytes, options, padding);
  };
  def(FACTORY, 'decodeFileDescriptor', `(Ljava/io/FileDescriptor;${RECT}${OPTIONS})${BITMAP}`, (r, _m, [fd, padding, options]) => decodeDescriptor(r, fd, padding, options), { static: true });
  def(FACTORY, 'decodeFileDescriptor', `(Ljava/io/FileDescriptor;)${BITMAP}`, (r, _m, [fd]) => decodeDescriptor(r, fd, null, null), { static: true });

  // ---- Bitmap operations (the public android.graphics.Bitmap API: src/bitmap-ops-host.js) -------------------------------------------------------
  createBitmapOps(registry, { bitmaps, CK, vcall });
  return { ...registry, interfaces: registry.interfacesOf, resourceFile, densityDefaults, decodeBytes: decode, DENSITY_DEFAULT, DENSITY_NONE };
}
