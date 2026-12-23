// The virtual device's screens, Dynamic Type sizes and defaults. Only what was measured is stated as measured.
//
// iPhone 17: 402 x 874 pt at 3x, safe area 62 / 0 / 34 / 0 (top, leading, bottom, trailing), measured in the iOS Simulator
// (ios-swiftui/ios-reference/device-metrics.json: screenPoints, displayScale, geometrySafeAreaInsets; systemVersion "27.0").
// Every other entry is marked `measured: false`: the size and scale are Apple's published logical resolutions, the insets and corner radius are estimates
// until they are measured the same way. The page shows that mark next to the name.

import { sanitizeHostMap, redirectsTextToHostMap } from './net-rules.mjs';
import { defaultAdsConfig, sanitizeAdsConfig } from './lib/google-ads-config.js';
import { DEFAULT_NETWORK_CONDITION, sanitizeNetworkCondition } from './lib/network-conditions.js';
/** The enabled Redirect hosts rules as "from = to" lines (the engine's trace names them). */
export const hostMapText = (rules) => (rules ?? []).filter((r) => r.enabled !== false && r.from && r.to).map((r) => `${r.from} = ${r.to}`).join('\n');

export const SYSTEM_VERSION = '27.2';   // the virtual device's OS version, as macho/libsystem/device.js (DEFAULT_DEVICE.osVersion 27.2.0): one identity for every app

// Screens (points, scale) are Apple's published logical resolutions. Safe-area insets and corner radii are measured for the iPhone 17 only; for the
// others they follow the measured device of the same screen class (Dynamic Island 62 pt on the 402/440 pt screens as measured, 59 pt on the 393/430 pt ones,
// notch 47 pt, Home button 20 pt) and are estimates (`measured: false`) until each is measured on the iOS Simulator reference.
const island = (id, name, width, height, top = 62) => ({ id, name, width, height, scale: 3, safeArea: { top, leading: 0, bottom: 34, trailing: 0 }, cornerRadius: 55, island: true, measured: false });
const notch = (id, name, width, height, top = 47) => ({ id, name, width, height, scale: 3, safeArea: { top, leading: 0, bottom: 34, trailing: 0 }, cornerRadius: 47, island: false, measured: false });
export const DEVICES = Object.freeze([
  { id: 'iphone-17', name: 'iPhone 17', width: 402, height: 874, scale: 3, safeArea: { top: 62, leading: 0, bottom: 34, trailing: 0 }, cornerRadius: 55, island: true, measured: true },
  island('iphone-17-pro', 'iPhone 17 Pro', 402, 874),
  island('iphone-17-pro-max', 'iPhone 17 Pro Max', 440, 956),
  island('iphone-air', 'iPhone Air', 420, 912),
  notch('iphone-16e', 'iPhone 16e', 390, 844),
  island('iphone-16', 'iPhone 16', 393, 852, 59),
  island('iphone-16-plus', 'iPhone 16 Plus', 430, 932, 59),
  island('iphone-16-pro', 'iPhone 16 Pro', 402, 874),
  island('iphone-16-pro-max', 'iPhone 16 Pro Max', 440, 956),
  island('iphone-15', 'iPhone 15', 393, 852, 59),
  island('iphone-15-plus', 'iPhone 15 Plus', 430, 932, 59),
  island('iphone-15-pro', 'iPhone 15 Pro', 393, 852, 59),
  island('iphone-15-pro-max', 'iPhone 15 Pro Max', 430, 932, 59),
  notch('iphone-14', 'iPhone 14', 390, 844),
  notch('iphone-14-plus', 'iPhone 14 Plus', 428, 926),
  notch('iphone-13-mini', 'iPhone 13 mini', 375, 812, 50),
  { id: 'iphone-se', name: 'iPhone SE (3rd generation)', width: 375, height: 667, scale: 2, safeArea: { top: 20, leading: 0, bottom: 0, trailing: 0 }, cornerRadius: 0, island: false, home: false, measured: false },
]);

export const DEFAULT_DEVICE = 'iphone-17';

/** The size categories of Dynamic Type, smallest first; index 3 (Large) is the default. */
export const DYNAMIC_TYPE = Object.freeze([
  { id: 'xSmall', label: 'Extra small' }, { id: 'small', label: 'Small' }, { id: 'medium', label: 'Medium' }, { id: 'large', label: 'Large' },
  { id: 'xLarge', label: 'Extra large' }, { id: 'xxLarge', label: 'Extra extra large' }, { id: 'xxxLarge', label: 'Extra extra extra large' },
  { id: 'accessibility1', label: 'Accessibility 1' }, { id: 'accessibility2', label: 'Accessibility 2' }, { id: 'accessibility3', label: 'Accessibility 3' },
  { id: 'accessibility4', label: 'Accessibility 4' }, { id: 'accessibility5', label: 'Accessibility 5' },
]);

export const LANGUAGES = Object.freeze([['en', 'English'], ['pt', 'Português'], ['es', 'Español'], ['fr', 'Français'], ['de', 'Deutsch'], ['it', 'Italiano'], ['ja', '日本語'], ['zh-Hans', '简体中文'], ['ar', 'العربية'], ['he', 'עברית']]);
export const REGIONS = Object.freeze([['US', 'United States (US)'], ['BR', 'Brazil (BR)'], ['GB', 'United Kingdom (GB)'], ['PT', 'Portugal (PT)'], ['ES', 'Spain (ES)'], ['FR', 'France (FR)'], ['DE', 'Germany (DE)'], ['IT', 'Italy (IT)'], ['JP', 'Japan (JP)'], ['CN', 'China (CN)'], ['IN', 'India (IN)'], ['SA', 'Saudi Arabia (SA)'], ['IL', 'Israel (IL)']]);
export const TIME_ZONES = Object.freeze(['UTC', 'America/Sao_Paulo', 'America/New_York', 'America/Los_Angeles', 'Europe/London', 'Europe/Lisbon', 'Europe/Berlin', 'Asia/Tokyo', 'Asia/Kolkata', 'Australia/Sydney']);

export const DEFAULT_SETTINGS = Object.freeze({
  device: DEFAULT_DEVICE, custom: { width: 402, height: 874, scale: 3 }, orientation: 'portrait', dynamicType: 3, dark: false, reduceMotion: false,
  locale: 'en', region: 'US', timeZone: 'UTC', hour24: false, battery: 100, charging: true, statusClock: 'fixed', statusTime: '09:41',   // full and charging, as the simulator references show it
  network: { connectivity: 'online', condition: { ...DEFAULT_NETWORK_CONDITION }, allowAll: true, hosts: '', proxy: '', hostMap: [], clientCertHosts: '', clientCertAuto: true },   // hostMap: Redirect hosts, [{ from, to, enabled }] (the Android lab's shape, lib/host-map.js); condition: latency/bandwidth/packet-loss profile; clientCertHosts / clientCertAuto: mTLS client certificate hosts & automatic detection
  arm64Translate: true, translateOnWorkers: false, cgRasterWasm: false, parallelThreads: true, engine: 'binary', memoryMiB: 0, tolerate: 'off', fatalTrapMode: 'stop', faultReport: false, thrownErrors: true, eventSeconds: 25,
  // translateOnWorkers: hot regions emitted and compiled on compiler Workers (?engine-query=tcompile=worker); cgRasterWasm: CoreGraphics' fills as native WebAssembly
  // (?engine-query=cgwasm=1). Both off by default (new modes); the key replaces compilerWorkers, whose stored true (the old default) is dropped by sanitizeSettings
  keepContainer: true, frameGraph: false, safeArea: false, layoutBounds: false, camera: 'pattern',
  ads: defaultAdsConfig({ enabled: true }),
  location: { enabled: false, latitude: '', longitude: '', accuracy: '' },
  devModule: '', devSample: 0,
  swiftuiConfig: 'release', launchArgs: '', translationCache: true, systemTranslationCache: true, systemImageWarm: true, clock: 'hybrid', renderer: 'cpu', headlessRender: false,   // systemImageWarm: the page fetches the libraries every app maps while it is idle (engines/binary/sysimage-warm.mjs; off via Controls or ?engine-query=syswarm=0)
    // systemTranslationCache: the shipped cache of the system libraries (on by default; opt out via Controls or ?engine-query=systcache=0)   // the optimized SwiftUI image by default; launch arguments (the guest's argv after the executable); the persistent translation cache
});

export const deviceById = (id) => DEVICES.find((d) => d.id === id) ?? DEVICES[0];

/** The geometry of the device in the orientation chosen: size in points, scale, safe area insets rotated with the device (landscape insets measured for the iPhone 17). */
export function geometryFor(settings) {
  const base = settings.device === 'custom' ? { id: 'custom', name: 'Custom', width: settings.custom.width, height: settings.custom.height, scale: settings.custom.scale, safeArea: { top: 0, leading: 0, bottom: 0, trailing: 0 }, cornerRadius: 0, island: false, measured: false } : deviceById(settings.device);
  const landscape = settings.orientation === 'landscape';
  const s = base.safeArea;
  // In landscape (landscapeRight, the side a rotation goes to) the top is free, the island side's inset is on both sides and the home indicator keeps a
  // bottom inset of 20: measured on the iOS reference for the iPhone 17 (uikit/tests/expected/apps/uikit-rotate-rotate.log: safe area 0,62,20,62); the
  // other screens follow it as estimates.
  const safeArea = landscape ? { top: 0, leading: s.top ? s.top : 0, bottom: s.bottom ? 20 : 0, trailing: s.top ? s.top : 0 } : { ...s };
  return { id: base.id, name: base.name, width: landscape ? base.height : base.width, height: landscape ? base.width : base.height, scale: base.scale, safeArea, cornerRadius: base.cornerRadius, island: base.island, home: base.home !== false && base.safeArea.bottom > 0, measured: base.measured, landscape, landscapeMeasured: base.measured === true };
}

/** Launch arguments as typed: whitespace separated, "double quotes" and (parentheses) keep spaces together (-AppleLanguages "(pt-BR)"). */
export function parseArgs(text) { const out = []; for (const m of String(text ?? '').matchAll(/"([^"]*)"|(\S+)/g)) out.push(m[1] ?? m[2]); return out; }

/** The deviceConfig the engines receive (see engine-api.mjs). */
export function deviceConfigFor(settings) {
  const g = geometryFor(settings), dt = DYNAMIC_TYPE[settings.dynamicType] ?? DYNAMIC_TYPE[3];
  return {
    model: g.name, widthPt: g.width, heightPt: g.height, scale: g.scale, safeArea: g.safeArea, cornerRadius: g.cornerRadius, orientation: settings.orientation,
    appearance: settings.dark ? 'dark' : 'light', dynamicType: dt.id, locale: `${settings.locale}_${settings.region}`, language: settings.locale, region: settings.region, timeZone: settings.timeZone, hour24: settings.hour24,
    reduceMotion: settings.reduceMotion, systemVersion: SYSTEM_VERSION, battery: { level: settings.battery, charging: settings.charging },
    network: { connectivity: settings.network.connectivity, condition: sanitizeNetworkCondition(settings.network.condition), allowAll: settings.network.allowAll, hosts: settings.network.hosts, hostMap: settings.network.hostMap, redirects: hostMapText(settings.network.hostMap), clientCertHosts: settings.network.clientCertHosts ?? '', clientCertAuto: settings.network.clientCertAuto === true },   // redirects: the same rules as text, for the engine's trace line
    swiftuiConfig: settings.swiftuiConfig, launchArgs: parseArgs(settings.launchArgs), translationCache: settings.translationCache, systemTranslationCache: settings.systemTranslationCache === true, clock: settings.clock, keepContainer: settings.keepContainer, arm64Translate: settings.arm64Translate, translateOnWorkers: settings.translateOnWorkers === true, cgRasterWasm: settings.cgRasterWasm === true, parallelThreads: settings.parallelThreads !== false, memoryMiB: settings.memoryMiB, tolerate: settings.tolerate, fatalTrapMode: settings.fatalTrapMode ?? 'stop', faultReport: settings.faultReport === true, thrownErrors: settings.thrownErrors !== false, eventSeconds: settings.eventSeconds,
    ads: sanitizeAdsConfig(settings.ads, { defaultEnabled: true }),
  };
}

/** Merges stored settings over the defaults, keeping only keys and types the defaults have (a damaged store changes nothing else). */
export function sanitizeSettings(raw) {
  const out = structuredClone(DEFAULT_SETTINGS);
  const walk = (target, source) => {
    if (!source || typeof source !== 'object') return;
    for (const key of Object.keys(target)) {
      if (!(key in source)) continue;
      const want = target[key], got = source[key];
      if (want && typeof want === 'object') walk(want, got);
      else if (typeof want === typeof got && (typeof got !== 'number' || Number.isFinite(got))) target[key] = got;
    }
  };
  walk(out, raw);
  // Redirect hosts: the list as kept; settings saved before it (a text "host = http://127.0.0.1:8080" per line, network.redirects) are read into the same rules
  out.network.hostMap = Array.isArray(raw?.network?.hostMap) ? sanitizeHostMap(raw.network.hostMap) : redirectsTextToHostMap(typeof raw?.network?.redirects === 'string' ? raw.network.redirects : '');
  out.network.condition = sanitizeNetworkCondition(raw?.network?.condition);
  if (Array.isArray(raw?.network?.clientCertHosts)) out.network.clientCertHosts = raw.network.clientCertHosts.map((v) => String(v ?? '').trim()).filter(Boolean).join(', ');
  out.ads = sanitizeAdsConfig(raw?.ads, { defaultEnabled: true });
  if (out.device !== 'custom' && !DEVICES.some((d) => d.id === out.device)) out.device = DEFAULT_DEVICE;
  if (out.clock !== 'hybrid' && out.clock !== 'host' && out.clock !== 'paced') out.clock = 'hybrid';
  if (out.renderer !== 'cpu' && out.renderer !== 'gpu') out.renderer = 'cpu';   // the page's renderer (Controls › Execution › Rendering): CPU (2D canvas) by default; GPU (WebGPU) falls back transparently to CPU if unavailable
  if (!['stop', 'park', 'pause'].includes(out.fatalTrapMode)) out.fatalTrapMode = 'stop';
  out.dynamicType = Math.min(DYNAMIC_TYPE.length - 1, Math.max(0, Math.round(out.dynamicType)));
  out.battery = Math.min(100, Math.max(0, Math.round(out.battery)));
  if (!['portrait', 'landscape'].includes(out.orientation)) out.orientation = 'portrait';
  for (const k of ['width', 'height']) out.custom[k] = Math.min(4096, Math.max(100, Math.round(out.custom[k])));
  out.custom.scale = [1, 2, 3].includes(out.custom.scale) ? out.custom.scale : 3;
  return out;
}
