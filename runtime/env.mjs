import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const GiB = 1024 * 1024 * 1024;

let cachedEnv = null;

function detectLibc() {
  if (process.platform === 'darwin') return 'darwin';
  if (process.platform === 'win32') return 'msvc';
  if (process.platform !== 'linux') return 'unknown';

  try {
    if (fs.existsSync('/etc/alpine-release')) return 'musl';
  } catch {
    // ignore
  }

  try {
    const libEntries = fs.readdirSync('/lib');
    if (libEntries.some((entry) => entry.startsWith('ld-musl-'))) {
      return 'musl';
    }
  } catch {
    // ignore
  }

  try {
    const report = process.report?.getReport?.();
    if (report?.header?.glibcVersionRuntime) {
      return 'glibc';
    }
  } catch {
    // ignore
  }

  try {
    if (fs.existsSync('/lib/x86_64-linux-gnu/libc.so.6') || fs.existsSync('/lib/aarch64-linux-gnu/libc.so.6')) {
      return 'glibc';
    }
  } catch {
    // ignore
  }

  return 'unknown';
}

function detectDocker() {
  if (process.env.MBL_DOCKER === '1' || process.env.MBL_DOCKER === 'true') {
    return true;
  }
  try {
    if (fs.existsSync('/.dockerenv') || fs.existsSync('/run/.containerenv')) {
      return true;
    }
  } catch {
    // ignore
  }
  try {
    const cgroup = fs.readFileSync('/proc/1/cgroup', 'utf8');
    if (/docker|containerd|kubepods|lxc|podman/i.test(cgroup)) {
      return true;
    }
  } catch {
    // ignore
  }
  return false;
}

function detectHeadless(isDocker) {
  if (isDocker) return true;
  if (process.env.CI === 'true' || process.env.SSH_CONNECTION) return true;
  if (process.platform === 'linux') {
    return !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;
  }
  return false;
}

/**
 * Total RAM usable by this process: os.totalmem() or container cgroup limit
 * (process.constrainedMemory) when smaller.
 */
export function machineMemoryBytes() {
  const total = os.totalmem();
  const constrained = Number(globalThis.process?.constrainedMemory?.() ?? 0);
  return constrained > 0 && constrained < total ? constrained : total;
}

/**
 * Chrome-compatible navigator.deviceMemory estimate for this host:
 * GiB rounded down to power of two, clamped to [0.25, 8].
 */
export function hostDeviceMemory() {
  const gib = machineMemoryBytes() / GiB;
  if (!Number.isFinite(gib) || gib <= 0) return 4;
  return Math.min(8, Math.max(0.25, 2 ** Math.floor(Math.log2(gib))));
}

/**
 * Computes safe V8 old-generation heap limit (MiB) for a session worker,
 * respecting host / Docker cgroup memory constraints.
 */
export function workerHeapMb({ vmHeapMb = 2048, vmHeapMaxMb = 6144, budgetMiB = 0 } = {}) {
  const totalMiB = Math.floor(machineMemoryBytes() / (1024 * 1024));
  const softCap = totalMiB > 0 ? Math.max(512, Math.floor(totalMiB * 0.65)) : vmHeapMaxMb;
  const target = budgetMiB > 0 ? Math.ceil(budgetMiB) * 2 + 1024 : vmHeapMb;
  return Math.max(512, Math.min(vmHeapMaxMb, softCap, Math.max(vmHeapMb, target)));
}

export function getEnvironmentInfo() {
  if (!cachedEnv) {
    const docker = detectDocker();
    const cpusInfo = os.cpus() || [];
    const isBun = typeof globalThis.Bun !== 'undefined';
    const memBytes = machineMemoryBytes();
    cachedEnv = {
      os: process.platform,
      osLabel:
        process.platform === 'darwin'
          ? 'macOS'
          : process.platform === 'linux'
            ? docker
              ? 'Linux (Docker)'
              : 'Linux'
            : process.platform,
      arch: process.arch,
      libc: detectLibc(),
      runtime: isBun ? 'bun' : 'node',
      runtimeVersion: isBun ? globalThis.Bun.version : process.versions.node,
      cpus: Math.max(1, os.availableParallelism ? os.availableParallelism() : cpusInfo.length),
      cpuModel: cpusInfo[0]?.model?.trim() || 'unknown',
      memoryMB: Math.round(memBytes / (1024 * 1024)),
      deviceMemoryGiB: hostDeviceMemory(),
      docker,
      headless: detectHeadless(docker),
      hostname: os.hostname(),
      pid: process.pid,
    };
  }

  return {
    ...cachedEnv,
    uptimeSec: Number(process.uptime().toFixed(2)),
    rssMB: Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1)),
  };
}

export function defaultCacheDir() {
  if (process.env.MBL_CACHE_DIR) return path.resolve(process.env.MBL_CACHE_DIR);
  const base = process.env.XDG_CACHE_HOME || path.join(os.homedir() || os.tmpdir(), '.cache');
  return path.join(base, 'mobile-browser-lab');
}

export function defaultAppDataDir() {
  const val = process.env.MBL_APP_DATA_DIR;
  if (val !== undefined) {
    if (!val || /^(off|none|0|false)$/i.test(val)) return null;
    return path.resolve(val);
  }
  return path.join(defaultCacheDir(), 'app-data');
}

export function defaultTranslationCacheDir() {
  const val = process.env.MBL_TRANSLATION_CACHE_DIR;
  if (val !== undefined) {
    if (!val || /^(off|none|0|false)$/i.test(val)) return null;
    return path.resolve(val);
  }
  return path.join(defaultCacheDir(), 'tcache');
}

// Mach-O 32/64 and Universal FAT 32/64 magics (both endiannesses)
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

export function isMachOBuffer(bytes) {
  if (!bytes || bytes.byteLength < 4) return false;
  const buf = Buffer.isBuffer(bytes)
    ? bytes
    : bytes instanceof ArrayBuffer
      ? Buffer.from(bytes)
      : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buf.length < 4) return false;
  return MACHO_MAGICS.has(buf.readUInt32BE(0) >>> 0) || MACHO_MAGICS.has(buf.readUInt32LE(0) >>> 0);
}

/**
 * Parses ZIP Central Directory entry filenames from an in-memory Buffer/Uint8Array.
 * Returns null if the buffer is not a valid ZIP archive.
 */
export function listZipEntriesFromBuffer(bytes, { maxEntries = 4096 } = {}) {
  if (!bytes || bytes.byteLength < 22) return null;
  const buf = Buffer.isBuffer(bytes)
    ? bytes
    : bytes instanceof ArrayBuffer
      ? Buffer.from(bytes)
      : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buf[0] !== 0x50 || buf[1] !== 0x4b || (buf[2] !== 0x03 && buf[2] !== 0x05)) return null;

  const minEocd = Math.max(0, buf.length - 65557);
  let eocd = -1;
  for (let i = buf.length - 22; i >= minEocd; i--) {
    if (buf[i] === 0x50 && buf[i + 1] === 0x4b && buf[i + 2] === 0x05 && buf[i + 3] === 0x06) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return null;

  const cdCount = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (cdOffset >= buf.length) return null;

  const entries = [];
  let pos = cdOffset;
  const end = Math.min(buf.length, cdOffset + cdSize);
  const limit = Math.min(cdCount || maxEntries, maxEntries);
  for (let n = 0; n < limit && pos + 46 <= end; n++) {
    if (buf[pos] !== 0x50 || buf[pos + 1] !== 0x4b || buf[pos + 2] !== 0x01 || buf[pos + 3] !== 0x02) break;
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    if (pos + 46 + nameLen > buf.length) break;
    entries.push(buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8'));
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

/**
 * O(1) tail-seek ZIP Central Directory filename reader for files on disk.
 * Avoids loading 200MB APKs/IPAs into RAM just to sniff platform.
 */
export function listZipEntriesFromFile(filePath, { maxEntries = 4096 } = {}) {
  let fd;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size < 22) return null;
    fd = fs.openSync(filePath, 'r');
    const head = Buffer.allocUnsafe(4);
    if (fs.readSync(fd, head, 0, 4, 0) < 4) return null;
    if (head[0] !== 0x50 || head[1] !== 0x4b || (head[2] !== 0x03 && head[2] !== 0x05)) return null;

    const tailSize = Math.min(stat.size, 65557);
    const tailOffset = stat.size - tailSize;
    const tail = Buffer.allocUnsafe(tailSize);
    fs.readSync(fd, tail, 0, tailSize, tailOffset);

    let eocd = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail[i] === 0x50 && tail[i + 1] === 0x4b && tail[i + 2] === 0x05 && tail[i + 3] === 0x06) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) return null;

    const cdCount = tail.readUInt16LE(eocd + 10);
    const cdSize = tail.readUInt32LE(eocd + 12);
    const cdOffset = tail.readUInt32LE(eocd + 16);
    if (cdOffset >= stat.size || cdSize === 0 || cdSize > 32 * 1024 * 1024) return null;

    const cdBuf = Buffer.allocUnsafe(Math.min(cdSize, stat.size - cdOffset));
    fs.readSync(fd, cdBuf, 0, cdBuf.length, cdOffset);

    const entries = [];
    let pos = 0;
    const limit = Math.min(cdCount || maxEntries, maxEntries);
    for (let n = 0; n < limit && pos + 46 <= cdBuf.length; n++) {
      if (cdBuf[pos] !== 0x50 || cdBuf[pos + 1] !== 0x4b || cdBuf[pos + 2] !== 0x01 || cdBuf[pos + 3] !== 0x02) break;
      const nameLen = cdBuf.readUInt16LE(pos + 28);
      const extraLen = cdBuf.readUInt16LE(pos + 30);
      const commentLen = cdBuf.readUInt16LE(pos + 32);
      if (pos + 46 + nameLen > cdBuf.length) break;
      entries.push(cdBuf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8'));
      pos += 46 + nameLen + extraLen + commentLen;
    }
    return entries;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

export function classifyZipEntries(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return null;
  let hasAndroid = false;
  let hasIos = false;
  for (const raw of entries) {
    const name = String(raw || '');
    // Standard APK, Android App Bundle (.aab), and split bundles (.apks/.xapk/.apkm)
    if (
      name === 'AndroidManifest.xml' ||
      name === 'classes.dex' ||
      name === 'BundleConfig.pb' ||
      name === 'base/manifest/AndroidManifest.xml' ||
      name === 'splits/base-master.apk' ||
      /(^|\/)base\.apk$/i.test(name) ||
      (/^[^/]+\.apk$/i.test(name) && entries.includes('manifest.json'))
    ) {
      hasAndroid = true;
    }
    // iOS .ipa (Payload/<App>.app/Info.plist) or zipped <App>.app/Info.plist
    if (/^(?:Payload\/)?[^/]+\.app\/Info\.plist$/i.test(name)) {
      hasIos = true;
    }
  }
  if (hasAndroid && !hasIos) return 'android';
  if (hasIos && !hasAndroid) return 'ios';
  if (hasAndroid) return 'android';
  if (hasIos) return 'ios';
  return null;
}

/**
 * Fast zero-dependency ZIP Central Directory & Mach-O magic fallback detector.
 * Used alongside adapter.detect() for bytes, file paths, or .app directories.
 */
export function sniffPlatformFallback(bytes, fileName = '', inputPath = null) {
  const lower = String(fileName || (inputPath ? path.basename(inputPath) : '')).toLowerCase();

  if (bytes && bytes.byteLength >= 4) {
    if (isMachOBuffer(bytes)) return 'ios';
    const entries = listZipEntriesFromBuffer(bytes);
    const classified = classifyZipEntries(entries);
    if (classified) return classified;

    // Fallback scan for truncated/partial buffers where EOCD is absent
    const buf = Buffer.isBuffer(bytes)
      ? bytes
      : bytes instanceof ArrayBuffer
        ? Buffer.from(bytes)
        : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (buf[0] === 0x50 && buf[1] === 0x4b && (buf[2] === 0x03 || buf[2] === 0x05)) {
      const scanTail = buf.length > 262144 ? buf.subarray(buf.length - 262144) : buf;
      const scanHead = buf.length > 65536 ? buf.subarray(0, 65536) : buf;
      const hasMarker = (marker) => scanHead.includes(marker) || scanTail.includes(marker);
      if (hasMarker('AndroidManifest.xml') || hasMarker('classes.dex') || hasMarker('BundleConfig.pb')) {
        return 'android';
      }
      if (hasMarker('Payload/') || hasMarker('.app/Info.plist')) {
        return 'ios';
      }
    }
  } else if (inputPath && fs.existsSync(inputPath)) {
    try {
      const st = fs.statSync(inputPath);
      if (st.isDirectory()) {
        if (lower.endsWith('.app') || fs.existsSync(path.join(inputPath, 'Info.plist'))) return 'ios';
      } else if (st.isFile()) {
        const fd = fs.openSync(inputPath, 'r');
        try {
          const head = Buffer.allocUnsafe(Math.min(4, st.size));
          if (fs.readSync(fd, head, 0, head.length, 0) === 4 && isMachOBuffer(head)) return 'ios';
        } finally {
          fs.closeSync(fd);
        }
        const entries = listZipEntriesFromFile(inputPath);
        const classified = classifyZipEntries(entries);
        if (classified) return classified;
      }
    } catch {
      // ignore
    }
  }

  if (/\.(apk|aab|apks|xapk|apkm)$/.test(lower)) return 'android';
  if (/\.(ipa|app|app\.zip)$/.test(lower)) return 'ios';
  return null;
}

export function resolveProjectRoot() {
  return path.resolve(fileURLToPath(new URL('..', import.meta.url)));
}
