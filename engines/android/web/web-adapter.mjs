// Client-Side Static Browser Mode Adapter for Android APKs / AABs / Split APK bundles.
// Mounts apk-web's embeddable ApkPlayer (WASM Dalvik VM + Skia CanvasKit inside a same-origin iframe + module Worker).
// Resolves all assets relative to import.meta.url so serving engines/android/web/ at /engines/android/ works seamlessly.
import { ApkPlayer } from './player/apk-player.js';

const ASSETS_BASE = new URL('./', import.meta.url).href;
const DEMO_BASE = /\/engines\/android\/web\/$/i.test(ASSETS_BASE)
  ? new URL('../../../demos/android/', import.meta.url).href
  : new URL('../../demos/android/', import.meta.url).href;

const KNOWN_SCREEN_PRESETS = new Set(['phone', 'compact', 'large', 'small', 'tablet']);
const PRESET_DIMENSIONS = Object.freeze({
  phone: { width: 411, height: 914 },
  compact: { width: 360, height: 800 },
  standard: { width: 390, height: 844 },
  large: { width: 412, height: 892 },
  small: { width: 320, height: 640 },
  tablet: { width: 800, height: 1280 },
});
const NETWORK_RING_MAX = 500;

let aabModulePromise = null;
function loadAabModule() {
  if (!aabModulePromise) {
    aabModulePromise = import('./runtime/aab-bundle.js').catch(() =>
      import('./runtime/aab-bundle.js?v=c69b9d5d6e0e')
    );
  }
  return aabModulePromise;
}

let archiveModulePromise = null;
function loadArchiveModule() {
  if (!archiveModulePromise) {
    archiveModulePromise = import('./runtime/apk-archive.js?v=c69b9d5d6e0e').catch(() =>
      import('./runtime/apk-archive.js')
    );
  }
  return archiveModulePromise;
}

export const platform = 'android';

export function capabilities() {
  return {
    platform: 'android',
    nativeAccelerated: false,
    engineName: 'apk-web-vmcore-wasm-skia',
    modes: ['web'],
    supportedExtensions: ['.apk', '.aab', '.apks', '.xapk', '.apkm'],
    demos: [
      {
        id: 'android-dashboard',
        platform: 'android',
        name: 'Android Dashboard (XML)',
        fileName: 'xml-dashboard.apk',
        url: new URL('xml-dashboard.apk', DEMO_BASE).href,
        sizeBytes: 17783,
        description: 'Interactive Android XML dashboard with cards, metrics, EditText form, Switch/CheckBox, progress bar, ScrollView, and multi-Activity navigation.',
      },
      {
        id: 'android-navigation',
        platform: 'android',
        name: 'Android Counter & Nav',
        fileName: 'xml-navigation.apk',
        url: new URL('xml-navigation.apk', DEMO_BASE).href,
        sizeBytes: 12841,
        description: 'Ultra-fast Android XML counter with Intent extras, second Detail Activity, and Back stack state preservation.',
      },
    ],
  };
}

function deriveAppName(packageId, fallbackName) {
  if (fallbackName) {
    const clean = String(fallbackName)
      .split('/')
      .pop()
      .replace(/\.(apk|aab|apks|xapk|apkm)$/i, '')
      .replace(/[-_]+/g, ' ')
      .trim();
    if (clean) return clean;
  }
  if (packageId) {
    const seg = String(packageId).split('.').filter(Boolean).pop();
    if (seg) return seg;
  }
  return 'Android App';
}

function normalizeTolerateMissing(raw) {
  if (raw === undefined || raw === null) return undefined;
  if (raw === true) return 'all';
  if (raw === false) return 'off';
  const s = String(raw).toLowerCase();
  if (s === 'off' || s === 'void' || s === 'primitives' || s === 'all') return s;
  return undefined;
}

function normalizeDeviceSpec(raw, fallbackW, fallbackH) {
  if (typeof raw === 'string' && raw.trim()) {
    const id = raw.trim().toLowerCase();
    if (KNOWN_SCREEN_PRESETS.has(id)) return id;
    if (PRESET_DIMENSIONS[id]) {
      return { width: PRESET_DIMENSIONS[id].width, height: PRESET_DIMENSIONS[id].height, unit: 'dp' };
    }
    if (/^\d+\s*[x×]\s*\d+/i.test(id)) return id;
  } else if (raw && typeof raw === 'object') {
    const w = Math.round(Number(raw.width));
    const h = Math.round(Number(raw.height));
    if (Number.isFinite(w) && Number.isFinite(h) && w >= 120 && h >= 120) {
      return { width: w, height: h, unit: raw.unit === 'px' ? 'px' : 'dp' };
    }
  }
  const fw = Math.round(Number(fallbackW));
  const fh = Math.round(Number(fallbackH));
  if (Number.isFinite(fw) && Number.isFinite(fh) && fw >= 120 && fh >= 120) {
    const portraitW = Math.min(fw, fh);
    const portraitH = Math.max(fw, fh);
    return { width: portraitW, height: portraitH, unit: 'dp' };
  }
  return 'phone';
}

function resolveLogicalDimensions(deviceSpec, orientation, fallbackW, fallbackH) {
  let w = Number(fallbackW) || 390;
  let h = Number(fallbackH) || 844;
  if (typeof deviceSpec === 'string') {
    const preset = PRESET_DIMENSIONS[deviceSpec.toLowerCase()];
    if (preset) {
      w = preset.width;
      h = preset.height;
    } else {
      const m = /^\s*(\d+)\s*[x×]\s*(\d+)/i.exec(deviceSpec);
      if (m) {
        w = Number(m[1]);
        h = Number(m[2]);
      }
    }
  } else if (deviceSpec && typeof deviceSpec === 'object') {
    if (Number.isFinite(Number(deviceSpec.width)) && Number.isFinite(Number(deviceSpec.height))) {
      w = Number(deviceSpec.width);
      h = Number(deviceSpec.height);
    }
  }
  const shortSide = Math.min(w, h);
  const longSide = Math.max(w, h);
  return orientation === 'landscape'
    ? { width: longSide, height: shortSide }
    : { width: shortSide, height: longSide };
}

function normalizePlayerPatch(raw = {}, { isInitial = false, fallbackW = 390, fallbackH = 844 } = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const out = {};

  if (isInitial) {
    out.engine = src.engine === 'js' ? 'js' : 'wasm';
  } else if (src.engine === 'js' || src.engine === 'wasm') {
    out.engine = src.engine;
  }

  const hasDims = Number.isFinite(Number(src.width)) && Number.isFinite(Number(src.height));
  if (src.device !== undefined || hasDims || isInitial) {
    const reqW = hasDims ? Number(src.width) : fallbackW;
    const reqH = hasDims ? Number(src.height) : fallbackH;
    out.device = normalizeDeviceSpec(src.device, reqW, reqH);
  }

  if (src.orientation === 'portrait' || src.orientation === 'landscape') {
    out.orientation = src.orientation;
  } else if (hasDims && src.orientation === undefined) {
    out.orientation = Number(src.width) > Number(src.height) ? 'landscape' : 'portrait';
  }

  if (src.theme === 'dark' || src.theme === 'light') {
    out.theme = src.theme;
  } else if (typeof src.darkTheme === 'boolean') {
    out.theme = src.darkTheme ? 'dark' : 'light';
  } else if (typeof src.dark === 'boolean') {
    out.theme = src.dark ? 'dark' : 'light';
  }

  if (typeof src.locale === 'string' && src.locale.trim()) out.locale = src.locale.trim();
  if (typeof src.timeZone === 'string') out.timeZone = src.timeZone;
  if (src.fontScale !== undefined && Number.isFinite(Number(src.fontScale))) out.fontScale = Number(src.fontScale);
  if (src.animatorScale !== undefined && Number.isFinite(Number(src.animatorScale))) out.animatorScale = Number(src.animatorScale);
  if (typeof src.hour24 === 'boolean') out.hour24 = src.hour24;
  if (src.statusBarHeight !== undefined && Number.isFinite(Number(src.statusBarHeight))) out.statusBarHeight = Number(src.statusBarHeight);
  if (src.statusBarHeightDp !== undefined && Number.isFinite(Number(src.statusBarHeightDp))) out.statusBarHeight = Number(src.statusBarHeightDp);

  if (src.battery && typeof src.battery === 'object') {
    if (Number.isFinite(Number(src.battery.level))) out.battery = Number(src.battery.level);
    if (typeof src.battery.charging === 'boolean') out.charging = src.battery.charging;
  } else if (src.battery !== undefined && Number.isFinite(Number(src.battery))) {
    out.battery = Number(src.battery);
  }
  if (typeof src.charging === 'boolean') out.charging = src.charging;

  if (src.connectivity === 'online' || src.connectivity === 'offline' || src.connectivity === 'metered') {
    out.connectivity = src.connectivity;
  }
  if (src.navigation === 'gesture' || src.navigation === 'buttons') {
    out.navigation = src.navigation;
  }

  const tol = normalizeTolerateMissing(src.tolerateMissing ?? src.tolerate);
  if (tol !== undefined) out.tolerateMissing = tol;

  if (src.webview === 'on' || src.webview === 'off') out.webview = src.webview;
  else if (typeof src.webview === 'boolean') out.webview = src.webview ? 'on' : 'off';

  const net = src.network && typeof src.network === 'object' ? src.network : {};
  const allowedHosts = src.allowedHosts ?? net.allowedHosts;
  if (allowedHosts !== undefined) {
    out.allowedHosts = allowedHosts;
  } else if (isInitial) {
    out.allowedHosts = ['*'];
  }
  const proxyUrl = src.proxyUrl ?? net.proxyUrl;
  if (proxyUrl !== undefined) out.proxyUrl = proxyUrl;
  const hostMap = src.hostMap ?? src.hostRedirects ?? net.hostMap ?? net.hostRedirects;
  if (hostMap !== undefined) out.hostMap = hostMap;

  for (const key of [
    'eventSeconds', 'memoryMiB', 'strictCrash', 'layoutBounds',
    'methodOverrides', 'ignoredActivities', 'endpointMocks',
    'permissions', 'location', 'permissionDialog', 'renderer',
    'coreMemory', 'realThreads', 'loadImage', 'prepareFromLastRun',
  ]) {
    if (src[key] !== undefined) out[key] = src[key];
  }

  return out;
}

function normalizeNetEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    id: raw.id ?? null,
    method: String(raw.method || 'GET'),
    url: String(raw.url || raw.finalUrl || ''),
    finalUrl: String(raw.finalUrl || raw.url || ''),
    status: Number(raw.status || 0),
    reason: String(raw.reason || raw.outcome || ''),
    durationMs: Number(raw.ms ?? raw.durationMs ?? 0),
    requestBytes: Number(raw.requestBytes ?? 0),
    responseBytes: Number(raw.responseBytes ?? raw.bytes ?? 0),
    contentType: String(raw.contentType || ''),
    requestHeaders: Array.isArray(raw.requestHeaders) ? raw.requestHeaders : [],
    responseHeaders: Array.isArray(raw.responseHeaders) ? raw.responseHeaders : [],
    responseBody: typeof raw.responseBody === 'string' ? raw.responseBody : undefined,
    source: raw.mocked ? 'mock' : raw.via || raw.source || 'network',
    error: raw.error ? String(raw.error) : null,
    timestampMs: Number(raw.at ?? raw.timestampMs ?? Date.now()),
  };
}

async function maybeConvertAabBuffer(buffer, name = '', emitLog = null) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const lower = String(name || '').toLowerCase();
  let looksLikeAab = lower.endsWith('.aab');

  if (!looksLikeAab && bytes.byteLength >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b) {
    try {
      const [{ APKArchive }, { isAppBundle }] = await Promise.all([loadArchiveModule(), loadAabModule()]);
      const archive = new APKArchive(bytes);
      looksLikeAab = isAppBundle([...archive.entries.keys()]);
    } catch {
      looksLikeAab = false;
    }
  }

  if (!looksLikeAab) {
    return {
      buffer: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
      convertedFromAab: false,
      notes: [],
    };
  }

  emitLog?.('info', 'AndroidWeb', `Converting Android App Bundle (${name || '.aab'}) to universal base APK…`);
  const { appBundleToApk } = await loadAabModule();
  const converted = appBundleToApk(bytes);
  const outBytes = converted.bytes;
  if (converted.notes?.length) {
    emitLog?.('warn', 'AndroidWeb', `AAB conversion notes: ${converted.notes.join('; ')}`);
  }
  return {
    buffer: outBytes.buffer.slice(outBytes.byteOffset, outBytes.byteOffset + outBytes.byteLength),
    convertedFromAab: true,
    notes: converted.notes || [],
  };
}

export async function mountAndroidWeb({
  container = null,
  canvas = null,
  width = 390,
  height = 844,
  scale = 2,
  config = null,
  onFrame = null,
  onLog = null,
  onState = null,
  onStats = null,
  onNetwork = null,
  onDiagnostics = null,
} = {}) {
  const targetParent = container || canvas?.parentElement;
  if (!targetParent) throw new Error('mountAndroidWeb requires a `container` or mounted `canvas` element.');

  // Hide raw canvas while interactive ApkPlayer frame is mounted inside container
  const prevCanvasDisplay = canvas ? canvas.style.display : '';
  if (canvas && container && canvas.parentElement === container) {
    canvas.style.display = 'none';
  }

  const wrapper = document.createElement('div');
  wrapper.className = 'mbl-android-web-host';
  wrapper.style.cssText = 'position:relative;width:100%;height:100%;display:flex;align-items:center;justify-content:center;overflow:hidden;background:transparent;';
  targetParent.appendChild(wrapper);

  let player = null;
  let unsubLogcat = null;
  let unsubNetwork = null;
  let destroyed = false;
  let bootStartMs = 0;
  let bootMs = 0;
  let frameCount = 0;
  let lastFrameAt = 0;
  let lastFrameMs = 0;
  let lastScreen = null;
  let currentPackageId = '';
  let currentAppName = 'Android App';
  let currentActivity = '';
  let currentConfig = normalizePlayerPatch(config || {}, { isInitial: true, fallbackW: width, fallbackH: height });
  let currentDims = resolveLogicalDimensions(currentConfig.device, currentConfig.orientation || 'portrait', width, height);
  const networkLog = [];
  const mountOptions = config && typeof config === 'object' ? config : {};

  const emitLog = (level, tag, message) => {
    if (destroyed || typeof onLog !== 'function') return;
    try { onLog({ level, tag, message: String(message), timestampMs: Date.now() }); } catch {}
  };

  const emitState = (state, extra = {}) => {
    if (destroyed || typeof onState !== 'function') return;
    try { onState({ platform: 'android', mode: 'web', state, ...extra }); } catch {}
  };

  const emitStats = () => {
    if (destroyed || typeof onStats !== 'function') return;
    try {
      onStats({
        platform: 'android',
        engineMode: 'web-wasm-skia',
        bootMs,
        frameCount,
        lastFrameMs,
        fps: lastFrameMs > 0 ? Math.min(60, Math.round(1000 / Math.max(16, lastFrameMs))) : 0,
        memBytes: performance?.memory?.usedJSHeapSize ?? 0,
      });
    } catch {}
  };

  const recordNetworkBatch = (batch) => {
    if (destroyed) return;
    if (batch?.reset) networkLog.length = 0;
    for (const raw of batch?.entries ?? []) {
      const entry = normalizeNetEntry(raw);
      if (!entry) continue;
      networkLog.push(entry);
      if (networkLog.length > NETWORK_RING_MAX) networkLog.splice(0, networkLog.length - NETWORK_RING_MAX);
      if (typeof onNetwork === 'function') {
        try { onNetwork(entry); } catch {}
      }
    }
  };

  function teardownPlayer() {
    if (unsubLogcat) {
      try { unsubLogcat(); } catch {}
      unsubLogcat = null;
    }
    if (unsubNetwork) {
      try { unsubNetwork(); } catch {}
      unsubNetwork = null;
    }
    if (player) {
      try { player.destroy(); } catch {}
      player = null;
    }
    wrapper.innerHTML = '';
  }

  function mountApkSource(apkSource, name = '') {
    if (destroyed) throw new Error('Android web adapter has been destroyed.');
    teardownPlayer();

    bootStartMs = performance.now();
    bootMs = 0;
    frameCount = 0;
    lastFrameAt = bootStartMs;
    lastFrameMs = 0;
    lastScreen = null;
    networkLog.length = 0;
    emitState('booting', { name });
    emitLog('info', 'AndroidWeb', `Loading ${name || 'APK'} in browser WASM VM…`);

    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (ok, val) => {
        if (settled) return;
        settled = true;
        if (ok) resolve(val);
        else reject(val);
      };

      player = ApkPlayer.mount(wrapper, {
        apk: apkSource,
        name: name || '',
        activity: typeof mountOptions.activity === 'string' ? mountOptions.activity : '',
        assetsBase: ASSETS_BASE,
        scale: 'fit',
        keepData: mountOptions.keepData === true,
        clearData: mountOptions.clearData === true,
        config: { ...currentConfig },
      });

      player.addEventListener('progress', ev => {
        const d = ev.detail || {};
        emitState('booting', { phase: d.phase, message: d.message });
      });

      player.addEventListener('config-applied', ev => {
        const d = ev.detail || {};
        if (d.config && typeof d.config === 'object') {
          currentConfig = { ...currentConfig, ...d.config };
          currentDims = resolveLogicalDimensions(
            currentConfig.device,
            currentConfig.orientation || 'portrait',
            currentDims.width,
            currentDims.height
          );
        }
      });

      player.addEventListener('ready', ev => {
        const d = ev.detail || {};
        bootMs = Math.round((performance.now() - bootStartMs) * 100) / 100;
        frameCount++;
        lastFrameAt = performance.now();
        currentPackageId = String(d.inventory?.packageName || d.packageName || '');
        currentActivity = String(d.activity || '');
        currentAppName = String(d.appName || deriveAppName(currentPackageId, name));

        emitLog('info', 'AndroidWeb', `Ready: ${currentPackageId || currentAppName} (${currentActivity}) in ${bootMs}ms`);
        emitState('running', {
          ready: true,
          appName: currentAppName,
          packageId: currentPackageId,
          activity: currentActivity,
          activities: Array.isArray(d.inventory?.activities) ? d.inventory.activities : [],
          bootMs,
          width: currentDims.width,
          height: currentDims.height,
          engineMode: 'web-wasm-skia',
        });
        emitStats();

        try {
          unsubLogcat = player.logcat.subscribe(batch => {
            for (const entry of batch?.entries ?? []) {
              const lvl = entry.level === 'E' || entry.level === 'F' ? 'error'
                : entry.level === 'W' ? 'warn'
                : entry.level === 'D' || entry.level === 'V' ? 'debug' : 'info';
              emitLog(lvl, entry.tag || 'Logcat', entry.message || '');
            }
          });
        } catch {}

        try {
          unsubNetwork = player.network.subscribe(recordNetworkBatch);
        } catch {}

        done(true, {
          platform: 'android',
          engineMode: 'web-wasm-skia',
          width: currentDims.width,
          height: currentDims.height,
          scale,
          bootMs,
          appName: currentAppName,
          packageId: currentPackageId,
          activity: currentActivity,
          activities: Array.isArray(d.inventory?.activities) ? d.inventory.activities : [],
        });
      });

      player.addEventListener('activity-changed', ev => {
        currentActivity = String(ev.detail?.activity || '');
        emitState('running', {
          activity: currentActivity,
          canGoBack: !!ev.detail?.canGoBack,
        });
      });

      player.addEventListener('screen', ev => {
        const now = performance.now();
        lastFrameMs = Math.round((now - lastFrameAt) * 100) / 100;
        lastFrameAt = now;
        frameCount++;
        lastScreen = ev.detail?.screen || lastScreen;
        emitStats();
      });

      player.addEventListener('error', ev => {
        const d = ev.detail || {};
        const msg = d.cause || d.message || 'Android web runtime error';
        emitLog('error', 'AndroidWeb', msg);
        emitState('error', { error: msg, kind: d.kind || 'error', phase: d.phase || 'runtime' });
        if (typeof onDiagnostics === 'function' && (d.report || d.stubs)) {
          try {
            onDiagnostics({
              text: d.report || msg,
              stubs: d.stubs || { void: [], returns: [], classes: [] },
              packageName: currentPackageId,
              activity: currentActivity,
              error: msg,
            });
          } catch {}
        }
        done(false, new Error(msg));
      });

      player.addEventListener('stopped', () => {
        emitState('stopped');
      });

      player.addEventListener('closed', () => {
        emitState('closed', { activity: '' });
      });
    });
  }

  async function applyDevicePatch(patch = {}) {
    if (!patch || typeof patch !== 'object') return { config: currentConfig, rejected: [], live: false };
    const translated = normalizePlayerPatch(patch, {
      isInitial: false,
      fallbackW: currentDims.width,
      fallbackH: currentDims.height,
    });
    currentConfig = { ...currentConfig, ...translated };
    currentDims = resolveLogicalDimensions(
      currentConfig.device,
      currentConfig.orientation || 'portrait',
      currentDims.width,
      currentDims.height
    );
    if (!player || destroyed) {
      return { config: { ...currentConfig }, width: currentDims.width, height: currentDims.height, rejected: [], live: false };
    }
    const res = await player.configure(translated);
    if (res?.config) {
      currentConfig = { ...currentConfig, ...res.config };
      currentDims = resolveLogicalDimensions(
        currentConfig.device,
        currentConfig.orientation || 'portrait',
        currentDims.width,
        currentDims.height
      );
    }
    return {
      ...res,
      width: currentDims.width,
      height: currentDims.height,
    };
  }

  async function getLayoutBounds(opts = {}) {
    if (!player || destroyed) {
      return { screen: { width: currentDims.width, height: currentDims.height }, elements: [] };
    }
    const raw = await player.layoutBounds(opts || {});
    const elements = Array.isArray(raw) ? raw : [];
    return {
      screen: { width: currentDims.width, height: currentDims.height },
      elements,
    };
  }

  async function getDiagnostics() {
    if (!player || destroyed) {
      return { text: '', stubs: { void: [], returns: [], classes: [] }, packageName: currentPackageId, activity: currentActivity };
    }
    const [text, diag, st] = await Promise.all([
      player.diagnostic().catch(() => ''),
      player.diagnostics().catch(() => null),
      player.status().catch(() => null),
    ]);
    return {
      text: text || diag?.report || '',
      stubs: diag?.stubs || { void: [], returns: [], classes: [] },
      tolerateMissing: diag?.tolerateMissing || currentConfig.tolerateMissing || 'off',
      packageName: diag?.packageName || currentPackageId,
      activity: st?.activity || currentActivity,
      status: st || null,
    };
  }

  async function reloadActivity(opts = {}) {
    if (!player || destroyed) return null;
    const mode = typeof opts === 'string'
      ? (opts === 'reopen' ? 'reopen' : 'recreate')
      : (opts?.mode === 'reopen' ? 'reopen' : 'recreate');
    return player.reloadActivity({ mode });
  }

  return {
    async loadFile(fileOrBytes, name = 'app.apk') {
      const displayName = name || fileOrBytes?.name || 'app.apk';
      let rawBuffer;
      if (fileOrBytes instanceof ArrayBuffer) {
        rawBuffer = fileOrBytes;
      } else if (ArrayBuffer.isView(fileOrBytes)) {
        rawBuffer = fileOrBytes.buffer.slice(fileOrBytes.byteOffset, fileOrBytes.byteOffset + fileOrBytes.byteLength);
      } else if (fileOrBytes && typeof fileOrBytes.arrayBuffer === 'function') {
        rawBuffer = await fileOrBytes.arrayBuffer();
      } else {
        return mountApkSource(fileOrBytes, displayName);
      }

      const { buffer, convertedFromAab } = await maybeConvertAabBuffer(rawBuffer, displayName, emitLog);
      const effectiveName = convertedFromAab ? displayName.replace(/\.aab$/i, '.apk') : displayName;
      return mountApkSource(buffer, effectiveName);
    },

    async loadDemo(url, name = '') {
      const base = globalThis.document?.baseURI || globalThis.location?.href;
      const resolvedUrl = new URL(url, base).href;
      const fileName = name || resolvedUrl.split('/').pop() || 'demo.apk';
      if (/\.aab(?:\?|#|$)/i.test(resolvedUrl) || /\.aab$/i.test(fileName)) {
        const res = await fetch(resolvedUrl, { cache: 'no-store' });
        if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${resolvedUrl}`);
        const rawBuf = await res.arrayBuffer();
        const { buffer } = await maybeConvertAabBuffer(rawBuf, fileName, emitLog);
        return mountApkSource(buffer, fileName.replace(/\.aab$/i, '.apk'));
      }
      return mountApkSource(resolvedUrl, fileName);
    },

    sendInput(ev = {}) {
      if (!player || destroyed) return;
      const type = String(ev?.type || '').toLowerCase();
      if (type === 'back') {
        player.back();
      } else if (type === 'home') {
        player.home();
      } else if (type === 'recents' || type === 'resumetask' || type === 'resume-task') {
        player.resumeTask();
      } else if (type === 'restart') {
        player.restart();
      } else if (type === 'text') {
        const text = String(ev.text ?? '');
        if (text) player.sendText(text);
      } else if (type === 'key') {
        const phase = String(ev.action ?? ev.phase ?? 'down').toLowerCase();
        if (phase === 'up' || phase === 'keyup') return;
        const key = String(ev.key ?? '');
        if (key === 'Escape' || key === 'GoBack') player.back();
        else if (key) player.sendKey(key, ev.code || '');
      }
      // Pointer, touch, scroll, and direct in-frame keyboard events are handled interactively inside the ApkPlayer iframe.
    },

    back() {
      player?.back();
    },

    home() {
      player?.home();
    },

    resumeTask() {
      player?.resumeTask();
    },

    restart() {
      player?.restart();
    },

    clearData() {
      player?.clearData();
    },

    stop() {
      if (!player || destroyed) return Promise.resolve({ stopped: true });
      return player.stop();
    },

    setDevice: applyDevicePatch,
    configure: applyDevicePatch,
    reloadActivity,
    relaunch: reloadActivity,

    async openIntent(intent = {}) {
      if (!player || destroyed) return null;
      return player.openIntent(intent || {});
    },

    async openURL(url) {
      if (!player || destroyed) return null;
      return player.openIntent({ action: 'android.intent.action.VIEW', data: String(url || '') });
    },

    async memoryWarning() {
      if (!player || destroyed) return { ok: false };
      player.memoryWarning();
      return { ok: true };
    },

    getLayoutBounds,
    layoutBounds: getLayoutBounds,

    async inspectCompose(opts = {}) {
      if (!player || destroyed) return null;
      return player.inspectCompose(opts || {});
    },

    async getViewTree(opts = {}) {
      if (!player || destroyed) return null;
      const [bounds, compose] = await Promise.all([
        getLayoutBounds({ names: true }).catch(() => ({ screen: currentDims, elements: [] })),
        player.inspectCompose(opts || {}).catch(() => null),
      ]);
      return {
        activity: currentActivity,
        packageName: currentPackageId,
        screen: bounds.screen,
        elements: bounds.elements,
        compose,
        lastScreen,
      };
    },

    getDiagnostics,
    diagnostic: async () => (await getDiagnostics()).text,

    async screenState() {
      if (!player || destroyed) return null;
      return player.screenState();
    },

    getNetworkLog() {
      return networkLog.slice();
    },

    async setNetworkRules(rules = {}) {
      if (!rules || typeof rules !== 'object') return { ok: true };
      const patch = {};
      if (rules.allowedHosts !== undefined) patch.allowedHosts = rules.allowedHosts;
      if (rules.proxyUrl !== undefined) patch.proxyUrl = rules.proxyUrl;
      if (rules.hostMap !== undefined || rules.hostRedirects !== undefined) {
        patch.hostMap = rules.hostMap ?? rules.hostRedirects;
      }
      if (rules.endpointMocks !== undefined || rules.mocks !== undefined) {
        patch.endpointMocks = rules.endpointMocks ?? rules.mocks;
      }
      if (Object.keys(patch).length === 0) return { ok: true };
      return applyDevicePatch(patch);
    },

    async screenshot(opts = {}) {
      if (!player || destroyed) return null;
      const res = await player.screenshot({ type: 'image/png', ...(opts || {}) });
      if (res instanceof Blob) return res;
      if (res && res.blob instanceof Blob) return res.blob;
      return null;
    },

    destroy() {
      if (destroyed) return;
      destroyed = true;
      teardownPlayer();
      wrapper.remove();
      if (canvas && container && canvas.parentElement === container) {
        canvas.style.display = prevCanvasDisplay;
      }
      void onFrame; // Browser mode renders interactively inside ApkPlayer iframe
    },
  };
}
