// The rest of libc's pseudo-random families, as Apple's Libc computes them (FreeBSD's rand.c, random.c and the 48-bit rand48 files), checked against macOS
// by tests/src/random-family.c:
// - rand_r: the same minimal standard generator (Park-Miller, Schrage's method) as rand (libc.js), on the caller's state; 0 is replaced by 123459876.
// - random / srandom / initstate / setstate: the additive feedback generator with its five state types. The state lives in guest memory, as on a device:
//   the caller's buffer for initstate, a 128-byte table for the default (type 3), the type word in its first 32 bits.
// - drand48 and the rest: the 48-bit linear congruential generator, a = 0x5DEECE66D, c = 0xB, until lcong48 changes them.
// srandomdev and sranddev seed from arc4random (nondeterministic on a device too); arc4random_stir and arc4random_addrandom do nothing, as in current libc.
import { n, s32, u32, setErrno, E } from './libc.js';

export function addRandomFamily(lib, data, ctx) {
  const next = x =>   // C's division of a signed value (truncating): good_rand takes an int32_t
    { if (x === 0) x = 123459876; const hi = Math.trunc(x / 127773), lo = x % 127773; x = 16807 * lo - 2836 * hi; if (x < 0) x += 0x7fffffff; return x; };   // do_rand / good_rand
  lib.rand_r = (p, c) => { const at = n(c, 0), x = next(p.memory.readU32(at)); p.memory.writeU32(at, x >>> 0); return x % 0x80000000; };

  // ---- random(3): state words in guest memory (uint32), type word at state[-1]
  const TYPES = [[0, 0], [7, 3], [15, 1], [31, 3], [63, 1]], MAX_TYPES = 5;   // [degree, separation] by type
  let R = null;   // { type, deg, sep, at (state[0]), f, r }
  const word = (p, i) => p.memory.readU32(R.at + 4 * i), setWord = (p, i, v) => p.memory.writeU32(R.at + 4 * i, v >>> 0);
  const def = p => { if (R) return; const buf = p.malloc(4 * 32); p.memory.fill(buf, 0, 4 * 32); R = { type: 3, deg: 31, sep: 3, at: buf + 4, f: 0, r: 0 }; seedState(p, 1); };   // as srandom(1), what the static table holds
  const step = p => {
    if (R.type === 0) { const x = next(word(p, 0) | 0) & 0x7fffffff; setWord(p, 0, x); return x; }
    const v = (word(p, R.f) + word(p, R.r)) >>> 0; setWord(p, R.f, v); const out = (v >>> 1) & 0x7fffffff;
    if (++R.f >= R.deg) { R.f = 0; ++R.r; } else if (++R.r >= R.deg) R.r = 0;
    return out;
  };
  const seedState = (p, x) => {
    setWord(p, 0, x); let lim = 50;   // NSHUFF: type 0 discards 50 values, the others 10 times their degree
    if (R.type !== 0) { for (let i = 1; i < R.deg; i++) setWord(p, i, next(word(p, i - 1) | 0)); R.f = R.sep; R.r = 0; lim = 10 * R.deg; }
    for (let i = 0; i < lim; i++) step(p);
  };
  const typeWord = () => R.type === 0 ? 0 : MAX_TYPES * R.r + R.type;
  const saveType = p => p.memory.writeU32(R.at - 4, typeWord());
  lib.random = p => { def(p); return step(p); };
  lib.srandom = (p, c) => { def(p); seedState(p, u32(c, 0)); };
  lib.srandomdev = p => { def(p); for (let i = 0; i < R.deg; i++) setWord(p, i, lib.arc4random(p)); R.f = R.sep; R.r = 0; };
  lib.initstate = (p, c) => {
    def(p); const seed = u32(c, 0), buf = n(c, 1), size = Number(n(c, 2));
    if (size < 8) { ctx.write?.(2, new TextEncoder().encode(`random: not enough state (${size} bytes); ignored.\n`)); return 0; }   // as Libc: a warning, NULL, errno untouched
    saveType(p); const old = R.at - 4, type = size < 32 ? 0 : size < 64 ? 1 : size < 128 ? 2 : size < 256 ? 3 : 4;
    R = { type, deg: TYPES[type][0], sep: TYPES[type][1], at: buf + 4, f: 0, r: 0 };
    seedState(p, seed); saveType(p); return old;
  };
  lib.setstate = (p, c) => {
    def(p); const arg = n(c, 0), w = p.memory.readU32(arg), type = w % MAX_TYPES, rear = Math.floor(w / MAX_TYPES);
    saveType(p); const old = R.at - 4;
    R = { type, deg: TYPES[type][0], sep: TYPES[type][1], at: arg + 4, f: 0, r: 0 };
    if (type !== 0) { R.r = rear; R.f = (rear + R.sep) % R.deg; }
    return old;
  };
  lib.sranddev = p => lib.srand(p, { x: [BigInt(lib.arc4random(p))] });
  lib.arc4random_stir = () => {}; lib.arc4random_addrandom = () => {};

  // ---- the 48-bit generators: X (48 bits), a, c as BigInt
  const M48 = (1n << 48n) - 1n, A0 = 0x5deece66dn, C0 = 0xbn; let X = 0x1234abcd330en, A = A0, C = C0;
  let seedBuf = 0;
  const step48 = x => (A * x + C) & M48;
  const read3 = (p, at) => BigInt(p.memory.uint16(at)) | BigInt(p.memory.uint16(at + 2)) << 16n | BigInt(p.memory.uint16(at + 4)) << 32n;
  const write3 = (p, at, v) => { p.memory.setUint16(at, Number(v & 0xffffn)); p.memory.setUint16(at + 2, Number((v >> 16n) & 0xffffn)); p.memory.setUint16(at + 4, Number((v >> 32n) & 0xffffn)); };
  const toDouble = x => Number(x) / 2 ** 48;   // exact: 48 bits fit a double
  const lr = x => Number(x >> 17n), mr = x => Number(BigInt.asIntN(32, x >> 16n));
  lib.drand48 = () => { X = step48(X); return { double: toDouble(X) }; };
  lib.lrand48 = () => { X = step48(X); return lr(X); };
  lib.mrand48 = () => { X = step48(X); return BigInt.asUintN(64, BigInt(mr(X))); };
  const own = (p, c, f) => { const at = n(c, 0), x = step48(read3(p, at)); write3(p, at, x); return f(x); };
  lib.erand48 = (p, c) => own(p, c, x => ({ double: toDouble(x) }));
  lib.nrand48 = (p, c) => own(p, c, lr);
  lib.jrand48 = (p, c) => own(p, c, x => BigInt.asUintN(64, BigInt(mr(x))));
  lib.srand48 = (p, c) => { X = (BigInt(u32(c, 0)) << 16n) | 0x330en; A = A0; C = C0; };
  lib.seed48 = (p, c) => { seedBuf ||= p.malloc(8); write3(p, seedBuf, X); X = read3(p, n(c, 0)); A = A0; C = C0; return seedBuf; };
  lib.lcong48 = (p, c) => { const at = n(c, 0); X = read3(p, at); A = read3(p, at + 6); C = BigInt(p.memory.uint16(at + 12)); };
}
