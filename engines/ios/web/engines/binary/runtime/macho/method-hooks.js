// Live Objective-C & Swift method hooks for page extensions (matching apk-web/src/method-hooks.js contract):
//   - applyMethodHook(process, args): { owner, className, method, signature?, observe?, returns?, throws?, message?, asm?, smali?, count? }
//   - removeMethodHook(process, id, owner)
//   - removeHooksByOwner(process, owner)
//   - listMethodHooks(process, owner)
//   - drainHookCalls(process, max)
//   - setHookCallBudget(process, owner, callsPerSecond)
//   - methodHookSummaryLines(process)
import { IMAGE_BASE, PAGE, ADDRESS_LIMIT } from './process.js';
import {
  resolveInvokableMethod,
  decodeReturnValue,
  marshalReturnToCpu,
  decodeCpuArgs,
  lookupSym,
  registerSelector,
  makeObjcString,
} from './app-invoke.js';

export const HOOK_LIMITS = Object.freeze({
  perOwner: 64,
  total: 256,
  callsPerFlush: 128,
  defaultBudgetPerSec: 200,
  asmWords: 64,
  maxPendingFrames: 64,
});

export class HookError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'HookError';
    this.code = code;
  }
}

const STATE_KEY = Symbol('iosLabMethodHooks');

function getState(process) {
  if (!process[STATE_KEY]) {
    process[STATE_KEY] = {
      nextId: 1,
      hooks: new Map(),      // id -> hook record
      byTarget: new Map(),   // targetKey -> id
      calls: [],             // pending call log events
      droppedCalls: 0,
      ownerBudgets: new Map(), // owner -> { maxPerSec, sec, used }
      relays: [],            // { base, end, next }
    };
  }
  return process[STATE_KEY];
}

function encodeArm64B(from, to) {
  const diff = Number(BigInt(to) - BigInt(from));
  if (diff < -0x08000000 || diff > 0x07fffffc || (diff & 3) !== 0) return null;
  const imm26 = (diff >> 2) & 0x03ffffff;
  return (0x14000000 | imm26) >>> 0;
}

function overlapsRegion(process, start, end) {
  for (const r of process.regions ?? []) {
    if (r.start < end && r.end > start) return true;
  }
  return false;
}

function findRelayPageNear(process, addr) {
  const lo = Math.max(IMAGE_BASE, Math.floor((addr - 0x07000000) / PAGE) * PAGE);
  const hi = Math.min(ADDRESS_LIMIT - PAGE, Math.floor((addr + 0x07000000) / PAGE) * PAGE);
  // Try allocating cleanly via mapRegion if nextMap is already within +-120 MiB
  if (process.nextMap >= lo && process.nextMap <= hi) {
    const base = process.mapRegion(PAGE, PAGE, 'lab (hook relays)', 5);
    return { base, end: base + PAGE, next: base };
  }
  // Candidate gap immediately after any existing region near addr (e.g. main image reserve gap)
  const candidates = [];
  for (const r of process.regions ?? []) {
    const c = Math.ceil(r.end / PAGE) * PAGE;
    if (c >= lo && c <= hi) candidates.push(c);
  }
  for (let c = lo; c <= hi; c += 0x100000) candidates.push(c);
  for (const cand of candidates) {
    if (cand < IMAGE_BASE || cand + PAGE > ADDRESS_LIMIT) continue;
    if (overlapsRegion(process, cand, cand + PAGE)) continue;
    process.memory.ensure(cand + PAGE);
    process.memory.zero(cand, PAGE);
    process.regions.push({ start: cand, end: cand + PAGE, name: 'lab (hook relays)', prot: 5, reusable: false });
    return { base: cand, end: cand + PAGE, next: cand };
  }
  return null;
}

function allocRelayStub(process, state, targetPc, hostStubAddr) {
  for (const r of state.relays) {
    if (r.next + 16 <= r.end && encodeArm64B(targetPc, r.next) !== null) {
      const slot = r.next;
      r.next += 16;
      writeRelayWords(process, slot, hostStubAddr);
      return slot;
    }
  }
  const page = findRelayPageNear(process, targetPc);
  if (!page) return 0;
  state.relays.push(page);
  const slot = page.next;
  page.next += 16;
  writeRelayWords(process, slot, hostStubAddr);
  return slot;
}

function writeRelayWords(process, slot, hostStubAddr) {
  const target = BigInt(hostStubAddr);
  process.memory.writeU32(slot + 0, 0x58000050); // LDR X16, #8
  process.memory.writeU32(slot + 4, 0xd61f0200); // BR X16
  process.memory.write64(slot + 8, target);
}

function parseAsmWords(raw) {
  let items;
  if (Array.isArray(raw)) {
    items = raw;
  } else if (typeof raw === 'string') {
    items = raw.trim().split(/[\s,;]+/).filter(Boolean);
  } else {
    throw new HookError('bad-args', 'hook { asm } expects an array of 32-bit ARM64 instruction words or hex string.');
  }
  if (!items.length || items.length > HOOK_LIMITS.asmWords) {
    throw new HookError('bad-args', `hook { asm } expects between 1 and ${HOOK_LIMITS.asmWords} instruction words.`);
  }
  return items.map((w, idx) => {
    const n = typeof w === 'number' ? w : Number(typeof w === 'string' && !/^0x/i.test(w) ? `0x${w}` : w);
    if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) {
      throw new HookError('bad-args', `Invalid ARM64 instruction word at index ${idx}: ${w}`);
    }
    return n >>> 0;
  });
}

function checkAndConsumeBudget(state, owner) {
  const nowSec = Math.floor(Date.now() / 1000);
  let entry = state.ownerBudgets.get(owner);
  if (!entry) {
    entry = { maxPerSec: HOOK_LIMITS.defaultBudgetPerSec, sec: nowSec, used: 0 };
    state.ownerBudgets.set(owner, entry);
  }
  if (entry.sec !== nowSec) {
    entry.sec = nowSec;
    entry.used = 0;
  }
  if (entry.used >= entry.maxPerSec) {
    state.droppedCalls++;
    return false;
  }
  entry.used++;
  return true;
}

function pushCallEvent(process, state, hook, event) {
  if (!checkAndConsumeBudget(state, hook.owner)) return;
  if (state.calls.length >= HOOK_LIMITS.callsPerFlush * 4) {
    state.droppedCalls++;
    return;
  }
  state.calls.push(event);
  if (state.calls.length === 1) process.notifyHookCall?.();
}

function createGuestErrorOrException(process, kind, message) {
  const msg = String(message || 'Injected hook error').slice(0, 500);
  const temp = [];
  const msgStr = makeObjcString(process, msg, temp);
  const msgSend = lookupSym(process, '_objc_msgSend');
  if (kind === 'nserror' && msgSend) {
    const nsErrorCls = lookupSym(process, '_OBJC_CLASS_$_NSError');
    const domain = makeObjcString(process, 'LabHookError', temp);
    const key = makeObjcString(process, 'NSLocalizedDescription', temp);
    const nsDictCls = lookupSym(process, '_OBJC_CLASS_$_NSDictionary');
    const dictSel = registerSelector(process, 'dictionaryWithObject:forKey:');
    const errSel = registerSelector(process, 'errorWithDomain:code:userInfo:');
    const userInfo = nsDictCls && dictSel
      ? Number(process.call(msgSend, [BigInt(nsDictCls), BigInt(dictSel), BigInt(msgStr), BigInt(key)]))
      : 0;
    if (nsErrorCls && errSel) {
      return Number(process.call(msgSend, [BigInt(nsErrorCls), BigInt(errSel), BigInt(domain), 1n, BigInt(userInfo)]));
    }
  }
  if (msgSend) {
    const nsExcCls = lookupSym(process, '_OBJC_CLASS_$_NSException');
    const excSel = registerSelector(process, 'exceptionWithName:reason:userInfo:');
    const excName = makeObjcString(process, 'LabHookException', temp);
    if (nsExcCls && excSel) {
      return Number(process.call(msgSend, [BigInt(nsExcCls), BigInt(excSel), BigInt(excName), BigInt(msgStr), 0n]));
    }
  }
  return 0;
}

function deactivatePatch(process, hook) {
  if (!hook.active) return;
  hook.active = false;
  if (hook.patchKind === 'objc') {
    const setImp = lookupSym(process, '_method_setImplementation');
    if (setImp && hook.objcMethod && hook.origImp) {
      try { process.call(setImp, [BigInt(hook.objcMethod), BigInt(hook.origImp)]); } catch { /* ignore */ }
    }
  } else if (hook.patchKind === 'arm64' && hook.patchAddr && hook.origWords?.length) {
    for (let i = 0; i < hook.origWords.length; i++) {
      process.memory.writeU32(hook.patchAddr + 4 * i, hook.origWords[i]);
    }
  }
}

function resolveObjcMethodHandle(process, method, start) {
  const fnName = method.static ? '_class_getClassMethod' : '_class_getInstanceMethod';
  const getMethod = lookupSym(process, fnName);
  const setImp = lookupSym(process, '_method_setImplementation');
  const getImp = lookupSym(process, '_method_getImplementation');
  if (!getMethod || !setImp || !start?.cls?.addr) return null;
  const sel = registerSelector(process, method.selector || method.name);
  if (!sel) return null;
  const objcMethod = Number(process.call(getMethod, [BigInt(start.cls.addr), BigInt(sel)]));
  if (!objcMethod) return null;
  const origImp = (getImp ? Number(process.call(getImp, [BigInt(objcMethod)])) : 0) || method.imp || 0;
  return { objcMethod, origImp, setImp };
}

/**
 * Installs an active hook or replacement on a guest method.
 */
export function applyMethodHook(process, args = {}) {
  if (!process) throw new HookError('not-running', 'Start the app before installing a method hook.');
  const owner = String(args.owner ?? 'extension');
  if (args.smali !== undefined) {
    throw new HookError('unsupported', 'Smali patches apply to Android DEX methods only; on iOS use { returns }, { throws }, { observe: true }, or { asm }.');
  }

  const hasReturns = args.hasReturns === true || Object.prototype.hasOwnProperty.call(args, 'returns');
  const hasThrows = args.throws !== undefined && args.throws !== false;
  const hasObserve = args.observe === true;
  const hasAsm = args.asm !== undefined;
  const modes = [hasReturns, hasThrows, hasObserve, hasAsm].filter(Boolean).length;
  if (modes !== 1) {
    throw new HookError('bad-args', 'Pass exactly one hook mode: { observe: true }, { returns: value }, { throws: true }, or { asm: [...] }.');
  }

  const state = getState(process);
  if (state.hooks.size >= HOOK_LIMITS.total) {
    throw new HookError('limit', `Hook limit (${HOOK_LIMITS.total}) reached.`);
  }
  let ownerCount = 0;
  for (const h of state.hooks.values()) if (h.owner === owner) ownerCount++;
  if (ownerCount >= HOOK_LIMITS.perOwner) {
    throw new HookError('limit', `Extension exceeded its limit of ${HOOK_LIMITS.perOwner} active hooks.`);
  }

  let resolved;
  try {
    const rawTarget = args.handle ?? args.target;
    const handleArg = typeof rawTarget === 'object' && rawTarget !== null
      ? (rawTarget.$handle ?? rawTarget.handle)
      : (typeof rawTarget === 'string' && /^h[0-9a-f]+\./i.test(rawTarget) ? rawTarget : undefined);
    const classArg = args.className ?? (typeof rawTarget === 'object' && rawTarget?.static ? rawTarget.static : (!handleArg && typeof rawTarget === 'string' ? rawTarget : undefined));
    resolved = resolveInvokableMethod(process, {
      ...(handleArg ? { handle: String(handleArg) } : {}),
      ...(classArg ? { className: String(classArg) } : {}),
      method: args.method,
      signature: args.signature,
      forHook: true,
    });
  } catch (err) {
    throw new HookError(err?.code ?? 'bad-args', err?.message ?? String(err));
  }

  const { start, method, className } = resolved;
  const targetKey = method.kind === 'swift'
    ? `swift:${method.symbol}`
    : `objc:${className}:${method.static ? '+' : '-'}:${method.selector ?? method.name}`;
  if (state.byTarget.has(targetKey)) {
    const existing = state.hooks.get(state.byTarget.get(targetKey));
    throw new HookError('conflict', `${className}.${method.name} is already hooked (id ${existing?.id}, owner ${existing?.owner}). Unhook it first.`);
  }

  const id = `hook_${state.nextId++}`;
  const mode = hasObserve ? 'observe' : hasReturns ? 'returns' : hasThrows ? 'throws' : 'asm';
  const remainingLimit = Number.isInteger(args.count) && args.count > 0 ? args.count : null;
  const throwMessage = typeof args.throws === 'string' ? args.throws : (args.message ?? 'Injected hook error');

  const hook = {
    id,
    owner,
    className,
    method: method.name,
    signature: method.signature,
    selector: method.selector ?? null,
    symbol: method.symbol ?? null,
    kind: method.kind,
    static: !!method.static,
    mode,
    targetKey,
    active: true,
    count: 0,
    remainingLimit,
    retStack: [],
    patchKind: null,
    objcMethod: 0,
    origImp: 0,
    patchAddr: 0,
    origWords: null,
    summary: mode === 'observe'
      ? `${className}.${method.name} [observe]`
      : mode === 'returns'
        ? `${className}.${method.name} -> returns ${JSON.stringify(args.returns)}`
        : mode === 'throws'
          ? `${className}.${method.name} -> throws ${JSON.stringify(throwMessage)}`
          : `${className}.${method.name} [asm ${parseAsmWords(args.asm).length} words]`,
  };

  if (mode === 'asm') {
    const words = parseAsmWords(args.asm);
    const addr = method.address || method.imp;
    if (!addr || !process.memory.contains(addr, words.length * 4)) {
      throw new HookError('unsupported', `${className}.${method.name} has no patchable instruction address in guest memory.`);
    }
    const origWords = [];
    for (let i = 0; i < words.length; i++) origWords.push(process.memory.readU32(addr + 4 * i));
    for (let i = 0; i < words.length; i++) process.memory.writeU32(addr + 4 * i, words[i]);
    hook.patchKind = 'arm64';
    hook.patchAddr = addr;
    hook.origWords = origWords;
    state.hooks.set(id, hook);
    state.byTarget.set(targetKey, id);
    return serializeHook(hook);
  }

  // Return-value observer host stub for { observe: true }
  const retStub = mode === 'observe'
    ? process.hostEntry(`lab.hook.ret.${id}`, (proc, cpu) => {
        const frame = hook.retStack.pop();
        if (!frame) return 0n;
        const elapsed = Math.max(0, Math.round((proc.now?.() ?? performance.now()) - frame.t0));
        let ret = { value: null, returns: 'void' };
        try { ret = decodeReturnValue(proc, method, cpu, {}); } catch { /* ignore */ }
        pushCallEvent(proc, state, hook, {
          ...frame.baseEvent,
          ms: elapsed,
          result: ret.value,
          returns: ret.returns,
          ...(ret.handle ? { handle: ret.handle } : {}),
        });
        cpu.jumpTo = Number(frame.origLr);
        return undefined;
      })
    : 0;

  let objcInfo = null;
  if (method.kind === 'objc') {
    objcInfo = resolveObjcMethodHandle(process, method, start);
    if (!objcInfo) {
      throw new HookError('unsupported', `Cannot resolve Objective-C runtime Method pointer for ${className}.${method.name}.`);
    }
    hook.patchKind = 'objc';
    hook.objcMethod = objcInfo.objcMethod;
    hook.origImp = objcInfo.origImp;
  } else {
    if (!method.address || !process.memory.contains(method.address, 4)) {
      throw new HookError('unsupported', `${className}.${method.name} has no patchable Swift entry point.`);
    }
    hook.patchKind = 'arm64';
    hook.patchAddr = method.address;
    hook.origWords = [process.memory.readU32(method.address)];
  }

  const entryStub = process.hostEntry(`lab.hook.entry.${id}`, (proc, cpu) => {
    if (!hook.active) {
      if (hook.patchKind === 'objc' && hook.origImp) {
        cpu.jumpTo = hook.origImp;
        return undefined;
      }
      if (hook.patchKind === 'arm64' && hook.origWords?.length) {
        cpu.pc = hook.patchAddr;
        cpu.execute(hook.origWords[0], hook.patchAddr);
        if (cpu.pc === hook.patchAddr) cpu.jumpTo = hook.patchAddr + 4;
        else cpu.jumpTo = Number(cpu.pc);
        return undefined;
      }
      return 0n;
    }

    hook.count++;
    const decoded = decodeCpuArgs(proc, method, cpu);
    const seq = hook.count;
    const baseEvent = {
      id: hook.id,
      owner: hook.owner,
      seq,
      className: hook.className,
      method: hook.method,
      signature: hook.signature,
      static: hook.static,
      mode: hook.mode,
      target: decoded.target,
      args: decoded.args,
      ts: Date.now(),
    };

    const expiredAfterThis = hook.remainingLimit !== null && hook.count >= hook.remainingLimit;

    if (mode === 'returns') {
      try {
        marshalReturnToCpu(proc, method, args.returns, cpu);
        if (method.kind === 'swift' && method.throws) cpu.x[21] = 0n;
        pushCallEvent(proc, state, hook, { ...baseEvent, result: args.returns, intercepted: true });
      } catch (err) {
        pushCallEvent(proc, state, hook, { ...baseEvent, error: err?.message ?? String(err), intercepted: true });
      }
      if (expiredAfterThis) {
        deactivatePatch(proc, hook);
        state.byTarget.delete(hook.targetKey);
      }
      return undefined;
    }

    if (mode === 'throws') {
      pushCallEvent(proc, state, hook, { ...baseEvent, throws: throwMessage, intercepted: true });
      if (expiredAfterThis) {
        deactivatePatch(proc, hook);
        state.byTarget.delete(hook.targetKey);
      }
      if (method.kind === 'swift' && method.throws) {
        const errPtr = createGuestErrorOrException(proc, 'nserror', throwMessage);
        cpu.x[21] = BigInt(errPtr || 1);
        cpu.x[0] = 0n;
        return undefined;
      }
      const excThrow = lookupSym(proc, '_objc_exception_throw');
      const excPtr = createGuestErrorOrException(proc, 'nsexception', throwMessage);
      if (excThrow && excPtr) {
        cpu.x[0] = BigInt(excPtr);
        cpu.jumpTo = excThrow;
        return undefined;
      }
      throw new HookError('throws', `${className}.${method.name}: ${throwMessage}`);
    }

    // mode === 'observe': forward to original implementation and inspect return value via x30 trampoline
    const origLr = cpu.x[30];
    if (hook.retStack.length < HOOK_LIMITS.maxPendingFrames) {
      hook.retStack.push({ origLr, sp: Number(cpu.sp), t0: proc.now?.() ?? performance.now(), baseEvent });
      cpu.x[30] = BigInt(retStub);
    } else {
      pushCallEvent(proc, state, hook, { ...baseEvent, truncated: true });
    }

    if (expiredAfterThis) {
      deactivatePatch(proc, hook);
      state.byTarget.delete(hook.targetKey);
    }

    if (hook.patchKind === 'objc') {
      cpu.jumpTo = hook.origImp;
      return undefined;
    }
    const pc = hook.patchAddr;
    cpu.pc = pc;
    cpu.execute(hook.origWords[0], pc);
    if (cpu.pc === pc) cpu.jumpTo = pc + 4;
    else cpu.jumpTo = Number(cpu.pc);
    return undefined;
  });

  if (hook.patchKind === 'objc') {
    process.call(objcInfo.setImp, [BigInt(objcInfo.objcMethod), BigInt(entryStub)]);
  } else {
    let branchWord = encodeArm64B(hook.patchAddr, entryStub);
    if (branchWord === null) {
      const relay = allocRelayStub(process, state, hook.patchAddr, entryStub);
      if (!relay) {
        throw new HookError('unsupported', `Cannot place a 4-byte branch relay within 128 MiB of ${className}.${method.name}.`);
      }
      branchWord = encodeArm64B(hook.patchAddr, relay);
    }
    process.memory.writeU32(hook.patchAddr, branchWord);
  }

  state.hooks.set(id, hook);
  state.byTarget.set(targetKey, id);
  return serializeHook(hook);
}

function serializeHook(h) {
  return {
    id: h.id,
    owner: h.owner,
    className: h.className,
    method: h.method,
    signature: h.signature,
    kind: h.kind,
    static: h.static,
    mode: h.mode,
    active: h.active,
    count: h.count,
    summary: h.summary,
  };
}

export function removeMethodHook(process, id, owner) {
  if (!process) return { removed: false };
  const state = getState(process);
  const hook = state.hooks.get(String(id ?? ''));
  if (!hook) throw new HookError('not-found', `Unknown hook id: ${id}`);
  if (owner !== undefined && owner !== null && hook.owner !== owner) {
    throw new HookError('forbidden', `Hook ${id} belongs to another extension.`);
  }
  deactivatePatch(process, hook);
  state.hooks.delete(hook.id);
  state.byTarget.delete(hook.targetKey);
  return { removed: true, id: hook.id };
}

export function removeHooksByOwner(process, owner) {
  if (!process) return 0;
  const state = getState(process);
  let removed = 0;
  for (const [id, hook] of state.hooks.entries()) {
    if (owner !== undefined && hook.owner !== owner) continue;
    deactivatePatch(process, hook);
    state.hooks.delete(id);
    state.byTarget.delete(hook.targetKey);
    removed++;
  }
  state.calls = state.calls.filter((c) => owner !== undefined && c.owner !== owner);
  if (owner !== undefined) state.ownerBudgets.delete(owner);
  else state.ownerBudgets.clear();
  return removed;
}

export function listMethodHooks(process, owner) {
  if (!process) return [];
  const state = getState(process);
  const out = [];
  for (const hook of state.hooks.values()) {
    if (owner !== undefined && owner !== null && hook.owner !== owner) continue;
    out.push(serializeHook(hook));
  }
  return out;
}

export function drainHookCalls(process, max = HOOK_LIMITS.callsPerFlush) {
  if (!process) return { calls: [], dropped: 0 };
  const state = getState(process);
  const n = Math.max(0, Math.min(Number(max) || HOOK_LIMITS.callsPerFlush, state.calls.length));
  const calls = n > 0 ? state.calls.splice(0, n) : [];
  const dropped = state.droppedCalls;
  state.droppedCalls = 0;
  return { calls, dropped };
}

export function setHookCallBudget(process, owner, callsPerSecond) {
  if (!process) return;
  const state = getState(process);
  const clamped = Math.max(1, Math.min(2000, Number(callsPerSecond) || HOOK_LIMITS.defaultBudgetPerSec));
  const prev = state.ownerBudgets.get(owner);
  state.ownerBudgets.set(owner, {
    maxPerSec: clamped,
    sec: prev?.sec ?? Math.floor(Date.now() / 1000),
    used: prev?.used ?? 0,
  });
}

export function methodHookSummaryLines(process) {
  if (!process) return [];
  const state = getState(process);
  return [...state.hooks.values()].map((h) => `${h.summary} (${h.active ? 'active' : 'expired'}, ${h.count} calls) [${h.owner}]`);
}
