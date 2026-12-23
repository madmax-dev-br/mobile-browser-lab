// The app's files in the Worker, read from the .ipa (or zipped .app) itself instead of one copy per file: the page posts the archive's bytes once and this
// map answers each path when the loader or the app reads it. A stored (uncompressed) entry is a view of the archive (no copy), checked against its CRC-32 the
// first time; a deflated one is expanded on its first read (and checked) and kept. A large bundle whose embedded frameworks the app never loads costs only
// the archive's own bytes. Same interface as the Map of path -> bytes it replaces (has, get, set, keys, size).
import { ZipArchive } from '../../lib/zip-archive.js';
import { FileZipArchive } from '../../lib/zip-file.js';
import { crc32, crc32Combine, inflateEntryGzipVerified } from '../../lib/zip-entry.js';

const INFLATE_SLOTS = 4;   // native expansions at once: each holds its compressed view and its output (a large app's binaries are tens to hundreds of MiB); with an inflate pool (`pool`, inflate-pool.mjs) the pool's size

export class ArchiveFiles {
  /** `bytes`: the archive; `prefix`: the app directory's path in it (Payload/<Name>.app/); `base`: the virtual path the app directory is mounted at. */
  constructor(bytes, prefix, base, { preloaded = null, onInflate = null } = {}) {   // `preloaded`: files an earlier Run of this app inflated, kept by the page: [{ path, crc, size, bytes }] (used only when the archive's own entry has the same CRC-32 and size); `onInflate(path, bytes)` hands each newly inflated file to the page for the next Run
    this.preloaded = new Map((preloaded ?? []).map((f) => [f.path, f])); this.onInflate = onInflate; this.native = true;   // `bytes`: the archive in memory (Uint8Array), or a File read by range (an archive over 1 GiB)
    this.zip = typeof bytes?.byteLength === 'number' && !(bytes instanceof Blob) ? new ZipArchive(bytes) : new FileZipArchive(bytes); this.names = new Map(); this.cache = new Map(); this.overrides = new Map(); this.stats = { stored: 0, inflated: 0, bytesExpanded: 0 };
    for (const n of this.zip.entries.keys()) if (n.startsWith(prefix) && !n.endsWith('/') && !n.includes('/__MACOSX/')) this.names.set(`${base}/${n.slice(prefix.length)}`, n);
  }
  get size() { return this.names.size; }
  has(path) { return this.names.has(path); }
  keys() { return this.names.keys(); }
  sizeOf(path) { const n = this.names.get(path); return n ? this.zip.entries.get(n).size : 0; }
  get(path) {
    if (this.overrides.has(path)) return this.overrides.get(path);
    const hit = this.cache.get(path); if (hit) return hit;
    const name = this.names.get(path); if (!name) return undefined;
    const e = this.zip.entries.get(name), range = this.zip.entryRange(name);
    let bytes;
    if (range.stored) {
      bytes = this.zip.rangeBytes(range.start, range.length);
      if (bytes.length !== e.size || crc32(bytes) !== e.crc) throw new Error(`the archive entry ${name} does not match its CRC-32`);
      this.stats.stored++;
    } else {
      const pre = this.preloaded.get(path);
      if (pre && pre.crc === e.crc && pre.size === e.size && pre.bytes?.length === e.size) {
        bytes = pre.bytes; this.preloaded.delete(path);
        if (pre.fromAnalysis) { this.stats.inflated++; this.stats.bytesExpanded += bytes.length; this.onInflate?.(path, e, bytes); }
        else { this.stats.preloaded = (this.stats.preloaded ?? 0) + 1; this.stats.bytesPreloaded = (this.stats.bytesPreloaded ?? 0) + bytes.length; }
      }   // inflated by an earlier Run or analysis: no inflate, no CRC pass
      else { bytes = this.zip.readEntrySync(name, e.size + 1); this.stats.inflated++; this.stats.bytesExpanded += bytes.length; this.onInflate?.(path, e, bytes); }
    }
    this.cache.set(path, bytes); if (this.dropped?.has(path)) { this.stats.rereads = (this.stats.rereads ?? 0) + 1; this.stats.bytesReread = (this.stats.bytesReread ?? 0) + bytes.length; this.onReread?.(path, bytes.length); }
    return bytes;
  }
  /** The same bytes as get(path), expanded with the browser's native deflate (DecompressionStream, off this thread) when the entry is deflated and `native` is on,
   *  so the dependency walk expands several of the app's binaries at once while the system image's reads go on; at most INFLATE_SLOTS at a time. The CPU
   *  path (get: lib/inflate.js) answers when native is off (?disable=appinflate), the browser has no DecompressionStream, or the entry is stored or kept.
   *  Both paths check the entry's CRC-32 and size, so the bytes are the same. */
  async ensure(path) {
    if (this.overrides.has(path) || this.cache.has(path)) return this.get(path);
    const name = this.names.get(path); if (!name) return undefined;
    const e = this.zip.entries.get(name), range = this.zip.entryRange(name), pre = this.preloaded.get(path);
    if (range.stored) {
      if (this.zip.file instanceof Blob && e.size >= 8 * 1048576 && this.poolFactory) {
        const pending = (this.pending ??= new Map()).get(path); if (pending) return pending;
        const job = (async () => {
          await this.slot();
          try {
            if (this.cache.has(path)) return this.cache.get(path);
            if (!this.pool) this.pool = this.poolFactory();
            if (this.pool && this.pool.size >= 2) {
              try {
                const nChunks = Math.min(this.pool.size, Math.ceil(e.size / (8 * 1048576)));
                const chunkSize = Math.ceil(e.size / nChunks);
                const jobs = [];
                for (let i = 0; i < nChunks; i++) {
                  const off = i * chunkSize, len = Math.min(chunkSize, e.size - off);
                  if (len <= 0) break;
                  jobs.push(this.pool.readStoredChunk({ source: this.zip.file, start: range.start + off, length: len }).then((r) => ({ off, len, ...r })));
                }
                const parts = await Promise.all(jobs);
                let combinedCrc = parts[0].crc;
                for (let i = 1; i < parts.length; i++) combinedCrc = crc32Combine(combinedCrc, parts[i].crc, parts[i].len);
                if (combinedCrc !== e.crc) throw new Error(`the archive entry ${name} does not match its CRC-32`);
                if (this.cache.has(path)) return this.cache.get(path);
                const out = new Uint8Array(e.size);
                for (const part of parts) out.set(part.bytes, part.off);
                this.cache.set(path, out); this.stats.stored++;
                return out;
              } catch (err) {
                if (/CRC-32/.test(err?.message ?? '')) throw err;
                /* fall back to synchronous path below */
              }
            }
            return this.get(path);
          } finally { this.unslot(); this.pending.delete(path); }
        })();
        this.pending.set(path, job); return job;
      }
      return this.get(path);
    }
    if (!this.native || typeof DecompressionStream !== 'function' || (pre && pre.crc === e.crc && pre.size === e.size)) return this.get(path);
    const pending = (this.pending ??= new Map()).get(path); if (pending) return pending;
    const job = (async () => {
      await this.slot();
      try {
        if (this.cache.has(path)) return this.cache.get(path);
        let bytes = null, checked = false;
        if (!this.pool && this.poolFactory && e.size > 4 * 1048576) this.pool = this.poolFactory();
        if (this.pool) {   // inflate-pool.mjs: expanded and checked (CRC-32, size) on an inflate Worker, read there from the archive's File; the engine thread's own path if that fails
          try { bytes = await this.pool.inflate({ source: this.zip.file instanceof Blob ? this.zip.file : this.zip.rangeBytes(range.start, range.length).slice(), start: range.start, length: range.length, size: e.size, crc: e.crc, name }); checked = true; this.stats.inflatedPool = (this.stats.inflatedPool ?? 0) + 1; }
          catch (error) { this.stats.poolFailures = (this.stats.poolFailures ?? 0) + 1; this.poolError ??= error?.message ?? String(error); bytes = null; }
          if (this.cache.has(path)) return this.cache.get(path);
        }
        if (!bytes) {
          const res = await inflateEntryGzipVerified(this.zip.rangeBytes(range.start, range.length), { name, size: e.size, crc: e.crc, limit: e.size + 1 });
          bytes = res.bytes;
          if (bytes.length !== e.size || res.crc !== e.crc) throw new Error(`the archive entry ${name} does not match its CRC-32`);
          checked = true;
        }
        if (!checked && (bytes.length !== e.size || crc32(bytes) !== e.crc)) throw new Error(`the archive entry ${name} does not match its CRC-32`);
        if (this.cache.has(path)) return this.cache.get(path);   // the CPU path expanded it meanwhile (a synchronous read during the walk)
        this.cache.set(path, bytes); this.stats.inflated++; this.stats.inflatedNative = (this.stats.inflatedNative ?? 0) + 1; this.stats.bytesExpanded += bytes.length; this.onInflate?.(path, e, bytes);
        return bytes;
      } finally { this.unslot(); this.pending.delete(path); }
    })();
    this.pending.set(path, job); return job;
  }
  slot() { this.busy ??= 0; if (this.busy < (this.pool?.size ?? INFLATE_SLOTS)) { this.busy++; return Promise.resolve(); } return new Promise((resolve) => (this.waiting ??= []).push(resolve)); }
  unslot() { const next = this.waiting?.shift(); if (next) next(); else this.busy--; }
  /** dyld released the image (vfs.release): the expanded copy is dropped; `exists` and `list` still answer, and a later read expands the entry from the archive again (counted in stats.rereads). */
  drop(path) { if (!this.names.has(path)) return 0; const n = this.cache.get(path)?.length ?? 0; this.cache.delete(path); this.overrides.delete(path); (this.dropped ??= new Set()).add(path); return this.cache.has(path) ? 0 : this.sizeOf(path); }
  set(path, bytes) { this.cache.delete(path); this.overrides.set(path, bytes); return this; }
}

/** The app's files of a folder import: each File is read when it is asked for (FileReaderSync, in a Worker), never all at once; a released file is read again from its File when asked for again (the same surface as ArchiveFiles). */
export class BlobFiles {
  constructor(blobs, base) {
    this.base = base; this.blobs = new Map(); this.cache = new Map(); this.sync = new FileReaderSync(); this.stats = { stored: 0, inflated: 0, bytesExpanded: 0, rereads: 0, bytesReread: 0 };
    for (const { path, blob } of blobs) this.blobs.set(`${base}/${path}`, blob);
  }
  get size() { return this.blobs.size; }
  has(path) { return this.blobs.has(path); }
  keys() { return this.blobs.keys(); }
  sizeOf(path) { return this.blobs.get(path)?.size ?? 0; }
  get(path) {
    const hit = this.cache.get(path); if (hit) return hit;
    const blob = this.blobs.get(path); if (!blob) return undefined;
    const bytes = new Uint8Array(this.sync.readAsArrayBuffer(blob)); this.stats.inflated++; this.stats.bytesExpanded += bytes.length;
    if (this.dropped?.has(path)) { this.stats.rereads++; this.stats.bytesReread += bytes.length; this.onReread?.(path, bytes.length); }
    this.cache.set(path, bytes); return bytes;
  }
  drop(path) { if (!this.blobs.has(path)) return 0; const had = this.cache.get(path)?.length ?? 0; this.cache.delete(path); (this.dropped ??= new Set()).add(path); return had; }
  set() { return this; }
}
