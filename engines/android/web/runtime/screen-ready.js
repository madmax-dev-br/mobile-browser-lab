// "Screen ready" (screenReady): a flag that says the current Activity, and the fragments on it, finished loading and the screen is still, so a plugin, the player or a
// backend can take a screenshot or read the screen at the right moment. It is derived from what the VM already knows, read-only, and costs a few field reads per snapshot:
//   - the Activity on top is resumed and its window drew at least one frame;
//   - no androidx fragment on the screen is between states (each added, visible fragment is RESUMED);
//   - nothing is about to change the screen: no Choreographer frame pending (animations, transitions, recomposition), no layout pass pending, no main-Looper message due now,
//     no network exchange in flight (endpoint mocks answer without the network and do not count);
// and all of that held for READY_QUIET_MS (a short quiet period, so a response that triggers the next request or a postDelayed of a few frames is not "ready" in between).
// A screen that keeps animating forever (a progress spinner, a blinking cursor of a focused field) never becomes ready: `waitingFor` names why. The Worker attaches the result
// to every snapshot (snapshot.screenReady) and wakes once the quiet period ends so the flip to ready is posted even when nothing else happens. DOM-free, no process.*.
const FRAGMENT = 'Landroidx/fragment/app/Fragment;', FRAGMENT_MANAGER = 'Landroidx/fragment/app/FragmentManager;', FRAGMENT_CONTROLLER = 'Landroidx/fragment/app/FragmentController;';
const FRAGMENT_HOST = 'Landroidx/fragment/app/FragmentHostCallback;', FRAGMENT_STORE = 'Landroidx/fragment/app/FragmentStore;', OBJECT = 'Ljava/lang/Object;';

export const READY_QUIET_MS = 300;
const FRAGMENT_RESUMED = 7;   // androidx.fragment.app.Fragment.RESUMED (INITIALIZING -1 … AWAITING_ENTER_EFFECTS 6, RESUMED 7)

/** Read-only fragment walk mirroring plugin-queries.js readFragments without pulling the full plugin query graph into Worker boot. */
function fragmentsOf(runtime) {
  try {
    const isRef = v => v !== null && typeof v === 'object' && typeof v.ref === 'number';
    const record = id => runtime.heap.get(id);
    const activity = runtime.activity && record(runtime.activity.ref); if (!activity) return [];
    const declaredCache = runtime.pluginFieldCache ??= new Map();
    const subtype = (type, ancestor) => { if (!type) return false; try { return type === ancestor || runtime.isSubtype(type, ancestor); } catch { return false; } };
    const declared = type => {
      let list = declaredCache.get(type); if (list) return list;
      list = []; const seen = new Set(); let owner = type;
      for (let guard = 0; owner && guard < 64 && !seen.has(owner); guard++) {
        seen.add(owner); let cls = null; try { cls = runtime.classes?.get?.(owner) ?? null; } catch { cls = null; }
        if (cls?.fields && cls.dex) for (const entry of cls.fields) { try { const f = cls.dex.field(entry.index); list.push({ key: f.key, owner: f.owner, name: f.name, type: f.type }); } catch {} }
        try { owner = runtime.parent(owner); } catch { owner = null; }
        if (owner === OBJECT) break;
      }
      if (declaredCache.size < 20000) declaredCache.set(type, list);
      return list;
    };
    const fieldsOf = rec => {
      if (!rec || rec.cells !== undefined) return [];
      const list = declared(rec.type), out = [], known = new Set();
      for (const f of list) { known.add(f.key); out.push({ ...f, value: rec.fields?.has(f.key) ? rec.fields.get(f.key) : undefined }); }
      if (rec.fields) for (const [key, value] of rec.fields) if (!known.has(key) && key.includes('->')) {
        const arrow = key.indexOf('->'), colon = key.indexOf(':', arrow + 2);
        out.push({ key, owner: key.slice(0, arrow), name: key.slice(arrow + 2, colon), type: key.slice(colon + 1), value });
      }
      return out;
    };
    const fieldValue = (rec, name) => { for (const e of fieldsOf(rec)) if (e.name === name) return e.value; return undefined; };
    const fieldOfType = (rec, type) => {
      for (const e of fieldsOf(rec)) {
        const v = isRef(e.value) ? e.value : null; if (!v) continue;
        if (e.type === type || subtype(e.type, type) || subtype(record(v.ref)?.type, type)) return v;
      }
      return null;
    };
    const listItems = (rec, limit, depth = 0) => {
      if (!rec || depth > 8) return [];
      const t = rec.type;
      if (t === 'Ljava/util/ArrayList;' || t === 'Ljava/util/Vector;' || t === 'Ljava/util/Stack;') {
        const arrRef = fieldValue(rec, 'elementData'), cells = isRef(arrRef) ? record(arrRef.ref)?.cells : null;
        if (!cells) return [];
        const rawSize = fieldValue(rec, t === 'Ljava/util/ArrayList;' ? 'size' : 'elementCount');
        const size = Math.min(Math.max(0, Number(rawSize ?? 0) | 0), limit, cells.length);
        return Array.from(cells.slice(0, size));
      }
      if (t === 'Ljava/util/Arrays$ArrayList;') {
        const arrRef = fieldValue(rec, 'a'), cells = isRef(arrRef) ? record(arrRef.ref)?.cells : null;
        return cells ? Array.from(cells.slice(0, limit)) : [];
      }
      if (t === 'Ljava/util/Collections$SingletonList;') return [fieldValue(rec, 'element')];
      if (/^Ljava\/util\/Collections\$(Unmodifiable|Synchronized|Checked)(Random)?(Access)?(List|Collection)?;$/.test(t)) {
        const inner = fieldValue(rec, 'c'); return isRef(inner) ? listItems(record(inner.ref), limit, depth + 1) : [];
      }
      if (t === 'Ljava/util/concurrent/CopyOnWriteArrayList;') {
        for (const e of fieldsOf(rec)) if (e.type.startsWith('[') && isRef(e.value)) { const cells = record(e.value.ref)?.cells; if (cells) return Array.from(cells.slice(0, limit)); }
      }
      return [];
    };
    const controller = record(fieldOfType(activity, FRAGMENT_CONTROLLER)?.ref ?? 0); if (!controller) return [];
    const host = record(fieldOfType(controller, FRAGMENT_HOST)?.ref ?? 0); if (!host) return [];
    const manager = record(fieldOfType(host, FRAGMENT_MANAGER)?.ref ?? 0); if (!manager) return [];
    const out = [];
    const walk = (fm, depth) => {
      if (!fm || depth > 8 || out.length >= 64) return;
      const store = record(fieldOfType(fm, FRAGMENT_STORE)?.ref ?? 0);
      const addedRef = store && fieldValue(store, 'mAdded');
      const added = isRef(addedRef) ? record(addedRef.ref) : null;
      const items = added ? listItems(added, 64) : [];
      for (const item of items) {
        if (!isRef(item) || out.length >= 64) continue;
        const fragment = record(item.ref); if (!fragment || !subtype(fragment.type, FRAGMENT)) continue;
        const rawState = fieldValue(fragment, 'mState');
        out.push({
          className: String(fragment.type ?? '').replace(/^L|;$/g, '').replaceAll('/', '.'),
          state: Number.isFinite(Number(rawState ?? 0) | 0) ? (Number(rawState ?? 0) | 0) : null,
          hidden: !!fieldValue(fragment, 'mHidden'),
        });
        const child = fieldValue(fragment, 'mChildFragmentManager');
        if (isRef(child)) walk(record(child.ref), depth + 1);
      }
    };
    walk(manager, 0);
    return out;
  } catch { return []; }
}

/** What the VM says about the screen right now (no waiting): the inputs of the readiness rule. */
export function readinessProbe(runtime, options = {}) {
  const platform = runtime?.platform; if (!platform || !runtime.activity) return { activity: null, activityRef: null, resumed: false, firstFrame: false, pendingFrames: 0, layoutPending: false, dueEvents: false, network: 0, fragments: [] };
  let frame = null; try { frame = platform.frame(runtime); } catch { frame = null; }
  const frames = platform.viewWindowHost?.frameState?.() ?? null;
  let layout = null; try { layout = platform.viewLayoutHost?.detail?.(runtime) ?? null; } catch { layout = null; }
  let network = 0; for (const source of platform.externalSources ?? []) { try { network += source.pending?.() ?? 0; } catch { /* a source that cannot tell is not busy */ } }
  let dueEvents = false; try { dueEvents = platform.looperHost?.nextDelay?.(platform.clock.now()) === 0; } catch { dueEvents = false; }
  const resumed = frame?.lifecycleStage === 4;
  const firstFrame = !!runtime.root && (((frames?.framesCommitted ?? frames?.framesRun ?? 0) > 0) || (platform.lastFrameMs ?? 0) > 0);
  const pendingFrames = frames?.pendingFrames ?? 0;
  const layoutPending = !!layout?.pending && (layout.roots ?? []).some(root => root.attached);
  const skipFragments = options.skipFragments === true && (!resumed || !firstFrame || pendingFrames > 0 || layoutPending || dueEvents || network > 0);
  // layoutPending: only an attached root counts; a detached one (a destroyed Activity's view) is never laid out again and does not hold the screen
  return {
    activity: runtime.activityType ? runtime.activityType.slice(1, -1).replaceAll('/', '.') : null, activityRef: runtime.activity?.ref ?? null,
    resumed, firstFrame, pendingFrames, layoutPending, dueEvents, network,
    fragments: skipFragments ? [] : fragmentsOf(runtime),
  };
}

/** Why the screen is not settled (English, for the page and the report), empty when it is. */
export function waitingFor(probe) {
  const reasons = [];
  if (!probe.activity) return ['no Activity running'];
  if (!probe.resumed) reasons.push('the Activity has not reached onResume yet');
  if (!probe.firstFrame) reasons.push('the first frame has not been drawn yet');
  const loading = probe.fragments.filter(fragment => !fragment.hidden && fragment.state !== null && fragment.state < FRAGMENT_RESUMED);
  if (loading.length) reasons.push(`${loading.length === 1 ? 'one fragment still loading' : `${loading.length} fragments still loading`} (${loading.slice(0, 3).map(fragment => String(fragment.className ?? '?').split('.').pop()).join(', ')})`);
  if (probe.pendingFrames > 0) reasons.push('frame pending (animation, transition or recomposition)');
  if (probe.layoutPending) reasons.push('layout pass pending');
  if (probe.dueEvents) reasons.push('main-thread messages to process');
  if (probe.network > 0) reasons.push(`${probe.network === 1 ? 'one network request' : `${probe.network} network requests`} in flight`);
  return reasons;
}

/** Follows the probes over time: ready once the screen was settled for `quietMs` without a break; a new Activity instance starts over. */
export class ScreenReadyTracker {
  constructor({ quietMs = READY_QUIET_MS } = {}) { this.quietMs = quietMs; this.reset(); }
  reset() { this.activityRef = null; this.settledSince = null; this.readySince = null; this.state = null; this.lastSettled = false; }
  /** Records a probe; returns the public state { ready, activity, readySince, settledForMs, quietMs, waitingFor, network, onlyNetwork, fragments }. `network`: exchanges in
   *  flight; `onlyNetwork`: they are the one thing the screen waits for (it is drawn and still), which is how a caller tells a slow or hanging endpoint from a screen that loads. */
  observe(probe, now) {
    if (probe.activityRef !== this.activityRef) { this.activityRef = probe.activityRef; this.settledSince = null; this.readySince = null; }
    const reasons = waitingFor(probe), settled = reasons.length === 0;
    if (!settled) { this.settledSince = null; this.readySince = null; }
    else if (this.settledSince === null) this.settledSince = now;
    const ready = settled && now - this.settledSince >= this.quietMs;
    if (ready && this.readySince === null) this.readySince = now;
    this.lastSettled = settled;
    this.state = { ready, activity: probe.activity, readySince: ready ? Date.now() - Math.round(now - this.readySince) : null, settledForMs: settled ? Math.round(now - this.settledSince) : 0, quietMs: this.quietMs,
      waitingFor: settled && !ready ? [`screen still for ${Math.round(now - this.settledSince)} ms (ready after ${this.quietMs} ms)`] : reasons,
      network: probe.network ?? 0, onlyNetwork: (probe.network ?? 0) > 0 && waitingFor({ ...probe, network: 0 }).length === 0,
      fragments: probe.fragments.map(fragment => ({ className: fragment.className, state: fragment.state, hidden: fragment.hidden, ready: fragment.hidden || fragment.state === null || fragment.state >= FRAGMENT_RESUMED })) };
    return this.state;
  }
  /** ms until the quiet period ends (the Worker wakes then to post the flip to ready), or null when not settled or already ready. */
  /** The quiet period ended since the last probe: a fresh probe (the next snapshot) would turn the screen ready. */
  flipDue(now) { return this.lastSettled && this.settledSince !== null && !this.state?.ready && now - this.settledSince >= this.quietMs; }
  wakeDelay(now) { return this.lastSettled && this.settledSince !== null && !this.state?.ready ? Math.max(1, Math.ceil(this.settledSince + this.quietMs - now)) : null; }
}
