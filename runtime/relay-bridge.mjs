import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const RELAY_DIR = path.join(HERE, 'relay');
const RELAY_FILES = ['relay.cjs', 'webview.cjs', 'adb.cjs', 'simctl.cjs'];

let relayModCache = null;
function loadRelayMod() {
  if (!relayModCache) {
    relayModCache = require(path.join(RELAY_DIR, 'relay.cjs'));
  }
  return relayModCache;
}

let bundledSourceCache = null;

/**
 * Bundles runtime/relay/{relay,webview,adb,simctl}.cjs into a single standalone
 * zero-dependency CommonJS script (`tools/apk-lab-relay.cjs`) identical to the
 * canonical apk-browser-lab and ios-browser-lab zero-install `curl | node` relay.
 */
export function bundleRelaySource({ useCache = true } = {}) {
  if (useCache && bundledSourceCache) return bundledSourceCache;
  const parts = new Map();
  for (const file of RELAY_FILES) {
    parts.set(file, fs.readFileSync(path.join(RELAY_DIR, file), 'utf8'));
  }
  const inlineModule = (name) => {
    const body = parts.get(name);
    if (body === undefined) throw new Error(`Unknown relay module: ./${name}`);
    return `(() => { const module = { exports: {} }; (function (module, exports) {\n${body}\n})(module, module.exports); return module.exports; })()`;
  };
  const bundled = parts.get('relay.cjs').replace(/require\('\.\/([a-z-]+\.cjs)'\)/g, (_, name) => inlineModule(name));
  if (/require\('\.\//.test(bundled)) {
    throw new Error('Unresolved relative require() remained in bundled apk-lab-relay.cjs');
  }
  const out = `#!/usr/bin/env node\n${bundled}`;
  if (useCache) bundledSourceCache = out;
  return out;
}

function isLoopbackHost(hostHeader) {
  const host = String(hostHeader || '').replace(/:\d+$/, '').toLowerCase();
  return host === '127.0.0.1' || host === 'localhost' || host === '[::1]';
}

function isWebViewHost(hostHeader) {
  const host = String(hostHeader || '').replace(/:\d+$/, '').toLowerCase();
  return /^[a-f0-9]{16,32}\.localhost$/.test(host);
}

/**
 * Co-hosts the canonical APK/iOS Lab Relay on the native host HTTP/WS server
 * without binding a second port, preventing port-8787 collisions while giving
 * Browser Mode full CORS-free HTTP/HTTPS relay, /mux, /tcp, /webview, /adb, and /simctl.
 */
export function createEmbeddedRelay({
  enabled = true,
  platform = 'both',
  port = 8787,
  origins = [],
  ca = null,
  getAddress = () => ({ port }),
} = {}) {
  if (!enabled) {
    return {
      enabled: false,
      info: () => ({ enabled: false }),
      setBoundPort() {},
      addOrigin() {},
      matchesHttp: () => false,
      matchesUpgrade: () => false,
      handleHttp: () => false,
      handleUpgrade: () => false,
      close() {},
    };
  }

  const relayMod = loadRelayMod();
  const extraOrigins = new Set(
    [
      ...relayMod.DEFAULT_ORIGINS,
      ...relayMod.IOS_ORIGINS,
      'http://127.0.0.1:8787',
      'http://localhost:8787',
      ...(origins || []),
    ].map((o) => String(o).replace(/\/+$/, ''))
  );

  let currentPort = port;
  let relayServer = null;
  let requestHandler = null;
  let upgradeHandler = null;

  function ensureRelay() {
    if (relayServer) return relayServer;
    const activePort = getAddress()?.port || currentPort || 8787;
    extraOrigins.add(`http://127.0.0.1:${activePort}`);
    extraOrigins.add(`http://localhost:${activePort}`);
    relayServer = relayMod.createRelay({
      origins: [...extraOrigins],
      port: activePort,
      platform,
      ca,
    });
    // Point relayServer.address() at the outer HTTP server so webview URLs carry the actual bound port
    relayServer.address = () => getAddress() || { address: '127.0.0.1', port: activePort };
    requestHandler = relayServer.listeners('request')[0] || null;
    upgradeHandler = relayServer.listeners('upgrade')[0] || null;
    return relayServer;
  }

  function addOrigin(origin) {
    if (!origin) return;
    const clean = String(origin).replace(/\/+$/, '');
    if (extraOrigins.has(clean)) return;
    extraOrigins.add(clean);
    if (relayServer) {
      // Rebuild lazily only if no active channels are open; otherwise keep running server
      if (relayServer.channelCount() === 0 && relayServer.webviewChannelCount() === 0) {
        try { relayServer.close(); } catch { /* ignore */ }
        relayServer = null;
        requestHandler = null;
        upgradeHandler = null;
      }
    }
  }

  function setBoundPort(boundPort) {
    if (!boundPort) return;
    currentPort = boundPort;
    addOrigin(`http://127.0.0.1:${boundPort}`);
    addOrigin(`http://localhost:${boundPort}`);
  }

  function matchesHttp(req, parsedUrl) {
    if (isWebViewHost(req.headers.host)) return true;
    const pathname = parsedUrl.pathname;
    if (pathname === '/simctl/exec') return true;
    const route = relayMod.relayRoute(pathname);
    if (route === 'hello') return true;
    // Root "/" without ?url= belongs to the Mobile Browser Lab web studio UI, NOT relay status page
    if (route === 'request' && parsedUrl.searchParams.has('url')) return true;
    return false;
  }

  function matchesUpgrade(url) {
    const route = relayMod.relayRoute(url.pathname);
    return route === 'mux' || route === 'tcp' || route === 'webview' || route === 'adb' || route === 'simctl';
  }

  function maybeInjectSameOrigin(req) {
    // Browsers omit the Origin header on same-origin GETs (e.g. Studio on :8787 probing /hello).
    // Synthesize loopback Origin ONLY when Origin is absent AND request is not cross-site.
    if (!req.headers.origin && isLoopbackHost(req.headers.host)) {
      const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
      if (!fetchSite || fetchSite === 'same-origin' || fetchSite === 'same-site' || fetchSite === 'none') {
        const proto = req.socket?.encrypted ? 'https' : 'http';
        req.headers.origin = `${proto}://${req.headers.host}`;
      }
    }
    // Dynamically allow any loopback page origin (e.g., dev servers or ephemeral test ports on 127.0.0.1/localhost)
    const origin = String(req.headers.origin || '');
    if (/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(origin)) {
      addOrigin(origin);
    }
  }

  function handleHttp(req, res, parsedUrl) {
    if (!matchesHttp(req, parsedUrl)) return false;
    maybeInjectSameOrigin(req);
    ensureRelay();
    if (!requestHandler) return false;
    requestHandler.call(relayServer, req, res);
    return true;
  }

  function handleUpgrade(req, socket, head, parsedUrl) {
    if (!matchesUpgrade(parsedUrl)) return false;
    maybeInjectSameOrigin(req);
    ensureRelay();
    if (!upgradeHandler) return false;
    upgradeHandler.call(relayServer, req, socket, head);
    return true;
  }

  function info() {
    const platforms = relayMod.platformsOf(platform);
    const features = [
      'client-identity',
      'mux',
      'webview',
      'tcp',
      ...(platforms.includes('android') ? ['adb'] : []),
      ...(platforms.includes('ios') ? ['simctl'] : []),
    ];
    return {
      enabled: true,
      name: relayMod.RELAY_NAME,
      version: relayMod.VERSION,
      platform,
      platforms,
      features,
      channels: relayServer ? relayServer.channelCount() : 0,
      webviewChannels: relayServer ? relayServer.webviewChannelCount() : 0,
      adb: relayServer ? relayServer.adbStatus() : null,
      simctl: relayServer ? relayServer.simctlStatus() : null,
      scriptUrl: '/tools/apk-lab-relay.cjs',
    };
  }

  function close() {
    if (relayServer) {
      try { relayServer.close(); } catch { /* ignore */ }
      relayServer = null;
      requestHandler = null;
      upgradeHandler = null;
    }
  }

  return {
    enabled: true,
    info,
    setBoundPort,
    addOrigin,
    matchesHttp,
    matchesUpgrade,
    handleHttp,
    handleUpgrade,
    close,
  };
}
