import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');
const CLI_PATH = path.join(PROJECT_ROOT, 'runtime/cli.mjs');

function startLocalServer() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, '--port', '0', '--no-open'], {
      cwd: PROJECT_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    const t = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`Server start timeout: ${err}`));
    }, 15000);
    child.stdout.on('data', (c) => {
      out += c.toString('utf8');
      const m = out.match(/URL:\s+(http:\/\/[^\s]+)/);
      if (m) {
        clearTimeout(t);
        resolve({ child, baseUrl: m[1].replace(/\/$/, '') });
      }
    });
    child.stderr.on('data', (c) => {
      err += c.toString('utf8');
    });
  });
}

async function stopLocalServer(child) {
  if (!child || child.exitCode !== null) return;
  await new Promise((resolve) => {
    child.once('exit', resolve);
    child.kill('SIGTERM');
    setTimeout(() => {
      child.kill('SIGKILL');
      resolve();
    }, 3000);
  });
}

function statsFrom(arr) {
  const s = [...arr].sort((a, b) => a - b);
  const avg = arr.reduce((a, b) => a + b, 0) / Math.max(1, arr.length);
  return {
    avgMs: +avg.toFixed(2),
    p50Ms: +(s[Math.floor(s.length * 0.5)] ?? 0).toFixed(2),
    p95Ms: +(s[Math.min(s.length - 1, Math.floor(s.length * 0.95))] ?? 0).toFixed(2),
    minMs: +(s[0] ?? 0).toFixed(2),
    maxMs: +(s[s.length - 1] ?? 0).toFixed(2),
  };
}

function mb(bytes) {
  return +(bytes / (1024 * 1024)).toFixed(2);
}

async function run() {
  const report = {
    timestamp: new Date().toISOString(),
    host: `${process.platform}/${process.arch} Node ${process.version}`,
    bundle: {},
    curlBootstrap: {},
    android: {},
    ios: {},
  };

  // 1. Bundle sizes
  const manifestPath = path.join(PROJECT_ROOT, 'web/bundle/manifest.json');
  const gzPath = path.join(PROJECT_ROOT, 'web/bundle/mobile-lab-runtime.tar.gz');
  const zstPath = path.join(PROJECT_ROOT, 'web/bundle/mobile-lab-runtime.tar.zst');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const gzBytes = fs.statSync(gzPath).size;
  const zstBytes = fs.existsSync(zstPath) ? fs.statSync(zstPath).size : null;
  report.bundle = {
    tarGzBytes: gzBytes,
    tarGzMB: mb(gzBytes),
    tarZstBytes: zstBytes,
    tarZstMB: zstBytes ? mb(zstBytes) : null,
    rawBytes: manifest.rawBytes,
    rawMB: mb(manifest.rawBytes),
    fileCount: manifest.fileCount,
  };

  // 2. Cold vs cached repeat curl bootstrap (fast path using system Node; measures curl+sha256+extract vs warm cache hit)
  const tmpCache = fs.mkdtempSync(path.join(os.tmpdir(), 'mbl-bench-cache-'));
  const srv = await startLocalServer();
  try {
    const runCurlCmd = (extraArgs = '--version') => {
      const t0 = performance.now();
      const res = spawnSync(
        '/bin/sh',
        ['-c', `curl -fsSL "${srv.baseUrl}/run.sh" | sh -s -- ${extraArgs}`],
        {
          env: { ...process.env, MBL_CACHE_DIR: tmpCache },
          encoding: 'utf8',
          timeout: 60000,
        }
      );
      const elapsedMs = +(performance.now() - t0).toFixed(1);
      if (res.status !== 0) {
        throw new Error(`curl bootstrap failed (${extraArgs}): ${res.stderr}`);
      }
      return { elapsedMs, stdout: res.stdout.trim() };
    };

    const cold = runCurlCmd('--version');
    const warm1 = runCurlCmd('--version');
    const warm2 = runCurlCmd('--version');
    const warm3 = runCurlCmd('--version');
    const warmAvg = +((warm1.elapsedMs + warm2.elapsedMs + warm3.elapsedMs) / 3).toFixed(1);

    report.curlBootstrap = {
      coldBootstrapMs: cold.elapsedMs,
      warmCachedRunsMs: [warm1.elapsedMs, warm2.elapsedMs, warm3.elapsedMs],
      warmCachedAvgMs: warmAvg,
      speedupRatio: +(cold.elapsedMs / Math.max(1, warmAvg)).toFixed(1),
    };
  } finally {
    await stopLocalServer(srv.child);
    fs.rmSync(tmpCache, { recursive: true, force: true });
  }

  // 3. Android native adapter benchmarks (cold + warm + 15 frames RGBA & PNG)
  const android = await import(path.join(PROJECT_ROOT, 'engines/android/native-adapter.mjs'));
  const andDemos = android.capabilities().demos;
  const andDash = andDemos.find((d) => d.id === 'android-dashboard') || andDemos[0];
  const andNav = andDemos.find((d) => d.id === 'android-navigation') || andDemos[0];

  {
    const s1 = await android.createSession({ inputPath: andDash.path, fileName: andDash.fileName, width: 390, height: 844 });
    const info1 = await s1.start();
    const rgbaFresh = [];
    for (let i = 0; i < 10; i++) {
      await s1.sendInput({ type: 'scroll', x: 195, y: 450, dx: 0, dy: i % 2 === 0 ? 40 : -40 });
      const t0 = performance.now();
      await s1.getFrame({ format: 'rgba' });
      rgbaFresh.push(performance.now() - t0);
    }
    const pngTimes = [];
    let pngBytes = 0;
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now();
      const pf = await s1.getFrame({ format: 'png' });
      pngTimes.push(performance.now() - t0);
      pngBytes = pf.data.byteLength;
    }
    await s1.stop();

    const s2 = await android.createSession({ inputPath: andNav.path, fileName: andNav.fileName, width: 390, height: 844 });
    const info2 = await s2.start();
    await s2.stop();

    report.android = {
      engineName: android.capabilities().engineName,
      coldApp: andDash.fileName,
      coldBootMs: info1.bootMs,
      warmApp: andNav.fileName,
      warmBootMs: info2.bootMs,
      rgbaFrame: statsFrom(rgbaFresh),
      pngEncode: { ...statsFrom(pngTimes), sizeBytes: pngBytes },
    };
  }

  // 4. iOS native adapter benchmarks (03-counter.ipa + 10-realistic.ipa + RGBA & PNG)
  const ios = await import(path.join(PROJECT_ROOT, 'engines/ios/native-adapter.mjs'));
  const iosDemos = ios.capabilities().demos;
  const iosCounter = iosDemos.find((d) => d.id === 'ios-counter') || iosDemos[0];
  const iosRealistic = iosDemos.find((d) => d.id === 'ios-realistic');

  {
    const s1 = await ios.createSession({ inputPath: iosCounter.path, fileName: iosCounter.fileName, width: 390, height: 844 });
    const info1 = await s1.start();
    const rgbaTimes = [];
    for (let i = 0; i < 10; i++) {
      const t0 = performance.now();
      await s1.getFrame({ format: 'rgba' });
      rgbaTimes.push(performance.now() - t0);
    }
    const pngTimes = [];
    let pngBytes = 0;
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now();
      const pf = await s1.getFrame({ format: 'png' });
      pngTimes.push(performance.now() - t0);
      pngBytes = pf.data.byteLength;
    }
    await s1.stop();

    let realisticBootMs = null;
    let realisticRenderMs = null;
    if (iosRealistic) {
      const s2 = await ios.createSession({ inputPath: iosRealistic.path, fileName: iosRealistic.fileName, width: 390, height: 844 });
      const info2 = await s2.start();
      const f2 = await s2.getFrame({ format: 'rgba' });
      realisticBootMs = info2.bootMs;
      realisticRenderMs = f2.renderMs;
      await s2.stop();
    }

    report.ios = {
      engineName: ios.capabilities().engineName,
      counterApp: iosCounter.fileName,
      counterBootMs: info1.bootMs,
      realisticApp: iosRealistic?.fileName || null,
      realisticBootMs,
      realisticFirstFrameMs: realisticRenderMs,
      rgbaFrame: statsFrom(rgbaTimes),
      pngEncode: { ...statsFrom(pngTimes), sizeBytes: pngBytes },
    };
  }

  console.log('\n=== Mobile Browser Lab — Real Benchmark Report ===');
  console.log(`Host:            ${report.host}`);
  console.log(
    `Bundle:          ${report.bundle.tarGzMB} MB (.tar.gz)` +
      (report.bundle.tarZstMB ? ` | ${report.bundle.tarZstMB} MB (.tar.zst)` : '') +
      ` | ${report.bundle.rawMB} MB raw (${report.bundle.fileCount} files)`
  );
  console.log(
    `curl bootstrap:  cold=${report.curlBootstrap.coldBootstrapMs}ms | warm avg=${report.curlBootstrap.warmCachedAvgMs}ms (${report.curlBootstrap.speedupRatio}x faster)`
  );
  console.log(
    `Android native:  cold boot (${report.android.coldApp})=${report.android.coldBootMs}ms | warm (${report.android.warmApp})=${report.android.warmBootMs}ms | RGBA avg=${report.android.rgbaFrame.avgMs}ms (p50 ${report.android.rgbaFrame.p50Ms}ms) | PNG avg=${report.android.pngEncode.avgMs}ms (${report.android.pngEncode.sizeBytes}B)`
  );
  console.log(
    `iOS native:      boot (${report.ios.counterApp})=${report.ios.counterBootMs}ms | realistic (${report.ios.realisticApp})=${report.ios.realisticBootMs}ms (first frame ${report.ios.realisticFirstFrameMs}ms) | RGBA avg=${report.ios.rgbaFrame.avgMs}ms | PNG avg=${report.ios.pngEncode.avgMs}ms (${report.ios.pngEncode.sizeBytes}B)`
  );
  console.log('\nJSON:\n' + JSON.stringify(report, null, 2));
}

run().catch((err) => {
  console.error('[benchmark] Failed:', err);
  process.exit(1);
});
