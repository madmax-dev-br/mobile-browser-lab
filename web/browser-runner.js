/**
 * Mobile Browser Lab — Browser-Only Static Mode Engine Loader, Auto-Detector,
 * Folder Drop/Pack Helper, and COOP/COEP Isolation Service Worker Controller.
 * Dynamically imports engines/android/web-adapter.mjs and engines/ios/web-adapter.mjs
 * relative to the deployed site base (works at root / AND subpaths like /mobile-browser-lab/).
 */

import { normalizeDemoList, resolveAppAssetUrl } from './ws-client.js';

const FALLBACK_STATIC_DEMOS = [
  {
    id: 'android-dashboard',
    demoId: 'android:android-dashboard',
    platform: 'android',
    name: 'XML Dashboard',
    fileName: 'xml-dashboard.apk',
    url: 'demos/android/xml-dashboard.apk',
    sizeBytes: 17783,
    description: 'Interactive Android XML + ARSC dashboard (39 Views, forms, 2 Activities)',
  },
  {
    id: 'android-navigation',
    demoId: 'android:android-navigation',
    platform: 'android',
    name: 'Multi-Activity Counter',
    fileName: 'xml-navigation.apk',
    url: 'demos/android/xml-navigation.apk',
    sizeBytes: 12841,
    description: 'Multi-Activity counter with Intent extras & Back stack',
  },
  {
    id: 'ios-counter',
    demoId: 'ios:ios-counter',
    platform: 'ios',
    name: 'SwiftUI Counter',
    fileName: '03-counter.ipa',
    url: 'demos/ios/03-counter.ipa',
    sizeBytes: 19992,
    description: 'arm64 SwiftUI Counter (Increment / Decrement / Reset)',
  },
  {
    id: 'ios-realistic',
    demoId: 'ios:ios-realistic',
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

const MACHO_MAGICS = new Set([
  0xfeedfacf, // MH_MAGIC_64
  0xcffaedfe, // MH_CIGAM_64
  0xfeedface, // MH_MAGIC
  0xcefaedfe, // MH_CIGAM
  0xcafebabe, // FAT_MAGIC
  0xbebafeca, // FAT_CIGAM
  0xcafebabf, // FAT_MAGIC_64
  0xbfbafeca, // FAT_CIGAM_64
]);

function inspectZipSliceForPlatform(bytes) {
  if (!bytes || bytes.byteLength < 4) return null;
  const text = new TextDecoder('latin1').decode(bytes);
  if (
    text.includes('AndroidManifest.xml') ||
    text.includes('classes.dex') ||
    text.includes('base/manifest/AndroidManifest.xml') ||
    text.includes('BundleConfig.pb') ||
    text.includes('base.apk')
  ) {
    return 'android';
  }
  if (text.includes('Payload/') || text.includes('.app/Info.plist') || text.includes('Info.plist')) {
    return 'ios';
  }
  return null;
}

/**
 * Inspect filename, Mach-O magic bytes, and ZIP header + EOCD tail to detect 'android' vs 'ios'.
 */
export async function detectPlatform(fileOrBytes, fileName = '') {
  const lower = String(fileName || (fileOrBytes && fileOrBytes.name) || '').toLowerCase();

  if (/\.(apk|aab|apks|xapk|apkm)$/.test(lower)) return 'android';
  if (/\.ipa$|\.app\.zip$|\.app$/.test(lower)) return 'ios';

  let headBytes = null;
  let tailBytes = null;
  if (fileOrBytes instanceof Uint8Array) {
    headBytes = fileOrBytes.subarray(0, Math.min(fileOrBytes.byteLength, 131072));
    if (fileOrBytes.byteLength > 131072) {
      tailBytes = fileOrBytes.subarray(Math.max(0, fileOrBytes.byteLength - 65536));
    }
  } else if (fileOrBytes instanceof ArrayBuffer) {
    const u8 = new Uint8Array(fileOrBytes);
    headBytes = u8.subarray(0, Math.min(u8.byteLength, 131072));
    if (u8.byteLength > 131072) {
      tailBytes = u8.subarray(Math.max(0, u8.byteLength - 65536));
    }
  } else if (fileOrBytes && typeof fileOrBytes.slice === 'function') {
    const total = Number(fileOrBytes.size || 0);
    const headBuf = await fileOrBytes.slice(0, Math.min(total || 131072, 131072)).arrayBuffer();
    headBytes = new Uint8Array(headBuf);
    if (total > 131072) {
      const tailBuf = await fileOrBytes.slice(Math.max(0, total - 65536), total).arrayBuffer();
      tailBytes = new Uint8Array(tailBuf);
    }
  }

  if (headBytes && headBytes.byteLength >= 4) {
    const view = new DataView(headBytes.buffer, headBytes.byteOffset, headBytes.byteLength);
    const magic = view.getUint32(0, false);

    if (MACHO_MAGICS.has(magic)) return 'ios';

    // ZIP signature: PK\x03\x04 or PK\x05\x06 — inspect EOCD Central Directory tail first, then header slice
    if (magic === 0x504b0304 || magic === 0x504b0506) {
      const fromTail = tailBytes ? inspectZipSliceForPlatform(tailBytes) : null;
      if (fromTail) return fromTail;
      const fromHead = inspectZipSliceForPlatform(headBytes);
      if (fromHead) return fromHead;
    }
  }

  if (lower.includes('ios') || lower.includes('iphone') || lower.includes('swift') || lower.includes('mach')) {
    return 'ios';
  }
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
  const paths = [primaryUrl, new URL(`../${relPath}`, import.meta.url).href];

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
  config = null,
  onFrame,
  onLog,
  onState,
  onStats,
  onNetwork,
  onDiagnostics,
  onDownload,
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
    config,
    bindPointer: false,
    onFrame,
    onLog,
    onState,
    onStats,
    onNetwork,
    onDiagnostics,
    onDownload,
  });
}

/**
 * Traverse a dropped DataTransferItem directory entry (such as a macOS/iOS `.app` bundle)
 * recursively into `{ path, file }[]` entries, yielding periodically to keep the UI responsive.
 */
export async function collectDirectoryEntryFiles(dirEntry) {
  const results = [];
  let visited = 0;

  const readAllEntries = (reader) =>
    new Promise((resolve, reject) => {
      const out = [];
      const step = () => {
        reader.readEntries((batch) => {
          if (!batch || batch.length === 0) resolve(out);
          else {
            out.push(...batch);
            step();
          }
        }, reject);
      };
      step();
    });

  const fileOfEntry = (entry) =>
    new Promise((resolve, reject) => entry.file(resolve, reject));

  const walk = async (entry, prefix) => {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isFile) {
      const file = await fileOfEntry(entry);
      results.push({ path: rel, file });
      visited += 1;
      if (visited % 150 === 0) await new Promise((r) => setTimeout(r, 0));
    } else if (entry.isDirectory) {
      const children = await readAllEntries(entry.createReader());
      for (const child of children) {
        await walk(child, rel);
      }
    }
  };

  await walk(dirEntry, '');
  return results;
}

/**
 * Extract either a dropped directory (`{ kind: 'directory', entry }`) or a file (`{ kind: 'file', file }`)
 * from a Drop event's DataTransfer.
 */
export function inspectDropTransfer(dataTransfer) {
  const items = Array.from(dataTransfer?.items || []);
  for (const item of items) {
    if (typeof item.webkitGetAsEntry === 'function') {
      const entry = item.webkitGetAsEntry();
      if (entry && entry.isDirectory) {
        return { kind: 'directory', entry, name: entry.name };
      }
    }
  }
  const file = dataTransfer?.files?.[0] || null;
  return file ? { kind: 'file', file, name: file.name } : null;
}

/**
 * Pack a webkitdirectory FileList or `{ path, file }[]` list (an unpacked macOS/iOS `.app` folder)
 * into a minimal uncompressed ZIP Uint8Array so both native and browser runners accept it cleanly.
 * Yields periodically so large `.app` bundles never stall the browser tab.
 */
export async function packFolderAsZip(fileListOrEntries) {
  const rawList = Array.from(fileListOrEntries || []);
  if (!rawList.length) throw new Error('No files selected');

  const items = rawList.map((item) =>
    item && item.file && typeof item.path === 'string'
      ? { path: item.path.replace(/^\/+/, ''), file: item.file }
      : { path: (item.webkitRelativePath || item.name).replace(/^\/+/, ''), file: item }
  );

  const encoder = new TextEncoder();
  const entries = [];
  let offset = 0;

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
  for (let idx = 0; idx < items.length; idx++) {
    const { path: relPath, file } = items[idx];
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

    if (idx > 0 && idx % 100 === 0) {
      await new Promise((r) => setTimeout(r, 0));
    }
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

  const rootName = (items[0].path || 'App.app').split('/')[0] || 'App.app';
  const zipName = rootName.endsWith('.app') ? `${rootName}.zip` : `${rootName}.app.zip`;
  return { bytes: out, fileName: zipName };
}

/**
 * Opt-in COOP/COEP Cross-Origin Isolation Service Worker controller (web/coi-sw.js)
 * for static hosts (GitHub Pages) so SharedArrayBuffer + parallel guest threads unlock on demand.
 */
const COI_RELOAD_GUARD = 'mbl-coi-reload';

export async function getCoopIsolationState() {
  const isolated = globalThis.crossOriginIsolated === true && typeof SharedArrayBuffer === 'function';
  const canUseSw = Boolean(globalThis.isSecureContext && navigator.serviceWorker);
  let swActive = false;
  if (canUseSw) {
    try {
      const regs = await navigator.serviceWorker.getRegistrations();
      swActive = regs.some((r) =>
        /coi-sw\.js(?:\?|$)/.test(r.active?.scriptURL || r.waiting?.scriptURL || r.installing?.scriptURL || '')
      );
    } catch {
      swActive = false;
    }
  }
  return { isolated, canUseSw, swActive };
}

export async function setCoopIsolation(enable) {
  if (!globalThis.isSecureContext || !navigator.serviceWorker) {
    return { ok: false, reason: 'COOP/COEP Service Worker requires HTTPS or localhost.' };
  }
  if (enable) {
    if (globalThis.crossOriginIsolated === true) {
      try { sessionStorage.removeItem(COI_RELOAD_GUARD); } catch {}
      return { ok: true, status: 'already-isolated' };
    }
    try {
      if (sessionStorage.getItem(COI_RELOAD_GUARD) === '1') {
        sessionStorage.removeItem(COI_RELOAD_GUARD);
        return { ok: false, reason: 'Reload did not activate cross-origin isolation.' };
      }
    } catch {}
    const swUrl = resolveAppAssetUrl('coi-sw.js');
    const reg = await navigator.serviceWorker.register(swUrl, { scope: './' });
    const worker = reg.installing || reg.waiting;
    if (worker) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 4000);
        const check = () => {
          if (worker.state === 'activated' || worker.state === 'redundant') {
            clearTimeout(timer);
            resolve();
          }
        };
        worker.addEventListener('statechange', check);
        check();
      });
    }
    try { sessionStorage.setItem(COI_RELOAD_GUARD, '1'); } catch {}
    window.location.reload();
    return { ok: true, status: 'reloading' };
  }

  // Disable: unregister coi-sw.js if present
  try { sessionStorage.removeItem(COI_RELOAD_GUARD); } catch {}
  const regs = await navigator.serviceWorker.getRegistrations();
  let removed = false;
  for (const reg of regs) {
    const script = reg.active?.scriptURL || reg.waiting?.scriptURL || reg.installing?.scriptURL || '';
    if (/coi-sw\.js(?:\?|$)/.test(script)) {
      if (await reg.unregister()) removed = true;
    }
  }
  if (removed) {
    window.location.reload();
    return { ok: true, status: 'reloading' };
  }
  return { ok: true, status: 'noop' };
}
