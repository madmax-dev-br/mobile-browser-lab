// Server-side iOS screen painter backed by CanvasKit WebAssembly (Skia CPU surface).
// Runs the lab's unmodified frame painters (canvas-painter.mjs, image-painter.mjs, sf-symbols.mjs, status-bar.mjs)
// over canvaskit-2d.mjs — zero Chromium, zero DOM, zero native addons.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadCanvasKit, createCanvasKitEnv } from './canvaskit-2d.mjs';

export const MAX_SCREENSHOT_SIDE = 4096;

export function createScreenPainter({ pageDir, canvaskitDir = null } = {}) {
  const pageRoot = path.resolve(pageDir ?? fileURLToPath(new URL('../../../web', import.meta.url)));
  const ckDir = canvaskitDir ?? path.resolve(fileURLToPath(new URL('../vendor/canvaskit/0.42.0', import.meta.url)));
  let ready = null;

  async function init() {
    const ck = await loadCanvasKit(ckDir);
    const env = createCanvasKitEnv(ck);
    if (!globalThis.self) globalThis.self = globalThis;
    env.installGlobals(globalThis);

    const hostDir = path.join(pageRoot, 'engines/source-dev/host');
    const [painterMod, imagePainterMod, metricsMod, codecMod, statusBarMod, sbMetricsJson] = await Promise.all([
      import(pathToFileURL(path.join(hostDir, 'canvas-painter.mjs')).href),
      import(pathToFileURL(path.join(hostDir, 'image-painter.mjs')).href),
      import(pathToFileURL(path.join(hostDir, 'text-metrics.mjs')).href),
      import(pathToFileURL(path.join(hostDir, 'frame-codec.mjs')).href),
      import(pathToFileURL(path.join(pageRoot, 'ios/status-bar.mjs')).href),
      readFile(path.join(pageRoot, 'ios/status-bar-metrics.json'), 'utf8'),
    ]);

    const sbMetrics = JSON.parse(sbMetricsJson);
    const imageBitmaps = new Map();
    const bitmapIds = new Set();
    const loadedFonts = new Map(); // primaryName -> [FontFace]
    const cache = { resourceEpoch: 0, frame: null, key: null, canvas: null, skipped: null };
    const invalidateCache = () => {
      if (cache.canvas) { cache.canvas.dispose(); cache.canvas = null; }
      cache.frame = null; cache.key = null; cache.skipped = null;
    };

    imagePainterMod.setImageAssets({
      variantFor: (id) => (imageBitmaps.has(id) ? { file: id } : null),
      bitmap: (file) => imageBitmaps.get(file) ?? null,
    });

    return { env, painterMod, imagePainterMod, metricsMod, codecMod, statusBarMod, sbMetrics, imageBitmaps, bitmapIds, loadedFonts, cache, invalidateCache };
  }

  const get = () => (ready ??= init());

  return {
    async warmup() { await get(); },

    async setImageBitmap({ id, width, height, rgba }) {
      const s = await get();
      s.cache.resourceEpoch++; s.invalidateCache();
      const prev = s.imageBitmaps.get(id);
      if (prev) prev.dispose?.();
      const c = new s.env.OffscreenCanvas(width, height);
      const u8 = rgba instanceof Uint8ClampedArray
        ? rgba
        : new Uint8ClampedArray(rgba.buffer ?? rgba, rgba.byteOffset ?? 0, rgba.byteLength ?? width * height * 4);
      c.getContext('2d').putImageData(new s.env.ImageData(u8, width, height), 0, 0);
      s.imageBitmaps.set(id, c);
    },

    async setRuntimeBitmap(b) {
      const s = await get();
      s.cache.resourceEpoch++; s.invalidateCache();
      if (b.release) {
        s.painterMod.setBitmapPixels(b.id, null);
        s.bitmapIds.delete(b.id);
      } else {
        s.bitmapIds.add(b.id);
        s.painterMod.setBitmapPixels(b.id, {
          width: b.width,
          height: b.height,
          bytesPerRow: b.bytesPerRow,
          data: b.data instanceof Uint8Array ? b.data : new Uint8Array(b.data),
        });
      }
    },

    async handleFont(f) {
      const s = await get();
      s.cache.resourceEpoch++; s.invalidateCache();
      if (f.op === 'unregister') {
        const faces = s.loadedFonts.get(f.names?.[0]) ?? [];
        for (const face of faces) s.env.fontSet.delete(face);
        s.loadedFonts.delete(f.names?.[0]);
        s.metricsMod.unregisterFontAlias(f.names ?? []);
        return;
      }
      if (f.op === 'register') {
        const metrics = s.metricsMod.perEmMetrics(f.desc);
        try {
          const face = new s.env.FontFace(f.family, f.bytes, { weight: '1 1000', style: 'normal' });
          if (face.status === 'error') throw new Error('CanvasKit FreeType refused font data');
          s.env.fontSet.add(face);
          s.loadedFonts.set(f.names[0], [face]);
          s.metricsMod.registerFontAlias(f.names, f.family, metrics);
        } catch {
          s.metricsMod.registerFontAlias(f.names, null, metrics);
        }
      }
    },

    async resetResources() {
      if (!ready) return;
      const s = await get();
      s.cache.resourceEpoch++; s.invalidateCache();
      for (const id of s.bitmapIds) s.painterMod.setBitmapPixels(id, null);
      s.bitmapIds.clear();
      for (const c of s.imageBitmaps.values()) c.dispose?.();
      s.imageBitmaps.clear();
      s.painterMod.clearBitmaps();
      s.painterMod.clearLayerPool();
      s.imagePainterMod.clearTintedCache();
      for (const faces of s.loadedFonts.values()) for (const face of faces) s.env.fontSet.delete(face);
      s.loadedFonts.clear();
      s.metricsMod.clearFontAliases();
    },

    /**
     * Paints a decoded frame (and optional iOS status bar) via CanvasKit Wasm and encodes PNG / JPEG / WebP.
     * Supports `maxWidth`, `crop` (`{ left, top, right, bottom }` in points), `padding` (points), `format`, `quality`, `statusBar`.
     */
    async paintFrame(frame, {
      geometry,
      settings,
      statusBar = true,
      statusBarStyle = null,
      statusBarHidden = false,
      maxWidth = null,
      crop = null,
      padding = 0,
      format = 'png',
      quality = 0.85,
    } = {}) {
      const s = await get();
      s.codecMod.decodeFrameInPlace(frame);
      const widthPt = Math.max(1, Number(frame?.width ?? geometry?.width ?? 402));
      const heightPt = Math.max(1, Number(frame?.height ?? geometry?.height ?? 874));
      const nativeScale = Math.max(1, Math.min(3, Number(geometry?.scale ?? 3)));
      const fullW = Math.min(MAX_SCREENSHOT_SIDE, Math.round(widthPt * nativeScale));
      const fullH = Math.min(MAX_SCREENSHOT_SIDE, Math.round(heightPt * nativeScale));

      // When rendering the full screen with maxWidth < fullW (and no full-res surface cached yet), paint directly
      // at target resolution (up to 9x fewer pixels); if a full-res surface for this exact frame is already cached, reuse it!
      const sbKey = `${statusBar ? 1 : 0}:${statusBarHidden ? 1 : 0}:${statusBarStyle ?? ''}:${geometry?.landscape ? 1 : 0}:${settings?.dark ? 1 : 0}:${settings?.battery ?? 100}:${settings?.charging !== false ? 1 : 0}:${settings?.statusTime ?? '09:41'}:${s.cache.resourceEpoch}`;
      const fullKey = `${fullW}x${fullH}:${sbKey}`;
      const hasCachedFull = s.cache.frame === frame && s.cache.key === fullKey && s.cache.canvas;
      const directScaled = !crop && !hasCachedFull && maxWidth && Number.isFinite(maxWidth) && maxWidth > 0 && maxWidth < fullW;
      const W = directScaled ? Math.max(1, Math.round(maxWidth)) : fullW;
      const H = directScaled ? Math.max(1, Math.round(heightPt * (W / widthPt))) : fullH;
      const effScale = W / widthPt;
      const paintKey = `${W}x${H}:${sbKey}`;

      let canvas, skipped, paintMs = 0, ownsCanvas = false;
      if (s.cache.frame === frame && s.cache.key === paintKey && s.cache.canvas) {
        canvas = s.cache.canvas;
        skipped = s.cache.skipped;
      } else if (hasCachedFull && !directScaled) {
        canvas = s.cache.canvas;
        skipped = s.cache.skipped;
      } else {
        const tPaint0 = performance.now();
        canvas = new s.env.OffscreenCanvas(W, H);
        ownsCanvas = true;
        const ctx = canvas.getContext('2d');
        ctx.save();
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.fillStyle = settings?.dark ? '#000000' : '#ffffff';
        ctx.fillRect(0, 0, W, H);
        ctx.restore();
        skipped = s.painterMod.paint(ctx, frame, effScale, { clear: false });

        // Optional iOS status bar overlay (matches device-view.mjs)
        if (statusBar && !statusBarHidden && !geometry?.landscape && settings) {
          const sbH = Math.max(geometry?.safeArea?.top ?? 62, 20);
          const sbPxH = Math.max(1, Math.round(sbH * effScale));
          const conn = settings.network?.connectivity ?? 'online';
          const darkContent = statusBarStyle ? statusBarStyle === 'light' : !!settings.dark;
          const time = s.statusBarMod.clockText({
            mode: settings.statusClock ?? 'fixed',
            fixed: settings.statusTime ?? '09:41',
            hour24: !!settings.hour24,
            timeZone: settings.timeZone ?? 'UTC',
            locale: settings.locale ?? 'en',
          });
          const prims = s.statusBarMod.layoutStatusBar(s.sbMetrics, {
            time,
            battery: settings.battery ?? 100,
            charging: settings.charging !== false,
            wifi: conn === 'online' ? 3 : null,
            cellular: conn === 'offline' ? null : 4,
            content: darkContent ? 'light' : 'dark',
            width: widthPt,
          });
          const dy = sbH === s.sbMetrics.device.statusBarHeight ? 0 : sbH / 2 - 32.5;
          if (dy) {
            for (const p of prims) {
              if (p.y !== undefined) p.y += dy;
              if (p.baseline !== undefined) p.baseline += dy;
              if (p.cy !== undefined) p.cy += dy;
              if (p.clip) p.clip.y += dy;
              if (p.points) p.points = p.points.map(([x, y]) => [x, y + dy]);
            }
          }
          const sbCanvas = new s.env.OffscreenCanvas(W, sbPxH);
          try {
            s.statusBarMod.drawStatusBar(sbCanvas.getContext('2d'), prims, effScale);
            ctx.save();
            ctx.setTransform(1, 0, 0, 1, 0, 0);
            ctx.drawImage(sbCanvas, 0, 0);
            ctx.restore();
          } finally {
            sbCanvas.dispose();
          }
        }
        paintMs = +(performance.now() - tPaint0).toFixed(2);
        // Cache the latest painted surface (prefers full-res if we painted full-res)
        if (!directScaled || s.cache.frame !== frame) {
          s.invalidateCache();
          s.cache.frame = frame;
          s.cache.key = paintKey;
          s.cache.canvas = canvas;
          s.cache.skipped = skipped;
          ownsCanvas = false;
        }
      }

      try {
        // Compute source crop rectangle in pixels
        let sx = 0, sy = 0, sw = W, sh = H;
        let screenBounds = { left: 0, top: 0, right: widthPt, bottom: heightPt };
        if (crop) {
          const pad = Math.max(0, Number(padding) || 0);
          const l = Math.max(0, Math.min(widthPt, (crop.left ?? 0) - pad));
          const t = Math.max(0, Math.min(heightPt, (crop.top ?? 0) - pad));
          const r = Math.max(l + 1, Math.min(widthPt, (crop.right ?? widthPt) + pad));
          const b = Math.max(t + 1, Math.min(heightPt, (crop.bottom ?? heightPt) + pad));
          screenBounds = { left: l, top: t, right: r, bottom: b };
          sx = Math.max(0, Math.floor(l * effScale));
          sy = Math.max(0, Math.floor(t * effScale));
          sw = Math.max(1, Math.min(W - sx, Math.ceil((r - l) * effScale)));
          sh = Math.max(1, Math.min(H - sy, Math.ceil((b - t) * effScale)));
        }

        // Compute output dimensions (respecting maxWidth)
        let outW = sw, outH = sh;
        if (maxWidth && Number.isFinite(maxWidth) && maxWidth > 0 && outW > maxWidth) {
          const ratio = maxWidth / outW;
          outW = Math.max(1, Math.round(outW * ratio));
          outH = Math.max(1, Math.round(outH * ratio));
        }

        const tEnc0 = performance.now();
        let bytes;
        if (sx === 0 && sy === 0 && sw === W && sh === H && outW === W && outH === H) {
          bytes = canvas.encode(format, quality);
        } else {
          const outCanvas = new s.env.OffscreenCanvas(outW, outH);
          try {
            const octx = outCanvas.getContext('2d');
            octx.imageSmoothingEnabled = true;
            octx.imageSmoothingQuality = 'high';
            octx.drawImage(canvas, sx, sy, sw, sh, 0, 0, outW, outH);
            bytes = outCanvas.encode(format, quality);
          } finally {
            outCanvas.dispose();
          }
        }
        const encodeMs = +(performance.now() - tEnc0).toFixed(2);
        const mimeType = format === 'rgba' ? 'application/octet-stream' : format === 'jpeg' || format === 'jpg' ? 'image/jpeg' : format === 'webp' ? 'image/webp' : 'image/png';
        return { bytes, mimeType, width: outW, height: outH, screenBounds, skipped, paintMs, encodeMs };
      } finally {
        if (ownsCanvas) canvas.dispose();
      }
    },

    /**
     * Paints a clean terminal-style console screen for non-GUI / CLI arm64 Mach-O programs
     * that print stdout/stderr and exit cleanly (exit status 0) without a UIKit/SwiftUI surface.
     */
    async paintConsoleFrame({
      width = 390,
      height = 844,
      title = 'iOS CLI Binary',
      subtitle = 'Exited with status 0',
      lines = [],
      format = 'rgba',
      quality = 0.9,
      dark = true,
    } = {}) {
      const s = await get();
      const W = Math.max(100, Math.min(MAX_SCREENSHOT_SIDE, Math.round(Number(width) || 390)));
      const H = Math.max(100, Math.min(MAX_SCREENSHOT_SIDE, Math.round(Number(height) || 844)));
      const t0 = performance.now();
      const canvas = new s.env.OffscreenCanvas(W, H);
      try {
        const ctx = canvas.getContext('2d');
        ctx.save();
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.fillStyle = dark ? '#0b1020' : '#f8fafc';
        ctx.fillRect(0, 0, W, H);
        // Header bar
        ctx.fillStyle = dark ? '#111936' : '#e2e8f0';
        ctx.fillRect(0, 0, W, 88);
        ctx.fillStyle = '#38bdf8';
        ctx.fillRect(0, 86, W, 2);
        ctx.fillStyle = dark ? '#f1f5f9' : '#0f172a';
        ctx.font = 'bold 16px sans-serif';
        ctx.fillText(String(title || 'iOS Program').slice(0, 44), 16, 46);
        ctx.fillStyle = dark ? '#94a3b8' : '#475569';
        ctx.font = '12px sans-serif';
        ctx.fillText(String(subtitle || '').slice(0, 60), 16, 68);
        // Console lines
        ctx.font = '12px monospace';
        const lineH = 18;
        const maxChars = Math.max(24, Math.floor((W - 32) / 7.2));
        const wrapped = [];
        for (const raw of lines) {
          const text = String(raw?.message ?? raw ?? '');
          const level = raw?.level || raw?.stream || 'info';
          for (const part of text.split(/\r?\n/)) {
            if (!part) { wrapped.push({ level, text: '' }); continue; }
            for (let i = 0; i < part.length; i += maxChars) {
              wrapped.push({ level, text: part.slice(i, i + maxChars) });
            }
          }
        }
        const maxLines = Math.max(1, Math.floor((H - 120) / lineH));
        const visible = wrapped.slice(-maxLines);
        if (visible.length === 0) {
          ctx.fillStyle = dark ? '#64748b' : '#64748b';
          ctx.fillText('(no stdout/stderr output)', 16, 114);
        } else {
          let y = 114;
          for (const row of visible) {
            ctx.fillStyle = row.level === 'stderr' || row.level === 'error'
              ? '#f87171'
              : row.level === 'warn'
                ? '#fbbf24'
                : (dark ? '#e2e8f0' : '#1e293b');
            ctx.fillText(row.text, 16, y);
            y += lineH;
          }
        }
        ctx.restore();
        const paintMs = +(performance.now() - t0).toFixed(2);
        const tEnc0 = performance.now();
        const bytes = canvas.encode(format, quality);
        const encodeMs = +(performance.now() - tEnc0).toFixed(2);
        const mimeType = format === 'rgba' ? 'application/octet-stream' : format === 'jpeg' || format === 'jpg' ? 'image/jpeg' : format === 'webp' ? 'image/webp' : 'image/png';
        return { bytes, mimeType, width: W, height: H, screenBounds: { left: 0, top: 0, right: W, bottom: H }, skipped: [], paintMs, encodeMs };
      } finally {
        canvas.dispose();
      }
    },

    async dispose() {
      await this.resetResources();
      if (ready) {
        const s = await get();
        s.env.dispose();
      }
    },
  };
}
