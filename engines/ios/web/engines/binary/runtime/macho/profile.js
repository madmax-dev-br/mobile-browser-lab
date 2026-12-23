// A cheap CPU profile of a run, so a busy app says where its instructions went (the diagnostics summary's "Where the time went").
// Sampling: the interpreter's heartbeat (engine/cpu.js, every 2^20 instructions of a thread) calls cpu.progress with the thread's cpu; the translation tier never
// runs past the instruction where the heartbeat falls (engine/translate.js enter), so the heartbeat lands in the interpreter with the exact pc and the registers
// written back, whichever tier ran the code before it. A sample is that pc, x30 and up to three return addresses of the frame chain (x29): integers in two Maps,
// nothing symbolized while the app runs. Names (image+symbol, process.describe) are made once, at the report. No guest code runs and nothing the guest sees changes.
import { WASM_HOST_KIND, WASM_COUNTED_KINDS } from '../engine/wasm-host.js';
export const PROFILE_INTERVAL = 0x100000;   // 2^20: the heartbeat's interval (engine/cpu.js)
const CALLERS = 3;
// The time profile (macho adaptation, on by default; launch option timeProfile: false turns it off): the wall time (performance.now) of the run is cut at a few
// boundaries and each piece is charged to one place. Boundaries: entering and leaving a thread's guest code (engine/cpu.js run: a slice, or a call the lab makes
// into guest code), entering and leaving a lab function (process.dispatchHost, both tiers), each heartbeat sample, and the launcher's own phases (setBase). The
// places: a thread's guest code (kept as the thread's `pending` time until its next heartbeat sample, which gets it whole: the sample's weight), a thread's lab
// function (by name), translation (the tier's own compile/install clock, engine/translate.js counters, taken out of whatever ran meanwhile), and the time outside
// any thread (loading, the launcher, the Worker's event loop between slices, idle, the profiler's own sampling). No clock read per instruction or per block.
const GUEST = 1, HOST = 2;
export const OUTSIDE = Object.freeze({
  loading: 'loading (the loader in JavaScript, before main)',
  engine: 'the launcher and scheduler between guest code',
  events: "the Worker's event loop between slices (page messages, timers)",
  idle: 'idle (every guest thread waits; the page has the turn)',
  parallel: 'waiting for parallel Workers (the main thread waits, and every other thread that can run is on a Worker)',
  translation: 'translation outside any thread (installing modules compiled in the background)',
  profiler: 'the profiler itself (taking samples)',
});

export class Profiler {
  constructor(process, { time = true, now = () => performance.now() } = {}) {
    this.process = process; this.samples = 0; this.pcs = new Map(); this.stacks = new Map(); this.byCpu = new Map();
    this.time = time === true; this.now = now;   // now: the clock (performance.now; the unit tests give their own)
    // the time ledger: the context stack (kind, the thread's record, the lab function's entry), the clock of the last cut, the time outside any thread
    this.t0 = this.t = this.now(); this.base = 'loading'; this.outside = new Map(); this.recs = new Map();
    this.kinds = []; this.recsAt = []; this.hostAt = []; this.depth = 0; this.counters = null; this.compileSeen = 0;
    this._lastCpu = null; this._lastRec = null;
  }
  /** One sample of the thread whose cpu reached the heartbeat. */
  sample(cpu) {
    const now = this.time ? this.now() : 0;
    const pc = cpu.pc; this.samples++;
    this.pcs.set(pc, (this.pcs.get(pc) ?? 0) + 1);
    this.byCpu.set(cpu, (this.byCpu.get(cpu) ?? 0) + 1);
    let key = `${pc}:${Number(cpu.x[30])}`, fp = Number(cpu.x[29]);
    const mem = this.process.memory;
    for (let i = 0; i < CALLERS && fp > 0x1000 && fp < 0x1000000000; i++) {   // the frame chain: [fp] the caller's fp, [fp+8] the return address
      let next, ret; try { next = mem.readPtr(fp); ret = mem.readPtr(fp + 8); } catch { break; }
      if (!ret) break; key += `:${ret}`; if (next <= fp) break; fp = next;
    }
    this.stacks.set(key, (this.stacks.get(key) ?? 0) + 1);
    if (!this.time) return;
    // the time: everything up to now is cut (the thread's guest code, normally), then the thread's guest time since its previous sample is this sample's weight
    this.charge(now);
    const r = this.rec(cpu), w = r.pending; r.pending = 0; r.samples++; r.sampledMs += w;
    let e = r.pcs.get(pc); if (e === undefined) r.pcs.set(pc, e = [0, 0]); e[0]++; e[1] += w;
    let s = r.stacks.get(key); if (s === undefined) r.stacks.set(key, s = [0, 0]); s[0]++; s[1] += w;
    const after = this.now(); this.add(OUTSIDE.profiler, after - this.t); this.t = after;
  }
  /** The record of the thread that runs on `cpu` (made at its first time). */
  rec(cpu) {
    if (cpu === this._lastCpu) return this._lastRec;
    let r = this.recs.get(cpu);
    if (r === undefined) {
      let thread = null; for (const t of this.process.threads?.threads?.values() ?? []) if (t.cpu === cpu) { thread = t; break; }
      r = { cpu, thread, pending: 0, guestMs: 0, sampledMs: 0, hostMs: 0, compileMs: 0, samples: 0, pcs: new Map(), stacks: new Map(), host: new Map(), hostArr: [], parallelMs: 0, parallelSlices: 0, parallelSteps: 0 };
      this.recs.set(cpu, r);
    }
    this._lastCpu = cpu; this._lastRec = r;
    return r;
  }
  add(what, ms) { if (ms > 0) this.outside.set(what, (this.outside.get(what) ?? 0) + ms); }
  /** Charges the time since the last cut to the context on top (translation's own clock first, out of it). */
  charge(now) {
    let dt = now - this.t; this.t = now; if (!(dt > 0)) return;
    const d = this.depth, r = d > 0 ? this.recsAt[d - 1] : null;
    let c = this.counters;
    if (c === null) { c = this.process.memory?.tier?.counters ?? null; if (c !== null) { this.counters = c; this.compileSeen = (c.compileMs || 0) + (c.cacheMs || 0) + (c.sysCacheMs || 0); } }
    if (c !== null) {
      const seen = (c.compileMs || 0) + (c.cacheMs || 0) + (c.sysCacheMs || 0);
      if (seen !== this.compileSeen) {
        let dc = seen - this.compileSeen; this.compileSeen = seen;
        if (dc > 0) { if (dc > dt) dc = dt; dt -= dc; if (r !== null) r.compileMs += dc; else this.add(OUTSIDE.translation, dc); }
      }
    }
    if (d === 0) this.add(OUTSIDE[this.base] ?? this.base, dt);
    else if (this.kinds[d - 1] === GUEST) { r.pending += dt; r.guestMs += dt; }
    else { r.hostMs += dt; this.hostAt[d - 1][0] += dt; }
  }
  /** Guest code of `cpu` starts (engine/cpu.js run): returns the depth to give leave(). */
  enterGuest(cpu) { this.charge(this.now()); const d = this.depth; this.kinds[d] = GUEST; this.recsAt[d] = this.rec(cpu); this.depth = d + 1; return d; }
  /** The lab function `index` starts on `cpu` (process.dispatchHost). */
  enterHost(cpu, index) {
    this.charge(this.now()); const d = this.depth, r = this.rec(cpu);
    let e;
    if (typeof index === 'number' && index >= 0 && index < 65536) {
      e = r.hostArr[index];
      if (e === undefined) { e = r.host.get(index); if (e === undefined) r.host.set(index, e = [0, 0]); r.hostArr[index] = e; }
    } else {
      e = r.host.get(index); if (e === undefined) r.host.set(index, e = [0, 0]);
    }
    e[1]++;
    this.kinds[d] = HOST; this.recsAt[d] = r; this.hostAt[d] = e; this.depth = d + 1; return d;
  }
  /** Back to the context below `depth` (an exception that skipped inner leaves is mended here too). */
  leave(depth) { this.charge(this.now()); this.depth = depth; }
  /** What the time outside any thread is now (a key of OUTSIDE): the launcher's phases. */
  setBase(what) { if (!this.time) return; if (this.depth === 0) this.charge(this.now()); this.base = what; }
  /** A slice a thread ran on a parallel Worker (lab-ui guest-thread-pool.mjs): wall time in parallel with this Worker, not sampled. */
  parallelSlice(cpu, ms, steps) { if (!this.time) return; const r = this.rec(cpu); r.parallelMs += ms; r.parallelSlices++; r.parallelSteps += steps; }
  /** Turns the ledger on for the process: guest code by engine/cpu.js run (memory.timeProfile), lab functions by wrapping process.dispatchHost. */
  attach() {
    if (!this.time) return this;
    const process = this.process, dispatch = process.dispatchHost, prof = this;
    process.memory.timeProfile = this;
    // a call the Wasm host answers (process.hostDirect) is not timed here: it is counted by the Wasm host, and its time is the thread's guest code's
    process.dispatchHost = function timedDispatchHost(cpu, index, viaTier = false) { if (viaTier === false && process.hostDirect?.(cpu, index)) return; const d = prof.enterHost(cpu, index); try { return dispatch.call(this, cpu, index, true); } finally { prof.leave(d); } };
    return this;
  }
}

/** The library of a profile key ("symbol (image)", "a stub (image)", "name (lab libSystem)"; an address without an image is its own). */
export function libraryOf(f) { const m = /\(([^()]+)\)(?: \(nearest export\))?$/.exec(f); return m ? m[1] : 'no image'; }
/**
 * The time profile's arithmetic (pure: the unit tests give it records): `recs` [{ label, pending, guestMs, sampledMs, hostMs, compileMs, samples, pcs: Map(pc ->
 * [samples, ms]), stacks: Map(key -> [samples, ms]), host: Map(name -> [ms, calls]), instructions, parallelMs, parallelSlices, parallelSteps }], `outside`
 * Map(what -> ms), wallMs, totalSamples (every thread's), name(pc) and stackFrames(key) -> [function]. Percentages are of the run's wall time (time) and of every
 * thread's samples (instructions: one sample every 2^20 instructions of a thread).
 */
export function timeTables({ recs, outside, wallMs, totalSamples, name, stackFrames, top = 12, topOther = 5, topLab = 6, topStacks = 3, topLibraries = 6 }) {
  const sampledMs = recs.reduce((a, r) => a + r.sampledMs, 0), pctG = ms => (sampledMs > 0 ? Math.round((ms / sampledMs) * 1000) / 10 : 0);
  const pctT = ms => (wallMs > 0 ? Math.round((ms / wallMs) * 1000) / 10 : 0), pctN = n => (totalSamples > 0 ? Math.round((n / totalSamples) * 1000) / 10 : 0), ms1 = ms => Math.round(ms * 10) / 10;
  const threads = recs.map((r) => {
    const fn = new Map(); for (const [pc, [n, ms]] of r.pcs) { const f = name(pc), e = fn.get(f) ?? [0, 0]; e[0] += n; e[1] += ms; fn.set(f, e); }
    const functions = [...fn].sort((a, b) => b[1][1] - a[1][1] || b[1][0] - a[1][0]).slice(0, r.main ? top : topOther).map(([f, [n, ms]]) => ({ function: f, ms: ms1(ms), percent: pctT(ms), guestPercent: pctG(ms), samples: n, instrPercent: pctN(n) }));
    const st = new Map(); for (const [key, [n, ms]] of r.stacks) { const k = stackFrames(key).join(' <- '), e = st.get(k) ?? [0, 0]; e[0] += n; e[1] += ms; st.set(k, e); }
    const stacks = [...st].sort((a, b) => b[1][1] - a[1][1]).slice(0, topStacks).map(([k, [n, ms]]) => ({ frames: k.split(' <- '), ms: ms1(ms), percent: pctT(ms), samples: n }));
    const lib = new Map(); for (const [f, [n, ms]] of fn) { const k = libraryOf(f), e = lib.get(k) ?? [0, 0]; e[0] += n; e[1] += ms; lib.set(k, e); }
    const libraries = [...lib].sort((a, b) => b[1][1] - a[1][1]).slice(0, topLibraries).map(([k, [n, ms]]) => ({ library: k, ms: ms1(ms), percent: pctT(ms), guestPercent: pctG(ms), instrPercent: pctN(n) }));
    const lab = [...r.host].sort((a, b) => b[1][0] - a[1][0]).slice(0, topLab).map(([f, [ms, calls]]) => ({ function: f, ms: ms1(ms), percent: pctT(ms), calls }));
    const ms = r.guestMs + r.hostMs + r.compileMs;
    return { thread: r.label, main: !!r.main, ms: ms1(ms), percent: pctT(ms), guestMs: ms1(r.guestMs), sampledMs: ms1(r.sampledMs), unsampledMs: ms1(r.pending), hostMs: ms1(r.hostMs), compileMs: ms1(r.compileMs),
      instructions: r.instructions ?? 0, samples: r.samples, functions, libraries, lab, stacks, ...(r.wasm?.length ? { wasmLab: r.wasm.slice(0, topLab) } : {}),
      ...(r.parallelSlices ? { parallel: { ms: ms1(r.parallelMs), slices: r.parallelSlices, instructions: r.parallelSteps } } : {}), ...(r.noTranslationSlot ? { noTranslationSlot: true } : {}),
      ...(r.sched ? { sched: { blockedMs: ms1(r.sched.blockedMs), readyMs: ms1(r.sched.readyMs), waits: r.sched.waits } } : {}) };
  }).sort((a, b) => (b.main - a.main) || b.ms - a.ms || b.instructions - a.instructions);
  const outsideRows = [...outside].filter(([, ms]) => ms > 0).sort((a, b) => b[1] - a[1]).map(([what, ms]) => ({ what, ms: ms1(ms), percent: pctT(ms) }));
  const accounted = threads.reduce((a, t) => a + t.ms, 0) + outsideRows.reduce((a, o) => a + o.ms, 0);
  return { wallMs: ms1(wallMs), accountedMs: ms1(accounted), sampledMs: ms1(sampledMs), threads, outside: outsideRows };
}

/** The function an address is in, as a profile key: "symbol (image)", "lab function (libSystem)", or the address's own text when it has no symbol. */
export function functionOf(text) {
  const m = /^(\S+)\+0x[0-9a-f]+ \((.+?)\+0x[0-9a-f]+\)$/.exec(text); if (m) return `${m[2]} (${m[1]})`;
  const lab = /^libSystem \(lab\) (\S+)$/.exec(text); if (lab) return `${lab[1]} (lab libSystem)`;
  const stub = /^(\S+)\+0x[0-9a-f]+ \(a stub in /.exec(text); if (stub) return `a stub (${stub[1]})`;
  return text;
}

/**
 * The profile for the report: { interval, samples, instructions, functions: [{ function, samples, percent }] (top 15), stacks: [{ frames, samples, percent }]
 * (top 5; pc + 3 callers, by function), threads: [{ thread, instructions, samples }] }. Built from the counts only.
 */
/**
 * How well an image's addresses can be named: 'full' when its local symbols are there (its own symbol table, or the symbol sidecar the served image keeps them in,
 * tools/build-served-image.mjs), else 'export' (only the exported names: an address is named by the nearest export before it, which is often an unrelated
 * function). `retry`: an image whose sidecar is listed but was not read (the page's synchronous fetch of it failed or came too late) has it asked for again now,
 * at the report, never while the app runs. Returns { quality, why }.
 */
const hasLocalSymbols = image => {
  const st = image.m.symtab; if (!st || !st.nsyms || image.m.symtabDeferred) return false; const b = image.m.bytes;
  if (!b || st.symoff + 16 * st.nsyms > b.length) return false;
  for (let i = 0; i < st.nsyms; i++) { const type = b[st.symoff + 16 * i + 4]; if ((type & 0x0e) === 0x0e && !(type & 0xe0) && !(type & 0x01)) return true; }   // N_SECT, not N_EXT, not a debugging entry
  return false;
};
function symbolQuality(process, image, retry, cache, preAddrs = null) {
  let q = cache.get(image); if (q) return q;
  const dyld = process.dyld; let listed = false; try { listed = !!dyld.exists(`${image.path}.symbols`); } catch { listed = false; }
  // Stream sidecar once for the sampled addresses without retaining 15+ MiB of sidecar text or building image.sorted
  if ((image.sidecarDeferred || (listed && retry)) && image.symbolSide === undefined && listed && dyld.scanSidecarOnce && preAddrs?.length) {
    const ok = dyld.scanSidecarOnce(image, preAddrs);
    if (ok) { q = { quality: 'full', ...(retry && !image.sidecarDeferred ? { fetchedAtReport: true } : {}) }; cache.set(image, q); return q; }
  }
  // a sidecar the loader left unread because the hints answered what it named while the app started (dyld.sidecarHint): read now, at the report, as it was
  // read at the start before (the naming is the same either way)
  if (image.sidecarDeferred && image.symbolSide === undefined && listed) { try { dyld.readSidecar(image); } catch { image.symbolSide = null; } }
  if (image.symbolSide?.length || image._sidecarScanned || hasLocalSymbols(image)) q = { quality: 'full' };
  else if (listed && retry) {
    image.symbolSide = undefined; image.sorted = undefined; image.scanned = undefined;   // read it again (dyld.eachSymbol): the first answer was null
    try { dyld.symbols(image); } catch { /* the sidecar could not be read: stays an export-only naming */ }
    q = image.symbolSide?.length ? { quality: 'full', fetchedAtReport: true } : { quality: 'export', why: 'its symbol sidecar is listed but could not be read' };
  } else q = { quality: 'export', why: listed ? 'its symbol sidecar was not read' : 'the image has only its exported symbols and no sidecar' };
  cache.set(image, q); return q;
}
export function profileReport(process, { top = 15, topStacks = 5 } = {}) {
  const prof = process?.profiler; if (!prof) return null;
  const dyld = process.dyld, quality = new Map(), imageOf = a => { try { return dyld?.imageAt(a) ?? null; } catch { return null; } };
  // the images of the top samples (by the samples of their pcs) get their symbol sidecar read now if it was not; the others are named with what they have
  const byImage = new Map(); for (const [pc, n] of prof.pcs) { const im = imageOf(pc); if (im) byImage.set(im, (byImage.get(im) ?? 0) + n); }
  const topImages = new Set([...byImage].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([im]) => im));
  // Pre-collect unique sampled addresses per image so scanSidecarOnce can resolve them in one pass without retaining .symbols buffers
  const addrsByImage = new Map();
  const noteAddr = (a) => {
    if (!a || a < 0x1000) return;
    const im = imageOf(a); if (!im) return;
    let s = addrsByImage.get(im); if (!s) addrsByImage.set(im, s = new Set());
    s.add(a);
  };
  for (const pc of prof.pcs.keys()) noteAddr(pc);
  for (const key of prof.stacks.keys()) {
    const parts = key.split(':').map(Number);
    noteAddr(parts[0]);
    for (let i = 1; i < parts.length; i++) if (parts[i] >= 0x1000) noteAddr(parts[i] - 4);
  }
  for (const r of prof.recs?.values?.() ?? []) {
    if (r.pcs) for (const pc of r.pcs.keys()) noteAddr(pc);
    if (r.stacks) for (const key of r.stacks.keys()) {
      const parts = key.split(':').map(Number);
      noteAddr(parts[0]);
      for (let i = 1; i < parts.length; i++) if (parts[i] >= 0x1000) noteAddr(parts[i] - 4);
    }
  }
  const names = new Map(), name = (address) => {
    let n = names.get(address); if (n !== undefined) return n;
    const im = imageOf(address), pre = im ? addrsByImage.get(im) : null;
    const q = im ? symbolQuality(process, im, topImages.has(im), quality, pre ? [...pre] : null) : null;   // before naming: the sidecar is read first
    let t; try { t = process.describe(address); } catch { t = `0x${address.toString(16)}`; }
    n = functionOf(t);
    if (q?.quality === 'export' && /\+0x[0-9a-f]+ \(.+\+0x[0-9a-f]+\)$/.test(t) && !/\(a stub in /.test(t)) n += ' (nearest export)';
    names.set(address, n); return n;
  };
  const pct = (n) => (prof.samples ? Math.round((n / prof.samples) * 1000) / 10 : 0);
  const fn = new Map(); for (const [pc, n] of prof.pcs) { const f = name(pc); fn.set(f, (fn.get(f) ?? 0) + n); }
  const functions = [...fn].sort((a, b) => b[1] - a[1]).slice(0, top).map(([f, n]) => ({ function: f, samples: n, percent: pct(n) }));
  // stacks: the sampled function, then its callers (x30 and the frame chain, return addresses named at the call: address - 4), each function once in a row
  const stackFrames = (key) => {
    const [pc, lr, ...rets] = key.split(':').map(Number), frames = [name(pc)];
    for (const a of [lr, ...rets]) { if (!a || a < 0x1000) continue; const f = name(a - 4); if (/^0x[0-9a-f]+$/.test(f)) break; if (f !== frames.at(-1)) frames.push(f); if (frames.length > CALLERS) break; }
    return frames;
  };
  const st = new Map();
  for (const [key, n] of prof.stacks) { const k = stackFrames(key).join(' <- '); st.set(k, (st.get(k) ?? 0) + n); }
  const stacks = [...st].sort((a, b) => b[1] - a[1]).slice(0, topStacks).map(([k, n]) => ({ frames: k.split(' <- '), samples: n, percent: pct(n) }));
  const threads = [...(process.threads?.threads?.values() ?? [])].map((t) => ({ thread: t.main ? 'main thread' : `thread ${t.tid}${t.name ? ` "${t.name}"` : ''}`, instructions: t.cpu?.steps ?? 0, samples: prof.byCpu.get(t.cpu) ?? 0, ...(t.state !== 'done' && t.cpu?.tierWanted === true && t.cpu.tier === undefined ? { noTranslationSlot: true } : {}) }))
    .sort((a, b) => b.instructions - a.instructions);
  const instructions = threads.reduce((a, t) => a + t.instructions, 0);
  const naming = [...quality].filter(([, q]) => q.quality === 'export' || q.fetchedAtReport).map(([im, q]) => ({ image: im.shortName, quality: q.quality === 'export' ? 'nearest export' : 'sidecar read at the report', ...(q.why ? { why: q.why } : {}) }));
  const time = prof.time ? timeReport(process, prof, name, stackFrames) : null;
  return { interval: PROFILE_INTERVAL, samples: prof.samples, instructions, functions, stacks, threads, naming, ...(time ? { time } : {}) };
}
const threadLabel = t => (t.main ? 'main thread' : `thread ${t.tid}${t.name ? ` "${t.name}"` : ''}`);
/** The time profile at the report (Profiler's ledger cut at now): per thread, the outside buckets, the execution path. */
function timeReport(process, prof, name, stackFrames) {
  const now = prof.now(); prof.charge(now);
  // the malloc family's calls the Wasm host answered (engine/wasm-host.js WASM_COUNTED_KINDS): counted per thread, not timed (their time is the guest code's)
  const tier = process.memory?.tier, bound = new Set(process.hostIndex?.keys() ?? []);
  const kindName = k => { const all = Object.keys(WASM_HOST_KIND).filter(n => WASM_HOST_KIND[n] === k), used = all.filter(n => bound.has(n)); return (used.length ? used : all.slice(0, 1)).join(' / '); };
  const wasmCalls = counts => (counts ?? []).map((calls, i) => ({ function: kindName(WASM_COUNTED_KINDS[i]), calls })).filter(x => x.calls > 0).sort((a, b) => b.calls - a.calls);
  const hostName = i => (typeof i === 'number' ? (process.hostNames?.[i] ?? (i >= process.hostNames?.length ? 'an unresolved symbol (strict stop or tolerant zero)' : `lab function ${i}`)) : String(i));
  const recs = [...prof.recs.values()].map((r) => {
    const t = r.thread ?? [...(process.threads?.threads?.values() ?? [])].find(x => x.cpu === r.cpu) ?? null;
    const host = new Map(); for (const [i, [ms, calls]] of r.host) { const n = hostName(i), e = host.get(n) ?? [0, 0]; e[0] += ms; e[1] += calls; host.set(n, e); }
    // the scheduler's ledger (engine/threads.js schedWoken / schedRuns), with the stretch in progress at the report
    const sched = t ? { blockedMs: (t.blockedMs ?? 0) + (t.state === 'waiting' && t.waitSince !== undefined ? now - t.waitSince : 0), readyMs: (t.readyMs ?? 0) + (t.readySince !== undefined ? now - t.readySince : 0), waits: t.waitCount ?? 0 } : null;
    const wasm = tier?.hostCounts && r.cpu?.tier === tier && r.cpu.tierSlot !== undefined ? wasmCalls(tier.hostCounts(r.cpu.tierSlot)) : [];
    return { ...r, host, wasm, sched, main: t?.main === true, label: t ? threadLabel(t) : 'a guest call outside the thread list', instructions: r.cpu?.steps ?? 0,
      ...(t && t.state !== 'done' && t.cpu?.tierWanted === true && t.cpu.tier === undefined ? { noTranslationSlot: true } : {}) };
  });
  const tables = timeTables({ recs, outside: prof.outside, wallMs: now - prof.t0, totalSamples: prof.samples, name, stackFrames });
  if (tier?.hostCounts) { const ended = wasmCalls(tier.hostCounts()); if (ended.length) tables.wasmEnded = ended; }
  const c = tier?.counters, steps = [...(process.threads?.threads?.values() ?? [])].reduce((a, t) => a + (t.cpu?.steps ?? 0), 0);
  const k = process.clock; if (typeof k?.stats === 'function') tables.clock = k.stats();
  tables.path = c ? { tier: 'translation', translatedPercent: steps ? Math.round((Math.min(c.executed ?? 0, steps) / steps) * 1000) / 10 : 0, compileMs: Math.round((c.compileMs + (c.cacheMs ?? 0) + (c.sysCacheMs ?? 0)) * 10) / 10, ...(c.parallelExecuted ? { parallelInstructions: c.parallelExecuted } : {}) } : { tier: 'interpreter' };
  return tables;
}
const pad = (v, n) => String(v).padStart(n);
/** The time profile as text lines (part of profileLines). */
export function timeLines(tp) {
  if (!tp) return [];
  const ms = v => `${v < 10 ? Math.round(v * 10) / 10 : Math.round(v)} ms`, L = [];
  const sampled = tp.threads.some(t => t.samples > 0);
  L.push(`time profile: ${ms(tp.wallMs)} of wall time, per thread (${ms(tp.accountedMs)} accounted); each sample weighs the wall time its thread spent in guest code since its previous sample; lab functions, translation and the time outside guest code are timed apart`);
  if (sampled) L.push(`  columns: % wall = of the wall time; % guest = of all sampled guest time (${ms(tp.sampledMs ?? 0)}); % instr = of all samples (instructions); % guest well above % instr: code slow per instruction`);
  const p = tp.path; L.push(`  execution path: ${p?.tier === 'translation' ? `translation tier on: ${p.translatedPercent}% of the instructions ran translated, the rest in the interpreter; translating and installing code took ${ms(p.compileMs)}${p.parallelInstructions ? `; ${p.parallelInstructions} instructions ran on parallel Workers` : ''}` : 'interpreter only (translation off)'}`);
  const k = tp.clock;
  if (k && k.hostMs > 0) {
    const r = k.deviceMs / k.hostMs;
    L.push(`  guest clock (${k.mode}): ${ms(k.deviceMs)} of device time in ${ms(k.hostMs)} of host time (${Math.round(r * 100)}%): ${ms(k.idleMs)} host time while every thread waited, ${ms(k.advancedMs)} jumps to a timer, ${ms(Math.max(0, k.workMs))} from the instructions run (${k.nsPerInstruction !== undefined ? `paced: now ${k.nsPerInstruction.toFixed(2)} ns each, measured from the run's pace` : '1 ns each'}) and clock reads${r < 0.5 ? `; the app's timers, animations and timeouts take about ${(1 / Math.max(r, 0.001)).toFixed(1)} times their length in host time` : ''}`);
  }
  const sch = tp.threads.filter(t => t.sched);
  if (sch.length) {
    const sum = f => sch.reduce((a, t) => a + t.sched[f], 0);
    L.push(`  scheduler (host time, ${sch.length} threads): running ${ms(tp.threads.reduce((a, t) => a + t.ms + (t.parallel?.ms ?? 0), 0))} (on the engine, and on parallel Workers), runnable without running ${ms(sum('readyMs'))} (waiting for a turn on the engine or a free Worker), blocked ${ms(sum('blockedMs'))} in ${sum('waits')} waits`);
  }
  const rows = [...tp.threads.filter(t => t.ms >= 1 || t.main).map(t => `${t.thread} ${ms(t.ms)} (${t.percent}%)`), ...tp.outside.map(o => `${o.what} ${ms(o.ms)} (${o.percent}%)`)];
  L.push(`  where the wall time went: ${rows.join('; ')}`);
  const worth = t => t.ms >= 1 || t.samples > 0 || t.parallel, listed = tp.threads.filter(worth), shown = listed.slice(0, 8);   // a thread that ran under 1 ms and was never sampled is only counted
  for (const t of shown) {
    L.push(`  ${t.thread}: ${ms(t.ms)} (${t.percent}% of the wall time) = guest code ${ms(t.guestMs)} (${ms(t.sampledMs)} in ${t.samples} samples, ${ms(t.unsampledMs)} after its last sample), lab functions ${ms(t.hostMs)}, translation ${ms(t.compileMs)}; ${t.instructions} instructions${t.noTranslationSlot ? '; interpreter only: no translation slot was free' : ''}`);
    if (t.sched) L.push(`    scheduler: runnable without running ${ms(t.sched.readyMs)}, blocked ${ms(t.sched.blockedMs)} in ${t.sched.waits} waits`);
    if (t.parallel) L.push(`    on parallel Workers: ${t.parallel.slices} slices, ${ms(t.parallel.ms)} of wall time in parallel with this Worker (dispatch to reap), ${t.parallel.instructions} instructions; not sampled (the Worker's WebAssembly has no heartbeat)`);
    if (t.functions.length) { L.push(`     % wall  % guest  % instr        ms  function (self, by time)`); for (const f of t.functions) L.push(`    ${pad(f.percent.toFixed(1), 6)}%  ${pad(f.guestPercent.toFixed(1), 6)}%  ${pad(f.instrPercent.toFixed(1), 6)}%  ${pad(f.ms.toFixed(1), 8)}  ${f.function}`); }
    if (t.unsampledMs > 0 && t.functions.length) L.push(`    ${pad((tp.wallMs ? Math.round((t.unsampledMs / tp.wallMs) * 1000) / 10 : 0).toFixed(1), 6)}%        -        -  ${pad(t.unsampledMs.toFixed(1), 8)}  (guest code after its last sample: no function)`);
    if (t.libraries?.length > 1) L.push(`    by library (% wall / % guest / % instr): ${t.libraries.map(l => `${l.library} ${l.percent} / ${l.guestPercent} / ${l.instrPercent}`).join('; ')}`);
    if (t.lab.length && (sampled || t.hostMs >= tp.wallMs / 10)) L.push(`    lab functions by time: ${t.lab.map(l => `${l.function} ${l.ms.toFixed(1)} ms (${l.percent}%, ${l.calls} call${l.calls === 1 ? '' : 's'})`).join('; ')}`);
    if (t.wasmLab?.length) L.push(`    lab functions answered in WebAssembly (counted, not timed: their time is in the guest code's): ${t.wasmLab.map(l => `${l.function} ${l.calls} call${l.calls === 1 ? '' : 's'}`).join('; ')}`);
    if (t.stacks.length) L.push(`    call stacks by time: ${t.stacks.map(s => `${s.percent}% ${s.frames.join(' <- ')}`).join('; ')}`);
  }
  if (tp.wasmEnded?.length) L.push(`  lab functions answered in WebAssembly by threads that ended (counted, not timed): ${tp.wasmEnded.map(l => `${l.function} ${l.calls} call${l.calls === 1 ? '' : 's'}`).join('; ')}`);
  const rest = [...listed.slice(8), ...tp.threads.filter(t => !worth(t) && t.ms > 0)];
  if (rest.length) L.push(`  ${rest.length} more thread${rest.length > 1 ? 's' : ''} (no table): ${rest.map(t => `${t.thread} ${ms(t.ms)}`).join('; ')}`);
  return L;
}

/** The profile as text lines (the diagnostics summary's "Where the time went"; the command line). */
export function profileLines(p) {
  if (!p) return [];
  const L = [`CPU profile: ${p.samples} samples, one every ${p.interval} instructions of a thread (pc, and its callers by x30 and the frame chain), ${p.instructions} instructions in the threads alive at the end`];
  if (!p.samples) L.push('  no sample: no thread ran a whole sampling interval');
  else {
    L.push(`  top functions (${p.functions.length}):`);
    for (const f of p.functions) L.push(`    ${String(f.percent.toFixed(1)).padStart(5)}%  ${String(f.samples).padStart(6)}  ${f.function}`);
    L.push(`  top call stacks (the sampled function <- its callers):`);
    for (const s of p.stacks) L.push(`    ${String(s.percent.toFixed(1)).padStart(5)}%  ${String(s.samples).padStart(6)}  ${s.frames.join(' <- ')}`);
  }
  for (const x of p.naming ?? []) if (x.quality === 'nearest export') L.push(`  names in ${x.image} are the nearest export before the address: ${x.why}`);
  L.push(`  instructions per thread: ${p.threads.map((t) => `${t.thread} ${t.instructions}${t.samples ? ` (${t.samples} samples)` : ''}${t.noTranslationSlot ? ' (interpreter only: no translation slot was free)' : ''}`).join('; ')}`);
  const noSlot = p.threads.filter((t) => t.noTranslationSlot).length; if (noSlot) L.push(`  ${noSlot} thread${noSlot > 1 ? 's' : ''} ran on the interpreter only: every register-file slot of the translation tier was taken (engine/translate.js attach)`);
  L.push(...timeLines(p.time));
  return L;
}
