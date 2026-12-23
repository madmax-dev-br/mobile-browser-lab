// The system image as the Worker sees it: a static directory (runtime/system-image/<install path>) with a generated manifest { files: { path: { size, sha256, installName,
// gzSize?, brSize?, onDemand?, symbols? } }, release: {...} }.
// A file is fetched only when the loader needs it (ensure(): the dependency walk of the app, before dyld runs; the walk fetches the libraries of one level at once),
// with progress, checked against its sha256 and kept in the Cache API under a key made of the hash, so a second run (or another page of the same origin) reads it
// from disk and the network sees nothing. Nothing leaves the page's origin.
// Compressed forms (a static host that cannot send Content-Encoding, such as GitHub Pages): where the manifest lists `<file>.br` (brSize) and this browser's
// DecompressionStream offers 'brotli', that is fetched; else `<file>.gz` (gzSize) through DecompressionStream('gzip'), or through the page's own inflate where
// DecompressionStream is missing; else the file itself. Every path ends at the same check of size and sha256 of the uncompressed bytes, so the loader receives the
// same bytes whichever path ran (stats.fetched says which). A compressed form that is absent or broken falls back to the file itself, said in the trace.
// dyld and ICU also ask for bytes synchronously (vfs): bytes() answers from what was fetched, and for a file the walk could not know (an ICU item a locale needs, a
// dlopen of a path chosen at run time, a symbol sidecar when an address is named) uses a synchronous XMLHttpRequest, which a Worker may use, decoded and checked
// in-line (sync-codec.mjs); that is recorded in stats.syncFetches, written to the Cache API, and the on-demand files a run read are fetched from the cache
// before the next run starts (a warm run asks the network for nothing).
// The whole closure at once (prefetch): the manifest records each library's system-image dependencies (`deps`, macho/tools/sysimage-deps.mjs) and the roots every
// app maps (`common`). prefetch(paths) starts every library of their closure that is neither loaded nor in the Cache API, a few requests in flight (6 by
// default), lowest priority after what dyld asks for. Each download is decoded, checked like any other and written to the Cache API, then dropped: the Worker
// holds no library dyld has not reached (with no Cache API it holds only the compressed bytes and decodes them when dyld asks). ensure() of a file being
// prefetched waits for that download instead of starting a second one, and one still queued is fetched at once. The same check of size and sha256 runs
// whichever path brought the bytes; stats.fetched says which (`prefetched`). The page warms the Cache API the same way while the visitor chooses an app
// (sysimage-warm.mjs, Controls › Execution › Advanced): a download it still has in flight is waited for here (BroadcastChannel), never fetched twice.
import { selectArm64 } from './runtime/macho/macho.js';
import { gunzip, sha256Hex } from './sync-codec.mjs';

export const CACHE_NAME = 'ios-lab-system-image-v1', WARM_CHANNEL = 'ios-lab-system-image-warm';
const LC_LOAD_DYLIB = 0xc, LC_ID_DYLIB = 0xd, LC_RPATH = 0x8000001c, DEP_KINDS = { 0xc: 'load', 0x80000018: 'weak', 0x8000001f: 'reexport', 0x80000023: 'upward', 0x20: 'lazy' };
const text = new TextDecoder();

/** The load commands the dependency walk needs (dependent libraries, rpaths, install name) of the arm64 slice of a Mach-O file. No segments are mapped, nothing is fixed up. */
export function readDependencies(bytes) {
  const { bytes: thin } = selectArm64(bytes), dv = new DataView(thin.buffer, thin.byteOffset, thin.byteLength);
  const out = { installName: null, dylibs: [], rpaths: [] }, ncmds = dv.getUint32(16, true), cstr = (at, end) => { let e = at; while (e < end && thin[e] !== 0) e++; return text.decode(thin.subarray(at, e)); };
  for (let i = 0, o = 32; i < ncmds; i++) {
    const cmd = dv.getUint32(o, true), size = dv.getUint32(o + 4, true);
    if (DEP_KINDS[cmd]) out.dylibs.push({ name: cstr(o + dv.getUint32(o + 8, true), o + size), kind: DEP_KINDS[cmd] });
    else if (cmd === LC_ID_DYLIB) out.installName = cstr(o + dv.getUint32(o + 8, true), o + size);
    else if (cmd === LC_RPATH) out.rpaths.push(cstr(o + dv.getUint32(o + 8, true), o + size));
    o += size;
  }
  void LC_LOAD_DYLIB; return out;
}

/** Why a manifest serves only the release configuration (null when it serves both): `served.configuration` or a shared entry the release overlay replaces marked notPublished. */
export function releaseOnly(manifest) {
  if (/release only/i.test(manifest?.served?.configuration ?? '')) return manifest.served.configuration;
  const p = Object.entries(manifest?.files ?? {}).find(([, e]) => e?.notPublished)?.[0];
  return p ? `${p} is not published` : null;
}
const hex = (buffer) => [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, '0')).join('');
const canDecompress = (format) => { try { new DecompressionStream(format); return true; } catch { return false; } };
const isGzip = (b) => b.length >= 2 && b[0] === 0x1f && b[1] === 0x8b;
/** The cache key of a file of the system image whose directory is `base`: the same for the Worker and the page's warm-up. */
export const cacheKeyOf = (base, sha256) => new Request(new URL(`.by-hash/${sha256}`, base).href);
/**
 * The closure of `roots` over `files[path].deps` (canonical paths), in the order dyld maps them (macho/dyld.js loadDependenciesStreaming): the roots, then for
 * each one all its direct dependents not seen yet, then each of those in turn; files without `deps` end the walk there.
 */
export function closureOf(files, roots) {
  const canon = (p) => files[p]?.link ?? p, seen = new Set(), order = [];
  const level = (paths) => { const fresh = []; for (const p0 of paths) { const p = canon(p0); if (!seen.has(p) && files[p]) { seen.add(p); order.push(p); fresh.push(p); } } return fresh; };
  const visit = (p) => { for (const d of level(files[p].deps ?? [])) visit(d); };
  for (const p of level(roots)) visit(p);
  return order;
}
/** The manifest's files of one configuration ('release' lays the release variants, their own deps included, over the shared entries), as SystemImage.init does. */
export function configFiles(manifest, config) {
  const files = { ...manifest.files };
  if (config === 'release') for (const [p, e] of Object.entries(manifest.release ?? {})) { const was = files[p]; files[p] = { ...e, installName: was?.installName ?? null, variant: 'release' }; }
  return files;
}

/**
 * The system image's manifest at `base`: its core part and its on-demand part (fetched at once; the second merged by SystemImage.init) when `core` names one
 * (tools/split-sysimage-manifest.mjs, named by engines/manifest.json binary.systemImageManifest), else manifest.json; each revalidated (no-cache).
 * Resolves to { manifest, onDemand: Promise | null, how }; a core part that cannot be read falls back to manifest.json.
 */
export async function fetchManifest(base, core = null) {
  if (core && core !== 'manifest.json') {
    try {
      const response = await fetch(new URL(core, base), { cache: 'no-cache' });
      if (response.ok) {
        const manifest = await response.json(), partPath = manifest.onDemandPart?.path ?? null;
        if (typeof manifest.of === 'string' && manifest.files) {
          const onDemand = partPath ? fetch(new URL(partPath, base), { cache: 'no-cache' }).then((r) => (r.ok ? r.json() : null)) : null; onDemand?.catch(() => {});
          return { manifest, onDemand: onDemand ?? Promise.resolve({ of: manifest.of, files: {} }), how: `${core}${partPath ? ` and ${partPath}` : ''}` };
        }
      }
    } catch { /* manifest.json below */ }
  }
  const response = await fetch(new URL('manifest.json', base), { cache: 'no-cache' });
  if (!response.ok) throw new Error(`the system image manifest ${new URL('manifest.json', base).pathname} answered ${response.status}: run tools/sync-binary-engine.sh`);
  return { manifest: await response.json(), onDemand: null, how: 'manifest.json' };
}

/** Reads a stream into exactly `size` bytes (null: whatever length), counting each chunk with `count`. */
async function collect(stream, size, what) {
  const reader = stream.getReader(), chunks = []; let out = size === null ? null : new Uint8Array(size), received = 0;
  for (;;) {
    const { done, value } = await reader.read(); if (done) break;
    if (out) { if (received + value.length > size) throw new Error(`${what} is larger than the manifest says (${size} bytes)`); out.set(value, received); } else chunks.push(value);
    received += value.length;
  }
  if (!out) { out = new Uint8Array(received); let at = 0; for (const c of chunks) { out.set(c, at); at += c.length; } }
  else if (received !== size) throw new Error(`${what}: ${received} bytes, the manifest says ${size}`);
  return out;
}

export class SystemImage {
  /**
   * `base`: URL of the system-image directory (ending in /). `onProgress({ path, received, total, files, done })` while files stream in (bytes as transferred).
   * `encodings`: which compressed forms may be used ({ br, gz } booleans; default: what the manifest lists), `nativeDecompression: false` forces the page's own inflate.
   */
  constructor(base, { onProgress = () => {}, onEvent = () => {}, encodings = { br: true, gz: true }, nativeDecompression = true, sharedTcacheBlobs = null, sharedSystemBytes = null, deferCachePuts = false, preopenedCache = null, isBusy = null } = {}) {
    this.base = base; this.onProgress = onProgress; this.onEvent = onEvent;
    this.sharedTcacheBlobs = sharedTcacheBlobs;
    this.sharedSystemBytes = sharedSystemBytes;
    this.preopenedCache = preopenedCache; this.cacheKeys = null; this.isBusy = isBusy;
    this.deferCachePuts = deferCachePuts === true; this.pendingPutQueue = []; this.pendingPutBytes = 0; this.deferredBySha = new Map(); this.deferPutTimer = null; this.putActive = 0; this.putStreamQueue = [];
    this.files = {}; this.dirs = new Set(); this.loaded = new Map(); this.sidecars = new Map(); this.onDemandRead = new Set(); this.warmed = new Set(); this.handed = new Set();   // path -> Uint8Array; sidecar path -> entry; handed: the paths bytes() gave the loader
    this.native = { br: nativeDecompression && canDecompress('brotli'), gz: nativeDecompression && canDecompress('gzip') };
    this.allowed = encodings;
    this.progress = { received: 0, total: 0, files: 0, done: 0 };
    this.prefetchJobs = new Map(); this.prefetchSettled = new Set(); this.prefetchQueue = []; this.prefetchQueued = new Set(); this.prefetchActive = 0; this.prefetchConcurrency = 2; this.prefetchEpoch = 0; this.heldCompressed = new Map(); this.prefetchedNet = new Map();
    this.tcacheQueue = []; this.tcacheActive = 0; this.tcacheConcurrency = 2;
    this.largeDecompActive = 0; this.largeDecompLimit = 2; this.largeDecompQueue = [];
    this.prefetchedReady = new Map(); this.prefetchedReadyBytes = 0; this.pendingPuts = new Set();
    this.prefetchStats = { started: 0, network: 0, cache: 0, failed: 0, waitedForPage: 0, peakInFlight: 0, bytesHeldPeak: 0 };
    const isLoopback = /^(?:https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::|\/)|file:\/\/)/.test(String(base)) && !/[?&]verify=1\b/.test(globalThis.location?.search ?? '');
    this.stats = { prefetch: this.prefetchStats, fetched: [], networkBytes: 0, transferBytes: 0, cacheBytes: 0, networkFiles: 0, cacheFiles: 0, syncFetches: [], cacheAvailable: true, verified: !isLoopback && typeof crypto?.subtle?.digest === 'function', decompression: { brotli: this.native.br ? 'DecompressionStream' : 'not offered by this browser', gzip: this.native.gz ? 'DecompressionStream' : 'the page\'s own inflate (lib/inflate.js)' }, fallbacks: [] };
  }
  /** `config`: 'release' lays the manifest's release variants (the optimized SwiftUI, Combine, CoreGraphics, QuartzCore) over the shared files, 'debug' keeps the shared ones. */
  // `manifest`: the manifest already read ({ manifest, onDemand } of fetchManifest: the Worker's prewarm, worker.mjs manifestAhead); else it is fetched now
  // (`core`: the name of its core part, engines/manifest.json binary.systemImageManifest), revalidated (a 304 on a warm run). A manifest in two parts
  // (tools/split-sysimage-manifest.mjs) has its on-demand entries merged when that part arrives: onDemandReady, awaited before guest code runs (worker.mjs settled).
  async init(config = 'debug', { manifest: given = null, core = null } = {}) {
    const cacheJob = (async () => {
      try {
        if (this.preopenedCache) {
          const pre = await this.preopenedCache;
          this.preopenedCache = null;
          if (pre?.cache) { this.cache = pre.cache; this.cacheKeys = pre.keys ?? null; return; }
        }
        this.cache = await caches.open(CACHE_NAME);
        try {
          const keys = await this.cache.keys();
          this.cacheKeys = new Set(keys.map((r) => r.url));
        } catch { this.cacheKeys = null; }
      } catch { this.cache = null; this.cacheKeys = null; this.stats.cacheAvailable = false; }
    })();
    const got = given ?? await fetchManifest(this.base, core), manifest = got.manifest; this.manifestHow = got.how;
    // this.files is a copy: the release overlay below never changes the object a later run reads again
    this.files = { ...manifest.files }; this.commonRoots = Array.isArray(manifest.common) ? manifest.common : []; this.hasGraph = Object.values(manifest.files).some((e) => Array.isArray(e?.deps)); this.releaseBase = new URL('../system-image-release/', this.base).href; this.served = manifest.served ?? null;
    // a site that serves only the release image (its debug variants are `notPublished`): a debug run is a release run, said by name, never a fetch of an absent file
    const only = releaseOnly(manifest);
    if (config !== 'release' && only) { this.configForced = `the ${config} SwiftUI image is not served here (${only}): running the release image`; this.onEvent(`system image: ${this.configForced}`); config = 'release'; }
    this.config = config;
    if (config === 'release') for (const [p, e] of Object.entries(manifest.release ?? {})) { const was = this.files[p]; this.files[p] = { ...e, installName: was?.installName ?? null, variant: 'release' }; }
    for (const [path, e] of Object.entries(this.files)) {
      let d = path; while ((d = d.slice(0, d.lastIndexOf('/')))) this.dirs.add(d);
      if (e.symbols && !e.notPublished) this.sidecars.set(`${path}.symbols`, { ...e.symbols, variant: e.variant, onDemand: true, sidecar: true });   // asked for only when an address is named
      if (e.tcache && !e.notPublished && !e.link) this.sidecars.set(`${path}.tcache`, { ...e.tcache, variant: e.variant, onDemand: true, sidecar: true });   // the shipped translation cache of the image (ensureTcache)
      if (e.tcacheShared && !e.notPublished && !e.link) this.sidecars.set(`${path}.shared.tcache`, { ...e.tcacheShared, variant: e.variant, onDemand: true, sidecar: true });   // its variant for a memory shared with parallel guest Workers
      // the interaction part of each (an interaction-trained build): fetched after the first frame (ensureTcacheInteract), never on the launch path
      if (e.tcacheInteract && !e.notPublished && !e.link) this.sidecars.set(`${path}.interact.tcache`, { ...e.tcacheInteract, variant: e.variant, onDemand: true, sidecar: true });
      if (e.tcacheSharedInteract && !e.notPublished && !e.link) this.sidecars.set(`${path}.shared.interact.tcache`, { ...e.tcacheSharedInteract, variant: e.variant, onDemand: true, sidecar: true });
    }
    this.onDemandReady = got.onDemand ? this.#mergeOnDemand(manifest, got.onDemand) : Promise.resolve(0);
    await cacheJob;
  }
  /** The on-demand part of a manifest in two parts, merged into the files: it must be cut from the same manifest as the core (`of`); otherwise manifest.json
   *  itself is read and used only if it IS that manifest (its sha256), else the run stops by name (the site changed while the page read it). Resolves to the count. */
  async #mergeOnDemand(core, part) {
    let files = null;
    try { const p = await part; if (p?.of === core.of && p.files) files = p.files; } catch { /* manifest.json below */ }
    if (!files) {
      const response = await fetch(new URL('manifest.json', this.base), { cache: 'no-cache' }), raw = response.ok ? new Uint8Array(await response.arrayBuffer()) : null;
      if (!raw || hex(await crypto.subtle.digest('SHA-256', raw)) !== core.of) throw new Error(`the system image manifest changed while the page read it (its on-demand part is not of the same manifest${raw ? '' : `, and manifest.json answered ${response.status}`}): reload the page`);
      files = Object.fromEntries(Object.entries(JSON.parse(text.decode(raw)).files).filter(([, e]) => e?.onDemand));
      this.onEvent('system image: the on-demand part of the manifest was not the core\'s; manifest.json (the same manifest) gave its entries');
    }
    let n = 0;
    for (const [path, e] of Object.entries(files)) { if (Object.hasOwn(this.files, path)) continue; this.files[path] = e; n++; let d = path; while ((d = d.slice(0, d.lastIndexOf('/')))) this.dirs.add(d); }
    return n;
  }
  #entry(path) { return this.files[path] ?? this.sidecars.get(path); }
  urlOf(path) { return new URL(path.slice(1), this.#entry(path)?.variant === 'release' ? this.releaseBase : this.base).href; }
  has(path) { return Object.hasOwn(this.files, path) || this.sidecars.has(path); }
  /** The same key for every path of one file (the manifest records links; identical bytes are NOT an alias): what dyld uses to map one image per file. */
  canon(path) { return this.files[path]?.link ?? path; }
  identity(path) { return this.canon(path); }
  isDir(path) { return this.dirs.has(path); }
  /** The loader no longer needs the bytes of `path` (macho/dyld.js release): they are dropped; a later bytes() would fetch them again, and the dependency walk has already seen them. */
  release(path) { this.loaded.delete(this.canon(path)); }
  #key(sha256) { return cacheKeyOf(this.base, sha256); }
  #listKey() { return new Request(new URL(`.by-hash/on-demand-${this.config}.json`, this.base).href); }
  /** The forms of `entry` this browser can use, best first: [{ suffix, enc, size }]; the file itself is always last. */
  #plan(entry) {
    const plan = [];
    if (entry.brSize && this.allowed.br && this.native.br) plan.push({ suffix: '.br', enc: 'br', size: entry.brSize });
    if (entry.gzSize && this.allowed.gz) plan.push({ suffix: '.gz', enc: 'gz', size: entry.gzSize });
    plan.push({ suffix: '', enc: 'identity', size: entry.size });
    return plan;
  }
  #tick(path, n) { if (this.quiet?.has(path)) return; const p = this.progress; p.received += n; const now = performance.now(); if (now - (this.lastReport ?? 0) > 100) { this.lastReport = now; this.onProgress({ path, ...p }); } }
  async #withLargeDecompSlot(size, fn) {
    if (size <= 1024 * 1024) return fn();
    if (this.largeDecompActive >= this.largeDecompLimit) await new Promise((resolve) => this.largeDecompQueue.push(resolve));
    this.largeDecompActive++;
    try { return await fn(); }
    finally {
      this.largeDecompActive--;
      const next = this.largeDecompQueue.shift();
      if (next) next();
    }
  }
  /** One form of a file over the network: the uncompressed bytes, or null when the server answered not-found (the next form is tried). */
  async #download(path, entry, form) {
    const response = await fetch(this.urlOf(path) + form.suffix);
    if (!response.ok) { if (form.enc === 'identity') throw new Error(`fetching ${path} answered ${response.status}`); return { missing: response.status }; }
    if (form.enc === 'identity') {
      const buf = await response.arrayBuffer();
      if (buf.byteLength !== entry.size) throw new Error(`${path}: ${buf.byteLength} bytes, the manifest says ${entry.size}`);
      this.#tick(path, buf.byteLength);
      return { bytes: new Uint8Array(buf), transfer: buf.byteLength, how: 'uncompressed' };
    }
    return this.#withLargeDecompSlot(entry.size, async () => {
      const reader = response.body.getReader(), first = await reader.read(); let transfer = 0;
      const count = (v) => { transfer += v.length; this.#tick(path, v.length); };
      const source = new ReadableStream({
        start(c) { if (first.done) c.close(); else { count(first.value); c.enqueue(first.value); } },
        async pull(c) { const { done, value } = await reader.read(); if (done) c.close(); else { count(value); c.enqueue(value); } },
        cancel(reason) { return reader.cancel(reason); },
      });
      // a host that decodes a .gz itself (Content-Encoding: gzip on .gz files) hands over the uncompressed bytes: they are taken as they are (and checked like any other)
      const hostDecoded = form.enc === 'gz' && !first.done && !isGzip(first.value);
      let bytes, how = form.enc === 'identity' ? 'uncompressed' : hostDecoded ? 'gzip decoded by the server' : null;
      if (how) bytes = await collect(source, entry.size, path);
      else if (this.native[form.enc]) { bytes = await collect(source.pipeThrough(new DecompressionStream(form.enc === 'gz' ? 'gzip' : 'brotli')), entry.size, `${path}${form.suffix}`); how = `${form.enc === 'gz' ? 'gzip' : 'brotli'} (DecompressionStream)`; }
      else { bytes = gunzip(await collect(source, null, `${path}${form.suffix}`), entry.size); how = 'gzip (the page\'s inflate)'; }
      return { bytes, transfer, how };
    });
  }
  /** The closure of `paths` over the manifest's dependency records, this configuration (canonical paths, breadth first). */
  closure(paths) { return closureOf(this.files, paths); }
  /** The closure every app's run maps (the manifest's `common` roots); empty when the manifest has no dependency records. */
  commonClosure() { return this.hasGraph ? this.closure(this.commonRoots) : []; }
  /**
   * Starts the download of every file of the closure of `paths` that is not loaded, being fetched or queued (at most prefetchConcurrency at once; the order is
   * the walk's, which is close to the order dyld maps them). Returns how many were queued. Off with `prefetchOff` (?engine-query=prefetch=0).
   */
  prefetch(paths) {
    if (this.prefetchOff || !this.hasGraph) return 0;
    let n = 0;
    for (const p of this.closure(paths.map((x) => this.canon(x)))) {
      const e = this.files[p];
      if (!e || e.notPublished || e.onDemand || this.loaded.has(p) || this.pendingEnsure?.has(p) || this.prefetchJobs.has(p) || this.prefetchSettled.has(p) || this.prefetchQueued.has(p) || this.heldCompressed.has(p) || this.prefetchedNet.has(p)) continue;
      this.prefetchQueued.add(p); this.prefetchQueue.push(p); n++;
    }
    this.#pump(); return n;
  }
  /** Stops queued prefetches (those in flight end on their own): a stopped run. */
  cancelPrefetch() {
    this.prefetchEpoch++;
    this.prefetchQueue.length = 0; this.prefetchQueued.clear(); this.prefetchedReady.clear(); this.prefetchedReadyBytes = 0;
    if (this.deferPutTimer !== null) { clearTimeout(this.deferPutTimer); this.deferPutTimer = null; }
  }
  /** Releases cached prefetch buffers and already-mapped image copies after dyld finishes loading. */
  clearPrefetchMemory() {
    this.prefetchEpoch++;
    this.prefetchQueue.length = 0; this.prefetchQueued.clear();
    this.prefetchedReady.clear(); this.prefetchedReadyBytes = 0;
    this.heldCompressed.clear(); this.prefetchedNet.clear(); this.loaded.clear();
    this.deferredBySha.clear();
    this.tcacheReadyBlobs?.clear(); this.onTcacheBlob = null;
    this.symbolJobs?.clear();
    // Drain any small remaining deferred Cache API puts immediately via the bounded writer (zero 30s RAM hoarding).
    this.flushDeferredPuts();
  }
  #scheduleDeferredFlush(delay = 50) {
    if (this.deferPutTimer !== null || !this.pendingPutQueue.length) return;
    this.deferPutTimer = setTimeout(() => { this.deferPutTimer = null; this.#flushDeferredStep(); }, delay);
  }
  #flushDeferredStep() {
    if (!this.pendingPutQueue.length) { this.deferCachePuts = false; return; }
    while (this.pendingPutQueue.length) {
      const [sha256, bytes] = this.pendingPutQueue.shift();
      this.pendingPutBytes = Math.max(0, this.pendingPutBytes - (bytes?.byteLength ?? 0));
      this.deferredBySha.delete(sha256);
      this.#enqueuePut(sha256, bytes);
    }
    this.deferCachePuts = false;
  }
  #pumpPutStream() {
    while (this.putActive < 1 && this.putStreamQueue.length) {
      const [sha256, bytes] = this.putStreamQueue.shift();
      this.putActive++;
      this.#putCacheNow(sha256, bytes);
    }
  }
  #enqueuePut(sha256, bytes) {
    if (!this.cache) return;
    this.cacheKeys?.add(this.#key(sha256).url);
    if (this.putActive < 1) {
      this.putActive++;
      this.#putCacheNow(sha256, bytes);
    } else {
      this.putStreamQueue.push([sha256, bytes]);
    }
  }
  #putCacheNow(sha256, bytes) {
    if (!this.cache) { this.putActive = Math.max(0, this.putActive - 1); return; }
    const key = this.#key(sha256);
    this.cacheKeys?.add(key.url);
    const p = this.cache.put(key, new Response(bytes, { headers: { 'content-type': 'application/octet-stream' } }))
      .catch(() => { this.stats.cacheAvailable = false; })
      .finally(() => {
        this.pendingPuts.delete(p);
        this.putActive = Math.max(0, this.putActive - 1);
        this.#pumpPutStream();
      });
    this.pendingPuts.add(p);
  }
  flushDeferredPuts() {
    if (this.deferPutTimer !== null) { clearTimeout(this.deferPutTimer); this.deferPutTimer = null; }
    this.deferCachePuts = false;
    this.deferredBySha.clear();
    while (this.pendingPutQueue.length) {
      const [sha256, bytes] = this.pendingPutQueue.shift();
      this.pendingPutBytes = Math.max(0, this.pendingPutBytes - (bytes?.byteLength ?? 0));
      this.#enqueuePut(sha256, bytes);
    }
  }
  #putCache(sha256, bytes) {
    if (!this.cache) return;
    this.cacheKeys?.add(this.#key(sha256).url);
    const len = bytes?.byteLength ?? 0;
    // Defer only small Cache API writes (<=512 KiB, capped at 4 MiB total) until dyld finishes so #putCacheNow does not stall boot; stream large libraries immediately.
    if (this.deferCachePuts && len <= 512 * 1024 && this.pendingPutBytes + len <= 4 * 1048576) {
      this.deferredBySha.set(sha256, bytes);
      this.pendingPutQueue.push([sha256, bytes]);
      this.pendingPutBytes += len;
      return;
    }
    this.#enqueuePut(sha256, bytes);
  }
  async flushCache() {
    this.flushDeferredPuts();
    while (this.pendingPuts.size || this.putStreamQueue.length) {
      this.#pumpPutStream();
      if (this.pendingPuts.size) await Promise.allSettled([...this.pendingPuts]);
      else break;
    }
  }
  #pump() {
    while (this.prefetchActive < this.prefetchConcurrency && this.prefetchQueue.length) {
      const p = this.prefetchQueue.shift(); if (!this.prefetchQueued.delete(p)) continue;
      this.prefetchActive++; this.prefetchStats.started++; this.prefetchStats.peakInFlight = Math.max(this.prefetchStats.peakInFlight, this.prefetchActive);
      const job = this.#prefetchOne(p, this.files[p]).catch((error) => { this.prefetchStats.failed++; this.onEvent(`system image: prefetch of ${p} failed (${error.message}); it is fetched when the loader asks for it`); return null; })
        .finally(() => { this.prefetchActive--; this.prefetchJobs.delete(p); this.prefetchSettled.add(p); this.#pump(); });
      this.prefetchJobs.set(p, job);
    }
  }
  /**
   * One prefetched file: nothing when the Cache API has it; else downloaded and, with a Cache API, decoded, checked and written there (the job resolves to the
   * bytes for an ensure() already waiting; nothing keeps them after); without one, kept compressed until ensure() decodes it. Resolves to { bytes, transfer, how } or null.
   */
  async #prefetchOne(path, entry) {
    const started = performance.now(), epoch = this.prefetchEpoch;
    (this.requested ??= new Set()).add(path); if (this.prefetchTcache) this.ensureTcache(path);   // its shipped translation cache (small) beside it, as ensure() would start it
    if (this.prefetchSymbols === true || this.prefetchSymbols === 'beside') this.ensureSymbols(path);   // and its symbol sidecar (ensureSymbols)
    const ramSys = this.sharedSystemBytes && !entry.sidecar ? this.sharedSystemBytes.get(entry.sha256) : null;
    if (ramSys && ramSys.byteLength === entry.size) {
      this.prefetchStats.cache++;
      const got = { bytes: ramSys, transfer: 0, how: 'cache', source: 'cache' };
      if (epoch === this.prefetchEpoch && this.prefetchedReadyBytes + got.bytes.length <= 8 * 1048576) {
        this.prefetchedReady.set(path, got);
        this.prefetchedReadyBytes += got.bytes.length;
      }
      return got;
    }
    if (this.cache) {
      const waited = await this.#waitForPage(entry.sha256);
      if (waited) { this.prefetchStats.waitedForPage++; this.cacheKeys?.add(this.#key(entry.sha256).url); }
      const key = this.#key(entry.sha256);
      if (!this.cacheKeys || this.cacheKeys.has(key.url)) {
        try {
          const hit = await this.cache.match(key);
          if (hit) {
            this.prefetchStats.cache++;
            if (epoch === this.prefetchEpoch && this.prefetchedReadyBytes + entry.size <= 8 * 1048576) {
              const buffer = await hit.arrayBuffer();
              if (buffer.byteLength === entry.size) {
                const u8 = new Uint8Array(buffer);
                if (this.sharedSystemBytes && !entry.sidecar && !entry.onDemand && entry.size <= 8 * 1048576 && ((this.sharedSystemBytes._bytes ?? 0) + u8.length <= 24 * 1048576)) {
                  this.sharedSystemBytes.set(entry.sha256, u8);
                  this.sharedSystemBytes._bytes = (this.sharedSystemBytes._bytes ?? 0) + u8.length;
                }
                const got = { bytes: u8, transfer: 0, how: 'cache', source: 'cache' };
                if (epoch === this.prefetchEpoch) {
                  this.prefetchedReady.set(path, got);
                  this.prefetchedReadyBytes += got.bytes.length;
                }
                return got;
              }
            }
            return null;
          }
        } catch { /* the network is used */ }
      }
      const got = await this.#fetchVerified(path, entry);
      this.#putCache(entry.sha256, got.bytes);
      if (this.sharedSystemBytes && !entry.sidecar && !entry.onDemand && entry.size <= 8 * 1048576 && ((this.sharedSystemBytes._bytes ?? 0) + got.bytes.length <= 24 * 1048576)) {
        this.sharedSystemBytes.set(entry.sha256, got.bytes);
        this.sharedSystemBytes._bytes = (this.sharedSystemBytes._bytes ?? 0) + got.bytes.length;
      }
      // hand off directly in RAM when within budget so ensure() avoids re-reading from Cache API without unbounded RAM spikes
      if (epoch === this.prefetchEpoch && this.prefetchedReadyBytes + got.bytes.length <= 8 * 1048576) {
        this.prefetchedReady.set(path, got);
        this.prefetchedReadyBytes += got.bytes.length;
      }
      this.prefetchStats.network++; this.prefetchedNet.set(path, { transfer: got.transfer, how: got.how, ms: performance.now() - started });
      return got;
    }
    // no Cache API: only the compressed form is held (the smallest this browser can decode), decoded when dyld asks (#ensure)
    const form = this.#plan(entry)[0], raw = await this.#downloadRaw(path, form);
    if (raw.missing) return null;   // ensure() then walks the forms as usual
    this.heldCompressed.set(path, { raw: raw.bytes, form, ms: performance.now() - started }); this.prefetchStats.network++;
    const held = [...this.heldCompressed.values()].reduce((a, h) => a + h.raw.length, 0); this.prefetchStats.bytesHeldPeak = Math.max(this.prefetchStats.bytesHeldPeak, held);
    return null;
  }
  /** The page's warm-up (sysimage-warm.mjs) still downloading this file: waits until it announces the end (BroadcastChannel) or the Cache API has it (checked
   *  every 250 ms: an announcement made before this listened is not missed), at most 60 s, so the file is not fetched twice. True when it waited. */
  async #waitForPage(sha256) {
    if (!this.pageInFlight?.has(sha256)) return false;
    this.pageWaits ??= new Map();
    if (!this.pageWaits.has(sha256)) {
      this.pageWaits.set(sha256, new Promise((resolve) => {
        let channel = null, poll = null; const t0 = performance.now();
        const done = () => { clearInterval(poll); try { channel?.close(); } catch { /* closed */ } this.pageInFlight.delete(sha256); resolve(true); };
        try { channel = new BroadcastChannel(WARM_CHANNEL); channel.onmessage = (e) => { if (e.data?.sha256 === sha256) done(); }; } catch { /* no channel: the poll alone */ }
        poll = setInterval(() => { if (performance.now() - t0 > 60000) { done(); return; } this.cache?.match(this.#key(sha256)).then((hit) => { if (hit) done(); }, () => {}); }, 250);
      }));
    }
    return this.pageWaits.get(sha256);
  }
  /** One form of a file over the network as it was sent (not decoded): { bytes } or { missing: status }. */
  async #downloadRaw(path, form) {
    const response = await fetch(this.urlOf(path) + form.suffix);
    if (!response.ok) return { missing: response.status };
    const reader = response.body.getReader(), chunks = []; let n = 0;
    for (;;) { const { done, value } = await reader.read(); if (done) break; chunks.push(value); n += value.length; this.#tick(path, value.length); }
    const bytes = new Uint8Array(n); let at = 0; for (const c of chunks) { bytes.set(c, at); at += c.length; }
    return { bytes };
  }
  /** Bytes held compressed by a prefetch (no Cache API), decoded and checked; null when they cannot be used (the forms are then walked as usual). */
  async #decodeHeld(path, entry) {
    const h = this.heldCompressed.get(path); if (!h) return null; this.heldCompressed.delete(path);
    try {
      let bytes, how;
      if (h.form.enc === 'identity' || (h.form.enc === 'gz' && !isGzip(h.raw))) { bytes = h.raw; how = h.form.enc === 'identity' ? 'uncompressed' : 'gzip decoded by the server'; }
      else if (this.native[h.form.enc]) { bytes = await collect(new ReadableStream({ start(c) { c.enqueue(h.raw); c.close(); } }).pipeThrough(new DecompressionStream(h.form.enc === 'gz' ? 'gzip' : 'brotli')), entry.size, `${path}${h.form.suffix}`); how = `${h.form.enc === 'gz' ? 'gzip' : 'brotli'} (DecompressionStream)`; }
      else { bytes = gunzip(h.raw, entry.size); how = 'gzip (the page\'s inflate)'; }
      if (bytes.length !== entry.size) throw new Error(`${bytes.length} bytes, the manifest says ${entry.size}`);
      if (this.stats.verified) { const digest = hex(await crypto.subtle.digest('SHA-256', bytes)); if (digest !== entry.sha256) throw new Error(`sha256 ${digest} does not match the manifest (${entry.sha256})`); }
      return { bytes, transfer: h.raw.length, how };
    } catch (error) { this.stats.fallbacks.push(`${path}${h.form.suffix} (prefetched): ${error.message}`); this.onEvent(`system image: ${path}${h.form.suffix} prefetched could not be used (${error.message}); fetched again`); return null; }
  }
  /** The bytes of `path` (fetched or cached), or null when the manifest has no such file. */
  async ensure(path) {
    path = this.canon(path);
    if (this.loaded.has(path)) return this.loaded.get(path);
    if (this.pendingEnsure?.has(path)) return this.pendingEnsure.get(path);
    this.prefetchQueued.delete(path);   // queued but not started: fetched now, ahead of the queue
    const entry = this.files[path]; if (!entry) return null;
    if (entry.notPublished) throw new Error(`${path} is not served by this site: ${entry.notPublished}`);
    (this.requested ??= new Set()).add(path); if (this.prefetchTcache) this.ensureTcache(path);   // the system translation cache: fetched beside the image (startTcaches: the ones asked for before it was on)
    if (this.prefetchSymbols === true || this.prefetchSymbols === 'beside') this.ensureSymbols(path);   // the symbol sidecar beside it (ensureSymbols)
    const job = this.#ensure(path, entry); (this.pendingEnsure ??= new Map()).set(path, job);
    try { return await job; } finally { this.pendingEnsure.delete(path); }
  }
  /** The file over the network, the forms tried best first, decoded and checked (size and sha256): { bytes, transfer, how }. */
  async #fetchVerified(path, entry) {
    const plan = this.#plan(entry), counted = !this.quiet?.has(path); if (counted) { this.progress.files++; this.progress.total += plan[0].size; }   // a quiet file (fetched while the app runs) is not the launch's download
    try {
      for (const form of plan) {
        try {
          const got = await this.#download(path, entry, form);
          if (got.missing) { this.stats.fallbacks.push(`${path}${form.suffix}: ${got.missing}`); this.onEvent(`system image: ${path}${form.suffix} answered ${got.missing}; trying the next form`); continue; }
          if (this.stats.verified) { const digest = hex(await crypto.subtle.digest('SHA-256', got.bytes)); if (digest !== entry.sha256) throw new Error(`sha256 ${digest} does not match the manifest (${entry.sha256})`); }
          return got;
        } catch (error) {
          if (form.enc === 'identity') throw new Error(`${path}: ${error.message}`);
          this.stats.fallbacks.push(`${path}${form.suffix}: ${error.message}`); this.onEvent(`system image: ${path}${form.suffix} could not be used (${error.message}); trying the next form`);
        }
      }
      throw new Error(`${path}: no form could be fetched`);
    } finally { if (counted) this.progress.done++; }
  }
  async #ensure(path, entry) {
    const started = performance.now(); let bytes = null, source = 'network', how = 'cache', transfer = 0, prefetched = false;
    const job = this.prefetchJobs.get(path);
    if (job) { const got = await job; if (got?.bytes) { ({ bytes, transfer, how } = got); source = got.source ?? 'network'; prefetched = true; if (this.prefetchedReady.delete(path)) this.prefetchedReadyBytes = Math.max(0, this.prefetchedReadyBytes - got.bytes.length); this.prefetchedNet.delete(path); } }   // a prefetch of this file in flight: its bytes, never a second download
    if (!bytes && this.prefetchedReady.has(path)) {
      const got = this.prefetchedReady.get(path); this.prefetchedReady.delete(path); this.prefetchedReadyBytes = Math.max(0, this.prefetchedReadyBytes - got.bytes.length);
      ({ bytes, transfer, how } = got); prefetched = true; source = got.source ?? 'network'; this.prefetchedNet.delete(path);
    }
    if (!bytes && this.sharedSystemBytes && !entry.sidecar) {
      const b = this.sharedSystemBytes.get(entry.sha256);
      if (b && b.byteLength === entry.size) { bytes = b; source = 'cache'; }
    }
    if (!bytes && this.deferredBySha.has(entry.sha256)) { const b = this.deferredBySha.get(entry.sha256); if (b.byteLength === entry.size) { bytes = b; source = 'cache'; } }
    if (!bytes && this.cache && !this.prefetchJobs.has(path) && await this.#waitForPage(entry.sha256)) { this.prefetchStats.waitedForPage++; this.cacheKeys?.add(this.#key(entry.sha256).url); }   // the page's warm-up is writing it
    if (!bytes && this.cache) {
      const key = this.#key(entry.sha256);
      if (!this.cacheKeys || this.cacheKeys.has(key.url)) {
        try { const hit = await this.cache.match(key); if (hit) { const buffer = await hit.arrayBuffer(); if (buffer.byteLength === entry.size) { bytes = new Uint8Array(buffer); source = 'cache'; } } } catch { /* the cache cannot be read: the network is used */ }
      }
    }
    const net = this.prefetchedNet.get(path);
    if (bytes && source === 'cache' && net) { this.prefetchedNet.delete(path); source = 'network'; ({ transfer, how } = net); prefetched = true; }   // written to the Cache API by this run's prefetch: counted as the network fetch it was
    if (!bytes && this.heldCompressed.has(path)) { const got = await this.#decodeHeld(path, entry); if (got) { ({ bytes, transfer, how } = got); prefetched = true; } }
    if (!bytes) {
      ({ bytes, transfer, how } = await this.#fetchVerified(path, entry));
      this.#putCache(entry.sha256, bytes);
    }
    if (bytes && this.cache && this.sharedSystemBytes && !entry.sidecar && !entry.onDemand && entry.size <= 8 * 1048576 && !this.sharedSystemBytes.has(entry.sha256) && ((this.sharedSystemBytes._bytes ?? 0) + bytes.length <= 24 * 1048576)) {
      this.sharedSystemBytes.set(entry.sha256, bytes);
      this.sharedSystemBytes._bytes = (this.sharedSystemBytes._bytes ?? 0) + bytes.length;
    }
    if (prefetched) how = `${how}, prefetched`;
    const ms = performance.now() - started;
    this.stats.fetched.push({ path, size: entry.size, transfer, ms, source, how, ...(prefetched ? { prefetched: true } : {}) });
    if (source === 'network') { this.stats.networkBytes += entry.size; this.stats.transferBytes += transfer; this.stats.networkFiles++; } else { this.stats.cacheBytes += entry.size; this.stats.cacheFiles++; }
    this.onEvent(`system image: ${path} ${(entry.size / 1048576).toFixed(2)} MiB from the ${source}${source === 'network' ? ` (${how}, ${(transfer / 1048576).toFixed(2)} MiB transferred)` : ''} in ${ms.toFixed(0)} ms`);
    this.loaded.set(path, bytes); return bytes;
  }
  /**
   * The shipped translation cache of the system image `path` (`<path>.tcache`, macho/tools/build-system-tcache.mjs; manifest `tcache`), fetched like the image
   * itself (Cache API by hash, a compressed form where listed, size and sha256 checked), or null when the image has none or it cannot be read (said in the trace:
   * the run translates without it). Only with the system translation cache on (worker.mjs: ?engine-query=systcache=1 or the setting); with `prefetchTcache`
   * set, ensure() starts it beside the image, and tcacheReady() waits for every one started. With `tcacheShared` set (worker.mjs: the run's memory is shared with
   * parallel guest Workers) the variant built for that memory, `<path>.shared.tcache` (manifest `tcacheShared`), is the one fetched: the other could not be used.
   */
  get tcacheSuffix() { return this.tcacheShared === true ? '.shared.tcache' : '.tcache'; }
  tcacheBlobNow(path) {
    const canon = this.canon(path);
    const ready = this.tcacheReadyBlobs?.get(canon);
    if (ready) return ready;
    return this.sharedTcacheBlobs?.get(`${canon}${this.tcacheSuffix}`) ?? null;
  }
  ensureTcache(path) {
    const canon = this.canon(path), p = `${canon}${this.tcacheSuffix}`, entry = this.sidecars.get(p); if (!entry) return Promise.resolve(null);
    this.tcacheJobs ??= new Map(); if (this.tcacheJobs.has(p)) return this.tcacheJobs.get(p);
    const ramHit = this.sharedTcacheBlobs?.get(p);
    if (ramHit) {
      (this.tcacheReadyBlobs ??= new Map()).set(canon, ramHit);
      const job = Promise.resolve(ramHit);
      this.tcacheJobs.set(p, job);
      return job;
    }
    const runEnsure = () => this.#ensure(p, entry).then((b) => {
      this.loaded.delete(p);
      if (b) {
        (this.tcacheReadyBlobs ??= new Map()).set(canon, b);
        if (this.sharedTcacheBlobs && ((this.sharedTcacheBlobs._bytes ?? 0) + b.length <= 16 * 1048576)) {
          this.sharedTcacheBlobs.set(p, b);
          this.sharedTcacheBlobs._bytes = (this.sharedTcacheBlobs._bytes ?? 0) + b.length;
        }
        try { this.onTcacheBlob?.(canon, b); } catch { /* observer only */ }
      }
      return b;
    }).catch((error) => { this.onEvent(`system image: ${p} could not be read (${error.message}); this image translates without its shipped cache`); return null; });
    const pumpTcache = () => {
      while (this.tcacheActive < this.tcacheConcurrency && this.tcacheQueue.length) {
        const next = this.tcacheQueue.shift();
        this.tcacheActive++;
        next();
      }
    };
    const job = new Promise((resolve) => {
      this.tcacheQueue.push(() => {
        runEnsure().then(resolve).finally(() => { this.tcacheActive--; pumpTcache(); });
      });
      pumpTcache();
    });
    this.tcacheJobs.set(p, job); return job;
  }
  /** Turns `prefetchTcache` on now and starts the shipped translation cache of every image asked for before (worker.mjs: once it knows the app's own cache will
   *  not stand in for it). Returns how many were started. */
  startTcaches() {
    this.prefetchTcache = true; let n = 0;
    for (const p of this.requested ?? []) if (!this.tcacheJobs?.has(`${this.canon(p)}${this.tcacheSuffix}`) && this.sidecars.has(`${this.canon(p)}${this.tcacheSuffix}`)) { this.ensureTcache(p); n++; }
    return n;
  }
  /**
   * The symbol sidecar of the image `path` (`<path>.symbols`, a served image's local symbols: macho/tools/build-served-image.mjs; manifest `symbols`), fetched
   * like the image itself (Cache API by hash, the compressed form decoded by DecompressionStream where the browser has it, size and sha256 checked) and held
   * until the loader reads it (bytes(): the same bytes, recorded as read on demand, so warmOnDemand brings it from the Cache API next time). With
   * `prefetchSymbols` set (worker.mjs), ensure() and the prefetch start it beside the image: dyld reads the sidecar of every image while the app starts (dladdr
   * of each image's header, the traced names of its initializers), and without this each one was a synchronous request, one after another, decoded by the
   * page's own inflate and hash on the Worker's thread (about 0.7 s on a local server and 2 s or more on a real network for a SwiftUI app). Null when the image
   * has no sidecar or it cannot be read (the loader then reads it synchronously as before, said in the trace).
   */
  ensureSymbols(path) {
    const p = `${this.canon(path)}.symbols`, entry = this.sidecars.get(p); if (!entry || this.loaded.has(p)) return Promise.resolve(null);
    this.symbolJobs ??= new Map(); if (this.symbolJobs.has(p)) return this.symbolJobs.get(p);
    const job = this.#ensure(p, entry).catch((error) => { this.onEvent(`system image: ${p} could not be read ahead (${error.message}); the loader reads it when it names an address`); return null; });
    this.symbolJobs.set(p, job); return job;
  }
  /** The hints of the symbol sidecar `path` (manifest `symbols.low` and `symbols.at`, macho/tools/symbol-hints.mjs): what it answers for the addresses the loader
   *  names while an app starts, so macho/dyld.js need not read it for them (vfs.symbolHints); null when the manifest has none. */
  symbolHints(path) { const e = this.sidecars.get(path); return e?.sidecar && typeof e.low === 'string' ? { low: e.low, at: e.at ?? {} } : null; }
  /** Are the bytes of `path` in memory (bytes() answers without a request)? */
  isLoaded(path) { return this.loaded.has(this.canon(path)); }
  /** Starts the symbol sidecar of every image asked for so far that has none started (prefetchSymbols 'late': after the images, so they do not share the network with them). */
  startSymbols() {
    let n = 0;
    for (const p of this.requested ?? []) { const side = `${this.canon(p)}.symbols`; if (this.sidecars.has(side) && !this.symbolJobs?.has(side) && !this.handed.has(side)) { this.ensureSymbols(p); n++; } }   // not one the loader read already
    return n;
  }
  /** Waits for every symbol sidecar started so far (ensureSymbols): the loader then finds them all in memory. Returns how many were read. */
  async symbolsReady() { let n = 0; const jobs = [...(this.symbolJobs?.values() ?? [])]; this.symbolJobs?.clear(); for (const job of jobs) if (await job) n++; return n; }
  /**
   * The interaction part of the shipped translation cache of every image asked for so far (`<path>.interact.tcache`, or `<path>.shared.interact.tcache` with
   * `tcacheShared`; manifest `tcacheInteract` / `tcacheSharedInteract`: the system code a build's training interactions made, which the launch never waits
   * for): fetched like the launch part (Cache API by hash, a compressed form where listed, size and sha256 checked), one at a time unless `concurrency` says
   * more. Resolves to Map canonical image path -> bytes (the ones that could not be read are left out, said in the trace); handed over, not kept here.
   */
  get tcacheInteractSuffix() { return this.tcacheShared === true ? '.shared.interact.tcache' : '.interact.tcache'; }
  hasTcacheInteract() { for (const p of this.requested ?? []) if (this.sidecars.has(`${this.canon(p)}${this.tcacheInteractSuffix}`)) return true; return false; }
  async interactTcaches({ concurrency = 2 } = {}) {
    const todo = [...new Set([...(this.requested ?? [])].map((p) => this.canon(p)))].filter((p) => this.sidecars.has(`${p}${this.tcacheInteractSuffix}`)), out = new Map();
    const one = async (path) => {
      const p = `${path}${this.tcacheInteractSuffix}`;
      const ramHit = this.sharedTcacheBlobs?.get(p);
      if (ramHit) { out.set(path, ramHit); return; }
      (this.quiet ??= new Set()).add(p);   // after the first frame: not shown as the launch's download progress
      const b = await this.#ensure(p, this.sidecars.get(p)).catch((error) => { this.onEvent(`system image: ${p} could not be read (${error.message}); its interaction code is translated when it runs`); return null; });
      this.loaded.delete(p);
      if (b) {
        if (this.sharedTcacheBlobs && ((this.sharedTcacheBlobs._bytes ?? 0) + b.length <= 16 * 1048576)) {
          this.sharedTcacheBlobs.set(p, b);
          this.sharedTcacheBlobs._bytes = (this.sharedTcacheBlobs._bytes ?? 0) + b.length;
        }
        out.set(path, b);
      }
    };
    const queue = todo.slice(); await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, queue.length)) }, async () => { while (queue.length) await one(queue.shift()); }));
    return out;
  }
  /** Every shipped translation cache started so far: Map canonical image path -> bytes (the ones that could not be read are left out). */
  async tcacheReady() {
    const out = new Map(), jobs = [...(this.tcacheJobs?.entries() ?? [])];
    this.tcacheJobs?.clear();
    for (const [p, job] of jobs) { const b = await job; this.loaded.delete(p); if (b) out.set(p.slice(0, -(p.endsWith('.shared.tcache') ? '.shared.tcache' : '.tcache').length), b); }   // handed over, not kept here (the run copies the regions it imports)
    this.tcacheReadyBlobs?.clear();
    return out;
  }
  /** Before a run: the on-demand files (ICU items) earlier runs of this configuration read, from the Cache API only (nothing from the network). */
  async warmOnDemand() {
    if (!this.cache) return 0; let n = 0;
    try {
      const listKey = this.#listKey();
      if (this.cacheKeys && !this.cacheKeys.has(listKey.url)) return 0;
      await this.onDemandReady;   // the on-demand entries of a manifest in two parts
      const list = await (await this.cache.match(listKey))?.json() ?? [];
      await Promise.all(list.map(async (path) => {
        const e = this.#entry(path); if (!e || this.loaded.has(path) || this.requested?.has(path)) return;   // one the loader asked for meanwhile: not held again
        const key = this.#key(e.sha256);
        if (this.cacheKeys && !this.cacheKeys.has(key.url)) return;
        const hit = await this.cache.match(key); if (!hit) return; const b = new Uint8Array(await hit.arrayBuffer()); if (b.length === e.size) { this.warmed.add(path); this.loaded.set(path, b); this.stats.cacheBytes += b.length; this.stats.cacheFiles++; n++; }
      }));
    } catch { /* no list yet */ }
    return n;
  }
  /** After a run: remembers the on-demand files it read, for warmOnDemand. */
  async recordOnDemand() {
    if (!this.cache || !this.onDemandRead.size) return;
    try { const listKey = this.#listKey(); const was = await (await this.cache.match(listKey))?.json() ?? []; const all = [...new Set([...was, ...this.onDemandRead])]; this.cacheKeys?.add(listKey.url); await this.cache.put(listKey, new Response(JSON.stringify(all), { headers: { 'content-type': 'application/json' } })); } catch { /* not kept: the next run fetches them again */ }
  }
  /** Synchronous lookup for dyld's and ICU's vfs: what was fetched; else, for a file in the manifest, a synchronous XMLHttpRequest decoded and checked in-line (recorded); else null. */
  bytes(path) {
    path = this.canon(path);
    const have = this.loaded.get(path); if (have) { if (this.#entry(path)?.onDemand || this.warmed.has(path)) this.onDemandRead.add(path); this.handed.add(path); return have; }
    const entry = this.#entry(path); if (!entry || entry.notPublished) return null;
    const started = performance.now(); let bytes = null, transfer = 0, how = null;
    try { this.onSyncFetch?.(path, entry.size); } catch { /* the embedder's note only */ }   // the Worker posts a heartbeat naming it: a request that never answers leaves the Worker silent here
    for (const form of this.#plan(entry).filter((f) => f.enc !== 'br')) {   // brotli has no in-line decoder here
      const request = new XMLHttpRequest(); request.open('GET', this.urlOf(path) + form.suffix, false); request.responseType = 'arraybuffer';
      try { request.send(); } catch (error) { this.stats.fallbacks.push(`${path}${form.suffix}: ${error.message}`); continue; }
      if (request.status !== 200) { this.stats.fallbacks.push(`${path}${form.suffix}: ${request.status}`); continue; }
      const body = new Uint8Array(request.response);
      try {
        const out = form.enc === 'gz' && isGzip(body) ? gunzip(body, entry.size) : body;
        if (out.length !== entry.size) throw new Error(`${out.length} bytes, the manifest says ${entry.size}`);
        const digest = sha256Hex(out); if (digest !== entry.sha256) throw new Error(`sha256 ${digest} does not match the manifest (${entry.sha256})`);
        bytes = out; transfer = body.length; how = form.enc === 'gz' ? (isGzip(body) ? 'gzip (the page\'s inflate, in-line)' : 'gzip decoded by the server') : 'uncompressed'; break;
      } catch (error) { this.stats.fallbacks.push(`${path}${form.suffix}: ${error.message}`); this.onEvent(`system image: ${path}${form.suffix} could not be used (${error.message})`); }
    }
    try { this.onSyncFetch?.(path, entry.size, performance.now() - started); } catch { /* the embedder's note only */ }
    if (!bytes) { this.onEvent(`system image: ${path} could not be fetched synchronously`); return null; }   // the vfs then stops the run by name (libsystem-vfs-missing): never ENOENT for a listed file
    this.loaded.set(path, bytes); this.onDemandRead.add(path); this.handed.add(path);   // every file read after start-up is remembered (not only ICU items): a library the app dlopens late (CoreLocation, ...) is then in the Cache API for the next run
    const ms = performance.now() - started;
    this.stats.syncFetches.push({ path, size: bytes.length, transfer, ms, how }); this.stats.networkBytes += bytes.length; this.stats.transferBytes += transfer; this.stats.networkFiles++;
    const putKey = this.#key(entry.sha256); this.cacheKeys?.add(putKey.url);
    this.cache?.put(putKey, new Response(bytes, { headers: { 'content-type': 'application/octet-stream' } })).catch(() => {});
    this.onEvent(`system image: ${path} fetched synchronously (${(bytes.length / 1048576).toFixed(2)} MiB, ${how}, ${(transfer / 1048576).toFixed(2)} MiB transferred, ${ms.toFixed(0)} ms)${entry.onDemand ? '' : ': the loader asked for it after start-up, so the dependency walk did not know it'}`);
    return bytes;
  }
}

/**
 * The set of files dyld will ask for, found the way dyld does: the dependent libraries of the executable and of everything it pulls in, resolved with @executable_path, @loader_path,
 * @rpath and absolute install names, first in the app (appFiles: absolute virtual path -> bytes), then in the system image; libSystem (the lab's own) is not a file.
 * `alwaysLoad` are libSystem's sub-libraries the loader maps with every program. The libraries a file names are fetched together. Returns the paths it fetched.
 */
export async function fetchDependencies({ image, appFiles, executable, hleNames, alwaysLoad = [] }) {
  const dirname = (p) => p.slice(0, p.lastIndexOf('/')) || '/';
  const normalize = (p) => { const out = []; for (const part of p.split('/')) { if (part === '..') out.pop(); else if (part && part !== '.') out.push(part); } return `/${out.join('/')}`; };
  const isHle = (name) => hleNames.includes(name) || name.startsWith('/usr/lib/system/');
  const seen = new Set(), order = [], mainDir = dirname(executable);
  let mainRpaths = null;
  const appBytes = (p) => (typeof appFiles.ensure === 'function' ? appFiles.ensure(p) : Promise.resolve(appFiles.get(p)));   // the app's binaries: expanded natively and several at once where the archive can (archive-files.mjs ensure), otherwise read as before
  const visit = async (path, bytes) => {
    const deps = readDependencies(bytes); if (path === executable) mainRpaths = deps.rpaths;
    const next = [];
    for (const d of deps.dylibs) {
      if (isHle(d.name)) continue;
      const candidates = [];
      if (d.name.startsWith('@executable_path/')) candidates.push(normalize(`${mainDir}/${d.name.slice(17)}`));
      else if (d.name.startsWith('@loader_path/')) candidates.push(normalize(`${dirname(path)}/${d.name.slice(13)}`));
      else if (d.name.startsWith('@rpath/')) for (const rp of [...deps.rpaths, ...(mainRpaths ?? [])]) candidates.push(normalize(`${rp.startsWith('@executable_path') ? mainDir + rp.slice(16) : rp.startsWith('@loader_path') ? dirname(path) + rp.slice(12) : rp}/${d.name.slice(7)}`));
      else candidates.push(d.name);
      const hit = candidates.find((c) => appFiles.has(c) || image.has(c));
      if (!hit || seen.has(hit)) continue;
      seen.add(hit);
      if (appFiles.has(hit)) next.push(appBytes(hit).then((b) => visit(hit, b)));
      else next.push(image.ensure(hit).then((b) => { order.push(hit); return visit(hit, b); }));
    }
    await Promise.all(next);
  };
  seen.add(executable); await visit(executable, await appBytes(executable));
  await Promise.all(alwaysLoad.filter((p) => image.has(p) && !seen.has(p)).map((p) => { seen.add(p); return image.ensure(p).then((b) => { order.push(p); return visit(p, b); }); }));
  return order;
}
