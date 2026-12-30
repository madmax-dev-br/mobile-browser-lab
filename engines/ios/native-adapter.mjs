// Native Node.js / Bun-compatible iOS (.ipa / .app / .zip / arm64 Mach-O) execution adapter.
// Runs real unencrypted arm64 Mach-O iOS binaries directly on host CPU via worker_threads
// (AArch64-to-WebAssembly memory64 JIT + shipped translation cache + open SwiftUI/UIKit/Foundation
// userland) and paints real pixel frames via CanvasKit WebAssembly (Skia CPU + FreeType).
// 100% OS-agnostic (macOS arm64/x64 & Linux arm64/x64 glibc/musl) — zero Xcode, zero Simulator, zero Chromium.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { IosSession } from './native/lib/session.mjs';
import { createScreenPainter } from './native/lib/screen.mjs';
import { ZipArchive } from './web/lib/zip-archive.js';
import { findAppRoot } from './web/ios/bundle.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.join(HERE, 'web');
const DEMOS_DIR = path.join(HERE, 'demos');
const CANVASKIT_DIR = path.join(HERE, 'native/vendor/canvaskit/0.42.0');

export const platform = 'ios';

const DEMO_META = [
  {
    id: 'ios-counter',
    name: 'SwiftUI Counter',
    fileName: '03-counter.ipa',
    description: 'Interactive arm64 SwiftUI counter app (Increment, Decrement, Reset)',
  },
  {
    id: 'ios-realistic',
    name: 'SwiftUI Stories',
    fileName: '10-realistic.ipa',
    description: 'Multi-tab SwiftUI app with ScrollView, Collections, Settings & Assets.car bitmaps',
  },
];

let _sharedMemory64Supported = null;
function supportsSharedMemory64() {
  if (_sharedMemory64Supported !== null) return _sharedMemory64Supported;
  try {
    const m = new WebAssembly.Memory({ address: 'i64', initial: 1n, maximum: 2n, shared: true });
    _sharedMemory64Supported = typeof SharedArrayBuffer === 'function' && m.buffer instanceof SharedArrayBuffer;
  } catch {
    _sharedMemory64Supported = false;
  }
  return _sharedMemory64Supported;
}

function buildDemoList() {
  const out = [];
  for (const d of DEMO_META) {
    const full = path.join(DEMOS_DIR, d.fileName);
    if (!fs.existsSync(full)) continue;
    const st = fs.statSync(full);
    out.push({
      id: d.id,
      name: d.name,
      fileName: d.fileName,
      path: full,
      sizeBytes: st.size,
      description: d.description,
    });
  }
  return out;
}

export function capabilities() {
  return {
    platform: 'ios',
    nativeAccelerated: true,
    selfIsolated: true,
    engineName: 'ios-arm64-wasm-jit-canvaskit',
    modes: ['native', 'web'],
    supportedExtensions: ['.ipa', '.app', '.zip'],
    demos: buildDemoList(),
  };
}

// Mach-O 64-bit LE/BE, FAT32 LE/BE, FAT64 LE/BE
const MACHO_MAGICS = new Set([0xfeedfacf, 0xcffaedfe, 0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca]);

function isMachOBytes(u8) {
  if (!u8 || u8.byteLength < 4) return false;
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  return MACHO_MAGICS.has(dv.getUint32(0, true) >>> 0) || MACHO_MAGICS.has(dv.getUint32(0, false) >>> 0);
}

function isZipBytes(u8) {
  return !!u8 && u8.byteLength >= 4 && u8[0] === 0x50 && u8[1] === 0x4b && (u8[2] === 0x03 || u8[2] === 0x05);
}

function zipContainsIosApp(u8) {
  try {
    const archive = new ZipArchive(u8);
    const names = [...archive.entries.keys()];
    // Fast-reject Android APKs that have no .app bundle
    const { root } = findAppRoot(names.filter((n) => !n.endsWith('/')));
    return !!root;
  } catch {
    return false;
  }
}

/** O(1)-tail ZIP central directory scan for large files on disk without reading multi-hundred-MB IPAs into RAM. */
function zipFileContainsIosApp(fd, fileSize) {
  if (fileSize <= 16 * 1024 * 1024) {
    const full = Buffer.allocUnsafe(fileSize);
    fs.readSync(fd, full, 0, fileSize, 0);
    return zipContainsIosApp(new Uint8Array(full.buffer, full.byteOffset, full.byteLength));
  }
  const tailLen = Math.min(fileSize, 65557);
  const tail = Buffer.allocUnsafe(tailLen);
  fs.readSync(fd, tail, 0, tailLen, fileSize - tailLen);
  let eocd = -1;
  for (let i = tailLen - 22; i >= 0; i--) {
    if (tail[i] === 0x50 && tail[i + 1] === 0x4b && tail[i + 2] === 0x05 && tail[i + 3] === 0x06) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return false;
  const cdSize = tail.readUInt32LE(eocd + 12);
  const cdOffset = tail.readUInt32LE(eocd + 16);
  if (cdSize === 0xffffffff || cdOffset === 0xffffffff || cdOffset + cdSize > fileSize || cdSize > 32 * 1024 * 1024) {
    // ZIP64 or huge CD: check Latin-1 header slice as fallback
    const head = Buffer.allocUnsafe(Math.min(fileSize, 262144));
    fs.readSync(fd, head, 0, head.length, 0);
    const txt = head.toString('latin1');
    return !txt.includes('AndroidManifest.xml') && (txt.includes('Payload/') || txt.includes('.app/Info.plist'));
  }
  const cd = Buffer.allocUnsafe(cdSize);
  fs.readSync(fd, cd, 0, cdSize, cdOffset);
  const names = [];
  let p = 0;
  while (p + 46 <= cd.length) {
    if (cd.readUInt32LE(p) !== 0x02014b50) break;
    const nameLen = cd.readUInt16LE(p + 28);
    const extraLen = cd.readUInt16LE(p + 30);
    const commentLen = cd.readUInt16LE(p + 32);
    const name = cd.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    if (!name.endsWith('/')) names.push(name);
    p += 46 + nameLen + extraLen + commentLen;
  }
  const { root } = findAppRoot(names);
  return !!root;
}

/**
 * Detects whether a file path or byte buffer is an iOS app (.ipa, .app directory,
 * zipped .app containing Payload/*.app/ or *.app/, or raw arm64 Mach-O binary).
 */
export function detect(bufferOrPath, fileName = '') {
  const lowerName = String(fileName || (typeof bufferOrPath === 'string' ? path.basename(bufferOrPath) : '')).toLowerCase();

  if (typeof bufferOrPath === 'string') {
    if (lowerName.endsWith('.ipa')) return true;
    try {
      const st = fs.statSync(bufferOrPath);
      if (st.isDirectory()) {
        return lowerName.endsWith('.app') || fs.existsSync(path.join(bufferOrPath, 'Info.plist'));
      }
      if (st.isFile()) {
        const fd = fs.openSync(bufferOrPath, 'r');
        try {
          const head = Buffer.alloc(4);
          const n = fs.readSync(fd, head, 0, 4, 0);
          if (n === 4 && isMachOBytes(head)) return true;
          if (n === 4 && isZipBytes(head)) {
            return zipFileContainsIosApp(fd, st.size);
          }
        } finally {
          fs.closeSync(fd);
        }
      }
    } catch {
      return lowerName.endsWith('.ipa') || lowerName.endsWith('.app');
    }
    return false;
  }

  if (bufferOrPath instanceof ArrayBuffer) {
    bufferOrPath = new Uint8Array(bufferOrPath);
  } else if (ArrayBuffer.isView(bufferOrPath) && !(bufferOrPath instanceof Uint8Array)) {
    bufferOrPath = new Uint8Array(bufferOrPath.buffer, bufferOrPath.byteOffset, bufferOrPath.byteLength);
  }

  if (bufferOrPath instanceof Uint8Array) {
    if (isMachOBytes(bufferOrPath)) return true;
    if (isZipBytes(bufferOrPath)) {
      return zipContainsIosApp(bufferOrPath);
    }
    return lowerName.endsWith('.ipa') || lowerName.endsWith('.app');
  }

  return lowerName.endsWith('.ipa') || lowerName.endsWith('.app');
}

function deviceConfigPatch(width, height, scale, extraConfig = {}) {
  const cfg = extraConfig && typeof extraConfig === 'object' ? { ...extraConfig } : {};
  const rawW = Math.max(100, Math.round(Number(width) || 390));
  const rawH = Math.max(100, Math.round(Number(height) || 844));
  const landscape = cfg.orientation === 'landscape' || (!cfg.orientation && rawW > rawH);
  const orientation = landscape ? 'landscape' : 'portrait';
  const portraitW = landscape ? Math.min(rawW, rawH) : rawW;
  const portraitH = landscape ? Math.max(rawW, rawH) : rawH;
  const s = [1, 2, 3].includes(Math.round(Number(scale))) ? Math.round(Number(scale)) : 2;

  let base;
  if (typeof cfg.device === 'string' && cfg.device) {
    base = { device: cfg.device, orientation, headlessRender: false };
  } else if (portraitW === 402 && portraitH === 874) {
    base = { device: 'iphone-17', orientation, headlessRender: false };
  } else if (portraitW === 390 && portraitH === 844) {
    base = { device: 'iphone-16e', orientation, headlessRender: false };
  } else if (portraitW === 393 && portraitH === 852) {
    base = { device: 'iphone-16', orientation, headlessRender: false };
  } else if (portraitW === 375 && portraitH === 667) {
    base = { device: 'iphone-se', orientation, headlessRender: false };
  } else {
    base = {
      device: 'custom',
      custom: { width: portraitW, height: portraitH, scale: s },
      orientation,
      headlessRender: false,
    };
  }

  return { ...base, ...cfg, orientation, headlessRender: false };
}

/**
 * Shared Engine Contract: creates an isolated iOS execution session running inside
 * a Node worker_threads VM + CanvasKit Skia CPU renderer.
 */
export async function createSession(options = {}) {
  const {
    inputPath = null,
    bytes = null,
    fileName = 'app.ipa',
    width = 390,
    height = 844,
    scale = 2,
    headless = true,
    config = null,
    device = null,
    appDataDir = null,
    cacheDir = undefined,
    onFrame = null,
    onLog = null,
    onState = null,
    onNetwork = null,
    onDiagnostics = null,
  } = options;

  if (!inputPath && !bytes) {
    throw new Error('createSession requires inputPath or bytes');
  }

  // Merge flat top-level config/device options seamlessly with nested config/device objects
  const extraConfig = {
    ...(device && typeof device === 'object' ? device : typeof device === 'string' ? { device } : {}),
    ...(config && typeof config === 'object' ? config : {}),
  };
  for (const key of [
    'orientation', 'dark', 'darkTheme', 'appearance', 'dynamicType', 'fontScale',
    'locale', 'region', 'timeZone', 'hour24', 'reduceMotion', 'battery', 'charging',
    'connectivity', 'tolerate', 'tolerateMissing', 'launchArgs', 'network', 'relayOrigin',
    'cgRasterWasm', 'translateOnWorkers', 'parallelThreads', 'keepContainer', 'swiftuiConfig',
  ]) {
    if (options[key] !== undefined && extraConfig[key] === undefined) {
      extraConfig[key] = options[key];
    }
  }

  let targetWidth = Math.max(100, Math.round(Number(width) || 390));
  let targetHeight = Math.max(100, Math.round(Number(height) || 844));
  let targetScale = [1, 2, 3].includes(Math.round(Number(scale))) ? Math.round(Number(scale)) : 2;
  if (extraConfig.orientation === 'landscape' && targetWidth < targetHeight) {
    [targetWidth, targetHeight] = [targetHeight, targetWidth];
  }

  // Match canonical ios-browser-lab node-sidecar defaults: unshared memory64 by default (fastest boot,
  // zero extra worker_threads overhead) with opt-in parallelThreads/crossOriginIsolated, and only persist
  // cacheDir when explicitly requested (preserves --ephemeral zero-trace guarantee and avoids mode collisions).
  const enableParallel = (extraConfig.parallelThreads === true || options.crossOriginIsolated === true) && supportsSharedMemory64();
  const resolvedCacheDir = typeof cacheDir === 'string' && cacheDir
    ? path.join(cacheDir, enableParallel ? 'shared' : 'unshared')
    : null;
  const engineMode = enableParallel ? 'native-arm64-wasm-jit-mt' : 'native-arm64-wasm-jit';

  const emitLog = (level, message, extra = {}) => {
    if (!onLog) return;
    try {
      const tag = extra.tag || extra.subsystem || extra.category || extra.stream || 'ios';
      onLog({ platform: 'ios', level, tag, message: String(message), timestampMs: Date.now(), ...extra });
    } catch { /* ignore listener errors */ }
  };
  const emitState = (state, detail = {}) => {
    if (!onState) return;
    try {
      onState({ platform: 'ios', state, timestampMs: Date.now(), ...detail });
    } catch { /* ignore listener errors */ }
  };

  const painter = createScreenPainter({ pageDir: WEB_DIR, canvaskitDir: CANVASKIT_DIR });
  const iosSession = new IosSession({
    pageDir: WEB_DIR,
    canvaskitDir: CANVASKIT_DIR,
    painter,
    appDataDir: appDataDir || null,
    cacheDir: resolvedCacheDir,
    crossOriginIsolated: enableParallel,
    policy: { allowPrivateNetwork: true, allowedHosts: ['*'] },
    log: (level, msg) => emitLog(level, msg),
  });

  let bootMs = 0;
  let frameSeq = 0;
  let frameCount = 0;
  let lastFrameMs = 0;
  let lastFramePayload = null;
  let lastRenderedGuestFrame = null;
  let started = false;
  let stopped = false;
  let cleanExited = false;
  let backgrounded = false;
  let resolvedAppName = fileName;
  let resolvedPackageId = '';
  const frameTimestamps = [];
  let pendingPaint = null;
  let dirtyPaint = false;

  // 0-based touch slot map (0..4) so browser PointerEvent.pointerId (>=1) always maps to primary touch slot 0
  // on SwiftUI apps (worker.mjs:850 drops id > 0 on SwiftUI!) while supporting true multi-touch on UIKit.
  const MAX_TOUCHES = 5;
  const activeTouches = new Map();
  const allocateTouchSlot = (rawId) => {
    const key = Number(rawId ?? 0);
    if (activeTouches.has(key)) return activeTouches.get(key);
    const used = new Set(activeTouches.values());
    for (let slot = 0; slot < MAX_TOUCHES; slot++) {
      if (!used.has(slot)) {
        activeTouches.set(key, slot);
        return slot;
      }
    }
    return 0;
  };
  const releaseTouchSlot = (rawId) => {
    const key = Number(rawId ?? 0);
    const slot = activeTouches.get(key) ?? 0;
    activeTouches.delete(key);
    return slot;
  };

  const syncGeometryTarget = () => {
    if (!iosSession.mods || !iosSession.settings) return;
    const g = iosSession.mods.devices.geometryFor(iosSession.settings);
    if (g && g.width > 0 && g.height > 0) {
      targetWidth = Math.round(g.width);
      targetHeight = Math.round(g.height);
      targetScale = g.scale || targetScale;
    }
  };

  const recordFrameTiming = (renderMs) => {
    const now = performance.now();
    lastFrameMs = +Number(renderMs || 0).toFixed(2);
    frameTimestamps.push(now);
    const cutoff = now - 2000;
    while (frameTimestamps.length > 1 && frameTimestamps[0] < cutoff) frameTimestamps.shift();
  };

  const computeFps = () => {
    if (frameTimestamps.length < 2) return frameCount > 0 && lastFrameMs > 0 ? Math.min(60, +(1000 / Math.max(16.6, lastFrameMs)).toFixed(1)) : 0;
    const spanMs = frameTimestamps[frameTimestamps.length - 1] - frameTimestamps[0];
    if (spanMs <= 0) return 0;
    return +Math.min(120, ((frameTimestamps.length - 1) * 1000) / spanMs).toFixed(1);
  };

  const renderCurrentFrame = async ({ format = 'rgba', quality = 0.9, maxWidth = targetWidth, statusBar = true } = {}) => {
    const t0 = performance.now();
    let res;
    const guestFrame = iosSession.lastFrame;
    if (!guestFrame && cleanExited) {
      const steps = iosSession.lastExit?.steps;
      const wall = iosSession.lastExit?.wallMs;
      const subParts = [`Exit status ${iosSession.lastExit?.code ?? 0}`];
      if (steps !== undefined) subParts.push(`${Number(steps).toLocaleString('en-US')} instructions`);
      if (wall !== undefined) subParts.push(`${Math.round(wall)} ms`);
      res = await painter.paintConsoleFrame({
        width: maxWidth || targetWidth,
        height: Math.round((maxWidth || targetWidth) * (targetHeight / targetWidth)),
        title: resolvedAppName || fileName,
        subtitle: subParts.join(' · '),
        lines: iosSession.logs,
        format,
        quality,
        dark: true,
      });
    } else {
      res = await iosSession.screenshot({
        format,
        quality,
        maxWidth,
        statusBar,
        waitFrame: false,
      });
    }
    const renderMs = +(performance.now() - t0).toFixed(2);
    frameSeq++;
    frameCount = Math.max(frameCount, iosSession.realFrames || (cleanExited ? 1 : 0));
    recordFrameTiming(renderMs);
    const out = {
      width: res.width,
      height: res.height,
      format,
      data: format === 'png' ? (Buffer.isBuffer(res.bytes) ? res.bytes : Buffer.from(res.bytes)) : res.bytes,
      seq: frameSeq,
      timestampMs: Date.now(),
      renderMs,
    };
    if (format === 'rgba' && maxWidth === targetWidth) {
      lastFramePayload = out;
      lastRenderedGuestFrame = guestFrame;
    }
    return out;
  };

  const schedulePushFrame = () => {
    if (!onFrame || stopped) return;
    if (pendingPaint) {
      dirtyPaint = true;
      return;
    }
    pendingPaint = (async () => {
      do {
        dirtyPaint = false;
        if (stopped) break;
        if (!iosSession.running && !cleanExited) break;
        if (!iosSession.lastFrame && !cleanExited) break;
        try {
          const frame = await renderCurrentFrame({ format: 'rgba', maxWidth: targetWidth });
          if (!stopped && onFrame) onFrame(frame);
        } catch { /* ignore transient stop race */ }
      } while (dirtyPaint && !stopped);
      pendingPaint = null;
    })();
  };

  iosSession.on('log', (entries) => {
    for (const item of entries) {
      emitLog(item.level ?? item.stream ?? 'info', item.message ?? '', {
        tag: item.subsystem || item.category || item.stream || 'ios',
        stream: item.stream,
        subsystem: item.subsystem,
        category: item.category,
      });
    }
  });

  iosSession.on('network', (entries) => {
    if (!onNetwork) return;
    for (const entry of entries) {
      try { onNetwork({ platform: 'ios', ...entry }); } catch { /* ignore */ }
    }
  });

  iosSession.on('diagnostics', (d) => {
    if (!onDiagnostics) return;
    try { onDiagnostics({ platform: 'ios', ...d }); } catch { /* ignore */ }
  });

  iosSession.on('report', (r) => {
    if (!onDiagnostics) return;
    try { onDiagnostics({ platform: 'ios', report: r, summary: r?.text }); } catch { /* ignore */ }
  });

  iosSession.on('orientation-request', (d) => {
    syncGeometryTarget();
    lastFramePayload = null;
    emitState('running', { width: targetWidth, height: targetHeight, orientation: d?.orientation });
  });

  iosSession.on('exit', (ev) => {
    activeTouches.clear();
    const isClean = ev?.reason === 'exit' && (ev?.code === 0 || ev?.code === undefined);
    if (isClean && iosSession.realFrames === 0) cleanExited = true;
    const nextState = ev?.reason === 'crash' || ev?.reason === 'error'
      ? 'crashed'
      : ev?.reason === 'exit'
        ? 'exited'
        : 'stopped';
    emitState(nextState, { exit: ev, exitCode: ev?.code ?? null, message: ev?.message ?? null });
  });

  iosSession.on('frame', () => {
    frameCount = iosSession.realFrames;
    schedulePushFrame();
  });

  const toLogicalPoint = (x, y, normalized = false) => {
    const g = iosSession.mods && iosSession.settings
      ? iosSession.mods.devices.geometryFor(iosSession.settings)
      : { width: targetWidth, height: targetHeight };
    const nx = Number(x) || 0;
    const ny = Number(y) || 0;
    if (normalized) {
      return { x: nx * g.width, y: ny * g.height };
    }
    return {
      x: (nx / targetWidth) * g.width,
      y: (ny / targetHeight) * g.height,
    };
  };

  const ensureForegroundIfBackgrounded = () => {
    if (!backgrounded || stopped || !iosSession.running) return;
    backgrounded = false;
    iosSession.lifecycle('foreground', 0, 'home').catch(() => {});
  };

  return {
    platform: 'ios',

    async start() {
      if (started) {
        const st = iosSession.status();
        return {
          width: targetWidth,
          height: targetHeight,
          appName: st.app?.name ?? resolvedAppName,
          packageId: st.app?.bundleId ?? resolvedPackageId,
          bootMs,
          engineMode,
          platform: 'ios',
          ...(cleanExited ? { exited: true, exitCode: iosSession.lastExit?.code ?? 0 } : {}),
        };
      }
      const t0 = performance.now();
      emitState('loading', { fileName });

      // Warm CanvasKit WASM + FreeType fonts in parallel with worker boot
      const warmPromise = painter.warmup().catch((err) => {
        emitLog('warn', `CanvasKit warmup warning: ${err?.message ?? err}`);
      });

      const input = inputPath
        ? path.resolve(inputPath)
        : (bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes instanceof ArrayBuffer ? bytes : bytes.buffer));

      const initialConfig = deviceConfigPatch(targetWidth, targetHeight, targetScale, extraConfig);
      emitState('starting', { fileName });

      await iosSession.load(input, {
        fileName: fileName || (inputPath ? path.basename(inputPath) : 'app.ipa'),
        config: initialConfig,
        launch: true,
        waitFrame: true,
        allowCleanExit: true,
        timeoutMs: 120000,
      });
      await warmPromise;
      syncGeometryTarget();

      bootMs = +(performance.now() - t0).toFixed(1);
      started = true;
      const st = iosSession.status();
      resolvedAppName = st.app?.name ?? path.basename(fileName || 'iOS App', path.extname(fileName || ''));
      resolvedPackageId = st.app?.bundleId ?? `app.ios.${resolvedAppName.toLowerCase().replace(/[^a-z0-9]+/g, '.')}`;

      if (!iosSession.running && iosSession.realFrames === 0 && iosSession.lastExit?.reason === 'exit' && (iosSession.lastExit?.code ?? 0) === 0) {
        cleanExited = true;
        emitState('exited', {
          appName: resolvedAppName,
          packageId: resolvedPackageId,
          bootMs,
          width: targetWidth,
          height: targetHeight,
          exitCode: iosSession.lastExit?.code ?? 0,
          exit: iosSession.lastExit,
          commandLine: !!iosSession.appInfo?.commandLine,
        });
      } else {
        emitState('running', {
          appName: resolvedAppName,
          packageId: resolvedPackageId,
          bootMs,
          width: targetWidth,
          height: targetHeight,
        });
      }

      if (onFrame) schedulePushFrame();

      return {
        width: targetWidth,
        height: targetHeight,
        appName: resolvedAppName,
        packageId: resolvedPackageId,
        bootMs,
        engineMode,
        platform: 'ios',
        ...(cleanExited ? { exited: true, exitCode: iosSession.lastExit?.code ?? 0 } : {}),
      };
    },

    async getFrame(options = {}) {
      if (stopped) throw new Error('iOS session has been stopped');
      if (!started) await this.start();
      const format = options?.format === 'png' ? 'png' : 'rgba';
      const maxWidth = Number.isFinite(options?.maxWidth) && options.maxWidth > 0 ? options.maxWidth : targetWidth;
      if (!iosSession.lastFrame && !cleanExited) {
        await iosSession.waitFrame({ timeoutMs: 15000, allowCleanExit: true });
        if (!iosSession.lastFrame && !iosSession.running && iosSession.lastExit?.reason === 'exit' && (iosSession.lastExit?.code ?? 0) === 0) {
          cleanExited = true;
        }
      }
      if (format === 'rgba' && lastFramePayload && lastRenderedGuestFrame === iosSession.lastFrame && maxWidth === targetWidth && !pendingPaint) {
        return lastFramePayload;
      }
      return renderCurrentFrame({ format, maxWidth, quality: options?.quality ?? 0.9, statusBar: options?.statusBar !== false });
    },

    async sendInput(event = {}) {
      if (stopped || !iosSession.running) return { ok: false, running: false };
      const type = String(event.type || '').toLowerCase();
      const normalized = event.normalized === true;
      const before = iosSession.realFrames;

      if (type === 'pointerdown') {
        ensureForegroundIfBackgrounded();
        const pt = toLogicalPoint(event.x, event.y, normalized);
        const slot = allocateTouchSlot(event.pointerId ?? event.id ?? 0);
        iosSession.engine.pointer('down', pt.x, pt.y, performance.now(), slot ? { id: slot } : {});
        return { ok: true, type, x: pt.x, y: pt.y, slot };
      }

      if (type === 'pointermove') {
        const pt = toLogicalPoint(event.x, event.y, normalized);
        const rawId = event.pointerId ?? event.id ?? 0;
        if (activeTouches.has(Number(rawId)) || event.buttons) {
          const slot = allocateTouchSlot(rawId);
          iosSession.engine.pointer('move', pt.x, pt.y, performance.now(), slot ? { id: slot } : {});
        }
        return { ok: true, type, x: pt.x, y: pt.y };
      }

      if (type === 'pointerup' || type === 'pointercancel') {
        const pt = toLogicalPoint(event.x, event.y, normalized);
        const slot = releaseTouchSlot(event.pointerId ?? event.id ?? 0);
        iosSession.engine.pointer(type === 'pointercancel' ? 'cancel' : 'up', pt.x, pt.y, performance.now(), slot ? { id: slot } : {});
        const defaultWait = onFrame ? 140 : 500;
        const defaultSettle = onFrame ? 30 : 60;
        const waitMs = event.waitMs !== undefined ? Number(event.waitMs) : defaultWait;
        const settleMs = event.settleMs !== undefined ? Number(event.settleMs) : defaultSettle;
        const after = waitMs > 0 ? await iosSession._afterInput(before, { waitMs, settleMs }) : { frames: iosSession.realFrames, running: iosSession.running };
        return { ok: true, type, x: pt.x, y: pt.y, slot, ...after };
      }

      if (type === 'tap') {
        ensureForegroundIfBackgrounded();
        if (event.text || event.elementKey) {
          const res = await iosSession.tap({
            text: event.text,
            elementKey: event.elementKey,
            holdMs: event.holdMs ?? 50,
            waitMs: event.waitMs ?? 1200,
            settleMs: event.settleMs ?? 80,
          });
          return { ok: true, type, ...res };
        }
        const pt = toLogicalPoint(event.x, event.y, normalized);
        const res = await iosSession.tap({
          x: pt.x,
          y: pt.y,
          holdMs: event.holdMs ?? 50,
          waitMs: event.waitMs ?? 2500,
          settleMs: event.settleMs ?? 100,
        });
        return { ok: true, type, ...res };
      }

      if (type === 'swipe') {
        ensureForegroundIfBackgrounded();
        const from = toLogicalPoint(event.fromX ?? event.x ?? targetWidth / 2, event.fromY ?? event.y ?? targetHeight / 2, normalized);
        const to = event.toX !== undefined || event.toY !== undefined
          ? toLogicalPoint(event.toX ?? event.fromX ?? event.x, event.toY ?? event.fromY ?? event.y, normalized)
          : toLogicalPoint((event.x ?? targetWidth / 2) + (Number(event.dx) || 0), (event.y ?? targetHeight / 2) + (Number(event.dy) || 0), normalized);
        const res = await iosSession.swipe({
          fromX: from.x,
          fromY: from.y,
          toX: to.x,
          toY: to.y,
          durationMs: event.durationMs ?? 200,
          waitMs: event.waitMs ?? 1000,
          settleMs: event.settleMs ?? 80,
        });
        return { ok: true, type, ...res };
      }

      if (type === 'scroll' || type === 'wheel') {
        ensureForegroundIfBackgrounded();
        const pt = toLogicalPoint(event.x ?? targetWidth / 2, event.y ?? targetHeight / 2, normalized);
        const res = await iosSession.scroll({
          x: pt.x,
          y: pt.y,
          dx: Number(event.dx) || 0,
          dy: Number(event.dy) || 0,
          waitMs: event.waitMs ?? (onFrame ? 240 : 2500),
          settleMs: event.settleMs ?? (onFrame ? 40 : 160),
        });
        return { ok: true, type, ...res };
      }

      if (type === 'text') {
        ensureForegroundIfBackgrounded();
        const str = String(event.text ?? event.value ?? '');
        if (!iosSession.textFocus && (event.elementKey || (Number.isFinite(event.x) && Number.isFinite(event.y)))) {
          const pt = Number.isFinite(event.x) && Number.isFinite(event.y) ? toLogicalPoint(event.x, event.y, normalized) : {};
          const res = await iosSession.type({
            value: str,
            submit: event.submit === true,
            elementKey: event.elementKey,
            x: pt.x,
            y: pt.y,
            waitMs: event.waitMs ?? 800,
            settleMs: event.settleMs ?? 60,
          });
          return { ok: true, type, ...res };
        }
        if (!iosSession.textFocus) {
          const focusWait = Math.max(0, Number(event.focusWaitMs ?? 400));
          const focusUntil = Date.now() + focusWait;
          while (!iosSession.textFocus && Date.now() < focusUntil && iosSession.running) {
            await iosSession._waitSignal(Math.min(30, focusUntil - Date.now()));
          }
        }
        if (iosSession.textFocus) {
          const cur = event.replace === true ? str : `${String(iosSession.textFocus.text ?? '')}${str}`;
          iosSession.textFocus.text = cur;
          iosSession.engine.textInput({
            id: iosSession.textFocus.id,
            input: 'text',
            text: cur,
            selectionStart: cur.length,
            selectionEnd: cur.length,
          });
          if (event.submit === true && !iosSession.textFocus.options?.multiline) {
            iosSession.engine.textInput({
              id: iosSession.textFocus.id,
              input: 'submit',
              text: cur,
              selectionStart: cur.length,
              selectionEnd: cur.length,
            });
          }
          const after = await iosSession._afterInput(before, {
            waitMs: event.waitMs ?? (onFrame ? 300 : 1500),
            settleMs: event.settleMs ?? (onFrame ? 40 : 100),
          });
          return { ok: true, type, typed: str.length, ...after };
        }
        return { ok: false, type, reason: 'no focused text field' };
      }

      if (type === 'key' || type === 'keydown' || type === 'keyup') {
        ensureForegroundIfBackgrounded();
        const action = type === 'keyup' || event.action === 'up' ? 'up' : 'down';
        const key = String(event.key ?? '');
        const code = String(event.code ?? '');
        const textVal = event.text ?? (key.length === 1 ? key : '');
        const mods = { shift: !!event.shiftKey, ctrl: !!event.ctrlKey, alt: !!event.altKey, meta: !!event.metaKey };

        if (iosSession.textFocus) {
          if (action === 'up') return { ok: true, type, action, key };
          let cur = String(iosSession.textFocus.text ?? '');
          if (key === 'Escape') {
            const id = iosSession.textFocus.id;
            iosSession.textFocus = null;
            iosSession.engine.textInput({ id, input: 'blur' });
          } else if (key === 'Backspace') {
            cur = cur.slice(0, -1);
            iosSession.textFocus.text = cur;
            iosSession.engine.textInput({ id: iosSession.textFocus.id, input: 'text', text: cur, selectionStart: cur.length, selectionEnd: cur.length });
          } else if (key === 'Enter') {
            if (iosSession.textFocus.options?.multiline) {
              cur += '\n';
              iosSession.textFocus.text = cur;
              iosSession.engine.textInput({ id: iosSession.textFocus.id, input: 'text', text: cur, selectionStart: cur.length, selectionEnd: cur.length });
            } else {
              iosSession.engine.textInput({ id: iosSession.textFocus.id, input: 'submit', text: cur, selectionStart: cur.length, selectionEnd: cur.length });
            }
          } else if (textVal && !mods.ctrl && !mods.meta) {
            cur += textVal;
            iosSession.textFocus.text = cur;
            iosSession.engine.textInput({ id: iosSession.textFocus.id, input: 'text', text: cur, selectionStart: cur.length, selectionEnd: cur.length });
          }
          const after = await iosSession._afterInput(before, { waitMs: onFrame ? 150 : 400, settleMs: 40 });
          return { ok: true, type, action, key, ...after };
        }

        if (key) {
          if (type === 'key' && !event.action) {
            iosSession.engine.key('down', key, code, mods, textVal);
            iosSession.engine.key('up', key, code, mods, '');
          } else {
            iosSession.engine.key(action, key, code, mods, action === 'up' ? '' : textVal);
          }
        }
        const after = action === 'down'
          ? await iosSession._afterInput(before, { waitMs: onFrame ? 120 : 300, settleMs: 40 })
          : { frames: iosSession.realFrames, running: iosSession.running };
        return { ok: true, type, action, key, ...after };
      }

      if (type === 'back') {
        ensureForegroundIfBackgrounded();
        const g = iosSession.mods.devices.geometryFor(iosSession.settings);
        const res = await iosSession.swipe({
          fromX: 6,
          fromY: g.height / 2,
          toX: g.width * 0.72,
          toY: g.height / 2,
          durationMs: 180,
          waitMs: 800,
          settleMs: 80,
        });
        return { ok: true, type, ...res };
      }

      if (type === 'home') {
        const res = await iosSession.lifecycle('background', 120, 'home');
        backgrounded = true;
        return { ok: true, type, ...res };
      }

      if (type === 'foreground' || type === 'resume') {
        backgrounded = false;
        const res = await iosSession.lifecycle('foreground', 60, 'home');
        return { ok: true, type, ...res };
      }

      if (type === 'memorywarning') {
        const res = await iosSession.memoryWarning();
        return { ok: true, type, ...res };
      }

      if (type === 'openurl' && event.url) {
        ensureForegroundIfBackgrounded();
        const res = await iosSession.openURL(event.url);
        return { ok: true, type, ...res };
      }

      return { ok: false, error: `unsupported input type: ${type}` };
    },

    async setDevice(patch = {}) {
      if (stopped) return null;
      const st = iosSession.updateDevice(patch);
      syncGeometryTarget();
      lastFramePayload = null;
      if (onFrame) schedulePushFrame();
      emitState(cleanExited ? 'exited' : 'running', {
        width: targetWidth,
        height: targetHeight,
        device: st.device,
      });
      return st;
    },

    configure(patch = {}) {
      return this.setDevice(patch);
    },

    async relaunch(patch = null) {
      if (stopped) throw new Error('iOS session has been stopped');
      cleanExited = false;
      backgrounded = false;
      activeTouches.clear();
      lastFramePayload = null;
      lastRenderedGuestFrame = null;
      const st = await iosSession.relaunch(patch);
      await iosSession.waitFrame({ timeoutMs: 60000, allowCleanExit: true });
      syncGeometryTarget();
      if (!iosSession.running && iosSession.realFrames === 0 && iosSession.lastExit?.reason === 'exit' && (iosSession.lastExit?.code ?? 0) === 0) {
        cleanExited = true;
      }
      if (onFrame) schedulePushFrame();
      return st;
    },

    async openURL(url) {
      if (stopped || !iosSession.running) return { delivered: false, reason: 'Session not running' };
      ensureForegroundIfBackgrounded();
      return iosSession.openURL(url);
    },

    async openIntent(intent) {
      const url = typeof intent === 'string' ? intent : (intent?.url || intent?.data || '');
      if (!url) return { delivered: false, reason: 'No URL in intent' };
      return this.openURL(url);
    },

    async memoryWarning() {
      if (stopped || !iosSession.running) return { delivered: false };
      return iosSession.memoryWarning();
    },

    async getLayoutBounds() {
      if (stopped) return null;
      if (!iosSession.running) {
        return { screen: { width: targetWidth, height: targetHeight, unit: 'points' }, frames: iosSession.realFrames, elements: [] };
      }
      return iosSession.layoutBounds();
    },

    async getViewTree(opts = {}) {
      if (stopped || !iosSession.running) return { windows: [], rendered: [], truncated: false };
      return iosSession.viewTree(opts);
    },

    getDiagnostics() {
      return iosSession.getDiagnostics();
    },

    getNetworkLog() {
      return iosSession.getNetworkLog();
    },

    setMock(spec) { return iosSession.setMock(spec); },
    removeMock(id) { return iosSession.removeMock(id); },
    setBlock(spec) { return iosSession.setBlock(spec); },
    removeBlock(id) { return iosSession.removeBlock(id); },
    setHostRedirects(rules) { return iosSession.setHostRedirects(rules); },
    setHarReplay(cfg) { return iosSession.setHarReplay(cfg); },
    harReplayStatus() { return iosSession.harReplayStatus(); },
    setNetworkRules({ mocks, blocks, hostRedirects, harReplay } = {}) {
      if (Array.isArray(mocks)) {
        iosSession.mocks = mocks.map((m, i) => ({ id: m.id ?? `mock-${i + 1}`, enabled: m.enabled !== false, ...m }));
      }
      if (Array.isArray(blocks)) {
        iosSession.blocks = blocks.map((b, i) => ({ id: b.id ?? `block-${i + 1}`, enabled: b.enabled !== false, ...b }));
      }
      if (Array.isArray(hostRedirects)) {
        iosSession.setHostRedirects(hostRedirects);
      } else {
        iosSession._pushEnvironment();
      }
      if (harReplay !== undefined) iosSession.setHarReplay(harReplay);
      return { ok: true };
    },

    pluginQuery(query, args = {}) { return iosSession.pluginQuery(query, args); },
    invokeMethod(args = {}) { return iosSession.invokeMethod(args); },
    methodHook(args = {}) { return iosSession.methodHook(args); },
    codeService(op, args = {}) { return iosSession.codeService(op, args); },
    debugOp(op, args = {}) { return iosSession.debugOp(op, args); },

    getStats() {
      const mem = typeof process !== 'undefined' && process.memoryUsage ? process.memoryUsage().rss : 0;
      return {
        platform: 'ios',
        engineMode,
        parallelThreads: enableParallel,
        bootMs,
        frameCount,
        lastFrameMs,
        fps: computeFps(),
        memBytes: mem,
        ...(cleanExited ? { exited: true, exitCode: iosSession.lastExit?.code ?? 0 } : {}),
      };
    },

    async stop() {
      if (stopped) return;
      stopped = true;
      activeTouches.clear();
      emitState('stopping');
      try {
        await iosSession.close();
      } catch { /* ignore close errors */ }
      emitState('stopped');
    },
  };
}
