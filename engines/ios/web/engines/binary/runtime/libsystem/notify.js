// notify(3) within the process (libsystem_notify): names with a state, tokens registered for them (notify_register_check, notify_register_dispatch),
// notify_post marking every token of the name and running each dispatch handler on its queue, notify_check, notify_set_state / notify_get_state,
// notify_cancel, notify_is_valid_token, notify_suspend / notify_resume. Status codes as notify.h (NOTIFY_STATUS_OK 0, INVALID_NAME 1, INVALID_TOKEN 2,
// INVALID_PORT 3, INVALID_FILE 4, INVALID_SIGNAL 5, INVALID_REQUEST 6, NOT_AUTHORIZED 7, FAILED 1000000), behavior as macOS shows it
// (tests/src/launch-monitors.c). The device's own system notifications (the ones the OS posts: low power mode, time zone, ...) are never posted: no other
// process exists. Registering for delivery by Mach port, file descriptor or signal stops the run by name.
import { APKError } from '../engine/apk-error.js';
import { n, s32 } from './libc.js';

const OK = 0, INVALID_TOKEN = 2;

export function addNotify(lib, data, ctx) {
  const names = new Map(), tokens = new Map(); let next = 1;   // name -> { state, tokens:Set }; token -> { name, kind, changed, queue, block, suspended, pending }
  const nameOf = (p, at) => p.readString(at);
  const entry = name => names.get(name) ?? names.set(name, { state: 0n, tokens: new Set() }).get(name);
  const register = (p, name, kind, extra = {}) => { const t = next++; tokens.set(t, { name, kind, changed: true, ...extra }); entry(name).tokens.add(t); return t; };   // a new check token reads "changed" once
  const deliver = (p, t, rec) => { if (rec.kind === 'dispatch') ctx.dispatchHooks.async(p, rec.queue, rec.block.fn, [rec.block.copy, t]); };   // handler(token), on its queue
  lib.notify_register_check = (p, c) => { const t = register(p, nameOf(p, n(c, 0)), 'check'); p.memory.writeU32(n(c, 1), t); return OK; };
  lib.notify_register_dispatch = (p, c) => {
    const block = ctx.dispatchHooks.keepBlock(p, n(c, 3)), t = register(p, nameOf(p, n(c, 0)), 'dispatch', { queue: n(c, 2), block });
    ctx.dispatchHooks.holdQueue(p, n(c, 2));   // the registration holds its queue until notify_cancel, as libnotify's retains it
    p.memory.writeU32(n(c, 1), t); return OK;
  };
  for (const [fn, how] of [['notify_register_mach_port', 'a Mach port'], ['notify_register_file_descriptor', 'a file descriptor'], ['notify_register_signal', 'a signal']])
    lib[fn] = () => { throw new APKError(`${fn}: delivery of notifications by ${how} is not provided by the lab (notify_register_check and notify_register_dispatch are)`, { kind: 'libsystem-notify' }); };
  lib.notify_check = (p, c) => { const rec = tokens.get(s32(c, 0)); if (!rec) return INVALID_TOKEN; p.memory.writeU32(n(c, 1), rec.changed ? 1 : 0); rec.changed = false; return OK; };
  lib.notify_post = (p, c) => {
    const e = names.get(nameOf(p, n(c, 0))); if (!e) return OK;
    for (const t of e.tokens) { const rec = tokens.get(t); if (!rec) continue; rec.changed = true; if (rec.suspended) rec.pending = true; else deliver(p, t, rec); }
    return OK;
  };
  lib.notify_set_state = (p, c) => { const rec = tokens.get(s32(c, 0)); if (!rec) return INVALID_TOKEN; entry(rec.name).state = BigInt.asUintN(64, c.x[1]); return OK; };
  lib.notify_get_state = (p, c) => { const rec = tokens.get(s32(c, 0)); if (!rec) return INVALID_TOKEN; p.memory.write64(n(c, 1), entry(rec.name).state); return OK; };
  lib.notify_cancel = (p, c) => { const t = s32(c, 0), rec = tokens.get(t); if (!rec) return INVALID_TOKEN; tokens.delete(t); names.get(rec.name)?.tokens.delete(t); if (rec.kind === 'dispatch') ctx.dispatchHooks.unholdQueue(p, rec.queue); return OK; };
  lib.notify_is_valid_token = (p, c) => tokens.has(s32(c, 0)) ? 1 : 0;
  lib.notify_suspend = (p, c) => { const rec = tokens.get(s32(c, 0)); if (!rec) return INVALID_TOKEN; rec.suspended = (rec.suspended ?? 0) + 1; return OK; };
  lib.notify_resume = (p, c) => { const t = s32(c, 0), rec = tokens.get(t); if (!rec) return INVALID_TOKEN; if (rec.suspended) rec.suspended--; if (!rec.suspended && rec.pending) { rec.pending = false; deliver(p, t, rec); } return OK; };
}
