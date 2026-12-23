// Dedicated module Worker runtime for page plugins (matching apk-browser-lab's src/plugin-runtime.js `lab` contract).
// Serialized with Function.prototype.toString() into a Blob URL so each plugin runs in its own isolated Worker.
// Self-contained: no closure over outer module variables inside pluginWorkerMain.

export function pluginWorkerMain(scope) {
  const post = (message) => { try { scope.postMessage(message); } catch { /* page gone */ } };
  const MAX_TEXT = 4000, UI_FLUSH_MS = 100, UI_MAX_OPS = 200;
  const pending = new Map(), handlers = new Map();
  let nextCall = 1, started = false;

  const textOf = (value) => {
    if (typeof value === 'string') return value;
    try {
      const seen = new WeakSet();
      return JSON.stringify(value, (_k, item) => {
        if (typeof item === 'bigint') return String(item);
        if (item && typeof item === 'object') {
          if (seen.has(item)) return '[cycle]';
          seen.add(item);
        }
        return item;
      });
    } catch { return String(value); }
  };
  const clip = (text) => { text = String(text); return text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) + '…' : text; };

  const consoleOut = {};
  for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
    consoleOut[level] = (...args) => post({ t: 'console', level, text: clip(args.map(textOf).join(' ')) });
  }
  try { scope.console = Object.assign(Object.create(scope.console ?? null), consoleOut); } catch { /* read-only console */ }

  const reportError = (error, phase) => post({
    t: 'error',
    phase,
    message: clip(error?.message ?? String(error)),
    stack: clip(String(error?.stack ?? '')).split('\n').slice(0, 12).join('\n'),
  });
  scope.addEventListener?.('error', (event) => { event.preventDefault?.(); reportError(event.error ?? { message: event.message }, 'uncaught'); });
  scope.addEventListener?.('unhandledrejection', (event) => { event.preventDefault?.(); reportError(event.reason, 'promise'); });

  const call = (method, args) => new Promise((resolve, reject) => {
    const id = nextCall++;
    pending.set(id, { resolve, reject });
    post({ t: 'call', id, method, args });
  });

  // Coalesced UI ops flushed at most every UI_FLUSH_MS
  let uiOps = [], uiTimer = null;
  const flushUi = () => {
    uiTimer = null;
    if (!uiOps.length) return;
    const ops = uiOps;
    uiOps = [];
    post({ t: 'ui', ops });
  };
  const pushUi = (op) => {
    if (op.op === 'clear') uiOps = [];
    else if (op.id !== undefined) uiOps = uiOps.filter((o) => o.id !== op.id || o.op === 'clear');
    else if (op.op === 'badge') uiOps = uiOps.filter((o) => o.op !== 'badge');
    uiOps.push(op);
    if (uiOps.length > UI_MAX_OPS) uiOps = uiOps.slice(uiOps.length - UI_MAX_OPS);
    if (uiTimer === null) uiTimer = setTimeout(flushUi, UI_FLUSH_MS);
  };
  const blockId = (options) => (options && options.id !== undefined && options.id !== null ? String(options.id).slice(0, 80) : undefined);
  const plain = (value) => { try { return JSON.parse(textOf(value)); } catch { return String(value); } };

  const ui = Object.freeze({
    text: (text, options) => pushUi({ op: 'text', id: blockId(options), text: clip(textOf(text)) }),
    kv: (object, options) => pushUi({
      op: 'kv',
      id: blockId(options),
      entries: Object.entries(object ?? {}).slice(0, 200).map(([k, v]) => [clip(k), clip(typeof v === 'string' ? v : textOf(v))]),
    }),
    table: (rows, columns, options) => {
      if (columns && !Array.isArray(columns) && typeof columns === 'object') { options = columns; columns = null; }
      const list = Array.isArray(rows) ? rows.slice(0, 500) : [];
      const cols = (Array.isArray(columns) && columns.length ? columns : [...new Set(list.flatMap((row) => (row && typeof row === 'object' ? Object.keys(row) : [])))]).slice(0, 20).map(String);
      pushUi({
        op: 'table',
        id: blockId(options),
        columns: cols,
        rows: list.map((row) => cols.map((col, ci) => {
          const val = Array.isArray(row) ? row[ci] : row?.[col];
          return val === undefined || val === null ? '' : clip(typeof val === 'string' ? val : textOf(val)).slice(0, 500);
        })),
      });
    },
    json: (value, options) => pushUi({ op: 'json', id: blockId(options), value: plain(value) }),
    image: (image, options) => {
      const blob = image && typeof image === 'object' && 'blob' in image ? image.blob : image;
      pushUi({ op: 'image', id: blockId(options), blob, caption: clip(textOf(options?.caption ?? '')), width: image?.width, height: image?.height });
    },
    clear: () => pushUi({ op: 'clear' }),
    badge: (text) => pushUi({ op: 'badge', text: clip(textOf(text ?? '')).slice(0, 40) }),
  });

  const wrapError = (error) => {
    const out = Object.assign(new Error(error?.message ?? 'Query failed.'), { code: error?.code ?? 'failed' });
    if (error?.exception) out.exception = error.exception;
    if (error?.errors) out.errors = error.errors;
    return out;
  };
  let watchMinMs = 250;
  const watches = new Set(), readyWrappers = new Map(), modals = new Map(), buttons = new Map();
  const routeHandlers = new Map(), tabsMap = new Map(), overlaysMap = new Map();
  let modalSubscribed = false, routeSubscribed = false, tabSubscribed = false, overlaySubscribed = false;
  const RUNTIME_EVENTS = ['screen', 'log', 'network', 'refresh', 'frame', 'modal', 'call', 'debug', 'net-route', 'tab-message', 'tab-closed', 'overlay-message', 'overlay-closed'];

  const buttonConfig = (options) => {
    const out = {};
    for (const key of ['id', 'label', 'icon', 'title', 'variant', 'disabled', 'placement']) {
      if (options?.[key] !== undefined) out[key] = options[key];
    }
    return out;
  };

  async function runClick(data) {
    const id = String(data.id ?? ''), entry = buttons.get(id), list = entry ? [...entry.handlers] : [];
    let ok = true, message = '';
    await Promise.all(list.map(async (fn) => {
      try { await fn({ id, by: data.by === 'mcp' ? 'mcp' : 'user', button: entry.handle }); }
      catch (error) { ok = false; message = clip(error?.message ?? String(error)).slice(0, 400); reportError(error, `button('${id}')`); }
    }));
    if (uiTimer !== null) { clearTimeout(uiTimer); flushUi(); }
    post({ t: 'clicked', id, ok, handlers: list.length, ...(ok ? {} : { error: message }) });
  }

  function buttonHandle(id) {
    let entry = buttons.get(id);
    if (entry) return entry;
    entry = { handlers: new Set(), state: null, handle: null };
    const listen = (fn) => { if (typeof fn !== 'function') throw new TypeError('button.onClick(function)'); entry.handlers.add(fn); return () => entry.handlers.delete(fn); };
    entry.handle = Object.freeze({
      id,
      get state() { return entry.state; },
      update: async (changes = {}) => { entry.state = await call('button', { op: 'update', id, config: buttonConfig(changes) }); return entry.state; },
      remove: async () => { buttons.delete(id); return call('button', { op: 'remove', id }); },
      onClick: listen,
    });
    buttons.set(id, entry);
    return entry;
  }

  const targetArg = (target) => {
    if (target === undefined || target === null || typeof target !== 'object') return target ?? null;
    if (target.key !== undefined && target.bounds) return { key: target.key, bounds: {} };
    const out = {};
    for (const key of ['id', 'key', 'testTag', 'viewId', 'nodeId', 'text', 'contentDescription', 'name', 'role', 'kind', 'index']) {
      if (target[key] !== undefined) out[key] = target[key];
    }
    return out;
  };
  const highlightOptions = (options) => {
    const out = {};
    for (const key of ['id', 'color', 'label', 'fill', 'width', 'padding', 'all', 'durationMs', 'required']) {
      if (options?.[key] !== undefined) out[key] = options[key];
    }
    return out;
  };
  const viewOptions = (options) => ({ depth: options?.depth, maxFields: options?.maxFields, maxItems: options?.maxItems, maxString: options?.maxString });
  const pathArg = (path) => (Array.isArray(path) ? path.map((part) => String(part ?? '')) : String(path ?? ''));

  async function pages(query, args, options) {
    const limit = Math.max(1, Math.min(500, Number(options?.limit) || 50));
    const maxPages = Math.max(1, Math.min(500, Number(options?.maxPages) || 100));
    const items = [];
    let after = Number(options?.after) || 0, scanned = 0, done = false, page = 0;
    for (; page < maxPages && items.length < limit && !done; page++) {
      const result = await call(query, { ...args, limit: limit - items.length, after, budgetMs: options?.budgetMs });
      items.push(...(result?.items ?? []));
      scanned += result?.scanned ?? 0;
      done = !!result?.done;
      after = result?.next ?? after;
      if (result?.next === null || result?.next === undefined) done = true;
    }
    return { items, scanned, done, next: done ? null : after, pages: page };
  }

  const lab = {
    on(name, fn) {
      name = String(name);
      if (typeof fn !== 'function') throw new TypeError('lab.on(name, function)');
      if (name === 'ready') {
        let was = false;
        const wrapped = (screen) => { const now = !!screen?.ready?.ready; if (now && !was) fn(screen); was = now; };
        readyWrappers.set(fn, wrapped);
        const off = lab.on('screen', wrapped);
        lab.screen().then((screen) => { if (screen?.ready?.ready && !was) { was = true; fn(screen); } }).catch(() => {});
        return () => { readyWrappers.delete(fn); off(); };
      }
      if (!RUNTIME_EVENTS.includes(name)) {
        throw new TypeError(`Unknown event: ${name}`);
      }
      let set = handlers.get(name);
      if (!set) { set = new Set(); handlers.set(name, set); post({ t: 'sub', name, on: true }); }
      set.add(fn);
      return () => lab.off(name, fn);
    },
    once(name, fn) {
      if (typeof fn !== 'function') throw new TypeError('lab.once(name, function)');
      let off = () => {};
      off = lab.on(name, (data) => {
        off();
        return fn(data);
      });
      return off;
    },
    off(name, fn) {
      if (String(name) === 'ready') {
        if (fn) { const w = readyWrappers.get(fn); readyWrappers.delete(fn); if (w) lab.off('screen', w); }
        else { for (const w of readyWrappers.values()) lab.off('screen', w); readyWrappers.clear(); }
        return;
      }
      const set = handlers.get(String(name));
      if (!set) return;
      if (fn) set.delete(fn); else set.clear();
      if (!set.size) { handlers.delete(String(name)); post({ t: 'sub', name: String(name), on: false }); }
    },
    screen: () => call('screen', {}),
    async waitReady(options = {}) {
      const until = Date.now() + Math.max(100, Number(options?.timeoutMs) || 15000);
      for (;;) {
        const screen = await lab.screen();
        if (screen?.ready?.ready) return screen;
        if (Date.now() >= until) {
          throw Object.assign(new Error(`The screen did not become ready: ${(screen?.ready?.waitingFor ?? ['waiting for first frame']).join('; ')}`), { code: 'timeout', screen });
        }
        await new Promise((r) => setTimeout(r, 100));
      }
    },
    reload: (mode = 'recreate') => call('reload', { mode: mode === 'reopen' ? 'reopen' : 'recreate' }),
    mock: (spec = {}) => call('mock', { ...spec, headers: spec?.headers, body: typeof spec?.body === 'string' || spec?.body === undefined ? spec?.body : JSON.stringify(spec.body) }),
    unmock: (id) => call('unmock', { id: String(id ?? '') }),
    mocks: () => call('mocks', {}),
    simctl: (command) => call('simctl', Array.isArray(command) ? { args: command.map(String) } : { command: String(command ?? '') }),
    adb: (command) => call('simctl', Array.isArray(command) ? { args: command.map(String) } : { command: String(command ?? '') }),
    async dataUrl(image) {
      const blob = image && typeof image === 'object' && 'blob' in image ? image.blob : image;
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let binary = '';
      for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      return `data:${blob.type || 'application/octet-stream'};base64,${btoa(binary)}`;
    },
    modal: Object.freeze({
      async open(options = {}) {
        if (!modalSubscribed) {
          modalSubscribed = true;
          lab.on('modal', (event) => {
            const entry = modals.get(event?.id);
            if (!entry) return;
            if (event.type === 'closed') { modals.delete(event.id); for (const fn of entry.close) fn(event.reason); }
            else if (event.type === 'message') for (const fn of entry.message) fn(event.data);
          });
        }
        const { id } = await call('modal', { op: 'open', title: String(options?.title ?? ''), size: String(options?.size ?? 'medium'), html: String(options?.html ?? '') });
        const entry = { message: new Set(), close: new Set() };
        modals.set(id, entry);
        return Object.freeze({
          id,
          update: (changes = {}) => call('modal', { op: 'update', id, ...(changes.title !== undefined ? { title: String(changes.title) } : {}), ...(changes.size !== undefined ? { size: String(changes.size) } : {}), ...(changes.html !== undefined ? { html: String(changes.html) } : {}) }),
          post: (data) => call('modal', { op: 'post', id, data }),
          close: () => call('modal', { op: 'close', id }),
          onMessage: (fn) => { entry.message.add(fn); return () => entry.message.delete(fn); },
          onClose: (fn) => { entry.close.add(fn); return () => entry.close.delete(fn); },
        });
      },
    }),
    layoutBounds: (options = {}) => call('layoutBounds', { names: options?.names !== false }),
    screenshot: (options = {}) => {
      const source = options?.bounds ?? options?.element ?? options?.node ?? null;
      const box = source ? (source.boundsInWindow ?? source.bounds ?? source) : null;
      if (options?.target !== undefined && options?.target !== null) return lab.capture(options.target, options);
      return call('screenshot', {
        key: options?.key ?? null,
        bounds: box ? { left: Number(box.left), top: Number(box.top), right: Number(box.right), bottom: Number(box.bottom) } : null,
        maxWidth: options?.maxWidth,
        type: options?.type,
      });
    },
    find: (target) => call('find', { target: targetArg(target) }),
    capture: (target, options = {}) => call('screenshot', { target: targetArg(target), padding: options?.padding, maxWidth: options?.maxWidth, type: options?.type }),
    async highlight(target, options = {}) {
      const state = await call('highlight', { op: 'show', target: targetArg(target), options: highlightOptions(options) });
      const id = state.id;
      let last = state;
      return Object.freeze({
        id,
        get state() { return last; },
        update: async (changes = {}) => { last = await call('highlight', { op: 'update', id, options: highlightOptions(changes) }); return last; },
        remove: () => call('highlight', { op: 'remove', id }),
      });
    },
    highlights: Object.freeze({ list: () => call('highlight', { op: 'list' }), clear: () => call('highlight', { op: 'clear' }) }),
    frame: () => call('frame', {}),

    // ---- Interaction, scroll, invoke, hooks, network routes, workspace UI, code & debugger ----
    tap: (target, options = {}) => call('tap', { target: targetArg(target), ...(options ?? {}) }),
    doubleTap: (target, options = {}) => call('doubleTap', { target: targetArg(target), ...(options ?? {}) }),
    longPress: (target, options = {}) => call('longPress', { target: targetArg(target), ...(options ?? {}) }),
    swipe: (from, to, options = {}) => call('swipe', { from: targetArg(from), to: targetArg(to), ...(options ?? {}) }),
    type: (text, options = {}) => call('type', { value: String(text ?? ''), ...(options ?? {}) }),
    key: (key, options = {}) => call('key', { key: String(key ?? ''), ...(options ?? {}) }),
    home: () => call('home', {}),
    wait: (target, options = {}) => call('wait', { target: targetArg(target), ...(options ?? {}) }),
    async waitFor(predicate, options = {}) {
      const timeoutMs = Math.max(50, Number(options?.timeoutMs) || 10000);
      const intervalMs = Math.max(20, Number(options?.intervalMs) || 100);
      const deadline = Date.now() + timeoutMs;
      if (typeof predicate === 'function') {
        for (;;) {
          const v = await predicate();
          if (v) return v;
          if (Date.now() >= deadline) throw Object.assign(new Error('waitFor timed out.'), { code: 'timeout' });
          await lab.sleep(intervalMs);
        }
      }
      for (;;) {
        const hits = await lab.find(predicate);
        if (hits?.length) return hits;
        if (Date.now() >= deadline) throw Object.assign(new Error('waitFor target not found before timeout.'), { code: 'timeout' });
        await lab.sleep(intervalMs);
      }
    },
    scrollInfo: (options = {}) => call('scrollInfo', options ?? {}),
    scrollTo: (target, options = {}) => call('scrollTo', typeof target === 'object' && target !== null && !target.$handle ? { ...target, ...(options ?? {}) } : { target: targetArg(target), ...(options ?? {}) }),
    scrollToPercent: (percent, options = {}) => call('scrollToPercent', typeof percent === 'object' && percent !== null ? percent : { percentY: Number(percent), ...(options ?? {}) }),

    viewModels: () => call('viewModels', {}),
    fragments: () => call('fragments', {}),
    activity: () => call('activity', {}),
    viewController: () => call('activity', {}),
    viewTree: (options = {}) => call('viewTree', options ?? {}),
    composeTree: (options = {}) => call('composeTree', options ?? {}),
    compositionLocals: (options = {}) => call('compositionLocals', options ?? {}),
    findCompositionLocal: (name) => call('findCompositionLocal', { name: String(name ?? '') }),
    inspect: (handle, options = {}) => call('inspect', { handle: String(handle?.$handle ?? handle?.handle ?? handle ?? ''), options: viewOptions(options) }),
    field: (handle, path = '', options = {}) => call('field', { handle: String(handle?.$handle ?? handle?.handle ?? handle ?? ''), path: pathArg(path), options: viewOptions(options) }),
    statics: (className, options = {}) => call('statics', { className: String(className ?? ''), options: viewOptions(options) }),
    staticField: (className, path = '', options = {}) => call('staticField', { className: String(className ?? ''), path: pathArg(path), options: viewOptions(options) }),
    classes: (match = '', options = {}) => call('classes', { match: String(match ?? ''), limit: options?.limit }),
    instances: (className, options = {}) => pages('instances', { className: String(className ?? ''), subclasses: options?.subclasses !== false }, options),
    referrers: (handle, options = {}) => pages('referrers', { handle: String(handle?.$handle ?? handle?.handle ?? handle ?? '') }, options),
    methods: (target, options = {}) => call('methods', {
      ...(typeof target === 'string' && !/^h[0-9a-f]+\./i.test(target) ? { className: target } : target && typeof target === 'object' && target.static ? { className: String(target.static) } : { handle: String(target?.$handle ?? target?.handle ?? target ?? '') }),
      match: options?.match === undefined ? undefined : String(options.match),
      inherited: options?.inherited !== false,
      synthetic: options?.synthetic !== false,
      limit: options?.limit,
    }),

    async invoke(targetOrOpts, methodOrArgs, maybeArgs, maybeOptions) {
      let payload;
      if (targetOrOpts && typeof targetOrOpts === 'object' && typeof targetOrOpts.method === 'string' && methodOrArgs === undefined) {
        payload = { ...targetOrOpts };
      } else {
        const isHandle = typeof targetOrOpts === 'object' ? (targetOrOpts?.$handle ?? targetOrOpts?.handle) : (/^h[0-9a-f]+\./i.test(String(targetOrOpts ?? '')) ? String(targetOrOpts) : null);
        payload = {
          ...(isHandle ? { handle: String(isHandle) } : { className: String(targetOrOpts?.static ?? targetOrOpts ?? '') }),
          method: String(methodOrArgs ?? ''),
          args: Array.isArray(maybeArgs) ? maybeArgs : [],
          ...(maybeOptions ?? {}),
        };
      }
      const res = await call('invoke', payload);
      if (res?.exception && payload.options?.throwOnException !== false) {
        throw Object.assign(new Error(`${res.exception.type ?? 'Error'}: ${res.exception.message ?? 'thrown'}`), {
          code: 'exception',
          exception: res.exception,
          method: res.method,
        });
      }
      return res;
    },

    async hook(targetOrOpts, methodOrFn, maybeOptsOrFn) {
      const targetFields = (t) => {
        if (t && typeof t === 'object') {
          const h = t.$handle ?? t.handle;
          if (h) return { handle: String(h) };
          if (t.static) return { className: String(t.static) };
        }
        const s = String(t ?? '');
        return /^h[0-9a-f]+\./i.test(s) ? { handle: s } : { className: s };
      };
      let opts;
      let fn = null;
      if (targetOrOpts && typeof targetOrOpts === 'object' && typeof targetOrOpts.method === 'string') {
        opts = { ...targetOrOpts };
        if (opts.handle === undefined && opts.className === undefined && opts.target !== undefined) {
          Object.assign(opts, targetFields(opts.target));
        }
        if (typeof methodOrFn === 'function') fn = methodOrFn;
      } else {
        const tgt = targetFields(targetOrOpts);
        if (typeof maybeOptsOrFn === 'function') { fn = maybeOptsOrFn; opts = { ...tgt, method: String(methodOrFn ?? ''), observe: true }; }
        else { opts = { ...tgt, method: String(methodOrFn ?? ''), ...(maybeOptsOrFn ?? {}) }; }
      }
      const hasReturns = Object.prototype.hasOwnProperty.call(opts, 'returns');
      if (fn && !hasReturns && opts.throws === undefined && opts.asm === undefined) opts.observe = true;
      const hook = await call('hook', { ...opts, ...(hasReturns ? { hasReturns: true } : {}) });
      let offCall = null;
      if (fn) {
        offCall = lab.on('call', (ev) => {
          if (ev?.id !== hook.id) return;
          try { return fn(ev); } catch (e) { reportError(e, 'hook'); }
        });
      }
      return Object.freeze({
        ...hook,
        unhook: async () => { offCall?.(); return lab.unhook(hook.id); },
        remove: async () => { offCall?.(); return lab.unhook(hook.id); },
      });
    },
    unhook: (idOrHook) => call('unhook', { id: String(idOrHook?.id ?? idOrHook ?? '') }),
    hooks: () => call('hooks', {}),

    async route(patternOrOpts, handler) {
      if (typeof handler !== 'function') throw new TypeError('lab.route(pattern, handler)');
      if (!routeSubscribed) {
        routeSubscribed = true;
        lab.on('net-route', async (ev) => {
          const fn = routeHandlers.get(ev?.routeId);
          if (!fn) { post({ t: 'routeDecision', routeReqId: ev.routeReqId, decision: { action: 'continue' } }); return; }
          let settled = false;
          const finish = (decision) => {
            if (settled) return;
            settled = true;
            post({ t: 'routeDecision', routeReqId: ev.routeReqId, decision });
          };
          const ctrl = Object.freeze({
            request: ev.request,
            continue: (overrides = {}) => finish({ action: 'continue', ...(overrides ?? {}) }),
            fulfill: (resp = {}) => {
              const out = { action: 'fulfill', status: resp.status ?? 200, headers: { ...(resp.headers ?? {}) } };
              if (resp.json !== undefined) {
                out.bodyText = JSON.stringify(resp.json);
                if (!Object.keys(out.headers).some((k) => k.toLowerCase() === 'content-type')) out.headers['Content-Type'] = 'application/json; charset=utf-8';
              } else if (resp.bodyBase64 !== undefined) {
                out.bodyBase64 = String(resp.bodyBase64);
              } else if (resp.body !== undefined && resp.body !== null) {
                out.bodyText = typeof resp.body === 'string' ? resp.body : JSON.stringify(resp.body);
              }
              finish(out);
            },
            abort: (message = 'Aborted by extension', code = -1004) => finish({ action: 'abort', message: String(message), code: Number(code) || -1004 }),
          });
          try {
            await fn(ev.request, ctrl);
            if (!settled) finish({ action: 'continue' });
          } catch (err) {
            reportError(err, 'route');
            if (!settled) finish({ action: 'continue' });
          }
        });
      }
      const spec = typeof patternOrOpts === 'object' && patternOrOpts !== null
        ? { pattern: String(patternOrOpts.pattern ?? ''), ...(patternOrOpts.method ? { method: String(patternOrOpts.method) } : {}) }
        : { pattern: String(patternOrOpts ?? '') };
      const res = await call('route', spec);
      routeHandlers.set(res.id, handler);
      return Object.freeze({ ...res, unroute: () => lab.unroute(res.id) });
    },
    async unroute(idOrRoute) {
      const id = String(idOrRoute?.id ?? idOrRoute ?? '');
      routeHandlers.delete(id);
      return call('unroute', { id });
    },
    routes: () => call('routes', {}),

    tab: Object.freeze({
      async open(options = {}) {
        if (!tabSubscribed) {
          tabSubscribed = true;
          lab.on('tab-message', (ev) => { const t = tabsMap.get(ev?.id); if (t) for (const fn of t.message) fn(ev.data); });
          lab.on('tab-closed', (ev) => { const t = tabsMap.get(ev?.id); if (t) { tabsMap.delete(ev.id); for (const fn of t.close) fn(); } });
        }
        const res = await call('tabOpen', { title: String(options?.title ?? 'Extension'), html: String(options?.html ?? ''), focus: options?.focus !== false });
        const entry = { message: new Set(), close: new Set() };
        tabsMap.set(res.id, entry);
        return Object.freeze({
          id: res.id,
          postMessage: (data) => call('tabPost', { id: res.id, data }),
          setTitle: (title) => call('tabSetTitle', { id: res.id, title: String(title ?? '') }),
          close: () => { tabsMap.delete(res.id); return call('tabClose', { id: res.id }); },
          onMessage: (fn) => { entry.message.add(fn); return () => entry.message.delete(fn); },
          onClose: (fn) => { entry.close.add(fn); return () => entry.close.delete(fn); },
        });
      },
      list: () => call('tabList', {}),
    }),

    overlay: Object.freeze({
      async open(options = {}) {
        if (!overlaySubscribed) {
          overlaySubscribed = true;
          lab.on('overlay-message', (ev) => { const o = overlaysMap.get(ev?.id); if (o) for (const fn of o.message) fn(ev.data); });
          lab.on('overlay-closed', (ev) => { const o = overlaysMap.get(ev?.id); if (o) { overlaysMap.delete(ev.id); for (const fn of o.close) fn(); } });
        }
        const res = await call('overlayOpen', options ?? {});
        const entry = { message: new Set(), close: new Set() };
        overlaysMap.set(res.id, entry);
        return Object.freeze({
          ...res,
          postMessage: (data) => call('overlayPost', { id: res.id, data }),
          close: () => { overlaysMap.delete(res.id); return call('overlayClose', { id: res.id }); },
          onMessage: (fn) => { entry.message.add(fn); return () => entry.message.delete(fn); },
          onClose: (fn) => { entry.close.add(fn); return () => entry.close.delete(fn); },
        });
      },
      list: () => call('overlayList', {}),
    }),

    async track(target, options = {}) {
      const res = await call('trackStart', { target: targetArg(target), options: highlightOptions(options) });
      return Object.freeze({ ...res, stop: () => call('trackStop', { id: res.id }) });
    },
    renderVariant: (variant = {}, options = {}) => call('renderVariant', { variant, timeoutMs: options?.timeoutMs }),

    code: Object.freeze({
      classes: (match = '', options = {}) => call('codeClasses', { match: String(match ?? ''), includeLibraries: options?.includeLibraries === true, limit: options?.limit }),
      classInfo: (className, options = {}) => call('codeClassInfo', { className: String(className ?? ''), inherited: options?.inherited, limit: options?.limit }),
      search: (query, options = {}) => call('codeSearch', { query: String(query ?? ''), kind: options?.kind, includeLibraries: options?.includeLibraries === true, limit: options?.limit }),
      disassemble: (opts = {}) => call('codeDisassemble', opts ?? {}),
      decompile: (className, method = null, signature = null) => call('codeDecompile', typeof className === 'object' ? className : { className: String(className ?? ''), ...(method ? { method: String(method) } : {}), ...(signature ? { signature: String(signature) } : {}) }),
      files: (match = '', options = {}) => call('codeFiles', { match: String(match ?? ''), limit: options?.limit }),
      readFile: (path, options = {}) => call('codeReadFile', { path: String(path ?? ''), encoding: options?.encoding, maxBytes: options?.maxBytes }),
      editFile: (path, content, options = {}) => call('codeEditFile', { path: String(path ?? ''), content: String(content ?? ''), encoding: options?.encoding }),
      revertFile: (path = null) => call('codeRevertFile', { ...(path ? { path: String(path) } : {}) }),
      editMethod: (opts = {}) => call('codeEditMethod', opts ?? {}),
    }),

    debug: Object.freeze({
      attach: () => call('debugAttach', {}),
      detach: () => call('debugDetach', {}),
      setBreakpoint: (spec = {}) => call('debugSetBreakpoint', spec ?? {}),
      removeBreakpoint: (spec = {}) => call('debugRemoveBreakpoint', spec ?? {}),
      breakpoints: () => call('debugBreakpoints', {}),
      pause: () => call('debugPause', {}),
      continue: () => call('debugContinue', {}),
      stepInto: () => call('debugStep', { mode: 'into' }),
      stepOver: () => call('debugStep', { mode: 'over' }),
      stepOut: () => call('debugStep', { mode: 'out' }),
      step: (mode = 'into') => call('debugStep', { mode }),
      runTo: (address) => call('debugRunTo', { address }),
      threads: () => call('debugThreads', {}),
      stack: (opts = {}) => call('debugStack', opts ?? {}),
      locals: (opts = {}) => call('debugLocals', opts ?? {}),
      evaluate: (expr, opts = {}) => call('debugEvaluate', { expr: String(expr ?? ''), ...(opts ?? {}) }),
      setLocal: (name, value, opts = {}) => call('debugSetLocal', { name: String(name ?? ''), value, ...(opts ?? {}) }),
      on: (fn) => lab.on('debug', fn),
    }),

    async batch(items) {
      if (!Array.isArray(items) || !items.length) throw new TypeError('lab.batch([[name, ...arguments], ...])');
      const specs = items.slice(0, 50).map((item) => {
        const [name, a, b, c] = Array.isArray(item) ? item : [item];
        switch (name) {
          case 'activity': case 'viewModels': case 'fragments': case 'viewTree': return { query: name, args: {} };
          case 'scrollState': return { query: name, args: { all: true } };
          case 'inspect': return { query: name, args: { handle: String(a?.$handle ?? a?.handle ?? a ?? ''), options: viewOptions(b ?? {}) } };
          case 'field': return { query: name, args: { handle: String(a?.$handle ?? a?.handle ?? a ?? ''), path: pathArg(b ?? ''), options: viewOptions(c ?? {}) } };
          case 'statics': return { query: name, args: { className: String(a ?? ''), options: viewOptions(b ?? {}) } };
          case 'staticField': return { query: name, args: { className: String(a ?? ''), path: pathArg(b ?? ''), options: viewOptions(c ?? {}) } };
          case 'classes': return { query: name, args: { match: String(a ?? ''), limit: b?.limit } };
          case 'instances': return { query: name, args: { className: String(a ?? ''), limit: b?.limit } };
          case 'referrers': return { query: name, args: { handle: String(a?.$handle ?? a?.handle ?? a ?? ''), limit: b?.limit } };
          case 'methods': return { query: name, args: { ...(typeof a === 'string' && !/^h[0-9a-f]+\./i.test(a) ? { className: a } : { handle: String(a?.$handle ?? a?.handle ?? a ?? '') }), match: b?.match === undefined ? undefined : String(b.match), limit: b?.limit } };
          default: throw new TypeError(`lab.batch: "${String(name).slice(0, 40)}" is not a batchable query`);
        }
      });
      const out = new Array(specs.length);
      let todo = specs.map((_, i) => i);
      for (let round = 0; todo.length && round < 50; round++) {
        const reply = await call('batch', { queries: todo.map((i) => specs[i]) });
        const next = [];
        todo.forEach((index, i) => {
          const result = reply?.results?.[i];
          if (!result || result.skipped) next.push(index);
          else out[index] = result.ok ? { ok: true, value: result.value } : { ok: false, error: { code: result.error?.code ?? 'failed', message: String(result.error?.message ?? 'Query failed.') } };
        });
        todo = next;
      }
      for (const index of todo) out[index] = { ok: false, error: { code: 'busy', message: 'The engine did not get to this query.' } };
      return out;
    },

    watch(handle, path, fn, options = {}) {
      if (typeof fn !== 'function') throw new TypeError('lab.watch(handle, path, function)');
      const requested = Math.max(1, Number(options?.intervalMs) || 500);
      let last, first = true, busy = false, stopped = false, timer = null;
      const tick = async () => {
        if (busy || stopped) return;
        busy = true;
        try {
          const read = handle && typeof handle === 'object' && handle.static
            ? lab.staticField(handle.static, path, options)
            : lab.field(handle, path, options);
          const value = await read, text = textOf(value);
          if (!stopped && (first || text !== last)) {
            const previous = first || last === undefined ? undefined : JSON.parse(last);
            first = false; last = text;
            await fn(value, previous);
          }
        } catch (error) {
          if (error?.code === 'collected' || error?.code === 'bad-handle') stop();
          if (typeof options?.onError === 'function') {
            try { options.onError(error); } catch (inner) { reportError(inner, 'watch'); }
          } else if (error?.code === 'collected') consoleOut.warn(`watch stopped: ${error.message}`);
          else if (error?.code !== 'busy' && error?.code !== 'no-app' && error?.code !== 'no-apk') reportError(error, 'watch');
        } finally { busy = false; }
      };
      const next = () => { if (!stopped) timer = setTimeout(async () => { await tick(); next(); }, Math.max(watchMinMs, requested)); };
      const stop = () => { if (stopped) return; stopped = true; clearTimeout(timer); watches.delete(stop); };
      watches.add(stop); tick(); next();
      return stop;
    },

    async button(options = {}, onClick) {
      if (typeof options === 'string') options = { label: options };
      if (onClick !== undefined && typeof onClick !== 'function') throw new TypeError('lab.button(options, function)');
      const reply = await call('button', { op: 'add', config: buttonConfig(options) });
      const entry = buttonHandle(reply.id);
      if (onClick) { if (reply.replaced) entry.handlers.clear(); entry.handlers.add(onClick); }
      entry.state = reply.button;
      return entry.handle;
    },
    buttons: Object.freeze({
      list: () => call('button', { op: 'list' }),
      clear: async () => { buttons.clear(); return call('button', { op: 'clear' }); },
    }),

    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(ms) || 0))),
    ui,
    info: Object.freeze({ id: '', name: '', packageName: null, bundleId: null }),
  };

  scope.lab = lab;
  scope.onmessage = async ({ data }) => {
    if (!data || typeof data !== 'object') return;
    if (data.t === 'reply') {
      const waiter = pending.get(data.id);
      if (!waiter) return;
      pending.delete(data.id);
      if (data.ok) waiter.resolve(data.value); else waiter.reject(wrapError(data.error));
      return;
    }
    if (data.t === 'click') { runClick(data); return; }
    if (data.t === 'power') {
      const ms = Number(data.watchMinMs);
      if (Number.isFinite(ms)) watchMinMs = Math.max(10, Math.min(1000, ms));
      return;
    }
    if (data.t === 'event') {
      const set = handlers.get(data.name);
      if (!set) return;
      for (const fn of [...set]) {
        try {
          const result = fn(data.data);
          if (result && typeof result.then === 'function') result.then(undefined, (error) => reportError(error, `on('${data.name}')`));
        } catch (error) { reportError(error, `on('${data.name}')`); }
      }
      return;
    }
    if (data.t === 'start' && !started) {
      started = true;
      const pkg = data.info?.packageName ?? null;
      lab.info = Object.freeze({ id: String(data.id ?? ''), name: String(data.name ?? ''), packageName: pkg, bundleId: pkg });
      let body;
      try {
        const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
        body = new AsyncFunction('lab', String(data.code ?? ''));
      } catch (error) {
        reportError(error, 'compile');
        post({ t: 'done', ok: false, phase: 'compile' });
        return;
      }
      post({ t: 'started' });
      try {
        await body.call(undefined, lab);
        post({ t: 'done', ok: true });
      } catch (error) {
        reportError(error, 'run');
        post({ t: 'done', ok: false, phase: 'run' });
      }
    }
  };
  post({ t: 'ready' });
}

export const pluginWorkerSource = () => `(${pluginWorkerMain.toString()})(self);\n`;
