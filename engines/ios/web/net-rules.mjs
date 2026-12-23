// Endpoint mocks, Blocked calls and Redirect hosts (Controls › Network): debugging tools the user sets, applied by the Worker's fetch transport
// (engines/binary/net-transport.mjs), its WebSocket transport and the web views to the app's requests. The rule model, its validation and its matching are the
// Android lab's own modules, copied by tools/sync-from-android.sh: lib/endpoint-mocks.js, lib/blocked-calls.js and lib/host-map.js. This file only gives
// them the shape the iOS transports call (URL objects, the first matching rule):
//   - a Blocked call is NOT made: the app gets at once the failure of a connection that cannot be made, NSURLErrorCannotConnectToHost (-1004), or
//     NSURLErrorCannotFindHost (-1003) for a host rule. It comes first, before the mocks, the allowed hosts, offline mode and Redirect hosts.
//   - an Endpoint mock is ANSWERED BY THE LAB with the configured status, reason, headers and body (text, or a file's bytes; gzip with Content-Encoding) after its
//     delay, and never reaches the network; the first enabled match in list order answers, after the blocked calls and before the allowed hosts, offline mode
//     and Redirect hosts.
//   - a Redirect host sends the exchange for one host to another destination; the app keeps its URL.
// Never silent: every hit is marked on the request in the Network panel ("mocked by" / "blocked by you" / "via"), counted, written to the trace and listed in
// the diagnostics summary. DOM-free: shared by the page (editing, storage) and the Worker (matching).
import { MOCK_METHODS, MOCK_MODES, MAX_MOCKS, defaultMock as androidDefaultMock, normalizeMock, validateMock, mockMatches, mockLabel, applyJsonMergePatch } from './lib/endpoint-mocks.js';
import { defaultBlock as androidDefaultBlock, normalizeBlock, validateBlock, blockMatches, blockLabel } from './lib/blocked-calls.js';
import { mapUrl, sanitizeHostMap } from './lib/host-map.js';

export const METHODS = MOCK_METHODS;
export const MAX_RULES = MAX_MOCKS;
export const defaultMock = androidDefaultMock;
export const defaultBlock = androidDefaultBlock;
export { MOCK_MODES, applyJsonMergePatch, normalizeMock, normalizeBlock, sanitizeHostMap };

/** A rule's problem in words, or null. */
export function validate(rule, kind) {
  const { errors } = kind === 'block' ? validateBlock(rule) : validateMock(rule);
  return errors.length ? errors.map((e) => e.message).join(' ') : null;
}
/** The label a rule is shown with (Network panel, trace, diagnostics summary): its name, else "METHOD url" or "host h". */
export const label = (r) => (r?.scope !== undefined && r?.status === undefined ? blockLabel(r) : mockLabel(r));

/** The rules compiled for matching (invalid or disabled ones left out): { mocks: [{ rule, compiled }], blocks: [{ rule, compiled }] }. */
export function compile({ mocks = [], blocks = [] } = {}) {
  const out = { mocks: [], blocks: [] };
  for (const raw of mocks ?? []) { const { errors, compiled, mock } = validateMock(raw); if (mock.enabled && !errors.length && compiled) out.mocks.push({ rule: mock, compiled }); }
  for (const raw of blocks ?? []) { const { errors, compiled, block } = validateBlock(raw); if (block.enabled && !errors.length && compiled) out.blocks.push({ rule: block, compiled }); }
  return out;
}
const asBytes = (body) => (body == null ? null : typeof body === 'string' ? new TextEncoder().encode(body) : body);
/** The first block that matches the request, or null. */
export function matchBlock(compiled, url, method) {
  const request = { method, url: String(url?.href ?? url) };
  for (const b of compiled.blocks) if (blockMatches(b.compiled, request)) return b.rule;
  return null;
}
/** The first enabled mock that matches, in list order: { rule, compiled } (compiled.response: { status, reason, headers [[name, value]], body Uint8Array, delayMs }), or null. */
export function matchMockRecord(compiled, url, method, body) {
  const request = { method, url: String(url?.href ?? url), body: asBytes(body) };
  for (const m of compiled.mocks) if (mockMatches(m.compiled, request)) return m;
  return null;
}
/** The first enabled mock that matches, in list order, or null. */
export function matchMock(compiled, url, method, body) { return matchMockRecord(compiled, url, method, body)?.rule ?? null; }

/**
 * The Redirect hosts rules of the network settings: `hostMap` ([{ from, to, enabled }], the Android lab's shape) or, from settings saved before it, the text
 * `redirects` ("host = http://127.0.0.1:8080", one per line or comma separated).
 */
export function redirectRules(settings) {
  if (Array.isArray(settings?.hostMap)) return settings.hostMap;
  return redirectsTextToHostMap(settings?.redirects);
}
export function redirectsTextToHostMap(text) {
  const out = [];
  for (const line of String(text ?? '').split(/[\n,]+/).map((s) => s.trim()).filter(Boolean)) {
    const m = /^(\S+)\s*(?:=|->|→)\s*(\S+)$/.exec(line);
    out.push(m ? { from: m[1], to: m[2], enabled: true } : { from: line, to: '', enabled: true });
  }
  return sanitizeHostMap(out);
}
/** Where the exchange for `url` goes: { url (URL), origin, key (the rule's key, for the hit counts), rule } for the first enabled rule that matches, or null. */
export function redirectFor(settings, url) {
  const mapped = mapUrl(String(url?.href ?? url), redirectRules(settings));
  if (!mapped) return null;
  const target = new URL(mapped.url);
  return { url: target, origin: target.origin, key: mapped.key, rule: mapped.rule, shape: mapped.shape };
}
