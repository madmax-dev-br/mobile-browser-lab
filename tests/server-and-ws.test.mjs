import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');
const CLI_PATH = path.join(PROJECT_ROOT, 'runtime/cli.mjs');

const MBLF_MAGIC = 0x4d424c46;
const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function startCliServer(extraArgs = []) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, '--port', '0', '--no-open', ...extraArgs], {
      cwd: PROJECT_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`Server startup timeout. stdout=${stdout} stderr=${stderr}`));
    }, 15000);

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
      const m = stdout.match(/URL:\s+(http:\/\/[^\s]+)/);
      if (m) {
        clearTimeout(timer);
        resolve({ child, baseUrl: m[1].replace(/\/$/, ''), stdout, stderr });
      }
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Server exited early with code ${code}. stderr=${stderr}`));
    });
  });
}

async function stopCliServer(child) {
  if (!child || child.exitCode !== null) return;
  await new Promise((resolve) => {
    const t = setTimeout(() => {
      child.kill('SIGKILL');
      resolve();
    }, 5000);
    child.once('exit', () => {
      clearTimeout(t);
      resolve();
    });
    child.kill('SIGTERM');
  });
}

function parseMblfFrame(buf) {
  assert.ok(buf.byteLength >= 16, `MBLF frame too short: ${buf.byteLength}`);
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const magic = dv.getUint32(0, false);
  assert.equal(magic, MBLF_MAGIC, `Expected MBLF magic 0x4d424c46, got 0x${magic.toString(16)}`);
  const seq = dv.getUint32(4, false);
  const width = dv.getUint16(8, false);
  const height = dv.getUint16(10, false);
  const format = dv.getUint8(12);
  const flags = dv.getUint8(13);
  const payload = Buffer.from(buf.buffer, buf.byteOffset + 16, buf.byteLength - 16);

  let rgba = null;
  if (format === 0) {
    rgba = payload;
  } else if (format === 4) {
    rgba = zlib.inflateSync(payload);
  }
  if (rgba) {
    assert.equal(rgba.byteLength, width * height * 4, `Decoded RGBA length mismatch for ${width}x${height}`);
  }
  return { magic, seq, width, height, format, flags, payloadBytes: payload.byteLength, rgba };
}

function connectWsAndVerifyFrames(wsUrl, inputEvent) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    ws.binaryType = 'arraybuffer';
    const binaryFrames = [];
    const jsonMessages = [];
    let sentInput = false;

    const timer = setTimeout(() => {
      ws.close();
      reject(new Error(`WS timed out (${wsUrl}): frames=${binaryFrames.length}, json=${jsonMessages.length}`));
    }, 15000);

    ws.addEventListener('error', (err) => {
      clearTimeout(timer);
      reject(new Error(`WS error: ${err?.message || 'unknown'}`));
    });

    ws.addEventListener('message', (ev) => {
      if (typeof ev.data === 'string') {
        try {
          jsonMessages.push(JSON.parse(ev.data));
        } catch {
          jsonMessages.push({ raw: ev.data });
        }
        return;
      }
      const parsed = parseMblfFrame(new Uint8Array(ev.data));
      binaryFrames.push(parsed);

      if (!sentInput) {
        sentInput = true;
        ws.send(JSON.stringify(inputEvent));
        setTimeout(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'requestFrame' }));
          }
        }, 250);
      } else if (binaryFrames.length >= 2) {
        clearTimeout(timer);
        ws.close();
        resolve({ binaryFrames, jsonMessages });
      }
    });
  });
}

test('Native HTTP server + REST API + /run.sh origin injection + binary MBLF WS streaming (Android & iOS)', async () => {
  const srv = await startCliServer();
  const baseUrl = srv.baseUrl;
  const wsBase = baseUrl.replace(/^http/, 'ws');

  try {
    // 1. GET /api/health
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.headers.get('cross-origin-resource-policy'), 'cross-origin');
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.mode, 'native');
    assert.equal(health.engines.android.available, true);
    assert.equal(health.engines.ios.available, true);
    assert.ok(health.cpus >= 1 && health.memoryMB > 0);

    // 2. GET /api/demos + /demos/manifest.json
    const demosRes = await fetch(`${baseUrl}/api/demos`);
    assert.equal(demosRes.status, 200);
    const { demos } = await demosRes.json();
    assert.ok(Array.isArray(demos) && demos.length >= 2);
    const androidDemo = demos.find((d) => d.platform === 'android');
    const iosDemo = demos.find((d) => d.platform === 'ios');
    assert.ok(androidDemo, 'Missing Android demo in /api/demos');
    assert.ok(iosDemo, 'Missing iOS demo in /api/demos');

    // 3. GET /run.sh dynamic origin rewriting
    const runShRes = await fetch(`${baseUrl}/run.sh`);
    assert.equal(runShRes.status, 200);
    const runShText = await runShRes.text();
    assert.ok(runShText.startsWith('#!/bin/sh'), 'run.sh must start with #!/bin/sh');
    assert.ok(
      runShText.includes(`MBL_DEFAULT_BASE_URL="${baseUrl}"`),
      `run.sh origin rewrite failed; expected MBL_DEFAULT_BASE_URL="${baseUrl}"`
    );
    assert.equal(runShText.includes('__MBL_BASE_URL__'), false, 'Placeholder __MBL_BASE_URL__ must be replaced');

    // 4. Static headers check (COOP/COEP for SharedArrayBuffer)
    const indexRes = await fetch(`${baseUrl}/`);
    assert.equal(indexRes.status, 200);
    assert.equal(indexRes.headers.get('cross-origin-opener-policy'), 'same-origin');
    assert.equal(indexRes.headers.get('cross-origin-embedder-policy'), 'require-corp');

    // 5. Android session via JSON demoId + PNG endpoint + WS MBLF binary frame + input
    const andCreate = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ demoId: androidDemo.demoId, width: 390, height: 844 }),
    });
    assert.equal(andCreate.status, 201);
    const andSess = await andCreate.json();
    assert.equal(andSess.ok, true);
    assert.equal(andSess.platform, 'android');
    assert.ok(andSess.sessionId && andSess.wsUrl);

    const andPngRes = await fetch(`${baseUrl}/api/sessions/${andSess.sessionId}/frame?format=png`);
    assert.equal(andPngRes.status, 200);
    assert.equal(andPngRes.headers.get('content-type'), 'image/png');
    const andPng = Buffer.from(await andPngRes.arrayBuffer());
    assert.deepEqual([...andPng.subarray(0, 8)], PNG_SIG);
    assert.ok(andPng.byteLength > 2000);

    const andWs = await connectWsAndVerifyFrames(`${wsBase}${andSess.wsUrl}`, {
      type: 'scroll',
      x: 195,
      y: 450,
      dx: 0,
      dy: 180,
    });
    assert.ok(andWs.binaryFrames.length >= 2, 'Expected >=2 MBLF binary frames from Android WS');
    assert.equal(andWs.binaryFrames[0].width, 390);
    assert.equal(andWs.binaryFrames[0].height, 844);

    // HTTP input endpoint check
    const andInputRes = await fetch(`${baseUrl}/api/sessions/${andSess.sessionId}/input`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'tap', x: 195, y: 260 }),
    });
    assert.equal(andInputRes.status, 200);

    // 6. iOS session via JSON demoId + PNG endpoint + WS MBLF binary frame + input
    const iosCreate = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ demoId: iosDemo.demoId, width: 390, height: 844 }),
    });
    assert.equal(iosCreate.status, 201);
    const iosSess = await iosCreate.json();
    assert.equal(iosSess.ok, true);
    assert.equal(iosSess.platform, 'ios');
    assert.ok(iosSess.sessionId && iosSess.wsUrl);

    const iosPngRes = await fetch(`${baseUrl}/api/sessions/${iosSess.sessionId}/frame?format=png`);
    assert.equal(iosPngRes.status, 200);
    const iosPng = Buffer.from(await iosPngRes.arrayBuffer());
    assert.deepEqual([...iosPng.subarray(0, 8)], PNG_SIG);
    assert.ok(iosPng.byteLength > 2000);

    const iosWs = await connectWsAndVerifyFrames(`${wsBase}${iosSess.wsUrl}`, {
      type: 'tap',
      x: 245,
      y: 440,
    });
    assert.ok(iosWs.binaryFrames.length >= 2, 'Expected >=2 MBLF binary frames from iOS WS');
    assert.equal(iosWs.binaryFrames[0].width, 390);
    assert.equal(iosWs.binaryFrames[0].height, 844);

    // 7. Raw binary upload auto-detection (Android APK + iOS IPA)
    const apkBytes = fs.readFileSync(path.join(PROJECT_ROOT, 'engines/android/demos/xml-navigation.apk'));
    const rawAndRes = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Filename': 'uploaded-nav.zip',
      },
      body: apkBytes,
    });
    assert.equal(rawAndRes.status, 201);
    const rawAnd = await rawAndRes.json();
    assert.equal(rawAnd.platform, 'android', 'Raw binary auto-detect must identify Android APK even with .zip name');

    const ipaBytes = fs.readFileSync(path.join(PROJECT_ROOT, 'engines/ios/demos/03-counter.ipa'));
    const rawIosRes = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Filename': 'uploaded-ios.zip',
      },
      body: ipaBytes,
    });
    assert.equal(rawIosRes.status, 201);
    const rawIos = await rawIosRes.json();
    assert.equal(rawIos.platform, 'ios', 'Raw binary auto-detect must identify iOS IPA even with .zip name');

    // 7b. Abrupt TCP reset on an open WebSocket connection must NOT crash the server
    {
      const u = new URL(baseUrl);
      await new Promise((resolve) => {
        const sock = net.connect(Number(u.port), u.hostname, () => {
          sock.write(
            `GET ${andSess.wsUrl} HTTP/1.1\r\n` +
              `Host: ${u.host}\r\n` +
              `Upgrade: websocket\r\n` +
              `Connection: Upgrade\r\n` +
              `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n` +
              `Sec-WebSocket-Version: 13\r\n\r\n`
          );
        });
        sock.once('data', () => {
          sock.resetAndDestroy();
          setTimeout(resolve, 150);
        });
        sock.on('error', () => resolve());
      });
      const postResetHealth = await fetch(`${baseUrl}/api/health`);
      assert.equal(postResetHealth.status, 200, 'Server must stay alive after abrupt WS TCP reset');
    }

    // 8. List & delete sessions cleanly
    const listRes = await fetch(`${baseUrl}/api/sessions`);
    const listJson = await listRes.json();
    assert.ok(listJson.sessions.length >= 4);

    for (const id of [andSess.sessionId, iosSess.sessionId, rawAnd.sessionId, rawIos.sessionId]) {
      const del = await fetch(`${baseUrl}/api/sessions/${id}`, { method: 'DELETE' });
      assert.equal(del.status, 200);
    }

    console.log(
      `[server-ws-test] Android WS: fmt=${andWs.binaryFrames[0].format} (${andWs.binaryFrames[0].payloadBytes}B wire), ` +
        `iOS WS: fmt=${iosWs.binaryFrames[0].format} (${iosWs.binaryFrames[0].payloadBytes}B wire), ` +
        `PNGs: android=${andPng.byteLength}B ios=${iosPng.byteLength}B`
    );
  } finally {
    await stopCliServer(srv.child);
  }
});

test('Headless CLI --app ... --headless --screenshot ... --json works for BOTH Android and iOS', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbl-cli-test-'));
  try {
    const cases = [
      {
        platform: 'android',
        app: path.join(PROJECT_ROOT, 'engines/android/demos/xml-dashboard.apk'),
        out: path.join(tmpDir, 'android.png'),
      },
      {
        platform: 'ios',
        app: path.join(PROJECT_ROOT, 'engines/ios/demos/03-counter.ipa'),
        out: path.join(tmpDir, 'ios.png'),
      },
    ];

    for (const c of cases) {
      const res = spawnSync(
        process.execPath,
        [CLI_PATH, '--app', c.app, '--headless', '--screenshot', c.out, '--json'],
        { cwd: PROJECT_ROOT, encoding: 'utf8', timeout: 60000 }
      );
      assert.equal(res.status, 0, `CLI headless failed for ${c.platform}: stderr=${res.stderr}`);
      const parsed = JSON.parse(res.stdout);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.results.length, 1);
      assert.equal(parsed.results[0].platform, c.platform);
      assert.ok(parsed.results[0].bootMs > 0);
      assert.ok(fs.existsSync(c.out), `Screenshot missing: ${c.out}`);
      const png = fs.readFileSync(c.out);
      assert.deepEqual([...png.subarray(0, 8)], PNG_SIG);
      assert.ok(png.byteLength > 2000, `Screenshot too small: ${png.byteLength}B`);
      console.log(
        `[cli-headless] ${c.platform}: bootMs=${parsed.results[0].bootMs}ms, ` +
          `avgFrameMs=${parsed.results[0].avgFrameMs}ms, screenshot=${png.byteLength}B`
      );
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
