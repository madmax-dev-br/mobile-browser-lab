// A stall report: when a run ends with the main thread waiting and nothing making progress, what each thread waits for, who holds it, and the chain of waits
// from the main thread (main waits for a queue, the queue's block runs on thread T, T waits for ...), ending at a thread that runs, at a wait nobody holds,
// or back at a thread already in the chain (a cycle: a deadlock). Read from the engine's own wait records (engine/threads.js wait `on`); no guest code runs.
// The instruction rate over the last seconds comes from the samples the sliced launcher keeps (macho/launch.js sampleProgress).

export const STALL_WINDOW_MS = 10000;   // the recent window: the rate the summary reports, and how long the main thread must have waited before a stall is named
export const STALL_RATE = 0.5e6;        // instructions per second under which the other threads count as making no progress (timed wake-ups only)

/** progress samples: [hostMs, instructions], at most one every SAMPLE_MS, the last SAMPLE_KEEP of them */
const SAMPLE_MS = 500, SAMPLE_KEEP = 2 * STALL_WINDOW_MS / SAMPLE_MS;
export function sampleProgress(process, steps, now = performance.now()) {
  const s = process.stepSamples ??= [];
  if (s.length && now - s[s.length - 1][0] < SAMPLE_MS) return;
  s.push([now, steps]); if (s.length > SAMPLE_KEEP) s.splice(0, s.length - SAMPLE_KEEP);
}
/** The instructions run over the last `windowMs` (or as much of it as was sampled): { ms, instructions, rate } (rate in instructions per second), or null. */
export function recentRate(process, steps, now = performance.now(), windowMs = STALL_WINDOW_MS) {
  const s = process?.stepSamples; if (!s?.length) return null;
  let from = s[0]; for (const x of s) { if (now - x[0] >= windowMs) from = x; else break; }
  const ms = now - from[0]; if (ms < 1000) return null;
  const instructions = Math.max(0, steps - from[1]);
  return { ms: Math.round(ms), instructions, rate: (instructions * 1000) / ms };
}

const name = t => (t.main ? 'main' : `thread ${t.tid}${t.name ? ` "${t.name}"` : ''}`);
/**
 * list: threadsReport (macho/provenance.js), each waiting thread with { what, holders, note, waitMs }. idle: the launcher found that no thread can run and no
 * timer is due (macho/launch.js result.idle). minWaitMs: how long the main thread must have waited (a cycle is named at once). Returns null when the main thread does not wait, else { stalled, cycle, reason, mainWaitMs, recent, chain, lines }.
 */
export function stallReport(list, { idle = null, recent = null, minWaitMs = 5000 } = {}) {
  const main = list.find(t => t.main); if (!main || !main.blocked) return null;
  const byTid = new Map(list.map(t => [t.tid, t]));
  const chain = [], seen = new Set(); let cur = main, cycle = false;
  for (let k = 0; k < 16 && cur; k++) {
    seen.add(cur.tid);
    const top = cur.main ? null : [cur.lr, ...(cur.frames ?? [])].find(f => f && !/\(lab\)/.test(f)) ?? null;   // the main thread's frames are shown on their own
    chain.push(`${name(cur)} waits on ${cur.what ?? 'an unnamed wait'}${cur.note ? ` — ${cur.note}` : ''}${top ? `; at ${top.replace(/^#\d+ /, '')}` : ''}`);
    const holders = (cur.holders ?? []).filter(h => h !== cur.tid && byTid.has(h));
    if (!holders.length) { if (!cur.note) chain.push(cur.holders?.length ? `its holder (thread ${cur.holders[0]}) is not a thread of this process` : 'no thread holds it'); break; }
    const next = holders.map(h => byTid.get(h)).find(h => seen.has(h.tid)) ?? byTid.get(holders[0]);
    if (seen.has(next.tid)) { cycle = true; chain.push(`${name(next)}: a cycle (each thread in it waits for the next)`); break; }
    if (!next.blocked) { chain.push(`${name(next)} holds it and is ${next.state === 'done' ? 'gone (it ended while holding it)' : `${next.state} (pc ${next.pc ?? '?'})`}`); break; }
    cur = next;
  }
  const quiet = recent && recent.ms >= Math.min(minWaitMs, STALL_WINDOW_MS) && recent.rate < STALL_RATE;
  const longWait = (main.waitMs ?? 0) >= minWaitMs;
  const stalled = !main.external && (cycle || ((idle || quiet) && longWait));   // a main thread in its run loop (an external wait) is idle, not stalled
  const reason = !stalled ? null : cycle ? 'a cycle of waits' : idle ? 'every thread waits and no timer is due' : `the other threads ran only ${recent?.instructions ?? 0} instructions in the last ${((recent?.ms ?? 0) / 1000).toFixed(1)} s (timed wake-ups)`;
  const lines = [`main thread waits ${((main.waitMs ?? 0) / 1000).toFixed(1)} s${stalled ? `: DEADLOCK/STALL: no thread can run (${reason})` : ''}`, ...chain.map((c, i) => `${i ? '  -> ' : '  '}${c}`)];
  return { stalled, cycle, reason, mainWaitMs: main.waitMs ?? null, recent, chain, lines };
}
