// Paints the op stream of one SwiftUI frame (see _WebCanvasHost.render and
// OpenSwiftUICore/Render/DisplayList/WebCanvasOpWalker.swift) on a 2D canvas.
// Coordinates are points; `scale` is device pixels per point. This is the only module of
// the boundary that touches a canvas.
//
// Ops, in paint order:
//   save | restore                           ctx.save() / ctx.restore()
//   clip   {d, rule?}                        absolute-coordinate path, ctx.clip(rule)
//   layer  {alpha, blend?, filters?, shadow?, mask?, maskInverse?} ... endLayer
//                                            an offscreen composite: what is painted between
//                                            layer and endLayer is drawn on its own canvas, then
//                                            filtered (innermost first), shadowed, blended and
//                                            drawn with `alpha`. With `mask` the ops after
//                                            {kind:'mask'} paint the mask (its alpha).
//   leaves image | symbolPlaceholder (image-painter.mjs) | rect | ellipse | roundedRect (x y w h [scale] [transform] [d]) | path {d} |
//          stroke {d, stroke:{w cap join miter dash phase}} | text
//          paint: rgba [r g b a] (sRGB 0...1) or paint {t: linear | radial | radial2 | elliptical | conic}
//            linear {p0, p1, stops, extend?}; radial {c, r0, r1, stops, extend?} (one center);
//            radial2 {c0, r0, c1, r1, stops, extend?} (two circles, PDF / CGContextDrawRadialGradient's shading:
//            each point takes the largest t whose circle passes through it); elliptical {c, w, h, r0, r1, stops};
//            conic {c, angle, stops}. stops: [[location, r, g, b, a], ...]. extend: [before, after] (default
//            [true, true]): false leaves that side of the gradient unpainted (CG's drawing options without
//            kCGGradientDrawsBeforeStartLocation / AfterEndLocation).
//          text: optional letterSpacing (points added after each character: kerning and tracking)
//          optional: transform [a b c d e f], rule 'evenodd', blend (CGBlendMode raw),
//            aa: false (anti-aliasing off: painted anti-aliased and reported "aliased fill drawn anti-aliased")
//   bitmap {x, y, w, h, id, transform?, quality?}
//          pixels made at run time (a CGImage of a bitmap context), supplied by the host once per id with
//          setBitmapPixels(id, {width, height, bytesPerRow?, data}) (premultiplied BGRA rows, as CoreGraphics'
//          kCGImageAlphaPremultipliedFirst | kCGBitmapByteOrder32Little), drawn into x y w h (points).
//          quality: 'none' | 'low' | 'medium' | 'high' (CGInterpolationQuality; default 'low'). When the frame
//          draws it at other than one bitmap pixel per device pixel (or rotated / skewed), the canvas's
//          smoothing is not CoreGraphics' interpolation: reported "image scaled by the canvas". An id with no
//          pixels supplied is reported "bitmap <id> (pixels not supplied)".
//   layer shadow {dx, dy, r, rgba}: r is the Gaussian's standard deviation in points (canvas shadowBlur = 2 r
//          scale, its definition of the blur). CoreGraphics' shadow blur b is a Gaussian of standard deviation
//          b / 2 in device pixels, so a CG recording sends r = b / (2 scale); dx, dy are points, y down (CG's
//          offset is in base space, y up: negate dy). Checked in a browser by test/painter-ops-browser.mjs.
//   path data d: 0 x y | 1 x y | 2 cx cy x y | 3 c1x c1y c2x c2y x y | 4 (move line quad cubic close)
// What the painter cannot paint is returned by name (and the walker lists its own in
// frame.unsupported).
import { fontCSS } from './text-metrics.mjs';
import { paintImageCommand } from './image-painter.mjs';

const clamp8 = (v) => Math.round(Math.min(1, Math.max(0, v)) * 255);
const css = ([r, g, b, a]) => `rgba(${clamp8(r)}, ${clamp8(g)}, ${clamp8(b)}, ${Math.min(1, Math.max(0, a))})`;

// CGBlendMode raw value -> globalCompositeOperation (OpenCoreGraphics CGBlendMode.swift).
// null: no canvas equivalent.
export const BLEND = [
  'source-over', 'multiply', 'screen', 'overlay', 'darken', 'lighten', 'color-dodge', 'color-burn',
  'soft-light', 'hard-light', 'difference', 'exclusion', 'hue', 'saturation', 'color', 'luminosity',
  'clear', 'copy', 'source-in', 'source-out', 'source-atop', 'destination-over', 'destination-in',
  'destination-out', 'destination-atop', 'xor', null /* plusDarker */, 'lighter',
];

function blendOp(raw, skipped) {
  if (!raw) return 'source-over';
  const op = BLEND[raw];
  if (op === undefined || op === null) {
    skipped.push(`blend mode ${raw}`);
    return 'source-over';
  }
  return op; // 'clear' is handled by the caller (destination-out with an opaque source is not what CG does for layers)
}

function trace(ctx, d) {
  ctx.beginPath();
  for (let i = 0; i < d.length; ) {
    switch (d[i]) {
      case 0: ctx.moveTo(d[i + 1], d[i + 2]); i += 3; break;
      case 1: ctx.lineTo(d[i + 1], d[i + 2]); i += 3; break;
      case 2: ctx.quadraticCurveTo(d[i + 1], d[i + 2], d[i + 3], d[i + 4]); i += 5; break;
      case 3: ctx.bezierCurveTo(d[i + 1], d[i + 2], d[i + 3], d[i + 4], d[i + 5], d[i + 6]); i += 7; break;
      case 4: ctx.closePath(); i += 1; break;
      default: throw new Error(`bad path op ${d[i]} at ${i}`);
    }
  }
}

function pathFor(ctx, c) {
  if (c.d) {
    trace(ctx, c.d);
    return true;
  }
  ctx.beginPath();
  // a negative width or height is the rectangle standardized, as CoreGraphics reads a CGRect (CGRectStandardize); the canvas's ellipse and
  // roundRect throw on a negative radius (a view laid out mid-transition can have one: UIKit sends its layer's bounds as they are)
  const x = c.w < 0 ? c.x + c.w : c.x, y = c.h < 0 ? c.y + c.h : c.y, w = Math.abs(c.w), h = Math.abs(c.h);
  switch (c.kind) {
    case 'rect':
      ctx.rect(c.x, c.y, c.w, c.h);
      return true;
    case 'ellipse':
      ctx.ellipse(x + w / 2, y + h / 2, w / 2, h / 2, 0, 0, 2 * Math.PI);
      return true;
    case 'roundedRect': {
      const r = Math.max(0, Math.min(c.rx, c.ry, w / 2, h / 2));
      ctx.roundRect(x, y, w, h, r);
      return true;
    }
    default:
      return false;
  }
}

// extend [before, after]: a side that is not extended gets a transparent stop at its end, placed beyond
// that end's color at the same location (the canvas paints outside 0...1 with the outermost stop's color).
function addStops(g, stops, extend) {
  const [before, after] = extend ?? [true, true];
  const sorted = stops.map(([loc, ...rgba]) => [Math.min(1, Math.max(0, loc)), rgba]).sort((a, b) => a[0] - b[0]);
  if (!sorted.length) return g;
  if (!before) { g.addColorStop(0, 'rgba(0, 0, 0, 0)'); g.addColorStop(0, css(sorted[0][1])); }
  for (const [loc, rgba] of sorted) g.addColorStop(loc, css(rgba));
  if (!after) { g.addColorStop(1, css(sorted[sorted.length - 1][1])); g.addColorStop(1, 'rgba(0, 0, 0, 0)'); }
  return g;
}

// A fill / stroke style for the command. Returns { style } or { elliptical } (a gradient that
// canvas can only draw through a transform, see fillElliptical).
function styleFor(ctx, c) {
  const p = c.paint;
  if (!p) return { style: css(c.rgba) };
  switch (p.t) {
    case 'linear':
      return { style: addStops(ctx.createLinearGradient(p.p0[0], p.p0[1], p.p1[0], p.p1[1]), p.stops, p.extend) };
    case 'radial':
      return { style: addStops(ctx.createRadialGradient(p.c[0], p.c[1], p.r0, p.c[0], p.c[1], p.r1), p.stops, p.extend) };
    case 'radial2':
      // Both sides extended: the canvas's two-circle gradient is that shading (largest t, all t). Otherwise
      // the canvas would let a circle outside 0...1 hide one inside: computed per pixel (fillRadial2).
      if (!p.extend || (p.extend[0] && p.extend[1])) {
        return { style: addStops(ctx.createRadialGradient(p.c0[0], p.c0[1], p.r0, p.c1[0], p.c1[1], p.r1), p.stops) };
      }
      return { radial2: p };
    case 'conic':
      return { style: addStops(ctx.createConicGradient(p.angle, p.c[0], p.c[1]), p.stops) };
    case 'elliptical':
      return { elliptical: p };
    default:
      throw new Error(`unknown paint ${p.t}`);
  }
}

// The unit-circle gradient stretched to w x h around the center: clip to the shape, then
// fill a large rectangle under translate + scale.
function fillElliptical(ctx, c, p) {
  ctx.save();
  ctx.clip(c.rule === 'evenodd' ? 'evenodd' : 'nonzero');
  ctx.translate(p.c[0], p.c[1]);
  ctx.scale(p.w, p.h);
  ctx.fillStyle = addStops(ctx.createRadialGradient(0, 0, p.r0, 0, 0, p.r1), p.stops, p.extend);
  ctx.fillRect(-1e4, -1e4, 2e4, 2e4);
  ctx.restore();
}

// The color of `stops` at t in 0...1, interpolated in premultiplied RGBA as the canvas does; non-premultiplied 0...255.
function colorAt(stops, t) {
  const st = stops.map(([loc, r, g, b, a]) => [Math.min(1, Math.max(0, loc)), r * a, g * a, b * a, a]).sort((x, y) => x[0] - y[0]);
  let pm;
  if (t <= st[0][0]) pm = st[0].slice(1);
  else if (t >= st[st.length - 1][0]) pm = st[st.length - 1].slice(1);
  else {
    let i = 0;
    while (st[i + 1][0] < t) i++;
    const [l0, ...c0] = st[i], [l1, ...c1] = st[i + 1];
    const f = l1 > l0 ? (t - l0) / (l1 - l0) : 1;
    pm = c0.map((v, k) => v + (c1[k] - v) * f);
  }
  const a = pm[3];
  if (a <= 0) return [0, 0, 0, 0];
  return [clamp8(pm[0] / a), clamp8(pm[1] / a), clamp8(pm[2] / a), clamp8(a)];
}

// The largest t in [lo, hi] (null: none) whose circle (center c0 + t (c1 - c0), radius r0 + t (r1 - r0) >= 0)
// passes through (x, y): the root of |p - c(t)|^2 = r(t)^2.
function radial2T(p, x, y, lo, hi) {
  const cdx = p.c1[0] - p.c0[0], cdy = p.c1[1] - p.c0[1], dr = p.r1 - p.r0;
  const px = x - p.c0[0], py = y - p.c0[1];
  const A = cdx * cdx + cdy * cdy - dr * dr;
  const B = px * cdx + py * cdy + p.r0 * dr;
  const C = px * px + py * py - p.r0 * p.r0;
  const roots = [];
  if (Math.abs(A) < 1e-12) { if (Math.abs(B) > 1e-12) roots.push(C / (2 * B)); }
  else {
    const disc = B * B - A * C;
    if (disc >= 0) { const q = Math.sqrt(disc); roots.push((B + q) / A, (B - q) / A); }
  }
  let best = null;
  for (const t of roots) if (t >= lo && t <= hi && p.r0 + t * dr >= 0 && (best === null || t > best)) best = t;
  return best;
}

// A two-circle gradient with a side not extended: computed per device pixel inside the path's bounds, then
// drawn clipped to the path (the canvas's own transform maps device pixels back to the gradient's space).
function fillRadial2(ctx, c, p) {
  const [before, after] = p.extend;
  const m = ctx.getTransform();
  const inv = m.inverse();
  const pts = [];
  const d = c.d ?? [];
  for (let i = 0; i < d.length;) {
    const n = [3, 3, 5, 7, 1][d[i]];
    for (let k = i + 1; k + 1 < i + n; k += 2) pts.push([d[k], d[k + 1]]);
    i += n;
  }
  if (!c.d) pts.push([c.x, c.y], [c.x + c.w, c.y + c.h]);
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [x, y] of pts) {
    for (const [u, v] of [[x, y]]) {
      const dx = m.a * u + m.c * v + m.e, dy = m.b * u + m.d * v + m.f;
      x0 = Math.min(x0, dx); y0 = Math.min(y0, dy); x1 = Math.max(x1, dx); y1 = Math.max(y1, dy);
    }
  }
  x0 = Math.max(0, Math.floor(x0)); y0 = Math.max(0, Math.floor(y0));
  x1 = Math.min(ctx.canvas.width, Math.ceil(x1)); y1 = Math.min(ctx.canvas.height, Math.ceil(y1));
  const w = x1 - x0, h = y1 - y0;
  if (w <= 0 || h <= 0) return;
  const img = new ImageData(w, h);
  const lo = before ? -Infinity : 0, hi = after ? Infinity : 1;
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      const dx = x0 + i + 0.5, dy = y0 + j + 0.5;
      const ux = inv.a * dx + inv.c * dy + inv.e, uy = inv.b * dx + inv.d * dy + inv.f;
      const t = radial2T(p, ux, uy, lo, hi);
      if (t === null) continue;
      const col = colorAt(p.stops, Math.min(1, Math.max(0, t)));
      img.data.set(col, (j * w + i) * 4);
    }
  }
  const off = makeCanvas(w, h);
  off.getContext('2d').putImageData(img, 0, 0);
  ctx.save();
  ctx.clip(c.rule === 'evenodd' ? 'evenodd' : 'nonzero');
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.drawImage(off, x0, y0);
  ctx.restore();
  releaseCanvas(off);
}

// Run-time pixels by id (the `bitmap` op): the host's premultiplied BGRA rows, kept as a canvas.
const bitmaps = new Map();

function releaseCanvas(canvas) {
  if (!canvas) return;
  try { canvas.width = 0; canvas.height = 0; } catch { /* ignore */ }
}

/** Supplies (or replaces) the pixels of bitmap `id`: {width, height, bytesPerRow?, data} with `data` premultiplied
 *  BGRA rows (a Uint8Array / Uint8ClampedArray / ArrayBuffer). null removes them. */
export function setBitmapPixels(id, pixels) {
  if (!pixels) { const prev = bitmaps.get(id); if (prev) releaseCanvas(prev); bitmaps.delete(id); return; }
  const { width, height } = pixels;
  const src = pixels.data instanceof ArrayBuffer ? new Uint8Array(pixels.data) : pixels.data;
  const stride = pixels.bytesPerRow ?? width * 4;
  const img = new ImageData(width, height);
  const out = img.data;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const s = y * stride + x * 4, o = (y * width + x) * 4;
      const a = src[s + 3];
      out[o + 3] = a;
      if (a === 0) continue;
      // premultiplied B G R A -> straight R G B A
      out[o] = Math.min(255, Math.round(src[s + 2] * 255 / a));
      out[o + 1] = Math.min(255, Math.round(src[s + 1] * 255 / a));
      out[o + 2] = Math.min(255, Math.round(src[s] * 255 / a));
    }
  }
  const prev = bitmaps.get(id);
  let canvas;
  if (prev && prev.width === width && prev.height === height) {
    canvas = prev;
  } else {
    if (prev) releaseCanvas(prev);
    canvas = makeCanvas(width, height);
    bitmaps.set(id, canvas);
  }
  canvas.getContext('2d').putImageData(img, 0, 0);
}

/** Releases all retained bitmap canvases and zeros their backing stores. */
export function clearBitmaps() {
  for (const bm of bitmaps.values()) releaseCanvas(bm);
  bitmaps.clear();
}

function drawBitmap(ctx, c, skipped) {
  const bm = bitmaps.get(c.id);
  if (!bm) { skipped.push(`bitmap ${c.id} (pixels not supplied)`); return; }
  const q = c.quality ?? 'low';
  // SwiftUI's Image(uiImage:) of a bitmap carries the opacity of the effects around it (UIKit's own ops have none)
  if (c.opacity != null && c.opacity < 1) ctx.globalAlpha *= c.opacity;
  ctx.imageSmoothingEnabled = q !== 'none';
  if (q !== 'none') ctx.imageSmoothingQuality = q === 'high' ? 'high' : q === 'medium' ? 'medium' : 'low';
  const m = ctx.getTransform();
  // One bitmap pixel per device pixel, axis-aligned, on whole device pixels: the canvas copies the pixels as they are.
  const eps = 1e-6;
  const exact = Math.abs(m.b) < eps && Math.abs(m.c) < eps
    && Math.abs(Math.abs(m.a * c.w) - bm.width) < 1e-3 && Math.abs(Math.abs(m.d * c.h) - bm.height) < 1e-3;
  if (!exact && !skipped.includes('image scaled by the canvas')) skipped.push('image scaled by the canvas');
  ctx.drawImage(bm, 0, 0, bm.width, bm.height, c.x, c.y, c.w, c.h);
}

// Device pixels per point of the frame being painted (image variants are chosen by it).
let deviceScale = 1;

// The canvas forms of these modes also change the destination outside what is drawn (cleared there); CoreGraphics
// composites them only where the shape covers. Drawn bounded: the mode's result is kept inside the shape's coverage,
// the destination outside it.
const UNBOUNDED = new Set(['copy', 'source-in', 'source-out', 'destination-in', 'destination-atop']);

function drawBounded(cur, c, skipped) {
  const { width: w, height: h } = cur.canvas;
  const m = cur.getTransform();
  // the mode's result over the whole destination (unbounded)
  const res = takeLayerCanvas(w, h);
  res.ctx.drawImage(cur.canvas, 0, 0);
  res.ctx.setTransform(m);
  drawLeaf(res.ctx, c, skipped);
  // the shape's coverage: the leaf drawn opaque
  const cov = takeLayerCanvas(w, h);
  cov.ctx.setTransform(m);
  drawLeaf(cov.ctx, { ...c, blend: 0, coverage: true }, skipped);
  res.ctx.setTransform(1, 0, 0, 1, 0, 0);
  res.ctx.globalCompositeOperation = 'destination-in';
  res.ctx.drawImage(cov.canvas, 0, 0);
  // destination * (1 - coverage) + result * coverage (premultiplied), inside the current clip
  cur.save();
  cur.setTransform(1, 0, 0, 1, 0, 0);
  cur.globalAlpha = 1;
  cur.globalCompositeOperation = 'destination-out';
  cur.drawImage(cov.canvas, 0, 0);
  cur.globalCompositeOperation = 'lighter';
  cur.drawImage(res.canvas, 0, 0);
  cur.restore();
  giveBack(res.canvas);
  giveBack(cov.canvas);
}

function leafNeedSave(c) {
  if (c.transform || c.blend || c.letterSpacing || c.coverage) return true;
  if (c.kind === 'stroke' || c.kind === 'bitmap' || c.kind === 'image' || c.kind === 'symbolPlaceholder') return true;
  if (c.paint && (c.paint.t === 'elliptical' || (c.paint.t === 'radial2' && c.paint.extend && (!c.paint.extend[0] || !c.paint.extend[1])))) return true;
  return false;
}

function drawLeaf(ctx, c, skipped) {
  const saved = leafNeedSave(c);
  if (saved) ctx.save();
  if (c.transform) ctx.transform(...c.transform);
  if (c.blend) ctx.globalCompositeOperation = blendOp(c.blend, skipped);
  if (c.coverage && (c.kind === 'bitmap' || c.kind === 'image' || c.kind === 'symbolPlaceholder')) {
    // an image's coverage is its rectangle
    ctx.fillStyle = '#000';
    ctx.fillRect(c.x, c.y, c.w, c.h);
  } else if (c.kind === 'text') {
    ctx.fillStyle = c.coverage ? '#000' : css(c.rgba);
    ctx.font = fontCSS(c.font);
    ctx.textBaseline = 'alphabetic';
    ctx.textAlign = 'left';
    // letterSpacing (points after each character: NSKern plus CTTracking of the run)
    if (c.letterSpacing) {
      if ('letterSpacing' in ctx) ctx.letterSpacing = `${c.letterSpacing}px`;
      else if (!skipped.includes('text letter spacing (ctx.letterSpacing is not available)')) skipped.push('text letter spacing (ctx.letterSpacing is not available)');
    }
    ctx.fillText(c.text, c.x, c.y);
  } else if (c.kind === 'bitmap') {
    drawBitmap(ctx, c, skipped);
  } else if (c.kind === 'image' || c.kind === 'symbolPlaceholder') {
    // Inside the walker's state (clips, layers, opacity, blend) like any other leaf.
    const why = paintImageCommand(ctx, c, deviceScale);
    if (why) skipped.push(why);
  } else if (c.kind === 'stroke') {
    const s = c.stroke;
    const style = c.coverage ? { style: '#000' } : styleFor(ctx, c);
    if (style.elliptical || style.radial2) {
      skipped.push(style.elliptical ? 'stroke with an elliptical gradient' : 'stroke with a two-circle gradient not extended');
    } else {
      trace(ctx, c.d);
      ctx.strokeStyle = style.style;
      ctx.lineWidth = s.w;
      ctx.lineCap = ['butt', 'round', 'square'][s.cap] ?? 'butt';
      ctx.lineJoin = ['miter', 'round', 'bevel'][s.join] ?? 'miter';
      ctx.miterLimit = s.miter;
      // CG repeats an odd dash pattern as canvas does.
      ctx.setLineDash(s.dash);
      ctx.lineDashOffset = s.phase;
      ctx.stroke();
    }
  } else if (pathFor(ctx, c)) {
    // CGContextSetShouldAntialias(false) (CoreGraphics recordings): the canvas has no aliased fill
    if (c.aa === false && !skipped.includes('aliased fill drawn anti-aliased')) skipped.push('aliased fill drawn anti-aliased');
    const style = c.coverage ? { style: '#000' } : styleFor(ctx, c);
    if (style.elliptical) fillElliptical(ctx, c, style.elliptical);
    else if (style.radial2) fillRadial2(ctx, c, style.radial2);
    else {
      ctx.fillStyle = style.style;
      ctx.fill(c.rule === 'evenodd' ? 'evenodd' : 'nonzero');
    }
  } else skipped.push(c.kind);
  if (saved) ctx.restore();
}

// y = M * [r g b a 1] on non-premultiplied 0...1 components, in place.
function applyMatrix(ctx, m) {
  const { width, height } = ctx.canvas;
  const img = ctx.getImageData(0, 0, width, height);
  const px = img.data;
  const m0 = m[0], m1 = m[1], m2 = m[2], m3 = m[3], m4 = m[4];
  const m5 = m[5], m6 = m[6], m7 = m[7], m8 = m[8], m9 = m[9];
  const m10 = m[10], m11 = m[11], m12 = m[12], m13 = m[13], m14 = m[14];
  const m15 = m[15], m16 = m[16], m17 = m[17], m18 = m[18], m19 = m[19];
  const skipZeroAlpha = m19 === 0 && m15 === 0 && m16 === 0 && m17 === 0 && m18 === 0;
  const inv255 = 1 / 255;
  for (let i = 0; i < px.length; i += 4) {
    const ai = px[i + 3];
    if (skipZeroAlpha && ai === 0) continue;
    const r = px[i] * inv255, g = px[i + 1] * inv255, b = px[i + 2] * inv255, a = ai * inv255;
    px[i] = clamp8(m0 * r + m1 * g + m2 * b + m3 * a + m4);
    px[i + 1] = clamp8(m5 * r + m6 * g + m7 * b + m8 * a + m9);
    px[i + 2] = clamp8(m10 * r + m11 * g + m12 * b + m13 * a + m14);
    px[i + 3] = clamp8(m15 * r + m16 * g + m17 * b + m18 * a + m19);
  }
  ctx.putImageData(img, 0, 0);
}

function makeCanvas(w, h) {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

// Offscreen canvases are reused between layers and frames.
const pool = [];
function takeLayerCanvas(w, h) {
  const i = pool.findIndex((c) => c.width === w && c.height === h);
  const canvas = i >= 0 ? pool.splice(i, 1)[0] : makeCanvas(w, h);
  const ctx = canvas.getContext('2d', { willReadFrequently: false });
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalCompositeOperation = 'source-over';
  ctx.globalAlpha = 1;
  ctx.clearRect(0, 0, w, h);
  return { canvas, ctx };
}
const LAYER_POOL_MAX = 2;
const giveBack = (canvas) => { if (pool.length < LAYER_POOL_MAX) pool.push(canvas); else releaseCanvas(canvas); };

/** Releases all pooled offscreen layer canvases and zeros their backing stores. */
export function clearLayerPool() {
  while (pool.length) releaseCanvas(pool.pop());
}

function expandBox(b, x0, y0, x1, y1, tr) {
  if (!tr) {
    if (x0 < b.x0) b.x0 = x0;
    if (y0 < b.y0) b.y0 = y0;
    if (x1 > b.x1) b.x1 = x1;
    if (y1 > b.y1) b.y1 = y1;
    return;
  }
  const [a, c, b0, d, e, f] = tr;
  for (const [px, py] of [[x0, y0], [x1, y0], [x0, y1], [x1, y1]]) {
    const tx = a * px + b0 * py + e, ty = c * px + d * py + f;
    if (tx < b.x0) b.x0 = tx;
    if (ty < b.y0) b.y0 = ty;
    if (tx > b.x1) b.x1 = tx;
    if (ty > b.y1) b.y1 = ty;
  }
}

function measureOpBox(ctx, c, b) {
  const tr = c.transform ?? null;
  if (c.kind === 'rect' || c.kind === 'roundedRect' || c.kind === 'ellipse' || c.kind === 'bitmap' || c.kind === 'image' || c.kind === 'symbolPlaceholder') {
    if (c.d && c.d.length) {
      let mx0 = Infinity, my0 = Infinity, mx1 = -Infinity, my1 = -Infinity;
      const d = c.d;
      for (let i = 0; i < d.length;) {
        const op = d[i], n = op === 4 ? 1 : op === 2 ? 5 : op === 3 ? 7 : 3;
        for (let k = i + 1; k + 1 < i + n; k += 2) {
          if (d[k] < mx0) mx0 = d[k]; if (d[k + 1] < my0) my0 = d[k + 1];
          if (d[k] > mx1) mx1 = d[k]; if (d[k + 1] > my1) my1 = d[k + 1];
        }
        i += n;
      }
      if (isFinite(mx0)) expandBox(b, mx0, my0, mx1, my1, tr);
      return true;
    }
    const x0 = Math.min(c.x, c.x + c.w), y0 = Math.min(c.y, c.y + c.h);
    const x1 = Math.max(c.x, c.x + c.w), y1 = Math.max(c.y, c.y + c.h);
    expandBox(b, x0, y0, x1, y1, tr);
    return true;
  }
  if (c.kind === 'path' || c.kind === 'stroke') {
    const d = c.d; if (!d || !d.length) return true;
    let mx0 = Infinity, my0 = Infinity, mx1 = -Infinity, my1 = -Infinity;
    for (let i = 0; i < d.length;) {
      const op = d[i], n = op === 4 ? 1 : op === 2 ? 5 : op === 3 ? 7 : 3;
      for (let k = i + 1; k + 1 < i + n; k += 2) {
        if (d[k] < mx0) mx0 = d[k]; if (d[k + 1] < my0) my0 = d[k + 1];
        if (d[k] > mx1) mx1 = d[k]; if (d[k + 1] > my1) my1 = d[k + 1];
      }
      i += n;
    }
    if (!isFinite(mx0)) return true;
    const pad = c.kind === 'stroke' ? (c.stroke?.w ?? 0) * 0.5 * Math.max(1, c.stroke?.miter ?? 1) + 2 : 0;
    expandBox(b, mx0 - pad, my0 - pad, mx1 + pad, my1 + pad, tr);
    return true;
  }
  if (c.kind === 'text') {
    let w;
    if (typeof c.w === 'number' && Number.isFinite(c.w)) {
      w = c.w + (c.letterSpacing ? c.text.length * Math.abs(c.letterSpacing) : 0);
    } else {
      if (typeof ctx.measureText !== 'function') return false;
      ctx.font = fontCSS(c.font);
      w = ctx.measureText(c.text).width + (c.letterSpacing ? c.text.length * Math.abs(c.letterSpacing) : 0);
    }
    const fs = (typeof c.font === 'object' ? c.font?.size : c.size) ?? 24;
    expandBox(b, c.x - 4, c.y - fs * 1.5, c.x + w + 4, c.y + fs * 0.6, tr);
    return true;
  }
  return false;
}

const cloneLayerCmd = (c) => ({
  alpha: c.alpha,
  blend: c.blend,
  filters: c.filters ? c.filters.map((f) => (f.m ? { ...f, m: [...f.m] } : { ...f })) : undefined,
  shadow: c.shadow ? { ...c.shadow, rgba: [...c.shadow.rgba] } : undefined,
  mask: c.mask,
  maskInverse: c.maskInverse,
});

function stepAnalyzeLayer(ctx, c, i, meta, stack, own) {
  if (c.kind === 'layer') {
    const plain = c.alpha === 1 && !c.blend && !c.filters && !c.shadow && !c.mask;
    const matrixFillsAlpha = (c.filters ?? []).some((f) => f.f === 'matrix' && f.m[19] !== 0);
    stack.push({ i, plain, blendInside: false, full: !!c.mask || matrixFillsAlpha || c.blend === 16, x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity, cmd: own ? c : cloneLayerCmd(c) });
  } else if (c.kind === 'endLayer') {
    const top = stack.pop();
    const trivial = top.plain && !top.blendInside;
    let blurPad = 0;
    for (const f of top.cmd.filters ?? []) if (f.f === 'blur') blurPad += Math.ceil(f.r * 3) + 2;
    const box = !trivial && !top.full && isFinite(top.x0)
      ? [top.x0 - blurPad, top.y0 - blurPad, top.x1 + blurPad, top.y1 + blurPad]
      : null;
    meta.set(top.i, { trivial, box });
    if (stack.length) {
      const parent = stack[stack.length - 1];
      if (top.blendInside) parent.blendInside = true;
      if (!box && !trivial) parent.full = true;
      else if (isFinite(top.x0)) {
        const sx = top.cmd.shadow ? Math.abs(top.cmd.shadow.dx) + Math.ceil(top.cmd.shadow.r * 3) : 0;
        const sy = top.cmd.shadow ? Math.abs(top.cmd.shadow.dy) + Math.ceil(top.cmd.shadow.r * 3) : 0;
        const bx0 = (box ? box[0] : top.x0) - sx, by0 = (box ? box[1] : top.y0) - sy;
        const bx1 = (box ? box[2] : top.x1) + sx, by1 = (box ? box[3] : top.y1) + sy;
        expandBox(parent, bx0, by0, bx1, by1, null);
      }
    }
  } else if (c.kind === 'save' || c.kind === 'restore' || c.kind === 'clip' || c.kind === 'mask' || c.kind === 'glass' || c.kind === 'endGlass') {
    if (c.kind === 'mask' && stack.length) stack[stack.length - 1].full = true;
  } else if (stack.length) {
    const top = stack[stack.length - 1];
    if (c.blend) top.blendInside = true;
    if (c.blend && UNBOUNDED.has(BLEND[c.blend])) top.full = true;
    else if (!top.full && !measureOpBox(ctx, c, top)) top.full = true;
  }
}

// A layer with nothing to apply and no blend inside it is the same as painting its content
// in place (SwiftUI's compositingGroup only matters for opacity, filters, shadow, blend).
// For non-trivial layers we also compute tight point-space bounding boxes so offscreen buffers fit the layer.
function analyzeLayers(ctx, ops) {
  const meta = new Map();
  const stack = [];
  for (let i = 0; i < ops.length; i++) stepAnalyzeLayer(ctx, ops[i], i, meta, stack, true);
  return meta;
}

function stepPaintOp(c, index, state) {
  const { W, H, scale, layerInfo, layers, skipped } = state;
  switch (c.kind) {
    case 'save':
      state.cur.save();
      break;
    case 'restore':
      state.cur.restore();
      break;
    case 'glass':
    case 'endGlass':
      // Liquid Glass backdrop markers for painters with backdrop sampling; 2D canvas draws the measured fallback bracketed inside.
      break;
    case 'clip':
      trace(state.cur, c.d);
      state.cur.clip(c.rule === 'evenodd' ? 'evenodd' : 'nonzero');
      break;
    case 'layer': {
      const info = layerInfo?.get(index);
      if (info?.trivial) {
        layers.push({ noop: true });
        break;
      }
      let bx = 0, by = 0, lw = W, lh = H;
      const box = info?.box;
      if (box) {
        bx = Math.max(0, Math.floor(box[0] * scale) - 1);
        by = Math.max(0, Math.floor(box[1] * scale) - 1);
        const bx1 = Math.min(W, Math.ceil(box[2] * scale) + 1);
        const by1 = Math.min(H, Math.ceil(box[3] * scale) + 1);
        lw = Math.max(1, bx1 - bx);
        lh = Math.max(1, by1 - by);
        if (lw * lh >= W * H * 0.8) { bx = 0; by = 0; lw = W; lh = H; }
      }
      const { canvas, ctx: lctx } = takeLayerCanvas(lw, lh);
      lctx.setTransform(scale, 0, 0, scale, -bx, -by);
      layers.push({ parent: state.cur, parentBx: state.curBx, parentBy: state.curBy, bx, by, w: lw, h: lh, canvas, ctx: lctx, cmd: state.own ? c : cloneLayerCmd(c), mask: null });
      state.cur = lctx; state.curBx = bx; state.curBy = by;
      break;
    }
    case 'mask': {
      const layer = layers[layers.length - 1];
      const { canvas, ctx: mctx } = takeLayerCanvas(layer.w, layer.h);
      mctx.setTransform(scale, 0, 0, scale, -layer.bx, -layer.by);
      layer.mask = { canvas, ctx: mctx };
      state.cur = mctx;
      break;
    }
    case 'endLayer': {
      const layer = layers.pop();
      if (layer.noop) break;
      const c0 = layer.cmd;
      if (layer.mask) {
        layer.ctx.save();
        layer.ctx.setTransform(1, 0, 0, 1, 0, 0);
        layer.ctx.globalCompositeOperation = c0.maskInverse ? 'destination-out' : 'destination-in';
        layer.ctx.drawImage(layer.mask.canvas, 0, 0);
        layer.ctx.restore();
        giveBack(layer.mask.canvas);
      }
      state.cur = layer.parent; state.curBx = layer.parentBx; state.curBy = layer.parentBy;
      let src = layer.canvas;
      let temp = null;
      for (const f of c0.filters ?? []) {
        if (f.f === 'matrix') {
          const sctx = src.getContext('2d');
          applyMatrix(sctx, f.m);
        } else if (f.f === 'blur') {
          if (!('filter' in state.cur)) {
            skipped.push('blur (ctx.filter is not available)');
            continue;
          }
          if (f.opaque) skipped.push('blur with normalized (opaque) edges');
          const t = takeLayerCanvas(layer.w, layer.h);
          t.ctx.filter = `blur(${f.r * scale}px)`;
          t.ctx.drawImage(src, 0, 0);
          t.ctx.filter = 'none';
          if (temp) giveBack(temp);
          temp = t.canvas;
          src = t.canvas;
        }
      }
      state.cur.save();
      state.cur.setTransform(1, 0, 0, 1, 0, 0);
      state.cur.globalAlpha = c0.alpha;
      state.cur.globalCompositeOperation = blendOp(c0.blend, skipped);
      if (c0.shadow) {
        const s = c0.shadow;
        // Canvas shadows are in device pixels and unaffected by the transform; shadowBlur is
        // twice the Gaussian sigma. SwiftUI's radius is taken as the sigma (inferred from
        // ResolvedShadowStyle.insets = radius * -2.8).
        state.cur.shadowColor = css(s.rgba);
        state.cur.shadowBlur = 2 * s.r * scale;
        state.cur.shadowOffsetX = s.dx * scale;
        state.cur.shadowOffsetY = s.dy * scale;
      }
      state.cur.drawImage(src, layer.bx - state.curBx, layer.by - state.curBy);
      state.cur.restore();
      if (temp) giveBack(temp);
      giveBack(layer.canvas);
      break;
    }
    default:
      if (c.blend && UNBOUNDED.has(BLEND[c.blend])) drawBounded(state.cur, c, skipped);
      else drawLeaf(state.cur, c, skipped);
  }
}

export function paint(ctx, frame, scale = 1, { originX = 0, originY = 0, clear = true, clipRect = null, surfaceW, surfaceH } = {}) {
  const skipped = [];
  deviceScale = scale;
  const W = surfaceW ?? ctx.canvas.width;
  const H = surfaceH ?? ctx.canvas.height;
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  if (clear) ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
  if (clipRect) {
    ctx.beginPath();
    ctx.rect(clipRect[0], clipRect[1], clipRect[2], clipRect[3]);
    ctx.clip();
  }
  ctx.setTransform(scale, 0, 0, scale, originX, originY);

  const layerInfo = analyzeLayers(ctx, frame.commands);
  const state = { W, H, scale, layerInfo, layers: [], skipped, cur: ctx, curBx: -originX, curBy: -originY, own: true };
  for (let i = 0; i < frame.commands.length; i++) stepPaintOp(frame.commands[i], i, state);
  if (state.layers.length || state.cur !== ctx) skipped.push('unbalanced layer ops');
  ctx.restore();
  return skipped;
}
