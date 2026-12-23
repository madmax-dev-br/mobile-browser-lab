// The engine Worker's side of scan-worker.mjs: the import analysis's instruction scan on a helper Worker. Each of the app's images is posted as the loader maps it
// (dyld's onMapped hook: its segments are in guest memory, before its fixups and before any code runs), so the scan runs while the loader maps the next ones and while
// the app starts. Same function (runtime/macho/insn-scan.js), same images (the main executable and the images of the app's bundle, in the loader's order), same bytes
// (each code section is checked again once all images are mapped: one that changed since it was posted is posted again and the list scanned anew), so the same
// findings; the addresses it names are described here by the process, as the scan on this thread describes them. Without a helper Worker the scan runs on this
// thread, as before, and says so.
import { scanInstructions } from './runtime/macho/insn-scan.js';
import { ContentSum } from '../../lib/zip-entry.js';

const ADDRESS_TOKEN = '\u0000at:';   // the same token as scan-worker.mjs
const PURE_INSTRUCTIONS = 0x80000000, SOME_INSTRUCTIONS = 0x400;

/** The app's own images of a loaded dyld: the main executable and every image inside its bundle (launch.js analyzeLoadedImports scans the same list). */
export function appImages(dyld) {
  const main = dyld.main, bundle = main.path.slice(0, main.path.lastIndexOf('/'));
  return dyld.images.filter((i) => i === main || i.path.startsWith(`${bundle}/`));
}
const codeSections = (image) => image.m.sections.filter((s) => (s.flags & (PURE_INSTRUCTIONS | SOME_INSTRUCTIONS)) && s.size > 0);
const sumOf = (bytes) => new ContentSum().update(bytes).hex();

/**
 * A scan on a helper Worker fed image by image: onMapped(image, dyld) for each image the loader maps (images outside the app, `isAppImage(path)` false, are ignored),
 * then finish(process, images) with the final list: a promise of { scan, where } (the scan as scanInstructions(process, images) returns it, and where it ran). Null
 * when no Worker can be made here. terminate() stops it (a run that never finished loading).
 */
export function createStreamingScan({ query = '', isAppImage }) {
  if (typeof Worker !== 'function') return null;
  let worker; try { const url = new URL('./scan-worker.mjs', import.meta.url); for (const [k, v] of new URLSearchParams(query)) if (!url.searchParams.has(k)) url.searchParams.set(k, v); worker = new Worker(url, { type: 'module', name: 'lab-insn-scan' }); } catch { return null; }
  const posted = new Map();   // image -> { id, sums: [ContentSum of each code section when posted] }
  let failed = null, copied = 0, shared = false, nextId = 1, reply = null;
  worker.onerror = (event) => { failed ??= event?.message || 'the scan Worker could not start'; reply?.reject(new Error(failed)); };
  worker.onmessage = ({ data }) => { if (!reply) return; if (data?.ok) reply.resolve(data); else reply.reject(new Error(data?.error ?? 'the scan Worker failed')); };
  const post = (op, image, memory, id) => {
    const sections = codeSections(image), spans = [], transfer = [], sums = [];
    for (const s of sections) {
      const start = s.addr + image.slide; let bytes; try { bytes = memory.bytes(start, s.size); } catch { sums.push(null); continue; }   // a section the scan cannot read is skipped there too
      sums.push(sumOf(bytes));
      if (typeof SharedArrayBuffer === 'function' && bytes.buffer instanceof SharedArrayBuffer) { spans.push({ start, bytes }); shared = true; }   // shared guest memory: the helper reads the same bytes, no copy
      else { const copy = bytes.slice(); spans.push({ start, bytes: copy }); transfer.push(copy.buffer); copied += copy.length; }
    }
    const m = image.m, descriptor = { shortName: image.shortName, slide: image.slide, m: { sections: sections.map((s) => ({ addr: s.addr, size: s.size, flags: s.flags })), segments: m.segments.filter((s) => s.name === '__TEXT').map((s) => ({ name: s.name, vmaddr: s.vmaddr, fileoff: s.fileoff })), dataInCode: m.dataInCode ?? [] } };
    const writable = sections.map((s) => ((s.segment?.initprot ?? 0) & 2) !== 0);
    worker.postMessage({ op, id, image: descriptor, spans }, transfer); posted.set(image, { id, sums, writable });
  };
  return {
    onMapped(image, dyld) {
      if (failed || !isAppImage(image.path)) return;
      try { post('add', image, dyld.process.memory, nextId++); } catch (error) { failed ??= `an image could not be posted: ${error?.message ?? error}`; }
    },
    async finish(process, images) {
      const where = () => `a helper Worker, image by image as the loader mapped them (${shared ? 'shared guest memory, no copy' : `${(copied / 1048576).toFixed(1)} MiB of code sections copied`})`;
      try {
        if (failed) throw new Error(failed);
        for (const image of images) {   // every code section as it is now: one that changed since it was posted (or an image not posted) goes again
          const p = posted.get(image);
          if (!p) { post('add', image, process.memory, nextId++); continue; }
          const now = codeSections(image).map((s, i) => { if (!p.writable[i] && p.sums[i] !== null) return p.sums[i]; try { return sumOf(process.memory.bytes(s.addr + image.slide, s.size)); } catch { return null; } });
          if (now.some((v, i) => v !== p.sums[i])) post('replace', image, process.memory, p.id);
        }
        const answer = await new Promise((resolve, reject) => { reply = { resolve, reject }; if (failed) reject(new Error(failed)); worker.postMessage({ op: 'finish', ids: images.map((i) => posted.get(i).id) }); });
        return { scan: describeAddresses(answer.scan, process), where: `${where()}${answer.rescanned ? '; scanned again over the final bytes' : ''}` };
      } catch (error) {
        return { scan: scanInstructions(process, images), where: `this thread (the helper Worker failed: ${error?.message ?? error})` };
      } finally { worker.terminate(); }
    },
    terminate() { try { worker.terminate(); } catch { /* gone */ } },
  };
}

/** The scan's address tokens replaced by the process's own description of each address (process.describe), in place. */
function describeAddresses(scan, process) {
  const d = (v) => (typeof v === 'string' && v.startsWith(ADDRESS_TOKEN) ? process.describe(Number(v.slice(ADDRESS_TOKEN.length))) : v);
  for (const img of scan.images) for (const r of img.unsupported) { r.first = r.first.map(d); for (const c of r.classes ?? []) c.first = d(c.first); }
  return scan;
}
