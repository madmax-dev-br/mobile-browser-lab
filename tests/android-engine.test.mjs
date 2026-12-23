import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');

const android = await import(path.join(PROJECT_ROOT, 'engines/android/native-adapter.mjs'));
const iosDemosDir = path.join(PROJECT_ROOT, 'engines/ios/demos');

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

test('Android adapter exports shared contract & capabilities', () => {
  assert.equal(android.platform, 'android');
  assert.equal(typeof android.capabilities, 'function');
  assert.equal(typeof android.detect, 'function');
  assert.equal(typeof android.createSession, 'function');

  const caps = android.capabilities();
  assert.equal(caps.platform, 'android');
  assert.equal(caps.nativeAccelerated, true);
  assert.ok(caps.engineName && typeof caps.engineName === 'string');
  assert.ok(Array.isArray(caps.modes) && caps.modes.includes('native') && caps.modes.includes('web'));
  assert.ok(Array.isArray(caps.supportedExtensions) && caps.supportedExtensions.includes('.apk'));
  assert.ok(Array.isArray(caps.demos) && caps.demos.length >= 1, 'At least 1 Android demo fixture required');

  for (const d of caps.demos) {
    assert.ok(d.id && d.name && d.fileName && d.path);
    assert.ok(fs.existsSync(d.path), `Demo file missing: ${d.path}`);
    assert.ok(d.sizeBytes > 1000, `Demo too small: ${d.fileName}`);
  }
});

test('Android detect() accurately accepts APKs and rejects iOS IPAs & garbage', () => {
  const caps = android.capabilities();
  const demo = caps.demos[0];
  const apkBytes = fs.readFileSync(demo.path);

  assert.equal(android.detect(demo.path), true, 'detect(apkPath)');
  assert.equal(android.detect(apkBytes, 'mystery.zip'), true, 'detect(apkBytes, .zip)');
  assert.equal(android.detect(apkBytes, ''), true, 'detect(apkBytes, empty name)');
  assert.equal(android.detect(Buffer.from('hello world'), 'notes.txt'), false, 'reject plain text');
  assert.equal(android.detect(Buffer.from([0xfe, 0xed, 0xfa, 0xcf, 0, 0, 0, 0]), 'binary'), false, 'reject Mach-O');

  const ipaPath = path.join(iosDemosDir, '03-counter.ipa');
  if (fs.existsSync(ipaPath)) {
    const ipaBytes = fs.readFileSync(ipaPath);
    assert.equal(android.detect(ipaPath), false, 'reject .ipa path');
    assert.equal(android.detect(ipaBytes, 'app.zip'), false, 'reject .ipa bytes disguised as .zip');
  }
});

test('Android native session: boot xml-dashboard.apk, verify real RGBA/PNG frames, input dispatch & clean stop', async () => {
  const caps = android.capabilities();
  const dashboardDemo = caps.demos.find((d) => d.id === 'android-dashboard') || caps.demos[0];
  const logs = [];
  const states = [];
  const pushedFrames = [];

  const session = await android.createSession({
    inputPath: dashboardDemo.path,
    fileName: dashboardDemo.fileName,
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

    assert.equal(info.platform, 'android');
    assert.equal(info.width, 390);
    assert.equal(info.height, 844);
    assert.ok(info.appName && info.appName.length > 0);
    assert.ok(info.packageId && info.packageId.includes('.'));
    assert.ok(info.bootMs > 0);

    const frame1 = await session.getFrame();
    assert.equal(frame1.format, 'rgba');
    assert.equal(frame1.width, 390);
    assert.equal(frame1.height, 844);
    const analysis1 = analyzeRgba(frame1.data, frame1.width, frame1.height);
    assert.ok(analysis1.nonZeroAlpha > 1000, 'Expected visible non-transparent pixels');
    assert.ok(analysis1.distinctColors >= 10, `Expected real UI colors, got only ${analysis1.distinctColors}`);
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

    // Dispatch scroll input and verify real visual pixel change
    await session.sendInput({ type: 'scroll', x: 195, y: 450, dx: 0, dy: 240 });
    const frameAfterScroll = await session.getFrame();
    const changedPx = countChangedPixels(frame1Copy, frameAfterScroll.data);
    assert.ok(changedPx > 500, `Expected visible scroll pixel change, got ${changedPx} changed pixels`);

    // Dispatch tap & back cleanly without throwing
    await session.sendInput({ type: 'tap', x: 195, y: 260 });
    await session.sendInput({ type: 'key', key: 'a', code: 'KeyA' });
    await session.sendInput({ type: 'back' });

    const stats = session.getStats();
    assert.equal(stats.platform, 'android');
    assert.ok(stats.bootMs > 0);
    assert.ok(stats.frameCount >= 1);
    assert.ok(stats.memBytes > 0);
    assert.ok(pushedFrames.length >= 1, 'Expected onFrame callback to receive initial frame');
    assert.ok(states.some((s) => s.state === 'running'), 'Expected running state event');

    console.log(
      `[android-test] ${dashboardDemo.fileName}: bootMs=${info.bootMs}ms (wall=${wallBootMs}ms), ` +
        `rgbaRenderMs=${frame1.renderMs}ms, pngMs=${pngMs}ms (${pngFrame.data.byteLength}B), ` +
        `distinctColors=${analysis1.distinctColors}, scrollDiffPx=${changedPx}, logs=${logs.length}`
    );
  } finally {
    await session.stop();
  }
});

test('Android native session: boot from raw Uint8Array bytes (xml-navigation.apk) & verify warm speed', async () => {
  const caps = android.capabilities();
  const navDemo = caps.demos.find((d) => d.id === 'android-navigation') || caps.demos[0];
  const rawBytes = new Uint8Array(fs.readFileSync(navDemo.path));

  const session = await android.createSession({
    bytes: rawBytes,
    fileName: navDemo.fileName,
    width: 390,
    height: 844,
    headless: true,
  });

  try {
    const info = await session.start();
    const frame = await session.getFrame();
    const analysis = analyzeRgba(frame.data, frame.width, frame.height);
    assert.ok(analysis.distinctColors >= 5);
    console.log(
      `[android-test] ${navDemo.fileName} (bytes, warm): bootMs=${info.bootMs}ms, ` +
        `renderMs=${frame.renderMs}ms, colors=${analysis.distinctColors}`
    );
  } finally {
    await session.stop();
  }
});
