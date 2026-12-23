// Native Node.js / Bun-compatible iOS (.ipa / .app / .zip) execution adapter.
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
    engineName: 'ios-arm64-wasm-jit-canvaskit',
    modes: ['native', 'web'],
    supportedExtensions: ['.ipa', '.app', '.zip'],
    demos: buildDemoList(),
  };
}

const MACHO_MAGICS = new Set([0xfeedfacf, 0xcffaedfe, 0xcafebabe, 0xbebafeca]);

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
            const full = fs.readFileSync(bufferOrPath);
            return zipContainsIosApp(new Uint8Array(full.buffer, full.byteOffset, full.byteLength));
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

function deviceConfigPatch(width, height, scale) {
  const w = Math.max(100, Math.round(Number(width) || 390));
  const h = Math.max(100, Math.round(Number(height) || 844));
  const s = [1, 2, 3].includes(Math.round(Number(scale))) ? Math.round(Number(scale)) : 2;
  if (w === 402 && h === 874) return { device: 'iphone-17', orientation: 'portrait', headlessRender: false };
  if (w === 390 && h === 844) return { device: 'iphone-16e', orientation: 'portrait', headlessRender: false };
  if (w === 393 && h === 852) return { device: 'iphone-16', orientation: 'portrait', headlessRender: false };
  if (w === 375 && h === 667) return { device: 'iphone-se', orientation: 'portrait', headlessRender: false };
  return {
    device: 'custom',
    custom: { width: w, height: h, scale: s },
    orientation: 'portrait',
    headlessRender: false,
  };
}

/**
 * Shared Engine Contract: creates an isolated iOS execution session running inside
 * a Node worker_threads VM + CanvasKit Skia CPU renderer.
 */
export async function createSession({
  inputPath = null,
  bytes = null,
  fileName = 'app.ipa',
  width = 390,
  height = 844,
  scale = 2,
  headless = true,
  onFrame = null,
  onLog = null,
  onState = null,
} = {}) {
  if (!inputPath && !bytes) {
    throw new Error('createSession requires inputPath or bytes');
  }

  const targetWidth = Math.max(100, Math.round(Number(width) || 390));
  const targetHeight = Math.max(100, Math.round(Number(height) || 844));
  const targetScale = [1, 2, 3].includes(Math.round(Number(scale))) ? Math.round(Number(scale)) : 2;
  const engineMode = 'native-arm64-wasm-jit';

  const emitLog = (level, message, extra = {}) => {
    if (!onLog) return;
    try {
      onLog({ platform: 'ios', level, message: String(message), timestampMs: Date.now(), ...extra });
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
  const frameTimestamps = [];
  let pendingPaint = null;
  let dirtyPaint = false;
  let activePointerId = 0;
  let pointerDown = false;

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
    const guestFrame = iosSession.lastFrame;
    const res = await iosSession.screenshot({
      format,
      quality,
      maxWidth,
      statusBar,
      waitFrame: false,
    });
    const renderMs = +(performance.now() - t0).toFixed(2);
    frameSeq++;
    frameCount = Math.max(frameCount, iosSession.realFrames);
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
        if (stopped || !iosSession.running || !iosSession.lastFrame) break;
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
        stream: item.stream,
        subsystem: item.subsystem,
        category: item.category,
      });
    }
  });

  iosSession.on('exit', (ev) => {
    emitState(ev?.reason === 'crash' || ev?.reason === 'error' ? 'crashed' : 'stopped', { exit: ev });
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
    // Map from requested session/frame space [0..targetWidth] to iOS logical points [0..g.width]
    return {
      x: (nx / targetWidth) * g.width,
      y: (ny / targetHeight) * g.height,
    };
  };

  return {
    platform: 'ios',

    async start() {
      if (started) {
        const st = iosSession.status();
        return {
          width: targetWidth,
          height: targetHeight,
          appName: st.app?.name ?? fileName,
          packageId: st.app?.bundleId ?? 'unknown.ios.app',
          bootMs,
          engineMode,
          platform: 'ios',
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

      const config = deviceConfigPatch(targetWidth, targetHeight, targetScale);
      emitState('starting', { fileName });

      await iosSession.load(input, {
        fileName: fileName || (inputPath ? path.basename(inputPath) : 'app.ipa'),
        config,
        launch: true,
        waitFrame: true,
        timeoutMs: 120000,
      });
      await warmPromise;

      bootMs = +(performance.now() - t0).toFixed(1);
      started = true;
      const st = iosSession.status();
      const appName = st.app?.name ?? path.basename(fileName || 'iOS App', path.extname(fileName || ''));
      const packageId = st.app?.bundleId ?? `app.ios.${appName.toLowerCase().replace(/[^a-z0-9]+/g, '.')}`;

      emitState('running', { appName, packageId, bootMs, width: targetWidth, height: targetHeight });

      // Ensure at least one rendered frame is pushed if onFrame is registered
      if (onFrame) schedulePushFrame();

      return {
        width: targetWidth,
        height: targetHeight,
        appName,
        packageId,
        bootMs,
        engineMode,
        platform: 'ios',
      };
    },

    async getFrame(options = {}) {
      if (stopped) throw new Error('iOS session has been stopped');
      if (!started) await this.start();
      const format = options?.format === 'png' ? 'png' : 'rgba';
      const maxWidth = Number.isFinite(options?.maxWidth) && options.maxWidth > 0 ? options.maxWidth : targetWidth;
      if (!iosSession.lastFrame) {
        await iosSession.waitFrame({ timeoutMs: 15000 });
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
        const pt = toLogicalPoint(event.x, event.y, normalized);
        pointerDown = true;
        activePointerId = Number(event.pointerId ?? event.id ?? 0);
        iosSession.engine.pointer('down', pt.x, pt.y, performance.now(), { id: activePointerId });
        return { ok: true, type, x: pt.x, y: pt.y };
      }

      if (type === 'pointermove') {
        const pt = toLogicalPoint(event.x, event.y, normalized);
        if (pointerDown || event.buttons) {
          iosSession.engine.pointer('move', pt.x, pt.y, performance.now(), { id: Number(event.pointerId ?? activePointerId) });
        }
        return { ok: true, type, x: pt.x, y: pt.y };
      }

      if (type === 'pointerup' || type === 'pointercancel') {
        const pt = toLogicalPoint(event.x, event.y, normalized);
        pointerDown = false;
        iosSession.engine.pointer(type === 'pointercancel' ? 'cancel' : 'up', pt.x, pt.y, performance.now(), { id: Number(event.pointerId ?? activePointerId) });
        const after = await iosSession._afterInput(before, { waitMs: 500, settleMs: 60 });
        return { ok: true, type, x: pt.x, y: pt.y, ...after };
      }

      if (type === 'tap') {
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
        const pt = toLogicalPoint(event.x ?? targetWidth / 2, event.y ?? targetHeight / 2, normalized);
        const res = await iosSession.scroll({
          x: pt.x,
          y: pt.y,
          dx: Number(event.dx) || 0,
          dy: Number(event.dy) || 0,
          waitMs: event.waitMs ?? 2500,
          settleMs: event.settleMs ?? 160,
        });
        return { ok: true, type, ...res };
      }

      if (type === 'key' || type === 'keydown' || type === 'text') {
        const key = String(event.key ?? '');
        const code = String(event.code ?? '');
        const textVal = event.text ?? (key.length === 1 ? key : '');
        if (iosSession.textFocus) {
          let cur = String(iosSession.textFocus.text ?? '');
          if (type === 'text' && event.text !== undefined) {
            cur = String(event.text);
          } else if (key === 'Backspace') {
            cur = cur.slice(0, -1);
          } else if (key === 'Enter') {
            iosSession.engine.textInput({ id: iosSession.textFocus.id, input: 'submit', text: cur, selectionStart: cur.length, selectionEnd: cur.length });
          } else if (textVal) {
            cur += textVal;
          }
          if (key !== 'Enter') {
            iosSession.textFocus.text = cur;
            iosSession.engine.textInput({ id: iosSession.textFocus.id, input: 'text', text: cur, selectionStart: cur.length, selectionEnd: cur.length });
          }
        }
        if (key) {
          const mods = { shift: !!event.shiftKey, ctrl: !!event.ctrlKey, alt: !!event.altKey, meta: !!event.metaKey };
          iosSession.engine.key('down', key, code, mods, textVal);
          iosSession.engine.key('up', key, code, mods, '');
        }
        const after = await iosSession._afterInput(before, { waitMs: 400, settleMs: 60 });
        return { ok: true, type, key, ...after };
      }

      if (type === 'back') {
        // iOS interactive pop gesture (left-edge swipe right) + Escape key fallback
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
        try {
          iosSession.engine.scenePhase?.('background', 'home');
          setTimeout(() => {
            if (!stopped && iosSession.running) iosSession.engine.scenePhase?.('active', 'home');
          }, 150);
        } catch { /* ignore if unsupported */ }
        return { ok: true, type };
      }

      return { ok: false, error: `unsupported input type: ${type}` };
    },

    async getLayoutBounds() {
      if (stopped || !iosSession.running) return null;
      return iosSession.layoutBounds();
    },

    getStats() {
      const mem = typeof process !== 'undefined' && process.memoryUsage ? process.memoryUsage().rss : 0;
      return {
        platform: 'ios',
        engineMode,
        bootMs,
        frameCount,
        lastFrameMs,
        fps: computeFps(),
        memBytes: mem,
      };
    },

    async stop() {
      if (stopped) return;
      stopped = true;
      emitState('stopping');
      try {
        await iosSession.close();
      } catch { /* ignore close errors */ }
      emitState('stopped');
    },
  };
}
