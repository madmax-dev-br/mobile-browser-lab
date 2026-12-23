// "Plugin power" (Controls > Extensions > Plugins): matches apk-browser-lab's src/plugin-power.js contract.
// Controls how much of the VM Worker thread time page plugins may use for read-only queries, and page-side pacing.
// Applied live with no reload. Pure functions (no DOM, no Worker).

export const POWER_LEVELS = Object.freeze(['normal', 'high', 'max']);
export const DEFAULT_POWER = 'normal';
export const POWER_STORAGE_KEY = 'iosweb.plugin-power.v1';

export const POWER = Object.freeze({
  normal: Object.freeze({ label: 'Normal', msPerSecond: 40, inputQuietMs: 120, retryMs: 16, waitMs: 6000, queueMax: 64, scanBudgetMs: 40, scanLimit: 50, batchBudgetMs: 25, vmGapMs: 25, composeTreeMs: 1000, watchMinMs: 250, callsPerSecond: 200 }),
  high: Object.freeze({ label: 'High', msPerSecond: 250, inputQuietMs: 120, retryMs: 8, waitMs: 15000, queueMax: 128, scanBudgetMs: 50, scanLimit: 100, batchBudgetMs: 30, vmGapMs: 5, composeTreeMs: 500, watchMinMs: 100, callsPerSecond: 600 }),
  max: Object.freeze({ label: 'Max', msPerSecond: 600, inputQuietMs: 60, retryMs: 4, waitMs: 30000, queueMax: 256, scanBudgetMs: 60, scanLimit: 200, batchBudgetMs: 40, vmGapMs: 0, composeTreeMs: 250, watchMinMs: 50, callsPerSecond: 2000 }),
});

export const POWER_NOTES = Object.freeze({
  normal: 'Default: about 4 % of the engine thread, one query at a time.',
  high: 'About 25 % of the engine thread for extension reads, short pauses between queries.',
  max: 'Up to 60 % of the engine thread for extension reads. Input still waits for at most one query.',
});

export const sanitizePower = (value) => {
  const text = String(value ?? '').toLowerCase();
  return POWER_LEVELS.includes(text) ? text : DEFAULT_POWER;
};
export const powerParams = (level) => POWER[sanitizePower(level)];

export function loadPower(storage = undefined) {
  try {
    const store = storage === undefined ? globalThis.localStorage : storage;
    return sanitizePower(store?.getItem(POWER_STORAGE_KEY));
  } catch { return DEFAULT_POWER; }
}
export function savePower(level, storage = undefined) {
  try {
    const store = storage === undefined ? globalThis.localStorage : storage;
    if (!store) return false;
    store.setItem(POWER_STORAGE_KEY, sanitizePower(level));
    return true;
  } catch { return false; }
}

/** Pure pacing step for the Worker's plugin-query queue (identical contract to apk-browser-lab). */
export function planPluginServe(state, params) {
  const { now, queuedAt, busy } = state;
  let { windowAt, windowMs } = state;
  if (now - queuedAt > params.waitMs) return { action: 'reject', windowAt, windowMs };
  if (now - windowAt >= 1000) { windowAt = now; windowMs = 0; }
  const quietLeft = params.inputQuietMs - (now - state.lastInputAt);
  const spent = windowMs >= params.msPerSecond;
  if (busy || quietLeft > 0 || spent) {
    return { action: 'defer', delay: busy ? params.retryMs : Math.max(params.retryMs, quietLeft, spent ? windowAt + 1000 - now : 0), windowAt, windowMs };
  }
  return { action: 'serve', windowAt, windowMs };
}

export function withScanDefaults(query, args, params) {
  if (query !== 'instances' && query !== 'referrers') return args;
  const out = { ...args };
  if (out.budgetMs === undefined || out.budgetMs === null) out.budgetMs = params.scanBudgetMs;
  if (out.limit === undefined || out.limit === null) out.limit = params.scanLimit;
  return out;
}

export const BATCH_QUERIES = Object.freeze(['activity', 'viewModels', 'fragments', 'viewTree', 'scrollState', 'inspect', 'field', 'statics', 'staticField', 'classes', 'instances', 'referrers', 'methods']);
export const BATCH_MAX = 50;
