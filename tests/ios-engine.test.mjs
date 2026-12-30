import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');

const ios = await import(path.join(PROJECT_ROOT, 'engines/ios/native-adapter.mjs'));
const androidDemosDir = path.join(PROJECT_ROOT, 'engines/android/demos');

function analyzeRgba(data, width, height) {
  assert.ok(data instanceof Uint8Array || Buffer.isBuffer(data), 'RGBA data must be Uint8Array/Buffer');
  assert.equal(data.byteLength, width * height * 4, `Expected ${width * height * 4} RGBA bytes, got ${data.byteLength}`);
  let nonZeroAlpha = 0;
  const colors = new Set();
  const stride = Math.max(1, Math.floor((width * height) / 4000));
  for (let px = 0; px < width * height; px += stride) {
    const i = px * 4;
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    const a = data[i + 3];
    if (a > 0) nonZeroAlpha++;
    colors.add(((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3));
  }
  return { nonZeroAlpha, distinctColors: colors.size };
}

function countChangedPixels(bufA, bufB) {
  assert.equal(bufA.byteLength, bufB.byteLength, 'Buffers must match size for diff');
  let changed = 0;
  for (let i = 0; i < bufA.byteLength; i += 4) {
    if (
      bufA[i] !== bufB[i] ||
      bufA[i + 1] !== bufB[i + 1] ||
      bufA[i + 2] !== bufB[i + 2] ||
      bufA[i + 3] !== bufB[i + 3]
    ) {
      changed++;
    }
  }
  return changed;
}

test('iOS adapter exports shared contract & capabilities', () => {
  assert.equal(ios.platform, 'ios');
  assert.equal(typeof ios.capabilities, 'function');
  assert.equal(typeof ios.detect, 'function');
  assert.equal(typeof ios.createSession, 'function');

  const caps = ios.capabilities();
  assert.equal(caps.platform, 'ios');
  assert.equal(caps.nativeAccelerated, true);
  assert.ok(caps.engineName && typeof caps.engineName === 'string');
  assert.ok(Array.isArray(caps.modes) && caps.modes.includes('native') && caps.modes.includes('web'));
  assert.ok(Array.isArray(caps.supportedExtensions) && caps.supportedExtensions.includes('.ipa'));
  assert.ok(Array.isArray(caps.demos) && caps.demos.length >= 1, 'At least 1 iOS demo fixture required');

  for (const d of caps.demos) {
    assert.ok(d.id && d.name && d.fileName && d.path);
    assert.ok(fs.existsSync(d.path), `Demo file missing: ${d.path}`);
    assert.ok(d.sizeBytes > 1000, `Demo too small: ${d.fileName}`);
  }
});

test('iOS detect() accurately accepts IPAs/Mach-O and rejects Android APKs & garbage', () => {
  const caps = ios.capabilities();
  const demo = caps.demos[0];
  const ipaBytes = fs.readFileSync(demo.path);

  assert.equal(ios.detect(demo.path), true, 'detect(ipaPath)');
  assert.equal(ios.detect(ipaBytes, 'archive.zip'), true, 'detect(ipaBytes, .zip)');
  assert.equal(ios.detect(ipaBytes, ''), true, 'detect(ipaBytes, empty name)');
  assert.equal(ios.detect(Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0, 0, 0, 0]), 'AppBin'), true, 'detect Mach-O LE');
  assert.equal(ios.detect(Buffer.from([0xfe, 0xed, 0xfa, 0xcf, 0, 0, 0, 0]), 'AppBin'), true, 'detect Mach-O BE');
  assert.equal(ios.detect(Buffer.from('not an app'), 'readme.txt'), false, 'reject plain text');

  const apkPath = path.join(androidDemosDir, 'xml-dashboard.apk');
  if (fs.existsSync(apkPath)) {
    const apkBytes = fs.readFileSync(apkPath);
    assert.equal(ios.detect(apkPath), false, 'reject .apk path');
    assert.equal(ios.detect(apkBytes, 'mystery.zip'), false, 'reject .apk bytes disguised as .zip');
  }
});

test('iOS native session: boot 03-counter.ipa, verify RGBA/PNG frames, interactive tap & clean stop', async () => {
  const caps = ios.capabilities();
  const counterDemo = caps.demos.find((d) => d.id === 'ios-counter') || caps.demos[0];
  const logs = [];
  const states = [];
  const pushedFrames = [];

  const session = await ios.createSession({
    inputPath: counterDemo.path,
    fileName: counterDemo.fileName,
    width: 390,
    height: 844,
    scale: 2,
    headless: true,
    onLog: (l) => logs.push(l),
    onState: (s) => states.push(s),
    onFrame: (f) => pushedFrames.push(f),
  });

  try {
    const t0 = performance.now();
    const info = await session.start();
    const wallBootMs = +(performance.now() - t0).toFixed(2);

    assert.equal(info.platform, 'ios');
    assert.equal(info.width, 390);
    assert.equal(info.height, 844);
    assert.ok(info.appName && info.appName.length > 0);
    assert.ok(info.packageId && info.packageId.length > 0);
    assert.ok(info.bootMs > 0);

    const frame1 = await session.getFrame();
    assert.equal(frame1.format, 'rgba');
    assert.equal(frame1.width, 390);
    assert.equal(frame1.height, 844);
    const analysis1 = analyzeRgba(frame1.data, frame1.width, frame1.height);
    assert.ok(analysis1.nonZeroAlpha > 1000, 'Expected visible non-transparent pixels');
    assert.ok(analysis1.distinctColors >= 5, `Expected real UI colors, got ${analysis1.distinctColors}`);
    const frame1Copy = Buffer.from(frame1.data);

    // PNG capture check
    const tPng0 = performance.now();
    const pngFrame = await session.getFrame({ format: 'png' });
    const pngMs = +(performance.now() - tPng0).toFixed(2);
    assert.equal(pngFrame.format, 'png');
    assert.ok(pngFrame.data.byteLength > 2000, `PNG unexpectedly tiny: ${pngFrame.data.byteLength}B`);
    assert.deepEqual(
      [...pngFrame.data.subarray(0, 8)],
      [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
      'Invalid PNG signature'
    );

    // Find Increment button via layoutBounds (object { screen, elements } or array) and verify real pixel update
    let tapX = 195;
    let tapY = 440;
    if (typeof session.getLayoutBounds === 'function') {
      const bounds = await session.getLayoutBounds();
      const elements = Array.isArray(bounds) ? bounds : (bounds?.elements || []);
      const target = elements.find((b) =>
        /increment|\+/i.test(String(b.text || b.label || b.name || (Array.isArray(b.texts) ? b.texts.join(' ') : '')))
      );
      if (target) {
        const box = target.bounds || target;
        if (
          Number.isFinite(box.left) &&
          Number.isFinite(box.right) &&
          Number.isFinite(box.top) &&
          Number.isFinite(box.bottom)
        ) {
          tapX = (box.left + box.right) / 2;
          tapY = (box.top + box.bottom) / 2;
        } else if (Number.isFinite(box.x) && Number.isFinite(box.y)) {
          tapX = box.x + (box.w || box.width || 0) / 2;
          tapY = box.y + (box.h || box.height || 0) / 2;
        }
      }
    }
    await session.sendInput({ type: 'tap', x: tapX, y: tapY });
    const frameAfterTap = await session.getFrame();
    const changedPx = countChangedPixels(frame1Copy, frameAfterTap.data);
    assert.ok(changedPx > 50, `Expected visible tap pixel update on SwiftUI Counter, got ${changedPx} changed pixels`);

    const stats = session.getStats();
    assert.equal(stats.platform, 'ios');
    assert.ok(stats.bootMs > 0);
    assert.ok(stats.frameCount >= 1);
    assert.ok(stats.memBytes > 0);
    assert.ok(states.some((s) => s.state === 'running'), 'Expected running state event');

    console.log(
      `[ios-test] ${counterDemo.fileName}: bootMs=${info.bootMs}ms (wall=${wallBootMs}ms), ` +
        `rgbaRenderMs=${frame1.renderMs}ms, pngMs=${pngMs}ms (${pngFrame.data.byteLength}B), ` +
        `distinctColors=${analysis1.distinctColors}, tapDiffPx=${changedPx}, logs=${logs.length}`
    );
  } finally {
    await session.stop();
  }
});

test('iOS native session: boot 10-realistic.ipa from raw Uint8Array bytes & verify scroll interaction', async () => {
  const caps = ios.capabilities();
  const realistic = caps.demos.find((d) => d.id === 'ios-realistic');
  if (!realistic) return;

  const rawBytes = new Uint8Array(fs.readFileSync(realistic.path));
  const session = await ios.createSession({
    bytes: rawBytes,
    fileName: realistic.fileName,
    width: 390,
    height: 844,
    scale: 2,
    headless: true,
  });

  try {
    const info = await session.start();
    const frame1 = await session.getFrame();
    const analysis = analyzeRgba(frame1.data, frame1.width, frame1.height);
    assert.ok(analysis.distinctColors >= 15, `Expected rich realistic app colors, got ${analysis.distinctColors}`);
    const frame1Copy = Buffer.from(frame1.data);

    await session.sendInput({ type: 'scroll', x: 195, y: 450, dx: 0, dy: 260 });
    const frame2 = await session.getFrame();
    const diffPx = countChangedPixels(frame1Copy, frame2.data);
    assert.ok(diffPx > 500, `Expected visible scroll diff in 10-realistic.ipa, got ${diffPx}`);

    console.log(
      `[ios-test] ${realistic.fileName} (bytes): bootMs=${info.bootMs}ms, ` +
        `renderMs=${frame1.renderMs}ms, colors=${analysis.distinctColors}, scrollDiffPx=${diffPx}`
    );
  } finally {
    await session.stop();
  }
});
