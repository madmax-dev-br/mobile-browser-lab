// A custom symbol of an app's asset catalog (an Xcode .symbolset, compiled by actool into a vector-glyph rendition, layout
// 1017): its outline for UIKit to size and draw itself (UIServices.m, UIImage symbol images). The rendition's raw data is
// a compiled SVG (the glyph's paths in the template's units, a group transform mapping them into a viewBox that is the
// glyph's bounds at the reference point size); its metrics record (TLV 1018) gives the reference point size, the
// baseline and cap height and the padding UIKit adds around the glyph (read from one synthetic symbol,
// tests/apps/uikit-symbolimage: the padding values are the ones the iOS reference's image sizes need, at every point size
// from 6 to 120: tests/expected/apps/uikit-symbolimage-top.log). The SVG's path data is flattened here into the painter's
// path commands (move, line, cubic, close; quadratic curves and arcs converted to cubics), in viewBox units.
//
// symbolGlyph(car, name, { weight, size }) -> { values: Float64Array, weight, size } | { why } | null (no symbol of that name):
//   values = [the weight and size it used (below), reference point size, baseline offset, cap height, unknown (0), padding left, top, right, bottom,
//             viewBox width, height, path count, then per path: rule (0 nonzero, 1 even-odd), value count, the commands
//             (0 x y move, 1 x y line, 3 c1x c1y c2x c2y x y cubic, 4 close)]
// The weight and size asked for (UIImageSymbolWeight 1...9, glyph size 1 small, 2 medium, 3 large) pick the rendition;
// a symbol without them answers its regular medium glyph (or the first it has), and the weight and size it used.

import { extractSvgGlyphPaths } from '../assetscar/reader/svg-raster.mjs';

const WEIGHTS = { Ultralight: 1, Thin: 2, Light: 3, Regular: 4, Medium: 5, Semibold: 6, Bold: 7, Heavy: 8, Black: 9 };
const SIZES = { Small: 1, Medium: 2, Large: 3 };
const dec = new TextDecoder();

export function symbolGlyph(car, name, { weight = 4, size = 2 } = {}) {
  if (!car) return null;
  const ident = car.facets?.get?.(name)?.attributes?.identifier;
  const all = car.renditions.filter((r) => r.type === 'vector-glyph' && (r.name === name || (ident !== undefined && r.key?.identifier === ident)));
  if (!all.length) return null;
  const w = (r) => WEIGHTS[r.traits?.glyphWeight] ?? 4, s = (r) => SIZES[r.traits?.glyphSize] ?? 2;
  const r = all.find((x) => w(x) === weight && s(x) === size) ?? all.find((x) => w(x) === 4 && s(x) === 2) ?? all[0];
  const tlv = r.csi.tlv?.find((t) => t.type === 1018);
  if (!tlv || tlv.data.length < 36) return { why: `the symbol "${name}" has no glyph metrics record of the known form (TLV 1018)` };
  const dv = new DataView(tlv.data.buffer, tlv.data.byteOffset, tlv.data.byteLength);
  const pointSize = dv.getUint32(4, true), f = (i) => dv.getFloat32(8 + 4 * i, true);
  const metrics = [pointSize, f(0), f(1), f(2), f(3), f(4), f(5), f(6)];
  let svg;
  try { svg = dec.decode(car.rawData(r)); } catch (e) { return { why: `the symbol "${name}"'s glyph could not be read (${e.message})` }; }
  if (!/viewBox\s*=/.test(svg)) return { why: `the symbol "${name}"'s compiled SVG has no viewBox` };
  const paths = [];
  let count = 0;
  let vw = 0, vh = 0;
  try {
    const parsed = extractSvgGlyphPaths(svg, { zeroOrigin: true });
    vw = parsed.viewBox[2]; vh = parsed.viewBox[3];
    for (const p of parsed.paths) {
      paths.push(p.rule === 'evenodd' ? 1 : 0, p.ops.length, ...p.ops);
      count++;
    }
  } catch (e) { return { why: `the symbol "${name}"'s glyph outline could not be read (${e.message})` }; }
  return { values: Float64Array.from([w(r), s(r), ...metrics, vw, vh, count, ...paths]), weight: w(r), size: s(r) };
}
