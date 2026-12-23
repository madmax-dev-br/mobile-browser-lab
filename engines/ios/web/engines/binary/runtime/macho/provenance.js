// Where a NULL came from, for a run that stops on a read, write or branch at a small address (a NULL pointer, or one with a small offset added).
// Built only when the run stops, from what the engine keeps anyway (cheap rings filled as it runs):
//   - lab functions that returned 0 / NULL recently (process.zeroReturns: name, caller, how many lab calls ago, thread), and tolerant stubs that answered 0;
//   - slots the fixups bound to 0 (dyld.zeroSlots: weak imports nobody provides, classes nil in tolerant mode), matched against what the faulting code
//     loaded: the GOT slot a stub jumped through (a branch to 0), or an ADRP + LDR pair among the instructions before the fault;
//   - classes objc ignored because their superclass is missing (a lookup of one by name is nil);
//   - the faulting instruction and the few before it (decoded), the base register and its value, the frame chain (x29) as image+offset, the thread, and
//     whether it ran during +load / an initializer / a dispatch_once block / a dispatch queue.
// When one cause is certain (the zero was loaded from a slot bound NULL for a missing symbol), `named` says so and the stop message gains it.
const SMALL = 0x10000;

const COND_NAMES = ['eq', 'ne', 'hs', 'lo', 'mi', 'pl', 'vs', 'vc', 'hi', 'ls', 'ge', 'lt', 'gt', 'le', 'al', 'nv'];

/** A decoded ARM64 instruction: readable mnemonic, PC-relative branch/call target, and load/store metadata. */
export function decode(word, at) {
  const w = word >>> 0;
  const rd = w & 31, rn = (w >>> 5) & 31, rm = (w >>> 16) & 31;
  const R = (r, sf = 1) => r === 31 ? (sf ? 'sp' : 'wsp') : `${sf ? 'x' : 'w'}${r}`;
  const Z = (r, sf = 1) => r === 31 ? (sf ? 'xzr' : 'wzr') : `${sf ? 'x' : 'w'}${r}`;
  if (w === 0xd503201f) return { text: 'nop' };
  if (w === 0xd50320ff) return { text: 'xpaclri' };
  if (w === 0xd503237f) return { text: 'pacibsp' };
  if (w === 0xd50323ff) return { text: 'autibsp' };
  if (w === 0xd503233f) return { text: 'paciasp' };
  if (w === 0xd50323bf) return { text: 'autiasp' };
  if (w === 0xd503231f) return { text: 'paciaz' };
  if (w === 0xd503235f) return { text: 'pacibz' };
  if (w === 0xd503239f) return { text: 'autiaz' };
  if (w === 0xd50323df) return { text: 'autibz' };
  if (w === 0xd65f0bff) return { text: 'retaa', branch: 30 };
  if (w === 0xd65f0fff) return { text: 'retab', branch: 30 };
  // PAC 1-source (PACIA/B/DA/DB, AUTIA/B/DA/DB, PACIZA/..., XPACI, XPACD)
  if (((w & 0xffffe000) >>> 0) === 0xdac10000) {
    const opc = (w >>> 10) & 0x3f;
    const names = ['pacia', 'pacib', 'pacda', 'pacdb', 'autia', 'autib', 'autda', 'autdb', 'paciza', 'pacizb', 'pacdza', 'pacdzb', 'autiza', 'autizb', 'autdza', 'autdzb', 'xpaci', 'xpacd'];
    if (opc < names.length) return { text: opc < 8 ? `${names[opc]} ${Z(rd)}, ${R(rn)}` : `${names[opc]} ${Z(rd)}` };
  }
  // BRAAZ / BRABZ / BLRAAZ / BLRABZ / BRAA / BRAB / BLRAA / BLRAB
  if (((w & 0xfe1ff800) >>> 0) === 0xd61f0800) {
    const z = (w >>> 24) & 1, op = (w >>> 21) & 3, m = (w >>> 10) & 1, key = m ? 'b' : 'a', rm2 = w & 31;
    if (op === 0) return { text: z ? `bra${key} ${Z(rn)}, ${R(rm2)}` : `bra${key}z ${Z(rn)}`, branch: rn };
    if (op === 1) return { text: z ? `blra${key} ${Z(rn)}, ${R(rm2)}` : `blra${key}z ${Z(rn)}`, branch: rn, isCall: true };
  }
  // LDRAA / LDRAB
  if (((w & 0xff200400) >>> 0) === 0xf8200400) {
    const m = (w >>> 23) & 1, s = (w >>> 22) & 1, imm9 = (w >>> 12) & 0x1ff, wb = (w >>> 11) & 1;
    const off = ((((s << 9) | imm9) << 22) >> 22) * 8;
    return { text: `ldra${m ? 'b' : 'a'} ${Z(rd)}, [${R(rn)}${off ? `, #${off}` : ''}]${wb ? '!' : ''}`, mem: { base: rn, off, load: true, rt: rd, size: 8 } };
  }
  if (((w & 0xffe0001f) >>> 0) === 0xd4200000) return { text: `brk #${(w >>> 5) & 0xffff}` };
  if (((w & 0xffe0001f) >>> 0) === 0xd4000001) return { text: `svc #${(w >>> 5) & 0xffff}` };
  // ADRP / ADR
  if (((w & 0x9f000000) >>> 0) === 0x90000000) {
    const imm = (((w >>> 29) & 3) | (((w >>> 5) & 0x7ffff) << 2));
    const page = Math.floor(at / 4096) * 4096 + ((imm << 11) >> 11) * 4096;
    return { text: `adrp ${Z(rd)}, 0x${page.toString(16)}`, adrp: { rd, page }, target: page };
  }
  if (((w & 0x9f000000) >>> 0) === 0x10000000) {
    const imm = (((w >>> 29) & 3) | (((w >>> 5) & 0x7ffff) << 2));
    const target = at + ((imm << 11) >> 11);
    return { text: `adr ${Z(rd)}, 0x${target.toString(16)}`, target };
  }
  // B / BL
  if ((w & 0x7c000000) === 0x14000000) {
    const imm = ((w & 0x3ffffff) << 6 >> 6) * 4;
    const target = at + imm;
    return { text: `${w >>> 31 ? 'bl' : 'b'} 0x${target.toString(16)}`, target, isCall: !!(w >>> 31) };
  }
  // B.cond
  if (((w & 0xff000010) >>> 0) === 0x54000000) {
    const imm = (((w >>> 5) & 0x7ffff) << 13 >> 13) * 4;
    const target = at + imm;
    return { text: `b.${COND_NAMES[w & 0xf]} 0x${target.toString(16)}`, target };
  }
  // CBZ / CBNZ
  if ((w & 0x7e000000) === 0x34000000) {
    const target = at + (((w >>> 5) & 0x7ffff) << 13 >> 11);
    return { text: `${w & 0x01000000 ? 'cbnz' : 'cbz'} ${Z(rd, w >>> 31)}, 0x${target.toString(16)}`, target };
  }
  // TBZ / TBNZ
  if ((w & 0x7e000000) === 0x36000000) {
    const bit = ((w >>> 31) << 5) | ((w >>> 19) & 0x1f);
    const target = at + ((((w >>> 5) & 0x3fff) << 18 >> 18) * 4);
    return { text: `${w & 0x01000000 ? 'tbnz' : 'tbz'} ${Z(rd, bit >= 32 ? 1 : 0)}, #${bit}, 0x${target.toString(16)}`, target };
  }
  // BR / BLR / RET
  if (((w & 0xfffffc1f) >>> 0) === 0xd63f0000) return { text: `blr ${Z(rn)}`, branch: rn, isCall: true };
  if (((w & 0xfffffc1f) >>> 0) === 0xd61f0000) return { text: `br ${Z(rn)}`, branch: rn };
  if (((w & 0xfffffc1f) >>> 0) === 0xd65f0000) return { text: rn === 30 ? 'ret' : `ret ${Z(rn)}` };
  // LDR (literal)
  if ((w & 0x3b000000) === 0x18000000) {
    const opc = (w >>> 30) & 3, v = (w >>> 26) & 1;
    const target = at + ((((w >>> 5) & 0x7ffff) << 13 >> 13) * 4);
    const reg = v ? `${opc === 0 ? 's' : opc === 1 ? 'd' : 'q'}${rd}` : Z(rd, opc !== 0);
    return { text: `ldr ${reg}, 0x${target.toString(16)}`, target };
  }
  // LDR/STR (unsigned immediate), integer & FP/SIMD
  if ((w & 0x3b000000) === 0x39000000) {
    const size = w >>> 30, opc = (w >>> 22) & 3, v = (w >>> 26) & 1;
    const scale = v ? (size === 0 && (opc & 2) ? 4 : size) : size;
    const off = ((w >>> 10) & 0xfff) << scale;
    const load = (opc & 1) !== 0 || (!v && opc !== 0);
    if (v) {
      const pfx = scale === 0 ? 'b' : scale === 1 ? 'h' : scale === 2 ? 's' : scale === 3 ? 'd' : 'q';
      return { text: `${load ? 'ldr' : 'str'} ${pfx}${rd}, [${R(rn)}${off ? `, #${off}` : ''}]`, mem: { base: rn, off, load, rt: rd, size: 1 << scale } };
    }
    const names = ['b', 'h', '', ''];
    const sfx = size < 2 ? names[size] : (opc === 2 && size === 2 ? 'sw' : '');
    return { text: `${load ? 'ldr' : 'str'}${sfx} ${Z(rd, size === 3 || opc === 2)}, [${R(rn)}${off ? `, #${off}` : ''}]`, mem: { base: rn, off, load, rt: rd, size: 1 << size } };
  }
  // LDUR/STUR + pre/post-indexed LDR/STR (integer)
  if ((w & 0x3b200000) === 0x38000000) {
    const idxType = (w >>> 10) & 3;
    if (idxType === 0 || idxType === 1 || idxType === 3) {
      const size = w >>> 30, opc = (w >>> 22) & 3, imm = ((w >>> 12) & 0x1ff) << 23 >> 23, load = opc !== 0;
      const mn = idxType === 0 ? (load ? 'ldur' : 'stur') : (load ? 'ldr' : 'str');
      const addrExpr = idxType === 1 ? `[${R(rn)}], #${imm}` : idxType === 3 ? `[${R(rn)}, #${imm}]!` : `[${R(rn)}${imm ? `, #${imm}` : ''}]`;
      return { text: `${mn} ${Z(rd, size === 3)}, ${addrExpr}`, mem: { base: rn, off: imm, load, rt: rd, size: 1 << size } };
    }
  }
  // LDP/STP (signed offset, pre-index, post-index — integer & FP)
  if ((w & 0x3a000000) === 0x28000000) {
    const opc = (w >>> 30) & 3, v = (w >>> 26) & 1, mode = (w >>> 23) & 3, load = (w >>> 22) & 1, rt2 = (w >>> 10) & 31;
    const scale = v ? (opc + 2) : (opc === 2 ? 3 : 2);
    const imm = (((w >>> 15) & 0x7f) << 25 >> 25) * (1 << scale);
    const r1 = v ? `${opc === 0 ? 's' : opc === 1 ? 'd' : 'q'}${rd}` : Z(rd, opc >= 2);
    const r2 = v ? `${opc === 0 ? 's' : opc === 1 ? 'd' : 'q'}${rt2}` : Z(rt2, opc >= 2);
    const addrExpr = mode === 1 ? `[${R(rn)}], #${imm}` : mode === 3 ? `[${R(rn)}, #${imm}]!` : `[${R(rn)}${imm ? `, #${imm}` : ''}]`;
    return { text: `${load ? 'ldp' : 'stp'} ${r1}, ${r2}, ${addrExpr}`, mem: { base: rn, off: imm, load: !!load, rt: rd, size: 1 << scale } };
  }
  // MOVZ / MOVN / MOVK
  if ((w & 0x1f800000) === 0x12800000) {
    const sf = w >>> 31, opc = (w >>> 29) & 3, hw = ((w >>> 21) & 3) * 16, imm = (w >>> 5) & 0xffff;
    const mn = opc === 0 ? 'movn' : opc === 2 ? 'movz' : opc === 3 ? 'movk' : null;
    if (mn) return { text: `${mn === 'movz' && hw === 0 ? 'mov' : mn} ${Z(rd, sf)}, #0x${imm.toString(16)}${hw ? `, lsl #${hw}` : ''}` };
  }
  // ADD / ADDS / SUB / SUBS (immediate) & CMP
  if ((w & 0x1f000000) === 0x11000000) {
    const sf = w >>> 31, sub = !!(w & 0x40000000), s = !!(w & 0x20000000);
    const imm = ((w >>> 10) & 0xfff) << (((w >>> 22) & 1) * 12);
    if (sub && s && rd === 31) return { text: `cmp ${R(rn, sf)}, #${imm}` };
    if (!sub && !s && imm === 0 && (rd === 31 || rn === 31)) return { text: `mov ${R(rd, sf)}, ${R(rn, sf)}`, add: { rd, rn, imm: 0, sub: false } };
    return { text: `${sub ? (s ? 'subs' : 'sub') : (s ? 'adds' : 'add')} ${s ? Z(rd, sf) : R(rd, sf)}, ${R(rn, sf)}, #${imm}`, add: { rd, rn, imm, sub } };
  }
  // MOV (register: ORR rd, xzr, rm)
  if ((w & 0x7fe0ffe0) === 0x2a0003e0) {
    const sf = w >>> 31;
    return { text: `mov ${Z(rd, sf)}, ${Z(rm, sf)}`, mov: { rd, rm } };
  }
  // ADD/ADDS/SUB/SUBS (shifted register) & CMP
  if ((w & 0x1f200000) === 0x0b000000) {
    const sf = w >>> 31, sub = !!(w & 0x40000000), s = !!(w & 0x20000000), imm6 = (w >>> 10) & 0x3f;
    if (sub && s && rd === 31) return { text: `cmp ${Z(rn, sf)}, ${Z(rm, sf)}${imm6 ? `, lsl #${imm6}` : ''}` };
    return { text: `${sub ? (s ? 'subs' : 'sub') : (s ? 'adds' : 'add')} ${Z(rd, sf)}, ${Z(rn, sf)}, ${Z(rm, sf)}${imm6 ? `, lsl #${imm6}` : ''}` };
  }
  // Logical shifted register (AND / ORR / EOR / ANDS / TST)
  if ((w & 0x1f000000) === 0x0a000000) {
    const sf = w >>> 31, opc = (w >>> 29) & 3, n = (w >>> 21) & 1;
    const names = n ? ['bic', 'orn', 'eon', 'bics'] : ['and', 'orr', 'eor', 'ands'];
    if (opc === 3 && !n && rd === 31) return { text: `tst ${Z(rn, sf)}, ${Z(rm, sf)}` };
    return { text: `${names[opc]} ${Z(rd, sf)}, ${Z(rn, sf)}, ${Z(rm, sf)}` };
  }
  // CSEL / CSINC / CSET
  if ((w & 0x1fe00c00) === 0x1a800000) {
    const sf = w >>> 31, op = (w >>> 30) & 1, o2 = (w >>> 10) & 1, cond = (w >>> 12) & 0xf;
    if (!op && o2 && rn === 31 && rm === 31) return { text: `cset ${Z(rd, sf)}, ${COND_NAMES[cond ^ 1]}` };
    const mn = !op && !o2 ? 'csel' : !op && o2 ? 'csinc' : op && !o2 ? 'csinv' : 'csneg';
    return { text: `${mn} ${Z(rd, sf)}, ${Z(rn, sf)}, ${Z(rm, sf)}, ${COND_NAMES[cond]}` };
  }
  // MUL / MADD
  if ((w & 0x7fe08000) === 0x1b000000) {
    const sf = w >>> 31, ra = (w >>> 10) & 31;
    return ra === 31 ? { text: `mul ${Z(rd, sf)}, ${Z(rn, sf)}, ${Z(rm, sf)}` } : { text: `madd ${Z(rd, sf)}, ${Z(rn, sf)}, ${Z(rm, sf)}, ${Z(ra, sf)}` };
  }
  // Scalar FP add/sub/mul/div
  if ((w & 0x5f200c00) === 0x1e200800) {
    const dbl = (w >>> 22) & 1, pfx = dbl ? 'd' : 's', op = (w >>> 12) & 0xf;
    const mn = op === 0 ? 'fmul' : op === 1 ? 'fdiv' : op === 2 ? 'fadd' : op === 3 ? 'fsub' : null;
    if (mn) return { text: `${mn} ${pfx}${rd}, ${pfx}${rn}, ${pfx}${rm}` };
  }
  return { text: `.inst 0x${w.toString(16).padStart(8, '0')}` };
}

/** The frame chain (x29) from `fp`, as image+offset and symbol: up to the lab's own call into the guest. */
function frameChain(process, dyld, fp, limit = 16, calls = null) {
  const mem = process.memory, frames = [];
  for (let i = 0; i < limit && fp > 0x1000; i++) { let next, lr; try { next = mem.readPtr(fp); lr = mem.readPtr(fp + 8); } catch { break; } if (!lr || !dyld?.imageAt(lr)) break; calls?.push(lr - 4); frames.push(`#${i} ${process.describe(lr - 4)}`); if (next <= fp) break; fp = next; }
  return frames;
}
/** Where the run was: the thread, and +load / an initializer / a dispatch_once block / a dispatch queue. */
function whereItRan(process, dyld, ctx) {
  const fc = process.faultContext, thread = process.threads?.current;
  if (fc) return { thread: fc.thread, during: [fc.initializer ? `${fc.initializer}, before main` : null, fc.onceBlock ? `inside ${fc.onceBlock}` : null, fc.queue ? `on the dispatch queue "${fc.queue}"` : null].filter(Boolean) };
  return { thread: thread ? (thread.main ? 'main thread' : `thread ${thread.tid}`) : 'main thread', during: [dyld?.running ? `${dyld.running}, before main` : null, thread?.onceStack?.length ? `inside ${thread.onceStack.at(-1)()}` : null, ctx?.currentQueueLabel?.(process) ? `on the dispatch queue "${ctx.currentQueueLabel(process)}"` : null].filter(Boolean) };
}
/**
 * A BRK the guest executed (engine/cpu.js: kind 'arm64-brk', with pc and the frame registers as they were): an abort or a trap compiled into the code,
 * such as a Swift fatal error or failed precondition. The report names the function it is in, the instructions before it, the frame chain and where it ran.
 */
function trapReport(process, dyld, d, ctx) {
  const word = at => { try { return process.memory.readU32(at); } catch { return null; } }, code = [];
  for (let at = d.pc - 24; at <= d.pc; at += 4) { const w = word(at); if (w !== null) code.push(`${at === d.pc ? '=>' : '  '} ${process.describe(at)}: ${at === d.pc ? `brk #${d.imm}` : decode(w, at).text}`); }
  const img = dyld?.imageAt(d.pc), { thread, during } = whereItRan(process, dyld, ctx), calls = [d.lr - 4];
  // lr is the return address of the call before the BRK when that call does not return (a Swift fatal error, abort): listed only when it says more
  const frames = [`pc ${process.describe(d.pc)}`, ...(d.lr !== d.pc ? [`lr ${process.describe(d.lr)}`] : []), ...frameChain(process, dyld, d.fp, 16, calls)];
  // the first caller outside the trapping image: for a trap in the Swift runtime (a fatal error, a failed precondition), the code that failed
  const outside = calls.find(a => a > 0x1000 && dyld?.imageAt(a) && dyld.imageAt(a) !== img);
  const out = { kind: 'trap', address: d.pc, trap: d.imm, image: img?.shortName ?? null, function: process.describe(d.pc), calledFrom: outside !== undefined ? process.describe(outside) : null, thread, during, code, frames, causes: [], recentZeroReturns: [], zeroBound: [], ignoredClasses: [], named: null };
  out.lines = reportLines(out);
  return out;
}
/**
 * Every guest thread when a run is stopped (Stop, or an end the app did not choose): its state, what it waits for (the engine's own description of the wait),
 * where it is (pc, lr) and its frame chain, so a run that shows nothing says which thread is busy and which waits, and on what. No guest code runs.
 */
export function threadsReport(process, dyld) {
  const threads = process?.threads?.threads; if (!threads) return [];
  return [...threads.values()].map((t) => {
    const cpu = t.cpu, call = f => { try { return f(); } catch { return null; } }, blocked = t.state === 'waiting' || !!t.syncBlocked, w = t.state === 'waiting' ? t.what : t.syncBlocked ? t.syncWhat : null;
    const what = typeof w === 'function' ? call(w) : w ?? null, on = blocked ? (t.state === 'waiting' ? t.waitOn : t.syncWaitOn) : null, held = on ? call(on) : null, since = t.state === 'waiting' ? t.waitSince : t.syncWaitSince;
    const pc = cpu ? Number(cpu.pc) : 0, lr = cpu ? Number(cpu.x[30]) : 0;
    let frames = []; try { frames = cpu ? frameChain(process, dyld, Number(cpu.x[29]), 12) : []; } catch { frames = []; }
    return { tid: t.tid, main: !!t.main, name: t.name ?? null, state: t.state ?? 'running', what: blocked ? what : null, external: t.state === 'waiting' && !!t.external, blocked,
      holders: held?.holders ?? null, note: held?.note ?? null, waitMs: blocked && since !== undefined ? Math.round(performance.now() - since) : null,
      steps: cpu?.steps ?? 0, pc: pc ? process.describe(pc) : null, lr: lr ? process.describe(lr) : null, frames };
  });
}
export function threadsLines(list) {
  if (!list?.length) return [];
  const L = [`threads at the stop (${list.length}): ${list.filter((t) => t.state === 'waiting').length} waiting, ${list.filter((t) => t.state !== 'waiting' && t.state !== 'done').length} running or runnable`];
  for (const t of list) {
    L.push(`  ${t.main ? 'main thread' : `thread ${t.tid}`}${t.name ? ` "${t.name}"` : ''}: ${t.state}${t.what ? ` on ${t.what}${t.external ? ' (something outside the app can end it)' : ''}` : ''}; ${t.steps} instructions; pc ${t.pc ?? '?'}${t.lr ? `, lr ${t.lr}` : ''}`);
    if (t.blocked && (t.note || t.holders?.length || t.waitMs !== null)) L.push(`    waits ${t.waitMs !== null ? `${(t.waitMs / 1000).toFixed(1)} s` : ''}${t.holders?.length ? `; held by ${t.holders.map((h) => `thread ${h}`).join(', ')}` : ''}${t.note ? `; ${t.note}` : ''}`);
    if (t.frames.length) L.push(`    frames: ${t.frames.join(' <- ')}`);
  }
  return L;
}

/** The report as text lines (the command line and the page's diagnostics summary print these). */
export function reportLines(pv) {
  if (!pv || pv.error) return pv?.error ? [`fault report: ${pv.error}`] : [];
  const L = [pv.kind === 'trap'
    ? `trap BRK #${pv.trap} in ${pv.function}${pv.calledFrom ? `, called from ${pv.calledFrom}` : ''} on the ${pv.thread}${pv.during.length ? `, ${pv.during.join(', ')}` : ''}`
    : `fault at 0x${pv.address.toString(16)} (${pv.kind}) on the ${pv.thread}${pv.during.length ? `, ${pv.during.join(', ')}` : ''}${pv.base ? `; base ${pv.base.register} = ${pv.base.value} + ${pv.base.offset}` : ''}${pv.inLabFunction ? `; inside ${pv.inLabFunction.function} called from ${pv.inLabFunction.calledFrom}` : ''}`];
  for (const c of pv.causes) L.push(`  ${c.certain ? 'cause' : 'possible cause'}: ${c.how}${c.symbol ? ` (${c.symbol} of ${c.library}: ${c.why})` : ''}`);
  if (pv.code) L.push('  code:', ...pv.code.map(l => `    ${l}`));
  L.push(`  frames: ${pv.frames.join(' <- ')}`);
  if (pv.recentZeroReturns.length) L.push(`  lab calls that returned 0 recently: ${pv.recentZeroReturns.map(z => `${z.function} from ${z.caller} (${z.labCallsAgo} calls ago)`).join('; ')}`);
  return L;
}

/** What a Swift mangled symbol of a type is, by its suffix (no demangler here): enough to say which kind of record a symbolic reference wanted. */
function swiftSymbolKind(symbol) {
  const s = symbol.replace(/^_/, '');
  if (!s.startsWith('$s')) return '';
  return s.endsWith('QOMQ') ? 'opaque type descriptor' : s.endsWith('Mn') ? 'nominal type descriptor' : s.endsWith('Mp') ? 'protocol descriptor' : s.endsWith('Mc') ? 'protocol conformance descriptor' : s.endsWith('Ma') ? 'type metadata accessor' : s.endsWith('N') ? 'type metadata' : '';
}

/**
 * The Swift runtime's "Failed to look up symbolic reference ... - pointer at 0x... is likely a reference to a missing weak symbol" (MetadataLookup): an
 * indirect symbolic reference in a mangled type name reads its target through a GOT slot, and that slot held NULL. When dyld bound that very slot to 0 (a
 * weak import nobody provides, dyld.zeroSlots), the import is named: its symbol, the library it was expected from, the image that imports it. Reads the
 * texts given (the stop message, the last log records); null when no such line is there.
 */
export function weakSymbolicReference(dyld, texts) {
  for (const t of texts) {
    for (const m of String(t ?? '').matchAll(/pointer at (0x[0-9a-fA-F]+) is likely a reference to a missing weak symbol/g)) {
      const z = dyld?.zeroSlots?.get(Number(m[1]));
      if (!z) return `the pointer at ${m[1]} is not a slot the loader bound to NULL`;
      const kind = swiftSymbolKind(z.symbol);
      return `the pointer at ${m[1]} is the slot of ${z.image}'s ${z.weak ? 'weak ' : ''}import ${z.symbol}${kind ? ` (${kind})` : ''} from ${z.library}, bound NULL: ${z.why}`;
    }
  }
  return null;
}

export function provenance(process, dyld, error, ctx = null) {
  const d = error?.details;
  if (process && d?.kind === 'arm64-brk' && typeof d.pc === 'number') return trapReport(process, dyld, d, ctx);
  if (!process || d?.kind !== 'arm64-segfault' || typeof d.address !== 'number') return null;
  const mem = process.memory, address = d.address, small = address >= 0 && address < SMALL;
  const thread = process.threads?.current, cpu = thread?.cpu ?? process.cpu, fetch = /instruction fetch/.test(error.message) && cpu.pc === address;
  const inLab = !fetch && cpu.pc >= 0x7f0000000000, faultPc = fetch || inLab ? null : cpu.pc - 4, word = at => { try { return mem.readU32(at); } catch { return null; } };
  // a zero slot as data: dyld keeps the image object on its record (img) for its own use; the report carries names only (the image object reaches the
  // Mach-O bytes and every dependency: posted from the Worker, its structured clone ran out of memory)
  const plainSlot = z => z ? { symbol: z.symbol, library: z.library, image: z.image, weak: !!z.weak, why: z.why } : null;
  const slot = a => plainSlot(dyld?.zeroSlots?.get(a)), out = { address, small, kind: fetch ? 'branch' : /write/.test(error.message) ? 'write' : 'read' };
  const causes = [];
  if (inLab) out.inLabFunction = { function: process.describe(cpu.pc), calledFrom: process.describe(Number(cpu.x[30]) - 4) };   // a lab function read through the pointer it was given
  // Helper: scan an instruction window [start..end] tracking ADRP, ADD, LDR literal, MOV, and LDR/LDRAA
  // to find whether register `targetReg` (or any loaded slot if targetReg is null) came from a dyld.zeroSlots entry.
  const scanZeroSlotLoad = (start, end, targetReg = null) => {
    const addrs = new Map(), loadedSlot = new Map(), found = [];
    for (let a = start; a <= end; a += 4) {
      const w = word(a); if (w === null) continue;
      const ins = decode(w, a);
      if (ins.adrp) { addrs.set(ins.adrp.rd, ins.adrp.page); loadedSlot.delete(ins.adrp.rd); }
      else if (ins.add && addrs.has(ins.add.rn)) { addrs.set(ins.add.rd, addrs.get(ins.add.rn) + (ins.add.sub ? -ins.add.imm : ins.add.imm)); loadedSlot.delete(ins.add.rd); }
      else if (ins.mov) {
        if (addrs.has(ins.mov.rm)) addrs.set(ins.mov.rd, addrs.get(ins.mov.rm)); else addrs.delete(ins.mov.rd);
        if (loadedSlot.has(ins.mov.rm)) loadedSlot.set(ins.mov.rd, loadedSlot.get(ins.mov.rm)); else loadedSlot.delete(ins.mov.rd);
      } else if (ins.mem?.load) {
        let hit = null;
        if (addrs.has(ins.mem.base)) {
          const target = addrs.get(ins.mem.base) + ins.mem.off;
          const z = slot(target);
          if (z) hit = { at: a, ins, z };
        }
        if (hit) { loadedSlot.set(ins.mem.rt, hit); found.push(hit); }
        else loadedSlot.delete(ins.mem.rt);
        addrs.delete(ins.mem.rt);
      } else if (ins.target !== undefined && /^ldr /.test(ins.text)) {
        const z = slot(ins.target), rt = w & 31;
        if (z) { const hit = { at: a, ins, z }; loadedSlot.set(rt, hit); found.push(hit); }
        else loadedSlot.delete(rt);
        addrs.delete(rt);
      }
    }
    if (targetReg !== null && loadedSlot.has(targetReg)) return [loadedSlot.get(targetReg)];
    return found;
  };
  // the code: the faulting instruction and the eight before it, decoded; the base register and its value; ADRP(+ADD)+LDR pairs that loaded a slot bound 0
  if (faultPc !== null) {
    const lines = [];
    for (let at = faultPc - 32; at <= faultPc; at += 4) {
      const w = word(at); if (w === null) continue; const ins = decode(w, at);
      lines.push(`${at === faultPc ? '=>' : '  '} ${process.describe(at)}: ${ins.text}`);
      if (at === faultPc && ins.mem) out.base = { register: `x${ins.mem.base}`, value: `0x${Number(cpu.x[ins.mem.base] ?? 0n).toString(16)}`, offset: ins.mem.off };
    }
    out.code = lines;
    for (const hit of scanZeroSlotLoad(faultPc - 32, faultPc)) {
      causes.push({ certain: true, how: `${hit.ins.text} at ${process.describe(hit.at)} loaded the slot of ${hit.z.symbol}`, ...hit.z });
    }
  } else if (fetch) {
    // a branch to NULL: check cpu.lastIndirect first, and also inspect lr-4 (BLR or BL to a GOT/auth stub when lastIndirect is unavailable)
    const lrCall = Number(cpu.x[30]) > 4 ? Number(cpu.x[30]) - 4 : null;
    let jumpAt = cpu.lastIndirect;
    if (jumpAt === undefined && lrCall !== null) {
      const lw = word(lrCall);
      if (lw !== null) {
        const lins = decode(lw, lrCall);
        if (lins.branch !== undefined) jumpAt = lrCall;
        else if (lins.isCall && lins.target !== undefined) {
          // Follow a BL into a stub (3-insn arm64 stub or 4-insn arm64e auth stub) to find its BR / BRAA instruction
          for (let a = lins.target; a <= lins.target + 20; a += 4) {
            const sw = word(a); if (sw === null) break;
            if (decode(sw, a).branch !== undefined) { jumpAt = a; break; }
          }
        }
      }
    }
    if (jumpAt !== undefined) {
      const lines = [], jw = word(jumpAt), jins = jw !== null ? decode(jw, jumpAt) : null;
      const winStart = jumpAt - 28;
      for (let a = Math.max(winStart, jumpAt - 16); a <= jumpAt; a += 4) {
        const w = word(a); if (w !== null) lines.push(`${a === jumpAt ? '=>' : '  '} ${process.describe(a)}: ${decode(w, a).text}`);
      }
      out.code = lines;
      const hits = scanZeroSlotLoad(winStart, jumpAt - 4, jins?.branch ?? null);
      for (const hit of hits) {
        const kindLabel = jins?.isCall ? 'called' : 'jumped through';
        causes.push({ certain: true, how: `${process.describe(jumpAt)} ${kindLabel} NULL loaded from the slot of ${hit.z.symbol} at ${process.describe(hit.at)}`, ...hit.z });
      }
    }
  }
  // lab functions that returned 0 recently, newest first
  const ring = process.zeroReturns ?? [], seq = process.hostSeq ?? 0;
  out.recentZeroReturns = ring.filter(Boolean).sort((a, b) => b.seq - a.seq).slice(0, 8).map(z => ({ function: z.tolerant ? `${z.tolerant.name} (missing, answered 0 in tolerant mode)` : process.hostNames[z.index], caller: process.describe(z.caller), labCallsAgo: seq - z.seq, thread: z.thread }));
  // a likely origin: a lab call that returned 0 shortly before the faulting instruction, in the same code (its call site at most 16 instructions before it)
  const near = faultPc === null || !small ? null : ring.filter(Boolean).sort((a, b) => b.seq - a.seq).find(z => z.caller < faultPc && faultPc - z.caller <= 64 && seq - z.seq <= 2);
  if (near) causes.push({ certain: false, how: `${near.tolerant ? near.tolerant.name : process.hostNames[near.index]}, called at ${process.describe(near.caller)} just before the fault, returned 0` });
  // weak imports bound NULL and classes nil, of the image that faulted; classes objc ignored
  const img = dyld?.imageAt(faultPc ?? cpu.lastIndirect ?? 0);
  out.zeroBound = dyld?.zeroSlots ? [...dyld.zeroSlots.values()].filter(z => !img || z.image === img.shortName).slice(0, 12).map(plainSlot) : [];
  out.ignoredClasses = dyld?.deferredClasses ? [...dyld.deferredClasses.values()].slice(0, 12).map(v => `${v.name} of ${v.image} (superclass ${v.missing.symbol})`) : [];
  // where it ran
  Object.assign(out, whereItRan(process, dyld, ctx));
  // frames (x29 chain), image+offset only
  out.frames = [`pc ${fetch ? `0x${address.toString(16)} (branched to from ${process.describe(Number(cpu.x[30]) - 4)})` : process.describe(faultPc ?? cpu.pc)}`, `lr ${process.describe(Number(cpu.x[30]))}`, ...frameChain(process, dyld, Number(cpu.x[29]))];
  out.causes = causes;
  const sure = causes.find(c => c.certain);
  out.named = sure ? `the NULL came from ${sure.symbol} of ${sure.library} (${sure.why}; imported by ${sure.image}), which the lab does not provide` : null;
  out.lines = reportLines(out);
  return out;
}
