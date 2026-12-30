// Bootstrap of one iOS binary engine session inside a Node worker_threads Worker.
// Runs the lab's unmodified browser Worker (page/engines/binary/worker.mjs) with Web Worker globals:
//   - self, location (preserving ?engine-query params), navigator, postMessage, onmessage, addEventListener
//   - fetch() & synchronous XMLHttpRequest for file: URLs inside pageDir (system image, manifests, tcache, cg-raster.wasm);
//     any other file: URL is refused; http(s) requests pass through net-guard.mjs (RUNNER_ALLOW_PRIVATE_NETWORK)
//   - nested globalThis.Worker backed by worker_threads via nested-worker.mjs (compiler-worker, guest-thread-worker, inflate-worker, scan-worker)
//   - CanvasKit WebAssembly OffscreenCanvas + FontFace + self.fonts for real FreeType/Skia text metrics & custom .ipa fonts (zero Chromium)
//   - optional file-backed IndexedDB shim (container-store.mjs) and file-backed Cache API shim (tcache-browser.js)
// Node worker_threads bootstrap for the unmodified browser engine Worker.
import { Worker as NodeWorker, parentPort, workerData } from 'node:worker_threads';
import { readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { createGuardedFetch } from './net-guard.mjs';
import { loadCanvasKit, createCanvasKitEnv } from './canvaskit-2d.mjs';

const pageRoot = path.resolve(workerData.pageDir) + path.sep;
const parsedUrl = new URL(workerData.workerURL);
const NESTED_WORKER_URL = new URL('./nested-worker.mjs', import.meta.url);

const TYPES = {
  '.wasm': 'application/wasm',
  '.json': 'application/json',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.gz': 'application/gzip',
  '.br': 'application/octet-stream',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.tcache': 'application/octet-stream',
  '.dylib': 'application/octet-stream',
};

const insidePage = (url) => {
  try {
    const file = path.resolve(fileURLToPath(url));
    return file.startsWith(pageRoot) ? file : null;
  } catch {
    return null;
  }
};

// ---- Web Worker location & navigator globals ----
globalThis.self = globalThis;
globalThis.location = {
  href: parsedUrl.href,
  origin: parsedUrl.origin,
  protocol: parsedUrl.protocol,
  pathname: parsedUrl.pathname,
  search: parsedUrl.search,
  hash: parsedUrl.hash,
};
globalThis.crossOriginIsolated = workerData.crossOriginIsolated === true;

const hwConcurrency = Math.max(1, os.availableParallelism ? os.availableParallelism() : os.cpus().length);
const navProps = {
  hardwareConcurrency: hwConcurrency,
  onLine: true,
  ...(Number.isFinite(workerData.deviceMemory) ? { deviceMemory: workerData.deviceMemory } : {}),
};
if (globalThis.navigator) {
  for (const [k, v] of Object.entries(navProps)) {
    try { Object.defineProperty(globalThis.navigator, k, { value: v, configurable: true, enumerable: true }); } catch { /* ignore */ }
  }
} else {
  globalThis.navigator = navProps;
}

// ---- fetch() for file: assets inside pageDir + guarded http(s) ----
const allowPrivateNetwork = workerData.allowPrivateNetwork === true;
const nodeFetch = globalThis.fetch;
const guardedFetch = createGuardedFetch(nodeFetch, { allowPrivate: allowPrivateNetwork });

globalThis.fetch = async (input, init) => {
  const text = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url ?? String(input);
  const url = new URL(text);
  if (url.protocol === 'file:') {
    const file = insidePage(url);
    if (!file) return new Response(null, { status: 403, statusText: 'outside the runtime directory' });
    try {
      const method = String(init?.method ?? 'GET').toUpperCase();
      const bytes = await readFile(file);
      const headers = { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream', 'content-length': String(bytes.length) };
      if (method === 'HEAD') return new Response(null, { status: 200, headers });
      return new Response(bytes, { status: 200, headers });
    } catch {
      return new Response(null, { status: 404 });
    }
  }
  return url.protocol === 'http:' || url.protocol === 'https:' ? guardedFetch(input, init) : nodeFetch(input, init);
};

// ---- Synchronous XMLHttpRequest for on-demand system-image file: reads (sysimage.mjs) ----
globalThis.XMLHttpRequest = class XMLHttpRequest {
  constructor() {
    this.status = 0;
    this.response = null;
    this.responseText = '';
    this.responseType = '';
    this.readyState = 0;
  }
  open(method, url, async = true) {
    if (async !== false) throw new Error('Only synchronous XMLHttpRequest for bundle assets is available in the Node Worker');
    this.url = new URL(String(url));
    this.method = method;
    this.readyState = 1;
  }
  overrideMimeType() {}
  setRequestHeader() {}
  send() {
    const file = this.url.protocol === 'file:' ? insidePage(this.url) : null;
    if (!file) { this.status = 403; this.readyState = 4; return; }
    try {
      const bytes = readFileSync(file);
      this.status = 200;
      if (this.responseType === 'arraybuffer') {
        this.response = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      } else {
        this.responseText = bytes.toString('utf8');
        this.response = this.responseText;
      }
    } catch {
      this.status = 404;
      this.response = null;
    }
    this.readyState = 4;
  }
};

// ---- Nested Web Worker shim over worker_threads (compiler-worker, guest-thread-worker, inflate-worker, scan-worker) ----
globalThis.Worker = class NodeWebWorker {
  constructor(url, options = {}) {
    const href = url instanceof URL ? url.href : String(url);
    const resolved = new URL(href, parsedUrl);
    const file = resolved.protocol === 'file:' ? insidePage(resolved) : null;
    if (!file) throw new Error(`Refused nested Worker outside runtime directory: ${resolved.href}`);
    this.onmessage = null;
    this.onerror = null;
    this._listeners = new Map();
    this._thread = new NodeWorker(NESTED_WORKER_URL, {
      workerData: {
        workerURL: resolved.href,
        crossOriginIsolated: workerData.crossOriginIsolated === true,
      },
      execArgv: [],
      name: options.name ?? 'ios-nested-worker',
    });
    this._thread.on('message', (data) => {
      if (data && typeof data === 'object' && '__nestedError' in data) {
        const ev = { message: data.__nestedError };
        this.onerror?.(ev);
        for (const fn of this._listeners.get('error') ?? []) fn(ev);
        return;
      }
      const ev = { data };
      this.onmessage?.(ev);
      for (const fn of this._listeners.get('message') ?? []) fn(ev);
    });
    this._thread.on('error', (err) => {
      const ev = { message: String(err?.message ?? err), error: err };
      this.onerror?.(ev);
      for (const fn of this._listeners.get('error') ?? []) fn(ev);
    });
  }
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    this._listeners.get(type).add(fn);
  }
  removeEventListener(type, fn) { this._listeners.get(type)?.delete(fn); }
  postMessage(data, transfer) {
    const list = Array.isArray(transfer)
      ? transfer.filter((x) => x instanceof ArrayBuffer || (typeof MessagePort !== 'undefined' && x instanceof MessagePort))
      : undefined;
    this._thread.postMessage(data, list);
  }
  terminate() { this._thread.terminate().catch(() => {}); }
};

// ---- Optional file-backed IndexedDB & Cache API shims ----
if (workerData.appDataDir) {
  const { createFileIndexedDB } = await import('./idb-shim.mjs');
  globalThis.indexedDB = createFileIndexedDB(workerData.appDataDir);
}
if (workerData.cacheDir) {
  const { createFileCacheStorage } = await import('./cache-shim.mjs');
  globalThis.caches = createFileCacheStorage(workerData.cacheDir);
}

// ---- CanvasKit WebAssembly OffscreenCanvas + FontFace for real FreeType text metrics inside worker.mjs ----
if (workerData.textMetrics !== 'fake') {
  const ck = await loadCanvasKit(workerData.canvaskitDir);
  const ckEnv = createCanvasKitEnv(ck);
  ckEnv.installGlobals(globalThis);
}

// ---- Message bridge ----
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
  try {
    globalThis.onmessage?.(event);
  } catch (error) {
    parentPort.postMessage({ type: '__fatal', message: String(error?.stack ?? error) });
  }
  for (const fn of listeners.get('message') ?? []) fn(event);
};

let early = [];
parentPort.on('message', (data) => { if (early) early.push(data); else deliver(data); });
await import(parsedUrl.href.split('?')[0]);
const queued = early; early = null;
for (const data of queued) deliver(data);
parentPort.postMessage({ type: '__ready' });
