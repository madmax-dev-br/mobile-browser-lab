// The device's network state for an app, from the Device panel's network setting (ctx.network.settings().connectivity: 'online' Wi-Fi, 'metered' cellular,
// 'offline'), through two lab images in place of Apple's frameworks:
// - SystemConfiguration: SCNetworkReachability (create with a name or an address, GetFlags, SetCallback, scheduling on a dispatch queue or a CoreFoundation run loop). A reachability target is a real CoreFoundation object of the process's CF, of its own type.
// - Network, its C API: nw_path_monitor (create, update handler, queue, start, cancel) and nw_path (status, interface types, expensive, constrained).
//   Path monitors and paths are OS objects, as libdispatch's are.
// The answers follow the setting, at the time of the call; a change of the setting (ctx.network.onChange) is delivered to every scheduled callback and
// started monitor, as the system delivers a change of the device's network. Swift's NWPathMonitor (Network's Swift API) is not here: a call into it is
// an unresolved symbol, named.
import { APKError } from '../engine/apk-error.js';
import { n, s32, u32 } from './libc.js';

export const SYSTEM_CONFIGURATION = '/System/Library/Frameworks/SystemConfiguration.framework/SystemConfiguration';
export const NETWORK = '/System/Library/Frameworks/Network.framework/Network';
const FLAG = { Reachable: 1 << 1, IsLocalAddress: 1 << 16, IsDirect: 1 << 17, IsWWAN: 1 << 18 };

function state(ctx) {
  const c = ctx.network?.transport ? (ctx.network.settings?.()?.connectivity ?? 'online') : 'offline';
  return { online: c !== 'offline', cellular: c === 'metered' };
}
// change notifications: one registration with the embedder per process, fanned out to the targets and monitors
function watchers(ctx) {
  if (!ctx.networkWatchers) { ctx.networkWatchers = new Set(); ctx.network?.onChange?.(() => { for (const w of ctx.networkWatchers) w(); }); }
  return ctx.networkWatchers;
}
const imageOf = (lib, name, process) => { const cache = new Map(); return { name, lib, data: {}, lookup(symbol) { if (cache.has(symbol)) return cache.get(symbol); const k = symbol.startsWith('_') ? symbol.slice(1) : symbol; const v = typeof lib[k] === 'function' ? process.hostEntry(k, lib[k]) : null; cache.set(symbol, v); return v; } }; };

export function createSystemConfiguration(process, ctx) {
  const lib = Object.create(null), targets = new Map(), errors = new WeakMap();
  let typeId = 0, cfClass = 0;
  const cf = p => { const img = p.dyld.images.find(i => i.installName === '/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation'); if (!img) throw new APKError('SCNetworkReachability needs CoreFoundation in the process (SystemConfiguration links it on a device)', { kind: 'libsystem-reachability' }); return name => { const a = p.dyld.lookupIn(img, name); if (a === null) throw new APKError(`CoreFoundation does not export ${name}`, { kind: 'libsystem-reachability' }); return a; }; };
  const registerType = p => { if (typeId) return typeId; const sym = cf(p); cfClass = p.malloc(96); p.memory.fill(cfClass, 0, 96); p.memory.writePtr(cfClass + 8, p.allocString('SCNetworkReachability'));
    typeId = Number(p.call(sym('__CFRuntimeRegisterClass'), [cfClass])); return typeId; };
  const create = (p, info) => { const id = registerType(p), obj = Number(p.call(cf(p)('__CFRuntimeCreateInstance'), [0, id, 16, 0])); targets.set(obj, info); return obj; };
  const loopback = (p, at) => { if (!at) return false; const fam = p.memory.byte(at + 1); if (fam === 2) return p.memory.byte(at + 4) === 127; if (fam === 30) { const b = p.memory.bytes(at + 8, 16); return b.slice(0, 15).every(x => !x) && b[15] === 1; } return false; };
  const flagsOf = t => { if (t.loopback) return FLAG.Reachable | FLAG.IsLocalAddress | FLAG.IsDirect; const s = state(ctx); return s.online ? FLAG.Reachable | (s.cellular ? FLAG.IsWWAN : 0) : 0; };
  lib.SCNetworkReachabilityGetTypeID = p => registerType(p);
  lib.SCNetworkReachabilityCreateWithName = (p, c) => create(p, { name: p.readString(n(c, 1)), loopback: ['localhost', '127.0.0.1', '::1'].includes(p.readString(n(c, 1)).toLowerCase()) });
  lib.SCNetworkReachabilityCreateWithAddress = (p, c) => create(p, { loopback: loopback(p, n(c, 1)) });
  lib.SCNetworkReachabilityCreateWithAddressPair = (p, c) => create(p, { loopback: loopback(p, n(c, 2)) || (!n(c, 2) && loopback(p, n(c, 1))) });
  const targetOf = (p, a) => { const t = targets.get(a); if (!t) throw new APKError(`0x${a.toString(16)} is not an SCNetworkReachability the lab made (${p.describe(a)})`, { kind: 'libsystem-reachability' }); return t; };
  lib.SCNetworkReachabilityGetFlags = (p, c) => { const t = targetOf(p, n(c, 0)); p.memory.writeU32(n(c, 1), flagsOf(t)); return 1; };
  // SetCallback(target, callout, SCNetworkReachabilityContext *): { version, info, retain, release, copyDescription }; the info pointer is kept (retain not called: the lab never releases it)
  lib.SCNetworkReachabilitySetCallback = (p, c) => { const t = targetOf(p, n(c, 0)), ctxAt = n(c, 2); t.callout = n(c, 1); t.info = ctxAt ? p.memory.readPtr(ctxAt + 8) : 0; return 1; };
  const invalid = p => { errors.set(p.threads.current, 1002); return 0; };   // kSCStatusInvalidArgument
  const deliver = (p, a, t) => {
    if (!t.callout) return;
    if (t.source) {
      const sym = cf(p);
      p.call(sym('_CFRunLoopSourceSignal'), [t.source]);
      for (const loop of new Set(t.schedules.map(s => s.loop))) p.call(sym('_CFRunLoopWakeUp'), [loop]);
    } else if (t.queue) {
      ctx.dispatchHooks.async(p, t.queue, t.callout, [a, flagsOf(t), t.info]);
    }
  };
  const watch = (p, a, t) => {
    if (t.watcher) return;
    t.last = flagsOf(t);
    t.watcher = () => {
      const flags = flagsOf(t);
      if (flags === t.last) return;
      t.last = flags;
      deliver(p, a, t);
    };
    watchers(ctx).add(t.watcher);
  };
  const unwatch = t => {
    if (t.watcher) watchers(ctx).delete(t.watcher);
    t.watcher = null;
  };
  lib.SCNetworkReachabilitySetDispatchQueue = (p, c) => {
    const a = n(c, 0), t = targets.get(a), queue = n(c, 1);
    if (!t || t.source || (queue && t.queue) || (!queue && !t.queue)) return invalid(p);
    if (queue) ctx.dispatchHooks.holdQueue(p, queue); else ctx.dispatchHooks.unholdQueue(p, t.queue);   // the target holds the queue it is scheduled on
    t.queue = queue;
    if (queue) watch(p, a, t);
    else unwatch(t);
    return 1;
  };

  // One version-0 source per target. CoreFoundation runs its perform callback on the thread and in the
  // mode that consumes the signal, and coalesces a pending update across all of the source's schedules.
  const perform = (p, c) => {
    const t = targets.get(n(c, 0));
    if (!t?.source || !t.callout) return;
    c.x[1] = BigInt(flagsOf(t));
    c.x[2] = BigInt(t.info);
    c.jumpTo = t.callout;
  };
  const createSource = (p, sym, target) => {
    const context = p.malloc(80);   // arm64 CFRunLoopSourceContext: ten 8-byte fields
    try {
      p.memory.fill(context, 0, 80);
      p.memory.writePtr(context + 8, target);
      p.memory.writePtr(context + 16, sym('_CFRetain'));
      p.memory.writePtr(context + 24, sym('_CFRelease'));
      p.memory.writePtr(context + 72, p.hostEntry('reachability:perform', perform));
      return Number(p.call(sym('_CFRunLoopSourceCreate'), [0, 0, context]));
    } finally { p.free(context); }
  };
  const matchSchedule = (p, sym, t, loop, mode) => t.schedules.find(
    s => s.loop === loop && (s.mode === mode || p.call(sym('_CFEqual'), [s.mode, mode])),
  );
  lib.SCNetworkReachabilityScheduleWithRunLoop = (p, c) => {
    const a = n(c, 0), t = targets.get(a), loop = n(c, 1), mode = n(c, 2);
    if (!t || !loop || !mode || t.queue) return invalid(p);
    const sym = cf(p), first = !t.source;
    if (first) {
      t.source = createSource(p, sym, a);
      if (!t.source) return 0;
      t.schedules = [];
    }
    const existing = matchSchedule(p, sym, t, loop, mode);
    if (existing) { existing.count++; return 1; }
    p.call(sym('_CFRetain'), [loop]);
    p.call(sym('_CFRetain'), [mode]);
    p.call(sym('_CFRunLoopAddSource'), [loop, t.source, mode]);
    t.schedules.push({ loop, mode, count: 1 });
    if (first) {
      watch(p, a, t);
      if (t.name !== undefined) deliver(p, a, t);   // by-name targets receive an initial update
    }
    return 1;
  };
  lib.SCNetworkReachabilityUnscheduleFromRunLoop = (p, c) => {
    const t = targets.get(n(c, 0)), loop = n(c, 1), mode = n(c, 2);
    if (!t?.source || !loop || !mode) return invalid(p);
    const sym = cf(p), schedule = matchSchedule(p, sym, t, loop, mode);
    if (!schedule || --schedule.count > 0) return 1;
    t.schedules.splice(t.schedules.indexOf(schedule), 1);
    p.call(sym('_CFRunLoopRemoveSource'), [loop, t.source, schedule.mode]);
    p.call(sym('_CFRelease'), [schedule.mode]);
    p.call(sym('_CFRelease'), [loop]);
    if (!t.schedules.length) {
      const source = t.source;
      t.source = 0;
      unwatch(t);
      p.call(sym('_CFRunLoopSourceInvalidate'), [source]);
      p.call(sym('_CFRelease'), [source]);
    }
    return 1;
  };
  lib.SCError = p => errors.get(p.threads.current) ?? 0;
  return imageOf(lib, SYSTEM_CONFIGURATION, process);
}

export function createNetwork(process, ctx) {
  const lib = Object.create(null), monitors = new Map(), paths = new Map();
  const STATUS = { satisfied: 1, unsatisfied: 2 }, TYPE = { other: 0, wifi: 1, cellular: 2, wired: 3, loopback: 4 };
  const newObject = (p, cls, size = 32) => { const a = p.malloc(size); p.memory.fill(a, 0, size); ctx.osObject(p, a, cls); return a; };
  const makePath = (p, monitor) => { const a = newObject(p, 'OS_nw_path'), s = state(ctx); paths.set(a, { online: s.online, cellular: s.cellular, required: monitor?.type ?? null }); return a; };
  const pathOf = (p, a) => { const x = paths.get(a); if (!x) throw new APKError(`0x${a.toString(16)} is not an nw_path the lab made (${p.describe(a)})`, { kind: 'libsystem-network' }); return x; };
  const monitorOf = (p, a) => { const m = monitors.get(a); if (!m) throw new APKError(`0x${a.toString(16)} is not an nw_path_monitor the lab made (${p.describe(a)})`, { kind: 'libsystem-network' }); return m; };
  const satisfied = x => x.online && (x.required === null || x.required === (x.cellular ? TYPE.cellular : TYPE.wifi) || x.required === TYPE.loopback);
  lib.nw_path_monitor_create = p => { const a = newObject(p, 'OS_nw_path_monitor'); monitors.set(a, { type: null, handler: null, queue: 0, started: false, cancelled: false }); return a; };
  lib.nw_path_monitor_create_with_type = (p, c) => { const a = lib.nw_path_monitor_create(p); monitors.get(a).type = u32(c, 0); return a; };
  lib.nw_path_monitor_set_update_handler = (p, c) => { const m = monitorOf(p, n(c, 0)); m.handler = n(c, 1) ? ctx.dispatchHooks.keepBlock(p, n(c, 1)) : null; };
  lib.nw_path_monitor_set_cancel_handler = (p, c) => { const m = monitorOf(p, n(c, 0)); m.cancelHandler = n(c, 1) ? ctx.dispatchHooks.keepBlock(p, n(c, 1)) : null; };
  lib.nw_path_monitor_set_queue = (p, c) => { const m = monitorOf(p, n(c, 0)); ctx.dispatchHooks.holdQueue(p, n(c, 1)); ctx.dispatchHooks.unholdQueue(p, m.queue); m.queue = n(c, 1); };   // the monitor holds its queue
  const update = (p, a, m) => { if (!m.handler || m.cancelled) return; ctx.dispatchHooks.async(p, m.queue || ctx.dispatchHooks.globalQueue(p, 0), m.handler.fn, [m.handler.copy, makePath(p, m)]); };
  lib.nw_path_monitor_start = (p, c) => { const a = n(c, 0), m = monitorOf(p, a); if (m.started) return; m.started = true; if (!m.queue) throw new APKError('nw_path_monitor_start without nw_path_monitor_set_queue (an API misuse that crashes on a device)', { kind: 'process-abort' });
    const s0 = state(ctx); m.last = `${s0.online}/${s0.cellular}`; m.watcher = () => { const s = state(ctx), k = `${s.online}/${s.cellular}`; if (k !== m.last) { m.last = k; update(p, a, m); } }; watchers(ctx).add(m.watcher); update(p, a, m); };
  lib.nw_path_monitor_cancel = (p, c) => { const m = monitorOf(p, n(c, 0)); if (m.cancelled) return; m.cancelled = true; if (m.watcher) watchers(ctx).delete(m.watcher); if (m.cancelHandler) ctx.dispatchHooks.async(p, m.queue || ctx.dispatchHooks.globalQueue(p, 0), m.cancelHandler.fn, [m.cancelHandler.copy]); };
  lib.nw_path_monitor_copy_current_path = (p, c) => makePath(p, monitorOf(p, n(c, 0)));
  lib.nw_path_get_status = (p, c) => satisfied(pathOf(p, n(c, 0))) ? STATUS.satisfied : STATUS.unsatisfied;
  lib.nw_path_uses_interface_type = (p, c) => { const x = pathOf(p, n(c, 0)), t = u32(c, 1); if (t === TYPE.loopback) return 1; if (!x.online) return 0; return t === (x.cellular ? TYPE.cellular : TYPE.wifi) ? 1 : 0; };
  lib.nw_path_is_expensive = (p, c) => { const x = pathOf(p, n(c, 0)); return x.online && x.cellular ? 1 : 0; };
  lib.nw_path_is_constrained = (p, c) => { pathOf(p, n(c, 0)); return 0; };   // Low Data Mode is not a setting of the virtual device
  lib.nw_path_has_ipv4 = (p, c) => pathOf(p, n(c, 0)).online ? 1 : 0;
  lib.nw_path_has_ipv6 = (p, c) => { pathOf(p, n(c, 0)); return 0; };   // the device's interfaces have IPv4 addresses only (libsystem/sockets.js getifaddrs)
  lib.nw_path_has_dns = (p, c) => pathOf(p, n(c, 0)).online ? 1 : 0;
  lib.nw_path_get_unsatisfied_reason = (p, c) => { const x = pathOf(p, n(c, 0)); return satisfied(x) ? 0 : 1; };   // nw_path_unsatisfied_reason_not_available
  lib.nw_path_is_equal = (p, c) => { const a = pathOf(p, n(c, 0)), b = pathOf(p, n(c, 1)); return a.online === b.online && a.cellular === b.cellular ? 1 : 0; };
  lib.nw_retain = (p, c) => c.x[0]; lib.nw_release = () => {};   // the lab's Network objects live as long as the process (they hold little: a path is a few words)
  return imageOf(lib, NETWORK, process);
}
