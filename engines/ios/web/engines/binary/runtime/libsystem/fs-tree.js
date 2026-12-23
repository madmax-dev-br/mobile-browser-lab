// Tree functions of the lab's libSystem: fts (fts_open / fts_read / fts_set / fts_close), copyfile / fcopyfile with their state, removefile with its state.
// They are built on the lab's own file calls (stat, lstat, open, read, write, mkdir, symlink, unlink, rmdir, the xattr calls), run with the same rules and
// errno as when the app calls them, so they see exactly the file system the app sees. Behavior follows Apple's libc, libcopyfile and libremovefile as
// tests/src/fs-tree.c measures them on macOS: fts's order is the compar function's (or the directory's), its cwd follows the walk unless FTS_NOCHDIR, an
// empty or unreadable directory comes back once more as FTS_DP or FTS_DNR; COPYFILE_RECURSIVE into an existing directory copies into it, a directory
// copy reports DIR, COPY_XATTR, DIR_CLEANUP stages; removefile without REMOVEFILE_RECURSIVE leaves a directory as it is and answers 0, and a recursive
// removefile reports a directory it could not remove to the error callback with the path's canonical spelling.
import { APKError } from '../engine/apk-error.js';
import { n, s32, u32, setErrno, E } from './libc.js';

const FTS = { COMFOLLOW: 0x1, LOGICAL: 0x2, NOCHDIR: 0x4, NOSTAT: 0x8, PHYSICAL: 0x10, SEEDOT: 0x20, XDEV: 0x40 };
const INFO = { D: 1, DC: 2, DEFAULT: 3, DNR: 4, DOT: 5, DP: 6, ERR: 7, F: 8, INIT: 9, NS: 10, NSOK: 11, SL: 12, SLNONE: 13 };
const INSTR = { AGAIN: 1, FOLLOW: 2, NOINSTR: 3, SKIP: 4 };
const S_IFMT = 0o170000, S_IFDIR = 0o040000, S_IFLNK = 0o120000, S_IFREG = 0o100000;
const CF = { ACL: 0x1, STAT: 0x2, XATTR: 0x4, DATA: 0x8, RECURSIVE: 0x8000, CHECK: 0x10000, EXCL: 0x20000, NOFOLLOW_SRC: 0x40000, NOFOLLOW_DST: 0x80000, MOVE: 0x100000, UNLINK: 0x200000, CLONE: 0x1000000, CLONE_FORCE: 0x2000000 };
const RECURSE = { FILE: 1, DIR: 2, DIR_CLEANUP: 3, COPY_DATA: 4, COPY_XATTR: 5 }, STAGE = { START: 1, FINISH: 2 }, ECANCELED = 89;

export function addFsTree(lib, data, ctx) {
  // ---- the lab's file calls with JavaScript arguments (strings become guest strings for the call)
  const call = (p, name, ...args) => { const tmp = [], x = args.map(a => { if (typeof a === 'string') { const s = p.allocString(a); tmp.push(s); return BigInt(s); } return BigInt.asUintN(64, BigInt(a)); });
    try { return Number(BigInt.asIntN(64, BigInt(lib[name](p, { x }) ?? 0))); } finally { for (const s of tmp) p.free(s); } };
  const errno = p => p.memory.readU32(p.errnoAddress);
  const statBuf = p => ctx.fsTreeStat ??= p.malloc(144);
  const statOf = (p, path, follow) => { const b = statBuf(p); if (call(p, follow ? 'stat' : 'lstat', path, b) !== 0) return null; const m = p.memory;
    return { mode: m.uint16(b + 4), nlink: m.uint16(b + 6), ino: m.read64(b + 8), dev: m.readU32(b), size: Number(m.read64(b + 96)), bytes: m.bytes(b, 144).slice() }; };
  const join = (dir, name) => dir.endsWith('/') ? dir + name : `${dir}/${name}`;
  const absolute = path => path.startsWith('/') ? path : join(ctx.cwd ?? '/', path);
  const listing = path => ctx.fsList(ctx.absPath(path));

  // ================= fts =================
  const ftses = new Map();   // FTS* -> state
  const newEntry = (p, st, { path, name, level, parent, abs }) => {
    const nb = new TextEncoder().encode(name), size = 112 + nb.length + 8, e = p.malloc(size), m = p.memory; m.fill(e, 0, size);
    const pathPtr = p.allocString(path), statp = p.malloc(144); m.fill(statp, 0, 144);
    m.writePtr(e + 8, parent?.addr ?? 0); m.writePtr(e + 48, pathPtr); m.setUint16(e + 64, new TextEncoder().encode(path).length); m.setUint16(e + 66, nb.length);
    m.setInt16(e + 86, level); m.writePtr(e + 96, statp); m.copyIn(e + 104, nb); m.setByte(e + 104 + nb.length, 0);
    const ent = { addr: e, path, name, level, parent, abs, pathPtr, statp, children: null, index: 0 }; st.entries.set(e, ent); return ent;
  };
  const setInfo = (p, ent, info, stat, err = 0) => {
    const m = p.memory, e = ent.addr; ent.info = info; m.setUint16(e + 88, info); m.writeU32(e + 56, err);
    if (stat) { m.copyIn(ent.statp, stat.bytes); m.write64(e + 72, stat.ino); m.writeU32(e + 80, stat.dev); m.setUint16(e + 84, stat.nlink); ent.ino = stat.ino; } else m.fill(ent.statp, 0, 144);
  };
  // what an entry is: fts's stat (followed for FTS_LOGICAL, a root with FTS_COMFOLLOW, or FTS_FOLLOW), a dangling link, a cycle, "." and ".."
  const classify = (p, st, ent, { follow = false, kind = null } = {}) => {
    const logical = !!(st.options & FTS.LOGICAL) || follow || (ent.level === 0 && !!(st.options & FTS.COMFOLLOW));
    if (ent.name === '.' || ent.name === '..') { const s = statOf(p, ent.abs, true); return setInfo(p, ent, INFO.DOT, s); }
    if ((st.options & FTS.NOSTAT) && !logical && ent.level > 0 && kind && kind !== 'dir') return setInfo(p, ent, INFO.NSOK, null);
    let s = statOf(p, ent.abs, logical);
    if (!s) { const e1 = errno(p); if (logical) { const l = statOf(p, ent.abs, false); if (l) return setInfo(p, ent, INFO.SLNONE, l); } return setInfo(p, ent, INFO.NS, null, e1); }
    const type = s.mode & S_IFMT;
    if (type === S_IFDIR) { for (let a = ent.parent; a && a.level >= 0; a = a.parent) if (a.ino === s.ino) { p.memory.writePtr(ent.addr, a.addr); return setInfo(p, ent, INFO.DC, s); } return setInfo(p, ent, INFO.D, s); }
    return setInfo(p, ent, type === S_IFLNK ? INFO.SL : type === S_IFREG ? INFO.F : INFO.DEFAULT, s);
  };
  // the compar function: the guest's int (*)(const FTSENT **, const FTSENT **); a stable merge sort calls it as qsort would be asked to
  const sortEntries = (p, st, list) => {
    if (!st.compar || list.length < 2) return list;
    const a = st.cmpSlots ??= p.malloc(16), cmp = (x, y) => { p.memory.writePtr(a, x.addr); p.memory.writePtr(a + 8, y.addr); return Number(BigInt.asIntN(32, BigInt.asUintN(32, BigInt(p.call(st.compar, [a, a + 8]))))); };
    const merge = arr => { if (arr.length < 2) return arr; const mid = arr.length >> 1, l = merge(arr.slice(0, mid)), r = merge(arr.slice(mid)), out = []; let i = 0, j = 0; while (i < l.length && j < r.length) out.push(cmp(r[j], l[i]) < 0 ? r[j++] : l[i++]); return out.concat(l.slice(i), r.slice(j)); };
    return merge(list);
  };
  const link = (p, list) => list.forEach((ent, i) => p.memory.writePtr(ent.addr + 16, list[i + 1]?.addr ?? 0));
  lib.fts_open = lib['fts_open$INODE64'] = (p, c) => {
    const argv = n(c, 0), options = s32(c, 1), compar = n(c, 2), m = p.memory;
    if (options & ~0xfff) { setErrno(p, E.INVAL); return 0; }
    const fts = p.malloc(72); m.fill(fts, 0, 72); m.writePtr(fts + 56, compar); m.writeU32(fts + 64, options);
    const st = { fts, options, compar, entries: new Map(), cwd0: ctx.cwd ?? '/', started: false, done: false, cur: null };
    const rootParent = newEntry(p, st, { path: '', name: '', level: -1, parent: null, abs: '/' });
    let roots = [];
    for (let a = argv; m.readPtr(a); a += 8) {
      const path = p.readString(m.readPtr(a)), trimmed = path.length > 1 ? path.replace(/\/+$/, '') || '/' : path, name = trimmed.slice(trimmed.lastIndexOf('/') + 1) || trimmed;
      const ent = newEntry(p, st, { path, name, level: 0, parent: rootParent, abs: absolute(path) }); classify(p, st, ent); roots.push(ent);
    }
    roots = sortEntries(p, st, roots); link(p, roots); st.roots = roots; rootParent.children = roots;
    ftses.set(fts, st); return fts;
  };
  const ftsOf = (p, a) => { const st = ftses.get(a); if (!st) throw new APKError(`fts: 0x${a.toString(16)} is not an FTS the lab opened (${p.describe(a)})`, { kind: 'libsystem-fts' }); return st; };
  // the entries of a directory, sorted; null with the entry made FTS_DNR when it cannot be read
  const build = (p, st, dir) => {
    const list = listing(dir.abs); if (!list) { setInfo(p, dir, INFO.DNR, null, errno(p) || E.ACCES); return null; }
    const names = list.filter(e => e.name !== '.' && e.name !== '..');
    let kids = names.map(e => { const ent = newEntry(p, st, { path: join(dir.path, e.name), name: e.name, level: dir.level + 1, parent: dir, abs: join(dir.abs, e.name) }); classify(p, st, ent, { kind: e.kind }); return ent; });
    if (st.options & FTS.SEEDOT) kids = [...['.', '..'].map(name => { const ent = newEntry(p, st, { path: join(dir.path, name), name, level: dir.level + 1, parent: dir, abs: join(dir.abs, name) }); classify(p, st, ent); return ent; }), ...kids];
    kids = sortEntries(p, st, kids); link(p, kids); return kids;
  };
  // returns `ent` as the current entry: fts_cur, the access path, and (without FTS_NOCHDIR) the current directory: the entry's parent, or where fts_open ran
  const emit = (p, st, ent) => {
    st.cur = ent; p.memory.writePtr(st.fts, ent.addr);
    const chdir = !(st.options & FTS.NOCHDIR);
    p.memory.writePtr(ent.addr + 40, chdir && ent.level > 0 ? ent.addr + 104 : ent.pathPtr);
    if (chdir) ctx.cwd = ent.level > 0 ? ctx.absPath(ent.parent.abs) : st.cwd0;
    return ent.addr;
  };
  lib.fts_read = lib['fts_read$INODE64'] = (p, c) => {
    const st = ftsOf(p, n(c, 0)), m = p.memory;
    if (st.done) return 0;
    if (!st.started) { st.started = true; if (!st.roots.length) { st.done = true; return 0; } return emit(p, st, st.roots[0]); }
    let cur = st.cur; const instr = m.uint16(cur.addr + 92); m.setUint16(cur.addr + 92, 0);
    if (instr === INSTR.AGAIN) { classify(p, st, cur); return emit(p, st, cur); }
    if (instr === INSTR.FOLLOW && (cur.info === INFO.SL || cur.info === INFO.SLNONE)) { classify(p, st, cur, { follow: true }); if (cur.info === INFO.D || cur.info === INFO.SLNONE) return emit(p, st, cur); }
    if (cur.info === INFO.D) {
      if (instr === INSTR.SKIP) { setInfo(p, cur, INFO.DP, statOf(p, cur.abs, true)); return emit(p, st, cur); }
      const kids = build(p, st, cur);
      if (!kids) return emit(p, st, cur);   // FTS_DNR: no FTS_DP follows
      if (!kids.length) { cur.info = INFO.DP; m.setUint16(cur.addr + 88, INFO.DP); return emit(p, st, cur); }
      cur.children = kids; return emit(p, st, kids[0]);
    }
    for (;;) {
      const parent = cur.parent, siblings = parent.children, i = siblings.indexOf(cur);
      if (i + 1 < siblings.length) return emit(p, st, siblings[i + 1]);
      if (parent.level < 0) { st.done = true; if (!(st.options & FTS.NOCHDIR)) ctx.cwd = st.cwd0; m.writePtr(st.fts, 0); setErrno(p, 0); return 0; }
      parent.info = INFO.DP; m.setUint16(parent.addr + 88, INFO.DP); return emit(p, st, parent);
    }
  };
  lib.fts_set = lib['fts_set$INODE64'] = (p, c) => { const instr = s32(c, 2); if (instr < 0 || instr > 4) return setErrno(p, E.INVAL); p.memory.setUint16(n(c, 1) + 92, instr); return 0; };   // fts_instr
  lib.fts_close = lib['fts_close$INODE64'] = (p, c) => {
    const st = ftsOf(p, n(c, 0)); if (!(st.options & FTS.NOCHDIR)) ctx.cwd = st.cwd0;
    for (const ent of st.entries.values()) { p.free(ent.pathPtr); p.free(ent.statp); p.free(ent.addr); }
    if (st.cmpSlots) p.free(st.cmpSlots); ftses.delete(st.fts); p.free(st.fts); return 0;
  };

  // ================= copyfile =================
  const states = new Map();   // copyfile_state_t -> fields
  lib.copyfile_state_alloc = p => { const a = p.malloc(16); p.memory.fill(a, 0, 16); states.set(a, { copied: 0n, cb: 0, cbctx: 0, src: null, dst: null, srcFd: -1, dstFd: -1, cloned: false, strings: [] }); return a; };
  lib.copyfile_state_free = (p, c) => { const s = states.get(n(c, 0)); if (!s) return setErrno(p, E.INVAL); for (const a of s.strings) p.free(a); states.delete(n(c, 0)); p.free(n(c, 0)); return 0; };
  const stateOf = (p, a) => { const s = states.get(a); if (!s) throw new APKError(`copyfile: 0x${a.toString(16)} is not a copyfile_state_t the lab made (${p.describe(a)})`, { kind: 'libsystem-copyfile' }); return s; };
  lib.copyfile_state_get = (p, c) => {
    const s = stateOf(p, n(c, 0)), key = u32(c, 1), at = n(c, 2), m = p.memory, str = v => { if (v === null) return 0; const a = p.allocString(v); s.strings.push(a); return a; };
    switch (key) {
      case 1: m.writeU32(at, s.srcFd); return 0; case 3: m.writeU32(at, s.dstFd); return 0;
      case 2: m.writePtr(at, str(s.src)); return 0; case 4: m.writePtr(at, str(s.dst)); return 0;
      case 5: m.writePtr(at, 0); return 0;   // COPYFILE_STATE_QUARANTINE: no quarantine information on the device
      case 6: m.writePtr(at, s.cb); return 0; case 7: m.writePtr(at, s.cbctx); return 0;
      case 8: m.write64(at, s.copied); return 0; case 9: m.writePtr(at, 0); return 0;
      case 10: m.setByte(at, s.cloned ? 1 : 0); return 0;
      default: return setErrno(p, E.INVAL);
    } };
  lib.copyfile_state_set = (p, c) => {
    const s = stateOf(p, n(c, 0)), key = u32(c, 1), at = n(c, 2), m = p.memory;
    switch (key) {
      case 1: s.srcFd = m.int32(at); return 0; case 3: s.dstFd = m.int32(at); return 0;
      case 2: s.src = p.readString(at); return 0; case 4: s.dst = p.readString(at); return 0;
      case 5: return 0;
      case 6: s.cb = at; return 0; case 7: s.cbctx = at; return 0;
      default: return setErrno(p, E.INVAL);
    } };
  // the status callback: int (*)(int what, int stage, copyfile_state_t, const char *src, const char *dst, void *ctx); CONTINUE 0, SKIP 1, QUIT 2
  const status = (p, run, what, stage, src, dst) => {
    if (!run.state?.cb) return 0;
    const a = p.allocString(src), b = dst === null ? 0 : p.allocString(dst);
    try { return Number(BigInt.asIntN(32, BigInt.asUintN(32, BigInt(p.call(run.state.cb, [what, stage, run.stateAddr, a, b, run.state.cbctx]))))); } finally { p.free(a); if (b) p.free(b); }
  };
  const CHUNK = 1 << 16;
  const copyBytes = (p, run, sfd, dfd) => {   // from the source's start into the (truncated) destination
    const buf = p.malloc(CHUNK); let total = 0;
    try { call(p, 'lseek', sfd, 0, 0); if (call(p, 'ftruncate', dfd, 0) !== 0 && errno(p) !== E.INVAL) return -1; call(p, 'lseek', dfd, 0, 0);
      for (;;) { const k = call(p, 'read', sfd, buf, CHUNK); if (k < 0) return -1; if (!k) break; let off = 0; while (off < k) { const w = call(p, 'write', dfd, buf + off, k - off); if (w < 0) return -1; off += w; } total += k; }
    } finally { p.free(buf); }
    run.copied += total; if (run.state) run.state.copied = BigInt(run.copied); return 0;
  };
  const copyXattrs = (p, from, to, nofollow) => {
    const opt = nofollow ? 1 : 0, size = call(p, 'listxattr', from, 0, 0, opt); if (size <= 0) return 0;
    const names = p.malloc(size); call(p, 'listxattr', from, names, size, opt); const list = new TextDecoder().decode(p.memory.bytes(names, size)).split('\0').filter(Boolean); p.free(names);
    for (const name of list) { const len = call(p, 'getxattr', from, name, 0, 0, 0, opt); if (len < 0) continue; const v = p.malloc(Math.max(len, 1)); call(p, 'getxattr', from, name, v, len, 0, opt); const r = call(p, 'setxattr', to, name, v, len, 0, opt); p.free(v); if (r !== 0) return -1; }
    return 0;
  };
  // one item (no recursion): a link, a directory or a file
  const copyItem = (p, run, from, to, flags, what) => {
    const nofollowSrc = !!(flags & CF.NOFOLLOW_SRC), s = statOf(p, from, !nofollowSrc); if (!s) return -1;
    const type = s.mode & S_IFMT, dst = statOf(p, to, false);
    if (dst && (flags & CF.EXCL)) return setErrno(p, E.EXIST);
    if (dst && (flags & CF.UNLINK) && (dst.mode & S_IFMT) !== S_IFDIR) call(p, 'unlink', to);
    if (what && status(p, run, what, STAGE.START, from, to) === 2) return setErrno(p, ECANCELED);
    if (type === S_IFLNK) {
      const buf = p.malloc(1024), k = call(p, 'readlink', from, buf, 1024); if (k < 0) { p.free(buf); return -1; } const target = new TextDecoder().decode(p.memory.bytes(buf, k)); p.free(buf);
      if (statOf(p, to, false)) call(p, 'unlink', to); if (call(p, 'symlink', target, to) !== 0) return -1;
    } else if (type === S_IFDIR) {
      if (!statOf(p, to, false) && call(p, 'mkdir', to, (s.mode & 0o7777) | 0o700) !== 0) return -1;
      if (flags & CF.XATTR) { status(p, run, RECURSE.COPY_XATTR, STAGE.START, from, to); if (copyXattrs(p, from, to, nofollowSrc) !== 0) return -1; status(p, run, RECURSE.COPY_XATTR, STAGE.FINISH, from, to); }
    } else {
      const sfd = ctx.openPathImpl(p, ctx.absPath(from), 0, 0); if (sfd < 0) return -1;
      const dfd = ctx.openPathImpl(p, ctx.absPath(to), 0x1 | 0x200, s.mode & 0o7777); if (dfd < 0) { call(p, 'close', sfd); return -1; }   // O_WRONLY | O_CREAT, the source's mode (less the umask) for a new file
      let r = 0; if (flags & CF.DATA) r = copyBytes(p, run, sfd, dfd);
      call(p, 'close', sfd); call(p, 'close', dfd); if (r) return -1;
      if (flags & CF.XATTR) { status(p, run, RECURSE.COPY_XATTR, STAGE.START, from, to); if (copyXattrs(p, from, to, nofollowSrc) !== 0) return -1; status(p, run, RECURSE.COPY_XATTR, STAGE.FINISH, from, to); }
      if (run.state && (flags & (CF.CLONE | CF.CLONE_FORCE))) run.state.cloned = true;   // an APFS clone is a copy that shares blocks: the lab's copy has the same contents
    }
    if ((flags & CF.STAT) && type !== S_IFLNK && type !== S_IFDIR) call(p, 'chmod', to, s.mode & 0o7777);
    if (what && status(p, run, what, STAGE.FINISH, from, to) === 2) return setErrno(p, ECANCELED);
    return 0;
  };
  // COPYFILE_RECURSIVE: into `to` (or to/<name of from> when `to` is an existing directory), depth first, links followed unless COPYFILE_NOFOLLOW_SRC
  const copyTree = (p, run, from, to, flags) => {
    const s = statOf(p, from, !(flags & CF.NOFOLLOW_SRC)); if (!s) return -1;
    if ((s.mode & S_IFMT) !== S_IFDIR) return copyItem(p, run, from, to, flags, RECURSE.FILE);
    if (copyItem(p, run, from, to, flags & ~CF.EXCL, RECURSE.DIR) !== 0) return -1;
    for (const e of listing(from) ?? []) { if (e.name === '.' || e.name === '..') continue; if (copyTree(p, run, join(from, e.name), join(to, e.name), flags & ~CF.EXCL) !== 0) return -1; }
    if (status(p, run, RECURSE.DIR_CLEANUP, STAGE.START, from, to) === 2) return setErrno(p, ECANCELED);
    if (flags & CF.STAT) call(p, 'chmod', to, s.mode & 0o7777);
    if (status(p, run, RECURSE.DIR_CLEANUP, STAGE.FINISH, from, to) === 2) return setErrno(p, ECANCELED);
    return 0;
  };
  const effective = flags => { let f = flags; if (f & (CF.CLONE | CF.CLONE_FORCE)) f |= CF.EXCL | CF.ACL | CF.STAT | CF.XATTR | CF.DATA | CF.NOFOLLOW_SRC; return f; };
  lib.copyfile = (p, c) => {
    const fromPtr = n(c, 0), toPtr = n(c, 1), stateAddr = n(c, 2), flags = effective(u32(c, 3));
    if (flags & CF.CHECK) throw new APKError('copyfile(COPYFILE_CHECK) is not implemented', { kind: 'libsystem-copyfile' });
    const state = stateAddr ? stateOf(p, stateAddr) : null, run = { state, stateAddr, copied: 0 };
    const from = fromPtr ? p.readString(fromPtr) : state?.src, to = toPtr ? p.readString(toPtr) : state?.dst;
    if (!from || !to) return setErrno(p, E.INVAL);
    if (state) { state.src = from; state.dst = to; state.copied = 0n; }
    let r;
    if (flags & CF.RECURSIVE) {
      const s = statOf(p, from, !(flags & CF.NOFOLLOW_SRC)); if (!s) return -1;
      const d = statOf(p, to, true), into = (s.mode & S_IFMT) === S_IFDIR && d && (d.mode & S_IFMT) === S_IFDIR ? join(to, from.replace(/\/+$/, '').split('/').pop()) : to;
      r = copyTree(p, run, from, into, flags);
    } else r = copyItem(p, run, from, to, flags, 0);
    if (r === 0 && (flags & CF.MOVE)) { const s = statOf(p, from, false); r = s && (s.mode & S_IFMT) === S_IFDIR ? removeTree(p, null, absolute(from), { recursive: true }) : call(p, 'unlink', from); }
    return r === 0 ? 0 : -1;
  };
  lib.fcopyfile = (p, c) => {
    const sfd = s32(c, 0), dfd = s32(c, 1), stateAddr = n(c, 2), flags = effective(u32(c, 3)), state = stateAddr ? stateOf(p, stateAddr) : null, run = { state, stateAddr, copied: 0 };
    const sd = ctx.fds.get(sfd), dd = ctx.fds.get(dfd); if (!sd || !dd) return setErrno(p, E.BADF);
    if (flags & CF.DATA) { if (copyBytes(p, run, sfd, dfd) !== 0) return -1; }
    if ((flags & CF.STAT) && sd.path) { const s = statOf(p, sd.path, true); if (s) call(p, 'fchmod', dfd, s.mode & 0o7777); }
    if ((flags & CF.XATTR) && sd.path && dd.path && copyXattrs(p, sd.path, dd.path, false) !== 0) return -1;
    return 0;
  };

  // ================= removefile =================
  const rstates = new Map();
  lib.removefile_state_alloc = p => { const a = p.malloc(16); p.memory.fill(a, 0, 16); rstates.set(a, { confirm: 0, confirmCtx: 0, error: 0, errorCtx: 0, status: 0, statusCtx: 0, errno: 0, cancelled: false }); return a; };
  lib.removefile_state_free = (p, c) => { if (!rstates.delete(n(c, 0))) return setErrno(p, E.INVAL); p.free(n(c, 0)); return 0; };
  const rstateOf = (p, a) => { const s = rstates.get(a); if (!s) throw new APKError(`removefile: 0x${a.toString(16)} is not a removefile_state_t the lab made (${p.describe(a)})`, { kind: 'libsystem-removefile' }); return s; };
  const RKEYS = { 1: 'confirm', 2: 'confirmCtx', 3: 'error', 4: 'errorCtx', 6: 'status', 7: 'statusCtx' };
  lib.removefile_state_set = (p, c) => { const s = rstateOf(p, n(c, 0)), key = u32(c, 1); if (key === 5) { s.errno = Number(c.x[2] & 0xffffffffn); return 0; } if (!RKEYS[key]) return setErrno(p, E.INVAL); s[RKEYS[key]] = n(c, 2); return 0; };
  lib.removefile_state_get = (p, c) => { const s = rstateOf(p, n(c, 0)), key = u32(c, 1), at = n(c, 2); if (key === 5) { p.memory.writeU32(at, s.errno); return 0; } if (key === 8) { p.memory.writePtr(at, 0); return 0; } if (!RKEYS[key]) return setErrno(p, E.INVAL); p.memory.writePtr(at, s[RKEYS[key]]); return 0; };
  lib.removefile_cancel = (p, c) => { rstateOf(p, n(c, 0)).cancelled = true; return 0; };
  const PROCEED = 0, SKIP = 1, STOP = 2;
  const ask = (p, s, fn, ctxArg, sa, path) => { if (!s?.[fn]) return PROCEED; const a = p.allocString(path); try { return Number(BigInt.asIntN(32, BigInt.asUintN(32, BigInt(p.call(s[fn], [sa, a, s[ctxArg]]))))); } finally { p.free(a); } };
  // depth first: each entry is confirmed (pre-order), files and links are unlinked, a directory is removed after its contents; a failure goes to the
  // error callback (PROCEED goes on, STOP ends with -1) or, with none, ends the removal with -1
  const removeTree = (p, sa, path, { recursive, keepRoot = false }) => {
    const s = sa ? rstates.get(sa) : null;
    const fail = at => { const e = errno(p); if (s) s.errno = e; const v = s?.error ? ask(p, s, 'error', 'errorCtx', sa, at) : STOP; if (v === STOP) { setErrno(p, e); return false; } return true; };
    const walk = (at, root) => {
      if (s?.cancelled) { setErrno(p, ECANCELED); return false; }
      const st = statOf(p, at, false); if (!st) return fail(at);
      const verdict = ask(p, s, 'confirm', 'confirmCtx', sa, at); if (verdict === STOP) { setErrno(p, ECANCELED); return false; } if (verdict === SKIP) return true;
      if ((st.mode & S_IFMT) === S_IFDIR) {
        if (!recursive) return true;   // Apple's removefile leaves a directory alone without REMOVEFILE_RECURSIVE
        for (const e of listing(at) ?? []) if (e.name !== '.' && e.name !== '..' && !walk(join(at, e.name), false)) return false;
        if (root && keepRoot) return true;
        if (call(p, 'rmdir', at) !== 0) return fail(at);
      } else if (call(p, 'unlink', at) !== 0) return fail(at);
      if (s?.status) ask(p, s, 'status', 'statusCtx', sa, at);
      return true;
    };
    return walk(path, true) ? 0 : -1;
  };
  lib.removefile = (p, c) => {
    const given = p.readString(n(c, 0)), sa = n(c, 1), flags = u32(c, 2);
    const parent = given.replace(/\/+$/, '').replace(/\/[^/]*$/, '') || (given.startsWith('/') ? '/' : '.'), base = given.replace(/\/+$/, '').split('/').pop();
    const canonical = join(ctx.absPath(absolute(parent)), base);   // the walk names paths in their canonical spelling (the error callback's path), as Apple's
    if (!statOf(p, canonical, false)) return -1;
    const r = removeTree(p, sa, canonical, { recursive: !!(flags & 0x1), keepRoot: !!(flags & 0x2) });
    if (r === 0) setErrno(p, 0); return r;
  };
  lib.removefileat = (p, c) => { const path = ctx.relPath(p, s32(c, 0), n(c, 1)); if (path === null) return -1; const tmp = p.allocString(path); try { return lib.removefile(p, { x: [BigInt(tmp), c.x[2], c.x[3]] }); } finally { p.free(tmp); } };
}
