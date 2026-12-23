import { createHostRegistry, doubleBits, bitsDouble } from './host-contract.js?v=c69b9d5d6e0e';
import { APKError } from './apk-error.js?v=c69b9d5d6e0e';
import { Blocked } from './scheduler.js?v=c69b9d5d6e0e';
import { networkOf } from './network-native.js?v=c69b9d5d6e0e';
import { installTlsSockets, TRUST_KEY, KEYS_KEY } from './tls-socket-host.js?v=c69b9d5d6e0e';
import { platformTrust, keyStoreManager } from './platform-trust.js?v=c69b9d5d6e0e';

// java.net.IDN and the javax.net.ssl surface (TrustManagerFactory, KeyManagerFactory, SSLContext) for libraries that probe the platform at launch (OkHttp's Platform.get(),
// host name normalisation). java.security.Security / Provider / KeyStore and the providers (Conscrypt, the Android Keystore) are the original libcore and Conscrypt
// classes in the framework DEX (framework-aosp/jca-sources.txt), not modelled here. Contracts: java.net.IDN (ToASCII/ToUnicode of RFC 3490).
const OBJECT = 'Ljava/lang/Object;', STRING = 'Ljava/lang/String;', IDN = 'Ljava/net/IDN;';

// RFC 3492 Punycode (bootstring) encoder/decoder.
const BASE = 36, TMIN = 1, TMAX = 26, SKEW = 38, DAMP = 700, INITIAL_BIAS = 72, INITIAL_N = 128;
const adapt = (delta, points, first) => { delta = first ? Math.floor(delta / DAMP) : delta >> 1; delta += Math.floor(delta / points); let k = 0; for (; delta > ((BASE - TMIN) * TMAX) >> 1; k += BASE) delta = Math.floor(delta / (BASE - TMIN)); return k + Math.floor((BASE - TMIN + 1) * delta / (delta + SKEW)); };
const digit = d => String.fromCharCode(d + (d < 26 ? 97 : 22));
export function punycodeEncode(input) {
  const cps = Array.from(input, c => c.codePointAt(0)); let out = cps.filter(c => c < 128).map(c => String.fromCharCode(c)).join(''), h = out.length; const b = h; if (b) out += '-';
  let n = INITIAL_N, delta = 0, bias = INITIAL_BIAS;
  while (h < cps.length) {
    const m = Math.min(...cps.filter(c => c >= n)); delta += (m - n) * (h + 1); n = m;
    for (const c of cps) {
      if (c < n) delta++;
      if (c === n) { let q = delta; for (let k = BASE; ; k += BASE) { const t = k <= bias ? TMIN : k >= bias + TMAX ? TMAX : k - bias; if (q < t) break; out += digit(t + (q - t) % (BASE - t)); q = Math.floor((q - t) / (BASE - t)); } out += digit(q); bias = adapt(delta, h + 1, h === b); delta = 0; h++; }
    }
    delta++; n++;
  }
  return out;
}
export function punycodeDecode(input) {
  const basic = input.lastIndexOf('-'), out = basic > 0 ? Array.from(input.slice(0, basic), c => c.codePointAt(0)) : []; let n = INITIAL_N, i = 0, bias = INITIAL_BIAS;
  for (let at = basic > 0 ? basic + 1 : 0; at < input.length;) {
    const old = i; let w = 1;
    for (let k = BASE; ; k += BASE) {
      const c = input.charCodeAt(at++), d = c - 48 < 10 ? c - 22 : c - 65 < 26 ? c - 65 : c - 97 < 26 ? c - 97 : BASE; if (d >= BASE) throw new Error('bad punycode');
      i += d * w; const t = k <= bias ? TMIN : k >= bias + TMAX ? TMAX : k - bias; if (d < t) break; w *= BASE - t;
    }
    bias = adapt(i - old, out.length + 1, old === 0); n += Math.floor(i / (out.length + 1)); i %= out.length + 1; out.splice(i++, 0, n);
  }
  return String.fromCodePoint(...out);
}
const DOTS = /[.。．｡]/;
const isAscii = s => /^[\x00-\x7f]*$/.test(s);
// Nameprep (RFC 3491) is NFKC plus case folding; labels that are already ASCII skip it (RFC 3490 step 2), as ICU does.
const nameprep = s => s.normalize('NFKC').toLowerCase();
export function toASCII(host, { allowUnassigned = false, useSTD3 = false } = {}) {
  const parts = host.split(DOTS), ends = /[。．｡]$/.test(host);
  const labels = parts.map((label, index) => {
    if (!isAscii(label)) label = nameprep(label);
    if (!isAscii(label)) label = 'xn--' + punycodeEncode(label);
    if (label.length > 63) throw Object.assign(new Error('The label in the input is too long'), { idn: true });
    if (useSTD3 && /[^A-Za-z0-9-]/.test(label) ) throw Object.assign(new Error('Contains non-LDH ASCII characters'), { idn: true });
    return label;
  });
  return labels.join('.');
}
export function toUnicode(host) {
  return host.split(DOTS).map(label => /^xn--/i.test(label) ? (() => { try { return punycodeDecode(label.slice(4)); } catch { return label; } })() : label).join('.');
}

export function createSecurityHost(platform) {
  const registry = createHostRegistry(), { def, type } = registry;
  type(IDN);
  const idn = (name, fn) => { for (const sig of [`(${STRING}I)${STRING}`, `(${STRING})${STRING}`]) def(IDN, name, sig, (r, _m, [input, flags = 0]) => {
    if (input === null) r.throwJava('Ljava/lang/NullPointerException;', null);
    try { return fn(r.stringCharacters(input), flags); } catch (e) { if (e.idn) r.throwJava('Ljava/lang/IllegalArgumentException;', e.message); throw e; } }, { static: true }); };
  idn('toASCII', (s, flags) => toASCII(s, { allowUnassigned: !!(flags & 1), useSTD3: !!(flags & 2) }));
  idn('toUnicode', s => toUnicode(s));

  // ---- TLS surface: javax.net.ssl / java.security.KeyStore / Conscrypt (com.android.org.conscrypt) as an Android 9+ app sees them ------------------------
  // OkHttp's Platform.get() reflects on Conscrypt's OpenSSLSocketImpl and builds a TrustManagerFactory/SSLContext when the client is created. The default TrustManager is the
  // platform's (src/platform-trust.js: Conscrypt's TrustManagerImpl over the AOSP CA set, per the network security config); it also accepts the lab transport CA's chains
  // (src/transport-ca.js), the ones an SSLSocket over a virtual HTTP socket presents (the Java SSLSocket's TLS is the browser's fetch: src/tls-socket-host.js explains the model).
  // A native TLS stack in an app's .so does its own TLS over the raw TCP tunnel and verifies the server's real chain through these classes (Chromium's X509Util, for one).
  const TM = 'Ljavax/net/ssl/TrustManager;', KM = 'Ljavax/net/ssl/KeyManager;', X509TM = 'Ljavax/net/ssl/X509TrustManager;', TMF = 'Ljavax/net/ssl/TrustManagerFactory;', KMF = 'Ljavax/net/ssl/KeyManagerFactory;';
  const SSL_CONTEXT = 'Ljavax/net/ssl/SSLContext;', SSL_SOCKET_FACTORY = 'Ljavax/net/ssl/SSLSocketFactory;', SSL_SOCKET = 'Ljavax/net/ssl/SSLSocket;', KEYSTORE = 'Ljava/security/KeyStore;', SECURE_RANDOM = 'Ljava/security/SecureRandom;';
  const X509 = 'Ljava/security/cert/X509Certificate;', CERT = 'Ljava/security/cert/Certificate;', LIST = 'Ljava/util/List;', INPUT_STREAM = 'Ljava/io/InputStream;', CHARS = '[C', BYTES = '[B';
  const LAB = 'Ldev/apkweb/net/', TMI = LAB + 'LabTrustManager;', OSFI = LAB + 'LabSslSocketFactory;', EXT = 'Landroid/net/http/X509TrustManagerExtensions;';
  type(TM); type(KM); type(X509TM, OBJECT, [TM]); registry.interfaces.set(TM, []); registry.interfaces.set(KM, []); registry.interfaces.set(X509TM, [TM]);
  // javax.net.ssl.X509KeyManager (interface, extends KeyManager) and X509ExtendedKeyManager (libcore: abstract class implementing it; its two engine methods answer null by default):
  // Conscrypt's KeyManagerImpl extends the latter, and apps implement either for their mTLS identity.
  const X509KM = 'Ljavax/net/ssl/X509KeyManager;', X509EKM = 'Ljavax/net/ssl/X509ExtendedKeyManager;';
  type(X509KM, OBJECT, [KM]); registry.interfaces.set(X509KM, [KM]);
  type(X509EKM, OBJECT, [X509KM], { allocatable: true }); def(X509EKM, '<init>', '()V', () => {});
  for (const name of ['chooseEngineClientAlias', 'chooseEngineServerAlias']) def(X509EKM, name, name === 'chooseEngineClientAlias' ? `([${STRING}[Ljava/security/Principal;Ljavax/net/ssl/SSLEngine;)${STRING}` : `(${STRING}[Ljava/security/Principal;Ljavax/net/ssl/SSLEngine;)${STRING}`, () => null);
  type(TMI, OBJECT, [X509TM], { allocatable: true }); type(TMF, OBJECT, [], { allocatable: true }); type(KMF, OBJECT, [], { allocatable: true });
  type(SSL_CONTEXT, OBJECT, [], { allocatable: true }); type(OSFI, SSL_SOCKET_FACTORY, [], { allocatable: true }); type(EXT, OBJECT, [], { allocatable: true });
  const array = (r, element, items) => { const a = r.newArray(`[${element}`, items.length); r.array(a).elements = items; return a; };
  const algorithm = (r, name, accepted, what) => { if (name === null) r.throwJava('Ljava/lang/NullPointerException;', 'algorithm == null'); const wanted = r.stringCharacters(name); if (!accepted.some(a => a.toLowerCase() === wanted.toLowerCase())) r.throwJava('Ljava/security/NoSuchAlgorithmException;', `${wanted} ${what} not available`); return wanted; };

  // The default X509TrustManager (src/platform-trust.js): the network security config's RootTrustManager over Conscrypt's original TrustManagerImpl and the AndroidCAStore
  // (the AOSP system CA set in /system/etc/security/cacerts), or over the KeyStore given to TrustManagerFactory.init. A chain made by the lab transport CA (an SSLSocket over a
  // virtual HTTP socket, whose real TLS the browser did) is accepted for servers as before; every other chain -- a native TLS stack's real one -- is the original's decision.
  const IMPL_KEY = TMI + '->impl:Lcom/android/org/conscrypt/TrustManagerImpl;', EXT_KEY = EXT + '->mTrustManager:Ljavax/net/ssl/X509TrustManager;';
  const trustOf = (r, self) => platformTrust(r, r.object(self).fields.get(IMPL_KEY) ?? null);
  const nonEmpty = (r, chain) => { if (chain === null || chain === 0 || r.array(chain).elements.length === 0) r.throwJava('Ljava/lang/IllegalArgumentException;', 'null or zero-length certificate chain'); };
  const authTypeOf = (r, authType) => { if (authType === null || authType === 0 || r.stringCharacters(authType).length === 0) r.throwJava('Ljava/lang/IllegalArgumentException;', 'null or zero-length authentication type'); return authType; };
  const asList = (r, chain) => r.dispatch({ owner: 'Ljava/util/Arrays;', name: 'asList', parameters: ['[Ljava/lang/Object;'], result: LIST, signature: `([Ljava/lang/Object;)${LIST}` }, r.argumentWords(['[Ljava/lang/Object;'], [chain], {}), 'static');
  const serverTrusted = (r, self, chain, authType, host) => {
    nonEmpty(r, chain); authTypeOf(r, authType);
    if (sockets.isLabChain(r, chain)) return asList(r, chain);
    return trustOf(r, self).server(chain, authType, host);
  };
  def(TMI, 'getAcceptedIssuers', `()[${X509}`, (r, _m, [self]) => {
    const ca = sockets.authorityCertificate(r); if (ca instanceof Blocked) return ca;
    return array(r, X509, [...(ca === null ? [] : [ca]), ...trustOf(r, self).acceptedIssuers()]);
  });
  def(TMI, 'checkServerTrusted', `([${X509}${STRING})V`, (r, _m, [self, chain, authType]) => {
    nonEmpty(r, chain); authTypeOf(r, authType);
    if (sockets.isLabChain(r, chain)) return;
    trustOf(r, self).serverWithoutHost(chain, authType);
  });
  def(TMI, 'checkClientTrusted', `([${X509}${STRING})V`, (r, _m, [self, chain, authType]) => { nonEmpty(r, chain); authTypeOf(r, authType); trustOf(r, self).client(chain, authType); });
  def(TMI, 'checkServerTrusted', `([${X509}${STRING}${STRING})${LIST}`, (r, _m, [self, chain, authType, host]) => serverTrusted(r, self, chain, authType, host));
  def(TMI, 'isUserAddedCertificate', `(${X509})Z`, (r, _m, [self, cert]) => trustOf(r, self).isUserAdded(cert) ? 1 : 0);
  // X509TrustManagerExtensions wraps the platform's trust manager; for any other TrustManager Android reflects on checkServerTrusted(chain, authType, host) and, finding none, throws -- clients (OkHttp) then build their own chain cleaner
  def(EXT, '<init>', `(${X509TM})V`, (r, _m, [self, manager]) => {
    if (manager === null) r.throwJava('Ljava/lang/NullPointerException;', null);
    if (!r.isSubtype(r.object(manager).type, TMI)) r.throwJava('Ljava/lang/IllegalArgumentException;', 'Required method checkServerTrusted(X509Certificate[], String, String) missing');
    r.storeField(r.object(self).fields, EXT_KEY, manager);
  });
  const wrapped = (r, self) => r.object(self).fields.get(EXT_KEY);
  def(EXT, 'checkServerTrusted', `([${X509}${STRING}${STRING})${LIST}`, (r, _m, [self, chain, authType, host]) => serverTrusted(r, wrapped(r, self), chain, authType, host));
  def(EXT, 'isUserAddedCertificate', `(${X509})Z`, (r, _m, [self, cert]) => trustOf(r, wrapped(r, self)).isUserAdded(cert) ? 1 : 0);
  def(EXT, 'isSameTrustConfiguration', `(${STRING}${STRING})Z`, (r, _m, [self, a, b]) => trustOf(r, wrapped(r, self)).sameConfiguration(a === null ? null : r.stringCharacters(a), b === null ? null : r.stringCharacters(b)) ? 1 : 0);

  // Conscrypt socket classes: only the reflective surface OkHttp inspects at start-up; sockets cannot be created (see the header comment).
  // Conscrypt's OpenSSLSocketFactoryImpl: createSocket returns an SSLSocket over a virtual HTTP socket (src/tls-socket-host.js) -- the browser's fetch does the TLS.
  // Conscrypt (android-13): the cipher suites a client socket enables by default, and the extra legacy ones it can be asked to enable.
  const DEFAULT_SUITES = ['TLS_AES_128_GCM_SHA256', 'TLS_AES_256_GCM_SHA384', 'TLS_CHACHA20_POLY1305_SHA256', 'TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256', 'TLS_ECDHE_ECDSA_WITH_AES_256_GCM_SHA384', 'TLS_ECDHE_ECDSA_WITH_CHACHA20_POLY1305_SHA256',
    'TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256', 'TLS_ECDHE_RSA_WITH_AES_256_GCM_SHA384', 'TLS_ECDHE_RSA_WITH_CHACHA20_POLY1305_SHA256', 'TLS_ECDHE_RSA_WITH_AES_128_CBC_SHA', 'TLS_ECDHE_RSA_WITH_AES_256_CBC_SHA',
    'TLS_RSA_WITH_AES_128_GCM_SHA256', 'TLS_RSA_WITH_AES_256_GCM_SHA384', 'TLS_RSA_WITH_AES_128_CBC_SHA', 'TLS_RSA_WITH_AES_256_CBC_SHA'];
  const SUPPORTED_SUITES = [...DEFAULT_SUITES, 'TLS_ECDHE_ECDSA_WITH_AES_128_CBC_SHA', 'TLS_ECDHE_ECDSA_WITH_AES_256_CBC_SHA', 'TLS_RSA_WITH_3DES_EDE_CBC_SHA', 'TLS_EMPTY_RENEGOTIATION_INFO_SCSV'];
  const DEFAULT_PROTOCOLS = ['TLSv1.3', 'TLSv1.2'], SUPPORTED_PROTOCOLS = ['TLSv1', 'TLSv1.1', 'TLSv1.2', 'TLSv1.3'];
  const sockets = installTlsSockets({ def, type, registry }, { defaults: { DEFAULT_SUITES, SUPPORTED_SUITES, DEFAULT_PROTOCOLS, SUPPORTED_PROTOCOLS }, array });
  const SOCKET = 'Ljava/net/Socket;', INET = 'Ljava/net/InetAddress;';
  const nameOf = (r, address) => { const literal = r.stringCharacters(r.dispatch({ owner: INET, name: 'getHostAddress', parameters: [], result: STRING, signature: `()${STRING}` }, [address], 'virtual')); return networkOf(r).resolvedName(literal) ?? literal; };
  def(OSFI, 'createSocket', `()${SOCKET}`, (r, _m, [self]) => sockets.unconnected(r, self));
  def(OSFI, 'createSocket', `(${SOCKET}${STRING}IZ)${SOCKET}`, (r, _m, [self, socket, host, port, autoClose]) => sockets.wrap(r, self, socket, host, port, !!autoClose));
  def(OSFI, 'createSocket', `(${STRING}I)${SOCKET}`, (r, _m, [self, host, port]) => sockets.connected(r, self, [STRING, 'I'], [host, port], r.stringCharacters(host)));
  def(OSFI, 'createSocket', `(${INET}I)${SOCKET}`, (r, _m, [self, address, port]) => sockets.connected(r, self, [INET, 'I'], [address, port], nameOf(r, address)));
  def(OSFI, 'createSocket', `(${STRING}I${INET}I)${SOCKET}`, (r, _m, [self, host, port, local, localPort]) => sockets.connected(r, self, [STRING, 'I', INET, 'I'], [host, port, local, localPort], r.stringCharacters(host)));
  def(OSFI, 'createSocket', `(${INET}I${INET}I)${SOCKET}`, (r, _m, [self, address, port, local, localPort]) => sockets.connected(r, self, [INET, 'I', INET, 'I'], [address, port, local, localPort], nameOf(r, address)));
  def(OSFI, 'getDefaultCipherSuites', '()[Ljava/lang/String;', r => array(r, STRING, DEFAULT_SUITES));
  def(OSFI, 'getSupportedCipherSuites', '()[Ljava/lang/String;', r => array(r, STRING, SUPPORTED_SUITES));
  // SSLContext.getDefaultSSLParameters / getSupportedSSLParameters (SSLContextSpi -> the socket factory's defaults): a real javax.net.ssl.SSLParameters of the cipher suites and protocols.
  const SSL_PARAMETERS = 'Ljavax/net/ssl/SSLParameters;';
  const parameters = (r, suites, protocols) => { const ref = r.allocate(SSL_PARAMETERS); r.dispatch({ owner: SSL_PARAMETERS, name: '<init>', parameters: [`[${STRING}`, `[${STRING}`], result: 'V', signature: `([${STRING}[${STRING})V` }, [ref, array(r, STRING, suites), array(r, STRING, protocols)], 'direct'); return ref; };
  def(SSL_CONTEXT, 'getDefaultSSLParameters', `()${SSL_PARAMETERS}`, (r, _m, [self]) => { if (!r.object(self).factory) r.throwJava('Ljava/lang/IllegalStateException;', 'SSLContext is not initialized'); return parameters(r, DEFAULT_SUITES, DEFAULT_PROTOCOLS); });
  def(SSL_CONTEXT, 'getSupportedSSLParameters', `()${SSL_PARAMETERS}`, (r, _m, [self]) => { if (!r.object(self).factory) r.throwJava('Ljava/lang/IllegalStateException;', 'SSLContext is not initialized'); return parameters(r, SUPPORTED_SUITES, SUPPORTED_PROTOCOLS); });

  // TrustManagerFactory / KeyManagerFactory (algorithms PKIX and X509 on Android).
  def(TMF, 'getDefaultAlgorithm', `()${STRING}`, () => 'PKIX', { static: true });
  def(TMF, 'getInstance', `(${STRING})${TMF}`, (r, _m, [name]) => { const ref = r.allocate(TMF); r.object(ref).algorithm = algorithm(r, name, ['PKIX', 'X509'], 'TrustManagerFactory'); return ref; }, { static: true });
  def(TMF, 'getAlgorithm', `()${STRING}`, (r, _m, [self]) => r.object(self).algorithm);
  // init(KeyStore): one LabTrustManager; with an app's KeyStore its TrustManagerImpl is built now, over that KeyStore's certificates (src/platform-trust.js).
  def(TMF, 'init', `(${KEYSTORE})V`, (r, _m, [self, keyStore]) => {
    const manager = r.allocate(TMI);
    if (keyStore !== null && keyStore !== 0 && keyStore !== undefined) r.storeField(r.object(manager).fields, IMPL_KEY, keyStoreManager(r, keyStore));
    r.object(self).managers = [manager]; (r.hostStaticValues ??= []).push(manager);
  });
  def(TMF, 'getTrustManagers', `()[${TM}`, (r, _m, [self]) => { const o = r.object(self); if (!o.managers) r.throwJava('Ljava/lang/IllegalStateException;', 'TrustManagerFactory is not initialized'); return array(r, TM, [...o.managers]); });
  def(KMF, 'getDefaultAlgorithm', `()${STRING}`, () => 'PKIX', { static: true });
  def(KMF, 'getInstance', `(${STRING})${KMF}`, (r, _m, [name]) => { const ref = r.allocate(KMF); r.object(ref).algorithm = algorithm(r, name, ['PKIX', 'X509'], 'KeyManagerFactory'); return ref; }, { static: true });
  def(KMF, 'getAlgorithm', `()${STRING}`, (r, _m, [self]) => r.object(self).algorithm);
  // getInstance(algorithm, provider) of both factories: on the device their only provider is HarmonyJSSE (libcore JSSEProvider: PKIX, alias X509). As the JCA's GetInstance:
  // a missing provider is IllegalArgumentException, an unknown provider name NoSuchProviderException, any other provider NoSuchAlgorithmException.
  const JSSE_PROVIDER = 'HarmonyJSSE';
  const jsseFactory = (r, owner, name, pname) => {
    if (name === null) r.throwJava('Ljava/lang/NullPointerException;', 'algorithm == null');
    const wanted = r.stringCharacters(name);
    if (pname !== JSSE_PROVIDER || !['PKIX', 'X509'].some(a => a.toLowerCase() === wanted.toLowerCase())) r.throwJava('Ljava/security/NoSuchAlgorithmException;', `no such algorithm: ${wanted} for provider ${pname}`);
    const ref = r.allocate(owner); r.object(ref).algorithm = wanted; return ref;
  };
  for (const owner of [TMF, KMF]) {
    def(owner, 'getInstance', `(${STRING}${STRING})${owner}`, (r, _m, [name, pname]) => {
      if (pname === null || r.stringCharacters(pname).length === 0) r.throwJava('Ljava/lang/IllegalArgumentException;', 'missing provider');
      const wanted = r.stringCharacters(pname);
      if (wanted !== JSSE_PROVIDER && r.dispatch({ owner: 'Ljava/security/Security;', name: 'getProvider', parameters: [STRING], result: 'Ljava/security/Provider;', signature: `(${STRING})Ljava/security/Provider;` }, [pname], 'static') === null) r.throwJava('Ljava/security/NoSuchProviderException;', `no such provider: ${wanted}`);
      return jsseFactory(r, owner, name, wanted);
    }, { static: true });
    def(owner, 'getInstance', `(${STRING}Ljava/security/Provider;)${owner}`, (r, _m, [name, provider]) => {
      if (provider === null) r.throwJava('Ljava/lang/IllegalArgumentException;', 'missing provider');
      return jsseFactory(r, owner, name, r.stringCharacters(r.dispatch({ owner: 'Ljava/security/Provider;', name: 'getName', parameters: [], result: STRING, signature: `()${STRING}` }, [provider], 'virtual')));
    }, { static: true });
  }
  // KeyManagerFactory.init(KeyStore, char[]) is the provider's engineInit: on the device the PKIX/X509 factory is Conscrypt's KeyManagerFactoryImpl (pinned original, in DEX), whose
  // KeyManagerImpl serves the PrivateKeyEntry aliases of the KeyStore (an AndroidKeyStore, a PKCS12/BKS file the app loaded, or the javax.net.ssl.keyStore default). Before, the list
  // was always empty, so an app's mTLS client identity never existed.
  const KMF_IMPL = 'Lcom/android/org/conscrypt/KeyManagerFactoryImpl;';
  // javax.net.ssl.KeyManagerFactorySpi (libcore, abstract, no state): the superclass constructor KeyManagerFactoryImpl calls.
  type('Ljavax/net/ssl/KeyManagerFactorySpi;', 'Ljava/lang/Object;', [], { allocatable: true }); def('Ljavax/net/ssl/KeyManagerFactorySpi;', '<init>', '()V', () => {});
  def(KMF, 'init', `(${KEYSTORE}${CHARS})V`, (r, _m, [self, keyStore, password]) => {
    const impl = r.allocate(KMF_IMPL); r.dispatch({ owner: KMF_IMPL, name: '<init>', parameters: [], result: 'V', signature: '()V' }, [impl], 'direct');
    r.dispatch({ owner: KMF_IMPL, name: 'engineInit', parameters: [KEYSTORE, CHARS], result: 'V', signature: `(${KEYSTORE}${CHARS})V` }, [impl, keyStore, password], 'virtual');
    const o = r.object(self); o.impl = impl; o.ready = true;
  });
  def(KMF, 'init', '(Ljavax/net/ssl/ManagerFactoryParameters;)V', (r) => r.throwJava('Ljava/security/InvalidAlgorithmParameterException;', 'ManagerFactoryParameters not supported'));   // KeyManagerFactoryImpl.engineInit(ManagerFactoryParameters)
  def(KMF, 'getKeyManagers', `()[${KM}`, (r, _m, [self]) => {
    const o = r.object(self); if (!o.ready) r.throwJava('Ljava/lang/IllegalStateException;', 'KeyManagerFactory is not initialized');
    const managers = o.impl ? r.dispatch({ owner: KMF_IMPL, name: 'engineGetKeyManagers', parameters: [], result: `[${KM}`, signature: `()[${KM}` }, [o.impl], 'virtual') : null;
    return array(r, KM, managers === null || managers === 0 ? [] : [...r.array(managers).elements]);
  });

  // SSLContext: the socket factory is Conscrypt's OpenSSLSocketFactoryImpl.
  const PROTOCOLS = ['TLS', 'TLSv1', 'TLSv1.1', 'TLSv1.2', 'TLSv1.3', 'SSL', 'SSLv3', 'Default'];
  def(SSL_CONTEXT, 'getInstance', `(${STRING})${SSL_CONTEXT}`, (r, _m, [name]) => { const ref = r.allocate(SSL_CONTEXT); r.object(ref).protocol = algorithm(r, name, PROTOCOLS, 'SSLContext'); return ref; }, { static: true });
  // getInstance(protocol, provider): on the device only Conscrypt (AndroidOpenSSL, or the Play Services copy GmsCore_OpenSSL when an app installs it) registers SSLContext services; any other
  // provider answers NoSuchAlgorithmException like the JCA's GetInstance, and an unknown provider name NoSuchProviderException. gRPC's OkHttp channel builder asks this way with the provider
  // it found through Security.getProviders().
  const SSL_PROVIDERS = ['AndroidOpenSSL', 'GmsCore_OpenSSL'];
  const providerName = (r, provider) => r.stringCharacters(r.dispatch({ owner: 'Ljava/security/Provider;', name: 'getName', parameters: [], result: STRING, signature: `()${STRING}` }, [provider], 'virtual'));
  const contextFromProvider = (r, name, provider) => {
    if (provider === null || provider === 0) r.throwJava('Ljava/lang/IllegalArgumentException;', 'missing provider');
    const protocol = algorithm(r, name, PROTOCOLS, 'SSLContext'), pname = providerName(r, provider);
    if (!SSL_PROVIDERS.includes(pname)) r.throwJava('Ljava/security/NoSuchAlgorithmException;', `no such algorithm: ${r.stringCharacters(name)} for provider ${pname}`);
    const ref = r.allocate(SSL_CONTEXT); r.object(ref).protocol = protocol; return ref;
  };
  def(SSL_CONTEXT, 'getInstance', `(${STRING}Ljava/security/Provider;)${SSL_CONTEXT}`, (r, _m, [name, provider]) => contextFromProvider(r, name, provider), { static: true });
  def(SSL_CONTEXT, 'getInstance', `(${STRING}${STRING})${SSL_CONTEXT}`, (r, _m, [name, pname]) => {
    if (pname === null || pname === 0 || r.stringCharacters(pname).length === 0) r.throwJava('Ljava/lang/IllegalArgumentException;', 'missing provider');
    const provider = r.dispatch({ owner: 'Ljava/security/Security;', name: 'getProvider', parameters: [STRING], result: 'Ljava/security/Provider;', signature: `(${STRING})Ljava/security/Provider;` }, [pname], 'static');
    if (provider === null) r.throwJava('Ljava/security/NoSuchProviderException;', `no such provider: ${r.stringCharacters(pname)}`);
    return contextFromProvider(r, name, provider);
  }, { static: true });
  // SSLContext.getDefault: one default context per process (libcore keeps it in a static), the one SSLSocketFactory.getDefault and HttpsURLConnection use; SSLContext.setDefault replaces it
  // (an app that initialized a context with its KeyManagers makes it the default, and default sockets then offer its client certificate).
  const keepDefault = (r, ref) => { r.labDefaultSslContext = ref; (r.hostStaticValues ??= []).push(ref); return ref; };
  def(SSL_CONTEXT, 'getDefault', `()${SSL_CONTEXT}`, r => r.labDefaultSslContext ?? (() => { const ref = r.allocate(SSL_CONTEXT), factory = r.allocate(OSFI); r.object(factory).labDefault = true; Object.assign(r.object(ref), { protocol: 'Default', factory }); return keepDefault(r, ref); })(), { static: true });
  def(SSL_CONTEXT, 'setDefault', `(${SSL_CONTEXT})V`, (r, _m, [context]) => { if (context === null || context === 0 || context === undefined) r.throwJava('Ljava/lang/NullPointerException;', 'sslContext == null'); keepDefault(r, context); }, { static: true });
  def(SSL_CONTEXT, 'getProtocol', `()${STRING}`, (r, _m, [self]) => r.object(self).protocol);
  def(SSL_CONTEXT, 'init', `([${KM}[${TM}${SECURE_RANDOM})V`, (r, _m, [self, keys, trust]) => { const o = r.object(self); o.trustManagers = (trust === null || trust === 0 || trust === undefined) ? null : [...r.array(trust).elements]; o.factory = r.allocate(OSFI); r.storeField(r.object(o.factory).fields, TRUST_KEY, o.trustManagers ? trust : null); r.storeField(r.object(o.factory).fields, KEYS_KEY, keys === null || keys === 0 || keys === undefined ? null : keys); });   // the KeyManagers: the client identity the handshake offers (tls-socket-host.js clientIdentity)
  def(SSL_CONTEXT, 'getSocketFactory', `()${SSL_SOCKET_FACTORY}`, (r, _m, [self]) => r.object(self).factory ?? r.throwJava('Ljava/lang/IllegalStateException;', 'SSLContext is not initialized'));

  return { ...registry, interfaces: registry.interfacesOf };
}
