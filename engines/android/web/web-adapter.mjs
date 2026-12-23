// Client-Side Static Browser Mode Adapter for Android APKs.
// Mounts apk-web's embeddable ApkPlayer (WASM Dalvik VM + Skia CanvasKit inside a same-origin iframe + module Worker).
// Resolves all assets relative to import.meta.url so serving engines/android/web/ at /engines/android/ works seamlessly.
import { ApkPlayer } from './player/apk-player.js';

const ASSETS_BASE = new URL('./', import.meta.url).href;
const DEMO_BASE = /\/engines\/android\/web\/$/i.test(ASSETS_BASE)
  ? new URL('../../../demos/android/', import.meta.url).href
  : new URL('../../demos/android/', import.meta.url).href;

export const platform = 'android';

export function capabilities() {
  return {
    platform: 'android',
    nativeAccelerated: false,
    engineName: 'apk-web-vmcore-wasm-skia',
    modes: ['web'],
    supportedExtensions: ['.apk'],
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

export async function mountAndroidWeb({
  container = null,
  canvas = null,
  width = 390,
  height = 844,
  scale = 2,
  onLog = null,
  onState = null,
  onStats = null,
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
  let destroyed = false;
  let bootStartMs = 0;
  let bootMs = 0;
  let frameCount = 0;
  let lastFrameAt = 0;
  let lastFrameMs = 0;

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

  function teardownPlayer() {
    if (unsubLogcat) {
      try { unsubLogcat(); } catch {}
      unsubLogcat = null;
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
        assetsBase: ASSETS_BASE,
        scale: 'fit',
        config: {
          engine: 'wasm',
          device: 'phone',
        },
      });

      player.addEventListener('progress', ev => {
        const d = ev.detail || {};
        emitState('booting', { phase: d.phase, message: d.message });
      });

      player.addEventListener('ready', ev => {
        const d = ev.detail || {};
        bootMs = Math.round((performance.now() - bootStartMs) * 100) / 100;
        frameCount++;
        lastFrameAt = performance.now();
        emitLog('info', 'AndroidWeb', `Ready: ${d.packageName || name} (${d.activity || ''}) in ${bootMs}ms`);
        emitState('running', {
          appName: d.appName || d.packageName || name || 'Android App',
          packageId: d.packageName || '',
          activity: d.activity || '',
          bootMs,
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

        done(true, {
          platform: 'android',
          engineMode: 'web-wasm-skia',
          width,
          height,
          bootMs,
          appName: d.appName || d.packageName || name || 'Android App',
          packageId: d.packageName || '',
          activity: d.activity || '',
        });
      });

      player.addEventListener('activity-changed', ev => {
        emitState('running', { activity: ev.detail?.activity || '' });
      });

      player.addEventListener('screen', () => {
        const now = performance.now();
        lastFrameMs = Math.round((now - lastFrameAt) * 100) / 100;
        lastFrameAt = now;
        frameCount++;
        emitStats();
      });

      player.addEventListener('error', ev => {
        const msg = ev.detail?.message || 'Android web runtime error';
        emitLog('error', 'AndroidWeb', msg);
        emitState('error', { error: msg });
        done(false, new Error(msg));
      });

      player.addEventListener('stopped', () => {
        emitState('stopped');
      });
    });
  }

  return {
    async loadFile(fileOrBytes, name = 'app.apk') {
      let source = fileOrBytes;
      if (ArrayBuffer.isView(fileOrBytes)) {
        source = fileOrBytes.buffer.slice(fileOrBytes.byteOffset, fileOrBytes.byteOffset + fileOrBytes.byteLength);
      }
      return mountApkSource(source, name || fileOrBytes?.name || 'app.apk');
    },

    async loadDemo(url, name = '') {
      const base = globalThis.document?.baseURI || globalThis.location?.href;
      const resolvedUrl = new URL(url, base).href;
      return mountApkSource(resolvedUrl, name || resolvedUrl.split('/').pop() || 'demo.apk');
    },

    sendInput(ev = {}) {
      if (!player || destroyed) return;
      const type = String(ev?.type || '').toLowerCase();
      if (type === 'back' || (type === 'key' && ev.key === 'Escape')) {
        player.back();
      } else if (type === 'home' || type === 'restart') {
        player.restart();
      }
      // Pointer, touch, scroll, and keyboard events are handled directly by the interactive ApkPlayer frame.
    },

    back() {
      player?.back();
    },

    restart() {
      player?.restart();
    },

    async screenshot() {
      if (!player || destroyed) return null;
      return player.screenshot({ type: 'image/png' });
    },

    destroy() {
      if (destroyed) return;
      destroyed = true;
      teardownPlayer();
      wrapper.remove();
      if (canvas && container && canvas.parentElement === container) {
        canvas.style.display = prevCanvasDisplay;
      }
    },
  };
}
