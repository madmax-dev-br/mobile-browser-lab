// Bootstrap for nested Web Workers spawned by worker.mjs (compiler-worker.mjs, guest-thread-worker.mjs,
// inflate-worker.mjs, scan-worker.mjs) inside Node's worker_threads.
import { parentPort, workerData } from 'node:worker_threads';

const parsed = new URL(workerData.workerURL);
globalThis.self = globalThis;
globalThis.crossOriginIsolated = workerData.crossOriginIsolated === true;
globalThis.location = { href: parsed.href, origin: parsed.origin, protocol: parsed.protocol, pathname: parsed.pathname, search: parsed.search, hash: parsed.hash };
const listeners = new Map();
globalThis.addEventListener = (type, fn) => { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(fn); };
globalThis.removeEventListener = (type, fn) => listeners.get(type)?.delete(fn);
globalThis.postMessage = (data, transfer) => parentPort.postMessage(
  data,
  Array.isArray(transfer) ? transfer.filter((x) => x instanceof ArrayBuffer || (typeof MessagePort !== 'undefined' && x instanceof MessagePort)) : undefined,
);
globalThis.close = () => process.exit(0);

const deliver = (data) => {
  const event = { data };
  try { globalThis.onmessage?.(event); } catch (error) { parentPort.postMessage({ __nestedError: String(error?.stack ?? error) }); }
  for (const fn of listeners.get('message') ?? []) fn(event);
};

let early = [];
parentPort.on('message', (data) => { if (early) early.push(data); else deliver(data); });
await import(parsed.href.split('?')[0]);
const queued = early; early = null;
for (const data of queued) deliver(data);
