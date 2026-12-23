// Google Mobile Ads test engine (src/google-ads-host.js): an opt-in, user-controlled runtime engine for
// apps that integrate the real com.google.android.gms.ads SDK (AdMob & Google Ad Manager).
//
// Design:
//   - Zero overhead when off or when an APK does not contain com.google.android.gms.ads.* classes:
//     no interceptors are installed and no host classes are registered until activated on an Ads APK.
//   - Version-independent: never references obfuscated internal zz* classes. Uses setMethodInterceptors on
//     stable public SDK entry points and concrete host-defined subclasses (Lapkweb/ads/Lab*) extending/
//     implementing the SDK's abstract classes & interfaces (supported in both JS VM and Wasm core).
//   - Visual & interactive: renders real Android Views inside BaseAdView / NativeAdView / full-screen
//     WindowManager overlays so ads appear on both CPU and GPU, respond to real taps & Back presses,
//     and deliver authentic callbacks on the main thread in Google Mobile Ads order.
//   - Transparent & observable: logs in Logcat (tag GoogleAdsEngine) and Execution log, tracks live
//     counters, detected ad units, active ads, RequestConfiguration, and a bounded structured event log.
// DOM-free and no process.*.

import { createHostRegistry, floatBits, doubleBits } from './host-contract.js?v=c69b9d5d6e0e';
import { setMethodInterceptors, setMethodInterceptorMap, RUN_BODY } from './method-overrides.js?v=c69b9d5d6e0e';
import { GC_ROOTS } from './heap-gc.js?v=c69b9d5d6e0e';
import {
  ADS_DOMAIN, AD_INSPECTOR_ERRORS, AD_SHOW_ERRORS, AD_FORMAT_LABELS,
  sanitizeAdsConfig, resolveAdPlan, defaultAdsConfig,
} from './google-ads-config.js?v=c69b9d5d6e0e';

const OBJ = 'Ljava/lang/Object;', STR = 'Ljava/lang/String;', CHARS = 'Ljava/lang/CharSequence;';
const CTX = 'Landroid/content/Context;', ACT = 'Landroid/app/Activity;', VIEW = 'Landroid/view/View;';
const GROUP = 'Landroid/view/ViewGroup;', FRAME = 'Landroid/widget/FrameLayout;', LINEAR = 'Landroid/widget/LinearLayout;';
const TEXTVIEW = 'Landroid/widget/TextView;', BUTTON = 'Landroid/widget/Button;', IMAGEVIEW = 'Landroid/widget/ImageView;';
const BUNDLE = 'Landroid/os/Bundle;', LIST = 'Ljava/util/List;', MAP = 'Ljava/util/Map;', ATTRS = 'Landroid/util/AttributeSet;';
const DRAWABLE = 'Landroid/graphics/drawable/Drawable;', BITMAP = 'Landroid/graphics/Bitmap;', BITMAP_CONFIG = 'Landroid/graphics/Bitmap$Config;';
const BITMAP_DRAWABLE = 'Landroid/graphics/drawable/BitmapDrawable;', GRADIENT = 'Landroid/graphics/drawable/GradientDrawable;';
const CANVAS = 'Landroid/graphics/Canvas;', PAINT = 'Landroid/graphics/Paint;', URI = 'Landroid/net/Uri;';
const CLICK = 'Landroid/view/View$OnClickListener;', KEYEVENT = 'Landroid/view/KeyEvent;';
const WM = 'Landroid/view/WindowManager;', WMLP = 'Landroid/view/WindowManager$LayoutParams;', VLP = 'Landroid/view/ViewGroup$LayoutParams;';
const LLP = 'Landroid/widget/LinearLayout$LayoutParams;', FLP = 'Landroid/widget/FrameLayout$LayoutParams;';
const TYPEFACE = 'Landroid/graphics/Typeface;';

const ADS = 'Lcom/google/android/gms/ads/';
const MOBILE_ADS = `${ADS}MobileAds;`;
const INIT_PROVIDER = `${ADS}MobileAdsInitProvider;`;
const BASE_AD_VIEW = `${ADS}BaseAdView;`;
const AD_VIEW = `${ADS}AdView;`;
const GAM_AD_VIEW = `${ADS}admanager/AdManagerAdView;`;
const AD_SIZE = `${ADS}AdSize;`;
const AD_REQUEST = `${ADS}AdRequest;`;
const GAM_AD_REQUEST = `${ADS}admanager/AdManagerAdRequest;`;
const AD_LISTENER = `${ADS}AdListener;`;
const AD_ERROR = `${ADS}AdError;`;
const LOAD_AD_ERROR = `${ADS}LoadAdError;`;
const AD_VALUE = `${ADS}AdValue;`;
const RESPONSE_INFO = `${ADS}ResponseInfo;`;
const ADAPTER_RESPONSE_INFO = `${ADS}AdapterResponseInfo;`;
const PAID_LISTENER = `${ADS}OnPaidEventListener;`;
const APP_EVENT_LISTENER = `${ADS}admanager/AppEventListener;`;
const FULL_SCREEN_CB = `${ADS}FullScreenContentCallback;`;
const INIT_STATUS = `${ADS}initialization/InitializationStatus;`;
const ADAPTER_STATUS = `${ADS}initialization/AdapterStatus;`;
const ADAPTER_STATE = `${ADS}initialization/AdapterStatus$State;`;
const INIT_LISTENER = `${ADS}initialization/OnInitializationCompleteListener;`;
const INSPECTOR_LISTENER = `${ADS}OnAdInspectorClosedListener;`;
const INSPECTOR_ERROR = `${ADS}AdInspectorError;`;
const REQ_CONFIG = `${ADS}RequestConfiguration;`;
const VERSION_INFO = `${ADS}VersionInfo;`;
const INTERSTITIAL = `${ADS}interstitial/InterstitialAd;`;
const INTERSTITIAL_CB = `${ADS}interstitial/InterstitialAdLoadCallback;`;
const GAM_INTERSTITIAL = `${ADS}admanager/AdManagerInterstitialAd;`;
const GAM_INTERSTITIAL_CB = `${ADS}admanager/AdManagerInterstitialAdLoadCallback;`;
const REWARDED = `${ADS}rewarded/RewardedAd;`;
const REWARDED_CB = `${ADS}rewarded/RewardedAdLoadCallback;`;
const REWARD_ITEM = `${ADS}rewarded/RewardItem;`;
const REWARD_LISTENER = `${ADS}OnUserEarnedRewardListener;`;
const REWARDED_INTERSTITIAL = `${ADS}rewardedinterstitial/RewardedInterstitialAd;`;
const REWARDED_INTERSTITIAL_CB = `${ADS}rewardedinterstitial/RewardedInterstitialAdLoadCallback;`;
const APP_OPEN = `${ADS}appopen/AppOpenAd;`;
const APP_OPEN_CB = `${ADS}appopen/AppOpenAd$AppOpenAdLoadCallback;`;
const AD_LOAD_CB = `${ADS}AdLoadCallback;`;
const AD_LOADER = `${ADS}AdLoader;`;
const AD_LOADER_BUILDER = `${ADS}AdLoader$Builder;`;
const NATIVE_AD = `${ADS}nativead/NativeAd;`;
const NATIVE_AD_LISTENER = `${ADS}nativead/NativeAd$OnNativeAdLoadedListener;`;
const NATIVE_IMAGE = `${ADS}nativead/NativeAd$Image;`;
const NATIVE_CHOICES_INFO = `${ADS}nativead/NativeAd$AdChoicesInfo;`;
const NATIVE_AD_VIEW = `${ADS}nativead/NativeAdView;`;
const MEDIA_VIEW = `${ADS}nativead/MediaView;`;
const AD_CHOICES_VIEW = `${ADS}nativead/AdChoicesView;`;
const MEDIA_CONTENT = `${ADS}MediaContent;`;
const VIDEO_CONTROLLER = `${ADS}VideoController;`;
const MUTE_REASON = `${ADS}MuteThisAdReason;`;
const MUTE_LISTENER = `${ADS}MuteThisAdListener;`;
const AD_ID_CLIENT = `${ADS}identifier/AdvertisingIdClient;`;
const AD_ID_INFO = `${ADS}identifier/AdvertisingIdClient$Info;`;

const LAB_INIT_STATUS = 'Lapkweb/ads/LabInitStatus;';
const LAB_ADAPTER_STATUS = 'Lapkweb/ads/LabAdapterStatus;';
const LAB_INTERSTITIAL = 'Lapkweb/ads/LabInterstitialAd;';
const LAB_REWARDED = 'Lapkweb/ads/LabRewardedAd;';
const LAB_REWARDED_INTERSTITIAL = 'Lapkweb/ads/LabRewardedInterstitialAd;';
const LAB_APP_OPEN = 'Lapkweb/ads/LabAppOpenAd;';
const LAB_REWARD_ITEM = 'Lapkweb/ads/LabRewardItem;';
const LAB_NATIVE_AD = 'Lapkweb/ads/LabNativeAd;';
const LAB_NATIVE_IMAGE = 'Lapkweb/ads/LabNativeImage;';
const LAB_AD_CHOICES_INFO = 'Lapkweb/ads/LabAdChoicesInfo;';
const LAB_MEDIA_CONTENT = 'Lapkweb/ads/LabMediaContent;';
const LAB_MUTE_REASON = 'Lapkweb/ads/LabMuteReason;';
const LAB_CLICK_LISTENER = 'Lapkweb/ads/LabClickListener;';
const LAB_OVERLAY_ROOT = 'Lapkweb/ads/LabOverlayRoot;';

const MAX_EVENTS = 200;
const nullish = v => v === null || v === undefined || v === 0;
const parseSig = sig => {
  const close = sig.indexOf(')'), params = [];
  let i = 1;
  while (i < close) { const s = i; while (sig[i] === '[') i++; if (sig[i] === 'L') i = sig.indexOf(';', i); i++; params.push(sig.slice(s, i)); }
  return { parameters: params, result: sig.slice(close + 1) };
};
const call = (r, ref, owner, name, signature, values = [], mode = 'virtual') => {
  const { parameters, result } = parseSig(signature);
  return r.dispatch({ owner, name, signature, parameters, result }, r.argumentWords(parameters, values, mode === 'static' ? {} : { receiver: ref }), mode);
};
const safeCall = (r, ref, owner, name, signature, values = [], mode = 'virtual') => {
  try { return call(r, ref, owner, name, signature, values, mode); } catch { return null; }
};
const strVal = (r, value) => (nullish(value) ? '' : typeof value === 'string' ? value : r.stringCharacters(value));
const parseHexColor = (hex, fallback = 0xff1a73e8) => {
  if (typeof hex !== 'string' || !/^#[0-9a-f]{6}$/i.test(hex)) return fallback | 0;
  return (0xff000000 | parseInt(hex.slice(1), 16)) | 0;
};
const darkenColor = (argb, factor = 0.78) => {
  const a = (argb >>> 24) & 0xff;
  const r = Math.max(0, Math.round(((argb >>> 16) & 0xff) * factor));
  const g = Math.max(0, Math.round(((argb >>> 8) & 0xff) * factor));
  const b = Math.max(0, Math.round((argb & 0xff) * factor));
  return ((a << 24) | (r << 16) | (g << 8) | b) | 0;
};
const lightenColor = (argb, mix = 0.88) => {
  const r = Math.min(255, Math.round(((argb >>> 16) & 0xff) * (1 - mix) + 255 * mix));
  const g = Math.min(255, Math.round(((argb >>> 8) & 0xff) * (1 - mix) + 255 * mix));
  const b = Math.min(255, Math.round((argb & 0xff) * (1 - mix) + 255 * mix));
  return ((0xff << 24) | (r << 16) | (g << 8) | b) | 0;
};

/** Detects whether the loaded APK contains Google Mobile Ads SDK classes and reads its manifest APPLICATION_ID. */
export function detectGoogleAdsSdk(runtime) {
  const classes = runtime?.dex?.classes;
  if (!classes) return { detected: false, appId: null };
  const detected = classes.has(MOBILE_ADS) || classes.has(AD_VIEW) || classes.has(BASE_AD_VIEW) ||
    classes.has(INTERSTITIAL) || classes.has(REWARDED) || classes.has(APP_OPEN) || classes.has(AD_LOADER);
  let appId = null;
  for (const item of runtime.platform?.manifest?.application?.metaData ?? []) {
    if (item?.name === 'com.google.android.gms.ads.APPLICATION_ID' && typeof item.value === 'string') {
      appId = item.value;
      break;
    }
  }
  return { detected, appId };
}

function createAdsEngineState(runtime, config) {
  const info = detectGoogleAdsSdk(runtime);
  return {
    sdkDetected: info.detected,
    appId: info.appId,
    config: sanitizeAdsConfig(config, { defaultEnabled: false }),
    hostRegistered: false,
    interceptedKeys: [],
    initialized: false,
    initStatusRef: null,
    initStatusSummary: null,
    requestConfigRef: null,
    requestConfigSummary: {
      tagForChildDirectedTreatment: -1,
      tagForUnderAgeOfConsent: -1,
      maxAdContentRating: null,
      testDeviceIds: [],
      appVolume: 1,
      appMuted: false,
    },
    seq: 0,
    attempts: new Map(),      // format|unit -> attempt count (for deterministic fill rate)
    consumedOnce: new Set(),  // rule ids consumed once
    unitStats: new Map(),     // adUnitId -> { adUnitId, format, loads, fills, failures, lastAt }
    counters: {
      inits: 0, loads: 0, fills: 0, failures: 0,
      impressions: 0, clicks: 0, rewards: 0, paidEvents: 0, paidTotalMicros: 0,
    },
    events: [],
    // Live Java references (scanned via platform.googleAds and host[GC_ROOTS])
    banners: new Map(),      // viewRef.ref -> banner state
    adObjects: new Map(),    // adRef.ref -> ad state
    loaders: new Map(),      // builder/loader ref -> loader state
    nativeViews: new Map(),  // nativeAdView ref -> native view state
    responses: new Map(),    // responseInfo/adapterResponseInfo ref -> metadata
    clickHandlers: new Map(),// clickListener ref -> fn(r, viewRef)
    backHandlers: new Map(), // overlayRoot ref -> fn(r, keyEvent)
    preloaded: new Map(),    // `${format}:${adUnitId}` -> [adRef, ...]
    activeBannerRef: null,
    activeNativeRef: null,
    activeFullscreen: null,          // { adRef, state, overlayRoot, windowManager, timerToken, countdownLeft, rewarded, dismissFn }
    activeInspector: null,           // { overlayRoot, wm, listenerRef }
    lastLoadedByFormat: { interstitial: null, rewarded: null, rewardedInterstitial: null, appOpen: null },
  };
}

function registerAdsContractHost(runtime, engine) {
  if (engine.hostRegistered) return;
  engine.hostRegistered = true;
  const platform = runtime.platform;
  const classes = runtime.dex.classes;
  const host = createHostRegistry();
  const reg = (owner, parent, ifaces = []) => {
    host.type(owner, parent, ifaces.length ? ifaces : null, { allocatable: true });
  };
  const def = (owner, name, sig, fn) => host.def(owner, name, sig, fn);

  const has = type => classes.has(type);
  const interstitialParent = has(GAM_INTERSTITIAL) ? GAM_INTERSTITIAL : (has(INTERSTITIAL) ? INTERSTITIAL : OBJ);
  const rewardedParent = has(REWARDED) ? REWARDED : OBJ;
  const rewardedIntParent = has(REWARDED_INTERSTITIAL) ? REWARDED_INTERSTITIAL : OBJ;
  const appOpenParent = has(APP_OPEN) ? APP_OPEN : OBJ;
  const nativeParent = has(NATIVE_AD) ? NATIVE_AD : OBJ;
  const nativeImgParent = has(NATIVE_IMAGE) ? NATIVE_IMAGE : OBJ;
  const choicesParent = has(NATIVE_CHOICES_INFO) ? NATIVE_CHOICES_INFO : OBJ;

  reg(LAB_INIT_STATUS, OBJ, has(INIT_STATUS) ? [INIT_STATUS] : []);
  reg(LAB_ADAPTER_STATUS, OBJ, has(ADAPTER_STATUS) ? [ADAPTER_STATUS] : []);
  reg(LAB_INTERSTITIAL, interstitialParent, []);
  reg(LAB_REWARDED, rewardedParent, []);
  reg(LAB_REWARDED_INTERSTITIAL, rewardedIntParent, []);
  reg(LAB_APP_OPEN, appOpenParent, []);
  reg(LAB_REWARD_ITEM, OBJ, has(REWARD_ITEM) ? [REWARD_ITEM] : []);
  reg(LAB_NATIVE_AD, nativeParent, []);
  reg(LAB_NATIVE_IMAGE, nativeImgParent, []);
  reg(LAB_AD_CHOICES_INFO, choicesParent, []);
  reg(LAB_MEDIA_CONTENT, OBJ, has(MEDIA_CONTENT) ? [MEDIA_CONTENT] : []);
  reg(LAB_MUTE_REASON, OBJ, has(MUTE_REASON) ? [MUTE_REASON] : []);
  reg(LAB_CLICK_LISTENER, OBJ, [CLICK]);
  reg(LAB_OVERLAY_ROOT, FRAME, []);

  // ---- LabClickListener ----
  def(LAB_CLICK_LISTENER, 'onClick', `(${VIEW})V`, (r, _m, [self, view]) => {
    const fn = engine.clickHandlers.get(self.ref);
    if (fn) fn(r, view);
  });

  // ---- LabOverlayRoot (full-screen ad container intercepting Back key) ----
  def(LAB_OVERLAY_ROOT, 'dispatchKeyEvent', `(${KEYEVENT})Z`, (r, _m, [self, event]) => {
    const fn = engine.backHandlers.get(self.ref);
    if (fn && fn(r, event)) return 1;
    return 0;
  });

  // ---- LabInitStatus & LabAdapterStatus ----
  def(LAB_INIT_STATUS, 'getAdapterStatusMap', `()${MAP}`, (r, _m, [self]) => r.object(self)._adapterMap ?? makeHashMap(r));
  def(LAB_ADAPTER_STATUS, 'getInitializationState', `()${ADAPTER_STATE}`, (r, _m, [self]) => r.object(self)._stateRef ?? null);
  def(LAB_ADAPTER_STATUS, 'getDescription', `()${STR}`, (r, _m, [self]) => r.object(self)._description ?? '');
  def(LAB_ADAPTER_STATUS, 'getLatency', '()I', (r, _m, [self]) => (r.object(self)._latency ?? 0) | 0);

  // ---- LabRewardItem ----
  def(LAB_REWARD_ITEM, 'getAmount', '()I', (r, _m, [self]) => (r.object(self)._amount ?? 0) | 0);
  def(LAB_REWARD_ITEM, 'getType', `()${STR}`, (r, _m, [self]) => r.object(self)._type ?? '');

  // ---- Common getters/setters for full-screen ad types ----
  const registerFullScreenMethods = (owner, { hasReward = false, hasAppEvent = false } = {}) => {
    const stateOf = self => engine.adObjects.get(self.ref);
    def(owner, 'getAdUnitId', `()${STR}`, (_r, _m, [self]) => stateOf(self)?.adUnitId ?? '');
    def(owner, 'getFullScreenContentCallback', `()${FULL_SCREEN_CB}`, (_r, _m, [self]) => stateOf(self)?.fullScreenCallback ?? null);
    def(owner, 'setFullScreenContentCallback', `(${FULL_SCREEN_CB})V`, (_r, _m, [self, cb]) => {
      const st = stateOf(self); if (st) st.fullScreenCallback = nullish(cb) ? null : cb;
    });
    def(owner, 'getOnPaidEventListener', `()${PAID_LISTENER}`, (_r, _m, [self]) => stateOf(self)?.paidListener ?? null);
    def(owner, 'setOnPaidEventListener', `(${PAID_LISTENER})V`, (_r, _m, [self, l]) => {
      const st = stateOf(self); if (st) st.paidListener = nullish(l) ? null : l;
    });
    def(owner, 'getPlacementId', '()J', (_r, _m, [self]) => BigInt(stateOf(self)?.placementId ?? 0));
    def(owner, 'setPlacementId', '(J)V', (_r, _m, [self, id]) => { const st = stateOf(self); if (st) st.placementId = BigInt(id ?? 0); });
    def(owner, 'getResponseInfo', `()${RESPONSE_INFO}`, (_r, _m, [self]) => stateOf(self)?.responseInfoRef ?? null);
    def(owner, 'setImmersiveMode', '(Z)V', (_r, _m, [self, on]) => { const st = stateOf(self); if (st) st.immersive = !!on; });
    if (hasAppEvent) {
      def(owner, 'getAppEventListener', `()${APP_EVENT_LISTENER}`, (_r, _m, [self]) => stateOf(self)?.appEventListener ?? null);
      def(owner, 'setAppEventListener', `(${APP_EVENT_LISTENER})V`, (_r, _m, [self, l]) => {
        const st = stateOf(self); if (st) st.appEventListener = nullish(l) ? null : l;
      });
    }
    if (hasReward) {
      def(owner, 'getRewardItem', `()${REWARD_ITEM}`, (_r, _m, [self]) => stateOf(self)?.rewardItemRef ?? null);
      def(owner, 'getAdMetadata', `()${BUNDLE}`, (r, _m, [self]) => stateOf(self)?.adMetadataRef ?? platform.bundle(r));
      def(owner, 'getOnAdMetadataChangedListener', `()${ADS}rewarded/OnAdMetadataChangedListener;`, (_r, _m, [self]) => stateOf(self)?.metadataListener ?? null);
      def(owner, 'setOnAdMetadataChangedListener', `(${ADS}rewarded/OnAdMetadataChangedListener;)V`, (_r, _m, [self, l]) => {
        const st = stateOf(self); if (st) st.metadataListener = nullish(l) ? null : l;
      });
      def(owner, 'setServerSideVerificationOptions', `(${ADS}rewarded/ServerSideVerificationOptions;)V`, (_r, _m, [self, opts]) => {
        const st = stateOf(self); if (st) st.ssvOptions = opts;
      });
      def(owner, 'show', `(${ACT}${REWARD_LISTENER})V`, (r, _m, [self, activity, rewardListener]) => {
        showFullScreenAd(r, engine, self, activity, nullish(rewardListener) ? null : rewardListener);
      });
    } else {
      def(owner, 'show', `(${ACT})V`, (r, _m, [self, activity]) => {
        showFullScreenAd(r, engine, self, activity, null);
      });
    }
  };

  registerFullScreenMethods(LAB_INTERSTITIAL, { hasAppEvent: true });
  registerFullScreenMethods(LAB_REWARDED, { hasReward: true });
  registerFullScreenMethods(LAB_REWARDED_INTERSTITIAL, { hasReward: true });
  registerFullScreenMethods(LAB_APP_OPEN, {});

  // ---- LabNativeImage, LabAdChoicesInfo, LabMediaContent, LabMuteReason, LabNativeAd ----
  def(LAB_NATIVE_IMAGE, 'getDrawable', `()${DRAWABLE}`, (r, _m, [self]) => r.object(self)._drawable ?? null);
  def(LAB_NATIVE_IMAGE, 'getUri', `()${URI}`, (r, _m, [self]) => r.object(self)._uri ?? null);
  def(LAB_NATIVE_IMAGE, 'getScale', '()D', (r, _m, [self]) => doubleBits(r.object(self)._scale ?? 1.0));
  def(LAB_NATIVE_IMAGE, 'getImmersiveExtras', `()${MAP}`, (r) => makeHashMap(r));

  def(LAB_AD_CHOICES_INFO, 'getText', `()${CHARS}`, (r, _m, [self]) => r.object(self)._text ?? 'AdChoices');
  def(LAB_AD_CHOICES_INFO, 'getImages', `()${LIST}`, (r, _m, [self]) => r.object(self)._images ?? makeArrayList(r, []));

  def(LAB_MEDIA_CONTENT, 'getAspectRatio', '()F', (r, _m, [self]) => floatBits(r.object(self)._aspectRatio ?? 1.78));
  def(LAB_MEDIA_CONTENT, 'getCurrentTime', '()F', () => floatBits(0));
  def(LAB_MEDIA_CONTENT, 'getDuration', '()F', () => floatBits(0));
  def(LAB_MEDIA_CONTENT, 'getMainImage', `()${DRAWABLE}`, (r, _m, [self]) => r.object(self)._mainImage ?? null);
  def(LAB_MEDIA_CONTENT, 'setMainImage', `(${DRAWABLE})V`, (r, _m, [self, d]) => { r.object(self)._mainImage = nullish(d) ? null : d; });
  def(LAB_MEDIA_CONTENT, 'getVideoController', `()${VIDEO_CONTROLLER}`, (r, _m, [self]) => r.object(self)._videoController ?? null);
  def(LAB_MEDIA_CONTENT, 'hasVideoContent', '()Z', () => 0);

  def(LAB_MUTE_REASON, 'getDescription', `()${STR}`, (r, _m, [self]) => r.object(self)._description ?? 'Ad covered content');

  const nState = self => engine.adObjects.get(self.ref);
  def(LAB_NATIVE_AD, 'getHeadline', `()${STR}`, (_r, _m, [self]) => nState(self)?.creative.headline ?? 'Sample Native Ad');
  def(LAB_NATIVE_AD, 'getBody', `()${STR}`, (_r, _m, [self]) => nState(self)?.creative.body ?? '');
  def(LAB_NATIVE_AD, 'getCallToAction', `()${STR}`, (_r, _m, [self]) => nState(self)?.creative.cta ?? 'Install');
  def(LAB_NATIVE_AD, 'getAdvertiser', `()${STR}`, (_r, _m, [self]) => nState(self)?.creative.advertiser ?? '');
  def(LAB_NATIVE_AD, 'getStore', `()${STR}`, (_r, _m, [self]) => nState(self)?.creative.store ?? 'Google Play');
  def(LAB_NATIVE_AD, 'getPrice', `()${STR}`, (_r, _m, [self]) => nState(self)?.creative.price ?? 'FREE');
  def(LAB_NATIVE_AD, 'getStarRating', '()Ljava/lang/Double;', (r, _m, [self]) => {
    const rating = nState(self)?.creative.starRating ?? 4.5;
    return call(r, null, 'Ljava/lang/Double;', 'valueOf', '(D)Ljava/lang/Double;', [doubleBits(rating)], 'static');
  });
  def(LAB_NATIVE_AD, 'getIcon', `()${NATIVE_IMAGE}`, (_r, _m, [self]) => nState(self)?.iconRef ?? null);
  def(LAB_NATIVE_AD, 'getImages', `()${LIST}`, (r, _m, [self]) => nState(self)?.imagesListRef ?? makeArrayList(r, []));
  def(LAB_NATIVE_AD, 'getMediaContent', `()${MEDIA_CONTENT}`, (_r, _m, [self]) => nState(self)?.mediaContentRef ?? null);
  def(LAB_NATIVE_AD, 'getAdChoicesInfo', `()${NATIVE_CHOICES_INFO}`, (_r, _m, [self]) => nState(self)?.adChoicesInfoRef ?? null);
  def(LAB_NATIVE_AD, 'getMuteThisAdReasons', `()${LIST}`, (r, _m, [self]) => nState(self)?.muteReasonsRef ?? makeArrayList(r, []));
  def(LAB_NATIVE_AD, 'isCustomMuteThisAdEnabled', '()Z', (_r, _m, [self]) => nState(self)?.creative.customMute ? 1 : 0);
  def(LAB_NATIVE_AD, 'isCustomClickGestureEnabled', '()Z', (_r, _m, [self]) => nState(self)?.customClickEnabled ? 1 : 0);
  def(LAB_NATIVE_AD, 'enableCustomClickGesture', '()V', (_r, _m, [self]) => { const st = nState(self); if (st) st.customClickEnabled = true; });
  def(LAB_NATIVE_AD, 'recordCustomClickGesture', '()V', (r, _m, [self]) => fireNativeClick(r, engine, self));
  def(LAB_NATIVE_AD, 'setMuteThisAdListener', `(${MUTE_LISTENER})V`, (_r, _m, [self, l]) => { const st = nState(self); if (st) st.muteListener = nullish(l) ? null : l; });
  def(LAB_NATIVE_AD, 'muteThisAd', `(${MUTE_REASON})V`, (r, _m, [self, reason]) => {
    const st = nState(self); if (!st) return;
    const desc = nullish(reason) ? 'Muted' : strVal(r, safeCall(r, reason, MUTE_REASON, 'getDescription', `()${STR}`));
    recordEvent(r, engine, { kind: 'mute', format: 'native', adUnitId: st.adUnitId, detail: desc });
    if (st.muteListener) safeCall(r, st.muteListener, MUTE_LISTENER, 'onAdMuted', '()V');
  });
  def(LAB_NATIVE_AD, 'setUnconfirmedClickListener', `(${ADS}nativead/NativeAd$UnconfirmedClickListener;)V`, (_r, _m, [self, l]) => { const st = nState(self); if (st) st.unconfirmedClickListener = nullish(l) ? null : l; });
  def(LAB_NATIVE_AD, 'cancelUnconfirmedClick', '()V', () => {});
  def(LAB_NATIVE_AD, 'setOnPaidEventListener', `(${PAID_LISTENER})V`, (_r, _m, [self, l]) => { const st = nState(self); if (st) st.paidListener = nullish(l) ? null : l; });
  def(LAB_NATIVE_AD, 'getExtras', `()${BUNDLE}`, (r, _m, [self]) => nState(self)?.extrasRef ?? platform.bundle(r));
  def(LAB_NATIVE_AD, 'getPlacementId', '()J', (_r, _m, [self]) => BigInt(nState(self)?.placementId ?? 0));
  def(LAB_NATIVE_AD, 'setPlacementId', '(J)V', (_r, _m, [self, id]) => { const st = nState(self); if (st) st.placementId = BigInt(id ?? 0); });
  def(LAB_NATIVE_AD, 'getResponseInfo', `()${RESPONSE_INFO}`, (_r, _m, [self]) => nState(self)?.responseInfoRef ?? null);
  def(LAB_NATIVE_AD, 'performClick', `(${BUNDLE})V`, (r, _m, [self]) => fireNativeClick(r, engine, self));
  def(LAB_NATIVE_AD, 'recordImpression', `(${BUNDLE})Z`, (r, _m, [self]) => { fireNativeImpression(r, engine, self); return 1; });
  def(LAB_NATIVE_AD, 'reportTouchEvent', `(${BUNDLE})V`, () => {});
  def(LAB_NATIVE_AD, 'recordEvent', `(${BUNDLE})V`, () => {});
  def(LAB_NATIVE_AD, 'destroy', '()V', (_r, _m, [self]) => {
    const st = nState(self); if (!st) return;
    st.destroyed = true;
    if (engine.activeNativeRef?.ref === self.ref) engine.activeNativeRef = null;
  });

  // Register GC roots for the engine state on this host object so heap-gc walks all live Java refs cleanly.
  host[GC_ROOTS] = visit => {
    visit(engine.initStatusRef);
    visit(engine.requestConfigRef);
    visit(engine.activeBannerRef);
    visit(engine.activeNativeRef);
    for (const ref of Object.values(engine.lastLoadedByFormat)) visit(ref);
    if (engine.activeFullscreen) {
      visit(engine.activeFullscreen.adRef);
      visit(engine.activeFullscreen.hostActivity);
      visit(engine.activeFullscreen.overlayRoot);
      visit(engine.activeFullscreen.container);
      visit(engine.activeFullscreen.topBar);
      visit(engine.activeFullscreen.card);
      visit(engine.activeFullscreen.windowManager);
      visit(engine.activeFullscreen.rewardListener);
      visit(engine.activeFullscreen.closeBtn);
      visit(engine.activeFullscreen.countdownLabel);
      visit(engine.activeFullscreen.ctaBtn);
    }
    if (engine.activeInspector) {
      visit(engine.activeInspector.overlayRoot);
      visit(engine.activeInspector.wm);
      visit(engine.activeInspector.listenerRef);
    }
    for (const b of engine.banners.values()) {
      visit(b.viewRef); visit(b.context); visit(b.adSize); visit(b.adListener); visit(b.paidListener); visit(b.appEventListener); visit(b.responseInfoRef); visit(b.childRef);
      if (b.adSizes) for (const s of b.adSizes) visit(s);
    }
    for (const ad of engine.adObjects.values()) {
      visit(ad.ref); visit(ad.fullScreenCallback); visit(ad.paidListener); visit(ad.appEventListener); visit(ad.responseInfoRef);
      visit(ad.rewardItemRef); visit(ad.adMetadataRef); visit(ad.metadataListener); visit(ad.adListener);
      visit(ad.iconRef); visit(ad.imagesListRef); visit(ad.mediaContentRef); visit(ad.adChoicesInfoRef); visit(ad.muteReasonsRef);
      visit(ad.muteListener); visit(ad.unconfirmedClickListener); visit(ad.extrasRef);
    }
    for (const list of engine.preloaded.values()) {
      for (const ref of list) visit(ref);
    }
    for (const l of engine.loaders.values()) {
      visit(l.context); visit(l.adListener); visit(l.nativeListener); visit(l.gamBannerListener);
    }
    for (const nv of engine.nativeViews.values()) {
      visit(nv.viewRef); visit(nv.nativeAdRef); visit(nv.headlineView); visit(nv.bodyView); visit(nv.ctaView);
      visit(nv.iconView); visit(nv.imageView); visit(nv.advertiserView); visit(nv.priceView); visit(nv.starRatingView);
      visit(nv.storeView); visit(nv.mediaView); visit(nv.adChoicesView);
    }
    for (const ri of engine.responses.values()) {
      visit(ri.loadedAdapterRef); visit(ri.adapterListRef); visit(ri.extrasRef); visit(ri.errorRef);
    }
  };

  platform.registerDynamicHost(host, runtime);
}

// ---- Small Java collection & SDK object builders ----
function makeHashMap(r, entries = []) {
  const ref = r.allocate('Ljava/util/LinkedHashMap;');
  call(r, ref, 'Ljava/util/LinkedHashMap;', '<init>', '()V', [], 'direct');
  for (const [k, v] of entries) call(r, ref, 'Ljava/util/Map;', 'put', `(${OBJ}${OBJ})${OBJ}`, [k, v]);
  return ref;
}
function makeArrayList(r, items = []) {
  const ref = r.allocate('Ljava/util/ArrayList;');
  call(r, ref, 'Ljava/util/ArrayList;', '<init>', '()V', [], 'direct');
  for (const item of items) call(r, ref, 'Ljava/util/List;', 'add', `(${OBJ})Z`, [item]);
  return ref;
}
function adapterStateEnum(r, ready) {
  const name = ready ? 'READY' : 'NOT_READY';
  const ref = safeCall(r, null, ADAPTER_STATE, 'valueOf', `(${STR})${ADAPTER_STATE}`, [name], 'static');
  return ref;
}
function makeAdError(r, code, message, domain = ADS_DOMAIN) {
  const ref = r.allocate(AD_ERROR);
  call(r, ref, AD_ERROR, '<init>', `(I${STR}${STR})V`, [code | 0, message, domain], 'direct');
  return ref;
}
function makeLoadAdError(r, code, message, domain = ADS_DOMAIN, responseInfoRef = null) {
  const ref = r.allocate(LOAD_AD_ERROR);
  call(r, ref, LOAD_AD_ERROR, '<init>', `(I${STR}${STR}${AD_ERROR}${RESPONSE_INFO})V`, [code | 0, message, domain, null, responseInfoRef], 'direct');
  return ref;
}
function makeAdValue(r, precision, currency, micros) {
  const ref = r.allocate(AD_VALUE);
  call(r, ref, AD_VALUE, '<init>', `(I${STR}J)V`, [precision | 0, currency || 'USD', BigInt(micros ?? 0)], 'direct');
  return ref;
}
function makeInspectorError(r, code, message, domain = ADS_DOMAIN) {
  const ref = r.allocate(INSPECTOR_ERROR);
  call(r, ref, INSPECTOR_ERROR, '<init>', `(I${STR}${STR})V`, [code | 0, message, domain], 'direct');
  return ref;
}
function makeResponseInfo(r, engine, { responseId, adapterName, adSourceName, latencyMs, errorRef = null, format = '' }) {
  if (!r.dex.classes.has(RESPONSE_INFO)) return null;
  let adapterRef = null;
  if (r.dex.classes.has(ADAPTER_RESPONSE_INFO)) {
    adapterRef = r.allocate(ADAPTER_RESPONSE_INFO);
    engine.responses.set(adapterRef.ref, {
      kind: 'adapter',
      adapterClassName: adapterName || 'com.google.ads.mediation.admob.AdMobAdapter',
      adSourceName: adSourceName || 'Google AdMob (Test Engine)',
      adSourceId: 'lab-source-1',
      adSourceInstanceId: 'lab-instance-1',
      adSourceInstanceName: `${AD_FORMAT_LABELS[format] ?? 'Ad'} Test Instance`,
      latencyMillis: BigInt(Math.max(0, Math.round(latencyMs ?? 0))),
      errorRef,
      extrasRef: r.platform.bundle(r),
    });
  }
  const respRef = r.allocate(RESPONSE_INFO);
  const adapterListRef = makeArrayList(r, adapterRef ? [adapterRef] : []);
  const extrasRef = r.platform.bundle(r);
  engine.responses.set(respRef.ref, {
    kind: 'response',
    responseId,
    adapterClassName: adapterName || 'com.google.ads.mediation.admob.AdMobAdapter',
    loadedAdapterRef: errorRef ? null : adapterRef,
    adapterListRef,
    extrasRef,
  });
  return respRef;
}

function makeClickListener(r, engine, fn) {
  const ref = r.makeObject(LAB_CLICK_LISTENER);
  engine.clickHandlers.set(ref.ref, fn);
  return ref;
}

function recordEvent(r, engine, ev) {
  const id = ++engine.seq;
  const atMs = Math.round(r.platform.clock?.now?.() ?? 0);
  const entry = { id, atMs, ...ev };
  engine.events.push(entry);
  if (engine.events.length > MAX_EVENTS) engine.events.splice(0, engine.events.length - MAX_EVENTS);
  const parts = [`ADS ${ev.kind}`];
  if (ev.format) parts.push(ev.format);
  if (ev.adUnitId) parts.push(ev.adUnitId);
  if (ev.detail) parts.push(`· ${ev.detail}`);
  r.record(`LOG I GoogleAdsEngine: ${parts.join(' ')}`);
}

function touchUnit(engine, adUnitId, format, field) {
  const key = adUnitId || `(unnamed ${format})`;
  let rec = engine.unitStats.get(key);
  if (!rec) engine.unitStats.set(key, rec = { adUnitId: key, format, loads: 0, fills: 0, failures: 0, lastAt: 0 });
  if (field) rec[field] = (rec[field] ?? 0) + 1;
  rec.lastAt = Date.now();
}

function extractRequestSummary(r, reqRef) {
  if (nullish(reqRef)) return null;
  const out = {};
  const contentUrl = safeCall(r, reqRef, AD_REQUEST, 'getContentUrl', `()${STR}`);
  if (!nullish(contentUrl)) out.contentUrl = strVal(r, contentUrl);
  const agent = safeCall(r, reqRef, AD_REQUEST, 'getRequestAgent', `()${STR}`);
  if (!nullish(agent)) out.requestAgent = strVal(r, agent);
  const kwSet = safeCall(r, reqRef, AD_REQUEST, 'getKeywords', '()Ljava/util/Set;');
  if (!nullish(kwSet)) {
    const arr = safeCall(r, kwSet, 'Ljava/util/Set;', 'toArray', `()[${OBJ}`);
    const list = r.object(arr)?.elements;
    if (Array.isArray(list) && list.length) out.keywords = list.map(x => strVal(r, x)).filter(Boolean).slice(0, 12);
  }
  return Object.keys(out).length ? out : null;
}

// ---- Android View & Bitmap helpers for rendering realistic Test Ads ----
function dpToPx(r, dp) {
  const density = r.platform?.device?.density || 1;
  return Math.max(1, Math.round(dp * density));
}
function makeRoundedDrawable(r, fillArgb, radiusDp, strokeArgb = 0, strokeDp = 0) {
  const d = r.allocate(GRADIENT);
  call(r, d, GRADIENT, '<init>', '()V', [], 'direct');
  call(r, d, GRADIENT, 'setColor', '(I)V', [fillArgb | 0]);
  if (radiusDp > 0) call(r, d, GRADIENT, 'setCornerRadius', '(F)V', [floatBits(dpToPx(r, radiusDp))]);
  if (strokeArgb && strokeDp > 0) call(r, d, GRADIENT, 'setStroke', '(II)V', [dpToPx(r, strokeDp), strokeArgb | 0]);
  return d;
}
function makeTextView(r, ctx, text, { sizeSp = 13, color = 0xff202124, bold = false, gravity = 0, padH = 0, padV = 0, bg = null, maxLines = 0 } = {}) {
  const tv = r.allocate(TEXTVIEW);
  call(r, tv, TEXTVIEW, '<init>', `(${CTX})V`, [ctx], 'direct');
  call(r, tv, TEXTVIEW, 'setText', `(${CHARS})V`, [text]);
  call(r, tv, TEXTVIEW, 'setTextSize', '(F)V', [floatBits(sizeSp)]);
  call(r, tv, TEXTVIEW, 'setTextColor', '(I)V', [color | 0]);
  if (bold) safeCall(r, tv, TEXTVIEW, 'setTypeface', `(${TYPEFACE}I)V`, [null, 1]);
  if (gravity) safeCall(r, tv, TEXTVIEW, 'setGravity', '(I)V', [gravity]);
  if (padH || padV) call(r, tv, VIEW, 'setPadding', '(IIII)V', [dpToPx(r, padH), dpToPx(r, padV), dpToPx(r, padH), dpToPx(r, padV)]);
  if (bg) call(r, tv, VIEW, 'setBackground', `(${DRAWABLE})V`, [bg]);
  if (maxLines > 0) safeCall(r, tv, TEXTVIEW, 'setMaxLines', '(I)V', [maxLines]);
  return tv;
}
function makeButton(r, ctx, text, { bgColor = 0xff1a73e8, textColor = 0xffffffff, sizeSp = 13, padH = 12, padV = 6, radiusDp = 6, enabled = true, onClick = null } = {}) {
  const btn = r.allocate(BUTTON);
  call(r, btn, BUTTON, '<init>', `(${CTX})V`, [ctx], 'direct');
  call(r, btn, TEXTVIEW, 'setText', `(${CHARS})V`, [text]);
  safeCall(r, btn, TEXTVIEW, 'setAllCaps', '(Z)V', [0]);
  call(r, btn, TEXTVIEW, 'setTextSize', '(F)V', [floatBits(sizeSp)]);
  call(r, btn, TEXTVIEW, 'setTextColor', '(I)V', [textColor | 0]);
  call(r, btn, VIEW, 'setPadding', '(IIII)V', [dpToPx(r, padH), dpToPx(r, padV), dpToPx(r, padH), dpToPx(r, padV)]);
  call(r, btn, VIEW, 'setBackground', `(${DRAWABLE})V`, [makeRoundedDrawable(r, bgColor, radiusDp)]);
  call(r, btn, VIEW, 'setEnabled', '(Z)V', [enabled ? 1 : 0]);
  if (onClick) call(r, btn, VIEW, 'setOnClickListener', `(${CLICK})V`, [onClick]);
  return btn;
}
function makeLLP(r, w, h, weight = 0, margins = null, gravity = 0) {
  const lp = r.allocate(LLP);
  if (weight > 0) call(r, lp, LLP, '<init>', '(IIF)V', [w, h, floatBits(weight)], 'direct');
  else call(r, lp, LLP, '<init>', '(II)V', [w, h], 'direct');
  if (margins) safeCall(r, lp, 'Landroid/view/ViewGroup$MarginLayoutParams;', 'setMargins', '(IIII)V', margins.map(m => dpToPx(r, m)));
  if (gravity) r.storeField(r.object(lp).fields, `${LLP}->gravity:I`, gravity);
  return lp;
}
function makeSyntheticDrawable(r, ctx, { width = 160, height = 90, accentArgb = 0xff1a73e8, label = 'AD', sub = '' } = {}) {
  try {
    const argb8888 = safeCall(r, null, BITMAP_CONFIG, 'valueOf', `(${STR})${BITMAP_CONFIG}`, ['ARGB_8888'], 'static');
    if (nullish(argb8888)) return makeRoundedDrawable(r, accentArgb, 8);
    const bmp = call(r, null, BITMAP, 'createBitmap', `(II${BITMAP_CONFIG})${BITMAP}`, [width | 0, height | 0, argb8888], 'static');
    const canvas = r.allocate(CANVAS);
    call(r, canvas, CANVAS, '<init>', `(${BITMAP})V`, [bmp], 'direct');
    const bgPaint = r.allocate(PAINT);
    call(r, bgPaint, PAINT, '<init>', '()V', [], 'direct');
    call(r, bgPaint, PAINT, 'setColor', '(I)V', [accentArgb | 0]);
    call(r, canvas, CANVAS, 'drawRect', `(FFFF${PAINT})V`, [floatBits(0), floatBits(0), floatBits(width), floatBits(height), bgPaint]);
    const bandPaint = r.allocate(PAINT);
    call(r, bandPaint, PAINT, '<init>', '()V', [], 'direct');
    call(r, bandPaint, PAINT, 'setColor', '(I)V', [darkenColor(accentArgb, 0.72) | 0]);
    call(r, canvas, CANVAS, 'drawCircle', `(FFF${PAINT})V`, [floatBits(width * 0.85), floatBits(height * 0.2), floatBits(Math.min(width, height) * 0.45), bandPaint]);
    const textPaint = r.allocate(PAINT);
    call(r, textPaint, PAINT, '<init>', '()V', [], 'direct');
    call(r, textPaint, PAINT, 'setColor', '(I)V', [0xffffffff | 0]);
    call(r, textPaint, PAINT, 'setTextSize', '(F)V', [floatBits(Math.max(14, Math.round(height * 0.26)))]);
    call(r, canvas, CANVAS, 'drawText', `(${STR}FF${PAINT})V`, [label, floatBits(Math.round(width * 0.08)), floatBits(Math.round(height * 0.56)), textPaint]);
    if (sub) {
      call(r, textPaint, PAINT, 'setTextSize', '(F)V', [floatBits(Math.max(11, Math.round(height * 0.14)))]);
      call(r, canvas, CANVAS, 'drawText', `(${STR}FF${PAINT})V`, [sub, floatBits(Math.round(width * 0.08)), floatBits(Math.round(height * 0.78)), textPaint]);
    }
    const res = safeCall(r, ctx, CTX, 'getResources', '()Landroid/content/res/Resources;');
    const bd = r.allocate(BITMAP_DRAWABLE);
    if (!nullish(res)) call(r, bd, BITMAP_DRAWABLE, '<init>', `(Landroid/content/res/Resources;${BITMAP})V`, [res, bmp], 'direct');
    else call(r, bd, BITMAP_DRAWABLE, '<init>', `(${BITMAP})V`, [bmp], 'direct');
    return bd;
  } catch {
    return makeRoundedDrawable(r, accentArgb, 8);
  }
}

function resolveAdSizePx(r, ctx, adSizeRef) {
  const density = r.platform?.device?.density || 1;
  const screenW = Math.round((r.platform?.device?.widthDp || 411) * density);
  if (nullish(adSizeRef)) return { width: Math.min(screenW, Math.round(320 * density)), height: Math.round(50 * density), label: '320x50' };
  const wPx = safeCall(r, adSizeRef, AD_SIZE, 'getWidthInPixels', `(${CTX})I`, [ctx]) | 0;
  const hPx = safeCall(r, adSizeRef, AD_SIZE, 'getHeightInPixels', `(${CTX})I`, [ctx]) | 0;
  const wDp = safeCall(r, adSizeRef, AD_SIZE, 'getWidth', '()I') | 0;
  const hDp = safeCall(r, adSizeRef, AD_SIZE, 'getHeight', '()I') | 0;
  const width = wPx > 0 ? wPx : (wDp > 0 ? Math.round(wDp * density) : Math.min(screenW, Math.round(320 * density)));
  const height = hPx > 0 ? hPx : (hDp > 0 ? Math.round(hDp * density) : Math.round(50 * density));
  const label = strVal(r, safeCall(r, adSizeRef, AD_SIZE, 'toString', `()${STR}`)) || `${wDp || 320}x${hDp || 50}`;
  return { width, height, label };
}

function buildBannerView(r, engine, bannerState, plan) {
  const ctx = bannerState.context;
  const accent = parseHexColor(plan.creative.accentColor, 0xff1a73e8);
  const surface = lightenColor(accent, 0.90);
  const root = r.allocate(LINEAR);
  call(r, root, LINEAR, '<init>', `(${CTX})V`, [ctx], 'direct');
  call(r, root, LINEAR, 'setOrientation', '(I)V', [0]); // HORIZONTAL
  call(r, root, LINEAR, 'setGravity', '(I)V', [16]); // CENTER_VERTICAL
  call(r, root, VIEW, 'setPadding', '(IIII)V', [dpToPx(r, 8), dpToPx(r, 4), dpToPx(r, 8), dpToPx(r, 4)]);
  call(r, root, VIEW, 'setBackground', `(${DRAWABLE})V`, [makeRoundedDrawable(r, surface, 6, accent, 1)]);

  const clickHandler = makeClickListener(r, engine, runtime => fireBannerClick(runtime, engine, bannerState));
  call(r, root, VIEW, 'setOnClickListener', `(${CLICK})V`, [clickHandler]);

  if (plan.testBadge) {
    const badge = makeTextView(r, ctx, 'Ad', {
      sizeSp: 10, color: 0xffffffff, bold: true, padH: 5, padV: 2,
      bg: makeRoundedDrawable(r, accent, 4),
    });
    call(r, root, GROUP, 'addView', `(${VIEW}${VLP})V`, [badge, makeLLP(r, -2, -2, 0, [0, 0, 8, 0])]);
  }

  const col = r.allocate(LINEAR);
  call(r, col, LINEAR, '<init>', `(${CTX})V`, [ctx], 'direct');
  call(r, col, LINEAR, 'setOrientation', '(I)V', [1]); // VERTICAL
  const title = makeTextView(r, ctx, plan.creative.headline, { sizeSp: 12, color: 0xff1f1f1f, bold: true, maxLines: 1 });
  const sub = makeTextView(r, ctx, `${plan.creative.advertiser} · ${plan.adUnitId.split('/').pop() || 'test'}`, { sizeSp: 10, color: 0xff5f6368, maxLines: 1 });
  call(r, col, GROUP, 'addView', `(${VIEW}${VLP})V`, [title, makeLLP(r, -1, -2)]);
  call(r, col, GROUP, 'addView', `(${VIEW}${VLP})V`, [sub, makeLLP(r, -1, -2)]);
  call(r, root, GROUP, 'addView', `(${VIEW}${VLP})V`, [col, makeLLP(r, 0, -2, 1, [0, 0, 8, 0])]);

  const cta = makeButton(r, ctx, plan.creative.cta, {
    bgColor: accent, textColor: 0xffffffff, sizeSp: 11, padH: 10, padV: 4, radiusDp: 4, onClick: clickHandler,
  });
  call(r, root, GROUP, 'addView', `(${VIEW}${VLP})V`, [cta, makeLLP(r, -2, -2)]);
  return root;
}

// ---- Callbacks & Live Actions ----
function emitPaidEvent(r, engine, listenerRef, plan, format, adUnitId) {
  if (!plan.emitPaidEvent || nullish(listenerRef) || !r.dex.classes.has(AD_VALUE)) return;
  const valRef = makeAdValue(r, plan.paidPrecision, plan.paidCurrency, plan.paidMicros);
  engine.counters.paidEvents++;
  engine.counters.paidTotalMicros += plan.paidMicros;
  recordEvent(r, engine, {
    kind: 'paid', format, adUnitId,
    detail: `${plan.paidMicros} micros ${plan.paidCurrency} (precision ${plan.paidPrecision})`,
    paidMicros: plan.paidMicros, currency: plan.paidCurrency,
  });
  safeCall(r, listenerRef, PAID_LISTENER, 'onPaidEvent', `(${AD_VALUE})V`, [valRef]);
}

function fireBannerImpression(r, engine, bannerState) {
  if (!bannerState || bannerState.destroyed || !bannerState.loaded || bannerState.impressionFired) return;
  bannerState.impressionFired = true;
  engine.counters.impressions++;
  recordEvent(r, engine, { kind: 'impression', format: 'banner', adUnitId: bannerState.adUnitId, responseId: bannerState.responseId });
  if (bannerState.adListener) safeCall(r, bannerState.adListener, AD_LISTENER, 'onAdImpression', '()V');
  if (bannerState.lastPlan) emitPaidEvent(r, engine, bannerState.paidListener, bannerState.lastPlan, 'banner', bannerState.adUnitId);
}

function fireBannerClick(r, engine, bannerState, { swipe = false, openClose = true } = {}) {
  if (!bannerState || bannerState.destroyed || !bannerState.loaded) return;
  engine.counters.clicks++;
  recordEvent(r, engine, { kind: swipe ? 'swipe-click' : 'click', format: 'banner', adUnitId: bannerState.adUnitId, responseId: bannerState.responseId });
  if (bannerState.adListener) {
    if (swipe) safeCall(r, bannerState.adListener, AD_LISTENER, 'onAdSwipeGestureClicked', '()V');
    else safeCall(r, bannerState.adListener, AD_LISTENER, 'onAdClicked', '()V');
    if (openClose) {
      safeCall(r, bannerState.adListener, AD_LISTENER, 'onAdOpened', '()V');
      r.platform.queueTask(() => {
        if (!bannerState.destroyed && bannerState.adListener) {
          recordEvent(r, engine, { kind: 'closed', format: 'banner', adUnitId: bannerState.adUnitId });
          safeCall(r, bannerState.adListener, AD_LISTENER, 'onAdClosed', '()V');
        }
      }, 150, [bannerState.viewRef, bannerState.adListener]);
    }
  }
}

function fireNativeImpression(r, engine, nativeAdRef) {
  const st = engine.adObjects.get(nativeAdRef?.ref);
  if (!st || st.destroyed || st.impressionFired) return;
  st.impressionFired = true;
  engine.counters.impressions++;
  recordEvent(r, engine, { kind: 'impression', format: 'native', adUnitId: st.adUnitId, responseId: st.responseId });
  if (st.adListener) safeCall(r, st.adListener, AD_LISTENER, 'onAdImpression', '()V');
  if (st.plan) emitPaidEvent(r, engine, st.paidListener, st.plan, 'native', st.adUnitId);
}

function fireNativeClick(r, engine, nativeAdRef) {
  const st = engine.adObjects.get(nativeAdRef?.ref);
  if (!st || st.destroyed) return;
  engine.counters.clicks++;
  recordEvent(r, engine, { kind: 'click', format: 'native', adUnitId: st.adUnitId, responseId: st.responseId });
  if (st.adListener) {
    safeCall(r, st.adListener, AD_LISTENER, 'onAdClicked', '()V');
    safeCall(r, st.adListener, AD_LISTENER, 'onAdOpened', '()V');
    r.platform.queueTask(() => {
      if (!st.destroyed && st.adListener) safeCall(r, st.adListener, AD_LISTENER, 'onAdClosed', '()V');
    }, 150, [nativeAdRef, st.adListener]);
  }
}

// ---- Full-screen Ad Overlay (Interstitial, Rewarded, Rewarded Interstitial, App Open) ----
function showFullScreenAd(r, engine, adRef, activityRef, rewardListener) {
  const st = engine.adObjects.get(adRef?.ref);
  if (!st) return;
  const format = st.format;
  const cb = st.fullScreenCallback;

  // Resolve live show outcome (allows toggling show-fail AFTER load!).
  const livePlan = resolveAdPlan(engine.config, { format, adUnitId: st.adUnitId });
  const plan = { ...st.plan, showOutcome: livePlan.showOutcome, showError: livePlan.showError, countdownSec: livePlan.countdownSec, allowEarlySkip: livePlan.allowEarlySkip, grantRewardOnComplete: livePlan.grantRewardOnComplete, rewardAmount: livePlan.rewardAmount, rewardType: livePlan.rewardType };

  if (st.shown) {
    const err = AD_SHOW_ERRORS[1];
    recordEvent(r, engine, { kind: 'show-failed', format, adUnitId: st.adUnitId, detail: `code ${err.code} (${err.name})` });
    if (cb) safeCall(r, cb, FULL_SCREEN_CB, 'onAdFailedToShowFullScreenContent', `(${AD_ERROR})V`, [makeAdError(r, err.code, err.message, ADS_DOMAIN)]);
    return;
  }
  if (engine.activeFullscreen) {
    const err = AD_SHOW_ERRORS[2];
    recordEvent(r, engine, { kind: 'show-failed', format, adUnitId: st.adUnitId, detail: `code ${err.code} (another full-screen ad is showing)` });
    if (cb) safeCall(r, cb, FULL_SCREEN_CB, 'onAdFailedToShowFullScreenContent', `(${AD_ERROR})V`, [makeAdError(r, err.code, err.message, ADS_DOMAIN)]);
    return;
  }
  if (plan.showError) {
    st.shown = true;
    recordEvent(r, engine, { kind: 'show-failed', format, adUnitId: st.adUnitId, detail: `code ${plan.showError.code} (${plan.showError.name})` });
    if (cb) safeCall(r, cb, FULL_SCREEN_CB, 'onAdFailedToShowFullScreenContent', `(${AD_ERROR})V`, [makeAdError(r, plan.showError.code, plan.showError.message, plan.showError.domain)]);
    return;
  }

  const hostActivity = !nullish(activityRef) ? activityRef : r.activity;
  if (nullish(hostActivity)) {
    const err = AD_SHOW_ERRORS[3];
    recordEvent(r, engine, { kind: 'show-failed', format, adUnitId: st.adUnitId, detail: `code ${err.code} (${err.name})` });
    if (cb) safeCall(r, cb, FULL_SCREEN_CB, 'onAdFailedToShowFullScreenContent', `(${AD_ERROR})V`, [makeAdError(r, err.code, err.message, ADS_DOMAIN)]);
    return;
  }

  st.shown = true;
  const isRewarded = format === 'rewarded' || format === 'rewardedInterstitial';
  const accent = parseHexColor(st.creative.accentColor, 0xff1a73e8);
  const darkBg = 0xff111827 | 0;
  const cardBg = 0xff1f2937 | 0;

  // Build full-screen modal root extending FrameLayout with Back-key interception.
  const overlayRoot = r.allocate(LAB_OVERLAY_ROOT);
  call(r, overlayRoot, FRAME, '<init>', `(${CTX})V`, [hostActivity], 'direct');
  call(r, overlayRoot, VIEW, 'setBackgroundColor', '(I)V', [darkBg]);
  call(r, overlayRoot, VIEW, 'setClickable', '(Z)V', [1]);

  const container = r.allocate(LINEAR);
  call(r, container, LINEAR, '<init>', `(${CTX})V`, [hostActivity], 'direct');
  call(r, container, LINEAR, 'setOrientation', '(I)V', [1]); // VERTICAL
  call(r, container, VIEW, 'setPadding', '(IIII)V', [dpToPx(r, 16), dpToPx(r, 32), dpToPx(r, 16), dpToPx(r, 24)]);

  // Top bar: badge + countdown + close/skip button
  const topBar = r.allocate(LINEAR);
  call(r, topBar, LINEAR, '<init>', `(${CTX})V`, [hostActivity], 'direct');
  call(r, topBar, LINEAR, 'setOrientation', '(I)V', [0]);
  call(r, topBar, LINEAR, 'setGravity', '(I)V', [16]);

  const pillText = plan.testBadge ? `Test Ad · ${AD_FORMAT_LABELS[format] ?? format}` : (AD_FORMAT_LABELS[format] ?? format);
  const pill = makeTextView(r, hostActivity, pillText, {
    sizeSp: 11, color: 0xffffffff, bold: true, padH: 8, padV: 4,
    bg: makeRoundedDrawable(r, accent, 12),
  });
  call(r, topBar, GROUP, 'addView', `(${VIEW}${VLP})V`, [pill, makeLLP(r, -2, -2, 0, [0, 0, 8, 0])]);

  const initialSec = Math.max(0, plan.countdownSec | 0);
  const countdownText = initialSec > 0
    ? (isRewarded ? `Reward in ${initialSec} s` : `Close in ${initialSec} s`)
    : (isRewarded ? 'Reward ready' : 'Ready to close');
  const countdownLabel = makeTextView(r, hostActivity, countdownText, { sizeSp: 12, color: 0xffd1d5db });
  call(r, topBar, GROUP, 'addView', `(${VIEW}${VLP})V`, [countdownLabel, makeLLP(r, 0, -2, 1, [0, 0, 8, 0])]);

  const fs = {
    adRef,
    hostActivity,
    state: st,
    format,
    isRewarded,
    plan,
    overlayRoot,
    container,
    topBar,
    card: null,
    windowManager: null,
    rewardListener,
    closeBtn: null,
    countdownLabel,
    ctaBtn: null,
    countdownLeft: initialSec,
    rewardGranted: false,
    dismissed: false,
    timerId: 0,
    grantReward: null,
    dismiss: null,
  };
  engine.activeFullscreen = fs;

  const grantReward = rt => {
    if (!fs.isRewarded || fs.rewardGranted || fs.dismissed) return;
    fs.rewardGranted = true;
    engine.counters.rewards++;
    const rewardRef = rt.makeObject(LAB_REWARD_ITEM);
    rt.object(rewardRef)._amount = plan.rewardAmount | 0;
    rt.object(rewardRef)._type = plan.rewardType || 'coins';
    st.rewardItemRef = rewardRef;
    recordEvent(rt, engine, {
      kind: 'reward', format, adUnitId: st.adUnitId,
      detail: `${plan.rewardAmount} ${plan.rewardType}`,
      amount: plan.rewardAmount, rewardType: plan.rewardType,
    });
    safeCall(rt, countdownLabel, TEXTVIEW, 'setText', `(${CHARS})V`, [`Reward granted: ${plan.rewardAmount} ${plan.rewardType}`]);
    if (fs.closeBtn) {
      safeCall(rt, fs.closeBtn, TEXTVIEW, 'setText', `(${CHARS})V`, ['Close']);
      safeCall(rt, fs.closeBtn, VIEW, 'setEnabled', '(Z)V', [1]);
    }
    if (fs.rewardListener) safeCall(rt, fs.rewardListener, REWARD_LISTENER, 'onUserEarnedReward', `(${REWARD_ITEM})V`, [rewardRef]);
    rt.platform.requestDraw?.(rt, overlayRoot);
  };
  fs.grantReward = grantReward;

  const dismiss = rt => {
    if (fs.dismissed) return;
    fs.dismissed = true;
    fs.timerId++;
    engine.backHandlers.delete(overlayRoot.ref);
    if (engine.activeFullscreen === fs) engine.activeFullscreen = null;
    if (fs.windowManager) safeCall(rt, fs.windowManager, WM, 'removeView', `(${VIEW})V`, [overlayRoot]);
    recordEvent(rt, engine, { kind: 'dismissed', format, adUnitId: st.adUnitId, rewardGranted: fs.rewardGranted });
    if (cb) safeCall(rt, cb, FULL_SCREEN_CB, 'onAdDismissedFullScreenContent', '()V');
    if (rt.root) rt.platform.requestDraw?.(rt, rt.root);
  };
  fs.dismiss = dismiss;

  const canCloseNow = () => fs.countdownLeft <= 0 || (isRewarded && plan.allowEarlySkip);
  const closeLabel = initialSec <= 0 ? (format === 'appOpen' ? 'Continue to app' : 'Close')
    : (isRewarded && plan.allowEarlySkip ? 'Skip (no reward)' : `Close (${initialSec}s)`);
  const closeClick = makeClickListener(r, engine, rt => {
    if (!canCloseNow()) return;
    dismiss(rt);
  });
  const closeBtn = makeButton(r, hostActivity, closeLabel, {
    bgColor: 0xff374151, textColor: 0xffffffff, sizeSp: 12, padH: 10, padV: 6, radiusDp: 6,
    enabled: canCloseNow(), onClick: closeClick,
  });
  fs.closeBtn = closeBtn;
  call(r, topBar, GROUP, 'addView', `(${VIEW}${VLP})V`, [closeBtn, makeLLP(r, -2, -2)]);
  call(r, container, GROUP, 'addView', `(${VIEW}${VLP})V`, [topBar, makeLLP(r, -1, -2, 0, [0, 0, 0, 20])]);

  // Center creative card
  const card = r.allocate(LINEAR);
  fs.card = card;
  call(r, card, LINEAR, '<init>', `(${CTX})V`, [hostActivity], 'direct');
  call(r, card, LINEAR, 'setOrientation', '(I)V', [1]);
  call(r, card, LINEAR, 'setGravity', '(I)V', [17]); // CENTER
  call(r, card, VIEW, 'setPadding', '(IIII)V', [dpToPx(r, 20), dpToPx(r, 24), dpToPx(r, 20), dpToPx(r, 24)]);
  call(r, card, VIEW, 'setBackground', `(${DRAWABLE})V`, [makeRoundedDrawable(r, cardBg, 14, accent, 2)]);

  const formatTag = makeTextView(r, hostActivity, `${st.creative.advertiser} · ${st.adUnitId}`, { sizeSp: 11, color: 0xff9ca3af, gravity: 17 });
  call(r, card, GROUP, 'addView', `(${VIEW}${VLP})V`, [formatTag, makeLLP(r, -1, -2, 0, [0, 0, 0, 12])]);

  const headline = makeTextView(r, hostActivity, st.creative.headline, { sizeSp: 22, color: 0xffffffff, bold: true, gravity: 17 });
  call(r, card, GROUP, 'addView', `(${VIEW}${VLP})V`, [headline, makeLLP(r, -1, -2, 0, [0, 0, 0, 10])]);

  const body = makeTextView(r, hostActivity, st.creative.body, { sizeSp: 14, color: 0xffd1d5db, gravity: 17 });
  call(r, card, GROUP, 'addView', `(${VIEW}${VLP})V`, [body, makeLLP(r, -1, -2, 0, [0, 0, 0, 20])]);

  const ctaClick = makeClickListener(r, engine, rt => {
    engine.counters.clicks++;
    recordEvent(rt, engine, { kind: 'click', format, adUnitId: st.adUnitId, responseId: st.responseId });
    if (cb) safeCall(rt, cb, FULL_SCREEN_CB, 'onAdClicked', '()V');
    safeCall(rt, ctaBtn, TEXTVIEW, 'setText', `(${CHARS})V`, [`${st.creative.cta} ✓`]);
    rt.platform.requestDraw?.(rt, overlayRoot);
  });
  const ctaBtn = makeButton(r, hostActivity, st.creative.cta, {
    bgColor: accent, textColor: 0xffffffff, sizeSp: 15, padH: 24, padV: 12, radiusDp: 8, onClick: ctaClick,
  });
  fs.ctaBtn = ctaBtn;
  call(r, card, GROUP, 'addView', `(${VIEW}${VLP})V`, [ctaBtn, makeLLP(r, -2, -2, 0, [0, 0, 0, 8])]);

  call(r, container, GROUP, 'addView', `(${VIEW}${VLP})V`, [card, makeLLP(r, -1, 0, 1, [0, 8, 0, 16])]);

  // Footer: AdChoices & Response ID
  const footer = makeTextView(r, hostActivity, `AdChoices · ${st.responseId} · ${plan.paidMicros} μ${plan.paidCurrency}`, { sizeSp: 11, color: 0xff9ca3af, gravity: 17 });
  call(r, container, GROUP, 'addView', `(${VIEW}${VLP})V`, [footer, makeLLP(r, -1, -2)]);

  const flp = r.allocate(FLP);
  call(r, flp, FLP, '<init>', '(II)V', [-1, -1], 'direct');
  call(r, overlayRoot, GROUP, 'addView', `(${VIEW}${VLP})V`, [container, flp]);

  // Intercept hardware/system Back key while overlay is active
  engine.backHandlers.set(overlayRoot.ref, (rt, keyEvent) => {
    const code = safeCall(rt, keyEvent, KEYEVENT, 'getKeyCode', '()I') | 0;
    const action = safeCall(rt, keyEvent, KEYEVENT, 'getAction', '()I') | 0;
    if (code !== 4) return false; // KEYCODE_BACK
    if (action === 1) { // ACTION_UP
      if (canCloseNow()) dismiss(rt);
      else recordEvent(rt, engine, { kind: 'back-blocked', format, adUnitId: st.adUnitId, detail: `${fs.countdownLeft}s remaining` });
    }
    return true;
  });

  // Attach full-screen overlay through real WindowManager
  const wm = call(r, hostActivity, CTX, 'getSystemService', `(${STR})${OBJ}`, ['window']);
  fs.windowManager = wm;
  const wmlp = r.allocate(WMLP);
  call(r, wmlp, WMLP, '<init>', '(IIIII)V', [-1, -1, 2, 0, -3], 'direct');
  call(r, wm, WM, 'addView', `(${VIEW}${VLP})V`, [overlayRoot, wmlp]);

  // Deliver Google Mobile Ads callbacks in authentic order
  recordEvent(r, engine, { kind: 'showed', format, adUnitId: st.adUnitId, responseId: st.responseId });
  if (cb) safeCall(r, cb, FULL_SCREEN_CB, 'onAdShowedFullScreenContent', '()V');
  if (plan.autoImpression) {
    engine.counters.impressions++;
    recordEvent(r, engine, { kind: 'impression', format, adUnitId: st.adUnitId, responseId: st.responseId });
    if (cb) safeCall(r, cb, FULL_SCREEN_CB, 'onAdImpression', '()V');
    emitPaidEvent(r, engine, st.paidListener, plan, format, st.adUnitId);
  }

  // Countdown tick loop on VM clock
  const token = ++fs.timerId;
  const scheduleTick = () => {
    if (fs.dismissed || fs.timerId !== token) return;
    if (fs.countdownLeft <= 0) {
      if (isRewarded && plan.grantRewardOnComplete) grantReward(r);
      else {
        safeCall(r, countdownLabel, TEXTVIEW, 'setText', `(${CHARS})V`, [format === 'appOpen' ? 'Ready to continue' : 'You can close now']);
        safeCall(r, closeBtn, TEXTVIEW, 'setText', `(${CHARS})V`, [format === 'appOpen' ? 'Continue to app' : 'Close']);
        safeCall(r, closeBtn, VIEW, 'setEnabled', '(Z)V', [1]);
        r.platform.requestDraw?.(r, overlayRoot);
      }
      return;
    }
    r.platform.queueTask(() => {
      if (fs.dismissed || fs.timerId !== token) return;
      fs.countdownLeft = Math.max(0, fs.countdownLeft - 1);
      if (fs.countdownLeft > 0) {
        safeCall(r, countdownLabel, TEXTVIEW, 'setText', `(${CHARS})V`, [isRewarded ? `Reward in ${fs.countdownLeft} s` : `Close in ${fs.countdownLeft} s`]);
        if (!isRewarded || !plan.allowEarlySkip) safeCall(r, closeBtn, TEXTVIEW, 'setText', `(${CHARS})V`, [`Close (${fs.countdownLeft}s)`]);
        r.platform.requestDraw?.(r, overlayRoot);
        scheduleTick();
      } else {
        scheduleTick();
      }
    }, 1000, [overlayRoot, adRef]);
  };
  scheduleTick();
}

// ---- Ad Inspector Interactive Overlay ----
function openAdInspectorOverlay(r, engine, ctxRef, listenerRef) {
  const errKey = engine.config.sdk.adInspectorError;
  if (errKey && errKey !== 'none') {
    const err = AD_INSPECTOR_ERRORS[errKey] ?? AD_INSPECTOR_ERRORS[0];
    recordEvent(r, engine, { kind: 'inspector-error', detail: `code ${err.code} (${err.name})` });
    r.platform.queueTask(() => {
      if (!nullish(listenerRef)) safeCall(r, listenerRef, INSPECTOR_LISTENER, 'onAdInspectorClosed', `(${INSPECTOR_ERROR})V`, [makeInspectorError(r, err.code, err.message)]);
    }, 50, [listenerRef]);
    return;
  }
  const hostActivity = !nullish(ctxRef) && r.isSubtype(r.typeOf(ctxRef), ACT) ? ctxRef : r.activity;
  if (nullish(hostActivity)) {
    if (!nullish(listenerRef)) r.platform.queueTask(() => safeCall(r, listenerRef, INSPECTOR_LISTENER, 'onAdInspectorClosed', `(${INSPECTOR_ERROR})V`, [null]), 50, [listenerRef]);
    return;
  }
  if (engine.activeInspector) {
    const err = AD_INSPECTOR_ERRORS[3];
    recordEvent(r, engine, { kind: 'inspector-error', detail: `code ${err.code} (${err.name})` });
    if (!nullish(listenerRef)) r.platform.queueTask(() => safeCall(r, listenerRef, INSPECTOR_LISTENER, 'onAdInspectorClosed', `(${INSPECTOR_ERROR})V`, [makeInspectorError(r, err.code, err.message)]), 50, [listenerRef]);
    return;
  }
  const inspector = { overlayRoot: null, wm: null, listenerRef: nullish(listenerRef) ? null : listenerRef };
  engine.activeInspector = inspector;
  const overlayRoot = r.allocate(LAB_OVERLAY_ROOT);
  inspector.overlayRoot = overlayRoot;
  call(r, overlayRoot, FRAME, '<init>', `(${CTX})V`, [hostActivity], 'direct');
  call(r, overlayRoot, VIEW, 'setBackgroundColor', '(I)V', [0xff0f172a | 0]);
  call(r, overlayRoot, VIEW, 'setClickable', '(Z)V', [1]);

  const col = r.allocate(LINEAR);
  call(r, col, LINEAR, '<init>', `(${CTX})V`, [hostActivity], 'direct');
  call(r, col, LINEAR, 'setOrientation', '(I)V', [1]);
  call(r, col, VIEW, 'setPadding', '(IIII)V', [dpToPx(r, 16), dpToPx(r, 32), dpToPx(r, 16), dpToPx(r, 20)]);

  let closed = false;
  const close = rt => {
    if (closed) return;
    closed = true;
    const listener = inspector.listenerRef;
    const root = inspector.overlayRoot;
    const windowMgr = inspector.wm;
    if (engine.activeInspector === inspector) engine.activeInspector = null;
    if (root) engine.backHandlers.delete(root.ref);
    if (windowMgr && root) safeCall(rt, windowMgr, WM, 'removeView', `(${VIEW})V`, [root]);
    recordEvent(rt, engine, { kind: 'inspector-closed', detail: 'OK' });
    if (!nullish(listener)) safeCall(rt, listener, INSPECTOR_LISTENER, 'onAdInspectorClosed', `(${INSPECTOR_ERROR})V`, [null]);
    if (rt.root) rt.platform.requestDraw?.(rt, rt.root);
  };
  engine.backHandlers.set(overlayRoot.ref, (rt, ev) => {
    if ((safeCall(rt, ev, KEYEVENT, 'getKeyCode', '()I') | 0) !== 4) return false;
    if ((safeCall(rt, ev, KEYEVENT, 'getAction', '()I') | 0) === 1) close(rt);
    return true;
  });

  const head = r.allocate(LINEAR);
  call(r, head, LINEAR, '<init>', `(${CTX})V`, [hostActivity], 'direct');
  call(r, head, LINEAR, 'setOrientation', '(I)V', [0]);
  call(r, head, LINEAR, 'setGravity', '(I)V', [16]);
  call(r, head, GROUP, 'addView', `(${VIEW}${VLP})V`, [makeTextView(r, hostActivity, 'Ad Inspector (Test Engine)', { sizeSp: 16, color: 0xffffffff, bold: true }), makeLLP(r, 0, -2, 1)]);
  call(r, head, GROUP, 'addView', `(${VIEW}${VLP})V`, [makeButton(r, hostActivity, 'Close', { bgColor: 0xff334155, onClick: makeClickListener(r, engine, close) }), makeLLP(r, -2, -2)]);
  call(r, col, GROUP, 'addView', `(${VIEW}${VLP})V`, [head, makeLLP(r, -1, -2, 0, [0, 0, 0, 16])]);

  const lines = [
    `App ID: ${engine.appId || '(not set in manifest)'}`,
    `Initialized: ${engine.initialized ? engine.config.sdk.initState : 'no'}`,
    `Preset: ${engine.config.preset} · Fill rate: ${engine.config.defaults.fillRate}%`,
    `Advertising ID: ${engine.config.sdk.limitAdTracking ? '00000000-0000-0000-0000-000000000000 (limited)' : engine.config.sdk.adId}`,
    `Totals: ${engine.counters.loads} loads · ${engine.counters.fills} fills · ${engine.counters.failures} failures · ${engine.counters.impressions} impr · ${engine.counters.clicks} clicks · ${engine.counters.rewards} rewards`,
    '',
    'Detected Ad Units:',
    ...[...engine.unitStats.values()].map(u => `• [${u.format}] ${u.adUnitId} (${u.fills}/${u.loads} filled)`),
  ];
  call(r, col, GROUP, 'addView', `(${VIEW}${VLP})V`, [makeTextView(r, hostActivity, lines.join('\n'), { sizeSp: 12, color: 0xffe2e8f0 }), makeLLP(r, -1, -2)]);

  const flp = r.allocate(FLP);
  call(r, flp, FLP, '<init>', '(II)V', [-1, -1], 'direct');
  call(r, overlayRoot, GROUP, 'addView', `(${VIEW}${VLP})V`, [col, flp]);
  const wm = call(r, hostActivity, CTX, 'getSystemService', `(${STR})${OBJ}`, ['window']);
  inspector.wm = wm;
  const wmlp = r.allocate(WMLP);
  call(r, wmlp, WMLP, '<init>', '(IIIII)V', [-1, -1, 2, 0, -3], 'direct');
  call(r, wm, WM, 'addView', `(${VIEW}${VLP})V`, [overlayRoot, wmlp]);
  recordEvent(r, engine, { kind: 'inspector-opened', detail: `${engine.unitStats.size} units` });
}

// ---- Build Native Ad instance ----
function createLabNativeAd(r, engine, ctx, adUnitId, plan, adListener) {
  const adRef = r.makeObject(LAB_NATIVE_AD);
  const accent = parseHexColor(plan.creative.accentColor, 0xff1a73e8);
  const responseId = `lab-native-${++engine.seq}`;
  const responseInfoRef = makeResponseInfo(r, engine, { responseId, adapterName: plan.adapterName, adSourceName: plan.adSourceName, latencyMs: plan.latencyMs, format: 'native' });

  const iconDrawable = makeSyntheticDrawable(r, ctx, { width: 96, height: 96, accentArgb: accent, label: 'AD' });
  const iconRef = r.makeObject(LAB_NATIVE_IMAGE);
  Object.assign(r.object(iconRef), { _drawable: iconDrawable, _uri: null, _scale: 1.0 });

  const aspect = plan.creative.aspectRatio || 1.78;
  const mediaW = 360, mediaH = Math.max(100, Math.round(mediaW / aspect));
  const mediaDrawable = makeSyntheticDrawable(r, ctx, { width: mediaW, height: mediaH, accentArgb: accent, label: plan.creative.headline.slice(0, 22), sub: plan.creative.advertiser });
  const mediaImgRef = r.makeObject(LAB_NATIVE_IMAGE);
  Object.assign(r.object(mediaImgRef), { _drawable: mediaDrawable, _uri: null, _scale: 1.0 });

  const mediaContentRef = r.makeObject(LAB_MEDIA_CONTENT);
  let videoController = null;
  if (r.dex.classes.has(VIDEO_CONTROLLER)) {
    videoController = r.allocate(VIDEO_CONTROLLER);
    safeCall(r, videoController, VIDEO_CONTROLLER, '<init>', '()V', [], 'direct');
  }
  Object.assign(r.object(mediaContentRef), { _aspectRatio: aspect, _mainImage: mediaDrawable, _videoController: videoController });

  const choicesRef = r.makeObject(LAB_AD_CHOICES_INFO);
  Object.assign(r.object(choicesRef), { _text: 'AdChoices', _images: makeArrayList(r, [iconRef]) });

  const muteReasons = ['Ad covered content', 'Not interested in this ad', 'Seen this ad multiple times'].map(desc => {
    const m = r.makeObject(LAB_MUTE_REASON);
    r.object(m)._description = desc;
    return m;
  });

  const st = {
    ref: adRef,
    format: 'native',
    adUnitId,
    plan,
    creative: plan.creative,
    responseId,
    responseInfoRef,
    adListener,
    paidListener: null,
    muteListener: null,
    iconRef,
    imagesListRef: makeArrayList(r, [mediaImgRef]),
    mediaContentRef,
    adChoicesInfoRef: choicesRef,
    muteReasonsRef: makeArrayList(r, muteReasons),
    extrasRef: r.platform.bundle(r),
    placementId: 0n,
    impressionFired: false,
    destroyed: false,
  };
  engine.adObjects.set(adRef.ref, st);
  engine.activeNativeRef = adRef;
  return adRef;
}

// ---- Core load executor shared by Interstitial, Rewarded, RewardedInterstitial, AppOpen ----
function loadFullScreenFormat(r, engine, { format, adUnitId, requestRef, callbackRef, labClass }) {
  const unit = strVal(r, adUnitId);
  const key = `${format}|${unit}`;
  const attemptIndex = engine.attempts.get(key) ?? 0;
  engine.attempts.set(key, attemptIndex + 1);
  const plan = resolveAdPlan(engine.config, { format, adUnitId: unit, consumedOnce: engine.consumedOnce, attemptIndex });
  if (plan.ruleId && plan.ruleOnce) engine.consumedOnce.add(plan.ruleId);

  engine.counters.loads++;
  touchUnit(engine, unit, format, 'loads');
  const reqSummary = extractRequestSummary(r, requestRef);
  recordEvent(r, engine, { kind: 'load', format, adUnitId: unit, detail: plan.fill ? `filling in ${plan.latencyMs} ms` : `failing (${plan.error.code}) in ${plan.latencyMs} ms`, request: reqSummary });

  r.platform.queueTask(() => {
    if (!engine.config.enabled) return;
    if (!plan.fill) {
      engine.counters.failures++;
      touchUnit(engine, unit, format, 'failures');
      const respRef = makeResponseInfo(r, engine, { responseId: `lab-err-${++engine.seq}`, adapterName: plan.adapterName, adSourceName: plan.adSourceName, latencyMs: plan.latencyMs, errorRef: makeAdError(r, plan.error.code, plan.error.message, plan.error.domain), format });
      const errRef = makeLoadAdError(r, plan.error.code, plan.error.message, plan.error.domain, respRef);
      recordEvent(r, engine, { kind: 'failed', format, adUnitId: unit, detail: `code ${plan.error.code} · ${plan.error.message}` });
      if (!nullish(callbackRef)) safeCall(r, callbackRef, AD_LOAD_CB, 'onAdFailedToLoad', `(${LOAD_AD_ERROR})V`, [errRef]);
      return;
    }
    engine.counters.fills++;
    touchUnit(engine, unit, format, 'fills');
    const adRef = r.makeObject(labClass);
    const responseId = `lab-${format}-${++engine.seq}`;
    const responseInfoRef = makeResponseInfo(r, engine, { responseId, adapterName: plan.adapterName, adSourceName: plan.adSourceName, latencyMs: plan.latencyMs, format });
    let rewardItemRef = null;
    if (format === 'rewarded' || format === 'rewardedInterstitial') {
      rewardItemRef = r.makeObject(LAB_REWARD_ITEM);
      r.object(rewardItemRef)._amount = plan.rewardAmount | 0;
      r.object(rewardItemRef)._type = plan.rewardType || 'coins';
    }
    engine.adObjects.set(adRef.ref, {
      ref: adRef,
      format,
      adUnitId: unit,
      plan,
      creative: plan.creative,
      responseId,
      responseInfoRef,
      rewardItemRef,
      adMetadataRef: r.platform.bundle(r),
      fullScreenCallback: null,
      paidListener: null,
      appEventListener: null,
      metadataListener: null,
      placementId: 0n,
      shown: false,
    });
    engine.lastLoadedByFormat[format] = adRef;
    recordEvent(r, engine, { kind: 'loaded', format, adUnitId: unit, responseId, detail: `${plan.latencyMs} ms` });
    if (!nullish(callbackRef)) safeCall(r, callbackRef, AD_LOAD_CB, 'onAdLoaded', `(${OBJ})V`, [adRef]);
  }, plan.latencyMs, [callbackRef]);
}

// ---- Parse XML attributes on <com.google.android.gms.ads.AdView ads:adSize="..." ads:adUnitId="..."/> ----
function readAdViewAttributes(r, attrsRef) {
  if (nullish(attrsRef)) return {};
  const out = {};
  const count = safeCall(r, attrsRef, ATTRS, 'getAttributeCount', '()I') | 0;
  for (let i = 0; i < count; i++) {
    const name = strVal(r, safeCall(r, attrsRef, ATTRS, 'getAttributeName', `(I)${STR}`, [i]));
    if (name === 'adUnitId' || name === 'adSize' || name === 'adSizes') {
      out[name] = strVal(r, safeCall(r, attrsRef, ATTRS, 'getAttributeValue', `(I)${STR}`, [i]));
    }
  }
  return out;
}
function parseAdSizeName(r, name) {
  if (!name || !r.dex.classes.has(AD_SIZE)) return null;
  const upper = name.trim().toUpperCase();
  const presets = { BANNER: [320, 50], FULL_BANNER: [468, 60], LARGE_BANNER: [320, 100], LEADERBOARD: [728, 90], MEDIUM_RECTANGLE: [300, 250], SMART_BANNER: [320, 50] };
  const dims = presets[upper] ?? (/^(\d+)x(\d+)$/i.exec(upper)?.slice(1).map(Number) ?? null);
  if (!dims) return null;
  const ref = r.allocate(AD_SIZE);
  call(r, ref, AD_SIZE, '<init>', '(II)V', [dims[0] | 0, dims[1] | 0], 'direct');
  return ref;
}

// ---- Install/Uninstall Public SDK Method Interceptors ----
function buildInterceptors(runtime, engine) {
  const classes = runtime.dex.classes;
  const map = new Map();
  const hook = (owner, sigKey, fn) => {
    const cls = classes.get(owner);
    if (!cls) return;
    if (!cls.hasMethod(sigKey)) return;
    map.set(`${owner}->${sigKey}`, fn);
  };

  // ---- MobileAdsInitProvider ----
  hook(INIT_PROVIDER, 'onCreate()Z', () => 1);
  hook(INIT_PROVIDER, 'attachInfo(Landroid/content/Context;Landroid/content/pm/ProviderInfo;)V', () => undefined);

  // ---- MobileAds ----
  const runInitialize = (r, ctx, listenerRef) => {
    engine.counters.inits++;
    const sdk = engine.config.sdk;
    const isTimeout = sdk.initState === 'TIMEOUT';
    const ready = sdk.initState === 'READY';
    const latencyMs = isTimeout ? Math.max(sdk.initLatencyMs, 10000) : sdk.initLatencyMs;
    const desc = isTimeout ? (sdk.initDescription || 'Timeout.') : (sdk.initDescription || (ready ? '' : 'Adapter not ready.'));
    recordEvent(r, engine, { kind: 'init-start', detail: `${sdk.initState} (${latencyMs} ms)` });

    r.platform.queueTask(() => {
      if (!engine.config.enabled) return;
      const entries = [];
      const mainAdapter = r.makeObject(LAB_ADAPTER_STATUS);
      Object.assign(r.object(mainAdapter), {
        _stateRef: adapterStateEnum(r, ready),
        _description: desc,
        _latency: latencyMs | 0,
      });
      entries.push(['com.google.android.gms.ads.MobileAds', mainAdapter]);
      if (sdk.extraAdapter) {
        const extra = r.makeObject(LAB_ADAPTER_STATUS);
        const extraReady = sdk.extraAdapterState === 'READY';
        Object.assign(r.object(extra), {
          _stateRef: adapterStateEnum(r, extraReady),
          _description: extraReady ? '' : 'Simulated mediation adapter not ready.',
          _latency: Math.min(latencyMs, 250) | 0,
        });
        entries.push([sdk.extraAdapterName || 'com.google.ads.mediation.TestMediationAdapter', extra]);
      }
      const statusRef = r.makeObject(LAB_INIT_STATUS);
      r.object(statusRef)._adapterMap = makeHashMap(r, entries);
      engine.initialized = true;
      engine.initStatusRef = statusRef;
      engine.initStatusSummary = { state: ready ? 'READY' : 'NOT_READY', latencyMs, description: desc, adapters: entries.length };
      recordEvent(r, engine, { kind: 'init-complete', detail: `${ready ? 'READY' : 'NOT_READY'} · ${latencyMs} ms${desc ? ` · ${desc}` : ''}` });
      if (!nullish(listenerRef)) safeCall(r, listenerRef, INIT_LISTENER, 'onInitializationComplete', `(${INIT_STATUS})V`, [statusRef]);
    }, latencyMs, [listenerRef]);
  };

  hook(MOBILE_ADS, `initialize(${CTX})V`, (r, _d, [ctx]) => { runInitialize(r, ctx, null); });
  hook(MOBILE_ADS, `initialize(${CTX}${INIT_LISTENER})V`, (r, _d, [ctx, listener]) => { runInitialize(r, ctx, listener); });
  hook(MOBILE_ADS, `getInitializationStatus()${INIT_STATUS}`, () => engine.initStatusRef);
  hook(MOBILE_ADS, `setRequestConfiguration(${REQ_CONFIG})V`, (r, _d, [cfgRef]) => {
    engine.requestConfigRef = nullish(cfgRef) ? null : cfgRef;
    if (!nullish(cfgRef)) {
      const tagChild = safeCall(r, cfgRef, REQ_CONFIG, 'getTagForChildDirectedTreatment', '()I') | 0;
      const tagAge = safeCall(r, cfgRef, REQ_CONFIG, 'getTagForUnderAgeOfConsent', '()I') | 0;
      const rating = safeCall(r, cfgRef, REQ_CONFIG, 'getMaxAdContentRating', `()${STR}`);
      const idsList = safeCall(r, cfgRef, REQ_CONFIG, 'getTestDeviceIds', `()${LIST}`);
      let testDeviceIds = [];
      if (!nullish(idsList)) {
        const arr = safeCall(r, idsList, LIST, 'toArray', `()[${OBJ}`);
        const els = r.object(arr)?.elements;
        if (Array.isArray(els)) testDeviceIds = els.map(x => strVal(r, x)).filter(Boolean);
      }
      Object.assign(engine.requestConfigSummary, {
        tagForChildDirectedTreatment: tagChild,
        tagForUnderAgeOfConsent: tagAge,
        maxAdContentRating: nullish(rating) ? null : strVal(r, rating),
        testDeviceIds,
      });
      recordEvent(r, engine, { kind: 'request-config', detail: `rating=${engine.requestConfigSummary.maxAdContentRating ?? 'unset'} testDevices=${testDeviceIds.length}` });
    }
  });
  hook(MOBILE_ADS, `getRequestConfiguration()${REQ_CONFIG}`, (r) => {
    if (engine.requestConfigRef) return engine.requestConfigRef;
    if (r.dex.classes.has(`${ADS}RequestConfiguration$Builder;`)) {
      const b = r.allocate(`${ADS}RequestConfiguration$Builder;`);
      call(r, b, `${ADS}RequestConfiguration$Builder;`, '<init>', '()V', [], 'direct');
      engine.requestConfigRef = call(r, b, `${ADS}RequestConfiguration$Builder;`, 'build', `()${REQ_CONFIG}`);
    }
    return engine.requestConfigRef;
  });
  hook(MOBILE_ADS, 'setAppVolume(F)V', (r, _d, [bits]) => {
    const dv = new DataView(new ArrayBuffer(4)); dv.setInt32(0, bits | 0, true);
    engine.requestConfigSummary.appVolume = Math.round(dv.getFloat32(0, true) * 100) / 100;
    recordEvent(r, engine, { kind: 'app-volume', detail: String(engine.requestConfigSummary.appVolume) });
  });
  hook(MOBILE_ADS, 'setAppMuted(Z)V', (r, _d, [muted]) => {
    engine.requestConfigSummary.appMuted = !!muted;
    recordEvent(r, engine, { kind: 'app-muted', detail: String(!!muted) });
  });
  hook(MOBILE_ADS, `getVersion()${VERSION_INFO}`, (r) => {
    const ref = r.allocate(VERSION_INFO);
    call(r, ref, VERSION_INFO, '<init>', '(III)V', [25, 5, 0], 'direct');
    return ref;
  });
  hook(MOBILE_ADS, `openAdInspector(${CTX}${INSPECTOR_LISTENER})V`, (r, _d, [ctx, listener]) => { openAdInspectorOverlay(r, engine, ctx, listener); });
  hook(MOBILE_ADS, `openDebugMenu(${CTX}${STR})V`, (r, _d, [ctx]) => { openAdInspectorOverlay(r, engine, ctx, null); });
  hook(MOBILE_ADS, `disableMediationAdapterInitialization(${CTX})V`, (r) => { recordEvent(r, engine, { kind: 'mediation-disabled' }); });
  hook(MOBILE_ADS, 'registerWebView(Landroid/webkit/WebView;)V', () => {});

  // ---- BaseAdView / AdView / AdManagerAdView ----
  const initBanner = (r, self, ctx, attrsRef = null) => {
    if (!nullish(attrsRef)) call(r, self, GROUP, '<init>', `(${CTX}${ATTRS})V`, [ctx, attrsRef], 'direct');
    else call(r, self, GROUP, '<init>', `(${CTX})V`, [ctx], 'direct');
    const parsed = readAdViewAttributes(r, attrsRef);
    const adSize = parsed.adSize ? parseAdSizeName(r, parsed.adSize) : null;
    const st = {
      viewRef: self,
      context: ctx,
      adUnitId: parsed.adUnitId || '',
      adSize,
      adSizes: adSize ? [adSize] : [],
      adListener: null,
      paidListener: null,
      appEventListener: null,
      manualImpressions: false,
      placementId: 0n,
      responseInfoRef: null,
      responseId: null,
      childRef: null,
      lastPlan: null,
      loading: false,
      loaded: false,
      impressionFired: false,
      paused: false,
      destroyed: false,
    };
    engine.banners.set(self.ref, st);
    engine.activeBannerRef = self;
  };
  const bannerState = self => engine.banners.get(self?.ref);

  for (const sig of [
    `(${CTX}I)V`, `(${CTX}${ATTRS}I)V`, `(${CTX}${ATTRS}II)V`, `(${CTX}${ATTRS}IIZ)V`, `(${CTX}${ATTRS}Z)V`,
  ]) {
    hook(BASE_AD_VIEW, `<init>${sig}`, (r, _d, args) => {
      const attrs = sig.includes(ATTRS) ? args[2] : null;
      initBanner(r, args[0], args[1], attrs);
    });
  }
  hook(BASE_AD_VIEW, `setAdUnitId(${STR})V`, (r, _d, [self, unit]) => { const st = bannerState(self); if (st) st.adUnitId = strVal(r, unit); });
  hook(BASE_AD_VIEW, `getAdUnitId()${STR}`, (_r, _d, [self]) => bannerState(self)?.adUnitId ?? null);
  hook(BASE_AD_VIEW, `setAdSize(${AD_SIZE})V`, (_r, _d, [self, size]) => { const st = bannerState(self); if (st) { st.adSize = nullish(size) ? null : size; st.adSizes = st.adSize ? [st.adSize] : []; } });
  hook(BASE_AD_VIEW, `getAdSize()${AD_SIZE}`, (_r, _d, [self]) => bannerState(self)?.adSize ?? null);
  hook(BASE_AD_VIEW, `setAdListener(${AD_LISTENER})V`, (_r, _d, [self, l]) => { const st = bannerState(self); if (st) st.adListener = nullish(l) ? null : l; });
  hook(BASE_AD_VIEW, `getAdListener()${AD_LISTENER}`, (_r, _d, [self]) => bannerState(self)?.adListener ?? null);
  hook(BASE_AD_VIEW, `setOnPaidEventListener(${PAID_LISTENER})V`, (_r, _d, [self, l]) => { const st = bannerState(self); if (st) st.paidListener = nullish(l) ? null : l; });
  hook(BASE_AD_VIEW, `getOnPaidEventListener()${PAID_LISTENER}`, (_r, _d, [self]) => bannerState(self)?.paidListener ?? null);
  hook(BASE_AD_VIEW, 'setPlacementId(J)V', (_r, _d, [self, id]) => { const st = bannerState(self); if (st) st.placementId = BigInt(id ?? 0); });
  hook(BASE_AD_VIEW, 'getPlacementId()J', (_r, _d, [self]) => BigInt(bannerState(self)?.placementId ?? 0));
  hook(BASE_AD_VIEW, `getResponseInfo()${RESPONSE_INFO}`, (_r, _d, [self]) => bannerState(self)?.responseInfoRef ?? null);
  hook(BASE_AD_VIEW, 'isLoading()Z', (_r, _d, [self]) => bannerState(self)?.loading ? 1 : 0);
  hook(BASE_AD_VIEW, 'isCollapsible()Z', (_r, _d, [self]) => bannerState(self)?.lastPlan?.collapsible ? 1 : 0);
  hook(BASE_AD_VIEW, 'pause()V', (r, _d, [self]) => { const st = bannerState(self); if (st) { st.paused = true; recordEvent(r, engine, { kind: 'pause', format: 'banner', adUnitId: st.adUnitId }); } });
  hook(BASE_AD_VIEW, 'resume()V', (r, _d, [self]) => { const st = bannerState(self); if (st) { st.paused = false; recordEvent(r, engine, { kind: 'resume', format: 'banner', adUnitId: st.adUnitId }); } });
  hook(BASE_AD_VIEW, 'destroy()V', (r, _d, [self]) => {
    const st = bannerState(self); if (!st) return;
    st.destroyed = true; st.loading = false; st.loaded = false;
    safeCall(r, self, GROUP, 'removeAllViews', '()V');
    st.childRef = null;
    if (engine.activeBannerRef?.ref === self.ref) engine.activeBannerRef = null;
    recordEvent(r, engine, { kind: 'destroy', format: 'banner', adUnitId: st.adUnitId });
  });

  const doLoadBanner = (r, self, requestRef) => {
    const st = bannerState(self);
    if (!st || st.destroyed) return;
    const unit = st.adUnitId || '';
    const key = `banner|${unit}`;
    const attemptIndex = engine.attempts.get(key) ?? 0;
    engine.attempts.set(key, attemptIndex + 1);
    const plan = resolveAdPlan(engine.config, { format: 'banner', adUnitId: unit, consumedOnce: engine.consumedOnce, attemptIndex });
    if (plan.ruleId && plan.ruleOnce) engine.consumedOnce.add(plan.ruleId);

    st.loading = true;
    st.impressionFired = false;
    engine.activeBannerRef = self;
    engine.counters.loads++;
    touchUnit(engine, unit, 'banner', 'loads');
    const sizeInfo = resolveAdSizePx(r, st.context, st.adSize);
    recordEvent(r, engine, { kind: 'load', format: 'banner', adUnitId: unit, detail: `${sizeInfo.label} · ${plan.fill ? `filling in ${plan.latencyMs} ms` : `error ${plan.error.code}`}`, request: extractRequestSummary(r, requestRef) });

    r.platform.queueTask(() => {
      if (!engine.config.enabled || st.destroyed) return;
      st.loading = false;
      if (!plan.fill) {
        st.loaded = false;
        safeCall(r, self, GROUP, 'removeAllViews', '()V');
        st.childRef = null;
        engine.counters.failures++;
        touchUnit(engine, unit, 'banner', 'failures');
        const respRef = makeResponseInfo(r, engine, { responseId: `lab-err-${++engine.seq}`, adapterName: plan.adapterName, adSourceName: plan.adSourceName, latencyMs: plan.latencyMs, errorRef: makeAdError(r, plan.error.code, plan.error.message, plan.error.domain), format: 'banner' });
        st.responseInfoRef = respRef;
        const errRef = makeLoadAdError(r, plan.error.code, plan.error.message, plan.error.domain, respRef);
        recordEvent(r, engine, { kind: 'failed', format: 'banner', adUnitId: unit, detail: `code ${plan.error.code} · ${plan.error.message}` });
        safeCall(r, self, VIEW, 'requestLayout', '()V');
        if (st.adListener) safeCall(r, st.adListener, AD_LISTENER, 'onAdFailedToLoad', `(${LOAD_AD_ERROR})V`, [errRef]);
        return;
      }
      engine.counters.fills++;
      touchUnit(engine, unit, 'banner', 'fills');
      st.loaded = true;
      st.lastPlan = plan;
      st.responseId = `lab-banner-${++engine.seq}`;
      st.responseInfoRef = makeResponseInfo(r, engine, { responseId: st.responseId, adapterName: plan.adapterName, adSourceName: plan.adSourceName, latencyMs: plan.latencyMs, format: 'banner' });

      safeCall(r, self, GROUP, 'removeAllViews', '()V');
      const card = buildBannerView(r, engine, st, plan);
      st.childRef = card;
      const lp = r.allocate(VLP);
      call(r, lp, VLP, '<init>', '(II)V', [sizeInfo.width, sizeInfo.height], 'direct');
      call(r, self, GROUP, 'addView', `(${VIEW}${VLP})V`, [card, lp]);
      safeCall(r, self, VIEW, 'requestLayout', '()V');
      safeCall(r, self, VIEW, 'invalidate', '()V');
      r.platform.requestDraw?.(r, self);

      recordEvent(r, engine, { kind: 'loaded', format: 'banner', adUnitId: unit, responseId: st.responseId, detail: `${sizeInfo.label} · ${plan.latencyMs} ms` });
      if (st.adListener) safeCall(r, st.adListener, AD_LISTENER, 'onAdLoaded', '()V');
      if (plan.autoImpression && !st.manualImpressions) fireBannerImpression(r, engine, st);
    }, plan.latencyMs, [self, st.adListener]);
  };

  hook(BASE_AD_VIEW, `loadAd(${AD_REQUEST})V`, (r, _d, [self, req]) => { doLoadBanner(r, self, req); });
  hook(GAM_AD_VIEW, `loadAd(${GAM_AD_REQUEST})V`, (r, _d, [self, req]) => { doLoadBanner(r, self, req); });
  hook(GAM_AD_VIEW, `setAdSizes([${AD_SIZE})V`, (r, _d, [self, arr]) => {
    const st = bannerState(self); if (!st) return;
    const els = r.object(arr)?.elements ?? [];
    st.adSizes = els.filter(x => !nullish(x));
    if (st.adSizes.length) st.adSize = st.adSizes[0];
  });
  hook(GAM_AD_VIEW, `getAdSizes()[${AD_SIZE}`, (r, _d, [self]) => {
    const st = bannerState(self); const sizes = st?.adSizes ?? [];
    const arr = r.newArray(`[${AD_SIZE}`, sizes.length);
    for (let i = 0; i < sizes.length; i++) r.object(arr).elements[i] = sizes[i];
    return arr;
  });
  hook(GAM_AD_VIEW, `setAppEventListener(${APP_EVENT_LISTENER})V`, (_r, _d, [self, l]) => { const st = bannerState(self); if (st) st.appEventListener = nullish(l) ? null : l; });
  hook(GAM_AD_VIEW, `getAppEventListener()${APP_EVENT_LISTENER}`, (_r, _d, [self]) => bannerState(self)?.appEventListener ?? null);
  hook(GAM_AD_VIEW, 'setManualImpressionsEnabled(Z)V', (_r, _d, [self, on]) => { const st = bannerState(self); if (st) st.manualImpressions = !!on; });
  hook(GAM_AD_VIEW, 'recordManualImpression()V', (r, _d, [self]) => { fireBannerImpression(r, engine, bannerState(self)); });

  hook(BASE_AD_VIEW, 'onMeasure(II)V', (r, _d, [self, wSpec, hSpec]) => {
    const st = bannerState(self);
    if (!st || !st.loaded || !st.childRef) {
      call(r, self, VIEW, 'setMeasuredDimension', '(II)V', [0, 0]);
      return;
    }
    const { width, height } = resolveAdSizePx(r, st.context, st.adSize);
    const wMode = (wSpec >>> 30) & 3, wAvail = wSpec & 0x3fffffff;
    const finalW = wMode === 1 ? wAvail : (wMode === 2 ? Math.min(width, wAvail) : width);
    const finalH = height;
    call(r, st.childRef, VIEW, 'measure', '(II)V', [(0x40000000 | finalW) | 0, (0x40000000 | finalH) | 0]);
    call(r, self, VIEW, 'setMeasuredDimension', '(II)V', [finalW | 0, finalH | 0]);
  });
  hook(BASE_AD_VIEW, 'onLayout(ZIIII)V', (r, _d, [self, _changed, l, t, right, bottom]) => {
    const st = bannerState(self);
    if (st?.childRef) call(r, st.childRef, VIEW, 'layout', '(IIII)V', [0, 0, Math.max(0, (right | 0) - (l | 0)), Math.max(0, (bottom | 0) - (t | 0))]);
  });

  // ---- InterstitialAd & AdManagerInterstitialAd ----
  hook(INTERSTITIAL, `load(${CTX}${STR}${AD_REQUEST}${INTERSTITIAL_CB})V`, (r, _d, [_ctx, unit, req, cb]) => {
    loadFullScreenFormat(r, engine, { format: 'interstitial', adUnitId: unit, requestRef: req, callbackRef: cb, labClass: LAB_INTERSTITIAL });
  });
  hook(GAM_INTERSTITIAL, `load(${CTX}${STR}${GAM_AD_REQUEST}${GAM_INTERSTITIAL_CB})V`, (r, _d, [_ctx, unit, req, cb]) => {
    loadFullScreenFormat(r, engine, { format: 'interstitial', adUnitId: unit, requestRef: req, callbackRef: cb, labClass: LAB_INTERSTITIAL });
  });
  hook(INTERSTITIAL, `isAdAvailable(${CTX}${STR})Z`, (r, _d, [_ctx, unit]) => (engine.preloaded.get(`interstitial:${strVal(r, unit)}`)?.length ? 1 : 0));
  hook(INTERSTITIAL, `pollAd(${CTX}${STR})${INTERSTITIAL}`, (r, _d, [_ctx, unit]) => engine.preloaded.get(`interstitial:${strVal(r, unit)}`)?.shift() ?? null);

  // ---- RewardedAd ----
  hook(REWARDED, `load(${CTX}${STR}${AD_REQUEST}${REWARDED_CB})V`, (r, _d, [_ctx, unit, req, cb]) => {
    loadFullScreenFormat(r, engine, { format: 'rewarded', adUnitId: unit, requestRef: req, callbackRef: cb, labClass: LAB_REWARDED });
  });
  hook(REWARDED, `load(${CTX}${STR}${GAM_AD_REQUEST}${REWARDED_CB})V`, (r, _d, [_ctx, unit, req, cb]) => {
    loadFullScreenFormat(r, engine, { format: 'rewarded', adUnitId: unit, requestRef: req, callbackRef: cb, labClass: LAB_REWARDED });
  });
  hook(REWARDED, `isAdAvailable(${CTX}${STR})Z`, (r, _d, [_ctx, unit]) => (engine.preloaded.get(`rewarded:${strVal(r, unit)}`)?.length ? 1 : 0));
  hook(REWARDED, `pollAd(${CTX}${STR})${REWARDED}`, (r, _d, [_ctx, unit]) => engine.preloaded.get(`rewarded:${strVal(r, unit)}`)?.shift() ?? null);

  // ---- RewardedInterstitialAd ----
  hook(REWARDED_INTERSTITIAL, `load(${CTX}${STR}${AD_REQUEST}${REWARDED_INTERSTITIAL_CB})V`, (r, _d, [_ctx, unit, req, cb]) => {
    loadFullScreenFormat(r, engine, { format: 'rewardedInterstitial', adUnitId: unit, requestRef: req, callbackRef: cb, labClass: LAB_REWARDED_INTERSTITIAL });
  });
  hook(REWARDED_INTERSTITIAL, `load(${CTX}${STR}${GAM_AD_REQUEST}${REWARDED_INTERSTITIAL_CB})V`, (r, _d, [_ctx, unit, req, cb]) => {
    loadFullScreenFormat(r, engine, { format: 'rewardedInterstitial', adUnitId: unit, requestRef: req, callbackRef: cb, labClass: LAB_REWARDED_INTERSTITIAL });
  });

  // ---- AppOpenAd ----
  hook(APP_OPEN, `load(${CTX}${STR}${AD_REQUEST}${APP_OPEN_CB})V`, (r, _d, [_ctx, unit, req, cb]) => {
    loadFullScreenFormat(r, engine, { format: 'appOpen', adUnitId: unit, requestRef: req, callbackRef: cb, labClass: LAB_APP_OPEN });
  });
  hook(APP_OPEN, `isAdAvailable(${CTX}${STR})Z`, (r, _d, [_ctx, unit]) => (engine.preloaded.get(`appOpen:${strVal(r, unit)}`)?.length ? 1 : 0));
  hook(APP_OPEN, `pollAd(${CTX}${STR})${APP_OPEN}`, (r, _d, [_ctx, unit]) => engine.preloaded.get(`appOpen:${strVal(r, unit)}`)?.shift() ?? null);

  // ---- AdLoader & AdLoader$Builder ----
  hook(AD_LOADER_BUILDER, `<init>(${CTX}${STR})V`, (r, _d, [self, ctx, unit]) => {
    engine.loaders.set(self.ref, { context: ctx, adUnitId: strVal(r, unit), adListener: null, nativeListener: null, gamBannerListener: null, loading: false });
  });
  hook(AD_LOADER_BUILDER, `forNativeAd(${NATIVE_AD_LISTENER})${AD_LOADER_BUILDER}`, (_r, _d, [self, l]) => {
    const st = engine.loaders.get(self.ref); if (st) st.nativeListener = nullish(l) ? null : l;
    return self;
  });
  hook(AD_LOADER_BUILDER, `withAdListener(${AD_LISTENER})${AD_LOADER_BUILDER}`, (_r, _d, [self, l]) => {
    const st = engine.loaders.get(self.ref); if (st) st.adListener = nullish(l) ? null : l;
    return self;
  });
  hook(AD_LOADER_BUILDER, `withNativeAdOptions(${ADS}nativead/NativeAdOptions;)${AD_LOADER_BUILDER}`, (_r, _d, [self]) => self);
  hook(AD_LOADER_BUILDER, `build()${AD_LOADER}`, (r, _d, [self]) => {
    const bState = engine.loaders.get(self.ref) ?? { context: r.activity, adUnitId: '', adListener: null, nativeListener: null };
    const loader = r.allocate(AD_LOADER);
    engine.loaders.set(loader.ref, { ...bState, loading: false });
    return loader;
  });
  const runNativeLoad = (r, loaderRef, reqRef, count = 1) => {
    const st = engine.loaders.get(loaderRef.ref); if (!st) return;
    const total = Math.max(1, Math.min(5, count | 0));
    st.loading = true;
    for (let i = 0; i < total; i++) {
      const unit = st.adUnitId || '';
      const key = `native|${unit}`;
      const attemptIndex = engine.attempts.get(key) ?? 0;
      engine.attempts.set(key, attemptIndex + 1);
      const plan = resolveAdPlan(engine.config, { format: 'native', adUnitId: unit, consumedOnce: engine.consumedOnce, attemptIndex });
      if (plan.ruleId && plan.ruleOnce) engine.consumedOnce.add(plan.ruleId);

      engine.counters.loads++;
      touchUnit(engine, unit, 'native', 'loads');
      recordEvent(r, engine, { kind: 'load', format: 'native', adUnitId: unit, detail: plan.fill ? `filling in ${plan.latencyMs} ms` : `error ${plan.error.code}`, request: extractRequestSummary(r, reqRef) });

      r.platform.queueTask(() => {
        if (!engine.config.enabled) return;
        if (i === total - 1) st.loading = false;
        if (!plan.fill) {
          engine.counters.failures++;
          touchUnit(engine, unit, 'native', 'failures');
          const respRef = makeResponseInfo(r, engine, { responseId: `lab-err-${++engine.seq}`, adapterName: plan.adapterName, adSourceName: plan.adSourceName, latencyMs: plan.latencyMs, errorRef: makeAdError(r, plan.error.code, plan.error.message, plan.error.domain), format: 'native' });
          const errRef = makeLoadAdError(r, plan.error.code, plan.error.message, plan.error.domain, respRef);
          recordEvent(r, engine, { kind: 'failed', format: 'native', adUnitId: unit, detail: `code ${plan.error.code} · ${plan.error.message}` });
          if (st.adListener) safeCall(r, st.adListener, AD_LISTENER, 'onAdFailedToLoad', `(${LOAD_AD_ERROR})V`, [errRef]);
          return;
        }
        engine.counters.fills++;
        touchUnit(engine, unit, 'native', 'fills');
        const adRef = createLabNativeAd(r, engine, st.context ?? r.activity, unit, plan, st.adListener);
        recordEvent(r, engine, { kind: 'loaded', format: 'native', adUnitId: unit, responseId: engine.adObjects.get(adRef.ref)?.responseId, detail: `${plan.latencyMs} ms` });
        if (st.nativeListener) safeCall(r, st.nativeListener, NATIVE_AD_LISTENER, 'onNativeAdLoaded', `(${NATIVE_AD})V`, [adRef]);
        if (st.adListener) safeCall(r, st.adListener, AD_LISTENER, 'onAdLoaded', '()V');
      }, plan.latencyMs + i * 50, [loaderRef, st.nativeListener, st.adListener]);
    }
  };
  hook(AD_LOADER, `loadAd(${AD_REQUEST})V`, (r, _d, [self, req]) => runNativeLoad(r, self, req, 1));
  hook(AD_LOADER, `loadAd(${GAM_AD_REQUEST})V`, (r, _d, [self, req]) => runNativeLoad(r, self, req, 1));
  hook(AD_LOADER, `loadAds(${AD_REQUEST}I)V`, (r, _d, [self, req, n]) => runNativeLoad(r, self, req, n));
  hook(AD_LOADER, 'isLoading()Z', (_r, _d, [self]) => engine.loaders.get(self.ref)?.loading ? 1 : 0);

  // ---- NativeAdView, MediaView, AdChoicesView ----
  const nvState = (self) => {
    let st = engine.nativeViews.get(self.ref);
    if (!st) engine.nativeViews.set(self.ref, st = { viewRef: self, nativeAdRef: null });
    return st;
  };
  for (const sig of [`(${CTX})V`, `(${CTX}${ATTRS})V`, `(${CTX}${ATTRS}I)V`, `(${CTX}${ATTRS}II)V`]) {
    hook(NATIVE_AD_VIEW, `<init>${sig}`, (r, _d, args) => {
      if (sig.includes(ATTRS)) call(r, args[0], FRAME, '<init>', `(${CTX}${ATTRS})V`, [args[1], args[2]], 'direct');
      else call(r, args[0], FRAME, '<init>', `(${CTX})V`, [args[1]], 'direct');
      nvState(args[0]);
    });
  }
  const viewSlot = (setter, getter, prop, type = VIEW) => {
    hook(NATIVE_AD_VIEW, `${setter}(${type})V`, (_r, _d, [self, v]) => { nvState(self)[prop] = nullish(v) ? null : v; });
    hook(NATIVE_AD_VIEW, `${getter}()${type}`, (_r, _d, [self]) => nvState(self)[prop] ?? null);
  };
  viewSlot('setHeadlineView', 'getHeadlineView', 'headlineView');
  viewSlot('setBodyView', 'getBodyView', 'bodyView');
  viewSlot('setCallToActionView', 'getCallToActionView', 'ctaView');
  viewSlot('setIconView', 'getIconView', 'iconView');
  viewSlot('setImageView', 'getImageView', 'imageView');
  viewSlot('setAdvertiserView', 'getAdvertiserView', 'advertiserView');
  viewSlot('setPriceView', 'getPriceView', 'priceView');
  viewSlot('setStarRatingView', 'getStarRatingView', 'starRatingView');
  viewSlot('setStoreView', 'getStoreView', 'storeView');
  viewSlot('setMediaView', 'getMediaView', 'mediaView', MEDIA_VIEW);
  viewSlot('setAdChoicesView', 'getAdChoicesView', 'adChoicesView', AD_CHOICES_VIEW);

  hook(NATIVE_AD_VIEW, `setNativeAd(${NATIVE_AD})V`, (r, _d, [self, nativeAdRef]) => {
    const nv = nvState(self);
    nv.nativeAdRef = nullish(nativeAdRef) ? null : nativeAdRef;
    const st = engine.adObjects.get(nativeAdRef?.ref);
    if (!st) return;
    // Populate MediaView if bound
    if (nv.mediaView && st.mediaContentRef) safeCall(r, nv.mediaView, MEDIA_VIEW, 'setMediaContent', `(${MEDIA_CONTENT})V`, [st.mediaContentRef]);
    // Render compact AdChoices pill if AdChoicesView is bound
    if (nv.adChoicesView) {
      safeCall(r, nv.adChoicesView, GROUP, 'removeAllViews', '()V');
      const ctx = safeCall(r, nv.adChoicesView, VIEW, 'getContext', `()${CTX}`) ?? r.activity;
      const pill = makeTextView(r, ctx, 'AdChoices', { sizeSp: 9, color: 0xffffffff, bold: true, padH: 4, padV: 1, bg: makeRoundedDrawable(r, 0xff1a73e8, 3) });
      safeCall(r, nv.adChoicesView, GROUP, 'addView', `(${VIEW})V`, [pill]);
    }
    // Bind click listeners to interactive asset views
    const onClick = makeClickListener(r, engine, rt => fireNativeClick(rt, engine, nativeAdRef));
    for (const target of [nv.ctaView, nv.headlineView, nv.iconView, self]) {
      if (target) safeCall(r, target, VIEW, 'setOnClickListener', `(${CLICK})V`, [onClick]);
    }
    if (st.plan?.autoImpression) fireNativeImpression(r, engine, nativeAdRef);
    r.platform.requestDraw?.(r, self);
  });
  hook(NATIVE_AD_VIEW, 'destroy()V', (_r, _d, [self]) => { engine.nativeViews.delete(self.ref); });

  // MediaView.setMediaContent renders the MediaContent's mainImage inside an ImageView child
  hook(MEDIA_VIEW, `setMediaContent(${MEDIA_CONTENT})V`, (r, _d, [self, mcRef]) => {
    r.object(self)._mediaContent = nullish(mcRef) ? null : mcRef;
    safeCall(r, self, GROUP, 'removeAllViews', '()V');
    if (nullish(mcRef)) return;
    const drawable = safeCall(r, mcRef, MEDIA_CONTENT, 'getMainImage', `()${DRAWABLE}`);
    if (nullish(drawable)) return;
    const ctx = safeCall(r, self, VIEW, 'getContext', `()${CTX}`) ?? r.activity;
    const img = r.allocate(IMAGEVIEW);
    call(r, img, IMAGEVIEW, '<init>', `(${CTX})V`, [ctx], 'direct');
    call(r, img, IMAGEVIEW, 'setImageDrawable', `(${DRAWABLE})V`, [drawable]);
    const flp = r.allocate(FLP);
    call(r, flp, FLP, '<init>', '(II)V', [-1, -1], 'direct');
    call(r, self, GROUP, 'addView', `(${VIEW}${VLP})V`, [img, flp]);
    safeCall(r, self, VIEW, 'requestLayout', '()V');
  });
  hook(MEDIA_VIEW, `getMediaContent()${MEDIA_CONTENT}`, (r, _d, [self]) => r.object(self)._mediaContent ?? null);

  // ---- ResponseInfo & AdapterResponseInfo ----
  const respMeta = self => engine.responses.get(self?.ref);
  hook(RESPONSE_INFO, `getResponseId()${STR}`, (_r, _d, [self]) => respMeta(self) ? respMeta(self).responseId : RUN_BODY);
  hook(RESPONSE_INFO, `getMediationAdapterClassName()${STR}`, (_r, _d, [self]) => respMeta(self) ? respMeta(self).adapterClassName : RUN_BODY);
  hook(RESPONSE_INFO, `getLoadedAdapterResponseInfo()${ADAPTER_RESPONSE_INFO}`, (_r, _d, [self]) => respMeta(self) ? respMeta(self).loadedAdapterRef : RUN_BODY);
  hook(RESPONSE_INFO, `getAdapterResponses()${LIST}`, (_r, _d, [self]) => respMeta(self) ? respMeta(self).adapterListRef : RUN_BODY);
  hook(RESPONSE_INFO, `getResponseExtras()${BUNDLE}`, (_r, _d, [self]) => respMeta(self) ? respMeta(self).extrasRef : RUN_BODY);
  hook(RESPONSE_INFO, `toString()${STR}`, (_r, _d, [self]) => {
    const m = respMeta(self);
    return m ? JSON.stringify({ 'Response ID': m.responseId, 'Mediation Adapter Class Name': m.adapterClassName }) : RUN_BODY;
  });

  hook(ADAPTER_RESPONSE_INFO, `getAdapterClassName()${STR}`, (_r, _d, [self]) => respMeta(self) ? respMeta(self).adapterClassName : RUN_BODY);
  hook(ADAPTER_RESPONSE_INFO, `getAdSourceName()${STR}`, (_r, _d, [self]) => respMeta(self) ? respMeta(self).adSourceName : RUN_BODY);
  hook(ADAPTER_RESPONSE_INFO, `getAdSourceId()${STR}`, (_r, _d, [self]) => respMeta(self) ? respMeta(self).adSourceId : RUN_BODY);
  hook(ADAPTER_RESPONSE_INFO, `getAdSourceInstanceId()${STR}`, (_r, _d, [self]) => respMeta(self) ? respMeta(self).adSourceInstanceId : RUN_BODY);
  hook(ADAPTER_RESPONSE_INFO, `getAdSourceInstanceName()${STR}`, (_r, _d, [self]) => respMeta(self) ? respMeta(self).adSourceInstanceName : RUN_BODY);
  hook(ADAPTER_RESPONSE_INFO, 'getLatencyMillis()J', (_r, _d, [self]) => respMeta(self) ? respMeta(self).latencyMillis : RUN_BODY);
  hook(ADAPTER_RESPONSE_INFO, `getAdError()${AD_ERROR}`, (_r, _d, [self]) => respMeta(self) ? respMeta(self).errorRef : RUN_BODY);
  hook(ADAPTER_RESPONSE_INFO, `getCredentials()${BUNDLE}`, (_r, _d, [self]) => respMeta(self) ? respMeta(self).extrasRef : RUN_BODY);
  hook(ADAPTER_RESPONSE_INFO, `toString()${STR}`, (_r, _d, [self]) => {
    const m = respMeta(self);
    return m ? JSON.stringify({ Adapter: m.adapterClassName, 'Ad Source Name': m.adSourceName, Latency: Number(m.latencyMillis) }) : RUN_BODY;
  });

  // ---- AdvertisingIdClient ----
  hook(AD_ID_CLIENT, `getAdvertisingIdInfo(${CTX})${AD_ID_INFO}`, (r) => {
    const limited = engine.config.sdk.limitAdTracking === true;
    const id = limited ? '00000000-0000-0000-0000-000000000000' : engine.config.sdk.adId;
    const ref = r.allocate(AD_ID_INFO);
    call(r, ref, AD_ID_INFO, '<init>', `(${STR}Z)V`, [id, limited ? 1 : 0], 'direct');
    recordEvent(r, engine, { kind: 'advertising-id', detail: `${id} (limitTracking=${limited})` });
    return ref;
  });

  return map;
}

function uninstallInterceptors(runtime, engine) {
  if (!engine.interceptedKeys.length) return;
  setMethodInterceptors(runtime, engine.interceptedKeys, null);
  engine.interceptedKeys = [];
}

/** Applies or updates the Google Ads test engine configuration on a live runtime (safe before or after launch). */
export function applyAdsConfig(runtime, rawConfig) {
  const platform = runtime?.platform;
  if (!platform) return describeAdsState(runtime);
  const cfg = sanitizeAdsConfig(rawConfig, { defaultEnabled: false });
  let engine = platform.googleAds ?? null;
  if (!engine) {
    const detected = detectGoogleAdsSdk(runtime);
    if (!detected.detected && !cfg.enabled) return { sdkDetected: false, enabled: false, appId: null, initialized: false, counters: defaultAdsState().counters, detectedUnits: [], activeAds: defaultAdsState().activeAds, events: [] };
    engine = platform.googleAds = createAdsEngineState(runtime, cfg);
  }
  const wasEnabled = engine.config.enabled;
  engine.config = cfg;
  // Reset one-shot rule consumption and attempt counters when config changes so newly configured rules take effect cleanly.
  engine.consumedOnce.clear();
  engine.attempts.clear();

  if (cfg.enabled && engine.sdkDetected) {
    registerAdsContractHost(runtime, engine);
    if (!engine.interceptedKeys.length) {
      const hooks = buildInterceptors(runtime, engine);
      engine.interceptedKeys = [...hooks.keys()];
      if (engine.interceptedKeys.length) setMethodInterceptorMap(runtime, hooks);
      runtime.record(`LOG W GoogleAdsEngine: Google Mobile Ads test engine active (preset=${cfg.preset}, ${engine.interceptedKeys.length} SDK entry points)`);
    } else if (!wasEnabled) {
      runtime.record(`LOG W GoogleAdsEngine: Google Mobile Ads test engine enabled (preset=${cfg.preset})`);
    }
  } else if (!cfg.enabled && engine.interceptedKeys.length) {
    uninstallInterceptors(runtime, engine);
    runtime.record('LOG I GoogleAdsEngine: Google Mobile Ads test engine disabled');
  }
  return describeAdsState(runtime);
}

/** Triggers a live user-initiated ad event/action on currently loaded or active ads. */
export function triggerAdsAction(runtime, action) {
  const engine = runtime?.platform?.googleAds;
  if (!engine || !engine.config.enabled) return { ok: false, reason: 'Google Ads test engine is not active on this runtime.', state: describeAdsState(runtime) };
  const kind = String(action?.action ?? '');
  const banner = engine.activeBannerRef ? engine.banners.get(engine.activeBannerRef.ref) : null;
  const fs = engine.activeFullscreen;
  const nativeRef = engine.activeNativeRef;
  switch (kind) {
    case 'click-banner':
      if (!banner?.loaded) return { ok: false, reason: 'No loaded Banner ad to click.', state: describeAdsState(runtime) };
      fireBannerClick(runtime, engine, banner, { openClose: true });
      break;
    case 'swipe-banner':
      if (!banner?.loaded) return { ok: false, reason: 'No loaded Banner ad for swipe click.', state: describeAdsState(runtime) };
      fireBannerClick(runtime, engine, banner, { swipe: true, openClose: false });
      break;
    case 'impression-banner':
      if (!banner?.loaded) return { ok: false, reason: 'No loaded Banner ad.', state: describeAdsState(runtime) };
      banner.impressionFired = false;
      fireBannerImpression(runtime, engine, banner);
      break;
    case 'paid-banner': {
      if (!banner?.loaded) return { ok: false, reason: 'No loaded Banner ad.', state: describeAdsState(runtime) };
      const plan = { ...(banner.lastPlan ?? resolveAdPlan(engine.config, { format: 'banner', adUnitId: banner.adUnitId })), emitPaidEvent: true };
      emitPaidEvent(runtime, engine, banner.paidListener, plan, 'banner', banner.adUnitId);
      break;
    }
    case 'grant-reward':
      if (!fs?.isRewarded) return { ok: false, reason: 'No active Rewarded full-screen ad.', state: describeAdsState(runtime) };
      fs.grantReward(runtime);
      break;
    case 'click-fullscreen':
      if (!fs) return { ok: false, reason: 'No active full-screen ad.', state: describeAdsState(runtime) };
      engine.counters.clicks++;
      recordEvent(runtime, engine, { kind: 'click', format: fs.format, adUnitId: fs.state.adUnitId, responseId: fs.state.responseId });
      if (fs.state.fullScreenCallback) safeCall(runtime, fs.state.fullScreenCallback, FULL_SCREEN_CB, 'onAdClicked', '()V');
      break;
    case 'paid-fullscreen': {
      const target = fs?.state ?? (engine.lastLoadedByFormat.interstitial && engine.adObjects.get(engine.lastLoadedByFormat.interstitial.ref)) ??
        (engine.lastLoadedByFormat.rewarded && engine.adObjects.get(engine.lastLoadedByFormat.rewarded.ref)) ?? null;
      if (!target) return { ok: false, reason: 'No loaded or active full-screen ad.', state: describeAdsState(runtime) };
      emitPaidEvent(runtime, engine, target.paidListener, { ...target.plan, emitPaidEvent: true }, target.format, target.adUnitId);
      break;
    }
    case 'dismiss-fullscreen':
      if (!fs) return { ok: false, reason: 'No active full-screen ad.', state: describeAdsState(runtime) };
      fs.dismiss(runtime);
      break;
    case 'click-native':
      if (!nativeRef) return { ok: false, reason: 'No loaded Native ad.', state: describeAdsState(runtime) };
      fireNativeClick(runtime, engine, nativeRef);
      break;
    case 'impression-native': {
      const st = nativeRef ? engine.adObjects.get(nativeRef.ref) : null;
      if (!st) return { ok: false, reason: 'No loaded Native ad.', state: describeAdsState(runtime) };
      st.impressionFired = false;
      fireNativeImpression(runtime, engine, nativeRef);
      break;
    }
    case 'paid-native': {
      const st = nativeRef ? engine.adObjects.get(nativeRef.ref) : null;
      if (!st) return { ok: false, reason: 'No loaded Native ad.', state: describeAdsState(runtime) };
      emitPaidEvent(runtime, engine, st.paidListener, { ...st.plan, emitPaidEvent: true }, 'native', st.adUnitId);
      break;
    }
    case 'app-event': {
      const name = String(action?.name ?? 'test_event').slice(0, 80);
      const info = String(action?.info ?? 'payload').slice(0, 200);
      const listener = banner?.appEventListener ?? fs?.state?.appEventListener ?? null;
      recordEvent(runtime, engine, { kind: 'app-event', format: banner ? 'banner' : (fs?.format ?? 'gam'), detail: `${name}=${info}` });
      if (listener) safeCall(runtime, listener, APP_EVENT_LISTENER, 'onAppEvent', `(${STR}${STR})V`, [name, info]);
      break;
    }
    case 'clear-events':
      engine.events.length = 0;
      break;
    default:
      return { ok: false, reason: `Unknown ads action: ${kind}`, state: describeAdsState(runtime) };
  }
  return { ok: true, state: describeAdsState(runtime) };
}

function defaultAdsState() {
  return {
    sdkDetected: false,
    enabled: false,
    appId: null,
    initialized: false,
    initStatus: null,
    requestConfig: null,
    counters: { inits: 0, loads: 0, fills: 0, failures: 0, impressions: 0, clicks: 0, rewards: 0, paidEvents: 0, paidTotalMicros: 0 },
    detectedUnits: [],
    activeAds: { banner: false, fullscreen: null, native: false, loadedInterstitial: false, loadedRewarded: false, loadedRewardedInterstitial: false, loadedAppOpen: false },
    events: [],
  };
}

/** Plain serializable snapshot of the Google Ads engine state for the UI panel and diagnostics summary. */
export function describeAdsState(runtime) {
  if (!runtime) return defaultAdsState();
  const engine = runtime.platform?.googleAds;
  if (!engine) {
    const info = detectGoogleAdsSdk(runtime);
    return { ...defaultAdsState(), sdkDetected: info.detected, appId: info.appId };
  }
  const activeBanner = engine.activeBannerRef ? engine.banners.get(engine.activeBannerRef.ref) : null;
  const activeNative = engine.activeNativeRef ? engine.adObjects.get(engine.activeNativeRef.ref) : null;
  const loadedOf = fmt => {
    const ref = engine.lastLoadedByFormat[fmt];
    const st = ref ? engine.adObjects.get(ref.ref) : null;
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
    detectedUnits: [...engine.unitStats.values()].map(u => ({ ...u })),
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

/** Mark engine internal state non-Java-holding where appropriate; GC roots are walked via host[GC_ROOTS]. */
export function adsSummaryLines(runtime) {
  const st = describeAdsState(runtime);
  if (!st.enabled || !st.sdkDetected) return [];
  const c = st.counters;
  return [
    `Google Ads test engine: active (preset=${st.preset ?? 'custom'}, appId=${st.appId ?? 'none'}, initialized=${st.initialized ? (st.initStatus?.state ?? 'yes') : 'no'})`,
    `  loads=${c.loads} fills=${c.fills} failures=${c.failures} impressions=${c.impressions} clicks=${c.clicks} rewards=${c.rewards} paid=${c.paidEvents} (${c.paidTotalMicros} micros)`,
  ];
}

export { defaultAdsConfig };
