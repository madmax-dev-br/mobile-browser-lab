/**
 * Mobile Browser Lab — Device Viewport & Frame Stage Controller
 * Manages an individual Android or iOS virtual phone rig:
 *  - Platform-adaptive phone bezel with dynamic aspect ratio & Portrait/Landscape rotation
 *  - rAF-coalesced FrameRenderer (+250ms background-tab fallback) supporting MBLF 0=RGBA, 1=PNG, 2=SVG, 3=HTML, 4=ZLIB_RGBA
 *  - Browser-mode engine host (Canvas painters & sandboxed iframe players without double Android chrome)
 *  - Exact object-fit:contain coordinate mapping with ResizeObserver rect caching
 *  - Multi-touch 0-based touch-slot mapping (0..4) + Alt / Alt+Shift pinch gesture simulation
 *  - deltaMode-normalized rAF-coalesced wheel scroll & keydown/keyup + modifiers forwarding
 *  - In-viewport Boot Cancel overlay + Error/Refusal/CLI-Exit diagnostics panel
 *  - Layout Bounds SVG overlay, Safe Area overlay, PNG Screenshot & Video Recording
 */

import { FRAME_FORMAT, inflateZlibRgba, fetchNativeFrameHttp } from './ws-client.js';
import { getSiteOrigin, copyToClipboard } from './curl-modal.js';
import {
  CanvasScreenRecorder,
  formatDurationClock,
  normalizeLayoutElements,
  renderLayoutBoundsSvg,
  anonymizeDiagnosticsText,
} from './device-tools.js';

const ANDROID_ICON_SVG = `<svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true"><path fill="currentColor" d="M17.6 9.48l1.84-3.18c.16-.31.04-.69-.26-.85-.29-.15-.65-.06-.83.22l-1.88 3.24a11.463 11.463 0 00-8.94 0L5.65 5.67c-.19-.29-.58-.38-.87-.2-.28.18-.37.54-.22.83L6.4 9.48A10.78 10.78 0 001 18h22a10.78 10.78 0 00-5.4-8.52zM7 15.25a1.25 1.25 0 110-2.5 1.25 1.25 0 010 2.5zm10 0a1.25 1.25 0 110-2.5 1.25 1.25 0 010 2.5z"/></svg>`;
const IOS_ICON_SVG = `<svg viewBox="0 0 384 512" width="21" height="25" aria-hidden="true"><path fill="currentColor" d="M318.7 268.7c-.2-36.7 16.4-64.4 50-84.8-18.8-26.9-47.2-41.7-84.7-44.6-35.5-2.8-74.3 20.7-88.5 20.7-15 0-49.4-19.7-76.4-19.7C63.3 141.2 4 184.8 4 273.5q0 39.3 14.4 81.2c12.8 36.7 59 126.7 107.2 125.2 25.2-.6 43-17.9 75.8-17.9 31.8 0 48.3 17.9 76.4 17.9 48.6-.7 90.4-82.5 102.6-119.3-65.2-30.7-61.7-90-61.7-91.9zm-56.6-164.2c27.3-32.4 24.8-61.9 24-72.5-24.1 1.4-52 16.4-67.9 34.9-17.5 19.8-27.8 44.3-25.6 71.9 26.1 2 49.9-11.4 69.5-34.3z"/></svg>`;

const FRAME_FALLBACK_MS = 250;
const MAX_TOUCH_SLOTS = 5;
const PINCH_SPREAD = 50;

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
    onCancelBoot,
    onRelaunch,
    onScreenshot,
    onRequestFrame,
    onToggleLayoutBounds,
    onCopyDiagnostics,
    onToast,
  }) {
    this.slotEl = slotEl;
    this.platform = platform; // 'android' | 'ios'
    this.onFocus = onFocus || (() => {});
    this.onInput = onInput || (() => {});
    this.onQuickDemo = onQuickDemo || (() => {});
    this.onOpenCurlModal = onOpenCurlModal || (() => {});
    this.onStopSession = onStopSession || (() => {});
    this.onCancelBoot = onCancelBoot || (() => {});
    this.onRelaunch = onRelaunch || (() => {});
    this.onScreenshot = onScreenshot || (() => {});
    this.onRequestFrame = onRequestFrame || (() => {});
    this.onToggleLayoutBounds = onToggleLayoutBounds || (() => {});
    this.onCopyDiagnostics = onCopyDiagnostics || (async () => '');
    this.onToast = onToast || (() => {});

    this.logicalWidth = 390;
    this.logicalHeight = 844;
    this.orientation = 'portrait';
    this.safeArea = { top: platform === 'ios' ? 47 : 28, bottom: platform === 'ios' ? 34 : 24, sides: 0 };

    // Coalesced frame decode pipeline (prevents unbounded promise queueing)
    this._pendingFrame = null;
    this._frameApplying = false;
    this._frameRaf = 0;
    this._frameFallbackTimer = 0;

    this.lastRenderKind = 'none'; // 'canvas' | 'svg' | 'html' | 'browser-dom'
    this.lastSvgText = '';
    this.activeSessionId = null;
    this.activeApiBase = '';
    this.running = false;
    this.isBrowserDom = false;
    this.appName = '';
    this.packageId = '';

    // Layout bounds / safe area overlays
    this.layoutBoundsEnabled = false;
    this.safeAreaEnabled = false;
    this.layoutElements = [];
    this.highlightedBoundKey = null;

    // Multi-touch + pinch + rAF input coalescing state
    this._touches = new Map(); // pointerId -> { slot, mode: null|'mirror'|'pair', pivot }
    this._touchDots = new Map(); // slot -> HTMLElement
    this._pendingMoves = new Map(); // pointerId -> PointerEvent
    this._moveRaf = 0;
    this._pendingWheel = null;
    this._wheelRaf = 0;
    this._cachedOverlayRect = null;

    // Boot timer & Screen Recorder
    this._bootTimer = null;
    this._bootStartedAt = 0;
    this._recorder = new CanvasScreenRecorder();
    this._lastErrorDetail = '';

    this._buildDom();
    this._bindInteractions();
    this._bindResizeInvalidation();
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
          <button type="button" class="dt-btn" data-role="btn-bounds" title="Toggle layout bounds overlay" aria-label="Toggle layout bounds" aria-pressed="false">
            <svg viewBox="0 0 20 20" width="13" height="13"><rect x="3" y="3" width="14" height="14" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.5"/><path fill="none" stroke="currentColor" stroke-width="1.3" d="M3 8.5h14M9 8.5V17"/></svg>
          </button>
          <button type="button" class="dt-btn" data-role="btn-record" title="Record screen video (MP4/WebM)" aria-label="Record video" aria-pressed="false">
            <span class="rec-dot" aria-hidden="true"></span>
            <span class="rec-time" data-role="rec-time" hidden>0:00</span>
          </button>
          <button type="button" class="dt-btn" data-role="btn-relaunch" title="Relaunch app" aria-label="Relaunch app" hidden>
            <svg viewBox="0 0 20 20" width="13" height="13"><path fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" d="M15.5 10a5.5 5.5 0 1 1-1.6-3.9M15.5 4.2v3h-3"/></svg>
          </button>
          <button type="button" class="dt-btn" data-role="btn-refresh" title="Refresh frame" aria-label="Refresh frame">
            <svg viewBox="0 0 20 20" width="13" height="13"><path fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" d="M4.5 10a5.5 5.5 0 0 1 9.4-3.9M15.5 10a5.5 5.5 0 0 1-9.4 3.9M14 4v2.8h-2.8M6 16v-2.8h2.8"/></svg>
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
            <svg class="layout-bounds-svg" data-role="bounds-svg" aria-hidden="true" hidden></svg>
            <div class="safe-area-overlay" data-role="safe-overlay" aria-hidden="true" hidden></div>
            <div class="pointer-overlay" data-role="pointer-overlay"></div>

            <!-- Empty Ready State -->
            <div class="phone-empty-state" data-role="empty-state">
              <div class="empty-orb ${this.platform}">${iconSvg}</div>
              <h3>${platTitle} Studio Ready</h3>
              <p>${isIos ? 'Drop an unencrypted arm64 .ipa, .app folder, or Mach-O binary, or boot a SwiftUI demo.' : 'Drop any .apk, .aab, or .xapk bundle, or launch a real Dalvik + Skia Android demo.'}</p>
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

            <!-- Booting Overlay with Elapsed Timer + Cancel -->
            <div class="phone-boot-overlay" data-role="boot-overlay" hidden>
              <div class="boot-spinner" aria-hidden="true"></div>
              <div class="boot-label" data-role="boot-label">Booting ${platTitle}…</div>
              <div class="boot-sub" data-role="boot-sub">Initializing runtime</div>
              <div class="boot-elapsed" data-role="boot-elapsed">0s</div>
              <button type="button" class="btn-boot-cancel" data-role="btn-cancel-boot">Cancel</button>
            </div>

            <!-- In-Viewport Error / Crash / Refusal / Exit Overlay -->
            <div class="phone-error-overlay" data-role="error-overlay" role="alert" hidden>
              <div class="error-card">
                <div class="error-card-head">
                  <span class="error-badge" data-role="error-badge">!</span>
                  <h4 data-role="error-title">Could not run</h4>
                </div>
                <p class="error-msg" data-role="error-message"></p>
                <details class="error-details" data-role="error-details" hidden>
                  <summary>Technical details</summary>
                  <pre data-role="error-pre"></pre>
                </details>
                <div class="error-actions">
                  <button type="button" class="btn-err primary" data-role="error-relaunch">Relaunch</button>
                  <button type="button" class="btn-err" data-role="error-copy-diag">Copy diagnostics</button>
                  <button type="button" class="btn-err" data-role="error-copy-anon" title="Replace app name, package ID, and user paths with placeholders">Copy anonymized</button>
                  <button type="button" class="btn-err" data-role="error-close">Close</button>
                </div>
              </div>
            </div>
          </div>

          <div class="phone-navbar" data-role="phone-navbar">
            ${
              isIos
                ? `<div class="ios-home-bar" data-role="ios-home-bar">
                     <button type="button" class="ios-home-pill" data-nav="home" title="Home indicator (click or swipe up; Alt+H)" aria-label="Home"></button>
                   </div>`
                : `<div class="android-nav">
                     <button type="button" class="nav-hw-btn" data-nav="back" title="Back (Esc / Alt+←)" aria-label="Back">
                       <svg viewBox="0 0 20 20" width="15" height="15"><path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" d="M13 4.5L6.5 10l6.5 5.5z"/></svg>
                     </button>
                     <button type="button" class="nav-hw-btn" data-nav="home" title="Home (Alt+H)" aria-label="Home">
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

    this.phoneRigEl = this.slotEl.querySelector('[data-role="phone-rig"]');
    this.appNameEl = this.slotEl.querySelector('[data-role="app-name"]');
    this.fpsChipEl = this.slotEl.querySelector('[data-role="fps-chip"]');
    this.boundsBtn = this.slotEl.querySelector('[data-role="btn-bounds"]');
    this.recordBtn = this.slotEl.querySelector('[data-role="btn-record"]');
    this.recTimeEl = this.slotEl.querySelector('[data-role="rec-time"]');
    this.relaunchBtn = this.slotEl.querySelector('[data-role="btn-relaunch"]');
    this.stopBtn = this.slotEl.querySelector('[data-role="btn-stop"]');
    this.shotBtn = this.slotEl.querySelector('[data-role="btn-shot"]');
    this.refreshBtn = this.slotEl.querySelector('[data-role="btn-refresh"]');

    this.viewportEl = this.slotEl.querySelector('[data-role="viewport"]');
    this.canvasEl = this.slotEl.querySelector('[data-role="canvas"]');
    this.ctx = this.canvasEl.getContext('2d');
    this.svgLayerEl = this.slotEl.querySelector('[data-role="svg-layer"]');
    this.htmlLayerEl = this.slotEl.querySelector('[data-role="html-layer"]');
    this.browserHostEl = this.slotEl.querySelector('[data-role="browser-host"]');
    this.boundsSvgEl = this.slotEl.querySelector('[data-role="bounds-svg"]');
    this.safeOverlayEl = this.slotEl.querySelector('[data-role="safe-overlay"]');
    this.pointerOverlayEl = this.slotEl.querySelector('[data-role="pointer-overlay"]');
    this.emptyStateEl = this.slotEl.querySelector('[data-role="empty-state"]');
    this.bootOverlayEl = this.slotEl.querySelector('[data-role="boot-overlay"]');
    this.bootLabelEl = this.slotEl.querySelector('[data-role="boot-label"]');
    this.bootSubEl = this.slotEl.querySelector('[data-role="boot-sub"]');
    this.bootElapsedEl = this.slotEl.querySelector('[data-role="boot-elapsed"]');
    this.cancelBootBtn = this.slotEl.querySelector('[data-role="btn-cancel-boot"]');
    this.quickDemoBtn = this.slotEl.querySelector('[data-role="btn-quick-demo"]');
    this.emptyCurlEl = this.slotEl.querySelector('[data-role="empty-curl"]');
    this.iosHomeBarEl = this.slotEl.querySelector('[data-role="ios-home-bar"]');

    this.errorOverlayEl = this.slotEl.querySelector('[data-role="error-overlay"]');
    this.errorBadgeEl = this.slotEl.querySelector('[data-role="error-badge"]');
    this.errorTitleEl = this.slotEl.querySelector('[data-role="error-title"]');
    this.errorMessageEl = this.slotEl.querySelector('[data-role="error-message"]');
    this.errorDetailsEl = this.slotEl.querySelector('[data-role="error-details"]');
    this.errorPreEl = this.slotEl.querySelector('[data-role="error-pre"]');
    this.errorRelaunchBtn = this.slotEl.querySelector('[data-role="error-relaunch"]');
    this.errorCopyDiagBtn = this.slotEl.querySelector('[data-role="error-copy-diag"]');
    this.errorCopyAnonBtn = this.slotEl.querySelector('[data-role="error-copy-anon"]');
    this.errorCloseBtn = this.slotEl.querySelector('[data-role="error-close"]');
  }

  _bindResizeInvalidation() {
    const invalidate = () => {
      this._cachedOverlayRect = null;
    };
    if (typeof ResizeObserver === 'function') {
      this._ro = new ResizeObserver(invalidate);
      this._ro.observe(this.viewportEl);
    }
    window.addEventListener('resize', invalidate);
    window.addEventListener('scroll', invalidate, true);
  }

  /**
   * Compute the actual painted content box inside pointerOverlayEl, honoring
   * canvas `object-fit: contain` letterboxing when frame aspect != viewport aspect.
   */
  _getContentRect() {
    const rect = (this._cachedOverlayRect ??= this.pointerOverlayEl.getBoundingClientRect());
    if (!rect.width || !rect.height) {
      return { left: rect.left, top: rect.top, width: 1, height: 1, boxLeft: rect.left, boxTop: rect.top };
    }
    const contentW =
      this.lastRenderKind === 'canvas' && this.canvasEl.width > 0 ? this.canvasEl.width : this.logicalWidth;
    const contentH =
      this.lastRenderKind === 'canvas' && this.canvasEl.height > 0 ? this.canvasEl.height : this.logicalHeight;
    const contentAspect = contentW / Math.max(1, contentH);
    const boxAspect = rect.width / rect.height;

    let drawW = rect.width;
    let drawH = rect.height;
    let offsetX = 0;
    let offsetY = 0;

    if (Math.abs(contentAspect - boxAspect) > 0.005) {
      if (contentAspect > boxAspect) {
        drawH = rect.width / contentAspect;
        offsetY = (rect.height - drawH) / 2;
      } else {
        drawW = rect.height * contentAspect;
        offsetX = (rect.width - drawW) / 2;
      }
    }

    return {
      left: rect.left + offsetX,
      top: rect.top + offsetY,
      width: Math.max(1, drawW),
      height: Math.max(1, drawH),
      boxLeft: rect.left,
      boxTop: rect.top,
    };
  }

  _toLogicalCoords(ev) {
    const c = this._getContentRect();
    const relX = Math.max(0, Math.min(1, (ev.clientX - c.left) / c.width));
    const relY = Math.max(0, Math.min(1, (ev.clientY - c.top) / c.height));
    const rawX = relX * this.logicalWidth;
    const rawY = relY * this.logicalHeight;
    return {
      // Preserve sub-point precision on iOS; integer dp on Android
      x: this.platform === 'ios' ? Math.round(rawX * 100) / 100 : Math.round(rawX),
      y: this.platform === 'ios' ? Math.round(rawY * 100) / 100 : Math.round(rawY),
      cssX: ev.clientX - c.boxLeft,
      cssY: ev.clientY - c.boxTop,
    };
  }

  _nextTouchSlot() {
    for (let slot = 0; slot < MAX_TOUCH_SLOTS; slot++) {
      let used = false;
      for (const t of this._touches.values()) {
        if (t.slot === slot || (t.mode && t.slot + 1 === slot)) {
          used = true;
          break;
        }
      }
      if (!used) return slot;
    }
    return null;
  }

  _updateTouchDot(slot, logicalX, logicalY) {
    let dot = this._touchDots.get(slot);
    if (!dot) {
      dot = document.createElement('span');
      dot.className = 'touch-pinch-dot';
      dot.dataset.touchSlot = String(slot);
      this.viewportEl.appendChild(dot);
      this._touchDots.set(slot, dot);
    }
    const c = this._getContentRect();
    const cssX = (c.left - c.boxLeft) + (logicalX / Math.max(1, this.logicalWidth)) * c.width;
    const cssY = (c.top - c.boxTop) + (logicalY / Math.max(1, this.logicalHeight)) * c.height;
    dot.style.left = `${cssX}px`;
    dot.style.top = `${cssY}px`;
  }

  _removeTouchDot(slot) {
    const dot = this._touchDots.get(slot);
    if (dot) {
      dot.remove();
      this._touchDots.delete(slot);
    }
  }

  _clearAllTouchDots() {
    for (const d of this._touchDots.values()) d.remove();
    this._touchDots.clear();
  }

  _emitTouchPoint(kind, slot, x, y, buttons, showDot) {
    if (showDot) {
      if (kind === 'pointerup' || kind === 'pointercancel') this._removeTouchDot(slot);
      else this._updateTouchDot(slot, x, y);
    }
    this.onInput(this.platform, {
      type: kind,
      x: Math.max(0, Math.min(this.logicalWidth, x)),
      y: Math.max(0, Math.min(this.logicalHeight, y)),
      pointerId: slot,
      button: 0,
      buttons: kind === 'pointerup' || kind === 'pointercancel' ? 0 : (buttons || 1),
    });
  }

  _dispatchPointerEvent(kind, ev) {
    const touch = this._touches.get(ev.pointerId);
    if (!touch) return;
    const pt = this._toLogicalCoords(ev);
    if (touch.mode === 'pair') {
      const vx = pt.x - touch.pivot.x;
      const vy = pt.y - touch.pivot.y;
      this._emitTouchPoint(kind, touch.slot, touch.pivot.x - PINCH_SPREAD - vx, touch.pivot.y - vy, ev.buttons, true);
      this._emitTouchPoint(kind, touch.slot + 1, touch.pivot.x + PINCH_SPREAD + vx, touch.pivot.y + vy, ev.buttons, true);
      return;
    }
    this._emitTouchPoint(kind, touch.slot, pt.x, pt.y, ev.buttons, touch.mode === 'mirror');
    if (touch.mode === 'mirror') {
      this._emitTouchPoint(kind, touch.slot + 1, this.logicalWidth - pt.x, this.logicalHeight - pt.y, ev.buttons, true);
    }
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

    this.cancelBootBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.onCancelBoot(this.platform);
    });

    this.stopBtn?.addEventListener('click', () => this.onStopSession(this.platform));
    this.relaunchBtn?.addEventListener('click', () => this.onRelaunch(this.platform));
    this.shotBtn?.addEventListener('click', () => this.onScreenshot(this.platform));
    this.refreshBtn?.addEventListener('click', () => this.onRequestFrame(this.platform));
    this.boundsBtn?.addEventListener('click', () => this.onToggleLayoutBounds(this.platform));
    this.recordBtn?.addEventListener('click', () => this.toggleRecording());

    // Error overlay controls
    this.errorRelaunchBtn?.addEventListener('click', () => {
      this.hideError();
      this.onRelaunch(this.platform);
    });
    this.errorCloseBtn?.addEventListener('click', () => this.hideError());
    this.errorCopyDiagBtn?.addEventListener('click', async () => {
      const diag = (await this.onCopyDiagnostics(this.platform, { anonymize: false })) || this._lastErrorDetail;
      const ok = await copyToClipboard(diag || this.errorMessageEl.textContent || '');
      this.onToast(ok ? 'Diagnostics copied' : 'Copy failed', ok ? 'ok' : 'error');
    });
    this.errorCopyAnonBtn?.addEventListener('click', async () => {
      const raw = (await this.onCopyDiagnostics(this.platform, { anonymize: false })) || this._lastErrorDetail;
      const anon = anonymizeDiagnosticsText(raw || this.errorMessageEl.textContent || '', {
        appName: this.appName,
        packageId: this.packageId,
      });
      const ok = await copyToClipboard(anon);
      this.onToast(ok ? 'Anonymized diagnostics copied' : 'Copy failed', ok ? 'ok' : 'error');
    });

    // Hardware navigation chrome buttons (Android Back/Home/Recents, iOS Home Indicator + swipe up)
    if (this.iosHomeBarEl) {
      let swipeStartY = null;
      this.iosHomeBarEl.addEventListener('pointerdown', (ev) => {
        if (ev.button !== 0) return;
        this.onFocus(this.platform);
        swipeStartY = ev.clientY;
        try { this.iosHomeBarEl.setPointerCapture(ev.pointerId); } catch {}
        ev.preventDefault();
        ev.stopPropagation();
      });
      this.iosHomeBarEl.addEventListener('pointerup', (ev) => {
        if (swipeStartY === null) return;
        const dy = ev.clientY - swipeStartY;
        swipeStartY = null;
        ev.stopPropagation();
        // Click or swipe up triggers Home
        if (dy <= 6) {
          this.onInput(this.platform, { type: 'home', timestamp: Date.now() });
        }
      });
      this.iosHomeBarEl.addEventListener('pointercancel', () => {
        swipeStartY = null;
      });
    } else {
      for (const navBtn of this.slotEl.querySelectorAll('[data-nav]')) {
        navBtn.addEventListener('click', () => {
          this.onFocus(this.platform);
          const action = navBtn.dataset.nav;
          if (action) {
            this.onInput(this.platform, { type: action, timestamp: Date.now() });
          }
        });
      }
    }

    // Pointer / Multi-Touch / Alt-Pinch / Drag / Swipe forwarding on the viewport overlay
    const overlay = this.pointerOverlayEl;

    const flushMoves = () => {
      this._moveRaf = 0;
      if (!this._pendingMoves.size) return;
      const list = Array.from(this._pendingMoves.values());
      this._pendingMoves.clear();
      for (const ev of list) this._dispatchPointerEvent('pointermove', ev);
    };

    overlay.addEventListener('pointerdown', (ev) => {
      if (!this.running || ev.button !== 0) return;
      const slot = this._nextTouchSlot();
      if (slot === null) return;

      ev.preventDefault();
      this._cachedOverlayRect = null;
      this.viewportEl.focus({ preventScroll: true });
      try { overlay.setPointerCapture(ev.pointerId); } catch {}

      const pt = this._toLogicalCoords(ev);
      const isPinch = ev.altKey && ev.pointerType === 'mouse' && slot === 0;
      this._touches.set(ev.pointerId, {
        slot,
        mode: isPinch ? (ev.shiftKey ? 'pair' : 'mirror') : null,
        pivot: isPinch ? { x: pt.x, y: pt.y } : null,
      });

      if (!isPinch) this._spawnRipple(pt.cssX, pt.cssY);
      this._dispatchPointerEvent('pointerdown', ev);
    });

    overlay.addEventListener('pointermove', (ev) => {
      if (!this.running || !this._touches.has(ev.pointerId)) return;
      this._pendingMoves.set(ev.pointerId, ev);
      if (!this._moveRaf) {
        this._moveRaf = requestAnimationFrame(flushMoves);
      }
    });

    const endPointer = (ev) => {
      if (!this._touches.has(ev.pointerId)) return;
      // Flush any final queued move for this pointer right before up/cancel
      if (this._pendingMoves.has(ev.pointerId)) {
        const mv = this._pendingMoves.get(ev.pointerId);
        this._pendingMoves.delete(ev.pointerId);
        this._dispatchPointerEvent('pointermove', mv);
      }
      try { overlay.releasePointerCapture(ev.pointerId); } catch {}
      const evType = ev.type === 'pointercancel' ? 'pointercancel' : 'pointerup';
      this._dispatchPointerEvent(evType, ev);
      this._touches.delete(ev.pointerId);
      if (this._touches.size === 0) this._clearAllTouchDots();
    };

    overlay.addEventListener('pointerup', endPointer);
    overlay.addEventListener('pointercancel', endPointer);

    // Wheel scroll forwarding (deltaMode normalized + CSS->logical scaled + rAF coalesced)
    const flushWheel = () => {
      this._wheelRaf = 0;
      const w = this._pendingWheel;
      this._pendingWheel = null;
      if (!w || !this.running) return;
      this.onInput(this.platform, {
        type: 'scroll',
        x: w.x,
        y: w.y,
        dx: Math.round(w.dx * 10) / 10,
        dy: Math.round(w.dy * 10) / 10,
      });
    };

    overlay.addEventListener(
      'wheel',
      (ev) => {
        if (!this.running || ev.ctrlKey) return;
        ev.preventDefault();
        const c = this._getContentRect();
        const pt = this._toLogicalCoords(ev);
        const unit = ev.deltaMode === 1 ? 16 : ev.deltaMode === 2 ? c.height : 1;
        const scaleX = this.logicalWidth / Math.max(1, c.width);
        const scaleY = this.logicalHeight / Math.max(1, c.height);
        const dx = ev.deltaX * unit * scaleX;
        const dy = ev.deltaY * unit * scaleY;
        if (this._pendingWheel) {
          this._pendingWheel.x = pt.x;
          this._pendingWheel.y = pt.y;
          this._pendingWheel.dx += dx;
          this._pendingWheel.dy += dy;
        } else {
          this._pendingWheel = { x: pt.x, y: pt.y, dx, dy };
        }
        if (!this._wheelRaf) {
          this._wheelRaf = requestAnimationFrame(flushWheel);
        }
      },
      { passive: false }
    );

    // Keyboard forwarding (keydown + keyup with modifiers; Escape = Back on Android only)
    const FORWARD_SPECIAL = new Set([
      'Enter', 'Backspace', 'Delete', 'Tab', ' ', 'Spacebar',
      'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown',
    ]);

    this.viewportEl.addEventListener('keydown', (ev) => {
      if (!this.running) return;
      if (ev.metaKey || (ev.ctrlKey && !ev.altKey)) return;
      if (ev.altKey && (ev.code === 'KeyH' || ev.key === 'ArrowLeft')) return; // handled by global shortcuts
      if (ev.key === 'Escape') {
        if (this.platform === 'android') {
          ev.preventDefault();
          this.onInput(this.platform, { type: 'back' });
        }
        return;
      }
      if (ev.key.length === 1 || FORWARD_SPECIAL.has(ev.key)) {
        ev.preventDefault();
        this.onInput(this.platform, {
          type: 'key',
          action: 'down',
          key: ev.key,
          code: ev.code,
          text: ev.key.length === 1 ? ev.key : '',
          shiftKey: ev.shiftKey,
          ctrlKey: ev.ctrlKey,
          altKey: ev.altKey,
          metaKey: ev.metaKey,
        });
      }
    });

    this.viewportEl.addEventListener('keyup', (ev) => {
      if (!this.running) return;
      if (ev.metaKey || (ev.ctrlKey && !ev.altKey) || ev.key === 'Escape') return;
      if (ev.key.length === 1 || FORWARD_SPECIAL.has(ev.key)) {
        this.onInput(this.platform, {
          type: 'key',
          action: 'up',
          key: ev.key,
          code: ev.code,
          shiftKey: ev.shiftKey,
          ctrlKey: ev.ctrlKey,
          altKey: ev.altKey,
          metaKey: ev.metaKey,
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

  setDimensions({ width = 390, height = 844, orientation = 'portrait', safeTop, safeBottom, safeSides } = {}) {
    this.logicalWidth = Math.max(120, Math.round(Number(width) || 390));
    this.logicalHeight = Math.max(120, Math.round(Number(height) || 844));
    this.orientation = orientation === 'landscape' || this.logicalWidth > this.logicalHeight ? 'landscape' : 'portrait';
    if (safeTop !== undefined) this.safeArea.top = safeTop;
    if (safeBottom !== undefined) this.safeArea.bottom = safeBottom;
    if (safeSides !== undefined) this.safeArea.sides = safeSides;

    this.phoneRigEl.style.setProperty('--device-w', String(this.logicalWidth));
    this.phoneRigEl.style.setProperty('--device-h', String(this.logicalHeight));
    this.phoneRigEl.classList.toggle('is-landscape', this.orientation === 'landscape');
    this._cachedOverlayRect = null;
    this._syncSafeAreaOverlay();
    if (this.layoutBoundsEnabled && this.layoutElements.length) {
      renderLayoutBoundsSvg(this.boundsSvgEl, this.layoutElements, this.logicalWidth, this.logicalHeight, this.highlightedBoundKey);
    }
  }

  setBooting(label, sub = 'Starting runtime…') {
    this.hideError();
    this.emptyStateEl.hidden = true;
    this.bootOverlayEl.hidden = false;
    this.bootLabelEl.textContent = label || `Booting ${this.platform.toUpperCase()}…`;
    this.bootSubEl.textContent = sub;
    this.stopBtn.hidden = false;
    this._startBootTimer();
  }

  updateBootSub(sub) {
    if (!this.bootOverlayEl.hidden && sub) {
      this.bootSubEl.textContent = sub;
    }
  }

  _startBootTimer() {
    this._stopBootTimer();
    this._bootStartedAt = performance.now();
    if (this.bootElapsedEl) this.bootElapsedEl.textContent = '0s';
    this._bootTimer = setInterval(() => {
      if (this.bootElapsedEl) {
        const secs = Math.floor((performance.now() - this._bootStartedAt) / 1000);
        this.bootElapsedEl.textContent = `${secs}s`;
      }
    }, 500);
  }

  _stopBootTimer() {
    if (this._bootTimer) {
      clearInterval(this._bootTimer);
      this._bootTimer = null;
    }
  }

  dismissBootOverlay() {
    this._stopBootTimer();
    this.bootOverlayEl.hidden = true;
  }

  setRunning({
    appName,
    packageId = '',
    width = this.logicalWidth,
    height = this.logicalHeight,
    orientation = this.orientation,
    sessionId = null,
    apiBase = '',
    isBrowserDom = false,
    keepBootOverlay = false,
  }) {
    this.hideError();
    this.running = true;
    this.isBrowserDom = Boolean(isBrowserDom);
    this.appName = appName || 'App';
    this.packageId = packageId || '';
    this.activeSessionId = sessionId;
    this.activeApiBase = apiBase;

    this.setDimensions({ width, height, orientation });

    this.emptyStateEl.hidden = true;
    if (!keepBootOverlay) {
      this.dismissBootOverlay();
    }
    this.stopBtn.hidden = false;
    this.relaunchBtn.hidden = false;
    this.fpsChipEl.hidden = false;
    this.appNameEl.textContent = this.appName;
    this.appNameEl.title = this.packageId ? `${this.appName} (${this.packageId})` : this.appName;
    this.slotEl.classList.add('is-running');
    this.slotEl.classList.toggle('is-browser-dom', this.isBrowserDom);

    this.setPointerPassthrough(isBrowserDom);
  }

  setPointerPassthrough(enabled) {
    this.pointerOverlayEl.classList.toggle('passthrough', Boolean(enabled));
    this.canvasEl.hidden = Boolean(enabled);
    if (enabled) {
      this.lastRenderKind = 'browser-dom';
    }
  }

  showError({ title = 'Could not run', message = '', detail = '', kind = 'error', allowRelaunch = true } = {}) {
    this.dismissBootOverlay();
    this._lastErrorDetail = [title, message, detail].filter(Boolean).join('\n\n');
    this.errorOverlayEl.dataset.kind = kind;
    this.errorBadgeEl.textContent = kind === 'exited' ? '✓' : '!';
    this.errorTitleEl.textContent = title;
    this.errorMessageEl.textContent = message || 'An unexpected error occurred.';
    if (detail) {
      this.errorPreEl.textContent = detail;
      this.errorDetailsEl.hidden = false;
      this.errorDetailsEl.open = false;
    } else {
      this.errorPreEl.textContent = '';
      this.errorDetailsEl.hidden = true;
    }
    this.errorRelaunchBtn.hidden = !allowRelaunch;
    this.errorOverlayEl.hidden = false;
  }

  hideError() {
    this.errorOverlayEl.hidden = true;
  }

  setLayoutBoundsVisible(enabled, elements = null) {
    this.layoutBoundsEnabled = Boolean(enabled);
    if (Array.isArray(elements)) {
      this.layoutElements = normalizeLayoutElements(elements);
    }
    this.boundsBtn?.setAttribute('aria-pressed', String(this.layoutBoundsEnabled));
    this.boundsBtn?.classList.toggle('is-active', this.layoutBoundsEnabled);
    this.boundsSvgEl.hidden = !this.layoutBoundsEnabled;
    if (this.layoutBoundsEnabled) {
      renderLayoutBoundsSvg(this.boundsSvgEl, this.layoutElements, this.logicalWidth, this.logicalHeight, this.highlightedBoundKey);
    } else {
      this.boundsSvgEl.replaceChildren();
    }
  }

  updateLayoutBoundsData(rawBounds) {
    this.layoutElements = normalizeLayoutElements(rawBounds);
    if (this.layoutBoundsEnabled) {
      renderLayoutBoundsSvg(this.boundsSvgEl, this.layoutElements, this.logicalWidth, this.logicalHeight, this.highlightedBoundKey);
    }
    return this.layoutElements;
  }

  highlightLayoutBound(key) {
    this.highlightedBoundKey = key;
    if (this.layoutBoundsEnabled) {
      renderLayoutBoundsSvg(this.boundsSvgEl, this.layoutElements, this.logicalWidth, this.logicalHeight, this.highlightedBoundKey);
    }
  }

  setSafeAreaVisible(enabled) {
    this.safeAreaEnabled = Boolean(enabled);
    this._syncSafeAreaOverlay();
  }

  _syncSafeAreaOverlay() {
    if (!this.safeOverlayEl) return;
    this.safeOverlayEl.hidden = !this.safeAreaEnabled;
    if (!this.safeAreaEnabled) return;
    const topPct = ((this.safeArea.top / Math.max(1, this.logicalHeight)) * 100).toFixed(2);
    const botPct = ((this.safeArea.bottom / Math.max(1, this.logicalHeight)) * 100).toFixed(2);
    const sidePct = ((this.safeArea.sides / Math.max(1, this.logicalWidth)) * 100).toFixed(2);
    this.safeOverlayEl.style.setProperty('--safe-top-pct', `${topPct}%`);
    this.safeOverlayEl.style.setProperty('--safe-bot-pct', `${botPct}%`);
    this.safeOverlayEl.style.setProperty('--safe-side-pct', `${sidePct}%`);
  }

  async toggleRecording() {
    if (this._recorder.isRecording) {
      const res = await this._recorder.stop();
      this._syncRecordButton(false);
      if (res && res.blob) {
        this._downloadBlob(res.blob, `mobile-lab-${this.platform}-${this._safeFileSlug()}-${Date.now()}.${res.container}`);
        this.onToast(`Saved ${res.seconds}s ${res.container.toUpperCase()} recording (${this.platform.toUpperCase()})`, 'ok');
      }
      return;
    }
    if (!this.running) {
      this.onToast('Launch an app first to record the screen', 'error');
      return;
    }
    if (this.isBrowserDom) {
      this.onToast('Screen video recording requires Canvas rendering (Native Mode or iOS Browser Mode)', 'error');
      return;
    }
    try {
      this._recorder.start(this.canvasEl, {
        fps: 24,
        maxSeconds: 180,
        onTick: (secs) => {
          if (this.recTimeEl) this.recTimeEl.textContent = formatDurationClock(secs);
        },
        onAutoStop: (res) => {
          this._syncRecordButton(false);
          if (res?.blob) {
            this._downloadBlob(res.blob, `mobile-lab-${this.platform}-${this._safeFileSlug()}-${Date.now()}.${res.container}`);
            this.onToast(`Recording limit reached — saved ${res.container.toUpperCase()}`, 'ok');
          }
        },
      });
      this._syncRecordButton(true);
      this.onToast(`Recording ${this.platform.toUpperCase()} screen…`, 'ok');
    } catch (err) {
      this._syncRecordButton(false);
      this.onToast(`Recording failed: ${err.message}`, 'error');
    }
  }

  _syncRecordButton(recording) {
    this.recordBtn?.classList.toggle('is-recording', recording);
    this.recordBtn?.setAttribute('aria-pressed', String(recording));
    if (this.recTimeEl) {
      this.recTimeEl.hidden = !recording;
      if (!recording) this.recTimeEl.textContent = '0:00';
    }
  }

  _safeFileSlug() {
    return (this.appName || this.platform).replace(/[^a-z0-9._-]+/gi, '-').toLowerCase().slice(0, 60);
  }

  _downloadBlob(blob, fileName) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  updateFpsChip(fps, frameMs) {
    if (!this.running) return;
    const f = Math.round(Number(fps) || 0);
    const hasMs = Number.isFinite(Number(frameMs)) && Number(frameMs) > 0;
    this.fpsChipEl.textContent = `${f} FPS`;
    this.fpsChipEl.title = hasMs ? `${f} FPS · ${Number(frameMs).toFixed(1)}ms frame render` : `${f} FPS`;
  }

  resetToEmpty({ preserveError = false } = {}) {
    if (this._recorder.isRecording) {
      this._recorder.stop().catch(() => {});
      this._syncRecordButton(false);
    }
    this._stopBootTimer();
    this._cancelPendingFrame();
    this._touches.clear();
    this._pendingMoves.clear();
    this._clearAllTouchDots();

    this.running = false;
    this.isBrowserDom = false;
    this.appName = '';
    this.packageId = '';
    this.activeSessionId = null;
    this.activeApiBase = '';
    this.lastRenderKind = 'none';
    this.lastSvgText = '';
    this.layoutElements = [];
    this.boundsSvgEl.replaceChildren();
    this.slotEl.classList.remove('is-running', 'is-browser-dom');

    this.bootOverlayEl.hidden = true;
    if (!preserveError) this.hideError();
    this.emptyStateEl.hidden = false;
    this.stopBtn.hidden = true;
    this.relaunchBtn.hidden = true;
    this.fpsChipEl.hidden = true;
    this.appNameEl.textContent = 'Ready';
    this.appNameEl.title = '';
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

  _cancelPendingFrame() {
    this._pendingFrame = null;
    if (this._frameRaf) {
      cancelAnimationFrame(this._frameRaf);
      this._frameRaf = 0;
    }
    if (this._frameFallbackTimer) {
      clearTimeout(this._frameFallbackTimer);
      this._frameFallbackTimer = 0;
    }
  }

  /**
   * Coalesce and render the newest frame on the next display frame (with a 250ms
   * background-tab fallback) so slow decodes never build an unbounded latency queue.
   */
  renderFrame(frame) {
    if (!frame) return;
    this._pendingFrame = frame;
    if (this._frameApplying || this._frameRaf || this._frameFallbackTimer) return;

    const flush = () => {
      if (this._frameRaf) {
        cancelAnimationFrame(this._frameRaf);
        this._frameRaf = 0;
      }
      if (this._frameFallbackTimer) {
        clearTimeout(this._frameFallbackTimer);
        this._frameFallbackTimer = 0;
      }
      this._drainFrameQueue();
    };

    if (typeof requestAnimationFrame === 'function') {
      this._frameRaf = requestAnimationFrame(flush);
      this._frameFallbackTimer = setTimeout(flush, FRAME_FALLBACK_MS);
    } else {
      this._frameFallbackTimer = setTimeout(flush, 16);
    }
  }

  async _drainFrameQueue() {
    if (this._frameApplying) return;
    this._frameApplying = true;
    try {
      while (this._pendingFrame) {
        const next = this._pendingFrame;
        this._pendingFrame = null;
        await this._applyFrame(next);
      }
    } catch {
      // Ignore individual malformed frame errors
    } finally {
      this._frameApplying = false;
    }
  }

  async _applyFrame(frame) {
    const format =
      typeof frame.format === 'string'
        ? { rgba: 0, png: 1, svg: 2, html: 3, zlib_rgba: 4 }[frame.format.toLowerCase()] ?? 0
        : frame.format;

    const payload = frame.payload ?? frame.data;
    if (!payload) {
      // iOS browser adapter paints directly to canvasEl and notifies via onFrame({ width, height, seq })
      if (!this.isBrowserDom) {
        this.lastRenderKind = 'canvas';
        this._cachedOverlayRect = null;
      }
      if (!frame.launchScreen) this.dismissBootOverlay();
      this.emptyStateEl.hidden = true;
      return;
    }

    if (!frame.launchScreen) this.dismissBootOverlay();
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
        this._cachedOverlayRect = null;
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
          this._cachedOverlayRect = null;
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
          this._cachedOverlayRect = null;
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
   * Supports ApkPlayer `{ blob, width, height }`, raw Blob/Uint8Array, data URLs,
   * SVG rasterization, native HTTP PNG fallback, and direct Canvas2D capture.
   */
  async capturePngBlob(browserAdapter = null) {
    if (browserAdapter && typeof browserAdapter.screenshot === 'function') {
      try {
        const res = await browserAdapter.screenshot();
        if (res instanceof Blob) return res;
        if (res && res.blob instanceof Blob) return res.blob;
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

    if (this.activeSessionId && this.lastRenderKind === 'html') {
      const frame = await fetchNativeFrameHttp(this.activeApiBase, this.activeSessionId, 'png');
      if (frame && frame.payload) {
        return new Blob([frame.payload], { type: 'image/png' });
      }
    }

    if (this.isBrowserDom) {
      throw new Error('Could not capture screenshot from embedded browser player');
    }

    return await new Promise((resolve) => this.canvasEl.toBlob(resolve, 'image/png'));
  }
}
