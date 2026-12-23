// ART Baseline Profile parser (assets/dexopt/baseline.prof): extracts hot/startup classes and methods embedded by AGP/ProfileInstaller
// in release APKs to seed PrepareAhead on the very first run before any per-APK history exists in IndexedDB.
// Supports ART binary profile format P (010\0, Android 9-11 — the universal format shipped inside APKs).
// Pure JS, DOM-free, no process.*.
import { inflateRaw } from './inflate.js?v=c69b9d5d6e0e';

const MAGIC_PROF = 0x00666f72; // 'prof' little-endian check done byte-by-byte below
const MAX_CLASSES = 12000;
const MAX_METHODS = 36000;

function readU16(b, p) { return b[p] | (b[p + 1] << 8); }
function readU32(b, p) { return (b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24)) >>> 0; }
function ascii(b, start, len) {
  let out = '';
  for (let i = 0; i < len; i++) out += String.fromCharCode(b[start + i]);
  return out;
}

/** Decompresses a standard zlib stream (RFC 1950: 2-byte header + raw deflate + 4-byte adler32) using pure-JS inflateRaw. */
function inflateZlib(src, expectedSize) {
  if (src.length < 6) return null;
  const cmf = src[0], flg = src[1];
  if ((cmf & 0x0f) !== 8 || ((cmf * 256 + flg) % 31) !== 0) return null;
  const headerLen = (flg & 0x20) ? 6 : 2;
  if (src.length <= headerLen + 4) return null;
  const raw = src.subarray(headerLen, src.length - 4);
  const out = inflateRaw(raw, expectedSize);
  return out && out.length === expectedSize ? out : null;
}

/**
 * Parses an ART baseline.prof binary (version '010\0') and maps its hot/startup class_def & method_id indices
 * against `runtime.dex.files` into a PrepareAhead-compatible `{ classes: string[], methods: [classIdx, nameSig][] }` profile.
 * Returns null if the bytes are missing, malformed, or an unsupported version.
 */
export function parseBaselineProfile(bytes, runtime, { maxClasses = MAX_CLASSES, maxMethods = MAX_METHODS } = {}) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 17 || !runtime?.dex?.files?.length) return null;
  // Magic: 'p','r','o','f' (0x70,0x72,0x6f,0x66)
  if (bytes[0] !== 0x70 || bytes[1] !== 0x72 || bytes[2] !== 0x6f || bytes[3] !== 0x66) return null;
  const version = ascii(bytes, 4, 4);
  if (version !== '010\0') return null;

  const numDexFiles = bytes[8];
  const uncompressedSize = readU32(bytes, 9);
  const compressedSize = readU32(bytes, 13);
  if (numDexFiles === 0 || uncompressedSize === 0 || uncompressedSize > 32 * 1024 * 1024) return null;
  if (17 + compressedSize > bytes.length) return null;

  let body;
  try {
    body = inflateZlib(bytes.subarray(17, 17 + compressedSize), uncompressedSize);
  } catch {
    return null;
  }
  if (!body) return null;

  // Build DEX lookup by file name ('classes.dex', 'classes2.dex', ...) and by DEX header checksum.
  const dexByName = new Map();
  const dexByChecksum = new Map();
  for (const dex of runtime.dex.files) {
    if (!dex) continue;
    const name = dex.name ?? dex.entryName ?? null;
    if (name) {
      dexByName.set(name, dex);
      const base = name.includes('/') ? name.slice(name.lastIndexOf('/') + 1) : name;
      if (!dexByName.has(base)) dexByName.set(base, dex);
    }
    const cksum = dex.reader?.bytes?.length >= 12 ? readU32(dex.reader.bytes, 8) : 0;
    if (cksum) dexByChecksum.set(cksum, dex);
  }

  // Parse DEX headers
  let pos = 0;
  const dexHeaders = [];
  for (let i = 0; i < numDexFiles; i++) {
    if (pos + 16 > body.length) return null;
    const nameSize = readU16(body, pos);
    const numClasses = readU16(body, pos + 2);
    const hotMethodRegionSize = readU32(body, pos + 4);
    const dexChecksum = readU32(body, pos + 8);
    const numMethodIds = readU32(body, pos + 12);
    pos += 16;
    if (pos + nameSize > body.length) return null;
    const rawName = ascii(body, pos, nameSize);
    pos += nameSize;
    // Strip APK prefix before '!' if present (e.g., 'base.apk!classes2.dex' -> 'classes2.dex')
    const bang = rawName.lastIndexOf('!');
    const shortName = bang >= 0 ? rawName.slice(bang + 1) : rawName;
    const dex = dexByChecksum.get(dexChecksum) ?? dexByName.get(shortName) ?? dexByName.get(rawName) ?? null;
    dexHeaders.push({ rawName, shortName, numClasses, hotMethodRegionSize, dexChecksum, numMethodIds, dex });
  }

  const classes = [];
  const classIndex = new Map();
  const methods = [];
  const seenMethods = new Set();
  const addClass = type => {
    if (typeof type !== 'string' || type[0] !== 'L') return -1;
    let idx = classIndex.get(type);
    if (idx !== undefined) return idx;
    if (classes.length >= maxClasses || !runtime.classes.has(type)) return -1;
    idx = classes.length;
    classIndex.set(type, idx);
    classes.push(type);
    return idx;
  };
  const addMethodByIdx = (dex, midx) => {
    if (methods.length >= maxMethods || midx < 0 || midx >= dex.methods.length) return;
    try {
      const ref = dex.method(midx);
      if (!ref?.owner || ref.owner[0] !== 'L') return;
      const cIdx = addClass(ref.owner);
      if (cIdx < 0) return;
      const nameSig = ref.name + ref.signature;
      const mKey = `${cIdx}:${nameSig}`;
      if (seenMethods.has(mKey)) return;
      seenMethods.add(mKey);
      methods.push([cIdx, nameSig]);
    } catch { /* skip malformed entry */ }
  };

  let matchedDex = 0;
  for (const h of dexHeaders) {
    const hotEnd = pos + h.hotMethodRegionSize;
    const classesBytes = h.numClasses * 2;
    const bitmapBytes = ((h.numMethodIds * 2 + 7) >>> 3);
    if (hotEnd + classesBytes + bitmapBytes > body.length) return null;

    const dex = h.dex;
    if (dex) {
      matchedDex++;
      // 1. Hot methods with optional inline caches
      let hp = pos, lastMethod = 0;
      while (hp < hotEnd) {
        if (hp + 2 > hotEnd) break;
        const delta = readU16(body, hp); hp += 2;
        lastMethod += delta;
        addMethodByIdx(dex, lastMethod);
        if (hp + 2 > hotEnd) break;
        const icSize = readU16(body, hp); hp += 2;
        // Skip inline cache records if present
        for (let ic = 0; ic < icSize && hp + 3 <= hotEnd; ic++) {
          hp += 2; // dex_pc
          const numClassesIc = body[hp++];
          if (numClassesIc === 0 || numClassesIc === 6 || numClassesIc === 7) continue; // missing / megamorphic
          hp += numClassesIc * 2;
        }
        if (hp > hotEnd) break;
      }

      // 2. Startup classes (delta-encoded type_ids indices)
      let cp = hotEnd, lastTypeIdx = 0;
      for (let c = 0; c < h.numClasses; c++) {
        const delta = readU16(body, cp); cp += 2;
        lastTypeIdx += delta;
        if (lastTypeIdx < dex.typeTable.length) {
          try { addClass(dex.typeAt(lastTypeIdx)); } catch { /* skip */ }
        }
      }

      // 3. Startup / post-startup method bitmap (bit i = startup, bit i + numMethodIds = post-startup)
      const bp = hotEnd + classesBytes;
      const limit = Math.min(h.numMethodIds, dex.methods.length);
      for (let midx = 0; midx < limit && methods.length < maxMethods; midx++) {
        const startupBit = (body[bp + (midx >>> 3)] >>> (midx & 7)) & 1;
        if (startupBit) addMethodByIdx(dex, midx);
      }
      for (let midx = 0; midx < limit && methods.length < maxMethods; midx++) {
        const postIdx = midx + h.numMethodIds;
        const postBit = (body[bp + (postIdx >>> 3)] >>> (postIdx & 7)) & 1;
        if (postBit) addMethodByIdx(dex, midx);
      }
    }
    pos = hotEnd + classesBytes + bitmapBytes;
  }

  if (classes.length === 0 && methods.length === 0) return null;
  return { classes, methods, version: '010', dexMatched: matchedDex, dexTotal: numDexFiles };
}
