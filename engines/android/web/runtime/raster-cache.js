// Content-addressed PNG transport between the VM Worker and the page. The VM hands out every raster as a base64 `data:image/png` string; the same
// raster (window background, unchanged Compose content, shadows, nine-patch backgrounds, text rasters) used to be serialized, structured-cloned,
// regex-validated and re-decoded by the browser on every snapshot. Now the first occurrence travels once and later snapshots carry only
// `rasterId`; the page turns each distinct PNG into one Blob URL (decoded once by the browser) and trusts only URLs it created itself.
// Sender and receiver keep the same LRU (count + byte bounded) and must see every snapshot in order, so evictions stay in step.
export const PNG_PREFIX = 'data:image/png;base64,';
const DATA_PNG = /^data:image\/png;base64,[A-Za-z0-9+/=]+$/, LIMIT_ENTRIES = 128, LIMIT_BYTES = 24 * 1024 * 1024, MAX_RASTER = 24 * 1024 * 1024;
const trusted = new Set();
export const isTrustedRasterURL = url => typeof url === 'string' && trusted.has(url);
/** cyrb53 over the whole string, plus the length: stable across Worker and page. */
export function hashRaster(text) {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) { const ch = text.charCodeAt(i); h1 = Math.imul(h1 ^ ch, 2654435761); h2 = Math.imul(h2 ^ ch, 1597334677); }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909); h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `${(4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36)}-${text.length.toString(36)}`;
}
// Top-level parts of a snapshot that hold no raster (the semantics tree is the largest of them, and the Worker sends the same one for many frames): neither side walks them.
const RASTER_FREE = new Set([
  'composeSemantics', 'composeSemanticsRef', 'vmHealth', 'trace', 'framework',
  'missingVoid', 'missingReturns', 'missingClasses', 'missingLibraries',
  'navigation', 'deviceOptions', 'counters', 'texts', 'screenReady',
  'warmup', 'ime', 'composeLayout', 'methodOverrides', 'methodHooks',
  'endpointMocks', 'netRoutes', 'blockedCalls', 'hostMap', 'ignoredActivities',
]);
const rasterObjects = (root, visit) => {
  const stack = []; if (root && typeof root === 'object' && !Array.isArray(root)) { const keys = Object.keys(root); for (let i = keys.length - 1; i >= 0; i--) if (!RASTER_FREE.has(keys[i])) { const child = root[keys[i]]; if (child && typeof child === 'object') stack.push(child); } if (typeof root.dataURL === 'string' || typeof root.rasterId === 'string' || root.kind === 'rgba-raster' || root.kind === 'bitmap-raster') visit(root); } else stack.push(root);
  while (stack.length) {
    const value = stack.pop(); if (!value || typeof value !== 'object' || ArrayBuffer.isView(value) || value instanceof ArrayBuffer) continue;   // typed data (pixel buffers, Java array storage) holds no rasters
    if (Array.isArray(value)) { for (let i = value.length - 1; i >= 0; i--) stack.push(value[i]); continue; }
    if (typeof value.dataURL === 'string' || typeof value.rasterId === 'string' || value.kind === 'rgba-raster' || value.kind === 'bitmap-raster') visit(value);
    const keys = Object.keys(value); for (let i = keys.length - 1; i >= 0; i--) { const child = value[keys[i]]; if (child && typeof child === 'object') stack.push(child); }
  }
};
class BoundedLRU {
  constructor(onEvict) { this.map = new Map(); this.bytes = 0; this.onEvict = onEvict; }
  has(id) { return this.map.has(id); }
  get(id) { return this.map.get(id); }
  touch(id, value, size) {
    if (this.map.has(id)) { const entry = this.map.get(id); this.map.delete(id); this.map.set(id, entry); return entry; }
    const entry = { value, size }; this.map.set(id, entry); this.bytes += size;
    while (this.map.size > 1 && (this.map.size > LIMIT_ENTRIES || this.bytes > LIMIT_BYTES)) { const [oldest, old] = this.map.entries().next().value; this.map.delete(oldest); this.bytes -= old.size; this.onEvict?.(old.value); }
    return entry;
  }
  clear() { for (const entry of this.map.values()) this.onEvict?.(entry.value); this.map.clear(); this.bytes = 0; }
}
/** Worker side. intern() mutates a fresh snapshot in place: every raster gets rasterId/rasterSize, repeats lose their dataURL. */
export function createRasterSender() {
  const lru = new BoundedLRU(); const stats = { sent: 0, deduped: 0, bytesSent: 0, bytesSaved: 0, pixelsSent: 0, pixelsDeduped: 0 }; let transfers = [], lastSemanticsVersion = 0;
  return { stats, reset() { lru.clear(); transfers = []; lastSemanticsVersion = 0; },
  /** The page holds this raster id (the sender and the receiver evict in step): a GPU raster whose ImageBitmap already left the Worker is still drawable by id. */
  holds(id) { return lru.has(id); },
  /** ArrayBuffers (raw pixel rasters first seen by the page) that the message carrying the last interned snapshot must transfer. */
  takeTransfers() { const list = transfers; transfers = []; return list; },
  intern(snapshot) {
    if (snapshot && typeof snapshot === 'object' && snapshot.composeSemantics && typeof snapshot.composeSemantics.version === 'number') {
      const version = snapshot.composeSemantics.version;
      if (version === lastSemanticsVersion) {
        snapshot.composeSemanticsRef = version;
        delete snapshot.composeSemantics;
        stats.semanticsDeduped = (stats.semanticsDeduped ?? 0) + 1;
      } else {
        lastSemanticsVersion = version;
      }
    }
    rasterObjects(snapshot, value => {
      if (value.kind === 'rgba-raster') {   // raw RGBA8 pixels, named by the VM's rasterization id (a cache hit keeps the id): first sight travels as a transferred copy, repeats as the id only
        const id = value.rasterId, bytes = value.pixels?.byteLength ?? value.rasterSize;
        if (typeof id !== 'string' || !(bytes > 0)) throw new Error('RGBA raster without an identifier or pixels.');
        value.rasterSize = bytes;
        if (lru.has(id)) { lru.touch(id); delete value.pixels; stats.pixelsDeduped++; stats.bytesSaved += bytes; }
        else { lru.touch(id, null, bytes); const copy = value.pixels.slice().buffer; value.pixels = copy; transfers.push(copy); stats.pixelsSent++; stats.bytesSent += bytes; }
        return;
      }
      if (value.kind === 'bitmap-raster') {   // a GPU frame (src/gpu-raster.js): the ImageBitmap travels once, transferred (no copy); repeats as the id only
        const id = value.rasterId, bytes = (value.bufferWidth ?? value.width) * (value.bufferHeight ?? value.height) * 4;   // a View layer's frame is the shared layer buffer, cropped by the page: its memory is the buffer's
        if (typeof id !== 'string' || !(bytes > 0)) throw new Error('GPU raster without an identifier or dimensions.');
        value.rasterSize = bytes;
        if (lru.has(id)) { lru.touch(id); delete value.bitmap; stats.bitmapsDeduped = (stats.bitmapsDeduped ?? 0) + 1; stats.bytesSaved += bytes; }
        else if (value.bitmap && value.bitmap.width > 0) { lru.touch(id, null, bytes); transfers.push(value.bitmap); stats.bitmapsSent = (stats.bitmapsSent ?? 0) + 1; }
        else throw new Error('GPU raster already transferred and no longer cached in the page.');
        return;
      }
      if (typeof value.dataURL !== 'string') return;
      const text = value.dataURL, id = hashRaster(text); value.rasterId = id; value.rasterSize = text.length;
      if (lru.has(id)) { lru.touch(id); delete value.dataURL; stats.deduped++; stats.bytesSaved += text.length; } else { lru.touch(id, null, text.length); stats.sent++; stats.bytesSent += text.length; }
    });
    return snapshot;
  } };
}
const defaultToURL = base64 => { const binary = atob(base64), bytes = new Uint8Array(binary.length); for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i); return URL.createObjectURL(new Blob([bytes], { type: 'image/png' })); };
/** Page side. resolve() replaces every raster's dataURL by a trusted Blob URL (decoded/validated once per distinct PNG). */
const defaultToImage = (buffer, width, height) => new ImageData(new Uint8ClampedArray(buffer), width, height);
const isBitmap = value => (typeof ImageBitmap !== 'undefined' ? value instanceof ImageBitmap : !!value && typeof value === 'object' && typeof value.close === 'function' && Number.isInteger(value.width) && Number.isInteger(value.height));
export function createRasterReceiver({ toURL = defaultToURL, toImage = defaultToImage } = {}) {
  // Evicted: a PNG's Blob URL is revoked, a GPU raster's ImageBitmap is closed (an ImageData needs nothing).
  const lru = new BoundedLRU(url => { if (typeof url === 'string') { trusted.delete(url); try { URL.revokeObjectURL?.(url); } catch { /* ignore */ } } else if (typeof url?.close === 'function') { try { url.close(); } catch { /* closed */ } } }); const stats = { decoded: 0, reused: 0 }; let lastSemantics = null;
  return { stats, reset() { lru.clear(); lastSemantics = null; }, resolve(snapshot) {
    if (snapshot && typeof snapshot === 'object') {
      if (snapshot.composeSemanticsRef !== undefined) {
        const ref = snapshot.composeSemanticsRef;
        delete snapshot.composeSemanticsRef;
        if (!lastSemantics || lastSemantics.version !== ref) throw new Error('Raster cache out of sync with the VM; reopen the APK.');
        snapshot.composeSemantics = lastSemantics;
      } else if (snapshot.composeSemantics && typeof snapshot.composeSemantics.version === 'number') {
        lastSemantics = snapshot.composeSemantics;
      }
    }
    rasterObjects(snapshot, value => {
      const id = value.rasterId;
      if (value.kind === 'rgba-raster') {   // `image` is an ImageData the page puts on a canvas; built once per distinct rasterization
        const { width, height } = value;
        if (!(Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0 && width <= 4096 && height <= 4096 && width * height <= 4 * 1024 * 1024)) throw new Error('RGBA raster with invalid dimensions received from the VM.');
        if (typeof id !== 'string') throw new Error('RGBA raster without an identifier received from the VM.');
        if (value.pixels !== undefined) {
          if (!(value.pixels instanceof ArrayBuffer) || value.pixels.byteLength !== width * height * 4) throw new Error('RGBA raster with invalid pixels received from the VM.');
          if (!lru.has(id)) { lru.touch(id, toImage(value.pixels, width, height), value.pixels.byteLength); stats.decoded++; } else { lru.touch(id); stats.reused++; }
        } else if (!lru.has(id)) throw new Error('Raster cache out of sync with the VM; reopen the APK.');
        else { lru.touch(id); stats.reused++; }
        delete value.pixels; value.image = lru.get(id).value; return;
      }
      if (value.kind === 'bitmap-raster') {   // `image` is the ImageBitmap the Worker transferred (GPU renderer); the page draws it on the content layer's canvas
        const { width, height } = value;
        if (!(Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0 && width <= 4096 && height <= 4096 && width * height <= 4 * 1024 * 1024)) throw new Error('GPU raster with invalid dimensions received from the VM.');
        if (typeof id !== 'string') throw new Error('GPU raster without an identifier received from the VM.');
        if (value.bitmap !== undefined) {
          if (!isBitmap(value.bitmap) || value.bitmap.width !== (value.bufferWidth ?? width) || value.bitmap.height !== (value.bufferHeight ?? height)) throw new Error('GPU raster with an invalid bitmap received from the VM.');
          if (!lru.has(id)) { lru.touch(id, value.bitmap, (value.bufferWidth ?? width) * (value.bufferHeight ?? height) * 4); stats.decoded++; } else { lru.touch(id); stats.reused++; try { value.bitmap.close?.(); } catch { /* closed */ } }
        } else if (!lru.has(id)) throw new Error('Raster cache out of sync with the VM; reopen the APK.');
        else { lru.touch(id); stats.reused++; }
        delete value.bitmap; value.image = lru.get(id).value; return;
      }
      if (typeof value.dataURL === 'string') {
        const text = value.dataURL;
        if (text.startsWith('blob:') && trusted.has(text)) return;
        if (text.length > MAX_RASTER || !DATA_PNG.test(text)) throw new Error('Invalid or oversized PNG raster received from the VM.');
        const actual = hashRaster(text); if (id !== undefined && id !== actual) throw new Error('PNG raster with a mismatching identifier received from the VM.');
        let entry = lru.has(actual) ? lru.touch(actual) : null;
        if (!entry) { const url = toURL(text.slice(PNG_PREFIX.length)); trusted.add(url); entry = lru.touch(actual, url, text.length); stats.decoded++; } else stats.reused++;
        value.rasterId = actual; value.dataURL = entry.value; return;
      }
      if (typeof id !== 'string' || !lru.has(id)) throw new Error('Raster cache out of sync with the VM; reopen the APK.');
      value.dataURL = lru.touch(id).value; stats.reused++;
    });
    return snapshot;
  } };
}
