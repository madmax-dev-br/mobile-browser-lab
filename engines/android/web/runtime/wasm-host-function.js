const WASM_TYPE = { i32: 0x7f, i64: 0x7e, f32: 0x7d, f64: 0x7c };
const LEB = n => { const out = []; do { let b = n & 0x7f; n >>>= 7; if (n) b |= 0x80; out.push(b); } while (n); return out; };
const SLEB = n => { const out = []; for (;;) { let b = n & 0x7f; n >>= 7; if ((n === 0 && (b & 0x40) === 0) || (n === -1 && (b & 0x40) !== 0)) { out.push(b); break; } out.push(b | 0x80); } return out; };
const asciiBytes = s => { const out = []; for (let i = 0; i < s.length; i++) out.push(s.charCodeAt(i)); return out; };
const section = (id, payload) => [id, ...LEB(payload.length), ...payload];
const encodeType = (params, result) => [0x60, ...LEB(params.length), ...params.map(p => WASM_TYPE[p]), ...LEB(result ? 1 : 0), ...(result ? [WASM_TYPE[result]] : [])];

const wrapperModules = new Map();
/** A real wasm function that forwards to `fn`, usable as a table entry (the same technique Emscripten's addFunction uses). */
export function hostFunction(params, result, fn) {
  const key = params.join(',') + '>' + (result ?? '');
  let module = wrapperModules.get(key);
  if (!module) {
    const type = encodeType(params, result);
    const bytes = [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, ...section(1, [1, ...type]), ...section(2, [1, 1, 0x65, 1, 0x66, 0, 0]), ...section(7, [1, 1, 0x66, 0, 0])];
    module = new WebAssembly.Module(Uint8Array.from(bytes)); wrapperModules.set(key, module);
  }
  return new WebAssembly.Instance(module, { e: { f: fn } }).exports.f;
}

const batchWrapperModules = new Map();
/**
 * Builds a batch of real wasm functions forwarding to `specs[i].fn` using ONE cached WebAssembly.Module and ONE WebAssembly.Instance
 * instead of compiling/instantiating one module per function (e.g. the 235 JNIEnv slots).
 */
export function hostFunctions(specs) {
  const n = specs.length;
  if (n === 0) return [];
  if (n === 1) return [hostFunction(specs[0].params, specs[0].result, specs[0].fn)];
  let key = '';
  for (let i = 0; i < n; i++) {
    const s = specs[i];
    if (i) key += ';';
    key += s.params.join(',') + '>' + (s.result ?? '');
  }
  let cached = batchWrapperModules.get(key);
  if (!cached) {
    const typeMap = new Map(), typesPayload = [], importsPayload = [], exportsPayload = [], names = new Array(n);
    for (let i = 0; i < n; i++) {
      const s = specs[i], tKey = s.params.join(',') + '>' + (s.result ?? '');
      let ti = typeMap.get(tKey);
      if (ti === undefined) { ti = typeMap.size; typeMap.set(tKey, ti); typesPayload.push(...encodeType(s.params, s.result)); }
      const name = String(i), nb = asciiBytes(name);
      names[i] = name;
      importsPayload.push(1, 0x65, ...LEB(nb.length), ...nb, 0x00, ...LEB(ti));
      exportsPayload.push(...LEB(nb.length), ...nb, 0x00, ...LEB(i));
    }
    const bytes = [
      0, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
      ...section(1, [...LEB(typeMap.size), ...typesPayload]),
      ...section(2, [...LEB(n), ...importsPayload]),
      ...section(7, [...LEB(n), ...exportsPayload]),
    ];
    cached = { module: new WebAssembly.Module(Uint8Array.from(bytes)), names };
    if (batchWrapperModules.size < 64) batchWrapperModules.set(key, cached);
  }
  const e = {};
  for (let i = 0; i < n; i++) e[cached.names[i]] = specs[i].fn;
  const exp = new WebAssembly.Instance(cached.module, { e }).exports;
  const out = new Array(n);
  for (let i = 0; i < n; i++) out[i] = exp[cached.names[i]];
  return out;
}

const stubModules = new Map();
/**
 * A wasm function of the given signature that calls whatever function sits in `table[slot]` (call_indirect). Dynamic linking uses it for
 * function imports that resolve only after the importing module has been instantiated (a library's own exported definition, which no dependency
 * provides first): the slot is filled afterwards, and the call stays wasm-to-wasm instead of bouncing through JavaScript.
 */
export function indirectStub(table, params, result, slot) {
  const key = params.join(',') + '>' + (result ?? '');
  let module = stubModules.get(key);
  if (!module) {
    const type = encodeType(params, result);
    const imports = [2, 1, 0x65, 1, 0x74, 0x01, 0x70, 0, 0, 1, 0x65, 1, 0x73, 0x03, 0x7f, 0x00]; // env.t table (funcref, min 0), env.s immutable i32 global
    const code = [0, ...params.flatMap((_, i) => [0x20, ...LEB(i)]), 0x23, 0, 0x11, 0, 0, 0x0b]; // local.get* ; global.get $slot ; call_indirect type0 table0
    const bytes = [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, ...section(1, [1, ...type]), ...section(2, imports), ...section(3, [1, 0]), ...section(7, [1, 1, 0x66, 0, 0]), ...section(10, [1, ...LEB(code.length), ...code])];
    module = new WebAssembly.Module(Uint8Array.from(bytes)); stubModules.set(key, module);
  }
  return new WebAssembly.Instance(module, { e: { t: table, s: new WebAssembly.Global({ value: 'i32', mutable: false }, slot) } }).exports.f;
}

const batchStubModules = new Map();
/**
 * Batch version of indirectStub: compiles ONE tiny module containing all `call_indirect` stubs for a library,
 * cached by signature list when slots are contiguous (base + i via one immutable i32 base global), avoiding
 * redundant synchronous WebAssembly.Module compilation across launches.
 */
export function indirectStubs(table, specs) {
  const n = specs.length;
  if (n === 0) return [];
  if (n === 1) return [indirectStub(table, specs[0].params, specs[0].result, specs[0].slot)];
  const base = specs[0].slot;
  let contiguous = true;
  for (let i = 1; i < n; i++) if (specs[i].slot !== base + i) { contiguous = false; break; }
  if (contiguous) {
    let key = '';
    for (let i = 0; i < n; i++) {
      const s = specs[i];
      if (i) key += ';';
      key += s.params.join(',') + '>' + (s.result ?? '');
    }
    let cached = batchStubModules.get(key);
    if (!cached) {
      const typeMap = new Map(), typesPayload = [], funcsPayload = [], exportsPayload = [], codePayload = [], names = new Array(n);
      for (let i = 0; i < n; i++) {
        const s = specs[i], tKey = s.params.join(',') + '>' + (s.result ?? '');
        let ti = typeMap.get(tKey);
        if (ti === undefined) { ti = typeMap.size; typeMap.set(tKey, ti); typesPayload.push(...encodeType(s.params, s.result)); }
        funcsPayload.push(...LEB(ti));
        const name = String(i), nb = asciiBytes(name);
        names[i] = name;
        exportsPayload.push(...LEB(nb.length), ...nb, 0x00, ...LEB(i));
        const body = [0];
        for (let p = 0; p < s.params.length; p++) body.push(0x20, ...LEB(p));
        body.push(0x23, 0); // global.get $base
        if (i !== 0) body.push(0x41, ...SLEB(i), 0x6a); // i32.const i; i32.add
        body.push(0x11, ...LEB(ti), 0x00, 0x0b);
        codePayload.push(...LEB(body.length), ...body);
      }
      // imports: e.t table (funcref, min 0), e.b immutable i32 global
      const imports = [2, 1, 0x65, 1, 0x74, 0x01, 0x70, 0, 0, 1, 0x65, 1, 0x62, 0x03, 0x7f, 0x00];
      const bytes = [
        0, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
        ...section(1, [...LEB(typeMap.size), ...typesPayload]),
        ...section(2, imports),
        ...section(3, [...LEB(n), ...funcsPayload]),
        ...section(7, [...LEB(n), ...exportsPayload]),
        ...section(10, [...LEB(n), ...codePayload]),
      ];
      cached = { module: new WebAssembly.Module(Uint8Array.from(bytes)), names };
      if (batchStubModules.size < 64) batchStubModules.set(key, cached);
    }
    const exp = new WebAssembly.Instance(cached.module, { e: { t: table, b: new WebAssembly.Global({ value: 'i32', mutable: false }, base) } }).exports;
    const out = new Array(n);
    for (let i = 0; i < n; i++) out[i] = exp[cached.names[i]];
    return out;
  }
  const typeMap = new Map(), typesPayload = [], funcsPayload = [], exportsPayload = [], codePayload = [], names = new Array(n);
  for (let i = 0; i < n; i++) {
    const s = specs[i], tKey = s.params.join(',') + '>' + (s.result ?? '');
    let ti = typeMap.get(tKey);
    if (ti === undefined) { ti = typeMap.size; typeMap.set(tKey, ti); typesPayload.push(...encodeType(s.params, s.result)); }
    funcsPayload.push(...LEB(ti));
    const name = String(i), nb = asciiBytes(name);
    names[i] = name;
    exportsPayload.push(...LEB(nb.length), ...nb, 0x00, ...LEB(i));
    const body = [0];
    for (let p = 0; p < s.params.length; p++) body.push(0x20, ...LEB(p));
    body.push(0x41, ...SLEB(s.slot), 0x11, ...LEB(ti), 0x00, 0x0b);
    codePayload.push(...LEB(body.length), ...body);
  }
  const imports = [1, 1, 0x65, 1, 0x74, 0x01, 0x70, 0, 0]; // e.t table (funcref, min 0)
  const bytes = [
    0, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
    ...section(1, [...LEB(typeMap.size), ...typesPayload]),
    ...section(2, imports),
    ...section(3, [...LEB(n), ...funcsPayload]),
    ...section(7, [...LEB(n), ...exportsPayload]),
    ...section(10, [...LEB(n), ...codePayload]),
  ];
  const exp = new WebAssembly.Instance(new WebAssembly.Module(Uint8Array.from(bytes)), { e: { t: table } }).exports;
  const out = new Array(n);
  for (let i = 0; i < n; i++) out[i] = exp[names[i]];
  return out;
}
