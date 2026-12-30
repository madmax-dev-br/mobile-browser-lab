// Browser-only static iOS execution adapter (zero backend required).
// Runs real unencrypted arm64 iOS .ipa / .app.zip / .app folder / bare Mach-O binaries purely client-side
// inside a module Web Worker (AArch64-to-WebAssembly JIT + open SwiftUI/UIKit/Foundation userland) and paints
// directly onto a 2D Canvas.
// Resolves all assets relative to import.meta.url so serving engines/ios/web/ at /engines/ios/ works out of the box.
import { createEngines, stallSentence } from './engine-api.mjs';
import { DEFAULT_SETTINGS, DYNAMIC_TYPE, sanitizeSettings, geometryFor, deviceConfigFor } from './devices.mjs';
import {
  openInput,
  bundleFromZip,
  bundleFromFiles,
  bundleFromExecutable,
  isMachO,
} from './ios/bundle.mjs';
import { analyzeBundle } from './ios/analyze.mjs';
import { analyzeIpaCompatibility, formatIpaCompatReport } from './ios/ipa-compat.mjs';
import { createSystemImageWarm } from './engines/binary/sysimage-warm.mjs';
import { paint, setBitmapPixels, clearBitmaps, clearLayerPool } from './engines/source-dev/host/canvas-painter.mjs';
import { setImageAssets, clearTintedCache } from './engines/source-dev/host/image-painter.mjs';
import { decodeFrameInPlace } from './engines/source-dev/host/frame-codec.mjs';
import { perEmMetrics, registerFontAlias, unregisterFontAlias, clearFontAliases } from './engines/source-dev/host/text-metrics.mjs';
import { layoutStatusBar, drawStatusBar, clockText } from './ios/status-bar.mjs';
import { layoutBoundsFromFrame } from './plugins/plugin-host.mjs';
import { fetchViewTree, renderedHierarchyOf } from './layout-panel.mjs';
import { sanitizeHostMap } from './lib/host-map.js';

const BASE_URL = new URL('./', import.meta.url);
const ENGINES_URL = new URL('./engines/', import.meta.url);
const SYSIMAGE_URL = new URL('./engines/binary/runtime/system-image/', import.meta.url);
const STATUS_BAR_METRICS_URL = new URL('./ios/status-bar-metrics.json', import.meta.url);

export { analyzeIpaCompatibility, formatIpaCompatReport };

export function capabilities() {
  return {
    platform: 'ios',
    nativeAccelerated: false,
    engineName: 'ios-arm64-wasm-jit-browser',
    modes: ['web'],
    supportedExtensions: ['.ipa', '.app', '.zip'],
  };
}

function devicePatchFor(width, height, scale, extra = {}) {
  const cfg = extra && typeof extra === 'object' ? { ...extra } : {};
  const rawW = Math.max(100, Math.round(Number(width) || 390));
  const rawH = Math.max(100, Math.round(Number(height) || 844));
  const landscape = cfg.orientation === 'landscape' || (!cfg.orientation && rawW > rawH);
  const orientation = landscape ? 'landscape' : 'portrait';
  const portraitW = landscape ? Math.min(rawW, rawH) : rawW;
  const portraitH = landscape ? Math.max(rawW, rawH) : rawH;
  const s = [1, 2, 3].includes(Math.round(Number(scale))) ? Math.round(Number(scale)) : 2;

  let base;
  if (typeof cfg.device === 'string' && cfg.device) {
    base = { device: cfg.device, orientation };
  } else if (portraitW === 402 && portraitH === 874) {
    base = { device: 'iphone-17', orientation };
  } else if (portraitW === 390 && portraitH === 844) {
    base = { device: 'iphone-16e', orientation };
  } else if (portraitW === 393 && portraitH === 852) {
    base = { device: 'iphone-16', orientation };
  } else if (portraitW === 375 && portraitH === 667) {
    base = { device: 'iphone-se', orientation };
  } else {
    base = { device: 'custom', custom: { width: portraitW, height: portraitH, scale: s }, orientation };
  }
  return { ...base, ...cfg, orientation };
}

function normalizeConfigPatch(patch = {}, currentSettings = DEFAULT_SETTINGS) {
  if (!patch || typeof patch !== 'object') return {};
  const out = { ...patch };
  if (out.darkTheme !== undefined && out.dark === undefined) out.dark = !!out.darkTheme;
  if (typeof out.appearance === 'string' && out.dark === undefined) {
    out.dark = out.appearance.toLowerCase() === 'dark';
  }
  if (out.tolerateMissing !== undefined && out.tolerate === undefined) {
    out.tolerate = out.tolerateMissing === true || out.tolerateMissing === 'report' ? 'report' : 'off';
  }
  if (typeof out.tolerate === 'boolean') {
    out.tolerate = out.tolerate ? 'report' : 'off';
  }
  if (typeof out.dynamicType === 'string') {
    const idx = DYNAMIC_TYPE.findIndex((d) => d.id.toLowerCase() === out.dynamicType.toLowerCase());
    if (idx >= 0) out.dynamicType = idx;
  }
  if (Number.isFinite(Number(out.fontScale)) && out.dynamicType === undefined) {
    const fs = Number(out.fontScale);
    const stops = [0.82, 0.88, 0.94, 1.0, 1.12, 1.24, 1.35, 1.5, 1.65, 1.85, 2.1, 2.35];
    let best = 3, bestDist = Infinity;
    for (let i = 0; i < stops.length; i++) {
      const d = Math.abs(stops[i] - fs);
      if (d < bestDist) { bestDist = d; best = i; }
    }
    out.dynamicType = best;
  }
  if (Array.isArray(out.launchArgs)) {
    out.launchArgs = out.launchArgs.map((a) => (/\s/.test(String(a)) ? `"${String(a)}"` : String(a))).join(' ');
  }
  if (typeof out.connectivity === 'string') {
    out.network = {
      ...(currentSettings?.network ?? {}),
      ...(out.network && typeof out.network === 'object' ? out.network : {}),
      connectivity: out.connectivity,
    };
  }
  if (Array.isArray(out.hostMap)) {
    out.network = {
      ...(currentSettings?.network ?? {}),
      ...(out.network && typeof out.network === 'object' ? out.network : {}),
      hostMap: sanitizeHostMap(out.hostMap),
    };
  }
  return out;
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
 * @param {object} [opts.config] Optional initial device/runtime settings patch
 * @param {function} [opts.onFrame] Called when a real frame paints
 * @param {function} [opts.onLog] Called with `{ platform: 'ios', level, tag, message, ... }`
 * @param {function} [opts.onState] Called with `{ platform: 'ios', state, ... }`
 * @param {function} [opts.onStats] Called with `{ platform: 'ios', engineMode, bootMs, frameCount, lastFrameMs, fps }`
 * @param {function} [opts.onNetwork] Called on every network request/update
 * @param {function} [opts.onDiagnostics] Called on diagnostics/report/thrown updates
 * @param {function} [opts.onDownload] Called on system image download progress
 * @returns {Promise<object>}
 */
export async function mountIosWeb({
  container = null,
  canvas = null,
  width = 390,
  height = 844,
  scale = 2,
  bindPointer = true,
  config = null,
  onFrame = null,
  onLog = null,
  onState = null,
  onStats = null,
  onNetwork = null,
  onDiagnostics = null,
  onDownload = null,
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

  const overlayRoot = canvas.parentElement || container || null;
  const ctx = canvas.getContext('2d');
  const engines = createEngines(ENGINES_URL);
  const engine = engines.binary;

  let relayOrigin = config?.relayOrigin ?? config?.network?.relayOrigin ?? null;
  let mocks = Array.isArray(config?.endpointMocks) ? [...config.endpointMocks] : [];
  let blocks = Array.isArray(config?.blockedCalls) ? [...config.blockedCalls] : [];

  const initialNorm = normalizeConfigPatch(config || {}, DEFAULT_SETTINGS);
  let settings = sanitizeSettings({
    ...DEFAULT_SETTINGS,
    ...devicePatchFor(width, height, scale, initialNorm),
    parallelThreads: initialNorm.parallelThreads !== undefined
      ? Boolean(initialNorm.parallelThreads) && globalThis.crossOriginIsolated === true
      : globalThis.crossOriginIsolated === true,
    headlessRender: false,
    systemImageWarm: true,
  });
  let geometry = geometryFor(settings);
  let statusBarMetrics = null;
  let statusBarStyle = null;
  let statusBarHidden = false;
  let sbCanvas = null;
  let destroyed = false;
  let running = false;
  let cleanExited = false;
  let backgrounded = false;
  let bootStart = 0;
  let bootMs = 0;
  let frameCount = 0;
  let lastFrameMs = 0;
  let lastFrame = null;
  let lastInfo = null;
  let lastCompat = null;
  let lastBundleSource = null;
  let lastDiagnostics = null;
  let lastReport = null;
  let lastThrown = null;
  let lastExit = null;
  let textFocus = null;
  let textEl = null;
  let postLaunchTrimTimer = null;
  let stallTimer = null;
  let hiddenSent = false;
  let cachedWindows = null;
  const frameTimes = [];
  const consoleLogs = [];
  const traceLines = [];
  const netlog = new Map();
  let netTotal = 0;
  const webViews = new Map();

  // 0-based touch slot mapping (0..4) so browser PointerEvent.pointerId (>=1) maps to primary touch slot 0
  // on SwiftUI apps (worker.mjs:850 ignores id > 0 on SwiftUI) while supporting multi-touch on UIKit.
  const MAX_TOUCHES = 5;
  const activeTouches = new Map();
  const allocateTouchSlot = (rawId) => {
    const key = Number(rawId ?? 0);
    if (activeTouches.has(key)) return activeTouches.get(key);
    const used = new Set(activeTouches.values());
    for (let slot = 0; slot < MAX_TOUCHES; slot++) {
      if (!used.has(slot)) {
        activeTouches.set(key, slot);
        return slot;
      }
    }
    return 0;
  };
  const releaseTouchSlot = (rawId) => {
    const key = Number(rawId ?? 0);
    const slot = activeTouches.get(key) ?? 0;
    activeTouches.delete(key);
    return slot;
  };

  const imageBitmaps = new Map();
  const runtimeBitmapIds = new Set();
  const loadedFonts = new Map();

  setImageAssets({
    variantFor: (id) => (imageBitmaps.has(id) ? { file: id } : null),
    bitmap: (file) => imageBitmaps.get(file) ?? null,
  });

  // Start background system-image Cache API warm-up while idle (matches app.mjs)
  const warmer = createSystemImageWarm({
    base: SYSIMAGE_URL.href,
    paused: () => running,
  });
  if (settings.systemImageWarm !== false) {
    warmer.start({ config: 'release', tcache: settings.systemTranslationCache !== false });
  }
  try { engine.prewarm({}); } catch { /* ignore */ }

  // Load measured iOS status bar metrics in background
  fetch(STATUS_BAR_METRICS_URL)
    .then((r) => (r.ok ? r.json() : null))
    .then((m) => {
      statusBarMetrics = m;
      if (lastFrame && !destroyed) paintFrame(lastFrame, { recount: false });
    })
    .catch(() => {});

  const emitLog = (level, message, extra = {}) => {
    const tag = extra.tag || extra.subsystem || extra.category || extra.stream || 'ios';
    const entry = { platform: 'ios', level, tag, message: String(message), timestampMs: Date.now(), ...extra };
    consoleLogs.push(entry);
    if (consoleLogs.length > 2000) consoleLogs.shift();
    try { onLog?.(entry); } catch {}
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

  function buildDeviceConfig(warmResult = null) {
    const dc = deviceConfigFor(settings);
    dc.headlessRender = false;
    dc.network = {
      ...dc.network,
      ...(relayOrigin ? { relayOrigin } : {}),
      mocks: mocks.filter((m) => m.enabled !== false),
      blocks: blocks.filter((b) => b.enabled !== false),
    };
    if (warmResult) dc.systemImageWarm = warmResult;
    return dc;
  }

  function updateStatusBarFromFrame(frame) {
    if (!frame || typeof frame !== 'object') return;
    if (frame.statusBar && typeof frame.statusBar === 'object') {
      const rawStyle = frame.statusBar.style;
      if (rawStyle !== undefined) {
        statusBarStyle = rawStyle === 'lightContent' ? 'light' : rawStyle === 'darkContent' ? 'dark' : rawStyle;
      }
      if ('hidden' in frame.statusBar) {
        statusBarHidden = !!frame.statusBar.hidden;
      }
    }
    if ('statusBarStyle' in frame) statusBarStyle = frame.statusBarStyle;
    if ('statusBarHidden' in frame) statusBarHidden = !!frame.statusBarHidden;
  }

  function drawOverlayStatusBar() {
    if (!statusBarMetrics || statusBarHidden || geometry.landscape) return;
    const sbH = Math.max(geometry.safeArea?.top ?? 47, 20);
    const sbPxW = Math.max(1, canvas.width);
    const sbPxH = Math.max(1, Math.round(sbH * geometry.scale));
    const conn = settings.network?.connectivity ?? 'online';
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
      wifi: conn === 'online' ? 3 : null,
      cellular: conn === 'offline' ? null : 4,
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

  function paintConsoleToCanvas(title, subtitle, lines) {
    if (destroyed) return;
    syncCanvasSize();
    const s = geometry.scale;
    const W = geometry.width;
    const H = geometry.height;
    ctx.save();
    ctx.setTransform(s, 0, 0, s, 0, 0);
    ctx.fillStyle = '#0b1020';
    ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = '#111936';
    ctx.fillRect(0, 0, W, 88);
    ctx.fillStyle = '#38bdf8';
    ctx.fillRect(0, 86, W, 2);
    ctx.fillStyle = '#f1f5f9';
    ctx.font = 'bold 16px system-ui, sans-serif';
    ctx.fillText(String(title || 'iOS Program').slice(0, 44), 16, 46);
    ctx.fillStyle = '#94a3b8';
    ctx.font = '12px system-ui, sans-serif';
    ctx.fillText(String(subtitle || '').slice(0, 60), 16, 68);
    ctx.font = '12px ui-monospace, SFMono-Regular, Menlo, monospace';
    const lineH = 18;
    const maxChars = Math.max(24, Math.floor((W - 32) / 7.2));
    const wrapped = [];
    for (const raw of lines) {
      const text = String(raw?.message ?? raw ?? '');
      const lvl = raw?.level || raw?.stream || 'info';
      for (const part of text.split(/\r?\n/)) {
        if (!part) { wrapped.push({ lvl, text: '' }); continue; }
        for (let i = 0; i < part.length; i += maxChars) wrapped.push({ lvl, text: part.slice(i, i + maxChars) });
      }
    }
    const visible = wrapped.slice(-Math.max(1, Math.floor((H - 120) / lineH)));
    if (visible.length === 0) {
      ctx.fillStyle = '#64748b';
      ctx.fillText('(no stdout/stderr output)', 16, 114);
    } else {
      let y = 114;
      for (const row of visible) {
        ctx.fillStyle = row.lvl === 'stderr' || row.lvl === 'error' ? '#f87171' : row.lvl === 'warn' ? '#fbbf24' : '#e2e8f0';
        ctx.fillText(row.text, 16, y);
        y += lineH;
      }
    }
    ctx.restore();
  }

  function schedulePostLaunchTrim(delay = 1500) {
    if (postLaunchTrimTimer !== null) clearTimeout(postLaunchTrimTimer);
    postLaunchTrimTimer = setTimeout(() => {
      postLaunchTrimTimer = null;
      if (!destroyed && running) {
        clearLayerPool();
        clearTintedCache();
        engine.memoryTrim?.({ aggressive: false }).catch?.(() => {});
      }
    }, delay);
  }

  function paintFrame(frame, { recount = true } = {}) {
    if (destroyed || !frame) return;
    decodeFrameInPlace(frame);
    updateStatusBarFromFrame(frame);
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
    if (!frame.launchScreen && recount) {
      frameCount++;
      const isFirst = bootMs === 0 && bootStart > 0;
      if (isFirst) {
        bootMs = +(performance.now() - bootStart).toFixed(1);
        schedulePostLaunchTrim();
        emitState('running', {
          firstFrame: true,
          bootMs,
          width: geometry.width,
          height: geometry.height,
          appName: lastInfo?.displayName ?? lastInfo?.bundleDir ?? null,
          packageId: lastInfo?.bundleId ?? null,
        });
      }
      frameTimes.push(performance.now());
      try {
        onFrame?.({
          width: geometry.width,
          height: geometry.height,
          seq: frameCount,
          renderMs: lastFrameMs,
          firstFrame: isFirst,
          timestampMs: Date.now(),
        });
      } catch {}
      emitStats();
    }
  }

  // ---- Transparent DOM <input>/<textarea> overlay for authentic IME/paste/keyboard editing (matches app.mjs:1456-1484) ----
  const dropTextInput = () => {
    const el = textEl;
    textEl = null;
    el?.remove();
  };
  const placeTextInput = (el, { id, rect, options }) => {
    el.dataset.field = String(id);
    if (!options?.multiline) el.type = options?.secure ? 'password' : 'text';
    el.inputMode = {
      numberPad: 'numeric',
      asciiCapableNumberPad: 'numeric',
      decimalPad: 'decimal',
      phonePad: 'tel',
      emailAddress: 'email',
      URL: 'url',
      webSearch: 'search',
    }[options?.keyboardType] ?? 'text';
    el.enterKeyHint = {
      done: 'done',
      go: 'go',
      send: 'send',
      search: 'search',
      next: 'next',
      return: 'enter',
    }[options?.submitLabel] ?? 'enter';
    if (rect && geometry.width > 0 && geometry.height > 0) {
      Object.assign(el.style, {
        left: `${(rect.x / geometry.width) * 100}%`,
        top: `${(rect.y / geometry.height) * 100}%`,
        width: `${(rect.w / geometry.width) * 100}%`,
        height: `${(rect.h / geometry.height) * 100}%`,
      });
    }
  };
  const handleTextInput = (m) => {
    if (m?.op === 'blur') {
      if (!textFocus || m.id === undefined || textFocus.id === m.id) textFocus = null;
      if (textEl && (m.id === undefined || textEl.dataset.field === String(m.id))) dropTextInput();
      return;
    }
    if (m?.op !== 'focus') return;
    textFocus = { id: m.id, rect: m.rect, options: m.options ?? {}, text: m.text ?? '' };
    if (!overlayRoot || typeof document === 'undefined') return;
    const wantTag = m.options?.multiline ? 'TEXTAREA' : 'INPUT';
    if (textEl && textEl.dataset.field === String(m.id) && textEl.tagName === wantTag) {
      const el = textEl;
      placeTextInput(el, m);
      if (el.value !== m.text) {
        el.value = m.text ?? '';
        try { el.setSelectionRange?.(el.value.length, el.value.length); } catch {}
      }
      if (document.activeElement !== el) el.focus({ preventScroll: true });
      return;
    }
    dropTextInput();
    const el = document.createElement(m.options?.multiline ? 'textarea' : 'input');
    el.className = 'ios-text-input-overlay';
    el.autocomplete = 'off';
    Object.assign(el.style, {
      position: 'absolute',
      zIndex: '20',
      margin: '0',
      padding: '0',
      border: '0',
      outline: 'none',
      background: 'transparent',
      color: 'transparent',
      caretColor: 'transparent',
      font: '17px system-ui',
      resize: 'none',
      overflow: 'hidden',
    });
    placeTextInput(el, m);
    el.value = m.text ?? '';
    const send = () => {
      if (textFocus && textFocus.id === m.id) textFocus.text = el.value;
      engine.textInput({
        id: m.id,
        input: 'text',
        text: el.value,
        selectionStart: el.selectionStart ?? el.value.length,
        selectionEnd: el.selectionEnd ?? el.value.length,
      });
    };
    el.addEventListener('input', send);
    el.addEventListener('select', send);
    el.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter' && !m.options?.multiline) {
        e.preventDefault();
        engine.textInput({ id: m.id, input: 'submit', text: el.value, selectionStart: el.value.length, selectionEnd: el.value.length });
      }
    });
    el.addEventListener('blur', () => {
      if (textEl !== el) return;
      textEl = null;
      if (textFocus?.id === m.id) textFocus = null;
      el.remove();
      engine.textInput({ id: m.id, input: 'blur' });
    });
    overlayRoot.appendChild(el);
    textEl = el;
    el.focus({ preventScroll: true });
  };

  // ---- Sandboxed iframe host for WKWebView overlays ----
  const clearWebViews = () => {
    for (const el of webViews.values()) el.remove();
    webViews.clear();
  };
  const handleWebView = (m) => {
    if (!m || !overlayRoot || typeof document === 'undefined') return;
    if (m.op === 'destroy') {
      webViews.get(m.id)?.remove();
      webViews.delete(m.id);
      return;
    }
    let frameEl = webViews.get(m.id);
    if (!frameEl && (m.op === 'create' || m.op === 'load' || m.op === 'html' || m.op === 'frame')) {
      frameEl = document.createElement('iframe');
      frameEl.sandbox = 'allow-scripts allow-forms allow-popups allow-same-origin';
      frameEl.referrerPolicy = 'no-referrer';
      Object.assign(frameEl.style, {
        position: 'absolute',
        zIndex: '15',
        border: '0',
        background: '#ffffff',
      });
      frameEl.addEventListener('load', () => {
        engine.webReport?.({ id: m.id, code: 'finish', url: frameEl.src || 'about:blank', title: '' });
      });
      overlayRoot.appendChild(frameEl);
      webViews.set(m.id, frameEl);
    }
    if (!frameEl) return;
    if (m.rect && geometry.width > 0 && geometry.height > 0) {
      Object.assign(frameEl.style, {
        left: `${(m.rect.x / geometry.width) * 100}%`,
        top: `${(m.rect.y / geometry.height) * 100}%`,
        width: `${(m.rect.w / geometry.width) * 100}%`,
        height: `${(m.rect.h / geometry.height) * 100}%`,
        display: m.hidden ? 'none' : 'block',
      });
    }
    if (m.op === 'load' && m.url) {
      engine.webReport?.({ id: m.id, code: 'start', url: m.url });
      frameEl.src = m.url;
    } else if (m.op === 'html' && typeof m.html === 'string') {
      frameEl.srcdoc = m.html;
    }
  };

  function resetResources() {
    dropTextInput();
    clearWebViews();
    activeTouches.clear();
    for (const id of runtimeBitmapIds) setBitmapPixels(id, null);
    runtimeBitmapIds.clear();
    for (const bmp of imageBitmaps.values()) {
      if (bmp && typeof bmp.close === 'function') bmp.close();
      else if (bmp && 'width' in bmp) { bmp.width = 0; bmp.height = 0; }
    }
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

  const startStallWatch = () => {
    clearInterval(stallTimer);
    let lastNoticed = 0;
    stallTimer = setInterval(() => {
      if (destroyed || !running || !engine.worker) { clearInterval(stallTimer); stallTimer = null; return; }
      const stall = engine.stallOf?.();
      if (!stall?.beat) return;
      if (stall.loopSilentMs >= 15000 && performance.now() - lastNoticed >= 30000) {
        lastNoticed = performance.now();
        emitLog('warn', `Engine heartbeat stalled: ${stallSentence(stall)}`, { tag: 'watchdog' });
      }
    }, 2500);
  };

  const onPermissionPrompt = (p) => {
    if (p?.id !== undefined) engine.permissionAnswer({ id: p.id, value: 'denied', once: true });
  };

  const unsubs = [
    engine.on('frame', (frame) => paintFrame(frame)),
    // Synchronous <canvas> blit (matches app.mjs:1379) so images are immediately ready when the next frame arrives
    engine.on('imagebitmap', (b) => {
      try {
        const u8 = b.rgba instanceof Uint8ClampedArray
          ? b.rgba
          : new Uint8ClampedArray(b.rgba.buffer ?? b.rgba, b.rgba.byteOffset ?? 0, b.rgba.byteLength ?? b.width * b.height * 4);
        const prev = imageBitmaps.get(b.id);
        if (prev && 'width' in prev) { prev.width = 0; prev.height = 0; }
        const c = typeof document !== 'undefined'
          ? document.createElement('canvas')
          : new OffscreenCanvas(b.width, b.height);
        c.width = b.width;
        c.height = b.height;
        c.getContext('2d').putImageData(new ImageData(u8, b.width, b.height), 0, 0);
        imageBitmaps.set(b.id, c);
      } catch (err) {
        emitLog('warn', `Failed to load imagebitmap ${b?.id}: ${err?.message ?? err}`);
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
    engine.on('font', (f) => {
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
          const face = new FontFace(f.family, f.bytes, { weight: '1 1000', style: 'normal' });
          if (face.status === 'error') throw new Error('Browser refused font data');
          document.fonts?.add(face);
          loadedFonts.set(f.names[0], [face]);
          registerFontAlias(f.names, f.family, metrics);
          face.load().then(
            () => { if (!destroyed && lastFrame) paintFrame(lastFrame, { recount: false }); },
            () => { unregisterFontAlias(f.names); registerFontAlias(f.names, null, metrics); }
          );
        } catch {
          registerFontAlias(f.names, null, metrics);
        }
      }
    }),
    engine.on('statusbar', (sb) => {
      if (sb?.style !== undefined) statusBarStyle = sb.style;
      if (sb?.hidden !== undefined) statusBarHidden = !!sb.hidden;
    }),
    engine.on('textinput', (ev) => handleTextInput(ev)),
    engine.on('webview', (m) => handleWebView(m)),
    engine.on('orientation-request', (d) => {
      const want = d?.raw === 3 || d?.raw === 4 ? 'landscape' : 'portrait';
      if (settings.orientation !== want) {
        settings = sanitizeSettings({ ...settings, orientation: want });
        syncCanvasSize();
        if (running && engine.worker) engine.setDevice(buildDeviceConfig());
        emitState('running', { width: geometry.width, height: geometry.height, orientation: want });
      }
    }),
    engine.on('download', (d) => {
      try { onDownload?.(d); } catch {}
      if (!d?.finished && d?.total > 0) {
        const mib = (n) => (n / 1048576).toFixed(1);
        emitState('loading', {
          text: `Downloading iOS runtime (${mib(d.received)} / ${mib(d.total)} MiB)`,
          progress: Math.min(1, d.received / d.total),
        });
      }
    }),
    engine.on('network', (entry) => {
      const id = entry?.id ?? `net-${++netTotal}`;
      const prev = netlog.get(id);
      const merged = prev ? { ...prev, ...entry, id } : { seq: ++netTotal, ...entry, id };
      netlog.set(id, merged);
      if (netlog.size > 1500) netlog.delete(netlog.keys().next().value);
      try { onNetwork?.({ platform: 'ios', ...merged }); } catch {}
    }),
    engine.on('trace', (line) => {
      const lines = Array.isArray(line) ? line : [String(line)];
      for (const l of lines) {
        traceLines.push(l);
        if (traceLines.length > 2000) traceLines.shift();
      }
    }),
    engine.on('diagnostics', (d) => {
      lastDiagnostics = d;
      try { onDiagnostics?.({ platform: 'ios', ...d }); } catch {}
    }),
    engine.on('report', (r) => {
      lastReport = r;
      try { onDiagnostics?.({ platform: 'ios', report: r, summary: r?.text }); } catch {}
    }),
    engine.on('thrown', (t) => {
      lastThrown = t;
      try { onDiagnostics?.({ platform: 'ios', thrown: t }); } catch {}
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
      lastExit = e;
      clearInterval(stallTimer);
      stallTimer = null;
      activeTouches.clear();
      dropTextInput();
      const isCleanZero = e?.reason === 'exit' && (e?.code === 0 || e?.code === undefined);
      if (isCleanZero && frameCount === 0) {
        cleanExited = true;
        if (bootMs === 0 && bootStart > 0) bootMs = +(performance.now() - bootStart).toFixed(1);
        const title = lastInfo?.displayName ?? lastInfo?.bundleDir ?? 'iOS Program';
        const sub = `Exited with status ${e?.code ?? 0}${e?.steps ? ` · ${Number(e.steps).toLocaleString('en-US')} insns` : ''}`;
        paintConsoleToCanvas(title, sub, consoleLogs);
        frameCount = 1;
        emitState('exited', { firstFrame: true, bootMs, exitCode: 0, exit: e, width: geometry.width, height: geometry.height });
        try { onFrame?.({ width: geometry.width, height: geometry.height, seq: frameCount, renderMs: 1, firstFrame: true, timestampMs: Date.now() }); } catch {}
        emitStats();
      } else {
        const nextState = e?.reason === 'crash' || e?.reason === 'error'
          ? 'crashed'
          : e?.reason === 'exit'
            ? 'exited'
            : 'stopped';
        emitState(nextState, { exit: e, exitCode: e?.code ?? null, message: e?.message ?? null });
      }
      if (e?.message) emitLog(e.reason === 'error' || e.reason === 'crash' ? 'error' : 'info', e.message);
    }),
    // Note: worker.mjs emits 'permission-prompt' (subscribe to both for safety)
    engine.on('permission-prompt', onPermissionPrompt),
    engine.on('permission', onPermissionPrompt),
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

  const ensureForegroundIfBackgrounded = () => {
    if (!backgrounded || destroyed || !running) return;
    backgrounded = false;
    engine.lifecycle?.('foreground', 0, 'home').catch(() => {});
  };

  function sendInput(ev = {}) {
    if (destroyed || !running) return;
    const type = String(ev.type || '').toLowerCase();
    const scaleX = ev.normalized ? geometry.width : 1;
    const scaleY = ev.normalized ? geometry.height : 1;
    const x = (Number(ev.x) || 0) * scaleX;
    const y = (Number(ev.y) || 0) * scaleY;

    if (type === 'pointerdown') {
      ensureForegroundIfBackgrounded();
      const slot = allocateTouchSlot(ev.pointerId ?? ev.id ?? 0);
      engine.pointer('down', x, y, performance.now(), slot ? { id: slot } : {});
    } else if (type === 'pointermove') {
      const rawId = ev.pointerId ?? ev.id ?? 0;
      if (activeTouches.has(Number(rawId)) || ev.buttons) {
        const slot = allocateTouchSlot(rawId);
        engine.pointer('move', x, y, performance.now(), slot ? { id: slot } : {});
      }
    } else if (type === 'pointerup' || type === 'pointercancel') {
      const slot = releaseTouchSlot(ev.pointerId ?? ev.id ?? 0);
      engine.pointer(type === 'pointercancel' ? 'cancel' : 'up', x, y, performance.now(), slot ? { id: slot } : {});
    } else if (type === 'tap') {
      ensureForegroundIfBackgrounded();
      const t = performance.now();
      engine.pointer('down', x, y, t);
      setTimeout(() => { if (!destroyed && running) engine.pointer('up', x, y, performance.now()); }, ev.holdMs ?? 45);
    } else if (type === 'swipe') {
      ensureForegroundIfBackgrounded();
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
      ensureForegroundIfBackgrounded();
      engine.wheel(ev.x !== undefined ? x : geometry.width / 2, ev.y !== undefined ? y : geometry.height / 2, Number(ev.dx) || 0, Number(ev.dy) || 0, performance.now());
    } else if (type === 'text') {
      ensureForegroundIfBackgrounded();
      const str = String(ev.text ?? ev.value ?? '');
      if (textFocus) {
        const cur = ev.replace === true ? str : `${String(textFocus.text ?? '')}${str}`;
        textFocus.text = cur;
        if (textEl) textEl.value = cur;
        engine.textInput({ id: textFocus.id, input: 'text', text: cur, selectionStart: cur.length, selectionEnd: cur.length });
        if (ev.submit === true && !textFocus.options?.multiline) {
          engine.textInput({ id: textFocus.id, input: 'submit', text: cur, selectionStart: cur.length, selectionEnd: cur.length });
        }
      }
    } else if (type === 'key' || type === 'keydown' || type === 'keyup') {
      ensureForegroundIfBackgrounded();
      const action = type === 'keyup' || ev.action === 'up' ? 'up' : 'down';
      const key = String(ev.key ?? '');
      const code = String(ev.code ?? '');
      const textVal = ev.text ?? (key.length === 1 ? key : '');
      const mods = { shift: !!ev.shiftKey, ctrl: !!ev.ctrlKey, alt: !!ev.altKey, meta: !!ev.metaKey };

      if (textFocus) {
        if (action === 'up') return;
        let cur = String(textFocus.text ?? '');
        if (key === 'Escape') {
          const id = textFocus.id;
          textFocus = null;
          dropTextInput();
          engine.textInput({ id, input: 'blur' });
          return;
        }
        if (key === 'Backspace') {
          cur = cur.slice(0, -1);
          textFocus.text = cur;
          if (textEl) textEl.value = cur;
          engine.textInput({ id: textFocus.id, input: 'text', text: cur, selectionStart: cur.length, selectionEnd: cur.length });
        } else if (key === 'Enter') {
          if (textFocus.options?.multiline) {
            cur += '\n';
            textFocus.text = cur;
            if (textEl) textEl.value = cur;
            engine.textInput({ id: textFocus.id, input: 'text', text: cur, selectionStart: cur.length, selectionEnd: cur.length });
          } else {
            engine.textInput({ id: textFocus.id, input: 'submit', text: cur, selectionStart: cur.length, selectionEnd: cur.length });
          }
        } else if (textVal && !mods.ctrl && !mods.meta) {
          cur += textVal;
          textFocus.text = cur;
          if (textEl) textEl.value = cur;
          engine.textInput({ id: textFocus.id, input: 'text', text: cur, selectionStart: cur.length, selectionEnd: cur.length });
        }
        return;
      }

      if (key) {
        if (type === 'key' && !ev.action) {
          engine.key('down', key, code, mods, textVal);
          engine.key('up', key, code, mods, '');
        } else {
          engine.key(action, key, code, mods, action === 'up' ? '' : textVal);
        }
      }
    } else if (type === 'back') {
      sendInput({ type: 'swipe', fromX: 6, fromY: geometry.height / 2, toX: geometry.width * 0.72, toY: geometry.height / 2, durationMs: 180 });
    } else if (type === 'home') {
      backgrounded = true;
      engine.lifecycle?.('background', 120, 'home').catch(() => {});
    } else if (type === 'foreground' || type === 'resume') {
      backgrounded = false;
      engine.lifecycle?.('foreground', 60, 'home').catch(() => {});
    } else if (type === 'requestframe') {
      if (lastFrame) paintFrame(lastFrame, { recount: false });
    }
  }

  const domListeners = [];
  const listen = (el, type, fn, opts) => {
    el.addEventListener(type, fn, opts);
    domListeners.push(() => el.removeEventListener(type, fn, opts));
  };

  if (typeof document !== 'undefined') {
    listen(document, 'visibilitychange', () => {
      if (destroyed) return;
      if (document.visibilityState === 'hidden') {
        clearLayerPool();
        clearTintedCache();
        engine.memoryTrim?.({ aggressive: true }).catch?.(() => {});
        if (running && engine.lifecycle) {
          hiddenSent = true;
          engine.lifecycle('background', 0, 'visibility').catch(() => {});
        }
      } else if (hiddenSent && running && engine.lifecycle) {
        hiddenSent = false;
        engine.lifecycle('foreground', 0, 'visibility').catch(() => {});
      }
    });
  }

  if (bindPointer) {
    listen(canvas, 'pointerdown', (e) => {
      if (e.button !== 0) return;
      canvas.setPointerCapture?.(e.pointerId);
      canvas.focus?.();
      const pt = toPoint(e.clientX, e.clientY);
      sendInput({ type: 'pointerdown', x: pt.x, y: pt.y, pointerId: e.pointerId });
    });
    listen(canvas, 'pointermove', (e) => {
      if (!activeTouches.has(Number(e.pointerId)) && !e.buttons) return;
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
      sendInput({ type: 'key', action: 'down', key: e.key, code: e.code, shiftKey: e.shiftKey, ctrlKey: e.ctrlKey, altKey: e.altKey, metaKey: e.metaKey });
    });
    listen(canvas, 'keyup', (e) => {
      if (!running) return;
      sendInput({ type: 'key', action: 'up', key: e.key, code: e.code, shiftKey: e.shiftKey, ctrlKey: e.ctrlKey, altKey: e.altKey, metaKey: e.metaKey });
    });
  }

  async function openBundleFromInput(fileOrBytes, name) {
    if (Array.isArray(fileOrBytes)) {
      return bundleFromFiles(fileOrBytes, { name: name || 'App.app', size: 0 });
    }
    if (typeof Blob !== 'undefined' && fileOrBytes instanceof Blob) {
      // openInput automatically picks FileZipArchive range-reading for archives > 2 MiB,
      // raw Mach-O executable wrapping, or zero-copy File handOver (preventing 2x RAM spikes).
      return openInput(fileOrBytes);
    }
    let rawBytes;
    if (fileOrBytes instanceof Uint8Array) {
      rawBytes = fileOrBytes;
    } else if (fileOrBytes instanceof ArrayBuffer) {
      rawBytes = new Uint8Array(fileOrBytes);
    } else {
      throw new Error('loadFile expects a File, Blob, ArrayBuffer, Uint8Array, or folder file entries');
    }
    if (isMachO(rawBytes)) {
      return bundleFromExecutable(rawBytes, name || 'program');
    }
    return bundleFromZip(rawBytes, { name: name || 'app.ipa', size: rawBytes.length });
  }

  async function loadFile(fileOrBytes, name = 'app.ipa') {
    if (destroyed) throw new Error('iOS web engine was destroyed');
    if (running) {
      running = false;
      await engine.stop({ graceMs: 800, keep: false }).catch(() => {});
    }
    clearInterval(stallTimer);
    stallTimer = null;
    resetResources();
    frameCount = 0;
    bootMs = 0;
    cleanExited = false;
    backgrounded = false;
    lastFrame = null;
    lastInfo = null;
    lastCompat = null;
    lastDiagnostics = null;
    lastReport = null;
    lastThrown = null;
    lastExit = null;
    cachedWindows = null;
    statusBarStyle = null;
    statusBarHidden = false;
    textFocus = null;
    consoleLogs.length = 0;
    traceLines.length = 0;
    netlog.clear();
    netTotal = 0;
    bootStart = performance.now();
    lastBundleSource = { fileOrBytes, name };
    emitState('loading', { fileName: name });

    const warmResult = warmer.stop();
    const displayName = (typeof Blob !== 'undefined' && fileOrBytes instanceof Blob && fileOrBytes.name) || name;
    const bundle = await openBundleFromInput(fileOrBytes, displayName);
    const info = await analyzeBundle(bundle);
    lastInfo = info;
    lastCompat = analyzeIpaCompatibility(info);

    if (!info.canRun) {
      const msg = (info.refusals ?? []).map((r) => `${r.code}: ${r.message}`).join('; ') || 'app refused';
      emitState('error', { message: msg, refusals: info.refusals, compat: lastCompat });
      throw new Error(`${info.displayName ?? displayName}: ${msg}`);
    }

    if (bundle.archive && typeof bundle.handOver === 'function') {
      const handed = await bundle.handOver();
      if (handed.file) {
        await engine.loadApp({
          info,
          archive: { file: handed.file, prefix: handed.prefix, keep: false },
        });
      } else {
        const bytes = handed.bytes;
        const transfer = handed.transfer?.length ? handed.transfer : [bytes.buffer];
        await engine.loadApp({
          info,
          archive: { bytes, prefix: handed.prefix, keep: false },
        }, transfer);
      }
    } else {
      const paths = bundle.paths();
      const files = [];
      const transfer = [];
      for (const p of paths) {
        const b = (await bundle.read(p)).slice();
        files.push({ path: p, bytes: b });
        transfer.push(b.buffer);
      }
      await engine.loadApp({ info, files }, transfer);
    }

    emitState('starting', {
      appName: info.displayName ?? displayName,
      packageId: info.bundleId ?? null,
      compat: lastCompat,
    });
    const dc = buildDeviceConfig(warmResult);
    running = true;
    startStallWatch();
    await engine.start(dc);

    return {
      platform: 'ios',
      appName: info.displayName ?? info.bundleDir ?? displayName,
      packageId: info.bundleId ?? null,
      width: geometry.width,
      height: geometry.height,
      compat: lastCompat,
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

  function configure(patch = {}) {
    if (destroyed) return geometry;
    if (patch.relayOrigin !== undefined || patch.network?.relayOrigin !== undefined) {
      relayOrigin = patch.network?.relayOrigin ?? patch.relayOrigin ?? null;
    }
    if (Array.isArray(patch.endpointMocks)) mocks = [...patch.endpointMocks];
    if (Array.isArray(patch.blockedCalls)) blocks = [...patch.blockedCalls];
    const norm = normalizeConfigPatch(patch, settings);
    settings = sanitizeSettings({ ...settings, ...norm });
    syncCanvasSize();
    if (running && engine.worker) {
      const dc = buildDeviceConfig();
      engine.setDevice(dc);
      engine.setEnvironment({
        appearance: dc.appearance,
        dynamicType: dc.dynamicType,
        locale: dc.locale,
        language: dc.language,
        region: dc.region,
        timeZone: dc.timeZone,
        hour24: dc.hour24,
        reduceMotion: dc.reduceMotion,
        battery: dc.battery,
        network: dc.network,
      });
    }
    if (lastFrame) paintFrame(lastFrame, { recount: false });
    return geometry;
  }

  function resize(w, h, s = geometry.scale) {
    return configure(devicePatchFor(w, h, s));
  }

  async function relaunch(patch = null) {
    if (patch) configure(patch);
    if (!lastBundleSource) throw new Error('No iOS app loaded to relaunch');
    return loadFile(lastBundleSource.fileOrBytes, lastBundleSource.name);
  }

  function getLayoutBounds() {
    if (!lastFrame) {
      return { screen: { width: geometry.width, height: geometry.height, unit: 'points' }, frames: frameCount, elements: [] };
    }
    decodeFrameInPlace(lastFrame);
    const elements = layoutBoundsFromFrame(lastFrame);
    return {
      screen: { width: lastFrame.width ?? geometry.width, height: lastFrame.height ?? geometry.height, unit: 'points' },
      frames: frameCount,
      elements,
    };
  }

  async function getViewTree({ maxNodes = 800 } = {}) {
    if (!running || !engine.worker) return { windows: [], rendered: [], truncated: false };
    let tree = { windows: [], truncated: false };
    try {
      tree = await fetchViewTree((q, a) => engine.pluginQuery(q, a), { known: cachedWindows });
      cachedWindows = (tree.windows ?? []).map((w) => w.handle).filter(Boolean);
    } catch { /* SwiftUI apps may have no UIKit windows */ }
    const rendered = lastFrame ? renderedHierarchyOf(lastFrame, null, maxNodes) : [];
    return { windows: tree.windows ?? [], truncated: !!tree.truncated, rendered };
  }

  function getDiagnostics() {
    const lines = [];
    if (lastCompat) lines.push(formatIpaCompatReport(lastCompat));
    if (lastReport?.text) lines.push('', '--- Engine Report ---', lastReport.text);
    if (lastDiagnostics?.summary) lines.push('', '--- Diagnostics ---', lastDiagnostics.summary);
    if (lastExit) lines.push('', `--- Exit ---\nreason=${lastExit.reason} code=${lastExit.code ?? 'n/a'} ${lastExit.message ?? ''}`);
    if (traceLines.length) lines.push('', '--- Execution Trace (last 60 lines) ---', ...traceLines.slice(-60));
    return {
      platform: 'ios',
      app: lastInfo ? { name: lastInfo.displayName ?? lastInfo.bundleDir, bundleId: lastInfo.bundleId ?? null } : null,
      compat: lastCompat,
      diagnostics: lastDiagnostics,
      report: lastReport,
      thrown: lastThrown,
      exit: lastExit,
      traceTail: traceLines.slice(-100),
      text: lines.join('\n').trim(),
    };
  }

  function getNetworkLog() {
    return { requests: [...netlog.values()], total: netTotal };
  }

  function setNetworkRules({ mocks: nextMocks, blocks: nextBlocks, hostRedirects, relayOrigin: nextRelay, harReplay } = {}) {
    if (Array.isArray(nextMocks)) mocks = nextMocks.map((m, i) => ({ id: m.id ?? `mock-${i + 1}`, enabled: m.enabled !== false, ...m }));
    if (Array.isArray(nextBlocks)) blocks = nextBlocks.map((b, i) => ({ id: b.id ?? `block-${i + 1}`, enabled: b.enabled !== false, ...b }));
    if (nextRelay !== undefined) relayOrigin = nextRelay;
    const patch = {};
    if (Array.isArray(hostRedirects)) patch.hostMap = hostRedirects;
    configure(patch);
    if (harReplay !== undefined) engine.setHarReplay?.(harReplay);
    return { ok: true };
  }

  function screenshot() {
    return canvas.toDataURL('image/png');
  }

  async function destroy() {
    if (destroyed) return;
    destroyed = true;
    running = false;
    warmer.stop();
    if (postLaunchTrimTimer !== null) { clearTimeout(postLaunchTrimTimer); postLaunchTrimTimer = null; }
    if (stallTimer !== null) { clearInterval(stallTimer); stallTimer = null; }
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
  return {
    loadFile,
    loadDemo,
    sendInput,
    resize,
    configure,
    setDevice: configure,
    relaunch,
    screenshot,
    getLayoutBounds,
    getViewTree,
    getDiagnostics,
    getNetworkLog,
    setNetworkRules,
    setHarReplay: (cfg) => engine.setHarReplay?.(cfg),
    harReplayStatus: () => engine.harReplayStatus?.(),
    openURL: (url) => engine.openURL?.(String(url)),
    openIntent: (intent) => engine.openURL?.(typeof intent === 'string' ? intent : (intent?.url || intent?.data || '')),
    memoryWarning: () => engine.memoryWarning?.(),
    pluginQuery: (q, a) => engine.pluginQuery?.(q, a),
    invokeMethod: (a) => engine.invokeMethod?.(a),
    methodHook: (a) => engine.methodHook?.(a),
    codeService: (op, a) => engine.codeService?.(op, a),
    debugOp: (op, a) => engine.debugOp?.(op, a),
    destroy,
  };
}
