// Host functions of the lab's device-service frameworks (the C symbols `services_host_*` and `services_engine_*` that the
// frameworks of ../build.sh leave undefined; the loader binds them by flat lookup, as UIKit's uikit_host_*).
// Interface of a lab function: (process, cpu) => result, integer arguments in cpu.x[i].
//
// Two parts:
// 1. The engine's own answers: ../../macho/libsystem/reachability.js answers SCNetworkReachability and Network's
//    nw_path_monitor / nw_path from the device's network setting. The frameworks here call its functions as
//    `services_engine_<name>` (the same arguments in the same registers); libSystem binds those names
//    (macho/macho/launch.js), so there is one implementation of the network state, the engine's.
// 2. The permission contract (HOST-CONTRACT.md): one host function for every framework that asks the person.
//
// options:
//   permissions  { status(service) -> code | null, request(service, detail) -> code | Promise<code> }
//                The embedder's store of the person's choices, per app (the page keeps it with the app's data container).
//                Codes: 0 not determined, 1 restricted, 2 denied, 3 authorized, 4 authorized when in use, 5 provisional,
//                6 ephemeral (HOST-CONTRACT.md). Default: an in-memory store for this run that answers no request (a
//                request waits for an answer, as an alert nobody answers).
//   onEvent      (kind, detail) => void: every permission status read, request, answer and report; also kept in
//                ctx.servicesEvents (the trace)
import { APKError } from '../engine/apk-error.js';
import { BLOCKED } from '../engine/cpu.js';

const dec = new TextDecoder();
export const PERMISSION = { notDetermined: 0, restricted: 1, denied: 2, authorized: 3, authorizedWhenInUse: 4, provisional: 5, ephemeral: 6 };
const NAMES = Object.fromEntries(Object.entries(PERMISSION).map(([k, v]) => [v, k]));
// the services a framework of this front may ask about (HOST-CONTRACT.md)
export const SERVICES = ['location', 'notifications', 'tracking', 'contacts', 'photos', 'photosAddOnly',
  // asked by the system frameworks of ../sysframeworks (AVFoundation/AVFAudio, CoreBluetooth, CoreMotion, EventKit)
  'camera', 'microphone', 'bluetooth', 'motion', 'calendar', 'reminders'];
// options.notifications { present(notification, respond(action, text?)) }: the page shows a presented notification (a banner,
// the Notification Center list) and calls respond when the person taps it, an action, or dismisses it

/** An in-memory store of the system's per-app state (pending and delivered notifications), for tests. */
export function memoryState(initial = {}) { const m = new Map(Object.entries(initial)); return { load: k => m.get(k) ?? null, save: (k, v) => { m.set(k, v); }, map: m }; }

/** An in-memory permission store, for tests and for an embedder without one: `answers` { service: code } answers requests. */
export function memoryPermissions(answers = {}, initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    status: service => store.get(service) ?? null,
    record: (service, value) => { store.set(service, value); },
    request: (service, detail) => { if (!(service in answers)) return new Promise(() => {}); let v = typeof answers[service] === 'function' ? answers[service](detail) : answers[service];
      if (typeof v === 'number' && Array.isArray(detail?.options) && service === 'notifications') v = { code: v, options: v === 3 ? detail.options : [] };   // an allowed request grants the options asked for
      store.set(service, v); return v; },
    store,
  };
}

export function servicesHost(process, ctx, options = {}) {
  const mem = () => process.memory;
  const str = (ptr, len) => dec.decode(mem().bytes(Number(ptr), Number(len)).slice());
  const events = (ctx.servicesEvents ??= []);
  const report = (kind, detail) => { events.push({ kind, ...detail }); options.onEvent?.(kind, detail); };
  const permissions = options.permissions ?? memoryPermissions();
  const lib = Object.create(null);

  // ---- 1. the engine's network state: libSystem binds services_engine_<name> itself (macho/macho/launch.js: one instance
  // of libsystem/reachability.js's images per process, found first by flat lookup), so nothing of it is here

  // ---- 2. permissions: services_host_permission(service, serviceLen, op, detailJSON, detailLen) -> code
  // op 0: the stored status (no prompt); op 1: a request (the page shows the prompt; the call waits for the person's
  // answer, on the calling thread: the frameworks call it from a thread of their own, never the main thread)
  const pending = new Map();   // service -> { done, code }
  lib._services_host_permission = (p, c) => {
    const service = str(c.x[0], c.x[1]), op = Number(c.x[2]); let detail = {};
    if (op !== 3 && Number(c.x[4])) { try { detail = JSON.parse(str(c.x[3], c.x[4])); } catch { detail = { text: str(c.x[3], c.x[4]) }; } }
    if (!SERVICES.includes(service)) throw new APKError(`services_host_permission: ${service} is not a service of HOST-CONTRACT.md`, { kind: 'services-host' });
    // a stored choice is a code, or { code, options } (the options the person granted with it: notifications)
    const raw = () => permissions.status(service) ?? null;
    const codeOf = v => v === null || v === undefined ? PERMISSION.notDetermined : typeof v === 'object' ? Number(v.code) : Number(v);
    const stored = () => codeOf(raw());
    if (op === 0) { const v = stored(); report('permission-status', { service, status: NAMES[v] ?? v }); return v; }
    if (op === 2) {   // a choice the system makes without asking (provisional notifications): recorded, never a prompt
      const v = { code: detail.code, options: detail.options ?? [] };
      if (!permissions.record) throw new APKError(`services_host_permission: the embedder's permissions cannot record a choice (${service})`, { kind: 'services-host' });
      permissions.record(service, v); report('permission-recorded', { service, status: NAMES[v.code] ?? v.code, options: v.options }); return v.code;
    }
    if (op === 3) {   // the options stored with the choice, as JSON into the caller's buffer (detail, detailLen = its capacity)
      const v = raw(), text = JSON.stringify(v && typeof v === 'object' ? v.options ?? [] : []), bytes = new TextEncoder().encode(text);
      if (bytes.length <= Number(c.x[4])) mem().copyIn(Number(c.x[3]), bytes); return bytes.length;
    }
    if (op !== 1) throw new APKError(`services_host_permission: op ${op}`, { kind: 'services-host' });
    let q = pending.get(service);
    if (!q) {
      q = { done: false, code: 0 }; pending.set(service, q);
      report('permission-request', { service, ...detail });
      const settle = v => { q.done = true; q.code = codeOf(v); report('permission-answer', { service, status: NAMES[q.code] ?? q.code }); ctx.wakeThreads?.(); ctx.labNetworkNotify?.(); };
      const a = permissions.request(service, detail);
      if (a && typeof a.then === 'function') a.then(settle); else settle(a);
    }
    const r = p.waitForEmbedder(c, () => q.done, { what: `the person's answer to the ${service} permission prompt` });
    if (r === BLOCKED) return r;
    pending.delete(service);
    return q.code;
  };
  // ---- notifications the device presents (UserNotifications): services_host_notification_present(json, len) hands one to
  // the page (options.notifications.present(notification, respond)); the person's response to any of them, respond(action,
  // text), is taken by services_host_notification_wait(buf, cap) -> length of { id, action, text } (an embedder wait)
  const responses = [];
  lib._services_host_notification_present = (p, c) => {
    let n = {}; try { n = JSON.parse(str(c.x[0], c.x[1])); } catch {}
    report('notification-presented', n);
    const respond = (action, text) => { responses.push({ id: n.id, action, ...(text !== undefined ? { text } : {}) }); report('notification-response', responses.at(-1)); ctx.wakeThreads?.(); ctx.labNetworkNotify?.(); };
    options.notifications?.present?.(n, respond); return 0;
  };
  lib._services_host_notification_wait = (p, c) => {
    const r = p.waitForEmbedder(c, () => responses.length > 0, { what: "the person's response to a notification" });
    if (r === BLOCKED) return r;
    const bytes = new TextEncoder().encode(JSON.stringify(responses.shift()));
    if (bytes.length > Number(c.x[1])) throw new APKError('services_host_notification_wait: the response does not fit', { kind: 'services-host' });
    mem().copyIn(Number(c.x[0]), bytes); return bytes.length;
  };

  // ---- the system's state for this app that a device keeps outside the app's container (pending and delivered
  // notifications): options.state { load(key) -> JSON text | null, save(key, JSON text) }, kept by the page per app with
  // the permission choices. services_host_state(op, key, keyLen, buf, len): op 0 load into buf (capacity len) -> the
  // length (-1: nothing stored; a length above len: call again with that capacity), op 1 save buf[0..len)
  const state = options.state ?? memoryState();
  lib._services_host_state = (p, c) => {
    const op = Number(c.x[0]), key = str(c.x[1], c.x[2]);
    if (op === 1) { const text = str(c.x[3], c.x[4]); state.save(key, text); report('state-saved', { key, bytes: Number(c.x[4]) }); return 0; }
    const v = state.load(key); if (v === null || v === undefined) return -1n;
    const bytes = new TextEncoder().encode(v); if (bytes.length <= Number(c.x[4])) mem().copyIn(Number(c.x[3]), bytes); return bytes.length;
  };

  // services_host_report(kind, len, json, len): a framework's named report for the trace and the run's report
  lib._services_host_report = (p, c) => {
    const kind = str(c.x[0], c.x[1]); let detail; try { detail = JSON.parse(str(c.x[2], c.x[3])); } catch { detail = { text: str(c.x[2], c.x[3]) }; }
    report(kind, detail); return 0;
  };
  // services_host_unsupported(text, len): what the lab does not implement stops the run by name
  lib._services_host_unsupported = (p, c) => { const text = str(c.x[0], c.x[1]); report('unsupported', { text }); throw new APKError(`${text} (not implemented in the lab's device-service frameworks)`, { kind: 'services-unsupported' }); };

  // services_host_abort(text, len): what terminates the app on a device (a privacy-sensitive request without its usage
  // description in Info.plist) ends the run by name, as the system's termination
  lib._services_host_abort = (p, c) => { const text = str(c.x[0], c.x[1]); report('terminated', { text }); throw new APKError(`${text} (the system terminates the app on a device)`, { kind: 'process-abort' }); };

  return { name: '/lab/services-host', lib, lookup(symbol) { return typeof lib[symbol] === 'function' ? process.hostEntry('services-host ' + symbol, lib[symbol]) : null; } };
}

/** launch()'s extraHle entry for the services host. */
export function servicesHle(options = {}) {
  return [{ name: '/lab/services-host', create: (process, ctx) => servicesHost(process, ctx, options) }];
}
