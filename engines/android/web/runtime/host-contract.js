import { runtimeStateMap } from './runtime-state.js?v=c69b9d5d6e0e';
import { APKError } from './apk-error.js?v=c69b9d5d6e0e';
import { markNoJavaRefs } from './heap-gc.js?v=c69b9d5d6e0e';

// Registry for "contract hosts": JS reimplementations of named platform methods, each registered with its exact JVM
// signature. The registry answers the runtime's supports()/invoke()/parent()/reflection queries uniformly so that
// reflective callers (DexGuard-style API hiding) and direct invokes see the same member set.
const SIGNATURE_CACHE = new Map();
export function parseSignature(signature) {
  let cached = SIGNATURE_CACHE.get(signature);
  if (cached !== undefined) return cached;
  const parameters = [], close = signature.indexOf(')'); let i = 1;
  while (i < close) { const start = i; while (signature[i] === '[') i++; if (signature[i] === 'L') i = signature.indexOf(';', i); i++; parameters.push(signature.slice(start, i)); }
  cached = { parameters, result: signature.slice(close + 1) };
  SIGNATURE_CACHE.set(signature, cached);
  return cached;
}
const bits = new DataView(new ArrayBuffer(8));
export const doubleBits = n => { bits.setFloat64(0, n, true); return bits.getBigInt64(0, true); };
export const bitsDouble = n => { bits.setBigInt64(0, BigInt(n), true); return bits.getFloat64(0, true); };
export const floatBits = n => { bits.setFloat32(0, n, true); return bits.getInt32(0, true); };
export const bitsFloat = n => { bits.setInt32(0, n, true); return bits.getFloat32(0, true); };

/** Number of methods any host registry has defined so far: a memo of "no host serves this key" stays valid while it is unchanged (hosts define methods later, e.g. on first use). */
let definedMethods = 0, schemaVersion = 0;
export const hostDefinitions = () => definedMethods;
export const hostSchemaVersion = () => schemaVersion;
export function createHostRegistry() {
  const defaultedParents = markNoJavaRefs(new Set()), methods = markNoJavaRefs(new Map()), parents = markNoJavaRefs(new Map()), interfaces = markNoJavaRefs(new Map());
  let abstracts = null, reflectedFields = null, instanceFields = null, fields = null, allocatable = null, members = null;
  const pendingMembers = [];
  const flushMembers = () => {
    if (members === null) members = new Map();
    for (let i = 0; i < pendingMembers.length; i += 5) {
      const owner = pendingMembers[i], name = pendingMembers[i + 1], signature = pendingMembers[i + 2], isStatic = pendingMembers[i + 3], isAbstract = pendingMembers[i + 4];
      let byName = members.get(owner);
      if (byName === undefined) members.set(owner, byName = new Map());
      let list = byName.get(name);
      if (list === undefined) byName.set(name, list = []);
      const parsed = parseSignature(signature);
      list.push(isAbstract === undefined ? { parameters: parsed.parameters, result: parsed.result, signature, static: isStatic } : { parameters: parsed.parameters, result: parsed.result, signature, static: isStatic, abstract: isAbstract });
    }
    pendingMembers.length = 0;
    return members;
  };
  const callWith = (runtime, method, args, fn) => {
    if (!fn) throw new APKError(`Unsupported contract-host method ${method.owner}->${method.name}${method.signature}`);
    const params = method.parameters, n = params.length;
    if (n > 0) {
      // Bytecode passes a null reference as the register value 0; a host body tests references with `=== null`. Reference parameters are normalised here, once for every contract host.
      const offset = args.length - n;
      for (let i = 0; i < n; i++) {
        if (args[offset + i] === 0) {
          const kind = params[i][0];
          if (kind === 'L' || kind === '[') {
            args = Array.isArray(args) && Object.isFrozen(args) ? [...args] : args;
            args[offset + i] = null;
          }
        }
      }
    }
    return fn(runtime, method, args);
  };
  const defaultSupports = key => methods.has(key);
  const defaultReadStatic = (runtime, field) => {
    if (fields === null) return null;
    const entry = fields.get(`${field.owner}->${field.name}:${field.type}`); if (!entry) return null;
    if (!entry.cache.has(runtime)) { const value = entry.compute(runtime); entry.cache.set(runtime, value); if (value !== null && typeof value === 'object') (runtime.hostStaticValues ??= []).push(value); }   // cached host static values are GC roots (the cache is a WeakMap the collector cannot walk)
    return { handled: true, value: entry.cache.get(runtime) };
  };
  return {
    parents, interfaces,
    _methods: methods,
    _parents: parents,
    _interfaces: interfaces,
    _defaultedParents: defaultedParents,
    _getAllocatable: () => allocatable,
    _getAbstracts: () => abstracts,
    _getFields: () => fields,
    _getInstanceFields: () => instanceFields,
    /** type(owner, parent, interfaces?, {allocatable}) declares a host class. */
    type(owner, parent = 'Ljava/lang/Object;', ifaces = null, opts = null) {
      parents.set(owner, parent); defaultedParents.delete(owner);
      if (ifaces && ifaces.length) interfaces.set(owner, ifaces);
      if (opts?.allocatable) (allocatable ??= new Set()).add(owner);
      schemaVersion++;
    },
    /** def(owner, name, signature, fn, {static}) fn(runtime, method, args) -- args[0] is the receiver unless static. */
    def(owner, name, signature, fn, opts) {
      methods.set(`${owner}->${name}${signature}`, fn); definedMethods++; schemaVersion++;
      if (!parents.has(owner)) { parents.set(owner, 'Ljava/lang/Object;'); defaultedParents.add(owner); } // implicit: yields to the VM's own hierarchy tables
      pendingMembers.push(owner, name, signature, opts?.static === true, undefined);
    },
    /** abstractMethod(owner, name, signature): a method a host interface declares without a body (JNI GetMethodID and reflection find it; a call dispatches on the receiver's class). */
    abstractMethod(owner, name, signature, opts) {   // abstract: false for a concrete method whose body the instance's host type carries (a service manager)
      (abstracts ??= new Set()).add(`${owner}->${name}${signature}`); definedMethods++; schemaVersion++;
      pendingMembers.push(owner, name, signature, false, opts ? opts.abstract !== false : true);
    },
    declares: key => abstracts !== null && abstracts.has(key),
    /** staticField(owner, name, type, (runtime) => value) -- lazily computed, cached per runtime. */
    staticField(owner, name, type, compute) { (fields ??= new Map()).set(`${owner}->${name}:${type}`, { compute, cache: runtimeStateMap(`src/host-contract.js static ${owner}->${name}`) }); if (!parents.has(owner)) { parents.set(owner, 'Ljava/lang/Object;'); defaultedParents.add(owner); } schemaVersion++; },
    /** instanceField(owner, name, type): a protected/public instance field of a host class (subclasses in APK code access it through their own class reference). */
    instanceField(owner, name, type, opts) { if (opts?.reflect) { const rf = reflectedFields ??= new Map(); const byName = rf.get(owner) ?? rf.set(owner, new Map()).get(owner); byName.set(name, type); } const inf = instanceFields ??= new Map(); const k = `${name}:${type}`; const prev = inf.get(k); if (prev) prev.push(owner); else inf.set(k, [owner]); if (!parents.has(owner)) { parents.set(owner, 'Ljava/lang/Object;'); defaultedParents.add(owner); } schemaVersion++; },
    resolveExternalField(runtime, field) {
      if (instanceFields === null) return null;
      const owners = instanceFields.get(`${field.name}:${field.type}`); if (!owners) return null;
      for (let type = field.owner, depth = 0; type && depth < 64; type = runtime.parent(type), depth++) if (owners.includes(type)) return { owner: type, name: field.name, type: field.type };
      return null;
    },
    supports: defaultSupports,
    _defaultSupports: defaultSupports,
    parent: type => defaultedParents.has(type) ? null : parents.get(type) ?? null,
    fallbackParent: type => parents.get(type) ?? null,
    interfacesOf: type => interfaces.get(type) ?? [],
    canAllocate: type => allocatable !== null && allocatable.has(type),
    readStatic: defaultReadStatic,
    _defaultReadStatic: defaultReadStatic,
    reflectionDefinition(owner, kind, name, parameters) {
      if (kind === 'field') {
        const type = reflectedFields?.get(owner)?.get(name); if (!type) return null;
        return { field: { owner, name, type, key: `${owner}->${name}:${type}` }, flags: 1 };
      }
      const memberTable = pendingMembers.length ? flushMembers() : members;
      const memberName = kind === 'constructor' ? '<init>' : name, candidates = memberTable?.get(owner)?.get(memberName); if (!candidates) return null;
      const wanted = (parameters ?? []).join(''), found = candidates.find(c => c.parameters.join('') === wanted); if (!found) return null;
      return { method: { owner, name: memberName, parameters: found.parameters, result: found.result, signature: found.signature, key: `${owner}->${memberName}${found.signature}` }, flags: 1 | (found.static ? 8 : 0) | (found.abstract ? 0x400 : 0) };
    },
    invoke(runtime, method, args) { return callWith(runtime, method, args, methods.get(`${method.owner}->${method.name}${method.signature}`)); },
    /** The body registered for a key, or undefined; a caller that invokes the same key repeatedly keeps it and calls callWith (the runtime does, per bridge resolution). */
    fnFor: key => methods.get(key),
    callWith,
  };
}
