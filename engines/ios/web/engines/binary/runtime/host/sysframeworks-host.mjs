// Host functions of the lab's system frameworks (../src/include/LabSurface.h): the C symbols `sysframeworks_host_*` that
// the images of ../build.sh leave undefined; the loader binds them by flat lookup, as the services front's.
// Interface of a lab function: (process, cpu) => result, integer arguments in cpu.x[i].
//
//   sysframeworks_host_unavailable(text, len, kind, library, libraryLen, caller) -> 0 | 1
//       An API the lab does not give a working form was called (a generated stub, or a hand-written refusal).
//       Strict mode (the default): kind 0 (a C function) stops the run by name here (kind 'sysframeworks-unavailable');
//       kind 1 (an Objective-C method) answers 1 and the guest raises NSInvalidArgumentException with the same text.
//       Tolerant mode (launch option `tolerant`): answers 0, the guest returns the neutral zero/nil, and the call is
//       counted with the engine's missing-function answers under "tolerant stubs that ran" (symbol = the text, library =
//       the framework's install name, count, first caller), never silently.
//   sysframeworks_host_report(kind, len, json, len) -> 0
//       A documented-unavailable answer or another named report for the trace (event `report`).
//   sysframeworks_host_device(key, len, buffer, capacity) -> length
//       A part of the device identity (macho/libsystem/device.js: 'audio') as JSON; -1 when the identity has no such part.
//   sysframeworks_host_terminate(text, len)
//       What the system terminates an app for on a device (a privacy-sensitive API without its Info.plist usage string):
//       the run ends by name (kind 'process-abort', event `terminated`), in strict and tolerant mode alike.
//
// options: onEvent (kind, detail) => void, also kept in ctx.sysframeworksEvents (the trace)
import { APKError } from '../engine/apk-error.js';

const dec = new TextDecoder();

export function sysframeworksHost(process, ctx, options = {}) {
  const str = (ptr, len) => dec.decode(process.memory.bytes(Number(ptr), Number(len)).slice());
  const events = (ctx.sysframeworksEvents ??= []);
  const emit = (kind, detail) => { events.push({ kind, ...detail }); options.onEvent?.(kind, detail); };
  const lib = Object.create(null);

  lib._sysframeworks_host_unavailable = (p, c) => {
    const text = str(c.x[0], c.x[1]), kind = Number(c.x[2]), library = str(c.x[3], c.x[4]), caller = Number(c.x[5]);
    const where = p.describe ? p.describe(caller) : `0x${caller.toString(16)}`;
    emit('unavailable', { text, library, caller: where, mode: p.tolerant ? 'tolerant' : 'strict' });
    if (p.tolerant) {   // counted with the engine's tolerant answers (macho/macho/process.js recordTolerantAnswer)
      p.recordTolerantAnswer({ symbol: text, library, caller, unavailable: 'sysframeworks' });
      return 0;
    }
    if (kind === 0) throw new APKError(`${text}, called from ${where}`, { kind: 'sysframeworks-unavailable', symbol: text, library });
    return 1;
  };

  lib._sysframeworks_host_report = (p, c) => {
    const kind = str(c.x[0], c.x[1]), raw = str(c.x[2], c.x[3]); let detail;
    try { detail = JSON.parse(raw); } catch { detail = { text: raw }; }
    emit('report', { report: kind, ...detail }); return 0;
  };

  // sysframeworks_host_device(key, len, buffer, capacity) -> length: a part of the one device identity (macho/libsystem/device.js)
  // as JSON, written into buffer when it fits; only the parts these frameworks report ('audio'); -1 for any other key
  const DEVICE_KEYS = ['audio'];
  lib._sysframeworks_host_device = (p, c) => {
    const key = str(c.x[0], c.x[1]);
    if (!DEVICE_KEYS.includes(key) || !ctx.device?.[key]) return -1n;
    const bytes = new TextEncoder().encode(JSON.stringify(ctx.device[key]));
    if (bytes.length <= Number(c.x[3])) process.memory.copyIn(Number(c.x[2]), bytes);
    return bytes.length;
  };

  // sysframeworks_host_terminate(text, len): what the system terminates the app for on a device ends the run by name
  lib._sysframeworks_host_terminate = (p, c) => { const text = str(c.x[0], c.x[1]); emit('terminated', { text }); throw new APKError(`${text} (the system terminates the app on a device)`, { kind: 'process-abort' }); };

  return { name: '/lab/sysframeworks-host', lib, lookup(symbol) { return typeof lib[symbol] === 'function' ? process.hostEntry('sysframeworks-host ' + symbol, lib[symbol]) : null; } };
}

/** launch()'s extraHle entry for this front's host. */
export function sysframeworksHle(options = {}) {
  return [{ name: '/lab/sysframeworks-host', create: (process, ctx) => sysframeworksHost(process, ctx, options) }];
}
