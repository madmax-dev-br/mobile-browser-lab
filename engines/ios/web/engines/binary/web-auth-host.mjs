// The guest side of the web sign-in sheet (ASWebAuthenticationSession; sysframeworks/NEEDED-FROM-OWNERS.md, lab-ui): one host function, installed by the page like the services front's, an embedder wait like a permission request.
//
//   const char *sysframeworks_host_web_authentication(const char *url, const char *callbackScheme, int32_t ephemeral)
//       Blocks the calling guest thread until the person has answered the page's sign-in sheet. Returns the callback URL (a string malloc'd in the guest, whose scheme is `callbackScheme`: the caller frees it) or NULL
//       when the person cancelled (the session ends with ASWebAuthenticationSessionErrorCodeCanceledLogin). `ephemeral` is prefersEphemeralWebBrowserSession (the sheet says so: a browser tab shares the browser's
//       sign-ins, the lab cannot isolate it).
//
// `request(url, scheme, ephemeral)` -> Promise<string | null> is the embedder's (the page's sheet). If the sysframeworks front's own host later defines the function, the first one found by the loader answers.
export function webAuthenticationHle({ request, onEvent = () => {} }) {
  return [{
    name: '/lab/web-authentication',
    create(process) {
      const lib = Object.create(null); let seq = 0;
      // the guest thread waits for the embedder and is run the function again when it is woken (waitForEmbedder): the request is made once per call, its state kept per thread (cpu) until the call has its answer
      const pending = new WeakMap();
      lib._sysframeworks_host_web_authentication = (p, c) => {
        let st = pending.get(c);
        if (!st) {
          const url = p.readString(Number(c.x[0] & 0x00ffffffffffffffn)), scheme = p.readString(Number(c.x[1] & 0x00ffffffffffffffn)), ephemeral = Number(c.x[2]) !== 0, id = ++seq;
          st = { id, scheme, done: false, value: null }; pending.set(c, st);
          onEvent('web-authentication-requested', { id, url, scheme, ephemeral });
          Promise.resolve(request(url, scheme, ephemeral)).then((value) => { st.value = value ?? null; st.done = true; process.threads?.wake?.(); }, () => { st.done = true; process.threads?.wake?.(); });
        }
        const r = p.waitForEmbedder(c, () => st.done, { what: `web sign-in ${st.id}` });
        if (r !== true) return r;
        pending.delete(c); onEvent('web-authentication-answered', { id: st.id, cancelled: st.value === null, scheme: st.scheme });
        return st.value === null ? 0n : BigInt(p.allocString(st.value));
      };
      return { name: '/lab/web-authentication', lib, lookup(symbol) { return typeof lib[symbol] === 'function' ? process.hostEntry('web-authentication ' + symbol, lib[symbol]) : null; } };
    },
  }];
}
