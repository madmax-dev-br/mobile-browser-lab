// Preflight static compatibility analyzer for iOS app bundles (.ipa, .app, bare Mach-O).
// Pure ESM, DOM-free, zero external dependencies. Consumes the appInfo produced by analyzeBundle() (ios/analyze.mjs).
import { SYSTEM_VERSION } from '../devices.mjs';

/**
 * Apple framework / runtime subsystem catalog detected from linked Mach-O libraries,
 * embedded frameworks, Info.plist privacy keys, and app bundle contents.
 * support: 'supported' | 'partial' | 'limited'
 */
export const SUBSYSTEM_RULES = Object.freeze([
  { id: 'swiftui', label: 'SwiftUI', support: 'supported', libs: ['SwiftUI', 'SwiftUICore'] },
  { id: 'uikit', label: 'UIKit', support: 'supported', libs: ['UIKit', 'UIKitCore'] },
  { id: 'coregraphics', label: 'CoreGraphics / QuartzCore', support: 'supported', libs: ['CoreGraphics', 'QuartzCore', 'CoreText', 'ImageIO'] },
  { id: 'foundation', label: 'Foundation / CoreFoundation', support: 'supported', libs: ['Foundation', 'CoreFoundation', 'Combine'] },
  { id: 'networking', label: 'Networking (CFNetwork / Network)', support: 'supported', libs: ['CFNetwork', 'Network'] },
  { id: 'sqlite', label: 'SQLite / CoreData / SwiftData', support: 'supported', libs: ['libsqlite3', 'CoreData', 'SwiftData'] },
  { id: 'security', label: 'Security / Keychain', support: 'supported', libs: ['Security'] },
  { id: 'location', label: 'CoreLocation', support: 'supported', libs: ['CoreLocation'], privacy: ['NSLocationWhenInUseUsageDescription', 'NSLocationAlwaysAndWhenInUseUsageDescription', 'NSLocationAlwaysUsageDescription'] },
  { id: 'notifications', label: 'UserNotifications', support: 'supported', libs: ['UserNotifications'] },
  { id: 'webkit', label: 'WebKit / SafariServices', support: 'partial', libs: ['WebKit', 'SafariServices'], warning: 'WebKit / SFSafariViewController detected: web pages load in sandboxed browser frames and bypass Endpoint mocks / HAR replay.' },
  { id: 'ads', label: 'Mobile Ads / Tracking', support: 'supported', libs: ['GoogleMobileAds', 'AdServices', 'AdSupport', 'AppTrackingTransparency'] },
  { id: 'storekit', label: 'StoreKit', support: 'partial', libs: ['StoreKit'], warning: 'StoreKit detected: App Store in-app purchases and receipts are not available in a browser sandbox.' },
  { id: 'av-media', label: 'AVFoundation / Camera / Media', support: 'partial', libs: ['AVFoundation', 'AVKit', 'CoreMedia', 'AudioToolbox', 'CoreAudio', 'Photos', 'PhotosUI'], privacy: ['NSCameraUsageDescription', 'NSMicrophoneUsageDescription', 'NSPhotoLibraryUsageDescription'], warning: 'AVFoundation / Camera / Media APIs detected: live hardware capture sessions and hardware codecs are limited in the browser.' },
  { id: 'gpu-3d', label: 'Metal / SceneKit / SpriteKit / OpenGL ES', support: 'limited', libs: ['Metal', 'MetalKit', 'MetalPerformanceShaders', 'SceneKit', 'SpriteKit', 'OpenGLES', 'GLKit'], warning: 'Hardware 3D / Metal graphics frameworks detected: native Metal command buffers are not emulated in the browser engine.' },
  { id: 'mapkit', label: 'MapKit', support: 'partial', libs: ['MapKit'], warning: 'MapKit detected: native Apple vector map tiles are not available in the browser.' },
  { id: 'arkit', label: 'ARKit / RealityKit', support: 'limited', libs: ['ARKit', 'RealityKit'], warning: 'ARKit / RealityKit detected: requires physical camera & motion tracking unavailable in the browser.' },
  { id: 'bluetooth', label: 'CoreBluetooth', support: 'limited', libs: ['CoreBluetooth'], privacy: ['NSBluetoothAlwaysUsageDescription', 'NSBluetoothPeripheralUsageDescription'], warning: 'CoreBluetooth detected: hardware Bluetooth Low Energy radios are unavailable in the browser engine.' },
  { id: 'nfc', label: 'CoreNFC', support: 'limited', libs: ['CoreNFC'], privacy: ['NFCReaderUsageDescription'], warning: 'CoreNFC detected: physical NFC reader hardware is unavailable in the browser.' },
  { id: 'healthkit', label: 'HealthKit', support: 'limited', libs: ['HealthKit'], privacy: ['NSHealthShareUsageDescription', 'NSHealthUpdateUsageDescription'], warning: 'HealthKit detected: on-device Apple Health store is unavailable in the browser.' },
  { id: 'biometrics', label: 'LocalAuthentication (Biometrics)', support: 'partial', libs: ['LocalAuthentication'], privacy: ['NSFaceIDUsageDescription'], warning: 'LocalAuthentication detected: hardware Face ID / Touch ID Secure Enclave is unavailable in the browser.' },
  { id: 'push', label: 'Push / Background / CloudKit', support: 'partial', libs: ['CloudKit', 'BackgroundTasks', 'PushKit'], warning: 'CloudKit / PushKit / BackgroundTasks detected: Apple Push Notification service and iCloud containers are not connected.' },
  { id: 'coreml', label: 'CoreML / Vision', support: 'partial', libs: ['CoreML', 'Vision'], warning: 'CoreML / Vision detected: Neural Engine / compiled ML models may be unsupported or slow.' },
]);

/** Core Darwin/iOS system libraries directly provided by the lab's libSystem and open Swift/ObjC/UIKit/SwiftUI stack. */
export const KNOWN_LAB_SYSTEM_LIBS = Object.freeze(new Set([
  'libSystem', 'libSystem.B', 'libobjc', 'libobjc.A', 'libc++', 'libc++abi', 'libz', 'libsqlite3', 'libiconv',
  'libxml2', 'libicucore', 'libicucore.A', 'libdispatch', 'libxpc', 'libdyld', 'libunwind', 'libcompression',
  'libswiftCore', 'libswift_Concurrency', 'libswift_StringProcessing', 'libswift_RegexParser', 'libswift_Observation',
  'libswiftDispatch', 'libswiftObjectiveC', 'libswiftFoundation', 'libswiftDarwin', 'libswiftCoreFoundation',
  'libswiftCoreGraphics', 'libswiftQuartzCore', 'libswiftUIKit', 'libswiftos', 'libswiftSIMDDarwin', 'libswiftsimd',
  'libswiftUniformTypeIdentifiers', 'libswiftDeveloperToolsSupport', 'libswiftSpatial', 'libswiftAccelerate',
  'Foundation', 'CoreFoundation', 'SwiftUI', 'SwiftUICore', 'UIKit', 'UIKitCore', 'CoreGraphics', 'QuartzCore',
  'CoreText', 'ImageIO', 'CFNetwork', 'Security', 'Combine', 'Observation', 'UniformTypeIdentifiers', 'CoreServices',
  'CoreLocation', 'UserNotifications', 'WebKit', 'SafariServices', 'AuthenticationServices', 'MobileCoreServices',
  'Accelerate', 'OSLog', 'SystemConfiguration', 'Network', 'DeveloperToolsSupport', 'CoreData', 'SwiftData',
]));

function normalizeShortLib(name) {
  return String(name ?? '')
    .replace(/\.dylib$/i, '')
    .replace(/\.(A|B|1|2|3)$/i, '')
    .trim();
}

function parseVersionNum(ver) {
  if (!ver) return null;
  const parts = String(ver).split('.').map((n) => Number(n));
  if (!parts.length || !Number.isFinite(parts[0])) return null;
  return parts[0] + (Number.isFinite(parts[1]) ? parts[1] / 100 : 0);
}

/**
 * Extracts a normalized Set of available installNames and short library names from a system-image manifest
 * (`manifest.json` `{ files: { path: { installName } } }`) or iterable of paths/installNames.
 */
export function normalizeImageLibSet(imageFiles) {
  if (!imageFiles) return null;
  const set = new Set();
  const addPath = (p) => {
    if (!p || typeof p !== 'string') return;
    set.add(p);
    const base = p.split('/').pop() ?? '';
    if (base) {
      set.add(base);
      set.add(base.replace(/\.dylib$/i, ''));
      set.add(normalizeShortLib(base));
    }
  };
  if (imageFiles instanceof Set || Array.isArray(imageFiles)) {
    for (const item of imageFiles) addPath(typeof item === 'string' ? item : item?.installName ?? item?.path);
  } else if (typeof imageFiles === 'object') {
    const files = imageFiles.files && typeof imageFiles.files === 'object' ? imageFiles.files : imageFiles;
    for (const [k, v] of Object.entries(files)) {
      addPath(k);
      if (v && typeof v === 'object' && v.installName) addPath(v.installName);
    }
  }
  return set.size ? set : null;
}

/**
 * Statically analyzes an iOS app bundle's `appInfo` (from `analyzeBundle()`) for browser lab compatibility.
 * @param {object} info - Output of `analyzeBundle(bundle)`.
 * @param {{ imageFiles?: object | Iterable<string> | null, systemVersion?: string }} [options]
 */
export function analyzeIpaCompatibility(info, { imageFiles = null, systemVersion = SYSTEM_VERSION } = {}) {
  if (!info || info.notAnApp) {
    return {
      appName: info?.name ?? 'unknown',
      bundleId: null,
      version: null,
      arch: null,
      platform: null,
      buildKind: info?.notAnApp ? 'source-dev-module' : 'unknown',
      level: info?.notAnApp ? 'likely-supported' : 'likely-blocked',
      score: info?.notAnApp ? 100 : 0,
      blockers: info?.notAnApp ? [] : ['No iOS app analysis available.'],
      warnings: [],
      subsystems: [],
      libraryCoverage: { total: 0, supported: 0, missing: [], weakMissing: [], embedded: 0, source: 'none' },
      recommendedOptions: { tolerant: false, relay: false },
    };
  }

  const exe = info.executable ?? null;
  const blockers = [];
  const warnings = [];
  let score = 100;

  // 1. Hard refusals from analyzeBundle()
  for (const r of info.refusals ?? []) {
    blockers.push(`${r.title}: ${r.message}`);
  }
  if (blockers.length > 0) score = 0;

  // 2. Gather linked library names, embedded frameworks, and Info.plist privacy keys
  const linked = info.linkedLibraries ?? [];
  const linkedShortSet = new Set();
  const linkedNormalizedSet = new Set();
  for (const lib of linked) {
    if (lib.short) {
      linkedShortSet.add(lib.short);
      linkedNormalizedSet.add(normalizeShortLib(lib.short));
    }
  }
  for (const fw of info.frameworks ?? []) {
    if (fw.name) {
      linkedShortSet.add(fw.name);
      linkedNormalizedSet.add(normalizeShortLib(fw.name));
    }
  }
  const privacySet = new Set(info.privacyUsage ?? []);

  // 3. Detect Apple frameworks & subsystems
  const subsystems = [];
  const subIds = new Set();
  for (const rule of SUBSYSTEM_RULES) {
    const matchedLib = (rule.libs ?? []).some((name) => linkedShortSet.has(name) || linkedNormalizedSet.has(normalizeShortLib(name)));
    const matchedPrivacy = (rule.privacy ?? []).some((key) => privacySet.has(key));
    if (matchedLib || matchedPrivacy) {
      subIds.add(rule.id);
      subsystems.push({ id: rule.id, label: rule.label, support: rule.support });
      if (rule.warning) {
        warnings.push(rule.warning);
        if (score > 0) score -= rule.support === 'limited' ? 18 : 6;
      }
    }
  }

  // 4. Classify system library coverage
  const imageSet = normalizeImageLibSet(imageFiles);
  const systemLibs = linked.filter((l) => l.origin === 'iOS system framework' || l.origin === 'Swift runtime (system)' || l.origin === 'system library');
  const embeddedLibs = linked.filter((l) => l.origin === 'in the app bundle');
  const supportedLibs = [];
  const missingStrong = [];
  const missingWeak = [];

  for (const lib of systemLibs) {
    const norm = normalizeShortLib(lib.short);
    const inImage = imageSet
      ? (imageSet.has(lib.name) || imageSet.has(lib.short) || imageSet.has(norm) || KNOWN_LAB_SYSTEM_LIBS.has(lib.short) || KNOWN_LAB_SYSTEM_LIBS.has(norm))
      : (KNOWN_LAB_SYSTEM_LIBS.has(lib.short) || KNOWN_LAB_SYSTEM_LIBS.has(norm));
    if (inImage) {
      supportedLibs.push(lib.short);
    } else if (lib.kind === 'weak') {
      missingWeak.push(lib.short);
    } else {
      missingStrong.push(lib.short);
    }
  }

  if (missingStrong.length > 0) {
    const sample = missingStrong.slice(0, 8).join(', ') + (missingStrong.length > 8 ? ` (+${missingStrong.length - 8} more)` : '');
    warnings.push(`${missingStrong.length} linked system framework${missingStrong.length === 1 ? '' : 's'} not in the lab's core set: ${sample}. Tolerant mode may be needed if invoked.`);
    if (score > 0) score -= Math.min(30, missingStrong.length * 6);
  }
  if (missingWeak.length > 0) {
    const sample = missingWeak.slice(0, 6).join(', ') + (missingWeak.length > 6 ? ` (+${missingWeak.length - 6} more)` : '');
    warnings.push(`${missingWeak.length} weak-linked system framework${missingWeak.length === 1 ? '' : 's'} absent (${sample}): app checks availability at runtime.`);
    if (score > 0) score -= Math.min(8, missingWeak.length * 2);
  }

  // 5. Architecture, OS version, extensions & build notes
  if (exe?.chosen === 'arm64e' || exe?.ptrAuthABI) {
    warnings.push('arm64e pointer-authentication slice: pointer authentication instructions are emulated with canonicalized addresses.');
    if (score > 0) score -= 8;
  }

  const appMinOS = parseVersionNum(info.minimumOS ?? exe?.minOS);
  const labOS = parseVersionNum(systemVersion) ?? 27.2;
  if (appMinOS !== null && appMinOS > labOS) {
    warnings.push(`Minimum iOS ${info.minimumOS ?? exe?.minOS} is newer than the lab platform version (iOS ${systemVersion}).`);
    if (score > 0) score -= 12;
  }

  if ((info.plugIns?.length ?? 0) > 0) {
    warnings.push(`${info.plugIns.length} embedded app extension${info.plugIns.length === 1 ? '' : 's'} (${info.plugIns.slice(0, 4).join(', ')}): app extensions are not executed in the lab.`);
  }
  if ((info.watchApps?.length ?? 0) > 0) {
    warnings.push(`Contains Watch app bundle (${info.watchApps.join(', ')}): only the iPhone app is executed.`);
  }
  for (const w of info.warnings ?? []) {
    if (!warnings.includes(w)) warnings.push(w);
  }

  score = Math.max(0, Math.min(100, Math.round(score)));

  // 6. Final verdict
  let level = 'likely-supported';
  if (blockers.length > 0) {
    level = 'likely-blocked';
  } else if (
    missingStrong.length > 0
    || subsystems.some((s) => s.support === 'limited')
    || (appMinOS !== null && appMinOS > labOS)
    || warnings.length >= 3
    || score < 75
  ) {
    level = 'partial';
  }

  const needsTolerant = missingStrong.length > 0 || subsystems.some((s) => s.support === 'limited');
  const needsRelay = subIds.has('networking') || subIds.has('webkit');

  return {
    appName: info.displayName ?? info.bundleDir ?? info.executableName ?? 'unknown',
    bundleId: info.bundleId ?? null,
    version: info.shortVersion ? `${info.shortVersion}${info.buildVersion ? ` (${info.buildVersion})` : ''}` : (info.buildVersion ?? null),
    arch: exe?.chosen ?? null,
    platform: exe?.platformName ?? info.buildKind?.platform ?? null,
    minOS: info.minimumOS ?? exe?.minOS ?? null,
    buildKind: info.buildKind?.text ?? (info.commandLine ? 'command-line Mach-O' : 'unknown'),
    swift: !!info.swift?.present,
    objc: !!info.objc?.present,
    undefinedSymbols: info.undefinedSymbolCount ?? 0,
    level,
    score,
    blockers,
    warnings,
    subsystems,
    libraryCoverage: {
      total: systemLibs.length,
      supported: supportedLibs.length,
      missing: missingStrong,
      weakMissing: missingWeak,
      embedded: embeddedLibs.length,
      source: imageSet ? 'system-image-manifest' : 'core-set',
    },
    recommendedOptions: {
      tolerant: needsTolerant,
      relay: needsRelay,
    },
  };
}

/** Formats an analyzeIpaCompatibility() report as human-readable text. */
export function formatIpaCompatReport(report) {
  const badge = {
    'likely-supported': 'LIKELY SUPPORTED',
    partial: 'PARTIAL',
    'likely-blocked': 'LIKELY BLOCKED',
  }[report.level] ?? String(report.level).toUpperCase();

  const lines = [
    `iOS App Compatibility: ${badge} (${report.score}/100)`,
    `App: ${report.appName}${report.bundleId ? ` (${report.bundleId})` : ''}${report.version ? ` v${report.version}` : ''}`,
    `Binary: ${report.arch ?? '?'} · ${report.platform ?? '?'} · minOS ${report.minOS ?? '?'} · ${report.buildKind}`,
    `Runtime: ${[report.swift ? 'Swift' : null, report.objc ? 'Objective-C' : null].filter(Boolean).join(' + ') || 'C / Mach-O'} · ${report.undefinedSymbols} undefined symbols`,
  ];

  if (report.subsystems.length) {
    lines.push(`Subsystems: ${report.subsystems.map((s) => `${s.label}${s.support === 'supported' ? '' : ` [${s.support}]`}`).join(', ')}`);
  }
  const cov = report.libraryCoverage;
  if (cov.total > 0 || cov.embedded > 0) {
    lines.push(`Libraries: ${cov.supported}/${cov.total} system frameworks covered (${cov.source})${cov.embedded ? `, ${cov.embedded} embedded` : ''}${cov.missing.length ? `, ${cov.missing.length} missing` : ''}`);
  }
  if (report.blockers.length) {
    lines.push('Blockers:');
    for (const b of report.blockers) lines.push(`  ! ${b}`);
  }
  if (report.warnings.length) {
    lines.push('Warnings:');
    for (const w of report.warnings) lines.push(`  * ${w}`);
  }
  const recs = [];
  if (report.recommendedOptions.tolerant) recs.push('tolerate: report');
  if (report.recommendedOptions.relay) recs.push('local relay (for cross-origin HTTPS/sockets)');
  lines.push(`Recommended options: ${recs.length ? recs.join(', ') : 'defaults'}`);
  return lines.join('\n');
}
