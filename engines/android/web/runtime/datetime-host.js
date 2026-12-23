import { runtimeStateMap } from './runtime-state.js?v=c69b9d5d6e0e';
import { APKError } from './apk-error.js?v=c69b9d5d6e0e';
import { gcRoot } from './heap-gc.js?v=c69b9d5d6e0e';
import { createHostRegistry, parseSignature } from './host-contract.js?v=c69b9d5d6e0e';
import { JavaException } from './apk-runtime.js?v=c69b9d5d6e0e';
import { bestDateTimePattern } from './date-skeleton.js?v=c69b9d5d6e0e';
import { Invoke } from './interpreter.js?v=c69b9d5d6e0e';
import { Blocked } from './scheduler.js?v=c69b9d5d6e0e';

// java.util.Date / java.util.TimeZone / java.text.SimpleDateFormat for the browser VM.
// Contract reimplementation over JavaScript's Intl (IANA tz database, English month/day names unless the Locale names another language).
// Not libcore/ICU: calendars other than Gregorian, week-of-year fields, DateFormat styles and locale-specific patterns are NOT implemented and fail
// explicitly. AOSP references: java.util.Date, java.util.SimpleTimeZone/ZoneInfoDB, java.text.SimpleDateFormat (android-13.0.0_r1).
const DATE = 'Ljava/util/Date;', ZONE = 'Ljava/util/TimeZone;', SDF = 'Ljava/text/SimpleDateFormat;', STRING = 'Ljava/lang/String;', OBJECT = 'Ljava/lang/Object;', LOCALE = 'Ljava/util/Locale;', PARSE = 'Ljava/text/ParseException;';
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const SHARED_DTF = new Map();
const SHARED_OFFSET = new Map();
const SHARED_MONTH_NAMES = new Map();
const SHARED_WEEKDAY_NAMES = new Map();
const cachedMonthNames = (tag, style) => {
  const k = `${tag}|${style}`;
  let arr = SHARED_MONTH_NAMES.get(k);
  if (arr === undefined) {
    const f = new Intl.DateTimeFormat(tag, { timeZone: 'UTC', month: style });
    arr = new Array(12);
    for (let i = 0; i < 12; i++) arr[i] = f.format(new Date(Date.UTC(2021, i, 15)));
    if (SHARED_MONTH_NAMES.size >= 128) SHARED_MONTH_NAMES.clear();
    SHARED_MONTH_NAMES.set(k, arr);
  }
  return arr;
};
const cachedWeekdayNames = (tag, style) => {
  const k = `${tag}|${style}`;
  let arr = SHARED_WEEKDAY_NAMES.get(k);
  if (arr === undefined) {
    const f = new Intl.DateTimeFormat(tag, { timeZone: 'UTC', weekday: style });
    arr = new Array(7);
    for (let i = 0; i < 7; i++) arr[i] = f.format(new Date(Date.UTC(2021, 7, 1 + i)));
    if (SHARED_WEEKDAY_NAMES.size >= 128) SHARED_WEEKDAY_NAMES.clear();
    SHARED_WEEKDAY_NAMES.set(k, arr);
  }
  return arr;
};
const padNum = (v, n) => {
  if (n === 2) return v >= 0 && v < 10 ? '0' + v : String(v);
  if (n === 4) return v >= 1000 ? String(v) : String(v).padStart(4, '0');
  if (n === 1) return String(v);
  return String(v).padStart(n, '0');
};

export function createDateTimeHost(platform) {
  const registry = createHostRegistry(), { def, type } = registry;
  type(DATE, OBJECT, ['Ljava/io/Serializable;', 'Ljava/lang/Cloneable;', 'Ljava/lang/Comparable;'], { allocatable: true });
  type(ZONE, OBJECT, ['Ljava/io/Serializable;', 'Ljava/lang/Cloneable;'], { allocatable: true });
  type('Ljava/text/Format;', OBJECT, ['Ljava/io/Serializable;', 'Ljava/lang/Cloneable;'], { allocatable: true }); type('Ljava/text/DateFormat;', 'Ljava/text/Format;', [], { allocatable: true }); type(SDF, 'Ljava/text/DateFormat;', [], { allocatable: true });
  type(PARSE, 'Ljava/lang/Exception;'); type('Ljava/text/ParseException;', 'Ljava/lang/Exception;');

  // ---- Date ----------------------------------------------------------------------------------------------------------------------------------------
  // libcore Date keeps the time in `transient long fastTime`: an instance no constructor ran for (Unsafe.allocateInstance, as object factories of JSON and serialization libraries
  // use) has fastTime 0, the epoch -- getTime() answers 0, setTime works -- never an error.
  const time = (r, ref) => r.object(ref).dateMillis ?? 0n;
  def(DATE, '<init>', '()V', (r, _m, [self]) => { r.object(self).dateMillis = BigInt(Math.floor(r.clock.wall())); });
  def(DATE, '<init>', '(J)V', (r, _m, [self, t]) => { r.object(self).dateMillis = BigInt(t); });
  def(DATE, 'getTime', '()J', (r, _m, [self]) => time(r, self));
  def(DATE, 'setTime', '(J)V', (r, _m, [self, t]) => { r.object(self).dateMillis = BigInt(t); });
  def(DATE, 'before', `(${DATE})Z`, (r, _m, [self, o]) => time(r, self) < time(r, o) ? 1 : 0); def(DATE, 'after', `(${DATE})Z`, (r, _m, [self, o]) => time(r, self) > time(r, o) ? 1 : 0);
  const compare = (r, a, b) => { const x = time(r, a), y = time(r, b); return x < y ? -1 : x > y ? 1 : 0; };
  def(DATE, 'compareTo', `(${DATE})I`, (r, _m, [self, o]) => compare(r, self, o)); def(DATE, 'compareTo', `(${OBJECT})I`, (r, _m, [self, o]) => compare(r, self, o));
  def(DATE, 'equals', `(${OBJECT})Z`, (r, _m, [self, o]) => o !== null && o !== 0 && typeof o === 'object' && r.isSubtype(r.typeOf(o), DATE) && time(r, o) === time(r, self) ? 1 : 0);   // obj instanceof Date && getTime() == ((Date) obj).getTime()
  def(DATE, 'hashCode', '()I', (r, _m, [self]) => { const t = BigInt.asUintN(64, time(r, self)); return Number(BigInt.asIntN(32, t ^ (t >> 32n))); });
  def(DATE, 'clone', `()${OBJECT}`, (r, _m, [self]) => { const c = r.allocate(DATE); r.object(c).dateMillis = time(r, self); return c; });
  def(DATE, 'toString', `()${STRING}`, (r, _m, [self]) => { const t = Number(time(r, self)), tz = defaultZone(); const p = parts(t, tz.id); return `${p.weekday.slice(0, 3)} ${p.monthName.slice(0, 3)} ${String(p.day).padStart(2, '0')} ${two(p.hour)}:${two(p.minute)}:${two(p.second)} ${zoneName({ zone: tz.id }, t, false)} ${p.year}`; });

  // ---- java.time interplay (libcore Date.toInstant/from, TimeZone.toZoneId; the java.time classes themselves are the original libcore sources in the framework DEX)
  const INSTANT = 'Ljava/time/Instant;', ZONE_ID = 'Ljava/time/ZoneId;';
  // These natives call the libcore java.time code as continuations of the calling thread (Invoke), never as a run nested on the JavaScript stack: ZoneId.of initializes
  // ZoneRulesProvider (the tz rules) and may wait for another thread doing it. A nested run of a background thread that waited there sat above the run of the thread
  // initializing it, which could then never go on (each waited for the other: a pump that never returned). A continuation parks the thread like any Java call.
  const invoke = (r, owner, name, signature, args, mode = 'static', then = null, onError = null, roots = []) => { const { parameters, result } = parseSignature(signature); const step = new Invoke({ owner, name, parameters, result, signature }, mode === 'static' ? r.argumentWords(parameters, args) : r.argumentWords(parameters, args.slice(1), { receiver: args[0] }), mode, then, onError); if (roots.length) step.roots = roots; return step; };
  // A static field host code reads initializes its class first; while another thread runs that <clinit> the call parks its thread and runs again after it (Blocked.retry), as
  // Method.invoke of a static method does (apk-runtime.js reflectionInvoke), instead of waiting for it nested in this host call.
  const afterInit = (r, type, run) => r.initPendingElsewhere?.(type) ? new Blocked({ ready: () => !r.initPendingElsewhere(type), retry: true, reason: `class initialization of ${type}`, finish: run }) : run();
  def(DATE, 'toInstant', `()${INSTANT}`, (r, _m, [self]) => invoke(r, INSTANT, 'ofEpochMilli', `(J)${INSTANT}`, [time(r, self)]));
  def(DATE, 'from', `(${INSTANT})${DATE}`, (r, _m, [instant]) => invoke(r, INSTANT, 'toEpochMilli', '()J', [instant], 'virtual',
    millis => { const date = r.allocate(DATE); r.object(date).dateMillis = BigInt(millis); return date; },
    error => {   // Date.from: catch (ArithmeticException ex) { throw new IllegalArgumentException(ex); }
      if (!(error instanceof JavaException) || r.object(error.value).type !== 'Ljava/lang/ArithmeticException;') throw error;
      const wrapper = r.allocate('Ljava/lang/IllegalArgumentException;');
      return invoke(r, 'Ljava/lang/IllegalArgumentException;', '<init>', '(Ljava/lang/Throwable;)V', [wrapper, error.value], 'direct', () => r.throwJavaReference(wrapper, null), null, [wrapper]);
    }), { static: true });

  // ---- time zones ---------------------------------------------------------------------------------------------------------------------------------------
  const two = n => String(n).padStart(2, '0');
  const dtf = (tz, options) => { const k = tz + JSON.stringify(options); let f = SHARED_DTF.get(k); if (f === undefined) { f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', ...options }); SHARED_DTF.set(k, f); } return f; };
  const validZone = id => { try { new Intl.DateTimeFormat('en-US', { timeZone: id }); return true; } catch { return false; } };
  /** Offset in ms of `id` at instant `t`. Custom ids "GMT+hh:mm" are fixed offsets. */
  function offsetOf(id, t) {
    const rules = platform.customZones?.get(id); if (rules) return rules.offsetAt(t);   // a java.util.SimpleTimeZone (simple-timezone-host.js)
    if (id === 'UTC' || id === 'GMT') return 0;
    if (id.startsWith('GMT')) {
      const custom = /^GMT([+-])(\d{1,2})(?::?(\d{2}))?$/.exec(id);
      if (custom) return (custom[1] === '-' ? -1 : 1) * (Number(custom[2]) * 60 + Number(custom[3] ?? 0)) * 60000;
    }
    const bucket = Math.floor(t / 1800000), cacheKey = `${id}|${bucket}`;
    const cached = SHARED_OFFSET.get(cacheKey);
    if (cached !== undefined) return cached;
    const name = dtf(id, { timeZoneName: 'longOffset' }).formatToParts(new Date(t)).find(p => p.type === 'timeZoneName').value, m = /GMT([+-])(\d{2}):(\d{2})/.exec(name);
    const res = m ? (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) * 60000 : 0;
    if (SHARED_OFFSET.size >= 2048) SHARED_OFFSET.clear();
    SHARED_OFFSET.set(cacheKey, res);
    return res;
  }
  // 'z' / 'zzzz': the zone's short / long display name (UTC, GMT, Coordinated Universal Time, Pacific Standard Time ...); a zone the platform data names only by offset prints GMT+hh:mm.
  const zoneName = (f, t, long) => {
    if (/^GMT[+-]/.test(f.zone)) return gmtName(f.zone, t);
    try { const name = new Intl.DateTimeFormat('en-US', { timeZone: f.zone, timeZoneName: long ? 'long' : 'short' }).formatToParts(new Date(t)).find(p => p.type === 'timeZoneName')?.value; if (name && !/^GMT[+-]\d/.test(name)) return name; } catch { /* unknown zone id */ }
    return gmtName(f.zone, t);
  };
  const gmtName = (id, t) => { const o = offsetOf(id, t); if (o === 0) return 'GMT'; const a = Math.abs(o) / 60000; return `GMT${o < 0 ? '-' : '+'}${two(Math.floor(a / 60))}:${two(a % 60)}`; };
  function parts(t, id) {
    const shifted = new Date(t + offsetOf(id, t)); // fields of the wall clock: shift by the offset, read in UTC
    return { year: shifted.getUTCFullYear(), month: shifted.getUTCMonth(), day: shifted.getUTCDate(), hour: shifted.getUTCHours(), minute: shifted.getUTCMinutes(), second: shifted.getUTCSeconds(), millis: shifted.getUTCMilliseconds(), dow: shifted.getUTCDay(), weekday: WEEKDAYS[shifted.getUTCDay()],
      monthName: ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'][shifted.getUTCMonth()], dayOfYear: Math.floor((Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate()) - Date.UTC(shifted.getUTCFullYear(), 0, 0)) / 86400000) };
  }
  // The virtual device's time zone setting (Settings > Date & time) wins over the browser's zone; an empty setting follows the browser.
  const defaultId = () => { if (platform.device?.timeZone) return platform.device.timeZone; try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; } };
  let overrideDefault = null; const defaultZone = () => ({ id: overrideDefault ?? defaultId() });
  const zoneObjects = runtimeStateMap('src/datetime-host.js zone objects');
  const zone = (r, id) => { const m = zoneObjects.get(r) ?? zoneObjects.set(r, gcRoot(new Map())).get(r); if (!m.has(id)) { const ref = r.allocate(ZONE); r.object(ref).tzId = id; m.set(id, ref); } return m.get(id); };
  const zid = (r, ref) => r.object(ref).tzId;
  // ---- deprecated java.util.Date field accessors / constructors (default time zone), as libcore's Date: used by java.util.zip.ZipUtils and old app code
  const fieldsOf = (r, ref) => parts(Number(time(r, ref)), defaultZone().id);
  def(DATE, 'getYear', '()I', (r, _m, [self]) => fieldsOf(r, self).year - 1900); def(DATE, 'getMonth', '()I', (r, _m, [self]) => fieldsOf(r, self).month);
  def(DATE, 'getDate', '()I', (r, _m, [self]) => fieldsOf(r, self).day); def(DATE, 'getDay', '()I', (r, _m, [self]) => fieldsOf(r, self).dow);
  def(DATE, 'getHours', '()I', (r, _m, [self]) => fieldsOf(r, self).hour); def(DATE, 'getMinutes', '()I', (r, _m, [self]) => fieldsOf(r, self).minute); def(DATE, 'getSeconds', '()I', (r, _m, [self]) => fieldsOf(r, self).second);
  def(DATE, 'getTimezoneOffset', '()I', (r, _m, [self]) => -offsetOf(defaultZone().id, Number(time(r, self))) / 60000 | 0);
  /** Wall-clock fields in the default zone -> epoch milliseconds (fields may overflow, as the lenient java.util.Date constructors allow). */
  const localToEpoch = (year, month, day, hour, minute, second) => {
    const wall = new Date(Date.UTC(2000, 0, 1)).setUTCFullYear(year, month, day) + ((hour * 60 + minute) * 60 + second) * 1000;   // the fields as if they were UTC; the zone offset is removed below
    const zoneId = defaultZone().id; let guess = wall - offsetOf(zoneId, wall); guess = wall - offsetOf(zoneId, guess); return guess;
  };
  // Deprecated setters (java.util.Date): the field is replaced and the date renormalised leniently (month 13 rolls into the next year, second 60 into the next minute); the milliseconds stay.
  // java.util.Date keeps the fields of the last setter un-normalised (BaseCalendar.Date) until the date is read, so setDate(31) on a month-13 date stays "Feb 31" while the next setters run; a month
  // overflow, however, is carried into the year at once (Date.setMonth). The pending fields are used while the date still holds the epoch value they produced.
  const setDateField = (r, self, field, value) => {
    const o = r.object(self), t = Number(time(r, self)), ms = ((t % 1000) + 1000) % 1000;
    const base = o.pendingFields && o.pendingEpoch === o.dateMillis ? { ...o.pendingFields } : (({ year, month, day, hour, minute, second }) => ({ year, month, day, hour, minute, second }))(parts(t, defaultZone().id));
    if (field === 'year') base.year = value + 1900; else if (field === 'month') { base.year += Math.floor(value / 12); base.month = ((value % 12) + 12) % 12; } else base[field] = value;
    o.dateMillis = BigInt(localToEpoch(base.year, base.month, base.day, base.hour, base.minute, base.second) + ms); o.pendingFields = base; o.pendingEpoch = o.dateMillis;
  };
  for (const [name, field] of [['setYear', 'year'], ['setMonth', 'month'], ['setDate', 'day'], ['setHours', 'hour'], ['setMinutes', 'minute'], ['setSeconds', 'second']]) def(DATE, name, '(I)V', (r, _m, [self, value]) => setDateField(r, self, field, value));
  def(DATE, 'UTC', '(IIIIII)J', (r, _m, [y, mo, d, h, mi, s]) => BigInt(new Date(Date.UTC(2000, 0, 1)).setUTCFullYear(y + 1900, mo, d) + ((h * 60 + mi) * 60 + s) * 1000), { static: true });
  def(DATE, 'toGMTString', '()Ljava/lang/String;', (r, _m, [self]) => { const p = parts(Number(time(r, self)), 'UTC'); return `${p.day} ${p.monthName.slice(0, 3)} ${p.year} ${two(p.hour)}:${two(p.minute)}:${two(p.second)} GMT`; });
  def(DATE, 'parse', '(Ljava/lang/String;)J', (r, _m, [text]) => {
    if (text === null) r.throwJava('Ljava/lang/NullPointerException;', null); const s = r.stringCharacters(text).trim();
    const zoned = /\b(GMT|UTC|UT|Z)\b|[+-]\d{2}:?\d{2}\b/.test(s); let ms = Date.parse(zoned ? s : `${s} GMT`);
    if (Number.isNaN(ms)) r.throwJava('Ljava/lang/IllegalArgumentException;', null);
    if (!zoned) { const w = new Date(ms); ms = localToEpoch(w.getUTCFullYear(), w.getUTCMonth(), w.getUTCDate(), w.getUTCHours(), w.getUTCMinutes(), w.getUTCSeconds()); }   // no zone in the text: the default zone
    return BigInt(ms);
  }, { static: true });
  for (const signature of ['(III)V', '(IIIII)V', '(IIIIII)V']) def(DATE, '<init>', signature, (r, _m, [self, y, mo, d, h = 0, mi = 0, sec = 0]) => { r.object(self).dateMillis = BigInt(localToEpoch(y + 1900, mo, d, h, mi, sec)); });

  def(ZONE, 'getTimeZone', `(${STRING})${ZONE}`, (r, _m, [id]) => { const n = r.stringCharacters(id); return zone(r, validZone(n) || /^GMT[+-]\d{1,2}(:?\d{2})?$/.test(n) ? n : 'GMT'); }, { static: true }); // unknown ids fall back to GMT, like TimeZone.getTimeZone
  def(ZONE, 'getDefault', `()${ZONE}`, r => zone(r, defaultZone().id), { static: true });
  def(ZONE, 'setDefault', `(${ZONE})V`, (r, _m, [z]) => { overrideDefault = z === null ? null : zid(r, z); }, { static: true });
  // TimeZone.toZoneId: ZoneId.of(getID(), ZoneId.SHORT_IDS)
  const toZoneId = (r, self) => afterInit(r, ZONE_ID, () => invoke(r, ZONE_ID, 'of', `(${STRING}Ljava/util/Map;)${ZONE_ID}`, [zid(r, self), r.readStatic({ owner: ZONE_ID, name: 'SHORT_IDS', type: 'Ljava/util/Map;' })]));
  def(ZONE, 'toZoneId', `()${ZONE_ID}`, (r, _m, [self]) => toZoneId(r, self));
  def(ZONE, 'getID', `()${STRING}`, (r, _m, [self]) => zid(r, self));
  // createGmtOffsetString(includeGmt, includeMinuteSeparator, offsetMillis) (hidden, libcore): "GMT" + sign + two-digit hours [+ ':'] + two-digit minutes, minutes truncated toward zero
  def(ZONE, 'createGmtOffsetString', '(ZZI)Ljava/lang/String;', (_r, _m, [includeGmt, separator, millis]) => {
    let minutes = Math.trunc(millis / 60000); const sign = minutes < 0 ? '-' : '+'; minutes = Math.abs(minutes);
    return `${includeGmt ? 'GMT' : ''}${sign}${String(Math.trunc(minutes / 60)).padStart(2, '0')}${separator ? ':' : ''}${String(minutes % 60).padStart(2, '0')}`;
  }, { static: true });
  def(ZONE, 'getRawOffset', '()I', (r, _m, [self]) => { const id = zid(r, self), year = new Date().getUTCFullYear(); return Math.min(offsetOf(id, Date.UTC(year, 0, 1)), offsetOf(id, Date.UTC(year, 6, 1))); });
  def(ZONE, 'getOffset', '(J)I', (r, _m, [self, t]) => offsetOf(zid(r, self), Number(t)));
  def(ZONE, 'useDaylightTime', '()Z', (r, _m, [self]) => { const id = zid(r, self), y = new Date().getUTCFullYear(); return offsetOf(id, Date.UTC(y, 0, 1)) !== offsetOf(id, Date.UTC(y, 6, 1)) ? 1 : 0; });
  def(ZONE, 'inDaylightTime', `(${DATE})Z`, (r, _m, [self, d]) => { const id = zid(r, self), t = Number(time(r, d)), y = new Date(t).getUTCFullYear(); return offsetOf(id, t) !== Math.min(offsetOf(id, Date.UTC(y, 0, 1)), offsetOf(id, Date.UTC(y, 6, 1))) ? 1 : 0; });
  // ---- TimeZone: names, offsets, listings (platform tz data through Intl; names are the CLDR/ICU ones Android shows) --------------------------------------------------------------------------------
  const rawOf = id => { const rules = platform.customZones?.get(id); if (rules) return rules.rawOffset; const y = new Date().getUTCFullYear(); return Math.min(offsetOf(id, Date.UTC(y, 0, 1)), offsetOf(id, Date.UTC(y, 6, 1))); };
  const savingsOf = id => { const rules = platform.customZones?.get(id); if (rules) return rules.useDaylight ? rules.dstSavings : 0; const y = new Date().getUTCFullYear(), a = offsetOf(id, Date.UTC(y, 0, 1)), b = offsetOf(id, Date.UTC(y, 6, 1)); return Math.abs(a - b); };
  const zoneDisplay = (id, daylight, long, tag) => {
    const y = new Date().getUTCFullYear(), jan = Date.UTC(y, 0, 1), jul = Date.UTC(y, 6, 1), dstInstant = offsetOf(id, jan) >= offsetOf(id, jul) ? jan : jul, stdInstant = dstInstant === jan ? jul : jan;
    const instant = daylight && savingsOf(id) !== 0 ? dstInstant : stdInstant;   // a zone without daylight time answers its standard name for daylight=true
    if (/^GMT[+-]/.test(id)) return gmtName(id, instant);
    try { const name = new Intl.DateTimeFormat(tag, { timeZone: id, timeZoneName: long ? 'long' : 'short' }).formatToParts(new Date(instant)).find(p => p.type === 'timeZoneName')?.value; if (name) return name; } catch { /* unknown id */ }
    return gmtName(id, instant);
  };
  def(ZONE, 'getDisplayName', `()${STRING}`, (r, _m, [self]) => zoneDisplay(zid(r, self), false, true, localeTag(r, null)));
  def(ZONE, 'getDisplayName', `(${LOCALE})${STRING}`, (r, _m, [self, locale]) => { if (locale === null) r.throwJava('Ljava/lang/NullPointerException;', 'locale == null'); return zoneDisplay(zid(r, self), false, true, localeTag(r, locale)); });
  const styleCheck = (r, style) => { if (style !== 0 && style !== 1) r.throwJava('Ljava/lang/IllegalArgumentException;', 'Illegal style: ' + style); };
  def(ZONE, 'getDisplayName', '(ZI)Ljava/lang/String;', (r, _m, [self, daylight, style]) => { styleCheck(r, style); return zoneDisplay(zid(r, self), !!daylight, style === 1, localeTag(r, null)); });
  def(ZONE, 'getDisplayName', `(ZI${LOCALE})${STRING}`, (r, _m, [self, daylight, style, locale]) => { styleCheck(r, style); if (locale === null) r.throwJava('Ljava/lang/NullPointerException;', 'locale == null'); return zoneDisplay(zid(r, self), !!daylight, style === 1, localeTag(r, locale)); });
  registry.staticField(ZONE, 'SHORT', 'I', () => 0); registry.staticField(ZONE, 'LONG', 'I', () => 1);
  def(ZONE, 'getDSTSavings', '()I', (r, _m, [self]) => savingsOf(zid(r, self)));
  def(ZONE, 'observesDaylightTime', '()Z', (r, _m, [self]) => { const id = zid(r, self), y = new Date().getUTCFullYear(); for (let k = 0; k < 3; k++) if (offsetOf(id, Date.UTC(y + k, 0, 1)) !== offsetOf(id, Date.UTC(y + k, 6, 1))) return 1; return 0; });
  // hasSameRules: equal raw offsets and equal offsets at the first of every month over five years (the tz database's rules are not exposed as such)
  def(ZONE, 'hasSameRules', `(${ZONE})Z`, (r, _m, [self, other]) => { if (other === null) return 0; const a = zid(r, self), b = zid(r, other), y = new Date().getUTCFullYear(); if (rawOf(a) !== rawOf(b)) return 0; for (let m = 0; m < 60; m++) { const t = Date.UTC(y + Math.floor(m / 12), m % 12, 1); if (offsetOf(a, t) !== offsetOf(b, t)) return 0; } return 1; });
  // getOffset(era, year, month, day, dayOfWeek, millis): the offset in effect at that local wall-clock time of the zone
  def(ZONE, 'getOffset', '(IIIIII)I', (r, _m, [self, era, year, month, day, dayOfWeek, millis]) => {
    if (era !== 0 && era !== 1) r.throwJava('Ljava/lang/IllegalArgumentException;', 'Illegal era ' + era);
    if (month < 0 || month > 11) r.throwJava('Ljava/lang/IllegalArgumentException;', 'Illegal month ' + month); if (day < 1 || day > 31) r.throwJava('Ljava/lang/IllegalArgumentException;', 'Illegal day ' + day);
    if (dayOfWeek < 1 || dayOfWeek > 7) r.throwJava('Ljava/lang/IllegalArgumentException;', 'Illegal day of week ' + dayOfWeek); if (millis < 0 || millis >= 86400000) r.throwJava('Ljava/lang/IllegalArgumentException;', 'Illegal millis ' + millis);
    const id = zid(r, self), wall = new Date(Date.UTC(2000, 0, 1)); wall.setUTCFullYear(era === 0 ? 1 - year : year, month, day); const local = wall.getTime() + millis;
    return offsetOf(id, local - rawOf(id));
  });
  def(ZONE, 'getAvailableIDs', `()[${STRING}`, r => { const ids = [...new Set([...Intl.supportedValuesOf('timeZone'), 'GMT', 'UTC'])].sort(), array = r.newArray(`[${STRING}`, ids.length); r.array(array).elements = ids; return array; }, { static: true });
  def(ZONE, 'getAvailableIDs', `(I)[${STRING}`, (r, _m, [raw]) => { const ids = [...new Set([...Intl.supportedValuesOf('timeZone'), 'GMT', 'UTC'])].filter(id => rawOf(id) === raw).sort(), array = r.newArray(`[${STRING}`, ids.length); r.array(array).elements = ids; return array; }, { static: true });
  def(ZONE, 'getTimeZone', `(${ZONE_ID})${ZONE}`, (r, _m, [zoneId]) => { if (zoneId === null) r.throwJava('Ljava/lang/NullPointerException;', 'zoneId == null'); return invoke(r, ZONE_ID, 'getId', `()${STRING}`, [zoneId], 'virtual', value => { const id = r.stringCharacters(value); return zone(r, validZone(id) ? id : 'GMT'); }); }, { static: true });
  for (const [name, signature] of [['setID', `(${STRING})V`], ['setRawOffset', '(I)V']]) def(ZONE, name, signature, () => { throw new APKError(`TimeZone.${name}: the virtual device shares one TimeZone object per id; mutating a zone is not modelled`, { kind: 'unsupported-timezone-mutation' }); });
  def(ZONE, 'toString', `()${STRING}`, (r, _m, [self]) => `libcore.util.ZoneInfo[id="${zid(r, self)}"]`);
  def(ZONE, 'equals', `(${OBJECT})Z`, (r, _m, [self, o]) => o !== null && typeof o === 'object' && r.object(o).tzId === zid(r, self) ? 1 : 0); def(ZONE, 'hashCode', '()I', (r, _m, [self]) => [...zid(r, self)].reduce((h, c) => (Math.imul(31, h) + c.charCodeAt(0)) | 0, 0));
  def(ZONE, 'clone', `()${OBJECT}`, (r, _m, [self]) => self);

  // ---- SimpleDateFormat ---------------------------------------------------------------------------------------------------------------------------------
  const tokens = (r, pattern) => {
    const out = []; for (let i = 0; i < pattern.length;) {
      const c = pattern[i];
      if (c === "'") { let j = i + 1, lit = ''; for (; j < pattern.length; j++) { if (pattern[j] === "'") { if (pattern[j + 1] === "'") { lit += "'"; j++; } else break; } else lit += pattern[j]; } if (j >= pattern.length) r.throwJava('Ljava/lang/IllegalArgumentException;', 'Unterminated quote'); out.push({ literal: i + 1 === j ? "'" : lit }); i = j + 1; }
      else if (/[A-Za-z]/.test(c)) { let n = 1; while (pattern[i + n] === c) n++; if (!'GyYMLwWDdFEuaHkKhmsSzZX'.includes(c)) r.throwJava('Ljava/lang/IllegalArgumentException;', `Unknown pattern character '${c}'`); out.push({ field: c, count: n }); i += n; }
      else { out.push({ literal: c }); i++; }
    } return out;
  };
  const sdf = (r, ref) => r.object(ref).sdf ?? r.throwJava('Ljava/lang/IllegalStateException;', 'SimpleDateFormat used before construction');
  const localeTag = (r, locale) => { const tag = locale ? r.object(locale).localeData?.tag : null; return tag && tag !== 'und' ? tag : platform.device?.locale || 'en-US'; };   // no Locale given: Locale.getDefault(), the device's
  // ---- java.text.DateFormatSymbols: the locale's month / weekday / am-pm / era names from the platform's CLDR data (Intl); months have 13 entries (a blank 13th), weekdays are indexed 1..7 from Sunday.
  const DFS = 'Ljava/text/DateFormatSymbols;', LOCALE_TYPE = 'Ljava/util/Locale;';
  type(DFS, OBJECT, ['Ljava/io/Serializable;', 'Ljava/lang/Cloneable;'], { allocatable: true });
  const symbols = (r, self) => r.object(self).symbols ?? r.throwJava('Ljava/lang/IllegalStateException;', 'DateFormatSymbols used before construction');
  const makeSymbols = (r, locale) => {
    const tag = localeTag(r, locale), fmt = (options, date) => new Intl.DateTimeFormat(tag, { timeZone: 'UTC', ...options }).format(date);
    const months = style => Array.from({ length: 12 }, (_, i) => fmt({ month: style }, new Date(Date.UTC(2021, i, 15)))).concat(['']);
    const weekdays = style => [''].concat(Array.from({ length: 7 }, (_, i) => fmt({ weekday: style }, new Date(Date.UTC(2021, 7, 1 + i)))));   // 2021-08-01 is a Sunday
    const part = (options, date, type) => new Intl.DateTimeFormat(tag, { timeZone: 'UTC', hour: 'numeric', hour12: true, ...options }).formatToParts(date).find(p => p.type === type)?.value ?? '';
    const eraNames = [fmt({ era: 'short', year: 'numeric' }, new Date(Date.UTC(-100, 0, 1))), fmt({ era: 'short', year: 'numeric' }, new Date(Date.UTC(2021, 0, 1)))].map(t => t.replace(/[\d\s,.]/g, '') || t);
    return { tag, months: months('long'), shortMonths: months('short'), weekdays: weekdays('long'), shortWeekdays: weekdays('short'), amPm: [part({}, new Date(Date.UTC(2021, 0, 1, 1)), 'dayPeriod'), part({}, new Date(Date.UTC(2021, 0, 1, 13)), 'dayPeriod')], eras: eraNames };
  };
  const stringArray = (r, values) => { const array = r.newArray('[Ljava/lang/String;', values.length); r.array(array).elements = [...values]; return array; };
  def(DFS, '<init>', '()V', (r, _m, [self]) => { r.object(self).symbols = makeSymbols(r, null); });
  def(DFS, '<init>', `(${LOCALE_TYPE})V`, (r, _m, [self, locale]) => { if (locale === null) r.throwJava('Ljava/lang/NullPointerException;', null); r.object(self).symbols = makeSymbols(r, locale); });
  def(DFS, 'getInstance', `()${DFS}`, r => { const o = r.allocate(DFS); r.object(o).symbols = makeSymbols(r, null); return o; }, { static: true });
  def(DFS, 'getInstance', `(${LOCALE_TYPE})${DFS}`, (r, _m, [locale]) => { if (locale === null) r.throwJava('Ljava/lang/NullPointerException;', null); const o = r.allocate(DFS); r.object(o).symbols = makeSymbols(r, locale); return o; }, { static: true });
  def('Ljava/text/DateFormat;', 'getAvailableLocales', `()[${LOCALE_TYPE}`, r => r.dispatch({ owner: DFS, name: 'getAvailableLocales', parameters: [], result: `[${LOCALE_TYPE}`, signature: `()[${LOCALE_TYPE}` }, [], 'static'), { static: true });
  def(DFS, 'getAvailableLocales', `()[${LOCALE_TYPE}`, r => { const tags = Intl.DateTimeFormat.supportedLocalesOf(['en-US', 'pt-BR', 'es-ES', 'fr-FR', 'de-DE', 'it-IT', 'ja-JP']), array = r.newArray(`[${LOCALE_TYPE}`, tags.length); r.array(array).elements = tags.map(tag => r.dispatch({ owner: LOCALE_TYPE, name: 'forLanguageTag', parameters: [STRING], result: LOCALE_TYPE, signature: `(${STRING})${LOCALE_TYPE}` }, [tag], 'static')); return array; }, { static: true });
  for (const [name, key] of [['getMonths', 'months'], ['getShortMonths', 'shortMonths'], ['getWeekdays', 'weekdays'], ['getShortWeekdays', 'shortWeekdays'], ['getAmPmStrings', 'amPm'], ['getEras', 'eras']]) def(DFS, name, `()[${STRING}`, (r, _m, [self]) => stringArray(r, symbols(r, self)[key]));   // a fresh copy each call, like the real getters
  // ---- android.icu.text.DateFormatSymbols: the same CLDR names by context (FORMAT 0 / STANDALONE 1) and width (ABBREVIATED 0 / WIDE 1 / NARROW 2), which android.text.format.DateFormat.format reads.
  // A name "in format context" is the one Intl uses next to a day number; the standalone one is the name alone. Months have 12 entries, weekdays are indexed 1..7 from Sunday (ICU4J).
  const ICU_DFS = 'Landroid/icu/text/DateFormatSymbols;'; type(ICU_DFS, OBJECT, ['Ljava/io/Serializable;', 'Ljava/lang/Cloneable;'], { allocatable: true });
  const icuWidth = (r, width) => ['short', 'long', 'narrow'][width] ?? (() => { throw new APKError(`android.icu.text.DateFormatSymbols width ${width} (SHORT and above) has no Intl equivalent and is not modelled`, { kind: 'icu-text-unsupported' }); })();
  const icuNames = (r, self, field, context, width) => {
    if (context !== 0 && context !== 1) r.throwJava('Ljava/lang/IllegalArgumentException;', 'Bad context or width argument');
    const tag = r.object(self).symbolsTag ?? r.throwJava('Ljava/lang/IllegalStateException;', 'DateFormatSymbols used before construction'), style = icuWidth(r, width);
    const name = date => { const options = field === 'month' ? { month: style, ...(context === 0 ? { day: 'numeric' } : {}) } : { weekday: style, ...(context === 0 ? { day: 'numeric', month: 'long' } : {}) }; return new Intl.DateTimeFormat(tag, { timeZone: 'UTC', ...options }).formatToParts(date).find(p => p.type === field)?.value ?? ''; };
    return field === 'month' ? Array.from({ length: 12 }, (_, i) => name(new Date(Date.UTC(2021, i, 15)))) : [''].concat(Array.from({ length: 7 }, (_, i) => name(new Date(Date.UTC(2021, 7, 1 + i)))));
  };
  for (const [signature, at] of [['()V', -1], [`(${LOCALE_TYPE})V`, 1], [`(Ljava/lang/Class;${LOCALE_TYPE})V`, 2]]) def(ICU_DFS, '<init>', signature, (r, _m, args) => { if (at > 0 && args[at] === null) r.throwJava('Ljava/lang/NullPointerException;', null); const made = makeSymbols(r, at > 0 ? args[at] : null); r.object(args[0]).symbols = made; r.object(args[0]).symbolsTag = made.tag; });
  for (const [signature, at] of [[`()${ICU_DFS}`, -1], [`(${LOCALE_TYPE})${ICU_DFS}`, 0]]) def(ICU_DFS, 'getInstance', signature, (r, _m, args) => { const o = r.allocate(ICU_DFS), made = makeSymbols(r, at >= 0 ? args[at] : null); r.object(o).symbols = made; r.object(o).symbolsTag = made.tag; return o; }, { static: true });
  // DateFormatSymbols(ULocale): the ULocale's java.util.Locale; a calendar keyword other than gregorian (the names of another calendar's months) is not modelled and fails by name
  def(ICU_DFS, '<init>', '(Landroid/icu/util/ULocale;)V', (r, _m, [self, uLocale]) => {
    if (uLocale === null) r.throwJava('Ljava/lang/NullPointerException;', null);
    const calendar = (r.object(uLocale).keywords ?? {}).ca; if (calendar && calendar !== 'gregory' && calendar !== 'iso8601') throw new APKError(`android.icu.text.DateFormatSymbols for the ${calendar} calendar is not modelled (Gregorian names only)`, { kind: 'icu-text-unsupported' });
    const made = makeSymbols(r, r.object(uLocale).locale ?? null); r.object(self).symbols = made; r.object(self).symbolsTag = made.tag;
  });
  // era names: Intl's era of a date before and after year 1 (BC, AD), long and narrow
  const eraNames = (r, self, style) => { const tag = r.object(self).symbolsTag ?? r.throwJava('Ljava/lang/IllegalStateException;', 'DateFormatSymbols used before construction'); const era = date => new Intl.DateTimeFormat(tag, { timeZone: 'UTC', era: style, year: 'numeric' }).formatToParts(date).find(part => part.type === 'era')?.value ?? ''; return [era(new Date(Date.UTC(-1, 0, 1))), era(new Date(Date.UTC(2021, 0, 1)))]; };
  def(ICU_DFS, 'getEraNames', `()[${STRING}`, (r, _m, [self]) => stringArray(r, eraNames(r, self, 'long')));
  def(ICU_DFS, 'getNarrowEras', `()[${STRING}`, (r, _m, [self]) => stringArray(r, eraNames(r, self, 'narrow')));
  def(ICU_DFS, 'getAmPmStrings', `()[${STRING}`, (r, _m, [self]) => stringArray(r, symbols(r, self).amPm)); def(ICU_DFS, 'getEras', `()[${STRING}`, (r, _m, [self]) => stringArray(r, symbols(r, self).eras));
  def(ICU_DFS, 'getMonths', `()[${STRING}`, (r, _m, [self]) => stringArray(r, icuNames(r, self, 'month', 0, 1))); def(ICU_DFS, 'getShortMonths', `()[${STRING}`, (r, _m, [self]) => stringArray(r, icuNames(r, self, 'month', 0, 0)));
  def(ICU_DFS, 'getWeekdays', `()[${STRING}`, (r, _m, [self]) => stringArray(r, icuNames(r, self, 'weekday', 0, 1))); def(ICU_DFS, 'getShortWeekdays', `()[${STRING}`, (r, _m, [self]) => stringArray(r, icuNames(r, self, 'weekday', 0, 0)));
  def(ICU_DFS, 'getMonths', `(II)[${STRING}`, (r, _m, [self, context, width]) => stringArray(r, icuNames(r, self, 'month', context, width))); def(ICU_DFS, 'getWeekdays', `(II)[${STRING}`, (r, _m, [self, context, width]) => stringArray(r, icuNames(r, self, 'weekday', context, width)));
  def(DFS, 'getZoneStrings', '()[[Ljava/lang/String;', () => { throw new APKError('DateFormatSymbols.getZoneStrings: the per-zone name table is not modelled (SimpleDateFormat z / zzzz use the platform names)', { kind: 'zone-strings-unsupported' }); });

  // ---- DateFormat.getDateInstance / getTimeInstance / getDateTimeInstance / getInstance: the locale's pattern for a style, taken from the platform's CLDR data (Intl) and turned into the
  // SimpleDateFormat pattern the formatter below runs. DateFormat.FULL=0, LONG=1, MEDIUM=2, SHORT=3 (DEFAULT=MEDIUM). U+202F / U+00A0 before AM/PM become plain spaces (Android 13 / CLDR 41).
  const DATE_FORMAT = 'Ljava/text/DateFormat;', STYLE_NAMES = ['full', 'long', 'medium', 'short'];
  for (const [name, value] of Object.entries({ FULL: 0, LONG: 1, MEDIUM: 2, SHORT: 3, DEFAULT: 2 })) registry.staticField(DATE_FORMAT, name, 'I', () => value);
  const stylePattern = (tag, dateStyle, timeStyle) => {
    const options = { timeZone: 'UTC' }; if (dateStyle !== null) options.dateStyle = STYLE_NAMES[dateStyle]; if (timeStyle !== null) options.timeStyle = STYLE_NAMES[timeStyle];
    const sample = new Date(Date.UTC(2003, 0, 2, 4, 5, 6)), parts = new Intl.DateTimeFormat(tag, options).formatToParts(sample), plain = new Intl.DateTimeFormat(tag, { timeZone: 'UTC', month: 'long', weekday: 'long' }).formatToParts(sample);
    const longMonth = plain.find(p => p.type === 'month')?.value, longWeekday = plain.find(p => p.type === 'weekday')?.value, twelve = parts.some(p => p.type === 'dayPeriod');
    const width = (value, letter) => /^0\d/.test(value) ? letter + letter : letter;
    let out = '';
    for (const { type, value } of parts) {
      switch (type) {
        case 'era': out += 'G'; break;
        case 'year': out += value.length === 2 ? 'yy' : 'y'; break;
        case 'month': out += /^\d+$/.test(value) ? width(value, 'M') : value === longMonth ? 'MMMM' : 'MMM'; break;
        case 'weekday': out += value === longWeekday ? 'EEEE' : 'EEE'; break;
        case 'day': out += width(value, 'd'); break;
        case 'hour': out += width(value, twelve ? 'h' : 'H'); break;
        case 'minute': out += 'mm'; break;
        case 'second': out += 'ss'; break;
        case 'dayPeriod': out += 'a'; break;
        case 'timeZoneName': out += value.length > 5 ? 'zzzz' : 'z'; break;
        default: { const literal = value.replace(/[\u202f\u00a0]/g, ' '); out += literal.replace(/[A-Za-z]+/g, m => `'${m}'`).replace(/^'$/, "''"); }
      }
    }
    return out;
  };
  const styled = (r, dateStyle, timeStyle, locale) => {
    for (const style of [dateStyle, timeStyle]) if (style !== null && (style < 0 || style > 3)) r.throwJava('Ljava/lang/IllegalArgumentException;', `Illegal ${style === dateStyle ? 'date' : 'time'} style ${style}`);
    const object = r.allocate(SDF), tag = localeTag(r, locale); init(r, object, stylePattern(tag, dateStyle, timeStyle), locale); return object;
  };
  for (const [name, sig, fn] of [
    ['getDateInstance', '()', r => styled(r, 2, null, null)], ['getDateInstance', '(I)', (r, style) => styled(r, style, null, null)], ['getDateInstance', `(ILjava/util/Locale;)`, (r, style, l) => styled(r, style, null, l)],
    ['getTimeInstance', '()', r => styled(r, null, 2, null)], ['getTimeInstance', '(I)', (r, style) => styled(r, null, style, null)], ['getTimeInstance', `(ILjava/util/Locale;)`, (r, style, l) => styled(r, null, style, l)],
    ['getDateTimeInstance', '()', r => styled(r, 2, 2, null)], ['getDateTimeInstance', '(II)', (r, d, t) => styled(r, d, t, null)], ['getDateTimeInstance', `(IILjava/util/Locale;)`, (r, d, t, l) => styled(r, d, t, l)],
    ['getInstance', '()', r => styled(r, 3, 3, null)],
  ]) def(DATE_FORMAT, name, `${sig}${DATE_FORMAT}`, (r, _m, a) => fn(r, ...a), { static: true });
  const init = (r, self, pattern, locale) => { if (pattern === null) r.throwJava('Ljava/lang/NullPointerException;', 'pattern == null'); const text = r.stringCharacters(pattern); r.object(self).sdf = { pattern: text, tokens: tokens(r, text), zone: defaultZone().id, lenient: true, tag: localeTag(r, locale) }; };
  def(SDF, '<init>', '()V', (r, _m, [self]) => init(r, self, "M/d/yy h:mm a", null));
  def(SDF, '<init>', `(${STRING})V`, (r, _m, [self, p]) => init(r, self, p, null));
  def(SDF, '<init>', `(${STRING}${LOCALE})V`, (r, _m, [self, p, l]) => init(r, self, p, l));
  def(SDF, 'setTimeZone', `(${ZONE})V`, (r, _m, [self, z]) => { sdf(r, self).zone = zid(r, z); }); def(SDF, 'getTimeZone', `()${ZONE}`, (r, _m, [self]) => zone(r, sdf(r, self).zone));
  def(SDF, 'setLenient', '(Z)V', (r, _m, [self, v]) => { sdf(r, self).lenient = !!v; }); def(SDF, 'isLenient', '()Z', (r, _m, [self]) => sdf(r, self).lenient ? 1 : 0);
  def(SDF, 'toPattern', `()${STRING}`, (r, _m, [self]) => sdf(r, self).pattern);
  // applyPattern compiles the new pattern before it replaces the old one (an illegal pattern letter is IllegalArgumentException and the format keeps its pattern). The localized
  // pattern letters of every locale are the standard ones on Android (libcore DateFormatSymbols.localPatternChars is ICU's pattern character set), so the localized forms are the plain ones.
  const applyPattern = (r, self, pattern) => { if (pattern === null) r.throwJava('Ljava/lang/NullPointerException;', null); const state = sdf(r, self), text = r.stringCharacters(pattern), compiled = tokens(r, text); state.pattern = text; state.tokens = compiled; };
  def(SDF, 'applyPattern', `(${STRING})V`, (r, _m, [self, pattern]) => applyPattern(r, self, pattern));
  def(SDF, 'applyLocalizedPattern', `(${STRING})V`, (r, _m, [self, pattern]) => applyPattern(r, self, pattern));
  def(SDF, 'toLocalizedPattern', `()${STRING}`, (r, _m, [self]) => sdf(r, self).pattern);
  // android.text.format.DateFormat.getBestDateTimePattern(locale, skeleton): the locale's pattern for the skeleton (src/date-skeleton.js)
  def('Landroid/text/format/DateFormat;', 'getBestDateTimePattern', `(${LOCALE}${STRING})${STRING}`, (r, _m, [locale, skeleton]) => {
    if (locale === null || skeleton === null) r.throwJava('Ljava/lang/NullPointerException;', null);
    return bestDateTimePattern(localeTag(r, locale), r.stringCharacters(skeleton));
  }, { static: true });
  // SimpleDateFormat.equals / hashCode / clone: same pattern, locale data, zone and leniency (hashCode is the pattern's, as in the original); clone copies the state
  def(SDF, 'equals', `(${OBJECT})Z`, (r, _m, [self, o]) => { if (self === o) return 1; if (o === null || typeof o !== 'object' || !r.object(o).sdf || r.typeOf(o) !== r.typeOf(self)) return 0; const a = sdf(r, self), b = sdf(r, o); return a.pattern === b.pattern && a.zone === b.zone && a.lenient === b.lenient && a.tag === b.tag ? 1 : 0; });
  def(SDF, 'hashCode', '()I', (r, _m, [self]) => { let h = 0; for (const ch of sdf(r, self).pattern) h = (Math.imul(31, h) + ch.charCodeAt(0)) | 0; return h; });
  def(SDF, 'clone', `()${OBJECT}`, (r, _m, [self]) => { const copy = r.allocate(r.typeOf(self)); r.object(copy).sdf = { ...sdf(r, self) }; return copy; });
  // An Intl.DateTimeFormat costs far more to build than to use (a list that formats a month name per row built one per row): one per locale, zone and field style.
  const intlFormats = new Map();
  const intlName = (tag, id, t, options) => {
    const timeZone = id === 'GMT' ? 'UTC' : /^GMT[+-]/.test(id) ? 'UTC' : id, key = `${tag}|${timeZone}|${Object.entries(options).join(';')}`;
    let format = intlFormats.get(key); if (!format) { if (intlFormats.size >= 256) intlFormats.clear(); intlFormats.set(key, format = new Intl.DateTimeFormat(tag, { timeZone, ...options })); }
    return format.format(new Date(t));
  };
  function formatDate(r, f, t) {
    const o = offsetOf(f.zone, t), shifted = new Date(t + o);
    const year = shifted.getUTCFullYear(), month = shifted.getUTCMonth(), day = shifted.getUTCDate();
    const hour = shifted.getUTCHours(), minute = shifted.getUTCMinutes(), second = shifted.getUTCSeconds();
    let out = '';
    const toks = f.tokens;
    for (let i = 0; i < toks.length; i++) {
      const tok = toks[i];
      if (tok.literal !== undefined) { out += tok.literal; continue; }
      const n = tok.count;
      switch (tok.field) {
        case 'G': out += year > 0 ? 'AD' : 'BC'; break;
        case 'y': case 'Y': out += n === 2 ? two(year % 100) : padNum(year, n); break;
        case 'M': case 'L': out += n >= 4 ? cachedMonthNames(f.tag, 'long')[month] : n === 3 ? cachedMonthNames(f.tag, 'short')[month] : padNum(month + 1, n); break;
        case 'd': out += padNum(day, n); break;
        case 'D': out += padNum(Math.floor((Date.UTC(year, month, day) - Date.UTC(year, 0, 0)) / 86400000), n); break;
        case 'H': out += padNum(hour, n); break; case 'k': out += padNum(hour === 0 ? 24 : hour, n); break;
        case 'h': out += padNum(hour % 12 === 0 ? 12 : hour % 12, n); break; case 'K': out += padNum(hour % 12, n); break;
        case 'm': out += padNum(minute, n); break; case 's': out += padNum(second, n); break; case 'S': out += padNum(shifted.getUTCMilliseconds(), n); break;
        case 'E': out += cachedWeekdayNames(f.tag, n >= 4 ? 'long' : 'short')[shifted.getUTCDay()]; break;
        case 'u': { const dow = shifted.getUTCDay(); out += padNum(dow === 0 ? 7 : dow, n); break; }
        case 'a': out += hour < 12 ? 'AM' : 'PM'; break;
        case 'z': out += zoneName(f, t, n >= 4); break;
        case 'Z': { const a = Math.abs(o) / 60000; out += `${o < 0 ? '-' : '+'}${two(Math.floor(a / 60))}${two(a % 60)}`; break; }
        case 'X': { if (o === 0) { out += 'Z'; break; } const a = Math.abs(o) / 60000, h = two(Math.floor(a / 60)), mm = two(a % 60); out += `${o < 0 ? '-' : '+'}${h}${n === 1 ? '' : n === 2 ? mm : ':' + mm}`; break; }
        default: throw new Error(`SimpleDateFormat field '${tok.field}' (week-based fields) is not implemented`);
      }
    }
    return out;
  }
  def(SDF, 'format', `(${DATE})${STRING}`, (r, _m, [self, d]) => { if (d === null) r.throwJava('Ljava/lang/NullPointerException;', null); return formatDate(r, sdf(r, self), Number(time(r, d))); });
  def(SDF, 'format', `(${OBJECT})${STRING}`, (r, _m, [self, d]) => formatDate(r, sdf(r, self), Number(time(r, d))));
  const monthNames = tag => Array.from({ length: 12 }, (_, i) => ({ long: new Intl.DateTimeFormat(tag, { month: 'long', timeZone: 'UTC' }).format(new Date(Date.UTC(2021, i, 1))), short: new Intl.DateTimeFormat(tag, { month: 'short', timeZone: 'UTC' }).format(new Date(Date.UTC(2021, i, 1))) }));
  class SoftParseFailure { constructor(at) { this.at = at; } }
  const parseText = (r, f, text, start = 0, soft = false) => {
    const fail = (at = 0) => { if (soft) throw new SoftParseFailure(at); hardFail(at); };
    const hardFail = (at = 0) => { const e = r.allocate(PARSE); r.dispatch({ owner: PARSE, name: '<init>', parameters: [STRING, 'I'], result: 'V', signature: `(${STRING}I)V` }, r.argumentWords([STRING, 'I'], [`Unparseable date: "${text}"`, at], { receiver: e }), 'direct'); r.object(e).errorOffset = at; r.throwJavaReference(e, `Unparseable date: "${text}"`); };
    let pos = start; const f_ = { year: 1970, month: 0, day: 1, hour: 0, minute: 0, second: 0, millis: 0, pm: null, hour12: false, offset: null, era: 1 };
    const digits = (min, max) => { const m = new RegExp(`^[+-]?\\d{${min},${max}}`).exec(text.slice(pos)); if (!m) fail(pos); pos += m[0].length; return Number(m[0]); };
    const names = monthNames(f.tag);
    for (let i = 0; i < f.tokens.length; i++) {
      const tok = f.tokens[i];
      if (tok.literal !== undefined) { if (!text.startsWith(tok.literal, pos)) fail(pos); pos += tok.literal.length; continue; }
      const n = tok.count, adjacentNumeric = f.tokens[i + 1]?.field && 'yMdHhmsSkK'.includes(f.tokens[i + 1].field), width = adjacentNumeric ? n : 10;
      switch (tok.field) {
        case 'y': case 'Y': { const start = pos, v = digits(1, adjacentNumeric ? n : 9); f_.year = n <= 2 && pos - start <= 2 ? (v < 70 ? 2000 + v : 1900 + v) : v; break; }
        case 'M': case 'L': if (n >= 3) { const hit = names.findIndex(m => text.slice(pos).toLowerCase().startsWith((n >= 4 ? m.long : m.short).toLowerCase())); if (hit < 0) fail(pos); pos += (n >= 4 ? names[hit].long : names[hit].short).length; f_.month = hit; } else f_.month = digits(1, width) - 1; break;
        case 'd': f_.day = digits(1, width); break; case 'H': f_.hour = digits(1, width); break; case 'k': f_.hour = digits(1, width) % 24; break;
        case 'h': f_.hour = digits(1, width) % 12; f_.hour12 = true; break; case 'K': f_.hour = digits(1, width); f_.hour12 = true; break;
        case 'm': f_.minute = digits(1, width); break; case 's': f_.second = digits(1, width); break; case 'S': f_.millis = digits(1, width); break;
        case 'a': { const m = /^(AM|PM)/i.exec(text.slice(pos)); if (!m) fail(pos); f_.pm = m[1].toUpperCase() === 'PM'; pos += 2; break; }
        case 'E': { const m = new RegExp(`^(${WEEKDAYS.join('|')}|${WEEKDAYS.map(d => d.slice(0, 3)).join('|')})`, 'i').exec(text.slice(pos)); if (!m) fail(pos); pos += m[0].length; break; }
        case 'Z': case 'X': case 'z': { const m = /^(Z|GMT|UTC)?([+-])(\d{2}):?(\d{2})?|^(Z|GMT|UTC)/.exec(text.slice(pos)); if (!m) fail(pos); pos += m[0].length; f_.offset = m[2] ? (m[2] === '-' ? -1 : 1) * (Number(m[3]) * 60 + Number(m[4] ?? 0)) * 60000 : 0; break; }
        case 'G': { const m = /^(AD|BC)/i.exec(text.slice(pos)); if (!m) fail(pos); pos += 2; f_.era = m[1].toUpperCase() === 'BC' ? -1 : 1; break; }
        default: throw new Error(`SimpleDateFormat parsing of field '${tok.field}' is not implemented`);
      }
    }
    if (f_.hour12 && f_.pm) f_.hour += 12;
    if (!f.lenient && (f_.month < 0 || f_.month > 11 || f_.day < 1 || f_.day > 31 || f_.hour > 23 || f_.minute > 59 || f_.second > 59)) fail(0);
    const utc = Date.UTC(f_.era < 0 ? 1 - f_.year : f_.year, f_.month, f_.day, f_.hour, f_.minute, f_.second, f_.millis);
    parseText.end = pos;   // where parsing stopped (parse(String, ParsePosition) advances the position there)
    if (f_.offset !== null) return utc - f_.offset;
    let guess = utc - offsetOf(f.zone, utc); guess = utc - offsetOf(f.zone, guess); return guess; // wall clock in the format's zone -> instant
  };
  def(SDF, 'parse', `(${STRING})${DATE}`, (r, _m, [self, s]) => { if (s === null) r.throwJava('Ljava/lang/NullPointerException;', null); const d = r.allocate(DATE); r.object(d).dateMillis = BigInt(parseText(r, sdf(r, self), r.stringCharacters(s))); return d; });
  // parse(String, ParsePosition): parses from the position's index; success moves the index past the parsed text and returns the Date, failure leaves the index and sets the error index (null result)
  const POSITION = 'Ljava/text/ParsePosition;', callV = (r, receiver, owner, name, parameters, result, args = []) => r.dispatch({ owner, name, parameters, result, signature: `(${parameters.join('')})${result}` }, [receiver, ...args], 'virtual');
  def(SDF, 'parse', `(${STRING}${POSITION})${DATE}`, (r, _m, [self, s, position]) => {
    if (s === null || position === null) r.throwJava('Ljava/lang/NullPointerException;', null);
    const index = callV(r, position, POSITION, 'getIndex', [], 'I');
    try { const millis = parseText(r, sdf(r, self), r.stringCharacters(s), index, true); callV(r, position, POSITION, 'setIndex', ['I'], 'V', [parseText.end]); const d = r.allocate(DATE); r.object(d).dateMillis = BigInt(millis); return d; }
    catch (error) { if (!(error instanceof SoftParseFailure)) throw error; callV(r, position, POSITION, 'setErrorIndex', ['I'], 'V', [error.at]); return null; }
  });
  def(SDF, 'getCalendar', '()Ljava/util/Calendar;', (r, _m, [self]) => { const f = sdf(r, self), locale = r.dispatch({ owner: LOCALE_TYPE, name: 'forLanguageTag', parameters: [STRING], result: LOCALE_TYPE, signature: `(${STRING})${LOCALE_TYPE}` }, [f.tag], 'static'); return r.dispatch({ owner: 'Ljava/util/Calendar;', name: 'getInstance', parameters: [ZONE, LOCALE_TYPE], result: 'Ljava/util/Calendar;', signature: `(${ZONE}${LOCALE_TYPE})Ljava/util/Calendar;` }, [zone(r, f.zone), locale], 'static'); });
  // setCalendar: the format takes the calendar's zone and leniency (what DateFormat.calendar carries in libcore; the calendar system is the proleptic Gregorian one, see Calendar below)
  def(SDF, 'setCalendar', '(Ljava/util/Calendar;)V', (r, _m, [self, calendar]) => {
    if (calendar === null) r.throwJava('Ljava/lang/NullPointerException;', null);
    const c = r.object(calendar).cal; if (!c) throw new APKError(`SimpleDateFormat.setCalendar(${r.typeOf(calendar)}): only the lab's Gregorian calendar is modelled`, { kind: 'unsupported-dateformat' });
    const f = sdf(r, self); f.zone = c.zone; f.lenient = c.lenient !== false;
  });
  def(SDF, 'formatToCharacterIterator', `(${OBJECT})Ljava/text/AttributedCharacterIterator;`, () => { throw new APKError('DateFormat.formatToCharacterIterator: field attributes are not modelled', { kind: 'unsupported-dateformat' }); });
  def(PARSE, '<init>', `(${STRING}I)V`, (r, _m, [self, message, offset]) => { Object.assign(r.object(self), { message, errorOffset: offset }); });
  def(PARSE, 'getErrorOffset', '()I', (r, _m, [self]) => r.object(self).errorOffset ?? 0);
  // ---- java.util.Calendar / GregorianCalendar (the Gregorian calendar with java.util.Calendar's field model: set() marks fields, get()/getTime() resolve them leniently, add() works on
  // the wall clock for date fields and on the time line for time fields, roll() wraps inside the field's range). First day of week and minimal days follow the device locale's region
  // (CLDR week data for the common regions; others use Monday / 4 days), the zone is a TimeZone object or the device default. Not modelled: Julian cutover (proleptic Gregorian), eras
  // other than AD/BC, week years, non-Gregorian types (Calendar.getInstance(...) never returns a Buddhist/Japanese calendar). ------------------------------------------------------------------------
  const CALENDAR = 'Ljava/util/Calendar;', GREGORIAN = 'Ljava/util/GregorianCalendar;', LOCALE_T = 'Ljava/util/Locale;';
  type(CALENDAR, OBJECT, ['Ljava/io/Serializable;', 'Ljava/lang/Cloneable;', 'Ljava/lang/Comparable;'], { allocatable: true }); type(GREGORIAN, CALENDAR, [], { allocatable: true });
  const F = { ERA: 0, YEAR: 1, MONTH: 2, WEEK_OF_YEAR: 3, WEEK_OF_MONTH: 4, DATE: 5, DAY_OF_MONTH: 5, DAY_OF_YEAR: 6, DAY_OF_WEEK: 7, DAY_OF_WEEK_IN_MONTH: 8, AM_PM: 9, HOUR: 10, HOUR_OF_DAY: 11, MINUTE: 12, SECOND: 13, MILLISECOND: 14, ZONE_OFFSET: 15, DST_OFFSET: 16 };
  for (const [name, value] of Object.entries({ ...F, FIELD_COUNT: 17, JANUARY: 0, FEBRUARY: 1, MARCH: 2, APRIL: 3, MAY: 4, JUNE: 5, JULY: 6, AUGUST: 7, SEPTEMBER: 8, OCTOBER: 9, NOVEMBER: 10, DECEMBER: 11, UNDECIMBER: 12, SUNDAY: 1, MONDAY: 2, TUESDAY: 3, WEDNESDAY: 4, THURSDAY: 5, FRIDAY: 6, SATURDAY: 7, AM: 0, PM: 1, ALL_STYLES: 0, SHORT: 1, LONG: 2, NARROW_FORMAT: 4, NARROW_STANDALONE: 32772, SHORT_FORMAT: 1, LONG_FORMAT: 2, SHORT_STANDALONE: 32769, LONG_STANDALONE: 32770 }))
    for (const owner of [CALENDAR, GREGORIAN]) registry.staticField(owner, name, 'I', () => value);
  registry.staticField(GREGORIAN, 'BC', 'I', () => 0); registry.staticField(GREGORIAN, 'AD', 'I', () => 1);
  const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const SUNDAY_FIRST = new Set(['US', 'CA', 'BR', 'JP', 'IN', 'MX', 'IL', 'KR', 'TW', 'HK', 'PH', 'ZA', 'CO', 'PE', 'VE', 'AR', 'CL']), SATURDAY_FIRST = new Set(['AE', 'SA', 'EG', 'DZ', 'IQ', 'JO', 'KW', 'LY', 'OM', 'QA', 'SD', 'SY', 'IR', 'AF']), ONE_DAY_WEEK = new Set(['US', 'CA', 'BR', 'JP', 'IN', 'MX', 'IL', 'KR', 'TW', 'HK', 'PH', 'ZA', 'CO', 'PE', 'VE', 'AR', 'CL', 'AU', 'AE', 'SA', 'EG']);
  const regionOf = () => (platform.device?.locale ?? 'en-US').split('-')[1] ?? 'US';
  const weekData = () => { const region = regionOf(); return { first: SUNDAY_FIRST.has(region) ? 1 : SATURDAY_FIRST.has(region) ? 7 : 2, minimal: ONE_DAY_WEEK.has(region) ? 1 : 4 }; };
  const cal = (r, ref) => r.object(ref).cal ?? r.throwJava('Ljava/lang/IllegalStateException;', 'java.util.Calendar used before construction');
  const newCalendar = (r, owner, zoneId, millis) => { const ref = r.allocate(owner), week = weekData(); r.object(ref).cal = { time: millis ?? Math.floor(r.clock.wall()), zone: zoneId ?? defaultZone().id, lenient: true, first: week.first, minimal: week.minimal, f: null, dirty: false, lastSet: [] }; return ref; };
  const dowOf = (y, mo, d) => new Date(Date.UTC(y, mo, d)).getUTCDay();
  const yearDays = y => ((y % 4 === 0 && y % 100 !== 0) || y % 400 === 0) ? 366 : 365;
  /** GregorianCalendar.WEEK_OF_YEAR: week 1 is the first week with at least `minimal` days in the new year; early January days can belong to the last week of the previous year and late December days to week 1 of the next. */
  const weekOfYear = (y, mo, d, first, minimal) => {
    const doy = Math.round((Date.UTC(y, mo, d) - Date.UTC(y, 0, 1)) / 86400000) + 1, shift = (dowOf(y, 0, 1) + 1 - first + 7) % 7;
    const w = Math.floor((doy - 1 + shift) / 7) + (7 - shift >= minimal ? 1 : 0);
    if (w === 0) return weekOfYear(y - 1, 11, 31, first, minimal);
    if (w >= 52) { const nshift = (dowOf(y + 1, 0, 1) + 1 - first + 7) % 7; if (nshift > 0 && 7 - nshift >= minimal && doy >= yearDays(y) - nshift + 1) return 1; }
    return w;
  };
  const loadFields = c => {
    if (c.f && !c.dirty) return c.f;
    if (c.dirty) resolveTime(c);
    const p = parts(c.time, c.zone), off = offsetOf(c.zone, c.time), raw = rawOffset(c.zone), hour = p.hour;
    const doy = Math.round((Date.UTC(p.year, p.month, p.day) - Date.UTC(p.year, 0, 1)) / 86400000) + 1, mshift = (dowOf(p.year, p.month, 1) + 1 - c.first + 7) % 7;
    const wom = Math.floor((p.day - 1 + mshift) / 7) + (7 - mshift >= c.minimal ? 1 : 0);
    c.f = [p.year > 0 ? 1 : 0, p.year > 0 ? p.year : 1 - p.year, p.month, weekOfYear(p.year, p.month, p.day, c.first, c.minimal), wom, p.day, doy, p.dow + 1, Math.floor((p.day - 1) / 7) + 1, hour >= 12 ? 1 : 0, hour % 12, hour, p.minute, p.second, p.millis, raw, off - raw];
    return c.f;
  };
  const rawOffset = zoneId => { const t = Date.UTC(2021, 0, 15), u = Date.UTC(2021, 6, 15); return Math.min(offsetOf(zoneId, t), offsetOf(zoneId, u)) === offsetOf(zoneId, t) && offsetOf(zoneId, t) !== offsetOf(zoneId, u) ? Math.min(offsetOf(zoneId, t), offsetOf(zoneId, u)) : offsetOf(zoneId, t); };
  /** Wall-clock components (lenient: any overflow carries) -> epoch millis in the calendar's zone. */
  const wallToEpoch = (zoneId, year, month, day, hour, minute, second, millis) => {
    const d = new Date(0); d.setUTCFullYear(year, month, day); d.setUTCHours(hour, minute, second, millis); const wall = d.getTime();
    return wallToInstant(zoneId, wall);
  };
  /** Local wall time (as UTC millis) -> instant. Normal: the one matching offset. Overlap (clocks go back): the standard-time reading. Gap (clocks go forward): the pre-transition offset, which lands after the gap. */
  const wallToInstant = (zoneId, wall) => {
    const before = offsetOf(zoneId, wall - 36 * 3600000), after = offsetOf(zoneId, wall + 36 * 3600000);
    const valid = [...new Set([before, after])].filter(o => offsetOf(zoneId, wall - o) === o);
    if (valid.length === 1) return wall - valid[0];
    if (valid.length === 2) return wall - Math.min(...valid);
    return wall - before;
  };
  function resolveTime(c) {
    const f = c.f; c.dirty = false; if (!f) return;
    const set = field => c.lastSet.includes(field);
    const year = f[F.ERA] === 0 ? 1 - f[F.YEAR] : f[F.YEAR];
    let month = f[F.MONTH], day = f[F.DAY_OF_MONTH];
    if (set(F.DAY_OF_YEAR) && !set(F.DAY_OF_MONTH) && !set(F.MONTH)) { month = 0; day = f[F.DAY_OF_YEAR]; }
    else if (set(F.DAY_OF_WEEK) && !set(F.DAY_OF_MONTH)) { const base = new Date(Date.UTC(year, month, day)); const cur = base.getUTCDay() + 1; let diff = f[F.DAY_OF_WEEK] - cur; const startShift = (cur - c.first + 7) % 7, targetShift = (f[F.DAY_OF_WEEK] - c.first + 7) % 7; diff = targetShift - startShift; day += diff; }
    else if (set(F.WEEK_OF_YEAR) && !set(F.DAY_OF_MONTH) && !set(F.MONTH)) { const jan1 = new Date(Date.UTC(year, 0, 1)).getUTCDay(), shift = (jan1 + 1 - c.first + 7) % 7, firstWeekStart = 1 - shift + (7 - shift >= c.minimal ? 0 : 7); month = 0; day = firstWeekStart + (f[F.WEEK_OF_YEAR] - 1) * 7 + ((f[F.DAY_OF_WEEK] - c.first + 7) % 7); }
    let hour; const hourOfDaySet = set(F.HOUR_OF_DAY) || !(set(F.HOUR) || set(F.AM_PM));
    hour = hourOfDaySet ? f[F.HOUR_OF_DAY] : f[F.AM_PM] * 12 + f[F.HOUR];
    if (!c.lenient && (f[F.MONTH] < 0 || f[F.MONTH] > 11 || f[F.DAY_OF_MONTH] < 1 || f[F.DAY_OF_MONTH] > daysIn(year, f[F.MONTH]) || hour < 0 || hour > 23 || f[F.MINUTE] > 59 || f[F.SECOND] > 59)) throw new RangeError('non-lenient');
    c.time = wallToEpoch(c.zone, year, month, day, hour, f[F.MINUTE], f[F.SECOND], f[F.MILLISECOND]); c.f = null; c.lastSet = [];
  }
  const daysIn = (year, month) => new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const fieldsOfCal = c => { const f = loadFields(c); return f; };
  const getField = (r, self, field) => {
    if (field < 0 || field > 16) r.throwJava('Ljava/lang/ArrayIndexOutOfBoundsException;', `length=17; index=${field}`);
    const c = cal(r, self); try { if (c.dirty) resolveTime(c); } catch (e) { if (e instanceof RangeError) r.throwJava('Ljava/lang/IllegalArgumentException;', field === F.MONTH ? 'MONTH' : 'DAY_OF_MONTH'); throw e; }
    return fieldsOfCal(c)[field];
  };
  const setField = (r, self, field, value) => { const c = cal(r, self); if (field < 0 || field > 14) r.throwJava('Ljava/lang/ArrayIndexOutOfBoundsException;', `length=17; index=${field}`); if (!c.dirty) loadFields(c); c.f = c.f.slice(); c.f[field] = value; c.dirty = true; if (!c.lastSet.includes(field)) c.lastSet.push(field); };
  const settle = (r, self) => { const c = cal(r, self); try { if (c.dirty) resolveTime(c); } catch (e) { if (e instanceof RangeError) r.throwJava('Ljava/lang/IllegalArgumentException;', 'non-lenient field out of range'); throw e; } return c; };
  for (const owner of [CALENDAR, GREGORIAN]) {
    def(owner, 'get', '(I)I', (r, _m, [self, field]) => getField(r, self, field));
    def(owner, 'set', '(II)V', (r, _m, [self, field, value]) => setField(r, self, field, value));
    def(owner, 'set', '(III)V', (r, _m, [self, y, mo, d]) => { setField(r, self, F.YEAR, y); setField(r, self, F.MONTH, mo); setField(r, self, F.DAY_OF_MONTH, d); });
    def(owner, 'set', '(IIIII)V', (r, _m, [self, y, mo, d, h, mi]) => { setField(r, self, F.YEAR, y); setField(r, self, F.MONTH, mo); setField(r, self, F.DAY_OF_MONTH, d); setField(r, self, F.HOUR_OF_DAY, h); setField(r, self, F.MINUTE, mi); });
    def(owner, 'set', '(IIIIII)V', (r, _m, [self, y, mo, d, h, mi, se]) => { setField(r, self, F.YEAR, y); setField(r, self, F.MONTH, mo); setField(r, self, F.DAY_OF_MONTH, d); setField(r, self, F.HOUR_OF_DAY, h); setField(r, self, F.MINUTE, mi); setField(r, self, F.SECOND, se); });
    def(owner, 'getTimeInMillis', '()J', (r, _m, [self]) => BigInt(settle(r, self).time)); def(owner, 'setTimeInMillis', '(J)V', (r, _m, [self, t]) => { const c = cal(r, self); c.time = Number(t); c.f = null; c.dirty = false; c.lastSet = []; });
    def(owner, 'getTime', `()${DATE}`, (r, _m, [self]) => { const d = r.allocate(DATE); r.object(d).dateMillis = BigInt(settle(r, self).time); return d; });
    def(owner, 'setTime', `(${DATE})V`, (r, _m, [self, d]) => { const c = cal(r, self); c.time = Number(time(r, d)); c.f = null; c.dirty = false; c.lastSet = []; });
    def(owner, 'getTimeZone', `()${ZONE}`, (r, _m, [self]) => zone(r, cal(r, self).zone));
    def(owner, 'setTimeZone', `(${ZONE})V`, (r, _m, [self, z]) => { const c = settle(r, self); c.zone = zid(r, z); c.f = null; });
    def(owner, 'isLenient', '()Z', (r, _m, [self]) => cal(r, self).lenient ? 1 : 0); def(owner, 'setLenient', '(Z)V', (r, _m, [self, v]) => { cal(r, self).lenient = !!v; });
    def(owner, 'getFirstDayOfWeek', '()I', (r, _m, [self]) => cal(r, self).first); def(owner, 'setFirstDayOfWeek', '(I)V', (r, _m, [self, v]) => { const c = settle(r, self); c.first = v; c.f = null; });
    def(owner, 'getMinimalDaysInFirstWeek', '()I', (r, _m, [self]) => cal(r, self).minimal); def(owner, 'setMinimalDaysInFirstWeek', '(I)V', (r, _m, [self, v]) => { const c = settle(r, self); c.minimal = v; c.f = null; });
    def(owner, 'isSet', '(I)Z', (r, _m, [self, field]) => { const c = cal(r, self); return c.dirty ? (c.lastSet.includes(field) ? 1 : 0) : 1; });
    def(owner, 'clear', '()V', (r, _m, [self]) => { const c = cal(r, self); c.time = Date.UTC(1970, 0, 1) - offsetOf(c.zone, 0); c.f = null; c.dirty = false; c.lastSet = []; c.time = wallToEpoch(c.zone, 1970, 0, 1, 0, 0, 0, 0); });
    def(owner, 'clear', '(I)V', (r, _m, [self, field]) => { const defaults = { [F.MONTH]: 0, [F.DAY_OF_MONTH]: 1, [F.HOUR_OF_DAY]: 0, [F.HOUR]: 0, [F.MINUTE]: 0, [F.SECOND]: 0, [F.MILLISECOND]: 0, [F.AM_PM]: 0, [F.YEAR]: 1970, [F.DAY_OF_YEAR]: 1 }; setField(r, self, field, defaults[field] ?? 0); });
    const monthLen = (r, self) => { const f = loadFields(settle(r, self)); return daysIn(f[F.ERA] ? f[F.YEAR] : 1 - f[F.YEAR], f[F.MONTH]); };
    const maxOf = (r, self, field) => { const c0 = settle(r, self), f = loadFields(c0); const year = f[F.ERA] ? f[F.YEAR] : 1 - f[F.YEAR]; switch (field) {
      case F.DAY_OF_MONTH: return monthLen(r, self); case F.DAY_OF_YEAR: return ((year % 4 === 0 && year % 100 !== 0) || year % 400 === 0) ? 366 : 365; case F.MONTH: return 11; case F.HOUR: return 11; case F.HOUR_OF_DAY: return 23; case F.MINUTE: case F.SECOND: return 59; case F.MILLISECOND: return 999;
      case F.DAY_OF_WEEK: return 7; case F.AM_PM: return 1; case F.WEEK_OF_MONTH: return 6; case F.WEEK_OF_YEAR: { let w = 0; for (let d = 25; d <= 31; d++) { const x = weekOfYear(year, 11, d, c0.first, c0.minimal); if (x !== 1) w = Math.max(w, x); } return w; } case F.DAY_OF_WEEK_IN_MONTH: return Math.floor((monthLen(r, self) - 1) / 7) + 1; case F.YEAR: return 292278994; case F.ERA: return 1; default: return 0; } };
    const minOf = field => ([F.DAY_OF_MONTH, F.DAY_OF_YEAR, F.DAY_OF_WEEK, F.YEAR, F.WEEK_OF_YEAR, F.WEEK_OF_MONTH, F.DAY_OF_WEEK_IN_MONTH].includes(field) ? 1 : 0);
    def(owner, 'getActualMaximum', '(I)I', (r, _m, [self, field]) => maxOf(r, self, field)); def(owner, 'getActualMinimum', '(I)I', (r, _m, [self, field]) => minOf(field));
    def(owner, 'getMaximum', '(I)I', (r, _m, [self, field]) => field === F.DAY_OF_MONTH ? 31 : field === F.DAY_OF_YEAR ? 366 : maxOf(r, self, field)); def(owner, 'getMinimum', '(I)I', (r, _m, [, field]) => minOf(field));
    def(owner, 'getLeastMaximum', '(I)I', (r, _m, [self, field]) => field === F.DAY_OF_MONTH ? 28 : field === F.DAY_OF_YEAR ? 365 : field === F.WEEK_OF_YEAR ? 52 : maxOf(r, self, field)); def(owner, 'getGreatestMinimum', '(I)I', (r, _m, [, field]) => minOf(field));
    def(owner, 'add', '(II)V', (r, _m, [self, field, amount]) => {
      const c = settle(r, self); if (!amount) return; const f = loadFields(c);
      const year = f[F.ERA] ? f[F.YEAR] : 1 - f[F.YEAR];
      const wall = (y, mo, d) => { c.time = wallToEpoch(c.zone, y, mo, d, f[F.HOUR_OF_DAY], f[F.MINUTE], f[F.SECOND], f[F.MILLISECOND]); c.f = null; };
      if (field === F.YEAR || field === F.MONTH) { const total = (field === F.YEAR ? year + amount : year) * 12 + f[F.MONTH] + (field === F.MONTH ? amount : 0), y = Math.floor(total / 12), mo = ((total % 12) + 12) % 12; wall(y, mo, Math.min(f[F.DAY_OF_MONTH], daysIn(y, mo))); }
      else if ([F.DAY_OF_MONTH, F.DAY_OF_YEAR, F.DAY_OF_WEEK].includes(field)) wall(year, f[F.MONTH], f[F.DAY_OF_MONTH] + amount);
      else if ([F.WEEK_OF_YEAR, F.WEEK_OF_MONTH, F.DAY_OF_WEEK_IN_MONTH].includes(field)) wall(year, f[F.MONTH], f[F.DAY_OF_MONTH] + 7 * amount);
      else if (field === F.AM_PM) { c.time += 12 * 3600000 * amount; c.f = null; }
      else if ([F.HOUR, F.HOUR_OF_DAY].includes(field)) { c.time += 3600000 * amount; c.f = null; } else if (field === F.MINUTE) { c.time += 60000 * amount; c.f = null; } else if (field === F.SECOND) { c.time += 1000 * amount; c.f = null; } else if (field === F.MILLISECOND) { c.time += amount; c.f = null; }
      else r.throwJava('Ljava/lang/IllegalArgumentException;', null);
    });
    const roll = (r, self, field, amount) => {
      const c = settle(r, self), f = loadFields(c), lo = minOf(field), hi = maxOf(r, self, field), span = hi - lo + 1; if (field === F.YEAR) { setField(r, self, F.YEAR, f[F.YEAR] + amount); return; }
      let value = ((f[field] - lo + amount) % span + span) % span + lo; if (field === F.DAY_OF_MONTH || field === F.MONTH) { setField(r, self, field, value); if (field === F.MONTH) { const max = daysIn(f[F.ERA] ? f[F.YEAR] : 1 - f[F.YEAR], value); if (f[F.DAY_OF_MONTH] > max) setField(r, self, F.DAY_OF_MONTH, max); } return; }
      setField(r, self, field, value);
    };
    def(owner, 'roll', '(IZ)V', (r, _m, [self, field, up]) => roll(r, self, field, up ? 1 : -1)); def(owner, 'roll', '(II)V', (r, _m, [self, field, amount]) => roll(r, self, field, amount));
    const cmp = (r, a, b) => { const x = settle(r, a).time, y = settle(r, b).time; return x < y ? -1 : x > y ? 1 : 0; };
    def(owner, 'before', `(${OBJECT})Z`, (r, _m, [self, o]) => o && r.object(o).cal && cmp(r, self, o) < 0 ? 1 : 0); def(owner, 'after', `(${OBJECT})Z`, (r, _m, [self, o]) => o && r.object(o).cal && cmp(r, self, o) > 0 ? 1 : 0);
    def(owner, 'compareTo', `(${CALENDAR})I`, (r, _m, [self, o]) => cmp(r, self, o)); def(owner, 'compareTo', `(${OBJECT})I`, (r, _m, [self, o]) => cmp(r, self, o));
    def(owner, 'equals', `(${OBJECT})Z`, (r, _m, [self, o]) => { if (!o || !r.object(o).cal) return 0; const a = settle(r, self), b = settle(r, o); return a.time === b.time && a.zone === b.zone && a.lenient === b.lenient && a.first === b.first && a.minimal === b.minimal ? 1 : 0; });
    def(owner, 'hashCode', '()I', (r, _m, [self]) => { const c = settle(r, self); return (Number(BigInt.asIntN(32, BigInt(c.time))) ^ c.first ^ c.minimal) | 0; });
    def(owner, 'clone', `()${OBJECT}`, (r, _m, [self]) => { const c = settle(r, self), ref = r.allocate(r.typeOf(self)); r.object(ref).cal = { ...c, f: null, lastSet: [] }; return ref; });
    def(owner, 'getDisplayName', `(II${LOCALE_T})${STRING}`, (r, _m, [self, field, style]) => { const f = loadFields(settle(r, self)); const long = (style & 3) !== 1;
      if (field === F.MONTH) return long ? MONTHS[f[F.MONTH]] : MONTHS[f[F.MONTH]].slice(0, 3); if (field === F.DAY_OF_WEEK) return long ? WEEKDAYS[f[F.DAY_OF_WEEK] - 1] : WEEKDAYS[f[F.DAY_OF_WEEK] - 1].slice(0, 3);
      if (field === F.AM_PM) return f[F.AM_PM] ? 'PM' : 'AM'; if (field === F.ERA) return f[F.ERA] ? (long ? 'AD' : 'AD') : 'BC'; return null; });
    def(owner, 'toInstant', `()${INSTANT}`, (r, _m, [self]) => invoke(r, INSTANT, 'ofEpochMilli', `(J)${INSTANT}`, [BigInt(settle(r, self).time)]));
    def(owner, 'getCalendarType', `()${STRING}`, () => 'gregory');
    def(owner, 'toString', `()${STRING}`, (r, _m, [self]) => { const c = settle(r, self); return `java.util.GregorianCalendar[time=${c.time},areFieldsSet=true,lenient=${c.lenient},zone=${c.zone},firstDayOfWeek=${c.first},minimalDaysInFirstWeek=${c.minimal}]`; });
  }
  def(CALENDAR, 'getInstance', `()${CALENDAR}`, r => newCalendar(r, GREGORIAN), { static: true });
  def(CALENDAR, 'getInstance', `(${ZONE})${CALENDAR}`, (r, _m, [z]) => newCalendar(r, GREGORIAN, z ? zid(r, z) : undefined), { static: true });
  def(CALENDAR, 'getInstance', `(${LOCALE_T})${CALENDAR}`, r => newCalendar(r, GREGORIAN), { static: true });
  def(CALENDAR, 'getInstance', `(${ZONE}${LOCALE_T})${CALENDAR}`, (r, _m, [z]) => newCalendar(r, GREGORIAN, z ? zid(r, z) : undefined), { static: true });
  def(GREGORIAN, '<init>', '()V', (r, _m, [self]) => { const fresh = newCalendar(r, GREGORIAN); r.object(self).cal = r.object(fresh).cal; });
  def(GREGORIAN, '<init>', `(${ZONE})V`, (r, _m, [self, z]) => { const fresh = newCalendar(r, GREGORIAN, z ? zid(r, z) : undefined); r.object(self).cal = r.object(fresh).cal; });
  def(GREGORIAN, '<init>', `(${LOCALE_T})V`, (r, _m, [self]) => { const fresh = newCalendar(r, GREGORIAN); r.object(self).cal = r.object(fresh).cal; });
  def(GREGORIAN, '<init>', `(${ZONE}${LOCALE_T})V`, (r, _m, [self, z]) => { const fresh = newCalendar(r, GREGORIAN, z ? zid(r, z) : undefined); r.object(self).cal = r.object(fresh).cal; });
  for (const signature of ['(III)V', '(IIIII)V', '(IIIIII)V']) def(GREGORIAN, '<init>', signature, (r, _m, [self, y, mo, d, h = 0, mi = 0, se = 0]) => { const fresh = newCalendar(r, GREGORIAN); const c = r.object(fresh).cal; c.time = wallToEpoch(c.zone, y, mo, d, h, mi, se, 0); r.object(self).cal = c; });
  // The Julian cutover: the model is the proleptic Gregorian calendar, so the pure Gregorian change (Long.MIN_VALUE: what code that wants ISO dates for any year sets, e.g. serializers
  // of timestamps) is exactly this model and is accepted; any real cutover would need Julian dates, which are not modelled, and fails naming it. The default (1582-10-15) is reported.
  const GREGORIAN_CUTOVER = -12219292800000n, PURE_GREGORIAN = -(2n ** 63n);
  def(GREGORIAN, 'setGregorianChange', `(${DATE})V`, (r, _m, [self, date]) => {
    if (date === null) r.throwJava('Ljava/lang/NullPointerException;', null);
    const millis = BigInt(time(r, date));
    if (millis !== PURE_GREGORIAN && millis !== GREGORIAN_CUTOVER) throw new APKError(`GregorianCalendar.setGregorianChange(${millis}): a Julian cutover other than the pure Gregorian calendar is not modelled (the lab's calendar is proleptic Gregorian)`, { kind: 'unsupported-calendar' });
    r.object(self).gregorianChange = millis;
  });
  def(GREGORIAN, 'getGregorianChange', `()${DATE}`, (r, _m, [self]) => { const d = r.allocate(DATE); r.object(d).dateMillis = r.object(self).gregorianChange ?? GREGORIAN_CUTOVER; return d; });
  def(GREGORIAN, 'isLeapYear', '(I)Z', (r, _m, [, year]) => ((year % 4 === 0 && year % 100 !== 0) || year % 400 === 0) ? 1 : 0);
  def(GREGORIAN, 'toZonedDateTime', `()Ljava/time/ZonedDateTime;`, (r, _m, [self]) => {   // ZonedDateTime.ofInstant(Instant.ofEpochMilli(getTimeInMillis()), ZoneId.of(zone))
    const c = settle(r, self);
    return invoke(r, INSTANT, 'ofEpochMilli', `(J)${INSTANT}`, [BigInt(c.time)], 'static', instant => invoke(r, ZONE_ID, 'of', `(${STRING})${ZONE_ID}`, [c.zone], 'static',
      zoneId => invoke(r, 'Ljava/time/ZonedDateTime;', 'ofInstant', `(${INSTANT}${ZONE_ID})Ljava/time/ZonedDateTime;`, [instant, zoneId]), null, [instant]));
  });
  return { ...registry, interfaces: registry.interfacesOf };
}
