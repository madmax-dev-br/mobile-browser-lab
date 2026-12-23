// The precise floating-point mode's decoder (engine/fp-precise.js has the arithmetic): the floating-point instructions of the scalar and Advanced SIMD
// groups, read and written as register bits, their flags ORed into FPSR. Returns false for an encoding that does no floating-point arithmetic (moves,
// FABS / FNEG / FCSEL bit operations, the integer vector set), which the ordinary interpreter runs; a floating-point form not covered here reaches
// engine/neon.js, whose float lane access stops it by name while the mode is armed.
import * as P from './fp-precise.js';

const bit = (word, n) => (word >>> n) & 1, field = (word, lo, width) => (word >>> lo) & ((1 << width) - 1);
const ones = n => (1n << BigInt(n)) - 1n;
const { RN, RP, RM, RZ, TA, RO } = P.MODE;

function laneBits(cpu, reg, esize, count) { const out = [], v = cpu.vview, o = reg * 16; for (let i = 0; i < count; i++) out.push(esize === 64 ? v.getBigUint64(o + 8 * i, true) : BigInt(v.getUint32(o + 4 * i, true))); return out; }
function setLaneBits(cpu, reg, esize, values) { const v = cpu.vview, o = reg * 16; cpu.vbuf.fill(0, o, o + 16); values.forEach((x, i) => (esize === 64 ? v.setBigUint64(o + 8 * i, BigInt.asUintN(64, x), true) : v.setUint32(o + 4 * i, Number(BigInt.asUintN(32, x)), true))); }

/** Runs `word` in the precise mode: true when it was a floating-point instruction this decoder covers. */
export function executePrecise(cpu, word, at) {
  const st = new P.FpState(cpu.fpcr), done = handled => { if (handled) cpu.fpsr |= BigInt(st.flags); return handled; };
  const top = field(word, 24, 8);
  if ((top & 0b01011111) === 0b00011110 && bit(word, 21)) return done(scalar(cpu, word, at, st));
  if ((top & 0b01011111) === 0b00011111) return done(threeSource(cpu, word, st));
  if ((top & 0b01011111) === 0b00011110 && !bit(word, 21)) return done(fixedConvert(cpu, word, st));
  return done(vector(cpu, word, st));
}

const fmtOf = type => (type === 0 ? P.FMT.s : type === 1 ? P.FMT.d : null);
function readF(cpu, n, f) { return cpu.vReadBig(n, f.bytes); }
function writeF(cpu, n, f, bits) { cpu.vWriteBig(n, bits, f.bytes); }

function scalar(cpu, word, at, st) {
  const rd = word & 31, rn = field(word, 5, 5), rm = field(word, 16, 5), bits10 = field(word, 10, 2), f = fmtOf(field(word, 22, 2));
  if (field(word, 10, 6) === 0) return intConvert(cpu, word, st);
  if (!f) return false;   // half precision: the ordinary path names it
  if (bits10 === 0b01) {   // FCCMP / FCCMPE
    if (cpu.cond(field(word, 12, 4))) cpu.setNzcv(P.compare(readF(cpu, rn, f), readF(cpu, rm, f), f, st, bit(word, 4) === 1)); else cpu.setNzcv(word & 15);
    return true;
  }
  if (bits10 === 0b10) {   // 2 source
    const a = readF(cpu, rn, f), b = readF(cpu, rm, f), op = field(word, 12, 4); let r;
    switch (op) {
      case 0: r = P.mul(a, b, f, st); break; case 1: r = P.div(a, b, f, st); break; case 2: r = P.add(a, b, f, st); break; case 3: r = P.add(a, b, f, st, true); break;
      case 4: r = P.minmax(a, b, f, st, true, false); break; case 5: r = P.minmax(a, b, f, st, false, false); break;
      case 6: r = P.minmax(a, b, f, st, true, true); break; case 7: r = P.minmax(a, b, f, st, false, true); break;
      case 8: r = P.negate(P.mul(a, b, f, st), f); break;   // FNMUL: FPNeg(FPMul), the NaN's sign too
      default: return false;
    }
    writeF(cpu, rd, f, r); return true;
  }
  if (bits10 === 0b11) return false;   // FCSEL: a bit copy
  if (field(word, 10, 3) === 0b100) return false;   // FMOV (immediate): exact
  if (field(word, 10, 4) === 0b1000) {   // FCMP / FCMPE
    const b = word & 8 ? 0n : readF(cpu, rm, f); cpu.setNzcv(P.compare(readF(cpu, rn, f), b, f, st, bit(word, 4) === 1)); return true;
  }
  if (field(word, 10, 5) === 0b10000) {   // 1 source
    const opcode = field(word, 15, 6), a = readF(cpu, rn, f);
    switch (opcode) {
      case 0: case 1: case 2: return false;   // FMOV / FABS / FNEG: bits
      case 3: writeF(cpu, rd, f, P.sqrt(a, f, st)); return true;
      case 4: writeF(cpu, rd, P.FMT.s, P.convert(a, f, P.FMT.s, st)); return true;   // FCVT to single
      case 5: writeF(cpu, rd, P.FMT.d, P.convert(a, f, P.FMT.d, st)); return true;   // FCVT to double
      case 8: case 9: case 10: case 11: case 12: case 14: case 15: {
        const mode = { 8: RN, 9: RP, 10: RM, 11: RZ, 12: TA, 14: st.rmode, 15: st.rmode }[opcode];
        writeF(cpu, rd, f, P.roundInt(a, f, st, mode, opcode === 14)); return true;   // FRINTN P M Z A X I (X: Inexact when the value changes)
      }
      default: return false;
    }
  }
  return false;
}
function intConvert(cpu, word, st) {
  const sf = bit(word, 31), type = field(word, 22, 2), rmode = field(word, 19, 2), opcode = field(word, 16, 3), rd = word & 31, rn = field(word, 5, 5), width = sf ? 64 : 32, f = fmtOf(type);
  if (opcode === 6 || opcode === 7 || !f) return false;   // FMOV between registers; half precision
  if ((opcode === 2 || opcode === 3) && rmode === 0) {   // SCVTF / UCVTF
    const raw = cpu.r(rn) & ones(width), v = opcode === 2 ? BigInt.asIntN(width, raw) : raw; writeF(cpu, rd, f, P.fromFixed(v, 0, f, st)); return true;
  }
  if (opcode <= 1 || ((opcode === 4 || opcode === 5) && rmode === 0)) {   // FCVT{N,P,M,Z}{S,U}, FCVTA{S,U}
    const mode = opcode >= 4 ? TA : [RN, RP, RM, RZ][rmode], unsigned = opcode === 1 || opcode === 5;
    cpu.w(rd, P.toFixed(readF(cpu, rn, f), f, st, 0, width, unsigned, mode)); return true;
  }
  return false;
}
function threeSource(cpu, word, st) {
  const f = fmtOf(field(word, 22, 2)); if (!f) return false;
  const rd = word & 31, rn = field(word, 5, 5), rm = field(word, 16, 5), ra = field(word, 10, 5), o1 = bit(word, 21), o0 = bit(word, 15);
  let a = readF(cpu, ra, f), n = readF(cpu, rn, f); const m = readF(cpu, rm, f);
  if (o0 !== o1) n = P.negate(n, f); if (o1) a = P.negate(a, f);   // FMSUB: -n; FNMADD: -a, -n; FNMSUB: -a (Arm: op1_neg = o0 != o1, opa_neg = o1; macho adaptation, 2026-11-30: o0 alone negated n, which swapped FNMADD and FNMSUB)
  writeF(cpu, rd, f, P.fma(a, n, m, f, st)); return true;
}
function fixedConvert(cpu, word, st) {
  const sf = bit(word, 31), f = fmtOf(field(word, 22, 2)), rmode = field(word, 19, 2), opcode = field(word, 16, 3), fbits = 64 - field(word, 10, 6), rd = word & 31, rn = field(word, 5, 5), width = sf ? 64 : 32;
  if (!f || (!sf && fbits > 32)) return false;
  if (rmode === 0 && (opcode === 2 || opcode === 3)) { const raw = cpu.r(rn) & ones(width), v = opcode === 2 ? BigInt.asIntN(width, raw) : raw; writeF(cpu, rd, f, P.fromFixed(v, fbits, f, st)); return true; }
  if (rmode === 3 && (opcode === 0 || opcode === 1)) { cpu.w(rd, P.toFixed(readF(cpu, rn, f), f, st, fbits, width, opcode === 1, RZ)); return true; }
  return false;
}

// ---- Advanced SIMD floating point
function vector(cpu, word, st) {
  const top = field(word, 24, 5), u = bit(word, 29);
  if (top === 0b01110 || top === 0b11110) {
    const sc = top === 0b11110;
    if (bit(word, 21) && bit(word, 10) && field(word, 11, 5) >= 0b11000) return threeSame(cpu, word, sc, st);
    if (bit(word, 21) && field(word, 10, 2) === 0b10 && field(word, 17, 4) === 0b0000) return twoRegMisc(cpu, word, sc, st);
    if (bit(word, 21) && field(word, 10, 2) === 0b10 && field(word, 17, 4) === 0b1000 && sc && u) return pairwiseScalar(cpu, word, st);
    if (bit(word, 21) && field(word, 10, 2) === 0b10 && field(word, 17, 4) === 0b1000 && !sc && u && [0b01100, 0b01111].includes(field(word, 12, 5))) return across(cpu, word, st);
  }
  if ((top === 0b01111 || top === 0b11111) && bit(word, 10) && field(word, 19, 4) !== 0 && [0b11100, 0b11111].includes(field(word, 11, 5))) return shiftFixed(cpu, word, top === 0b11111, st);
  if ((top === 0b01111 || top === 0b11111) && !bit(word, 10) && [0b0001, 0b0101, 0b1001].includes(field(word, 12, 4)) && field(word, 22, 2) >= 2) return byElement(cpu, word, top === 0b11111, st);
  return false;
}
const geom = (word, sc, size) => { const esize = size & 1 ? 64 : 32; return { esize, f: esize === 64 ? P.FMT.d : P.FMT.s, count: sc ? 1 : (bit(word, 30) ? 128 : 64) / esize }; };
function threeSame(cpu, word, sc, st) {
  const u = bit(word, 29), size = field(word, 22, 2), opcode = field(word, 11, 5), rd = word & 31, rn = field(word, 5, 5), rm = field(word, 16, 5), { esize, f, count } = geom(word, sc, size);
  const a = laneBits(cpu, rn, esize, count), b = laneBits(cpu, rm, esize, count), key = `${u}${size >> 1}${opcode.toString(2)}`, T = ones(esize);
  const lanewise = op => { setLaneBits(cpu, rd, esize, a.map((x, i) => op(x, b[i]))); return true; };
  switch (key) {
    case '0011010': return lanewise((x, y) => P.add(x, y, f, st));                     // FADD
    case '0111010': return lanewise((x, y) => P.add(x, y, f, st, true));               // FSUB
    case '1011011': return lanewise((x, y) => P.mul(x, y, f, st));                     // FMUL
    case '1011111': return lanewise((x, y) => P.div(x, y, f, st));                     // FDIV
    case '0011110': return lanewise((x, y) => P.minmax(x, y, f, st, true, false));     // FMAX
    case '0111110': return lanewise((x, y) => P.minmax(x, y, f, st, false, false));    // FMIN
    case '0011000': return lanewise((x, y) => P.minmax(x, y, f, st, true, true));      // FMAXNM
    case '0111000': return lanewise((x, y) => P.minmax(x, y, f, st, false, true));     // FMINNM
    case '1111010': return lanewise((x, y) => { const d = P.add(x, y, f, st, true); return P.unpack(d, f, { flags: 0 }).k.endsWith('nan') ? d : d & ~f.sign; });   // FABD: |x - y|
    case '0011001': case '0111001': { const acc = laneBits(cpu, rd, esize, count); setLaneBits(cpu, rd, esize, acc.map((c, i) => P.fma(c, key === '0011001' ? a[i] : P.negate(a[i], f), b[i], f, st))); return true; }   // FMLA / FMLS
    case '1011010': { if (sc) return false; const pairs = [...a, ...b], out = []; for (let i = 0; i < count; i++) out.push(P.add(pairs[2 * i], pairs[2 * i + 1], f, st)); setLaneBits(cpu, rd, esize, out); return true; }   // FADDP
    case '1011110': case '1111110': case '1011000': case '1111000': {   // FMAXP / FMINP / FMAXNMP / FMINNMP
      if (sc) return false; const pairs = [...a, ...b], isMax = key[1] === '0', nm = opcode === 0b11000, out = []; for (let i = 0; i < count; i++) out.push(P.minmax(pairs[2 * i], pairs[2 * i + 1], f, st, isMax, nm)); setLaneBits(cpu, rd, esize, out); return true;
    }
    case '0011100': return lanewise((x, y) => (P.compareLane(x, y, f, st, 'eq') ? T : 0n));   // FCMEQ
    case '1011100': return lanewise((x, y) => (P.compareLane(x, y, f, st, 'ge') ? T : 0n));   // FCMGE
    case '1111100': return lanewise((x, y) => (P.compareLane(x, y, f, st, 'gt') ? T : 0n));   // FCMGT
    case '1011101': return lanewise((x, y) => (P.compareLane(x, y, f, st, 'age') ? T : 0n));  // FACGE
    case '1111101': return lanewise((x, y) => (P.compareLane(x, y, f, st, 'agt') ? T : 0n));  // FACGT
    case '0011011': if (esize === 64 && !sc && !bit(word, 30)) return false; return lanewise((x, y) => P.mulx(x, y, f, st));   // FMULX
    case '0011111': case '0111111': if (esize === 64 && !sc && !bit(word, 30)) return false; return lanewise((x, y) => P.stepFused(x, y, f, st, key === '0111111'));   // FRECPS / FRSQRTS
    default: return false;
  }
}
function twoRegMisc(cpu, word, sc, st) {
  const u = bit(word, 29), size = field(word, 22, 2), opcode = field(word, 12, 5), rd = word & 31, rn = field(word, 5, 5);
  if (!sc && (size >> 1) === 0 && (opcode === 0b10110 || (!u && opcode === 0b10111))) {   // FCVTN / FCVTL (single <-> double only)
    const sz = size & 1; if (!sz) return false;
    const high = bit(word, 30);
    if (opcode === 0b10110) { const out = laneBits(cpu, rn, 64, 2).map(x => P.convert(x, P.FMT.d, P.FMT.s, st, u ? RO : st.rmode)); setLaneBits(cpu, rd, 32, high ? [...laneBits(cpu, rd, 32, 2), ...out] : out); return true; }   // FCVTN / FCVTXN (round to odd)
    const src = laneBits(cpu, rn, 32, 4).slice(high ? 2 : 0, high ? 4 : 2); setLaneBits(cpu, rd, 64, src.map(x => P.convert(x, P.FMT.s, P.FMT.d, st))); return true;
  }
  if (sc && u && opcode === 0b10110 && size === 1) { setLaneBits(cpu, rd, 32, [P.convert(laneBits(cpu, rn, 64, 1)[0], P.FMT.d, P.FMT.s, st, RO)]); return true; }   // FCVTXN (scalar)
  if (!(opcode >= 0b01100)) return false;
  const { esize, f, count } = geom(word, sc, size), key = `${u}${size >> 1}${opcode}`, a = laneBits(cpu, rn, esize, count), T = ones(esize);
  const lanewise = op => { setLaneBits(cpu, rd, esize, a.map(op)); return true; };
  const cmpZero = op => lanewise(x => (P.compareLane(x, 0n, f, st, op) ? T : 0n));
  switch (key) {
    case '0029': case '1029': return lanewise(x => P.fromFixed(u ? x : BigInt.asIntN(esize, x), 0, f, st));   // SCVTF / UCVTF
    case '0127': case '1127': return lanewise(x => P.toFixed(x, f, st, 0, esize, !!u, RZ));            // FCVTZS / FCVTZU
    case '0026': case '1026': return lanewise(x => P.toFixed(x, f, st, 0, esize, !!u, RN));            // FCVTNS / NU
    case '0027': case '1027': return lanewise(x => P.toFixed(x, f, st, 0, esize, !!u, RM));            // FCVTMS / MU
    case '0028': case '1028': return lanewise(x => P.toFixed(x, f, st, 0, esize, !!u, TA));            // FCVTAS / AU
    case '0126': case '1126': return lanewise(x => P.toFixed(x, f, st, 0, esize, !!u, RP));            // FCVTPS / PU
    case '0024': return lanewise(x => P.roundInt(x, f, st, RN, false));   // FRINTN
    case '0025': return lanewise(x => P.roundInt(x, f, st, RM, false));   // FRINTM
    case '0124': return lanewise(x => P.roundInt(x, f, st, RP, false));   // FRINTP
    case '0125': return lanewise(x => P.roundInt(x, f, st, RZ, false));   // FRINTZ
    case '1024': return lanewise(x => P.roundInt(x, f, st, TA, false));   // FRINTA
    case '1025': return lanewise(x => P.roundInt(x, f, st, st.rmode, true));    // FRINTX
    case '1125': return lanewise(x => P.roundInt(x, f, st, st.rmode, false));   // FRINTI
    case '0115': return lanewise(x => x & ~f.sign);   // FABS
    case '1115': return lanewise(x => x ^ f.sign);    // FNEG
    case '1131': return lanewise(x => P.sqrt(x, f, st));   // FSQRT
    case '0113': return cmpZero('eq'); case '0112': return cmpZero('gt'); case '1112': return cmpZero('ge'); case '1113': return cmpZero('le'); case '0114': return cmpZero('lt');
    case '0129': case '1129': if (esize === 64 && !sc && !bit(word, 30)) return false; return lanewise(x => (u ? P.rsqrtEstimate(x, f, st) : P.recipEstimate(x, f, st)));   // FRECPE / FRSQRTE
    case '0131': if (!sc) return false; return lanewise(x => P.recpX(x, f, st));   // FRECPX (scalar only)
    default: return false;
  }
}
function pairwiseScalar(cpu, word, st) {
  const size = field(word, 22, 2), opcode = field(word, 12, 5), rn = field(word, 5, 5), rd = word & 31, esize = size & 1 ? 64 : 32, f = esize === 64 ? P.FMT.d : P.FMT.s, [a, b] = laneBits(cpu, rn, esize, 2), min = size >> 1;
  let r;
  if (opcode === 0b01101 && !min) r = P.add(a, b, f, st);
  else if (opcode === 0b01111) r = P.minmax(a, b, f, st, !min, false);
  else if (opcode === 0b01100) r = P.minmax(a, b, f, st, !min, true);
  else return false;
  setLaneBits(cpu, rd, esize, [r]); return true;
}
function across(cpu, word, st) {   // FMAXV / FMINV / FMAXNMV / FMINNMV (4S): the lanes reduced pairwise, as Arm's Reduce
  const size = field(word, 22, 2), opcode = field(word, 12, 5), rn = field(word, 5, 5), rd = word & 31; if (size & 1 || !bit(word, 30)) return false;
  const f = P.FMT.s, a = laneBits(cpu, rn, 32, 4), isMax = !(size >> 1), nm = opcode === 0b01100, op = (x, y) => P.minmax(x, y, f, st, isMax, nm);
  setLaneBits(cpu, rd, 32, [op(op(a[0], a[1]), op(a[2], a[3]))]); return true;
}
function shiftFixed(cpu, word, sc, st) {   // SCVTF / UCVTF and FCVTZS / FCVTZU with fbits
  const u = bit(word, 29), immh = field(word, 19, 4), immb = field(word, 16, 3), opcode = field(word, 11, 5), rd = word & 31, rn = field(word, 5, 5);
  const esize = immh & 8 ? 64 : immh & 4 ? 32 : 0; if (!esize) return false;
  const f = esize === 64 ? P.FMT.d : P.FMT.s, fbits = 2 * esize - ((immh << 3) | immb), count = sc ? 1 : (bit(word, 30) ? 128 : 64) / esize, a = laneBits(cpu, rn, esize, count);
  if (opcode === 0b11100) setLaneBits(cpu, rd, esize, a.map(x => P.fromFixed(u ? x : BigInt.asIntN(esize, x), fbits, f, st)));
  else setLaneBits(cpu, rd, esize, a.map(x => P.toFixed(x, f, st, fbits, esize, !!u, RZ)));
  return true;
}
function byElement(cpu, word, sc, st) {   // FMLA / FMLS / FMUL by element
  const size = field(word, 22, 2), l = bit(word, 21), m = bit(word, 20), rmLow = field(word, 16, 4), opcode = field(word, 12, 4), h = bit(word, 11), rd = word & 31, rn = field(word, 5, 5);
  const x_ = bit(word, 29); if (x_ && opcode !== 0b1001) return false;   // U = 1: only FMULX (by element)
  const esize = size === 3 ? 64 : 32, f = esize === 64 ? P.FMT.d : P.FMT.s, index = esize === 64 ? h : (h << 1) | l, rm = (m << 4) | rmLow, count = sc ? 1 : (bit(word, 30) ? 128 : 64) / esize;
  const a = laneBits(cpu, rn, esize, count), e = laneBits(cpu, rm, esize, 128 / esize)[index], acc = laneBits(cpu, rd, esize, count);
  setLaneBits(cpu, rd, esize, a.map((x, i) => (opcode === 0b1001 ? (x_ ? P.mulx : P.mul)(x, e, f, st) : P.fma(acc[i], opcode === 0b0001 ? x : P.negate(x, f), e, f, st)))); return true;
}
