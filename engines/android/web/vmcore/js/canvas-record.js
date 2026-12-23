// The JavaScript side of android.graphics.Canvas's native fields (vmcore/canvas.h; docs/SINGLE-HEAP.md, slice 3). On the core, a Canvas record bound to a native canvas handle
// carries that canvas's transform state in its payload, where the canvas natives (translate, scale, save, restore, restoreToCount, getSaveCount) read and write it: the payload
// is the truth for the matrix, its non-finite flag, the clip count and the save stack. The canvas hosts keep using the canvas state of the handle (VectorGraphics, src/vector-native.js:
// `matrix`, `nonFinite`, `clips`, `stack`), a plain JavaScript copy:
//   - pull: VectorGraphics.get, the way every host reaches a canvas state, copies the matrix (in place: the state keeps its array) and the clip count (the clip list goes back
//     to the first `clips` clips, which is what a restore does) when a native changed them since the last pull, and nothing when no native wrote (one load of the dirty word).
//     The save stack is pulled only by the hosts that read it (pullStack: the save and restore hosts, the end of a recording, the clip storage recount): its levels below the
//     lowest depth a native restored to are still the state's own entries; the levels above are rebuilt from the payload, their clips the first `clips` of the clip list.
//   - push: a host that changes the state writes back what it changed: pushMatrix (the matrix and the non-finite flag: the hosts' translate, scale, rotate, skew, setMatrix,
//     concat), pushClips (the clip count: the clip calls), sync (everything, the stack included: save, saveLayer, restore, a reset, the end of a recording), each after a pull
//     of what it read.
// A handle is bound to one record at most: the record whose construction made the handle (a bitmap's canvas, shared by every Canvas(Bitmap) of that bitmap, is never bound). The
// state knows its record's address under a symbol (CORE: never a Java reference; invisible to JSON and to the collector's walk); a record whose handle changes
// (Canvas.setBitmap) is unbound first, and a record that dies with its handle still alive (a RecordingCanvas's handle outlives it) is pulled and unbound by its cleaner, before
// its memory is reused. Nothing is added to the state the hosts see (no accessors: docs/SINGLE-HEAP.md 2.2).
//
// The views are the RecordSpace's (`space.i32`, `space.u32`), read at each access, and a Float64Array over the same buffer made when the buffer changes (the core's memory is
// created at its full size and never grown: src/core-memory.js).
//
// The JavaScript VM has no payload: there the hosts' states stay as they were and nothing here runs.
import { addCleaner, defineCleanerKind, snapshotSymbol } from '../../runtime/snapshot-kinds.js?v=c69b9d5d6e0e';

/** canvas.h: the Canvas record's payload. */
export const CANVAS_RECORD = Object.freeze({
  state: 8, dirty: 12, depth: 16, clips: 20, nonFinite: 24, matrixLength: 28, matrix: 32, low: 104, handle: 112, levels: 120,
  levelBytes: 88, levelLength: 72, levelNonFinite: 76, levelClips: 80, levelKind: 84, capacity: 16, end: 120 + 16 * 88,
});
/** canvas.h CLASS_CANVAS_RECORD: the Class flag of the receivers the canvas natives answer for. */
export const CLASS_CANVAS_RECORD = 1 << 17;
/** canvas.h CLASS_CANVAS_HARDWARE: the receiver classes isHardwareAccelerated's native answers for (the method has a group of its own: RecordingCanvas declares it). */
export const CLASS_CANVAS_HARDWARE = 1 << 18;
const DIRTY_MATRIX = 1, DIRTY_CLIPS = 2, DIRTY_STACK = 4, POPPED_MATRIX = 8, POPPED_CLIPS = 16, KIND_MATRIX = 1, KIND_CLIP = 2, KIND_LAYER = 4;
const R = CANVAS_RECORD;
/** The address of the record a canvas state is bound to (0 or absent: none), and the stack entries the payload's levels were last written from or read into. */
export const CORE = Symbol.for('apkweb canvas record'), CORE_ENTRIES = snapshotSymbol('canvas record levels', Symbol('canvas record levels'));
// the record's cleaner: a state still bound to the record when the record dies takes back what the natives wrote (see bind)
defineCleanerKind('canvas record', (runtime, { state, at }) => () => { if (state[CORE] === at) runtime.wasm.canvases.unbindState(state); }, (runtime, { state, at }) => state?.[CORE] === at);

/** Non-enumerable: a spread or Object.assign of a state (a copy) carries no record address and no level entries. */
const hidden = (state, key, value) => Object.defineProperty(state, key, { value, writable: true, configurable: true, enumerable: false });

/**
 * The canvas natives' side of the core engine (`engine.canvases`). The canvas hosts reach it as `runtime.wasm?.canvases` (absent on the JavaScript VM).
 */
export class CanvasRecords {
  constructor(engine) { this.engine = engine; this.buffer = null; this.f64 = null; }
  doubles() { const buffer = this.engine.space.i32.buffer; if (buffer !== this.buffer) { this.buffer = buffer; this.f64 = new Float64Array(buffer); } return this.f64; }
  /** The address of Canvas record `ref` (Canvas or a class below it) when its class has the payload, else 0. */
  address(ref) {
    const engine = this.engine, id = ref?.ref; if (typeof id !== 'number') return 0;
    const address = engine.handles.addressById.get(id); if (address === undefined) return 0;
    return engine.space.layouts.infoAt(engine.r32(address))?.canvasRecord ? address : 0;
  }
  /**
   * Canvas record `ref` was given the canvas state `state` of handle `handle` when its construction made that handle: the state is written whole to the payload, which is then
   * bound (the natives answer from it), unless the state is already bound to another record (it stays that record's; the hosts serve this one) or the record has no payload.
   */
  bind(ref, state, handle) {
    const at = this.address(ref); if (!at || (state[CORE] ?? 0) !== 0) return;
    const i32 = this.engine.space.i32; if (i32[(at + R.state) >> 2] === 1) return;
    this.engine.space.i64[(at + R.handle) >> 3] = BigInt.asIntN(64, BigInt(handle));
    hidden(state, CORE, at); hidden(state, CORE_ENTRIES, []); this.sync(state);
    i32[(at + R.state) >> 2] = 1;
    // the record dies with its handle's state still alive (a RecordingCanvas's handle is never released): its payload is still intact while the collector reports it (only a free
    // range's first 8 bytes, the dead record's header, are rewritten), so the state takes what the natives wrote and is unbound before the memory is reused
    addCleaner(this.engine.runtime, this.engine.runtime.object(ref), 'canvas record', { state, at });
  }
  /** Record `ref` takes another canvas handle (Canvas.setBitmap): its old state `state` (when it was bound to it) takes back what the natives wrote, and the record is unbound. */
  unbind(ref, state) {
    const at = this.address(ref); if (!at || this.engine.space.i32[(at + R.state) >> 2] !== 1) return;
    if (state && state[CORE] === at) this.unbindState(state);
    this.engine.space.i32[(at + R.state) >> 2] = 0;
  }
  unbindState(state) { this.pullStack(state); state[CORE] = 0; state[CORE_ENTRIES] = undefined; }
  /** Memory -> state: the matrix and the clip count, when a native changed them since the last pull. */
  pull(state) {
    const at = state[CORE]; if (!at) return;
    const i32 = this.engine.space.i32, dirty = i32[(at + R.dirty) >> 2]; if ((dirty & (DIRTY_MATRIX | DIRTY_CLIPS)) === 0) return;
    i32[(at + R.dirty) >> 2] = dirty & DIRTY_STACK;
    if (dirty & DIRTY_MATRIX) {
      const f64 = this.doubles(), m = state.matrix, n = i32[(at + R.matrixLength) >> 2], base = (at + R.matrix) >> 3;
      if (m.length !== n) m.length = n;
      for (let i = 0; i < n; i++) m[i] = f64[base + i];
      const nonFinite = i32[(at + R.nonFinite) >> 2] !== 0; if (dirty & POPPED_MATRIX || nonFinite !== !!state.nonFinite) state.nonFinite = nonFinite;   // a restore assigns the key
    }
    if (dirty & DIRTY_CLIPS) {
      const clips = state.clips, n = i32[(at + R.clips) >> 2];
      if (clips === undefined) { if (dirty & POPPED_CLIPS) state.clips = []; } else if (clips.length > n) state.clips = clips.slice(0, n);   // a restore assigns the key
    }
  }
  /** Memory -> state, the save stack included: the levels from the lowest depth a native restored to up to the depth, rebuilt from the payload. */
  pullStack(state) {
    const at = state[CORE]; if (!at) return;
    this.pull(state);
    const i32 = this.engine.space.i32, dirty = i32[(at + R.dirty) >> 2]; if ((dirty & DIRTY_STACK) === 0) return;
    const depth = i32[(at + R.depth) >> 2], low = Math.min(i32[(at + R.low) >> 2], depth), stack = state.stack, entries = state[CORE_ENTRIES] ??= [];
    if (stack.length > low) stack.length = low;
    if (entries.length > low) entries.length = low;
    const f64 = this.doubles(), clips = state.clips ?? [];
    for (let i = low; i < depth; i++) {
      const level = at + R.levels + i * R.levelBytes, n = i32[(level + R.levelLength) >> 2], kind = i32[(level + R.levelKind) >> 2], base = level >> 3, matrix = new Array(n);
      for (let k = 0; k < n; k++) matrix[k] = f64[base + k];
      const entry = { matrix, clips: clips.slice(0, i32[(level + R.levelClips) >> 2]), saveMatrix: (kind & KIND_MATRIX) !== 0, saveClips: (kind & KIND_CLIP) !== 0, layer: (kind & KIND_LAYER) !== 0, nonFinite: i32[(level + R.levelNonFinite) >> 2] !== 0 };
      stack.push(entry); entries.push(entry);
    }
    i32[(at + R.low) >> 2] = depth; i32[(at + R.dirty) >> 2] = 0;
  }
  /** State -> memory after a host changed the matrix or the non-finite flag (it pulled them first: VectorGraphics.get). */
  pushMatrix(state) {
    const at = state[CORE]; if (!at) return;
    const i32 = this.engine.space.i32, f64 = this.doubles(), m = state.matrix, base = (at + R.matrix) >> 3;
    for (let i = 0; i < m.length; i++) f64[base + i] = m[i];
    i32[(at + R.matrixLength) >> 2] = m.length; i32[(at + R.nonFinite) >> 2] = state.nonFinite ? 1 : 0;
  }
  /** State -> memory after a host added a clip. */
  pushClips(state) { const at = state[CORE]; if (at) this.engine.space.i32[(at + R.clips) >> 2] = state.clips?.length ?? 0; }
  /**
   * State -> memory, all of it, after a host changed the save stack (it pulled the stack first, or replaced the state's stack whole): the matrix, the clip count, the depth and
   * every level the payload holds whose entry is not the one it was written from.
   */
  sync(state) {
    const at = state[CORE]; if (!at) return;
    this.pushMatrix(state); this.pushClips(state);
    const i32 = this.engine.space.i32, f64 = this.doubles(), stack = state.stack, entries = state[CORE_ENTRIES] ??= [], depth = stack.length;
    for (let i = 0; i < depth && i < R.capacity; i++) {
      const entry = stack[i]; if (entries[i] === entry) continue;
      entries[i] = entry;
      const level = at + R.levels + i * R.levelBytes, matrix = entry.matrix ?? entry, base = level >> 3;
      for (let k = 0; k < matrix.length; k++) f64[base + k] = matrix[k];
      i32[(level + R.levelLength) >> 2] = matrix.length; i32[(level + R.levelNonFinite) >> 2] = entry.nonFinite ? 1 : 0;
      i32[(level + R.levelClips) >> 2] = entry.clips?.length ?? 0;
      i32[(level + R.levelKind) >> 2] = (entry.saveMatrix !== false ? KIND_MATRIX : 0) | (entry.saveClips !== false ? KIND_CLIP : 0) | (entry.layer ? KIND_LAYER : 0);
    }
    if (entries.length > depth) entries.length = depth;
    i32[(at + R.depth) >> 2] = depth; i32[(at + R.low) >> 2] = depth; i32[(at + R.dirty) >> 2] = 0;
  }
}
