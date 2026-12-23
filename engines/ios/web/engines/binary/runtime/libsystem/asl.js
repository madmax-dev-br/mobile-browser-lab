// The Apple System Log API (libsystem_asl, <asl.h>) as it behaves on iOS 27: written here from the documented API and measured on macOS 27.2 and the
// iOS 27 Simulator, which agree (tests/src/asl.c). Messages, queries and lists are working in-process objects: keys in the order set, Level kept as a
// level number ("0".."7", a level name such as "Error", anything else "7"), queries with every ASL_QUERY_OP_* (Level compared as a level), searches of
// a message or a list, iteration, asl_format's formats and encodings. What the OS no longer does is not done here either: asl_send and asl_log hand the
// message to the unified log (the lab's log channel, as os_log) and never to the ASL store, so a search of the store (a client, asl_open_path(NULL),
// or NULL) finds nothing; the device's store holds no messages (NOT YET MEASURED on a device: the Simulator's and the Mac's stores hold only old
// messages), and output files added to a client receive nothing (measured: an asl_log without a message object then returns -1). ASL_OPT_STDERR
// still writes the std line to standard error. asl_match of a list (Apple's answer is inconsistent: NULL for a forward match, a crash for others),
// auxiliary files and ASL store files stop the run by name.
import { APKError } from '../engine/apk-error.js';
import { slots, varargs } from './format.js';
import { n, s32, u32 } from './libc.js';

const T = { MSG: 0, QUERY: 1, LIST: 2, FILE: 3, STORE: 4, CLIENT: 5 };
const OP = { EQUAL: 1, GREATER: 2, GREATER_EQUAL: 3, LESS: 4, LESS_EQUAL: 5, NOT_EQUAL: 6, TRUE: 7, CASEFOLD: 0x10, PREFIX: 0x20, SUFFIX: 0x40, NUMERIC: 0x80, REGEX: 0x100 };
const OP_NULL = 0xffff;   // the op asl_set gives a query's key (asl_fetch_key_val_op reads it back)
const LEVELS = ['Emergency', 'Alert', 'Critical', 'Error', 'Warning', 'Notice', 'Info', 'Debug'];
const DEFAULT_FILTER = 0x3f;   // ASL_FILTER_MASK_UPTO(ASL_LEVEL_NOTICE)
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// the level a Level value stands for: a single digit 0..7, a level name in any case, else 7 (debug), as measured
const levelOf = v => {
  if (v === null) return 7;
  if (/^[0-7]$/.test(v)) return Number(v);   // one digit ("07", "00" and "12" are 7)
  const i = LEVELS.findIndex(l => l.toLowerCase() === v.toLowerCase()); return i < 0 ? 7 : i;
};
const isNumber = v => /^-?[0-9]+$/.test(v);   // libasl's _asl_isanumber: an optional '-' then digits
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const lower = s => s.replace(/[A-Z]/g, ch => ch.toLowerCase());   // strcasecmp folds ASCII only
// one key's test (libasl _asl_msg_test_expression and _asl_msg_basic_test): q is the query's value, m the message's
const test = (op, q, m) => {
  const t = op & OP.TRUE;
  if (t === OP.TRUE) return true;
  if (q === null || m === null) return t === OP.NOT_EQUAL;
  if (op & OP.REGEX) {
    if (t === OP.GREATER || t === OP.LESS) return false;
    let re; try { re = new RegExp(q, op & OP.CASEFOLD ? 'i' : ''); } catch { return t === OP.NOT_EQUAL; }   // POSIX ERE: the forms apps use agree with JavaScript's
    const hit = re.test(m); return t === OP.NOT_EQUAL ? !hit : hit;
  }
  if (op & OP.NUMERIC) {
    if (!isNumber(q) || !isNumber(m)) return t === OP.NOT_EQUAL;
    return compareBy(t, cmp(BigInt(m), BigInt(q)));
  }
  const fold = op & OP.CASEFOLD ? lower : s => s, qq = fold(q), mm = fold(m);
  if ((op & OP.PREFIX) && (op & OP.SUFFIX)) { const hit = mm.includes(qq); return t === OP.NOT_EQUAL ? !hit : t === OP.EQUAL ? hit : false; }   // substring: only equal / not equal
  if (op & OP.SUFFIX) { const hit = mm.endsWith(qq); return t === OP.NOT_EQUAL ? !hit : t === OP.EQUAL ? hit : false; }
  if (op & OP.PREFIX) return compareBy(t, cmp(mm.slice(0, qq.length), qq));   // strncmp(m, q, strlen(q))
  return compareBy(t, cmp(mm, qq));
};
const compareBy = (t, c) => t === OP.EQUAL ? c === 0 : t === OP.GREATER ? c > 0 : t === OP.GREATER_EQUAL ? c >= 0 : t === OP.LESS ? c < 0 : t === OP.LESS_EQUAL ? c <= 0 : t === OP.NOT_EQUAL ? c !== 0 : false;
// a message against a query: every key of the query must pass; a key the message lacks passes only a not-equal test (or fails a TRUE test)
const matches = (query, msg) => {
  for (const { k, v, op } of query.keys.filter(Boolean)) {
    const e = msg.keys.find(x => x?.k === k);
    if ((op & OP.TRUE) === OP.TRUE) { if (!e) return false; continue; }
    if (!e) { if ((op & OP.TRUE) === OP.NOT_EQUAL) continue; return false; }
    if (!test(op, v, e.v)) return false;
  }
  return true;
};

// vis(3) as asl_format's ASL_ENCODE_ASL (2) uses it: C escapes for \n \t \r \b \a \v \f, \^X for other control bytes, \M- for bytes above 0x7f,
// a doubled backslash; keys of the raw format also escape a space as \s
const vis = (bytes, key = false) => {
  let out = '';
  for (const b of bytes) {
    const c = b & 0x7f, meta = b >= 0x80 ? '\\M-' : '';
    if (!meta && b === 0x5c) { out += '\\\\'; continue; }
    if (!meta && key && b === 0x20) { out += '\\s'; continue; }
    const esc = { 10: 'n', 9: 't', 13: 'r', 8: 'b', 7: 'a', 11: 'v', 12: 'f' }[b];
    if (!meta && esc) { out += '\\' + esc; continue; }
    if (c < 0x20 || c === 0x7f) out += (meta || '\\') + '^' + String.fromCharCode(c === 0x7f ? 63 : c + 64);
    else out += meta + String.fromCharCode(c);
  }
  return out;
};

export function addAsl(lib, data, ctx) {
  const objects = new Map();   // handle -> { type, refs, keys: [{ k, v, op, kp, vp }] | items: [handle], cursor, client fields }
  const td = new TextDecoder('latin1');
  const make = (p, obj) => { const h = p.malloc(16); p.memory.fill(h, 0, 16); obj.refs = 1; objects.set(h, obj); return h; };
  const get = h => objects.get(h) ?? null;
  const str = (p, at) => (at ? td.decode(p.memory.cString(at).slice()) : null);
  const putStr = (p, s) => { if (s === null) return 0; const b = Uint8Array.from(s, ch => ch.charCodeAt(0)), at = p.malloc(b.length + 1); p.memory.copyIn(at, b); p.memory.setByte(at + b.length, 0); return at; };
  const freeEntry = (p, e) => { if (e.kp) p.free(e.kp); if (e.vp) p.free(e.vp); };
  const newMsg = (p, type) => make(p, { type, keys: [] });
  const newList = (p, items) => { for (const h of items) retain(h); return make(p, { type: T.LIST, items, cursor: 0 }); };
  const retain = h => { const o = get(h); if (o) o.refs++; return h; };
  const release = (p, h) => {
    const o = get(h); if (!o) return; if (--o.refs > 0) return;
    if (o.keys) for (const e of keysOf(o)) freeEntry(p, e);
    if (o.items) for (const x of o.items) release(p, x);
    objects.delete(h); p.free(h);
  };
  // ---- keys: kept in slots in the order set; unsetting a key frees its slot and the next new key takes the first free slot (as measured: a key set
  // again after asl_unset comes first). o.keys holds the slots (null for a free one); keysOf(o) the keys in slot order
  const keysOf = o => o.keys.filter(Boolean);
  const setKey = (p, o, k, v, op, replace) => {
    if (o.type === T.MSG || o.type === T.QUERY) { if (k === 'Level') v = String(levelOf(v)); }
    const e = replace ? keysOf(o).find(x => x.k === k) : null;
    if (e) { if (e.vp) p.free(e.vp); e.v = v; e.vp = putStr(p, v); e.op = op; return; }
    const entry = { k, v, op, kp: putStr(p, k), vp: putStr(p, v) }, hole = o.keys.indexOf(null);
    if (hole >= 0) o.keys[hole] = entry; else o.keys.push(entry);
  };
  const isKeyed = o => o && (o.type === T.MSG || o.type === T.QUERY);
  lib.asl_new = (p, c) => { const t = u32(c, 0); if (t === T.MSG || t === T.QUERY) return newMsg(p, t); if (t === T.LIST) return newList(p, []); return 0; };
  lib.asl_get_type = (p, c) => { const o = get(n(c, 0)); return o ? o.type : 0xffffffff; };
  lib.asl_retain = (p, c) => { const h = n(c, 0); return h ? retain(h) : 0; };
  lib.asl_release = lib.asl_free = lib.asl_close = lib.aslresponse_free = (p, c) => { release(p, n(c, 0)); };
  // asl_set: a message replaces the key's value in place; a query keeps every key it is given (asl_set gives the op 0xffff, as measured)
  lib.asl_set = (p, c) => {
    const o = get(n(c, 0)), k = str(p, n(c, 1)); if (!isKeyed(o) || k === null) return -1;
    setKey(p, o, k, str(p, n(c, 2)), o.type === T.QUERY ? OP_NULL : 0, o.type === T.MSG); return 0;
  };
  lib.asl_set_query = (p, c) => {
    const o = get(n(c, 0)), k = str(p, n(c, 1)); if (!isKeyed(o) || k === null) return -1;
    let op = u32(c, 3); if (op && !(op & OP.TRUE)) op |= OP.EQUAL;   // modifier bits without a comparison compare for equality (measured: PREFIX 0x20 is kept as 0x21)
    setKey(p, o, k, str(p, n(c, 2)), o.type === T.QUERY ? op : 0, o.type === T.MSG); return 0;
  };
  lib.asl_unset = (p, c) => { const o = get(n(c, 0)), k = str(p, n(c, 1)); if (isKeyed(o) && k !== null) { const i = o.keys.findIndex(x => x?.k === k); if (i >= 0) { freeEntry(p, o.keys[i]); o.keys[i] = null; } } return 0; };
  lib.asl_get = (p, c) => { const o = get(n(c, 0)), k = str(p, n(c, 1)); if (!isKeyed(o) || k === null) return 0; return keysOf(o).find(x => x.k === k)?.vp ?? 0; };
  lib.asl_key = (p, c) => { const o = get(n(c, 0)); return isKeyed(o) ? keysOf(o)[u32(c, 1)]?.kp ?? 0 : 0; };
  lib.asl_fetch_key_val_op = (p, c) => {
    const o = get(n(c, 0)), e = isKeyed(o) ? keysOf(o)[u32(c, 1)] : null; if (!e) return -1;
    const mem = p.memory; if (n(c, 2)) mem.writePtr(n(c, 2), e.kp); if (n(c, 3)) mem.writePtr(n(c, 3), e.vp); if (n(c, 4)) mem.writeU32(n(c, 4), o.type === T.QUERY ? e.op : 0); return 0;
  };
  // ---- lists
  lib.asl_count = (p, c) => { const o = get(n(c, 0)); return o ? (o.items ? o.items.length : o.keys ? keysOf(o).length : 0) : 0; };
  lib.asl_get_index = (p, c) => { const o = get(n(c, 0)); return o?.type === T.LIST ? o.items[n(c, 1)] ?? 0 : 0; };
  // asl_append / asl_prepend: a message or query joins a list (at its end / start; a list does not join a list); a message given to a message adds its
  // keys: append keeps the keys already there, prepend lets the added message's values win
  const join = (p, c, front) => {
    const o = get(n(c, 0)), add = n(c, 1), a = get(add); if (!o || !a) return;
    if (o.type === T.LIST) { if (a.type === T.LIST) return; retain(add); if (front) { o.items.unshift(add); } else o.items.push(add); return; }
    if (isKeyed(o) && isKeyed(a)) for (const e of keysOf(a)) { const has = keysOf(o).some(x => x.k === e.k); if (!has || front) setKey(p, o, e.k, e.v, e.op, true); }
  };
  lib.asl_append = (p, c) => join(p, c, false);
  lib.asl_prepend = (p, c) => join(p, c, true);
  lib.asl_next = lib.aslresponse_next = (p, c) => { const o = get(n(c, 0)); if (o?.type !== T.LIST) return 0; if (o.cursor >= o.items.length) return 0; return o.items[o.cursor++]; };
  lib.asl_prev = (p, c) => { const o = get(n(c, 0)); if (o?.type !== T.LIST) return 0; o.cursor = Math.min(o.cursor, o.items.length); if (o.cursor === 0) return 0; return o.items[--o.cursor]; };
  lib.asl_reset_iteration = (p, c) => { const o = get(n(c, 0)); if (o?.type === T.LIST) o.cursor = Number(BigInt.asUintN(64, c.x[1]) > 0xffffffffn ? 0xffffffff : c.x[1]); };
  // ---- searching: of a message (a list of it when it matches) or a list (the matching messages, in order); no match is NULL; a query that is not
  // of ASL_TYPE_QUERY (a message, a list of queries) finds nothing; NULL or an empty query matches everything. The store holds no messages.
  lib.asl_search = (p, c) => {
    const target = n(c, 0), o = get(target), qh = n(c, 1), q = qh ? get(qh) : { keys: [] };
    if (!q || (qh && q.type !== T.QUERY)) return 0;
    if (!o) return 0;   // NULL or not an object: the system store, which holds no messages
    if (o.type === T.MSG) return matches(q, o) ? newList(p, [target]) : 0;
    if (o.type === T.LIST) { const hits = o.items.filter(h => { const m = get(h); return m?.type === T.MSG && matches(q, m); }); return hits.length ? newList(p, hits) : 0; }
    return 0;   // a client or a store
  };
  // asl_match(data, querylist, *last, start, count, duration, direction): a message matching any query of the list (or every message for a NULL list)
  lib.asl_match = (p, c) => {
    const o = get(n(c, 0)), qh = n(c, 1), ql = qh ? get(qh) : null;
    if (!o) return 0;
    if (qh && ql?.type !== T.LIST) return 0;
    if (o.type === T.LIST) throw new APKError('asl_match of a list: Apple\'s libasl answers NULL for a forward match and crashes for others (measured on macOS 27.2 and the iOS 27 Simulator); the lab stops the run by name rather than answer either', { kind: 'libsystem-refused' });
    if (o.type !== T.MSG) return 0;
    const hit = !ql || ql.items.some(h => { const q = get(h); return q?.type === T.QUERY && matches(q, o); });
    return hit ? newList(p, [n(c, 0)]) : 0;
  };
  // ---- formatting (asl_format): the named formats raw (also for a NULL format), std, bsd, msg and xml, or a format of $Key, $(Key) and
  // $((Key)(style)) references ($$, a lone $ and an unterminated reference write nothing); every result ends with a newline. Time is shown in the time
  // format (NULL: lcl, the device's zone, UTC); Level as a name for (str)
  const pad = (x, w = 2) => String(x).padStart(w, '0');
  const timeText = (v, tfmt) => {
    if (v === null || !isNumber(v)) return v ?? '';
    const sec = Number(v), d = new Date(sec * 1000), ymd = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`, hms = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
    const f = tfmt ?? 'lcl';
    if (f === 'sec' || f === 'raw') return v;
    if (f === 'lcl') return `${MONTHS[d.getUTCMonth()]} ${String(d.getUTCDate()).padStart(2, ' ')} ${hms}`;
    if (f === 'utc' || f === 'Z') return `${ymd} ${hms}Z`;
    if (f === 'iso8601' || f === 'iso8601e') return `${ymd}T${hms}+00`;
    if (f === 'J') return `${ymd} ${hms}`;
    // +hh[:mm] / -hh[:mm]: the hours are the digits before any ':' read as one number (measured: "-0800" is -800 hours, shown "-800")
    const off = /^([+-])([0-9]+)(?::([0-9]+))?$/.exec(f);
    if (off) {
      const h = Number(off[2]), mi = off[3] === undefined ? null : Number(off[3]), shift = (off[1] === '-' ? -1 : 1) * (h * 3600 + (mi ?? 0) * 60), z = new Date((sec + shift) * 1000);
      return `${z.getUTCFullYear()}-${pad(z.getUTCMonth() + 1)}-${pad(z.getUTCDate())} ${pad(z.getUTCHours())}:${pad(z.getUTCMinutes())}:${pad(z.getUTCSeconds())}${off[1]}${pad(h)}${mi === null ? '' : ':' + pad(mi)}`;
    }
    throw new APKError(`asl_format: the time format '${f}' is not provided by the lab (sec, raw, lcl, utc, Z, J, iso8601, iso8601e and +hh:mm are)`, { kind: 'libsystem-asl' });
  };
  const encode = (s, enc, key = false) => {
    if (enc === 2) return vis(Uint8Array.from(s, ch => ch.charCodeAt(0)), key);
    if (enc === 1) return s.replace(/\n/g, '\n\t');
    return s;
  };
  const valueOf = (o, k) => o.keys.find(x => x?.k === k)?.v ?? null;
  const shown = (o, k, style, tfmt) => {
    const v = valueOf(o, k); if (v === null) return '';
    if (k === 'Time') return timeText(v, style ?? tfmt);
    if (k === 'Level' && style === 'str') return LEVELS[levelOf(v)];
    return v;
  };
  const custom = (o, fmt, tfmt, enc) => {
    let out = '';
    for (let i = 0; i < fmt.length; i++) {
      const ch = fmt[i]; if (ch !== '$') { out += ch; continue; }
      const nx = fmt[i + 1];
      if (nx === '(' && fmt[i + 2] === '(') {   // $((Key)(style))
        const m = /^\$\(\(([^)]*)\)(?:\(([^)]*)\))?\)/.exec(fmt.slice(i)); if (!m) { i = fmt.length; continue; }
        out += encode(shown(o, m[1], m[2] ?? null, tfmt), enc); i += m[0].length - 1; continue;
      }
      if (nx === '(') { const end = fmt.indexOf(')', i + 2); if (end < 0) { i = fmt.length; continue; } out += encode(shown(o, fmt.slice(i + 2, end), null, tfmt), enc); i = end; continue; }
      const m = /^[A-Za-z0-9_]+/.exec(fmt.slice(i + 1)); if (!m) { if (nx === '$') i++; continue; }
      out += encode(shown(o, m[0], null, tfmt), enc); i += m[0].length;
    }
    return out + '\n';
  };
  const formatted = (o, mfmt, tfmt, enc) => {
    const f = mfmt ?? 'raw';
    if (f === 'raw') return keysOf(o).map(e => `[${encode(e.k, enc, enc === 2)}${e.v === null ? '' : ' ' + encode(e.k === 'Time' ? timeText(e.v, tfmt) : e.v, enc)}]`).join(' ') + '\n';
    if (f === 'xml') return '\t<dict>\n' + keysOf(o).map(e => `\t\t<key>${e.k}</key>\n\t\t<string>${e.v === null ? '' : encode(e.k === 'Time' ? timeText(e.v, tfmt) : e.v, enc)}</string>\n`).join('') + '\t</dict>\n';
    if (f === 'msg') return custom(o, '$Message', tfmt, enc);
    if (f === 'std') return custom(o, '$((Time)(' + (tfmt ?? 'lcl') + ')) $Host $(Sender)[$(PID)] <$((Level)(str))>: $Message', tfmt, enc);
    if (f === 'bsd') return custom(o, '$((Time)(' + (tfmt ?? 'lcl') + ')) $(Host) $(Sender)[$(PID)]: $Message', tfmt, enc);
    return custom(o, f, tfmt, enc);
  };
  lib.asl_format = (p, c) => { const o = get(n(c, 0)); if (!isKeyed(o)) return 0; return putStr(p, formatted(o, str(p, n(c, 1)), str(p, n(c, 2)), u32(c, 3))); };
  // ---- clients
  const progname = p => (ctx.prognameStr ? p.readString(ctx.prognameStr) : (p.dyld?.main?.path ?? '').split('/').pop());
  let defaultClient = 0;
  const clientOf = (p, h) => { if (h) { const o = get(h); return o?.type === T.CLIENT ? o : null; } if (!defaultClient) defaultClient = make(p, { type: T.CLIENT, ident: null, facility: 'user', opts: 0, filter: DEFAULT_FILTER, outputs: [] }); return get(defaultClient); };
  lib.asl_open = (p, c) => make(p, { type: T.CLIENT, ident: str(p, n(c, 0)), facility: str(p, n(c, 1)) ?? 'user', opts: u32(c, 2), filter: DEFAULT_FILTER, outputs: [] });
  lib.asl_open_from_file = () => 0;   // measured: NULL
  // asl_open_path(NULL): the system store (it holds no messages); a store file: none exists on the device, and reading one is not provided
  lib.asl_open_path = (p, c) => {
    const path = str(p, n(c, 0)); if (path === null) return make(p, { type: T.STORE });
    if (!ctx.fsExists?.(ctx.absPath?.(path) ?? path)) return 0;
    throw new APKError(`asl_open_path('${path}'): reading or writing an ASL store file is not provided by the lab`, { kind: 'libsystem-asl' });
  };
  lib.asl_set_filter = (p, c) => { const cl = clientOf(p, n(c, 0)); if (!cl) return 0; const was = cl.filter; cl.filter = s32(c, 1); return was; };
  // output files: kept on the client (asl_set_output_file_filter answers the previous filter of a descriptor it has, else 0); nothing is written to them
  lib.asl_add_log_file = (p, c) => { const cl = clientOf(p, n(c, 0)); if (cl) cl.outputs.push({ fd: s32(c, 1), filter: 0xff }); return 0; };
  lib.asl_add_output_file = (p, c) => { const cl = clientOf(p, n(c, 0)); if (cl) cl.outputs.push({ fd: s32(c, 1), filter: s32(c, 4) }); return 0; };
  lib.asl_set_output_file_filter = (p, c) => { const cl = clientOf(p, n(c, 0)), o = cl?.outputs.find(x => x.fd === s32(c, 1)); if (!o) return 0; const was = o.filter; o.filter = s32(c, 2); return was; };
  lib.asl_remove_log_file = (p, c) => { const cl = clientOf(p, n(c, 0)); if (cl) { const i = cl.outputs.findIndex(x => x.fd === s32(c, 1)); if (i >= 0) cl.outputs.splice(i, 1); } return 0; };
  // a message reaching the unified log: the lab's log channel (category: the facility), and the std line on standard error for ASL_OPT_STDERR
  const deliver = (p, cl, level, text, msg) => {
    const facility = (msg && valueOf(msg, 'Facility')) ?? cl?.facility ?? 'user';
    ctx.logPost(level, text, 'asl', facility);
    if (cl && cl.opts & 1) {
      const sender = (msg && valueOf(msg, 'Sender')) ?? cl.ident ?? progname(p), now = Math.floor(p.readWall() / 1000);
      const line = custom({ keys: [{ k: 'Time', v: String(now) }, { k: 'Host', v: '' }, { k: 'Sender', v: sender }, { k: 'PID', v: String(p.pid) }, { k: 'Level', v: String(level & 7) }, { k: 'Message', v: text }] }, '$((Time)(lcl)) $Host $(Sender)[$(PID)] <$((Level)(str))>: $Message', null, 0);
      const b = Uint8Array.from(line, ch => ch.charCodeAt(0) & 0xff), at = p.malloc(b.length); p.memory.copyIn(at, b);
      lib.write(p, { x: [2n, BigInt(at), BigInt(b.length), 0n, 0n, 0n, 0n, 0n] }); p.free(at);
    }
  };
  const utf8 = s => new TextDecoder().decode(Uint8Array.from(s, ch => ch.charCodeAt(0) & 0xff));
  const logCall = (p, clientH, msgH, level, fmtPtr, args) => {
    const o = clientH ? get(clientH) : null;
    if (o?.type === T.LIST || o?.type === T.MSG) return 0;   // a message or list given as the client: nothing is logged (measured: 0)
    const cl = clientOf(p, clientH), text = ctx.logText(p, fmtPtr, args), msg = msgH ? get(msgH) : null;
    deliver(p, cl, level, text, isKeyed(msg) ? msg : null);
    return !msgH && cl?.outputs.length ? -1 : 0;
  };
  lib.asl_log = (p, c) => logCall(p, n(c, 0), n(c, 1), s32(c, 2), n(c, 3), varargs(c));
  lib.asl_vlog = (p, c) => logCall(p, n(c, 0), n(c, 1), s32(c, 2), n(c, 3), slots(p.memory, c.x[4]));
  lib.asl_log_message = (p, c) => { deliver(p, clientOf(p, 0), s32(c, 0), ctx.logText(p, n(c, 1), varargs(c)), null); return 0; };
  // asl_send(obj, msg): to a list the message is appended (measured); to a client (or NULL) it goes to the unified log with its Level (default notice)
  lib.asl_send = (p, c) => {
    const h = n(c, 0), o = h ? get(h) : null, mh = n(c, 1), m = get(mh);
    if (!isKeyed(m)) return 0;
    if (o?.type === T.LIST) { retain(mh); o.items.push(mh); return 0; }
    if (o && o.type !== T.CLIENT) return 0;
    const lv = valueOf(m, 'Level'); deliver(p, clientOf(p, h), lv === null ? 5 : levelOf(lv), utf8(valueOf(m, 'Message') ?? ''), m);
    return 0;
  };
  const refuseAux = name => () => { throw new APKError(`${name}: ASL auxiliary files (attachments stored with a message in the ASL store) are not provided by the lab`, { kind: 'libsystem-asl' }); };
  lib.asl_create_auxiliary_file = refuseAux('asl_create_auxiliary_file'); lib.asl_close_auxiliary_file = refuseAux('asl_close_auxiliary_file'); lib.asl_log_auxiliary_location = refuseAux('asl_log_auxiliary_location');
  lib.asl_log_descriptor = () => { throw new APKError('asl_log_descriptor: logging the lines read from a descriptor is not provided by the lab', { kind: 'libsystem-asl' }); };
}
