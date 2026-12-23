// libmalloc's zone API over the lab's one heap (tests/src/malloc-zones.c against macOS). A zone is a real malloc_zone_t in guest memory, laid out as
// <malloc/malloc.h> declares it (version 10, as macOS's default zone reports: entries up to claimed_address), with a real malloc_introspection_t, because
// libraries read those structs and call through their function pointers. Every entry works:
//   size, malloc, calloc, valloc, free, realloc, destroy, batch_malloc, batch_free, memalign, free_definite_size, pressure_relief, claimed_address;
//   introspect: good_size, check, log, force_lock / force_unlock, statistics, zone_locked, reinit_lock (and the discharge-checking hooks, which do nothing
//   because nothing discharges); the enumerator, print, print_task and task_statistics stop the run by name (they walk another process's heap through a
//   reader, or print the heap's internals, which the lab's heap has not got).
// Blocks of a created zone are its own: the default zone's size() of one is 0, malloc_zone_from_ptr finds the zone, and malloc_destroy_zone frees them.
// malloc_get_all_zones lists the zones that hold memory (the heap's own zone and the created ones), not the default-zone wrapper, as macOS does.
import { APKError } from '../engine/apk-error.js';
import { n, u32 } from './libc.js';

const VERSION = 10, ZONE_BYTES = 200, INTROSPECT_BYTES = 8 * 16 + 8;
const ZONE = { reserved1: 0, reserved2: 8, size: 16, malloc: 24, calloc: 32, valloc: 40, free: 48, realloc: 56, destroy: 64, zone_name: 72, batch_malloc: 80, batch_free: 88, introspect: 96, version: 104, memalign: 112, free_definite_size: 120, pressure_relief: 128, claimed_address: 136 };
const INTROSPECT = ['enumerator', 'good_size', 'check', 'print', 'log', 'force_lock', 'force_unlock', 'statistics', 'zone_locked', 'enable_discharge_checking', 'disable_discharge_checking', 'discharge', 'enumerate_discharged_pointers', 'reinit_lock', 'print_task', 'task_statistics'];

export function addMallocZones(lib, data, ctx) {
  // realloc as libc.js's: the same block when it is large enough, else a new one with the old bytes
  const realloc = (p, ptr, size) => { if (!ptr) return p.malloc(size); if (!size) { p.free(ptr); return p.malloc(0); } const old = p.usableSize(ptr); if (size <= old) return ptr; const at = p.malloc(size); p.memory.move(at, ptr, old); p.free(ptr); return at; };
  const owner = new Map();     // block -> created zone that allocated it (blocks of the default zone are not listed)
  const created = new Set();   // created zones, alive
  let registered = null;       // malloc_get_all_zones' list: the heap zone, then created and registered zones
  const goodSize = size => Math.max(16, Math.ceil(size / 16) * 16);
  const isOwn = (zone, ptr) => (owner.get(ptr) ?? ctx.mallocHeapZone) === (created.has(zone) ? zone : ctx.mallocHeapZone);
  const alloc = (p, zone, size, align = 16, clear = false) => { const a = p.malloc(size, align); if (clear && size) p.memory.fill(a, 0, size); if (created.has(zone)) { owner.set(a, zone); p.memory.writeU32(a - 4, 1); } return a; };
  const release = (p, ptr) => { if (!ptr) return; owner.delete(ptr); p.free(ptr); };
  const sizeIn = (p, zone, ptr) => p.usableSize(ptr) && isOwn(zone, ptr) ? p.usableSize(ptr) : 0;
  const reallocIn = (p, zone, ptr, size) => { const was = owner.get(ptr); const r = realloc(p, ptr, size); if (r !== ptr) owner.delete(ptr); if (r && (created.has(zone) || was)) { owner.set(r, was ?? zone); p.memory.writeU32(r - 4, 1); } return r; };
  const fns = {
    size: (p, c) => sizeIn(p, n(c, 0), n(c, 1)),
    malloc: (p, c) => alloc(p, n(c, 0), n(c, 1)),
    calloc: (p, c) => alloc(p, n(c, 0), n(c, 1) * n(c, 2), 16, true),
    valloc: (p, c) => alloc(p, n(c, 0), n(c, 1), 0x4000),
    free: (p, c) => release(p, n(c, 1)),
    realloc: (p, c) => reallocIn(p, n(c, 0), n(c, 1), n(c, 2)),
    destroy: (p, c) => destroy(p, n(c, 0)),
    batch_malloc: (p, c) => { const zone = n(c, 0), size = n(c, 1), out = n(c, 2), count = u32(c, 3); for (let i = 0; i < count; i++) p.memory.writePtr(out + 8 * i, alloc(p, zone, size)); return count; },
    batch_free: (p, c) => { const list = n(c, 1), count = u32(c, 2); for (let i = 0; i < count; i++) release(p, p.memory.readPtr(list + 8 * i)); },
    memalign: (p, c) => alloc(p, n(c, 0), n(c, 2), Math.max(16, n(c, 1))),
    free_definite_size: (p, c) => release(p, n(c, 1)),
    pressure_relief: () => 0,   // the heap keeps no caches it could give back
    claimed_address: (p, c) => sizeIn(p, n(c, 0), n(c, 1)) ? 1 : 0,
  };
  const intro = {
    enumerator: (p, c) => { throw new APKError(`malloc introspection: the enumerator (walking a zone's blocks through a memory reader) is not provided by the lab's heap (called from ${p.describe(Number(c.x[30]) - 4)})`, { kind: 'libsystem-malloc' }); },
    good_size: (p, c) => goodSize(n(c, 1)),
    check: () => 1,
    print: (p, c) => { throw new APKError(`malloc introspection: print (the zone's internal state) is not provided by the lab's heap (called from ${p.describe(Number(c.x[30]) - 4)})`, { kind: 'libsystem-malloc' }); },
    log: () => {}, force_lock: () => {}, force_unlock: () => {}, reinit_lock: () => {},   // the heap's operations are each atomic on the engine: there is no lock to hold
    statistics: (p, c) => { const at = n(c, 1), h = p.heap ?? { live: 0, blocks: 0 }; p.memory.writeU32(at, h.blocks ?? 0); p.memory.write64(at + 8, BigInt(h.live)); p.memory.write64(at + 16, BigInt(h.peak ?? h.live)); p.memory.write64(at + 24, BigInt(h.live)); },   // blocks_in_use, size_in_use, max_size_in_use, size_allocated
    zone_locked: () => 0,
    enable_discharge_checking: () => 0, disable_discharge_checking: () => {}, discharge: () => {},
  };
  const table = p => {
    if (ctx.mallocIntrospect) return ctx.mallocIntrospect;
    const t = p.malloc(INTROSPECT_BYTES); p.memory.fill(t, 0, INTROSPECT_BYTES);
    INTROSPECT.forEach((name, i) => { if (intro[name]) p.memory.writePtr(t + 8 * i, p.hostEntry(`malloc_introspection.${name}`, intro[name])); });
    return (ctx.mallocIntrospect = t);   // zone_type (after the 16 entries) 0: unknown/undefined
  };
  const makeZone = (p, name) => {
    const z = p.malloc(ZONE_BYTES), mem = p.memory; mem.fill(z, 0, ZONE_BYTES);
    for (const [k, fn] of Object.entries(fns)) mem.writePtr(z + ZONE[k], p.hostEntry(`malloc_zone.${k}`, fn));
    if (name) mem.writePtr(z + ZONE.zone_name, p.allocString(name));
    mem.writePtr(z + ZONE.introspect, table(p)); mem.writeU32(z + ZONE.version, VERSION);
    return z;
  };
  const zones = p => {
    if (!ctx.mallocDefaultZone) {
      ctx.mallocHeapZone = makeZone(p, 'DefaultMallocZone'); ctx.mallocDefaultZone = makeZone(p, 'DefaultMallocZone'); registered = [ctx.mallocHeapZone];
      if (p.memory.hostFast) { p.memory.hostFast.defaultZone = ctx.mallocDefaultZone; p.memory.hostFast.heapZone = ctx.mallocHeapZone; }
      p.memory.tier?.setDefaultZone?.(ctx.mallocDefaultZone, ctx.mallocHeapZone);
    }
    return ctx.mallocDefaultZone;
  };
  const zoneArg = (p, z) => { zones(p); return z === ctx.mallocDefaultZone ? ctx.mallocHeapZone : z; };
  const destroy = (p, zone) => {
    if (!created.has(zone)) throw new APKError(`malloc_destroy_zone of a zone malloc_create_zone did not make (0x${zone.toString(16)}): the default zone cannot be destroyed`, { kind: 'libsystem-malloc' });
    for (const [ptr, z] of [...owner]) if (z === zone) release(p, ptr);
    created.delete(zone); registered = registered.filter(x => x !== zone);
  };
  lib.malloc_default_zone = p => zones(p);
  lib.malloc_create_zone = p => { zones(p); const z = makeZone(p, null); created.add(z); registered.push(z); return z; };
  lib.malloc_destroy_zone = (p, c) => destroy(p, n(c, 0));
  lib.malloc_zone_from_ptr = (p, c) => { const ptr = n(c, 0); zones(p); if (!p.usableSize(ptr)) return 0; return owner.get(ptr) ?? ctx.mallocDefaultZone; };
  lib.malloc_zone_malloc = (p, c) => alloc(p, zoneArg(p, n(c, 0)), n(c, 1));
  lib.malloc_zone_calloc = (p, c) => alloc(p, zoneArg(p, n(c, 0)), n(c, 1) * n(c, 2), 16, true);
  lib.malloc_zone_valloc = (p, c) => alloc(p, zoneArg(p, n(c, 0)), n(c, 1), 0x4000);
  lib.malloc_zone_memalign = (p, c) => alloc(p, zoneArg(p, n(c, 0)), n(c, 2), Math.max(16, n(c, 1)));
  lib.malloc_zone_realloc = (p, c) => reallocIn(p, zoneArg(p, n(c, 0)), n(c, 1), n(c, 2));
  lib.malloc_zone_free = (p, c) => release(p, n(c, 1));
  lib.malloc_zone_malloc_with_options = (p, c) => { const align = n(c, 1), size = n(c, 2), opts = Number(c.x[3] & 0xffffffffn); return alloc(p, zoneArg(p, n(c, 0)), size, Math.max(16, align || 16), (opts & 1) !== 0); };   // MALLOC_ZONE_MALLOC_OPTION_CLEAR 1
  lib.malloc_zone_batch_malloc = (p, c) => { c.x[0] = BigInt(zoneArg(p, n(c, 0))); return fns.batch_malloc(p, c); };
  lib.malloc_zone_batch_free = (p, c) => fns.batch_free(p, c);
  lib.malloc_zone_pressure_relief = () => 0;
  lib.malloc_zone_check = () => 1;
  lib.malloc_zone_log = () => {};
  lib.malloc_zone_statistics = (p, c) => intro.statistics(p, c);
  lib.malloc_zone_claimed_address = (p, c) => sizeIn(p, zoneArg(p, n(c, 0)), n(c, 1)) ? 1 : 0;
  lib.malloc_set_zone_name = (p, c) => { const z = n(c, 0), name = n(c, 1); p.memory.writePtr(z + ZONE.zone_name, name ? p.allocString(p.readString(name)) : 0); };
  lib.malloc_get_zone_name = (p, c) => p.memory.readPtr(n(c, 0) + ZONE.zone_name);
  lib.malloc_zone_register = (p, c) => { zones(p); const z = n(c, 0); if (!registered.includes(z)) registered.push(z); };
  lib.malloc_zone_unregister = (p, c) => { zones(p); registered = registered.filter(x => x !== n(c, 0)); };
  // malloc_get_all_zones(task, reader, &addresses, &count): this task only (reader NULL, or a reader of our own memory), into a buffer the caller does not free
  lib.malloc_get_all_zones = (p, c) => {
    zones(p); const list = registered, buf = ctx.mallocZoneList && ctx.mallocZoneListCap >= list.length ? ctx.mallocZoneList : (ctx.mallocZoneListCap = Math.max(16, list.length * 2), ctx.mallocZoneList = p.malloc(8 * ctx.mallocZoneListCap));
    list.forEach((z, i) => p.memory.writePtr(buf + 8 * i, z)); if (n(c, 2)) p.memory.writePtr(n(c, 2), buf); if (n(c, 3)) p.memory.writeU32(n(c, 3), list.length); return 0;
  };
  lib.malloc_good_size = (p, c) => goodSize(n(c, 0));
}
