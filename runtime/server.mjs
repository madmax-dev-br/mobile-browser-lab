import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  defaultAppDataDir,
  defaultTranslationCacheDir,
  getEnvironmentInfo,
  resolveProjectRoot,
} from './env.mjs';
import { EngineRegistry } from './engine-loader.mjs';
import { frameToPngBuffer } from './png.mjs';
import { bundleRelaySource, createEmbeddedRelay } from './relay-bridge.mjs';
import { RuntimeError, SessionManager } from './session-manager.mjs';
import { attachWebSocketServer } from './ws.mjs';

const MAX_UPLOAD_BYTES = 512 * 1024 * 1024; // 512MB max APK/IPA upload

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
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
  '.br': 'application/octet-stream',
  '.zst': 'application/zstd',
  '.tar': 'application/x-tar',
  '.zip': 'application/zip',
  '.apk': 'application/vnd.android.package-archive',
  '.aab': 'application/octet-stream',
  '.ipa': 'application/octet-stream',
  '.dex': 'application/octet-stream',
  '.dylib': 'application/octet-stream',
  '.tcache': 'application/octet-stream',
  '.dat': 'application/octet-stream',
  '.res': 'application/octet-stream',
  '.bin': 'application/octet-stream',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
};

const COMPRESSIBLE_EXTS = new Set(['.dylib', '.js', '.mjs', '.cjs', '.json', '.html', '.css', '.dex', '.svg', '.txt', '.md']);
const MAX_COMPRESSED_CACHE_BYTES = 64 * 1024 * 1024;
const MAX_COMPRESS_FILE_BYTES = 24 * 1024 * 1024;

function getMimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_TYPES[ext] || 'application/octet-stream';
}

function setCommonHeaders(req, res, { isCrossOriginIsolated = false } = {}) {
  const origin = req.headers.origin;
  res.setHeader('Access-Control-Allow-Origin', origin || '*');
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, X-Filename, X-Platform, X-Width, X-Height, X-Scale, X-Config, X-Device, Authorization'
  );
  res.setHeader(
    'Access-Control-Expose-Headers',
    'X-Frame-Width, X-Frame-Height, X-Frame-Seq, X-Frame-Format, X-Frame-Render-Ms'
  );
  if (req.headers['access-control-request-private-network']) {
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
  }
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  if (isCrossOriginIsolated) {
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
  }
}

function sendJson(req, res, statusCode, data, { cacheControl = 'no-cache' } = {}) {
  const body = Buffer.from(JSON.stringify(data), 'utf8');
  setCommonHeaders(req, res);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': cacheControl,
  });
  res.end(body);
}

function readBodyBuffer(req, maxBytes = MAX_UPLOAD_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let exceeded = false;
    req.on('data', (chunk) => {
      if (exceeded) return;
      total += chunk.length;
      if (total > maxBytes) {
        exceeded = true;
        chunks.length = 0;
        req.pause();
        reject(new RuntimeError(413, 'payload-too-large', `Request payload exceeds limit (${Math.round(maxBytes / 1048576)}MB)`));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!exceeded) resolve(Buffer.concat(chunks, total));
    });
    req.on('error', (err) => {
      if (!exceeded) reject(err);
    });
  });
}

async function readJsonBody(req, maxBytes = 4 * 1024 * 1024) {
  const buf = await readBodyBuffer(req, maxBytes);
  if (buf.length === 0) return {};
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    throw new RuntimeError(400, 'invalid-json', 'Request body is not valid JSON');
  }
}

function parseJsonHeader(raw) {
  if (!raw) return null;
  const str = String(raw).trim();
  if (!str) return null;
  try {
    const text = !str.startsWith('{') && /^[A-Za-z0-9_-]+={0,2}$/.test(str)
      ? Buffer.from(str, 'base64url').toString('utf8')
      : str;
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    throw new RuntimeError(400, 'invalid-config-header', 'X-Config header must be valid JSON (or base64url JSON)');
  }
}

/**
 * Zero-dependency binary-safe multipart/form-data parser with RFC 5987 filename* support
 * and safe CRLF boundary stripping.
 */
function parseMultipartFormData(bodyBuf, contentType) {
  const match = String(contentType || '').match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  if (!match) {
    throw new RuntimeError(400, 'bad-multipart', 'Missing multipart boundary in Content-Type');
  }
  const boundary = match[1] || match[2];
  const delimiter = Buffer.from(`--${boundary}`);
  const headerSepCrlf = Buffer.from('\r\n\r\n');
  const headerSepLf = Buffer.from('\n\n');

  const fields = {};
  let file = null;

  let pos = bodyBuf.indexOf(delimiter);
  while (pos !== -1) {
    pos += delimiter.length;
    if (bodyBuf[pos] === 0x2d && bodyBuf[pos + 1] === 0x2d) break;
    if (bodyBuf[pos] === 0x0d && bodyBuf[pos + 1] === 0x0a) pos += 2;
    else if (bodyBuf[pos] === 0x0a) pos += 1;

    const nextBoundary = bodyBuf.indexOf(delimiter, pos);
    if (nextBoundary === -1) break;

    let partEnd = nextBoundary;
    if (partEnd >= pos + 2 && bodyBuf[partEnd - 2] === 0x0d && bodyBuf[partEnd - 1] === 0x0a) {
      partEnd -= 2;
    } else if (partEnd >= pos + 1 && bodyBuf[partEnd - 1] === 0x0a) {
      partEnd -= 1;
    }

    const part = bodyBuf.subarray(pos, partEnd);
    let sepIdx = part.indexOf(headerSepCrlf);
    let sepLen = 4;
    if (sepIdx === -1) {
      sepIdx = part.indexOf(headerSepLf);
      sepLen = 2;
    }

    if (sepIdx !== -1) {
      const headerStr = part.subarray(0, sepIdx).toString('utf8');
      const content = part.subarray(sepIdx + sepLen);
      const dispMatch = headerStr.match(/content-disposition:\s*form-data;([^\r\n]+)/i);
      if (dispMatch) {
        const params = dispMatch[1];
        const nameMatch = params.match(/\bname="([^"]+)"/i);
        const extFileNameMatch = params.match(/\bfilename\*=(?:utf-8''|UTF-8'')([^;\s]+)/i);
        const fileNameMatch = params.match(/\bfilename="([^"]*)"/i);
        const name = nameMatch ? nameMatch[1] : '';
        let decodedFileName = null;
        if (extFileNameMatch) {
          try { decodedFileName = decodeURIComponent(extFileNameMatch[1]); } catch { decodedFileName = extFileNameMatch[1]; }
        } else if (fileNameMatch) {
          decodedFileName = fileNameMatch[1];
        }
        if (decodedFileName !== null) {
          if (!file || name === 'file' || name === 'app' || name === 'apk' || name === 'ipa') {
            file = {
              fieldName: name,
              fileName: path.basename(decodedFileName || 'upload.bin'),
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
  let decoded;
  try {
    decoded = decodeURIComponent(relPath.replace(/^\/+/, ''));
  } catch {
    throw new RuntimeError(400, 'malformed-uri', 'URI malformed');
  }
  const resolved = path.resolve(rootDir, decoded);
  const normalizedRoot = path.resolve(rootDir);
  if (resolved !== normalizedRoot && !resolved.startsWith(normalizedRoot + path.sep)) {
    return null;
  }
  return resolved;
}

function parseRectParam(raw) {
  if (!raw) return null;
  const parts = String(raw).split(',').map((v) => Number(v.trim()));
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) {
    throw new RuntimeError(400, 'invalid-rect', 'rect must be left,top,right,bottom');
  }
  return { left: parts[0], top: parts[1], right: parts[2], bottom: parts[3] };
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
  idleTimeoutMs,
  maxSessionMs,
  appDataDir = defaultAppDataDir(),
  cacheDir = defaultTranslationCacheDir(),
  relayEnabled = true,
  relayPlatform = 'both',
  relayOrigins = [],
} = {}) {
  const registry = new EngineRegistry(projectRoot);
  await registry.loadAll();

  const sessions = new SessionManager(registry, {
    useWorkers,
    ...(idleTimeoutMs !== undefined ? { idleTimeoutMs } : {}),
    ...(maxSessionMs !== undefined ? { maxSessionMs } : {}),
    appDataDir,
    cacheDir,
  });

  const webDir = path.join(projectRoot, 'web');
  const bundleDir = path.join(webDir, 'bundle');
  const pkgJsonPath = path.join(projectRoot, 'package.json');
  let version = '1.0.0';
  try {
    version = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')).version || version;
  } catch {
    // ignore
  }

  // Bounded in-memory LRU cache for on-the-fly gzip/br compressed engine assets (.dylib, .js, .dex, .json)
  const compressedCache = new Map();
  let compressedCacheBytes = 0;

  function getCompressedAsset(filePath, mtimeMs, encoding) {
    const key = `${encoding}:${filePath}`;
    const hit = compressedCache.get(key);
    if (hit && hit.mtimeMs === mtimeMs) {
      compressedCache.delete(key);
      compressedCache.set(key, hit);
      return hit.buf;
    }
    const raw = fs.readFileSync(filePath);
    const buf =
      encoding === 'br'
        ? zlib.brotliCompressSync(raw, {
            params: {
              [zlib.constants.BROTLI_PARAM_QUALITY]: 4,
              [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length,
            },
          })
        : zlib.gzipSync(raw, { level: 5 });

    if (hit) compressedCacheBytes -= hit.buf.length;
    compressedCache.set(key, { mtimeMs, buf });
    compressedCacheBytes += buf.length;

    while (compressedCacheBytes > MAX_COMPRESSED_CACHE_BYTES && compressedCache.size > 1) {
      const oldestKey = compressedCache.keys().next().value;
      const oldest = compressedCache.get(oldestKey);
      compressedCache.delete(oldestKey);
      if (oldest) compressedCacheBytes -= oldest.buf.length;
    }
    return buf;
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
    const ext = path.extname(filePath).toLowerCase();
    const baseHeaders = {
      'Content-Type': mime,
      'Cache-Control': cacheControl,
      'Last-Modified': stat.mtime.toUTCString(),
      'Accept-Ranges': 'bytes',
    };

    // HTTP Range support (206 Partial Content) for large demo APKs/IPAs and assets
    const rangeHeader = req.headers.range;
    if (req.method === 'GET' && rangeHeader && /^bytes=\d*-\d*$/i.test(rangeHeader.trim())) {
      const [startStr, endStr] = rangeHeader.trim().slice(6).split('-');
      let start = startStr ? Number(startStr) : 0;
      let end = endStr ? Number(endStr) : stat.size - 1;
      if (!startStr && endStr) {
        const suffix = Number(endStr);
        start = Math.max(0, stat.size - suffix);
        end = stat.size - 1;
      }
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start > end || start >= stat.size) {
        res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${stat.size}` });
        res.end();
        return true;
      }
      end = Math.min(end, stat.size - 1);
      res.writeHead(206, {
        ...baseHeaders,
        'Content-Range': `bytes ${start}-${end}/${stat.size}`,
        'Content-Length': end - start + 1,
      });
      const stream = fs.createReadStream(filePath, { start, end });
      stream.on('error', () => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
      stream.pipe(res);
      return true;
    }

    // On-the-fly gzip/br compression for large compressible text/JS/dylib/DEX assets
    const acceptEnc = String(req.headers['accept-encoding'] || '').toLowerCase();
    if (
      req.method === 'GET' &&
      !rangeHeader &&
      stat.size >= 1024 &&
      stat.size <= MAX_COMPRESS_FILE_BYTES &&
      COMPRESSIBLE_EXTS.has(ext)
    ) {
      const chosenEnc = acceptEnc.includes('gzip') ? 'gzip' : acceptEnc.includes('br') ? 'br' : null;
      if (chosenEnc) {
        try {
          const compressed = getCompressedAsset(filePath, stat.mtimeMs, chosenEnc);
          res.writeHead(200, {
            ...baseHeaders,
            'Content-Encoding': chosenEnc,
            'Content-Length': compressed.length,
            Vary: 'Origin, Accept-Encoding',
          });
          res.end(compressed);
          return true;
        } catch {
          // Fall through to raw streaming
        }
      }
    }

    const headers = { ...baseHeaders, 'Content-Length': stat.size };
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

  let server;
  const relay = createEmbeddedRelay({
    enabled: relayEnabled,
    platform: relayPlatform,
    port,
    origins: relayOrigins,
    getAddress: () => server?.address?.() || { address: host, port },
  });

  server = http.createServer(async (req, res) => {
    try {
      const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || `${host}:${port}`}`);
      const pathname = parsedUrl.pathname;

      // 0. Co-hosted APK/iOS Lab Relay routes (<label>.localhost, /hello, /?url=..., /simctl/exec)
      if (relay.handleHttp(req, res, parsedUrl)) {
        return;
      }

      if (req.method === 'OPTIONS') {
        setCommonHeaders(req, res);
        res.writeHead(204);
        res.end();
        return;
      }

      // 0b. Standalone zero-install relay script (/tools/apk-lab-relay.cjs)
      if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/tools/apk-lab-relay.cjs') {
        const src = bundleRelaySource();
        const buf = Buffer.from(src, 'utf8');
        setCommonHeaders(req, res);
        res.writeHead(200, {
          'Content-Type': 'text/javascript; charset=utf-8',
          'Content-Length': buf.length,
          'Cache-Control': 'no-cache',
        });
        if (req.method === 'HEAD') res.end();
        else res.end(buf);
        return;
      }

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
          relay: relay.info(),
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

          const headerConfig = parseJsonHeader(req.headers['x-config'] || parsedUrl.searchParams.get('config'));
          const headerDevice = parseJsonHeader(req.headers['x-device']);

          let sessionOpts = {
            width: Number(parsedUrl.searchParams.get('width') || req.headers['x-width'] || 390),
            height: Number(parsedUrl.searchParams.get('height') || req.headers['x-height'] || 844),
            scale: Number(parsedUrl.searchParams.get('scale') || req.headers['x-scale'] || 2),
            platformHint: parsedUrl.searchParams.get('platform') || req.headers['x-platform'] || undefined,
            demoId: parsedUrl.searchParams.get('demoId') || undefined,
            fileName: parsedUrl.searchParams.get('filename') || undefined,
            config: headerConfig || {},
            device: headerDevice || undefined,
          };

          if (contentType.includes('application/json')) {
            let payload = {};
            if (bodyBuf.length > 0) {
              try {
                payload = JSON.parse(bodyBuf.toString('utf8'));
              } catch {
                throw new RuntimeError(400, 'invalid-json', 'Request body is not valid JSON');
              }
            }
            const {
              demoId,
              demo,
              inputPath,
              appPath,
              fileName,
              filename,
              platform,
              width,
              height,
              scale,
              headless,
              bytesBase64,
              config,
              device,
              ...restConfig
            } = payload || {};

            sessionOpts = {
              ...sessionOpts,
              demoId: demoId || demo || sessionOpts.demoId,
              inputPath: inputPath || appPath,
              fileName: fileName || filename || sessionOpts.fileName,
              platformHint: platform || sessionOpts.platformHint,
              width: Number(width || sessionOpts.width),
              height: Number(height || sessionOpts.height),
              scale: Number(scale || sessionOpts.scale),
              headless: headless ?? true,
              bytes: bytesBase64 ? Buffer.from(bytesBase64, 'base64') : undefined,
              device: device ?? sessionOpts.device,
              config: {
                ...sessionOpts.config,
                ...restConfig,
                ...(config && typeof config === 'object' ? config : {}),
              },
            };
          } else if (contentType.includes('multipart/form-data')) {
            const { fields, file } = parseMultipartFormData(bodyBuf, req.headers['content-type']);
            let parsedConfig = {};
            if (fields.config) {
              try { parsedConfig = JSON.parse(fields.config); }
              catch { throw new RuntimeError(400, 'invalid-config', 'multipart config field is not valid JSON'); }
            }
            let parsedDevice;
            if (fields.device) {
              try { parsedDevice = JSON.parse(fields.device); }
              catch { parsedDevice = fields.device; }
            }
            sessionOpts = {
              ...sessionOpts,
              demoId: fields.demoId || fields.demo || sessionOpts.demoId,
              platformHint: fields.platform || sessionOpts.platformHint,
              width: Number(fields.width || sessionOpts.width),
              height: Number(fields.height || sessionOpts.height),
              scale: Number(fields.scale || sessionOpts.scale),
              fileName: file?.fileName || fields.fileName || sessionOpts.fileName,
              bytes: file?.bytes,
              device: parsedDevice ?? sessionOpts.device,
              config: { ...sessionOpts.config, ...parsedConfig },
            };
          } else {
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

      // 6. Single session routes: /api/sessions/:id[/:action]
      const sessionMatch = pathname.match(
        /^\/api\/sessions\/([^/]+)(?:\/(frame|input|config|relaunch|intent|open-url|memory-warning|layout-bounds|view-tree|diagnostics|network|network-rules|plugin-query))?$/
      );
      if (sessionMatch) {
        const sessionId = decodeURIComponent(sessionMatch[1]);
        const action = sessionMatch[2] || null;
        const session = sessions.get(sessionId);

        if (!session) {
          sendJson(req, res, 404, { ok: false, code: 'session-not-found', error: `Session "${sessionId}" not found` });
          return;
        }

        if (!action && req.method === 'GET') {
          const stats = await session.getStats();
          sendJson(req, res, 200, { ok: true, session: { ...session.toSummary(), stats, config: session.getConfig() } });
          return;
        }

        if (!action && req.method === 'DELETE') {
          await sessions.delete(sessionId);
          sendJson(req, res, 200, { ok: true, sessionId });
          return;
        }

        if (action === 'config') {
          if (req.method === 'GET') {
            sendJson(req, res, 200, { ok: true, config: session.getConfig() });
            return;
          }
          if (req.method === 'PATCH' || req.method === 'POST') {
            const patch = await readJsonBody(req);
            const resObj = await session.setDevice(patch);
            sendJson(req, res, 200, { ok: true, config: session.getConfig(), ...resObj });
            return;
          }
        }

        if (action === 'relaunch' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const result = await session.relaunch(body);
          sendJson(req, res, 200, { ok: true, session: session.toSummary(), ...result });
          return;
        }

        if (action === 'intent' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const result = await session.openIntent(body);
          sendJson(req, res, 200, { ok: true, ...result });
          return;
        }

        if (action === 'open-url' && req.method === 'POST') {
          const body = await readJsonBody(req);
          if (!body?.url || typeof body.url !== 'string') {
            throw new RuntimeError(400, 'missing-url', 'open-url requires { url: "..." }');
          }
          const result = await session.openURL(body.url);
          sendJson(req, res, 200, { ok: true, ...result });
          return;
        }

        if (action === 'memory-warning' && req.method === 'POST') {
          const result = await session.memoryWarning();
          sendJson(req, res, 200, { ok: true, ...result });
          return;
        }

        if (action === 'layout-bounds' && req.method === 'GET') {
          const bounds = await session.getLayoutBounds();
          sendJson(req, res, 200, { ok: true, ...bounds });
          return;
        }

        if (action === 'view-tree' && req.method === 'GET') {
          const maxNodes = Number(parsedUrl.searchParams.get('maxNodes') || 1000);
          const tree = await session.getViewTree({ maxNodes });
          sendJson(req, res, 200, { ok: true, tree });
          return;
        }

        if (action === 'diagnostics' && req.method === 'GET') {
          const diagnostics = await session.getDiagnostics();
          sendJson(req, res, 200, { ok: true, diagnostics });
          return;
        }

        if (action === 'network' && req.method === 'GET') {
          const net = await session.getNetworkLog();
          sendJson(req, res, 200, { ok: true, ...net });
          return;
        }

        if (action === 'network-rules' && req.method === 'POST') {
          const rules = await readJsonBody(req);
          const result = await session.setNetworkRules(rules);
          sendJson(req, res, 200, { ok: true, ...result });
          return;
        }

        if (action === 'plugin-query' && req.method === 'POST') {
          const body = await readJsonBody(req);
          if (!body?.query) throw new RuntimeError(400, 'missing-query', 'plugin-query requires { query, args? }');
          const result = await session.pluginQuery(body.query, body.args ?? {});
          sendJson(req, res, 200, { ok: true, ...result });
          return;
        }

        if (action === 'frame' && req.method === 'GET') {
          const cachedOnly = parsedUrl.searchParams.get('cached') === '1';
          const sinceSeqRaw = parsedUrl.searchParams.get('sinceSeq');
          const sinceSeq = sinceSeqRaw !== null ? Number(sinceSeqRaw) : null;
          const requestedFormat = (parsedUrl.searchParams.get('format') || '').toLowerCase();
          const rect = parseRectParam(parsedUrl.searchParams.get('rect') || parsedUrl.searchParams.get('crop'));
          const padding = Number(parsedUrl.searchParams.get('padding') || 0);
          const elementKey = parsedUrl.searchParams.get('elementKey') || undefined;
          const text = parsedUrl.searchParams.get('text') || undefined;
          const maxWidth = parsedUrl.searchParams.get('maxWidth') ? Number(parsedUrl.searchParams.get('maxWidth')) : undefined;
          const scale = parsedUrl.searchParams.get('scale') ? Number(parsedUrl.searchParams.get('scale')) : undefined;
          const quality = parsedUrl.searchParams.get('quality') ? Number(parsedUrl.searchParams.get('quality')) : undefined;
          const statusBarParam = parsedUrl.searchParams.get('statusBar');
          const statusBar = statusBarParam === null ? undefined : statusBarParam !== '0' && statusBarParam !== 'false';
          const hasCustomOpts = Boolean(rect || elementKey || text || maxWidth || scale || quality || statusBar !== undefined);

          let frame;
          if (hasCustomOpts) {
            frame = await session.pullFrame({
              format: requestedFormat === 'png' || requestedFormat === 'jpeg' || requestedFormat === 'webp' ? requestedFormat : 'png',
              crop: rect,
              rect,
              padding,
              elementKey,
              text,
              maxWidth,
              scale,
              quality,
              statusBar,
            });
          } else {
            frame = cachedOnly && session.latestFrame ? session.latestFrame : await session.pullFrame();
          }

          if (!frame) {
            sendJson(req, res, 503, { ok: false, code: 'no-frame', error: 'No frame available yet' });
            return;
          }

          if (Number.isFinite(sinceSeq) && frame.seq <= sinceSeq && !hasCustomOpts) {
            setCommonHeaders(req, res);
            res.setHeader('X-Frame-Seq', String(frame.seq));
            res.writeHead(304, { 'Cache-Control': 'no-store' });
            res.end();
            return;
          }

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
            sendJson(
              req,
              res,
              200,
              {
                ok: true,
                width: frame.width,
                height: frame.height,
                seq: frame.seq,
                format: frame.format,
                renderMs: frame.renderMs,
                timestampMs: frame.timestampMs,
                ...(isText ? { text: dataPayload } : { dataBase64: dataPayload }),
              },
              { cacheControl: 'no-store' }
            );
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

          res.setHeader('X-Frame-Format', frame.format);
          const contentType =
            frame.format === 'png'
              ? 'image/png'
              : frame.format === 'jpeg' || frame.format === 'jpg'
                ? 'image/jpeg'
                : frame.format === 'webp'
                  ? 'image/webp'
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
          const event = await readJsonBody(req, 1024 * 1024);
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

      // 8. Static mount: /engines/<platform>/*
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
        // Optional build-info.json absent in source checkouts -> 204 prevents noisy browser 404s
        if (pathname.endsWith('/build-info.json')) {
          setCommonHeaders(req, res, { isCrossOriginIsolated: true });
          res.writeHead(204, { 'Cache-Control': 'no-store' });
          res.end();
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

        if (pathname === '/build-info.json' || pathname === '/favicon.ico') {
          setCommonHeaders(req, res, { isCrossOriginIsolated: true });
          res.writeHead(204, { 'Cache-Control': 'no-store' });
          res.end();
          return;
        }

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

      sendJson(req, res, 404, { ok: false, code: 'not-found', error: `Not found: ${req.method} ${pathname}` });
    } catch (err) {
      if (!res.headersSent) {
        const status =
          Number.isInteger(err?.status) && err.status >= 400 && err.status < 600
            ? err.status
            : 400;
        const payload = {
          ok: false,
          ...(err?.code ? { code: err.code } : {}),
          error: err?.message || String(err),
          ...(err?.details !== undefined ? { details: err.details } : {}),
        };
        if (status === 413) res.setHeader('Connection', 'close');
        sendJson(req, res, status, payload);
      } else {
        res.end();
      }
    }
  });

  // Attach zero-dependency RFC 6455 binary WebSocket server at /ws/session/:id
  // with fallback to co-hosted APK/iOS Lab Relay upgrades (/mux, /tcp, /webview, /adb, /simctl)
  attachWebSocketServer(server, {
    match: (url) => {
      const m = url.pathname.match(/^\/ws\/session\/([^/]+)$/);
      return m ? { sessionId: decodeURIComponent(m[1]) } : null;
    },
    onConnection: (ws, _req, url, { sessionId }) => {
      const session = sessions.get(sessionId);
      if (!session) {
        ws.sendJson({ type: 'error', code: 'session-not-found', message: `Session "${sessionId}" not found` });
        ws.close(1008, 'Session not found');
        return;
      }
      const compressParam = url.searchParams.get('compress');
      const compress = compressParam !== '0' && compressParam !== 'false';
      session.attachClient(ws, { compress });
    },
    fallback: (req, socket, head, url) => relay.handleUpgrade(req, socket, head, url),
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
    relay.setBoundPort(addr.port);
    return {
      host: addr.address,
      port: addr.port,
      url: `http://${addr.address === '0.0.0.0' || addr.address === '::' ? '127.0.0.1' : addr.address}:${addr.port}`,
    };
  }

  async function close() {
    relay.close();
    await sessions.stopAll();
    await new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }

  return { server, registry, sessions, relay, listen, close };
}
