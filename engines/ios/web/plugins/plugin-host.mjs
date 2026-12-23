// Page-side plugin host (matching apk-browser-lab's src/plugin-host.js contract).
// Manages one dedicated module Web Worker per enabled plugin, per-frame VM query cache, bounded output/console/error
// models, layoutBounds & target matching from the drawn frame, plugin buttons, screenshots, highlights, and actions.

import { frameElements } from '../layout-bounds.mjs';
import { pluginWorkerSource } from './plugin-runtime.mjs';
import { BUTTON_LIMITS, buttonId, buttonOut, sanitizeButtonConfig } from './plugin-buttons.mjs';
import { sanitizePower, powerParams, BATCH_QUERIES, BATCH_MAX } from './plugin-power.mjs';

export const EVENT_MS = 250;
export const RENDER_MS = 100;
export const SCREENSHOT_MS = 500;
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
export const MAX_CONSOLE = 200;
export const MAX_ERRORS = 20;
export const MAX_BLOCKS = 50;
export const MAX_LOG_BATCH = 2000;
export const MAX_PENDING_CALLS = 16;
export const MAX_MESSAGES_PER_SECOND = 1000;
export const MAX_TEXT = 10000;
export const MAX_TABLE_ROWS = 500;
export const MAX_TABLE_COLUMNS = 20;
export const MAX_JSON_CHARS = 50000;

const ACTION_METHODS = new Set([
  'reload', 'mock', 'unmock', 'mocks', 'modal', 'simctl', 'frame',
  'tap', 'doubleTap', 'longPress', 'swipe', 'type', 'key', 'home', 'wait',
  'scrollInfo', 'scrollTo', 'scrollToPercent',
  'tabOpen', 'tabPost', 'tabSetTitle', 'tabClose', 'tabList',
  'overlayOpen', 'overlayPost', 'overlayClose', 'overlayList',
  'trackStart', 'trackStop', 'renderVariant',
  'route', 'unroute', 'routes',
]);
export const PLUGIN_EVENTS = Object.freeze([
  'screen', 'log', 'network', 'refresh', 'frame', 'modal',
  'call', 'debug', 'net-route', 'tab-message', 'tab-closed', 'overlay-message', 'overlay-closed',
]);
const VM_METHODS = new Set([
  'batch', 'methods', 'viewModels', 'fragments', 'activity', 'viewTree', 'composeTree',
  'compositionLocals', 'findCompositionLocal', 'scrollState',
  'inspect', 'field', 'statics', 'staticField', 'classes', 'instances', 'referrers',
  'invoke', 'hook', 'unhook', 'hooks',
  'codeClasses', 'codeClassInfo', 'codeSearch', 'codeDisassemble', 'codeDecompile',
  'codeFiles', 'codeReadFile', 'codeEditFile', 'codeRevertFile', 'codeEditMethod',
  'debugAttach', 'debugDetach', 'debugSetBreakpoint', 'debugRemoveBreakpoint', 'debugBreakpoints',
  'debugPause', 'debugContinue', 'debugStep', 'debugRunTo', 'debugThreads', 'debugStack',
  'debugLocals', 'debugEvaluate', 'debugSetLocal',
]);
const MUTATING_VM_METHODS = new Set([
  'invoke', 'hook', 'unhook', 'hooks',
  'codeEditFile', 'codeRevertFile', 'codeEditMethod',
  'debugAttach', 'debugDetach', 'debugSetBreakpoint', 'debugRemoveBreakpoint', 'debugBreakpoints',
  'debugPause', 'debugContinue', 'debugStep', 'debugRunTo', 'debugThreads', 'debugStack',
  'debugLocals', 'debugEvaluate', 'debugSetLocal',
]);

export function packageMatches(filter, packageName) {
  const patterns = String(filter ?? '').split(/[\s,]+/).map((item) => item.trim()).filter(Boolean);
  if (!patterns.length || patterns.includes('*')) return true;
  if (!packageName) return false;
  return patterns.some((pattern) => new RegExp('^' + pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*') + '$').test(packageName));
}

const clipText = (value, max = MAX_TEXT) => {
  const text = String(value ?? '');
  return text.length > max ? text.slice(0, max) + '…' : text;
};

export function sanitizeBlock(op) {
  if (!op || typeof op !== 'object') return null;
  const id = op.id === undefined || op.id === null ? null : clipText(op.id, 80);
  switch (op.op) {
    case 'text': return { id, kind: 'text', text: clipText(op.text) };
    case 'kv': return {
      id,
      kind: 'kv',
      entries: (Array.isArray(op.entries) ? op.entries : []).slice(0, 200).map((pair) => [clipText(pair?.[0], 200), clipText(pair?.[1], 2000)]),
    };
    case 'table': {
      const columns = (Array.isArray(op.columns) ? op.columns : []).slice(0, MAX_TABLE_COLUMNS).map((col) => clipText(col, 100));
      return {
        id,
        kind: 'table',
        columns,
        rows: (Array.isArray(op.rows) ? op.rows : []).slice(0, MAX_TABLE_ROWS).map((row) => columns.map((_, i) => clipText(Array.isArray(row) ? row[i] : '', 500))),
      };
    }
    case 'image': {
      const blob = op.blob;
      if (typeof Blob === 'undefined' || !(blob instanceof Blob) || !/^image\//.test(blob.type) || blob.size > MAX_IMAGE_BYTES) {
        return { id, kind: 'text', text: `image refused: ${!(typeof Blob !== 'undefined' && blob instanceof Blob) ? 'not a Blob' : blob.size > MAX_IMAGE_BYTES ? 'larger than 8 MiB' : 'type is not image/*'}` };
      }
      return { id, kind: 'image', blob, caption: clipText(op.caption ?? '', 300), width: Number.isFinite(op.width) ? op.width : null, height: Number.isFinite(op.height) ? op.height : null };
    }
    case 'json': {
      let text;
      try { text = JSON.stringify(op.value, null, 2) ?? 'undefined'; } catch { text = String(op.value); }
      return { id, kind: 'json', text: clipText(text, MAX_JSON_CHARS) };
    }
    default: return null;
  }
}

export function blockValue(block) {
  switch (block?.kind) {
    case 'text': return block.text;
    case 'kv': return Object.fromEntries(block.entries);
    case 'table': return block.rows.map((row) => Object.fromEntries(block.columns.map((col, i) => [col, row[i]])));
    case 'json': try { return JSON.parse(block.text); } catch { return block.text; }
    case 'image': return { kind: 'image', caption: block.caption || '', type: block.blob?.type ?? '', size: block.blob?.size ?? 0, width: block.width ?? null, height: block.height ?? null };
    default: return null;
  }
}

export function blockData(block, { withBlob = false } = {}) {
  return { id: block.id, kind: block.kind, value: blockValue(block), ...(withBlob && block.kind === 'image' ? { blob: block.blob } : {}) };
}

export function outputsOf(model) {
  const out = {};
  for (const block of model?.blocks ?? []) if (block.id !== null && block.id !== undefined) out[block.id] = blockValue(block);
  return out;
}

export function applyUiOps(model, ops) {
  for (const op of Array.isArray(ops) ? ops.slice(0, 500) : []) {
    if (op?.op === 'clear') { model.blocks = []; continue; }
    if (op?.op === 'badge') { model.badge = clipText(op.text, 40); continue; }
    const block = sanitizeBlock(op);
    if (!block) continue;
    const at = block.id !== null ? model.blocks.findIndex((o) => o.id === block.id) : -1;
    if (at >= 0) model.blocks[at] = block; else model.blocks.push(block);
    if (model.blocks.length > MAX_BLOCKS) model.blocks.splice(0, model.blocks.length - MAX_BLOCKS);
  }
  return model;
}

/** Extracts visible component bounds from an iOS draw-list frame in the apk-browser-lab layoutBounds shape. One implementation with Show layout bounds: frameElements (layout-bounds.mjs). */
export function layoutBoundsFromFrame(frame) {
  return frameElements(frame).map((e, id) => {
    const { left, top, right, bottom } = e.bounds, image = e.kind === 'image', text = e.kind === 'text';
    return {
      key: e.key,
      kind: text ? 'text' : image ? 'image' : 'view',
      name: text ? 'Text' : image ? 'Image' : e.kind === 'container' ? 'Container' : 'View',
      nameSource: 'frame',
      id,
      viewId: null,
      bounds: { left, top, right, bottom },
      size: { width: right - left, height: bottom - top },
      texts: text && e.text ? [e.text] : [],
      editableText: null,
      role: text ? 'text' : null,
      testTag: e.testTag ?? null,
      contentDescriptions: e.accessibilityLabel ? [e.accessibilityLabel] : [],
      actions: [],
      enabled: true,
      modifiers: [],
      measurePolicy: null,
      type: e.command,
      hasImage: image,
    };
  });
}

/** Matches a target string/object against layoutBounds elements (matching apk-browser-lab's lab.find / lab.highlight). */
export function matchFrameTargets(elements, target) {
  if (target === undefined || target === null) return [];
  if (typeof target === 'string' || typeof target === 'number') {
    const q = String(target), low = q.toLowerCase();
    const exact = elements.filter((el) => el.key === q || el.testTag === q || String(el.id) === q || el.texts.includes(q));
    if (exact.length) return exact;
    return elements.filter((el) => el.texts.some((t) => t.toLowerCase().includes(low)) || (el.testTag && el.testTag.toLowerCase().includes(low)));
  }
  if (typeof target === 'object') {
    if (target.key) return elements.filter((el) => el.key === String(target.key));
    const matches = elements.filter((el) => {
      if (target.testTag && el.testTag !== String(target.testTag)) return false;
      if (target.kind && el.kind !== String(target.kind)) return false;
      if (target.name && !el.name.toLowerCase().includes(String(target.name).toLowerCase())) return false;
      if (target.role && el.role !== String(target.role)) return false;
      if (target.text) {
        const want = String(target.text).toLowerCase();
        if (!el.texts.some((t) => t.toLowerCase().includes(want))) return false;
      }
      if (target.contentDescription) {
        const want = String(target.contentDescription).toLowerCase();
        if (!el.contentDescriptions.some((t) => t.toLowerCase().includes(want))) return false;
      }
      return true;
    });
    if (Number.isInteger(target.index) && target.index >= 0) {
      return matches[target.index] ? [matches[target.index]] : [];
    }
    return matches;
  }
  return [];
}

export function screenFromFrame(frameObj, { packageName = null, frame = 0, running = false, readySince = null } = {}) {
  const hasFrame = !!frameObj && !frameObj.launchScreen;
  return {
    activity: hasFrame ? (frameObj.activity ?? packageName ?? 'UIWindow') : null,
    activityStack: hasFrame ? [frameObj.activity ?? packageName ?? 'UIWindow'] : [],
    tasks: [],
    windows: hasFrame ? [{ id: 0, kind: 'window', modal: false, visible: true, focused: true }] : [],
    dialogs: 0,
    canGoBack: false,
    closed: !running && !hasFrame,
    packageName,
    bundleId: packageName,
    frame,
    width: frameObj?.width ?? null,
    height: frameObj?.height ?? null,
    ready: {
      ready: hasFrame,
      activity: hasFrame ? (frameObj.activity ?? packageName ?? 'UIWindow') : null,
      readySince: hasFrame ? readySince : null,
      waitingFor: hasFrame ? [] : ['first frame'],
      network: 0,
      onlyNetwork: false,
      fragments: [],
    },
  };
}

export const screenKey = (screen) => JSON.stringify([screen.activity, screen.packageName, screen.closed, screen.ready?.ready ?? null]);

function defaultCreateWorker(name) {
  if (typeof Worker === 'undefined' || typeof Blob === 'undefined' || typeof URL?.createObjectURL !== 'function') {
    throw new Error('This browser does not offer module Web Workers: plugins are unavailable.');
  }
  const url = URL.createObjectURL(new Blob([pluginWorkerSource()], { type: 'text/javascript' }));
  const worker = new Worker(url, { type: 'module', name: `ios-lab-plugin:${String(name).slice(0, 40)}` });
  return { worker, release: () => URL.revokeObjectURL(url) };
}

export function createPluginHost({
  getEngine = () => null,
  createWorker = defaultCreateWorker,
  now = () => performance.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (id) => clearTimeout(id),
  onChange = () => {},
  onStopped = () => {},
  getPackage = () => null,
  isRunning = () => false,
  captureImage = null,
  actions = null,
  power = 'normal',
} = {}) {
  let powerLevel = sanitizePower(power), P = powerParams(powerLevel);
  const plugins = new Map();
  let lastFrame = null, frame = 0, readySince = null, screen = null, screenSig = null;
  let logBuffer = [], logDropped = 0, netPending = new Map(), eventTimer = null, logSeq = 0;
  const cache = new Map();
  let cacheFrame = -1;
  const vmQueue = [];
  let vmBusy = false, vmLastAt = -Infinity, vmTimer = null;
  let workerStats = null;
  const stats = { vmQueries: 0, cacheHits: 0, vmMs: 0, events: 0, workersStarted: 0 };

  const running = () => [...plugins.values()].filter((p) => p.worker);
  const subscribed = (name) => running().filter((p) => p.subs.has(name));
  const changed = (plugin) => { try { onChange(plugin.id); } catch { /* panel error */ } };
  const currentScreen = () => {
    if (!screen || screen.frame !== frame) {
      screen = screenFromFrame(lastFrame, { packageName: getPackage() ?? null, frame, running: isRunning(), readySince });
    }
    return screen;
  };
  const send = (plugin, message) => { try { plugin.worker?.postMessage(message); } catch { /* terminated */ } };
  const record = (plugin, list, item, max) => { list.push(item); if (list.length > max) list.splice(0, list.length - max); };

  function scheduleEvents() { if (eventTimer === null) eventTimer = setTimer(flushEvents, EVENT_MS); }
  function flushEvents() {
    eventTimer = null;
    if (logBuffer.length) {
      const batch = logBuffer; logBuffer = [];
      const dropped = logDropped; logDropped = 0;
      for (const plugin of subscribed('log')) {
        plugin.stats.logLines += batch.length;
        plugin.stats.logDropped += dropped;
        send(plugin, { t: 'event', name: 'log', data: batch });
      }
      stats.events++;
    }
    if (netPending.size) {
      const batch = [...netPending.values()];
      netPending = new Map();
      for (const plugin of subscribed('network')) send(plugin, { t: 'event', name: 'network', data: batch });
      stats.events++;
    }
  }

  // ---- Paced VM queries -------------------------------------------------------------------------------------------
  function pumpVm() {
    if (vmBusy || vmTimer !== null || !vmQueue.length) return;
    const wait = vmLastAt + P.vmGapMs - now();
    if (wait > 0) { vmTimer = setTimer(() => { vmTimer = null; pumpVm(); }, wait); return; }
    const job = vmQueue.shift();
    vmBusy = true; vmLastAt = now(); stats.vmQueries++;
    const started = now();
    Promise.resolve().then(() => {
      const engine = getEngine();
      if (!engine?.worker) throw Object.assign(new Error('No app is running.'), { code: 'no-app' });
      if (job.method === 'invoke') return engine.invokeMethod(job.args);
      if (job.method === 'hook') return engine.methodHook({ op: 'add', ...(job.args ?? {}) });
      if (job.method === 'unhook') return engine.methodHook({ op: 'remove', ...(job.args ?? {}) });
      if (job.method === 'hooks') return engine.methodHook({ op: 'list', ...(job.args ?? {}) }).then((r) => r?.hooks ?? []);
      if (job.method === 'methods') {
        if (typeof engine.codeService === 'function') {
          return engine.codeService('methods', job.args).catch((err) => (
            err === undefined || /Unknown code service|not supported/i.test(err?.message ?? '')
              ? engine.pluginQuery('methods', job.args, powerLevel)
              : Promise.reject(err)
          ));
        }
        return engine.pluginQuery('methods', job.args, powerLevel);
      }
      if (job.method === 'composeTree') return engine.pluginQuery('viewTree', job.args, powerLevel);
      if (job.method.startsWith('code') && typeof engine.codeService === 'function') {
        const subOp = job.method.slice(4);
        const mapped = subOp === 'Files' ? 'listFiles' : subOp[0].toLowerCase() + subOp.slice(1);
        return engine.codeService(mapped, job.args);
      }
      if (job.method.startsWith('debug') && typeof engine.debugOp === 'function') {
        const subOp = job.method.slice(5);
        const mapped = subOp[0].toLowerCase() + subOp.slice(1);
        return engine.debugOp(mapped, job.args);
      }
      return engine.pluginQuery(job.method, job.args, powerLevel);
    }).then((reply) => {
      if (reply && typeof reply === 'object' && 'powerStatus' in reply) {
        if (reply.powerStatus) workerStats = reply.powerStatus;
        job.resolve(reply.value ?? null);
      } else {
        job.resolve(reply ?? null);
      }
    }, (error) => job.reject(error))
      .finally(() => { stats.vmMs += now() - started; vmBusy = false; vmLastAt = now(); pumpVm(); });
  }
  const vmCall = (method, args) => new Promise((resolve, reject) => { vmQueue.push({ method, args, resolve, reject }); pumpVm(); });
  function cached(key, run) {
    if (cacheFrame !== frame) { cache.clear(); cacheFrame = frame; }
    const hit = cache.get(key);
    if (hit) { stats.cacheHits++; return hit; }
    const promise = run();
    cache.set(key, promise);
    promise.catch(() => { if (cache.get(key) === promise) cache.delete(key); });
    return promise;
  }

  const EMPTY = { viewModels: () => [], fragments: () => [], activity: () => null };
  const pageCaller = { id: 'page', name: 'page', worker: {}, stats: { queries: 0, logLines: 0, logDropped: 0, droppedMessages: 0 }, lastShotAt: -Infinity };

  function buttonCall(plugin, args) {
    const op = String(args?.op ?? ''), list = plugin.buttons;
    const find = (id) => list.find((b) => b.id === String(id ?? '')) ?? null;
    if (op === 'add') {
      const wanted = buttonId(args.config?.id), existing = wanted ? find(wanted) : null;
      if (existing) { Object.assign(existing, sanitizeButtonConfig(args.config, existing)); changed(plugin); return { id: existing.id, replaced: true, button: buttonOut(existing) }; }
      if (list.length >= BUTTON_LIMITS.perPlugin) throw Object.assign(new Error(`At most ${BUTTON_LIMITS.perPlugin} buttons per plugin.`), { code: 'limit' });
      let id = wanted;
      while (!id || find(id)) id = `b${++plugin.buttonSeq}`;
      const button = { id, ...sanitizeButtonConfig(args.config), busy: false, clicks: 0 };
      list.push(button); changed(plugin);
      return { id, replaced: false, button: buttonOut(button) };
    }
    if (op === 'list') return list.map(buttonOut);
    if (op === 'clear') { const removed = list.length; list.splice(0); finishClicks(plugin, null, { ok: false, reason: 'removed' }); changed(plugin); return { removed }; }
    const button = find(args.id);
    if (!button) throw Object.assign(new Error('Button removed or unknown.'), { code: 'not-found' });
    if (op === 'update') { Object.assign(button, sanitizeButtonConfig(args.config, button)); changed(plugin); return buttonOut(button); }
    if (op === 'remove') { list.splice(list.indexOf(button), 1); finishClicks(plugin, button.id, { ok: false, reason: 'removed' }); changed(plugin); return { removed: 1 }; }
    throw Object.assign(new Error(`Unknown button operation: ${op.slice(0, 20)}`), { code: 'bad-args' });
  }

  function finishClicks(plugin, id, result) {
    for (const [key, waiters] of plugin.clickWaiters) {
      if (id !== null && key !== id) continue;
      plugin.clickWaiters.delete(key);
      for (const resolve of waiters) resolve(result);
    }
  }

  async function serve(plugin, method, args) {
    if (method === 'screen') return currentScreen();
    if (method === 'button') {
      if (plugin === pageCaller) throw Object.assign(new Error('Buttons belong to a plugin.'), { code: 'unsupported' });
      return buttonCall(plugin, args ?? {});
    }
    if (method === 'layoutBounds') return layoutBoundsFromFrame(lastFrame);
    if (method === 'find') {
      const elements = layoutBoundsFromFrame(lastFrame);
      return matchFrameTargets(elements, args?.target).slice(0, 200);
    }
    if (method === 'highlight') {
      const action = actions?.highlight;
      if (typeof action !== 'function') throw Object.assign(new Error('lab.highlight is not available here.'), { code: 'unsupported' });
      const caller = { id: plugin.id, name: plugin.name }, op = String(args?.op ?? 'show');
      if (op !== 'show') return action(caller, { op, id: args?.id, options: args?.options });
      const elements = layoutBoundsFromFrame(lastFrame);
      const matches = matchFrameTargets(elements, args?.target);
      if (!matches.length && args?.options?.required !== false) throw Object.assign(new Error('Target component not found on screen.'), { code: 'not-found' });
      return action(caller, { op: 'show', id: args?.options?.id, target: args?.target, matches, elements, options: args?.options });
    }
    if (ACTION_METHODS.has(method)) {
      const action = actions?.[method];
      if (typeof action !== 'function') throw Object.assign(new Error(`lab.${method} is not available here.`), { code: 'unsupported' });
      return action({ id: plugin.id, name: plugin.name }, args ?? {});
    }
    if (method === 'screenshot') {
      if (typeof captureImage !== 'function') throw Object.assign(new Error('Image capture is not available on this page.'), { code: 'unsupported' });
      if (plugin !== pageCaller) {
        const wait = (plugin.lastShotAt ?? -Infinity) + SCREENSHOT_MS - now();
        if (wait > 0) await new Promise((r) => setTimer(r, wait));
        if (!plugin.worker) throw Object.assign(new Error('Plugin stopped.'), { code: 'stopped' });
        plugin.lastShotAt = now();
      }
      let region = null, matchedEl = null, matchCount = 0;
      if (args?.target !== undefined && args?.target !== null) {
        const matches = matchFrameTargets(layoutBoundsFromFrame(lastFrame), args.target);
        if (!matches.length) throw Object.assign(new Error('Target component not found on screen.'), { code: 'not-found' });
        matchedEl = matches[0]; matchCount = matches.length;
        region = matchedEl.bounds;
      } else if (args?.key) {
        matchedEl = layoutBoundsFromFrame(lastFrame).find((e) => e.key === String(args.key)) ?? null;
        if (!matchedEl) throw Object.assign(new Error(`Element ${String(args.key).slice(0, 60)} is not on the screen.`), { code: 'not-found' });
        region = matchedEl.bounds;
      } else if (args?.bounds) {
        const b = args.bounds;
        if (![b?.left, b?.top, b?.right, b?.bottom].every(Number.isFinite) || !(b.right > b.left && b.bottom > b.top)) {
          throw Object.assign(new Error('bounds needs { left, top, right, bottom } with an area.'), { code: 'bad-args' });
        }
        region = { left: b.left, top: b.top, right: b.right, bottom: b.bottom };
      }
      const shot = await captureImage({ region, padding: matchedEl ? Number(args?.padding) || 0 : 0, maxWidth: args?.maxWidth, type: args?.type, quality: args?.quality, preferDataUrl: plugin === pageCaller && args?.preferDataUrl === true });
      return matchedEl ? { ...shot, element: matchedEl, matches: matchCount } : shot;
    }
    if (method === 'compositionLocals' || method === 'findCompositionLocal') {
      const targetName = String(args?.name ?? args?.type ?? '').trim().toLowerCase();
      const [vms, tree] = await Promise.all([
        ask(plugin, 'viewModels', {}).catch(() => []),
        ask(plugin, 'viewTree', {}).catch(() => null),
      ]);
      const items = [];
      for (const vm of Array.isArray(vms) ? vms : []) {
        items.push({ source: 'viewModel', name: vm.className, handle: vm.handle, library: !!vm.library });
      }
      const walkTree = (node) => {
        if (!node || typeof node !== 'object') return;
        if (node.env || node.environment) {
          items.push({ source: 'environment', name: node.className ?? node.role ?? 'View', value: node.env ?? node.environment });
        }
        for (const c of node.children ?? []) walkTree(c);
      };
      for (const w of tree?.windows ?? []) walkTree(w);
      return targetName ? items.filter((i) => String(i.name ?? '').toLowerCase().includes(targetName)) : items;
    }
    if (method === 'batch') {
      const queries = Array.isArray(args?.queries) ? args.queries : null;
      if (!queries || !queries.length || queries.length > BATCH_MAX) throw Object.assign(new Error(`lab.batch takes 1 to ${BATCH_MAX} queries.`), { code: 'bad-args' });
      for (const item of queries) if (!BATCH_QUERIES.includes(item?.query)) throw Object.assign(new Error(`Not allowed in lab.batch: ${String(item?.query).slice(0, 40)}`), { code: 'bad-query' });
    }
    if (!VM_METHODS.has(method)) throw Object.assign(new Error(`Unknown method: ${String(method).slice(0, 40)}`), { code: 'bad-query' });
    try {
      const payload = MUTATING_VM_METHODS.has(method) ? { ...(args ?? {}), owner: plugin.id } : args;
      const res = await ask(plugin, method, payload);
      if (method === 'hook' || method === 'unhook' || method === 'codeEditFile' || method === 'codeRevertFile' || method === 'codeEditMethod') {
        actions?.modifiedUpdate?.();
      }
      return res;
    }
    catch (error) {
      if ((error?.code === 'no-app' || error?.code === 'no-apk') && EMPTY[method]) return EMPTY[method]();
      throw error;
    }
  }

  async function ask(plugin, method, args) {
    const engine = getEngine();
    if (!engine?.worker && EMPTY[method]) return EMPTY[method]();
    plugin.stats.queries++;
    const safeArgs = JSON.parse(JSON.stringify(args ?? {}));
    if (MUTATING_VM_METHODS.has(method)) return vmCall(method, safeArgs);
    return cached(`${method}:${JSON.stringify(safeArgs)}`, () => vmCall(method, safeArgs));
  }

  // ---- Plugin Workers ---------------------------------------------------------------------------------------------
  function onMessage(plugin, data) {
    if (!data || typeof data !== 'object' || !plugin.worker) return;
    const t = now();
    if (t - plugin.rate.at >= 1000) { plugin.rate.at = t; plugin.rate.count = 0; }
    if (++plugin.rate.count > MAX_MESSAGES_PER_SECOND) { plugin.stats.droppedMessages++; return; }
    switch (data.t) {
      case 'ready':
        plugin.release?.(); plugin.release = null;
        send(plugin, { t: 'power', watchMinMs: P.watchMinMs });
        send(plugin, { t: 'start', id: plugin.id, name: plugin.name, code: plugin.code, info: { packageName: getPackage() ?? null } });
        return;
      case 'started': plugin.status = 'rodando'; changed(plugin); return;
      case 'done': if (!data.ok) { plugin.status = 'erro'; if (data.phase === 'compile') stopWorker(plugin, 'erro'); } plugin.finished = true; changed(plugin); return;
      case 'error':
        record(plugin, plugin.errors, { phase: clipText(data.phase, 40), message: clipText(data.message, 2000), stack: clipText(data.stack, 4000), at: Date.now() }, MAX_ERRORS);
        plugin.errorCount++;
        if (data.phase === 'compile' || data.phase === 'run') plugin.status = 'erro';
        changed(plugin);
        return;
      case 'console':
        record(plugin, plugin.console, { level: ['log', 'info', 'warn', 'error', 'debug'].includes(data.level) ? data.level : 'log', text: clipText(data.text, 2000), at: Date.now() }, MAX_CONSOLE);
        changed(plugin);
        return;
      case 'ui': applyUiOps(plugin.output, data.ops); changed(plugin); return;
      case 'clicked': {
        const id = String(data.id ?? ''), button = plugin.buttons.find((item) => item.id === id), started = plugin.clickStarted.get(id) ?? now();
        plugin.clickStarted.delete(id);
        if (button) button.busy = false;
        finishClicks(plugin, id, { ok: data.ok !== false, handlers: Number(data.handlers) || 0, ms: Math.round(now() - started), ...(data.ok === false ? { error: clipText(data.error, 400) } : {}) });
        changed(plugin);
        return;
      }
      case 'sub': {
        const name = String(data.name);
        if (!PLUGIN_EVENTS.includes(name)) return;
        if (data.on) plugin.subs.add(name); else plugin.subs.delete(name);
        return;
      }
      case 'routeDecision':
        actions?.routeDecision?.({ owner: plugin.id, routeReqId: data.routeReqId, decision: data.decision });
        return;
      case 'call': {
        const id = data.id;
        if (!Number.isSafeInteger(id)) return;
        if (plugin.pendingCalls >= MAX_PENDING_CALLS) {
          send(plugin, { t: 'reply', id, ok: false, error: { code: 'busy', message: `More than ${MAX_PENDING_CALLS} pending queries in this plugin; wait for the replies.` } });
          return;
        }
        plugin.pendingCalls++;
        serve(plugin, String(data.method), data.args)
          .then((value) => send(plugin, { t: 'reply', id, ok: true, value }), (error) => send(plugin, { t: 'reply', id, ok: false, error: { code: error?.code ?? 'failed', message: clipText(error?.message ?? error, 400), ...(error?.exception ? { exception: error.exception } : {}), ...(error?.errors ? { errors: error.errors } : {}) } }))
          .finally(() => { plugin.pendingCalls--; });
        return;
      }
      default: return;
    }
  }

  function startWorker(plugin) {
    if (plugin.worker) return;
    let created;
    try { created = createWorker(plugin.name); }
    catch (error) {
      plugin.status = 'erro';
      record(plugin, plugin.errors, { phase: 'worker', message: clipText(error?.message ?? error, 2000), stack: '', at: Date.now() }, MAX_ERRORS);
      changed(plugin);
      return;
    }
    Object.assign(plugin, { worker: created.worker, release: created.release ?? null, status: 'iniciando', subs: new Set(), pendingCalls: 0, finished: false, startedAt: Date.now(), rate: { at: now(), count: 0 } });
    plugin.output = { blocks: [], badge: '' }; plugin.buttons = []; plugin.buttonSeq = 0; plugin.clickStarted = new Map();
    stats.workersStarted++;
    const worker = created.worker;
    worker.onmessage = (event) => { if (plugin.worker === worker) onMessage(plugin, event.data); };
    worker.onerror = (event) => {
      if (plugin.worker !== worker) return;
      event?.preventDefault?.();
      record(plugin, plugin.errors, { phase: 'worker', message: clipText(event?.message || 'The plugin Worker failed.', 2000), stack: '', at: Date.now() }, MAX_ERRORS);
      plugin.errorCount++;
      stopWorker(plugin, 'erro');
    };
    worker.onmessageerror = () => { if (plugin.worker === worker) plugin.stats.droppedMessages++; };
    changed(plugin);
  }

  function stopWorker(plugin, status = 'parado') {
    const worker = plugin.worker;
    if (worker) {
      plugin.worker = null;
      try { worker.terminate(); } catch { /* gone */ }
      plugin.release?.(); plugin.release = null;
      try { onStopped(plugin.id); } catch { /* panel error */ }
    }
    plugin.subs = new Set(); plugin.pendingCalls = 0; plugin.status = status;
    plugin.buttons = []; plugin.clickStarted = new Map();
    finishClicks(plugin, null, { ok: false, reason: 'stopped' });
    changed(plugin);
  }

  const normalize = (item) => ({ id: String(item.id), name: String(item.name ?? 'Plugin').slice(0, 120), code: String(item.code ?? ''), enabled: !!item.enabled, packageFilter: String(item.packageFilter ?? '') });
  const blank = (item) => ({
    ...normalize(item), worker: null, release: null, status: 'parado', reason: '', subs: new Set(),
    output: { blocks: [], badge: '' }, buttons: [], buttonSeq: 0, clickWaiters: new Map(), clickStarted: new Map(),
    console: [], errors: [], errorCount: 0, pendingCalls: 0, finished: false, userStopped: false,
    startedAt: null, rate: { at: 0, count: 0 }, stats: { queries: 0, logLines: 0, logDropped: 0, droppedMessages: 0 },
  });

  function reconcile() {
    const pkg = getPackage() ?? null;
    for (const plugin of plugins.values()) {
      const should = plugin.enabled && !plugin.userStopped && packageMatches(plugin.packageFilter, pkg);
      plugin.reason = !plugin.enabled ? 'off' : plugin.userStopped ? 'stopped in the panel' : !packageMatches(plugin.packageFilter, pkg) ? (pkg ? `only for ${plugin.packageFilter}` : 'waiting for an app of the bundle id') : '';
      if (should && !plugin.worker && plugin.status !== 'erro') startWorker(plugin);
      else if (!should && plugin.worker) stopWorker(plugin);
      else changed(plugin);
    }
  }

  return {
    setPlugins(list) {
      const next = new Map();
      for (const item of Array.isArray(list) ? list : []) {
        if (!item?.id) continue;
        const data = normalize(item);
        let plugin = plugins.get(data.id);
        if (!plugin) plugin = blank(data);
        else {
          const restart = plugin.worker && (plugin.code !== data.code || plugin.name !== data.name);
          if (plugin.enabled !== data.enabled || plugin.code !== data.code) {
            plugin.userStopped = false;
            if (plugin.status === 'erro' && !plugin.worker) plugin.status = 'parado';
          }
          Object.assign(plugin, data);
          if (restart) stopWorker(plugin);
        }
        next.set(data.id, plugin);
      }
      for (const [id, plugin] of plugins) if (!next.has(id)) stopWorker(plugin);
      plugins.clear();
      for (const [id, plugin] of next) plugins.set(id, plugin);
      reconcile();
    },
    stop(id) { const p = plugins.get(id); if (!p) return; p.userStopped = true; stopWorker(p); p.reason = 'stopped in the panel'; changed(p); },
    restart(id) { const p = plugins.get(id); if (!p) return; stopWorker(p); p.userStopped = false; p.status = 'parado'; p.console = []; p.errors = []; p.errorCount = 0; reconcile(); },
    query(method, args = {}) { return serve(pageCaller, String(method), args ?? {}); },
    refresh(id) {
      const p = plugins.get(id);
      if (!p?.worker || !p.subs.has('refresh')) return false;
      send(p, { t: 'event', name: 'refresh', data: { at: Date.now() } });
      stats.events++;
      return true;
    },
    emit(id, name, data) {
      const p = plugins.get(id);
      if (!p?.worker || !p.subs.has(name)) return false;
      send(p, { t: 'event', name, data });
      stats.events++;
      return true;
    },
    clickButton(id, buttonKey, { by = 'user' } = {}) {
      const plugin = plugins.get(String(id));
      if (!plugin) return Promise.resolve({ ok: false, reason: 'not-found' });
      if (!plugin.worker) return Promise.resolve({ ok: false, reason: 'stopped' });
      const button = plugin.buttons.find((item) => item.id === String(buttonKey));
      if (!button) return Promise.resolve({ ok: false, reason: 'not-found' });
      if (button.disabled) return Promise.resolve({ ok: false, reason: 'disabled' });
      if (button.busy) return Promise.resolve({ ok: false, reason: 'busy' });
      button.busy = true; button.clicks = (button.clicks ?? 0) + 1; plugin.clickStarted.set(button.id, now());
      const before = new Map(plugin.output.blocks.filter((b) => b.id !== null).map((b) => [b.id, b]));
      const done = new Promise((resolve) => {
        const list = plugin.clickWaiters.get(button.id) ?? [];
        list.push(resolve);
        plugin.clickWaiters.set(button.id, list);
      });
      send(plugin, { t: 'click', id: button.id, by: by === 'mcp' ? 'mcp' : 'user' });
      stats.events++;
      changed(plugin);
      return done.then((result) => (typeof result.handlers !== 'number' ? result : {
        ...result,
        outputs: outputsOf(plugin.output),
        written: plugin.output.blocks.filter((b) => b.id !== null && before.get(b.id) !== b).map((b) => b.id),
      }));
    },
    snapshot(frameObj) {
      if (frameObj && !frameObj.launchScreen && readySince === null) readySince = Date.now();
      lastFrame = frameObj ?? null;
      frame++;
      if (!plugins.size || !running().length) return;
      const next = currentScreen(), sig = screenKey(next);
      if (sig !== screenSig) {
        screenSig = sig;
        for (const p of subscribed('screen')) send(p, { t: 'event', name: 'screen', data: next });
        stats.events++;
      }
      if (frameObj && subscribed('frame').length) {
        const frameSummary = {
          frame,
          width: frameObj.width ?? null,
          height: frameObj.height ?? null,
          activity: frameObj.activity ?? next.activity ?? null,
          elementCount: Array.isArray(frameObj.commands) ? frameObj.commands.length : 0,
        };
        for (const p of subscribed('frame')) send(p, { t: 'event', name: 'frame', data: frameSummary });
        stats.events++;
      }
    },
    hookCalls(calls) {
      const list = Array.isArray(calls) ? calls : [];
      if (!list.length || !plugins.size) return;
      for (const p of subscribed('call')) {
        const own = list.filter((c) => c.owner === p.id);
        for (const c of own) send(p, { t: 'event', name: 'call', data: c });
      }
    },
    debugEvent(ev) {
      if (!ev || !plugins.size) return;
      for (const p of subscribed('debug')) send(p, { t: 'event', name: 'debug', data: ev });
    },
    notifyOwner(owner, name, data) {
      const p = plugins.get(String(owner));
      if (!p?.worker) return false;
      send(p, { t: 'event', name, data });
      return true;
    },
    consoleLog(entries) {
      if (!plugins.size || !subscribed('log').length) return;
      const list = Array.isArray(entries) ? entries : [entries];
      for (const e of list) {
        if (!e) continue;
        logBuffer.push({
          seq: ++logSeq,
          stream: e.stream ?? 'oslog',
          level: e.level ?? (e.stream === 'stderr' ? 'error' : 'default'),
          tag: e.subsystem ?? e.stream ?? 'app',
          subsystem: e.subsystem ?? null,
          category: e.category ?? null,
          message: String(e.message ?? ''),
          time: e.time ?? now(),
          wall: e.epoch ?? Date.now(),
        });
      }
      if (logBuffer.length > MAX_LOG_BATCH) {
        logDropped += logBuffer.length - MAX_LOG_BATCH;
        logBuffer = logBuffer.slice(logBuffer.length - MAX_LOG_BATCH);
      }
      if (logBuffer.length) scheduleEvents();
    },
    netlog(entry) {
      if (!entry || !plugins.size || !subscribed('network').length) return;
      const key = entry.id ?? entry.seq ?? `${entry.method}:${entry.url}:${Date.now()}`;
      netPending.set(key, entry);
      if (netPending.size > MAX_LOG_BATCH) netPending = new Map([...netPending].slice(-MAX_LOG_BATCH));
      scheduleEvents();
    },
    vmChanged() {
      cache.clear(); cacheFrame = -1; frame++; lastFrame = null; readySince = null; screenSig = null;
      reconcile();
      const next = currentScreen();
      for (const p of subscribed('screen')) send(p, { t: 'event', name: 'screen', data: next });
    },
    list() { return [...plugins.values()]; },
    get(id) { return plugins.get(id) ?? null; },
    outputs(idOrName) {
      const key = String(idOrName ?? '');
      const plugin = plugins.get(key) ?? [...plugins.values()].find((item) => item.name === key);
      return plugin ? outputsOf(plugin.output) : null;
    },
    get runningCount() { return running().length; },
    get stats() { return { ...stats, queued: vmQueue.length, running: running().length, power: powerLevel, worker: workerStats }; },
    get power() { return powerLevel; },
    get workerStats() { return workerStats; },
    setWorkerStats(status) { workerStats = status ?? null; },
    setPower(level) {
      const next = sanitizePower(level);
      if (next === powerLevel) return powerLevel;
      powerLevel = next; P = powerParams(next);
      for (const p of running()) send(p, { t: 'power', watchMinMs: P.watchMinMs });
      if (vmTimer !== null) { clearTimer(vmTimer); vmTimer = null; pumpVm(); }
      return powerLevel;
    },
    dispose() {
      for (const p of plugins.values()) stopWorker(p);
      plugins.clear();
      if (eventTimer !== null) clearTimer(eventTimer);
      eventTimer = null;
      if (vmTimer !== null) clearTimer(vmTimer);
      vmTimer = null;
    },
  };
}
