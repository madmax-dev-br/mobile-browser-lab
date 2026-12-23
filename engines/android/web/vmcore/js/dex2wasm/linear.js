// Production profile-guided dex2wasm Design A ("linear") tier for vmcore (experiments/dex2wasm/README.md).
//
// Compiles hot linked DEX methods to a WebAssembly module sharing core.wasm's linear memory:
// - DEX registers become Wasm locals; objects stay records in the core's collected heap (fully compatible with minor/full GC).
// - Direct C natives (tier_native) and direct host calls (tier_invoke_host) run WITHOUT deoptimizing on OK.
// - Exceptions, monitors, class-init gates, uncompiled callees, budget stops, yields, OOM, HOST_BLOCKED and HOST_FRAME
//   deoptimize seamlessly back into interp.c with exact instruction/call counts and exact stack frames.
// - Entry from interp.c uses Method.fast = FAST_COMPILED (31) | (tableIndex << 5): zero overhead on non-compiled methods.
// - Browser-Worker-safe (shared & unshared memory, zero Node APIs, zero global 54k-class hierarchy scan).
import { Module, Code, T, OP } from './wasm-encoder.js?v=c69b9d5d6e0e';
import { buildCfg, emitStructured } from './dex-ir.js?v=c69b9d5d6e0e';

export const KIND = t => t === 'V' ? null : t === 'F' ? 'F' : t === 'J' ? 'J' : t === 'D' ? 'D' : (t[0] === 'L' || t[0] === '[') ? 'R' : 'I';
export const WT = { I: T.i32, R: T.i32, Z: T.i32, F: T.f32, J: T.i64, D: T.f64 };
export const CLS = { I: 'n', R: 'n', Z: 'n', F: 'f', J: 'w', D: 'd', H: '-', X: '-' };
const STORE_OF = { n: OP.i32_store, f: OP.f32_store, w: OP.i64_store, d: OP.f64_store };
const METHOD = { code: 0, registers: 4, ins: 8, kind: 12, owner: 16, flags: 20, vtableIndex: 24, pool: 28, id: 32, fast: 44 };
const CLASS = { super: 0, instanceSize: 4, flags: 12, depth: 16, display: 20, vtable: 24, itable: 32, initState: 48, component: 64 };
const TH = {
  stackBase: 4, stackEnd: 8, status: 12, detail: 16, interrupt: 20, quantumCut: 28, steps: 32, maxSteps: 40, result: 48, calls: 56,
  tlabTop: 68, tlabEnd: 72, quantum: 76, stackTop: 2128, frame: 2132, pc: 2136, depth: 2140, throwing: 2144, maxDepth: 2148,
  flags: 2160, args: 2304,
};
const GC_OFF = { base: 4, end: 8, startBits: 12, grow: 196, cards: 432 };
const HOST_STATE_TIER_ENTER = 228;
const NATIVE_NOTHING = 3, METHOD_UNLINKED = 0x7fff0001, METHOD_UNBOUND = 0x7fff0003, HOST_FIELD = 0x80000000;
const NATIVE_DEFER = 0x7fff0100, HOST_THROW = 0x7fff0110, HOST_FRAME = 0x7fff0111;
const METHOD_HOST_DISPATCH = 64, METHOD_SYNTHETIC = 128;
const CLASS_INTERFACE = 4, CLASS_ARRAY = 1, CLASS_PRIMITIVE = 8, CLASS_MISSING = 64, INITIALIZED = 2;
const ACC_STATIC = 0x8, ACC_FINAL = 0x10;
export const FAST_COMPILED = 31;
export const PENDING = { OK: 0, RESUME: 1, COLLECT: 2, THROWING: 3, STOP: 4, HOST_FRAME: 5 };
const CANON_F32 = 0x7fc00000, CANON_F64 = 0x7ff8000000000000n;

export function join(a, b) {
  if (a === b || b === undefined) return a; if (a === undefined) return b;
  if (a === 'X' || b === 'X' || a === 'H' || b === 'H') return 'X';
  if (a === 'J' || b === 'J' || a === 'D' || b === 'D') return (a === 'J' || a === 'D') && (b === 'J' || b === 'D') ? 'J' : 'X';
  if (a === 'R' || b === 'R') return 'R';
  return 'I';
}

function poolEntryIndex(e) { return typeof e === 'number' ? Math.trunc(e / 16) : e.index; }
function methodUnitsCount(mi) {
  if (mi.codeOff && mi.dex) return mi.dex.reader.view.getUint32(mi.codeOff + 12, true);
  return mi.def?.code?.units ?? 0;
}
function methodParamsAndResult(mi) {
  const sig = mi.nameSig;
  const open = sig.indexOf('('), close = sig.indexOf(')', open);
  const res = sig.slice(close + 1);
  const params = [];
  if (!(mi.accessFlags & ACC_STATIC)) params.push('R');
  for (let i = open + 1; i < close; i++) {
    const ch = sig.charCodeAt(i);
    if (ch === 76) { params.push('R'); i = sig.indexOf(';', i); }
    else if (ch === 91) { params.push('R'); while (sig.charCodeAt(i) === 91) i++; if (sig.charCodeAt(i) === 76) i = sig.indexOf(';', i); }
    else params.push(KIND(sig[i]));
  }
  return { params, result: KIND(res), isStatic: !!(mi.accessFlags & ACC_STATIC) };
}

function methodHasBackEdge(u16, base16, nUnits) {
  for (let pc = 0; pc < nUnits;) {
    const w = u16[base16 + pc], op = w & 255;
    if (op === 0 && w !== 0) {
      if (w === 0x0100) pc += 4 + 2 * u16[base16 + pc + 1];
      else if (w === 0x0200) pc += 2 + 4 * u16[base16 + pc + 1];
      else if (w === 0x0300) pc += 4 + Math.ceil((u16[base16 + pc + 1] * (u16[base16 + pc + 2] | (u16[base16 + pc + 3] << 16))) / 2);
      else pc += 1;
      continue;
    }
    if (op === 0x28) { const off = ((w >> 8) << 24) >> 24; if (off <= 0) return true; pc += 1; continue; }
    if (op === 0x29 || (op >= 0x32 && op <= 0x3d)) { const off = (u16[base16 + pc + 1] << 16) >> 16; if (off <= 0) return true; pc += 2; continue; }
    if (op === 0x2a) { const off = (u16[base16 + pc + 1] | (u16[base16 + pc + 2] << 16)) | 0; if (off <= 0) return true; pc += 3; continue; }
    // Instruction length
    if ((op >= 0x2d && op <= 0x3d) || (op >= 0x44 && op <= 0x6d) || (op >= 0x90 && op <= 0xaf) || (op >= 0xd0 && op <= 0xe2)
      || op === 0x02 || op === 0x05 || op === 0x08 || op === 0x13 || op === 0x15 || op === 0x16 || op === 0x19
      || op === 0x1a || op === 0x1c || op === 0x1f || op === 0x20 || op === 0x22 || op === 0x23 || op === 0xfe || op === 0xff) pc += 2;
    else if ((op >= 0x6e && op <= 0x78) || op === 0x03 || op === 0x06 || op === 0x09 || op === 0x14 || op === 0x17
      || op === 0x1b || op === 0x24 || op === 0x25 || op === 0x26 || op === 0x2b || op === 0x2c
      || op === 0xf0 || op === 0xf1 || op === 0xfc || op === 0xfd) pc += 3;
    else if (op === 0xfa || op === 0xfb) pc += 4;
    else if (op === 0x18) pc += 5;
    else pc += 1;
  }
  return false;
}

export class LinearCompiler {
  constructor(engine, { count = true, polls = true, inline = true, maxMethods = 400, maxDexInstructions = 18000 } = {}) {
    this.engine = engine; this.linker = engine.linker;
    this.options = { count, polls, inline, maxMethods, maxDexInstructions };
    const r32 = a => this.linker.r32(a); this.r32 = r32;
    const h = engine.h, grow = r32(h + GC_OFF.grow), base = r32(h + GC_OFF.base);
    const cardLimit = grow ? r32(grow) : r32(h + GC_OFF.end);
    this.rt = {
      heapBase: base,
      heapSpan: (cardLimit - base) >>> 0,
      cards: r32(h + GC_OFF.cards),
      startBits: r32(h + GC_OFF.startBits),
      stopWord: r32(this.linker.vm + 56) || 0,
      nativeCount: engine.x.vm_native_count() >>> 0,
    };
    if (!this.rt.stopWord) this.rt.stopWord = this.linker.alloc(8);
    // Reuse a single metaspace sideTable across tier recompilations so metaspace never leaks.
    if (!engine._tierSideTable) engine._tierSideTable = this.linker.alloc(4 * this.linker.maxMethods);
    this.sideTable = engine._tierSideTable;
    this.stats = { methods: 0, rejected: new Map(), dexInstructions: 0, compileMs: 0, wasmBytes: 0, deoptSites: 0, devirtualized: 0, icDevirt: 0, indirect: 0, inlined: 0, hostCalls: 0, nativeCalls: 0 };
  }

  constantOf(mi, i) { const at = mi.poolAddress + 16 * i; return { at, a: this.r32(at), b: this.r32(at + 4), c: this.r32(at + 8), d: this.r32(at + 12) }; }

  isTrivialAccessor(mi) {
    if (!mi || !mi.hasCode || mi.routed || this.r32(mi.address + METHOD.kind) !== 0) return null;
    if (methodUnitsCount(mi) !== 3) return null;
    if (this.r32(mi.address + 40) !== 0) return null;   // has tries
    const codeAddr = this.r32(mi.address + METHOD.code);
    if (!codeAddr) return null;
    const u16 = this.linker.u16, base16 = codeAddr >>> 1;
    const u0 = u16[base16], op0 = u0 & 255, A = (u0 >> 8) & 15, B = u0 >> 12;
    const u2 = u16[base16 + 2], op1 = u2 & 255, regs = mi.registers, ins = mi.ins, self = regs - ins;
    if (op0 >= 0x52 && op0 <= 0x58 && B === self && ins === 1 && (op1 === 0x0f || op1 === 0x10 || op1 === 0x11) && (u2 >> 8) === A) return { get: true, op: op0, poolIdx: u16[base16 + 1] };
    if (op0 >= 0x59 && op0 <= 0x5f && B === self && op1 === 0x0e && ins === (op0 === 0x5a ? 3 : 2) && A === self + 1) return { get: false, op: op0, poolIdx: u16[base16 + 1] };
    return null;
  }

  /** Compiles a ranked list of MethodInfo candidates (already linked; zero eager resolution side effects!). Supports optional chunked yielding (`chunkMs > 0`) to avoid UI hitches. */
  async compile(seedMethods, { chunkMs = 0, shouldAbort = null } = {}) {
    const t0 = performance.now(), plan = new Map(), selected = [];
    let totalIns = 0, sliceStart = performance.now();
    const maybeYield = async () => {
      if (chunkMs > 0 && performance.now() - sliceStart >= chunkMs) {
        await new Promise(resolve => setTimeout(resolve, 0));
        sliceStart = performance.now();
      }
      return shouldAbort !== null && shouldAbort();
    };
    const tryAdd = mi => {
      if (!mi || plan.has(mi)) return false;
      if (selected.length >= this.options.maxMethods || totalIns >= this.options.maxDexInstructions) return false;
      if (!mi.hasCode || mi.routed || mi.name === '<clinit>' || (mi.flags & METHOD_SYNTHETIC)) { plan.set(mi, null); return false; }
      if (this.r32(mi.address + METHOD.kind) !== 0) { plan.set(mi, null); return false; }
      const codeAddr = this.r32(mi.address + METHOD.code), nUnits = methodUnitsCount(mi);
      if (!codeAddr || !nUnits || nUnits > 1200) { plan.set(mi, null); return false; }
      if (mi.ins > 440 || mi.registers > 256) { plan.set(mi, null); return false; }
      let cfg;
      const units = new Uint16Array(this.engine.memory.buffer, codeAddr, nUnits).slice();
      try { cfg = buildCfg(units); } catch (e) { this.reject(mi, e.message); plan.set(mi, null); return false; }
      const entry = { mi, units, cfg, codeAddr, hasLoop: cfg.blocks.some(b => b.loopHeader), compiledCalls: 0, entryDeopt: false };
      plan.set(mi, entry);
      selected.push(entry);
      totalIns += cfg.order.length;
      return true;
    };

    for (const mi of seedMethods) {
      if (selected.length >= this.options.maxMethods || totalIns >= this.options.maxDexInstructions) break;
      tryAdd(mi);
      if (await maybeYield()) return null;
    }
    // Pull in up to 2 hops of direct / final / IC-cached linked callees so hot call trees stay inside compiled Wasm!
    for (let hop = 0; hop < 2; hop++) {
      const waveEnd = selected.length;
      for (let idx = 0; idx < waveEnd && selected.length < this.options.maxMethods && totalIns < this.options.maxDexInstructions; idx++) {
        const m = selected[idx];
        for (const ins of m.cfg.order) {
          if (selected.length >= this.options.maxMethods || totalIns >= this.options.maxDexInstructions) break;
          if (!ins.args || !(ins.op >= 0x6e && ins.op <= 0x78) || ins.op === 0x73) continue;
          const target = this.directTargetOf(m.mi, ins);
          if (target && !plan.has(target)) tryAdd(target);
          else if ((ins.op === 0x72 || ins.op === 0x78)) {
            const k = this.constantOf(m.mi, ins.idx);
            if (k.d) { const icMi = this.linker.methodsAt.get(k.d); if (icMi && !plan.has(icMi)) tryAdd(icMi); }
          }
        }
        if (await maybeYield()) return null;
      }
    }

    if (selected.length === 0) return null;

    const M = new Module(); this.M = M;
    const minPages = this.engine.memory.buffer.byteLength >>> 16;
    M.importMemory('env', 'memory', { min: minPages, max: 32768, shared: this.engine.shared === true });
    this.F = {
      native: M.importFunc('core', 'tier_native', [T.i32, T.i32, T.i32], [T.i32]),
      allocSlow: M.importFunc('core', 'tier_alloc_slow', [T.i32, T.i32], [T.i32]),
      isSubtype: M.importFunc('core', 'tier_is_subtype', [T.i32, T.i32], [T.i32]),
      ifaceTarget: M.importFunc('core', 'tier_iface_target', [T.i32, T.i32], [T.i32]),
      fmod: M.importFunc('core', 'tier_fmod', [T.f64, T.f64], [T.f64]),
      invokeHost: M.importFunc('core', 'tier_invoke_host', [T.i32, T.i32, T.i32, T.i32, T.i32, T.i32, T.i32], [T.i32]),
    };
    this.G = {
      t: M.addGlobal(T.i32, true, new Code().i32c(0)),
      stackEnd: M.addGlobal(T.i32, true, new Code().i32c(0)),
      maxDepth: M.addGlobal(T.i32, true, new Code().i32c(0x7fffffff)),
      pending: M.addGlobal(T.i32, true, new Code().i32c(0)),
      quantum: M.addGlobal(T.i32, true, new Code().i32c(20000)),
      entries: M.addGlobal(T.i32, true, new Code().i32c(0)),
      deopts: M.addGlobal(T.i32, true, new Code().i32c(0)),
    };
    M.exportGlobal('entries', this.G.entries);
    M.exportGlobal('deopts', this.G.deopts);

    this.funcOf = new Map();
    const N = selected.length;
    let tableIndex = 1;
    for (const m of selected) {
      m.sig = methodParamsAndResult(m.mi);
      m.func = M.declareFunc([T.i32, T.i32, ...m.sig.params.map(k => WT[k])], m.sig.result ? [WT[m.sig.result]] : [], m.mi.key);
      m.table = tableIndex++;
      this.funcOf.set(m.mi, m);
    }
    const wrappers = [];
    for (const m of selected) {
      m.wrapper = M.declareFunc([T.i32, T.i32], [], 'w:' + m.mi.id);
      wrappers.push(m.wrapper);
    }
    this.F.generic = M.declareFunc([T.i32, T.i32, T.i32, T.i32, T.i32], [T.i32], 'invokeGeneric');
    this.F.pollSlow = M.declareFunc([], [T.i32], 'pollSlow');
    // Direct Wasm-to-Wasm entry called from core.wasm __indirect_function_table: (t, tableIndex, fp, depth) -> tr (0=OK, 1=DEOPT, 2=STOP, 4=HOST_FRAME)
    this.F.enter = M.declareFunc([T.i32, T.i32, T.i32, T.i32], [T.i32], 'enter');
    M.exportFunc('enter', this.F.enter);

    this.table = M.addTable(T.funcref, 2 * N + 1);
    M.addElements(0, 1, [...selected.map(m => m.func), ...wrappers]);

    for (const m of selected) m.mayCollect = false;
    for (let changed = true; changed;) {
      changed = false;
      for (const m of selected) {
        if (m.mayCollect) continue;
        for (const ins of m.cfg.order) {
          let may = ins.op === 0x22 || ins.op === 0x23 || ins.op === 0x24 || ins.op === 0x25 || ins.op === 0x1a || ins.op === 0x1b || ins.op === 0x1c;
          if (!may && ins.op >= 0x6e && ins.op <= 0x78 && ins.op !== 0x73) {
            const target = this.directTargetOf(m.mi, ins);
            const compiled = target ? this.funcOf.get(target) : null;
            may = !compiled || compiled.mayCollect;
          }
          if (may) { m.mayCollect = true; changed = true; break; }
        }
      }
    }

    // Score each method: detect whether block 0 unconditionally deopts OR if the method has hot uncompiled direct calls
    for (const m of selected) {
      let uncompiledDirect = 0;
      for (const ins of m.cfg.entry.instructions) {
        if (ins.op === 0x1d || ins.op === 0x1e || ins.op === 0x27) { m.entryDeopt = true; break; }
        if (ins.op >= 0x52 && ins.op <= 0x5f) { const k = this.constantOf(m.mi, ins.idx); if (!k.a || k.a >= HOST_FIELD) { m.entryDeopt = true; break; } }
        if (ins.op >= 0x6e && ins.op <= 0x78 && ins.op !== 0x73) {
          const k = this.constantOf(m.mi, ins.idx);
          if (!k.a) { m.entryDeopt = true; break; }
          const target = this.directTargetOf(m.mi, ins);
          if (target) {
            const kind = this.r32(target.address + METHOD.kind);
            if ((kind === 0 || kind === METHOD_UNLINKED) && !this.funcOf.has(target)) { m.entryDeopt = true; break; }
          }
        }
      }
      for (const ins of m.cfg.order) {
        if (ins.op === 0x1d || ins.op === 0x1e) m.hasMonitor = true;
        if (ins.op >= 0x6e && ins.op <= 0x78 && ins.op !== 0x73) {
          const target = this.directTargetOf(m.mi, ins);
          if (target) {
            if (this.funcOf.has(target)) m.compiledCalls++;
            else {
              const kind = this.r32(target.address + METHOD.kind);
              if (kind === 0 || kind === METHOD_UNLINKED) uncompiledDirect++;
            }
          } else if ((ins.op === 0x72 || ins.op === 0x78) && this.icTargetOf(m.mi, ins)) m.compiledCalls++;
        }
      }
      m.uncompiledDirect = uncompiledDirect;
    }

    const validMethods = [];
    for (const m of selected) {
      const gen = new MethodGen(this, m);
      try {
        gen.generate();
        this.stats.methods++;
        this.stats.dexInstructions += m.cfg.order.length;
        validMethods.push(m);
      } catch (e) {
        this.reject(m.mi, e.message);
        const stub = new Code();
        stub.i32c(1).gset(this.G.pending);
        stub.gget(this.G.t).get(0).st32(TH.frame);
        stub.gget(this.G.t).i32c(m.codeAddr).st32(TH.pc);
        stub.gget(this.G.t).get(1).st32(TH.depth);
        stub.gget(this.G.t).get(0).i32c(12 + 4 * m.mi.registers).op(OP.i32_add).st32(TH.stackTop);
        stub.gget(this.G.t).i32c(0).st32(TH.throwing);
        let r = m.mi.registers - m.mi.ins, p = 2;
        for (const k of m.sig.params) {
          stub.get(0).get(p++).mem(STORE_OF[CLS[k]], k === 'J' || k === 'D' ? 3 : 2, 12 + 4 * r);
          r += (k === 'J' || k === 'D') ? 2 : 1;
        }
        if (m.sig.result) { if (m.sig.result === 'F') stub.f32c(0); else if (m.sig.result === 'D') stub.f64c(0n); else if (m.sig.result === 'J') stub.i64c(0); else stub.i32c(0); }
        stub.ret();
        M.setBody(m.func, [], stub);
        m.deoptOnly = true;
      }
      this.genWrapper(m);
      if (await maybeYield()) return null;
    }

    this.genGeneric();
    this.genPollSlow();
    this.genEnter(N);

    const bytes = M.encode();
    this.stats.wasmBytes = bytes.length;
    this.stats.compileMs = performance.now() - t0;
    return { bytes, methods: validMethods, allMethods: selected, sideTable: this.sideTable, count: N, stats: this.stats };
  }

  reject(mi, why) { const n = this.stats.rejected.get(why) ?? []; n.push(mi.key); this.stats.rejected.set(why, n); }

  /** Sound O(1) direct target (no global hierarchy scan!): static, direct, super, final virtual, or IC-monomorphic interface target. */
  directTargetOf(mi, ins) {
    const k = this.constantOf(mi, ins.idx), L = this.linker; if (!k.a) return null;
    const op = ins.op, base = op >= 0x74 ? op - 6 : op;
    if (base === 0x71 || base === 0x70 || base === 0x6f) return L.methodsAt.get(k.a) ?? null;
    if (base === 0x6e && k.b !== 0xffffffff) {
      const ref = L.methodsAt.get(k.a);
      if (ref && ((ref.accessFlags & ACC_FINAL) || ((ref.owner?.accessFlags ?? 0) & ACC_FINAL))) return ref;
    }
    return null;
  }

  /** Profile-guided monomorphic target from interpreter's interface inline cache (k.c = receiver Class*, k.d = selected Method*). */
  icTargetOf(mi, ins) {
    const k = this.constantOf(mi, ins.idx);
    if (!k.c || !k.d) return null;
    const target = this.linker.methodsAt.get(k.d);
    if (!target) return null;
    const callee = this.funcOf.get(target);
    return callee && !callee.deoptOnly ? { rc: k.c, callee } : null;
  }

  genWrapper(m) {
    const c = new Code(), res = m.sig.result;
    const locals = res ? [WT[res]] : [];
    c.get(0).get(1);   // fp, depth
    let woff = 0;
    for (const k of m.sig.params) {
      if (k === 'J') { c.gget(this.G.t).ld64(TH.args + 4 * woff); woff += 2; }
      else if (k === 'D') { c.gget(this.G.t).mem(OP.f64_load, 3, TH.args + 4 * woff); woff += 2; }
      else if (k === 'F') { c.gget(this.G.t).mem(OP.f32_load, 2, TH.args + 4 * woff); woff += 1; }
      else { c.gget(this.G.t).ld32(TH.args + 4 * woff); woff += 1; }
    }
    c.call(m.func);
    if (res) c.set(2);
    c.gget(this.G.pending).eqz_().if_();
    if (!res) {
      c.gget(this.G.t).i64c(0).st64(TH.result);
    } else if (res === 'J') {
      c.gget(this.G.t).get(2).st64(TH.result);
    } else if (res === 'D') {
      c.gget(this.G.t).f64c(CANON_F64).get(2).get(2).get(2).op(OP.f64_ne).op(OP.select).mem(OP.f64_store, 3, TH.result);
    } else if (res === 'F') {
      c.gget(this.G.t).f32c(CANON_F32).get(2).get(2).get(2).op(OP.f32_ne).op(OP.select).op(OP.i32_reinterpret_f32).op(OP.i64_extend_i32_u).st64(TH.result);
    } else {
      c.gget(this.G.t).get(2).op(OP.i64_extend_i32_u).st64(TH.result);
    }
    c.end();
    this.M.setBody(m.wrapper, locals, c);
  }

  genEnter(N) {
    // Pure Wasm-to-Wasm enter(t, tableIndex, fp, depth) -> tr (0=OK, 1=DEOPT_RESUME, 2=STOP, 4=HOST_FRAME)
    // params: 0=t, 1=tableIndex, 2=fp, 3=depth
    // locals: 4=prevT, 5=prevEnd, 6=prevMax, 7=prevPend, 8=prevQ, 9=p, 10=tmp
    const c = new Code();
    const wrapType = this.M.funcType([T.i32, T.i32], []);
    c.gget(this.G.entries).i32c(1).op(OP.i32_add).gset(this.G.entries);
    // Save outer globals for re-entrancy (compiled -> host -> compiled)
    c.gget(this.G.t).set(4).gget(this.G.stackEnd).set(5).gget(this.G.maxDepth).set(6).gget(this.G.pending).set(7).gget(this.G.quantum).set(8);
    // Load thread context straight from linear memory (zero JS boundary crossings!)
    c.get(0).gset(this.G.t);
    c.get(0).ld32(TH.stackEnd).gset(this.G.stackEnd);
    c.get(0).ld32(TH.maxDepth).tee(10).if_(T.i32).get(10).else_().i32c(0x7fffffff).end().gset(this.G.maxDepth);
    c.get(0).ld32(TH.quantumCut).if_(T.i32).i32c(0).else_().get(0).ld32(TH.quantum).tee(10).if_(T.i32).get(10).else_().i32c(20000).end().end().gset(this.G.quantum);
    c.i32c(0).gset(this.G.pending);
    // Dispatch uniform wrapper at tableIndex + N
    c.get(2).get(3).get(1).i32c(N).op(OP.i32_add);
    c.byte(OP.call_indirect).u32(wrapType).u32(0);
    c.gget(this.G.pending).set(9);
    // Restore outer globals
    c.get(4).gset(this.G.t).get(5).gset(this.G.stackEnd).get(6).gset(this.G.maxDepth).get(7).gset(this.G.pending).get(8).gset(this.G.quantum);
    // Map pending -> tr: 0 -> 0, 1|3 -> 1, 2|4 -> 2, 5 -> 4
    c.get(9).eqz_().if_(T.i32).i32c(0).else_();
      c.gget(this.G.deopts).i32c(1).op(OP.i32_add).gset(this.G.deopts);
      c.get(9).i32c(PENDING.RESUME).op(OP.i32_eq).get(9).i32c(PENDING.THROWING).op(OP.i32_eq).op(OP.i32_or).if_(T.i32).i32c(1)
        .else_().get(9).i32c(PENDING.HOST_FRAME).op(OP.i32_eq).if_(T.i32).i32c(4)
        .else_().i32c(2).end().end();
    c.end();
    this.M.setBody(this.F.enter, [T.i32, T.i32, T.i32, T.i32, T.i32, T.i32, T.i32], c);
  }

  /**
   * invokeGeneric(callee, caller, op, constant, argc) ->
   *   0  = OK (value in t->result)
   *   1  = deopt BEFORE invoke (uncompiled DEX, Throwable.<init>, abstract, native throw/OOM/block/tail-frame)
   *   48 = HOST_THROW (exception in t->result; deopt AT invoke with THROWING)
   *   2  = HOST_STOP (HOST_BLOCKED/HOST_FAILED/HOST_STOPPED; t->status/detail set; deopt AT invoke with STOP)
   *   5  = HOST_FRAME (t->detail = callee Method*; deopt AT invoke with HOST_FRAME)
   */
  genGeneric() {
    // params: 0=callee, 1=caller, 2=op, 3=constant, 4=argc; locals: 5=kind, 6=status
    const c = new Code();
    c.get(0).ld32(METHOD.kind).set(5);
    c.get(5).eqz_().get(5).i32c(METHOD_UNLINKED).op(OP.i32_eq).op(OP.i32_or).if_().i32c(1).ret().end();
    c.get(5).i32c(this.rt.nativeCount).op(OP.i32_lt_u).if_();
      c.gget(this.G.t).get(5).gget(this.G.t).i32c(TH.args).op(OP.i32_add).call(this.F.native).set(6);
      c.get(6).eqz_().if_().i32c(0).ret().end();
      c.get(6).i32c(NATIVE_DEFER).op(OP.i32_ne).if_().i32c(1).ret().end();
    c.else_();
      c.get(5).i32c(METHOD_UNBOUND).op(OP.i32_ne).if_().i32c(1).ret().end();
    c.end();
    // Host trampoline (METHOD_UNBOUND or NATIVE_DEFER)
    c.gget(this.G.t).get(0).get(1).get(2).get(3).gget(this.G.t).i32c(TH.args).op(OP.i32_add).get(4).call(this.F.invokeHost).set(6);
    // Respect slice deadline quantum cut from host-bridge.js (leave t->quantumCut set so pollSlow and interp.c also see it on return)
    c.gget(this.G.t).ld32(TH.quantumCut).if_().i32c(0).gset(this.G.quantum).end();
    c.get(6).eqz_().if_().i32c(0).ret().end();
    c.get(6).i32c(HOST_THROW).op(OP.i32_eq).if_().i32c(48).ret().end();
    c.get(6).i32c(HOST_FRAME).op(OP.i32_eq).if_().i32c(5).ret().end();
    // HOST_BLOCKED / HOST_FAILED / HOST_STOPPED: record t->status and t->detail without re-running host method
    c.gget(this.G.t).get(6).st32(TH.status);
    c.gget(this.G.t).get(0).ld32(METHOD.id).st32(TH.detail);
    c.i32c(2);
    this.M.setBody(this.F.generic, [T.i32, T.i32], c);
  }

  genPollSlow() {
    const c = new Code();
    // Reset quantum from Thread.quantum (or 20000)
    c.gget(this.G.t).ld32(TH.quantum).tee(0).if_(T.i32).get(0).else_().i32c(20000).end().gset(this.G.quantum);
    c.i32c(0).ld32(this.rt.stopWord)
      .gget(this.G.t).ld32(TH.flags).i32c(2).op(OP.i32_and).op(OP.i32_or)
      .gget(this.G.t).ld32(TH.interrupt).op(OP.i32_or)
      .gget(this.G.t).ld32(TH.quantumCut).op(OP.i32_or)
      .i32c(0).op(OP.i32_ne);
    this.M.setBody(this.F.pollSlow, [T.i32], c);
  }
}

class MethodGen {
  constructor(comp, m) {
    this.comp = comp; this.m = m; this.mi = m.mi; this.rt = comp.rt; this.F = comp.F; this.G = comp.G; this.opt = comp.options;
    this.regs = m.mi.registers; this.ins = m.mi.ins;
    this.codeAddr = m.codeAddr;
    this.dex = m.mi.dex ?? m.mi.def.method.dex;
    this.locals = []; this.localOf = new Map();
    this.nparams = 2 + m.sig.params.length;   // 0=fp, 1=depth, 2..=params
    this.handlers = new Map(); this.handlerList = [];
    this.extra = 0;
  }
  local(key, type) { let i = this.localOf.get(key); if (i === undefined) { i = this.nparams + this.locals.length; this.locals.push(type); this.localOf.set(key, i); } return i; }
  reg(r, cls) { return this.local(cls + r, { n: T.i32, f: T.f32, w: T.i64, d: T.f64 }[cls]); }
  tmp(name, type = T.i32) { return this.local('$' + name, type); }

  generate() {
    const m = this.m, cfg = m.cfg;
    const entryK = new Array(this.regs).fill('X');
    { let r = this.regs - this.ins; for (const k of m.sig.params) { entryK[r] = k; if (k === 'J' || k === 'D') { entryK[r + 1] = 'H'; r += 2; } else r++; } }
    this.inK = new Map([[cfg.entry, entryK]]);
    this.analysis = true;
    for (let changed = true; changed;) {
      changed = false;
      for (const b of cfg.blocks) {
        const kin = this.inK.get(b); if (!kin) continue;
        this.code = new Code(); this.K = kin.slice(); this.emitBody(b);
        for (const s of b.succs) {
          const old = this.inK.get(s), merged = old ? old.map((k, i) => join(k, this.K[i])) : this.K.slice();
          if (!old || merged.some((k, i) => k !== old[i])) { this.inK.set(s, merged); changed = true; }
        }
      }
    }
    this.analysis = false;
    const body = new Code(); this.code = body;
    { let r = this.regs - this.ins, p = 2; for (const k of m.sig.params) { this.code.get(p++).set(this.reg(r, CLS[k])); r += (k === 'J' || k === 'D') ? 2 : 1; } }
    this.reloadCounts(this.code, 0);
    emitStructured(cfg, this, 0);
    const out = new Code();
    for (let i = 0; i < this.handlerList.length; i++) out.block();
    out.append(body);
    this.handlerList.forEach(h => { out.end(); this.emitHandler(out, h); });
    out.op(OP.unreachable);
    this.comp.M.setBody(m.func, this.locals, out);
  }

  body(b) { this.K = this.inK.get(b).slice(); this.block = b; this.emitBody(b); b.outK = this.K.slice(); }
  edge(b, s) {
    this.K = b.outK.slice();
    const target = this.inK.get(s), c = this.code;
    for (let r = 0; r < this.regs; r++) {
      const from = this.K[r], to = target[r];
      if (from === to || to === 'X' || to === 'H') continue;
      if (from === 'F' && (to === 'I' || to === 'R')) { this.canonF32(() => c.get(this.reg(r, 'f'))); c.op(OP.i32_reinterpret_f32).set(this.reg(r, 'n')); }
      else if (from === 'D' && to === 'J') { this.canonF64(() => c.get(this.reg(r, 'd'))); c.op(OP.i64_reinterpret_f64).set(this.reg(r, 'w')); }
    }
    const last = b.instructions[b.instructions.length - 1];
    if (this.opt.polls && b.term !== 'fall' && s.start <= last.pc) this.poll(s.start, target);
  }
  terminate(b) {
    const ins = b.instructions[b.instructions.length - 1], c = this.code;
    if (ins.op === 0x27) { this.deopt(ins, PENDING.RESUME); return; }
    this.flushCounts(c, 0);
    if (ins.op === 0x0e) { c.ret(); return; }
    this.read(ins.A, this.m.sig.result); c.ret();
  }
  selector() { this.code.get(this.tmp('sw')); }
  switchTargets(b) {
    const ins = b.instructions[b.instructions.length - 1], blockAt = pc => b.succs.find(s => s.start === pc);
    return { index: ins.switchIndex.map(blockAt), fallback: blockAt(ins.pc + ins.len) };
  }

  setKind(r, k) {
    const K = this.K;
    const kill = x => { if (K[x] === 'H' && x > 0) K[x - 1] = 'X'; if ((K[x] === 'J' || K[x] === 'D') && x + 1 < K.length) K[x + 1] = 'X'; };
    if (k === 'J' || k === 'D') { kill(r); kill(r + 1); K[r] = k; K[r + 1] = 'H'; } else { kill(r); K[r] = k; }
  }
  read(r, need) {
    const k = this.K[r], c = this.code;
    if (this.analysis && (k === 'X' || k === 'H')) { c.i32c(0); return; }
    if (need === 'I' || need === 'R' || need === 'Z') {
      if (k === 'F') { this.canonF32(() => c.get(this.reg(r, 'f'))); c.op(OP.i32_reinterpret_f32); return; }
      if (CLS[k] !== 'n') throw new Error(`v${r} is ${k}, read as ${need}`);
      c.get(this.reg(r, 'n')); return;
    }
    if (need === 'F') { if (k === 'F') c.get(this.reg(r, 'f')); else if (CLS[k] === 'n') c.get(this.reg(r, 'n')).op(OP.f32_reinterpret_i32); else throw new Error(`v${r} is ${k}, read as F`); return; }
    if (need === 'J') { if (k === 'J') c.get(this.reg(r, 'w')); else if (k === 'D') c.get(this.reg(r, 'd')).op(OP.i64_reinterpret_f64); else throw new Error(`v${r} is ${k}, read as J`); return; }
    if (need === 'D') { if (k === 'D') c.get(this.reg(r, 'd')); else if (k === 'J') c.get(this.reg(r, 'w')).op(OP.f64_reinterpret_i64); else throw new Error(`v${r} is ${k}, read as D`); return; }
    throw new Error(`read ${need}`);
  }
  write(r, k) { this.setKind(r, k); this.code.set(this.reg(r, CLS[k])); }
  canonF32(push) { const c = this.code, x = this.tmp('cf', T.f32); push(); c.set(x); c.f32c(CANON_F32).get(x).get(x).get(x).op(OP.f32_ne).op(OP.select); }
  canonF64(push) { const c = this.code, x = this.tmp('cd', T.f64); push(); c.set(x); c.f64c(CANON_F64).get(x).get(x).get(x).op(OP.f64_ne).op(OP.select); }

  handlerFor(K) {
    const proj = K.map(k => CLS[k]).join('');
    let h = this.handlers.get(proj);
    if (!h) { h = { index: this.handlerList.length, proj }; this.handlers.set(proj, h); this.handlerList.push(h); }
    return h;
  }
  deopt(ins, pending, { pc = ins.pc, uncount = ins.uncount, K = this.K, calls = 0 } = {}) {
    if (this.analysis) return;
    const c = this.code, h = this.handlerFor(K);
    this.comp.stats.deoptSites++;
    if (calls) this.addCalls(-calls);
    c.i32c(this.codeAddr + 2 * pc).set(this.tmp('dpc')).i32c(uncount).set(this.tmp('unc')).i32c(pending).set(this.tmp('dst'));
    c.br(this.labelDepth(this.extra + h.index));
  }
  emitHandler(c, h) {
    const fp = 0;
    const order = [...h.proj].map((cls, r) => ({ cls, r })).filter(x => x.cls !== '-').sort((x, y) => (x.cls === 'w' || x.cls === 'd' ? 0 : 1) - (y.cls === 'w' || y.cls === 'd' ? 0 : 1));
    for (const { cls, r } of order) {
      const at = 12 + 4 * r, l = this.localOf.get(cls + r); if (l === undefined) continue;
      c.get(fp);
      if (cls === 'f') { const save = this.code; this.code = c; this.canonF32(() => c.get(l)); this.code = save; }
      else if (cls === 'd') { const save = this.code; this.code = c; this.canonF64(() => c.get(l)); this.code = save; }
      else c.get(l);
      c.mem(STORE_OF[cls], cls === 'w' || cls === 'd' ? 3 : 2, at);
    }
    // Only the leaf deopting frame (dpc != 0) writes Thread.steps/calls/frame/pc/depth/stackTop/throwing; unwinding callers preserve them!
    c.get(this.tmp('dpc')).if_();
      if (this.opt.count) {
        c.gget(this.G.t).get(this.tmp('S', T.i64)).get(this.tmp('unc')).op(OP.i64_extend_i32_u).op(OP.i64_sub).st64(TH.steps);
        c.gget(this.G.t).get(this.tmp('C', T.i64)).st64(TH.calls);
      }
      c.gget(this.G.t).get(fp).st32(TH.frame);
      c.gget(this.G.t).get(this.tmp('dpc')).st32(TH.pc);
      c.gget(this.G.t).get(1).st32(TH.depth);
      c.gget(this.G.t).get(fp).i32c(12 + 4 * this.regs).op(OP.i32_add).st32(TH.stackTop);
      c.gget(this.G.t).get(this.tmp('dst')).i32c(PENDING.THROWING).op(OP.i32_eq).st32(TH.throwing);
    c.end();
    c.get(this.tmp('dst')).gset(this.G.pending);
    const res = this.m.sig.result;
    if (res) { if (res === 'F') c.f32c(0); else if (res === 'D') c.f64c(0n); else if (res === 'J') c.i64c(0); else c.i32c(0); }
    c.ret();
  }

  addCalls(n) { if (this.opt.count && !this.analysis) this.code.get(this.tmp('C', T.i64)).i64c(n).op(OP.i64_add).set(this.tmp('C', T.i64)); }
  flushCounts(c, after = 0) {
    if (!this.opt.count || this.analysis) return;
    c.gget(this.G.t).get(this.tmp('S', T.i64));
    if (after) c.i64c(after).op(OP.i64_sub);
    c.st64(TH.steps);
    c.gget(this.G.t).get(this.tmp('C', T.i64)).st64(TH.calls);
  }
  reloadCounts(c, after = 0) {
    if (!this.opt.count || this.analysis) return;
    c.gget(this.G.t).ld64(TH.steps);
    if (after) c.i64c(after).op(OP.i64_add);
    c.set(this.tmp('S', T.i64));
    c.gget(this.G.t).ld64(TH.calls).set(this.tmp('C', T.i64));
    c.gget(this.G.t).ld64(TH.maxSteps).set(this.tmp('MAX', T.i64));
  }
  poll(pc, K, uncount = 0, calls = 0) {
    if (this.analysis) return;
    const c = this.code;
    c.gget(this.G.quantum).i32c(1).op(OP.i32_sub).tee(this.tmp('q')).gset(this.G.quantum)
      .get(this.tmp('q')).i32c(0).op(OP.i32_le_s).i32c(0).ld32(this.rt.stopWord).op(OP.i32_or)
      .if_(); this.extra++;
    c.call(this.F.pollSlow).if_(); this.extra++;
    this.deopt({ pc, uncount }, PENDING.RESUME, { pc, uncount, K, calls });
    c.end(); this.extra--; c.end(); this.extra--;
  }
  publish(c) { c.gget(this.G.t).get(0).i32c(12 + 4 * this.regs).op(OP.i32_add).st32(TH.stackTop); }
  spillRefs() { const c = this.code; for (let r = 0; r < this.regs; r++) if (this.K[r] === 'R') c.get(0).get(this.reg(r, 'n')).st32(12 + 4 * r); }
  deoptIf(ins, pending = PENDING.RESUME, opts) { const c = this.code; c.if_(); this.extra++; this.deopt(ins, pending, opts); c.end(); this.extra--; }

  emitBody(b) {
    const c = this.code, list = b.instructions;
    for (const ins of list) ins.weight = 1 + (this.inlinedWeight(ins) ?? 0);
    let rest = 0; for (let i = list.length - 1; i >= 0; i--) { rest += list[i].weight; list[i].uncount = rest; }
    if (this.opt.count && !this.analysis) {
      const S = this.tmp('S', T.i64);
      c.get(S).i64c(rest).op(OP.i64_add).tee(S).get(this.tmp('MAX', T.i64)).op(OP.i64_gt_u);
      this.deoptIf(list[0], PENDING.RESUME, { uncount: rest });
    }
    for (let i = 0; i < list.length; i++) {
      const ins = list[i];
      if (i === list.length - 1 && (b.term === 'return' || b.term === 'throw')) break;
      this.emit(ins, list[i + 1]);
    }
  }

  inlinedWeight(ins) {
    if (!this.opt.inline || !(ins.op >= 0x6e && ins.op <= 0x78) || ins.op === 0x73) return null;
    const target = this.comp.directTargetOf(this.mi, ins);
    if (!target || ins.op === 0x71 || ins.op === 0x77) return null;
    const acc = this.comp.isTrivialAccessor(target);
    return acc && this.accessorField(target, acc.poolIdx) ? 2 : null;
  }
  accessorField(mi, poolIdx) { const k = this.comp.constantOf(mi, poolIdx); return k.a && k.a < HOST_FIELD ? k.a : 0; }
  fieldType(ins) { return this.dex.field(poolEntryIndex(this.mi.pool[ins.idx])).type; }
  methodRef(ins) { return this.dex.method(poolEntryIndex(this.mi.pool[ins.idx])); }

  emit(ins) {
    const c = this.code, op = ins.op;
    const A = ins.A, B = ins.B, C = ins.C;
    const binI = (o, x, y) => { this.read(x, 'I'); this.read(y, 'I'); c.op(o); };
    switch (true) {
      case op === 0x00: return;
      case op >= 0x01 && op <= 0x03: { const k = this.K[B]; if (k === 'F') { c.get(this.reg(B, 'f')); this.write(A, 'F'); } else { this.read(B, 'I'); this.write(A, k === 'R' ? 'R' : k === 'Z' ? 'Z' : 'I'); } return; }
      case op >= 0x04 && op <= 0x06: { const k = this.K[B] === 'D' ? 'D' : 'J'; this.read(B, k); this.write(A, k); return; }
      case op >= 0x07 && op <= 0x09: { const k = this.K[B]; this.read(B, 'R'); this.write(A, k === 'Z' ? 'Z' : 'R'); return; }
      case op === 0x0a || op === 0x0b || op === 0x0c: { const k = this.resultKind; if (!k) throw new Error('move-result without a result'); c.get(this.tmp('res' + k, WT[k])); this.write(A, k); return; }
      case op === 0x12 || op === 0x13 || op === 0x14 || op === 0x15: c.i32c(ins.lit); this.write(A, ins.lit === 0 ? 'Z' : 'I'); return;
      case op >= 0x16 && op <= 0x19: c.i64c(ins.wlit); this.write(A, 'J'); return;
      case op === 0x1a || op === 0x1b: {
        const k = this.comp.constantOf(this.mi, ins.idx); if (!k.a) { this.deopt(ins, PENDING.RESUME); c.i32c(0); this.write(A, 'R'); return; }
        c.i32c(0).ld32(k.a).tee(this.tmp('t0')).eqz_(); this.deoptIf(ins); c.get(this.tmp('t0')); this.write(A, 'R'); return;
      }
      case op === 0x1c: {
        const k = this.comp.constantOf(this.mi, ins.idx); if (!k.a) { this.deopt(ins, PENDING.RESUME); c.i32c(0); this.write(A, 'R'); return; }
        const id = this.comp.r32(k.a + 72), slot = this.comp.r32(this.comp.linker.vm + 40) + 4 * id;
        c.i32c(0).ld32(slot).tee(this.tmp('t0')).eqz_(); this.deoptIf(ins); c.get(this.tmp('t0')); this.write(A, 'R'); return;
      }
      case op === 0x1d || op === 0x1e: this.deopt(ins, PENDING.RESUME); return;
      case op === 0x1f: {
        const k = this.comp.constantOf(this.mi, ins.idx); if (!k.a) { this.deopt(ins, PENDING.RESUME); return; }
        this.read(A, 'R'); c.tee(this.tmp('t0'));
        c.if_(); this.extra++;
        this.subtypeTest(this.tmp('t0'), k.a); c.eqz_(); this.deoptIf(ins);
        c.end(); this.extra--;
        return;
      }
      case op === 0x20: {
        const k = this.comp.constantOf(this.mi, ins.idx); if (!k.a || (this.comp.r32(k.a + CLASS.flags) & CLASS_MISSING)) { this.deopt(ins, PENDING.RESUME); c.i32c(0); this.write(A, 'I'); return; }
        this.read(B, 'R'); c.tee(this.tmp('t0')).if_(T.i32); this.subtypeTest(this.tmp('t0'), k.a); c.else_().i32c(0).end(); this.write(A, 'I'); return;
      }
      case op === 0x21: { this.read(B, 'R'); c.tee(this.tmp('t0')).eqz_(); this.deoptIf(ins); c.get(this.tmp('t0')).ld32(8); this.write(A, 'I'); return; }
      case op === 0x22: {
        const k = this.comp.constantOf(this.mi, ins.idx); if (!k.a) { this.deopt(ins, PENDING.RESUME); c.i32c(0); this.write(A, 'R'); return; }
        this.initGate(ins, k.a);
        const size = this.comp.r32(k.a + CLASS.instanceSize);
        c.i32c((size + 7) & ~7).set(this.tmp('t1')); this.alloc(ins);
        c.get(this.tmp('t0')).i32c(k.a).st32(0).get(this.tmp('t0')); this.write(A, 'R'); return;
      }
      case op === 0x23: {
        const k = this.comp.constantOf(this.mi, ins.idx); if (!k.a) { this.deopt(ins, PENDING.RESUME); c.i32c(0); this.write(A, 'R'); return; }
        const width = (this.comp.r32(k.a + CLASS.flags) >> 8) & 255;
        this.read(B, 'I'); c.tee(this.tmp('t2')).i32c(Math.floor((0x7ffffff0 - 16) / width)).op(OP.i32_gt_u); this.deoptIf(ins);
        c.get(this.tmp('t2')).i32c(width).op(OP.i32_mul).i32c(16 + 7).op(OP.i32_add).i32c(-8).op(OP.i32_and).set(this.tmp('t1'));
        this.alloc(ins);
        c.get(this.tmp('t0')).i32c(k.a).st32(0).get(this.tmp('t0')).get(this.tmp('t2')).st32(8).get(this.tmp('t0')); this.write(A, 'R'); return;
      }
      case op === 0x24 || op === 0x25: {
        const k = this.comp.constantOf(this.mi, ins.idx); const width = k.a ? (this.comp.r32(k.a + CLASS.flags) >> 8) & 255 : 0;
        if (!k.a || width !== 4) { this.deopt(ins, PENDING.RESUME); this.resultKind = 'R'; c.i32c(0).set(this.tmp('resR')); return; }
        const n = ins.args.length; c.i32c((16 + 4 * n + 7) & ~7).set(this.tmp('t1')); this.alloc(ins);
        c.get(this.tmp('t0')).i32c(k.a).st32(0).get(this.tmp('t0')).i32c(n).st32(8);
        ins.args.forEach((r, i) => { c.get(this.tmp('t0')); this.read(r, 'I'); c.st32(16 + 4 * i); });
        c.get(this.tmp('t0')).set(this.tmp('resR')); this.resultKind = 'R'; return;
      }
      case op === 0x26: {
        const units = this.m.units, p = ins.target, width = units[p + 1], size = units[p + 2] | (units[p + 3] << 16);
        this.read(A, 'R'); c.tee(this.tmp('t0')).eqz_(); this.deoptIf(ins);
        c.get(this.tmp('t0')).ld32(0).ld32(CLASS.flags).i32c(8).op(OP.i32_shr_u).i32c(255).op(OP.i32_and).i32c(width).op(OP.i32_ne)
          .get(this.tmp('t0')).ld32(8).i32c(size).op(OP.i32_lt_u).op(OP.i32_or); this.deoptIf(ins);
        c.get(this.tmp('t0')).i32c(16).op(OP.i32_add).i32c(this.codeAddr + 2 * (p + 4)).i32c(size * width).fc(10).byte(0).byte(0);
        return;
      }
      case op === 0x28 || op === 0x29 || op === 0x2a: return;
      case op === 0x2b || op === 0x2c: {
        const cases = ins.cases; ins.switchIndex = cases.map(x => x.target);
        const v = this.tmp('t0'); this.read(A, 'I'); c.set(v);
        if (op === 0x2b) {
          const first = cases[0].key, n = cases.length;
          c.get(v).i32c(first).op(OP.i32_sub).tee(this.tmp('t1')).i32c(n).op(OP.i32_lt_u).if_(T.i32).get(this.tmp('t1')).else_().i32c(n).end();
        } else {
          const emitRange = (lo, hi) => {
            if (lo > hi) { c.i32c(cases.length); return; }
            const mid = (lo + hi) >> 1;
            c.get(v).i32c(cases[mid].key).op(OP.i32_eq).if_(T.i32).i32c(mid).else_();
            c.get(v).i32c(cases[mid].key).op(OP.i32_lt_s).if_(T.i32); emitRange(lo, mid - 1); c.else_(); emitRange(mid + 1, hi); c.end();
            c.end();
          };
          emitRange(0, cases.length - 1);
        }
        c.set(this.tmp('sw'));
        return;
      }
      case op >= 0x2d && op <= 0x30: {
        const isF = op <= 0x2e, nanv = (op === 0x2e || op === 0x30) ? 1 : -1, x = this.tmp(isF ? 'fx' : 'dx', isF ? T.f32 : T.f64), y = this.tmp(isF ? 'fy' : 'dy', isF ? T.f32 : T.f64);
        this.read(B, isF ? 'F' : 'D'); c.set(x); this.read(C, isF ? 'F' : 'D'); c.set(y);
        const lt = isF ? OP.f32_lt : OP.f64_lt, gt = isF ? OP.f32_gt : OP.f64_gt, eq = isF ? OP.f32_eq : OP.f64_eq;
        c.get(x).get(y).op(lt).if_(T.i32).i32c(-1).else_().get(x).get(y).op(gt).if_(T.i32).i32c(1).else_().get(x).get(y).op(eq).if_(T.i32).i32c(0).else_().i32c(nanv).end().end().end();
        this.write(A, 'I'); return;
      }
      case op === 0x31: {
        const x = this.tmp('jx', T.i64), y = this.tmp('jy', T.i64);
        this.read(B, 'J'); c.set(x); this.read(C, 'J'); c.set(y);
        c.get(x).get(y).op(OP.i64_gt_s).get(x).get(y).op(OP.i64_lt_s).op(OP.i32_sub); this.write(A, 'I'); return;
      }
      case op >= 0x32 && op <= 0x37: { const o = [OP.i32_eq, OP.i32_ne, OP.i32_lt_s, OP.i32_ge_s, OP.i32_gt_s, OP.i32_le_s][op - 0x32]; binI(o, A, B); return; }
      case op >= 0x38 && op <= 0x3d: { const o = [OP.i32_eq, OP.i32_ne, OP.i32_lt_s, OP.i32_ge_s, OP.i32_gt_s, OP.i32_le_s][op - 0x38]; this.read(A, 'I'); c.i32c(0).op(o); return; }
      case op >= 0x44 && op <= 0x4a: {
        const width = [4, 8, 4, 1, 1, 2, 2][op - 0x44];
        this.arrayElement(ins, B, C, width);
        const ld = [[OP.i32_load, 2], [OP.i64_load, 3], [OP.i32_load, 2], [OP.i32_load8_u, 0], [OP.i32_load8_s, 0], [OP.i32_load16_u, 1], [OP.i32_load16_s, 1]][op - 0x44];
        c.mem(ld[0], ld[1], 16); this.write(A, op === 0x45 ? 'J' : op === 0x46 ? 'R' : 'I'); return;
      }
      case op >= 0x4b && op <= 0x51: {
        const width = [4, 8, 4, 1, 1, 2, 2][op - 0x4b];
        if (op === 0x4d) {
          this.read(B, 'R'); c.tee(this.tmp('t3')).eqz_(); this.deoptIf(ins);
          this.read(C, 'I'); c.get(this.tmp('t3')).ld32(8).op(OP.i32_ge_u); this.deoptIf(ins);
          this.read(A, 'R'); c.tee(this.tmp('t0')).if_(); this.extra++;
          c.get(this.tmp('t0')).ld32(0).get(this.tmp('t3')).ld32(0).ld32(CLASS.component).op(OP.i32_ne).if_(); this.extra++;
          c.get(this.tmp('t0')).ld32(0).get(this.tmp('t3')).ld32(0).ld32(CLASS.component).call(this.F.isSubtype).eqz_(); this.deoptIf(ins);
          c.end(); this.extra--; c.end(); this.extra--;
          this.card(this.tmp('t3'));
          c.get(this.tmp('t3')); this.read(C, 'I'); c.i32c(2).op(OP.i32_shl).op(OP.i32_add); this.read(A, 'R'); c.st32(16); return;
        }
        this.arrayElement(ins, B, C, width);
        if (op === 0x4c) { const k = this.K[A] === 'D' ? 'D' : 'J'; if (k === 'D') { this.canonF64(() => this.read(A, 'D')); c.op(OP.i64_reinterpret_f64); } else this.read(A, 'J'); c.st64(16); return; }
        if (this.K[A] === 'F') { this.canonF32(() => this.read(A, 'F')); c.op(OP.i32_reinterpret_f32); } else this.read(A, 'I');
        if (op === 0x4e) c.i32c(1).op(OP.i32_and);
        c.mem(width === 4 ? OP.i32_store : width === 2 ? OP.i32_store16 : OP.i32_store8, width === 4 ? 2 : width === 2 ? 1 : 0, 16); return;
      }
      case op >= 0x52 && op <= 0x5f: {
        const k = this.comp.constantOf(this.mi, ins.idx); if (!k.a || k.a >= HOST_FIELD) { this.deopt(ins, PENDING.RESUME); if (op <= 0x58) { const kk = op === 0x53 ? 'J' : op === 0x54 ? 'R' : 'I'; this.pushZero(kk); this.write(A, kk); } return; }
        const type = this.fieldType(ins);
        this.read(B, 'R'); c.tee(this.tmp('t0')).eqz_(); this.deoptIf(ins);
        if (op <= 0x58) { c.get(this.tmp('t0')); this.loadField(op, type, k.a); this.write(A, op === 0x53 ? KIND(type) : op === 0x54 ? 'R' : op === 0x52 ? KIND(type) : 'I'); return; }
        if (op === 0x5b) this.card(this.tmp('t0'));
        c.get(this.tmp('t0')); this.storeValue(op - 7, type, A); this.storeOp(op - 7, k.a, type); return;
      }
      case op >= 0x60 && op <= 0x6d: {
        const k = this.comp.constantOf(this.mi, ins.idx); if (!k.a) { this.deopt(ins, PENDING.RESUME); if (op <= 0x66) { const kk = op === 0x61 ? 'J' : op === 0x62 ? 'R' : 'I'; this.pushZero(kk); this.write(A, kk); } return; }
        if (k.b) this.initGate(ins, k.b);
        const type = this.fieldType(ins);
        if (op <= 0x66) {
          if (op === 0x61) { c.i32c(0); c.mem(type === 'D' ? OP.f64_load : OP.i64_load, 3, k.a); this.write(A, KIND(type)); }
          else if (type === 'F') { c.i32c(0).mem(OP.f32_load, 2, k.a); this.write(A, 'F'); }
          else { c.i32c(0).ld32(k.a); this.write(A, op === 0x62 ? 'R' : 'I'); }
          return;
        }
        c.i32c(0);
        if (op === 0x68) { if (type === 'D') { this.canonF64(() => this.read(A, 'D')); c.mem(OP.f64_store, 3, k.a); } else { this.read(A, 'J'); c.st64(k.a); } return; }
        if (type === 'F') { this.canonF32(() => this.read(A, 'F')); c.mem(OP.f32_store, 2, k.a); return; }
        this.read(A, 'I');
        if (op === 0x6a) c.i32c(1).op(OP.i32_and); else if (op === 0x6b) c.op(OP.i32_extend8_s); else if (op === 0x6c) c.i32c(0xffff).op(OP.i32_and); else if (op === 0x6d) c.op(OP.i32_extend16_s);
        c.st32(k.a); return;
      }
      case op >= 0x6e && op <= 0x78 && op !== 0x73: this.invoke(ins); return;
      case op >= 0x7b && op <= 0x8f: this.unary(ins); return;
      case op >= 0x90 && op <= 0xe2: this.binary(ins); return;
      default: this.deopt(ins, PENDING.RESUME); return;
    }
  }

  pushZero(k) { const c = this.code; if (k === 'J') c.i64c(0); else if (k === 'D') c.f64c(0n); else if (k === 'F') c.f32c(0); else c.i32c(0); }

  initGate(ins, klass) {
    if (this.comp.r32(klass + CLASS.initState) === INITIALIZED) return;
    this.code.i32c(0).ld32(klass + CLASS.initState).i32c(INITIALIZED).op(OP.i32_ne); this.deoptIf(ins);
  }

  /** Inline TLAB allocation; slow path calls tier_alloc_slow; if 0 (GC due or OOM), deopts cleanly to CoreThreads! */
  alloc(ins) {
    const c = this.code, at = this.tmp('t0'), bytes = this.tmp('t1'), i = this.tmp('t4');
    c.gget(this.G.t).ld32(TH.tlabEnd).gget(this.G.t).ld32(TH.tlabTop).tee(at).op(OP.i32_sub).get(bytes).op(OP.i32_ge_u).if_(); this.extra++;
      c.gget(this.G.t).get(at).get(bytes).op(OP.i32_add).st32(TH.tlabTop);
      c.get(at).i32c(this.rt.heapBase).op(OP.i32_sub).i32c(3).op(OP.i32_shr_u).tee(i).i32c(5).op(OP.i32_shr_u).i32c(2).op(OP.i32_shl).tee(this.tmp('t5'))
        .get(this.tmp('t5')).ld32(this.rt.startBits).i32c(1).get(i).op(OP.i32_shl).op(OP.i32_or).st32(this.rt.startBits);
    c.else_();
      this.publish(c); this.spillRefs();
      c.gget(this.G.t).get(bytes).call(this.F.allocSlow).tee(at).eqz_();
      // On 0 (GC due or OOM): record status=OUT_OF_MEMORY(5) and deopt with PENDING.COLLECT so CoreThreads runs minor/full GC + resume!
      c.if_(); this.extra++;
        c.gget(this.G.t).i32c(5).st32(TH.status);
        c.gget(this.G.t).i32c(0).st32(TH.detail);
        this.deopt(ins, PENDING.COLLECT);
      c.end(); this.extra--;
    c.end(); this.extra--;
  }

  card(objLocal) {
    const c = this.code, off = this.tmp('t5');
    c.get(objLocal).i32c(this.rt.heapBase).op(OP.i32_sub).tee(off).i32c(this.rt.heapSpan).op(OP.i32_lt_u).if_()
      .get(off).i32c(9).op(OP.i32_shr_u).i32c(1).mem(OP.i32_store8, 0, this.rt.cards).end();
  }

  arrayElement(ins, arrayReg, indexReg, width) {
    const c = this.code;
    this.read(arrayReg, 'R'); c.tee(this.tmp('t3')).eqz_(); this.deoptIf(ins);
    this.read(indexReg, 'I'); c.tee(this.tmp('t2')).get(this.tmp('t3')).ld32(8).op(OP.i32_ge_u); this.deoptIf(ins);
    c.get(this.tmp('t3')).get(this.tmp('t2')).i32c(Math.log2(width)).op(OP.i32_shl).op(OP.i32_add);
  }

  subtypeTest(objLocal, klass) {
    const c = this.code, flags = this.comp.r32(klass + CLASS.flags), s = this.tmp('t6');
    c.get(objLocal).ld32(0).set(s);
    if (flags & (CLASS_INTERFACE | CLASS_ARRAY | CLASS_PRIMITIVE | CLASS_MISSING)) { c.get(s).i32c(klass).op(OP.i32_eq).if_(T.i32).i32c(1).else_().get(s).i32c(klass).call(this.F.isSubtype).end(); return; }
    const d = this.comp.r32(klass + CLASS.depth);
    c.get(s).i32c(klass).op(OP.i32_eq).if_(T.i32).i32c(1).else_()
      .get(s).ld32(CLASS.depth).i32c(d).op(OP.i32_ge_u).if_(T.i32).get(s).ld32(CLASS.display).ld32(4 * d).i32c(klass).op(OP.i32_eq).else_().i32c(0).end()
      .end();
  }

  loadField(op, type, offset) {
    const c = this.code;
    switch (op) {
      case 0x52: if (type === 'F') c.mem(OP.f32_load, 2, offset); else c.ld32(offset); return;
      case 0x53: c.mem(type === 'D' ? OP.f64_load : OP.i64_load, 3, offset); return;
      case 0x54: c.ld32(offset); return;
      case 0x55: c.mem(OP.i32_load8_u, 0, offset); return;
      case 0x56: c.mem(OP.i32_load8_s, 0, offset); return;
      case 0x57: c.mem(OP.i32_load16_u, 1, offset); return;
      case 0x58: c.mem(OP.i32_load16_s, 1, offset); return;
    }
  }
  storeValue(op, type, r) {
    const c = this.code;
    if (op === 0x53) { if (type === 'D') this.canonF64(() => this.read(r, 'D')); else this.read(r, 'J'); return; }
    if (op === 0x52 && type === 'F') { this.canonF32(() => this.read(r, 'F')); return; }
    this.read(r, 'I'); if (op === 0x55) c.i32c(1).op(OP.i32_and);
  }
  storeOp(op, offset, type) {
    const c = this.code;
    switch (op) {
      case 0x52: case 0x54: if (type === 'F') c.mem(OP.f32_store, 2, offset); else c.st32(offset); return;
      case 0x53: c.mem(type === 'D' ? OP.f64_store : OP.i64_store, 3, offset); return;
      case 0x55: case 0x56: c.mem(OP.i32_store8, 0, offset); return;
      case 0x57: case 0x58: c.mem(OP.i32_store16, 1, offset); return;
    }
  }

  unary(ins) {
    const c = this.code, A = ins.A, B = ins.B, op = ins.op;
    switch (op) {
      case 0x7b: c.i32c(0); this.read(B, 'I'); c.op(OP.i32_sub); this.write(A, 'I'); return;
      case 0x7c: this.read(B, 'I'); c.i32c(-1).op(OP.i32_xor); this.write(A, 'I'); return;
      case 0x7d: c.i64c(0); this.read(B, 'J'); c.op(OP.i64_sub); this.write(A, 'J'); return;
      case 0x7e: this.read(B, 'J'); c.i64c(-1).op(OP.i64_xor); this.write(A, 'J'); return;
      case 0x7f: this.read(B, 'F'); c.op(OP.f32_neg); this.write(A, 'F'); return;
      case 0x80: this.read(B, 'D'); c.op(OP.f64_neg); this.write(A, 'D'); return;
      case 0x81: this.read(B, 'I'); c.op(OP.i64_extend_i32_s); this.write(A, 'J'); return;
      case 0x82: this.read(B, 'I'); c.op(OP.f32_convert_i32_s); this.write(A, 'F'); return;
      case 0x83: this.read(B, 'I'); c.op(OP.f64_convert_i32_s); this.write(A, 'D'); return;
      case 0x84: this.read(B, 'J'); c.op(OP.i32_wrap_i64); this.write(A, 'I'); return;
      case 0x85: this.read(B, 'J'); c.op(OP.f32_convert_i64_s); this.write(A, 'F'); return;
      case 0x86: this.read(B, 'J'); c.op(OP.f64_convert_i64_s); this.write(A, 'D'); return;
      case 0x87: this.read(B, 'F'); c.fc(0); this.write(A, 'I'); return;
      case 0x88: this.read(B, 'F'); c.fc(4); this.write(A, 'J'); return;
      case 0x89: this.read(B, 'F'); c.op(OP.f64_promote_f32); this.write(A, 'D'); return;
      case 0x8a: this.read(B, 'D'); c.fc(2); this.write(A, 'I'); return;
      case 0x8b: this.read(B, 'D'); c.fc(6); this.write(A, 'J'); return;
      case 0x8c: this.read(B, 'D'); c.op(OP.f32_demote_f64); this.write(A, 'F'); return;
      case 0x8d: this.read(B, 'I'); c.op(OP.i32_extend8_s); this.write(A, 'I'); return;
      case 0x8e: this.read(B, 'I'); c.i32c(0xffff).op(OP.i32_and); this.write(A, 'I'); return;
      case 0x8f: this.read(B, 'I'); c.op(OP.i32_extend16_s); this.write(A, 'I'); return;
    }
  }

  binary(ins) {
    const c = this.code, op = ins.op;
    let fam, k, dst, x, y, lit = null;
    if (op <= 0xaf) { const i = op - 0x90; [fam, k] = i < 11 ? ['I', i] : i < 22 ? ['J', i - 11] : i < 27 ? ['F', i - 22] : ['D', i - 27]; dst = ins.A; x = ins.B; y = ins.C; }
    else if (op <= 0xcf) { const i = op - 0xb0; [fam, k] = i < 11 ? ['I', i] : i < 22 ? ['J', i - 11] : i < 27 ? ['F', i - 22] : ['D', i - 27]; dst = ins.A; x = ins.A; y = ins.B; }
    else if (op <= 0xd7) { fam = 'I'; k = [0, 1, 2, 3, 4, 5, 6, 7][op - 0xd0]; dst = ins.A; x = ins.B; lit = ins.lit; if (op === 0xd1) k = 'rsub'; }
    else { fam = 'I'; k = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10][op - 0xd8]; dst = ins.A; x = ins.B; lit = ins.lit; if (op === 0xd9) k = 'rsub'; }
    if (k === 'rsub') { c.i32c(lit); this.read(x, 'I'); c.op(OP.i32_sub); this.write(dst, 'I'); return; }
    const pushY = () => { if (lit !== null) c.i32c(lit); else this.read(y, fam === 'J' && k >= 8 ? 'I' : fam); };
    if (fam === 'I' || fam === 'J') {
      const W = fam === 'J', ops = W ? [OP.i64_add, OP.i64_sub, OP.i64_mul, OP.i64_div_s, OP.i64_rem_s, OP.i64_and, OP.i64_or, OP.i64_xor, OP.i64_shl, OP.i64_shr_s, OP.i64_shr_u]
        : [OP.i32_add, OP.i32_sub, OP.i32_mul, OP.i32_div_s, OP.i32_rem_s, OP.i32_and, OP.i32_or, OP.i32_xor, OP.i32_shl, OP.i32_shr_s, OP.i32_shr_u];
      if (k === 3 || k === 4) {
        if (lit !== null) {
          if (lit === 0) { this.deopt(ins, PENDING.RESUME); this.read(x, 'I'); this.write(dst, 'I'); return; }
          if (lit === -1) { if (k === 3) { c.i32c(0); this.read(x, 'I'); c.op(OP.i32_sub); } else c.i32c(0); this.write(dst, 'I'); return; }
          this.read(x, 'I'); c.i32c(lit).op(ops[k]); this.write(dst, 'I'); return;
        }
        const yt = this.tmp(W ? 'jy' : 't2', W ? T.i64 : T.i32), xt = this.tmp(W ? 'jx' : 't3', W ? T.i64 : T.i32);
        this.read(x, fam); c.set(xt); this.read(y, fam); c.tee(yt).op(W ? OP.i64_eqz : OP.i32_eqz); this.deoptIf(ins);
        c.get(yt); if (W) c.i64c(-1).op(OP.i64_eq); else c.i32c(-1).op(OP.i32_eq);
        c.if_(WT[fam]);
        if (k === 3) { if (W) c.i64c(0).get(xt).op(OP.i64_sub); else c.i32c(0).get(xt).op(OP.i32_sub); } else if (W) c.i64c(0); else c.i32c(0);
        c.else_().get(xt).get(yt).op(ops[k]).end();
        this.write(dst, fam); return;
      }
      this.read(x, fam); pushY(); if (W && k >= 8) c.op(OP.i64_extend_i32_s); c.op(ops[k]); this.write(dst, fam); return;
    }
    const F = fam === 'F';
    if (k === 4) {
      this.read(x, fam); if (F) c.op(OP.f64_promote_f32); this.read(y, fam); if (F) c.op(OP.f64_promote_f32); c.call(this.F.fmod); if (F) c.op(OP.f32_demote_f64);
      this.write(dst, fam); return;
    }
    this.read(x, fam); this.read(y, fam); c.op((F ? [OP.f32_add, OP.f32_sub, OP.f32_mul, OP.f32_div] : [OP.f64_add, OP.f64_sub, OP.f64_mul, OP.f64_div])[k]); this.write(dst, fam);
  }

  invoke(ins) {
    const c = this.code, op = ins.op, base = op >= 0x74 ? op - 6 : op;
    const k = this.comp.constantOf(this.mi, ins.idx), ref = this.methodRef(ins), resKind = KIND(ref.result);
    this.resultKind = resKind;
    if (!k.a) { this.deopt(ins, PENDING.RESUME); return; }
    const refMi = this.comp.linker.methodsAt.get(k.a);
    const hasReceiver = base !== 0x71;
    if (base === 0x71 && k.b) this.initGate(ins, k.b);
    if (hasReceiver) { this.read(ins.args[0], 'R'); c.eqz_(); this.deoptIf(ins); }

    // Host-dispatched virtual (k.b === 0xffffffff) or host-dispatched interface (METHOD_HOST_DISPATCH): direct host call without deopt!
    if ((base === 0x6e && k.b === 0xffffffff) || (base === 0x72 && (this.comp.r32(k.a + METHOD.flags) & METHOD_HOST_DISPATCH))) {
      this.callGeneric(ins, () => c.i32c(k.a), resKind, refMi);
      return;
    }

    const target = this.comp.directTargetOf(this.mi, ins);
    if (target) {
      const acc = this.opt.inline && base !== 0x71 && this.comp.isTrivialAccessor(target), offset = acc ? this.accessorField(target, acc.poolIdx) : 0;
      if (acc && offset) {
        this.addCalls(1); if (!this.analysis) this.comp.stats.inlined++;
        const ftype = (target.dex ?? target.def.method.dex).field(poolEntryIndex(target.pool[acc.poolIdx])).type, aop = acc.op;
        if (acc.get) { this.read(ins.args[0], 'R'); this.loadField(aop, ftype, offset); const kk = aop === 0x54 ? 'R' : aop === 0x53 || aop === 0x52 ? KIND(ftype) : 'I'; this.resultKind = kk; c.set(this.tmp('res' + kk, WT[kk])); return; }
        if (aop === 0x5b) { this.read(ins.args[0], 'R'); c.set(this.tmp('t0')); this.card(this.tmp('t0')); }
        this.read(ins.args[0], 'R'); this.storeValue(aop - 7, ftype, ins.args[1]); this.storeOp(aop - 7, offset, ftype); return;
      }
      const callee = this.comp.funcOf.get(target);
      if (callee && !callee.deoptOnly) { if (!this.analysis) this.comp.stats.devirtualized++; this.callCompiled(ins, callee, ref, resKind); return; }
      if (this.comp.r32(target.address + METHOD.kind) === NATIVE_NOTHING) { this.addCalls(1); return; }
      this.callGeneric(ins, () => c.i32c(target.address), resKind, target);
      return;
    }

    // Profile-guided monomorphic IC check for invoke-interface: fast direct call on hot receiver class, full fallback otherwise!
    const ic = base === 0x72 ? this.comp.icTargetOf(this.mi, ins) : null;
    if (ic) {
      if (!this.analysis) this.comp.stats.icDevirt++;
      this.read(ins.args[0], 'R'); c.ld32(0).i32c(ic.rc).op(OP.i32_eq).if_(); this.extra++;
      this.callCompiled(ins, ic.callee, ref, resKind);
      c.else_();
    }

    // Runtime selection: vtable slot or interface inline cache + itable
    const sel = this.tmp('t1');
    if (base === 0x6e) {
      this.read(ins.args[0], 'R'); c.ld32(0).ld32(CLASS.vtable).ld32(4 * k.b).set(sel);
    } else {
      const rc = this.tmp('t2'), cache = this.tmp('jc', T.i64);
      this.read(ins.args[0], 'R'); c.ld32(0).tee(rc).i32c(0).ld64(k.at + 8).tee(cache).op(OP.i32_wrap_i64).op(OP.i32_eq).if_(T.i32)
        .get(cache).i64c(32).op(OP.i64_shr_u).op(OP.i32_wrap_i64)
        .else_().get(rc).i32c(k.a).call(this.F.ifaceTarget).tee(sel).if_()
        .i32c(0).get(rc).op(OP.i64_extend_i32_u).get(sel).op(OP.i64_extend_i32_u).i64c(32).op(OP.i64_shl).op(OP.i64_or).st64(k.at + 8)
        .end().get(sel).end().tee(sel);
      c.eqz_(); this.deoptIf(ins);
    }
    this.indirectCall(ins, sel, ref, resKind);
    if (ic) { c.end(); this.extra--; }
  }

  indirectCall(ins, sel, ref, resKind) {
    const c = this.code;
    if (!this.analysis) this.comp.stats.indirect++;
    const idx = this.tmp('t6');
    c.get(sel).ld32(METHOD.id).i32c(2).op(OP.i32_shl).ld32(this.comp.sideTable).tee(idx).if_(); this.extra++;
      this.callCompiled(ins, null, ref, resKind, idx, sel);
    c.else_();
      this.callGeneric(ins, () => c.get(sel), resKind, null);
    c.end(); this.extra--;
  }

  argKinds(ref, hasReceiver) { return [...(hasReceiver ? ['R'] : []), ...ref.parameters.map(KIND)]; }

  callCompiled(ins, callee, ref, resKind, idxLocal = null, selLocal = null) {
    const c = this.code, base = ins.op >= 0x74 ? ins.op - 6 : ins.op, hasReceiver = base !== 0x71;
    const calleeFp = this.tmp('cfp'), after = ins.uncount - ins.weight;
    c.get(0).i32c(12 + 4 * this.regs).op(OP.i32_add).set(calleeFp);
    // Stack overflow check (depth & Java stack space)
    c.get(1).gget(this.G.maxDepth).op(OP.i32_ge_u).get(calleeFp);
    if (callee) c.i32c(12 + 4 * callee.mi.registers).op(OP.i32_add); else c.get(selLocal).ld32(METHOD.registers).i32c(2).op(OP.i32_shl).i32c(12).op(OP.i32_add).op(OP.i32_add);
    c.gget(this.G.stackEnd).op(OP.i32_gt_u).op(OP.i32_or); this.deoptIf(ins);
    this.addCalls(1);
    if (this.opt.polls) this.poll(ins.pc, this.K, ins.uncount, 1);
    const needFrameHeader = !callee || callee.mayCollect;
    if (needFrameHeader) {
      this.spillRefs();
      c.get(calleeFp).get(0).st32(0).get(calleeFp).i32c(this.codeAddr + 2 * (ins.pc + 3)).st32(4).get(calleeFp);
      if (callee) c.i32c(callee.mi.address); else c.get(selLocal);
      c.st32(8);
    }
    c.get(calleeFp).get(1).i32c(1).op(OP.i32_add);
    const kinds = this.argKinds(ref, hasReceiver); let i = 0;
    for (const kk of kinds) { this.read(ins.args[i], kk); i += (kk === 'J' || kk === 'D') ? 2 : 1; }
    this.flushCounts(c, after);
    if (callee) { c.call(callee.func); }
    else { c.get(idxLocal); c.byte(OP.call_indirect).u32(this.comp.M.funcType([T.i32, T.i32, ...kinds.map(x => WT[x])], resKind ? [WT[resKind]] : [])).u32(0); }
    if (resKind) c.set(this.tmp('res' + resKind, WT[resKind]));
    // If callee left for interpreter/GC/host-block, unwind this frame preserving leaf's t->frame/pc/depth/steps/calls!
    c.gget(this.G.pending).if_(); this.extra++;
    if (!this.analysis) {
      if (!needFrameHeader) {
        c.get(calleeFp).get(0).st32(0).get(calleeFp).i32c(this.codeAddr + 2 * (ins.pc + 3)).st32(4).get(calleeFp);
        if (callee) c.i32c(callee.mi.address); else c.get(selLocal);
        c.st32(8);
      }
      c.i32c(0).set(this.tmp('dpc')).i32c(0).set(this.tmp('unc')).gget(this.G.pending).set(this.tmp('dst'));
      c.br(this.labelDepth(this.extra + this.handlerFor(this.K).index));
      this.comp.stats.deoptSites++;
    }
    c.end(); this.extra--;
    this.reloadCounts(c, after);
    // Re-check step budget for the remaining instructions in this block if the callee consumed steps near maxSteps
    if (this.opt.count && !this.analysis && after > 0) {
      c.get(this.tmp('S', T.i64)).get(this.tmp('MAX', T.i64)).op(OP.i64_gt_u).if_(); this.extra++;
      if (resKind) {
        const rl = this.tmp('res' + resKind, WT[resKind]);
        if (resKind === 'J') c.gget(this.G.t).get(rl).st64(TH.result);
        else if (resKind === 'D') { c.gget(this.G.t); this.canonF64(() => c.get(rl)); c.mem(OP.f64_store, 3, TH.result); }
        else if (resKind === 'F') { c.gget(this.G.t); this.canonF32(() => c.get(rl)); c.op(OP.i32_reinterpret_f32).op(OP.i64_extend_i32_u).st64(TH.result); }
        else c.gget(this.G.t).get(rl).op(OP.i64_extend_i32_u).st64(TH.result);
      }
      this.deopt(ins, PENDING.RESUME, { pc: ins.pc + 3, uncount: after });
      c.end(); this.extra--;
    }
  }

  /** Calls C native or host method (tier_invoke_host) directly without deoptimization on OK; deopts cleanly on uncompiled DEX / throw / block / host-frame. */
  callGeneric(ins, pushMethod, resKind, target) {
    const c = this.code, after = ins.uncount - ins.weight;
    if (target) {
      const kind = this.comp.r32(target.address + METHOD.kind);
      if (kind === 0 || kind === METHOD_UNLINKED || (kind >= this.rt.nativeCount && kind !== METHOD_UNBOUND)) {
        this.deopt(ins, PENDING.RESUME); return;
      }
      if (!this.analysis) { if (kind === METHOD_UNBOUND) this.comp.stats.hostCalls++; else this.comp.stats.nativeCalls++; }
    }
    for (let i = 0; i < ins.args.length; i++) {
      const r = ins.args[i], k = this.K[r];
      if (k === 'J' || k === 'D') { c.gget(this.G.t); this.read(r, 'J'); c.st64(TH.args + 4 * i); i++; continue; }
      c.gget(this.G.t); this.read(r, 'I'); c.st32(TH.args + 4 * i);
    }
    this.addCalls(1);
    // Publish frame/pc/depth/stackTop & exact steps up to and including this invoke so host stack_walk and nested runs see exact state!
    c.gget(this.G.t).get(0).st32(TH.frame);
    c.gget(this.G.t).i32c(this.codeAddr + 2 * ins.pc).st32(TH.pc);
    c.gget(this.G.t).get(1).st32(TH.depth);
    this.publish(c);
    this.spillRefs();
    this.flushCounts(c, after);
    pushMethod();
    c.i32c(this.mi.address).i32c(ins.op).i32c(ins.idx).i32c(ins.args.length).call(this.F.generic).set(this.tmp('t5'));
    this.reloadCounts(c, after);
    c.get(this.tmp('t5')).if_(); this.extra++;
      // 1 = redo invoke in interpreter (uncount ins & call)
      c.get(this.tmp('t5')).i32c(1).op(OP.i32_eq).if_(); this.extra++;
        this.deopt(ins, PENDING.RESUME, { calls: 1 });
      c.else_();
        // 48 = HOST_THROW, 2 = HOST_STOP (HOST_BLOCKED/FAILED/STOPPED), 5 = HOST_FRAME: invoke already ran once (unc = after)!
        if (!this.analysis) {
          c.i32c(this.codeAddr + 2 * ins.pc).set(this.tmp('dpc')).i32c(after).set(this.tmp('unc'));
          c.get(this.tmp('t5')).i32c(48).op(OP.i32_eq).if_(T.i32).i32c(PENDING.THROWING)
            .else_().get(this.tmp('t5')).i32c(5).op(OP.i32_eq).if_(T.i32).i32c(PENDING.HOST_FRAME)
            .else_().i32c(PENDING.STOP).end().end().set(this.tmp('dst'));
          c.br(this.labelDepth(this.extra + this.handlerFor(this.K).index));
          this.comp.stats.deoptSites++;
        }
      c.end(); this.extra--;
    c.end(); this.extra--;
    if (resKind) {
      c.gget(this.G.t);
      c.mem(resKind === 'J' ? OP.i64_load : resKind === 'D' ? OP.f64_load : resKind === 'F' ? OP.f32_load : OP.i32_load, resKind === 'J' || resKind === 'D' ? 3 : 2, TH.result);
      c.set(this.tmp('res' + resKind, WT[resKind]));
    }
    if (this.opt.count && !this.analysis && after > 0) {
      c.get(this.tmp('S', T.i64)).get(this.tmp('MAX', T.i64)).op(OP.i64_gt_u);
      this.deoptIf(ins, PENDING.RESUME, { pc: ins.pc + 3, uncount: after });
    }
  }
}

/**
 * Runtime manager for the profile-guided dex2wasm tier on a WasmEngine.
 * Samples hot methods from Thread.ring (zero interpreter overhead), compiles top hot methods asynchronously,
 * patches Method.fast = FAST_COMPILED | (tableIndex << 5) for eligible methods, and invalidates cleanly on hooks/debug/dynamic DEX.
 */
export class Dex2WasmTier {
  constructor(engine, options = {}) {
    this.engine = engine;
    this.options = options;
    this.counts = new Map();       // methodId -> sampled count
    this.lastRingIndex = 0;
    this.instance = null;
    this.exports = null;
    this.tableSlot = 0;
    this.compiled = [];            // MethodInfo[] patched with FAST_COMPILED
    this.compiling = false;
    this.generation = 0;
    this.dynamicEpoch = 0;
    this._baseEntries = 0;
    this._baseDeopts = 0;
    this._stats = { compilations: 0, compiledMethods: 0, wasmBytes: 0, codegenMs: 0, wasmCompileMs: 0 };
    const self = this;
    this.stats = {
      get compilations() { return self._stats.compilations; },
      get compiledMethods() { return self._stats.compiledMethods; },
      get wasmBytes() { return self._stats.wasmBytes; },
      get codegenMs() { return self._stats.codegenMs; },
      get wasmCompileMs() { return self._stats.wasmCompileMs; },
      get entries() { return self._baseEntries + (self.exports?.entries?.value ?? 0); },
      get deopts() { return self._baseDeopts + (self.exports?.deopts?.value ?? 0); },
    };
  }

  sampleRing(t = this.engine.mainRecord) {
    if (!t || this.engine.realThreads !== null) return;
    const u32 = this.engine.u32, at = t >>> 2;
    const idx = u32[at + (24 >> 2)] >>> 0;
    const delta = Math.min(512, (idx - this.lastRingIndex) >>> 0);
    if (delta === 0) return;
    const start = (idx - delta) >>> 0, ringBase = at + (80 >> 2);
    for (let i = 0; i < delta; i++) {
      const mid = u32[ringBase + ((start + i) & 511)] >>> 0;
      if (mid) this.counts.set(mid, (this.counts.get(mid) ?? 0) + 1);
    }
    this.lastRingIndex = idx;
  }

  hotMethods(limit = 120) {
    const L = this.engine.linker, list = L.methodList, u16 = L.u16;
    const ranked = [];
    for (const [mid, count] of this.counts) {
      const mi = list[mid];
      if (!mi || !mi.hasCode || mi.routed || mi.name === '<clinit>' || (mi.flags & METHOD_SYNTHETIC)) continue;
      if (L.r32(mi.address + METHOD.kind) !== 0) continue;
      const fast = L.r32(mi.address + METHOD.fast);
      if (fast !== 0 && (fast & 31) !== FAST_COMPILED) continue;   // preserve C inline FAST_* leaves
      const codeAddr = L.r32(mi.address + METHOD.code), nUnits = methodUnitsCount(mi);
      if (!codeAddr || !nUnits || nUnits > 1600) continue;
      // Only seed methods that contain an actual loop (back-edge): non-loop methods have too few instructions per entry to beat interp.c + lazy Liftoff!
      if (!methodHasBackEdge(u16, codeAddr >>> 1, nUnits)) continue;
      ranked.push([count, mi]);
    }
    ranked.sort((a, b) => b[0] - a[0]);
    return ranked.slice(0, limit).map(x => x[1]);
  }

  async compileMethods(seedMethods = null, options = {}) {
    const engine = this.engine, rt = engine.runtime;
    const rawX = engine.rawExports ?? engine.x;
    const table = rawX?.__indirect_function_table;
    if (!table || this.compiling || engine.realThreads !== null || rt.methodOverrides !== null || rt.debugger?.attached) return null;
    const seeds = seedMethods ?? this.hotMethods(options.maxMethods ?? this.options.maxMethods ?? 350);
    if (!seeds.length) return null;
    this.compiling = true;
    const gen = ++this.generation;
    const dynEpoch = rt.dex?.dynamicFiles?.length ?? 0;
    const shouldAbort = () => gen !== this.generation || engine.realThreads !== null || rt.methodOverrides !== null || rt.debugger?.attached || (rt.dex?.dynamicFiles?.length ?? 0) !== dynEpoch;
    try {
      const compiler = new LinearCompiler(engine, { ...this.options, ...options });
      const artifact = await compiler.compile(seeds, { chunkMs: options.chunkMs ?? 0, shouldAbort });
      if (!artifact || shouldAbort()) return null;
      const tWasm = performance.now();
      const mod = await WebAssembly.compile(artifact.bytes);
      if (shouldAbort()) return null;
      const instance = await WebAssembly.instantiate(mod, {
        env: { memory: engine.memory },
        core: {
          tier_native: rawX.tier_native,
          tier_alloc_slow: rawX.tier_alloc_slow,
          tier_is_subtype: rawX.tier_is_subtype,
          tier_iface_target: rawX.tier_iface_target,
          tier_fmod: rawX.tier_fmod,
          tier_invoke_host: rawX.tier_invoke_host,
        },
      });
      const wasmCompileMs = performance.now() - tWasm;
      if (shouldAbort()) return null;
      if (this.exports) { this._baseEntries += this.exports.entries.value; this._baseDeopts += this.exports.deopts.value; }
      this.uninstallMarkers();
      if (!this.tableSlot) this.tableSlot = table.grow(1);
      table.set(this.tableSlot, instance.exports.enter);
      const u32 = engine.u32, sideBase = artifact.sideTable >>> 2;
      u32.fill(0, sideBase, sideBase + engine.linker.maxMethods);
      const patchAll = options.patchAll === true;
      const patched = [];
      for (const m of artifact.methods) {
        if (m.deoptOnly || m.mi.routed) continue;
        u32[sideBase + m.mi.id] = m.table;
        // Patch Method.fast ONLY for loop-containing methods without entry deopts/monitors (non-loop helpers stay in sideTable for compiled-to-compiled calls with zero interp->tier overhead).
        const profitable = patchAll || (m.hasLoop && !m.entryDeopt && !m.hasMonitor && m.uncompiledDirect === 0);
        if (!profitable) continue;
        const curFast = u32[(m.mi.address + METHOD.fast) >>> 2];
        if (curFast === 0) {
          u32[(m.mi.address + METHOD.fast) >>> 2] = (FAST_COMPILED | (m.table << 5)) >>> 0;
          patched.push(m.mi);
        }
      }
      engine.w32(engine.linker.hostState + HOST_STATE_TIER_ENTER, this.tableSlot);
      this.instance = instance;
      this.exports = instance.exports;
      this.compiled = patched;
      this.dynamicEpoch = dynEpoch;
      this._stats.compilations++;
      this._stats.compiledMethods = artifact.methods.length;
      this._stats.wasmBytes = artifact.bytes.length;
      this._stats.codegenMs = Math.round(artifact.stats.compileMs * 10) / 10;
      this._stats.wasmCompileMs = Math.round(wasmCompileMs * 10) / 10;
      rt.record?.(`DEX2WASM tier active (direct Wasm table #${this.tableSlot}): compiled ${artifact.methods.length} hot methods (${patched.length} fast-patched, ${artifact.stats.dexInstructions} DEX ops, ${(artifact.bytes.length / 1024).toFixed(0)} KiB Wasm in ${this._stats.codegenMs} ms codegen + ${this._stats.wasmCompileMs} ms compile)`);
      return { compiledMethods: artifact.methods.length, patched: patched.length, wasmBytes: artifact.bytes.length, codegenMs: this._stats.codegenMs, wasmCompileMs: this._stats.wasmCompileMs, stats: artifact.stats };
    } catch (error) {
      rt.record?.(`DEX2WASM tier skipped: ${String(error?.message ?? error).slice(0, 200)}`);
      return null;
    } finally {
      this.compiling = false;
    }
  }

  uninstallMarkers() {
    const engine = this.engine;
    if (engine.linker?.hostState) engine.w32(engine.linker.hostState + HOST_STATE_TIER_ENTER, 0);
    if (!this.compiled.length) return;
    const u32 = engine.u32;
    for (const mi of this.compiled) {
      const slot = (mi.address + METHOD.fast) >>> 2;
      if ((u32[slot] & 31) === FAST_COMPILED) u32[slot] = 0;
    }
    this.compiled = [];
    if (engine._tierSideTable) {
      const base = engine._tierSideTable >>> 2;
      u32.fill(0, base, base + engine.linker.maxMethods);
    }
  }

  invalidate() {
    this.generation++;
    if (this.exports) { this._baseEntries += this.exports.entries.value; this._baseDeopts += this.exports.deopts.value; }
    this.uninstallMarkers();
    this.instance = null;
    this.exports = null;
  }
}
