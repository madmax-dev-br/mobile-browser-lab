// Google Mobile Ads test engine for iOS Browser Lab (version-independent Objective-C / Swift runtime interception).
// Mirrors APK Browser Lab's google-ads-host.js contract & behavior while targeting Apple's GoogleMobileAds iOS SDK
// (v9–v12+, both Objective-C GAD*/GAM* APIs and Swift wrappers which dispatch through the same ObjC classes/selectors).
//
// Zero overhead when disabled or when the app does not link GoogleMobileAds: hooks are installed only when enabled on an
// app that actually contains Google Mobile Ads SDK classes, and cleanly restored to original IMPs when disabled.
// Works identically in the ARM64 interpreter and the ARM64-to-Wasm translation tier, on Node and in browser Workers.
// DOM-free and no process.*.

import { parsePlist } from './plist.js';
import {
  ADS_DOMAIN,
  AD_INSPECTOR_ERRORS,
  AD_SHOW_ERRORS,
  defaultAdsConfig,
  resolveAdPlan,
  sanitizeAdsConfig,
} from './google-ads-config.js';

export { defaultAdsConfig };

const STATE_KEY = Symbol('iosLabGoogleAds');
const MAX_EVENTS = 160;
const ZERO_UUID = '00000000-0000-0000-0000-000000000000';
const GAD_ERROR_USER_INFO_KEY_RESPONSE_INFO = 'gad_response_info';

const f64View = new DataView(new ArrayBuffer(8));
function readF64(mem, addr) {
  f64View.setBigUint64(0, mem.read64(addr), true);
  return f64View.getFloat64(0, true);
}
function writeF64(mem, addr, val) {
  f64View.setFloat64(0, Number(val) || 0, true);
  mem.write64(addr, f64View.getBigUint64(0, true));
}

const SDK_DETECTION_CLASSES = [
  'GADMobileAds',
  'GADBannerView',
  'GAMBannerView',
  'GADInterstitialAd',
  'GAMInterstitialAd',
  'GADRewardedAd',
  'GADRewardedInterstitialAd',
  'GADAppOpenAd',
  'GADAdLoader',
  'GADNativeAd',
  'GADNativeAdView',
  'GADMediaView',
  'GADAdChoicesView',
];

// ---- Low-level ARM64 / Objective-C runtime interop -----------------------------------------------------------------

function lookupSym(process, name) {
  const dyld = process?.dyld;
  if (!dyld) return 0;
  return dyld.flatLookup(name)?.value ?? dyld.flatLookup(`_${name}`)?.value ?? 0;
}

function getSyms(process) {
  let cache = process._adsSyms;
  if (cache) return cache;
  const s = (name) => lookupSym(process, name);
  cache = {
    objc_msgSend: s('_objc_msgSend'),
    objc_lookUpClass: s('_objc_lookUpClass') || s('_objc_getClass'),
    objc_getClass: s('_objc_getClass'),
    objc_getMetaClass: s('_objc_getMetaClass'),
    objc_allocateClassPair: s('_objc_allocateClassPair'),
    objc_registerClassPair: s('_objc_registerClassPair'),
    class_addMethod: s('_class_addMethod'),
    class_getInstanceMethod: s('_class_getInstanceMethod'),
    class_getClassMethod: s('_class_getClassMethod'),
    class_getSuperclass: s('_class_getSuperclass'),
    class_createInstance: s('_class_createInstance'),
    method_getImplementation: s('_method_getImplementation'),
    method_setImplementation: s('_method_setImplementation'),
    object_getClass: s('_object_getClass'),
    sel_registerName: s('_sel_registerName'),
    objc_retain: s('_objc_retain'),
    objc_release: s('_objc_release'),
    objc_autorelease: s('_objc_autorelease'),
    Block_copy: s('__Block_copy'),
    Block_release: s('__Block_release'),
    dispatch_time: s('_dispatch_time'),
    dispatch_after_f: s('_dispatch_after_f'),
    dispatch_async_f: s('_dispatch_async_f'),
    dispatch_main_q: process.ctx?.mainQueue ?? s('__dispatch_main_q'),
    UIGraphicsBeginImageContextWithOptions: s('_UIGraphicsBeginImageContextWithOptions'),
    UIGraphicsGetImageFromCurrentImageContext: s('_UIGraphicsGetImageFromCurrentImageContext'),
    UIGraphicsEndImageContext: s('_UIGraphicsEndImageContext'),
    UIRectFill: s('_UIRectFill'),
    sels: new Map(),
    classes: new Map(),
    typeEncs: new Map(),
  };
  process._adsSyms = cache;
  return cache;
}

function ptrOf(v) {
  if (!v) return 0;
  return Number(BigInt.asUintN(64, BigInt(v)) & 0x00ffffffffffffffn);
}

function sel(process, name) {
  const syms = getSyms(process);
  let cached = syms.sels.get(name);
  if (cached) return cached;
  if (!syms.sel_registerName) return 0;
  const cstr = process.allocString(name);
  try {
    cached = ptrOf(callGuest(process, syms.sel_registerName, [BigInt(cstr)]));
    if (cached) syms.sels.set(name, cached);
    return cached;
  } finally {
    process.free(cstr);
  }
}

function typeEncPtr(process, enc) {
  const syms = getSyms(process);
  let ptr = syms.typeEncs.get(enc);
  if (ptr) return ptr;
  ptr = process.allocString(enc);
  syms.typeEncs.set(enc, ptr);
  return ptr;
}

function cls(process, name) {
  const syms = getSyms(process);
  if (syms.classes.has(name)) return syms.classes.get(name);
  if (!syms.objc_lookUpClass) return 0;
  const cstr = process.allocString(name);
  try {
    const c = ptrOf(callGuest(process, syms.objc_lookUpClass, [BigInt(cstr)]));
    if (c) syms.classes.set(name, c);
    return c;
  } finally {
    process.free(cstr);
  }
}

function metaCls(process, name) {
  const syms = getSyms(process);
  if (!syms.objc_getMetaClass) return 0;
  const cstr = process.allocString(name);
  try {
    return ptrOf(callGuest(process, syms.objc_getMetaClass, [BigInt(cstr)]));
  } finally {
    process.free(cstr);
  }
}

/**
 * Allocates a mapped, readable ARM64 `nop` sentinel once per process for host->guest ObjC/block calls.
 * Apple's libobjc `_objc_autoreleaseReturnValue` records the caller's return address (x30) in TLS and
 * `_objc_retainAutoreleasedReturnValue` later reads `*(uint32_t *)x30` to test for the ARC `mov x29, x29`
 * marker (0xaa1d03fd). Using the unmapped RETURN_SENTINEL (0x7effffff0000) causes a fault in libobjc when
 * a host stub invokes ARC ObjC code before returning to guest code; using a mapped `nop` (0xd503201f) lets
 * libobjc cleanly move TLS-cached returns into the current autorelease pool.
 */
function getReturnSentinel(process) {
  let addr = process._adsReturnSentinel;
  if (addr) return addr;
  addr = process.mapRegion(0x4000, 0x4000, 'ads-return-sentinel', 5);
  process.memory.write64(addr, 0xd503201fd503201fn); // ARM64 NOP; NOP
  process._adsReturnSentinel = addr;
  return addr;
}

function callGuest(process, address, args = [], opts = {}) {
  const cpu = process.activeCpu;
  const sentinel = getReturnSentinel(process);
  const context = cpu.parked === true ? cpu.saveContext() : null;
  const args0 = cpu.x.slice(0, 19);
  const vargs0 = cpu.vbuf.slice(0, 128);
  const saved = cpu.beginCall(address, args, opts);
  cpu.x[30] = BigInt(sentinel);
  cpu.nested = (cpu.nested ?? 0) + 1;
  let ended = false;
  let result = 0n;
  try {
    const outcome = cpu.run(sentinel);
    if (outcome !== 'done') {
      throw new Error(`GoogleAdsEngine: native call ended as '${outcome}' (pc 0x${cpu.pc.toString(16)})`);
    }
    result = cpu.endCall(saved, opts.returns);
    ended = true;
  } finally {
    cpu.nested--;
    if (!ended) cpu.endCall(saved);
    if (context !== null) cpu.restoreContext(context);
    else {
      for (let i = 0; i < 19; i++) cpu.x[i] = args0[i];
      cpu.vbuf.set(vargs0, 0);
    }
  }
  return result;
}

function msgSend(process, target, selName, args = [], opts = {}) {
  const obj = ptrOf(target);
  if (!obj) return 0n;
  const syms = getSyms(process);
  const s = sel(process, selName);
  if (!syms.objc_msgSend || !s) return 0n;
  const full = [BigInt(obj), BigInt(s), ...args.map((a) => BigInt.asUintN(64, BigInt(a ?? 0)))];
  return callGuest(process, syms.objc_msgSend, full, opts);
}

/** Calls an ObjC method returning a CGRect (4 doubles in d0..d3) while preserving caller registers. */
function msgSendRect(process, target, selName, args = [], floats = []) {
  const obj = ptrOf(target);
  if (!obj) return { x: 0, y: 0, width: 0, height: 0 };
  const syms = getSyms(process);
  const s = sel(process, selName);
  if (!syms.objc_msgSend || !s) return { x: 0, y: 0, width: 0, height: 0 };
  const cpu = process.activeCpu;
  const sentinel = getReturnSentinel(process);
  const context = cpu.parked === true ? cpu.saveContext() : null;
  const args0 = cpu.x.slice(0, 19);
  const vargs0 = cpu.vbuf.slice(0, 128);
  const full = [BigInt(obj), BigInt(s), ...args.map((a) => BigInt.asUintN(64, BigInt(a ?? 0)))];
  const saved = cpu.beginCall(syms.objc_msgSend, full, { floats });
  cpu.x[30] = BigInt(sentinel);
  cpu.nested = (cpu.nested ?? 0) + 1;
  let rect = { x: 0, y: 0, width: 0, height: 0 };
  try {
    const outcome = cpu.run(sentinel);
    if (outcome === 'done') {
      rect = { x: cpu.getD(0), y: cpu.getD(1), width: cpu.getD(2), height: cpu.getD(3) };
    }
  } finally {
    cpu.nested--;
    cpu.endCall(saved);
    if (context !== null) cpu.restoreContext(context);
    else {
      for (let i = 0; i < 19; i++) cpu.x[i] = args0[i];
      cpu.vbuf.set(vargs0, 0);
    }
  }
  return rect;
}

function respondsTo(process, obj, selName) {
  const p = ptrOf(obj);
  if (!p) return false;
  const s = sel(process, selName);
  if (!s) return false;
  return Number(msgSend(process, p, 'respondsToSelector:', [s])) !== 0;
}

function isKindOfClass(process, obj, clsName) {
  const p = ptrOf(obj);
  const c = cls(process, clsName);
  if (!p || !c) return false;
  return Number(msgSend(process, p, 'isKindOfClass:', [c])) !== 0;
}

function retainObj(process, ptr) {
  const p = ptrOf(ptr);
  const syms = getSyms(process);
  if (!p || !syms.objc_retain) return p;
  return ptrOf(callGuest(process, syms.objc_retain, [BigInt(p)]));
}

function releaseObj(process, ptr) {
  const p = ptrOf(ptr);
  const syms = getSyms(process);
  if (!p || !syms.objc_release) return;
  try { callGuest(process, syms.objc_release, [BigInt(p)]); } catch { /* ignore during teardown */ }
}

function autoreleaseObj(process, ptr) {
  const p = ptrOf(ptr);
  const syms = getSyms(process);
  if (!p || !syms.objc_autorelease) return p;
  return ptrOf(callGuest(process, syms.objc_autorelease, [BigInt(p)]));
}

function copyBlock(process, ptr) {
  const p = ptrOf(ptr);
  const syms = getSyms(process);
  if (!p) return 0;
  if (!syms.Block_copy) return p;
  return ptrOf(callGuest(process, syms.Block_copy, [BigInt(p)]));
}

function releaseBlock(process, ptr) {
  const p = ptrOf(ptr);
  const syms = getSyms(process);
  if (!p || !syms.Block_release) return;
  try { callGuest(process, syms.Block_release, [BigInt(p)]); } catch { /* ignore */ }
}

function invokeBlock(process, blockPtr, args = []) {
  const p = ptrOf(blockPtr);
  if (!p) return 0n;
  const invoke = process.memory.readPtr(p + 16);
  if (!invoke) return 0n;
  return callGuest(process, invoke, [BigInt(p), ...args.map((a) => BigInt.asUintN(64, BigInt(a ?? 0)))]);
}

function makeNSString(process, str) {
  const nsStrCls = cls(process, 'NSString');
  if (!nsStrCls) return 0;
  const cstr = process.allocString(String(str ?? ''));
  try {
    return ptrOf(msgSend(process, nsStrCls, 'stringWithUTF8String:', [cstr]));
  } finally {
    process.free(cstr);
  }
}

function readNSString(process, ptr) {
  const p = ptrOf(ptr);
  if (!p) return null;
  if (!respondsTo(process, p, 'UTF8String')) return null;
  const cstr = ptrOf(msgSend(process, p, 'UTF8String'));
  if (!cstr) return null;
  try { return process.readString(cstr); } catch { return null; }
}

function makeNSNumberInt(process, val) {
  const c = cls(process, 'NSNumber');
  if (!c) return 0;
  return ptrOf(msgSend(process, c, 'numberWithInteger:', [BigInt(Math.trunc(Number(val) || 0))]));
}

function makeNSNumberDouble(process, val) {
  const c = cls(process, 'NSNumber');
  if (!c) return 0;
  return ptrOf(msgSend(process, c, 'numberWithDouble:', [], { floats: [Number(val) || 0] }));
}

function makeNSNumberBool(process, val) {
  const c = cls(process, 'NSNumber');
  if (!c) return 0;
  return ptrOf(msgSend(process, c, 'numberWithBool:', [val ? 1n : 0n]));
}

function makeNSDecimalNumber(process, strOrNum) {
  const c = cls(process, 'NSDecimalNumber');
  if (!c) return makeNSNumberDouble(process, Number(strOrNum) || 0);
  const s = makeNSString(process, String(strOrNum ?? '0'));
  return ptrOf(msgSend(process, c, 'decimalNumberWithString:', [s]));
}

function makeNSArray(process, items = []) {
  const c = cls(process, 'NSMutableArray');
  if (!c) return 0;
  const arr = ptrOf(msgSend(process, c, 'arrayWithCapacity:', [items.length]));
  if (!arr) return 0;
  for (const item of items) {
    const p = ptrOf(item);
    if (p) msgSend(process, arr, 'addObject:', [p]);
  }
  return arr;
}

function makeNSDictionary(process, entries = []) {
  const c = cls(process, 'NSMutableDictionary');
  if (!c) return 0;
  const dict = ptrOf(msgSend(process, c, 'dictionaryWithCapacity:', [entries.length]));
  if (!dict) return 0;
  for (const [key, val] of entries) {
    const kPtr = typeof key === 'string' ? makeNSString(process, key) : ptrOf(key);
    const vPtr = ptrOf(val);
    if (kPtr && vPtr) msgSend(process, dict, 'setObject:forKey:', [vPtr, kPtr]);
  }
  return dict;
}

function makeNSURL(process, urlStr) {
  const c = cls(process, 'NSURL');
  if (!c) return 0;
  const s = makeNSString(process, urlStr);
  return ptrOf(msgSend(process, c, 'URLWithString:', [s]));
}

function makeNSUUID(process, uuidStr) {
  const c = cls(process, 'NSUUID');
  if (!c) return 0;
  const clean = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(uuidStr ?? '').trim())
    ? String(uuidStr).trim().toUpperCase()
    : ZERO_UUID;
  const alloc = ptrOf(msgSend(process, c, 'alloc'));
  const s = makeNSString(process, clean);
  const inst = ptrOf(msgSend(process, alloc, 'initWithUUIDString:', [s]));
  return inst ? autoreleaseObj(process, inst) : 0;
}

function makeNSError(process, domain, code, message, extraEntries = []) {
  const c = cls(process, 'NSError');
  if (!c) return 0;
  const entries = [['NSLocalizedDescription', makeNSString(process, message || 'Google Ads error')]];
  for (const [k, v] of extraEntries) {
    if (v) entries.push([k, v]);
  }
  const userInfo = makeNSDictionary(process, entries);
  const domStr = makeNSString(process, domain || ADS_DOMAIN);
  return ptrOf(msgSend(process, c, 'errorWithDomain:code:userInfo:', [domStr, BigInt(Math.trunc(Number(code) || 0)), userInfo]));
}

function parseHexColor(hex, fallback = 0x1a73e8) {
  if (typeof hex !== 'string') return fallback;
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  return m ? parseInt(m[1], 16) : fallback;
}

function makeUIColor(process, rgb, alpha = 1) {
  const c = cls(process, 'UIColor');
  if (!c) return 0;
  const r = ((rgb >> 16) & 0xff) / 255;
  const g = ((rgb >> 8) & 0xff) / 255;
  const b = (rgb & 0xff) / 255;
  return ptrOf(msgSend(process, c, 'colorWithRed:green:blue:alpha:', [], { floats: [r, g, b, alpha] }));
}

function makeUIFont(process, size, bold = false) {
  const c = cls(process, 'UIFont');
  if (!c) return 0;
  return ptrOf(msgSend(process, c, bold ? 'boldSystemFontOfSize:' : 'systemFontOfSize:', [], { floats: [size] }));
}

function setLayerStyle(process, view, { cornerRadius = 0, borderWidth = 0, borderRgb = null, borderAlpha = 1 } = {}) {
  const layer = ptrOf(msgSend(process, view, 'layer'));
  if (!layer) return;
  if (cornerRadius > 0) {
    msgSend(process, layer, 'setCornerRadius:', [], { floats: [cornerRadius] });
    msgSend(process, view, 'setClipsToBounds:', [1n]);
  }
  if (borderWidth > 0 && borderRgb !== null) {
    msgSend(process, layer, 'setBorderWidth:', [], { floats: [borderWidth] });
    const col = makeUIColor(process, borderRgb, borderAlpha);
    const cg = col ? ptrOf(msgSend(process, col, 'CGColor')) : 0;
    if (cg) msgSend(process, layer, 'setBorderColor:', [cg]);
  }
}

function makeUIView(process, x, y, w, h, bgRgb = null, bgAlpha = 1) {
  const c = cls(process, 'UIView');
  if (!c) return 0;
  const alloc = ptrOf(msgSend(process, c, 'alloc'));
  const v = ptrOf(msgSend(process, alloc, 'initWithFrame:', [], { floats: [x, y, w, h] }));
  if (!v) return 0;
  autoreleaseObj(process, v);
  if (bgRgb !== null) {
    const col = makeUIColor(process, bgRgb, bgAlpha);
    if (col) msgSend(process, v, 'setBackgroundColor:', [col]);
  }
  return v;
}

function makeUILabel(process, x, y, w, h, text, { size = 13, bold = false, colorRgb = 0x0f172a, bgRgb = null, align = 0, lines = 1, cornerRadius = 0 } = {}) {
  const c = cls(process, 'UILabel');
  if (!c) return 0;
  const alloc = ptrOf(msgSend(process, c, 'alloc'));
  const lbl = ptrOf(msgSend(process, alloc, 'initWithFrame:', [], { floats: [x, y, w, h] }));
  if (!lbl) return 0;
  autoreleaseObj(process, lbl);
  msgSend(process, lbl, 'setText:', [makeNSString(process, text)]);
  const font = makeUIFont(process, size, bold);
  if (font) msgSend(process, lbl, 'setFont:', [font]);
  const tc = makeUIColor(process, colorRgb, 1);
  if (tc) msgSend(process, lbl, 'setTextColor:', [tc]);
  if (bgRgb !== null) {
    const bg = makeUIColor(process, bgRgb, 1);
    if (bg) msgSend(process, lbl, 'setBackgroundColor:', [bg]);
  }
  if (align) msgSend(process, lbl, 'setTextAlignment:', [BigInt(align)]);
  if (lines !== 1) msgSend(process, lbl, 'setNumberOfLines:', [BigInt(lines)]);
  if (cornerRadius > 0) setLayerStyle(process, lbl, { cornerRadius });
  return lbl;
}

function makeUIButton(process, x, y, w, h, title, { size = 13, bold = true, titleRgb = 0xffffff, bgRgb = 0x1d4ed8, cornerRadius = 6, borderRgb = null } = {}) {
  const c = cls(process, 'UIButton');
  if (!c) return 0;
  const btn = ptrOf(msgSend(process, c, 'buttonWithType:', [0n])); // UIButtonTypeCustom
  if (!btn) return 0;
  msgSend(process, btn, 'setFrame:', [], { floats: [x, y, w, h] });
  msgSend(process, btn, 'setTitle:forState:', [makeNSString(process, title), 0n]);
  const tc = makeUIColor(process, titleRgb, 1);
  if (tc) msgSend(process, btn, 'setTitleColor:forState:', [tc, 0n]);
  const tl = ptrOf(msgSend(process, btn, 'titleLabel'));
  const font = makeUIFont(process, size, bold);
  if (tl && font) msgSend(process, tl, 'setFont:', [font]);
  if (bgRgb !== null) {
    const bg = makeUIColor(process, bgRgb, 1);
    if (bg) msgSend(process, btn, 'setBackgroundColor:', [bg]);
  }
  if (cornerRadius > 0 || borderRgb !== null) {
    setLayerStyle(process, btn, { cornerRadius, borderWidth: borderRgb !== null ? 1 : 0, borderRgb });
  }
  return btn;
}

function makeSyntheticUIImage(process, width, height, accentHex) {
  const syms = getSyms(process);
  if (!syms.UIGraphicsBeginImageContextWithOptions || !syms.UIGraphicsGetImageFromCurrentImageContext || !syms.UIGraphicsEndImageContext || !syms.UIRectFill) {
    return 0;
  }
  const w = Math.max(16, Math.min(640, Math.round(width)));
  const h = Math.max(16, Math.min(480, Math.round(height)));
  const accent = parseHexColor(accentHex, 0x1a73e8);
  try {
    // void UIGraphicsBeginImageContextWithOptions(CGSize size, BOOL opaque, CGFloat scale)
    // CGSize in d0..d1, opaque in x0, scale in d2
    callGuest(process, syms.UIGraphicsBeginImageContextWithOptions, [1n], { floats: [w, h, 1] });
    const bg = makeUIColor(process, 0x1e293b, 1);
    if (bg) msgSend(process, bg, 'setFill');
    callGuest(process, syms.UIRectFill, [], { floats: [0, 0, w, h] });

    const bar = makeUIColor(process, accent, 1);
    if (bar) msgSend(process, bar, 'setFill');
    callGuest(process, syms.UIRectFill, [], { floats: [0, 0, w, Math.max(6, Math.round(h * 0.22))] });

    const card = makeUIColor(process, 0x334155, 1);
    if (card) msgSend(process, card, 'setFill');
    const pad = Math.max(4, Math.round(Math.min(w, h) * 0.12));
    callGuest(process, syms.UIRectFill, [], { floats: [pad, Math.round(h * 0.34), Math.max(4, w - pad * 2), Math.max(4, Math.round(h * 0.42))] });

    const pill = makeUIColor(process, 0x60a5fa, 1);
    if (pill) msgSend(process, pill, 'setFill');
    callGuest(process, syms.UIRectFill, [], { floats: [pad + 4, Math.round(h * 0.46), Math.max(4, Math.round((w - pad * 2) * 0.55)), Math.max(3, Math.round(h * 0.14))] });

    const img = ptrOf(callGuest(process, syms.UIGraphicsGetImageFromCurrentImageContext, []));
    callGuest(process, syms.UIGraphicsEndImageContext, []);
    return img;
  } catch {
    try { callGuest(process, syms.UIGraphicsEndImageContext, []); } catch { /* ignore */ }
    return 0;
  }
}

function findActiveWindow(process, rootViewController = 0) {
  const rvc = ptrOf(rootViewController);
  if (rvc && respondsTo(process, rvc, 'view')) {
    const rv = ptrOf(msgSend(process, rvc, 'view'));
    const w = rv && respondsTo(process, rv, 'window') ? ptrOf(msgSend(process, rv, 'window')) : 0;
    if (w) return w;
  }
  const appCls = cls(process, 'UIApplication');
  if (!appCls) return 0;
  const app = ptrOf(msgSend(process, appCls, 'sharedApplication'));
  if (!app) return 0;
  const kw = ptrOf(msgSend(process, app, 'keyWindow'));
  if (kw) return kw;
  const wins = ptrOf(msgSend(process, app, 'windows'));
  if (wins) {
    const count = Number(msgSend(process, wins, 'count'));
    if (count > 0) return ptrOf(msgSend(process, wins, 'objectAtIndex:', [BigInt(count - 1)]));
  }
  return 0;
}

// ---- SDK detection & Info.plist parsing ----------------------------------------------------------------------------

function readBundleInfoPlist(process) {
  try {
    const mainPath = process?.dyld?.main?.path;
    const vfs = process?.ctx?.vfs;
    if (!mainPath || typeof vfs !== 'function') return null;
    const dir = mainPath.slice(0, mainPath.lastIndexOf('/'));
    const raw = vfs(`${dir}/Info.plist`);
    if (!raw) return null;
    const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
    return parsePlist(bytes);
  } catch {
    return null;
  }
}

/** Detects whether the loaded iOS process contains Google Mobile Ads SDK ObjC classes and reads GADApplicationIdentifier. */
export function detectGoogleAdsSdk(process) {
  if (!process?.dyld) return { detected: false, appId: null, classes: [] };
  const classes = [];
  for (const name of SDK_DETECTION_CLASSES) {
    if (cls(process, name)) classes.push(name);
  }
  const plist = readBundleInfoPlist(process);
  const appId = typeof plist?.GADApplicationIdentifier === 'string' && plist.GADApplicationIdentifier.trim()
    ? plist.GADApplicationIdentifier.trim()
    : null;
  return { detected: classes.length > 0, appId, classes };
}

// ---- Engine state & transparent logging ----------------------------------------------------------------------------

function createEngineState(process, config) {
  const info = detectGoogleAdsSdk(process);
  return {
    sdkDetected: info.detected,
    detectedClasses: info.classes,
    appId: info.appId,
    config: sanitizeAdsConfig(config, { defaultEnabled: false }),
    installed: false,
    installedHooks: [],
    dynClasses: new Map(),
    initialized: false,
    initStatusPtr: 0,
    initStatusSummary: null,
    requestConfigPtr: 0,
    requestConfigSummary: {
      tagForChildDirectedTreatment: -1,
      tagForUnderAgeOfConsent: -1,
      maxAdContentRating: null,
      testDeviceIds: [],
      appVolume: 1,
      appMuted: false,
    },
    seq: 0,
    attempts: new Map(),
    consumedOnce: new Set(),
    unitStats: new Map(),
    counters: {
      inits: 0, loads: 0, fills: 0, failures: 0,
      impressions: 0, clicks: 0, rewards: 0, paidEvents: 0, paidTotalMicros: 0,
    },
    events: [],
    nextTimerId: 1,
    timers: new Map(),
    timerEntry: 0,
    // ObjC object pointer -> JS metadata
    sharedMobileAdsPtr: 0,
    requests: new Map(),
    banners: new Map(),
    adObjects: new Map(),
    loaders: new Map(),
    nativeViews: new Map(),
    mediaViews: new Map(),
    dynData: new Map(),       // ptr -> payload for LabGAD* dynamic instances
    actionTargets: new Map(), // ptr -> () => void
    activeBannerPtr: 0,
    activeNativePtr: 0,
    activeFullscreen: null,
    activeInspector: null,
    lastLoadedByFormat: { interstitial: 0, rewarded: 0, rewardedInterstitial: 0, appOpen: 0 },
    nsObjectDeallocImp: 0,
    uiviewInitWithFrameImp: 0,
    uiviewInitWithCoderImp: 0,
    uiviewLayoutSubviewsImp: 0,
    uiviewDeallocImp: 0,
    stateNotifyPending: false,
  };
}

function getEngineState(process) {
  return process?.[STATE_KEY] ?? null;
}

function logAd(process, message, type = 'info') {
  try {
    process.ctx?.osLog?.({ type, subsystem: ADS_DOMAIN, category: 'GoogleAdsEngine', message });
  } catch { /* ignore */ }
}

function notifyState(process) {
  const fn = process?.onAdsStateChange;
  if (typeof fn !== 'function') return;
  try { fn(describeAdsState(process)); } catch { /* ignore */ }
}

function requestRedraw(process) {
  try { process?.onAdsRedraw?.(); } catch { /* ignore */ }
}

function recordEvent(process, engine, ev) {
  const entry = {
    seq: ++engine.seq,
    atMs: Math.round(process.now?.() ?? 0),
    ...ev,
  };
  engine.events.push(entry);
  if (engine.events.length > MAX_EVENTS) engine.events.shift();
  const detail = ev.detail ? ` (${ev.detail})` : '';
  const unit = ev.adUnitId ? ` unit=${ev.adUnitId}` : '';
  const fmt = ev.format ? ` [${ev.format}]` : '';
  logAd(process, `${ev.kind}${fmt}${unit}${detail}`);
  notifyState(process);
  return entry;
}

function touchUnitStats(engine, format, adUnitId, { load = false, fill = false, failure = false } = {}) {
  const key = adUnitId || '(default)';
  let rec = engine.unitStats.get(key);
  if (!rec) {
    rec = { adUnitId: key, format, loads: 0, fills: 0, failures: 0, lastAt: 0 };
    engine.unitStats.set(key, rec);
  }
  if (format) rec.format = format;
  if (load) rec.loads++;
  if (fill) rec.fills++;
  if (failure) rec.failures++;
  rec.lastAt = Date.now();
}

function nextAttempt(engine, format, adUnitId) {
  const k = `${format}|${adUnitId}`;
  const n = engine.attempts.get(k) ?? 0;
  engine.attempts.set(k, n + 1);
  return n;
}

// ---- Guest-clock main-queue timer scheduling -----------------------------------------------------------------------

function ensureTimerEntry(process, engine) {
  if (engine.timerEntry) return engine.timerEntry;
  engine.timerEntry = process.hostEntry('google-ads:timer', (proc, cpu) => {
    const token = Number(cpu.x[0]);
    const rec = engine.timers.get(token);
    engine.timers.delete(token);
    if (!rec || rec.cancelled) return 0n;
    rec.fn(proc);
    requestRedraw(proc);
    notifyState(proc);
    return 0n;
  });
  return engine.timerEntry;
}

function scheduleGuest(process, engine, delayMs, fn) {
  const syms = getSyms(process);
  const mainQ = process.ctx?.mainQueue ?? syms.dispatch_main_q;
  const entry = ensureTimerEntry(process, engine);
  const token = engine.nextTimerId++;
  engine.timers.set(token, { cancelled: false, fn });
  const ms = Math.max(0, Math.round(Number(delayMs) || 0));
  if (!mainQ || (!syms.dispatch_async_f && !syms.dispatch_after_f)) {
    // Fallback if libdispatch main queue is unavailable
    engine.timers.delete(token);
    fn(process);
    return token;
  }
  if (ms <= 0 && syms.dispatch_async_f) {
    callGuest(process, syms.dispatch_async_f, [BigInt(mainQ), BigInt(token), BigInt(entry)]);
  } else if (syms.dispatch_after_f && syms.dispatch_time) {
    const when = callGuest(process, syms.dispatch_time, [0n, BigInt(ms) * 1000000n]);
    callGuest(process, syms.dispatch_after_f, [BigInt.asUintN(64, when), BigInt(mainQ), BigInt(token), BigInt(entry)]);
  } else if (syms.dispatch_async_f) {
    callGuest(process, syms.dispatch_async_f, [BigInt(mainQ), BigInt(token), BigInt(entry)]);
  }
  return token;
}

function cancelGuest(engine, token) {
  if (!token) return;
  const rec = engine.timers.get(token);
  if (rec) {
    rec.cancelled = true;
    engine.timers.delete(token);
  }
}

function cancelAllTimers(engine) {
  for (const rec of engine.timers.values()) rec.cancelled = true;
  engine.timers.clear();
}

// ---- Dynamic Objective-C helper classes (LabGAD*) & method hooking -------------------------------------------------

function ensureBaseImps(process, engine) {
  const syms = getSyms(process);
  if (!engine.nsObjectDeallocImp) {
    const nsObj = cls(process, 'NSObject');
    const m = nsObj ? ptrOf(callGuest(process, syms.class_getInstanceMethod, [BigInt(nsObj), BigInt(sel(process, 'dealloc'))])) : 0;
    if (m) engine.nsObjectDeallocImp = ptrOf(callGuest(process, syms.method_getImplementation, [BigInt(m)]));
  }
  const uiview = cls(process, 'UIView');
  if (uiview && !engine.uiviewInitWithFrameImp) {
    const getImp = (sName) => {
      const m = ptrOf(callGuest(process, syms.class_getInstanceMethod, [BigInt(uiview), BigInt(sel(process, sName))]));
      return m ? ptrOf(callGuest(process, syms.method_getImplementation, [BigInt(m)])) : 0;
    };
    engine.uiviewInitWithFrameImp = getImp('initWithFrame:');
    engine.uiviewInitWithCoderImp = getImp('initWithCoder:');
    engine.uiviewLayoutSubviewsImp = getImp('layoutSubviews');
    engine.uiviewDeallocImp = getImp('dealloc');
  }
}

function hookMethod(process, engine, clsName, selName, typeEnc, isClassMethod, handler) {
  const syms = getSyms(process);
  const targetCls = isClassMethod ? metaCls(process, clsName) : cls(process, clsName);
  if (!targetCls || !syms.class_getInstanceMethod || !syms.method_setImplementation || !syms.class_addMethod) return false;
  const s = sel(process, selName);
  if (!s) return false;
  const m = ptrOf(callGuest(process, syms.class_getInstanceMethod, [BigInt(targetCls), BigInt(s)]));
  const superCls = ptrOf(callGuest(process, syms.class_getSuperclass, [BigInt(targetCls)]));
  const superM = superCls ? ptrOf(callGuest(process, syms.class_getInstanceMethod, [BigInt(superCls), BigInt(s)])) : 0;
  let origImp = 0;
  if (m && m !== superM) {
    origImp = ptrOf(callGuest(process, syms.method_getImplementation, [BigInt(m)]));
    const stub = process.hostEntry(`ads:${clsName}${isClassMethod ? '+' : '-'}${selName}`, (proc, cpu) => handler(proc, cpu, origImp));
    callGuest(process, syms.method_setImplementation, [BigInt(m), BigInt(stub)]);
    engine.installedHooks.push({ kind: 'replace', method: m, origImp });
    return true;
  }
  origImp = superM ? ptrOf(callGuest(process, syms.method_getImplementation, [BigInt(superM)])) : 0;
  const stub = process.hostEntry(`ads:${clsName}${isClassMethod ? '+' : '-'}${selName}`, (proc, cpu) => handler(proc, cpu, origImp));
  const enc = typeEncPtr(process, typeEnc);
  callGuest(process, syms.class_addMethod, [BigInt(targetCls), BigInt(s), BigInt(stub), BigInt(enc)]);
  const addedM = ptrOf(callGuest(process, syms.class_getInstanceMethod, [BigInt(targetCls), BigInt(s)]));
  if (addedM) engine.installedHooks.push({ kind: 'added', method: addedM, origImp });
  return true;
}

function uninstallHooks(process, engine) {
  const syms = getSyms(process);
  const noop = process.hostEntry('ads:noop', () => 0n);
  for (const h of engine.installedHooks) {
    if (h.method && syms.method_setImplementation) {
      try {
        callGuest(process, syms.method_setImplementation, [BigInt(h.method), BigInt(h.origImp || noop)]);
      } catch { /* ignore */ }
    }
  }
  engine.installedHooks.length = 0;
  engine.installed = false;
}

function defineDynamicClass(process, engine, name, superClassName, methods) {
  if (engine.dynClasses.has(name)) return engine.dynClasses.get(name);
  const existing = cls(process, name);
  if (existing) {
    engine.dynClasses.set(name, existing);
    return existing;
  }
  const syms = getSyms(process);
  const superCls = (superClassName && cls(process, superClassName)) || cls(process, 'NSObject');
  if (!superCls || !syms.objc_allocateClassPair || !syms.objc_registerClassPair) return 0;
  const nameCstr = process.allocString(name);
  let pair = 0;
  try {
    pair = ptrOf(callGuest(process, syms.objc_allocateClassPair, [BigInt(superCls), BigInt(nameCstr), 0n]));
  } finally {
    process.free(nameCstr);
  }
  if (!pair) return 0;

  const add = (selName, enc, fn) => {
    const s = sel(process, selName);
    const stub = process.hostEntry(`ads:${name}-${selName}`, fn);
    callGuest(process, syms.class_addMethod, [BigInt(pair), BigInt(s), BigInt(stub), BigInt(typeEncPtr(process, enc))]);
  };

  // Safe -init and -dealloc that bypass superclass private ivars (we store all state in JS maps)
  add('init', '@16@0:8', (_p, cpu) => cpu.x[0]);
  add('dealloc', 'v16@0:8', (p, cpu) => {
    const self = ptrOf(cpu.x[0]);
    const ad = engine.adObjects.get(self);
    if (ad) {
      if (ad.paidHandler) releaseBlock(p, ad.paidHandler);
      if (ad.responseInfoPtr) releaseObj(p, ad.responseInfoPtr);
      if (ad.rewardPtr) releaseObj(p, ad.rewardPtr);
      if (ad.iconPtr) releaseObj(p, ad.iconPtr);
      if (ad.mediaContentPtr) releaseObj(p, ad.mediaContentPtr);
      if (ad.imagesPtr) releaseObj(p, ad.imagesPtr);
      if (ad.muteReasonsPtr) releaseObj(p, ad.muteReasonsPtr);
      engine.adObjects.delete(self);
      if (engine.activeNativePtr === self) engine.activeNativePtr = 0;
    }
    const dd = engine.dynData.get(self);
    if (dd) {
      if (dd.ownedObjs) for (const o of dd.ownedObjs) releaseObj(p, o);
      engine.dynData.delete(self);
    }
    engine.actionTargets.delete(self);
    if (engine.nsObjectDeallocImp) {
      cpu.jumpTo = engine.nsObjectDeallocImp;
      return undefined;
    }
    return 0n;
  });

  for (const [selName, enc, fn] of methods) add(selName, enc, fn);
  callGuest(process, syms.objc_registerClassPair, [BigInt(pair)]);
  engine.dynClasses.set(name, pair);
  return pair;
}

function allocDynamic(process, engine, className, payload = {}) {
  const syms = getSyms(process);
  const c = engine.dynClasses.get(className);
  if (!c || !syms.class_createInstance) return 0;
  const inst = ptrOf(callGuest(process, syms.class_createInstance, [BigInt(c), 0n]));
  if (!inst) return 0;
  engine.dynData.set(inst, payload);
  return inst;
}

function makeActionTarget(process, engine, callback) {
  const inst = allocDynamic(process, engine, 'LabGADActionTarget', {});
  if (!inst) return 0;
  engine.actionTargets.set(inst, callback);
  return inst; // retained +1 (caller keeps it alive until teardown)
}

function registerDynamicClasses(process, engine) {
  ensureBaseImps(process, engine);
  const dataOf = (cpu) => engine.dynData.get(ptrOf(cpu.x[0])) ?? {};
  const adOf = (cpu) => engine.adObjects.get(ptrOf(cpu.x[0])) ?? null;

  // LabGADActionTarget: handles UIButton / UITapGestureRecognizer taps
  defineDynamicClass(process, engine, 'LabGADActionTarget', 'NSObject', [
    ['handleTap:', 'v24@0:8@16', (p, cpu) => {
      const fn = engine.actionTargets.get(ptrOf(cpu.x[0]));
      if (fn) fn(p);
      return 0n;
    }],
  ]);

  // LabGADAdapterStatus
  defineDynamicClass(process, engine, 'LabGADAdapterStatus', 'GADAdapterStatus', [
    ['state', 'q16@0:8', (_p, cpu) => BigInt(dataOf(cpu).state ?? 1)],
    ['description', '@16@0:8', (p, cpu) => BigInt(makeNSString(p, dataOf(cpu).description ?? 'Ready'))],
    ['latency', 'd16@0:8', (_p, cpu) => ({ double: Number(dataOf(cpu).latency ?? 0) })],
  ]);

  // LabGADInitializationStatus
  defineDynamicClass(process, engine, 'LabGADInitializationStatus', 'GADInitializationStatus', [
    ['adapterStatusesByClassName', '@16@0:8', (p, cpu) => BigInt(dataOf(cpu).adapterMapPtr || makeNSDictionary(p, []))],
  ]);

  // LabGADRequestConfiguration
  defineDynamicClass(process, engine, 'LabGADRequestConfiguration', 'GADRequestConfiguration', [
    ['maxAdContentRating', '@16@0:8', (p) => BigInt(engine.requestConfigSummary.maxAdContentRating ? makeNSString(p, engine.requestConfigSummary.maxAdContentRating) : 0)],
    ['setMaxAdContentRating:', 'v24@0:8@16', (p, cpu) => { engine.requestConfigSummary.maxAdContentRating = readNSString(p, cpu.x[2]); notifyState(p); return 0n; }],
    ['testDeviceIdentifiers', '@16@0:8', (p) => BigInt(makeNSArray(p, engine.requestConfigSummary.testDeviceIds.map((id) => makeNSString(p, id))))],
    ['setTestDeviceIdentifiers:', 'v24@0:8@16', (p, cpu) => {
      const arr = ptrOf(cpu.x[2]);
      const out = [];
      if (arr && respondsTo(p, arr, 'count')) {
        const count = Math.min(64, Number(msgSend(p, arr, 'count')));
        for (let i = 0; i < count; i++) {
          const s = readNSString(p, msgSend(p, arr, 'objectAtIndex:', [BigInt(i)]));
          if (s) out.push(s);
        }
      }
      engine.requestConfigSummary.testDeviceIds = out;
      notifyState(p);
      return 0n;
    }],
    ['tagForChildDirectedTreatment', '@16@0:8', (p) => BigInt(engine.requestConfigSummary.tagForChildDirectedTreatment < 0 ? 0 : makeNSNumberBool(p, engine.requestConfigSummary.tagForChildDirectedTreatment > 0))],
    ['setTagForChildDirectedTreatment:', 'v24@0:8@16', (p, cpu) => {
      const num = ptrOf(cpu.x[2]);
      engine.requestConfigSummary.tagForChildDirectedTreatment = num ? (Number(msgSend(p, num, 'boolValue')) ? 1 : 0) : -1;
      notifyState(p);
      return 0n;
    }],
    ['tagForChildDirectedTreatment:', 'v20@0:8B16', (p, cpu) => {
      engine.requestConfigSummary.tagForChildDirectedTreatment = Number(cpu.x[2]) ? 1 : 0;
      notifyState(p);
      return 0n;
    }],
    ['tagForUnderAgeOfConsent', '@16@0:8', (p) => BigInt(engine.requestConfigSummary.tagForUnderAgeOfConsent < 0 ? 0 : makeNSNumberBool(p, engine.requestConfigSummary.tagForUnderAgeOfConsent > 0))],
    ['setTagForUnderAgeOfConsent:', 'v24@0:8@16', (p, cpu) => {
      const num = ptrOf(cpu.x[2]);
      engine.requestConfigSummary.tagForUnderAgeOfConsent = num ? (Number(msgSend(p, num, 'boolValue')) ? 1 : 0) : -1;
      notifyState(p);
      return 0n;
    }],
    ['tagForUnderAgeOfConsent:', 'v20@0:8B16', (p, cpu) => {
      engine.requestConfigSummary.tagForUnderAgeOfConsent = Number(cpu.x[2]) ? 1 : 0;
      notifyState(p);
      return 0n;
    }],
    ['publisherPrivacyPersonalizationState', 'q16@0:8', () => BigInt(engine.requestConfigSummary.personalizationState ?? 0)],
    ['setPublisherPrivacyPersonalizationState:', 'v24@0:8q16', (_p, cpu) => { engine.requestConfigSummary.personalizationState = Number(BigInt.asIntN(64, cpu.x[2])); return 0n; }],
  ]);

  // LabGADAdValue
  defineDynamicClass(process, engine, 'LabGADAdValue', 'GADAdValue', [
    ['value', '@16@0:8', (p, cpu) => {
      const micros = Number(dataOf(cpu).micros ?? 0);
      return BigInt(makeNSDecimalNumber(p, (micros / 1_000_000).toFixed(6)));
    }],
    ['currencyCode', '@16@0:8', (p, cpu) => BigInt(makeNSString(p, dataOf(cpu).currency ?? 'USD'))],
    ['precision', 'q16@0:8', (_p, cpu) => BigInt(dataOf(cpu).precision ?? 1)],
  ]);

  // LabGADAdReward
  defineDynamicClass(process, engine, 'LabGADAdReward', 'GADAdReward', [
    ['amount', '@16@0:8', (p, cpu) => BigInt(makeNSDecimalNumber(p, String(dataOf(cpu).amount ?? 0)))],
    ['type', '@16@0:8', (p, cpu) => BigInt(makeNSString(p, dataOf(cpu).type ?? 'coins'))],
  ]);

  // LabGADAdNetworkResponseInfo
  defineDynamicClass(process, engine, 'LabGADAdNetworkResponseInfo', 'GADAdNetworkResponseInfo', [
    ['adNetworkClassName', '@16@0:8', (p, cpu) => BigInt(makeNSString(p, dataOf(cpu).adapterName ?? 'GADMAdapterGoogleAdMobAds'))],
    ['adSourceName', '@16@0:8', (p, cpu) => BigInt(makeNSString(p, dataOf(cpu).adSourceName ?? 'Google AdMob (Test Engine)'))],
    ['adSourceID', '@16@0:8', (p, cpu) => BigInt(makeNSString(p, '5450213213286189855'))],
    ['adSourceInstanceName', '@16@0:8', (p, cpu) => BigInt(makeNSString(p, 'iOS Browser Lab Test Instance'))],
    ['adSourceInstanceID', '@16@0:8', (p, cpu) => BigInt(makeNSString(p, 'lab-instance-1'))],
    ['latency', 'd16@0:8', (_p, cpu) => ({ double: (Number(dataOf(cpu).latencyMs ?? 0)) / 1000 })],
    ['error', '@16@0:8', (_p, cpu) => BigInt(dataOf(cpu).errorPtr ?? 0)],
    ['adUnitMapping', '@16@0:8', (p) => BigInt(makeNSDictionary(p, []))],
    ['dictionaryRepresentation', '@16@0:8', (p, cpu) => {
      const d = dataOf(cpu);
      return BigInt(makeNSDictionary(p, [
        ['Ad Network Class Name', makeNSString(p, d.adapterName ?? 'GADMAdapterGoogleAdMobAds')],
        ['Ad Source Name', makeNSString(p, d.adSourceName ?? 'Google AdMob (Test Engine)')],
        ['Latency', makeNSNumberDouble(p, (Number(d.latencyMs ?? 0)) / 1000)],
      ]));
    }],
    ['description', '@16@0:8', (p, cpu) => {
      const d = dataOf(cpu);
      return BigInt(makeNSString(p, `GADAdNetworkResponseInfo(${d.adapterName ?? 'GADMAdapterGoogleAdMobAds'}, latency=${d.latencyMs ?? 0}ms)`));
    }],
  ]);

  // LabGADResponseInfo
  defineDynamicClass(process, engine, 'LabGADResponseInfo', 'GADResponseInfo', [
    ['responseIdentifier', '@16@0:8', (p, cpu) => BigInt(makeNSString(p, dataOf(cpu).responseId ?? ''))],
    ['loadedAdNetworkResponseInfo', '@16@0:8', (_p, cpu) => BigInt(dataOf(cpu).loadedNetPtr ?? 0)],
    ['adNetworkInfoArray', '@16@0:8', (p, cpu) => {
      const d = dataOf(cpu);
      return BigInt(makeNSArray(p, d.netPtr ? [d.netPtr] : []));
    }],
    ['extrasDictionary', '@16@0:8', (p, cpu) => BigInt(makeNSDictionary(p, [
      ['lab_engine', makeNSString(p, 'ios-browser-lab')],
      ['lab_preset', makeNSString(p, dataOf(cpu).preset ?? 'fill')],
    ]))],
    ['dictionaryRepresentation', '@16@0:8', (p, cpu) => {
      const d = dataOf(cpu);
      return BigInt(makeNSDictionary(p, [
        ['Response ID', makeNSString(p, d.responseId ?? '')],
        ['Network Adapter', makeNSString(p, d.adapterName ?? 'GADMAdapterGoogleAdMobAds')],
      ]));
    }],
    ['description', '@16@0:8', (p, cpu) => {
      const d = dataOf(cpu);
      return BigInt(makeNSString(p, `GADResponseInfo(id=${d.responseId ?? ''}, adapter=${d.adapterName ?? 'GADMAdapterGoogleAdMobAds'})`));
    }],
  ]);

  // Common full-screen ad methods
  const fsMethods = ({ hasReward = false, hasAppEvent = false } = {}) => {
    const methods = [
      ['adUnitID', '@16@0:8', (p, cpu) => BigInt(makeNSString(p, adOf(cpu)?.adUnitId ?? ''))],
      ['fullScreenContentDelegate', '@16@0:8', (_p, cpu) => BigInt(adOf(cpu)?.delegate ?? 0)],
      ['setFullScreenContentDelegate:', 'v24@0:8@16', (_p, cpu) => {
        const st = adOf(cpu); if (st) st.delegate = ptrOf(cpu.x[2]); return 0n;
      }],
      ['paidEventHandler', '@?16@0:8', (_p, cpu) => BigInt(adOf(cpu)?.paidHandler ?? 0)],
      ['setPaidEventHandler:', 'v24@0:8@?16', (p, cpu) => {
        const st = adOf(cpu);
        if (!st) return 0n;
        if (st.paidHandler) releaseBlock(p, st.paidHandler);
        st.paidHandler = copyBlock(p, cpu.x[2]);
        return 0n;
      }],
      ['responseInfo', '@16@0:8', (_p, cpu) => BigInt(adOf(cpu)?.responseInfoPtr ?? 0)],
      ['placementID', 'q16@0:8', (_p, cpu) => BigInt(adOf(cpu)?.placementId ?? 0)],
      ['setPlacementID:', 'v24@0:8q16', (_p, cpu) => {
        const st = adOf(cpu); if (st) st.placementId = Number(BigInt.asIntN(64, cpu.x[2])); return 0n;
      }],
      ['canPresentFromRootViewController:error:', 'B32@0:8@16^@24', (p, cpu) => {
        const st = adOf(cpu);
        const errOutPtr = ptrOf(cpu.x[3]);
        const check = canPresentFullScreen(p, engine, st);
        if (!check.ok) {
          if (errOutPtr) p.memory.writePtr(errOutPtr, check.errorPtr);
          return 0n;
        }
        return 1n;
      }],
    ];
    if (hasAppEvent) {
      methods.push(
        ['appEventDelegate', '@16@0:8', (_p, cpu) => BigInt(adOf(cpu)?.appEventDelegate ?? 0)],
        ['setAppEventDelegate:', 'v24@0:8@16', (_p, cpu) => {
          const st = adOf(cpu); if (st) st.appEventDelegate = ptrOf(cpu.x[2]); return 0n;
        }],
      );
    }
    if (hasReward) {
      methods.push(
        ['adReward', '@16@0:8', (_p, cpu) => BigInt(adOf(cpu)?.rewardPtr ?? 0)],
        ['adMetadata', '@16@0:8', (p) => BigInt(makeNSDictionary(p, []))],
        ['adMetadataDelegate', '@16@0:8', (_p, cpu) => BigInt(adOf(cpu)?.metadataDelegate ?? 0)],
        ['setAdMetadataDelegate:', 'v24@0:8@16', (_p, cpu) => {
          const st = adOf(cpu); if (st) st.metadataDelegate = ptrOf(cpu.x[2]); return 0n;
        }],
        ['serverSideVerificationOptions', '@16@0:8', (_p, cpu) => BigInt(adOf(cpu)?.ssvOptions ?? 0)],
        ['setServerSideVerificationOptions:', 'v24@0:8@16', (_p, cpu) => {
          const st = adOf(cpu); if (st) st.ssvOptions = ptrOf(cpu.x[2]); return 0n;
        }],
        ['presentFromRootViewController:userDidEarnRewardHandler:', 'v32@0:8@16@?24', (p, cpu) => {
          showFullScreenAd(p, engine, ptrOf(cpu.x[0]), ptrOf(cpu.x[2]), ptrOf(cpu.x[3]));
          return 0n;
        }],
      );
    } else {
      methods.push(
        ['presentFromRootViewController:', 'v24@0:8@16', (p, cpu) => {
          showFullScreenAd(p, engine, ptrOf(cpu.x[0]), ptrOf(cpu.x[2]), 0);
          return 0n;
        }],
      );
    }
    return methods;
  };

  defineDynamicClass(process, engine, 'LabGADInterstitialAd', cls(process, 'GAMInterstitialAd') ? 'GAMInterstitialAd' : 'GADInterstitialAd', fsMethods({ hasAppEvent: true }));
  defineDynamicClass(process, engine, 'LabGADRewardedAd', 'GADRewardedAd', fsMethods({ hasReward: true }));
  defineDynamicClass(process, engine, 'LabGADRewardedInterstitialAd', 'GADRewardedInterstitialAd', fsMethods({ hasReward: true }));
  defineDynamicClass(process, engine, 'LabGADAppOpenAd', 'GADAppOpenAd', fsMethods({}));

  // Native ad helper classes
  defineDynamicClass(process, engine, 'LabGADNativeAdImage', 'GADNativeAdImage', [
    ['image', '@16@0:8', (_p, cpu) => BigInt(dataOf(cpu).imagePtr ?? 0)],
    ['imageURL', '@16@0:8', (p, cpu) => BigInt(makeNSURL(p, dataOf(cpu).url ?? 'https://ads.ios-browser-lab.invalid/image.png'))],
    ['scale', 'd16@0:8', (_p, cpu) => ({ double: Number(dataOf(cpu).scale ?? 1) })],
  ]);

  defineDynamicClass(process, engine, 'LabGADVideoController', 'GADVideoController', [
    ['delegate', '@16@0:8', (_p, cpu) => BigInt(dataOf(cpu).delegate ?? 0)],
    ['setDelegate:', 'v24@0:8@16', (_p, cpu) => { dataOf(cpu).delegate = ptrOf(cpu.x[2]); return 0n; }],
    ['hasVideoContent', 'B16@0:8', () => 0n],
    ['aspectRatio', 'd16@0:8', (_p, cpu) => ({ double: Number(dataOf(cpu).aspectRatio ?? 1.78) })],
    ['play', 'v16@0:8', () => 0n],
    ['pause', 'v16@0:8', () => 0n],
    ['stop', 'v16@0:8', () => 0n],
    ['setMute:', 'v20@0:8B16', () => 0n],
  ]);

  defineDynamicClass(process, engine, 'LabGADMediaContent', 'GADMediaContent', [
    ['aspectRatio', 'd16@0:8', (_p, cpu) => ({ double: Number(dataOf(cpu).aspectRatio ?? 1.78) })],
    ['duration', 'd16@0:8', () => ({ double: 0 })],
    ['currentTime', 'd16@0:8', () => ({ double: 0 })],
    ['hasVideoContent', 'B16@0:8', () => 0n],
    ['mainImage', '@16@0:8', (_p, cpu) => BigInt(dataOf(cpu).imagePtr ?? 0)],
    ['setMainImage:', 'v24@0:8@16', (p, cpu) => {
      const d = dataOf(cpu);
      const next = ptrOf(cpu.x[2]);
      if (d.imagePtr) releaseObj(p, d.imagePtr);
      d.imagePtr = next ? retainObj(p, next) : 0;
      return 0n;
    }],
    ['videoController', '@16@0:8', (_p, cpu) => BigInt(dataOf(cpu).videoControllerPtr ?? 0)],
  ]);

  defineDynamicClass(process, engine, 'LabGADMuteThisAdReason', 'GADMuteThisAdReason', [
    ['reasonDescription', '@16@0:8', (p, cpu) => BigInt(makeNSString(p, dataOf(cpu).reason ?? 'Ad was inappropriate'))],
  ]);

  // LabGADNativeAd
  defineDynamicClass(process, engine, 'LabGADNativeAd', 'GADNativeAd', [
    ['headline', '@16@0:8', (p, cpu) => BigInt(makeNSString(p, adOf(cpu)?.plan?.creative?.headline ?? 'Sample Native Ad'))],
    ['body', '@16@0:8', (p, cpu) => BigInt(makeNSString(p, adOf(cpu)?.plan?.creative?.body ?? ''))],
    ['callToAction', '@16@0:8', (p, cpu) => BigInt(makeNSString(p, adOf(cpu)?.plan?.creative?.cta ?? 'Install'))],
    ['advertiser', '@16@0:8', (p, cpu) => BigInt(makeNSString(p, adOf(cpu)?.plan?.creative?.advertiser ?? 'Google Ads Test'))],
    ['store', '@16@0:8', (p, cpu) => BigInt(makeNSString(p, adOf(cpu)?.plan?.creative?.store ?? 'App Store'))],
    ['price', '@16@0:8', (p, cpu) => BigInt(makeNSString(p, adOf(cpu)?.plan?.creative?.price ?? 'FREE'))],
    ['starRating', '@16@0:8', (p, cpu) => BigInt(makeNSDecimalNumber(p, String(adOf(cpu)?.plan?.creative?.starRating ?? 4.5)))],
    ['icon', '@16@0:8', (_p, cpu) => BigInt(adOf(cpu)?.iconPtr ?? 0)],
    ['images', '@16@0:8', (_p, cpu) => BigInt(adOf(cpu)?.imagesPtr ?? 0)],
    ['mediaContent', '@16@0:8', (_p, cpu) => BigInt(adOf(cpu)?.mediaContentPtr ?? 0)],
    ['muteThisAdReasons', '@16@0:8', (_p, cpu) => BigInt(adOf(cpu)?.muteReasonsPtr ?? 0)],
    ['isCustomMuteThisAdEnabled', 'B16@0:8', (_p, cpu) => BigInt(adOf(cpu)?.plan?.creative?.customMute !== false ? 1 : 0)],
    ['muteThisAdWithReason:', 'v24@0:8@16', (p, cpu) => {
      const st = adOf(cpu);
      if (!st) return 0n;
      const reasonPtr = ptrOf(cpu.x[2]);
      const desc = reasonPtr && respondsTo(p, reasonPtr, 'reasonDescription')
        ? (readNSString(p, msgSend(p, reasonPtr, 'reasonDescription')) ?? 'Muted')
        : 'Muted';
      st.muted = true;
      recordEvent(p, engine, { kind: 'mute', format: 'native', adUnitId: st.adUnitId, detail: desc });
      if (st.delegate && respondsTo(p, st.delegate, 'nativeAdIsMuted:')) {
        msgSend(p, st.delegate, 'nativeAdIsMuted:', [ptrOf(cpu.x[0])]);
      }
      return 0n;
    }],
    ['delegate', '@16@0:8', (_p, cpu) => BigInt(adOf(cpu)?.delegate ?? 0)],
    ['setDelegate:', 'v24@0:8@16', (_p, cpu) => { const st = adOf(cpu); if (st) st.delegate = ptrOf(cpu.x[2]); return 0n; }],
    ['rootViewController', '@16@0:8', (_p, cpu) => BigInt(adOf(cpu)?.rootViewController ?? 0)],
    ['setRootViewController:', 'v24@0:8@16', (_p, cpu) => { const st = adOf(cpu); if (st) st.rootViewController = ptrOf(cpu.x[2]); return 0n; }],
    ['paidEventHandler', '@?16@0:8', (_p, cpu) => BigInt(adOf(cpu)?.paidHandler ?? 0)],
    ['setPaidEventHandler:', 'v24@0:8@?16', (p, cpu) => {
      const st = adOf(cpu);
      if (!st) return 0n;
      if (st.paidHandler) releaseBlock(p, st.paidHandler);
      st.paidHandler = copyBlock(p, cpu.x[2]);
      return 0n;
    }],
    ['responseInfo', '@16@0:8', (_p, cpu) => BigInt(adOf(cpu)?.responseInfoPtr ?? 0)],
    ['extraAssets', '@16@0:8', (p) => BigInt(makeNSDictionary(p, []))],
    ['placementID', 'q16@0:8', (_p, cpu) => BigInt(adOf(cpu)?.placementId ?? 0)],
    ['setPlacementID:', 'v24@0:8q16', (_p, cpu) => { const st = adOf(cpu); if (st) st.placementId = Number(BigInt.asIntN(64, cpu.x[2])); return 0n; }],
    ['registerAdView:clickableAssetViews:nonclickableAssetViews:', 'v40@0:8@16@24@32', (p, cpu) => {
      const nativePtr = ptrOf(cpu.x[0]);
      const st = adOf(cpu);
      const adView = ptrOf(cpu.x[2]);
      if (st && adView) bindNativeAdToView(p, engine, nativePtr, st, adView);
      return 0n;
    }],
    ['unregisterAdView', 'v16@0:8', (_p, cpu) => { const st = adOf(cpu); if (st) st.boundView = 0; return 0n; }],
    ['enableCustomClickGestures', 'v16@0:8', (_p, cpu) => { const st = adOf(cpu); if (st) st.customClickEnabled = true; return 0n; }],
    ['isCustomClickGestureEnabled', 'B16@0:8', (_p, cpu) => BigInt(adOf(cpu)?.customClickEnabled ? 1 : 0)],
    ['recordCustomClickGesture', 'v16@0:8', (p, cpu) => { fireNativeClick(p, engine, ptrOf(cpu.x[0])); return 0n; }],
  ]);
}

// ---- ResponseInfo, AdValue, Paid Events, Errors --------------------------------------------------------------------

function buildResponseInfo(process, engine, plan, { errorPtr = 0 } = {}) {
  const responseId = `ios-lab-resp-${++engine.seq}-${Date.now().toString(36).slice(-4)}`;
  const netPtr = allocDynamic(process, engine, 'LabGADAdNetworkResponseInfo', {
    adapterName: plan.adapterName,
    adSourceName: plan.adSourceName,
    latencyMs: plan.latencyMs,
    errorPtr: errorPtr ? retainObj(process, errorPtr) : 0,
    ownedObjs: errorPtr ? [errorPtr] : [],
  });
  const respPtr = allocDynamic(process, engine, 'LabGADResponseInfo', {
    responseId,
    preset: engine.config.preset,
    adapterName: plan.adapterName,
    netPtr,
    loadedNetPtr: errorPtr ? 0 : netPtr,
    ownedObjs: netPtr ? [netPtr] : [],
  });
  return { responseId, respPtr };
}

function buildLoadError(process, engine, plan) {
  const err = plan.error ?? { iosCode: 11, code: 0, iosName: 'GADErrorInternalError', message: 'Internal error.', domain: ADS_DOMAIN };
  const baseErr = makeNSError(process, err.domain || ADS_DOMAIN, err.iosCode, err.message);
  const { responseId, respPtr } = buildResponseInfo(process, engine, plan, { errorPtr: baseErr });
  const fullErr = makeNSError(process, err.domain || ADS_DOMAIN, err.iosCode, err.message, [
    [GAD_ERROR_USER_INFO_KEY_RESPONSE_INFO, respPtr],
  ]);
  if (respPtr) releaseObj(process, respPtr); // retained inside userInfo
  return { errorPtr: fullErr, responseId, errorCode: err.iosCode, errorName: err.iosName };
}

function buildShowError(process, showErr) {
  const err = showErr ?? AD_SHOW_ERRORS[0];
  return {
    errorPtr: makeNSError(process, err.domain || ADS_DOMAIN, err.iosCode, err.message),
    errorCode: err.iosCode,
    errorName: err.iosName,
  };
}

function emitPaidEvent(process, engine, { paidHandler = 0, delegate = 0, delegateSel = null, adObjPtr = 0, plan, format, adUnitId }) {
  if (!plan?.emitPaidEvent) return;
  const micros = Math.max(0, Math.round(Number(plan.paidMicros) || 0));
  const currency = plan.paidCurrency || 'USD';
  const precision = plan.paidPrecision ?? 1;
  engine.counters.paidEvents++;
  engine.counters.paidTotalMicros += micros;
  recordEvent(process, engine, {
    kind: 'paid',
    format,
    adUnitId,
    paidMicros: micros,
    currency,
    detail: `${(micros / 1_000_000).toFixed(6)} ${currency} (precision=${precision})`,
  });
  const adValuePtr = allocDynamic(process, engine, 'LabGADAdValue', { micros, currency, precision });
  if (!adValuePtr) return;
  try {
    if (paidHandler) {
      invokeBlock(process, paidHandler, [adValuePtr]);
    }
    if (delegate && delegateSel && respondsTo(process, delegate, delegateSel)) {
      msgSend(process, delegate, delegateSel, [adObjPtr, adValuePtr]);
    }
  } finally {
    releaseObj(process, adValuePtr);
  }
}

// ---- Banner View Rendering & Lifecycle -----------------------------------------------------------------------------

function getBannerState(engine, ptr, isAdManager = false) {
  let b = engine.banners.get(ptr);
  if (!b) {
    b = {
      ptr,
      isAdManager,
      adUnitId: '',
      adSize: { width: 320, height: 50, flags: 0 },
      validAdSizes: 0,
      rootViewController: 0,
      delegate: 0,
      adSizeDelegate: 0,
      appEventDelegate: 0,
      paidHandler: 0,
      responseInfoPtr: 0,
      responseId: null,
      enableManualImpressions: false,
      loaded: false,
      destroyed: false,
      impressionFired: false,
      lastPlan: null,
      cardView: 0,
      actionTarget: 0,
      pendingToken: 0,
    };
    engine.banners.set(ptr, b);
  }
  return b;
}

function readGADAdSize(process, structPtr) {
  const p = ptrOf(structPtr);
  if (!p || !process.memory.contains(p, 24)) return { width: 320, height: 50, flags: 0 };
  let w = readF64(process.memory, p);
  let h = readF64(process.memory, p + 8);
  const flags = Number(process.memory.read64(p + 16));
  if (!Number.isFinite(w) || w <= 0 || w > 2000) w = 320;
  if (!Number.isFinite(h) || h <= 0 || h > 1000) h = 50;
  return { width: w, height: h, flags };
}

function writeGADAdSize(process, outPtr, adSize) {
  const p = ptrOf(outPtr);
  if (!p || !process.memory.contains(p, 24)) return;
  writeF64(process.memory, p, adSize.width);
  writeF64(process.memory, p + 8, adSize.height);
  process.memory.write64(p + 16, BigInt(adSize.flags || 0));
}

function renderBannerCard(process, engine, banner, plan) {
  if (!cls(process, 'UIView') || !cls(process, 'UILabel')) return;
  if (banner.cardView) {
    msgSend(process, banner.cardView, 'removeFromSuperview');
    releaseObj(process, banner.cardView);
    banner.cardView = 0;
  }
  if (banner.actionTarget) {
    releaseObj(process, banner.actionTarget);
    banner.actionTarget = 0;
  }
  const bounds = msgSendRect(process, banner.ptr, 'bounds');
  const w = bounds.width > 10 ? bounds.width : banner.adSize.width;
  const h = bounds.height > 10 ? bounds.height : banner.adSize.height;
  const accent = parseHexColor(plan.creative.accentColor, 0x1a73e8);

  const card = makeUIView(process, 0, 0, w, h, 0xeef4ff, 1);
  if (!card) return;
  setLayerStyle(process, card, { cornerRadius: 6, borderWidth: 1, borderRgb: accent, borderAlpha: 0.45 });
  msgSend(process, card, 'setUserInteractionEnabled:', [1n]);

  const badgeW = plan.testBadge ? 24 : 0;
  if (plan.testBadge) {
    const badge = makeUILabel(process, 8, Math.max(4, (h - 16) / 2 - 7), 24, 16, 'Ad', {
      size: 10, bold: true, colorRgb: 0xffffff, bgRgb: 0xd97706, align: 1, cornerRadius: 3,
    });
    if (badge) msgSend(process, card, 'addSubview:', [badge]);
  }
  const ctaW = Math.min(78, Math.max(54, Math.round(w * 0.22)));
  const textX = plan.testBadge ? 38 : 10;
  const textW = Math.max(60, w - textX - ctaW - 14);
  const hl = makeUILabel(process, textX, Math.max(3, Math.round(h * 0.12)), textW, 18, plan.creative.headline, {
    size: 12, bold: true, colorRgb: 0x0f172a,
  });
  if (hl) msgSend(process, card, 'addSubview:', [hl]);
  const subText = plan.creative.advertiser || plan.creative.body || banner.adUnitId || 'Google Ads Test';
  const sub = makeUILabel(process, textX, Math.max(20, Math.round(h * 0.48)), textW, 15, subText, {
    size: 10, bold: false, colorRgb: 0x475569,
  });
  if (sub) msgSend(process, card, 'addSubview:', [sub]);

  const target = makeActionTarget(process, engine, (p) => fireBannerClick(p, engine, banner, { openClose: true }));
  banner.actionTarget = target;

  const btnH = Math.min(28, Math.max(20, h - 14));
  const ctaBtn = makeUIButton(process, Math.max(textX + textW + 4, w - ctaW - 8), (h - btnH) / 2, ctaW, btnH, plan.creative.cta || 'Open', {
    size: 11, bold: true, titleRgb: 0xffffff, bgRgb: accent, cornerRadius: 5,
  });
  if (ctaBtn) {
    if (target) msgSend(process, ctaBtn, 'addTarget:action:forControlEvents:', [target, sel(process, 'handleTap:'), 1n << 6n]);
    msgSend(process, card, 'addSubview:', [ctaBtn]);
  }

  // Also allow tapping anywhere on the banner card via UITapGestureRecognizer
  const tapCls = cls(process, 'UITapGestureRecognizer');
  if (tapCls && target) {
    const gr = ptrOf(msgSend(process, ptrOf(msgSend(process, tapCls, 'alloc')), 'initWithTarget:action:', [target, sel(process, 'handleTap:')]));
    if (gr) {
      autoreleaseObj(process, gr);
      msgSend(process, card, 'addGestureRecognizer:', [gr]);
    }
  }

  msgSend(process, banner.ptr, 'addSubview:', [card]);
  banner.cardView = retainObj(process, card);
  msgSend(process, banner.ptr, 'setNeedsLayout');
  msgSend(process, banner.ptr, 'setNeedsDisplay');
  requestRedraw(process);
}

function fireBannerImpression(process, engine, banner) {
  if (!banner || !banner.loaded || banner.destroyed || banner.impressionFired) return;
  banner.impressionFired = true;
  engine.counters.impressions++;
  recordEvent(process, engine, { kind: 'impression', format: 'banner', adUnitId: banner.adUnitId, responseId: banner.responseId });
  if (banner.delegate && respondsTo(process, banner.delegate, 'bannerViewDidRecordImpression:')) {
    msgSend(process, banner.delegate, 'bannerViewDidRecordImpression:', [banner.ptr]);
  }
  if (banner.lastPlan) {
    emitPaidEvent(process, engine, {
      paidHandler: banner.paidHandler,
      delegate: banner.delegate,
      delegateSel: 'bannerView:didRecordPaidEventWithAdValue:',
      adObjPtr: banner.ptr,
      plan: banner.lastPlan,
      format: 'banner',
      adUnitId: banner.adUnitId,
    });
  }
}

function fireBannerClick(process, engine, banner, { swipe = false, openClose = true } = {}) {
  if (!banner || !banner.loaded || banner.destroyed) return;
  engine.counters.clicks++;
  recordEvent(process, engine, {
    kind: swipe ? 'swipe-click' : 'click',
    format: 'banner',
    adUnitId: banner.adUnitId,
    responseId: banner.responseId,
  });
  const d = banner.delegate;
  if (d) {
    if (respondsTo(process, d, 'bannerViewDidRecordClick:')) msgSend(process, d, 'bannerViewDidRecordClick:', [banner.ptr]);
    if (openClose) {
      if (respondsTo(process, d, 'bannerViewWillPresentScreen:')) msgSend(process, d, 'bannerViewWillPresentScreen:', [banner.ptr]);
      else if (respondsTo(process, d, 'adViewWillPresentScreen:')) msgSend(process, d, 'adViewWillPresentScreen:', [banner.ptr]);
      if (respondsTo(process, d, 'bannerViewWillDismissScreen:')) msgSend(process, d, 'bannerViewWillDismissScreen:', [banner.ptr]);
      else if (respondsTo(process, d, 'adViewWillDismissScreen:')) msgSend(process, d, 'adViewWillDismissScreen:', [banner.ptr]);
      if (respondsTo(process, d, 'bannerViewDidDismissScreen:')) msgSend(process, d, 'bannerViewDidDismissScreen:', [banner.ptr]);
      else if (respondsTo(process, d, 'adViewDidDismissScreen:')) msgSend(process, d, 'adViewDidDismissScreen:', [banner.ptr]);
    }
  }
}

function startBannerLoad(process, engine, banner) {
  if (banner.destroyed) return;
  if (banner.pendingToken) {
    cancelGuest(engine, banner.pendingToken);
    banner.pendingToken = 0;
  }
  const adUnitId = banner.adUnitId || 'ca-app-pub-3940256099942544/2934735716';
  const attempt = nextAttempt(engine, 'banner', adUnitId);
  const plan = resolveAdPlan(engine.config, { format: 'banner', adUnitId, consumedOnce: engine.consumedOnce, attemptIndex: attempt });
  if (plan.ruleOnce && plan.ruleId) engine.consumedOnce.add(plan.ruleId);

  engine.counters.loads++;
  touchUnitStats(engine, 'banner', adUnitId, { load: true });
  recordEvent(process, engine, {
    kind: 'load',
    format: 'banner',
    adUnitId,
    detail: `latency=${plan.latencyMs}ms${plan.ruleId ? ` rule=${plan.ruleId}` : ''}`,
  });

  banner.pendingToken = scheduleGuest(process, engine, plan.latencyMs, (p) => {
    banner.pendingToken = 0;
    if (banner.destroyed || !engine.config.enabled) return;
    if (!plan.fill) {
      engine.counters.failures++;
      touchUnitStats(engine, 'banner', adUnitId, { failure: true });
      const { errorPtr, responseId, errorCode, errorName } = buildLoadError(p, engine, plan);
      recordEvent(p, engine, {
        kind: 'fail',
        format: 'banner',
        adUnitId,
        responseId,
        errorCode,
        errorName,
        detail: `${errorName} (${errorCode})`,
      });
      if (banner.delegate) {
        if (respondsTo(p, banner.delegate, 'bannerView:didFailToReceiveAdWithError:')) {
          msgSend(p, banner.delegate, 'bannerView:didFailToReceiveAdWithError:', [banner.ptr, errorPtr]);
        } else if (respondsTo(p, banner.delegate, 'adView:didFailToReceiveAdWithError:')) {
          msgSend(p, banner.delegate, 'adView:didFailToReceiveAdWithError:', [banner.ptr, errorPtr]);
        }
      }
      return;
    }

    const { responseId, respPtr } = buildResponseInfo(p, engine, plan);
    if (banner.responseInfoPtr) releaseObj(p, banner.responseInfoPtr);
    banner.responseInfoPtr = respPtr; // retained +1
    banner.responseId = responseId;
    banner.loaded = true;
    banner.impressionFired = false;
    banner.lastPlan = plan;
    engine.activeBannerPtr = banner.ptr;
    engine.counters.fills++;
    touchUnitStats(engine, 'banner', adUnitId, { fill: true });
    recordEvent(p, engine, {
      kind: 'fill',
      format: 'banner',
      adUnitId,
      responseId,
      detail: `${banner.adSize.width}x${banner.adSize.height}${plan.collapsible ? ' collapsible' : ''}`,
    });

    renderBannerCard(p, engine, banner, plan);

    if (banner.delegate) {
      if (respondsTo(p, banner.delegate, 'bannerViewDidReceiveAd:')) {
        msgSend(p, banner.delegate, 'bannerViewDidReceiveAd:', [banner.ptr]);
      } else if (respondsTo(p, banner.delegate, 'adViewDidReceiveAd:')) {
        msgSend(p, banner.delegate, 'adViewDidReceiveAd:', [banner.ptr]);
      }
    }
    if (plan.autoImpression && !banner.enableManualImpressions) {
      fireBannerImpression(p, engine, banner);
    }
  });
}

// ---- Full-Screen Ads (Interstitial, Rewarded, Rewarded Interstitial, App Open) -------------------------------------

function loadFullScreenAd(process, engine, { format, dynClassName, adUnitId, completionBlockPtr }) {
  const unit = adUnitId || '';
  const cbCopy = copyBlock(process, completionBlockPtr);
  const attempt = nextAttempt(engine, format, unit);
  const plan = resolveAdPlan(engine.config, { format, adUnitId: unit, consumedOnce: engine.consumedOnce, attemptIndex: attempt });
  if (plan.ruleOnce && plan.ruleId) engine.consumedOnce.add(plan.ruleId);

  engine.counters.loads++;
  touchUnitStats(engine, format, unit, { load: true });
  recordEvent(process, engine, {
    kind: 'load',
    format,
    adUnitId: unit,
    detail: `latency=${plan.latencyMs}ms${plan.ruleId ? ` rule=${plan.ruleId}` : ''}`,
  });

  scheduleGuest(process, engine, plan.latencyMs, (p) => {
    try {
      if (!engine.config.enabled) return;
      if (!plan.fill) {
        engine.counters.failures++;
        touchUnitStats(engine, format, unit, { failure: true });
        const { errorPtr, responseId, errorCode, errorName } = buildLoadError(p, engine, plan);
        recordEvent(p, engine, {
          kind: 'fail',
          format,
          adUnitId: unit,
          responseId,
          errorCode,
          errorName,
          detail: `${errorName} (${errorCode})`,
        });
        if (cbCopy) invokeBlock(p, cbCopy, [0n, BigInt(errorPtr)]);
        return;
      }

      const { responseId, respPtr } = buildResponseInfo(p, engine, plan);
      const isRewarded = format === 'rewarded' || format === 'rewardedInterstitial';
      const rewardPtr = isRewarded
        ? allocDynamic(p, engine, 'LabGADAdReward', { amount: plan.rewardAmount, type: plan.rewardType })
        : 0;
      const adPtr = allocDynamic(p, engine, dynClassName, {});
      if (!adPtr) {
        if (respPtr) releaseObj(p, respPtr);
        if (rewardPtr) releaseObj(p, rewardPtr);
        return;
      }
      const st = {
        ptr: adPtr,
        format,
        adUnitId: unit,
        plan,
        responseId,
        responseInfoPtr: respPtr,
        rewardPtr,
        delegate: 0,
        appEventDelegate: 0,
        metadataDelegate: 0,
        ssvOptions: 0,
        paidHandler: 0,
        placementId: 0,
        shown: false,
      };
      engine.adObjects.set(adPtr, st);
      engine.lastLoadedByFormat[format] = adPtr;
      engine.counters.fills++;
      touchUnitStats(engine, format, unit, { fill: true });
      recordEvent(p, engine, { kind: 'fill', format, adUnitId: unit, responseId });

      // Hand autoreleased object to completionHandler(ad, nil) per Objective-C conventions
      autoreleaseObj(p, adPtr);
      if (cbCopy) invokeBlock(p, cbCopy, [BigInt(adPtr), 0n]);
    } finally {
      if (cbCopy) releaseBlock(p, cbCopy);
    }
  });
}

function canPresentFullScreen(process, engine, adState) {
  if (!adState) {
    const e = buildShowError(process, AD_SHOW_ERRORS[2]);
    return { ok: false, ...e };
  }
  if (adState.shown) {
    const e = buildShowError(process, AD_SHOW_ERRORS[1]);
    return { ok: false, ...e };
  }
  const latestPlan = resolveAdPlan(engine.config, { format: adState.format, adUnitId: adState.adUnitId });
  const showErr = adState.plan.showError ?? latestPlan.showError;
  if (showErr) {
    const e = buildShowError(process, showErr);
    return { ok: false, ...e };
  }
  return { ok: true, errorPtr: 0 };
}

function dismissActiveFullscreen(process, engine) {
  const fs = engine.activeFullscreen;
  if (!fs || fs.dismissed) return;
  fs.dismissed = true;
  if (fs.timerToken) {
    cancelGuest(engine, fs.timerToken);
    fs.timerToken = 0;
  }
  const d = fs.state.delegate;
  if (d && respondsTo(process, d, 'adWillDismissFullScreenContent:')) {
    msgSend(process, d, 'adWillDismissFullScreenContent:', [fs.adPtr]);
  }
  if (fs.overlayView) {
    msgSend(process, fs.overlayView, 'removeFromSuperview');
    releaseObj(process, fs.overlayView);
    fs.overlayView = 0;
  }
  for (const t of fs.actionTargets) releaseObj(process, t);
  fs.actionTargets.length = 0;
  if (fs.rewardHandler) {
    releaseBlock(process, fs.rewardHandler);
    fs.rewardHandler = 0;
  }
  engine.activeFullscreen = null;
  recordEvent(process, engine, {
    kind: 'dismiss',
    format: fs.format,
    adUnitId: fs.state.adUnitId,
    responseId: fs.state.responseId,
    detail: fs.isRewarded ? (fs.rewardGranted ? 'reward earned' : 'skipped before reward') : undefined,
  });
  if (d && respondsTo(process, d, 'adDidDismissFullScreenContent:')) {
    msgSend(process, d, 'adDidDismissFullScreenContent:', [fs.adPtr]);
  }
  releaseObj(process, fs.adPtr); // release presentation retention
  requestRedraw(process);
  notifyState(process);
}

function grantActiveReward(process, engine) {
  const fs = engine.activeFullscreen;
  if (!fs || fs.dismissed || !fs.isRewarded || fs.rewardGranted) return false;
  fs.rewardGranted = true;
  engine.counters.rewards++;
  const amount = fs.plan.rewardAmount;
  const type = fs.plan.rewardType;
  recordEvent(process, engine, {
    kind: 'reward',
    format: fs.format,
    adUnitId: fs.state.adUnitId,
    responseId: fs.state.responseId,
    rewardAmount: amount,
    rewardType: type,
    detail: `${amount} ${type}`,
  });
  if (fs.countdownLabel) {
    msgSend(process, fs.countdownLabel, 'setText:', [makeNSString(process, `Reward earned: ${amount} ${type}`)]);
  }
  if (fs.closeBtn) {
    msgSend(process, fs.closeBtn, 'setTitle:forState:', [makeNSString(process, 'Close ✕'), 0n]);
    msgSend(process, fs.closeBtn, 'setEnabled:', [1n]);
  }
  if (fs.rewardHandler) {
    invokeBlock(process, fs.rewardHandler, []);
  }
  requestRedraw(process);
  notifyState(process);
  return true;
}

function fireFullscreenClick(process, engine) {
  const fs = engine.activeFullscreen;
  if (!fs || fs.dismissed) return;
  engine.counters.clicks++;
  recordEvent(process, engine, {
    kind: 'click',
    format: fs.format,
    adUnitId: fs.state.adUnitId,
    responseId: fs.state.responseId,
  });
  const d = fs.state.delegate;
  if (d && respondsTo(process, d, 'adDidRecordClick:')) {
    msgSend(process, d, 'adDidRecordClick:', [fs.adPtr]);
  }
}

function showFullScreenAd(process, engine, adPtr, rootViewController, rewardHandlerPtr) {
  const st = engine.adObjects.get(adPtr);
  if (!st) return;

  const check = canPresentFullScreen(process, engine, st);
  if (!check.ok) {
    recordEvent(process, engine, {
      kind: 'show-fail',
      format: st.format,
      adUnitId: st.adUnitId,
      responseId: st.responseId,
      errorCode: check.errorCode,
      errorName: check.errorName,
      detail: `${check.errorName} (${check.errorCode})`,
    });
    if (st.delegate && respondsTo(process, st.delegate, 'ad:didFailToPresentFullScreenContentWithError:')) {
      msgSend(process, st.delegate, 'ad:didFailToPresentFullScreenContentWithError:', [adPtr, check.errorPtr]);
    }
    return;
  }

  if (engine.activeFullscreen) dismissActiveFullscreen(process, engine);

  st.shown = true;
  retainObj(process, adPtr); // keep ad alive across presentation

  const livePlan = resolveAdPlan(engine.config, { format: st.format, adUnitId: st.adUnitId });
  const plan = {
    ...st.plan,
    countdownSec: livePlan.countdownSec,
    allowEarlySkip: livePlan.allowEarlySkip,
    grantRewardOnComplete: livePlan.grantRewardOnComplete,
    rewardAmount: livePlan.rewardAmount,
    rewardType: livePlan.rewardType,
    emitPaidEvent: livePlan.emitPaidEvent,
    paidMicros: livePlan.paidMicros,
    paidCurrency: livePlan.paidCurrency,
    paidPrecision: livePlan.paidPrecision,
  };
  const isRewarded = st.format === 'rewarded' || st.format === 'rewardedInterstitial';
  const rewardHandler = rewardHandlerPtr ? copyBlock(process, rewardHandlerPtr) : 0;
  const countdownLeft = Math.max(0, Math.round(Number(plan.countdownSec) || 0));

  const fs = {
    adPtr,
    state: st,
    format: st.format,
    plan,
    isRewarded,
    rewardHandler,
    countdownLeft,
    rewardGranted: false,
    dismissed: false,
    timerToken: 0,
    overlayView: 0,
    countdownLabel: 0,
    closeBtn: 0,
    actionTargets: [],
  };
  engine.activeFullscreen = fs;

  recordEvent(process, engine, { kind: 'show', format: st.format, adUnitId: st.adUnitId, responseId: st.responseId });
  if (st.delegate && respondsTo(process, st.delegate, 'adWillPresentFullScreenContent:')) {
    msgSend(process, st.delegate, 'adWillPresentFullScreenContent:', [adPtr]);
  }

  // Render interactive full-screen UIKit overlay if a UIWindow exists
  const win = findActiveWindow(process, rootViewController);
  if (win && cls(process, 'UIView') && cls(process, 'UILabel')) {
    const b = msgSendRect(process, win, 'bounds');
    const winW = b.width > 50 ? b.width : 390;
    const winH = b.height > 100 ? b.height : 844;
    const accent = parseHexColor(plan.creative.accentColor, 0x1a73e8);
    const fmtTitle = st.format === 'interstitial' ? 'Interstitial Ad'
      : st.format === 'rewarded' ? 'Rewarded Ad'
        : st.format === 'rewardedInterstitial' ? 'Rewarded Interstitial'
          : 'App Open Ad';

    const overlay = makeUIView(process, 0, 0, winW, winH, 0x0b1220, 0.96);
    msgSend(process, overlay, 'setUserInteractionEnabled:', [1n]);

    const topY = 58;
    const pill = makeUILabel(process, 16, topY, 152, 26, ` ${plan.testBadge ? 'Ad · ' : ''}${fmtTitle}`, {
      size: 11, bold: true, colorRgb: 0xffffff, bgRgb: accent, cornerRadius: 8,
    });
    if (pill) msgSend(process, overlay, 'addSubview:', [pill]);

    const initialCd = countdownLeft > 0
      ? (isRewarded ? `Reward in ${countdownLeft}s` : `Close in ${countdownLeft}s`)
      : (isRewarded ? `Reward: ${plan.rewardAmount} ${plan.rewardType}` : 'Ready to close');
    const cdLabel = makeUILabel(process, 16, topY + 34, winW - 32, 20, initialCd, {
      size: 12, bold: false, colorRgb: 0xcbd5e1,
    });
    if (cdLabel) {
      msgSend(process, overlay, 'addSubview:', [cdLabel]);
      fs.countdownLabel = cdLabel;
    }

    const canCloseNow = countdownLeft === 0 || plan.allowEarlySkip;
    const closeTitle = countdownLeft > 0 ? (plan.allowEarlySkip ? 'Skip ✕' : `${countdownLeft}s`) : 'Close ✕';
    const closeBtn = makeUIButton(process, winW - 96, topY, 80, 28, closeTitle, {
      size: 12, bold: true, titleRgb: 0xffffff, bgRgb: 0x334155, cornerRadius: 8, borderRgb: 0x64748b,
    });
    if (closeBtn) {
      msgSend(process, closeBtn, 'setEnabled:', [canCloseNow ? 1n : 0n]);
      const closeTarget = makeActionTarget(process, engine, (p) => {
        if (fs.countdownLeft > 0 && !plan.allowEarlySkip) return;
        dismissActiveFullscreen(p, engine);
      });
      if (closeTarget) {
        fs.actionTargets.push(closeTarget);
        msgSend(process, closeBtn, 'addTarget:action:forControlEvents:', [closeTarget, sel(process, 'handleTap:'), 1n << 6n]);
      }
      msgSend(process, overlay, 'addSubview:', [closeBtn]);
      fs.closeBtn = closeBtn;
    }

    const cardH = Math.min(340, Math.max(240, winH - 250));
    const cardY = Math.max(130, Math.round((winH - cardH) / 2));
    const card = makeUIView(process, 20, cardY, winW - 40, cardH, 0x111827, 1);
    setLayerStyle(process, card, { cornerRadius: 14, borderWidth: 1, borderRgb: accent, borderAlpha: 0.65 });
    const cw = winW - 40;

    const adv = makeUILabel(process, 20, 22, cw - 40, 18, plan.creative.advertiser || 'Google Ads Test', {
      size: 12, bold: true, colorRgb: 0x93c5fd,
    });
    if (adv) msgSend(process, card, 'addSubview:', [adv]);

    const hl = makeUILabel(process, 20, 48, cw - 40, 56, plan.creative.headline, {
      size: 20, bold: true, colorRgb: 0xf8fafc, lines: 2,
    });
    if (hl) msgSend(process, card, 'addSubview:', [hl]);

    const body = makeUILabel(process, 20, 112, cw - 40, 76, plan.creative.body, {
      size: 14, bold: false, colorRgb: 0xcbd5e1, lines: 4,
    });
    if (body) msgSend(process, card, 'addSubview:', [body]);

    if (isRewarded) {
      const rew = makeUILabel(process, 20, cardH - 104, cw - 40, 24, `Reward: ${plan.rewardAmount} ${plan.rewardType}`, {
        size: 14, bold: true, colorRgb: 0xfbbf24,
      });
      if (rew) msgSend(process, card, 'addSubview:', [rew]);
    }

    const ctaBtn = makeUIButton(process, 20, cardH - 64, cw - 40, 44, plan.creative.cta || 'Learn more', {
      size: 15, bold: true, titleRgb: 0xffffff, bgRgb: accent, cornerRadius: 10,
    });
    if (ctaBtn) {
      const ctaTarget = makeActionTarget(process, engine, (p) => fireFullscreenClick(p, engine));
      if (ctaTarget) {
        fs.actionTargets.push(ctaTarget);
        msgSend(process, ctaBtn, 'addTarget:action:forControlEvents:', [ctaTarget, sel(process, 'handleTap:'), 1n << 6n]);
      }
      msgSend(process, card, 'addSubview:', [ctaBtn]);
    }
    msgSend(process, overlay, 'addSubview:', [card]);

    const footer = makeUILabel(process, 16, winH - 58, winW - 32, 28,
      `AdChoices · iOS Browser Lab · ${st.adUnitId || '(unit)'} · ${st.responseId}`,
      { size: 10, bold: false, colorRgb: 0x94a3b8, align: 1, lines: 2 });
    if (footer) msgSend(process, overlay, 'addSubview:', [footer]);

    msgSend(process, win, 'addSubview:', [overlay]);
    msgSend(process, win, 'bringSubviewToFront:', [overlay]);
    fs.overlayView = retainObj(process, overlay);
    requestRedraw(process);
  }

  // Record impression + paid event on presentation
  if (plan.autoImpression) {
    engine.counters.impressions++;
    recordEvent(process, engine, { kind: 'impression', format: st.format, adUnitId: st.adUnitId, responseId: st.responseId });
    if (st.delegate && respondsTo(process, st.delegate, 'adDidRecordImpression:')) {
      msgSend(process, st.delegate, 'adDidRecordImpression:', [adPtr]);
    }
    emitPaidEvent(process, engine, {
      paidHandler: st.paidHandler,
      delegate: st.delegate,
      delegateSel: 'ad:didRecordPaidEventWithAdValue:',
      adObjPtr: adPtr,
      plan,
      format: st.format,
      adUnitId: st.adUnitId,
    });
  }

  // Countdown tick loop on guest clock
  const completeCountdown = (p) => {
    if (fs.dismissed) return;
    if (fs.closeBtn) {
      msgSend(p, fs.closeBtn, 'setTitle:forState:', [makeNSString(p, 'Close ✕'), 0n]);
      msgSend(p, fs.closeBtn, 'setEnabled:', [1n]);
    }
    if (fs.countdownLabel && !fs.isRewarded) {
      msgSend(p, fs.countdownLabel, 'setText:', [makeNSString(p, 'Ready to close')]);
    }
    if (fs.isRewarded && plan.grantRewardOnComplete && !fs.rewardGranted) {
      grantActiveReward(p, engine);
    }
  };

  if (fs.countdownLeft <= 0) {
    completeCountdown(process);
  } else {
    const tick = (p) => {
      if (fs.dismissed) return;
      fs.countdownLeft = Math.max(0, fs.countdownLeft - 1);
      if (fs.countdownLeft > 0) {
        if (fs.countdownLabel) {
          const txt = fs.isRewarded ? `Reward in ${fs.countdownLeft}s` : `Close in ${fs.countdownLeft}s`;
          msgSend(p, fs.countdownLabel, 'setText:', [makeNSString(p, txt)]);
        }
        if (fs.closeBtn && !plan.allowEarlySkip) {
          msgSend(p, fs.closeBtn, 'setTitle:forState:', [makeNSString(p, `${fs.countdownLeft}s`), 0n]);
        }
        notifyState(p);
        fs.timerToken = scheduleGuest(p, engine, 1000, tick);
      } else {
        fs.timerToken = 0;
        completeCountdown(p);
      }
    };
    fs.timerToken = scheduleGuest(process, engine, 1000, tick);
  }
  notifyState(process);
}

// ---- Native Ads (GADAdLoader, GADNativeAd, GADNativeAdView, GADMediaView, GADAdChoicesView) ------------------------

function bindNativeAdToView(process, engine, nativePtr, adState, adViewPtr) {
  adState.boundView = adViewPtr;
  const nv = engine.nativeViews.get(adViewPtr);
  if (nv) {
    nv.nativeAd = nativePtr;
    if (nv.mediaView && adState.mediaContentPtr) {
      msgSend(process, nv.mediaView, 'setMediaContent:', [adState.mediaContentPtr]);
    }
    if (nv.adChoicesView && cls(process, 'UILabel')) {
      const b = msgSendRect(process, nv.adChoicesView, 'bounds');
      const w = b.width > 12 ? b.width : 64;
      const h = b.height > 10 ? b.height : 16;
      const pill = makeUILabel(process, 0, 0, w, h, 'i AdChoices', {
        size: 9, bold: true, colorRgb: 0x0f172a, bgRgb: 0xe2e8f0, align: 1, cornerRadius: 3,
      });
      if (pill) msgSend(process, nv.adChoicesView, 'addSubview:', [pill]);
    }
    // Attach tap target to the native ad view & callToActionView so taps trigger native click
    if (nv.actionTarget) {
      releaseObj(process, nv.actionTarget);
      nv.actionTarget = 0;
    }
    const target = makeActionTarget(process, engine, (p) => fireNativeClick(p, engine, nativePtr));
    nv.actionTarget = target;
    const tapCls = cls(process, 'UITapGestureRecognizer');
    if (tapCls && target) {
      const gr = ptrOf(msgSend(process, ptrOf(msgSend(process, tapCls, 'alloc')), 'initWithTarget:action:', [target, sel(process, 'handleTap:')]));
      if (gr) {
        autoreleaseObj(process, gr);
        msgSend(process, adViewPtr, 'addGestureRecognizer:', [gr]);
      }
    }
    if (nv.callToActionView && target && isKindOfClass(process, nv.callToActionView, 'UIControl')) {
      msgSend(process, nv.callToActionView, 'addTarget:action:forControlEvents:', [target, sel(process, 'handleTap:'), 1n << 6n]);
    }
  }
  if (adState.plan.autoImpression) {
    fireNativeImpression(process, engine, nativePtr);
  }
  requestRedraw(process);
}

function fireNativeImpression(process, engine, nativePtr) {
  const st = engine.adObjects.get(nativePtr);
  if (!st || st.impressionFired) return;
  st.impressionFired = true;
  engine.counters.impressions++;
  recordEvent(process, engine, { kind: 'impression', format: 'native', adUnitId: st.adUnitId, responseId: st.responseId });
  if (st.delegate && respondsTo(process, st.delegate, 'nativeAdDidRecordImpression:')) {
    msgSend(process, st.delegate, 'nativeAdDidRecordImpression:', [nativePtr]);
  }
  emitPaidEvent(process, engine, {
    paidHandler: st.paidHandler,
    plan: st.plan,
    format: 'native',
    adUnitId: st.adUnitId,
  });
}

function fireNativeClick(process, engine, nativePtr) {
  const st = engine.adObjects.get(nativePtr);
  if (!st) return;
  engine.counters.clicks++;
  recordEvent(process, engine, { kind: 'click', format: 'native', adUnitId: st.adUnitId, responseId: st.responseId });
  const d = st.delegate;
  if (d) {
    if (respondsTo(process, d, 'nativeAdDidRecordClick:')) msgSend(process, d, 'nativeAdDidRecordClick:', [nativePtr]);
    if (respondsTo(process, d, 'nativeAdWillPresentScreen:')) msgSend(process, d, 'nativeAdWillPresentScreen:', [nativePtr]);
    if (respondsTo(process, d, 'nativeAdWillDismissScreen:')) msgSend(process, d, 'nativeAdWillDismissScreen:', [nativePtr]);
    if (respondsTo(process, d, 'nativeAdDidDismissScreen:')) msgSend(process, d, 'nativeAdDidDismissScreen:', [nativePtr]);
  }
}

function startNativeLoad(process, engine, loader) {
  const unit = loader.adUnitId || 'ca-app-pub-3940256099942544/3986624511';
  const attempt = nextAttempt(engine, 'native', unit);
  const plan = resolveAdPlan(engine.config, { format: 'native', adUnitId: unit, consumedOnce: engine.consumedOnce, attemptIndex: attempt });
  if (plan.ruleOnce && plan.ruleId) engine.consumedOnce.add(plan.ruleId);

  loader.loading = true;
  engine.counters.loads++;
  touchUnitStats(engine, 'native', unit, { load: true });
  recordEvent(process, engine, {
    kind: 'load',
    format: 'native',
    adUnitId: unit,
    detail: `latency=${plan.latencyMs}ms${plan.ruleId ? ` rule=${plan.ruleId}` : ''}`,
  });

  scheduleGuest(process, engine, plan.latencyMs, (p) => {
    loader.loading = false;
    if (!engine.config.enabled) return;
    if (!plan.fill) {
      engine.counters.failures++;
      touchUnitStats(engine, 'native', unit, { failure: true });
      const { errorPtr, responseId, errorCode, errorName } = buildLoadError(p, engine, plan);
      recordEvent(p, engine, {
        kind: 'fail',
        format: 'native',
        adUnitId: unit,
        responseId,
        errorCode,
        errorName,
        detail: `${errorName} (${errorCode})`,
      });
      if (loader.delegate) {
        if (respondsTo(p, loader.delegate, 'adLoader:didFailToReceiveAdWithError:')) {
          msgSend(p, loader.delegate, 'adLoader:didFailToReceiveAdWithError:', [loader.ptr, errorPtr]);
        }
        if (respondsTo(p, loader.delegate, 'adLoaderDidFinishLoading:')) {
          msgSend(p, loader.delegate, 'adLoaderDidFinishLoading:', [loader.ptr]);
        }
      }
      return;
    }

    const { responseId, respPtr } = buildResponseInfo(p, engine, plan);
    const iconUiImg = makeSyntheticUIImage(p, 64, 64, plan.creative.accentColor);
    const mediaW = 320;
    const mediaH = Math.max(96, Math.round(mediaW / (plan.creative.aspectRatio || 1.78)));
    const mediaUiImg = makeSyntheticUIImage(p, mediaW, mediaH, plan.creative.accentColor);

    const iconPtr = allocDynamic(p, engine, 'LabGADNativeAdImage', {
      imagePtr: iconUiImg ? retainObj(p, iconUiImg) : 0,
      url: 'https://ads.ios-browser-lab.invalid/icon.png',
      scale: 1,
      ownedObjs: iconUiImg ? [iconUiImg] : [],
    });
    const mediaImgObjPtr = allocDynamic(p, engine, 'LabGADNativeAdImage', {
      imagePtr: mediaUiImg ? retainObj(p, mediaUiImg) : 0,
      url: 'https://ads.ios-browser-lab.invalid/media.png',
      scale: 1,
      ownedObjs: mediaUiImg ? [mediaUiImg] : [],
    });
    const imagesArr = makeNSArray(p, mediaImgObjPtr ? [mediaImgObjPtr] : []);
    if (mediaImgObjPtr) releaseObj(p, mediaImgObjPtr);
    const imagesPtr = imagesArr ? retainObj(p, imagesArr) : 0;

    const vcPtr = allocDynamic(p, engine, 'LabGADVideoController', { aspectRatio: plan.creative.aspectRatio });
    const mediaContentPtr = allocDynamic(p, engine, 'LabGADMediaContent', {
      aspectRatio: plan.creative.aspectRatio,
      imagePtr: mediaUiImg ? retainObj(p, mediaUiImg) : 0,
      videoControllerPtr: vcPtr,
      ownedObjs: [...(mediaUiImg ? [mediaUiImg] : []), ...(vcPtr ? [vcPtr] : [])],
    });

    const reason1 = allocDynamic(p, engine, 'LabGADMuteThisAdReason', { reason: 'Not relevant to me' });
    const reason2 = allocDynamic(p, engine, 'LabGADMuteThisAdReason', { reason: 'Seen this ad multiple times' });
    const muteArr = makeNSArray(p, [reason1, reason2].filter(Boolean));
    if (reason1) releaseObj(p, reason1);
    if (reason2) releaseObj(p, reason2);
    const muteReasonsPtr = muteArr ? retainObj(p, muteArr) : 0;

    const nativePtr = allocDynamic(p, engine, 'LabGADNativeAd', {});
    if (!nativePtr) return;
    const st = {
      ptr: nativePtr,
      format: 'native',
      adUnitId: unit,
      plan,
      responseId,
      responseInfoPtr: respPtr,
      iconPtr,
      imagesPtr,
      mediaContentPtr,
      muteReasonsPtr,
      delegate: 0,
      rootViewController: loader.rootViewController,
      paidHandler: 0,
      placementId: 0,
      boundView: 0,
      impressionFired: false,
      muted: false,
      customClickEnabled: false,
    };
    engine.adObjects.set(nativePtr, st);
    engine.activeNativePtr = nativePtr;
    engine.counters.fills++;
    touchUnitStats(engine, 'native', unit, { fill: true });
    recordEvent(p, engine, { kind: 'fill', format: 'native', adUnitId: unit, responseId });

    autoreleaseObj(p, nativePtr);
    if (loader.delegate) {
      if (respondsTo(p, loader.delegate, 'adLoader:didReceiveNativeAd:')) {
        msgSend(p, loader.delegate, 'adLoader:didReceiveNativeAd:', [loader.ptr, nativePtr]);
      }
      if (respondsTo(p, loader.delegate, 'adLoaderDidFinishLoading:')) {
        msgSend(p, loader.delegate, 'adLoaderDidFinishLoading:', [loader.ptr]);
      }
    }
  });
}

// ---- Ad Inspector Interactive UIKit Overlay ------------------------------------------------------------------------

function dismissAdInspector(process, engine, errorPtr = 0) {
  const insp = engine.activeInspector;
  if (!insp) return;
  engine.activeInspector = null;
  if (insp.overlayView) {
    msgSend(process, insp.overlayView, 'removeFromSuperview');
    releaseObj(process, insp.overlayView);
  }
  if (insp.closeTarget) releaseObj(process, insp.closeTarget);
  const cb = insp.completionHandler;
  if (cb) {
    try { invokeBlock(process, cb, [BigInt(errorPtr)]); } finally { releaseBlock(process, cb); }
  }
  requestRedraw(process);
  notifyState(process);
}

function presentAdInspector(process, engine, rootViewController, completionHandlerPtr) {
  const cb = copyBlock(process, completionHandlerPtr);
  const errKey = engine.config.sdk.adInspectorError;
  if (errKey && errKey !== 'none') {
    const spec = AD_INSPECTOR_ERRORS[errKey] ?? AD_INSPECTOR_ERRORS[0];
    recordEvent(process, engine, { kind: 'inspector-error', detail: `${spec.iosName} (${spec.iosCode})` });
    scheduleGuest(process, engine, 20, (p) => {
      try {
        const err = makeNSError(p, ADS_DOMAIN, spec.iosCode, spec.message);
        if (cb) invokeBlock(p, cb, [BigInt(err)]);
      } finally {
        if (cb) releaseBlock(p, cb);
      }
    });
    return;
  }
  if (engine.activeInspector) {
    const spec = AD_INSPECTOR_ERRORS[3];
    scheduleGuest(process, engine, 0, (p) => {
      try {
        const err = makeNSError(p, ADS_DOMAIN, spec.iosCode, spec.message);
        if (cb) invokeBlock(p, cb, [BigInt(err)]);
      } finally {
        if (cb) releaseBlock(p, cb);
      }
    });
    return;
  }

  recordEvent(process, engine, { kind: 'inspector-open', detail: `preset=${engine.config.preset}` });
  const win = findActiveWindow(process, rootViewController);
  if (!win || !cls(process, 'UIView') || !cls(process, 'UILabel')) {
    // Headless fallback: complete immediately with nil error
    scheduleGuest(process, engine, 20, (p) => {
      try {
        if (cb) invokeBlock(p, cb, [0n]);
      } finally {
        if (cb) releaseBlock(p, cb);
      }
    });
    return;
  }

  const b = msgSendRect(process, win, 'bounds');
  const winW = b.width > 50 ? b.width : 390;
  const winH = b.height > 100 ? b.height : 844;
  const overlay = makeUIView(process, 0, 0, winW, winH, 0x0f172a, 0.94);
  msgSend(process, overlay, 'setUserInteractionEnabled:', [1n]);

  const cardH = Math.min(440, winH - 140);
  const cardY = Math.max(70, Math.round((winH - cardH) / 2));
  const card = makeUIView(process, 18, cardY, winW - 36, cardH, 0x1e293b, 1);
  setLayerStyle(process, card, { cornerRadius: 14, borderWidth: 1, borderRgb: 0x38bdf8, borderAlpha: 0.7 });
  const cw = winW - 36;

  const title = makeUILabel(process, 16, 18, cw - 32, 24, 'Google Mobile Ads · Ad Inspector', {
    size: 16, bold: true, colorRgb: 0xf8fafc,
  });
  if (title) msgSend(process, card, 'addSubview:', [title]);

  const c = engine.counters;
  const units = [...engine.unitStats.values()].slice(0, 5).map((u) => `• ${u.format}: ${u.adUnitId} (${u.fills}/${u.loads})`).join('\n') || '• None yet';
  const summary = [
    `App ID: ${engine.appId ?? 'not set in Info.plist'}`,
    `Init: ${engine.initialized ? (engine.initStatusSummary?.state ?? 'READY') : 'not initialized'} · Preset: ${engine.config.preset}`,
    `IDFA: ${engine.config.sdk.limitAdTracking ? ZERO_UUID + ' (LAT)' : engine.config.sdk.adId}`,
    `Totals: ${c.loads} loads · ${c.fills} fills · ${c.failures} fails · ${c.impressions} impr · ${c.clicks} clicks`,
    `Ad Units:\n${units}`,
  ].join('\n');

  const body = makeUILabel(process, 16, 52, cw - 32, cardH - 122, summary, {
    size: 12, bold: false, colorRgb: 0xcbd5e1, lines: 14,
  });
  if (body) msgSend(process, card, 'addSubview:', [body]);

  const closeTarget = makeActionTarget(process, engine, (p) => dismissAdInspector(p, engine, 0));
  const closeBtn = makeUIButton(process, 16, cardH - 58, cw - 32, 42, 'Close Ad Inspector', {
    size: 14, bold: true, titleRgb: 0xffffff, bgRgb: 0x2563eb, cornerRadius: 10,
  });
  if (closeBtn) {
    if (closeTarget) msgSend(process, closeBtn, 'addTarget:action:forControlEvents:', [closeTarget, sel(process, 'handleTap:'), 1n << 6n]);
    msgSend(process, card, 'addSubview:', [closeBtn]);
  }
  msgSend(process, overlay, 'addSubview:', [card]);
  msgSend(process, win, 'addSubview:', [overlay]);
  msgSend(process, win, 'bringSubviewToFront:', [overlay]);

  engine.activeInspector = {
    overlayView: retainObj(process, overlay),
    closeTarget,
    completionHandler: cb,
  };
  requestRedraw(process);
  notifyState(process);
}

// ---- SDK Initialization Status -------------------------------------------------------------------------------------

function buildInitStatus(process, engine) {
  const sdk = engine.config.sdk;
  const ready = sdk.initState === 'READY';
  const primaryAdapter = engine.config.defaults.adapterName || 'GADMAdapterGoogleAdMobAds';
  const desc = sdk.initDescription || (ready ? 'Adapter initialized by iOS Browser Lab' : 'Adapter NOT_READY (simulated)');
  const primaryPtr = allocDynamic(process, engine, 'LabGADAdapterStatus', {
    state: ready ? 1 : 0,
    description: desc,
    latency: sdk.initLatencyMs / 1000,
  });
  const entries = [[primaryAdapter, primaryPtr]];
  const owned = primaryPtr ? [primaryPtr] : [];

  if (sdk.extraAdapter && sdk.extraAdapterName) {
    const extraReady = sdk.extraAdapterState === 'READY';
    const extraPtr = allocDynamic(process, engine, 'LabGADAdapterStatus', {
      state: extraReady ? 1 : 0,
      description: extraReady ? 'Extra mediation adapter READY' : 'Extra mediation adapter NOT_READY',
      latency: sdk.initLatencyMs / 1000,
    });
    if (extraPtr) {
      entries.push([sdk.extraAdapterName, extraPtr]);
      owned.push(extraPtr);
    }
  }

  const mapPtr = makeNSDictionary(process, entries);
  const mapRetained = mapPtr ? retainObj(process, mapPtr) : 0;
  for (const o of owned) releaseObj(process, o); // dictionary retains them

  const statusPtr = allocDynamic(process, engine, 'LabGADInitializationStatus', {
    adapterMapPtr: mapRetained,
    ownedObjs: mapRetained ? [mapRetained] : [],
  });
  return {
    statusPtr,
    summary: { state: sdk.initState, latencyMs: sdk.initLatencyMs, description: desc },
  };
}

// ---- Installing all GoogleMobileAds + ASIdentifierManager hooks ----------------------------------------------------

function installAdsHooks(process, engine) {
  if (engine.installed) return;
  registerDynamicClasses(process, engine);

  // 1. GADMobileAds
  if (cls(process, 'GADMobileAds')) {
    hookMethod(process, engine, 'GADMobileAds', 'sharedInstance', '@16@0:8', true, (p) => {
      if (!engine.sharedMobileAdsPtr) {
        const syms = getSyms(p);
        const c = cls(p, 'GADMobileAds');
        engine.sharedMobileAdsPtr = c && syms.class_createInstance
          ? ptrOf(callGuest(p, syms.class_createInstance, [BigInt(c), 0n]))
          : 0;
      }
      return BigInt(engine.sharedMobileAdsPtr);
    });

    hookMethod(process, engine, 'GADMobileAds', 'startWithCompletionHandler:', 'v24@0:8@?16', false, (p, cpu) => {
      const cb = copyBlock(p, cpu.x[2]);
      const sdk = engine.config.sdk;
      engine.counters.inits++;
      recordEvent(p, engine, {
        kind: 'init-start',
        detail: `state=${sdk.initState} latency=${sdk.initLatencyMs}ms`,
      });
      if (sdk.initState === 'TIMEOUT') {
        engine.initialized = false;
        engine.initStatusSummary = { state: 'TIMEOUT', latencyMs: sdk.initLatencyMs, description: 'Callback intentionally withheld (init-timeout preset)' };
        recordEvent(p, engine, { kind: 'init-timeout', detail: 'completionHandler withheld' });
        if (cb) releaseBlock(p, cb);
        return 0n;
      }
      scheduleGuest(p, engine, sdk.initLatencyMs, (pp) => {
        try {
          if (!engine.config.enabled) return;
          const { statusPtr, summary } = buildInitStatus(pp, engine);
          if (engine.initStatusPtr) releaseObj(pp, engine.initStatusPtr);
          engine.initStatusPtr = statusPtr;
          engine.initStatusSummary = summary;
          engine.initialized = sdk.initState === 'READY';
          recordEvent(pp, engine, { kind: 'init-complete', detail: `${summary.state} (${sdk.initLatencyMs}ms)` });
          if (cb) invokeBlock(pp, cb, [BigInt(statusPtr)]);
        } finally {
          if (cb) releaseBlock(pp, cb);
        }
      });
      return 0n;
    });

    hookMethod(process, engine, 'GADMobileAds', 'initializationStatus', '@16@0:8', false, (p) => {
      if (!engine.initStatusPtr) {
        const { statusPtr, summary } = buildInitStatus(p, engine);
        engine.initStatusPtr = statusPtr;
        engine.initStatusSummary = summary;
      }
      return BigInt(engine.initStatusPtr);
    });

    hookMethod(process, engine, 'GADMobileAds', 'requestConfiguration', '@16@0:8', false, (p) => {
      if (!engine.requestConfigPtr) {
        engine.requestConfigPtr = allocDynamic(p, engine, 'LabGADRequestConfiguration', {});
      }
      return BigInt(engine.requestConfigPtr);
    });

    hookMethod(process, engine, 'GADMobileAds', 'applicationVolume', 'f16@0:8', false, () => ({
      float: Number(engine.requestConfigSummary.appVolume ?? 1),
    }));
    hookMethod(process, engine, 'GADMobileAds', 'setApplicationVolume:', 'v20@0:8f16', false, (p, cpu) => {
      const v = cpu.getS(0);
      engine.requestConfigSummary.appVolume = Math.max(0, Math.min(1, Number.isFinite(v) ? v : 1));
      notifyState(p);
      return 0n;
    });
    hookMethod(process, engine, 'GADMobileAds', 'applicationMuted', 'B16@0:8', false, () => (
      engine.requestConfigSummary.appMuted ? 1n : 0n
    ));
    hookMethod(process, engine, 'GADMobileAds', 'setApplicationMuted:', 'v20@0:8B16', false, (p, cpu) => {
      engine.requestConfigSummary.appMuted = Number(cpu.x[2]) !== 0;
      notifyState(p);
      return 0n;
    });
    hookMethod(process, engine, 'GADMobileAds', 'sdkVersion', '@16@0:8', false, (p) => (
      BigInt(makeNSString(p, 'afma-sdk-i-v11.13.0-lab'))
    ));
    hookMethod(process, engine, 'GADMobileAds', 'versionNumber', '{GADVersionNumber=qqq}16@0:8', false, (p, cpu) => {
      const out = ptrOf(cpu.x[8]);
      if (out && p.memory.contains(out, 24)) {
        p.memory.write64(out, 11n);
        p.memory.write64(out + 8, 13n);
        p.memory.write64(out + 16, 0n);
      }
      return undefined;
    });
    hookMethod(process, engine, 'GADMobileAds', 'presentAdInspectorFromViewController:completionHandler:', 'v32@0:8@16@?24', false, (p, cpu) => {
      presentAdInspector(p, engine, ptrOf(cpu.x[2]), ptrOf(cpu.x[3]));
      return 0n;
    });
    hookMethod(process, engine, 'GADMobileAds', 'disableMediationInitialization', 'v16@0:8', false, () => 0n);
    hookMethod(process, engine, 'GADMobileAds', 'registerWebView:', 'v24@0:8@16', false, () => 0n);
  }

  // 1b. GAMRequest & GADRequest (subclass BEFORE superclass so saved origImps are always genuine SDK IMPs)
  const hookRequestClass = (clsName) => {
    if (!cls(process, clsName)) return;
    const reqOf = (ptr) => {
      let r = engine.requests.get(ptr);
      if (!r) {
        r = { keywords: 0, contentURL: 0, requestAgent: 0, customTargeting: 0, extras: new Map() };
        engine.requests.set(ptr, r);
      }
      return r;
    };
    hookMethod(process, engine, clsName, 'request', '@16@0:8', true, (p, cpu) => {
      const syms = getSyms(p);
      const selfCls = ptrOf(cpu.x[0]);
      const inst = selfCls && syms.class_createInstance
        ? ptrOf(callGuest(p, syms.class_createInstance, [BigInt(selfCls), 0n]))
        : 0;
      if (inst) {
        reqOf(inst);
        autoreleaseObj(p, inst);
      }
      return BigInt(inst);
    });
    hookMethod(process, engine, clsName, 'init', '@16@0:8', false, (_p, cpu) => {
      const self = ptrOf(cpu.x[0]);
      if (self) reqOf(self);
      return BigInt(self);
    });
    for (const prop of ['keywords', 'contentURL', 'requestAgent', 'customTargeting']) {
      const setter = `set${prop[0].toUpperCase()}${prop.slice(1)}:`;
      hookMethod(process, engine, clsName, prop, '@16@0:8', false, (_p, cpu) => BigInt(reqOf(ptrOf(cpu.x[0]))[prop] ?? 0));
      hookMethod(process, engine, clsName, setter, 'v24@0:8@16', false, (p, cpu) => {
        const r = reqOf(ptrOf(cpu.x[0]));
        if (r[prop]) releaseObj(p, r[prop]);
        r[prop] = cpu.x[2] ? retainObj(p, cpu.x[2]) : 0;
        return 0n;
      });
    }
    hookMethod(process, engine, clsName, 'registerAdNetworkExtras:', 'v24@0:8@16', false, (p, cpu) => {
      const r = reqOf(ptrOf(cpu.x[0]));
      const ex = ptrOf(cpu.x[2]);
      if (ex) {
        const syms = getSyms(p);
        const exCls = syms.object_getClass ? ptrOf(callGuest(p, syms.object_getClass, [BigInt(ex)])) : 0;
        if (exCls) {
          const prev = r.extras.get(exCls);
          if (prev) releaseObj(p, prev);
          r.extras.set(exCls, retainObj(p, ex));
        }
      }
      return 0n;
    });
    hookMethod(process, engine, clsName, 'adNetworkExtrasFor:', '@24@0:8#16', false, (_p, cpu) => (
      BigInt(reqOf(ptrOf(cpu.x[0])).extras.get(ptrOf(cpu.x[2])) ?? 0)
    ));
    hookMethod(process, engine, clsName, 'dealloc', 'v16@0:8', false, (p, cpu) => {
      const self = ptrOf(cpu.x[0]);
      const r = engine.requests.get(self);
      if (r) {
        if (r.keywords) releaseObj(p, r.keywords);
        if (r.contentURL) releaseObj(p, r.contentURL);
        if (r.requestAgent) releaseObj(p, r.requestAgent);
        if (r.customTargeting) releaseObj(p, r.customTargeting);
        for (const ex of r.extras.values()) releaseObj(p, ex);
        engine.requests.delete(self);
      }
      if (engine.nsObjectDeallocImp) {
        cpu.jumpTo = engine.nsObjectDeallocImp;
        return undefined;
      }
      return 0n;
    });
  };
  hookRequestClass('GAMRequest');
  hookRequestClass('GADRequest');

  // 2. GAMBannerView BEFORE GADBannerView (subclass first so saved origImps are always genuine SDK IMPs)
  if (cls(process, 'GAMBannerView')) {
    hookMethod(process, engine, 'GAMBannerView', 'appEventDelegate', '@16@0:8', false, (_p, cpu) => (
      BigInt(getBannerState(engine, ptrOf(cpu.x[0]), true).appEventDelegate)
    ));
    hookMethod(process, engine, 'GAMBannerView', 'setAppEventDelegate:', 'v24@0:8@16', false, (_p, cpu) => {
      getBannerState(engine, ptrOf(cpu.x[0]), true).appEventDelegate = ptrOf(cpu.x[2]);
      return 0n;
    });
    hookMethod(process, engine, 'GAMBannerView', 'loadRequest:', 'v24@0:8@16', false, (p, cpu) => {
      const b = getBannerState(engine, ptrOf(cpu.x[0]), true);
      b.isAdManager = true;
      startBannerLoad(p, engine, b);
      return 0n;
    });
  }

  const hookBannerClass = (clsName, isAdManager) => {
    if (!cls(process, clsName)) return;
    const initView = (p, self, x, y, w, h) => {
      if (engine.uiviewInitWithFrameImp) {
        return ptrOf(callGuest(p, engine.uiviewInitWithFrameImp, [BigInt(self), BigInt(sel(p, 'initWithFrame:'))], { floats: [x, y, w, h] }));
      }
      return self;
    };

    hookMethod(process, engine, clsName, 'initWithAdSize:', '@40@0:8{GADAdSize={CGSize=dd}Q}16', false, (p, cpu) => {
      const sz = readGADAdSize(p, cpu.x[2]);
      const self = initView(p, ptrOf(cpu.x[0]), 0, 0, sz.width, sz.height);
      if (self) {
        const b = getBannerState(engine, self, isAdManager);
        b.adSize = sz;
      }
      return BigInt(self);
    });
    hookMethod(process, engine, clsName, 'initWithAdSize:origin:', '@56@0:8{GADAdSize={CGSize=dd}Q}16{CGPoint=dd}40', false, (p, cpu) => {
      const sz = readGADAdSize(p, cpu.x[2]);
      const ox = cpu.getD(0), oy = cpu.getD(1);
      const self = initView(p, ptrOf(cpu.x[0]), ox, oy, sz.width, sz.height);
      if (self) {
        const b = getBannerState(engine, self, isAdManager);
        b.adSize = sz;
      }
      return BigInt(self);
    });
    hookMethod(process, engine, clsName, 'initWithFrame:', '@48@0:8{CGRect={CGPoint=dd}{CGSize=dd}}16', false, (p, cpu) => {
      const x = cpu.getD(0), y = cpu.getD(1), w = cpu.getD(2), h = cpu.getD(3);
      const self = initView(p, ptrOf(cpu.x[0]), x, y, w, h);
      if (self) {
        const b = getBannerState(engine, self, isAdManager);
        if (w > 0 && h > 0) b.adSize = { width: w, height: h, flags: 0 };
      }
      return BigInt(self);
    });
    hookMethod(process, engine, clsName, 'initWithCoder:', '@24@0:8@16', false, (p, cpu) => {
      const self = engine.uiviewInitWithCoderImp
        ? ptrOf(callGuest(p, engine.uiviewInitWithCoderImp, [BigInt(ptrOf(cpu.x[0])), BigInt(sel(p, 'initWithCoder:')), cpu.x[2]]))
        : initView(p, ptrOf(cpu.x[0]), 0, 0, 320, 50);
      if (self) getBannerState(engine, self, isAdManager);
      return BigInt(self);
    });
    hookMethod(process, engine, clsName, 'init', '@16@0:8', false, (p, cpu) => {
      const self = initView(p, ptrOf(cpu.x[0]), 0, 0, 320, 50);
      if (self) getBannerState(engine, self, isAdManager);
      return BigInt(self);
    });
    hookMethod(process, engine, clsName, 'adUnitID', '@16@0:8', false, (p, cpu) => (
      BigInt(makeNSString(p, getBannerState(engine, ptrOf(cpu.x[0]), isAdManager).adUnitId))
    ));
    hookMethod(process, engine, clsName, 'setAdUnitID:', 'v24@0:8@16', false, (p, cpu) => {
      const b = getBannerState(engine, ptrOf(cpu.x[0]), isAdManager);
      b.adUnitId = readNSString(p, cpu.x[2]) ?? '';
      return 0n;
    });
    hookMethod(process, engine, clsName, 'adSize', '{GADAdSize={CGSize=dd}Q}16@0:8', false, (p, cpu) => {
      const b = getBannerState(engine, ptrOf(cpu.x[0]), isAdManager);
      writeGADAdSize(p, cpu.x[8], b.adSize);
      return undefined;
    });
    hookMethod(process, engine, clsName, 'setAdSize:', 'v40@0:8{GADAdSize={CGSize=dd}Q}16', false, (p, cpu) => {
      const b = getBannerState(engine, ptrOf(cpu.x[0]), isAdManager);
      b.adSize = readGADAdSize(p, cpu.x[2]);
      msgSend(p, b.ptr, 'invalidateIntrinsicContentSize');
      if (b.loaded && b.lastPlan) renderBannerCard(p, engine, b, b.lastPlan);
      return 0n;
    });
    hookMethod(process, engine, clsName, 'intrinsicContentSize', '{CGSize=dd}16@0:8', false, (_p, cpu) => {
      const b = getBannerState(engine, ptrOf(cpu.x[0]), isAdManager);
      cpu.setD(0, b.adSize.width);
      cpu.setD(1, b.adSize.height);
      return undefined;
    });
    hookMethod(process, engine, clsName, 'rootViewController', '@16@0:8', false, (_p, cpu) => (
      BigInt(getBannerState(engine, ptrOf(cpu.x[0]), isAdManager).rootViewController)
    ));
    hookMethod(process, engine, clsName, 'setRootViewController:', 'v24@0:8@16', false, (_p, cpu) => {
      getBannerState(engine, ptrOf(cpu.x[0]), isAdManager).rootViewController = ptrOf(cpu.x[2]);
      return 0n;
    });
    hookMethod(process, engine, clsName, 'delegate', '@16@0:8', false, (_p, cpu) => (
      BigInt(getBannerState(engine, ptrOf(cpu.x[0]), isAdManager).delegate)
    ));
    hookMethod(process, engine, clsName, 'setDelegate:', 'v24@0:8@16', false, (_p, cpu) => {
      getBannerState(engine, ptrOf(cpu.x[0]), isAdManager).delegate = ptrOf(cpu.x[2]);
      return 0n;
    });
    hookMethod(process, engine, clsName, 'adSizeDelegate', '@16@0:8', false, (_p, cpu) => (
      BigInt(getBannerState(engine, ptrOf(cpu.x[0]), isAdManager).adSizeDelegate)
    ));
    hookMethod(process, engine, clsName, 'setAdSizeDelegate:', 'v24@0:8@16', false, (_p, cpu) => {
      getBannerState(engine, ptrOf(cpu.x[0]), isAdManager).adSizeDelegate = ptrOf(cpu.x[2]);
      return 0n;
    });
    hookMethod(process, engine, clsName, 'appEventDelegate', '@16@0:8', false, (_p, cpu) => (
      BigInt(getBannerState(engine, ptrOf(cpu.x[0]), isAdManager).appEventDelegate)
    ));
    hookMethod(process, engine, clsName, 'setAppEventDelegate:', 'v24@0:8@16', false, (_p, cpu) => {
      getBannerState(engine, ptrOf(cpu.x[0]), isAdManager).appEventDelegate = ptrOf(cpu.x[2]);
      return 0n;
    });
    hookMethod(process, engine, clsName, 'paidEventHandler', '@?16@0:8', false, (_p, cpu) => (
      BigInt(getBannerState(engine, ptrOf(cpu.x[0]), isAdManager).paidHandler)
    ));
    hookMethod(process, engine, clsName, 'setPaidEventHandler:', 'v24@0:8@?16', false, (p, cpu) => {
      const b = getBannerState(engine, ptrOf(cpu.x[0]), isAdManager);
      if (b.paidHandler) releaseBlock(p, b.paidHandler);
      b.paidHandler = copyBlock(p, cpu.x[2]);
      return 0n;
    });
    hookMethod(process, engine, clsName, 'responseInfo', '@16@0:8', false, (_p, cpu) => (
      BigInt(getBannerState(engine, ptrOf(cpu.x[0]), isAdManager).responseInfoPtr)
    ));
    hookMethod(process, engine, clsName, 'isCollapsible', 'B16@0:8', false, (_p, cpu) => {
      const b = getBannerState(engine, ptrOf(cpu.x[0]), isAdManager);
      return BigInt((b.lastPlan?.collapsible ?? engine.config.formats.banner.collapsible) ? 1 : 0);
    });
    hookMethod(process, engine, clsName, 'enableManualImpressions', 'B16@0:8', false, (_p, cpu) => (
      BigInt(getBannerState(engine, ptrOf(cpu.x[0]), isAdManager).enableManualImpressions ? 1 : 0)
    ));
    hookMethod(process, engine, clsName, 'setEnableManualImpressions:', 'v20@0:8B16', false, (_p, cpu) => {
      getBannerState(engine, ptrOf(cpu.x[0]), isAdManager).enableManualImpressions = Number(cpu.x[2]) !== 0;
      return 0n;
    });
    hookMethod(process, engine, clsName, 'validAdSizes', '@16@0:8', false, (_p, cpu) => (
      BigInt(getBannerState(engine, ptrOf(cpu.x[0]), isAdManager).validAdSizes)
    ));
    hookMethod(process, engine, clsName, 'setValidAdSizes:', 'v24@0:8@16', false, (p, cpu) => {
      const b = getBannerState(engine, ptrOf(cpu.x[0]), isAdManager);
      if (b.validAdSizes) releaseObj(p, b.validAdSizes);
      b.validAdSizes = cpu.x[2] ? retainObj(p, cpu.x[2]) : 0;
      return 0n;
    });
    hookMethod(process, engine, clsName, 'recordImpression', 'v16@0:8', false, (p, cpu) => {
      const b = getBannerState(engine, ptrOf(cpu.x[0]), isAdManager);
      fireBannerImpression(p, engine, b);
      return 0n;
    });
    hookMethod(process, engine, clsName, 'loadRequest:', 'v24@0:8@16', false, (p, cpu) => {
      const b = getBannerState(engine, ptrOf(cpu.x[0]), isAdManager);
      startBannerLoad(p, engine, b);
      return 0n;
    });
    hookMethod(process, engine, clsName, 'layoutSubviews', 'v16@0:8', false, (p, cpu) => {
      const self = ptrOf(cpu.x[0]);
      if (engine.uiviewLayoutSubviewsImp) {
        callGuest(p, engine.uiviewLayoutSubviewsImp, [BigInt(self), BigInt(sel(p, 'layoutSubviews'))]);
      }
      const b = engine.banners.get(self);
      if (b?.cardView) {
        const bounds = msgSendRect(p, self, 'bounds');
        if (bounds.width > 10 && bounds.height > 10) {
          msgSend(p, b.cardView, 'setFrame:', [], { floats: [0, 0, bounds.width, bounds.height] });
        }
      }
      return 0n;
    });
    hookMethod(process, engine, clsName, 'dealloc', 'v16@0:8', false, (p, cpu) => {
      const self = ptrOf(cpu.x[0]);
      const b = engine.banners.get(self);
      if (b) {
        b.destroyed = true;
        if (b.pendingToken) cancelGuest(engine, b.pendingToken);
        if (b.cardView) releaseObj(p, b.cardView);
        if (b.actionTarget) releaseObj(p, b.actionTarget);
        if (b.responseInfoPtr) releaseObj(p, b.responseInfoPtr);
        if (b.paidHandler) releaseBlock(p, b.paidHandler);
        if (b.validAdSizes) releaseObj(p, b.validAdSizes);
        engine.banners.delete(self);
        if (engine.activeBannerPtr === self) engine.activeBannerPtr = 0;
      }
      if (engine.uiviewDeallocImp) {
        cpu.jumpTo = engine.uiviewDeallocImp;
        return undefined;
      }
      return 0n;
    });
  };

  hookBannerClass('GADBannerView', false);

  // 3. Full-screen ad loaders (GAMInterstitialAd BEFORE GADInterstitialAd)
  const hookFullScreenLoad = (clsName, format, dynClassName) => {
    if (!cls(process, clsName)) return;
    hookMethod(process, engine, clsName, 'loadWithAdUnitID:request:completionHandler:', 'v40@0:8@16@24@?32', true, (p, cpu) => {
      const adUnitId = readNSString(p, cpu.x[2]) ?? '';
      loadFullScreenAd(p, engine, { format, dynClassName, adUnitId, completionBlockPtr: ptrOf(cpu.x[4]) });
      return 0n;
    });
    // Also support GADAppOpenAd's legacy 4-arg orientation variant
    if (format === 'appOpen') {
      hookMethod(process, engine, clsName, 'loadWithAdUnitID:request:orientation:completionHandler:', 'v48@0:8@16@24q32@?40', true, (p, cpu) => {
        const adUnitId = readNSString(p, cpu.x[2]) ?? '';
        loadFullScreenAd(p, engine, { format, dynClassName, adUnitId, completionBlockPtr: ptrOf(cpu.x[5]) });
        return 0n;
      });
    }
  };
  hookFullScreenLoad('GAMInterstitialAd', 'interstitial', 'LabGADInterstitialAd');
  hookFullScreenLoad('GADInterstitialAd', 'interstitial', 'LabGADInterstitialAd');
  hookFullScreenLoad('GADRewardedAd', 'rewarded', 'LabGADRewardedAd');
  hookFullScreenLoad('GADRewardedInterstitialAd', 'rewardedInterstitial', 'LabGADRewardedInterstitialAd');
  hookFullScreenLoad('GADAppOpenAd', 'appOpen', 'LabGADAppOpenAd');

  // 4. GADAdLoader
  if (cls(process, 'GADAdLoader')) {
    const loaderOf = (ptr) => {
      let l = engine.loaders.get(ptr);
      if (!l) {
        l = { ptr, adUnitId: '', rootViewController: 0, delegate: 0, loading: false };
        engine.loaders.set(ptr, l);
      }
      return l;
    };
    hookMethod(process, engine, 'GADAdLoader', 'initWithAdUnitID:rootViewController:adTypes:options:', '@48@0:8@16@24@32@40', false, (p, cpu) => {
      const self = ptrOf(cpu.x[0]);
      const l = loaderOf(self);
      l.adUnitId = readNSString(p, cpu.x[2]) ?? '';
      l.rootViewController = ptrOf(cpu.x[3]);
      return BigInt(self);
    });
    hookMethod(process, engine, 'GADAdLoader', 'adUnitID', '@16@0:8', false, (p, cpu) => (
      BigInt(makeNSString(p, loaderOf(ptrOf(cpu.x[0])).adUnitId))
    ));
    hookMethod(process, engine, 'GADAdLoader', 'delegate', '@16@0:8', false, (_p, cpu) => (
      BigInt(loaderOf(ptrOf(cpu.x[0])).delegate)
    ));
    hookMethod(process, engine, 'GADAdLoader', 'setDelegate:', 'v24@0:8@16', false, (_p, cpu) => {
      loaderOf(ptrOf(cpu.x[0])).delegate = ptrOf(cpu.x[2]);
      return 0n;
    });
    hookMethod(process, engine, 'GADAdLoader', 'isLoading', 'B16@0:8', false, (_p, cpu) => (
      BigInt(loaderOf(ptrOf(cpu.x[0])).loading ? 1 : 0)
    ));
    hookMethod(process, engine, 'GADAdLoader', 'loadRequest:', 'v24@0:8@16', false, (p, cpu) => {
      startNativeLoad(p, engine, loaderOf(ptrOf(cpu.x[0])));
      return 0n;
    });
    hookMethod(process, engine, 'GADAdLoader', 'dealloc', 'v16@0:8', false, (_p, cpu) => {
      engine.loaders.delete(ptrOf(cpu.x[0]));
      if (engine.nsObjectDeallocImp) {
        cpu.jumpTo = engine.nsObjectDeallocImp;
        return undefined;
      }
      return 0n;
    });
  }

  // 5. GADNativeAdView
  if (cls(process, 'GADNativeAdView')) {
    const nvOf = (ptr) => {
      let nv = engine.nativeViews.get(ptr);
      if (!nv) {
        nv = { ptr, nativeAd: 0, actionTarget: 0 };
        engine.nativeViews.set(ptr, nv);
      }
      return nv;
    };
    const initNv = (p, self, x, y, w, h) => (
      engine.uiviewInitWithFrameImp
        ? ptrOf(callGuest(p, engine.uiviewInitWithFrameImp, [BigInt(self), BigInt(sel(p, 'initWithFrame:'))], { floats: [x, y, w, h] }))
        : self
    );
    hookMethod(process, engine, 'GADNativeAdView', 'initWithFrame:', '@48@0:8{CGRect={CGPoint=dd}{CGSize=dd}}16', false, (p, cpu) => {
      const self = initNv(p, ptrOf(cpu.x[0]), cpu.getD(0), cpu.getD(1), cpu.getD(2), cpu.getD(3));
      if (self) nvOf(self);
      return BigInt(self);
    });
    hookMethod(process, engine, 'GADNativeAdView', 'init', '@16@0:8', false, (p, cpu) => {
      const self = initNv(p, ptrOf(cpu.x[0]), 0, 0, 0, 0);
      if (self) nvOf(self);
      return BigInt(self);
    });
    const slotProps = [
      'headlineView', 'bodyView', 'callToActionView', 'iconView', 'imageView',
      'advertiserView', 'priceView', 'starRatingView', 'storeView', 'mediaView', 'adChoicesView',
    ];
    for (const prop of slotProps) {
      const setter = `set${prop[0].toUpperCase()}${prop.slice(1)}:`;
      hookMethod(process, engine, 'GADNativeAdView', prop, '@16@0:8', false, (_p, cpu) => (
        BigInt(nvOf(ptrOf(cpu.x[0]))[prop] ?? 0)
      ));
      hookMethod(process, engine, 'GADNativeAdView', setter, 'v24@0:8@16', false, (_p, cpu) => {
        nvOf(ptrOf(cpu.x[0]))[prop] = ptrOf(cpu.x[2]);
        return 0n;
      });
    }
    hookMethod(process, engine, 'GADNativeAdView', 'nativeAd', '@16@0:8', false, (_p, cpu) => (
      BigInt(nvOf(ptrOf(cpu.x[0])).nativeAd ?? 0)
    ));
    hookMethod(process, engine, 'GADNativeAdView', 'setNativeAd:', 'v24@0:8@16', false, (p, cpu) => {
      const self = ptrOf(cpu.x[0]);
      const nativePtr = ptrOf(cpu.x[2]);
      const nv = nvOf(self);
      if (nv.nativeAd) releaseObj(p, nv.nativeAd);
      nv.nativeAd = nativePtr ? retainObj(p, nativePtr) : 0;
      const st = nativePtr ? engine.adObjects.get(nativePtr) : null;
      if (st) bindNativeAdToView(p, engine, nativePtr, st, self);
      return 0n;
    });
    hookMethod(process, engine, 'GADNativeAdView', 'dealloc', 'v16@0:8', false, (p, cpu) => {
      const self = ptrOf(cpu.x[0]);
      const nv = engine.nativeViews.get(self);
      if (nv) {
        if (nv.nativeAd) releaseObj(p, nv.nativeAd);
        if (nv.actionTarget) releaseObj(p, nv.actionTarget);
        engine.nativeViews.delete(self);
      }
      if (engine.uiviewDeallocImp) {
        cpu.jumpTo = engine.uiviewDeallocImp;
        return undefined;
      }
      return 0n;
    });
  }

  // 6. GADMediaView
  if (cls(process, 'GADMediaView')) {
    const mvOf = (ptr) => {
      let mv = engine.mediaViews.get(ptr);
      if (!mv) {
        mv = { ptr, mediaContent: 0, imageView: 0 };
        engine.mediaViews.set(ptr, mv);
      }
      return mv;
    };
    hookMethod(process, engine, 'GADMediaView', 'initWithFrame:', '@48@0:8{CGRect={CGPoint=dd}{CGSize=dd}}16', false, (p, cpu) => {
      const self = engine.uiviewInitWithFrameImp
        ? ptrOf(callGuest(p, engine.uiviewInitWithFrameImp, [BigInt(ptrOf(cpu.x[0])), BigInt(sel(p, 'initWithFrame:'))], { floats: [cpu.getD(0), cpu.getD(1), cpu.getD(2), cpu.getD(3)] }))
        : ptrOf(cpu.x[0]);
      if (self) mvOf(self);
      return BigInt(self);
    });
    hookMethod(process, engine, 'GADMediaView', 'mediaContent', '@16@0:8', false, (_p, cpu) => (
      BigInt(mvOf(ptrOf(cpu.x[0])).mediaContent)
    ));
    hookMethod(process, engine, 'GADMediaView', 'setMediaContent:', 'v24@0:8@16', false, (p, cpu) => {
      const self = ptrOf(cpu.x[0]);
      const mc = ptrOf(cpu.x[2]);
      const mv = mvOf(self);
      if (mv.mediaContent) releaseObj(p, mv.mediaContent);
      mv.mediaContent = mc ? retainObj(p, mc) : 0;
      if (mv.imageView) {
        msgSend(p, mv.imageView, 'removeFromSuperview');
        releaseObj(p, mv.imageView);
        mv.imageView = 0;
      }
      const img = mc && respondsTo(p, mc, 'mainImage') ? ptrOf(msgSend(p, mc, 'mainImage')) : 0;
      const ivCls = cls(p, 'UIImageView');
      if (img && ivCls) {
        const b = msgSendRect(p, self, 'bounds');
        const iv = ptrOf(msgSend(p, ptrOf(msgSend(p, ivCls, 'alloc')), 'initWithImage:', [img]));
        if (iv) {
          autoreleaseObj(p, iv);
          msgSend(p, iv, 'setFrame:', [], { floats: [0, 0, b.width > 0 ? b.width : 280, b.height > 0 ? b.height : 156] });
          msgSend(p, self, 'addSubview:', [iv]);
          mv.imageView = retainObj(p, iv);
        }
      }
      requestRedraw(p);
      return 0n;
    });
    hookMethod(process, engine, 'GADMediaView', 'layoutSubviews', 'v16@0:8', false, (p, cpu) => {
      const self = ptrOf(cpu.x[0]);
      if (engine.uiviewLayoutSubviewsImp) {
        callGuest(p, engine.uiviewLayoutSubviewsImp, [BigInt(self), BigInt(sel(p, 'layoutSubviews'))]);
      }
      const mv = engine.mediaViews.get(self);
      if (mv?.imageView) {
        const b = msgSendRect(p, self, 'bounds');
        if (b.width > 0 && b.height > 0) {
          msgSend(p, mv.imageView, 'setFrame:', [], { floats: [0, 0, b.width, b.height] });
        }
      }
      return 0n;
    });
    hookMethod(process, engine, 'GADMediaView', 'dealloc', 'v16@0:8', false, (p, cpu) => {
      const self = ptrOf(cpu.x[0]);
      const mv = engine.mediaViews.get(self);
      if (mv) {
        if (mv.mediaContent) releaseObj(p, mv.mediaContent);
        if (mv.imageView) releaseObj(p, mv.imageView);
        engine.mediaViews.delete(self);
      }
      if (engine.uiviewDeallocImp) {
        cpu.jumpTo = engine.uiviewDeallocImp;
        return undefined;
      }
      return 0n;
    });
  }

  // 7. ASIdentifierManager (IDFA & Limit Ad Tracking) — hooked only while Google Ads test engine is active
  if (cls(process, 'ASIdentifierManager')) {
    hookMethod(process, engine, 'ASIdentifierManager', 'advertisingIdentifier', '@16@0:8', false, (p) => {
      const sdk = engine.config.sdk;
      const uuid = sdk.limitAdTracking ? ZERO_UUID : sdk.adId;
      return BigInt(makeNSUUID(p, uuid));
    });
    hookMethod(process, engine, 'ASIdentifierManager', 'isAdvertisingTrackingEnabled', 'B16@0:8', false, () => (
      engine.config.sdk.limitAdTracking ? 0n : 1n
    ));
  }

  engine.installed = true;
}

// ---- Public API ----------------------------------------------------------------------------------------------------

/**
 * Applies (or live-updates) the Google Mobile Ads test engine configuration on `process`.
 * When `config.enabled` is true and the process contains Google Mobile Ads SDK classes, installs/keeps hooks;
 * when false, restores all original SDK & ASIdentifierManager IMPs cleanly.
 */
export function applyAdsConfig(process, rawConfig) {
  if (!process) return defaultAdsState();
  let engine = getEngineState(process);
  const cfg = sanitizeAdsConfig(rawConfig, { defaultEnabled: false });
  if (!engine) {
    engine = createEngineState(process, cfg);
    process[STATE_KEY] = engine;
  } else {
    // Re-probe if not yet detected (e.g. framework loaded dynamically)
    if (!engine.sdkDetected) {
      const info = detectGoogleAdsSdk(process);
      engine.sdkDetected = info.detected;
      engine.detectedClasses = info.classes;
      if (info.appId) engine.appId = info.appId;
    }
  }

  const wasEnabled = engine.config.enabled;
  engine.config = cfg;
  engine.attempts.clear();

  if (cfg.enabled && engine.sdkDetected) {
    if (!engine.installed) {
      installAdsHooks(process, engine);
      logAd(process, `Google Mobile Ads test engine active (preset=${cfg.preset}, ${engine.installedHooks.length} SDK entry points, appId=${engine.appId ?? 'none'})`, 'default');
    } else if (!wasEnabled) {
      logAd(process, `Google Mobile Ads test engine enabled (preset=${cfg.preset})`, 'default');
    } else {
      logAd(process, `Google Mobile Ads config updated live (preset=${cfg.preset}, outcome=${cfg.defaults.outcome}, fillRate=${cfg.defaults.fillRate}%)`, 'info');
    }
  } else if (!cfg.enabled && engine.installed) {
    cancelAllTimers(engine);
    if (engine.activeFullscreen) dismissActiveFullscreen(process, engine);
    if (engine.activeInspector) dismissAdInspector(process, engine, 0);
    uninstallHooks(process, engine);
    logAd(process, 'Google Mobile Ads test engine disabled (SDK restored to unmodified IMPs)', 'info');
  }

  const snap = describeAdsState(process);
  notifyState(process);
  return snap;
}

/** Triggers a live user-initiated ad event/action on currently loaded or active ads. */
export function triggerAdsAction(process, action) {
  const engine = getEngineState(process);
  if (!engine || !engine.config.enabled) {
    return { ok: false, reason: 'Google Ads test engine is not active on this runtime.', state: describeAdsState(process) };
  }
  const kind = String(action?.action ?? '');
  const banner = engine.activeBannerPtr ? engine.banners.get(engine.activeBannerPtr) : null;
  const fs = engine.activeFullscreen;
  const nativePtr = engine.activeNativePtr;

  switch (kind) {
    case 'click-banner':
      if (!banner?.loaded || banner.destroyed) return { ok: false, reason: 'No loaded Banner ad to click.', state: describeAdsState(process) };
      fireBannerClick(process, engine, banner, { openClose: true });
      break;
    case 'swipe-banner':
      if (!banner?.loaded || banner.destroyed) return { ok: false, reason: 'No loaded Banner ad for swipe click.', state: describeAdsState(process) };
      fireBannerClick(process, engine, banner, { swipe: true, openClose: false });
      break;
    case 'impression-banner':
      if (!banner?.loaded || banner.destroyed) return { ok: false, reason: 'No loaded Banner ad.', state: describeAdsState(process) };
      banner.impressionFired = false;
      fireBannerImpression(process, engine, banner);
      break;
    case 'paid-banner': {
      if (!banner?.loaded || banner.destroyed) return { ok: false, reason: 'No loaded Banner ad.', state: describeAdsState(process) };
      const plan = { ...(banner.lastPlan ?? resolveAdPlan(engine.config, { format: 'banner', adUnitId: banner.adUnitId })), emitPaidEvent: true };
      emitPaidEvent(process, engine, {
        paidHandler: banner.paidHandler,
        delegate: banner.delegate,
        delegateSel: 'bannerView:didRecordPaidEventWithAdValue:',
        adObjPtr: banner.ptr,
        plan,
        format: 'banner',
        adUnitId: banner.adUnitId,
      });
      break;
    }
    case 'grant-reward':
      if (!fs?.isRewarded) return { ok: false, reason: 'No active Rewarded full-screen ad.', state: describeAdsState(process) };
      grantActiveReward(process, engine);
      break;
    case 'click-fullscreen':
      if (!fs) return { ok: false, reason: 'No active full-screen ad.', state: describeAdsState(process) };
      fireFullscreenClick(process, engine);
      break;
    case 'paid-fullscreen': {
      const target = fs?.state
        ?? (engine.lastLoadedByFormat.interstitial && engine.adObjects.get(engine.lastLoadedByFormat.interstitial))
        ?? (engine.lastLoadedByFormat.rewarded && engine.adObjects.get(engine.lastLoadedByFormat.rewarded))
        ?? null;
      if (!target) return { ok: false, reason: 'No loaded or active full-screen ad.', state: describeAdsState(process) };
      emitPaidEvent(process, engine, {
        paidHandler: target.paidHandler,
        delegate: target.delegate,
        delegateSel: 'ad:didRecordPaidEventWithAdValue:',
        adObjPtr: target.ptr,
        plan: { ...target.plan, emitPaidEvent: true },
        format: target.format,
        adUnitId: target.adUnitId,
      });
      break;
    }
    case 'dismiss-fullscreen':
      if (fs) {
        dismissActiveFullscreen(process, engine);
      } else if (engine.activeInspector) {
        dismissAdInspector(process, engine, 0);
      } else {
        return { ok: false, reason: 'No active full-screen ad or Ad Inspector.', state: describeAdsState(process) };
      }
      break;
    case 'click-native':
      if (!nativePtr || !engine.adObjects.has(nativePtr)) return { ok: false, reason: 'No loaded Native ad.', state: describeAdsState(process) };
      fireNativeClick(process, engine, nativePtr);
      break;
    case 'impression-native': {
      const st = nativePtr ? engine.adObjects.get(nativePtr) : null;
      if (!st) return { ok: false, reason: 'No loaded Native ad.', state: describeAdsState(process) };
      st.impressionFired = false;
      fireNativeImpression(process, engine, nativePtr);
      break;
    }
    case 'paid-native': {
      const st = nativePtr ? engine.adObjects.get(nativePtr) : null;
      if (!st) return { ok: false, reason: 'No loaded Native ad.', state: describeAdsState(process) };
      emitPaidEvent(process, engine, {
        paidHandler: st.paidHandler,
        plan: { ...st.plan, emitPaidEvent: true },
        format: 'native',
        adUnitId: st.adUnitId,
      });
      break;
    }
    case 'app-event': {
      const name = String(action?.name ?? 'test_event').slice(0, 80);
      const info = String(action?.info ?? 'payload').slice(0, 200);
      const nameNs = makeNSString(process, name);
      const infoNs = makeNSString(process, info);
      recordEvent(process, engine, { kind: 'app-event', format: banner ? 'banner' : (fs?.format ?? 'gam'), detail: `${name}=${info}` });
      if (banner?.appEventDelegate && respondsTo(process, banner.appEventDelegate, 'adView:didReceiveAppEvent:withInfo:')) {
        msgSend(process, banner.appEventDelegate, 'adView:didReceiveAppEvent:withInfo:', [banner.ptr, nameNs, infoNs]);
      } else if (fs?.state?.appEventDelegate && respondsTo(process, fs.state.appEventDelegate, 'interstitialAd:didReceiveAppEvent:withInfo:')) {
        msgSend(process, fs.state.appEventDelegate, 'interstitialAd:didReceiveAppEvent:withInfo:', [fs.adPtr, nameNs, infoNs]);
      }
      break;
    }
    case 'clear-events':
      engine.events.length = 0;
      notifyState(process);
      break;
    default:
      return { ok: false, reason: `Unknown ads action: ${kind}`, state: describeAdsState(process) };
  }

  requestRedraw(process);
  return { ok: true, state: describeAdsState(process) };
}

function defaultAdsState() {
  return {
    sdkDetected: false,
    enabled: false,
    preset: 'fill',
    appId: null,
    initialized: false,
    initStatus: null,
    requestConfig: null,
    counters: { inits: 0, loads: 0, fills: 0, failures: 0, impressions: 0, clicks: 0, rewards: 0, paidEvents: 0, paidTotalMicros: 0 },
    detectedUnits: [],
    activeAds: {
      banner: false, bannerUnit: null, fullscreen: null, native: false, nativeUnit: null,
      loadedInterstitial: false, loadedRewarded: false, loadedRewardedInterstitial: false, loadedAppOpen: false,
    },
    events: [],
  };
}

/** Plain serializable snapshot of the Google Ads engine state for the UI panel and diagnostics summary. */
export function describeAdsState(process) {
  if (!process) return defaultAdsState();
  const engine = getEngineState(process);
  if (!engine) {
    const info = detectGoogleAdsSdk(process);
    return { ...defaultAdsState(), sdkDetected: info.detected, appId: info.appId };
  }
  const activeBanner = engine.activeBannerPtr ? engine.banners.get(engine.activeBannerPtr) : null;
  const activeNative = engine.activeNativePtr ? engine.adObjects.get(engine.activeNativePtr) : null;
  const loadedOf = (fmt) => {
    const p = engine.lastLoadedByFormat[fmt];
    const st = p ? engine.adObjects.get(p) : null;
    return !!(st && !st.shown);
  };
  return {
    sdkDetected: engine.sdkDetected,
    enabled: engine.config.enabled,
    preset: engine.config.preset,
    appId: engine.appId,
    initialized: engine.initialized,
    initStatus: engine.initStatusSummary,
    requestConfig: { ...engine.requestConfigSummary },
    counters: { ...engine.counters },
    detectedUnits: [...engine.unitStats.values()].map((u) => ({ ...u })),
    activeAds: {
      banner: !!(activeBanner && activeBanner.loaded && !activeBanner.destroyed),
      bannerUnit: activeBanner?.adUnitId ?? null,
      fullscreen: engine.activeFullscreen && !engine.activeFullscreen.dismissed ? {
        format: engine.activeFullscreen.format,
        adUnitId: engine.activeFullscreen.state.adUnitId,
        countdownLeft: engine.activeFullscreen.countdownLeft,
        rewardGranted: engine.activeFullscreen.rewardGranted,
        isRewarded: engine.activeFullscreen.isRewarded,
      } : null,
      native: !!(activeNative && !activeNative.destroyed),
      nativeUnit: activeNative?.adUnitId ?? null,
      loadedInterstitial: loadedOf('interstitial'),
      loadedRewarded: loadedOf('rewarded'),
      loadedRewardedInterstitial: loadedOf('rewardedInterstitial'),
      loadedAppOpen: loadedOf('appOpen'),
    },
    events: engine.events.slice(-100),
  };
}

/** Human-readable lines for the run report and Diagnostics summary. */
export function adsSummaryLines(process) {
  const st = describeAdsState(process);
  if (!st.enabled || !st.sdkDetected) return [];
  const c = st.counters;
  return [
    `Google Ads test engine: active (preset=${st.preset ?? 'custom'}, appId=${st.appId ?? 'none'}, initialized=${st.initialized ? (st.initStatus?.state ?? 'yes') : 'no'})`,
    `  loads=${c.loads} fills=${c.fills} failures=${c.failures} impressions=${c.impressions} clicks=${c.clicks} rewards=${c.rewards} paid=${c.paidEvents} (${c.paidTotalMicros} micros)`,
  ];
}
