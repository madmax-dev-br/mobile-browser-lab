// In-memory POSIX-like filesystem for the browser VM's single virtual Android process.
//
// The tree models the paths an app can observe on a stock device for its own package: /data/user/0/<pkg>/{files,cache,...}
// (also reachable as /data/data/<pkg>), /storage/emulated/0 (also /sdcard), /data/app/<pkg>-*/ (read-only APK location),
// /system (directories only; no su or vendor binaries exist). Nothing is copied from the host machine: every byte is
// created by the running app. `snapshot()`/`restore()` give an IndexedDB-ready, JSON-friendly serialization.
//
// Path rules follow java.io.UnixFileSystem.normalize: collapse duplicate '/', drop a trailing '/'. Canonicalization resolves
// '.', '..' and the /data/data -> /data/user/0 and /sdcard -> /storage/emulated/0 aliases.

/**
 * The standard public directories of the primary external volume (android.os.Environment.DIRECTORY_*, AOSP android-13.0.0_r1): vold/MediaProvider create them for user 0 on a real device, so they exist
 * before any app runs and Environment.getExternalStoragePublicDirectory(type) returns a directory that is already there.
 *
 * Modelled: Android 11+ scoped storage over FUSE, seen through the File API by an app without any storage permission. The app may create directories and files in these directories (and below them) and
 * read, overwrite, rename and delete what it created: the virtual device runs one app, so every file in the tree was created by it, and it "owns" all of them (mode 0660 files, 0775 directories as FUSE
 * reports them). Writes under Android/data/<pkg> (the app-specific external dir, persisted by src/app-data-store.js) behave the same.
 * Not modelled: files owned by other apps (there are none: the volume starts with only these empty directories, so the "cannot read another app's files in Download/Documents without READ_MEDIA_*"
 * rule never has a file to hide), MediaStore indexing and the media-collection permission checks (a file written here is not visible through MediaStore queries), per-file owner UIDs, quotas and case
 * folding. The shared volume is never persisted across page reloads (only the app-specific dirs are), as before.
 * Files of another owner: the files the page attaches to the device (src/shared-storage-host.js) are placed here by that host, read-only, and only while the app's media permission
 * covers them; MediaStore queries over them are answered by the same host.
 */
export const PUBLIC_DIRECTORIES = Object.freeze(['Alarms', 'Audiobooks', 'DCIM', 'Documents', 'Download', 'Movies', 'Music', 'Notifications', 'Pictures', 'Podcasts', 'Recordings', 'Ringtones', 'Screenshots']);

const ALIASES = (pkg) => [['/data/data/', '/data/user/0/'], ['/sdcard', '/storage/emulated/0'], ['/storage/self/primary', '/storage/emulated/0'], ['/mnt/sdcard', '/storage/emulated/0']];

export function normalizePath(path) {
  let out = '', previous = '';
  for (const char of path) { if (char === '/' && previous === '/') continue; out += char; previous = char; }
  return out.length > 1 && out.endsWith('/') ? out.slice(0, -1) : out;
}

export class VirtualFileSystem {
  constructor({ packageName = 'app', now = () => Date.now(), codePath = null } = {}) {
    this.packageName = packageName; this.now = now; this.nodes = new Map(); this.observers = new Set(); this.lazyDirs = null; this.codePath = codePath ?? `/data/app/~~apkweb/${packageName}-1`;
    this.readOnly = new Set([this.codePath, '/system']);
    for (const dir of ['/', '/data', '/data/user', '/data/user/0', `/data/user/0/${packageName}`, `/data/user/0/${packageName}/cache`, `/data/user/0/${packageName}/code_cache`, '/data/app', this.codePath, '/data/local', '/data/local/tmp',
      '/storage', '/storage/emulated', '/storage/emulated/0', '/storage/emulated/0/Android', '/storage/emulated/0/Android/data', `/storage/emulated/0/Android/data/${packageName}`,
      '/system', '/system/bin', '/system/lib64', '/system/etc', '/system/fonts', '/proc']) this.put(dir, this.directory());
    for (const name of PUBLIC_DIRECTORIES) { const dir = this.directory(); dir.mode = 0o775; this.put(`/storage/emulated/0/${name}`, dir); }   // see PUBLIC_DIRECTORIES: the app owns what it creates here
    // /proc, /dev and /sys: the entries src/procfs.js installs (the app's own process, selinuxfs); nothing else backs them.
  }
  /** Mounts immutable bytes (zero-copy) at path, e.g. the installed APK at <codePath>/base.apk. */
  /** Stores a node under its canonical path; the node remembers it (inotify events name the node, and a rename updates it). */
  put(path, node) { node.path = path; this.nodes.set(path, node); return node; }
  /** inotify-style change notification (src/inotify.js): `mask` is an IN_* bit set, `node` the node it happened to and `{ child, self }` which watches see it: a watch on the node itself, a watch on its
   *  parent directory (with the entry name), or both (a modification, an open or a close). */
  notify(mask, node, { child = true, self = true, cookie = 0, path = node.path, parent = null } = {}) {
    if (!this.observers.size) return;
    const directory = parent ?? this.nodes.get(this.parentOf(path)) ?? null, name = path.slice(path.lastIndexOf('/') + 1);
    for (const observer of this.observers) observer({ mask: mask | (node.type === 'dir' ? 0x40000000 : 0), node, parent: directory, name, cookie, child, self });
  }
  mount(path, bytes) { this.put(path, { type: 'file', buf: bytes, size: bytes.length, mtime: this.now(), mode: 0o644, mounted: true }); }
  /** Mounts a file whose bytes are read (`read()`, once) the first time something reads them: stat and directory listings see `size` and read nothing, as the files a package
   *  manager leaves inside the APK on a device (the native libraries of an app that does not extract them) cost nothing until they are opened. `buf` is not enumerable, so a walk
   *  over the VM's host state (the collector's root walk) does not read the file either. */
  mountLazy(path, size, read) {
    let data = null; const node = { type: 'file', size, mtime: this.now(), mode: 0o644, mounted: true };
    Object.defineProperty(node, 'buf', { enumerable: false, configurable: true, get() { if (data === null) { data = read(); node.size = data.length; } return data; }, set(bytes) { data = bytes; } });
    this.put(path, node);
  }
  directory() { return { type: 'dir', mtime: this.now(), mode: 0o771 }; }
  canonical(path) {
    const absolute = path.startsWith('/') ? path : '/' + path, parts = [];
    for (const part of absolute.split('/')) { if (!part || part === '.') continue; if (part === '..') parts.pop(); else parts.push(part); }
    let resolved = '/' + parts.join('/');
    for (const [from, to] of ALIASES(this.packageName)) {
      const bare = from.endsWith('/') ? from.slice(0, -1) : from;
      if (resolved === bare || resolved.startsWith(bare + '/')) { resolved = (to.endsWith('/') ? to.slice(0, -1) : to) + resolved.slice(bare.length); break; }
    }
    return resolved;
  }
  parentOf(path) { const index = path.lastIndexOf('/'); return index <= 0 ? '/' : path.slice(0, index); }
  // A kernel-generated file (procfs, src/procfs.js) has `generate`: its bytes are made when it is opened or read, and stat reports size 0, as the kernel does for /proc files.
  // `denyOpen` is an error name for a file that exists (stat works) but that the app's SELinux domain may not open (selinuxfs: getattr only).
  stat(path) { const node = this.node(path); return node ? { type: node.type, size: node.type === 'file' && !node.generate ? node.size : 0, mtime: node.mtime, mode: node.mode } : null; }
  refresh(node) { if (node?.generate) { const bytes = node.generate(); node.buf = bytes; node.size = bytes.length; node.mtime = this.now(); } return node; }
  denied(path) { return this.node(path)?.denyOpen ?? null; }
  /** Registers a directory whose children are populated lazily on first lookup or listing under `dirPath`. */
  registerLazyDir(dirPath, populate) {
    (this.lazyDirs ??= new Map()).set(dirPath, populate);
  }
  materializeLazy(p) {
    const lazy = this.lazyDirs;
    if (lazy === null || lazy.size === 0) return;
    for (const [dir, populate] of lazy) {
      if (p === dir || p.startsWith(dir + '/')) {
        lazy.delete(dir);
        populate();
        if (lazy.size === 0) break;
      }
    }
  }
  /** The node at `path`, following symbolic links (`type: 'link'`, `target`: the image's /system/bin links, /proc/mounts, links the device's programs make). */
  node(path) {
    let p = this.canonical(path);
    if (this.lazyDirs !== null) this.materializeLazy(p);
    let node = this.nodes.get(p) ?? this.procNode(p);
    for (let hops = 0; node?.type === 'link' && hops < 40; hops++) { p = this.canonical(node.target.startsWith('/') ? node.target : `${this.parentOf(p)}/${node.target}`); if (this.lazyDirs !== null) this.materializeLazy(p); node = this.nodes.get(p) ?? this.procNode(p); }
    return node?.type === 'link' ? null : node;
  }
  /** The node at `path` itself, a symbolic link included (lstat, readlink). */
  lnode(path) { const p = this.canonical(path); if (this.lazyDirs !== null) this.materializeLazy(p); return this.nodes.get(p) ?? this.procNode(p); }
  /**
   * A node of the app's /proc (src/procfs.js, the model the ARM64 libc reads too): a generated file, a directory, or for a link (fd/<n>) the node of the file it names
   * (an unlinked one included: its descriptor keeps it). /proc/self/mem and anything the model does not have are null here (ENOENT for Java).
   */
  procNode(p) {
    if (!this.procfs || !p.startsWith('/proc/')) return null;
    const entry = this.procfs.lookup(p); if (!entry) return this.procfs.kernel?.javaProcNode(p) ?? null;   // another process of the app's uid (src/process-kernel.js)
    if (entry.dir) return { type: 'dir', mode: 0o555, mtime: this.now(), procNames: entry.dir, path: p };
    if (entry.file) return { type: 'file', buf: new Uint8Array(0), size: 0, mtime: this.now(), mode: 0o444, generate: entry.file, path: p };
    if (entry.link) { const target = entry.link.node ?? this.nodes.get(this.canonical(entry.link.path)); if (target) return target; const bytes = entry.link.bytes?.(); return bytes ? { type: 'file', buf: bytes, size: bytes.length, mtime: this.now(), mode: 0o444, path: entry.link.path } : null; }
    return null;
  }
  isReadOnly(path) { const p = this.canonical(path); return [...this.readOnly].some(root => p === root || p.startsWith(root + '/')); }
  /** Returns 'ok' or a POSIX-style error name: ENOENT, EEXIST, ENOTDIR, EISDIR, EACCES. */
  mkdir(path) {
    const p = this.canonical(path); if (this.lazyDirs !== null) this.materializeLazy(p); if (this.nodes.has(p)) return 'EEXIST';
    const parent = this.nodes.get(this.parentOf(p)); if (!parent) return 'ENOENT'; if (parent.type !== 'dir') return 'ENOTDIR';
    if (this.isReadOnly(p)) return 'EACCES';
    const created = this.put(p, this.directory()); parent.mtime = this.now(); this.notify(0x100, created, { self: false }); return 'ok';   // IN_CREATE | IN_ISDIR
  }
  mkdirs(path) {
    const p = this.canonical(path); const chain = []; let cursor = p;
    while (!this.nodes.has(cursor)) { chain.unshift(cursor); cursor = this.parentOf(cursor); }
    if (this.nodes.get(cursor).type !== 'dir') return 'ENOTDIR';
    for (const dir of chain) { const result = this.mkdir(dir); if (result !== 'ok') return result; }
    return chain.length ? 'ok' : 'EEXIST';
  }
  createFile(path) {
    const p = this.canonical(path); if (this.lazyDirs !== null) this.materializeLazy(p); if (this.nodes.has(p)) return 'EEXIST';
    const parent = this.nodes.get(this.parentOf(p)); if (!parent) return 'ENOENT'; if (parent.type !== 'dir') return 'ENOTDIR'; if (this.isReadOnly(p)) return 'EACCES';
    const created = this.put(p, { type: 'file', buf: new Uint8Array(0), size: 0, mtime: this.now(), mode: 0o660 }); parent.mtime = this.now(); this.notify(0x100, created, { self: false }); return 'ok';   // IN_CREATE
  }
  list(path) {
    const p = this.canonical(path), node = this.node(p); if (!node) return null; if (node.type !== 'dir') return null;
    if (node.procNames) return [...node.procNames];
    if (p === '/proc' && this.procfs) return [...new Set([...this.procfs.rootNames(), ...this.#children(p)])];   // hidepid: the processes of the app's uid only
    return this.#children(p);
  }
  #children(p) {
    const prefix = p === '/' ? '/' : p + '/', names = [];
    for (const key of this.nodes.keys()) if (key !== p && key.startsWith(prefix) && !key.slice(prefix.length).includes('/')) names.push(key.slice(prefix.length));
    return names;
  }
  delete(path) {
    const p = this.canonical(path); if (this.lazyDirs !== null) this.materializeLazy(p); const node = this.nodes.get(p); if (!node) return 'ENOENT'; if (p === '/' || this.isReadOnly(p)) return 'EACCES';
    if (node.type === 'dir' && this.list(p).length) return 'ENOTEMPTY';
    const parentNode = this.nodes.get(this.parentOf(p)); this.nodes.delete(p); if (parentNode) parentNode.mtime = this.now();
    this.notify(0x200, node, { self: false, path: p, parent: parentNode });   // IN_DELETE for the watches on the directory
    this.notify(0x400, node, { child: false, path: p, parent: parentNode });  // IN_DELETE_SELF for the watches on the node (they are then removed: IN_IGNORED)
    return 'ok';
  }
  rename(from, to) {
    const a = this.canonical(from), b = this.canonical(to); if (this.lazyDirs !== null) { this.materializeLazy(a); this.materializeLazy(b); } const node = this.nodes.get(a); if (!node) return 'ENOENT';
    if (this.isReadOnly(a) || this.isReadOnly(b)) return 'EACCES'; if (a === b) return 'ok';
    const parent = this.nodes.get(this.parentOf(b)); if (!parent || parent.type !== 'dir') return 'ENOENT';
    const target = this.nodes.get(b); if (target && (target.type === 'dir' ? this.list(b).length : false)) return 'ENOTEMPTY';
    if (node.type === 'dir' && b.startsWith(a + '/')) return 'EINVAL';
    const moved = [];
    for (const key of [...this.nodes.keys()]) if (key === a || key.startsWith(a + '/')) moved.push(key);
    const cookie = this.nextCookie = (this.nextCookie ?? 0) + 1, fromParent = this.nodes.get(this.parentOf(a)), replaced = target ?? null;
    for (const key of moved) { const value = this.nodes.get(key); this.nodes.delete(key); this.put(b + key.slice(a.length), value); }
    if (replaced) this.notify(0x200, replaced, { self: false, path: b, parent });                                  // the node renamed over is deleted
    this.notify(0x40, node, { self: false, cookie, path: a, parent: fromParent });                                      // IN_MOVED_FROM
    this.notify(0x80, node, { self: false, cookie, path: b, parent });                                                  // IN_MOVED_TO
    this.notify(0x800, node, { child: false, path: b });                                                                  // IN_MOVE_SELF
    return 'ok';
  }
  /** Ensures a regular file at path exists (creating when `create`), truncating when `truncate`. Returns the node or an error name. */
  open(path, { create = false, truncate = false, write = false } = {}) {
    const p = this.canonical(path); let node = this.node(p);
    if (!node) { if (!create) return 'ENOENT'; const result = this.createFile(p); if (result !== 'ok') return result; node = this.nodes.get(p); }
    if (node.type === 'dir') return 'EISDIR';
    if (node.denyOpen) return node.denyOpen;
    if (write && (this.isReadOnly(p) || node.generate)) return 'EACCES';
    this.refresh(node);
    if (truncate) { node.size = 0; node.mtime = this.now(); node.rev = (node.rev ?? 0) + 1; this.notify(0x2, node); }   // IN_MODIFY
    return node;
  }
  readAt(node, position, target, offset, length) {
    if (position >= node.size) return -1;
    const count = Math.min(length, node.size - position); target.set(node.buf.subarray(position, position + count), offset); if (this.observers.size && node.path) this.notify(0x1, node); return count;   // IN_ACCESS
  }
  writeAt(node, position, source, offset, length) {
    const end = position + length;
    if (end > 256 * 1024 * 1024) throw new RangeError('Virtual filesystem file size limit (256 MiB) exceeded');
    if (end > node.buf.length) { const grown = new Uint8Array(Math.max(end, node.buf.length * 2, 64)); grown.set(node.buf.subarray(0, node.size)); node.buf = grown; }
    if (position > node.size) node.buf.fill(0, node.size, position);
    node.buf.set(source.subarray(offset, offset + length), position); node.size = Math.max(node.size, end); node.mtime = this.now(); node.rev = (node.rev ?? 0) + 1; if (this.observers.size && node.path) this.notify(0x2, node); return length;   // `rev` lets src/app-data-store.js see a change made within the same millisecond
  }
  bytes(path) { const node = this.refresh(this.node(path)); return node?.type === 'file' ? node.buf.slice(0, node.size) : null; }
  setBytes(path, bytes) { const node = this.open(path, { create: true, truncate: true, write: true }); if (typeof node === 'string') return node; this.writeAt(node, 0, bytes, 0, bytes.length); return 'ok'; }
  snapshot() {
    const out = [];
    for (const [path, node] of this.nodes) if (node.mounted) continue; else if (!path.startsWith('/data/app') && node.type === 'file') out.push({ path, mtime: node.mtime, mode: node.mode, data: Array.from(node.buf.subarray(0, node.size)) });
    else if (node.type === 'dir') out.push({ path, dir: true, mtime: node.mtime, mode: node.mode });
    return { version: 1, packageName: this.packageName, entries: out };
  }
  restore(snapshot) {
    if (snapshot?.version !== 1 || snapshot.packageName !== this.packageName) throw new Error('Incompatible filesystem snapshot');
    for (const entry of snapshot.entries) {
      if (entry.dir) { if (!this.nodes.has(entry.path)) this.put(entry.path, { type: 'dir', mtime: entry.mtime, mode: entry.mode }); }
      else this.put(entry.path, { type: 'file', buf: Uint8Array.from(entry.data), size: entry.data.length, mtime: entry.mtime, mode: entry.mode });
    }
  }
}
