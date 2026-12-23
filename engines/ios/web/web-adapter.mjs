// Browser-only static iOS execution adapter (zero backend required).
// Runs real unencrypted arm64 iOS .ipa / .app.zip files purely client-side inside a module Web Worker
// (AArch64-to-WebAssembly JIT + open SwiftUI/UIKit/Foundation userland) and paints directly onto a 2D Canvas.
// Resolves all assets relative to import.meta.url so serving engines/ios/web/ at /engines/ios/ works out of the box.
import { createEngines } from './engine-api.mjs';
import { DEFAULT_SETTINGS, sanitizeSettings, geometryFor, deviceConfigFor } from './devices.mjs';
import { bundleFromZip } from './ios/bundle.mjs';
import { analyzeBundle } from './ios/analyze.mjs';
import { paint, setBitmapPixels, clearBitmaps, clearLayerPool } from './engines/source-dev/host/canvas-painter.mjs';
import { setImageAssets, clearTintedCache } from './engines/source-dev/host/image-painter.mjs';
import { decodeFrameInPlace } from './engines/source-dev/host/frame-codec.mjs';
import { perEmMetrics, registerFontAlias, unregisterFontAlias, clearFontAliases } from './engines/source-dev/host/text-metrics.mjs';
import { layoutStatusBar, drawStatusBar, clockText } from './ios/status-bar.mjs';

const BASE_URL = new URL('./', import.meta.url);
const ENGINES_URL = new URL('./engines/', import.meta.url);
const STATUS_BAR_METRICS_URL = new URL('./ios/status-bar-metrics.json', import.meta.url);

function devicePatchFor(width, height, scale) {
  const w = Math.max(100, Math.round(Number(width) || 390));
  const h = Math.max(100, Math.round(Number(height) || 844));
  const s = [1, 2, 3].includes(Math.round(Number(scale))) ? Math.round(Number(scale)) : 2;
  if (w === 402 && h === 874) return { device: 'iphone-17', orientation: 'portrait' };
  if (w === 390 && h === 844) return { device: 'iphone-16e', orientation: 'portrait' };
  if (w === 393 && h === 852) return { device: 'iphone-16', orientation: 'portrait' };
  if (w === 375 && h === 667) return { device: 'iphone-se', orientation: 'portrait' };
  return { device: 'custom', custom: { width: w, height: h, scale: s }, orientation: 'portrait' };
}

/**
 * Mounts the pure client-side iOS WebAssembly engine onto a canvas or container element.
 *
 * @param {object} opts
 * @param {HTMLElement} [opts.container] Container element (a canvas is created inside if opts.canvas is omitted)
 * @param {HTMLCanvasElement} [opts.canvas] Target 2D canvas element
 * @param {number} [opts.width=390] Logical device width in points
 * @param {number} [opts.height=844] Logical device height in points
 * @param {number} [opts.scale=2] Backing pixel scale (1, 2, or 3)
 * @param {boolean} [opts.bindPointer=true] Automatically attach pointer/wheel/key listeners on canvas
 * @param {function} [opts.onLog] Called with `{ platform: 'ios', level, message, ... }`
 * @param {function} [opts.onState] Called with `{ platform: 'ios', state, ... }`
 * @param {function} [opts.onStats] Called with `{ platform: 'ios', engineMode, bootMs, frameCount, lastFrameMs, fps }`
 * @returns {Promise<{ loadFile, loadDemo, sendInput, resize, screenshot, destroy }>}
 */
export async function mountIosWeb({
  container = null,
  canvas = null,
  width = 390,
  height = 844,
  scale = 2,
  bindPointer = true,
  onFrame = null,
  onLog = null,
  onState = null,
  onStats = null,
} = {}) {
  let ownedCanvas = false;
  if (!canvas) {
    if (!container) throw new Error('mountIosWeb requires a container or canvas element');
    canvas = container.ownerDocument.createElement('canvas');
    canvas.style.width = '100%';
    canvas.style.height = '100%';
    canvas.style.display = 'block';
    canvas.style.touchAction = 'none';
    canvas.tabIndex = 0;
    container.innerHTML = '';
    container.appendChild(canvas);
    ownedCanvas = true;
  }

  const ctx = canvas.getContext('2d');
  const engines = createEngines(ENGINES_URL);
  const engine = engines.binary;

  let settings = sanitizeSettings({
    ...DEFAULT_SETTINGS,
    ...devicePatchFor(width, height, scale),
    parallelThreads: globalThis.crossOriginIsolated === true,
    headlessRender: false,
    systemImageWarm: false,
  });
  let geometry = geometryFor(settings);
  let statusBarMetrics = null;
  let statusBarStyle = null;
  let statusBarHidden = false;
  let sbCanvas = null;
  let destroyed = false;
  let running = false;
  let bootStart = 0;
  let bootMs = 0;
  let frameCount = 0;
  let lastFrameMs = 0;
  let lastFrame = null;
  let textFocus = null;
  let pointerDown = false;
  const frameTimes = [];

  const imageBitmaps = new Map();
  const runtimeBitmapIds = new Set();
  const loadedFonts = new Map();

  setImageAssets({
    variantFor: (id) => (imageBitmaps.has(id) ? { file: id } : null),
    bitmap: (file) => imageBitmaps.get(file) ?? null,
  });

  // Load measured iOS status bar metrics in background
  fetch(STATUS_BAR_METRICS_URL)
    .then((r) => (r.ok ? r.json() : null))
    .then((m) => { statusBarMetrics = m; })
    .catch(() => {});

  const emitLog = (level, message, extra = {}) => {
    try { onLog?.({ platform: 'ios', level, message: String(message), timestampMs: Date.now(), ...extra }); } catch {}
  };
  const emitState = (state, detail = {}) => {
    try { onState?.({ platform: 'ios', state, timestampMs: Date.now(), ...detail }); } catch {}
  };
  const emitStats = () => {
    if (!onStats) return;
    const now = performance.now();
    const cutoff = now - 2000;
    while (frameTimes.length > 1 && frameTimes[0] < cutoff) frameTimes.shift();
    let fps = 0;
    if (frameTimes.length >= 2) {
      const span = frameTimes[frameTimes.length - 1] - frameTimes[0];
      fps = span > 0 ? +Math.min(120, ((frameTimes.length - 1) * 1000) / span).toFixed(1) : 0;
    }
    try {
      onStats({
        platform: 'ios',
        engineMode: globalThis.crossOriginIsolated ? 'web-wasm-jit-shared' : 'web-wasm-jit',
        bootMs,
        frameCount,
        lastFrameMs,
        fps,
      });
    } catch {}
  };

  function syncCanvasSize() {
    geometry = geometryFor(settings);
    const pxW = Math.round(geometry.width * geometry.scale);
    const pxH = Math.round(geometry.height * geometry.scale);
    if (canvas.width !== pxW || canvas.height !== pxH) {
      canvas.width = pxW;
      canvas.height = pxH;
    }
  }
  syncCanvasSize();

  function drawOverlayStatusBar() {
    if (!statusBarMetrics || statusBarHidden || geometry.landscape) return;
    const sbH = Math.max(geometry.safeArea?.top ?? 47, 20);
    const sbPxW = Math.max(1, canvas.width);
    const sbPxH = Math.max(1, Math.round(sbH * geometry.scale));
    const darkContent = statusBarStyle ? statusBarStyle === 'light' : !!settings.dark;
    const time = clockText({
      mode: settings.statusClock ?? 'fixed',
      fixed: settings.statusTime ?? '09:41',
      hour24: !!settings.hour24,
      timeZone: settings.timeZone ?? 'UTC',
      locale: settings.locale ?? 'en',
    });
    const prims = layoutStatusBar(statusBarMetrics, {
      time,
      battery: settings.battery ?? 100,
      charging: settings.charging !== false,
      wifi: 3,
      cellular: 4,
      content: darkContent ? 'light' : 'dark',
      width: geometry.width,
    });
    const dy = sbH === statusBarMetrics.device.statusBarHeight ? 0 : sbH / 2 - 32.5;
    if (dy) {
      for (const p of prims) {
        if (p.y !== undefined) p.y += dy;
        if (p.baseline !== undefined) p.baseline += dy;
        if (p.cy !== undefined) p.cy += dy;
        if (p.clip) p.clip.y += dy;
        if (p.points) p.points = p.points.map(([x, y]) => [x, y + dy]);
      }
    }
    if (!sbCanvas) {
      sbCanvas = typeof OffscreenCanvas === 'function'
        ? new OffscreenCanvas(sbPxW, sbPxH)
        : canvas.ownerDocument.createElement('canvas');
    }
    if (sbCanvas.width !== sbPxW || sbCanvas.height !== sbPxH) {
      sbCanvas.width = sbPxW;
      sbCanvas.height = sbPxH;
    }
    const sbCtx = sbCanvas.getContext('2d');
    drawStatusBar(sbCtx, prims, geometry.scale);
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(sbCanvas, 0, 0);
    ctx.restore();
  }

  function paintFrame(frame) {
    if (destroyed || !frame) return;
    decodeFrameInPlace(frame);
    const t0 = performance.now();
    syncCanvasSize();
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = settings?.dark ? '#000000' : '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    paint(ctx, frame, geometry.scale, { clear: false });
    ctx.restore();
    drawOverlayStatusBar();
    lastFrameMs = +(performance.now() - t0).toFixed(2);
    lastFrame = frame;
    if (!frame.launchScreen) {
      frameCount++;
      if (bootMs === 0 && bootStart > 0) {
        bootMs = +(performance.now() - bootStart).toFixed(1);
        emitState('running', { bootMs, width: geometry.width, height: geometry.height });
      }
      frameTimes.push(performance.now());
      try {
        onFrame?.({ width: geometry.width, height: geometry.height, seq: frameCount, renderMs: lastFrameMs, timestampMs: Date.now() });
      } catch {}
      emitStats();
    }
  }

  function resetResources() {
    for (const id of runtimeBitmapIds) setBitmapPixels(id, null);
    runtimeBitmapIds.clear();
    for (const bmp of imageBitmaps.values()) bmp?.close?.();
    imageBitmaps.clear();
    clearBitmaps();
    clearLayerPool();
    clearTintedCache();
    if (typeof document !== 'undefined' && document.fonts) {
      for (const faces of loadedFonts.values()) {
        for (const face of faces) {
          try { document.fonts.delete(face); } catch {}
        }
      }
    }
    loadedFonts.clear();
    clearFontAliases();
  }

  const unsubs = [
    engine.on('frame', (frame) => paintFrame(frame)),
    engine.on('imagebitmap', async (b) => {
      try {
        const u8 = b.rgba instanceof Uint8ClampedArray
          ? b.rgba
          : new Uint8ClampedArray(b.rgba.buffer ?? b.rgba, b.rgba.byteOffset ?? 0, b.rgba.byteLength ?? b.width * b.height * 4);
        const imgData = new ImageData(u8, b.width, b.height);
        const bmp = await createImageBitmap(imgData);
        imageBitmaps.get(b.id)?.close?.();
        imageBitmaps.set(b.id, bmp);
        if (lastFrame) paintFrame(lastFrame);
      } catch (err) {
        emitLog('warn', `Failed to decode imagebitmap ${b?.id}: ${err?.message ?? err}`);
      }
    }),
    engine.on('bitmap', (b) => {
      if (b.release) {
        setBitmapPixels(b.id, null);
        runtimeBitmapIds.delete(b.id);
      } else {
        runtimeBitmapIds.add(b.id);
        setBitmapPixels(b.id, {
          width: b.width,
          height: b.height,
          bytesPerRow: b.bytesPerRow,
          data: b.data instanceof Uint8Array ? b.data : new Uint8Array(b.data),
        });
      }
    }),
    engine.on('font', async (f) => {
      if (f.op === 'unregister') {
        const faces = loadedFonts.get(f.names?.[0]) ?? [];
        if (typeof document !== 'undefined' && document.fonts) {
          for (const face of faces) { try { document.fonts.delete(face); } catch {} }
        }
        loadedFonts.delete(f.names?.[0]);
        unregisterFontAlias(f.names ?? []);
      } else if (f.op === 'register') {
        const metrics = perEmMetrics(f.desc);
        try {
          const face = new FontFace(f.family, f.bytes);
          await face.load();
          document.fonts?.add(face);
          loadedFonts.set(f.names[0], [face]);
          registerFontAlias(f.names, f.family, metrics);
        } catch {
          registerFontAlias(f.names, null, metrics);
        }
      }
    }),
    engine.on('statusbar', (sb) => {
      if (sb?.style !== undefined) statusBarStyle = sb.style;
      if (sb?.hidden !== undefined) statusBarHidden = !!sb.hidden;
    }),
    engine.on('textinput', (ev) => {
      if (ev?.op === 'focus') textFocus = { id: ev.id, rect: ev.rect, options: ev.options ?? {}, text: ev.text ?? '' };
      else if (ev?.op === 'blur' && (!textFocus || textFocus.id === ev.id)) textFocus = null;
    }),
    engine.on('log', (entry) => {
      const list = Array.isArray(entry) ? entry : [entry];
      for (const item of list) emitLog(item.level ?? item.stream ?? 'info', item.message ?? '', item);
    }),
    engine.on('state', (s) => {
      if (s?.state) emitState(s.state, { text: s.text });
    }),
    engine.on('exit', (e) => {
      running = false;
      emitState(e?.reason === 'crash' || e?.reason === 'error' ? 'crashed' : 'stopped', { exit: e });
      if (e?.message) emitLog(e.reason === 'error' || e.reason === 'crash' ? 'error' : 'info', e.message);
    }),
    engine.on('permission', (p) => { if (p?.id !== undefined) engine.permissionAnswer({ id: p.id, value: 'denied', once: true }); }),
    engine.on('webauth', (w) => { if (w?.id !== undefined) engine.webAuthAnswer({ id: w.id, url: null }); }),
    engine.on('share', (s) => { if (s?.id !== undefined) engine.shareAnswer({ id: s.id, completed: false }); }),
  ];

  const toPoint = (clientX, clientY) => {
    const rect = canvas.getBoundingClientRect();
    const rx = rect.width > 0 ? (clientX - rect.left) / rect.width : 0;
    const ry = rect.height > 0 ? (clientY - rect.top) / rect.height : 0;
    return {
      x: Math.max(0, Math.min(geometry.width, rx * geometry.width)),
      y: Math.max(0, Math.min(geometry.height, ry * geometry.height)),
    };
  };

  function sendInput(ev = {}) {
    if (destroyed || !running) return;
    const type = String(ev.type || '').toLowerCase();
    const scaleX = ev.normalized ? geometry.width : 1;
    const scaleY = ev.normalized ? geometry.height : 1;
    const x = (Number(ev.x) || 0) * scaleX;
    const y = (Number(ev.y) || 0) * scaleY;

    if (type === 'pointerdown') {
      pointerDown = true;
      engine.pointer('down', x, y, performance.now(), { id: ev.pointerId ?? 0 });
    } else if (type === 'pointermove') {
      if (pointerDown || ev.buttons) engine.pointer('move', x, y, performance.now(), { id: ev.pointerId ?? 0 });
    } else if (type === 'pointerup' || type === 'pointercancel') {
      pointerDown = false;
      engine.pointer(type === 'pointercancel' ? 'cancel' : 'up', x, y, performance.now(), { id: ev.pointerId ?? 0 });
    } else if (type === 'tap') {
      const t = performance.now();
      engine.pointer('down', x, y, t);
      setTimeout(() => { if (!destroyed && running) engine.pointer('up', x, y, performance.now()); }, ev.holdMs ?? 45);
    } else if (type === 'swipe') {
      const fx = (Number(ev.fromX ?? ev.x) || geometry.width / 2) * scaleX;
      const fy = (Number(ev.fromY ?? ev.y) || geometry.height / 2) * scaleY;
      const tx = ev.toX !== undefined ? Number(ev.toX) * scaleX : fx + (Number(ev.dx) || 0);
      const ty = ev.toY !== undefined ? Number(ev.toY) * scaleY : fy + (Number(ev.dy) || 0);
      const steps = 8;
      const dur = Math.max(40, Number(ev.durationMs) || 180);
      engine.pointer('down', fx, fy, performance.now());
      for (let i = 1; i <= steps; i++) {
        setTimeout(() => {
          if (destroyed || !running) return;
          const frac = i / steps;
          engine.pointer(i === steps ? 'up' : 'move', fx + (tx - fx) * frac, fy + (ty - fy) * frac, performance.now());
        }, Math.round((dur * i) / steps));
      }
    } else if (type === 'scroll' || type === 'wheel') {
      engine.wheel(ev.x !== undefined ? x : geometry.width / 2, ev.y !== undefined ? y : geometry.height / 2, Number(ev.dx) || 0, Number(ev.dy) || 0, performance.now());
    } else if (type === 'key' || type === 'keydown') {
      const key = String(ev.key ?? '');
      const code = String(ev.code ?? '');
      const textVal = ev.text ?? (key.length === 1 ? key : '');
      if (textFocus) {
        let cur = String(textFocus.text ?? '');
        if (key === 'Backspace') cur = cur.slice(0, -1);
        else if (key === 'Enter') engine.textInput({ id: textFocus.id, input: 'submit', text: cur, selectionStart: cur.length, selectionEnd: cur.length });
        else if (textVal) cur += textVal;
        if (key !== 'Enter') {
          textFocus.text = cur;
          engine.textInput({ id: textFocus.id, input: 'text', text: cur, selectionStart: cur.length, selectionEnd: cur.length });
        }
      }
      if (key) {
        const mods = { shift: !!ev.shiftKey, ctrl: !!ev.ctrlKey, alt: !!ev.altKey, meta: !!ev.metaKey };
        engine.key('down', key, code, mods, textVal);
        engine.key('up', key, code, mods, '');
      }
    } else if (type === 'back') {
      sendInput({ type: 'swipe', fromX: 6, fromY: geometry.height / 2, toX: geometry.width * 0.72, toY: geometry.height / 2, durationMs: 180 });
    } else if (type === 'home') {
      engine.scenePhase?.('background', 'home');
      setTimeout(() => { if (!destroyed && running) engine.scenePhase?.('active', 'home'); }, 150);
    }
  }

  const domListeners = [];
  const listen = (el, type, fn, opts) => {
    el.addEventListener(type, fn, opts);
    domListeners.push(() => el.removeEventListener(type, fn, opts));
  };

  if (bindPointer) {
    listen(canvas, 'pointerdown', (e) => {
      canvas.setPointerCapture?.(e.pointerId);
      canvas.focus?.();
      const pt = toPoint(e.clientX, e.clientY);
      sendInput({ type: 'pointerdown', x: pt.x, y: pt.y, pointerId: e.pointerId });
    });
    listen(canvas, 'pointermove', (e) => {
      if (!pointerDown && !e.buttons) return;
      const pt = toPoint(e.clientX, e.clientY);
      sendInput({ type: 'pointermove', x: pt.x, y: pt.y, pointerId: e.pointerId, buttons: e.buttons });
    });
    listen(canvas, 'pointerup', (e) => {
      const pt = toPoint(e.clientX, e.clientY);
      sendInput({ type: 'pointerup', x: pt.x, y: pt.y, pointerId: e.pointerId });
    });
    listen(canvas, 'pointercancel', (e) => {
      const pt = toPoint(e.clientX, e.clientY);
      sendInput({ type: 'pointercancel', x: pt.x, y: pt.y, pointerId: e.pointerId });
    });
    listen(canvas, 'wheel', (e) => {
      e.preventDefault();
      const pt = toPoint(e.clientX, e.clientY);
      sendInput({ type: 'scroll', x: pt.x, y: pt.y, dx: e.deltaX, dy: e.deltaY });
    }, { passive: false });
    listen(canvas, 'keydown', (e) => {
      if (!running) return;
      if (['Backspace', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space', ' '].includes(e.key)) e.preventDefault();
      sendInput({ type: 'key', key: e.key, code: e.code, shiftKey: e.shiftKey, ctrlKey: e.ctrlKey, altKey: e.altKey, metaKey: e.metaKey });
    });
  }

  async function loadFile(fileOrBytes, name = 'app.ipa') {
    if (destroyed) throw new Error('iOS web engine was destroyed');
    if (running) {
      running = false;
      await engine.stop({ graceMs: 800, keep: false }).catch(() => {});
    }
    resetResources();
    frameCount = 0;
    bootMs = 0;
    lastFrame = null;
    statusBarStyle = null;
    statusBarHidden = false;
    textFocus = null;
    bootStart = performance.now();
    emitState('loading', { fileName: name });

    let rawBytes;
    let displayName = name;
    if (fileOrBytes instanceof Uint8Array) {
      rawBytes = fileOrBytes;
    } else if (fileOrBytes instanceof ArrayBuffer) {
      rawBytes = new Uint8Array(fileOrBytes);
    } else if (typeof Blob !== 'undefined' && fileOrBytes instanceof Blob) {
      displayName = fileOrBytes.name || name;
      rawBytes = new Uint8Array(await fileOrBytes.arrayBuffer());
    } else {
      throw new Error('loadFile expects a File, Blob, ArrayBuffer, or Uint8Array');
    }

    const bundle = bundleFromZip(rawBytes, { name: displayName, size: rawBytes.length });
    const info = await analyzeBundle(bundle);
    if (!info.canRun) {
      const msg = (info.refusals ?? []).map((r) => `${r.code}: ${r.message}`).join('; ') || 'app refused';
      emitState('error', { message: msg });
      throw new Error(`${info.displayName ?? displayName}: ${msg}`);
    }

    const copy = rawBytes.slice();
    await engine.loadApp({
      info,
      archive: { bytes: copy, prefix: bundle.archive.prefix, keep: false },
    }, [copy.buffer]);

    emitState('starting', { appName: info.displayName ?? displayName, packageId: info.bundleId ?? null });
    const dc = deviceConfigFor(settings);
    dc.headlessRender = false;
    running = true;
    await engine.start(dc);

    return {
      platform: 'ios',
      appName: info.displayName ?? info.bundleDir ?? displayName,
      packageId: info.bundleId ?? null,
      width: geometry.width,
      height: geometry.height,
    };
  }

  async function loadDemo(url, name = null) {
    const resolved = new URL(url, globalThis.location?.href ?? BASE_URL);
    const demoName = name || resolved.pathname.split('/').pop() || 'demo.ipa';
    emitState('loading', { fileName: demoName, url: resolved.href });
    const resp = await fetch(resolved.href);
    if (!resp.ok) throw new Error(`Failed to fetch iOS demo ${resolved.href}: HTTP ${resp.status}`);
    const buf = new Uint8Array(await resp.arrayBuffer());
    return loadFile(buf, demoName);
  }

  function resize(w, h, s = geometry.scale) {
    settings = sanitizeSettings({ ...settings, ...devicePatchFor(w, h, s) });
    syncCanvasSize();
    if (running && engine.worker) {
      engine.setDevice(deviceConfigFor(settings));
    }
  }

  function screenshot() {
    return canvas.toDataURL('image/png');
  }

  async function destroy() {
    if (destroyed) return;
    destroyed = true;
    running = false;
    for (const off of domListeners) off();
    domListeners.length = 0;
    for (const off of unsubs) off();
    unsubs.length = 0;
    try { await engine.stop({ graceMs: 600, keep: false }); } catch {}
    resetResources();
    sbCanvas = null;
    if (ownedCanvas && canvas.parentNode) canvas.parentNode.removeChild(canvas);
  }

  emitState('ready', { width: geometry.width, height: geometry.height });
  return { loadFile, loadDemo, sendInput, resize, screenshot, destroy };
}
