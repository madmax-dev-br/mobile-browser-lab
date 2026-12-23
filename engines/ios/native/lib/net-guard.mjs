// Private-network guard for server-side HTTP requests made by emulated iOS apps.
// SSRF guard for the Node sidecar: resolves every target host first and refuses
// loopback, RFC 1918 private ranges, IPv6 unique local (fc00::/7), link-local (169.254.0.0/16 cloud metadata, fe80::/10),
// and unspecified addresses unless allowPrivate is explicitly enabled by the operator.
import dns from 'node:dns';
import net from 'node:net';

export const PRIVATE_NETWORK_CODE = 'IOSLAB_PRIVATE_NETWORK';
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

function ipv4Kind(address) {
  const [a, b] = address.split('.').map(Number);
  if (a === 0) return 'unspecified';
  if (a === 127) return 'loopback';
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return 'private';
  if (a === 169 && b === 254) return 'link-local';
  return null;
}

function ipv6Groups(address) {
  let text = address.toLowerCase();
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (v4) {
    const [a, b, c, d] = v4[1].split('.').map(Number);
    text = text.slice(0, -v4[1].length) + `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = text.includes('::') ? text.split('::') : [text, null];
  const left = head ? head.split(':') : [], right = tail ? tail.split(':') : [];
  const groups = tail === null ? left : [...left, ...Array(8 - left.length - right.length).fill('0'), ...right];
  return groups.map((group) => parseInt(group || '0', 16));
}

export function privateAddressKind(input) {
  const address = String(input ?? '').replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  const family = net.isIP(address);
  if (family === 4) return ipv4Kind(address);
  if (family !== 6) return null;
  const g = ipv6Groups(address);
  if (g.every((x) => x === 0)) return 'unspecified';
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return 'loopback';
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
    return ipv4Kind(`${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`);
  }
  if ((g[0] & 0xfe00) === 0xfc00) return 'private';
  if ((g[0] & 0xffc0) === 0xfe80) return 'link-local';
  return null;
}

export const isPrivateAddress = (address) => privateAddressKind(address) !== null;

export function privateNetworkError(host, address, kind) {
  const error = new Error(`RUNNER_ALLOW_PRIVATE_NETWORK: the runner's network policy refuses ${host}${address !== host ? ` (${address})` : ''}, a ${kind} address; loopback, private and link-local targets are reachable only when the operator sets RUNNER_ALLOW_PRIVATE_NETWORK=1`);
  return Object.assign(error, { name: 'NetworkPolicyError', code: PRIVATE_NETWORK_CODE, host, address, kind });
}

export async function assertPublicHost(hostname, { lookup = dns.promises.lookup } = {}) {
  const host = String(hostname).replace(/^\[|\]$/g, '');
  const literal = net.isIP(host.replace(/%.*$/, '')) ? [{ address: host }] : null;
  const addresses = literal ?? await lookup(host, { all: true, verbatim: true });
  for (const { address } of addresses) {
    const kind = privateAddressKind(address);
    if (kind) throw privateNetworkError(host, address, kind);
  }
  return addresses.map((entry) => entry.address);
}

export function createGuardedFetch(baseFetch, { allowPrivate = false, lookup } = {}) {
  if (allowPrivate) return baseFetch;
  return async function guardedFetch(input, init = {}) {
    const text = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url ?? String(input);
    let url = new URL(text);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return baseFetch(input, init);
    await assertPublicHost(url.hostname, { lookup });
    const mode = init?.redirect ?? (typeof input === 'object' ? input?.redirect : undefined) ?? 'follow';
    if (mode !== 'follow') return baseFetch(input, init);
    let request = { ...init, redirect: 'manual' }, target = input;
    for (let hop = 0; hop <= 20; hop++) {
      const response = await baseFetch(target, request), location = response.headers.get('location');
      if (!REDIRECTS.has(response.status) || !location) {
        if (hop) {
          Object.defineProperty(response, 'redirected', { value: true });
          Object.defineProperty(response, 'url', { value: url.href });
        }
        return response;
      }
      try { await response.body?.cancel(); } catch { /* ignored */ }
      url = new URL(location, url); target = url.href;
      const method = String(request.method ?? 'GET').toUpperCase();
      if (response.status === 303 ? method !== 'HEAD' : (response.status === 301 || response.status === 302) && method === 'POST') {
        request = { ...request, method: 'GET' };
        delete request.body;
      }
      await assertPublicHost(url.hostname, { lookup });
    }
    throw new TypeError('fetch failed: too many redirects');
  };
}
