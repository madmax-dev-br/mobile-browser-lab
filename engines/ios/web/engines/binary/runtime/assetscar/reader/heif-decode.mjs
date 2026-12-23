// Decoding a HEIF image (heif.mjs's description) to RGBA through the browser's own HEVC decoder: WebCodecs
// VideoDecoder, each coded item (a tile, or the whole image) fed as one key frame. The browser decodes the HEVC
// bitstream to Y'CbCr planes only; everything after that is done here, the same in every browser: the grid is
// assembled, chroma upsampled, Y'CbCr converted to R'G'B' with the image's own nclx matrix and range, the alpha plane
// (the auxiliary alpha image) applied, the result cropped to the image size (ispe / grid output size / clean aperture),
// rotated and mirrored (irot, imir). No colour management: the R'G'B' values are kept in the image's own colour space,
// as the asset catalog reader keeps the bytes of every other rendition (the colour space is reported).
//
// Where the browser has no HEVC decoder (no VideoDecoder, or isConfigSupported says no for the item's codec string and
// for the profiles its bitstream declares itself compatible with) decoding fails by name (HeifUnsupported); nothing is
// ever drawn in its place.
//
//   await heifDecoderSupport(desc, env?)  -> { ok, codec, tried: [{codec, supported}], why }
//   await decodeHeifImage(desc, env?)     -> { width, height, rgba (straight alpha), decoder: {...}, timings }
// env: { VideoDecoder, EncodedVideoChunk } (the global ones by default)

export class HeifUnsupported extends Error { constructor(msg) { super(msg); this.kind = 'heif-no-hevc-decoder'; } }

const PROFILE_NAMES = { 1: 'Main', 2: 'Main 10', 3: 'Main Still Picture', 4: 'Range Extensions' };

// the codec strings to ask for: the item's own, then the same with each profile the stream declares compatibility with
// (general_profile_compatibility_flag[j], ISO/IEC 23008-2 7.4.4: a Main Still Picture stream that sets flag 1 conforms
// to Main), lowest first. Each is a real property of the bitstream, never a guess.
function codecCandidates(hvcC, codec) {
  const out = [codec];
  const parts = codec.split('.');
  for (let j = 1; j < 32; j++) {
    if (!(hvcC.profileCompatibilityFlags & (1 << (31 - j)))) continue;
    if (j === hvcC.profileIdc) continue;
    const s = [parts[0], `${parts[1].replace(/\d+$/, '')}${j}`, ...parts.slice(2)].join('.');
    if (!out.includes(s)) out.push(s);
  }
  return out;
}

async function pickCodec(Dec, hvcC, codec, width, height) {
  const tried = [];
  for (const c of codecCandidates(hvcC, codec)) {
    let supported = false, err = null;
    try { supported = !!(await Dec.isConfigSupported({ codec: c, description: hvcC.bytes, codedWidth: width, codedHeight: height })).supported; } catch (e) { err = e.message; }
    tried.push({ codec: c, supported, ...(err ? { error: err } : {}) });
    if (supported) return { codec: c, tried };
  }
  return { codec: null, tried };
}

const envOf = (env) => ({ VideoDecoder: env?.VideoDecoder ?? globalThis.VideoDecoder, EncodedVideoChunk: env?.EncodedVideoChunk ?? globalThis.EncodedVideoChunk });

/** whether this browser can decode the image's HEVC items, asked up front (VideoDecoder.isConfigSupported) */
export async function heifDecoderSupport(desc, env) {
  const { VideoDecoder: Dec } = envOf(env);
  if (typeof Dec !== 'function') return { ok: false, codec: null, tried: [], why: 'this browser has no WebCodecs VideoDecoder, so it cannot decode HEVC (H.265)' };
  const t = desc.tiles[0];
  const main = await pickCodec(Dec, t.hvcC, desc.codec, t.width, t.height);
  if (!main.codec) return { ok: false, codec: null, tried: main.tried, why: `this browser's VideoDecoder cannot decode HEVC ${PROFILE_NAMES[t.hvcC.profileIdc] ?? `profile ${t.hvcC.profileIdc}`} (isConfigSupported is false for ${main.tried.map((x) => x.codec).join(', ')})` };
  let alpha = null;
  if (desc.alpha) {
    const a = desc.alpha.tiles[0];
    alpha = await pickCodec(Dec, a.hvcC, desc.alpha.codec, a.width, a.height);
    if (!alpha.codec) return { ok: false, codec: main.codec, tried: [...main.tried, ...alpha.tried], why: `this browser's VideoDecoder cannot decode the alpha plane's HEVC ${PROFILE_NAMES[a.hvcC.profileIdc] ?? `profile ${a.hvcC.profileIdc}`} (${['4:0:0', '4:2:0', '4:2:2', '4:4:4'][a.hvcC.chromaFormat]}; isConfigSupported is false for ${alpha.tried.map((x) => x.codec).join(', ')})` };
  }
  return { ok: true, codec: main.codec, alphaCodec: alpha?.codec ?? null, tried: [...main.tried, ...(alpha?.tried ?? [])], why: null };
}

// decode a list of items with one hvcC as key frames; returns their planes in item order
async function decodeItems(env, codec, hvcC, items, data) {
  const { VideoDecoder: Dec, EncodedVideoChunk: Chunk } = env;
  const frames = [];
  let failure = null;
  const dec = new Dec({ output: (f) => frames.push(f), error: (e) => { failure = e; } });
  try {
    dec.configure({ codec, description: hvcC.bytes, codedWidth: items[0].width, codedHeight: items[0].height, optimizeForLatency: true });
    items.forEach((it, i) => dec.decode(new Chunk({ type: 'key', timestamp: i, data: data(it.id) })));
    await dec.flush();
  } catch (e) { failure ??= e; }
  try { if (dec.state !== 'closed') dec.close(); } catch { /* closed by an error */ }
  if (failure || frames.length !== items.length) {
    for (const f of frames) f.close();
    throw new Error(`VideoDecoder (${codec}) ${failure ? `failed: ${failure.message ?? failure}` : `gave ${frames.length} frames for ${items.length} items`}`);
  }
  frames.sort((a, b) => a.timestamp - b.timestamp);
  const out = [];
  for (const f of frames) {
    try { out.push(await planesOf(f)); } finally { f.close(); }
  }
  return out;
}

// the decoded Y'CbCr planes of a frame (8-bit formats), cut to its visible rectangle
async function planesOf(f) {
  const fmt = f.format;
  if (!fmt) throw new Error('the decoder gave an opaque frame (format null): its planes cannot be read');
  const sub = { I420: [2, 2], I420A: [2, 2], NV12: [2, 2], I422: [2, 1], I422A: [2, 1], I444: [1, 1], I444A: [1, 1] }[fmt];
  if (!sub) throw new Error(`the decoder gave frames in ${fmt} (8-bit I420, I422, I444 and NV12 are read)`);
  const vr = f.visibleRect, W = vr.width, H = vr.height;
  const buf = new Uint8Array(f.allocationSize());
  const layout = await f.copyTo(buf);
  const [sx, sy] = sub, cw = Math.ceil(W / sx), ch = Math.ceil(H / sy);
  const x0 = vr.x, y0 = vr.y, cx0 = Math.floor(x0 / sx), cy0 = Math.floor(y0 / sy);
  const y = new Uint8Array(W * H), cb = new Uint8Array(cw * ch), cr = new Uint8Array(cw * ch);
  for (let r = 0; r < H; r++) y.set(buf.subarray(layout[0].offset + (y0 + r) * layout[0].stride + x0, layout[0].offset + (y0 + r) * layout[0].stride + x0 + W), r * W);
  if (fmt === 'NV12') {
    for (let r = 0; r < ch; r++) { const q = layout[1].offset + (cy0 + r) * layout[1].stride + 2 * cx0; for (let c = 0; c < cw; c++) { cb[r * cw + c] = buf[q + 2 * c]; cr[r * cw + c] = buf[q + 2 * c + 1]; } }
  } else {
    for (let r = 0; r < ch; r++) {
      cb.set(buf.subarray(layout[1].offset + (cy0 + r) * layout[1].stride + cx0, layout[1].offset + (cy0 + r) * layout[1].stride + cx0 + cw), r * cw);
      cr.set(buf.subarray(layout[2].offset + (cy0 + r) * layout[2].stride + cx0, layout[2].offset + (cy0 + r) * layout[2].stride + cx0 + cw), r * cw);
    }
  }
  // the range of the samples handed over: the frame's own (measured in Chrome on macOS: the platform decoder hands
  // full-range streams over rescaled to limited range, and says so in colorSpace.fullRange); its matrix label is not
  // used (Chrome labels a stream without a VUI colour description bt709; the matrix is the image's nclx)
  const fr = f.colorSpace?.fullRange;
  return { format: fmt, width: W, height: H, sx, sy, y, cb, cr, fullRange: typeof fr === 'boolean' ? fr : null, colorSpace: f.colorSpace?.toJSON?.() ?? null };
}

// Y'CbCr -> R'G'B' coefficients (ITU-T H.273 matrix_coefficients): Kr, Kb
const MATRIX = { 1: [0.2126, 0.0722], 5: [0.299, 0.114], 6: [0.299, 0.114], 9: [0.2627, 0.0593] };
const MATRIX_NAMES = { 0: 'identity (GBR)', 1: 'BT.709', 5: 'BT.601 (BT.470BG)', 6: 'BT.601 (SMPTE 170M)', 9: 'BT.2020 non-constant' };

function sampleChroma(p, plane, X, Y, vw = p.width, vh = p.height) {
  // chroma upsampling: bilinear, chroma samples co-sited with the even luma columns and between the luma rows (HEVC's
  // chroma_sample_loc_type 0, the default without a VUI): of nearest, centred, left co-sited and top-left co-sited, the
  // one closest to macOS ImageIO on the synthetic images (FORMAT.md section 10, measured)
  if (p.sx === 1 && p.sy === 1) return plane[Y * p.width + X];
  // neighbours are taken inside the part of the tile the image shows (vw x vh): the samples an encoder pads a tile with
  // past the image's edge are not used (measured: ImageIO does not blend them in at the right and bottom edges)
  const stride = Math.ceil(p.width / p.sx), cw = Math.ceil(vw / p.sx), ch = Math.ceil(vh / p.sy);
  const fx = X / p.sx, fy = p.sy === 1 ? Y : (Y + 0.5) / p.sy - 0.5;
  let x0 = Math.floor(fx), y0 = Math.floor(fy); const ax = fx - x0, ay = fy - y0;
  const cx = (v) => (v < 0 ? 0 : v >= cw ? cw - 1 : v), cy = (v) => (v < 0 ? 0 : v >= ch ? ch - 1 : v);
  const a = plane[cy(y0) * stride + cx(x0)], b = plane[cy(y0) * stride + cx(x0 + 1)], c = plane[cy(y0 + 1) * stride + cx(x0)], d = plane[cy(y0 + 1) * stride + cx(x0 + 1)];
  return (a * (1 - ax) + b * ax) * (1 - ay) + (c * (1 - ax) + d * ax) * ay;
}

/** convert the assembled Y'CbCr planes to straight RGBA8 */
function toRGB(planes, W, H, nclx, full, out) {
  const mc = nclx?.matrixCoefficients ?? 6;
  // unspecified (2) and reserved values take BT.601, what HEIF files without a matrix use (MIAF 7.3.6.4 default) // NOT YET MEASURED beyond matrix 6
  const [kr, kb] = MATRIX[mc] ?? MATRIX[6];
  if (mc === 0) throw new Error('matrix_coefficients 0 (GBR) is not converted');
  const kg = 1 - kr - kb;
  const ys = full ? 1 : 255 / 219, yo = full ? 0 : 16, cs = full ? 1 : 255 / 224;
  const clamp = (v) => (v <= 0 ? 0 : v >= 255 ? 255 : Math.round(v));
  for (let Y = 0; Y < H; Y++) for (let X = 0; X < W; X++) {
    const t = planes.at(X, Y);
    const l = (t.p.y[t.y * t.p.width + t.x] - yo) * ys;
    const u = (sampleChroma(t.p, t.p.cb, t.x, t.y, t.vw, t.vh) - 128) * cs, v = (sampleChroma(t.p, t.p.cr, t.x, t.y, t.vw, t.vh) - 128) * cs;
    const r = l + 2 * (1 - kr) * v, b = l + 2 * (1 - kb) * u, g = (l - kr * r - kb * b) / kg;
    const o = (Y * W + X) * 4;
    out[o] = clamp(r); out[o + 1] = clamp(g); out[o + 2] = clamp(b); out[o + 3] = 255;
  }
}

// a grid's (or single image's) tiles as one addressable picture: at(X, Y) -> the tile's planes and the sample position in it
function assemble(tilesPlanes, grid, W, H) {
  if (!grid) { const p = tilesPlanes[0], vw = Math.min(p.width, W), vh = Math.min(p.height, H); const at = (X, Y) => ({ p, x: X, y: Y, vw, vh }); return { at }; }
  const { columns, tileWidth: tw, tileHeight: th } = grid;
  for (const p of tilesPlanes) if (p.width !== tw || p.height !== th) throw new Error(`a tile decoded to ${p.width}x${p.height}, its ispe is ${tw}x${th}`);
  const at = (X, Y) => { const c = (X / tw) | 0, r = (Y / th) | 0; return { p: tilesPlanes[r * columns + c], x: X - c * tw, y: Y - r * th, vw: Math.min(tw, W - c * tw), vh: Math.min(th, H - r * th) }; };
  return { at };
}

/** decode the primary image (and its alpha) -> { width, height, rgba (straight), decoder } */
export async function decodeHeifImage(desc, env) {
  env = envOf(env);
  const t0 = performance.now();
  const support = await heifDecoderSupport(desc, env);
  if (!support.ok) throw new HeifUnsupported(support.why);
  if (desc.bitDepth !== 8) throw new Error(`${desc.bitDepth}-bit HEVC (only 8-bit samples are converted)`);
  const t1 = performance.now();
  const main = await decodeItems(env, support.codec, desc.tiles[0].hvcC, desc.tiles, desc.data);
  const CW = desc.codedWidth, CH = desc.codedHeight;
  if (!desc.grid && (main[0].width < CW || main[0].height < CH)) throw new Error(`the image decoded to ${main[0].width}x${main[0].height}, its ispe is ${CW}x${CH}`);
  let rgba = new Uint8Array(CW * CH * 4);
  const imageFull = desc.nclx ? desc.nclx.fullRange : true, sampleFull = main[0].fullRange ?? imageFull;
  toRGB(assemble(main, desc.grid, CW, CH), CW, CH, desc.nclx, sampleFull, rgba);
  let alphaFull = null;
  if (desc.alpha) {
    const a = desc.alpha;
    if (a.codedWidth !== CW || a.codedHeight !== CH) throw new Error(`alpha plane ${a.codedWidth}x${a.codedHeight} for a ${CW}x${CH} image (a scaled alpha plane is not applied)`);
    const ap = await decodeItems(env, support.alphaCodec, a.tiles[0].hvcC, a.tiles, desc.data);
    const g = assemble(ap, a.grid, CW, CH);
    // the alpha plane is the luma of the auxiliary image (HEIF 6.6.2.1.1), written full range by the encoders seen; samples
    // the decoder handed over in limited range (its frame says so) are expanded back. KNOWN DEFECT (measured, macOS 27.2
    // VideoToolbox, the decoder under Chrome): a 4:0:0 alpha stream output as limited-range NV12 is scaled for small images
    // (256x128 and below) but offset by 16 and clipped at 235 for larger ones (256x200 and up), with nothing in the frame
    // to tell the two apart; the alpha of such images is then off by up to 36 levels (reported in the decoder info)
    alphaFull = ap[0].fullRange ?? true;
    const ys = alphaFull ? 1 : 255 / 219, yo = alphaFull ? 0 : 16;
    for (let Y = 0; Y < CH; Y++) for (let X = 0; X < CW; X++) { const t = g.at(X, Y), v = (t.p.y[t.y * t.p.width + t.x] - yo) * ys; rgba[(Y * CW + X) * 4 + 3] = v <= 0 ? 0 : v >= 255 ? 255 : Math.round(v); }
    if (a.premultiplied) for (let i = 0; i < rgba.length; i += 4) { const al = rgba[i + 3]; for (let k = 0; k < 3; k++) rgba[i + k] = al ? Math.min(255, Math.round(rgba[i + k] * 255 / al)) : 0; }
  }
  // clean aperture, rotation (anticlockwise), mirror
  let W = CW, H = CH;
  if (desc.clap) { const { x, y, width, height } = desc.clap; const o = new Uint8Array(width * height * 4); for (let r = 0; r < height; r++) o.set(rgba.subarray(((y + r) * W + x) * 4, ((y + r) * W + x + width) * 4), r * width * 4); rgba = o; W = width; H = height; }
  if (desc.rotation) {
    const turns = desc.rotation / 90, nw = turns % 2 ? H : W, nh = turns % 2 ? W : H, o = new Uint8Array(rgba.length);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      let X, Y;   // anticlockwise by 90 * turns
      if (turns === 1) { X = y; Y = W - 1 - x; } else if (turns === 2) { X = W - 1 - x; Y = H - 1 - y; } else { X = H - 1 - y; Y = x; }
      o.set(rgba.subarray((y * W + x) * 4, (y * W + x) * 4 + 4), (Y * nw + X) * 4);
    }
    rgba = o; W = nw; H = nh;
  }
  if (desc.mirrorAxis !== null && desc.mirrorAxis !== undefined) {
    const o = new Uint8Array(rgba.length);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const X = desc.mirrorAxis === 0 ? W - 1 - x : x, Y = desc.mirrorAxis === 1 ? H - 1 - y : y;
      o.set(rgba.subarray((y * W + x) * 4, (y * W + x) * 4 + 4), (Y * W + X) * 4);
    }
    rgba = o;
  }
  const t2 = performance.now();
  return {
    width: W, height: H, rgba,
    decoder: {
      name: 'WebCodecs VideoDecoder', codec: support.codec, alphaCodec: support.alphaCodec, tried: support.tried, frameFormat: main[0].format,
      items: desc.tiles.length + (desc.alpha ? desc.alpha.tiles.length : 0), grid: desc.grid ? `${desc.grid.columns}x${desc.grid.rows} tiles of ${desc.grid.tileWidth}x${desc.grid.tileHeight}` : null,
      matrix: MATRIX_NAMES[desc.nclx?.matrixCoefficients ?? 6] ?? `matrix ${desc.nclx?.matrixCoefficients} (as BT.601)`, imageRange: imageFull ? 'full' : 'limited',
      samplesRange: sampleFull ? 'full' : 'limited', alphaSamplesRange: alphaFull === null ? null : alphaFull ? 'full' : 'limited',
    },
    timings: { supportMs: +(t1 - t0).toFixed(1), decodeMs: +(t2 - t1).toFixed(1) },
  };
}
