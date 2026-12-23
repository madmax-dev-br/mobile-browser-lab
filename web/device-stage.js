/**
 * Mobile Browser Lab — Device Viewport & Frame Stage Controller
 * Manages an individual Android or iOS virtual phone rig:
 *  - Platform-adaptive minimal phone bezel (Android 3-button nav vs iOS Dynamic Island + home bar)
 *  - High-performance FrameRenderer supporting MBLF formats 0=RGBA, 1=PNG, 2=SVG, 3=HTML, 4=ZLIB_RGBA
 *  - Browser-mode engine host (supports both Canvas painters & sandboxed iframe players)
 *  - Pointer/touch/drag/swipe/scroll/keyboard coordinate mapping + ripple feedback
 *  - Screenshot PNG export
 */

import { FRAME_FORMAT, inflateZlibRgba, fetchNativeFrameHttp } from './ws-client.js';
import { getSiteOrigin } from './curl-modal.js';

const ANDROID_ICON_SVG = `<svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true"><path fill="currentColor" d="M17.6 9.48l1.84-3.18c.16-.31.04-.69-.26-.85-.29-.15-.65-.06-.83.22l-1.88 3.24a11.463 11.463 0 00-8.94 0L5.65 5.67c-.19-.29-.58-.38-.87-.2-.28.18-.37.54-.22.83L6.4 9.48A10.78 10.78 0 001 18h22a10.78 10.78 0 00-5.4-8.52zM7 15.25a1.25 1.25 0 110-2.5 1.25 1.25 0 010 2.5zm10 0a1.25 1.25 0 110-2.5 1.25 1.25 0 010 2.5z"/></svg>`;
const IOS_ICON_SVG = `<svg viewBox="0 0 384 512" width="21" height="25" aria-hidden="true"><path fill="currentColor" d="M318.7 268.7c-.2-36.7 16.4-64.4 50-84.8-18.8-26.9-47.2-41.7-84.7-44.6-35.5-2.8-74.3 20.7-88.5 20.7-15 0-49.4-19.7-76.4-19.7C63.3 141.2 4 184.8 4 273.5q0 39.3 14.4 81.2c12.8 36.7 59 126.7 107.2 125.2 25.2-.6 43-17.9 75.8-17.9 31.8 0 48.3 17.9 76.4 17.9 48.6-.7 90.4-82.5 102.6-119.3-65.2-30.7-61.7-90-61.7-91.9zm-56.6-164.2c27.3-32.4 24.8-61.9 24-72.5-24.1 1.4-52 16.4-67.9 34.9-17.5 19.8-27.8 44.3-25.6 71.9 26.1 2 49.9-11.4 69.5-34.3z"/></svg>`;

function sanitizeSvg(svgText) {
  return String(svgText || '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '');
}

export class DeviceStage {
  constructor({
    slotEl,
    platform,
    onFocus,
    onInput,
    onQuickDemo,
    onOpenCurlModal,
    onStopSession,
    onScreenshot,
    onRequestFrame,
  }) {
    this.slotEl = slotEl;
    this.platform = platform; // 'android' | 'ios'
    this.onFocus = onFocus || (() => {});
    this.onInput = onInput || (() => {});
    this.onQuickDemo = onQuickDemo || (() => {});
    this.onOpenCurlModal = onOpenCurlModal || (() => {});
    this.onStopSession = onStopSession || (() => {});
    this.onScreenshot = onScreenshot || (() => {});
    this.onRequestFrame = onRequestFrame || (() => {});

    this.logicalWidth = 390;
    this.logicalHeight = 844;
    this.renderChain = Promise.resolve();
    this.lastRenderKind = 'none'; // 'canvas' | 'svg' | 'html' | 'browser-dom'
    this.lastSvgText = '';
    this.activeSessionId = null;
    this.activeApiBase = '';
    this.running = false;
    this.appName = '';

    // Pointer gesture tracking
    this.pointerDownState = null;

    this._buildDom();
    this._bindInteractions();
  }

  _buildDom() {
    const isIos = this.platform === 'ios';
    const platTitle = isIos ? 'iOS' : 'Android';
    const iconSvg = isIos ? IOS_ICON_SVG : ANDROID_ICON_SVG;
    const defaultTime = isIos ? '9:41' : '12:00';
    const curlSnippet = `curl -fsSL ${getSiteOrigin()}/run.sh | sh`;

    this.slotEl.innerHTML = `
      <div class="device-toolbar">
        <div class="dt-left">
          <span class="dt-plat ${this.platform}">${platTitle}</span>
          <span class="dt-app-name" data-role="app-name">Ready</span>
        </div>
        <div class="dt-right">
          <span class="dt-fps-chip" data-role="fps-chip" hidden>0 FPS</span>
          <button type="button" class="dt-btn" data-role="btn-refresh" title="Refresh frame" aria-label="Refresh frame">
            <svg viewBox="0 0 20 20" width="13" height="13"><path fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" d="M15.5 10a5.5 5.5 0 1 1-1.6-3.9M15.5 4.2v3h-3"/></svg>
          </button>
          <button type="button" class="dt-btn" data-role="btn-shot" title="Capture PNG screenshot" aria-label="Capture screenshot">
            <svg viewBox="0 0 20 20" width="13" height="13"><path fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" d="M3 6.5A1.5 1.5 0 0 1 4.5 5h2l1.2-1.8h4.6L13.5 5h2A1.5 1.5 0 0 1 17 6.5v8A1.5 1.5 0 0 1 15.5 16h-11A1.5 1.5 0 0 1 3 14.5v-8z"/><circle cx="10" cy="10.5" r="2.5" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>
          </button>
          <button type="button" class="dt-btn danger" data-role="btn-stop" title="Stop session" aria-label="Stop session" hidden>
            <svg viewBox="0 0 20 20" width="13" height="13"><rect x="5" y="5" width="10" height="10" rx="2" fill="currentColor"/></svg>
          </button>
        </div>
      </div>

      <div class="phone-rig" data-role="phone-rig">
        <div class="phone-screen-shell">
          <div class="phone-statusbar">
            <span class="sb-time">${defaultTime}</span>
            <span class="sb-center-cutout" aria-hidden="true"></span>
            <span class="sb-indicators" aria-hidden="true">
              <svg viewBox="0 0 16 12" width="13" height="10"><rect x="1" y="7" width="2.2" height="4" rx=".6" fill="currentColor"/><rect x="4.5" y="5" width="2.2" height="6" rx=".6" fill="currentColor"/><rect x="8" y="3" width="2.2" height="8" rx=".6" fill="currentColor"/><rect x="11.5" y="1" width="2.2" height="10" rx=".6" fill="currentColor"/></svg>
              <svg viewBox="0 0 22 12" width="18" height="10"><rect x="1" y="1.5" width="17" height="9" rx="2" fill="none" stroke="currentColor" stroke-width="1.4"/><rect x="3" y="3.5" width="11.5" height="5" rx="1" fill="currentColor"/><rect x="19" y="4" width="2" height="4" rx=".8" fill="currentColor"/></svg>
            </span>
          </div>

          <div class="phone-viewport" data-role="viewport" tabindex="0" aria-label="${platTitle} device screen">
            <canvas class="frame-canvas" data-role="canvas" width="390" height="844"></canvas>
            <div class="frame-svg-layer" data-role="svg-layer" hidden></div>
            <iframe class="frame-html-layer" data-role="html-layer" sandbox="allow-same-origin" referrerpolicy="no-referrer" hidden title="${platTitle} rendered view"></iframe>
            <div class="browser-engine-host" data-role="browser-host"></div>
            <div class="pointer-overlay" data-role="pointer-overlay"></div>

            <!-- Empty Ready State -->
            <div class="phone-empty-state" data-role="empty-state">
              <div class="empty-orb ${this.platform}">${iconSvg}</div>
              <h3>${platTitle} Studio Ready</h3>
              <p>${isIos ? 'Drop an unencrypted arm64 .ipa or .app.zip, or boot a bundled SwiftUI demo.' : 'Drop any .apk bundle, or launch a real Dalvik + Skia Android demo.'}</p>
              <div class="empty-quick-actions">
                <button type="button" class="btn-empty-demo ${this.platform}" data-role="btn-quick-demo" data-testid="quick-demo-${this.platform}">
                  Launch ${platTitle} Demo
                </button>
              </div>
              <div class="empty-curl-callout" data-role="empty-curl" role="button" tabindex="0" title="Open zero-install curl instructions">
                <span class="empty-curl-label">Run Natively via curl</span>
                <code data-role="empty-curl-code">${curlSnippet}</code>
              </div>
            </div>

            <!-- Booting Overlay -->
            <div class="phone-boot-overlay" data-role="boot-overlay" hidden>
              <div class="boot-spinner" aria-hidden="true"></div>
              <div class="boot-label" data-role="boot-label">Booting ${platTitle}…</div>
              <div class="boot-sub" data-role="boot-sub">Initializing runtime</div>
            </div>
          </div>

          <div class="phone-navbar">
            ${
              isIos
                ? `<div class="ios-home-bar">
                     <button type="button" class="ios-home-pill" data-nav="home" title="Home indicator (click to go Home)" aria-label="Home"></button>
                   </div>`
                : `<div class="android-nav">
                     <button type="button" class="nav-hw-btn" data-nav="back" title="Back" aria-label="Back">
                       <svg viewBox="0 0 20 20" width="15" height="15"><path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" d="M13 4.5L6.5 10l6.5 5.5z"/></svg>
                     </button>
                     <button type="button" class="nav-hw-btn" data-nav="home" title="Home" aria-label="Home">
                       <svg viewBox="0 0 20 20" width="15" height="15"><circle cx="10" cy="10" r="5" fill="none" stroke="currentColor" stroke-width="1.8"/></svg>
                     </button>
                     <button type="button" class="nav-hw-btn" data-nav="recents" title="Recents" aria-label="Recents">
                       <svg viewBox="0 0 20 20" width="14" height="14"><rect x="4.5" y="4.5" width="11" height="11" rx="2" fill="none" stroke="currentColor" stroke-width="1.8"/></svg>
                     </button>
                   </div>`
            }
          </div>
        </div>
      </div>
    `;

    this.appNameEl = this.slotEl.querySelector('[data-role="app-name"]');
    this.fpsChipEl = this.slotEl.querySelector('[data-role="fps-chip"]');
    this.stopBtn = this.slotEl.querySelector('[data-role="btn-stop"]');
    this.shotBtn = this.slotEl.querySelector('[data-role="btn-shot"]');
    this.refreshBtn = this.slotEl.querySelector('[data-role="btn-refresh"]');

    this.viewportEl = this.slotEl.querySelector('[data-role="viewport"]');
    this.canvasEl = this.slotEl.querySelector('[data-role="canvas"]');
    this.ctx = this.canvasEl.getContext('2d');
    this.svgLayerEl = this.slotEl.querySelector('[data-role="svg-layer"]');
    this.htmlLayerEl = this.slotEl.querySelector('[data-role="html-layer"]');
    this.browserHostEl = this.slotEl.querySelector('[data-role="browser-host"]');
    this.pointerOverlayEl = this.slotEl.querySelector('[data-role="pointer-overlay"]');
    this.emptyStateEl = this.slotEl.querySelector('[data-role="empty-state"]');
    this.bootOverlayEl = this.slotEl.querySelector('[data-role="boot-overlay"]');
    this.bootLabelEl = this.slotEl.querySelector('[data-role="boot-label"]');
    this.bootSubEl = this.slotEl.querySelector('[data-role="boot-sub"]');
    this.quickDemoBtn = this.slotEl.querySelector('[data-role="btn-quick-demo"]');
    this.emptyCurlEl = this.slotEl.querySelector('[data-role="empty-curl"]');
  }

  _bindInteractions() {
    this.slotEl.addEventListener('pointerdown', () => {
      this.onFocus(this.platform);
    });

    this.quickDemoBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.onQuickDemo(this.platform);
    });

    this.emptyCurlEl?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.onOpenCurlModal();
    });

    this.emptyCurlEl?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        this.onOpenCurlModal();
      }
    });

    this.stopBtn?.addEventListener('click', () => this.onStopSession(this.platform));
    this.shotBtn?.addEventListener('click', () => this.onScreenshot(this.platform));
    this.refreshBtn?.addEventListener('click', () => this.onRequestFrame(this.platform));

    // Hardware navigation chrome buttons (Android Back/Home/Recents, iOS Home Indicator)
    for (const navBtn of this.slotEl.querySelectorAll('[data-nav]')) {
      navBtn.addEventListener('click', () => {
        this.onFocus(this.platform);
        const action = navBtn.dataset.nav;
        if (action) {
          this.onInput(this.platform, { type: action, timestamp: Date.now() });
        }
      });
    }

    // Pointer / Touch / Drag / Swipe forwarding on the viewport overlay
    const overlay = this.pointerOverlayEl;
    const toLogicalCoords = (ev) => {
      const rect = overlay.getBoundingClientRect();
      if (!rect.width || !rect.height) return { x: 0, y: 0, cssX: 0, cssY: 0 };
      const relX = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
      const relY = Math.max(0, Math.min(1, (ev.clientY - rect.top) / rect.height));
      return {
        x: Math.round(relX * this.logicalWidth),
        y: Math.round(relY * this.logicalHeight),
        cssX: ev.clientX - rect.left,
        cssY: ev.clientY - rect.top,
      };
    };

    overlay.addEventListener('pointerdown', (ev) => {
      if (!this.running) return;
      ev.preventDefault();
      this.viewportEl.focus({ preventScroll: true });
      try {
        overlay.setPointerCapture(ev.pointerId);
      } catch {
        // ignore
      }
      const pt = toLogicalCoords(ev);
      this.pointerDownState = {
        pointerId: ev.pointerId,
        startX: pt.x,
        startY: pt.y,
        lastX: pt.x,
        lastY: pt.y,
        startTime: performance.now(),
      };
      this._spawnRipple(pt.cssX, pt.cssY);
      this.onInput(this.platform, {
        type: 'pointerdown',
        x: pt.x,
        y: pt.y,
        pointerId: ev.pointerId,
        button: ev.button,
        buttons: ev.buttons || 1,
      });
    });

    overlay.addEventListener('pointermove', (ev) => {
      if (!this.running || !this.pointerDownState) return;
      if (ev.pointerId !== this.pointerDownState.pointerId) return;
      const pt = toLogicalCoords(ev);
      const dx = pt.x - this.pointerDownState.lastX;
      const dy = pt.y - this.pointerDownState.lastY;
      this.pointerDownState.lastX = pt.x;
      this.pointerDownState.lastY = pt.y;
      this.onInput(this.platform, {
        type: 'pointermove',
        x: pt.x,
        y: pt.y,
        dx,
        dy,
        pointerId: ev.pointerId,
        buttons: ev.buttons || 1,
      });
    });

    const endPointer = (ev) => {
      if (!this.pointerDownState || ev.pointerId !== this.pointerDownState.pointerId) return;
      const pt = toLogicalCoords(ev);
      this.pointerDownState = null;

      try {
        overlay.releasePointerCapture(ev.pointerId);
      } catch {
        // ignore
      }

      const evType = ev.type === 'pointercancel' ? 'pointercancel' : 'pointerup';
      this.onInput(this.platform, {
        type: evType,
        x: pt.x,
        y: pt.y,
        pointerId: ev.pointerId,
      });
    };

    overlay.addEventListener('pointerup', endPointer);
    overlay.addEventListener('pointercancel', endPointer);

    // Wheel scroll forwarding
    overlay.addEventListener(
      'wheel',
      (ev) => {
        if (!this.running) return;
        ev.preventDefault();
        const pt = toLogicalCoords(ev);
        this.onInput(this.platform, {
          type: 'scroll',
          x: pt.x,
          y: pt.y,
          dx: Math.round(ev.deltaX),
          dy: Math.round(ev.deltaY),
        });
      },
      { passive: false }
    );

    // Keyboard forwarding when device viewport is focused
    this.viewportEl.addEventListener('keydown', (ev) => {
      if (!this.running) return;
      if (ev.metaKey || ev.ctrlKey) return;
      if (ev.key === 'Escape') {
        ev.preventDefault();
        this.onInput(this.platform, { type: 'back' });
        return;
      }
      if (ev.key.length === 1 || ['Enter', 'Backspace', 'Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(ev.key)) {
        ev.preventDefault();
        this.onInput(this.platform, {
          type: 'key',
          key: ev.key,
          code: ev.code,
          shiftKey: ev.shiftKey,
        });
      }
    });
  }

  _spawnRipple(x, y) {
    const dot = document.createElement('span');
    dot.className = 'touch-ripple';
    dot.style.left = `${x}px`;
    dot.style.top = `${y}px`;
    this.viewportEl.appendChild(dot);
    setTimeout(() => dot.remove(), 380);
  }

  setFocused(focused) {
    this.slotEl.classList.toggle('is-focused', Boolean(focused));
  }

  setBooting(label, sub = 'Starting runtime…') {
    this.emptyStateEl.hidden = true;
    this.bootOverlayEl.hidden = false;
    this.bootLabelEl.textContent = label || `Booting ${this.platform.toUpperCase()}…`;
    this.bootSubEl.textContent = sub;
    this.stopBtn.hidden = false;
  }

  setRunning({ appName, width = 390, height = 844, sessionId = null, apiBase = '', isBrowserDom = false }) {
    this.running = true;
    this.appName = appName || 'App';
    this.activeSessionId = sessionId;
    this.activeApiBase = apiBase;
    this.logicalWidth = width || 390;
    this.logicalHeight = height || 844;

    this.emptyStateEl.hidden = true;
    this.bootOverlayEl.hidden = true;
    this.stopBtn.hidden = false;
    this.fpsChipEl.hidden = false;
    this.appNameEl.textContent = this.appName;
    this.appNameEl.title = this.appName;
    this.slotEl.classList.add('is-running');

    this.setPointerPassthrough(isBrowserDom);
  }

  setPointerPassthrough(enabled) {
    this.pointerOverlayEl.classList.toggle('passthrough', Boolean(enabled));
    this.canvasEl.hidden = Boolean(enabled);
    if (enabled) {
      this.lastRenderKind = 'browser-dom';
    }
  }

  updateFpsChip(fps, frameMs) {
    if (!this.running) return;
    const f = Math.round(Number(fps) || 0);
    const ms = Number.isFinite(Number(frameMs)) && Number(frameMs) > 0 ? ` · ${Number(frameMs).toFixed(1)}ms` : '';
    this.fpsChipEl.textContent = `${f} FPS${ms}`;
  }

  resetToEmpty() {
    this.running = false;
    this.appName = '';
    this.activeSessionId = null;
    this.activeApiBase = '';
    this.lastRenderKind = 'none';
    this.lastSvgText = '';
    this.slotEl.classList.remove('is-running');

    this.bootOverlayEl.hidden = true;
    this.emptyStateEl.hidden = false;
    this.stopBtn.hidden = true;
    this.fpsChipEl.hidden = true;
    this.appNameEl.textContent = 'Ready';
    this.canvasEl.hidden = false;
    this.svgLayerEl.hidden = true;
    this.svgLayerEl.innerHTML = '';
    this.htmlLayerEl.hidden = true;
    this.htmlLayerEl.removeAttribute('srcdoc');
    this.browserHostEl.innerHTML = '';
    this.pointerOverlayEl.classList.remove('passthrough');

    if (this.ctx) {
      this.ctx.fillStyle = '#080b12';
      this.ctx.fillRect(0, 0, this.canvasEl.width, this.canvasEl.height);
    }
  }

  /**
   * Render a decoded frame from MBLF binary WS, HTTP frame, or browser adapter.
   * Supports formats: 0=RGBA, 1=PNG, 2=SVG, 3=HTML, 4=ZLIB_RGBA
   */
  renderFrame(frame) {
    if (!frame) return Promise.resolve();
    // Serialize async bitmap/zlib decodes cleanly so frames never render out of order
    this.renderChain = this.renderChain
      .then(() => this._applyFrame(frame))
      .catch(() => {});
    return this.renderChain;
  }

  async _applyFrame(frame) {
    const format =
      typeof frame.format === 'string'
        ? { rgba: 0, png: 1, svg: 2, html: 3, zlib_rgba: 4 }[frame.format.toLowerCase()] ?? 0
        : frame.format;

    const payload = frame.payload ?? frame.data;
    if (!payload) return;

    this.bootOverlayEl.hidden = true;
    this.emptyStateEl.hidden = true;

    if (format === FRAME_FORMAT.RGBA || format === FRAME_FORMAT.ZLIB_RGBA) {
      this.svgLayerEl.hidden = true;
      this.htmlLayerEl.hidden = true;
      this.canvasEl.hidden = false;
      this.lastRenderKind = 'canvas';

      let rgba = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
      if (format === FRAME_FORMAT.ZLIB_RGBA) {
        rgba = await inflateZlibRgba(rgba);
      }

      const w = frame.width || this.canvasEl.width || 390;
      const h = frame.height || this.canvasEl.height || 844;
      const expectedLen = w * h * 4;
      if (rgba.byteLength < expectedLen) return;

      if (this.canvasEl.width !== w || this.canvasEl.height !== h) {
        this.canvasEl.width = w;
        this.canvasEl.height = h;
      }

      const clamped =
        rgba.byteOffset === 0 && rgba.byteLength === expectedLen
          ? new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, expectedLen)
          : new Uint8ClampedArray(rgba.slice(0, expectedLen));

      const imageData = new ImageData(clamped, w, h);
      this.ctx.putImageData(imageData, 0, 0);
      return;
    }

    if (format === FRAME_FORMAT.PNG) {
      this.svgLayerEl.hidden = true;
      this.htmlLayerEl.hidden = true;
      this.canvasEl.hidden = false;
      this.lastRenderKind = 'canvas';

      const blob = payload instanceof Blob ? payload : new Blob([payload], { type: 'image/png' });
      if (typeof createImageBitmap === 'function') {
        const bitmap = await createImageBitmap(blob);
        const w = bitmap.width || frame.width || 390;
        const h = bitmap.height || frame.height || 844;
        if (this.canvasEl.width !== w || this.canvasEl.height !== h) {
          this.canvasEl.width = w;
          this.canvasEl.height = h;
        }
        this.ctx.drawImage(bitmap, 0, 0, w, h);
        bitmap.close();
      } else {
        const url = URL.createObjectURL(blob);
        try {
          await this._drawImageUrlToCanvas(url, frame.width, frame.height);
        } finally {
          URL.revokeObjectURL(url);
        }
      }
      return;
    }

    if (format === FRAME_FORMAT.SVG) {
      const svgText =
        typeof payload === 'string' ? payload : new TextDecoder('utf-8').decode(payload);
      this.lastSvgText = sanitizeSvg(svgText);
      this.htmlLayerEl.hidden = true;
      this.svgLayerEl.hidden = false;
      this.svgLayerEl.innerHTML = this.lastSvgText;
      this.lastRenderKind = 'svg';
      return;
    }

    if (format === FRAME_FORMAT.HTML) {
      const htmlText =
        typeof payload === 'string' ? payload : new TextDecoder('utf-8').decode(payload);
      this.svgLayerEl.hidden = true;
      this.htmlLayerEl.hidden = false;
      this.htmlLayerEl.srcdoc = htmlText;
      this.lastRenderKind = 'html';
    }
  }

  _drawImageUrlToCanvas(url, fallbackW = 390, fallbackH = 844) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        const w = img.naturalWidth || fallbackW;
        const h = img.naturalHeight || fallbackH;
        if (this.canvasEl.width !== w || this.canvasEl.height !== h) {
          this.canvasEl.width = w;
          this.canvasEl.height = h;
        }
        this.ctx.drawImage(img, 0, 0, w, h);
        resolve();
      };
      img.onerror = reject;
      img.src = url;
    });
  }

  /**
   * Export the currently displayed frame as a PNG Blob for instant download.
   */
  async capturePngBlob(browserAdapter = null) {
    // 1. Ask browser adapter if it exposes a native screenshot() method
    if (browserAdapter && typeof browserAdapter.screenshot === 'function') {
      try {
        const res = await browserAdapter.screenshot();
        if (res instanceof Blob) return res;
        if (res instanceof Uint8Array) return new Blob([res], { type: 'image/png' });
        if (typeof res === 'string' && res.startsWith('data:image/')) {
          return await (await fetch(res)).blob();
        }
        if (res && res.data instanceof Uint8Array) {
          return new Blob([res.data], { type: 'image/png' });
        }
      } catch {
        // Fall through to canvas / HTTP capture
      }
    }

    // 2. If SVG layer is active, rasterize SVG onto canvas
    if (this.lastRenderKind === 'svg' && this.lastSvgText) {
      const svgBlob = new Blob([this.lastSvgText], { type: 'image/svg+xml;charset=utf-8' });
      const url = URL.createObjectURL(svgBlob);
      try {
        await this._drawImageUrlToCanvas(url, this.logicalWidth * 2, this.logicalHeight * 2);
        return await new Promise((resolve) => this.canvasEl.toBlob(resolve, 'image/png'));
      } finally {
        URL.revokeObjectURL(url);
      }
    }

    // 3. Native mode PNG fallback for HTML frames or fresh native raster
    if (this.activeSessionId && this.lastRenderKind === 'html') {
      const frame = await fetchNativeFrameHttp(this.activeApiBase, this.activeSessionId, 'png');
      if (frame && frame.payload) {
        return new Blob([frame.payload], { type: 'image/png' });
      }
    }

    // 4. Direct Canvas2D PNG capture (zero latency for RGBA/PNG/ZLIB_RGBA/iOS Canvas)
    return await new Promise((resolve) => this.canvasEl.toBlob(resolve, 'image/png'));
  }
}
