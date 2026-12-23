// Minimal file-backed Cache API shim for translation caches (tcache-browser.js) in Node worker_threads.
// Intentionally declines 'ios-lab-system-image-v1' when the system image is already read locally from disk (file: URLs),
// avoiding redundant copying and hashing of local dylibs while still persisting compiled translation caches across runs.
import { mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';

const keyOf = (req) => (typeof req === 'string' ? req : req?.url ?? String(req));
const fileFor = (dir, key) => path.join(dir, createHash('sha256').update(key).digest('hex') + '.bin');

export function createFileCacheStorage(root, { skipNames = new Set(['ios-lab-system-image-v1', 'lab-wasm-modules-v1']) } = {}) {
  return {
    async open(name) {
      if (skipNames.has(name)) throw new Error(`Cache '${name}' bypassed on local disk runtime`);
      const dir = path.join(root, createHash('sha256').update(String(name)).digest('hex').slice(0, 24));
      await mkdir(dir, { recursive: true });
      return {
        async match(req) {
          try {
            const bytes = await readFile(fileFor(dir, keyOf(req)));
            return new Response(bytes, { status: 200, headers: { 'content-type': 'application/octet-stream' } });
          } catch (error) {
            if (error?.code === 'ENOENT') return undefined;
            return undefined;
          }
        },
        async put(req, response) {
          const bytes = Buffer.from(await response.arrayBuffer());
          const target = fileFor(dir, keyOf(req));
          const temp = `${target}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
          await writeFile(temp, bytes);
          await rename(temp, target);
        },
        async delete(req) {
          try { await rm(fileFor(dir, keyOf(req)), { force: true }); return true; } catch { return false; }
        },
        async keys() { return []; },
      };
    },
  };
}
