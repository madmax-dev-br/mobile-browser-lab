// Experimental GPU replay of display rasters ("Rendering: GPU (experimental)" in Controles › Execução, player config `renderer: 'gpu'`).
//
// The CPU path (the default) is untouched: with renderer 'cpu' nothing in this module is created and the content rasters keep `{ transport: 'rgba' }`
// (src/skia-canvas-host.js, src/raster-cache.js). With renderer 'gpu' the Worker creates one WebGL context on an OffscreenCanvas with the pinned CanvasKit
// (vendor/canvaskit/0.42.0 is the full npm build: it includes Skia's Ganesh GL backend; there is no WebGPU/Graphite in it) and the content rasters ask for
// `{ transport: 'gpu' }`: the same recorded display list is replayed by the same replay code on a GL surface instead of a CPU surface, and the frame leaves
// the Worker as an ImageBitmap (`OffscreenCanvas.transferToImageBitmap()`, transferred to the page with no copy) that the page draws on the content layer.
//
// Fallback, never a broken screen: no OffscreenCanvas/WebGL in the Worker, a context that cannot be created, a replay or transfer that throws, or
// frames slower than SLOW_FRAME_MS for SLOW_FRAMES frames in a row switch the session to CPU (`fallback(reason)`), which is reported (Logcat warning, the
// Controles status line, vmHealth.renderer, the Resumo) and the failed raster is replayed on the CPU at once. Validation and parity always run on CPU.
// A lost context is not a fallback at once: as the WebGL spec intends, the controller creates a new context (a new engine on a new canvas) up to
// MAX_LOST_RECOVERIES times per session, each recorded in the trace with what was lost and why; the raster that met the loss is replayed on the CPU. Only a loss
// past that, or a new context that cannot be created, switches the session to CPU. The context is counted in src/webgl-contexts.js (the browser keeps at most
// 4 WebGL contexts per Worker and drops the oldest): that is what names the cause of a loss when an OpenGL ES context of the app pushed it out.
//
// View Drawable layers (background/foreground, the layers XML screens spend their raster time on) are replayed on the GPU as well. In the Worker (`runtime.layerPixels`) on a second
// WebGL context with one shared, grow-only drawing buffer and leave as ImageBitmaps the page crops onto a canvas (`{ transport: 'gpu-bitmap' }`: no read-back, no PNG; docs/INTERACTION-PERFORMANCE.md
// section 32); a layer over SHARED_MAX is read back as raw RGBA (`gpu-rgba`). Without a page (Node, the servers) they are read back and encoded as the PNG of before (`gpu-png`).
// What stays on the CPU even with GPU selected: Bitmap pixel reads (Bitmap.getPixel/compress, typed surfaces) and the other PNG rasters (shadows, nine-patches, text).
import { trackWebGLContext, releaseWebGLContext, freeWebGLContexts, liveWebGLContexts, lossCause, WORKER_WEBGL_CONTEXTS } from './webgl-contexts.js?v=c69b9d5d6e0e';
export const RENDERERS = Object.freeze(['cpu', 'gpu']);
export const DEFAULT_RENDERER = 'cpu';   // what a caller that names no renderer gets (the Worker, Node, the servers): nothing of the GPU path is created
/** The renderer of the device settings (the lab page and the player) when none was chosen: the GPU replay, which falls back to CPU by itself where WebGL is not available in the Worker. */
export const DEFAULT_SETTING_RENDERER = 'gpu';
export const sanitizeRendererSetting = value => (value === 'cpu' || value === 'gpu' ? value : DEFAULT_SETTING_RENDERER);
export const sanitizeRenderer = value => (value === 'gpu' ? 'gpu' : DEFAULT_RENDERER);
/** The shared layer buffer: at least SHARED_MIN square, grown to the largest layer asked for, at most SHARED_MAX (a larger layer is read back as pixels). */
export const SHARED_MIN = 256, SHARED_MAX = 512;
export const SLOW_FRAME_MS = 250, SLOW_FRAMES = 3, MAX_LOST_RECOVERIES = 2;

/** A GPU raster failure that must switch the session to CPU (as opposed to a replay error the CPU path raises as well). */
export class GpuRasterError extends Error {
  constructor(reason, cause = null, { lost = false } = {}) { super(reason); this.name = 'GpuRasterError'; this.reason = reason; this.lost = lost; if (cause) this.cause = cause; }
}
/** The reason of a lost context, in the words the UI and the trace show. */
export const lostReason = cause => `WebGL context lost (${cause || 'the browser gave no cause: a GPU process reset, a driver error or GPU memory pressure'})`;

/**
 * The WebGL engine: one OffscreenCanvas + WebGL context + Skia GrDirectContext for the whole session. `begin(w, h)` sizes the canvas and returns a Skia
 * surface on its drawing buffer; `finish(surface)` flushes and transfers the drawing buffer as an ImageBitmap. Throws GpuRasterError with a reason the UI shows.
 * `createCanvas` is injectable (tests); the default needs a real OffscreenCanvas with WebGL (a browser Worker).
 */
export function createWebGLRasterEngine(CK, { createCanvas = null, resourceCacheLimitBytes = 16 * 1024 * 1024 } = {}) {
  if (freeWebGLContexts() === 0) throw new GpuRasterError(`no WebGL context left: the browser keeps at most ${WORKER_WEBGL_CONTEXTS} per Worker and the lab holds ${liveWebGLContexts().map(c => c.label).join(', ')}`);
  if (!CK || typeof CK.GetWebGLContext !== 'function' || typeof CK.MakeWebGLContext !== 'function' || typeof CK.MakeOnScreenGLSurface !== 'function' || typeof CK.MakeRenderTarget !== 'function') throw new GpuRasterError('this CanvasKit version has no WebGL backend');
  if (!createCanvas && typeof OffscreenCanvas === 'undefined') throw new GpuRasterError('OffscreenCanvas unavailable in the Worker');
  let canvas;
  try { canvas = createCanvas ? createCanvas(1, 1) : new OffscreenCanvas(1, 1); } catch (error) { throw new GpuRasterError('OffscreenCanvas unavailable in the Worker', error); }
  if (!canvas || typeof canvas.transferToImageBitmap !== 'function') throw new GpuRasterError('OffscreenCanvas without transferToImageBitmap');
  // No preventDefault on the loss: the controller recovers with a new context, so the browser must not restore this one (a restored context would hold a slot).
  let lost = false, lostMessage = '', tracked = null, disposed = false;
  canvas.addEventListener?.('webglcontextlost', event => { lost = true; lostMessage = String(event?.statusMessage ?? '').slice(0, 160); });
  canvas.addEventListener?.('webglcontextrestored', () => { if (disposed) { try { canvas.getContext?.('webgl2')?.getExtension?.('WEBGL_lose_context')?.loseContext(); } catch { /* gone */ } } });
  let handle;
  try { handle = CK.GetWebGLContext(canvas, { antialias: 0, depth: 0, stencil: 8, alpha: 1, premultipliedAlpha: 1, preserveDrawingBuffer: 0 }); } catch (error) { throw new GpuRasterError('WebGL unavailable in the Worker', error); }
  if (!handle || handle < 0) throw new GpuRasterError('WebGL unavailable in the Worker (the context was not created)');
  // The GL context CanvasKit created on the canvas (getContext of the same type returns it); used for the renderer name, the lost check and its release.
  let gl = null; try { gl = canvas.getContext?.('webgl2') ?? null; } catch { gl = null; } if (!gl) { try { gl = canvas.getContext?.('webgl') ?? null; } catch { gl = null; } }
  tracked = trackWebGLContext('gpu-raster', 'the GPU raster (Skia)', gl);
  const gr = CK.MakeWebGLContext(handle); if (!gr) { releaseWebGLContext(tracked); throw new GpuRasterError('Skia did not create the GPU context (GrDirectContext)'); }
  try { gr.setResourceCacheLimitBytes?.(resourceCacheLimitBytes); } catch { /* unsupported */ }
  const info = { api: gl && typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext ? 'WebGL2' : 'WebGL', renderer: null };
  try { const ext = gl?.getExtension?.('WEBGL_debug_renderer_info'); if (ext) info.renderer = String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) ?? '').slice(0, 160) || null; } catch { /* not exposed */ }
  let width = 0, height = 0, frames = 0, screen = null, screenBase = 1, screenClean = false;
  /** What was lost and why: the GPU raster's WebGL context, pushed out by a newer one (src/webgl-contexts.js) or dropped by the browser (its status message, if any). */
  const lostError = () => new GpuRasterError(lostReason(lossCause(tracked) ?? (lostMessage ? `the browser said: ${lostMessage}` : null)), null, { lost: true });
  /** The canvas state of a fresh surface: identity matrix, the whole surface as the clip. */
  const pristine = (drawing, w, h) => {
    const m = drawing.getTotalMatrix(), clip = drawing.getDeviceClipBounds();
    return m[0] === 1 && m[1] === 0 && m[2] === 0 && m[3] === 0 && m[4] === 1 && m[5] === 0 && m[6] === 0 && m[7] === 0 && m[8] === 1 && clip[0] === 0 && clip[1] === 0 && clip[2] === w && clip[3] === h;
  };
  const dropScreen = () => { if (screen !== null) { try { screen.delete(); } catch { /* lost context */ } screen = null; } };
  return {
    kind: 'webgl', info,
    isLost() { try { return lost || !!gl?.isContextLost?.(); } catch { return true; } },
    /** `offscreen`: a GPU render target (a texture Skia recycles through its resource cache) for a raster read back on the Worker (Drawable layer PNGs), so those
     *  never resize the canvas whose drawing buffer the content frames are transferred from. */
    begin(w, h, offscreen = false) {
      if (disposed) throw new GpuRasterError('the GPU context was disposed');
      if (this.isLost()) throw lostError();
      if (offscreen === 'shared') {   // the layer context: one drawing buffer that only grows (a layer is drawn in its top-left corner and the page crops the frame): no resize, no new Skia surface per layer
        if (w > SHARED_MAX || h > SHARED_MAX) throw new GpuRasterError(`a layer of ${w}×${h} does not fit the shared layer buffer`);
        const nw = Math.max(width, w, SHARED_MIN), nh = Math.max(height, h, SHARED_MIN);
        if (nw !== width || nh !== height) { canvas.width = nw; canvas.height = nh; width = nw; height = nh; dropScreen(); }
        w = width; h = height;
      } else if (offscreen) { const target = CK.MakeRenderTarget(gr, w, h); if (!target) throw new GpuRasterError(`Skia did not create the GPU texture (${w}×${h})`); return target; }
      if (w !== width || h !== height) { canvas.width = w; canvas.height = h; width = w; height = h; dropScreen(); }
      // One Skia surface on the drawing buffer (a wrapper of the default framebuffer) while the size stays: making it again every frame queried the GL state
      // (getParameter, synchronous) each time. The replay draws inside a save of its own, so restoring to the base count gives the next frame the fresh surface's
      // identity matrix and open clip; transferToImageBitmap swaps the buffer under the same framebuffer, and every replay clears it first.
      if (screen !== null) {   // a replay that restored past its own saves changed the base state: that surface is not reused
        const drawing = screen.getCanvas();
        if (!screenClean) {
          drawing.restoreToCount(screenBase);
          if (!pristine(drawing, w, h)) dropScreen();
        }
        screenClean = false;
      }
      if (screen === null) {
        screen = CK.MakeOnScreenGLSurface(gr, w, h, CK.ColorSpace.SRGB);
        if (!screen) throw new GpuRasterError(`Skia did not create the GPU surface (${w}×${h})`);
        screenBase = screen.getCanvas().getSaveCount();
      }
      screen.getCanvas().save();
      return screen;
    },
    get bufferWidth() { return width; }, get bufferHeight() { return height; },
    release(target) {
      if (target === screen) {
        try {
          const drawing = target.getCanvas();
          const count = drawing.getSaveCount();
          drawing.restoreToCount(screenBase);
          screenClean = count >= screenBase + 1;
        } catch { screenClean = false; /* lost context */ }
        return;
      }
      try { target?.delete(); } catch { /* lost context */ }
    },
    finish(target) {
      target.flush();
      let bitmap;
      try { bitmap = canvas.transferToImageBitmap(); } catch (error) { throw new GpuRasterError('the transfer of the GPU frame failed', error); }
      if (!bitmap || bitmap.width !== width || bitmap.height !== height) { try { bitmap?.close?.(); } catch { /* closing */ } throw new GpuRasterError('the transfer of the GPU frame returned an invalid bitmap'); }
      if (this.isLost()) { try { bitmap.close?.(); } catch { /* closing */ } throw lostError(); }
      frames++; return bitmap;
    },
    /** GPU memory this engine holds: the drawing buffer plus Skia's resource cache (textures, programs). */
    memory() { let cache = null; try { cache = typeof gr._getResourceCacheUsageBytes === 'function' ? gr._getResourceCacheUsageBytes() : null; } catch { cache = null; } return { drawingBufferBytes: width * height * 4, skiaCacheBytes: Number.isFinite(cache) ? cache : null, frames }; },
    /** Purges unlocked GPU textures/buffers from Skia's Ganesh resource cache while preserving active limit. */
    trim() { if (disposed || lost) return; try { gr.setResourceCacheLimitBytes?.(0); gr.setResourceCacheLimitBytes?.(resourceCacheLimitBytes); } catch { /* lost context */ } },
    /** Pre-compiles Skia Ganesh's common GLSL shader programs (rect, rrect, drrect, blur shadow, stroke, gradients, image+clip+tint, text, RuntimeEffect) on this GrDirectContext off the first-frame path. */
    prewarm(typeface = null, { layer = false } = {}) {
      if (disposed || lost) return;
      let target = null, paint = null, font = null, img = null, path = null, cf = null, mf = null, blurMf = null, shader = null, shader3 = null, radial = null, rtEffect = null, rtShader = null, layerPaint = null;
      try {
        target = this.begin(16, 16);
        const c = target.getCanvas();
        c.clear(CK.TRANSPARENT);
        paint = new CK.Paint();
        paint.setAntiAlias(true);
        paint.setColor(CK.Color(0, 0, 0, 1));
        paint.setStyle(CK.PaintStyle.Fill);
        c.drawRect4f(0, 0, 8, 8, paint);
        const rr = CK.RRectXY(CK.LTRBRect(1, 1, 14, 14), 3, 3);
        const innerRr = CK.RRectXY(CK.LTRBRect(3, 3, 12, 12), 2, 2);
        c.drawRRect(rr, paint);
        if (typeof c.drawDRRect === 'function') c.drawDRRect(rr, innerRr, paint);
        c.drawCircle(8, 8, 4, paint);
        c.save();
        c.clipRRect(rr, CK.ClipOp.Intersect, true);
        c.drawRect4f(0, 0, 16, 16, paint);
        c.restore();
        if (typeof CK.PathBuilder === 'function') {
          const pb = new CK.PathBuilder();
          pb.moveTo(1, 1); pb.lineTo(14, 2); pb.lineTo(7, 14); pb.close();
          path = pb.detachAndDelete();
          c.drawPath(path, paint);
        }
        // Elevation shadow / blur mask filter (Material cards & sheets)
        if (typeof CK.MaskFilter?.MakeBlur === 'function' && CK.BlurStyle?.Normal !== undefined) {
          blurMf = CK.MaskFilter.MakeBlur(CK.BlurStyle.Normal, 3, true);
          if (blurMf) {
            paint.setMaskFilter(blurMf);
            c.drawRRect(rr, paint);
            paint.setMaskFilter(null);
          }
        }
        paint.setStyle(CK.PaintStyle.Stroke);
        paint.setStrokeWidth(1);
        c.drawRRect(rr, paint);
        if (typeof c.drawLine === 'function') c.drawLine(1, 8, 15, 8, paint);
        if (path) c.drawPath(path, paint);
        paint.setStyle(CK.PaintStyle.Fill);
        if (typeof CK.Shader?.MakeLinearGradient === 'function') {
          shader = CK.Shader.MakeLinearGradient([0, 0], [16, 16], [CK.Color4f(0, 0, 0, 1), CK.Color4f(1, 1, 1, 1)], null, CK.TileMode.Clamp);
          if (shader) { paint.setShader(shader); c.drawRect4f(0, 0, 16, 16, paint); paint.setShader(null); }
          shader3 = CK.Shader.MakeLinearGradient([0, 0], [16, 16], [CK.Color4f(0, 0, 0, 1), CK.Color4f(0.5, 0.5, 0.5, 1), CK.Color4f(1, 1, 1, 1)], [0, 0.5, 1], CK.TileMode.Clamp);
          if (shader3) { paint.setShader(shader3); c.drawRRect(rr, paint); paint.setShader(null); }
        }
        if (typeof CK.Shader?.MakeRadialGradient === 'function') {
          radial = CK.Shader.MakeRadialGradient([8, 8], 8, [CK.Color4f(0, 0, 0, 1), CK.Color4f(0, 0, 0, 0)], null, CK.TileMode.Clamp);
          if (radial) { paint.setShader(radial); c.drawCircle(8, 8, 6, paint); paint.setShader(null); }
        }
        if (typeof CK.ColorFilter?.MakeBlend === 'function') {
          cf = CK.ColorFilter.MakeBlend(CK.Color(0, 0, 0, 1), CK.BlendMode.SrcIn);
        }
        layerPaint = new CK.Paint();
        layerPaint.setAlphaf(0.5);
        if (cf) layerPaint.setColorFilter(cf);
        c.saveLayer(layerPaint);
        c.drawRect4f(2, 2, 10, 10, paint);
        c.restore();
        // Material ripple RuntimeEffect pipeline warm-up (avoids first-tap SkSL+GLSL stall)
        if (typeof CK.RuntimeEffect?.Make === 'function') {
          rtEffect = CK.RuntimeEffect.Make('uniform float u; half4 main(float2 p){ return half4(u, 0.0, 0.0, 0.25); }');
          if (rtEffect && typeof rtEffect.makeShader === 'function') {
            rtShader = rtEffect.makeShader([0.5]);
            if (rtShader) { paint.setShader(rtShader); c.drawRRect(rr, paint); paint.setShader(null); }
          }
        }
        if (typeface && !layer) {
          font = new CK.Font(typeface, 12);
          c.drawText('H', 1, 12, paint, font);
          paint.setAlphaf(0.6);
          c.drawText('a', 6, 12, paint, font);
          paint.setAlphaf(1);
          c.save();
          c.clipRRect(rr, CK.ClipOp.Intersect, true);
          c.drawText('g', 2, 12, paint, font);
          c.restore();
        }
        img = CK.MakeImage({ width: 2, height: 2, colorType: CK.ColorType.RGBA_8888, alphaType: CK.AlphaType.Opaque, colorSpace: CK.ColorSpace.SRGB }, new Uint8Array(16), 8);
        if (img) {
          c.drawImage(img, 0, 0, paint);
          c.drawImageOptions(img, 0, 0, CK.FilterMode.Linear, CK.MipmapMode.None, paint);
          c.drawImageRect(img, CK.LTRBRect(0, 0, 2, 2), CK.LTRBRect(0, 0, 8, 8), paint);
          c.drawImageRectOptions(img, CK.LTRBRect(0, 0, 2, 2), CK.LTRBRect(0, 0, 8, 8), CK.FilterMode.Linear, CK.MipmapMode.None, paint);
          // Rounded image card / avatar (clipRRect + drawImageRectOptions)
          c.save();
          c.clipRRect(rr, CK.ClipOp.Intersect, true);
          c.drawImageRectOptions(img, CK.LTRBRect(0, 0, 2, 2), CK.LTRBRect(1, 1, 14, 14), CK.FilterMode.Linear, CK.MipmapMode.None, paint);
          c.restore();
          // Tinted icon (SrcIn ColorFilter + image) and semi-transparent image
          if (cf) { paint.setColorFilter(cf); c.drawImageRectOptions(img, CK.LTRBRect(0, 0, 2, 2), CK.LTRBRect(0, 0, 8, 8), CK.FilterMode.Linear, CK.MipmapMode.None, paint); paint.setColorFilter(null); }
          paint.setAlphaf(0.5);
          c.drawImageRectOptions(img, CK.LTRBRect(0, 0, 2, 2), CK.LTRBRect(0, 0, 8, 8), CK.FilterMode.Linear, CK.MipmapMode.None, paint);
          paint.setAlphaf(1);
          if (typeof CK.ColorFilter?.MakeMatrix === 'function') {
            mf = CK.ColorFilter.MakeMatrix([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0]);
            if (mf) { paint.setColorFilter(mf); c.drawImage(img, 0, 0, paint); paint.setColorFilter(null); }
          }
        }
        target.flush();
      } catch { /* best-effort shader warm-up */ }
      finally {
        try { img?.delete(); } catch {}
        try { font?.delete(); } catch {}
        try { layerPaint?.delete(); } catch {}
        try { rtShader?.delete(); } catch {}
        try { rtEffect?.delete(); } catch {}
        try { radial?.delete(); } catch {}
        try { shader3?.delete(); } catch {}
        try { blurMf?.delete(); } catch {}
        try { mf?.delete(); } catch {}
        try { cf?.delete(); } catch {}
        try { shader?.delete(); } catch {}
        try { path?.delete(); } catch {}
        try { paint?.delete(); } catch {}
        if (target) this.release(target);
        dropScreen(); width = 0; height = 0;
      }
    },
    dispose() {
      if (disposed) return; disposed = true;
      dropScreen();
      try { if (!lost) gr.releaseResourcesAndAbandonContext?.(); } catch { /* lost context */ }
      try { gr.delete(); } catch { /* lost context */ }
      releaseWebGLContext(tracked);   // loseContext: the slot is free at once (src/webgl-contexts.js)
    },
  };
}

/**
 * The session's renderer: what the user asked (`requested`), what is in use (`active`), the fallback reason. One per Worker runtime (runtime.gpuRaster).
 * `select(mode)` is the live switch: it creates or disposes the engine and drops the other backend's cached rasters (the cache key carries the transport,
 * so a stale entry is never served anyway; dropping them frees the memory). `onFallback(reason)` reports a switch to CPU.
 */
export class GpuRasterController {
  constructor({ CanvasKit, createEngine = (CK, opts) => createWebGLRasterEngine(CK, opts), onFallback = null, onRecover = null, slowFrameMs = SLOW_FRAME_MS, slowFrames = SLOW_FRAMES, layerBitmaps = true } = {}) {
    this.CanvasKit = CanvasKit; this.createEngine = createEngine; this.onFallback = onFallback; this.onRecover = onRecover; this.slowFrameMs = slowFrameMs; this.slowFrames = slowFrames;
    this.requested = 'cpu'; this.active = 'cpu'; this.reason = null; this.engine = null; this.slowRun = 0; this.layers = null; this.layerBitmaps = layerBitmaps;
    this.stats = { frames: 0, ms: 0, maxMs: 0, fallbacks: 0, switches: 0, recoveries: 0 }; this.lastLoss = null;
  }
  /** The content-raster options the replay asks for (src/compose-canvas-host.js reads runtime.contentRasterOptions at every replay). */
  get rasterOptions() { return this.active === 'gpu' ? { transport: 'gpu' } : { transport: 'rgba' }; }
  /** View Drawable layers (src/drawable-view-host.js runtime.layerRasterOptions). With a page behind the Worker (`runtime.layerPixels`, set by src/apk-worker.js) a layer reaches the page as raw
   *  RGBA8 pixels it puts on a canvas, from the CPU replay (`rgba`) or from the GPU replay read back (`gpu-rgba`): no PNG encode, no base64, no Blob. Without it (Node, the servers, the tests)
   *  the layer is the PNG raster of before: replayed on the GPU and read back as a PNG (`gpu-png`), or undefined = the CPU path's PNG. */
  layerOptionsFor(runtime) { const pixels = runtime?.layerPixels === true; return this.active === 'gpu' ? { transport: pixels ? (this.layerBitmaps ? 'gpu-bitmap' : 'gpu-rgba') : 'gpu-png' } : pixels ? { transport: 'rgba' } : undefined; }
  /** The second WebGL context the View layers are drawn on and transferred from as ImageBitmaps (the content canvas is never resized for them, and no read-back stalls the Worker); null when it cannot be made (the layers are then read back on the main context). */
  layerEngine() {
    if (this.active !== 'gpu') return null;
    if (this.layers) return this.layers;
    if (!this.layerBitmaps) return null;
    try { this.layers = this.createEngine(this.CanvasKit, { resourceCacheLimitBytes: 8 * 1024 * 1024 }); } catch { this.layerBitmaps = false; this.layers = null; }
    return this.layers;
  }
  get layerOptions() { return this.layerOptionsFor(null); }
  apply(runtime) { runtime.contentRasterOptions = this.rasterOptions; runtime.layerRasterOptions = this.layerOptionsFor(runtime); }
  select(mode, runtime = null) {
    const wanted = sanitizeRenderer(mode), before = this.active;
    this.requested = wanted; this.stats.switches++;
    if (wanted === 'cpu') { this.dispose(); this.active = 'cpu'; this.reason = null; }
    else if (this.active !== 'gpu') {
      this.reason = null; this.slowRun = 0; this.stats.recoveries = 0;   // the user's explicit choice: a new session of the GPU path
      try { this.engine = this.createEngine(this.CanvasKit, { resourceCacheLimitBytes: 16 * 1024 * 1024 }); this.active = 'gpu'; }
      catch (error) { this.engine = null; this.active = 'cpu'; this.reason = error instanceof GpuRasterError ? error.reason : `failed to start the GPU: ${String(error?.message ?? error).slice(0, 160)}`; this.stats.fallbacks++; this.onFallback?.(this.reason); }
    }
    if (runtime) { this.apply(runtime); if (before !== this.active) dropBackendRasters(runtime, before); }
    return this.status();
  }
  /** Switch the session to CPU for good (until the user selects GPU again): the engine is released and the reason is kept for the UI and the report. */
  fallback(reason, runtime = null) {
    if (this.active !== 'gpu') return;
    this.active = 'cpu'; this.reason = String(reason || 'unknown error').slice(0, 240); this.stats.fallbacks++; this.dispose();
    if (runtime) { this.apply(runtime); dropBackendRasters(runtime, 'gpu'); }
    this.onFallback?.(this.reason);
  }
  /** A GPU raster failed with `error`: a lost context is recovered with a new one (up to MAX_LOST_RECOVERIES per session, `onRecover(text)` says what was lost, why and
   *  that a new context took over); anything else, a loss past the limit or a new context that cannot be created, is a fallback to CPU. Returns true when the GPU stays. */
  failed(error, runtime = null) {
    if (this.active !== 'gpu') return false;
    const reason = error instanceof GpuRasterError ? error.reason : String(error?.message ?? error);
    if (error instanceof GpuRasterError && error.lost) {
      this.lastLoss = reason;
      if (this.stats.recoveries < MAX_LOST_RECOVERIES) {
        this.dispose();
        try {
          this.engine = this.createEngine(this.CanvasKit); this.stats.recoveries++; this.slowRun = 0;
          this.onRecover?.(`${reason}; a new WebGL context took over (recovery ${this.stats.recoveries} of ${MAX_LOST_RECOVERIES})`);
          return true;
        } catch (cause) {
          this.engine = null;
          this.fallback(`${reason}; a new WebGL context could not be created: ${cause instanceof GpuRasterError ? cause.reason : String(cause?.message ?? cause).slice(0, 160)}`, runtime); return false;
        }
      }
      this.fallback(`${reason}; ${MAX_LOST_RECOVERIES} new contexts were lost already`, runtime); return false;
    }
    this.fallback(reason, runtime); return false;
  }
  /** One GPU frame took `ms` (replay + flush + transfer): SLOW_FRAMES frames in a row slower than SLOW_FRAME_MS mean the GPU path is worse than the CPU. */
  noteFrame(ms, runtime = null) {
    this.stats.frames++; this.stats.ms += ms; if (ms > this.stats.maxMs) this.stats.maxMs = ms;
    if (ms > this.slowFrameMs) { if (++this.slowRun >= this.slowFrames) this.fallback(`${this.slowFrames} consecutive frames above ${this.slowFrameMs} ms on the GPU`, runtime); }
    else this.slowRun = 0;
  }
  trim() { try { this.engine?.trim?.(); } catch { /* lost context */ } try { this.layers?.trim?.(); } catch { /* lost context */ } }
  dispose() { const engine = this.engine, layers = this.layers; this.engine = null; this.layers = null; try { engine?.dispose(); } catch { /* lost context */ } try { layers?.dispose(); } catch { /* lost context */ } }
  status() {
    const memory = this.engine?.memory?.() ?? null;
    return { requested: this.requested, active: this.active, reason: this.reason, api: this.active === 'gpu' ? this.engine?.info?.api ?? null : null, gpuRenderer: this.engine?.info?.renderer ?? null,
      frames: this.stats.frames, gpuMs: Math.round(this.stats.ms), maxMs: Math.round(this.stats.maxMs), fallbacks: this.stats.fallbacks, recoveries: this.stats.recoveries, lastLoss: this.lastLoss, memory };
  }
}

/** Drops the cached rasters of one backend (raster cache entries whose key carries its transport). */
export function dropBackendRasters(runtime, backend) {
  const cache = runtime.rasterCache; if (!cache) return 0;
  // GPU entries carry "transport":"gpu", "gpu-png" or "gpu-rgba"; CPU content (and CPU layer pixel) entries "rgba". CPU Drawable-layer PNG entries (no transport) are left: they are the CPU path's own cache.
  const markers = backend === 'gpu' ? ['"transport":"gpu"', '"transport":"gpu-png"', '"transport":"gpu-rgba"', '"transport":"gpu-bitmap"'] : ['"transport":"rgba"']; let dropped = 0;
  for (const [key, entry] of cache) {
    const prefixEnd = key.indexOf(']'); if (prefixEnd < 0) continue; const prefix = key.slice(0, prefixEnd);
    if (!markers.some(marker => prefix.includes(marker))) continue;
    cache.delete(key); runtime.rasterCacheBytes = (runtime.rasterCacheBytes ?? 0) - entry.size; dropped++;
  }
  return dropped;
}

/** A GPU raster still usable by its holder: its ImageBitmap was not transferred yet, or the page already holds it (the Worker's sender knows). */
export const bitmapRasterUsable = (runtime, value) => value?.kind === 'bitmap-raster' && ((value.bitmap?.width ?? 0) > 0 || !!runtime.displayRasterHeld?.(value.rasterId));
