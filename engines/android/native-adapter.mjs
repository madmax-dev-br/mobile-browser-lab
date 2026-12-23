// Native Host Android APK Execution Adapter (macOS + Linux, zero DOM, zero Chromium, zero npm deps).
// Executes real .apk files on apk-web's WASM Dalvik VM Core (SIMD128+Tail-Call core-tc-unshared.wasm)
// + AOSP 13 framework.dex + Skia CanvasKit CPU rasterizer + ICU + Minikin + SQLite + BoringSSL/Conscrypt
// + direct Node.js native HTTP/HTTPS networking (no CORS restrictions).
import { readFile, stat } from 'node:fs/promises';
import { readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WEB_DIR = path.join(__dirname, 'web');
const DEMOS_DIR = path.join(__dirname, 'demos');

// Shared revision suffix matching the extracted dist runtime graph (prevents duplicate ESM module instances).
const REV = 'c69b9d5d6e0e';
const Q = `?v=${REV}`;

// Pre-populate __apkDataCache BEFORE importing runtime modules so lazy JSON tables load instantly from disk (no XHR).
function primeDataTables() {
  const cache = (globalThis.__apkDataCache ??= new Map());
  const dataDirUrl = new URL('./web/runtime/data/', import.meta.url);
  for (const name of ['framework-constants.json', 'hidden-member-tables.json', 'ca-certificates.json']) {
    const key = new URL(`${name}${Q}`, dataDirUrl).href;
    if (!cache.has(key)) {
      const filePath = path.join(WEB_DIR, 'runtime/data', name);
      cache.set(key, readFileSync(filePath, 'utf8'));
    }
  }
}
primeDataTables();

// Dynamic-consistent ESM imports sharing the exact ?v=REV module graph with dist/runtime/*.js
const [
  { loadAPK },
  { FrameworkProvider },
  { FrameworkResourceProvider },
  { ResourceConfigProvider },
  { SkiaProvider },
  { IcuBreakProvider },
  { SqliteProvider },
  { TzdataProvider },
  { ZlibProvider },
  { IcuConverterProvider },
  { JavacryptoProvider },
  { resolveDevice },
  { dispatchPointer, pressView, ACTION_DOWN, ACTION_UP, ACTION_MOVE, ACTION_SCROLL },
  { createComposeSemanticsDriver },
  { isComposeOwner },
  { disposeRegex },
  { disposeColorFilters },
  { disposeRenderNodes },
  { disposeTextLayout },
  { disposeGles },
  { launcherInfo },
  { attachWasmEngine },
  { CORE_SIMD_TC_SUPPORTED },
] = await Promise.all([
  import(`./web/runtime/apk-loader.js${Q}`),
  import(`./web/runtime/framework-provider.js${Q}`),
  import(`./web/runtime/framework-resource-provider.js${Q}`),
  import(`./web/runtime/resource-config-provider.js${Q}`),
  import(`./web/runtime/skia-provider.js${Q}`),
  import(`./web/runtime/icu-break-provider.js${Q}`),
  import(`./web/runtime/sqlite-native.js${Q}`),
  import(`./web/runtime/java-time-native.js${Q}`),
  import(`./web/runtime/zip-native.js${Q}`),
  import(`./web/runtime/icu-converter-native.js${Q}`),
  import(`./web/runtime/javacrypto-native.js${Q}`),
  import(`./web/runtime/device-profile.js${Q}`),
  import(`./web/runtime/pointer-input-host.js${Q}`),
  import(`./web/runtime/compose-semantics.js${Q}`),
  import(`./web/runtime/compose-owner.js${Q}`),
  import(`./web/runtime/regex-native.js${Q}`),
  import(`./web/runtime/color-filter-native.js${Q}`),
  import(`./web/runtime/rendernode-native.js${Q}`),
  import(`./web/runtime/text-layout-native.js${Q}`),
  import(`./web/runtime/gles-native.js${Q}`),
  import(`./web/runtime/launcher-info.js${Q}`),
  import(`./web/vmcore/js/host-bridge.js${Q}`),
  import(`./web/vmcore/js/attach.js${Q}`),
]);

import { compositeSnapshotRgba, encodeRgbaToPng, hitTestSnapshot, findScrollableView } from './compositor.mjs';

export const platform = 'android';

const DEMO_SPECS = [
  {
    id: 'android-dashboard',
    name: 'Android Dashboard (XML)',
    fileName: 'xml-dashboard.apk',
    description: 'Interactive Android XML dashboard with cards, metrics, EditText form, Switch/CheckBox, progress bar, ScrollView, and multi-Activity navigation.',
  },
  {
    id: 'android-navigation',
    name: 'Android Counter & Nav',
    fileName: 'xml-navigation.apk',
    description: 'Ultra-fast Android XML counter with Intent extras, second Detail Activity, and Back stack state preservation.',
  },
];

function buildDemoList() {
  const demos = [];
  for (const spec of DEMO_SPECS) {
    const absPath = path.join(DEMOS_DIR, spec.fileName);
    try {
      const s = statSync(absPath);
      demos.push({
        id: spec.id,
        name: spec.name,
        fileName: spec.fileName,
        path: absPath,
        sizeBytes: s.size,
        description: spec.description,
      });
    } catch {
      // Demo fixture absent
    }
  }
  return demos;
}

export function capabilities() {
  return {
    platform: 'android',
    nativeAccelerated: true,
    engineName: CORE_SIMD_TC_SUPPORTED ? 'apk-web-vmcore-wasm-simd-tc-skia' : 'apk-web-vmcore-wasm-skia',
    modes: ['native', 'web'],
    supportedExtensions: ['.apk'],
    demos: buildDemoList(),
  };
}

/** Checks if buffer (Uint8Array/Buffer/ArrayBuffer) is a ZIP containing AndroidManifest.xml or classes.dex. */
function isApkZipBuffer(raw) {
  const bytes = raw instanceof Uint8Array
    ? raw
    : raw instanceof ArrayBuffer
      ? new Uint8Array(raw)
      : ArrayBuffer.isView(raw)
        ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
        : null;
  if (!bytes || bytes.length < 22) return false;
  // ZIP local file header magic: PK\x03\x04
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b || bytes[2] !== 0x03 || bytes[3] !== 0x04) return false;

  // Scan End-of-Central-Directory (fast O(1) lookup at tail of archive)
  const minEocd = Math.max(0, bytes.length - 65557);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= minEocd; i--) {
    if (bytes[i] === 0x50 && bytes[i + 1] === 0x4b && bytes[i + 2] === 0x05 && bytes[i + 3] === 0x06) {
      eocd = i;
      break;
    }
  }
  if (eocd >= 0) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const cdCount = view.getUint16(eocd + 10, true);
    const cdOffset = view.getUint32(eocd + 16, true);
    let pos = cdOffset;
    const decoder = new TextDecoder('utf-8');
    let hasAndroidMarker = false;
    for (let n = 0; n < cdCount && pos + 46 <= bytes.length; n++) {
      if (bytes[pos] !== 0x50 || bytes[pos + 1] !== 0x4b || bytes[pos + 2] !== 0x01 || bytes[pos + 3] !== 0x02) break;
      const nameLen = view.getUint16(pos + 28, true);
      const extraLen = view.getUint16(pos + 30, true);
      const commentLen = view.getUint16(pos + 32, true);
      if (pos + 46 + nameLen > bytes.length) break;
      const name = decoder.decode(bytes.subarray(pos + 46, pos + 46 + nameLen));
      if (name === 'AndroidManifest.xml' || name === 'classes.dex') {
        hasAndroidMarker = true;
        break;
      }
      pos += 46 + nameLen + extraLen + commentLen;
    }
    return hasAndroidMarker;
  }

  // Fallback scan of first local file headers
  const headText = Buffer.from(bytes.subarray(0, Math.min(bytes.length, 65536))).toString('latin1');
  return headText.includes('AndroidManifest.xml') || headText.includes('classes.dex');
}

export function detect(bufferOrPath, fileName = '') {
  const name = String(fileName || (typeof bufferOrPath === 'string' ? bufferOrPath : '')).toLowerCase();
  if (name.endsWith('.apk')) return true;
  if (name.endsWith('.ipa') || name.endsWith('.app') || name.endsWith('.app.zip')) return false;

  if (bufferOrPath && typeof bufferOrPath !== 'string') {
    return isApkZipBuffer(bufferOrPath);
  }
  if (typeof bufferOrPath === 'string' && bufferOrPath) {
    try {
      const data = readFileSync(bufferOrPath);
      return isApkZipBuffer(data);
    } catch {
      return false;
    }
  }
  return false;
}

// ---- Shared Process-Wide Warm Asset Providers (instant repeat session boot!) --------------------------------

const WEB_URL = new URL('./web/', import.meta.url);

async function localFileFetch(input) {
  const url = input instanceof URL ? new URL(input.href) : new URL(String(input), WEB_URL);
  if (url.protocol === 'file:') {
    url.search = '';
    url.hash = '';
    const bytes = await readFile(url);
    return new Response(bytes, { status: 200, headers: { 'content-length': String(bytes.byteLength) } });
  }
  return globalThis.fetch(url);
}

let sharedEnvPromise = null;

function getSharedEnvironment() {
  return (sharedEnvPromise ??= (async () => {
    const coreFile = CORE_SIMD_TC_SUPPORTED ? 'vmcore/core-tc-unshared.wasm' : 'vmcore/core-unshared.wasm';
    const coreVariant = CORE_SIMD_TC_SUPPORTED ? 'simd-tc' : 'base';

    const coreModulePromise = readFile(new URL(coreFile, WEB_URL)).then(bytes => WebAssembly.compile(bytes));

    const frameworkProvider = new FrameworkProvider({
      url: new URL('framework-aosp/framework.dex', WEB_URL),
      provenanceURL: new URL('framework-aosp/runtime-provenance.json', WEB_URL),
      fetchImpl: localFileFetch,
    });

    const frameworkResourceProvider = new FrameworkResourceProvider({
      url: new URL('framework-resources/framework-resources.bin', WEB_URL),
      provenanceURL: new URL('framework-resources/bin-provenance.json', WEB_URL),
      xmlIndexURL: new URL('framework-resources/framework-xml-index.json', WEB_URL),
      xmlDataURL: new URL('framework-resources/framework-xml.bin.gz', WEB_URL),
      ninePatchURL: new URL('framework-resources/framework-ninepatch.json.gz', WEB_URL),
      fetchImpl: localFileFetch,
    });

    const resourceConfigProvider = new ResourceConfigProvider({
      url: new URL('framework-aosp/native-config/resource-config.wasm', WEB_URL),
      provenanceURL: new URL('framework-aosp/native-config/provenance.json', WEB_URL),
      fetchImpl: localFileFetch,
    });

    const skiaProvider = new SkiaProvider({
      baseURL: new URL('vendor/canvaskit/0.42.0/', WEB_URL),
      fetchImpl: localFileFetch,
    });

    const icuBreakProvider = new IcuBreakProvider({
      baseURL: new URL('vendor/icu/70.1/', WEB_URL),
      fetchImpl: localFileFetch,
    });
    const icuConverterProvider = new IcuConverterProvider({
      baseURL: new URL('vendor/icu/70.1/', WEB_URL),
      fetchImpl: localFileFetch,
    });
    const sqliteProvider = new SqliteProvider({
      baseURL: new URL('vendor/sqlite/', WEB_URL),
      fetchImpl: localFileFetch,
    });
    const tzdataProvider = new TzdataProvider({
      baseURL: new URL('vendor/tzdata/', WEB_URL),
      fetchImpl: localFileFetch,
    });
    const zlibProvider = new ZlibProvider({
      baseURL: new URL('vendor/zlib/', WEB_URL),
      fetchImpl: localFileFetch,
    });

    const jcBase = new URL('vendor/native-libs/wasm32/javacrypto/', WEB_URL);
    const javacryptoProvider = new JavacryptoProvider({
      provenance: JSON.parse(await readFile(new URL('provenance.json', jcBase), 'utf8')),
      baseURL: jcBase,
      fetchSync: url => {
        const clean = new URL(url);
        clean.search = '';
        clean.hash = '';
        return new Uint8Array(readFileSync(clean));
      },
    });

    // All AOSP optional profiles (loaded lazily by loadAPK only when an app references them; layouts pre-warmed)
    const profileNames = [
      'layouts', 'configuration', 'speech', 'telephony', 'services', 'apache-http',
      'accounts', 'media', 'concurrent', 'invoke', 'net', 'apache-boot', 'color',
    ];
    const frameworkProfileProviders = {};
    for (const name of profileNames) {
      frameworkProfileProviders[name] = new FrameworkProvider({
        url: new URL(`framework-aosp/profiles/${name}/framework.dex`, WEB_URL),
        provenanceURL: new URL(`framework-aosp/profiles/${name}/runtime-provenance.json`, WEB_URL),
        filename: `framework-aosp/profiles/${name}/framework.dex`,
        fetchImpl: localFileFetch,
      });
    }

    // Load critical path in parallel
    const [coreModule, frameworkResources, resourceConfiguration] = await Promise.all([
      coreModulePromise,
      frameworkResourceProvider.load(),
      resourceConfigProvider.load(),
      frameworkProvider.load(),
      frameworkProfileProviders.layouts.load(),
      skiaProvider.load(),
    ]);

    return {
      coreModule,
      coreVariant,
      frameworkProvider,
      frameworkResources,
      resourceConfiguration,
      skiaProvider,
      icuBreakProvider,
      icuConverterProvider,
      sqliteProvider,
      tzdataProvider,
      zlibProvider,
      javacryptoProvider,
      frameworkProfileProviders,
    };
  })().catch(err => {
    sharedEnvPromise = null;
    throw err;
  }));
}

export async function prewarm() {
  const t0 = performance.now();
  await getSharedEnvironment();
  return { ok: true, platform: 'android', warmupMs: Math.round(performance.now() - t0) };
}

// ---- VM Event Draining --------------------------------------------------------------------------------------

function drainVMEvents(runtime, { settle = true, maxFrames = 30 } = {}) {
  let waited = 0;
  let frames = 0;
  for (let i = 0; i < 128; i++) {
    const result = runtime.platform.drainEvents(runtime);
    if (result.processed && result.nextDelay === 0) continue;
    if (settle && result.nextDelay > 0 && result.nextDelay <= 25 && frames < maxFrames && waited + result.nextDelay <= 600) {
      runtime.platform.clock.skip(result.nextDelay);
      waited += result.nextDelay;
      frames++;
      continue;
    }
    break;
  }
  runtime.steps = 0;
  return runtime.snapshot();
}

function parseLogLine(line) {
  const m = /^LOG ([VDIWEAF]) ([^:]+): (.*)$/.exec(line);
  if (m) {
    const map = { V: 'debug', D: 'debug', I: 'info', W: 'warn', E: 'error', A: 'error', F: 'error' };
    return { level: map[m[1]] || 'info', tag: m[2].trim(), message: m[3] };
  }
  if (/^(VMCORE|ACTIVITY|EVENT|NETWORK|RENDER|FATAL|EXCEPTION|ERROR)/i.test(line)) {
    const sp = line.indexOf(' ');
    const tag = sp > 0 ? line.slice(0, sp) : 'AndroidVM';
    const level = /FATAL|ERROR|EXCEPTION/i.test(tag) ? 'error' : 'info';
    return { level, tag, message: sp > 0 ? line.slice(sp + 1) : line };
  }
  return null;
}

// ---- Shared Session Contract --------------------------------------------------------------------------------

export async function createSession({
  inputPath,
  bytes,
  fileName = 'app.apk',
  width = 390,
  height = 844,
  scale = 2,
  headless = true,
  onFrame = null,
  onLog = null,
  onState = null,
  tolerateMissing = 'off',
  darkTheme = false,
} = {}) {
  const sessionWidth = Math.max(120, Math.min(2048, Math.round(Number(width) || 390)));
  const sessionHeight = Math.max(120, Math.min(2048, Math.round(Number(height) || 844)));
  const sessionScale = Number.isFinite(scale) && scale > 0 ? scale : 2;

  let runtime = null;
  let inventory = null;
  let composeSemantics = null;
  let currentSnapshot = null;
  let cachedFrame = null;
  let snapshotRevision = 0;
  let frameSeq = 0;
  let frameCount = 0;
  let bootMs = 0;
  let lastFrameMs = 0;
  let engineMode = 'native-wasm-skia';
  let appName = path.basename(fileName || inputPath || 'Android App', '.apk');
  let packageId = '';
  let started = false;
  let stopped = false;
  let pumpTimer = null;
  let focusedInputViewId = null;
  let activePointer = null;
  const frameTimes = [];

  const emitLog = (level, tag, message) => {
    if (stopped || typeof onLog !== 'function') return;
    try {
      onLog({ level, tag, message: String(message), timestampMs: Date.now() });
    } catch { /* ignore subscriber error */ }
  };

  const emitState = (state, extra = {}) => {
    if (stopped || typeof onState !== 'function') return;
    try {
      onState({ platform: 'android', state, appName, packageId, activity: currentSnapshot?.activityName ?? null, ...extra });
    } catch { /* ignore subscriber error */ }
  };

  function renderCurrentFrame({ format = 'rgba', force = false } = {}) {
    if (!currentSnapshot) {
      const empty = new Uint8Array(sessionWidth * sessionHeight * 4);
      return {
        width: sessionWidth,
        height: sessionHeight,
        format: format === 'png' ? 'png' : 'rgba',
        data: format === 'png' ? encodeRgbaToPng(empty, sessionWidth, sessionHeight, runtime?.skia) : empty,
        seq: frameSeq,
        timestampMs: Date.now(),
        renderMs: 0,
      };
    }

    if (!force && cachedFrame && cachedFrame.revision === snapshotRevision && cachedFrame.format === format) {
      return cachedFrame.frame;
    }

    const t0 = performance.now();
    const { width: fw, height: fh, pixels } = compositeSnapshotRgba(currentSnapshot, {
      width: sessionWidth,
      height: sessionHeight,
      skia: runtime?.skia ?? null,
      darkTheme,
    });
    let data = pixels;
    let outFormat = 'rgba';
    if (format === 'png') {
      data = encodeRgbaToPng(pixels, fw, fh, runtime?.skia ?? null);
      outFormat = 'png';
    }
    const renderMs = Math.round((performance.now() - t0) * 100) / 100;
    lastFrameMs = renderMs;
    frameSeq++;
    frameCount++;

    const now = performance.now();
    frameTimes.push(now);
    while (frameTimes.length > 30 && now - frameTimes[0] > 2000) frameTimes.shift();

    const frame = {
      width: fw,
      height: fh,
      format: outFormat,
      data,
      seq: frameSeq,
      timestampMs: Date.now(),
      renderMs,
    };
    cachedFrame = { revision: snapshotRevision, format: outFormat, frame };
    return frame;
  }

  function pushFrame() {
    if (stopped || typeof onFrame !== 'function') return;
    const frame = renderCurrentFrame({ format: 'rgba' });
    try {
      onFrame(frame);
    } catch { /* ignore */ }
  }

  function armPump() {
    if (stopped || !runtime || !runtime.activity) return;
    if (pumpTimer) {
      clearTimeout(pumpTimer);
      pumpTimer = null;
    }
    const nextDelay = runtime.platform.nextEventDelay?.() ?? null;
    if (nextDelay === null || !Number.isFinite(nextDelay)) return;
    const delay = Math.max(4, Math.min(2000, Math.round(nextDelay)));
    pumpTimer = setTimeout(() => {
      pumpTimer = null;
      if (stopped || !runtime || !runtime.activity) return;
      try {
        const res = runtime.platform.drainEvents(runtime);
        runtime.steps = 0;
        if (res.processed) {
          currentSnapshot = runtime.snapshot();
          snapshotRevision++;
          pushFrame();
        }
      } catch (err) {
        emitLog('error', 'AndroidVM', err?.message ?? String(err));
      }
      armPump();
    }, delay);
    pumpTimer.unref?.();
  }

  async function resolveApkBytes() {
    if (bytes) {
      if (bytes instanceof ArrayBuffer) return bytes.slice(0);
      if (ArrayBuffer.isView(bytes)) return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    }
    if (inputPath) {
      const buf = await readFile(inputPath);
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    }
    throw new Error('Android createSession requires `inputPath` or `bytes`.');
  }

  function ensureRunning() {
    if (stopped) throw new Error('Android session has been stopped.');
    if (!started || !runtime) throw new Error('Android session has not been started yet.');
  }

  function performTapAt(x, y) {
    const hit = hitTestSnapshot(currentSnapshot, x, y, sessionWidth, sessionHeight);
    if (!hit) return false;

    const { chain, dpX, dpY } = hit;

    // 1. Check if inside a Jetpack Compose owner or touchInput-driven list/widget
    for (const item of chain) {
      const v = item.view;
      const isCompose = runtime.heap.has(v.id) && isComposeOwner(runtime, runtime.object({ ref: v.id }).type);
      if (isCompose) {
        const t = performance.now();
        dispatchPointer(runtime, { ownerViewId: v.id, action: ACTION_DOWN, x: item.localX, y: item.localY, t });
        drainVMEvents(runtime, { settle: false });
        dispatchPointer(runtime, { ownerViewId: v.id, action: ACTION_UP, x: item.localX, y: item.localY, t: t + 24 });
        return true;
      }
    }

    // 2. Classic Android View controls (CheckBox/Switch, EditText, Button, clickable View/ViewGroup)
    for (const item of chain) {
      const v = item.view;
      if (v.enabled === false) continue;

      if (v.kind === 'check') {
        try { pressView(runtime, { id: v.id, pressed: true, x: item.localX, y: item.localY }); } catch {}
        runtime.platform.checkInput(runtime, v.id, !v.checked);
        try { pressView(runtime, { id: v.id, pressed: false }); } catch {}
        return true;
      }

      if (v.kind === 'input') {
        focusedInputViewId = v.id;
        try {
          runtime.dispatch(
            { owner: 'Landroid/view/View;', name: 'requestFocus', signature: '()Z', parameters: [], result: 'Z' },
            [{ ref: v.id }],
            'virtual'
          );
        } catch {}
        return true;
      }

      if (v.kind === 'button' || v.hasClickListener || (v.clickable && !v.selfScroll)) {
        focusedInputViewId = null;
        try { pressView(runtime, { id: v.id, pressed: true, x: item.localX, y: item.localY }); } catch {}
        runtime.click(v.id);
        try { pressView(runtime, { id: v.id, pressed: false }); } catch {}
        return true;
      }
    }

    // 3. Fallback: deliver real MotionEvent to a touchInput owner if any
    for (const item of chain) {
      const v = item.view;
      if (v.touchInput && runtime.heap.has(v.id)) {
        const t = performance.now();
        dispatchPointer(runtime, { ownerViewId: v.id, action: ACTION_DOWN, x: item.localX, y: item.localY, t });
        dispatchPointer(runtime, { ownerViewId: v.id, action: ACTION_UP, x: item.localX, y: item.localY, t: t + 24 });
        return true;
      }
    }

    return false;
  }

  function performScroll(x, y, dx, dy) {
    const hit = (Number.isFinite(x) && Number.isFinite(y))
      ? hitTestSnapshot(currentSnapshot, x, y, sessionWidth, sessionHeight)
      : null;

    // 1. Compose ScrollBy or wheel dispatch
    if (hit) {
      for (const item of hit.chain) {
        const v = item.view;
        const isCompose = runtime.heap.has(v.id) && isComposeOwner(runtime, runtime.object({ ref: v.id }).type);
        if (isCompose) {
          dispatchPointer(runtime, { ownerViewId: v.id, action: ACTION_SCROLL, x: item.localX, y: item.localY, t: performance.now(), dx, dy });
          return true;
        }
        if (v.kind === 'scroll' || v.selfScroll) {
          return scrollAndroidView(v, dx, dy);
        }
      }
    }

    // 2. Fallback to primary scrollable container in the active window
    const fallback = findScrollableView(currentSnapshot);
    if (fallback) return scrollAndroidView(fallback, dx, dy);
    return false;
  }

  function scrollAndroidView(view, dx, dy) {
    const viewHeight = view.bounds ? (view.bounds.bottom - view.bounds.top) : sessionHeight;
    const viewWidth = view.bounds ? (view.bounds.right - view.bounds.left) : sessionWidth;
    let contentH = viewHeight;
    let contentW = viewWidth;
    for (const c of view.children ?? []) {
      if (c.bounds) {
        contentH = Math.max(contentH, c.bounds.bottom);
        contentW = Math.max(contentW, c.bounds.right);
      }
    }
    const maxY = Math.max(0, contentH - viewHeight);
    const maxX = Math.max(0, contentW - viewWidth);
    const nextX = Math.max(0, Math.min(maxX, Math.round((view.scrollX || 0) + (Number(dx) || 0))));
    const nextY = Math.max(0, Math.min(maxY, Math.round((view.scrollY || 0) + (Number(dy) || 0))));
    runtime.dispatch(
      { owner: 'Landroid/view/View;', name: 'scrollTo', parameters: ['I', 'I'], result: 'V', signature: '(II)V' },
      [{ ref: view.id }, nextX, nextY],
      'virtual'
    );
    return true;
  }

  function findViewById(roots, id) {
    for (const r of roots ?? []) {
      if (r.id === id) return r;
      const found = findViewById(r.children, id);
      if (found) return found;
    }
    return null;
  }

  function performKeyInput(key, code) {
    if (key === 'Escape' || key === 'GoBack' || code === 'BrowserBack') {
      runtime.back();
      return true;
    }

    // Try focused native EditText first
    if (focusedInputViewId !== null && runtime.heap.has(focusedInputViewId)) {
      const view = findViewById(currentSnapshot?.views, focusedInputViewId);
      if (view && view.kind === 'input') {
        const cur = String(view.text ?? '');
        let next = cur;
        if (key === 'Backspace') next = cur.slice(0, -1);
        else if (key === 'Enter') next = cur + '\n';
        else if (typeof key === 'string' && key.length === 1) next = cur + key;
        else return false;
        runtime.platform.setInput(runtime, focusedInputViewId, next);
        return true;
      }
    }

    // Try Compose IME InputConnection
    const ime = runtime.platform.inputMethodService;
    if (ime?.connected && ime.servedView) {
      let op = null;
      if (key === 'Backspace') op = { kind: 'deleteBackward' };
      else if (key === 'Delete') op = { kind: 'deleteForward' };
      else if (key === 'Enter') op = { kind: 'enter' };
      else if (typeof key === 'string' && key.length === 1) op = { kind: 'commit', text: key };
      if (op) {
        const res = ime.imeEdit(runtime, ime.servedView, op);
        return !!res?.handled;
      }
    }
    return false;
  }

  const session = {
    async start() {
      if (started) {
        return { width: sessionWidth, height: sessionHeight, appName, packageId, bootMs, engineMode, platform: 'android' };
      }
      const t0 = performance.now();
      emitState('booting');

      const [env, apkBuffer] = await Promise.all([getSharedEnvironment(), resolveApkBytes()]);
      engineMode = env.coreVariant === 'simd-tc' ? 'native-wasm-simd-tc-skia' : 'native-wasm-skia';

      const device = resolveDevice({
        screen: 'custom',
        customScreen: { width: sessionWidth, height: sessionHeight, unit: 'dp' },
        darkTheme: !!darkTheme,
        network: { allowedHosts: ['*'], proxyUrl: '', hostMap: [] },
      });

      const loaded = await loadAPK(apkBuffer, {
        engine: 'wasm',
        device,
        tolerateMissing,
        enableLayoutProfile: true,
        forceSkia: true,
        frameworkProvider: env.frameworkProvider,
        frameworkResources: env.frameworkResources,
        resourceConfiguration: env.resourceConfiguration,
        skiaProvider: env.skiaProvider,
        icuBreakProvider: env.icuBreakProvider,
        icuConverterProvider: env.icuConverterProvider,
        sqliteProvider: env.sqliteProvider,
        tzdataProvider: env.tzdataProvider,
        zlibProvider: env.zlibProvider,
        javacryptoProvider: env.javacryptoProvider,
        frameworkProfileProviders: env.frameworkProfileProviders,
      });

      runtime = loaded.runtime;
      inventory = loaded.inventory;
      packageId = inventory.packageName || '';

      // Hook real Logcat + lifecycle messages
      const origRecord = runtime.record.bind(runtime);
      runtime.record = line => {
        const parsed = parseLogLine(String(line));
        if (parsed) emitLog(parsed.level, parsed.tag, parsed.message);
        return origRecord(line);
      };

      // Attach precompiled WASM Dalvik core
      await attachWasmEngine(runtime, { module: env.coreModule, shared: false });
      runtime.coreVariant = env.coreVariant;
      runtime.contentRasterOptions = { transport: 'rgba' };
      runtime.layerPixels = true;
      runtime.layerRasterOptions = { transport: 'rgba' };
      runtime.gcEnabled = true;
      runtime.platform.hostEventLoop = true;
      runtime.platform.onExternalActivity = () => armPump();

      composeSemantics = createComposeSemanticsDriver(runtime);

      // Extract real Android application label
      try {
        const info = launcherInfo(runtime);
        if (info?.label && info.label !== packageId) appName = info.label;
        else if (packageId) appName = packageId.split('.').pop();
      } catch {
        if (packageId) appName = packageId.split('.').pop();
      }

      // Launch main Activity and drain initial layout/draw frames
      runtime.launch();
      currentSnapshot = drainVMEvents(runtime, { settle: true });
      snapshotRevision++;
      started = true;
      bootMs = Math.round((performance.now() - t0) * 100) / 100;

      emitLog('info', 'AndroidEngine', `Booted ${appName} (${packageId}) on WASM ${env.coreVariant} in ${bootMs}ms`);
      emitState('running', { bootMs, engineMode });

      // Render & push first frame
      const firstFrame = renderCurrentFrame({ format: 'rgba' });
      if (typeof onFrame === 'function') {
        try { onFrame(firstFrame); } catch { /* ignore */ }
      }
      armPump();

      return {
        width: sessionWidth,
        height: sessionHeight,
        appName,
        packageId,
        bootMs,
        engineMode,
        platform: 'android',
      };
    },

    async getFrame(opts = {}) {
      ensureRunning();
      const format = opts?.format === 'png' ? 'png' : 'rgba';
      return renderCurrentFrame({ format });
    },

    async sendInput(event = {}) {
      ensureRunning();
      if (!event || typeof event !== 'object') return { handled: false };
      const type = String(event.type || '').toLowerCase();
      const x = Number(event.x);
      const y = Number(event.y);
      const dx = Number(event.dx) || 0;
      const dy = Number(event.dy) || 0;
      let handled = false;
      let mutated = true;

      try {
        runtime.steps = 0;
        if (type === 'tap') {
          handled = performTapAt(x, y);
        } else if (type === 'pointerdown') {
          const hit = hitTestSnapshot(currentSnapshot, x, y, sessionWidth, sessionHeight);
          activePointer = { startX: x, startY: y, lastX: x, lastY: y, moved: false, composeOwnerId: null, originX: 0, originY: 0 };
          if (hit) {
            for (const item of hit.chain) {
              if (runtime.heap.has(item.view.id) && isComposeOwner(runtime, runtime.object({ ref: item.view.id }).type)) {
                activePointer.composeOwnerId = item.view.id;
                activePointer.originX = item.left;
                activePointer.originY = item.top;
                dispatchPointer(runtime, { ownerViewId: item.view.id, action: ACTION_DOWN, x: item.localX, y: item.localY, t: performance.now() });
                handled = true;
                break;
              }
            }
          }
          if (!handled) mutated = false;
        } else if (type === 'pointermove') {
          if (activePointer) {
            const stepDx = x - activePointer.lastX;
            const stepDy = y - activePointer.lastY;
            const totalDist = Math.hypot(x - activePointer.startX, y - activePointer.startY);
            if (totalDist >= 10) activePointer.moved = true;
            activePointer.lastX = x;
            activePointer.lastY = y;
            if (activePointer.composeOwnerId !== null) {
              dispatchPointer(runtime, {
                ownerViewId: activePointer.composeOwnerId,
                action: ACTION_MOVE,
                x: x - activePointer.originX,
                y: y - activePointer.originY,
                t: performance.now(),
              });
              handled = true;
            } else if (activePointer.moved && (Math.abs(stepDx) >= 1 || Math.abs(stepDy) >= 1)) {
              handled = performScroll(x, y, -stepDx, -stepDy);
            } else {
              mutated = false;
            }
          } else {
            mutated = false;
          }
        } else if (type === 'pointerup') {
          const prev = activePointer;
          activePointer = null;
          if (prev?.composeOwnerId !== null && prev?.composeOwnerId !== undefined) {
            dispatchPointer(runtime, {
              ownerViewId: prev.composeOwnerId,
              action: ACTION_UP,
              x: x - prev.originX,
              y: y - prev.originY,
              t: performance.now(),
            });
            handled = true;
          } else if (!prev?.moved) {
            handled = performTapAt(x, y);
          } else {
            mutated = false;
          }
        } else if (type === 'swipe') {
          const hit = hitTestSnapshot(currentSnapshot, x, y, sessionWidth, sessionHeight);
          const composeItem = hit?.chain.find(item => runtime.heap.has(item.view.id) && isComposeOwner(runtime, runtime.object({ ref: item.view.id }).type));
          if (composeItem) {
            let t = performance.now();
            dispatchPointer(runtime, { ownerViewId: composeItem.view.id, action: ACTION_DOWN, x: composeItem.localX, y: composeItem.localY, t });
            for (let i = 1; i <= 5; i++) {
              t += 16;
              dispatchPointer(runtime, { ownerViewId: composeItem.view.id, action: ACTION_MOVE, x: composeItem.localX + (dx * i) / 5, y: composeItem.localY + (dy * i) / 5, t });
            }
            dispatchPointer(runtime, { ownerViewId: composeItem.view.id, action: ACTION_UP, x: composeItem.localX + dx, y: composeItem.localY + dy, t: t + 16 });
            handled = true;
          } else {
            handled = performScroll(x, y, -dx, -dy);
          }
        } else if (type === 'scroll') {
          handled = performScroll(x, y, dx, dy);
        } else if (type === 'key') {
          handled = performKeyInput(event.key, event.code);
        } else if (type === 'back') {
          runtime.back();
          handled = true;
        } else if (type === 'home') {
          if (typeof runtime.home === 'function') runtime.home();
          else runtime.launch();
          handled = true;
        } else {
          mutated = false;
        }

        if (mutated) {
          currentSnapshot = drainVMEvents(runtime, { settle: true });
          snapshotRevision++;
          pushFrame();
          emitState('running');
          armPump();
        }
      } catch (err) {
        emitLog('error', 'AndroidInput', err?.message ?? String(err));
        return { handled: false, error: err?.message ?? String(err) };
      }

      return { handled, activity: currentSnapshot?.activityName ?? null };
    },

    getStats() {
      let fps = 0;
      if (frameTimes.length >= 2) {
        const span = frameTimes[frameTimes.length - 1] - frameTimes[0];
        if (span > 0) fps = Math.round(((frameTimes.length - 1) / (span / 1000)) * 10) / 10;
      }
      const rss = typeof process !== 'undefined' && process.memoryUsage ? process.memoryUsage().rss : 0;
      const wasmLive = runtime?.wasm?.memoryInfo?.() ?? null;
      const memBytes = rss || ((wasmLive ? (wasmLive.liveBytes + wasmLive.metaBytes) : 0) + (runtime?.skia?.CanvasKit?.HEAPU8?.buffer?.byteLength ?? 0));
      return {
        platform: 'android',
        engineMode,
        bootMs,
        frameCount,
        lastFrameMs,
        fps,
        memBytes,
      };
    },

    async stop() {
      if (stopped) return;
      stopped = true;
      if (pumpTimer) {
        clearTimeout(pumpTimer);
        pumpTimer = null;
      }
      if (runtime) {
        try { runtime.wasm?.dispose?.(); } catch {}
        try { disposeRegex(runtime); } catch {}
        try { disposeColorFilters(runtime); } catch {}
        try { disposeRenderNodes(runtime); } catch {}
        try { disposeTextLayout(runtime); } catch {}
        try { disposeGles(runtime); } catch {}
        try { runtime.skiaHost?.dispose?.(); } catch {}
        try { runtime.gpuRaster?.dispose?.(); } catch {}
        try { runtime.rasterCache?.clear?.(); } catch {}
        runtime = null;
      }
      currentSnapshot = null;
      cachedFrame = null;
      composeSemantics = null;
      emitState('stopped');
    },
  };

  return session;
}
