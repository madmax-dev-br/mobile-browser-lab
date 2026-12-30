// High-fidelity headless Android framebuffer compositor, PNG encoder, and coordinate hit-tester.
// Zero DOM dependencies — runs directly in Node.js on macOS and Linux using Skia CanvasKit CPU MakeSurface
// (with a pure-JS fallback when CanvasKit is unavailable).
import { deflateSync, crc32 as nodeCrc32 } from 'node:zlib';

// ---- Color helpers ------------------------------------------------------------------------------------------

function parseCssArgb(color) {
  if (typeof color === 'number' && Number.isFinite(color)) return color >>> 0;
  if (typeof color !== 'string') return null;
  const s = color.trim();
  if (/^#[0-9a-f]{8}$/i.test(s)) return parseInt(s.slice(1), 16) >>> 0;
  if (/^#[0-9a-f]{6}$/i.test(s)) return (0xff000000 | parseInt(s.slice(1), 16)) >>> 0;
  const m = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i.exec(s);
  if (m) {
    const r = Math.max(0, Math.min(255, Math.round(Number(m[1]))));
    const g = Math.max(0, Math.min(255, Math.round(Number(m[2]))));
    const b = Math.max(0, Math.min(255, Math.round(Number(m[3]))));
    const a = m[4] !== undefined ? Math.max(0, Math.min(255, Math.round(Number(m[4]) * 255))) : 255;
    return (((a << 24) | (r << 16) | (g << 8) | b) >>> 0);
  }
  return null;
}

function argbBytes(argb) {
  const u = argb >>> 0;
  return [(u >>> 16) & 255, (u >>> 8) & 255, u & 255, (u >>> 24) & 255];
}

function argbToCk(CK, argb, alphaMul = 1) {
  const [r, g, b, a] = argbBytes(argb);
  return CK.Color(r, g, b, Math.max(0, Math.min(1, (a / 255) * alphaMul)));
}

// ---- Screen geometry helper (shared by compositor + hitTestSnapshot + native-adapter) -----------------------

export function screenDimensionsOf(snapshot, fallbackW = 390, fallbackH = 844) {
  const roots = Array.isArray(snapshot?.views) ? snapshot.views : [];
  const main = roots.find(v => !v?.windowSurface) ?? roots[0] ?? null;
  const bars = snapshot?.systemBars ?? null;
  const screenW = Math.max(1, Number(bars?.widthDp) || (main?.bounds ? main.bounds.right - main.bounds.left : fallbackW));
  const screenH = Math.max(1, Number(bars?.heightDp) || (main?.bounds ? main.bounds.bottom - main.bounds.top : fallbackH));
  const contentFrame = bars?.contentFrame ?? { left: 0, top: 0, right: screenW, bottom: screenH };
  return { screenW, screenH, contentFrame, bars, roots, main };
}

function formatDeviceClock(device) {
  try {
    const opts = { hour: '2-digit', minute: '2-digit', hour12: device?.hour24 === false };
    if (device?.timeZone) opts.timeZone = device.timeZone;
    const text = new Intl.DateTimeFormat(device?.locale || 'en-US', opts).format(new Date());
    return text.slice(0, 12);
  } catch {
    const now = new Date();
    return `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  }
}

// ---- Skia CanvasKit CPU Compositor --------------------------------------------------------------------------

function makeSkiaImage(CK, drawing, images) {
  if (!drawing || typeof drawing !== 'object') return null;
  let img = null;
  if (drawing.kind === 'rgba-raster') {
    const raw = drawing.pixels ?? drawing.image?.rgba ?? null;
    const rw = drawing.width || drawing.image?.width || 0;
    const rh = drawing.height || drawing.image?.height || 0;
    if (raw && rw > 0 && rh > 0 && raw.byteLength >= rw * rh * 4) {
      const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
      img = CK.MakeImage(
        {
          width: rw,
          height: rh,
          colorType: CK.ColorType.RGBA_8888,
          alphaType: CK.AlphaType.Unpremul,
          colorSpace: CK.ColorSpace.SRGB,
        },
        bytes,
        rw * 4
      );
    }
  } else if (drawing.kind === 'raster' && typeof drawing.dataURL === 'string') {
    const idx = drawing.dataURL.indexOf(',');
    if (idx >= 0) {
      const encoded = Buffer.from(drawing.dataURL.slice(idx + 1), 'base64');
      img = CK.MakeImageFromEncoded(encoded);
    }
  }
  if (img) images.push(img);
  return img;
}

function makeRgbaImage(CK, rgba, rw, rh, images) {
  if (!rgba || !(rw > 0 && rh > 0) || rgba.byteLength < rw * rh * 4) return null;
  const bytes = rgba instanceof Uint8Array ? rgba : new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength);
  const img = CK.MakeImage(
    {
      width: rw,
      height: rh,
      colorType: CK.ColorType.RGBA_8888,
      alphaType: CK.AlphaType.Unpremul,
      colorSpace: CK.ColorSpace.SRGB,
    },
    bytes,
    rw * 4
  );
  if (img) images.push(img);
  return img;
}

function compositeWithSkia(snapshot, { width, height, skia, darkTheme, glFrames, device, systemBars = true }) {
  const CK = skia.CanvasKit;
  const surface = CK.MakeSurface(width, height);
  if (!surface) return null;

  const images = [];
  const paints = [];
  const fonts = new Map();
  const paths = [];

  const paintOf = (argb, alphaMul = 1) => {
    const p = new CK.Paint();
    p.setAntiAlias(true);
    if (argb !== null && argb !== undefined) p.setColor(argbToCk(CK, argb, alphaMul));
    paints.push(p);
    return p;
  };

  const fontFor = (size, weight, italic) => {
    const clampedSize = Math.max(6, Math.min(200, Number(size) || 14));
    const w = Number.isFinite(weight) ? Math.max(100, Math.min(900, Math.round(weight))) : 400;
    const it = !!italic;
    const key = `${clampedSize.toFixed(1)}|${w}|${it ? 1 : 0}`;
    let font = fonts.get(key);
    if (!font) {
      let face = skia.typeface;
      try {
        if (typeof skia.selectTypeface === 'function') face = skia.selectTypeface(w, it);
      } catch {
        face = skia.typeface;
      }
      font = new CK.Font(face, clampedSize);
      fonts.set(key, font);
    }
    return font;
  };

  const measure = (font, text) => {
    if (!text) return 0;
    try {
      const ids = font.getGlyphIDs(text);
      const widths = font.getGlyphWidths(ids);
      let sum = 0;
      for (let i = 0; i < widths.length; i++) sum += widths[i];
      return sum;
    } catch {
      return text.length * (font.getSize?.() || 14) * 0.55;
    }
  };

  const wrapLines = (font, text, maxWidth) => {
    const out = [];
    for (const para of String(text).split('\n')) {
      if (!(maxWidth > 0)) {
        out.push(para);
        continue;
      }
      let line = '';
      for (const part of para.split(/(\s+)/)) {
        const candidate = line + part;
        if (line && measure(font, candidate.trimEnd()) > maxWidth + 0.5) {
          out.push(line.trimEnd());
          line = part.trimStart();
        } else {
          line = candidate;
        }
      }
      out.push(line);
    }
    return out;
  };

  const drawImageRect = (canvas, img, dx, dy, dw, dh, paint = null) => {
    if (!img || !(dw > 0 && dh > 0)) return;
    canvas.drawImageRectOptions(
      img,
      CK.LTRBRect(0, 0, img.width(), img.height()),
      CK.LTRBRect(dx, dy, dx + dw, dy + dh),
      CK.FilterMode.Linear,
      CK.MipmapMode.None,
      paint
    );
  };

  const drawRaster = (canvas, drawing, dx, dy, dw, dh) => {
    if (!drawing || !(dw > 0 && dh > 0)) return;
    const img = makeSkiaImage(CK, drawing, images);
    if (img) drawImageRect(canvas, img, dx, dy, dw, dh, null);
  };

  const drawCheckIndicator = (canvas, view, vw, vh, isCapturedOverlay = false) => {
    if (view.switchWidget || view.buttonSVG || view.indicator === false) return;
    const box = 18;
    const padLeft = view.padding?.left || 0;
    const padRight = view.padding?.right || 0;
    let x = padLeft + 4;

    if (isCapturedOverlay) {
      const hasText = Boolean(view.displayText || view.text);
      const textInset = view.compoundPadding?.left ?? view.textPadding?.left ?? padLeft;
      const textW = Number(view.textMetrics?.width) || (hasText ? String(view.displayText || view.text).length * Math.max(7, (view.textSize || 14) * 0.55) : 0);
      if (hasText && textInset < box + 6) {
        const horiz = (view.gravity > 0 ? view.gravity : 0x13) & 7;
        const textStart = horiz === 5
          ? vw - padRight - textW
          : horiz === 1
            ? (vw - textW) / 2
            : textInset;
        const textEnd = textStart + textW;
        if (textStart >= box + 8) {
          x = Math.max(2, padLeft + 4);
        } else if (vw - padRight - box - 4 >= textEnd + 8) {
          // Unified canvas drew label at x=0 without compound left inset; place indicator cleanly on the right
          x = vw - padRight - box - 4;
        } else {
          return;
        }
      }
    }

    const y = Math.round((vh - box) / 2);
    const accent = darkTheme ? 0xff4dd0e1 : 0xff00897b;
    const unchecked = darkTheme ? 0xffb0bec5 : 0xff6e757c;
    const p = paintOf(view.checked ? accent : unchecked);
    p.setStyle(view.checked ? CK.PaintStyle.Fill : CK.PaintStyle.Stroke);
    p.setStrokeWidth(2);
    canvas.drawRRect(CK.RRectXY(CK.LTRBRect(x, y, x + box, y + box), 2.5, 2.5), p);
    if (view.checked) {
      const mark = paintOf(0xffffffff);
      mark.setStyle(CK.PaintStyle.Stroke);
      mark.setStrokeWidth(2.2);
      mark.setStrokeCap?.(CK.StrokeCap.Round);
      mark.setStrokeJoin?.(CK.StrokeJoin.Round);
      canvas.drawLine(x + 4, y + 9.2, x + 7.8, y + 13, mark);
      canvas.drawLine(x + 7.8, y + 13, x + 14.2, y + 5.2, mark);
    }
  };

  const drawProgressFallback = (canvas, view, vw, vh) => {
    const trackColor = darkTheme ? 0xff3b3d46 : 0xffe2e6ec;
    const barColor = parseCssArgb(view.progressTint) ?? (darkTheme ? 0xff4dd0e1 : 0xff00897b);
    const barH = Math.max(4, Math.min(8, Math.round(vh * 0.35)));
    const y = (vh - barH) / 2;
    const r = barH / 2;
    canvas.drawRRect(CK.RRectXY(CK.LTRBRect(0, y, vw, y + barH), r, r), paintOf(trackColor));
    const max = Math.max(1, Number(view.max) || 100);
    const fraction = view.indeterminate ? 0.35 : Math.max(0, Math.min(1, (Number(view.progress) || 0) / max));
    if (fraction > 0) {
      canvas.drawRRect(CK.RRectXY(CK.LTRBRect(0, y, vw * fraction, y + barH), r, r), paintOf(barColor));
    }
  };

  const drawFallbackText = (canvas, view, vw, vh) => {
    const kind = view.kind;
    let text = String(view.ellipsizedText ?? view.displayText ?? view.text ?? '');
    let color = parseCssArgb(view.textColor) ?? (darkTheme ? 0xffe8eaed : 0xff202124);
    if (kind === 'input' && !text && view.hint) {
      text = String(view.hint);
      color = parseCssArgb(view.hintColor) ?? (darkTheme ? 0xff9aa0a6 : 0xff757575);
    }
    if (!text) return;
    if (view.textAllCaps || (kind === 'button' && view.textAllCaps !== false)) text = text.toUpperCase();
    const size = Math.min(200, view.textSize > 0 ? view.textSize : 14);
    const weight = (view.textStyle & 1) ? 700 : (Number(view.textFontWeight) || (kind === 'button' ? 500 : 400));
    const italic = !!(view.textStyle & 2) || !!view.textFontItalic;
    const font = fontFor(size, weight, italic);
    const metrics = font.getMetrics();
    const ascent = -metrics.ascent;
    const descent = metrics.descent;
    const pad = view.textPadding || (kind === 'check' && view.compoundPadding) || view.padding || {};
    const left = (pad.left || 0) + (kind === 'check' && !view.compoundPadding && !view.switchWidget ? 28 : 0);
    const right = Math.max(left + 1, vw - (pad.right || 0));
    const top = pad.top || 0;
    const bottom = Math.max(top + 1, vh - (pad.bottom || 0));
    const lineHeight = view.textLineHeight > 0 ? view.textLineHeight : Math.ceil(ascent + descent);
    const lines = kind === 'input' || view.singleLine ? [text.replace(/\n/g, ' ')] : wrapLines(font, text, right - left);
    const gravity = view.gravity > 0 ? view.gravity : kind === 'button' ? 0x11 : (kind === 'input' || kind === 'check') ? 0x10 : 0;
    const blockH = lines.length * lineHeight;
    const vertical = gravity & 0x70;
    const y0 = vertical === 0x10
      ? top + (bottom - top - blockH) / 2
      : vertical === 0x50
        ? bottom - blockH
        : top + (view.textOffsetY || 0);
    const p = paintOf(color);
    const horizontal = gravity & 7;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const lineW = measure(font, line);
      const x = ((gravity & 1) && horizontal !== 5 && horizontal !== 3)
        ? left + (right - left - lineW) / 2
        : horizontal === 5
          ? right - lineW
          : left;
      const baseline = y0 + i * lineHeight + (lineHeight - (ascent + descent)) / 2 + ascent;
      canvas.drawText(line, x, baseline, p, font);
    }
  };

  /**
   * Walks children inside a `canvasChildrenCaptured` (e.g. xmlUnifiedCanvas) subtree to overlay live surfaces
   * (GLES SurfaceView frames, WebView placeholders) and un-drawn native control indicators (CheckBox boxes,
   * focused EditText carets) matching apk-web's device-view.js renderNativeCanvasOverlays.
   */
  const visitCapturedOverlays = (canvas, view, depth) => {
    if (!view || depth > 96 || (view.visibility ?? 0) !== 0) return;
    const b = view.bounds;
    if (!b) return;
    const vw = b.right - b.left;
    const vh = b.bottom - b.top;
    if (vw <= 0 || vh <= 0) return;

    canvas.save();
    canvas.translate(b.left, b.top);
    if (Array.isArray(view.transformMatrix) && view.transformMatrix.length === 9) {
      canvas.concat(view.transformMatrix);
    }
    canvas.clipRect(CK.LTRBRect(0, 0, vw, vh), CK.ClipOp.Intersect, true);

    if (view.glSurface && glFrames) {
      const glFrame = glFrames.get(view.id);
      if (glFrame?.pixels) {
        const img = makeRgbaImage(CK, glFrame.pixels, glFrame.width, glFrame.height, images);
        if (img) drawImageRect(canvas, img, 0, 0, vw, vh, null);
      }
    }
    if (view.kind === 'check') {
      drawCheckIndicator(canvas, view, vw, vh, true);
    }
    if (view.kind === 'input' && view.focused) {
      const accent = darkTheme ? 0xff4dd0e1 : 0xff1a73e8;
      canvas.drawRect(CK.LTRBRect(2, vh - 2, vw - 2, vh), paintOf(accent));
    }

    if (Array.isArray(view.children) && view.children.length) {
      const pad = view.padding || {};
      const clipPad = view.kind !== 'scroll' && view.clipToPadding !== false && (pad.left || pad.top || pad.right || pad.bottom);
      canvas.save();
      if (clipPad) {
        canvas.clipRect(CK.LTRBRect(pad.left || 0, pad.top || 0, vw - (pad.right || 0), vh - (pad.bottom || 0)), CK.ClipOp.Intersect, true);
      }
      if (view.scrollX || view.scrollY) canvas.translate(-(view.scrollX || 0), -(view.scrollY || 0));
      for (const child of view.children) visitCapturedOverlays(canvas, child, depth + 1);
      canvas.restore();
    }
    canvas.restore();
  };

  try {
    const canvas = surface.getCanvas();
    const { screenW, screenH, contentFrame, bars, roots, main } = screenDimensionsOf(snapshot, width, height);
    const scaleX = width / screenW;
    const scaleY = height / screenH;

    canvas.scale(scaleX, scaleY);

    // 1. PhoneWindow background (color or drawable)
    let bgArgb = darkTheme ? 0xff121212 : 0xfffafafa;
    if (main?.windowBackground?.kind === 'color' && Number.isFinite(main.windowBackground.argb)) {
      bgArgb = main.windowBackground.argb >>> 0;
    }
    const [br, bg, bb, ba] = argbBytes(bgArgb);
    canvas.clear(CK.Color(br, bg, bb, (ba || 255) / 255));

    const frameW = Math.max(1, contentFrame.right - contentFrame.left);
    const frameH = Math.max(1, contentFrame.bottom - contentFrame.top);
    if (main?.windowBackground?.kind === 'drawable' && main.windowBackground.drawing) {
      drawRaster(canvas, main.windowBackground.drawing, contentFrame.left, contentFrame.top, frameW, frameH);
    }

    // 2. Render each visible window in Z-order
    const visit = (view, clip, depth) => {
      if (!view || depth > 96 || (view.visibility ?? 0) !== 0) return;
      const b = view.bounds;
      if (!b) return;
      const vw = b.right - b.left;
      const vh = b.bottom - b.top;
      if (vw <= 0 || vh <= 0) return;

      // Elevation shadow draws outside clipped view bounds
      if (view.shadow && Number.isFinite(view.shadow.margin)) {
        drawRaster(
          canvas,
          view.shadow,
          b.left - view.shadow.margin,
          b.top - view.shadow.margin,
          view.shadow.width,
          view.shadow.height
        );
      }

      canvas.save();
      canvas.translate(b.left, b.top);
      if (Array.isArray(view.transformMatrix) && view.transformMatrix.length === 9) {
        canvas.concat(view.transformMatrix);
      }
      if (clip) {
        canvas.clipRect(CK.LTRBRect(0, 0, vw, vh), CK.ClipOp.Intersect, true);
      }

      const alpha = Number.isFinite(view.renderAlpha) ? Math.max(0, Math.min(1, view.renderAlpha)) : 1;
      if (alpha < 0.999) {
        const layerPaint = paintOf(null);
        layerPaint.setAlphaf(alpha);
        canvas.saveLayer(layerPaint);
      }

      // (a) Background solid color
      const viewBg = parseCssArgb(view.background);
      if (viewBg !== null) {
        canvas.drawRect(CK.LTRBRect(0, 0, vw, vh), paintOf(viewBg));
      }

      // (b) Background Drawable raster
      if (view.drawableSVG) {
        drawRaster(canvas, view.drawableSVG, 0, 0, vw, vh);
      }

      // (c) WebView surface placeholder
      if (view.kind === 'webview') {
        canvas.drawRect(CK.LTRBRect(0, 0, vw, vh), paintOf(darkTheme ? 0xff1e1f24 : 0xfff5f6f8));
        if (view.webview?.url) {
          const wf = fontFor(12, 400, false);
          canvas.drawText(String(view.webview.url).slice(0, 48), 12, 22, paintOf(darkTheme ? 0xff9aa0a6 : 0xff5f6368), wf);
        }
      }

      // (d) OpenGL ES SurfaceView live frame
      if (view.glSurface && glFrames) {
        const glFrame = glFrames.get(view.id);
        if (glFrame?.pixels) {
          const img = makeRgbaImage(CK, glFrame.pixels, glFrame.width, glFrame.height, images);
          if (img) drawImageRect(canvas, img, 0, 0, vw, vh, null);
        }
      }

      const hasContent = !!(view.contentRaster && view.contentRaster.drawCalls !== 0);

      // (e) View.onDraw / unified Canvas / Compose contentRaster
      // Draw BEFORE children when !canvasChildrenCaptured (Android View.draw -> onDraw -> dispatchDraw)
      // or as the sole captured subtree surface when canvasChildrenCaptured is true.
      if (hasContent && !view.canvasChildrenCaptured) {
        drawRaster(canvas, view.contentRaster, 0, 0, vw, vh);
      }

      // (f) Uncaptured control fallbacks (CheckBox, ProgressBar, EditText underline, text)
      if (!view.canvasChildrenCaptured) {
        if (view.buttonSVG) {
          const bb2 = view.buttonBounds;
          if (bb2) drawRaster(canvas, view.buttonSVG, bb2.left, bb2.top, bb2.right - bb2.left, bb2.bottom - bb2.top);
          else drawRaster(canvas, view.buttonSVG, 0, 0, vw, vh);
        } else if (view.kind === 'check' && !hasContent) {
          drawCheckIndicator(canvas, view, vw, vh, false);
        }

        if (view.kind === 'progress' && !hasContent && !view.drawableSVG) {
          drawProgressFallback(canvas, view, vw, vh);
        }

        if (view.kind === 'input' && !hasContent) {
          const lineCol = view.focused ? (darkTheme ? 0xff4dd0e1 : 0xff1a73e8) : (darkTheme ? 0xff5f6368 : 0xffbdc1c6);
          canvas.drawRect(CK.LTRBRect(2, vh - (view.focused ? 2 : 1), vw - 2, vh), paintOf(lineCol));
        }

        if (view.textRaster && !view.textInContent) {
          const pad = view.textPadding || view.compoundPadding || view.padding || {};
          const tx = pad.left || 0;
          const ty = (pad.top || 0) + (view.textOffsetY || 0) + (view.textParagraph?.padTop || 0);
          const ps = view.textRaster.pixelScale || 1;
          drawRaster(canvas, view.textRaster, tx, ty, view.textRaster.width / ps, view.textRaster.height / ps);
        } else if (['text', 'button', 'input', 'check'].includes(view.kind) && !view.textInContent && !hasContent) {
          drawFallbackText(canvas, view, vw, vh);
        }
      }

      // (g) Children (with proper padding & scroll viewport clipping)
      if (!view.canvasChildrenCaptured && Array.isArray(view.children) && view.children.length) {
        const pad = view.padding || {};
        const isScroll = view.kind === 'scroll' || view.selfScroll;
        const clipPadding = !isScroll && view.clipToPadding !== false && (pad.left || pad.top || pad.right || pad.bottom);
        canvas.save();
        if (isScroll) {
          canvas.clipRect(CK.LTRBRect(0, 0, vw, vh), CK.ClipOp.Intersect, true);
        } else if (clipPadding) {
          canvas.clipRect(CK.LTRBRect(pad.left || 0, pad.top || 0, vw - (pad.right || 0), vh - (pad.bottom || 0)), CK.ClipOp.Intersect, true);
        }
        if (view.scrollX || view.scrollY) {
          canvas.translate(-(view.scrollX || 0), -(view.scrollY || 0));
        }
        for (const child of view.children) {
          visit(child, view.clipChildren !== false, depth + 1);
        }
        canvas.restore();
      } else if (hasContent && view.canvasChildrenCaptured) {
        // Captured unified XML / Compose surface + live overlays (GL SurfaceView, CheckBox boxes, focused caret)
        drawRaster(canvas, view.contentRaster, 0, 0, vw, vh);
        if (Array.isArray(view.children) && view.children.length) {
          const pad = view.padding || {};
          const clipPad = view.kind !== 'scroll' && view.clipToPadding !== false && (pad.left || pad.top || pad.right || pad.bottom);
          canvas.save();
          if (clipPad) {
            canvas.clipRect(CK.LTRBRect(pad.left || 0, pad.top || 0, vw - (pad.right || 0), vh - (pad.bottom || 0)), CK.ClipOp.Intersect, true);
          }
          if (view.scrollX || view.scrollY) canvas.translate(-(view.scrollX || 0), -(view.scrollY || 0));
          for (const child of view.children) visitCapturedOverlays(canvas, child, depth + 1);
          canvas.restore();
        }
      }

      // (h) Overlay & Foreground drawables on top of children
      if (view.overlaySVG) {
        drawRaster(canvas, view.overlaySVG, 0, 0, vw, vh);
      }
      if (view.foregroundSVG) {
        const fb = view.foregroundBounds;
        if (fb) drawRaster(canvas, view.foregroundSVG, fb.left, fb.top, fb.right - fb.left, fb.bottom - fb.top);
        else drawRaster(canvas, view.foregroundSVG, 0, 0, vw, vh);
      }

      if (alpha < 0.999) canvas.restore();
      canvas.restore();
    };

    for (let wi = 0; wi < roots.length; wi++) {
      const root = roots[wi];
      const surfaceInfo = root?.windowSurface ?? null;
      if (surfaceInfo && surfaceInfo.visible === false) continue;

      if (wi > 0 && surfaceInfo?.modal) {
        const dim = Number.isFinite(surfaceInfo.dimAmount) ? Math.max(0, Math.min(1, surfaceInfo.dimAmount)) : 0.45;
        if (dim > 0) {
          canvas.drawRect(CK.LTRBRect(0, 0, screenW, screenH), paintOf(0xff000000, dim));
        }
      }

      const baseX = wi === 0 ? contentFrame.left : (surfaceInfo?.x ?? contentFrame.left);
      const baseY = wi === 0 ? contentFrame.top : (surfaceInfo?.y ?? contentFrame.top);
      const rootLeft = root.bounds?.left ?? 0;
      const rootTop = root.bounds?.top ?? 0;

      canvas.save();
      canvas.translate(baseX - rootLeft, baseY - rootTop);
      if (wi > 0 && root.bounds) {
        const dw = root.bounds.right - root.bounds.left;
        const dh = root.bounds.bottom - root.bounds.top;
        if (root.windowBackground?.kind === 'color' && Number.isFinite(root.windowBackground.argb)) {
          canvas.drawRect(CK.LTRBRect(rootLeft, rootTop, rootLeft + dw, rootTop + dh), paintOf(root.windowBackground.argb >>> 0));
        } else if (root.windowBackground?.kind === 'drawable' && root.windowBackground.drawing) {
          drawRaster(canvas, root.windowBackground.drawing, rootLeft, rootTop, dw, dh);
        }
      }
      visit(root, false, 0);
      canvas.restore();
    }

    // 3. Android System Bars (status bar + gesture or 3-button navigation bar)
    if (systemBars && bars) {
      if (bars.status?.visible && bars.status.height > 0) {
        const sh = bars.status.height;
        const scol = (bars.status.color ?? 0x00000000) >>> 0;
        if ((scol >>> 24) > 0) canvas.drawRect(CK.LTRBRect(0, 0, screenW, sh), paintOf(scol));

        const fgRgb = bars.status.light ? 0xff1e1e1e : 0xfff5f5f5;
        const clockFont = fontFor(Math.max(10, Math.min(14, sh * 0.52)), 500, false);
        canvas.drawText(formatDeviceClock(device), 12, Math.round(sh * 0.72), paintOf(fgRgb, 0.92), clockFont);

        // Battery icon reflecting device.battery.level
        const pillY = Math.round(sh * 0.30);
        const pillH = Math.max(6, Math.round(sh * 0.38));
        const batLevel = Math.max(0, Math.min(100, Number(device?.battery?.level ?? 80))) / 100;
        const batX = screenW - 30;
        const outline = paintOf(fgRgb, 0.85);
        outline.setStyle(CK.PaintStyle.Stroke);
        outline.setStrokeWidth(1.2);
        canvas.drawRRect(CK.RRectXY(CK.LTRBRect(batX, pillY, batX + 17, pillY + pillH), 1.5, 1.5), outline);
        canvas.drawRect(CK.LTRBRect(batX + 18, pillY + pillH * 0.25, batX + 19.8, pillY + pillH * 0.75), paintOf(fgRgb, 0.85));
        if (batLevel > 0) {
          canvas.drawRect(CK.LTRBRect(batX + 1.5, pillY + 1.5, batX + 1.5 + 14 * batLevel, pillY + pillH - 1.5), paintOf(fgRgb, 0.9));
        }

        // Signal bars (dimmed when offline)
        const online = device?.connectivity !== 'offline';
        for (let i = 0; i < 4; i++) {
          const bh = Math.max(2, pillH * (0.35 + i * 0.22));
          canvas.drawRect(
            CK.LTRBRect(screenW - (52 - i * 4.5), pillY + pillH - bh, screenW - (52 - i * 4.5) + 2.5, pillY + pillH),
            paintOf(fgRgb, online ? 0.85 : 0.25)
          );
        }
      }

      if (bars.nav?.visible && bars.nav.thickness > 0) {
        const t = bars.nav.thickness;
        const side = bars.nav.side || 'bottom';
        const ncol = (bars.nav.color ?? 0x00000000) >>> 0;
        const navRect = side === 'right'
          ? CK.LTRBRect(screenW - t, 0, screenW, screenH)
          : side === 'left'
            ? CK.LTRBRect(0, 0, t, screenH)
            : CK.LTRBRect(0, screenH - t, screenW, screenH);
        if ((ncol >>> 24) > 0) canvas.drawRect(navRect, paintOf(ncol));

        const fgRgb = bars.nav.light ? 0xff282828 : 0xffebebeb;
        if (side === 'bottom') {
          const ny = screenH - t;
          if (device?.navigation === 'buttons' || bars.nav.mode === 'buttons') {
            // 3-button Android navigation icons: Back triangle, Home circle, Recents square
            const cy = ny + t / 2;
            const stroke = paintOf(fgRgb, 0.78);
            stroke.setStyle(CK.PaintStyle.Stroke);
            stroke.setStrokeWidth(1.6);
            // Back
            const backX = screenW * 0.24;
            canvas.drawLine(backX + 5, cy - 6, backX - 5, cy, stroke);
            canvas.drawLine(backX - 5, cy, backX + 5, cy + 6, stroke);
            canvas.drawLine(backX + 5, cy + 6, backX + 5, cy - 6, stroke);
            // Home
            canvas.drawCircle(screenW * 0.5, cy, 6, stroke);
            // Recents
            const recX = screenW * 0.76;
            canvas.drawRRect(CK.RRectXY(CK.LTRBRect(recX - 5.5, cy - 5.5, recX + 5.5, cy + 5.5), 1.8, 1.8), stroke);
          } else {
            // Gesture navigation handle pill
            const handleW = screenW * 0.34;
            const handleH = 4;
            canvas.drawRRect(
              CK.RRectXY(
                CK.LTRBRect((screenW - handleW) / 2, ny + (t - handleH) / 2, (screenW + handleW) / 2, ny + (t + handleH) / 2),
                2,
                2
              ),
              paintOf(fgRgb, 0.65)
            );
          }
        }
      }
    }

    const snap = surface.makeImageSnapshot();
    try {
      const px = snap.readPixels(0, 0, {
        width,
        height,
        colorType: CK.ColorType.RGBA_8888,
        alphaType: CK.AlphaType.Unpremul,
        colorSpace: CK.ColorSpace.SRGB,
      });
      if (!px) return null;
      return { width, height, pixels: px instanceof Uint8Array ? px : new Uint8Array(px) };
    } finally {
      snap.delete();
    }
  } finally {
    for (const p of paths) p.delete();
    for (const f of fonts.values()) f.delete();
    for (const p of paints) p.delete();
    for (const img of images) img.delete();
    surface.delete();
  }
}

// ---- Pure-JS Software Fallback (only when Skia CanvasKit is absent) -----------------------------------------

function fillRectJs(buf, tw, th, x, y, w, h, r, g, b, a) {
  const x0 = Math.max(0, Math.round(x));
  const y0 = Math.max(0, Math.round(y));
  const x1 = Math.min(tw, Math.round(x + w));
  const y1 = Math.min(th, Math.round(y + h));
  if (x1 <= x0 || y1 <= y0 || a <= 0) return;
  if (a >= 255) {
    for (let row = y0; row < y1; row++) {
      let idx = (row * tw + x0) * 4;
      for (let col = x0; col < x1; col++, idx += 4) {
        buf[idx] = r; buf[idx + 1] = g; buf[idx + 2] = b; buf[idx + 3] = 255;
      }
    }
    return;
  }
  const sa = a / 255, inv = 1 - sa;
  for (let row = y0; row < y1; row++) {
    let idx = (row * tw + x0) * 4;
    for (let col = x0; col < x1; col++, idx += 4) {
      const da = (buf[idx + 3] / 255) * inv, oa = sa + da;
      if (oa <= 0) continue;
      buf[idx] = Math.round((r * sa + buf[idx] * da) / oa);
      buf[idx + 1] = Math.round((g * sa + buf[idx + 1] * da) / oa);
      buf[idx + 2] = Math.round((b * sa + buf[idx + 2] * da) / oa);
      buf[idx + 3] = Math.round(oa * 255);
    }
  }
}

function blitRgbaJs(dst, tw, th, src, sw, sh, dx, dy, dw, dh, opacity, clip) {
  if (!(sw > 0 && sh > 0 && dw > 0 && dh > 0) || opacity <= 0) return;
  const x0 = Math.max(clip.l, Math.round(dx));
  const y0 = Math.max(clip.t, Math.round(dy));
  const x1 = Math.min(clip.r, Math.round(dx + dw));
  const y1 = Math.min(clip.b, Math.round(dy + dh));
  if (x1 <= x0 || y1 <= y0) return;
  const fx = sw / dw, fy = sh / dh;
  for (let y = y0; y < y1; y++) {
    const sy = Math.min(sh - 1, Math.max(0, Math.floor((y + 0.5 - dy) * fy)));
    const sRow = sy * sw * 4, dRow = y * tw * 4;
    for (let x = x0; x < x1; x++) {
      const sx = Math.min(sw - 1, Math.max(0, Math.floor((x + 0.5 - dx) * fx)));
      const s = sRow + sx * 4, a = Math.round(src[s + 3] * opacity);
      if (a === 0) continue;
      const d = dRow + x * 4;
      if (a >= 255) {
        dst[d] = src[s]; dst[d + 1] = src[s + 1]; dst[d + 2] = src[s + 2]; dst[d + 3] = 255;
      } else {
        const sa = a / 255, da = (dst[d + 3] / 255) * (1 - sa), oa = sa + da;
        dst[d] = Math.round((src[s] * sa + dst[d] * da) / oa);
        dst[d + 1] = Math.round((src[s + 1] * sa + dst[d + 1] * da) / oa);
        dst[d + 2] = Math.round((src[s + 2] * sa + dst[d + 2] * da) / oa);
        dst[d + 3] = Math.round(oa * 255);
      }
    }
  }
}

function compositeFallbackJs(snapshot, { width, height, darkTheme, glFrames }) {
  const pixels = new Uint8Array(width * height * 4);
  const { screenW, screenH, contentFrame, roots, main } = screenDimensionsOf(snapshot, width, height);
  const scaleX = width / screenW, scaleY = height / screenH;
  let bgArgb = darkTheme ? 0xff121212 : 0xfffafafa;
  if (main?.windowBackground?.kind === 'color' && Number.isFinite(main.windowBackground.argb)) bgArgb = main.windowBackground.argb >>> 0;
  const [br, bg, bb, ba] = argbBytes(bgArgb);
  fillRectJs(pixels, width, height, 0, 0, width, height, br, bg, bb, ba || 255);

  const fullClip = { l: 0, t: 0, r: width, b: height };
  for (let wi = 0; wi < roots.length; wi++) {
    const root = roots[wi], surface = root?.windowSurface ?? null;
    if (surface && surface.visible === false) continue;
    if (wi > 0 && surface?.modal) fillRectJs(pixels, width, height, 0, 0, width, height, 0, 0, 0, Math.round((surface.dimAmount ?? 0.45) * 255));
    const baseX = wi === 0 ? contentFrame.left : (surface?.x ?? contentFrame.left);
    const baseY = wi === 0 ? contentFrame.top : (surface?.y ?? contentFrame.top);
    const rootLeft = root.bounds?.left ?? 0, rootTop = root.bounds?.top ?? 0;

    const walk = (view, px, py, clip, depth) => {
      if (!view || depth > 96 || (view.visibility ?? 0) !== 0) return;
      const b = view.bounds; if (!b) return;
      const left = px + b.left, top = py + b.top, vw = b.right - b.left, vh = b.bottom - b.top;
      if (vw <= 0 || vh <= 0) return;
      const nextClip = {
        l: Math.max(clip.l, Math.round(left * scaleX)),
        t: Math.max(clip.t, Math.round(top * scaleY)),
        r: Math.min(clip.r, Math.round((left + vw) * scaleX)),
        b: Math.min(clip.b, Math.round((top + vh) * scaleY)),
      };
      const op = Number.isFinite(view.renderAlpha) ? Math.max(0, Math.min(1, view.renderAlpha)) : 1;
      const vbg = parseCssArgb(view.background);
      if (vbg !== null) {
        const [r, g, bl, a] = argbBytes(vbg);
        fillRectJs(pixels, width, height, nextClip.l, nextClip.t, nextClip.r - nextClip.l, nextClip.b - nextClip.t, r, g, bl, Math.round(a * op));
      }
      const glFrame = view.glSurface ? glFrames?.get(view.id) : null;
      if (glFrame?.pixels) blitRgbaJs(pixels, width, height, glFrame.pixels, glFrame.width, glFrame.height, left * scaleX, top * scaleY, vw * scaleX, vh * scaleY, op, nextClip);
      if (view.contentRaster?.kind === 'rgba-raster' && view.contentRaster.pixels) {
        blitRgbaJs(pixels, width, height, view.contentRaster.pixels, view.contentRaster.width, view.contentRaster.height, left * scaleX, top * scaleY, vw * scaleX, vh * scaleY, op, nextClip);
      }
      if (!view.canvasChildrenCaptured) {
        const sx = Number.isFinite(view.scrollX) ? view.scrollX : 0;
        const sy = Number.isFinite(view.scrollY) ? view.scrollY : 0;
        for (const child of view.children ?? []) walk(child, left - sx, top - sy, nextClip, depth + 1);
      }
    };
    walk(root, baseX - rootLeft, baseY - rootTop, fullClip, 0);
  }
  return { width, height, pixels };
}

/**
 * Composites an Android VM snapshot into a `width x height` RGBA8 Uint8Array.
 */
export function compositeSnapshotRgba(snapshot, {
  width = 390,
  height = 844,
  skia = null,
  darkTheme = false,
  glFrames = null,
  device = null,
  systemBars = true,
} = {}) {
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  if (skia?.CanvasKit) {
    const rendered = compositeWithSkia(snapshot, { width: w, height: h, skia, darkTheme, glFrames, device, systemBars });
    if (rendered) return rendered;
  }
  return compositeFallbackJs(snapshot, { width: w, height: h, darkTheme, glFrames });
}

// ---- Fast PNG Encoder (Skia native first, Node native zlib.crc32 + deflate fallback) ------------------------

let jsCrcTable = null;
function crc32Bytes(buf) {
  if (typeof nodeCrc32 === 'function') return nodeCrc32(buf) >>> 0;
  if (!jsCrcTable) {
    jsCrcTable = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      jsCrcTable[i] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) crc = jsCrcTable[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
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
    raw[rowOff] = 0;
    raw.set(rgba.subarray(y * stride, y * stride + stride), rowOff + 1);
  }
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;

  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const idat = deflateSync(raw, { level: 1 });
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

// ---- Accurate Coordinate Hit-Testing (Screen coords -> Android View / Compose owner) -----------------------

/**
 * Converts screen-space coordinates `(x, y)` in `[0..frameWidth, 0..frameHeight]` to Android dp coordinates
 * and locates the deepest visible, unclipped View (and its ancestor chain) inside the topmost active window.
 */
export function hitTestSnapshot(snapshot, x, y, frameWidth, frameHeight) {
  const { screenW, screenH, contentFrame, roots } = screenDimensionsOf(snapshot, frameWidth, frameHeight);
  if (!roots.length) return null;

  const dpX = x * (screenW / Math.max(1, frameWidth));
  const dpY = y * (screenH / Math.max(1, frameHeight));

  let floor = 0;
  for (let i = 0; i < roots.length; i++) {
    if (roots[i]?.windowSurface?.modal && roots[i].windowSurface.visible !== false) floor = i;
  }

  for (let wi = roots.length - 1; wi >= floor; wi--) {
    const root = roots[wi];
    const surface = root?.windowSurface ?? null;
    if (surface && surface.visible === false) continue;

    const baseX = wi === 0 ? contentFrame.left : (surface?.x ?? contentFrame.left);
    const baseY = wi === 0 ? contentFrame.top : (surface?.y ?? contentFrame.top);
    const rootLeft = root.bounds?.left ?? 0;
    const rootTop = root.bounds?.top ?? 0;

    const chain = [];
    const visit = (view, px, py, clipRect, depth) => {
      if (!view || depth > 96) return null;
      if ((view.visibility ?? 0) !== 0) return null;
      const b = view.bounds ?? null;
      const left = b ? px + b.left : px;
      const top = b ? py + b.top : py;
      const right = b ? left + (b.right - b.left) : left + screenW;
      const bottom = b ? top + (b.bottom - b.top) : top + screenH;
      if (b && (dpX < left || dpX > right || dpY < top || dpY > bottom)) return null;
      if (clipRect && (dpX < clipRect.left || dpX > clipRect.right || dpY < clipRect.top || dpY > clipRect.bottom)) return null;

      const entry = { view, left, top, right, bottom, localX: dpX - left, localY: dpY - top };
      chain.push(entry);

      const sx = Number.isFinite(view.scrollX) ? view.scrollX : 0;
      const sy = Number.isFinite(view.scrollY) ? view.scrollY : 0;
      const nextClip = (view.clipChildren !== false || view.kind === 'scroll' || view.selfScroll) && b
        ? {
            left: clipRect ? Math.max(clipRect.left, left) : left,
            top: clipRect ? Math.max(clipRect.top, top) : top,
            right: clipRect ? Math.min(clipRect.right, right) : right,
            bottom: clipRect ? Math.min(clipRect.bottom, bottom) : bottom,
          }
        : clipRect;

      const children = view.children ?? [];
      for (let i = children.length - 1; i >= 0; i--) {
        const hit = visit(children[i], left - sx, top - sy, nextClip, depth + 1);
        if (hit) return hit;
      }
      return b ? entry : null;
    };

    const deepest = visit(root, baseX - rootLeft, baseY - rootTop, null, 0);
    if (deepest) {
      return {
        dpX,
        dpY,
        screenW,
        screenH,
        windowIndex: wi,
        deepest,
        chain: [...chain].reverse(), // innermost -> root
      };
    }
  }
  return null;
}

/** Find first scrollable View in the topmost active window (for fallback scroll dispatch). */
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
      if (v.kind === 'scroll' || v.selfScroll || /RecyclerView;$|\/ListView;$/.test(v.type ?? '')) return v;
      for (const c of v.children ?? []) queue.push(c);
    }
  }
  return null;
}
