// An iOS app bundle as the lab receives it: an .ipa (a ZIP with Payload/<Name>.app/), a zipped .app, or a folder (an .app directory).
// Everything is read in the browser (or in Node for the tests); nothing leaves the machine.
//
// A Bundle is the .app directory seen from its root: paths are relative to it ("Info.plist", "Frameworks/Foo.framework/Foo").
//   bundle.name        the .app directory name ("Example.app")
//   bundle.kind        'ipa' | 'zip' | 'folder'
//   bundle.source      { name, size }  the file or folder dropped
//   bundle.paths()     every file path, sorted
//   bundle.has(path), bundle.size(path), await bundle.read(path) -> Uint8Array
//   bundle.warnings    notes (a second .app in the archive, ...)
import { parsePlist, urlSchemesFromPlist } from './plist.mjs';
import { ZipArchive } from '../lib/zip-archive.js';
import { FileZipArchive, rangeReadingAvailable } from '../lib/zip-file.js';

export class BundleError extends Error { constructor(message, code = 'bad-input') { super(message); this.name = 'BundleError'; this.code = code; } }

const MAX_FILE = 1024 * 1024 * 1024;

export class Bundle {
  constructor({ name, kind, source, entries, warnings = [] }) {
    this.name = name; this.kind = kind; this.source = source; this.entries = entries; this.warnings = warnings;
  }
  paths() { return [...this.entries.keys()].sort(); }
  has(path) { return this.entries.has(path); }
  size(path) { return this.entries.get(path)?.size ?? null; }
  entryMeta(path) { const e = this.entries.get(path); return e ? { size: e.size, crc: e.crc ?? null, method: e.method ?? null } : null; }
  canRange(path) { return typeof this.entries.get(path)?.range === 'function'; }
  async readRange(path, offset, length) {
    const entry = this.entries.get(path);
    if (!entry) throw new BundleError(`The bundle has no file ${path}`, 'missing-file');
    return entry.range ? entry.range(offset, length) : null;
  }
  async read(path) {
    const entry = this.entries.get(path);
    if (!entry) throw new BundleError(`The bundle has no file ${path}`, 'missing-file');
    return entry.read();
  }
  /** The first `n` bytes of a file (all of it when it is smaller), without reading the rest where the source allows it (a stored archive entry, a file on disk). */
  async readHead(path, n) {
    const entry = this.entries.get(path);
    if (!entry) throw new BundleError(`The bundle has no file ${path}`, 'missing-file');
    return entry.head ? entry.head(n) : (await entry.read()).subarray(0, n);
  }
  /** Files directly inside a directory: [{ name, dir }] (dir true for a sub-directory). */
  list(dir = '') {
    const prefix = dir ? `${dir.replace(/\/$/, '')}/` : '', seen = new Map();
    for (const path of this.entries.keys()) {
      if (!path.startsWith(prefix)) continue;
      const rest = path.slice(prefix.length), slash = rest.indexOf('/');
      if (slash < 0) seen.set(rest, false); else if (!seen.has(rest.slice(0, slash))) seen.set(rest.slice(0, slash), true);
    }
    return [...seen].map(([name, isDir]) => ({ name, dir: isDir })).sort((a, b) => a.name.localeCompare(b.name));
  }
}

/** Where the .app directory is among names like "Payload/X.app/Info.plist" or "X.app/Info.plist": { prefix, name } or null, with the other candidates. */
export function findAppRoot(names) {
  const roots = new Map();   // prefix -> number of files under it
  for (const n of names) {
    const parts = n.split('/'), i = parts.findIndex((part) => part.endsWith('.app'));
    if (i < 0 || i === parts.length - 1) continue;   // the outermost .app directory: one nested in it (Watch/, PlugIns/) is not the app
    const prefix = `${parts.slice(0, i + 1).join('/')}/`;
    roots.set(prefix, (roots.get(prefix) ?? 0) + 1);
  }
  const candidates = [...roots].map(([prefix, files]) => ({ prefix, name: prefix.replace(/\/$/, '').split('/').pop(), files }));
  candidates.sort((a, b) => a.prefix.split('/').length - b.prefix.split('/').length || b.files - a.files);
  return { root: candidates[0] ?? null, others: candidates.slice(1) };
}

/** An .ipa or a zipped .app, from its bytes. `file` (the File it came from), when given, lets the bundle hand its bytes to the engine (handOver) and read
 *  the File again afterwards, so the page and the engine never hold two copies of a large archive. */
export function bundleFromZip(bytes, source = { name: 'app.ipa', size: bytes.length }, file = null) {
  let archive;
  try { archive = new ZipArchive(bytes); } catch (error) { throw new BundleError(`Not a readable ZIP archive: ${error.message}`, 'not-zip'); }
  const names = [...archive.entries.keys()].filter((n) => !n.endsWith('/'));
  const { root, others } = findAppRoot(names);
  if (!root) throw new BundleError(`The archive has no <Name>.app directory (an .ipa holds Payload/<Name>.app/; a zipped app holds <Name>.app/). Entries seen: ${names.slice(0, 5).join(', ') || 'none'}`, 'no-app');
  const ref = { archive, reopening: null };
  const current = async () => {   // after handOver the archive is read from the File again, once, when a file of the bundle is asked for
    if (ref.archive) return ref.archive;
    ref.reopening ??= file.arrayBuffer().then((b) => { ref.archive = new ZipArchive(new Uint8Array(b)); ref.reopening = null; bundle.archive.bytes = ref.archive.reader.bytes; return ref.archive; });
    return ref.reopening;
  };
  const entries = new Map();
  for (const n of names) {
    if (!n.startsWith(root.prefix) || n.includes('/__MACOSX/')) continue;
    const e = archive.entries.get(n), rel = n.slice(root.prefix.length);
    entries.set(rel, { size: e.size, crc: e.crc, method: e.method, read: async () => (await current()).extract(n, Math.min(MAX_FILE, Math.max(e.size, 0) + 1)),
      head: async (k) => { const a = await current(), r = a.entryRange(n); return r.stored ? a.rangeBytes(r.start, Math.min(k, r.length)).slice() : (await a.extract(n, Math.min(MAX_FILE, Math.max(e.size, 0) + 1))).subarray(0, k); },
      range: e.method === 0 ? async (off, len) => { const a = await current(), r = a.entryRange(n); if (!r.stored) return null; const s = Math.max(0, Math.min(off, r.length)), l = Math.max(0, Math.min(len, r.length - s)); return a.rangeBytes(r.start + s, l).slice(); } : null });
  }
  const kind = root.prefix.startsWith('Payload/') ? 'ipa' : 'zip';
  const warnings = others.map((o) => `The archive holds another app directory (${o.name}); the first one, ${root.name}, is used.`);
  const bundle = new Bundle({ name: root.name, kind, source, entries, warnings });
  /** The archive's bytes for the engine: transferred (no copy) when the bundle can read its File again, else a copy. Returns { bytes, prefix, transfer }. */
  bundle.handOver = async () => {
    const a = await current();
    if (!file) return { bytes: a.reader.bytes.slice(), prefix: root.prefix, transfer: [] };
    const bytes = a.reader.bytes; ref.archive = null; bundle.archive.bytes = null;
    return { bytes, prefix: root.prefix, transfer: [bytes.buffer] };
  };
  bundle.archive = { bytes, prefix: root.prefix };   // the binary engine reads the files from the archive itself (engines/binary/archive-files.mjs)
  return bundle;
}

/** An .ipa or a zipped .app read BY RANGE from its File (a Worker): no buffer of the archive exists, so it may be larger than 1 GiB (ZIP64 too). handOver gives the engine the File itself. */
export function bundleFromZipFile(file) {
  let archive; try { archive = new FileZipArchive(file); } catch (error) { throw new BundleError(`Not a readable ZIP archive: ${error.message}`, 'not-zip'); }
  const names = [...archive.entries.keys()].filter((n) => !n.endsWith('/')), { root, others } = findAppRoot(names);
  if (!root) throw new BundleError(`The archive has no <Name>.app directory (an .ipa holds Payload/<Name>.app/; a zipped app holds <Name>.app/). Entries seen: ${names.slice(0, 5).join(', ') || 'none'}`, 'no-app');
  const entries = new Map();
  for (const n of names) {
    if (!n.startsWith(root.prefix) || n.includes('/__MACOSX/')) continue;
    const e = archive.entries.get(n), rel = n.slice(root.prefix.length);
    entries.set(rel, { size: e.size, crc: e.crc, method: e.method, read: async () => archive.extract(n, Math.min(MAX_FILE, Math.max(e.size, 0) + 1)), head: async (k) => archive.extractHead(n, k), range: e.method === 0 ? async (off, len) => archive.extractRange(n, off, len) : null });   // a head expands only what it returns (lib/zip-file.js)
  }
  const bundle = new Bundle({ name: root.name, kind: root.prefix.startsWith('Payload/') ? 'ipa' : 'zip', source: { name: file.name ?? 'app.ipa', size: file.size }, entries, warnings: others.map((o) => `The archive holds another app directory (${o.name}); the first one, ${root.name}, is used.`) });
  bundle.handOver = async () => ({ bytes: null, file, prefix: root.prefix, transfer: [] });
  bundle.archive = { prefix: root.prefix, byRange: true, zip64: archive.zip64 };
  return bundle;
}

/**
 * A folder, from File objects that carry a relative path (a directory input's webkitRelativePath, or the path a dropped folder's entries give).
 * `files`: [{ path, file }] where file has size and arrayBuffer().
 */
export function bundleFromFiles(files, source = { name: 'folder', size: 0 }) {
  const names = files.map((f) => f.path);
  let prefix = '', name = null;
  const { root } = findAppRoot(names);
  if (root) { prefix = root.prefix; name = root.name; }
  else if (names.some((n) => /(^|\/)Info\.plist$/.test(n) && n.split('/').length <= 2)) {   // the folder dropped is the .app itself, whatever its name
    const first = names[0].split('/')[0]; prefix = names.every((n) => n.startsWith(`${first}/`)) ? `${first}/` : ''; name = first.endsWith('.app') ? first : `${first}.app`;
  } else throw new BundleError('The folder holds no <Name>.app directory and no Info.plist at its top: choose the .app directory itself', 'no-app');
  const entries = new Map();
  for (const { path, file } of files) {
    if (!path.startsWith(prefix) || path.includes('/__MACOSX/') || path.endsWith('/.DS_Store')) continue;
    entries.set(path.slice(prefix.length), { size: file.size, read: async () => new Uint8Array(await file.arrayBuffer()), head: async (k) => new Uint8Array(await file.slice(0, k).arrayBuffer()), range: async (off, len) => new Uint8Array(await file.slice(off, off + len).arrayBuffer()) });
  }
  return new Bundle({ name, kind: 'folder', source: { ...source, size: source.size || [...entries.values()].reduce((a, e) => a + e.size, 0) }, entries });
}

/** For tests and tools: a Bundle from a Map of path -> Uint8Array. */
export function bundleFromMap(map, { name = 'Test.app', kind = 'folder' } = {}) {
  const entries = new Map();
  for (const [path, bytes] of map) entries.set(path, { size: bytes.length, read: async () => bytes.slice() });   // a fresh copy per read, as every other kind (a caller may transfer it)
  return new Bundle({ name, kind, source: { name, size: [...map.values()].reduce((a, b) => a + b.length, 0) }, entries });
}

const isZip = (bytes) => bytes.length > 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 3 || bytes[2] === 5);
/** A bare Mach-O file (64-bit little-endian magic, or a fat header): a command-line program, not an app bundle. */
export const isMachO = (bytes) => bytes.length > 8 && ((bytes[0] === 0xcf && bytes[1] === 0xfa && bytes[2] === 0xed && bytes[3] === 0xfe) || (bytes[0] === 0xca && bytes[1] === 0xfe && bytes[2] === 0xba && (bytes[3] === 0xbe || bytes[3] === 0xbf)));

/** A bare Mach-O executable dropped as a file: a one-file bundle of kind 'command' whose executable is the file itself (the engine mounts it as <name>.app/<name>). */
export function bundleFromExecutable(bytes, fileName = 'program') {
  const exe = fileName.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '') || 'program';
  return new Bundle({ name: `${exe}.app`, kind: 'command', source: { name: fileName, size: bytes.length }, entries: new Map([[exe, { size: bytes.length, read: async () => bytes.slice() }]]), warnings: [] });
}

/**
 * Opens what the page received. `input` is one of:
 *   - a File (an .ipa or a .zip)                                   -> bundleFromZip
 *   - an array of { path, file } (a folder)                         -> bundleFromFiles
 * Anything else is refused by name.
 */
/** A File's bytes read in chunks (the browser streams them from disk), reporting progress; never one giant synchronous step. */
export async function readFileBytes(file, onProgress = null) {
  if (!file.stream || !onProgress) return new Uint8Array(await file.arrayBuffer());
  const out = new Uint8Array(file.size), reader = file.stream().getReader(); let at = 0, reported = 0;
  for (;;) { const { done, value } = await reader.read(); if (done) break; out.set(value, at); at += value.length; if (at - reported >= 8 * 1048576) { reported = at; onProgress({ phase: 'read', bytes: at, total: file.size }); } }
  onProgress({ phase: 'read', bytes: at, total: file.size }); return at === out.length ? out : out.subarray(0, at);
}
let RANGE_THRESHOLD = 2 * 1024 * 1024;   // above 2 MiB an archive is read by range via FileReaderSync (zero whole-archive RAM buffer in Workers)
export const setRangeThreshold = (n) => { RANGE_THRESHOLD = n; };   // tests force the range path on a small archive
export async function openInput(input, { onProgress = null } = {}) {
  if (Array.isArray(input)) return bundleFromFiles(input, { name: input[0]?.path.split('/')[0] ?? 'folder', size: 0 });
  if (input && typeof input.arrayBuffer === 'function') {
    try {
      if (input.size > RANGE_THRESHOLD && rangeReadingAvailable()) { const head = new Uint8Array(await input.slice(0, 4).arrayBuffer()); if (head[0] === 0x50 && head[1] === 0x4b) return bundleFromZipFile(input); }   // a very large archive is read by range, never held whole
      const bytes = await readFileBytes(input, onProgress);
      if (isMachO(bytes)) return bundleFromExecutable(bytes, input.name ?? 'program');
      if (!isZip(bytes)) throw new BundleError(`${input.name ?? 'The file'} is neither a ZIP archive nor a Mach-O executable: the lab opens an .ipa, a zipped .app, an .app folder or a command-line Mach-O program`, 'not-zip');
      return bundleFromZip(bytes, { name: input.name ?? 'app.ipa', size: bytes.length }, input);
    } catch (error) {
      if (error instanceof BundleError) throw error;
      if (error?.name === 'NotReadableError' || /\.app$/i.test(input.name ?? '')) {
        throw new BundleError(`${input.name ?? 'This item'} is a bundle directory or package that cannot be read as a single file: drop the .app directly onto the page, or choose its enclosing folder with "Choose folder (.app)".`, 'is-directory');
      }
      throw error;
    }
  }
  throw new BundleError('Nothing to open: drop an .ipa, a zipped .app or an .app folder', 'bad-input');
}

/** Read scheme metadata without taking over the analysis helper's active bundle. */
export async function readBundleURLSchemes(input) {
  const bundle = !Array.isArray(input) && rangeReadingAvailable() ? bundleFromZipFile(input) : await openInput(input);
  return urlSchemesFromPlist(parsePlist(await bundle.read('Info.plist')));
}

/** Reads a dropped directory entry recursively (DataTransferItem.webkitGetAsEntry): returns [{ path, file }]. */
export async function filesFromEntry(entry, base = '') {
  if (entry.isFile) { const file = await new Promise((res, rej) => entry.file(res, rej)); return [{ path: `${base}${entry.name}`, file }]; }
  const reader = entry.createReader(), out = [];
  for (;;) {   // readEntries returns batches; an empty batch ends it
    const batch = await new Promise((res, rej) => reader.readEntries(res, rej));
    if (!batch.length) break;
    for (const child of batch) out.push(...await filesFromEntry(child, `${base}${entry.name}/`));
  }
  return out;
}
