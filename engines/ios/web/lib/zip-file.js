// A ZIP archive read BY RANGE from a File, in a Worker (FileReaderSync): the central directory and each entry are read from the file when they are asked for, so no buffer of the whole archive exists and the
// archive can be larger than 1 GiB (ZIP64 included: more than 65,535 entries, sizes and offsets above 4 GiB). The same surface as APKArchive (lib/zip-archive.js) where the lab uses it: entries, entryRange,
// rangeBytes, readEntrySync, extract, extractPrefix. Entries are checked against their CRC-32 and size as they are read, exactly as APKArchive does.
import { APKError } from './apk-error.js';
import { inflateRaw } from './inflate.js';
import { crc32, inflateEntryGzipVerified } from './zip-entry.js';

const fail = (message) => { throw new APKError(message); };
const utf8 = new TextDecoder('utf-8', { fatal: true });
function decodeNameFast(bytes, start, len) {
  let ascii = true;
  for (let i = 0; i < len; i++) { if (bytes[start + i] >= 0x80) { ascii = false; break; } }
  if (!ascii) return utf8.decode(bytes.subarray(start, start + len));
  if (len <= 128) {
    let s = '';
    for (let i = 0; i < len; i++) s += String.fromCharCode(bytes[start + i]);
    return s;
  }
  return String.fromCharCode.apply(null, bytes.subarray(start, start + len));
}
const MAX_NAMES = 64 * 1024 * 1024;
export const rangeReadingAvailable = () => typeof FileReaderSync === 'function';

export class FileZipArchive {
  constructor(file) {
    if (!rangeReadingAvailable()) fail('reading an archive by range needs FileReaderSync (a Worker)');
    this.file = file; this.sync = new FileReaderSync(); this.size = file.size;
    if (this.size < 22) fail('Invalid archive size: a ZIP is at least 22 bytes');
    const tailLen = Math.min(this.size, 65557 + 20 + 56 + 22), tailStart = this.size - tailLen, tail = this.rangeBytes(tailStart, tailLen), dv = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
    let end = -1; for (let p = tailLen - 22; p >= 0; p--) if (dv.getUint32(p, true) === 0x06054b50 && p + 22 + dv.getUint16(p + 20, true) === tailLen) { end = p; break; }
    if (end < 0) fail('Invalid archive: ZIP central directory not found');
    let count = dv.getUint16(end + 10, true), cdSize = dv.getUint32(end + 12, true), cdStart = dv.getUint32(end + 16, true);
    if (dv.getUint16(end + 4, true) || dv.getUint16(end + 6, true)) fail('Unsupported ZIP layout: multiple volumes');
    this.zip64 = false;
    if ((count === 0xffff || cdSize === 0xffffffff || cdStart === 0xffffffff) && end >= 20 && dv.getUint32(end - 20, true) === 0x07064b50) {   // ZIP64: the end record points to the ZIP64 end record
      const z64At = Number(dv.getBigUint64(end - 20 + 8, true)), z = this.rangeBytes(z64At, 56), zv = new DataView(z.buffer, z.byteOffset, z.byteLength);
      if (zv.getUint32(0, true) !== 0x06064b50) fail('Malformed ZIP64 end record');
      count = Number(zv.getBigUint64(32, true)); cdSize = Number(zv.getBigUint64(40, true)); cdStart = Number(zv.getBigUint64(48, true)); this.zip64 = true;
    }
    if (!count || cdStart + cdSize > this.size) fail('Malformed archive central directory');
    const cd = this.rangeBytes(cdStart, cdSize), b = new DataView(cd.buffer, cd.byteOffset, cd.byteLength);
    this.entries = new Map(); this.directoryStart = cdStart; let p = 0, names = 0;
    for (let i = 0; i < count; i++) {
      if (p + 46 > cd.length || b.getUint32(p, true) !== 0x02014b50) fail('Malformed archive central directory entry');
      const flags = b.getUint16(p + 8, true), method = b.getUint16(p + 10, true), crc = b.getUint32(p + 16, true); let compressed = b.getUint32(p + 20, true), size = b.getUint32(p + 24, true), offset = b.getUint32(p + 42, true);
      const nameSize = b.getUint16(p + 28, true), extra = b.getUint16(p + 30, true), comment = b.getUint16(p + 32, true); names += nameSize;
      if (!nameSize || nameSize > 4096 || names > MAX_NAMES) fail('ZIP filenames exceed bounds');
      const name = decodeNameFast(cd, p + 46, nameSize);
      if (compressed === 0xffffffff || size === 0xffffffff || offset === 0xffffffff) {   // ZIP64 extended information: the fields that did not fit, in this order
        let q = p + 46 + nameSize; const stop = q + extra; let found = false;
        while (q + 4 <= stop) { const id = b.getUint16(q, true), len = b.getUint16(q + 2, true); if (id === 0x0001) { let r = q + 4; if (size === 0xffffffff) { size = Number(b.getBigUint64(r, true)); r += 8; } if (compressed === 0xffffffff) { compressed = Number(b.getBigUint64(r, true)); r += 8; } if (offset === 0xffffffff) { offset = Number(b.getBigUint64(r, true)); r += 8; } found = true; this.zip64 = true; break; } q += 4 + len; }
        if (!found) fail(`ZIP64 entry without its extended information: ${name}`);
      }
      if (this.entries.has(name)) fail(`Duplicate ZIP entry: ${name}`);
      this.entries.set(name, { name, flags, method, crc, compressed, size, offset });
      p += 46 + nameSize + extra + comment;
    }
  }
  /** `length` bytes of the file from `start`, read synchronously (a Worker only), as a fresh Uint8Array. */
  rangeBytes(start, length) { if (start < 0 || length < 0 || start + length > this.size) fail('ZIP range beyond the end of the archive'); return new Uint8Array(this.sync.readAsArrayBuffer(this.file.slice(start, start + length))); }
  /** Where an entry's data sits: { entry, start } after the local header's own checks. */
  locate(name) {
    const e = this.entries.get(name); if (!e) fail(`Archive is missing ${name}`);
    if (e._dataStart !== undefined) return { entry: e, start: e._dataStart };
    if (e.flags & 1) fail(`Encrypted ZIP entry is unsupported: ${name}`);
    if (![0, 8].includes(e.method)) fail(`Unsupported ZIP compression ${e.method}: ${name}`);
    const head = this.rangeBytes(e.offset, Math.min(30 + 4096 + 512, this.size - e.offset)), dv = new DataView(head.buffer, head.byteOffset, head.byteLength);
    if (dv.getUint32(0, true) !== 0x04034b50 || dv.getUint16(8, true) !== e.method || (dv.getUint16(6, true) & 1)) fail(`Malformed archive local entry: ${name}`);
    const nameSize = dv.getUint16(26, true), extra = dv.getUint16(28, true);
    if (30 + nameSize > head.length || decodeNameFast(head, 30, nameSize) !== name) fail(`ZIP local filename mismatch: ${name}`);
    const start = e.offset + 30 + nameSize + extra; if (start + e.compressed > this.directoryStart) fail(`ZIP entry overlaps central directory: ${name}`);
    e._dataStart = start;
    return { entry: e, start };
  }
  /** Random-access byte range of a stored entry (null for deflated entries). */
  extractRange(name, offset, length) {
    const { entry: e, start } = this.locate(name);
    if (e.method !== 0) return null;
    const off = Math.max(0, Math.min(offset, e.size));
    const want = Math.max(0, Math.min(length, e.size - off));
    return this.rangeBytes(start + off, want);
  }
  entryRange(name) { const { entry, start } = this.locate(name); return { stored: entry.method === 0, start, length: entry.compressed }; }
  payload(name) { const { entry, start } = this.locate(name); return { entry, start, compressed: this.rangeBytes(start, entry.compressed) }; }
  readEntrySync(name, limit) {
    const e = this.entries.get(name); if (!e) fail(`Archive is missing ${name}`);
    if (!Number.isSafeInteger(limit) || limit < 0) fail('ZIP extraction requires a nonnegative byte limit');
    if (e.size > limit) fail(`${name} exceeds ${Math.round(limit / 1024 / 1024)} MiB limit`);
    const { compressed } = this.payload(name); let data;
    if (e.method === 0) data = compressed; else { try { data = inflateRaw(compressed, e.size); } catch (error) { fail(`Unable to decompress ${name}: ${error.message}`); } }
    if (data.length !== e.size || crc32(data) !== e.crc) fail(`ZIP entry size/CRC mismatch: ${name}`);
    return data;
  }
  /** The entry's bytes, checked against its CRC-32 and size as readEntrySync's are; a deflated entry is expanded by the browser's deflate (DecompressionStream, several times
   *  faster than lib/inflate.js), the CPU path where the browser has none. */
  async extract(name, limit) {
    const e = this.entries.get(name); if (!e) fail(`Archive is missing ${name}`);
    if (e.method !== 8 || e.size <= 32768 || typeof DecompressionStream !== 'function') return this.readEntrySync(name, limit);
    if (!Number.isSafeInteger(limit) || limit < 0) fail('ZIP extraction requires a nonnegative byte limit');
    if (e.size > limit) fail(`${name} exceeds ${Math.round(limit / 1024 / 1024)} MiB limit`);
    const { compressed } = this.payload(name);
    const { bytes: data, crc } = await inflateEntryGzipVerified(compressed, { name, size: e.size, crc: e.crc, limit });
    if (data.length !== e.size || crc !== e.crc) fail(`ZIP entry size/CRC mismatch: ${name}`);
    return data;
  }
  /** The first `n` bytes of an entry (all of it when it is smaller) without expanding the rest: a stored entry is a range of the file; a deflated one is expanded by the
   *  browser's deflate as a stream read from the file and stopped once `n` bytes came out. The bytes are the entry's own (a whole entry is checked against its CRC-32 and
   *  size as extract's are; a part, like a stored entry's part, is not). The CPU path (the whole entry expanded, then cut) where the browser has no DecompressionStream. */
  async extractHead(name, n) {
    const { entry: e, start } = this.locate(name), want = Math.max(0, Math.min(n, e.size));
    if (e.method === 0) return this.rangeBytes(start, want);
    if (want >= e.size || typeof DecompressionStream !== 'function' || typeof this.file.slice !== 'function') return (await this.extract(name, Math.max(e.size, 0) + 1)).subarray(0, want);
    const reader = this.file.slice(start, start + e.compressed).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader(), out = new Uint8Array(want); let at = 0;
    try {
      while (at < want) { const { value, done } = await reader.read(); if (done) break; const take = Math.min(value.length, want - at); out.set(value.subarray(0, take), at); at += take; }
    } catch (error) { fail(`Unable to decompress ${name}: ${error.message ?? error}`); }
    finally { reader.cancel().catch(() => {}); }
    if (at !== want) fail(`ZIP entry shorter than its declared size: ${name}`);
    return out;
  }
  async extractPrefix(name, limit = 64) { return this.extractHead(name, limit); }
}
