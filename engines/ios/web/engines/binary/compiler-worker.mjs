// A compiler Worker (no COOP/COEP required; the page's ?engine-query=tcompile=worker): the engine Worker's tier finds a hot region's blocks itself (discover,
// with what its interpreter ran) and posts them here; this Worker makes their bodies and module (compileBlocksBatch: the same bytes the tier makes on its own
// thread) and compiles the module, then posts the module and the bodies back.
// ?engine-query=tcompile=worker&tprewarm=1 (off by default): before posting the module, this Worker calls each region once with an allowance of 0, on an instance
// of its own over empty memories (the region refuses the entry, engine/translate.js budgetEdges, or bails at its first block: nothing of the run's is touched),
// so that the browser's lazy compilation of each function (Liftoff, on its first call) happens here; a module posted to another Worker shares its compiled code.
let translateModPromise = null;
function getTranslateMod() {
  return translateModPromise ??= import('./runtime/engine/translate.js');
}

let canTransferModule = true;
const prewarm = new URLSearchParams(self.location.search).get('tprewarm') !== '0';
const tierUpOn = new URLSearchParams(self.location.search).get('ttierup') !== '0';
let dummy = null;
let tierDriverMod = null;
let exitDriverMod = null;
let tierCancelGen = 0;
const tieredMods = new WeakSet();
const tieredFns = new WeakMap();
const yieldChannel = typeof MessageChannel === 'function' ? new MessageChannel() : null;
let yieldResolve = null;
if (yieldChannel) yieldChannel.port1.onmessage = () => { const r = yieldResolve; yieldResolve = null; r?.(); };
const yieldTurn = () => yieldChannel
  ? new Promise((r) => { yieldResolve = r; yieldChannel.port2.postMessage(null); })
  : new Promise((r) => setTimeout(r, 0));

function getTierDriver() {
  if (tierDriverMod) return tierDriverMod;
  // Wasm loop calling call_indirect(64, 0, 0, idx) `iters` times to decrement V8's Liftoff tiering budget into background TurboFan compilation.
  // type 0: (i32, i32, i32) -> f64; type 1: (i32, i32) -> void
  const body = [
    0x03, 0x40,                   // loop
    0x41, 0xc0, 0x00,             // i32.const 64 (slot)
    0x41, 0x00,                   // i32.const 0 (entry)
    0x41, 0x00,                   // i32.const 0 (allowed -> immediate budgetEdges refusal)
    0x20, 0x00,                   // local.get 0 (table idx)
    0x11, 0x00, 0x00,             // call_indirect type 0 table 0
    0x1a,                         // drop
    0x20, 0x01, 0x41, 0x01, 0x6b, // local.get 1 - 1
    0x22, 0x01,                   // local.tee 1
    0x0d, 0x00,                   // br_if 0
    0x0b,                         // end loop
    0x0b,                         // end func
  ];
  const typeSec = [2, 0x60, 3, 0x7f, 0x7f, 0x7f, 1, 0x7c, 0x60, 2, 0x7f, 0x7f, 0];
  const bytes = new Uint8Array([
    0, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
    1, typeSec.length, ...typeSec,
    2, 9, 1, 1, 0x6d, 1, 0x74, 0x01, 0x70, 0x00, 0x00,
    3, 2, 1, 1,
    7, 5, 1, 1, 0x64, 0x00, 0x00,
    10, body.length + 3, 1, body.length + 1, 0, ...body,
  ]);
  tierDriverMod = new WebAssembly.Module(bytes);
  return tierDriverMod;
}

function getExitDriver() {
  if (exitDriverMod) return exitDriverMod;
  // Wasm loop calling exitHelper h0(64, 0n, 1, 0, 0) `iters` times so the shared chain-cache exit trampoline compiles with TurboFan too.
  // type 0: (i32, i64, i32, i32, i32) -> f64; type 1: (i32, i32) -> void
  const body = [
    0x03, 0x40,                   // loop
    0x41, 0xc0, 0x00,             // i32.const 64 (slot)
    0x42, 0x00,                   // i64.const 0 (npc)
    0x41, 0x01,                   // i32.const 1 (reason = bail -> immediate return)
    0x41, 0x00,                   // i32.const 0 (allowed)
    0x41, 0x00,                   // i32.const 0 (cnt)
    0x20, 0x00,                   // local.get 0 (table idx)
    0x11, 0x00, 0x00,             // call_indirect type 0 table 0
    0x1a,                         // drop
    0x20, 0x01, 0x41, 0x01, 0x6b, // local.get 1 - 1
    0x22, 0x01,                   // local.tee 1
    0x0d, 0x00,                   // br_if 0
    0x0b,                         // end loop
    0x0b,                         // end func
  ];
  const typeSec = [2, 0x60, 5, 0x7f, 0x7e, 0x7f, 0x7f, 0x7f, 1, 0x7c, 0x60, 2, 0x7f, 0x7f, 0];
  const bytes = new Uint8Array([
    0, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
    1, typeSec.length, ...typeSec,
    2, 9, 1, 1, 0x6d, 1, 0x74, 0x01, 0x70, 0x00, 0x00,
    3, 2, 1, 1,
    7, 5, 1, 1, 0x64, 0x00, 0x00,
    10, body.length + 3, 1, body.length + 1, 0, ...body,
  ]);
  exitDriverMod = new WebAssembly.Module(bytes);
  return exitDriverMod;
}

function getDummy() {
  dummy ??= { g: new WebAssembly.Memory({ address: 'i64', initial: 1n }), s: new WebAssembly.Memory({ initial: 1 }), z: new WebAssembly.Global({ value: 'i64', mutable: true }, 0n), t: new WebAssembly.Table({ element: 'anyfunc', initial: 0 }), h: () => 1, fm: () => 0, ff: () => 0 };
  return dummy;
}

/** Calls every region of `mod` once (allowance 0) on throwaway memories: the number called. Never with a shared-memory module (its imports need SharedArrayBuffer). */
function prewarmModule(mod, count, config) {
  if (config?.shared || config?.module?.shared) return 0;
  const exports = new WebAssembly.Instance(mod, { m: getDummy() }).exports;
  let n = 0; for (let i = 0; i < count; i++) { try { exports[`f${i}`](64, 0, 0); } catch { /* a trap on the empty memories: compiled all the same */ } n++; }
  if (exports.h0) { try { exports.h0(64, 0n, 1, 0, 0); } catch {} }
  return n;
}

/** Drives budget-refusal calls in Wasm past V8's 13M tiering budget (~115k calls, ~2ms/fn) to enqueue native background TurboFan compilation; yields via MessageChannel every 8 fns (0.02ms, no 4ms timer clamp) so cancelTierUp aborts fast. */
async function tierUpModuleAsync(mod, count, iters = 115000, indices = null, gen = tierCancelGen) {
  if (!tierUpOn || !mod || !(count > 0) || tieredMods.has(mod)) return { tiered: 0, cancelled: false };
  try {
    let seen = tieredFns.get(mod);
    if (!seen || seen.length !== count + 1) { seen = new Uint8Array(count + 1); tieredFns.set(mod, seen); }
    const exports = new WebAssembly.Instance(mod, { m: getDummy() }).exports;
    if (gen !== tierCancelGen) return { tiered: 0, cancelled: true };
    if (exports.h0 && !seen[count]) {
      try {
        const xt = new WebAssembly.Table({ element: 'anyfunc', initial: 1 });
        xt.set(0, exports.h0);
        new WebAssembly.Instance(getExitDriver(), { m: { t: xt } }).exports.d(0, iters);
        seen[count] = 1;
      } catch { /* ignore */ }
    }
    const isFull = !(Array.isArray(indices) && indices.length && indices.length < count);
    const work = [];
    if (Array.isArray(indices) && indices.length) {
      for (let k = 0; k < indices.length; k++) { const i = indices[k]; if (i >= 0 && i < count && !seen[i] && exports[`f${i}`]) work.push(i); }
    } else {
      for (let i = 0; i < count; i++) if (!seen[i] && exports[`f${i}`]) work.push(i);
    }
    if (!work.length) { if (isFull) tieredMods.add(mod); return { tiered: 0, cancelled: false }; }
    const t = new WebAssembly.Table({ element: 'anyfunc', initial: count });
    for (let k = 0; k < work.length; k++) t.set(work[k], exports[`f${work[k]}`]);
    const drive = new WebAssembly.Instance(getTierDriver(), { m: { t } }).exports.d;
    let n = 0;
    for (let k = 0; k < work.length; k++) {
      if (gen !== tierCancelGen) return { tiered: n, cancelled: true };
      try { drive(work[k], iters); seen[work[k]] = 1; n++; } catch { /* skip any region that trapped on empty memory */ }
      if ((k & 7) === 7 && k + 1 < work.length) await yieldTurn();
    }
    if (gen !== tierCancelGen) return { tiered: n, cancelled: true };
    if (isFull) tieredMods.add(mod);
    return { tiered: n, cancelled: false };
  } catch { return { tiered: 0, cancelled: false }; }
}

self.onmessage = async ({ data }) => {
  const { id, op } = data ?? {};
  if (op === 'ping') { postMessage({ id, ok: true }); return; }
  if (op === 'cancelTierUp') { tierCancelGen++; return; }
  if (op === 'tierUp') {
    const gen = tierCancelGen;
    const res = (data.mod && !data.shared && data.count > 0)
      ? await tierUpModuleAsync(data.mod, data.count, data.tierIters ?? 115000, data.indices ?? null, gen)
      : { tiered: 0, cancelled: false };
    if (id !== undefined) postMessage({ id, op: 'tierUpDone', tiered: res.tiered, cancelled: res.cancelled });
    return;
  }
  if (op === 'compileBytes') {
    const t0 = performance.now();
    try {
      if (!canTransferModule) { postMessage({ id, mod: null, error: 'cannot clone WebAssembly.Module' }); return; }
      const mod = await WebAssembly.compile(data.wasmBytes);
      let prewarmed = 0, prewarmMs = 0;
      const wantPrewarm = data.prewarm ?? prewarm;
      if (wantPrewarm && !data.shared && data.count > 0) {
        const t1 = performance.now();
        try { prewarmed = prewarmModule(mod, data.count, { shared: !!data.shared }); } catch { prewarmed = 0; }
        prewarmMs = performance.now() - t1;
      }
      try {
        postMessage({ id, mod, compileMs: performance.now() - t0, prewarmed, prewarmMs });
        if (data.tierUp && tierUpOn && !data.shared && data.count > 0) {
          const gen = tierCancelGen;
          setTimeout(() => { tierUpModuleAsync(mod, data.count, data.tierIters ?? 115000, null, gen); }, 0);
        }
        return;
      }
      catch { canTransferModule = false; postMessage({ id, mod: null, error: 'cannot clone WebAssembly.Module' }); return; }
    } catch (error) {
      postMessage({ id, mod: null, error: String(error?.message ?? error) });
      return;
    }
  }
  if (op === 'compileSystemBatch') {
    const t0 = performance.now();
    try {
      if (!canTransferModule) { postMessage({ id, mod: null, error: 'cannot clone WebAssembly.Module' }); return; }
      const { compileSystemBatch } = await getTranslateMod();
      const { wasmBytes, bodies } = compileSystemBatch(data.packed, data.meta, data.config);
      const mod = await WebAssembly.compile(wasmBytes);
      let prewarmed = 0, prewarmMs = 0;
      const wantPrewarm = data.prewarm ?? prewarm;
      if (wantPrewarm && !data.shared && data.meta.length > 0) {
        const t1 = performance.now();
        try { prewarmed = prewarmModule(mod, data.meta.length, { shared: !!data.shared }); } catch { prewarmed = 0; }
        prewarmMs = performance.now() - t1;
      }
      const transfer = bodies ? bodies.map((b) => b.buffer) : [];
      try {
        postMessage({ id, mod, bodies, compileMs: performance.now() - t0, prewarmed, prewarmMs }, transfer);
        if (data.tierUp && tierUpOn && !data.shared && data.meta.length > 0) {
          const gen = tierCancelGen;
          setTimeout(() => { tierUpModuleAsync(mod, data.meta.length, data.tierIters ?? 115000, data.tierIndices ?? null, gen); }, 0);
        }
        return;
      } catch {
        canTransferModule = false; postMessage({ id, mod: null, error: 'cannot clone WebAssembly.Module' }); return;
      }
    } catch (error) {
      postMessage({ id, mod: null, error: String(error?.message ?? error) });
      return;
    }
  }
  if (op !== 'compile') return;
  const t0 = performance.now();
  try {
    const { compileBlocksBatch } = await getTranslateMod();
    const { bodies, writeMasks, wasmBytes } = compileBlocksBatch(data.list, data.config);
    const transfer = bodies.map((b) => b.buffer);
    let mod = null;
    if (canTransferModule) { try { mod = await WebAssembly.compile(wasmBytes); } catch { mod = null; } }
    if (mod) {
      let prewarmed = 0, prewarmMs = 0;
      if (prewarm) { const t1 = performance.now(); try { prewarmed = prewarmModule(mod, bodies.length, data.config); } catch { prewarmed = 0; } prewarmMs = performance.now() - t1; }
      try { postMessage({ id, mod, bodies, writeMasks, compileMs: performance.now() - t0, prewarmed, prewarmMs }, transfer); return; } catch { canTransferModule = false; }   // a browser that cannot clone a WebAssembly.Module between Workers: the bytes instead
    }
    postMessage({ id, mod: null, wasmBytes, bodies, writeMasks, compileMs: performance.now() - t0 }, [wasmBytes.buffer, ...transfer]);
  } catch (error) {
    postMessage({ id, error: String(error?.message ?? error) });
  }
};
