import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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

export function getEnvironmentInfo() {
  if (!cachedEnv) {
    const docker = detectDocker();
    const cpusInfo = os.cpus() || [];
    const isBun = typeof globalThis.Bun !== 'undefined';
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
      cpus: Math.max(1, cpusInfo.length),
      cpuModel: cpusInfo[0]?.model?.trim() || 'unknown',
      memoryMB: Math.round(os.totalmem() / (1024 * 1024)),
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

/**
 * Fast zero-dependency ZIP central directory & Mach-O magic fallback detector.
 * Used as a fallback/corroboration alongside adapter.detect().
 */
export function sniffPlatformFallback(bytes, fileName = '') {
  const lower = String(fileName || '').toLowerCase();
  if (bytes && bytes.length >= 4) {
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const magicBE = buf.readUInt32BE(0);
    const magicLE = buf.readUInt32LE(0);

    // Mach-O 64-bit / Universal FAT binary
    if (
      magicBE === 0xfeedfacf ||
      magicLE === 0xfeedfacf ||
      magicBE === 0xcafebabe ||
      magicBE === 0xfeedface ||
      magicLE === 0xfeedface
    ) {
      return 'ios';
    }

    // ZIP container: scan entry names in central directory or local headers
    if (buf[0] === 0x50 && buf[1] === 0x4b && (buf[2] === 0x03 || buf[2] === 0x05)) {
      const scanTail = buf.length > 262144 ? buf.subarray(buf.length - 262144) : buf;
      const scanHead = buf.length > 65536 ? buf.subarray(0, 65536) : buf;
      const hasMarker = (marker) => scanHead.includes(marker) || scanTail.includes(marker);

      if (hasMarker('AndroidManifest.xml') || hasMarker('classes.dex')) {
        return 'android';
      }
      if (hasMarker('Payload/') || hasMarker('.app/Info.plist') || hasMarker('Info.plist')) {
        return 'ios';
      }
    }
  }

  if (lower.endsWith('.apk')) return 'android';
  if (lower.endsWith('.ipa') || lower.endsWith('.app') || lower.endsWith('.app.zip')) return 'ios';
  return null;
}

export function resolveProjectRoot() {
  return path.resolve(new URL('..', import.meta.url).pathname);
}
