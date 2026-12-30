/**
 * Mobile Browser Lab — Unified Android & iOS Studio Application
 * Pure ES Modules • Zero Build Step • Dual Native Turbo & Browser-Only Modes
 */

import {
  probeHealth,
  localNetworkAccess,
  isLoopbackUrl,
  fetchNativeDemos,
  createNativeSession,
  stopNativeSession,
  fetchNativeSession,
  listNativeSessions,
  patchNativeConfig,
  relaunchNativeSession,
  sendNativeIntent,
  sendNativeOpenUrl,
  sendNativeMemoryWarning,
  fetchNativeLayoutBounds,
  fetchNativeDiagnostics,
  fetchNativeNetworkLog,
  normalizeBaseUrl,
  getAppBaseUrl,
  NativeSessionClient,
} from './ws-client.js';
import {
  detectPlatform,
  fetchStaticDemos,
  mountBrowserEngine,
  inspectDropTransfer,
  collectDirectoryEntryFiles,
  packFolderAsZip,
  getCoopIsolationState,
  setCoopIsolation,
} from './browser-runner.js';
import { CurlLauncherModal, formatHostSummary, copyToClipboard } from './curl-modal.js';
import { DeviceStage } from './device-stage.js';
import {
  presetsForPlatform,
  resolveDeviceDimensions,
  StageZoomController,
  StageFullscreenController,
  normalizeLayoutElements,
  buildHarDocument,
  anonymizeDiagnosticsText,
} from './device-tools.js';

const STORAGE_NATIVE_URL = 'mbl-native-url';
const STORAGE_THEME_KEY = 'mbl-theme';
const MAX_LOG_ENTRIES = 5000;
const MAX_NET_ENTRIES = 1000;

const EXAMPLE_LAUNCH_ARGS = Object.freeze({
  'ios-realistic': '--favorites 2,5',
  '10-realistic': '--favorites 2,5',
});

const ANDROID_MINI_SVG = `<svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true"><path fill="currentColor" d="M17.6 9.48l1.84-3.18c.16-.31.04-.69-.26-.85-.29-.15-.65-.06-.83.22l-1.88 3.24a11.463 11.463 0 00-8.94 0L5.65 5.67c-.19-.29-.58-.38-.87-.2-.28.18-.37.54-.22.83L6.4 9.48A10.78 10.78 0 001 18h22a10.78 10.78 0 00-5.4-8.52zM7 15.25a1.25 1.25 0 110-2.5 1.25 1.25 0 010 2.5zm10 0a1.25 1.25 0 110-2.5 1.25 1.25 0 010 2.5z"/></svg>`;
const IOS_MINI_SVG = `<svg viewBox="0 0 384 512" width="14" height="17" aria-hidden="true"><path fill="currentColor" d="M318.7 268.7c-.2-36.7 16.4-64.4 50-84.8-18.8-26.9-47.2-41.7-84.7-44.6-35.5-2.8-74.3 20.7-88.5 20.7-15 0-49.4-19.7-76.4-19.7C63.3 141.2 4 184.8 4 273.5q0 39.3 14.4 81.2c12.8 36.7 59 126.7 107.2 125.2 25.2-.6 43-17.9 75.8-17.9 31.8 0 48.3 17.9 76.4 17.9 48.6-.7 90.4-82.5 102.6-119.3-65.2-30.7-61.7-90-61.7-91.9zm-56.6-164.2c27.3-32.4 24.8-61.9 24-72.5-24.1 1.4-52 16.4-67.9 34.9-17.5 19.8-27.8 44.3-25.6 71.9 26.1 2 49.9-11.4 69.5-34.3z"/></svg>`;

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (!n) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function formatTimeNow() {
  const d = new Date();
  return `${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}.${String(Math.floor(d.getMilliseconds() / 100))}`;
}

function downloadText(fileName, text, mime = 'text/plain;charset=utf-8') {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

class MobileBrowserLabApp {
  constructor() {
    this.mode = 'probing'; // 'native' | 'browser'
    this.apiBase = '';
    this.isSameOriginNative = false;
    this.health = null;

    this.viewMode = 'android'; // 'android' | 'ios' | 'split'
    this.activePlatform = 'android';
    this.activeInspectorTab = 'console';
    this.demoFilter = 'all';
    this.demos = [];

    // Per-platform launch generation tokens & abort controllers (prevents race/leaks)
    this.launchGen = { android: 0, ios: 0 };
    this.launchAbort = { android: null, ios: null };
    this.lastLaunchSpec = { android: null, ios: null };

    // Per-platform device & execution settings
    this.deviceConfig = {
      android: {
        device: 'standard',
        orientation: 'portrait',
        darkTheme: false,
        fontScale: 1,
        locale: 'en-US',
        connectivity: 'online',
        battery: 90,
        charging: true,
        tolerateMissing: 'off',
        arm64Native: false,
        layoutBounds: false,
        safeArea: false,
      },
      ios: {
        device: 'iphone-16e',
        orientation: 'portrait',
        dark: false,
        fontScale: 1,
        locale: 'en-US',
        connectivity: 'online',
        battery: 90,
        charging: true,
        tolerate: 'off',
        launchArgs: '',
        layoutBounds: false,
        safeArea: false,
      },
    };

    // Logs (rAF-batched incremental rendering with reading hold)
    this.logs = [];
    this._logRenderedIdx = 0;
    this._logNeedsRebuild = true;
    this._logRaf = 0;
    this._logHolding = false;

    // Network entries & Diagnostics & Layout cache
    this.networkEntries = [];
    this._netRaf = 0;
    this.diagnosticsText = { android: '', ios: '' };
    this.layoutElements = { android: [], ios: [] };

    this.fpsHistory = {
      android: new Array(32).fill(0),
      ios: new Array(32).fill(0),
    };

    this.sessions = {
      android: this._createEmptySessionState('android'),
      ios: this._createEmptySessionState('ios'),
    };
    this._lastSessionsRenderKey = '';

    this._cacheDom();
    this._initStages();
    this._initViewportTools();
    this._initCurlModal();
    this._syncDeviceControlsUi();
    this._bindGlobalEvents();
    this._startTelemetryLoop();

    // Expose read-only + automation hook for verification & debugging
    window.__MBL__ = {
      getState: () => ({
        mode: this.mode,
        apiBase: this.apiBase,
        viewMode: this.viewMode,
        activePlatform: this.activePlatform,
        health: this.health,
        demoCount: this.demos.length,
        demos: this.demos,
        deviceConfig: structuredClone(this.deviceConfig),
        sessions: {
          android: this._summarizeSession('android'),
          ios: this._summarizeSession('ios'),
        },
      }),
      launchDemo: (id) => this.launchDemoById(id),
      setViewMode: (m) => this.setViewMode(m),
      openCurlModal: () => this.curlModal.open(),
      setConfig: (patch, plat = this.activePlatform) => this.applyDeviceConfigPatch(plat, patch),
      toggleLayoutBounds: (plat = this.activePlatform) => this.toggleLayoutBounds(plat),
      getDiagnostics: (plat = this.activePlatform) => this.refreshDiagnostics(plat),
      getLogs: () => this.logs.slice(-200),
    };

    this.bootstrap();
  }

  _createEmptySessionState(platform) {
    return {
      platform,
      running: false,
      mode: null, // 'native' | 'browser'
      sessionId: null,
      appName: '',
      packageId: '',
      engineMode: '',
      transport: 'Idle',
      wsClient: null,
      browserAdapter: null,
      bootMs: null,
      lastFrameMs: null,
      avgFrameMs: null,
      p95FrameMs: null,
      droppedFrames: 0,
      compressionRatio: null,
      workerIsolated: null,
      rttMs: null,
      memBytes: null,
      frameCount: 0,
      fps: 0,
      serverFps: null,
      frameTimestamps: [],
      lastFrameActivityAt: 0,
      hasRealFrame: false,
    };
  }

  _summarizeSession(platform) {
    const s = this.sessions[platform];
    return {
      running: s.running,
      mode: s.mode,
      sessionId: s.sessionId,
      appName: s.appName,
      packageId: s.packageId,
      bootMs: s.bootMs,
      lastFrameMs: s.lastFrameMs,
      avgFrameMs: s.avgFrameMs,
      p95FrameMs: s.p95FrameMs,
      frameCount: s.frameCount,
      fps: s.fps,
      transport: s.transport,
    };
  }

  _cacheDom() {
    this.modeBadgeBtn = document.getElementById('mode-badge-btn');
    this.modeBadgeLabel = document.getElementById('mode-badge-label');
    this.modeBadgeMeta = document.getElementById('mode-badge-meta');
    this.browserBanner = document.getElementById('browser-mode-banner');
    this.bannerUnlockBtn = document.getElementById('banner-unlock-btn');

    this.openCurlBtn = document.getElementById('open-curl-modal-btn');
    this.curlMiniMoreBtn = document.getElementById('curl-mini-more');
    this.themeToggleBtn = document.getElementById('theme-toggle-btn');
    this.toggleInspectorBtn = document.getElementById('toggle-inspector-btn');
    this.studioLayout = document.getElementById('studio-layout');
    this.stageCenterEl = document.getElementById('stage-center');
    this.stageSlotsEl = document.getElementById('stage-slots');

    this.viewBtns = {
      android: document.getElementById('view-btn-android'),
      ios: document.getElementById('view-btn-ios'),
      split: document.getElementById('view-btn-split'),
    };
    this.dotAndroid = document.getElementById('dot-android');
    this.dotIos = document.getElementById('dot-ios');

    this.slotEls = {
      android: document.getElementById('slot-android'),
      ios: document.getElementById('slot-ios'),
    };

    this.dropzoneEl = document.getElementById('file-dropzone');
    this.globalDropOverlay = document.getElementById('global-drop-overlay');
    this.fileInput = document.getElementById('unified-file-input');
    this.folderInput = document.getElementById('app-folder-input');
    this.pickFileBtn = document.getElementById('pick-file-btn');
    this.pickFolderBtn = document.getElementById('pick-folder-btn');

    this.demoShelfEl = document.getElementById('demo-shelf');
    this.demoFilterBtns = Array.from(document.querySelectorAll('[data-demo-filter]'));

    // Device Controls
    this.ctrlSummaryChip = document.getElementById('controls-summary-chip');
    this.ctrlScreen = document.getElementById('ctrl-screen');
    this.ctrlOrientation = document.getElementById('ctrl-orientation');
    this.ctrlDark = document.getElementById('ctrl-dark');
    this.ctrlFont = document.getElementById('ctrl-font');
    this.ctrlFontOut = document.getElementById('ctrl-font-out');
    this.ctrlLocale = document.getElementById('ctrl-locale');
    this.ctrlConnectivity = document.getElementById('ctrl-connectivity');
    this.ctrlBattery = document.getElementById('ctrl-battery');
    this.ctrlBatteryOut = document.getElementById('ctrl-battery-out');
    this.ctrlCharging = document.getElementById('ctrl-charging');
    this.ctrlTolerate = document.getElementById('ctrl-tolerate');
    this.ctrlArm64Row = document.getElementById('ctrl-arm64-row');
    this.ctrlArm64 = document.getElementById('ctrl-arm64');
    this.ctrlArgsRow = document.getElementById('ctrl-args-row');
    this.ctrlLaunchArgs = document.getElementById('ctrl-launch-args');
    this.ctrlLayoutBounds = document.getElementById('ctrl-layout-bounds');
    this.ctrlSafeArea = document.getElementById('ctrl-safe-area');
    this.ctrlCoiRow = document.getElementById('ctrl-coi-row');
    this.ctrlCoi = document.getElementById('ctrl-coi');
    this.ctrlCoiNote = document.getElementById('ctrl-coi-note');
    this.ctrlRelaunchBar = document.getElementById('ctrl-relaunch-bar');
    this.ctrlRelaunchBtn = document.getElementById('ctrl-relaunch-btn');

    this.sessionsCard = document.getElementById('sessions-card');
    this.sessionsListEl = document.getElementById('sessions-list');
    this.stopAllBtn = document.getElementById('stop-all-btn');

    // HUD & Telemetry
    this.hudPlatformPill = document.getElementById('hud-platform-pill');
    this.hudFpsEl = document.getElementById('hud-fps');
    this.hudBootEl = document.getElementById('hud-boot');
    this.hudFrameMsEl = document.getElementById('hud-frame-ms');
    this.hudMemoryEl = document.getElementById('hud-memory');
    this.hudFramesEl = document.getElementById('hud-frames');
    this.hudTransportEl = document.getElementById('hud-transport');
    this.hudHostEl = document.getElementById('hud-host');
    this.hudActiveAppEl = document.getElementById('hud-active-app');
    this.sparklineCanvas = document.getElementById('fps-sparkline');
    this.sparkCtx = this.sparklineCanvas?.getContext('2d');

    // Quick actions
    this.actScreenshotBtn = document.getElementById('act-screenshot');
    this.actBackBtn = document.getElementById('act-back');
    this.actHomeBtn = document.getElementById('act-home');
    this.actRefreshBtn = document.getElementById('act-refresh');
    this.actRelaunchBtn = document.getElementById('act-relaunch');
    this.actMemWarnBtn = document.getElementById('act-mem-warn');
    this.keySendForm = document.getElementById('key-send-form');
    this.keySendInput = document.getElementById('key-send-input');
    this.deeplinkForm = document.getElementById('deeplink-form');
    this.deeplinkInput = document.getElementById('deeplink-input');

    // Tabbed Inspector
    this.inspTabs = Array.from(document.querySelectorAll('[data-insp-tab]'));
    this.inspPanes = Array.from(document.querySelectorAll('[data-insp-pane]'));
    this.tabCountConsole = document.getElementById('tab-count-console');
    this.tabCountNetwork = document.getElementById('tab-count-network');

    // Console
    this.logViewerEl = document.getElementById('log-viewer');
    this.logPlatformFilter = document.getElementById('log-platform-filter');
    this.logLevelFilter = document.getElementById('log-level-filter');
    this.logSearchInput = document.getElementById('log-search-input');
    this.logAutoscrollEl = document.getElementById('log-autoscroll');
    this.logSaveBtn = document.getElementById('log-save-btn');
    this.logClearBtn = document.getElementById('log-clear-btn');
    this.logCopyBtn = document.getElementById('log-copy-btn');

    // Network
    this.netViewerEl = document.getElementById('net-viewer');
    this.netStatusFilter = document.getElementById('net-status-filter');
    this.netSearchInput = document.getElementById('net-search-input');
    this.netRefreshBtn = document.getElementById('net-refresh-btn');
    this.netHarBtn = document.getElementById('net-har-btn');
    this.netClearBtn = document.getElementById('net-clear-btn');
    this.netDetailBackdrop = document.getElementById('net-detail-backdrop');
    this.netDetailTitle = document.getElementById('net-detail-title');
    this.netDetailBody = document.getElementById('net-detail-body');
    this.netDetailClose = document.getElementById('net-detail-close');

    // Diagnostics
    this.diagViewerEl = document.getElementById('diag-viewer');
    this.diagRefreshBtn = document.getElementById('diag-refresh-btn');
    this.diagCopyBtn = document.getElementById('diag-copy-btn');
    this.diagAnonBtn = document.getElementById('diag-anon-btn');
    this.diagDownloadBtn = document.getElementById('diag-download-btn');

    // Layout
    this.layoutViewerEl = document.getElementById('layout-viewer');
    this.layoutSearchInput = document.getElementById('layout-search-input');
    this.layoutCaptureBtn = document.getElementById('layout-capture-btn');
    this.layoutCountHint = document.getElementById('layout-count-hint');
    this.layoutCopyBtn = document.getElementById('layout-copy-btn');

    this.toastRoot = document.getElementById('toast-root');
  }

  _initStages() {
    const commonCallbacks = {
      onFocus: (plat) => this.focusPlatform(plat),
      onInput: (plat, ev) => this.dispatchInput(plat, ev),
      onQuickDemo: (plat) => this.launchFirstDemoForPlatform(plat),
      onOpenCurlModal: () => this.curlModal.open(),
      onStopSession: (plat) => this.stopSession(plat),
      onCancelBoot: (plat) => this.cancelBoot(plat),
      onRelaunch: (plat) => this.relaunchPlatform(plat),
      onScreenshot: (plat) => this.captureScreenshot(plat),
      onRequestFrame: (plat) => this.dispatchInput(plat, { type: 'requestFrame' }),
      onToggleLayoutBounds: (plat) => this.toggleLayoutBounds(plat),
      onCopyDiagnostics: (plat) => this.refreshDiagnostics(plat, { silent: true }),
      onToast: (msg, kind) => this.toast(msg, kind),
    };

    this.stages = {
      android: new DeviceStage({ slotEl: this.slotEls.android, platform: 'android', ...commonCallbacks }),
      ios: new DeviceStage({ slotEl: this.slotEls.ios, platform: 'ios', ...commonCallbacks }),
    };

    this.stages.android.setFocused(true);
  }

  _initViewportTools() {
    this.zoomCtrl = new StageZoomController({
      stageEl: this.stageSlotsEl,
      outBtn: document.getElementById('zoom-out-btn'),
      valueBtn: document.getElementById('zoom-val-btn'),
      inBtn: document.getElementById('zoom-in-btn'),
    });

    this.fullscreenCtrl = new StageFullscreenController({
      stageEl: this.stageCenterEl,
      openBtn: document.getElementById('stage-fullscreen-btn'),
      closeBtn: document.getElementById('stage-fullscreen-close'),
    });
  }

  _initCurlModal() {
    this.curlModal = new CurlLauncherModal({
      onConnectCustomUrl: (url) => this.connectToCustomNativeUrl(url),
      onDisconnectCustomUrl: () => this.disconnectCustomNativeUrl(),
      onRelayDetected: (res) => {
        this.addLog('system', 'info', `APK Lab Relay ready at ${res.origin}${res.version ? ` (${res.version})` : ''}`, 'relay');
      },
      onToast: (msg, kind) => this.toast(msg, kind),
    });
  }

  _bindGlobalEvents() {
    // View mode switcher
    for (const [mode, btn] of Object.entries(this.viewBtns)) {
      btn?.addEventListener('click', () => this.setViewMode(mode));
    }

    // Header actions
    this.openCurlBtn?.addEventListener('click', () => this.curlModal.open());
    this.curlMiniMoreBtn?.addEventListener('click', () => this.curlModal.open('docker'));
    this.modeBadgeBtn?.addEventListener('click', () => this.curlModal.open());
    this.bannerUnlockBtn?.addEventListener('click', () => this.curlModal.open());

    this.themeToggleBtn?.addEventListener('click', () => {
      const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
      document.documentElement.dataset.theme = next;
      try { localStorage.setItem(STORAGE_THEME_KEY, next); } catch {}
    });

    this.toggleInspectorBtn?.addEventListener('click', () => {
      const collapsed = this.studioLayout.classList.toggle('inspector-collapsed');
      this.toggleInspectorBtn.setAttribute('aria-pressed', String(!collapsed));
    });

    // File pickers
    this.pickFileBtn?.addEventListener('click', () => this.fileInput?.click());
    this.pickFolderBtn?.addEventListener('click', () => this.folderInput?.click());

    this.fileInput?.addEventListener('change', async () => {
      const file = this.fileInput.files && this.fileInput.files[0];
      this.fileInput.value = '';
      if (file) await this.launchUploadedFile(file);
    });

    this.folderInput?.addEventListener('change', async () => {
      const files = this.folderInput.files;
      if (files && files.length) {
        try {
          this.addLog('system', 'info', `Packing .app folder (${files.length} files)…`);
          const { bytes, fileName } = await packFolderAsZip(files);
          await this.launchUploadedBytes(bytes, fileName, 'ios');
        } catch (err) {
          this.toast(`Failed to pack folder: ${err.message}`, 'error');
        }
      }
      this.folderInput.value = '';
    });

    // Unified single-fire Drop handler (prevents double-drop race between #file-dropzone and window)
    const handleDropTransfer = async (dataTransfer) => {
      const dropped = inspectDropTransfer(dataTransfer);
      if (!dropped) return;
      if (dropped.kind === 'directory') {
        try {
          this.addLog('ios', 'info', `Reading dropped folder "${dropped.name}"…`);
          const entries = await collectDirectoryEntryFiles(dropped.entry);
          if (!entries.length) {
            this.toast(`Dropped folder "${dropped.name}" is empty`, 'error');
            return;
          }
          const { bytes, fileName } = await packFolderAsZip(entries);
          await this.launchUploadedBytes(bytes, fileName, 'ios');
        } catch (err) {
          this.toast(`Failed to read dropped folder: ${err.message}`, 'error');
        }
        return;
      }
      if (dropped.file) {
        await this.launchUploadedFile(dropped.file);
      }
    };

    this.dropzoneEl?.addEventListener('dragover', (e) => {
      e.preventDefault();
      this.dropzoneEl.classList.add('is-dragover');
    });
    this.dropzoneEl?.addEventListener('dragleave', () => {
      this.dropzoneEl.classList.remove('is-dragover');
    });
    this.dropzoneEl?.addEventListener('drop', async (e) => {
      e.preventDefault();
      e.stopPropagation(); // Critical: prevent bubbling to window drop handler!
      dragDepth = 0;
      this.globalDropOverlay.hidden = true;
      this.dropzoneEl.classList.remove('is-dragover');
      await handleDropTransfer(e.dataTransfer);
    });

    let dragDepth = 0;
    window.addEventListener('dragenter', (e) => {
      if (!e.dataTransfer?.types?.includes('Files')) return;
      dragDepth += 1;
      this.globalDropOverlay.hidden = false;
    });
    window.addEventListener('dragover', (e) => {
      if (!e.dataTransfer?.types?.includes('Files')) return;
      e.preventDefault();
    });
    window.addEventListener('dragleave', () => {
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) this.globalDropOverlay.hidden = true;
    });
    window.addEventListener('drop', async (e) => {
      e.preventDefault();
      dragDepth = 0;
      this.globalDropOverlay.hidden = true;
      this.dropzoneEl?.classList.remove('is-dragover');
      await handleDropTransfer(e.dataTransfer);
    });

    // Demo platform filters
    for (const btn of this.demoFilterBtns) {
      btn.addEventListener('click', () => {
        this.demoFilter = btn.dataset.demoFilter || 'all';
        for (const b of this.demoFilterBtns) b.classList.toggle('is-active', b === btn);
        this.renderDemoShelf();
      });
    }

    // Device Controls events
    const onControlChange = (launchOnly = false) => {
      const plat = this.activePlatform;
      const cfg = this.deviceConfig[plat];
      cfg.device = this.ctrlScreen.value;
      cfg.orientation = this.ctrlOrientation.value;
      if (plat === 'ios') cfg.dark = this.ctrlDark.checked;
      else cfg.darkTheme = this.ctrlDark.checked;
      cfg.fontScale = Number(this.ctrlFont.value) || 1;
      if (this.ctrlFontOut) this.ctrlFontOut.textContent = `${cfg.fontScale.toFixed(2)}×`;
      cfg.locale = this.ctrlLocale.value;
      cfg.connectivity = this.ctrlConnectivity.value;
      cfg.battery = Number(this.ctrlBattery.value) || 90;
      if (this.ctrlBatteryOut) this.ctrlBatteryOut.textContent = `${cfg.battery}%`;
      cfg.charging = this.ctrlCharging.checked;
      if (plat === 'ios') {
        cfg.tolerate = this.ctrlTolerate.value === 'off' ? 'off' : 'report';
        cfg.launchArgs = this.ctrlLaunchArgs?.value || '';
      } else {
        cfg.tolerateMissing = this.ctrlTolerate.value;
        cfg.arm64Native = Boolean(this.ctrlArm64?.checked);
      }
      this.applyDeviceConfigPatch(plat, cfg, { launchOnly });
    };

    for (const el of [this.ctrlScreen, this.ctrlOrientation, this.ctrlDark, this.ctrlFont, this.ctrlLocale, this.ctrlConnectivity, this.ctrlBattery, this.ctrlCharging]) {
      el?.addEventListener('change', () => onControlChange(false));
    }
    this.ctrlFont?.addEventListener('input', () => {
      if (this.ctrlFontOut) this.ctrlFontOut.textContent = `${Number(this.ctrlFont.value).toFixed(2)}×`;
    });
    this.ctrlBattery?.addEventListener('input', () => {
      if (this.ctrlBatteryOut) this.ctrlBatteryOut.textContent = `${this.ctrlBattery.value}%`;
    });
    for (const el of [this.ctrlTolerate, this.ctrlArm64, this.ctrlLaunchArgs]) {
      el?.addEventListener('change', () => onControlChange(true));
    }
    this.ctrlLayoutBounds?.addEventListener('change', () => {
      this.setLayoutBoundsEnabled(this.activePlatform, this.ctrlLayoutBounds.checked);
    });
    this.ctrlSafeArea?.addEventListener('change', () => {
      this.deviceConfig[this.activePlatform].safeArea = this.ctrlSafeArea.checked;
      this.stages[this.activePlatform].setSafeAreaVisible(this.ctrlSafeArea.checked);
    });
    this.ctrlCoi?.addEventListener('change', async () => {
      const want = this.ctrlCoi.checked;
      this.ctrlCoi.disabled = true;
      try {
        const res = await setCoopIsolation(want);
        if (!res.ok) {
          this.ctrlCoi.checked = !want;
          this.toast(res.reason || 'Could not toggle COOP/COEP isolation', 'error');
        }
      } finally {
        this.ctrlCoi.disabled = false;
      }
    });
    this.ctrlRelaunchBtn?.addEventListener('click', () => this.relaunchPlatform(this.activePlatform));

    this.stopAllBtn?.addEventListener('click', () => {
      this.stopSession('android');
      this.stopSession('ios');
    });

    // Quick device actions
    this.actScreenshotBtn?.addEventListener('click', () => this.captureScreenshot(this.activePlatform));
    this.actBackBtn?.addEventListener('click', () => this.dispatchInput(this.activePlatform, { type: 'back' }));
    this.actHomeBtn?.addEventListener('click', () => this.dispatchInput(this.activePlatform, { type: 'home' }));
    this.actRefreshBtn?.addEventListener('click', () => this.dispatchInput(this.activePlatform, { type: 'requestFrame' }));
    this.actRelaunchBtn?.addEventListener('click', () => this.relaunchPlatform(this.activePlatform));
    this.actMemWarnBtn?.addEventListener('click', () => this.triggerMemoryWarning(this.activePlatform));

    // Bulk text input send (uses unified `{ type: 'text', text }` + Enter, avoiding per-char WS storms)
    this.keySendForm?.addEventListener('submit', (e) => {
      e.preventDefault();
      const text = this.keySendInput.value;
      if (!text) return;
      this.keySendInput.value = '';
      this.dispatchInput(this.activePlatform, { type: 'text', text });
      this.dispatchInput(this.activePlatform, { type: 'key', action: 'down', key: 'Enter', code: 'Enter' });
      this.addLog(this.activePlatform, 'info', `Sent text (${text.length} chars)`);
    });

    // Deep link / Open URL
    this.deeplinkForm?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const url = (this.deeplinkInput?.value || '').trim();
      if (!url) return;
      await this.openDeepLink(this.activePlatform, url);
    });

    // Inspector tabs
    for (const tab of this.inspTabs) {
      tab.addEventListener('click', () => this.setInspectorTab(tab.dataset.inspTab || 'console'));
    }

    // Console controls + reading hold (don't clobber selection while user selects text)
    this.logPlatformFilter?.addEventListener('change', () => this._scheduleLogRender(true));
    this.logLevelFilter?.addEventListener('change', () => this._scheduleLogRender(true));
    this.logSearchInput?.addEventListener('input', () => this._scheduleLogRender(true));
    this.logViewerEl?.addEventListener('pointerdown', () => { this._logHolding = true; });
    window.addEventListener('pointerup', () => {
      if (!this._logHolding) return;
      this._logHolding = false;
      this._scheduleLogRender(false);
    });
    this.logClearBtn?.addEventListener('click', () => {
      this.logs = [];
      this._scheduleLogRender(true);
    });
    this.logCopyBtn?.addEventListener('click', async () => {
      const text = this._formatLogsText(this._getFilteredLogs());
      const ok = await copyToClipboard(text || '(empty)');
      this.toast(ok ? 'Logs copied to clipboard' : 'Copy failed', ok ? 'ok' : 'error');
    });
    this.logSaveBtn?.addEventListener('click', () => {
      const text = this._formatLogsText(this._getFilteredLogs());
      downloadText(`mobile-lab-console-${Date.now()}.txt`, `${text}\n`);
      this.toast('Saved console log (.txt)', 'ok');
    });

    // Network inspector controls
    this.netStatusFilter?.addEventListener('change', () => this._scheduleNetRender());
    this.netSearchInput?.addEventListener('input', () => this._scheduleNetRender());
    this.netRefreshBtn?.addEventListener('click', () => this.refreshNetworkLog(this.activePlatform));
    this.netHarBtn?.addEventListener('click', () => {
      const appName = this.sessions[this.activePlatform]?.appName || 'mobile-lab';
      const har = buildHarDocument(this.networkEntries, appName);
      downloadText(`mobile-lab-network-${Date.now()}.har`, JSON.stringify(har, null, 2), 'application/json');
      this.toast(`Exported ${this.networkEntries.length} requests as HAR 1.2`, 'ok');
    });
    this.netClearBtn?.addEventListener('click', () => {
      this.networkEntries = [];
      this._scheduleNetRender();
    });
    this.netDetailClose?.addEventListener('click', () => { this.netDetailBackdrop.hidden = true; });
    this.netDetailBackdrop?.addEventListener('click', (e) => {
      if (e.target === this.netDetailBackdrop) this.netDetailBackdrop.hidden = true;
    });

    // Diagnostics controls
    this.diagRefreshBtn?.addEventListener('click', () => this.refreshDiagnostics(this.activePlatform));
    this.diagCopyBtn?.addEventListener('click', async () => {
      const text = this.diagnosticsText[this.activePlatform] || (await this.refreshDiagnostics(this.activePlatform, { silent: true }));
      const ok = await copyToClipboard(text || 'No diagnostics available.');
      this.toast(ok ? 'Diagnostics copied' : 'Copy failed', ok ? 'ok' : 'error');
    });
    this.diagAnonBtn?.addEventListener('click', async () => {
      const raw = this.diagnosticsText[this.activePlatform] || (await this.refreshDiagnostics(this.activePlatform, { silent: true }));
      const s = this.sessions[this.activePlatform];
      const anon = anonymizeDiagnosticsText(raw || '', { appName: s.appName, packageId: s.packageId });
      const ok = await copyToClipboard(anon || 'No diagnostics available.');
      this.toast(ok ? 'Anonymized diagnostics copied' : 'Copy failed', ok ? 'ok' : 'error');
    });
    this.diagDownloadBtn?.addEventListener('click', async () => {
      const text = this.diagnosticsText[this.activePlatform] || (await this.refreshDiagnostics(this.activePlatform, { silent: true }));
      downloadText(`mobile-lab-diagnostics-${this.activePlatform}-${Date.now()}.txt`, `${text || ''}\n`);
    });

    // Layout inspector controls
    this.layoutCaptureBtn?.addEventListener('click', () => this.captureLayoutInspector(this.activePlatform));
    this.layoutSearchInput?.addEventListener('input', () => this.renderLayoutInspector(this.activePlatform));
    this.layoutCopyBtn?.addEventListener('click', async () => {
      const els = this.layoutElements[this.activePlatform] || [];
      const ok = await copyToClipboard(JSON.stringify(els, null, 2));
      this.toast(ok ? `Copied ${els.length} layout elements (JSON)` : 'Copy failed', ok ? 'ok' : 'error');
    });

    // Global keyboard shortcuts matching apk-web & ios-browser-lab (Alt+H = Home, Alt+← = Back)
    document.addEventListener('keydown', (ev) => {
      if (ev.defaultPrevented || ev.repeat) return;
      if (!this.netDetailBackdrop?.hidden && ev.key === 'Escape') {
        ev.preventDefault();
        this.netDetailBackdrop.hidden = true;
        return;
      }
      if (!this.curlModal?.backdrop?.hidden) return;
      const typing = Boolean(ev.target?.closest?.('input,textarea,select,[contenteditable]'));
      if (typing) return;

      if (ev.altKey && !ev.ctrlKey && !ev.metaKey && ev.code === 'KeyH') {
        if (this.sessions[this.activePlatform]?.running) {
          ev.preventDefault();
          this.dispatchInput(this.activePlatform, { type: 'home' });
        }
        return;
      }
      if (ev.altKey && !ev.ctrlKey && !ev.metaKey && ev.key === 'ArrowLeft') {
        if (this.sessions[this.activePlatform]?.running) {
          ev.preventDefault();
          this.dispatchInput(this.activePlatform, { type: 'back' });
        }
      }
    });
  }

  async bootstrap() {
    this._refreshCoopUi();

    const isKnownStaticCdn = /(^|\.)(github\.io|pages\.dev|netlify\.app|vercel\.app)$/i.test(
      window.location.hostname || ''
    );
    let sameOriginHealth = null;
    if (!isKnownStaticCdn && (window.location.protocol === 'http:' || window.location.protocol === 'https:')) {
      this.addLog('system', 'info', 'Probing execution engine (api/health)…');
      sameOriginHealth = await probeHealth('');
    }
    if (sameOriginHealth) {
      this.isSameOriginNative = true;
      await this._enterNativeMode('', sameOriginHealth);
    } else {
      let savedUrl = '';
      try { savedUrl = localStorage.getItem(STORAGE_NATIVE_URL) || ''; } catch { savedUrl = ''; }
      if (savedUrl) {
        // Respect Chrome Local Network Access permission: do not auto-probe loopback from HTTPS if it would prompt
        let canAutoProbe = true;
        if (isLoopbackUrl(savedUrl)) {
          const lna = await localNetworkAccess();
          if (lna === 'prompt' || lna === 'denied') canAutoProbe = false;
        }
        if (canAutoProbe) {
          const customHealth = await probeHealth(savedUrl, 1200);
          if (customHealth) {
            this.isSameOriginNative = false;
            await this._enterNativeMode(savedUrl, customHealth);
            return;
          }
        }
      }
      await this._enterBrowserMode();
    }

    // URL deep-link query params (?view=, ?session=, ?demo=)
    const params = new URLSearchParams(window.location.search);
    const reqView = params.get('view');
    if (reqView === 'android' || reqView === 'ios' || reqView === 'split') {
      this.setViewMode(reqView);
    }

    const reqSession = params.get('session');
    if (reqSession && this.mode === 'native') {
      const existing = await fetchNativeSession(this.apiBase, reqSession);
      if (existing) {
        await this.attachNativeSession(existing);
        return;
      }
    }

    const reqDemo = params.get('demo');
    if (reqDemo) {
      await this.launchDemoById(reqDemo);
      return;
    }

    // Auto-attach to any pre-booted CLI session
    if (this.mode === 'native') {
      const activeList = await listNativeSessions(this.apiBase);
      if (activeList.length > 0) {
        const seenPlatforms = new Set();
        for (const s of activeList) {
          const p = s.platform === 'ios' ? 'ios' : 'android';
          if (seenPlatforms.has(p)) continue;
          seenPlatforms.add(p);
          await this.attachNativeSession(s);
        }
        if (seenPlatforms.size > 1 && !reqView) {
          this.setViewMode('split');
        }
      }
    }
  }

  async _refreshCoopUi() {
    if (!this.ctrlCoi || !this.ctrlCoiRow) return;
    const state = await getCoopIsolationState();
    this.ctrlCoi.checked = state.isolated || state.swActive;
    if (state.isolated && !state.swActive) {
      this.ctrlCoi.disabled = true;
      if (this.ctrlCoiNote) {
        this.ctrlCoiNote.hidden = false;
        this.ctrlCoiNote.textContent = 'COOP/COEP active from server headers (SharedArrayBuffer unlocked).';
      }
    } else if (!state.canUseSw) {
      this.ctrlCoi.disabled = true;
      if (this.ctrlCoiNote) {
        this.ctrlCoiNote.hidden = false;
        this.ctrlCoiNote.textContent = 'Requires HTTPS or localhost.';
      }
    } else {
      this.ctrlCoi.disabled = false;
      if (this.ctrlCoiNote) {
        this.ctrlCoiNote.hidden = false;
        this.ctrlCoiNote.textContent = state.isolated
          ? 'Active via coi-sw.js (SharedArrayBuffer unlocked).'
          : 'Off — turn on to enable coi-sw.js & parallel threads on static hosts.';
      }
    }
  }

  async _enterNativeMode(baseUrl, health) {
    this.mode = 'native';
    this.apiBase = normalizeBaseUrl(baseUrl);
    this.health = health;

    document.body.dataset.execMode = 'native';
    this.modeBadgeBtn.className = 'mode-pill mode-native';
    this.modeBadgeLabel.textContent = 'NATIVE HOST TURBO';
    this.modeBadgeMeta.textContent = formatHostSummary(health);
    this.browserBanner.hidden = true;
    this.hudHostEl.textContent = formatHostSummary(health);

    this.curlModal.setConnectionState({
      connected: true,
      url: this.apiBase || getAppBaseUrl({ allowFileFallback: true }),
      health,
      isSameOrigin: this.isSameOriginNative,
    });

    this.addLog('system', 'info', `Connected to NATIVE HOST TURBO (${formatHostSummary(health)})`, 'native');

    try {
      this.demos = await fetchNativeDemos(this.apiBase);
    } catch (err) {
      this.addLog('system', 'warn', `Could not fetch /api/demos: ${err.message}`);
      this.demos = await fetchStaticDemos();
    }
    this.renderDemoShelf();
    this.syncHud();
  }

  async _enterBrowserMode() {
    this.mode = 'browser';
    this.apiBase = '';
    this.health = null;

    document.body.dataset.execMode = 'browser';
    this.modeBadgeBtn.className = 'mode-pill mode-browser';
    this.modeBadgeLabel.textContent = 'Browser Mode — Unlock Native Speed';
    this.modeBadgeMeta.textContent = '';
    this.browserBanner.hidden = false;
    this.hudHostEl.textContent = `Browser Sandbox (${navigator.hardwareConcurrency || '?'} logical cores)`;

    this.curlModal.setConnectionState({
      connected: false,
      url: 'http://127.0.0.1:8787',
      health: null,
      isSameOrigin: false,
    });

    this.addLog(
      'system',
      'info',
      'Static Browser Mode active. Run the one-line curl launcher to unlock Native Host Turbo.',
      'web'
    );

    this.demos = await fetchStaticDemos();
    this.renderDemoShelf();
    this.syncHud();
  }

  async connectToCustomNativeUrl(rawUrl) {
    const clean = normalizeBaseUrl(rawUrl);
    const health = await probeHealth(clean, 2600);
    if (!health) {
      this.curlModal.setFeedback(
        `Could not reach ${clean}/api/health. Make sure the local curl engine is running.`,
        'error'
      );
      return;
    }
    try { localStorage.setItem(STORAGE_NATIVE_URL, clean); } catch {}
    this.isSameOriginNative = false;
    await this.stopSession('android');
    await this.stopSession('ios');
    await this._enterNativeMode(clean, health);
    this.toast(`Connected to Native Host Turbo at ${clean}`, 'ok');
  }

  async disconnectCustomNativeUrl() {
    try { localStorage.removeItem(STORAGE_NATIVE_URL); } catch {}
    await this.stopSession('android');
    await this.stopSession('ios');
    await this._enterBrowserMode();
    this.toast('Switched back to Browser Mode');
  }

  setViewMode(mode) {
    this.viewMode = mode;
    document.body.dataset.viewMode = mode === 'split' ? 'split' : 'single';

    for (const [m, btn] of Object.entries(this.viewBtns)) {
      const active = m === mode;
      btn?.classList.toggle('is-active', active);
      btn?.setAttribute('aria-selected', String(active));
    }

    if (mode === 'split') {
      this.slotEls.android.hidden = false;
      this.slotEls.ios.hidden = false;
    } else if (mode === 'ios') {
      this.slotEls.android.hidden = true;
      this.slotEls.ios.hidden = false;
      this.focusPlatform('ios');
    } else {
      this.slotEls.android.hidden = false;
      this.slotEls.ios.hidden = true;
      this.focusPlatform('android');
    }
  }

  focusPlatform(platform) {
    if (platform !== 'android' && platform !== 'ios') return;
    this.activePlatform = platform;
    document.body.dataset.activePlatform = platform;
    this.stages.android.setFocused(platform === 'android');
    this.stages.ios.setFocused(platform === 'ios');

    if (this.viewMode !== 'split' && this.viewMode !== platform) {
      this.setViewMode(platform);
    }
    this._syncDeviceControlsUi();
    this.syncHud();
    this.renderSessionsList(true);
    if (this.activeInspectorTab === 'layout') this.renderLayoutInspector(platform);
    if (this.activeInspectorTab === 'diagnostics' && this.diagnosticsText[platform]) {
      this.diagViewerEl.textContent = this.diagnosticsText[platform];
    }
  }

  _syncDeviceControlsUi() {
    const plat = this.activePlatform;
    const cfg = this.deviceConfig[plat];
    const presets = presetsForPlatform(plat);
    const dims = resolveDeviceDimensions(plat, cfg.device, cfg.orientation);

    if (this.ctrlScreen) {
      this.ctrlScreen.innerHTML = '';
      for (const p of presets) {
        const opt = document.createElement('option');
        opt.value = p.id;
        opt.textContent = p.label;
        this.ctrlScreen.appendChild(opt);
      }
      this.ctrlScreen.value = dims.id;
    }
    if (this.ctrlOrientation) this.ctrlOrientation.value = cfg.orientation;
    if (this.ctrlDark) this.ctrlDark.checked = plat === 'ios' ? Boolean(cfg.dark) : Boolean(cfg.darkTheme);
    if (this.ctrlFont) this.ctrlFont.value = String(cfg.fontScale ?? 1);
    if (this.ctrlFontOut) this.ctrlFontOut.textContent = `${Number(cfg.fontScale ?? 1).toFixed(2)}×`;
    if (this.ctrlLocale) this.ctrlLocale.value = cfg.locale || 'en-US';
    if (this.ctrlConnectivity) this.ctrlConnectivity.value = cfg.connectivity || 'online';
    if (this.ctrlBattery) this.ctrlBattery.value = String(cfg.battery ?? 90);
    if (this.ctrlBatteryOut) this.ctrlBatteryOut.textContent = `${cfg.battery ?? 90}%`;
    if (this.ctrlCharging) this.ctrlCharging.checked = cfg.charging !== false;
    if (this.ctrlTolerate) {
      this.ctrlTolerate.value = plat === 'ios'
        ? (cfg.tolerate === 'report' ? 'primitives' : 'off')
        : (cfg.tolerateMissing || 'off');
    }
    if (this.ctrlArm64Row) this.ctrlArm64Row.hidden = plat !== 'android';
    if (this.ctrlArm64) this.ctrlArm64.checked = Boolean(cfg.arm64Native);
    if (this.ctrlArgsRow) this.ctrlArgsRow.hidden = plat !== 'ios';
    if (this.ctrlLaunchArgs) this.ctrlLaunchArgs.value = cfg.launchArgs || '';
    if (this.ctrlLayoutBounds) this.ctrlLayoutBounds.checked = Boolean(cfg.layoutBounds);
    if (this.ctrlSafeArea) this.ctrlSafeArea.checked = Boolean(cfg.safeArea);
    if (this.ctrlSummaryChip) {
      this.ctrlSummaryChip.textContent = `${dims.width}×${dims.height} · ${cfg.orientation}`;
    }
  }

  _buildEngineConfig(platform, extra = {}) {
    const cfg = this.deviceConfig[platform];
    const dims = resolveDeviceDimensions(platform, cfg.device, cfg.orientation);
    const [lang, region] = String(cfg.locale || 'en-US').split(/[-_]/);
    if (platform === 'ios') {
      const dynamicType = Math.max(0, Math.min(11, Math.round(3 + (Number(cfg.fontScale || 1) - 1) * 8)));
      return {
        device: dims.id,
        width: dims.width,
        height: dims.height,
        scale: dims.scale,
        orientation: cfg.orientation,
        dark: Boolean(cfg.dark),
        dynamicType,
        locale: lang || 'en',
        region: region || 'US',
        connectivity: cfg.connectivity || 'online',
        battery: cfg.battery ?? 90,
        charging: cfg.charging !== false,
        tolerate: cfg.tolerate || 'off',
        launchArgs: extra.launchArgs ?? cfg.launchArgs ?? '',
        ...extra,
      };
    }
    return {
      device: dims.id === 'standard' ? '390x844dp' : dims.id,
      width: dims.width,
      height: dims.height,
      scale: dims.scale,
      orientation: cfg.orientation,
      darkTheme: Boolean(cfg.darkTheme),
      theme: cfg.darkTheme ? 'dark' : 'light',
      fontScale: Number(cfg.fontScale || 1),
      locale: cfg.locale || 'en-US',
      connectivity: cfg.connectivity || 'online',
      battery: cfg.battery ?? 90,
      charging: cfg.charging !== false,
      tolerateMissing: cfg.tolerateMissing || 'off',
      arm64Native: Boolean(cfg.arm64Native),
      ...extra,
    };
  }

  async applyDeviceConfigPatch(platform, patch, { launchOnly = false } = {}) {
    const cfg = this.deviceConfig[platform];
    Object.assign(cfg, patch || {});
    const dims = resolveDeviceDimensions(platform, cfg.device, cfg.orientation);
    this.stages[platform].setDimensions(dims);
    this._syncDeviceControlsUi();

    const sess = this.sessions[platform];
    if (!sess || !sess.running) return;

    if (launchOnly) {
      if (this.ctrlRelaunchBar) this.ctrlRelaunchBar.hidden = false;
      return;
    }

    const engineCfg = this._buildEngineConfig(platform);
    try {
      if (sess.mode === 'native' && sess.sessionId) {
        if (sess.wsClient?.connected) {
          sess.wsClient.send({ type: 'setDevice', config: engineCfg });
        } else {
          await patchNativeConfig(this.apiBase, sess.sessionId, engineCfg);
        }
      } else if (sess.mode === 'browser' && sess.browserAdapter) {
        if (typeof sess.browserAdapter.configure === 'function') {
          await sess.browserAdapter.configure(engineCfg);
        } else if (typeof sess.browserAdapter.setDevice === 'function') {
          await sess.browserAdapter.setDevice(engineCfg);
        } else if (typeof sess.browserAdapter.resize === 'function') {
          sess.browserAdapter.resize(dims.width, dims.height, dims.scale);
        }
      }
      if (cfg.layoutBounds) {
        setTimeout(() => this.captureLayoutInspector(platform, { quiet: true }), 250);
      }
    } catch (err) {
      this.addLog(platform, 'warn', `Live config update skipped: ${err.message}`);
    }
  }

  async toggleLayoutBounds(platform) {
    const next = !this.deviceConfig[platform].layoutBounds;
    await this.setLayoutBoundsEnabled(platform, next);
  }

  async setLayoutBoundsEnabled(platform, enabled) {
    this.deviceConfig[platform].layoutBounds = Boolean(enabled);
    if (platform === this.activePlatform && this.ctrlLayoutBounds) {
      this.ctrlLayoutBounds.checked = Boolean(enabled);
    }
    this.stages[platform].setLayoutBoundsVisible(enabled);
    if (enabled && this.sessions[platform]?.running) {
      await this.captureLayoutInspector(platform, { quiet: true });
    }
  }

  renderDemoShelf() {
    if (!this.demoShelfEl) return;
    const filtered = this.demos.filter(
      (d) => this.demoFilter === 'all' || d.platform === this.demoFilter
    );

    if (!filtered.length) {
      this.demoShelfEl.innerHTML = `<div class="demo-empty">No demos available for this filter. Drop an .apk or .ipa above!</div>`;
      return;
    }

    this.demoShelfEl.innerHTML = '';
    for (const demo of filtered) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `demo-item ${demo.platform}`;
      btn.dataset.demoId = demo.id;
      btn.dataset.testid = `demo-${demo.id}`;
      btn.innerHTML = `
        <span class="demo-icon">${demo.platform === 'ios' ? IOS_MINI_SVG : ANDROID_MINI_SVG}</span>
        <span class="demo-info">
          <span class="demo-name"></span>
          <span class="demo-desc"></span>
        </span>
        <span class="demo-meta-col">
          <span class="demo-size">${formatBytes(demo.sizeBytes)}</span>
          <span class="demo-launch-tag">Run</span>
        </span>
      `;
      btn.querySelector('.demo-name').textContent = demo.name;
      btn.querySelector('.demo-desc').textContent = demo.description;
      btn.addEventListener('click', () => this.launchDemo(demo));
      this.demoShelfEl.appendChild(btn);
    }
  }

  async launchFirstDemoForPlatform(platform) {
    const demo = this.demos.find((d) => d.platform === platform);
    if (!demo) {
      this.toast(`No ${platform.toUpperCase()} demo found — drop a file instead`, 'error');
      return;
    }
    await this.launchDemo(demo);
  }

  async launchDemoById(id) {
    const q = String(id || '').trim().toLowerCase();
    if (!q) return;
    if (q === 'android' || q === 'ios') {
      await this.launchFirstDemoForPlatform(q);
      return;
    }
    const demo = this.demos.find(
      (d) =>
        d.id.toLowerCase() === q ||
        (d.demoId && d.demoId.toLowerCase() === q) ||
        (d.fileName && d.fileName.toLowerCase() === q)
    );
    if (demo) {
      await this.launchDemo(demo);
    }
  }

  async launchDemo(demo) {
    const platform = demo.platform === 'ios' ? 'ios' : 'android';
    this.focusPlatform(platform);
    const defaultArgs = EXAMPLE_LAUNCH_ARGS[demo.id] || EXAMPLE_LAUNCH_ARGS[demo.fileName?.replace(/\.ipa$/i, '')] || '';
    const spec = { kind: 'demo', demo, launchArgs: defaultArgs };
    this.lastLaunchSpec[platform] = spec;

    if (this.mode === 'native') {
      await this._launchNative({
        platform,
        demoId: demo.demoId || demo.id,
        displayName: demo.name,
        launchArgs: defaultArgs,
      });
    } else {
      await this._launchBrowser({
        platform,
        demoUrl: demo.url,
        fileName: demo.fileName || demo.name,
        displayName: demo.name,
        launchArgs: defaultArgs,
      });
    }
  }

  async launchUploadedFile(file) {
    const platform = await detectPlatform(file, file.name);
    this.focusPlatform(platform);
    this.addLog(platform, 'info', `Detected ${platform.toUpperCase()} package: ${file.name} (${formatBytes(file.size)})`);
    this.lastLaunchSpec[platform] = { kind: 'file', file, fileName: file.name };

    if (this.mode === 'native') {
      await this._launchNative({
        platform,
        file,
        fileName: file.name,
        displayName: file.name,
      });
    } else {
      await this._launchBrowser({
        platform,
        file,
        fileName: file.name,
        displayName: file.name,
      });
    }
  }

  async launchUploadedBytes(bytes, fileName, explicitPlatform = null) {
    const platform = explicitPlatform || (await detectPlatform(bytes, fileName));
    this.focusPlatform(platform);
    this.lastLaunchSpec[platform] = { kind: 'bytes', bytes, fileName, platform };

    if (this.mode === 'native') {
      await this._launchNative({
        platform,
        bytes,
        fileName,
        displayName: fileName,
      });
    } else {
      await this._launchBrowser({
        platform,
        bytes,
        fileName,
        displayName: fileName,
      });
    }
  }

  async relaunchPlatform(platform) {
    if (this.ctrlRelaunchBar) this.ctrlRelaunchBar.hidden = true;
    const sess = this.sessions[platform];
    // Try native in-place relaunch if session is still alive and no new file spec needed
    if (sess?.running && sess.mode === 'native' && sess.sessionId && !this.lastLaunchSpec[platform]) {
      try {
        await relaunchNativeSession(this.apiBase, sess.sessionId, {
          config: this._buildEngineConfig(platform),
        });
        this.toast(`Relaunched ${sess.appName}`, 'ok');
        return;
      } catch {
        // Fall through to full spec relaunch
      }
    }
    const spec = this.lastLaunchSpec[platform];
    if (!spec) {
      this.toast('No previous app to relaunch', 'error');
      return;
    }
    if (spec.kind === 'demo') await this.launchDemo(spec.demo);
    else if (spec.kind === 'file') await this.launchUploadedFile(spec.file);
    else if (spec.kind === 'bytes') await this.launchUploadedBytes(spec.bytes, spec.fileName, spec.platform);
  }

  cancelBoot(platform) {
    this.launchGen[platform] += 1;
    if (this.launchAbort[platform]) {
      try { this.launchAbort[platform].abort(); } catch {}
      this.launchAbort[platform] = null;
    }
    this.stopSession(platform);
    this.addLog(platform, 'info', 'Launch cancelled by user');
  }

  async _launchNative({ platform, demoId, file, bytes, fileName, displayName, launchArgs }) {
    const gen = ++this.launchGen[platform];
    if (this.launchAbort[platform]) {
      try { this.launchAbort[platform].abort(); } catch {}
    }
    const abortCtrl = new AbortController();
    this.launchAbort[platform] = abortCtrl;

    await this.stopSession(platform, { preserveGen: true });
    if (gen !== this.launchGen[platform]) return;

    if (this.ctrlRelaunchBar) this.ctrlRelaunchBar.hidden = true;
    const stage = this.stages[platform];
    const engineCfg = this._buildEngineConfig(platform, launchArgs ? { launchArgs } : {});
    stage.setDimensions(resolveDeviceDimensions(platform, this.deviceConfig[platform].device, this.deviceConfig[platform].orientation));
    stage.setBooting(`Booting ${displayName}…`, 'Native Host Turbo');

    const t0 = performance.now();
    try {
      const created = await createNativeSession(this.apiBase, {
        demoId,
        file,
        bytes,
        fileName,
        platform,
        width: engineCfg.width,
        height: engineCfg.height,
        scale: engineCfg.scale,
        config: engineCfg,
        signal: abortCtrl.signal,
      });

      // Stale launch guard: if superseded or cancelled while awaiting POST /api/sessions, terminate orphaned session!
      if (gen !== this.launchGen[platform]) {
        if (created?.sessionId) stopNativeSession(this.apiBase, created.sessionId);
        return;
      }
      this.launchAbort[platform] = null;

      const resolvedPlat = created.platform === 'ios' || created.platform === 'android' ? created.platform : platform;
      if (resolvedPlat !== platform) {
        stage.resetToEmpty();
        this.lastLaunchSpec[resolvedPlat] = this.lastLaunchSpec[platform];
      }

      const bootMs = Number.isFinite(Number(created.bootMs))
        ? Number(created.bootMs)
        : Math.round(performance.now() - t0);

      await this._bindNativeSession(resolvedPlat, {
        ...created,
        appName: created.appName || displayName,
        bootMs,
      });
    } catch (err) {
      if (err?.name === 'AbortError' || gen !== this.launchGen[platform]) return;
      this.launchAbort[platform] = null;
      const detail = err.details ? JSON.stringify(err.details, null, 2) : (err.stack || '');
      stage.resetToEmpty({ preserveError: true });
      stage.showError({
        title: `Could not launch ${displayName}`,
        message: err.message || String(err),
        detail,
        kind: 'error',
        allowRelaunch: Boolean(this.lastLaunchSpec[platform]),
      });
      this.addLog(platform, 'error', `Native launch failed: ${err.message}`);
      this.toast(`Launch failed: ${err.message}`, 'error');
    }
  }

  async attachNativeSession(sessionSummary) {
    if (!sessionSummary || !sessionSummary.sessionId) return;
    const plat = sessionSummary.platform === 'ios' ? 'ios' : 'android';
    await this.stopSession(plat, { keepRemote: true });
    await this._bindNativeSession(plat, sessionSummary);
  }

  async _bindNativeSession(resolvedPlat, info) {
    this.focusPlatform(resolvedPlat);
    const targetStage = this.stages[resolvedPlat];
    const targetSess = this.sessions[resolvedPlat];
    const bootMs = Number.isFinite(Number(info.bootMs)) ? Number(info.bootMs) : null;

    targetSess.running = true;
    targetSess.mode = 'native';
    targetSess.sessionId = info.sessionId;
    targetSess.appName = info.appName || info.fileName || resolvedPlat.toUpperCase();
    targetSess.packageId = info.packageId || '';
    targetSess.engineMode = info.engineMode || 'native';
    targetSess.bootMs = bootMs;
    targetSess.frameCount = Number(info.stats?.frameCount || 0);
    targetSess.fps = 0;
    targetSess.serverFps = null;
    targetSess.frameTimestamps = [];
    targetSess.lastFrameActivityAt = 0;

    const dims = resolveDeviceDimensions(
      resolvedPlat,
      this.deviceConfig[resolvedPlat].device,
      this.deviceConfig[resolvedPlat].orientation
    );

    targetStage.setRunning({
      appName: targetSess.appName,
      packageId: targetSess.packageId,
      width: info.width || dims.width,
      height: info.height || dims.height,
      orientation: this.deviceConfig[resolvedPlat].orientation,
      sessionId: info.sessionId,
      apiBase: this.apiBase,
      isBrowserDom: false,
    });

    const wsClient = new NativeSessionClient({
      baseUrl: this.apiBase,
      sessionId: info.sessionId,
      wsUrl: info.wsUrl,
      onFrame: (frame) => {
        this._recordFrameReceived(resolvedPlat, frame);
        targetStage.renderFrame(frame);
      },
      onStats: (stats) => {
        this._mergeStats(resolvedPlat, stats);
      },
      onLog: (entry) => {
        this.addLog(
          entry.platform || entry.source || resolvedPlat,
          entry.level || 'info',
          entry.message || entry.text || '',
          entry.tag || entry.subsystem || ''
        );
      },
      onState: (st) => this._handleSessionStateChange(resolvedPlat, st),
      onNetwork: (entry) => this.pushNetworkEntry(resolvedPlat, entry),
      onNetworkLog: (list) => {
        if (Array.isArray(list)) {
          for (const item of list) this.pushNetworkEntry(resolvedPlat, item);
        }
      },
      onDiagnostics: (diag) => {
        const text = typeof diag === 'string' ? diag : (diag?.text || diag?.report || JSON.stringify(diag, null, 2));
        this.diagnosticsText[resolvedPlat] = text;
        if (resolvedPlat === this.activePlatform && this.diagViewerEl) {
          this.diagViewerEl.textContent = text;
        }
      },
      onLayoutBounds: (bounds) => {
        const els = targetStage.updateLayoutBoundsData(bounds);
        this.layoutElements[resolvedPlat] = els;
        if (resolvedPlat === this.activePlatform) this.renderLayoutInspector(resolvedPlat);
      },
      onTransport: (label) => {
        targetSess.transport = label;
        this.syncHud();
      },
      onError: (err) => {
        this.addLog(resolvedPlat, 'error', err.message || String(err));
      },
    });

    targetSess.wsClient = wsClient;
    wsClient.connect();

    this.addLog(
      resolvedPlat,
      'info',
      `Attached ${targetSess.appName}${targetSess.packageId ? ` (${targetSess.packageId})` : ''}${bootMs != null ? ` (${bootMs.toFixed(0)} ms boot)` : ''} [native]`,
      'boot'
    );
    this._updateSessionIndicators();
    this.syncHud();

    if (this.deviceConfig[resolvedPlat].layoutBounds) {
      setTimeout(() => this.captureLayoutInspector(resolvedPlat, { quiet: true }), 400);
    }
  }

  _handleSessionStateChange(platform, st) {
    if (!st || typeof st !== 'object') return;
    const sess = this.sessions[platform];
    const stage = this.stages[platform];
    const sInfo = st.session || st;
    const stateStr = String(st.state || sInfo.state || '').toLowerCase();

    if (sInfo.appName) {
      sess.appName = sInfo.appName;
      stage.appNameEl.textContent = sInfo.appName;
    }
    if (sInfo.packageId) sess.packageId = sInfo.packageId;
    if (st.bootMs != null && Number.isFinite(Number(st.bootMs))) {
      sess.bootMs = Number(st.bootMs);
    }
    if (st.text || st.phase || st.message) {
      stage.updateBootSub(st.text || st.message || st.phase);
    }
    if (st.orientation && st.width && st.height) {
      this.deviceConfig[platform].orientation = st.orientation;
      stage.setDimensions({ width: st.width, height: st.height, orientation: st.orientation });
      this._syncDeviceControlsUi();
    }
    if (stateStr === 'running' || st.ready) {
      stage.dismissBootOverlay();
    } else if (stateStr === 'exited' || (stateStr === 'stopped' && st.exit?.code === 0 && st.exit?.reason === 'exit')) {
      sess.running = false;
      const exitCode = st.exit?.code ?? st.exitCode ?? 0;
      const msg = st.exit?.message || st.message || `Process exited cleanly with status ${exitCode}. See Console for stdout/stderr.`;
      stage.showError({
        title: `Process exited (status ${exitCode})`,
        message: msg,
        kind: 'exited',
        allowRelaunch: Boolean(this.lastLaunchSpec[platform]),
      });
      this.addLog(platform, 'info', msg, 'exit');
      this._updateSessionIndicators();
    } else if (stateStr === 'crashed' || stateStr === 'error') {
      sess.running = false;
      const msg = st.error || st.exit?.message || st.message || 'App terminated unexpectedly.';
      const detail = st.detail || st.stack || (st.exit ? JSON.stringify(st.exit, null, 2) : '');
      stage.showError({
        title: stateStr === 'crashed' ? 'App crashed' : 'Runtime error',
        message: msg,
        detail,
        kind: 'error',
        allowRelaunch: Boolean(this.lastLaunchSpec[platform]),
      });
      this.addLog(platform, 'error', msg, stateStr);
      this._updateSessionIndicators();
    } else if (stateStr === 'stopped') {
      sess.running = false;
      stage.dismissBootOverlay();
      this._updateSessionIndicators();
    }
    this.syncHud();
  }

  async _launchBrowser({ platform, demoUrl, file, bytes, fileName, displayName, launchArgs }) {
    const gen = ++this.launchGen[platform];
    await this.stopSession(platform, { preserveGen: true });
    if (gen !== this.launchGen[platform]) return;

    if (this.ctrlRelaunchBar) this.ctrlRelaunchBar.hidden = true;
    const stage = this.stages[platform];
    const sess = this.sessions[platform];
    const engineCfg = this._buildEngineConfig(platform, launchArgs ? { launchArgs } : {});
    const dims = resolveDeviceDimensions(platform, this.deviceConfig[platform].device, this.deviceConfig[platform].orientation);

    stage.setDimensions(dims);
    stage.setBooting(`Loading ${displayName}…`, 'Browser WebAssembly Sandbox');

    const t0 = performance.now();
    try {
      const adapter = await mountBrowserEngine({
        platform,
        container: stage.browserHostEl,
        canvas: stage.canvasEl,
        width: dims.width,
        height: dims.height,
        scale: Math.min(2, window.devicePixelRatio || 2),
        config: engineCfg,
        onFrame: (frame) => {
          if (gen !== this.launchGen[platform]) return;
          if (!frame?.launchScreen) {
            sess.hasRealFrame = true;
            if (sess.bootMs == null) sess.bootMs = Math.round(performance.now() - t0);
          }
          this._recordFrameReceived(platform, frame);
          stage.renderFrame(frame);
        },
        onLog: (entry) => {
          if (gen !== this.launchGen[platform]) return;
          if (typeof entry === 'string') {
            this.addLog(platform, 'info', entry);
          } else if (entry) {
            this.addLog(platform, entry.level || 'info', entry.message || entry.text || '', entry.tag || entry.subsystem || '');
          }
        },
        onState: (st) => {
          if (gen !== this.launchGen[platform]) return;
          this._handleSessionStateChange(platform, st);
        },
        onStats: (stats) => {
          if (gen !== this.launchGen[platform]) return;
          this._mergeStats(platform, stats);
        },
        onNetwork: (entry) => {
          if (gen !== this.launchGen[platform]) return;
          this.pushNetworkEntry(platform, entry);
        },
        onDiagnostics: (diag) => {
          if (gen !== this.launchGen[platform]) return;
          const text = typeof diag === 'string' ? diag : (diag?.text || diag?.report || JSON.stringify(diag, null, 2));
          this.diagnosticsText[platform] = text;
        },
        onDownload: (p) => {
          if (gen !== this.launchGen[platform]) return;
          const done = Number(p?.received ?? p?.loaded ?? 0);
          if (p && p.total > 0) {
            const pct = Math.min(100, Math.round((done / p.total) * 100));
            stage.updateBootSub(`Downloading runtime (${pct}%)…`);
          }
        },
      });

      if (gen !== this.launchGen[platform]) {
        await adapter?.destroy?.();
        return;
      }

      sess.browserAdapter = adapter;
      sess.running = true;
      sess.mode = 'browser';
      sess.appName = displayName;
      sess.transport = 'Browser WASM';

      let loadResult = null;
      if (demoUrl) {
        if (typeof adapter.loadDemo === 'function') {
          loadResult = await adapter.loadDemo(demoUrl, fileName);
        } else {
          const res = await fetch(demoUrl);
          if (!res.ok) throw new Error(`HTTP ${res.status} loading demo ${demoUrl}`);
          const buf = new Uint8Array(await res.arrayBuffer());
          loadResult = await adapter.loadFile(buf, fileName);
        }
      } else if (file || bytes) {
        loadResult = await adapter.loadFile(bytes || file, fileName);
      }

      if (gen !== this.launchGen[platform]) {
        await adapter?.destroy?.();
        return;
      }

      const mountedDomInHost = stage.browserHostEl.childElementCount > 0;
      // For iOS browser mode, keep boot overlay visible until the first real (non-launchScreen) frame renders
      const waitForFirstFrame = platform === 'ios' && !mountedDomInHost && !sess.hasRealFrame;

      if (!waitForFirstFrame) {
        sess.bootMs = Number.isFinite(Number(loadResult?.bootMs))
          ? Number(loadResult.bootMs)
          : Math.round(performance.now() - t0);
      }
      if (loadResult?.appName) sess.appName = loadResult.appName;
      if (loadResult?.packageId) sess.packageId = loadResult.packageId;

      stage.setRunning({
        appName: sess.appName,
        packageId: sess.packageId,
        width: loadResult?.width || dims.width,
        height: loadResult?.height || dims.height,
        orientation: this.deviceConfig[platform].orientation,
        isBrowserDom: mountedDomInHost,
        keepBootOverlay: waitForFirstFrame,
      });

      this.addLog(
        platform,
        'info',
        `Loaded ${sess.appName} in Browser Mode${sess.bootMs != null ? ` (${sess.bootMs.toFixed(0)} ms)` : ' (compiling first frame…)'}`,
        'web'
      );
      this._updateSessionIndicators();
      this.syncHud();

      if (this.deviceConfig[platform].layoutBounds) {
        setTimeout(() => this.captureLayoutInspector(platform, { quiet: true }), 500);
      }
    } catch (err) {
      if (gen !== this.launchGen[platform]) return;
      stage.resetToEmpty({ preserveError: true });
      this.sessions[platform] = this._createEmptySessionState(platform);
      stage.showError({
        title: `Browser launch failed`,
        message: err.message || String(err),
        detail: err.stack || '',
        kind: 'error',
        allowRelaunch: Boolean(this.lastLaunchSpec[platform]),
      });
      this.addLog(platform, 'error', `Browser engine error: ${err.message}`);
      this.toast(`Browser launch failed: ${err.message}`, 'error');
      this._updateSessionIndicators();
      this.syncHud();
    }
  }

  async stopSession(platform, { keepRemote = false, preserveGen = false } = {}) {
    if (!preserveGen) {
      this.launchGen[platform] += 1;
    }
    if (this.launchAbort[platform] && !preserveGen) {
      try { this.launchAbort[platform].abort(); } catch {}
      this.launchAbort[platform] = null;
    }

    const sess = this.sessions[platform];
    if (!sess) return;

    if (sess.wsClient) {
      sess.wsClient.close();
      sess.wsClient = null;
    }
    if (sess.sessionId && sess.mode === 'native' && !keepRemote) {
      stopNativeSession(this.apiBase, sess.sessionId);
    }
    if (sess.browserAdapter) {
      try { await sess.browserAdapter.destroy?.(); } catch {}
      sess.browserAdapter = null;
    }

    this.sessions[platform] = this._createEmptySessionState(platform);
    this.stages[platform].resetToEmpty();
    this._updateSessionIndicators();
    this.syncHud();
  }

  dispatchInput(platform, ev) {
    const sess = this.sessions[platform];
    if (!sess || !sess.running) return;

    if (sess.mode === 'native' && sess.wsClient) {
      sess.wsClient.send(ev);
    } else if (sess.mode === 'browser' && sess.browserAdapter) {
      if (ev.type === 'back' && typeof sess.browserAdapter.back === 'function') {
        sess.browserAdapter.back();
      } else if (typeof sess.browserAdapter.sendInput === 'function') {
        sess.browserAdapter.sendInput(ev);
      }
    }
  }

  async openDeepLink(platform, url) {
    const sess = this.sessions[platform];
    if (!sess || !sess.running) {
      this.toast('Launch an app first to open a deep link', 'error');
      return;
    }
    try {
      if (sess.mode === 'native' && sess.sessionId) {
        if (platform === 'ios') {
          await sendNativeOpenUrl(this.apiBase, sess.sessionId, url);
        } else {
          await sendNativeIntent(this.apiBase, sess.sessionId, { data: url, action: 'android.intent.action.VIEW' });
        }
      } else if (sess.mode === 'browser' && sess.browserAdapter) {
        if (typeof sess.browserAdapter.openURL === 'function') {
          await sess.browserAdapter.openURL(url);
        } else if (typeof sess.browserAdapter.openIntent === 'function') {
          await sess.browserAdapter.openIntent({ data: url });
        } else {
          throw new Error('Deep link not supported by this browser adapter');
        }
      }
      this.addLog(platform, 'info', `Opened deep link: ${url}`, 'intent');
      this.toast(`Sent link to ${sess.appName}`, 'ok');
    } catch (err) {
      this.toast(`Deep link failed: ${err.message}`, 'error');
    }
  }

  async triggerMemoryWarning(platform) {
    const sess = this.sessions[platform];
    if (!sess || !sess.running) {
      this.toast('Launch an app first', 'error');
      return;
    }
    try {
      if (sess.mode === 'native' && sess.sessionId) {
        await sendNativeMemoryWarning(this.apiBase, sess.sessionId);
      } else if (typeof sess.browserAdapter?.memoryWarning === 'function') {
        await sess.browserAdapter.memoryWarning();
      } else {
        throw new Error('Memory warning not supported on this engine');
      }
      this.addLog(platform, 'info', 'Dispatched low-memory warning', 'device');
      this.toast('Sent memory warning', 'ok');
    } catch (err) {
      this.toast(err.message, 'error');
    }
  }

  async captureScreenshot(platform) {
    const sess = this.sessions[platform];
    if (!sess || !sess.running) {
      this.toast('Launch an app first to capture a screenshot', 'error');
      return;
    }
    try {
      const blob = await this.stages[platform].capturePngBlob(sess.browserAdapter);
      if (!blob) throw new Error('No frame available yet');
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const safeName = (sess.appName || platform).replace(/[^a-z0-9._-]+/gi, '-').toLowerCase();
      a.href = url;
      a.download = `mobile-lab-${platform}-${safeName}-${Date.now()}.png`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      this.toast(`Saved PNG screenshot (${platform.toUpperCase()})`, 'ok');
    } catch (err) {
      this.toast(`Screenshot failed: ${err.message}`, 'error');
    }
  }

  // ---- Inspector Tabs: Console, Network, Diagnostics, Layout ------------------------------------------

  setInspectorTab(tab) {
    this.activeInspectorTab = tab;
    for (const btn of this.inspTabs) {
      const active = btn.dataset.inspTab === tab;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', String(active));
    }
    for (const pane of this.inspPanes) {
      pane.hidden = pane.dataset.inspPane !== tab;
    }
    if (tab === 'console') this._scheduleLogRender(true);
    else if (tab === 'network') this._scheduleNetRender();
    else if (tab === 'diagnostics') this.refreshDiagnostics(this.activePlatform, { silent: true });
    else if (tab === 'layout') this.captureLayoutInspector(this.activePlatform, { quiet: true });
  }

  pushNetworkEntry(platform, raw) {
    if (!raw || typeof raw !== 'object') return;
    const entry = {
      id: raw.id ?? `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      platform: raw.platform || platform,
      method: String(raw.method || 'GET').toUpperCase(),
      url: String(raw.url || raw.host || ''),
      status: raw.status ?? null,
      error: raw.error || null,
      durationMs: raw.durationMs ?? raw.ms ?? null,
      responseBytes: raw.responseBytes ?? raw.size ?? null,
      contentType: raw.contentType || '',
      requestHeaders: raw.requestHeaders || [],
      responseHeaders: raw.responseHeaders || [],
      responseBody: raw.responseBody || '',
      timestampMs: raw.timestampMs || Date.now(),
    };
    const idx = this.networkEntries.findIndex((e) => e.id === entry.id && e.platform === entry.platform);
    if (idx >= 0) this.networkEntries[idx] = { ...this.networkEntries[idx], ...entry };
    else {
      this.networkEntries.push(entry);
      if (this.networkEntries.length > MAX_NET_ENTRIES) {
        this.networkEntries.splice(0, this.networkEntries.length - MAX_NET_ENTRIES);
      }
    }
    if (this.tabCountNetwork) this.tabCountNetwork.textContent = String(this.networkEntries.length);
    this._scheduleNetRender();
  }

  async refreshNetworkLog(platform) {
    const sess = this.sessions[platform];
    if (!sess || !sess.running) return;
    try {
      let data = null;
      if (sess.mode === 'native' && sess.sessionId) {
        data = await fetchNativeNetworkLog(this.apiBase, sess.sessionId);
      } else if (typeof sess.browserAdapter?.getNetworkLog === 'function') {
        data = await sess.browserAdapter.getNetworkLog();
      }
      const list = Array.isArray(data) ? data : (data?.entries || data?.network || []);
      for (const item of list) this.pushNetworkEntry(platform, item);
    } catch {
      // Endpoint optional
    }
  }

  _scheduleNetRender() {
    if (this.tabCountNetwork) this.tabCountNetwork.textContent = String(this.networkEntries.length);
    if (this.activeInspectorTab !== 'network') return;
    if (this._netRaf) return;
    this._netRaf = requestAnimationFrame(() => {
      this._netRaf = 0;
      this._renderNetworkList();
    });
  }

  _renderNetworkList() {
    if (!this.netViewerEl) return;
    const statusF = this.netStatusFilter?.value || 'all';
    const q = (this.netSearchInput?.value || '').trim().toLowerCase();

    const filtered = this.networkEntries.filter((e) => {
      if (statusF === '2xx' && !(e.status >= 200 && e.status < 300)) return false;
      if (statusF === '3xx' && !(e.status >= 300 && e.status < 400)) return false;
      if (statusF === '4xx' && !(e.status >= 400)) return false;
      if (statusF === 'error' && !e.error && !(e.status >= 400)) return false;
      if (q && !`${e.method} ${e.url}`.toLowerCase().includes(q)) return false;
      return true;
    });

    if (!filtered.length) {
      this.netViewerEl.innerHTML = `<div class="log-empty">${this.networkEntries.length ? 'No matching requests.' : 'App HTTP/HTTPS/WebSocket requests will appear here.'}</div>`;
      return;
    }

    const frag = document.createDocumentFragment();
    for (const e of filtered.slice(-200)) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'net-row';
      const statusCls = e.error || (e.status && e.status >= 400) ? 'err' : e.status && e.status >= 300 ? 'warn' : 'ok';
      const statusTxt = e.status ? String(e.status) : e.error ? 'ERR' : '…';
      let shortUrl = e.url;
      try {
        const u = new URL(e.url);
        shortUrl = `${u.host}${u.pathname}`;
      } catch {}
      btn.innerHTML = `<span class="net-method"></span><span class="net-url"></span><span class="net-status ${statusCls}"></span>`;
      btn.querySelector('.net-method').textContent = e.method;
      btn.querySelector('.net-url').textContent = shortUrl;
      btn.querySelector('.net-url').title = e.url;
      btn.querySelector('.net-status').textContent = statusTxt;
      btn.addEventListener('click', () => this._openNetworkDetailModal(e));
      frag.appendChild(btn);
    }
    this.netViewerEl.replaceChildren(frag);
  }

  _openNetworkDetailModal(entry) {
    if (!this.netDetailBackdrop || !this.netDetailTitle || !this.netDetailBody) return;
    this.netDetailTitle.textContent = `${entry.method} ${entry.url}`;
    const lines = [
      `URL:      ${entry.url}`,
      `Method:   ${entry.method}`,
      `Platform: ${entry.platform}`,
      `Status:   ${entry.status ?? (entry.error ? `Error: ${entry.error}` : 'pending')}`,
      `Duration: ${entry.durationMs != null ? `${Math.round(entry.durationMs)} ms` : '—'}`,
      `Size:     ${entry.responseBytes != null ? formatBytes(entry.responseBytes) : '—'}`,
      `Type:     ${entry.contentType || '—'}`,
    ];
    if (entry.requestHeaders?.length) {
      lines.push('', '== Request Headers ==');
      for (const [k, v] of entry.requestHeaders) lines.push(`${k}: ${v}`);
    }
    if (entry.responseHeaders?.length) {
      lines.push('', '== Response Headers ==');
      for (const [k, v] of entry.responseHeaders) lines.push(`${k}: ${v}`);
    }
    if (entry.responseBody) {
      lines.push('', '== Response Body ==', String(entry.responseBody).slice(0, 12000));
    }
    this.netDetailBody.textContent = lines.join('\n');
    this.netDetailBackdrop.hidden = false;
  }

  async refreshDiagnostics(platform, { silent = false } = {}) {
    const sess = this.sessions[platform];
    const lines = [
      `Mobile Browser Lab — Diagnostics (${platform.toUpperCase()})`,
      `Mode: ${this.mode} (${this.mode === 'native' ? formatHostSummary(this.health) : 'Browser Sandbox'})`,
      `App:  ${sess.appName || '(none)'}${sess.packageId ? ` (${sess.packageId})` : ''}`,
      `State: ${sess.running ? 'running' : 'idle'} | Engine: ${sess.engineMode || '—'} | Transport: ${sess.transport}`,
      `Boot: ${sess.bootMs != null ? `${Math.round(sess.bootMs)} ms` : '—'} | Frames: ${sess.frameCount} | FPS: ${Math.round(sess.fps)} | Last frame: ${sess.lastFrameMs != null ? `${sess.lastFrameMs} ms` : '—'}`,
    ];

    let engineDiag = '';
    try {
      if (sess.running && sess.mode === 'native' && sess.sessionId) {
        const res = await fetchNativeDiagnostics(this.apiBase, sess.sessionId);
        if (res) {
          engineDiag = typeof res === 'string' ? res : (res.text || res.report || res.diagnostics?.text || JSON.stringify(res, null, 2));
        }
      } else if (sess.running && sess.mode === 'browser' && sess.browserAdapter) {
        const fn = sess.browserAdapter.getDiagnostics || sess.browserAdapter.diagnostic;
        if (typeof fn === 'function') {
          const res = await fn.call(sess.browserAdapter);
          engineDiag = typeof res === 'string' ? res : (res?.text || res?.report || JSON.stringify(res, null, 2));
        }
      }
    } catch (err) {
      if (!silent) this.addLog(platform, 'warn', `Diagnostics query failed: ${err.message}`);
    }

    const recentLogs = this.logs
      .filter((l) => l.platform === platform || l.platform === 'system')
      .slice(-30)
      .map((l) => `[${l.ts}] [${l.level.toUpperCase()}] ${l.tag ? `[${l.tag}] ` : ''}${l.message}`);

    const full = [
      lines.join('\n'),
      engineDiag ? `\n== Engine Diagnostics ==\n${engineDiag}` : '',
      recentLogs.length ? `\n== Recent Console (${recentLogs.length} lines) ==\n${recentLogs.join('\n')}` : '',
    ]
      .filter(Boolean)
      .join('\n');

    this.diagnosticsText[platform] = full;
    if (platform === this.activePlatform && this.diagViewerEl) {
      this.diagViewerEl.textContent = full;
    }
    return full;
  }

  async captureLayoutInspector(platform, { quiet = false } = {}) {
    const sess = this.sessions[platform];
    if (!sess || !sess.running) {
      if (!quiet) this.toast('Launch an app first to inspect layout', 'error');
      return;
    }
    try {
      let raw = null;
      if (sess.mode === 'native' && sess.sessionId) {
        raw = await fetchNativeLayoutBounds(this.apiBase, sess.sessionId);
      } else if (sess.mode === 'browser' && sess.browserAdapter) {
        const fn = sess.browserAdapter.getLayoutBounds || sess.browserAdapter.layoutBounds;
        if (typeof fn === 'function') raw = await fn.call(sess.browserAdapter);
      }
      const els = this.stages[platform].updateLayoutBoundsData(raw);
      this.layoutElements[platform] = els;
      if (platform === this.activePlatform) this.renderLayoutInspector(platform);
    } catch (err) {
      if (!quiet) this.toast(`Layout capture failed: ${err.message}`, 'error');
    }
  }

  renderLayoutInspector(platform) {
    if (!this.layoutViewerEl) return;
    const all = this.layoutElements[platform] || [];
    const q = (this.layoutSearchInput?.value || '').trim().toLowerCase();
    const filtered = q
      ? all.filter((el) => `${el.name} ${el.kind} ${el.text} ${el.testTag}`.toLowerCase().includes(q))
      : all;

    if (this.layoutCountHint) {
      this.layoutCountHint.textContent = `${filtered.length}${q ? ` / ${all.length}` : ''} elements`;
    }
    if (!filtered.length) {
      this.layoutViewerEl.innerHTML = `<div class="log-empty">${all.length ? 'No matching layout elements.' : 'Click Capture while an app is running to inspect View / Compose / SwiftUI bounds.'}</div>`;
      return;
    }

    const frag = document.createDocumentFragment();
    for (const el of filtered.slice(0, 200)) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'layout-row';
      const w = Math.round(el.bounds.right - el.bounds.left);
      const h = Math.round(el.bounds.bottom - el.bounds.top);
      btn.innerHTML = `<span class="layout-kind"></span><span class="layout-label"></span><span class="layout-rect"></span>`;
      btn.querySelector('.layout-kind').textContent = el.kind.slice(0, 8);
      btn.querySelector('.layout-label').textContent = el.text ? `${el.name} "${el.text}"` : (el.testTag ? `${el.name} #${el.testTag}` : el.name);
      btn.querySelector('.layout-rect').textContent = `${Math.round(el.bounds.left)},${Math.round(el.bounds.top)} ${w}×${h}`;
      btn.addEventListener('mouseenter', () => {
        if (!this.deviceConfig[platform].layoutBounds) this.stages[platform].setLayoutBoundsVisible(true);
        this.stages[platform].highlightLayoutBound(el.key);
      });
      btn.addEventListener('mouseleave', () => {
        this.stages[platform].highlightLayoutBound(null);
      });
      btn.addEventListener('click', () => {
        this.stages[platform].setLayoutBoundsVisible(true);
        this.stages[platform].highlightLayoutBound(el.key);
      });
      frag.appendChild(btn);
    }
    this.layoutViewerEl.replaceChildren(frag);
  }

  // ---- Telemetry & Metrics ----------------------------------------------------------------------------

  _pruneFrameTimestamps(sess, now = performance.now()) {
    const cutoff = now - 1200;
    while (sess.frameTimestamps.length > 0 && sess.frameTimestamps[0] < cutoff) {
      sess.frameTimestamps.shift();
    }
  }

  _computeRecentClientFps(sess, now = performance.now()) {
    this._pruneFrameTimestamps(sess, now);
    const n = sess.frameTimestamps.length;
    if (n === 0) return 0;
    if (n === 1) return now - sess.frameTimestamps[0] <= 1000 ? 1 : 0;
    // Always enforce a >= 1.0s denominator so a 2-frame startup burst never spikes to 120 FPS
    const span = Math.max(1.0, (now - sess.frameTimestamps[0]) / 1000);
    return Math.min(120, (n - 1) / span);
  }

  _recordFrameReceived(platform, frame) {
    const sess = this.sessions[platform];
    if (!sess) return;
    const now = performance.now();
    if (frame && frame.formatName && sess.mode === 'native') {
      sess.transport = `WS MBLF (${frame.formatName})`;
    }
    if (frame && Number.isFinite(Number(frame.renderMs))) {
      sess.lastFrameMs = Number(frame.renderMs);
    }
    if (!frame?.unchangedSeq) {
      sess.frameCount += 1;
      sess.lastFrameActivityAt = now;
      sess.frameTimestamps.push(now);
      sess.fps = this._computeRecentClientFps(sess, now);
    }
    this.stages[platform].updateFpsChip(sess.fps, sess.lastFrameMs);
  }

  _mergeStats(platform, stats) {
    const sess = this.sessions[platform];
    if (!sess || !stats) return;
    const now = performance.now();
    this._pruneFrameTimestamps(sess, now);

    if (Number.isFinite(Number(stats.frameCount)) && Number(stats.frameCount) > sess.frameCount) {
      sess.frameCount = Number(stats.frameCount);
      sess.lastFrameActivityAt = now;
    }
    if (Number.isFinite(Number(stats.fps))) {
      sess.serverFps = Number(stats.fps);
      if (sess.mode === 'native') {
        // In native mode trust server observed FPS when idle (<2 recent frames) or when server reports 0
        sess.fps = sess.frameTimestamps.length < 2
          ? sess.serverFps
          : Math.min(sess.serverFps > 0 ? Math.max(sess.serverFps, this._computeRecentClientFps(sess, now)) : this._computeRecentClientFps(sess, now), 120);
      } else {
        sess.fps = sess.frameTimestamps.length >= 2
          ? this._computeRecentClientFps(sess, now)
          : sess.serverFps;
      }
    }
    if (Number.isFinite(Number(stats.bootMs)) && Number(stats.bootMs) > 0) sess.bootMs = Number(stats.bootMs);
    if (Number.isFinite(Number(stats.lastFrameMs))) sess.lastFrameMs = Number(stats.lastFrameMs);
    if (Number.isFinite(Number(stats.renderMs))) sess.lastFrameMs = Number(stats.renderMs);
    if (Number.isFinite(Number(stats.avgFrameMs))) sess.avgFrameMs = Number(stats.avgFrameMs);
    if (Number.isFinite(Number(stats.p95FrameMs))) sess.p95FrameMs = Number(stats.p95FrameMs);
    if (Number.isFinite(Number(stats.droppedFrames))) sess.droppedFrames = Number(stats.droppedFrames);
    if (Number.isFinite(Number(stats.compressionRatio))) sess.compressionRatio = Number(stats.compressionRatio);
    if (typeof stats.workerIsolated === 'boolean') sess.workerIsolated = stats.workerIsolated;
    if (Number.isFinite(Number(stats.rttMs))) sess.rttMs = Number(stats.rttMs);
    if (Number.isFinite(Number(stats.memBytes))) sess.memBytes = Number(stats.memBytes);
    if (stats.engineMode) sess.engineMode = stats.engineMode;

    this.stages[platform].updateFpsChip(sess.fps, sess.lastFrameMs);
    if (platform === this.activePlatform) {
      this.syncHud();
    }
  }

  _updateSessionIndicators() {
    this.dotAndroid.hidden = !this.sessions.android.running;
    this.dotIos.hidden = !this.sessions.ios.running;
    this.renderSessionsList(true);
  }

  renderSessionsList(force = false) {
    const active = [this.sessions.android, this.sessions.ios].filter((s) => s.running);
    this.sessionsCard.hidden = active.length === 0;
    if (!active.length) {
      this._lastSessionsRenderKey = '';
      return;
    }

    const key = active.map((s) => `${s.platform}:${s.appName}:${s.platform === this.activePlatform ? 1 : 0}`).join('|');
    if (force || key !== this._lastSessionsRenderKey) {
      this._lastSessionsRenderKey = key;
      this.sessionsListEl.innerHTML = '';
      for (const s of active) {
        const row = document.createElement('div');
        row.className = `session-row ${s.platform}${s.platform === this.activePlatform ? ' is-focused' : ''}`;
        row.dataset.sessionPlatform = s.platform;
        row.innerHTML = `
          <div class="session-row-left">
            <span class="session-row-dot"></span>
            <span class="session-row-name"></span>
          </div>
          <span class="session-row-fps">${Math.round(s.fps)} FPS</span>
        `;
        row.querySelector('.session-row-name').textContent = s.appName || s.platform.toUpperCase();
        row.addEventListener('click', () => this.focusPlatform(s.platform));
        this.sessionsListEl.appendChild(row);
      }
      return;
    }

    // Update FPS text in-place without destroying DOM nodes / hover / click state
    for (const s of active) {
      const fpsEl = this.sessionsListEl.querySelector(`[data-session-platform="${s.platform}"] .session-row-fps`);
      if (fpsEl) fpsEl.textContent = `${Math.round(s.fps)} FPS`;
    }
  }

  syncHud() {
    const plat = this.activePlatform;
    const sess = this.sessions[plat];

    this.hudPlatformPill.textContent = plat === 'ios' ? 'iOS' : 'Android';
    this.hudPlatformPill.className = `chip-plat ${plat}`;

    this.hudFpsEl.textContent = sess.running ? String(Math.round(sess.fps)) : '0';
    this.hudBootEl.textContent = sess.bootMs != null ? `${Math.round(sess.bootMs)} ms` : '—';
    this.hudFrameMsEl.textContent =
      sess.lastFrameMs != null ? `${Number(sess.lastFrameMs).toFixed(1)} ms` : '—';
    this.hudFrameMsEl.title =
      sess.p95FrameMs != null ? `avg ${sess.avgFrameMs ?? sess.lastFrameMs} ms · p95 ${sess.p95FrameMs} ms` : '';
    this.hudMemoryEl.textContent =
      sess.memBytes != null && sess.memBytes > 0 ? `${(sess.memBytes / (1024 * 1024)).toFixed(1)} MB` : '—';
    this.hudFramesEl.textContent = String(sess.frameCount || 0);

    const extraMeta = [];
    if (sess.engineMode) extraMeta.push(sess.engineMode);
    if (sess.compressionRatio && sess.compressionRatio < 0.99) {
      extraMeta.push(`${Math.round(sess.compressionRatio * 100)}% wire`);
    }
    if (sess.rttMs != null) extraMeta.push(`${sess.rttMs}ms RTT`);
    if (sess.droppedFrames > 0) extraMeta.push(`${sess.droppedFrames} drop`);

    this.hudTransportEl.textContent = sess.running
      ? `${sess.transport}${extraMeta.length ? ` · ${extraMeta.join(' · ')}` : ''}`
      : this.mode === 'native'
      ? 'Native Ready (WS MBLF)'
      : 'Browser Sandbox Ready';
    this.hudActiveAppEl.textContent = sess.running ? sess.appName : 'No app running';
    this.hudActiveAppEl.title = sess.packageId || sess.appName || '';

    if (this.mode === 'native' && this.health) {
      const rawOs = String(this.health.os || '').toLowerCase();
      const osTag = rawOs === 'darwin' ? 'macOS' : rawOs === 'linux' ? 'Linux' : this.health.os || 'Host';
      const archTag = this.health.arch ? ` ${this.health.arch}` : '';
      const dockerTag = this.health.docker ? ' Docker' : '';
      const cpuTag = this.health.cpus ? ` · ${this.health.cpus}c` : '';
      const compactHost = `${osTag}${archTag}${dockerTag}${cpuTag}`;
      if (sess.running) {
        const liveFps = sess.fps > 0 ? ` · ${Math.round(sess.fps)} FPS` : '';
        const liveBoot = sess.bootMs != null ? ` · ${Math.round(sess.bootMs)}ms` : '';
        this.modeBadgeMeta.textContent = `${compactHost}${liveFps}${liveBoot}`;
      } else {
        this.modeBadgeMeta.textContent = compactHost;
      }
    }
  }

  _startTelemetryLoop() {
    setInterval(() => {
      const anyRunning = this.sessions.android.running || this.sessions.ios.running;
      if (!anyRunning) return;
      const now = performance.now();
      for (const plat of ['android', 'ios']) {
        const s = this.sessions[plat];
        if (s.running) {
          const prevFps = s.fps;
          if (s.mode === 'native') {
            s.fps = this._computeRecentClientFps(s, now);
          } else if (s.frameTimestamps.length > 0) {
            s.fps = this._computeRecentClientFps(s, now);
          } else if (s.fps > 0 && now - (s.lastFrameActivityAt || 0) > 1500) {
            s.fps = 0;
          }
          if (Math.round(s.fps) !== Math.round(prevFps)) {
            this.stages[plat].updateFpsChip(s.fps, s.lastFrameMs);
          }
        }
        const arr = this.fpsHistory[plat];
        arr.push(s.running ? s.fps : 0);
        if (arr.length > 32) arr.shift();
      }
      this.syncHud();
      this._drawSparkline();
      this.renderSessionsList(false);
    }, 400);
  }

  _drawSparkline() {
    if (!this.sparkCtx || !this.sparklineCanvas) return;
    const ctx = this.sparkCtx;
    const w = this.sparklineCanvas.width;
    const h = this.sparklineCanvas.height;
    const data = this.fpsHistory[this.activePlatform];
    const stroke = this.activePlatform === 'ios' ? '#38bdf8' : '#3ddc84';
    const fill = this.activePlatform === 'ios' ? 'rgba(56, 189, 248, 0.16)' : 'rgba(61, 220, 132, 0.16)';

    ctx.clearRect(0, 0, w, h);
    const maxVal = Math.max(60, ...data);
    const step = w / Math.max(1, data.length - 1);

    ctx.beginPath();
    for (let i = 0; i < data.length; i++) {
      const x = i * step;
      const y = h - 3 - (data[i] / maxVal) * (h - 7);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = stroke;
    ctx.lineWidth = 1.8;
    ctx.stroke();

    ctx.lineTo(w, h);
    ctx.lineTo(0, h);
    ctx.closePath();
    ctx.fillStyle = fill;
    ctx.fill();
  }

  // ---- Console (rAF-batched incremental DOM append + reading hold) ------------------------------------

  addLog(platform = 'system', level = 'info', message = '', tag = '') {
    if (!message) return;
    const normPlat = platform === 'android' || platform === 'ios' ? platform : 'system';
    const lvlStr = String(level || 'info').toLowerCase();
    const normLevel =
      lvlStr === 'error' || lvlStr === 'err' || lvlStr === 'e' || lvlStr === 'f' || lvlStr === 'fault'
        ? 'error'
        : lvlStr === 'warn' || lvlStr === 'warning' || lvlStr === 'w'
        ? 'warn'
        : 'info';

    this.logs.push({
      ts: formatTimeNow(),
      platform: normPlat,
      level: normLevel,
      tag: String(tag || ''),
      message: String(message),
    });
    if (this.logs.length > MAX_LOG_ENTRIES) {
      this.logs.splice(0, this.logs.length - MAX_LOG_ENTRIES);
      this._logNeedsRebuild = true;
    }
    if (this.tabCountConsole) this.tabCountConsole.textContent = String(this.logs.length);
    this._scheduleLogRender(false);
  }

  _logMatchesFilter(l) {
    const plat = this.logPlatformFilter?.value || 'all';
    const level = this.logLevelFilter?.value || 'all';
    const query = (this.logSearchInput?.value || '').trim().toLowerCase();
    if (plat !== 'all' && l.platform !== plat) return false;
    if (level === 'warn' && l.level === 'info') return false;
    if (level === 'error' && l.level !== 'error') return false;
    if (query && !`${l.tag} ${l.message}`.toLowerCase().includes(query)) return false;
    return true;
  }

  _getFilteredLogs() {
    return this.logs.filter((l) => this._logMatchesFilter(l));
  }

  _formatLogsText(list) {
    return list
      .map((l) => `[${l.ts}] [${l.platform.toUpperCase()}] [${l.level.toUpperCase()}] ${l.tag ? `[${l.tag}] ` : ''}${l.message}`)
      .join('\n');
  }

  _makeLogRow(item) {
    const row = document.createElement('div');
    row.className = `log-line level-${item.level}`;

    const ts = document.createElement('span');
    ts.className = 'log-ts';
    ts.textContent = item.ts;

    const badge = document.createElement('span');
    badge.className = `log-badge ${item.platform}`;
    badge.textContent = item.platform === 'android' ? 'A' : item.platform === 'ios' ? 'i' : '•';

    const msg = document.createElement('span');
    msg.className = 'log-msg';
    if (item.tag) {
      const tagSpan = document.createElement('span');
      tagSpan.className = 'log-tag';
      tagSpan.textContent = `[${item.tag}]`;
      msg.appendChild(tagSpan);
    }
    msg.appendChild(document.createTextNode(item.message));

    row.append(ts, badge, msg);
    return row;
  }

  _scheduleLogRender(rebuild) {
    if (rebuild) this._logNeedsRebuild = true;
    if (this.activeInspectorTab !== 'console') return;
    if (this._logRaf) return;
    this._logRaf = requestAnimationFrame(() => {
      this._logRaf = 0;
      this.renderLogs();
    });
  }

  renderLogs() {
    if (!this.logViewerEl) return;
    // Pause DOM mutations while user is selecting text inside the console
    if (this._logHolding) return;
    const sel = window.getSelection?.();
    if (sel && !sel.isCollapsed && this.logViewerEl.contains(sel.anchorNode)) return;

    if (this._logNeedsRebuild || this._logRenderedIdx > this.logs.length) {
      this._logNeedsRebuild = false;
      this._logRenderedIdx = this.logs.length;
      const items = this._getFilteredLogs();
      if (!items.length) {
        this.logViewerEl.innerHTML = `<div class="log-empty">No matching log entries.</div>`;
        return;
      }
      const frag = document.createDocumentFragment();
      for (const item of items.slice(-300)) frag.appendChild(this._makeLogRow(item));
      this.logViewerEl.replaceChildren(frag);
    } else if (this._logRenderedIdx < this.logs.length) {
      const frag = document.createDocumentFragment();
      let added = 0;
      for (let i = this._logRenderedIdx; i < this.logs.length; i++) {
        const item = this.logs[i];
        if (this._logMatchesFilter(item)) {
          frag.appendChild(this._makeLogRow(item));
          added++;
        }
      }
      this._logRenderedIdx = this.logs.length;
      if (added > 0) {
        const empty = this.logViewerEl.querySelector('.log-empty');
        if (empty) empty.remove();
        this.logViewerEl.appendChild(frag);
        while (this.logViewerEl.childElementCount > 400) {
          this.logViewerEl.firstElementChild?.remove();
        }
      }
    }

    if (this.logAutoscrollEl?.checked !== false) {
      this.logViewerEl.scrollTop = this.logViewerEl.scrollHeight;
    }
  }

  toast(message, kind = '') {
    if (!this.toastRoot) return;
    const el = document.createElement('div');
    el.className = `toast ${kind}`;
    el.textContent = message;
    this.toastRoot.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transition = 'opacity 0.2s';
      setTimeout(() => el.remove(), 220);
    }, 2600);
  }
}

window.addEventListener('DOMContentLoaded', () => {
  new MobileBrowserLabApp();
});
