/**
 * Mobile Browser Lab — Unified Android & iOS Studio Application
 * Pure ES Modules • Zero Build Step • Dual Native Turbo & Browser-Only Modes
 */

import {
  probeHealth,
  fetchNativeDemos,
  createNativeSession,
  stopNativeSession,
  fetchNativeSession,
  listNativeSessions,
  normalizeBaseUrl,
  getAppBaseUrl,
  NativeSessionClient,
} from './ws-client.js';
import {
  detectPlatform,
  fetchStaticDemos,
  mountBrowserEngine,
  packFolderAsZip,
} from './browser-runner.js';
import { CurlLauncherModal, formatHostSummary, copyToClipboard } from './curl-modal.js';
import { DeviceStage } from './device-stage.js';

const STORAGE_NATIVE_URL = 'mbl-native-url';
const MAX_LOG_ENTRIES = 800;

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

class MobileBrowserLabApp {
  constructor() {
    this.mode = 'probing'; // 'native' | 'browser'
    this.apiBase = ''; // '' = same-origin, or custom http://127.0.0.1:8787
    this.isSameOriginNative = false;
    this.health = null;

    this.viewMode = 'android'; // 'android' | 'ios' | 'split'
    this.activePlatform = 'android';
    this.demoFilter = 'all';
    this.demos = [];

    this.logs = [];
    this.fpsHistory = {
      android: new Array(32).fill(0),
      ios: new Array(32).fill(0),
    };

    this.sessions = {
      android: this._createEmptySessionState('android'),
      ios: this._createEmptySessionState('ios'),
    };

    this._cacheDom();
    this._initStages();
    this._initCurlModal();
    this._bindGlobalEvents();
    this._startTelemetryLoop();

    // Expose safe read-only state hook for verification & debugging
    window.__MBL__ = {
      getState: () => ({
        mode: this.mode,
        apiBase: this.apiBase,
        viewMode: this.viewMode,
        activePlatform: this.activePlatform,
        health: this.health,
        demoCount: this.demos.length,
        demos: this.demos,
        sessions: {
          android: this._summarizeSession('android'),
          ios: this._summarizeSession('ios'),
        },
      }),
      launchDemo: (id) => this.launchDemoById(id),
      setViewMode: (m) => this.setViewMode(m),
      openCurlModal: () => this.curlModal.open(),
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
      memBytes: null,
      frameCount: 0,
      fps: 0,
      frameTimestamps: [],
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
    this.toggleInspectorBtn = document.getElementById('toggle-inspector-btn');
    this.studioLayout = document.getElementById('studio-layout');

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
    this.keySendForm = document.getElementById('key-send-form');
    this.keySendInput = document.getElementById('key-send-input');

    // Logs
    this.logViewerEl = document.getElementById('log-viewer');
    this.logPlatformFilter = document.getElementById('log-platform-filter');
    this.logLevelFilter = document.getElementById('log-level-filter');
    this.logSearchInput = document.getElementById('log-search-input');
    this.logClearBtn = document.getElementById('log-clear-btn');
    this.logCopyBtn = document.getElementById('log-copy-btn');

    this.toastRoot = document.getElementById('toast-root');
  }

  _initStages() {
    const commonCallbacks = {
      onFocus: (plat) => this.focusPlatform(plat),
      onInput: (plat, ev) => this.dispatchInput(plat, ev),
      onQuickDemo: (plat) => this.launchFirstDemoForPlatform(plat),
      onOpenCurlModal: () => this.curlModal.open(),
      onStopSession: (plat) => this.stopSession(plat),
      onScreenshot: (plat) => this.captureScreenshot(plat),
      onRequestFrame: (plat) => this.dispatchInput(plat, { type: 'requestFrame' }),
    };

    this.stages = {
      android: new DeviceStage({ slotEl: this.slotEls.android, platform: 'android', ...commonCallbacks }),
      ios: new DeviceStage({ slotEl: this.slotEls.ios, platform: 'ios', ...commonCallbacks }),
    };

    this.stages.android.setFocused(true);
  }

  _initCurlModal() {
    this.curlModal = new CurlLauncherModal({
      onConnectCustomUrl: (url) => this.connectToCustomNativeUrl(url),
      onDisconnectCustomUrl: () => this.disconnectCustomNativeUrl(),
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

    // Sidebar dropzone drag states
    this.dropzoneEl?.addEventListener('dragover', (e) => {
      e.preventDefault();
      this.dropzoneEl.classList.add('is-dragover');
    });
    this.dropzoneEl?.addEventListener('dragleave', () => {
      this.dropzoneEl.classList.remove('is-dragover');
    });
    this.dropzoneEl?.addEventListener('drop', async (e) => {
      e.preventDefault();
      this.dropzoneEl.classList.remove('is-dragover');
      const file = e.dataTransfer?.files?.[0];
      if (file) await this.launchUploadedFile(file);
    });

    // Full-window drag-and-drop overlay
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
      const file = e.dataTransfer?.files?.[0];
      if (file) await this.launchUploadedFile(file);
    });

    // Demo platform filters
    for (const btn of this.demoFilterBtns) {
      btn.addEventListener('click', () => {
        this.demoFilter = btn.dataset.demoFilter || 'all';
        for (const b of this.demoFilterBtns) b.classList.toggle('is-active', b === btn);
        this.renderDemoShelf();
      });
    }

    this.stopAllBtn?.addEventListener('click', () => {
      this.stopSession('android');
      this.stopSession('ios');
    });

    // Quick device actions
    this.actScreenshotBtn?.addEventListener('click', () => this.captureScreenshot(this.activePlatform));
    this.actBackBtn?.addEventListener('click', () => this.dispatchInput(this.activePlatform, { type: 'back' }));
    this.actHomeBtn?.addEventListener('click', () => this.dispatchInput(this.activePlatform, { type: 'home' }));
    this.actRefreshBtn?.addEventListener('click', () => this.dispatchInput(this.activePlatform, { type: 'requestFrame' }));

    this.keySendForm?.addEventListener('submit', (e) => {
      e.preventDefault();
      const text = this.keySendInput.value;
      if (!text) return;
      this.keySendInput.value = '';
      for (const ch of text) {
        this.dispatchInput(this.activePlatform, { type: 'key', key: ch, code: `Key${ch.toUpperCase()}` });
      }
      this.dispatchInput(this.activePlatform, { type: 'key', key: 'Enter', code: 'Enter' });
      this.addLog(this.activePlatform, 'info', `Sent text (${text.length} chars)`);
    });

    // Log controls
    this.logPlatformFilter?.addEventListener('change', () => this.renderLogs());
    this.logLevelFilter?.addEventListener('change', () => this.renderLogs());
    this.logSearchInput?.addEventListener('input', () => this.renderLogs());
    this.logClearBtn?.addEventListener('click', () => {
      this.logs = [];
      this.renderLogs();
    });
    this.logCopyBtn?.addEventListener('click', async () => {
      const text = this._getFilteredLogs()
        .map((l) => `[${l.ts}] [${l.platform.toUpperCase()}] [${l.level.toUpperCase()}] ${l.tag ? l.tag + ': ' : ''}${l.message}`)
        .join('\n');
      const ok = await copyToClipboard(text || '(empty)');
      this.toast(ok ? 'Logs copied to clipboard' : 'Copy failed', ok ? 'ok' : 'error');
    });
  }

  /**
   * Startup sequence: probe base-relative api/health (skipping guaranteed-404 static CDN origins),
   * then check any saved local native URL in localStorage, else boot in Static Browser Mode.
   */
  async bootstrap() {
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
      // 2. Check if user previously connected a custom local native URL
      let savedUrl = '';
      try {
        savedUrl = localStorage.getItem(STORAGE_NATIVE_URL) || '';
      } catch {
        savedUrl = '';
      }
      if (savedUrl) {
        const customHealth = await probeHealth(savedUrl, 1200);
        if (customHealth) {
          this.isSameOriginNative = false;
          await this._enterNativeMode(savedUrl, customHealth);
          return;
        }
      }
      await this._enterBrowserMode();
    }

    // Check URL query param ?session=<id>, ?demo=<id>, or ?view=split for deep-linking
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

    // Auto-attach to any pre-booted CLI session (e.g. `curl ... | sh -s -- --app ./MyApp.apk`)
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

    this.addLog(
      'system',
      'info',
      `Connected to NATIVE HOST TURBO (${formatHostSummary(health)})`,
      'native'
    );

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
    try {
      localStorage.setItem(STORAGE_NATIVE_URL, clean);
    } catch {
      // ignore
    }
    this.isSameOriginNative = false;
    await this.stopSession('android');
    await this.stopSession('ios');
    await this._enterNativeMode(clean, health);
    this.toast(`Connected to Native Host Turbo at ${clean}`, 'ok');
  }

  async disconnectCustomNativeUrl() {
    try {
      localStorage.removeItem(STORAGE_NATIVE_URL);
    } catch {
      // ignore
    }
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

    // If in single view and another platform was requested, reveal it
    if (this.viewMode !== 'split' && this.viewMode !== platform) {
      this.setViewMode(platform);
    }
    this.syncHud();
    this.renderSessionsList();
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
    const demo = this.demos.find((d) => d.id === id);
    if (demo) {
      await this.launchDemo(demo);
    }
  }

  async launchDemo(demo) {
    const platform = demo.platform === 'ios' ? 'ios' : 'android';
    this.focusPlatform(platform);

    if (this.mode === 'native') {
      await this._launchNative({
        platform,
        demoId: demo.id,
        displayName: demo.name,
      });
    } else {
      await this._launchBrowser({
        platform,
        demoUrl: demo.url,
        fileName: demo.fileName || demo.name,
        displayName: demo.name,
      });
    }
  }

  async launchUploadedFile(file) {
    const platform = await detectPlatform(file, file.name);
    this.focusPlatform(platform);
    this.addLog(platform, 'info', `Detected ${platform.toUpperCase()} package: ${file.name} (${formatBytes(file.size)})`);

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

  async _launchNative({ platform, demoId, file, bytes, fileName, displayName }) {
    await this.stopSession(platform);

    const stage = this.stages[platform];
    const sess = this.sessions[platform];
    stage.setBooting(`Booting ${displayName}…`, 'Native Host Turbo');

    const t0 = performance.now();
    try {
      const created = await createNativeSession(this.apiBase, {
        demoId,
        file,
        bytes,
        fileName,
        platform,
        width: 390,
        height: 844,
      });

      const resolvedPlat = created.platform === 'ios' || created.platform === 'android' ? created.platform : platform;
      if (resolvedPlat !== platform) {
        // Server auto-detected a different platform than client heuristic — move to proper slot cleanly
        stage.resetToEmpty();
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
      stage.resetToEmpty();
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
    targetSess.frameTimestamps = [];

    targetStage.setRunning({
      appName: targetSess.appName,
      width: info.width || 390,
      height: info.height || 844,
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
          entry.tag || ''
        );
      },
      onState: (st) => {
        const sInfo = st.session || st;
        if (sInfo.appName) {
          targetSess.appName = sInfo.appName;
          targetStage.appNameEl.textContent = sInfo.appName;
        }
        if (sInfo.packageId) targetSess.packageId = sInfo.packageId;
        this.syncHud();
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
  }

  async _launchBrowser({ platform, demoUrl, file, bytes, fileName, displayName }) {
    await this.stopSession(platform);

    const stage = this.stages[platform];
    const sess = this.sessions[platform];
    stage.setBooting(`Loading ${displayName}…`, 'Browser WebAssembly Sandbox');

    const t0 = performance.now();
    try {
      const adapter = await mountBrowserEngine({
        platform,
        container: stage.browserHostEl,
        canvas: stage.canvasEl,
        width: 390,
        height: 844,
        scale: Math.min(2, window.devicePixelRatio || 2),
        onFrame: (frame) => {
          this._recordFrameReceived(platform, frame);
          stage.renderFrame(frame);
        },
        onLog: (entry) => {
          if (typeof entry === 'string') {
            this.addLog(platform, 'info', entry);
          } else if (entry) {
            this.addLog(platform, entry.level || 'info', entry.message || entry.text || '', entry.tag || '');
          }
        },
        onState: (st) => {
          if (!st || typeof st !== 'object') return;
          if (st.appName) {
            sess.appName = st.appName;
            stage.appNameEl.textContent = st.appName;
          }
          if (st.packageId) sess.packageId = st.packageId;
          if (st.bootMs != null) sess.bootMs = Number(st.bootMs);
          if (st.state === 'running' || st.ready) {
            stage.bootOverlayEl.hidden = true;
          }
          this.syncHud();
        },
        onStats: (stats) => {
          this._mergeStats(platform, stats);
        },
      });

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

      const bootMs = Number.isFinite(Number(loadResult?.bootMs))
        ? Number(loadResult.bootMs)
        : Math.round(performance.now() - t0);

      sess.bootMs = bootMs;
      if (loadResult?.appName) sess.appName = loadResult.appName;
      if (loadResult?.packageId) sess.packageId = loadResult.packageId;

      // Detect whether the browser adapter mounted an interactive DOM/iframe inside browserHostEl
      const mountedDomInHost = stage.browserHostEl.childElementCount > 0;

      stage.setRunning({
        appName: sess.appName,
        width: loadResult?.width || 390,
        height: loadResult?.height || 844,
        isBrowserDom: mountedDomInHost,
      });

      this.addLog(
        platform,
        'info',
        `Loaded ${sess.appName} in Browser Mode (${bootMs.toFixed(0)} ms)`,
        'web'
      );
      this._updateSessionIndicators();
      this.syncHud();
    } catch (err) {
      stage.resetToEmpty();
      this.sessions[platform] = this._createEmptySessionState(platform);
      this.addLog(platform, 'error', `Browser engine error: ${err.message}`);
      this.toast(`Browser launch failed: ${err.message}`, 'error');
    }
  }

  async stopSession(platform, { keepRemote = false } = {}) {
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
      try {
        await sess.browserAdapter.destroy?.();
      } catch {
        // ignore
      }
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

  _recordFrameReceived(platform, frame) {
    const sess = this.sessions[platform];
    if (!sess) return;
    const now = performance.now();
    sess.frameCount += 1;
    sess.frameTimestamps.push(now);
    // Keep 1.2s rolling window for smooth real-time FPS
    const cutoff = now - 1200;
    while (sess.frameTimestamps.length > 0 && sess.frameTimestamps[0] < cutoff) {
      sess.frameTimestamps.shift();
    }
    if (sess.frameTimestamps.length >= 2) {
      const span = (now - sess.frameTimestamps[0]) / 1000;
      sess.fps = span > 0 ? Math.min(120, sess.frameTimestamps.length / span) : sess.fps;
    } else {
      sess.fps = Math.max(sess.fps, 1);
    }
    if (frame && frame.formatName && sess.mode === 'native') {
      sess.transport = `WS MBLF (${frame.formatName})`;
    }
    if (frame && Number.isFinite(Number(frame.renderMs))) {
      sess.lastFrameMs = Number(frame.renderMs);
    }
    this.stages[platform].updateFpsChip(sess.fps, sess.lastFrameMs);
  }

  _mergeStats(platform, stats) {
    const sess = this.sessions[platform];
    if (!sess || !stats) return;
    if (Number.isFinite(Number(stats.fps))) sess.fps = Number(stats.fps);
    if (Number.isFinite(Number(stats.bootMs))) sess.bootMs = Number(stats.bootMs);
    if (Number.isFinite(Number(stats.lastFrameMs))) sess.lastFrameMs = Number(stats.lastFrameMs);
    if (Number.isFinite(Number(stats.renderMs))) sess.lastFrameMs = Number(stats.renderMs);
    if (Number.isFinite(Number(stats.frameCount)) && Number(stats.frameCount) > sess.frameCount) {
      sess.frameCount = Number(stats.frameCount);
    }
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
    this.renderSessionsList();
  }

  renderSessionsList() {
    const active = [this.sessions.android, this.sessions.ios].filter((s) => s.running);
    this.sessionsCard.hidden = active.length === 0;
    if (!active.length) return;

    this.sessionsListEl.innerHTML = '';
    for (const s of active) {
      const row = document.createElement('div');
      row.className = `session-row ${s.platform}${s.platform === this.activePlatform ? ' is-focused' : ''}`;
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
    this.hudMemoryEl.textContent =
      sess.memBytes != null && sess.memBytes > 0 ? `${(sess.memBytes / (1024 * 1024)).toFixed(1)} MB` : '—';
    this.hudFramesEl.textContent = String(sess.frameCount || 0);
    this.hudTransportEl.textContent = sess.running
      ? `${sess.transport}${sess.engineMode ? ` · ${sess.engineMode}` : ''}`
      : this.mode === 'native'
      ? 'Native Ready (WS MBLF)'
      : 'Browser Sandbox Ready';
    this.hudActiveAppEl.textContent = sess.running ? sess.appName : 'No app running';
    this.hudActiveAppEl.title = sess.packageId || sess.appName || '';

    // Update top Native Turbo pill live metrics concisely so the header stays balanced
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
      const now = performance.now();
      for (const plat of ['android', 'ios']) {
        const s = this.sessions[plat];
        if (s.running && s.frameTimestamps.length > 0) {
          const last = s.frameTimestamps[s.frameTimestamps.length - 1];
          // Decay visual FPS smoothly if idle between interactive frames
          if (now - last > 2200) {
            s.fps = Math.max(0, s.fps * 0.72);
            if (s.fps < 0.5) s.fps = 0;
            this.stages[plat].updateFpsChip(s.fps, s.lastFrameMs);
          }
        }
        const arr = this.fpsHistory[plat];
        arr.push(s.running ? s.fps : 0);
        if (arr.length > 32) arr.shift();
      }
      this.syncHud();
      this._drawSparkline();
      this.renderSessionsList();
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

  addLog(platform = 'system', level = 'info', message = '', tag = '') {
    if (!message) return;
    const normPlat = platform === 'android' || platform === 'ios' ? platform : 'system';
    const normLevel =
      level === 'error' || level === 'err' || level === 'E'
        ? 'error'
        : level === 'warn' || level === 'warning' || level === 'W'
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
    }
    this.renderLogs();
  }

  _getFilteredLogs() {
    const plat = this.logPlatformFilter?.value || 'all';
    const level = this.logLevelFilter?.value || 'all';
    const query = (this.logSearchInput?.value || '').trim().toLowerCase();

    return this.logs.filter((l) => {
      if (plat !== 'all' && l.platform !== plat) return false;
      if (level !== 'all' && l.level !== level) return false;
      if (query && !`${l.tag} ${l.message}`.toLowerCase().includes(query)) return false;
      return true;
    });
  }

  renderLogs() {
    if (!this.logViewerEl) return;
    const items = this._getFilteredLogs();
    if (!items.length) {
      this.logViewerEl.innerHTML = `<div class="log-empty">No matching log entries.</div>`;
      return;
    }

    const frag = document.createDocumentFragment();
    const visible = items.slice(-200);
    for (const item of visible) {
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
      frag.appendChild(row);
    }

    this.logViewerEl.innerHTML = '';
    this.logViewerEl.appendChild(frag);
    this.logViewerEl.scrollTop = this.logViewerEl.scrollHeight;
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
