// Layout Inspector: inspects both the real SwiftUI component hierarchy (via OpenSwiftUI's
// on-demand `swiftuiTree` SPI over Compute's TreeElement graph) and the UIKit view hierarchy
// (via the binary engine's read-only `viewTree` heap/window reader), with a draw-command
// fallback (`renderedHierarchyOf`).
//
// Modeled after apk-browser-lab's Compose/Layout Inspector:
//   - Toolbar: Capture, Inspect-on-screen picker, Auto-update toggle, Full tree toggle,
//     live search filter, Copy JSON.
//   - Split view: keyboard-navigable indented component tree on the left (highlighting the
//     element on the device screen), and cropped screenshot preview + full properties &
//     "Open in Code" jump on the right.
import { decodeFrameInPlace } from './engines/source-dev/host/frame-codec.mjs';

const el = (tag, className, text) => {
  const n = document.createElement(tag);
  if (className) n.className = className;
  if (text !== undefined) n.textContent = text;
  return n;
};
const fmt = (v) => (Number.isInteger(v) ? String(v) : v.toFixed(1).replace(/\.0$/, ''));
const r2 = (v) => Math.round(v * 100) / 100;
const SWIFTUI_HOST = /Hosting(View|Controller)|_UIHostingView|_LabHosting/;
const LEAF_KINDS = new Set(['text', 'rect', 'roundedRect', 'rrect', 'ellipse', 'image', 'symbolPlaceholder', 'bitmap', 'path', 'stroke']);
const DETAIL_W = 330, DETAIL_H = 210;

// ---- Fallback rendered-frame hierarchy (used when SwiftUI tree recording is off or paused) -----------------

function pathBox(d) {
  let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
  for (let i = 0; i < d.length;) {
    const n = d[i] === 0 || d[i] === 1 ? 2 : d[i] === 2 ? 4 : d[i] === 3 ? 6 : 0;
    for (let k = 0; k < n; k += 2) {
      const x = d[i + 1 + k], y = d[i + 2 + k];
      if (x < l) l = x; if (x > r) r = x; if (y < t) t = y; if (y > b) b = y;
    }
    i += 1 + n;
  }
  return Number.isFinite(l) ? { x: l, y: t, w: r - l, h: b - t } : null;
}

const mapBox = (box, t) => {
  if (!Array.isArray(t) || !t.length) return { left: box.x, top: box.y, right: box.x + box.w, bottom: box.y + box.h };
  const [a = 1, b = 0, cc = 0, d = 1, tx = 0, ty = 0] = t;
  const xs = [], ys = [];
  for (const [px, py] of [[box.x, box.y], [box.x + box.w, box.y], [box.x, box.y + box.h], [box.x + box.w, box.y + box.h]]) {
    xs.push(a * px + cc * py + tx); ys.push(b * px + d * py + ty);
  }
  return { left: Math.min(...xs), top: Math.min(...ys), right: Math.max(...xs), bottom: Math.max(...ys) };
};

const clipBox = (bounds, clip) => {
  if (!clip) return bounds;
  const left = Math.max(bounds.left, clip.left), top = Math.max(bounds.top, clip.top);
  const right = Math.min(bounds.right, clip.right), bottom = Math.min(bounds.bottom, clip.bottom);
  return (right > left && bottom > top) ? { left, top, right, bottom } : null;
};

const containsRect = (outer, inner, tol = 2) => (
  inner[0] >= outer[0] - tol && inner[1] >= outer[1] - tol &&
  inner[0] + inner[2] <= outer[0] + outer[2] + tol &&
  inner[1] + inner[3] <= outer[1] + outer[3] + tol &&
  (outer[2] * outer[3] > inner[2] * inner[3] + 16)
);

const rgbaToHex = (rgba) => {
  if (!Array.isArray(rgba) || rgba.length < 3) return null;
  const c = (x) => Math.max(0, Math.min(255, Math.round((Number(x) || 0) * 255))).toString(16).padStart(2, '0');
  const a = rgba.length >= 4 ? r2(Math.max(0, Math.min(1, Number(rgba[3])))) : 1;
  if (a === 0) return null;
  return { hex: `#${c(rgba[0])}${c(rgba[1])}${c(rgba[2])}`, alpha: a };
};

const paintDescOf = (c) => {
  if (c.paint?.t) {
    const n = Array.isArray(c.paint.stops) ? c.paint.stops.length : 0;
    return { gradient: `${c.paint.t} gradient${n ? ` (${n} stops)` : ''}` };
  }
  const fill = rgbaToHex(c.rgba);
  return fill ? { fillColor: fill } : null;
};

/**
 * Builds a structured component hierarchy from the active frame's draw list (`frame.commands`), optionally clipped
 * to a screen rectangle `region` (`[x, y, w, h]`). Kept as fallback when SwiftUI ViewGraph tree is unavailable.
 */
export function renderedHierarchyOf(frame, region = null, maxNodes = 800) {
  decodeFrameInPlace(frame);
  const cmds = frame?.commands;
  if (!Array.isArray(cmds) || !cmds.length) return [];
  const root = { children: [] };
  const scopes = [{ node: root, clip: region ? { left: region[0], top: region[1], right: region[0] + region[2], bottom: region[1] + region[3] } : null }];
  const saved = [], layers = [];
  let total = 0;

  const pushNode = (n) => {
    total++;
    scopes[scopes.length - 1].node.children.push(n);
  };

  for (let i = 0; i < cmds.length && total < maxNodes; i++) {
    const c = cmds[i]; if (!c) continue;
    if (c.kind === 'save') { saved.push(scopes.length); continue; }
    if (c.kind === 'restore') {
      if (saved.length) {
        const target = saved.pop();
        while (scopes.length > target) scopes.pop();
      }
      continue;
    }
    if (c.kind === 'layer') {
      layers.push({ depth: saved.length, scopeLen: scopes.length });
      const hasBox = [c.x, c.y, c.w, c.h].every(Number.isFinite) && c.w > 0 && c.h > 0;
      const b = hasBox ? clipBox(mapBox({ x: c.x, y: c.y, w: c.w, h: c.h }, c.transform), scopes[scopes.length - 1].clip) : null;
      if (hasBox && !b) {
        scopes.push({ node: { children: [] }, clip: { left: 0, top: 0, right: 0, bottom: 0 }, skip: true });
        continue;
      }
      const rect = b ? [r2(b.left), r2(b.top), r2(b.right - b.left), r2(b.bottom - b.top)] : null;
      const node = { kind: 'rendered', className: 'Layer', screenFrame: rect, alpha: c.alpha !== undefined ? r2(c.alpha) : 1, children: [] };
      pushNode(node);
      scopes.push({ node, clip: b ?? scopes[scopes.length - 1].clip });
      continue;
    }
    if (c.kind === 'endLayer') {
      const l = layers.pop();
      if (l) {
        while (scopes.length > l.scopeLen) scopes.pop();
        saved.length = Math.min(saved.length, l.depth);
      }
      continue;
    }
    if (c.kind === 'clip') {
      const box = Array.isArray(c.d) ? pathBox(c.d) : null;
      if (!box) continue;
      const curClip = scopes[scopes.length - 1].clip;
      const b = clipBox(mapBox(box, c.transform), curClip);
      if (!b) {
        scopes.push({ node: { children: [] }, clip: { left: 0, top: 0, right: 0, bottom: 0 }, skip: true });
        continue;
      }
      const rect = [r2(b.left), r2(b.top), r2(b.right - b.left), r2(b.bottom - b.top)];
      const node = { kind: 'rendered', className: 'ClipGroup', screenFrame: rect, children: [] };
      pushNode(node);
      scopes.push({ node, clip: b });
      continue;
    }
    if (scopes[scopes.length - 1].skip || !LEAF_KINDS.has(c.kind)) continue;
    let box;
    if (c.kind === 'text') box = { x: c.x, y: c.y - (c.ascent ?? c.size ?? 15), w: c.w, h: (c.ascent ?? c.size ?? 15) + (c.descent ?? 0) };
    else if (Array.isArray(c.d)) box = pathBox(c.d);
    else box = { x: c.x, y: c.y, w: c.w, h: c.h };
    if (!box || ![box.x, box.y, box.w, box.h].every(Number.isFinite)) continue;
    const mapped = mapBox(box, c.transform);
    const b = clipBox(mapped, scopes[scopes.length - 1].clip);
    if (!b || !(b.right - b.left > 0.1) || !(b.bottom - b.top > 0.1)) continue;
    const rect = [r2(b.left), r2(b.top), r2(b.right - b.left), r2(b.bottom - b.top)];
    const className = c.kind === 'text' ? 'Text' : c.kind === 'symbolPlaceholder' ? 'Symbol' : c.kind === 'image' ? 'Image' : c.kind === 'bitmap' ? 'Bitmap' : c.kind === 'roundedRect' ? 'RoundedRect' : c.kind === 'ellipse' ? 'Circle/Ellipse' : c.kind === 'rect' ? 'Rect' : c.kind === 'stroke' ? 'Stroke' : 'Shape';
    const paintInfo = paintDescOf(c);
    const cornerRadius = c.kind === 'roundedRect' && Number.isFinite(c.rx) && c.rx > 0 ? r2(c.rx) : null;
    const lineWidth = c.kind === 'stroke' && Number.isFinite(c.lineWidth) && c.lineWidth > 0 ? r2(c.lineWidth) : null;
    const drawFont = c.kind === 'text' && (c.size || c.family || c.weight)
      ? { ...(c.family ? { family: String(c.family) } : {}), ...(Number.isFinite(c.size) ? { size: r2(c.size) } : {}), ...(c.weight ? { weight: c.weight } : {}), ...(c.italic ? { italic: true } : {}) }
      : null;
    pushNode({
      kind: 'rendered',
      className,
      screenFrame: rect,
      cmdIndex: i,
      drawOp: c.kind,
      ...(paintInfo ?? {}),
      ...(cornerRadius !== null ? { cornerRadius } : {}),
      ...(lineWidth !== null ? { lineWidth } : {}),
      ...(drawFont ? { font: drawFont } : {}),
      ...(c.kind === 'text' && typeof c.text === 'string' ? { text: c.text } : {}),
      ...((c.kind === 'image' || c.kind === 'symbolPlaceholder') && c.name ? { imageName: String(c.name), isSymbol: c.kind === 'symbolPlaceholder' } : {}),
      ...(c.accessibilityLabel ? { detail: String(c.accessibilityLabel) } : {}),
      ...((c.testTag ?? c.accessibilityIdentifier) ? { detail: `#${c.testTag ?? c.accessibilityIdentifier}` } : {}),
      alpha: c.opacity !== undefined && c.opacity !== 1 ? r2(c.opacity) : 1,
      children: [],
    });
  }

  function organize(list) {
    const out = [];
    for (const item of list) {
      item.children = organize(item.children);
      if ((item.className === 'Layer' || item.className === 'ClipGroup') && item.children.length === 0) continue;
      if ((item.className === 'Layer' || item.className === 'ClipGroup') && item.children.length === 1 && !item.screenFrame) {
        out.push(item.children[0]);
        continue;
      }
      const prev = out[out.length - 1];
      if (prev && prev.screenFrame && item.screenFrame &&
          (prev.className === 'RoundedRect' || prev.className === 'Rect' || prev.className === 'ClipGroup' || prev.className === 'Layer') &&
          containsRect(prev.screenFrame, item.screenFrame)) {
        prev.children.push(item);
      } else {
        out.push(item);
      }
    }
    return out;
  }
  return organize(root.children);
}

export const countRendered = (nodes) => nodes.reduce((n, x) => n + 1 + countRendered(x.children ?? []), 0);
export const countViews = (nodes) => nodes.reduce((n, x) => n + 1 + countViews(x.children ?? []), 0);

/**
 * Walks the paged `viewTree` query until the heap scan is done (or `maxPages`): { windows, scan, truncated }.
 */
export async function fetchViewTree(query, { maxPages = 60, budgetMs = 120, known = null, onPage = null } = {}) {
  if (known?.length) {
    const r = await query('viewTree', { windows: known }); const v = r?.value ?? r;
    if (!v.stale) return { windows: v.windows ?? [], scan: { scanned: 0, done: true, pages: 1, ms: v.scan?.ms ?? 0, reused: true }, truncated: !!v.truncated };
  }
  const windows = []; let after = 0, scanned = 0, ms = 0, truncated = false, pages = 0, done = false;
  while (pages < maxPages) {
    const r = await query('viewTree', { after, budgetMs });
    const v = r?.value ?? r; pages++;
    windows.push(...(v.windows ?? [])); scanned += v.scan?.scanned ?? 0; ms += v.scan?.ms ?? 0; truncated ||= !!v.truncated;
    onPage?.({ pages, scanned, windows: windows.length });
    if (v.scan?.done || v.scan?.next == null) { done = true; break; }
    after = v.scan.next;
  }
  return { windows, scan: { scanned, done, pages, ms, reused: false }, truncated };
}

// ---- SwiftUI component tree normalization -----------------------------------------------------------------

// Internal implementation helpers emitted by OpenSwiftUI's ViewGraph that do not represent user-authored views.
const REDUNDANT_IMPL_NAMES = new Set([
  'StyledTextContentView', 'TextLayoutView', 'ResolvedStyledText',
  'ShapeView', 'UnaryPositionAwareChild', 'PlatformGroupContainer',
  'StaticListRow', 'ListRowView', 'ButtonActionView',
  'LazyView', 'PlaceholderContentView', 'StaticIf', 'PresentationLayer',
  'ResolvedButtonStyle', 'ResolvedButtonStyleBody', 'ResolvedBorderedButton',
  'ResolvedPlainButton', 'ResolvedBorderlessButton', 'WrappedButtonStyleBody',
  'ButtonStyleConfiguration.Label', 'PrimitiveButtonStyleConfiguration.Label',
  'StaticSourceWriter', 'DefaultButtonStyle', 'BorderedButtonStyle',
  'BorderedProminentButtonStyle', 'BorderlessButtonStyle', 'PlainButtonStyle',
  'SystemBackgroundShape', 'UnaryViewAdaptor', 'DynamicViewContent',
  'NavigationDestinationHost', 'NavigationStackHost', 'TabViewContent',
  'ScrollViewContent', 'ListContent', 'LayoutRoot', 'ViewAlias',
  'Image.Resolved', 'ResolvedLabelStyle', 'GroupSectionsOfContent', 'Subview',
]);

// Generic SwiftUI container types that should be pruned in semantic mode when empty (e.g. parallel ViewList pass).
const EMPTY_PRUNABLE_CONTAINERS = new Set([
  'VStack', 'HStack', 'ZStack', 'LazyVStack', 'LazyHStack', 'LazyVGrid', 'LazyHGrid',
  'Button', 'Group', 'Form', 'Section', 'List', 'ScrollView', 'NavigationStack', 'TabView',
]);

// Internal modifiers that should not clutter the user-facing Modifiers list in semantic mode.
const INTERNAL_MODIFIER_NOISE = new Set([
  'HitTestBindingModifier', 'PresentationHostModifier', 'ButtonActionModifier',
  'KeyboardShortcutBindingBehavior', 'AccessibilityLargeContentViewModifier',
  'PlatformItemListTransformModifier', 'OpacityRendererEffect', 'OpacityButtonHighlightModifier',
  'StaticIf', 'StaticSourceWriter', 'ViewInputFlagModifier', 'ButtonStyleWriter',
  'ButtonStyleModifier', 'ButtonStyleContainerModifier', 'PrimitiveButtonStyleContainerModifier',
  'EnvironmentKeyWritingModifier', 'DefaultForegroundStyleModifier', 'ContentShapeModifier',
  'ContentShapeKindModifier', 'BlendModeEffect', 'CompositingGroupEffect',
]);

/**
 * Converts raw SwiftUI `TreeElement` nodes (from `swiftuiTree`) into clean Inspector tree nodes.
 * - When `fullTree` is false: collapses internal SwiftUI wrappers (`ModifiedContent`, `TupleView`,
 *   `_ConditionalContent`, `_VariadicView.Tree`, `Optional`, `AnyView`, private modifiers, button style
 *   boilerplate) while promoting `ButtonActionModifier` to semantic `Button` components, pruning empty
 *   `ViewList`-phase ghosts, deduplicating dual-pass sibling leaves, and attaching readable modifier names.
 * - When `fullTree` is true: keeps every recorded SwiftUI node including internal wrappers & modifiers.
 */
export function normalizeSwiftUINodes(rawNodes, { fullTree = false, originOffset = [0, 0] } = {}) {
  const [ox, oy] = originOffset;

  function offsetFrame(f) {
    if (!Array.isArray(f) || f.length < 4) return null;
    return [r2(f[0] + ox), r2(f[1] + oy), r2(f[2]), r2(f[3])];
  }

  function dedupeSiblings(list, parentFrame = null) {
    if (list.length <= 1) return list;
    const pKey = Array.isArray(parentFrame) && parentFrame.length >= 4 ? parentFrame.join(',') : null;
    // Collect measured (non-parent-sized) leaf keys so unlaid-out ViewList-pass duplicates can be pruned cleanly
    const measuredKeys = new Set();
    for (const item of list) {
      if (item.children.length === 0 && (item.text || item.imageName)) {
        const fKey = item.screenFrame ? item.screenFrame.join(',') : '';
        if (!pKey || fKey !== pKey) measuredKeys.add(`${item.module}|${item.name}|${item.text ?? ''}|${item.imageName ?? ''}`);
      }
    }
    const seen = new Set();
    const out = [];
    for (const item of list) {
      const fKey = item.screenFrame ? item.screenFrame.join(',') : '';
      const isLeaf = item.children.length === 0;
      const contentKey = isLeaf && (item.text || item.imageName) ? `${item.module}|${item.name}|${item.text ?? ''}|${item.imageName ?? ''}` : null;
      if (contentKey && pKey && fKey === pKey && measuredKeys.has(contentKey)) continue;
      const sig = isLeaf ? `${item.module}|${item.name}|${item.text ?? ''}|${item.imageName ?? ''}|${fKey}` : null;
      if (sig && seen.has(sig)) continue;
      if (sig) seen.add(sig);
      out.push(item);
    }
    return out;
  }

  function unwrapSyntheticButtonStacks(list) {
    const out = [];
    for (const item of list) {
      if (item.module === 'SwiftUI' && (item.name === 'VStack' || item.name === 'HStack') && item.children.length <= 1) {
        out.push(...unwrapSyntheticButtonStacks(item.children));
      } else {
        out.push(item);
      }
    }
    return dedupeSiblings(out);
  }

  function firstTextOf(list) {
    for (const item of list) {
      if (item.text) return item.text;
      const deep = firstTextOf(item.children ?? []);
      if (deep) return deep;
    }
    return '';
  }

  function walk(node, inheritedMods, inButtonStyle = false) {
    if (!node) return [];
    const hidden = !!node.hidden;
    if (!fullTree && hidden) return [];

    const name = String(node.name || node.type || 'View');
    const isSwiftUIMod = !node.module || node.module === 'SwiftUI' || node.module === 'Swift';
    const isInternal = !!node.internal || (isSwiftUIMod && REDUNDANT_IMPL_NAMES.has(name));
    const isModifier = node.kind === 'modifier';
    const nextMods = [...inheritedMods];
    if (isModifier && node.modifierName && !INTERNAL_MODIFIER_NOISE.has(node.modifierName) && !nextMods.includes(node.modifierName) && nextMods.length < 12) {
      nextMods.push(node.modifierName);
    }

    const rawChildren = Array.isArray(node.children) ? node.children : [];

    // Promote OpenSwiftUI's ButtonActionModifier into a clean semantic SwiftUI Button node with exact screen bounds!
    if (!fullTree && isSwiftUIMod && name === 'ButtonActionModifier') {
      const rawNormalized = [];
      for (const child of rawChildren) rawNormalized.push(...walk(child, [], true));
      const cleanChildren = unwrapSyntheticButtonStacks(rawNormalized);
      if (!cleanChildren.length) return [];
      const screenFrame = offsetFrame(node.frame);
      const labelText = firstTextOf(cleanChildren);
      return [{
        source: 'swiftui',
        kind: 'swiftui',
        name: 'Button',
        className: 'Button',
        fullClassName: 'Button',
        module: 'SwiftUI',
        swiftType: 'SwiftUI.Button',
        internal: false,
        screenFrame,
        frame: screenFrame,
        hidden: false,
        alpha: node.alpha !== undefined ? node.alpha : 1,
        ...(labelText ? { text: labelText } : {}),
        ...(nextMods.length ? { modifiers: nextMods } : {}),
        children: cleanChildren,
      }];
    }

    // In semantic mode, collapse internal wrappers & modifiers and pass readable modifiers down to semantic views.
    if (!fullTree && (isInternal || isModifier)) {
      const lifted = [];
      for (const child of rawChildren) lifted.push(...walk(child, nextMods, inButtonStyle));
      if (node.state?.length && lifted.length === 1 && !lifted[0].state?.length) {
        lifted[0].state = node.state;
      }
      return dedupeSiblings(lifted);
    }

    let children = [];
    for (const child of rawChildren) children.push(...walk(child, [], inButtonStyle));
    const screenFrame = offsetFrame(node.frame);
    children = dedupeSiblings(children, screenFrame);

    // Prune empty ViewList-phase ghost containers in semantic mode (e.g. Button/HStack with 0 rendered children).
    if (!fullTree && isSwiftUIMod && node.kind !== 'app-view' && EMPTY_PRUNABLE_CONTAINERS.has(name) && children.length === 0 && !node.text && !node.imageName) {
      return [];
    }

    // Inside a Button's style implementation, unwrap redundant single-child VStack/HStack wrappers.
    if (!fullTree && inButtonStyle && isSwiftUIMod && (name === 'VStack' || name === 'HStack') && children.length <= 1) {
      return children;
    }

    // If a semantic container wraps a single child with the same name & module (e.g., VStack -> VStack), merge.
    if (!fullTree && children.length === 1 && children[0].name === name && children[0].module === node.module && !node.text && !node.imageName) {
      const merged = children[0];
      if (nextMods.length) merged.modifiers = [...new Set([...nextMods, ...(merged.modifiers ?? [])])];
      if (node.state?.length) merged.state = [...new Set([...node.state, ...(merged.state ?? [])])];
      return [merged];
    }

    const kind = (node.kind === 'app-view' || (!isModifier && !isInternal && !isSwiftUIMod)) ? 'swiftui-app' : (isModifier ? 'swiftui-mod' : 'swiftui');
    const fullClassName = node.module && node.module !== 'SwiftUI' && node.module !== 'Swift' ? `${node.module}.${name}` : name;

    return [{
      source: 'swiftui',
      kind,
      name,
      className: name,
      fullClassName,
      module: node.module || 'SwiftUI',
      image: node.image || (kind === 'swiftui-app' ? (node.module || null) : 'SwiftUI'),
      isAppCode: kind === 'swiftui-app',
      swiftType: node.type || fullClassName,
      internal: isInternal,
      screenFrame,
      frame: screenFrame,
      hidden,
      alpha: node.alpha !== undefined ? node.alpha : 1,
      ...(node.text ? { text: node.text } : {}),
      ...(node.imageName ? { imageName: node.imageName, isSymbol: !!node.isSymbol } : {}),
      ...(node.state?.length ? { state: node.state } : {}),
      ...(node.declaredFields?.length ? { declaredFields: node.declaredFields } : {}),
      ...(node.swiftMethods?.length ? { swiftMethods: node.swiftMethods } : {}),
      ...(nextMods.length ? { modifiers: nextMods } : {}),
      children,
    }];
  }

  const out = [];
  for (const r of rawNodes ?? []) out.push(...walk(r, [], false));
  return dedupeSiblings(out);
}

// ---- Unified element flattening & crop helpers (matching apk-web/src/compose-inspector-panel.js) ----------

function fitBox(w, h, maxW, maxH) {
  if (!(w > 0 && h > 0)) return { width: 1, height: 1 };
  const s = Math.min(1, maxW / w, maxH / h);
  return { width: Math.max(1, Math.round(w * s)), height: Math.max(1, Math.round(h * s)) };
}

function nodeAbsRect(n, parentAbs) {
  if (Array.isArray(n.screenFrame) && n.screenFrame.length >= 4) {
    return [n.screenFrame[0], n.screenFrame[1], n.screenFrame[2], n.screenFrame[3], 0, 0];
  }
  if (Array.isArray(n.frame) && n.frame.length >= 4 && parentAbs) {
    return [
      parentAbs[0] + n.frame[0] - (parentAbs[4] ?? 0),
      parentAbs[1] + n.frame[1] - (parentAbs[5] ?? 0),
      n.frame[2],
      n.frame[3],
      n.boundsOrigin?.[0] ?? 0,
      n.boundsOrigin?.[1] ?? 0,
    ];
  }
  return null;
}

export function buildUnifiedTree({ uikitWindows, swiftuiRoot, hostingTrees, frame, fullTree }) {
  const usedKeys = new Set();
  const allocKey = (candidate) => {
    let k = candidate;
    if (usedKeys.has(k)) {
      let i = 2;
      while (usedKeys.has(`${candidate}~${i}`)) i++;
      k = `${candidate}~${i}`;
    }
    usedKeys.add(k);
    return k;
  };
  const childKeyFor = (parentKey, prefix, label, seen) => {
    const base = `${prefix}:${label}`;
    const occ = (seen.get(base) ?? 0) + 1;
    seen.set(base, occ);
    return allocKey(`${parentKey || 'root'}/${base}#${occ}`);
  };

  const hasHostedDescendant = (uikitNode) => {
    if (!uikitNode || !hostingTrees?.size) return false;
    for (const c of uikitNode.children ?? []) {
      if (c.handle && hostingTrees.get(c.handle)?.roots?.length) return true;
      if (hasHostedDescendant(c)) return true;
    }
    return false;
  };

  function wrapSwiftUI(nodes, depth, parentKey, ownerCtx = null) {
    const seen = new Map();
    return (nodes ?? []).map((n) => {
      const key = childKeyFor(parentKey, 'su', n.fullClassName || n.name || n.className || 'View', seen);
      const rect = n.screenFrame ? { left: n.screenFrame[0], top: n.screenFrame[1], width: n.screenFrame[2], height: n.screenFrame[3] } : null;
      const isAppCode = n.kind === 'swiftui-app';
      const selfProducer = isAppCode
        ? {
            kind: 'swiftui-app',
            key,
            name: n.fullClassName || n.name,
            shortName: n.name,
            image: n.image || n.module || null,
            methods: n.swiftMethods ?? null,
          }
        : ownerCtx?.producer ?? null;
      const item = {
        key,
        parentKey,
        depth,
        source: 'swiftui',
        kind: n.kind || 'swiftui',
        name: n.name || n.className,
        className: n.className || n.name,
        fullClassName: n.fullClassName || n.name,
        module: n.module || 'SwiftUI',
        image: n.image || (isAppCode ? (n.module || null) : 'SwiftUI'),
        isAppCode,
        isSwift: true,
        swiftType: n.swiftType || n.name,
        swiftMethods: n.swiftMethods || null,
        declaredFields: n.declaredFields || null,
        internal: !!n.internal,
        text: n.text || null,
        imageName: n.imageName || null,
        isSymbol: !!n.isSymbol,
        controller: null,
        ownerController: ownerCtx?.ownerController ?? null,
        producedBy: isAppCode ? selfProducer : (ownerCtx?.producer ?? null),
        detail: n.detail || null,
        state: n.state || null,
        modifiers: n.modifiers || null,
        hidden: !!n.hidden,
        alpha: n.alpha !== undefined ? n.alpha : 1,
        frame: n.frame || n.screenFrame || null,
        screenRect: rect,
        placed: !!(rect && rect.width > 0.25 && rect.height > 0.25 && !n.hidden),
        handle: null,
        note: null,
        children: [],
      };
      const nextCtx = { producer: selfProducer, ownerController: ownerCtx?.ownerController ?? null };
      item.children = wrapSwiftUI(n.children, depth + 1, key, nextCtx);
      return item;
    });
  }

  function wrapRendered(nodes, depth, parentKey, origin = [0, 0], ownerCtx = null) {
    const seen = new Map();
    return (nodes ?? []).map((n) => {
      const key = childKeyFor(parentKey, 'rn', n.className || 'Element', seen);
      const sf = n.screenFrame;
      const rect = sf ? { left: sf[0], top: sf[1], width: sf[2], height: sf[3] } : null;
      const item = {
        key,
        parentKey,
        depth,
        source: 'rendered',
        kind: 'rendered',
        name: n.className || 'Element',
        className: n.className || 'Element',
        fullClassName: n.className || 'Element',
        module: 'Canvas',
        image: ownerCtx?.producer?.image ?? null,
        isAppCode: false,
        swiftType: null,
        internal: false,
        text: n.text || null,
        imageName: n.imageName || null,
        isSymbol: !!n.isSymbol,
        controller: null,
        ownerController: ownerCtx?.ownerController ?? null,
        producedBy: ownerCtx?.producer ?? null,
        cmdIndex: n.cmdIndex ?? null,
        drawOp: n.drawOp ?? null,
        fillColor: n.fillColor ?? null,
        gradient: n.gradient ?? null,
        cornerRadius: n.cornerRadius ?? null,
        lineWidth: n.lineWidth ?? null,
        font: n.font ?? null,
        detail: n.detail || null,
        state: null,
        modifiers: null,
        hidden: false,
        alpha: n.alpha !== undefined ? n.alpha : 1,
        frame: sf ? [r2(sf[0] - origin[0]), r2(sf[1] - origin[1]), sf[2], sf[3]] : null,
        screenRect: rect,
        placed: !!(rect && rect.width > 0.25 && rect.height > 0.25),
        handle: null,
        note: null,
        children: [],
      };
      item.children = wrapRendered(n.children, depth + 1, key, origin, ownerCtx);
      return item;
    });
  }

  function wrapUIKit(node, parentAbs, depth, parentKey, ownerCtx = null, siblingSeen = null) {
    if (!fullTree && node.hidden) return null;
    const key = node.handle
      ? allocKey(`uk:${node.handle}`)
      : childKeyFor(parentKey, 'uk', node.className || 'View', siblingSeen ?? new Map());
    const abs = nodeAbsRect(node, parentAbs);
    const rect = abs ? { left: r2(abs[0]), top: r2(abs[1]), width: r2(abs[2]), height: r2(abs[3]) } : null;
    const isSwiftUIHost = !!(node.isSwiftUIHost || SWIFTUI_HOST.test(`${node.className} ${node.controller ?? ''}`));
    const isAppView = node.library === false && !isSwiftUIHost;
    const isAppController = !!(node.controllerInfo && node.controllerInfo.library === false);
    const hasAppAction = !!(node.actions?.some((a) => a.targetLibrary === false) || node.gestures?.some((g) => g.targets?.some((t) => t.targetLibrary === false)));
    const ownerController = node.controllerInfo ?? node.ownerController ?? ownerCtx?.ownerController ?? null;

    let selfProducer = ownerCtx?.producer ?? null;
    if (isAppView) {
      selfProducer = {
        kind: 'uikit-app-view',
        key,
        name: node.className,
        shortName: node.className.split('.').pop(),
        image: node.image || null,
        handle: node.handle || null,
        overrides: node.overrides ?? null,
      };
    } else if (isAppController) {
      selfProducer = {
        kind: 'uikit-app-vc',
        key,
        name: node.controllerInfo.className,
        shortName: node.controllerInfo.className.split('.').pop(),
        image: node.controllerInfo.image || null,
        handle: node.controllerInfo.handle || null,
        overrides: node.controllerInfo.overrides ?? null,
      };
    }

    const item = {
      key,
      parentKey,
      depth,
      source: 'uikit',
      kind: isAppView ? 'uikit-app' : (node.kind && node.kind !== 'view' ? `uikit-${node.kind}` : 'uikit'),
      name: node.className,
      className: node.className,
      fullClassName: node.className,
      module: node.image || 'UIKit',
      image: node.image || 'UIKit',
      library: node.library !== false,
      isAppCode: isAppView || isAppController || hasAppAction,
      isSwift: !!node.isSwift,
      superclasses: node.superclasses || null,
      overrides: node.overrides || null,
      swiftType: null,
      internal: false,
      text: node.text || null,
      imageName: node.imageName || null,
      isSymbol: !!node.isSymbol,
      controller: node.controller || null,
      controllerInfo: node.controllerInfo || null,
      ownerController,
      producedBy: selfProducer,
      actions: node.actions || null,
      gestures: node.gestures || null,
      dataSource: node.dataSource || null,
      delegate: node.delegate || null,
      font: node.font || null,
      backgroundColor: node.backgroundColor || null,
      textColor: node.textColor || null,
      layer: node.layer || null,
      tag: node.tag ?? null,
      userInteractionEnabled: node.userInteractionEnabled ?? true,
      clipsToBounds: !!node.clipsToBounds,
      controlState: node.controlState || null,
      numberOfLines: node.numberOfLines ?? null,
      reuseIdentifier: node.reuseIdentifier || null,
      appFields: node.appFields || null,
      detail: node.detail || null,
      state: null,
      modifiers: null,
      hidden: !!node.hidden,
      alpha: node.alpha !== undefined ? node.alpha : 1,
      frame: node.frame || node.screenFrame || null,
      screenRect: rect,
      placed: !!(rect && rect.width > 0.25 && rect.height > 0.25 && !node.hidden),
      handle: node.handle || null,
      note: node.note || null,
      children: [],
    };
    const nextCtx = { producer: selfProducer, ownerController };
    const kids = [];
    const childSeen = new Map();
    for (const c of node.children ?? []) {
      const wrapped = wrapUIKit(c, abs, depth + 1, key, nextCtx, childSeen);
      if (wrapped) kids.push(wrapped);
    }
    if (node.subitems?.length) {
      for (const s of node.subitems) {
        const wrapped = wrapUIKit(s, abs, depth + 1, key, nextCtx, childSeen);
        if (wrapped) kids.push(wrapped);
      }
    }
    if (isSwiftUIHost && abs) {
      const hosted = node.handle ? hostingTrees?.get(node.handle) : null;
      if (hosted?.roots?.length) {
        const norm = normalizeSwiftUINodes(hosted.roots, { fullTree, originOffset: [abs[0], abs[1]] });
        kids.push(...wrapSwiftUI(norm, depth + 1, key, nextCtx));
      } else if (frame && !hasHostedDescendant(node)) {
        const fallback = renderedHierarchyOf(frame, abs.slice(0, 4));
        kids.push(...wrapRendered(fallback, depth + 1, key, [abs[0], abs[1]], nextCtx));
      }
    }
    item.children = kids;
    return item;
  }

  const roots = [];
  if (uikitWindows?.length) {
    const ordered = [...uikitWindows].sort((a, b) => Number(!!a.hidden) - Number(!!b.hidden) || (a.level ?? 0) - (b.level ?? 0));
    const winSeen = new Map();
    for (const w of ordered) {
      const wrapped = wrapUIKit(w, [0, 0, 0, 0, 0, 0], 0, null, null, winSeen);
      if (wrapped) roots.push(wrapped);
    }
  } else if (swiftuiRoot?.roots?.length) {
    const norm = normalizeSwiftUINodes(swiftuiRoot.roots, { fullTree });
    roots.push(...wrapSwiftUI(norm, 0, null, null));
  } else if (frame) {
    const fallback = renderedHierarchyOf(frame, null);
    roots.push(...wrapRendered(fallback, 0, null, [0, 0], null));
  }
  return roots;
}

function flattenTree(roots, collapsed, needle, { appOnly = false } = {}) {
  const flat = [];
  const all = [];
  const byKey = new Map();

  function matches(node) {
    if (appOnly && !node.isAppCode) return false;
    if (!needle) return true;
    const hay = [
      node.name, node.fullClassName, node.module, node.image, node.swiftType,
      node.controller, node.ownerController?.className, node.producedBy?.name,
      node.text, node.imageName, node.detail, node.reuseIdentifier,
      node.tag ? `tag=${node.tag}` : '',
      node.font?.name, node.font?.textStyle,
      node.dataSource?.className, node.delegate?.className,
      ...(node.superclasses ?? []),
      ...(node.overrides ?? []).map((o) => `${o.definedIn}.${o.selector}`),
      ...(node.swiftMethods ?? []).map((m) => m.name),
      ...(node.actions ?? []).map((a) => `${a.targetClass ?? ''} ${a.selector ?? ''} ${a.actionTitle ?? ''}`),
      ...(node.gestures ?? []).flatMap((g) => [g.className, ...(g.targets ?? []).map((t) => `${t.targetClass ?? ''} ${t.selector ?? ''}`)]),
      ...(node.modifiers ?? []), ...(node.state ?? []), ...(node.declaredFields ?? []),
      ...(node.appFields ?? []).map((f) => `${f.name} ${f.value}`),
      node.screenRect ? `${Math.round(node.screenRect.width)}x${Math.round(node.screenRect.height)}` : '',
    ].filter(Boolean).join(' ').toLowerCase();
    return hay.includes(needle);
  }

  function hasMatchingDescendant(node) {
    if (matches(node)) return true;
    for (const c of node.children) if (hasMatchingDescendant(c)) return true;
    return false;
  }

  function indexAll(node) {
    all.push(node);
    byKey.set(node.key, node);
    for (const c of node.children) indexAll(c);
  }
  for (const r of roots) indexAll(r);

  const filtering = !!needle || appOnly;
  function collect(node) {
    if (filtering && !hasMatchingDescendant(node)) return;
    flat.push(node);
    if (!filtering && collapsed.has(node.key)) return;
    for (const c of node.children) collect(c);
  }
  for (const r of roots) collect(r);

  return { flat, all, byKey };
}

/**
 * Deepest-first hit-test for the Layout Inspector's Inspect picker.
 * - Skips hidden / alpha≈0 subtrees and respects `clipsToBounds` while still visiting unclipped children.
 * - Strictly eliminates any ancestor that has a matching descendant (parents/roots never shadow deeper children).
 * - Among remaining deepest branch hits: prefers concrete leaves over empty container padding, eliminates large
 *   enclosing backgrounds when a smaller inner component also matched, then ranks by deepest tree depth first,
 *   smallest bounding area, and frontmost paint order.
 */
export function hitTestNodeAt(roots, ptX, ptY) {
  if (!Array.isArray(roots) || !roots.length) return null;
  let paintSeq = 0;
  const hits = [];

  const containsPt = (r) =>
    r && r.width > 0.25 && r.height > 0.25 &&
    ptX >= r.left && ptX <= r.left + r.width &&
    ptY >= r.top && ptY <= r.top + r.height;

  const rectEncloses = (outer, inner) =>
    inner.left >= outer.left - 0.5 &&
    inner.top >= outer.top - 0.5 &&
    inner.left + inner.width <= outer.left + outer.width + 0.5 &&
    inner.top + inner.height <= outer.top + outer.height + 0.5;

  const isConcreteNode = (n) =>
    (n.children?.length ?? 0) === 0 ||
    !!(n.text || n.imageName || n.actions?.length || n.gestures?.length || n.fillColor || n.gradient);

  function visit(node) {
    if (!node || node.hidden || (node.alpha !== undefined && node.alpha <= 0.01)) return false;
    const paint = ++paintSeq;
    const selfHit = !!(node.placed && containsPt(node.screenRect));
    if (node.clipsToBounds && node.screenRect && !selfHit) return false;

    let anyChildHit = false;
    for (const c of node.children ?? []) {
      if (visit(c)) anyChildHit = true;
    }
    if (selfHit && !anyChildHit) {
      const r = node.screenRect;
      hits.push({
        node,
        rect: r,
        area: r.width * r.height,
        depth: node.depth ?? 0,
        paint,
        isLeaf: (node.children?.length ?? 0) === 0,
        isConcrete: isConcreteNode(node),
      });
    }
    return selfHit || anyChildHit;
  }

  for (const r of roots) visit(r);
  if (!hits.length) return null;

  // Prefer concrete / leaf visual elements over empty container padding when both exist.
  let pool = hits;
  const concrete = pool.filter((h) => h.isConcrete);
  if (concrete.length) pool = concrete;
  const leaves = pool.filter((h) => h.isLeaf);
  if (leaves.length) pool = leaves;

  // Eliminate large enclosing backgrounds/overlays when a strictly smaller inner component also matched.
  if (pool.length > 1) {
    const inner = pool.filter((cand) => !pool.some((other) => other !== cand && cand.area > other.area * 1.05 && rectEncloses(cand.rect, other.rect)));
    if (inner.length) pool = inner;
  }

  // Deepest component first, then smallest area on ties, then frontmost paint order (drawn later = on top).
  pool.sort((a, b) => {
    if (a.depth !== b.depth) return b.depth - a.depth;
    if (Math.abs(a.area - b.area) > 0.5) return a.area - b.area;
    return b.paint - a.paint;
  });
  return pool[0].node;
}

function screenKindOf(allNodes, uikitWindows, swiftuiRoot) {
  const hasUIKit = (uikitWindows?.length ?? 0) > 0;
  const hasSwiftUI = allNodes.some((n) => n.source === 'swiftui') || (swiftuiRoot?.roots?.length ?? 0) > 0;
  if (hasUIKit && hasSwiftUI) return 'mixed';
  if (hasSwiftUI) return 'swiftui';
  if (hasUIKit) return 'uikit';
  return allNodes.some((n) => n.source === 'rendered') ? 'rendered' : 'empty';
}

const SCREEN_LABELS = {
  swiftui: 'SwiftUI',
  uikit: 'UIKit',
  mixed: 'UIKit + SwiftUI',
  rendered: 'SwiftUI (draw commands)',
  empty: 'No elements',
};

function kindBadgeOf(node) {
  if (node.kind === 'swiftui-app') return { label: 'App View', cls: 'ci-pill ci-pill-app' };
  if (node.kind === 'uikit-app') return { label: 'App View', cls: 'ci-pill ci-pill-app' };
  if (node.kind === 'swiftui-mod') return { label: 'Modifier', cls: 'ci-pill ci-pill-mod' };
  if (node.source === 'swiftui') return { label: 'SwiftUI', cls: 'ci-pill ci-pill-swiftui' };
  if (node.source === 'uikit') return { label: 'UIKit', cls: 'ci-pill ci-pill-uikit' };
  return { label: 'Draw', cls: 'ci-pill ci-pill-draw' };
}

function formatColorBadge(col) {
  if (!col) return null;
  const parts = [];
  if (col.name) parts.push(col.name);
  if (col.hex) parts.push(col.alpha !== undefined && col.alpha < 1 ? `${col.hex} (${Math.round(col.alpha * 100)}%)` : col.hex);
  return parts.join(' · ') || null;
}

function formatFontLine(f) {
  if (!f) return null;
  const parts = [];
  if (f.name) parts.push(f.name);
  else if (f.family) parts.push(f.family);
  if (f.size) parts.push(`${fmt(f.size)} pt`);
  if (f.weight && !f.name) parts.push(`w${f.weight}`);
  if (f.italic && !f.name) parts.push('italic');
  if (f.textStyle) parts.push(`Dynamic Type: ${f.textStyle}`);
  return parts.join(' · ') || null;
}

function exportTreeJSON(capture) {
  const strip = (n) => ({
    name: n.name,
    kind: n.kind,
    source: n.source,
    ...(n.module ? { module: n.module } : {}),
    ...(n.image ? { image: n.image } : {}),
    ...(n.isAppCode ? { isAppCode: true } : {}),
    ...(n.swiftType && n.swiftType !== n.name ? { type: n.swiftType } : {}),
    ...(n.superclasses?.length ? { superclasses: n.superclasses } : {}),
    ...(n.controller ? { controller: n.controller } : {}),
    ...(n.ownerController ? { ownerController: n.ownerController } : {}),
    ...(n.producedBy ? { producedBy: { name: n.producedBy.name, kind: n.producedBy.kind, image: n.producedBy.image ?? null } } : {}),
    ...(n.overrides?.length ? { overrides: n.overrides } : {}),
    ...(n.swiftMethods?.length ? { swiftMethods: n.swiftMethods } : {}),
    ...(n.actions?.length ? { actions: n.actions } : {}),
    ...(n.gestures?.length ? { gestures: n.gestures } : {}),
    ...(n.dataSource ? { dataSource: n.dataSource } : {}),
    ...(n.delegate ? { delegate: n.delegate } : {}),
    ...(n.screenRect ? { frame: [n.screenRect.left, n.screenRect.top, n.screenRect.width, n.screenRect.height] } : {}),
    ...(n.text ? { text: n.text } : {}),
    ...(n.imageName ? { imageName: n.imageName, isSymbol: n.isSymbol } : {}),
    ...(n.font ? { font: n.font } : {}),
    ...(n.backgroundColor ? { backgroundColor: n.backgroundColor } : {}),
    ...(n.fillColor ? { fillColor: n.fillColor } : {}),
    ...(n.gradient ? { gradient: n.gradient } : {}),
    ...(n.layer ? { layer: n.layer } : {}),
    ...(n.modifiers?.length ? { modifiers: n.modifiers } : {}),
    ...(n.state?.length ? { state: n.state } : {}),
    ...(n.appFields?.length ? { appFields: n.appFields } : {}),
    ...(n.hidden ? { hidden: true } : {}),
    ...(n.alpha !== 1 ? { alpha: n.alpha } : {}),
    ...(n.children.length ? { children: n.children.map(strip) } : {}),
  });
  return JSON.stringify({
    capturedAt: capture.capturedAt,
    screenKind: capture.screenKind,
    roots: capture.roots.map(strip),
  }, null, 2);
}

// ---- Panel Factory -----------------------------------------------------------------------------------------

export function createLayoutPanel({
  root,
  getEngine,
  getScreen = () => null,
  getFrame = () => null,
  onOpenClass = null,
  autoRefreshMs = 1000,
}) {
  const body = root.querySelector('.ci-body');
  const count = root.querySelector('.ci-count');

  // Toolbar matching apk-browser-lab's Compose/Layout Inspector
  const bar = el('div', 'logcat-bar ci-bar');
  const captureBtn = el('button', 'ci-refresh ci-capture', 'Capture');
  captureBtn.type = 'button';
  captureBtn.title = 'Capture the current SwiftUI & UIKit component hierarchy';

  const pickBtn = el('button', 'ci-pick', 'Inspect');
  pickBtn.type = 'button';
  pickBtn.setAttribute('aria-pressed', 'false');
  pickBtn.title = 'Click an element directly on the device screen to select it in the tree';

  const followLabel = el('label', 'logcat-auto');
  const followBox = el('input'); followBox.type = 'checkbox'; followBox.checked = true;
  followLabel.append(followBox, ' Auto-update');
  followLabel.title = 'Recapture automatically when the screen updates';

  const fullTreeLabel = el('label', 'logcat-auto');
  const fullTreeBox = el('input'); fullTreeBox.type = 'checkbox'; fullTreeBox.checked = false;
  fullTreeLabel.append(fullTreeBox, ' Full tree');
  fullTreeLabel.title = 'Include internal SwiftUI wrappers, modifiers, and hidden views';

  const appOnlyLabel = el('label', 'logcat-auto');
  const appOnlyBox = el('input'); appOnlyBox.type = 'checkbox'; appOnlyBox.checked = false;
  appOnlyLabel.append(appOnlyBox, ' App code');
  appOnlyLabel.title = 'Highlight and filter to app-authored views, controllers, and action targets';

  const filter = el('input', 'ci-filter');
  filter.type = 'search';
  filter.placeholder = 'Filter by component, class, controller, action, image, text';
  filter.setAttribute('aria-label', 'Filter layout components');

  const copyBtn = el('button', 'ci-copy', 'Copy JSON');
  copyBtn.type = 'button';
  copyBtn.disabled = true;
  copyBtn.title = 'Copy the captured hierarchy as JSON';

  bar.append(captureBtn, pickBtn, followLabel, fullTreeLabel, appOnlyLabel, filter, copyBtn);
  body.before(bar);

  const S = {
    running: false,
    ended: false,
    busy: false,
    pending: false,
    lastAt: 0,
    timer: 0,
    error: null,
    known: null,
    scanInfo: null,
    progress: null,
    raw: null,          // { uikit, swiftuiRoot, hostingTrees, frame, capturedAt, ms }
    roots: [],
    flat: [],
    all: [],
    byKey: new Map(),
    collapsed: new Set(),
    selectedKey: null,
    screenKind: 'empty',
    frozenCanvas: null, // frozen snapshot of #ios-canvas at capture time
    frozenWidthPt: 0,
    frozenHeightPt: 0,
    highlight: null,
    hoverHighlight: null,
    picking: false,
  };

  const setCount = (text) => { if (count) count.textContent = text; };
  const clearHighlight = (hoverOnly = false) => {
    S.hoverHighlight?.remove(); S.hoverHighlight = null;
    if (!hoverOnly) { S.highlight?.remove(); S.highlight = null; }
  };

  function paintHighlightBox(rect, { hover = false } = {}) {
    if (hover) { S.hoverHighlight?.remove(); S.hoverHighlight = null; }
    else { S.highlight?.remove(); S.highlight = null; }
    const s = getScreen();
    if (!s?.canvas || !rect || !s.width) return;
    if (!(rect.width > 0.25 && rect.height > 0.25)) return;
    const r = s.canvas.getBoundingClientRect();
    if (!r.width || !r.height) return;
    const k = r.width / s.width;
    const mark = el('div', hover ? 'ci-highlight ci-highlight-hover' : 'ci-highlight');
    mark.setAttribute('aria-hidden', 'true');
    mark.style.position = 'fixed';
    Object.assign(mark.style, {
      left: `${r.left + rect.left * k}px`,
      top: `${r.top + rect.top * k}px`,
      width: `${Math.max(1, rect.width * k)}px`,
      height: `${Math.max(1, rect.height * k)}px`,
    });
    document.body.append(mark);
    if (hover) S.hoverHighlight = mark;
    else S.highlight = mark;
  }

  let frozenFrameRef = null, frozenSizeKey = '', cachedBgKey = '', cachedBgColor = '';
  function releaseFrozenCanvas() {
    if (S.frozenCanvas) { try { S.frozenCanvas.width = 0; S.frozenCanvas.height = 0; } catch {} S.frozenCanvas = null; }
    S.frozenWidthPt = 0; S.frozenHeightPt = 0; frozenFrameRef = null; frozenSizeKey = '';
  }
  function freezeScreenCanvas(frameRef = null) {
    const s = getScreen();
    const src = s?.canvas;
    if (!src || !src.width || !src.height) {
      releaseFrozenCanvas();
      return;
    }
    const bgHost = src.closest?.('#ios-screen') ?? src.parentElement;
    const appearance = bgHost?.dataset?.appearance ?? '';
    const sizeKey = `${src.width}x${src.height}:${s.width ?? 0}:${appearance}`;
    if (S.frozenCanvas && frameRef && frameRef === frozenFrameRef && sizeKey === frozenSizeKey) return;
    const copy = S.frozenCanvas ?? document.createElement('canvas');
    if (copy.width !== src.width || copy.height !== src.height) { copy.width = src.width; copy.height = src.height; }
    try {
      const fctx = copy.getContext('2d');
      if (cachedBgKey !== appearance) {
        cachedBgKey = appearance;
        cachedBgColor = bgHost && typeof getComputedStyle === 'function' ? getComputedStyle(bgHost).backgroundColor : '';
      }
      if (cachedBgColor && cachedBgColor !== 'transparent' && cachedBgColor !== 'rgba(0, 0, 0, 0)') {
        fctx.fillStyle = cachedBgColor;
        fctx.fillRect(0, 0, copy.width, copy.height);
      } else {
        fctx.clearRect(0, 0, copy.width, copy.height);
      }
      fctx.drawImage(src, 0, 0);
      S.frozenCanvas = copy;
      S.frozenWidthPt = s.width || src.clientWidth || src.width;
      S.frozenHeightPt = s.height || (s.width ? s.width * (src.height / src.width) : src.height);
      frozenFrameRef = frameRef;
      frozenSizeKey = sizeKey;
    } catch {
      S.frozenCanvas = null; frozenFrameRef = null; frozenSizeKey = '';
    }
  }

  function paintCrop(node, canvas) {
    const rect = node.screenRect;
    if (!rect || !(rect.width > 0.5 && rect.height > 0.5)) return 'zero size or unplaced';
    if (node.hidden) return 'hidden view';
    if (!S.frozenCanvas || !S.frozenWidthPt || !S.frozenHeightPt) return 'no rendered frame yet';
    const scaleX = S.frozenCanvas.width / S.frozenWidthPt;
    const scaleY = S.frozenCanvas.height / S.frozenHeightPt;
    const sx = Math.max(0, Math.floor(rect.left * scaleX));
    const sy = Math.max(0, Math.floor(rect.top * scaleY));
    const ex = Math.min(S.frozenCanvas.width, Math.ceil((rect.left + rect.width) * scaleX));
    const ey = Math.min(S.frozenCanvas.height, Math.ceil((rect.top + rect.height) * scaleY));
    const sw = ex - sx, sh = ey - sy;
    if (!(sw > 0 && sh > 0)) return 'outside visible screen';
    const css = fitBox(rect.width, rect.height, DETAIL_W, DETAIL_H);
    const dpr = Math.min(2, globalThis.devicePixelRatio || 1);
    canvas.width = Math.max(1, Math.round(css.width * dpr));
    canvas.height = Math.max(1, Math.round(css.height * dpr));
    canvas.style.width = `${css.width}px`;
    canvas.style.height = 'auto';
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(S.frozenCanvas, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
    return null;
  }

  // ---- Click-to-inspect on the device screen ---------------------------------------------------------------

  function eventToPoints(e) {
    const s = getScreen();
    if (!s?.canvas || !s.width) return null;
    const r = s.canvas.getBoundingClientRect();
    if (!r.width || !r.height) return null;
    const k = s.width / r.width;
    return { x: (e.clientX - r.left) * k, y: (e.clientY - r.top) * k };
  }

  function onCanvasMove(e) {
    if (!S.picking) return;
    const canvas = getScreen()?.canvas;
    if (canvas && e.target !== canvas && !canvas.contains(e.target)) { clearHighlight(true); return; }
    const pt = eventToPoints(e);
    if (!pt) return;
    const hit = hitTestNodeAt(S.roots, pt.x, pt.y);
    if (hit?.screenRect) paintHighlightBox(hit.screenRect, { hover: true });
    else clearHighlight(true);
  }

  function suppressPickTail(target) {
    const swallow = (ev) => { ev.preventDefault(); ev.stopPropagation(); ev.stopImmediatePropagation(); };
    const clean = () => {
      target.removeEventListener('pointerup', swallow, true);
      target.removeEventListener('click', swallow, true);
    };
    target.addEventListener('pointerup', swallow, true);
    target.addEventListener('click', swallow, true);
    setTimeout(clean, 400);
  }

  function onCanvasPick(e) {
    if (!S.picking) return;
    const canvas = getScreen()?.canvas;
    if (canvas && e.target !== canvas && !canvas.contains(e.target)) return;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    const target = S.pickTarget ?? canvas;
    if (target) suppressPickTail(target);
    const pt = eventToPoints(e);
    setPicking(false);
    if (!pt) return;
    const hit = hitTestNodeAt(S.roots, pt.x, pt.y);
    if (!hit) return;
    // Expand ancestors of hit so it's visible in the tree
    let p = hit.parentKey;
    while (p) { S.collapsed.delete(p); p = S.byKey.get(p)?.parentKey ?? null; }
    S.selectedKey = hit.key;
    renderTreeAndDetails({ scrollSelected: true, preserveDetails: false });
  }

  function setPicking(on) {
    const next = !!on && S.running && S.all.length > 0;
    if (S.picking === next) return;
    S.picking = next;
    pickBtn.setAttribute('aria-pressed', String(next));
    const canvas = getScreen()?.canvas;
    const prevTarget = S.pickTarget ?? canvas;
    if (next && canvas) {
      // Attach in capture phase on the canvas' parent so we intercept before device-view.mjs's own canvas pointerdown.
      const target = canvas.parentElement || canvas;
      S.pickTarget = target;
      canvas.style.cursor = 'crosshair';
      target.addEventListener('pointermove', onCanvasMove, true);
      target.addEventListener('pointerdown', onCanvasPick, true);
    } else {
      if (canvas) canvas.style.cursor = '';
      if (prevTarget) {
        prevTarget.removeEventListener('pointermove', onCanvasMove, true);
        prevTarget.removeEventListener('pointerdown', onCanvasPick, true);
      }
      S.pickTarget = null;
      clearHighlight(true);
    }
  }

  // ---- Details Pane (Execution Provenance + Geometry/Style + Live Object Fields) ---------------------------

  function ancestorChainOf(node) {
    const chain = [];
    let cur = node;
    for (let i = 0; cur && i < 40; i++) {
      chain.unshift(cur);
      cur = cur.parentKey ? S.byKey.get(cur.parentKey) : null;
    }
    return chain;
  }

  function codeJumpBtn(className, label = 'Code →') {
    if (!className || !onOpenClass) return null;
    const btn = el('button', 'cb-button ci-inline-code', label);
    btn.type = 'button';
    btn.title = `Open ${className} in the Code tab`;
    btn.addEventListener('click', (e) => { e.stopPropagation(); onOpenClass(className); });
    return btn;
  }

  function colorChip(col) {
    const label = formatColorBadge(col);
    if (!label) return null;
    const wrap = el('span', 'ci-color-val');
    if (col.hex) {
      const sw = el('span', 'ci-swatch');
      sw.style.backgroundColor = col.hex;
      if (col.alpha !== undefined && col.alpha < 1) sw.style.opacity = String(col.alpha);
      wrap.append(sw);
    }
    wrap.append(document.createTextNode(label));
    return wrap;
  }

  function appendPropRow(dl, label, content) {
    if (content === null || content === undefined || content === '') return;
    dl.append(el('dt', '', label));
    const dd = el('dd', '');
    if (content instanceof Node) dd.append(content);
    else if (Array.isArray(content)) dd.append(...content.filter(Boolean));
    else dd.textContent = String(content);
    dl.append(dd);
  }

  function renderDetails(pane, node) {
    if (!pane) return;
    if (!node) {
      pane.replaceChildren(el('p', 'logcat-empty', 'Click a component in the tree (or use Inspect on the screen) to see who produced it, handlers, style, and live fields.'));
      return;
    }
    const head = el('div', 'ci-detail-head');
    const title = el('h4', '', node.name);
    const badge = kindBadgeOf(node);
    head.append(title, el('span', badge.cls, badge.label));
    if (node.image && node.image !== badge.label) {
      head.append(el('span', `ci-pill ${node.isAppCode ? 'ci-pill-img-app' : 'ci-pill-img'}`, node.image));
    }

    const primaryCodeTarget = node.kind === 'swiftui-app'
      ? node.fullClassName
      : node.kind === 'uikit-app'
        ? node.className
        : (node.controller || node.producedBy?.name || node.ownerController?.className || (node.source === 'uikit' && !node.className.startsWith('UI') && !node.className.startsWith('_UI') ? node.className : null));
    if (primaryCodeTarget && onOpenClass) {
      const btn = el('button', 'cb-button ci-open-code', 'Open in Code →');
      btn.type = 'button';
      btn.title = `Open ${primaryCodeTarget} in the Code tab to inspect methods and set breakpoints`;
      btn.addEventListener('click', () => onOpenClass(primaryCodeTarget));
      head.append(btn);
    }

    // Clickable ancestor breadcrumb showing exactly where in the hierarchy this UI element lives
    const chain = ancestorChainOf(node);
    const crumb = el('nav', 'ci-breadcrumb');
    crumb.setAttribute('aria-label', 'Component ancestry');
    chain.forEach((anc, idx) => {
      if (idx > 0) crumb.append(el('span', 'ci-crumb-sep', '›'));
      const label = anc.controller ? `${anc.name} ‹${anc.controller}›` : anc.name;
      if (anc.key === node.key) {
        crumb.append(el('span', 'ci-crumb-cur', label));
      } else {
        const b = el('button', `ci-crumb${anc.isAppCode ? ' is-app' : ''}`, label);
        b.type = 'button';
        b.title = `Select ${anc.fullClassName || anc.name}`;
        b.addEventListener('click', () => {
          let changed = false;
          let p = anc.parentKey;
          while (p) { if (S.collapsed.delete(p)) changed = true; p = S.byKey.get(p)?.parentKey ?? null; }
          if (changed) { S.selectedKey = anc.key; renderTreeAndDetails({ scrollSelected: true, preserveDetails: false }); }
          else selectKey(anc.key, { focus: true, scroll: true });
        });
        crumb.append(b);
      }
    });

    const canvas = el('canvas', 'ci-detail-image');
    const noteEl = el('p', 'ci-noimage');
    const problem = paintCrop(node, canvas);
    if (problem) { canvas.hidden = true; noteEl.textContent = `No crop: ${problem}`; }
    else { noteEl.hidden = true; }

    // ---- Section 1: Origin & Execution Provenance ("Quem executou / produziu") ----
    const provSec = el('div', 'ci-section');
    provSec.append(el('h5', 'ci-sec-title', 'Origin & execution'));
    const provDl = el('dl', 'ci-props');

    const kindLabel = node.kind === 'swiftui-app' ? 'SwiftUI App View'
      : node.kind === 'uikit-app' ? 'UIKit App View'
      : node.kind === 'swiftui-mod' ? 'SwiftUI Modifier'
      : node.source === 'swiftui' ? 'SwiftUI Component'
      : node.source === 'uikit' ? (node.kind === 'uikit-layer' ? 'CoreAnimation Layer' : node.kind === 'uikit-item' ? 'UIKit Control Item' : 'UIKit View')
      : `Canvas Draw Op${node.drawOp ? ` (${node.drawOp})` : ''}`;
    appendPropRow(provDl, 'Kind', `${kindLabel}${node.isSwift ? ' · Swift' : node.source === 'uikit' ? ' · ObjC/UIKit' : ''}`);

    if (node.producedBy) {
      const pWrap = el('span', 'ci-prov-row');
      if (node.producedBy.key && node.producedBy.key !== node.key && S.byKey.has(node.producedBy.key)) {
        const jump = el('button', 'ci-link-btn', node.producedBy.name);
        jump.type = 'button';
        jump.title = 'Jump to producing view/controller in tree';
        jump.addEventListener('click', () => selectKey(node.producedBy.key, { focus: true, scroll: true }));
        pWrap.append(jump);
      } else {
        pWrap.append(el('strong', '', node.producedBy.name));
      }
      if (node.producedBy.image) pWrap.append(el('span', 'ci-meta-dim', ` (${node.producedBy.image})`));
      const cb = codeJumpBtn(node.producedBy.name);
      if (cb) pWrap.append(' ', cb);
      appendPropRow(provDl, 'Produced by', pWrap);
    }

    const vc = node.controllerInfo || node.ownerController;
    if (vc) {
      const vcWrap = el('span', 'ci-prov-row');
      vcWrap.append(document.createTextNode(`${vc.className}${vc.title ? ` "${vc.title}"` : ''}`));
      if (vc.image) vcWrap.append(el('span', 'ci-meta-dim', ` · ${vc.image}`));
      const cb = codeJumpBtn(vc.className);
      if (cb) vcWrap.append(' ', cb);
      appendPropRow(provDl, node.controllerInfo ? 'Controller' : 'Owner VC', vcWrap);
    }

    if (node.image) {
      appendPropRow(provDl, 'Binary / Image', `${node.image}${node.isAppCode ? ' (app code)' : node.library ? ' (system framework)' : ''}`);
    }
    if (node.swiftType && node.swiftType !== node.name) appendPropRow(provDl, 'Swift type', node.swiftType);
    else if (node.fullClassName && node.fullClassName !== node.name) appendPropRow(provDl, 'Class', node.fullClassName);
    if (node.superclasses?.length) appendPropRow(provDl, 'Inherits', node.superclasses.join(' → '));

    // App-defined UIKit overrides (drawRect:, layoutSubviews, viewDidLoad, etc.)
    const overrides = node.overrides?.length ? node.overrides : (node.controllerInfo?.overrides?.length ? node.controllerInfo.overrides : null);
    if (overrides?.length) {
      const list = el('div', 'ci-exec-list');
      for (const ov of overrides) {
        const line = el('div', 'ci-exec-item');
        line.append(el('code', '', `${ov.definedIn}.${ov.selector}`));
        if (ov.addr) line.append(el('span', 'ci-meta-dim', ` @ ${ov.addr}`));
        const cb = codeJumpBtn(ov.definedIn);
        if (cb) line.append(' ', cb);
        list.append(line);
      }
      appendPropRow(provDl, 'App methods', list);
    }

    // Compiled SwiftUI methods (body, init, handlers) from Mach-O symtab
    const swiftMethods = node.swiftMethods?.length ? node.swiftMethods : (node.producedBy?.methods?.length ? node.producedBy.methods : null);
    if (swiftMethods?.length) {
      const list = el('div', 'ci-exec-list');
      const ownerName = node.swiftMethods?.length ? node.fullClassName : node.producedBy?.name;
      for (const sm of swiftMethods.slice(0, 8)) {
        const line = el('div', 'ci-exec-item');
        line.append(el('code', '', `${sm.name}()`));
        if (sm.addr) line.append(el('span', 'ci-meta-dim', ` @ ${sm.addr}`));
        list.append(line);
      }
      const cb = codeJumpBtn(ownerName, 'Open type in Code →');
      if (cb) list.append(cb);
      appendPropRow(provDl, 'Swift symbols', list);
    }

    // Live UIControl Target -> Action handlers
    if (node.actions?.length) {
      const list = el('div', 'ci-exec-list');
      for (const act of node.actions) {
        const line = el('div', 'ci-exec-item');
        const ev = act.events?.length ? `${act.events.join('|')} → ` : '→ ';
        const who = act.targetClass ? `${act.targetClass}.${act.selector || '?'}` : (act.selector || act.actionTitle || act.actionId || 'UIAction');
        line.append(el('span', 'ci-meta-dim', ev), el('code', '', who));
        if (act.targetImage) line.append(el('span', 'ci-meta-dim', ` (${act.targetImage})`));
        const cb = codeJumpBtn(act.targetClass);
        if (cb) line.append(' ', cb);
        list.append(line);
      }
      appendPropRow(provDl, 'Actions', list);
    }

    // Live UIGestureRecognizer handlers
    if (node.gestures?.length) {
      const list = el('div', 'ci-exec-list');
      for (const g of node.gestures) {
        const line = el('div', 'ci-exec-item');
        const tDesc = (g.targets ?? []).map((t) => `${t.targetClass ?? '?'}.${t.selector ?? '?'}`).join(', ');
        line.append(el('code', '', `${g.className}${g.name ? ` "${g.name}"` : ''}`), el('span', 'ci-meta-dim', tDesc ? ` → ${tDesc}` : ''));
        const targetCls = g.targets?.find((t) => t.targetClass)?.targetClass;
        const cb = codeJumpBtn(targetCls);
        if (cb) line.append(' ', cb);
        list.append(line);
      }
      appendPropRow(provDl, 'Gestures', list);
    }

    // DataSource / Delegate (who produces table/collection cells or handles callbacks)
    if (node.dataSource) {
      const w = el('span', 'ci-prov-row');
      w.append(el('code', '', node.dataSource.className));
      if (node.dataSource.image) w.append(el('span', 'ci-meta-dim', ` (${node.dataSource.image})`));
      const cb = codeJumpBtn(node.dataSource.className);
      if (cb) w.append(' ', cb);
      appendPropRow(provDl, 'DataSource', w);
    }
    if (node.delegate) {
      const w = el('span', 'ci-prov-row');
      w.append(el('code', '', node.delegate.className));
      if (node.delegate.image) w.append(el('span', 'ci-meta-dim', ` (${node.delegate.image})`));
      const cb = codeJumpBtn(node.delegate.className);
      if (cb) w.append(' ', cb);
      appendPropRow(provDl, 'Delegate', w);
    }

    provSec.append(provDl);

    // ---- Section 2: Geometry, Style & Content ----
    const styleSec = el('div', 'ci-section');
    styleSec.append(el('h5', 'ci-sec-title', 'Layout & style'));
    const styleDl = el('dl', 'ci-props');

    if (node.screenRect) {
      const r = node.screenRect;
      appendPropRow(styleDl, 'Frame (screen)', `(${fmt(r.left)}, ${fmt(r.top)}) · ${fmt(r.width)} × ${fmt(r.height)} pt`);
      appendPropRow(styleDl, 'Bounds', `[${fmt(r.left)}, ${fmt(r.top)}] – [${fmt(r2(r.left + r.width))}, ${fmt(r2(r.top + r.height))}] pt`);
    }
    if (node.frame && (!node.screenRect || node.frame[0] !== node.screenRect.left || node.frame[1] !== node.screenRect.top)) {
      appendPropRow(styleDl, 'Local frame', `(${node.frame.map(fmt).join(', ')})`);
    }
    if (node.text) appendPropRow(styleDl, 'Text', `"${node.text}"`);
    if (node.imageName) appendPropRow(styleDl, node.isSymbol ? 'SF Symbol' : 'Image', node.imageName);
    const fontStr = formatFontLine(node.font);
    if (fontStr) appendPropRow(styleDl, 'Font', fontStr);
    if (node.textColor) appendPropRow(styleDl, 'Text color', colorChip(node.textColor));
    if (node.backgroundColor) appendPropRow(styleDl, 'Background', colorChip(node.backgroundColor));
    if (node.fillColor) appendPropRow(styleDl, 'Fill color', colorChip(node.fillColor));
    if (node.gradient) appendPropRow(styleDl, 'Paint', node.gradient);
    if (node.cornerRadius) appendPropRow(styleDl, 'Corner radius', `${fmt(node.cornerRadius)} pt`);
    if (node.lineWidth) appendPropRow(styleDl, 'Stroke width', `${fmt(node.lineWidth)} pt`);
    if (node.layer) {
      const lp = [node.layer.className];
      if (node.layer.cornerRadius) lp.push(`radius ${fmt(node.layer.cornerRadius)} pt`);
      if (node.layer.borderWidth) lp.push(`border ${fmt(node.layer.borderWidth)} pt`);
      appendPropRow(styleDl, 'Layer', lp.join(' · '));
    }
    if (node.detail) appendPropRow(styleDl, 'Detail', node.detail);
    if (node.reuseIdentifier) appendPropRow(styleDl, 'Reuse ID', node.reuseIdentifier);
    if (node.tag) appendPropRow(styleDl, 'Tag', String(node.tag));
    if (node.controlState) appendPropRow(styleDl, 'Control state', node.controlState);
    if (node.numberOfLines !== null && node.numberOfLines !== undefined) appendPropRow(styleDl, 'Lines', node.numberOfLines === 0 ? '0 (multiline)' : String(node.numberOfLines));
    if (node.clipsToBounds) appendPropRow(styleDl, 'Clips', 'clipsToBounds = true');
    if (node.userInteractionEnabled === false) appendPropRow(styleDl, 'Interaction', 'userInteractionEnabled = false');
    if (node.modifiers?.length) appendPropRow(styleDl, 'Modifiers', node.modifiers.map((m) => `.${m}`).join('  '));
    if (node.hidden) appendPropRow(styleDl, 'Visibility', 'hidden');
    if (node.alpha !== undefined && node.alpha !== 1) appendPropRow(styleDl, 'Opacity', fmt(node.alpha));
    if (node.cmdIndex !== null && node.cmdIndex !== undefined) appendPropRow(styleDl, 'Draw order', `command #${node.cmdIndex}`);
    appendPropRow(styleDl, 'Hierarchy', `depth ${node.depth} · ${node.children.length} child${node.children.length === 1 ? '' : 'ren'}`);
    if (node.handle) appendPropRow(styleDl, 'Handle', node.handle);
    if (node.note) appendPropRow(styleDl, 'Note', node.note);
    styleSec.append(styleDl);

    // ---- Section 3: Live State & Runtime Fields ----
    const stateSec = el('div', 'ci-section');
    const stateDl = el('dl', 'ci-props');
    let hasStateRows = false;
    if (node.state?.length) { appendPropRow(stateDl, 'State / Props', node.state.join(', ')); hasStateRows = true; }
    if (node.declaredFields?.length) { appendPropRow(stateDl, 'Swift fields', node.declaredFields.join(', ')); hasStateRows = true; }
    if (node.appFields?.length) {
      const fl = el('div', 'ci-exec-list');
      for (const f of node.appFields) {
        const line = el('div', 'ci-exec-item');
        line.append(el('code', '', `${f.name}`), el('span', 'ci-meta-dim', ' = '), el('code', '', f.value));
        fl.append(line);
      }
      appendPropRow(stateDl, 'Live ivars', fl);
      hasStateRows = true;
    }

    const inspectHost = el('div', 'ci-live-inspect');
    const inspectHandle = node.handle || node.ownerController?.handle || null;
    if (inspectHandle && S.running && typeof getEngine()?.pluginQuery === 'function') {
      const loadBtn = el('button', 'cb-button', node.handle ? 'Inspect all live fields' : `Inspect ${node.ownerController.className} fields`);
      loadBtn.type = 'button';
      const outBox = el('div', 'ci-live-fields');
      loadBtn.addEventListener('click', async () => {
        loadBtn.disabled = true;
        loadBtn.textContent = 'Reading memory…';
        try {
          const r = await getEngine().pluginQuery('inspect', { handle: inspectHandle, options: { depth: 2, maxFields: 40 } });
          const v = r?.value ?? r;
          const entries = Object.entries(v?.fields ?? {});
          if (!entries.length) {
            outBox.replaceChildren(el('p', 'ci-meta-dim', 'No readable fields on this object.'));
          } else {
            const fdl = el('dl', 'ci-props ci-live-dl');
            for (const [fk, fv] of entries) {
              const txt = fv === null || fv === undefined ? 'nil'
                : typeof fv === 'object' ? (
                  fv.$type
                    ? `${fv.$type}${fv.size !== undefined ? ` (${fv.size})` : ''}${fv.$handle ? ` [${fv.$handle}]` : ''}`
                    : JSON.stringify(fv).slice(0, 140)
                )
                : String(fv);
              appendPropRow(fdl, fk, txt);
            }
            outBox.replaceChildren(fdl);
            pane._liveFieldsOpen = true;
          }
          loadBtn.textContent = 'Refresh live fields';
        } catch (err) {
          outBox.replaceChildren(el('p', 'ci-meta-dim', `Could not read fields: ${err?.message ?? err}`));
          loadBtn.textContent = 'Retry live fields';
        } finally {
          loadBtn.disabled = false;
        }
      });
      inspectHost.append(loadBtn, outBox);
      hasStateRows = true;
    }

    const nodesToRender = [head, crumb, canvas, noteEl, provSec, styleSec];
    if (hasStateRows) {
      stateSec.append(el('h5', 'ci-sec-title', 'State & live fields'));
      if (stateDl.childNodes.length) stateSec.append(stateDl);
      if (inspectHost.childNodes.length) stateSec.append(inspectHost);
      nodesToRender.push(stateSec);
    }
    pane.replaceChildren(...nodesToRender);
  }

  // ---- Tree Rendering & Selection (persistent DOM shells + scroll preservation) ----------------------------

  const statusEl = el('p', 'ci-status');
  const splitEl = el('div', 'ci-split');
  const treeEl = el('div', 'ci-tree');
  treeEl.setAttribute('role', 'tree');
  treeEl.setAttribute('aria-label', 'Screen components');
  const detailsEl = el('div', 'ci-details');
  splitEl.append(treeEl, detailsEl);

  function scrollRowIntoTree(container, row) {
    if (!container || !row) return;
    const cRect = container.getBoundingClientRect();
    const rRect = row.getBoundingClientRect();
    if (!cRect.height || !rRect.height) return;
    if (rRect.top < cRect.top) {
      container.scrollTop += (rRect.top - cRect.top) - 8;
    } else if (rRect.bottom > cRect.bottom) {
      container.scrollTop += (rRect.bottom - cRect.bottom) + 8;
    }
  }

  function selectKey(key, { focus = false, scroll = false, preserveDetails = false, prevDetailsTop = null, prevDetailsLeft = null } = {}) {
    const node = S.byKey.get(key) ?? null;
    const sameNode = detailsEl._renderedKey === (node ? key : null);
    S.selectedKey = node ? key : null;
    const savedTreeTop = treeEl.scrollTop;
    const savedTreeLeft = treeEl.scrollLeft;
    const savedBodyTop = body.scrollTop;
    const savedBodyLeft = body.scrollLeft;
    const savedDetailsTop = prevDetailsTop ?? detailsEl.scrollTop;
    const savedDetailsLeft = prevDetailsLeft ?? detailsEl.scrollLeft;

    const rows = [...treeEl.querySelectorAll('.ci-row')];
    let selectedRow = null;
    for (const row of rows) {
      const on = row._key === S.selectedKey;
      row.classList.toggle('selected', on);
      row.setAttribute('aria-selected', String(on));
      row.tabIndex = on ? 0 : -1;
      if (on) selectedRow = row;
    }
    if (selectedRow && focus) selectedRow.focus({ preventScroll: true });
    if (selectedRow && scroll) {
      scrollRowIntoTree(treeEl, selectedRow);
    } else {
      treeEl.scrollTop = savedTreeTop;
      treeEl.scrollLeft = savedTreeLeft;
    }
    body.scrollTop = savedBodyTop;
    body.scrollLeft = savedBodyLeft;

    if (!(preserveDetails && sameNode && detailsEl._liveFieldsOpen)) {
      renderDetails(detailsEl, node);
      detailsEl._renderedKey = S.selectedKey;
      detailsEl._liveFieldsOpen = false;
      if (sameNode && preserveDetails) {
        detailsEl.scrollTop = savedDetailsTop;
        detailsEl.scrollLeft = savedDetailsLeft;
      } else {
        detailsEl.scrollTop = 0;
        detailsEl.scrollLeft = 0;
      }
    }
    clearHighlight(true);
    if (node?.placed && node.screenRect) paintHighlightBox(node.screenRect);
    else clearHighlight();
  }

  function renderTreeRow(node) {
    const row = el('div', 'ci-row ci-view');
    row._key = node.key;
    row.tabIndex = node.key === S.selectedKey ? 0 : -1;
    row.setAttribute('role', 'treeitem');
    row.setAttribute('aria-level', String(node.depth + 1));
    row.setAttribute('aria-selected', String(node.key === S.selectedKey));
    row.style.setProperty('--ci-depth', String(Math.min(node.depth, 24)));
    if (node.key === S.selectedKey) row.classList.add('selected');
    if (node.hidden) row.classList.add('is-hidden');
    if (node.isAppCode) row.classList.add('is-app-view');

    const hasKids = node.children.length > 0;
    const isCollapsed = S.collapsed.has(node.key);
    const twist = el('span', 'ci-twist', hasKids ? (isCollapsed ? '▸' : '▾') : '');
    if (hasKids) {
      row.setAttribute('aria-expanded', String(!isCollapsed));
      twist.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (S.collapsed.has(node.key)) S.collapsed.delete(node.key);
        else S.collapsed.add(node.key);
        renderTreeAndDetails({ preserveDetails: true });
      });
    }

    const nameEl = el('span', `ci-name ci-class${node.isAppCode ? ' is-app' : ''}`, node.name);
    row.append(twist, nameEl);

    if (node.controller) row.append(el('span', 'ci-vc', `‹${node.controller}›`));
    if (node.text) row.append(el('span', 'ci-text', `"${node.text.length > 48 ? `${node.text.slice(0, 48)}…` : node.text}"`));
    else if (node.imageName) row.append(el('span', 'ci-text', `${node.isSymbol ? 'SF ' : ''}"${node.imageName}"`));
    else if (node.detail) row.append(el('span', 'ci-flag', node.detail));
    if (node.actions?.length) {
      const a0 = node.actions[0];
      const actLabel = a0.selector ? `⚡ ${a0.selector}` : (a0.actionTitle ? `⚡ ${a0.actionTitle}` : '⚡ action');
      row.append(el('span', 'ci-exec-chip', actLabel));
    } else if (node.gestures?.length) {
      const g0 = node.gestures[0];
      const sel0 = g0.targets?.[0]?.selector;
      row.append(el('span', 'ci-exec-chip', sel0 ? `⚡ ${sel0}` : `⚡ ${g0.className.replace(/^UI|GestureRecognizer$/g, '') || 'gesture'}`));
    } else if (node.overrides?.length) {
      row.append(el('span', 'ci-override-chip', `✎ ${node.overrides[0].selector}`));
    }
    if (!node.isAppCode && node.producedBy && node.producedBy.key !== node.key && node.children.length === 0) {
      row.append(el('span', 'ci-origin-chip', `← ${node.producedBy.shortName}`));
    }
    if (node.hidden) row.append(el('span', 'ci-flag', 'hidden'));

    const badge = kindBadgeOf(node);
    const sizeText = node.screenRect ? `${Math.round(node.screenRect.width)}×${Math.round(node.screenRect.height)}` : '';
    const imgPrefix = node.isAppCode && node.image && node.image !== 'UIKit' && node.image !== 'SwiftUI' ? node.image : badge.label;
    const kindMeta = el('small', 'ci-kind', sizeText ? `${imgPrefix} · ${sizeText}` : imgPrefix);
    row.append(kindMeta);

    const tipParts = [node.swiftType || node.fullClassName || node.name];
    if (node.image) tipParts.push(`[${node.image}]`);
    if (node.producedBy && node.producedBy.name !== node.name) tipParts.push(`produced by ${node.producedBy.name}`);
    row.title = tipParts.join(' ');
    row.addEventListener('click', () => selectKey(node.key, { focus: true }));
    row.addEventListener('mouseenter', () => { if (node.screenRect) paintHighlightBox(node.screenRect, { hover: true }); });
    row.addEventListener('mouseleave', () => clearHighlight(true));
    row.addEventListener('focus', () => { if (node.screenRect && node.key !== S.selectedKey) paintHighlightBox(node.screenRect, { hover: true }); });
    row.addEventListener('blur', () => clearHighlight(true));
    row.addEventListener('keydown', (e) => {
      const rows = [...treeEl.querySelectorAll('.ci-row')];
      const at = rows.indexOf(row);
      if (e.key === 'ArrowDown' && rows[at + 1]) { e.preventDefault(); selectKey(rows[at + 1]._key, { focus: true, scroll: true }); }
      else if (e.key === 'ArrowUp' && rows[at - 1]) { e.preventDefault(); selectKey(rows[at - 1]._key, { focus: true, scroll: true }); }
      else if (e.key === 'Home' && rows[0]) { e.preventDefault(); selectKey(rows[0]._key, { focus: true, scroll: true }); }
      else if (e.key === 'End' && rows.length) { e.preventDefault(); selectKey(rows[rows.length - 1]._key, { focus: true, scroll: true }); }
      else if (e.key === 'ArrowRight' && hasKids) {
        e.preventDefault();
        if (S.collapsed.has(node.key)) { S.collapsed.delete(node.key); renderTreeAndDetails({ preserveDetails: true }); selectKey(node.key, { focus: true, preserveDetails: true }); }
        else if (rows[at + 1]) selectKey(rows[at + 1]._key, { focus: true, scroll: true });
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        if (hasKids && !S.collapsed.has(node.key)) { S.collapsed.add(node.key); renderTreeAndDetails({ preserveDetails: true }); selectKey(node.key, { focus: true, preserveDetails: true }); }
        else if (node.parentKey) selectKey(node.parentKey, { focus: true, scroll: true });
      } else if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault(); selectKey(node.key, { focus: true });
      }
    });
    return row;
  }

  function rebuildNormalized() {
    if (!S.raw) { S.roots = []; S.flat = []; S.all = []; S.byKey = new Map(); S.screenKind = 'empty'; return; }
    S.roots = buildUnifiedTree({
      uikitWindows: S.raw.uikit?.windows ?? [],
      swiftuiRoot: S.raw.swiftuiRoot,
      hostingTrees: S.raw.hostingTrees,
      frame: S.raw.frame,
      fullTree: fullTreeBox.checked,
    });
    const needle = filter.value.trim().toLowerCase();
    const res = flattenTree(S.roots, S.collapsed, needle, { appOnly: appOnlyBox.checked });
    S.flat = res.flat;
    S.all = res.all;
    S.byKey = res.byKey;
    S.screenKind = screenKindOf(S.all, S.raw.uikit?.windows, S.raw.swiftuiRoot);
  }

  function renderTreeAndDetails({ scrollSelected = false, preserveDetails = true } = {}) {
    if (!S.raw) { render(); return; }
    const hadSplit = body.contains(splitEl);
    const prevTreeTop = hadSplit ? treeEl.scrollTop : 0;
    const prevTreeLeft = hadSplit ? treeEl.scrollLeft : 0;
    const prevDetailsTop = hadSplit ? detailsEl.scrollTop : 0;
    const prevDetailsLeft = hadSplit ? detailsEl.scrollLeft : 0;
    const prevBodyTop = body.scrollTop;
    const prevBodyLeft = body.scrollLeft;

    const needle = filter.value.trim().toLowerCase();
    const res = flattenTree(S.roots, S.collapsed, needle, { appOnly: appOnlyBox.checked });
    S.flat = res.flat;
    S.all = res.all;
    S.byKey = res.byKey;

    const appViews = S.all.filter((n) => n.kind === 'swiftui-app').length;
    const swiftuiCount = S.all.filter((n) => n.source === 'swiftui').length;
    const uikitCount = S.all.filter((n) => n.source === 'uikit').length;
    const renderedCount = S.all.filter((n) => n.source === 'rendered').length;

    const parts = [`Screen: ${SCREEN_LABELS[S.screenKind]}`];
    if (S.screenKind === 'swiftui') {
      parts.push(`${fullTreeBox.checked ? 'full tree' : 'components'}: ${swiftuiCount} SwiftUI${appViews ? ` (${appViews} app view${appViews === 1 ? '' : 's'})` : ''}`);
    } else if (S.screenKind === 'mixed') {
      parts.push(`${uikitCount} UIKit · ${swiftuiCount} SwiftUI${appViews ? ` (${appViews} app)` : ''}`);
    } else if (S.screenKind === 'uikit') {
      const wc = S.raw.uikit?.windows?.length ?? 0;
      parts.push(`${wc} window${wc === 1 ? '' : 's'}, ${uikitCount} view${uikitCount === 1 ? '' : 's'}`);
    } else if (renderedCount) {
      parts.push(`${renderedCount} rendered element${renderedCount === 1 ? '' : 's'}`);
    }
    if (S.raw.ms !== undefined) parts.push(`captured in ${S.raw.ms} ms`);
    if (needle) parts.push(`${S.flat.length} match "${filter.value.trim()}"`);
    if (S.raw.swiftuiRoot?.paused) parts.push('debugger paused (showing rendered fallback)');
    statusEl.textContent = parts.join(' · ');

    if (!hadSplit) body.replaceChildren(statusEl, splitEl);
    if (S.flat.length) {
      treeEl.replaceChildren(...S.flat.map(renderTreeRow));
    } else {
      treeEl.replaceChildren(el('p', 'logcat-empty', S.all.length ? `No component matches "${filter.value.trim()}".` : 'No visible components captured yet.'));
    }
    treeEl.scrollTop = prevTreeTop;
    treeEl.scrollLeft = prevTreeLeft;
    body.scrollTop = prevBodyTop;
    body.scrollLeft = prevBodyLeft;

    // Count pill in tab header
    if (S.screenKind === 'swiftui') setCount(`SwiftUI · ${swiftuiCount}`);
    else if (S.screenKind === 'mixed') setCount(`UIKit + SwiftUI · ${uikitCount + swiftuiCount}`);
    else if (S.screenKind === 'uikit') setCount(`${uikitCount} view${uikitCount === 1 ? '' : 's'}`);
    else if (renderedCount) setCount(`${renderedCount} element${renderedCount === 1 ? '' : 's'}`);
    else setCount('empty');

    copyBtn.disabled = !S.all.length;
    pickBtn.disabled = !S.all.length;

    const firstRow = treeEl.querySelector('.ci-row');
    if (S.selectedKey && S.byKey.has(S.selectedKey)) {
      selectKey(S.selectedKey, { scroll: scrollSelected, preserveDetails, prevDetailsTop, prevDetailsLeft });
    } else {
      S.selectedKey = null;
      detailsEl._renderedKey = null;
      detailsEl._liveFieldsOpen = false;
      if (firstRow) firstRow.tabIndex = 0;
      renderDetails(detailsEl, null);
      clearHighlight();
    }
  }

  function render() {
    clearHighlight();
    const engine = getEngine();
    copyBtn.disabled = true;
    pickBtn.disabled = true;
    if (S.error) { body.replaceChildren(el('p', 'cp-note ci-status', S.error)); setCount('error'); return; }
    if (!engine) {
      body.replaceChildren(el('p', 'logcat-empty', 'Open and run an app to inspect its SwiftUI and UIKit layout hierarchy.'));
      setCount(S.ended ? 'ended' : 'no app');
      return;
    }
    if (!S.running) {
      body.replaceChildren(el('p', 'logcat-empty', S.ended ? 'The app has ended. Run it again to inspect its layout.' : 'Run the app and press Capture to inspect its layout.'));
      setCount(S.ended ? 'ended' : 'not running');
      return;
    }
    if (!S.raw) {
      const msg = !S.busy
        ? 'Press Capture to inspect the current SwiftUI and UIKit hierarchy.'
        : S.progress
          ? `Scanning UIKit windows: ${S.progress.scanned} blocks, ${S.progress.windows} window${S.progress.windows === 1 ? '' : 's'}…`
          : 'Capturing the layout hierarchy…';
      body.replaceChildren(el('p', 'logcat-empty', msg));
      setCount(S.busy ? 'capturing…' : 'ready');
      return;
    }
    renderTreeAndDetails();
  }

  async function refresh({ full = false } = {}) {
    const engine = getEngine();
    if (!root.open || !engine || !S.running) { render(); return; }
    if (S.busy) { S.pending = true; return; }
    S.busy = true;
    S.error = null;
    captureBtn.disabled = true;
    if (!S.raw) render();
    const t0 = performance.now();
    try {
      S.progress = null;
      const frame = getFrame();
      let swiftuiRoot = null;
      let uikit = { windows: [], scan: { scanned: 0, done: true, pages: 0, ms: 0, reused: false }, truncated: false };
      const hostingTrees = new Map();

      if (typeof engine.pluginQuery === 'function') {
        // 1. Fast on-demand SwiftUI App root query (< 5 ms if SwiftUI App.main host is active)
        try {
          const sr = await engine.pluginQuery('swiftuiTree', {});
          swiftuiRoot = sr?.value ?? sr ?? null;
        } catch {
          swiftuiRoot = null;
        }

        // 2. If not a pure SwiftUI App.main host (or full refresh requested without SwiftUI roots), scan UIKit windows
        const hasSwiftUIAppRoot = !!(swiftuiRoot?.roots?.length);
        if (!hasSwiftUIAppRoot) {
          uikit = await fetchViewTree((q, a) => engine.pluginQuery(q, a), {
            known: full ? null : S.known,
            onPage: (p) => { S.progress = p; if (!S.raw) render(); },
          });
          if (!uikit.scan.reused) {
            S.scanInfo = uikit.scan;
            S.known = uikit.scan.done ? uikit.windows.map((w) => w.handle) : null;
          }
          // 3. For any _LabHostingView / UIHostingController in the UIKit tree, query its real SwiftUI component tree!
          // Prefer exact _LabHostingView handles first (those are the keys in _LabHostingView.activeHostingViews).
          const directHosts = [];
          const otherHosts = [];
          const findHosts = (n) => {
            if (!n) return;
            if (n.handle) {
              if (/_LabHostingView|_UIHostingView/.test(n.className)) directHosts.push(n.handle);
              else if (n.isSwiftUIHost || SWIFTUI_HOST.test(`${n.className} ${n.controller ?? ''}`)) otherHosts.push(n.handle);
            }
            for (const c of n.children ?? []) findHosts(c);
          };
          for (const w of uikit.windows) findHosts(w);
          const hostHandles = [...new Set([...directHosts, ...otherHosts])];
          for (const h of hostHandles.slice(0, 12)) {
            try {
              const hr = await engine.pluginQuery('swiftuiTree', { hostingView: h });
              const hv = hr?.value ?? hr;
              if (hv?.roots?.length) hostingTrees.set(h, hv);
            } catch { /* fallback to renderedHierarchyOf */ }
          }
        }
      }

      freezeScreenCanvas(frame);
      S.raw = {
        uikit,
        swiftuiRoot,
        hostingTrees,
        frame,
        capturedAt: new Date().toISOString(),
        ms: Math.round(performance.now() - t0),
      };
      rebuildNormalized();
    } catch (e) {
      S.raw = null;
      S.known = null;
      S.error = e?.code === 'no-app' ? null : `Could not inspect layout: ${e?.message ?? e}${e?.code ? ` (${e.code})` : ''}`;
      if (e?.code === 'no-app') S.running = false;
    } finally {
      S.busy = false;
      captureBtn.disabled = false;
      S.lastAt = performance.now();
      render();
      if (S.pending) { S.pending = false; schedule(); }
    }
  }

  function schedule() {
    if (!root.open || !S.running || !followBox.checked || S.timer) return;
    const wait = Math.max(0, autoRefreshMs - (performance.now() - S.lastAt));
    S.timer = setTimeout(() => { S.timer = 0; refresh(); }, wait);
  }

  captureBtn.addEventListener('click', () => { detailsEl._liveFieldsOpen = false; refresh({ full: true }); });
  pickBtn.addEventListener('click', () => setPicking(!S.picking));
  filter.addEventListener('input', () => renderTreeAndDetails());
  appOnlyBox.addEventListener('change', () => renderTreeAndDetails());
  fullTreeBox.addEventListener('change', () => {
    if (S.raw) {
      S.collapsed.clear();
      S.selectedKey = null;
      rebuildNormalized();
      renderTreeAndDetails();
    }
  });
  copyBtn.addEventListener('click', async () => {
    if (!S.raw) return;
    const prev = copyBtn.textContent;
    try {
      const json = exportTreeJSON({ capturedAt: S.raw.capturedAt, screenKind: S.screenKind, roots: S.roots });
      await navigator.clipboard.writeText(json);
      copyBtn.textContent = 'Copied';
    } catch {
      copyBtn.textContent = 'Failed';
    }
    setTimeout(() => { copyBtn.textContent = prev; }, 1600);
  });
  root.addEventListener('toggle', () => {
    if (root.open) refresh();
    else { setPicking(false); clearHighlight(); releaseFrozenCanvas(); }
  });

  render();

  return {
    setRunning(v) {
      S.running = !!v;
      S.known = null;
      S.scanInfo = null;
      if (S.running) { S.ended = false; S.raw = null; S.error = null; }
      else { S.ended = true; S.raw = null; setPicking(false); releaseFrozenCanvas(); }
      clearTimeout(S.timer); S.timer = 0;
      render();
      if (S.running && root.open) refresh();
    },
    setApp() {
      S.running = false; S.ended = false; S.raw = null; S.error = null; S.known = null; S.scanInfo = null;
      S.collapsed.clear(); S.selectedKey = null; setPicking(false); releaseFrozenCanvas();
      render();
    },
    trim() { releaseFrozenCanvas(); },
    frameArrived() { if (root.open && S.running && followBox.checked) schedule(); },
    refresh,
    get tree() { return S.raw?.uikit ?? null; },
    get state() { return S; },
  };
}
