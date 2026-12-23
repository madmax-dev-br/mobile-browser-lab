export const CA_CERTIFICATES_SOURCE = Object.freeze({"project":"platform/system/ca-certificates","tag":"android-13.0.0_r1","commit":"45dbcd031d38cd72431580445a9bea773f9e0f95","count":129});
let _p = null;
const _l = () => {
  if (_p) return _p;
  const u = new URL("./data/ca-certificates.json?v=c69b9d5d6e0e", import.meta.url).href;
  const hit = globalThis.__apkDataCache?.get(u);
  if (hit !== undefined) { globalThis.__apkDataCache.delete(u); return (_p = typeof hit === 'string' ? JSON.parse(hit) : hit); }
  const x = new XMLHttpRequest(); x.open('GET', u, false); x.send(null);
  if (x.status !== 200 && x.status !== 0) throw new Error('Data asset HTTP ' + x.status + ': ' + u);
  return (_p = JSON.parse(x.responseText));
};
export const CA_CERTIFICATES = new Proxy({}, { get(_t, p) { return _l()[p]; }, has(_t, p) { return p in _l(); }, ownKeys() { return Reflect.ownKeys(_l()); }, getOwnPropertyDescriptor(_t, p) { return Object.getOwnPropertyDescriptor(_l(), p); } });