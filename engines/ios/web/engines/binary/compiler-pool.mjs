// Pool of nested compiler Workers inside the binary engine Worker (?engine-query=tcompile=worker; off by default: the tier translates on its own thread).
// Works without COOP/COEP (including GitHub Pages): posts the blocks of hot regions (found by the tier on its thread) and receives their bodies and the
// compiled WebAssembly.Module back (compiler-worker.mjs, engine/translate.js compileBlocksBatch).

const IDLE_RECLAIM_MS = 1200;

export function createCompilerPool({ count, query = '' } = {}) {
  if (typeof Worker !== 'function') return null;
  const hw = typeof navigator === 'object' && Number.isFinite(navigator.hardwareConcurrency) ? navigator.hardwareConcurrency : 4;
  const asked = Number(new URLSearchParams(query).get('tcompileworkers'));
  const maxWorkers = Number.isInteger(asked) && asked > 0 ? Math.min(8, asked) : Math.max(1, Math.min(count ?? 2, Math.max(1, hw - 1)));
  const url = new URL('./compiler-worker.mjs', import.meta.url);
  if (query) { for (const [k, v] of new URLSearchParams(query)) if (!url.searchParams.has(k)) url.searchParams.set(k, v); }
  const workers = [];
  const pending = new Map();
  let nextId = 1, alive = true, spawnFailed = false, totalInFlight = 0, idleTimer = null;
  const maxInFlight = maxWorkers * 3;
  const maxBytesInFlight = maxWorkers * 16;
  const metrics = { workers: 0, maxWorkers, peakWorkers: 0, reclaimed: 0, submitted: 0, completed: 0, errors: 0 };

  const cancelIdleTimer = () => { if (idleTimer !== null) { clearTimeout(idleTimer); idleTimer = null; } };
  const reclaimIdleWorkers = () => {
    idleTimer = null;
    if (!alive || totalInFlight > 0 || !workers.length) return;
    let freed = 0;
    for (const slot of workers) {
      if (slot.ok) freed++;
      slot.ok = false;
      try { slot.worker.terminate(); } catch { /* already stopped */ }
    }
    workers.length = 0;
    metrics.workers = 0;
    metrics.reclaimed += freed;
  };
  const scheduleIdleReclaim = () => {
    if (!alive || totalInFlight > 0 || !workers.length || idleTimer !== null) return;
    idleTimer = setTimeout(reclaimIdleWorkers, IDLE_RECLAIM_MS);
    idleTimer.unref?.();
  };

  function spawnWorker() {
    if (!alive || spawnFailed || workers.length >= maxWorkers) return null;
    try {
      const idx = workers.length;
      const w = new Worker(url, { type: 'module', name: `lab-compiler-${idx}` });
      const slot = { worker: w, inFlight: 0, ok: true };
      w.onmessage = ({ data }) => {
        const cb = pending.get(data?.id);
        pending.delete(data?.id);
        slot.inFlight = Math.max(0, slot.inFlight - 1);
        totalInFlight = Math.max(0, totalInFlight - 1);
        if (cb) {
          if (data.error) metrics.errors++;
          else metrics.completed++;
          cb(data);
        }
        if (totalInFlight === 0) scheduleIdleReclaim();
      };
      w.onerror = () => {
        slot.ok = false;
        metrics.errors++;
      };
      workers.push(slot);
      const liveCount = workers.filter((s) => s.ok).length;
      metrics.workers = liveCount;
      metrics.peakWorkers = Math.max(metrics.peakWorkers, liveCount);
      return slot;
    } catch {
      spawnFailed = true;
      return null;
    }
  }

  return {
    get size() { return workers.filter((w) => w.ok).length; },
    get maxWorkers() { return maxWorkers; },
    canAccept() {
      if (!alive || totalInFlight >= maxInFlight) return false;
      if (workers.some((w) => w.ok)) return true;
      return !spawnFailed && workers.length < maxWorkers;
    },
    canAcceptBytes() {
      if (!alive || totalInFlight >= maxBytesInFlight) return false;
      if (workers.some((w) => w.ok)) return true;
      return !spawnFailed && workers.length < maxWorkers;
    },
    submitBytes(payload, transfers, onDone) {
      if (!alive || totalInFlight >= maxBytesInFlight) return false;
      cancelIdleTimer();
      let best = null;
      for (const slot of workers) {
        if (!slot.ok) continue;
        if (!best || slot.inFlight < best.inFlight) best = slot;
      }
      if ((!best || best.inFlight > 0) && workers.length < maxWorkers) {
        const created = spawnWorker();
        if (created) best = created;
      }
      if (!best) return false;
      const id = nextId++;
      pending.set(id, onDone);
      best.inFlight++;
      totalInFlight++;
      metrics.submitted++;
      try {
        best.worker.postMessage({ id, op: 'compileBytes', ...payload }, transfers ?? []);
        return true;
      } catch {
        pending.delete(id);
        best.inFlight = Math.max(0, best.inFlight - 1);
        totalInFlight = Math.max(0, totalInFlight - 1);
        best.ok = false;
        metrics.errors++;
        if (totalInFlight === 0) scheduleIdleReclaim();
        return false;
      }
    },
    submitSystemBatch(payload, transfers, onDone) {
      if (!alive || totalInFlight >= maxBytesInFlight) return false;
      cancelIdleTimer();
      let best = null;
      for (const slot of workers) {
        if (!slot.ok) continue;
        if (!best || slot.inFlight < best.inFlight) best = slot;
      }
      if ((!best || best.inFlight > 0) && workers.length < maxWorkers) {
        const created = spawnWorker();
        if (created) best = created;
      }
      if (!best) return false;
      const id = nextId++;
      pending.set(id, onDone);
      best.inFlight++;
      totalInFlight++;
      metrics.submitted++;
      try {
        best.worker.postMessage({ id, op: 'compileSystemBatch', ...payload }, transfers ?? []);
        return true;
      } catch {
        pending.delete(id);
        best.inFlight = Math.max(0, best.inFlight - 1);
        totalInFlight = Math.max(0, totalInFlight - 1);
        best.ok = false;
        metrics.errors++;
        if (totalInFlight === 0) scheduleIdleReclaim();
        return false;
      }
    },
    tierUp(payload, onDone = null) {
      if (!alive || spawnFailed) return false;
      cancelIdleTimer();
      let best = null;
      for (const slot of workers) {
        if (!slot.ok) continue;
        if (!best || slot.inFlight < best.inFlight) best = slot;
      }
      if ((!best || best.inFlight > 0) && workers.length < maxWorkers) {
        const created = spawnWorker();
        if (created) best = created;
      }
      if (!best) return false;
      if (typeof onDone === 'function') {
        const id = nextId++;
        pending.set(id, onDone);
        best.inFlight++;
        totalInFlight++;
        try {
          best.worker.postMessage({ id, op: 'tierUp', ...payload });
          return true;
        } catch {
          pending.delete(id);
          best.inFlight = Math.max(0, best.inFlight - 1);
          totalInFlight = Math.max(0, totalInFlight - 1);
          if (totalInFlight === 0) scheduleIdleReclaim();
          return false;
        }
      }
      try {
        best.worker.postMessage({ op: 'tierUp', ...payload });
        scheduleIdleReclaim();
        return true;
      } catch {
        scheduleIdleReclaim();
        return false;
      }
    },
    submit(payload, transfers, onDone) {
      if (!alive || totalInFlight >= maxInFlight) return false;
      cancelIdleTimer();
      let best = null;
      for (const slot of workers) {
        if (!slot.ok) continue;
        if (!best || slot.inFlight < best.inFlight) best = slot;
      }
      if ((!best || best.inFlight > 0) && workers.length < maxWorkers) {
        const created = spawnWorker();
        if (created) best = created;
      }
      if (!best) return false;
      const id = nextId++;
      pending.set(id, onDone);
      best.inFlight++;
      totalInFlight++;
      metrics.submitted++;
      try {
        best.worker.postMessage({ id, op: 'compile', ...payload }, transfers ?? []);
        return true;
      } catch {
        pending.delete(id);
        best.inFlight = Math.max(0, best.inFlight - 1);
        totalInFlight = Math.max(0, totalInFlight - 1);
        best.ok = false;
        metrics.errors++;
        if (totalInFlight === 0) scheduleIdleReclaim();
        return false;
      }
    },
    warm(n = 1) {
      if (!alive || spawnFailed) return 0;
      const target = Math.min(n, maxWorkers);
      while (workers.length < target && spawnWorker()) {}
      if (totalInFlight === 0) scheduleIdleReclaim();
      return workers.length;
    },
    reclaimNow() {
      cancelIdleTimer();
      reclaimIdleWorkers();
    },
    cancelTierUp() {
      for (const slot of workers) {
        if (!slot.ok) continue;
        try { slot.worker.postMessage({ op: 'cancelTierUp' }); } catch {}
      }
    },
    cancelPending() {
      pending.clear();
    },
    stats() { return { ...metrics, alive: workers.filter((w) => w.ok).length, inFlight: totalInFlight }; },
    terminate() {
      if (!alive) return;
      alive = false;
      cancelIdleTimer();
      pending.clear();
      totalInFlight = 0;
      for (const slot of workers) {
        slot.ok = false;
        try { slot.worker.terminate(); } catch { /* already stopped */ }
      }
      workers.length = 0;
      metrics.workers = 0;
    },
  };
}
