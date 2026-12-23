// The app's data container, persisted per bundle id in IndexedDB (same origin, used by the Worker and by the page's Container panel). A snapshot is what the engine's libsystem/container.js
// gives and takes: { "<absolute path>": { dir, mode, mtime, data: Uint8Array } } for everything under the app's HOME (UserDefaults plist, Documents, Library, tmp is cleared: /tmp is not kept).
// treeOf() turns a snapshot into the tree the Container panel shows (plists parsed to values).
import { parsePlist } from '../../ios/plist.mjs';

const DB = 'ios-lab-containers', STORE = 'containers';
/** The stored format of the containers, the key-value stores and the per-app system stores (permissions, notification state, keychain). Records without a `fmt:<id>` entry are format 1 (the first builds): repaired on load,
 *  never trusted as they are; a record written by a NEWER copy of the lab (format above this) is left untouched and not used, by name. Bump when a stored shape changes. */
export const FORMAT = 2;
/** Whether the browser let this page use IndexedDB at all (private windows and denied storage do not): { ok, error }. Everything below then answers "nothing stored" and a save is dropped, by name in `notes`. */
export const storageStatus = { ok: true, error: null };
let dbp = null;
const open = () => {
  dbp ??= new Promise((resolve, reject) => {
    try {
      const r = indexedDB.open(DB, 1);
      r.onupgradeneeded = () => r.result.createObjectStore(STORE);
      r.onsuccess = () => {
        const db = r.result;
        db.onversionchange = () => { db.close(); dbp = null; };
        db.onclose = () => { dbp = null; };
        resolve(db);
      };
      r.onerror = () => { dbp = null; reject(r.error); };
      r.onblocked = () => { dbp = null; reject(new Error('IndexedDB is blocked by another tab')); };
    } catch (error) { dbp = null; reject(error); }
  });
  return dbp;
};
const tx = async (mode, fn) => {
  try {
    const db = await open();
    return await new Promise((resolve, reject) => {
      const t = db.transaction(STORE, mode), req = fn(t.objectStore(STORE));
      t.oncomplete = () => resolve(req && typeof req === 'object' && 'result' in req ? req.result : req);
      t.onerror = () => reject(t.error); t.onabort = () => reject(t.error ?? new Error('aborted'));
    });
  } catch (error) { dbp = null; storageStatus.ok = false; storageStatus.error = `${error?.name ?? 'Error'}: ${error?.message ?? error}`; throw error; }
};

const isObject = (v) => v && typeof v === 'object' && !Array.isArray(v);
const toBytes = (v) => (v instanceof Uint8Array ? v : v instanceof ArrayBuffer ? new Uint8Array(v) : ArrayBuffer.isView(v) ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength) : Array.isArray(v) && v.every((x) => Number.isInteger(x) && x >= 0 && x < 256) ? Uint8Array.from(v) : null);
async function formatOf(bundleId) { try { return (await tx('readonly', (s) => s.get(`fmt:${bundleId}`))) ?? 1; } catch { return FORMAT; } }
const stamp = (s, bundleId) => s.put(FORMAT, `fmt:${bundleId}`);

/** A container snapshot as stored by any build -> { snapshot, notes }: every entry repaired (data as bytes, mode, mtime) or dropped by name; a non-snapshot is discarded by name. */
export function normalizeSnapshot(raw) {
  const notes = []; if (raw === null || raw === undefined) return { snapshot: null, notes };
  if (!isObject(raw)) return { snapshot: null, notes: [`the stored container is not a snapshot (${Array.isArray(raw) ? 'an array' : typeof raw}): discarded`] };
  const out = {}; let repaired = 0, dropped = 0;
  for (const [path, e] of Object.entries(raw)) {
    if (!path.startsWith('/') || !isObject(e)) { dropped++; continue; }
    if (e.dir) { out[path] = { dir: true, mode: Number.isInteger(e.mode) ? e.mode : 0o755, mtime: Number.isFinite(e.mtime) ? e.mtime : 0 }; if (!Number.isInteger(e.mode) || !Number.isFinite(e.mtime)) repaired++; continue; }
    const data = toBytes(e.data); if (!data) { dropped++; continue; }
    if (!(e.data instanceof Uint8Array) || !Number.isInteger(e.mode) || !Number.isFinite(e.mtime)) repaired++;
    out[path] = { ...e, dir: false, mode: Number.isInteger(e.mode) ? e.mode : 0o644, mtime: Number.isFinite(e.mtime) ? e.mtime : 0, data };
  }
  if (repaired) notes.push(`${repaired} stored container entries were in an older shape and repaired`); if (dropped) notes.push(`${dropped} stored container entries could not be read and were dropped`);
  return { snapshot: Object.keys(out).length ? out : null, notes };
}
export function preloadContainerDB() {
  if (typeof indexedDB !== 'undefined') open().catch(() => {});
}
export async function loadAllForLaunch(bundleId) {
  let fmt = 1, rawKV, rawSys, rawCont;
  try {
    await tx('readonly', (s) => {
      const rFmt = s.get(`fmt:${bundleId}`), rKV = s.get(`kv:${bundleId}`), rSys = s.get(`sys:${bundleId}`), rCont = s.get(bundleId);
      rFmt.onsuccess = () => { fmt = rFmt.result ?? 1; };
      rKV.onsuccess = () => { rawKV = rKV.result; };
      rSys.onsuccess = () => { rawSys = rSys.result; };
      rCont.onsuccess = () => { rawCont = rCont.result; };
    });
  } catch {
    return {
      kv: {},
      sys: { system: emptySystem(), notes: [] },
      container: { snapshot: null, notes: [`app data storage is unavailable (${storageStatus.error}): nothing is restored and nothing of this run is kept`] },
    };
  }
  const kv = isObject(rawKV) ? Object.fromEntries(Object.entries(rawKV).filter(([, v]) => typeof v === 'string')) : {};
  if (fmt > FORMAT) {
    return {
      kv,
      sys: { system: emptySystem(), notes: [`the stored permissions and keychain were written by a newer copy of the lab (format ${fmt}): not used`], newer: true },
      container: { snapshot: null, notes: [`the stored container was written by a newer copy of the lab (format ${fmt}, this copy reads ${FORMAT}): not used and not overwritten; reload the page`], newer: true },
    };
  }
  const sys = normalizeSystem(rawSys);
  const container = normalizeSnapshot(rawCont ?? null);
  if (fmt < FORMAT && rawCont) container.notes.unshift(`the stored container is in format ${fmt} (this copy writes ${FORMAT}): read as it is, rewritten in the new format at the end of the run`);
  return { kv, sys, container };
}

/** The app's stored container: { snapshot, notes } (notes: what was repaired, dropped or refused, by name). */
export async function loadContainerChecked(bundleId) {
  const fmt = await formatOf(bundleId); if (fmt > FORMAT) return { snapshot: null, notes: [`the stored container was written by a newer copy of the lab (format ${fmt}, this copy reads ${FORMAT}): not used and not overwritten; reload the page`], newer: true };
  let raw = null; try { raw = (await tx('readonly', (s) => s.get(bundleId))) ?? null; } catch { return { snapshot: null, notes: [`app data storage is unavailable (${storageStatus.error}): nothing is restored and nothing of this run is kept`] }; }
  const r = normalizeSnapshot(raw); if (fmt < FORMAT && raw) r.notes.unshift(`the stored container is in format ${fmt} (this copy writes ${FORMAT}): read as it is, rewritten in the new format at the end of the run`); return r;
}
export async function loadContainer(bundleId) { return (await loadContainerChecked(bundleId)).snapshot; }
export async function saveContainer(bundleId, snapshot) { if ((await formatOf(bundleId)) > FORMAT) return; await tx('readwrite', (s) => { s.put(snapshot, bundleId); return stamp(s, bundleId); }); }
export async function deleteContainer(bundleId) { try { await tx('readwrite', (s) => { s.delete(bundleId); s.delete(`sys:${bundleId}`); s.delete(`fmt:${bundleId}`); return s.delete(`kv:${bundleId}`); }); return true; } catch { return false; } }
// SwiftUI's @AppStorage goes through the host's key-value store (swiftui_host_kv_*), not NSUserDefaults: it is kept beside the container, per bundle id, as { key: string value }
export async function loadKV(bundleId) { try { const raw = await tx('readonly', (s) => s.get(`kv:${bundleId}`)); if (!isObject(raw)) return {}; return Object.fromEntries(Object.entries(raw).filter(([, v]) => typeof v === 'string')); } catch { return {}; } }
export async function saveKV(bundleId, kv) { if ((await formatOf(bundleId)) > FORMAT) return; await tx('readwrite', (s) => { s.put(kv, `kv:${bundleId}`); return stamp(s, bundleId); }); }
// What the device keeps for an app OUTSIDE its container (services/HOST-CONTRACT.md, security/HOST-CONTRACT.md): the person's permission choices ({ service: code | { code, options } }), the system's state for the app
// ({ key: text }: pending and delivered notifications) and the keychain (bytes). Kept beside the container, per bundle id, and removed with the app's data.
export const emptySystem = () => ({ permissions: {}, state: {}, keychain: null });
/** A stored system record of any build -> { system, notes }: a field of the wrong shape is discarded by name, never trusted. */
export function normalizeSystem(raw) {
  const notes = [], out = emptySystem(); if (raw === null || raw === undefined) return { system: out, notes };
  if (!isObject(raw)) return { system: out, notes: ['the stored system record is not an object: discarded'] };
  if (isObject(raw.permissions)) { for (const [k, v] of Object.entries(raw.permissions)) { if (Number.isInteger(v) || (isObject(v) && Number.isInteger(v.code))) out.permissions[k] = v; else notes.push(`stored permission choice for ${k} has an unknown shape: discarded`); } } else if (raw.permissions !== undefined) notes.push('stored permission choices are not an object: discarded');
  if (isObject(raw.state)) { for (const [k, v] of Object.entries(raw.state)) { if (typeof v === 'string') out.state[k] = v; else notes.push(`stored system state ${k} is not text: discarded`); } } else if (raw.state !== undefined) notes.push('stored system state is not an object: discarded');
  if (raw.keychain !== null && raw.keychain !== undefined) { const b = toBytes(raw.keychain); if (b) out.keychain = b; else notes.push('the stored keychain is not bytes: discarded'); }
  return { system: out, notes };
}
export async function loadSystemChecked(bundleId) {
  const fmt = await formatOf(bundleId); if (fmt > FORMAT) return { system: emptySystem(), notes: [`the stored permissions and keychain were written by a newer copy of the lab (format ${fmt}): not used`], newer: true };
  try { return normalizeSystem(await tx('readonly', (s) => s.get(`sys:${bundleId}`))); } catch { return { system: emptySystem(), notes: [] }; }
}
export async function loadSystem(bundleId) { return (await loadSystemChecked(bundleId)).system; }
export async function saveSystem(bundleId, system) { if ((await formatOf(bundleId)) > FORMAT) return; await tx('readwrite', (s) => { s.put(system, `sys:${bundleId}`); return stamp(s, bundleId); }); }
/** The tree node the Container panel shows for the host key-value store. */
export const kvNode = (kv) => (Object.keys(kv ?? {}).length ? [{ name: 'AppStorage (host key-value store)', children: Object.entries(kv).map(([k, v]) => ({ name: k, value: v })) }] : []);

/** The snapshot without /tmp (tmp is cleared between runs), or null when nothing is left. */
export function persistable(snapshot, home) {
  const out = {}; let n = 0; for (const [p, e] of Object.entries(snapshot ?? {})) if ((p === home || p.startsWith(`${home}/`)) && !p.startsWith(`${home}/tmp/`)) { out[p] = e; n++; }   // tmp is cleared between runs
  return n ? out : null;
}

/** [{ name, path, size?, children?, value? }] of the container below `home`; plist files carry their parsed value. */
export function treeOf(snapshot, home) {
  const root = { name: 'Container', path: home, children: [] }, byPath = new Map([[home, root]]);
  const entries = Object.entries(snapshot ?? {}).filter(([p]) => p.startsWith(`${home}/`)).sort(([a], [b]) => a.localeCompare(b));
  for (const [p, e] of entries) {
    const parent = byPath.get(p.slice(0, p.lastIndexOf('/'))) ?? root, node = { name: p.slice(p.lastIndexOf('/') + 1), path: p };
    if (e.dir) { node.children = []; byPath.set(p, node); } else { node.size = e.data?.length ?? 0; if (/\.plist$/.test(p) && e.data?.length) { try { node.value = JSON.parse(JSON.stringify(parsePlist(e.data), (k, v) => (v instanceof Uint8Array ? `<${v.length} bytes>` : v))); } catch { /* not a plist the page reads */ } } }
    parent.children.push(node);
  }
  return root.children;
}
