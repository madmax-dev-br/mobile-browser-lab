// Worker-side dynamic extension network route hold/decision broker (mirrors apk-web/src/network-routes.js).
export function compileWorkerRoutePattern(raw) {
  const s = String(raw ?? '').trim();
  if (!s || s.length > 500) return null;
  const re = /^\/(.+)\/([a-z]*)$/.exec(s);
  if (re) {
    try { return new RegExp(re[1], re[2].replace(/[^imsu]/g, '')); } catch { return null; }
  }
  // Glob pattern (* -> .*, ? -> .)
  const escaped = s.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  try { return new RegExp(`^${escaped}$`, 'i'); } catch { return null; }
}

export function createNetworkRoutes({ send, timeoutMs = 12000 } = {}) {
  let rules = [];
  const pending = new Map();
  let nextReqId = 1;

  return {
    setRules(nextRules) {
      rules = [];
      for (const r of Array.isArray(nextRules) ? nextRules : []) {
        const rx = compileWorkerRoutePattern(r?.pattern);
        if (!rx) continue;
        rules.push({
          id: String(r.id),
          owner: String(r.owner ?? 'extension'),
          pattern: String(r.pattern),
          method: r.method ? String(r.method).toUpperCase() : null,
          matcher: rx,
          hits: 0,
        });
      }
      // Cancel any holds whose rule or owner disappeared
      const activeIds = new Set(rules.map((r) => r.id));
      for (const [reqId, p] of pending.entries()) {
        if (!activeIds.has(p.ruleId)) {
          pending.delete(reqId);
          clearTimeout(p.timer);
          p.resolve({ action: 'continue' });
        }
      }
    },

    match(url, method) {
      if (!rules.length) return null;
      const m = String(method || 'GET').toUpperCase();
      for (const r of rules) {
        if (r.method && r.method !== m) continue;
        if (r.matcher.test(url)) return r;
      }
      return null;
    },

    holdAndDecide({ rule, request }) {
      rule.hits++;
      const routeReqId = `nr_${nextReqId++}`;
      const bodyU8 = request.body instanceof Uint8Array ? request.body : null;
      let bodyBase64 = null;
      if (bodyU8?.length) {
        const cap = bodyU8.subarray(0, 262144);
        let bin = '';
        for (let i = 0; i < cap.length; i++) bin += String.fromCharCode(cap[i]);
        bodyBase64 = btoa(bin);
      }
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          if (pending.delete(routeReqId)) resolve({ action: 'continue', timedOut: true });
        }, timeoutMs);
        pending.set(routeReqId, { resolve, timer, ruleId: rule.id, owner: rule.owner });
        send?.('net-route', {
          routeReqId,
          routeId: rule.id,
          owner: rule.owner,
          request: {
            id: request.id,
            url: request.url,
            method: String(request.method || 'GET').toUpperCase(),
            headers: request.headers ?? {},
            bodyBase64,
          },
        });
      });
    },

    resolveDecision({ routeReqId, decision }) {
      const entry = pending.get(routeReqId);
      if (!entry) return false;
      pending.delete(routeReqId);
      clearTimeout(entry.timer);
      entry.resolve(decision && typeof decision === 'object' ? decision : { action: 'continue' });
      return true;
    },

    cancelAll() {
      for (const [reqId, entry] of pending.entries()) {
        pending.delete(reqId);
        clearTimeout(entry.timer);
        entry.resolve({ action: 'continue' });
      }
      rules = [];
    },

    activeRules() {
      return rules.map((r) => ({ id: r.id, owner: r.owner, pattern: r.pattern, method: r.method, hits: r.hits }));
    },

    summaryLines() {
      return rules.map((r) => `${r.method ?? '*'} ${r.pattern} (${r.hits} hits) [${r.owner}]`);
    },
  };
}
