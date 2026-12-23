import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { getEnvironmentInfo, resolveProjectRoot } from './env.mjs';
import { EngineRegistry } from './engine-loader.mjs';
import { frameToPngBuffer } from './png.mjs';
import { SessionManager } from './session-manager.mjs';
import { attachWebSocketServer } from './ws.mjs';

const MAX_UPLOAD_BYTES = 512 * 1024 * 1024; // 512MB max APK/IPA upload

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.sh': 'text/x-shellscript; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.gz': 'application/gzip',
  '.zst': 'application/zstd',
  '.tar': 'application/x-tar',
  '.zip': 'application/zip',
  '.apk': 'application/vnd.android.package-archive',
  '.ipa': 'application/octet-stream',
  '.dex': 'application/octet-stream',
  '.bin': 'application/octet-stream',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
};

function getMimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_TYPES[ext] || 'application/octet-stream';
}

function setCommonHeaders(req, res, { isCrossOriginIsolated = false } = {}) {
  const origin = req.headers.origin;
  res.setHeader('Access-Control-Allow-Origin', origin || '*');
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, X-Filename, X-Platform, X-Width, X-Height, X-Scale, Authorization'
  );
  res.setHeader(
    'Access-Control-Expose-Headers',
    'X-Frame-Width, X-Frame-Height, X-Frame-Seq, X-Frame-Format, X-Frame-Render-Ms'
  );
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  if (isCrossOriginIsolated) {
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
  }
}

function sendJson(req, res, statusCode, data) {
  const body = Buffer.from(JSON.stringify(data), 'utf8');
  setCommonHeaders(req, res);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-cache',
  });
  res.end(body);
}

function readBodyBuffer(req, maxBytes = MAX_UPLOAD_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error(`Request payload exceeds limit (${Math.round(maxBytes / 1048576)}MB)`));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks, total)));
    req.on('error', reject);
  });
}

/**
 * Zero-dependency binary-safe multipart/form-data parser.
 */
function parseMultipartFormData(bodyBuf, contentType) {
  const match = String(contentType || '').match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  if (!match) {
    throw new Error('Missing multipart boundary in Content-Type');
  }
  const boundary = match[1] || match[2];
  const delimiter = Buffer.from(`--${boundary}`);
  const headerSep = Buffer.from('\r\n\r\n');

  const fields = {};
  let file = null;

  let pos = bodyBuf.indexOf(delimiter);
  while (pos !== -1) {
    pos += delimiter.length;
    // End boundary "--"
    if (bodyBuf[pos] === 0x2d && bodyBuf[pos + 1] === 0x2d) break;
    if (bodyBuf[pos] === 0x0d && bodyBuf[pos + 1] === 0x0a) pos += 2;

    const nextBoundary = bodyBuf.indexOf(delimiter, pos);
    if (nextBoundary === -1) break;

    const part = bodyBuf.subarray(pos, nextBoundary >= 2 ? nextBoundary - 2 : nextBoundary);
    const sepIdx = part.indexOf(headerSep);
    if (sepIdx !== -1) {
      const headerStr = part.subarray(0, sepIdx).toString('utf8');
      const content = part.subarray(sepIdx + 4);
      const dispMatch = headerStr.match(/content-disposition:\s*form-data;([^\r\n]+)/i);
      if (dispMatch) {
        const params = dispMatch[1];
        const nameMatch = params.match(/\bname="([^"]+)"/i);
        const fileNameMatch = params.match(/\bfilename="([^"]*)"/i);
        const name = nameMatch ? nameMatch[1] : '';
        if (fileNameMatch) {
          if (!file || name === 'file' || name === 'app') {
            file = {
              fieldName: name,
              fileName: path.basename(fileNameMatch[1]),
              bytes: Buffer.from(content),
            };
          }
        } else if (name) {
          fields[name] = content.toString('utf8');
        }
      }
    }

    pos = nextBoundary;
  }

  return { fields, file };
}

function safeJoin(rootDir, relPath) {
  const decoded = decodeURIComponent(relPath.replace(/^\/+/, ''));
  const resolved = path.resolve(rootDir, decoded);
  const normalizedRoot = path.resolve(rootDir);
  if (resolved !== normalizedRoot && !resolved.startsWith(normalizedRoot + path.sep)) {
    return null;
  }
  return resolved;
}

function serveFile(req, res, filePath, { cacheControl = 'no-cache', isCrossOriginIsolated = true } = {}) {
  let stat;
  try {
    stat = fs.statSync(filePath);
    if (stat.isDirectory()) {
      const indexFile = path.join(filePath, 'index.html');
      if (fs.existsSync(indexFile)) {
        filePath = indexFile;
        stat = fs.statSync(filePath);
      } else {
        return false;
      }
    }
  } catch {
    return false;
  }

  setCommonHeaders(req, res, { isCrossOriginIsolated });
  const mime = getMimeType(filePath);
  const headers = {
    'Content-Type': mime,
    'Content-Length': stat.size,
    'Cache-Control': cacheControl,
    'Last-Modified': stat.mtime.toUTCString(),
  };

  if (req.method === 'HEAD') {
    res.writeHead(200, headers);
    res.end();
    return true;
  }

  res.writeHead(200, headers);
  const stream = fs.createReadStream(filePath);
  stream.on('error', () => {
    if (!res.headersSent) res.writeHead(500);
    res.end();
  });
  stream.pipe(res);
  return true;
}

function computeOrigin(req, defaultHost, defaultPort) {
  const protoHeader = req.headers['x-forwarded-proto'];
  const proto = protoHeader
    ? String(protoHeader).split(',')[0].trim()
    : req.socket?.encrypted
      ? 'https'
      : 'http';
  const hostHeader = req.headers['x-forwarded-host'] || req.headers.host;
  const host = hostHeader ? String(hostHeader).split(',')[0].trim() : `${defaultHost}:${defaultPort}`;
  return `${proto}://${host}`;
}

export async function createNativeServer({
  projectRoot = resolveProjectRoot(),
  host = '127.0.0.1',
  port = 8787,
  useWorkers = true,
} = {}) {
  const registry = new EngineRegistry(projectRoot);
  await registry.loadAll();

  const sessions = new SessionManager(registry, { useWorkers });

  const webDir = path.join(projectRoot, 'web');
  const bundleDir = path.join(webDir, 'bundle');
  const pkgJsonPath = path.join(projectRoot, 'package.json');
  let version = '1.0.0';
  try {
    version = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')).version || version;
  } catch {
    // ignore
  }

  const server = http.createServer(async (req, res) => {
    try {
      if (req.method === 'OPTIONS') {
        setCommonHeaders(req, res);
        res.writeHead(204);
        res.end();
        return;
      }

      const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || `${host}:${port}`}`);
      const pathname = parsedUrl.pathname;

      // 1. Dynamic zero-install curl script with injected origin URL
      if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/run.sh') {
        const runShPath = path.join(webDir, 'run.sh');
        if (!fs.existsSync(runShPath)) {
          sendJson(req, res, 404, { ok: false, error: 'web/run.sh not found' });
          return;
        }
        const origin = computeOrigin(req, host, server.address()?.port || port);
        const script = fs.readFileSync(runShPath, 'utf8').replaceAll('__MBL_BASE_URL__', origin);
        const buf = Buffer.from(script, 'utf8');
        setCommonHeaders(req, res);
        res.writeHead(200, {
          'Content-Type': 'text/x-shellscript; charset=utf-8',
          'Content-Length': buf.length,
          'Cache-Control': 'no-cache',
        });
        if (req.method === 'HEAD') res.end();
        else res.end(buf);
        return;
      }

      // 2. Distribution bundle downloads (/bundle/manifest.json, /bundle/*.tar.gz, /bundle/*.tar.zst)
      if ((req.method === 'GET' || req.method === 'HEAD') && pathname.startsWith('/bundle/')) {
        const target = safeJoin(bundleDir, pathname.slice('/bundle/'.length));
        if (!target || !fs.existsSync(target)) {
          sendJson(req, res, 404, {
            ok: false,
            error: 'Bundle artifact not found. Run `node scripts/build-bundle.mjs` to build web/bundle/.',
          });
          return;
        }
        const cache = pathname.endsWith('manifest.json') ? 'no-cache' : 'public, max-age=300';
        serveFile(req, res, target, { cacheControl: cache, isCrossOriginIsolated: false });
        return;
      }

      // 3. Health API
      if (req.method === 'GET' && pathname === '/api/health') {
        // Refresh missing engines lazily so engines built after server boot appear immediately
        if (!registry.getEngine('android')?.available || !registry.getEngine('ios')?.available) {
          await registry.loadAll();
        }
        const env = getEnvironmentInfo();
        sendJson(req, res, 200, {
          ok: true,
          mode: 'native',
          version,
          ...env,
          activeSessions: sessions.sessions.size,
          engines: registry.getStatuses(),
        });
        return;
      }

      // 4. Demos API (+ static-friendly /demos/manifest.json)
      if (req.method === 'GET' && (pathname === '/api/demos' || pathname === '/demos/manifest.json')) {
        if (!registry.getEngine('android')?.available || !registry.getEngine('ios')?.available) {
          await registry.loadAll();
        }
        sendJson(req, res, 200, {
          ok: true,
          demos: registry.listDemos(),
        });
        return;
      }

      // 5. Sessions collection: GET /api/sessions, POST /api/sessions
      if (pathname === '/api/sessions') {
        if (req.method === 'GET') {
          const list = await sessions.listSummaries();
          sendJson(req, res, 200, { ok: true, sessions: list });
          return;
        }

        if (req.method === 'POST') {
          const contentType = String(req.headers['content-type'] || '').toLowerCase();
          const bodyBuf = await readBodyBuffer(req);

          let sessionOpts = {
            width: Number(parsedUrl.searchParams.get('width') || req.headers['x-width'] || 390),
            height: Number(parsedUrl.searchParams.get('height') || req.headers['x-height'] || 844),
            scale: Number(parsedUrl.searchParams.get('scale') || req.headers['x-scale'] || 2),
            platformHint: parsedUrl.searchParams.get('platform') || req.headers['x-platform'] || undefined,
            demoId: parsedUrl.searchParams.get('demoId') || undefined,
            fileName: parsedUrl.searchParams.get('filename') || undefined,
          };

          if (contentType.includes('application/json')) {
            const payload = bodyBuf.length > 0 ? JSON.parse(bodyBuf.toString('utf8')) : {};
            sessionOpts = {
              ...sessionOpts,
              demoId: payload.demoId || payload.demo || sessionOpts.demoId,
              inputPath: payload.inputPath || payload.appPath,
              fileName: payload.fileName || payload.filename || sessionOpts.fileName,
              platformHint: payload.platform || sessionOpts.platformHint,
              width: Number(payload.width || sessionOpts.width),
              height: Number(payload.height || sessionOpts.height),
              scale: Number(payload.scale || sessionOpts.scale),
              headless: payload.headless ?? true,
              bytes: payload.bytesBase64 ? Buffer.from(payload.bytesBase64, 'base64') : undefined,
            };
          } else if (contentType.includes('multipart/form-data')) {
            const { fields, file } = parseMultipartFormData(bodyBuf, req.headers['content-type']);
            sessionOpts = {
              ...sessionOpts,
              demoId: fields.demoId || fields.demo || sessionOpts.demoId,
              platformHint: fields.platform || sessionOpts.platformHint,
              width: Number(fields.width || sessionOpts.width),
              height: Number(fields.height || sessionOpts.height),
              scale: Number(fields.scale || sessionOpts.scale),
              fileName: file?.fileName || fields.fileName || sessionOpts.fileName,
              bytes: file?.bytes,
            };
          } else {
            // Raw binary upload (application/octet-stream or unspecified)
            const rawHeaderName = req.headers['x-filename'];
            let decodedName = sessionOpts.fileName;
            if (rawHeaderName) {
              try {
                decodedName = decodeURIComponent(String(rawHeaderName));
              } catch {
                decodedName = String(rawHeaderName);
              }
            }
            sessionOpts.fileName = decodedName;
            sessionOpts.bytes = bodyBuf;
          }

          const session = await sessions.createSession(sessionOpts);
          sendJson(req, res, 201, {
            ok: true,
            ...session.toSummary(),
          });
          return;
        }
      }

      // 6. Single session routes: /api/sessions/:id, /frame, /input
      const sessionMatch = pathname.match(/^\/api\/sessions\/([^/]+)(?:\/(frame|input))?$/);
      if (sessionMatch) {
        const sessionId = decodeURIComponent(sessionMatch[1]);
        const action = sessionMatch[2] || null;
        const session = sessions.get(sessionId);

        if (!session) {
          sendJson(req, res, 404, { ok: false, error: `Session "${sessionId}" not found` });
          return;
        }

        if (!action && req.method === 'GET') {
          const stats = await session.getStats();
          sendJson(req, res, 200, { ok: true, session: { ...session.toSummary(), stats } });
          return;
        }

        if (!action && req.method === 'DELETE') {
          await sessions.delete(sessionId);
          sendJson(req, res, 200, { ok: true, sessionId });
          return;
        }

        if (action === 'frame' && req.method === 'GET') {
          const cachedOnly = parsedUrl.searchParams.get('cached') === '1';
          const frame = cachedOnly && session.latestFrame ? session.latestFrame : await session.pullFrame();
          if (!frame) {
            sendJson(req, res, 503, { ok: false, error: 'No frame available yet' });
            return;
          }

          const requestedFormat = (parsedUrl.searchParams.get('format') || '').toLowerCase();
          setCommonHeaders(req, res);
          res.setHeader('X-Frame-Width', String(frame.width));
          res.setHeader('X-Frame-Height', String(frame.height));
          res.setHeader('X-Frame-Seq', String(frame.seq));
          res.setHeader('X-Frame-Render-Ms', String(frame.renderMs));
          res.setHeader('Cache-Control', 'no-store');

          if (requestedFormat === 'json') {
            res.setHeader('X-Frame-Format', frame.format);
            const isText = frame.format === 'svg' || frame.format === 'html';
            const dataPayload = isText
              ? typeof frame.data === 'string'
                ? frame.data
                : Buffer.from(frame.data).toString('utf8')
              : Buffer.from(frame.data).toString('base64');
            sendJson(req, res, 200, {
              ok: true,
              width: frame.width,
              height: frame.height,
              seq: frame.seq,
              format: frame.format,
              renderMs: frame.renderMs,
              timestampMs: frame.timestampMs,
              ...(isText ? { text: dataPayload } : { dataBase64: dataPayload }),
            });
            return;
          }

          if (requestedFormat === 'png') {
            const pngBuf = frameToPngBuffer(frame, { platform: session.platform, appName: session.appName });
            res.setHeader('X-Frame-Format', 'png');
            res.writeHead(200, {
              'Content-Type': 'image/png',
              'Content-Length': pngBuf.length,
            });
            res.end(pngBuf);
            return;
          }

          // Native / raw format
          res.setHeader('X-Frame-Format', frame.format);
          const contentType =
            frame.format === 'png'
              ? 'image/png'
              : frame.format === 'svg'
                ? 'image/svg+xml; charset=utf-8'
                : frame.format === 'html'
                  ? 'text/html; charset=utf-8'
                  : 'application/octet-stream';
          const outBuf = typeof frame.data === 'string' ? Buffer.from(frame.data, 'utf8') : Buffer.from(frame.data);
          res.writeHead(200, {
            'Content-Type': contentType,
            'Content-Length': outBuf.length,
          });
          res.end(outBuf);
          return;
        }

        if (action === 'input' && req.method === 'POST') {
          const bodyBuf = await readBodyBuffer(req, 1024 * 1024);
          const event = bodyBuf.length > 0 ? JSON.parse(bodyBuf.toString('utf8')) : {};
          const result = await session.sendInput(event);
          sendJson(req, res, 200, { ok: true, result: result ?? null });
          return;
        }
      }

      // 7. Static mount: /demos/<platform>/<filename>
      const demoRoute = pathname.match(/^\/demos\/(android|ios)\/(.+)$/);
      if ((req.method === 'GET' || req.method === 'HEAD') && demoRoute) {
        const [, platform, rel] = demoRoute;
        const demosRoot = path.join(projectRoot, 'engines', platform, 'demos');
        const target = safeJoin(demosRoot, rel);
        if (target && serveFile(req, res, target, { cacheControl: 'public, max-age=300', isCrossOriginIsolated: true })) {
          return;
        }
        sendJson(req, res, 404, { ok: false, error: 'Demo file not found' });
        return;
      }

      // 8. Static mount: /engines/<platform>/* (checks engines/<p>/web/* first, then engines/<p>/* for web-adapter.mjs & sibling assets)
      const engineRoute = pathname.match(/^\/engines\/(android|ios)\/(.*)$/);
      if ((req.method === 'GET' || req.method === 'HEAD') && engineRoute) {
        const [, platform, rel] = engineRoute;
        const engineWebRoot = path.join(projectRoot, 'engines', platform, 'web');
        const engineRoot = path.join(projectRoot, 'engines', platform);
        const relPath = rel || 'index.html';

        const inWeb = safeJoin(engineWebRoot, relPath);
        if (inWeb && serveFile(req, res, inWeb, { cacheControl: 'no-cache', isCrossOriginIsolated: true })) {
          return;
        }
        const inEngine = safeJoin(engineRoot, relPath);
        if (inEngine && serveFile(req, res, inEngine, { cacheControl: 'no-cache', isCrossOriginIsolated: true })) {
          return;
        }
        sendJson(req, res, 404, { ok: false, error: `Engine asset not found: ${pathname}` });
        return;
      }

      // 9. Static mount: / -> web/
      if (req.method === 'GET' || req.method === 'HEAD') {
        const rel = pathname === '/' ? 'index.html' : pathname.slice(1);
        const target = safeJoin(webDir, rel);
        if (target && serveFile(req, res, target, { cacheControl: 'no-cache', isCrossOriginIsolated: true })) {
          return;
        }

        // Clean built-in fallback page if web/index.html is not yet present
        if (pathname === '/' || pathname === '/index.html') {
          const origin = computeOrigin(req, host, server.address()?.port || port);
          const html = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Mobile Browser Lab — Native Runtime</title></head>
<body style="font-family:system-ui,sans-serif;background:#0b1020;color:#e2e8f0;padding:2rem">
  <h1>Mobile Browser Lab — Native Host Server</h1>
  <p>Native API is live at <code>${origin}/api/health</code>.</p>
  <pre>curl -fsSL ${origin}/run.sh | sh</pre>
</body>
</html>`;
          setCommonHeaders(req, res, { isCrossOriginIsolated: true });
          const buf = Buffer.from(html, 'utf8');
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': buf.length });
          res.end(buf);
          return;
        }
      }

      sendJson(req, res, 404, { ok: false, error: `Not found: ${req.method} ${pathname}` });
    } catch (err) {
      if (!res.headersSent) {
        const status = /not found/i.test(err?.message || '') ? 404 : /limit/i.test(err?.message || '') ? 413 : 400;
        sendJson(req, res, status, { ok: false, error: err?.message || String(err) });
      } else {
        res.end();
      }
    }
  });

  // Attach zero-dependency RFC 6455 binary WebSocket server at /ws/session/:id
  attachWebSocketServer(server, {
    match: (url) => {
      const m = url.pathname.match(/^\/ws\/session\/([^/]+)$/);
      return m ? { sessionId: decodeURIComponent(m[1]) } : null;
    },
    onConnection: (ws, _req, url, { sessionId }) => {
      const session = sessions.get(sessionId);
      if (!session) {
        ws.sendJson({ type: 'error', message: `Session "${sessionId}" not found` });
        ws.close(1008, 'Session not found');
        return;
      }
      const compressParam = url.searchParams.get('compress');
      const compress = compressParam !== '0' && compressParam !== 'false';
      session.attachClient(ws, { compress });
    },
  });

  async function listen() {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        resolve();
      });
    });
    const addr = server.address();
    return {
      host: addr.address,
      port: addr.port,
      url: `http://${addr.address === '0.0.0.0' || addr.address === '::' ? '127.0.0.1' : addr.address}:${addr.port}`,
    };
  }

  async function close() {
    await sessions.stopAll();
    await new Promise((resolve) => server.close(() => resolve()));
  }

  return { server, registry, sessions, listen, close };
}
