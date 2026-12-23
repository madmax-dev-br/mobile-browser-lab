import { APKError } from './apk-runtime.js?v=c69b9d5d6e0e';
import { getVectorGraphics } from './vector-native.js?v=c69b9d5d6e0e';
import { gcRoot, GC_ROOTS } from './heap-gc.js?v=c69b9d5d6e0e';
import { saveWindowHierarchyState, restoreWindowHierarchyState } from './view-state-host.js?v=c69b9d5d6e0e';
const VIEW='Landroid/view/View;',KEYEVENT='Landroid/view/KeyEvent;',GROUP='Landroid/view/ViewGroup;',FRAME='Landroid/widget/FrameLayout;',WINDOW='Landroid/view/Window;',PHONE='Lcom/android/internal/policy/PhoneWindow;',WM='Landroid/view/WindowManager;',WMI='Landroid/view/WindowManagerImpl;',LP='Landroid/view/WindowManager$LayoutParams;',VLP='Landroid/view/ViewGroup$LayoutParams;',CTX='Landroid/content/Context;',CTXW='Landroid/view/ContextThemeWrapper;',THEME='Landroid/content/res/Resources$Theme;',RECT='Landroid/graphics/Rect;',TOKEN='Lapkweb/bridge/WindowToken;',ACTIVITY='Landroid/app/Activity;',DIALOG='Landroid/app/Dialog;',TYPED='Landroid/util/TypedValue;';
const floatBuffer=new DataView(new ArrayBuffer(4)),bits=value=>{floatBuffer.setFloat32(0,value,true);return floatBuffer.getInt32(0,true);},number=value=>{floatBuffer.setInt32(0,value,true);return floatBuffer.getFloat32(0,true);};
const keys=new Set(),add=(owner,methods)=>methods.forEach(method=>keys.add(owner+'->'+method));
add(WMI,['<init>(Landroid/content/Context;)V','getDefaultDisplay()Landroid/view/Display;','addView(Landroid/view/View;Landroid/view/ViewGroup$LayoutParams;)V','updateViewLayout(Landroid/view/View;Landroid/view/ViewGroup$LayoutParams;)V','removeView(Landroid/view/View;)V','removeViewImmediate(Landroid/view/View;)V','getCurrentWindowMetrics()Landroid/view/WindowMetrics;','getMaximumWindowMetrics()Landroid/view/WindowMetrics;','isCrossWindowBlurEnabled()Z','addCrossWindowBlurEnabledListener(Ljava/util/function/Consumer;)V','removeCrossWindowBlurEnabledListener(Ljava/util/function/Consumer;)V']);
for(const key of [...keys])if(key.startsWith(WMI))keys.add(WM+key.slice(WMI.length));
add(PHONE,['<init>(Landroid/content/Context;)V']);
add(LP,['<init>()V','<init>(I)V','<init>(III)V','<init>(IIIII)V','<init>(IIIIIII)V','setTitle(Ljava/lang/CharSequence;)V','getTitle()Ljava/lang/CharSequence;','copyFrom(Landroid/view/WindowManager$LayoutParams;)I']);
add(CTXW,['<init>()V','<init>(Landroid/content/Context;I)V','<init>(Landroid/content/Context;Landroid/content/res/Resources$Theme;)V']);
add('Landroid/app/Dialog;',['getOnBackInvokedDispatcher()Landroid/window/OnBackInvokedDispatcher;']);
add(WINDOW,['setEnterTransition(Landroid/transition/Transition;)V','getEnterTransition()Landroid/transition/Transition;','setExitTransition(Landroid/transition/Transition;)V','getExitTransition()Landroid/transition/Transition;','setReturnTransition(Landroid/transition/Transition;)V','getReturnTransition()Landroid/transition/Transition;','setReenterTransition(Landroid/transition/Transition;)V','getReenterTransition()Landroid/transition/Transition;','setSharedElementEnterTransition(Landroid/transition/Transition;)V','getSharedElementEnterTransition()Landroid/transition/Transition;','setSharedElementExitTransition(Landroid/transition/Transition;)V','getSharedElementExitTransition()Landroid/transition/Transition;','setSharedElementReturnTransition(Landroid/transition/Transition;)V','getSharedElementReturnTransition()Landroid/transition/Transition;','setSharedElementReenterTransition(Landroid/transition/Transition;)V','getSharedElementReenterTransition()Landroid/transition/Transition;','setAllowEnterTransitionOverlap(Z)V','getAllowEnterTransitionOverlap()Z','setAllowReturnTransitionOverlap(Z)V','getAllowReturnTransitionOverlap()Z','setTransitionBackgroundFadeDuration(J)V','getTransitionBackgroundFadeDuration()J','setSharedElementsUseOverlay(Z)V','getSharedElementsUseOverlay()Z','setTransitionManager(Landroid/transition/TransitionManager;)V','getTransitionManager()Landroid/transition/TransitionManager;']);   // activity-transition settings of the window (PhoneWindow): kept and read back
add(WINDOW,['alwaysReadCloseOnTouchAttr()V','setCloseOnTouchOutsideIfNotSet(Z)V','getOnBackInvokedDispatcher()Landroid/window/OnBackInvokedDispatcher;','getContext()Landroid/content/Context;','getWindowManager()Landroid/view/WindowManager;','getLayoutInflater()Landroid/view/LayoutInflater;','getAttributes()Landroid/view/WindowManager$LayoutParams;','setAttributes(Landroid/view/WindowManager$LayoutParams;)V','setLayout(II)V','setGravity(I)V','addFlags(I)V','clearFlags(I)V','setFlags(II)V','setSoftInputMode(I)V','setDimAmount(F)V','setType(I)V','setFormat(I)V','setBackgroundDrawable(Landroid/graphics/drawable/Drawable;)V','setBackgroundDrawableResource(I)V','setWindowManager(Landroid/view/WindowManager;Landroid/os/IBinder;Ljava/lang/String;)V','setWindowManager(Landroid/view/WindowManager;Landroid/os/IBinder;Ljava/lang/String;Z)V','setCallback(Landroid/view/Window$Callback;)V','getCallback()Landroid/view/Window$Callback;','setOnWindowDismissedCallback(Landroid/view/Window$OnWindowDismissedCallback;)V','setOnWindowSwipeDismissedCallback(Landroid/view/Window$OnWindowSwipeDismissedCallback;)V','getDecorView()Landroid/view/View;','peekDecorView()Landroid/view/View;','requestFeature(I)Z','hasFeature(I)Z','setContentView(Landroid/view/View;)V','setContentView(Landroid/view/View;Landroid/view/ViewGroup$LayoutParams;)V','setContentView(I)V','addContentView(Landroid/view/View;Landroid/view/ViewGroup$LayoutParams;)V','findViewById(I)Landroid/view/View;','isDestroyed()Z','destroy()V','setCloseOnTouchOutside(Z)V','setCloseOnSwipeEnabled(Z)V','closeAllPanels()V','getCurrentFocus()Landroid/view/View;','saveHierarchyState()Landroid/os/Bundle;','restoreHierarchyState(Landroid/os/Bundle;)V','setTitle(Ljava/lang/CharSequence;)V','setVolumeControlStream(I)V','getVolumeControlStream()I']);
add(VIEW,['getSystemUiVisibility()I','setSystemUiVisibility(I)V','getWindowToken()Landroid/os/IBinder;','getApplicationWindowToken()Landroid/os/IBinder;','hasWindowFocus()Z','getWindowVisibility()I','dispatchWindowFocusChanged(Z)V','onWindowFocusChanged(Z)V']);
const fail=(message,details={})=>{throw new APKError(message,{kind:'web-window-transport',...details});};
const same=(a,b)=>a?.ref===b?.ref,parameters=s=>s.slice(1,s.indexOf(')')).match(/\[*L[^;]+;|\[*[ZBCSIFJD]/g)||[];
/** Native OS/window-compositor transport. Dialog and Compose lifecycle,
 * composition, layout and semantics run their original DEX. The PhoneWindow
 * content adapter is explicitly a Web boundary, never a claim to run its full
 * Java policy. Roots are registered only by actual WindowManager.addView. */
export function createDialogWindowHost(platform){
 const records=gcRoot(new Map()),managers=gcRoot(new Map());let sequence=0,display=null;
 const call=(r,ref,owner,name,signature,values=[],mode='virtual')=>r.dispatch({owner,name,signature,parameters:parameters(signature),result:signature.slice(signature.indexOf(')')+1)},r.argumentWords(parameters(signature),values,mode==='static'?{}:{receiver:ref}),mode);
 const set=(r,ref,owner,name,type,value)=>r.storeField(r.object(ref).fields,`${owner}->${name}:${type}`,value);
 const field=(r,ref,name,fallback=0,type='I')=>r.object(ref).fields.get(`${['width','height'].includes(name)?VLP:LP}->${name}:${type}`)??fallback;
 const rootOf=(r,ref)=>{const seen=new Set();while(r.object(ref).parent){if(seen.has(ref.ref)||seen.size>=4096)fail('Cyclic window View hierarchy');seen.add(ref.ref);ref=r.object(ref).parent;}return ref;};
 const recordFor=(r,ref)=>records.get(rootOf(r,ref).ref)||null;
 const ownerActivity=(r,context)=>{const seen=new Set();while(context){if(seen.has(context.ref)||seen.size>=64)fail('Cyclic window context chain');seen.add(context.ref);const frame=platform.allFrames().find(frame=>same(frame.activity,context)&&!frame.finished);if(frame)return frame;const o=r.object(context);context=o.baseContext||o.fields.get('Landroid/content/ContextWrapper;->mBase:Landroid/content/Context;');}return null;};
 const newParams=(r,width=-1,height=-1,type=2,flags=0,format=-1)=>{const ref=r.makeObject(LP);set(r,ref,VLP,'width','I',width);set(r,ref,VLP,'height','I',height);for(const[name,value]of Object.entries({type,flags,format,x:0,y:0,gravity:0,softInputMode:0}))set(r,ref,LP,name,'I',value);set(r,ref,LP,'alpha','F',bits(1));set(r,ref,LP,'dimAmount','F',bits(1));return ref;};
 const frameView=(r,context)=>{const ref=r.allocate(FRAME);call(r,ref,FRAME,'<init>','(Landroid/content/Context;)V',[context],'direct');return ref;};
 const manager=(r,context,parentWindow=null)=>{const key=`${context.ref}:${parentWindow?.ref||0}`;if(!managers.has(key)){const ref=r.makeObject(WMI);Object.assign(r.object(ref),{windowContext:context,parentWindow});managers.set(key,ref);}return managers.get(key);};
 const windowData=(r,ref)=>{const object=r.object(ref);object.windowContext??=object.host;if(!object.windowContext)fail('Window has no actual Context');object.attributes??=newParams(r);object.features??=new Set([0,6]);return object;};
 // PhoneWindow.generateLayout theme policy (windowIsFloating, background dim, windowBackground) read through the original Theme.resolveAttribute.
 const themeValue=(r,context,attr)=>{const theme=call(r,context,CTX,'getTheme',`()${THEME}`),value=r.allocate(TYPED);call(r,value,TYPED,'<init>','()V',[],'direct');if(!call(r,theme,THEME,'resolveAttribute',`(I${TYPED}Z)Z`,[attr,value,1]))return null;const f=r.object(value).fields;return{type:f.get(`${TYPED}->type:I`)??0,data:f.get(`${TYPED}->data:I`)|0,resourceId:f.get(`${TYPED}->resourceId:I`)|0};};
 const applyThemePolicy=(r,w)=>{const c=w.windowContext,floating=themeValue(r,c,0x01010057),dim=themeValue(r,c,0x0101021f),amount=themeValue(r,c,0x01010032);
  if(floating?.data){set(r,w.attributes,VLP,'width','I',-2);set(r,w.attributes,VLP,'height','I',-2);}
  if(dim?dim.data:floating?.data){set(r,w.attributes,LP,'flags','I',field(r,w.attributes,'flags')|2);set(r,w.attributes,LP,'dimAmount','F',amount?.type===4?amount.data:bits(0.5));}
  const background=w.explicitBackground?null:themeValue(r,c,0x01010054);if(background){if(background.type>=0x1c&&background.type<=0x1f)call(r,w.decor,VIEW,'setBackgroundColor','(I)V',[background.data]);else if(background.resourceId)call(r,w.decor,VIEW,'setBackgroundResource','(I)V',[background.resourceId]);}};
 const ensureDecor=(r,ref)=>{const w=windowData(r,ref);if(!w.decor){w.decor=frameView(r,w.windowContext);w.content=frameView(r,w.windowContext);r.object(w.content).androidId=0x01020002;call(r,w.decor,GROUP,'addView','(Landroid/view/View;)V',[w.content]);r.object(w.decor).surfaceWindow=ref;applyThemePolicy(r,w);}return w.decor;};
 // ViewRootImpl.measureHierarchy: a WRAP_CONTENT-wide window is first measured at most com.android.internal.R.dimen.config_prefDialogWidth wide, read from the root View's Resources
 // (Resources.getValue, then (int) TypedValue.getDimension(DisplayMetrics) when it is a dimension); 0 when the framework table does not have it.
 const prefDialogWidth=(r,root)=>{const id=platform.resources?.frameworkTable?.findId('dimen/config_prefDialogWidth');if(!id)return 0;const RES='Landroid/content/res/Resources;',resources=call(r,call(r,root,VIEW,'getContext',`()${CTX}`),CTX,'getResources',`()${RES}`),value=r.allocate(TYPED);call(r,value,TYPED,'<init>','()V',[],'direct');
  call(r,resources,RES,'getValue',`(I${TYPED}Z)V`,[id,value,1]);if((r.object(value).fields.get(`${TYPED}->type:I`)??0)!==5)return 0;const metrics=call(r,resources,RES,'getDisplayMetrics','()Landroid/util/DisplayMetrics;');return Math.trunc(number(call(r,value,TYPED,'getDimension','(Landroid/util/DisplayMetrics;)F',[metrics])));};
 const visible=(r,record)=>record.attached&&(r.object(record.root).visibility??0)===0;
 const focusedRoot=r=>[...records.values()].reverse().find(record=>visible(r,record)&&!(field(r,record.params,'flags')&8))?.root??r.root;
 const focusTree=(r,root,focused)=>call(r,root,VIEW,'dispatchWindowFocusChanged','(Z)V',[focused?1:0]);
 const updateFocus=r=>{const target=focusedRoot(r);for(const record of records.values()){const focused=visible(r,record)&&same(target,record.root);if(record.focused!==focused){record.focused=focused;focusTree(r,record.root,focused);}}if(r.root){const focused=same(target,r.root),object=r.object(r.root);if(object.surfaceWindowFocused!==focused){object.surfaceWindowFocused=focused;focusTree(r,r.root,focused);}}};
 const layout=r=>{for(const record of records.values())if(record.attached)platform.viewLayoutHost.rootReady(r,record.root);};
 // The frame a window's gravity and x / y are applied in: the display for an application window; for a sub-window (TYPE_APPLICATION_PANEL .. , attached to its parent's token: a
 // PopupWindow, a menu popup, a Compose Popup) the frame of the window it is attached to, i.e. the Activity window's content frame (below the status bar unless the app draws
 // behind the bars), since such a window computes its position relative to its parent (PopupWindow.findDropDownPosition subtracts the app root's screen location).
 const parentFrame=(r,record)=>{const display=[0,0,platform.device.widthDp,platform.device.heightDp],type=field(r,record.params,'type',2);if(type<1000||type>1999)return display;const frame=platform.allFrames().find(frame=>same(frame.activity,record.ownerActivity)),content=frame?.root?platform.systemBarsHost.contentFrame(r,frame.root):null;return content?[content.left,content.top,content.right,content.bottom]:display;};
 const dimensions=(r,record)=>{const view=r.object(record.root),width=Math.max(0,(view.measuredWidth??view.bounds?.right??0)&0xffffff),height=Math.max(0,(view.measuredHeight??view.bounds?.bottom??0)&0xffffff);if(!width||!height)return{width:0,height:0,x:0,y:0};if(!r.classes.has('Landroid/view/Gravity;'))fail('Original AOSP Gravity DEX is required for window placement');const container=r.allocate(RECT),out=r.allocate(RECT);call(r,container,RECT,'<init>','(IIII)V',parentFrame(r,record),'direct');call(r,out,RECT,'<init>','()V',[],'direct');call(r,null,'Landroid/view/Gravity;','apply','(IIILandroid/graphics/Rect;IILandroid/graphics/Rect;)V',[field(r,record.params,'gravity'),width,height,container,field(r,record.params,'x'),field(r,record.params,'y'),out],'static');const f=r.object(out).fields;return{width,height,x:f.get(`${RECT}->left:I`)??0,y:f.get(`${RECT}->top:I`)??0};};
 // WindowManagerGlobal's lists see every add, update and remove (src/window-manager-global.js): findViewLocked through mViews.indexOf first, as on a device; closeAll (closing) removes
 // only what the lists hold from them, the lab's own window goes in any case.
 const global=()=>platform.windowManagerGlobal;
 const remove=(r,ref,closing=false)=>{const record=records.get(ref.ref),index=closing?global().indexIn(r,ref):global().find(r,ref);if(!record)r.throwJava('Ljava/lang/IllegalArgumentException;','View not attached to this WindowManager');if(index>=0)global().remove(r,ref,index);record.attached=false;platform.attachTree(r,ref,false);platform.systemBarsHost.windowDetached(r,record.window??ref);records.delete(ref.ref);updateFocus(r);r.record(`WINDOW remove actual root ${ref.ref}`);};
 const addView=(r,managerRef,ref,params)=>{if(!r.isSubtype(r.object(ref).type,VIEW)||!r.isSubtype(r.object(params).type,LP))r.throwJava('Ljava/lang/IllegalArgumentException;','WindowManager requires View and WindowManager.LayoutParams');if(records.has(ref.ref)||r.object(ref).attached||r.object(ref).parent)r.throwJava('Ljava/lang/IllegalStateException;','View already belongs to a window or parent');if(records.size>=16)fail('Window surface limit16 exceeded');const m=r.object(managerRef),frame=ownerActivity(r,m.windowContext);if(!frame)fail('Application windows require an actual Activity context/token');const type=field(r,params,'type',2);if(![2,1000,1001,1002].includes(type))fail('External/system window type is unavailable',{windowType:type});const window=r.object(ref).surfaceWindow??null;global().beforeAdd(r,ref);call(r,ref,VIEW,'setLayoutParams',`(${VLP})V`,[params]);const record={id:++sequence,root:ref,params,window,ownerActivity:frame.activity,context:m.windowContext,token:r.makeObject(TOKEN),attached:true,focused:false,kind:window?'dialog':type>=1000?'popup':'window'};records.set(ref.ref,record);r.object(ref).surfaceRecord=record;platform.attachTree(r,ref,true);global().afterAdd(r,ref,params);platform.systemBarsHost.windowAttached(r,window??ref);platform.viewLayoutHost.rootReady(r,ref);updateFocus(r);platform.requestDraw(r,ref);r.record(`WINDOW add actual ${record.kind} root ${ref.ref}`);};
 return{ [GC_ROOTS](visit) { visit(display); },
  supports:key=>keys.has(key),
  handles(r,method,args){if(method.owner!==WINDOW)return true;const object=r.object(args[0]);return !!object.webPhoneWindow||!['getDecorView','peekDecorView','getCallback','setCallback','findViewById','setContentView','requestFeature','hasFeature','saveHierarchyState','restoreHierarchyState'].includes(method.name);},
  canAllocate:type=>[PHONE,WMI,LP,CTXW].includes(type),
  parent:type=>type===PHONE?WINDOW:type===WMI?'Ljava/lang/Object;':type===LP?VLP:type===CTXW?'Landroid/content/ContextWrapper;':null,
  interfaces:type=>type===WMI?[WM,'Landroid/view/ViewManager;']:[],
  getService(r,context,name){return name==='window'?manager(r,context):null;},
  /** android:windowBackground of the Activity theme (PhoneWindow.generateLayout): a color, or a Drawable rasterized at the device extent. */
  activityBackground(r){
   // Needs the framework style table (Activity theme resolution); without it the page keeps its neutral surface.
   if(!r.activity||!platform.resources?.frameworkTable||!r.object(r.activity).baseContext)return null;const value=themeValue(r,r.activity,0x01010054);if(!value)return null;
   if(value.type>=0x1c&&value.type<=0x1f)return{kind:'color',argb:value.data>>>0};
   if(!value.resourceId)return null;
   const theme=platform.styleBackend.theme(r,r.activity),drawable=platform.styleBackend.loadDrawable(r,value.resourceId,theme),DRAWABLE='Landroid/graphics/drawable/Drawable;',CANVAS='Landroid/graphics/Canvas;';
   const width=platform.device.widthDp,height=platform.device.heightDp,graphics=getVectorGraphics(r),canvas=r.allocate(CANVAS);call(r,canvas,CANVAS,'<init>','()V',[],'direct');graphics.resetCanvas(canvas,width,height);
   if(call(r,drawable,DRAWABLE,'isStateful','()Z',[]))call(r,drawable,DRAWABLE,'setState','([I)Z',[r.newArray('[I',0)]);
   call(r,drawable,DRAWABLE,'setBounds','(IIII)V',[0,0,width,height]);call(r,drawable,DRAWABLE,'draw',`(${CANVAS})V`,[canvas]);
   return{kind:'drawable',drawing:graphics.snapshotCanvas(canvas,width,height,platform.forceDarkHost?.windowBackgroundOptions(r))};   // force dark: DecorView's background node
  },
  roots(r,{includeBackground=true}={}){const background=includeBackground?this.activityBackground(r):null,result=r.root?[{root:r.root,window:null,...(background?{windowBackground:background}:{})}]:[],seen=new Set(result.map(value=>value.root.ref));for(const record of records.values()){if(!record.attached||seen.has(record.root.ref))continue;seen.add(record.root.ref);const bounds=dimensions(r,record),flags=field(r,record.params,'flags'),dim=number(field(r,record.params,'dimAmount',bits(1),'F'));result.push({root:record.root,window:{id:record.id,kind:record.kind,...bounds,modal:!(flags&40),focused:record.focused,visible:visible(r,record),dimAmount:flags&2?dim:0,flags,source:'web-WindowManager/PhoneWindow-content-adapter'}});}return result;},
  /** DecorView.onMeasure windowMinWidthMinor / windowMinWidthMajor: the narrowest a floating window may measure (a dimension, or a fraction of the screen width); 0 when the theme sets none. */
  minWidth(r,root){
   const record=records.get(root.ref);if(!record?.window||!platform.resources?.frameworkTable)return 0;
   const w=windowData(r,record.window),portrait=platform.device.heightDp>=platform.device.widthDp,id=platform.resources.frameworkTable.findId('attr/windowMinWidth'+(portrait?'Minor':'Major'));if(!id)return 0;
   const value=themeValue(r,w.windowContext,id);if(!value||value.type===0)return 0;
   const TV='Landroid/util/TypedValue;',screen=platform.device.widthDp;
   if(value.type===6)return Math.trunc(number(call(r,null,TV,'complexToFraction','(IFF)F',[value.data,bits(screen),bits(screen)],'static')));   // TYPE_FRACTION
   if(value.type===5){const metrics=call(r,call(r,w.windowContext,CTX,'getResources','()Landroid/content/res/Resources;',[]),'Landroid/content/res/Resources;','getDisplayMetrics','()Landroid/util/DisplayMetrics;',[]);return Math.trunc(number(call(r,null,TV,'complexToDimension','(ILandroid/util/DisplayMetrics;)F',[value.data,metrics],'static')));}   // TYPE_DIMENSION
   return 0;
  },
  // The size the first traversal measures a WindowManager root against (ViewRootImpl.performTraversals' desiredWindowWidth / Height). A WRAP_CONTENT window (a floating Dialog's)
  // uses getWindowBoundsInsetSystemBars: the display less the visible status and navigation bars; any other window its frame, which the lab places on the display.
  geometry(r,root){const record=records.get(root.ref);if(!record)return null;const layoutWidth=field(r,record.params,'width',-1),layoutHeight=field(r,record.params,'height',-1);let width=platform.device.widthDp,height=platform.device.heightDp;
   if(layoutWidth===-2||layoutHeight===-2){const frame=platform.allFrames().find(frame=>same(frame.activity,record.ownerActivity)),inset=frame?platform.systemBarsHost?.barInsets?.(r,frame):null;if(inset){width=Math.max(0,width-inset.left-inset.right);height=Math.max(0,height-inset.top-inset.bottom);}}
   return{width,height,layoutWidth,layoutHeight,prefDialogWidth:layoutWidth===-2?prefDialogWidth(r,root):0};},
  recordFor,
  /** Screen position of an attached WindowManager root (null for the Activity window). */
  surfaceOffset(r,root){const record=records.get(root.ref);if(!record?.attached)return null;const {x,y}=dimensions(r,record);return{x,y};},
  // Where a WindowManager root is in the coordinates its parent window's views answer View.getLocationOnScreen in. An Activity's views count from its window's content frame (the
  // app window inside the screen), so a sub-window (a PopupWindow, a menu popup: placed in that frame) is at its place in the frame, and its views and its anchor's compare as on a
  // device: a dropdown that overlaps its anchor is at the anchor's own y plus its offset. Any other window (a Dialog) is placed in the display.
  locationOnScreen(r,root){const record=records.get(root.ref);if(!record?.attached)return null;const {x,y}=dimensions(r,record),frame=parentFrame(r,record);return{x:x-frame[0],y:y-frame[1]};},
  /** WindowManagerGlobal.closeAll(token): windows an Activity still owns are removed after its onDestroy (a leaked Dialog is not dismissed or notified). */
  activityDestroyed(r,activity){for(const record of [...records.values()])if(same(record.ownerActivity,activity)){remove(r,record.root,true);r.record(`WINDOW leaked ${record.kind} root removed with destroyed Activity`);}},
  visibilityChanged(r,ref){if(records.has(ref.ref))updateFocus(r);},
  back(r){const record=[...records.values()].reverse().find(record=>visible(r,record)&&!(field(r,record.params,'flags')&8));if(!record)return false;if(record.window){if(platform.backDispatcher.dispatchBack(r,record.window))return true;const callback=windowData(r,record.window).callback;if(callback&&r.isSubtype(r.object(callback).type,DIALOG)){call(r,callback,DIALOG,'onBackPressed','()V');return true;}}
   // A window that is not a Dialog (a PopupWindow, a Compose Popup, any view added to the WindowManager) gets BACK as ViewRootImpl delivers it: a KeyEvent down and up dispatched
   // to the focused window's root, whose own dispatchKeyEvent decides (PopupDecorView and Compose's PopupLayout track the down in getKeyDispatcherState() and dismiss on the up).
   // The key stays with that window, handled or not: it does not fall through to the Activity, as on a device.
   const time=BigInt(Math.max(0,Math.floor(platform.clock?.now?.()??0))),key=action=>{const event=r.allocate(KEYEVENT),parameters=['J','J','I','I','I','I','I','I','I'];r.dispatch({owner:KEYEVENT,name:'<init>',parameters,result:'V',signature:'(JJIIIIIII)V'},r.argumentWords(parameters,[time,time,action,4,0,0,-1,0,8],{receiver:event}),'direct');return event;};   // KEYCODE_BACK, no repeat, no meta, virtual device, FLAG_FROM_SYSTEM
   for(const action of [0,1])call(r,record.root,VIEW,'dispatchKeyEvent',`(${KEYEVENT})Z`,[key(action)]);
   r.record(`WINDOW back to ${record.kind} root (KeyEvent down/up)`);return true;},
  invoke(r,method,args){
   const owner=method.owner,name=method.name,ref=args[0];
   if(owner==='Landroid/app/Dialog;'&&name==='getOnBackInvokedDispatcher'){const window=r.dispatch({owner:'Landroid/app/Dialog;',name:'getWindow',parameters:[],result:WINDOW,signature:'()'+WINDOW},[ref],'virtual');return platform.backDispatcher.forOwner(r,window);}   // Dialog.getOnBackInvokedDispatcher() = mWindow.getOnBackInvokedDispatcher()
   if(owner===CTXW&&name==='<init>'){const o=r.object(ref);if(!args[1])return;o.baseContext=args[1];if(method.parameters[1]===THEME){o.themeRef=args[2];return;}o.themeResId=args[2]|0;if(!o.themeResId)fail('ContextThemeWrapper default-theme selection requires the original Resources selector');const base=call(r,args[1],CTX,'getTheme',`()${THEME}`),theme=platform.styleBackend.createTheme(r);call(r,theme,THEME,'setTo',`(${THEME})V`,[base]);call(r,theme,THEME,'applyStyle','(IZ)V',[o.themeResId,1]);o.themeRef=theme;return;}
   if(owner===PHONE&&name==='<init>'){Object.assign(r.object(ref),{windowContext:args[1],attributes:newParams(r),features:new Set([0,6]),destroyed:false,webPhoneWindow:true});return;}
   if(owner===LP){if(name==='<init>'){let width=-1,height=-1,type=2,flags=0,format=-1,x=0,y=0;if(args.length===2)type=args[1];else if(args.length===4)[type,flags,format]=args.slice(1);else if(args.length===6)[width,height,type,flags,format]=args.slice(1);else if(args.length===8)[width,height,x,y,type,flags,format]=args.slice(1);const source=newParams(r,width,height,type,flags,format);for(const[k,v]of r.object(source).fields)r.storeField(r.object(ref).fields,k,v);set(r,ref,LP,'x','I',x);set(r,ref,LP,'y','I',y);return;}if(name==='setTitle'){r.object(ref).windowTitle=args[1];return;}
    // WindowManager.LayoutParams.copyFrom (android-13.0.0_r1): takes the other's values and answers which groups changed (LAYOUT 1, TYPE 2, FLAGS 4, FORMAT 8, DIM_AMOUNT 32, TITLE 64, ALPHA 128, SOFT_INPUT_MODE 512)
    if(name==='copyFrom'){const other=args[1];if(other===null||other===undefined||other===0)r.throwJava('Ljava/lang/NullPointerException;',null);const from=r.object(other).fields,to=r.object(ref).fields;let changes=0;
      const groups={width:1,height:1,x:1,y:1,gravity:1,horizontalMargin:1,verticalMargin:1,horizontalWeight:1,verticalWeight:1,type:2,flags:4,privateFlags:4,format:8,alpha:128,dimAmount:32,softInputMode:512};
      for(const[k,v]of from){if(to.get(k)!==v){const field=k.slice(k.indexOf('->')+2,k.lastIndexOf(':'));changes|=groups[field]??0;r.storeField(to,k,v);}}
      const title=r.object(other).windowTitle;if(title!==undefined&&title!==null&&title!==r.object(ref).windowTitle){r.object(ref).windowTitle=title;changes|=64;}
      return changes;}
    return r.object(ref).windowTitle??'';}
   if(owner===WM||owner===WMI){if(name==='<init>'){r.object(ref).windowContext=args[1];return;}if(name==='getDefaultDisplay')return platform.displayHost.get(r);if(name==='getCurrentWindowMetrics'||name==='getMaximumWindowMetrics')return platform.systemBarsHost.windowMetrics(r);
    // Cross-window blur (CrossWindowBlurListeners): the virtual device's compositor has no background blur (ro.surface_flinger.supports_background_blur is unset), so it is
    // never enabled; a listener is told so once on the main thread (Context.getMainExecutor), as addListener notifies the current state, and never again.
    if(name==='isCrossWindowBlurEnabled')return 0;
    if(name==='addCrossWindowBlurEnabledListener'){const listener=args[1];if(listener===null||listener===undefined||listener===0)r.throwJava('Ljava/lang/NullPointerException;','listener cannot be null');platform.queueTask(()=>{const value=r.dispatch({owner:'Ljava/lang/Boolean;',name:'valueOf',parameters:['Z'],result:'Ljava/lang/Boolean;',signature:'(Z)Ljava/lang/Boolean;'},[0],'static');r.dispatch({owner:'Ljava/util/function/Consumer;',name:'accept',parameters:['Ljava/lang/Object;'],result:'V',signature:'(Ljava/lang/Object;)V'},[listener,value],'virtual');},0,[listener]);return;}
    if(name==='removeCrossWindowBlurEnabledListener')return;if(name==='addView')return addView(r,ref,args[1],args[2]);if(name==='removeView'||name==='removeViewImmediate')return remove(r,args[1]);const record=records.get(args[1].ref),index=global().find(r,args[1]);if(!record)r.throwJava('Ljava/lang/IllegalArgumentException;','View not attached to this WindowManager');global().update(r,args[1],args[2],index);record.params=args[2];call(r,record.root,VIEW,'setLayoutParams',`(${VLP})V`,[args[2]]);layout(r);updateFocus(r);platform.requestDraw(r,record.root);return;}
   if(owner===VIEW){
    if(name==='getSystemUiVisibility')return r.object(ref).systemUiVisibility??0;
    if(name==='setSystemUiVisibility'){r.object(ref).systemUiVisibility=args[1]|0;return;}
    if(name==='onWindowFocusChanged'){r.object(ref).surfaceWindowFocused=!!args[1];return;}
    if(name==='dispatchWindowFocusChanged'){call(r,ref,VIEW,'onWindowFocusChanged','(Z)V',[args[1]]);for(const child of [...r.object(ref).children])call(r,child,VIEW,'dispatchWindowFocusChanged','(Z)V',[args[1]]);return;}
    const record=recordFor(r,ref);if(name==='getWindowToken'&&record)return record.attached?record.token:null;
    if(name==='getApplicationWindowToken'&&record){if(!record.attached||!r.object(ref).attached)return null;const frame=platform.allFrames().find(frame=>same(frame.activity,record.ownerActivity));return frame?.root?platform.viewWindowHost.invoke(r,{owner:VIEW,name:'getWindowToken',signature:'()Landroid/os/IBinder;',parameters:[],result:'Landroid/os/IBinder;'},[frame.root]):null;}
    if(name==='hasWindowFocus'){if(record)return record.attached&&record.focused?1:0;if(!same(focusedRoot(r),r.root))return 0;return platform.viewWindowHost.invoke(r,method,args);}
    if(name==='getWindowVisibility'&&record)return visible(r,record)?0:8;
    return platform.viewWindowHost.invoke(r,method,args);
   }
   const w=windowData(r,ref);
   if(name==='getOnBackInvokedDispatcher')return platform.backDispatcher.forOwner(r,platform.allFrames().find(f=>f.window&&f.window.ref===ref.ref)?.activity??ref);
   if(name==='getContext')return w.windowContext;if(name==='getWindowManager')return w.windowManager??=manager(r,w.windowContext,ref);if(name==='getLayoutInflater')return platform.inflater(r,w.windowContext);
   if(name==='getAttributes')return w.attributes;
   // PhoneWindow's activity-transition settings: stored and read back with PhoneWindow's defaults (return/reenter fall back to enter/exit, overlaps allowed, 300 ms fade,
   // shared elements in the overlay). The lab switches Activities without running these Transitions; the first one set is recorded in the trace.
   {const m=/^(set|get)(Enter|Exit|Return|Reenter|SharedElementEnter|SharedElementExit|SharedElementReturn|SharedElementReenter)Transition$/.exec(name);
    if(m){const t=(w.transitions??={});if(m[1]==='set'){t[m[2]]=args[1]??null;if(!w.transitionNoted&&args[1]){w.transitionNoted=true;r.record(`WINDOW ${name}: kept; the lab does not animate Activity transitions`);}return;}
     const fallback={Return:'Enter',Reenter:'Exit',SharedElementReturn:'SharedElementEnter',SharedElementReenter:'SharedElementExit'}[m[2]];return m[2] in t?t[m[2]]:fallback?(t[fallback]??null):null;}}
   if(name==='setAllowEnterTransitionOverlap'){w.allowEnterOverlap=!!args[1];return;}if(name==='getAllowEnterTransitionOverlap')return w.allowEnterOverlap===false?0:1;
   if(name==='setAllowReturnTransitionOverlap'){w.allowReturnOverlap=!!args[1];return;}if(name==='getAllowReturnTransitionOverlap')return w.allowReturnOverlap===false?0:1;
   if(name==='setTransitionBackgroundFadeDuration'){if(BigInt(args[1])<0n)r.throwJava('Ljava/lang/IllegalArgumentException;','negative durations are not allowed');w.fadeDuration=BigInt(args[1]);return;}if(name==='getTransitionBackgroundFadeDuration')return w.fadeDuration??300n;
   if(name==='setSharedElementsUseOverlay'){w.sharedOverlay=!!args[1];return;}if(name==='getSharedElementsUseOverlay')return w.sharedOverlay===false?0:1;
   if(name==='setTransitionManager'){w.transitionManager=args[1]??null;return;}if(name==='getTransitionManager')return w.transitionManager??null;
   if(name==='setCallback'){w.callback=args[1];return;}if(name==='getCallback')return w.callback??null;
   if(name==='setOnWindowDismissedCallback'){w.dismissedCallback=args[1];return;}if(name==='setOnWindowSwipeDismissedCallback'){w.swipeCallback=args[1];return;}
   if(name==='setWindowManager'){w.windowManager=manager(r,w.windowContext,ref);w.appToken=args[2];w.appName=args[3];return;}
   if(name==='getDecorView'){w.decorRequested=true;return ensureDecor(r,ref);}if(name==='peekDecorView')return w.decorRequested?w.decor??null:null;
   if(name==='requestFeature'){w.features.add(args[1]);return 1;}if(name==='hasFeature')return w.features.has(args[1])?1:0;
   if(name==='findViewById')return platform.find(r,ensureDecor(r,ref),args[1]);
   if(name==='isDestroyed')return w.destroyed?1:0;if(name==='destroy'){w.destroyed=true;return;}
   if(name==='setCloseOnTouchOutside'){w.closeOnTouchOutside=!!args[1];w.closeOnTouchOutsideSet=true;return;}if(name==='setCloseOnTouchOutsideIfNotSet'){if(!w.closeOnTouchOutsideSet){w.closeOnTouchOutside=!!args[1];w.closeOnTouchOutsideSet=true;}return;}if(name==='alwaysReadCloseOnTouchAttr'){w.alwaysReadCloseOnTouchAttr=true;return;}if(name==='setCloseOnSwipeEnabled'){w.closeOnSwipeEnabled=!!args[1];return;}
   if(name==='closeAllPanels'){if(w.panels?.size)fail('Native panel/menu close transport is unavailable');return;}
   if(name==='saveHierarchyState')return saveWindowHierarchyState(r,platform,w.content??null);if(name==='restoreHierarchyState'){restoreWindowHierarchyState(r,platform,w.content??null,args[1]);return;}
   if(name==='getCurrentFocus')return call(r,ensureDecor(r,ref),VIEW,'findFocus','()Landroid/view/View;');
   if(name==='setTitle'){r.object(w.attributes).windowTitle=args[1];return;}
   // PhoneWindow.mVolumeControlStreamType: which stream the volume keys change while this window has focus (AudioManager.USE_DEFAULT_STREAM_TYPE until set)
   if(name==='setVolumeControlStream'){w.volumeControlStream=args[1]|0;return;}if(name==='getVolumeControlStream')return w.volumeControlStream??-2147483648;
   if(name==='setContentView'||name==='addContentView'){
    ensureDecor(r,ref);let child=args[1];if(method.parameters[0]==='I')child=call(r,platform.inflater(r,w.windowContext),'Landroid/view/LayoutInflater;','inflate','(ILandroid/view/ViewGroup;Z)Landroid/view/View;',[args[1],w.content,0]);
    if(name==='setContentView')call(r,w.content,GROUP,'removeAllViews','()V');
    if(method.parameters[1]===VLP)call(r,w.content,GROUP,'addView',`(${VIEW}${VLP})V`,[child,args[2]]);else call(r,w.content,GROUP,'addView',`(${VIEW})V`,[child]);
    if(w.callback)call(r,w.callback,'Landroid/view/Window$Callback;','onContentChanged','()V');return;
   }
   if(name==='setBackgroundDrawable'||name==='setBackgroundDrawableResource'){w.explicitBackground=true;ensureDecor(r,ref);call(r,w.decor,VIEW,name==='setBackgroundDrawable'?'setBackground':'setBackgroundResource',name==='setBackgroundDrawable'?'(Landroid/graphics/drawable/Drawable;)V':'(I)V',[args[1]]);return;}
   if(name==='setAttributes')w.attributes=args[1];
   else if(name==='setLayout'){set(r,w.attributes,VLP,'width','I',args[1]);set(r,w.attributes,VLP,'height','I',args[2]);}
   else if(name==='setGravity')set(r,w.attributes,LP,'gravity','I',args[1]);
   else if(name==='setSoftInputMode')set(r,w.attributes,LP,'softInputMode','I',args[1]);
   else if(name==='setDimAmount')set(r,w.attributes,LP,'dimAmount','F',args[1]);
   else if(name==='setType')set(r,w.attributes,LP,'type','I',args[1]);
   else if(name==='setFormat')set(r,w.attributes,LP,'format','I',args[1]);
   else if(['addFlags','clearFlags','setFlags'].includes(name)){const old=field(r,w.attributes,'flags'),mask=name==='setFlags'?args[2]:args[1],value=name==='clearFlags'?0:args[1];set(r,w.attributes,LP,'flags','I',(old&~mask)|(value&mask));}
   else fail('Unsupported Window transport operation',{method:owner+'->'+name+method.signature});
   const record=w.decor&&records.get(w.decor.ref);if(record){record.params=w.attributes;layout(r);updateFocus(r);platform.requestDraw(r,record.root);}
  },
 };
}
