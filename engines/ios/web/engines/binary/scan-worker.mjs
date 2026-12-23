// The instruction scan of the import analysis (runtime/macho/insn-scan.js, unchanged) on a helper Worker, so that the app's code is decoded while the loader maps the
// next images and while the app starts, instead of on the engine thread before the run. The engine Worker posts each of the app's images as the loader maps it (its
// code sections as they are in guest memory: a view of the shared guest memory on a cross-origin-isolated page, else a copy, with the image's section table, slide and
// data-in-code ranges), then the final list of the app's images once all are mapped; the scan of that list is what insn-scan.js scanInstructions gives for it (createScan:
// an image's findings do not depend on the others). An address it names comes back as a token the engine Worker turns into its symbol (process.describe).
//   engine -> scan  { op: 'add' | 'replace', id, image: { shortName, slide, m: { sections, segments, dataInCode } }, spans: [{ start, bytes }] }
//                   { op: 'finish', ids }      (the app's images in the loader's order)
//   scan -> engine  { ok: true, scan, rescanned } | { ok: false, error }
import { createScan } from './runtime/macho/insn-scan.js';

const ADDRESS_TOKEN = '\u0000at:';   // the same token as scan-client.mjs
const spans = new Map(), images = new Map();
const memory = { bytes(start, length) { const b = spans.get(start); if (!b || b.length < length) throw new RangeError(`not posted: 0x${start.toString(16)}`); return b.length === length ? b : b.subarray(0, length); } };
const process = { memory, describe: (at) => `${ADDRESS_TOKEN}${at}` };
let scan = createScan(process), stale = false;
self.onmessage = ({ data }) => {
  try {
    if (data?.op === 'add' || data?.op === 'replace') {
      for (const s of data.spans) spans.set(s.start, s.bytes);
      images.set(data.id, data.image);
      if (data.op === 'replace') stale = true;   // bytes that changed after they were posted: the list is scanned again at the end
      else try { scan.add(data.image); } catch { stale = true; }
      return;
    }
    if (data?.op !== 'finish') return;
    const list = data.ids.map((id) => images.get(id));
    let result = null, rescanned = stale;
    if (!stale) { try { result = scan.finish(list); } catch { rescanned = true; } }
    if (!result) { scan = createScan(process); result = scan.finish(list); }   // a fresh scan of the final list from the bytes posted last
    postMessage({ ok: true, scan: result, rescanned });
  } catch (error) { postMessage({ ok: false, error: String(error?.message ?? error) }); }
};
