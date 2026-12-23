import { APKError } from './apk-runtime.js?v=c69b9d5d6e0e';
const VIEW = 'Landroid/view/View;', GROUP = 'Landroid/view/ViewGroup;', OWNER_VIEW = 'Landroidx/compose/ui/platform/AndroidComposeView;';
const OWNER = 'Landroidx/compose/ui/semantics/SemanticsOwner;', NODE = 'Landroidx/compose/ui/semantics/SemanticsNode;', CONFIG = 'Landroidx/compose/ui/semantics/SemanticsConfiguration;', KEY = 'Landroidx/compose/ui/semantics/SemanticsPropertyKey;';
const ACTION = 'Landroidx/compose/ui/semantics/AccessibilityAction;', ANNOTATED = 'Landroidx/compose/ui/text/AnnotatedString;', RECT = 'Landroidx/compose/ui/geometry/Rect;';
const ACTION_TYPES = new Map([['OnClick', []], ['OnLongClick', []], ['RequestFocus', []], ['Dismiss', []], ['Expand', []], ['Collapse', []], ['CopyText', []], ['CutText', []], ['PasteText', []], ['SetText', ['text']], ['InsertTextAtCursor', ['text']], ['ScrollBy', ['float', 'float']], ['ScrollToIndex', ['int']], ['SetProgress', ['float']], ['SetSelection', ['int', 'int', 'boolean']]]);
const ACTION_NAMES = [...ACTION_TYPES.keys()];
const params = signature => signature.slice(1, signature.indexOf(')')).match(/\[*L[^;]+;|\[*[ZBCSIFJD]/g) || [];
const METHOD_CACHE = new Map();
const methodRef = (owner, name, signature) => {
  const key = `${owner}->${name}${signature}`;
  let entry = METHOD_CACHE.get(key);
  if (entry === undefined) {
    entry = { owner, name, signature, nameSig: `${name}${signature}`, key, parameters: params(signature), result: signature.slice(signature.indexOf(')') + 1) };
    METHOD_CACHE.set(key, entry);
  }
  return entry;
};
const M_LIST_SIZE = methodRef('Ljava/util/List;', 'size', '()I');
const M_LIST_GET = methodRef('Ljava/util/List;', 'get', '(I)Ljava/lang/Object;');
const M_BOOL_VAL = methodRef('Ljava/lang/Boolean;', 'booleanValue', '()Z');
const M_ANNOTATED_TEXT = methodRef(ANNOTATED, 'getText', '()Ljava/lang/String;');
const M_GROUP_COUNT = methodRef(GROUP, 'getChildCount', '()I');
const M_GROUP_CHILD = methodRef(GROUP, 'getChildAt', '(I)Landroid/view/View;');
const M_CONFIG_ITER = methodRef(CONFIG, 'iterator', '()Ljava/util/Iterator;');
const M_ITER_HAS_NEXT = methodRef('Ljava/util/Iterator;', 'hasNext', '()Z');
const M_ITER_NEXT = methodRef('Ljava/util/Iterator;', 'next', '()Ljava/lang/Object;');
const M_ENTRY_KEY = methodRef('Ljava/util/Map$Entry;', 'getKey', '()Ljava/lang/Object;');
const M_ENTRY_VALUE = methodRef('Ljava/util/Map$Entry;', 'getValue', '()Ljava/lang/Object;');
const M_KEY_NAME = methodRef(KEY, 'getName', '()Ljava/lang/String;');
const M_NODE_ID = methodRef(NODE, 'getId', '()I');
const M_NODE_CONFIG = methodRef(NODE, 'getConfig', `()${CONFIG}`);
const M_NODE_BOUNDS = methodRef(NODE, 'getBoundsInRoot', `()${RECT}`);
const M_NODE_CHILDREN = methodRef(NODE, 'getChildren', '()Ljava/util/List;');
const M_NODE_LAYOUT = methodRef(NODE, 'getLayoutInfo', '()Landroidx/compose/ui/layout/LayoutInfo;');
const M_LAYOUT_PLACED = methodRef('Landroidx/compose/ui/layout/LayoutInfo;', 'isPlaced', '()Z');
const M_RECT_LEFT = methodRef(RECT, 'getLeft', '()F');
const M_RECT_TOP = methodRef(RECT, 'getTop', '()F');
const M_RECT_RIGHT = methodRef(RECT, 'getRight', '()F');
const M_RECT_BOTTOM = methodRef(RECT, 'getBottom', '()F');
const M_ACTION_GET = methodRef(ACTION, 'getAction', '()Lkotlin/Function;');
const M_ACTION_LABEL = methodRef(ACTION, 'getLabel', '()Ljava/lang/String;');
const M_ENUM_NAME = methodRef('Ljava/lang/Enum;', 'name', '()Ljava/lang/String;');
const M_OWNER_GET = methodRef(OWNER_VIEW, 'getSemanticsOwner', `()${OWNER}`);
const M_OWNER_ROOT = methodRef(OWNER, 'getRootSemanticsNode', `()${NODE}`);
const M_OWNER_UNMERGED = methodRef(OWNER, 'getUnmergedRootSemanticsNode', `()${NODE}`);
const M_VIEW_ATTACHED = methodRef(VIEW, 'isAttachedToWindow', '()Z');
const M_VIEW_WIDTH = methodRef(VIEW, 'getWidth', '()I');
const M_VIEW_HEIGHT = methodRef(VIEW, 'getHeight', '()I');
const floats = new DataView(new ArrayBuffer(4));
const float = bits => { floats.setInt32(0, bits, true); return floats.getFloat32(0, true); };
const bits = value => { floats.setFloat32(0, value, true); return floats.getInt32(0, true); };
const fail = (message, details = {}) => { throw new APKError(message, { kind: 'compose-semantics-unsupported', ...details }); };
// A tap on a node that vanished (navigation/recomposition race) is harmless on a device; callers drop it instead of ending the session.
export const STALE_NODE_KIND = 'compose-semantics-stale-node';
const stale = (message, details = {}) => fail(message, { ...details, kind: STALE_NODE_KIND });

/** Accessibility adapter over public, original Compose DEX methods. This never
 * constructs a SemanticsOwner/Node or reads an application's private model.
 * Node and action references remain private; callers receive serializable data.
 */
export function createComposeSemanticsDriver(runtime) {
  const refs = new Map(); let lastRoots = null, lastMerged = true;
  // Real WindowManager roots, bottom to top. The topmost modal window (the Activity window is the base) and every window above it are
  // reachable; roots below a modal window are blocked exactly like touch/accessibility dispatch on Android.
  const windowRoots = () => runtime.platform?.viewRoots?.(runtime) ?? (runtime.root ? [{ root: runtime.root, window: null }] : []);
  const reachable = all => {
    let floor = 0; all.forEach((value, index) => { if (value.window && value.window.visible !== false && value.window.modal) floor = index; });
    return all.slice(floor);
  };
  // The Activity root may sit below framework-owned decor Views, so the owning window is the nearest ancestor-or-self that is a registered root.
  const windowOf = (all, view) => { const seen = new Set(); let ref = view; while (ref && !seen.has(ref.ref) && seen.size < 4096) { const found = all.find(value => value.root.ref === ref.ref); if (found) return found; seen.add(ref.ref); ref = runtime.object(ref).parent; } return null; };
  const args1Pool = [], args2Pool = [];
  const call = (receiver, owner, name, signature, values = [], mode = 'virtual') => runtime.dispatch(methodRef(owner, name, signature), mode === 'static' ? values : (values.length ? [receiver, ...values] : [receiver]), mode);
  const call0 = (receiver, m) => {
    const a = args1Pool.length ? args1Pool.pop() : [null];
    a[0] = receiver;
    try { return runtime.dispatch(m, a, 'virtual'); } finally { a[0] = null; if (args1Pool.length < 16) args1Pool.push(a); }
  };
  const call1 = (receiver, m, a0) => {
    const a = args2Pool.length ? args2Pool.pop() : [null, null];
    a[0] = receiver; a[1] = a0;
    try { return runtime.dispatch(m, a, 'virtual'); } finally { a[0] = null; a[1] = null; if (args2Pool.length < 16) args2Pool.push(a); }
  };
  const string = value => value == null ? null : runtime.javaString(value, 'Ljava/lang/String;');
  const list = (value, limit = 1024) => {
    if (!value) return []; const count = call0(value, M_LIST_SIZE);
    if (!Number.isInteger(count) || count < 0 || count > limit) fail('Excessive Compose semantics collection', { count, limit });
    const out = new Array(count);
    for (let i = 0; i < count; i++) out[i] = call1(value, M_LIST_GET, i);
    return out;
  };
  const boolean = value => {
    if (value && typeof value === 'object' && runtime.typeOf(value) === 'Ljava/lang/Boolean;') {
      const boxed = runtime.object(value).boxed;
      if (boxed !== undefined) return !!boxed;
    }
    return !!call0(value, M_BOOL_VAL);
  };
  const annotatedText = value => string(call0(value, M_ANNOTATED_TEXT));
  const ownerViews = roots => {
    const result = [], seen = new Set();
    const visit = (ref, depth) => {
      if (!ref) return; if (depth > 64 || seen.size >= 4096 || seen.has(ref.ref)) fail('Cyclic/excessive native View hierarchy while locating Compose owners');
      seen.add(ref.ref); const type = runtime.object(ref).type;
      if (!runtime.isSubtype(type, VIEW)) fail('Compose semantics roots must be actual Android Views', { type });
      if (runtime.isSubtype(type, OWNER_VIEW)) result.push(ref);
      if (runtime.isSubtype(type, GROUP)) {
        const count = call0(ref, M_GROUP_COUNT); if (count < 0 || count > 4096) fail('Invalid native ViewGroup child count');
        for (let i = 0; i < count; i++) visit(call1(ref, M_GROUP_CHILD, i), depth + 1);
      }
    };
    for (const root of roots) visit(root, 0); return result;
  };
  const properties = config => {
    const iterator = call0(config, M_CONFIG_ITER), values = new Map();
    while (call0(iterator, M_ITER_HAS_NEXT)) {
      if (values.size >= 256) fail('Compose semantics property limit exceeded');
      const entry = call0(iterator, M_ITER_NEXT);
      const key = call0(entry, M_ENTRY_KEY);
      const name = string(call0(key, M_KEY_NAME));
      values.set(name, call0(entry, M_ENTRY_VALUE));
    }
    return values;
  };
  /** TextSelectionRange (a text field's cursor or selection): the boxed androidx.compose.ui.text.TextRange packs start in the high and end in the low 32 bits. */
  const textRange = value => { const packed = BigInt.asIntN(64, BigInt(call(value, 'Landroidx/compose/ui/text/TextRange;', 'unbox-impl', '()J'))); return [Number(BigInt.asIntN(32, packed >> 32n)), Number(BigInt.asIntN(32, packed))]; };
  /** ProgressBarRangeInfo (Slider, progress indicators): current value, [start, end] and the number of discrete steps. */
  const rangeInfo = value => {
    const RANGE_INFO = 'Landroidx/compose/ui/semantics/ProgressBarRangeInfo;', RANGE = 'Lkotlin/ranges/ClosedFloatingPointRange;', COMPARABLE = 'Ljava/lang/Comparable;';
    const range = call(value, RANGE_INFO, 'getRange', `()${RANGE}`), unbox = box => call(box, 'Ljava/lang/Float;', 'floatValue', '()F');
    return { current: float(call(value, RANGE_INFO, 'getCurrent', '()F')), start: float(unbox(call(range, 'Lkotlin/ranges/ClosedRange;', 'getStart', `()${COMPARABLE}`))), end: float(unbox(call(range, 'Lkotlin/ranges/ClosedRange;', 'getEndInclusive', `()${COMPARABLE}`))), steps: call(value, RANGE_INFO, 'getSteps', '()I') };
  };
  const normalize = (viewId, ref, parentId) => {
    const nodeId = call0(ref, M_NODE_ID), config = call0(ref, M_NODE_CONFIG), values = properties(config);
    const rect = call0(ref, M_NODE_BOUNDS);
    const left = float(call0(rect, M_RECT_LEFT)), top = float(call0(rect, M_RECT_TOP)), right = float(call0(rect, M_RECT_RIGHT)), bottom = float(call0(rect, M_RECT_BOTTOM));
    if (!Number.isFinite(left) || !Number.isFinite(top) || !Number.isFinite(right) || !Number.isFinite(bottom)) fail('Non-finite bounds returned by original Compose semantics');
    const bounds = { left, top, right, bottom };
    const actions = [], actionRefs = new Map();
    if (values.size) {
      for (let i = 0; i < ACTION_NAMES.length; i++) {
        const name = ACTION_NAMES[i];
        if (!values.has(name)) continue;
        const value = values.get(name), fn = call0(value, M_ACTION_GET);
        if (fn) { actions.push({ name, label: string(call0(value, M_ACTION_LABEL)) }); actionRefs.set(name, fn); }
      }
    }
    refs.set(`${viewId}:${nodeId}`, { ref, config, actionRefs, disabled: values.has('Disabled') });
    return { nodeId, parentId, testTag: values.has('TestTag') ? string(values.get('TestTag')) : null,
      texts: values.has('Text') ? list(values.get('Text')).map(annotatedText) : [],
      editableText: values.has('EditableText') ? annotatedText(values.get('EditableText')) : null,
      textSelection: values.has('TextSelectionRange') ? textRange(values.get('TextSelectionRange')) : null,
      contentDescriptions: values.has('ContentDescription') ? list(values.get('ContentDescription')).map(string) : [],
      disabled: values.has('Disabled'), invisibleToUser: values.has('InvisibleToUser'), focused: values.has('Focused') ? boolean(values.get('Focused')) : null,
      selected: values.has('Selected') ? boolean(values.get('Selected')) : null,
      toggleState: values.has('ToggleableState') ? string(call0(values.get('ToggleableState'), M_ENUM_NAME)) : null,
      role: values.has('Role') ? runtime.javaString(values.get('Role')) : null,
      rangeInfo: values.has('ProgressBarRangeInfo') ? rangeInfo(values.get('ProgressBarRangeInfo')) : null,
      isDialog: values.has('IsDialog'), isPopup: values.has('IsPopup'), boundsInRoot: bounds,
      // ComposeTestRule's isDisplayed: the LayoutNode must be placed (LayoutInfo.isPlaced). SemanticsNode.boundsInRoot keeps the LAST coordinates of a LazyColumn item that
      // scrolled out (it is composed but no longer placed), so empty bounds alone report such an item as visible.
      placed: bounds.right > bounds.left && bounds.bottom > bounds.top && !!call0(call0(ref, M_NODE_LAYOUT), M_LAYOUT_PLACED),
      propertyNames: [...values.keys()], actions };
  };
  const snapshot = ({ roots: explicitRoots, merged = true, maxNodes = 1024 } = {}) => {
    if (!Number.isInteger(maxNodes) || maxNodes < 1 || maxNodes > 4096) fail('Invalid semantics node limit');
    const hostMark = runtime.hostAllocs.length, sched = runtime.scheduler;
    if (sched) { sched.beginEvent(runtime); sched._batchDepth = (sched._batchDepth ?? 0) + 1; }
    try {
      const all = windowRoots(), roots = explicitRoots ?? reachable(all).map(value => value.root);
      refs.clear(); lastRoots = explicitRoots ?? null; lastMerged = merged;
      const owners = []; let totalNodes = 0;
      for (const view of ownerViews(roots)) {
        const owner = call0(view, M_OWNER_GET);
        if (!owner) fail('AndroidComposeView has no initialized SemanticsOwner', { ownerViewId: view.ref });
        const root = call0(owner, merged ? M_OWNER_ROOT : M_OWNER_UNMERGED), nodes = [], seen = new Set();
        const visit = (ref, parentId = null, depth = 0) => {
          if (depth > 128 || totalNodes >= maxNodes) fail('Compose semantics node limit exceeded', { maxNodes });
          const value = normalize(view.ref, ref, parentId); if (seen.has(value.nodeId)) fail('Duplicate/cyclic Compose semantics node ID', { nodeId: value.nodeId });
          seen.add(value.nodeId); nodes.push(value); totalNodes++;
          const children = list(call0(ref, M_NODE_CHILDREN));
          for (let i = 0; i < children.length; i++) visit(children[i], value.nodeId, depth + 1);
        };
        visit(root); owners.push({ ownerViewId: view.ref, window: (w => w ? { id: w.window?.id ?? null, kind: w.window?.kind ?? 'activity', modal: w.window ? !!w.window.modal : true } : null)(windowOf(all, view)), rootNodeId: nodes[0].nodeId, attached: !!call0(view, M_VIEW_ATTACHED), width: call0(view, M_VIEW_WIDTH), height: call0(view, M_VIEW_HEIGHT), merged, nodes });
      }
      return { schemaVersion: 1, source: 'original-Compose-DEX/public-SemanticsOwner', owners, totalNodes, merged };
    } finally {
      if (sched) sched._batchDepth--;
      if (runtime.hostAllocs.length > hostMark) runtime.releaseHostAllocs(hostMark);
    }
  };
  const box = (kind, value) => {
    if (kind === 'text') {
      if (typeof value !== 'string' || value.length > 65536) fail('Invalid bounded semantics text');
      const empty = call(null, 'Ljava/util/Collections;', 'emptyList', '()Ljava/util/List;', [], 'static'), ref = runtime.allocate(ANNOTATED);
      call(ref, ANNOTATED, '<init>', '(Ljava/lang/String;Ljava/util/List;Ljava/util/List;)V', [value, empty, empty], 'direct'); return ref;
    }
    if (kind === 'boolean') { if (typeof value !== 'boolean') fail('Semantics action expects boolean'); return call(null, 'Ljava/lang/Boolean;', 'valueOf', '(Z)Ljava/lang/Boolean;', [value ? 1 : 0], 'static'); }
    if (kind === 'int') { if (!Number.isInteger(value) || value < -2147483648 || value > 2147483647) fail('Semantics action expects Java int'); return call(null, 'Ljava/lang/Integer;', 'valueOf', '(I)Ljava/lang/Integer;', [value], 'static'); }
    if (!Number.isFinite(value)) fail('Semantics action expects finite float');
    return call(null, 'Ljava/lang/Float;', 'valueOf', '(F)Ljava/lang/Float;', [bits(value)], 'static');
  };
  const driver = {
    // Garbage collector roots (src/heap-gc.js): the node references kept between a snapshot and the actions performed on it.
    [Symbol.for('apkweb.gc.roots')](visit) { for (const node of refs.values()) visit(node); },
    snapshot,
    performAction({ ownerViewId, nodeId, action, args = [] }) {
      if (!ACTION_TYPES.has(action)) fail('Unsupported standard semantics action', { action });
      runtime.platform?.noteInput?.();   // an input for the collector's deferral (heap-gc.js)
      const current = snapshot({ roots: lastRoots ?? undefined, merged: lastMerged });
      const owner = current.owners.find(value => value.ownerViewId === ownerViewId);
      if (!owner) { const all = windowRoots(), hidden = all.find(value => !reachable(all).includes(value) && ownerViews([value.root]).some(view => view.ref === ownerViewId)); if (hidden) stale('Compose semantics owner belongs to a window blocked by a modal window', { ownerViewId }); }
      if (!owner?.attached) stale('Compose semantics owner is detached or no longer present', { ownerViewId });
      const node = refs.get(`${ownerViewId}:${nodeId}`); if (!node) stale('Compose semantics node is no longer present', { ownerViewId, nodeId });
      if (node.disabled) return { handled: false, reason: 'disabled' };
      const fn = node.actionRefs.get(action); if (!fn) fail('The real semantics node does not expose this action', { ownerViewId, nodeId, action });
      const kinds = ACTION_TYPES.get(action); if (!Array.isArray(args) || args.length !== kinds.length) fail('Incorrect semantics action argument count', { action, expected: kinds.length });
      const boxed = kinds.map((kind, i) => box(kind, args[i])), signature = '(' + boxed.map(() => 'Ljava/lang/Object;').join('') + ')Ljava/lang/Object;';
      const result = call(fn, `Lkotlin/jvm/functions/Function${boxed.length};`, 'invoke', signature, boxed);
      return { handled: result ? boolean(result) : false };
    },
    /** Where a scrollable node is and how far it goes, as Android accessibility reads it (AccessibilityNodeInfo scrollX/scrollY and their maximums): the node's
     * HorizontalScrollAxisRange / VerticalScrollAxisRange, whose `value` and `maxValue` are the node's own functions. A plain scroll container answers in pixels; a lazy
     * list (a node with ScrollToIndex) answers with its own estimate. null when the node is gone; an axis the node does not scroll has max 0. */
    scrollInfo({ ownerViewId, nodeId }) {
      snapshot({ roots: lastRoots ?? undefined, merged: lastMerged });
      const node = refs.get(`${ownerViewId}:${nodeId}`); if (!node) return null;
      const values = properties(node.config), RANGE = 'Landroidx/compose/ui/semantics/ScrollAxisRange;', FN = 'Lkotlin/jvm/functions/Function0;';
      const read = (range, getter) => float(call(call(call(range, RANGE, getter, `()${FN}`), FN, 'invoke', '()Ljava/lang/Object;'), 'Ljava/lang/Float;', 'floatValue', '()F'));
      const axis = name => { const range = values.get(name); if (!range) return null; const value = read(range, 'getValue'), max = read(range, 'getMaxValue'); return { value: Number.isFinite(value) ? value : 0, max: Number.isFinite(max) ? Math.max(0, max) : 0, reverse: !!call(range, RANGE, 'getReverseScrolling', '()Z') }; };
      const horizontal = axis('HorizontalScrollAxisRange'), vertical = axis('VerticalScrollAxisRange');
      return { x: horizontal?.value ?? 0, y: vertical?.value ?? 0, maxX: horizontal?.max ?? 0, maxY: vertical?.max ?? 0, horizontal: !!horizontal, vertical: !!vertical, reverseX: !!horizontal?.reverse, reverseY: !!vertical?.reverse,
        lazy: values.has('ScrollToIndex') || values.has('IndexForKey'), scrollBy: node.actionRefs.has('ScrollBy'), scrollToIndex: node.actionRefs.has('ScrollToIndex'), disabled: node.disabled };
    },
  };
  (runtime.gcExtraRoots ??= new Set()).add(driver);   // the heap collector (src/heap-gc.js) finds the node references through the runtime
  return driver;
}
