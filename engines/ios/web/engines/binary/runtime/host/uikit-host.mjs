// Host functions of the lab's UIKit (the C symbols `uikit_host_*` UIKit.framework leaves undefined; the loader binds
// them by flat lookup, as SwiftUI's swiftui_host_*). Same providers as ../../abi/host-additions/swiftui-host.mjs, so a
// SwiftUI app hosting UIKit views measures and paints text and images the same way on both sides.
// Interface of a lab function: (process, cpu) => result, integer arguments in cpu.x[i], doubles in cpu.getD(i).
//
// options:
//   textMetrics  { measure(spec, text), metrics(spec) }   (default: the deterministic fake metrics of the wasm route's tests)
//   surface      { width, height, scale, scheme, safe, orientation }   (default 402 x 874 @3x light, portrait: the lab's device screen;
//                orientation a UIInterfaceOrientation name or raw value, absent: from the size)
//   images       { image(name, scale, dark) -> [id, pw, ph, scale, template, ...] | null, color(name, dark) -> [r, g, b, a] | null,
//                  pending(name, scale, dark) -> null | () => ready (a rendition decoded asynchronously: the lookup waits for the embedder) }
//   wake         () => void: wakes a guest thread waiting for the embedder (a HEIF image of another bundle's catalog decoded)
//   openURL      (url) => boolean: the embedder opens (or refuses) a URL the app asked UIApplication to open; default: refused
//   onBinaryFrame (bytes: Uint8Array, timeMs, process) => stop: given, uikit_host_frame_formats answers 1 and frames come as the
//                binary draw list through uikit_host_present_binary (else text through onFrame)
//   onScreen     ({ width, height, scale, safe, orientation }) => void: a 'screen' event (the screen resized while the app runs) was handed to UIKit
//   onEvent      (kind, detail) => void: every reported event (pasteboard writes, haptics, symbol placeholders, unsupported
//                APIs, layout reports); they are also kept in ctx.uikitEvents
import { fakeTextMetrics } from '../../../source-dev/host/text-metrics.mjs';
import { BLOCKED } from '../engine/cpu.js';
import { symbolGlyph } from './symbol-glyph.mjs';

const dec = new TextDecoder();
// The compiled asset catalog reader for the catalogs of bundles other than the main one (an embedded framework's
// Assets.car, read by UIKit from the app's files and handed over once): options.createCarAssets, else the abi front's
// assets-car.mjs, found next to this file (the page's runtime/host copy) or in the repository's layout.
let createCarAssetsShared = null;
for (const rel of ['./assets-car.mjs']) {
  try { ({ createCarAssets: createCarAssetsShared } = await import(new URL(rel, import.meta.url).href)); break; } catch {}
}

export function uikitHost(process, ctx, options = {}) {
  const metrics = options.textMetrics ?? fakeTextMetrics;
  const surface = () => ({ width: 402, height: 874, scale: 3, scheme: 'light', safe: [62, 0, 34, 0], ...(typeof options.surface === 'function' ? options.surface() : options.surface) });
  const mem = () => process.memory;
  const str = (ptr, len) => dec.decode(mem().bytes(Number(ptr), Number(len)).slice());
  const out8 = (ptr, values) => values.forEach((v, i) => mem().setFloat64(Number(ptr) + 8 * i, v));
  const events = (ctx.uikitEvents ??= []);
  const report = (kind, detail) => { events.push({ kind, detail }); options.onEvent?.(kind, detail); };
  const lib = Object.create(null);
  // the interface orientation (UIInterfaceOrientation raw value, or its name), 0 when the embedder gives none (UIKit takes
  // portrait for a screen taller than wide, landscape right otherwise)
  const ORIENT = { portrait: 1, portraitUpsideDown: 2, landscapeRight: 3, landscapeLeft: 4 };
  const orientationOf = (o) => (typeof o === 'number' ? o : ORIENT[o] ?? 0);
  lib._uikit_host_screen = (p, c) => { const s = surface(); out8(c.x[0], [s.width, s.height, s.scale, s.scheme === 'dark' ? 1 : 0, ...s.safe, orientationOf(s.orientation)]); return 0; };
  lib._uikit_host_measure_text = (p, c) => ({ double: metrics.measure(str(c.x[0], c.x[1]), str(c.x[2], c.x[3])) });
  lib._uikit_host_font_metrics = (p, c) => { const m = metrics.metrics(str(c.x[0], c.x[1])); out8(c.x[2], [m.ascent, m.descent, m.leading, m.capHeight]); return 0; };
  lib._uikit_host_event = (p, c) => {
    const kind = str(c.x[0], c.x[1]); let detail; try { detail = JSON.parse(str(c.x[2], c.x[3])); } catch { detail = str(c.x[2], c.x[3]); }
    report(kind, detail); return 0;
  };
  lib._uikit_host_open_url = (p, c) => {
    const url = str(c.x[0], c.x[1]); const ok = !!options.openURL?.(url);
    report('openURL', { url, opened: ok }); return ok ? 1 : 0;
  };
  // a rendition the embedder decodes asynchronously (a HEIF image: the browser's HEVC decoder): the calling thread waits for
  // the embedder until its pixels are ready (images.pending), then the lookup is answered as for any other image
  const waitDecoded = (p, c, assets, name, scale, dark, what) => {
    const wait = assets?.pending?.(name, scale, dark);
    return wait ? p.waitForEmbedder(c, wait, { what: `${what} "${name}" (the browser decodes its HEIF image)` }) : 0;
  };
  lib._uikit_host_image_info = (p, c) => {
    if (waitDecoded(p, c, options.images, str(c.x[0], c.x[1]), c.getD(0), Number(c.x[2]) !== 0, 'uikit_host_image_info') === BLOCKED) return BLOCKED;
    const r = options.images?.image?.(str(c.x[0], c.x[1]), c.getD(0), Number(c.x[2]) !== 0) ?? null;
    if (!r) return 0; out8(c.x[3], r); return 1;
  };
  lib._uikit_host_color_info = (p, c) => {
    const r = options.images?.color?.(str(c.x[0], c.x[1]), Number(c.x[2]) !== 0) ?? null;
    if (!r) return 0; out8(c.x[3], r); return 1;
  };
  // A pure-UIKit app's main loop (UIApplication.m pump): the same event buffer and kinds as swiftui-host.mjs's
  // swiftui_host_next_event (frame 0, pointer 1, wheel 2, environment 3, safe area 4, text input 5, wait 6, screen resized 13, quit -1).
  // options.events (pull) / options.bindPost (push) / options.onFrame(json, timeMs, process) -> stop, as there.
  const buffer = options.eventBuffer ?? [];   // eventBuffer: one array shared with the SwiftUI host, so either main loop takes the same events
  const pull = typeof options.events === 'function' ? options.events : null;
  if (!pull && !options.bindPost) buffer.push({ kind: 'frame', timeMs: 0 }, { kind: 'quit' });
  options.bindPost?.(e => { buffer.push(e); });
  lib._uikit_host_next_event = (p, c) => {
    const nextUpdate = c.getD(0);
    // nowMs: the app's clock (the guest's mach_absolute_time, in ms), virtualClock: whether it is the virtual clock (a
    // scripted embedder holds an event until the app's time reaches it: tools/run-uikit-app.mjs)
    const ready = () => { if (!buffer.length && pull) { const x = pull({ nextUpdate, nowMs: p.now(), virtualClock: !!p.clock }); if (x) buffer.push(x); } return buffer.length > 0; };
    const r = p.waitForEmbedder(c, ready, { what: 'uikit_host_next_event' });
    if (r === BLOCKED) return r;
    const e = buffer.shift();
    if (!e || e.kind === 'quit') return -1n;
    switch (e.kind) {
    case 'frame': out8(c.x[0], [e.timeMs]); return 0;
    case 'pointer': out8(c.x[0], [{ down: 0, move: 1, up: 2, cancel: 3 }[e.phase] ?? e.phase, e.x, e.y, e.timeMs, e.id ?? 0]); return 1;   // id: the touch (0 first, 1.. further fingers)
    case 'wheel': out8(c.x[0], [e.x, e.y, e.dx, e.dy, e.timeMs]); return 2;
    case 'environment': {   // { scheme, scale, contentSizeCategory: 'XS'..'XXXL', 'AX1'..'AX5' (Dynamic Type) }
      if (e.scheme && options.surface && typeof options.surface === 'object') options.surface = { ...options.surface, scheme: e.scheme, scale: e.scale ?? options.surface.scale };
      const cats = ['XS', 'S', 'M', 'L', 'XL', 'XXL', 'XXXL', 'AX1', 'AX2', 'AX3', 'AX4', 'AX5'];
      const cat = e.contentSizeCategory ? cats.indexOf(e.contentSizeCategory) : -1;
      if (e.contentSizeCategory && cat < 0) throw new Error(`environment event: unknown contentSizeCategory ${e.contentSizeCategory}`);
      const scheme = e.scheme ? (e.scheme === 'dark' ? 1 : 0) : (options.surface?.scheme === 'dark' ? 1 : 0);
      out8(c.x[0], [scheme, e.scale ?? options.surface?.scale ?? 3, cat]); return 3;
    }
    case 'lifecycle': out8(c.x[0], [{ background: 0, foreground: 1 }[e.phase] ?? -1]); return 10;   // the page's Home: { phase: 'background'|'foreground' }
    case 'memoryWarning': return 11;
    case 'openURL': pendingText = new TextEncoder().encode(e.url); out8(c.x[0], [pendingText.length]); return 12;
    case 'safeArea': out8(c.x[0], e.safe); return 4;
    case 'screen': {   // the screen resized while the app runs: { width, height, scale, safe: [top, leading, bottom, trailing], orientation? } (UIApplication.m UILabScreenResized)
      const s = surface(), next = { width: e.width ?? s.width, height: e.height ?? s.height, scale: e.scale ?? s.scale, safe: e.safe ?? s.safe, orientation: e.orientation ?? 0 };
      if (options.surface && typeof options.surface === 'object') options.surface = { ...options.surface, ...next };
      Object.assign(p.swiftuiHostCtx?.swiftuiSurface ?? {}, next);   // SwiftUI views the app hosts read the screen through the SwiftUI host (swiftui_host_surface)
      options.onScreen?.(next);
      out8(c.x[0], [next.width, next.height, next.scale, ...next.safe, orientationOf(next.orientation)]); return 13;
    }
    case 'wait': out8(c.x[0], [e.ms ?? 16]); return 6;
    case 'textInput': {   // as swiftui-host.mjs: { id, input: 'text'|'submit'|'blur' (or 0/1/2), text, selectionStart, selectionEnd }
      const bytes = new TextEncoder().encode(e.text ?? ''); pendingText = bytes;
      const kind = typeof e.input === 'number' ? e.input : ({ text: 0, submit: 1, blur: 2 })[e.input ?? 'text'];
      const len = (e.text ?? '').length;
      out8(c.x[0], [e.id, kind, e.selectionStart ?? len, e.selectionEnd ?? len, bytes.length]); return 5;
    }
    case 'web': {   // a web view's report: { id, code: 'start'|'commit'|'finish'|'fail'|'title' (or 0-4), url, title, error }
      const code = typeof e.code === 'number' ? e.code : ({ start: 0, commit: 1, finish: 2, fail: 3, title: 4 })[e.code];
      const bytes = new TextEncoder().encode(JSON.stringify({ url: e.url ?? '', ...(e.title != null ? { title: e.title } : {}), ...(e.error ? { error: e.error } : {}) }));
      pendingText = bytes; out8(c.x[0], [e.id, code, bytes.length]); return 8;
    }
    case 'share': out8(c.x[0], [e.id, e.completed ? 1 : 0]); return 9;   // the embedder's answer to a share request: { id, completed }
    default: report('unsupported', { api: `host event ${e.kind}` }); return 7;
    }
  };
  // text input through the embedder's input element: the same services as SwiftUI's (host-services.mjs textInput)
  let pendingText = new Uint8Array(0);
  lib._uikit_host_launch_url = () => {
    pendingText = new TextEncoder().encode(options.launchURL ?? '');
    return pendingText.length;
  };
  const services = options.services ?? (ctx.swiftuiServices ??= null) ?? null;
  const textInput = options.textInput ?? services?.textInput ?? null;
  lib._uikit_host_text_input_focus = (p, c) => {
    const flags = Number(c.x[1]);
    const field = { id: Number(c.x[0]), rect: { x: c.getD(0), y: c.getD(1), w: c.getD(2), h: c.getD(3) }, flags, text: str(c.x[2], c.x[3]) };
    report('textInputFocus', field); textInput?.focus?.(field.id, field.rect, { secure: (flags & 1) !== 0, submitLabel: (flags >> 4) & 0xf, keyboardType: (flags >> 8) & 0xff, multiline: (flags & 65536) !== 0 }, field.text);
    return 0;
  };
  lib._uikit_host_text_input_blur = (p, c) => { report('textInputBlur', { id: Number(c.x[0]) }); textInput?.blur?.(Number(c.x[0])); return 0; };
  lib._uikit_host_text_input_copy = (p, c) => { const n = Math.min(Number(c.x[1]), pendingText.length); if (n) mem().copyIn(Number(c.x[0]), pendingText.subarray(0, n)); return 0; };
  // WKWebView (WebKit.framework): shown by the embedder's own browser in a sandboxed iframe placed where the view is
  // (owner decision of 2026-11-27, root CLAUDE.md). uikit_host_webview(op, id, json, len): op 0 create {rect}, 1 load
  // {url, method}, 2 html {html, baseURL, readAccess?}, 3 frame {x, y, w, h, hidden}, 4 back, 5 forward, 6 reload, 7 stop,
  // 8 close, 9 file {url, path, readAccess, html}: a file of the app's (loadFileURL:allowingReadAccessToURL:), its document
  // read by UIKit; relative resources come only from inside readAccess (a guest path) in the app's files.
  // Returns nonzero when done; 0 to create means this embedder shows no web views (every load then fails by name); 0 to
  // file means it cannot show the app's files (that load fails by name).
  // options.webViews { create(id, rect), load(id, url), html(id, html, baseURL, readAccess), file(id, {url, path, readAccess, html}),
  // frame(id, {x, y, w, h, hidden, covers}), back(id), forward(id), reload(id), stop(id), close(id) }; the embedder
  // reports navigation by posting { kind: 'web', id, code, url, title, error }.
  const webViews = options.webViews ?? services?.webViews ?? null;
  lib._uikit_host_webview = (p, c) => {
    const op = Number(c.x[0]), id = Number(c.x[1]);
    let a = {}; try { a = JSON.parse(str(c.x[2], c.x[3]) || '{}'); } catch {}
    const name = ['create', 'load', 'html', 'frame', 'back', 'forward', 'reload', 'stop', 'close', 'file'][op] ?? `op ${op}`;
    report('webView', { op: name, id, ...(op === 1 ? { url: a.url } : {}), ...(op === 2 ? { baseURL: a.baseURL, length: (a.html ?? '').length, ...(a.readAccess ? { readAccess: a.readAccess } : {}) } : {}),
      ...(op === 9 ? { url: a.url, readAccess: a.readAccess, length: (a.html ?? '').length } : {}) });
    if (!webViews) return 0;
    switch (op) {
    case 0: return webViews.create?.(id, a.rect) ? 1 : 0;
    case 1: return webViews.load?.(id, a.url, a.method) === false ? 0 : 1;
    case 2: return webViews.html?.(id, a.html, a.baseURL, a.readAccess) === false ? 0 : 1;
    case 9: return webViews.file ? (webViews.file(id, a) === false ? 0 : 1) : 0;
    case 3: webViews.frame?.(id, a); return 1;
    default: webViews[name]?.(id); return 1;
    }
  };
  // UIActivityViewController: a share request to the embedder (the page's own share UI, e.g. navigator.share).
  // uikit_host_share(id, json, len) with {items: [{type: 'text'|'url', value}], excluded: [...]}; returns 1 when the
  // embedder shows it (the answer comes later as { kind: 'share', id, completed }), 0 when it cannot share.
  // options.share(id, request) -> boolean
  const share = options.share ?? services?.share ?? null;
  lib._uikit_host_share = (p, c) => {
    const id = Number(c.x[0]); let a = {}; try { a = JSON.parse(str(c.x[1], c.x[2]) || '{}'); } catch {}
    const ok = !!share?.(id, a); report('share', { id, items: a.items?.length ?? 0, shown: ok }); return ok ? 1 : 0;
  };
  // Pixels for the painter's `bitmap` op: uikit_host_bitmap(id, idLen, width, height, bytesPerRow, data) gives the
  // premultiplied BGRA rows of the bitmap `id` (a UIImage UIKit shows, or an image a drawRect: recording drew) before the
  // frame that uses it; the page hands them to canvas-painter's setBitmapPixels(id, {width, height, bytesPerRow, data}).
  // options.bitmapPixels(id, pixels) or services.setBitmapPixels
  // The page's helper is options.bitmaps { present(id, pixels), release(id) } (lab-ui bridge.mjs: it copies the bytes
  // once out of guest memory, so it gets a view); options.bitmapPixels(id, pixels) (a copy) is the test hook.
  // uikit_host_bitmap_release(id, idLen): UIKit no longer refers to the id (the image or the recording went away).
  const bitmaps = options.bitmaps ?? services?.bitmaps ?? null;
  const bitmapPixels = options.bitmapPixels ?? services?.setBitmapPixels ?? null;
  lib._uikit_host_bitmap = (p, c) => {
    const id = str(c.x[0], c.x[1]), width = Number(c.x[2]), height = Number(c.x[3]), bytesPerRow = Number(c.x[4]);
    const view = mem().bytes(Number(c.x[5]), bytesPerRow * height);
    report('bitmap', { id, width, height });
    if (bitmaps?.present) bitmaps.present(id, { width, height, bytesPerRow, data: view });
    if (bitmapPixels) bitmapPixels(id, { width, height, bytesPerRow, data: view.slice() });
    return 0;
  };
  lib._uikit_host_bitmap_release = (p, c) => {
    const id = str(c.x[0], c.x[1]); report('bitmapRelease', { id }); bitmaps?.release?.(id); options.bitmapRelease?.(id); return 0;
  };
  // Another bundle's asset catalog (UIImage imageNamed:inBundle:, UIColor colorNamed:inBundle:): UIKit hands the bytes of
  // the bundle's Assets.car once with uikit_host_car_open(path, len, bytes, len) -> 1 (0 when no reader is available
  // or the catalog cannot be read: reported); then uikit_host_car_image(path, len, name, len, dark, out[10], pixels) with
  // the scale in d0 answers 1 and out = [pixel width, pixel height, scale, template (0 none, 1 template, 2 original),
  // cap insets top, leading, bottom, trailing (points), resizing (-1 none, 0 stretch, 1 tile)], writing the decoded
  // pixels as premultiplied BGRA rows (width x 4 bytes) at `pixels` when it is not 0; uikit_host_car_color(path, len,
  // name, len, dark, out[4], srgbGamut) answers 1 with extended sRGB components. 0 when the catalog has no such image or color.
  const cars = new Map();
  const seenIcon = new Set();
  const reportIcon = (key, msg) => { if (seenIcon.has(key) || seenIcon.size >= 300) return; seenIcon.add(key); report('icon', { key, msg }); };
  const shortCarPath = (p) => (p ? p.replace(/^.*\/([^/]+\.(?:app|framework|bundle)\/.*)$/, '$1') : 'main');
  const carOf = (c) => cars.get(str(c.x[0], c.x[1])) ?? null;
  lib._uikit_host_car_open = (p, c) => {
    const path = str(c.x[0], c.x[1]); if (cars.has(path)) return 1;
    const make = options.createCarAssets ?? createCarAssetsShared;
    if (!make) { report('unsupported', { api: `asset catalog of the bundle at ${path} (no catalog reader in this host)` }); return 0; }
    try {
      const assets = make(mem().bytes(Number(c.x[2]), Number(c.x[3])).slice(), { report: (m) => report('approximation', { api: `assets ${path}: ${m}` }), onDecoded: () => options.wake?.() });
      cars.set(path, { assets, decoded: new Map() });
      if (assets?.car?.renditions) {
        let img = 0, vec = 0, glyph = 0;
        for (const rd of assets.car.renditions) { if (rd.type === 'image') img++; else if (rd.type === 'vector') vec++; else if (rd.type === 'vector-glyph') glyph++; }
        reportIcon(`car-open|${path}`, `bundle Assets.car opened: ${shortCarPath(path)} (${assets.car.facets?.size ?? 0} facets: ${img} image, ${vec} vector, ${glyph} vector-glyph)`);
      }
      return 1;
    } catch (e) { report('unsupported', { api: `asset catalog of the bundle at ${path} (${e.message})` }); return 0; }
  };
  // A JPEG (2) or PDF (3) rendition (stored as its encoded file) answers 2/3 instead, with out[9] = the file's byte length and the file's
  // bytes at `pixels` (to be decoded by the lab's ImageIO/CoreGraphics on the app's side), out[0..1] the rendition's pixel size.
  lib._uikit_host_car_image = (p, c) => {
    const path = str(c.x[0], c.x[1]), car = cars.get(path) ?? null; if (!car) return 0;
    const name = str(c.x[2], c.x[3]), scale = c.getD(0), dark = Number(c.x[4]) !== 0;
    if (waitDecoded(p, c, car.assets, name, scale, dark, 'uikit_host_car_image') === BLOCKED) return BLOCKED;
    const r = car.assets.image(name, scale, dark);
    if (!r) {
      reportIcon(`car-miss|${path}|${name}|${dark ? 1 : 0}`, `bundle-car "${name}" in ${shortCarPath(path)} -> MISS (${car.assets.why?.(name, scale, dark) ?? 'not found'})`);
      return 0;
    }
    const enc = car.assets.encoded?.(r[0]);
    if (enc) {
      reportIcon(`car-hit|${path}|${name}|${dark ? 1 : 0}`, `bundle-car "${name}" in ${shortCarPath(path)} -> HIT (${enc.type.toUpperCase()} ${r[1]}x${r[2]}@${r[3]}x)`);
      out8(c.x[5], [r[1], r[2], ...r.slice(3), enc.bytes.length]);
      if (Number(c.x[6])) mem().copyIn(Number(c.x[6]), enc.bytes);
      return enc.type === 'pdf' ? 3 : 2;
    }
    let bm = car.decoded.get(r[0]);
    if (bm === undefined) { bm = car.assets.bitmap(r[0]); car.decoded.set(r[0], bm); }
    if (!bm) {
      reportIcon(`car-miss|${path}|${name}|${dark ? 1 : 0}`, `bundle-car "${name}" in ${shortCarPath(path)} -> MISS (bitmap decode returned null)`);
      return 0;
    }
    reportIcon(`car-hit|${path}|${name}|${dark ? 1 : 0}`, `bundle-car "${name}" in ${shortCarPath(path)} -> HIT (bitmap ${bm.width}x${bm.height}@${r[3]}x)`);
    out8(c.x[5], [bm.width, bm.height, ...r.slice(3)]);
    if (Number(c.x[6])) {
      const out = new Uint8Array(bm.width * bm.height * 4), src = bm.rgba;
      for (let i = 0; i < out.length; i += 4) {   // straight RGBA -> premultiplied BGRA
        const a = src[i + 3];
        out[i] = Math.round(src[i + 2] * a / 255); out[i + 1] = Math.round(src[i + 1] * a / 255); out[i + 2] = Math.round(src[i] * a / 255); out[i + 3] = a;
      }
      mem().copyIn(Number(c.x[6]), out);
    }
    return 1;
  };
  lib._uikit_host_car_color = (p, c) => {   // x6: 1 for the sRGB display gamut's variant, 0 for Display P3's (the device's)
    const car = carOf(c); if (!car) return 0;
    const r = car.assets.color(str(c.x[2], c.x[3]), Number(c.x[4]) !== 0, Number(c.x[6]) === 1 ? 'sRGB' : 'P3'); if (!r) return 0;
    out8(c.x[5], r); return 1;
  };
  // A custom symbol of a catalog (an Xcode .symbolset): uikit_host_symbol_glyph(path, len, name, len, weight, size, out,
  // cap) answers the number of values of its glyph (symbol-glyph.mjs: metrics, viewBox and outline) and writes up to cap
  // of them as doubles at out; 0 when the catalog has no symbol of that name, -1 when it has one the lab cannot read
  // (reported by name). A path of length 0 is the main bundle's catalog, another one opened with uikit_host_car_open.
  const glyphs = new Map();
  lib._uikit_host_symbol_glyph = (p, c) => {
    const pathLen = Number(c.x[1]), path = pathLen === 0 ? '' : str(c.x[0], pathLen), name = str(c.x[2], c.x[3]), weight = Number(c.x[4]), size = Number(c.x[5]);
    const carFile = pathLen === 0 ? options.images?.car : cars.get(path)?.assets?.car;
    if (!carFile) {
      reportIcon(`glyph-nocar|${path || 'main'}|${name}`, `symbol-glyph "${name}" in ${path ? shortCarPath(path) : 'main'} -> MISS (no Assets.car loaded)`);
      return 0;
    }
    let g = glyphs.get(carFile)?.get(`${name}/${weight}/${size}`);
    if (g === undefined) {
      try { g = symbolGlyph(carFile, name, { weight, size }); } catch (e) { g = { why: `the symbol "${name}" could not be read (${e.message})` }; }
      if (!glyphs.has(carFile)) glyphs.set(carFile, new Map());
      glyphs.get(carFile).set(`${name}/${weight}/${size}`, g);
      if (g?.why) report('unsupported', { api: `custom symbol image: ${g.why}` });
    }
    if (!g) return 0;
    if (g.why) {
      reportIcon(`glyph-err|${path || 'main'}|${name}`, `symbol-glyph "${name}" in ${path ? shortCarPath(path) : 'main'} -> ERROR (${g.why})`);
      return -1;
    }
    reportIcon(`glyph-hit|${path || 'main'}|${name}`, `symbol-glyph "${name}" in ${path ? shortCarPath(path) : 'main'} -> HIT (custom .symbolset w=${g.weight} s=${g.size}, ${g.values.length} vals)`);
    if (Number(c.x[6])) out8(c.x[6], Array.from(g.values.subarray(0, Math.min(g.values.length, Number(c.x[7])))));
    return g.values.length;
  };
  // why an image lookup answered nothing (UIKit reports every UIImage/UIColor lookup that returns nil, with this reason):
  // uikit_host_image_why(path, len, name, len, buf, cap, dark) with the scale in d0 writes the reason (UTF-8, cut to cap)
  // and answers its full byte length, 0 when there is none to give; a path of length 0 is the main bundle's catalog
  // (options.images.why), another the catalog opened with uikit_host_car_open
  lib._uikit_host_image_why = (p, c) => {
    const pathLen = Number(c.x[1]), name = str(c.x[2], c.x[3]), scale = c.getD(0), dark = Number(c.x[6]) !== 0;
    let why;
    if (pathLen === 0) why = options.images ? (options.images.why?.(name, scale, dark) ?? null) : 'the app has no Assets.car (or this embedder gives no catalog for the main bundle)';
    else { const car = carOf(c); why = car ? car.assets.why?.(name, scale, dark) ?? null : 'its Assets.car could not be opened (reported as unsupported)'; }
    if (!why) return 0;
    const bytes = new TextEncoder().encode(why), n = Math.min(bytes.length, Number(c.x[5]));
    if (Number(c.x[4]) && n > 0) mem().copyIn(Number(c.x[4]), bytes.subarray(0, n));
    return bytes.length;
  };
  // a data set of the catalog (NSDataAsset): uikit_host_car_data(path, len, name, len, buf, cap, utiBuf, utiCap) answers the
  // data's byte length (-1 when the catalog has no data set of that name), copies min(length, cap) bytes to buf when buf is
  // not 0 and the UTI, NUL-terminated and cut to utiCap, to utiBuf when it is not 0
  lib._uikit_host_car_data = (p, c) => {
    const car = carOf(c); if (!car) return -1;
    let d; try { d = car.assets.data(str(c.x[2], c.x[3])); } catch (e) { report('unsupported', { api: `data set "${str(c.x[2], c.x[3])}": ${e.message}` }); return -1; }
    if (!d) return -1;
    if (Number(c.x[4])) mem().copyIn(Number(c.x[4]), d.bytes.subarray(0, Math.min(d.bytes.length, Number(c.x[5]))));
    if (Number(c.x[6]) && Number(c.x[7]) > 0) {
      const u = new TextEncoder().encode(d.uti).subarray(0, Number(c.x[7]) - 1), z = new Uint8Array(u.length + 1); z.set(u);
      mem().copyIn(Number(c.x[6]), z);
    }
    return d.bytes.length;
  };
  // A font registered at run time (CoreText's font manager, UIKit's UIAppFonts): uikit_host_font(json, len, bytes, len).
  // json { op: 'register', origin, postscript, full, family, unitsPerEm, ascent, descent, leading, capHeight, xHeight }
  // (font units, from the font's own tables) with the font file's bytes, or { op: 'unregister', postscript }. The
  // embedder (options.fonts { register(desc, bytes) -> handle, unregister(names) }, else the text metrics' own
  // registerFont) loads the bytes as a web font under a family of its own, so text in the font is measured and drawn
  // with its glyphs; its vertical metrics are the font's own either way. Answers 1 loaded, 0 refused by the browser
  // (reported by name; the glyphs fall back to the system text style), -1 the embedder loads no fonts (reported). A
  // font still loading holds the calling thread until the browser is done (a wait on the embedder, retried).
  const fontsProvider = options.fonts ?? (metrics.registerFont ? { register: (d, b) => metrics.registerFont(d, b), unregister: (n) => metrics.unregisterFont?.(n) } : null);
  const fontHandles = new Map();   // postscript -> handle, while a registration is answered (a retried call finds its own)
  const registeredNames = new Map();   // postscript -> the names it was registered under
  lib._uikit_host_font = (p, c) => {
    let req; try { req = JSON.parse(str(c.x[0], c.x[1])); } catch { report('unsupported', { api: 'uikit_host_font: the request is not JSON' }); return -1; }
    const ps = String(req.postscript ?? '');
    if (req.op === 'unregister') { fontsProvider?.unregister?.(registeredNames.get(ps) ?? [ps]); registeredNames.delete(ps); report('fontUnregistered', { postscript: ps }); return 1; }
    let h = fontHandles.get(ps);
    if (!h) {
      if (!fontsProvider) { report('fontNotLoaded', { postscript: ps, origin: req.origin, why: 'this embedder loads no fonts: text in it is measured and drawn with the system text style; its vertical metrics are its own' }); return -1; }
      const bytes = Number(c.x[2]) && Number(c.x[3]) > 0 ? mem().bytes(Number(c.x[2]), Number(c.x[3])).slice() : new Uint8Array(0);
      h = fontsProvider.register(req, bytes) ?? { status: 'unavailable' };
      fontHandles.set(ps, h); registeredNames.set(ps, [req.postscript, req.full, req.family]);
    }
    if (h.status === 'loading') { const r = p.waitForEmbedder(c, () => h.status !== 'loading', { what: `uikit_host_font ${ps} (the browser loads the font)` }); if (r === BLOCKED) return r; }
    fontHandles.delete(ps);
    const detail = { postscript: ps, full: req.full, family: req.family, origin: req.origin, bytes: Number(c.x[3]) };
    if (h.status === 'loaded') { report('fontLoaded', { ...detail, as: h.family }); return 1; }
    if (h.status === 'error') { report('fontNotLoaded', { ...detail, why: `the browser refused the font (${h.error ?? 'FontFace load error'}): text in it is measured and drawn with the system text style; its vertical metrics are its own` }); return 0; }
    report('fontNotLoaded', { ...detail, why: `${h.error ?? 'this embedder loads no fonts'}: text in it is measured and drawn with the system text style; its vertical metrics are its own` }); return -1;
  };
  // the launch screen UIKit lays out before the app's code runs (Info.plist's launch storyboard or UILaunchScreen): a
  // frame of its own, for the embedder to show until the app's first frame (options.onLaunchScreen); not an app frame
  lib._uikit_host_launch_screen = (p, c) => { const json = str(c.x[0], c.x[1]); report('launchScreen', {}); options.onLaunchScreen?.(json); return 0; };
  lib._uikit_host_present = (p, c) => {
    const json = str(c.x[0], c.x[1]), t = c.getD(0);
    { const L = (ctx.uikitFrames ??= []); L.push({ timeMs: t }); ctx.uikitFrameCount = (ctx.uikitFrameCount ?? 0) + 1; if (L.length > 64) L.splice(0, L.length - 32); }   // the last frames only: a long run draws thousands
    return options.onFrame?.(json, t, process) ? 1 : 0;
  };
  // the binary draw list (../../../ios-swiftui/web/frame-codec.mjs): offered only to an embedder that reads it
  // (options.onBinaryFrame(bytes, timeMs, process), the bytes a copy it owns); UIKit asks once, with dlsym
  lib._uikit_host_frame_formats = () => (typeof options.onBinaryFrame === 'function' ? 1 | (options.frameCheck ? 2 : 0) : 0);   // bit 1 (options.frameCheck, a test hook): the frame's text from the same tree is presented first
  lib._uikit_host_present_binary = (p, c) => {
    const t = c.getD(0), bytes = mem().bytes(Number(c.x[0]), Number(c.x[1])).slice();
    { const L = (ctx.uikitFrames ??= []); L.push({ timeMs: t, binary: true }); ctx.uikitFrameCount = (ctx.uikitFrameCount ?? 0) + 1; if (L.length > 64) L.splice(0, L.length - 32); }   // the last frames only: a long run draws thousands
    if (typeof options.onBinaryFrame !== 'function') throw new Error('uikit_host_present_binary: this embedder did not offer the binary draw list (uikit_host_frame_formats answered 0)');
    return options.onBinaryFrame(bytes, t, process) ? 1 : 0;
  };
  return { name: '/lab/uikit-host', lookup(symbol) { return typeof lib[symbol] === 'function' ? process.hostEntry('uikit-host ' + symbol, lib[symbol]) : null; } };
}

/** launch()'s extraHle entry for the UIKit host. */
export function uikitHle(options = {}) {
  return [{ name: '/lab/uikit-host', create: (process, ctx) => uikitHost(process, ctx, options) }];
}

export const UIKIT_HOST_FUNCTIONS = ['_uikit_host_screen', '_uikit_host_measure_text', '_uikit_host_font_metrics', '_uikit_host_event',
  '_uikit_host_open_url', '_uikit_host_image_info', '_uikit_host_color_info', '_uikit_host_next_event', '_uikit_host_present', '_uikit_host_launch_screen',
  '_uikit_host_text_input_focus', '_uikit_host_text_input_blur', '_uikit_host_text_input_copy', '_uikit_host_webview', '_uikit_host_share', '_uikit_host_bitmap', '_uikit_host_bitmap_release',
  '_uikit_host_car_open', '_uikit_host_car_image', '_uikit_host_car_color', '_uikit_host_car_data', '_uikit_host_symbol_glyph', '_uikit_host_image_why', '_uikit_host_font', '_uikit_host_frame_formats', '_uikit_host_present_binary'];
