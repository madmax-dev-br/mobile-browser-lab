// The SwiftUI host bridge in the Worker: the bring-up front's host functions (runtime/host/swiftui-host.mjs: swiftui_host_surface, next_event, present, measure_text, font_metrics,
// image_info, color_info, text input, key-value store) wired to the page. A guest that presents a frame makes the Worker send the page a `frame` event; the page's pointer, wheel,
// environment, safe-area and text-input events go into the queue the guest polls with swiftui_host_next_event; text metrics are the page's real canvas metrics (OffscreenCanvas in the Worker;
// the deterministic estimate when the Worker has none, said in the report); the app's Assets.car answers image_info / color_info (runtime/host/assets-car.mjs), the decoded bitmaps go to the page
// as `imagebitmap` events before the frame that names them.
// Waiting for input needs no SharedArrayBuffer: with an empty queue `events` answers `{ kind: 'wait', ms }`, the guest's main thread idles on a timer (a resumable work item), the sliced launcher
// returns to the Worker's message loop, and the page's messages fill the queue meanwhile. The frame timer the graph asks for (`nextUpdate` seconds) is a `frame` event once it is due.
import { swiftuiHost } from './runtime/host/swiftui-host.mjs';
import { createHostServices } from './runtime/host/host-services.mjs';
import { createCarAssets } from './runtime/host/assets-car.mjs';
import { installLibSystemAdditions } from './runtime/host/libsystem-additions.mjs';
import { installFoundationHost } from './runtime/host/foundation-host.mjs';
import { installNetworkHost } from './runtime/host/network-host.mjs';
import { installWebSocketHost } from './runtime/libsystem/websocket.js';
import { resolveDocument, toPath } from './web-files.mjs';
import { takeCoalesced, frameBeforePhase } from './input-coalesce.mjs';
// the UIKit host (../uikit/host-additions/uikit-host.mjs, copied by tools/sync-binary-engine.sh when that front has it): a UIKit-lifecycle app's main loop
// (UIApplicationMain) asks it for events and presents through it; a SwiftUI-lifecycle app asks swiftui-host. Both read the one queue below.
let uikitHle = null; try { ({ uikitHle } = await import('./runtime/host/uikit-host.mjs')); } catch { /* not in this runtime: a UIKit-lifecycle app stops at its first uikit_host_* call, by name */ }
export const UIKIT_HOST_AVAILABLE = () => !!uikitHle;

const IDLE_WAIT_MS = 16;
// While input is arriving (a touch is down, or input came in the last INPUT_HOLD_MS) the guest's waits are this short (also before a frame that is due later): the guest's wait is a timer on its main
// queue (OpenUserlandAppHost's dispatch_after) that an event arriving meanwhile does not cut short, so with the 16 ms wait an input that came just after a
// frame was handled only when the wait ended (measured: a wheel event each display refresh drew a frame every ~23 ms, 6 ms of work and 16 of waiting).
// Used only where the event wake (wakeGuest below) cannot end that wait: with it, an event ends the wait at once and the poll is the idle one.
const INPUT_WAIT_MS = 2;
const FRAME_INTERVAL_MS = 16;
const HEADLESS_FRAME_INTERVAL_MS = 150;

/**
 * options: surface { width, height, scale, scheme, safe:[top,leading,bottom,trailing] }, textMetrics, send(event, data, transfer?), trace(line), languages, carBytes (the app's Assets.car or null),
 * onPhase(name, process), steps(process). Returns { hle (an extraHle entry), push(event), close(), stats }.
 */
// The form of the frames (PERFORMANCE-STUDY.md §4.3): the binary draw list (default, runtime/host/frame formats:
// ios-swiftui/web/frame-codec.mjs), written by the guest into a buffer and transferred to the page as an ArrayBuffer
// (eliminating JSON stringification in the guest and JSON.parse in the Worker), or JSON text (?engine-query=textframes=1
// or `frames: 'text'`). A guest that does not offer binary falls back to text automatically. The trace says which form ran.
export function frameFormat(frames) {
  const q = new URLSearchParams(globalThis.location?.search ?? '');
  if (q.get('textframes') === '1' || frames === 'text') return 'text';
  if (q.get('binaryframes') === '0') return 'text';
  return frames === 'binary' || q.get('binaryframes') === '1' || frames === undefined ? 'binary' : 'text';
}

/**
 * When the next frame the guest asked for is due (performance.now() milliseconds): `nextUpdate` seconds from now, and, after the first frame, never sooner
 * than one display interval after the previous frame began (`lastFrameAt`). An update asked for sooner than that interval is a continuous animation:
 * SwiftUI asks for its next animation frame as a tiny delay (1e-6 s), not 0, and before this paced it the guest drew back to back (about 120 frames a
 * second measured on a button's highlight and a navigation push, twice what the page shows), each frame the guest's work (lab-ui/NOTES.md, frame pacing).
 */
export function frameDeadline(now, nextUpdate, framesPresented, lastFrameAt, interval) {
  const paceAt = nextUpdate * 1000 < interval && framesPresented > 0 ? lastFrameAt + interval : 0;
  return Math.max(now + nextUpdate * 1000, paceAt);
}

/**
 * The same, paced by the display (the page's requestAnimationFrame times, posted to the Worker: `vsyncAt` the latest refresh, `vsyncInterval` the measured interval,
 * both in this Worker's performance.now() milliseconds): a continuous animation's next frame begins at the refresh after the one the previous frame began at (or
 * `minInterval` later, in whole refreshes, when frames are heavy), never two in one refresh and never a whole refresh late because the guest's timer drifted
 * against the display (a 16 ms timer against a 16.7 ms display, plus the timer's own lateness, drew a frame every ~18 ms: about 54 a second at 60 Hz). An
 * update asked for later than one interval keeps its time (a timer of the app), as frameDeadline.
 */
const STANDARD_REFRESH_INTERVALS = [1000 / 144, 1000 / 120, 1000 / 90, 1000 / 60];
const VSYNC_QUANTIZE_TOLERANCE_MS = 1.2;

/** Quantizes a measured refresh interval to a standard display cadence (144/120/90/60 Hz) when close, avoiding VSync grid jitter from rAF noise. */
export function quantizeRefreshInterval(ms) {
  if (!Number.isFinite(ms) || ms < 4 || ms > 50) return ms;
  let best = ms, bestDiff = VSYNC_QUANTIZE_TOLERANCE_MS;
  for (let i = 0; i < STANDARD_REFRESH_INTERVALS.length; i++) {
    const std = STANDARD_REFRESH_INTERVALS[i], diff = Math.abs(ms - std);
    if (diff < bestDiff) { best = std; bestDiff = diff; }
  }
  return best;
}

export function vsyncDeadline(now, nextUpdate, framesPresented, lastFrameAt, minInterval, vsyncAt, vsyncInterval) {
  const want = now + nextUpdate * 1000;
  if (!(nextUpdate * 1000 < minInterval) || framesPresented === 0 || !(vsyncInterval > 0)) return want;
  const slot = Math.round((lastFrameAt - vsyncAt) / vsyncInterval), gap = Math.max(1, Math.round(minInterval / vsyncInterval));
  return Math.max(want, vsyncAt + (slot + gap) * vsyncInterval);
}

export function createBridge({ surface, textMetrics, send, trace, languages = ['en'], carBytes = null, storage: storage0 = undefined, onPhase = () => {}, steps = () => 0, transport = null, wsTransport = null, onWake = () => {}, frames = undefined, launchURL = null, onSwiftUILaunchURL = () => {}, headlessRender: initialHeadless = false }) {
  textMetrics?.resetFonts?.();   // a new run starts with no font registered (the Worker's text metrics outlive a run)
  const queue = [], stats = { fonts: { loaded: 0, refused: 0, notLoaded: 0 }, frames: 0, events: { pointer: 0, wheel: 0, environment: 0, safeArea: 0, frame: 0, textInput: 0, wait: 0 }, surfaceAsked: false, measureCalls: 0, lastFrameBytes: 0, firstFrameMs: null, kvGets: 0, kvSets: 0, kvRemoves: 0, images: 0, assets: carBytes ? 'Assets.car' : 'none' };
  // the host key-value store (@AppStorage): counted, so the report says whether the app used it
  const storage = storage0 && { getItem: (k) => { stats.kvGets++; return storage0.getItem(k); }, setItem: (k, v) => { stats.kvSets++; return storage0.setItem(k, v); }, removeItem: (k) => { stats.kvRemoves++; return storage0.removeItem(k); }, entries: () => storage0.entries() };
  let appFiles = null;   // the app's files already mounted (set by the Worker once the run's file system exists): { read(path) -> bytes|null }
  const showAppDocument = (id, { html, baseDir, readAccess, url, kind }) => {
    const r = resolveDocument({ html, baseDir, readAccess, read: appFiles.read });
    stats.webFiles = (stats.webFiles ?? 0) + 1;
    trace(`web view (iframe, app file) #${id}: ${kind} ${url}: ${r.served.length} file${r.served.length === 1 ? '' : 's'} served from ${r.allowed ?? 'no directory'} (${r.served.reduce((a, f) => a + f.bytes, 0)} bytes, as data: URLs inside the frame; nothing is requested)${r.refused.length ? `; NOT served: ${r.refused.slice(0, 6).map((x) => `${x.ref} (${x.why})`).join('; ')}` : ''}${r.links.length ? `; links not followed (the page does not see navigation inside the frame): ${r.links.slice(0, 6).join(', ')}` : ''}${r.notes.length ? `; ${r.notes.join('; ')}` : ''}`);
    send('webview', { op: 'file', id, html: r.html, url, kind, readAccess: r.allowed, served: r.served, refused: r.refused, links: r.links, notes: r.notes });
    return true;
  };
  let networkCtx = null, closed = false, deadline, deadlineSlack = 0, lastFrameAt = -Infinity, frameStartAt = 0, lastFrameDurMs = 0, t0 = performance.now(), process = null, wake = null;
  // UIKit's main loop draws on `frame` events and does not ask for one after input (uikit-basic.events.json sends one after each event); for a UIKit-lifecycle app the
  // page's input is followed by a frame event, as a display link would tick after the touch was handled. SwiftUI asks for its frames itself (nextUpdate).
  // Input latency (page timestamp of the input -> the frame the guest presents after it is delivered) and the "input in flight" answer the sliced launcher reads to shorten its slices (macho/launch.js
  // process.inputActive): a touch is down, input waits in the queue, or input arrived in the last INPUT_HOLD_MS (the frame answering it, wheel momentum). Plain queue state: no SharedArrayBuffer.
  const INPUT_HOLD_MS = 250, INPUT_KINDS = { pointer: 1, wheel: 1, textInput: 1, key: 1 };
  const down = new Set(); let lastInputAt = -Infinity, pendingInputAt = Infinity; const latencies = [];
  let pushedInputSeq = 0, deliveredInputSeq = 0, framedInputSeq = 0, framesAtInputSeq = 0, lastIdleSig = '';
  const noteInput = (event) => {
    if (!INPUT_KINDS[event.kind]) return;
    lastInputAt = performance.now();
    pushedInputSeq = Number.isInteger(event.seq) ? Math.max(pushedInputSeq + 1, event.seq) : pushedInputSeq + 1;
    event._seq = pushedInputSeq;
    if (event.kind === 'pointer') { if (event.phase === 'down') down.add(event.id ?? 0); else if (event.phase === 'up' || event.phase === 'cancel') down.delete(event.id ?? 0); }
  };
  const engineQuery = new URLSearchParams(globalThis.location?.search ?? '');
  // Frame pacing by the display (on by default; ?engine-query=vsync=0: the guest's own frame timer, as before): the page posts each requestAnimationFrame time (vsync()),
  // a continuous animation's frames begin on those refreshes (vsyncDeadline) and the guest's frame wait is ended at the refresh. Without a recent refresh (a hidden tab,
  // a page that posts none, Node) the timer pacing of frameDeadline runs, unchanged.
  const vsyncOn = engineQuery.get('vsync') !== '0';
  const vs = { at: -Infinity, interval: FRAME_INTERVAL_MS, recent: [], samples: 0, heardAt: -Infinity, said: false };
  const VSYNC_STALE_MS = 250;
  const vsyncLive = () => vsyncOn && vs.samples >= 3 && performance.now() - vs.heardAt < VSYNC_STALE_MS;
  // Waking the guest on input (on by default; ?engine-query=inputwake=0: off): the guest's event pump, told "nothing yet" (a `wait`), sleeps on a main-queue timer
  // (libsystem/dispatch.js dispatchEmbedderWait); an event posted meanwhile brings that timer forward (dispatchEmbedderWake), so it is handled at once rather than
  // when the wait is over. Nothing else the app scheduled moves.
  const inputWakeOn = engineQuery.get('inputwake') !== '0';
  const wakeGuest = (why) => {
    if (!inputWakeOn || !process || !networkCtx?.dispatchEmbedderWake) return false;
    if (!networkCtx.dispatchEmbedderWake(process)) return false;
    if (!stats.wakes) { stats.wakes = { input: 0, vsync: 0 }; trace(`event wake: an event the page posts (or a display refresh a frame waits for) ends the guest's poll wait at once (?engine-query=inputwake=0: the wait runs its time)`); }
    stats.wakes[why]++;
    return true;
  };
  const wakeable = () => inputWakeOn && (networkCtx?.dispatchEmbedderPolls?.() ?? 0) > 0;
  const inputPriority = engineQuery.get('inputprio') === '1';   // ?engine-query=inputprio=1: short slices while input is in flight (~20% more slices when enabled)
  const userInteracting = () => down.size > 0 || performance.now() - lastInputAt < INPUT_HOLD_MS || queue.some((q) => INPUT_KINDS[q.kind]);
  const inputActive = () => inputPriority && userInteracting();
  const recordLatency = () => {   // at a presented frame: the oldest delivered input it answers; returns its epoch time for the page (which adds the time until the frame is shown)
    if (pendingInputAt === Infinity) return null;
    const ms = performance.now() - pendingInputAt, epoch = performance.timeOrigin + pendingInputAt; pendingInputAt = Infinity;
    if (ms < 0 || ms > 5000) return null;
    latencies.push(ms); if (latencies.length > 500) latencies.shift();
    const sorted = [...latencies].sort((x, y) => x - y), at = (f) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * f))];
    stats.inputLatency = { samples: stats.inputLatency ? stats.inputLatency.samples + 1 : 1, medianMs: +at(0.5).toFixed(1), p95Ms: +at(0.95).toFixed(1), maxMs: +sorted[sorted.length - 1].toFixed(1), note: 'page input timestamp to the engine presenting the frame after it (the page adds delivery to its screen: engine.inputLatencies)' };
    return epoch;
  };
  const push = (event) => { if (!closed) { if (event.kind === 'environment' && event.scheme && surface) { if (surface.scheme !== event.scheme) trace(`device: appearance ${event.scheme} sent to the app`); surface.scheme = event.scheme; }   // the UIKit host reads the screen's scheme from this object when it handles the event
    noteInput(event);
    if (tlOn && event.kind !== 'frame') tlNote(`pushed ${event.kind}${event.phase ? ` ${event.phase}` : ''} (page time ${event.timeMs !== undefined ? (performance.now() - t0 - event.timeMs).toFixed(1) + ' ago' : '?'})`);
    if (event.kind === 'frame' && queue.length && queue[queue.length - 1].kind === 'frame') { queue[queue.length - 1] = event; onWake(); return; }
    // Coalesce rapid back-to-back environment changes (e.g. dragging the Dynamic Type slider) so the guest renders the latest value immediately without backlog.
    if (event.kind === 'environment' && queue.length) {
      const envIdx = queue.findIndex((q) => q.kind === 'environment');
      if (envIdx >= 0) {
        queue[envIdx] = { ...queue[envIdx], ...event };
        stats.events.environment = (stats.events.environment ?? 0) + 1;
        if (!queue.some((q, i) => i > envIdx && q.kind === 'frame')) queue.push({ kind: 'frame', timeMs: performance.now() - t0 });
        wakeGuest('input'); onWake(); return;
      }
    }
    // Headless UIKit tap: drop the intermediate down->frame before an immediate up/cancel so UIKit draws once after up instead of rendering a throwaway press highlight frame.
    if (headlessRender && stats.lifecycle?.startsWith('UIKit') && event.kind === 'pointer' && (event.phase === 'up' || event.phase === 'cancel') && queue.length >= 2) {
      const f = queue[queue.length - 1], d = queue[queue.length - 2];
      if (f.kind === 'frame' && d.kind === 'pointer' && d.phase === 'down' && (d.id ?? 0) === (event.id ?? 0)) queue.pop();
    }
    queue.push(event); stats.events[event.kind] = (stats.events[event.kind] ?? 0) + 1; if ((stats.lifecycle?.startsWith('UIKit') || event.kind === 'screen' || event.kind === 'environment') && event.kind !== 'frame' && event.kind !== 'wait') queue.push({ kind: 'frame', timeMs: performance.now() - t0 }); wakeGuest('input'); onWake(); } };   // a resized screen or environment change (Dynamic Type / Dark Mode) is drawn at once (both lifecycles)
  // a display refresh of the page (its requestAnimationFrame time, in this Worker's performance.now() ms): the refresh interval is measured from them (a refresh the
  // page skipped counts as several), and a frame due by now begins at once (the guest's frame wait is ended at the refresh, not when its timer comes)
  const vsync = (t) => {
    if (closed || !vsyncOn || !Number.isFinite(t)) return;
    const d = t - vs.at;
    // Measure single-refresh intervals (dividing skipped frames into whole refreshes) and quantize the median to standard display rates (144/120/90/60 Hz) so rAF jitter does not drift the frame grid.
    if (d > 0 && d < 200) {
      let one = 0;
      if (vs.samples < 4) {
        if (d >= 4 && d <= 50) { one = d; vs.interval = vs.samples === 0 ? d : Math.min(vs.interval, d); vs.samples++; }
      } else {
        const cand = d / Math.max(1, Math.round(d / vs.interval));
        if (cand >= 4 && cand <= 50) { one = cand; vs.samples++; }
      }
      if (one > 0) {
        vs.recent.push(one);
        if (vs.recent.length > 9) vs.recent.shift();
        if (vs.recent.length >= 4) {
          const sorted = [...vs.recent].sort((a, b) => a - b);
          vs.interval = quantizeRefreshInterval(sorted[sorted.length >> 1]);
        }
      }
    }
    if (t > vs.at) vs.at = t; vs.heardAt = performance.now();
    if (tlOn) tlNote(`vsync msg (refresh ${(performance.now() - t).toFixed(1)} ago, deadline in ${deadline === undefined ? '-' : (deadline - performance.now()).toFixed(1)})`);
    if (!vs.said && vsyncLive()) { vs.said = true; trace(`frame pacing: by the page's display refreshes (requestAnimationFrame, ${vs.interval.toFixed(2)} ms measured); without them (a hidden tab) by the engine's frame timer`); }
    stats.vsync = { interval: +vs.interval.toFixed(2), samples: vs.samples };
    if (deadline !== undefined && deadline <= performance.now() + 1 && wakeGuest('vsync')) onWake();
  };
  // the screen resized while the app runs ('screen' event): the bridge's surface (the size of the frames sent to the page, the screen the UIKit host reads) takes the new values when the guest is handed the event
  const onScreen = (next) => { Object.assign(surface, next); stats.screenChanges = (stats.screenChanges ?? 0) + 1; trace(`device: the app's screen is now ${next.width} × ${next.height} pt at ${next.scale}x, safe area ${next.safe.join('/')} (resized while it runs: not launched again)`); };
  let headlessRender = initialHeadless === true;
  const pendingCarBitmaps = new Map();
  const pendingRuntimeBitmaps = new Map();
  const hasDeferredBitmaps = () => pendingCarBitmaps.size > 0 || pendingRuntimeBitmaps.size > 0;
  let images = null, heifStats = () => null; const sentBitmaps = new Set(), seenIconLogs = new Set();
  function flushBitmaps() {
    let flushed = 0;
    for (const [id, decode] of pendingCarBitmaps) {
      pendingCarBitmaps.delete(id);
      if (sentBitmaps.has(id)) continue;
      sentBitmaps.add(id);
      const bm = decode();
      if (bm) { stats.images++; flushed++; send('imagebitmap', { id, width: bm.width, height: bm.height, rgba: bm.rgba }, [bm.rgba.buffer]); }
    }
    for (const [id, entry] of pendingRuntimeBitmaps) {
      pendingRuntimeBitmaps.delete(id);
      flushed++;
      send('bitmap', { id, width: entry.width, height: entry.height, bytesPerRow: entry.bytesPerRow, data: entry.copy.buffer }, [entry.copy.buffer]);
    }
    return flushed;
  }
  const iconTrace = (key, msg) => {
    if (!key || seenIconLogs.has(key) || seenIconLogs.size >= 300) return;
    seenIconLogs.add(key);
    trace(`[icon] ${msg}`);
  };
  const noWebCodecs = new URLSearchParams(globalThis.location?.search ?? '').get('webcodecs') === '0';
  if (noWebCodecs) trace('HEVC decoding: off (?engine-query=webcodecs=0: the run behaves as in a browser without a WebCodecs VideoDecoder; HEIF images of asset catalogs fail by name)');
  if (carBytes) {
    // a HEIF rendition is decoded by the browser's HEVC decoder (WebCodecs VideoDecoder in this Worker) when the app first looks it up: the lookup holds the
    // calling thread (images.pending, the host's waitForEmbedder) and the decode's end wakes the run; ?engine-query=webcodecs=0 runs as a browser without one
    let car = null;
    const getCar = () => {
      if (!car) {
        car = createCarAssets(carBytes, { report: (m) => trace(`assets: ${m}`), onDecoded: onWake, ...(noWebCodecs ? { heif: false } : {}) });
        let img = 0, vec = 0, glyph = 0, col = 0;
        for (const rd of car.car.renditions) {
          if (rd.type === 'image') img++; else if (rd.type === 'vector') vec++; else if (rd.type === 'vector-glyph') glyph++; else if (rd.type === 'color') col++;
        }
        iconTrace('main-car-open', `main Assets.car opened: ${car.car.facets.size} facets (${img} image, ${vec} vector, ${glyph} vector-glyph/.symbolset, ${col} color)`);
      }
      return car;
    };
    heifStats = () => (car ? car.heifStats() : { decoded: 0, alphaApproximate: 0, alphaApproximateNote: null, failed: 0, ms: 0, decoders: [], last: [] });
    images = {
      get car() { return getCar().car; },
      pending: (name, scale, dark) => getCar().pending(name, scale, dark),
      image(name, scale, dark) {
        const c = getCar(), r = c.image(name, scale, dark);
        const enc = r ? c.encoded?.(r[0]) : null;
        let bm = null, fresh = false, deferred = false;
        if (r && !sentBitmaps.has(r[0])) {
          fresh = true;
          if (headlessRender) {
            if (!enc && !pendingCarBitmaps.has(r[0])) { pendingCarBitmaps.set(r[0], () => c.bitmap(r[0])); deferred = true; }
          } else {
            sentBitmaps.add(r[0]);
            bm = enc ? null : c.bitmap(r[0]);
            if (bm) { stats.images++; send('imagebitmap', { id: r[0], width: bm.width, height: bm.height, rgba: bm.rgba }, [bm.rgba.buffer]); }
          }
        }
        const tag = `${name}|${dark ? 1 : 0}|${Math.round(scale) || 3}|${r ? 'hit' : 'miss'}`;
        if (r) {
          if (fresh || enc) iconTrace(`main-hit|${tag}`, `main-car "${name}" (${dark ? 'dark' : 'light'} @${Math.round(scale) || 3}x) -> HIT id=${r[0]} ${r[1]}x${r[2]}@${r[3]}x${enc ? ` encoded=${enc.type}` : deferred ? ' bitmap=deferred (headless)' : bm ? ' bitmap=ok' : ' bitmap=MISSING'}`);
        } else {
          iconTrace(`main-miss|${tag}`, `main-car "${name}" (${dark ? 'dark' : 'light'} @${Math.round(scale) || 3}x) -> MISS (${c.why(name, scale, dark) ?? 'not found'})`);
        }
        return r;
      },
      color: (name, dark) => getCar().color(name, dark),
      why: (name, scale, dark) => getCar().why(name, scale, dark),   // the reason of a lookup that answered nothing (UIKit's report of nil lookups)
    };
  }
  // the one event queue both hosts read: the page's events, frames when the graph asks for one (nextUpdate), else a short wait (the guest idles on a timer)
  // Input that piled up while the guest was busy is coalesced when it is pulled, as UIKit coalesces touches: a pointer move at the head of the queue is delivered as the LAST move of the same touch that follows it
  // with nothing but frame requests (and further moves of that touch) in between, then one frame; wheel events at the head are added up into one (positions of the last). A down, an up, a cancel, a move of
  // another touch or any other event ends the run and is never dropped; the order of everything else is kept. A slow drag (one move in the queue at a time) delivers every move.
  const coalesced = () => {
    const r = takeCoalesced(queue, () => performance.now() - t0); if (!r) return undefined;
    if (r.dropped || r.frames) { stats.coalesced = (stats.coalesced ?? 0) + r.dropped; stats.coalescedFrames = (stats.coalescedFrames ?? 0) + r.frames; }
    return r.event;
  };
  // A touch's next phase (down, up, cancel) waits for the frame the guest asked for after the last pointer event (on by default; ?engine-query=phaseframe=0: queued
  // phases are delivered first, as before): a press is drawn before its release is handled (input-coalesce.mjs frameBeforePhase)
  const phaseFrameOn = engineQuery.get('phaseframe') !== '0';
  let touchSinceFrame = false;
  const pullEvent = ({ nextUpdate } = {}) => {
    const hold = phaseFrameOn && frameBeforePhase(queue[0], nextUpdate, touchSinceFrame);
    const head = queue[0], e = hold ? undefined : coalesced(); if (e && INPUT_KINDS[e.kind]) { const t = Math.min(head && INPUT_KINDS[head.kind] ? head.timeMs ?? Infinity : Infinity, e.timeMs ?? Infinity); if (t < pendingInputAt) pendingInputAt = t; }
    if (e) {
      const prevDelivered = deliveredInputSeq;
      let minQueuedSeq = Infinity;
      for (const q of queue) if (INPUT_KINDS[q.kind] && Number.isInteger(q._seq) && q._seq < minQueuedSeq) minQueuedSeq = q._seq;
      if (minQueuedSeq === Infinity) deliveredInputSeq = pushedInputSeq;
      else if (Number.isInteger(e._seq)) deliveredInputSeq = Math.max(deliveredInputSeq, e._seq);
      else if (minQueuedSeq > 1) deliveredInputSeq = Math.max(deliveredInputSeq, minQueuedSeq - 1);
      if (deliveredInputSeq !== prevDelivered) framesAtInputSeq = 0;
    }
    if (tlOn) tlNote(e ? `${e.kind}${e.phase ? ` ${e.phase}` : ''}${e.kind === 'wheel' ? ` dy=${e.dy}` : ''} (asked nextUpdate ${nextUpdate})` : `none (nextUpdate ${nextUpdate}, queue ${queue.length}, hold ${hold})`);
    if (e) { deadline = undefined; if (e.kind === 'frame') { const now = performance.now(); lastFrameAt = now; frameStartAt = now; frameBeganAt = now; touchSinceFrame = false; } else if (e.kind === 'pointer') touchSinceFrame = true; return e; }
    if (closed) return { kind: 'quit' };
    const now = performance.now();
    if (frameStartAt > 0) { lastFrameDurMs *= 0.5; frameStartAt = 0; }
    else if (now - lastFrameAt > 200 && lastFrameDurMs > 0) { lastFrameDurMs = now - lastFrameAt > 600 ? 0 : lastFrameDurMs * 0.7; }
    if (nextUpdate >= 0) {
      // Adaptive frame pacing for continuous passive animations (an update asked for sooner than one interval after the first frame: frameDeadline): stays at ~60 Hz when frames are fast (<= 35 ms),
      // and adds breathing room up to 80 ms when frames are heavy so pointer/scroll input is not starved behind back-to-back redraws.
      const adaptiveInterval = headlessRender
        ? (deliveredInputSeq > framedInputSeq ? 0
          : (down.size > 0 || queue.some((q) => INPUT_KINDS[q.kind]) || (framesAtInputSeq < 2 && now - lastInputAt < 80)) ? FRAME_INTERVAL_MS
          : HEADLESS_FRAME_INTERVAL_MS)
        : (userInteracting() ? FRAME_INTERVAL_MS : Math.min(80, Math.max(FRAME_INTERVAL_MS, lastFrameDurMs * 0.45)));   // interactive input: one frame per display refresh (~60 Hz), no throttling
      if (deadline === undefined) {
        const freshInputFrame = !headlessRender && deliveredInputSeq > framedInputSeq && nextUpdate * 1000 < 1 && now - lastFrameAt >= 8;
        const paced = !headlessRender && !freshInputFrame && vsyncLive();
        deadline = freshInputFrame ? now
          : paced ? vsyncDeadline(now, nextUpdate, stats.frames, lastFrameAt, adaptiveInterval, vs.at, vs.interval)
          : (headlessRender && adaptiveInterval === 0 && nextUpdate * 1000 < 1 ? now : frameDeadline(now, nextUpdate, stats.frames, lastFrameAt, adaptiveInterval));
        // a frame waiting for a refresh is begun by that refresh's message (vsync(), posted after the page's animation-frame callbacks, so input they send comes
        // first); the guest's own timer is a fallback half a refresh later (a late or missing message). Only when an event can end the guest's wait (wakeable).
        deadlineSlack = paced && wakeable() && deadline > now + nextUpdate * 1000 ? vs.interval / 2 : 0;
        stats.pacing ??= { display: 0, timer: 0 }; stats.pacing[paced ? 'display' : 'timer']++;
      }
      if (now >= deadline) {
        if (hold) { if (!stats.phaseFrames) trace(`touch phases: the frame the app asks for after a touch event is drawn before the touch's next phase is delivered (?engine-query=phaseframe=0: queued phases first)`); stats.phaseFrames = (stats.phaseFrames ?? 0) + 1; }
        if (tlOn) tlNote('frame due');
        touchSinceFrame = false; deadline = undefined; lastFrameAt = now; frameStartAt = now; frameBeganAt = now; stats.events.frame++; return { kind: 'frame', timeMs: now - t0 }; }
    }
    if (!queue.some((q) => INPUT_KINDS[q.kind])) {
      const animating = typeof nextUpdate === 'number' && nextUpdate >= 0 && nextUpdate < 0.25;
      const sig = `${stats.frames}:${deliveredInputSeq}:${framedInputSeq}:${animating ? 1 : 0}:${stats.lifecycle ?? ''}`;
      if (sig !== lastIdleSig) {
        lastIdleSig = sig;
        send('idle', { frames: stats.frames, inputSeq: deliveredInputSeq, framedInputSeq, animating, lifecycle: stats.lifecycle ?? null });
      }
    }
    stats.events.wait++;
    // while input arrives the poll is short (INPUT_WAIT_MS) unless an event ends the guest's wait anyway (wakeable: the event wake runs and the host's loop polls on a
    // timer it recognizes), when a short poll only costs guest work and begins frames on its own time instead of the refresh's
    const idle = (down.size > 0 || now - lastInputAt < INPUT_HOLD_MS) && !wakeable() ? INPUT_WAIT_MS : IDLE_WAIT_MS;
    const ms = Math.max(1, Math.min(idle, nextUpdate >= 0 && deadline !== undefined ? deadline + deadlineSlack - now : idle));
    if (tlOn) tlNote(`wait ${ms.toFixed(1)} (deadline in ${deadline === undefined ? '-' : (deadline - now).toFixed(1)}, slack ${deadlineSlack.toFixed(1)}, vsync ${vsyncLive() ? (now - vs.at).toFixed(1) + ' ago' : 'off'})`);
    if (inputWakeOn) networkCtx?.dispatchEmbedderWait?.(process, ms);   // the pump's next poll is a timer an event may bring forward (wakeGuest)
    return { kind: 'wait', ms };
  };
  const form = frameFormat(frames), formSaid = new Set();
  const sayForm = (f, what) => { if (formSaid.has(f)) return; formSaid.add(f); if (f === 'binary' || form === 'binary' || frames) trace(`frames: ${f === 'binary' ? 'the binary draw list (written by the guest into a buffer, transferred to the page as bytes, decoded there; no JSON)' : 'JSON text'} from ${what}${f !== form ? ` (this page asked for ${form === 'binary' ? 'the binary draw list: the app\'s UI libraries do not offer it' : 'text'})` : ''}`); };
  // when this frame's work began (the guest was handed its `frame` event) and when it is posted, on the epoch clock (performance.timeOrigin + now), and the
  // guest's waits since the previous frame: the page's frame timeline (tools/measure-ui.mjs --timeline) reads them; three numbers a frame
  let frameBeganAt = 0, waitsAtLastFrame = 0;
  const tlOn = engineQuery.get('frametl') === '1', tl = [];   // ?engine-query=frametl=1: every answer to the guest's event poll since the previous frame, with its time (ms on this Worker's clock), sent with the frame (tools/frame-timeline.mjs --polls)
  const tlNote = (what) => { if (tl.length < 400) tl.push([+performance.now().toFixed(1), what]); };
  const frameTimes = () => { const o = performance.timeOrigin, w = stats.events.wait - waitsAtLastFrame; waitsAtLastFrame = stats.events.wait; return { beganAt: frameBeganAt ? o + frameBeganAt : null, postedAt: o + performance.now(), waits: w, ...(tlOn ? { polls: tl.splice(0), ...(process?.sched ? { sched: { ...process.sched } } : {}) } : {}) }; };
  const recordFrameDuration = () => { if (frameStartAt > 0) { lastFrameDurMs = Math.max(0, performance.now() - frameStartAt); frameStartAt = 0; } };
  const presentFrame = (json, timeMs, p, what) => {
    recordFrameDuration();
    if (!stats.frames) { stats.firstFrameMs = performance.now() - t0; stats.firstFrameSteps = steps(p); onPhase('first frame', p); }
    sayForm('text', what); stats.frameFormat = 'text';
    stats.frames++; stats.lastFrameBytes = json.length;
    framedInputSeq = deliveredInputSeq; framesAtInputSeq++;
    if (headlessRender) {
      lastFrameAt = performance.now();
      send('frame', { rawJson: json, headless: true, deferredBitmaps: hasDeferredBitmaps(), unsupported: [], nextUpdate: null, width: surface.width, height: surface.height, frameNumber: stats.frames, renderMs: 0, timeMs, steps: steps(p), inputAt: recordLatency(), inputSeq: deliveredInputSeq, framedInputSeq, lifecycle: stats.lifecycle ?? null });
      return false;
    }
    let frame; try { frame = JSON.parse(json); } catch (error) { throw new Error(`${what}: the op stream is not JSON (${error.message}): ${json.slice(0, 80)}`); }
    if (Array.isArray(frame)) frame = { commands: frame };
    send('frame', { unsupported: [], nextUpdate: null, ...frame, width: surface.width, height: surface.height, frameNumber: stats.frames, renderMs: 0, timeMs, steps: steps(p), inputAt: recordLatency(), inputSeq: deliveredInputSeq, framedInputSeq, lifecycle: stats.lifecycle ?? null });
    return false;
  };
  // the binary draw list: the bytes (a copy the host made) are transferred as they are; the page decodes them into the frame above
  const presentBinary = (bytes, timeMs, p, what) => {
    recordFrameDuration();
    if (!stats.frames) { stats.firstFrameMs = performance.now() - t0; stats.firstFrameSteps = steps(p); onPhase('first frame', p); }
    sayForm('binary', what); stats.frameFormat = 'binary';
    stats.frames++; stats.lastFrameBytes = bytes.byteLength;
    framedInputSeq = deliveredInputSeq; framesAtInputSeq++;
    if (headlessRender) lastFrameAt = performance.now();
    const buffer = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength ? bytes.buffer : bytes.slice().buffer;
    send('frame', { binary: buffer, ...(headlessRender ? { headless: true, deferredBitmaps: hasDeferredBitmaps() } : {}), width: surface.width, height: surface.height, frameNumber: stats.frames, renderMs: 0, timeMs, steps: steps(p), inputAt: recordLatency(), inputSeq: deliveredInputSeq, framedInputSeq, lifecycle: stats.lifecycle ?? null, ...frameTimes() }, [buffer]);
    return false;
  };
  const binaryFrames = form === 'binary';
  const lifecycle = (name) => { if (!stats.lifecycle) { stats.lifecycle = name; trace(`app lifecycle: ${name} (its main loop is the first to ask for events)`); } };
  const hle = {
    name: '/lab/swiftui-host',
    create(p, ctx, libSystem) {
      process = p; p.inputActive = inputActive; p.userInteracting = userInteracting; if (tlOn) p.schedTrace = tlNote;
      // what abi/host/roots.mjs hostAdditions() installs before the bridge: libSystem functions the open CoreFoundation / SwiftUI call (where libSystem lacks them), the foundation front's
      // NSURLSession's transport (foundation/host-additions/network-host.mjs) over the Worker's fetch transport (net-transport.mjs); installed before installFoundationHost, which
      // then keeps it. Each event of a request wakes the sliced launcher (a dispatch worker of the app waits for it in lab_net_next).
      ctx.labNetworkNotify = onWake; networkCtx = ctx;
      if (!('lab_net_start' in libSystem.lib)) Object.assign(libSystem.lib, installNetworkHost(libSystem, ctx, p, transport));
      // WebSocket tasks: lab_ws_* over the Worker's WebSocket transport, unless the engine's own host already provides them
      if (!('lab_ws_open' in libSystem.lib)) Object.assign(libSystem.lib, installWebSocketHost(libSystem, ctx, p, wsTransport));
      installLibSystemAdditions(libSystem, ctx, p); installFoundationHost(libSystem, ctx, p);
      // host services: key-value store for @AppStorage (the Worker keeps it per bundle id, see container-store.mjs), open URL (listed, never followed), text input (the page owns the DOM input), the app's language
      const services = createHostServices({
        storage, languages, onOpenURL: (url) => { trace(`the app asked to open ${url} (listed, not opened)`); return true; },
        textInput: { focus: (id, rect, options, text) => send('textinput', { op: 'focus', id, rect, options, text }), blur: (id) => send('textinput', { op: 'blur', id }) },
      });
      return swiftuiHost(p, ctx, libSystem, {
        surface, textMetrics, services, images, onScreen,
        events: (a) => {
          if (!stats.lifecycle && launchURL) {
            push({ kind: 'openURL', url: launchURL });
            onSwiftUILaunchURL(launchURL);
          }
          lifecycle('SwiftUI (App.main)');
          return pullEvent(a);
        },
        onFrame: (json, timeMs) => presentFrame(json, timeMs, p, 'swiftui_host_present'),
        ...(binaryFrames ? { onBinaryFrame: (bytes, timeMs) => presentBinary(bytes, timeMs, p, 'swiftui_host_present_binary') } : {}),
        trace: (name) => { if (name === 'surface' && !stats.surfaceAsked) { stats.surfaceAsked = true; stats.surfaceMs = performance.now() - t0; stats.surfaceSteps = steps(process); onPhase('App.main', process); } if (name === 'measure_text') stats.measureCalls++; },
      });
    },
  };
  // the first thing the guest gets is a frame event at t = 0 (it renders on `frame`)
  push({ kind: 'frame', timeMs: 0 });
  // a UIKit-lifecycle app's host: the same queue and frame path; what it reports (pasteboard, haptics, unsupported APIs) goes to the trace and the diagnostics
  const uikitEvents = [];
  const hles = [hle, ...(uikitHle ? uikitHle({
    launchURL,
    textMetrics, images, surface: () => ({ width: surface.width, height: surface.height, scale: surface.scale, scheme: surface.scheme, safe: surface.safe }), onScreen,
    events: (a) => { lifecycle('UIKit (UIApplicationMain)'); return pullEvent(a); },
    // fonts the app registers at run time (CoreText's font manager, UIAppFonts): loaded from their bytes as web fonts in this Worker (measuring) and, by the page, in the
    // document (painting), under the same lab family; a font the browser refuses is reported by the UIKit host and falls back to the system text style
    fonts: textMetrics?.registerFont ? {
      register: (desc, bytes) => {
        const h = textMetrics.registerFont(desc, bytes);
        if (h.status === 'loaded' || h.status === 'loading') {
          const copy = bytes.slice(); stats.fonts.loaded++;
          send('font', { op: 'register', family: h.family, names: [desc.postscript, desc.full, desc.family], desc: { ...desc }, bytes: copy.buffer }, [copy.buffer]);
          trace(`font ${desc.postscript} (${desc.origin}): its ${bytes.length} bytes loaded as the web font "${h.family}" for measuring and drawing (names: ${[desc.postscript, desc.full, desc.family].filter(Boolean).join(', ')})`);
        } else if (h.status === 'error') stats.fonts.refused++; else stats.fonts.notLoaded++;
        return h;
      },
      unregister: (names) => { textMetrics.unregisterFont?.(names); send('font', { op: 'unregister', names }); },
    } : undefined,
    createCarAssets: (bytes, opts) => createCarAssets(bytes, { ...opts, ...(noWebCodecs ? { heif: false } : {}) }),   // the catalog reader for the catalogs of embedded frameworks (uikit_host_car_open / _image / _color): given here, never found by a probing import
    wake: onWake,   // a HEIF image of such a catalog decoded: the waiting thread runs again
    onFrame: (json, timeMs, p) => presentFrame(json, timeMs, p, 'uikit_host_present'),
    ...(binaryFrames ? { onBinaryFrame: (bytes, timeMs, p) => presentBinary(bytes, timeMs, p, 'uikit_host_present_binary') } : {}),
    // the app's own launch screen (Info.plist's launch storyboard or UILaunchScreen), laid out by UIKit before the application delegate exists and handed over on its own channel: shown in place of the page's splash
    // until the app's first frame; it is not one of the app's frames (not counted, no first-frame timing)
    onLaunchScreen: (json) => { stats.launchScreens = (stats.launchScreens ?? 0) + 1; if (headlessRender) { send('frame', { rawJson: json, headless: true, unsupported: [], nextUpdate: null, launchScreen: true, width: surface.width, height: surface.height, frameNumber: 0, renderMs: 0, timeMs: performance.now() - t0 }); return; } let frame; try { frame = JSON.parse(json); } catch (error) { throw new Error(`uikit_host_launch_screen: the op stream is not JSON (${error.message}): ${json.slice(0, 80)}`); } if (Array.isArray(frame)) frame = { commands: frame }; send('frame', { unsupported: [], nextUpdate: null, ...frame, launchScreen: true, width: surface.width, height: surface.height, frameNumber: 0, renderMs: 0, timeMs: performance.now() - t0 }); },
    // WKWebView: the page's own browser in a sandboxed iframe (page/web-views.mjs); every op is a message to the page, which reports navigation back as `web` events
    webViews: {
      ...Object.fromEntries(['create', 'load', 'frame', 'back', 'forward', 'reload', 'stop', 'close'].map((op) => [op, (id, a, b) => {
        const m = { op, id, ...(op === 'create' || op === 'frame' ? { rect: a } : op === 'load' ? { url: a, method: b } : {}) };
        if (op === 'load' && b && b !== 'GET') { trace(`web view #${id}: a ${b} request cannot be sent by an iframe: loaded as GET (the body is not sent)`); }
        send('webview', m); return true;
      }])),
      // an HTML string: with a file URL as the base (the app's bundle), its relative references are served from the read-access directory; any other base is a <base> in the page
      html: (id, html, baseURL, readAccess) => {
        const base = typeof baseURL === 'string' && /^file:/i.test(baseURL) ? toPath(baseURL) : null;
        if (base === null) { send('webview', { op: 'html', id, html, baseURL }); return true; }
        if (!appFiles) { trace(`web view #${id}: an HTML string with the app's directory ${base} as its base: the app's files are not available to this embedder (nothing is served)`); return false; }
        return showAppDocument(id, { html, baseDir: /\/$/.test(baseURL) ? base : base.slice(0, base.lastIndexOf('/')) || '/', readAccess: readAccess || (/\/$/.test(baseURL) ? base : base.slice(0, base.lastIndexOf('/')) || '/'), url: baseURL, kind: 'HTML string with an app directory as its base' });
      },
      // loadFileURL:allowingReadAccessToURL: -- the document was read by UIKit in the app; its relative references come from the app's bundle files inside the read access
      file: (id, a) => {
        const path = toPath(a.path) ?? toPath(a.url); if (path === null) return false;
        if (!appFiles) { trace(`web view #${id}: loadFileURL ${path}: the app's files are not available to this embedder (nothing is served)`); return false; }
        return showAppDocument(id, { html: a.html ?? '', baseDir: path.slice(0, path.lastIndexOf('/')) || '/', readAccess: a.readAccess || path, url: a.url ?? path, kind: 'file' });
      },
    },
    // run-time pixels for the painter's `bitmap` op (generic path; the contract with the UIKit host is still to be written): bitmaps.present(id, { width, height, bytesPerRow?, data }) copies the
    // bytes ONCE (they may be a view of the guest memory) into a buffer that is TRANSFERRED to the page before the frame that uses it; bitmaps.release(id) frees them there.
    bitmaps: {
      present: (id, { width, height, bytesPerRow = width * 4, data }) => {
        const copy = new Uint8Array(data.length ?? data.byteLength); copy.set(data);
        if (headlessRender) { pendingRuntimeBitmaps.set(id, { width, height, bytesPerRow, copy }); return; }
        send('bitmap', { id, width, height, bytesPerRow, data: copy.buffer }, [copy.buffer]);
      },
      release: (id) => {
        const hadPending = pendingRuntimeBitmaps.delete(id);
        if (headlessRender && hadPending) return;
        send('bitmap', { id, release: true });
      },
    },
    // UIActivityViewController: a share request shown to the user on the page (page/share-requests.mjs); the user's answer comes back as a `share` event
    share: (id, request) => { trace(`share request #${id}: shown to the user on the page`); send('share', { id, ...request }); return true; },
    // UIApplication openURL: and SFSafariViewController: shown to the user as a request on the page, never opened silently; the app is told it was not opened
    openURL: (url) => { trace(`the app asked to open ${url}: shown to the user on the page as a request, not opened`); send('openurl', { url }); return false; },
    onEvent: (kind, detail) => {
      uikitEvents.push({ kind, detail });
      if (uikitEvents.length > 512) uikitEvents.splice(0, uikitEvents.length - 512);
      if (kind === 'icon') {
        iconTrace(detail?.key ?? detail?.msg, detail?.msg ?? '');
      } else {
        trace(`uikit ${kind}: ${typeof detail === 'string' ? detail : JSON.stringify(detail).slice(0, 300)}`);
        if (kind === 'symbolPlaceholder') iconTrace(`uikit-sym|${detail?.name ?? ''}`, `UIImage(systemName: "${detail?.name ?? ''}") -> SF Symbol placeholder (default fallback)`);
        else if (kind === 'imageLookupNil') iconTrace(`uikit-nil|${detail?.api ?? ''}|${detail?.name ?? ''}|${detail?.bundle ?? ''}`, `${detail?.api ?? 'image lookup'} "${detail?.name ?? ''}" in ${detail?.bundle ?? '?'} -> NIL (${detail?.reason ?? 'unknown'})`);
      }
      if (kind === 'orientationRequest') send('orientation-request', detail);
    },   // the app asked to rotate (requestGeometryUpdate): the page rotates its device
  }) : [])];
  Object.defineProperty(stats, 'heif', { enumerable: true, get: heifStats });   // the main catalog's HEIF images: decoded, failed, by which decoder (the run's report)
  const isAnimating = () => !closed && ((performance.now() - lastFrameAt < 600) || (deadline !== undefined));
  return { hle, hles, uikitEvents, push, vsync, userInteracting, isAnimating, get networkLog() { return networkCtx?.labNetworkLog ?? []; }, close() { closed = true; pendingCarBitmaps.clear(); pendingRuntimeBitmaps.clear(); wake?.(); onWake(); }, stats, timeMs: () => (process ? process.now() : performance.now()) - t0, setWake(fn) { wake = fn; }, setAppFiles(f) { appFiles = f; }, flushBitmaps, get headless() { return headlessRender; }, setHeadless(enabled) { headlessRender = enabled === true; const flushedBitmaps = headlessRender ? 0 : flushBitmaps(); return { headlessRender, flushedBitmaps }; } };
}
