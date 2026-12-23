// libc's string hash tables (hash_create, hash_search, hash_destroy, hash_traverse, hash_purge, hash_stats; Apple Libc stdlib/FreeBSD/strhash.c by
// Terry Jones and Jordan Hubbard, permission notice and pin in libsystem/ORIGIN-strhash.md), written here in JavaScript over the same structures in the
// process's memory, as the header declares them: hash_table { int size; hash_node **buckets; } and hash_node { char *key; void *data; hash_node *next; },
// so a program that walks the buckets itself sees what Apple's code builds (the same hash, insertion at the front of a bucket, key copies, the same
// frees and callback order). Checked against macOS (tests/src/strhash.c). And atexit_b (libc's atexit for a block: the block is copied and runs at
// exit with the atexit functions, last registered first).
import { n, s32 } from './libc.js';

const HASH_SZ = 97, NODE = 24;

export function addStrHash(lib, data, ctx) {
  const mem = p => p.memory;
  const hash = (size, key) => { let h = 0; for (const b of key) h = ((h << 1) ^ (h ^ b)) >>> 0; return h % (size >>> 0); };
  const keyBytes = (p, at) => p.memory.cString(at).slice();
  const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
  lib.hash_create = (p, c) => {
    let size = s32(c, 0); const t = p.malloc(16);
    if (size < 0) return 0;   // (strhash.c returns NULL after its malloc, as here)
    if (size === 0) size = HASH_SZ;
    const buckets = p.malloc(size * 8); p.memory.fill(buckets, 0, size * 8);
    p.memory.writeU32(t, size); p.memory.writeU32(t + 4, 0); p.memory.writePtr(t + 8, buckets); return t;
  };
  const tableOf = (p, t) => ({ size: p.memory.readU32(t) | 0, buckets: p.memory.readPtr(t + 8) });
  lib.hash_search = (p, c) => {
    const t = n(c, 0), keyPtr = n(c, 1), datum = n(c, 2), replace = n(c, 3), m = mem(p), { size, buckets } = tableOf(p, t), key = keyBytes(p, keyPtr), slot = buckets + 8 * hash(size, key);
    for (let node = m.readPtr(slot); node; node = m.readPtr(node + 16)) {
      if (!same(keyBytes(p, m.readPtr(node)), key)) continue;
      if (!replace) return m.readPtr(node + 8);
      p.call(replace, [m.readPtr(node + 8)]); m.writePtr(node + 8, datum); return 0;
    }
    if (!datum) return 0;
    const node = p.malloc(NODE), k = p.malloc(key.length + 1); m.copyIn(k, key); m.setByte(k + key.length, 0);
    m.writePtr(node, k); m.writePtr(node + 8, datum); m.writePtr(node + 16, m.readPtr(slot)); m.writePtr(slot, node); return node;
  };
  lib.hash_destroy = (p, c) => {
    const t = n(c, 0), key = keyBytes(p, n(c, 1)), nuke = n(c, 2), m = mem(p), { size, buckets } = tableOf(p, t), slot = buckets + 8 * hash(size, key);
    let found = m.readPtr(slot), toFree = 0; if (!found) return;
    if (same(keyBytes(p, m.readPtr(found)), key)) { m.writePtr(slot, m.readPtr(found + 16)); toFree = found; }
    else {
      for (; m.readPtr(found + 16); found = m.readPtr(found + 16)) { const nx = m.readPtr(found + 16); if (same(keyBytes(p, m.readPtr(nx)), key)) { toFree = nx; m.writePtr(found + 16, m.readPtr(nx + 16)); break; } }
      if (!toFree) return;
    }
    if (nuke) p.call(nuke, [m.readPtr(toFree), m.readPtr(toFree + 8)]);
    p.free(toFree);   // the key copy is not freed, as in strhash.c
  };
  lib.hash_traverse = (p, c) => {
    const t = n(c, 0), fn = n(c, 1), arg = n(c, 2), m = mem(p), { size, buckets } = tableOf(p, t); if (!fn) return;
    for (let i = 0; i < size; i++) for (let node = m.readPtr(buckets + 8 * i); node; node = m.readPtr(node + 16)) if (Number(BigInt.asIntN(32, BigInt(p.call(fn, [m.readPtr(node), m.readPtr(node + 8), arg])))) === 0) return;
  };
  lib.hash_purge = (p, c) => {
    const t = n(c, 0), fn = n(c, 1), m = mem(p), { size, buckets } = tableOf(p, t);
    for (let i = 0; i < size; i++) {
      let node = m.readPtr(buckets + 8 * i); if (!node) continue;
      while (node) { const next = m.readPtr(node + 16); if (fn) p.call(fn, [m.readPtr(node), m.readPtr(node + 8)]); p.free(node); node = next; }
      m.writePtr(buckets + 8 * i, 0);
    }
  };
  // hash_stats(table, verbose): the table's statistics on standard output, in strhash.c's words and number formats
  lib.hash_stats = (p, c) => {
    const t = n(c, 0), verbose = s32(c, 1), m = mem(p), { size, buckets } = tableOf(p, t); let out = '', total = 0, nonEmpty = 0, maxCount = 0, maxRepeats = 0;
    for (let i = 0; i < size; i++) {
      let count = 0;
      for (let node = m.readPtr(buckets + 8 * i); node; node = m.readPtr(node + 16)) { if (!count && verbose) out += `bucket ${String(i).padStart(2)}: `; if (!count) nonEmpty++; if (verbose) out += ` ${new TextDecoder().decode(keyBytes(p, m.readPtr(node)))}`; count++; }
      total += count; if (count > maxCount) { maxCount = count; maxRepeats = 1; } else if (count === maxCount) maxRepeats++;
      if (count && verbose) out += ` (${count})\n`;
    }
    out += `\n${total} element${total === 1 ? '' : 's'} in storage.\n`;
    if (total) out += `${nonEmpty} of ${size} (${(100 * nonEmpty / size).toFixed(2)}%) buckets are in use\nthe maximum number of elements in a bucket is ${maxCount} (${maxRepeats} times)\naverage per bucket is ${(total / nonEmpty).toFixed(6)}\noptimal would be ${(total / Math.min(size, total)).toFixed(6)}\n`;
    const b = new TextEncoder().encode(out), at = p.malloc(b.length); p.memory.copyIn(at, b); lib.write(p, { x: [1n, BigInt(at), BigInt(b.length), 0n, 0n, 0n, 0n, 0n] }); p.free(at);
  };
  // atexit_b(block): run at exit() among the atexit functions (a copy of the block, called with itself as its first argument)
  // (copied by the _Block_copy libSystem re-exports: libclosure's, from the system image, as dispatch copies its blocks)
  lib.atexit_b = (p, c) => {
    const blockCopy = p.dyld.lookupIn({ hle: p.dyld.hle.get('/usr/lib/libSystem.B.dylib') }, '__Block_copy'), copy = Number(p.call(blockCopy, [n(c, 0)]));
    ctx.atexit.push({ fn: p.memory.readPtr(copy + 16), args: [copy] }); return 0;
  };
}
