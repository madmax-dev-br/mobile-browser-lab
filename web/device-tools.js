/**
 * Mobile Browser Lab — Device Viewport Tools & Inspector Utilities
 * Zero external dependencies:
 *  - Device presets catalog (Android dp presets + iOS point presets)
 *  - Device Zoom controller (steps + Fit + middle-button drag pan)
 *  - Fullscreen stage overlay (in-page modal layer, never reparents iframes)
 *  - Screen Recorder (MediaRecorder MP4/WebM with live timer)
 *  - Layout Bounds SVG overlay renderer (Android View/Compose + iOS SwiftUI/UIKit)
 *  - HAR 1.2 exporter & diagnostics anonymizer
 */

export const ANDROID_PRESETS = Object.freeze([
  { id: 'phone', label: 'Phone (411 × 914)', width: 411, height: 914, scale: 2 },
  { id: 'compact', label: 'Compact (360 × 800)', width: 360, height: 800, scale: 2 },
  { id: 'standard', label: 'Studio (390 × 844)', width: 390, height: 844, scale: 2 },
  { id: 'large', label: 'Large (412 × 892)', width: 412, height: 892, scale: 2 },
  { id: 'small', label: 'Small (320 × 640)', width: 320, height: 640, scale: 2 },
  { id: 'tablet', label: 'Tablet (800 × 1280)', width: 800, height: 1280, scale: 1 },
]);

export const IOS_PRESETS = Object.freeze([
  { id: 'iphone-16e', label: 'iPhone 16e (390 × 844)', width: 390, height: 844, scale: 2, safeTop: 47, safeBottom: 34 },
  { id: 'iphone-17', label: 'iPhone 17 (402 × 874)', width: 402, height: 874, scale: 3, safeTop: 62, safeBottom: 34 },
  { id: 'iphone-16', label: 'iPhone 16 (393 × 852)', width: 393, height: 852, scale: 3, safeTop: 59, safeBottom: 34 },
  { id: 'iphone-16-pro-max', label: 'iPhone 16 Pro Max (440 × 956)', width: 440, height: 956, scale: 3, safeTop: 62, safeBottom: 34 },
  { id: 'iphone-se', label: 'iPhone SE (375 × 667)', width: 375, height: 667, scale: 2, safeTop: 20, safeBottom: 0 },
]);

export function presetsForPlatform(platform) {
  return platform === 'ios' ? IOS_PRESETS : ANDROID_PRESETS;
}

export function resolveDeviceDimensions(platform, deviceId, orientation = 'portrait') {
  const presets = presetsForPlatform(platform);
  const preset = presets.find((p) => p.id === deviceId) || presets[0];
  const landscape = orientation === 'landscape';
  const width = landscape ? preset.height : preset.width;
  const height = landscape ? preset.width : preset.height;
  return {
    id: preset.id,
    label: preset.label,
    width,
    height,
    scale: preset.scale || 2,
    safeTop: landscape ? 0 : (preset.safeTop ?? (platform === 'ios' ? 47 : 28)),
    safeBottom: landscape ? (platform === 'ios' ? 20 : 0) : (preset.safeBottom ?? (platform === 'ios' ? 34 : 24)),
    safeSides: landscape && platform === 'ios' ? (preset.safeTop ?? 47) : 0,
    landscape,
  };
}

// ==========================================================================
// Device Zoom Controller
// ==========================================================================

export const ZOOM_STEPS = Object.freeze([0.5, 0.65, 0.8, 0.9, 1, 1.15, 1.3, 1.5, 1.75, 2]);
const STORAGE_ZOOM_KEY = 'mbl-device-zoom';

export class StageZoomController {
  constructor({ stageEl, outBtn, valueBtn, inBtn }) {
    this.stageEl = stageEl;
    this.outBtn = outBtn;
    this.valueBtn = valueBtn;
    this.inBtn = inBtn;
    this.zoom = this._readSaved();
    this._pan = null;

    this._bind();
    this.apply(this.zoom, { persist: false });
  }

  _readSaved() {
    try {
      const raw = localStorage.getItem(STORAGE_ZOOM_KEY);
      if (!raw) return null;
      const n = Number(raw);
      return ZOOM_STEPS.includes(n) ? n : null;
    } catch {
      return null;
    }
  }

  _writeSaved(val) {
    try {
      if (val === null) localStorage.removeItem(STORAGE_ZOOM_KEY);
      else localStorage.setItem(STORAGE_ZOOM_KEY, String(val));
    } catch {
      // ignore storage failure
    }
  }

  _bind() {
    this.outBtn?.addEventListener('click', () => {
      const cur = this.zoom ?? 1;
      const prev = [...ZOOM_STEPS].reverse().find((s) => s < cur - 0.001) ?? ZOOM_STEPS[0];
      this.apply(prev);
    });
    this.inBtn?.addEventListener('click', () => {
      const cur = this.zoom ?? 1;
      const next = ZOOM_STEPS.find((s) => s > cur + 0.001) ?? ZOOM_STEPS[ZOOM_STEPS.length - 1];
      this.apply(next);
    });
    this.valueBtn?.addEventListener('click', () => this.apply(null));

    // Middle-button drag panning when zoomed larger than stage
    const stage = this.stageEl;
    if (!stage) return;
    stage.addEventListener(
      'pointerdown',
      (ev) => {
        if (ev.button !== 1) return;
        if (stage.scrollWidth <= stage.clientWidth && stage.scrollHeight <= stage.clientHeight) return;
        ev.preventDefault();
        ev.stopPropagation();
        this._pan = {
          id: ev.pointerId,
          x: ev.clientX,
          y: ev.clientY,
          left: stage.scrollLeft,
          top: stage.scrollTop,
        };
        stage.dataset.panning = 'true';
        try { stage.setPointerCapture(ev.pointerId); } catch {}
      },
      true
    );
    stage.addEventListener(
      'pointermove',
      (ev) => {
        if (!this._pan || ev.pointerId !== this._pan.id) return;
        ev.preventDefault();
        ev.stopPropagation();
        stage.scrollLeft = this._pan.left - (ev.clientX - this._pan.x);
        stage.scrollTop = this._pan.top - (ev.clientY - this._pan.y);
      },
      true
    );
    const endPan = (ev) => {
      if (!this._pan || ev.pointerId !== this._pan.id) return;
      ev.stopPropagation();
      this._pan = null;
      delete stage.dataset.panning;
      try { stage.releasePointerCapture(ev.pointerId); } catch {}
    };
    stage.addEventListener('pointerup', endPan, true);
    stage.addEventListener('pointercancel', endPan, true);
    stage.addEventListener('mousedown', (ev) => { if (ev.button === 1) ev.preventDefault(); }, true);
  }

  apply(zoom, { persist = true } = {}) {
    this.zoom = zoom;
    if (persist) this._writeSaved(zoom);
    if (this.stageEl) {
      if (zoom === null) {
        this.stageEl.style.removeProperty('--stage-zoom');
        delete this.stageEl.dataset.zoomed;
      } else {
        this.stageEl.style.setProperty('--stage-zoom', String(zoom));
        this.stageEl.dataset.zoomed = 'true';
      }
    }
    this.sync();
  }

  sync() {
    const fitted = this.zoom === null;
    const cur = this.zoom ?? 1;
    if (this.valueBtn) {
      this.valueBtn.textContent = fitted ? 'Fit' : `${Math.round(cur * 100)}%`;
      this.valueBtn.title = fitted ? 'Fitted to stage' : 'Click to reset to Fit';
      this.valueBtn.setAttribute('aria-pressed', String(fitted));
    }
    if (this.outBtn) this.outBtn.disabled = !fitted && cur <= ZOOM_STEPS[0] + 0.001;
    if (this.inBtn) this.inBtn.disabled = !fitted && cur >= ZOOM_STEPS[ZOOM_STEPS.length - 1] - 0.001;
  }
}

// ==========================================================================
// Fullscreen Stage Overlay (In-Page — Zero DOM Reparenting)
// ==========================================================================

export class StageFullscreenController {
  constructor({ stageEl, openBtn, closeBtn }) {
    this.stageEl = stageEl;
    this.openBtn = openBtn;
    this.closeBtn = closeBtn;
    this.active = false;
    this._prevFocus = null;

    this.openBtn?.addEventListener('click', () => this.toggle());
    this.closeBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.close();
    });
    this.stageEl?.addEventListener('click', (e) => {
      if (this.active && e.target === this.stageEl) this.close();
    });
    window.addEventListener(
      'keydown',
      (e) => {
        if (this.active && e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          this.close();
        }
      },
      true
    );
  }

  toggle() {
    if (this.active) this.close();
    else this.open();
  }

  open() {
    if (this.active || !this.stageEl) return;
    this.active = true;
    this._prevFocus = document.activeElement;
    this.stageEl.classList.add('is-fullscreen');
    document.documentElement.classList.add('has-stage-fullscreen');
    if (this.closeBtn) this.closeBtn.hidden = false;
    this.openBtn?.setAttribute('aria-pressed', 'true');
    this.closeBtn?.focus({ preventScroll: true });
  }

  close() {
    if (!this.active || !this.stageEl) return;
    this.active = false;
    this.stageEl.classList.remove('is-fullscreen');
    document.documentElement.classList.remove('has-stage-fullscreen');
    if (this.closeBtn) this.closeBtn.hidden = true;
    this.openBtn?.setAttribute('aria-pressed', 'false');
    if (this._prevFocus && document.contains(this._prevFocus)) {
      this._prevFocus.focus?.({ preventScroll: true });
    }
    this._prevFocus = null;
  }
}

// ==========================================================================
// Screen Recorder (MediaRecorder MP4/WebM)
// ==========================================================================

const RECORDING_MIMES = [
  'video/mp4;codecs=avc1.42E01E',
  'video/mp4',
  'video/webm;codecs=vp9',
  'video/webm;codecs=vp8',
  'video/webm',
];

function pickRecordingMime() {
  if (typeof MediaRecorder !== 'function') return null;
  if (typeof MediaRecorder.isTypeSupported !== 'function') return 'video/webm';
  return RECORDING_MIMES.find((m) => MediaRecorder.isTypeSupported(m)) || null;
}

export function formatDurationClock(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export class CanvasScreenRecorder {
  constructor() {
    this.active = null;
  }

  get isRecording() {
    return Boolean(this.active);
  }

  get elapsedSeconds() {
    if (!this.active) return 0;
    return (Date.now() - this.active.startedAt) / 1000;
  }

  start(sourceCanvas, { fps = 24, maxSeconds = 180, onTick = null, onAutoStop = null } = {}) {
    if (this.active) throw new Error('Recording already in progress');
    if (!sourceCanvas || sourceCanvas.width === 0 || sourceCanvas.height === 0) {
      throw new Error('No rendered canvas frame available to record');
    }
    const mimeType = pickRecordingMime();
    if (!mimeType) throw new Error('This browser does not support MediaRecorder video capture');

    const recCanvas = document.createElement('canvas');
    recCanvas.width = sourceCanvas.width - (sourceCanvas.width % 2);
    recCanvas.height = sourceCanvas.height - (sourceCanvas.height % 2);
    if (recCanvas.width < 2 || recCanvas.height < 2) {
      throw new Error('Canvas dimensions too small for recording');
    }
    if (typeof recCanvas.captureStream !== 'function') {
      throw new Error('This browser does not support canvas.captureStream()');
    }

    const rctx = recCanvas.getContext('2d');
    const paintOnce = () => {
      try {
        rctx.drawImage(sourceCanvas, 0, 0, recCanvas.width, recCanvas.height);
      } catch {
        // ignore transient draw error
      }
    };
    paintOnce();

    const stream = recCanvas.captureStream(fps);
    const chunks = [];
    const recorder = new MediaRecorder(stream, {
      mimeType,
      videoBitsPerSecond: Math.min(6_000_000, Math.max(800_000, recCanvas.width * recCanvas.height * fps * 0.1)),
    });
    recorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) chunks.push(ev.data);
    };
    recorder.start(500);

    const drawTimer = setInterval(paintOnce, Math.round(1000 / fps));
    const startedAt = Date.now();
    const tickTimer = setInterval(() => {
      const secs = (Date.now() - startedAt) / 1000;
      onTick?.(secs);
      if (secs >= maxSeconds) {
        this.stop().then((res) => onAutoStop?.(res)).catch(() => {});
      }
    }, 500);

    const container = /^video\/mp4/i.test(mimeType) ? 'mp4' : 'webm';
    this.active = {
      recorder,
      stream,
      recCanvas,
      chunks,
      drawTimer,
      tickTimer,
      startedAt,
      mimeType: recorder.mimeType || mimeType,
      container,
      width: recCanvas.width,
      height: recCanvas.height,
      stopping: null,
    };

    return { container, width: recCanvas.width, height: recCanvas.height, fps };
  }

  stop() {
    const rec = this.active;
    if (!rec) return Promise.resolve(null);
    if (rec.stopping) return rec.stopping;

    clearInterval(rec.drawTimer);
    clearInterval(rec.tickTimer);

    rec.stopping = new Promise((resolve) => {
      const finalize = () => {
        const blob = new Blob(rec.chunks, { type: rec.mimeType.split(';')[0] });
        for (const track of rec.stream.getTracks()) {
          try { track.stop(); } catch {}
        }
        rec.recCanvas.width = 0;
        rec.recCanvas.height = 0;
        const seconds = Math.round(((Date.now() - rec.startedAt) / 100)) / 10;
        if (this.active === rec) this.active = null;
        resolve({
          blob,
          container: rec.container,
          width: rec.width,
          height: rec.height,
          seconds,
          bytes: blob.size,
        });
      };
      rec.recorder.onstop = finalize;
      rec.recorder.onerror = finalize;
      try {
        rec.recorder.stop();
      } catch {
        finalize();
      }
    });

    return rec.stopping;
  }
}

// ==========================================================================
// Layout Bounds SVG Renderer (Android Views/Compose + iOS SwiftUI/UIKit)
// ==========================================================================

const SVG_NS = 'http://www.w3.org/2000/svg';
const BOUNDS_COLORS = {
  text: '#38bdf8',
  image: '#fb923c',
  view: '#f43f5e',
  bounds: '#f43f5e',
  compose: '#f43f5e',
  modifier: '#3b82f6',
  container: '#34d399',
  margin: 'rgba(232, 121, 249, 0.25)',
  highlight: '#facc15',
};

/**
 * Normalize layout bounds from either:
 *  - iOS `{ screen, elements: [...] }`
 *  - Android `{ rects: [...] }` or `{ elements: [...] }` or flat array `[...]`
 */
export function normalizeLayoutElements(raw) {
  if (!raw) return [];
  const arr = Array.isArray(raw)
    ? raw
    : Array.isArray(raw.elements)
    ? raw.elements
    : Array.isArray(raw.rects)
    ? raw.rects
    : Array.isArray(raw.bounds?.elements)
    ? raw.bounds.elements
    : Array.isArray(raw.data)
    ? raw.data
    : [];

  return arr
    .map((item, idx) => {
      if (!item || typeof item !== 'object') return null;
      const b = item.bounds || item.frame || item;
      const left = Number(b.left ?? b.x ?? 0);
      const top = Number(b.top ?? b.y ?? 0);
      const right = Number(b.right ?? (Number.isFinite(b.width ?? b.w) ? left + Number(b.width ?? b.w) : left));
      const bottom = Number(b.bottom ?? (Number.isFinite(b.height ?? b.h) ? top + Number(b.height ?? b.h) : top));
      if (![left, top, right, bottom].every(Number.isFinite) || right <= left || bottom <= top) return null;
      return {
        key: String(item.key ?? item.id ?? `el-${idx}`),
        kind: String(item.kind || item.role || 'view').toLowerCase(),
        name: String(item.name || item.className || item.command || item.kind || 'View'),
        text: String(item.text || item.label || item.accessibilityLabel || item.contentDescription || (Array.isArray(item.texts) ? item.texts.join(' ') : '') || ''),
        testTag: String(item.testTag || item.androidId || ''),
        bounds: { left, top, right, bottom },
      };
    })
    .filter(Boolean)
    .slice(0, 600);
}

export function renderLayoutBoundsSvg(svgEl, elements, logicalW, logicalH, highlightKey = null) {
  if (!svgEl) return;
  const w = Math.max(1, Number(logicalW) || 390);
  const h = Math.max(1, Number(logicalH) || 844);
  svgEl.setAttribute('viewBox', `0 0 ${w} ${h}`);
  svgEl.setAttribute('preserveAspectRatio', 'xMidYMid meet');

  const frag = document.createDocumentFragment();
  for (const el of elements) {
    const { left, top, right, bottom } = el.bounds;
    const rw = right - left;
    const rh = bottom - top;
    const isHl = highlightKey !== null && el.key === highlightKey;
    const color = isHl ? BOUNDS_COLORS.highlight : (BOUNDS_COLORS[el.kind] || BOUNDS_COLORS.view);

    const rect = document.createElementNS(SVG_NS, 'rect');
    rect.setAttribute('x', left.toFixed(1));
    rect.setAttribute('y', top.toFixed(1));
    rect.setAttribute('width', rw.toFixed(1));
    rect.setAttribute('height', rh.toFixed(1));
    rect.setAttribute('fill', isHl ? 'rgba(250, 204, 21, 0.22)' : 'none');
    rect.setAttribute('stroke', color);
    rect.setAttribute('stroke-width', isHl ? '2.2' : '1');
    rect.setAttribute('vector-effect', 'non-scaling-stroke');
    frag.appendChild(rect);
  }
  svgEl.replaceChildren(frag);
}

// ==========================================================================
// HAR 1.2 Exporter & Diagnostics Anonymizer
// ==========================================================================

export function buildHarDocument(entries, appName = 'mobile-app') {
  return {
    log: {
      version: '1.2',
      creator: { name: 'Mobile Browser Lab', version: '1.0.0' },
      comment: `Captured network traffic for ${appName}`,
      entries: (entries || []).map((e) => {
        const started = new Date(e.timestampMs || e.startedAt || Date.now()).toISOString();
        const status = Number(e.status || 0);
        const duration = Number(e.durationMs ?? e.ms ?? 0);
        return {
          startedDateTime: started,
          time: duration,
          request: {
            method: String(e.method || 'GET'),
            url: String(e.url || ''),
            httpVersion: 'HTTP/1.1',
            cookies: [],
            headers: Array.isArray(e.requestHeaders)
              ? e.requestHeaders.map(([name, value]) => ({ name: String(name), value: String(value) }))
              : [],
            queryString: [],
            headersSize: -1,
            bodySize: Number(e.requestBytes || 0),
          },
          response: {
            status,
            statusText: String(e.reason || (e.error ? String(e.error) : '')),
            httpVersion: 'HTTP/1.1',
            cookies: [],
            headers: Array.isArray(e.responseHeaders)
              ? e.responseHeaders.map(([name, value]) => ({ name: String(name), value: String(value) }))
              : [],
            content: {
              size: Number(e.responseBytes ?? e.size ?? 0),
              mimeType: String(e.contentType || 'application/octet-stream'),
              text: typeof e.responseBody === 'string' ? e.responseBody : '',
            },
            redirectURL: String(e.finalUrl || ''),
            headersSize: -1,
            bodySize: Number(e.responseBytes ?? e.size ?? 0),
          },
          cache: {},
          timings: { send: 0, wait: duration, receive: 0 },
        };
      }),
    },
  };
}

export function anonymizeDiagnosticsText(text, { appName = '', packageId = '', fileName = '' } = {}) {
  let out = String(text || '');
  const tokens = [packageId, appName, fileName]
    .map((s) => String(s || '').trim())
    .filter((s) => s.length >= 3)
    .sort((a, b) => b.length - a.length);
  for (const tok of tokens) {
    out = out.split(tok).join('<app>');
  }
  // Scrub local macOS/Linux/Windows user home directory paths, tokens, emails, and IPs
  out = out.replace(/\/(Users|home)\/[^/\s:'"]+/g, '/$1/<user>');
  out = out.replace(/[A-Za-z]:\\Users\\[^\\\s:'"]+/g, 'C:\\Users\\<user>');
  out = out.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}\b/gi, '$1<token>');
  out = out.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '<email>');
  out = out.replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '<ip>');
  return out;
}
