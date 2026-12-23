// Smaller parts of the lab's libSystem that the lab's libraries bind: the account database (getpw*_r, getgr*), getattrlist for the common attributes the
// libraries ask for, quotactl, vm_copy, vm_purgable_control, the message catalogs (catopen / catgets / catclose), named POSIX semaphores, ioctl on the
// lab's descriptors, sysdir's search paths, NXFindBestFatArch, _dyld_is_objc_constant and backtrace_image_offsets. What is not modelled fails by name.
import { APKError } from '../engine/apk-error.js';
import { BLOCKED } from '../engine/cpu.js';
import { n, s32, u32, setErrno, E } from './libc.js';
import { SYSDIR_PATHS } from './sysdir-table.js';

const ERANGE = 34, ENAMETOOLONG = 63, KERN_SUCCESS = 0, KERN_INVALID_ADDRESS = 1, KERN_INVALID_ARGUMENT = 4;

export function addSystemMisc(lib, data, ctx) {
  const call = (p, name, ...args) => { const tmp = [], x = args.map(a => { if (typeof a === 'string') { const s = p.allocString(a); tmp.push(s); return BigInt(s); } return BigInt.asUintN(64, BigInt(a)); });
    try { return Number(BigInt.asIntN(64, BigInt(lib[name](p, { x }) ?? 0))); } finally { for (const s of tmp) p.free(s); } };
  const enc = s => new TextEncoder().encode(s);

  // ---- accounts: the device's /etc/passwd and /etc/group entries an app can meet: root (0) and mobile (501), the user apps run as; groups wheel (0)
  // and mobile (501). root's entry is the one the iOS Simulator reference reports (home /var/root); mobile's is the device's (home /var/mobile).
  const D = ctx.device, U = D.user;   // the app's user: libsystem/device.js (getuid, getlogin and Foundation's user names read the same)
  const USERS = [{ name: 'root', passwd: '*', uid: 0, gid: 0, gecos: 'System Administrator', dir: '/var/root', shell: '/bin/sh' }, { name: U.name, passwd: '*', uid: D.uid, gid: D.gid, gecos: U.fullName, dir: U.home, shell: U.shell }];
  const GROUPS = [{ name: 'wheel', passwd: '*', gid: 0, members: ['root'] }, { name: U.group, passwd: '*', gid: D.gid, members: [] }];   // NOT YET MEASURED on a device: the member lists
  // strings (and the member array) laid out in the caller's buffer; false when it is too small
  const layout = (p, buf, size, strings, extraPtrs = 0) => {
    let at = buf; const end = buf + size, ptrs = [];
    const take = bytes => { if (at + bytes > end) return -1; const a = at; at += bytes; return a; };
    for (const s of strings) { const b = enc(s), a = take(b.length + 1); if (a < 0) return null; p.memory.copyIn(a, b); p.memory.setByte(a + b.length, 0); ptrs.push(a); }
    let array = 0; if (extraPtrs) { at = Math.ceil(at / 8) * 8;   /* addresses exceed 32 bits: no bitwise rounding */ array = take(8 * extraPtrs); if (array < 0) return null; }
    return { ptrs, array };
  };
  const writePasswd = (p, pw, u, buf, size) => {
    const l = layout(p, buf, size, [u.name, u.passwd, '', u.gecos, u.dir, u.shell]); if (!l) return false;
    const m = p.memory; m.fill(pw, 0, 72); m.writePtr(pw, l.ptrs[0]); m.writePtr(pw + 8, l.ptrs[1]); m.writeU32(pw + 16, u.uid); m.writeU32(pw + 20, u.gid);
    m.writePtr(pw + 32, l.ptrs[2]); m.writePtr(pw + 40, l.ptrs[3]); m.writePtr(pw + 48, l.ptrs[4]); m.writePtr(pw + 56, l.ptrs[5]); return true;
  };
  const writeGroup = (p, gr, g, buf, size) => {
    const l = layout(p, buf, size, [g.name, g.passwd, ...g.members], g.members.length + 1); if (!l) return false;
    const m = p.memory; m.fill(gr, 0, 32); m.writePtr(gr, l.ptrs[0]); m.writePtr(gr + 8, l.ptrs[1]); m.writeU32(gr + 16, g.gid); m.writePtr(gr + 24, l.array);
    g.members.forEach((_, i) => m.writePtr(l.array + 8 * i, l.ptrs[2 + i])); m.writePtr(l.array + 8 * g.members.length, 0); return true;
  };
  // the _r forms: (key, struct *, char *buf, size_t buflen, struct **result) -> 0 (result NULL when there is no such entry) or ERANGE
  const reentrant = (find, write) => (p, c) => { const e = find(p, c), out = n(c, 1), buf = n(c, 2), size = n(c, 3), result = n(c, 4);
    p.memory.writePtr(result, 0); if (!e) return 0; if (!write(p, out, e, buf, size)) return ERANGE; p.memory.writePtr(result, out); return 0; };
  const byUid = (p, c) => USERS.find(u => u.uid === u32(c, 0)), byUname = (p, c) => USERS.find(u => u.name === p.readString(n(c, 0)));
  const byGid = (p, c) => GROUPS.find(g => g.gid === u32(c, 0)), byGname = (p, c) => GROUPS.find(g => g.name === p.readString(n(c, 0)));
  lib.getpwuid_r = reentrant(byUid, writePasswd); lib.getpwnam_r = reentrant(byUname, writePasswd);
  lib.getgrgid_r = reentrant(byGid, writeGroup); lib.getgrnam_r = reentrant(byGname, writeGroup);
  const statics = new Map();   // the non-reentrant forms return one static entry per kind, rewritten by each call (as libinfo's)
  const fixed = (kind, size, find, write) => (p, c) => { const e = find(p, c); if (!e) return 0; let s = statics.get(kind); if (!s) { s = { struct: p.malloc(size), buf: p.malloc(1024) }; statics.set(kind, s); } write(p, s.struct, e, s.buf, 1024); return s.struct; };
  lib.getpwuid = fixed('pw', 72, byUid, writePasswd); lib.getpwnam = fixed('pw', 72, byUname, writePasswd);
  lib.getgrgid = fixed('gr', 32, byGid, writeGroup); lib.getgrnam = fixed('gr', 32, byGname, writeGroup);
  // getlogin / getlogin_r: the session's login name, the app's user (device.js)
  lib.getlogin = p => (ctx.loginName ??= p.allocString(U.name));
  lib.getlogin_r = (p, c) => { const b = enc(U.name), len = Number(n(c, 1)); if (b.length + 1 > len) return ERANGE; p.memory.copyIn(n(c, 0), b); p.memory.setByte(n(c, 0) + b.length, 0); return 0; };

  // ---- getattrlist / fgetattrlist / getattrlistat: the common attributes NAME, OBJTYPE, CRTIME, MODTIME, FILEID, FULLPATH, DATA_PROTECT_FLAGS and
  // RETURNED_ATTRS; any other attribute (or a volume, directory, file or fork attribute) fails by name. The data protection class of a file is the one it
  // was created with (open_dprotected_np) or given (F_SETPROTECTIONCLASS), else C (3, "until first user authentication"), the class iOS gives an app's
  // files by default; the lab encrypts nothing.
  const CMN = { NAME: 0x1, OBJTYPE: 0x8, CRTIME: 0x200, MODTIME: 0x400, FILEID: 0x2000000, FULLPATH: 0x8000000, DATA_PROTECT_FLAGS: 0x40000000, RETURNED_ATTRS: 0x80000000 };
  const SUPPORTED = Object.values(CMN).reduce((a, b) => (a | b) >>> 0, 0);
  const statBuf = p => ctx.attrStat ??= p.malloc(144);
  const attrs = (p, path, follow, alist, buf, size, options) => {
    const m = p.memory, bitmapcount = m.uint16(alist), common = m.readU32(alist + 4) >>> 0, others = [8, 12, 16, 20].map(o => m.readU32(alist + o));
    if (bitmapcount !== 5) return setErrno(p, E.INVAL);
    if ((common & ~SUPPORTED) || others.some(v => v)) throw new APKError(`getattrlist: attributes common 0x${(common & ~SUPPORTED).toString(16)} vol 0x${others[0].toString(16)} dir 0x${others[1].toString(16)} file 0x${others[2].toString(16)} fork 0x${others[3].toString(16)} are not implemented`, { kind: 'libsystem-getattrlist' });
    const b = statBuf(p); if (call(p, follow ? 'stat' : 'lstat', path, b) !== 0) return -1;
    const mode = m.uint16(b + 4), ino = m.read64(b + 8), mtime = m.read64(b + 48), mtimeNs = m.read64(b + 56), birthtime = m.read64(b + 80), birthtimeNs = m.read64(b + 88);
    const canonical = follow ? ctx.absPath(path) : (() => { const abs = path.startsWith('/') ? path : `${ctx.cwd ?? '/'}/${path}`, cut = abs.replace(/\/+$/, ''), i = cut.lastIndexOf('/'); return (ctx.absPath(cut.slice(0, i) || '/') + '/' + cut.slice(i + 1)).replace(/^\/\//, '/'); })();
    const name = canonical === '/' ? '/' : canonical.slice(canonical.lastIndexOf('/') + 1);
    const fixedParts = [], variable = [];   // each fixed part: { bytes, ref?: index of a variable item }
    const u32b = v => { const a = new Uint8Array(4); new DataView(a.buffer).setUint32(0, v >>> 0, true); return a; };
    const u64b = v => { const a = new Uint8Array(8); new DataView(a.buffer).setBigUint64(0, BigInt.asUintN(64, v), true); return a; };
    if (common & CMN.RETURNED_ATTRS) { const a = new Uint8Array(20); new DataView(a.buffer).setUint32(0, common >>> 0, true); fixedParts.push({ bytes: a }); }
    if (common & CMN.NAME) { variable.push(enc(name + '\0')); fixedParts.push({ bytes: new Uint8Array(8), ref: variable.length - 1 }); }
    if (common & CMN.OBJTYPE) { const t = mode & 0o170000; fixedParts.push({ bytes: u32b(t === 0o040000 ? 2 : t === 0o120000 ? 5 : t === 0o100000 ? 1 : 0) }); }
    if (common & CMN.CRTIME) { const a = new Uint8Array(16); a.set(u64b(birthtime), 0); a.set(u64b(birthtimeNs), 8); fixedParts.push({ bytes: a }); }
    if (common & CMN.MODTIME) { const a = new Uint8Array(16); a.set(u64b(mtime), 0); a.set(u64b(mtimeNs), 8); fixedParts.push({ bytes: a }); }
    if (common & CMN.FILEID) fixedParts.push({ bytes: u64b(ino) });
    if (common & CMN.FULLPATH) { variable.push(enc(canonical + '\0')); fixedParts.push({ bytes: new Uint8Array(8), ref: variable.length - 1 }); }
    if (common & CMN.DATA_PROTECT_FLAGS) fixedParts.push({ bytes: u32b(ctx.protectionClassOf?.(canonical) ?? 3) });   // the file's class (libsystem/container.js)
    const pad4 = k => (k + 3) & ~3;
    let off = 4; const placed = fixedParts.map(f => { const at = off; off += pad4(f.bytes.length); return at; });
    const varAt = []; for (const v of variable) { varAt.push(off); off += pad4(v.length); }
    const out = new Uint8Array(off); new DataView(out.buffer).setUint32(0, off, true);
    fixedParts.forEach((f, i) => { if (f.ref !== undefined) { const dv = new DataView(out.buffer, placed[i], 8); dv.setInt32(0, varAt[f.ref] - placed[i], true); dv.setUint32(4, variable[f.ref].length, true); } else out.set(f.bytes, placed[i]); });
    variable.forEach((v, i) => out.set(v, varAt[i]));
    const k = Math.min(size, out.length); if (k) m.copyIn(buf, out.subarray(0, k));   // the length word is the full size (as with FSOPT_REPORT_FULLSIZE)
    return 0;
  };
  lib.getattrlist = (p, c) => attrs(p, p.readString(n(c, 0)), !(u32(c, 4) & 0x1), n(c, 1), n(c, 2), n(c, 3), u32(c, 4));   // FSOPT_NOFOLLOW 0x1
  lib.fgetattrlist = (p, c) => { const d = ctx.fds.get(s32(c, 0)); if (!d?.path) return setErrno(p, E.BADF); return attrs(p, d.path, true, n(c, 1), n(c, 2), n(c, 3), u32(c, 4)); };
  lib.getattrlistat = (p, c) => { const path = ctx.relPath(p, s32(c, 0), n(c, 1)); if (path === null) return -1; return attrs(p, path, !(Number(c.x[5]) & 0x1), n(c, 2), n(c, 3), n(c, 4), Number(c.x[5])); };
  // ---- setattrlist / fsetattrlist / setattrlistat: CRTIME and MODTIME; any other attribute fails by name
  const SET_SUPPORTED = (CMN.CRTIME | CMN.MODTIME) >>> 0;
  const parseSetAttrs = (p, alist, buf, size) => {
    const m = p.memory, bitmapcount = m.uint16(alist), common = m.readU32(alist + 4) >>> 0, others = [8, 12, 16, 20].map(o => m.readU32(alist + o));
    if (bitmapcount !== 5) { setErrno(p, E.INVAL); return null; }
    if ((common & ~SET_SUPPORTED) || others.some(v => v)) throw new APKError(`setattrlist: attributes common 0x${(common & ~SET_SUPPORTED).toString(16)} vol 0x${others[0].toString(16)} dir 0x${others[1].toString(16)} file 0x${others[2].toString(16)} fork 0x${others[3].toString(16)} are not implemented`, { kind: 'libsystem-setattrlist' });
    const need = ((common & CMN.CRTIME) ? 16 : 0) + ((common & CMN.MODTIME) ? 16 : 0);
    if (size < need) { setErrno(p, E.INVAL); return null; }
    let off = 0, crtime = null, modtime = null;
    if (common & CMN.CRTIME) { crtime = [BigInt.asIntN(64, m.read64(buf + off)), BigInt.asIntN(64, m.read64(buf + off + 8))]; off += 16; }
    if (common & CMN.MODTIME) { modtime = [BigInt.asIntN(64, m.read64(buf + off)), BigInt.asIntN(64, m.read64(buf + off + 8))]; off += 16; }
    return { crtime, modtime };
  };
  lib.setattrlist = (p, c) => { const t = parseSetAttrs(p, n(c, 1), n(c, 2), n(c, 3)); return t ? ctx.setAttrTimes(p, p.readString(n(c, 0)), !(u32(c, 4) & 0x1), t.crtime, t.modtime) : -1; };
  lib.fsetattrlist = (p, c) => { const t = parseSetAttrs(p, n(c, 1), n(c, 2), n(c, 3)); return t ? ctx.setFdAttrTimes(p, s32(c, 0), t.crtime, t.modtime) : -1; };
  lib.setattrlistat = (p, c) => { const path = ctx.relPath(p, s32(c, 0), n(c, 1)); if (path === null) return -1; const t = parseSetAttrs(p, n(c, 2), n(c, 3), n(c, 4)); return t ? ctx.setAttrTimes(p, path, !(Number(c.x[5]) & 0x1), t.crtime, t.modtime) : -1; };
  // quotactl: the data volume is APFS, which has no quotas
  lib.quotactl = p => setErrno(p, E.NOTSUP);

  // ---- vm_copy(task, source, size, dest): the bytes copied within the process (a range outside its memory is KERN_INVALID_ADDRESS)
  lib.vm_copy = lib.mach_vm_copy = (p, c) => { const src = n(c, 1), size = n(c, 2), dst = n(c, 3); if (!size) return KERN_SUCCESS;
    if (!p.memory.contains(src, size) || !p.memory.contains(dst, size)) return KERN_INVALID_ADDRESS; p.memory.copyIn(dst, p.memory.bytes(src, size).slice()); return KERN_SUCCESS; };
  // ---- vm_purgable_control(task, address, control, int *state): the lab never reclaims memory, so a volatile region is never emptied
  const purgeable = new Map();   // address -> state (NONVOLATILE 0, VOLATILE 1, EMPTY 2)
  lib.vm_purgable_control = lib.mach_vm_purgable_control = (p, c) => {
    const addr = n(c, 1), control = s32(c, 2), at = n(c, 3);
    if (control === 0) { if (!at) return KERN_INVALID_ARGUMENT; const want = p.memory.int32(at) & 0x3, old = purgeable.get(addr) ?? 0; purgeable.set(addr, want); p.memory.setInt32(at, old); return KERN_SUCCESS; }   // VM_PURGABLE_SET_STATE
    if (control === 1) { if (!at) return KERN_INVALID_ARGUMENT; p.memory.setInt32(at, purgeable.get(addr) ?? 0); return KERN_SUCCESS; }   // VM_PURGABLE_GET_STATE
    if (control === 3) return KERN_SUCCESS;   // VM_PURGABLE_PURGE_ALL: nothing to purge
    return KERN_INVALID_ARGUMENT; };

  // ---- message catalogs: iOS has none, so catopen fails with ENOENT and catgets answers the default string
  lib.catopen = p => { setErrno(p, E.NOENT); return BigInt.asUintN(64, -1n); };
  lib.catgets = (p, c) => n(c, 3);   // errno unchanged, as Apple's
  lib.catclose = p => setErrno(p, E.BADF);

  // ---- named POSIX semaphores (in the process); unnamed ones do not exist on Darwin (sem_init: ENOSYS)
  const sems = new Map(), semByAddr = new Map();
  lib.sem_open = (p, c) => {
    const name = p.readString(n(c, 0)), oflag = s32(c, 1), sp = Number(c.x[31]);
    if (enc(name).length > 31) { setErrno(p, ENAMETOOLONG); return BigInt.asUintN(64, -1n); }
    let s = sems.get(name);
    if (s && (oflag & 0x200) && (oflag & 0x800)) { setErrno(p, E.EXIST); return BigInt.asUintN(64, -1n); }   // O_CREAT | O_EXCL
    if (!s) { if (!(oflag & 0x200)) { setErrno(p, E.NOENT); return BigInt.asUintN(64, -1n); } const value = p.memory.readU32(sp + 8); if (value > 0x7fff) { setErrno(p, E.INVAL); return BigInt.asUintN(64, -1n); }
      const addr = p.malloc(16); s = { name, value, addr }; sems.set(name, s); semByAddr.set(addr, s); }
    return s.addr; };
  const semOf = (p, a) => semByAddr.get(a) ?? null;
  lib.sem_post = (p, c) => { const s = semOf(p, n(c, 0)); if (!s) return setErrno(p, E.INVAL); s.value++; p.threads.wake(); return 0; };
  lib.sem_trywait = (p, c) => { const s = semOf(p, n(c, 0)); if (!s) return setErrno(p, E.INVAL); if (s.value <= 0) return setErrno(p, E.AGAIN); s.value--; return 0; };
  lib.sem_wait = (p, c) => { const s = semOf(p, n(c, 0)); if (!s) return setErrno(p, E.INVAL); const got = p.threads.wait(c, () => s.value > 0, { what: () => `sem_wait on "${s.name}"`, external: true }); if (got === BLOCKED) return BLOCKED; s.value--; return 0; };
  lib.sem_close = (p, c) => semOf(p, n(c, 0)) ? 0 : setErrno(p, E.INVAL);
  lib.sem_unlink = (p, c) => { const name = p.readString(n(c, 0)), s = sems.get(name); if (!s) return setErrno(p, E.NOENT); sems.delete(name); return 0; };   // open handles keep working
  lib.sem_init = lib.sem_destroy = lib.sem_getvalue = p => setErrno(p, E.NOSYS);

  // ---- ioctl(fd, request, ...) on the lab's descriptors: FIONREAD, FIONBIO, FIOCLEX/FIONCLEX, FIOASYNC; a terminal request is ENOTTY (no descriptor is a
  // terminal); any other request fails by name
  lib.ioctl = (p, c) => {
    const fd = s32(c, 0), req = u32(c, 1) >>> 0, d = ctx.fds.get(fd), arg = () => p.memory.readPtr(Number(c.x[31]));
    if (!d) return setErrno(p, E.BADF);
    switch (req) {
      case 0x4004667f: p.memory.setInt32(arg(), ctx.fdReady?.available(fd) ?? 0); return 0;   // FIONREAD
      case 0x8004667e: d.nonblock = p.memory.int32(arg()) !== 0; return 0;                     // FIONBIO
      case 0x20006601: case 0x20006602: return 0;   // FIOCLEX / FIONCLEX: close-on-exec (no exec ever happens in the process)
      case 0x8004667d: return p.memory.int32(arg()) ? setErrno(p, E.NOTTY) : 0;               // FIOASYNC: only a socket or terminal can signal
    }
    if (((req >> 8) & 0xff) === 0x74) return setErrno(p, E.NOTTY);   // 't': the terminal requests
    throw new APKError(`ioctl(${fd}, 0x${req.toString(16)}): the request is not implemented`, { kind: 'libsystem-ioctl' });
  };

  // ---- sysdir: the search paths as the iOS reference lists them (libsystem/sysdir-table.js); a mask other than one domain or all of them is the union
  // of its domains in sysdir's order (user, local, network, system), each path once
  const enums = new Map(); let enumSeq = 1;
  const pathsFor = (dir, mask) => { const exact = SYSDIR_PATHS[`${dir}/${mask}`]; if (exact || mask === 1 || mask === 2 || mask === 4 || mask === 8 || mask === 0xffff) return exact ?? [];
    const out = []; for (const d of [1, 2, 4, 8]) if (mask & d) for (const path of SYSDIR_PATHS[`${dir}/${d}`] ?? []) if (!out.includes(path)) out.push(path); return out; };
  lib.sysdir_start_search_path_enumeration = (p, c) => { const id = enumSeq++ << 8; enums.set(id, pathsFor(u32(c, 0), u32(c, 1))); return id; };
  lib.sysdir_get_next_search_path_enumeration = (p, c) => {
    const state = u32(c, 0), base = state & ~0xff, i = state & 0xff, list = enums.get(base); if (!list || i >= list.length) return 0;
    const b = enc(list[i]); p.memory.copyIn(n(c, 1), b); p.memory.setByte(n(c, 1) + b.length, 0); return base | (i + 1); };

  // ---- NXFindBestFatArch (mach-o/arch.h; the table and the other NXArchInfo calls are libsystem/libmacho.js): the device is arm64 (CPU_TYPE_ARM64,
  // CPU_SUBTYPE_ARM64_ALL, sysctl hw.cputype / hw.cpusubtype)
  const ARM64 = 0x0100000c;
  // NXFindBestFatArch(cputype, cpusubtype, struct fat_arch *, count): as Apple's (macho_best_slice), the best slice the LOCAL machine runs, whatever was
  // asked: on this arm64 (ARM64_ALL) device an arm64 entry of subtype ALL or V8; arm64e needs pointer authentication the device does not report
  lib.NXFindBestFatArch = (p, c) => {
    const at = n(c, 2), count = u32(c, 3), m = p.memory;
    for (const want of [0, 1]) for (let i = 0; i < count; i++) { const e = at + 20 * i; if (m.int32(e) === ARM64 && (m.readU32(e + 4) & 0x00ffffff) === want) return e; }
    return 0; };

  // ---- dyld: there is no shared cache, so no address is one of its Objective-C constants
  lib._dyld_is_objc_constant = () => 0;
  // backtrace_image_offsets(const void *const *addrs, struct image_offset *out, int count): each address as its image's UUID and its offset in the image
  lib.backtrace_image_offsets = (p, c) => {
    const addrs = n(c, 0), out = n(c, 1), count = s32(c, 2), m = p.memory;
    for (let i = 0; i < count; i++) {
      const a = m.readPtr(addrs + 8 * i), img = p.dyld.imageAt(a), e = out + 20 * i; m.fill(e, 0, 20);
      if (!img) continue;
      if (img.m.uuid) for (let k = 0; k < 16; k++) m.setByte(e + k, parseInt(img.m.uuid.slice(2 * k, 2 * k + 2), 16));
      m.writeU32(e + 16, a - img.base);
    }
  };
}
