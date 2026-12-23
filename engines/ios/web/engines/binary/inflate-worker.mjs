// An inflate Worker of the engine Worker (inflate-pool.mjs): expands one deflated entry of the app's archive with native
// C++/SIMD deflate+CRC32 verification (inflateEntryGzipVerified), reading straight from the archive's File/Blob or bytes,
// and hands the verified bytes back by transfer.
import { crc32, inflateEntryGzipVerified, warmCrc32 } from '../../lib/zip-entry.js';

let warmed = false;
self.onmessage = async ({ data }) => {
  const { id, op, source, start, length, size, crc, name } = data ?? {};
  try {
    if (op === 'warm') {
      if (!warmed) { warmed = true; warmCrc32(256 * 1024); }
      postMessage({ id, ok: true });
      return;
    }
    if (op === 'storedChunk') {
      const buf = await source.slice(start, start + length).arrayBuffer();
      const bytes = new Uint8Array(buf);
      const chunkCrc = crc32(bytes);
      postMessage({ id, ok: true, bytes, crc: chunkCrc }, [bytes.buffer]);
      return;
    }
    const input = source instanceof Blob ? source.slice(start, start + length) : source;
    const { bytes: out, crc: actualCrc } = await inflateEntryGzipVerified(input, { name, size, crc, limit: size });
    if (out.length !== size || actualCrc !== crc) throw new Error(`the archive entry ${name} does not match its CRC-32`);
    postMessage({ id, ok: true, bytes: out }, [out.buffer]);
  } catch (error) { postMessage({ id, ok: false, error: String(error?.message ?? error) }); }
};
