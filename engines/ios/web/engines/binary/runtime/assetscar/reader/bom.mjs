// BOM ("Bill of Materials") store reader. Independent implementation from the
// structure observed in files generated here (see FORMAT.md, section BOM).
// All BOM integers are big-endian. No dependencies; runs in Node and Workers.

export class BomError extends Error {}

const td = new TextDecoder('latin1');

export class BomStore {
  /** @param {Uint8Array} bytes */
  constructor(bytes) {
    if (!(bytes instanceof Uint8Array)) bytes = new Uint8Array(bytes);
    this.bytes = bytes;
    this.dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (bytes.length < 32 || td.decode(bytes.subarray(0, 8)) !== 'BOMStore')
      throw new BomError('not a BOM store (magic "BOMStore" missing)');
    const dv = this.dv;
    this.version = dv.getUint32(8);
    this.numberOfBlocks = dv.getUint32(12);
    const indexOffset = dv.getUint32(16), indexLength = dv.getUint32(20);
    const varsOffset = dv.getUint32(24), varsLength = dv.getUint32(28);
    if (indexOffset + indexLength > bytes.length || varsOffset + varsLength > bytes.length)
      throw new BomError('BOM index or vars out of range');
    // block index: count, then {address, length}
    const n = dv.getUint32(indexOffset);
    this.blocks = [];
    for (let i = 0; i < n; i++) {
      const p = indexOffset + 4 + i * 8;
      if (p + 8 > indexOffset + indexLength) break;
      this.blocks.push({ address: dv.getUint32(p), length: dv.getUint32(p + 4) });
    }
    // named variables: count, then {blockId u32, nameLength u8, name}
    this.vars = new Map();
    let p = varsOffset;
    const vc = dv.getUint32(p); p += 4;
    for (let i = 0; i < vc; i++) {
      const id = dv.getUint32(p), len = bytes[p + 4];
      const name = td.decode(bytes.subarray(p + 5, p + 5 + len));
      this.vars.set(name, id);
      p += 5 + len;
    }
  }

  /** bytes of block `id` (a view into the file) */
  block(id) {
    const b = this.blocks[id];
    if (!b) throw new BomError(`BOM block ${id} does not exist`);
    if (b.address + b.length > this.bytes.length) throw new BomError(`BOM block ${id} out of range`);
    return this.bytes.subarray(b.address, b.address + b.length);
  }

  varBlock(name) {
    const id = this.vars.get(name);
    return id === undefined ? null : this.block(id);
  }

  /** Iterate a BOM tree variable: yields {keyId, valueId, key, value}; key/value are the
   *  blocks those ids name (some trees, e.g. BITMAPKEYS, store a plain number as value id). */
  *tree(name) {
    const id = this.vars.get(name);
    if (id === undefined) return;
    const t = this.block(id);
    const tv = new DataView(t.buffer, t.byteOffset, t.byteLength);
    if (td.decode(t.subarray(0, 4)) !== 'tree') throw new BomError(`BOM variable ${name} is not a tree`);
    // tree: magic, version u32, child u32 (paths block), blockSize u32, pathCount u32, isPathPresent u8
    let pathsId = tv.getUint32(8);
    // descend to the left-most leaf
    const seen = new Set();
    for (;;) {
      if (seen.has(pathsId)) throw new BomError('BOM tree loop');
      seen.add(pathsId);
      const pb = this.block(pathsId);
      const pv = new DataView(pb.buffer, pb.byteOffset, pb.byteLength);
      const isLeaf = pv.getUint16(0);
      if (isLeaf) break;
      pathsId = pv.getUint32(12); // first index's value = child paths block
    }
    // walk leaves via the forward link
    const visited = new Set();
    while (pathsId) {
      if (visited.has(pathsId)) throw new BomError('BOM leaf loop');
      visited.add(pathsId);
      const pb = this.block(pathsId);
      const pv = new DataView(pb.buffer, pb.byteOffset, pb.byteLength);
      const count = pv.getUint16(2);
      const forward = pv.getUint32(4);
      for (let i = 0; i < count; i++) {
        const valueId = pv.getUint32(12 + i * 8), keyId = pv.getUint32(16 + i * 8);
        const self = this;
        yield { keyId, valueId, get key() { return self.block(keyId); }, get value() { return self.block(valueId); } };
      }
      pathsId = forward;
    }
  }
}
