// Ultra-fast headless Android framebuffer compositor, PNG encoder, and coordinate hit-tester.
// Zero DOM dependencies — runs directly in Node.js (and Bun) on macOS and Linux.
import { deflateSync } from 'node:zlib';

function parseCssArgb(hex) {
  if (typeof hex !== 'string') return null;
  const s = hex.trim();
  if (/^#[0-9a-f]{8}$/i.test(s)) return parseInt(s.slice(1), 16) >>> 0;
  if (/^#[0-9a-f]{6}$/i.test(s)) return (0xff000000 | parseInt(s.slice(1), 16)) >>> 0;
  return null;
}

function argbBytes(argb) {
  const u = argb >>> 0;
  return [(u >>> 16) & 255, (u >>> 8) & 255, u & 255, (u >>> 24) & 255];
}

function fillRect(buf, tw, th, x, y, w, h, r, g, b, a) {
  const x0 = Math.max(0, Math.round(x));
  const y0 = Math.max(0, Math.round(y));
  const x1 = Math.min(tw, Math.round(x + w));
  const y1 = Math.min(th, Math.round(y + h));
  if (x1 <= x0 || y1 <= y0 || a <= 0) return;
  if (a >= 255) {
    for (let row = y0; row < y1; row++) {
      let idx = (row * tw + x0) * 4;
      for (let col = x0; col < x1; col++, idx += 4) {
        buf[idx] = r;
        buf[idx + 1] = g;
        buf[idx + 2] = b;
        buf[idx + 3] = 255;
      }
    }
    return;
  }
  const sa = a / 255;
  const inv = 1 - sa;
  for (let row = y0; row < y1; row++) {
    let idx = (row * tw + x0) * 4;
    for (let col = x0; col < x1; col++, idx += 4) {
      const da = (buf[idx + 3] / 255) * inv;
      const oa = sa + da;
      if (oa <= 0) continue;
      buf[idx] = Math.round((r * sa + buf[idx] * da) / oa);
      buf[idx + 1] = Math.round((g * sa + buf[idx + 1] * da) / oa);
      buf[idx + 2] = Math.round((b * sa + buf[idx + 2] * da) / oa);
      buf[idx + 3] = Math.round(oa * 255);
    }
  }
}

/** Source-over blit of unpremultiplied RGBA8 `src` (sw x sh) onto `dst` (tw x th). */
function blitRgba(dst, tw, th, src, sw, sh, dx, dy, dw, dh, opacity = 1) {
  if (!(sw > 0 && sh > 0 && dw > 0 && dh > 0) || opacity <= 0) return;
  const x0 = Math.max(0, Math.round(dx));
  const y0 = Math.max(0, Math.round(dy));
  const x1 = Math.min(tw, Math.round(dx + dw));
  const y1 = Math.min(th, Math.round(dy + dh));
  if (x1 <= x0 || y1 <= y0) return;

  const sameScale = Math.abs(dw - sw) < 0.5 && Math.abs(dh - sh) < 0.5 && opacity >= 0.999;
  const rx = Math.round(dx);
  const ry = Math.round(dy);

  if (sameScale) {
    for (let y = y0; y < y1; y++) {
      const sy = y - ry;
      if (sy < 0 || sy >= sh) continue;
      const sRow = sy * sw * 4;
      const dRow = y * tw * 4;
      for (let x = x0; x < x1; x++) {
        const sx = x - rx;
        if (sx < 0 || sx >= sw) continue;
        const s = sRow + sx * 4;
        const a = src[s + 3];
        if (a === 0) continue;
        const d = dRow + x * 4;
        if (a === 255) {
          dst[d] = src[s];
          dst[d + 1] = src[s + 1];
          dst[d + 2] = src[s + 2];
          dst[d + 3] = 255;
        } else {
          const sa = a / 255;
          const da = (dst[d + 3] / 255) * (1 - sa);
          const oa = sa + da;
          dst[d] = Math.round((src[s] * sa + dst[d] * da) / oa);
          dst[d + 1] = Math.round((src[s + 1] * sa + dst[d + 1] * da) / oa);
          dst[d + 2] = Math.round((src[s + 2] * sa + dst[d + 2] * da) / oa);
          dst[d + 3] = Math.round(oa * 255);
        }
      }
    }
    return;
  }

  const fx = sw / dw;
  const fy = sh / dh;
  for (let y = y0; y < y1; y++) {
    const sy = Math.min(sh - 1, Math.max(0, Math.floor((y + 0.5 - dy) * fy)));
    const sRow = sy * sw * 4;
    const dRow = y * tw * 4;
    for (let x = x0; x < x1; x++) {
      const sx = Math.min(sw - 1, Math.max(0, Math.floor((x + 0.5 - dx) * fx)));
      const s = sRow + sx * 4;
      const a = Math.round(src[s + 3] * opacity);
      if (a === 0) continue;
      const d = dRow + x * 4;
      if (a >= 255) {
        dst[d] = src[s];
        dst[d + 1] = src[s + 1];
        dst[d + 2] = src[s + 2];
        dst[d + 3] = 255;
      } else {
        const sa = a / 255;
        const da = (dst[d + 3] / 255) * (1 - sa);
        const oa = sa + da;
        dst[d] = Math.round((src[s] * sa + dst[d] * da) / oa);
        dst[d + 1] = Math.round((src[s + 1] * sa + dst[d + 1] * da) / oa);
        dst[d + 2] = Math.round((src[s + 2] * sa + dst[d + 2] * da) / oa);
        dst[d + 3] = Math.round(oa * 255);
      }
    }
  }
}

function decodeRasterPixels(drawing, skia) {
  if (!drawing) return null;
  if (drawing.kind === 'rgba-raster' && drawing.pixels && drawing.width > 0 && drawing.height > 0) {
    return { width: drawing.width, height: drawing.height, pixels: drawing.pixels };
  }
  if (drawing.kind === 'raster' && typeof drawing.dataURL === 'string' && skia?.CanvasKit) {
    const idx = drawing.dataURL.indexOf(',');
    if (idx < 0) return null;
    const raw = Buffer.from(drawing.dataURL.slice(idx + 1), 'base64');
    const CK = skia.CanvasKit;
    const img = CK.MakeImageFromEncoded(raw);
    if (!img) return null;
    try {
      const w = img.width();
      const h = img.height();
      const px = img.readPixels(0, 0, {
        width: w,
        height: h,
        colorType: CK.ColorType.RGBA_8888,
        alphaType: CK.AlphaType.Unpremul,
        colorSpace: CK.ColorSpace.SRGB,
      });
      return px ? { width: w, height: h, pixels: px } : null;
    } finally {
      img.delete();
    }
  }
  return null;
}

/**
 * Draw fallback Skia primitives for any View whose subtree was NOT already captured into an ancestor contentRaster.
 */
function paintUncapturedView(dst, tw, th, view, left, top, right, bottom, scaleX, scaleY, skia) {
  const x = left * scaleX;
  const y = top * scaleY;
  const w = Math.max(0, (right - left) * scaleX);
  const h = Math.max(0, (bottom - top) * scaleY);
  if (w <= 0 || h <= 0) return;

  const alpha = Number.isFinite(view.renderAlpha) ? Math.max(0, Math.min(1, view.renderAlpha)) : 1;

  const bg = parseCssArgb(view.background);
  if (bg !== null) {
    const [r, g, b, a] = argbBytes(bg);
    fillRect(dst, tw, th, x, y, w, h, r, g, b, Math.round(a * alpha));
  }

  const drawLayer = decodeRasterPixels(view.drawableSVG, skia);
  if (drawLayer) {
    blitRgba(dst, tw, th, drawLayer.pixels, drawLayer.width, drawLayer.height, x, y, w, h, alpha);
  }

  const textLayer = decodeRasterPixels(view.textRaster, skia);
  if (textLayer) {
    const pad = view.textPadding || view.compoundPadding || view.padding || {};
    const tx = (left + (pad.left || 0)) * scaleX;
    const ty = (top + (pad.top || 0) + (view.textOffsetY || 0) + (view.textParagraph?.padTop || 0)) * scaleY;
    const ps = view.textRaster.pixelScale || 1;
    blitRgba(dst, tw, th, textLayer.pixels, textLayer.width, textLayer.height, tx, ty, (textLayer.width / ps) * scaleX, (textLayer.height / ps) * scaleY, alpha);
  } else if (skia?.CanvasKit && (view.kind === 'text' || view.kind === 'button' || view.kind === 'input' || view.kind === 'check')) {
    const text = String(view.ellipsizedText ?? view.displayText ?? view.text ?? view.hint ?? '');
    if (text && !view.textInContent) {
      drawSkiaTextOntoRgba(dst, tw, th, skia, view, text, x, y, w, h, scaleX, scaleY, alpha);
    }
  }
}

function drawSkiaTextOntoRgba(dst, tw, th, skia, view, text, x, y, w, h, scaleX, scaleY, alpha) {
  const CK = skia.CanvasKit;
  const sw = Math.max(1, Math.min(tw, Math.ceil(w)));
  const sh = Math.max(1, Math.min(th, Math.ceil(h)));
  const surface = CK.MakeSurface(sw, sh);
  if (!surface) return;
  try {
    const canvas = surface.getCanvas();
    canvas.clear(CK.TRANSPARENT);
    const paint = new CK.Paint();
    paint.setAntiAlias(true);
    const tc = parseCssArgb(view.textColor) ?? 0xff202124;
    const [r, g, b, a] = argbBytes(tc);
    paint.setColor(CK.Color(r, g, b, (a / 255) * alpha));
    const weight = view.textFontWeight ?? ((view.textStyle & 1) ? 700 : 400);
    const italic = !!view.textFontItalic || !!(view.textStyle & 2);
    const face = skia.selectTypeface ? skia.selectTypeface(weight, italic) : skia.typeface;
    const fontSize = Math.max(8, Math.min(96, (view.textSize || 14) * scaleY));
    const font = new CK.Font(face, fontSize);
    const pad = view.textPadding || view.padding || { left: 8, top: 8 };
    const tx = (pad.left || 4) * scaleX;
    const ty = ((pad.top || 4) + (view.textOffsetY || 0)) * scaleY + fontSize * 0.85;
    try {
      canvas.drawText(text, tx, ty, paint, font);
    } finally {
      font.delete();
      paint.delete();
    }
    const img = surface.makeImageSnapshot();
    try {
      const px = img.readPixels(0, 0, {
        width: sw,
        height: sh,
        colorType: CK.ColorType.RGBA_8888,
        alphaType: CK.AlphaType.Unpremul,
        colorSpace: CK.ColorSpace.SRGB,
      });
      if (px) blitRgba(dst, tw, th, px, sw, sh, x, y, sw, sh, 1);
    } finally {
      img.delete();
    }
  } finally {
    surface.delete();
  }
}

let cachedClock = null;
function getStatusClockRaster(skia, heightPx, lightFg) {
  if (!skia?.CanvasKit) return null;
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  const text = `${hh}:${mm}`;
  const sh = Math.max(12, Math.round(heightPx));
  const key = `${text}|${sh}|${lightFg ? 1 : 0}`;
  if (cachedClock && cachedClock.key === key) return cachedClock;

  const CK = skia.CanvasKit;
  const sw = Math.max(44, Math.round(sh * 2.4));
  const surface = CK.MakeSurface(sw, sh);
  if (!surface) return null;
  try {
    const canvas = surface.getCanvas();
    canvas.clear(CK.TRANSPARENT);
    const paint = new CK.Paint();
    paint.setAntiAlias(true);
    const c = lightFg ? 30 : 245;
    paint.setColor(CK.Color(c, c, c, 0.92));
    const face = skia.selectTypeface ? skia.selectTypeface(500, false) : skia.typeface;
    const fontSize = Math.max(9, Math.round(sh * 0.52));
    const font = new CK.Font(face, fontSize);
    try {
      canvas.drawText(text, 2, Math.round(sh * 0.72), paint, font);
    } finally {
      font.delete();
      paint.delete();
    }
    const img = surface.makeImageSnapshot();
    try {
      const px = img.readPixels(0, 0, {
        width: sw,
        height: sh,
        colorType: CK.ColorType.RGBA_8888,
        alphaType: CK.AlphaType.Unpremul,
        colorSpace: CK.ColorSpace.SRGB,
      });
      if (!px) return null;
      cachedClock = { key, width: sw, height: sh, pixels: Uint8Array.from(px) };
      return cachedClock;
    } finally {
      img.delete();
    }
  } finally {
    surface.delete();
  }
}

/**
 * Composites an Android VM snapshot into a clean `width x height` RGBA8 Uint8Array.
 */
export function compositeSnapshotRgba(snapshot, { width = 390, height = 844, skia = null, darkTheme = false } = {}) {
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  const pixels = new Uint8Array(w * h * 4);

  const roots = Array.isArray(snapshot?.views) ? snapshot.views : [];
  const main = roots[0] ?? null;
  const bars = snapshot?.systemBars ?? null;

  // Logical screen size in dp
  const screenW = bars?.widthDp || (main?.bounds ? main.bounds.right - main.bounds.left : w);
  const screenH = bars?.heightDp || (main?.bounds ? main.bounds.bottom - main.bounds.top : h);
  const scaleX = w / Math.max(1, screenW);
  const scaleY = h / Math.max(1, screenH);
  const contentFrame = bars?.contentFrame ?? { left: 0, top: 0, right: screenW, bottom: screenH };

  // 1. Fill window background
  let bgArgb = darkTheme ? 0xff121212 : 0xfffafafa;
  if (main?.windowBackground?.kind === 'color' && Number.isFinite(main.windowBackground.argb)) {
    bgArgb = main.windowBackground.argb >>> 0;
  }
  const [br, bg, bb, ba] = argbBytes(bgArgb);
  fillRect(pixels, w, h, 0, 0, w, h, br, bg, bb, ba || 255);

  // 2. Render each visible window in WindowManager Z-order (Activity first, then Dialogs/Popups)
  for (let wi = 0; wi < roots.length; wi++) {
    const root = roots[wi];
    const surface = root?.windowSurface ?? null;
    if (surface && surface.visible === false) continue;

    // Modal dim backdrop for dialogs/popups above the Activity
    if (wi > 0 && surface?.modal) {
      fillRect(pixels, w, h, 0, 0, w, h, 0, 0, 0, 115);
    }

    const baseX = wi === 0 ? contentFrame.left : (surface?.x ?? contentFrame.left);
    const baseY = wi === 0 ? contentFrame.top : (surface?.y ?? contentFrame.top);
    const rootLeft = root.bounds?.left ?? 0;
    const rootTop = root.bounds?.top ?? 0;

    // For dialogs, fill dialog window background if solid color
    if (wi > 0 && root.bounds && root.windowBackground?.kind === 'color' && Number.isFinite(root.windowBackground.argb)) {
      const [dr, dg, db, da] = argbBytes(root.windowBackground.argb);
      fillRect(
        pixels, w, h,
        baseX * scaleX, baseY * scaleY,
        (root.bounds.right - root.bounds.left) * scaleX,
        (root.bounds.bottom - root.bounds.top) * scaleY,
        dr, dg, db, da
      );
    }

    const walk = (view, px, py, depth) => {
      if (!view || depth > 96) return;
      if ((view.visibility ?? 0) !== 0) return;

      const b = view.bounds ?? null;
      const left = b ? px + b.left : px;
      const top = b ? py + b.top : py;
      const right = b ? left + (b.right - b.left) : left;
      const bottom = b ? top + (b.bottom - b.top) : top;
      const vw = right - left;
      const vh = bottom - top;
      const opacity = Number.isFinite(view.renderAlpha) ? Math.max(0, Math.min(1, view.renderAlpha)) : 1;

      const content = view.contentRaster && view.contentRaster.drawCalls !== 0
        ? decodeRasterPixels(view.contentRaster, skia)
        : null;

      if (content && vw > 0 && vh > 0) {
        blitRgba(
          pixels, w, h,
          content.pixels, content.width, content.height,
          left * scaleX, top * scaleY, vw * scaleX, vh * scaleY,
          opacity
        );
      } else if (b && !view.canvasChildrenCaptured) {
        paintUncapturedView(pixels, w, h, view, left, top, right, bottom, scaleX, scaleY, skia);
      }

      // If this View already captured its entire subtree into contentRaster, skip child DOM paints
      if (!view.canvasChildrenCaptured) {
        const sx = Number.isFinite(view.scrollX) ? view.scrollX : 0;
        const sy = Number.isFinite(view.scrollY) ? view.scrollY : 0;
        for (const child of view.children ?? []) {
          walk(child, left - sx, top - sy, depth + 1);
        }
      }

      // Overlay / foreground rasters on top
      for (const extra of [view.overlaySVG, view.foregroundSVG]) {
        const layer = decodeRasterPixels(extra, skia);
        if (layer && vw > 0 && vh > 0) {
          blitRgba(pixels, w, h, layer.pixels, layer.width, layer.height, left * scaleX, top * scaleY, vw * scaleX, vh * scaleY, opacity);
        }
      }
    };

    walk(root, baseX - rootLeft, baseY - rootTop, 0);
  }

  // 3. Draw Android System Bars (status bar + bottom gesture bar) cleanly
  if (bars) {
    if (bars.status?.visible && bars.status.height > 0) {
      const sh = bars.status.height * scaleY;
      const [sr, sg, sb, sa] = argbBytes(bars.status.color ?? 0x00000000);
      if (sa > 0) fillRect(pixels, w, h, 0, 0, w, sh, sr, sg, sb, sa);
      // Crisp cached status bar clock on top-left
      const clock = getStatusClockRaster(skia, sh, !!bars.status.light);
      if (clock) {
        blitRgba(pixels, w, h, clock.pixels, clock.width, clock.height, Math.round(12 * scaleX), 0, clock.width, clock.height, 1);
      }
      // Subtle status bar indicators (battery pill on top-right)
      const fg = bars.status.light ? 30 : 245;
      const pillY = Math.round(sh * 0.32);
      const pillH = Math.max(4, Math.round(sh * 0.36));
      fillRect(pixels, w, h, w - 30 * scaleX, pillY, 16 * scaleX, pillH, fg, fg, fg, 190);
      fillRect(pixels, w, h, w - 13 * scaleX, pillY + Math.round(pillH * 0.25), 2 * scaleX, Math.max(2, Math.round(pillH * 0.5)), fg, fg, fg, 190);
      // Signal bars
      for (let i = 0; i < 4; i++) {
        const bh = Math.max(2, Math.round(pillH * (0.35 + i * 0.22)));
        fillRect(pixels, w, h, w - (52 - i * 4.5) * scaleX, pillY + pillH - bh, 2.5 * scaleX, bh, fg, fg, fg, 185);
      }
    }
    if (bars.nav?.visible && bars.nav.thickness > 0) {
      const nh = bars.nav.thickness * scaleY;
      const ny = h - nh;
      const [nr, ng, nb, na] = argbBytes(bars.nav.color ?? 0x00000000);
      if (na > 0) fillRect(pixels, w, h, 0, ny, w, nh, nr, ng, nb, na);
      // Gesture navigation handle pill
      const fg = bars.nav.light ? 40 : 235;
      const handleW = Math.round(w * 0.34);
      const handleH = Math.max(3, Math.round(4 * scaleY));
      fillRect(pixels, w, h, Math.round((w - handleW) / 2), Math.round(ny + (nh - handleH) / 2), handleW, handleH, fg, fg, fg, 165);
    }
  }

  return { width: w, height: h, pixels };
}

// ---- Fast PNG Encoder (Skia native first, pure-Node zlib fallback) ------------------------------------------

let crcTable = null;
function crc32Bytes(buf) {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      crcTable[i] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) crc = crcTable[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const out = Buffer.allocUnsafe(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32Bytes(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

export function encodeRgbaToPng(rgba, width, height, skia = null) {
  if (skia?.CanvasKit) {
    const CK = skia.CanvasKit;
    try {
      const img = CK.MakeImage(
        {
          width,
          height,
          colorType: CK.ColorType.RGBA_8888,
          alphaType: CK.AlphaType.Unpremul,
          colorSpace: CK.ColorSpace.SRGB,
        },
        rgba,
        width * 4
      );
      if (img) {
        try {
          const encoded = img.encodeToBytes(CK.ImageFormat.PNG, 100);
          if (encoded && encoded.length > 8) return Buffer.from(encoded);
        } finally {
          img.delete();
        }
      }
    } catch {
      // fall through to zlib PNG encoder
    }
  }

  const stride = width * 4;
  const raw = Buffer.allocUnsafe((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowOff = y * (stride + 1);
    raw[rowOff] = 0; // filter: None
    raw.set(rgba.subarray(y * stride, y * stride + stride), rowOff + 1);
  }
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const idat = deflateSync(raw, { level: 1 });
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

// ---- Accurate Coordinate Hit-Testing (Screen coords -> Android View / Compose owner) -----------------------

/**
 * Converts screen-space coordinates `(x, y)` in `[0..frameWidth, 0..frameHeight]` to Android dp coordinates
 * and locates the deepest visible View (and its ancestor chain) inside the topmost active window.
 */
export function hitTestSnapshot(snapshot, x, y, frameWidth, frameHeight) {
  const roots = Array.isArray(snapshot?.views) ? snapshot.views : [];
  if (!roots.length) return null;

  const bars = snapshot?.systemBars ?? null;
  const main = roots[0];
  const screenW = bars?.widthDp || (main?.bounds ? main.bounds.right - main.bounds.left : frameWidth);
  const screenH = bars?.heightDp || (main?.bounds ? main.bounds.bottom - main.bounds.top : frameHeight);
  const dpX = x * (screenW / Math.max(1, frameWidth));
  const dpY = y * (screenH / Math.max(1, frameHeight));
  const contentFrame = bars?.contentFrame ?? { left: 0, top: 0, right: screenW, bottom: screenH };

  // Find floor window (modal dialogs block lower windows)
  let floor = 0;
  for (let i = 0; i < roots.length; i++) {
    if (roots[i]?.windowSurface?.modal && roots[i].windowSurface.visible !== false) floor = i;
  }

  // Test windows topmost first
  for (let wi = roots.length - 1; wi >= floor; wi--) {
    const root = roots[wi];
    const surface = root?.windowSurface ?? null;
    if (surface && surface.visible === false) continue;

    const baseX = wi === 0 ? contentFrame.left : (surface?.x ?? contentFrame.left);
    const baseY = wi === 0 ? contentFrame.top : (surface?.y ?? contentFrame.top);
    const rootLeft = root.bounds?.left ?? 0;
    const rootTop = root.bounds?.top ?? 0;

    const chain = [];
    const visit = (view, px, py, depth) => {
      if (!view || depth > 96) return null;
      if ((view.visibility ?? 0) !== 0) return null;
      const b = view.bounds ?? null;
      const left = b ? px + b.left : px;
      const top = b ? py + b.top : py;
      const right = b ? left + (b.right - b.left) : left + screenW;
      const bottom = b ? top + (b.bottom - b.top) : top + screenH;
      if (b && (dpX < left || dpX > right || dpY < top || dpY > bottom)) return null;

      const entry = { view, left, top, right, bottom, localX: dpX - left, localY: dpY - top };
      chain.push(entry);

      const sx = Number.isFinite(view.scrollX) ? view.scrollX : 0;
      const sy = Number.isFinite(view.scrollY) ? view.scrollY : 0;
      const children = view.children ?? [];
      for (let i = children.length - 1; i >= 0; i--) {
        const hit = visit(children[i], left - sx, top - sy, depth + 1);
        if (hit) return hit;
      }
      return b ? entry : null;
    };

    const deepest = visit(root, baseX - rootLeft, baseY - rootTop, 0);
    if (deepest) {
      return {
        dpX,
        dpY,
        windowIndex: wi,
        deepest,
        chain: [...chain].reverse(), // innermost -> root
      };
    }
  }
  return null;
}

/** Find first scrollable View in the snapshot (for fallback scroll dispatch). */
export function findScrollableView(snapshot) {
  const roots = Array.isArray(snapshot?.views) ? snapshot.views : [];
  let floor = 0;
  for (let i = 0; i < roots.length; i++) {
    if (roots[i]?.windowSurface?.modal && roots[i].windowSurface.visible !== false) floor = i;
  }
  for (let wi = roots.length - 1; wi >= floor; wi--) {
    const queue = [roots[wi]];
    while (queue.length) {
      const v = queue.shift();
      if (!v || (v.visibility ?? 0) !== 0) continue;
      if (v.kind === 'scroll' || v.selfScroll) return v;
      for (const c of v.children ?? []) queue.push(c);
    }
  }
  return null;
}
