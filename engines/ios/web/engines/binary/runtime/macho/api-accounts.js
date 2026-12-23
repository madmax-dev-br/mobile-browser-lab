// Accounting of expensive library calls, so a stop says how much work an API did ("expensive calls" under the diagnostics summary's "Where the time went").
// The method is exact and does not touch the app: the lab's own libraries (CommonCrypto, Security) call three lab functions of libSystem at the entry and the
// return of the few public APIs known to be expensive (security/src/commoncrypto, src/Security):
//   lab_api_enter(api, a, b, c)   the call starts: its arguments (what the API's table below says they are) and the thread's instruction count are noted
//   lab_api_leave(api)            the call returns: the instructions the thread ran since the entry are added (inclusive of the calls it made)
//   lab_api_count(api, a, bytes)  a cheap API, counted only: one call and its bytes
// A host function does what the guest could see no difference of (it returns at once, writes no guest memory), so no guest behavior changes. A call still running
// when the run stops (the usual case of a stop in a key derivation) is reported as in progress, with the instructions it has taken so far. Off: launch option
// apiAccounts: false (the functions then return at once); the cost on is measured in tests/api-accounts.test.mjs.
const CC_PRF = { 1: 'SHA1', 2: 'SHA224', 3: 'SHA256', 4: 'SHA384', 5: 'SHA512' };   // CCPseudoRandomAlgorithm (kCCPRFHmacAlgSHA1 = 1 ... kCCPRFHmacAlgSHA512 = 5)
const DIGESTS = { 1: 'MD5', 2: 'SHA1', 3: 'SHA224', 4: 'SHA256', 5: 'SHA384', 6: 'SHA512' };   // the lab's numbering of the one-shot digests (security/src/commoncrypto/cc_internal.h)
const HMAC_ALGS = { 0: 'SHA1', 1: 'MD5', 2: 'SHA256', 3: 'SHA384', 4: 'SHA512', 5: 'SHA224' };   // CCHmacAlgorithm
// SecKey calls (security/src/Security/SecKey.c): a = the key's kind (1 RSA, 2 EC; 0 not known), b = its size in bits (the size asked for, for a generation)
const secKey = (a, b) => a === 1 ? `RSA ${b} bits` : a === 2 ? `EC P-${b}` : '';
// id -> { name, span (instructions measured between entry and return), describe(a, b, c) -> the key of the group the call is counted in }
export const APIS = {
  1: { name: 'CCKeyDerivationPBKDF', span: true, key: (a, b, c) => `PRF ${CC_PRF[a] ?? `#${a}`}, rounds ${b}, derived ${c} bytes` },
  2: { name: 'CCCalibratePBKDF', span: true, key: (a, b) => `PRF ${CC_PRF[a] ?? `#${a}`}, target ${b} ms` },
  3: { name: 'CC_<digest> one-shot', span: false, key: a => DIGESTS[a] ?? `#${a}` },
  4: { name: 'CCHmac one-shot', span: false, key: a => HMAC_ALGS[a] ?? `#${a}` },
  10: { name: 'SecKeyCreateRandomKey', span: true, key: secKey },
  11: { name: 'SecKeyGeneratePair', span: true, key: secKey },
  12: { name: 'SecKeyCreateSignature', span: true, key: secKey },
  13: { name: 'SecKeyVerifySignature', span: true, key: secKey },
  14: { name: 'SecKeyCreateEncryptedData', span: true, key: secKey },
  15: { name: 'SecKeyCreateDecryptedData', span: true, key: secKey },
  16: { name: 'SecKeyCopyKeyExchangeResult', span: true, key: secKey },
};
const MAX_GROUPS = 40;

export class ApiAccounts {
  constructor(process) { this.process = process; this.apis = new Map(); this.open = new Map(); this.on = true; }
  record(id) {
    let r = this.apis.get(id); if (r) return r;
    const def = APIS[id]; this.apis.set(id, r = { id, name: def?.name ?? `api ${id}`, calls: 0, instructions: 0, bytes: 0, groups: new Map(), otherGroups: 0 }); return r;
  }
  group(r, id, a, b, c) {
    let k; try { k = APIS[id]?.key(Number(a), Number(b), Number(c)) ?? ''; } catch { k = ''; }
    let g = r.groups.get(k); if (!g) { if (r.groups.size >= MAX_GROUPS) { r.otherGroups++; return null; } r.groups.set(k, g = { key: k, calls: 0, instructions: 0, bytes: 0 }); }
    return g;
  }
  enter(cpu, id, a, b, c) {
    if (!this.on) return;
    const r = this.record(id), g = this.group(r, id, a, b, c); r.calls++; if (g) g.calls++;
    let stack = this.open.get(cpu); if (!stack) this.open.set(cpu, stack = []);
    stack.push({ id, steps: cpu.steps, group: g, a, b, c });
  }
  leave(cpu, id) {
    if (!this.on) return;
    const stack = this.open.get(cpu); if (!stack) return;
    let i = stack.length - 1; while (i >= 0 && stack[i].id !== id) i--;   // a call unwound by longjmp or an exception left no return: frames above the match are dropped
    if (i < 0) return;
    const e = stack[i]; stack.length = i; const n = cpu.steps - e.steps, r = this.record(id);
    r.instructions += n; if (e.group) e.group.instructions += n;
    if (!stack.length) this.open.delete(cpu);
  }
  /** Big-number functions the host computed for Security (libsystem/host-bignum.js): kind (exptmod, invmod, lucas, trialdiv, ecmul, ec2mul, eccheck) and the modulus's bits; ms the host's
   *  time (kind null: time only). Their instructions are not in the guest's steps. */
  hostBignum(kind, bits, ms) {
    const h = this.hostBig ??= { ms: 0, byKind: new Map() }; h.ms += ms; if (!kind) return;
    let k = h.byKind.get(kind); if (!k) h.byKind.set(kind, k = new Map()); k.set(bits, (k.get(bits) ?? 0) + 1);
  }
  /** Compressions the host computed for lab_cc_hmac_rounds (libsystem/host-crypto.js): their instructions are not in the guest's steps. */
  host(alg, blocks) { const h = this.hostWork ??= { calls: 0, blocks: 0, byAlg: new Map() }; h.calls++; h.blocks += blocks; h.byAlg.set(alg, (h.byAlg.get(alg) ?? 0) + blocks); }
  count(id, a, bytes) {
    if (!this.on) return;
    const r = this.record(id), g = this.group(r, id, a, 0, 0); r.calls++; r.bytes += bytes; if (g) { g.calls++; g.bytes += bytes; }
  }
}

/** The lab functions of libSystem (libsystem/index.js): the process's ApiAccounts, made by launch (macho/launch.js). */
export function addApiAccounts(lib) {
  lib.lab_api_enter = (p, c) => { const a = p.apiAccounts; if (a) a.enter(c, Number(c.x[0]), c.x[1], c.x[2], c.x[3]); };
  lib.lab_api_leave = (p, c) => { const a = p.apiAccounts; if (a) a.leave(c, Number(c.x[0])); };
  lib.lab_api_count = (p, c) => { const a = p.apiAccounts; if (a) a.count(Number(c.x[0]), c.x[1], Number(c.x[2])); };
}

const fmtN = n => n >= 1e9 ? `${(n / 1e9).toFixed(2)} G` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)} k` : String(n);
/**
 * The report: { apis: [{ api, calls, instructions, bytes, groups: [{ detail, calls, instructions, bytes }], inProgress: [{ thread, detail, instructions }] }] }, biggest
 * first (instructions, then calls), and `total` (instructions of all threads) for the share. Instructions are inclusive of the calls a call made.
 */
export function apiAccountsReport(process) {
  const acc = process?.apiAccounts; if (!acc || !acc.apis.size) return null;
  const threadOf = cpu => { for (const t of process.threads?.threads?.values() ?? []) if (t.cpu === cpu) return t.main ? 'main thread' : `thread ${t.tid}${t.name ? ` "${t.name}"` : ''}`; return 'a thread'; };
  const total = [...(process.threads?.threads?.values() ?? [])].reduce((s, t) => s + (t.cpu?.steps ?? 0), 0);
  const inProgress = new Map();
  for (const [cpu, stack] of acc.open) for (const e of stack) { const l = inProgress.get(e.id) ?? inProgress.set(e.id, []).get(e.id); l.push({ thread: threadOf(cpu), detail: e.group?.key ?? '', instructions: cpu.steps - e.steps }); }
  const apis = [...acc.apis.values()].map(r => ({ api: r.name, id: r.id, span: APIS[r.id]?.span !== false, calls: r.calls, instructions: r.instructions, bytes: r.bytes, otherGroups: r.otherGroups,
    groups: [...r.groups.values()].sort((x, y) => y.instructions - x.instructions || y.calls - x.calls).map(g => ({ detail: g.key, calls: g.calls, instructions: g.instructions, bytes: g.bytes })), inProgress: inProgress.get(r.id) ?? [] }));
  apis.forEach(a => { a.instructionsWithOpen = a.instructions + a.inProgress.reduce((s, x) => s + x.instructions, 0); });
  apis.sort((x, y) => y.instructionsWithOpen - x.instructionsWithOpen || y.calls - x.calls);
  const hw = acc.hostWork, hb = acc.hostBig;
  const big = hb && hb.byKind.size ? { ms: Math.round(hb.ms), kinds: [...hb.byKind].map(([kind, m]) => ({ kind, calls: [...m.values()].reduce((x, y) => x + y, 0), byBits: [...m].sort((x, y) => x[0] - y[0]).map(([b, c]) => `${b} bits x${c}`).join(', ') })) } : null;
  return { total, apis, host: hw ? { calls: hw.calls, blocks: hw.blocks, byPrf: [...hw.byAlg].map(([a, b]) => `${CC_PRF[a] ?? `#${a}`} ${b}`).join(', ') } : null, hostBignum: big };
}

/** The report as text lines: "CCKeyDerivationPBKDF x 3 (PRF SHA384, rounds 100000, derived 48 bytes x3; 119.8 M instructions = 99.9% of 119.9 M)". */
export function apiAccountsLines(rep) {
  if (!rep) return [];
  const L = ['expensive calls (instructions include the calls a call made; each call is reported by the lab\'s own library, no guest code differs):'];
  for (const a of rep.apis) {
    const kinds = a.groups.length + a.otherGroups, shown = a.groups.slice(0, 3);
    const detail = shown.map(g => `${g.detail ? `${g.detail} ` : ''}x${g.calls}${!a.span && g.bytes ? `, ${fmtN(g.bytes)} bytes` : ''}`).join('; ') + (kinds > shown.length ? `; and ${kinds - shown.length} more kinds` : '');
    const work = a.span ? `${fmtN(a.instructionsWithOpen)} instructions${rep.total ? ` = ${(100 * a.instructionsWithOpen / rep.total).toFixed(1)}% of ${fmtN(rep.total)}` : ''}` : `${fmtN(a.bytes)} bytes in all`;
    L.push(`  ${a.api} x ${a.calls} (${detail}${detail && work ? '; ' : ''}${work})${a.inProgress.length ? `, ${a.inProgress.length} of them still running at the end` : ''}`);
    for (const p of a.inProgress) L.push(`    running at the end: ${p.detail ? `${p.detail}, ` : ''}${p.thread}, ${fmtN(p.instructions)} instructions so far`);
  }
  if (rep.host) L.push(`  computed by the host, not by guest instructions (libsystem/host-crypto.js; off with hostCrypto: false): ${rep.host.blocks} hash compressions of PBKDF2 rounds in ${rep.host.calls} calls (${rep.host.byPrf})`);
  if (rep.hostBignum) {
    const KIND = { exptmod: 'modular exponentiations', lucas: 'strong Lucas tests', invmod: 'modular inverses', ecmul: 'EC scalar multiplications', ec2mul: 'EC double scalar multiplications (verification)', eccheck: 'EC public-key order checks', trialdiv: 'trial divisions by the first 256 primes' };
    L.push(`  computed by the host, not by guest instructions (libsystem/host-bignum.js; off with hostCrypto: false): Security's big numbers, ${rep.hostBignum.ms} ms of host time: ${rep.hostBignum.kinds.map(k => `${k.calls} ${KIND[k.kind] ?? k.kind} (${k.byBits})`).join('; ')}`);
  }
  return L;
}

/** The API that dominates a run (at least `minShare` of all its instructions, finished plus in progress), or null: { api, detail, percent, calls, inProgress }. */
export function dominantApi(rep, minShare = 0.5) {
  if (!rep?.total) return null;
  const top = rep.apis.filter(a => a.span).sort((x, y) => y.instructionsWithOpen - x.instructionsWithOpen)[0];
  if (!top || top.instructionsWithOpen < minShare * rep.total) return null;
  const g = top.groups[0];
  return { api: top.api, detail: top.inProgress[0]?.detail || g?.detail || '', percent: Math.round(1000 * top.instructionsWithOpen / rep.total) / 10, calls: top.calls, inProgress: top.inProgress.length };
}
