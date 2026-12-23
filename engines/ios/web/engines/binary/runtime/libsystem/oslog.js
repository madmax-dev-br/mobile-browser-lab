// os_log at the symbol boundary (libsystem_trace): the compiler packs each call's arguments into a buffer { u8 summary, u8 count, items { u8 descriptor, u8 size,
// bytes } } and calls _os_log_impl(dso, log, type, format, buffer, size). The lab decodes it as the unified log shows it on a device (privacy, masks, value
// annotations: below) and hands it to the runner's log channel, the way a device sends it to the unified log (not to stdout). Signposts go to the same
// channel, typed signpost-event / -begin / -end, with their name and id.
import { formatC, slots, varargs } from './format.js';
import { APKError } from '../engine/apk-error.js';
import { tolerate } from './tolerant.js';
import { n, s32, u32 } from './libc.js';

export const LOG_RECORDS_KEPT = 256;   // log records kept in the process (ctx.logRecords): the last ones, for abort()'s message; all go to ctx.osLog
const TYPE_NAME = { 0: 'default', 1: 'info', 2: 'debug', 16: 'error', 17: 'fault' };

export function addOsLog(lib, data, ctx) {
  const logs = new Map();
  // the device's logging configuration (device.js `logging`): a subsystem whose levels are off records nothing and answers 0 for every type; elsewhere
  // debug is off and default, info, error and fault are on (as macOS answers)
  const config = l => { const c = ctx.device?.logging?.[l?.subsystem ?? ''] ?? null; return c ? { ...c, ...(c.categories?.[l.category] ?? {}) } : null; };
  const levelOn = (l, t) => !l?.disabled && config(l)?.levels !== false && t !== 2;
  ctx.signpostsOn = l => !l?.disabled && config(l)?.signposts !== false;
  const newLog = (p, subsystem, category, disabled = false) => {
    const h = p.malloc(64); p.memory.fill(h, 0, 64);
    const entry = disabled ? { subsystem, category, disabled: true } : { subsystem, category };
    logs.set(h, entry);
    // Stamp fast-path header at +56/+60 for wasm-host.js (magic 'LOG!', bit 0 = levels enabled, bit 1 = signposts enabled).
    const flags = (!disabled && config(entry)?.levels !== false ? 1 : 0) | (ctx.signpostsOn(entry) ? 2 : 0);
    p.memory.writeU32(h + 56, 0x4c4f4721);
    p.memory.writeU32(h + 60, flags);
    return ctx.osObject(p, h, 'OS_os_log');
  };   // an Objective-C object of class OS_os_log (libsystem/os-objects.js)
  data._os_log_default = p => newLog(p, '', '');
  data._os_log_disabled = p => newLog(p, '', '', true);
  lib.os_log_create = (p, c) => newLog(p, p.readString(n(c, 0)), p.readString(n(c, 1)));
  lib._os_log_create = (p, c) => newLog(p, p.readString(n(c, 1)), p.readString(n(c, 2)));   // _os_log_create(dso, subsystem, category): what os_log_create calls
  lib.os_log_type_enabled = (p, c) => levelOn(logs.get(n(c, 0)), u32(c, 1) & 0xff) ? 1 : 0;
  // ---- the message as the unified log shows it on a device without a debugger attached (macOS's `log show` is the oracle: foundation/tests/logs):
  // the buffer's items are { descriptor = kind << 4 | flags, size, bytes }: kind 0 scalar, 1 count (a '*' width or precision, or the byte count of a 3),
  // 2 string (a C-string pointer), 3 pointer data, 4 object (an Objective-C object), 7 mask (an 8-byte tag before the value); flags 1 private, 2 public,
  // 4 sensitive. A private or sensitive value shows as <private>, a public one as itself; with no flag scalars and NSNumber objects are shown and strings
  // and other objects are <private>; a value after a hash mask shows as <mask.hash: '<base64>'> (salted per process). Value annotations ({bool}, {BOOL},
  // {darwin.errno}, {time_t}, {network:in_addr}, {uuid_t}, {bytes}, {iec-bytes}, {bitrate}) format the value as the logging system does.
  const items = (mem, buf, size) => {
    const out = []; if (!buf || size < 2) return out; let at = buf + 2; const count = mem.byte(buf + 1);
    for (let i = 0; i < count && at + 2 <= buf + size; i++) { const desc = mem.byte(at), len = mem.byte(at + 1); out.push({ kind: desc >> 4, flags: desc & 0xf, bytes: mem.bytes(at + 2, len).slice() }); at += 2 + len; }
    return out;
  };
  const le = b => { const x = new Uint8Array(8); x.set(b.subarray(0, 8)); return new DataView(x.buffer).getBigUint64(0, true); };
  const salt = Math.floor(Math.random() * 2 ** 32);
  const maskHash = bytes => { let h = 0x811c9dc5 ^ salt; const out = new Uint8Array(8); for (const b of bytes) h = Math.imul(h ^ b, 0x01000193) >>> 0; for (let i = 0; i < 8; i++) { h = Math.imul(h ^ i, 0x01000193) >>> 0; out[i] = h & 0xff; } return btoa(String.fromCharCode(...out)); };
  const objc = p => {
    if (ctx.oslogObjc !== undefined) return ctx.oslogObjc;
    const img = p.dyld?.images.find(i => i.installName === '/usr/lib/libobjc.A.dylib'); if (!img) return (ctx.oslogObjc = null);
    const fn = name => p.dyld.lookupIn(img, name), send = fn('_objc_msgSend'), sel = s => Number(p.call(fn('_sel_registerName'), [p.allocString(s)]));
    return (ctx.oslogObjc = { send, description: sel('description'), utf8: sel('UTF8String'), isKind: sel('isKindOfClass:'), number: () => Number(p.call(fn('_objc_lookUpClass'), [p.allocString('NSNumber')])) });
  };
  const describeObject = (p, obj) => {
    if (!obj) return '(null)'; const o = objc(p); if (!o) return `<object 0x${obj.toString(16)}>`;
    const d = Number(p.call(o.send, [obj, o.description])); if (!d) return '(null)'; const s = Number(p.call(o.send, [d, o.utf8])); return s ? p.readString(s) : '(null)';
  };
  const isNumber = (p, obj) => { const o = objc(p); if (!o || !obj) return false; const cls = o.number(); return !!cls && Number(p.call(o.send, [obj, o.isKind, cls])) !== 0; };
  const errnoText = (p, e) => { const t = p.memory.cString(Number(p.call(p.dyld.hle.get('/usr/lib/libSystem.B.dylib').lookup('_strerror'), [e]))); return new TextDecoder().decode(t.slice()); };
  const annotate = (p, ann, value, item, spec) => {
    const v = BigInt.asIntN(spec.long ? 64 : 32, le(item.bytes)), u = Number(BigInt.asUintN(32, v));
    if (ann.has('bool')) return v ? 'true' : 'false';
    if (ann.has('BOOL')) return v ? 'YES' : 'NO';
    if (ann.has('darwin.errno')) return `[${v}: ${errnoText(p, Number(v))}]`;
    if (ann.has('time_t')) { const d = new Date(Number(v) * 1000); return `${d.toISOString().slice(0, 19).replace('T', ' ')}+0000`; }   // the device's zone is UTC
    if (ann.has('network:in_addr')) return [u & 0xff, (u >>> 8) & 0xff, (u >>> 16) & 0xff, u >>> 24].join('.');
    if (ann.has('bytes') || ann.has('iec-bytes')) { const k = ann.has('iec-bytes') ? 1024 : 1000, names = ann.has('iec-bytes') ? ['bytes', 'KiB', 'MiB', 'GiB', 'TiB'] : ['bytes', 'KB', 'MB', 'GB', 'TB']; let x = Number(v), i = 0; while (Math.abs(x) >= k && i < names.length - 1) { x /= k; i++; } return i ? `${x.toFixed(1).replace(/\.0$/, '')} ${names[i]}` : `${x} bytes`; }
    if (ann.has('bitrate')) { let x = Number(v), i = 0; const names = ['bps', 'kbps', 'Mbps', 'Gbps']; while (Math.abs(x) >= 1000 && i < 3) { x /= 1000; i++; } return `${x.toFixed(1).replace(/\.0$/, '')} ${names[i]}`; }
    return value;
  };
  // own: the message as the process's own log store shows it (OSLogStore of .currentProcessIdentifier on the iOS 27 Simulator: no value is redacted);
  // comps (with own): receives the message's components as OSLogMessageComponent has them, measured there: per placeholder the literal text before it
  // (formatSubstring), the placeholder as written (%{public}ld), the argument's category (OSLogMessageComponentArgumentCategory: data 1, double 2, int64 3,
  // string 4, uint64 5) and value; then the text after the last one, with category 0 and an empty placeholder
  const decode = (p, fmtPtr, buf, size, own = false, comps = null) => {
    const mem = p.memory, format = mem.cString(fmtPtr).slice(), list = items(mem, buf, size); let k = 0, out = '', lit = '';
    const take = () => list[k++] ?? { kind: 0, flags: 0, bytes: new Uint8Array(8) };
    for (let i = 0; i < format.length; i++) {
      if (format[i] !== 37) { let j = i; while (j < format.length && format[j] !== 37) j++; const text = new TextDecoder().decode(format.subarray(i, j)); out += text; lit += text; i = j - 1; continue; }
      if (format[i + 1] === 37) { out += '%'; lit += '%'; i++; continue; }
      const at = i;
      // %[{annotations}][flags][width][.precision][length]conversion
      let j = i + 1; const ann = new Set();
      if (format[j] === 123) { const end = format.indexOf(125, j); new TextDecoder().decode(format.subarray(j + 1, end)).split(',').map(x => x.trim()).filter(Boolean).forEach(x => ann.add(x)); j = end + 1; }
      const start = j; while (j < format.length && !/[diouxXeEfFgGaAcspPn@]/.test(String.fromCharCode(format[j]))) j++;
      const conv = String.fromCharCode(format[j] ?? 0), body = new TextDecoder().decode(format.subarray(start, j)), spec = { long: /l|q|j|z|t/.test(body) };
      i = j;
      const stars = (body.match(/\*/g) ?? []).length, counts = []; for (let s = 0; s < stars; s++) counts.push(take());
      let mask = null; if (list[k]?.kind === 7) mask = take();
      const item = take(), flags = item.flags || ([...ann].includes('private') ? 1 : [...ann].includes('sensitive') ? 4 : [...ann].includes('public') ? 2 : 0);
      if (mask && !own) { out += `<mask.hash: '${maskHash(item.bytes)}'>`; continue; }
      if ((flags & 1 || flags & 4) && !own) { out += '<private>'; continue; }
      let shown, value;
      if (conv === '@' || item.kind === 4) { const obj = Number(le(item.bytes)); shown = own || flags & 2 || isNumber(p, obj); value = shown ? describeObject(p, obj) : null; }
      else if (conv === 's' || item.kind === 2) { shown = own || !!(flags & 2); if (shown) { const ptr = Number(le(item.bytes)); const prec = counts.length ? Number(le(counts.at(-1).bytes)) : /\.(\d+)/.exec(body)?.[1]; const all = ptr ? mem.cString(ptr) : null; value = all ? new TextDecoder().decode((prec !== undefined ? all.subarray(0, Number(prec)) : all).slice()) : '(null)'; } }
      else if (conv === 'P' || item.kind === 3) {
        shown = own || !!(flags & 2) || ann.has('uuid_t') || ann.has('timeval') || ann.has('timespec') || ann.has('network:in6_addr') || ann.has('network:sockaddr');
        const len = counts.length ? Number(le(counts.at(-1).bytes)) : 0, ptr = Number(le(item.bytes)), bytes = ptr && len ? mem.bytes(ptr, len).slice() : new Uint8Array(0);
        if (ann.has('uuid_t') && bytes.length === 16) { const h = [...bytes].map(b => b.toString(16).padStart(2, '0').toUpperCase()).join(''); value = `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`; }
        else value = [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
      } else {   // a scalar: shown unless marked private (above)
        shown = true;
        const reader = { int: () => le(item.bytes), double: () => new DataView(new Uint8Array([...item.bytes, 0, 0, 0, 0, 0, 0, 0, 0].slice(0, 8)).buffer).getFloat64(0, true) };
        try { value = formatC(new TextEncoder().encode(`%${body}${conv}`.replace(/\*/g, () => String(Number(le(counts.shift()?.bytes ?? new Uint8Array(8)))))), reader, { readString: () => new Uint8Array(0) }); } catch (e) { value = `<${e.message}>`; }
        value = annotate(p, ann, value, item, spec);
      }
      out += shown ? value : '<private>';
      if (comps) {
        const placeholder = new TextDecoder().decode(format.subarray(at, i + 1)), c = { formatSubstring: lit, placeholder };
        if (conv === '@' || item.kind === 4 || conv === 's' || item.kind === 2) Object.assign(c, { category: 4, value: value ?? '(null)' });
        else if (conv === 'P' || item.kind === 3) { const len = counts.length ? Number(le(counts.at(-1).bytes)) : 0, ptr = Number(le(item.bytes)); Object.assign(c, { category: 1, value: btoa(String.fromCharCode(...(ptr && len ? mem.bytes(ptr, len).slice() : []))) }); }
        else if (/[eEfFgGaA]/.test(conv)) Object.assign(c, { category: 2, value: new DataView(new Uint8Array([...item.bytes, 0, 0, 0, 0, 0, 0, 0, 0].slice(0, 8)).buffer).getFloat64(0, true) });
        else { const bits = Math.min(8, item.bytes.length || 8) * 8, raw = BigInt.asUintN(bits, le(item.bytes)); Object.assign(c, /[uoxXp]/.test(conv) ? { category: 5, value: raw.toString() } : { category: 3, value: BigInt.asIntN(bits, raw).toString() }); }
        comps.push(c); lit = '';
      }
    }
    if (comps) comps.push({ formatSubstring: lit, placeholder: '', category: 0 });
    return out;
  };
  const impl = (p, c) => {
    const log = logs.get(n(c, 1)), type = u32(c, 2) & 0xff;
    if (log?.disabled || config(log)?.levels === false) return;   // not recorded: OS_LOG_DISABLED, or a subsystem the device's configuration turns off
    let message; try { message = decode(p, n(c, 3), n(c, 4), u32(c, 5)); } catch (error) { message = `${p.readString(n(c, 3))} (arguments not decoded: ${error.message})`; }
    ctx.osLog?.({ type: TYPE_NAME[type] ?? type, subsystem: log?.subsystem ?? '?', category: log?.category ?? '?', message });
    // the process's own log store (what OSLogStore(scope: .currentProcessIdentifier) reads on a device): every entry but debug ones (measured on the
    // iOS 27 Simulator: debug lines are not in the store), unredacted, with its time, level (OSLogEntryLog.Level: info 2, default 3, error 4,
    // fault 5), subsystem, category, format and thread; the last 10000 are kept
    if (type !== 2) {
      let own, components = []; try { own = decode(p, n(c, 3), n(c, 4), u32(c, 5), true, components); } catch { own = message; components = [{ formatSubstring: own, placeholder: '', category: 0 }]; }
      const store = ctx.osLogStore ??= [];
      // sender: the image whose header is the call's dso argument (the binary or library that logged, as the store names it)
      const dso = n(c, 0), sender = (dso && p.dyld?.images.find(i => i.start === dso || i.base === dso)?.shortName) ?? '';
      store.push({ date: p.readWall() / 1000, level: { 0: 3, 1: 2, 16: 4, 17: 5 }[type] ?? 3, subsystem: log?.subsystem ?? '', category: log?.category ?? '', composedMessage: own, formatString: p.readString(n(c, 3)), threadIdentifier: p.threads?.current?.tid ?? 0, sender, components });
      if (store.length > 10000) store.shift();
    }
  };
  // size_t lab_oslog_store_copy(char *buffer, size_t size): the process's own log store as JSON (an array of the entries above, oldest first), for the
  // lab's OSLogStore (ios-binary/sysframeworks); answers the length the JSON needs, and writes it (NUL-terminated) when it fits
  lib.lab_oslog_store_copy = (p, c) => {
    const json = new TextEncoder().encode(JSON.stringify(ctx.osLogStore ?? [])), at = n(c, 0), size = n(c, 1);
    if (at && size > json.length) { p.memory.copyIn(at, json); p.memory.setByte(at + json.length, 0); }
    return json.length;
  };
  lib._os_log_impl = lib._os_log_error_impl = lib._os_log_fault_impl = lib._os_log_debug_impl = impl;
  // ---- ASL and syslog (the Swift runtime's swift_reportError and fatal errors use asl_log; libSystem's _simple_asl_log): the message goes to the log channel, as a
  // device's unified log receives it. Levels: ASL 0 emergency .. 7 debug (syslog priorities, the low 3 bits). %m is strerror(errno), as in syslog(3).
  const LEVEL = ['emergency', 'alert', 'critical', 'error', 'warning', 'notice', 'info', 'debug'];
  const fmtOpts = p => ({ readString: (ptr, max) => { const all = p.memory.cString(ptr); return max !== undefined ? all.subarray(0, max) : all; }, readWide: () => [], storeCount: () => {} });
  const strerror = p => { const e = p.memory.readU32(p.errnoAddress); const t = p.memory.cString(Number(p.call(p.dyld.hle.get('/usr/lib/libSystem.B.dylib').lookup('_strerror'), [e]))); return new TextDecoder().decode(t.slice()); };
  // the text of a printf-style log call (%m is strerror(errno), as in syslog(3)), and its record on the log channel (ctx.logText / ctx.logPost are
  // also how libsystem/asl.js logs)
  const logText = ctx.logText = (p, fmtPtr, args) => {
    let fmt = p.memory.cString(fmtPtr).slice();
    if (fmt.includes(37)) { const t = new TextDecoder('latin1').decode(fmt.slice()); if (t.includes('%m')) fmt = new TextEncoder().encode(t.replace(/%m/g, strerror(p).replace(/%/g, '%%'))); }
    let message; try { message = formatC(fmt, args, { ...fmtOpts(p), wide: 'utf8' }); } catch (error) { message = `${new TextDecoder().decode(fmt.slice())} (arguments not formatted: ${error.message})`; }
    return new TextDecoder().decode(Uint8Array.from(message, ch => ch.charCodeAt(0)));
  };
  // the records kept in the process: the last LOG_RECORDS_KEPT (abort() names the last ones); every record goes to ctx.osLog as it is written, so a long run
  // that logs a lot does not grow the Worker's heap by every message it ever logged (ctx.logRecordCount counts them all)
  const record = ctx.logRecord = (r) => { const L = (ctx.logRecords ??= []); L.push(r); ctx.logRecordCount = (ctx.logRecordCount ?? 0) + 1; if (L.length > 2 * LOG_RECORDS_KEPT) L.splice(0, L.length - LOG_RECORDS_KEPT); };
  const post = ctx.logPost = (level, text, source, category = '') => {
    record({ source, level, message: text });
    ctx.osLog?.({ type: LEVEL[level & 7] ?? level, subsystem: source, category, message: text });
  };
  const say = (p, level, fmtPtr, args, source) => post(level, logText(p, fmtPtr, args), source);
  // the asl_* family (objects, queries, searches, clients): libsystem/asl.js
  lib._simple_asl_log = (p, c) => { const t = n(c, 2) ? p.readString(n(c, 2)) : ''; record({ source: 'asl', level: s32(c, 0), message: t }); ctx.osLog?.({ type: LEVEL[s32(c, 0) & 7], subsystem: n(c, 1) ? p.readString(n(c, 1)) : 'asl', category: '', message: t }); };
  lib.syslog = (p, c) => { say(p, s32(c, 0), n(c, 1), varargs(c), 'syslog'); };
  lib.vsyslog = (p, c) => { say(p, s32(c, 0), n(c, 1), slots(p.memory, c.x[2]), 'syslog'); };
  lib.openlog = lib.closelog = () => {}; lib.setlogmask = (p, c) => 0xff;
  // CrashReporter's message (CRSetCrashLogMessage / the image's __crashreporter_info__): recorded, and named in the report when the process then dies
  data.__crashreporter_info__ = p => { const a = p.malloc(8); p.memory.writePtr(a, 0); return a; };   // libSystem's own message: none (NULL) until an app sets it
  lib.CRSetCrashLogMessage = lib.CRSetCrashLogMessage2 = (p, c) => { const m = n(c, 0) ? p.readString(n(c, 0)) : null; ctx.crashMessage = m; if (m) record({ source: 'crashreporter', level: 2, message: m }); };
  // signposts: enabled for every log but OS_LOG_DISABLED; each one goes to the log channel as type signpost-event / -begin / -end (the type argument:
  // 0 event, 1 interval begin, 2 interval end), with its name, id and decoded message, so the console shows them as a device's Instruments would record them
  lib.os_signpost_enabled = (p, c) => ctx.signpostsOn(logs.get(n(c, 0))) ? 1 : 0;
  const SIGNPOST = { 0: 'signpost-event', 1: 'signpost-begin', 2: 'signpost-end' };
  lib._os_signpost_emit_with_name_impl = (p, c) => {
    // (dso, log, type, spid, name, format, buf, size)
    if (!ctx.signpostsOn(logs.get(n(c, 1)))) return;
    const log = logs.get(n(c, 1)), type = u32(c, 2) & 0xff, id = BigInt.asUintN(64, c.x[3]), name = n(c, 4) ? p.readString(n(c, 4)) : '', fmt = n(c, 5), buf = n(c, 6), size = u32(c, 7);
    let message = ''; try { message = fmt ? decode(p, fmt, buf, size) : ''; } catch (error) { message = `(arguments not decoded: ${error.message})`; }
    const e = { type: SIGNPOST[type] ?? `signpost-${type}`, subsystem: log?.subsystem ?? '?', category: log?.category ?? '?', name, id: `0x${id.toString(16)}`, message };
    if ((ctx.signposts ??= []).length < 2000) ctx.signposts.push(e);   // kept for the run's record (result.signposts), the first 2000
    ctx.osSignpost?.(e);   // the embedder's signpost channel (run.mjs prints "[os_signpost ...]"); kept apart from os_log messages, as the unified log keeps them
  };
  let nextSignpost = 1n;
  lib.os_signpost_id_generate = () => nextSignpost++ * 0x10001n;   // distinct, never OS_SIGNPOST_ID_NULL (0), _INVALID (~0) or _EXCLUSIVE (0xEEEEB0B5B2B2EEEE)
  lib.os_signpost_id_make_with_pointer = (p, c) => c.x[1];
  // ---- os_activity (os/activity.h): activities with an identifier and a parent; each thread's current activity, set by a scope (os_activity_scope_enter /
  // leave, nested), by os_activity_apply / _f and _os_activity_initiate / _f for the work they run; the parent of an activity created under
  // OS_ACTIVITY_CURRENT is the thread's current one, under OS_ACTIVITY_NONE or with OS_ACTIVITY_FLAG_DETACHED none. Measured on macOS
  // (tests/src/os-activity.c). Labels and breadcrumbs are kept on the activity; the lab's log channel does not show activities.
  const activities = new Map(); let nextActivity = 1;   // handle -> { id, parent, name }
  const activityObject = (p, name, parent) => { const h = p.malloc(32); p.memory.fill(h, 0, 32); activities.set(h, { id: BigInt(nextActivity++) << 8n | 0x1n, parent, name }); return ctx.osObject(p, h, 'OS_os_activity'); };
  let NONE = 0, CURRENT = 0;
  data._os_activity_none = p => (NONE ||= ctx.osObject(p, p.malloc(32), 'OS_os_activity'));
  data._os_activity_current = p => (CURRENT ||= ctx.osObject(p, p.malloc(32), 'OS_os_activity'));
  const current = p => p.threads.current.osActivity ?? 0n;
  const setCurrent = (p, id) => { p.threads.current.osActivity = id; };
  const idOf = (p, h) => h === CURRENT ? current(p) : activities.get(h)?.id ?? 0n;   // NONE and an unknown handle: none
  const create = (p, name, parentHandle, flags) => activityObject(p, name, (flags & 1) || parentHandle === NONE ? 0n : idOf(p, parentHandle));   // OS_ACTIVITY_FLAG_DETACHED 1
  lib._os_activity_create = (p, c) => create(p, n(c, 1) ? p.readString(n(c, 1)) : '', n(c, 2), u32(c, 3));
  lib.os_activity_get_identifier = (p, c) => { const a = activities.get(n(c, 0)); if (n(c, 1)) p.memory.write64(n(c, 1), a?.parent ?? 0n); return a?.id ?? 0n; };
  // os_activity_scope_state_s { uint64_t opaque[2] }: the previous current activity and a mark
  lib.os_activity_scope_enter = (p, c) => { const st = n(c, 1); p.memory.write64(st, current(p)); p.memory.write64(st + 8, 0x4c414241n); const h = n(c, 0); if (h !== CURRENT) setCurrent(p, idOf(p, h)); };
  lib.os_activity_scope_leave = (p, c) => { const st = n(c, 0); if (p.memory.read64(st + 8) === 0x4c414241n) setCurrent(p, p.memory.read64(st)); };
  const within = (p, id, run) => { const was = current(p); setCurrent(p, id); try { run(); } finally { setCurrent(p, was); } };
  lib.os_activity_apply_f = (p, c) => { const h = n(c, 0), ctxArg = n(c, 1), fn = n(c, 2); within(p, h === CURRENT ? current(p) : idOf(p, h), () => p.call(fn, [ctxArg])); };
  lib.os_activity_apply = (p, c) => { const h = n(c, 0), block = n(c, 1); within(p, h === CURRENT ? current(p) : idOf(p, h), () => p.call(p.memory.readPtr(block + 16), [block])); };
  lib._os_activity_initiate = (p, c) => { const a = create(p, p.readString(n(c, 1)), CURRENT, u32(c, 2)), block = n(c, 3); within(p, activities.get(a).id, () => p.call(p.memory.readPtr(block + 16), [block])); };
  lib._os_activity_initiate_f = (p, c) => { const a = create(p, p.readString(n(c, 1)), CURRENT, u32(c, 2)), ctxArg = n(c, 3), fn = n(c, 4); within(p, activities.get(a).id, () => p.call(fn, [ctxArg])); };
  lib._os_activity_label_useraction = (p, c) => { const a = [...activities.values()].find(x => x.id === current(p)); if (a) a.label = p.readString(n(c, 1)); };
  lib._os_activity_set_breadcrumb = (p, c) => { const a = [...activities.values()].find(x => x.id === current(p)); if (a) a.breadcrumb = p.readString(n(c, 0)); };
  // the deprecated start / end pair: the new activity becomes the thread's current one until os_activity_end gives back its parent
  lib._os_activity_start = (p, c) => { const h = create(p, p.readString(n(c, 1)), CURRENT, u32(c, 2)), a = activities.get(h); setCurrent(p, a.id); return a.id; };
  lib.os_activity_end = (p, c) => { const id = BigInt.asUintN(64, c.x[0]), a = [...activities.values()].find(x => x.id === id); if (a && current(p) === id) setCurrent(p, a.parent); };
  lib.os_activity_get_active = () => { throw new APKError('os_activity_get_active (deprecated): its answers on iOS 27 are not measured (macOS 27 answers 0 inside a scope); the lab refuses it by name', { kind: 'libsystem-refused' }); };
  // enablement: os_log_is_enabled is os_log_type_enabled(log, OS_LOG_TYPE_DEFAULT), os_log_is_debug_enabled the debug type; os_trace's info level is on and
  // its debug level off, as the device's logging defaults (macOS answers the same)
  lib.os_log_is_enabled = (p, c) => levelOn(logs.get(n(c, 0)), 0) ? 1 : 0;
  lib.os_log_is_debug_enabled = (p, c) => levelOn(logs.get(n(c, 0)), 2) ? 1 : 0;
  // os_state_add_handler (os/state.h): the handler is kept and never called; a device calls it when a sysdiagnose or a crash report asks the process
  // for its state, which never happens in the lab (tolerant.js 'state handlers')
  const stateHandlers = new Map(); let nextState = 1;
  lib.os_state_add_handler = (p, c) => { tolerate(p, 'state handlers'); const h = nextState++; stateHandlers.set(h, { queue: n(c, 0), block: n(c, 1) }); return BigInt(h); };
  lib.os_state_remove_handler = (p, c) => { stateHandlers.delete(Number(c.x[0])); };
  lib.os_trace_info_enabled = () => 1;
  lib.os_trace_debug_enabled = () => 0;
}
