import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');
const CLI_PATH = path.join(PROJECT_ROOT, 'runtime/cli.mjs');

const outDirArgIdx = process.argv.indexOf('--out-dir');
const SCREENSHOT_DIR =
  outDirArgIdx !== -1 && process.argv[outDirArgIdx + 1]
    ? path.resolve(process.argv[outDirArgIdx + 1])
    : path.join(PROJECT_ROOT, 'tests/.screenshots');

function findChromeBinary() {
  const candidates = [
    process.env.CHROME_BIN,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  const pwDir = path.join(os.homedir(), 'Library/Caches/ms-playwright');
  if (fs.existsSync(pwDir)) {
    for (const d of fs.readdirSync(pwDir)) {
      if (d.startsWith('chromium-')) {
        const macApp = path.join(pwDir, d, 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing');
        if (fs.existsSync(macApp)) return macApp;
      }
    }
  }
  throw new Error('No Chrome/Chromium binary found for visual UI verification');
}

function startNativeServer() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, '--port', '0', '--no-open'], {
      cwd: PROJECT_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    const t = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`Native server timeout: ${err}`));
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

async function stopProcess(child) {
  if (!child || child.exitCode !== null) return;
  await new Promise((resolve) => {
    const t = setTimeout(() => {
      child.kill('SIGKILL');
      resolve();
    }, 4000);
    child.once('exit', () => {
      clearTimeout(t);
      resolve();
    });
    child.kill('SIGTERM');
  });
}

const STATIC_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ttf': 'font/ttf',
  '.woff2': 'font/woff2',
  '.bin': 'application/octet-stream',
  '.dex': 'application/octet-stream',
  '.apk': 'application/vnd.android.package-archive',
  '.ipa': 'application/octet-stream',
  '.gz': 'application/gzip',
};

function startPureStaticServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = decodeURIComponent(url.pathname);

      // Explicitly return 404 on /api/* so the UI enters Static Browser-Only Mode!
      if (pathname.startsWith('/api/')) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Static host — no native API' }));
        return;
      }

      // Serve static demos manifest matching build-site.mjs
      if (pathname === '/demos/manifest.json') {
        const demos = [
          {
            demoId: 'android:android-dashboard',
            id: 'android-dashboard',
            platform: 'android',
            name: 'Android Dashboard (XML)',
            fileName: 'xml-dashboard.apk',
            url: '/demos/android/xml-dashboard.apk',
            sizeBytes: fs.statSync(path.join(PROJECT_ROOT, 'engines/android/demos/xml-dashboard.apk')).size,
            description: 'Interactive Android XML dashboard',
          },
          {
            demoId: 'ios:ios-counter',
            id: 'ios-counter',
            platform: 'ios',
            name: 'SwiftUI Counter',
            fileName: '03-counter.ipa',
            url: '/demos/ios/03-counter.ipa',
            sizeBytes: fs.statSync(path.join(PROJECT_ROOT, 'engines/ios/demos/03-counter.ipa')).size,
            description: 'Interactive SwiftUI counter app',
          },
        ];
        const body = Buffer.from(JSON.stringify({ ok: true, demos }));
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Content-Length': body.length,
          'Cross-Origin-Resource-Policy': 'cross-origin',
        });
        res.end(body);
        return;
      }

      let filePath = null;
      const demoM = pathname.match(/^\/demos\/(android|ios)\/(.+)$/);
      const engM = pathname.match(/^\/engines\/(android|ios)\/(.*)$/);
      if (demoM) {
        filePath = path.join(PROJECT_ROOT, 'engines', demoM[1], 'demos', demoM[2]);
      } else if (engM) {
        const inWeb = path.join(PROJECT_ROOT, 'engines', engM[1], 'web', engM[2] || 'index.html');
        const inRoot = path.join(PROJECT_ROOT, 'engines', engM[1], engM[2] || 'index.html');
        filePath = fs.existsSync(inWeb) ? inWeb : inRoot;
      } else {
        filePath = path.join(PROJECT_ROOT, 'web', pathname === '/' ? 'index.html' : pathname.slice(1));
      }

      if (!filePath || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }

      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, {
        'Content-Type': STATIC_MIME[ext] || 'application/octet-stream',
        'Content-Length': fs.statSync(filePath).size,
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
        'Cross-Origin-Resource-Policy': 'cross-origin',
        'Cache-Control': 'no-cache',
      });
      fs.createReadStream(filePath).pipe(res);
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

async function launchChromeCdp() {
  const bin = findChromeBinary();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbl-chrome-'));
  const child = spawn(
    bin,
    [
      '--headless=new',
      '--remote-debugging-port=0',
      '--window-size=1440,920',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      `--user-data-dir=${userDataDir}`,
      'about:blank',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );

  const debugPort = await new Promise((resolve, reject) => {
    let stderr = '';
    const t = setTimeout(() => reject(new Error(`Chrome startup timeout: ${stderr}`)), 15000);
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
      const m = stderr.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
      if (m) {
        clearTimeout(t);
        resolve(Number(m[1]));
      }
    });
    child.once('exit', (code) => {
      clearTimeout(t);
      reject(new Error(`Chrome exited early (${code}): ${stderr}`));
    });
  });

  const targets = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
  const pageTarget = targets.find((t) => t.type === 'page') || targets[0];
  assert.ok(pageTarget?.webSocketDebuggerUrl, 'Missing CDP page target');

  const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });

  let nextId = 0;
  const pending = new Map();
  const listeners = new Map();

  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(String(ev.data));
    if (msg.id) {
      const p = pending.get(msg.id);
      if (p) {
        pending.delete(msg.id);
        if (msg.error) p.reject(new Error(`CDP ${p.method}: ${msg.error.message}`));
        else p.resolve(msg.result);
      }
    } else if (msg.method) {
      const set = listeners.get(msg.method);
      if (set) for (const fn of set) fn(msg.params);
    }
  });

  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++nextId;
      pending.set(id, { resolve, reject, method });
      ws.send(JSON.stringify({ id, method, params }));
    });

  const on = (method, fn) => {
    if (!listeners.has(method)) listeners.set(method, new Set());
    listeners.get(method).add(fn);
  };

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Network.enable');
  await send('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 920,
    deviceScaleFactor: 2,
    mobile: false,
  });

  const evalJs = async (expression) => {
    const res = await send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`Page eval error: ${res.exceptionDetails.text} ${res.exceptionDetails.exception?.description || ''}`);
    }
    return res.result?.value;
  };

  const waitFor = async (expr, { timeoutMs = 25000, intervalMs = 150, label = expr } = {}) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const val = await evalJs(expr);
      if (val) return val;
      await new Promise((r) => setTimeout(r, intervalMs));
    }
    throw new Error(`Timed out waiting for: ${label}`);
  };

  const screenshot = async (fileName) => {
    fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
    const { data } = await send('Page.captureScreenshot', { format: 'png' });
    const fullPath = path.join(SCREENSHOT_DIR, fileName);
    fs.writeFileSync(fullPath, Buffer.from(data, 'base64'));
    return fullPath;
  };

  const close = async () => {
    try { ws.close(); } catch {}
    await stopProcess(child);
    fs.rmSync(userDataDir, { recursive: true, force: true });
  };

  return { send, on, evalJs, waitFor, screenshot, close };
}

async function run() {
  const cdp = await launchChromeCdp();
  const consoleErrors = [];
  const pageExceptions = [];
  const httpFailures = [];
  let ignoreApi404 = false;

  cdp.on('Runtime.consoleAPICalled', (p) => {
    if (p.type === 'error') {
      const text = (p.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
      if (ignoreApi404 && /\/api\/health|404|Failed to load resource/i.test(text)) return;
      consoleErrors.push(text);
    }
  });
  cdp.on('Runtime.exceptionThrown', (p) => {
    pageExceptions.push(p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || 'exception');
  });
  cdp.on('Network.responseReceived', (p) => {
    if (p.response.status >= 400) {
      if (ignoreApi404 && p.response.url.includes('/api/health')) return;
      httpFailures.push(`${p.response.status} ${p.response.url}`);
    }
  });

  const shots = {};

  try {
    // =========================================================================
    // SCENARIO A: NATIVE TURBO MODE
    // =========================================================================
    const nativeSrv = await startNativeServer();
    try {
      await cdp.send('Page.navigate', { url: `${nativeSrv.baseUrl}/` });
      await cdp.waitFor('Boolean(window.__MBL__ && window.__MBL__.getState().mode === "native" && window.__MBL__.getState().demoCount >= 2)', {
        label: 'Native mode + demos loaded',
      });
      await new Promise((r) => setTimeout(r, 350));

      const badgeText = await cdp.evalJs('document.getElementById("mode-badge-label").textContent.trim()');
      assert.match(badgeText, /native/i, `Expected Native badge, got "${badgeText}"`);
      shots.nativeLanding = await cdp.screenshot('01-native-landing.png');

      // Launch Android demo via UI button click
      await cdp.evalJs(`(() => {
        const btn = document.querySelector('[data-testid="demo-android-dashboard"]')
          || document.querySelector('#demo-shelf [data-demo-id*="android-dashboard"]')
          || document.querySelector('#demo-shelf button');
        if (!btn) throw new Error('Android demo button not found in #demo-shelf');
        btn.click();
      })()`);
      await cdp.waitFor('Boolean(window.__MBL__.getState().sessions.android.running && window.__MBL__.getState().sessions.android.frameCount >= 1)', {
        label: 'Android native session running with frame',
      });
      await new Promise((r) => setTimeout(r, 400));

      const androidCanvasCheck = await cdp.evalJs(`(() => {
        const c = document.querySelector('#slot-android canvas');
        if (!c || c.width === 0 || c.height === 0) return { ok: false, reason: 'no canvas' };
        const ctx = c.getContext('2d');
        const img = ctx.getImageData(0, 0, c.width, c.height).data;
        const colors = new Set();
        let opaque = 0;
        for (let i = 0; i < img.length; i += 4 * 80) {
          if (img[i+3] > 0) opaque++;
          colors.add(((img[i]>>3)<<10)|((img[i+1]>>3)<<5)|(img[i+2]>>3));
        }
        return { ok: opaque > 100 && colors.size >= 8, w: c.width, h: c.height, opaque, colors: colors.size };
      })()`);
      assert.equal(androidCanvasCheck.ok, true, `Android canvas blank: ${JSON.stringify(androidCanvasCheck)}`);
      shots.nativeAndroid = await cdp.screenshot('02-native-android-running.png');

      // Switch to Split View and launch iOS Counter demo!
      await cdp.evalJs('document.querySelector("[data-testid=\\"view-split\\"]").click()');
      await new Promise((r) => setTimeout(r, 200));
      await cdp.evalJs(`(() => {
        const iosBtn = document.querySelector('[data-testid="demo-ios-counter"]')
          || [...document.querySelectorAll('#demo-shelf button')].find(b => /ios-counter|SwiftUI Counter/i.test(b.dataset?.demoId || b.textContent || ''));
        if (!iosBtn) throw new Error('iOS counter demo button not found');
        iosBtn.click();
      })()`);
      await cdp.waitFor('Boolean(window.__MBL__.getState().sessions.ios.running && window.__MBL__.getState().sessions.ios.frameCount >= 1)', {
        label: 'iOS native session running with frame',
        timeoutMs: 30000,
      });
      await new Promise((r) => setTimeout(r, 500));

      const iosCanvasCheck = await cdp.evalJs(`(() => {
        const c = document.querySelector('#slot-ios canvas');
        if (!c || c.width === 0 || c.height === 0) return { ok: false, reason: 'no canvas' };
        const ctx = c.getContext('2d');
        const img = ctx.getImageData(0, 0, c.width, c.height).data;
        const colors = new Set();
        let opaque = 0;
        let brightBg = 0;
        // Also check center body region (y between 25% and 75%) so we prove SwiftUI view rendered, not just status bar!
        let centerNonWhite = 0;
        const yMin = Math.floor(c.height * 0.25);
        const yMax = Math.floor(c.height * 0.75);
        for (let y = yMin; y < yMax; y += 2) {
          for (let x = 0; x < c.width; x += 2) {
            const idx = (y * c.width + x) * 4;
            if (img[idx+3] > 200 && (img[idx] < 235 || img[idx+1] < 235 || img[idx+2] < 235)) {
              centerNonWhite++;
            }
          }
        }
        for (let i = 0; i < img.length; i += 4 * 80) {
          if (img[i+3] > 200) opaque++;
          if (img[i] > 240 && img[i+1] > 240 && img[i+2] > 240 && img[i+3] > 200) brightBg++;
          colors.add(((img[i]>>3)<<10)|((img[i+1]>>3)<<5)|(img[i+2]>>3));
        }
        return { ok: opaque > 1000 && brightBg > 1000 && centerNonWhite > 200 && colors.size >= 4, w: c.width, h: c.height, opaque, brightBg, centerNonWhite, colors: colors.size };
      })()`);
      assert.equal(iosCanvasCheck.ok, true, `iOS canvas blank/transparent/missing body: ${JSON.stringify(iosCanvasCheck)}`);
      shots.nativeSplit = await cdp.screenshot('03-native-split-android-ios.png');

      // Open Zero-Install curl Launcher modal & inspect dynamic origin commands + Docker tab
      await cdp.evalJs('document.getElementById("open-curl-modal-btn").click()');
      await cdp.waitFor('!document.getElementById("curl-modal-backdrop").hidden', { label: 'curl modal open' });
      await new Promise((r) => setTimeout(r, 250));
      const modalTextInstant = await cdp.evalJs('document.getElementById("curl-command-list").textContent');
      assert.ok(modalTextInstant.includes(`${nativeSrv.baseUrl}/run.sh`), `Expected origin ${nativeSrv.baseUrl}/run.sh in curl modal`);

      await cdp.evalJs('document.querySelector("[data-curl-tab=\\"docker\\"]").click()');
      await new Promise((r) => setTimeout(r, 200));
      const modalTextDocker = await cdp.evalJs('document.getElementById("curl-command-list").textContent');
      assert.ok(modalTextDocker.includes('docker run') && modalTextDocker.includes(`${nativeSrv.baseUrl}/run.sh`), 'Expected Docker curl command with origin');
      shots.curlModal = await cdp.screenshot('04-native-curl-modal.png');

      await cdp.evalJs('document.getElementById("curl-modal-close").click()');

      assert.equal(pageExceptions.length, 0, `Uncaught page errors in Native mode: ${pageExceptions.join('; ')}`);
      assert.equal(consoleErrors.length, 0, `Console errors in Native mode: ${consoleErrors.join('; ')}`);
      assert.equal(httpFailures.length, 0, `HTTP >=400 errors in Native mode: ${httpFailures.join('; ')}`);

      console.log(
        `[visual-ui] NATIVE MODE PASS: badge="${badgeText}", androidCanvas=${JSON.stringify(androidCanvasCheck)}, iosCanvas=${JSON.stringify(iosCanvasCheck)}`
      );
    } finally {
      await stopProcess(nativeSrv.child);
    }

    // =========================================================================
    // SCENARIO B: STATIC BROWSER-ONLY MODE (ZERO BACKEND)
    // =========================================================================
    ignoreApi404 = true;
    const staticSrv = await startPureStaticServer();
    try {
      await cdp.send('Page.navigate', { url: `${staticSrv.baseUrl}/` });
      await cdp.waitFor('Boolean(window.__MBL__ && window.__MBL__.getState().mode === "browser" && window.__MBL__.getState().demoCount >= 2)', {
        label: 'Static Browser Mode detected',
      });
      await new Promise((r) => setTimeout(r, 300));

      const bannerVisible = await cdp.evalJs('!document.getElementById("browser-mode-banner").hidden');
      assert.equal(bannerVisible, true, 'Expected Browser Mode banner visible in static mode');

      // Launch Android demo in pure client-side Browser Mode
      await cdp.evalJs(`(() => {
        const btn = document.querySelector('[data-testid="demo-android-dashboard"]')
          || [...document.querySelectorAll('#demo-shelf button')].find(b => /android-dashboard|Android Dashboard/i.test(b.dataset?.demoId || b.textContent || ''));
        if (!btn) throw new Error('Android demo button not found in static mode');
        btn.click();
      })()`);
      await cdp.waitFor('Boolean(window.__MBL__.getState().sessions.android.running)', {
        label: 'Android static browser engine running',
        timeoutMs: 30000,
      });

      // Switch to Split View and launch iOS demo in pure client-side Browser Mode
      await cdp.evalJs('document.querySelector("[data-testid=\\"view-split\\"]").click()');
      await new Promise((r) => setTimeout(r, 200));
      await cdp.evalJs(`(() => {
        const btn = document.querySelector('[data-testid="demo-ios-counter"]')
          || [...document.querySelectorAll('#demo-shelf button')].find(b => /ios-counter|SwiftUI Counter/i.test(b.dataset?.demoId || b.textContent || ''));
        if (!btn) throw new Error('iOS demo button not found in static mode');
        btn.click();
      })()`);
      await cdp.waitFor('Boolean(window.__MBL__.getState().sessions.ios.running && window.__MBL__.getState().sessions.ios.frameCount >= 1)', {
        label: 'iOS static browser engine running with frame',
        timeoutMs: 45000,
      });
      await new Promise((r) => setTimeout(r, 800));

      const iosStaticCanvasCheck = await cdp.evalJs(`(() => {
        const canvases = [...document.querySelectorAll('#slot-ios canvas')];
        const c = canvases.find(el => el.width > 0 && el.height > 0 && getComputedStyle(el).display !== 'none') || canvases[0];
        if (!c || c.width === 0 || c.height === 0) return { ok: false, reason: 'no canvas' };
        const ctx = c.getContext('2d');
        const img = ctx.getImageData(0, 0, c.width, c.height).data;
        let opaque = 0;
        let centerNonWhite = 0;
        const yMin = Math.floor(c.height * 0.25);
        const yMax = Math.floor(c.height * 0.75);
        for (let y = yMin; y < yMax; y += 4) {
          for (let x = 0; x < c.width; x += 4) {
            const idx = (y * c.width + x) * 4;
            if (img[idx+3] > 200) opaque++;
            if (img[idx+3] > 200 && (img[idx] < 235 || img[idx+1] < 235 || img[idx+2] < 235)) centerNonWhite++;
          }
        }
        return { ok: opaque > 500 && centerNonWhite > 100, w: c.width, h: c.height, opaque, centerNonWhite };
      })()`);
      assert.equal(iosStaticCanvasCheck.ok, true, `iOS Static Browser Mode canvas missing body content: ${JSON.stringify(iosStaticCanvasCheck)}`);

      shots.staticBrowserMode = await cdp.screenshot('05-static-browser-mode.png');

      assert.equal(pageExceptions.length, 0, `Uncaught page errors in Static mode: ${pageExceptions.join('; ')}`);
      assert.equal(consoleErrors.length, 0, `Console errors in Static mode: ${consoleErrors.join('; ')}`);
      assert.equal(httpFailures.length, 0, `HTTP >=400 errors in Static mode: ${httpFailures.join('; ')}`);

      const finalState = await cdp.evalJs('window.__MBL__.getState()');
      console.log(
        `[visual-ui] STATIC BROWSER MODE PASS: mode=${finalState.mode}, ` +
          `android.running=${finalState.sessions.android.running}, ios.running=${finalState.sessions.ios.running} (frames=${finalState.sessions.ios.frameCount})`
      );
    } finally {
      await new Promise((r) => staticSrv.server.close(r));
    }

    console.log('[visual-ui] Screenshots saved:', JSON.stringify(shots, null, 2));
  } finally {
    await cdp.close();
  }
}

run().catch((err) => {
  console.error('[visual-ui] FAILED:', err);
  process.exit(1);
});
