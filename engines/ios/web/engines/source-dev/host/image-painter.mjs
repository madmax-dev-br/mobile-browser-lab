// Paints the "image" and "symbolPlaceholder" commands of a frame (see
// OpenSwiftUICore/Render/DisplayList/WebCanvasImageCommands.swift). canvas-painter.mjs calls
// paintImageCommand for these two kinds, inside its own save/transform of the command.
//
// "image":  the bitmap of the command's group id, chosen for the device pixel ratio
//           (image-assets.mjs), drawn into the rectangle x y w h (points). A template is
//           an alpha mask: it is drawn into an offscreen canvas, filled with `rgba` through
//           source-in, and that is drawn. `insets` (points) cut the bitmap into nine parts:
//           the corners keep their size, the edges and the center stretch, or tile.
// "symbolPlaceholder": an open geometric vector equivalent of the named SF Symbol in `rgba`
//                      (sf-symbols.mjs).

import { paintSymbol } from './sf-symbols.mjs';

let assets = null;
const tintedCache = new Map();
const TINTED_CACHE_MAX = 32;

function releaseCanvas(canvas) {
  if (!canvas) return;
  try { canvas.width = 0; canvas.height = 0; } catch { /* ignore */ }
}

/** Releases all cached tinted image canvases and zeros their backing stores. */
export function clearTintedCache() {
  for (const c of tintedCache.values()) releaseCanvas(c);
  tintedCache.clear();
}

// The image assets (createImageAssets, with the bitmaps decoded) the commands refer to.
export function setImageAssets(value) {
  assets = value;
  clearTintedCache();
}

const css = ([r, g, b, a]) =>
  `rgba(${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(b * 255)}, ${a})`;

// The drawImage calls for a command, as data: { sx, sy, sw, sh, dx, dy, dw, dh, tileX, tileY,
// unitW, unitH } in bitmap pixels and points. `bw` x `bh` are the pixels of the bitmap that
// is drawn (any scale of the image: its point size is the command's pixelSize / imageScale).
export function planImage(c, bw, bh) {
  const pointW = c.pixelSize[0] / c.imageScale;
  const pointH = c.pixelSize[1] / c.imageScale;
  const rx = bw / pointW; // bitmap pixels per point
  const ry = bh / pointH;
  if (!c.insets && !c.mode) {
    return [{ sx: 0, sy: 0, sw: bw, sh: bh, dx: c.x, dy: c.y, dw: c.w, dh: c.h, tileX: false, tileY: false }];
  }
  const [top, leading, bottom, trailing] = c.insets ?? [0, 0, 0, 0];
  const tile = c.mode === 'tile';
  // Caps larger than the destination shrink to fit, so the parts never overlap.
  const fitW = Math.min(1, c.w / Math.max(leading + trailing, 1e-9));
  const fitH = Math.min(1, c.h / Math.max(top + bottom, 1e-9));
  const dl = leading * fitW;
  const dr = trailing * fitW;
  const dt = top * fitH;
  const db = bottom * fitH;
  const cols = [
    { s0: 0, s1: leading, d0: 0, d1: dl, mid: false },
    { s0: leading, s1: pointW - trailing, d0: dl, d1: c.w - dr, mid: true },
    { s0: pointW - trailing, s1: pointW, d0: c.w - dr, d1: c.w, mid: false },
  ];
  const rows = [
    { s0: 0, s1: top, d0: 0, d1: dt, mid: false },
    { s0: top, s1: pointH - bottom, d0: dt, d1: c.h - db, mid: true },
    { s0: pointH - bottom, s1: pointH, d0: c.h - db, d1: c.h, mid: false },
  ];
  const ops = [];
  for (const row of rows) {
    for (const col of cols) {
      if (col.s1 - col.s0 <= 0 || row.s1 - row.s0 <= 0 || col.d1 - col.d0 <= 0 || row.d1 - row.d0 <= 0) continue;
      ops.push({
        sx: col.s0 * rx, sy: row.s0 * ry, sw: (col.s1 - col.s0) * rx, sh: (row.s1 - row.s0) * ry,
        dx: c.x + col.d0, dy: c.y + row.d0, dw: col.d1 - col.d0, dh: row.d1 - row.d0,
        tileX: tile && col.mid, tileY: tile && row.mid,
        unitW: col.s1 - col.s0, unitH: row.s1 - row.s0,
      });
    }
  }
  return ops;
}

function drawOps(ctx, bitmap, ops) {
  for (const o of ops) {
    if (!o.tileX && !o.tileY) {
      ctx.drawImage(bitmap, o.sx, o.sy, o.sw, o.sh, o.dx, o.dy, o.dw, o.dh);
      continue;
    }
    // A tiled part: whole units of the source part from its top-left, cut at the part's edge.
    const uw = o.tileX ? o.unitW : o.dw;
    const uh = o.tileY ? o.unitH : o.dh;
    ctx.save();
    ctx.beginPath();
    ctx.rect(o.dx, o.dy, o.dw, o.dh);
    ctx.clip();
    for (let y = o.dy; y < o.dy + o.dh - 1e-6; y += uh) {
      for (let x = o.dx; x < o.dx + o.dw - 1e-6; x += uw) ctx.drawImage(bitmap, o.sx, o.sy, o.sw, o.sh, x, y, uw, uh);
    }
    ctx.restore();
  }
}

function smoothing(ctx, mode) {
  ctx.imageSmoothingEnabled = mode !== 'none';
  if (mode !== 'none') ctx.imageSmoothingQuality = mode === 'high' ? 'high' : mode === 'medium' ? 'medium' : 'low';
}

function offscreen(w, h) {
  return typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(w, h) : Object.assign(document.createElement('canvas'), { width: w, height: h });
}

// Paints one command on `ctx` (its transform already includes the command's own). `scale`
// is device pixels per point. Returns null, or the reason it could not paint.
export function paintImageCommand(ctx, c, scale = 1) {
  ctx.save();
  ctx.globalAlpha *= c.opacity ?? 1;
  try {
    if (c.kind === 'symbolPlaceholder') {
      paintSymbol(ctx, c, scale);
      return null;
    }
    if (!assets) return 'image (no image assets set)';
    const variant = assets.variantFor(c.id, scale);
    const bitmap = variant && assets.bitmap(variant.file);
    if (!bitmap) return `image "${c.name}" (bitmap not decoded)`;
    smoothing(ctx, c.smooth ?? 'low');
    const ops = planImage(c, bitmap.width, bitmap.height);
    if (!c.template) {
      drawOps(ctx, bitmap, ops);
      return null;
    }
    // A template is a mask: its alpha painted in the foreground color. Offscreen at device
    // resolution: the bitmap, then the color through source-in. Cached in LRU map by key.
    const pw = Math.max(1, Math.ceil(c.w * scale));
    const ph = Math.max(1, Math.ceil(c.h * scale));
    const tint = css(c.rgba);
    const smooth = c.smooth ?? 'low';
    const key = `${variant.file}|${pw}x${ph}|${smooth}|${c.mode ?? ''}|${c.insets ? c.insets.join(',') : ''}|${tint}`;
    let off = tintedCache.get(key);
    if (off !== undefined) {
      tintedCache.delete(key);
      tintedCache.set(key, off);
    } else {
      off = offscreen(pw, ph);
      const octx = off.getContext('2d');
      octx.setTransform(pw / c.w, 0, 0, ph / c.h, -c.x * (pw / c.w), -c.y * (ph / c.h));
      smoothing(octx, smooth);
      drawOps(octx, bitmap, ops);
      octx.setTransform(1, 0, 0, 1, 0, 0);
      octx.globalCompositeOperation = 'source-in';
      octx.fillStyle = tint;
      octx.fillRect(0, 0, pw, ph);
      if (tintedCache.size >= TINTED_CACHE_MAX) {
        const oldestKey = tintedCache.keys().next().value;
        releaseCanvas(tintedCache.get(oldestKey));
        tintedCache.delete(oldestKey);
      }
      tintedCache.set(key, off);
    }
    ctx.drawImage(off, 0, 0, pw, ph, c.x, c.y, c.w, c.h);
    return null;
  } finally {
    ctx.restore();
  }
}
