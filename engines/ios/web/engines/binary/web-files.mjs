// The app's own files for a web view (WKWebView loadFileURL:allowingReadAccessToURL: and loadHTMLString:baseURL: with a file URL; ../../../../uikit/NEEDED-FROM-OWNERS.md "lab-ui (the page): web views", ops 2 and 9).
// The page's iframe has no access to the app's files, and it must not be given any: the Worker (which holds the app's bundle files) rewrites the document so that every RELATIVE reference
// (stylesheets, scripts, images, media, fonts, @import, url()) that lies inside the read-access directory becomes a `data:` URL carrying that file's bytes, and the frame gets the result as a srcdoc.
// What it does not serve is named, never answered: a reference outside the read access, a file the bundle does not have, a file over the size caps. Nothing here makes a request: every byte comes from
// `read(path)`, the app's files the engine already has mounted.
//   - links (`<a href>`, `<area>`) and form actions to other files are not followed (the page does not see in-frame navigation); they are made inert and listed;
//   - scripts' own imports and fetch / XMLHttpRequest of relative files from the framed page are not served (the frame has no file system): the references the page can SEE (attributes and CSS) are;
//   - `<base>` is removed (a relative reference is resolved against the document's own path), and listed.
// Pure functions: no DOM, no network, no globals but btoa and TextDecoder, so tests/webfiles.test.mjs runs them in Node.

const MIME = { html: 'text/html', htm: 'text/html', css: 'text/css', js: 'text/javascript', mjs: 'text/javascript', json: 'application/json', txt: 'text/plain', svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', ico: 'image/x-icon', bmp: 'image/bmp', woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf', mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', pdf: 'application/pdf', xml: 'application/xml' };
export const LIMITS = { file: 8 * 1048576, total: 48 * 1048576, cssDepth: 6 };

/** `file:///a/b%20c` or `/a/b c` as the plain path `/a/b c` (query and fragment cut); null for anything else. */
export function toPath(u) {
  if (typeof u !== 'string' || !u) return null;
  if (u.startsWith('/')) return normalize(u.split(/[?#]/)[0]);
  const m = /^file:\/\/[^/]*(\/[^?#]*)/i.exec(u); if (!m) return null;
  try { return normalize(decodeURIComponent(m[1])); } catch { return null; }
}
/** Removes `.`, `..` and repeated slashes. A `..` above the root stays at the root. */
export function normalize(p) { const out = []; for (const part of p.split('/')) { if (!part || part === '.') continue; if (part === '..') out.pop(); else out.push(part); } return `/${out.join('/')}`; }
const dirOf = (p) => p.slice(0, p.lastIndexOf('/')) || '/';
const join = (dir, rel) => normalize(`${dir}/${rel}`);
const extOf = (p) => (p.includes('.') ? p.slice(p.lastIndexOf('.') + 1).toLowerCase() : '');
const b64 = (bytes) => { let s = ''; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000)); return btoa(s); };
const SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

/**
 * @param {object} o
 * @param {string} o.html       the document (read by UIKit in the app, or the app's string)
 * @param {string} o.baseDir    the guest directory relative references are resolved against (the document's own directory, or the base URL's directory)
 * @param {string} o.readAccess the allowed directory or single file (guest path or file URL)
 * @param {(path: string) => (Uint8Array|null|undefined)} o.read  the app's files already mounted: bytes, or null for a file or directory that is not there
 * @returns {{ html: string, served: {path: string, bytes: number, type: string}[], refused: {ref: string, from: string, why: string}[], links: string[], notes: string[], baseDir: string, allowed: string|null }}
 */
export function resolveDocument({ html, baseDir, readAccess, read, limits = LIMITS }) {
  const allowed = toPath(readAccess), served = new Map(), refused = [], links = [], notes = [], cache = new Map();
  let total = 0;
  const inside = (p) => allowed !== null && (p === allowed || p.startsWith(allowed === '/' ? '/' : `${allowed}/`));
  const refuse = (ref, from, why) => { if (!refused.some((r) => r.ref === ref && r.from === from)) refused.push({ ref, from, why }); return null; };
  // one reference -> a data: URL (served) or null (refused, named) or undefined (not ours: absolute, fragment, data, ...)
  const fetchRef = (ref, base, from, depth) => {
    const r = ref.trim(); if (!r || r.startsWith('#')) return undefined;
    let p;
    if (SCHEME.test(r)) { if (!/^file:/i.test(r)) return undefined; p = toPath(r); if (p === null) return refuse(ref, from, 'not a file URL the lab can read'); }
    else if (r.startsWith('//')) return undefined;
    else { let rel; try { rel = decodeURIComponent(r.split(/[?#]/)[0]); } catch { return refuse(ref, from, 'not a valid URL'); } p = rel.startsWith('/') ? normalize(rel) : join(base, rel); }
    if (!inside(p)) return refuse(ref, from, `${p} is outside the read access ${allowed ?? '(none given)'}`);
    if (cache.has(p)) return cache.get(p) ?? refuse(ref, from, `${p}: a stylesheet that imports itself (directly or through others)`);
    const bytes = read(p);
    if (!bytes) return refuse(ref, from, `${p} is not among the app's bundle files (a file the app wrote into its data container is not readable by the page yet)`);
    if (bytes.length > limits.file) return refuse(ref, from, `${p} is ${(bytes.length / 1048576).toFixed(1)} MiB, over the ${limits.file / 1048576} MiB a web view's file may be`);
    if (total + bytes.length > limits.total) return refuse(ref, from, `${p}: the files of this document already total ${(total / 1048576).toFixed(1)} MiB, over ${limits.total / 1048576} MiB`);
    total += bytes.length; cache.set(p, null);   // a cycle (a stylesheet importing itself) meets null: refused
    const type = MIME[extOf(p)] ?? 'application/octet-stream';
    let out;
    if (type === 'text/css') {
      if (depth >= limits.cssDepth) return refuse(ref, from, `${p}: stylesheets import each other more than ${limits.cssDepth} deep`);
      const css = rewriteCss(new TextDecoder().decode(bytes), dirOf(p), p, depth + 1);
      out = `data:text/css;charset=utf-8;base64,${b64(new TextEncoder().encode(css))}`;
    } else out = `data:${type};base64,${b64(bytes)}`;
    cache.set(p, out); served.set(p, { path: p, bytes: bytes.length, type }); return out;
  };
  const empty = (ref, tag) => (/^(script)$/i.test(tag) ? 'data:text/javascript,' : /^(link|style)$/i.test(tag) ? 'data:text/css,' : 'data:,');
  function rewriteCss(css, base, from, depth) {
    const url = (m, q, ref) => { const d = fetchRef(ref, base, from, depth); return d === undefined ? m : `url(${q}${d === null ? 'data:,' : d}${q})`; };
    return css.replace(/@import\s+(?:url\(\s*)?(["'])([^"']+)\1\s*\)?/gi, (m, q, ref) => { const d = fetchRef(ref, base, from, depth); return d === undefined ? m : `@import ${q}${d === null ? 'data:text/css,' : d}${q}`; })
      .replace(/url\(\s*(["']?)([^"')]+)\1\s*\)/gi, url);
  }
  const attr = /\s([^\s"'<>\/=]+)(?:\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
  const rewriteTag = (tag, name, rest, here) => {
    const lname = name.toLowerCase();
    if (lname === 'base') { notes.push(`<base${rest.replace(/\s+/g, ' ')}> removed: relative references are resolved against the document's own path`); return ''; }
    const out = rest.replace(attr, (m, an, full, dq, sq, bare) => {
      const a = an.toLowerCase(), val = dq ?? sq ?? bare; if (val === undefined) return m;
      const quote = dq !== undefined ? '"' : sq !== undefined ? "'" : '"', set = (v) => ` ${an}=${quote}${v.replace(/"/g, '&quot;')}${quote}`;
      if ((a === 'src' && lname !== 'iframe' && lname !== 'frame') || a === 'poster' || (a === 'href' && lname === 'link') || (a === 'data' && lname === 'object')) { const d = fetchRef(val, here, `<${lname} ${a}>`, 0); return d === undefined ? m : set(d === null ? empty(val, lname) : d); }
      if (a === 'src' && (lname === 'iframe' || lname === 'frame')) { const d = SCHEME.test(val.trim()) || val.trim().startsWith('//') || val.trim().startsWith('#') ? undefined : fetchRef(val, here, `<${lname} src>`, 0); return d === undefined ? m : set(d === null ? 'about:blank' : d); }
      if (a === 'srcset') return set(val.split(',').map((c) => { const [u, ...desc] = c.trim().split(/\s+/); const d = u ? fetchRef(u, here, `<${lname} srcset>`, 0) : undefined; return [d === undefined ? u : d === null ? 'data:,' : d, ...desc].join(' '); }).join(', '));
      if (a === 'style') return set(rewriteCss(val, here, `<${lname} style>`, 0));
      if ((a === 'href' && (lname === 'a' || lname === 'area')) && !val.trim().startsWith('#') && !SCHEME.test(val.trim()) && !val.trim().startsWith('//')) { links.push(val); return ` ${an}="#" data-lab-href="${val.replace(/"/g, '&quot;')}"`; }
      if (a === 'action' && lname === 'form' && !SCHEME.test(val.trim()) && !val.trim().startsWith('//')) { links.push(val); return ` ${an}="#" data-lab-action="${val.replace(/"/g, '&quot;')}"`; }
      return m;
    });
    return `<${name}${out}>`;
  };
  // the document: tags outside script and style bodies and comments; style bodies get their url()s
  const here = normalize(baseDir ?? '/');
  let out = '', i = 0; const src = String(html ?? '');
  const tagRe = /<!--[\s\S]*?-->|<(script|style)(\s[^>]*)?>([\s\S]*?)<\/\1\s*>|<([a-zA-Z][^\s>\/]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/gi;
  for (let m; (m = tagRe.exec(src));) {
    out += src.slice(i, m.index); i = tagRe.lastIndex;
    if (m[0].startsWith('<!--')) out += m[0];
    else if (m[1]) { const open = rewriteTag(`<${m[1]}${m[2] ?? ''}>`, m[1], m[2] ?? '', here); out += `${open}${m[1].toLowerCase() === 'style' ? rewriteCss(m[3], here, '<style>', 0) : m[3]}</${m[1]}>`; }
    else out += rewriteTag(m[0], m[4], m[5], here);
  }
  out += src.slice(i);
  return { html: out, served: [...served.values()], refused, links, notes, baseDir: here, allowed };
}
