// Bounded messages from the engine Worker to the page. postMessage makes a structured clone: a full copy of everything reachable from the message, taken
// while the Worker still holds the guest memory, the translation cache and the run's trace. One stray reference (a loader object reached from a report
// field: its Mach-O bytes, its dependencies, their exports) made the end-of-run report a copy of hundreds of MiB and the post failed with
// "DataCloneError: Data cannot be cloned, out of memory"; the exit that followed was never sent, so the page lost the run's time, frames and instructions.
//
// boundedForPost(value) copies what a message may carry and names what it leaves out, by path:
//   - plain objects, arrays, Map, Set, strings, numbers, bigints, booleans, null/undefined, Date, RegExp and Error are kept;
//   - an object of any other class (a loader image, a process, a memory, a transport) is left out: the report is data, never the engine's live objects;
//   - functions and symbols are left out (a structured clone refuses them);
//   - an ArrayBuffer or typed array is kept up to maxView bytes, copied alone when it is a view of a larger buffer (a clone copies the WHOLE buffer behind
//     a view, so a 16-byte view of guest memory would copy all of it); bigger ones are left out;
//   - strings longer than maxString are cut (the cut is named), arrays, Maps and Sets past maxArray items are cut, nesting past maxDepth is left out;
//   - past maxBytes (an estimate of the copy) every further value is left out.
// Shared references and cycles stay shared, as in a structured clone.
export const POST_LIMITS = Object.freeze({ maxBytes: 32 * 1048576, maxString: 4 * 1048576, maxArray: 50000, maxDepth: 40, maxView: 8 * 1048576 });
// The small set of fields the page needs to say how a run ended, when even a bounded copy of the whole message cannot be posted.
export const ESSENTIAL_FIELDS = ['reason', 'code', 'message', 'phase', 'step', 'steps', 'wallMs', 'timings', 'instructions', 'slices', 'mode', 'tier', 'tierReason', 'where', 'kind', 'symbol', 'library', 'jsStack', 'ui', 'memory', 'summary', 'text'];
const ESSENTIAL_LIMITS = Object.freeze({ maxBytes: 2 * 1048576, maxString: 512 * 1024, maxArray: 200, maxDepth: 6, maxView: 0 });

const plainProto = (o) => { const p = Object.getPrototypeOf(o); return p === Object.prototype || p === null; };
const className = (o) => { try { return Object.getPrototypeOf(o)?.constructor?.name || 'an object of another class'; } catch { return 'an object of another class'; } };
const isView = (v) => ArrayBuffer.isView(v);
const isBuffer = (v) => v instanceof ArrayBuffer || (typeof SharedArrayBuffer !== 'undefined' && v instanceof SharedArrayBuffer);

/** { value, omitted: [{ path, why }], bytes } (see above). `keep`: objects passed through as they are (a transfer list's buffers). */
export function boundedForPost(value, limits = {}, keep = null) {
  const L = { ...POST_LIMITS, ...limits }, omitted = [], seen = new Map();
  let bytes = 0;
  const OMIT = Symbol('omit');
  const drop = (path, why) => { omitted.push({ path: path || '(the message)', why }); return OMIT; };
  const walk = (v, path, depth) => {
    if (v === null || v === undefined || typeof v === 'boolean' || typeof v === 'number') { bytes += 8; return v; }
    if (typeof v === 'bigint') { bytes += 16; return v; }
    if (typeof v === 'string') {
      if (v.length > L.maxString) { bytes += L.maxString * 2; omitted.push({ path, why: `string of ${v.length} characters cut to ${L.maxString}` }); return `${v.slice(0, L.maxString)}… [cut: ${v.length - L.maxString} more characters]`; }
      bytes += v.length * 2 + 8; return v;
    }
    if (typeof v === 'function') return drop(path, `a function (${v.name || 'anonymous'})`);
    if (typeof v === 'symbol') return drop(path, 'a symbol');
    if (typeof v !== 'object') return drop(path, typeof v);
    if (keep?.has(v)) return v;
    if (seen.has(v)) return seen.get(v);
    if (bytes > L.maxBytes) return drop(path, `over the message budget (${L.maxBytes} bytes)`);
    if (depth > L.maxDepth) return drop(path, `nested deeper than ${L.maxDepth}`);
    if (v instanceof Date || v instanceof RegExp) { bytes += 32; seen.set(v, v); return v; }
    if (v instanceof Error) { const e = new Error(String(v.message ?? '').slice(0, L.maxString)); e.name = v.name; if (typeof v.stack === 'string') e.stack = v.stack.slice(0, 16384); bytes += (e.message.length + (e.stack?.length ?? 0)) * 2; seen.set(v, e); return e; }
    if (isBuffer(v)) {
      if (v.byteLength > L.maxView) return drop(path, `an ArrayBuffer of ${v.byteLength} bytes`);
      bytes += v.byteLength; const c = typeof SharedArrayBuffer !== 'undefined' && v instanceof SharedArrayBuffer ? v : v.slice(0); seen.set(v, c); return c;
    }
    if (isView(v)) {
      if (v.byteLength > L.maxView) return drop(path, `a ${className(v)} of ${v.byteLength} bytes`);
      bytes += v.byteLength;
      // a view of a larger buffer: copy only the bytes it shows (a clone would copy the whole buffer behind it)
      let c = v;
      if (v.byteOffset !== 0 || v.byteLength !== v.buffer.byteLength) { const b = v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength); c = v instanceof DataView ? new DataView(b) : new v.constructor(b); }
      seen.set(v, c); return c;
    }
    if (v instanceof Map) {
      const out = new Map(); seen.set(v, out); let i = 0;
      for (const [k, x] of v) { if (i++ >= L.maxArray) { omitted.push({ path, why: `Map of ${v.size} entries cut to ${L.maxArray}` }); break; } const kk = walk(k, `${path}<key ${i - 1}>`, depth + 1); if (kk === OMIT) continue; const xx = walk(x, `${path}.get(${typeof k === 'string' || typeof k === 'number' ? k : i - 1})`, depth + 1); if (xx !== OMIT) out.set(kk, xx); }
      return out;
    }
    if (v instanceof Set) {
      const out = new Set(); seen.set(v, out); let i = 0;
      for (const x of v) { if (i++ >= L.maxArray) { omitted.push({ path, why: `Set of ${v.size} items cut to ${L.maxArray}` }); break; } const xx = walk(x, `${path}[${i - 1}]`, depth + 1); if (xx !== OMIT) out.add(xx); }
      return out;
    }
    if (Array.isArray(v)) {
      const n = Math.min(v.length, L.maxArray), out = []; seen.set(v, out); bytes += 16;
      for (let i = 0; i < n; i++) { const x = walk(v[i], `${path}[${i}]`, depth + 1); out.push(x === OMIT ? null : x); }
      if (v.length > n) omitted.push({ path, why: `array of ${v.length} items cut to ${n}` });
      return out;
    }
    if (!plainProto(v)) return drop(path, `${className(v)} (an engine object, not data)`);
    const out = {}; seen.set(v, out); bytes += 16;
    for (const k of Object.keys(v)) { const x = walk(v[k], path ? `${path}.${k}` : k, depth + 1); if (x !== OMIT) out[k] = x; }
    return out;
  };
  const out = walk(value, '', 0);
  return { value: out === OMIT ? null : out, omitted, bytes };
}

/** The essential fields of a message (ESSENTIAL_FIELDS), each bounded small: what the page needs to say how a run ended. */
export function essentialsOf(data) {
  if (!data || typeof data !== 'object') return { value: data ?? null, omitted: [] };
  const pick = {}; for (const k of ESSENTIAL_FIELDS) if (k in data) pick[k] = data[k];
  return boundedForPost(pick, ESSENTIAL_LIMITS);
}

/** A short text naming what was left out (the first `max` paths). */
export const omittedText = (omitted, max = 12) => omitted.slice(0, max).map((o) => `${o.path}: ${o.why}`).join('; ') + (omitted.length > max ? `; … +${omitted.length - max} more` : '');

/**
 * Posts { event, data } through `post(message, transfer)` and never throws.
 *   bounded: copy the data through boundedForPost first (the end-of-run messages: report, diagnostics, exit, importAnalysis); what is left out is named
 *            in data.omitted (a payload that is not a plain object is wrapped as { value }).
 *   Otherwise the data is posted as it is; if that fails (DataCloneError, out of memory), it is posted again bounded, then, if that fails too, with its
 *   essential fields only, then as { postFailed } alone. Each fallback is named in the data (postError, omitted) and given to onOmit(event, omitted, error).
 * Returns 'ok' | 'bounded' | 'essentials' | 'failed'.
 */
export function postBounded(post, event, data, transfer = [], { bounded = false, limits, onOmit } = {}) {
  const keep = transfer?.length ? new Set(transfer) : null;
  const withNote = (b, postError) => {
    let v = b.value;
    if (!b.omitted.length && !postError) return v;
    if (!v || typeof v !== 'object' || Array.isArray(v) || !plainProto(v)) v = { value: v };
    if (b.omitted.length) { v.omitted = b.omitted.slice(0, 200); if (b.omitted.length > 200) v.omitted.push({ path: '…', why: `${b.omitted.length - 200} more left out` }); }
    if (postError) v.postError = postError;
    return v;
  };
  let firstError = null;
  if (!bounded) {
    try { post({ event, data }, transfer ?? []); return 'ok'; } catch (e) { firstError = `${e?.name ?? 'Error'}: ${e?.message ?? e}`; }
  }
  try {
    const b = boundedForPost(data, limits, keep);
    if (b.omitted.length || firstError) onOmit?.(event, b.omitted, firstError);
    post({ event, data: withNote(b, firstError) }, transfer ?? []);
    return 'bounded';
  } catch (e) { firstError = firstError ?? `${e?.name ?? 'Error'}: ${e?.message ?? e}`; }
  try {
    const b = essentialsOf(data); const v = withNote(b, firstError);
    const note = { path: '(the message)', why: `posted with its essential fields only (${ESSENTIAL_FIELDS.filter((k) => data && typeof data === 'object' && k in data).join(', ') || 'none present'}); everything else left out` };
    v.omitted = [note, ...(v.omitted ?? [])];
    onOmit?.(event, v.omitted, firstError);
    post({ event, data: v }, []);
    return 'essentials';
  } catch (e) { firstError = firstError ?? `${e?.name ?? 'Error'}: ${e?.message ?? e}`; }
  try { post({ event, data: { postFailed: true, postError: firstError, omitted: [{ path: '(the message)', why: 'could not be posted at all' }] } }, []); } catch { /* nothing more can be sent */ }
  return 'failed';
}
