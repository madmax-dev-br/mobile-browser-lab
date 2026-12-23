// The virtual device's identity: ONE place for every value the lab's libSystem reports about the device and its OS (DEVICE-IDENTITY.md lists them).
// The OS is iOS 27.2 (the owner's decision of 2026-11-27, root CLAUDE.md "One device identity"): the release of the SDK the libraries are built against
// (iPhoneOS27.2.sdk, whose SystemVersion.plist says ProductVersion 27.2), of the simulator reference and of the version constants Foundation exports.
// An embedder may override fields (launch option `device`), never per app.
export const DEFAULT_DEVICE = Object.freeze({
  platform: 2,                     // PLATFORM_IOS (dyld_get_active_platform, LC_BUILD_VERSION numbering)
  osVersion: '27.2.0',             // _availability_version_check, os_system_version_get_current_version, sysctl kern.osproductversion ("27.2"), SystemVersion.plist, NSProcessInfo
  osBuild: '24B0LAB',              // sysctl kern.osversion, SystemVersion.plist ProductBuildVersion: Apple's form (24 = the iOS 27 train, B = its .2 release, as the SDK's
                                   // 24B8118) with the lab's own tag in place of a build number, so it can never be taken for an Apple build
  kernelRelease: '27.2.0',         // sysctl kern.osrelease, uname: the Darwin release of the 27.2 OS releases (DEVICE-IDENTITY.md: as macOS 27.2 reports it)
  kernelVersion: 'Darwin Kernel Version 27.2.0 (iOS Browser Lab virtual device)',   // sysctl kern.version, uname -v: the lab's own, not an Apple kernel's
  machine: 'iPhone',               // sysctl hw.machine / hw.model: generic, no real model identifier
  hostname: 'localhost',
  cpuCount: 4, memoryBytes: 4n * 1024n * 1024n * 1024n, pageSize: 0x4000,   // sysctl hw.ncpu / hw.*cpu*, sysconf(_SC_NPROCESSORS_*), the dispatch worker pool, os_workgroup_max_parallel_threads; hw.memsize, sysconf(_SC_PHYS_PAGES); hw.pagesize, getpagesize, sysconf(_SC_PAGESIZE)
  memoryUsableBytes: 4n * 1024n ** 3n - 256n * 1024n ** 2n,   // sysctl hw.memsize_usable, and its low 32 bits hw.physmem (NSRealMemoryAvailable): what the kernel keeps after its own reserve. PROPOSAL: a generic 256 MiB reserve for the 4 GiB device; NOT MEASURED
  appMemoryLimitBytes: 3n * 1024n ** 3n,   // os_proc_available_memory: what an app may map before iOS ends it (its per-app memory limit). PROPOSAL: a generic 3 GiB for the 4 GiB device; NOT MEASURED
  // the audio hardware as AVAudioSession reports it (the sysframeworks front): PROPOSAL, NOT YET MEASURED on the iOS reference; the owner decides
  audio: Object.freeze({
    sampleRate: 48000, preferredSampleRate: 0, ioBufferDuration: 1024 / 48000,   // seconds (0.021333)
    outputLatency: 0, inputLatency: 0, outputNumberOfChannels: 2, inputNumberOfChannels: 0, outputVolume: 0.5, inputAvailable: false,
    currentRoute: Object.freeze({ outputs: Object.freeze([Object.freeze({ portType: 'AVAudioSessionPortBuiltInSpeaker', portName: 'Speaker', channels: 2 })]), inputs: Object.freeze([]) }),
  }),
  // the network interfaces' names (getifaddrs, if_nametoindex, nw_path interfaces) and the one CFNetworkCopySystemProxySettings scopes its settings under
  // (__SCOPED__): PROPOSAL, en0 for Wi-Fi as on an iPhone, pdp_ip0 for cellular; NOT YET MEASURED on the iOS reference
  network: Object.freeze({ wifiInterface: 'en0', cellularInterface: 'pdp_ip0', proxyScopedInterface: 'en0' }),
  cpuFrequencyHz: 2400000000n,     // sysctl hw.cpufrequency: PROPOSAL (a generic value; current iPhones do not publish one)
  timebaseHz: 24000000,            // mach_timebase_info (125/3: 24 MHz ticks), sysctl hw.tbfrequency, CNTFRQ_EL0 and CNTVCT_EL0: the 24 MHz system counter of A14-and-later Apple chips
  hostUUID: '4C414230-0000-4000-8000-000000000001',   // gethostuuid (the foundation front's fixed lab value)
  uid: 501, gid: 501,              // getuid / geteuid / getgid / getegid, proc_pidinfo, the pw_uid / pw_gid of the user below
  // the user an app process runs as on iOS (PROPOSAL): getpwuid(getuid()) / getpwnam, getlogin / getlogin_r, and Foundation's NSUserName, NSFullUserName,
  // ProcessInfo.userName and fullUserName, which read them. iOS's /etc/passwd entry for apps is `mobile:*:501:501:Mobile User:/var/mobile:/bin/sh`
  // (the account every App Store app runs under, as Apple's sandboxing documentation and public analyses of the iOS file system describe it)
  user: Object.freeze({ name: 'mobile', fullName: 'Mobile User', home: '/var/mobile', shell: '/bin/sh', group: 'mobile' }),
  // NSProcessInfo.operatingSystem and operatingSystemName (PROPOSAL): Apple's Foundation answers NSMACHOperatingSystem (5) and its name on every Darwin
  // platform (NSProcessInfo.h; the API is deprecated, so Foundation has no other value to give)
  operatingSystem: 5, operatingSystemName: 'NSMACHOperatingSystem',
  // the Apple account state of the device (decided by the owner on 2026-11-30, DEVICE-IDENTITY.md): no Apple account is signed in, so there is no iCloud
  // (key-value store, ubiquity container, CloudKit account status) and Password AutoFill / iCloud Keychain is off. The libraries read it with
  // lab_device_value("account.appleAccount" / "account.passwordAutoFill"): Security's SecAddSharedWebCredential / SecRequestSharedWebCredential,
  // Foundation's NSUbiquitousKeyValueStore and ubiquity identity, ...
  account: Object.freeze({ appleAccount: 'none', passwordAutoFill: false }),
  diskBytes: 64n * 1024n ** 3n, diskFreeBytes: 32n * 1024n ** 3n, diskBlockSize: 4096,   // statfs / fstatfs of the data volume (a generic 64 GiB device, half free)
  timeZone: 'UTC',                 // the C library's zone; there is no /etc/localtime
  // the OS's logging configuration for the subsystems of the libraries the lab runs (os_log_type_enabled, os_signpost_enabled, and whether a message is
  // recorded at all), as the 27.2 release ships it: measured on macOS 27.2 (/System/Library/Preferences/Logging/Subsystems/<subsystem>.plist, Level
  // Enable off and Signpost-Enabled false; os_log_type_enabled answers 0 for every level there). Every other subsystem has the defaults: debug off.
  logging: Object.freeze({
    'com.apple.swift': { levels: false, signposts: false },
    'com.apple.swift.concurrency': { levels: false, signposts: false, categories: { PotentialPriorityInversion: { signposts: true } } },
  }),
});
export const packVersion = s => { const [a = 0, b = 0, c = 0] = String(s).split('.').map(Number); return (a << 16) | (b << 8) | c; };
/** /System/Library/CoreServices/SystemVersion.plist of the device: the keys an app reads (ProductName, ProductVersion, ProductBuildVersion), from the identity above. */
export function systemVersionPlist(d) {
  const v = String(d.osVersion).replace(/\.0$/, '');
  return new TextEncoder().encode(`<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict>\n\t<key>ProductBuildVersion</key>\n\t<string>${d.osBuild}</string>\n\t<key>ProductName</key>\n\t<string>iPhone OS</string>\n\t<key>ProductVersion</key>\n\t<string>${v}</string>\n</dict>\n</plist>\n`);
}
export const SYSTEM_VERSION_PLIST = '/System/Library/CoreServices/SystemVersion.plist';
/** A system framework's Info.plist on the device: the bundle keys (identifier, executable, package type: libsystem/framework-bundles.js, measured) and the
 *  version keys from the identity above. PROPOSAL (DEVICE-IDENTITY.md): CFBundleShortVersionString is the OS version (27.2) and CFBundleVersion the OS
 *  build, the same for every framework; Apple's frameworks carry their own project versions, which are NOT MEASURED here. */
export function frameworkInfoPlist(d, name, b) {
  const v = String(d.osVersion ?? '').replace(/\.0$/, ''), esc = x => String(x).replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const keys = [['CFBundleDevelopmentRegion', 'en'], ['CFBundleExecutable', b.executable], ['CFBundleIdentifier', b.identifier], ['CFBundleInfoDictionaryVersion', '6.0'],
    ['CFBundleName', name], ['CFBundlePackageType', b.packageType], ['CFBundleShortVersionString', v], ['CFBundleVersion', d.osBuild ?? ''], ['MinimumOSVersion', v]];
  return new TextEncoder().encode(`<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict>\n${keys.map(([k, x]) => `\t<key>${k}</key>\n\t<string>${esc(x)}</string>\n`).join('')}\t<key>CFBundleSupportedPlatforms</key>\n\t<array>\n\t\t<string>iPhoneOS</string>\n\t</array>\n</dict>\n</plist>\n`);
}
