// The guest memory census: where the guest's address buffer went, read from outside, when a run's report is built (a stop, a crash, an exit) and never during normal execution.
// It answers: how big the buffer is and its ceiling; how much is mapped, by kind (images, malloc arenas, malloc large blocks, mmap and vm regions, thread stacks, other); how much is
// live in the heap and how much is freed but kept (small free lists, medium class lists, the large cache, the aligned cache, freeRegions); the top size classes by live bytes;
// the threads; and the host-side lists that are large (counts only).
//
// Cost and bounds (docs: NOTES-FOR-LAB-UI.md "Guest memory census"): the heap walk reads the 16-byte header of every block of every malloc arena (arena blocks are contiguous: size, mark, flag),
// straight from the memory's own typed array, with no allocation per block: its extra memory is four typed arrays of one entry per 16-byte size step below 256 KiB (about 256 KiB), whatever the
// heap holds. Measured (Node, one core): 8 to 10 ns per block, so a heap of 100 million 16-byte blocks (3.2 GiB, nearly the whole 4 GiB buffer) is read in 0.8 s with under 3 MiB of JavaScript heap
// growth. The walk stops at `maxBlocks` (default 64 million) or `budgetMs` (default 1500) and SAYS so (walk.capped); the totals that come from counters (heap.live, blocks, peak) and from the
// allocator's own lists stay exact, only the per-size-class numbers and the small free lists are then those of the part walked.
// Exactness. In a shared memory (parallel guest Workers) the heap's counters, the arena cursor and the small free lists are in the shared heap state (HS.*) and are read from it: exact for the whole
// process. The medium class lists, the large cache and the aligned cache are JavaScript state of the Worker that owns the process (the parallel Workers' Wasm serves only the small classes and
// asks this Worker for the rest): they are that Worker's view, which is the whole of them. The census runs when the guest threads are stopped; a parallel Worker still running would
// make the walk see blocks as they change (the numbers are then a moving snapshot, said in notes).
import { WASM_HEAP_MAX } from '../engine/wasm-host.js';
import { HEAP_LARGE, HEAP_USED, HEAP_FREE, PAGE, IMAGE_BASE } from './process.js';

const STEPS = HEAP_LARGE >> 4;   // size steps of an arena block: 16 B .. 256 KiB
const KINDS = ['images', 'arenas', 'large', 'mmap', 'stacks', 'other'];
export const LIST_MIN = 1000;   // a host-side list is named in the census from this many entries on

/** The kind of a mapped region, by the name the allocator, the loader and the mmap family give it (`images`: the loader's images' address ranges as sorted [start, end] pairs). */
export function regionKind(r, images = null) {
  const name = r.name ?? '';
  if (name === 'malloc (arena)') return 'arenas';
  if (name === 'malloc (large)') return 'large';
  if (/^(mmap|vm_|mach_vm)/.test(name)) return 'mmap';
  if (name === 'stack (main thread)' || /^\[anon:(stack_and_tls|thread signal stack)/.test(name)) return 'stacks';
  if (images && inRanges(images, r.start)) return 'images';
  return 'other';
}
function inRanges(ranges, at) {   // ranges: [start, end] pairs sorted by start
  let lo = 0, hi = ranges.length - 1;
  while (lo <= hi) { const mid = (lo + hi) >> 1, [s, e] = ranges[mid]; if (at < s) hi = mid - 1; else if (at >= e) lo = mid + 1; else return true; }
  return false;
}

/** The block of a `malloc (large)` region: it is placed at the region's first multiple of its alignment (a power of two, 32 and up) past 16 bytes with its header just below, so the header is at
 *  region + alignment - 16. The candidates are tried smallest alignment first and accepted only where the allocator's own tables know a block (largeRegions: large blocks, alignedOf: aligned ones)
 *  and the header is valid (mark, flag, a size that fits the region): bytes left by an earlier use of the memory never pass for a header. Returns { size, mark, flag } or null. */
function largeBlockOf(u32, base, r, heap) {
  for (let align = 32; align <= 1 << 30 && align < r.end - r.start; align *= 2) {
    const header = r.start + align - 16, i = (header - base) >>> 2;
    if (header + 16 > r.end || !(heap.largeRegions.has(header + 16) || heap.alignedOf.has(header + 16))) continue;
    const mark = u32[i + 2], flag = u32[i + 3];
    if ((mark !== HEAP_USED && mark !== HEAP_FREE) || flag > 1) continue;
    const size = u32[i] + u32[i + 1] * 4294967296;
    if (size >= 16 && size % 16 === 0 && header + 16 + size <= r.end) return { size, mark, flag, align };
  }
  return null;
}

/** Adds named list sizes (an embedder's lists: the page's UI event list, the network log...) to a census; only the ones with LIST_MIN entries or more are kept, largest first. */
export function addHostLists(census, lists) {
  const all = [...(census.hostLists ?? []), ...Object.entries(lists ?? {}).map(([name, count]) => ({ name, count: Number(count) }))];
  census.hostLists = all.filter(l => l.count >= LIST_MIN).sort((a, b) => b.count - a.count).slice(0, 12);
  return census;
}

/**
 * The census of `process`: { buffer, mapped, freeRegions, heap, free, classes, walk, threads, hostLists, notes }. Read-only; allocates nothing proportional to the heap.
 * Options: dyld (to name the image regions), top (size classes listed, default 10), maxBlocks, budgetMs (the walk's bounds), now (a clock, for tests).
 */
export function memoryCensus(process, { dyld = null, top = 10, maxBlocks = 64e6, budgetMs = 1500, now = () => performance.now() } = {}) {
  const t0 = now(), mem = process.memory, heap = process.heap ?? null, tier = mem.tier, shared = mem.shared === true;
  const notes = [];
  // ---- the buffer and the mapped regions by kind
  const images = dyld?.images?.length ? dyld.images.map(i => [i.start, i.end]).filter(([s, e]) => Number.isFinite(s) && e > s).sort((a, b) => a[0] - b[0]) : null;
  const mapped = { total: 0, regions: process.regions.length, kinds: Object.fromEntries(KINDS.map(k => [k, { bytes: 0, regions: 0 }])) };
  const arenas = [], larges = [];
  for (const r of process.regions) {
    const kind = regionKind(r, images), k = mapped.kinds[kind], bytes = r.end - r.start;
    k.bytes += bytes; k.regions++; mapped.total += bytes;
    if (kind === 'arenas') arenas.push(r); else if (kind === 'large') larges.push(r);
  }
  if (!images) notes.push('image regions are not told apart from other regions (no loader at hand): they are counted as other');
  const freeRegions = { ranges: process.freeRegions.length, bytes: process.freeRegions.reduce((a, f) => a + f.end - f.start, 0) };
  const buffer = { size: mem.size, ceiling: mem.maxBytes, shared, translated: !!tier, addressWindowEnd: Math.max(0, (process.nextMap ?? IMAGE_BASE) - IMAGE_BASE) };

  // ---- the heap's own counters
  const counters = { live: heap?.live ?? 0, blocks: heap?.blocks ?? 0, peak: heap?.peak ?? 0 };
  const cursor = heap ? { at: heap.arena, end: heap.arenaEnd } : { at: 0, end: 0 };
  const out = {
    buffer, mapped, freeRegions,
    heap: { ...counters, headerBytes: 16 * counters.blocks, arenas: arenas.length, uncarvedBytes: 0, source: shared && tier?.heapStateAt ? 'the shared heap state' : 'this Worker' },
    free: { small: { blocks: 0, bytes: 0 }, medium: { blocks: 0, bytes: 0, classes: 0 }, large: { blocks: 0, bytes: 0, buckets: 0 }, aligned: { blocks: 0, bytes: 0, keys: 0 }, blocks: 0, bytes: 0 },
    classes: [], walk: null, threads: null, hostLists: [], notes,
  };
  if (!heap) { out.walk = { arenas: 0, blocks: 0, capped: false, ms: now() - t0 }; notes.push('the heap was never used'); }

  // ---- freed but kept: the allocator's own lists (exact, no walk)
  if (heap) {
    const f = out.free;
    heap.classes.forEach((list, step) => { if (!list?.length) return; const size = step * 16, into = size <= WASM_HEAP_MAX ? f.small : f.medium; into.blocks += list.length; into.bytes += list.length * size; if (into === f.medium) f.medium.classes++; });
    for (const [size, list] of heap.large) { if (!list.length) continue; f.large.blocks += list.length; f.large.bytes += list.length * size; f.large.buckets++; }
    for (const [key, list] of heap.aligned) { if (!list.length) continue; const size = Number(key.split(':')[1]); f.aligned.blocks += list.length; f.aligned.bytes += list.length * size; f.aligned.keys++; }
  }

  // ---- the walk: arena blocks by size step (typed arrays, no object per block); large regions one block each
  let walk = null;
  if (heap) {
    const u32 = new Uint32Array(mem.buffer), base = mem.base, liveN = new Float64Array(STEPS + 1), freeN = new Float64Array(STEPS + 1);
    const w = walk = { arenas: arenas.length, arenasWalked: 0, blocks: 0, bytes: 0, arenaBytes: arenas.reduce((a, r) => a + (r.end - r.start), 0), capped: false, why: null, stopped: [], ms: 0 };
    const liveBig = new Map(), live = { blocks: 0, bytes: 0 }, free = { blocks: 0, bytes: 0, small: { blocks: 0, bytes: 0 }, medium: { blocks: 0, bytes: 0 } };
    let slack = 0, uncarved = 0, sinceClock = 0;
    outer: for (const r of arenas) {
      const isCurrent = cursor.at >= r.start && cursor.at <= r.end && cursor.end <= r.end && cursor.end > r.start;
      const limit = isCurrent ? cursor.at : r.end;
      let at = r.start;
      if (isCurrent) uncarved += r.end - cursor.at;
      for (;;) {
        if (at + 16 > limit) break;
        if (w.blocks >= maxBlocks) { w.capped = true; w.why = `${maxBlocks} blocks`; break outer; }
        if (++sinceClock === 65536) { sinceClock = 0; if (now() - t0 > budgetMs) { w.capped = true; w.why = `${budgetMs} ms`; break outer; } }
        const i = (at - base) >>> 2, mark = u32[i + 2];
        if (mark !== HEAP_USED && mark !== HEAP_FREE) { if (!(isCurrent && at === cursor.at) && mark !== 0) w.stopped.push({ at, reason: 'not a block header' }); break; }
        const size = u32[i] + u32[i + 1] * 4294967296;
        if (size < 16 || size % 16 !== 0 || at + 16 + size > r.end) { w.stopped.push({ at, reason: `a block of ${size} bytes does not fit its arena` }); break; }
        const step = size >> 4;
        if (mark === HEAP_USED) { live.blocks++; live.bytes += size; if (step <= STEPS) liveN[step]++; else liveBig.set(size, (liveBig.get(size) ?? 0) + 1); }
        else { free.blocks++; free.bytes += size; const k = size <= WASM_HEAP_MAX ? free.small : free.medium; k.blocks++; k.bytes += size; if (step <= STEPS) freeN[step]++; }
        w.blocks++; at += 16 + size;
      }
      w.arenasWalked++; w.bytes += at - r.start;
      if (!isCurrent && at < r.end) slack += r.end - at;
    }
    // the large regions: one block each
    const large = { live: { blocks: 0, bytes: 0 }, free: { blocks: 0, bytes: 0 }, unreadable: 0, aligned: { live: 0, free: 0 } };
    const bigFree = new Map();
    for (const r of larges) {
      const b = largeBlockOf(u32, base, r, heap);
      if (!b) { large.unreadable++; continue; }
      if (b.mark === HEAP_USED) { large.live.blocks++; large.live.bytes += b.size; liveBig.set(b.size, (liveBig.get(b.size) ?? 0) + 1); }
      else { large.free.blocks++; large.free.bytes += b.size; bigFree.set(b.size, (bigFree.get(b.size) ?? 0) + 1); }
    }
    out.walk = w; w.ms = now() - t0; w.large = large; w.live = live; w.freeInArenas = free; w.slackBytes = slack;
    out.heap.uncarvedBytes = uncarved; out.heap.slackBytes = slack;
    // the small free lists of the translated tier (linked lists in the heap state) are the free-marked small blocks of the walk; without the tier the JavaScript lists above hold them
    if (tier?.heapStateAt) { out.free.small = { ...free.small }; out.free.smallFrom = w.capped ? 'the heap walk, the part read' : 'the heap walk'; }
    else out.free.smallFrom = 'the allocator\'s own lists';
    out.free.blocks = out.free.small.blocks + out.free.medium.blocks + out.free.large.blocks + out.free.aligned.blocks;
    out.free.bytes = out.free.small.bytes + out.free.medium.bytes + out.free.large.bytes + out.free.aligned.bytes;
    // the heap as the walk found it, next to the counters: the live numbers include the large blocks
    out.heap.walkedLive = { blocks: live.blocks + large.live.blocks, bytes: live.bytes + large.live.bytes };
    if (!w.capped && !w.stopped.length && !large.unreadable) {
      if (out.heap.walkedLive.blocks !== counters.blocks || out.heap.walkedLive.bytes !== counters.live) notes.push(`the heap walk found ${out.heap.walkedLive.blocks} live blocks / ${out.heap.walkedLive.bytes} bytes but the heap's counters say ${counters.blocks} / ${counters.live}: the counters or the headers are not consistent (a block freed by a parallel Worker during the census, or a corrupted header)`);
      const listed = f => f.medium.blocks + f.large.blocks + f.aligned.blocks + (tier?.heapStateAt ? 0 : f.small.blocks);
      const walkedFree = free.medium.blocks + large.free.blocks + (tier?.heapStateAt ? 0 : free.small.blocks);
      if (listed(out.free) !== walkedFree) notes.push(`the allocator's free lists hold ${listed(out.free)} freed blocks above the translated tier's small classes but the walk found ${walkedFree} with the free mark`);
    }
    if (w.stopped.length) notes.push(`the walk stopped inside an arena at ${w.stopped.length} place(s) where the bytes are not a block header (first at 0x${w.stopped[0].at.toString(16)}: ${w.stopped[0].reason}): the heap is corrupted there or the arena is being changed`);
    if (large.unreadable) notes.push(`${large.unreadable} large region(s) hold no block header the census could read (the numbers for large blocks leave them out)`);
    if (w.capped) notes.push(`the heap walk was CAPPED at ${w.why} after ${w.blocks} blocks (${w.arenasWalked} of ${w.arenas} arenas, ${w.bytes} of ${w.arenaBytes} bytes): the size classes and the small free lists below are those of the part walked; the live bytes, blocks and peak are the allocator's counters (exact)`);
    if (shared) notes.push('shared memory: the heap counters, the arena cursor and the small free lists are read from the shared heap state; the medium, large and aligned lists belong to the Worker that owns the process, which serves every such allocation; a guest Worker still running would make the walk a moving snapshot');
    // the top size classes by live bytes
    const rows = [];
    for (let step = 1; step <= STEPS; step++) if (liveN[step] || freeN[step]) rows.push({ size: step * 16, live: liveN[step], free: freeN[step] });
    for (const [size, n] of liveBig) rows.push({ size, live: n, free: bigFree.get(size) ?? 0, large: true });
    out.classes = rows.map(r => ({ ...r, liveBytes: r.live * r.size })).filter(r => r.live > 0).sort((a, b) => b.liveBytes - a.liveBytes || a.size - b.size).slice(0, top);
    out.classesDistinct = rows.filter(r => r.live > 0).length;
  }

  // ---- threads, and the host-side lists that grew large
  const threads = [...(process.threads?.threads?.values() ?? [])];
  out.threads = { total: threads.length, ended: threads.filter(t => t.state === 'done').length };
  const lists = [];
  for (const [owner, obj] of [['ctx', process.ctx], ['process', process]]) {
    if (!obj) continue;
    for (const key of Object.keys(obj)) {
      let v; try { v = obj[key]; } catch { continue; }
      const n = Array.isArray(v) ? v.length : v instanceof Map || v instanceof Set ? v.size : -1;
      if (n >= LIST_MIN && !(owner === 'process' && (key === 'regions' || key === 'freeRegions'))) lists.push({ name: `${owner}.${key}`, count: n });
    }
  }
  out.hostLists = lists.sort((a, b) => b.count - a.count).slice(0, 12);
  out.ms = now() - t0;
  return out;
}
