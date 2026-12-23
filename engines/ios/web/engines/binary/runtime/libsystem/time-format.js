// strftime / strptime / nl_langinfo / confstr of the lab's libSystem, in the C locale (the only one the lab has, libsystem/locale.js) and the device's
// zone (UTC, libsystem/device.js). strftime and strptime follow Apple's Libc (FreeBSD's tzcode strftime and FreeBSD's strptime as Apple ships them), checked
// against macOS by tests/src/strftime.c: unknown conversions print their letter, E and O modifiers are accepted and ignored, the - _ 0 flags pick the padding,
// %z prints the zone's offset from tm_isdst (not tm_gmtoff) as Apple's build does, %Z prints tm_zone or tzname[tm_isdst]; strptime's %z and %s and a "GMT"
// %Z convert the parsed time to the local zone at the end, its %n and %t need at least one white-space character, and it has no %G.
import { n, s32, u32, setErrno, E } from './libc.js';

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const C_TIME = { c: '%a %b %e %H:%M:%S %Y', x: '%m/%d/%y', X: '%H:%M:%S', r: '%I:%M:%S %p', date: '%a %b %e %H:%M:%S %Z %Y', am: 'AM', pm: 'PM' };
const isleap = y => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
const START_OF_MONTH = [[0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334, 365], [0, 31, 60, 91, 121, 152, 182, 213, 244, 274, 305, 335, 366]];
// days from 1970-01-01 to a proleptic Gregorian date (month 0-11 and day may be out of range: they carry, as timegm's normalization does)
export function daysFromCivil(year, month, day) {
  year += Math.floor(month / 12); month = ((month % 12) + 12) % 12;
  const y = month < 2 ? year - 1 : year, era = Math.floor(y / 400), yoe = y - era * 400, mp = (month + 10) % 12;   // month 0-11; mp counts from March
  const doy = Math.floor((153 * mp + 2) / 5) + day - 1, doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}
// struct tm (Darwin arm64): nine ints, then long tm_gmtoff at 40 and char *tm_zone at 48
const TM = ['sec', 'min', 'hour', 'mday', 'mon', 'year', 'wday', 'yday', 'isdst'];
const readTm = (mem, at) => { const t = {}; TM.forEach((k, i) => { t[k] = mem.int32(at + 4 * i); }); t.gmtoff = Number(BigInt.asIntN(64, mem.read64(at + 40))); t.zone = mem.readPtr(at + 48); return t; };
// seconds since the epoch of a broken-down UTC time, normalizing every field (timegm; mktime in the device's zone, UTC)
export const tmSeconds = t => BigInt(daysFromCivil(t.year + 1900, t.mon, 1)) * 86400n + BigInt((t.mday - 1) * 86400 + t.hour * 3600 + t.min * 60 + t.sec);   // a BigInt: the full time_t range
// the broken-down UTC time of `secs` (gmtime)
export function civil(secs) {
  const S = BigInt(secs), D = S >= 0n ? S / 86400n : -((-S + 86399n) / 86400n), days = Number(D), rem = Number(S - D * 86400n), z = days + 719468, era = Math.floor(z / 146097), doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365), doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153), mday = doy - Math.floor((153 * mp + 2) / 5) + 1, mon = mp < 10 ? mp + 2 : mp - 10, year = yoe + era * 400 + (mon < 2 ? 1 : 0);
  return { sec: rem % 60, min: Math.floor(rem / 60) % 60, hour: Math.floor(rem / 3600), mday, mon, year: year - 1900, wday: ((days % 7) + 11) % 7, yday: START_OF_MONTH[isleap(year) ? 1 : 0][mon] + mday - 1, isdst: 0, gmtoff: 0 };
}

export function addTimeFormat(lib, data, ctx) {
  const zoneName = () => ctx.device?.timeZone ?? 'UTC';
  const tzname = dst => dst ? '   ' : zoneName();   // tzname[1] of a zone without daylight time is tzcode's "   " (libsystem/extra.js)
  const C = (n, w) => String(n).padStart(w, '0');
  // the padding of each numeric conversion (Apple's fmt_padding table): default, -, _, 0
  const pad = (v, kind, flag) => { const w = kind === 'year' ? 4 : kind === 'yday' ? 3 : 2, s = String(Math.abs(v)), neg = v < 0 ? '-' : '';
    const style = flag === '-' ? 'none' : flag === '_' ? 'space' : flag === '0' ? 'zero' : kind === 'space' ? 'space' : 'zero';
    const width = kind === 'space' ? 2 : w; return style === 'none' ? neg + s : style === 'space' ? (neg + s).padStart(width, ' ') : neg + s.padStart(width - neg.length, '0'); };
  const d02 = v => (v < 0 ? '-' + C(-v, 2) : C(v, 2));   // C's "%02d"
  // _yconv: the century and/or the two-digit year of a + b, as tzcode prints them (with "-0" for a negative year whose century is 0)
  const yconv = (a, b, top, yy) => {
    let trail = (a % 100) + (b % 100), lead = Math.trunc(a / 100) + Math.trunc(b / 100) + Math.trunc(trail / 100); trail %= 100;
    if (trail < 0 && lead > 0) { trail += 100; lead--; } else if (lead < 0 && trail > 0) { trail -= 100; lead++; }
    let out = ''; if (top) out += lead === 0 && trail < 0 ? '-0' : d02(lead); if (yy) out += d02(trail < 0 ? -trail : trail); return out; };
  const isoWeek = t => {   // tzcode's ISO 8601 week and week-based year
    let year = t.year, base = 1900, yday = t.yday; const wday = t.wday;
    for (;;) { const len = isleap(year + base) ? 366 : 365, bot = ((yday + 11 - wday) % 7) - 3; let top = bot - (len % 7); if (top < -3) top += 7; top += len;
      if (yday >= top) { base++; return { w: 1, year, base }; } if (yday >= bot) return { w: 1 + Math.trunc((yday - bot) / 7), year, base };
      base--; yday += isleap(year + base) ? 366 : 365; } };
  const fmt = (format, t, mkt) => {
    let out = '';
    for (let i = 0; i < format.length; i++) {
      if (format[i] !== '%') { out += format[i]; continue; }
      let flag = null;
      for (;;) {
        const ch = format[++i];
        if (ch === undefined) { i--; out += '%'; break; }
        if (ch === 'E' || ch === 'O') { if (format[i - 1] === 'E' || format[i - 1] === 'O') { out += ch; break; } continue; }
        if (ch === '-' || ch === '_' || ch === '0') { if (flag) { out += ch; break; } flag = ch; continue; }
        const v = (value, kind = 'two') => pad(value, kind, flag);
        const h12 = t.hour % 12 === 0 ? 12 : t.hour % 12;
        switch (ch) {
          case 'A': out += t.wday >= 0 && t.wday < 7 ? DAYS[t.wday] : '?'; break;
          case 'a': out += t.wday >= 0 && t.wday < 7 ? DAYS[t.wday].slice(0, 3) : '?'; break;
          case 'B': out += t.mon >= 0 && t.mon < 12 ? MONTHS[t.mon] : '?'; break;
          case 'b': case 'h': out += t.mon >= 0 && t.mon < 12 ? MONTHS[t.mon].slice(0, 3) : '?'; break;
          case 'C': out += yconv(t.year, 1900, true, false); break;
          case 'c': out += fmt(C_TIME.c, t, mkt); break;
          case 'D': out += fmt('%m/%d/%y', t, mkt); break;
          case 'd': out += v(t.mday); break;
          case 'e': out += v(t.mday, 'space'); break;
          case 'F': out += fmt('%Y-%m-%d', t, mkt); break;
          case 'H': out += v(t.hour); break;
          case 'I': out += v(h12); break;
          case 'j': out += v(t.yday + 1, 'yday'); break;
          case 'k': out += v(t.hour, 'space'); break;
          case 'l': out += v(h12, 'space'); break;
          case 'M': out += v(t.min); break;
          case 'm': out += v(t.mon + 1); break;
          case 'n': out += '\n'; break;
          case 'p': out += t.hour >= 12 ? C_TIME.pm : C_TIME.am; break;
          case 'R': out += fmt('%H:%M', t, mkt); break;
          case 'r': out += fmt(C_TIME.r, t, mkt); break;
          case 'S': out += v(t.sec); break;
          case 's': out += String(mkt()); break;
          case 'T': out += fmt('%H:%M:%S', t, mkt); break;
          case 't': out += '\t'; break;
          case 'U': out += v(Math.trunc((t.yday + 7 - t.wday) / 7)); break;
          case 'u': out += String(t.wday === 0 ? 7 : t.wday); break;
          case 'V': out += v(isoWeek(t).w); break;
          case 'G': { const w = isoWeek(t); out += yconv(w.year, w.base, true, true); break; }
          case 'g': { const w = isoWeek(t); out += yconv(w.year, w.base, false, true); break; }
          case 'v': out += fmt('%e-%b-%Y', t, mkt); break;
          case 'W': out += v(Math.trunc((t.yday + 7 - (t.wday ? t.wday - 1 : 6)) / 7)); break;
          case 'w': out += String(t.wday); break;
          case 'X': out += fmt(C_TIME.X, t, mkt); break;
          case 'x': out += fmt(C_TIME.x, t, mkt); break;
          case 'y': out += yconv(t.year, 1900, false, true); break;
          case 'Y': out += yconv(t.year, 1900, true, true); break;
          case 'Z': out += t.zoneText !== null ? t.zoneText : t.isdst >= 0 ? tzname(t.isdst !== 0) : ''; break;
          case 'z': if (t.isdst >= 0) out += '+0000'; break;   // -timezone (or -altzone): the device's zone is UTC with no daylight time
          case '+': out += fmt(C_TIME.date, t, mkt); break;
          default: out += ch;   // '%' and every unknown conversion: the character itself
        }
        break;
      }
    }
    return out;
  };
  const strftime = (p, buf, max, fmtPtr, tmPtr) => {
    const t = readTm(p.memory, tmPtr); t.zoneText = t.zone ? p.readString(t.zone) : null;
    const s = new TextEncoder().encode(fmt(p.readString(fmtPtr), t, () => tmSeconds(t)));
    if (s.length >= max) return 0;   // the result and its NUL must fit
    p.memory.copyIn(buf, s); p.memory.setByte(buf + s.length, 0); return s.length;
  };
  lib.strftime = (p, c) => strftime(p, n(c, 0), n(c, 1), n(c, 2), n(c, 3));
  lib.strftime_l = (p, c) => strftime(p, n(c, 0), n(c, 1), n(c, 2), n(c, 3));   // (…, locale): the C locale

  // ---- strptime
  const isspace = b => b === 32 || (b >= 9 && b <= 13), isdigit = b => b >= 48 && b <= 57;
  const lowerEq = (bytes, at, word) => { for (let k = 0; k < word.length; k++) { const b = bytes[at + k]; if (b === undefined) return false; const x = b >= 65 && b <= 90 ? b + 32 : b, y = word.charCodeAt(k) | 32; if (x !== y) return false; } return true; };
  const firstWday = y => (((daysFromCivil(y, 0, 1) + 4) % 7) + 7) % 7;   // the weekday of January 1 (1970-01-01 was a Thursday)
  // _strptime: parses bytes from `at` with format `f` into `tm`; returns the index where it stopped, or -1. Each call (a sub-format such as %D is a call of
  // its own, as in FreeBSD) has its own century, year and flags and ends by filling in what they determine; g.gmt is shared (%s, %z, "GMT")
  const parse = (bytes, at, f, tm, g) => {
    const Y = 1, MON = 2, MDAY = 4, YDAY = 8, WDAY = 16;
    let flags = 0, dayOffset = -1, weekOffset = 0, century = -1, year = -1;
    const num = (max, lo, hi) => { if (!isdigit(bytes[at])) return null; let i = 0, len = max; while (len && isdigit(bytes[at])) { i = i * 10 + bytes[at++] - 48; len--; } return i < lo || i > hi ? null : i; };
    for (let k = 0; k < f.length;) {
      const ch = f[k++];
      if (ch !== '%') { if (isspace(ch.charCodeAt(0))) { while (at < bytes.length && isspace(bytes[at])) at++; } else if (bytes[at++] !== ch.charCodeAt(0)) return -1; continue; }
      let alt = '', c;
      for (;;) { c = f[k++]; if ((c === 'E' || c === 'O') && !alt) { alt = c; continue; } break; }
      if ((c === 'E' || c === 'O') && alt) continue;   // a second modifier ends the conversion (Apple's breaks out of its switch)
      const sub = (format, add) => { const r = parse(bytes, at, format, tm, g); if (r < 0) return false; at = r; flags |= add; return true; };
      switch (c) {
        case '%': if (bytes[at++] !== 37) return -1; break;
        case '+': if (!sub(C_TIME.date, WDAY | MON | MDAY | Y)) return -1; break;
        case 'C': { if (!isdigit(bytes[at])) return -1; century = num(2, 0, 99); flags |= Y; break; }
        case 'c': if (!sub(C_TIME.c, WDAY | MON | MDAY | Y)) return -1; break;
        case 'D': if (!sub('%m/%d/%y', MON | MDAY | Y)) return -1; break;
        case 'F': if (!sub('%Y-%m-%d', MON | MDAY | Y)) return -1; break;
        case 'R': if (!sub('%H:%M', 0)) return -1; break;
        case 'r': if (!sub(C_TIME.r, 0)) return -1; break;
        case 'T': if (!sub('%H:%M:%S', 0)) return -1; break;
        case 'X': if (!sub(C_TIME.X, 0)) return -1; break;
        case 'x': if (!sub(C_TIME.x, MON | MDAY | Y)) return -1; break;
        case 'j': { const i = num(3, 1, 366); if (i === null) return -1; tm.yday = i - 1; flags |= YDAY; break; }
        case 'M': case 'S': { if (at >= bytes.length || isspace(bytes[at])) break; const i = num(2, 0, c === 'M' ? 59 : 60); if (i === null) return -1; if (c === 'M') tm.min = i; else tm.sec = i; break; }
        case 'H': case 'I': case 'k': case 'l': { const h24 = c === 'H' || c === 'k', i = num(2, h24 ? 0 : 1, h24 ? 23 : 12); if (i === null) return -1; tm.hour = i; break; }
        case 'p': {
          if (tm.hour > 12) return -1;
          if (lowerEq(bytes, at, C_TIME.am)) { if (tm.hour === 12) tm.hour = 0; at += C_TIME.am.length; break; }
          if (lowerEq(bytes, at, C_TIME.pm)) { if (tm.hour !== 12) tm.hour += 12; at += C_TIME.pm.length; break; }
          return -1; }
        case 'A': case 'a': {
          let i = 0, len = 0; for (; i < 7; i++) { if (lowerEq(bytes, at, DAYS[i])) { len = DAYS[i].length; break; } if (lowerEq(bytes, at, DAYS[i].slice(0, 3))) { len = 3; break; } }
          if (i === 7) return -1; at += len; tm.wday = i; flags |= WDAY; break; }
        case 'U': case 'W': { const i = num(2, 0, 53); if (i === null) return -1; dayOffset = c === 'U' ? 0 : 1; weekOffset = i; break; }
        case 'u': case 'w': { if (!isdigit(bytes[at])) return -1; const i = bytes[at++] - 48; if (i > 7 || (c === 'u' && i < 1) || (c === 'w' && i > 6)) return -1; tm.wday = i % 7; flags |= WDAY; break; }
        case 'e': if (at < bytes.length && isspace(bytes[at])) at++;   // falls through: %e may start with the blank strftime pads it with
        case 'd': { const i = num(2, 1, 31); if (i === null) return -1; tm.mday = i; flags |= MDAY; break; }
        case 'B': case 'b': case 'h': {
          let i = 12, len = 0;
          if (alt === 'O') { if (c === 'B') for (i = 0; i < 12; i++) if (lowerEq(bytes, at, MONTHS[i])) { len = MONTHS[i].length; break; } }   // the C locale's alternative month names are the names
          else { for (i = 0; i < 12; i++) if (lowerEq(bytes, at, MONTHS[i])) { len = MONTHS[i].length; break; }
            if (i === 12) for (i = 0; i < 12; i++) if (lowerEq(bytes, at, MONTHS[i].slice(0, 3))) { len = 3; break; } }
          if (i === 12) return -1; tm.mon = i; at += len; flags |= MON; break; }
        case 'm': { const i = num(2, 1, 12); if (i === null) return -1; tm.mon = i - 1; flags |= MON; break; }
        case 's': {   // strtol (white space, a sign, digits; nothing parsed is 0 and leaves the buffer as it was), then gmtime_r
          let k2 = at, neg = false, v = 0n; while (isspace(bytes[k2])) k2++; if (bytes[k2] === 43 || bytes[k2] === 45) { neg = bytes[k2] === 45; k2++; }
          if (isdigit(bytes[k2])) { while (isdigit(bytes[k2])) v = v * 10n + BigInt(bytes[k2++] - 48); if (neg) v = -v; at = k2; }
          if (v > 0x7fffffffffffffffn || v < -0x8000000000000000n) return -1;
          Object.assign(tm, civil(Number(v))); g.gmt = true; flags |= YDAY | WDAY | MON | MDAY | Y; break; }
        case 'Y': case 'y': {
          if (at >= bytes.length || isspace(bytes[at])) break;
          const i = num(c === 'Y' ? 4 : 2, 0, 9999); if (i === null) return -1;
          if (c === 'Y') century = Math.trunc(i / 100); year = i % 100; flags |= Y; break; }
        case 'Z': {
          let k2 = at; while (k2 < bytes.length && bytes[k2] >= 65 && bytes[k2] <= 90) k2++;
          if (k2 > at) { const z = String.fromCharCode(...bytes.subarray(at, k2));
            if (z === 'GMT') g.gmt = true; else if (z === tzname(false)) tm.isdst = 0; else if (z === tzname(true)) tm.isdst = 1; else return -1;
            at = k2; }
          break; }
        case 'z': {
          let sign = 1; if (bytes[at] !== 43) { if (bytes[at] === 45) sign = -1; else return -1; } at++;
          let i = 0; for (let len = 4; len > 0; len--) { if (!isdigit(bytes[at])) return -1; i = i * 10 + bytes[at++] - 48; }
          tm.hour -= sign * Math.trunc(i / 100); tm.min -= sign * (i % 100); g.gmt = true; break; }
        case 'n': case 't': if (!isspace(bytes[at])) return -1; while (isspace(bytes[at])) at++; break;
        default: return -1;
      }
    }
    if (century !== -1 || year !== -1) { if (year === -1) year = 0; if (century === -1) { if (year < 69) year += 100; } else year += century * 100 - 1900; tm.year = year; }
    if (!(flags & YDAY) && (flags & Y)) {
      if ((flags & (MON | MDAY)) === (MON | MDAY)) { tm.yday = START_OF_MONTH[isleap(tm.year + 1900) ? 1 : 0][tm.mon] + (tm.mday - 1); flags |= YDAY; }
      else if (dayOffset !== -1) {
        const fwo = firstWday(tm.year + 1900); if (weekOffset === 0 && fwo === dayOffset) return -1;   // no incomplete week 0
        let tmpwday; if (!(flags & WDAY)) { tmpwday = dayOffset; flags |= WDAY; } else tmpwday = tm.wday;
        let tmpyday = (7 - fwo + dayOffset) % 7 + (weekOffset - 1) * 7 + (tmpwday - dayOffset + 7) % 7;
        if (tmpyday < 0) { if (flags & WDAY) return -1; tmpyday = 0; }
        tm.yday = tmpyday; flags |= YDAY;
      }
    }
    if ((flags & (Y | YDAY)) === (Y | YDAY)) {
      const L = () => START_OF_MONTH[isleap(tm.year + 1900) ? 1 : 0];
      if (!(flags & MON)) { let i = 0; while (tm.yday >= L()[i]) i++; if (i > 12) { i = 1; tm.yday -= L()[12]; tm.year++; } tm.mon = i - 1; flags |= MON; }
      if (!(flags & MDAY)) { tm.mday = tm.yday - L()[tm.mon] + 1; flags |= MDAY; }
      if (!(flags & WDAY)) { tm.wday = (firstWday(tm.year + 1900) + tm.yday) % 7; flags |= WDAY; }
    }
    return at;
  };
  const strptime = (p, bufPtr, fmtPtr, tmPtr) => {
    const mem = p.memory, bytes = mem.cString(bufPtr).slice(), tm = readTm(mem, tmPtr), g = { gmt: false };
    const at = parse(bytes, 0, p.readString(fmtPtr), tm, g);
    if (at < 0) return 0;
    const out = g.gmt ? civil(tmSeconds(tm)) : tm;   // a GMT time is made local at the end: timegm, then localtime_r in the device's zone (UTC)
    TM.forEach((k, i) => mem.writeU32(tmPtr + 4 * i, out[k] >>> 0));
    if (g.gmt) { mem.write64(tmPtr + 40, 0n); mem.writePtr(tmPtr + 48, ctx.tzNamePtr ??= p.allocString(zoneName())); }
    return bufPtr + at;
  };
  lib.strptime = (p, c) => strptime(p, n(c, 0), n(c, 1), n(c, 2));
  lib.strptime_l = (p, c) => strptime(p, n(c, 0), n(c, 1), n(c, 2));

  // ---- nl_langinfo in the C locale (Darwin's item numbers, <langinfo.h>); an unknown item gives ""
  const INFO = ['US-ASCII', C_TIME.c, C_TIME.x, C_TIME.X, C_TIME.r, 'AM', 'PM', ...DAYS, ...DAYS.map(d => d.slice(0, 3)), ...MONTHS, ...MONTHS.map(m => m.slice(0, 3))];
  Object.assign(INFO, { 45: '', 46: '', 47: '', 48: '', 49: '', 50: '.', 51: '', 52: '^[yY]', 53: '^[nN]', 54: 'yes', 55: 'no', 56: '', 57: 'md' });
  const infoPtrs = new Map();
  const langinfo = (p, item) => { const s = INFO[item] ?? ''; if (!infoPtrs.has(s)) infoPtrs.set(s, p.allocString(s)); return infoPtrs.get(s); };
  lib.nl_langinfo = (p, c) => langinfo(p, s32(c, 0));
  lib.nl_langinfo_l = (p, c) => langinfo(p, s32(c, 0));

  // ---- confstr (Apple's Libc values; the per-user directories are the app container's, as the sandbox gives an iOS app)
  const CONF = { 1: '/usr/bin:/bin:/usr/sbin:/sbin', 14: '_POSIX_V6_LP64_OFF64' };
  for (const k of [2, 3, 4, 7, 10, 13, 20, 21, 22, 23, 26, 27, 30, 31, 34, 35]) CONF[k] = '';
  for (const k of [5, 6, 24, 25]) CONF[k] = '-W 32';
  for (const k of [8, 9, 11, 12, 28, 29, 32, 33]) CONF[k] = '-W 64';
  const home = () => (ctx.env?.HOME ?? '/private/var/mobile/Containers/Data/Application/00000000-0000-4000-8000-000000000001').replace(/\/$/, '');
  const userDir = k => k === 65536 ? home() + '/' : k === 65537 ? (ctx.env?.TMPDIR ? ctx.env.TMPDIR.replace(/\/?$/, '/') : home() + '/tmp/') : k === 65538 ? home() + '/Library/Caches/' : null;   // NOT YET MEASURED on a device: _CS_DARWIN_USER_DIR as the container root
  lib.confstr = (p, c) => {
    const name = s32(c, 0), buf = n(c, 1), len = n(c, 2), value = CONF[name] ?? userDir(name);
    if (value === null || value === undefined) { setErrno(p, E.INVAL); return 0; }
    const bytes = new TextEncoder().encode(value);
    if (buf && len) { const k = Math.min(bytes.length, len - 1); p.memory.copyIn(buf, bytes.subarray(0, k)); p.memory.setByte(buf + k, 0); }
    return bytes.length + 1;
  };
  // timegm / mktime in the device's zone (UTC), normalizing the structure as they do (fields carried, tm_wday / tm_yday set)
  // Apple's refuse a time before 1900 (and one whose year does not fit tm_year): -1 with EOVERFLOW, the structure untouched
  const normalize = (p, at) => { const mem = p.memory, t = readTm(mem, at), secs = tmSeconds(t), out = civil(secs);
    if (out.year < 0 || out.year > 0x7fffffff) { setErrno(p, E.OVERFLOW); return BigInt.asUintN(64, -1n); }
    TM.forEach((k, i) => mem.writeU32(at + 4 * i, out[k] >>> 0)); mem.write64(at + 40, 0n); mem.writePtr(at + 48, ctx.tzNamePtr ??= p.allocString(zoneName())); return BigInt.asUintN(64, secs); };
  lib.timegm = lib.mktime = (p, c) => normalize(p, n(c, 0));
  // gmtime / localtime (the device's zone is UTC): NULL with EOVERFLOW when the year does not fit tm_year
  const brokenDown = (p, secs, out) => { const t = civil(secs); if (t.year > 0x7fffffff || t.year < -0x80000000) { setErrno(p, E.OVERFLOW); return 0; }
    const mem = p.memory; TM.forEach((k, i) => mem.writeU32(out + 4 * i, t[k] >>> 0)); mem.write64(out + 40, 0n); mem.writePtr(out + 48, ctx.tzNamePtr ??= p.allocString(zoneName())); return out; };
  lib.gmtime_r = lib.localtime_r = (p, c) => brokenDown(p, BigInt.asIntN(64, p.memory.read64(n(c, 0))), n(c, 1));
  lib.gmtime = lib.localtime = (p, c) => brokenDown(p, BigInt.asIntN(64, p.memory.read64(n(c, 0))), ctx.tmBuf ??= p.malloc(64));
}
