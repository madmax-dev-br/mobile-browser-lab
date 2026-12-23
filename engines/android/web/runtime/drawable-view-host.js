import {prepareCpuAnimatedVector} from './animated-vector-native.js?v=c69b9d5d6e0e';
import { APKError } from './apk-runtime.js?v=c69b9d5d6e0e';
import { getVectorGraphics } from './vector-native.js?v=c69b9d5d6e0e';
import { deferRaster, layerReplay } from './deferred-raster.js?v=c69b9d5d6e0e';
import { createNinePatchDrawableHost } from './ninepatch-drawable-host.js?v=c69b9d5d6e0e';
import { createSwitchWidgetHost } from './switch-widget-host.js?v=c69b9d5d6e0e';
import { createForceDarkHost } from './force-dark-host.js?v=c69b9d5d6e0e';
import { renderNodeByHandle } from './rendernode-native.js?v=c69b9d5d6e0e';
import { bitmapExtentProblem } from './bitmap-extent.js?v=c69b9d5d6e0e';
const COMPOUND='Landroid/widget/CompoundButton;',TEXT='Landroid/widget/TextView;',TINT='Landroid/content/res/ColorStateList;',BLEND='Landroid/graphics/BlendMode;',MODE='Landroid/graphics/PorterDuff$Mode;';
const IMAGE = 'Landroid/widget/ImageView;', VIEW = 'Landroid/view/View;', DRAWABLE = 'Landroid/graphics/drawable/Drawable;', CANVAS = 'Landroid/graphics/Canvas;';
const keys = new Set(), add = (owner, methods) => methods.forEach(method => keys.add(owner + '->' + method));
add(IMAGE, ['setImageState([IZ)V', 'onCreateDrawableState(I)[I', 'drawableStateChanged()V', '<init>(Landroid/content/Context;)V', '<init>(Landroid/content/Context;Landroid/util/AttributeSet;)V', '<init>(Landroid/content/Context;Landroid/util/AttributeSet;I)V', '<init>(Landroid/content/Context;Landroid/util/AttributeSet;II)V', 'setImageResource(I)V', 'setImageDrawable(Landroid/graphics/drawable/Drawable;)V', 'getDrawable()Landroid/graphics/drawable/Drawable;', 'setImageAlpha(I)V', 'setAlpha(I)V']);
add(VIEW, ['getDrawableState()[I', 'onCreateDrawableState(I)[I', 'mergeDrawableStates([I[I)[I', 'refreshDrawableState()V', 'drawableStateChanged()V', 'setForeground(Landroid/graphics/drawable/Drawable;)V', 'getForeground()Landroid/graphics/drawable/Drawable;', 'invalidate()V', 'postInvalidate()V', 'postInvalidateOnAnimation()V', 'setBackground(Landroid/graphics/drawable/Drawable;)V', 'setBackgroundDrawable(Landroid/graphics/drawable/Drawable;)V', 'setBackgroundResource(I)V', 'getBackground()Landroid/graphics/drawable/Drawable;', 'invalidateDrawable(Landroid/graphics/drawable/Drawable;)V', 'verifyDrawable(Landroid/graphics/drawable/Drawable;)Z', 'setContentDescription(Ljava/lang/CharSequence;)V', 'getContentDescription()Ljava/lang/CharSequence;']);
add(VIEW, ['scheduleDrawable(Landroid/graphics/drawable/Drawable;Ljava/lang/Runnable;J)V', 'unscheduleDrawable(Landroid/graphics/drawable/Drawable;Ljava/lang/Runnable;)V', 'unscheduleDrawable(Landroid/graphics/drawable/Drawable;)V']);
add(VIEW, ['setPressed(Z)V', 'isPressed()Z', 'setStateListAnimator(Landroid/animation/StateListAnimator;)V', 'getStateListAnimator()Landroid/animation/StateListAnimator;', 'jumpDrawablesToCurrentState()V']);
add(COMPOUND,[`setButtonDrawable(${DRAWABLE})V`,'setButtonDrawable(I)V',`getButtonDrawable()${DRAWABLE}`,`setButtonTintList(${TINT})V`,`getButtonTintList()${TINT}`,`setButtonTintMode(${MODE})V`,`getButtonTintMode()${MODE}`,`setButtonTintBlendMode(${BLEND})V`,`getButtonTintBlendMode()${BLEND}`,'getCompoundPaddingLeft()I','getCompoundPaddingRight()I']);
add(TEXT,['getCompoundPaddingLeft()I','getCompoundPaddingRight()I']);
const fail = message => { throw new APKError(message, { kind: 'drawable-view-unsupported' }); };
const same = (a, b) => a?.ref !== undefined && a.ref === b?.ref;
export function createDrawableViewHost(platform) {
  const ninePatch = createNinePatchDrawableHost(platform);
  const forceDark = platform.forceDarkHost ??= createForceDarkHost(platform);   // src/force-dark-host.js: shared with the content, text and snapshot paths
  const dispatch = (runtime, owner, name, parameters, result, receiver, values = [], mode = 'virtual') => runtime.dispatch({ owner, name, parameters, result, signature: `(${parameters.join('')})${result}` }, [receiver, ...values], mode);
  const compoundPadding=(runtime,receiver)=>{const view=runtime.object(receiver);if(view.switchState)return switchHost.compoundPadding(runtime,receiver,view.padding);if(!view.buttonDrawable)return platform.textViewApi.compoundPadding(runtime,receiver);const result={left:0,top:0,right:0,bottom:0,...view.padding},width=dispatch(runtime,DRAWABLE,'getIntrinsicWidth',[],'I',view.buttonDrawable);result[view.layoutDirection===1?'right':'left']+=width;return result;};
  const buttonGravity=(runtime,receiver)=>{const view=runtime.object(receiver);if(view.gravity!=null)return view.gravity;const table=platform.resources?.frameworkTable;if(!table||!view.context)return 0x800033;const id=table.findId('attr/gravity');if(!id)return 0x800033;const attrs=runtime.newArray('[I',1);runtime.array(attrs).elements=[id];const array=platform.styleBackend.obtain(runtime,platform.styleBackend.theme(runtime,view.context),null,attrs,view.defStyleAttr||table.findId('attr/'+(runtime.isSubtype(view.type,'Landroid/widget/Switch;')?'switchStyle':'checkboxStyle')));try{return dispatch(runtime,'Landroid/content/res/TypedArray;','getInt',['I','I'],'I',array,[0,0x800033]);}finally{dispatch(runtime,'Landroid/content/res/TypedArray;','recycle',[],'V',array);}};
  const switchHost = createSwitchWidgetHost(platform, { dispatch, buttonGravity });
  const buttonBounds=(runtime,receiver,width,height)=>{const view=runtime.object(receiver),drawable=view.buttonDrawable;if(!drawable)return null;const iw=dispatch(runtime,DRAWABLE,'getIntrinsicWidth',[],'I',drawable),ih=dispatch(runtime,DRAWABLE,'getIntrinsicHeight',[],'I',drawable),gravity=buttonGravity(runtime,receiver)&0x70,left=view.layoutDirection===1?width-iw:0,top=gravity===0x50?height-ih:gravity===0x10?Math.trunc((height-ih)/2):0;return {left,top,right:left+iw,bottom:top+ih};};
  const drawButton=(runtime,receiver,canvas,width,height)=>{const view=runtime.object(receiver);if(!view.buttonDrawable)return;prepareCpuAnimatedVector(runtime,view.buttonDrawable);const bounds=buttonBounds(runtime,receiver,width,height);view.buttonBounds=bounds;dispatch(runtime,DRAWABLE,'setBounds',['I','I','I','I'],'V',view.buttonDrawable,Object.values(bounds));if(view.backgroundDrawable)dispatch(runtime,DRAWABLE,'setHotspotBounds',['I','I','I','I'],'V',view.backgroundDrawable,Object.values(bounds));dispatch(runtime,DRAWABLE,'draw',[CANVAS],'V',view.buttonDrawable,[canvas]);};
  const applyButtonTint=(runtime,receiver)=>{const view=runtime.object(receiver);if(!view.buttonDrawable||!view.hasButtonTint&&!view.hasButtonBlendMode)return;view.buttonDrawable=dispatch(runtime,DRAWABLE,'mutate',[],DRAWABLE,view.buttonDrawable);prepareCpuAnimatedVector(runtime,view.buttonDrawable);if(view.hasButtonTint)dispatch(runtime,DRAWABLE,'setTintList',[TINT],'V',view.buttonDrawable,[view.buttonTintList??null]);if(view.hasButtonBlendMode)dispatch(runtime,DRAWABLE,'setTintBlendMode',[BLEND],'V',view.buttonDrawable,[view.buttonTintBlendMode??null]);if(dispatch(runtime,DRAWABLE,'isStateful',[],'Z',view.buttonDrawable))dispatch(runtime,DRAWABLE,'setState',['[I'],'Z',view.buttonDrawable,[dispatch(runtime,VIEW,'getDrawableState',[],'[I',receiver)]);};
  /** ThreadedRenderer's draw pass for one View layer: View.draw records into a RenderNode through a hardware RecordingCanvas (Canvas.isHardwareAccelerated() is true, so RippleDrawable
   *  takes its hardware path with RenderThread animators), then the display list is replayed onto the software `replay` canvas the page snapshot is taken from. */
  const NODE = 'Landroid/graphics/RenderNode;', RECORDING = 'Landroid/graphics/RecordingCanvas;', ANIMATION_HOST = 'Landroid/graphics/RenderNode$AnimationHost;', HOST_CLASS = 'Ldev/apkweb/view/ViewAnimationHost;';
  const recordLayer = (runtime, receiver, key, replay, width, height, draw) => {
    const view = runtime.object(receiver), graphics = getVectorGraphics(runtime);
    if (!runtime.classes.has(NODE) || !runtime.skiaHost) { graphics.resetCanvas(replay, width, height); draw(replay); return; }   // no hardware frontend / Skia in this VM: the software Canvas
    if (!view[key]) {
      let host = null; if (runtime.classes.has(HOST_CLASS)) { host = runtime.allocate(HOST_CLASS); dispatch(runtime, HOST_CLASS, '<init>', [VIEW], 'V', host, [receiver], 'direct'); }
      view[key] = runtime.dispatch({ owner: NODE, name: 'create', parameters: ['Ljava/lang/String;', ANIMATION_HOST], result: NODE, signature: `(Ljava/lang/String;${ANIMATION_HOST})${NODE}` }, [`${view.type}#${key}`, host], 'static');
    }
    const node = view[key];
    dispatch(runtime, NODE, 'setPosition', ['I', 'I', 'I', 'I'], 'Z', node, [0, 0, width, height]);
    const canvas = dispatch(runtime, NODE, 'beginRecording', ['I', 'I'], RECORDING, node, [width, height]);
    let recorded = false;
    try { draw(canvas); recorded = true; } finally { try { dispatch(runtime, NODE, 'endRecording', [], 'V', node); } catch (error) { if (recorded) throw error; /* the draw failure is the error to report */ } }
    const handle = runtime.object(node).fields.get(`${NODE}->mNativeRenderNode:J`);
    renderNodeByHandle(runtime, handle).viewLayer = true;   // the View's own node: force dark takes the View's transform for it (src/skia-canvas-host.js)
    graphics.resetCanvas(replay, width, height);
    runtime.skiaHost.recordNative(runtime.object(replay).nativeCanvasHandle, { op: 'renderNode', node: handle });
  };
  const rawFloat = n => { const d = new DataView(new ArrayBuffer(4)); d.setFloat32(0, n, true); return d.getInt32(0, true); };
  /** A force-dark usage scope in a recording (src/skia-canvas-host.js replay): what is drawn between the markers belongs to a background RenderNode. */
  const usageMarker = (runtime, canvas, marker) => { if (!runtime.skiaHost || !runtime.skia?.rasterizeCanvas) return; const object = runtime.object(canvas), handle = object.nativeCanvasHandle ?? object.fields.get('Landroid/graphics/BaseCanvas;->mNativeCanvasWrapper:J'); if (handle !== undefined && handle !== null) runtime.skiaHost.recordNative(handle, marker); };
  /** Positions one View drawable (the background: the whole view; the image: inside the padding with the ImageView scale type / image matrix) and draws it into `canvas`. */
  const placeAndDraw = (runtime, receiver, canvas, drawable, image, width, height) => {
    const view = runtime.object(receiver), padding = view.padding || { left: 0, right: 0, top: 0, bottom: 0 };
    if (!drawable) return;prepareCpuAnimatedVector(runtime,drawable);
    let drawableMatrix = null; let left = image ? padding.left : 0, top = image ? padding.top : 0, right = image ? width - padding.right : width, bottom = image ? height - padding.bottom : height;
    if (image && (view.imageScaleType ?? 3) !== 1) {
      const iw = dispatch(runtime, DRAWABLE, 'getIntrinsicWidth', [], 'I', drawable), ih = dispatch(runtime, DRAWABLE, 'getIntrinsicHeight', [], 'I', drawable), type = view.imageScaleType ?? 3;
      if (type === 0) { const matrix = platform.imageViewApi.imageMatrix(runtime, receiver); drawableMatrix = matrix; left = padding.left; top = padding.top; right = left + (iw > 0 ? iw : width); bottom = top + (ih > 0 ? ih : height); }   // ImageView MATRIX: the drawable keeps its intrinsic size, positioned by the image matrix
      else if (iw > 0 && ih > 0) { const availableWidth = right - left, availableHeight = bottom - top; let scale = [5, 7].includes(type) ? 1 : type === 6 ? Math.max(availableWidth / iw, availableHeight / ih) : Math.min(availableWidth / iw, availableHeight / ih); if (type === 7) scale = Math.min(1, availableWidth / iw, availableHeight / ih); const w = iw * scale, h = ih * scale, align = type === 2 ? 0 : type === 4 ? 1 : .5; left += (availableWidth - w) * align; top += (availableHeight - h) * align; right = left + w; bottom = top + h; }
    }
    dispatch(runtime, DRAWABLE, 'setBounds', ['I', 'I', 'I', 'I'], 'V', drawable, [Math.round(left), Math.round(top), Math.round(right), Math.round(bottom)]);
    // ImageView.onDraw: with android:cropToPadding the image is clipped to the area inside the padding (without it, an image larger than that area draws over the padding)
    const crop = image && platform.imageViewApi.state(runtime, receiver).cropToPadding;
    if (drawableMatrix || crop) dispatch(runtime, CANVAS, 'save', [], 'I', canvas);
    if (crop) dispatch(runtime, CANVAS, 'clipRect', ['I', 'I', 'I', 'I'], 'Z', canvas, [padding.left || 0, padding.top || 0, width - (padding.right || 0), height - (padding.bottom || 0)]);
    if (drawableMatrix) dispatch(runtime, CANVAS, 'concat', ['Landroid/graphics/Matrix;'], 'V', canvas, [drawableMatrix]);
    dispatch(runtime, DRAWABLE, 'draw', [CANVAS], 'V', drawable, [canvas]);
    if (drawableMatrix || crop) dispatch(runtime, CANVAS, 'restore', [], 'V', canvas);
  };
  /** Computes and caches `view.foregroundBounds` via AOSP Gravity.apply so Canvas drawView / render both position foregrounds identically. */
  const ensureForegroundBounds = (runtime, receiver, width, height) => {
    const view = runtime.object(receiver), foreground = view.foregroundDrawable;
    if (!foreground) { view.foregroundBounds = null; return null; }
    prepareCpuAnimatedVector(runtime, foreground);
    const rect = 'Landroid/graphics/Rect;', gravity = 'Landroid/view/Gravity;';
    if (!runtime.classes.has(gravity)) fail('Foreground positioning requires the original AOSP Gravity source profile');
    const padding = view.padding || { left: 0, right: 0, top: 0, bottom: 0 };
    const bounds = view.foregroundRects ??= Array.from({ length: 2 }, () => { const ref = runtime.allocate(rect); dispatch(runtime, rect, '<init>', [], 'V', ref, [], 'direct'); return ref; });
    const inside = view.foregroundInsidePadding !== false;
    dispatch(runtime, rect, 'set', ['I', 'I', 'I', 'I'], 'V', bounds[0], inside ? [0, 0, width, height] : [padding.left || 0, padding.top || 0, width - (padding.right || 0), height - (padding.bottom || 0)]);
    const iw = dispatch(runtime, DRAWABLE, 'getIntrinsicWidth', [], 'I', foreground), ih = dispatch(runtime, DRAWABLE, 'getIntrinsicHeight', [], 'I', foreground);
    runtime.dispatch({ owner: gravity, name: 'apply', parameters: ['I', 'I', 'I', rect, rect, 'I'], result: 'V', signature: `(III${rect}${rect}I)V` }, [view.foregroundGravity ?? 119, iw, ih, bounds[0], bounds[1], view.layoutDirection ?? 0], 'static');
    dispatch(runtime, DRAWABLE, 'setBounds', [rect], 'V', foreground, [bounds[1]]);
    const read = name => runtime.object(bounds[1]).fields.get(`${rect}->${name}:I`) ?? 0;
    view.foregroundBounds = Object.fromEntries(['left', 'top', 'right', 'bottom'].map(name => [name, read(name)]));
    view.foregroundBoundsChanged = false;
    return view.foregroundBounds;
  };
  const render = (runtime, receiver) => {
    const view = runtime.object(receiver); if (view.drawingDrawable) return;
    const padding = view.padding || { left: 0, right: 0, top: 0, bottom: 0 };
    let width = view.laidOut && view.bounds ? view.bounds.right - view.bounds.left : view.layoutWidth > 0 ? view.layoutWidth : null, height = view.laidOut && view.bounds ? view.bounds.bottom - view.bounds.top : view.layoutHeight > 0 ? view.layoutHeight : null;
    if ((!width || !height) && view.imageDrawable) { width ||= dispatch(runtime, DRAWABLE, 'getIntrinsicWidth', [], 'I', view.imageDrawable); height ||= dispatch(runtime, DRAWABLE, 'getIntrinsicHeight', [], 'I', view.imageDrawable); }
    if (!(width > 0 && height > 0)) { view.needsDrawableDraw = true; return; }
    { const problem = bitmapExtentProblem(Math.ceil(width), Math.ceil(height), 4); if (problem) fail(`Drawable View raster: ${problem}`); }   // a View taller than the screen draws its drawable at its size (src/bitmap-extent.js)
    view.drawingDrawable = true;
    try {
      if (!view.drawableCanvas) { view.drawableCanvas = runtime.allocate(CANVAS); dispatch(runtime, CANVAS, '<init>', [], 'V', view.drawableCanvas); }
      const graphics = getVectorGraphics(runtime), replay = view.drawableCanvas;
      recordLayer(runtime, receiver, 'drawableNode', replay, width, height, canvas => {
      // View.drawBackground draws the background into a RenderNode of its own with USAGE_BACKGROUND (View.getDrawableRenderNode): under force dark, a background scope
      const backgroundScope = !!view.backgroundDrawable && forceDark.backgroundTransform(runtime, receiver) !== null;
      if (backgroundScope) usageMarker(runtime, canvas, { op: 'usageBegin', usage: 1 });
      try { placeAndDraw(runtime, receiver, canvas, view.backgroundDrawable, false, width, height); } finally { if (backgroundScope) usageMarker(runtime, canvas, { op: 'usageEnd' }); }
      placeAndDraw(runtime, receiver, canvas, view.imageDrawable, true, width, height);
      // TextView.onDraw compound drawables (CheckedTextView's check indicator, icons beside text): drawn into the same layer, the text raster sits above it
      if (runtime.isSubtype(view.type, TEXT)) for (const { drawable, x, y } of platform.textViewApi.compoundPlacements(runtime, receiver, width, height)) {
        prepareCpuAnimatedVector(runtime, drawable); dispatch(runtime, CANVAS, 'save', [], 'I', canvas); dispatch(runtime, CANVAS, 'translate', ['F', 'F'], 'V', canvas, [rawFloat(x), rawFloat(y)]);
        dispatch(runtime, DRAWABLE, 'draw', [CANVAS], 'V', drawable, [canvas]); dispatch(runtime, CANVAS, 'restore', [], 'V', canvas);
      }
      if (view.switchState) switchHost.draw(runtime, receiver, canvas, width, height);
      });
      // The layer's raster is replayed when it is read (src/deferred-raster.js: a frame superseded before a snapshot is never rasterized; reduced scale while the screen moves).
      if (view.backgroundDrawable || view.imageDrawable || view.switchState || (runtime.isSubtype(view.type, TEXT) && platform.textViewApi.compoundList(runtime, receiver).length)) deferRaster(runtime, view, 'drawableSVG', layerReplay(runtime, receiver, replay, width, height, 'layer'));   // layerRasterOptions: undefined on CPU (the default); { transport: 'gpu-png' } with the GPU renderer (src/gpu-raster.js)
      else view.drawableSVG = null;
      if(view.foregroundDrawable){
        if(!view.foregroundCanvas){view.foregroundCanvas=runtime.allocate(CANVAS);dispatch(runtime,CANVAS,'<init>',[],'V',view.foregroundCanvas);}
        const foreground=view.foregroundDrawable;
        ensureForegroundBounds(runtime,receiver,width,height);
        recordLayer(runtime,receiver,'foregroundNode',view.foregroundCanvas,width,height,canvas=>dispatch(runtime,DRAWABLE,'draw',[CANVAS],'V',foreground,[canvas]));
        const foregroundCanvas=view.foregroundCanvas;deferRaster(runtime,view,'foregroundSVG',layerReplay(runtime,receiver,foregroundCanvas,width,height,'layer'));
      }else{view.foregroundSVG=null;view.foregroundBounds=null;}
      if(view.buttonDrawable){if(!view.buttonCanvas){view.buttonCanvas=runtime.allocate(CANVAS);dispatch(runtime,CANVAS,'<init>',[],'V',view.buttonCanvas);}const bounds=buttonBounds(runtime,receiver,width,height),iw=bounds.right-bounds.left,ih=bounds.bottom-bounds.top;if(iw<=0||ih<=0||iw>4096||ih>4096)fail('CompoundButton indicator needs bounded positive intrinsic dimensions');const raw=n=>{const d=new DataView(new ArrayBuffer(4));d.setFloat32(0,n,true);return d.getInt32(0,true);};recordLayer(runtime,receiver,'buttonNode',view.buttonCanvas,iw,ih,canvas=>{dispatch(runtime,CANVAS,'translate',['F','F'],'V',canvas,[raw(-bounds.left),raw(-bounds.top)]);drawButton(runtime,receiver,canvas,width,height);});deferRaster(runtime,view,'buttonSVG',layerReplay(runtime,receiver,view.buttonCanvas,iw,ih,'png'));view.compoundPadding=compoundPadding(runtime,receiver);}else{view.buttonSVG=null;view.buttonBounds=null;view.compoundPadding=null;}
      if (runtime.isSubtype(view.type, TEXT) && !view.buttonDrawable && !view.switchState) view.compoundPadding = platform.textViewApi.compoundPadding(runtime, receiver);   // the text raster starts inside the drawables' space
      view.needsDrawableDraw = false;
      runtime.record('DRAWABLE View.draw -> original Drawable DEX -> web Canvas commands');
    } finally { view.drawingDrawable = false; }
  };
  // View.setBackgroundDrawable: a Drawable that reports padding replaces the View padding (explicit padding attributes are re-applied by the constructor path).
  const adoptBackgroundPadding = (runtime, receiver, drawable) => {
    const view = runtime.object(receiver), rect = runtime.allocate('Landroid/graphics/Rect;'); dispatch(runtime, 'Landroid/graphics/Rect;', '<init>', [], 'V', rect, [], 'direct');
    if (!dispatch(runtime, DRAWABLE, 'getPadding', ['Landroid/graphics/Rect;'], 'Z', drawable, [rect])) return;
    const read = name => runtime.object(rect).fields.get(`Landroid/graphics/Rect;->${name}:I`) ?? 0, next = { left: read('left'), top: read('top'), right: read('right'), bottom: read('bottom') };
    const previous = view.padding || {}; if (['left', 'top', 'right', 'bottom'].every(edge => (previous[edge] || 0) === next[edge])) return;
    view.padding = next; platform.syncViewFields?.(runtime, receiver); dispatch(runtime, VIEW, 'requestLayout', [], 'V', receiver);
  };
  // The framework class's own default style attribute (Switch(Context,AttributeSet) passes R.attr.switchStyle, not buttonStyle, even though the host models CompoundButton under Button).
  const defaultStyleName = (runtime, type) => {
    const is = name => runtime.isSubtype(type, `Landroid/widget/${name};`);
    return is('Switch') ? 'attr/switchStyle' : is('CheckBox') ? 'attr/checkboxStyle' : is('RadioButton') ? 'attr/radioButtonStyle' : is('ToggleButton') ? 'attr/buttonStyleToggle' : is('EditText') ? 'attr/editTextStyle' : is('CompoundButton') ? 'attr/compoundButtonStyle' : is('Button') ? 'attr/buttonStyle' : 'attr/textViewStyle';
  };
  /** View/TextView constructor semantics for style-provided android:background and android:padding* (theme -> defStyleAttr -> style). */
  const applyThemeDefaults = (runtime, receiver, attrsRef = null) => {
    const view = runtime.object(receiver), table = platform.resources?.frameworkTable;
    // Style backgrounds are drawn/measured by the VM only when a Skia backend and TypedArray source are present; otherwise the page lays the View out (legacy flow mode).
    if (!table || !platform.resources.frameworkXml || !view.context || !runtime.skia || !runtime.classes.has('Landroid/content/res/TypedArray;')) return;
    const text = runtime.isSubtype(view.type, TEXT);
    const defStyle = view.defStyleAttr || (text ? table.findId(defaultStyleName(runtime, view.type)) : 0);
    if (!defStyle) return;
    if (view.viewAttributesHandled) { switchHost.attributes(runtime, receiver, attrsRef, defStyle); return; }   // the View constructor pass (view-xml-attributes.js) has read R.styleable.View, the default style included
    const names = ['background', 'padding', 'paddingLeft', 'paddingTop', 'paddingRight', 'paddingBottom', 'elevation', 'translationZ', 'stateListAnimator'], ids = runtime.newArray('[I', names.length); runtime.object(ids).elements = names.map(name => table.findId('attr/' + name));
    const theme = platform.styleBackend.theme(runtime, view.context), array = platform.styleBackend.obtain(runtime, theme, null, ids, defStyle), TA = 'Landroid/content/res/TypedArray;';
    try {
      const has = index => dispatch(runtime, TA, 'hasValue', ['I'], 'Z', array, [index]);
      if (has(0)) { const drawable = dispatch(runtime, TA, 'getDrawable', ['I'], DRAWABLE, array, [0]); if (drawable) setDrawable(runtime, receiver, 'backgroundDrawable', drawable); }
      const dimension = index => dispatch(runtime, TA, 'getDimensionPixelSize', ['I', 'I'], 'I', array, [index, -1]);
      const padding = { ...(view.padding || { left: 0, top: 0, right: 0, bottom: 0 }) };
      if (has(1)) { const all = dimension(1); if (all >= 0) for (const edge of ['left', 'top', 'right', 'bottom']) padding[edge] = all; }
      ['left', 'top', 'right', 'bottom'].forEach((edge, i) => { if (has(2 + i)) { const value = dimension(2 + i); if (value >= 0) padding[edge] = value; } });
      view.padding = padding;
      // View constructor: elevation / translationZ / stateListAnimator attributes (Widget.Material.Button sets button_state_list_anim_material).
      const bitsOf = value => { const d = new DataView(new ArrayBuffer(4)); d.setFloat32(0, value, true); return d.getInt32(0, true); }, floatOf = raw => { const d = new DataView(new ArrayBuffer(4)); d.setInt32(0, raw, true); return d.getFloat32(0, true); };
      if (has(6)) { const value = floatOf(dispatch(runtime, TA, 'getDimension', ['I', 'F'], 'F', array, [6, bitsOf(0)])); if (value !== 0) dispatch(runtime, VIEW, 'setElevation', ['F'], 'V', receiver, [bitsOf(value)]); }
      if (has(7)) { const value = floatOf(dispatch(runtime, TA, 'getDimension', ['I', 'F'], 'F', array, [7, bitsOf(0)])); if (value !== 0) dispatch(runtime, VIEW, 'setTranslationZ', ['F'], 'V', receiver, [bitsOf(value)]); }
      if (has(8)) { const id = dispatch(runtime, TA, 'getResourceId', ['I', 'I'], 'I', array, [8, 0]); if (id) { const owner = 'Landroid/animation/AnimatorInflater;', animator = runtime.dispatch({ owner, name: 'loadStateListAnimator', signature: '(Landroid/content/Context;I)Landroid/animation/StateListAnimator;', parameters: ['Landroid/content/Context;', 'I'], result: 'Landroid/animation/StateListAnimator;' }, [view.context, id], 'static'); dispatch(runtime, VIEW, 'setStateListAnimator', ['Landroid/animation/StateListAnimator;'], 'V', receiver, [animator]); } }
    } finally { dispatch(runtime, TA, 'recycle', [], 'V', array); }
    switchHost.attributes(runtime, receiver, attrsRef, defStyle);
  };
  /** TextView constructor: textSize from the android:style, the default style or its textAppearance (theme -> defStyleAttr -> style -> textAppearance); explicit android:textSize applies afterwards. */
  const applyStyledTextSize = (runtime, receiver, attrsRef = null) => {
    const view = runtime.object(receiver), table = platform.resources?.frameworkTable;
    if (!table || !view.context || !runtime.classes.has('Landroid/content/res/TypedArray;') || !runtime.isSubtype(view.type, TEXT)) return;
    const defStyle = view.defStyleAttr || table.findId(defaultStyleName(runtime, view.type)), TA = 'Landroid/content/res/TypedArray;', node = attrsRef ? runtime.object(attrsRef).node : null;
    let attrs = null; const kept = node?.attributes.filter(a => (a.name === 'style' && !a.namespace) || (a.name === 'textAppearance' && a.namespace === 'http://schemas.android.com/apk/res/android')) ?? []; if (kept.length) { attrs = runtime.makeObject('Lapkweb/bridge/AttributeSet;'); runtime.object(attrs).node = { ...node, attributes: kept }; }   // only style and textAppearance: the other explicit attributes are applied by the XML pass
    const ids = runtime.newArray('[I', 2); runtime.object(ids).elements = [table.findId('attr/textSize'), table.findId('attr/textAppearance')];
    const theme = platform.styleBackend.theme(runtime, view.context), array = platform.styleBackend.obtain(runtime, theme, attrs, ids, defStyle), floatOf = raw => { const d = new DataView(new ArrayBuffer(4)); d.setInt32(0, raw, true); return d.getFloat32(0, true); };
    let appearance = 0;
    try {
      if (dispatch(runtime, TA, 'hasValue', ['I'], 'Z', array, [0])) { view.textSize = Math.fround(floatOf(dispatch(runtime, TA, 'getDimension', ['I', 'F'], 'F', array, [0, 0]))); return; }
      appearance = dispatch(runtime, TA, 'getResourceId', ['I', 'I'], 'I', array, [1, 0]);
    } finally { dispatch(runtime, TA, 'recycle', [], 'V', array); }
    if (!appearance) return;
    const sizeIds = runtime.newArray('[I', 1); runtime.object(sizeIds).elements = [table.findId('attr/textSize')];
    const fromAppearance = platform.styleBackend.obtain(runtime, theme, null, sizeIds, 0, 0, appearance);
    try { if (dispatch(runtime, TA, 'hasValue', ['I'], 'Z', fromAppearance, [0])) view.textSize = Math.fround(floatOf(dispatch(runtime, TA, 'getDimension', ['I', 'F'], 'F', fromAppearance, [0, 0]))); }
    finally { dispatch(runtime, TA, 'recycle', [], 'V', fromAppearance); }
  };
  /**
   * TextView constructor: the text attributes a style gives that nothing reads later (android:textAllCaps and the font: fontFamily, typeface, textStyle, textFontWeight).
   * As TextView does, the TextAppearance named by the android:style / android:textAppearance / default style is read first (readTextAppearance), then the style's own
   * attributes override it, and the result is applied once (applyTextAppearance); the view's explicit XML attributes are applied by the XML pass afterwards.
   */
  const applyStyledTextAppearance = (runtime, receiver, attrsRef = null) => {
    const view = runtime.object(receiver), table = platform.resources?.frameworkTable;
    // Like applyThemeDefaults: only where the VM measures and draws the text itself (a Skia backend and the framework's styles); otherwise the page lays the View out (legacy flow mode).
    if (!table || !platform.resources.frameworkXml || !view.context || !runtime.skia || !runtime.classes.has('Landroid/content/res/TypedArray;') || !runtime.isSubtype(view.type, TEXT)) return;
    const names = ['textAppearance', 'textAllCaps', 'fontFamily', 'typeface', 'textStyle', 'textFontWeight'], found = names.map(name => table.findId('attr/' + name)); if (found.some(id => !id)) return;
    const defStyle = view.defStyleAttr || table.findId(defaultStyleName(runtime, view.type)), TA = 'Landroid/content/res/TypedArray;', node = attrsRef ? runtime.object(attrsRef).node : null;
    let attrs = null; const kept = node?.attributes.filter(a => (a.name === 'style' && !a.namespace) || (a.name === 'textAppearance' && a.namespace === 'http://schemas.android.com/apk/res/android')) ?? []; if (kept.length) { attrs = runtime.makeObject('Lapkweb/bridge/AttributeSet;'); runtime.object(attrs).node = { ...node, attributes: kept }; }
    const ids = () => { const array = runtime.newArray('[I', found.length); runtime.object(array).elements = [...found]; return array; }, theme = platform.styleBackend.theme(runtime, view.context);
    const merged = {};
    const read = array => {
      const has = index => dispatch(runtime, TA, 'hasValue', ['I'], 'Z', array, [index]);
      if (has(1)) merged.allCaps = !!dispatch(runtime, TA, 'getBoolean', ['I', 'Z'], 'Z', array, [1, 0]);
      if (has(2)) {   // TextView.readTextAppearance: a font resource (TypedArray.getFont) wins; any other value is a family name
        let typeface = null;
        try { typeface = dispatch(runtime, TA, 'getFont', ['I'], 'Landroid/graphics/Typeface;', array, [2]) ?? null; }
        catch (error) { if (!(error?.name === 'JavaException' && ['Landroid/content/res/Resources$NotFoundException;', 'Ljava/lang/UnsupportedOperationException;'].some(type => runtime.isSubtype(runtime.typeOf(error.value), type)))) throw error; }
        const family = typeface ? null : dispatch(runtime, TA, 'getString', ['I'], 'Ljava/lang/String;', array, [2]) ?? null;
        merged.typeface = typeface; merged.familyName = family === null ? null : typeof family === 'string' ? family : runtime.stringCharacters(family);
      }
      if (has(3)) merged.typefaceIndex = dispatch(runtime, TA, 'getInt', ['I', 'I'], 'I', array, [3, -1]);
      if (has(4)) merged.style = dispatch(runtime, TA, 'getInt', ['I', 'I'], 'I', array, [4, 0]);
      if (has(5)) merged.weight = dispatch(runtime, TA, 'getInt', ['I', 'I'], 'I', array, [5, -1]);
    };
    const own = platform.styleBackend.obtain(runtime, theme, attrs, ids(), defStyle);
    try {
      const appearance = dispatch(runtime, TA, 'getResourceId', ['I', 'I'], 'I', own, [0, 0]);
      if (appearance) { const base = platform.styleBackend.obtain(runtime, theme, null, ids(), 0, 0, appearance); try { read(base); } finally { dispatch(runtime, TA, 'recycle', [], 'V', base); } }
      read(own);
    } finally { dispatch(runtime, TA, 'recycle', [], 'V', own); }
    if (merged.allCaps && runtime.classes.has('Landroid/text/method/AllCapsTransformationMethod;')) dispatch(runtime, TEXT, 'setAllCaps', ['Z'], 'V', receiver, [1]);
    const font = { typeface: merged.typeface ?? null, familyName: merged.familyName ?? null, typefaceIndex: merged.typefaceIndex ?? -1, style: merged.style ?? 0, weight: merged.weight ?? -1 };
    if (font.typeface !== null || font.familyName !== null || font.typefaceIndex !== -1 || font.style !== 0 || font.weight >= 0) { view.styledFont = font; platform.typefaceBuilder.applyTextViewFont(runtime, receiver, font); }
  };
  /** The ColorDrawable of a View whose background is a plain colour (see getBackground), made on first use and bound to the View as its callback. */
  const colorBackground = (runtime, receiver) => {
    const view = runtime.object(receiver), value = view.background;
    const color = typeof value === 'string' && /^#[0-9a-f]{8}$/i.test(value) ? Number.parseInt(value.slice(1), 16) | 0 : typeof value === 'number' ? value | 0 : null;
    if (color === null) return null;
    if (!view.backgroundColorDrawable) {
      const owner = 'Landroid/graphics/drawable/ColorDrawable;', drawable = runtime.allocate(owner); dispatch(runtime, owner, '<init>', ['I'], 'V', drawable, [color], 'direct');
      view.backgroundColorDrawable = drawable; dispatch(runtime, DRAWABLE, 'setCallback', ['Landroid/graphics/drawable/Drawable$Callback;'], 'V', drawable, [receiver]);
    }
    return view.backgroundColorDrawable;
  };
  const isUnifiedXmlView = (runtime, receiver) => {
    if (runtime.xmlCanvas === false || !runtime.skiaHost || !runtime.classes.has(NODE)) return false;
    const view = runtime.object(receiver);
    if (!view?.attached) return false;
    const root = platform.dialogWindowHost?.recordFor?.(runtime, receiver)?.root || runtime.root;
    if (!root) return false;
    return !!runtime.object(root)?.xmlUnifiedCanvas;
  };
  const refreshViewDrawable = (runtime, receiver) => {
    if (isUnifiedXmlView(runtime, receiver)) {
      const view = runtime.object(receiver);
      if (runtime.isSubtype(view.type, TEXT)) view.compoundPadding = compoundPadding(runtime, receiver);
    } else render(runtime, receiver);
    platform.requestDraw(runtime, receiver);
  };
  const setDrawable = (runtime, receiver, field, drawable) => {
    const view = runtime.object(receiver), previous = view[field];if(drawable)prepareCpuAnimatedVector(runtime,drawable);
    if (previous && !same(previous, drawable)) dispatch(runtime, DRAWABLE, 'setCallback', ['Landroid/graphics/drawable/Drawable$Callback;'], 'V', previous, [null]);
    view[field] = drawable;
    if (field === 'backgroundDrawable') { view.background = null; if (view.backgroundColorDrawable && !same(view.backgroundColorDrawable, drawable)) { dispatch(runtime, DRAWABLE, 'setCallback', ['Landroid/graphics/drawable/Drawable$Callback;'], 'V', view.backgroundColorDrawable, [null]); } view.backgroundColorDrawable = null; }   // View.setBackgroundDrawable replaces whatever the background was, a plain colour included
    if (field === 'backgroundDrawable' && drawable) {
      // View.setBackgroundDrawable: layout direction, current drawable state, then padding adoption.
      dispatch(runtime, DRAWABLE, 'setLayoutDirection', ['I'], 'Z', drawable, [view.layoutDirection ?? 0]);
      if (dispatch(runtime, DRAWABLE, 'isStateful', [], 'Z', drawable)) dispatch(runtime, DRAWABLE, 'setState', ['[I'], 'Z', drawable, [dispatch(runtime, VIEW, 'getDrawableState', [], '[I', receiver)]);
      adoptBackgroundPadding(runtime, receiver, drawable);
      platform.viewApi?.applyTint(runtime, receiver, 'background');   // View.applyBackgroundTint
    }
    if (drawable) { if(field==='foregroundDrawable'){dispatch(runtime,DRAWABLE,'setLayoutDirection',['I'],'Z',drawable,[view.layoutDirection??0]);if(dispatch(runtime,DRAWABLE,'isStateful',[],'Z',drawable))dispatch(runtime,DRAWABLE,'setState',['[I'],'Z',drawable,[dispatch(runtime,VIEW,'getDrawableState',[],'[I',receiver)]);if(view.attached)dispatch(runtime,DRAWABLE,'setVisible',['Z','Z'],'Z',drawable,[view.visibility===4||view.visibility===8?0:1,0]);} dispatch(runtime, DRAWABLE, 'setCallback', ['Landroid/graphics/drawable/Drawable$Callback;'], 'V', drawable, [receiver]); if (field === 'imageDrawable' && view.imageAlpha !== undefined) dispatch(runtime, DRAWABLE, 'setAlpha', ['I'], 'V', drawable, [view.imageAlpha]); }
    if(drawable&&field==='imageDrawable')platform.imageViewApi?.drawableChanged(runtime,receiver);   // ImageView.applyColorMod / applyImageTint on the new drawable
    if(drawable&&field==='foregroundDrawable')platform.viewApi?.applyTint(runtime,receiver,'foreground');   // View.applyForegroundTint
    refreshViewDrawable(runtime, receiver);
    if(field==='foregroundDrawable'){dispatch(runtime,VIEW,'requestLayout',[],'V',receiver);}
  };
  return {
    /** ImageView.onDraw into an app-provided Canvas (View.draw(canvas) of a custom parent): the image drawable placed by the scale type. */
    drawImage(runtime, receiver, canvas, width, height) { placeAndDraw(runtime, receiver, canvas, runtime.object(receiver).imageDrawable, true, width, height); },
    compoundPadding,drawButton,ensureForegroundBounds,applyThemeDefaults,applyStyledTextSize,applyStyledTextAppearance,defaultStyleName,switchHost,switchWidget:(runtime,receiver)=>switchHost.get(runtime,receiver),measureSwitch:(runtime,receiver)=>switchHost.measure(runtime,receiver),checkedChanged:(runtime,receiver,checked)=>switchHost.checkedChanged(runtime,receiver,checked),
    setForegroundFromXML(runtime,receiver,attribute,context){
      const theme=platform.styleBackend.theme(runtime,context),reference=attribute.kind==='attribute'?platform.styleBackend.resolved(attribute,runtime.object(theme).themeValues,false):attribute;
      let drawable=null;
      if(reference.kind==='reference'){if(reference.reference!==0)drawable=platform.styleBackend.loadDrawable(runtime,reference.reference,theme);}
      else if(reference.kind==='color'){const owner='Landroid/graphics/drawable/ColorDrawable;';drawable=runtime.allocate(owner);dispatch(runtime,owner,'<init>',['I'],'V',drawable,[reference.rawData|0],'direct');}
      else if(reference.kind!=='null')fail('XML foreground requires a real color or Drawable resource');
      return setDrawable(runtime,receiver,'foregroundDrawable',drawable);
    },
    createNinePatchDrawable: (runtime, bytes, scale) => ninePatch.create(runtime, bytes, scale),
    supports: key => keys.has(key) || ninePatch.supports(key) || switchHost.supports(key), canAllocate: type => type === IMAGE || ninePatch.canAllocate(type),
    parent: type => type === IMAGE ? VIEW : ninePatch.parent(type),
    interfaces: type => type === VIEW || type === IMAGE ? ['Landroid/graphics/drawable/Drawable$Callback;'] : [],
    viewKind(runtime, object) { return runtime.isSubtype(object.type, IMAGE) ? 'image' : null; },
    drawTree(runtime, root, seen = new Set(), unified = undefined) {
      if (!root) return;
      if (seen.size === 0) {
        forceDark.beginFrame(runtime, root);
        unified = runtime.xmlCanvas !== false && !!runtime.skiaHost && runtime.classes.has(NODE) && !!runtime.object(root).laidOut && runtime.isSubtype(runtime.object(root).type, 'Landroid/view/ViewGroup;') && !platform.composeCanvasHost?.hasComposeInSubtree?.(runtime, root);
      }
      if (!unified) forceDark.checkText(runtime, root);
      const view = runtime.object(root);
      if (seen.has(view.id) || seen.size >= 4096) fail('Cyclic/excessive drawable frame');
      seen.add(view.id);
      if (view.visibility === 8 || view.visibility === 4) return;
      if (!unified && (view.imageDrawable || view.backgroundDrawable || view.foregroundDrawable || view.buttonDrawable || view.switchState)) render(runtime, root);
      if (!unified && view.vg?.controller && (view.vg.runAnimation || !view.vg.animationDone)) platform.viewGroupApi.frameLayoutAnimation(runtime, root); /* android:layoutAnimation: in unified mode dispatchDraw runs beforeDispatchDraw / afterDispatchDraw directly */
      for (const child of view.children || []) this.drawTree(runtime, child, seen, unified);
    },
    /** ImageView.onVisibilityAggregated: the image drawable is visible while its View is attached and VISIBLE (an Animatable drawable stops counting time, see AnimatedImageDrawable.setVisible).
     *  The lab does not aggregate the visibility of the ancestors: the View's own visibility and its attachment decide. */
    imageVisibility(runtime, receiver, attached = !!runtime.object(receiver).attached) {
      const view = runtime.object(receiver), drawable = view.imageDrawable; if (!drawable) return;
      const visible = attached && (view.visibility ?? 0) === 0;
      if (!!dispatch(runtime, DRAWABLE, 'isVisible', [], 'Z', drawable) !== visible) dispatch(runtime, DRAWABLE, 'setVisible', ['Z', 'Z'], 'Z', drawable, [visible ? 1 : 0, 0]);
    },
    afterAttach(runtime, receiver, attached) {
      if (attached !== undefined && runtime.object(receiver).attached !== undefined) this.imageVisibility(runtime, receiver, !!attached); const view = runtime.object(receiver);
      if (runtime.isSubtype(view.type, IMAGE) || view.backgroundDrawable || view.foregroundDrawable || view.buttonDrawable || view.stateListAnimator || view.switchState || (runtime.isSubtype(view.type, TEXT) && platform.textViewApi.compoundList(runtime, receiver).length)) {
        // View.onAttachedToWindow calls jumpDrawablesToCurrentState() (android-13.0.0_r1): a drawable is shown in the state the View is attached in, without the transition
        // its state change started before (a CheckBox inflated checked shows its check, an AnimatedStateListDrawable ends its transition); subclasses add their own drawables.
        // Then View.dispatchAttachedToWindow refreshes a drawable state still dirty: what that changes (a StateListAnimator given its first state) animates as on Android.
        if (attached) runtime.dispatch({ owner: view.type, name: 'jumpDrawablesToCurrentState', signature: '()V', parameters: [], result: 'V' }, [receiver], 'virtual');
        this.invoke(runtime, { owner: VIEW, name: 'refreshDrawableState' }, [receiver]);
      }
    },
    afterLayout(runtime, receiver) { const view = runtime.object(receiver); if (view.imageDrawable || view.backgroundDrawable || view.foregroundDrawable || view.buttonDrawable || view.switchState || (runtime.isSubtype(view.type, TEXT) && platform.textViewApi.compoundList(runtime, receiver).length)) { if (isUnifiedXmlView(runtime, receiver)) { if (runtime.isSubtype(view.type, TEXT)) view.compoundPadding = compoundPadding(runtime, receiver); } else render(runtime, receiver); } },
    invoke(runtime, method, args) {
      const name = method.name;
      if (ninePatch.handles(method.owner)) return ninePatch.invoke(runtime, method, args);
      if (method.owner === 'Landroid/widget/Switch;' && switchHost.supports(`${method.owner}->${method.name}${method.signature}`)) return switchHost.invoke(runtime, method, args);
      if (name === 'mergeDrawableStates') { const base = runtime.array(args[0]).elements, extra = runtime.array(args[1]).elements; let count = base.length; while (count > 0 && base[count - 1] === 0) count--; if (count + extra.length > base.length) runtime.throwJava('Ljava/lang/ArrayIndexOutOfBoundsException;', 'Drawable state merge exceeds allocated extra space'); for (let i = 0; i < extra.length; i++) base[count + i] = extra[i]; return args[0]; }
      const view = runtime.object(args[0]);
      if(name==='getCompoundPaddingLeft'||name==='getCompoundPaddingRight'){const pad=method.owner===COMPOUND?compoundPadding(runtime,args[0]):null;return (pad??view.padding??{})[name.endsWith('Left')?'left':'right']??0;}
      if(name==='getButtonDrawable')return view.buttonDrawable??null;
      if(name==='setButtonDrawable'){
        const value=method.parameters?.[0]==='I'?(args[1]?platform.styleBackend.loadDrawable(runtime,args[1],platform.styleBackend.theme(runtime,view.context)):null):args[1]||null;
        view.buttonDrawableSet=true;   // the button is now what the app (or android:button) said, null included: the theme's default indicator no longer applies
        if(same(view.buttonDrawable,value)||!view.buttonDrawable&&!value)return;if(view.buttonDrawable)dispatch(runtime,DRAWABLE,'setCallback',['Landroid/graphics/drawable/Drawable$Callback;'],'V',view.buttonDrawable,[null]);view.buttonDrawable=value;
        if(value){prepareCpuAnimatedVector(runtime,value);dispatch(runtime,DRAWABLE,'setCallback',['Landroid/graphics/drawable/Drawable$Callback;'],'V',value,[args[0]]);dispatch(runtime,DRAWABLE,'setLayoutDirection',['I'],'Z',value,[view.layoutDirection??0]);if(dispatch(runtime,DRAWABLE,'isStateful',[],'Z',value))dispatch(runtime,DRAWABLE,'setState',['[I'],'Z',value,[dispatch(runtime,VIEW,'getDrawableState',[],'[I',args[0])]);dispatch(runtime,DRAWABLE,'setVisible',['Z','Z'],'Z',value,[view.visibility===4||view.visibility===8?0:1,0]);dispatch(runtime,VIEW,'setMinimumHeight',['I'],'V',args[0],[dispatch(runtime,DRAWABLE,'getIntrinsicHeight',[],'I',value)]);applyButtonTint(runtime,args[0]);}refreshViewDrawable(runtime,args[0]);return;
      }
      if(name==='getButtonTintList')return view.buttonTintList??null;
      if(name==='getButtonTintBlendMode')return view.buttonTintBlendMode??null;
      if(name==='getButtonTintMode')return runtime.dispatch({owner:BLEND,name:'blendModeToPorterDuffMode',parameters:[BLEND],result:MODE,signature:`(${BLEND})${MODE}`},[view.buttonTintBlendMode??null],'static');
      if(name==='setButtonTintList'){view.hasButtonTint=true;view.buttonTintList=args[1]||null;applyButtonTint(runtime,args[0]);refreshViewDrawable(runtime,args[0]);return;}
      if(name==='setButtonTintMode'||name==='setButtonTintBlendMode'){view.hasButtonBlendMode=true;view.buttonTintBlendMode=name==='setButtonTintMode'?(args[1]?runtime.dispatch({owner:BLEND,name:'fromValue',parameters:['I'],result:BLEND,signature:`(I)${BLEND}`},[runtime.object(args[1]).fields.get(`${MODE}->nativeInt:I`)],'static'):null):args[1]||null;applyButtonTint(runtime,args[0]);refreshViewDrawable(runtime,args[0]);return;}
      if (name === 'setImageState') { if (args[1] && runtime.array(args[1]).elements.length > 1024) fail('Image state exceeds 1024 attributes'); view.imageState = args[1]; view.mergeImageState = !!args[2]; if (view.imageDrawable) dispatch(runtime, VIEW, 'refreshDrawableState', [], 'V', args[0]); return; }
      if (name === 'getDrawableState') { if (!view.drawableStateRef || view.drawableStateDirty) { view.drawableStateRef = dispatch(runtime, runtime.isSubtype(view.type, IMAGE) ? IMAGE : VIEW, 'onCreateDrawableState', ['I'], '[I', args[0], [0]); view.drawableStateDirty = false; } return view.drawableStateRef; }
      if (name === 'onCreateDrawableState') {
        if (!Number.isInteger(args[1]) || args[1] < 0 || args[1] > 1024) fail('Invalid drawable state extra space');
        if (view.duplicateParentState && view.parent && runtime.isSubtype(runtime.object(view.parent).type, VIEW)) return dispatch(runtime, VIEW, 'onCreateDrawableState', ['I'], '[I', view.parent, [args[1]]);   // View.onCreateDrawableState: DUPLICATE_PARENT_STATE takes the parent's state
        if (method.owner === IMAGE && view.imageState && !view.mergeImageState) return view.imageState;
        const extra = method.owner === IMAGE && view.imageState ? runtime.array(view.imageState).elements : [];
        const states = []; if (view.windowFocused !== false && view.attached) states.push(16842909); if (view.enabled !== false) states.push(16842910); if (view.focused) states.push(16842908); if (view.selected) states.push(16842913); if (view.activated) states.push(16843518); if (view.pressed) states.push(16842919); if (view.checked) states.push(16842912);
        const result = runtime.newArray('[I', states.length + args[1] + extra.length); runtime.object(result).cells.set(states);
        if (extra.length) return this.invoke(runtime, { owner: VIEW, name: 'mergeDrawableStates' }, [result, view.imageState]); return result;
      }
      if (name === 'refreshDrawableState') { view.drawableStateDirty = true; dispatch(runtime, runtime.isSubtype(view.type, IMAGE) ? IMAGE : VIEW, 'drawableStateChanged', [], 'V', args[0]); for (const child of view.children ?? []) if (runtime.object(child).duplicateParentState) dispatch(runtime, VIEW, 'refreshDrawableState', [], 'V', child);   /* ViewGroup.drawableStateChanged: children that duplicate the parent's state are refreshed with it */ const parent = view.parent; if (parent && runtime.isSubtype(runtime.object(parent).type, 'Landroid/view/ViewGroup;')) dispatch(runtime, 'Landroid/view/ViewGroup;', 'childDrawableStateChanged', [VIEW], 'V', parent, [args[0]]); return; }   // View.refreshDrawableState tells the parent
      if (name === 'drawableStateChanged') {
        for (const drawable of [view.backgroundDrawable, view.foregroundDrawable, view.buttonDrawable, ...(method.owner === IMAGE ? [view.imageDrawable] : []), ...(runtime.isSubtype(view.type, TEXT) ? platform.textViewApi.compoundList(runtime, args[0]) : [])]) if (drawable && dispatch(runtime, DRAWABLE, 'isStateful', [], 'Z', drawable)) { prepareCpuAnimatedVector(runtime,drawable);const state = dispatch(runtime, VIEW, 'getDrawableState', [], '[I', args[0]); dispatch(runtime, DRAWABLE, 'setState', ['[I'], 'Z', drawable, [state]); }
        switchHost.stateChanged(runtime, args[0]);
        if (view.stateListAnimator) dispatch(runtime, 'Landroid/animation/StateListAnimator;', 'setState', ['[I'], 'V', view.stateListAnimator, [dispatch(runtime, VIEW, 'getDrawableState', [], '[I', args[0])]);
        return;
      }
      // ImageView(Context, AttributeSet, defStyleAttr, defStyleRes): View's constructor with the same arguments reads the tag, its style="" and the default style for every class
      // (the constructor passes for R.styleable.View, AndroidPlatform.styleAttributes for src, scaleType and the other ImageView attributes).
      if (name === '<init>') { dispatch(runtime, VIEW, '<init>', method.parameters, 'V', args[0], args.slice(1), 'direct'); return; }
      if (name === 'scheduleDrawable' || name === 'unscheduleDrawable') {
        // View.scheduleDrawable: run the Drawable's Runnable at its uptime on the VM task queue; unschedule cancels it (animated state-list transitions, AnimationDrawable).
        const pending = view.scheduledDrawables ??= new Map();
        if (name === 'unscheduleDrawable') { for (const [key, token] of [...pending]) if (args[2] === undefined ? key.who === args[1].ref : key.who === args[1].ref && key.what === args[2]?.ref) { token.cancelled = true; pending.delete(key); } return; }
        if (!args[2] || !args[1]) return; const now = runtime.dispatch({ owner: 'Landroid/os/SystemClock;', name: 'uptimeMillis', signature: '()J', parameters: [], result: 'J' }, [], 'static'), delay = Math.max(0, Number(BigInt(args[3]) - BigInt(now)));
        const key = { who: args[1].ref, what: args[2].ref }, token = { cancelled: false }; for (const [other, value] of [...pending]) if (other.who === key.who && other.what === key.what) { value.cancelled = true; pending.delete(other); }
        pending.set(key, token); platform.queueTask(() => { if (token.cancelled) return; pending.delete(key); dispatch(runtime, 'Ljava/lang/Runnable;', 'run', [], 'V', args[2]); }, delay, [args[1], args[2]]); return;
      }
      if (name === 'setPressed') { const pressed = !!args[1]; if (!!view.pressed === pressed) return; view.pressed = pressed; dispatch(runtime, VIEW, 'refreshDrawableState', [], 'V', args[0]); platform.requestDraw(runtime, args[0]); return; }
      if (name === 'isPressed') return view.pressed ? 1 : 0;
      if (name === 'getStateListAnimator') return view.stateListAnimator ?? null;
      if (name === 'setStateListAnimator') {
        // View.setStateListAnimator: retarget, then evaluate the current drawable state when attached.
        const SLA = 'Landroid/animation/StateListAnimator;', next = args[1] || null; if (same(view.stateListAnimator, next) || !view.stateListAnimator && !next) return;
        if (view.stateListAnimator) dispatch(runtime, SLA, 'setTarget', ['Landroid/view/View;'], 'V', view.stateListAnimator, [null]);
        view.stateListAnimator = next;
        if (next) { dispatch(runtime, SLA, 'setTarget', ['Landroid/view/View;'], 'V', next, [args[0]]); if (view.attached) dispatch(runtime, SLA, 'setState', ['[I'], 'V', next, [dispatch(runtime, VIEW, 'getDrawableState', [], '[I', args[0])]); }
        return;
      }
      // View.jumpDrawablesToCurrentState, with what ImageView (its image) and TextView (its compound drawables) add in their overrides: the drawables these hosts hold, not the fields
      if (name === 'jumpDrawablesToCurrentState') { for (const drawable of [view.backgroundDrawable, view.foregroundDrawable, view.buttonDrawable, ...(runtime.isSubtype(view.type, IMAGE) ? [view.imageDrawable] : []), ...(runtime.isSubtype(view.type, TEXT) ? platform.textViewApi.compoundList(runtime, args[0]) : [])]) if (drawable) dispatch(runtime, DRAWABLE, 'jumpToCurrentState', [], 'V', drawable); if (view.stateListAnimator) dispatch(runtime, 'Landroid/animation/StateListAnimator;', 'jumpToCurrentState', [], 'V', view.stateListAnimator); switchHost.jump(runtime, args[0]); return; }
      if (name === 'postInvalidateOnAnimation') return platform.requestDraw(runtime, args[0], 1000 / 60);   // the next frame of the display (Choreographer's animation callback), not this one
      if (name === 'invalidate' || name === 'postInvalidate') return platform.requestDraw(runtime, args[0]);   // a draw request is coalesced with the next frame
      if (name === 'setForeground') return setDrawable(runtime,args[0],'foregroundDrawable',args[1]);
      if (name === 'getForeground') return view.foregroundDrawable || null;
      if (name === 'getDrawable') return view.imageDrawable || null;
      // A plain colour background (android:background="#...", View.setBackgroundColor) is kept as a colour and drawn without a Drawable. View.getBackground() answers the
      // ColorDrawable Android has there; it becomes the drawn background as soon as the app changes it (its invalidateSelf reaches invalidateDrawable below).
      if (name === 'getBackground') return view.backgroundDrawable || colorBackground(runtime, args[0]);
      if (name === 'setContentDescription') { view.contentDescription = args[1]; return; }
      if (name === 'getContentDescription') return view.contentDescription || null;
      if (name === 'setImageAlpha' || name === 'setAlpha') { view.imageAlpha = args[1] & 255; if (view.imageDrawable) dispatch(runtime, DRAWABLE, 'setAlpha', ['I'], 'V', view.imageDrawable, [view.imageAlpha]); refreshViewDrawable(runtime, args[0]); return; }
      if (name === 'setImageResource' || name === 'setBackgroundResource') { const drawable = args[1] ? platform.styleBackend.loadDrawable(runtime, args[1], platform.styleBackend.theme(runtime, view.context)) : null; return setDrawable(runtime, args[0], name === 'setImageResource' ? 'imageDrawable' : 'backgroundDrawable', drawable); }
      if (name === 'setImageDrawable' || name === 'setBackground' || name === 'setBackgroundDrawable') return setDrawable(runtime, args[0], name === 'setImageDrawable' ? 'imageDrawable' : 'backgroundDrawable', args[1]);
      if (name === 'verifyDrawable') return same(args[1], view.imageDrawable) || same(args[1], view.backgroundDrawable) || (view.backgroundColorDrawable && same(args[1], view.backgroundColorDrawable)) || same(args[1], view.foregroundDrawable) || same(args[1],view.buttonDrawable) ? 1 : 0;
      if (name === 'invalidateDrawable' && view.backgroundColorDrawable && !view.backgroundDrawable && same(args[1], view.backgroundColorDrawable)) { const drawable = view.backgroundColorDrawable; view.backgroundColorDrawable = null; return setDrawable(runtime, args[0], 'backgroundDrawable', drawable); }   // the app changed the ColorDrawable getBackground() gave it
      // View.invalidate does nothing for a View that is not VISIBLE (skipInvalidate) or was detached from its window (no AttachInfo to damage): its drawable is not drawn, so an
      // animated drawable that reschedules itself from draw() stops there, and goes on from the next draw when the View is shown or attached again.
      if (name === 'invalidateDrawable' && ((view.visibility ?? 0) !== 0 || view.attached === false)) return;
      if (name === 'invalidateDrawable') { if (same(args[1], view.imageDrawable) || same(args[1], view.backgroundDrawable) || same(args[1], view.foregroundDrawable)||same(args[1],view.buttonDrawable)||(runtime.isSubtype(view.type,TEXT)&&platform.textViewApi.compoundList(runtime,args[0]).some(d=>same(args[1],d)))){if(view.drawingDrawable||view.updatingDisplayList){view.needsDrawableDraw=true;platform.requestDraw(runtime,args[0],1000/60);}else refreshViewDrawable(runtime,args[0]);return;}
        // View.invalidateDrawable: invalidate() for any drawable verifyDrawable accepts -- a ProgressBar's progress and indeterminate drawables (ProgressBar.verifyDrawable), or
        // whatever a subclass's own verifyDrawable claims: the View draws again (a Material progress indicator's spring-smoothed progress, a custom View's drawable)
        const pb=view.pb,own=r=>r.objectOverride(view.type,'verifyDrawable(Landroid/graphics/drawable/Drawable;)Z');
        if(pb&&(same(args[1],pb.current)||same(args[1],pb.progressDrawable)||same(args[1],pb.indeterminateDrawable))||own(runtime)&&dispatch(runtime,VIEW,'verifyDrawable',['Landroid/graphics/drawable/Drawable;'],'Z',args[0],[args[1]]))platform.requestDraw(runtime,args[0]);
        return; }
      fail('Unknown Drawable View method ' + name);
    },
  };
}
