// TLS client identity (mTLS) helpers for iOS Browser Lab: matching configured hosts, converting Apple SecKey
// external representations (RSA PKCS#1 DER and EC ANSI X9.63 raw bytes) into standard PKCS#8 PrivateKeyInfo DER
// accepted by APK Lab Relay, registering/forgetting identities on the relay, and formatting the Controls status.
// Pure module: no DOM and no process.* so both the Worker and the page can import it.

/** 'host:port' of a destination as APK Lab Relay keys client identities (lowercased, IPv6 brackets dropped, default 443). */
export const destination = (host, port = 443) => `${String(host).toLowerCase().replace(/^\[|\]$/g, '')}:${Number(port) || 443}`;
export const destinationOfUrl = (url) => { try { const u = new URL(url); return u.protocol === 'https:' ? destination(u.hostname, u.port || 443) : null; } catch { return null; } };

/** Splits a comma/whitespace-separated host list string (or normalizes an array) into trimmed non-empty rules. */
export function parseClientCertHosts(input) {
  if (Array.isArray(input)) return input.map((v) => String(v ?? '').trim()).filter(Boolean);
  return String(input ?? '').split(/[\s,]+/).map((v) => v.trim()).filter(Boolean);
}

/** True when `host`/`port` matches any configured client-certificate host rule: `host`, `host:port`, `[ipv6]:port`, or `*.example.com`. */
export function clientCertHostMatches(rules, host, port = 443) {
  const list = Array.isArray(rules) ? rules : parseClientCertHosts(rules);
  const name = String(host ?? '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!name) return false;
  for (const raw of list) {
    const rule = String(raw).trim().toLowerCase(); if (!rule) continue;
    const withPort = /^\[(.+)\]:(\d+)$/.exec(rule) ?? /^([^:]+):(\d+)$/.exec(rule);
    const ruleHost = (withPort ? withPort[1] : rule).replace(/^\[|\]$/g, ''), rulePort = withPort ? Number(withPort[2]) : null;
    if (rulePort !== null && rulePort !== (Number(port) || 443)) continue;
    if (ruleHost === name || (ruleHost.startsWith('*.') && name.endsWith(ruleHost.slice(1)))) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------------------------------------- ASN.1 / PKCS#8
const concatBytes = (...parts) => {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
};
const derLength = (n) => {
  if (n < 0x80) return Uint8Array.of(n);
  const bytes = [];
  for (let v = n; v > 0; v >>= 8) bytes.unshift(v & 0xff);
  return Uint8Array.of(0x80 | bytes.length, ...bytes);
};
const derTag = (tag, content) => concatBytes(Uint8Array.of(tag), derLength(content.length), content);
const derSeq = (...items) => derTag(0x30, concatBytes(...items));
const derOctetString = (bytes) => derTag(0x04, bytes);
const derBitString = (bytes) => derTag(0x03, concatBytes(Uint8Array.of(0x00), bytes));

const DER_INT_0 = Uint8Array.of(0x02, 0x01, 0x00);
const DER_INT_1 = Uint8Array.of(0x02, 0x01, 0x01);
const DER_NULL = Uint8Array.of(0x05, 0x00);
const OID_RSA_ENCRYPTION = Uint8Array.of(0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01);
const OID_EC_PUBLIC_KEY = Uint8Array.of(0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01);
// Named NIST curve OIDs matching Security.framework's supported EC curves (P-192, P-224, P-256, P-384, P-521)
const EC_CURVE_OIDS_BY_BYTES = new Map([
  [24, Uint8Array.of(0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x01)], // secp192r1 / prime192v1
  [28, Uint8Array.of(0x06, 0x05, 0x2b, 0x81, 0x04, 0x00, 0x21)],                   // secp224r1
  [32, Uint8Array.of(0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07)], // secp256r1 / prime256v1
  [48, Uint8Array.of(0x06, 0x05, 0x2b, 0x81, 0x04, 0x00, 0x22)],                   // secp384r1
  [66, Uint8Array.of(0x06, 0x05, 0x2b, 0x81, 0x04, 0x00, 0x23)],                   // secp521r1
]);

/** Reads a single DER element header; returns { tag, headerLen, contentLen } or null. */
function derPeek(bytes, offset = 0) {
  if (!bytes || offset + 2 > bytes.length) return null;
  const tag = bytes[offset];
  let len = bytes[offset + 1], headerLen = 2;
  if (len & 0x80) {
    const count = len & 0x7f;
    if (!count || count > 4 || offset + 2 + count > bytes.length) return null;
    len = 0;
    for (let i = 0; i < count; i++) len = (len << 8) | bytes[offset + 2 + i];
    headerLen = 2 + count;
  }
  if (offset + headerLen + len > bytes.length) return null;
  return { tag, headerLen, contentLen: len };
}

/** True when `bytes` is already a DER PKCS#8 PrivateKeyInfo: SEQUENCE { INTEGER 0, SEQUENCE (AlgorithmIdentifier), OCTET STRING }. */
export function isPkcs8Der(bytes) {
  const outer = derPeek(bytes, 0);
  if (!outer || outer.tag !== 0x30 || outer.headerLen + outer.contentLen !== bytes.length) return false;
  const ver = derPeek(bytes, outer.headerLen);
  if (!ver || ver.tag !== 0x02 || ver.contentLen !== 1 || bytes[outer.headerLen + ver.headerLen] !== 0x00) return false;
  const algOffset = outer.headerLen + ver.headerLen + ver.contentLen;
  const alg = derPeek(bytes, algOffset);
  if (!alg || alg.tag !== 0x30) return false;
  const keyOffset = algOffset + alg.headerLen + alg.contentLen;
  const priv = derPeek(bytes, keyOffset);
  return !!(priv && priv.tag === 0x04);
}

/**
 * Converts a private key exported by Apple's Security.framework (`SecKeyCopyExternalRepresentation`) into a PKCS#8
 * PrivateKeyInfo DER `Uint8Array` (always a freshly allocated owned buffer, never a view on guest memory).
 *   - `pkcs8` (or already-PKCS#8 DER): returned as a fresh copy
 *   - `rsa`: wraps PKCS#1 RSAPrivateKey DER into PKCS#8 with rsaEncryption OID
 *   - `ec`: wraps ANSI X9.63 uncompressed `0x04 || X || Y || K` into RFC 5915 ECPrivateKey inside RFC 5958 PKCS#8
 */
export function toPkcs8Der({ keyType, keyBytes }) {
  const src = keyBytes instanceof Uint8Array ? new Uint8Array(keyBytes) : new Uint8Array(keyBytes ?? []);
  if (!src.length) throw new Error('empty client private key');
  if (keyType === 'pkcs8' || isPkcs8Der(src)) return src;
  if (keyType === 'rsa') {
    const outer = derPeek(src, 0);
    if (!outer || outer.tag !== 0x30 || outer.headerLen + outer.contentLen !== src.length) {
      throw new Error('invalid RSA PKCS#1 private key DER');
    }
    return derSeq(DER_INT_0, derSeq(OID_RSA_ENCRYPTION, DER_NULL), derOctetString(src));
  }
  if (keyType === 'ec') {
    if (src[0] !== 0x04 || (src.length - 1) % 3 !== 0) {
      throw new Error(`invalid EC X9.63 private key length (${src.length} bytes)`);
    }
    const coordBytes = (src.length - 1) / 3;
    const curveOid = EC_CURVE_OIDS_BY_BYTES.get(coordBytes);
    if (!curveOid) throw new Error(`unsupported EC curve coordinate size (${coordBytes} bytes)`);
    const pubPoint = src.subarray(0, 1 + 2 * coordBytes);
    const privScalar = src.subarray(1 + 2 * coordBytes, 1 + 3 * coordBytes);
    const ecPrivateKey = derSeq(DER_INT_1, derOctetString(privScalar), derTag(0xa1, derBitString(pubPoint)));
    return derSeq(DER_INT_0, derSeq(OID_EC_PUBLIC_KEY, curveOid), derOctetString(ecPrivateKey));
  }
  throw new Error(`unsupported client private key type "${String(keyType ?? '')}"`);
}

// ---------------------------------------------------------------------------------------------------------- encoding & relay protocol
export const encodeBase64 = (bytes) => {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let text = '';
  for (let i = 0; i < u8.length; i += 0x8000) text += String.fromCharCode(...u8.subarray(i, i + 0x8000));
  return btoa(text);
};

export const decodeBase64 = (b64) => {
  const bin = atob(String(b64 ?? ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};

/** Decodes a guest CFNetwork clientIdentity payload into owned PKCS#8 DER key + X.509 DER chain + metadata. */
export function decodeGuestClientIdentity(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (!Array.isArray(raw.chainBase64) || !raw.chainBase64.length) throw new Error('client identity has no certificate chain');
  const keyBytes = decodeBase64(raw.keyExternalBase64 ?? raw.keyBase64 ?? '');
  const key = toPkcs8Der({ keyType: raw.keyType, keyBytes });
  const chain = raw.chainBase64.map((b64) => decodeBase64(b64));
  const notAfter = typeof raw.notAfterMs === 'number' && Number.isFinite(raw.notAfterMs) ? raw.notAfterMs : null;
  return {
    identity: { key, chain },
    alias: typeof raw.label === 'string' && raw.label ? raw.label : null,
    subject: typeof raw.subject === 'string' && raw.subject ? raw.subject : null,
    notAfter,
    auto: raw.auto === true,
  };
}

/** Short fingerprint of an identity (leaf certificate length + FNV-1a), matching apk-lab-relay's `identityId`. */
export const identityKey = (identity) => {
  const leaf = identity.chain[0];
  let h = 0x811c9dc5;
  for (const b of leaf) h = Math.imul(h ^ b, 0x01000193) >>> 0;
  return `${leaf.length}:${h.toString(16)}`;
};

/** Relay error code when a request names a `client-identity-key` the relay does not hold (e.g. after relay restart). */
export const NO_IDENTITY_CODE = 'APKWEB_RELAY_NO_CLIENT_IDENTITY';

/** Builds the relay URL for `target` plus extra relay control query parameters. */
export function relayControlUrl(relayOrigin, target, extra = {}) {
  const url = new URL(relayOrigin);
  url.searchParams.set('url', target);
  for (const [name, value] of Object.entries(extra)) url.searchParams.set(name, String(value));
  return url.href;
}

const keepsIdentities = (response) =>
  response.status === 204 && /(^|[\s,])client-identity([\s,]|$)/.test(response.headers?.get?.('x-apkweb-relay-features') ?? '');

/**
 * Tells the relay to forget every client identity (new session: identities from a previous run must not leak).
 * Resolves `{ supported, reason }`; never rejects.
 */
export async function forgetClientIdentities({ relayOrigin, fetch: fetchFn = globalThis.fetch }) {
  let response;
  try {
    response = await fetchFn(
      relayControlUrl(relayOrigin, 'https://client-identity.invalid/', { 'client-identity': 'forget-all' }),
      { method: 'POST', body: '', headers: [['content-type', 'text/plain']], credentials: 'omit', cache: 'no-store' },
    );
  } catch (error) {
    return { supported: false, reason: `the local relay did not answer (${String(error?.message ?? error).slice(0, 120)}): is it running?` };
  }
  try { await response.body?.cancel?.(); } catch { /* ignored */ }
  return keepsIdentities(response)
    ? { supported: true, reason: null }
    : { supported: false, reason: `the local relay does not advertise client-identity support (answer ${response.status}): update APK Lab Relay (v0.7.0+); the key was not sent` };
}

/** POSTs a PKCS#8 client identity + DER chain for `dest` (`host:port`) to APK Lab Relay. */
export async function registerClientIdentity({ relayOrigin, fetch: fetchFn = globalThis.fetch, dest, identity }) {
  const target = `https://${dest.replace(/:443$/, '')}/`;
  const body = JSON.stringify(identity ? { key: encodeBase64(identity.key), chain: identity.chain.map(encodeBase64) } : { chain: [] });
  const response = await fetchFn(
    relayControlUrl(relayOrigin, target, { 'client-identity': '1' }),
    { method: 'POST', body, headers: [['content-type', 'text/plain']], credentials: 'omit', cache: 'no-store' },
  );
  if (response.status !== 204) {
    const text = await response.text().catch(() => '');
    throw new Error(`the relay did not accept the client identity for ${dest}: ${response.status} ${text.slice(0, 200)}`);
  }
}

// ---------------------------------------------------------------------------------------------------------- UI status line
/**
 * Computes the Controls › Network › Client certificate (mTLS) pill & status line:
 * `{ state: 'off' | 'on' | 'ok' | 'warn' | 'error', label, text }`.
 */
export function clientIdentityStatus({ hosts = [], auto = false, relayOrigin = '', entries = null, now = Date.now() } = {}) {
  const list = Array.isArray(hosts) ? hosts : parseClientCertHosts(hosts);
  if (!list.length && !auto) {
    return { state: 'off', label: 'Off', text: 'mTLS off: no client certificate host is listed and automatic detection is off.' };
  }
  const scope = [auto ? 'automatic (the certificate the app itself supplies)' : null, list.length ? `for ${list.join(', ')}` : null].filter(Boolean).join(' and ');
  if (!relayOrigin) {
    return { state: 'warn', label: 'On, not working', text: `mTLS on, ${scope}, but APK Lab Relay is not connected: the browser cannot present a client certificate by itself.` };
  }
  const seen = entries ?? [];
  if (!seen.length) {
    return { state: 'on', label: auto && !list.length ? 'Automatic' : 'On, waiting', text: `mTLS on, ${scope}. Nothing used it yet: it works once the app opens an HTTPS request with a client certificate.` };
  }
  const day = (ms) => new Date(ms).toISOString().slice(0, 10);
  const validity = (entry) => entry.notAfter === null || entry.notAfter === undefined ? '' : entry.notAfter <= now ? `, EXPIRED on ${day(entry.notAfter)}` : `, valid until ${day(entry.notAfter)}`;
  const expired = (entry) => entry.notAfter !== null && entry.notAfter !== undefined && entry.notAfter <= now;
  const describe = (entry) => {
    const who = `${entry.alias ? `"${entry.alias}"` : 'the app'}${entry.subject ? ` (CN=${entry.subject}${validity(entry)})` : validity(entry) ? ` (${validity(entry).slice(2)})` : ''}`;
    const found = entry.auto ? ' [found by itself]' : '';
    if (entry.state === 'presented') return `${entry.dest}${found}: ${who} presented (${entry.uses} request${entry.uses === 1 ? '' : 's'})${entry.without ? `; other connections to it offered none (${entry.without})` : ''}`;
    if (entry.state === 'pending') return `${entry.dest}${found}: ${who}, handing to the relay`;
    if (entry.state === 'none') return `${entry.dest}: the app offered no certificate (${entry.detail})`;
    return `${entry.dest}${found}: ${who} NOT presented (${entry.detail})`;
  };
  const text = seen.map(describe).join('; ');
  if (seen.some((entry) => entry.state === 'failed' || entry.state === 'no-relay')) return { state: 'error', label: 'On, failing', text: `mTLS: ${text}.` };
  if (seen.some((entry) => expired(entry))) return { state: 'warn', label: 'Certificate expired', text: `mTLS: ${text}. The server refuses an expired certificate: the app has to renew it (as on a device).` };
  if (seen.some((entry) => entry.state === 'presented')) return { state: 'ok', label: seen.every((entry) => entry.auto || entry.state !== 'presented') ? 'Automatic, working' : 'On, working', text: `mTLS working: ${text}.` };
  if (seen.every((entry) => entry.state === 'none')) return { state: 'warn', label: 'On, no certificate', text: `mTLS on: ${text}.` };
  return { state: 'on', label: 'On, connecting', text: `mTLS: ${text}.` };
}
