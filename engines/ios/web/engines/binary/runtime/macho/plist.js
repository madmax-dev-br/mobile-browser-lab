// Property lists of an app bundle (Info.plist): XML and binary (bplist00) to plain JavaScript values. Browser-safe.
import { utf8 } from '../engine/text.js';
export function parsePlist(bytes) {
  const head = String.fromCharCode(...bytes.subarray(0, 8));
  return head === 'bplist00' ? parseBinary(bytes) : parseXml(utf8.decode(bytes));
}
function parseBinary(b) {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength), t = b.length - 32;
  const offSize = b[t + 6], refSize = b[t + 7], count = Number(dv.getBigUint64(t + 8)), top = Number(dv.getBigUint64(t + 16)), table = Number(dv.getBigUint64(t + 24));
  const uint = (at, size) => { let v = 0; for (let i = 0; i < size; i++) v = v * 256 + b[at + i]; return v; };
  const offsets = Array.from({ length: count }, (_, i) => uint(table + i * offSize, offSize));
  const read = (index, depth = 0) => {
    if (depth > 64) throw new Error('plist: nesting too deep');
    let at = offsets[index]; const marker = b[at], kind = marker >> 4; let len = marker & 15;
    const length = () => { if (len === 15) { const m = b[at + 1], size = 1 << (m & 15); len = uint(at + 2, size); at += 2 + size; } else at += 1; return len; };
    switch (kind) {
      case 0: return marker === 8 ? false : marker === 9 ? true : null;
      case 1: { const size = 1 << len; return size === 8 ? Number(dv.getBigInt64(at + 1)) : uint(at + 1, size); }
      case 2: return len === 2 ? dv.getFloat32(at + 1) : dv.getFloat64(at + 1);
      case 3: return new Date((dv.getFloat64(at + 1) + 978307200) * 1000);
      case 4: { const n = length(); return b.slice(at, at + n); }
      case 5: { const n = length(); return String.fromCharCode(...b.subarray(at, at + n)); }
      case 6: { const n = length(); let s = ''; for (let i = 0; i < n; i++) s += String.fromCharCode(dv.getUint16(at + 2 * i)); return s; }
      case 8: return { uid: uint(at + 1, len + 1) };
      case 10: { const n = length(); return Array.from({ length: n }, (_, i) => read(uint(at + i * refSize, refSize), depth + 1)); }
      case 13: { const n = length(), out = {}; for (let i = 0; i < n; i++) out[read(uint(at + i * refSize, refSize), depth + 1)] = read(uint(at + (n + i) * refSize, refSize), depth + 1); return out; }
      default: throw new Error(`plist: object marker 0x${marker.toString(16)} is not supported`);
    }
  };
  return read(top);
}
function parseXml(text) {
  const tokens = text.replace(/<\?xml[^>]*\?>|<!DOCTYPE[^>]*>/g, '').match(/<[^>]+>|[^<]+/g).filter(t => t.trim() || false);
  let i = 0; const unescape = s => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
  const value = () => {
    const tag = tokens[i++];
    if (tag === '<plist version="1.0">' || tag.startsWith('<plist')) { const v = value(); i++; return v; }
    if (tag === '<dict/>') return {}; if (tag === '<array/>') return []; if (tag === '<true/>') return true; if (tag === '<false/>') return false; if (tag === '<string/>') return '';
    if (tag === '<dict>') { const out = {}; while (tokens[i] !== '</dict>') { i++; const key = unescape(tokens[i++] ?? ''); i++; out[key] = value(); } i++; return out; }
    if (tag === '<array>') { const out = []; while (tokens[i] !== '</array>') out.push(value()); i++; return out; }
    const name = tag.slice(1, -1), content = tokens[i] === `</${name}>` ? '' : tokens[i++]; i++;
    if (name === 'integer') return Number(content); if (name === 'real') return Number(content); if (name === 'string') return unescape(content); if (name === 'date') return new Date(content);
    return content;
  };
  return value();
}
