#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

function resolveProjectRoot() {
  return path.resolve(fileURLToPath(new URL('..', import.meta.url)));
}

const HELP_TEXT = `Mobile Browser Lab — Native Host Runtime (Android APK/AAB + iOS IPA/APP/Mach-O)

Usage:
  mobile-lab [options] [app.apk|app.aab|app.ipa|app.app|app.zip]

Server Mode (default):
  --port <port>              HTTP/WS server port (default: 8787; 0 for ephemeral)
  --host <host>              Bind address (default: 127.0.0.1, or 0.0.0.0 in Docker)
  --no-open                  Do not automatically open the browser
  --no-workers               Run sessions in-process instead of worker_threads
  --idle-timeout <sec>       Idle session timeout in seconds (default: 900; 0 to disable)
  --no-relay                 Disable co-hosted APK/iOS Lab Relay endpoints
  --relay-platform <p>       Relay device bridge: both | android | ios | none (default: both)
  --relay-origin <url>       Allow additional browser origin to use embedded relay (repeatable)

App / Device / Persistence Options:
  --app <path>               Path to .apk, .aab, .ipa, .app, Mach-O, or .zip to run
  --demo <id>                Run a bundled demo (e.g. android, ios, or specific id)
  --platform <p>             Force platform: android | ios
  --device <preset>          Device preset name (e.g. iphone-16, pixel-7)
  --width <px>               Viewport width (default: 390)
  --height <px>              Viewport height (default: 844)
  --scale <n>                Device pixel ratio (default: 2)
  --orientation <o>          portrait | landscape
  --dark                     Enable dark mode / dark theme
  --locale <tag>             Locale tag (e.g. en-US, pt-BR)
  --tolerate-missing <mode>  Missing API tolerance: off | stubs | all
  --app-data-dir <dir|off>   Persistent app data directory (or 'off' / --ephemeral)
  --cache-dir <dir|off>      Persistent translation cache directory (or 'off' / --ephemeral)

Headless / Automation / Benchmark Mode (no browser needed!):
  --headless                 Run directly on host CPU without starting HTTP UI
  --screenshot <file>        Capture frame to PNG (or .svg/.html/.rgba) and exit
  --tap <x,y>                Send a tap (repeatable) before screenshot/benchmark
  --swipe <x1,y1,x2,y2>      Send a swipe gesture before screenshot/benchmark
  --scroll <x,y,dx,dy>       Send a scroll event before screenshot/benchmark
  --type <text>              Send text input before screenshot/benchmark
  --layout-bounds            Include layout bounds in headless output
  --diagnostics              Include engine diagnostics in headless output
  --bench                    Run performance benchmark (boot + N frames) and exit
  --frames <n>               Number of frames to sample in --bench (default: 10)
  --json                     Emit machine-readable JSON summary (headless/bench)
  -h, --help                 Show this help message
  -v, --version              Show version
`;

function parseArgs(argv) {
  const args = {
    port: null,
    host: null,
    app: null,
    demo: null,
    platform: null,
    device: null,
    width: 390,
    height: 844,
    scale: 2,
    orientation: null,
    dark: false,
    locale: null,
    tolerateMissing: null,
    appDataDir: undefined,
    cacheDir: undefined,
    ephemeral: false,
    idleTimeoutSec: null,
    noRelay: false,
    relayPlatform: 'both',
    relayOrigins: [],
    headless: false,
    screenshot: null,
    taps: [],
    swipes: [],
    scrolls: [],
    types: [],
    layoutBounds: false,
    diagnostics: false,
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
      case '--device':
        args.device = nextVal();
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
      case '--orientation':
        args.orientation = nextVal();
        break;
      case '--dark':
        args.dark = true;
        break;
      case '--locale':
        args.locale = nextVal();
        break;
      case '--tolerate-missing':
        args.tolerateMissing = nextVal();
        break;
      case '--app-data-dir': {
        const v = nextVal();
        args.appDataDir = /^(off|none|0|false)$/i.test(v) ? null : path.resolve(v);
        break;
      }
      case '--cache-dir': {
        const v = nextVal();
        args.cacheDir = /^(off|none|0|false)$/i.test(v) ? null : path.resolve(v);
        break;
      }
      case '--idle-timeout':
        args.idleTimeoutSec = Number(nextVal());
        break;
      case '--no-relay':
        args.noRelay = true;
        break;
      case '--relay-platform':
        args.relayPlatform = nextVal();
        break;
      case '--relay-origin':
        args.relayOrigins.push(nextVal());
        break;
      case '--headless':
        args.headless = true;
        break;
      case '--screenshot':
        args.screenshot = nextVal();
        break;
      case '--tap':
        args.taps.push(nextVal());
        break;
      case '--swipe':
        args.swipes.push(nextVal());
        break;
      case '--scroll':
        args.scrolls.push(nextVal());
        break;
      case '--type':
        args.types.push(nextVal());
        break;
      case '--layout-bounds':
        args.layoutBounds = true;
        break;
      case '--diagnostics':
        args.diagnostics = true;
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
        args.ephemeral = true;
        break;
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

function buildConfigFromArgs(args) {
  const config = {};
  if (args.device) config.device = args.device;
  if (args.orientation) config.orientation = args.orientation;
  if (args.dark) {
    config.dark = true;
    config.darkTheme = true;
  }
  if (args.locale) config.locale = args.locale;
  if (args.tolerateMissing) {
    config.tolerateMissing = args.tolerateMissing;
    config.tolerate = args.tolerateMissing;
  }
  return config;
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

function writeStdoutFlush(text) {
  return new Promise((resolve, reject) => {
    process.stdout.write(String(text), (err) => (err ? reject(err) : resolve()));
  });
}

function saveScreenshotFile(outFile, frame, session, frameToPngBuffer) {
  if (!outFile || !frame) return null;
  const outPath = path.resolve(outFile);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const ext = path.extname(outPath).toLowerCase();

  if (ext === '.svg' && frame.format === 'svg') {
    fs.writeFileSync(outPath, frame.data);
  } else if (ext === '.html' && frame.format === 'html') {
    fs.writeFileSync(outPath, frame.data);
  } else if (ext === '.rgba' && frame.format === 'rgba') {
    fs.writeFileSync(outPath, frame.data);
  } else {
    const pngBuf = frameToPngBuffer(frame, { platform: session.platform, appName: session.appName });
    fs.writeFileSync(outPath, pngBuf);
  }

  const stat = fs.statSync(outPath);
  return { path: outPath, sizeBytes: stat.size, sourceFormat: frame.format };
}

async function runSingleHeadlessTarget(sessions, target, args, frameToPngBuffer) {
  const tStart = performance.now();
  const config = buildConfigFromArgs(args);

  const session = await sessions.createSession({
    demoId: target.demoId,
    inputPath: target.inputPath,
    platformHint: args.platform,
    width: args.width,
    height: args.height,
    scale: args.scale,
    headless: true,
    useWorker: false, // zero outer worker spawn overhead in single-shot headless CLI
    config,
  });

  const wallBootMs = Number((performance.now() - tStart).toFixed(2));

  try {
    // Handle clean exit-0 non-GUI CLI binaries (e.g. cmd-swift-hello.ipa / cmd-c-hello.ipa) gracefully,
    // capturing their rendered console framebuffer screenshot when available.
    if (session.state === 'exited') {
      let lastFrame = session.latestFrame;
      if (!lastFrame) {
        try {
          lastFrame = await session.pullFrame();
        } catch {
          // optional console frame
        }
      }
      const screenshotInfo = saveScreenshotFile(args.screenshot, lastFrame, session, frameToPngBuffer);
      const diagnostics = args.diagnostics ? await session.getDiagnostics() : undefined;
      const stats = await session.getStats();
      return {
        platform: session.platform,
        appName: session.appName,
        packageId: session.packageId,
        engineMode: session.engineMode,
        state: 'exited',
        exitCode: session.exitInfo?.code ?? 0,
        exit: session.exitInfo,
        width: lastFrame?.width || session.width,
        height: lastFrame?.height || session.height,
        frameFormat: lastFrame?.format || 'none',
        frameBytes: lastFrame?.data ? Buffer.byteLength(lastFrame.data) : 0,
        bootMs: session.bootMs,
        wallBootMs,
        framesSampled: lastFrame ? 1 : 0,
        avgFrameMs: lastFrame?.renderMs ?? 0,
        p50FrameMs: lastFrame?.renderMs ?? 0,
        p95FrameMs: lastFrame?.renderMs ?? 0,
        memMB: Number(((stats.memBytes || process.memoryUsage().rss) / (1024 * 1024)).toFixed(1)),
        logs: session._logs.slice(-50),
        screenshot: screenshotInfo,
        ...(diagnostics !== undefined ? { diagnostics } : {}),
      };
    }

    for (const tapSpec of args.taps) {
      const [tx, ty] = tapSpec.split(',').map((v) => Number(v.trim()));
      if (Number.isFinite(tx) && Number.isFinite(ty)) {
        await session.sendInput({ type: 'tap', x: tx, y: ty });
      }
    }

    for (const swipeSpec of args.swipes) {
      const [x1, y1, x2, y2] = swipeSpec.split(',').map((v) => Number(v.trim()));
      if ([x1, y1, x2, y2].every(Number.isFinite)) {
        await session.sendInput({ type: 'swipe', fromX: x1, fromY: y1, toX: x2, toY: y2, x: x1, y: y1, dx: x2 - x1, dy: y2 - y1 });
      }
    }

    for (const scrollSpec of args.scrolls) {
      const [x, y, dx, dy] = scrollSpec.split(',').map((v) => Number(v.trim()));
      if ([x, y, dx, dy].every(Number.isFinite)) {
        await session.sendInput({ type: 'scroll', x, y, dx, dy });
      }
    }

    for (const text of args.types) {
      await session.sendInput({ type: 'text', text });
    }

    const sampleCount = args.bench ? args.frames : 1;
    const frameTimes = [];
    let lastFrame = session.latestFrame;

    for (let i = 0; i < sampleCount; i++) {
      const tf0 = performance.now();
      // Pass force: true in --bench so adapters measure real frame render cost rather than cached frame hits
      lastFrame = await session.pullFrame({ force: args.bench });
      frameTimes.push(Number((performance.now() - tf0).toFixed(2)));
    }

    const screenshotInfo = saveScreenshotFile(args.screenshot, lastFrame, session, frameToPngBuffer);

    const layoutBounds = args.layoutBounds ? await session.getLayoutBounds() : undefined;
    const diagnostics = args.diagnostics ? await session.getDiagnostics() : undefined;
    const stats = await session.getStats();

    const sorted = [...frameTimes].sort((a, b) => a - b);
    const avgFrameMs = Number((frameTimes.reduce((a, b) => a + b, 0) / Math.max(1, frameTimes.length)).toFixed(2));
    const p50FrameMs = sorted[Math.floor(sorted.length * 0.5)] ?? 0;
    const p95FrameMs = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? 0;

    return {
      platform: session.platform,
      appName: session.appName,
      packageId: session.packageId,
      engineMode: session.engineMode,
      state: session.state,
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
      ...(layoutBounds !== undefined ? { layoutBounds } : {}),
      ...(diagnostics !== undefined ? { diagnostics } : {}),
    };
  } finally {
    await sessions.delete(session.id).catch(() => {});
  }
}

async function runHeadless(args, projectRoot) {
  const [
    { defaultAppDataDir, defaultTranslationCacheDir, getEnvironmentInfo },
    { EngineRegistry },
    { frameToPngBuffer },
    { SessionManager },
  ] = await Promise.all([
    import('./env.mjs'),
    import('./engine-loader.mjs'),
    import('./png.mjs'),
    import('./session-manager.mjs'),
  ]);
  const env = getEnvironmentInfo();
  const registry = new EngineRegistry(projectRoot);
  await registry.loadAll();

  const isEphemeral =
    args.ephemeral ||
    process.env.MBL_EPHEMERAL === '1' ||
    process.env.MBL_EPHEMERAL === 'true' ||
    projectRoot.includes('mbl-ephemeral.');
  const appDataDir = isEphemeral ? null : (args.appDataDir !== undefined ? args.appDataDir : defaultAppDataDir());
  const cacheDir = isEphemeral ? null : (args.cacheDir !== undefined ? args.cacheDir : defaultTranslationCacheDir());
  const sessions = new SessionManager(registry, { useWorkers: false, appDataDir, cacheDir });

  try {
    const targets = [];
    if (args.app) {
      targets.push({ inputPath: path.resolve(args.app) });
    } else if (args.demo) {
      targets.push({ demoId: args.demo });
    } else {
      for (const platform of ['android', 'ios']) {
        const demo = registry.findDemo(platform);
        if (demo) targets.push({ demoId: demo.demoId });
      }
    }

    if (targets.length === 0) {
      const status = registry.getStatuses();
      const output = { ok: false, error: 'No runnable app or demo engine available', env, engines: status };
      if (args.json) {
        await writeStdoutFlush(JSON.stringify(output, null, 2) + '\n');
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
      await writeStdoutFlush(JSON.stringify({ ok: true, env, results }, null, 2) + '\n');
      return;
    }

    const lines = [];
    lines.push(
      `\nMobile Browser Lab — Native Headless ${args.bench ? 'Benchmark' : 'Runner'} (${env.osLabel} ${env.arch}, ${env.runtime} v${env.runtimeVersion}, ${env.cpus} CPUs)`
    );
    lines.push('─'.repeat(78));
    for (const r of results) {
      if (r.state === 'exited') {
        lines.push(
          `[${r.platform.toUpperCase()}] ${r.appName} (${r.engineMode}) — exited cleanly (status ${r.exitCode}) in ${r.bootMs}ms`
        );
        if (r.screenshot) {
          lines.push(`   screenshot: ${r.screenshot.path} (${r.screenshot.sizeBytes} bytes, from ${r.screenshot.sourceFormat})`);
        }
        continue;
      }
      lines.push(
        `[${r.platform.toUpperCase()}] ${r.appName} (${r.engineMode}) — ${r.width}x${r.height} ${r.frameFormat} (${r.frameBytes} B)`
      );
      lines.push(
        `   boot: ${r.bootMs}ms (wall ${r.wallBootMs}ms) | frame avg: ${r.avgFrameMs}ms | p50: ${r.p50FrameMs}ms | p95: ${r.p95FrameMs}ms | RSS: ${r.memMB}MB`
      );
      if (r.screenshot) {
        lines.push(`   screenshot: ${r.screenshot.path} (${r.screenshot.sizeBytes} bytes, from ${r.screenshot.sourceFormat})`);
      }
    }
    lines.push('');
    await writeStdoutFlush(lines.join('\n') + '\n');
  } finally {
    await sessions.stopAll();
  }
}

async function runServer(args, projectRoot) {
  const [{ defaultAppDataDir, defaultTranslationCacheDir, getEnvironmentInfo }, { createNativeServer }] = await Promise.all([
    import('./env.mjs'),
    import('./server.mjs'),
  ]);
  const env = getEnvironmentInfo();
  const host = args.host || (env.docker ? '0.0.0.0' : '127.0.0.1');
  const port = args.port !== null && !Number.isNaN(args.port) ? args.port : Number(process.env.PORT || 8787);

  const isEphemeral =
    args.ephemeral ||
    process.env.MBL_EPHEMERAL === '1' ||
    process.env.MBL_EPHEMERAL === 'true' ||
    projectRoot.includes('mbl-ephemeral.');
  const appDataDir = isEphemeral ? null : (args.appDataDir !== undefined ? args.appDataDir : defaultAppDataDir());
  const cacheDir = isEphemeral ? null : (args.cacheDir !== undefined ? args.cacheDir : defaultTranslationCacheDir());

  const app = await createNativeServer({
    projectRoot,
    host,
    port,
    useWorkers: !args.noWorkers,
    ...(args.idleTimeoutSec !== null && Number.isFinite(args.idleTimeoutSec)
      ? { idleTimeoutMs: args.idleTimeoutSec * 1000 }
      : {}),
    appDataDir,
    cacheDir,
    relayEnabled: !args.noRelay,
    relayPlatform: args.relayPlatform,
    relayOrigins: args.relayOrigins,
  });

  const bound = await app.listen();
  let preloadedSession = null;

  if (args.app || args.demo) {
    try {
      preloadedSession = await app.sessions.createSession({
        inputPath: args.app ? path.resolve(args.app) : undefined,
        demoId: args.demo || undefined,
        platformHint: args.platform,
        width: args.width,
        height: args.height,
        scale: args.scale,
        headless: true,
        config: buildConfigFromArgs(args),
      });
    } catch (err) {
      await app.close().catch(() => {});
      throw err;
    }
  }

  const statuses = app.registry.getStatuses();
  const androidStr = statuses.android.available
    ? `ready (${statuses.android.engineName}, ${statuses.android.demoCount} demos)`
    : `pending (${statuses.android.reason})`;
  const iosStr = statuses.ios.available
    ? `ready (${statuses.ios.engineName}, ${statuses.ios.demoCount} demos)`
    : `pending (${statuses.ios.reason})`;
  const relayInfo = app.relay.info();
  const relayStr = relayInfo.enabled
    ? `enabled (v${relayInfo.version}, ${relayInfo.features.join(', ')})`
    : 'disabled';

  const launchUrl = preloadedSession ? `${bound.url}/?session=${preloadedSession.id}` : bound.url;

  console.log('');
  console.log('  Mobile Browser Lab — Native Host Runtime');
  console.log('  ──────────────────────────────────────────────────────────');
  console.log(`  URL:       ${launchUrl}`);
  console.log(`  Host:      ${env.osLabel} ${env.arch} (${env.libc}) | ${env.runtime} v${env.runtimeVersion} | ${env.cpus} CPUs | ${env.memoryMB} MB RAM`);
  console.log(`  Android:   ${androidStr}`);
  console.log(`  iOS:       ${iosStr}`);
  console.log(`  Relay:     ${relayStr}`);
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

  if (args.headless || args.bench || args.screenshot || args.layoutBounds || args.diagnostics) {
    await runHeadless(args, projectRoot);
    process.exit(0);
  } else {
    await runServer(args, projectRoot);
  }
}

main().catch((err) => {
  console.error(`[mobile-lab] Error: ${err?.message || err}`);
  process.exit(1);
});
