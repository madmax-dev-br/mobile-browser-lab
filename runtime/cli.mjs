#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

function resolveProjectRoot() {
  return path.resolve(new URL('..', import.meta.url).pathname);
}

const HELP_TEXT = `Mobile Browser Lab — Native Host Runtime (Android APK + iOS IPA/APP)

Usage:
  mobile-lab [options] [app.apk|app.ipa|app.zip]

Server Mode (default):
  --port <port>          HTTP/WS server port (default: 8787; 0 for ephemeral)
  --host <host>          Bind address (default: 127.0.0.1, or 0.0.0.0 in Docker)
  --no-open              Do not automatically open the browser
  --no-workers           Run sessions in-process instead of worker_threads

App / Headless / Benchmark Mode (no browser needed!):
  --app <path>           Path to .apk, .ipa, .app, or .zip to run
  --demo <id>            Run a bundled demo (e.g. android, ios, or specific id)
  --platform <p>         Force platform: android | ios
  --width <px>           Viewport width (default: 390)
  --height <px>          Viewport height (default: 844)
  --scale <n>            Device pixel ratio (default: 2)
  --headless             Run directly on host CPU without starting HTTP UI
  --screenshot <file>    Capture frame to PNG (or .svg/.html) and exit
  --tap <x,y>            Send a tap before capturing screenshot/benchmark
  --bench                Run performance benchmark (boot + N frames) and exit
  --frames <n>           Number of frames to sample in --bench (default: 10)
  --json                 Emit machine-readable JSON summary (headless/bench)
  -h, --help             Show this help message
  -v, --version          Show version
`;

function parseArgs(argv) {
  const args = {
    port: null,
    host: null,
    app: null,
    demo: null,
    platform: null,
    width: 390,
    height: 844,
    scale: 2,
    headless: false,
    screenshot: null,
    tap: null,
    bench: false,
    frames: 10,
    noOpen: false,
    noWorkers: false,
    json: false,
    help: false,
    version: false,
  };

  for (let i = 0; i < argv.length; i++) {
    let tok = argv[i];
    let inlineVal = null;
    if (tok.startsWith('--') && tok.includes('=')) {
      const idx = tok.indexOf('=');
      inlineVal = tok.slice(idx + 1);
      tok = tok.slice(0, idx);
    }

    const nextVal = () => {
      if (inlineVal !== null) return inlineVal;
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${tok}`);
      return argv[++i];
    };

    switch (tok) {
      case '-h':
      case '--help':
        args.help = true;
        break;
      case '-v':
      case '--version':
        args.version = true;
        break;
      case '--port':
      case '-p':
        args.port = Number(nextVal());
        break;
      case '--host':
        args.host = nextVal();
        break;
      case '--app':
        args.app = nextVal();
        break;
      case '--demo':
        args.demo = nextVal();
        break;
      case '--platform':
        args.platform = nextVal();
        break;
      case '--width':
        args.width = Number(nextVal());
        break;
      case '--height':
        args.height = Number(nextVal());
        break;
      case '--scale':
        args.scale = Number(nextVal());
        break;
      case '--headless':
        args.headless = true;
        break;
      case '--screenshot':
        args.screenshot = nextVal();
        break;
      case '--tap':
        args.tap = nextVal();
        break;
      case '--bench':
        args.bench = true;
        break;
      case '--frames':
        args.frames = Math.max(1, Number(nextVal()) || 10);
        break;
      case '--no-open':
        args.noOpen = true;
        break;
      case '--no-workers':
        args.noWorkers = true;
        break;
      case '--json':
        args.json = true;
        break;
      case '--ephemeral':
      case '--no-cache':
        // Accepted cleanly when forwarded from run.sh
        break;
      case '--base-url':
        nextVal();
        break;
      default:
        if (tok.startsWith('-')) {
          throw new Error(`Unknown option: ${tok}`);
        }
        if (!args.app) args.app = tok;
        break;
    }
  }

  return args;
}

function openBrowserUrl(url) {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'linux' ? 'xdg-open' : null;
  if (!cmd) return;
  try {
    const child = spawn(cmd, [url], { stdio: 'ignore', detached: true });
    child.unref();
  } catch {
    // ignore if headless / xdg-open missing
  }
}

async function runSingleHeadlessTarget(sessions, target, args, frameToPngBuffer) {
  const tStart = performance.now();
  const session = await sessions.createSession({
    demoId: target.demoId,
    inputPath: target.inputPath,
    platformHint: args.platform,
    width: args.width,
    height: args.height,
    scale: args.scale,
    headless: true,
    useWorker: false, // zero worker spawn overhead in single-shot headless CLI
  });

  const wallBootMs = Number((performance.now() - tStart).toFixed(2));

  if (args.tap) {
    const [tx, ty] = args.tap.split(',').map((v) => Number(v.trim()));
    if (Number.isFinite(tx) && Number.isFinite(ty)) {
      await session.sendInput({ type: 'tap', x: tx, y: ty });
    }
  }

  const sampleCount = args.bench ? args.frames : 1;
  const frameTimes = [];
  let lastFrame = session.latestFrame;

  for (let i = 0; i < sampleCount; i++) {
    const tf0 = performance.now();
    lastFrame = await session.pullFrame();
    frameTimes.push(Number((performance.now() - tf0).toFixed(2)));
  }

  let screenshotInfo = null;
  if (args.screenshot && lastFrame) {
    const outPath = path.resolve(args.screenshot);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    const ext = path.extname(outPath).toLowerCase();

    if (ext === '.svg' && lastFrame.format === 'svg') {
      fs.writeFileSync(outPath, lastFrame.data);
    } else if (ext === '.html' && lastFrame.format === 'html') {
      fs.writeFileSync(outPath, lastFrame.data);
    } else if (ext === '.rgba' && lastFrame.format === 'rgba') {
      fs.writeFileSync(outPath, lastFrame.data);
    } else {
      const pngBuf = frameToPngBuffer(lastFrame, { platform: session.platform, appName: session.appName });
      fs.writeFileSync(outPath, pngBuf);
    }

    const stat = fs.statSync(outPath);
    screenshotInfo = { path: outPath, sizeBytes: stat.size, sourceFormat: lastFrame.format };
  }

  const stats = await session.getStats();
  await sessions.delete(session.id);

  const sorted = [...frameTimes].sort((a, b) => a - b);
  const avgFrameMs = Number((frameTimes.reduce((a, b) => a + b, 0) / Math.max(1, frameTimes.length)).toFixed(2));
  const p50FrameMs = sorted[Math.floor(sorted.length * 0.5)] ?? 0;
  const p95FrameMs = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? 0;

  return {
    platform: session.platform,
    appName: session.appName,
    packageId: session.packageId,
    engineMode: session.engineMode,
    width: lastFrame?.width || session.width,
    height: lastFrame?.height || session.height,
    frameFormat: lastFrame?.format || 'none',
    frameBytes: lastFrame?.data ? Buffer.byteLength(lastFrame.data) : 0,
    bootMs: session.bootMs,
    wallBootMs,
    framesSampled: frameTimes.length,
    avgFrameMs,
    p50FrameMs,
    p95FrameMs,
    memMB: Number(((stats.memBytes || process.memoryUsage().rss) / (1024 * 1024)).toFixed(1)),
    screenshot: screenshotInfo,
  };
}

async function runHeadless(args, projectRoot) {
  const [{ getEnvironmentInfo }, { EngineRegistry }, { frameToPngBuffer }, { SessionManager }] = await Promise.all([
    import('./env.mjs'),
    import('./engine-loader.mjs'),
    import('./png.mjs'),
    import('./session-manager.mjs'),
  ]);
  const env = getEnvironmentInfo();
  const registry = new EngineRegistry(projectRoot);
  await registry.loadAll();
  const sessions = new SessionManager(registry, { useWorkers: false });

  const targets = [];
  if (args.app) {
    targets.push({ inputPath: path.resolve(args.app) });
  } else if (args.demo) {
    targets.push({ demoId: args.demo });
  } else {
    // Default: run the first demo for every available engine (Android + iOS)
    for (const platform of ['android', 'ios']) {
      const demo = registry.findDemo(platform);
      if (demo) targets.push({ demoId: demo.demoId });
    }
  }

  if (targets.length === 0) {
    const status = registry.getStatuses();
    const output = { ok: false, error: 'No runnable app or demo engine available', env, engines: status };
    if (args.json) {
      console.log(JSON.stringify(output, null, 2));
    } else {
      console.error('No app specified and no demo fixtures are currently available.');
      console.error('Engine status:', JSON.stringify(status));
    }
    process.exit(1);
  }

  const results = [];
  for (const target of targets) {
    const res = await runSingleHeadlessTarget(sessions, target, args, frameToPngBuffer);
    results.push(res);
  }

  if (args.json) {
    console.log(JSON.stringify({ ok: true, env, results }, null, 2));
    return;
  }

  console.log(
    `\nMobile Browser Lab — Native Headless ${args.bench ? 'Benchmark' : 'Runner'} (${env.osLabel} ${env.arch}, ${env.runtime} v${env.runtimeVersion}, ${env.cpus} CPUs)`
  );
  console.log('─'.repeat(78));
  for (const r of results) {
    console.log(
      `[${r.platform.toUpperCase()}] ${r.appName} (${r.engineMode}) — ${r.width}x${r.height} ${r.frameFormat} (${r.frameBytes} B)`
    );
    console.log(
      `   boot: ${r.bootMs}ms (wall ${r.wallBootMs}ms) | frame avg: ${r.avgFrameMs}ms | p50: ${r.p50FrameMs}ms | p95: ${r.p95FrameMs}ms | RSS: ${r.memMB}MB`
    );
    if (r.screenshot) {
      console.log(`   screenshot: ${r.screenshot.path} (${r.screenshot.sizeBytes} bytes, from ${r.screenshot.sourceFormat})`);
    }
  }
  console.log('');
}

async function runServer(args, projectRoot) {
  const [{ getEnvironmentInfo }, { createNativeServer }] = await Promise.all([
    import('./env.mjs'),
    import('./server.mjs'),
  ]);
  const env = getEnvironmentInfo();
  const host = args.host || (env.docker ? '0.0.0.0' : '127.0.0.1');
  const port = args.port !== null && !Number.isNaN(args.port) ? args.port : Number(process.env.PORT || 8787);

  const app = await createNativeServer({
    projectRoot,
    host,
    port,
    useWorkers: !args.noWorkers,
  });

  const bound = await app.listen();
  let preloadedSession = null;

  if (args.app || args.demo) {
    preloadedSession = await app.sessions.createSession({
      inputPath: args.app ? path.resolve(args.app) : undefined,
      demoId: args.demo || undefined,
      platformHint: args.platform,
      width: args.width,
      height: args.height,
      scale: args.scale,
      headless: true,
    });
  }

  const statuses = app.registry.getStatuses();
  const androidStr = statuses.android.available
    ? `ready (${statuses.android.engineName}, ${statuses.android.demoCount} demos)`
    : `pending (${statuses.android.reason})`;
  const iosStr = statuses.ios.available
    ? `ready (${statuses.ios.engineName}, ${statuses.ios.demoCount} demos)`
    : `pending (${statuses.ios.reason})`;

  const launchUrl = preloadedSession ? `${bound.url}/?session=${preloadedSession.id}` : bound.url;

  console.log('');
  console.log('  Mobile Browser Lab — Native Host Runtime');
  console.log('  ──────────────────────────────────────────────────────────');
  console.log(`  URL:       ${launchUrl}`);
  console.log(`  Host:      ${env.osLabel} ${env.arch} (${env.libc}) | ${env.runtime} v${env.runtimeVersion} | ${env.cpus} CPUs | ${env.memoryMB} MB RAM`);
  console.log(`  Android:   ${androidStr}`);
  console.log(`  iOS:       ${iosStr}`);
  console.log(`  curl:      curl -fsSL ${bound.url}/run.sh | sh`);
  if (preloadedSession) {
    console.log(`  Session:   ${preloadedSession.id} (${preloadedSession.platform}: ${preloadedSession.appName}, ${preloadedSession.bootMs}ms)`);
  }
  console.log('');

  if (!args.noOpen && !env.headless) {
    openBrowserUrl(launchUrl);
  }

  let shuttingDown = false;
  const shutdown = async (sig) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\nShutting down (${sig})...`);
    await app.close();
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

async function main() {
  const projectRoot = resolveProjectRoot();
  const args = parseArgs(process.argv.slice(2));

  if (args.help) {
    console.log(HELP_TEXT);
    return;
  }

  if (args.version) {
    const pkg = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8'));
    console.log(pkg.version || '1.0.0');
    return;
  }

  if (args.headless || args.bench || args.screenshot) {
    await runHeadless(args, projectRoot);
  } else {
    await runServer(args, projectRoot);
  }
}

main().catch((err) => {
  console.error(`[mobile-lab] Error: ${err?.message || err}`);
  process.exit(1);
});
