// The app's compiled asset catalog (the bundle's Assets.car, as actool wrote it) as the host's image and color provider:
// the `images` option of swiftuiHost (swiftui-host.mjs), answering `swiftui_host_image_info` / `swiftui_host_color_info`
// with the same numbers the wasm route's image-assets.mjs gives from the source *.xcassets, but from the binary catalog
// through the assetscar front's reader (../../assetscar/reader/car.mjs), with its rendition selection (select.mjs: idiom
// phone, the device scale, light/dark appearance, display gamut P3 as on every current iPhone).
//   image(name, scale, dark) -> [id, pixel width, pixel height, scale, template (0 none, 1 template, 2 original),
//                                cap insets top, leading, bottom, trailing (points), resizing (-1 none, 0 stretch, 1 tile)] | null
//   color(name, dark, gamut = the option's) -> [r, g, b, a] (extended sRGB) | null
//   data(name) -> { bytes (Uint8Array, byte-identical to the data set's file), uti } | null   (NSDataAsset)
//   bitmap(id, dpr) -> { width, height, rgba (straight alpha) } | null   (for a painter)
//   encoded(id) -> { bytes, type: 'jpeg' } | null   (a JPEG rendition's file, for a decoder on the app's side)
//   appIcon(name, { dark, pixels }) -> { width, height, rgba (straight alpha), from } | { why }: the app's icon (Info.plist's
//                            CFBundleIconName) for the home screen, its light or dark variant (reader/select.mjs selectAppIcon)
//   why(name, scale, dark) -> the reason image() answers null or the bitmap fails, by name | null
//   pending(name, scale, dark) -> null, or a function answering true once the rendition's pixels are ready: a HEIF (HEVC)
//                                rendition is decoded asynchronously by the browser's HEVC decoder (WebCodecs VideoDecoder,
//                                ../../assetscar/reader/heif-decode.mjs), started by the first pending() of it; the host
//                                function that asked holds the calling guest thread until then (process.waitForEmbedder), and
//                                onDecoded() is called when the decode settles (the embedder wakes the run). Where the browser
//                                has no HEVC decoder (or its decode fails) the lookup still answers the image's size and scale, as
//                                iOS's lazily decoded image does, and its pixels fail by name: bitmap() answers null and reports
//                                why (the painter lists the image as not drawn), never a placeholder; a HEIF file whose container
//                                cannot be read answers nil, why() naming that.
//   heifStats() -> { decoded, alphaApproximate, alphaApproximateNote, failed, ms, decoders: [...], last: [...] }   (for the run's report)
// Group ids are assigned in the order of first request per (appearance, scale, name), as image-assets.mjs does per (appearance, name).
// A colour stored in another colour space than sRGB, or a rendition the reader cannot decode, is reported through
// `report` (never converted silently).
import { openCar } from '../assetscar/reader/car.mjs';
import { parseHeif, describeHeif } from '../assetscar/reader/heif.mjs';
import { decodeHeifImage } from '../assetscar/reader/heif-decode.mjs';
import { rasterizeSvgSync, svgDimensions } from '../assetscar/reader/svg-raster.mjs';

const pdfBoxSize = (raw) => {
  const txt = new TextDecoder('latin1').decode(raw.subarray(0, Math.min(raw.length, 65536)));
  const m = /\/(?:CropBox|MediaBox)\s*\[\s*([+-]?[\d.]+)\s+([+-]?[\d.]+)\s+([+-]?[\d.]+)\s+([+-]?[\d.]+)\s*\]/.exec(txt);
  if (!m) return null;
  const w = Math.abs(Number(m[3]) - Number(m[1])), h = Math.abs(Number(m[4]) - Number(m[2]));
  return (w > 0 && h > 0) ? { width: w, height: h } : null;
};

const vectorKindOf = (r, car) => {
  const vf = r.vectorFormat?.toLowerCase();
  if (vf === 'pdf' || vf === 'svg') return vf;
  try {
    const raw = car.rawData(r);
    if (raw.length >= 5 && raw[0] === 0x25 && raw[1] === 0x50 && raw[2] === 0x44 && raw[3] === 0x46) return 'pdf';
    const head = new TextDecoder().decode(raw.subarray(0, Math.min(raw.length, 256)));
    if (/<svg\b/i.test(head)) return 'svg';
  } catch { /* fall through */ }
  return null;
};

// A HEIF image with alpha whose alpha plane the browser's HEVC decoder handed back in limited range: the lab expands it, but on macOS
// VideoToolbox larger alpha planes come back offset by 16 and clipped instead of scaled, which cannot be told apart from the frame, so the
// result is approximate. Accepted by the owner on 2026-12-07 (no size-based correction). N is the largest edge error
// measured against the Mac ImageIO oracle on the 21-heif-images app (assetscar/FORMAT.md section 10).
export const HEIF_ALPHA_APPROXIMATE_LEVELS = 36;
export const HEIF_ALPHA_APPROXIMATE = `alpha approximate (browser HEVC decoder returns limited-range alpha; up to ${HEIF_ALPHA_APPROXIMATE_LEVELS} levels at edges)`;

const TEMPLATE = { template: 1, original: 2 };

// what the catalog stores for a rendition, for a reason that names a gap by its format: layout (code and name), pixel
// format, payload and compression (an internal link names its atlas's), size, scale, flags, the source file's name
export function renditionDetails(car, r) {
  const c = r.csi, p = c.payload, tag = p.length >= 4 ? String.fromCharCode(p[3], p[2], p[1], p[0]) : '';
  const parts = [`layout ${c.layout} ${c.layoutName}`, `pixel format '${c.pixelFormat}'`, `payload '${tag || 'none'}'`];
  if (r.link) { const a = car.linkTarget(r.link, r); parts.push(`internal link to ${a ? `${a.csi.name} (${a.compression ?? 'unknown compression'})` : 'a missing atlas'}`); }
  else if (r.compression) parts.push(`compression ${r.compression}`);
  if (r.vectorFormat) parts.push(`vector source ${r.vectorFormat}`);
  if (c.width || c.height) parts.push(`${c.width}x${c.height} px`);
  parts.push(`scale ${r.scale}`, `flags 0x${c.flags.toString(16)}`);
  if (c.name) parts.push(`file "${c.name}"`);
  return parts.join(', ');
}

// [r, g, b, a] of a color set in extended sRGB (gamma-encoded, sign kept beyond 0...1), or null for a colour space this
// does not convert. Display P3: its transfer curve (the sRGB one) to linear, the standard linear P3 -> linear sRGB matrix (both
// D65), encoded again; the same conversion as the lab UIKit's colorWithDisplayP3Red: and SwiftUI's Color.Resolved(displayP3Red:)
// (measured on the iOS reference for P3 (1, 0, 0): SwiftUI 1.0931 -0.2266 -0.1504, UIKit 1.0931 -0.2268 -0.1501).
const P3_TO_SRGB = [[1.2249401, -0.2249404, 0], [-0.0420569, 1.0420571, 0], [-0.0196376, -0.0786361, 1.0982735]];
const decode = (v) => { const a = Math.abs(v); return Math.sign(v) * (a <= 0.04045 ? a / 12.92 : ((a + 0.055) / 1.055) ** 2.4); };
const encode = (v) => { const a = Math.abs(v); return Math.sign(v) * (a <= 0.0031308 ? a * 12.92 : 1.055 * a ** (1 / 2.4) - 0.055); };
export function toExtendedSRGB(space, comps) {
  const [r, g, b, a = 1] = comps;
  if (space === 'srgb' || space === 'extended srgb') return [r, g, b, a];
  if (space === 'extended linear srgb') return [encode(r), encode(g), encode(b), a];
  if (space === 'p3') { const lin = [decode(r), decode(g), decode(b)]; return [...P3_TO_SRGB.map((row) => encode(row[0] * lin[0] + row[1] * lin[1] + row[2] * lin[2])), a]; }
  return null;
}

// options.heif: the HEVC decoder environment ({ VideoDecoder, EncodedVideoChunk }, the global ones by default), or false: this
// embedder offers none (named as such); options.onDecoded(): a HEIF decode settled (the embedder wakes the waiting thread)
export function createCarAssets(bytes, { car: existingCar = null, report = () => {}, gamut = 'P3', heif = undefined, onDecoded = () => {} } = {}) {
  const car = existingCar ?? openCar(bytes);
  const groups = [], ids = new Map();
  const select = (name, scale, dark) => car.select(name, { idiom: 'phone', scale: Math.round(scale) || 3, appearance: dark ? 'dark' : 'light', gamut });
  // HEIF renditions: one decode per source rendition (an image, or the atlas images link into): { status: 'decoding' | 'ready' | 'failed', why }
  const heifState = new Map(), hs = { decoded: 0, alphaApproximate: 0, failed: 0, ms: 0, decoders: new Set(), last: [] };
  const heifEnv = heif === false ? null : { VideoDecoder: heif?.VideoDecoder ?? globalThis.VideoDecoder, EncodedVideoChunk: heif?.EncodedVideoChunk ?? globalThis.EncodedVideoChunk };
  const noDecoder = heif === false ? 'this embedder offers no HEVC (H.265) decoder' : 'this browser has no WebCodecs VideoDecoder, so it cannot decode HEVC (H.265)';
  const heifStart = (name, src) => {
    let st = heifState.get(src);
    if (st) return st;
    const fail = (why) => { st.status = 'failed'; st.why = why; hs.failed++; hs.last.push(`"${name}": ${why}`); if (hs.last.length > 8) hs.last.shift(); report(`image "${name}": its HEIF rendition is not decoded: ${why} (${renditionDetails(car, src)})`); };
    st = { status: 'decoding', why: null }; heifState.set(src, st);
    let desc;
    try { desc = describeHeif(parseHeif(car.heifFile(src))); } catch (e) { fail(`the HEIF file cannot be read (${e.message})`); return st; }
    st.desc = desc;
    if (!heifEnv || typeof heifEnv.VideoDecoder !== 'function') { fail(noDecoder); return st; }
    const t0 = performance.now();
    decodeHeifImage(desc, heifEnv).then((d) => {
      car.provideDecoded(src, { width: d.width, height: d.height, rgba: d.rgba });
      const ms = performance.now() - t0, dec = d.decoder;
      const alphaApprox = !!desc.alpha && dec.alphaSamplesRange === 'limited';
      if (alphaApprox) hs.alphaApproximate++;
      st.status = 'ready'; hs.decoded++; hs.ms += ms; hs.decoders.add(`${dec.name} ${dec.codec}${dec.alphaCodec ? ` + alpha ${dec.alphaCodec}` : ''}`);
      st.decoder = dec;
      report(`image "${name}": HEIF rendition decoded by the browser's ${dec.name} (${dec.codec}${dec.alphaCodec ? `, alpha plane ${dec.alphaCodec}` : ''}; ${dec.items} coded item${dec.items === 1 ? '' : 's'}${dec.grid ? `, grid of ${dec.grid}` : ''}; ${dec.frameFormat} frames, samples ${dec.samplesRange} range; Y'CbCr ${dec.matrix} ${dec.imageRange} range converted by the lab, chroma upsampled bilinearly) in ${ms.toFixed(0)} ms: ${d.width}x${d.height}${desc.alpha ? ' with alpha' : ''}${desc.icc ? `, colour profile ${desc.icc.description ?? 'ICC'} not applied` : ''}${alphaApprox ? `; ${HEIF_ALPHA_APPROXIMATE} (assetscar/FORMAT.md section 10)` : ''} (an approximation of the system decoder: within the tolerance measured in assetscar/FORMAT.md section 10)`);
    }, (e) => fail(e.kind === 'heif-no-hevc-decoder' ? e.message : `the browser's HEVC decoder failed (${e.message})`)).finally(() => onDecoded());
    return st;
  };
  const heifOf = (r) => (r && r.type === 'image' ? car.heifSource(r) : null);
  return {
    car,
    pending(name, scale, dark) {
      const r = select(name, scale, dark), src = heifOf(r);
      if (!src) return null;
      const st = heifStart(name, src);
      return st.status === 'decoding' ? () => st.status !== 'decoding' : null;
    },
    heifStats: () => ({ decoded: hs.decoded, alphaApproximate: hs.alphaApproximate, alphaApproximateNote: hs.alphaApproximate ? HEIF_ALPHA_APPROXIMATE : null, failed: hs.failed, ms: Math.round(hs.ms), decoders: [...hs.decoders], last: [...hs.last] }),
    image(name, scale, dark) {
      const r = select(name, scale, dark);
      if (!r || (r.type !== 'image' && r.type !== 'vector')) return null;
      if (r.type === 'vector') {
        const vecKind = vectorKindOf(r, car);
        if (!vecKind) return null;
        const reqScale = Math.round(scale) || 3;
        let ptW = r.width && r.scale ? r.width / r.scale : (r.width || 0);
        let ptH = r.height && r.scale ? r.height / r.scale : (r.height || 0);
        if (!ptW || !ptH) {
          try {
            const raw = car.rawData(r);
            const dim = vecKind === 'pdf' ? pdfBoxSize(raw) : svgDimensions(raw);
            if (dim?.width > 0 && dim?.height > 0) { ptW ||= dim.width; ptH ||= dim.height; }
          } catch { /* fallback below */ }
        }
        ptW ||= 24; ptH ||= 24;
        const key = `${dark ? 1 : 0}:${reqScale}:${name}`;
        let id = ids.get(key);
        if (id === undefined) { id = groups.length; groups.push({ name, dark, rendition: r, reqScale, ptW, ptH, vecKind }); ids.set(key, id); }
        const caps = r.slicing?.capInsets, rs = r.scale || 1;
        return [id, Math.max(1, Math.round(ptW * reqScale)), Math.max(1, Math.round(ptH * reqScale)), reqScale, TEMPLATE[r.templateRenderingIntent] ?? 0,
          ...(caps ? [caps.top / rs, caps.left / rs, caps.bottom / rs, caps.right / rs] : [0, 0, 0, 0]),
          r.slicing ? (r.slicing.center === 'tile' ? 1 : 0) : -1];
      }
      const src = heifOf(r);
      // decoding: nil (the host waits with pending() first). A HEIF file whose container cannot be read is nil, as CGImageSource answers
      // NULL for it; one whose container reads but whose pixels the embedder cannot decode (no HEVC decoder, or the decoder failed) is an
      // image of the rendition's size and scale whose pixels are not available: CoreUI's images of HEIF renditions decode lazily (documented:
      // CGImageSourceCreateImageAtIndex defers decoding to drawing unless kCGImageSourceShouldCacheImmediately), so UIImage(named:) is not nil
      // on iOS. Drawing it fails by name: bitmap() answers null and reports why, the painter lists it as not drawn, never a placeholder.
      if (src) { const st = heifStart(name, src); if (st.status === 'decoding' || (st.status === 'failed' && !st.desc)) return null; }
      const key = `${dark ? 1 : 0}:${Math.round(scale) || 3}:${name}`;   // a rendition per appearance and scale (a trait collection may ask for another scale than the screen's)
      let id = ids.get(key);
      if (id === undefined) { id = groups.length; groups.push({ name, dark, rendition: r }); ids.set(key, id); }
      const s = r.scale || 1, caps = r.slicing?.capInsets;
      return [id, r.width, r.height, s, TEMPLATE[r.templateRenderingIntent] ?? 0,
        ...(caps ? [caps.top / s, caps.left / s, caps.bottom / s, caps.right / s] : [0, 0, 0, 0]),
        r.slicing ? (r.slicing.center === 'tile' ? 1 : 0) : -1];
    },
    // a color set's components in extended sRGB, for the appearance and a display gamut ('P3', the device's, or 'sRGB': the
    // variant a SwiftUI environment whose displayGamut is sRGB picks). Display P3 and extended linear sRGB are converted
    // (toExtendedSRGB); a gray is its white on every channel (measured on the iOS reference: gray gamma 2.2 0.5 -> 0.5)
    color(name, dark, wanted) {
      const r = car.select(name, { idiom: 'phone', scale: 3, appearance: dark ? 'dark' : 'light', gamut: (wanted ?? gamut) === 'sRGB' ? 'sRGB' : 'P3' });
      if (!r || r.type !== 'color') return null;
      const c = r.color;
      if (c.components.length === 2) return [c.components[0], c.components[0], c.components[0], c.components[1]];
      const conv = toExtendedSRGB(c.colorSpace, c.components);
      if (!conv) { report(`color "${name}": colour space ${c.colorSpace} is not converted (components used as sRGB)`); return c.components.slice(0, 4); }
      return conv;
    },
    data(name) {
      const r = select(name, 3, false);
      if (!r || r.type !== 'data') return null;
      return { bytes: car.rawData(r), uti: r.uti ?? '' };
    },
    // why image(name, scale, dark) answered null, or why bitmap() of its id did: a sentence naming the cause (for the
    // run's report of lookups that answered nil); null when the image is there and decodes
    why(name, scale, dark) {
      const facet = car.facets.get(name);
      if (!facet) {
        const other = [...car.facets.keys()].find((k) => k.toLowerCase() === String(name).toLowerCase());
        return other ? `no asset named "${name}" in this catalog (it has "${other}": names are case-sensitive)` : `no asset named "${name}" in this catalog`;
      }
      const r = select(name, scale, dark);
      if (!r) return `the asset "${name}" has no rendition for this device (idiom phone, scale ${Math.round(scale) || 3}, ${dark ? 'dark' : 'light'} appearance)`;
      if (r.type === 'color') return `"${name}" is a color set, not an image`;
      if (r.type === 'data') return `"${name}" is a data set, not an image`;
      if (r.type === 'vector') {
        const k = vectorKindOf(r, car);
        return k ? null : `"${name}" found, but its vector rendition could not be read (${renditionDetails(car, r)})`;
      }
      if (r.type !== 'image') return `"${name}" found, but its rendition kind ${r.type} is not an image the lab reads (${renditionDetails(car, r)})`;
      if (r.compression === 'jpeg') return null;   // decoded by the app's side (encoded())
      const src = heifOf(r);
      if (src) {
        const st = heifState.get(src);
        if (!st) { if (!heifEnv || typeof heifEnv.VideoDecoder !== 'function') return `"${name}" found, but its rendition is a HEIF (HEVC-coded) image and ${noDecoder} (${renditionDetails(car, r)})`; return `"${name}" found; its HEIF rendition has not been decoded yet (${renditionDetails(car, r)})`; }
        if (st.status === 'failed') return `"${name}" found, but its HEIF (HEVC-coded) rendition could not be decoded: ${st.why} (${renditionDetails(car, r)})`;
        if (st.status === 'decoding') return `"${name}" found; its HEIF rendition is still being decoded by the browser (${renditionDetails(car, r)})`;
        return null;
      }
      try { car.decodeImage(r); return null; } catch (e) { return `"${name}" found, but its rendition could not be decoded (${e.message}; ${renditionDetails(car, r)})`; }
    },
    appIcon(name, { dark = false, pixels = 180 } = {}) {
      const { rendition: r, why } = car.appIcon(name, { idiom: 'phone', appearance: dark ? 'dark' : 'light', pixels });
      if (!r) return { why };
      const from = `${r.renditionName ?? name} (${r.width}x${r.height}, ${r.idiom}, ${r.appearance})`;
      if (car.heifSource(r)) return { why: `its icon rendition ${from} is HEIF (HEVC-coded): not decoded for the home screen (${renditionDetails(car, r)})` };
      try { const d = car.decodeImage(r); return { width: d.width, height: d.height, rgba: d.straightRGBA(), from }; }
      catch (e) { return { why: `its icon rendition ${from} could not be decoded (${e.message}; ${renditionDetails(car, r)})` }; }
    },
    // the encoded file of a JPEG or PDF rendition (the lab's ImageIO/CoreGraphics decodes it on the app's side): { bytes, type } | null
    encoded(id) {
      const g = groups[id]; if (!g) return null;
      if (g.rendition.compression === 'jpeg') return { bytes: car.rawData(g.rendition), type: 'jpeg' };
      if (g.vecKind === 'pdf') return { bytes: car.rawData(g.rendition), type: 'pdf' };
      return null;
    },
    bitmap(id) {
      const g = groups[id]; if (!g) return null;
      if (g.vecKind === 'svg') {
        try { return rasterizeSvgSync(car.rawData(g.rendition), { scale: g.reqScale, targetWidth: g.ptW, targetHeight: g.ptH }); }
        catch (e) { report(`image "${g.name}": ${e.message} (${renditionDetails(car, g.rendition)})`); return null; }
      }
      const src = heifOf(g.rendition), st = src && heifState.get(src);
      if (st && st.status === 'failed') { report(`image "${g.name}": not drawn: its HEIF (HEVC-coded) rendition could not be decoded: ${st.why} (${renditionDetails(car, g.rendition)})`); return null; }
      try { const d = car.decodeImage(g.rendition); return { width: d.width, height: d.height, rgba: d.straightRGBA() }; }
      catch (e) { report(`image "${g.name}": ${e.message} (${renditionDetails(car, g.rendition)})`); return null; }
    },
  };
}
