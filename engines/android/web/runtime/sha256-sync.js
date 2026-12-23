// Synchronous SHA-256 (FIPS 180-4). crypto.subtle.digest is asynchronous, but native libraries are linked from inside the running interpreter, which cannot
// suspend; the lazily fetched modules are verified with this. Verified against crypto in tests/native-library-fetch.test.mjs.
import { DIGESTS } from './crypto-host.js?v=c69b9d5d6e0e';

const HEX_BYTE = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));

export function sha256Hex(bytes) {
  const digest = DIGESTS['SHA-256'].fn(bytes);
  let out = '';
  for (let i = 0; i < digest.length; i++) out += HEX_BYTE[digest[i]];
  return out;
}
