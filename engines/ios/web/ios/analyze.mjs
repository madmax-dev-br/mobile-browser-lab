// Describes an iOS app bundle without running it: Info.plist, the main executable's Mach-O, embedded frameworks and what the page shows in its "App" summary.
// analyzeBundle(bundle) -> appInfo (plain data, structured-clone safe except for bigint addresses, which are kept as bigint).
// Refusals are named: each is { code, title, message } and `canRun` is false while any is present.
import { parsePlist, PlistError, urlSchemesFromPlist } from './plist.mjs';
import { readContainer, parseMachO, readImports, importsByLibrary, readCodeSignature, sectionBytes, MachOError, CPU, PLATFORMS, libraryShortName } from './macho.mjs';

export const REFUSALS = {
  'no-info-plist': (d) => ({ title: 'No Info.plist', message: `${d.bundle} has no Info.plist at its top: an iOS app bundle always has one, so this is not an app bundle the lab can open.` }),
  'bad-info-plist': (d) => ({ title: 'Info.plist cannot be read', message: `Info.plist could not be parsed (${d.reason}).` }),
  'no-executable': (d) => ({ title: 'No executable', message: d.name ? `Info.plist names the executable "${d.name}" (CFBundleExecutable) but the bundle has no such file.` : 'Info.plist has no CFBundleExecutable: there is nothing to run.' }),
  'not-macho': (d) => ({ title: 'The executable is not a Mach-O file', message: `${d.path} is not a Mach-O image (${d.reason}).` }),
  'encrypted': (d) => ({ title: 'FairPlay-encrypted binary', message: `${d.path} is encrypted: its LC_ENCRYPTION_INFO${d.is64 ? '_64' : ''} has cryptid = ${d.cryptid} (FairPlay), which is how App Store and TestFlight builds are delivered. The lab does not decrypt anything and cannot run these: build the app yourself as a developer build (Xcode: Debug, or a development-signed build that is not archived for the App Store) and open that .ipa or .app instead.` }),
  'arm64e-only': (d) => ({ title: 'arm64e only', message: `${d.path} has only an arm64e slice (pointer authentication). The lab's CPU engine runs arm64 and does not implement pointer authentication, so an arm64e-only binary is refused; build the app for arm64 (the default for third-party apps).` }),
  'no-arm64': (d) => ({ title: 'No arm64 slice', message: `${d.path} has no arm64 slice (it has: ${d.archs.join(', ') || 'none'}). The lab runs arm64 only (the architecture of iPhone apps and of the Apple silicon simulator).` }),
  'wrong-platform': (d) => ({ title: `Built for ${d.platform}`, message: `${d.path} is built for ${d.platform} (LC_BUILD_VERSION platform ${d.id}), not for iOS or the iOS Simulator. The lab runs iPhone apps.` }),
  'not-a-program': (d) => ({ title: 'Not a program', message: `${d.path} is a Mach-O ${d.filetype}, not an executable: only an executable (MH_EXECUTE with LC_MAIN) can be started.` }),
  'not-iphone': (d) => ({ title: 'Not an iPhone app', message: `Info.plist's UIDeviceFamily is ${JSON.stringify(d.family)}: the app does not support iPhone (family 1), and the lab's device is an iPhone.` }),
};
const refusal = (code, data) => ({ code, ...REFUSALS[code](data) });

const ORIENTATIONS = { UIInterfaceOrientationPortrait: 'portrait', UIInterfaceOrientationPortraitUpsideDown: 'portrait upside down', UIInterfaceOrientationLandscapeLeft: 'landscape left', UIInterfaceOrientationLandscapeRight: 'landscape right' };
const FAMILY = { 1: 'iPhone', 2: 'iPad', 3: 'Apple TV', 4: 'Apple Watch', 6: 'Mac', 7: 'Apple Vision' };

const isoDate = (d) => (d instanceof Date && !Number.isNaN(d.getTime()) ? d.toISOString().slice(0, 10) : null);

/** Splits `bytes` of an executable into its container and chooses the slice the lab would run: arm64 first, falling back to arm64e. */
function chooseSlice(container) {
  return container.slices.find((s) => s.arch === 'arm64' || s.arch === 'arm64v8')
    ?? container.slices.find((s) => s.arch === 'arm64e')
    ?? null;
}

/** Parses the entitlements text (XML plist) from a signature or a section, or returns null. */
function entitlementsFrom(text) {
  if (!text) return null;
  try { return parsePlist(new TextEncoder().encode(text)); } catch { return null; }
}

/** The embedded provisioning profile (CMS wrapper around an XML plist): the interesting fields, or null. */
export function readProvisioning(bytes) {
  const text = new TextDecoder('latin1').decode(bytes);
  const start = text.indexOf('<?xml'), end = text.indexOf('</plist>');
  if (start < 0 || end < 0) return { present: true, readable: false };
  try {
    const plist = parsePlist(new TextEncoder().encode(text.slice(start, end + 8)));
    const ents = plist.Entitlements ?? {};
    return {
      present: true, readable: true, name: plist.Name ?? null, teamName: plist.TeamName ?? null, teamId: plist.TeamIdentifier?.[0] ?? null,
      expires: isoDate(plist.ExpirationDate), allDevices: plist.ProvisionsAllDevices === true, devices: Array.isArray(plist.ProvisionedDevices) ? plist.ProvisionedDevices.length : 0,
      getTaskAllow: ents['get-task-allow'] === true, applicationIdentifier: ents['application-identifier'] ?? null, platform: plist.Platform ?? null,
    };
  } catch (error) { return { present: true, readable: false, reason: error.message }; }
}

/**
 * Lists a BOM store (Assets.car is one, written by CoreUI): { blocks: number, names: [{ name, length }] } from the named variables of its table (CARHEADER, RENDITIONS, FACETKEYS...).
 * Only detects and lists; the renditions themselves are not decoded.
 */
export function listBomBlocks(bytes) {
  if (bytes.length < 512 || new TextDecoder().decode(bytes.subarray(0, 8)) !== 'BOMStore') throw new Error('Assets.car is not a BOM store');
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const numBlocks = v.getUint32(12, false), indexOffset = v.getUint32(16, false), indexLength = v.getUint32(20, false), varsOffset = v.getUint32(24, false), varsLength = v.getUint32(28, false);
  if (varsOffset + varsLength > bytes.length || indexOffset + indexLength > bytes.length) throw new Error('BOM store tables run past the file');
  const count = v.getUint32(varsOffset, false), names = [];
  let p = varsOffset + 4;
  for (let i = 0; i < count && p + 5 <= varsOffset + varsLength; i++) {
    const index = v.getUint32(p, false), len = bytes[p + 4]; p += 5;
    const name = new TextDecoder().decode(bytes.subarray(p, p + len)); p += len;
    // the index table: count, then (offset, length) per block
    const entry = indexOffset + 4 + index * 8, length = entry + 8 <= indexOffset + indexLength ? v.getUint32(entry + 4, false) : null;
    names.push({ name, length });
  }
  return { blocks: numBlocks, names };
}

/** Range-reads only the BOMStore header + index/vars tables without inflating/reading a multi-MiB Assets.car. */
async function listBomBlocksRanged(bundle, path) {
  const fullSize = bundle.size(path) ?? 0;
  if (fullSize < 512 || !bundle.canRange?.(path)) return null;
  const head = await bundle.readRange(path, 0, 512);
  if (!head || head.length < 512) return null;
  if (new TextDecoder().decode(head.subarray(0, 8)) !== 'BOMStore') throw new Error('Assets.car is not a BOM store');
  const hv = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const numBlocks = hv.getUint32(12, false), indexOffset = hv.getUint32(16, false), indexLength = hv.getUint32(20, false), varsOffset = hv.getUint32(24, false), varsLength = hv.getUint32(28, false);
  if (varsOffset + varsLength > fullSize || indexOffset + indexLength > fullSize) throw new Error('BOM store tables run past the file');
  if (indexLength > 8 * 1048576 || varsLength > 4 * 1048576) return null;
  const [idxBytes, varBytes] = await Promise.all([
    bundle.readRange(path, indexOffset, indexLength),
    bundle.readRange(path, varsOffset, varsLength),
  ]);
  if (!idxBytes || idxBytes.length < indexLength || !varBytes || varBytes.length < varsLength) return null;
  const iv = new DataView(idxBytes.buffer, idxBytes.byteOffset, idxBytes.byteLength);
  const vv = new DataView(varBytes.buffer, varBytes.byteOffset, varBytes.byteLength);
  const dec = new TextDecoder();
  const count = vv.getUint32(0, false), names = [];
  let p = 4;
  for (let i = 0; i < count && p + 5 <= varBytes.length; i++) {
    const index = vv.getUint32(p, false), len = varBytes[p + 4]; p += 5;
    const name = dec.decode(varBytes.subarray(p, p + len)); p += len;
    const entry = 4 + index * 8, length = entry + 8 <= idxBytes.length ? iv.getUint32(entry + 4, false) : null;
    names.push({ name, length });
  }
  return { blocks: numBlocks, names };
}

/** Sizes written the way the page shows them. */
export const formatBytes = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KiB` : `${(n / 1048576).toFixed(1)} MiB`);

async function analyzeMachO(bundle, path, { deep = false } = {}) {
  const fullSize = bundle.size(path) ?? 0;
  // an embedded library is described from its header and load commands: its first 256 KiB are read, and the whole file only when they do not hold them
  if (!deep && fullSize > HEAD_BYTES) { const r = await analyzeMachOBytes(await bundle.readHead(path, HEAD_BYTES), path, fullSize, {}); if (r.ok || r.notMachO) return r; }
  // For large random-access binaries (stored .ipa entries / local files), range-read only the header and __LINKEDIT/entitlements instead of reading & CRC-32-ing 150+ MiB during open.
  if (deep && fullSize > HEAD_BYTES && bundle.canRange?.(path)) {
    const ranged = await analyzeMachORanged(bundle, path, fullSize);
    if (ranged) return ranged;
  }
  return analyzeMachOBytes(await bundle.read(path), path, null, { deep });
}
const HEAD_BYTES = 256 * 1024;
const MAX_RANGE_LINKEDIT = 32 * 1024 * 1024;
async function analyzeMachORanged(bundle, path, fullSize) {
  let head;
  try { head = await bundle.readHead(path, HEAD_BYTES); } catch { return null; }
  const result = { path, size: fullSize, ok: false, refusals: [] };
  let container;
  try { container = readContainer(head); } catch (error) { result.error = error.message; result.notMachO = /magic|not a Mach-O/i.test(error.message); return result; }
  result.format = container.fat ? 'fat' : 'thin';
  result.slices = container.slices.map((s) => ({ arch: s.arch, cputype: s.cputype, cpusubtype: s.cpusubtype, offset: s.offset, size: container.fat ? s.size : fullSize }));
  const slice = chooseSlice(container) ?? container.slices[0];
  const sliceSize = container.fat ? slice.size : fullSize;
  result.chosen = slice.arch;
  result.hasArm64 = !!chooseSlice(container);
  let sliceHead;
  if (slice.offset === 0) sliceHead = head;
  else {
    try { sliceHead = await bundle.readRange(path, slice.offset, Math.min(HEAD_BYTES, sliceSize)); } catch { return null; }
    if (!sliceHead) return null;
  }
  let image;
  try { image = parseMachO(sliceHead); } catch { return null; }   // load commands may exceed HEAD_BYTES; fall back to full read
  Object.assign(result, {
    ok: true, arch: image.arch, ptrAuthABI: image.ptrAuthABI, filetype: image.filetypeName, pie: image.pie, uuid: image.uuid, platform: image.platform, platformName: image.platformName, minOS: image.minOS, sdk: image.sdk,
    tools: image.tools, installName: image.installName, rpaths: image.rpaths, entryOffset: image.entryOffset, hasSwift: image.hasSwift, hasObjC: image.hasObjC, swiftSections: image.swiftSections,
    dylibs: image.dylibs, encryption: image.encryption ? { cryptid: image.encryption.cryptid, cryptoff: image.encryption.cryptoff, cryptsize: image.encryption.cryptsize } : null,
    swiftTypeCount: Math.floor(Number(image.sections.find((x) => x.name === '__swift5_types')?.size ?? 0n) / 4), hasCodeSignature: !!image.codeSignature, hasChainedFixups: !!image.chainedFixups, symbolCount: image.symtab?.nsyms ?? 0,
    segments: image.segments.map((s) => ({ name: s.name, vmaddr: s.vmaddr, vmsize: s.vmsize, fileoff: s.fileoff, filesize: s.filesize, sections: s.nsects })),
    textVmaddr: image.textVmaddr, vmsize: image.vmsize,
  });
  // Gather the bounding byte range in __LINKEDIT needed for imports, code signature, and N_OSO debug stabs.
  let minOff = Infinity, maxOff = 0;
  const addSpan = (off, sz) => { if (sz > 0) { if (off < minOff) minOff = off; if (off + sz > maxOff) maxOff = off + sz; } };
  if (image.chainedFixups) addSpan(image.chainedFixups.offset, image.chainedFixups.size);
  if (image.symtab) { addSpan(image.symtab.symoff, image.symtab.nsyms * 16); addSpan(image.symtab.stroff, image.symtab.strsize); }
  if (image.codeSignature) addSpan(image.codeSignature.offset, image.codeSignature.size);
  if (maxOff > minOff) {
    if (maxOff > sliceSize || maxOff - minOff > MAX_RANGE_LINKEDIT) return null;
    const leBytes = await bundle.readRange(path, slice.offset + minOff, maxOff - minOff);
    if (!leBytes || leBytes.length < maxOff - minOff) return null;
    const shifted = {
      ...image,
      chainedFixups: image.chainedFixups ? { offset: image.chainedFixups.offset - minOff, size: image.chainedFixups.size } : null,
      symtab: image.symtab ? { ...image.symtab, symoff: image.symtab.symoff - minOff, stroff: image.symtab.stroff - minOff } : null,
      codeSignature: image.codeSignature ? { offset: image.codeSignature.offset - minOff, size: image.codeSignature.size } : null,
    };
    try { const { source, imports, undefinedSymbols } = readImports(leBytes, shifted); result.importsSource = source; result.importsByLibrary = importsByLibrary(undefinedSymbols); result.boundImportCount = imports.length; } catch (error) { result.importsError = error.message; }
    try { result.signature = readCodeSignature(leBytes, shifted); } catch (error) { result.signatureError = error.message; }
    if (shifted.symtab) {
      const { symoff, nsyms } = shifted.symtab;
      let oso = 0; if (symoff + nsyms * 16 <= leBytes.length) for (let i = 0; i < nsyms; i++) if (leBytes[symoff + i * 16 + 4] === 0x66) oso++;
      result.debugMapEntries = oso;
    }
  } else {
    result.importsSource = 'none'; result.importsByLibrary = []; result.boundImportCount = 0;
    result.signature = null;
    if (image.symtab) result.debugMapEntries = 0;
  }
  try {
    const entSec = image.sections.find((s) => s.segment === '__TEXT' && s.name === '__entitlements');
    if (entSec && entSec.offset && Number(entSec.size) > 0) {
      const entBytes = await bundle.readRange(path, slice.offset + entSec.offset, Number(entSec.size));
      if (entBytes) result.sectionEntitlements = entitlementsFrom(new TextDecoder().decode(entBytes));
    }
  } catch (error) { result.entitlementsError = error.message; }
  if (image.encryption && image.encryption.cryptid !== 0) result.refusals.push(refusal('encrypted', { path, cryptid: image.encryption.cryptid, is64: image.loadCommands.includes(0x2c) }));
  return result;
}
async function analyzeMachOBytes(bytes, path, fullSize, { deep = false }) {
  const result = { path, size: fullSize ?? bytes.length, ok: false, refusals: [] };
  let container;
  try { container = readContainer(bytes); } catch (error) { result.error = error.message; result.notMachO = /magic|not a Mach-O/i.test(error.message); return result; }
  result.format = container.fat ? 'fat' : 'thin';
  result.slices = container.slices.map((s) => ({ arch: s.arch, cputype: s.cputype, cpusubtype: s.cpusubtype, offset: s.offset, size: s.size }));
  const slice = chooseSlice(container) ?? container.slices[0];
  result.chosen = slice.arch;
  result.hasArm64 = !!chooseSlice(container);
  let image;
  try { image = parseMachO(bytes.subarray(slice.offset, slice.offset + slice.size)); } catch (error) { result.error = error.message; return result; }
  const thin = bytes.subarray(slice.offset, slice.offset + slice.size);
  Object.assign(result, {
    ok: true, arch: image.arch, ptrAuthABI: image.ptrAuthABI, filetype: image.filetypeName, pie: image.pie, uuid: image.uuid, platform: image.platform, platformName: image.platformName, minOS: image.minOS, sdk: image.sdk,
    tools: image.tools, installName: image.installName, rpaths: image.rpaths, entryOffset: image.entryOffset, hasSwift: image.hasSwift, hasObjC: image.hasObjC, swiftSections: image.swiftSections,
    dylibs: image.dylibs, encryption: image.encryption ? { cryptid: image.encryption.cryptid, cryptoff: image.encryption.cryptoff, cryptsize: image.encryption.cryptsize } : null,
    swiftTypeCount: Math.floor(Number(image.sections.find((x) => x.name === '__swift5_types')?.size ?? 0n) / 4), hasCodeSignature: !!image.codeSignature, hasChainedFixups: !!image.chainedFixups, symbolCount: image.symtab?.nsyms ?? 0,
    segments: image.segments.map((s) => ({ name: s.name, vmaddr: s.vmaddr, vmsize: s.vmsize, fileoff: s.fileoff, filesize: s.filesize, sections: s.nsects })),
    textVmaddr: image.textVmaddr, vmsize: image.vmsize,
  });
  if (deep) {
    try { const { source, imports, undefinedSymbols } = readImports(thin, image); result.importsSource = source; result.importsByLibrary = importsByLibrary(undefinedSymbols); result.boundImportCount = imports.length; } catch (error) { result.importsError = error.message; }
    try { result.signature = readCodeSignature(thin, image); } catch (error) { result.signatureError = error.message; }
    try {
      const entitlementsSection = sectionBytes(thin, image, '__TEXT', '__entitlements');
      if (entitlementsSection) result.sectionEntitlements = entitlementsFrom(new TextDecoder().decode(entitlementsSection));
    } catch (error) { result.entitlementsError = error.message; }
    if (image.symtab) {
      // N_OSO stabs (0x66) point at object files: unlinked debug info, which only a debug link leaves in the executable
      const { symoff, nsyms } = image.symtab, view = new DataView(thin.buffer, thin.byteOffset, thin.byteLength);
      let oso = 0; if (symoff + nsyms * 16 <= thin.length) for (let i = 0; i < nsyms; i++) if (thin[symoff + i * 16 + 4] === 0x66) oso++;
      result.debugMapEntries = oso; void view;
    }
  }
  // refusals that belong to this image
  if (image.encryption && image.encryption.cryptid !== 0) result.refusals.push(refusal('encrypted', { path, cryptid: image.encryption.cryptid, is64: image.loadCommands.includes(0x2c) }));
  return result;
}

/** Whether a plist value (array or dict from UIRequiredDeviceCapabilities) is shown as a list of names. */
const capabilityList = (v) => (Array.isArray(v) ? v : v && typeof v === 'object' ? Object.entries(v).map(([k, on]) => (on === true ? k : `${k}=${on}`)) : []);

/**
 * The summary of a bundle. Never throws for a malformed app: problems come back as `refusals` (the app cannot run) or `warnings` (it can still be inspected).
 */
export async function analyzeBundle(bundle) {
  const info = {
    kind: 'ios-app', source: bundle.source, container: bundle.kind, bundleDir: bundle.name, fileCount: bundle.entries.size,
    totalSize: [...bundle.entries.values()].reduce((a, e) => a + e.size, 0), refusals: [], warnings: [...bundle.warnings], canRun: false,
  };
  const paths = bundle.paths();
  info.hasAssetsCar = bundle.has('Assets.car');
  info.assetsCar = null;
  if (info.hasAssetsCar) { try { info.assetsCar = (await listBomBlocksRanged(bundle, 'Assets.car')) ?? listBomBlocks(await bundle.read('Assets.car')); } catch (error) { info.assetsCar = { error: error.message }; } }
  info.lprojs = [...new Set(paths.filter((p) => /^[^/]+\.lproj\//.test(p)).map((p) => p.split('/')[0].replace('.lproj', '')))].sort();
  info.hasPkgInfo = bundle.has('PkgInfo');
  info.hasEmbeddedProvision = bundle.has('embedded.mobileprovision');
  info.storyboards = paths.filter((p) => /\.storyboardc?(\/|$)/.test(p)).map((p) => p.split('/')[0]).filter((v, i, a) => a.indexOf(v) === i);
  info.nibs = paths.filter((p) => /\.nib$/.test(p) || /\.nib\//.test(p)).length;
  info.frameworks = [];
  info.plugIns = [...new Set(paths.filter((p) => /^PlugIns\/[^/]+\.appex\//.test(p)).map((p) => p.split('/')[1]))];
  info.watchApps = [...new Set(paths.filter((p) => /^Watch\/[^/]+\.app\//.test(p)).map((p) => p.split('/')[1]))];
  info.debugDylib = null;
  info.images = [];

  // Info.plist
  let plist = null;
  const command = bundle.kind === 'command';   // a bare Mach-O program: no Info.plist, the one file is the executable
  if (command) plist = {};
  else if (!bundle.has('Info.plist')) info.refusals.push(refusal('no-info-plist', { bundle: bundle.name }));
  else {
    try { plist = parsePlist(await bundle.read('Info.plist')); }
    catch (error) { info.refusals.push(refusal('bad-info-plist', { reason: error instanceof PlistError ? error.message : String(error) })); }
  }
  info.plist = plist;
  const text = (k) => (typeof plist?.[k] === 'string' ? plist[k] : null);
  Object.assign(info, {
    bundleId: text('CFBundleIdentifier'), displayName: text('CFBundleDisplayName') ?? text('CFBundleName') ?? null, bundleName: text('CFBundleName'),
    shortVersion: text('CFBundleShortVersionString'), buildVersion: text('CFBundleVersion'), minimumOS: text('MinimumOSVersion'), executableName: text('CFBundleExecutable'),
    platformName: text('DTPlatformName'), sdkName: text('DTSDKName'), xcode: text('DTXcode'), xcodeBuild: text('DTXcodeBuild'), supportedPlatforms: Array.isArray(plist?.CFBundleSupportedPlatforms) ? plist.CFBundleSupportedPlatforms : [],
    principalClass: text('NSPrincipalClass'), mainStoryboard: text('UIMainStoryboardFile'), launchStoryboard: text('UILaunchStoryboardName'),
    requiresFullScreen: plist?.UIRequiresFullScreen === true, requiredCapabilities: capabilityList(plist?.UIRequiredDeviceCapabilities),
    statusBarHidden: plist?.UIStatusBarHidden === true, statusBarStyle: text('UIStatusBarStyle'), interfaceStyle: text('UIUserInterfaceStyle'),
    fileSharing: plist?.UIFileSharingEnabled === true, appTransportSecurity: plist?.NSAppTransportSecurity ? Object.keys(plist.NSAppTransportSecurity) : [],
    privacyUsage: plist ? Object.keys(plist).filter((k) => /^NS.*UsageDescription$/.test(k)).sort() : [],
    urlSchemes: urlSchemesFromPlist(plist),
  });
  if (command) { info.commandLine = true; info.executableName = [...bundle.entries.keys()][0]; info.displayName = info.executableName; info.container = 'command'; }
  const family = Array.isArray(plist?.UIDeviceFamily) ? plist.UIDeviceFamily.map(Number) : [];
  info.deviceFamily = family; info.deviceFamilyNames = family.map((f) => FAMILY[f] ?? `family ${f}`);
  info.supportedOrientations = (Array.isArray(plist?.UISupportedInterfaceOrientations) ? plist.UISupportedInterfaceOrientations : []).map((o) => ORIENTATIONS[o] ?? String(o));
  info.supportedOrientationsPad = (Array.isArray(plist?.['UISupportedInterfaceOrientations~ipad']) ? plist['UISupportedInterfaceOrientations~ipad'] : []).map((o) => ORIENTATIONS[o] ?? String(o));
  info.launchScreen = plist?.UILaunchScreen ? { kind: 'UILaunchScreen', keys: Object.keys(plist.UILaunchScreen) } : plist?.UILaunchStoryboardName ? { kind: 'storyboard', name: plist.UILaunchStoryboardName } : (plist && 'UILaunchScreens' in plist) ? { kind: 'UILaunchScreens' } : null;
  const manifest = plist?.UIApplicationSceneManifest;
  info.sceneManifest = manifest ? {
    multipleScenes: manifest.UIApplicationSupportsMultipleScenes === true,
    configurations: Object.fromEntries(Object.entries(manifest.UISceneConfigurations ?? {}).map(([role, list]) => [role, (list ?? []).map((c) => ({ name: c.UISceneConfigurationName ?? null, delegate: c.UISceneDelegateClassName ?? null, storyboard: c.UISceneStoryboardFile ?? null }))])),
  } : null;
  if (family.length && !family.includes(1)) info.refusals.push(refusal('not-iphone', { family }));

  // main executable
  const exePath = info.executableName ?? null;
  if (plist && !exePath) info.refusals.push(refusal('no-executable', { name: null }));
  else if (plist && !bundle.has(exePath)) info.refusals.push(refusal('no-executable', { name: exePath }));
  else if (plist) {
    const exe = await analyzeMachO(bundle, exePath, { deep: true });
    info.executable = exe;
    if (!exe.ok) info.refusals.push(refusal('not-macho', { path: exePath, reason: exe.error }));
    else {
      if (command && exe.filetype !== 'executable') info.refusals.push(refusal('not-a-program', { path: exePath, filetype: exe.filetype }));
      info.refusals.push(...exe.refusals);
      if (!exe.hasArm64) {
        const archs = (exe.slices ?? []).map((s) => s.arch);
        info.refusals.push(refusal('no-arm64', { path: exePath, archs }));
      } else if (exe.chosen === 'arm64e') {
        info.warnings.push(`${exePath} has only an arm64e (pointer authentication) slice: pointer authentication instructions are emulated with canonicalized addresses.`);
      }
      if (exe.platform !== null && exe.platform !== 2 && exe.platform !== 7) info.refusals.push(refusal('wrong-platform', { path: exePath, platform: exe.platformName, id: exe.platform }));
      if (exe.platform === null) info.warnings.push(`${exePath} has no build version load command: the platform cannot be told.`);
    }
  }

  // the other Mach-O images: the debug dylib(s), Frameworks, plug-in executables stay listed only
  const imageCandidates = paths.filter((p) => (/\.dylib$/.test(p) && !/\//.test(p.replace(/^Frameworks\//, ''))) || /^Frameworks\/[^/]+\.framework\/[^/]+$/.test(p) || /^Frameworks\/[^/]+\.dylib$/.test(p));
  info.debugDylib = paths.find((p) => /^[^/]+\.debug\.dylib$/.test(p)) ?? null;
  const frameworkSeen = new Set();
  const imagePaths = imageCandidates.filter((path) => { if (path === exePath) return false; const framework = /^Frameworks\/([^/]+)\.framework\//.exec(path)?.[1]; return !(framework && path.split('/').pop() !== framework); });   // Info.plist, _CodeSignature, resources inside the framework are not images
  // the images are read several at a time (a head is a short read of the archive that waits on the file and the browser's deflate), and taken in order
  const analysed = new Map(), WINDOW = 8; let next = 0;
  const start = () => { if (next < imagePaths.length) { const path = imagePaths[next++], p = analyzeMachO(bundle, path, { deep: path === info.debugDylib }); p.catch(() => {}); analysed.set(path, p); } };
  for (let i = 0; i < WINDOW; i++) start();
  for (const path of imagePaths) {
    const framework = /^Frameworks\/([^/]+)\.framework\//.exec(path)?.[1];
    const result = await analysed.get(path); analysed.delete(path); start();
    if (!result.ok) { info.warnings.push(`${path} is not a readable Mach-O image (${result.error}).`); continue; }
    info.images.push(result);
    if (result.encryption && result.encryption.cryptid !== 0 && !info.refusals.some((r) => r.code === 'encrypted' && r.message.includes(path))) info.refusals.push(refusal('encrypted', { path, cryptid: result.encryption.cryptid, is64: true }));
    if (framework && !frameworkSeen.has(framework)) { frameworkSeen.add(framework); info.frameworks.push({ name: framework, path, arch: result.arch, platform: result.platformName, embedded: true }); }
    else if (!framework) info.frameworks.push({ name: path.split('/').pop(), path, arch: result.arch, platform: result.platformName, embedded: true, dylib: true });
  }
  if (info.executable?.ok) info.images.unshift(info.executable);

  // what the app links against
  const linked = new Map();
  const exeLibs = [...(info.executable?.dylibs ?? [])];
  const dbg = info.images.find((i) => i.path === info.debugDylib);
  for (const lib of [...exeLibs, ...(dbg?.dylibs ?? [])]) if (!linked.has(lib.name)) linked.set(lib.name, lib);
  const counts = new Map();
  for (const source of [info.executable, dbg]) for (const row of source?.importsByLibrary ?? []) counts.set(row.installName, (counts.get(row.installName) ?? 0) + row.count);
  info.linkedLibraries = [...linked.values()].map((lib) => ({
    name: lib.name, short: libraryShortName(lib.name), kind: lib.kind,
    origin: lib.name.startsWith('@rpath/') || lib.name.startsWith('@executable_path/') || lib.name.startsWith('@loader_path/') ? 'in the app bundle' : lib.name.startsWith('/System/') ? 'iOS system framework' : lib.name.startsWith('/usr/lib/swift/') ? 'Swift runtime (system)' : lib.name.startsWith('/usr/lib/') ? 'system library' : 'other',
    undefinedSymbols: counts.get(lib.name) ?? 0,
  })).sort((a, b) => b.undefinedSymbols - a.undefinedSymbols || a.short.localeCompare(b.short));
  info.undefinedSymbolCount = [...counts.values()].reduce((a, b) => a + b, 0);
  info.boundImportCount = [info.executable, dbg].reduce((a, c) => a + (c?.boundImportCount ?? 0), 0);
  info.undefinedByLibrary = [...counts].map(([installName, count]) => ({ installName, library: libraryShortName(installName), count })).sort((a, b) => b.count - a.count || a.library.localeCompare(b.library));

  // swift / objc, taken over the executable and its debug dylib (the stub executable of a debug-dylib build holds none)
  const code = [info.executable, dbg].filter(Boolean);
  info.swift = { present: code.some((c) => c.hasSwift) || info.linkedLibraries.some((l) => l.short === 'libswiftCore'), sections: [...new Set(code.flatMap((c) => c.swiftSections ?? []))].sort(), typeCounts: Object.fromEntries(info.images.filter((i) => i.swiftTypeCount).map((i) => [i.path, i.swiftTypeCount])), inDebugDylib: (dbg?.swiftTypeCount ?? 0) > (info.executable?.swiftTypeCount ?? 0) };
  info.objc = { present: code.some((c) => c.hasObjC) };

  // signature, entitlements and the provisioning profile: how it was built
  if (info.hasEmbeddedProvision) { try { info.provisioning = readProvisioning(await bundle.read('embedded.mobileprovision')); } catch (error) { info.provisioning = { present: true, readable: false, reason: error.message }; } }
  const exe = info.executable;
  const entitlements = entitlementsFrom(exe?.signature?.entitlementsXml) ?? exe?.sectionEntitlements ?? null;
  info.entitlements = entitlements ? Object.fromEntries(Object.entries(entitlements).map(([k, v]) => [k, typeof v === 'object' ? JSON.stringify(v) : v])) : null;
  const getTaskAllow = entitlements?.['get-task-allow'] === true || info.provisioning?.getTaskAllow === true;
  info.signature = exe?.signature ? { identifier: exe.signature.identifier, teamId: exe.signature.teamId, adhoc: exe.signature.adhoc, linkerSigned: exe.signature.linkerSigned } : null;
  const platform = exe?.platform;
  const debug = !!info.debugDylib || (exe?.debugMapEntries ?? 0) > 0 || getTaskAllow;
  info.buildKind = {
    platform: platform === 7 ? 'simulator' : platform === 2 ? 'device' : 'other',
    debug,
    text: platform === 7 ? `iOS Simulator build (${exe.arch})` : platform === 2 ? (getTaskAllow ? 'device build, development-signed (get-task-allow)' : info.hasEmbeddedProvision ? 'device build (provisioned, no get-task-allow)' : 'device build') : exe ? `${exe.platformName ?? 'unknown platform'} build` : 'unknown',
    why: [info.debugDylib ? `debug dylib ${info.debugDylib}` : null, (exe?.debugMapEntries ?? 0) > 0 ? `${exe.debugMapEntries} debug-map entries (N_OSO) in the symbol table` : null, getTaskAllow ? 'get-task-allow entitlement' : null].filter(Boolean),
  };
  info.encryption = !exe?.ok ? 'unknown' : exe.encryption ? (exe.encryption.cryptid === 0 ? 'not encrypted (LC_ENCRYPTION_INFO_64 cryptid 0)' : `FairPlay encrypted (cryptid ${exe.encryption.cryptid})`) : 'not encrypted (no encryption info command)';
  if (exe?.ok && exe.minOS && info.minimumOS && exe.minOS !== info.minimumOS) info.warnings.push(`Info.plist MinimumOSVersion is ${info.minimumOS} but the executable's LC_BUILD_VERSION minos is ${exe.minOS}.`);
  info.canRun = info.refusals.length === 0;
  return info;
}

export { MachOError, CPU, PLATFORMS };
