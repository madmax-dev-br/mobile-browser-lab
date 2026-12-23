// libSystem families the lab does not provide by design, each with the reason an app's call stops with (by name, in strict mode) or is named with (the
// neutral zero of tolerant mode), instead of a bare "unresolved symbol": the decision per family of the libraries LIBSYSTEM-COVERAGE.md lists as missing.
// Each family matches the symbol names (with their leading underscore) of one SDK library; tools/libsystem-coverage.mjs reports the missing symbols of those
// libraries that no family covers. A family's functions are never answered with anything but what its reason says.
export const UNAVAILABLE = [
  { id: 'xpc', library: 'libxpc.dylib', match: /^_+(xpc_|XPC_|launch_|launchd_|vproc_|vprocmgr_|bootstrap_|spawn_via_launchd|reboot\d|os_transaction|xpc|libxpc_|amfi_|create_and_switch_to_per_session_launchd|mpm_|load_launchd_jobs|place_hold_on_real_loginwindow|os_system_version_sim_)/,
    reason: 'XPC and launchd connect an app to other processes (its XPC services, system daemons, launchd); the lab runs one process and has no launchd or service to connect to' },
  { id: 'trace (private)', library: 'libsystem_trace.dylib', match: /^_+(os_trace|os_log_(?!create$|type_enabled$|impl$|is_enabled$|is_debug_enabled$)|os_metric|os_signpost_(set_introspection|emit_impl|emit_unreliably|pack_)|os_activity_(stream|diagnostic|for_|iterate|messages)|os_state_request|libtrace_|RTLog|RTBin|amfi_|os_set_logging)/,
    reason: 'a private interface of the unified logging system (log streaming, metrics, packs, hooks, the trace mode); apps use os_log, os_signpost and os_activity, which the lab provides' },
  { id: 'network configuration', library: 'libsystem_configuration.dylib', match: /^_+(nwi_|config_agent|dns_configuration|libSC_info|is_config)/,
    reason: 'the device\'s private network configuration interfaces (DNS configuration, network interface state, configuration agents); apps use SCNetworkReachability, NWPathMonitor and getaddrinfo, which the lab provides' },
  { id: 'network extension', library: 'libsystem_networkextension.dylib', match: /^_+(ne_|nelog|nehelper|necp_|g_ne|NEHelper|NEVirtualInterface|NE[A-Z])/,
    reason: 'Network Extension\'s private interfaces (VPN and filter sessions, trackers, NECP policies) are system services the lab does not run' },
  { id: 'dns-sd', library: 'libsystem_dnssd.dylib', match: /^_+(DNSService|TXTRecord|PeerConnection)/,
    reason: 'DNS Service Discovery (Bonjour: browsing, resolving and registering services on the local network) talks to the mDNSResponder daemon over multicast DNS, which a web page can neither run nor reach; host name resolution (getaddrinfo) and URL loading do not need it and are provided' },
  { id: 'container manager', library: 'libsystem_containermanager.dylib', match: /^_+(container_|CONTAINER_|CM[A-Z]+SEAM|gCM)/,
    reason: 'the container manager is a system daemon\'s interface; the lab gives the app its fixed sandbox container (NSHomeDirectory, NSFileManager\'s directories, app group containers stop by name)' },
  { id: 'corecrypto', library: 'libcorecrypto.dylib', match: /^_+(cc[a-z0-9_]|CC[A-Z]+_FAULT_CANARY|CCRSA_PKCS1_FAULT_CANARY|CCRSA_PSS_FAULT_CANARY|CCSS_PRIME_|csss_|fipspost_|map_to_curve_sswu)/   /* not CC[A-Z]: CommonCrypto's names */,
    reason: 'corecrypto is Apple\'s private cryptography library; apps use CommonCrypto, Security and CryptoKit, which the lab provides from open sources' },
];
/** The family of a libSystem symbol the lab does not provide, or null. */
export function unavailableFamily(symbol) { for (const f of UNAVAILABLE) if (f.match.test(symbol)) return f; return null; }
// every other SDK libSystem symbol the lab does not bind (libsystem/missing-index.js, generated): named as what it is, so that no call into libSystem
// ends as a bare unresolved symbol
import { MISSING } from './missing-index.js';
let byName = null;
const index = () => {
  if (byName) return byName; byName = new Map();
  for (const [library, e] of Object.entries(MISSING)) {
    for (const [sym, header] of Object.entries(e.public)) byName.set(sym, { id: 'not implemented yet', library, reason: `a public API of ${library}, declared in <${header}>, that the lab does not implement yet (LIBSYSTEM-COVERAGE.md lists every one)` });
    for (const sym of e.private.split(' ').filter(Boolean)) byName.set(sym, { id: 'private interface', library, reason: `a private interface of ${library} (no header of the SDK declares it), which the lab does not provide` });
  }
  return byName;
};
/** What a libSystem symbol the lab does not bind is: a family unavailable by design, a public API not implemented yet, a private interface; null when the SDK does not export it. */
export function missingLibSystemSymbol(symbol) { return unavailableFamily(symbol) ?? index().get(symbol) ?? null; }
