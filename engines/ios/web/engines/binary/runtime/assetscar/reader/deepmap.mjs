// Decoder for the "dmp2" container found in deepmap2 bitmap renditions.
// Layout established from catalogs generated here (see FORMAT.md, "deepmap2").
//
//   'dmp2' u8 kind, u8 1, u8 0x0a, u8 channels, u16 width, u16 height (band height)
//   'dmap' u8 kind, u8 1, u8 0x0a, u8 channels            (deepmap-lzfse: no size fields)
//   kind 1: raw pixels follow (width*height*channels bytes)
//   kind 2: u32 length, stream ... : "predicted YCoCg" planes, one stream per band of rows
//   kind 3: u32 length, stream ... : plain pixels, one stream per band
//   kind 4: u16 count, u16 entrySize, count entries, u32 length, stream ... : palette indices
// A stream is an LZFSE stream ('bvx' blocks up to 'bvx$') or, when it does not start
// with 'bvx', a raw LZVN stream. After the first stream, each further band's stream is
// preceded by its own u32 length.
//
// Output: premultiplied pixels in the rendition's own channel order: 4 channels = B,G,R,A;
// 2 channels = gray, alpha. Rows are tightly packed (width*channels bytes).

import { lzfseDecode, lzvnDecode } from './lzfse.mjs';

export class DeepmapError extends Error {}

function u16(b, p) { return b[p] | (b[p + 1] << 8); }
function u32(b, p) { return (b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24)) >>> 0; }

function inflate(stream, sizeHint) {
  if (stream.length >= 3 && stream[0] === 0x62 && stream[1] === 0x76 && stream[2] === 0x78) return lzfseDecode(stream, sizeHint);
  return lzvnDecode(stream, sizeHint);
}

/** parse the dmp2 header; returns {kind, channels, width, bandHeight, palette, dataStart} */
export function parseDmp2Header(b, p = 0) {
  const magic = u32(b, p);
  // 'dmp2' (deepmap2) and 'dmap' (deepmap-lzfse) share the layout (FORMAT.md)
  if (magic !== 0x32706d64 && magic !== 0x70616d64) throw new DeepmapError('deepmap: missing "dmp2"/"dmap" magic');
  const h = { magic: magic === 0x70616d64 ? 'dmap' : 'dmp2', kind: b[p + 4], v1: b[p + 5], v2: b[p + 6], channels: b[p + 7] };
  let q = p + 8;
  // 'dmp2' adds u16 width and u16 band height; 'dmap' has neither (one band, width from the rendition)
  if (h.magic === 'dmp2') { h.width = u16(b, q); h.bandHeight = u16(b, q + 2); q += 4; }
  if (h.kind === 4) {
    // u16 count, u16 field (4 in dmp2, 0 in dmap: not the entry size), count entries of
    // `channels` bytes in the pixel order of the rendition
    const count = u16(b, q), field = u16(b, q + 2), size = h.channels; q += 4;
    h.palette = { count, size, field, bytes: b.subarray(q, q + count * size) };
    q += count * size;
  }
  h.dataStart = q;
  return h;
}

/**
 * Decode the dmp2 data of one bitmap chunk of `rows` rows.
 * @returns Uint8Array (width*rows*channels), premultiplied, channel order as stored.
 */
export function decodeDmp2(b, rows, width) {
  const h = parseDmp2Header(b, 0);
  const C = h.channels, W = h.width ?? width;
  if (width !== undefined && W !== width) throw new DeepmapError(`deepmap: container width ${W} for a ${width}-pixel rendition`);
  if (C !== 4 && C !== 2 && C !== 1) throw new DeepmapError(`deepmap2: unsupported channel count ${C}`);
  if (h.v1 !== 1 || h.v2 !== 0x0a) throw new DeepmapError(`deepmap2: unknown header bytes ${h.v1},${h.v2} (kind ${h.kind})`);
  const out = new Uint8Array(W * rows * C);
  if (h.kind === 1) {
    const n = W * rows * C;
    if (h.dataStart + n > b.length) throw new DeepmapError('deepmap2/raw: truncated');
    out.set(b.subarray(h.dataStart, h.dataStart + n));
    return out;
  }
  if (h.kind !== 2 && h.kind !== 3 && h.kind !== 4) throw new DeepmapError(`undecodable: deepmap2/kind${h.kind}`);
  // the data is a sequence of {u32 length, stream} up to the end of the container
  const streams = [];
  for (let p = h.dataStart; p + 4 <= b.length;) {
    const len = u32(b, p); p += 4;
    if (!len) break;
    if (p + len > b.length) throw new DeepmapError(`${h.magic}: stream length ${len} out of range`);
    streams.push(b.subarray(p, p + len));
    p += len;
  }
  if (!streams.length) throw new DeepmapError(`${h.magic}: no data stream`);
  const NC = C === 4 ? 3 : 1;
  const bandBytes = (bh) => (C === 4 || C === 2 ? W * bh : 0) + bh + 2 * NC * W * bh;
  if (h.magic === 'dmap' && streams.length > 1) {
    // 'dmap' splits the chunk into tiles of 256x256 pixels, one stream each, in rows of
    // tiles from the top, each row of tiles from the left
    const T = 256, tx = Math.ceil(W / T), ty = Math.ceil(rows / T);
    if (streams.length !== tx * ty) throw new DeepmapError(`undecodable: dmap with ${streams.length} streams for ${W}x${rows}`);
    streams.forEach((s, k) => {
      const x0 = (k % tx) * T, y0 = ((k / tx) | 0) * T, sw = Math.min(T, W - x0), sh = Math.min(T, rows - y0);
      // decode the tile as a single-stream container with the same header
      const sub = decodeDmp2(concat([b.subarray(0, h.dataStart), new Uint8Array([s.length & 255, (s.length >> 8) & 255, (s.length >> 16) & 255, s.length >>> 24]), s]), sh, sw);
      for (let y = 0; y < sh; y++) out.set(sub.subarray(y * sw * C, (y + 1) * sw * C), ((y0 + y) * W + x0) * C);
    });
    return out;
  }
  if (h.kind === 2) {
    // predicted: each stream is a complete band of bandHeight rows (dmp2), or one band (dmap)
    const bandH = h.bandHeight || rows;
    let y0 = 0;
    for (const s of streams) {
      if (y0 >= rows) throw new DeepmapError(`${h.magic}/predicted: more bands than rows`);
      const bh = Math.min(bandH, rows - y0);
      decodePredicted(inflate(s, bandBytes(bh)), W, bh, C, out.subarray(y0 * W * C, (y0 + bh) * W * C));
      y0 += bh;
    }
    if (y0 !== rows) throw new DeepmapError(`${h.magic}/predicted: bands cover ${y0} of ${rows} rows`);
    return out;
  }
  // plain and palette: the streams are consecutive pieces of one byte sequence
  const raw = streams.length === 1 ? inflate(streams[0], W * rows * C) : concat(streams.map((s) => inflate(s)));
  if (h.kind === 3) {
    if (raw.length < out.length) throw new DeepmapError(`${h.magic}/plain: ${raw.length} bytes for ${out.length}`);
    out.set(raw.subarray(0, out.length));
  } else {
    const { count, size, bytes } = h.palette;
    const n = W * rows;
    const isz = count <= 256 ? 1 : 2;
    if (raw.length < n * isz) throw new DeepmapError(`${h.magic}/palette: ${raw.length} index bytes for ${n} pixels`);
    for (let i = 0; i < n; i++) {
      const ix = isz === 1 ? raw[i] : raw[2 * i] | (raw[2 * i + 1] << 8);
      if (ix >= count) throw new DeepmapError(`${h.magic}/palette: index ${ix} >= ${count}`);
      for (let k = 0; k < C; k++) out[i * C + k] = bytes[ix * size + k];
    }
  }
  return out;
}

function concat(parts) {
  const n = parts.reduce((s, p) => s + p.length, 0), o = new Uint8Array(n);
  let q = 0; for (const p of parts) { o.set(p, q); q += p.length; }
  return o;
}

// kind 2. For C=4 the stream holds, per band of H rows and W columns:
//   alpha plane (W*H bytes), row filter bytes (H), high bytes (W*H*3), low bytes (W*H*3)
// The 16-bit values (hi<<8|lo) are sign-magnitude residuals (bit 0 = sign) of three
// components (Y, Cb, Cr) = ((R+2G+B)/4, (B-R)/2, G-Y), computed on premultiplied
// pixels, after one of five row filters (0 none, 1 select: left if |up-upleft| <= |left-upleft| on Y else up, 2 left, 3 up,
// 4 average (a+b+1)/2 truncated toward zero, up at x=0).
// Inverse: R = Y - Cb - Cr, G = Y + Cr, B = Y + Cb - Cr.
export function decodePredicted(raw, W, H, C, dst) {
  const n = W * H;
  const NC = C === 4 ? 3 : C === 2 || C === 1 ? 1 : 0;
  const hasAlpha = C === 4 || C === 2;
  const need = (hasAlpha ? n : 0) + H + 2 * NC * n;
  if (raw.length < need) throw new DeepmapError(`deepmap2/predicted: ${raw.length} bytes, expected ${need}`);
  const A = hasAlpha ? raw.subarray(0, n) : null;
  let q = hasAlpha ? n : 0;
  const modes = raw.subarray(q, q + H); q += H;
  const hi = raw.subarray(q, q + NC * n); q += NC * n;
  const lo = raw.subarray(q, q + NC * n);
  const T = new Int32Array(n * NC);
  for (let y = 0; y < H; y++) {
    const m = modes[y];
    if (m > 4) throw new DeepmapError(`undecodable: deepmap2/predicted row filter ${m}`);
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      // neighbours (0 outside the band)
      const ia = x > 0 ? i - 1 : -1, ib = y > 0 ? i - W : -1, ic = x > 0 && y > 0 ? i - W - 1 : -1;
      let sel = -2; // filter 1 ("select"): left or up, decided on the first component
      if (m === 1) {
        const a = ia >= 0 ? T[ia * NC] : 0, b = ib >= 0 ? T[ib * NC] : 0, c = ic >= 0 ? T[ic * NC] : 0;
        sel = Math.abs(b - c) <= Math.abs(a - c) ? ia : ib;
      }
      for (let k = 0; k < NC; k++) {
        const raw16 = (hi[i * NC + k] << 8) | lo[i * NC + k];
        const r = raw16 & 1 ? -(raw16 >> 1) : raw16 >> 1;
        const a = ia >= 0 ? T[ia * NC + k] : 0, b = ib >= 0 ? T[ib * NC + k] : 0;
        let pred;
        switch (m) {
          case 0: pred = 0; break;
          case 1: pred = sel >= 0 ? T[sel * NC + k] : 0; break;
          case 2: pred = a; break;
          case 3: pred = b; break;
          default: pred = x === 0 ? b : Math.trunc((a + b + 1) / 2);
        }
        T[i * NC + k] = pred + r;
      }
    }
  }
  for (let i = 0; i < n; i++) {
    if (NC === 3) {
      const Y = T[i * 3], cb = T[i * 3 + 1], cr = T[i * 3 + 2];
      const R = Y - cb - cr, G = Y + cr, B = Y + cb - cr;
      if ((R | G | B) & ~255) throw new DeepmapError(`deepmap2/predicted: component out of range at pixel ${i}`);
      dst[i * 4] = B; dst[i * 4 + 1] = G; dst[i * 4 + 2] = R; dst[i * 4 + 3] = A[i];
    } else {
      const g = T[i];
      if (g & ~255) throw new DeepmapError(`deepmap2/predicted: gray out of range at pixel ${i}`);
      if (C === 2) { dst[i * 2] = g; dst[i * 2 + 1] = A[i]; } else dst[i] = g;
    }
  }
}
