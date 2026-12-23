// Pure-WebAssembly 2D Canvas, ImageData, FontFace and text metrics backed by CanvasKit (Skia Wasm, CPU surface).
// Implements the CanvasRenderingContext2D / OffscreenCanvas / FontFace surface used by:
//   - ios-swiftui/web/canvas-painter.mjs (shapes, paths, gradients, layers, blur, shadows, masks, blend modes, bitmaps, text)
//   - ios-swiftui/web/image-painter.mjs (9-slice stretch/tile, template tinting)
//   - ios-swiftui/web/sf-symbols.mjs (vector SF Symbol placeholders)
//   - ios-binary/lab-ui/page/ios/status-bar.mjs (iOS status bar chrome)
//   - ios-swiftui/web/text-metrics.mjs (OffscreenCanvas.measureText + FontFace + self.fonts)
// Zero Chromium, zero DOM, zero WebGL, zero native Node addons.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import zlib from 'node:zlib';

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const PNG_IEND = Buffer.from([0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130]);

function encodePngRgba(rgba, w, h) {
  const stride = w * 4;
  const raw = Buffer.allocUnsafe((stride + 1) * h);
  for (let y = 0; y < h; y++) {
    const o = y * (stride + 1);
    raw[o] = 0; // PNG filter type 0 (None)
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), o + 1);
  }
  const idat = zlib.deflateSync(raw, { level: 1 });
  const chunk = (type, data) => {
    const out = Buffer.allocUnsafe(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 4, 'ascii');
    data.copy(out, 8);
    out.writeUInt32BE(zlib.crc32(out.subarray(4, 8 + data.length)) >>> 0, 8 + data.length);
    return out;
  };
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([PNG_SIG, chunk('IHDR', ihdr), chunk('IDAT', idat), PNG_IEND]);
}

const DEFAULT_CANVASKIT_DIR = new URL('../vendor/canvaskit/0.42.0/', import.meta.url);
const BUNDLED_FONTS = [
  ['regular', 'Roboto-Regular.ttf'],
  ['medium', 'Roboto-Medium.ttf'],
  ['bold', 'Roboto-Bold.ttf'],
  ['italic', 'Roboto-Italic.ttf'],
  ['boldItalic', 'Roboto-BoldItalic.ttf'],
];

const cachedInits = new Map();

/** Loads CanvasKit Wasm and the bundled Roboto typefaces once per runtime directory (per thread). */
export function loadCanvasKit(canvaskitDir = DEFAULT_CANVASKIT_DIR) {
  const dirPath = canvaskitDir instanceof URL ? path.resolve(canvaskitDir.pathname) : path.resolve(String(canvaskitDir));
  let promise = cachedInits.get(dirPath);
  if (promise) return promise;
  promise = (async () => {
    const { default: CanvasKitInit } = await import(pathToFileURL(path.join(dirPath, 'canvaskit.mjs')).href);
    const CK = await CanvasKitInit({ locateFile: (name) => path.join(dirPath, name) });
    const faces = {};
    await Promise.all(BUNDLED_FONTS.map(async ([key, file]) => {
      try {
        const bytes = await readFile(path.join(dirPath, file));
        const face = CK.Typeface.MakeFreeTypeFaceFromData(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
        if (face) faces[key] = face;
      } catch { /* optional weight/style */ }
    }));
    if (!faces.regular) throw new Error(`CanvasKit could not load Roboto-Regular.ttf from ${dirPath}`);
    return { CK, faces, dirPath };
  })();
  cachedInits.set(dirPath, promise);
  return promise;
}

// ---- CSS color & font parsing ---------------------------------------------------------------------------------------

const NAMED_COLORS = {
  transparent: [0, 0, 0, 0],
  black: [0, 0, 0, 1],
  white: [1, 1, 1, 1],
  red: [1, 0, 0, 1],
  green: [0, 128 / 255, 0, 1],
  blue: [0, 0, 1, 1],
  gray: [128 / 255, 128 / 255, 128 / 255, 1],
  grey: [128 / 255, 128 / 255, 128 / 255, 1],
};

const colorCache = new Map();
export function parseCssColor(input) {
  if (typeof input !== 'string') return [0, 0, 0, 1];
  const hit = colorCache.get(input);
  if (hit) return hit;
  const s = input.trim().toLowerCase();
  let out = NAMED_COLORS[s] ?? null;
  if (!out && s[0] === '#') {
    const h = s.slice(1);
    if (h.length === 3 || h.length === 4) {
      const r = parseInt(h[0] + h[0], 16), g = parseInt(h[1] + h[1], 16), b = parseInt(h[2] + h[2], 16);
      const a = h.length === 4 ? parseInt(h[3] + h[3], 16) / 255 : 1;
      out = [r / 255, g / 255, b / 255, a];
    } else if (h.length === 6 || h.length === 8) {
      const r = parseInt(h.slice(0, 2), 16), g = parseInt(h.slice(2, 4), 16), b = parseInt(h.slice(4, 6), 16);
      const a = h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1;
      out = [r / 255, g / 255, b / 255, a];
    }
  } else if (!out && s.startsWith('rgb')) {
    const m = /^rgba?\(\s*([^,/\s]+)\s*[,\s]\s*([^,/\s]+)\s*[,\s]\s*([^,/\s)]+)(?:\s*[,/]\s*([^)\s]+))?\s*\)$/.exec(s);
    if (m) {
      const ch = (v) => (v.endsWith('%') ? Math.max(0, Math.min(1, parseFloat(v) / 100)) : Math.max(0, Math.min(255, parseFloat(v))) / 255);
      const a = m[4] === undefined ? 1 : m[4].endsWith('%') ? Math.max(0, Math.min(1, parseFloat(m[4]) / 100)) : Math.max(0, Math.min(1, parseFloat(m[4])));
      out = [ch(m[1]), ch(m[2]), ch(m[3]), Number.isFinite(a) ? a : 1];
    }
  }
  out ??= [0, 0, 0, 1];
  if (colorCache.size > 1024) colorCache.clear();
  colorCache.set(input, out);
  return out;
}

const fontParseCache = new Map();
function parseCssFont(css) {
  const key = String(css || '10px sans-serif');
  const hit = fontParseCache.get(key);
  if (hit) return hit;
  // Matches optional italic/oblique, optional weight (bold/normal/100..900), size in px/pt, and family list
  const m = /^(?:(italic|oblique|normal)\s+)?(?:(bold|bolder|lighter|normal|\d{3})\s+)?(?:(italic|oblique|normal)\s+)?([\d.]+)(px|pt)\s*(?:\/\s*[\d.]+(?:px|pt|%)?\s*)?(.*)$/i.exec(key.trim());
  let italic = false, weight = 400, size = 10, families = [];
  if (m) {
    const st = (m[1] || m[3] || '').toLowerCase();
    italic = st === 'italic' || st === 'oblique';
    const w = (m[2] || '').toLowerCase();
    if (w === 'bold' || w === 'bolder') weight = 700;
    else if (w === 'lighter') weight = 300;
    else if (/^\d+$/.test(w)) weight = Number(w);
    size = Number(m[4]) * (m[5].toLowerCase() === 'pt' ? 4 / 3 : 1);
    if (!Number.isFinite(size) || size <= 0) size = 10;
    families = (m[6] || '').split(',').map((f) => f.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
  }
  const parsed = { italic, weight, size, families };
  if (fontParseCache.size > 512) fontParseCache.clear();
  fontParseCache.set(key, parsed);
  return parsed;
}

// ---- 2D Affine Matrix helpers ([a, b, c, d, e, f]: x' = a*x + c*y + e, y' = b*x + d*y + f) ---------------------------

const IDENTITY = [1, 0, 0, 1, 0, 0];
const matDet = (m) => m[0] * m[3] - m[1] * m[2];
const matMul = (m1, m2) => [
  m1[0] * m2[0] + m1[2] * m2[1],
  m1[1] * m2[0] + m1[3] * m2[1],
  m1[0] * m2[2] + m1[2] * m2[3],
  m1[1] * m2[2] + m1[3] * m2[3],
  m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
  m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
];
function matInv(m) {
  const det = matDet(m);
  if (Math.abs(det) < 1e-18) return [1, 0, 0, 1, 0, 0];
  const inv = 1 / det;
  return [
    m[3] * inv,
    -m[1] * inv,
    -m[2] * inv,
    m[0] * inv,
    (m[2] * m[5] - m[3] * m[4]) * inv,
    (m[1] * m[4] - m[0] * m[5]) * inv,
  ];
}
const toSkia3x3 = (m) => [m[0], m[2], m[4], m[1], m[3], m[5], 0, 0, 1];
const makeDomMatrix = (m) => ({
  a: m[0], b: m[1], c: m[2], d: m[3], e: m[4], f: m[5],
  inverse() { return makeDomMatrix(matInv(m)); },
});

// ---- Gradients ------------------------------------------------------------------------------------------------------

const CK_CANVAS = Symbol.for('iosLab.canvasKitCanvas');
const CK_PATH2D = Symbol.for('iosLab.canvasKitPath2D');
const CK_GRADIENT = Symbol.for('iosLab.canvasKitGradient');

class CanvasKitGradient {
  constructor(kind, params) {
    this[CK_GRADIENT] = true;
    this.kind = kind;
    this.params = params;
    this.stops = [];
  }
  addColorStop(offset, color) {
    const t = Math.max(0, Math.min(1, Number(offset)));
    if (!Number.isFinite(t)) return;
    this.stops.push([t, parseCssColor(color)]);
  }
  toShader(CK) {
    if (!this.stops.length) return null;
    const sorted = this.stops.length > 1
      ? this.stops.map((s, i) => [s[0], s[1], i]).sort((a, b) => a[0] - b[0] || a[2] - b[2])
      : [[this.stops[0][0], this.stops[0][1]]];
    const colors = sorted.map(([, c]) => CK.Color4f(c[0], c[1], c[2], c[3]));
    const pos = sorted.map(([t]) => t);
    const p = this.params;
    if (this.kind === 'linear') {
      return CK.Shader.MakeLinearGradient([p.x0, p.y0], [p.x1, p.y1], colors, pos, CK.TileMode.Clamp);
    }
    if (this.kind === 'radial') {
      if (p.x0 === p.x1 && p.y0 === p.y1 && p.r0 === 0) {
        return CK.Shader.MakeRadialGradient([p.x0, p.y0], Math.max(1e-6, p.r1), colors, pos, CK.TileMode.Clamp);
      }
      return CK.Shader.MakeTwoPointConicalGradient([p.x0, p.y0], Math.max(0, p.r0), [p.x1, p.y1], Math.max(0, p.r1), colors, pos, CK.TileMode.Clamp);
    }
    if (this.kind === 'conic') {
      const cos = Math.cos(p.angle), sin = Math.sin(p.angle);
      const local = [
        cos, -sin, p.x - cos * p.x + sin * p.y,
        sin, cos, p.y - sin * p.x - cos * p.y,
        0, 0, 1,
      ];
      return CK.Shader.MakeSweepGradient(p.x, p.y, colors, pos, CK.TileMode.Clamp, local, 0, 360);
    }
    return null;
  }
}

// ---- ImageData ------------------------------------------------------------------------------------------------------

export class CanvasKitImageData {
  constructor(a, b, c) {
    if (a instanceof Uint8ClampedArray) {
      this.data = a;
      this.width = b >>> 0;
      this.height = (c ?? (a.length / (this.width * 4))) >>> 0;
    } else {
      this.width = a >>> 0;
      this.height = b >>> 0;
      this.data = new Uint8ClampedArray(this.width * this.height * 4);
    }
  }
}

// ---- Environment factory (one per thread: shares CK, bundled faces, and FontFace registry) --------------------------

export function createCanvasKitEnv({ CK, faces }) {
  const customTypefaces = new Map(); // family -> Typeface
  const fontCache = new Map();       // `${faceKey}|${size}` -> CK.Font

  function resolveTypeface(parsed) {
    for (const fam of parsed.families) {
      const custom = customTypefaces.get(fam);
      if (custom) return { key: `c:${fam}`, face: custom };
    }
    if (parsed.italic) {
      if (parsed.weight >= 600 && faces.boldItalic) return { key: 'boldItalic', face: faces.boldItalic };
      if (faces.italic) return { key: 'italic', face: faces.italic };
    }
    if (parsed.weight >= 600 && faces.bold) return { key: 'bold', face: faces.bold };
    if (parsed.weight >= 500 && faces.medium) return { key: 'medium', face: faces.medium };
    return { key: 'regular', face: faces.regular };
  }

  function getFont(cssFont) {
    const parsed = parseCssFont(cssFont);
    const { key: fkey, face } = resolveTypeface(parsed);
    const sz = Math.max(0.5, parsed.size);
    const cacheKey = `${fkey}|${sz}`;
    let font = fontCache.get(cacheKey);
    if (!font) {
      font = new CK.Font(face, sz);
      font.setSubpixel(true);
      font.setLinearMetrics(true);
      if (fontCache.size > 512) {
        for (const f of fontCache.values()) try { f.delete(); } catch { /* ignore */ }
        fontCache.clear();
      }
      fontCache.set(cacheKey, font);
    }
    return font;
  }

  function clearFontCache() {
    for (const f of fontCache.values()) try { f.delete(); } catch { /* ignore */ }
    fontCache.clear();
  }

  // ---- FontFace & FontFaceSet (matches text-metrics.mjs and app.mjs) ----
  class CanvasKitFontFace {
    constructor(family, source, descriptors = {}) {
      this.family = String(family).replace(/^["']|["']$/g, '');
      this.weight = descriptors.weight ?? 'normal';
      this.style = descriptors.style ?? 'normal';
      this.status = 'unloaded';
      this._typeface = null;
      this._error = null;
      try {
        let ab;
        if (source instanceof ArrayBuffer) ab = source;
        else if (ArrayBuffer.isView(source)) ab = source.buffer.slice(source.byteOffset, source.byteOffset + source.byteLength);
        else throw new Error('FontFace source must be an ArrayBuffer or typed array');
        const tf = CK.Typeface.MakeFreeTypeFaceFromData(ab);
        if (!tf) {
          this.status = 'error';
          this._error = new Error('FreeType could not parse font data');
        } else {
          this._typeface = tf;
          this.status = 'loaded';
        }
      } catch (err) {
        this.status = 'error';
        this._error = err;
      }
    }
    load() {
      if (this.status === 'error') return Promise.reject(this._error ?? new Error('FontFace failed to load'));
      return Promise.resolve(this);
    }
    _dispose() {
      if (this._typeface) { try { this._typeface.delete(); } catch { /* ignore */ } this._typeface = null; }
    }
  }

  class CanvasKitFontFaceSet {
    constructor() { this._faces = new Set(); }
    add(face) {
      if (face && face._typeface) {
        this._faces.add(face);
        customTypefaces.set(face.family, face._typeface);
        clearFontCache();
      }
      return this;
    }
    delete(face) {
      if (!this._faces.delete(face)) return false;
      if (customTypefaces.get(face.family) === face._typeface) {
        customTypefaces.delete(face.family);
        clearFontCache();
      }
      face._dispose?.();
      return true;
    }
    clear() {
      for (const f of this._faces) f._dispose?.();
      this._faces.clear();
      customTypefaces.clear();
      clearFontCache();
    }
    has(face) { return this._faces.has(face); }
    get size() { return this._faces.size; }
    [Symbol.iterator]() { return this._faces[Symbol.iterator](); }
  }

  const fontSet = new CanvasKitFontFaceSet();

  // ---- Path2D (SVG path strings via Skia MakeFromSVGString, used by sf-symbols.mjs) ----
  const path2dFinalizer = new FinalizationRegistry((skPath) => { try { skPath.delete(); } catch { /* ignore */ } });
  class CanvasKitPath2D {
    constructor(arg) {
      this[CK_PATH2D] = true;
      if (typeof arg === 'string') {
        this._skPath = CK.Path.MakeFromSVGString(arg) ?? new CK.PathBuilder().detachAndDelete();
      } else if (arg && arg[CK_PATH2D] && arg._skPath) {
        this._skPath = arg._skPath.copy();
      } else {
        this._skPath = new CK.PathBuilder().detachAndDelete();
      }
      path2dFinalizer.register(this, this._skPath, this);
    }
    dispose() {
      path2dFinalizer.unregister(this);
      if (this._skPath) { try { this._skPath.delete(); } catch { /* ignore */ } this._skPath = null; }
    }
  }

  // ---- BlendMode lookup ----
  const BLEND_MODES = {
    'source-over': CK.BlendMode.SrcOver,
    'source-in': CK.BlendMode.SrcIn,
    'source-out': CK.BlendMode.SrcOut,
    'source-atop': CK.BlendMode.SrcATop,
    'destination-over': CK.BlendMode.DstOver,
    'destination-in': CK.BlendMode.DstIn,
    'destination-out': CK.BlendMode.DstOut,
    'destination-atop': CK.BlendMode.DstATop,
    'lighter': CK.BlendMode.Plus,
    'copy': CK.BlendMode.Src,
    'xor': CK.BlendMode.Xor,
    'clear': CK.BlendMode.Clear,
    'multiply': CK.BlendMode.Multiply,
    'screen': CK.BlendMode.Screen,
    'overlay': CK.BlendMode.Overlay,
    'darken': CK.BlendMode.Darken,
    'lighten': CK.BlendMode.Lighten,
    'color-dodge': CK.BlendMode.ColorDodge,
    'color-burn': CK.BlendMode.ColorBurn,
    'hard-light': CK.BlendMode.HardLight,
    'soft-light': CK.BlendMode.SoftLight,
    'difference': CK.BlendMode.Difference,
    'exclusion': CK.BlendMode.Exclusion,
    'hue': CK.BlendMode.Hue,
    'saturation': CK.BlendMode.Saturation,
    'color': CK.BlendMode.Color,
    'luminosity': CK.BlendMode.Luminosity,
  };

  const LINE_CAPS = { butt: CK.StrokeCap.Butt, round: CK.StrokeCap.Round, square: CK.StrokeCap.Square };
  const LINE_JOINS = { miter: CK.StrokeJoin.Miter, round: CK.StrokeJoin.Round, bevel: CK.StrokeJoin.Bevel };

  const defaultState = () => ({
    ctm: [...IDENTITY],
    skiaM: [...IDENTITY],
    singular: false,
    fillStyle: '#000000',
    strokeStyle: '#000000',
    globalAlpha: 1,
    globalCompositeOperation: 'source-over',
    lineWidth: 1,
    lineCap: 'butt',
    lineJoin: 'miter',
    miterLimit: 10,
    lineDash: [],
    lineDashOffset: 0,
    font: '10px sans-serif',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    letterSpacing: '0px',
    filter: 'none',
    shadowColor: 'rgba(0, 0, 0, 0)',
    shadowBlur: 0,
    shadowOffsetX: 0,
    shadowOffsetY: 0,
    imageSmoothingEnabled: true,
    imageSmoothingQuality: 'low',
  });

  // ---- CanvasKitContext2D ----
  class CanvasKitContext2D {
    constructor(canvas) {
      this.canvas = canvas;
      this._st = defaultState();
      this._stack = [];
      this._pb = null;
      this._hasPoint = false;
      this._curX = 0;
      this._curY = 0;
    }

    _reset() {
      this._st = defaultState();
      this._stack.length = 0;
      if (this._pb) { try { this._pb.delete(); } catch { /* ignore */ } this._pb = null; }
      this._hasPoint = false;
    }

    _skCanvas() {
      const s = this.canvas._ensureSurface();
      return s ? s.getCanvas() : null;
    }

    _syncMatrix(cv) {
      if (!cv || this._st.singular) return false;
      const ctm = this._st.ctm, sm = this._st.skiaM;
      if (ctm[0] === sm[0] && ctm[1] === sm[1] && ctm[2] === sm[2] && ctm[3] === sm[3] && ctm[4] === sm[4] && ctm[5] === sm[5]) return true;
      const delta = matMul(matInv(sm), ctm);
      cv.concat(toSkia3x3(delta));
      this._st.skiaM = [...ctm];
      return true;
    }

    // ---- style getters/setters ----
    get fillStyle() { return this._st.fillStyle; }
    set fillStyle(v) { if (typeof v === 'string' || v?.[CK_GRADIENT]) this._st.fillStyle = v; }
    get strokeStyle() { return this._st.strokeStyle; }
    set strokeStyle(v) { if (typeof v === 'string' || v?.[CK_GRADIENT]) this._st.strokeStyle = v; }
    get globalAlpha() { return this._st.globalAlpha; }
    set globalAlpha(v) { const n = Number(v); if (Number.isFinite(n) && n >= 0 && n <= 1) this._st.globalAlpha = n; }
    get globalCompositeOperation() { return this._st.globalCompositeOperation; }
    set globalCompositeOperation(v) { if (v in BLEND_MODES) this._st.globalCompositeOperation = v; }
    get lineWidth() { return this._st.lineWidth; }
    set lineWidth(v) { const n = Number(v); if (Number.isFinite(n) && n > 0) this._st.lineWidth = n; }
    get lineCap() { return this._st.lineCap; }
    set lineCap(v) { if (v in LINE_CAPS) this._st.lineCap = v; }
    get lineJoin() { return this._st.lineJoin; }
    set lineJoin(v) { if (v in LINE_JOINS) this._st.lineJoin = v; }
    get miterLimit() { return this._st.miterLimit; }
    set miterLimit(v) { const n = Number(v); if (Number.isFinite(n) && n > 0) this._st.miterLimit = n; }
    get lineDashOffset() { return this._st.lineDashOffset; }
    set lineDashOffset(v) { const n = Number(v); if (Number.isFinite(n)) this._st.lineDashOffset = n; }
    get font() { return this._st.font; }
    set font(v) { if (typeof v === 'string' && v.trim()) this._st.font = v; }
    get textAlign() { return this._st.textAlign; }
    set textAlign(v) { this._st.textAlign = v; }
    get textBaseline() { return this._st.textBaseline; }
    set textBaseline(v) { this._st.textBaseline = v; }
    get letterSpacing() { return this._st.letterSpacing; }
    set letterSpacing(v) { this._st.letterSpacing = String(v ?? '0px'); }
    get filter() { return this._st.filter; }
    set filter(v) { this._st.filter = String(v ?? 'none'); }
    get shadowColor() { return this._st.shadowColor; }
    set shadowColor(v) { if (typeof v === 'string') this._st.shadowColor = v; }
    get shadowBlur() { return this._st.shadowBlur; }
    set shadowBlur(v) { const n = Number(v); if (Number.isFinite(n) && n >= 0) this._st.shadowBlur = n; }
    get shadowOffsetX() { return this._st.shadowOffsetX; }
    set shadowOffsetX(v) { const n = Number(v); if (Number.isFinite(n)) this._st.shadowOffsetX = n; }
    get shadowOffsetY() { return this._st.shadowOffsetY; }
    set shadowOffsetY(v) { const n = Number(v); if (Number.isFinite(n)) this._st.shadowOffsetY = n; }
    get imageSmoothingEnabled() { return this._st.imageSmoothingEnabled; }
    set imageSmoothingEnabled(v) { this._st.imageSmoothingEnabled = Boolean(v); }
    get imageSmoothingQuality() { return this._st.imageSmoothingQuality; }
    set imageSmoothingQuality(v) { this._st.imageSmoothingQuality = v; }

    setLineDash(segments) {
      if (!Array.isArray(segments)) return;
      const clean = segments.map(Number);
      if (clean.some((v) => !Number.isFinite(v) || v < 0)) return;
      this._st.lineDash = clean.length % 2 === 1 ? [...clean, ...clean] : clean;
    }
    getLineDash() { return [...this._st.lineDash]; }

    // ---- state stack & transforms ----
    save() {
      const cv = this._skCanvas();
      if (cv) {
        this._syncMatrix(cv);
        cv.save();
      }
      this._stack.push({
        ...this._st,
        ctm: [...this._st.ctm],
        skiaM: [...this._st.skiaM],
        lineDash: [...this._st.lineDash],
      });
    }
    restore() {
      if (!this._stack.length) return;
      this._st = this._stack.pop();
      const cv = this.canvas._surface ? this.canvas._surface.getCanvas() : null;
      if (cv) cv.restore();
    }
    getTransform() { return makeDomMatrix(this._st.ctm); }
    setTransform(a, b, c, d, e, f) {
      let next;
      if (a && typeof a === 'object') {
        next = [Number(a.a ?? 1), Number(a.b ?? 0), Number(a.c ?? 0), Number(a.d ?? 1), Number(a.e ?? 0), Number(a.f ?? 0)];
      } else if (a === undefined) {
        next = [...IDENTITY];
      } else {
        next = [Number(a), Number(b), Number(c), Number(d), Number(e), Number(f)];
      }
      if (next.some((v) => !Number.isFinite(v))) return;
      this._st.ctm = next;
      this._st.singular = Math.abs(matDet(next)) < 1e-18;
    }
    resetTransform() { this.setTransform(1, 0, 0, 1, 0, 0); }
    transform(a, b, c, d, e, f) {
      const step = [Number(a), Number(b), Number(c), Number(d), Number(e), Number(f)];
      if (step.some((v) => !Number.isFinite(v))) return;
      this._st.ctm = matMul(this._st.ctm, step);
      this._st.singular = Math.abs(matDet(this._st.ctm)) < 1e-18;
    }
    translate(x, y) { this.transform(1, 0, 0, 1, x, y); }
    scale(x, y) { this.transform(x, 0, 0, y, 0, 0); }
    rotate(angle) { const c = Math.cos(angle), s = Math.sin(angle); this.transform(c, s, -s, c, 0, 0); }

    // ---- gradients ----
    createLinearGradient(x0, y0, x1, y1) { return new CanvasKitGradient('linear', { x0, y0, x1, y1 }); }
    createRadialGradient(x0, y0, r0, x1, y1, r1) { return new CanvasKitGradient('radial', { x0, y0, r0, x1, y1, r1 }); }
    createConicGradient(angle, x, y) { return new CanvasKitGradient('conic', { angle, x, y }); }

    // ---- path construction ----
    _ensurePath() {
      if (!this._pb) this._pb = new CK.PathBuilder();
      return this._pb;
    }
    beginPath() {
      if (this._pb) this._pb.reset();
      else this._pb = new CK.PathBuilder();
      this._hasPoint = false;
    }
    moveTo(x, y) { this._ensurePath().moveTo(x, y); this._hasPoint = true; this._curX = x; this._curY = y; }
    lineTo(x, y) {
      const pb = this._ensurePath();
      if (!this._hasPoint) pb.moveTo(x, y); else pb.lineTo(x, y);
      this._hasPoint = true; this._curX = x; this._curY = y;
    }
    quadraticCurveTo(cpx, cpy, x, y) {
      const pb = this._ensurePath();
      if (!this._hasPoint) pb.moveTo(cpx, cpy);
      pb.quadTo(cpx, cpy, x, y);
      this._hasPoint = true; this._curX = x; this._curY = y;
    }
    bezierCurveTo(cp1x, cp1y, cp2x, cp2y, x, y) {
      const pb = this._ensurePath();
      if (!this._hasPoint) pb.moveTo(cp1x, cp1y);
      pb.cubicTo(cp1x, cp1y, cp2x, cp2y, x, y);
      this._hasPoint = true; this._curX = x; this._curY = y;
    }
    closePath() { if (this._pb) this._pb.close(); }
    rect(x, y, w, h) {
      const pb = this._ensurePath();
      const l = w >= 0 ? x : x + w, r = w >= 0 ? x + w : x;
      const t = h >= 0 ? y : y + h, b = h >= 0 ? y + h : y;
      pb.addRect(CK.LTRBRect(l, t, r, b));
      this._hasPoint = true; this._curX = x; this._curY = y;
    }
    roundRect(x, y, w, h, radii = 0) {
      const pb = this._ensurePath();
      const l = w >= 0 ? x : x + w, r = w >= 0 ? x + w : x;
      const t = h >= 0 ? y : y + h, b = h >= 0 ? y + h : y;
      const aw = r - l, ah = b - t;
      const norm = (val) => {
        if (typeof val === 'number') { const n = Math.max(0, val); return [n, n]; }
        if (val && typeof val === 'object') return [Math.max(0, Number(val.x) || 0), Math.max(0, Number(val.y) || 0)];
        return [0, 0];
      };
      let r0, r1, r2, r3;
      if (Array.isArray(radii)) {
        if (radii.length === 1) r0 = r1 = r2 = r3 = norm(radii[0]);
        else if (radii.length === 2) { r0 = r2 = norm(radii[0]); r1 = r3 = norm(radii[1]); }
        else if (radii.length === 3) { r0 = norm(radii[0]); r1 = r3 = norm(radii[1]); r2 = norm(radii[2]); }
        else { r0 = norm(radii[0]); r1 = norm(radii[1]); r2 = norm(radii[2]); r3 = norm(radii[3]); }
      } else {
        r0 = r1 = r2 = r3 = norm(radii);
      }
      // Scale corner radii proportionally if they exceed side lengths (Canvas2D spec)
      const f = Math.min(1,
        (r0[0] + r1[0]) > 0 ? aw / (r0[0] + r1[0]) : 1,
        (r2[0] + r3[0]) > 0 ? aw / (r2[0] + r3[0]) : 1,
        (r0[1] + r3[1]) > 0 ? ah / (r0[1] + r3[1]) : 1,
        (r1[1] + r2[1]) > 0 ? ah / (r1[1] + r2[1]) : 1);
      pb.addRRect(Float32Array.of(
        l, t, r, b,
        r0[0] * f, r0[1] * f,
        r1[0] * f, r1[1] * f,
        r2[0] * f, r2[1] * f,
        r3[0] * f, r3[1] * f,
      ));
      this._hasPoint = true; this._curX = l; this._curY = t;
    }
    arc(cx, cy, radius, startAngle, endAngle, ccw = false) {
      const pb = this._ensurePath();
      if (radius < 0) return;
      const sx = cx + radius * Math.cos(startAngle), sy = cy + radius * Math.sin(startAngle);
      if (this._hasPoint) pb.lineTo(sx, sy); else pb.moveTo(sx, sy);
      let sweep = endAngle - startAngle;
      if (ccw) {
        if (sweep <= -2 * Math.PI) sweep = -2 * Math.PI;
        else { while (sweep > 0) sweep -= 2 * Math.PI; }
      } else {
        if (sweep >= 2 * Math.PI) sweep = 2 * Math.PI;
        else { while (sweep < 0) sweep += 2 * Math.PI; }
      }
      if (Math.abs(sweep) >= 2 * Math.PI - 1e-6) {
        const half = sweep / 2;
        pb.arcToOval(CK.LTRBRect(cx - radius, cy - radius, cx + radius, cy + radius), startAngle * 180 / Math.PI, half * 180 / Math.PI, false);
        pb.arcToOval(CK.LTRBRect(cx - radius, cy - radius, cx + radius, cy + radius), (startAngle + half) * 180 / Math.PI, half * 180 / Math.PI, false);
      } else if (Math.abs(sweep) > 1e-9) {
        pb.arcToOval(CK.LTRBRect(cx - radius, cy - radius, cx + radius, cy + radius), startAngle * 180 / Math.PI, sweep * 180 / Math.PI, false);
      }
      this._hasPoint = true;
      this._curX = cx + radius * Math.cos(endAngle);
      this._curY = cy + radius * Math.sin(endAngle);
    }
    ellipse(cx, cy, rx, ry, rotation = 0, startAngle = 0, endAngle = 2 * Math.PI, ccw = false) {
      const pb = this._ensurePath();
      if (rx < 0 || ry < 0) return;
      const full = Math.abs(endAngle - startAngle) >= 2 * Math.PI - 1e-6;
      if (full && rotation === 0) {
        pb.addOval(CK.LTRBRect(cx - rx, cy - ry, cx + rx, cy + ry), Boolean(ccw));
        this._hasPoint = true; this._curX = cx + rx; this._curY = cy;
        return;
      }
      let sweep = endAngle - startAngle;
      if (ccw) { if (sweep <= -2 * Math.PI) sweep = -2 * Math.PI; else while (sweep > 0) sweep -= 2 * Math.PI; }
      else { if (sweep >= 2 * Math.PI) sweep = 2 * Math.PI; else while (sweep < 0) sweep += 2 * Math.PI; }
      const segs = Math.max(1, Math.ceil(Math.abs(sweep) / (Math.PI / 2)));
      const dTheta = sweep / segs;
      const k = (4 / 3) * Math.tan(dTheta / 4);
      const cosR = Math.cos(rotation), sinR = Math.sin(rotation);
      const pt = (lx, ly) => [cx + lx * cosR - ly * sinR, cy + lx * sinR + ly * cosR];
      const [sx, sy] = pt(rx * Math.cos(startAngle), ry * Math.sin(startAngle));
      if (this._hasPoint) pb.lineTo(sx, sy); else pb.moveTo(sx, sy);
      let t = startAngle;
      for (let i = 0; i < segs; i++, t += dTheta) {
        const c0 = Math.cos(t), s0 = Math.sin(t), c1 = Math.cos(t + dTheta), s1 = Math.sin(t + dTheta);
        const [cp1x, cp1y] = pt(rx * (c0 - k * s0), ry * (s0 + k * c0));
        const [cp2x, cp2y] = pt(rx * (c1 + k * s1), ry * (s1 - k * c1));
        const [ex, ey] = pt(rx * c1, ry * s1);
        pb.cubicTo(cp1x, cp1y, cp2x, cp2y, ex, ey);
      }
      this._hasPoint = true;
    }

    // ---- paint builder (caller must call dispose()) ----
    _makePaint(style, isStroke = false, { useStyle = true } = {}) {
      const paint = new CK.Paint();
      const disposables = [paint];
      paint.setAntiAlias(true);
      paint.setStyle(isStroke ? CK.PaintStyle.Stroke : CK.PaintStyle.Fill);
      paint.setBlendMode(BLEND_MODES[this._st.globalCompositeOperation] ?? CK.BlendMode.SrcOver);

      if (useStyle) {
        if (style?.[CK_GRADIENT]) {
          const shader = style.toShader(CK);
          if (shader) { paint.setShader(shader); disposables.push(shader); }
          paint.setAlphaf(this._st.globalAlpha);
        } else {
          const [r, g, b, a] = parseCssColor(style);
          paint.setColor(CK.Color4f(r, g, b, a * this._st.globalAlpha));
        }
      } else {
        paint.setAlphaf(this._st.globalAlpha);
      }

      if (isStroke) {
        paint.setStrokeWidth(this._st.lineWidth);
        paint.setStrokeCap(LINE_CAPS[this._st.lineCap] ?? CK.StrokeCap.Butt);
        paint.setStrokeJoin(LINE_JOINS[this._st.lineJoin] ?? CK.StrokeJoin.Miter);
        paint.setStrokeMiter(this._st.miterLimit);
        if (this._st.lineDash.length >= 2) {
          const pe = CK.PathEffect.MakeDash(this._st.lineDash, this._st.lineDashOffset);
          if (pe) { paint.setPathEffect(pe); disposables.push(pe); }
        }
      }

      // CSS filter (blur) & Canvas shadow
      let filter = null;
      if (this._st.filter && this._st.filter !== 'none') {
        const bm = /blur\(\s*([\d.]+)px\s*\)/i.exec(this._st.filter);
        if (bm) {
          const sigma = parseFloat(bm[1]);
          if (Number.isFinite(sigma) && sigma > 0) {
            filter = CK.ImageFilter.MakeBlur(sigma, sigma, CK.TileMode.Decal, null);
            if (filter) disposables.push(filter);
          }
        }
      }
      const sc = parseCssColor(this._st.shadowColor);
      if (sc[3] > 0 && (this._st.shadowBlur > 0 || this._st.shadowOffsetX !== 0 || this._st.shadowOffsetY !== 0)) {
        const sigma = this._st.shadowBlur / 2;
        const ds = CK.ImageFilter.MakeDropShadow(
          this._st.shadowOffsetX, this._st.shadowOffsetY, sigma, sigma,
          CK.Color4f(sc[0], sc[1], sc[2], sc[3] * this._st.globalAlpha),
          filter,
        );
        if (ds) { filter = ds; disposables.push(ds); }
      }
      if (filter) paint.setImageFilter(filter);

      return {
        paint,
        dispose() { for (let i = disposables.length - 1; i >= 0; i--) try { disposables[i].delete(); } catch { /* ignore */ } },
      };
    }

    // ---- drawing & clipping ----
    clip(a = 'nonzero', b = 'nonzero') {
      const cv = this._skCanvas();
      if (!cv || !this._syncMatrix(cv)) return;
      if (a?.[CK_PATH2D]) {
        if (!a._skPath) return;
        const p = a._skPath.copy();
        p.setFillType(b === 'evenodd' ? CK.FillType.EvenOdd : CK.FillType.Winding);
        try { cv.clipPath(p, CK.ClipOp.Intersect, true); }
        finally { p.delete(); }
        return;
      }
      if (!this._pb) return;
      this._pb.setFillType(a === 'evenodd' ? CK.FillType.EvenOdd : CK.FillType.Winding);
      const path = this._pb.snapshot();
      try { cv.clipPath(path, CK.ClipOp.Intersect, true); }
      finally { path.delete(); }
    }
    fill(a = 'nonzero', b = 'nonzero') {
      const cv = this._skCanvas();
      if (!cv || !this._syncMatrix(cv)) return;
      if (a?.[CK_PATH2D]) {
        if (!a._skPath) return;
        const rule = b === 'evenodd' ? CK.FillType.EvenOdd : CK.FillType.Winding;
        const p = rule === CK.FillType.EvenOdd ? a._skPath.copy() : a._skPath;
        if (rule === CK.FillType.EvenOdd) p.setFillType(rule);
        const handle = this._makePaint(this._st.fillStyle, false);
        try { cv.drawPath(p, handle.paint); }
        finally { handle.dispose(); if (p !== a._skPath) p.delete(); }
        return;
      }
      if (!this._pb) return;
      this._pb.setFillType(a === 'evenodd' ? CK.FillType.EvenOdd : CK.FillType.Winding);
      const path = this._pb.snapshot();
      const handle = this._makePaint(this._st.fillStyle, false);
      try { cv.drawPath(path, handle.paint); }
      finally { path.delete(); handle.dispose(); }
    }
    stroke(a = null) {
      const cv = this._skCanvas();
      if (!cv || !this._syncMatrix(cv)) return;
      if (a?.[CK_PATH2D]) {
        if (!a._skPath) return;
        const handle = this._makePaint(this._st.strokeStyle, true);
        try { cv.drawPath(a._skPath, handle.paint); }
        finally { handle.dispose(); }
        return;
      }
      if (!this._pb) return;
      const path = this._pb.snapshot();
      const handle = this._makePaint(this._st.strokeStyle, true);
      try { cv.drawPath(path, handle.paint); }
      finally { path.delete(); handle.dispose(); }
    }
    fillRect(x, y, w, h) {
      const cv = this._skCanvas();
      if (!cv || !this._syncMatrix(cv)) return;
      const l = w >= 0 ? x : x + w, r = w >= 0 ? x + w : x;
      const t = h >= 0 ? y : y + h, b = h >= 0 ? y + h : y;
      const handle = this._makePaint(this._st.fillStyle, false);
      try { cv.drawRect(CK.LTRBRect(l, t, r, b), handle.paint); }
      finally { handle.dispose(); }
    }
    clearRect(x, y, w, h) {
      const cv = this._skCanvas();
      if (!cv || !this._syncMatrix(cv)) return;
      const l = w >= 0 ? x : x + w, r = w >= 0 ? x + w : x;
      const t = h >= 0 ? y : y + h, b = h >= 0 ? y + h : y;
      const paint = new CK.Paint();
      paint.setBlendMode(CK.BlendMode.Clear);
      paint.setColor(CK.Color4f(0, 0, 0, 0));
      try { cv.drawRect(CK.LTRBRect(l, t, r, b), paint); }
      finally { paint.delete(); }
    }

    // ---- text measurement & rendering ----
    measureText(text) {
      const str = String(text ?? '');
      const font = getFont(this._st.font);
      const m = font.getMetrics();
      const fontAscent = -m.ascent;
      const fontDescent = m.descent;
      if (!str.length) {
        return {
          width: 0,
          actualBoundingBoxLeft: 0,
          actualBoundingBoxRight: 0,
          actualBoundingBoxAscent: 0,
          actualBoundingBoxDescent: 0,
          fontBoundingBoxAscent: fontAscent,
          fontBoundingBoxDescent: fontDescent,
        };
      }
      const ids = font.getGlyphIDs(str);
      const widths = font.getGlyphWidths(ids);
      const bounds = font.getGlyphBounds(ids);
      const ls = parseFloat(this._st.letterSpacing) || 0;
      let adv = 0, minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      for (let i = 0; i < ids.length; i++) {
        const gx = adv;
        const l = bounds[i * 4], t = bounds[i * 4 + 1], r = bounds[i * 4 + 2], b = bounds[i * 4 + 3];
        if (r > l || b > t) {
          if (gx + l < minX) minX = gx + l;
          if (gx + r > maxX) maxX = gx + r;
          if (t < minY) minY = t;
          if (b > maxY) maxY = b;
        }
        adv += widths[i] + (i + 1 < ids.length ? ls : 0);
      }
      const width = adv;
      return {
        width,
        actualBoundingBoxLeft: Number.isFinite(minX) ? -minX : 0,
        actualBoundingBoxRight: Number.isFinite(maxX) ? maxX : width,
        actualBoundingBoxAscent: Number.isFinite(minY) ? -minY : 0,
        actualBoundingBoxDescent: Number.isFinite(maxY) ? maxY : 0,
        fontBoundingBoxAscent: fontAscent,
        fontBoundingBoxDescent: fontDescent,
      };
    }

    fillText(text, x, y) {
      const str = String(text ?? '');
      if (!str.length) return;
      const cv = this._skCanvas();
      if (!cv || !this._syncMatrix(cv)) return;
      const font = getFont(this._st.font);
      const m = font.getMetrics();
      const ls = parseFloat(this._st.letterSpacing) || 0;
      let dx = x, dy = y;
      if (this._st.textAlign === 'center' || this._st.textAlign === 'right' || this._st.textAlign === 'end') {
        const w = this.measureText(str).width;
        if (this._st.textAlign === 'center') dx -= w / 2;
        else dx -= w;
      }
      if (this._st.textBaseline === 'top') dy += -m.ascent;
      else if (this._st.textBaseline === 'middle') dy += (-m.ascent - m.descent) / 2;
      else if (this._st.textBaseline === 'bottom') dy -= m.descent;

      const handle = this._makePaint(this._st.fillStyle, false);
      try {
        if (ls === 0) {
          cv.drawText(str, dx, dy, handle.paint, font);
        } else {
          const ids = font.getGlyphIDs(str);
          const widths = font.getGlyphWidths(ids);
          const pos = new Float32Array(ids.length * 2);
          let cx = 0;
          for (let i = 0; i < ids.length; i++) {
            pos[i * 2] = cx;
            pos[i * 2 + 1] = 0;
            cx += widths[i] + ls;
          }
          cv.drawGlyphs(ids, pos, dx, dy, font, handle.paint);
        }
      } finally {
        handle.dispose();
      }
    }

    // ---- images & pixel transfer ----
    drawImage(source, ...args) {
      const cv = this._skCanvas();
      if (!cv || !source || !this._syncMatrix(cv)) return;
      let img = null, ownImg = false;
      if (source[CK_CANVAS]) {
        if (!source._surface || source.width === 0 || source.height === 0) return;
        img = source._surface.makeImageSnapshot();
        ownImg = true;
      } else if (source._skImage) {
        img = source._skImage;
      } else {
        return;
      }
      if (!img) return;
      const iw = img.width(), ih = img.height();
      let sx = 0, sy = 0, sw = iw, sh = ih, dx = 0, dy = 0, dw = iw, dh = ih;
      if (args.length === 2) { [dx, dy] = args; }
      else if (args.length === 4) { [dx, dy, dw, dh] = args; }
      else if (args.length >= 8) { [sx, sy, sw, sh, dx, dy, dw, dh] = args; }
      else { if (ownImg) img.delete(); return; }
      if (!(sw > 0 && sh > 0 && dw !== 0 && dh !== 0)) { if (ownImg) img.delete(); return; }

      const handle = this._makePaint(this._st.fillStyle, false, { useStyle: false });
      try {
        const srcRect = CK.LTRBRect(sx, sy, sx + sw, sy + sh);
        const dstRect = CK.LTRBRect(dx, dy, dx + dw, dy + dh);
        const filterMode = this._st.imageSmoothingEnabled ? CK.FilterMode.Linear : CK.FilterMode.Nearest;
        const mipmap = this._st.imageSmoothingEnabled && this._st.imageSmoothingQuality === 'high' ? CK.MipmapMode.Linear : CK.MipmapMode.None;
        cv.drawImageRectOptions(img, srcRect, dstRect, filterMode, mipmap, handle.paint);
      } finally {
        handle.dispose();
        if (ownImg) img.delete();
      }
    }

    getImageData(sx, sy, sw, sh) {
      const w = Math.max(0, Math.round(sw)), h = Math.max(0, Math.round(sh));
      if (!w || !h) return new CanvasKitImageData(w, h);
      const s = this.canvas._ensureSurface();
      if (!s) return new CanvasKitImageData(w, h);
      const img = s.makeImageSnapshot();
      try {
        const px = img.readPixels(Math.round(sx), Math.round(sy), {
          width: w, height: h,
          colorType: CK.ColorType.RGBA_8888,
          alphaType: CK.AlphaType.Unpremul,
          colorSpace: CK.ColorSpace.SRGB,
        });
        if (!px) return new CanvasKitImageData(w, h);
        return new CanvasKitImageData(new Uint8ClampedArray(px.buffer, px.byteOffset, px.byteLength), w, h);
      } finally {
        img.delete();
      }
    }

    putImageData(imageData, dx, dy) {
      if (!imageData || !imageData.width || !imageData.height) return;
      const cv = this._skCanvas();
      if (!cv) return;
      const bytes = new Uint8Array(imageData.data.buffer, imageData.data.byteOffset, imageData.data.byteLength);
      cv.writePixels(bytes, imageData.width, imageData.height, Math.round(dx), Math.round(dy), CK.AlphaType.Unpremul, CK.ColorType.RGBA_8888, CK.ColorSpace.SRGB);
    }
  }

  // ---- CanvasKitOffscreenCanvas ----
  class CanvasKitOffscreenCanvas {
    constructor(width = 0, height = 0) {
      this[CK_CANVAS] = true;
      this._w = Math.max(0, width >>> 0);
      this._h = Math.max(0, height >>> 0);
      this._surface = null;
      this._ctx = null;
    }
    get width() { return this._w; }
    set width(v) {
      const n = Math.max(0, v >>> 0);
      this._w = n;
      this._disposeSurface();
      this._ctx?._reset();
    }
    get height() { return this._h; }
    set height(v) {
      const n = Math.max(0, v >>> 0);
      this._h = n;
      this._disposeSurface();
      this._ctx?._reset();
    }
    _disposeSurface() {
      if (this._surface) { try { this._surface.dispose(); } catch { /* ignore */ } this._surface = null; }
    }
    _ensureSurface() {
      if (this._surface) return this._surface;
      if (this._w <= 0 || this._h <= 0) return null;
      this._surface = CK.MakeSurface(this._w, this._h);
      if (!this._surface) throw new Error(`CanvasKit could not allocate ${this._w}x${this._h} CPU surface`);
      this._surface.getCanvas().clear(CK.TRANSPARENT);
      return this._surface;
    }
    getContext(kind) {
      if (kind !== '2d') return null;
      this._ctx ??= new CanvasKitContext2D(this);
      return this._ctx;
    }
    /** Encodes the current canvas surface via CanvasKit Wasm + native Node zlib PNG, or returns raw RGBA8888 pixels for 'rgba'. */
    encode(format = 'png', quality = 90) {
      const s = this._ensureSurface();
      if (!s) return Buffer.alloc(0);
      const img = s.makeImageSnapshot();
      try {
        const norm = String(format || 'png').toLowerCase();
        if (norm === 'rgba') {
          const px = img.readPixels(0, 0, {
            width: this._w, height: this._h,
            colorType: CK.ColorType.RGBA_8888,
            alphaType: CK.AlphaType.Unpremul,
            colorSpace: CK.ColorSpace.SRGB,
          });
          if (!px) return new Uint8Array(this._w * this._h * 4);
          return new Uint8Array(px.buffer, px.byteOffset, px.byteLength);
        }
        if (norm === 'png' && typeof zlib.crc32 === 'function') {
          const px = img.readPixels(0, 0, {
            width: this._w, height: this._h,
            colorType: CK.ColorType.RGBA_8888,
            alphaType: CK.AlphaType.Unpremul,
            colorSpace: CK.ColorSpace.SRGB,
          });
          if (px) return encodePngRgba(px, this._w, this._h);
        }
        const fmt = norm === 'jpeg' || norm === 'jpg' ? CK.ImageFormat.JPEG : norm === 'webp' ? CK.ImageFormat.WEBP : CK.ImageFormat.PNG;
        const q = Math.max(1, Math.min(100, Math.round(quality <= 1 ? quality * 100 : quality)));
        const bytes = img.encodeToBytes(fmt, q);
        if (!bytes) throw Object.assign(new Error(`CanvasKit Wasm build does not include a '${norm}' encoder (use 'png')`), { status: 400, code: 'unsupported-format' });
        return Buffer.from(bytes);
      } finally {
        img.delete();
      }
    }
    dispose() {
      this._disposeSurface();
      this._ctx?._reset();
    }
  }

  /** Decodes PNG/JPEG/GIF/WebP bytes or wraps raw RGBA into a CanvasKit-backed ImageBitmap-like object. */
  function createImageBitmapFromBytes(bytes) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const img = CK.MakeImageFromEncoded(u8);
    if (!img) throw new Error('CanvasKit could not decode image bytes');
    return { width: img.width(), height: img.height(), _skImage: img, close() { try { img.delete(); } catch { /* ignore */ } } };
  }

  return {
    CK,
    faces,
    fontSet,
    OffscreenCanvas: CanvasKitOffscreenCanvas,
    ImageData: CanvasKitImageData,
    FontFace: CanvasKitFontFace,
    Path2D: CanvasKitPath2D,
    createImageBitmapFromBytes,
    installGlobals(target = globalThis) {
      target.OffscreenCanvas = CanvasKitOffscreenCanvas;
      target.ImageData = CanvasKitImageData;
      target.FontFace = CanvasKitFontFace;
      target.Path2D = CanvasKitPath2D;
      if (target.self) target.self.fonts = fontSet;
      else target.fonts = fontSet;
      return fontSet;
    },
    dispose() {
      fontSet.clear();
      clearFontCache();
    },
  };
}
