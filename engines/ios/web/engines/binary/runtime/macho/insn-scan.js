// The instructions of the app's own images that the engine does not execute, found before the app runs: every word of the code sections (pure-instruction
// sections: __text, __stubs, ...) of each image in the app's bundle is decoded by the interpreter itself (engine/cpu.js execute) on a throw-away CPU whose
// memory and host entries refuse every access. A word the interpreter refuses by name (Arm64Unsupported) is listed with the reason the run would stop with;
// any other outcome (a load that would read memory, a branch, a system call, BRK) means the interpreter decodes it, so it is not listed. No app code runs.
//   - The result of a word does not depend on its address (the decoder looks only at the bits), so each distinct word is decoded once (a large app repeats most).
//   - Data the compiler placed inside a code section (LC_DATA_IN_CODE ranges, a literal pool, padding) decodes as whatever it happens to be: such words are
//     skipped where the image says so, and the 0 word (UDF #0, the usual padding) is counted apart; the rest are named "may be data" only when they decode as
//     unallocated.
import { Arm64Cpu, Arm64Unsupported } from '../engine/cpu.js';

const PURE_INSTRUCTIONS = 0x80000000, SOME_INSTRUCTIONS = 0x400;   // section attributes (S_ATTR_PURE_INSTRUCTIONS, S_ATTR_SOME_INSTRUCTIONS)
const REFUSED = Symbol('scan: access refused');
const MAX_CLASSES = 40;   // encoding classes listed per reason
/**
 * A refused word that is most likely data the compiler or assembler left in the code, not an instruction: unallocated or reserved (a literal pool, padding), a
 * small signed 32-bit integer (|v| < 2^16: the 0xffffxxxx / 0x0000xxxx offsets of a jump table) or four printable ASCII bytes (an embedded string).
 */
function looksLikeData(word, reason) {
  if (/unallocated or reserved/.test(reason)) return true;
  if (Math.abs(word | 0) < 0x10000) return true;
  for (let i = 0; i < 4; i++) { const b = (word >>> (i * 8)) & 255; if (b < 0x20 || b > 0x7e) return false; }
  return true;
}
/**
 * The encoding class of a word: the word with the register and immediate fields masked out, so the refused instruction families can be told apart.
 * Advanced SIMD / floating point and data processing (register): bits 31-21 and 15-10 (0xffe0fc00); data processing (immediate): bits 31-23; branches and
 * system: bits 31-21; loads and stores: bits 31-21 and 11-10.
 */
function classKey(word) {
  const op0 = (word >>> 25) & 15;
  if ((op0 & 0b0111) === 0b0111 || (op0 & 0b0111) === 0b0101) return (word & 0xffe0fc00) >>> 0;
  if ((op0 & 0b1110) === 0b1000) return (word & 0xff800000) >>> 0;
  if ((op0 & 0b1110) === 0b1010) return (word & 0xffe00000) >>> 0;
  if ((op0 & 0b0101) === 0b0100) return (word & 0xffe00c00) >>> 0;
  return (word & 0xffe00000) >>> 0;
}
const LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;   // the words are read through a Uint32Array when the host is little-endian (and the bytes aligned)

/** A CPU that can decode any word and touch nothing: memory, host calls and the translation tier refuse. */
function scanCpu() {
  const refuse = () => { throw REFUSED; };   // one function for every access (a closure per access costs more than the refusal)
  const memory = new Proxy({}, { get(_, key) { if (key === 'fpPrecise' || key === 'translationTier' || key === 'then') return undefined; return refuse; } });
  const cpu = new Arm64Cpu(memory, { host: () => { throw REFUSED; }, translate: false });
  return cpu;
}
/** What the interpreter does with `word`: null when it decodes it, or the reason it refuses it ("a load/store encoding (memory tagging)"). */
function verdictOf(cpu, word) {
  cpu.x.fill(0n); cpu.pc = 0x100004000; cpu.lastIndirect = undefined;
  try { cpu.execute(word >>> 0, 0x100004000); return null; }
  catch (e) {
    if (e === REFUSED || !(e instanceof Arm64Unsupported)) return null;   // decoded: it reached memory, the host, or a stop of its own (BRK, a fault)
    const m = /^ARM64 interpreter: (.*) \(instruction 0x[0-9a-f]+ at [^)]*\) is not implemented/.exec(e.message);
    return m ? m[1] : e.message.replace(/ \(instruction .*$/, '');
  }
}
/** The data-in-code ranges of an image (LC_DATA_IN_CODE, parsed by macho.js), in the image's mapped addresses: [{ start, end }] sorted. */
function dataInCode(image) {
  const m = image.m, text = m.segments.find((s) => s.name === '__TEXT'); if (!m.dataInCode?.length || !text) return [];
  return m.dataInCode.map((d) => { const start = text.vmaddr + (d.fileoff - text.fileoff) + image.slide; return { start, end: start + d.length }; }).sort((a, b) => a.start - b.start);
}

/**
 * The verdicts seen so far, by word: an open-addressing hash table in typed arrays (no boxed keys or values, no Map), plus a small direct-mapped front
 * cache for the words a binary repeats most (stack frame setup, RET, ...). Value codes: 1 decoded (verdict null), 2+ the reason (reasons[code - 2]).
 * The word 0 is never stored (the scan counts it apart), so key 0 marks an empty slot.
 */
class VerdictCache {
  constructor() {
    this.bits = 20; this.keys = new Uint32Array(1 << this.bits); this.vals = new Uint16Array(1 << this.bits); this.size = 0; this.reasons = []; this.reasonCode = new Map();
    this.fastKeys = new Uint32Array(1 << 14); this.fastVals = new Uint16Array(1 << 14);
  }
  /** The code of `word`; a word not stored yet is decoded by `decode` (its verdict: null or the reason) and stored. */
  code(word, decode) {
    let keys = this.keys, mask = keys.length - 1, h = Math.imul(word, 0x9e3779b1) >>> (32 - this.bits);
    for (;;) { const k = keys[h]; if (k === word) return this.vals[h]; if (k === 0) break; h = (h + 1) & mask; }
    const verdict = decode(word); let code = 1;
    if (verdict !== null) { code = this.reasonCode.get(verdict); if (code === undefined) { code = this.reasons.push(verdict) + 1; this.reasonCode.set(verdict, code); } }
    if ((this.size + 1) * 2 > keys.length) { this.grow(); keys = this.keys; mask = keys.length - 1; h = Math.imul(word, 0x9e3779b1) >>> (32 - this.bits); while (keys[h] !== 0) h = (h + 1) & mask; }
    keys[h] = word; this.vals[h] = code; this.size++;
    return code;
  }
  grow() {
    const ok = this.keys, ov = this.vals; this.bits++; this.keys = new Uint32Array(1 << this.bits); this.vals = new Uint16Array(1 << this.bits);
    const mask = this.keys.length - 1;
    for (let i = 0; i < ok.length; i++) { const w = ok[i]; if (w === 0) continue; let h = Math.imul(w, 0x9e3779b1) >>> (32 - this.bits); while (this.keys[h] !== 0) h = (h + 1) & mask; this.keys[h] = w; this.vals[h] = ov[i]; }
  }
}

/**
 * Scans the code sections of `images` (dyld images) in `process`'s memory. Returns { images: [{ image, words, distinct, unsupported: [{ reason, count,
 * words: [hex...], first: [describe...] }], zeroWords, dataSkipped }], total, distinct, ms }. `limit` bounds the locations kept per reason.
 */
export function scanInstructions(process, images, { limit = 3 } = {}) {
  const t0 = performance.now(), scan = createScan(process, { limit });
  for (const image of images) scan.add(image);
  return { ...scan.finish(images), ms: Math.round(performance.now() - t0) };
}

/**
 * The same scan one image at a time (an embedder scans each image as the loader maps it, then asks for the result of the final list): add(image) scans one image,
 * finish(images) returns what scanInstructions(process, images) returns for that list (an image of it not added yet is scanned then). An image's findings do not
 * depend on the other images nor on the order (the decoder looks only at a word's bits); `distinct` counts the words of every image added, so finish refuses a list
 * that leaves out an added image (it throws: the caller scans the list again). `ms` is the time spent in add and finish.
 */
export function createScan(process, { limit = 3 } = {}) {
  const cpu = scanCpu(), cache = new VerdictCache(), results = new Map();
  const fastKeys = cache.fastKeys, fastVals = cache.fastVals, FAST = fastKeys.length - 1;
  let spent = 0;
  const scanImage = (image) => {
    const reasons = new Map(), skip = dataInCode(image); let words = 0, zeroWords = 0, dataSkipped = 0;
    const note = (word, at, v) => {   // a word the engine refuses: counted by reason (insertion order = first occurrence in word order, as the report sorts by count)
      const data = looksLikeData(word, v), key = data ? `data:${v}` : v;   // a refused word that is most likely data in the code is counted apart, with its reason kept
      const r = reasons.get(key) ?? reasons.set(key, { reason: v, count: 0, words: [], first: [], mayBeData: data, byClass: new Map() }).get(key);
      r.count++; const hex = `0x${word.toString(16).padStart(8, '0')}`; if (r.words.length < 6 && !r.words.includes(hex)) r.words.push(hex);
      if (r.first.length < limit) r.first.push(process.describe(at));
      const ck = classKey(word); let c = r.byClass.get(ck);
      if (c === undefined) r.byClass.set(ck, c = { key: `0x${ck.toString(16).padStart(8, '0')}`, count: 0, example: hex, first: process.describe(at) });
      c.count++;
    };
    const decode = (word) => verdictOf(cpu, word);
    const slow = (word) => {   // the code of a word the front cache does not hold (any word but 0): the table, then the interpreter
      const code = cache.code(word, decode);
      fastKeys[(Math.imul(word, 0x9e3779b1) >>> 18) & FAST] = word; fastVals[(Math.imul(word, 0x9e3779b1) >>> 18) & FAST] = code;
      return code;
    };
    const sections = image.m.sections.filter((s) => (s.flags & (PURE_INSTRUCTIONS | SOME_INSTRUCTIONS)) && s.size > 0);
    for (const s of sections) {
      const start = s.addr + image.slide, end = start + s.size;
      let bytes; try { bytes = process.memory.bytes(start, s.size); } catch { continue; }
      const n = bytes.length >>> 2;
      const w32 = LITTLE_ENDIAN && (bytes.byteOffset & 3) === 0 ? new Uint32Array(bytes.buffer, bytes.byteOffset, n) : null, view = w32 === null ? new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength) : null;
      const hit = skip.some((d) => d.start < end && d.end > start);
      if (!hit && w32 !== null) {   // no data in code here: every word counts (the hot loop)
        words += n;
        for (let i = 0; i < n; i++) {
          const word = w32[i];
          if (word === 0) { zeroWords++; continue; }
          const slot = (Math.imul(word, 0x9e3779b1) >>> 18) & FAST;
          const code = fastKeys[slot] === word ? fastVals[slot] : slow(word);
          if (code !== 1) note(word, start + i * 4, cache.reasons[code - 2]);
        }
        continue;
      }
      let k = 0;
      for (let i = 0; i < n; i++) {
        const at = start + i * 4;
        while (k < skip.length && skip[k].end <= at) k++;
        if (k < skip.length && skip[k].start <= at) { dataSkipped++; continue; }
        const word = view !== null ? view.getUint32(i * 4, true) : w32[i]; words++;
        if (word === 0) { zeroWords++; continue; }
        const slot = (Math.imul(word, 0x9e3779b1) >>> 18) & FAST;
        const code = fastKeys[slot] === word ? fastVals[slot] : slow(word);
        if (code !== 1) note(word, at, cache.reasons[code - 2]);
      }
    }
    const unsupported = [...reasons.values()].map(({ byClass, ...r }) => {
      const all = [...byClass.values()].sort((a, b) => b.count - a.count);
      return { ...r, classes: all.slice(0, MAX_CLASSES), moreClasses: Math.max(0, all.length - MAX_CLASSES) };
    }).sort((a, b) => b.count - a.count);
    return { image: image.shortName, words, unsupported, zeroWords, dataSkipped };
  };
  const add = (image) => { if (results.has(image)) return; const t = performance.now(); results.set(image, scanImage(image)); spent += performance.now() - t; };
  return {
    add,
    has: (image) => results.has(image),
    finish(images) {
      const want = new Set(images);
      for (const image of results.keys()) if (!want.has(image)) throw new Error(`the scan holds ${image.shortName}, which the list leaves out`);
      for (const image of images) if (!results.has(image)) { const t1 = performance.now(); results.set(image, scanImage(image)); spent += performance.now() - t1; }
      const out = images.map((image) => results.get(image));
      return { images: out, total: out.reduce((a, i) => a + i.words, 0), distinct: cache.size, ms: Math.round(spent), found: out.reduce((a, i) => a + i.unsupported.reduce((b, r) => b + r.count, 0), 0) };
    },
  };
}

/** The scan as text lines (the command line and the page's diagnostics summary print these). */
export function formatInstructionScan(scan) {
  const real = (img) => img.unsupported.filter((r) => !r.mayBeData), L = [];
  const count = scan.images.reduce((a, i) => a + real(i).reduce((b, r) => b + r.count, 0), 0);
  L.push(`instructions the engine does not execute (found before the run by decoding every word of the app's code sections, ${scan.total} words, ${scan.distinct} distinct, ${scan.ms} ms): ${count}${count ? '' : ' (none)'}`);
  for (const img of scan.images) {
    const list = real(img), data = img.unsupported.filter((r) => r.mayBeData);
    if (!list.length && !data.length) continue;
    L.push(`  ${img.image}: ${list.reduce((a, r) => a + r.count, 0)}${data.length ? `; ${data.reduce((a, r) => a + r.count, 0)} words that may be data in the code (unallocated, small integers, ASCII)` : ''}`);
    for (const r of list) {
      L.push(`    ${r.reason}: ${r.count} (${r.words.join(' ')}) first at ${r.first.join(', ')}`);
      for (const c of r.classes ?? []) L.push(`      class ${c.key}: ${c.count}, e.g. ${c.example} at ${c.first}`);
      if (r.moreClasses) L.push(`      +${r.moreClasses} more classes`);
    }
  }
  return L;
}
