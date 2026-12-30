// Native Host Android APK/AAB/XAPK Execution Adapter (macOS + Linux, zero DOM, zero Chromium, zero npm deps).
// Executes real .apk / .aab / .apks / .xapk / .apkm packages on apk-web's WASM Dalvik VM Core
// (SIMD128+Tail-Call core-tc-unshared.wasm + dex2wasm tier) + AOSP 13 framework.dex + Skia CanvasKit CPU rasterizer
// + ICU + Minikin + SQLite + SQLCipher + BoringSSL/Conscrypt + ARM64 ELF/JNI emulator + CPU OpenGL ES 3.0
// + direct Node.js native HTTP/HTTPS networking (no CORS restrictions).
import { readFile, writeFile, mkdir, rm, readdir } from 'node:fs/promises';
import { readFileSync, statSync, openSync, readSync, closeSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WEB_DIR = path.join(__dirname, 'web');
const DEMOS_DIR = path.join(__dirname, 'demos');
const WEB_URL = new URL('./web/', import.meta.url);

// Dynamically read the extracted apk-web dist revision from build-info.json (prevents duplicate ESM module graphs).
function readBuildRevision() {
  try {
    const info = JSON.parse(readFileSync(path.join(WEB_DIR, 'build-info.json'), 'utf8'));
    if (typeof info?.revision === 'string' && info.revision) return info.revision;
  } catch { /* fallback below */ }
  return 'c69b9d5d6e0e';
}
const REV = readBuildRevision();
const Q = `?v=${REV}`;

// Pre-populate __apkDataCache BEFORE importing runtime modules so lazy JSON tables load instantly from disk (no XHR).
function primeDataTables() {
  const cache = (globalThis.__apkDataCache ??= new Map());
  const dataDirUrl = new URL('./web/runtime/data/', import.meta.url);
  for (const name of ['framework-constants.json', 'hidden-member-tables.json', 'ca-certificates.json']) {
    const key = new URL(`${name}${Q}`, dataDirUrl).href;
    if (!cache.has(key)) {
      try {
        const filePath = path.join(WEB_DIR, 'runtime/data', name);
        cache.set(key, readFileSync(filePath, 'utf8'));
      } catch { /* optional table */ }
    }
  }
}
primeDataTables();

// Dynamic-consistent ESM imports sharing the exact ?v=REV module graph with dist/runtime/*.js
const [
  { loadAPK, APKArchive },
  { isAppBundle, appBundleToApk },
  { FrameworkProvider },
  { FrameworkResourceProvider },
  { ResourceConfigProvider },
  { SkiaProvider },
  { trimSkiaMemory },
  { trimDecodeCache },
  { IcuBreakProvider },
  { SqliteProvider },
  { TzdataProvider },
  { ZlibProvider },
  { SystemProgramsProvider },
  { IcuConverterProvider },
  { LazyNativeLibraryProvider },
  { JavacryptoProvider },
  { SqlcipherProvider },
  { resolveDevice, SCREEN_PRESETS },
  { dispatchPointer, pressView, takesPointerInput, drawsItself, ACTION_DOWN, ACTION_UP, ACTION_MOVE, ACTION_CANCEL, ACTION_SCROLL },
  { createComposeSemanticsDriver, STALE_NODE_KIND },
  { isComposeOwner },
  { inspectCompose },
  { buildLayoutBoundsElements },
  { buildScreenState },
  { reportSummary },
  { createNetlog },
  { startDeepLink },
  { applyTimeLimits, timeLimitsFor },
  { checkCoreMemory, sanitizeCoreMemory },
  { attachAppData },
  { applyEndpointMocks },
  { applyHarReplay },
  { applyBlockedCalls },
  { applyMethodOverrides },
  { applyIgnoredActivities },
  { applyAdsConfig, describeAdsState },
  { shipsArm64ReactNative },
  { disposeRegex },
  { disposeColorFilters },
  { disposeRenderNodes },
  { disposeTextLayout },
  { launcherInfo },
  { attachCore, primeCoreCompiled, CORE_SIMD_TC_SUPPORTED },
] = await Promise.all([
  import(`./web/runtime/apk-loader.js${Q}`),
  import(`./web/runtime/aab-bundle.js${Q}`),
  import(`./web/runtime/framework-provider.js${Q}`),
  import(`./web/runtime/framework-resource-provider.js${Q}`),
  import(`./web/runtime/resource-config-provider.js${Q}`),
  import(`./web/runtime/skia-provider.js${Q}`),
  import(`./web/runtime/skia-canvas-host.js${Q}`),
  import(`./web/runtime/bitmap-codec-host.js${Q}`),
  import(`./web/runtime/icu-break-provider.js${Q}`),
  import(`./web/runtime/sqlite-native.js${Q}`),
  import(`./web/runtime/java-time-native.js${Q}`),
  import(`./web/runtime/zip-native.js${Q}`),
  import(`./web/runtime/system-programs.js${Q}`),
  import(`./web/runtime/icu-converter-native.js${Q}`),
  import(`./web/runtime/native-library-fetch.js${Q}`),
  import(`./web/runtime/javacrypto-native.js${Q}`),
  import(`./web/runtime/sqlcipher-native.js${Q}`),
  import(`./web/runtime/device-profile.js${Q}`),
  import(`./web/runtime/pointer-input-host.js${Q}`),
  import(`./web/runtime/compose-semantics.js${Q}`),
  import(`./web/runtime/compose-owner.js${Q}`),
  import(`./web/runtime/compose-inspector.js${Q}`),
  import(`./web/compose-inspector-panel.js${Q}`),
  import(`./web/runtime/screen-state.js${Q}`),
  import(`./web/runtime/report-summary.js${Q}`),
  import(`./web/runtime/netlog.js${Q}`),
  import(`./web/runtime/deep-link-host.js${Q}`),
  import(`./web/runtime/time-limits.js${Q}`),
  import(`./web/runtime/core-memory.js${Q}`),
  import(`./web/runtime/app-data-store.js${Q}`),
  import(`./web/runtime/endpoint-mocks.js${Q}`),
  import(`./web/runtime/har-replay.js${Q}`),
  import(`./web/runtime/blocked-calls.js${Q}`),
  import(`./web/runtime/method-overrides.js${Q}`),
  import(`./web/runtime/ignored-activities.js${Q}`),
  import(`./web/runtime/google-ads-host.js${Q}`),
  import(`./web/runtime/native-provider-variants.js${Q}`),
  import(`./web/runtime/regex-native.js${Q}`),
  import(`./web/runtime/color-filter-native.js${Q}`),
  import(`./web/runtime/rendernode-native.js${Q}`),
  import(`./web/runtime/text-layout-native.js${Q}`),
  import(`./web/runtime/launcher-info.js${Q}`),
  import(`./web/vmcore/js/attach.js${Q}`),
]);

import {
  compositeSnapshotRgba,
  encodeRgbaToPng,
  hitTestSnapshot,
  findScrollableView,
  screenDimensionsOf,
} from './compositor.mjs';

export const platform = 'android';

const EVENT_WALL_LIMIT_MS = 25000;
const OPERATION_WALL_LIMIT_MS = 20000;
const SETTLE_WINDOW_MS = 1500;
const FIRST_FRAME_SETTLE_MS = 8000;
const MAIN_BLOCKED_INPUT_MS = 10000;
const NET_RING_LIMIT = 2000;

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
    } catch { /* demo fixture absent */ }
  }
  return demos;
}

export function capabilities() {
  return {
    platform: 'android',
    nativeAccelerated: true,
    engineName: CORE_SIMD_TC_SUPPORTED ? 'apk-web-vmcore-wasm-simd-tc-skia' : 'apk-web-vmcore-wasm-skia',
    modes: ['native', 'web'],
    supportedExtensions: ['.apk', '.aab', '.apks', '.xapk', '.apkm'],
    demos: buildDemoList(),
  };
}

// ---- Fast ZIP Package Detection (.apk / .aab / .apks / .xapk / .apkm) --------------------------------------

function isAndroidEntryName(name) {
  return (
    name === 'AndroidManifest.xml' ||
    name === 'classes.dex' ||
    name === 'BundleConfig.pb' ||
    name === 'base/manifest/AndroidManifest.xml' ||
    name === 'base/dex/classes.dex' ||
    (/^[^/]+\.apk$/i.test(name)) ||
    (/^splits\/[^/]+\.apk$/i.test(name))
  );
}

/** Checks if buffer (Uint8Array/Buffer/ArrayBuffer) is an Android ZIP package (APK, AAB, XAPK, APKS, APKM). */
function isAndroidZipBuffer(raw) {
  const bytes = raw instanceof Uint8Array
    ? raw
    : raw instanceof ArrayBuffer
      ? new Uint8Array(raw)
      : ArrayBuffer.isView(raw)
        ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
        : null;
  if (!bytes || bytes.length < 22) return false;
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b || bytes[2] !== 0x03 || bytes[3] !== 0x04) return false;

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
    for (let n = 0; n < cdCount && pos + 46 <= bytes.length; n++) {
      if (bytes[pos] !== 0x50 || bytes[pos + 1] !== 0x4b || bytes[pos + 2] !== 0x01 || bytes[pos + 3] !== 0x02) break;
      const nameLen = view.getUint16(pos + 28, true);
      const extraLen = view.getUint16(pos + 30, true);
      const commentLen = view.getUint16(pos + 32, true);
      if (pos + 46 + nameLen > bytes.length) break;
      const name = decoder.decode(bytes.subarray(pos + 46, pos + 46 + nameLen));
      if (isAndroidEntryName(name)) return true;
      pos += 46 + nameLen + extraLen + commentLen;
    }
    return false;
  }

  const headText = Buffer.from(bytes.subarray(0, Math.min(bytes.length, 65536))).toString('latin1');
  return (
    headText.includes('AndroidManifest.xml') ||
    headText.includes('classes.dex') ||
    headText.includes('BundleConfig.pb') ||
    headText.includes('base/manifest/AndroidManifest.xml')
  );
}

/** O(1) file-tail ZIP Central Directory inspection (avoids reading hundreds of MB just to detect platform). */
function isAndroidZipFile(filePath) {
  let fd;
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size < 22) return false;
    fd = openSync(filePath, 'r');
    const head = Buffer.allocUnsafe(4);
    if (readSync(fd, head, 0, 4, 0) < 4) return false;
    if (head[0] !== 0x50 || head[1] !== 0x4b || head[2] !== 0x03 || head[3] !== 0x04) return false;

    const tailLen = Math.min(st.size, 65557);
    const tailOffset = st.size - tailLen;
    const tail = Buffer.allocUnsafe(tailLen);
    readSync(fd, tail, 0, tailLen, tailOffset);

    let eocd = -1;
    for (let i = tailLen - 22; i >= 0; i--) {
      if (tail[i] === 0x50 && tail[i + 1] === 0x4b && tail[i + 2] === 0x05 && tail[i + 3] === 0x06) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) return false;

    const cdCount = tail.readUInt16LE(eocd + 10);
    const cdSize = tail.readUInt32LE(eocd + 12);
    const cdOffset = tail.readUInt32LE(eocd + 16);
    if (cdOffset + cdSize > st.size || cdSize > 32 * 1024 * 1024) return false;

    const cdBuf = Buffer.allocUnsafe(cdSize);
    readSync(fd, cdBuf, 0, cdSize, cdOffset);
    const decoder = new TextDecoder('utf-8');
    let pos = 0;
    for (let n = 0; n < cdCount && pos + 46 <= cdBuf.length; n++) {
      if (cdBuf[pos] !== 0x50 || cdBuf[pos + 1] !== 0x4b || cdBuf[pos + 2] !== 0x01 || cdBuf[pos + 3] !== 0x02) break;
      const nameLen = cdBuf.readUInt16LE(pos + 28);
      const extraLen = cdBuf.readUInt16LE(pos + 30);
      const commentLen = cdBuf.readUInt16LE(pos + 32);
      if (pos + 46 + nameLen > cdBuf.length) break;
      const name = decoder.decode(cdBuf.subarray(pos + 46, pos + 46 + nameLen));
      if (isAndroidEntryName(name)) return true;
      pos += 46 + nameLen + extraLen + commentLen;
    }
    return false;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
}

export function detect(bufferOrPath, fileName = '') {
  const name = String(fileName || (typeof bufferOrPath === 'string' ? bufferOrPath : '')).toLowerCase();
  if (/\.(apk|aab|apks|xapk|apkm)$/.test(name)) return true;
  if (/\.(ipa|app|app\.zip)$/.test(name)) return false;

  if (bufferOrPath && typeof bufferOrPath !== 'string') {
    return isAndroidZipBuffer(bufferOrPath);
  }
  if (typeof bufferOrPath === 'string' && bufferOrPath) {
    return isAndroidZipFile(bufferOrPath);
  }
  return false;
}

// ---- Local File Fetch / Sync Helpers & File-Backed App Data Store ------------------------------------------

const MIME_BY_EXT = {
  '.wasm': 'application/wasm',
  '.json': 'application/json',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.gz': 'application/gzip',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.dat': 'application/octet-stream',
  '.bin': 'application/octet-stream',
  '.dex': 'application/octet-stream',
};

async function localFileFetch(input) {
  const url = input instanceof URL ? new URL(input.href) : new URL(String(input), WEB_URL);
  if (url.protocol === 'file:') {
    url.search = '';
    url.hash = '';
    try {
      const filePath = fileURLToPath(url);
      const bytes = await readFile(filePath);
      const ct = MIME_BY_EXT[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream';
      return new Response(bytes, { status: 200, headers: { 'content-type': ct, 'content-length': String(bytes.byteLength) } });
    } catch {
      return new Response(null, { status: 404 });
    }
  }
  return globalThis.fetch(url);
}

function localFileReadSync(url) {
  const clean = new URL(String(url), WEB_URL);
  clean.search = '';
  clean.hash = '';
  return new Uint8Array(readFileSync(fileURLToPath(clean)));
}

/** Lightweight file-backed backend matching app-data-store.js's `{ load, commit, clear, manifest, list }` contract. */
function createFileAppDataBackend(rootDir) {
  const keyDir = key => path.join(rootDir, createHash('sha256').update(String(key)).digest('hex').slice(0, 24));
  const safePath = p => createHash('sha256').update(String(p)).digest('hex');

  return {
    kind: 'file',
    async manifest(key) {
      try {
        return JSON.parse(await readFile(path.join(keyDir(key), 'manifest.json'), 'utf8'));
      } catch {
        return null;
      }
    },
    async load(key) {
      const dir = keyDir(key);
      let manifest;
      try {
        manifest = JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf8'));
      } catch {
        return null;
      }
      const files = new Map();
      const blobsDir = path.join(dir, 'blobs');
      for (const filePath of Object.keys(manifest.files || {})) {
        try {
          const data = await readFile(path.join(blobsDir, safePath(filePath)));
          files.set(filePath, new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
        } catch { /* missing blob */ }
      }
      return { manifest, files };
    },
    async commit(key, { manifest, put = [], remove = [] }) {
      const dir = keyDir(key);
      const blobsDir = path.join(dir, 'blobs');
      await mkdir(blobsDir, { recursive: true });
      for (const { path: filePath, bytes } of put) {
        await writeFile(path.join(blobsDir, safePath(filePath)), bytes);
      }
      for (const filePath of remove) {
        await rm(path.join(blobsDir, safePath(filePath)), { force: true });
      }
      await writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest), 'utf8');
    },
    async clear(key) {
      await rm(keyDir(key), { recursive: true, force: true });
    },
    async list() {
      const out = [];
      try {
        for (const entry of await readdir(rootDir, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          try {
            out.push(JSON.parse(await readFile(path.join(rootDir, entry.name, 'manifest.json'), 'utf8')));
          } catch { /* ignore */ }
        }
      } catch { /* ignore */ }
      return out;
    },
  };
}

// ---- Shared Process-Wide Warm Asset Providers (instant repeat session boot!) --------------------------------

let sharedEnvPromise = null;

function getSharedEnvironment() {
  return (sharedEnvPromise ??= (async () => {
    const coreFile = CORE_SIMD_TC_SUPPORTED ? 'vmcore/core-tc-unshared.wasm' : 'vmcore/core-unshared.wasm';
    const coreVariant = CORE_SIMD_TC_SUPPORTED ? 'simd-tc' : 'base';

    const coreModulePromise = readFile(new URL(coreFile, WEB_URL)).then(bytes => WebAssembly.compile(bytes));
    primeCoreCompiled(coreModulePromise, coreVariant);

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
    const systemProgramsProvider = new SystemProgramsProvider({
      baseURL: new URL('vendor/system-programs/', WEB_URL),
      fetchImpl: localFileFetch,
    });

    const nativeLibsBase = new URL('vendor/native-libs/wasm32/', WEB_URL);
    const nativeLibraryProviderPromise = LazyNativeLibraryProvider.fromURL(nativeLibsBase, {
      revision: REV,
      fetchImpl: localFileFetch,
      fetchSync: localFileReadSync,
    }).catch(() => null);

    const jcBase = new URL('vendor/native-libs/wasm32/javacrypto/', WEB_URL);
    const javacryptoProviderPromise = readFile(new URL('provenance.json', jcBase), 'utf8').then(
      text => new JavacryptoProvider({
        provenance: JSON.parse(text),
        baseURL: jcBase,
        fetchSync: localFileReadSync,
      })
    );

    const sqlcipherInstance = new SqlcipherProvider({
      baseURL: new URL('vendor/native-libs/wasm32/sqlcipher/', WEB_URL),
      fetchImpl: localFileFetch,
    });
    const sqlcipherProvider = {
      prepare(program, opts) {
        if (
          !program.classes.has('Lnet/zetetic/database/sqlcipher/SQLiteConnection;') &&
          !program.classes.has('Lnet/sqlcipher/database/SQLiteDatabase;')
        ) {
          return null;
        }
        return sqlcipherInstance.prepare(program, opts);
      },
    };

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

    const [
      coreModule,
      frameworkResources,
      resourceConfiguration,
      nativeLibraryProvider,
      javacryptoProvider,
    ] = await Promise.all([
      coreModulePromise,
      frameworkResourceProvider.load(),
      resourceConfigProvider.load(),
      nativeLibraryProviderPromise,
      javacryptoProviderPromise,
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
      systemProgramsProvider,
      nativeLibraryProvider,
      javacryptoProvider,
      sqlcipherProvider,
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

// ---- Device & KeyCode Helpers -------------------------------------------------------------------------------

function buildDeviceSettings(opts, fallbackW, fallbackH) {
  const cfg = (opts?.config && typeof opts.config === 'object') ? opts.config : {};
  const devIn = (opts?.device && typeof opts.device === 'object')
    ? opts.device
    : (cfg.device && typeof cfg.device === 'object' ? cfg.device : {});

  const screenName = typeof opts?.device === 'string'
    ? opts.device
    : typeof cfg.device === 'string'
      ? cfg.device
      : typeof devIn.screen === 'string'
        ? devIn.screen
        : 'custom';

  const isPreset = SCREEN_PRESETS.some(p => p.id === screenName);
  const stdW = screenName === 'standard' ? 390 : fallbackW;
  const stdH = screenName === 'standard' ? 844 : fallbackH;
  const w = Math.max(120, Math.min(4096, Math.round(Number(devIn.width ?? opts?.width ?? stdW) || 390)));
  const h = Math.max(120, Math.min(4096, Math.round(Number(devIn.height ?? opts?.height ?? stdH) || 844)));

  const darkTheme = Boolean(
    opts?.darkTheme ?? opts?.dark ?? (opts?.theme !== undefined ? opts.theme === 'dark' : undefined) ??
    cfg.darkTheme ?? cfg.dark ?? (cfg.theme !== undefined ? cfg.theme === 'dark' : undefined) ??
    devIn.darkTheme ?? false
  );
  const orientation = (opts?.orientation ?? cfg.orientation ?? devIn.orientation) === 'landscape' ? 'landscape' : 'portrait';
  const locale = opts?.locale ?? cfg.locale ?? devIn.locale ?? 'en-US';
  const timeZone = opts?.timeZone ?? cfg.timeZone ?? devIn.timeZone ?? '';
  const fontScale = Number(opts?.fontScale ?? cfg.fontScale ?? devIn.fontScale ?? 1) || 1;
  const animatorScale = opts?.animatorScale ?? cfg.animatorScale ?? devIn.animatorScale ?? 1;
  const hour24 = (opts?.hour24 ?? cfg.hour24 ?? devIn.hour24) !== false;
  const connectivity = opts?.connectivity ?? cfg.connectivity ?? devIn.connectivity ?? 'online';
  const navigation = opts?.navigation ?? cfg.navigation ?? devIn.navigation ?? 'gesture';
  const statusBarHeightDp = opts?.statusBarHeight ?? cfg.statusBarHeight ?? devIn.statusBarHeightDp ?? null;

  const rawBattery = opts?.battery ?? cfg.battery ?? devIn.battery;
  const battery = typeof rawBattery === 'object' && rawBattery !== null
    ? { level: Number(rawBattery.level ?? 80), charging: Boolean(rawBattery.charging ?? opts?.charging ?? cfg.charging) }
    : { level: Number.isFinite(Number(rawBattery)) ? Number(rawBattery) : 80, charging: Boolean(opts?.charging ?? cfg.charging) };

  const rawNet = opts?.network ?? cfg.network ?? devIn.network ?? {};
  const allowedHosts = Array.isArray(rawNet.allowedHosts ?? cfg.allowedHosts)
    ? (rawNet.allowedHosts ?? cfg.allowedHosts)
    : ['*'];
  const proxyUrl = String(rawNet.proxyUrl ?? cfg.proxyUrl ?? '');
  const hostMap = Array.isArray(rawNet.hostMap ?? cfg.hostMap) ? (rawNet.hostMap ?? cfg.hostMap) : [];

  return resolveDevice({
    screen: isPreset ? screenName : 'custom',
    customScreen: { width: Math.min(w, h), height: Math.max(w, h), unit: 'dp' },
    orientation,
    darkTheme,
    locale,
    timeZone,
    fontScale,
    animatorScale: Number.isFinite(Number(animatorScale)) ? Number(animatorScale) : 1,
    hour24,
    battery,
    connectivity,
    navigation,
    ...(Number.isFinite(Number(statusBarHeightDp)) ? { statusBarHeightDp: Number(statusBarHeightDp) } : {}),
    network: { allowedHosts, proxyUrl, hostMap },
  });
}

const ANDROID_KEYCODE = {
  Backspace: 67,
  Delete: 112,
  Enter: 66,
  Tab: 61,
  Escape: 4,
  GoBack: 4,
  BrowserBack: 4,
  ArrowUp: 19,
  ArrowDown: 20,
  ArrowLeft: 21,
  ArrowRight: 22,
  ' ': 62,
  Space: 62,
  Home: 122,
  End: 123,
  PageUp: 92,
  PageDown: 93,
};

function androidKeyCodeFor(key, code) {
  if (ANDROID_KEYCODE[key] !== undefined) return ANDROID_KEYCODE[key];
  if (ANDROID_KEYCODE[code] !== undefined) return ANDROID_KEYCODE[code];
  if (typeof key === 'string' && key.length === 1) {
    const ch = key.toUpperCase().charCodeAt(0);
    if (ch >= 65 && ch <= 90) return 29 + (ch - 65); // KEYCODE_A..Z
    if (ch >= 48 && ch <= 57) return 7 + (ch - 48);  // KEYCODE_0..9
  }
  return 0;
}

function parseLogLine(line) {
  const m = /^LOG ([VDIWEAF]) ([^:]+): (.*)$/.exec(line);
  if (m) {
    const map = { V: 'debug', D: 'debug', I: 'info', W: 'warn', E: 'error', A: 'error', F: 'error' };
    return { level: map[m[1]] || 'info', tag: m[2].trim(), message: m[3] };
  }
  if (/^(VMCORE|ACTIVITY|EVENT|NETWORK|RENDER|FATAL|EXCEPTION|ERROR|REAL-THREADS|ARM64|OpenGL ES|JNI)/i.test(line)) {
    const sp = line.indexOf(' ');
    const tag = sp > 0 ? line.slice(0, sp) : 'AndroidVM';
    const level = /FATAL|ERROR|EXCEPTION/i.test(tag) ? 'error' : 'info';
    return { level, tag, message: sp > 0 ? line.slice(sp + 1) : line };
  }
  return null;
}

/** Auto-detect whether the APK ships arm64-v8a .so libs that require the built-in ARM64 emulator. */
function shouldAutoEnableArm64(archive, nativeLibraryProvider) {
  const arm64Sonames = [];
  for (const name of archive.entries.keys()) {
    if (name.startsWith('lib/arm64-v8a/') && name.endsWith('.so')) {
      arm64Sonames.push(name.slice('lib/arm64-v8a/'.length));
    }
  }
  if (!arm64Sonames.length) return false;
  // React Native apps that can run on the fast lab-built wasm32 RN libraries stay on wasm32 unless user opts into arm64Native.
  if (shipsArm64ReactNative(arm64Sonames) && nativeLibraryProvider?.has?.('libreactnative.so')) {
    return false;
  }
  // If any packaged arm64 .so is NOT provided by wasm32 nativeLibraryProvider, enable the ARM64 emulator automatically!
  return arm64Sonames.some(soname => !nativeLibraryProvider?.has?.(soname));
}

// ---- VM Event Draining --------------------------------------------------------------------------------------

function drainVMEvents(runtime, {
  settle = true,
  maxMs = SETTLE_WINDOW_MS,
  framePaced = false,
  allowClockAdvance = false,
  maxClockFrames = 24,
} = {}) {
  const started = performance.now();
  const framesCount = () => {
    const s = runtime.platform.viewWindowHost?.frameState?.();
    return s?.framesCommitted ?? s?.framesRun ?? 0;
  };
  const hasFrame = () => {
    const s = runtime.platform.viewWindowHost?.frameState?.();
    return (s ? (s.framesCommitted ?? s.framesRun ?? 0) : 1) > 0;
  };
  const framesBefore = framePaced ? framesCount() : 0;
  let waited = 0;
  let clockFrames = 0;
  const maxRounds = allowClockAdvance ? 160 : 64;

  for (let i = 0; i < maxRounds; i++) {
    const result = runtime.platform.drainEvents(runtime, {
      untilFrame: framePaced && framesBefore > 0,
    });
    if (framePaced && framesBefore > 0 && framesCount() > framesBefore) break;
    if (result.processed && result.nextDelay === 0) {
      const budget = hasFrame() ? maxMs : Math.max(maxMs, FIRST_FRAME_SETTLE_MS);
      if (performance.now() - started > budget) break;
      continue;
    }
    if (
      settle &&
      allowClockAdvance &&
      result.nextDelay > 0 &&
      result.nextDelay <= 20 &&
      clockFrames < maxClockFrames &&
      waited + result.nextDelay <= 400 &&
      performance.now() - started < maxMs
    ) {
      runtime.platform.clock.skip(result.nextDelay);
      waited += result.nextDelay;
      clockFrames++;
      continue;
    }
    break;
  }
  runtime.steps = 0;
  return runtime.snapshot();
}

// ---- Shared Session Contract --------------------------------------------------------------------------------

export async function createSession(options = {}) {
  const {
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
    onNetwork = null,
    onDiagnostics = null,
    config = {},
  } = options;

  let currentDevice = buildDeviceSettings(options, width, height);
  let sessionWidth = Math.max(120, Math.min(2048, Math.round(Number(width || currentDevice.widthDp) || 390)));
  let sessionHeight = Math.max(120, Math.min(2048, Math.round(Number(height || currentDevice.heightDp) || 844)));
  const sessionScale = Number.isFinite(scale) && scale > 0 ? scale : 2;
  const rawTolerate = options.tolerateMissing ?? options.tolerate ?? config.tolerateMissing ?? config.tolerate ?? 'off';
  const tolerateMissing = rawTolerate === true ? 'all' : rawTolerate === false ? 'off' : String(rawTolerate || 'off');
  const strictCrash = Boolean(options.strictCrash ?? config.strictCrash ?? false);
  const requestedActivity = options.activity ?? config.activity ?? undefined;
  const appDataDir = options.appDataDir ?? config.appDataDir ?? null;
  const eventSeconds = Number(options.eventSeconds ?? config.eventSeconds ?? 0) || 0;
  const realThreadsRequested = Boolean(options.realThreads ?? config.realThreads ?? false);
  const coreMemoryRaw = options.coreMemory ?? config.coreMemory ?? null;
  const arm64Setting = options.arm64Native !== undefined
    ? options.arm64Native
    : config.arm64Native !== undefined
      ? config.arm64Native
      : 'auto';
  const arm64Translate = (options.arm64Translate ?? config.arm64Translate) !== false;

  let runtime = null;
  let inventory = null;
  let composeSemantics = null;
  let netlog = null;
  let appData = null;
  let currentSnapshot = null;
  let cachedFrame = null;
  let snapshotRevision = 0;
  let frameSeq = 0;
  let frameCount = 0;
  let bootMs = 0;
  let lastFrameMs = 0;
  let engineMode = 'native-wasm-skia';
  let appName = path.basename(fileName || inputPath || 'Android App').replace(/\.(apk|aab|apks|xapk|apkm)$/i, '');
  let packageId = '';
  let started = false;
  let stopped = false;
  let busy = false;
  let pumpTimer = null;
  let trimTimer = null;
  let tierTimer = null;
  let tierLastCompileAt = 0;
  let tierLastSampleAt = 0;
  let tierPrevSteps = 0;
  let tierPrevCalls = 0;
  let focusedInputViewId = null;
  let activePointer = null;
  const frameTimes = [];
  const glFrames = new Map(); // viewId -> { width, height, pixels: Uint8Array, frame }
  const networkEntries = new Map(); // seq -> entry
  let lastApkBuffer = null;

  const emitLog = (level, tag, message) => {
    if (stopped || typeof onLog !== 'function') return;
    try {
      onLog({ level, tag, platform: 'android', source: 'android', message: String(message), timestampMs: Date.now() });
    } catch { /* ignore subscriber error */ }
  };

  const emitState = (state, extra = {}) => {
    if (stopped || typeof onState !== 'function') return;
    try {
      onState({
        platform: 'android',
        state,
        appName,
        packageId,
        activity: currentSnapshot?.activityName ?? null,
        taskInBackground: !!runtime?.platform?.taskInBackground,
        ...extra,
      });
    } catch { /* ignore subscriber error */ }
  };

  function surfaceThreadFailure() {
    const failure = runtime?.pendingThreadFailure;
    if (!failure) return;
    runtime.pendingThreadFailure = null;
    emitLog('error', `Thread:${failure.thread || 'bg'}`, String(failure.full || failure.kind || 'Background thread failure').slice(0, 1200));
  }

  function sampleAndMaybeTier() {
    const engine = runtime?.wasm;
    if (!engine || engine.realThreads !== null || runtime.methodOverrides !== null || runtime.debugger?.attached) return;
    const comps = engine.tier?.stats?.compilations ?? 0;
    if (comps >= 2 || engine.tier?.compiling || tierTimer !== null) return;
    const now = performance.now();
    if (now - tierLastSampleAt < 250) return;
    tierLastSampleAt = now;
    const totals = engine.threads?.totals?.();
    if (!totals) return;
    const dSteps = totals.steps - tierPrevSteps;
    const dCalls = totals.calls - tierPrevCalls;
    tierPrevSteps = totals.steps;
    tierPrevCalls = totals.calls;
    if (dSteps < 250000 || dSteps < dCalls * 50) return;
    engine.sampleHotRing?.();
    if ((engine._tierUncompiledSamples ?? 0) >= 120 && now - tierLastCompileAt >= (comps === 0 ? 500 : 4000)) {
      tierTimer = setTimeout(() => {
        tierTimer = null;
        if (stopped || busy || !runtime?.wasm || runtime.wasm.realThreads !== null) return;
        tierLastCompileAt = performance.now();
        runtime.wasm.compileHotTier?.({ maxMethods: 120, maxDexInstructions: 8000, chunkMs: 4 }).catch(() => {});
      }, 400);
      tierTimer.unref?.();
    }
  }

  function memoryTrim({ aggressive = false } = {}) {
    if (stopped || busy || !runtime) return;
    if (runtime.wasm && (runtime.wasm.stats.collections === 0 || runtime.wasm.handles.size > 4096 || aggressive)) {
      runtime.wasm.unpinTopLevel?.();
      runtime.wasm.collect?.('memory-trim');
    }
    if (runtime.skia) {
      trimSkiaMemory(runtime, runtime.skia, { aggressive });
      trimDecodeCache(runtime.skia.CanvasKit, aggressive);
    }
  }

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
      darkTheme: !!currentDevice.darkTheme,
      glFrames,
      device: currentDevice,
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

  function pushFrame({ force = false } = {}) {
    if (stopped || typeof onFrame !== 'function') return;
    const frame = renderCurrentFrame({ format: 'rgba', force });
    try { onFrame(frame); } catch { /* ignore */ }
  }

  function nextPumpDelay() {
    if (!runtime?.platform) return null;
    const eventDelay = runtime.platform.nextEventDelay?.() ?? null;
    const threadDelay = runtime.multiThreaded ? (runtime.scheduler?.threadDelay?.() ?? null) : null;
    const gcDelay = runtime.platform.gcIdleWakeDelay?.() ?? null;
    let delay = eventDelay === null ? threadDelay : threadDelay === null ? eventDelay : Math.min(eventDelay, threadDelay);
    if (gcDelay !== null) delay = delay === null ? gcDelay : Math.min(delay, gcDelay);
    return delay;
  }

  function armPump() {
    if (stopped || !runtime || (!runtime.activity && !runtime.root)) return;
    if (pumpTimer) {
      clearTimeout(pumpTimer);
      pumpTimer = null;
    }
    surfaceThreadFailure();
    const rawDelay = nextPumpDelay();
    if (rawDelay === null || !Number.isFinite(rawDelay)) return;
    const delay = Math.max(4, Math.min(2000, Math.round(rawDelay)));
    pumpTimer = setTimeout(() => {
      pumpTimer = null;
      if (stopped || !runtime || (!runtime.activity && !runtime.root)) return;
      if (busy) { armPump(); return; }
      busy = true;
      try {
        const framesBefore = runtime.platform.viewWindowHost?.frameState?.().framesCommitted ?? 0;
        const activityBefore = runtime.activity?.ref ?? null;
        const res = runtime.platform.drainEvents(runtime, { untilFrame: true, scheduled: true });
        runtime.steps = 0;
        netlog?.flush();
        surfaceThreadFailure();
        sampleAndMaybeTier();
        const framesAfter = runtime.platform.viewWindowHost?.frameState?.().framesCommitted ?? 0;
        const activityAfter = runtime.activity?.ref ?? null;
        const uiChanged = res.mainProcessed || framesAfter !== framesBefore || activityAfter !== activityBefore || !!runtime.platform?.taskClosed;
        if (res.processed && uiChanged) {
          currentSnapshot = runtime.snapshot();
          snapshotRevision++;
          pushFrame();
          if (activityAfter !== activityBefore) emitState('running');
        }
      } catch (err) {
        emitLog('error', 'AndroidVM', err?.message ?? String(err));
      } finally {
        busy = false;
      }
      armPump();
    }, delay);
    pumpTimer.unref?.();
  }

  async function awaitSuspendedMain(type) {
    const engine = runtime?.wasm;
    if (!engine?.mainSuspended) return true;
    const startedAt = performance.now();
    while (engine.mainSuspended && performance.now() - startedAt < MAIN_BLOCKED_INPUT_MS) {
      const drained = runtime.platform.drainEvents(runtime, { untilFrame: true });
      runtime.steps = 0;
      netlog?.flush();
      if (!engine.mainSuspended) break;
      await new Promise(resolve => setTimeout(resolve, Math.max(1, Math.min(50, drained?.nextDelay ?? 50))));
    }
    return !engine.mainSuspended;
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

  function pxToDp(x, y) {
    const { screenW, screenH } = screenDimensionsOf(currentSnapshot, sessionWidth, sessionHeight);
    return {
      dpX: x * (screenW / Math.max(1, sessionWidth)),
      dpY: y * (screenH / Math.max(1, sessionHeight)),
      sx: screenW / Math.max(1, sessionWidth),
      sy: screenH / Math.max(1, sessionHeight),
    };
  }

  function isPointerTarget(view) {
    if (!view || !runtime?.heap?.has(view.id)) return false;
    const obj = runtime.object({ ref: view.id });
    if (isComposeOwner(runtime, obj.type)) return true;
    if (takesPointerInput(runtime, obj.type) || drawsItself(runtime, obj)) return true;
    return !!view.touchInput;
  }

  function performTapAt(x, y) {
    const hit = hitTestSnapshot(currentSnapshot, x, y, sessionWidth, sessionHeight);
    if (!hit) return false;

    const { chain } = hit;

    // 1. Jetpack Compose owner: real MotionEvent DOWN -> UP
    for (const item of chain) {
      const v = item.view;
      if (runtime.heap.has(v.id) && isComposeOwner(runtime, runtime.object({ ref: v.id }).type)) {
        const t = performance.now();
        dispatchPointer(runtime, { ownerViewId: v.id, action: ACTION_DOWN, x: item.localX, y: item.localY, t });
        runtime.platform.drainEvents(runtime, { untilFrame: true });
        runtime.steps = 0;
        dispatchPointer(runtime, { ownerViewId: v.id, action: ACTION_UP, x: item.localX, y: item.localY, t: t + 24 });
        return true;
      }
    }

    // 2. Classic Android View controls (CheckBox/Switch, EditText, Button, clickable View/ViewGroup)
    for (const item of chain) {
      const v = item.view;
      if (v.enabled === false) continue;

      if (v.kind === 'check') {
        focusedInputViewId = null;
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
        if (v.hasClickListener) {
          try { runtime.click(v.id); } catch {}
        }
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

    // 3. Fallback: real MotionEvent to AbsListView / RecyclerView / SurfaceView / touchInput owner
    for (const item of chain) {
      const v = item.view;
      if (isPointerTarget(v)) {
        const t = performance.now();
        dispatchPointer(runtime, { ownerViewId: v.id, action: ACTION_DOWN, x: item.localX, y: item.localY, t });
        runtime.platform.drainEvents(runtime, { untilFrame: true });
        runtime.steps = 0;
        dispatchPointer(runtime, { ownerViewId: v.id, action: ACTION_UP, x: item.localX, y: item.localY, t: t + 24 });
        return true;
      }
    }

    return false;
  }

  function scrollAndroidView(view, dx, dy) {
    const isRecyclerOrList = /RecyclerView;$|\/ListView;$/.test(view.type ?? '') || view.selfScroll;
    if (isRecyclerOrList) {
      runtime.dispatch(
        { owner: 'Landroid/view/View;', name: 'scrollBy', parameters: ['I', 'I'], result: 'V', signature: '(II)V' },
        [{ ref: view.id }, Math.round(Number(dx) || 0), Math.round(Number(dy) || 0)],
        'virtual'
      );
      return true;
    }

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

  function performScroll(x, y, dx, dy) {
    const { sx, sy } = pxToDp(0, 0);
    const dpDx = (Number(dx) || 0) * sx;
    const dpDy = (Number(dy) || 0) * sy;

    const hit = (Number.isFinite(x) && Number.isFinite(y))
      ? hitTestSnapshot(currentSnapshot, x, y, sessionWidth, sessionHeight)
      : null;

    if (hit) {
      for (const item of hit.chain) {
        const v = item.view;
        if (runtime.heap.has(v.id) && isComposeOwner(runtime, runtime.object({ ref: v.id }).type)) {
          const out = dispatchPointer(runtime, {
            ownerViewId: v.id,
            action: ACTION_SCROLL,
            x: item.localX,
            y: item.localY,
            t: performance.now(),
            dx: dpDx,
            dy: dpDy,
          });
          if (!out?.dropped) return true;
          // Fallback to Compose semantics ScrollBy action on largest scrollable node under this owner
          try {
            const sem = composeSemantics?.snapshot?.();
            const owner = sem?.owners?.find(o => o.ownerViewId === v.id);
            const target = owner?.nodes?.find(n => n.placed && !n.invisibleToUser && n.actions?.some(a => a.name === 'ScrollBy'));
            if (target) {
              composeSemantics.performAction({ ownerViewId: v.id, nodeId: target.nodeId, action: 'ScrollBy', args: [dpDx, dpDy] });
              return true;
            }
          } catch (err) {
            if (err?.details?.kind !== STALE_NODE_KIND) throw err;
          }
          return true;
        }
        if (v.kind === 'scroll' || v.selfScroll || /RecyclerView;$|\/ListView;$/.test(v.type ?? '')) {
          return scrollAndroidView(v, dpDx, dpDy);
        }
      }
    }

    const fallback = findScrollableView(currentSnapshot);
    if (fallback) return scrollAndroidView(fallback, dpDx, dpDy);
    return false;
  }

  function findViewById(roots, id) {
    for (const r of roots ?? []) {
      if (r.id === id) return r;
      const found = findViewById(r.children, id);
      if (found) return found;
    }
    return null;
  }

  function findFocusedInputView(roots) {
    for (const r of roots ?? []) {
      if (r.kind === 'input' && r.focused) return r;
      const found = findFocusedInputView(r.children);
      if (found) return found;
    }
    return null;
  }

  function commitTextToFocused(text) {
    const str = String(text ?? '');
    if (!str) return false;

    // 1. Focused native EditText
    let inputView = focusedInputViewId !== null && runtime.heap.has(focusedInputViewId)
      ? findViewById(currentSnapshot?.views, focusedInputViewId)
      : null;
    if (!inputView || inputView.kind !== 'input') {
      inputView = findFocusedInputView(currentSnapshot?.views);
      if (inputView) focusedInputViewId = inputView.id;
    }
    if (inputView && inputView.kind === 'input') {
      const next = String(inputView.text ?? '') + str;
      runtime.platform.setInput(runtime, inputView.id, next);
      return true;
    }

    // 2. Compose IME InputConnection
    const ime = runtime.platform.inputMethodService;
    if (ime?.servedView) {
      const res = ime.imeEdit(runtime, ime.servedView, { kind: 'commit', text: str });
      if (res?.handled) return true;
    }

    // 3. Compose semantics SetText fallback on focused editable node
    try {
      const sem = composeSemantics?.snapshot?.();
      for (const owner of sem?.owners ?? []) {
        const node = owner.nodes?.find(n => n.focused && n.actions?.some(a => a.name === 'SetText' || a.name === 'InsertTextAtCursor'));
        if (!node) continue;
        const hasInsert = node.actions.some(a => a.name === 'InsertTextAtCursor');
        if (hasInsert) {
          composeSemantics.performAction({ ownerViewId: owner.ownerViewId, nodeId: node.nodeId, action: 'InsertTextAtCursor', args: [str] });
        } else {
          const next = String(node.editableText ?? '') + str;
          composeSemantics.performAction({ ownerViewId: owner.ownerViewId, nodeId: node.nodeId, action: 'SetText', args: [next] });
        }
        return true;
      }
    } catch { /* ignore stale semantics */ }

    return false;
  }

  function performKeyInput(key, code, action = 'down') {
    // Only process key-down events for text editing (web-dev may send both keydown and keyup)
    if (action === 'up') return false;

    if (key === 'Escape' || key === 'GoBack' || code === 'BrowserBack') {
      runtime.back();
      return true;
    }

    // 1. Focused native EditText
    let inputView = focusedInputViewId !== null && runtime.heap.has(focusedInputViewId)
      ? findViewById(currentSnapshot?.views, focusedInputViewId)
      : null;
    if (!inputView || inputView.kind !== 'input') {
      inputView = findFocusedInputView(currentSnapshot?.views);
      if (inputView) focusedInputViewId = inputView.id;
    }
    if (inputView && inputView.kind === 'input') {
      const cur = String(inputView.text ?? '');
      let next = cur;
      if (key === 'Backspace') next = cur.slice(0, -1);
      else if (key === 'Delete') next = cur.slice(0, -1);
      else if (key === 'Enter') next = cur + '\n';
      else if (typeof key === 'string' && key.length === 1) next = cur + key;
      else return false;
      runtime.platform.setInput(runtime, inputView.id, next);
      return true;
    }

    // 2. Compose IME InputConnection
    const ime = runtime.platform.inputMethodService;
    if (ime?.servedView) {
      let op = null;
      const kc = androidKeyCodeFor(key, code);
      if (key === 'Backspace') op = { kind: 'deleteBackward' };
      else if (key === 'Delete') op = { kind: 'deleteForward' };
      else if (key === 'Enter') op = { kind: 'enter' };
      else if (typeof key === 'string' && key.length === 1) op = { kind: 'commit', text: key };
      else if (kc > 0) op = { kind: 'key', code: kc, meta: 0 };
      if (op) {
        const res = ime.imeEdit(runtime, ime.servedView, op);
        if (res?.handled) return true;
      }
    }

    // 3. Compose semantics SetText fallback when focused node has no InputConnection
    try {
      const sem = composeSemantics?.snapshot?.();
      for (const owner of sem?.owners ?? []) {
        const node = owner.nodes?.find(n => n.focused && n.actions?.some(a => a.name === 'SetText'));
        if (!node) continue;
        const cur = String(node.editableText ?? '');
        let next = null;
        if (key === 'Backspace') next = cur.slice(0, -1);
        else if (key === 'Enter') next = cur + '\n';
        else if (typeof key === 'string' && key.length === 1) next = cur + key;
        if (next !== null) {
          composeSemantics.performAction({ ownerViewId: owner.ownerViewId, nodeId: node.nodeId, action: 'SetText', args: [next] });
          return true;
        }
      }
    } catch { /* ignore */ }

    // 4. Activity KeyEvent fallback (games, hardware shortcuts, Activity.onKeyDown)
    const kc = androidKeyCodeFor(key, code);
    if (kc > 0 && runtime.activity && runtime.classes.has('Landroid/view/KeyEvent;')) {
      try {
        const evObj = runtime.allocate('Landroid/view/KeyEvent;');
        runtime.dispatch(
          { owner: 'Landroid/view/KeyEvent;', name: '<init>', parameters: ['I', 'I'], result: 'V', signature: '(II)V' },
          [evObj, 0, kc],
          'direct'
        );
        const handled = runtime.dispatch(
          { owner: 'Landroid/app/Activity;', name: 'dispatchKeyEvent', parameters: ['Landroid/view/KeyEvent;'], result: 'Z', signature: '(Landroid/view/KeyEvent;)Z' },
          [runtime.activity, evObj],
          'virtual'
        );
        return !!handled;
      } catch { /* KeyEvent class/ctor absent in minimal profile */ }
    }

    return false;
  }

  function applyOptionalLabRules(rt) {
    const mocks = options.endpointMocks ?? config.endpointMocks;
    if (Array.isArray(mocks) && mocks.length) applyEndpointMocks(rt, mocks);
    const har = options.harReplay ?? config.harReplay;
    if (har?.enabled) applyHarReplay(rt, har);
    const blocks = options.blockedCalls ?? config.blockedCalls;
    if (Array.isArray(blocks) && blocks.length) applyBlockedCalls(rt, blocks);
    const overrides = options.methodOverrides ?? config.methodOverrides;
    if (Array.isArray(overrides) && overrides.length) applyMethodOverrides(rt, overrides);
    const ignored = options.ignoredActivities ?? config.ignoredActivities;
    if (Array.isArray(ignored) && ignored.length) applyIgnoredActivities(rt, ignored);
    const perms = options.permissions ?? config.permissions;
    const loc = options.location ?? config.location;
    if (perms || loc) {
      if (perms?.states || perms?.denials) rt.platform.runtimePermissions?.setConfig?.(perms);
      if (loc) rt.platform.runtimePermissions?.setLocation?.(rt, loc);
    }
    if (
      rt.dex?.classes?.has('Lcom/google/android/gms/ads/MobileAds;') ||
      rt.dex?.classes?.has('Lcom/google/android/gms/ads/AdView;') ||
      rt.dex?.classes?.has('Lcom/google/android/gms/ads/interstitial/InterstitialAd;')
    ) {
      const adsCfg = options.adsConfig ?? config.adsConfig;
      if (adsCfg) applyAdsConfig(rt, adsCfg);
      else describeAdsState(rt);
    }
  }

  const session = {
    async start() {
      if (started) {
        return { width: sessionWidth, height: sessionHeight, appName, packageId, bootMs, engineMode, platform: 'android' };
      }
      const t0 = performance.now();
      emitState('booting');

      const [env, rawBuffer] = await Promise.all([getSharedEnvironment(), resolveApkBytes()]);
      engineMode = env.coreVariant === 'simd-tc' ? 'native-wasm-simd-tc-skia' : 'native-wasm-skia';

      // Support Android App Bundle (.aab) by converting base module to universal APK in memory
      let apkBuffer = rawBuffer;
      let prebuiltArchive = null;
      try {
        const probe = new APKArchive(rawBuffer);
        const entryNames = [...probe.entries.keys()];
        if (isAppBundle(entryNames)) {
          emitLog('info', 'AndroidEngine', 'Detected Android App Bundle (.aab) — converting base module to universal APK…');
          const converted = appBundleToApk(new Uint8Array(rawBuffer));
          for (const note of converted.notes ?? []) emitLog('info', 'AAB', note);
          apkBuffer = converted.bytes.buffer.slice(converted.bytes.byteOffset, converted.bytes.byteOffset + converted.bytes.byteLength);
          prebuiltArchive = new APKArchive(apkBuffer);
        } else {
          prebuiltArchive = probe;
        }
      } catch {
        // Let loadAPK surface exact archive diagnostics if malformed
      }
      lastApkBuffer = apkBuffer;

      const arm64Native = arm64Setting === true
        ? true
        : arm64Setting === false
          ? false
          : prebuiltArchive
            ? shouldAutoEnableArm64(prebuiltArchive, env.nativeLibraryProvider)
            : false;

      if (arm64Native) {
        emitLog('info', 'AndroidEngine', 'ARM64 native ELF/JNI execution enabled (with WASM translation tier)');
      }

      const loaded = await loadAPK(apkBuffer, {
        prebuiltArchive: prebuiltArchive ?? undefined,
        engine: 'wasm',
        device: currentDevice,
        tolerateMissing,
        strictCrash,
        arm64Native,
        arm64Translate,
        maxEventWallMs: timeLimitsFor(eventSeconds).eventWallMs ?? EVENT_WALL_LIMIT_MS,
        enableLayoutProfile: true,
        forceSkia: true,
        frameworkProvider: env.frameworkProvider,
        frameworkResources: env.frameworkResources,
        resourceConfiguration: env.resourceConfiguration,
        skiaProvider: env.skiaProvider,
        icuBreakProvider: env.icuBreakProvider,
        icuConverterProvider: env.icuConverterProvider,
        sqliteProvider: env.sqliteProvider,
        sqlcipherProvider: env.sqlcipherProvider,
        tzdataProvider: env.tzdataProvider,
        zlibProvider: env.zlibProvider,
        systemProgramsProvider: env.systemProgramsProvider,
        nativeLibraryProvider: env.nativeLibraryProvider ?? undefined,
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

      // Attach precompiled WASM Dalvik core via attachCore (supports coreMemory & realThreads)
      const coreMemOpt = coreMemoryRaw && !checkCoreMemory(coreMemoryRaw).error
        ? sanitizeCoreMemory(coreMemoryRaw)
        : undefined;
      await attachCore(runtime, {
        ...(coreMemOpt ? { memory: coreMemOpt } : {}),
        realThreads: realThreadsRequested,
        onRealThreadActivity: () => { if (!busy) armPump(); },
      });

      runtime.contentRasterOptions = { transport: 'rgba' };
      runtime.layerPixels = true;
      runtime.layerRasterOptions = { transport: 'rgba' };
      runtime.textRasterScale = Math.min(4, Math.max(1, Math.round(sessionScale)));
      runtime.gcEnabled = true;
      runtime.platform.hostEventLoop = true;
      runtime.platform.hardwareWindow = true;
      runtime.platform.glesPath = 'cpu';
      runtime.platform.glPresent = frame => {
        if (stopped || !frame || frame.viewId === undefined) return;
        const pixels = frame.bitmap?.pixels ?? frame.pixels ?? null;
        if (pixels && frame.width > 0 && frame.height > 0) {
          glFrames.set(frame.viewId, {
            width: frame.width,
            height: frame.height,
            pixels: Uint8Array.from(pixels),
            frame: frame.frame ?? 0,
          });
          snapshotRevision++;
          if (started && !busy) pushFrame();
        }
        try { frame.bitmap?.close?.(); } catch {}
      };

      runtime.platform.onExternalActivity = () => { if (!busy) armPump(); };
      runtime.platform.permissionDialogs = false;
      runtime.platform.onPermissionRequest = req => {
        // Avoid hanging apps requesting permissions in headless/native mode: auto-dismiss unless configured
        runtime?.platform?.runtimePermissions?.respond?.(runtime, req.id, null);
      };

      runtime.monitor.configure({ budgetMs: OPERATION_WALL_LIMIT_MS });
      applyTimeLimits(runtime, eventSeconds);

      // Attach live Network log streaming
      netlog = createNetlog({
        post: message => {
          if (stopped || !message) return;
          if (message.reset) networkEntries.clear();
          for (const row of message.rows ?? []) {
            if (!row || !Number.isFinite(row.seq)) continue;
            networkEntries.delete(row.seq);
            networkEntries.set(row.seq, row);
            while (networkEntries.size > NET_RING_LIMIT) {
              networkEntries.delete(networkEntries.keys().next().value);
            }
            if (typeof onNetwork === 'function') {
              try { onNetwork({ platform: 'android', ...row }); } catch {}
            }
          }
        },
      });
      netlog.attach(runtime);

      applyOptionalLabRules(runtime);

      // Optional file-backed app data persistence (SharedPreferences, SQLite, Keystore)
      if (appDataDir) {
        try {
          const backend = createFileAppDataBackend(appDataDir);
          const attached = await attachAppData(runtime, { backend, keep: true, clear: false });
          appData = attached.persistence;
        } catch (err) {
          emitLog('warn', 'AppData', `Could not attach app data at ${appDataDir}: ${err?.message ?? err}`);
        }
      }

      composeSemantics = createComposeSemanticsDriver(runtime);

      // Extract real Android application label
      try {
        const info = launcherInfo(runtime);
        if (info?.label && info.label !== packageId) appName = info.label;
        else if (packageId) appName = packageId.split('.').pop();
      } catch {
        if (packageId) appName = packageId.split('.').pop();
      }

      // Sync logical dimensions with resolved device (e.g. if preset/landscape was requested)
      sessionWidth = currentDevice.widthDp;
      sessionHeight = currentDevice.heightDp;

      // Launch Activity and settle initial layout/draw frames
      runtime.launch(requestedActivity);
      currentSnapshot = drainVMEvents(runtime, { settle: true, allowClockAdvance: true, maxMs: FIRST_FRAME_SETTLE_MS });
      netlog.flush();
      surfaceThreadFailure();
      snapshotRevision++;
      started = true;
      bootMs = Math.round((performance.now() - t0) * 100) / 100;

      emitLog('info', 'AndroidEngine', `Booted ${appName} (${packageId}) on WASM ${env.coreVariant}${arm64Native ? ' + ARM64' : ''} in ${bootMs}ms`);
      emitState('running', { bootMs, engineMode, width: sessionWidth, height: sessionHeight });

      // Render & push first frame
      const firstFrame = renderCurrentFrame({ format: 'rgba' });
      if (typeof onFrame === 'function') {
        try { onFrame(firstFrame); } catch { /* ignore */ }
      }
      armPump();

      // Post-launch memory trim once initial burst settles
      trimTimer = setTimeout(() => {
        trimTimer = null;
        memoryTrim({ aggressive: false });
      }, 1800);
      trimTimer.unref?.();

      return {
        width: sessionWidth,
        height: sessionHeight,
        appName,
        packageId,
        activity: currentSnapshot?.activityName ?? '',
        bootMs,
        engineMode,
        platform: 'android',
      };
    },

    async getFrame(opts = {}) {
      ensureRunning();
      const format = opts?.format === 'png' ? 'png' : 'rgba';
      const force = opts?.force === true;
      return renderCurrentFrame({ format, force });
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
      let isInteractiveMotion = false;

      if (type === 'requestframe') {
        currentSnapshot = runtime.snapshot();
        snapshotRevision++;
        pushFrame({ force: true });
        return { handled: true, activity: currentSnapshot?.activityName ?? null };
      }

      await awaitSuspendedMain(type);
      busy = true;
      try {
        runtime.steps = 0;
        if (type === 'tap') {
          handled = performTapAt(x, y);
        } else if (type === 'pointerdown') {
          const hit = hitTestSnapshot(currentSnapshot, x, y, sessionWidth, sessionHeight);
          const { dpX, dpY } = pxToDp(x, y);
          activePointer = {
            startX: dpX,
            startY: dpY,
            lastX: dpX,
            lastY: dpY,
            moved: false,
            ownerViewId: null,
            originX: 0,
            originY: 0,
          };
          if (hit) {
            for (const item of hit.chain) {
              if (isPointerTarget(item.view)) {
                activePointer.ownerViewId = item.view.id;
                activePointer.originX = item.left;
                activePointer.originY = item.top;
                dispatchPointer(runtime, {
                  ownerViewId: item.view.id,
                  action: ACTION_DOWN,
                  x: item.localX,
                  y: item.localY,
                  t: performance.now(),
                });
                handled = true;
                isInteractiveMotion = true;
                break;
              }
            }
          }
          if (!handled) mutated = false;
        } else if (type === 'pointermove') {
          if (activePointer) {
            const { dpX, dpY } = pxToDp(x, y);
            const stepDx = dpX - activePointer.lastX;
            const stepDy = dpY - activePointer.lastY;
            const totalDist = Math.hypot(dpX - activePointer.startX, dpY - activePointer.startY);
            if (totalDist >= 8) activePointer.moved = true;
            activePointer.lastX = dpX;
            activePointer.lastY = dpY;
            if (activePointer.ownerViewId !== null) {
              dispatchPointer(runtime, {
                ownerViewId: activePointer.ownerViewId,
                action: ACTION_MOVE,
                x: dpX - activePointer.originX,
                y: dpY - activePointer.originY,
                t: performance.now(),
              });
              handled = true;
              isInteractiveMotion = true;
            } else if (activePointer.moved && (Math.abs(stepDx) >= 1 || Math.abs(stepDy) >= 1)) {
              const { sx, sy } = pxToDp(0, 0);
              handled = performScroll(x, y, -stepDx / sx, -stepDy / sy);
              isInteractiveMotion = true;
            } else {
              mutated = false;
            }
          } else {
            mutated = false;
          }
        } else if (type === 'pointerup') {
          const prev = activePointer;
          activePointer = null;
          const { dpX, dpY } = pxToDp(x, y);
          if (prev?.ownerViewId !== null && prev?.ownerViewId !== undefined) {
            dispatchPointer(runtime, {
              ownerViewId: prev.ownerViewId,
              action: ACTION_UP,
              x: dpX - prev.originX,
              y: dpY - prev.originY,
              t: performance.now(),
            });
            handled = true;
          } else if (!prev?.moved) {
            handled = performTapAt(x, y);
          } else {
            mutated = false;
          }
        } else if (type === 'pointercancel') {
          const prev = activePointer;
          activePointer = null;
          if (prev?.ownerViewId !== null && prev?.ownerViewId !== undefined) {
            const { dpX, dpY } = pxToDp(Number.isFinite(x) ? x : 0, Number.isFinite(y) ? y : 0);
            dispatchPointer(runtime, {
              ownerViewId: prev.ownerViewId,
              action: ACTION_CANCEL,
              x: dpX - prev.originX,
              y: dpY - prev.originY,
              t: performance.now(),
            });
            handled = true;
          } else {
            mutated = false;
          }
        } else if (type === 'swipe') {
          const hit = hitTestSnapshot(currentSnapshot, x, y, sessionWidth, sessionHeight);
          const { sx, sy } = pxToDp(0, 0);
          const dpDx = dx * sx;
          const dpDy = dy * sy;
          const pointerItem = hit?.chain.find(item => isPointerTarget(item.view));
          if (pointerItem) {
            let t = performance.now();
            dispatchPointer(runtime, { ownerViewId: pointerItem.view.id, action: ACTION_DOWN, x: pointerItem.localX, y: pointerItem.localY, t });
            for (let i = 1; i <= 5; i++) {
              t += 16;
              dispatchPointer(runtime, {
                ownerViewId: pointerItem.view.id,
                action: ACTION_MOVE,
                x: pointerItem.localX + (dpDx * i) / 5,
                y: pointerItem.localY + (dpDy * i) / 5,
                t,
              });
            }
            dispatchPointer(runtime, { ownerViewId: pointerItem.view.id, action: ACTION_UP, x: pointerItem.localX + dpDx, y: pointerItem.localY + dpDy, t: t + 16 });
            handled = true;
          } else {
            handled = performScroll(x, y, -dx, -dy);
          }
        } else if (type === 'scroll') {
          handled = performScroll(x, y, dx, dy);
          isInteractiveMotion = true;
        } else if (type === 'text') {
          handled = commitTextToFocused(event.text);
        } else if (type === 'key') {
          handled = performKeyInput(event.key, event.code, event.action || 'down');
          if (!handled && event.action === 'up') mutated = false;
        } else if (type === 'back') {
          if (runtime.platform?.taskInBackground) {
            runtime.resumeTask?.();
          } else {
            runtime.back();
          }
          handled = true;
        } else if (type === 'home') {
          if (typeof runtime.home === 'function') runtime.home();
          else runtime.launch();
          handled = true;
        } else if (type === 'recents') {
          if (runtime.platform?.taskInBackground && typeof runtime.resumeTask === 'function') {
            runtime.resumeTask();
          } else if (typeof runtime.home === 'function') {
            runtime.home();
          }
          handled = true;
        } else if (type === 'restart') {
          if (typeof runtime.reloadActivity === 'function') runtime.reloadActivity({ mode: 'reopen' });
          else runtime.launch(requestedActivity);
          handled = true;
        } else {
          mutated = false;
        }

        if (mutated) {
          currentSnapshot = drainVMEvents(runtime, {
            settle: !isInteractiveMotion,
            framePaced: isInteractiveMotion,
            allowClockAdvance: type === 'tap' || type === 'back' || type === 'restart' || type === 'text' || type === 'key',
            maxClockFrames: 8,
          });
          netlog?.flush();
          surfaceThreadFailure();
          snapshotRevision++;
          pushFrame();
          emitState('running');
        }
      } catch (err) {
        emitLog('error', 'AndroidInput', err?.message ?? String(err));
        return { handled: false, error: err?.message ?? String(err) };
      } finally {
        busy = false;
        armPump();
      }

      return { handled, activity: currentSnapshot?.activityName ?? null };
    },

    async setDevice(patch = {}) {
      ensureRunning();
      const explicitDims = patch.width !== undefined || patch.height !== undefined;
      const merged = {
        device: patch.device ?? (patch.screen ? patch.screen : explicitDims ? 'custom' : currentDevice.screen),
        width: patch.width ?? currentDevice.customScreen?.width ?? sessionWidth,
        height: patch.height ?? currentDevice.customScreen?.height ?? sessionHeight,
        orientation: patch.orientation ?? currentDevice.orientation,
        darkTheme: patch.darkTheme ?? patch.dark ?? (patch.theme !== undefined ? patch.theme === 'dark' : currentDevice.darkTheme),
        locale: patch.locale ?? currentDevice.locale,
        timeZone: patch.timeZone ?? currentDevice.timeZone,
        fontScale: patch.fontScale ?? currentDevice.fontScale,
        animatorScale: patch.animatorScale ?? currentDevice.animatorScale,
        hour24: patch.hour24 ?? currentDevice.hour24,
        battery: patch.battery !== undefined ? patch.battery : currentDevice.battery,
        charging: patch.charging !== undefined ? patch.charging : currentDevice.battery?.charging,
        connectivity: patch.connectivity ?? currentDevice.connectivity,
        navigation: patch.navigation ?? currentDevice.navigation,
        statusBarHeight: patch.statusBarHeight ?? currentDevice.statusBarHeightDp,
        network: {
          allowedHosts: patch.allowedHosts ?? patch.network?.allowedHosts ?? currentDevice.network?.allowedHosts ?? ['*'],
          proxyUrl: patch.proxyUrl ?? patch.network?.proxyUrl ?? currentDevice.network?.proxyUrl ?? '',
          hostMap: patch.hostMap ?? patch.hostRedirects ?? patch.network?.hostMap ?? patch.network?.hostRedirects ?? currentDevice.network?.hostMap ?? [],
        },
      };
      currentDevice = buildDeviceSettings(merged, sessionWidth, sessionHeight);
      sessionWidth = currentDevice.widthDp;
      sessionHeight = currentDevice.heightDp;

      busy = true;
      let outcome = null;
      try {
        runtime.steps = 0;
        outcome = runtime.platform.deviceState.apply(runtime, currentDevice);
        currentSnapshot = drainVMEvents(runtime, { settle: true, allowClockAdvance: true, maxClockFrames: 12 });
        netlog?.flush();
        snapshotRevision++;
        pushFrame({ force: true });
        emitState('running', { width: sessionWidth, height: sessionHeight, device: currentDevice });
      } finally {
        busy = false;
        armPump();
      }
      return { ok: true, outcome, width: sessionWidth, height: sessionHeight, device: currentDevice };
    },

    configure(patch = {}) {
      return session.setDevice(patch);
    },

    async reloadActivity(opts = {}) {
      ensureRunning();
      const rawMode = typeof opts === 'string' ? opts : opts?.mode;
      const validMode = rawMode === 'reopen' ? 'reopen' : 'recreate';
      busy = true;
      try {
        runtime.steps = 0;
        if (runtime.platform?.taskInBackground && typeof runtime.resumeTask === 'function') {
          runtime.resumeTask();
        }
        runtime.reloadActivity({ mode: validMode });
        currentSnapshot = drainVMEvents(runtime, { settle: true, allowClockAdvance: true, maxClockFrames: 16 });
        netlog?.flush();
        snapshotRevision++;
        pushFrame({ force: true });
        emitState('running');
      } finally {
        busy = false;
        armPump();
      }
      return { ok: true, mode: validMode, activity: currentSnapshot?.activityName ?? null };
    },

    async relaunch(opts = {}) {
      return session.reloadActivity({ mode: opts?.mode === 'recreate' ? 'recreate' : 'reopen' });
    },

    async openIntent(intent = {}) {
      ensureRunning();
      busy = true;
      let deepLink = null;
      try {
        runtime.steps = 0;
        const normalized = typeof intent === 'string' ? { data: intent } : intent;
        deepLink = startDeepLink(runtime, normalized);
        currentSnapshot = drainVMEvents(runtime, { settle: true, allowClockAdvance: true, maxClockFrames: 16 });
        netlog?.flush();
        snapshotRevision++;
        pushFrame({ force: true });
        emitState('running');
      } finally {
        busy = false;
        armPump();
      }
      return { ok: !!deepLink?.ok, deepLink, activity: currentSnapshot?.activityName ?? null };
    },

    openURL(url) {
      return session.openIntent({ data: String(url || ''), action: 'android.intent.action.VIEW' });
    },

    async memoryWarning() {
      ensureRunning();
      busy = true;
      try {
        runtime.steps = 0;
        runtime.platform?.componentCallbacks?.dispatchTrimMemory?.(runtime, 15); // TRIM_MEMORY_RUNNING_CRITICAL
        runtime.platform?.componentCallbacks?.dispatchLowMemory?.(runtime);
        currentSnapshot = drainVMEvents(runtime, { settle: false });
        snapshotRevision++;
      } finally {
        busy = false;
      }
      memoryTrim({ aggressive: true });
      armPump();
      return { ok: true };
    },

    async getLayoutBounds({ names = true } = {}) {
      ensureRunning();
      const snap = currentSnapshot ?? runtime.snapshot();
      if (composeSemantics && !snap.composeSemantics) {
        try { snap.composeSemantics = composeSemantics.snapshot(); } catch {}
      }
      let inspection = null;
      if (names) {
        try {
          inspection = runtime.runDiagnostic(() => inspectCompose(runtime, { maxNodes: 2000 }), null);
        } catch {
          inspection = null;
        }
      }
      const { contentFrame } = screenDimensionsOf(snap, sessionWidth, sessionHeight);
      const ox = contentFrame?.left || 0;
      const oy = contentFrame?.top || 0;
      const rawElements = buildLayoutBoundsElements(inspection, snap);
      const elements = rawElements.map(el => {
        const b = el?.windowBounds || el?.bounds;
        if (!b || !Number.isFinite(b.left)) return el;
        // Shift main-window content-relative bounds into full viewport coordinates (below status bar)
        const isSubWindow = el.window && el.window.kind && el.window.kind !== 'main';
        const dx = isSubWindow ? 0 : ox;
        const dy = isSubWindow ? 0 : oy;
        const shifted = { left: b.left + dx, top: b.top + dy, right: b.right + dx, bottom: b.bottom + dy };
        return { ...el, bounds: shifted };
      });
      return {
        screen: { width: sessionWidth, height: sessionHeight },
        activity: snap.activityName ?? null,
        elements,
      };
    },

    async inspectCompose({ maxNodes = 2000 } = {}) {
      ensureRunning();
      return runtime.runDiagnostic(() => inspectCompose(runtime, { maxNodes }), null);
    },

    async getViewTree({ maxNodes = 2000 } = {}) {
      ensureRunning();
      const snap = currentSnapshot ?? runtime.snapshot();
      let compose = null;
      try {
        compose = runtime.runDiagnostic(() => inspectCompose(runtime, { maxNodes }), null);
      } catch {
        compose = null;
      }
      return {
        activity: snap.activityName ?? null,
        views: snap.views ?? [],
        compose,
      };
    },

    async getDiagnostics() {
      ensureRunning();
      let semantics = null;
      try { semantics = runtime.runDiagnostic(() => composeSemantics?.snapshot?.() ?? null, null); } catch {}
      const state = runtime.runDiagnostic(() => buildScreenState(runtime, { semantics }), null) ?? { text: '', blank: false, reasons: [] };
      const summaryLines = runtime.runDiagnostic(() => reportSummary(runtime, { tela: state.tela }), []) ?? [];
      const text = [...summaryLines, '', state.text].filter(Boolean).join('\n');
      const diag = {
        platform: 'android',
        packageId,
        appName,
        activity: currentSnapshot?.activityName ?? null,
        blank: !!state.blank,
        reasons: state.reasons ?? [],
        text,
        stats: session.getStats(),
      };
      if (typeof onDiagnostics === 'function') {
        try { onDiagnostics(diag); } catch {}
      }
      return diag;
    },

    getNetworkLog({ since = -1, limit = 200 } = {}) {
      const rows = [...networkEntries.values()]
        .filter(e => e.seq > since)
        .sort((a, b) => a.seq - b.seq);
      const page = rows.slice(0, Math.max(1, Math.min(2000, Number(limit) || 200)));
      return {
        entries: page,
        next: page.length ? page[page.length - 1].seq : since,
        more: rows.length > page.length,
        total: networkEntries.size,
      };
    },

    async setNetworkRules(rules = {}) {
      ensureRunning();
      const applied = {};
      const mocks = rules.mocks ?? rules.endpointMocks;
      if (Array.isArray(mocks)) applied.mocks = applyEndpointMocks(runtime, mocks);
      const har = rules.harReplay ?? rules.har;
      if (har !== undefined) applied.harReplay = applyHarReplay(runtime, har);
      const blocks = rules.blocks ?? rules.blockedCalls;
      if (Array.isArray(blocks)) applied.blocks = applyBlockedCalls(runtime, blocks);
      const hostMap = rules.hostMap ?? rules.hostRedirects;
      if (hostMap || rules.allowedHosts || rules.proxyUrl !== undefined) {
        await session.setDevice({
          network: {
            allowedHosts: rules.allowedHosts ?? currentDevice.network?.allowedHosts ?? ['*'],
            proxyUrl: rules.proxyUrl ?? currentDevice.network?.proxyUrl ?? '',
            hostMap: hostMap ?? currentDevice.network?.hostMap ?? [],
          },
        });
        applied.deviceNetwork = true;
      }
      return { ok: true, applied };
    },

    async pluginQuery(query, args = {}) {
      ensureRunning();
      const q = String(query || '').trim();
      if (q === 'layoutBounds') return session.getLayoutBounds(args);
      if (q === 'composeTree') return session.inspectCompose(args);
      if (q === 'viewTree') return session.getViewTree(args);
      if (q === 'diagnostics') return session.getDiagnostics();
      if (q === 'network') return session.getNetworkLog(args);
      if (q === 'activity') return { activity: currentSnapshot?.activityName ?? null, packageId, taskInBackground: !!runtime?.platform?.taskInBackground };
      if (q === 'screenState') {
        let semantics = null;
        try { semantics = runtime.runDiagnostic(() => composeSemantics?.snapshot?.() ?? null, null); } catch {}
        return runtime.runDiagnostic(() => buildScreenState(runtime, { semantics }), null);
      }
      throw new Error(`Unsupported Android pluginQuery: ${q}`);
    },

    getStats() {
      let fps = 0;
      if (frameTimes.length >= 2) {
        const span = frameTimes[frameTimes.length - 1] - frameTimes[0];
        if (span > 0) fps = Math.round(((frameTimes.length - 1) / (span / 1000)) * 10) / 10;
      }
      const rss = typeof process !== 'undefined' && process.memoryUsage ? process.memoryUsage().rss : 0;
      const wasmLive = runtime?.wasm?.memoryInfo?.() ?? null;
      const memBytes = (wasmLive ? (wasmLive.liveBytes + wasmLive.metaBytes) : 0) + (runtime?.skia?.CanvasKit?.HEAPU8?.buffer?.byteLength ?? 0) || rss;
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
      if (pumpTimer) { clearTimeout(pumpTimer); pumpTimer = null; }
      if (trimTimer) { clearTimeout(trimTimer); trimTimer = null; }
      if (tierTimer) { clearTimeout(tierTimer); tierTimer = null; }
      if (runtime) {
        try { runtime.fileMappings?.flushAll?.(); } catch {}
        try { await appData?.close?.(); } catch {}
        try { runtime.network?.worker?.worker?.terminate?.(); } catch {}
        try { runtime.wasm?.dispose?.(); } catch {}
        try { disposeRegex(runtime); } catch {}
        try { disposeColorFilters(runtime); } catch {}
        try { disposeRenderNodes(runtime); } catch {}
        try { disposeTextLayout(runtime); } catch {}
        try { runtime.platform?.disposeGles?.(); } catch {}
        try { runtime.skiaHost?.dispose?.(); } catch {}
        try { runtime.gpuRaster?.dispose?.(); } catch {}
        try { runtime.rasterCache?.clear?.(); } catch {}
        runtime = null;
      }
      appData = null;
      netlog = null;
      glFrames.clear();
      networkEntries.clear();
      currentSnapshot = null;
      cachedFrame = null;
      composeSemantics = null;
      lastApkBuffer = null;
      emitState('stopped');
    },
  };

  return session;
}
