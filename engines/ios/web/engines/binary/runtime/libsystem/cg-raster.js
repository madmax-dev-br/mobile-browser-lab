// The lab's CoreGraphics rasterizer as native WebAssembly (lab_cg_raster_fill, lab_cg_raster_mask): the arm64 CoreGraphics
// (ios-binary/abi/coregraphics/CGRaster.c, built with LAB_CG_HOST_RASTER) asks the host first in labFill and
// labMaskIntersectPath; when the launch option cgRasterWasm is on, the host runs the same functions compiled from the same
// file for wasm64 (coregraphics/wasm/build.sh, coregraphics/wasm/CGRasterWasm.c) over the guest's own memory, and answers 1.
// Off (the default), or where the module cannot be made, it answers -1 once and the arm64 code never asks again; a shader
// paint (its colors come from arm64 code) answers 0 and that call runs in the guest. The pixels are the same either way
// (abi/coregraphics/tests/perf/raster-wasm.sh, tests/cg-raster.test.mjs). The work done here is not counted in the guest's
// instructions (as libsystem/host-crypto.js's); the run's report says which path ran ("expensive calls", cgRasterLines).
//
// The module imports the guest memory (the translation tier's WebAssembly memory64: without it, as with the translation
// off, the arm64 code runs), a block of the guest heap holds its data and stack (a position-independent module), and its
// allocations are the guest's malloc. With parallel guest threads the memory is shared: the module's memory import is
// declared shared to match. Host functions run on the engine's thread one at a time, so one instance serves the process.
import { APKError } from '../engine/apk-error.js';
import { fmaExact } from '../engine/fma.js';

const STACK = 64 * 1024;
const compiled = new Map();   // bytes -> { unshared, shared }: modules compiled once per page / process

/**
 * The launch option cgRasterWasm as the process keeps it: false/undefined: off (in Node the environment variable
 * LAB_CG_RASTER_WASM=1, or a path to the .wasm, turns it on for runners that do not pass the option); true: on with the
 * build's default file (Node only); a WebAssembly module's bytes (ArrayBuffer, typed array): on with these bytes.
 * Returns { on, bytes, error }.
 */
export function cgRasterOption(option) {
  let v = option;
  const env = globalThis.process?.env?.LAB_CG_RASTER_WASM;
  if ((v === undefined || v === null) && env && env !== '0') v = env === '1' ? true : env;
  if (v === undefined || v === null || v === false) return { on: false, bytes: null, error: null };
  if (v instanceof ArrayBuffer || ArrayBuffer.isView(v)) return { on: true, bytes: v instanceof ArrayBuffer ? new Uint8Array(v) : new Uint8Array(v.buffer, v.byteOffset, v.byteLength), error: null };
  const fs = globalThis.process?.getBuiltinModule?.('node:fs');
  const path = v === true ? new URL('../../abi/.work/cg-raster-wasm/cg-raster.wasm', import.meta.url) : typeof v === 'string' ? v : null;
  if (!fs || !path) return { on: true, bytes: null, error: v === true || typeof v === 'string' ? 'no module bytes given (a file path is read in Node only)' : `cgRasterWasm: ${typeof v} is not module bytes` };
  try { return { on: true, bytes: new Uint8Array(fs.readFileSync(path)), error: null }; } catch (e) { return { on: true, bytes: null, error: `${String(path)} could not be read (${e.code ?? e.message}): build it with ios-binary/abi/coregraphics/wasm/build.sh` }; }
}

const uleb = (b, at) => { let v = 0, s = 0, x; do { x = b[at.i++]; v += (x & 0x7f) * 2 ** s; s += 7; } while (x & 0x80); return v; };
const ulebBytes = v => { const out = []; do { let x = v % 128; v = Math.floor(v / 128); if (v) x |= 0x80; out.push(x); } while (v); return out; };
/** dylink.0's memory and table sizes of the module (wasm-ld -shared). */
function dylinkOf(module) {
  const [sec] = WebAssembly.Module.customSections(module, 'dylink.0'); if (!sec) throw new Error('the module has no dylink.0 section (not built with wasm-ld -shared)');
  const b = new Uint8Array(sec), at = { i: 0 };
  while (at.i < b.length) {
    const type = b[at.i++], size = uleb(b, at), end = at.i + size;
    if (type === 1) return { memSize: uleb(b, at), memAlign: uleb(b, at), tableSize: uleb(b, at), tableAlign: uleb(b, at) };
    at.i = end;
  }
  throw new Error('dylink.0 has no memory information');
}
/** The module's bytes with its memory import declared shared (memory64, maximum `maxPages`), to import a shared guest memory. */
function sharedMemoryImport(bytes, maxPages) {
  const b = bytes, at = { i: 8 };
  while (at.i < b.length) {
    const id = b[at.i++], sizeAt = at.i, size = uleb(b, at), start = at.i;
    if (id !== 2) { at.i = start + size; continue; }
    const count = uleb(b, at);
    for (let k = 0; k < count; k++) {
      const name = () => { const n = uleb(b, at), s = new TextDecoder().decode(b.subarray(at.i, at.i + n)); at.i += n; return s; };
      const mod = name(), field = name(), kind = b[at.i++];
      if (kind === 2 && mod === 'env' && field === 'memory') {
        const limitsAt = at.i, flags = b[at.i++], min = uleb(b, at); if (flags & 1) uleb(b, at);
        if (!(flags & 4)) throw new Error('the module\'s memory import is not memory64');
        const limits = [0x07, ...ulebBytes(min), ...ulebBytes(maxPages)];   // has maximum | shared | 64-bit
        const body = [...b.subarray(start, limitsAt), ...limits, ...b.subarray(at.i, start + size)];
        return new Uint8Array([...b.subarray(0, sizeAt), ...ulebBytes(body.length), ...body, ...b.subarray(start + size)]);
      }
      if (kind === 0) uleb(b, at); else if (kind === 1) { at.i++; const f = b[at.i++]; uleb(b, at); if (f & 1) uleb(b, at); } else if (kind === 2) { const f = b[at.i++]; uleb(b, at); if (f & 1) uleb(b, at); } else if (kind === 3) { at.i++; at.i++; } else throw new Error(`import kind ${kind}`);
    }
    break;
  }
  throw new Error('the module does not import env.memory');
}
function moduleFor(bytes, shared, maxPages) {
  let c = compiled.get(bytes); if (!c) compiled.set(bytes, c = {});
  const key = shared ? `shared:${maxPages}` : 'unshared';
  return (c[key] ??= new WebAssembly.Module(shared ? sharedMemoryImport(bytes, maxPages) : bytes));
}

/** The process's rasterizer state, made at the first call. */
function stateOf(p) {
  if (p.cgRaster) return p.cgRaster;
  const opt = p.cgRasterWasmOption ?? { on: false };
  const st = p.cgRaster = { on: opt.on, path: 'guest', reason: opt.on ? null : 'launch option cgRasterWasm off', fills: 0, masks: 0, guestFills: 0, ms: 0, inst: null, block: 0 };
  if (!opt.on) return st;
  try {
    if (!opt.bytes) throw new Error(opt.error ?? 'no module');
    const mem = p.memory;
    if (!mem.wasmMemory) throw new Error('the guest memory is not a WebAssembly memory (the translation tier is off or not supported here)');
    const module = moduleFor(opt.bytes, mem.shared === true, Math.floor(mem.maxBytes / 65536));
    const dl = dylinkOf(module), align = 2 ** dl.memAlign, base = mem.base;
    const size = Math.ceil(dl.memSize / 16) * 16 + STACK + align + 16;
    const block = p.malloc(size); if (!block) throw new Error('no memory for its data and stack');
    mem.fill(block, 0, size);
    const memBase = Math.ceil((block - base) / align) * align, stackTop = Math.floor((memBase + dl.memSize + STACK) / 16) * 16;
    const BASE = BigInt(base), I64 = v => new WebAssembly.Global({ value: 'i64', mutable: false }, BigInt(v));
    const env = {
      memory: mem.wasmMemory,
      __indirect_function_table: new WebAssembly.Table({ element: 'anyfunc', initial: BigInt(Math.max(dl.tableSize, 1)), address: 'i64' }),
      __stack_pointer: new WebAssembly.Global({ value: 'i64', mutable: true }, BigInt(stackTop)), __memory_base: I64(memBase), __table_base: I64(0),
      lab_malloc: n => { const a = p.malloc(Number(n)); return a ? BigInt(a) - BASE : 0n; },
      lab_free: o => { p.free(Number(o) + base); },
      lab_fmod: (a, b) => a % b,   // the lab's libm fmod (libsystem/math.js)
      lab_fma_exact: fmaExact,
      lab_stop: o => { throw new APKError(`CoreGraphics native rasterizer (WebAssembly) stopped: ${p.readString(Number(o) + base)}`, { kind: 'cg-raster-wasm' }); },
    };
    const inst = new WebAssembly.Instance(module, { env });
    inst.exports.__wasm_apply_data_relocs(); inst.exports.cgw_init(BASE);
    st.inst = inst; st.block = block; st.path = 'wasm'; st.base = BASE;
  } catch (e) {
    st.path = 'guest'; st.reason = `native WebAssembly unavailable: ${e.message}`;
  }
  return st;
}
function call(st, what, fn) {
  const t0 = performance.now();
  try { return fn(); } catch (e) {
    if (e instanceof WebAssembly.RuntimeError) throw new APKError(`CoreGraphics native rasterizer (WebAssembly): ${e.message} in ${what} (the arm64 code would read and write the same addresses: launch option cgRasterWasm off runs it)`, { kind: 'cg-raster-wasm' });
    throw e;
  } finally { st.ms += performance.now() - t0; }
}

export function addCgRaster(lib) {
  // int lab_cg_raster_fill(LabSurface *s, const LabFillOp *op): 1 ran here, 0 run it in the guest (a shader paint), -1 never ask again
  lib.lab_cg_raster_fill = (p, c) => {
    const st = stateOf(p);
    if (st.path !== 'wasm') { st.guestFills++; return -1; }
    const r = call(st, 'labFill', () => st.inst.exports.cgw_fill(c.x[0] - st.base, c.x[1] - st.base));
    if (r) st.fills++; else st.guestFills++;
    return r;
  };
  // int lab_cg_raster_mask(LabMask *mask, const LabEdges *edges, int evenOdd, int antialias, int fresh)
  lib.lab_cg_raster_mask = (p, c) => {
    const st = stateOf(p);
    if (st.path !== 'wasm') return -1;
    call(st, 'labMaskIntersectPath', () => st.inst.exports.cgw_mask(c.x[0] - st.base, c.x[1] - st.base, Number(c.x[2] & 1n), Number(c.x[3] & 1n), Number(c.x[4] & 1n)));
    st.masks++;
    return 1;
  };
}

/** The run's report: { path: 'wasm' | 'guest', reason, fills, masks, guestFills, ms } (null when CoreGraphics never filled). */
export function cgRasterReport(process) {
  const st = process?.cgRaster; if (!st) return null;
  return { path: st.path, on: st.on, reason: st.reason, fills: st.fills, masks: st.masks, guestFills: st.guestFills, ms: Math.round(st.ms * 10) / 10 };
}
/** The report as the line of the run's "expensive calls" (diagnostics apiLines). */
export function cgRasterLines(rep) {
  if (!rep) return [];
  if (rep.path === 'wasm') return [`  CoreGraphics rasterizer: native WebAssembly (libsystem/cg-raster.js, launch option cgRasterWasm; computed by the host, not by guest instructions): ${rep.fills} fills and ${rep.masks} clip masks in ${rep.ms} ms${rep.guestFills ? `; ${rep.guestFills} shader fills ran in the guest's arm64 code` : ''}`];
  return [`  CoreGraphics rasterizer: the guest's arm64 code (${rep.reason})`];
}
