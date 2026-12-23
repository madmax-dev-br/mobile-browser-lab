// Google Mobile Ads test engine configuration, scenario presets, error catalogs, and per-ad-unit rule matching (iOS).
// Mirrors APK Browser Lab's config schema and presets so saved configurations stay portable, adapted to GoogleMobileAds iOS
// (GADErrorDomain, GADErrorCode, GADAdInspectorErrorCode, GADAdValuePrecision, IDFA, App Store defaults).
// DOM-free and no process.*: shared by the page (Controls › App › Google Ads, devices.mjs), the Worker, and google-ads-host.js.

export const AD_FORMATS = Object.freeze(['banner', 'interstitial', 'rewarded', 'rewardedInterstitial', 'appOpen', 'native']);

export const AD_FORMAT_LABELS = Object.freeze({
  banner: 'Banner',
  interstitial: 'Interstitial',
  rewarded: 'Rewarded',
  rewardedInterstitial: 'Rewarded Interstitial',
  appOpen: 'App Open',
  native: 'Native',
});

// Unified load error catalog: keys match APK Browser Lab's config schema (0, 1, 2, 3, 8, 9, 10, 11) so presets and
// exported configs stay identical, while `iosCode` / `iosName` map to the authentic iOS GADErrorCode values delivered in NSError.
export const AD_LOAD_ERRORS = Object.freeze({
  0: { code: 0, iosCode: 11, name: 'ERROR_CODE_INTERNAL_ERROR', iosName: 'GADErrorInternalError', message: 'Internal error.' },
  1: { code: 1, iosCode: 0, name: 'ERROR_CODE_INVALID_REQUEST', iosName: 'GADErrorInvalidRequest', message: 'Invalid ad request.' },
  2: { code: 2, iosCode: 2, name: 'ERROR_CODE_NETWORK_ERROR', iosName: 'GADErrorNetworkError', message: 'Network error.' },
  3: { code: 3, iosCode: 1, name: 'ERROR_CODE_NO_FILL', iosName: 'GADErrorNoFill', message: 'Request Error: No ad to show.' },
  8: { code: 8, iosCode: 14, name: 'ERROR_CODE_APP_ID_MISSING', iosName: 'GADErrorApplicationIdentifierMissing', message: 'The Google Mobile Ads SDK was initialized without an application ID.' },
  9: { code: 9, iosCode: 9, name: 'ERROR_CODE_MEDIATION_NO_FILL', iosName: 'GADErrorMediationNoFill', message: 'Mediation adapter failed to fill.' },
  10: { code: 10, iosCode: 12, name: 'ERROR_CODE_REQUEST_ID_MISMATCH', iosName: 'GADErrorInvalidArgument', message: 'Invalid argument / request ID mismatch.' },
  11: { code: 11, iosCode: 15, name: 'ERROR_CODE_INVALID_AD_STRING', iosName: 'GADErrorReceivedInvalidAdString', message: 'Invalid ad string.' },
});

// Full-screen presentation errors (GADFullScreenContentDelegate ad:didFailToPresentFullScreenContentWithError: & canPresentFromRootViewController:error:).
export const AD_SHOW_ERRORS = Object.freeze({
  0: { code: 0, iosCode: 11, name: 'ERROR_CODE_INTERNAL_ERROR', iosName: 'GADErrorInternalError', message: 'Internal error.' },
  1: { code: 1, iosCode: 13, name: 'ERROR_CODE_AD_REUSED', iosName: 'GADErrorAdAlreadyUsed', message: 'The ad has already been presented.' },
  2: { code: 2, iosCode: 0, name: 'ERROR_CODE_NOT_READY', iosName: 'GADErrorInvalidRequest', message: 'The ad is not ready.' },
  3: { code: 3, iosCode: 11, name: 'ERROR_CODE_APP_NOT_FOREGROUND', iosName: 'GADErrorInternalError', message: 'The ad cannot be presented when the app is not in the foreground.' },
  4: { code: 4, iosCode: 8, name: 'ERROR_CODE_MEDIATION_SHOW_ERROR', iosName: 'GADErrorMediationAdapterError', message: 'Mediation adapter failed to present.' },
});

// Official GADAdInspectorErrorCode values (0..3, matching Android AdInspectorError).
export const AD_INSPECTOR_ERRORS = Object.freeze({
  0: { code: 0, iosCode: 0, name: 'ERROR_CODE_INTERNAL_ERROR', iosName: 'GADAdInspectorErrorCodeInternalError', message: 'Internal error opening Ad Inspector.' },
  1: { code: 1, iosCode: 1, name: 'ERROR_CODE_FAILED_TO_LOAD', iosName: 'GADAdInspectorErrorCodeFailedToLoad', message: 'Ad Inspector failed to load.' },
  2: { code: 2, iosCode: 2, name: 'ERROR_CODE_NOT_IN_TEST_MODE', iosName: 'GADAdInspectorErrorCodeNotInTestMode', message: 'Device is not configured as a test device.' },
  3: { code: 3, iosCode: 3, name: 'ERROR_CODE_ALREADY_OPEN', iosName: 'GADAdInspectorErrorCodeAlreadyOpen', message: 'Ad Inspector is already open.' },
});

// Official GADAdValuePrecision values (0..3).
export const AD_PRECISION_TYPES = Object.freeze({
  0: 'UNKNOWN',
  1: 'ESTIMATED',
  2: 'PUBLISHER_PROVIDED',
  3: 'PRECISE',
});

export const ADS_DOMAIN = 'com.google.admob';
export const DEFAULT_AD_ID = '38400000-8cf0-11bd-b23e-10b96e40000d';
export const MAX_AD_RULES = 50;
export const MAX_AD_LATENCY_MS = 60000;
export const MAX_AD_COUNTDOWN_SEC = 60;

const VALID_LOAD_OUTCOMES = new Set(['fill', ...Object.keys(AD_LOAD_ERRORS)]);
const VALID_FORMAT_OUTCOMES = new Set(['inherit', ...VALID_LOAD_OUTCOMES]);
const VALID_SHOW_OUTCOMES = new Set(['ok', ...Object.keys(AD_SHOW_ERRORS)]);
const VALID_RULE_SHOW_OUTCOMES = new Set(['inherit', ...VALID_SHOW_OUTCOMES]);
const VALID_INIT_STATES = new Set(['READY', 'NOT_READY', 'TIMEOUT']);
const VALID_INSPECTOR_ERRORS = new Set(['none', ...Object.keys(AD_INSPECTOR_ERRORS)]);
const VALID_PRESETS = new Set([
  'fill', 'no-fill', 'network-error', 'slow-load', 'show-fail',
  'init-not-ready', 'init-timeout', 'early-skip-reward', 'flaky-50', 'custom',
]);
const HEX_COLOR = /^#[0-9a-f]{6}$/i;
const CURRENCY_CODE = /^[A-Z]{3}$/;

let ruleCounter = 0;
export function newAdRuleId() {
  try {
    if (typeof globalThis.crypto?.randomUUID === 'function') return 'ar-' + globalThis.crypto.randomUUID().slice(0, 12);
  } catch { /* fallback */ }
  return `ar-${Date.now().toString(36)}-${(++ruleCounter).toString(36)}`;
}

const clampInt = (value, min, max, fallback) => {
  if (value === null || value === undefined || value === '' || value === false || value === true) return fallback;
  const n = Math.round(Number(value));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};
const clampFloat = (value, min, max, fallback) => {
  if (value === null || value === undefined || value === '' || value === false || value === true) return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};
const str = (value, max, fallback = '') => (typeof value === 'string' ? value.slice(0, max) : fallback);
const colorOr = (value, fallback) => (typeof value === 'string' && HEX_COLOR.test(value.trim()) ? value.trim().toLowerCase() : fallback);

export function defaultFormatConfig(format) {
  const base = {
    banner: {
      outcome: 'inherit', latencyMs: null, collapsible: false,
      headline: 'Sample Banner Ad', body: 'Interactive test banner rendered by iOS Browser Lab',
      cta: 'Open', advertiser: 'Google Ads Test', accentColor: '#1a73e8',
    },
    interstitial: {
      outcome: 'inherit', latencyMs: null, showOutcome: 'ok', countdownSec: 2,
      headline: 'Sample Interstitial Ad', body: 'Full-screen test ad for validating impression, click and dismiss callbacks.',
      cta: 'Learn more', advertiser: 'Google Ads Test', accentColor: '#1a73e8',
    },
    rewarded: {
      outcome: 'inherit', latencyMs: null, showOutcome: 'ok', countdownSec: 5,
      rewardAmount: 10, rewardType: 'coins', allowEarlySkip: true, grantRewardOnComplete: true,
      headline: 'Sample Rewarded Ad', body: 'Watch until the countdown finishes to earn your reward.',
      cta: 'Claim offer', advertiser: 'Google Ads Test', accentColor: '#0f9d58',
    },
    rewardedInterstitial: {
      outcome: 'inherit', latencyMs: null, showOutcome: 'ok', countdownSec: 3,
      rewardAmount: 5, rewardType: 'coins', allowEarlySkip: true, grantRewardOnComplete: true,
      headline: 'Sample Rewarded Interstitial', body: 'Full-screen rewarded interstitial test ad.',
      cta: 'Install', advertiser: 'Google Ads Test', accentColor: '#9334e6',
    },
    appOpen: {
      outcome: 'inherit', latencyMs: null, showOutcome: 'ok', countdownSec: 2,
      headline: 'Sample App Open Ad', body: 'Shown when returning to the app.',
      cta: 'Continue', advertiser: 'Google Ads Test', accentColor: '#ea8600',
    },
    native: {
      outcome: 'inherit', latencyMs: null,
      headline: 'Sample Native Ad', body: 'Native ad assets bound to your GADNativeAdView.',
      cta: 'Install', advertiser: 'Google Ads Test', store: 'App Store', price: 'FREE',
      starRating: 4.5, customMute: true, aspectRatio: 1.78, accentColor: '#1a73e8',
    },
  };
  return { ...(base[format] ?? base.banner) };
}

export function defaultAdsConfig({ enabled = false } = {}) {
  return {
    enabled: enabled === true,
    preset: 'fill',
    sdk: {
      initState: 'READY',
      initLatencyMs: 120,
      initDescription: '',
      extraAdapter: false,
      extraAdapterName: 'GADMediationAdapterTest',
      extraAdapterState: 'READY',
      adInspectorError: 'none',
      adId: DEFAULT_AD_ID,
      limitAdTracking: false,
    },
    defaults: {
      outcome: 'fill',
      fillRate: 100,
      latencyMs: 250,
      autoImpression: true,
      emitPaidEvent: true,
      paidMicros: 1500,
      paidCurrency: 'USD',
      paidPrecision: 1,
      adapterName: 'GADMAdapterGoogleAdMobAds',
      adSourceName: 'Google AdMob (Test Engine)',
      testBadge: true,
    },
    formats: {
      banner: defaultFormatConfig('banner'),
      interstitial: defaultFormatConfig('interstitial'),
      rewarded: defaultFormatConfig('rewarded'),
      rewardedInterstitial: defaultFormatConfig('rewardedInterstitial'),
      appOpen: defaultFormatConfig('appOpen'),
      native: defaultFormatConfig('native'),
    },
    rules: [],
  };
}

export function defaultAdRule(overrides = {}) {
  return sanitizeAdRule({
    id: newAdRuleId(),
    enabled: true,
    adUnitId: '',
    format: 'any',
    outcome: 'inherit',
    errorMessage: '',
    errorDomain: ADS_DOMAIN,
    latencyMs: null,
    showOutcome: 'inherit',
    rewardAmount: null,
    rewardType: '',
    paidMicros: null,
    headline: '',
    cta: '',
    once: false,
    ...overrides,
  });
}

export function sanitizeAdRule(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const id = typeof r.id === 'string' && /^[\w-]{1,40}$/.test(r.id) ? r.id : newAdRuleId();
  const format = r.format === 'any' || AD_FORMATS.includes(r.format) ? r.format : 'any';
  const outcomeStr = String(r.outcome ?? 'inherit');
  const outcome = VALID_FORMAT_OUTCOMES.has(outcomeStr) ? outcomeStr : 'inherit';
  const showStr = String(r.showOutcome ?? 'inherit');
  const showOutcome = VALID_RULE_SHOW_OUTCOMES.has(showStr) ? showStr : 'inherit';
  const latencyMs = r.latencyMs === null || r.latencyMs === undefined || r.latencyMs === '' ? null : clampInt(r.latencyMs, 0, MAX_AD_LATENCY_MS, null);
  const rewardAmount = r.rewardAmount === null || r.rewardAmount === undefined || r.rewardAmount === '' ? null : clampInt(r.rewardAmount, 0, 1000000, null);
  const paidMicros = r.paidMicros === null || r.paidMicros === undefined || r.paidMicros === '' ? null : clampInt(r.paidMicros, 0, 1000000000, null);
  return {
    id,
    enabled: r.enabled !== false,
    adUnitId: str(r.adUnitId, 200, '').trim(),
    format,
    outcome,
    errorMessage: str(r.errorMessage, 240, '').trim(),
    errorDomain: str(r.errorDomain, 120, ADS_DOMAIN).trim() || ADS_DOMAIN,
    latencyMs,
    showOutcome,
    rewardAmount,
    rewardType: str(r.rewardType, 60, '').trim(),
    paidMicros,
    headline: str(r.headline, 120, '').trim(),
    cta: str(r.cta, 48, '').trim(),
    once: r.once === true,
  };
}

function sanitizeFormat(format, raw) {
  const d = defaultFormatConfig(format);
  const r = raw && typeof raw === 'object' ? raw : {};
  const outcomeStr = String(r.outcome ?? d.outcome);
  const out = {
    ...d,
    outcome: VALID_FORMAT_OUTCOMES.has(outcomeStr) ? outcomeStr : d.outcome,
    latencyMs: r.latencyMs === null || r.latencyMs === undefined || r.latencyMs === '' ? null : clampInt(r.latencyMs, 0, MAX_AD_LATENCY_MS, null),
    headline: str(r.headline, 120, d.headline).trim() || d.headline,
    body: str(r.body, 280, d.body).trim() || d.body,
    cta: str(r.cta, 48, d.cta).trim() || d.cta,
    advertiser: str(r.advertiser, 80, d.advertiser).trim() || d.advertiser,
    accentColor: colorOr(r.accentColor, d.accentColor),
  };
  if (format === 'banner') {
    out.collapsible = r.collapsible === true;
  }
  if (format === 'interstitial' || format === 'rewarded' || format === 'rewardedInterstitial' || format === 'appOpen') {
    const showStr = String(r.showOutcome ?? d.showOutcome);
    out.showOutcome = VALID_SHOW_OUTCOMES.has(showStr) ? showStr : d.showOutcome;
    out.countdownSec = clampInt(r.countdownSec, 0, MAX_AD_COUNTDOWN_SEC, d.countdownSec);
  }
  if (format === 'rewarded' || format === 'rewardedInterstitial') {
    out.rewardAmount = clampInt(r.rewardAmount, 0, 1000000, d.rewardAmount);
    out.rewardType = str(r.rewardType, 60, d.rewardType).trim() || d.rewardType;
    out.allowEarlySkip = r.allowEarlySkip !== false;
    out.grantRewardOnComplete = r.grantRewardOnComplete !== false;
  }
  if (format === 'native') {
    out.store = str(r.store, 60, d.store).trim() || d.store;
    out.price = str(r.price, 32, d.price).trim() || d.price;
    out.starRating = Math.round(clampFloat(r.starRating, 0, 5, d.starRating) * 10) / 10;
    out.customMute = r.customMute !== false;
    out.aspectRatio = Math.round(clampFloat(r.aspectRatio, 0.5, 3, d.aspectRatio) * 100) / 100;
  }
  return out;
}

export function sanitizeAdsConfig(input = null, { defaultEnabled = false } = {}) {
  const base = defaultAdsConfig({ enabled: defaultEnabled });
  if (!input || typeof input !== 'object') return base;
  const out = {
    enabled: typeof input.enabled === 'boolean' ? input.enabled : defaultEnabled,
    preset: input.preset === undefined ? base.preset : (VALID_PRESETS.has(input.preset) ? input.preset : 'custom'),
    sdk: { ...base.sdk },
    defaults: { ...base.defaults },
    formats: { ...base.formats },
    rules: [],
  };
  if (input.sdk && typeof input.sdk === 'object') {
    const s = input.sdk;
    out.sdk.initState = VALID_INIT_STATES.has(s.initState) ? s.initState : base.sdk.initState;
    out.sdk.initLatencyMs = clampInt(s.initLatencyMs, 0, MAX_AD_LATENCY_MS, base.sdk.initLatencyMs);
    out.sdk.initDescription = str(s.initDescription, 200, '').trim();
    out.sdk.extraAdapter = s.extraAdapter === true;
    out.sdk.extraAdapterName = str(s.extraAdapterName, 160, base.sdk.extraAdapterName).trim() || base.sdk.extraAdapterName;
    out.sdk.extraAdapterState = s.extraAdapterState === 'NOT_READY' ? 'NOT_READY' : 'READY';
    const insp = String(s.adInspectorError ?? 'none');
    out.sdk.adInspectorError = VALID_INSPECTOR_ERRORS.has(insp) ? insp : 'none';
    const adId = str(s.adId, 64, base.sdk.adId).trim();
    out.sdk.adId = /^[0-9a-f-]{8,64}$/i.test(adId) ? adId : base.sdk.adId;
    out.sdk.limitAdTracking = s.limitAdTracking === true;
  }
  if (input.defaults && typeof input.defaults === 'object') {
    const d = input.defaults;
    const outcomeStr = String(d.outcome ?? base.defaults.outcome);
    out.defaults.outcome = VALID_LOAD_OUTCOMES.has(outcomeStr) ? outcomeStr : base.defaults.outcome;
    out.defaults.fillRate = clampInt(d.fillRate, 0, 100, base.defaults.fillRate);
    out.defaults.latencyMs = clampInt(d.latencyMs, 0, MAX_AD_LATENCY_MS, base.defaults.latencyMs);
    out.defaults.autoImpression = d.autoImpression !== false;
    out.defaults.emitPaidEvent = d.emitPaidEvent !== false;
    out.defaults.paidMicros = clampInt(d.paidMicros, 0, 1000000000, base.defaults.paidMicros);
    const cur = str(d.paidCurrency, 8, base.defaults.paidCurrency).trim().toUpperCase();
    out.defaults.paidCurrency = CURRENCY_CODE.test(cur) ? cur : base.defaults.paidCurrency;
    const prec = clampInt(d.paidPrecision, 0, 3, base.defaults.paidPrecision);
    out.defaults.paidPrecision = prec;
    out.defaults.adapterName = str(d.adapterName, 160, base.defaults.adapterName).trim() || base.defaults.adapterName;
    out.defaults.adSourceName = str(d.adSourceName, 120, base.defaults.adSourceName).trim() || base.defaults.adSourceName;
    out.defaults.testBadge = d.testBadge !== false;
  }
  const formatsIn = input.formats && typeof input.formats === 'object' ? input.formats : {};
  for (const format of AD_FORMATS) out.formats[format] = sanitizeFormat(format, formatsIn[format]);
  if (Array.isArray(input.rules)) {
    const seen = new Set();
    for (const raw of input.rules) {
      if (out.rules.length >= MAX_AD_RULES) break;
      const rule = sanitizeAdRule(raw);
      if (seen.has(rule.id)) rule.id = newAdRuleId();
      seen.add(rule.id);
      out.rules.push(rule);
    }
  }
  return out;
}

export const ADS_PRESETS = Object.freeze({
  fill: { label: 'Fill all (default)', description: 'SDK READY (120 ms), all formats fill cleanly (250 ms), impressions & paid events on.' },
  'no-fill': { label: 'No fill (GADErrorNoFill)', description: 'All ad requests fail with GADErrorNoFill (code 1, domain com.google.admob).' },
  'network-error': { label: 'Network error (GADErrorNetworkError)', description: 'All ad requests fail with GADErrorNetworkError (code 2).' },
  'slow-load': { label: 'Slow load (2.5 s)', description: 'All ad requests take 2500 ms before filling.' },
  'show-fail': { label: 'Present fails (NOT_READY)', description: 'Full-screen ads load normally, then fail on presentFromRootViewController:.' },
  'init-not-ready': { label: 'Init NOT_READY', description: 'GADMobileAds.startWithCompletionHandler: finishes with GADAdapterInitializationStateNotReady.' },
  'init-timeout': { label: 'Init timeout (10 s)', description: 'GADMobileAds.startWithCompletionHandler: times out after 10 s on the guest clock (NOT_READY · Timeout.).' },
  'early-skip-reward': { label: 'Rewarded early skip (5 s)', description: 'Rewarded ads run a 5 s countdown with Skip enabled to verify no reward on early exit.' },
  'flaky-50': { label: 'Flaky fill (50%)', description: 'Alternates Fill and NO_FILL (50% fill rate) to validate retry & fallback UX.' },
});

/** Applies a named scenario preset onto `current` (preserving custom rules and enabled state unless overridden). */
export function applyAdsPreset(preset, current = null) {
  const base = sanitizeAdsConfig(current ?? defaultAdsConfig({ enabled: true }), { defaultEnabled: true });
  const fresh = defaultAdsConfig({ enabled: base.enabled });
  fresh.rules = base.rules;
  fresh.sdk.adId = base.sdk.adId;
  fresh.sdk.limitAdTracking = base.sdk.limitAdTracking;
  fresh.preset = VALID_PRESETS.has(preset) ? preset : 'custom';
  switch (fresh.preset) {
    case 'no-fill':
      fresh.defaults.outcome = '3';
      break;
    case 'network-error':
      fresh.defaults.outcome = '2';
      break;
    case 'slow-load':
      fresh.defaults.latencyMs = 2500;
      break;
    case 'show-fail':
      for (const fmt of ['interstitial', 'rewarded', 'rewardedInterstitial', 'appOpen']) fresh.formats[fmt].showOutcome = '2';
      break;
    case 'init-not-ready':
      fresh.sdk.initState = 'NOT_READY';
      fresh.sdk.initLatencyMs = 600;
      fresh.sdk.initDescription = 'Simulated adapter not ready.';
      break;
    case 'init-timeout':
      fresh.sdk.initState = 'TIMEOUT';
      fresh.sdk.initLatencyMs = 10000;
      fresh.sdk.initDescription = 'Timeout.';
      break;
    case 'early-skip-reward':
      fresh.formats.rewarded.countdownSec = 5;
      fresh.formats.rewarded.allowEarlySkip = true;
      fresh.formats.rewarded.grantRewardOnComplete = true;
      break;
    case 'flaky-50':
      fresh.defaults.fillRate = 50;
      break;
    case 'fill':
    default:
      break;
  }
  return fresh;
}

const escapeRe = text => text.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
export function matchesAdUnitPattern(pattern, adUnitId) {
  const p = String(pattern ?? '').trim();
  if (!p || p === '*') return true;
  const id = String(adUnitId ?? '').trim();
  if (!p.includes('*')) return p === id;
  const re = new RegExp('^' + p.split('*').map(escapeRe).join('.*') + '$');
  return re.test(id);
}

/**
 * Resolves the effective load/show/creative plan for an ad request of `format` and `adUnitId`.
 * `consumedOnce` is a Set of rule ids that already fired once; `attemptIndex` drives deterministic fill-rate sampling.
 */
export function resolveAdPlan(config, { format, adUnitId = '', consumedOnce = null, attemptIndex = 0 } = {}) {
  const cfg = config ?? defaultAdsConfig({ enabled: false });
  const fmt = cfg.formats?.[format] ?? defaultFormatConfig(format);
  const defs = cfg.defaults ?? defaultAdsConfig().defaults;

  let matchedRule = null;
  for (const rule of cfg.rules ?? []) {
    if (!rule.enabled) continue;
    if (rule.once && consumedOnce?.has(rule.id)) continue;
    if (rule.format !== 'any' && rule.format !== format) continue;
    if (!matchesAdUnitPattern(rule.adUnitId, adUnitId)) continue;
    matchedRule = rule;
    break;
  }

  let outcome = defs.outcome;
  if (fmt.outcome && fmt.outcome !== 'inherit') outcome = fmt.outcome;
  if (matchedRule && matchedRule.outcome && matchedRule.outcome !== 'inherit') outcome = matchedRule.outcome;

  // Deterministic fill-rate gate when outcome is 'fill' and fillRate < 100 (and not explicitly forced to fill by a rule).
  const ruleForcedFill = matchedRule && matchedRule.outcome === 'fill';
  if (outcome === 'fill' && !ruleForcedFill && defs.fillRate < 100) {
    if (defs.fillRate <= 0) outcome = '3';
    else {
      // Deterministic Bresenham distribution so 50% alternates fill/no-fill cleanly and reproducibly.
      const prev = Math.floor((attemptIndex * defs.fillRate) / 100);
      const next = Math.floor(((attemptIndex + 1) * defs.fillRate) / 100);
      if (next <= prev) outcome = '3';
    }
  }

  const latencyMs = matchedRule?.latencyMs ?? fmt.latencyMs ?? defs.latencyMs;
  const showOutcome = (matchedRule && matchedRule.showOutcome !== 'inherit' ? matchedRule.showOutcome : null) ?? fmt.showOutcome ?? 'ok';
  const paidMicros = matchedRule?.paidMicros ?? defs.paidMicros;
  const rewardAmount = matchedRule?.rewardAmount ?? fmt.rewardAmount ?? 10;
  const rewardType = (matchedRule?.rewardType || fmt.rewardType || 'coins');
  const headline = matchedRule?.headline || fmt.headline;
  const cta = matchedRule?.cta || fmt.cta;

  let error = null;
  if (outcome !== 'fill') {
    const baseErr = AD_LOAD_ERRORS[outcome] ?? AD_LOAD_ERRORS[0];
    error = {
      code: baseErr.code,
      iosCode: baseErr.iosCode,
      name: baseErr.name,
      iosName: baseErr.iosName,
      message: matchedRule?.errorMessage || baseErr.message,
      domain: matchedRule?.errorDomain || ADS_DOMAIN,
    };
  }
  let showError = null;
  if (showOutcome !== 'ok') {
    const baseErr = AD_SHOW_ERRORS[showOutcome] ?? AD_SHOW_ERRORS[0];
    showError = {
      code: baseErr.code,
      iosCode: baseErr.iosCode,
      name: baseErr.name,
      iosName: baseErr.iosName,
      message: baseErr.message,
      domain: ADS_DOMAIN,
    };
  }

  return {
    format,
    adUnitId: String(adUnitId ?? ''),
    ruleId: matchedRule?.id ?? null,
    ruleOnce: matchedRule?.once === true,
    fill: outcome === 'fill',
    outcome,
    error,
    showOutcome,
    showError,
    latencyMs,
    autoImpression: defs.autoImpression !== false,
    emitPaidEvent: defs.emitPaidEvent !== false,
    paidMicros,
    paidCurrency: defs.paidCurrency || 'USD',
    paidPrecision: defs.paidPrecision ?? 1,
    adapterName: defs.adapterName || 'GADMAdapterGoogleAdMobAds',
    adSourceName: defs.adSourceName || 'Google AdMob (Test Engine)',
    testBadge: defs.testBadge !== false,
    collapsible: fmt.collapsible === true,
    countdownSec: fmt.countdownSec ?? 2,
    rewardAmount,
    rewardType,
    allowEarlySkip: fmt.allowEarlySkip !== false,
    grantRewardOnComplete: fmt.grantRewardOnComplete !== false,
    creative: {
      headline,
      body: fmt.body,
      cta,
      advertiser: fmt.advertiser,
      accentColor: fmt.accentColor,
      store: fmt.store ?? 'App Store',
      price: fmt.price ?? 'FREE',
      starRating: fmt.starRating ?? 4.5,
      customMute: fmt.customMute !== false,
      aspectRatio: fmt.aspectRatio ?? 1.78,
    },
  };
}

/** One-line summary badge text for Controls › App › Google Ads and the App section header. */
export function adsBadgeSummary(config, runtimeState = null) {
  if (!config?.enabled) return runtimeState?.sdkDetected ? 'SDK detected · off' : 'off';
  const activeRules = (config.rules ?? []).filter(r => r.enabled).length;
  const presetLabel = config.preset === 'fill'
    ? (config.defaults?.fillRate < 100 ? `${config.defaults.fillRate}% fill` : 'fill')
    : config.preset === 'no-fill' ? 'no fill'
      : config.preset === 'network-error' ? 'net error'
        : config.preset === 'slow-load' ? 'slow'
          : config.preset === 'show-fail' ? 'show fail'
            : config.preset === 'init-not-ready' ? 'init off'
              : config.preset === 'init-timeout' ? 'init timeout'
                : config.preset === 'flaky-50' ? '50% fill'
                  : config.defaults?.outcome !== 'fill' ? `err ${config.defaults.outcome}` : 'custom';
  const parts = [presetLabel];
  if (activeRules) parts.push(`${activeRules} rule${activeRules === 1 ? '' : 's'}`);
  if (runtimeState?.counters?.loads) parts.push(`${runtimeState.counters.loads} req`);
  return parts.join(' · ');
}
