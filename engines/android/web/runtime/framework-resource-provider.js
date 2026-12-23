import { FrameworkXmlProvider } from './framework-xml-provider.js?v=c69b9d5d6e0e';
import { AndroidResources } from './android-resources.js?v=c69b9d5d6e0e';
import { inflateRaw } from './inflate.js?v=c69b9d5d6e0e';
import { crc32 } from './zip-entry.js?v=c69b9d5d6e0e';

const MAX_DATA_BYTES = 64 * 1024 * 1024;
const utf8 = new TextDecoder('utf-8', { fatal: true });
export async function gunzipBounded(compressed, limit, label) {
  if (compressed.length >= 18 && compressed[0] === 0x1f && compressed[1] === 0x8b && compressed[2] === 0x08 && (compressed[3] & 0xe0) === 0) {
    try {
      const flg = compressed[3];
      let at = 10;
      if (flg & 4) { if (at + 2 > compressed.length - 8) throw new Error('truncated'); const xlen = compressed[at] | (compressed[at + 1] << 8); at += 2 + xlen; }
      if (flg & 8) { while (at < compressed.length - 8 && compressed[at] !== 0) at++; at++; }
      if (flg & 16) { while (at < compressed.length - 8 && compressed[at] !== 0) at++; at++; }
      if (flg & 2) at += 2;
      if (at <= compressed.length - 8) {
        const view = new DataView(compressed.buffer, compressed.byteOffset + compressed.length - 8, 8);
        const expectedCrc = view.getUint32(0, true), isize = view.getUint32(4, true);
        if (isize > limit) throw new Error(`${label} exceeds limit`);
        const out = inflateRaw(compressed.subarray(at, compressed.length - 8), isize);
        if (out.length === isize && crc32(out) === expectedCrc) return out;
      }
    } catch (error) {
      if (error.message === `${label} exceeds limit`) throw error;
    }
  }
  if (typeof DecompressionStream !== 'function') throw new Error(`${label} requires gzip DecompressionStream`);
  return boundedBytes(new Response(new Blob([compressed]).stream().pipeThrough(new DecompressionStream('gzip'))), limit, label);
}
async function boundedBytes(response, limit, label) {
  if (!response.ok) throw new Error(`${label}: HTTP ${response.status}`);
  if (Number(response.headers?.get('content-length')) > limit) throw new Error(`${label} exceeds ${limit} bytes`);
  if (!response.body?.getReader) { const bytes = new Uint8Array(await response.arrayBuffer()); if (bytes.length > limit) throw new Error(`${label} exceeds limit`); return bytes; }
  const reader = response.body.getReader(), chunks = []; let length = 0;
  while (true) { const { value, done } = await reader.read(); if (done) break; length += value.byteLength; if (length > limit) { await reader.cancel(); throw new Error(`${label} exceeds limit`); } chunks.push(value); }
  const bytes = new Uint8Array(length); let at = 0; for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.byteLength; } return bytes;
}
async function digest(bytes) {
  if (!globalThis.crypto?.subtle) throw new Error('Framework resource integrity requires Web Crypto');
  if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
    const pre = globalThis.__apkBootstrapDigests?.get(bytes.buffer);
    if (pre !== undefined) { globalThis.__apkBootstrapDigests.delete(bytes.buffer); return pre; }
  }
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  let s = ''; for (let i = 0; i < d.length; i++) s += (d[i] < 16 ? '0' : '') + d[i].toString(16);
  return s;
}

/** A licensed, partial resource data profile. It contains no SDK class stubs or image assets. */
export class FrameworkResourceProvider {
  constructor({ data = null, metadata = null, url = null, provenanceURL = null, xmlIndexURL = null, xmlDataURL = null, xmlProvider = null, ninePatchURL = undefined, inflatePool = null, fetchImpl = globalThis.fetch?.bind(globalThis) } = {}) {
    this.data = data; this.metadata = metadata; this.url = url; this.provenanceURL = provenanceURL; this.inflatePool = inflatePool; this.fetch = typeof fetchImpl === 'function' ? fetchImpl.bind(globalThis) : fetchImpl; this.pending = null; this.ninePatchURL = ninePatchURL !== undefined ? ninePatchURL : url ? (() => { try { return new URL('framework-ninepatch.json.gz', url instanceof URL ? url : new URL(String(url), globalThis.location?.href)); } catch { return null; } })() : null; this.xmlIndexURL = xmlIndexURL; this.xmlDataURL = xmlDataURL; this.xmlProvider = xmlProvider;
  }
  load({ onProgress } = {}) { return this.pending ??= this.loadOnce(onProgress); }
  async loadOnce(onProgress) {
    onProgress?.({ phase: 'framework-resources', completed: 0, total: 1, message: 'Reading original framework resource data' });
    let data = this.data, metadata = this.metadata || {}, sha256 = null;
    // the 9-patch and framework XML data are requested now so their downloads overlap the resource table fetch and parse (failures stay where they were reported, below)
    const fetchSafe = url => url && typeof this.fetch === 'function' ? Promise.resolve().then(() => this.fetch(url)).then(response => ({ response }), error => ({ error })) : null;
    const getPool = () => (typeof this.inflatePool === 'function' ? this.inflatePool() : this.inflatePool);
    const ninePatchResponse = fetchSafe(this.ninePatchURL);
    const xmlIndexResponse = !this.xmlProvider && this.xmlIndexURL && this.xmlDataURL ? fetchSafe(this.xmlIndexURL) : null;
    const xmlDataResponse = !this.xmlProvider && this.xmlIndexURL && this.xmlDataURL ? fetchSafe(this.xmlDataURL) : null;
    // Kick off helper-Worker gunzip of 9-patch and framework XML right after their fetches resolve so they overlap framework-resources JSON.parse and AndroidResources.fromJSON.
    const ninePatchReady = ninePatchResponse ? ninePatchResponse.then(async fetched => {
      if (fetched.error) throw fetched.error;
      const compressed = await boundedBytes(fetched.response, 4 * 1024 * 1024, 'Framework 9-patch data');
      const pool = getPool();
      if (compressed[0] === 0x1f && compressed[1] === 0x8b && pool?.available) {
        try { return (await pool.gunzip(compressed, { limit: 16 * 1024 * 1024, label: 'Expanded framework 9-patch data' })).bytes; } catch { /* fall through */ }
      }
      return compressed[0] === 0x1f && compressed[1] === 0x8b ? gunzipBounded(compressed, 16 * 1024 * 1024, 'Expanded framework 9-patch data') : compressed;
    }).then(bytes => ({ bytes }), error => ({ error })) : null;
    const xmlDataReady = xmlDataResponse ? xmlDataResponse.then(async fetched => {
      if (fetched.error) throw fetched.error;
      const compressed = await boundedBytes(fetched.response, 4 * 1024 * 1024, 'Framework XML data');
      const pool = getPool();
      if (compressed[0] === 0x1f && compressed[1] === 0x8b && pool?.available) {
        try {
          const res = await pool.gunzip(compressed, { limit: 16 * 1024 * 1024, label: 'Framework XML expanded data', digest: true, compressedDigest: true });
          return { compressed, bytes: res.bytes, sha256: res.sha256, compressedSha256: res.compressedSha256 };
        } catch { /* fall through to xmlProvider fallback */ }
      }
      return { compressed, bytes: null, sha256: null, compressedSha256: null };
    }).then(value => ({ value }), error => ({ error })) : null;
    let binaryBytes = null;
    if (!data) {
      if (!this.url || !this.provenanceURL || typeof this.fetch !== 'function') throw new Error('Framework resources need injected data or local asset and provenance URLs');
      const [provenanceResponse, dataResponse] = await Promise.all([this.fetch(this.provenanceURL), this.fetch(this.url)]);   // together: one round trip
      metadata = JSON.parse(utf8.decode(await boundedBytes(provenanceResponse, 1024 * 1024, 'Framework resource provenance')));
      const rawUrl = String(this.url).split('?')[0];
      if (rawUrl.endsWith('.bin') && typeof metadata.binarySha256 === 'string') {
        const bytes = await boundedBytes(dataResponse, 16 * 1024 * 1024, 'Framework resource binary data');
        if (metadata.binaryBytes != null && bytes.length !== metadata.binaryBytes) throw new Error('Original framework resource binary size mismatch');
        sha256 = await digest(bytes);
        if (sha256 !== metadata.binarySha256) throw new Error('Original framework resource binary SHA-256 mismatch');
        binaryBytes = bytes;
      } else {
        const compressed = await boundedBytes(dataResponse, 16 * 1024 * 1024, 'Framework resource data');
        const pool = getPool();
        let bytes = compressed;
        if (rawUrl.endsWith('.gz') && compressed[0] === 0x1f && compressed[1] === 0x8b) {
          if (pool?.available) {
            try { const res = await pool.gunzip(compressed, { limit: MAX_DATA_BYTES, label: 'Expanded framework resource data', digest: true }); bytes = res.bytes; sha256 = res.sha256; }
            catch { bytes = await gunzipBounded(compressed, MAX_DATA_BYTES, 'Expanded framework resource data'); }
          } else {
            bytes = await gunzipBounded(compressed, MAX_DATA_BYTES, 'Expanded framework resource data');
          }
        }
        sha256 ??= await digest(bytes);
        if (sha256 !== metadata.sha256) throw new Error('Original framework resource JSON SHA-256 mismatch');
        data = JSON.parse(utf8.decode(bytes));
      }
    }
    const table = binaryBytes ? AndroidResources.fromBinary(binaryBytes, { sourceCookie: 2 }) : AndroidResources.fromJSON(data, { sourceCookie: 2, ownData: !this.data });
    data = null; binaryBytes = null;
    const result = { table, metadata: { ...metadata, enabled: true, selectedUniqueResourceIds: table.entries.size, sha256: sha256 || null, integrity: sha256 ? 'verified-SHA-256' : 'injected-object', executable: false, selectedProfile: 'unqualified-original-variants-only' } };
    let xmlProvider = typeof this.xmlProvider === 'function' ? this.xmlProvider(table) : this.xmlProvider;
    if (!xmlProvider && this.xmlIndexURL && this.xmlDataURL) xmlProvider = new FrameworkXmlProvider({ table, indexURL: this.xmlIndexURL, dataURL: this.xmlDataURL, sourceArscSha256: metadata.sourceArscSha256 || null, fetchImpl: this.fetch, indexResponse: xmlIndexResponse, dataResponse: xmlDataResponse, preExpandedData: xmlDataReady, inflatePool: this.inflatePool });
    if (xmlProvider) { if (!xmlProvider.table) xmlProvider.table = table; const xml = await xmlProvider.load(); result.getXml = xml.getXml; result.metadata.xml = xml.metadata; }
    // Optional compiled framework 9-patch PNGs (mdpi): bytes expanded asynchronously, parsed lazily on first read of table.ninePatch.
    if (ninePatchReady) {
      try {
        const fetched = await ninePatchReady; if (fetched.error) throw fetched.error;
        let rawBytes = fetched.bytes;
        Object.defineProperty(table, 'ninePatch', {
          configurable: true,
          enumerable: true,
          get() {
            let map;
            try {
              const parsed = JSON.parse(utf8.decode(rawBytes)); rawBytes = null;
              if (parsed.schemaVersion !== 1 || !Array.isArray(parsed.entries) || parsed.density !== 160) throw new Error('Invalid framework 9-patch data');
              map = new Map(parsed.entries.map(entry => {
                let raw = entry.data, decoded = null;
                return [entry.id >>> 0, {
                  name: entry.name,
                  path: entry.path,
                  get bytes() {
                    if (decoded === null) { const binary = atob(raw); decoded = Uint8Array.from(binary, c => c.charCodeAt(0)); raw = null; }
                    return decoded;
                  },
                }];
              }));
              result.metadata.ninePatch = { entries: map.size, density: 160 };
            } catch (error) {
              rawBytes = null; map = new Map();
              result.metadata.ninePatch = { entries: 0, error: String(error.message || error) };
            }
            Object.defineProperty(table, 'ninePatch', { value: map, writable: true, enumerable: true, configurable: true });
            return map;
          },
          set(v) { Object.defineProperty(table, 'ninePatch', { value: v, writable: true, enumerable: true, configurable: true }); },
        });
        result.metadata.ninePatch = { lazy: true, density: 160 };
      } catch (error) { result.metadata.ninePatch = { entries: 0, error: String(error.message || error) }; }
    }
    onProgress?.({ phase: 'framework-resources', completed: 1, total: 1, message: `Framework data ready: ${table.entries.size} original IDs` });
    return result;
  }
}
