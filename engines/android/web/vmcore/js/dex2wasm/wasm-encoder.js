// Small WebAssembly binary encoder for vmcore's dex2wasm compiled tier (MVP + multi-value + bulk memory + threads).
// Browser-Worker-safe (uses TextEncoder, zero Node dependencies).

const UTF8 = new TextEncoder();

export const T = { i32: 0x7f, i64: 0x7e, f32: 0x7d, f64: 0x7c, v128: 0x7b, i8: 0x78, i16: 0x77, funcref: 0x70, externref: 0x6f };

export class Bytes {
  constructor() { this.a = []; }
  byte(b) { this.a.push(b & 255); return this; }
  bytes(list) { for (let i = 0; i < list.length; i++) this.a.push(list[i] & 255); return this; }
  u32(v) { v >>>= 0; do { let b = v & 0x7f; v >>>= 7; if (v) b |= 0x80; this.a.push(b); } while (v); return this; }
  i32(v) { v |= 0; for (;;) { const b = v & 0x7f; v >>= 7; if ((v === 0 && !(b & 0x40)) || (v === -1 && (b & 0x40))) { this.a.push(b); return this; } this.a.push(b | 0x80); } }
  i64(v) { v = BigInt.asIntN(64, BigInt(v)); for (;;) { const b = Number(v & 0x7fn); v >>= 7n; if ((v === 0n && !(b & 0x40)) || (v === -1n && (b & 0x40))) { this.a.push(b); return this; } this.a.push(b | 0x80); } }
  f32bits(bits) { this.a.push(bits & 255, (bits >>> 8) & 255, (bits >>> 16) & 255, (bits >>> 24) & 255); return this; }
  f64bits(bits) { bits = BigInt.asUintN(64, BigInt(bits)); for (let i = 0; i < 8; i++) { this.a.push(Number(bits & 255n)); bits >>= 8n; } return this; }
  name(s) { const b = UTF8.encode(s); this.u32(b.length); for (let i = 0; i < b.length; i++) this.a.push(b[i]); return this; }
  vec(items, f) { this.u32(items.length); for (let i = 0; i < items.length; i++) f(this, items[i]); return this; }
  get length() { return this.a.length; }
  append(other) { const src = other.a; for (let i = 0; i < src.length; i++) this.a.push(src[i]); return this; }
}

export class Module {
  constructor() { this.types = []; this.typeKeys = new Map(); this.imports = []; this.funcs = []; this.tables = []; this.globals = []; this.exports = []; this.elements = []; this.importedFuncs = 0; this.importedGlobals = 0; }
  funcType(params, results) {
    let key = '';
    for (let i = 0; i < params.length; i++) key += params[i] + ',';
    key += '>';
    for (let i = 0; i < results.length; i++) key += results[i] + ',';
    let i = this.typeKeys.get(key);
    if (i === undefined) { i = this.types.length; this.types.push({ params, results }); this.typeKeys.set(key, i); }
    return i;
  }
  importFunc(module, name, params, results) {
    if (this.funcs.length) throw new Error('imports before functions');
    const type = this.funcType(params, results); this.imports.push({ kind: 0, module, name, type }); return this.importedFuncs++;
  }
  importMemory(module, name, { min, max, shared }) { this.imports.push({ kind: 2, module, name, min, max, shared }); }
  addGlobal(type, mutable, init) { this.globals.push({ type, mutable, init }); return this.importedGlobals + this.globals.length - 1; }
  declareFunc(params, results, name) { const type = this.funcType(params, results); this.funcs.push({ type, params, results, name, body: null, locals: [] }); return this.importedFuncs + this.funcs.length - 1; }
  setBody(index, locals, code) { const f = this.funcs[index - this.importedFuncs]; f.locals = locals; f.body = code; }
  addTable(type, min) { this.tables.push({ type, min }); return this.tables.length - 1; }
  addElements(table, offset, funcIndices) { this.elements.push({ table, offset, funcIndices }); }
  exportFunc(name, index) { this.exports.push({ name, kind: 0, index }); }
  exportGlobal(name, index) { this.exports.push({ name, kind: 3, index }); }
  section(out, id, body) { out.byte(id).u32(body.length).append(body); }
  encode() {
    const out = new Bytes().bytes([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]);
    const tb = new Bytes();
    tb.vec(this.types, (w, t) => { w.byte(0x60).vec(t.params, (w2, p) => w2.byte(p)).vec(t.results, (w2, r) => w2.byte(r)); });
    this.section(out, 1, tb);
    if (this.imports.length) {
      const ib = new Bytes();
      ib.vec(this.imports, (w, im) => {
        w.name(im.module).name(im.name).byte(im.kind);
        if (im.kind === 0) w.u32(im.type);
        else if (im.kind === 2) { w.byte(im.shared ? 3 : 1).u32(im.min).u32(im.max); }
      });
      this.section(out, 2, ib);
    }
    this.section(out, 3, new Bytes().vec(this.funcs, (w, f) => w.u32(f.type)));
    if (this.tables.length) this.section(out, 4, new Bytes().vec(this.tables, (w, t) => { w.byte(t.type).byte(0).u32(t.min); }));
    if (this.globals.length) this.section(out, 6, new Bytes().vec(this.globals, (w, g) => { w.byte(g.type).byte(g.mutable ? 1 : 0).append(g.init).byte(0x0b); }));
    if (this.exports.length) this.section(out, 7, new Bytes().vec(this.exports, (w, e) => w.name(e.name).byte(e.kind).u32(e.index)));
    if (this.elements.length) this.section(out, 9, new Bytes().vec(this.elements, (w, e) => {
      w.byte(0).byte(0x41).i32(e.offset).byte(0x0b).vec(e.funcIndices, (w2, f) => w2.u32(f));
    }));
    const cb = new Bytes();
    cb.vec(this.funcs, (w, f) => {
      const body = new Bytes();
      const runs = [];
      for (let i = 0; i < f.locals.length; i++) {
        const t = f.locals[i], last = runs[runs.length - 1];
        if (last && last.t === t) last.n++; else runs.push({ t, n: 1 });
      }
      body.vec(runs, (w2, r) => { w2.u32(r.n).byte(r.t); });
      body.append(f.body); body.byte(0x0b);
      w.u32(body.length).append(body);
    });
    this.section(out, 10, cb);
    return new Uint8Array(out.a);
  }
}

export const OP = {
  unreachable: 0x00, nop: 0x01, block: 0x02, loop: 0x03, if: 0x04, else: 0x05, end: 0x0b, br: 0x0c, br_if: 0x0d, br_table: 0x0e, return: 0x0f,
  call: 0x10, call_indirect: 0x11, drop: 0x1a, select: 0x1b, local_get: 0x20, local_set: 0x21, local_tee: 0x22, global_get: 0x23, global_set: 0x24,
  i32_load: 0x28, i64_load: 0x29, f32_load: 0x2a, f64_load: 0x2b, i32_load8_s: 0x2c, i32_load8_u: 0x2d, i32_load16_s: 0x2e, i32_load16_u: 0x2f,
  i32_store: 0x36, i64_store: 0x37, f32_store: 0x38, f64_store: 0x39, i32_store8: 0x3a, i32_store16: 0x3b,
  i32_const: 0x41, i64_const: 0x42, f32_const: 0x43, f64_const: 0x44,
  i32_eqz: 0x45, i32_eq: 0x46, i32_ne: 0x47, i32_lt_s: 0x48, i32_lt_u: 0x49, i32_gt_s: 0x4a, i32_gt_u: 0x4b, i32_le_s: 0x4c, i32_le_u: 0x4d, i32_ge_s: 0x4e, i32_ge_u: 0x4f,
  i64_eqz: 0x50, i64_eq: 0x51, i64_ne: 0x52, i64_lt_s: 0x53, i64_lt_u: 0x54, i64_gt_s: 0x55, i64_gt_u: 0x56, i64_le_s: 0x57, i64_le_u: 0x58, i64_ge_s: 0x59, i64_ge_u: 0x5a,
  f32_eq: 0x5b, f32_ne: 0x5c, f32_lt: 0x5d, f32_gt: 0x5e, f32_le: 0x5f, f32_ge: 0x60, f64_eq: 0x61, f64_ne: 0x62, f64_lt: 0x63, f64_gt: 0x64, f64_le: 0x65, f64_ge: 0x66,
  i32_add: 0x6a, i32_sub: 0x6b, i32_mul: 0x6c, i32_div_s: 0x6d, i32_rem_s: 0x6f, i32_and: 0x71, i32_or: 0x72, i32_xor: 0x73, i32_shl: 0x74, i32_shr_s: 0x75, i32_shr_u: 0x76,
  i64_add: 0x7c, i64_sub: 0x7d, i64_mul: 0x7e, i64_div_s: 0x7f, i64_rem_s: 0x81, i64_and: 0x83, i64_or: 0x84, i64_xor: 0x85, i64_shl: 0x86, i64_shr_s: 0x87, i64_shr_u: 0x88,
  f32_neg: 0x8c, f32_add: 0x92, f32_sub: 0x93, f32_mul: 0x94, f32_div: 0x95, f64_neg: 0x9a, f64_add: 0xa0, f64_sub: 0xa1, f64_mul: 0xa2, f64_div: 0xa3,
  i32_wrap_i64: 0xa7, i64_extend_i32_s: 0xac, i64_extend_i32_u: 0xad, f32_convert_i32_s: 0xb2, f32_convert_i64_s: 0xb4, f32_demote_f64: 0xb6, f64_convert_i32_s: 0xb7, f64_convert_i64_s: 0xb9,
  f64_promote_f32: 0xbb, i32_reinterpret_f32: 0xbc, i64_reinterpret_f64: 0xbd, f32_reinterpret_i32: 0xbe, f64_reinterpret_i64: 0xbf, i32_extend8_s: 0xc0, i32_extend16_s: 0xc1,
};
export const BLOCK_VOID = 0x40;

export class Code extends Bytes {
  op(o) { return this.byte(o); }
  get(l) { return this.byte(0x20).u32(l); } set(l) { return this.byte(0x21).u32(l); } tee(l) { return this.byte(0x22).u32(l); }
  gget(g) { return this.byte(0x23).u32(g); } gset(g) { return this.byte(0x24).u32(g); }
  i32c(v) { return this.byte(0x41).i32(v); } i64c(v) { return this.byte(0x42).i64(v); }
  f32c(bits) { return this.byte(0x43).f32bits(bits); } f64c(bits) { return this.byte(0x44).f64bits(bits); }
  mem(o, align, offset = 0) { return this.byte(o).u32(align).u32(offset >>> 0); }
  ld32(offset = 0) { return this.mem(0x28, 2, offset); } st32(offset = 0) { return this.mem(0x36, 2, offset); }
  ld64(offset = 0) { return this.mem(0x29, 3, offset); } st64(offset = 0) { return this.mem(0x37, 3, offset); }
  block(type = BLOCK_VOID) { return this.byte(0x02).byte(type); }
  loop(type = BLOCK_VOID) { return this.byte(0x03).byte(type); }
  if_(type = BLOCK_VOID) { return this.byte(0x04).byte(type); }
  else_() { return this.byte(0x05); } end() { return this.byte(0x0b); }
  br(d) { return this.byte(0x0c).u32(d); } brIf(d) { return this.byte(0x0d).u32(d); }
  brTable(labels, def) { this.byte(0x0e).u32(labels.length); for (let i = 0; i < labels.length; i++) this.u32(labels[i]); return this.u32(def); }
  call(f) { return this.byte(0x10).u32(f); } ret() { return this.byte(0x0f); }
  fc(sub) { return this.byte(0xfc).u32(sub); }
  eqz_() { return this.byte(OP.i32_eqz); }
}
