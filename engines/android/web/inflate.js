// Synchronous raw DEFLATE (RFC 1951) decoder. The browser's DecompressionStream is asynchronous, but the DEX VM is a
// synchronous interpreter (Class.getResource, AssetManager.open, ... must return in-line), so entries read at run time
// use this canonical-Huffman implementation. Output size is bounded by the ZIP central-directory size.
const LENGTH_BASE = new Uint16Array([3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258]);
const LENGTH_EXTRA = new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0]);
const DIST_BASE = new Uint16Array([1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577]);
const DIST_EXTRA = new Uint8Array([0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13]);
const CODE_ORDER = new Uint8Array([16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15]);

const FAST_BITS = 10, FAST_SIZE = 1 << FAST_BITS, FAST_MASK = FAST_SIZE - 1;
const BIT_REV = new Uint16Array(FAST_SIZE);
for (let i = 0; i < FAST_SIZE; i++) {
  let x = i, r = 0;
  for (let b = 0; b < FAST_BITS; b++) { r = (r << 1) | (x & 1); x >>>= 1; }
  BIT_REV[i] = r;
}

function makeTable(maxSymbols, fastBits = FAST_BITS) {
  return { count: new Uint16Array(16), symbols: new Uint16Array(maxSymbols), fast: new Int32Array(1 << fastBits), fastBits, fastMask: (1 << fastBits) - 1 };
}
const OFFSETS = new Uint16Array(16);
const NEXT_CODE = new Uint16Array(16);

function buildHuffman(lengths, lenCount, table, mode = 0) {
  const { count, symbols, fast, fastBits } = table;
  count.fill(0);
  for (let i = 0; i < lenCount; i++) {
    const l = lengths[i];
    if (l) count[l]++;
  }
  OFFSETS[0] = 0;
  let code = 0;
  for (let i = 1; i < 16; i++) {
    OFFSETS[i] = OFFSETS[i - 1] + count[i - 1];
    code = (code + count[i - 1]) << 1;
    NEXT_CODE[i] = code;
  }
  fast.fill(0);
  const fastSize = 1 << fastBits;
  const revShift = FAST_BITS - fastBits;
  for (let symbol = 0; symbol < lenCount; symbol++) {
    const l = lengths[symbol];
    if (!l) continue;
    symbols[OFFSETS[l]++] = symbol;
    if (l <= fastBits) {
      const c = NEXT_CODE[l]++;
      if (c < (1 << l)) {
        const rev = BIT_REV[c << (fastBits - l)] >>> revShift;
        let entry;
        if (mode === 1) {
          if (symbol < 256) entry = (symbol << 8) | l;
          else if (symbol === 256) entry = 32 | l;
          else if (symbol <= 285) { const idx = symbol - 257; entry = (LENGTH_BASE[idx] << 16) | (LENGTH_EXTRA[idx] << 8) | 64 | l; }
          else entry = 96 | l;
        } else if (mode === 2) {
          entry = symbol < 30 ? (DIST_BASE[symbol] << 12) | (DIST_EXTRA[symbol] << 5) | l : (31 << 5) | l;
        } else {
          entry = (symbol << 5) | l;
        }
        const step = 1 << l;
        for (let idx = rev; idx < fastSize; idx += step) fast[idx] = entry;
      }
    } else {
      NEXT_CODE[l]++;
    }
  }
  return table;
}

let fixedLiteral = null, fixedDistance = null;
const dynCode = makeTable(19, 7);
const dynLit = makeTable(288, FAST_BITS);
const dynDist = makeTable(32, FAST_BITS);
const codeLengthsBuf = new Uint8Array(19);
const allLengthsBuf = new Uint8Array(320);

export function inflateRaw(input, expectedSize) {
  const inputLen = input.length;
  let position = 0, bitBuffer = 0, bitCount = 0;
  const out = new Uint8Array(expectedSize);
  let outPosition = 0;
  const bits = (need) => {
    while (bitCount < need) {
      if (position >= inputLen) throw new Error('Unexpected end of deflate stream');
      bitBuffer |= input[position++] << bitCount;
      bitCount += 8;
    }
    const value = bitBuffer & ((1 << need) - 1);
    bitBuffer >>>= need;
    bitCount -= need;
    return value;
  };
  const decodeSlow = (table) => {
    const count = table.count, symbols = table.symbols;
    let code = 0, first = 0, index = 0;
    for (let length = 1; length < 16; length++) {
      if (bitCount === 0) {
        if (position >= inputLen) throw new Error('Unexpected end of deflate stream');
        bitBuffer = input[position++];
        bitCount = 8;
      }
      code |= bitBuffer & 1;
      bitBuffer >>>= 1;
      bitCount--;
      const c = count[length];
      if (code - c < first) return symbols[index + (code - first)];
      index += c; first += c; first <<= 1; code <<= 1;
    }
    throw new Error('Invalid Huffman code');
  };
  for (let last = 0; !last;) {
    last = bits(1); const type = bits(2);
    if (type === 0) {
      position -= bitCount >> 3;
      bitBuffer = 0; bitCount = 0;
      if (position + 4 > inputLen) throw new Error('Truncated stored block');
      const length = input[position] | (input[position + 1] << 8); position += 4;
      if (position + length > inputLen || outPosition + length > expectedSize) throw new Error('Stored block exceeds bounds');
      out.set(input.subarray(position, position + length), outPosition); position += length; outPosition += length;
    } else if (type === 1 || type === 2) {
      let literal, distance;
      if (type === 1) {
        if (!fixedLiteral) {
          const lengths = new Uint8Array(288);
          lengths.fill(8, 0, 144); lengths.fill(9, 144, 256); lengths.fill(7, 256, 280); lengths.fill(8, 280, 288);
          fixedLiteral = buildHuffman(lengths, 288, makeTable(288, FAST_BITS), 1);
          fixedDistance = buildHuffman(new Uint8Array(30).fill(5), 30, makeTable(30, 5), 2);
        }
        literal = fixedLiteral; distance = fixedDistance;
      } else {
        const nlen = bits(5) + 257, ndist = bits(5) + 1, ncode = bits(4) + 4;
        codeLengthsBuf.fill(0);
        for (let i = 0; i < ncode; i++) codeLengthsBuf[CODE_ORDER[i]] = bits(3);
        buildHuffman(codeLengthsBuf, 19, dynCode, 0);
        const total = nlen + ndist;
        const cFast = dynCode.fast;
        for (let index = 0; index < total;) {
          while (bitCount < 7 && position < inputLen) { bitBuffer |= input[position++] << bitCount; bitCount += 8; }
          const entry = cFast[bitBuffer & 127], l = entry & 31;
          let symbol;
          if (l > 0) {
            if (l > bitCount) throw new Error('Unexpected end of deflate stream');
            bitBuffer >>>= l; bitCount -= l; symbol = entry >>> 5;
          } else {
            symbol = decodeSlow(dynCode);
          }
          if (symbol < 16) allLengthsBuf[index++] = symbol;
          else {
            let repeat, value = 0;
            if (symbol === 16) { if (!index) throw new Error('Repeat without previous length'); value = allLengthsBuf[index - 1]; repeat = 3 + bits(2); }
            else if (symbol === 17) repeat = 3 + bits(3); else repeat = 11 + bits(7);
            if (index + repeat > total) throw new Error('Too many code lengths');
            while (repeat--) allLengthsBuf[index++] = value;
          }
        }
        literal = buildHuffman(allLengthsBuf, nlen, dynLit, 1);
        distance = buildHuffman(allLengthsBuf.subarray(nlen, total), ndist, dynDist, 2);
      }
      const litFast = literal.fast, distFast = distance.fast, distMask = distance.fastMask;
      for (;;) {
        if (bitCount < 15) {
          while (bitCount <= 24 && position < inputLen) { bitBuffer |= input[position++] << bitCount; bitCount += 8; }
        }
        let entry = litFast[bitBuffer & FAST_MASK], l = entry & 31;
        let length, lex;
        if (l > 0) {
          if (l > bitCount) throw new Error('Unexpected end of deflate stream');
          bitBuffer >>>= l; bitCount -= l;
          const tag = entry & 0xe0;
          if (tag === 0) {
            if (outPosition >= expectedSize) throw new Error('Inflated data exceeds declared size');
            out[outPosition++] = entry >>> 8;
            continue;
          }
          if (tag === 32) break;
          if (tag === 96) throw new Error('Invalid length symbol');
          length = entry >>> 16;
          lex = (entry >>> 8) & 15;
        } else {
          const symbol = decodeSlow(literal);
          if (symbol < 256) {
            if (outPosition >= expectedSize) throw new Error('Inflated data exceeds declared size');
            out[outPosition++] = symbol;
            continue;
          }
          if (symbol === 256) break;
          const lengthIndex = symbol - 257;
          if (lengthIndex >= 29) throw new Error('Invalid length symbol');
          length = LENGTH_BASE[lengthIndex];
          lex = LENGTH_EXTRA[lengthIndex];
        }
        if (lex) {
          while (bitCount < lex) {
            if (position >= inputLen) throw new Error('Unexpected end of deflate stream');
            bitBuffer |= input[position++] << bitCount; bitCount += 8;
          }
          length += bitBuffer & ((1 << lex) - 1);
          bitBuffer >>>= lex; bitCount -= lex;
        }
        if (bitCount < 15) {
          while (bitCount <= 24 && position < inputLen) { bitBuffer |= input[position++] << bitCount; bitCount += 8; }
        }
        entry = distFast[bitBuffer & distMask]; l = entry & 31;
        let dist, dex;
        if (l > 0) {
          if (l > bitCount) throw new Error('Unexpected end of deflate stream');
          bitBuffer >>>= l; bitCount -= l;
          dex = (entry >>> 5) & 31;
          if (dex === 31) throw new Error('Invalid distance symbol');
          dist = entry >>> 12;
        } else {
          const distSymbol = decodeSlow(distance);
          if (distSymbol >= 30) throw new Error('Invalid distance symbol');
          dist = DIST_BASE[distSymbol];
          dex = DIST_EXTRA[distSymbol];
        }
        if (dex) {
          while (bitCount < dex) {
            if (position >= inputLen) throw new Error('Unexpected end of deflate stream');
            bitBuffer |= input[position++] << bitCount; bitCount += 8;
          }
          dist += bitBuffer & ((1 << dex) - 1);
          bitBuffer >>>= dex; bitCount -= dex;
        }
        if (dist > outPosition || outPosition + length > expectedSize) throw new Error('Invalid back-reference');
        if (dist === 1) {
          out.fill(out[outPosition - 1], outPosition, outPosition + length);
          outPosition += length;
        } else if (dist >= length && length >= 16) {
          out.copyWithin(outPosition, outPosition - dist, outPosition - dist + length);
          outPosition += length;
        } else {
          let src = outPosition - dist;
          const end = outPosition + length;
          while (outPosition < end) out[outPosition++] = out[src++];
        }
      }
    } else throw new Error('Invalid deflate block type');
  }
  if (outPosition !== expectedSize) throw new Error('Inflated size mismatch');
  return out;
}
