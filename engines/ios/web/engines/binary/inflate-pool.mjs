// A few inflate Workers (inflate-worker.mjs) for the engine Worker's dependency walk: the app's deflated binaries are expanded and checked there, several at once and
// off the engine thread (which maps the images meanwhile), instead of one after another on it. Same bytes, same CRC-32 check. Made for one walk and terminated after
// it (the reads that come later are the synchronous path of archive-files.mjs). Null where no Worker can be made; a failed Worker makes its jobs fail over to the
// engine thread's own path (archive-files.mjs), so a file is never lost to the pool.
export function createInflatePool({ count, query = '' } = {}) {
  if (typeof Worker !== 'function' || typeof DecompressionStream !== 'function') return null;
  const hw = typeof navigator === 'object' && Number.isFinite(navigator.hardwareConcurrency) ? navigator.hardwareConcurrency : 4;
  const n = Math.max(1, Math.min(4, count ?? hw - 1)), url = new URL('./inflate-worker.mjs', import.meta.url);
  for (const [k, v] of new URLSearchParams(query)) if (!url.searchParams.has(k)) url.searchParams.set(k, v);
  const workers = [], pending = new Map(); let nextId = 1, turn = 0;
  const stats = { workers: 0, jobs: 0, bytes: 0, failed: 0 };
  for (let i = 0; i < n; i++) {
    let w; try { w = new Worker(url, { type: 'module', name: `lab-inflate-${i}` }); } catch { break; }
    const slot = { worker: w, ok: true, jobs: new Set() };
    w.onmessage = ({ data }) => { const p = pending.get(data?.id); if (!p) return; pending.delete(data.id); slot.jobs.delete(data.id); if (data.ok) { stats.jobs++; stats.bytes += data.bytes.length; p.resolve(p.withCrc ? { bytes: data.bytes, crc: data.crc } : data.bytes); } else { stats.failed++; p.reject(new Error(data.error)); } };
    w.onerror = (event) => { slot.ok = false; for (const id of slot.jobs) { const p = pending.get(id); pending.delete(id); stats.failed++; p?.reject(new Error(`the inflate Worker failed: ${event?.message || 'it could not start'}`)); } slot.jobs.clear(); };
    workers.push(slot);
  }
  if (!workers.length) return null;
  stats.workers = workers.length;
  return {
    size: workers.length, stats,
    /** The entry's bytes: { source: the archive's File (read by range there) or a copy of its compressed bytes, start, length, size, crc, name }. */
    inflate(job) {
      const live = workers.filter((s) => s.ok); if (!live.length) return Promise.reject(new Error('no inflate Worker is left'));
      const slot = live.reduce((a, b) => (b.jobs.size < a.jobs.size ? b : a), live[turn++ % live.length]), id = nextId++;   // the least busy
      return new Promise((resolve, reject) => { pending.set(id, { resolve, reject, withCrc: false }); slot.jobs.add(id); slot.worker.postMessage({ id, ...job }, job.source instanceof Uint8Array ? [job.source.buffer] : []); });
    },
    readStoredChunk(job) {
      const live = workers.filter((s) => s.ok); if (!live.length) return Promise.reject(new Error('no inflate Worker is left'));
      const slot = live.reduce((a, b) => (b.jobs.size < a.jobs.size ? b : a), live[turn++ % live.length]), id = nextId++;
      return new Promise((resolve, reject) => { pending.set(id, { resolve, reject, withCrc: true }); slot.jobs.add(id); slot.worker.postMessage({ id, op: 'storedChunk', ...job }); });
    },
    terminate() { for (const s of workers) { try { s.worker.terminate(); } catch { /* gone */ } } for (const p of pending.values()) p.reject(new Error('the inflate pool was stopped')); pending.clear(); },
  };
}
