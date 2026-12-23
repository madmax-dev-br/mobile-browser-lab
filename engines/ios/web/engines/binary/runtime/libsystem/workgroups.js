// os_workgroup (libSystem's os/workgroup*.h): workgroups are objects of class OS_os_workgroup (interval, parallel) that a thread joins so the scheduler
// can run the group's threads together (real-time audio, render loops). The lab keeps the objects, their joins, cancellation and working arena exactly;
// what the device's scheduler would do with them (placement, deadlines) is not applied, as for the pthread scheduling attributes (TOLERANT-ANSWERS.md).
// A workgroup made from or copied to a Mach port (os_workgroup_create_with_port, os_workgroup_copy_port) stops by name.
import { APKError } from '../engine/apk-error.js';
import { tolerate } from './tolerant.js';
import { n, u32 } from './libc.js';

const EINVAL = 22, EALREADY = 37;
export function addWorkgroups(lib, data, ctx) {
  const groups = new Map();   // object -> { name, kind, canceled, arena, maxWorkers, destructor, joined: Set(tid) }
  const make = (p, name, kind) => { const o = p.malloc(64); p.memory.fill(o, 0, 64); groups.set(o, { name, kind, canceled: false, arena: 0, maxWorkers: 0, destructor: 0, joined: new Set() }); return ctx.osObject(p, o, kind === 'interval' ? 'OS_os_workgroup_interval' : kind === 'parallel' ? 'OS_os_workgroup_parallel' : 'OS_os_workgroup'); };
  const of = (p, wg) => { const g = groups.get(wg); if (!g) throw new APKError(`os_workgroup: 0x${wg.toString(16)} is not a workgroup the lab made`, { kind: 'libsystem-workgroup' }); return g; };
  lib.os_workgroup_create_with_workgroup = (p, c) => { const g = of(p, n(c, 1)); return make(p, n(c, 0) ? p.readString(n(c, 0)) : g.name, g.kind); };
  lib.os_workgroup_parallel_create = (p, c) => make(p, n(c, 0) ? p.readString(n(c, 0)) : '', 'parallel');
  lib.os_workgroup_interval_create = (p, c) => make(p, n(c, 0) ? p.readString(n(c, 0)) : '', 'interval');
  lib.os_workgroup_create_with_port = lib.os_workgroup_copy_port = (p, c) => { throw new APKError(`os_workgroup and Mach ports (a workgroup of another process) are not provided by the lab (called from ${p.describe(Number(c.x[30]) - 4)})`, { kind: 'libsystem-workgroup' }); };
  // join(wg, token): the token is the caller's os_workgroup_join_token_s; the lab writes the workgroup into it so leave can check the pairing
  lib.os_workgroup_join = (p, c) => { const wg = n(c, 0), g = of(p, wg), tid = p.threads.current.tid; if (g.canceled) return EINVAL; if (g.joined.has(tid)) return EALREADY; g.joined.add(tid); if (n(c, 1)) p.memory.writePtr(n(c, 1), wg); tolerate(p, 'workgroups'); return 0; };
  lib.os_workgroup_leave = (p, c) => { const wg = n(c, 0), g = of(p, wg); if (n(c, 1) && p.memory.readPtr(n(c, 1)) !== wg) throw new APKError('os_workgroup_leave with a token of another workgroup (BUG IN CLIENT OF LIBDISPATCH)', { kind: 'process-abort' }); g.joined.delete(p.threads.current.tid); };
  lib.os_workgroup_cancel = (p, c) => { of(p, n(c, 0)).canceled = true; };
  lib.os_workgroup_testcancel = (p, c) => of(p, n(c, 0)).canceled ? 1 : 0;
  lib.os_workgroup_max_parallel_threads = (p, c) => { of(p, n(c, 0)); return ctx.device?.cpuCount ?? 4; };
  lib.os_workgroup_set_working_arena = (p, c) => { const g = of(p, n(c, 0)); if (g.arena) return EALREADY; g.arena = n(c, 1); g.maxWorkers = u32(c, 2); g.destructor = n(c, 3); return 0; };
  lib.os_workgroup_get_working_arena = (p, c) => { const g = of(p, n(c, 0)); if (n(c, 1)) p.memory.writeU32(n(c, 1), 0); return g.arena; };
  // interval start / update / finish: the deadlines go to the scheduler on a device; the lab records nothing but the call's validity
  lib.os_workgroup_interval_start = (p, c) => { const g = of(p, n(c, 0)); if (g.canceled) return EINVAL; g.started = true; tolerate(p, 'workgroups'); return 0; };
  lib.os_workgroup_interval_update = (p, c) => { const g = of(p, n(c, 0)); return g.started ? 0 : EINVAL; };
  lib.os_workgroup_interval_finish = (p, c) => { const g = of(p, n(c, 0)); if (!g.started) return EINVAL; g.started = false; return 0; };
  lib.os_workgroup_attr_set_flags = lib.os_workgroup_attr_set_interval_type = lib.os_workgroup_attr_set_telemetry_flavor = () => 0;
}
