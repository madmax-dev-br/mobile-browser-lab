// The page warms the system image while the visitor is still choosing an app: once the page is idle, the libraries every app maps (the closure of the
// manifest's `common` roots over its dependency records, macho/tools/sysimage-deps.mjs) and, with the system translation cache on, their shipped .tcache
// files, then their symbol sidecars (a served image's <path>.symbols), then the interaction parts of the translation cache (<path>.interact.tcache, which a run
// fetches after its first frame) are fetched from the page's own origin, checked (size and sha256 of the uncompressed bytes, as sysimage.mjs checks them) and written to the same
// Cache API entries the engine Worker reads, then dropped: nothing is held in the page. Low priority (fetch priority 'low', 2 requests at a time, one file
// started per idle period), stopped at once when a Run starts or the visitor turns it off (Controls › Execution › Advanced). A Run started meanwhile is told
// which downloads are still in flight (stop()), and the Worker waits for those instead of fetching them a second time; each one that ends is announced on a
// BroadcastChannel. Only the page's own static files are fetched; nothing else leaves the page.
import { CACHE_NAME, WARM_CHANNEL, cacheKeyOf, closureOf, configFiles } from './sysimage.mjs';

const hex = (buffer) => [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, '0')).join('');
const canDecompress = (format) => { try { new DecompressionStream(format); return true; } catch { return false; } };
const idle = () => new Promise((resolve) => (typeof requestIdleCallback === 'function' ? requestIdleCallback(() => resolve(), { timeout: 2000 }) : setTimeout(resolve, 50)));

/** `base`: URL of the system-image directory (ending in /), the same the Worker uses. */
export function createSystemImageWarm({ base, manifestName = 'manifest.json', onEvent = () => {}, concurrency = 2, paused = () => false }) {   // manifestName: the manifest's core part when the site serves one (everything the warm-up reads is in it)   // paused(): the page is busy (opening an app): nothing new starts until it is not
  const stats = { state: 'idle', files: 0, cached: 0, fetched: 0, failed: 0, transferBytes: 0, bytes: 0, ms: 0 };
  let queue = [], inFlight = new Map(), stopped = false, channel = null, cache = null, started = null, t0 = 0;
  const post = (msg) => { try { channel?.postMessage(msg); } catch { /* closed */ } };
  async function one(item) {
    const { path, entry, url } = item;
    if (await cache.match(cacheKeyOf(base, entry.sha256))) { stats.cached++; return; }
    const forms = [];
    if (entry.brSize && canDecompress('brotli')) forms.push({ suffix: '.br', format: 'brotli' });
    if (entry.gzSize && canDecompress('gzip')) forms.push({ suffix: '.gz', format: 'gzip' });
    forms.push({ suffix: '', format: null });
    for (const form of forms) {
      try {
        const response = await fetch(url + form.suffix, { priority: 'low' });
        if (!response.ok) continue;
        let transfer = 0; const counted = response.body.pipeThrough(new TransformStream({ transform(chunk, c) { transfer += chunk.length; c.enqueue(chunk); } }));
        // a host that decodes a .gz itself hands over the plain bytes: taken as they are when their size is the file's (checked below like any other)
        const head = await new Response(counted).arrayBuffer();
        const raw = new Uint8Array(head), decoded = form.format && !(form.format === 'gzip' && !(raw[0] === 0x1f && raw[1] === 0x8b)) ? new Uint8Array(await new Response(new ReadableStream({ start(c) { c.enqueue(raw); c.close(); } }).pipeThrough(new DecompressionStream(form.format))).arrayBuffer()) : raw;
        if (decoded.length !== entry.size) throw new Error(`${decoded.length} bytes, the manifest says ${entry.size}`);
        const digest = hex(await crypto.subtle.digest('SHA-256', decoded)); if (digest !== entry.sha256) throw new Error(`sha256 ${digest} does not match the manifest`);
        await cache.put(cacheKeyOf(base, entry.sha256), new Response(decoded, { headers: { 'content-type': 'application/octet-stream' } }));
        stats.fetched++; stats.transferBytes += transfer; stats.bytes += decoded.length; return;
      } catch (error) { if (!form.format) throw new Error(`${path}: ${error.message}`); }
    }
    throw new Error(`${path}: no form could be fetched`);
  }
  async function worker() {
    while (!stopped && queue.length) {
      await idle(); while (!stopped && paused()) await new Promise((r) => setTimeout(r, 250)); if (stopped) return;
      const item = queue.shift(); if (!item) return;
      inFlight.set(item.entry.sha256, item);
      try { await one(item); } catch (error) { stats.failed++; onEvent(`system image warm-up: ${error.message}`); }
      finally { inFlight.delete(item.entry.sha256); post({ sha256: item.entry.sha256 }); }
    }
  }
  return {
    stats,
    /** Starts the warm-up for configuration `config` ('release' | 'debug'); `tcache`: the shipped translation caches too. Resolves when it ended or was stopped. */
    // `sharedMemory`: the variant of the translation cache for a memory shared with parallel guest Workers (<path>.shared.tcache), which a cross-origin isolated
    // page's runs use (engines/binary/worker.mjs); by default chosen as the Worker chooses it when nothing turns parallel threads off
    start({ config = 'release', tcache = true, sharedMemory = globalThis.crossOriginIsolated === true && typeof SharedArrayBuffer === 'function' } = {}) {
      if (started) return started;
      const tcacheField = sharedMemory ? 'tcacheShared' : 'tcache', tcacheSuffix = sharedMemory ? '.shared.tcache' : '.tcache';
      const interactField = sharedMemory ? 'tcacheSharedInteract' : 'tcacheInteract', interactSuffix = sharedMemory ? '.shared.interact.tcache' : '.interact.tcache';
      started = (async () => {
        if (typeof caches !== 'object' || typeof crypto?.subtle?.digest !== 'function') { stats.state = 'unavailable (no Cache API or no SubtleCrypto in this context)'; return stats; }
        t0 = performance.now(); stats.state = 'running';
        try { channel = new BroadcastChannel(WARM_CHANNEL); } catch { channel = null; }
        cache = await caches.open(CACHE_NAME);
        const response = await fetch(new URL(manifestName, base), { cache: 'no-cache', priority: 'low' });
        if (!response.ok) { stats.state = `no manifest (${response.status})`; return stats; }
        const manifest = await response.json(), files = configFiles(manifest, manifest.served?.configuration?.startsWith('release only') ? 'release' : config);
        if (!Array.isArray(manifest.common) || !Object.values(manifest.files).some((e) => e?.deps)) { stats.state = 'not offered by this system image (no dependency records)'; return stats; }
        const releaseBase = new URL('../system-image-release/', base).href, urlOf = (p, e) => new URL(p.slice(1), e.variant === 'release' ? releaseBase : base).href;
        const sidecars = [], interact = [];
        for (const p of closureOf(files, manifest.common)) {
          const e = files[p]; if (!e || e.notPublished || e.onDemand || !e.sha256) continue;
          queue.push({ path: p, entry: e, url: urlOf(p, e) });
          if (tcache && e[tcacheField] && !e.link) queue.push({ path: `${p}${tcacheSuffix}`, entry: e[tcacheField], url: `${urlOf(p, e)}${tcacheSuffix}` });
          if (tcache && e[interactField] && !e.link) interact.push({ path: `${p}${interactSuffix}`, entry: e[interactField], url: `${urlOf(p, e)}${interactSuffix}` });   // the interaction part (fetched by a run after its first frame): last
          if (e.symbols?.sha256 && !e.link) sidecars.push({ path: `${p}.symbols`, entry: e.symbols, url: `${urlOf(p, e)}.symbols` });   // a served image's symbol sidecar, which the loader reads while the app starts (sysimage.mjs ensureSymbols): after every library
        }
        queue.push(...sidecars, ...interact);
        stats.files = queue.length;
        onEvent(`system image warm-up: ${queue.length} files of the libraries every app maps (${config}), ${concurrency} at a time while the page is idle`);
        await Promise.all(Array.from({ length: concurrency }, worker));
        stats.ms = Math.round(performance.now() - t0);
        if (!stopped) { stats.state = 'done'; onEvent(`system image warm-up: done in ${stats.ms} ms: ${stats.fetched} fetched (${(stats.transferBytes / 1048576).toFixed(1)} MiB transferred), ${stats.cached} already in the cache${stats.failed ? `, ${stats.failed} failed` : ''}`); }
        return stats;
      })().catch((error) => { stats.state = `failed (${error.message})`; onEvent(`system image warm-up: ${error.message}`); return stats; }).finally(() => { if (!inFlight.size) { try { channel?.close(); } catch { /* closed */ } } });
      return started;
    },
    /** Stops the warm-up: nothing more is started; the downloads in flight end and are announced. Returns { inFlight: [sha256], text } for the Worker. */
    stop() {
      const was = stats.state; stopped = true; queue = [];
      if (was === 'running') stats.state = 'stopped by a Run';
      const shas = [...inFlight.keys()];
      const text = was === 'idle' ? 'not started' : `${stats.state}: ${stats.fetched} fetched, ${stats.cached} already cached${shas.length ? `, ${shas.length} still in flight (the Worker waits for them)` : ''}`;
      return { inFlight: shas, text };
    },
  };
}
