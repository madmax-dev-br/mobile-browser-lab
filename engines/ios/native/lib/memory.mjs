// Host memory & CPU detection for the Node sidecar.
import os from 'node:os';
import { readFileSync } from 'node:fs';

function cgroupMemoryBytes() {
  for (const file of ['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes']) {
    try {
      const text = readFileSync(file, 'utf8').trim();
      if (text === 'max') continue;
      const n = Number(text);
      if (Number.isFinite(n) && n > 0 && n < 1e15) return n;
    } catch { /* not Linux or no cgroup limit */ }
  }
  return null;
}

export function hostMemoryBytes() {
  const host = os.totalmem(), cg = cgroupMemoryBytes();
  return cg ? Math.min(host, cg) : host;
}

/** navigator.deviceMemory as Chrome reports it (GiB rounded down to power of 2, clamped to [0.25, 8]). */
export function hostDeviceMemory() {
  const gib = hostMemoryBytes() / (1024 ** 3);
  if (gib >= 8) return 8;
  if (gib >= 4) return 4;
  if (gib >= 2) return 2;
  if (gib >= 1) return 1;
  if (gib >= 0.5) return 0.5;
  return 0.25;
}

export function workerHeapMb(limits = {}) {
  const min = Number(limits.vmHeapMb) || 2048;
  const max = Number(limits.vmHeapMaxMb) || 6144;
  return Math.max(min, Math.min(max, 3072));
}
