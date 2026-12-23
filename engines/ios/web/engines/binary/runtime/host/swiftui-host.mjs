// Host functions of the open SwiftUI in the emulated process (the C symbols `swiftui_host_*` our SwiftUI
// dylib leaves undefined; the loader finds them here through flat lookup). Same contract as the wasm
// route's `swiftui_host` imports (ios-swiftui/web/text-metrics.mjs, image-assets.mjs) plus the
// lifecycle of OpenUserlandAppHost.swift: surface, next_event, present.
// Interface of a lab function: (process, cpu) => result, integer arguments in cpu.x[i], double arguments in
// cpu.getD(i) (separately numbered), { double } for a double result.
import { APKError } from '../engine/apk-error.js';
import { BLOCKED } from '../engine/cpu.js';
import { createHostServices, hostServiceImports } from './host-services.mjs';

const dec = new TextDecoder();
export const FRAMES_KEPT = 16;   // presented frames kept on the process (ctx.swiftuiFrames): the last ones
// SwiftUI's DynamicTypeSize.allCases, in order (as ios-swiftui/web/swiftui-runtime.mjs)
export const DYNAMIC_TYPE_SIZES = ['xSmall', 'small', 'medium', 'large', 'xLarge', 'xxLarge', 'xxxLarge', 'accessibility1', 'accessibility2', 'accessibility3', 'accessibility4', 'accessibility5'];

/**
 * options:
 *   textMetrics   { measure(spec, text), metrics(spec) } (default: the deterministic fake metrics of the wasm route's tests)
 *   images        { image(name, scale, dark) -> [w, h, scale, ...] | null, color(name, dark) -> [r, g, b, a] | null }
 *   surface       { width, height, scale, scheme: 'light'|'dark', safe: [top, leading, bottom, trailing] }
 *   eventBuffer   an array shared with another host (the lab UIKit's): whichever main loop asks takes the events from it
 *   events        () => event | null: the next event ({ kind: 'frame', timeMs } | { kind: 'pointer', ... } | { kind: 'openURL', url } |
 *                 { kind: 'scenePhase', phase } | { kind: 'quit' }, the others in swiftui_host_next_event below),
 *                 called each time the guest asks; default: one frame at t=0, then quit
 *   onFrame       (ops: string, timeMs, process) => boolean: true to stop the process after this frame
 *   onBinaryFrame (bytes: Uint8Array, timeMs, process) => boolean: given, the host says it reads the binary draw list
 *                 (swiftui_host_frame_formats answers 1; ../../../ios-swiftui/web/frame-codec.mjs) and the guest presents its
 *                 frames through swiftui_host_present_binary: the bytes are a copy the embedder owns (transferable)
 *   onScreen      ({ width, height, scale, safe }) => void: a 'screen' event (the screen resized while the app runs) was handed to the guest
 *   trace         (name, detail) => void
 */
export function swiftuiHost(process, ctx, libSystem, options = {}) {
  const metrics = options.textMetrics;
  const surface = { width: 402, height: 874, scale: 3, scheme: 'light', safe: [62, 0, 34, 0], ...options.surface };
  // Events reach the guest through one buffer. `options.events` (pull): called when the buffer is empty; an event, or null for
  // "nothing yet". `options.bindPost(post)` (push): the embedder gets `post(event)` to add events at any time (the lab-ui
  // Worker under launchSliced). With neither: one frame at t=0, then quit.
  const buffer = options.eventBuffer ?? [];   // eventBuffer: one array shared with the lab UIKit's host, so either main loop (App.main or UIApplicationMain) takes the same events
  const pull = typeof options.events === 'function' ? options.events : null;
  if (!pull && !options.bindPost) buffer.push({ kind: 'frame', timeMs: 0 }, { kind: 'quit' });
  options.bindPost?.(e => { buffer.push(e); });
  const hasTrace = typeof options.trace === 'function';
  const trace = hasTrace ? options.trace : null;
  const mem = process.memory;
  const str = (ptr, len) => {
    const n = Number(len);
    if (!n) return '';
    const u8 = mem.bytes(Number(ptr), n);
    if (n <= 96) {
      let s = '';
      for (let i = 0; i < n; i++) {
        const b = u8[i];
        if (b >= 0x80) {
          const buf = u8.buffer;
          return dec.decode(((typeof SharedArrayBuffer !== 'undefined' && buf instanceof SharedArrayBuffer) || buf.resizable === true) ? u8.slice() : u8);
        }
        s += String.fromCharCode(b);
      }
      return s;
    }
    const buf = u8.buffer;
    return dec.decode(((typeof SharedArrayBuffer !== 'undefined' && buf instanceof SharedArrayBuffer) || buf.resizable === true) ? u8.slice() : u8);
  };
  const out8 = (ptr, values) => { const p0 = Number(ptr); for (let i = 0; i < values.length; i++) mem.setFloat64(p0 + 8 * i, values[i]); };
  const lib = Object.create(null);
  lib._swiftui_host_measure_text = (p, c) => {
    const spec = str(c.x[0], c.x[1]), text = str(c.x[2], c.x[3]);
    const w = metrics.measure(spec, text); if (hasTrace) trace('measure_text', { spec, text, w });
    return { double: w };
  };
  lib._swiftui_host_font_metrics = (p, c) => {
    const spec = str(c.x[0], c.x[1]), m = metrics.metrics(spec);
    out8(c.x[2], [m.ascent, m.descent, m.leading, m.capHeight]); if (hasTrace) trace('font_metrics', { spec });
    return 0;
  };
  lib._swiftui_host_image_info = (p, c) => {
    const name = str(c.x[0], c.x[1]);
    // a rendition the embedder decodes asynchronously (a HEIF image: the browser's HEVC decoder) holds the calling thread until its pixels are ready
    const wait = options.images?.pending?.(name, c.getD(0), Number(c.x[2]) !== 0);
    if (wait) { const w = p.waitForEmbedder(c, wait, { what: `swiftui_host_image_info "${name}" (the browser decodes its HEIF image)` }); if (w === BLOCKED) return w; }
    const r = options.images?.image?.(name, c.getD(0), Number(c.x[2]) !== 0) ?? null;
    if (hasTrace) trace('image_info', { name, found: !!r });
    if (!r) return 0; out8(c.x[3], r); return 1;
  };
  lib._swiftui_host_color_info = (p, c) => {
    const name = str(c.x[0], c.x[1]), r = options.images?.color?.(name, Number(c.x[2]) !== 0) ?? null;
    if (hasTrace) trace('color_info', { name, found: !!r });
    if (!r) return 0; out8(c.x[3], r); return 1;
  };
  lib._swiftui_host_surface = (p, c) => {
    out8(c.x[0], [surface.width, surface.height, surface.scale, surface.scheme === 'dark' ? 1 : 0, ...surface.safe]);
    if (hasTrace) trace('surface', surface, p); ctx.swiftuiSurfaceAsked = true; return 0;
  };
  lib._swiftui_host_next_event = (p, c) => {
    // Waits for the embedder with the engine's one primitive (../macho/NOTES-FOR-BRINGUP.md): under launchSliced the call returns
    // to the embedder (BLOCKED) and is made again once it posted an event; under launch() the pull callback must answer.
    const nextUpdate = c.getD(0);
    // nowMs / virtualClock: the app's clock, as uikit-host.mjs passes them (a scripted embedder may hold an event until then)
    const ready = () => { if (!buffer.length && pull) { const x = pull({ nextUpdate, nowMs: typeof p.now === 'function' ? p.now() : performance.now(), virtualClock: !!p.clock }); if (x) buffer.push(x); } return buffer.length > 0; };
    const r = p.waitForEmbedder(c, ready, { what: 'swiftui_host_next_event' });
    if (r === BLOCKED) return r;
    const e = buffer.shift(); if (hasTrace) trace('next_event', e);
    if (!e || e.kind === 'quit') return -1n;
    // Under the virtual clock the guest's time reaches the scripted event's time before the event is delivered.
    if (typeof e.timeMs === 'number') p.clock?.advanceTo?.(e.timeMs);
    switch (e.kind) {
    case 'frame': out8(c.x[0], [e.timeMs]); return 0;
    case 'pointer': out8(c.x[0], [{ down: 0, move: 1, up: 2, cancel: 3 }[e.phase] ?? e.phase, e.x, e.y, e.timeMs]); return 1;
    case 'wheel': out8(c.x[0], [e.x, e.y, e.dx, e.dy, e.timeMs]); return 2;
    case 'environment':
      // the screen the app sees now (the lab's UIKit reads it through ctx.swiftuiSurface)
      if (e.scheme) surface.scheme = e.scheme; if (e.scale) surface.scale = e.scale;
      out8(c.x[0], [e.scheme === 'dark' ? 1 : 0, e.scale ?? surface.scale, e.dynamicTypeSize === undefined ? -1 : DYNAMIC_TYPE_SIZES.indexOf(e.dynamicTypeSize)]); return 3;
    case 'safeArea': out8(c.x[0], e.safe); return 4;
    case 'screen': {   // the screen resized while the app runs: { width, height, scale, safe: [top, leading, bottom, trailing], orientation? } (OpenUserlandAppHost.swift, event 13)
      // orientation: UIInterfaceOrientation's raw value or name, 0 when the embedder gives none (from the size); the lab's
      // UIKit takes the whole event (UIApplication.m UILabScreenResized: the scene's hosted views and controllers rotate)
      const orientation = typeof e.orientation === 'number' ? e.orientation : ({ portrait: 1, portraitUpsideDown: 2, landscapeRight: 3, landscapeLeft: 4 })[e.orientation] ?? 0;
      Object.assign(surface, { width: e.width ?? surface.width, height: e.height ?? surface.height, scale: e.scale ?? surface.scale, safe: e.safe ?? surface.safe, orientation });
      options.onScreen?.({ width: surface.width, height: surface.height, scale: surface.scale, safe: surface.safe, orientation });
      out8(c.x[0], [surface.width, surface.height, surface.scale, ...surface.safe, orientation]); return 13;
    }
    case 'wait': out8(c.x[0], [e.ms ?? 16]); return 6;   // idle the main thread for e.ms milliseconds (timers, Task.sleep, other queues run)
    case 'textInput': {   // { id, input: 'text'|'submit'|'blur' (or 0/1/2), text, selectionStart, selectionEnd } (UTF-16 offsets, as the DOM)
      const bytes = new TextEncoder().encode(e.text ?? ''); pendingText = bytes;
      const kind = typeof e.input === 'number' ? e.input : ({ text: 0, submit: 1, blur: 2 })[e.input ?? 'text'];
      const len = (e.text ?? '').length;
      out8(c.x[0], [e.id, kind, e.selectionStart ?? len, e.selectionEnd ?? len, bytes.length]); return 5;
    }
    case 'openURL': {   // { url }: a URL the scene is opened with (a deep link), to its onOpenURL actions
      const bytes = new TextEncoder().encode(String(e.url));
      pendingText = bytes;
      out8(c.x[0], [bytes.length]); return 7;
    }
    case 'scenePhase': {   // { phase: 'background' | 'inactive' | 'active' }: the page hidden or shown
      const code = { background: 0, inactive: 1, active: 2 }[e.phase];
      if (code === undefined) throw new APKError(`swiftui_host_next_event: unknown scene phase ${e.phase}`, { kind: 'host' });
      out8(c.x[0], [code]); return 8;
    }
    default: throw new APKError(`swiftui_host_next_event: unknown event kind ${e.kind}`, { kind: 'host' });
    }
  };
  let pendingText = new Uint8Array(0);
  lib._swiftui_host_text_input_copy = (p, c) => { const n = Math.min(Number(c.x[1]), pendingText.length); if (n) mem.copyIn(Number(c.x[0]), pendingText.subarray(0, n)); };
  // the frames kept on the process: the last FRAMES_KEPT (a long run drew thousands; keeping every op stream grew the Worker's heap by each frame's JSON),
  // ctx.swiftuiFrameCount counts them all
  const keepFrame = (ctx, f) => { const L = (ctx.swiftuiFrames ??= []); L.push(f); ctx.swiftuiFrameCount = (ctx.swiftuiFrameCount ?? 0) + 1; if (L.length > 2 * FRAMES_KEPT) L.splice(0, L.length - FRAMES_KEPT); };
  lib._swiftui_host_present = (p, c) => {
    const json = str(c.x[0], c.x[1]), t = c.getD(0);
    keepFrame(ctx, { timeMs: t, ops: json, steps: process.threads ? [...process.threads.threads.values()].reduce((s, th) => s + th.cpu.steps, 0) : 0, wallMs: performance.now() });
    if (hasTrace) trace('present', { timeMs: t, bytes: json.length });
    return options.onFrame?.(json, t, process) ? 1 : 0;
  };
  // The binary draw list (PERFORMANCE-STUDY.md §4.3): asked once by the guest (looked up with dlsym, so a guest of
  // another build presents text); offered only to an embedder that reads it (options.onBinaryFrame).
  lib._swiftui_host_frame_formats = () => (typeof options.onBinaryFrame === 'function' ? 1 | (options.frameCheck ? 2 : 0) : 0);   // bit 1 (options.frameCheck, a test hook): the guest also presents each frame's text from the same display list, first
  lib._swiftui_host_present_binary = (p, c) => {
    const n = Number(c.x[1]), t = c.getD(0), bytes = mem.bytes(Number(c.x[0]), n).slice();
    keepFrame(ctx, { timeMs: t, binary: true, bytes: n, steps: process.threads ? [...process.threads.threads.values()].reduce((s, th) => s + th.cpu.steps, 0) : 0, wallMs: performance.now() });
    if (hasTrace) trace('present', { timeMs: t, bytes: n, binary: true });
    if (typeof options.onBinaryFrame !== 'function') throw new APKError('swiftui_host_present_binary: this embedder did not offer the binary draw list (swiftui_host_frame_formats answered 0)', { kind: 'host' });
    return options.onBinaryFrame(bytes, t, process) ? 1 : 0;
  };
  // Host services (key-value store for AppStorage, open URL, text input, localized strings): the wasm route's
  // implementation (ios-swiftui/web/host-services.mjs) over guest memory. Its functions take wasm linear-memory
  // offsets; guest addresses are translated to offsets in the memory's buffer (checked, faulting by name).
  const services = options.services ?? createHostServices();
  const view = { get buffer() { return mem.u8.buffer; } };
  const svc = hostServiceImports(services, () => view);
  const at = (ptr, len) => mem.check(Number(ptr), Number(len), 'host service') + mem.u8.byteOffset;
  lib._swiftui_host_kv_get = (p, c) => svc.kv_get(at(c.x[0], c.x[1]), Number(c.x[1]), at(c.x[2], c.x[3]), Number(c.x[3])) ;
  lib._swiftui_host_kv_set = (p, c) => { svc.kv_set(at(c.x[0], c.x[1]), Number(c.x[1]), at(c.x[2], c.x[3]), Number(c.x[3])); };
  lib._swiftui_host_kv_remove = (p, c) => { svc.kv_remove(at(c.x[0], c.x[1]), Number(c.x[1])); };
  lib._swiftui_host_open_url = (p, c) => svc.open_url(at(c.x[0], c.x[1]), Number(c.x[1]));
  // (id x0, x d0, y d1, w d2, h d3, flags x1, text x2, length x3)
  lib._swiftui_host_text_input_focus = (p, c) => { svc.text_input_focus(Number(c.x[0]), c.getD(0), c.getD(1), c.getD(2), c.getD(3), Number(c.x[1]), at(c.x[2], c.x[3]), Number(c.x[3])); };
  lib._swiftui_host_text_input_blur = (p, c) => { svc.text_input_blur(Number(c.x[0])); };
  // (table x0, len x1, key x2, len x3, hasNumber x4, number d0, out x5, capacity x6)
  lib._swiftui_host_localized_string = (p, c) => svc.localized_string(at(c.x[0], c.x[1]), Number(c.x[1]), at(c.x[2], c.x[3]), Number(c.x[3]), Number(c.x[4]), c.getD(0), at(c.x[5], c.x[6]), Number(c.x[6]));
  ctx.swiftuiServices = services;
  ctx.swiftuiSurface = surface;
  process.swiftuiHostCtx = ctx;
  return { name: '/lab/swiftui-host', lookup(symbol) { return typeof lib[symbol] === 'function' ? process.hostEntry('swiftui-host ' + symbol, lib[symbol]) : null; } };
}

export const HOST_FUNCTIONS = ['_swiftui_host_measure_text', '_swiftui_host_font_metrics', '_swiftui_host_image_info', '_swiftui_host_color_info',
  '_swiftui_host_surface', '_swiftui_host_next_event', '_swiftui_host_present',
  '_swiftui_host_kv_get', '_swiftui_host_kv_set', '_swiftui_host_kv_remove', '_swiftui_host_open_url', '_swiftui_host_text_input_focus',
  '_swiftui_host_text_input_blur', '_swiftui_host_localized_string', '_swiftui_host_text_input_copy', '_swiftui_host_frame_formats', '_swiftui_host_present_binary'];
