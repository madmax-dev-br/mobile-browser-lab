// Network condition profiles (latency, bandwidth throttling, deterministic packet loss). DOM-free, no process.*.
// Shared by devices.mjs, net-transport.mjs, diagnostics-summary.mjs and the Network Controls panel.

export const NETWORK_CONDITION_PROFILES = Object.freeze({
  normal: Object.freeze({ label: 'Normal (no throttling)', latencyMs: 0, bandwidthKbps: 0, packetLossPct: 0 }),
  '3g': Object.freeze({ label: '3G (300 ms, 750 kbps)', latencyMs: 300, bandwidthKbps: 750, packetLossPct: 0 }),
  'slow-3g': Object.freeze({ label: 'Slow 3G (800 ms, 250 kbps)', latencyMs: 800, bandwidthKbps: 250, packetLossPct: 0 }),
  lossy: Object.freeze({ label: 'Lossy (120 ms, 15% packet loss)', latencyMs: 120, bandwidthKbps: 0, packetLossPct: 15 }),
  custom: Object.freeze({ label: 'Custom', latencyMs: 0, bandwidthKbps: 0, packetLossPct: 0 }),
});

export const NETWORK_CONDITION_PROFILE_IDS = Object.freeze(Object.keys(NETWORK_CONDITION_PROFILES));
export const DEFAULT_NETWORK_CONDITION = Object.freeze({ profile: 'normal', latencyMs: 0, bandwidthKbps: 0, packetLossPct: 0 });

const clampInt = (value, min, max, fallback = 0) => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
};

/** Validates and normalizes a network condition object. Presets fill their own latency/bandwidth/packetLoss unless profile is 'custom'. */
export function sanitizeNetworkCondition(input) {
  if (typeof input === 'string') {
    const p = input.trim().toLowerCase();
    if (NETWORK_CONDITION_PROFILE_IDS.includes(p)) {
      const preset = NETWORK_CONDITION_PROFILES[p];
      return { profile: p, latencyMs: preset.latencyMs, bandwidthKbps: preset.bandwidthKbps, packetLossPct: preset.packetLossPct };
    }
    return { ...DEFAULT_NETWORK_CONDITION };
  }
  if (!input || typeof input !== 'object') return { ...DEFAULT_NETWORK_CONDITION };
  const rawProfile = String(input.profile ?? 'normal').trim().toLowerCase();
  const profile = NETWORK_CONDITION_PROFILE_IDS.includes(rawProfile) ? rawProfile : 'normal';
  if (profile !== 'custom') {
    const preset = NETWORK_CONDITION_PROFILES[profile];
    return { profile, latencyMs: preset.latencyMs, bandwidthKbps: preset.bandwidthKbps, packetLossPct: preset.packetLossPct };
  }
  return {
    profile: 'custom',
    latencyMs: clampInt(input.latencyMs, 0, 30000, 0),
    bandwidthKbps: clampInt(input.bandwidthKbps, 0, 1000000, 0),
    packetLossPct: clampInt(input.packetLossPct, 0, 100, 0),
  };
}

/** True when any latency, bandwidth cap or packet loss is active. */
export function isConditionActive(cond) {
  return !!cond && (Number(cond.latencyMs) > 0 || Number(cond.bandwidthKbps) > 0 || Number(cond.packetLossPct) > 0);
}

/** Deterministic packet-loss decision for request sequence `seq` so simulations and tests are reproducible. */
export function shouldDropPacket(cond, seq) {
  const pct = Number(cond?.packetLossPct) || 0;
  if (pct <= 0) return false;
  if (pct >= 100) return true;
  const bucket = (Math.imul(((seq | 0) + 1), 2654435761) >>> 0) % 100;
  return bucket < pct;
}

/** Waits `ms` milliseconds, ending early if `signal` aborts. */
export function abortableDelay(ms, signal = null) {
  const wait = Math.max(0, Math.round(Number(ms) || 0));
  if (wait <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => { signal?.removeEventListener?.('abort', onAbort); resolve(); }, wait);
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

/** Human-readable summary line for diagnostics/reports, or null when no throttling is active. */
export function networkConditionSummaryLine(cond, stats = null) {
  if (!isConditionActive(cond)) return null;
  const parts = [];
  if (cond.latencyMs > 0) parts.push(`latency ${cond.latencyMs} ms`);
  if (cond.bandwidthKbps > 0) parts.push(`bandwidth ${cond.bandwidthKbps} kbps`);
  if (cond.packetLossPct > 0) parts.push(`packet loss ${cond.packetLossPct}%`);
  const drops = Number(stats?.simulatedDrops) || 0;
  return `Network condition ACTIVE (${cond.profile}): ${parts.join(', ')}${drops ? ` (${drops} request${drops === 1 ? '' : 's'} dropped)` : ''}`;
}
