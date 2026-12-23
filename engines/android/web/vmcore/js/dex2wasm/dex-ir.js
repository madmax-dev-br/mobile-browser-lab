// Front end of vmcore's dex2wasm compiled tier: decodes rewritten DEX code units, builds the CFG over normal edges,
// computes RPO + dominators, and emits structured Wasm control flow via Ramsey's algorithm ("Beyond Relooper", 2022).
// Irreducible control flow graphs are refused cleanly (method stays interpreted).

export const UNITS = new Uint8Array(256).fill(1);
for (const op of [0x02, 0x05, 0x08, 0x13, 0x15, 0x16, 0x19, 0x1a, 0x1c, 0x1f, 0x20, 0x22, 0x23, 0x29, 0xfe, 0xff]) UNITS[op] = 2;
for (let op = 0x2d; op <= 0x3d; op++) UNITS[op] = 2;
for (let op = 0x44; op <= 0x6d; op++) UNITS[op] = 2;
for (let op = 0x90; op <= 0xaf; op++) UNITS[op] = 2;
for (let op = 0xd0; op <= 0xe2; op++) UNITS[op] = 2;
for (const op of [0x03, 0x06, 0x09, 0x14, 0x17, 0x1b, 0x24, 0x25, 0x26, 0x2a, 0x2b, 0x2c, 0xf0, 0xf1, 0xfc, 0xfd]) UNITS[op] = 3;
for (let op = 0x6e; op <= 0x78; op++) UNITS[op] = 3;
UNITS[0xfa] = 4; UNITS[0xfb] = 4; UNITS[0x18] = 5;

export function payloadUnits(units, pc) {
  switch (units[pc]) {
    case 0x0100: return 4 + 2 * units[pc + 1];
    case 0x0200: return 2 + 4 * units[pc + 1];
    case 0x0300: return 4 + Math.ceil((units[pc + 1] * (units[pc + 2] | (units[pc + 3] << 16))) / 2);
    default: return 0;
  }
}
const s8 = x => (x << 24) >> 24, s16 = x => (x << 16) >> 16, s32 = (lo, hi) => (lo | (hi << 16)) | 0;

export function decode(units, pc) {
  const w = units[pc], op = w & 255, a = w >> 8, lo = a & 15, hi = a >> 4, ins = { pc, op, len: UNITS[op] };
  const r1 = units[pc + 1];
  switch (true) {
    case op === 0x00: ins.len = w ? payloadUnits(units, pc) || 1 : 1; ins.payload = w !== 0; break;
    case op === 0x01 || op === 0x04 || op === 0x07: ins.A = lo; ins.B = hi; break;
    case op === 0x02 || op === 0x05 || op === 0x08: ins.A = a; ins.B = r1; break;
    case op === 0x03 || op === 0x06 || op === 0x09: ins.A = r1; ins.B = units[pc + 2]; break;
    case op >= 0x0a && op <= 0x11: ins.A = a; break;
    case op === 0x12: ins.A = lo; ins.lit = (hi << 28) >> 28; break;
    case op === 0x13: ins.A = a; ins.lit = s16(r1); break;
    case op === 0x14: ins.A = a; ins.lit = s32(r1, units[pc + 2]); break;
    case op === 0x15: ins.A = a; ins.lit = (r1 << 16) | 0; break;
    case op === 0x16: ins.A = a; ins.wlit = BigInt(s16(r1)); break;
    case op === 0x17: ins.A = a; ins.wlit = BigInt(s32(r1, units[pc + 2])); break;
    case op === 0x18: ins.A = a; ins.wlit = BigInt.asIntN(64, BigInt(r1) | BigInt(units[pc + 2]) << 16n | BigInt(units[pc + 3]) << 32n | BigInt(units[pc + 4]) << 48n); break;
    case op === 0x19: ins.A = a; ins.wlit = BigInt.asIntN(64, BigInt(r1) << 48n); break;
    case op === 0x1a || op === 0x1b || op === 0x1c || op === 0x1f || op === 0x22 || (op >= 0x60 && op <= 0x6d): ins.A = a; ins.idx = r1; break;
    case op === 0x1d || op === 0x1e || op === 0x27: ins.A = a; break;
    case op === 0x20 || op === 0x23 || (op >= 0x52 && op <= 0x5f): ins.A = lo; ins.B = hi; ins.idx = r1; break;
    case op === 0x21 || (op >= 0x7b && op <= 0x8f) || (op >= 0xb0 && op <= 0xcf): ins.A = lo; ins.B = hi; break;
    case op === 0x24 || (op >= 0x6e && op <= 0x72) || op === 0xf0: {
      ins.idx = r1; const p = units[pc + 2], n = hi; ins.args = [p & 15, (p >> 4) & 15, (p >> 8) & 15, (p >> 12) & 15, lo].slice(0, n); break;
    }
    case op === 0x25 || (op >= 0x74 && op <= 0x78) || op === 0xf1: { ins.idx = r1; const start = units[pc + 2]; ins.args = Array.from({ length: a }, (_, i) => start + i); ins.range = true; break; }
    case op === 0x26 || op === 0x2b || op === 0x2c: ins.A = a; ins.target = pc + s32(r1, units[pc + 2]); break;
    case op === 0x28: ins.target = pc + s8(a); break;
    case op === 0x29: ins.target = pc + s16(r1); break;
    case op === 0x2a: ins.target = pc + s32(r1, units[pc + 2]); break;
    case (op >= 0x2d && op <= 0x31) || (op >= 0x44 && op <= 0x51) || (op >= 0x90 && op <= 0xaf): ins.A = a; ins.B = r1 & 255; ins.C = r1 >> 8; break;
    case op >= 0x32 && op <= 0x37: ins.A = lo; ins.B = hi; ins.target = pc + s16(r1); break;
    case op >= 0x38 && op <= 0x3d: ins.A = a; ins.target = pc + s16(r1); break;
    case op >= 0xd0 && op <= 0xd7: ins.A = lo; ins.B = hi; ins.lit = s16(r1); break;
    case op >= 0xd8 && op <= 0xe2: ins.A = a; ins.B = r1 & 255; ins.lit = s8(r1 >> 8); break;
    default: ins.unknown = true;
  }
  return ins;
}

export function switchCases(units, ins) {
  const t = ins.target, cases = [];
  if (ins.op === 0x2b) {
    if (units[t] !== 0x0100) throw new Error('bad packed-switch payload');
    const size = units[t + 1], first = s32(units[t + 2], units[t + 3]);
    for (let i = 0; i < size; i++) cases.push({ key: (first + i) | 0, target: ins.pc + s32(units[t + 4 + 2 * i], units[t + 5 + 2 * i]) });
  } else {
    if (units[t] !== 0x0200) throw new Error('bad sparse-switch payload');
    const size = units[t + 1];
    for (let i = 0; i < size; i++) cases.push({ key: s32(units[t + 2 + 2 * i], units[t + 3 + 2 * i]), target: ins.pc + s32(units[t + 2 + 2 * size + 2 * i], units[t + 3 + 2 * size + 2 * i]) });
  }
  return cases;
}

const isReturn = op => op >= 0x0e && op <= 0x11;
const isIf = op => op >= 0x32 && op <= 0x3d;
const isGoto = op => op >= 0x28 && op <= 0x2a;

export function buildCfg(units) {
  const at = new Map(), order = [];
  for (let pc = 0; pc < units.length;) { const ins = decode(units, pc); if (ins.payload) { pc += ins.len; continue; } at.set(pc, ins); order.push(ins); pc += ins.len; }
  const leaders = new Set([0]);
  for (const ins of order) {
    const next = ins.pc + ins.len;
    if (isIf(ins.op) || isGoto(ins.op)) { leaders.add(ins.target); leaders.add(next); }
    else if (ins.op === 0x2b || ins.op === 0x2c) { const cases = switchCases(units, ins); for (const c of cases) leaders.add(c.target); leaders.add(next); ins.cases = cases; }
    else if (isReturn(ins.op) || ins.op === 0x27) leaders.add(next);
  }
  const blocks = new Map(), work = [0];
  const blockAt = pc => { let b = blocks.get(pc); if (!b) { b = { id: -1, start: pc, instructions: [], succs: [], preds: [], term: null }; blocks.set(pc, b); work.push(pc); } return b; };
  blockAt(0); work.length = 0; work.push(0);
  const seen = new Set();
  while (work.length) {
    const start = work.pop(); if (seen.has(start)) continue; seen.add(start);
    const b = blocks.get(start); let pc = start;
    for (;;) {
      const ins = at.get(pc); if (!ins) throw new Error(`no instruction at ${pc}`);
      b.instructions.push(ins);
      const next = pc + ins.len;
      if (isReturn(ins.op)) { b.term = 'return'; break; }
      if (ins.op === 0x27) { b.term = 'throw'; break; }
      if (isGoto(ins.op)) { b.term = 'goto'; b.succs = [blockAt(ins.target)]; break; }
      if (isIf(ins.op)) { b.term = 'if'; b.succs = [blockAt(ins.target), blockAt(next)]; break; }
      if (ins.op === 0x2b || ins.op === 0x2c) { b.term = 'switch'; b.succs = [...new Set([...ins.cases.map(c => c.target), next])].map(blockAt); b.fallthrough = next; break; }
      if (leaders.has(next)) { b.term = 'fall'; b.succs = [blockAt(next)]; break; }
      pc = next;
    }
  }
  const list = [...blocks.values()];
  for (const b of list) for (const s of b.succs) s.preds.push(b);
  const entry = blocks.get(0), post = [], visited = new Set();
  const dfs = b => { visited.add(b); for (const s of b.succs) if (!visited.has(s)) dfs(s); post.push(b); };
  dfs(entry);
  const rpo = post.reverse(); rpo.forEach((b, i) => { b.id = i; });
  entry.idom = entry;
  let changed = true;
  const intersect = (x, y) => { while (x !== y) { while (x.id > y.id) x = x.idom; while (y.id > x.id) y = y.idom; } return x; };
  while (changed) {
    changed = false;
    for (const b of rpo) {
      if (b === entry) continue;
      let d = null; for (const p of b.preds) if (p.idom) d = d ? intersect(p, d) : p;
      if (b.idom !== d) { b.idom = d; changed = true; }
    }
  }
  const dominates = (x, y) => { for (let z = y; ; z = z.idom) { if (z === x) return true; if (z === entry) return x === entry; } };
  for (const b of rpo) { b.domChildren = []; b.loopHeader = false; }
  for (const b of rpo) if (b !== entry) b.idom.domChildren.push(b);
  for (const b of rpo) for (const s of b.succs) if (s.id <= b.id) { if (!dominates(s, b)) throw new Error('irreducible control flow'); s.loopHeader = true; }
  for (const b of rpo) b.forwardIn = 0;
  for (const b of rpo) {
    const edges = b.term === 'if' ? b.succs : [...new Set(b.succs)];
    for (const s of edges) if (s.id > b.id) s.forwardIn++;
  }
  for (const b of rpo) b.merge = b.forwardIn >= 2;
  return { blocks: rpo, entry, at, order };
}

export function emitStructured(cfg, g, outer) {
  const code = g.code, ctx = [];
  const depthTo = pred => { for (let i = ctx.length - 1; i >= 0; i--) if (pred(ctx[i])) return ctx.length - 1 - i; throw new Error('label not found'); };
  g.labelDepth = extra => ctx.length + extra;
  const doTree = x => {
    const merges = x.domChildren.filter(c => c.merge).sort((p, q) => q.id - p.id);
    if (x.loopHeader) { code.loop(); ctx.push({ loop: x }); nodeWithin(x, merges); ctx.pop(); code.end(); }
    else nodeWithin(x, merges);
  };
  const nodeWithin = (x, ys) => {
    if (ys.length) {
      const [y, ...rest] = ys;
      code.block(); ctx.push({ follow: y }); nodeWithin(x, rest); ctx.pop(); code.end();
      doTree(y); return;
    }
    g.body(x);
    switch (x.term) {
      case 'return': case 'throw': g.terminate(x); break;
      case 'fall': case 'goto': g.edge(x, x.succs[0]); doBranch(x, x.succs[0]); break;
      case 'if': {
        const [taken, fall] = x.succs;
        code.if_(); ctx.push({ other: true });
        g.edge(x, taken); doBranch(x, taken);
        code.else_();
        g.edge(x, fall); doBranch(x, fall);
        ctx.pop(); code.end();
        code.op(0x00);
        break;
      }
      case 'switch': {
        const { index, fallback } = g.switchTargets(x);
        const targets = [...new Set([...index, fallback])];
        for (let i = 0; i < targets.length; i++) { code.block(); ctx.push({ other: true }); }
        code.block(); ctx.push({ other: true });
        g.selector();
        code.brTable(index.map(b => targets.indexOf(b)), targets.indexOf(fallback));
        ctx.pop(); code.end();
        for (let i = 0; i < targets.length; i++) { g.edge(x, targets[i]); doBranch(x, targets[i]); code.end(); ctx.pop(); }
        code.op(0x00);
        break;
      }
      default: throw new Error(`terminator ${x.term}`);
    }
  };
  const doBranch = (src, tgt) => {
    if (tgt.id <= src.id) code.br(depthTo(c => c.loop === tgt));
    else if (tgt.merge) code.br(depthTo(c => c.follow === tgt));
    else doTree(tgt);
  };
  doTree(cfg.entry);
  void outer;
}
