let _p = null;
const _l = () => {
  if (_p) return _p;
  const u = new URL("./data/hidden-member-tables.json?v=c69b9d5d6e0e", import.meta.url).href;
  const hit = globalThis.__apkDataCache?.get(u);
  if (hit !== undefined) { globalThis.__apkDataCache.delete(u); return (_p = typeof hit === 'string' ? JSON.parse(hit) : hit); }
  const x = new XMLHttpRequest(); x.open('GET', u, false); x.send(null);
  if (x.status !== 200 && x.status !== 0) throw new Error('Data asset HTTP ' + x.status + ': ' + u);
  return (_p = JSON.parse(x.responseText));
};
export default new Proxy({}, { get(_t, p) { return _l()[p]; }, has(_t, p) { return p in _l(); }, ownKeys() { return Reflect.ownKeys(_l()); }, getOwnPropertyDescriptor(_t, p) { return Object.getOwnPropertyDescriptor(_l(), p); } });