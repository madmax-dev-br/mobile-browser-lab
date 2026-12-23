// Zero-dependency SVG parser, glyph-path extractor (for `.symbolset` / `vector-glyph` renditions),
// and synchronous SVG-to-RGBA rasterizer (for `.imageset` `vector` renditions).

const NUM_RE = /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/g;
const CMD_RE = /([MmLlHhVvCcSsQqTtAaZz])([^MmLlHhVvCcSsQqTtAaZz]*)/g;
const TAG_RE = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<(\/)?\s*([A-Za-z_][\w:.-]*)((?:[^>"'/]|\/(?!>)|"[^"]*"|'[^']*')*)(\/)?>/g;
const ATTR_RE = /([A-Za-z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;

const SKIP_TAGS = new Set(['defs', 'clipPath', 'mask', 'pattern', 'linearGradient', 'radialGradient', 'filter', 'style', 'script', 'title', 'desc', 'metadata', 'symbol']);
const SKIP_IDS = /^(?:Guides|Notes|Symbols-Guides|MarginGuides)$/i;

const textDecode = (b) => (typeof b === 'string' ? b : new TextDecoder().decode(b));
const nums = (s) => (s ? (s.match(NUM_RE) ?? []).map(Number) : []);

function unxml(s) {
  return s ? s.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&') : '';
}

function parseStyleString(s) {
  const out = {};
  if (!s) return out;
  for (const part of s.split(';')) {
    const idx = part.indexOf(':');
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim().toLowerCase();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

function parseCssClasses(svgText) {
  const map = new Map();
  const styleRe = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
  let m;
  while ((m = styleRe.exec(svgText))) {
    const css = m[1].replace(/\/\*[\s\S]*?\*\//g, '');
    const ruleRe = /([^{}]+)\{([^}]*)\}/g;
    let r;
    while ((r = ruleRe.exec(css))) {
      const decls = parseStyleString(r[2]);
      for (const sel of r[1].split(',')) {
        const s = sel.trim();
        if (s.startsWith('.') && !/[\s>+~:\[]/.test(s.slice(1))) {
          map.set(s.slice(1), { ...(map.get(s.slice(1)) ?? {}), ...decls });
        }
      }
    }
  }
  return map;
}

/** Parse SVG `transform="..."` into a 6-element `[a, b, c, d, e, f]` affine matrix. */
export function parseSvgTransform(str) {
  let m = [1, 0, 0, 1, 0, 0];
  if (!str) return m;
  const mul = (n) => {
    m = [
      m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
      m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
      m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
    ];
  };
  const fnRe = /(matrix|translate|scale|rotate|skewX|skewY)\s*\(([^)]*)\)/g;
  let match;
  while ((match = fnRe.exec(str))) {
    const a = nums(match[2]);
    const kind = match[1];
    if (kind === 'matrix' && a.length >= 6) mul(a.slice(0, 6));
    else if (kind === 'translate') mul([1, 0, 0, 1, a[0] ?? 0, a[1] ?? 0]);
    else if (kind === 'scale') mul([a[0] ?? 1, 0, 0, a[1] ?? a[0] ?? 1, 0, 0]);
    else if (kind === 'rotate') {
      const rad = ((a[0] ?? 0) * Math.PI) / 180;
      const cos = Math.cos(rad), sin = Math.sin(rad);
      const cx = a[1] ?? 0, cy = a[2] ?? 0;
      if (cx || cy) mul([1, 0, 0, 1, cx, cy]);
      mul([cos, sin, -sin, cos, 0, 0]);
      if (cx || cy) mul([1, 0, 0, 1, -cx, -cy]);
    } else if (kind === 'skewX') mul([1, 0, Math.tan(((a[0] ?? 0) * Math.PI) / 180), 1, 0, 0]);
    else if (kind === 'skewY') mul([1, Math.tan(((a[0] ?? 0) * Math.PI) / 180), 0, 1, 0, 0]);
  }
  return m;
}

function mulMat(m, n) {
  return [
    m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
    m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
    m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
  ];
}

// Elliptical arc (SVG 1.1 appendix F.6) converted into cubic Beziers of <= 90 degrees each
function arcToCubics(x0, y0, rxIn, ryIn, xAxisRotationDeg, largeArc, sweep, x, y) {
  if (x0 === x && y0 === y) return [];
  let rx = Math.abs(rxIn), ry = Math.abs(ryIn);
  if (!rx || !ry) return [[1, x, y]];
  const phi = (xAxisRotationDeg * Math.PI) / 180;
  const cosphi = Math.cos(phi), sinphi = Math.sin(phi);
  const dx2 = (x0 - x) / 2, dy2 = (y0 - y) / 2;
  const x1p = cosphi * dx2 + sinphi * dy2;
  const y1p = -sinphi * dx2 + cosphi * dy2;
  const lam = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
  if (lam > 1) { const s = Math.sqrt(lam); rx *= s; ry *= s; }
  const rxSq = rx * rx, rySq = ry * ry;
  const num = Math.max(0, rxSq * rySq - rxSq * y1p * y1p - rySq * x1p * x1p);
  const den = rxSq * y1p * y1p + rySq * x1p * x1p;
  const k = (largeArc === sweep ? -1 : 1) * (den > 0 ? Math.sqrt(num / den) : 0);
  const cxp = (k * rx * y1p) / ry, cyp = (-k * ry * x1p) / rx;
  const cx = cosphi * cxp - sinphi * cyp + (x0 + x) / 2;
  const cy = sinphi * cxp + cosphi * cyp + (y0 + y) / 2;
  const ang = (ux, uy, vx, vy) => Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
  const t1 = ang(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry);
  let dt = ang((x1p - cxp) / rx, (y1p - cyp) / ry, (-x1p - cxp) / rx, (-y1p - cyp) / ry);
  if (!sweep && dt > 0) dt -= 2 * Math.PI;
  else if (sweep && dt < 0) dt += 2 * Math.PI;
  const segs = Math.max(1, Math.ceil(Math.abs(dthetaNorm(dt)) / (Math.PI / 2) - 1e-9));
  const delta = dt / segs;
  const kk = (4 / 3) * Math.tan(delta / 4);
  const at = (t) => [cosphi * rx * Math.cos(t) - sinphi * ry * Math.sin(t) + cx, sinphi * rx * Math.cos(t) + cosphi * ry * Math.sin(t) + cy];
  const der = (t) => [-cosphi * rx * Math.sin(t) - sinphi * ry * Math.cos(t), -sinphi * rx * Math.sin(t) + cosphi * ry * Math.cos(t)];
  const out = [];
  for (let i = 0, t = t1; i < segs; i++, t += delta) {
    const [ax, ay] = at(t), [bx, by] = i === segs - 1 ? [x, y] : at(t + delta);
    const [dax, day] = der(t), [dbx, dby] = der(t + delta);
    out.push([3, ax + kk * dax, ay + kk * day, bx - kk * dbx, by - kk * dby, bx, by]);
  }
  return out;
}
function dthetaNorm(v) { return v; }

function parseSvgPathTokens(d) {
  const ops = [];
  let cx = 0, cy = 0, sx = 0, sy = 0, lastCpx = 0, lastCpy = 0, lastQpx = 0, lastQpy = 0, prevCmd = '';
  CMD_RE.lastIndex = 0;
  let m;
  while ((m = CMD_RE.exec(d))) {
    const raw = m[1], cmd = raw.toUpperCase(), rel = raw !== cmd;
    if (cmd === 'Z') {
      ops.push([4]);
      cx = sx; cy = sy; prevCmd = 'Z';
      continue;
    }
    let a = nums(m[2]);
    if (cmd === 'A') {
      a = [];
      const argRe = /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/g;
      const body = m[2];
      let p = 0;
      const takeFlag = () => {
        while (p < body.length && /[\s,]/.test(body[p])) p++;
        if (p < body.length && (body[p] === '0' || body[p] === '1')) { const v = Number(body[p]); p++; return v; }
        return null;
      };
      const takeNum = () => {
        argRe.lastIndex = p;
        const r = argRe.exec(body);
        if (!r) return null;
        p = argRe.lastIndex;
        return Number(r[0]);
      };
      while (p < body.length) {
        const rx = takeNum(); if (rx === null) break;
        const ry = takeNum(), rot = takeNum();
        const f1 = takeFlag(), f2 = takeFlag();
        const x = takeNum(), y = takeNum();
        if (y === null || f2 === null) break;
        a.push(rx, ry, rot, f1, f2, x, y);
      }
    }
    let i = 0;
    const step = cmd === 'M' || cmd === 'L' || cmd === 'T' ? 2 : cmd === 'H' || cmd === 'V' ? 1 : cmd === 'C' ? 6 : cmd === 'S' || cmd === 'Q' ? 4 : 7;
    let first = true;
    while (i + step <= a.length) {
      let effective = cmd;
      if (cmd === 'M' && !first) effective = 'L';
      first = false;
      if (effective === 'M') {
        const nx = (rel ? cx : 0) + a[i], ny = (rel ? cy : 0) + a[i + 1];
        ops.push([0, nx, ny]);
        cx = sx = nx; cy = sy = ny;
      } else if (effective === 'L') {
        const nx = (rel ? cx : 0) + a[i], ny = (rel ? cy : 0) + a[i + 1];
        ops.push([1, nx, ny]);
        cx = nx; cy = ny;
      } else if (effective === 'H') {
        const nx = (rel ? cx : 0) + a[i];
        ops.push([1, nx, cy]);
        cx = nx;
      } else if (effective === 'V') {
        const ny = (rel ? cy : 0) + a[i];
        ops.push([1, cx, ny]);
        cy = ny;
      } else if (effective === 'C') {
        const x1 = (rel ? cx : 0) + a[i], y1 = (rel ? cy : 0) + a[i + 1];
        const x2 = (rel ? cx : 0) + a[i + 2], y2 = (rel ? cy : 0) + a[i + 3];
        const x = (rel ? cx : 0) + a[i + 4], y = (rel ? cy : 0) + a[i + 5];
        ops.push([3, x1, y1, x2, y2, x, y]);
        lastCpx = x2; lastCpy = y2; cx = x; cy = y;
      } else if (effective === 'S') {
        const rx = (prevCmd === 'C' || prevCmd === 'S') ? 2 * cx - lastCpx : cx;
        const ry = (prevCmd === 'C' || prevCmd === 'S') ? 2 * cy - lastCpy : cy;
        const x2 = (rel ? cx : 0) + a[i], y2 = (rel ? cy : 0) + a[i + 1];
        const x = (rel ? cx : 0) + a[i + 2], y = (rel ? cy : 0) + a[i + 3];
        ops.push([3, rx, ry, x2, y2, x, y]);
        lastCpx = x2; lastCpy = y2; cx = x; cy = y;
      } else if (effective === 'Q' || effective === 'T') {
        const qx = effective === 'Q' ? (rel ? cx : 0) + a[i] : ((prevCmd === 'Q' || prevCmd === 'T') ? 2 * cx - lastQpx : cx);
        const qy = effective === 'Q' ? (rel ? cy : 0) + a[i + 1] : ((prevCmd === 'Q' || prevCmd === 'T') ? 2 * cy - lastQpy : cy);
        const nx = (rel ? cx : 0) + a[effective === 'Q' ? i + 2 : i];
        const ny = (rel ? cy : 0) + a[effective === 'Q' ? i + 3 : i + 1];
        ops.push([3, cx + (2 / 3) * (qx - cx), cy + (2 / 3) * (qy - cy), nx + (2 / 3) * (qx - nx), ny + (2 / 3) * (qy - ny), nx, ny]);
        lastQpx = qx; lastQpy = qy; cx = nx; cy = ny;
      } else if (effective === 'A') {
        const nx = (rel ? cx : 0) + a[i + 5], ny = (rel ? cy : 0) + a[i + 6];
        ops.push(...arcToCubics(cx, cy, a[i], a[i + 1], a[i + 2], a[i + 3], a[i + 4], nx, ny));
        cx = nx; cy = ny;
      }
      prevCmd = effective;
      i += step;
    }
  }
  return ops;
}

function shapeToOps(tag, attrs) {
  const num = (k, def = 0) => { const v = attrs[k]; return v !== undefined ? parseFloat(v) : def; };
  if (tag === 'path') return attrs.d ? parseSvgPathTokens(attrs.d) : [];
  if (tag === 'rect') {
    const x = num('x'), y = num('y'), w = num('width'), h = num('height');
    if (!(w > 0 && h > 0)) return [];
    let rx = num('rx', NaN), ry = num('ry', NaN);
    if (Number.isNaN(rx) && Number.isNaN(ry)) rx = ry = 0;
    else if (Number.isNaN(rx)) rx = ry;
    else if (Number.isNaN(ry)) ry = rx;
    rx = Math.min(Math.max(0, rx), w / 2); ry = Math.min(Math.max(0, ry), h / 2);
    if (!rx && !ry) return [[0, x, y], [1, x + w, y], [1, x + w, y + h], [1, x, y + h], [4]];
    const k = 0.5522847498;
    const kx = rx * k, ky = ry * k;
    return [
      [0, x + rx, y],
      [1, x + w - rx, y], [3, x + w - rx + kx, y, x + w, y + ry - ky, x + w, y + ry],
      [1, x + w, y + h - ry], [3, x + w, y + h - ry + ky, x + w - rx + kx, y + h, x + w - rx, y + h],
      [1, x + rx, y + h], [3, x + rx - kx, y + h, x, y + h - ry + ky, x, y + h - ry],
      [1, x, y + ry], [3, x, y + ry - ky, x + rx - kx, y, x + rx, y], [4],
    ];
  }
  if (tag === 'circle' || tag === 'ellipse') {
    const cx = num('cx'), cy = num('cy');
    const rx = tag === 'circle' ? num('r') : num('rx'), ry = tag === 'circle' ? num('r') : num('ry');
    if (!(rx > 0 && ry > 0)) return [];
    const k = 0.5522847498;
    const kx = rx * k, ky = ry * k;
    return [
      [0, cx + rx, cy],
      [3, cx + rx, cy + ky, cx + kx, cy + ry, cx, cy + ry],
      [3, cx - kx, cy + ry, cx - rx, cy + ky, cx - rx, cy],
      [3, cx - rx, cy - ky, cx - kx, cy - ry, cx, cy - ry],
      [3, cx + kx, cy - ry, cx + rx, cy - ky, cx + rx, cy],
      [4],
    ];
  }
  if (tag === 'polygon' || tag === 'polyline') {
    const pts = nums(attrs.points);
    if (pts.length < 4) return [];
    const ops = [[0, pts[0], pts[1]]];
    for (let i = 2; i + 1 < pts.length; i += 2) ops.push([1, pts[i], pts[i + 1]]);
    if (tag === 'polygon') ops.push([4]);
    return ops;
  }
  if (tag === 'line') {
    const x1 = num('x1'), y1 = num('y1'), x2 = num('x2'), y2 = num('y2');
    return [[0, x1, y1], [1, x2, y2]];
  }
  return [];
}

function transformOps(ops, m, ox = 0, oy = 0) {
  const pt = (x, y) => [m[0] * x + m[2] * y + m[4] - ox, m[1] * x + m[3] * y + m[5] - oy];
  const out = [];
  for (const op of ops) {
    out.push(op[0]);
    for (let i = 1; i + 1 < op.length; i += 2) {
      const [px, py] = pt(op[i], op[i + 1]);
      out.push(px, py);
    }
  }
  return out;
}

/** Walk an SVG document and return root geometry plus visible drawable shapes with resolved paint/transform state. */
export function parseSvgShapes(svgBytes) {
  const svgText = textDecode(svgBytes);
  const cssClasses = parseCssClasses(svgText);
  let viewBox = null, rootW = 0, rootH = 0;
  const shapes = [];
  const stack = [{ skip: false, mat: [1, 0, 0, 1, 0, 0], fill: '#000', stroke: 'none', strokeWidth: 1, lineCap: 'butt', lineJoin: 'miter', opacity: 1, fillOpacity: 1, strokeOpacity: 1, fillRule: 'nonzero' }];

  TAG_RE.lastIndex = 0;
  let m;
  while ((m = TAG_RE.exec(svgText))) {
    if (!m[2]) continue;
    const closing = !!m[1], tag = m[2], attrStr = m[3] ?? '', selfClosing = !!m[4];
    if (closing) { if (stack.length > 1) stack.pop(); continue; }
    const rawAttrs = {};
    ATTR_RE.lastIndex = 0;
    let am;
    while ((am = ATTR_RE.exec(attrStr))) rawAttrs[am[1]] = unxml(am[2] ?? am[3] ?? am[4] ?? '');
    const classProps = {};
    if (rawAttrs.class) for (const cls of rawAttrs.class.trim().split(/\s+/)) Object.assign(classProps, cssClasses.get(cls) ?? {});
    const props = { ...classProps, ...rawAttrs, ...parseStyleString(rawAttrs.style) };

    if (tag === 'svg' && !viewBox) {
      if (props.viewBox) { const vb = nums(props.viewBox); if (vb.length >= 4) viewBox = vb.slice(0, 4); }
      rootW = parseFloat(props.width) || 0;
      rootH = parseFloat(props.height) || 0;
      if (!viewBox && rootW > 0 && rootH > 0) viewBox = [0, 0, rootW, rootH];
    }

    const parent = stack[stack.length - 1];
    const skip = parent.skip || SKIP_TAGS.has(tag) || SKIP_IDS.test(props.id ?? '') || props.display === 'none' || props.visibility === 'hidden';
    const mat = props.transform ? mulMat(parent.mat, parseSvgTransform(props.transform)) : parent.mat;
    const fill = props.fill ?? parent.fill;
    const stroke = props.stroke ?? parent.stroke;
    const strokeWidth = props['stroke-width'] !== undefined ? parseFloat(props['stroke-width']) : parent.strokeWidth;
    const lineCap = props['stroke-linecap'] ?? parent.lineCap;
    const lineJoin = props['stroke-linejoin'] ?? parent.lineJoin;
    const opacity = parent.opacity * (props.opacity !== undefined ? parseFloat(props.opacity) : 1);
    const fillOpacity = props['fill-opacity'] !== undefined ? parseFloat(props['fill-opacity']) : parent.fillOpacity;
    const strokeOpacity = props['stroke-opacity'] !== undefined ? parseFloat(props['stroke-opacity']) : parent.strokeOpacity;
    const fillRule = props['fill-rule'] ?? parent.fillRule;

    if (!selfClosing) stack.push({ skip, mat, fill, stroke, strokeWidth, lineCap, lineJoin, opacity, fillOpacity, strokeOpacity, fillRule });
    if (skip) continue;

    if (tag === 'path' || tag === 'rect' || tag === 'circle' || tag === 'ellipse' || tag === 'polygon' || tag === 'polyline' || tag === 'line') {
      const noFill = String(fill).trim().toLowerCase() === 'none' || fillOpacity === 0 || opacity === 0;
      const hasStroke = stroke && String(stroke).trim().toLowerCase() !== 'none' && strokeWidth > 0 && strokeOpacity > 0 && opacity > 0;
      if (noFill && !hasStroke) continue;
      shapes.push({ tag, props, mat, fill, stroke, strokeWidth, lineCap, lineJoin, opacity, fillOpacity, strokeOpacity, fillRule });
    }
  }

  return { viewBox: viewBox ?? [0, 0, rootW || 100, rootH || 100], width: rootW || (viewBox?.[2] ?? 100), height: rootH || (viewBox?.[3] ?? 100), shapes };
}

/**
 * Extract flattened glyph contour paths from an Apple `.symbolset` (`vector-glyph`) SVG.
 * Skips `<defs>`, `<clipPath>`, `<g id="Guides">`, `display="none"`, and `fill="none"` shapes without visible strokes.
 * Returns `{ viewBox: [vx, vy, vw, vh], paths: [{ rule: 'nonzero' | 'evenodd', ops: number[] }] }`.
 */
export function extractSvgGlyphPaths(svgBytes, { zeroOrigin = true } = {}) {
  const { viewBox, width, height, shapes } = parseSvgShapes(svgBytes);
  const [vx, vy] = zeroOrigin ? viewBox : [0, 0];
  const paths = [];
  for (const s of shapes) {
    const noFill = String(s.fill).trim().toLowerCase() === 'none' || s.fillOpacity === 0;
    if (noFill && s.tag === 'rect' && !s.props.d) continue;
    if (noFill && !(s.stroke && String(s.stroke).trim().toLowerCase() !== 'none')) continue;
    const raw = shapeToOps(s.tag, s.props);
    if (!raw.length) continue;
    paths.push({ rule: s.fillRule === 'evenodd' ? 'evenodd' : 'nonzero', ops: transformOps(raw, s.mat, vx, vy) });
  }
  return { viewBox, width, height, paths };
}

/** Measure basic dimensions (`{ width, height }`) of an SVG document in point units. */
export function svgDimensions(svgBytes) {
  const { viewBox, width, height } = parseSvgShapes(svgBytes);
  return { width: width || viewBox[2] || 0, height: height || viewBox[3] || 0 };
}

function replayOpsOnCtx(ctx, ops) {
  ctx.beginPath();
  for (let i = 0; i < ops.length;) {
    const k = ops[i++];
    if (k === 0) { ctx.moveTo(ops[i], ops[i + 1]); i += 2; }
    else if (k === 1) { ctx.lineTo(ops[i], ops[i + 1]); i += 2; }
    else if (k === 3) { ctx.bezierCurveTo(ops[i], ops[i + 1], ops[i + 2], ops[i + 3], ops[i + 4], ops[i + 5]); i += 6; }
    else if (k === 4) { ctx.closePath(); }
  }
}

/**
 * Synchronously rasterize an SVG (`vector` rendition from `Assets.car`) into `{ width, height, rgba }`.
 * Returns `null` when `OffscreenCanvas` is unavailable (e.g. plain Node without canvas).
 */
export function rasterizeSvgSync(svgBytes, { scale = 1, targetWidth = 0, targetHeight = 0 } = {}) {
  if (typeof OffscreenCanvas !== 'function') return null;
  const doc = parseSvgShapes(svgBytes);
  const [vx, vy, vw, vh] = doc.viewBox;
  const ptW = targetWidth || doc.width || vw || 24;
  const ptH = targetHeight || doc.height || vh || 24;
  const pxW = Math.max(1, Math.round(ptW * (scale || 1)));
  const pxH = Math.max(1, Math.round(ptH * (scale || 1)));
  const canvas = new OffscreenCanvas(pxW, pxH);
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  const sx = pxW / (vw || ptW || 1);
  const sy = pxH / (vh || ptH || 1);
  ctx.scale(sx, sy);
  ctx.translate(-vx, -vy);

  for (const s of doc.shapes) {
    const raw = shapeToOps(s.tag, s.props);
    if (!raw.length) continue;
    ctx.save();
    ctx.transform(s.mat[0], s.mat[1], s.mat[2], s.mat[3], s.mat[4], s.mat[5]);
    const ops = [];
    for (const op of raw) ops.push(...op);
    replayOpsOnCtx(ctx, ops);
    const fill = String(s.fill).trim();
    if (fill.toLowerCase() !== 'none' && s.fillOpacity > 0 && s.opacity > 0 && !fill.startsWith('url(')) {
      ctx.globalAlpha = Math.max(0, Math.min(1, s.opacity * s.fillOpacity));
      ctx.fillStyle = fill;
      ctx.fill(s.fillRule === 'evenodd' ? 'evenodd' : 'nonzero');
    }
    const stroke = String(s.stroke).trim();
    if (stroke && stroke.toLowerCase() !== 'none' && s.strokeWidth > 0 && s.strokeOpacity > 0 && s.opacity > 0 && !stroke.startsWith('url(')) {
      ctx.globalAlpha = Math.max(0, Math.min(1, s.opacity * s.strokeOpacity));
      ctx.strokeStyle = stroke;
      ctx.lineWidth = s.strokeWidth;
      ctx.lineCap = s.lineCap;
      ctx.lineJoin = s.lineJoin;
      ctx.stroke();
    }
    ctx.restore();
  }
  const imgData = ctx.getImageData(0, 0, pxW, pxH);
  return { width: pxW, height: pxH, rgba: new Uint8Array(imgData.data.buffer) };
}
