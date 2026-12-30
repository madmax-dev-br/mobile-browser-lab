export const RELAY_DEFAULT_PORT = 8787;
export const RELAY_NAME = 'apk-lab-relay';
export const RELAY_DEFAULT_ORIGINS = ['https://madmax-dev-br.github.io', 'http://127.0.0.1:8765', 'http://localhost:8765'];
export const RELAY_IOS_ORIGINS = ['http://127.0.0.1:8771', 'http://localhost:8771', 'http://127.0.0.1:8080', 'http://localhost:8080'];
export const RELAY_SCRIPT_PATH = 'tools/apk-lab-relay.cjs';
export const DEFAULT_RELAY_ORIGIN = `http://127.0.0.1:${RELAY_DEFAULT_PORT}`;

// Finding the relay by itself: the page asks GET <relay>/hello on load, when it is shown again and every few seconds while no relay is connected, and connects as soon as one
// answers. A browser may ask the user before a public page reaches this computer (Chrome's Local Network Access permission, "loopback-network" / "local-network-access", as in
// the Android lab): while it would ask, nothing is probed without the user's gesture ("Connect relay"), so a visitor who never uses a relay is never asked; once the user has
// allowed it, the page finds the relay by itself from then on. A page served from this computer needs no permission.
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const LNA_NAMES = ['loopback-network', 'local-network-access'];

/** Absolute URL of the bundled single-file relay served alongside this lab page (`tools/apk-lab-relay.cjs`). */
export function relayScriptUrl(href = globalThis.document?.baseURI || globalThis.location?.href) {
  try {
    const resolved = new URL(RELAY_SCRIPT_PATH, String(href ?? ''));
    if (resolved.protocol === 'http:' || resolved.protocol === 'https:') return resolved.href;
  } catch { /* fallback to relative path */ }
  return RELAY_SCRIPT_PATH;
}

/** Loopback port typed into the Local relay address field (e.g. `http://127.0.0.1:8788` -> 8788), or RELAY_DEFAULT_PORT. */
export function relayPortFromProxy(proxyUrl) {
  const typed = String(proxyUrl ?? '').trim();
  if (!typed) return RELAY_DEFAULT_PORT;
  try {
    const parsed = new URL(typed.replace('{url}', 'x'));
    if (parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname) && parsed.port) {
      const port = Number(parsed.port);
      if (Number.isInteger(port) && port >= 1 && port <= 65535) return port;
    }
  } catch { /* keep default port */ }
  return RELAY_DEFAULT_PORT;
}

/**
 * One-line terminal command that fetches this lab's bundled `tools/apk-lab-relay.cjs` via curl and runs it directly with Node.js >= 22
 * (no files left on disk). Adds `--origin` only when this page is not already among the relay's built-in origins, `--port` only when not 8787,
 * and `--platform ios` when the user wants the `xcrun simctl` bridge too.
 */
export function relayStartCommand({ scriptUrl = RELAY_SCRIPT_PATH, origin = null, port = RELAY_DEFAULT_PORT, simctl = false } = {}) {
  const args = [];
  const portNum = Number(port);
  let effectiveOrigin = origin && origin !== 'null' ? origin : null;
  if (!effectiveOrigin) {
    try {
      const parsed = new URL(String(scriptUrl ?? ''));
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') effectiveOrigin = parsed.origin;
    } catch { /* relative scriptUrl with no origin */ }
  }
  const builtInOrigins = simctl ? [...RELAY_DEFAULT_ORIGINS, ...RELAY_IOS_ORIGINS] : RELAY_DEFAULT_ORIGINS;
  if (Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535 && portNum !== RELAY_DEFAULT_PORT) args.push('--port', String(portNum));
  if (effectiveOrigin && /^https?:\/\//.test(effectiveOrigin) && !builtInOrigins.includes(effectiveOrigin)) args.push('--origin', effectiveOrigin);
  if (simctl) args.push('--platform', 'ios');
  return args.length ? `curl -fsSL ${scriptUrl} | node - ${args.join(' ')}` : `curl -fsSL ${scriptUrl} | node`;
}

/** 'granted' | 'prompt' | 'denied' | 'unsupported' (the browser has no such permission: it never asks). */
export async function localNetworkAccess({ permissions = globalThis.navigator?.permissions, location = globalThis.location } = {}) {
  try { if (LOOPBACK_HOSTS.has(String(location?.hostname ?? ''))) return 'granted'; } catch { /* no location: ask the browser */ }
  if (typeof permissions?.query !== 'function') return 'unsupported';
  for (const name of LNA_NAMES) {
    try { const status = await permissions.query({ name }); if (['granted', 'prompt', 'denied'].includes(status?.state)) return status.state; } catch { /* an unknown name in this browser */ }
  }
  return 'unsupported';
}

/** Calls onChange(state) whenever the browser's Local Network Access permission changes (the user allowed or blocked it). */
export async function watchLocalNetworkAccess(onChange, { permissions = globalThis.navigator?.permissions } = {}) {
  if (typeof permissions?.query !== 'function') return;
  for (const name of LNA_NAMES) {
    try { const status = await permissions.query({ name }); status.addEventListener?.('change', () => onChange(status.state)); return; } catch { /* an unknown name in this browser */ }
  }
}

export function loopbackOrigin(value) {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || url.username || url.password) return null;
    return url.origin;
  } catch { return null; }
}

export async function probeLocalRelayInfo(origin, { timeoutMs = 2000 } = {}) {
  const response = await fetch(`${origin}/hello`, {
    signal: AbortSignal.timeout(timeoutMs), cache: 'no-store', credentials: 'omit', redirect: 'error',
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const info = await response.json();
  if (info?.relay !== 'apk-lab-relay') throw new Error('Unexpected response from local relay.');
  return {
    version: typeof info.version === 'string' ? info.version.slice(0, 32) : '',
    features: Array.isArray(info.features) ? info.features.map(String) : [],
    platforms: Array.isArray(info.platforms) ? info.platforms.map(String) : [],
    simctl: info.simctl && typeof info.simctl === 'object' ? info.simctl : null,
  };
}

export async function probeLocalRelay(origin, options) {
  return (await probeLocalRelayInfo(origin, options)).version;
}

export function localRelayUrl(origin, target, extra = null) {
  if (!origin || loopbackOrigin(origin) !== origin) return null;
  if (!target || !['http:', 'https:'].includes(target.protocol)) return null;
  const url = new URL(origin);
  if (target.origin === url.origin) return null;
  url.searchParams.set('url', target.href);
  if (extra && typeof extra === 'object') {
    for (const [name, value] of Object.entries(extra)) {
      if (value !== undefined && value !== null && value !== '') url.searchParams.set(name, String(value));
    }
  }
  return url;
}
