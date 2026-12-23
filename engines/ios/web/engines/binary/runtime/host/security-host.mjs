// Host functions of the lab's Security.framework (the C symbols `security_host_*` that ../build-security.sh leaves
// undefined; the loader binds them by flat lookup, as the services and UIKit fronts' host functions).
// Interface of a lab function: (process, cpu) => result, integer arguments in cpu.x[i].
//
// options:
//   keychain  { load() -> Uint8Array | null, save(bytes: Uint8Array) }: the app's keychain, kept by the embedder per
//             app NEXT TO the app's data container (not a file inside it), as a device keeps it outside the app's
//             sandbox (HOST-CONTRACT.md). The bytes are opaque to the embedder (a binary property list the framework
//             writes). Default: an in-memory store for this run.
//   onEvent   (kind, detail) => void: keychain loads and saves and named refusals (also in ctx.securityEvents)
import { APKError } from '../engine/apk-error.js';

const dec = new TextDecoder();
/** An in-memory keychain store (tests, an embedder without one); `initial` the bytes of an earlier run. */
export function memoryKeychain(initial = null) { let bytes = initial; return { load: () => bytes, save: b => { bytes = b; }, get bytes() { return bytes; } }; }

export function securityHost(process, ctx, options = {}) {
  const mem = () => process.memory;
  const events = (ctx.securityEvents ??= []);
  const report = (kind, detail) => { events.push({ kind, ...detail }); options.onEvent?.(kind, detail); };
  const keychain = options.keychain ?? memoryKeychain();
  const lib = Object.create(null);
  // security_host_keychain(op, buf, len): op 0 load into buf (capacity len) -> the stored length (0: nothing stored;
  // a length above len: call again with that capacity); op 1 save buf[0..len) -> 0
  lib._security_host_keychain = (p, c) => {
    const op = Number(c.x[0]), buf = Number(c.x[1]), len = Number(c.x[2]);
    if (op === 1) { const bytes = mem().bytes(buf, len).slice(); keychain.save(bytes); report('keychain-saved', { bytes: len }); return 0; }
    const bytes = keychain.load();
    if (!bytes || !bytes.length) return 0;
    if (bytes.length <= len && buf) { mem().copyIn(buf, bytes); report('keychain-loaded', { bytes: bytes.length }); }
    return bytes.length;
  };
  // security_host_unsupported(text, len): what the lab's Security does not implement stops the run by name
  lib._security_host_unsupported = (p, c) => {
    const text = dec.decode(mem().bytes(Number(c.x[0]), Number(c.x[1])).slice());
    report('unsupported', { text });
    throw new APKError(`${text} (not implemented in the lab's Security.framework)`, { kind: 'security-unsupported' });
  };
  return { name: '/lab/security-host', lib, lookup(symbol) { return typeof lib[symbol] === 'function' ? process.hostEntry('security-host ' + symbol, lib[symbol]) : null; } };
}

/** launch()'s extraHle entry for the Security host. */
export function securityHle(options = {}) {
  return [{ name: '/lab/security-host', create: (process, ctx) => securityHost(process, ctx, options) }];
}
