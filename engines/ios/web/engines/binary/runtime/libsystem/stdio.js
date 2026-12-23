// stdio and file descriptors of the lab's libSystem. Descriptors 0/1/2 are the runner's stdin (empty unless given), stdout and stderr; files of the virtual
// device (the app bundle, the system image) open read-only; nothing reaches the host's file system. FILE is Darwin's 152-byte struct with _p/_r/_w kept at 0,
// so the inline __sputc / __sgetc macros always call __swbuf / __srget, which are the lab's.
import { tolerate } from './tolerant.js';
import { APKError } from '../engine/apk-error.js';
import { formatC, slots, varargs, latinToBytes, EncodingError } from './format.js';
import { scanC, stringInput, streamInput } from './scanf.js';
import { fpHostCall, hasFloatConversion } from './fp-host.js';
import { n, s32, u32, setErrno, E } from './libc.js';

const O_ACCMODE = 3, O_CREAT = 0x200, O_TRUNC = 0x400, O_APPEND = 8;

export function addStdio(lib, data, ctx) {
  const fds = ctx.fds = new Map([[0, { kind: 'stdin', data: ctx.stdin ?? new Uint8Array(0), pos: 0 }], [1, { kind: 'out', write: b => ctx.write(1, b) }], [2, { kind: 'out', write: b => ctx.write(2, b) }]]);
  const files = ctx.files = new Map();   // FILE* -> { fd, eof, error, ungot }
  const nextFd = ctx.nextFd = () => { let fd = 3; while (fds.has(fd)) fd++; return fd; };
  const fmtOpts = p => ({ readString: (ptr, max) => { const all = p.memory.cString(ptr); return max !== undefined && max < all.length ? all.subarray(0, max) : all; }, readWide: (ptr, max) => { const out = []; for (let a = ptr; out.length < (max ?? Infinity); a += 4) { const cp = p.memory.readU32(a); if (!cp) break; out.push(cp); } return out; }, storeCount: (at, count, size) => p.memory.write(at, BigInt(count), size) , wide: ctx.ctypeUtf8?.(p) ? 'utf8' : 'c' });
  // the formatted bytes, or null with errno EILSEQ when a wide character has no C-locale encoding (the printf functions then return -1)
  const format = (p, fmtPtr, args) => { if (p.memory.fpPrecise === true && hasFloatConversion(p.readString(fmtPtr))) fpHostCall(p.activeCpu, 'printf'); try { return latinToBytes(formatC(p.memory.cString(fmtPtr), args, fmtOpts(p))); } catch (error) { if (!(error instanceof EncodingError)) throw error; setErrno(p, error.errno); return null; } };
  ctx.formatBytes = format;
  // A stream's end-of-file and error state live in its FILE's _flags (offset 16: __SEOF 0x20, __SERR 0x40), where the header's macros read and write them
  // (feof_unlocked, ferror_unlocked and clearerr_unlocked are __sfeof, __sferror and __sclearerr); the lab's functions read and write the same bits.
  // The record holds the process only through a WeakRef and its accessors are class methods: no closure over the process lives in a per-FILE object
  // (V8 keeps closures made at a literal's allocation site for the Worker's life, which pinned the first process that opened a FILE).
  class FileRecord {
    constructor(p, f, fd) { this.fd = fd; this.ungot = []; this.f = f; this.proc = new WeakRef(p); }
    #bit(bit) { return (this.proc.deref().memory.int16(this.f + 16) & bit) !== 0; }
    #set(bit, v) { const m = this.proc.deref().memory, old = m.int16(this.f + 16); m.setInt16(this.f + 16, v ? old | bit : old & ~bit); }
    get eof() { return this.#bit(0x20); } set eof(v) { this.#set(0x20, v); }
    get error() { return this.#bit(0x40); } set error(v) { this.#set(0x40, v); }
  }
  const makeFile = (p, fd) => {
    const f = p.malloc(152); p.memory.fill(f, 0, 152); p.memory.setInt16(f + 18, fd);
    files.set(f, new FileRecord(p, f, fd)); return f;
  };
  ctx.makeFile = makeFile;   // libsystem/memstreams.js
  ctx.stdFiles = p => ctx.std ??= [makeFile(p, 0), makeFile(p, 1), makeFile(p, 2)];
  for (const [name, i] of [['__stdinp', 0], ['__stdoutp', 1], ['__stderrp', 2]]) data[name] = p => { const v = p.malloc(8); p.memory.writePtr(v, ctx.stdFiles(p)[i]); return v; };
  ctx.fileState = (p, f) => files.get(Number(f)) ?? null;   // a stream's state (error, eof) for the wide-character functions (libsystem/wide.js)
  ctx.formatBytes = (p, fmtPtr, args) => format(p, fmtPtr, args); ctx.fileWrite = (p, f, bytes) => fwrite(p, f, bytes); ctx.fileOf = (p, f) => fileOf(p, f); ctx.fileGetc = (p, f) => getc(p, f);
  const fileOf = (p, f) => { const s = files.get(Number(f)); if (!s) throw new APKError(`stdio: FILE* 0x${Number(f).toString(16)} is not a stream the lab opened`, { kind: 'libsystem-stdio' }); return s; };

  const fdWrite = (p, fd, bytes) => { if (bytes === null) return -1; const d = fds.get(fd); if (!d) return setErrno(p, E.BADF); if (d.kind === 'mem') return d.write ? d.write(p, bytes) : setErrno(p, E.BADF); if (d.kind === 'out') { d.write(bytes); return bytes.length; } if (d.kind === 'file' && d.writable) { if (d.append) d.pos = d.node.data.length; const cur = d.node.data, end = d.pos + bytes.length; let out = cur; if (end > cur.length) { out = new Uint8Array(end); out.set(cur); } out.set(bytes, d.pos); d.node.data = d.data = out; d.pos = end; if (ctx.stampNode) ctx.stampNode(d.node); else d.node.mtime = Math.floor((ctx.wallMs?.() ?? Date.now()) / 1000); return bytes.length; } return setErrno(p, E.BADF); };
  const fdRead = (p, fd, len) => { const d = fds.get(fd); if (!d) return null; if (d.kind === 'mem') { if (!d.read) { setErrno(p, E.BADF); return null; } return d.read(p, len); } if (d.kind === 'out') return null; const out = d.data.subarray(d.pos, Math.min(d.data.length, d.pos + len)); d.pos += out.length; return out; };
  // a small writable tree for files the program creates (in memory, per process): /tmp and the app's own data container
  const scratch = ctx.scratch = new Map();
  const openPath = (p, path, flags, mode = 0o644) => {
    if (ctx.openPathImpl) return ctx.openPathImpl(p, path, flags, mode);   // libsystem/container.js
    const acc = flags & O_ACCMODE;
    if (scratch.has(path) || (acc !== 0 && (path.startsWith('/tmp/') || path.startsWith(ctx.home ?? '\0')))) {
      let node = scratch.get(path); if (!node) { if (!(flags & O_CREAT)) return setErrno(p, E.NOENT); node = { data: new Uint8Array(0) }; scratch.set(path, node); }
      if (flags & O_TRUNC) node.data = new Uint8Array(0);
      const fd = nextFd(); fds.set(fd, { kind: 'file', node, get data() { return this.node.data; }, set data(v) { this.node.data = v; }, pos: flags & O_APPEND ? node.data.length : 0, writable: acc !== 0, accmode: acc, path }); return fd;
    }
    const bytes = ctx.vfs(path); if (!bytes) return setErrno(p, E.NOENT);
    if (acc !== 0) return setErrno(p, E.ACCES);   // the app bundle and the system image are read-only, as on a device
    const fd = nextFd(); fds.set(fd, { kind: 'file', data: bytes, pos: 0, path }); return fd;
  };
  lib.write = (p, c) => { const len = n(c, 2); return fdWrite(p, s32(c, 0), len ? p.memory.bytes(n(c, 1), len).slice() : new Uint8Array(0)); };
  lib.writev = (p, c) => { let total = 0; for (let i = 0; i < s32(c, 2); i++) { const base = p.memory.readPtr(n(c, 1) + 16 * i), len = p.memory.readPtr(n(c, 1) + 16 * i + 8); if (len) { const r = fdWrite(p, s32(c, 0), p.memory.bytes(base, len).slice()); if (r < 0) return r; total += r; } } return total; };
  lib.read = (p, c) => { const out = fdRead(p, s32(c, 0), n(c, 2)); if (!out) return setErrno(p, E.BADF); if (out.length) p.memory.copyIn(n(c, 1), out); return out.length; };
  lib.open = (p, c) => openPath(p, p.readString(n(c, 0)), s32(c, 1));
  lib.openat = (p, c) => openPath(p, p.readString(n(c, 1)), s32(c, 2));
  lib.close = (p, c) => fds.delete(s32(c, 0)) ? 0 : setErrno(p, E.BADF);
  lib.lseek = (p, c) => { const d = fds.get(s32(c, 0)); if (!d || d.kind !== 'file') return setErrno(p, d ? E.SPIPE : E.BADF); const off = Number(BigInt.asIntN(64, c.x[1])), whence = s32(c, 2); d.pos = whence === 0 ? off : whence === 1 ? d.pos + off : d.data.length + off; return d.pos; };
  lib.isatty = (p, c) => { setErrno(p, E.NOTTY); return 0; };   // the runner's streams are pipes, not terminals
  const writeStat = (p, at, size, mode) => { const mem = p.memory; mem.fill(at, 0, 144); mem.setUint16(at + 4, mode); mem.setUint16(at + 6, 1); mem.write64(at + 96, BigInt(size)); mem.writeU32(at + 112, 4096); };   // struct stat (64-bit inode): st_mode at 4, st_nlink at 6, st_size at 96, st_blksize at 112
  lib.fstat = (p, c) => { const d = fds.get(s32(c, 0)); if (!d) return setErrno(p, E.BADF); writeStat(p, n(c, 1), d.data?.length ?? 0, d.kind === 'file' ? 0o100444 : 0o010600); return 0; };
  lib.stat = lib.lstat = (p, c) => { const path = p.readString(n(c, 0)), node = scratch.get(path), bytes = node?.data ?? ctx.vfs(path); if (bytes) { writeStat(p, n(c, 1), bytes.length, 0o100444); return 0; } if (ctx.isDir?.(path)) { writeStat(p, n(c, 1), 0, 0o040555); return 0; } return setErrno(p, E.NOENT); };
  lib.access = (p, c) => { const path = p.readString(n(c, 0)); return scratch.has(path) || ctx.vfs(path) || ctx.isDir?.(path) ? 0 : setErrno(p, E.NOENT); };

  // readlink / realpath over the virtual file system: it has no symbolic links of its own (the app bundle and the system image are mounted as files), so a
  // path that exists is not a link (EINVAL) and one that does not exist is ENOENT, as on a device where it is absent (no /etc/localtime: the zone is UTC)
  const existsPath = path => (path = ctx.absPath ? ctx.absPath(path) : path, 0) || scratch.has(path) || !!ctx.vfs(path) || !!ctx.isDir?.(path);
  lib.readlink = (p, c) => setErrno(p, existsPath(p.readString(n(c, 0))) ? E.INVAL : E.NOENT);
  lib.readlinkat = (p, c) => setErrno(p, existsPath(p.readString(n(c, 1))) ? E.INVAL : E.NOENT);
  const normalize = path => { const out = []; for (const part of path.split('/')) { if (part === '' || part === '.') continue; if (part === '..') out.pop(); else out.push(part); } return '/' + out.join('/'); };
  lib['realpath$DARWIN_EXTSN'] = lib.realpath = (p, c) => {
    let path = p.readString(n(c, 0)); if (ctx.absPath) path = ctx.absPath(path); if (!path.startsWith('/')) path = (ctx.cwd ?? '/') + '/' + path; path = normalize(path);
    if (!existsPath(path)) { setErrno(p, E.NOENT); return 0; }
    const bytes = new TextEncoder().encode(path + '\0'); const out = n(c, 1) || p.malloc(1024); p.memory.copyIn(out, bytes); return out;
  };
  // ---- directories over the virtual file system (struct dirent with 64-bit inodes: d_ino 8, d_seekoff 8, d_reclen 2, d_namlen 2, d_type 1, d_name[1024])
  const dirs = new Map();
  const openDir = (p, path) => { const entries = ctx.fsList ? ctx.fsList(path) : ctx.vfs.list?.(path) ?? null; if (!entries) { setErrno(p, (ctx.fsExists ? ctx.fsExists(path) : ctx.vfs(path)) ? E.NOTDIR : E.NOENT); return 0; } const d = p.malloc(32), ent = p.malloc(1048); p.memory.fill(d, 0, 32); dirs.set(d, { entries: [{ name: '.', kind: 'dir' }, { name: '..', kind: 'dir' }, ...entries], at: 0, ent, path }); return d; };
  lib.opendir = lib['opendir$INODE64'] = (p, c) => openDir(p, ctx.absPath ? ctx.absPath(p.readString(n(c, 0))) : p.readString(n(c, 0)));
  lib.readdir = lib['readdir$INODE64'] = (p, c) => {
    const d = dirs.get(n(c, 0)); if (!d) { setErrno(p, E.BADF); return 0; } if (d.at >= d.entries.length) return 0;
    const e = d.entries[d.at++], name = new TextEncoder().encode(e.name), mem = p.memory; mem.fill(d.ent, 0, 24);
    mem.write64(d.ent, BigInt(ctx.inodeOf ? ctx.inodeOf(e.name === '.' ? d.path : e.name === '..' ? (d.path.slice(0, d.path.lastIndexOf('/')) || '/') : `${d.path === '/' ? '' : d.path}/${e.name}`) : d.at + 1)); mem.write64(d.ent + 8, BigInt(d.at)); mem.setUint16(d.ent + 16, 24 + name.length + 1); mem.setUint16(d.ent + 18, name.length); mem.setByte(d.ent + 20, e.kind === 'dir' ? 4 : e.kind === 'link' ? 10 : 8);
    mem.setUint16(d.ent + 18, name.length); mem.copyIn(d.ent + 21, name); mem.setByte(d.ent + 21 + name.length, 0); return d.ent;   // d_namlen at 18, d_name at 21
  };
  lib.closedir = (p, c) => { const d = dirs.get(n(c, 0)); if (!d) return setErrno(p, E.BADF); dirs.delete(n(c, 0)); if (d.fd !== undefined) fds.delete(d.fd); p.free(d.ent); p.free(n(c, 0)); return 0; };
  lib.rewinddir = (p, c) => { const d = dirs.get(n(c, 0)); if (d) d.at = 0; };
  // fdopendir: a DIR over an open directory descriptor (closedir closes it); dirfd: the descriptor of a DIR (opened on first use for one from opendir)
  lib.fdopendir = (p, c) => { const fd = s32(c, 0), f = fds.get(fd); if (!f) { setErrno(p, E.BADF); return 0; } if (f.kind !== 'dir') { setErrno(p, E.NOTDIR); return 0; } const d = openDir(p, f.path); if (d) dirs.get(d).fd = fd; return d; };
  lib['fdopendir$INODE64'] = lib.fdopendir;
  lib.dirfd = (p, c) => { const d = dirs.get(n(c, 0)); if (!d) return setErrno(p, E.BADF); if (d.fd === undefined) { d.fd = nextFd(); fds.set(d.fd, { kind: 'dir', path: d.path, data: new Uint8Array(0), pos: 0 }); } return d.fd; };
  // ---- FILE streams
  // fopen modes: r w a, + for both directions, x (O_EXCL: fails with EEXIST when the file exists); "e" is accepted and does nothing, as macOS 27.2 measures (tests/src/libc-gaps.c)
  const modeFlags = mode => { const plus = mode.includes('+'), x = mode.includes('x') ? 0x800 : 0; if (mode[0] === 'r') return plus ? 2 : 0; if (mode[0] === 'w') return (plus ? 2 : 1) | O_CREAT | O_TRUNC | x; if (mode[0] === 'a') return (plus ? 2 : 1) | O_CREAT | O_APPEND | x; return -1; };
  lib.fopen = (p, c) => { const flags = modeFlags(p.readString(n(c, 1))); if (flags < 0) { setErrno(p, E.INVAL); return 0; } const fd = openPath(p, p.readString(n(c, 0)), flags); return fd < 0 ? 0 : makeFile(p, fd); };
  lib['fopen$DARWIN_EXTSN'] = (p, c) => lib.fopen(p, c);
  // fdopen: the mode must fit the descriptor's access (EINVAL otherwise, as macOS: a "w" stream over a read-only descriptor)
  lib.fdopen = lib['fdopen$DARWIN_EXTSN'] = (p, c) => {
    const fd = s32(c, 0), d = fds.get(fd); if (!d) return (setErrno(p, E.BADF), 0);
    const want = modeFlags(p.readString(n(c, 1))); if (want < 0) return (setErrno(p, E.INVAL), 0);
    const acc = d.accmode ?? (d.writable ? 2 : d.kind === 'out' ? 1 : 0), w = want & O_ACCMODE;
    if ((w === 0 && acc === 1) || (w === 1 && acc === 0) || (w === 2 && acc !== 2)) return (setErrno(p, E.INVAL), 0);
    return makeFile(p, fd);
  };
  // freopen(path, mode, stream): the stream (the same FILE*) on a new open of path, kept on its own descriptor number (as FreeBSD's and Darwin's: the new file
  // is moved onto the old number), so freopen of stdout keeps writing to descriptor 1; a NULL path reopens the same file with the new mode; a failure closes
  // the stream and answers NULL with errno
  lib.freopen = lib['freopen$UNIX2003'] = (p, c) => {
    const stream = n(c, 2), s = fileOf(p, stream), flags = modeFlags(p.readString(n(c, 1)));
    if (flags < 0) { lib.fclose(p, { x: [BigInt(stream)] }); return (setErrno(p, E.INVAL), 0); }
    const path = n(c, 0) ? p.readString(n(c, 0)) : fds.get(s.fd)?.path;
    if (!path) { lib.fclose(p, { x: [BigInt(stream)] }); return (setErrno(p, E.BADF), 0); }
    const old = s.fd, fd = openPath(p, path, flags);
    if (fd < 0) { const err = p.memory.readU32(p.errnoAddress); lib.fclose(p, { x: [BigInt(stream)] }); p.memory.writeU32(p.errnoAddress, err); return 0; }
    if (fd !== old) { fds.set(old, fds.get(fd)); fds.delete(fd); }
    Object.assign(s, { fd: old, eof: false, error: false, ungot: [] }); p.memory.setInt16(stream + 18, old); return stream;
  };
  // tmpfile: a new file in the temporary directory, opened for update and already unlinked (it goes away with its last descriptor)
  let tmpSeq = 0;
  lib.tmpfile = p => {
    const dir = (ctx.env?.TMPDIR ?? '/tmp/').replace(/\/?$/, '/');
    for (;;) { const path = `${dir}tmpfile.${(++tmpSeq).toString(36)}`, fd = openPath(p, path, 2 | O_CREAT | O_TRUNC | 0x800);
      if (fd >= 0) { const at = p.allocString(path); lib.unlink?.(p, { x: [BigInt(at)] }); p.free(at); return makeFile(p, fd); }
      if (p.memory.readU32(p.errnoAddress) !== E.EXIST) return 0; }
  };
  lib.fclose = (p, c) => { const s = fileOf(p, n(c, 0)), d = fds.get(s.fd); const r = d?.kind === 'mem' && d.close ? d.close(p) : 0; fds.delete(s.fd); files.delete(n(c, 0)); p.free(n(c, 0)); return r < 0 ? -1 : 0; };
  lib.fileno = (p, c) => Math.max(-1, fileOf(p, n(c, 0)).fd);   // a memory or callback stream has none (-1, as macOS)
  const fwrite = (p, f, bytes) => { const s = fileOf(p, f); s.orient ||= -1; const r = fdWrite(p, s.fd, bytes); if (r >= 0 && r < bytes.length) s.error = true;   // a short write (a full fmemopen buffer, a callback's short count)
    // a byte operation orients an unoriented stream (fwide, libsystem/wide.js)
  if (r < 0) { s.error = true; return -1; } return r; };
  lib.fwrite = (p, c) => { const size = n(c, 1), count = n(c, 2); if (!size || !count) return 0; const r = fwrite(p, n(c, 3), p.memory.bytes(n(c, 0), size * count).slice()); return r < 0 ? 0 : Math.floor(r / size); };
  // fread: bytes pushed back with ungetc come first
  lib.fread = (p, c) => { const size = n(c, 1), count = n(c, 2), s = fileOf(p, n(c, 3)); s.orient ||= -1; if (!size || !count) return 0; const pushed = []; while (s.ungot.length && pushed.length < size * count) pushed.push(s.ungot.pop()); const rest = fdRead(p, s.fd, size * count - pushed.length); const out = pushed.length ? Uint8Array.from([...pushed, ...(rest ?? [])]) : rest; if (!out) { s.error = true; return 0; } if (out.length) p.memory.copyIn(n(c, 0), out); if (out.length < size * count) s.eof = true; return Math.floor(out.length / size); };
  lib.fputs = (p, c) => fwrite(p, n(c, 1), p.memory.cString(n(c, 0)).slice()) < 0 ? -1 : 0;
  lib.puts = (p, c) => { const s = p.memory.cString(n(c, 0)), b = new Uint8Array(s.length + 1); b.set(s); b[s.length] = 10; return fwrite(p, ctx.stdFiles(p)[1], b) < 0 ? -1 : 0; };
  lib.fputc = lib.putc = lib.putc_unlocked = lib.fputc_unlocked = (p, c) => fwrite(p, n(c, 1), Uint8Array.of(u32(c, 0) & 0xff)) < 0 ? -1 : u32(c, 0) & 0xff;
  lib.putchar = lib.putchar_unlocked = (p, c) => fwrite(p, ctx.stdFiles(p)[1], Uint8Array.of(u32(c, 0) & 0xff)) < 0 ? -1 : u32(c, 0) & 0xff;
  lib.__swbuf = (p, c) => { const f = n(c, 1); p.memory.writeU32(f + 12, 0); return fwrite(p, f, Uint8Array.of(u32(c, 0) & 0xff)) < 0 ? -1 : u32(c, 0) & 0xff; };
  const getc = ctx.getcOf = (p, f) => { const s = fileOf(p, f); s.orient ||= -1; if (s.ungot.length) return s.ungot.pop(); const out = fdRead(p, s.fd, 1); if (!out || !out.length) { s.eof = true; return -1; } return out[0]; };
  lib.fgetc = lib.getc = lib.getc_unlocked = (p, c) => BigInt.asUintN(64, BigInt(getc(p, n(c, 0))));
  lib.getchar = p => BigInt.asUintN(64, BigInt(getc(p, ctx.stdFiles(p)[0])));
  lib.__srget = (p, c) => { p.memory.writeU32(n(c, 0) + 8, 0); return BigInt.asUintN(64, BigInt(getc(p, n(c, 0)))); };
  lib.ungetc = (p, c) => { const ch = s32(c, 0); if (ch < 0) return BigInt.asUintN(64, -1n); fileOf(p, n(c, 1)).orient ||= -1; fileOf(p, n(c, 1)).ungot.push(ch & 0xff); fileOf(p, n(c, 1)).eof = false; return ch & 0xff; };
  lib.fgets = (p, c) => { const buf = n(c, 0), size = s32(c, 1), f = n(c, 2); if (size < 1) return 0; let i = 0; while (i < size - 1) { const ch = getc(p, f); if (ch < 0) break; p.memory.setByte(buf + i++, ch); if (ch === 10) break; } if (!i) return 0; p.memory.setByte(buf + i, 0); return buf; };
  lib.feof = (p, c) => fileOf(p, n(c, 0)).eof ? 1 : 0;
  lib.ferror = (p, c) => fileOf(p, n(c, 0)).error ? 1 : 0;
  lib.clearerr = (p, c) => { const s = fileOf(p, n(c, 0)); s.eof = s.error = false; };
  lib.fflush = () => 0;   // the lab's streams are unbuffered: each write reaches the descriptor at once
  lib.setvbuf = lib.setbuf = lib.setlinebuf = p => { tolerate(p, 'stdio buffering'); return 0; };
  lib.fseek = lib.fseeko = (p, c) => { const s = fileOf(p, n(c, 0)), d = fds.get(s.fd); if (d?.kind === 'mem') { const r = d.seek(p, Number(BigInt.asIntN(64, c.x[1])), s32(c, 2)); if (r < 0) return -1; s.eof = false; s.ungot = []; return 0; } if (!d || d.kind !== 'file') return setErrno(p, E.SPIPE); const off = Number(BigInt.asIntN(64, c.x[1])), whence = s32(c, 2); d.pos = whence === 0 ? off : whence === 1 ? d.pos + off : d.data.length + off; s.eof = false; s.ungot = []; return 0; };
  lib.ftell = lib.ftello = (p, c) => { const d = fds.get(fileOf(p, n(c, 0)).fd); if (d?.kind === 'mem') return d.tell(); return d?.kind === 'file' ? d.pos : setErrno(p, E.SPIPE); };
  lib.rewind = (p, c) => { c.x[1] = 0n; c.x[2] = 0n; lib.fseek(p, c); };
  lib.flockfile = lib.funlockfile = p => { tolerate(p, 'stream locks'); }; lib.ftrylockfile = p => { tolerate(p, 'stream locks'); return 0; };
  lib.perror = (p, c) => { const e = p.memory.readU32(p.errnoAddress), prefix = n(c, 0) ? p.readString(n(c, 0)) + ': ' : ''; c.x[0] = BigInt(e); const text = p.readString(lib.strerror(p, c)); ctx.write(2, new TextEncoder().encode(`${prefix}${text}\n`)); };

  // ---- printf family: named arguments in registers, the rest in 8-byte stack slots (varargs) or behind a va_list pointer
  const out = (p, f, bytes) => bytes === null || fwrite(p, f, bytes) < 0 ? -1 : bytes.length;
  lib.printf = (p, c) => out(p, ctx.stdFiles(p)[1], format(p, n(c, 0), varargs(c)));
  lib.vprintf = (p, c) => out(p, ctx.stdFiles(p)[1], format(p, n(c, 0), slots(p.memory, c.x[1])));
  lib.fprintf = (p, c) => out(p, n(c, 0), format(p, n(c, 1), varargs(c)));
  lib.vfprintf = (p, c) => out(p, n(c, 0), format(p, n(c, 1), slots(p.memory, c.x[2])));
  lib.dprintf = (p, c) => fdWrite(p, s32(c, 0), format(p, n(c, 1), varargs(c)));
  lib.vdprintf = (p, c) => fdWrite(p, s32(c, 0), format(p, n(c, 1), slots(p.memory, c.x[2])));
  const toBuffer = (p, buf, size, bytes) => { if (bytes === null) return -1; if (size > 0) { const k = Math.min(bytes.length, size - 1); if (k) p.memory.copyIn(buf, bytes.subarray(0, k)); p.memory.setByte(buf + k, 0); } return bytes.length; };
  lib.sprintf = (p, c) => toBuffer(p, n(c, 0), Infinity, format(p, n(c, 1), varargs(c)));
  lib.vsprintf = (p, c) => toBuffer(p, n(c, 0), Infinity, format(p, n(c, 1), slots(p.memory, c.x[2])));
  lib.snprintf = (p, c) => toBuffer(p, n(c, 0), n(c, 1), format(p, n(c, 2), varargs(c)));
  // ---- the scanf family (libsystem/scanf.js); the result is the number of assignments, or EOF (-1)
  const scanRet = r => BigInt.asUintN(64, BigInt(r));
  const scanString = (p, str, fmt, args) => scanFloat(p, fmt) ?? scanRet(scanC(p.memory.cString(fmt).slice(), stringInput(p.memory, str), args, p.memory, { utf8: !!ctx.ctypeUtf8?.(p) }));
  const scanFloat = (p, fmt) => { if (p.memory.fpPrecise === true && hasFloatConversion(p.readString(fmt))) fpHostCall(p.activeCpu, 'scanf'); };
  const scanFile = (p, f, fmt, args) => { scanFloat(p, fmt); const s = fileOf(p, f); return scanRet(scanC(p.memory.cString(fmt).slice(), streamInput(() => getc(p, f), ch => { s.ungot.push(ch); s.eof = false; }), args, p.memory, { utf8: !!ctx.ctypeUtf8?.(p) })); };
  ctx.scanString = scanString; ctx.scanFile = scanFile;   // the wscanf family (libsystem/wide.js)
  lib.sscanf = (p, c) => scanString(p, n(c, 0), n(c, 1), varargs(c));
  lib.vsscanf = (p, c) => scanString(p, n(c, 0), n(c, 1), slots(p.memory, c.x[2]));
  lib.fscanf = (p, c) => scanFile(p, n(c, 0), n(c, 1), varargs(c));
  lib.vfscanf = (p, c) => scanFile(p, n(c, 0), n(c, 1), slots(p.memory, c.x[2]));
  lib.scanf = (p, c) => scanFile(p, ctx.stdFiles(p)[0], n(c, 0), varargs(c));
  lib.vscanf = (p, c) => scanFile(p, ctx.stdFiles(p)[0], n(c, 0), slots(p.memory, c.x[1]));
  lib.vsnprintf = (p, c) => toBuffer(p, n(c, 0), n(c, 1), format(p, n(c, 2), slots(p.memory, c.x[3])));
  const chk = (bytes, room, what) => { if (bytes !== null && bytes.length + 1 > room) throw new APKError(`${what}: ${bytes.length + 1} bytes into a ${room}-byte buffer (buffer overflow detected)`, { kind: 'libsystem-chk' }); return bytes; };
  lib.__sprintf_chk = (p, c) => toBuffer(p, n(c, 0), Infinity, chk(format(p, n(c, 3), varargs(c)), Number(c.x[2]), '__sprintf_chk'));
  lib.__vsprintf_chk = (p, c) => toBuffer(p, n(c, 0), Infinity, chk(format(p, n(c, 3), slots(p.memory, c.x[4])), Number(c.x[2]), '__vsprintf_chk'));
  lib.__snprintf_chk = (p, c) => { if (c.x[1] > c.x[3]) throw new APKError('__snprintf_chk: maxlen exceeds the object size', { kind: 'libsystem-chk' }); return toBuffer(p, n(c, 0), n(c, 1), format(p, n(c, 4), varargs(c))); };
  lib.__vsnprintf_chk = (p, c) => { if (c.x[1] > c.x[3]) throw new APKError('__vsnprintf_chk: maxlen exceeds the object size', { kind: 'libsystem-chk' }); return toBuffer(p, n(c, 0), n(c, 1), format(p, n(c, 4), slots(p.memory, c.x[5]))); };
  const toAlloc = (p, dest, bytes) => { if (bytes === null) { p.memory.writePtr(dest, 0); return -1; } const a = p.malloc(bytes.length + 1); if (bytes.length) p.memory.copyIn(a, bytes); p.memory.setByte(a + bytes.length, 0); p.memory.writePtr(dest, a); return bytes.length; };
  lib.asprintf = (p, c) => toAlloc(p, n(c, 0), format(p, n(c, 1), varargs(c)));
  lib.vasprintf = (p, c) => toAlloc(p, n(c, 0), format(p, n(c, 1), slots(p.memory, c.x[2])));
}
