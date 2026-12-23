// PROPOSAL for the macho front (../macho/libsystem): libSystem functions our images call that the lab's libSystem
// does not have yet. Same interface as ../macho/libsystem/*.js (`lib.NAME = (process, cpu) => result`, NAME without the
// leading underscore). Each is installed only where libSystem lacks it: the macho owner moved the earlier set
// (malloc zones, malloc_type_*, pthread_main_thread_np, pthread_cond_signal_thread_np, pthread_getugid_np, pthread_atfork,
// OSAtomic*Barrier, OSSpinLock*, uuid_*, CC_SHA1_*) into ../macho/libsystem/extra.js; those copies were deleted here.
// Not provided on purpose (they stay unresolved and stop by name): the BSD sockets and getifaddrs of the attribute graph's
// debug server, backtrace_image_offsets.
import { n } from '../libsystem/libc.js';

// _availability_version_check (the device's answer to #available) moved into ../macho/libsystem (device.js, one device identity,
// ../macho/DEVICE-IDENTITY.md); this front's copy was deleted.

export function installLibSystemAdditions(libSystem, ctx, process) {
  const { lib } = libSystem;
  const add = (name, fn) => { if (typeof lib[name] !== 'function') lib[name] = fn; };
  // kdebug tracing is never enabled in the lab (no kernel trace buffer).
  add('kdebug_is_enabled', () => 0);
  // libkern OSAtomic variants without the Barrier suffix (CoreFoundation, Compute). The lab's green threads switch only
  // at points the scheduler picks, never inside a lab function, so a read-modify-write here is atomic.
  const m = () => process.memory;
  const rd32 = a => m().readU32(a) | 0, wr32 = (a, v) => m().writeU32(a, v >>> 0);
  add('OSAtomicAdd64', (p, c) => { const a = n(c, 1), v = BigInt.asIntN(64, m().read64(a) + BigInt.asIntN(64, c.x[0])); m().write64(a, BigInt.asUintN(64, v)); return BigInt.asUintN(64, v); });
  add('OSAtomicIncrement32', (p, c) => { const a = n(c, 0), v = (rd32(a) + 1) | 0; wr32(a, v); return v >>> 0; });
  add('OSAtomicDecrement32', (p, c) => { const a = n(c, 0), v = (rd32(a) - 1) | 0; wr32(a, v); return v >>> 0; });
  add('OSAtomicCompareAndSwap32Barrier', (p, c) => { const a = n(c, 2); if (rd32(a) !== (Number(c.x[0] & 0xffffffffn) | 0)) return 0; wr32(a, Number(c.x[1] & 0xffffffffn)); return 1; });
  add('OSAtomicCompareAndSwapPtrBarrier', (p, c) => { const a = n(c, 2); if (m().read64(a) !== c.x[0]) return 0; m().write64(a, c.x[1]); return 1; });
  // opendir/readdir/closedir and path normalization: in ../macho/libsystem (this front's copy and wrapper were deleted).
  add('flsl', (p, c) => { const v = BigInt.asUintN(64, c.x[0]); return v === 0n ? 0 : v.toString(2).length; });
}

export const LIBSYSTEM_ADDITIONS = ['kdebug_is_enabled', 'OSAtomicAdd64', 'OSAtomicIncrement32', 'OSAtomicDecrement32',
  'OSAtomicCompareAndSwap32Barrier', 'OSAtomicCompareAndSwapPtrBarrier', 'flsl'];
