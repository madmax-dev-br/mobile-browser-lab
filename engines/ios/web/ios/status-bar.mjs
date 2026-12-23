// The virtual device's status bar: system chrome drawn by the page from page/ios/status-bar-metrics.json (measured from the iOS Simulator by tools/measure-status-bar.mjs), on its own canvas
// above the app's canvas. The shapes are our own vector drawings from the measured geometry (rounded rectangles, three concentric arcs and a sector, a polygon bolt); no Apple artwork, no SF Symbols
// outlines, no Apple font: the time uses the page's system-ui stack (San Francisco on Apple devices, another face elsewhere; it is centred on the measured centre, not scaled to the measured width).
// layoutStatusBar(metrics, state) -> primitives in points (pure: the unit tests check them against the metrics); drawStatusBar(ctx, prims, scale, ...) paints them.
//
// state: { time: 'HH:MM' | 'H:MM' (as shown), battery: 0..100, charging, wifi: 0..3 | null (hidden), wifiFailed, cellular: 0..4 | null (indicator absent), content: 'dark' | 'light' (the colour of the icons and the time:
// 'dark' = black on a light screen), width: device width in points (the right cluster is anchored to the trailing edge, the time to the leading edge; only 402 pt is measured) }

const num = (h) => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
export const MEASURED_WIDTH = 402;

export function layoutStatusBar(m, s) {
  const dark = s.content === 'light', fg = dark ? m.colors.dark.fg : m.colors.light.fg, dx = (s.width ?? MEASURED_WIDTH) - MEASURED_WIDTH, out = [];
  const trackAlpha = dark ? m.battery.trackAlphaDark : m.battery.trackAlphaLight, absent = s.cellular === null || s.cellular === undefined;
  // time: centred on the measured ink centre; baseline = the digits' bottom (the time was measured with two-digit hours)
  const f = m.time.fontFit?.[0]?.match(/^(\d+(?:\.\d+)?) (\w+)/), size = f ? Number(f[1]) : 17, weight = { regular: 400, medium: 500, semibold: 600, bold: 700 }[f?.[2]] ?? 600;
  out.push({ kind: 'text', text: s.time, centerX: m.time.centerX, baseline: m.time.baselineY, size, weight, color: fg });
  if (s.cellular !== null && s.cellular !== undefined) m.signal.bars.forEach((b, i) => out.push({ kind: 'rrect', part: 'signal', index: i, x: b.x + dx, y: b.y, w: b.w, h: b.h, r: b.r, color: fg, alpha: i < s.cellular ? 1 : m.signal.inactiveAlpha }));
  if (s.wifi !== null && s.wifi !== undefined) {
    const w = m.wifi.fit, wx = dx + (absent ? m.signal.cellular.absentShift.wifi : 0);
    out.push({ kind: 'wifi', cx: w.cx + wx, cy: w.cy, R: [w.R1, w.R2, w.R3], thickness: w.thickness, halfAngle: w.halfAngle, level: s.wifiFailed ? 0 : s.wifi, color: fg, dimAlpha: m.wifi.dimAlpha });
  }
  // battery: body (track), fill clipped to the body, cap, bolt
  const b = m.battery, bx = dx + (absent ? m.signal.cellular.absentShift.battery : 0), fillRight = Math.min(b.body.x + b.body.w, b.fillEdgeIntercept + b.fillEdgeSlopePerPercent * s.battery);
  const low = s.battery <= b.lowThresholdPercent && !s.charging, fillColor = s.charging ? b.colors.charging : low ? b.colors.low : fg;
  out.push({ kind: 'rrect', part: 'battery-track', x: b.body.x + bx, y: b.body.y, w: b.body.w, h: b.body.h, r: b.body.r, color: fg, alpha: s.battery >= 100 ? 0 : trackAlpha });
  out.push({ kind: 'battery-fill', x: b.body.x + bx, y: b.body.y, w: Math.max(0, fillRight - b.body.x), h: b.body.h, clip: { x: b.body.x + bx, y: b.body.y, w: b.body.w, h: b.body.h, r: b.body.r }, color: fillColor });
  out.push({ kind: 'rrect', part: 'battery-cap', x: b.cap.x + bx, y: b.cap.y, w: b.cap.w, h: b.cap.h, r: [0, b.cap.h / 4, b.cap.h / 4, 0], color: s.charging ? b.colors.charging : fg, alpha: s.charging || s.battery >= 100 ? 1 : trackAlpha });   // a D: flat against the body, rounded outside
  if (s.charging) out.push({ kind: 'polygon', part: 'bolt', points: boltPoints(b.bolt, bx), color: b.bolt.color, halo: 1.3 });
  return out;
}

/** The bolt: a polygon through the measured mask rows (left edge down, right edge up). */
export function boltPoints(bolt, dx) {
  const rows = bolt.polygonRows, left = rows.map(([y, a]) => [bolt.x + a + dx, bolt.y + y]), right = rows.map(([y, , b]) => [bolt.x + b + dx, bolt.y + y]).reverse();
  return [...left, ...right];
}

export function drawStatusBar(ctx, prims, scale, { background = null } = {}) {
  const c = ctx.canvas; ctx.save(); ctx.setTransform(scale, 0, 0, scale, 0, 0); ctx.clearRect(0, 0, c.width / scale, c.height / scale);
  if (background) { ctx.fillStyle = background; ctx.fillRect(0, 0, c.width / scale, c.height / scale); }
  const rgba = (hex, a = 1) => { const [r, g, b] = num(hex); return `rgba(${r},${g},${b},${a})`; };
  const rr = (x, y, w, h, r) => { ctx.beginPath(); ctx.roundRect(x, y, w, h, r); };
  for (const p of prims) {
    if (p.kind === 'text') {
      ctx.font = `${p.weight} ${p.size}px system-ui, -apple-system, "Segoe UI", sans-serif`; ctx.fillStyle = rgba(p.color); ctx.textBaseline = 'alphabetic'; ctx.textAlign = 'left';
      const t = ctx.measureText(p.text), x = p.centerX - (t.actualBoundingBoxRight - t.actualBoundingBoxLeft) / 2; ctx.fillText(p.text, x, p.baseline);
    } else if (p.kind === 'rrect') { if (p.alpha <= 0) continue; ctx.fillStyle = rgba(p.color, p.alpha); rr(p.x, p.y, p.w, p.h, p.r); ctx.fill(); }
    else if (p.kind === 'wifi') {
      const top = -Math.PI / 2;
      p.R.forEach((R, i) => {
        ctx.fillStyle = rgba(p.color, i < p.level ? 1 : p.dimAlpha); ctx.beginPath();
        if (i === 0) { ctx.moveTo(p.cx, p.cy); ctx.arc(p.cx, p.cy, R, top - p.halfAngle, top + p.halfAngle); ctx.closePath(); }
        else { ctx.arc(p.cx, p.cy, R, top - p.halfAngle, top + p.halfAngle); ctx.arc(p.cx, p.cy, R - p.thickness, top + p.halfAngle, top - p.halfAngle, true); ctx.closePath(); }
        ctx.fill();
      });
    } else if (p.kind === 'battery-fill') {
      ctx.save(); rr(p.clip.x, p.clip.y, p.clip.w, p.clip.h, p.clip.r); ctx.clip(); ctx.fillStyle = rgba(p.color); ctx.fillRect(p.x, p.y, p.w, p.h); ctx.restore();
    } else if (p.kind === 'polygon') {
      const path = () => { ctx.beginPath(); p.points.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y))); ctx.closePath(); };
      ctx.lineJoin = 'round';
      if (p.halo) { ctx.save(); ctx.globalCompositeOperation = 'destination-out'; ctx.lineWidth = p.halo; path(); ctx.stroke(); ctx.fill(); ctx.restore(); }   // the bolt is knocked out of the fill with a thin outline, as on the device
      ctx.fillStyle = rgba(p.color); ctx.strokeStyle = rgba(p.color); ctx.lineWidth = 0.7; path(); ctx.fill(); ctx.stroke();
    }
  }
  ctx.restore();
}

const timeFmtCache = new Map();
function timeFormatterFor(timeZone) {
  const key = timeZone ?? '';
  let fmt = timeFmtCache.get(key);
  if (fmt === undefined) {
    try { fmt = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone }); }
    catch { fmt = null; }
    if (timeFmtCache.size > 32) timeFmtCache.clear();
    timeFmtCache.set(key, fmt);
  }
  return fmt;
}

/** "HH:MM" or "H:MM" for the clock: fixed 'HH:MM' text (as typed in Controls) or the real time in the device's time zone and locale. */
export function clockText({ mode, fixed, hour24, timeZone, locale }, now = new Date()) {
  let h, mi;
  if (mode === 'fixed') { const m = /^(\d{1,2}):(\d{2})$/.exec(String(fixed).trim()); [h, mi] = m ? [Number(m[1]) % 24, Number(m[2]) % 60] : [9, 41]; }
  else {
    const fmt = timeFormatterFor(timeZone);
    if (fmt) {
      const parts = fmt.formatToParts(now);
      h = Number(parts.find((p) => p.type === 'hour').value) % 24;
      mi = Number(parts.find((p) => p.type === 'minute').value);
    } else {
      h = now.getHours(); mi = now.getMinutes();
    }
  }
  void locale;
  const hh = hour24 ? String(h).padStart(2, '0') : String(h % 12 === 0 ? 12 : h % 12);   // 12-hour clocks show no AM/PM in the status bar
  return `${hh}:${String(mi).padStart(2, '0')}`;
}
