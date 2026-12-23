// Text measurement supplied to the SwiftUI module (the `swiftui_host` import module, see
// OpenSwiftUICore/View/Text/Font/WASIFont.swift). Swift breaks lines; the embedder only
// answers "how wide is this run in this font" and "what are this font's metrics".
//
// A font spec is "<css weight> <normal|italic> <point size> <family>", family one of
// system, system-serif, system-rounded, system-monospaced, custom:<name>.

// The fixed font stacks used in the browser, by family token. The same stacks are used to
// measure and to paint (canvas-painter.mjs), so the painted runs have the measured widths.
export const FONT_STACKS = {
  system: 'system-ui, -apple-system, "Helvetica Neue", Arial, sans-serif',
  'system-serif': 'ui-serif, "New York", Georgia, "Times New Roman", serif',
  'system-rounded': 'ui-rounded, "SF Pro Rounded", system-ui, sans-serif',
  'system-monospaced': 'ui-monospace, "SF Mono", Menlo, Consolas, monospace',
};

// Fonts an app registered at run time (CoreText's font manager, UIKit's UIAppFonts): each name the app may use for one
// (its PostScript, full and family names) -> { family: the CSS family the lab loaded its bytes under (null when the
// browser could not load them: the system stack is used), metrics: its vertical metrics per em, from its own tables }.
// The Worker that measures and the page that paints each keep their own (one per realm), filled by registerFontAlias.
const customFonts = new Map();
export function registerFontAlias(names, family, metrics) {
  cssCache.clear();
  for (const n of names) if (n && !customFonts.has(n)) customFonts.set(n, { family, metrics });
}
export function unregisterFontAlias(names) { cssCache.clear(); for (const n of names) customFonts.delete(n); }
export function clearFontAliases() { cssCache.clear(); customFonts.clear(); }
export function customFont(name) { return customFonts.get(name) ?? null; }
// the vertical metrics of a registered font at a spec's size, or null (desc: the font manager's description, in font units)
export function perEmMetrics(desc) {
  const u = desc.unitsPerEm || 1000;
  return { ascent: desc.ascent / u, descent: -desc.descent / u, leading: desc.leading / u, capHeight: desc.capHeight / u };
}
function customMetrics(spec) {
  const f = parseSpec(spec);
  if (!f.family.startsWith('custom:')) return null;
  const c = customFonts.get(f.family.slice(7));
  if (!c?.metrics) return null;
  const m = c.metrics;
  return { ascent: m.ascent * f.size, descent: m.descent * f.size, leading: m.leading * f.size, capHeight: m.capHeight * f.size };
}
let labFamilies = 0;

export function parseSpec(spec) {
  const [weight, style, size, ...rest] = spec.split(' ');
  return { weight: Number(weight), italic: style === 'italic', size: Number(size), family: rest.join(' ') };
}

// The CSS font shorthand of a spec, sizes in CSS px (1 point = 1 px at scale 1).
const cssCache = new Map();
export function fontCSS(spec) {
  let cached = cssCache.get(spec);
  if (cached !== undefined) return cached;
  const f = parseSpec(spec);
  const custom = f.family.startsWith('custom:') ? customFonts.get(f.family.slice(7)) : null;
  const stack = custom
    ? (custom.family ? `"${custom.family}", ${FONT_STACKS.system}` : FONT_STACKS.system)
    : f.family.startsWith('custom:')
    ? `"${f.family.slice(7).replace(/"/g, '')}", ${FONT_STACKS.system}`
    : FONT_STACKS[f.family] ?? FONT_STACKS.system;
  cached = `${f.italic ? 'italic' : 'normal'} ${f.weight} ${f.size}px ${stack}`;
  if (cssCache.size > 512) cssCache.clear();
  cssCache.set(spec, cached);
  return cached;
}

// Deterministic metrics for tests: every grapheme cluster advances 0.5 x size (0.6 x size
// at weight 600 and above); ascent 0.8 x size, descent 0.2 x size, no leading, cap height
// 0.7 x size. Layout expectations follow exactly from these numbers. A font registered at run
// time keeps its own vertical metrics; its glyphs are not loaded (registerFont answers
// 'unavailable'), so its widths are the same estimate.
export const fakeTextMetrics = {
  name: 'fake (0.5em advance per character, 0.6em at weight >= 600)',
  measure(spec, text) {
    const f = parseSpec(spec);
    const count = [...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(text)].length;
    return count * f.size * (f.weight >= 600 ? 0.6 : 0.5);
  },
  metrics(spec) {
    const own = customMetrics(spec); if (own) return own;
    const { size } = parseSpec(spec);
    return { ascent: 0.8 * size, descent: 0.2 * size, leading: 0, capHeight: 0.7 * size };
  },
  registerFont(desc) {
    registerFontAlias([desc.postscript, desc.full, desc.family], null, perEmMetrics(desc));
    return { status: 'unavailable', error: 'the deterministic metrics load no glyphs' };
  },
  unregisterFont(names) { unregisterFontAlias(names); },
};

// Metrics from a 2D canvas measureText (OffscreenCanvas when available; no DOM needed, so
// it also works in a Worker).
export function canvasTextMetrics() {
  const canvas = typeof OffscreenCanvas !== 'undefined'
    ? new OffscreenCanvas(1, 1)
    : document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  const setFont = (spec) => {
    const css = fontCSS(spec);
    if (ctx.font !== css) ctx.font = css;
  };
  // the font set measureText resolves families in: the Worker's (self.fonts) or the document's
  const fontSet = typeof self !== 'undefined' && self.fonts ? self.fonts : typeof document !== 'undefined' ? document.fonts : null;
  const ownFaces = new Set();
  const widthCache = new Map();
  const metricsCache = new Map();
  let lastSpec = null;
  const setFontFast = (spec) => {
    if (spec === lastSpec) return;
    lastSpec = spec;
    const css = fontCSS(spec);
    if (ctx.font !== css) ctx.font = css;
  };
  return {
    name: 'canvas measureText',
    measure(spec, text) {
      if (text.length <= 256) {
        const key = `${spec}\0${text}`;
        const hit = widthCache.get(key);
        if (hit !== undefined) return hit;
        setFontFast(spec);
        const w = ctx.measureText(text).width;
        if (widthCache.size >= 4096) widthCache.clear();
        widthCache.set(key, w);
        return w;
      }
      setFontFast(spec);
      return ctx.measureText(text).width;
    },
    // A font an app registered (desc: { postscript, full, family, unitsPerEm, ascent, descent, leading, capHeight }
    // in font units; bytes: the font file): loaded from the bytes as a FontFace under a family of the lab's own and
    // added to the font set, so text in it is measured (and, by the page, drawn) with its glyphs. Answers
    // { status: 'loaded' | 'loading' | 'error' | 'unavailable', family, error, face }. The vertical metrics are the
    // font's own in every case; when the browser refuses the bytes the glyphs fall back to the system stack.
    registerFont(desc, bytes) {
      widthCache.clear(); metricsCache.clear(); lastSpec = null;
      const names = [desc.postscript, desc.full, desc.family], metrics = perEmMetrics(desc);
      if (!fontSet || typeof FontFace === 'undefined') { registerFontAlias(names, null, metrics); return { status: 'unavailable', error: 'this context has no FontFace or font set' }; }
      const family = `lab-font-${++labFamilies}`;
      let face;
      try { face = new FontFace(family, bytes, { weight: '1 1000', style: 'normal' }); } catch (error) { registerFontAlias(names, null, metrics); return { status: 'error', error: String(error?.message ?? error) }; }
      if (face.status === 'error') { registerFontAlias(names, null, metrics); return { status: 'error', error: 'the browser refused the font data', family }; }
      fontSet.add(face); ownFaces.add(face); registerFontAlias(names, family, metrics);
      const handle = { family, face, error: null, get status() { return face.status === 'error' ? 'error' : face.status === 'loaded' ? 'loaded' : 'loading'; } };
      face.load().then(
        () => { widthCache.clear(); metricsCache.clear(); lastSpec = null; },
        (error) => { handle.error = String(error?.message ?? error); fontSet.delete(face); unregisterFontAlias(names); registerFontAlias(names, null, metrics); }
      );
      return handle;
    },
    unregisterFont(names) {
      widthCache.clear(); metricsCache.clear(); lastSpec = null;
      const f = customFonts.get(names[0]);
      if (f?.family) for (const face of ownFaces) if (face.family === f.family || face.family === `"${f.family}"`) { fontSet.delete(face); ownFaces.delete(face); }
      unregisterFontAlias(names);
    },
    // a new run: the fonts the previous one registered are gone (keep system font width/metrics caches across runs when no custom font was registered)
    resetFonts() {
      if (ownFaces.size > 0 || customFonts.size > 0) {
        widthCache.clear(); metricsCache.clear(); lastSpec = null;
        for (const face of ownFaces) fontSet?.delete(face);
        ownFaces.clear(); clearFontAliases();
      }
    },
    metrics(spec) {
      const own = customMetrics(spec); if (own) return own;
      const hit = metricsCache.get(spec);
      if (hit !== undefined) return hit;
      setFontFast(spec);
      const m = ctx.measureText('Hg');
      const h = ctx.measureText('H');
      const res = {
        ascent: m.fontBoundingBoxAscent,
        descent: m.fontBoundingBoxDescent,
        leading: 0, // a canvas does not report a line gap
        capHeight: h.actualBoundingBoxAscent,
      };
      if (metricsCache.size >= 512) metricsCache.clear();
      metricsCache.set(spec, res);
      return res;
    },
  };
}

// The `swiftui_host` import object for a wasm instance whose memory `getMemory()` returns.
export function hostImports(textMetrics, getMemory) {
  const decoder = new TextDecoder();
  const str = (ptr, len) => decoder.decode(new Uint8Array(getMemory().buffer, ptr, len));
  return {
    measure_text(specPtr, specLen, textPtr, textLen) {
      return textMetrics.measure(str(specPtr, specLen), str(textPtr, textLen));
    },
    font_metrics(specPtr, specLen, out) {
      const m = textMetrics.metrics(str(specPtr, specLen));
      const view = new DataView(getMemory().buffer, out, 32);
      [m.ascent, m.descent, m.leading, m.capHeight].forEach((v, i) => view.setFloat64(8 * i, v, true));
    },
  };
}
