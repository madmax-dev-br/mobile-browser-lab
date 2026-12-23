// The engine's heartbeat snapshot: a compact picture of what the process is doing, taken by the embedder at most every second or so, so that a run whose embedder
// stops answering (a browser Worker that never returns to its message loop and is terminated at Stop) still says what it was doing when it went silent.
// Taken from two places (launch option `heartbeat`, macho/launch.js): the interpreter's heartbeat (every 2^20 instructions of a thread, engine/cpu.js: the guest
// runs, whichever JavaScript frame drives it) and a wait the lab drives synchronously (engine/threads.js wait: a thread that cannot be suspended runs the others,
// or sleeps in host time). The embedder throttles; nothing here runs guest code, writes guest memory or changes what the guest sees.
// Naming: an address in an image whose symbol table the run already read is named "symbol (image)"; the symbols of at most one more image are read per snapshot
// (the first read of an image scans its table and may read its symbol sidecar, as the CPU profile does at the report), the rest are "image+0xoffset".
import { HOST_BASE } from '../engine/cpu.js';
import { functionOf } from './profile.js';

const MAX_THREADS = 12, TOP = 5;
/** A namer with a cache per process (names never change for a mapped address) and a budget of new images per snapshot. */
export function heartbeatNamer(process) {
  const cache = new Map(); let budget = 1;
  const name = (address) => {
    if (!address) return null;
    let n = cache.get(address); if (n !== undefined) return n;
    const dyld = process.dyld; let image = null; try { image = address < HOST_BASE ? dyld?.imageAt(address) ?? null : null; } catch { image = null; }
    if (image && !image.sorted) {   // this image's table is not read yet: one per snapshot, the others by offset (not cached: named once their table is read)
      // nor while its symbol sidecar is still on its way (dyld.namingReady): a snapshot never waits for a synchronous fetch of it
      if (budget <= 0 || dyld.namingReady?.(image) === false) return `${image.shortName}+0x${(address - image.base).toString(16)}`;
      budget--;
    }
    let t;
    try {
      if (image && !image.sorted && typeof dyld.symbolsAtScan === 'function') {
        const found = dyld.symbolsAtScan(image, [address])[0];
        t = process.describe(address, found);
      } else {
        t = process.describe(address);
        if (image && !image.sorted) { try { dyld.symbols(image); } catch { /* the table could not be read: named by offset from now on */ } }   // the next query of this image is a lookup
      }
    } catch { t = `0x${address.toString(16)}`; }
    n = functionOf(t); if (cache.size > 4096) cache.clear(); cache.set(address, n); return n;
  };
  name.refill = () => { budget = 1; };
  return name;
}
const labelOf = (t) => (t.main ? 'main' : `thread ${t.tid}${t.name ? ` "${t.name}"` : ''}`);
/**
 * The snapshot: { instructions, translated (instructions run in translated code), tier { regions, failed, compileMs, live } | null, threads (count), states
 * { running, runnable, waiting, done }, current (the thread whose CPU reached the heartbeat, or the one the lab runs now), at { thread, pc, nested } (where
 * that CPU is: pc named), list [{ thread, state, nested, steps, pc, what }] (main first, then the busy ones, capped), syncWaits (waits the lab is driving
 * synchronously inside calls it made into guest code; syncWait { thread, what, forMs, depth }: the innermost one), initializer (the image whose initializers run, before main), recentLab (the last lab functions
 * called), profile { samples, top [{ function, samples }] } and api (an expensive library call in progress: { api, detail, thread, instructions }).
 */
export function heartbeatSnapshot(process, cpu = null, name = heartbeatNamer(process)) {
  name.refill?.();
  const threads = process?.threads, all = threads ? [...threads.threads.values()] : [];
  const instructions = all.length ? all.reduce((s, t) => s + (t.cpu?.steps ?? 0) + (t.cpu?.inFlight ?? 0), 0) : process?.cpu?.steps ?? 0;
  const tier = process?.memory?.tier ?? null, c = tier?.counters ?? null;
  const states = { running: 0, runnable: 0, waiting: 0, done: 0 }; for (const t of all) states[t.state] = (states[t.state] ?? 0) + 1;
  const owner = cpu ? all.find((t) => t.cpu === cpu) ?? null : threads?.current ?? null, at = cpu ?? owner?.cpu ?? process?.cpu ?? null;
  const live = all.filter((t) => t.state !== 'done');
  const order = [...live.filter((t) => t.main), ...live.filter((t) => !t.main && t.state !== 'waiting'), ...live.filter((t) => !t.main && t.state === 'waiting')].slice(0, MAX_THREADS);
  const what = (t) => { if (t.state !== 'waiting') return null; try { return typeof t.what === 'function' ? t.what() : t.what ?? null; } catch { return null; } };
  const list = order.map((t) => ({ thread: labelOf(t), state: t === owner && cpu ? 'running' : t.state, nested: t.cpu?.nested ?? 0, steps: t.cpu?.steps ?? 0, pc: name(Number(t.cpu?.pc ?? 0)), what: what(t) }));
  // the profile so far (macho/profile.js samples): the top pcs by samples, named
  const prof = process?.profiler, top = [];
  if (prof?.pcs?.size) {
    for (const [pc, n] of prof.pcs) { if (top.length < TOP || n > top[top.length - 1][1]) { top.push([pc, n]); top.sort((a, b) => b[1] - a[1]); if (top.length > TOP) top.pop(); } }
  }
  const byFn = new Map(); for (const [pc, n] of top) { const f = name(pc); byFn.set(f, (byFn.get(f) ?? 0) + n); }
  let api = null; const acc = process?.apiAccounts;
  if (acc?.open?.size) for (const [c2, stack] of acc.open) { const e = stack.at(-1); if (!e) continue; const t = all.find((x) => x.cpu === c2); const n = { api: acc.apis.get(e.id)?.name ?? `api ${e.id}`, detail: e.group?.key ?? '', thread: t ? labelOf(t) : 'a thread', instructions: c2.steps - e.steps }; if (!api || n.instructions > api.instructions) api = n; }
  let syncWait = null; const sw = threads?.syncWait;
  if (sw) { let w = null; try { w = typeof sw.what === 'function' ? sw.what() : sw.what ?? null; } catch { w = null; } syncWait = { thread: sw.thread ? labelOf(sw.thread) : null, what: w, forMs: Math.round(performance.now() - sw.since), depth: threads.syncWaits ?? 1 }; }
  let recentLab = []; try { recentLab = process?.memory?.recentCalls?.() ?? []; } catch { recentLab = []; }
  return {
    instructions, translated: c ? c.executed : null,
    tier: c ? { regions: c.regions, failed: c.failed, compileMs: Math.round(c.compileMs), live: tier.entries?.size ?? null, queued: tier.queue?.length ?? 0 } : null,
    threads: live.length, states,
    at: at ? { thread: owner ? labelOf(owner) : null, pc: name(Number(at.pc)), nested: at.nested ?? 0 } : null,
    list, syncWaits: threads?.syncWaits ?? 0, syncWait, initializer: process?.dyld?.running != null ? String(process.dyld.running) : null, recentLab,
    profile: prof ? { samples: prof.samples, top: [...byFn].sort((a, b) => b[1] - a[1]).map(([f, n]) => ({ function: f, samples: n })) } : null,
    api,
  };
}
