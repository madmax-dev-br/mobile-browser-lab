// Helper Worker of src/zip-inflate-pool.js: expands one deflated APK entry at a time (the same inflateEntry and crc32 as APKArchive, src/zip-entry.js) and sends the bytes back
// transferred, with their CRC-32. It checks nothing itself: the VM Worker compares size and CRC with the entry's central-directory record and, on any error here, expands the
// entry again on its own thread, so every failure has the message it always had.
import { crc32, inflateEntryWithCrc, inflateEntryGzipVerified, warmCrc32, contentSum } from './zip-entry.js?v=c69b9d5d6e0e';

let loadImageModule = null;
// Started with the page, idle until an APK arrives: defer the first warmCrc32 round slightly so an immediately queued DEX job starts right away instead of blocking on warm-up.
let busyWork = false;
setTimeout(async () => { for (let round = 0; round < 3 && !busyWork; round++) { warmCrc32(); if (!busyWork) await new Promise(resolve => setTimeout(resolve, 150)); } }, 400);
function precomputeDexIndex(bytes) {
  const len = bytes.length;
  if (len < 112 || len > 64 * 1024 * 1024) return null;
  if (bytes[0] !== 0x64 || bytes[1] !== 0x65 || bytes[2] !== 0x78 || bytes[3] !== 0x0a || bytes[4] !== 0x30 || bytes[5] < 0x33 || bytes[5] > 0x34 || bytes[7] !== 0) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, len);
  if (view.getUint32(32, true) !== len || view.getUint32(36, true) !== 112 || view.getUint32(40, true) !== 0x12345678) return null;
  const sn = view.getUint32(56, true), so = view.getUint32(60, true);
  const tn = view.getUint32(64, true), to = view.getUint32(68, true);
  const cn = view.getUint32(96, true), co = view.getUint32(100, true);
  if (so + sn * 4 > len || to + tn * 4 > len || co + cn * 32 > len) return null;
  let previous = -1;
  for (let i = 0, p = to; i < tn; i++, p += 4) {
    const idx = view.getUint32(p, true);
    if (idx >= sn || idx <= previous) return null;
    previous = idx;
  }
  const classDefByType = new Int32Array(tn).fill(-1);
  const classHashes = new Int32Array(cn);
  const aligned = ((bytes.byteOffset | co | to | so) & 3) === 0;
  const u32 = aligned ? new Uint32Array(bytes.buffer, bytes.byteOffset, len >>> 2) : null;
  const coW = co >>> 2, toW = to >>> 2, soW = so >>> 2;
  for (let ci = 0; ci < cn; ci++) {
    const ti = u32 !== null ? u32[coW + ci * 8] : view.getUint32(co + ci * 32, true);
    if (ti >= tn || classDefByType[ti] !== -1) return null;
    classDefByType[ti] = ci;
    const si = u32 !== null ? u32[toW + ti] : view.getUint32(to + ti * 4, true);
    let p = u32 !== null ? u32[soW + si] : view.getUint32(so + si * 4, true);
    if (p >= len) return null;
    while (p < len && bytes[p++] >= 0x80) {}
    let h = 0x811c9dc5 | 0, ch;
    while (p < len && (ch = bytes[p++]) !== 0) h = Math.imul(h ^ ch, 0x01000193);
    classHashes[ci] = h;
  }
  return { classDefByType, classHashes };
}

self.onmessage = async ({ data }) => {
  busyWork = true;
  const { id, compressed, name, size, crc, limit } = data ?? {};
  // gzip expansion + optional SHA-256 on this helper thread (keeps framework-resources.json.gz off the VM Worker thread during load/prewarm)
  if (data?.op === 'gunzip') {
    try {
      const compressedBytes = new Uint8Array(data.bytes), max = data.limit ?? (64 * 1024 * 1024);
      const compressedShaPromise = data.compressedDigest ? crypto.subtle.digest('SHA-256', compressedBytes).then(buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('')) : null;
      const reader = new ReadableStream({ start(c) { c.enqueue(compressedBytes); c.close(); } }).pipeThrough(new DecompressionStream('gzip')).getReader();
      const chunks = []; let total = 0;
      while (true) {
        const { value, done } = await reader.read(); if (done) break;
        total += value.byteLength;
        if (total > max) { await reader.cancel(); throw new Error(`${data.label ?? 'gzip'} exceeds limit`); }
        chunks.push(value);
      }
      const out = new Uint8Array(total); let at = 0;
      for (const chunk of chunks) { out.set(chunk, at); at += chunk.byteLength; }
      const sha256 = data.digest ? [...new Uint8Array(await crypto.subtle.digest('SHA-256', out))].map(b => b.toString(16).padStart(2, '0')).join('') : null;
      const compressedSha256 = compressedShaPromise ? await compressedShaPromise : null;
      self.postMessage({ id, bytes: out, sha256, compressedSha256 }, [out.buffer]);
    } catch (error) { self.postMessage({ id, error: String(error?.message ?? error) }); }
    return;
  }
  // a piece of a load image's source hash (src/load-image.js treeHash), or a whole APK for PackageManager.requestChecksums: its digest (SHA-256 unless `algorithm` names another), computed on this thread
  if (data?.op === 'sha256') {
    try { const digest = await crypto.subtle.digest(data.algorithm ?? 'SHA-256', data.bytes); self.postMessage({ id, digest }, [digest]); }
    catch (error) { self.postMessage({ id, error: String(error?.message ?? error) }); }
    return;
  }
  // a piece of a stored APK entry whose CRC-32 the VM Worker checks (src/zip-inflate-pool.js crc32): its CRC, computed on this thread
  if (data?.op === 'crc32') {
    try { self.postMessage({ id, crc: crc32(data.bytes) }); }
    catch (error) { self.postMessage({ id, error: String(error?.message ?? error) }); }
    return;
  }
  // one file of a load image (src/load-image.js): read here from the origin private file system, its checksum taken, the bytes sent back transferred. The VM Worker compares the
  // checksum and the length with the image's header; an error names its kind (NotFoundError: the file is missing)
  if (data?.op === 'image-file') {
    try { const { readImageFileHere } = loadImageModule ??= await import('./load-image.js?v=c69b9d5d6e0e'); const at = performance.now(), bytes = await readImageFileHere(data), sum = contentSum(bytes); self.postMessage({ id, bytes, sum, ms: performance.now() - at }, [bytes.buffer]); }
    catch (error) { self.postMessage({ id, error: `${error?.name ?? 'Error'}: ${String(error?.message ?? error)}` }); }
    return;
  }
  try {
    const { bytes, crc: outCrc } = crc !== undefined
      ? await inflateEntryGzipVerified(new Uint8Array(compressed), { name, size, crc, limit })
      : await inflateEntryWithCrc(new Uint8Array(compressed), { name, size, limit });
    const dexPre = typeof name === 'string' && name.endsWith('.dex') ? precomputeDexIndex(bytes) : null;
    if (dexPre) self.postMessage({ id, bytes, crc: outCrc, dexPre }, [bytes.buffer, dexPre.classDefByType.buffer, dexPre.classHashes.buffer]);
    else self.postMessage({ id, bytes, crc: outCrc }, [bytes.buffer]);
  } catch (error) { self.postMessage({ id, error: String(error?.message ?? error) }); }
};
