// A lab library function that computes in floating point (libm, strtod, the float conversions of printf and scanf) is JavaScript, not the device's code:
// it rounds to nearest and raises no exception flags. While the precise floating-point mode is armed (engine/fp-precise.js) such a call marks the calling
// thread's flags as not counted (a later test of them stops by name), and under a directed rounding mode or flush-to-zero it stops by name, since the
// device's function would round differently. A function whose result is exact in every mode and that raises no flag on macOS (measured: fabs, copysign,
// floor, ceil, fmod, frexp, fmax, fmin) passes.
import { APKError } from '../engine/apk-error.js';
import { ALL_FLAGS } from '../engine/fp-precise.js';

export const FP_EXACT = new Set(['fabs', 'copysign', 'floor', 'ceil', 'fmod', 'frexp', 'fmax', 'fmin'].flatMap(n => [n, n + 'f', n + 'l']));
export function fpHostCall(cpu, name) {
  if (cpu?.mem?.fpPrecise !== true || FP_EXACT.has(name)) return;
  if (cpu.fpcr & 0x1c00000n) throw new APKError(`${name}: the lab's ${name} computes with round-to-nearest and without flush-to-zero, and FPCR asks for 0x${cpu.fpcr.toString(16)} (a directed rounding mode or flush-to-zero)`, { kind: 'libsystem-unimplemented', symbol: '_' + name });
  cpu.fpUnknown = ALL_FLAGS; cpu.fpUnknownWhy = `${name} ran since they were last cleared, and the lab's ${name} (a JavaScript function, not the device's code) does not raise them`;
}
/** a printf or scanf format with a decimal floating-point conversion (%e %f %g: rounded to decimal, which the device does under FPCR's rounding mode and
 *  which raises Inexact; %a is exact and raises nothing) */
export const hasFloatConversion = text => /%[-+ #0-9.*'$hlLqjzt]*[eEfFgG]/.test(text);
