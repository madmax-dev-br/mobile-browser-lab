// Mach ports of the lab's process, the subset CoreFoundation's run loop uses (xnu semantics, osfmk/ipc): a task-wide name space of receive rights, send
// rights and port sets; mach_msg send and receive of simple messages (header + inline bytes, a trailer appended on receive), queue limits, timeouts; mk_timer
// (a port that receives one message when its deadline passes). Complex messages (port or out-of-line descriptors) fail by name. Another process's ports do
// not exist: there is one task (mach_task_self_ 0x103).
import { refuse, tolerate } from './tolerant.js';
import { APKError } from '../engine/apk-error.js';
import { BLOCKED } from '../engine/cpu.js';
import { n, s32, u32 } from './libc.js';

const KERN = { SUCCESS: 0, INVALID_ADDRESS: 1, INVALID_ARGUMENT: 4, INVALID_NAME: 15, INVALID_RIGHT: 17, INVALID_VALUE: 18 };
const MSG = { SUCCESS: 0, SEND_INVALID_DEST: 0x10000003, SEND_TIMED_OUT: 0x10000004, SEND_INVALID_HEADER: 0x10000010, RCV_INVALID_NAME: 0x10004002, RCV_TIMED_OUT: 0x10004003, RCV_TOO_LARGE: 0x10004004, RCV_PORT_DIED: 0x10004009 };
const OPT = { SEND: 1, RCV: 2, RCV_LARGE: 4, SEND_TIMEOUT: 0x10, RCV_TIMEOUT: 0x100 };
const RIGHT = { SEND: 0, RECEIVE: 1, SEND_ONCE: 2, PORT_SET: 3, DEAD_NAME: 4 };
const TYPE = { SEND: 0x10000, RECEIVE: 0x20000, SEND_ONCE: 0x40000, PORT_SET: 0x80000, DEAD_NAME: 0x100000 };
const QLIMIT_DEFAULT = 5, TRAILER = 8;

export function addMachPorts(lib, data, ctx) {
  const names = new Map();   // name -> { kind: 'port' | 'set', receive, sends, queue, qlimit, sets (the port sets holding a port), members, timer }
  let next = 0x103 + 0x100;   // names above the task port; xnu hands out names with generation bits, any unused value is valid for the task
  const fresh = entry => { const name = (next += 4); names.set(name, entry); return name; };
  const port = (name, what) => { const e = names.get(name); if (!e) throw new APKError(`${what}: mach port name 0x${name.toString(16)} is not in the task's name space`, { kind: 'libsystem-mach-port' }); return e; };
  const ports = ctx.machPorts = {
    allocate: () => fresh({ kind: 'port', receive: true, sends: 0, queue: [], qlimit: QLIMIT_DEFAULT, sets: null }),
    /** A trivial message (header only) to `name`, dropped when its queue is full, as a send with a zero timeout is. Returns whether it was queued. */
    poke: (name, id = 0) => { const e = names.get(name); if (!e || e.queue.length >= e.qlimit) return false; const b = new Uint8Array(24); const dv = new DataView(b.buffer); dv.setUint32(0, 0x14, true); dv.setUint32(4, 24, true); dv.setUint32(12, name, true); dv.setInt32(20, id, true); e.queue.push(b); ctx.wakeThreads?.(); return true; },
    setQlimit: (name, q) => { const e = names.get(name); if (e) e.qlimit = q; },
    pending: name => (names.get(name)?.queue.length ?? 0) > 0,
    /** A name for a kernel object of another kind (a semaphore), its entry, and its removal. */
    named: entry => fresh(entry), entry: name => names.get(name), drop: name => names.delete(name),
  };
  // ---- the name space
  lib.mach_port_allocate = (p, c) => {
    const right = u32(c, 1), out = n(c, 2); let name;
    if (right === RIGHT.RECEIVE) name = ports.allocate();
    else if (right === RIGHT.PORT_SET) name = fresh({ kind: 'set', members: new Set() });
    else if (right === RIGHT.DEAD_NAME) name = fresh({ kind: 'dead' });
    else return KERN.INVALID_VALUE;
    p.memory.writeU32(out, name); return KERN.SUCCESS;
  };
  // mach_port_options_t { uint32_t flags; mach_port_limits_t mpl { uint32_t mpl_qlimit }; ... }: MPO_CONTEXT_AS_GUARD 0x1, MPO_QLIMIT 0x2, MPO_INSERT_SEND_RIGHT 0x10
  lib.mach_port_construct = (p, c) => {
    const opts = n(c, 1), out = n(c, 3), flags = opts ? p.memory.readU32(opts) : 0, name = ports.allocate(), e = names.get(name);
    if (flags & 0x2) e.qlimit = p.memory.readU32(opts + 4) || QLIMIT_DEFAULT;
    if (flags & 0x10) { e.sends = 1; e.mscount = 1; }
    if (flags & 0x1) { e.guard = BigInt.asUintN(64, c.x[2]); if (flags & 0x20) e.strictGuard = true; }   // MPO_CONTEXT_AS_GUARD, MPO_STRICT
    if (flags & ~0x33) tolerate(p, 'mach_port_construct flags', `flags 0x${flags.toString(16)}`);
    p.memory.writeU32(out, name); return KERN.SUCCESS;
  };
  const destroy = (name, p) => { const e = names.get(name); if (!e) return; if (e.notify?.length) { refuse(p, 'port notifications', `port 0x${name.toString(16)} destroyed with notification request${e.notify.length > 1 ? 's' : ''} ${e.notify.join(', ')}`); throw new APKError(`mach port 0x${name.toString(16)} was destroyed while notification ${e.notify.join(', ')} was requested on it: the lab does not send Mach notifications (libsystem/tolerant.js)`, { kind: 'libsystem-mach-port' }); } for (const s of e.sets ?? []) names.get(s)?.members.delete(name); if (e.kind === 'set') for (const m of e.members) names.get(m)?.sets?.delete(name); names.delete(name); };
  // a guarded receive right (mach_port_guard, or mach_port_construct with MPO_CONTEXT_AS_GUARD) may only be destroyed with its guard: anything else raises
  // a fatal EXC_GUARD on a device (measured on macOS and the iOS Simulator: the process is killed), so the lab stops the run by name
  const guardViolation = (name, what) => { throw new APKError(`${what} of mach port 0x${name.toString(16)}, whose receive right is guarded: a guard exception (EXC_GUARD, kGUARD_EXC_DESTROY / kGUARD_EXC_INVALID_ARGUMENT) kills the process on iOS`, { kind: 'libsystem-mach-guard' }); };
  lib.mach_port_destruct = (p, c) => { const name = u32(c, 1), e = names.get(name); if (!e) return KERN.INVALID_NAME; if (e.guard !== undefined && BigInt.asUintN(64, c.x[3]) !== e.guard) guardViolation(name, 'mach_port_destruct with another guard'); destroy(name, p); return KERN.SUCCESS; };
  lib.mach_port_destroy = (p, c) => { const name = u32(c, 1), e = names.get(name); if (!e) return KERN.INVALID_NAME; if (e.guard !== undefined) guardViolation(name, 'mach_port_destroy'); destroy(name, p); return KERN.SUCCESS; };
  lib.mach_port_insert_right = (p, c) => { const e = names.get(u32(c, 1)); if (!e) return KERN.INVALID_NAME; if (u32(c, 1) !== u32(c, 2)) throw new APKError('mach_port_insert_right under another name is not supported', { kind: 'libsystem-mach-port' }); e.sends++; if (u32(c, 3) === 20) e.mscount = (e.mscount ?? 0) + 1; return KERN.SUCCESS; };   // MACH_MSG_TYPE_MAKE_SEND (20, counted in the make-send count) or COPY_SEND under the receive right's name
  lib.mach_port_mod_refs = (p, c) => {
    const name = u32(c, 1), right = u32(c, 2), delta = s32(c, 3), e = names.get(name); if (!e) return KERN.INVALID_NAME;
    if (right === RIGHT.RECEIVE || right === RIGHT.PORT_SET) { if (delta < 0) { if (e.guard !== undefined) guardViolation(name, 'mach_port_mod_refs(MACH_PORT_RIGHT_RECEIVE, -1)'); destroy(name, p); } return KERN.SUCCESS; }
    if (right === RIGHT.SEND) { e.sends = Math.max(0, (e.sends ?? 0) + delta); if (!e.receive && !e.sends && e.kind === 'port') names.delete(name); return KERN.SUCCESS; }
    if (right === RIGHT.DEAD_NAME) { if (e.kind === 'dead' && delta < 0) names.delete(name); return KERN.SUCCESS; }
    return KERN.INVALID_RIGHT;
  };
  lib.mach_port_deallocate = (p, c) => { const name = u32(c, 1), e = names.get(name); if (!e) return name === 0x103 || name === 0 ? KERN.SUCCESS : KERN.INVALID_NAME; if (e.kind === 'port' && e.sends) e.sends--; else if (e.kind === 'dead' || e.kind === 'once') names.delete(name); return KERN.SUCCESS; };
  lib.mach_port_type = (p, c) => { const e = names.get(u32(c, 1)); if (!e) return KERN.INVALID_NAME; const t = e.kind === 'set' ? TYPE.PORT_SET : e.kind === 'dead' ? TYPE.DEAD_NAME : e.kind === 'once' ? TYPE.SEND_ONCE : (e.receive ? TYPE.RECEIVE : 0) | (e.sends ? TYPE.SEND : 0); p.memory.writeU32(n(c, 2), t); return KERN.SUCCESS; };
  // a port may be a member of several port sets at once (a run loop's wake-up port is in the port set of every one of its modes), as in xnu's ipc_pset
  lib.mach_port_insert_member = (p, c) => { const name = u32(c, 1), set = u32(c, 2), e = names.get(name), s = names.get(set); if (!e || !s) return KERN.INVALID_NAME; if (s.kind !== 'set' || e.kind !== 'port') return KERN.INVALID_RIGHT; if (s.members.has(name)) return 11; /* KERN_ALREADY_IN_SET */ (e.sets ??= new Set()).add(set); s.members.add(name); return KERN.SUCCESS; };
  lib.mach_port_extract_member = (p, c) => { const name = u32(c, 1), set = u32(c, 2), e = names.get(name), s = names.get(set); if (!e || !s) return KERN.INVALID_NAME; if (!e.sets?.has(set)) return 12; /* KERN_NOT_IN_SET */ e.sets.delete(set); s.members.delete(name); return KERN.SUCCESS; };
  lib.mach_port_set_attributes = (p, c) => { const e = names.get(u32(c, 1)); if (!e) return KERN.INVALID_NAME; if (s32(c, 2) === 1) e.qlimit = p.memory.readU32(n(c, 3)) || QLIMIT_DEFAULT; return KERN.SUCCESS; };   // MACH_PORT_LIMITS_INFO
  // notification requests are recorded; the lab does not generate notification messages, so the destruction of a watched port, when one would be due,
  // stops the run by name (libsystem/tolerant.js)
  lib.mach_port_request_notification = (p, c) => { const name = u32(c, 1), e = names.get(name); if (!e) return KERN.INVALID_NAME; (e.notify ??= []).push(s32(c, 2)); p.memory.writeU32(n(c, 6), 0); return KERN.SUCCESS; };
  // ---- mk_timer: a receive right that gets mk_timer_expire_msg { header, uint64_t unused[3] } when armed and due (deadline in mach_absolute_time units)
  const timers = new Map();   // name -> deadline (ms on the process clock)
  const dueTimers = p => { const now = p.now(); for (const [name, at] of timers) if (at <= now) { timers.delete(name); const e = names.get(name); if (e) { const b = new Uint8Array(48); const dv = new DataView(b.buffer); dv.setUint32(0, 0x12, true); dv.setUint32(4, 48, true); dv.setUint32(12, name, true); e.queue.push(b); } } };
  ctx.machNextTimer = () => { let m = Infinity; for (const at of timers.values()) m = Math.min(m, at); return m; };
  lib.mk_timer_create = () => { const name = ports.allocate(); names.get(name).timer = true; return name; };
  lib.mk_timer_destroy = (p, c) => { timers.delete(u32(c, 0)); destroy(u32(c, 0), p); return KERN.SUCCESS; };
  lib.mk_timer_arm = (p, c) => { const name = u32(c, 0); if (!names.get(name)?.timer) return KERN.INVALID_ARGUMENT; timers.set(name, Number((c.x[1] * 125n) / 3n) / 1e6); p.threads.wake(); return KERN.SUCCESS; };
  lib.mk_timer_arm_leeway = (p, c) => { const name = u32(c, 0); if (!names.get(name)?.timer) return KERN.INVALID_ARGUMENT; timers.set(name, Number((c.x[2] * 125n) / 3n) / 1e6); p.threads.wake(); return KERN.SUCCESS; };
  lib.mk_timer_cancel = (p, c) => { const name = u32(c, 0), at = timers.get(name); if (n(c, 1)) p.memory.write64(n(c, 1), at === undefined ? 0n : BigInt(Math.floor(at * 1e6)) * 3n / 125n); timers.delete(name); return KERN.SUCCESS; };
  // ---- mach_msg (simple messages only)
  const receivable = (name) => { const e = names.get(name); if (!e) return null; if (e.kind === 'set') { for (const m of e.members) { const pe = names.get(m); if (pe?.queue.length) return { port: pe, name: m }; } return null; } return e.queue.length ? { port: e, name } : null; };
  lib.mach_msg = lib.mach_msg_overwrite = (p, c) => {
    const mem = p.memory, msg = n(c, 0), option = u32(c, 1), sendSize = u32(c, 2), rcvSize = u32(c, 3), rcvName = u32(c, 4), timeout = u32(c, 5), t = p.threads.current;
    if ((option & OPT.SEND) && !t.machSent) {
      const bits = mem.readU32(msg), size = mem.readU32(msg + 4), remote = mem.readU32(msg + 8);
      if (bits & 0x80000000) throw new APKError('mach_msg: complex messages (port or out-of-line descriptors) are not supported', { kind: 'libsystem-mach-port' });
      if (size > sendSize || size < 24) return MSG.SEND_INVALID_HEADER;
      // a send-once right has a name of its own (made when a message carried MAKE_SEND_ONCE): it names its port, and one send consumes it
      let e = names.get(remote), onceName = null; if (e?.kind === 'once') { onceName = remote; e = names.get(e.port); }
      if (!e || e.kind !== 'port') return MSG.SEND_INVALID_DEST;
      if (e.queue.length >= e.qlimit) { if (option & OPT.SEND_TIMEOUT && timeout === 0) return MSG.SEND_TIMED_OUT; throw new APKError(`mach_msg: a send that waits for room on a full queue (port 0x${remote.toString(16)}) is not implemented`, { kind: 'libsystem-mach-port' }); }
      const bytes = mem.bytes(msg, size).slice(), dv = new DataView(bytes.buffer);
      // as received: the remote and local ports swap (the receiver's local port is the destination, its remote port the reply port), dispositions swap too
      // the dispositions arrive converted (xnu ipc_object_copyin_type): MOVE_RECEIVE 16 stays, MOVE_SEND 17 / COPY_SEND 19 / MAKE_SEND 20 become PORT_SEND 17,
      // MOVE_SEND_ONCE 18 / MAKE_SEND_ONCE 21 become PORT_SEND_ONCE 18; the other header bits are kept
      const conv = t => t === 19 || t === 20 ? 17 : t === 21 ? 18 : t;
      let local = dv.getUint32(12, true); const localType = conv((bits >> 8) & 0x1f);
      if (localType === 18 && local) { const target = names.get(local)?.kind === 'once' ? names.get(local).port : local; local = fresh({ kind: 'once', port: target }); }   // the receiver gets a new send-once name, as from xnu
      dv.setUint32(8, local, true); dv.setUint32(12, onceName !== null ? names.get(onceName).port : remote, true); dv.setUint32(0, ((bits & ~0xffff) | localType | (conv(bits & 0x1f) << 8)) >>> 0, true);
      if (onceName !== null) names.delete(onceName);
      e.queue.push(bytes); p.threads.wake();
      if (option & OPT.RCV) t.machSent = true;   // a send+receive that blocks in the receive is retried: the send must not happen twice
    }
    if (option & OPT.RCV) {
      const deadline = option & OPT.RCV_TIMEOUT ? (t.machDeadline ??= p.now() + timeout) : Infinity;
      dueTimers(p);
      let hit = receivable(rcvName);
      if (!hit) {
        if (!names.has(rcvName)) { t.machSent = false; return MSG.RCV_INVALID_NAME; }
        const got = p.threads.wait(c, () => { dueTimers(p); return receivable(rcvName) !== null || p.now() >= deadline; }, { what: () => `mach_msg receive on port 0x${rcvName.toString(16)}`, external: true, deadline, wakeAt: () => Math.min(deadline, ctx.machNextTimer(), ctx.dispatchNextTimer?.() ?? Infinity) });
        if (got === BLOCKED) return BLOCKED;
        hit = receivable(rcvName);
      }
      t.machSent = false; t.machDeadline = undefined;
      if (!hit) return MSG.RCV_TIMED_OUT;
      const bytes = hit.port.queue[0];
      if (bytes.length + TRAILER > rcvSize) { if (rcvSize >= 24) mem.copyIn(msg, bytes.subarray(0, 24)); mem.writeU32(msg + 4, bytes.length + TRAILER);   /* the header of the message that did not fit (measured on macOS: its local port is the receiving port) */ if (!(option & OPT.RCV_LARGE)) hit.port.queue.shift(); return MSG.RCV_TOO_LARGE; }
      hit.port.queue.shift(); hit.port.seqno = (hit.port.seqno ?? 0) + 1; mem.copyIn(msg, bytes); mem.writeU32(msg + 4, bytes.length); mem.writeU32(msg + bytes.length, 0); mem.writeU32(msg + bytes.length + 4, TRAILER);   // mach_msg_trailer_t { type 0, size 8 }
    }
    return MSG.SUCCESS;
  };
  lib.mach_msg_destroy = () => {};   // simple messages own no rights or memory
  lib.voucher_mach_msg_adopt = () => 0; lib.voucher_mach_msg_revert = () => {};   // no vouchers in this process
  // ---- mach_vm_region: the region containing (or the next one above) *address, with vm_region_basic_info_64
  lib.mach_vm_region = lib.vm_region_64 = (p, c) => {
    const addrPtr = n(c, 1), sizePtr = n(c, 2), flavor = s32(c, 3), info = n(c, 4), countPtr = n(c, 5), mem = p.memory, at = mem.readPtr(addrPtr);
    if (flavor !== 9) throw new APKError(`mach_vm_region flavor ${flavor}: only VM_REGION_BASIC_INFO_64 is answered`, { kind: 'libsystem-vm' });
    const r = [...p.regions, ...(p.dyld?.images ?? []).flatMap(i => i.segments.map(s => ({ start: s.address, end: s.address + s.vmsize, prot: s.initprot })))].filter(x => x.end > at).sort((a, b) => a.start - b.start)[0];
    if (!r) return KERN.INVALID_ADDRESS;
    mem.writePtr(addrPtr, r.start); mem.writePtr(sizePtr, r.end - r.start); mem.fill(info, 0, 36);
    mem.writeU32(info, r.prot ?? 3); mem.writeU32(info + 4, 7); mem.writeU32(info + 8, 1);   // protection, max_protection, inheritance VM_INHERIT_COPY
    mem.writeU32(countPtr, 9); if (n(c, 6)) mem.writeU32(n(c, 6), 0); return KERN.SUCCESS;
  };
  // ---- more of mach/mach_port.h (xnu ipc semantics, return codes measured on macOS 27.2 and the iOS 27 Simulator: tests/src/mach-exc.c)
  const isReceive = e => e?.kind === 'port' && e.receive;
  // the names of kernel objects the task holds send rights to (its task port, the host, processor-set and clock ports of mach-host.js, thread ports):
  // they are not receive rights, so the calls below answer KERN_INVALID_RIGHT for them, as for any send right
  const kernelName = (p, name) => name === 0x103 || name === 0x107 || name === 0x10b || name === 0x10f || name === 0x113 || (p.tidOfThreadPort?.(name) ?? -1) >= 0;
  const lookup = (p, name) => names.get(name) ?? (kernelName(p, name) ? { kind: 'kernel' } : undefined);
  // mach_port_get_refs(task, name, right, *refs): the user references of one right under the name
  lib.mach_port_get_refs = (p, c) => {
    const e = lookup(p, u32(c, 1)), right = u32(c, 2), out = n(c, 3); if (!e) return KERN.INVALID_NAME;
    const refs = right === RIGHT.SEND ? (e.kind === 'port' ? e.sends ?? 0 : e.kind === 'kernel' ? 1 : 0) : right === RIGHT.RECEIVE ? (isReceive(e) ? 1 : 0) : right === RIGHT.PORT_SET ? (e.kind === 'set' ? 1 : 0) : right === RIGHT.SEND_ONCE ? (e.kind === 'once' ? 1 : 0) : right === RIGHT.DEAD_NAME ? (e.kind === 'dead' ? 1 : 0) : -1;
    if (refs < 0) return KERN.INVALID_VALUE; p.memory.writeU32(out, refs); return KERN.SUCCESS;
  };
  // mach_port_get_set_status(task, set, *members, *count): the names of the set's members, in a vm_allocate'd array the caller deallocates
  lib.mach_port_get_set_status = (p, c) => {
    const s = names.get(u32(c, 1)); if (!s) return KERN.INVALID_NAME; if (s.kind !== 'set') return KERN.INVALID_RIGHT;
    const list = [...s.members].sort((a, b) => a - b), a = p.malloc(Math.max(1, list.length) * 4);
    list.forEach((m, i) => p.memory.writeU32(a + 4 * i, m)); p.memory.writePtr(n(c, 2), a); p.memory.writeU32(n(c, 3), list.length); return KERN.SUCCESS;
  };
  // mach_port_move_member(task, member, after): the receive right leaves every port set it is in, and joins `after` unless that is MACH_PORT_NULL
  lib.mach_port_move_member = (p, c) => {
    const name = u32(c, 1), to = u32(c, 2), e = lookup(p, name); if (!e) return KERN.INVALID_NAME; if (!isReceive(e)) return KERN.INVALID_RIGHT;
    let s = null; if (to) { s = names.get(to); if (!s) return KERN.INVALID_NAME; if (s.kind !== 'set') return KERN.INVALID_RIGHT; }
    if (!to && !e.sets?.size) return 12;   // KERN_NOT_IN_SET
    for (const old of e.sets ?? []) names.get(old)?.members.delete(name); e.sets?.clear();
    if (s) { (e.sets ??= new Set()).add(to); s.members.add(name); }
    return KERN.SUCCESS;
  };
  // mach_port_extract_right(task, name, msgt_name, *poly, *polyPoly): the right taken out of the task's own name space comes back into it, as the
  // reply carrying it would place it (make-send / copy-send / move-send under the same name, a send-once right under a new one, a receive right under
  // the same name when the name also holds send rights, else a new name)
  lib.mach_port_extract_right = (p, c) => {
    const name = u32(c, 1), type = u32(c, 2), out = n(c, 3), outType = n(c, 4), mem = p.memory, e = lookup(p, name);
    if (!e) return KERN.INVALID_NAME; if (type < 16 || type > 21) return KERN.INVALID_VALUE;
    const give = (nm, t) => { mem.writeU32(out, nm); mem.writeU32(outType, t); return KERN.SUCCESS; };
    switch (type) {
      case 20: if (!isReceive(e)) return KERN.INVALID_RIGHT; e.sends = (e.sends ?? 0) + 1; e.mscount = (e.mscount ?? 0) + 1; return give(name, 17);   // MAKE_SEND
      case 19: if (e.kind !== 'port' || !e.sends) return KERN.INVALID_RIGHT; e.sends++; return give(name, 17);   // COPY_SEND
      case 17: if (e.kind !== 'port' || !e.sends) return KERN.INVALID_RIGHT; return give(name, 17);   // MOVE_SEND: out and back in
      case 21: if (!isReceive(e)) return KERN.INVALID_RIGHT; return give(fresh({ kind: 'once', port: name }), 18);   // MAKE_SEND_ONCE
      case 18: if (e.kind !== 'once') return KERN.INVALID_RIGHT; return give(name, 18);   // MOVE_SEND_ONCE
      default: {   // MOVE_RECEIVE
        if (!isReceive(e)) return KERN.INVALID_RIGHT; if (e.guard !== undefined) guardViolation(name, 'mach_port_extract_right(MACH_MSG_TYPE_MOVE_RECEIVE)');
        if (e.sends) return give(name, 16);
        const moved = fresh(e); names.delete(name);
        for (const sName of e.sets ?? []) { const st = names.get(sName); st?.members.delete(name); st?.members.add(moved); }
        return give(moved, 16);
      }
    }
  };
  // mach_port_get_attributes(task, name, flavor, info, *count) of a receive right: MACH_PORT_LIMITS_INFO (1), MACH_PORT_RECEIVE_STATUS (2),
  // MACH_PORT_DNREQUESTS_SIZE (3), MACH_PORT_INFO_EXT (7); MACH_PORT_SERVICE_THROTTLED (9) of a port that is not a service port is
  // KERN_INVALID_CAPABILITY; every other flavor KERN_INVALID_ARGUMENT, as measured
  const statusWords = e => [e.sets?.size ? 1 : 0, e.seqno ?? 0, e.mscount ?? 0, e.qlimit, e.queue.length, 0, e.sends ? 1 : 0, 0, e.notify?.includes(0x46) ? 1 : 0, (e.guard !== undefined ? 0x2 : 0) | (e.strictGuard ? 0x4 : 0)];
  lib.mach_port_get_attributes = (p, c) => {
    const e = lookup(p, u32(c, 1)), flavor = s32(c, 2), info = n(c, 3), countPtr = n(c, 4), mem = p.memory;
    if (!e) return KERN.INVALID_NAME; if (!isReceive(e)) return KERN.INVALID_RIGHT;
    const words = flavor === 1 ? [e.qlimit] : flavor === 2 ? statusWords(e) : flavor === 3 ? [0] : flavor === 7 ? [...statusWords(e), 0, 0, 0, 0, 0, 0, 0] : null;
    if (flavor === 9) return 20;   // KERN_INVALID_CAPABILITY
    if (!words) return KERN.INVALID_ARGUMENT;
    if (mem.readU32(countPtr) < words.length) return 5;   // KERN_FAILURE
    words.forEach((w, i) => mem.writeU32(info + 4 * i, w >>> 0)); mem.writeU32(countPtr, words.length); return KERN.SUCCESS;
  };
  // mach_port_set_mscount(task, name, mscount): the receive right's make-send count
  lib.mach_port_set_mscount = (p, c) => { const e = lookup(p, u32(c, 1)); if (!e) return KERN.INVALID_NAME; if (!isReceive(e)) return KERN.INVALID_RIGHT; e.mscount = u32(c, 2); return KERN.SUCCESS; };
  // mach_port_guard(task, name, guard, strict) / mach_port_unguard(task, name, guard): a receive right is guarded once; unguarding with another guard
  // (or a port that is not guarded) raises the fatal guard exception
  lib.mach_port_guard = (p, c) => { const e = lookup(p, u32(c, 1)); if (!e) return KERN.INVALID_NAME; if (!isReceive(e)) return KERN.INVALID_RIGHT; if (e.guard !== undefined) return KERN.INVALID_ARGUMENT; e.guard = BigInt.asUintN(64, c.x[2]); e.strictGuard = u32(c, 3) !== 0; return KERN.SUCCESS; };
  lib.mach_port_unguard = (p, c) => {
    const name = u32(c, 1), e = lookup(p, name); if (!e) return KERN.INVALID_NAME; if (!isReceive(e)) return KERN.INVALID_RIGHT;
    if (e.guard === undefined || e.guard !== BigInt.asUintN(64, c.x[2])) guardViolation(name, e.guard === undefined ? 'mach_port_unguard of a port that is not guarded' : 'mach_port_unguard with another guard');
    e.guard = undefined; e.strictGuard = false; return KERN.SUCCESS;
  };
  // mach_make_memory_entry_64(task, *size, offset, permission, *handle, parent): a named entry (a send right) for the pages of [offset, offset + size)
  // of a mapped range whose protection allows `permission`; the size comes back rounded to whole pages and cut at the end of the mapping. Mapping it
  // (mach_vm_map / vm_map of a memory object) is refused by name (libsystem/tolerant.js 'mach_vm_map object').
  lib.mach_make_memory_entry_64 = lib.mach_make_memory_entry = (p, c) => {
    if (u32(c, 0) !== 0x103) return MSG.SEND_INVALID_DEST;
    const mem = p.memory, sizePtr = n(c, 1), size = Number(mem.read64(sizePtr)), offset = n(c, 2), perm = s32(c, 3) & 7, handle = n(c, 4), parent = u32(c, 5);
    if (parent) throw new APKError('mach_make_memory_entry_64 with a parent entry (a sub-range of another named entry) is not provided by the lab', { kind: 'libsystem-vm' });
    if (!size) return KERN.INVALID_ARGUMENT;
    const page = ctx.device?.pageSize ?? 16384, start = Math.floor(offset / page) * page;
    const r = p.regionAt?.(offset) ?? null, img = r ? null : p.dyld?.imageAt?.(offset), seg = img?.segments.find(sg => offset >= sg.address && offset < sg.address + sg.vmsize);
    if (!r && !seg) return KERN.INVALID_ADDRESS;
    let prot = r ? (r.prot ?? 3) : seg.initprot; for (const x of ctx.protections ?? []) if (offset >= x.start && offset < x.end) prot = x.prot;
    if (perm & ~prot) return 2;   // KERN_PROTECTION_FAILURE
    const end = r ? r.end : seg.address + seg.vmsize, got = Math.min(Math.ceil((offset - start + size) / page) * page, end - start);
    const name = fresh({ kind: 'port', receive: false, sends: 1, queue: [], qlimit: QLIMIT_DEFAULT, sets: null, memoryEntry: { start, size: got, perm } });
    mem.write64(sizePtr, BigInt(got)); mem.writeU32(handle, name); return KERN.SUCCESS;
  };
  // mach_msg_server(demux, max_size, rcv_name, options): a server thread waiting for requests on a port, as exception handlers of crash reporters run one.
  // The thread waits (an external wait: a message can come from another thread). When a message does arrive, running the server's demultiplexer on it
  // and sending its reply is not provided by the lab: the run stops by name (the lab never sends exception messages itself: tolerant.js 'exception ports').
  lib.mach_msg_server = lib.mach_msg_server_once = (p, c) => {
    const rcv = u32(c, 2);
    if (!names.has(rcv)) return MSG.RCV_INVALID_NAME;
    const got = p.threads.wait(c, () => receivable(rcv) !== null || !names.has(rcv), { what: () => `mach_msg_server on port 0x${rcv.toString(16)}`, external: true, deadline: Infinity, wakeAt: () => Infinity });
    if (got === BLOCKED) return BLOCKED;
    if (!names.has(rcv)) return MSG.RCV_PORT_DIED;
    throw new APKError(`mach_msg_server: a message arrived on port 0x${rcv.toString(16)}; running the server's demultiplexer (MIG) on it is not provided by the lab`, { kind: 'libsystem-mach-port' });
  };
}
