/**
 * Mobile Browser Lab — Browser-Only Static Mode Engine Loader & Auto-Detector
 * Dynamically imports engines/android/web-adapter.mjs and engines/ios/web-adapter.mjs
 * relative to the deployed site base (works at root / AND subpaths like /mobile-browser-lab/).
 */

import { normalizeDemoList, resolveAppAssetUrl } from './ws-client.js';

const FALLBACK_STATIC_DEMOS = [
  {
    id: 'android-dashboard',
    platform: 'android',
    name: 'XML Dashboard',
    fileName: 'xml-dashboard.apk',
    url: 'demos/android/xml-dashboard.apk',
    sizeBytes: 17783,
    description: 'Interactive Android XML + ARSC dashboard (39 Views, forms, 2 Activities)',
  },
  {
    id: 'android-navigation',
    platform: 'android',
    name: 'Multi-Activity Counter',
    fileName: 'xml-navigation.apk',
    url: 'demos/android/xml-navigation.apk',
    sizeBytes: 12841,
    description: 'Multi-Activity counter with Intent extras & Back stack',
  },
  {
    id: 'ios-counter',
    platform: 'ios',
    name: 'SwiftUI Counter',
    fileName: '03-counter.ipa',
    url: 'demos/ios/03-counter.ipa',
    sizeBytes: 19992,
    description: 'arm64 SwiftUI Counter (Increment / Decrement / Reset)',
  },
  {
    id: 'ios-realistic',
    platform: 'ios',
    name: 'iOS Realistic App',
    fileName: '10-realistic.ipa',
    url: 'demos/ios/10-realistic.ipa',
    sizeBytes: 192791,
    description: 'Multi-tab SwiftUI app (Feed, Collections, Settings, ScrollView)',
  },
];

const adapterCache = {
  android: null,
  ios: null,
};

/**
 * Inspect filename and binary magic bytes / ZIP entry names to detect 'android' vs 'ios'.
 */
export async function detectPlatform(fileOrBytes, fileName = '') {
  const lower = String(fileName || (fileOrBytes && fileOrBytes.name) || '').toLowerCase();

  if (/\.(apk|aab|apks|xapk|apkm)$/.test(lower)) return 'android';
  if (/\.ipa$|\.app\.zip$|\.app$/.test(lower)) return 'ios';

  // Read header slice (first 256 KB) to inspect Mach-O magic or ZIP filenames
  let bytes = null;
  if (fileOrBytes instanceof Uint8Array) {
    bytes = fileOrBytes;
  } else if (fileOrBytes instanceof ArrayBuffer) {
    bytes = new Uint8Array(fileOrBytes);
  } else if (fileOrBytes && typeof fileOrBytes.slice === 'function') {
    const headBuf = await fileOrBytes.slice(0, 262144).arrayBuffer();
    bytes = new Uint8Array(headBuf);
  }

  if (bytes && bytes.byteLength >= 4) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const magic = view.getUint32(0, false);

    // Mach-O 64-bit / Universal fat binary magics -> iOS
    if (
      magic === 0xfeedfacf ||
      magic === 0xcffaedfe ||
      magic === 0xfeedface ||
      magic === 0xcefaedfe ||
      magic === 0xcafebabe ||
      magic === 0xbebafeca
    ) {
      return 'ios';
    }

    // ZIP signature: PK\x03\x04 — scan ASCII entry paths in header slice
    if (magic === 0x504b0304) {
      const text = new TextDecoder('latin1').decode(bytes.subarray(0, Math.min(bytes.byteLength, 131072)));
      if (text.includes('AndroidManifest.xml') || text.includes('classes.dex')) {
        return 'android';
      }
      if (text.includes('Payload/') || text.includes('.app/Info.plist') || text.includes('Info.plist')) {
        return 'ios';
      }
    }
  }

  // Fallback heuristic on filename keywords
  if (lower.includes('ios') || lower.includes('iphone') || lower.includes('swift')) return 'ios';
  return 'android';
}

/**
 * Dynamically load static demos manifest for Browser-Only mode (subpath-safe).
 */
export async function fetchStaticDemos() {
  const manifestUrl = resolveAppAssetUrl('demos/manifest.json');
  try {
    const res = await fetch(manifestUrl, { headers: { Accept: 'application/json' }, cache: 'no-store' });
    if (res.ok && (res.headers.get('content-type') || '').includes('json')) {
      const data = await res.json();
      const normalized = normalizeDemoList(data);
      if (normalized.length > 0) return normalized;
    }
  } catch {
    // Fall through to adapter / HEAD-verified fallbacks
  }

  // Probe each platform independently: adapter exports first, then HEAD-verified fallback demos
  const discovered = [];
  for (const platform of ['android', 'ios']) {
    let platDemos = [];
    try {
      const mod = await loadWebAdapterModule(platform);
      const caps = typeof mod.capabilities === 'function' ? mod.capabilities() : null;
      const raw = (caps && caps.demos) || mod.demos || [];
      if (Array.isArray(raw) && raw.length) {
        platDemos = normalizeDemoList(raw.map((d) => ({ ...d, platform })));
      }
    } catch {
      // Adapter not available or does not export capabilities()
    }

    if (platDemos.length === 0) {
      const fallbacks = FALLBACK_STATIC_DEMOS
        .filter((d) => d.platform === platform)
        .map((d) => ({ ...d, url: resolveAppAssetUrl(d.url) }));
      const checked = await Promise.all(
        fallbacks.map(async (demo) => {
          try {
            const res = await fetch(demo.url, { method: 'HEAD' });
            if (res.ok) {
              const cl = Number(res.headers.get('content-length') || 0);
              return cl > 0 ? { ...demo, sizeBytes: cl } : demo;
            }
          } catch {
            // ignore
          }
          return null;
        })
      );
      const existing = checked.filter(Boolean);
      platDemos = existing.length > 0 ? existing : fallbacks;
    }

    discovered.push(...platDemos);
  }

  return discovered.length > 0
    ? discovered
    : FALLBACK_STATIC_DEMOS.map((d) => ({ ...d, url: resolveAppAssetUrl(d.url) }));
}

/**
 * Lazy-load the browser web-adapter module for Android or iOS (subpath-safe).
 */
export async function loadWebAdapterModule(platform) {
  if (adapterCache[platform]) return adapterCache[platform];

  const relPath = `engines/${platform}/web-adapter.mjs`;
  const primaryUrl = resolveAppAssetUrl(relPath);
  const paths = [
    primaryUrl,
    new URL(`../${relPath}`, import.meta.url).href,
  ];

  let lastErr = null;
  for (const url of paths) {
    try {
      const mod = await import(url);
      adapterCache[platform] = mod;
      return mod;
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(
    `Could not load ${platform.toUpperCase()} browser adapter (${primaryUrl}): ${lastErr ? lastErr.message : 'not found'}`
  );
}

/**
 * Mount either the Android or iOS browser-only runtime inside a device viewport.
 */
export async function mountBrowserEngine({
  platform,
  container,
  canvas,
  width = 390,
  height = 844,
  scale = 2,
  onFrame,
  onLog,
  onState,
  onStats,
}) {
  const mod = await loadWebAdapterModule(platform);
  const mountFn =
    platform === 'ios'
      ? mod.mountIosWeb || mod.mountWeb || mod.default
      : mod.mountAndroidWeb || mod.mountWeb || mod.default;

  if (typeof mountFn !== 'function') {
    throw new Error(`Invalid ${platform} web-adapter: missing mount function`);
  }

  return await mountFn({
    container,
    canvas,
    width,
    height,
    scale,
    bindPointer: false,
    onFrame,
    onLog,
    onState,
    onStats,
  });
}

/**
 * Pack a webkitdirectory FileList (an unpacked macOS/iOS .app bundle folder)
 * into a minimal uncompressed ZIP Uint8Array so both native and browser runners accept it cleanly!
 */
export async function packFolderAsZip(fileList) {
  const files = Array.from(fileList || []);
  if (!files.length) throw new Error('No files selected');

  const encoder = new TextEncoder();
  const entries = [];
  let offset = 0;

  // Standard CRC32 table
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[i] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };

  const parts = [];
  for (const file of files) {
    const relPath = (file.webkitRelativePath || file.name).replace(/^\/+/, '');
    const nameBytes = encoder.encode(relPath);
    const data = new Uint8Array(await file.arrayBuffer());
    const crc = crc32(data);

    const local = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true); // UTF-8
    lv.setUint16(8, 0, true); // STORE
    lv.setUint32(14, crc, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);

    parts.push(local, data);
    entries.push({ nameBytes, crc, size: data.length, offset });
    offset += local.length + data.length;
  }

  const cdStart = offset;
  for (const e of entries) {
    const cd = new Uint8Array(46 + e.nameBytes.length);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint32(16, e.crc, true);
    cv.setUint32(20, e.size, true);
    cv.setUint32(24, e.size, true);
    cv.setUint16(28, e.nameBytes.length, true);
    cv.setUint32(42, e.offset, true);
    cd.set(e.nameBytes, 46);
    parts.push(cd);
    offset += cd.length;
  }

  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, offset - cdStart, true);
  ev.setUint32(16, cdStart, true);
  parts.push(eocd);
  offset += eocd.length;

  const out = new Uint8Array(offset);
  let pos = 0;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.length;
  }

  const rootName = (files[0].webkitRelativePath || 'App.app').split('/')[0] || 'App.app';
  const zipName = rootName.endsWith('.app') ? `${rootName}.zip` : `${rootName}.app.zip`;
  return { bytes: out, fileName: zipName };
}
