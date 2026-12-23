// The app's writable file system, with iOS sandbox semantics: the data container (HOME: Documents, Library, Library/Preferences, Library/Caches, tmp) and /tmp
// are writable and hold files and directories the program creates (in memory, with their mode bits and times); the app bundle and the system image are read-only
// (a write, create, chmod, rename or unlink there is EPERM, as the sandbox answers). The embedder can persist the container between runs: launch()'s `container`
// option { load() -> snapshot | null, save(snapshot) }, snapshot = { path: { dir, mode, mtime, data (Uint8Array, files), link (symbolic links: the target) } }.
// Symbolic links (symlink, readlink, lstat) and hard links (link: two names of one node) live in the writable part; every path-taking call resolves the links
// of its path as namei does (the last component too, except for the calls that act on a link itself: lstat, readlink, unlink, rename, remove, lchown).
// The read-only part (the bundle, the system image) has no links of its own: the embedder mounts it with links already followed.
import { APKError } from '../engine/apk-error.js';
import { n, s32, u32, setErrno, E } from './libc.js';
import { tolerate } from './tolerant.js';
import { systemVersionPlist, SYSTEM_VERSION_PLIST, frameworkInfoPlist } from './device.js';
import { FRAMEWORK_BUNDLES } from './framework-bundles.js';

const O = { ACCMODE: 3, APPEND: 8, CREAT: 0x200, TRUNC: 0x400, EXCL: 0x800, DIRECTORY: 0x100000 };
const ENOTEMPTY = 66, EPERM = 1, ELOOP = 62, EXDEV = 18;

export function addContainer(lib, data, ctx) {
  const home = ctx.env?.HOME ?? '/private/var/mobile/Containers/Data/Application/00000000-0000-4000-8000-000000000001';
  const nodes = ctx.scratch;   // stdio.js's map: path -> node (files: { data }, now also { dir: true }); shared so FILE streams and fds see the same files
  let umask = 0o022;
  // file times from the process's wall clock (virtual in a scripted run), kept to the nanosecond as APFS keeps them: mtime/birthtime (seconds) and mtimeNs/birthtimeNs (0 to 999,999,999)
  const nowTime = () => { const ms = ctx.wallMs?.() ?? Date.now(), s = Math.floor(ms / 1000); return { mtime: s, mtimeNs: Math.min(999999999, Math.max(0, Math.floor((ms - s * 1000) * 1e6))) }; };
  const createdTime = () => { const t = nowTime(); return { ...t, birthtime: t.mtime, birthtimeNs: t.mtimeNs }; };
  const stampNode = node => Object.assign(node, nowTime());
  // a fraction out of range is carried into the seconds, as the kernel does (macOS: 5 s + 1e9 ns is 6 s, 5 s - 5 ns is 4.999999995 s)
  const normTime = (s, ns) => { const t = BigInt(s) * 1000000000n + BigInt(ns), q = t / 1000000000n, r = t % 1000000000n, sec = r < 0n ? q - 1n : q; return [Number(sec), Number(t - sec * 1000000000n)]; };
  const setTime = (node, s, ns, clampBirth = true) => {
    const [sec, nsec] = normTime(s, ns); node.mtime = sec; node.mtimeNs = nsec;
    if (clampBirth) { const bs = node.birthtime ?? sec, bns = node.birthtime !== undefined ? (node.birthtimeNs ?? 0) : nsec; if (sec < bs || (sec === bs && nsec < bns)) { node.birthtime = sec; node.birthtimeNs = nsec; } }
  };
  const setBirthTime = (node, s, ns) => { const [sec, nsec] = normTime(s, ns); node.birthtime = sec; node.birthtimeNs = nsec; };
  const stampMtime = node => { const t = nowTime(); setTime(node, t.mtime, t.mtimeNs); };
  ctx.stampNode = stampNode;   // stdio.js: a write through a FILE or fd
  const norm = path => { const out = []; for (const part of path.split('/')) { if (part === '' || part === '.') continue; if (part === '..') out.pop(); else out.push(part); } return '/' + out.join('/'); };
  const lexical = path => norm(path.startsWith('/') ? path : (ctx.cwd ?? '/') + '/' + path);
  // namei: repeated slashes, a trailing slash, '.' and '..', and the symbolic links on the way (MAXSYMLINKS 32, then ELOOP); `follow` false keeps the last
  // component when it is a link. A path that loops resolves to LOOP (the caller answers ELOOP).
  const LOOP = '\0loop';
  // '..' is taken physically, after the links before it (/var/.. is /private, as on a device): the components are split, never collapsed lexically first
  const components = path => (path.startsWith('/') ? path : (ctx.cwd ?? '/') + '/' + path).split('/').filter(x => x && x !== '.');
  const resolve = (path, follow = true) => {
    if (!follow && /\/\.?$/.test(path)) follow = true;   // a trailing slash or /. names the directory a last link leads to (lstat("/var/") is /private/var's)
    let parts = components(path), out = [], hops = 0;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (part === '..') { out.pop(); continue; }
      const node = nodes.get('/' + [...out, part].join('/'));
      if (node?.link !== undefined && (follow || i < parts.length - 1)) {
        if (++hops > 32) return LOOP;
        const target = node.link.startsWith('/') ? node.link : '/' + [...out, node.link].join('/');
        parts = [...components(target), ...parts.slice(i + 1)]; out = []; i = -1; continue;
      }
      out.push(part);
    }
    return '/' + out.join('/');
  };
  const abs = path => resolve(path), noFollow = path => resolve(path, false);
  const loopOr = (p, path, errno) => setErrno(p, path === LOOP ? ELOOP : errno);
  ctx.absPath = abs;   // every path-taking call goes through it
  // the *at functions: a relative path names an entry of the directory `fd` refers to (AT_FDCWD -2: the current directory); an absolute path ignores fd.
  // Returns the path to resolve, or null with errno set (EBADF: not a descriptor; ENOTDIR: not a directory's)
  const AT_FDCWD = -2;
  const rel = (p, fd, pathPtr) => {
    const path = p.readString(pathPtr);
    if (path.startsWith('/') || fd === AT_FDCWD) return path;
    const d = ctx.fds.get(fd); if (!d) { setErrno(p, E.BADF); return null; }
    if (d.kind !== 'dir') { setErrno(p, E.NOTDIR); return null; }
    return path === '' ? d.path : `${d.path}/${path}`;
  };
  ctx.relPath = rel;
  // the root file system's links into /private, as on iOS (and macOS): /var -> private/var, /tmp -> private/tmp, /etc -> private/etc. They are real links of
  // the tree (lstat and readlink see them, every path call resolves through them), part of the read-only system: they cannot be removed or replaced.
  // Every path the lab keeps is the canonical /private one (fcntl F_GETPATH, realpath, getcwd answer it), so /var/... and /private/var/... name one file.
  const SYSTEM_LINKS = { '/var': 'private/var', '/tmp': 'private/tmp', '/etc': 'private/etc' };
  for (const [at, target] of Object.entries(SYSTEM_LINKS)) nodes.set(at, { link: target, mode: 0o120755, mtime: 0, system: true });
  for (const d of ['/private/tmp', '/private/var/tmp', '/private/etc']) if (!nodes.has(d)) nodes.set(d, { dir: true, mode: d.endsWith('/tmp') ? 0o41777 : 0o40755, mtime: 0, system: true });
  const canonicalHome = resolve(home);
  const inside = (path, dir) => path === dir || path.startsWith(dir + '/');
  // file flags (chflags): the owner's UF_* bits and the super-user's SF_* bits; an immutable file cannot be written, renamed or removed, an append-only
  // one only appended to (XNU's rules)
  const IMMUTABLE = 0x2 | 0x20000, APPEND_ONLY = 0x4 | 0x40000;
  const frozen = node => !!node && !!((node.flags ?? 0) & IMMUTABLE), pinned = node => !!node && !!((node.flags ?? 0) & (IMMUTABLE | APPEND_ONLY));
  ctx.fsPinned = pinned;
  const writable = path => inside(path, canonicalHome) || (inside(path, '/private/tmp') && path !== '/private/tmp') || (inside(path, '/private/var/tmp') && path !== '/private/var/tmp');
  const mkdirNode = path => { if (!nodes.has(path)) nodes.set(path, { dir: true, mode: 0o40755, ...createdTime() }); };
  for (const d of [canonicalHome, `${canonicalHome}/Documents`, `${canonicalHome}/Library`, `${canonicalHome}/Library/Preferences`, `${canonicalHome}/Library/Caches`, `${canonicalHome}/Library/Application Support`, `${canonicalHome}/tmp`]) mkdirNode(d);
  const parentOf = path => path.slice(0, path.lastIndexOf('/')) || '/';
  // the device's SystemVersion.plist, made from its identity (device.js), as a read-only file of the system (the image may carry one: the identity's wins)
  const sysVersion = systemVersionPlist(ctx.device ?? {}), inner = ctx.vfs;
  // and each system framework's Info.plist (/System/Library/Frameworks/<name>.framework/Info.plist: identifier, executable and package type from
  // libsystem/framework-bundles.js, the version keys from the identity), for a framework the image has whose own bundle carries none
  const fwPlists = new Map(), fwName = path => /^\/System\/Library\/Frameworks\/([^/]+)\.framework$/.exec(path)?.[1] ?? null;
  const hasOwn = path => !!(inner?.exists ? inner.exists(path) : inner?.(path));
  const fwPlist = path => {
    const m = /^\/System\/Library\/Frameworks\/([^/]+)\.framework\/Info\.plist$/.exec(path); if (!m || !FRAMEWORK_BUNDLES.get(m[1])?.identifier) return null;   // a framework whose identifier is NOT MEASURED shows no Info.plist
    if (!fwPlists.has(m[1])) fwPlists.set(m[1], !hasOwn(path) && hasOwn(`/System/Library/Frameworks/${m[1]}.framework/${m[1]}`) ? frameworkInfoPlist(ctx.device ?? {}, m[1], FRAMEWORK_BUNDLES.get(m[1])) : null);
    return fwPlists.get(m[1]);
  };
  if (inner) { const vfs = path => path === SYSTEM_VERSION_PLIST ? sysVersion : fwPlist(path) ?? inner(path); Object.assign(vfs, inner); vfs.exists = path => path === SYSTEM_VERSION_PLIST || !!fwPlist(path) || !!inner.exists?.(path);
    vfs.list = path => { const l = inner.list?.(path) ?? null, fw = fwName(path);
      if (fw !== null) { if (!l || !fwPlist(`${path}/Info.plist`)) return l; return [...l.filter(e => e.name !== 'Info.plist'), { name: 'Info.plist', kind: 'file' }]; }
      if (path !== '/System/Library/CoreServices') return l; const out = (l ?? []).filter(e => e.name !== 'SystemVersion.plist'); out.push({ name: 'SystemVersion.plist', kind: 'file' }); return out; };
    ctx.vfs = vfs; }
  const coreServices = path => path === '/System/Library/CoreServices' || path === '/System/Library' || path === '/System';
  const isDir = path => nodes.get(path)?.dir === true || (!nodes.has(path) && (!!ctx.isDir?.(path) || coreServices(path)));
  // a file of the bundle or the system image exists without its bytes being read: one already seen (ctx.vfs.meta, macho/launch.js metadataVfs), or one the
  // embedder lists (its exists); only without either is it read
  const listed = typeof inner?.exists === 'function';
  const exists = path => nodes.has(path) || !!ctx.vfs.meta?.(path) || (listed ? !!ctx.vfs.exists(path) : !!ctx.vfs(path)) || !!ctx.isDir?.(path);
  ctx.fsIsDir = isDir; ctx.fsExists = exists;
  ctx.fsList = path => { const out = new Map(); for (const e of ctx.vfs.list?.(path) ?? []) out.set(e.name, e.kind); const prefix = path === '/' ? '/' : path + '/'; for (const [k, v] of nodes) if (k.startsWith(prefix) && k.length > prefix.length && !k.slice(prefix.length).includes('/')) out.set(k.slice(prefix.length), v.dir ? 'dir' : v.link !== undefined ? 'link' : 'file'); return isDir(path) ? [...out].map(([name, kind]) => ({ name, kind })) : null; };
  if (ctx.container?.load) { const snap = ctx.container.load(); if (snap) for (const [k0, v] of Object.entries(snap)) { const k = k0 === '/tmp' || k0.startsWith('/tmp/') ? '/private' + k0 : k0; if (writable(k)) { nodes.set(k, v.dir ? { dir: true, mode: v.mode, mtime: v.mtime, mtimeNs: v.mtimeNs ?? 0 } : v.link !== undefined ? { link: v.link, mode: v.mode, mtime: v.mtime, mtimeNs: v.mtimeNs ?? 0 } : { data: new Uint8Array(v.data), mode: v.mode, mtime: v.mtime, mtimeNs: v.mtimeNs ?? 0 }); if (v.birthtime !== undefined) { nodes.get(k).birthtime = v.birthtime; nodes.get(k).birthtimeNs = v.birthtimeNs ?? 0; } if (v.xattrs) nodes.get(k).xattrs = Object.fromEntries(Object.entries(v.xattrs).map(([a, b]) => [a, new Uint8Array(b)])); if (v.protectionClass) nodes.get(k).protectionClass = v.protectionClass; } } }
  ctx.saveContainer = () => { if (!ctx.container?.save) return; const snap = {}; for (const [k, v] of nodes) if (writable(k)) snap[k] = v.dir ? { dir: true, mode: v.mode, mtime: v.mtime, mtimeNs: v.mtimeNs ?? 0 } : v.link !== undefined ? { link: v.link, mode: v.mode, mtime: v.mtime, mtimeNs: v.mtimeNs ?? 0 } : { data: v.data, mode: v.mode ?? 0o100644, mtime: v.mtime ?? 0, mtimeNs: v.mtimeNs ?? 0 }; for (const [k, v] of nodes) if (writable(k) && snap[k]) { if (v.birthtime !== undefined) { snap[k].birthtime = v.birthtime; snap[k].birthtimeNs = v.birthtimeNs ?? 0; } if (v.xattrs) snap[k].xattrs = v.xattrs; if (v.protectionClass) snap[k].protectionClass = v.protectionClass; } ctx.container.save(snap); };
  // open(path, flags, mode): mode is a variadic argument (Apple arm64: on the stack)
  ctx.openPathImpl = (p, path, flags, mode) => {
    path = abs(path); if (path === LOOP) return setErrno(p, ELOOP); const acc = flags & O.ACCMODE, node = nodes.get(path);
    if ((flags & O.DIRECTORY) && !(node?.dir || (!node && isDir(path)))) return setErrno(p, node || exists(path) ? E.NOTDIR : E.NOENT);   // O_DIRECTORY (and O_SEARCH, which includes it)
    if (node?.dir || (!node && isDir(path))) { if (acc !== 0) return setErrno(p, E.ISDIR); const fd = ctx.nextFd(); ctx.fds.set(fd, { kind: 'dir', path, data: new Uint8Array(0), pos: 0 }); return fd; }
    if (node) {
      if ((flags & O.CREAT) && (flags & O.EXCL)) return setErrno(p, E.EXIST);
      if (acc !== 0 && (frozen(node) || (node.flags & APPEND_ONLY && !(flags & O.APPEND)))) return setErrno(p, EPERM);   // UF_IMMUTABLE / SF_IMMUTABLE; UF_APPEND / SF_APPEND allow only appending
      if (flags & O.TRUNC && acc !== 0) { node.data = new Uint8Array(0); stampNode(node); }
    } else if (vfsBytes(path)) {
      if ((flags & O.CREAT) && (flags & O.EXCL)) return setErrno(p, E.EXIST);
      if (acc !== 0) return setErrno(p, EPERM);   // the bundle and the system image are read-only
      const fd = ctx.nextFd(); ctx.fds.set(fd, { kind: 'file', data: ctx.vfs(path), pos: 0, path }); return fd;
    } else {
      if (!(flags & O.CREAT)) return setErrno(p, E.NOENT);
      if (!isDir(parentOf(path))) return setErrno(p, E.NOENT);
      if (!writable(path)) return setErrno(p, EPERM);
      nodes.set(path, { data: new Uint8Array(0), mode: 0o100000 | ((mode ?? 0o644) & 0o7777 & ~umask), ...createdTime() });
    }
    const f = nodes.get(path), fd = ctx.nextFd();
    ctx.fds.set(fd, { kind: 'file', node: f, get data() { return this.node.data; }, set data(v) { this.node.data = v; }, pos: flags & O.APPEND ? f.data.length : 0, append: !!(flags & O.APPEND), writable: acc !== 0, accmode: acc, path }); return fd;
  };
  lib.open = (p, c) => ctx.openPathImpl(p, p.readString(n(c, 0)), s32(c, 1), p.memory.readU32(Number(c.x[31])));
  lib.openat = (p, c) => { const path = rel(p, s32(c, 0), n(c, 1)); return path === null ? -1 : ctx.openPathImpl(p, path, s32(c, 2), p.memory.readU32(Number(c.x[31]))); };
  lib.creat = (p, c) => ctx.openPathImpl(p, p.readString(n(c, 0)), 1 | O.CREAT | O.TRUNC, u32(c, 1));
  // metadata
  // a file of the bundle or the system image is executable when it is a Mach-O (0755, as installed on a device), else 0644
  // a file the system image lists but whose bytes cannot be read (an on-demand file of the served image, such as an ICU locale item, that failed to
  // download) stops the run by name: answering ENOENT would make ICU fall back to other data and give different results
  const vfsBytes = path => { const b = ctx.vfs(path); if (!b && ctx.vfs.exists?.(path)) throw new APKError(/^\/(private\/)?var\/containers\//.test(path) || (ctx.home && path.startsWith(ctx.home)) ? `the file ${path} exists but its bytes could not be read (an app file the embedder did not deliver)` : `the file ${path} exists but its bytes could not be read (a file of the system image that was not delivered on demand)`, { kind: 'libsystem-vfs-missing', path }); return b; };
  const magicMode = m => m === 0xfeedfacf || m === 0xbebafeca || m === 0xcafebabe ? 0o100755 : 0o100644;
  const vfsMode = b => magicMode(b.length >= 4 ? (b[0] | b[1] << 8 | b[2] << 16 | b[3] << 24) >>> 0 : 0);
  const links = node => { let k = 0; for (const v of nodes.values()) if (v === node) k++; return k; };
  // inode numbers: one per file of the device, stable for the run. A node of the data container has its own (hard links share the node, so the number; a file
  // made again after an unlink is a new node, so a new number); a file or directory of the bundle or the system image has one per path. st_dev is the one
  // volume's (the f_fsid statfs reports). SQLite, for one, tells files apart by (st_dev, st_ino).
  const DEV = 0x1000004; let nextIno = 2; const nodeIno = new WeakMap(), pathIno = new Map();
  const inoOfNode = node => { let v = nodeIno.get(node); if (v === undefined) { v = nextIno++; nodeIno.set(node, v); } return v; };
  const inoOfPath = path => { let v = pathIno.get(path); if (v === undefined) { v = nextIno++; pathIno.set(path, v); } return v; };
  const statOfNode = node => ({ ...statOfNodeBase(node), flags: node.flags ?? 0 });   // st_flags: what chflags set (below)
  const statOfNodeBase = node => {
    const bt = node.birthtime ?? node.mtime ?? 0, btNs = node.birthtime !== undefined ? (node.birthtimeNs ?? 0) : (node.mtimeNs ?? 0);
    return node.dir ? { mode: node.mode ?? 0o40755, size: 0, mtime: node.mtime ?? 0, mtimeNs: node.mtimeNs ?? 0, birthtime: bt, birthtimeNs: btNs, ino: inoOfNode(node) }
      : node.link !== undefined ? { mode: node.mode ?? 0o120755, size: new TextEncoder().encode(node.link).length, mtime: node.mtime ?? 0, mtimeNs: node.mtimeNs ?? 0, birthtime: bt, birthtimeNs: btNs, ino: inoOfNode(node) }
      : { mode: node.mode ?? 0o100644, size: node.data.length, mtime: node.mtime ?? 0, mtimeNs: node.mtimeNs ?? 0, birthtime: bt, birthtimeNs: btNs, nlink: links(node), ino: inoOfNode(node) };
  };
  const statOf = path => {
    if (path === LOOP) return null;
    const node = nodes.get(path);
    if (node) return statOfNode(node);
    const k = ctx.vfs.meta?.(path); if (k) return { mode: magicMode(k.magic), size: k.size, mtime: 0, ino: inoOfPath(path) };   // read-only: as when it was read
    const b = vfsBytes(path); if (b) return { mode: vfsMode(b), size: b.length, mtime: 0, ino: inoOfPath(path) }; if (ctx.isDir?.(path)) return { mode: 0o40755, size: 0, mtime: 0, ino: inoOfPath(path) }; return null;
  };
  ctx.inodeOf = path => { const node = nodes.get(path); return node ? inoOfNode(node) : inoOfPath(path); };   // readdir's d_ino (stdio.js), the entry itself (no link followed)
  const writeStat = (p, at, st) => { const mem = p.memory; mem.fill(at, 0, 144); mem.writeU32(at, DEV); if (st.ino) mem.write64(at + 8, BigInt(st.ino)); mem.setUint16(at + 4, st.mode); mem.setUint16(at + 6, st.nlink ?? 1); mem.writeU32(at + 16, 501); mem.writeU32(at + 20, 501); for (const off of [32, 48, 64]) { mem.write64(at + off, BigInt(st.mtime)); if (st.mtimeNs) mem.write64(at + off + 8, BigInt(st.mtimeNs)); } const bt = st.birthtime ?? st.mtime, btNs = st.birthtime !== undefined ? (st.birthtimeNs ?? 0) : (st.mtimeNs ?? 0); mem.write64(at + 80, BigInt(bt)); if (btNs) mem.write64(at + 88, BigInt(btNs)); mem.write64(at + 96, BigInt(st.size)); mem.write64(at + 104, BigInt(Math.ceil(st.size / 512))); mem.writeU32(at + 112, 4096); if (st.flags) mem.writeU32(at + 116, st.flags); };   // struct stat (64-bit inode): st_mode 4, st_nlink 6, st_uid 16, st_gid 20, the four timespecs 32-95 (st_birthtimespec at 80), st_size 96, st_blocks 104, st_blksize 112
  const statAt = (p, path, at) => { const st = statOf(path); if (!st) return loopOr(p, path, E.NOENT); writeStat(p, at, st); return 0; };
  lib.stat = lib['stat$INODE64'] = (p, c) => statAt(p, abs(p.readString(n(c, 0))), n(c, 1));
  lib.lstat = lib['lstat$INODE64'] = (p, c) => statAt(p, noFollow(p.readString(n(c, 0))), n(c, 1));
  lib.fstatat = lib['fstatat$INODE64'] = (p, c) => { const path = rel(p, s32(c, 0), n(c, 1)); return path === null ? -1 : statAt(p, (s32(c, 3) & 0x20 ? noFollow : abs)(path), n(c, 2)); };   // AT_SYMLINK_NOFOLLOW 0x20   // AT_SYMLINK_NOFOLLOW 0x20
  lib.fstat = lib['fstat$INODE64'] = (p, c) => { const d = ctx.fds.get(s32(c, 0)); if (!d) return setErrno(p, E.BADF); const st = d.node ? statOfNode(d.node) : d.path ? statOf(d.path) : null; writeStat(p, n(c, 1), st ?? { mode: 0o20620, size: 0, mtime: 0 }); return 0; };   // an open file's own node (it may be unlinked)
  // access(path, mode): F_OK 0, X_OK 1, W_OK 2, R_OK 4, against the owner bits (the app's user owns what it can see: uid 501) and the sandbox (a write outside
  // the container is EACCES whatever the mode bits say)
  const accessPath = (p, path, mode) => {
    const st = statOf(path); if (!st) return loopOr(p, path, E.NOENT);
    const owner = (st.mode >> 6) & 7;
    if ((mode & 4) && !(owner & 4)) return setErrno(p, E.ACCES);
    if ((mode & 2) && (!writable(path) || (nodes.has(path) && !(owner & 2)))) return setErrno(p, E.ACCES);
    if ((mode & 1) && !(owner & 1)) return setErrno(p, E.ACCES);
    return 0;
  };
  lib.access = (p, c) => accessPath(p, abs(p.readString(n(c, 0))), s32(c, 1));
  lib.faccessat = (p, c) => { const path = rel(p, s32(c, 0), n(c, 1)); return path === null ? -1 : accessPath(p, (s32(c, 3) & 0x20 ? noFollow : abs)(path), s32(c, 2)); };
  lib.umask = (p, c) => { const old = umask; umask = u32(c, 0) & 0o777; return old; };
  const chmodPath = (p, path, mode) => { const node = nodes.get(path); if (!node) return exists(path) ? setErrno(p, EPERM) : setErrno(p, E.NOENT); node.mode = (node.mode & ~0o7777) | (mode & 0o7777); return 0; };
  lib.chmod = (p, c) => chmodPath(p, abs(p.readString(n(c, 0))), u32(c, 1));
  lib.fchmodat = (p, c) => { const path = rel(p, s32(c, 0), n(c, 1)); return path === null ? -1 : chmodPath(p, (s32(c, 3) & 0x20 ? noFollow : abs)(path), u32(c, 2)); };
  lib.fchmod = (p, c) => { const d = ctx.fds.get(s32(c, 0)); if (!d) return setErrno(p, E.BADF); return d.path ? chmodPath(p, d.path, u32(c, 1)) : 0; };
  const chownOk = (p, uid, gid) => ((uid === 0xffffffff || uid === 501) && (gid === 0xffffffff || gid === 501)) ? 0 : setErrno(p, EPERM);   // only to the app's own user and group
  lib.chown = (p, c) => exists(abs(p.readString(n(c, 0)))) ? chownOk(p, u32(c, 1), u32(c, 2)) : setErrno(p, E.NOENT);
  lib.lchown = (p, c) => { const path = noFollow(p.readString(n(c, 0))); return nodes.has(path) || exists(path) ? chownOk(p, u32(c, 1), u32(c, 2)) : setErrno(p, E.NOENT); };
  lib.fchown = (p, c) => ctx.fds.has(s32(c, 0)) ? chownOk(p, u32(c, 1), u32(c, 2)) : setErrno(p, E.BADF);
  // utime(path, struct utimbuf { actime, modtime }); futimens(fd, timespec[2]): times[1] is the modification time, UTIME_NOW (-1) the clock, UTIME_OMIT (-2) leaves it
  lib.utime = (p, c) => { const node = nodes.get(abs(p.readString(n(c, 0)))); if (!node) return setErrno(p, E.NOENT); const t = n(c, 1); if (t) setTime(node, BigInt.asIntN(64, p.memory.read64(t + 8)), 0); else stampMtime(node); return 0; };
  // utimes / lutimes / futimes: struct timeval[2] { tv_sec (8), tv_usec (int32) }, times[1] at +16 is the modification time; the microseconds are kept (APFS keeps nanoseconds)
  const setTimeval = (p, node, t) => { if (!t) { stampMtime(node); return 0; } const usec = p.memory.readU32(t + 24) | 0; setTime(node, BigInt.asIntN(64, p.memory.read64(t + 16)), usec * 1000); return 0; };
  // futimens / utimensat: struct timespec[2], times[1] at +16 is the modification time; tv_nsec UTIME_NOW (-1) the clock, UTIME_OMIT (-2) leaves it
  const setTimespec = (p, node, t) => { if (!t) { stampMtime(node); return 0; } const nsec = Number(BigInt.asIntN(64, p.memory.read64(t + 24))); if (nsec === -2) return 0; if (nsec === -1) { stampMtime(node); return 0; } setTime(node, BigInt.asIntN(64, p.memory.read64(t + 16)), nsec); return 0; };
  const applyAttrTimes = (p, node, path, crtime, modtime) => {
    if (!node) return setErrno(p, path === LOOP ? ELOOP : exists(path) ? EPERM : E.NOENT);
    if (node.system || frozen(node)) return setErrno(p, EPERM);
    if (crtime) setBirthTime(node, crtime[0], crtime[1]);
    if (modtime) setTime(node, modtime[0], modtime[1], !crtime);
    return 0;
  };
  ctx.setAttrTimes = (p, path, follow, crtime, modtime) => { const at = (follow ? abs : noFollow)(path); return applyAttrTimes(p, nodes.get(at), at, crtime, modtime); };
  ctx.setFdAttrTimes = (p, fd, crtime, modtime) => { const d = ctx.fds.get(fd); if (!d) return setErrno(p, E.BADF); return applyAttrTimes(p, d.node ?? (d.path ? nodes.get(d.path) : null), d.path ?? '', crtime, modtime); };
  lib.futimens = (p, c) => { const d = ctx.fds.get(s32(c, 0)); if (!d) return setErrno(p, E.BADF); if (!d.node) return 0; return setTimespec(p, d.node, n(c, 1)); };
  lib.utimes = (p, c) => { const node = nodes.get(abs(p.readString(n(c, 0)))); if (!node) return setErrno(p, E.NOENT); return setTimeval(p, node, n(c, 1)); };
  lib.lutimes = (p, c) => { const node = nodes.get(noFollow(p.readString(n(c, 0)))); if (!node) return setErrno(p, E.NOENT); return setTimeval(p, node, n(c, 1)); };
  lib.futimes = (p, c) => { const d = ctx.fds.get(s32(c, 0)); if (!d) return setErrno(p, E.BADF); return d.node ? setTimeval(p, d.node, n(c, 1)) : 0; };
  lib.utimensat = (p, c) => { const path = rel(p, s32(c, 0), n(c, 1)); if (path === null) return -1; const node = nodes.get((s32(c, 3) & 0x20 ? noFollow : abs)(path)); if (!node) return setErrno(p, E.NOENT); return setTimespec(p, node, n(c, 2)); };
  lib.fsync = lib.fdatasync = (p, c) => ctx.fds.has(s32(c, 0)) ? 0 : setErrno(p, E.BADF);
  lib.ftruncate = (p, c) => { const d = ctx.fds.get(s32(c, 0)); if (!d) return setErrno(p, E.BADF); if (!d.writable || !d.node) return setErrno(p, E.INVAL); const len = Number(c.x[1]), b = new Uint8Array(len); b.set(d.node.data.subarray(0, len)); d.node.data = d.data = b; stampNode(d.node); return 0; };
  lib.truncate = (p, c) => { const node = nodes.get(abs(p.readString(n(c, 0)))); if (!node) return setErrno(p, exists(abs(p.readString(n(c, 0)))) ? EPERM : E.NOENT); const len = Number(c.x[1]), b = new Uint8Array(len); b.set(node.data.subarray(0, len)); node.data = b; return 0; };
  lib.pwrite = (p, c) => { const d = ctx.fds.get(s32(c, 0)); if (!d) return setErrno(p, E.BADF); if (!d.writable) return setErrno(p, E.BADF); const len = n(c, 2), off = Number(c.x[3]), bytes = len ? p.memory.bytes(n(c, 1), len) : new Uint8Array(0), grown = new Uint8Array(Math.max(d.node.data.length, off + len)); grown.set(d.node.data); grown.set(bytes, off); d.node.data = d.data = grown; stampNode(d.node); return len; };
  lib.pread = (p, c) => { const d = ctx.fds.get(s32(c, 0)); if (!d || !d.data) return setErrno(p, E.BADF); const off = Number(c.x[3]), out = d.data.subarray(off, Math.min(d.data.length, off + n(c, 2))); if (out.length) p.memory.copyIn(n(c, 1), out); return out.length; };
  // names
  lib.unlink = (p, c) => { const path = noFollow(p.readString(n(c, 0))), node = nodes.get(path); if (!node) return setErrno(p, exists(path) ? EPERM : E.NOENT); if (node.dir || node.system || pinned(node)) return setErrno(p, EPERM); nodes.delete(path); return 0; };
  lib.unlinkat = (p, c) => { const at = rel(p, s32(c, 0), n(c, 1)); if (at === null) return -1; const path = noFollow(at), node = nodes.get(path), rmdir = s32(c, 2) & 0x80; if (!node) return setErrno(p, exists(path) ? EPERM : E.NOENT); if (node.system) return setErrno(p, node.link !== undefined && rmdir ? E.NOTDIR : EPERM); if (node.dir && !rmdir) return setErrno(p, EPERM); if (node.dir && ctx.fsList(path).length) return setErrno(p, ENOTEMPTY); nodes.delete(path); return 0; };   // AT_REMOVEDIR 0x80
  lib.remove = (p, c) => { const path = noFollow(p.readString(n(c, 0))); return nodes.get(path)?.dir ? lib.rmdir(p, c) : lib.unlink(p, c); };
  lib.mkdir = (p, c) => mkdirPath(p, p.readString(n(c, 0)), u32(c, 1));
  const mkdirPath = (p, given, mode) => { const path = noFollow(given); if (nodes.has(path) || exists(path)) return setErrno(p, E.EXIST); if (!isDir(parentOf(path))) return setErrno(p, E.NOENT); if (!writable(path)) return setErrno(p, EPERM); nodes.set(path, { dir: true, mode: 0o40000 | (mode & 0o7777 & ~umask), ...createdTime() }); return 0; };
  lib.mkdirat = (p, c) => { const at = rel(p, s32(c, 0), n(c, 1)); return at === null ? -1 : mkdirPath(p, at, u32(c, 2)); };
  lib.rmdir = (p, c) => { const given = p.readString(n(c, 0)); if (nodes.get(noFollow(given))?.link !== undefined) return setErrno(p, E.NOTDIR); const path = abs(given), node = nodes.get(path); if (node?.system) return setErrno(p, EPERM); if (!node) return setErrno(p, exists(path) ? EPERM : E.NOENT); if (!node.dir) return setErrno(p, E.NOTDIR); if (ctx.fsList(path).length) return setErrno(p, ENOTEMPTY); nodes.delete(path); return 0; };
  const rename = (p, from, to) => {
    const node = nodes.get(from); if (!node) return setErrno(p, exists(from) ? EPERM : E.NOENT); if (node.system) return setErrno(p, 18); if (pinned(node) || pinned(nodes.get(to))) return setErrno(p, EPERM); if (nodes.get(to)?.system) return setErrno(p, EPERM); if (!writable(to)) return setErrno(p, EPERM); if (!isDir(parentOf(to))) return setErrno(p, E.NOENT);   // EXDEV: the system's own entries are on the read-only system volume
    const prefix = from + '/'; for (const [k, v] of [...nodes]) if (k === from || k.startsWith(prefix)) { nodes.delete(k); nodes.set(to + k.slice(from.length), v); }
    return 0;
  };
  lib.rename = (p, c) => rename(p, noFollow(p.readString(n(c, 0))), noFollow(p.readString(n(c, 1))));
  lib.renameat = (p, c) => { const a = rel(p, s32(c, 0), n(c, 1)), b = a === null ? null : rel(p, s32(c, 2), n(c, 3)); return b === null ? -1 : rename(p, noFollow(a), noFollow(b)); };
  lib.renameatx_np = (p, c) => { const flags = u32(c, 4); if (flags & ~4) throw new APKError(`renameatx_np flags 0x${flags.toString(16)} (RENAME_SWAP) are not implemented`, { kind: 'libsystem-fs' }); if (flags & 4) { const b = rel(p, s32(c, 2), n(c, 3)); if (b !== null && (nodes.has(noFollow(b)) || exists(noFollow(b)))) return setErrno(p, E.EXIST); } return lib.renameat(p, c); };   // RENAME_EXCL 4

  lib.renamex_np = (p, c) => rename(p, noFollow(p.readString(n(c, 0))), noFollow(p.readString(n(c, 1))));
  // ---- links: symlink(target, path) stores the target text as given (relative to the link's directory when it is relative); readlink returns it without a
  // terminating NUL; link(from, to) gives a file of the writable part a second name (one node: a write through either name is seen through both)
  const makeLink = (p, target, path) => { if (path === LOOP) return setErrno(p, ELOOP); if (nodes.has(path) || exists(path)) return setErrno(p, E.EXIST); if (!isDir(parentOf(path))) return setErrno(p, E.NOENT); if (!writable(path)) return setErrno(p, EPERM); nodes.set(path, { link: target, mode: 0o120755, ...createdTime() }); return 0; };
  lib.symlink = (p, c) => makeLink(p, p.readString(n(c, 0)), noFollow(p.readString(n(c, 1))));
  lib.symlinkat = (p, c) => { const at = rel(p, s32(c, 1), n(c, 2)); return at === null ? -1 : makeLink(p, p.readString(n(c, 0)), noFollow(at)); };
  const readLink = (p, path, buf, size) => {
    if (path === LOOP) return setErrno(p, ELOOP); const node = nodes.get(path);
    if (node?.link === undefined) return setErrno(p, node || exists(path) ? E.INVAL : E.NOENT);
    const bytes = new TextEncoder().encode(node.link).subarray(0, size); if (bytes.length) p.memory.copyIn(buf, bytes); return bytes.length;
  };
  lib.readlink = (p, c) => readLink(p, noFollow(p.readString(n(c, 0))), n(c, 1), n(c, 2));
  lib.readlinkat = (p, c) => { const at = rel(p, s32(c, 0), n(c, 1)); return at === null ? -1 : readLink(p, noFollow(at), n(c, 2), n(c, 3)); };
  const hardLink = (p, from, to) => {
    if (from === LOOP || to === LOOP) return setErrno(p, ELOOP);
    const node = nodes.get(from); if (!node) return setErrno(p, exists(from) ? (isDir(from) ? EPERM : EXDEV) : E.NOENT);   // the read-only part is another volume
    if (node.dir) return setErrno(p, EPERM); if (nodes.has(to) || exists(to)) return setErrno(p, E.EXIST); if (!isDir(parentOf(to))) return setErrno(p, E.NOENT); if (!writable(to)) return setErrno(p, EPERM);
    nodes.set(to, node); return 0;
  };
  lib.link = (p, c) => hardLink(p, noFollow(p.readString(n(c, 0))), noFollow(p.readString(n(c, 1))));
  lib.linkat = (p, c) => { const a = rel(p, s32(c, 0), n(c, 1)), b = a === null ? null : rel(p, s32(c, 2), n(c, 3)); return b === null ? -1 : hardLink(p, (s32(c, 4) & 0x40 ? abs : noFollow)(a), noFollow(b)); };   // AT_SYMLINK_FOLLOW 0x40
  // ---- statfs / fstatfs (struct statfs with 64-bit inodes, 2168 bytes): one data volume of the device's size (libsystem/device.js), type apfs, on /private/var
  const writeStatfs = (p, at) => {
    const mem = p.memory, d = ctx.device ?? {}, bs = d.diskBlockSize ?? 4096, total = (d.diskBytes ?? 64n * 1024n ** 3n) / BigInt(bs), free = (d.diskFreeBytes ?? 32n * 1024n ** 3n) / BigInt(bs);
    mem.fill(at, 0, 2168); mem.writeU32(at, bs); mem.writeU32(at + 4, 1 << 20); mem.write64(at + 8, total); mem.write64(at + 16, free); mem.write64(at + 24, free);
    mem.write64(at + 32, total); mem.write64(at + 40, free); mem.writeU32(at + 48, 0x1000004); mem.writeU32(at + 52, 0x1a); mem.writeU32(at + 56, 0); mem.writeU32(at + 60, 0x1a); mem.writeU32(at + 64, 0x1480);   // f_fsid, f_owner (root), f_type, f_flags (MNT_LOCAL | MNT_JOURNALED | MNT_DOVOLFS)
    const put = (off, str) => mem.copyIn(at + off, new TextEncoder().encode(str + '\0'));
    put(72, 'apfs'); put(88, '/private/var'); put(1112, '/dev/disk1s2');
  };
  lib.statfs = lib['statfs$INODE64'] = (p, c) => { const path = abs(p.readString(n(c, 0))); if (path === LOOP) return setErrno(p, ELOOP); if (path !== '/' && !exists(path)) return setErrno(p, E.NOENT);   // the root always exists (the vfs need not list it)
  writeStatfs(p, n(c, 1)); return 0; };
  lib.fstatfs = lib['fstatfs$INODE64'] = (p, c) => { if (!ctx.fds.has(s32(c, 0))) return setErrno(p, E.BADF); writeStatfs(p, n(c, 1)); return 0; };
  // ---- the mounted file systems (getfsstat, getmntinfo, getmntinfo_r_np): the device has the one data volume statfs describes, so each answers that one
  // struct statfs. getfsstat fills as many as fit (none in a buffer shorter than one) and with a NULL buffer counts them; the flags (MNT_WAIT, MNT_NOWAIT,
  // ...) change nothing here, as an unknown value changes nothing on macOS. getmntinfo keeps its buffer for the process (the same pointer each call);
  // getmntinfo_r_np gives one the caller frees.
  const MOUNTS = 1, STATFS = 2168;
  lib.getfsstat = lib.getfsstat64 = lib['getfsstat$INODE64'] = (p, c) => {
    const buf = n(c, 0), size = s32(c, 1); if (!buf) return MOUNTS;
    const k = Math.min(MOUNTS, Math.max(0, Math.floor(size / STATFS))); for (let i = 0; i < k; i++) writeStatfs(p, buf + STATFS * i); return k;
  };
  let mntBuf = 0;
  lib.getmntinfo = lib['getmntinfo$INODE64'] = (p, c) => { if (!mntBuf) mntBuf = p.malloc(STATFS * MOUNTS); for (let i = 0; i < MOUNTS; i++) writeStatfs(p, mntBuf + STATFS * i); p.memory.writePtr(n(c, 0), mntBuf); return MOUNTS; };
  lib.getmntinfo_r_np = (p, c) => { const at = p.malloc(STATFS * MOUNTS); for (let i = 0; i < MOUNTS; i++) writeStatfs(p, at + STATFS * i); p.memory.writePtr(n(c, 0), at); return MOUNTS; };
  // ---- data protection classes (the class of a file the app creates; nothing is encrypted by the lab): open_dprotected_np / openat_dprotected_np
  // create a file with the class asked (PROTECTION_CLASS_DEFAULT -1 gives the default, C = 3), F_GETPROTECTIONCLASS / F_SETPROTECTIONCLASS (fcntl,
  // libsystem/posix-more.js) and getattrlist's ATTR_CMN_DATA_PROTECT_FLAGS read and change it. Valid classes 1, 2, 3, 4 and 6; 7 is EPERM, any other
  // EINVAL (measured on macOS 27.2 and the iOS 27 Simulator; a class only applies to a file the call creates). Reading the raw (encrypted) bytes
  // (O_DP_GETRAWENCRYPTED / O_DP_GETRAWUNENCRYPTED) is EINVAL for a descriptor open for writing, as measured, and otherwise refused by name: the lab
  // keeps no ciphertext and does not hand out a file's protected contents in another form.
  const CLASS_DEFAULT = 3;
  const classError = cls => cls === 7 ? EPERM : [1, 2, 3, 4, 6].includes(cls) ? 0 : E.INVAL;
  ctx.protectionClassOf = path => nodes.get(path)?.protectionClass ?? CLASS_DEFAULT;
  ctx.setProtectionClass = (p, d, cls) => { const node = d.node ?? (d.path ? nodes.get(d.path) : null); if (!node) return setErrno(p, EPERM); const bad = classError(cls); if (bad) return setErrno(p, bad); node.protectionClass = cls; return 0; };
  const openProtected = (p, path, flags, cls, dpflags, mode) => {
    if (dpflags & 3) {
      if ((flags & O.ACCMODE) !== 0) return setErrno(p, E.INVAL);
      throw new APKError(`open_dprotected_np('${path}', O_DP_GETRAW${dpflags & 1 ? 'ENCRYPTED' : 'UNENCRYPTED'}): reading a protected file's raw bytes is not provided by the lab`, { kind: 'libsystem-refused' });
    }
    if (dpflags & ~3) throw new APKError(`open_dprotected_np: dpflags 0x${(dpflags >>> 0).toString(16)} are not provided by the lab`, { kind: 'libsystem-refused' });
    const at = abs(path), creating = (flags & O.CREAT) && at !== LOOP && !nodes.has(at) && !exists(at);
    if (creating && cls !== -1) { const bad = classError(cls); if (bad) return setErrno(p, bad); }
    const fd = ctx.openPathImpl(p, path, flags, mode);
    if (fd >= 0 && creating && cls !== -1) { const node = nodes.get(at); if (node) node.protectionClass = cls; }
    return fd;
  };
  lib.open_dprotected_np = (p, c) => openProtected(p, p.readString(n(c, 0)), s32(c, 1), s32(c, 2), s32(c, 3), p.memory.readU32(Number(c.x[31])));
  lib.openat_dprotected_np = (p, c) => { const path = rel(p, s32(c, 0), n(c, 1)); return path === null ? -1 : openProtected(p, path, s32(c, 2), s32(c, 3), s32(c, 4), p.memory.readU32(Number(c.x[31]))); };
  // ---- mkdtemp / mkstemp / mkostemp: the template's trailing X's become random letters and digits (libc's _gettemp), retried while the name exists
  const fillTemplate = (p, tpl, suffix = 0) => {
    const s = p.readString(tpl), end = s.length - suffix; let x = end; while (x > 0 && s[x - 1] === 'X') x--;
    const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', r = new Uint8Array(end - x);
    for (let tries = 0; tries < 100; tries++) {
      globalThis.crypto.getRandomValues(r); const name = s.slice(0, x) + [...r].map(v => chars[v % chars.length]).join('') + s.slice(end);
      if (!exists(abs(name))) { p.memory.copyIn(tpl, new TextEncoder().encode(name)); return name; }
    }
    return null;
  };
  lib.mkdtemp = (p, c) => { const tpl = n(c, 0), name = fillTemplate(p, tpl); if (name === null) { setErrno(p, E.EXIST); return 0; } c.x[0] = BigInt(tpl); c.x[1] = 0o700n; return lib.mkdir(p, c) === 0 ? tpl : 0; };
  const mkstemp = (p, tpl, flags, suffix) => { const name = fillTemplate(p, tpl, suffix); if (name === null) return setErrno(p, E.EXIST); return ctx.openPathImpl(p, name, 2 | O.CREAT | O.EXCL | (flags & ~O.ACCMODE), 0o600); };
  lib.mkstemp = (p, c) => mkstemp(p, n(c, 0), 0, 0);
  lib.mkostemp = (p, c) => mkstemp(p, n(c, 0), s32(c, 1), 0);
  lib.mkstemps = (p, c) => mkstemp(p, n(c, 0), 0, s32(c, 1));
  lib.getcwd =(p, c) => { const b = new TextEncoder().encode((ctx.cwd ?? '/') + '\0'); let buf = n(c, 0); const size = n(c, 1); if (!buf) buf = p.malloc(Math.max(size, b.length)); else if (size < b.length) { setErrno(p, E.RANGE); return 0; } p.memory.copyIn(buf, b); return buf; };
  // ---- extended attributes. APFS keeps them per file in an app's data container on iOS (NSURL resource values such as isExcludedFromBackup are stored
  // as xattrs), so the writable part keeps them on the node: shared by hard links, saved in the container snapshot. The read-only part (bundle, system)
  // has none of its own: get and list find none, set and remove are EPERM as any write there. Options: XATTR_NOFOLLOW 1, XATTR_CREATE 2, XATTR_REPLACE 4.
  const ENOATTR = 93;
  const xattrTarget = (p, path, nofollow) => { const at = (nofollow ? noFollow : abs)(path); if (at === LOOP) { setErrno(p, ELOOP); return null; } const node = nodes.get(at); if (node) return { node }; if (exists(at)) return { readonly: true }; setErrno(p, E.NOENT); return null; };
  const xattrFd = (p, fd) => { const d = ctx.fds.get(fd); if (!d) { setErrno(p, E.BADF); return null; } const node = d.node ?? (d.path ? nodes.get(d.path) : null); return node ? { node } : { readonly: true }; };
  const getX = (p, t, name, value, size) => {
    if (!t) return -1; if (t.readonly) tolerate(p, 'xattr read-only'); const v = t.node?.xattrs?.[name]; if (!v) return setErrno(p, ENOATTR);
    if (!value) return v.length; if (size < v.length) return setErrno(p, E.RANGE); if (v.length) p.memory.copyIn(value, v); return v.length;
  };
  const setX = (p, t, name, value, size, options) => {
    if (!t) return -1; if (t.readonly) { tolerate(p, 'xattr read-only'); return setErrno(p, EPERM); } if (!name) return setErrno(p, E.INVAL);
    const xs = t.node.xattrs ??= {}, has = Object.hasOwn(xs, name);
    if ((options & 2) && has) return setErrno(p, E.EXIST); if ((options & 4) && !has) return setErrno(p, ENOATTR);
    xs[name] = size ? p.memory.bytes(value, size).slice() : new Uint8Array(0); return 0;
  };
  const removeX = (p, t, name) => { if (!t) return -1; if (t.readonly) { tolerate(p, 'xattr read-only'); return setErrno(p, EPERM); } if (!t.node.xattrs || !Object.hasOwn(t.node.xattrs, name)) return setErrno(p, ENOATTR); delete t.node.xattrs[name]; return 0; };
  const listX = (p, t, buf, size) => {
    if (!t) return -1; if (t.readonly) tolerate(p, 'xattr read-only'); const names = new TextEncoder().encode(Object.keys(t.node?.xattrs ?? {}).map(k => k + '\0').join(''));
    if (!buf) return names.length; if (size < names.length) return setErrno(p, E.RANGE); if (names.length) p.memory.copyIn(buf, names); return names.length;
  };
  lib.getxattr = (p, c) => getX(p, xattrTarget(p, p.readString(n(c, 0)), s32(c, 5) & 1), p.readString(n(c, 1)), n(c, 2), n(c, 3));
  lib.fgetxattr = (p, c) => getX(p, xattrFd(p, s32(c, 0)), p.readString(n(c, 1)), n(c, 2), n(c, 3));
  lib.setxattr = (p, c) => setX(p, xattrTarget(p, p.readString(n(c, 0)), s32(c, 5) & 1), p.readString(n(c, 1)), n(c, 2), n(c, 3), s32(c, 5));
  lib.fsetxattr = (p, c) => setX(p, xattrFd(p, s32(c, 0)), p.readString(n(c, 1)), n(c, 2), n(c, 3), s32(c, 5));
  lib.removexattr = (p, c) => removeX(p, xattrTarget(p, p.readString(n(c, 0)), s32(c, 2) & 1), p.readString(n(c, 1)));
  lib.fremovexattr = (p, c) => removeX(p, xattrFd(p, s32(c, 0)), p.readString(n(c, 1)));
  lib.listxattr = (p, c) => listX(p, xattrTarget(p, p.readString(n(c, 0)), s32(c, 3) & 1), n(c, 1), n(c, 2));
  lib.flistxattr = (p, c) => listX(p, xattrFd(p, s32(c, 0)), n(c, 1), n(c, 2));
  // mktemp(template): the X's replaced by a name that does not exist now; nothing is created (mkstemp does that)
  lib.mktemp = (p, c) => { const tpl = n(c, 0); if (fillTemplate(p, tpl) === null) { p.memory.setByte(tpl, 0); setErrno(p, E.EXIST); } return tpl; };
  lib.fchdir = (p, c) => { const d = ctx.fds.get(s32(c, 0)); if (!d) return setErrno(p, E.BADF); if (d.kind !== 'dir') return setErrno(p, E.NOTDIR); ctx.cwd = d.path; return 0; };
  lib.chdir = (p, c) => { const path = abs(p.readString(n(c, 0))); if (!isDir(path)) return setErrno(p, exists(path) ? E.NOTDIR : E.NOENT); ctx.cwd = path; return 0; };
  // chflags / lchflags / fchflags: an app may set and clear the owner's flags (UF_*, the low 16 bits) of its own files; the SF_* bits are the super-user's
  // (EPERM), as are the read-only system's and bundle's files
  const setFlags = (p, node, path, flags) => {
    if (!node) return setErrno(p, path === LOOP ? ELOOP : exists(path) ? EPERM : E.NOENT);
    if (node.system || (flags & 0xffff0000) !== ((node.flags ?? 0) & 0xffff0000)) return setErrno(p, EPERM);
    node.flags = flags >>> 0; return 0; };
  lib.chflags = (p, c) => { const path = abs(p.readString(n(c, 0))); return setFlags(p, nodes.get(path), path, u32(c, 1)); };
  lib.lchflags = (p, c) => { const path = noFollow(p.readString(n(c, 0))); return setFlags(p, nodes.get(path), path, u32(c, 1)); };
  lib.fchflags = (p, c) => { const d = ctx.fds.get(s32(c, 0)); if (!d) return setErrno(p, E.BADF); return setFlags(p, d.node ?? (d.path ? nodes.get(d.path) : null), d.path ?? '', u32(c, 1)); };
  // the main executable's segments (moved from the foundation front's host additions; the account database is libsystem/system-misc.js)
  lib.getsegbyname = (p, c) => { const name = p.readString(n(c, 0)), main = p.dyld.main, seg = main.m.segments.find(s => s.name === name); return seg ? main.base + seg.headerOffset : 0; };
}
