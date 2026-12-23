import { usesProcesses } from './system-programs.js?v=c69b9d5d6e0e';
import { APKError, APKRuntime, BinaryReader, DexFile, DexProgram, dottedName } from './apk-runtime.js?v=c69b9d5d6e0e';
import { detectReactNativeVersion, detectHermesBytecodeVersion, formatVersion } from './rn-version.js?v=c69b9d5d6e0e';
import { elfBuildId } from './elf-build-id.js?v=c69b9d5d6e0e';
const ARM64_LIB_DIR = 'lib/arm64-v8a/';
import { crc32 } from './zip-entry.js?v=c69b9d5d6e0e';
import { resolveDevice } from './device-profile.js?v=c69b9d5d6e0e';
import { resourceProfileFor } from './device-configuration.js?v=c69b9d5d6e0e';
import { JniBridge } from './jni-host.js?v=c69b9d5d6e0e';
import { providerForApk, shipsArm64ReactNative, withoutReactNativeForArm64 } from './native-provider-variants.js?v=c69b9d5d6e0e';
import { getDefaultJavacryptoProvider } from './javacrypto-native.js?v=c69b9d5d6e0e';
import { AndroidResources } from './android-resources.js?v=c69b9d5d6e0e';
import { AndroidPlatform, LAYOUTS_PROFILE_WIDGETS } from './android-platform.js?v=c69b9d5d6e0e';
import { LAYOUTS_PROFILE_ATTRIBUTES, LINE_BREAK_ATTRIBUTES } from './host-styleables.js?v=c69b9d5d6e0e';
import { FrameworkProvider } from './framework-provider.js?v=c69b9d5d6e0e';
import { APKArchive, takeDexPrecomputed } from './apk-archive.js?v=c69b9d5d6e0e';
import { createSyncRawInflater } from './zip-native.js?v=c69b9d5d6e0e';
import { identityTraceLine, checkCustomIdentity, customIdentityFor, deviceProperty } from './device-identity.js?v=c69b9d5d6e0e';
import { knownDigest } from './shared-asset-bytes.js?v=c69b9d5d6e0e';
export { APKArchive };

const _poolString = (text, utf16) => { const bytes = []; if (utf16) { bytes.push(text.length, 0); for (const c of text) bytes.push(c.charCodeAt(0), 0); bytes.push(0, 0); } else { bytes.push(text.length, text.length); for (const c of text) bytes.push(c.charCodeAt(0)); bytes.push(0); } return bytes; };
const _idBytes = id => [id & 255, (id >>> 8) & 255, (id >>> 16) & 255, (id >>> 24) & 255];
const _widgetTags = namesOfTags => namesOfTags.flatMap(name => [name, `android.widget.${name}`]).flatMap(tag => [_poolString(tag, false), _poolString(tag, true)]);
const _containsPattern = (data, pattern) => { outer: for (let at = data.indexOf(pattern[0]); at >= 0 && at <= data.length - pattern.length; at = data.indexOf(pattern[0], at + 1)) { for (let i = 1; i < pattern.length; i++) if (data[at + i] !== pattern[i]) continue outer; return true; } return false; };
const XML_TYPES = new Set(['navigation', 'drawable', 'color', 'animator', 'anim', 'interpolator', 'xml', 'menu', 'transition', 'font', 'mipmap']);
const ALWAYS_XML_TYPES = new Set(['navigation', 'color', 'animator', 'anim', 'interpolator', 'xml', 'menu', 'transition']);
const GRAVITY_DRAWABLE_TYPES = ['LayerDrawable', 'InsetDrawable', 'ScaleDrawable', 'ClipDrawable', 'RippleDrawable', 'TransitionDrawable'].map(name => `Landroid/graphics/drawable/${name};`);
const GRAVITY_TAG_PATTERNS = ['layer-list', 'inset', 'scale', 'clip', 'ripple', 'transition'].flatMap(tag => [_poolString(tag, false), _poolString(tag, true)]);
const PROFILE_WIDGET_TYPES = LAYOUTS_PROFILE_WIDGETS.map(name => `Landroid/widget/${name};`);
const MENU_WIDGET_TYPES = ['Landroid/widget/Toolbar;', 'Landroid/widget/ActionMenuView;', 'Landroid/widget/PopupMenu;', 'Landroid/widget/PopupWindow;', 'Landroid/widget/ListPopupWindow;', 'Landroid/view/MenuInflater;'];
const BAR_AND_PROFILE_TYPES = [...['ProgressBar', 'SeekBar', 'RatingBar', 'AbsSeekBar'].map(name => `Landroid/widget/${name};`), 'Landroid/animation/LayoutTransition;', 'Landroid/view/ViewOverlay;', 'Landroid/view/ViewGroupOverlay;'];
const CLOCK_PATTERNS = _widgetTags(['TextClock']);
const MENU_PATTERNS = _widgetTags(['Toolbar', 'ActionMenuView']);
const PROFILE_PATTERNS = _widgetTags(LAYOUTS_PROFILE_WIDGETS);
const BAR_PATTERNS = _widgetTags(['ProgressBar', 'SeekBar', 'RatingBar']);
const PROFILE_ATTR_IDS = new Set(Object.values(LAYOUTS_PROFILE_ATTRIBUTES).map(entry => entry.id & 0xffff));
const PROFILE_ATTR_PATTERNS = Object.entries(LAYOUTS_PROFILE_ATTRIBUTES).flatMap(([name, entry]) => [_poolString(name, false), _poolString(name, true), _idBytes(entry.id)]);
const LINE_BREAK_IDS = new Set(Object.values(LINE_BREAK_ATTRIBUTES).map(entry => entry.id & 0xffff));
const LINE_BREAK_PATTERNS = Object.entries(LINE_BREAK_ATTRIBUTES).flatMap(([name, entry]) => [_poolString(name, false), _poolString(name, true), _idBytes(entry.id)]);
const ICU_PREFIXES = ['Ljava/text/BreakIterator;', 'Landroid/icu/text/BreakIterator;', 'Ljava/util/regex/Pattern;', 'Ljava/util/regex/Matcher;', 'Landroid/database/', 'Ljava/time/', 'Ljava/math/'];
const ICU_EXACT = new Set(['Ljava/text/BreakIterator;', 'Landroid/icu/text/BreakIterator;', 'Ljava/util/regex/Pattern;', 'Ljava/util/regex/Matcher;']);
const isIcuType = type => ICU_EXACT.has(type) || type.startsWith('Landroid/database/') || type.startsWith('Ljava/time/') || type.startsWith('Ljava/math/');
const TZ_PREFIXES = ['Ljava/time/', 'Ljava/util/Date;', 'Ljava/util/TimeZone;', 'Ljava/util/GregorianCalendar;'];
const CONV_PREFIXES = ['Ljava/nio/charset/', 'Ljava/util/zip/', 'Ljava/io/'];
const CONV_IO_RE = /^Ljava\/io\/(InputStreamReader|OutputStreamWriter|PrintStream|PrintWriter|FileReader|FileWriter|LineNumberReader|StreamTokenizer);/;
const isConvType = type => type.startsWith('Ljava/nio/charset/') || type.startsWith('Ljava/util/zip/') || CONV_IO_RE.test(type);
const MEDIA_TYPES = ['Landroid/media/session/PlaybackState;', 'Landroid/media/session/PlaybackState$Builder;', 'Landroid/media/session/PlaybackState$CustomAction;', 'Landroid/media/MediaMetadata;', 'Landroid/media/MediaMetadata$Builder;', 'Landroid/media/MediaDescription;', 'Landroid/media/MediaDescription$Builder;', 'Landroid/media/Rating;'];
const MEDIA_ROUTE_RE = /^Landroid\/media\/(MediaRoute2ProviderService|MediaRoute2Info|RoutingSessionInfo|MediaRoute2ProviderInfo|IMediaRoute2ProviderService(Callback)?|MediaRouter2\$(RouteCallback|TransferCallback|ControllerCallback|OnGetControllerHintsListener))[;$]/;
const CONCURRENT_RE = /^Ljava\/util\/concurrent\/(TransferQueue|LinkedTransferQueue|BrokenBarrierException|CyclicBarrier|Flow)[;$]/;
const NET_RE = /^Landroid\/net\/(UrlQuerySanitizer|MailTo|Credentials)[;$]/;
const BOOT_HTTP_RE = /^Lorg\/apache\/http\/(conn\/(ssl|scheme)\/|params\/(CoreConnectionPNames|HttpConnectionParams|HttpParams);|conn\/ConnectTimeoutException;)/;
const ACCOUNT_TYPES = ['Landroid/accounts/AbstractAccountAuthenticator;', 'Landroid/accounts/AccountAuthenticatorResponse;', 'Landroid/accounts/AccountAuthenticatorActivity;', 'Landroid/accounts/IAccountAuthenticator;', 'Landroid/accounts/IAccountAuthenticatorResponse;'];
const LSTAR_ID = [0x47, 0x06, 0x01, 0x01];   // android:lStar 0x01010647

const fail = message => { throw new APKError(message); };
const utf8 = new TextDecoder('utf-8', { fatal: true });
const MAX_DEX = 64 * 1024 * 1024;
// Android sets no combined DEX limit. Parsed DEX takes about 5x its size in JS heap
// (22 MB of DEX -> ~115 MB), so this keeps the parse within a desktop tab's heap.
export const MAX_DEX_TOTAL = 768 * 1024 * 1024;
// ART has no fixed multidex count; this only bounds memory for hostile archives.
const MAX_DEX_FILES = 1024;
// CRC-32 and the deflate-raw expansion of an entry live in src/zip-entry.js, shared with the helper Workers that expand DEX files in parallel (src/zip-inflate-pool.js).
export { crc32 };

async function frameworkBytesHash(files) {
  if (!globalThis.crypto?.subtle) fail('Source profile framework compatibility verification requires Web Crypto');
  const chunks = files.map(file => (file.dex ?? file).reader?.bytes);
  if (chunks.some(bytes => !(bytes instanceof Uint8Array))) fail('Source profile base framework has no verifiable DEX bytes');
  if (chunks.length === 1) {
    const single = chunks[0];
    if (single.length > 128 * 1024 * 1024) fail('Source profile base framework exceeds 128 MiB');
    const cached = knownDigest(single);
    if (cached) return cached;
    const input = typeof SharedArrayBuffer === 'function' && single.buffer instanceof SharedArrayBuffer ? single.slice() : single;
    return [...new Uint8Array(await crypto.subtle.digest('SHA-256', input))].map(value => value.toString(16).padStart(2, '0')).join('');
  }
  const size = chunks.reduce((total, bytes) => total + bytes.length, 0);
  if (size > 128 * 1024 * 1024) fail('Source profile base framework exceeds 128 MiB');
  const bytes = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(value => value.toString(16).padStart(2, '0')).join('');
}


/** Reads binary Android XML launcher declarations; no Android process or remote service. */
// AOSP frameworks/base/core/res/res/values/public-final.xml (api 1-34) ids for the AndroidManifest attributes this loader reads.
// Production bundles blank the attribute-name strings; Android's XmlBlock then resolves them from the RES_XML_RESOURCE_MAP chunk.
const MANIFEST_ATTRIBUTE_IDS = new Map(Object.entries({ scheme: 0x01010027, host: 0x01010028, autoVerify: 0x010104ee, theme: 0x01010000, label: 0x01010001, icon: 0x01010002, name: 0x01010003, permission: 0x01010006, readPermission: 0x01010007, writePermission: 0x01010008, protectionLevel: 0x01010009, enabled: 0x0101000e, exported: 0x01010010, process: 0x01010011, authorities: 0x01010018, initOrder: 0x0101001a, multiprocess: 0x01010013, grantUriPermissions: 0x0101001b, launchMode: 0x0101001d, taskAffinity: 0x01010012, finishOnTaskLaunch: 0x01010014, clearTaskOnLaunch: 0x01010015, excludeFromRecents: 0x01010017, alwaysRetainTaskState: 0x01010203, allowTaskReparenting: 0x01010204, noHistory: 0x0101022d, documentLaunchMode: 0x01010445, autoRemoveFromRecents: 0x01010447, screenOrientation: 0x0101001e, configChanges: 0x0101001f, value: 0x01010024, resource: 0x01010025, targetActivity: 0x01010202, minSdkVersion: 0x0101020c, versionCode: 0x0101021b, versionName: 0x0101021c, windowSoftInputMode: 0x0101022b, targetSdkVersion: 0x01010270, maxSdkVersion: 0x01010271, allowBackup: 0x01010280, parentActivityName: 0x010103a7, appComponentFactory: 0x0101057a, extractNativeLibs: 0x010104ea, usesCleartextTraffic: 0x010104ec, enableOnBackInvokedCallback: 0x0101066c, networkSecurityConfig: 0x01010527, foregroundServiceType: 0x01010599,
  // <intent-filter> and <data>: without these a bundle with blanked attribute names lost the port, the path rules, the MIME type and the priority of every filter
  priority: 0x0101001c, mimeType: 0x01010026, port: 0x01010029, path: 0x0101002a, pathPrefix: 0x0101002b, pathPattern: 0x0101002c, pathSuffix: 0x0101061e, pathAdvancedPattern: 0x01010620,
  supportsRtl: 0x010103af }).map(([name, id]) => [id, name]));
export const MANIFEST_ATTRIBUTES = MANIFEST_ATTRIBUTE_IDS;   // id -> name (tests check every id against android.R.attr)
const FILTER_DATA_ATTRIBUTES = ['scheme', 'host', 'port', 'path', 'pathPrefix', 'pathPattern', 'pathAdvancedPattern', 'pathSuffix', 'mimeType'];
/**
 * <data> attributes written as a reference (android:host="@string/link_host") are resolved from the app's resources, as the package parser does when it reads the filter
 * (ParsedIntentInfoUtils: getNonConfigurationString). parseManifest keeps the reference (entry.refs) and a placeholder that matches nothing; this replaces it with the string.
 * A reference that does not resolve to a string keeps the placeholder and is reported. `resolve(id)` -> { kind, value } (the resource table's resolve).
 */
export function resolveManifestReferences(manifest, resolve, warnings = []) {
  for (const activity of manifest?.activities ?? []) for (const filter of activity.filters ?? []) for (const entry of filter.data ?? []) {
    if (!entry.refs) continue;
    for (const [key, id] of Object.entries(entry.refs)) {
      let value = null; try { const resource = resolve(id); if (resource && ((resource.kind === 'string' && typeof resource.value === 'string') || (key === 'port' && resource.kind !== 'color' && Number.isInteger(resource.value)))) value = String(resource.value); } catch { value = null; }
      if (value === null || value === '') { warnings.push(`Manifest: <data android:${key}> of ${activity.name} is resource 0x${id.toString(16)}, which is not a string; that filter matches no ${key}`); continue; }
      entry[key] = value; delete entry.refs[key];
    }
    if (!Object.keys(entry.refs).length) delete entry.refs;
  }
  // <provider android:authorities="@string/..."> (ParsedProviderUtils: getNonConfigurationString): the authorities are the string's value
  for (const detail of manifest?.componentDetails ?? []) {
    if (detail.authoritiesRef === undefined) continue;
    let value = null; try { const resource = resolve(detail.authoritiesRef); if (resource?.kind === 'string' && typeof resource.value === 'string') value = resource.value; } catch { value = null; }
    if (value === null) { warnings.push(`Manifest: <provider android:authorities> of ${detail.name} is resource 0x${detail.authoritiesRef.toString(16)}, which is not a string; the provider has no authority`); continue; }
    detail.authorities = value; delete detail.authoritiesRef;
  }
  return manifest;
}
export function parseManifest(data) {
  const b = new BinaryReader(data);
  let resourceMap = null;
  if (b.length < 8 || b.u16(0) !== 0x0003 || b.u16(2) < 8 || b.u32(4) !== b.length) fail('Unsupported/malformed binary AndroidManifest.xml');
  let strings = null, packageName = null, applicationName = null;
  const activities = [], services = [], providers = [], receivers = [], providerDetails = [], componentDetails = [], stack = [], autoVerifyHosts = new Set();
  let application = {}, usesSdk = {}, manifestAttrs = {};
  const usesPermissions = [], declaredPermissions = [], usesLibraries = [];
  const queries = { packages: [], actions: [], authorities: [] };   // <queries> (API 30 package visibility): the packages, intent actions and provider authorities this package declares it interacts with   // <uses-permission>/<uses-permission-sdk-23> names and the app's own <permission> declarations
  const str = i => { if (!strings || i >= strings.length) fail('Invalid AXML string reference'); return strings[i]; };
  const resolveName = name => name.startsWith('.') ? packageName + name : name.includes('.') ? name : `${packageName}.${name}`;
  const findTop = prop => { for (let k = stack.length - 1; k >= 0; k--) { const v = stack[k][prop]; if (v) return v; } return undefined; };
  const inQueries = () => { for (let k = stack.length - 1; k >= 0; k--) if (stack[k].name === 'queries') return true; return false; };
  for (let p = b.u16(2); p < b.length;) {
    const type = b.u16(p), header = b.u16(p + 2), size = b.u32(p + 4);
    if (header < 8 || size < header) fail('Malformed AXML chunk');
    b.check(p, size);
    if (type === 0x0001) {
      if (header < 28 || strings) fail('Malformed/duplicate AXML string pool');
      const count = b.u32(p + 8), flags = b.u32(p + 16), start = b.u32(p + 20);
      if (count > 200000 || header + count * 4 > size) fail('AXML string pool exceeds limit');
      strings = []; let total = 0;
      for (let i = 0; i < count; i++) {
        let at = p + start + b.u32(p + header + i * 4);
        const length8 = () => { const a = b.u8(at++); return a & 128 ? ((a & 127) << 8) | b.u8(at++) : a; };
        const length16 = () => { const a = b.u16(at); at += 2; if (!(a & 0x8000)) return a; const z = b.u16(at); at += 2; return (a & 0x7fff) * 65536 + z; };
        let value;
        if (flags & 0x100) {
          length8(); const length = length8();
          if (at + length + 1 > p + size || b.u8(at + length) !== 0) fail('Malformed AXML UTF-8 string');
          value = utf8.decode(b.slice(at, length));
        } else {
          const length = length16();
          if (length > 1000000 || at + length * 2 + 2 > p + size || b.u16(at + length * 2) !== 0) fail('Malformed AXML UTF-16 string');
          value = '';
          for (let j = 0; j < length; j += 8192) {
            const units = Array.from({ length: Math.min(8192, length - j) }, (_, k) => b.u16(at + (j + k) * 2));
            value += String.fromCharCode(...units);
          }
        }
        total += value.length;
        if (total > 4000000) fail('AXML strings exceed limit');
        strings.push(value);
      }
    } else if (type === 0x0180) {
      if (resourceMap || size % 4 || size < header) fail('Malformed/duplicate AXML resource map');
      resourceMap = []; for (let at = p + header; at < p + size; at += 4) resourceMap.push(b.u32(at));
    } else if (type === 0x0102) {
      if (header < 16 || size < 36 || stack.length >= 64) fail('Malformed/excessive AXML element');
      const name = str(b.u32(p + 20)), attributeStart = p + 16 + b.u16(p + 24), width = b.u16(p + 26), count = b.u16(p + 28);
      if (width < 20 || attributeStart + count * width > p + size) fail('Malformed AXML attributes');
      const attrs = Object.create(null), attrTypes = Object.create(null);
      for (let i = 0; i < count; i++) {
        const at = attributeStart + i * width, nameIndex = b.u32(at + 4), key = str(nameIndex) || MANIFEST_ATTRIBUTE_IDS.get(resourceMap?.[nameIndex]) || str(nameIndex), raw = b.u32(at + 8), valueType = b.u8(at + 15), value = b.u32(at + 16);
        attrs[key] = raw !== 0xffffffff ? str(raw) : valueType === 3 ? str(value) : value; attrTypes[key] = valueType;
      }
      const node = { name };
      if (name === 'manifest') { packageName = attrs.package; manifestAttrs = { versionCode: attrs.versionCode, versionName: attrs.versionName, installLocation: attrs.installLocation, split: typeof attrs.split === 'string' ? attrs.split : null }; }
      if (name === 'application') { application = { ...attrs }; if (typeof attrs.name === 'string') { applicationName = resolveName(attrs.name); application.name = applicationName; } }
      if (name === 'uses-sdk') usesSdk = { ...attrs };
      if (name === 'uses-library' && typeof attrs.name === 'string') usesLibraries.push({ name: attrs.name, required: !(attrs.required === false || attrs.required === 0 || attrs.required === 'false') });   // android:required defaults to true
      if ((name === 'uses-permission' || name === 'uses-permission-sdk-23') && typeof attrs.name === 'string') usesPermissions.push({ name: attrs.name, maxSdkVersion: attrs.maxSdkVersion ?? null });
      if (name === 'permission' && typeof attrs.name === 'string') declaredPermissions.push({ name: attrs.name, protectionLevel: attrs.protectionLevel ?? 0 });
      if (inQueries()) {
        if (name === 'package' && typeof attrs.name === 'string') queries.packages.push(attrs.name);
        if (name === 'action' && typeof attrs.name === 'string') queries.actions.push(attrs.name);
        if (name === 'provider' && typeof attrs.authorities === 'string') queries.authorities.push(...attrs.authorities.split(';'));
        stack.push(node); p += size; continue;
      }
      const components = { service: services, provider: providers, receiver: receivers };
      if (components[name] && typeof attrs.name === 'string') components[name].push(resolveName(attrs.name));
      if (components[name] || name === 'application') node.component = name === 'application' ? { metaData: (application.metaData ??= []) } : { metaData: [] };
      if (components[name] && typeof attrs.name === 'string') { const detail = { kind: name, name: resolveName(attrs.name), authorities: attrs.authorities ?? null, exported: attrs.exported, enabled: attrs.enabled, process: attrs.process ?? null, initOrder: attrs.initOrder ?? 0, multiprocess: attrs.multiprocess, directBootAware: attrs.directBootAware, grantUriPermissions: attrs.grantUriPermissions, permission: attrs.permission ?? null, readPermission: attrs.readPermission ?? null, writePermission: attrs.writePermission ?? null, foregroundServiceType: attrs.foregroundServiceType ?? 0, metaData: node.component.metaData, order: componentDetails.length }; if (name === 'provider' && (attrTypes.authorities === 1 || attrTypes.authorities === 2) && typeof attrs.authorities === 'number') { detail.authoritiesRef = attrs.authorities >>> 0; detail.authorities = null; }   // android:authorities="@string/...": resolved once the resources are read (resolveManifestReferences)
        node.component.detail = detail; componentDetails.push(detail); if (name === 'provider') providerDetails.push(detail); }
      if (name === 'action' && typeof attrs.name === 'string') { const owner = findTop('component'); if (owner?.detail) (owner.detail.actions ??= []).push(attrs.name); }
      // a service's / receiver's <intent-filter> as IntentFilter sees it (actions, categories, <data> schemes and types, priority): what broadcast resolution matches (src/broadcast-queue.js)
      if (name === 'intent-filter') { const owner = findTop('component'); if (owner?.detail) { node.componentFilter = { actions: [], categories: [], data: [], priority: Number(attrs.priority) | 0 }; (owner.detail.filters ??= []).push(node.componentFilter); } }
      { const componentFilter = findTop('componentFilter');
        if (componentFilter && typeof attrs.name === 'string' && name === 'action') componentFilter.actions.push(attrs.name);
        if (componentFilter && typeof attrs.name === 'string' && name === 'category') componentFilter.categories.push(attrs.name);
        if (componentFilter && name === 'data') componentFilter.data.push({ scheme: typeof attrs.scheme === 'string' ? attrs.scheme : null, mimeType: typeof attrs.mimeType === 'string' ? attrs.mimeType : null }); }
      if (name === 'meta-data') { const owner = findTop('component'); if (owner && typeof attrs.name === 'string') owner.metaData.push({ name: attrs.name, value: attrs.value, valueType: attrTypes.value, resource: attrs.resource }); }
      if (name === 'activity' || name === 'activity-alias') {
        const rawName = name === 'activity-alias' ? attrs.targetActivity : attrs.name;
        if (typeof packageName !== 'string' || typeof rawName !== 'string') fail('Manifest activity/package name is missing');
        node.activity = { ...attrs, name: resolveName(rawName), launcher: false, ...(name === 'activity-alias' && typeof attrs.name === 'string' ? { alias: resolveName(attrs.name) } : {}) };
        node.component = { metaData: [] }; node.activity.metaData = node.component.metaData;   // an activity's <meta-data> belongs to the activity, not to <application>
        if (typeof attrs.parentActivityName === 'string') node.activity.parentActivityName = resolveName(attrs.parentActivityName);
        activities.push(node.activity);
        if (name === 'activity-alias' && typeof attrs.name === 'string') componentDetails.push({ kind: 'activity-alias', name: resolveName(attrs.name), targetActivity: resolveName(rawName), exported: attrs.exported, enabled: attrs.enabled });   // the alias is a component of its own (PackageManager answers for its name)
      }
      const owner = findTop('activity');
      if (name === 'intent-filter' && owner) {
        node.filter = { activity: owner, main: false, launcher: false, view: false, browsable: false, autoVerify: typeof attrs.autoVerify === 'number' ? attrs.autoVerify !== 0 : attrs.autoVerify === 'true', schemes: [], hosts: [] };
        // The whole filter as IntentFilter sees it (actions, categories, <data> entries), kept on the Activity for Intent resolution (src/intent-resolver.js).
        node.filter.record = { actions: [], categories: [], data: [], priority: Number(attrs.priority) | 0 }; (owner.filters ??= []).push(node.filter.record);
      }
      const filter = findTop('filter');
      if (name === 'action' && filter && typeof attrs.name === 'string') filter.record.actions.push(attrs.name);
      if (name === 'category' && filter && typeof attrs.name === 'string') filter.record.categories.push(attrs.name);
      if (name === 'data' && filter) {
        const entry = {};
        for (const key of FILTER_DATA_ATTRIBUTES) {
          if (attrs[key] === undefined || attrs[key] === null || attrs[key] === '') continue;
          if (typeof attrs[key] === 'string') entry[key] = attrs[key];
          else if (attrTypes[key] === 1 || attrTypes[key] === 2) { (entry.refs ??= {})[key] = attrs[key] >>> 0; entry[key] = `@0x${(attrs[key] >>> 0).toString(16)}`; }   // a reference: resolved once the resources are read (resolveManifestReferences)
          else entry[key] = String(attrs[key]);
        }
        filter.record.data.push(entry);
      }
      if (name === 'action' && filter && attrs.name === 'android.intent.action.MAIN') filter.main = true;
      if (name === 'action' && filter && attrs.name === 'android.intent.action.VIEW') filter.view = true;
      if (name === 'category' && filter && attrs.name === 'android.intent.category.BROWSABLE') filter.browsable = true;
      if (name === 'data' && filter) { if (typeof attrs.scheme === 'string') filter.schemes.push(attrs.scheme); if (typeof attrs.host === 'string') filter.hosts.push(attrs.host); }
      if (name === 'category' && filter && attrs.name === 'android.intent.category.LAUNCHER') filter.launcher = true;
      stack.push(node);
    } else if (type === 0x0103) {
      if (size < 24 || !stack.length) fail('Malformed AXML closing element');
      const node = stack.pop();
      if (node.name !== str(b.u32(p + 20))) fail('Mismatched AXML closing element');
      // a disabled <activity>/<activity-alias> (android:enabled="false") is not resolved by PackageManager, so its MAIN/LAUNCHER filter does not make a launcher entry
      if (node.filter?.main && node.filter.launcher && !(node.filter.activity.enabled === false || node.filter.activity.enabled === 0 || node.filter.activity.enabled === 'false')) { node.filter.activity.launcher = true; node.filter.activity.launcherComponent = node.filter.activity.alias ?? node.filter.activity.name; }
      if (node.filter?.view && node.filter.browsable && node.filter.autoVerify && node.filter.schemes.some(scheme => scheme === 'http' || scheme === 'https')) for (const host of node.filter.hosts) autoVerifyHosts.add(host);   // the domains DomainVerificationManager reports for this package
    }
    p += size;
  }
  if (!strings || stack.length || typeof packageName !== 'string') fail('Incomplete AndroidManifest.xml');
  const deduplicated = new Map();
  for (const a of activities) {
    if (deduplicated.has(a.name)) { const kept = deduplicated.get(a.name); kept.launcher ||= a.launcher; kept.launcherComponent ??= a.launcherComponent; if (a.filters?.length) (kept.filters ??= []).push(...a.filters); }
    else deduplicated.set(a.name, { ...a, descriptor: `L${a.name.replaceAll('.', '/')};` });
  }
  const launchers = [...deduplicated.values()].filter(a => a.launcher);
  return { packageName, applicationName, application, usesSdk, usesPermissions, declaredPermissions, usesLibraries, queries, activities: [...deduplicated.values()], services, providers, receivers, providerDetails, componentDetails, manifestAttrs, autoVerifyHosts: [...autoVerifyHosts],
    componentCounts: { activities: deduplicated.size, services: services.length, providers: providers.length, receivers: receivers.length },
    launcherActivity: launchers.length === 1 ? launchers[0].name : null, launcherComponent: launchers.length === 1 ? launchers[0].launcherComponent ?? launchers[0].name : null };
}

export async function prepareResources(archive, names, options, report, yieldControl, warnings) {
  const frameworkTable = options.frameworkResources ?? null;
  let layoutFiles = names.filter(name => /^res\/layout(?:-[^/]+)?\/[^/]+\.xml$/.test(name)).sort();
  const arsc = archive.entries.get('resources.arsc');
  const summary = { present: !!arsc, tableBytes: arsc?.size ?? 0, tableParsed: false, entries: 0,
    layoutFiles: layoutFiles.length, parsedLayouts: 0, deferredLayouts: 0, skippedLayouts: layoutFiles.length,
    parsedLayoutBytes: 0, inspectionComplete: false, errors: [], omittedErrors: 0 };
  if (options.resources === false || (!arsc && !frameworkTable)) {
    if (options.resources === false && arsc) summary.errors.push('Resource parsing disabled by caller.');
    options.onLayoutFiles?.(layoutFiles); options.onColorFiles?.(null);
    return { environment: null, summary };
  }
  const layouts = new Map(), layoutErrors = new Map();
  const note = message => {
    if (summary.errors.length < 128) summary.errors.push(message);
    else summary.omittedErrors++;
  };
  const callbacks = { onWarning: note, chooseConfiguration: options.resourceConfiguration?.chooseConfiguration,
    resolveExternal: id => ((Number(id) >>> 24) === 1 ? frameworkTable?.resolve(id) : null) };
  let table = new AndroidResources(null, callbacks), colorFiles = null;
  await report('resources', 0, layoutFiles.length + 1, 'resources.arsc', arsc ? 'Reading Android resource table' : 'Using supplied framework resource table');
  try {
    if (arsc) {
      if (arsc.method === 0 && options.inflatePool?.available) {
        const arscBytes = archive.storedSync('resources.arsc', 64 * 1024 * 1024);
        const arscCrc = options.inflatePool.crc32(arscBytes).catch(() => null);
        let parsed, parseError = null;
        try { parsed = new AndroidResources(arscBytes, callbacks); } catch (err) { parseError = err; }
        const gotCrc = await arscCrc;
        if ((gotCrc ?? crc32(arscBytes)) !== arsc.crc) archive.crcMismatch('resources.arsc');
        if (parseError) throw parseError;
        table = parsed;
      } else {
        table = new AndroidResources(await archive.extract('resources.arsc', 64 * 1024 * 1024), callbacks);
      }
      summary.tableParsed = true; summary.entries = table.entries.size;
    }
    // the splits installed with the base (installSplits): each one's table adds its configurations to the package's resources
    for (const split of archive.splits ?? []) if (split.archive.entries.has('resources.arsc')) { table.merge(new AndroidResources(await split.archive.extract('resources.arsc', 64 * 1024 * 1024), callbacks)); summary.entries = table.entries.size; summary.splitTables = (summary.splitTables ?? 0) + 1; }
    // Resource shrinkers/obfuscators may rename res/layout files to arbitrary ZIP
    // paths. The compiled resource type, not the filename, identifies layouts.
    const referenced = new Set(layoutFiles); colorFiles = new Set();
    const xmlCandidates = new Set(layoutFiles);
    for (const variants of table.entries.values()) for (const entry of variants) {
      if (entry.kind !== 'string') continue;
      const rt = entry.resourceType;
      if (rt !== 'layout' && !XML_TYPES.has(rt)) continue;
      const val = entry.value;
      if (typeof val !== 'string') continue;
      if (rt === 'layout') {
        if (archive.entries.has(val)) { referenced.add(val); xmlCandidates.add(val); }
        else note(`Layout resource ${entry.fullName} points to absent ${val}`);
      } else if ((val.endsWith('.xml') || ALWAYS_XML_TYPES.has(rt)) && archive.entries.has(val)) {
        xmlCandidates.add(val);
        if (rt === 'color' && val.endsWith('.xml')) colorFiles.add(val);   // color state lists
      }
    }
    layoutFiles = [...referenced].sort(); summary.layoutFiles = layoutFiles.length;
    options._xmlCandidates = xmlCandidates;
  } catch (error) { note(`resources.arsc: ${error.message}`); colorFiles = null; }
  options.onLayoutFiles?.(layoutFiles);   // the layout files by resource type, whatever their ZIP path: what the load scans for layout-only widgets
  options.onColorFiles?.(colorFiles && [...colorFiles].sort());   // the color state list files by resource type (the load scans them for android:lStar)
  await report('resources', 1, layoutFiles.length + 1, 'resources.arsc', 'Android resource table inspected');
  await yieldControl();
  // Eager preparation is a startup-cost budget, not a semantic limit: files beyond it are parsed on first use (resolveXML), as Android parses on demand.
  const MAX_XML_BYTES = 1024 * 1024, EAGER_LAYOUTS = 32, EAGER_XML = 64, EAGER_BYTES = 16 * 1024 * 1024, LAZY_BYTES = 64 * 1024 * 1024;
  const xmlCache = options.xmlBytesCache ?? null;
  const extractXml = async (path, size) => {
    const cached = xmlCache?.get(path);
    if (cached !== undefined) return cached;
    const bytes = await archive.extract(path, MAX_XML_BYTES);
    if (xmlCache && size <= 65536 && xmlCache.size < 4096) xmlCache.set(path, bytes);
    return bytes;
  };
  const deferred = new Set(), layoutSet = new Set(layoutFiles), lazy = { bytes: 0 };
  let parsedInBatch = false;
  for (let i = 0; i < layoutFiles.length; i++) {
    const path = layoutFiles[i], size = archive.entries.get(path).size;
    let reason = null;
    if (size > MAX_XML_BYTES) reason = 'layout exceeds 1 MiB limit';
    else if (i >= EAGER_LAYOUTS || summary.parsedLayoutBytes + size > EAGER_BYTES) deferred.add(path);
    else {
      summary.parsedLayoutBytes += size; parsedInBatch = true;
      try { layouts.set(path, table.parseLayout(await extractXml(path, size))); }
      catch (error) { reason = error.message; }
    }
    if (reason) { layoutErrors.set(path, reason); note(`${path}: ${reason}`); }
    if ((parsedInBatch && i % 8 === 7) || i === layoutFiles.length - 1) {
      await report('resources', i + 2, layoutFiles.length + 1, path, `Prepared ${layouts.size} XML layouts`);
      if (parsedInBatch) { await yieldControl(); parsedInBatch = false; }
    }
  }
  summary.parsedLayouts = layouts.size; summary.deferredLayouts = deferred.size; summary.skippedLayouts = layoutFiles.length - layouts.size - deferred.size;
  const xmlTrees = new Map(layouts), xmlErrors = new Map(layoutErrors), candidates = options._xmlCandidates ?? new Set(layoutFiles);
  delete options._xmlCandidates;
  const xmlFiles = [...candidates].sort();
  summary.xml = { files: xmlFiles.length, parsed: xmlTrees.size, deferred: 0, skipped: 0, bytes: summary.parsedLayoutBytes };
  parsedInBatch = false;
  for (let i = 0; i < xmlFiles.length; i++) {
    const path = xmlFiles[i]; if (xmlTrees.has(path) || xmlErrors.has(path) || deferred.has(path)) continue;
    const size = archive.entries.get(path).size;
    let reason = size > MAX_XML_BYTES ? 'XML exceeds 1 MiB limit' : null;
    if (!reason && (xmlTrees.size >= EAGER_XML || summary.xml.bytes + size > EAGER_BYTES)) deferred.add(path);
    else if (!reason) {
      summary.xml.bytes += size; parsedInBatch = true;
      try { xmlTrees.set(path, table.parseLayout(await extractXml(path, size))); }
      catch (error) { reason = error.message; }
    }
    if (reason) { xmlErrors.set(path, reason); note(`${path}: ${reason}`); }
    if ((parsedInBatch && i % 16 === 15) || (i === xmlFiles.length - 1 && xmlFiles.length > 0)) {
      await report('resources-xml', i + 1, xmlFiles.length, path, `Prepared ${xmlTrees.size} compiled XML resources`);
      if (parsedInBatch) { await yieldControl(); parsedInBatch = false; }
    }
  }
  // parsed/deferred/skipped describe the state at load: deferred files are not failures, they are parsed on first use and are not claimed as parsed.
  summary.xml.parsed = xmlTrees.size; summary.xml.deferred = deferred.size; summary.xml.skipped = xmlFiles.length - xmlTrees.size - deferred.size;
  summary.inspectionComplete = summary.tableParsed && !summary.skippedLayouts && !summary.xml.deferred && !summary.errors.length;
  const parseDeferred = path => {
    deferred.delete(path);
    const size = archive.entries.get(path).size; let reason = null;
    if (lazy.bytes + size > LAZY_BYTES) reason = 'lazily parsed XML bytes exceed the 64 MiB budget';
    else {
      lazy.bytes += size;
      try { const tree = table.parseLayout(archive.extractSync(path, MAX_XML_BYTES)); xmlTrees.set(path, tree); if (layoutSet.has(path)) layouts.set(path, tree); return; }
      catch (error) { reason = error.message; }
    }
    xmlErrors.set(path, reason); if (layoutSet.has(path)) layoutErrors.set(path, reason);
  };
  if (summary.errors.length) warnings.push(`Resource inspection: ${summary.errors.slice(0, 4).join('; ')}${summary.errors.length > 4 || summary.omittedErrors ? '; additional details in resourceSummary.errors' : ''}`);
  const resolveXML = (id, layoutOnly = false) => {
    const resource = table.resolve(id); let leaf = resource;
    while (leaf.resolved) leaf = leaf.resolved;
    const path = resource.value;
    if (resource.kind !== 'string' || typeof path !== 'string') throw new APKError(
      `XML resource 0x${(Number(id) >>> 0).toString(16)} cannot be resolved: ${resource.reason ?? resource.kind}`, { kind: 'resource-unsupported', resourceId: Number(id) >>> 0 });
    if (frameworkTable && leaf.sourceCookie === frameworkTable.sourceCookie && leaf.sourceCookie !== table.sourceCookie) {
      if (options.frameworkGetXml) return options.frameworkGetXml(leaf.id);
      throw new APKError(`Framework XML ${path} is not prepared in the framework resource dataset`, { kind: 'framework-xml-unavailable', resourceId: Number(id) >>> 0, path });
    }
    const trees = layoutOnly ? layouts : xmlTrees, errors = layoutOnly ? layoutErrors : xmlErrors;
    if (deferred.has(path) && (!layoutOnly || layoutSet.has(path))) parseDeferred(path);
    // absentFile: the value names no compiled XML file of the APK at all (on Android AssetManager.openXmlBlockAsset fails: Resources.NotFoundException("File .. from xml type .. resource ID #0x.."))
    if (!trees.has(path)) throw new APKError(`${layoutOnly ? 'Layout' : 'XML'} ${path} is not prepared: ${errors.get(path) ?? 'not found in APK compiled XML resources'}`, { kind: 'resource-unsupported', resourceId: Number(id) >>> 0, path, ...(errors.has(path) || archive.entries.has(path) ? {} : { absentFile: true }) });
    const tree = trees.get(path); nameFrameworkAttributes(tree, id => frameworkTable?.entries?.get(id >>> 0)?.[0]?.name ?? null);
    return tree;
  };
  const environment = { table, layouts, xmlTrees, frameworkTable, frameworkXml: typeof options.frameworkGetXml === 'function',
    resolve: id => table.resolve(id),
    resolveBag: id => table.resolveBag(id),
    getAttribute: (node, name) => table.getAttribute(node, name),
    getLayout: id => resolveXML(id, true),
    getXml: id => resolveXML(id, false) };
  return { environment, summary };
}

/**
 * The APK's signer certificates (DER), as PackageManager reports them: APK Signature Scheme v3, else v2 (the "APK Sig Block 42"
 * right before the central directory), else the v1 JAR signature's PKCS#7 block. Signatures are not verified here (the lab installs
 * the file it was given); only the certificates are read. Returns [] for an unsigned APK.
 */
export function apkSigningCertificates(archive) {
  const b = archive.reader, cd = archive.centralDirectoryOffset;
  const ascii = (p, n) => String.fromCharCode(...b.slice(p, n));
  if (cd >= 32 && ascii(cd - 16, 16) === 'APK Sig Block 42') {
    const size = Number(b.u32(cd - 24)) + Number(b.u32(cd - 20)) * 2 ** 32, begin = cd - size - 8;
    if (begin >= 0 && Number(b.u32(begin)) + Number(b.u32(begin + 4)) * 2 ** 32 === size) {
      const pairs = new Map();
      for (let p = begin + 8; p < cd - 24;) { const length = Number(b.u32(p)) + Number(b.u32(p + 4)) * 2 ** 32; pairs.set(b.u32(p + 8), [p + 12, p + 8 + length]); p += 8 + length; }
      const sequence = (from, to) => { const items = []; for (let p = from; p < to;) { const n = b.u32(p); items.push([p + 4, p + 4 + n]); p += 4 + n; } return items; };
      for (const id of [0xf05368c0, 0x7109871a]) {           // v3, then v2
        const range = pairs.get(id); if (!range) continue;
        const [signersFrom] = range, signersLength = b.u32(signersFrom), certificates = [];
        for (const [signerFrom] of sequence(signersFrom + 4, signersFrom + 4 + signersLength)) {
          const signedLength = b.u32(signerFrom), signedFrom = signerFrom + 4;
          const digestsLength = b.u32(signedFrom), certsAt = signedFrom + 4 + digestsLength, certsLength = b.u32(certsAt);
          for (const [from, to] of sequence(certsAt + 4, certsAt + 4 + certsLength)) certificates.push(b.slice(from, to - from).slice());
          if (certsAt + 4 + certsLength > signedFrom + signedLength) throw new APKError('Malformed APK signing block');
        }
        if (certificates.length) return certificates;
      }
    }
  }
  const pkcs7 = [...archive.entries.keys()].find(name => /^META-INF\/[^/]+\.(RSA|DSA|EC)$/i.test(name));
  if (!pkcs7) return [];
  // DER walk: ContentInfo SEQ { OID, [0] { SignedData SEQ { version, digestAlgorithms, contentInfo, [0] IMPLICIT certificates... } } }
  const der = archive.extractSync(pkcs7, 1024 * 1024), node = p => { let length = der[p + 1], header = 2; if (length & 0x80) { const n = length & 0x7f; length = 0; for (let i = 0; i < n; i++) length = length * 256 + der[p + 2 + i]; header = 2 + n; } return { tag: der[p], start: p, body: p + header, end: p + header + length }; };
  const children = parent => { const out = []; for (let p = parent.body; p < parent.end;) { const child = node(p); out.push(child); p = child.end; } return out; };
  const signedData = children(children(children(node(0))[1])[0]), certificateSet = signedData.find(child => child.tag === 0xa0);
  return certificateSet ? children(certificateSet).map(cert => der.slice(cert.start, cert.end)) : [];
}

/**
 * Local APK loading, with per-DEX indices preserved by DexProgram.
 * onProgress receives {phase,message,completed,total,filename?}; yieldControl can
 * supply a scheduler. Native metadata is always listed, ELF expansion is opt-in.
 */
/**
 * Compiled XML may carry framework attributes only by resource id (aapt2 resource optimisation drops the attribute-name string and the android namespace of attributes the
 * framework resource map identifies): the name and namespace Android resolves through the resource map are filled in once per tree, so android:id, android:layout_width... are
 * recognised wherever the tree is read (inflater, AttributeSet).
 */
const ANDROID_NAMESPACE = 'http://schemas.android.com/apk/res/android';
export function nameFrameworkAttributes(node, nameOf) {
  if (!node || node.attributeNamesFilled) return;
  Object.defineProperty(node, 'attributeNamesFilled', { value: true, enumerable: false });
  for (const attribute of node.attributes ?? []) {
    if (!attribute.name && attribute.resourceId && (attribute.resourceId >>> 24) === 1) { const name = nameOf(attribute.resourceId); if (name) { attribute.name = name; if (!attribute.namespace) attribute.namespace = ANDROID_NAMESPACE; } }
  }
  for (const child of node.children ?? []) nameFrameworkAttributes(child, nameOf);
}
/**
 * The load's default yield: gives the event loop a turn once at least `sliceMs` of work ran since the last turn, and is a no-op before that. A timer turn costs about 4 ms in a
 * Worker once timers nest (HTML clamps a nested setTimeout(0)), so yielding after every few files spent most of a large APK's resource phases waiting (the XML loop of an app
 * with 800 compiled XML files: ~28 ms of work, ~210 ms of yields). The Worker still answers messages at least every slice.
 */
export function slicedYield(sliceMs = 8, now = () => performance.now(), turn = () => new Promise(resolve => setTimeout(resolve, 0))) {
  let last = now();
  return async () => { if (now() - last < sliceMs) return; await turn(); last = now(); };
}
/**
 * Starts `work(hold)` now and holds what it reports until release(): hold.progress(p) queues a progress report (sent to `onProgress` once released, in order, and directly after),
 * hold.warnings collects warnings (appended to `warnings` at release). release() sends what was held and resolves with the work's result, or rejects with its error; an error
 * before release() is not an unhandled rejection (whoever never releases, because an earlier step failed, never sees it).
 */
export function holdUntilReleased(work, { onProgress = null, warnings }) {
  let released = false; const held = [];
  const hold = { warnings: [], progress: progress => { if (!released) held.push(progress); else return onProgress?.(progress); } };
  const running = Promise.resolve().then(() => work(hold)); running.catch(() => {});
  return {
    async release() {
      released = true;
      for (const progress of held.splice(0)) await onProgress?.(progress);
      try { return await running; } finally { warnings.push(...hold.warnings.splice(0)); }
    },
  };
}
/**
 * A companion package: a second APK installed on the virtual device next to the app being run, in the same VM (docs/MULTI-PACKAGE.md). Its manifest is read and its
 * DEX files are found here (the same discovery and limits as the base APK, the same INSTALL_FAILED_OLDER_SDK rule); its code is defined later, in its own class loader,
 * when its process starts. Its resources.arsc is not prepared (Context.getResources of the companion fails explicitly), and its native libraries are not offered to JNI.
 */
export function prepareCompanionPackage(input, { apiLevel = 33 } = {}) {
  if (!(input instanceof ArrayBuffer) && !(input instanceof Uint8Array)) fail('A companion package must be APK bytes (ArrayBuffer or Uint8Array)');
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input), archive = new APKArchive(bytes), names = [...archive.entries.keys()];
  if (!archive.entries.has('AndroidManifest.xml')) fail('Companion APK has no AndroidManifest.xml');
  if (!archive.entries.has('classes.dex')) fail('Companion APK has no root classes.dex');
  const manifest = parseManifest(archive.extractSync('AndroidManifest.xml', 2 * 1024 * 1024));
  const dexFiles = ['classes.dex'];
  for (let index = 2; archive.entries.has(`classes${index}.dex`); index++) { if (dexFiles.length >= MAX_DEX_FILES) fail(`Companion APK ${manifest.packageName} exceeds ${MAX_DEX_FILES} root DEX files`); dexFiles.push(`classes${index}.dex`); }
  let total = 0;
  for (const name of dexFiles) { const size = archive.entries.get(name).size; if (size > MAX_DEX) fail(`${manifest.packageName}: ${name} exceeds 64 MiB DEX limit (${size} bytes)`); total += size; }
  if (total > MAX_DEX_TOTAL) fail(`${manifest.packageName}: DEX files exceed the combined ${MAX_DEX_TOTAL / 1048576} MiB limit`);
  const minSdk = Number(manifest.usesSdk?.minSdkVersion ?? 1);
  if (Number.isFinite(minSdk) && minSdk > apiLevel) throw new APKError(`INSTALL_FAILED_OLDER_SDK: ${manifest.packageName} requires newer sdk version #${minSdk} (current version is #${apiLevel})`, { kind: 'install-failed-older-sdk', minSdkVersion: minSdk, deviceSdk: apiLevel });
  let certificates, prefetching = false; const expanded = new Map(), taken = new Set();
  return { packageName: manifest.packageName, manifest, archive, bytes, entries: new Set(names), dexFiles, dexBytes: total,
    nativeLibraries: names.filter(name => name.endsWith('.so')).sort(), hasResources: archive.entries.has('resources.arsc'),
    signingCertificates: () => certificates ??= apkSigningCertificates(archive), entryRange: name => archive.entryRange(name),
    // the DEX files expanded ahead (prefetchDex), else on this thread when the package's class loader reads them
    reader: name => { const bytes = expanded.get(name); taken.add(name); if (bytes) { expanded.delete(name); return bytes; } return archive.extractSync(name, COMPANION_ENTRY_LIMIT); },
    /** Starts expanding the package's DEX files off this thread (the load's helper Workers, else the platform's DecompressionStream), checked as extract() checks them: the
     *  package's class loader, created when its process starts inside a run, then takes them instead of a synchronous inflate in JavaScript (~0.5 s for microG's). Not awaited;
     *  a file not ready by then (or that failed) is expanded synchronously as before. */
    prefetchDex(pool = null) {
      if (prefetching) return prefetching;
      archive.prefetch(dexFiles, COMPANION_ENTRY_LIMIT, pool);
      return prefetching = Promise.all(dexFiles.map(name => archive.extract(name, COMPANION_ENTRY_LIMIT).then(bytes => { if (!taken.has(name)) expanded.set(name, bytes); }, () => {})));
    },
  };
}
const COMPANION_ENTRY_LIMIT = 256 * 1024 * 1024;
let defaultFrameworkProvider = null;
/** Node tests: a factory of the framework provider loadAPK uses when the caller names none (the browser Worker always passes its own). */
export function setDefaultFrameworkProvider(factory) { defaultFrameworkProvider = factory; }
/**
 * A package installed with its splits (base + split APKs: configuration splits for densities, languages and ABIs, and feature splits), as PackageManager installs it: one
 * code path per APK, read together. The splits' entries join the base archive's view (reads go to the split that holds them); a split's classes*.dex are added after the
 * base's (the PathClassLoader of a non-isolated split app lists every split), renumbered classesN.dex; each split's resources.arsc is merged by prepareResources.
 * A split must name the base's package. Manifest, signature and table entries of a split stay in the split.
 */
export function installSplits(archive, splitInputs, warnings = []) {
  if (!splitInputs?.length) return archive;
  const basePackage = parseManifest(archive.extractSync('AndroidManifest.xml', 8 * 1024 * 1024)).packageName, splits = [];
  let nextDex = 2; while (archive.entries.has(`classes${nextDex}.dex`)) nextDex++;
  for (const input of splitInputs) {
    const split = new APKArchive(input instanceof Uint8Array ? input : new Uint8Array(input));
    if (!split.entries.has('AndroidManifest.xml')) fail('A split APK has no AndroidManifest.xml');
    const manifest = parseManifest(split.extractSync('AndroidManifest.xml', 8 * 1024 * 1024)), name = manifest.manifestAttrs?.split ?? null;
    if (manifest.packageName !== basePackage) fail(`Split APK of package ${manifest.packageName} cannot be installed with ${basePackage}`);
    if (!name) { warnings.push(`A second APK without a split name was given with ${basePackage}; it is not a split and was not installed`); continue; }
    const record = { name, archive: split, entries: [] };
    const dexes = [...split.entries.keys()].filter(n => /^classes\d*\.dex$/.test(n)).sort((a, b) => (Number(a.slice(7, -4)) || 1) - (Number(b.slice(7, -4)) || 1));
    for (const [entryName, entry] of split.entries) {
      if (entryName === 'AndroidManifest.xml' || entryName === 'resources.arsc' || entryName.startsWith('META-INF/') || entryName === 'stamp-cert-sha256') continue;
      const viewName = dexes.includes(entryName) ? `classes${nextDex + dexes.indexOf(entryName)}.dex` : entryName;
      if (archive.entries.has(viewName)) { warnings.push(`Split ${name}: ${entryName} is also in an earlier APK; the earlier one is used`); continue; }
      archive.entries.set(viewName, { ...entry, owner: split, ownerName: entryName }); record.entries.push(viewName);
    }
    nextDex += dexes.length; splits.push(record);
  }
  const delegate = method => { const own = archive[method].bind(archive); archive[method] = (entryName, ...rest) => { const entry = archive.entries.get(entryName); return entry?.owner ? entry.owner[method](entry.ownerName, ...rest) : own(entryName, ...rest); }; };
  for (const method of ['payload', 'entryRange', 'inspectSync', 'extractSync', 'readEntrySync', 'extract', 'extractPrefix']) delegate(method);
  const prefetch = archive.prefetch.bind(archive);
  archive.prefetch = (entryNames, limit, pool) => { prefetch(entryNames.filter(n => !archive.entries.get(n)?.owner), limit, pool); for (const split of splits) split.archive.prefetch(entryNames.filter(n => archive.entries.get(n)?.owner === split.archive).map(n => archive.entries.get(n).ownerName), limit, pool); };
  archive.splits = splits;
  return archive;
}
/** An APK set (.apks / .xapk / .apkm: a ZIP of a base APK and its split APKs) as { base, splits } of bytes, or null when the archive is not one. */
export function apkSetParts(archive, { pool = null } = {}) {
  const inner = [...archive.entries.keys()].filter(name => /\.apk$/i.test(name) && !name.includes('/') || /^splits\/[^/]+\.apk$/i.test(name));
  if (!inner.length) return null;
  // each inner APK is expanded and CRC-checked once: the one looked into for a classes.dex is the one installed (the base of a large set is hundreds of megabytes). A large stored
  // one has its CRC-32 taken in the helper Workers (`pool`), in parallel pieces, while this thread goes on with the load: `checks` (verifySetChecks) holds what is still owed
  // (about 0.2 s of a 240 MB set on this thread before).
  const checks = [], read = name => {
    const entry = archive.entries.get(name), bytes = pool?.available && entry?.method === 0 && entry.size >= SET_CHECK_IN_HELPERS ? archive.storedSync(name, 1 << 30) : null;
    if (!bytes) return archive.extractSync(name, 1 << 30);
    checks.push({ name, crc: entry.crc, bytes, archive, job: pool.crc32(bytes).catch(() => null) }); return bytes;
  };
  const expanded = new Map(), bytesOf = name => expanded.get(name) ?? expanded.set(name, read(name)).get(name);
  // an inner APK whose bytes do not match its CRC is that error (it used to read as "no code here"); one that is not an APK has no code
  const hasCode = name => { const bytes = bytesOf(name); try { return new APKArchive(bytes).entries.has('classes.dex'); } catch { return false; } };
  const named = inner.find(name => /(^|\/)base(-master)?\.apk$/i.test(name)), base = named && hasCode(named) ? named : inner.find(hasCode);
  if (!base) return null;   // no installable base inside: loadAPK's error names the bundle
  return { base: bytesOf(base), splits: inner.filter(name => name !== base).map(bytesOf), checks };
}
const SET_CHECK_IN_HELPERS = 4 << 20;
/** The CRC-32 checks apkSetParts left to the helpers: each one's result, or the CRC taken here when its helper failed; a mismatch is extractSync's error for that entry. */
async function verifySetChecks(checks) {
  for (const check of checks) { const crc = (await check.job) ?? crc32(check.bytes); if (crc !== check.crc) check.archive.crcMismatch(check.name); }
}
/** A non-enumerable property of `target` computed by `compute` on first read, then kept as a plain value. */
function lazyField(target, name, compute) {
  Object.defineProperty(target, name, { configurable: true, enumerable: false, get() { const value = compute(); Object.defineProperty(target, name, { value, configurable: true, enumerable: false, writable: true }); return value; } });
}
/** Whether `bytes` contain the ASCII text (Horspool: the byte under the pattern's last position says how far the pattern can move, so most bytes are never compared). */
export function containsAscii(bytes, text) {
  const m = text.length, last = m - 1; if (m === 0) return true;
  const pattern = new Uint8Array(m); for (let i = 0; i < m; i++) pattern[i] = text.charCodeAt(i) & 0xff;
  const skip = new Uint8Array(256).fill(Math.min(m, 255)); for (let i = 0; i < last; i++) skip[pattern[i]] = Math.min(last - i, 255);
  const tail = pattern[last];
  for (let at = 0, end = bytes.length - m; at <= end; at += skip[bytes[at + last]]) {
    if (bytes[at + last] !== tail) continue;
    let k = last - 1; while (k >= 0 && bytes[at + k] === pattern[k]) k--; if (k < 0) return true;
  }
  return false;
}
const LIBRARY_SCAN_LIMIT = 256 * 1024 * 1024;
/** Whether the native library `name` contains the ASCII text. A stored library (the usual case) is read in place: no copy, and its CRC-32 is left to its load, which checks it
 *  (extractSync) when the app loads it; a deflated one is expanded and checked. */
function libraryContains(archive, name, text) {
  const entry = archive.entries.get(name);
  return containsAscii(entry?.method === 0 && entry.size <= LIBRARY_SCAN_LIMIT ? archive.payload(name).compressed : archive.extractSync(name, LIBRARY_SCAN_LIMIT), text);
}
export async function loadAPK(arrayBuffer, options = {}) {
  if (!(arrayBuffer instanceof ArrayBuffer) && !(arrayBuffer instanceof Uint8Array)) fail('loadAPK requires an APK ArrayBuffer');
  let archive = options.prebuiltArchive ?? new APKArchive(arrayBuffer);
  if (!archive.entries.has('classes.dex')) {
    const set = apkSetParts(archive, { pool: options.inflatePool });
    if (set) {   // the inner APKs' CRC checks finish before the load does; when the load fails, a CRC mismatch is the error reported (damaged bytes explain the rest)
      let result; try { result = await loadAPK(set.base, { ...options, splits: [...set.splits, ...(options.splits ?? [])] }); } catch (error) { await verifySetChecks(set.checks); throw error; }
      await verifySetChecks(set.checks); return result;
    }
  }
  const splitWarnings = [];
  archive = installSplits(archive, options.splits, splitWarnings);
  const names = [...archive.entries.keys()];
  const apkSoBasenames = new Set();
  for (let i = 0; i < names.length; i++) { const n = names[i]; if (n.endsWith('.so')) apkSoBasenames.add(n.slice(n.lastIndexOf('/') + 1)); }
  const needsApkHash = provider => {
    if (!provider?.modules) return false;
    const smallApk = arrayBuffer.byteLength <= 2 * 1024 * 1024;
    for (const [soname, entry] of provider.modules) {
      if (entry.apkSha256 || entry.variants?.some(v => v.apkSha256)) {
        if (smallApk || apkSoBasenames.has(soname)) return true;
      }
    }
    return false;
  };
  // The SHA-256 of the APK, which native libraries scoped to one APK are matched by: skipped for large APKs that ship no matching .so (avoiding copying 36+ MB on the main Worker thread and occupying a helper Worker during DEX expansion).
  const apkHash = options.nativeLibsReady
    ? options.nativeLibsReady.then(({ nativeLibraries }) => needsApkHash(nativeLibraries) && options.inflatePool?.available
      ? options.inflatePool.digest(arrayBuffer instanceof Uint8Array ? arrayBuffer : new Uint8Array(arrayBuffer)).catch(() => null) : null, () => null)
    : needsApkHash(options.nativeLibraryProvider) && options.inflatePool?.available
      ? options.inflatePool.digest(arrayBuffer instanceof Uint8Array ? arrayBuffer : new Uint8Array(arrayBuffer)).catch(() => null) : null;
  if (!archive.entries.has('classes.dex')) {
    const inner = names.filter(name => /\.apk$/i.test(name)), kind = names.includes('BundleConfig.pb') || names.includes('base/manifest/AndroidManifest.xml') ? 'an Android App Bundle (.aab), which is not installable and has no classes.dex at its root'
      : inner.length ? `a bundle of APKs (XAPK/APKS: ${inner.slice(0, 4).join(', ')}${inner.length > 4 ? ', ...' : ''}); open its base APK` : names.some(name => /^classes\d*\.dex$/.test(name)) ? 'an APK whose dex files do not start at classes.dex'
      : names.includes('AndroidManifest.xml') ? 'an APK without code (a configuration/resource split or a resource-only APK); open the base APK' : 'not an APK';
    fail(`APK has no root classes.dex: the file is ${kind}`);
  }
  // Same discovery as ART's DexFileLoader: classes.dex, then classes2.dex, classes3.dex, ... up to the first gap.
  const dexFiles = ['classes.dex'];
  for (let index = 2; archive.entries.has(`classes${index}.dex`); index++) {
    if (dexFiles.length >= MAX_DEX_FILES) fail(`APK exceeds ${MAX_DEX_FILES} root DEX files`);
    dexFiles.push(`classes${index}.dex`);
  }
  if (dexFiles.length > MAX_DEX_FILES) fail(`APK exceeds ${MAX_DEX_FILES} root DEX files`);
  let totalDexBytes = 0;
  for (const name of dexFiles) {
    const size = archive.entries.get(name).size;
    if (size > MAX_DEX) fail(`${name} exceeds 64 MiB DEX limit (${size} bytes)`);
    totalDexBytes += size;
    if (totalDexBytes > MAX_DEX_TOTAL) fail(`APK DEX files exceed the combined ${MAX_DEX_TOTAL / 1048576} MiB limit: parsing them needs about 5x that in browser memory`);
  }
  const report = async (phase, completed, total, filename, message) => {
    if (options.onProgress) await options.onProgress({ phase, completed, total, ...(filename ? { filename } : {}), message });
  };
  const yieldControl = options.yieldControl ?? slicedYield();
  // The load image (src/load-image.js, options.loadImage = { backend, revision }): verified as a whole before any of its entries is used; when used, its entries are not expanded
  // (nor handed to the helpers below), when not, the deflated entries this run reads are noted for the image written after the launch. The open runs alongside the manifest and
  // the resources: once its files are being read (asynchronously) and checked (in the helper Workers), this thread parses the stored resources.arsc; a deflated entry waits for
  // the open's verdict (archive.imageReady), then comes from the image or is expanded as without one.
  let loadImage = null;
  const prefetchDex = () => archive.prefetch(archive.entries.has('resources.arsc') ? [...dexFiles, 'resources.arsc'] : dexFiles, MAX_DEX, options.inflatePool);   // every DEX file (and deflated resources.arsc) expands at once in the helper Workers (the browser Worker's pool), while this thread reads the manifest and parses each file as it arrives
  if (options.loadImage) {
    await report('image', 0, 1, undefined, 'Looking for a load image of this APK');
    const { beginLoadImage, routeImageReads } = await import('./load-image.js?v=c69b9d5d6e0e');
    routeImageReads(archive);   // after installSplits: the image covers the view's names, the splits' entries included
    archive.reads = new Set();
    const { opened } = await beginLoadImage(archive, { pool: options.inflatePool, ...options.loadImage });   // its files being read; the helper Workers check them in parallel
    archive.imageReady = opened.then(image => { loadImage = image; if (image.active) archive.reads = null; archive.imageReady = null; prefetchDex(); });
  } else prefetchDex();
  const nativeLibraries = names.filter(name => name.endsWith('.so')).sort();
  const nativeLibraryDetails = nativeLibraries.map(path => {
    const entry = archive.entries.get(path), match = /^lib\/([^/]+)\/([^/]+)$/.exec(path);
    return { path, abi: match?.[1] ?? 'unclassified', basename: path.slice(path.lastIndexOf('/') + 1),
      bytes: entry.size, compressedBytes: entry.compressed, elfInspection: 'not-requested' };
  });
  const nativeByABI = Object.create(null);
  for (const library of nativeLibraryDetails) {
    const group = nativeByABI[library.abi] ??= { abi: library.abi, files: 0, bytes: 0, libraries: [] };
    group.files++; group.bytes += library.bytes; group.libraries.push(library.basename);
  }
  const nativeSummary = { files: nativeLibraries.length, uniqueLibraries: new Set(nativeLibraryDetails.map(l => l.basename)).size,
    abiCount: Object.keys(nativeByABI).length, bytes: nativeLibraryDetails.reduce((sum, l) => sum + l.bytes, 0),
    executableInBrowser: false, executionRequired: 'determined-at-use' };
  const unsupportedFeatures = [], warnings = [...splitWarnings];
  const embeddedFrameworks = [], bundles = [];
  let manifest = { packageName: null, applicationName: null, activities: [], services: [], providers: [], receivers: [], launcherActivity: null };
  await report('manifest', 0, 1, 'AndroidManifest.xml', 'Reading Android manifest');
  if (archive.entries.has('AndroidManifest.xml')) {
    try { manifest = parseManifest(await archive.extract('AndroidManifest.xml', 2 * 1024 * 1024, { waitImage: false })); }   // small: not worth waiting for the image, which would hold back the resources
    catch (error) { warnings.push(`Manifest launcher detection unavailable: ${error.message}`); }
  } else warnings.push('AndroidManifest.xml is absent; choose an Activity or use the sole DEX Activity');
  let signingCertificates;   // read on first PackageManager request (or early onManifest app-data prefetch): the APK's signer certificates
  const getSigningCertificates = () => signingCertificates ??= apkSigningCertificates(archive);
  await report('manifest', 1, 1, 'AndroidManifest.xml', 'Android manifest read');
  options.onManifest?.(manifest, getSigningCertificates);
  // The resources need nothing from the DEX files: they are prepared (framework resource data, the resource configuration, resources.arsc and the compiled XML) while the DEX files
  // expand, which on a large APK is a wait for its largest file in a helper Worker with this thread idle. What they report (progress, warnings, a failure) is held and given back
  // where the load used to prepare them, after Skia, so the progress order, the warnings and which error a broken APK reports are those of the sequential load.
  // The APK's layout files as the resource table names them (type "layout", whatever the ZIP path: a release build with shortened resource paths has no res/layout*/ entries), known as
  // soon as resources.arsc is read; null when the resources could not be prepared that far (the scan below then falls back to the res/layout*/ paths).
  let layoutFilesKnown; const layoutFilesReady = new Promise(resolve => { layoutFilesKnown = resolve; });
  let colorFilesKnown; const colorFilesReady = new Promise(resolve => { colorFilesKnown = resolve; });   // the color state list files, likewise (the color profile's scan)
  const xmlBytesCache = new Map();
  const inspectXmlCached = (name, limit) => {
    const cached = xmlBytesCache.get(name);
    if (cached !== undefined) return cached;
    const data = archive.inspectSync(name, limit);
    if (archive.entries.get(name)?.method === 8 && data.length <= 65536 && xmlBytesCache.size < 4096) xmlBytesCache.set(name, data);
    return data;
  };
  const resourcesReady = holdUntilReleased(async (hold) => { try {
    let frameworkResources = null;
    if (options.frameworkResourceProvider) {
      const source = options.frameworkResourceProvider;
      frameworkResources = typeof source === 'function' ? await source({ onProgress: hold.progress }) : await source.load({ onProgress: hold.progress });
    } else if (options.frameworkResources) frameworkResources = options.frameworkResources.table
      ? options.frameworkResources : { table: options.frameworkResources, metadata: options.frameworkResourceMetadata ?? {} };
    if (frameworkResources && (typeof frameworkResources.table?.resolve !== 'function' || typeof frameworkResources.table?.resolveBag !== 'function')) fail('Invalid framework resource provider result');
    let resourceConfiguration=options.resourceConfiguration??null;
    if(options.resourceConfigProvider){const source=options.resourceConfigProvider;resourceConfiguration=typeof source==='function'?await source({onProgress:hold.progress}):await source.load({onProgress:hold.progress});}
    if(resourceConfiguration&&typeof resourceConfiguration.chooseConfiguration!=='function')fail('Invalid original resource configuration provider result');
    if(resourceConfiguration?.reconfigure&&options.device){const device=resolveDevice(options.device);resourceConfiguration.reconfigure(resourceProfileFor(device,{left:0,right:0,top:device.statusBarHeightDp??24,bottom:device.navigation==='buttons'?48:24}));}
    if(resourceConfiguration&&frameworkResources)frameworkResources.table.options.chooseConfiguration=resourceConfiguration.chooseConfiguration;
    const resources = await prepareResources(archive, names, { ...options, xmlBytesCache, frameworkResources: frameworkResources?.table,
      frameworkGetXml: frameworkResources?.getXml,resourceConfiguration, onLayoutFiles: layoutFilesKnown, onColorFiles: colorFilesKnown }, (phase, completed, total, filename, message) => hold.progress({ phase, completed, total, ...(filename ? { filename } : {}), message }), yieldControl, hold.warnings);
    return { frameworkResources, resourceConfiguration, resources };
  } finally { layoutFilesKnown(null); colorFilesKnown(null); } }, { onProgress: options.onProgress, warnings });
  if (archive.imageReady) await archive.imageReady;
  if (options.loadImage) await report('image', 1, 1, undefined, loadImage.active ? 'Load image verified' : 'No load image used');
  const files = new Array(dexFiles.length), dexSummaries = new Array(dexFiles.length), internTable = new Map();
  // Speculatively start lazy Wasm/profile providers as soon as early DEXes finish inflating (overlaps fetch+compile with the largest classes.dex inflation!).
  const specStarted = { icu: false, sqlite: false, tz: false, zlib: false, conv: false, config: false, color: false };
  let glesModulePromise = null, specColorHit = null;
  const fireSpec = (key, provider) => {
    if (specStarted[key] || !provider || typeof provider === 'function') return;
    specStarted[key] = true;
    provider.load?.()?.catch?.(() => {});
  };
  const speculativeFromDex = dex => {
    if (!specStarted.icu && !options.icuBreakBackend && options.icuBreakProvider && dex.someType(ICU_PREFIXES, isIcuType)) fireSpec('icu', options.icuBreakProvider);
    if (!specStarted.sqlite && !options.sqliteBackend && options.sqliteProvider && dex.someType(['Landroid/database/'])) fireSpec('sqlite', options.sqliteProvider);
    if (!specStarted.tz && !options.tzdata && options.tzdataProvider && dex.someType(TZ_PREFIXES)) fireSpec('tz', options.tzdataProvider);
    if (!specStarted.zlib && !options.zlibBackend && options.zlibProvider && dex.someType(['Ljava/util/zip/', 'Ljava/util/jar/'])) fireSpec('zlib', options.zlibProvider);
    if (!specStarted.conv && !options.icuConverterBackend && options.icuConverterProvider && dex.someType(CONV_PREFIXES, isConvType)) fireSpec('conv', options.icuConverterProvider);
    if (!specStarted.config && options.enableConfigurationProfile !== false && options.frameworkProfileProviders?.configuration && dex.hasType('Landroid/content/res/Configuration;')) fireSpec('config', options.frameworkProfileProviders.configuration);
    if (glesModulePromise === null && dex.someType(['Landroid/opengl/', 'Ljavax/microedition/khronos/'])) { glesModulePromise = import('./gles-native.js?v=c69b9d5d6e0e'); glesModulePromise.catch(() => {}); }
  };
  const apkBytesView = arrayBuffer instanceof Uint8Array ? arrayBuffer : new Uint8Array(arrayBuffer);
  let earlyPlatform = null;
  if (options.enableColorProfile === undefined && options.frameworkProfileProviders?.color && typeof options.frameworkProfileProviders.color !== 'function') {
    colorFilesReady.then(list => {
      if (specStarted.color || !list) return;
      const hit = list.slice(0, 4096).some(name => {
        const size = archive.entries.get(name)?.size; if (size === undefined) return false; if (size > 65536) return true;
        try { return _containsPattern(inspectXmlCached(name, 65536), LSTAR_ID); } catch { return true; }
      });
      specColorHit = hit;
      if (hit) fireSpec('color', options.frameworkProfileProviders.color);
    }).catch(() => {});
  }
  if (dexFiles.length > 1 && options.inflatePool?.available) {
    // Parse each DEX as soon as its helper-Worker inflation settles (instead of blocking on classes.dex first), keeping output order and first-index error semantics identical.
    await report('dex', 0, dexFiles.length, dexFiles[0], `Reading ${dexFiles[0]}`);
    const errors = new Array(dexFiles.length);
    let completed = 0;
    const dexWork = Promise.all(dexFiles.map(async (filename, i) => {
      try {
        const data = await archive.extract(filename, MAX_DEX);
        const dex = new DexFile(data, { filename, maxBytes: MAX_DEX, internTable, precomputed: takeDexPrecomputed(data) });
        files[i] = { filename, dex };
        dexSummaries[i] = { filename, bytes: data.length, classes: dex.classes.size, methods: dex.methods.length,
          fields: dex.fields.length, strings: dex.strings.length };
        if (dex.typesSorted && dex.classes.byType !== null) dex.classNameHashes();
        speculativeFromDex(dex);
        completed++;
        await report('dex', completed, dexFiles.length, filename, `Parsed ${filename}: ${dex.classes.size} classes`);
      } catch (err) { errors[i] = err; }
    }));
    // Construct AndroidPlatform during the idle wait while helper Workers inflate classes*.dex (its constructor does not read resources, which are attached once resourcesReady resolves).
    earlyPlatform = new AndroidPlatform({ device: options.device, resources: null, applicationName: manifest.applicationName, packageName: manifest.packageName, manifest, apkBytes: apkBytesView });
    await dexWork;
    for (let i = 0; i < errors.length; i++) if (errors[i] !== undefined) throw errors[i];
    await yieldControl();
  } else {
    for (let i = 0; i < dexFiles.length; i++) {
      const filename = dexFiles[i];
      await report('dex', i, dexFiles.length, filename, `Reading ${filename}`);
      const extractP = archive.extract(filename, MAX_DEX);
      if (i === 0 && options.inflatePool?.available) {
        earlyPlatform = new AndroidPlatform({ device: options.device, resources: null, applicationName: manifest.applicationName, packageName: manifest.packageName, manifest, apkBytes: apkBytesView });
      }
      const data = await extractP, dex = new DexFile(data, { filename, maxBytes: MAX_DEX, internTable, precomputed: takeDexPrecomputed(data) });
      files[i] = { filename, dex };
      dexSummaries[i] = { filename, bytes: data.length, classes: dex.classes.size, methods: dex.methods.length,
        fields: dex.fields.length, strings: dex.strings.length };
      speculativeFromDex(dex);
      await report('dex', i + 1, dexFiles.length, filename, `Parsed ${filename}: ${dex.classes.size} classes`);
      await yieldControl();
    }
  }
  if (loadImage) loadImage.dexFiles = files;   // the image written after the launch keeps these buffers as they are
  // While the main thread finishes framework loading, Skia init, and VM linking, expand bounded deflated assets/ entries on the idle helper Workers so AssetManager.open() hits pre-inflated bytes instead of running synchronous JS inflateRaw during launch.
  if (options.inflatePool?.available) {
    const assetBudget = 8 * 1024 * 1024, assetMaxEntry = 4 * 1024 * 1024, assetNames = [];
    let assetBytes = 0;
    for (let i = 0; i < names.length && assetNames.length < 32; i++) {
      const n = names[i];
      if (!n.startsWith('assets/')) continue;
      const e = archive.entries.get(n);
      if (!e || e.method !== 8 || e.size <= 0 || e.size > assetMaxEntry || assetBytes + e.size > assetBudget) continue;
      assetNames.push(n); assetBytes += e.size;
    }
    if (assetNames.length) archive.prefetch(assetNames, assetMaxEntry, options.inflatePool);
  }
  let framework = null;
  const provider = options.frameworkProvider ?? (options.frameworkDex ? new FrameworkProvider({ bytes: options.frameworkDex,
    properties: options.frameworkProperties, metadata: options.frameworkMetadata, expectedSha256: options.frameworkSha256,
    nativeBindings: options.frameworkNativeBindings }) : 'frameworkDex' in options ? null : defaultFrameworkProvider?.() ?? null);
  if (provider) {
    framework = typeof provider === 'function' ? await provider({ onProgress: options.onProgress }) : await provider.load({ onProgress: options.onProgress });
    if (!framework?.files || !(framework.nativeBindings instanceof Map)) fail('Invalid framework provider result');
    await yieldControl();
  }
  // Superclass chains through the class_def headers: no class record is built for a check that only follows `superclass`.
  const apkSuperclass=type=>{for(const file of files){const parent=file.dex.classes.superclassOf(type);if(parent!==undefined)return parent;}return undefined;};
  const appCompatActivity=manifest.activities.some(activity=>{
    let type=activity.name.startsWith('L')?activity.name:'L'+activity.name.replaceAll('.','/')+';',seen=new Set();
    while(type){if(type==='Landroidx/appcompat/app/AppCompatActivity;')return true;if(seen.has(type)||seen.size>=128)fail('Invalid/excessive Activity superclass chain');seen.add(type);type=apkSuperclass(type);}return false;
  });
  const usesWindowSurfaces=files.some(file=>['Landroid/app/Dialog;','Landroid/view/WindowManager;'].some(name=>file.dex.hasType(name)));
  const usesSurfaceViews=files.some(file=>['Landroid/view/SurfaceView;','Landroid/opengl/GLSurfaceView;','Landroid/view/TextureView;'].some(name=>file.dex.hasType(name)));   // a surface's size is its View's: measured and laid out in the VM, as a producer (EGL, the camera) sizes its buffers from it
  const layoutProfileDecided=options.enableLayoutProfile!==undefined||appCompatActivity||usesWindowSurfaces||usesSurfaceViews;
  const usesGravityDrawables=layoutProfileDecided?false:files.some(file=>GRAVITY_DRAWABLE_TYPES.some(name=>file.dex.hasType(name)))||names.filter(name=>/^res\/(?:drawable|mipmap)[^/]*\/[^/]+\.xml$/.test(name)).slice(0,512).some(name=>{
    if(archive.entries.get(name).size>65536)return false;let data;try{data=inspectXmlCached(name,65536);}catch{return false;}return GRAVITY_TAG_PATTERNS.some(pattern=>_containsPattern(data,pattern));
  });
  // Widgets that an APK may use only as a layout tag. android.widget.TextClock (an original framework class) computes its next tick with java.time, which needs the ICU and tz backends
  // chosen below from the APK's own types. The layout widgets whose original classes are in the layouts profile (docs/WIDGET-ORIGINALS.md) need the profile, or the widget is an
  // "Unsupported widget" there. Either is found by its class in the code or by its tag in a layout: the tag is a whole string of the compiled XML string pool, with or without the
  // android.widget. prefix. The layout files come from the resource table, so shortened or obfuscated resource paths are scanned like res/layout*/ ones; one pass serves both questions
  // and is skipped for a question the code (or another reason to load the profile) already answered.
  const hasCompanion=(options.companionPackages?.length??0)>0||!!options.microg;
  const dexHasIcu=hasCompanion||files.some(file=>file.dex.someType(ICU_PREFIXES,isIcuType));
  const dexHasTz=hasCompanion||files.some(file=>file.dex.someType(TZ_PREFIXES));
  const layoutProfileSkipped=layoutProfileDecided||usesGravityDrawables;
  const clockScan={patterns:CLOCK_PATTERNS,found:files.some(file=>file.dex.hasType('Landroid/widget/TextClock;')),skip:(!!options.icuBreakBackend||!options.icuBreakProvider||dexHasIcu)&&(!!options.tzdata||!options.tzdataProvider||dexHasTz)};
  const menuScan={patterns:MENU_PATTERNS,found:layoutProfileSkipped?false:files.some(file=>MENU_WIDGET_TYPES.some(name=>file.dex.hasType(name)))};
  const profileScan={patterns:PROFILE_PATTERNS,found:layoutProfileSkipped?false:files.some(file=>PROFILE_WIDGET_TYPES.some(name=>file.dex.hasType(name)))};
  const barScan={patterns:BAR_PATTERNS,found:layoutProfileSkipped?false:files.some(file=>BAR_AND_PROFILE_TYPES.some(name=>file.dex.hasType(name)))};
  const attributeScan={patterns:PROFILE_ATTR_PATTERNS,found:false};
  const lineBreakScan={patterns:LINE_BREAK_PATTERNS,found:false,skip:!!options.icuBreakBackend||!options.icuBreakProvider||dexHasIcu};
  const layoutScans=[];
  if(!clockScan.found&&!clockScan.skip)layoutScans.push(clockScan);
  if(!layoutProfileSkipped){
    if(!menuScan.found)layoutScans.push(menuScan);
    if(!profileScan.found)layoutScans.push(profileScan);
    if(!barScan.found)layoutScans.push(barScan);
    layoutScans.push(attributeScan);
  }
  if(!lineBreakScan.found&&!lineBreakScan.skip)layoutScans.push(lineBreakScan);
  if(layoutScans.length){
    const layoutFiles=(await layoutFilesReady)??names.filter(name=>/^res\/layout[^/]*\/[^/]+\.xml$/.test(name));
    // A budget on the bytes read, not a silent limit: a layout that is not scanned (too large, unreadable, past the budget) counts as using the widgets, which only loads more.
    const MAX_LAYOUT=1024*1024;let budget=64*1024*1024;
    for(const name of layoutFiles){
      const size=archive.entries.get(name)?.size;if(size===undefined)continue;
      let data=null;if(size<=MAX_LAYOUT&&size<=budget){budget-=size;try{data=inspectXmlCached(name,MAX_LAYOUT);}catch{data=null;}}
      for(const scan of layoutScans)if(!scan.found&&(data===null||scan.patterns.some(pattern=>_containsPattern(data,pattern))))scan.found=true;
      if(layoutScans.every(scan=>scan.found))break;
    }
  }
  // Styles: every item of a style in resources.arsc is a (attribute id, value) pair; an id of the list anywhere in the file counts (a chance match only loads more, as an
  // unreadable or oversized table does). Asked only when nothing else has chosen the profile.
  if(!attributeScan.found&&!profileScan.found&&!barScan.found&&!menuScan.found&&!layoutProfileSkipped&&archive.entries.has('resources.arsc')){
    const MAX_TABLE=64*1024*1024;let data=null;if(archive.entries.get('resources.arsc').size<=MAX_TABLE)try{data=archive.inspectSync('resources.arsc',MAX_TABLE);}catch{data=null;}
    if(data===null)attributeScan.found=true;
    else for(let at=data.indexOf(1,2);at>=0&&at+1<data.length;at=data.indexOf(1,at+1))if(data[at+1]===1&&PROFILE_ATTR_IDS.has(data[at-2]|data[at-1]<<8)){attributeScan.found=true;break;}
  }
  if(!lineBreakScan.found&&!lineBreakScan.skip&&archive.entries.has('resources.arsc')){   // a style that gives one: by the attribute id of its items
    const MAX_TABLE=64*1024*1024;let data=null;if(archive.entries.get('resources.arsc').size<=MAX_TABLE)try{data=archive.inspectSync('resources.arsc',MAX_TABLE);}catch{data=null;}
    if(data===null)lineBreakScan.found=true;
    else for(let at=data.indexOf(1,2);at>=0&&at+1<data.length;at=data.indexOf(1,at+1))if(data[at+1]===1&&LINE_BREAK_IDS.has(data[at-2]|data[at-1]<<8)){lineBreakScan.found=true;break;}
  }
  const usesLineBreakAttributes=lineBreakScan.found;
  const usesTextClock=clockScan.found,usesMenuWidgets=menuScan.found,usesProfileWidgets=profileScan.found,usesProgressBars=barScan.found,usesProfileAttributes=attributeScan.found;
  // (a companion package's code is not scanned at load: the "With microG" option's screens are AppCompat Activities, whose delegate makes a configuration Context)
  const appUsesConfiguration=files.some(file=>file.dex.hasType('Landroid/content/res/Configuration;'));
  const usesConfiguration=appUsesConfiguration||(options.companionPackages?.length??0)>0||!!options.microg;
  const usesSpeech=files.some(file=>file.dex.someType(['Landroid/speech/tts/']));
  // the original SMS decoding classes (framework-aosp/profiles/telephony): referenced by the APK, or possibly by a companion package (its code is not scanned at load: the "With microG"
  // option's SMS Retriever decodes SMS_RECEIVED with them)
  const usesTelephony=files.some(file=>file.dex.someType(['Landroid/telephony/SmsMessage;','Landroid/provider/Telephony']))||(options.companionPackages?.length??0)>0||!!options.microg;   // the original android.speech.tts classes (framework-aosp/profiles/speech): not in the default DEX, which is at the 64K reference limit
  // the original android.app.IntentService (framework-aosp/profiles/services): referenced by the APK, or possibly by a companion package (microG's check-in service is one)
  // the org.apache.http.legacy shared library (framework-aosp/profiles/apache-http): declared with <uses-library> (required or not), or implied by a targetSdkVersion below 28, for which
  // PackageManager adds it itself (it left the boot class path in Android 9)
  const declaredApacheHttp=(manifest.usesLibraries??[]).some(library=>library.name==='org.apache.http.legacy'),apacheTarget=Number(manifest.usesSdk?.targetSdkVersion??manifest.usesSdk?.minSdkVersion??1);
  const usesApacheHttp=declaredApacheHttp||apacheTarget<28;
  // the original media session data classes (framework-aosp/profiles/media): referenced by the APK
  // and the route provider side of MediaRouter2 (MediaRoute2ProviderService, its binder interfaces, route and session data, the MediaRouter2 callback bases): referenced by the APK, or
  // possibly by a companion package (its code is not scanned at load: the "With microG" option's media route provider extends MediaRoute2ProviderService)
  const appUsesMedia=files.some(file=>MEDIA_TYPES.some(name=>file.dex.hasType(name))||file.dex.someType(['Landroid/media/'],type=>MEDIA_ROUTE_RE.test(type)));
  const usesMedia=appUsesMedia||(options.companionPackages?.length??0)>0||!!options.microg;
  // the libcore java.util.concurrent classes of framework-aosp/profiles/concurrent (TransferQueue, LinkedTransferQueue, BrokenBarrierException, Flow), and CyclicBarrier, which throws
  // BrokenBarrierException: referenced by the APK
  const usesConcurrent=files.some(file=>file.dex.someType(['Ljava/util/concurrent/'],type=>CONCURRENT_RE.test(type)));
  // the libcore java.lang.invoke originals (framework-aosp/profiles/invoke: MethodHandles, MethodHandle, MethodType, Transformers, VarHandle ...): referenced by the APK
  const usesInvoke=files.some(file=>file.dex.someType(['Ljava/lang/invoke/']));
  // the android.net data classes of framework-aosp/profiles/net (UrlQuerySanitizer and its nested classes, MailTo, Credentials): referenced by the APK
  const usesNet=files.some(file=>file.dex.someType(['Landroid/net/'],type=>NET_RE.test(type)));
  // the org.apache.http classes of framework.jar (framework-aosp/profiles/apache-boot): referenced by the APK, or under the legacy apache-http profile
  const appUsesBootHttp=files.some(file=>file.dex.someType(['Lorg/apache/http/'],type=>BOOT_HTTP_RE.test(type)));
  const usesIntentService=files.some(file=>file.dex.hasType('Landroid/app/IntentService;'))||(options.companionPackages?.length??0)>0||!!options.microg;
  // the original account authenticator classes (framework-aosp/profiles/accounts): referenced by the APK (an app that is an account authenticator), or possibly by a companion package
  // (microG's authenticator and its login and consent screens)
  const appAuthenticator=files.some(file=>ACCOUNT_TYPES.some(name=>file.dex.hasType(name)));
  // the system's account chooser (ChooseTypeAndAccountActivity, in the same profile; a ListView of the layouts profile): an APK that calls AccountManager.newChooseAccountIntent
  const appChoosesAccount=files.some(file=>file.dex.methodsNamed(['newChooseAccountIntent']).some(method=>method.owner==='Landroid/accounts/AccountManager;'));
  const usesAccounts=appAuthenticator||appChoosesAccount||(options.companionPackages?.length??0)>0||!!options.microg;
  // the original color math (framework-aosp/profiles/color): ColorStateList applies android:lStar with it. A color state list of the APK that gives the attribute (its id in the
  // compiled XML's resource map; a file that cannot be read counts as giving it, which only loads more), or a companion package (its resources are not scanned at load)
  const usesColorMath=hasCompanion||(options.enableColorProfile===undefined&&!!options.frameworkProfileProviders?.color&&(specColorHit!==null?specColorHit:((await colorFilesReady)??names.filter(name=>/^res\/color[^/]*\/[^/]+\.xml$/.test(name))).slice(0,4096).some(name=>{
    const size=archive.entries.get(name)?.size;if(size===undefined)return false;if(size>65536)return true;let data;try{data=inspectXmlCached(name,65536);}catch{return true;}return _containsPattern(data,LSTAR_ID);
  })));
  const baseFrameworkFiles = framework ? [...framework.files] : []; let verifiedBaseFrameworkHash = null;
  const profiles=[
    {name:'layouts',explicit:options.enableLayoutProfile,automatic:appChoosesAccount||appCompatActivity||usesWindowSurfaces||usesSurfaceViews||usesGravityDrawables||usesMenuWidgets||usesProfileWidgets||usesProgressBars||usesProfileAttributes,reason:appChoosesAccount?'APK-calls-AccountManager.newChooseAccountIntent-(the-system-account-chooser-list)':appCompatActivity?'manifest-Activity-inherits-AppCompatActivity':usesWindowSurfaces?'APK-references-Dialog-or-WindowManager':usesSurfaceViews?'APK-uses-SurfaceView-or-TextureView':usesGravityDrawables?'APK-uses-Gravity-dependent-drawables':usesMenuWidgets?'APK-uses-Toolbar-or-menu-widgets':usesProfileWidgets?'APK-uses-a-layout-widget-of-the-layouts-profile':usesProgressBars?'APK-uses-a-progress-bar-layout-transition-or-view-overlay':'APK-layouts-or-styles-use-an-attribute-of-the-layouts-profile'},
    {name:'configuration',explicit:options.enableConfigurationProfile,automatic:usesConfiguration,reason:appUsesConfiguration?'APK-references-android.content.res.Configuration':'companion-package-installed'},
    {name:'speech',explicit:options.enableSpeechProfile,automatic:usesSpeech,reason:'APK-references-android.speech.tts'},
    {name:'apache-http',explicit:options.enableApacheHttpProfile,automatic:usesApacheHttp,reason:declaredApacheHttp?'manifest-uses-library-org.apache.http.legacy':'targetSdkVersion-below-28'},
    {name:'apache-boot',explicit:options.enableApacheBootProfile,automatic:appUsesBootHttp||(options.enableApacheHttpProfile===true||(options.enableApacheHttpProfile!==false&&usesApacheHttp)),reason:appUsesBootHttp?'APK-references-boot-org.apache.http':'apache-http-profile-loaded'},
    {name:'media',explicit:options.enableMediaProfile,automatic:usesMedia,reason:appUsesMedia?'APK-references-android.media.session.PlaybackState-MediaMetadata-or-MediaRoute2ProviderService':'companion-package-installed'},
    {name:'concurrent',explicit:options.enableConcurrentProfile,automatic:usesConcurrent,reason:'APK-references-java.util.concurrent.LinkedTransferQueue-TransferQueue-Flow-or-CyclicBarrier'},
    {name:'invoke',explicit:options.enableInvokeProfile,automatic:usesInvoke,reason:'APK-references-java.lang.invoke'},
    {name:'net',explicit:options.enableNetProfile,automatic:usesNet,reason:'APK-references-android.net.UrlQuerySanitizer-MailTo-or-Credentials'},
    {name:'services',explicit:options.enableServicesProfile,automatic:usesIntentService,reason:files.some(file=>file.dex.hasType('Landroid/app/IntentService;'))?'APK-references-android.app.IntentService':'companion-package-installed'},
    {name:'accounts',explicit:options.enableAccountsProfile,automatic:usesAccounts,reason:appAuthenticator?'APK-references-android.accounts.AbstractAccountAuthenticator':appChoosesAccount?'APK-calls-AccountManager.newChooseAccountIntent':'companion-package-installed'},
    {name:'color',explicit:options.enableColorProfile,automatic:usesColorMath,reason:(options.companionPackages?.length??0)>0||!!options.microg?'companion-package-installed':'APK-color-state-list-gives-android:lStar'},
    {name:'telephony',explicit:options.enableTelephonyProfile,automatic:usesTelephony,reason:files.some(file=>file.dex.someType(['Landroid/telephony/SmsMessage;','Landroid/provider/Telephony']))?'APK-references-android.telephony.SmsMessage':'companion-package-installed'},
  ];
  const requestedProfiles = [];
  for(const selection of profiles){
    const requested=selection.explicit===true||(selection.explicit!==false&&selection.automatic);if(!requested)continue;
    const source=options.frameworkProfileProviders?.[selection.name];
    if(!source){if(selection.explicit===true)fail(`Source ${selection.name} profile was explicitly requested but no provider was supplied`);continue;}
    if(!framework)fail('A source framework profile requires a base framework provider');
    requestedProfiles.push({selection,loading:typeof source==='function'?source({onProgress:options.onProgress}):source.load({onProgress:options.onProgress})});
  }
  await Promise.all(requestedProfiles.map(item=>item.loading.catch(()=>null)));
  for(const {selection,loading} of requestedProfiles){
    const profile=await loading;
    if(!profile?.files||!(profile.nativeBindings instanceof Map))fail(`Invalid source ${selection.name} profile provider result`);
    const requiredBaseHash = profile.metadata?.requiresDefaultFrameworkSha256;
    if (requiredBaseHash !== undefined) {
      if (typeof requiredBaseHash !== 'string' || !/^[0-9a-f]{64}$/i.test(requiredBaseHash)) fail(`Source ${selection.name} profile declares an invalid base framework SHA-256`);
      verifiedBaseFrameworkHash ??= await frameworkBytesHash(baseFrameworkFiles);
      if (requiredBaseHash.toLowerCase() !== verifiedBaseFrameworkHash) fail(`Source ${selection.name} profile requires base framework SHA-256 ${requiredBaseHash}; actual DEX bytes are ${verifiedBaseFrameworkHash}`);
    }
    const bindings=new Map(framework.nativeBindings);for(const [key,binding]of profile.nativeBindings)if(!bindings.has(key))bindings.set(key,binding);bindings.systemProperties=framework.nativeBindings.systemProperties;   /* the device's property table travels with the bindings (src/arm64/glue.js reads it) */
    framework={...framework,files:[...framework.files,...profile.files],nativeBindings:bindings,metadata:{...framework.metadata,
      baseClasses:framework.metadata.baseClasses??framework.metadata.classes,baseBytes:framework.metadata.baseBytes??framework.metadata.bytes,baseSha256:framework.metadata.baseSha256??framework.metadata.sha256,nativeBoundaries:[...bindings.keys()],
      methods:(framework.metadata.methods??0)+(profile.metadata?.methods??0),profiles:[...(framework.metadata.profiles??[]),{...profile.metadata,name:selection.name,reason:selection.explicit===true?'explicitly-requested':selection.reason,tracePaths:profile.files.map(file=>file.filename)}]}};
    await yieldControl();
  }
  const program = new DexProgram(files, { bootFiles: framework?.files ?? [] });
  const alreadyNeedsSkia = options.forceSkia === true || (framework?.metadata?.profiles ?? []).some(profile => profile.name === 'layouts')
    || program.someType(['Landroid/graphics/', 'Landroid/view/View$MeasureSpec;'], type => /^Landroid\/graphics\//.test(type) || type === 'Landroid/view/View$MeasureSpec;');
  let needsSkia = alreadyNeedsSkia;
  if (!needsSkia) {
    const transformFields = ['TranslationX', 'TranslationY', 'ScaleX', 'ScaleY', 'Rotation', 'PivotX', 'PivotY', 'X', 'Y'];
    const transformSignatures = new Set(['getMatrix()Landroid/graphics/Matrix;', 'getInverseMatrix()Landroid/graphics/Matrix;',
      'hasIdentityMatrix()Z', 'isPivotSet()Z', 'resetPivot()V', ...transformFields.flatMap(field => [`get${field}()F`, `set${field}(F)V`])]);
    const viewOwner = owner => {
      const seen = new Set();
      while (owner && !seen.has(owner) && seen.size < 128) {
        if (owner === 'Landroid/view/View;') return true;
        seen.add(owner); const parent = program.resolvedClasses.superclassOf(owner);
        if (parent === undefined && /^Landroid\/(?:view\/(?:ViewGroup|ViewStub|SurfaceView|TextureView)|webkit\/WebView|widget\/[^;$]+);$/.test(owner)) return true;
        owner = parent;
      }
      return false;
    };
    const transformNames = new Set([...transformSignatures].map(signature => signature.slice(0, signature.indexOf('('))));
    const usesViewTransforms = program.files.some(({ dex }) => dex.methodsNamed(transformNames).some(method => transformSignatures.has(method.name + method.signature) && viewOwner(method.owner)));
    needsSkia = usesViewTransforms || (program.files.some(({ dex }) => dex.methodsNamed('onMeasure').some(method => method.signature === '(II)V')) && ['Landroid/widget/TextView;', 'Landroid/widget/Button;'].some(name => program.hasType(name)));
  }
  // the system programs and lazy native/data backends (below), started now so their download and compile overlap Skia, codecs, and resources
  const systemProgramsLoading=!options.systemPrograms&&options.systemProgramsProvider&&usesProcesses(program)?(typeof options.systemProgramsProvider==='function'?options.systemProgramsProvider():options.systemProgramsProvider.load()):null;
  systemProgramsLoading?.catch?.(()=>{});   // its failure is reported where it is awaited
  let icuBreakBackend=options.icuBreakBackend??null;
  // A companion package's code (options.companionPackages, the microG option) is not scanned at load: it may need any of the lazily chosen backends below, so with one installed
  // every one of them is prepared (a device with the app alone decides by the app's types, as before).
  const backendTypes = (options.companionPackages?.length ?? 0) > 0 || options.microg ? { someType: () => true } : program;
  const loadOpt=provider=>typeof provider==='function'?provider():provider.load();
  const needIcuBreak=!icuBreakBackend&&options.icuBreakProvider&&(backendTypes.someType(ICU_PREFIXES,isIcuType)||usesTextClock||usesLineBreakAttributes);
  const needSqlite=!options.sqliteBackend&&options.sqliteProvider&&backendTypes.someType(['Landroid/database/']);
  const needTzdata=!options.tzdata&&options.tzdataProvider&&(usesTextClock||backendTypes.someType(TZ_PREFIXES));
  const hasDeflatedEntries = names.some(n => { const e = archive.entries.get(n); return e && e.method === 8 && !n.endsWith('.dex'); });
  const needZlib=!options.zlibBackend&&options.zlibProvider&&backendTypes.someType(['Ljava/util/zip/','Ljava/util/jar/']);
  const needIcuConv=!options.icuConverterBackend&&options.icuConverterProvider&&backendTypes.someType(CONV_PREFIXES,isConvType);
  const icuBreakLoading=needIcuBreak?loadOpt(options.icuBreakProvider):null;
  const sqliteLoading=needSqlite?loadOpt(options.sqliteProvider):null;
  const tzdataLoading=needTzdata?loadOpt(options.tzdataProvider):null;
  const zlibLoading=needZlib?loadOpt(options.zlibProvider):null;
  const attachSyncZlib = zb => { if (zb?.module && !archive.syncInflater) { try { archive.syncInflater = createSyncRawInflater(zb); } catch { /* fallback to JS inflateRaw */ } } };
  if (zlibLoading) zlibLoading.then(attachSyncZlib, () => {});
  else if (options.zlibBackend?.module) attachSyncZlib(options.zlibBackend);
  else if (hasDeflatedEntries && options.zlibProvider) {
    // Best-effort C-speed zlib.wasm for synchronous APK entry reads during launch; falls back to JS inflateRaw if unavailable.
    try { loadOpt(options.zlibProvider).then(attachSyncZlib, () => {}); } catch {}
  }
  const icuConvLoading=needIcuConv?loadOpt(options.icuConverterProvider):null;
  const resolvedNativeLibs=options.nativeLibsReady?await options.nativeLibsReady:null;
  const baseNativeLibraryProvider=options.nativeLibraryProvider??resolvedNativeLibs?.nativeLibraries??null;
  const baseJavacryptoProvider=options.javacryptoProvider??resolvedNativeLibs?.javacrypto??null;
  const sqlcipherLoading=options.sqlcipherProvider?options.sqlcipherProvider.prepare(program,{base:baseNativeLibraryProvider}):null;
  for(const p of [icuBreakLoading,sqliteLoading,sqlcipherLoading,tzdataLoading,zlibLoading,icuConvLoading])p?.catch?.(()=>{});
  let skia=options.skiaBackend??null;
  if(!skia&&options.skiaProvider&&(needsSkia||options.forceSkia===true)){const source=options.skiaProvider;skia=typeof source==='function'?await source({onProgress:options.onProgress}):await source.load({onProgress:options.onProgress});}
  // JPEG/WebP/AVIF codecs (vendor/lab-codecs) load only for an APK that can decode or encode images: it references BitmapFactory / ImageDecoder / Bitmap.CompressFormat, or ships image files.
  const usesImageCodecs=program.someType(['Landroid/graphics/BitmapFactory','Landroid/graphics/ImageDecoder','Landroid/graphics/Bitmap$CompressFormat;','Landroid/media/ImageReader;'],type=>/^Landroid\/graphics\/(BitmapFactory|ImageDecoder)(\$|;)/.test(type)||type==='Landroid/graphics/Bitmap$CompressFormat;'||type==='Landroid/media/ImageReader;')||[...archive.entries.keys()].some(name=>/\.(jpe?g|webp|avif)$/i.test(name));
  const usesAvifCodecs=[...archive.entries.keys()].some(name=>/\.avif$/i.test(name))||(manifest.usesPermissions??[]).includes('android.permission.INTERNET')||(options.companionPackages?.length??0)>0||!!options.microg;
  if(skia&&usesImageCodecs&&typeof skia.prepareCodecs==='function')await skia.prepareCodecs({avif:usesAvifCodecs});
  // A native text engine reads the system fonts itself (the path of fonts.xml is in its library): they are fetched now, all at once, instead of one synchronous read after another in the launch.
  if(skia&&options.arm64Native&&typeof skia.prepareSystemFonts==='function'&&[...archive.entries.keys()].some(name=>/^lib\/arm64-v8a\/[^/]+\.so$/.test(name)&&libraryContains(archive,name,'/system/etc/fonts.xml'))){
    await options.onProgress?.({phase:'skia',completed:3,total:3,message:'Loading the system fonts'}); await skia.prepareSystemFonts();
  }
  if(skia&&(typeof skia.createHost!=='function'||typeof skia.rasterizeCanvas!=='function'))fail('Invalid official Skia provider result');
  // the resources prepared since the manifest was read (above): their progress reports and warnings take their place here, in their order, and so do their errors
  const { frameworkResources, resourceConfiguration, resources } = await resourcesReady.release();
  xmlBytesCache.clear();
  if (typeof resources?.environment?.resolve === 'function') resolveManifestReferences(manifest, id => resources.environment.resolve(id), warnings);   // android:scheme / host / path written as @string/...
  if(icuBreakLoading){
    icuBreakBackend=await icuBreakLoading;
    if(typeof icuBreakBackend?.breaks!=='function')fail('Invalid original ICU break-analysis provider');
  }
  // Android 13 SQLite (Wasm) for the framework's SQLiteConnection/CursorWindow natives; loaded only when the app references android.database.*.
  let sqliteBackend=options.sqliteBackend??null;
  if(sqliteLoading){
    sqliteBackend=await sqliteLoading;
    if(!sqliteBackend?.module)fail('Invalid Android SQLite provider');
  }
  // SQLCipher: System.loadLibrary("sqlcipher") is served by the lab wasm32 module that matches the artifact/version the APK's own DEX ships, or fails with an
  // UnsatisfiedLinkError that names the artifact and version still to be built (src/sqlcipher-native.js). Nothing is ever taken from the APK's native libraries.
  let nativeLibraryProvider=baseNativeLibraryProvider;
  if(sqlcipherLoading){
    const sqlcipher=await sqlcipherLoading;
    if(sqlcipher){const{nativeProviderWithSqlcipher}=await import('./sqlcipher-native.js?v=c69b9d5d6e0e');nativeLibraryProvider=await nativeProviderWithSqlcipher(nativeLibraryProvider,sqlcipher);warnings.push(...sqlcipher.notes);}
  }
  // Conscrypt's native layer (libjavacrypto/libssl/libcrypto, built from AOSP's own sources) belongs to the platform: every app's JNI bridge can link it; the bytes are fetched only when a class loads the library.
  {const javacrypto=baseJavacryptoProvider??getDefaultJavacryptoProvider();if(javacrypto)nativeLibraryProvider=javacrypto.compose(nativeLibraryProvider);}
  // IANA tz database (AOSP tzdata2022a compiled to java.time ZoneRules) for the original java.time sources; loaded when the app can reach java.time.
  let tzdata=options.tzdata??null;
  if(tzdataLoading){
    tzdata=await tzdataLoading;
    if(!tzdata?.bytes)fail('Invalid tz database provider');
  }
  // zlib + zip_util (Wasm) for the original java.util.zip classes; loaded when the app can reach them.
  let zlibBackend=options.zlibBackend??null;
  if(zlibLoading){
    zlibBackend=await zlibLoading;
    if(!zlibBackend?.module)fail('Invalid zlib provider');
  }
  // The system programs of /system/bin (toybox, mksh, toolbox: src/system-programs.js), loaded when the app's code can start a process (Runtime.exec / ProcessBuilder); their
  // download and compile started with the Skia backend (systemProgramsLoading above), so the load does not wait for them here unless they are still on their way.
  let systemPrograms=options.systemPrograms??null;
  if(!systemPrograms&&systemProgramsLoading){
    systemPrograms=await systemProgramsLoading;
    if(!systemPrograms?.modules)fail('Invalid system programs provider');
  }
  // ICU4C converters (Wasm) behind the original java.nio.charset coders (CharsetDecoderICU/EncoderICU); needed by anything that encodes/decodes through a Charset object.
  let icuConverterBackend=options.icuConverterBackend??null;
  if(icuConvLoading){
    icuConverterBackend=await icuConvLoading;
    if(!icuConverterBackend?.module)fail('Invalid ICU converter provider');
  }
  // Companion packages (options.companionPackages: APK bytes): parsed now, so a broken or duplicate one fails the load before anything runs; installed once the platform exists.
  const companions = (options.companionPackages ?? []).map(bytes => prepareCompanionPackage(bytes, { apiLevel: options.apiLevel ?? 33 }));
  // The "com microG" device option (src/microg-device.js): options.microg = { version, packages: [APK bytes of com.google.android.gms, com.android.vending] }. Its packages are
  // preinstalled companions flagged with the option, the only packages whose reported signature the option changes. Absent = off: the device has no Play services.
  let microgModule = null;
  if (options.microg) {
    microgModule = await import('./microg-device.js?v=c69b9d5d6e0e');
    const { MICROG_PACKAGES } = microgModule;
    const { version, packages } = options.microg;
    if (typeof version !== 'string' || !Array.isArray(packages) || packages.length !== MICROG_PACKAGES.length) fail(`The microG option needs its version and the ${MICROG_PACKAGES.length} packages ${MICROG_PACKAGES.join(', ')}`);
    for (const bytes of packages) {
      const companion = prepareCompanionPackage(bytes, { apiLevel: options.apiLevel ?? 33 });
      if (!MICROG_PACKAGES.includes(companion.packageName)) fail(`The microG option installs ${MICROG_PACKAGES.join(' and ')} only, not ${companion.packageName}`);
      companions.push({ ...companion, system: true, deviceOption: 'microg', buildSigner: `microg-${version}` });
    }
  }
  for (const [index, companion] of companions.entries()) {
    // the "With microG" option preinstalls microG's packages as system packages: an app with one of their package names (a Play Store APK is com.android.vending) cannot be
    // installed next to them, as Android refuses a second package of a name; the load says which option and what to do, before anything runs
    if (companion.packageName === manifest.packageName && companion.deviceOption === 'microg') throw new APKError(`INSTALL_FAILED_DUPLICATE_PACKAGE: this APK is ${manifest.packageName}, and the "With microG" device option already installs microG's own ${companion.packageName} as a system package. Android does not install two packages with one name: turn "With microG" off in Device to run this APK.`, { kind: 'microg-package-clash', packageName: manifest.packageName });
    if (companion.packageName === manifest.packageName) fail(`Companion package ${companion.packageName} has the same package name as the app (INSTALL_FAILED_DUPLICATE_PACKAGE)`);
    if (companions.findIndex(other => other.packageName === companion.packageName) !== index) fail(`Companion package ${companion.packageName} is given twice (INSTALL_FAILED_DUPLICATE_PACKAGE)`);
  }
  // PackageManagerService: an APK that needs a newer platform than the device's SDK_INT cannot be installed.
  const deviceSdk = options.apiLevel ?? 33, minSdk = Number(manifest.usesSdk?.minSdkVersion ?? 1);
  if (Number.isFinite(minSdk) && minSdk > deviceSdk) throw new APKError(`INSTALL_FAILED_OLDER_SDK: Requires newer sdk version #${minSdk} (current version is #${deviceSdk})`, { kind: 'install-failed-older-sdk', minSdkVersion: minSdk, deviceSdk });
  let glesModule = null, nativeBindings = framework?.nativeBindings;
  if (nativeBindings && (options.arm64Native === true || hasCompanion || glesModulePromise !== null || files.some(file => file.dex.someType(['Landroid/opengl/', 'Ljavax/microedition/khronos/'])))) {
    glesModule = await (glesModulePromise ?? import('./gles-native.js?v=c69b9d5d6e0e'));
    const prevProps = nativeBindings.systemProperties;
    nativeBindings = new Map([...nativeBindings, ...glesModule.createGlesNativeBindings()]);
    nativeBindings.systemProperties = prevProps;
  }
  const platformInstance = earlyPlatform !== null
    ? (earlyPlatform.resources = resources.environment, earlyPlatform)
    : new AndroidPlatform({ device: options.device, resources: resources.environment,
        applicationName: manifest.applicationName, packageName: manifest.packageName, manifest, apkBytes: apkBytesView });
  const runtime = new APKRuntime(program, { apkEntries: new Set(names), apkReader: name => archive.extractSync(name, 256 * 1024 * 1024), apkEntryRange: name => archive.entryRange(name), launcherActivity: manifest.launcherActivity, unsupportedFeatures,
    maxInstructionsPerEvent: options.maxInstructionsPerEvent, maxEventWallMs: options.maxEventWallMs,
    maxCallDepth: options.maxCallDepth,
    maxHeapObjects: options.maxHeapObjects, apiLevel: deviceSdk, engine: options.engine ?? 'js', tolerateMissingVoid: !!options.tolerateMissingVoid, tolerateMissing: options.tolerateMissing ?? (options.tolerateMissingVoid ? 'void' : 'off'),
    icuBreakBackend,sqliteBackend,tzdata,zlibBackend,icuConverterBackend,
    nativeLibraries: nativeLibraryDetails, resources: resources.environment, nativeBindings, skia,
    platform: platformInstance });
  if (glesModule) runtime.platform.disposeGles = () => glesModule.disposeGles(runtime);
  runtime.systemPrograms = systemPrograms;   // src/process-kernel.js runs them; without them (an app that cannot start a process) /system/bin still lists them
  runtime.launcherComponent = manifest.launcherComponent ?? null;   // the component the LAUNCHER filter is on: an <activity-alias> when the launcher entry is one (the launched instance's ActivityRecord component)
  // Canvas raster cache (src/skia-canvas-host.js): on by default; `rasterCache: false` switches it off for A/B comparison, `rasterCacheVerify: true` re-rasters every hit and fails on a difference.
  runtime.rasterCacheDisabled = options.rasterCache === false; runtime.rasterCacheVerify = options.rasterCacheVerify === true;
  if (options.customIdentity) {   // "Custom device identity" (src/device-identity.js; CLAUDE.md, owner decision of 2026-11-21): only names the user typed, checked by the same rules as the page
    const checked = checkCustomIdentity({ ...options.customIdentity, on: true });
    if (!checked.value) throw new APKError(`Custom device identity refused: ${[...Object.entries(checked.errors).map(([key, error]) => `${key}: ${error}`), ...checked.problems].join('; ') || 'no field typed'}`, { kind: 'device-identity' });
    runtime.customIdentity = customIdentityFor(checked.value, name => deviceProperty(runtime, name));   // read by every property lookup (deviceProperty): Build, SystemProperties, native code
  }
  runtime.strictCrash = options.strictCrash === true;   // an uncaught exception ends the app run (Android) instead of only the thread that failed
  if (loadImage) { runtime.loadImage = loadImage.status; if (companions.length) loadImage.status.companions = companions.map(c => c.packageName); }   // the summary's "Load image:" line (src/load-image.js loadImageText); the companion packages are APKs of their own, not in the image
  // microG's packages: an app whose code talks to Play services (com.google.android.gms.*) or the Play Store (com.android.vending.*) starts their processes in its run, so their
  // DEX files are expanded now in the load's helper Workers (prefetchDex; the browser Worker's inflate pool: where there is none, as in Node, expanding here would only move
  // the same work onto this thread); an app that does not gets nothing expanded ahead.
  const companionDex = [];   // awaited before the load returns: the expansion runs alongside the rest of the load, and is done before the app's first instruction
  const appReaches = prefix => program.someType([prefix]);
  const reachesGms = companions.some(c => c.deviceOption === 'microg') && appReaches('Lcom/google/android/gms/'), reachesVending = companions.some(c => c.deviceOption === 'microg') && appReaches('Lcom/android/vending/');
  for (const companion of companions) {
    if (options.inflatePool && companion.deviceOption === 'microg' && ((companion.packageName === 'com.google.android.gms' && reachesGms) || (companion.packageName === 'com.android.vending' && reachesVending))) companionDex.push(companion.prefetchDex?.(options.inflatePool));
    runtime.platform.packages.install(companion);
    if (companion.nativeLibraries.length) warnings.push(`Companion package ${companion.packageName} packages ${companion.nativeLibraries.length} native files; they are not offered to JNI (a companion's System.loadLibrary fails naming the library)`);
  }
  if (options.microg) {
    const microg = microgModule.enableMicrog(runtime, { version: options.microg.version, services: options.microg.services ?? null });   // the signer hook, the ROM-defaults file and the settings guard, the user's online services (src/microg-services.js), the entry points; before any app code runs
    const mocks = options.microg.mocks;   // optional { [entryPointId]: handler }: a mock value for a forbidden feature's entry point (src/microg-entry-points.js); the lab ships none
    if (mocks) for (const [id, handler] of Object.entries(mocks)) microg.mock(id, handler);
  }
  runtime.platform.resourceSelector = resourceConfiguration ?? null; // live device changes re-select resources through the same original ResTable_config matcher
  if (nativeLibraryProvider && needsApkHash(nativeLibraryProvider)) {
    // libraries scoped to one APK (its own generated native code) are offered only to that APK: compared by the SHA-256 of the file
    const digest = (await apkHash) ?? await globalThis.crypto.subtle.digest('SHA-256', arrayBuffer instanceof Uint8Array ? arrayBuffer : new Uint8Array(arrayBuffer));
    runtime.apkSha256 = [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
  }
  if (nativeLibraryProvider) {   // open-source androidx libraries are served by artifact version: META-INF/androidx.<group>_<artifact>.version holds just the version string (read lazily on first JNI version gate)
    let axCache;
    Object.defineProperty(runtime, 'androidxVersions', {
      configurable: true, enumerable: true,
      get() {
        if (axCache === undefined) {
          axCache = Object.create(null);
          const dec = new TextDecoder();
          for (const name of archive.entries.keys()) {
            if (!name.startsWith('META-INF/androidx.') || !name.endsWith('.version')) continue;
            const m = /^META-INF\/(androidx\.[\w.-]+?)\.version$/.exec(name); if (!m) continue;
            try { const text = dec.decode(archive.extractSync(name, 256)).trim(); if (/^[\w.+-]{1,40}$/.test(text)) axCache[m[1]] = text; } catch { /* unreadable entry: that artifact stays unidentified */ }
          }
        }
        return axCache;
      },
      set(v) { axCache = v; },
    });
    if (loadImage) void runtime.androidxVersions;
  }
  if (nativeLibraryProvider) {   // open-source libraries whose artifact carries no version are recognised by the GNU build-id of the copy the APK packages (lib/<abi>/<soname>)
    runtime.packagedBuildIds = Object.create(null);
    for (const [soname, entry] of nativeLibraryProvider.modules) {
      if (!entry.requires?.fresco?.buildIds) continue;
      for (const library of nativeLibraryDetails) {
        if (library.basename !== soname || library.abi === 'unclassified' || library.bytes > 16 * 1024 * 1024) continue;
        let buildId = null;
        try { buildId = elfBuildId(archive.extractSync(library.path, 16 * 1024 * 1024)); } catch { /* unreadable entry: that copy stays unidentified */ }
        (runtime.packagedBuildIds[soname] ??= []).push({ abi: library.abi, buildId });
      }
    }
  }
  if (nativeLibraryProvider) { // the lab's React Native libraries are built for one RN version: record the app's (from its DEX) and Hermes bytecode version (from its bundle) for the provider's gate
    runtime.reactNativeVersion = detectReactNativeVersion(runtime); runtime.hermesBytecodeVersion = await detectHermesBytecodeVersion(archive);
  }
  runtime.nativeVersionMismatch = options.nativeVersionMismatch === true;   // opt-in: serve the lab's React Native libraries to an app of another release (jni-host.js #requireVersions), reported
  if (options.arm64Native) { const { createArm64Native } = await import('./arm64/glue.js?v=c69b9d5d6e0e'); runtime.arm64 = createArm64Native(runtime, { translate: options.arm64Translate !== false }); }   // arm64Translate: the translation tier for hot code (src/arm64/translate.js), on unless false   // the app's arm64-v8a libraries run in the ARM64 interpreter (docs/ARM64-NATIVE.md); off unless asked
  runtime.record(identityTraceLine(runtime));   // the device identity, fixed for every app (src/device-identity.js); its ABIs follow the ARM64 option just set
  if (nativeLibraryProvider) {
    let provider = providerForApk(nativeLibraryProvider, runtime.apkSha256, formatVersion(runtime.reactNativeVersion));
    // React Native: with the ARM64 option on, an app that ships its own arm64-v8a React Native runs those libraries (all of them: React Native, its JS engine, fbjni, JSI, its
    // app libraries) in the ARM64 process, as a device does; the lab's wasm32 build serves the others (src/native-provider-variants.js withoutReactNativeForArm64)
    const arm64Sonames = names.filter(name => name.startsWith(ARM64_LIB_DIR) && name.endsWith('.so')).map(name => name.slice(ARM64_LIB_DIR.length));
    if (runtime.arm64 && shipsArm64ReactNative(arm64Sonames)) {
      const chosen = withoutReactNativeForArm64(provider, arm64Sonames); provider = chosen.provider; runtime.reactNativeNatives = 'arm64';
      runtime.record(`React Native: the app's own arm64 libraries (lib/arm64-v8a, run in the ARM64 process; the lab's wasm32 build is not used for this app${chosen.left.length ? `: ${chosen.left.join(' ')} come from the app` : ''})`);
    } else if (provider.get('libreactnative.so') && (runtime.reactNativeVersion || shipsArm64ReactNative(arm64Sonames))) {
      runtime.reactNativeNatives = 'wasm32';
      runtime.record(`React Native: the lab's wasm32 build ${provider.get('libreactnative.so').requires?.reactNative ?? '(release not recorded)'}${runtime.arm64 ? '' : ' (ARM64 native code off)'}`);
    }
    runtime.jni = new JniBridge(runtime, provider, runtime.platform, options.prewarmedNativeProcess ?? null);
    // The lab's wasm32 React Native build serves this app: the libraries it ships that the lab builds, and their DT_NEEDED closure, are fetched, checked (Web Crypto SHA-256)
    // and compiled now, off the interpreter's path; SoLoader's link inside the launch then takes the ready module instead of a synchronous request and a JavaScript SHA-256
    // (~0.25 s for React Native, Hermes and JSI in the browser Worker). Not awaited: a library not ready by then is read synchronously as before.
    if (runtime.reactNativeNatives === 'wasm32') {
      const wanted = new Set(names.filter(name => /^lib\/[^/]+\/[^/]+\.so$/.test(name)).map(name => name.slice(name.lastIndexOf('/') + 1)).filter(soname => provider.has(soname)));
      for (const soname of wanted) for (const dep of provider.get(soname)?.needed ?? []) if (provider.has(dep)) wanted.add(dep);
      for (const soname of wanted) provider.get(soname)?.prefetch?.()?.catch?.(() => {});
    }
  }
  if (!manifest.activities.length) manifest.activities = runtime.activities().map(type => ({ name: dottedName(type), descriptor: type, launcher: false }));
  const kotlin = program.someType(['Lkotlin/']);
  const compose = program.someType(['Landroidx/compose/', 'Lorg/jetbrains/compose/']);
  if (compose) warnings.push('Compose references detected. Actual execution still depends on the Android/Compose APIs reached by DEX; source-compiled Compose Web is separate.');
  if (kotlin) warnings.push('Kotlin bytecode is preserved. Packaged library methods execute through DEX when their instructions are supported.');
  if (nativeLibraries.length) warnings.push(`${nativeSummary.files} native files (${nativeSummary.uniqueLibraries} library names, ${nativeSummary.abiCount} ABIs) are packaged. Their presence does not block DEX; required JNI/ELF execution fails specifically when reached.`);
  if (program.someType(['Lcom/facebook/react/']) || nativeLibraryDetails.some(l => /reactnative|react_native|react_nativemodule/.test(l.basename))) embeddedFrameworks.push('React Native');
  if (nativeLibraryDetails.some(l => /hermes/i.test(l.basename))) embeddedFrameworks.push('Hermes');
  if (archive.entries.has('assets/index.android.bundle')) {
    const path = 'assets/index.android.bundle', entry = archive.entries.get(path);
    const bundle = { path, bytes: entry.size, format: 'unknown', headerOnly: true, executed: false };
    try {
      const header = await archive.extractPrefix(path, 16);
      if (header.length >= 12 && new DataView(header.buffer, header.byteOffset, header.byteLength).getBigUint64(0, true) === 0x1f1903c103bc1fc6n) {
        bundle.format = 'Hermes bytecode'; bundle.bytecodeVersion = new DataView(header.buffer, header.byteOffset, header.byteLength).getUint32(8, true);
        if (!embeddedFrameworks.includes('Hermes')) embeddedFrameworks.push('Hermes');
        if (!embeddedFrameworks.includes('React Native')) embeddedFrameworks.push('React Native');
      }
    } catch (error) { bundle.inspectionError = error.message; }
    bundles.push(bundle);
  }
  const inventory = { ...manifest, classes: program.classes.size,
    framework: framework ? { ...framework.metadata, ...program.frameworkSummary } : { enabled: false, classes: 0, dexFiles: [], policy: 'no-boot-layer' },
    frameworkResources: frameworkResources ? { ...frameworkResources.metadata, enabled: true, entries: frameworkResources.table.entries?.size ?? null, packages: frameworkResources.table.packages } : { enabled: false, entries: 0 },
    resourceConfiguration: resourceConfiguration ? {...resourceConfiguration.metadata,enabled:true,stats:resourceConfiguration.stats?.()??null} : {enabled:false},
    skia:skia?{...skia.metadata,enabled:true}:{enabled:false,reason:needsSkia?'provider-not-supplied':'no-APK-graphics-references'},
    methods: program.methodCount, strings: program.stringCount, inspectionComplete: true,
    dexFiles, dexSummaries, totalDexBytes, nativeLibraries, nativeLibraryDetails, nativeByABI, nativeSummary,
    resourceSummary: resources.summary,
    splits: (archive.splits ?? []).map(split => ({ name: split.name, entries: split.entries.length })),   // the split APKs installed with the base (installSplits), as PackageInfo.splitNames lists them
    kotlin, compose, embeddedFrameworks, bundles,
    unsupportedFeatures, warnings, nativeInspection: { requested: false, inspected: 0, skipped: nativeLibraries.length, bytes: 0 },
    microg: options.microg ? { version: options.microg.version, packages: companions.filter(c => c.deviceOption === 'microg').map(c => c.packageName) } : null,
    companionPackages: companions.map(c => ({ packageName: c.packageName, deviceOption: c.deviceOption ?? null, versionName: c.manifest.manifestAttrs?.versionName ?? null, versionCode: c.manifest.manifestAttrs?.versionCode ?? null, dexFiles: c.dexFiles, dexBytes: c.dexBytes, services: c.manifest.services.length, providers: c.manifest.providers.length, nativeFiles: c.nativeLibraries.length, resources: c.hasResources })) };

  // Every class name and the classes the code names that the APK does not define (the platform's and the JDK's): computed when asked, not at the load. A large app has hundreds of
  // thousands of classes and millions of method ids, and nothing on the launch path reads them; non-enumerable, so they do not travel with the inventory the Worker sends the page.
  lazyField(inventory, 'classNames', () => [...program.classes.keys()].map(dottedName));
  lazyField(inventory, 'dependencies', () => {
    const owners = new Set(); for (const { dex } of program.files) for (let i = 0; i < dex.methods.length; i++) { const owner = dex.methodOwner(i); if (!program.classes.has(owner)) owners.add(owner); }
    return [...owners].map(dottedName);
  });

  /** Lazy ELF metadata inspection. Accept exact archive paths; never resolves or calls JNI. */
  const inspectNativeLibraries = async (paths = nativeLibraries, limits = {}) => {
    const requested = typeof paths === 'string' ? [paths] : paths;
    if (!Array.isArray(requested) || requested.some(p => typeof p !== 'string' || !nativeLibraries.includes(p))) fail('Native inspection requires existing .so archive paths');
    const selected = [...new Set(requested)];
    const limit = (name, fallback, maximum) => {
      const value = limits[name] ?? fallback;
      if (!Number.isSafeInteger(value) || value < 0) fail('Native inspection limits must be nonnegative safe integers');
      return Math.min(value, maximum);
    };
    const maxFiles = limit('maxFiles', 32, 128);
    const maxBytes = limit('maxBytes', 32 * 1024 * 1024, 64 * 1024 * 1024);
    const maxTotalBytes = limit('maxTotalBytes', 64 * 1024 * 1024, 128 * 1024 * 1024);
    let count = 0, total = 0;
    for (const library of nativeLibraryDetails.filter(l => selected.includes(l.path))) {
      if (count >= maxFiles || library.bytes > maxBytes || total + library.bytes > maxTotalBytes) {
        library.elfInspection = 'skipped-limit'; continue;
      }
      await report('native', count, Math.min(selected.length, maxFiles), library.path, `Inspecting ELF metadata: ${library.path}`);
      count++; total += library.bytes;
      try { const { inspectELF } = await import('./native-inspector.js?v=c69b9d5d6e0e'); library.elf = inspectELF(await archive.extract(library.path, maxBytes), { ...limits, maxBytes }); library.elfInspection = 'complete'; }
      catch (error) { library.elfInspection = 'error'; library.elfError = error.message; }
      await yieldControl();
    }
    inventory.nativeInspection = { requested: true, inspected: count, skipped: selected.length - count, bytes: total };
    await report('native', count, Math.min(selected.length, maxFiles), undefined, 'ELF metadata inspection finished');
    return nativeLibraryDetails.filter(l => selected.includes(l.path));
  };
  if (options.inspectNative) await inspectNativeLibraries(options.inspectNative === true ? nativeLibraries : options.inspectNative, options.nativeInspectionLimits);
  await Promise.all(companionDex);   // microG's DEX files expanded off the VM thread (prefetchDex above)
  await report('complete', dexFiles.length, dexFiles.length, undefined, `Loaded ${dexFiles.length} DEX files and ${program.classes.size} classes`);
  runtime.apkSigningCertificates = getSigningCertificates;
  runtime.apkFileSource = () => ({ bytes: archive.reader.bytes, archive });   // the loaded base APK: PackageManager.requestChecksums
  runtime.apkEntrySize = name => archive.entries.get(name)?.size ?? null;   // an entry's expanded length (central directory): files mounted before they are read (src/arm64/glue.js)
  runtime.helperPool = options.inflatePool ?? null;   // its whole-file digests run in a helper Worker (src/apk-checksums-host.js)
  return { runtime, inventory, inspectNativeLibraries, archive, loadImage };
}
