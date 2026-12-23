// A View's display raster (Canvas content, background/foreground Drawable layer) is replayed when somebody reads it (the page snapshot, a test), not when the frame
// is drawn: a frame that is replaced by the next one before any snapshot reads it (several Choreographer frames per page snapshot, or a page that is still drawing
// the previous one) is never rasterized. The recorded display list stays in the View's own Canvas until the next draw of that View replaces it, and CanvasProperty
// values / RenderNode properties are read at replay, as the RenderThread reads them when it draws. `runtime.rasterStats.deferred/superseded` count both.
//
// Progressive raster (src/motion-raster.js): the read replays at `r.displayRasterScale` (set by the Worker per snapshot: < 1 while the screen is moving, 1 once it
// is still). A reduced raster that is read again at full density is replayed again from the same recording (`rasterStats.refined/refinedMs`), so a settled screen
// ends at full density; a full raster is kept whatever the scale asked later (it is never worse). `r.displayRasterReducedServed` (an array, only while the Worker
// takes a snapshot) collects the identity of the reduced rasters that went into it (the settle rule compares them between snapshots).
import { bitmapRasterUsable } from './gpu-raster.js?v=c69b9d5d6e0e';
import { getVectorGraphics } from './vector-native.js?v=c69b9d5d6e0e';
import { closure, defineClosureKind, defineCompanionPart, SNAPSHOT_KIND } from './snapshot-kinds.js?v=c69b9d5d6e0e';
const reducedId = value => value.rasterId ?? value.rasterSerial ?? '?';
// Only when the session ever selected the GPU renderer (r.gpuRaster exists): a content raster made by the other backend, or a GPU raster whose ImageBitmap left the
// Worker and is no longer held by the page, is replayed again from the same recording. CPU-only sessions never reach this check.
const LAYER_PROPS = new Set(['drawableSVG', 'foregroundSVG', 'buttonSVG', 'overlaySVG']);   // View layers: raw pixels whichever replay made them (a content raster of the other backend is stale; a layer is not)
const staleBackend = (r, value, prop) => (LAYER_PROPS.has(prop) ? value.kind === 'bitmap-raster' && !bitmapRasterUsable(r, value) : value.kind === 'bitmap-raster' ? r.contentRasterOptions?.transport !== 'gpu' || !bitmapRasterUsable(r, value) : value.kind === 'rgba-raster' && r.contentRasterOptions?.transport === 'gpu');
/**
 * `make(scale)` replays the View's current recording at `scale` (1 = full density). The property keeps its plain-value behavior: assigning a value (or null) drops
 * the deferred replay. The deferred replay must read only what a record property of the View keeps alive (its own Canvas): no second root is kept here (a duplicate
 * `{ref}` property on the View record broke the page's taps in the browser parity flows, cause not found: keep the record as it was).
 */
/**
 * The replay of a View's layer: the View's Canvas `canvas` (a record property of the View keeps it alive) at width x height, with the raster options of its kind ('content':
 * r.contentRasterOptions; 'layer': r.layerRasterOptions) at the scale asked, under force dark's transform of the View's RenderNode (src/force-dark-host.js) when that host exists.
 * A closure of a declared kind (src/snapshot-kinds.js): a snapshot names it by these parameters and makes it again.
 */
const replayLayer = (r, graphics, { view, canvas, width, height, options }) => scale => {
  const base = options === 'content' ? r.contentRasterOptions : options === 'layer' ? r.layerRasterOptions : undefined;
  let chosen = scale < 1 ? { ...base, scale } : base;
  // Unified XML root canvases replay at integer 2x HiDPI on high-density displays when settled so thin text strokes and 1 dp Material outlines land cleanly on pixel centers.
  if (options === 'content' && scale >= 1 && (r.textRasterScale ?? 1) > 1 && r.object(view)?.xmlUnifiedCanvas) {
    const ps = Math.min(2, r.textRasterScale);
    if (width * height * ps * ps <= 4 * 1024 * 1024) chosen = { ...chosen, pixelScale: ps };
  }
  const forceDark = r.platform?.forceDarkHost;
  return graphics.snapshotCanvas(canvas, width, height, forceDark ? forceDark.layerOptions(r, view, chosen) : chosen);
};
defineClosureKind('view layer replay', (r, data) => replayLayer(r, getVectorGraphics(r), data));
/** `graphics`: the vector graphics the caller replays with (the runtime's own, getVectorGraphics(r), unless a caller passes another). */
export const layerReplay = (r, view, canvas, width, height, options, graphics = null) => { const data = { view, canvas, width, height, options }; return closure(r, 'view layer replay', data, graphics ? replayLayer(r, graphics, data) : null); };
// A snapshot of a View's deferred rasters: the replay by its kind and parameters, whether it is pending, and the raster already made (data: the pixels it showed). A made raster
// is not made again on restore: making one reads the window theme's lighting through the app's Theme (src/rendernode-native.js themeLighting), which a read at another moment
// than the uninterrupted run would add to the app's work.
defineCompanionPart('deferred rasters', {
  owns: view => Object.hasOwn(view, 'deferredRasters') ? ['deferredRasters', ...Object.keys(view.deferredRasters)] : null,
  capture: (view, refuse) => Object.entries(view.deferredRasters).map(([prop, slot]) => {
    if (slot.make && !slot.make[SNAPSHOT_KIND]) return refuse(`the deferred raster ${prop} has a replay of no declared kind`);
    return { prop, replay: slot.make ? slot.make[SNAPSHOT_KIND] : null, pending: slot.pending, value: slot.pending ? null : slot.value };
  }),
  restore: (r, view, list) => {
    for (const { prop, replay, pending, value } of list) {
      deferRaster(r, view, prop, replay ? closure(r, replay.kind, replay.data) : () => null);
      const slot = view.deferredRasters[prop]; if (!replay) slot.make = null; slot.pending = pending; if (!pending) slot.value = value;
    }
  },
});
export function deferRaster(r, view, prop, make) {
  const stats = r.rasterStats ??= { calls: 0, rasterized: 0, hits: 0, keyMs: 0, replayMs: 0, encodeMs: 0 };
  if (!Object.hasOwn(view, 'deferredRasters')) Object.defineProperty(view, 'deferredRasters', { configurable: true, enumerable: false, value: Object.create(null) });   // not enumerable: a heap walk or a record copy never sees the replays
  const state = view.deferredRasters;
  if (!Object.getOwnPropertyDescriptor(view, prop)?.get) {
    const slot = state[prop] = { make: null, pending: false, value: view[prop] ?? null };
    Object.defineProperty(view, prop, { configurable: true, enumerable: false,
      get() {
        if (slot.make) {
          const wanted = r.displayRasterScale ?? 1, held = slot.value;
          if (slot.pending) { slot.pending = false; slot.value = slot.make(wanted); }
          else if (r.gpuRaster && held && staleBackend(r, held, prop)) { slot.value = slot.make(wanted); stats.rebackend = (stats.rebackend ?? 0) + 1; }   // renderer switched (src/gpu-raster.js) or a GPU bitmap the page no longer holds: the same recording again
          else if (held && (held.scale ?? 1) < wanted) { const t0 = performance.now(); slot.value = slot.make(wanted); stats.refined = (stats.refined ?? 0) + 1; stats.refinedMs = (stats.refinedMs ?? 0) + (performance.now() - t0); }   // the settled screen: the same recording at full density
        }
        const value = slot.value ?? null; if (value && (value.scale ?? 1) < (r.displayRasterSettledScale ?? 1)) r.displayRasterReducedServed?.push(reducedId(value));   // below what the settled screen is drawn at: a refinement is owed
        return value;
      },
      set(value) { slot.make = null; slot.pending = false; slot.value = value; } });
  }
  const slot = state[prop];
  if (slot.pending) stats.superseded = (stats.superseded ?? 0) + 1; stats.deferred = (stats.deferred ?? 0) + 1;
  slot.make = make; slot.pending = true;
}
