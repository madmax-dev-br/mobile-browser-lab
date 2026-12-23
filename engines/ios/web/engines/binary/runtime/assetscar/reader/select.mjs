// Rendition selection: given a name and the device/trait environment, pick the rendition
// iOS would use. Rules from Apple's documented asset-catalog behaviour (trait matching:
// idiom, display scale, user interface style + contrast, display gamut, size classes) and
// from what actool emits; what is ASSUMED is marked so in FORMAT.md ("Selection").
//
// traits: {
//   idiom: 'phone'|'pad'|...           (default 'phone')
//   scale: 1|2|3                        (default 3)
//   appearance: 'light'|'dark'          (default 'light')
//   highContrast: bool                  (default false)
//   gamut: 'sRGB'|'P3'                  (default 'P3', like every current iPhone)
//   sizeClassHorizontal / sizeClassVertical: 'compact'|'regular'|'any'
//   deploymentTarget: number            (the OS's own key value; default: newest present)
//   graphicsClass / memoryClass: number (default: highest present)
//   localization: name                  (default none)
//   decodable: fn(rendition)->bool      (optional: only consider renditions the caller can decode,
//                                        when at least one can)
// }
const IDIOM_IDS = { universal: 0, phone: 1, pad: 2, tv: 3, car: 4, watch: 5, marketing: 6, mac: 7, vision: 8 };
const SIZE_CLASS = { any: 0, compact: 1, regular: 2 };

function appearanceOrder(car, t) {
  // ids by name; the catalog lists its own appearance names in APPEARANCEKEYS
  const id = (n) => { for (const [k, v] of car.appearances) if (v === n) return k; return -1; };
  const dark = t.appearance === 'dark', hc = !!t.highContrast;
  const order = dark
    ? (hc ? ['UIAppearanceHighContrastDark', 'UIAppearanceDark', 'UIAppearanceHighContrastAny', 'UIAppearanceAny'] : ['UIAppearanceDark', 'UIAppearanceAny'])
    : (hc ? ['UIAppearanceHighContrastLight', 'UIAppearanceHighContrastAny', 'UIAppearanceLight', 'UIAppearanceAny'] : ['UIAppearanceLight', 'UIAppearanceAny']);
  const ids = order.map(id).filter((x) => x >= 0);
  if (!ids.includes(0)) ids.push(0); // appearance 0 is "any" when the catalog has no names
  return ids;
}

export function selectRendition(car, name, traits = {}) {
  const t = { idiom: 'phone', scale: 3, appearance: 'light', gamut: 'P3', ...traits };
  const facet = car.facets.get(name);
  if (!facet) return null;
  const ident = facet.attributes.identifier;
  let cands = car.renditions.filter((r) => r.key.identifier === ident && (r.type === 'image' || r.type === 'color' || r.type === 'data' || r.type === 'vector' || r.type === 'vector-glyph' || r.type === 'multisize'));
  if (!cands.length) return null;
  // prefer bitmaps/colors/data over vector sources when both exist (vector is the source for
  // runtime rasterisation at a size the catalog did not pre-render)
  const nonVector = cands.filter((r) => r.type !== 'vector' && r.type !== 'vector-glyph');
  if (nonVector.length) cands = nonVector;
  // an app icon set's "MultiSized Image" (layout 1010) only lists the sizes of its member images: those images are
  // the answer (a single-size 1024 icon has both at scale 1, where the list would otherwise tie with the image)
  const notList = cands.filter((r) => r.type !== 'multisize');
  if (notList.length) cands = notList;
  // idiom: exact device idiom, else universal; others never
  const devIdiom = IDIOM_IDS[t.idiom] ?? 1;
  const idiomOk = cands.filter((r) => (r.key.idiom ?? 0) === devIdiom);
  cands = idiomOk.length ? idiomOk : cands.filter((r) => (r.key.idiom ?? 0) === 0);
  if (!cands.length) return null;
  // optional: restrict to renditions the caller can decode, when any can (a runtime that
  // cannot decode e.g. ASTC or HEVC then gets the variant iOS would pick among the rest)
  if (t.decodable) { const ok = cands.filter((r) => t.decodable(r)); if (ok.length) cands = ok; }
  const apOrder = appearanceOrder(car, t);
  const apRank = (r) => { const i = apOrder.indexOf(r.key.appearance ?? 0); return i < 0 ? Infinity : i; };
  cands = cands.filter((r) => apRank(r) !== Infinity);
  if (!cands.length) return null;
  const scaleRank = (r) => {
    const s = r.key.scale ?? 0;
    if (!s || r.type === 'color' || r.type === 'data') return 0; // scale-independent
    if (s === t.scale) return 0;
    return s > t.scale ? 10 + (s - t.scale) : 100 + (t.scale - s); // next larger first, then smaller
  };
  const gamutRank = (r) => { const g = r.key.displayGamut ?? 0; return t.gamut === 'P3' ? (g === 1 ? 0 : 1) : g === 0 ? 0 : 1; };
  const scRank = (r, k, want) => { const v = r.key[k] ?? 0; const w = SIZE_CLASS[want ?? 'any'] ?? 0; return v === w ? 0 : v === 0 ? 1 : 2; };
  const maxOf = (k) => Math.max(0, ...cands.map((r) => r.key[k] ?? 0));
  const dt = t.deploymentTarget ?? maxOf('deploymentTarget');
  const gc = t.graphicsClass ?? maxOf('graphicsClass');
  const mc = t.memoryClass ?? maxOf('memoryClass');
  const below = (v, lim) => (v <= lim ? lim - v : 1e6 + v); // highest value not above the device's
  const locRank = (r) => { const l = car.localizations.get(r.key.localization ?? 0); return t.localization && l === t.localization ? 0 : (r.key.localization ?? 0) === 0 ? 1 : 2; };
  const decRank = (r) => (t.decodable ? (t.decodable(r) ? 0 : 1) : 0);
  const score = (r) => [
    (r.key.idiom ?? 0) === devIdiom ? 0 : 1,
    apRank(r), scaleRank(r), gamutRank(r),
    scRank(r, 'sizeClassHorizontal', t.sizeClassHorizontal), scRank(r, 'sizeClassVertical', t.sizeClassVertical),
    locRank(r), below(r.key.deploymentTarget ?? 0, dt), below(r.key.graphicsClass ?? 0, gc), below(r.key.memoryClass ?? 0, mc),
    decRank(r),
  ];
  let best = null, bs = null;
  for (const r of cands) {
    const s = score(r);
    if (!best || s.some((v, i) => v !== bs[i]) && (() => { for (let i = 0; i < s.length; i++) if (s[i] !== bs[i]) return s[i] < bs[i]; return false; })()) { best = r; bs = s; }
  }
  return best;
}

// The app's own icon in its catalog (Info.plist's CFBundleIconName), as the home screen shows it: the icon images
// (assetutil "Icon Image": layout 12 bitmaps of the set, keyed by their index in dimension2) of the device idiom, else
// universal, else the App Store ("marketing") 1024 one; the appearance as selectRendition orders it (dark: Dark, then Any;
// light: Light, then Any; never the tintable one, ISAppearanceTintable); among those, the smallest whose pixel width
// reaches `pixels`, else the largest. Holds for the three forms Xcode 27.2's actool writes (FORMAT.md section 11): a
// classic set of every size, a single 1024 image (with its dark and tinted variants), and an Icon Composer .icon (whose
// flattened 1024 images sit next to its layer stacks, which are not composited here).
// Returns { rendition, why } with rendition null and why naming the reason when there is none.
export function selectAppIcon(car, name, { idiom = 'phone', appearance = 'light', pixels = 180 } = {}) {
  const facet = car.facets.get(name);
  if (!facet) return { rendition: null, why: `no asset named "${name}" in the catalog` };
  const ident = facet.attributes.identifier;
  const all = car.renditions.filter((r) => r.key.identifier === ident);
  let cands = all.filter((r) => r.type === 'image');
  if (!cands.length) return { rendition: null, why: `the asset "${name}" has no bitmap rendition (it has ${[...new Set(all.map((r) => `${r.layout} (${r.type})`))].join(', ') || 'none'})` };
  const want = IDIOM_IDS[idiom] ?? 1;
  for (const id of [want, 0, IDIOM_IDS.marketing]) { const c = cands.filter((r) => (r.key.idiom ?? 0) === id); if (c.length) { cands = c; break; } }
  const order = appearanceOrder(car, { appearance });
  const ranked = cands.map((r) => [order.indexOf(r.key.appearance ?? 0), r]).filter(([i]) => i >= 0);
  if (!ranked.length) return { rendition: null, why: `the icon "${name}" has bitmaps only for other appearances (${[...new Set(cands.map((r) => r.appearance))].join(', ')})` };
  const best = Math.min(...ranked.map(([i]) => i));
  cands = ranked.filter(([i]) => i === best).map(([, r]) => r);
  const big = cands.filter((r) => (r.width || 0) >= pixels).sort((a, b) => a.width - b.width);
  return { rendition: big[0] ?? cands.sort((a, b) => (b.width || 0) - (a.width || 0))[0], why: null };
}
