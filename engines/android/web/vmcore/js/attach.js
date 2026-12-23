// The page path of the WebAssembly core: fetches and compiles core.wasm once per Worker and attaches it to a runtime created with engine 'wasm' (host-bridge.js attachWasmEngine).
// Default (realThreads: false): unshared memory (vmcore/js/unshared.js), one Worker, green threads.
// Opt-in (realThreads: true): shared WebAssembly.Memory (SharedArrayBuffer) + parallel Worker pool (vmcore/js/real-threads.js), requiring COOP/COEP cross-origin isolation.
import { attachWasmEngine } from './host-bridge.js?v=c69b9d5d6e0e';
import { unsharedCore } from './unshared.js?v=c69b9d5d6e0e';
import { realThreadsSupport } from './real-threads.js?v=c69b9d5d6e0e';

// Feature probe: minimal valid Wasm module exercising SIMD128 (v128.const) + Tail-Call (return_call).
// Supported on Chrome 112+, Firefox 121+, Safari 18.2+; older runtimes transparently fall back to base core.wasm.
const SIMD_TC_PROBE = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
  0x01, 0x04, 0x01, 0x60, 0x00, 0x00,
  0x03, 0x03, 0x02, 0x00, 0x00,
  0x0a, 0x1c, 0x02,
    0x17, 0x00, 0xfd, 0x0c, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x1a, 0x12, 0x01, 0x0b,
    0x02, 0x00, 0x0b,
]);
export const CORE_SIMD_TC_SUPPORTED = (() => { try { return typeof WebAssembly?.validate === 'function' && WebAssembly.validate(SIMD_TC_PROBE); } catch { return false; } })();

let rawBytes = null, compiledUnshared = null, compiledShared = null, activeCoreVariant = 'base';
/** Adopts a core.wasm ArrayBuffer promise started earlier by the Worker bootstrap so core.wasm is fetched only once. */
export function primeCoreBytes(promise) { if (!rawBytes && promise) rawBytes = Promise.resolve(promise).catch(() => { rawBytes = null; return fetchBytes(); }); }
/** Adopts a pre-compiled unshared WebAssembly.Module promise started by the Worker bootstrap. */
export function primeCoreCompiled(promise, variant = null) {
  if (!compiledUnshared && promise) {
    if (variant) activeCoreVariant = variant;
    compiledUnshared = Promise.resolve(promise).catch(() => { compiledUnshared = null; activeCoreVariant = 'base'; return compileUnshared(); });
  }
}
const unsharedURL = () => new URL('../core-unshared.wasm?v=c69b9d5d6e0e', import.meta.url);
const tcUnsharedURL = () => new URL('../core-tc-unshared.wasm?v=c69b9d5d6e0e', import.meta.url);
const tcSharedURL = () => new URL('../core-tc.wasm?v=c69b9d5d6e0e', import.meta.url);
const fetchBytes = () => rawBytes ??= fetch(new URL('../core.wasm?v=c69b9d5d6e0e', import.meta.url)).then(async response => {
  if (!response.ok) throw new Error(`vmcore: core.wasm could not be fetched (HTTP ${response.status})`);
  return response.arrayBuffer();
});
const compileUnshared = () => compiledUnshared ??= (async () => {
  if (typeof WebAssembly.compileStreaming === 'function' && !import.meta.url.startsWith('file:')) {
    if (CORE_SIMD_TC_SUPPORTED) {
      try {
        const response = await fetch(tcUnsharedURL());
        if (response.ok) { const mod = await WebAssembly.compileStreaming(response); activeCoreVariant = 'simd-tc'; return mod; }
      } catch { /* fall back to base core-unshared.wasm */ }
    }
    try {
      const response = await fetch(unsharedURL());
      if (response.ok) { activeCoreVariant = 'base'; return await WebAssembly.compileStreaming(response); }
    } catch { /* fall back to patching core.wasm */ }
  }
  activeCoreVariant = 'base';
  return WebAssembly.compile(unsharedCore(await fetchBytes()));
})();
const compileShared = () => compiledShared ??= (async () => {
  if (typeof WebAssembly.compileStreaming === 'function' && !import.meta.url.startsWith('file:') && !rawBytes) {
    if (CORE_SIMD_TC_SUPPORTED) {
      try {
        const response = await fetch(tcSharedURL());
        if (response.ok) { const mod = await WebAssembly.compileStreaming(response); activeCoreVariant = 'simd-tc'; return mod; }
      } catch { /* fall back to base core.wasm */ }
    }
    try {
      const response = await fetch(new URL('../core.wasm', import.meta.url));
      if (response.ok) { activeCoreVariant = 'base'; return await WebAssembly.compileStreaming(response); }
    } catch { /* fall back */ }
  }
  activeCoreVariant = 'base';
  return WebAssembly.compile(await fetchBytes());
})();

/** Fetches and compiles core.wasm ahead of the load (the Worker's warming, while the user picks an APK). A failure here is forgotten: attachCore fetches again and reports it. */
export function prepareCore() { return compileUnshared().then(() => true, () => { compiledUnshared = null; rawBytes = null; activeCoreVariant = 'base'; return false; }); }

export async function attachCore(runtime, options = {}) {
  const noteVariant = engine => {
    engine.coreVariant = activeCoreVariant;
    runtime.coreVariant = activeCoreVariant;
    runtime.record?.(`VMCORE binary variant: ${activeCoreVariant}${activeCoreVariant === 'simd-tc' ? ' (SIMD128 + tail-call)' : ' (universal base)'}`);
    return engine;
  };
  if (options.realThreads === true) {
    const support = realThreadsSupport();
    if (!support.available) {
      runtime.realThreadsStatus = { requested: true, active: false, reason: support.reason, workers: 0, cpuCount: 1 };
      runtime.record?.(`REAL-THREADS unavailable (${support.reason}) — running with green threads in one Worker`);
      return noteVariant(await attachWasmEngine(runtime, { ...options, module: await compileUnshared(), shared: false, realThreads: false }));
    }
    try {
      return noteVariant(await attachWasmEngine(runtime, { ...options, module: await compileShared(), shared: true, realThreads: true }));
    } catch (error) {
      const reason = String(error?.message ?? error);
      runtime.realThreadsStatus = { requested: true, active: false, reason, workers: 0, cpuCount: 1 };
      runtime.record?.(`REAL-THREADS failed to start (${reason}) — falling back to green threads in one Worker`);
      return noteVariant(await attachWasmEngine(runtime, { ...options, module: await compileUnshared(), shared: false, realThreads: false }));
    }
  }
  return noteVariant(await attachWasmEngine(runtime, { module: await compileUnshared(), shared: false, ...options, realThreads: false }));
}
