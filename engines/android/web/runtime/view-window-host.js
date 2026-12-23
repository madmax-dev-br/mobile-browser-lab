import { APKError } from './apk-runtime.js?v=c69b9d5d6e0e';
import { gcRoot, GC_ROOTS, ephemeronMap } from './heap-gc.js?v=c69b9d5d6e0e';
import { closure, defineClosureKind } from './snapshot-kinds.js?v=c69b9d5d6e0e';

const VIEW='Landroid/view/View;', CHOREOGRAPHER='Landroid/view/Choreographer;', TOKEN='Lapkweb/bridge/WindowToken;',DISPLAY='Landroid/view/Display;';
const RUNNABLE='Ljava/lang/Runnable;', CALLBACK='Landroid/view/Choreographer$FrameCallback;';
const nullish=x=>x===null||x===0||x===undefined;
const same=(a,b)=>a?.ref!==undefined&&a.ref===b?.ref;
const keys=new Set();
keys.add(VIEW+'->isHardwareAccelerated()Z');keys.add(VIEW+'->findOnBackInvokedDispatcher()Landroid/window/OnBackInvokedDispatcher;');
keys.add(VIEW+'->generateViewId()I');
// clearAnimation / getAnimation / setAnimation / startAnimation live in src/view-api-host.js (legacy android.view.animation drives from the draw pass in compose-canvas-host drawChild)
for(const signature of ['getWindowToken()Landroid/os/IBinder;','getApplicationWindowToken()Landroid/os/IBinder;','getWindowVisibility()I','getRootView()Landroid/view/View;','isAttachedToWindow()Z','hasWindowFocus()Z','getHandler()Landroid/os/Handler;','post(Ljava/lang/Runnable;)Z','postDelayed(Ljava/lang/Runnable;J)Z','postOnAnimation(Ljava/lang/Runnable;)V','postOnAnimationDelayed(Ljava/lang/Runnable;J)V','removeCallbacks(Ljava/lang/Runnable;)Z'])keys.add(VIEW+'->'+signature);
for(const signature of ['hasFocusable()Z','hasExplicitFocusable()Z','getDisplay()Landroid/view/Display;','isInTouchMode()Z','isFocused()Z','hasFocus()Z','findFocus()Landroid/view/View;','clearFocus()V','requestFocus()Z','requestFocus(I)Z','requestFocus(ILandroid/graphics/Rect;)Z','requestFocusFromTouch()Z','isFocusable()Z','isFocusableInTouchMode()Z','setFocusable(Z)V','setFocusable(I)V','setFocusableInTouchMode(Z)V','setOnFocusChangeListener(Landroid/view/View$OnFocusChangeListener;)V','getOnFocusChangeListener()Landroid/view/View$OnFocusChangeListener;','onFocusChanged(ZILandroid/graphics/Rect;)V'])keys.add(VIEW+'->'+signature);
for(const signature of ['getFocusedChild()Landroid/view/View;','setDescendantFocusability(I)V','getDescendantFocusability()I'])keys.add('Landroid/view/ViewGroup;->'+signature);
for(const signature of ['getInstance()Landroid/view/Choreographer;','postFrameCallback(Landroid/view/Choreographer$FrameCallback;)V','postFrameCallbackDelayed(Landroid/view/Choreographer$FrameCallback;J)V','removeFrameCallback(Landroid/view/Choreographer$FrameCallback;)V','postCallback(ILjava/lang/Runnable;Ljava/lang/Object;)V','postCallbackDelayed(ILjava/lang/Runnable;Ljava/lang/Object;J)V','removeCallbacks(ILjava/lang/Runnable;Ljava/lang/Object;)V','getFrameTimeNanos()J','getFrameTime()J','getFrameIntervalNanos()J'])keys.add(CHOREOGRAPHER+'->'+signature);
const floatView=new DataView(new ArrayBuffer(4));const floatBits=value=>{floatView.setFloat32(0,value,true);return floatView.getInt32(0,true);};
for(const signature of ['getFrameDelay()J','setFrameDelay(J)V'])keys.add(CHOREOGRAPHER+'->'+signature);
const error=message=>{throw new APKError(message,{kind:'window-frame-unsupported'});};

// The host tasks this host posts to the main queue, by kind (src/snapshot-kinds.js): a frame of the 60 Hz clock, a View.post Runnable.
defineClosureKind('window frame',(runtime,{when})=>()=>runtime.platform.viewWindowHost.runFrame(runtime,when));
defineClosureKind('window view callback',(runtime,{callback})=>()=>{runtime.record('WINDOW Runnable callback [web event queue]');runtime.dispatch({owner:RUNNABLE,name:'run',signature:'()V',parameters:[],result:'V'},[callback],'virtual');});
/** Explicit web-device window identity and bounded, asynchronous 60Hz frame clock. */
export function createViewWindowHost(platform){
 // Choreographer.sFrameDelay is a legacy animation setting, not the VSYNC interval.
 // The host's state is one object (`state`, on the host), so that a snapshot sees it (docs/SNAPSHOT-RESTORE.md stage 4): what a closure's own variables held is invisible to any walk.
 let frameInterval=1000/60, vsyncPhase=0, vsyncLocked=false;
 const nextVsync=(afterMs)=>{ if(!vsyncLocked)return Math.ceil((afterMs+0.000001)/frameInterval)*frameInterval; const k=Math.ceil((afterMs-vsyncPhase+0.000001)/frameInterval); return vsyncPhase+k*frameInterval; };
 const latestVsync=(nowMs)=>{ if(!vsyncLocked)return Math.floor(nowMs/frameInterval)*frameInterval; const k=Math.floor((nowMs-vsyncPhase)/frameInterval); return vsyncPhase+k*frameInterval; };
 const pendingViews=gcRoot(new Map()), pendingFrames=gcRoot([]), tokens=gcRoot(new Map());const S={legacyFrameDelay:10n,framesRun:0,traversalsRun:0,callbacksRun:0,display:null,choreographer:null,handler:null,frameTime:null,lastFrameMs:0,currentPhase:-1,pendingViewCount:0,focusDepth:0,inTouchMode:true,focusQueryNodes:0};
 const focusedWindows=gcRoot(new Map()),focusQueryStack=new Set(); /* config_defaultInTouchMode is true on a touchscreen device: a window starts in touch mode and leaves it on a key press */
 const rootOf=(runtime,receiver)=>{let current=receiver;const seen=new Set();while(runtime.object(current).parent){if(seen.has(current.ref)||seen.size>=4096)error('Cyclic/excessive View window hierarchy');seen.add(current.ref);current=runtime.object(current).parent;}return current;};
 const frameOf=(runtime,receiver)=>{const root=rootOf(runtime,receiver);const context=runtime.object(receiver).context;return platform.allFrames().find(frame=>same(frame.root,root)||frame.window&&same(runtime.object(frame.window).decor,root)||same(frame.activity,context))||null;};
 // Focus belongs to a window (ViewRootImpl): a view tree added through WindowManager (a PopupWindow, a Dialog decor) has its own focused view, whatever Context its views were built with
 const focusKey=(runtime,receiver)=>{const root=rootOf(runtime,receiver);return runtime.object(root).surfaceRecord?.attached?root.ref:frameOf(runtime,receiver)?.activity.ref??root.ref;};
 const isFocusable=(runtime,receiver)=>{const view=runtime.object(receiver),mode=view.focusableMode;if(mode!==undefined&&mode!==16)return mode===1;return runtime.isSubtype(view.type,'Landroid/widget/EditText;')||runtime.isSubtype(view.type,'Landroid/widget/Button;')||!!view.listener||!!view.clickable;};
 const inTouchFocusable=(runtime,receiver)=>runtime.object(receiver).focusableInTouchMode??runtime.isSubtype(runtime.object(receiver).type,'Landroid/widget/EditText;');
 const findFocus=(runtime,receiver)=>{const pending=[receiver],seen=new Set();while(pending.length){const value=pending.shift(),view=runtime.object(value);if(seen.has(view.id)||seen.size>=4096)error('Cyclic/excessive focus hierarchy');seen.add(view.id);if(view.focused)return value;pending.unshift(...(view.children??[]));}return null;};
 const hasFocusable=(runtime,receiver,explicit)=>{
  if(!focusQueryStack.size)S.focusQueryNodes=0;if(focusQueryStack.has(receiver.ref)||++S.focusQueryNodes>4096)error('Cyclic/excessive focusable hierarchy');focusQueryStack.add(receiver.ref);
  try{const view=runtime.object(receiver),group=runtime.isSubtype(view.type,'Landroid/view/ViewGroup;');if((view.visibility??0)!==0||!group&&view.enabled===false)return 0;
   if(!group&&!inTouchFocusable(runtime,receiver)){let parent=view.parent,seen=new Set();while(parent){if(seen.has(parent.ref)||seen.size>=4096)error('Cyclic focus ancestor hierarchy');seen.add(parent.ref);const ancestor=runtime.object(parent);if(ancestor.touchscreenBlocksFocus&&(inTouchFocusable(runtime,parent)||(ancestor.descendantFocusability??0x20000)!==0x40000))return 0;parent=ancestor.parent;}}
   const target=Number(platform.manifest?.usesSdk?.targetSdkVersion??platform.manifest?.usesSdk?.minSdkVersion??1),allowAuto=!explicit&&target>=26;
   const mode=view.focusableMode??(runtime.isSubtype(view.type,'Landroid/widget/EditText;')||runtime.isSubtype(view.type,'Landroid/widget/Button;')?1:16);
   if((allowAuto||mode!==16)&&isFocusable(runtime,receiver))return 1;
   if(group&&(view.descendantFocusability??0x20000)!==0x60000){const name=explicit?'hasExplicitFocusable':'hasFocusable';for(const child of view.children??[])if(runtime.dispatch({owner:runtime.object(child).type,name,parameters:[],result:'Z',signature:'()Z'},[child],'virtual'))return 1;}
   return 0;
  }finally{focusQueryStack.delete(receiver.ref);}
 };
 const notifyFocus=(runtime,receiver,focused,direction=130,rect=null)=>runtime.dispatch({owner:runtime.object(receiver).type,name:'onFocusChanged',signature:'(ZILandroid/graphics/Rect;)V',parameters:['Z','I','Landroid/graphics/Rect;'],result:'V'},[receiver,focused?1:0,direction,rect],'virtual');
 const clearFocus=(runtime,receiver)=>{const focused=findFocus(runtime,receiver);if(!focused)return;runtime.object(focused).focused=false;for(const [key,value]of focusedWindows)if(same(value,focused))focusedWindows.delete(key);notifyFocus(runtime,focused,false);};
 const requestFocus=(runtime,receiver,direction=130,rect=null)=>{
  if(++S.focusDepth>32){S.focusDepth--;error('Reentrant focus transition limit exceeded');}
  try{const view=runtime.object(receiver);if((view.visibility??0)!==0)return 0;
   const own=()=>{if(!isFocusable(runtime,receiver)||view.enabled===false||S.inTouchMode&&!inTouchFocusable(runtime,receiver))return 0;
    const key=focusKey(runtime,receiver),old=focusedWindows.get(key);if(view.focused){focusedWindows.set(key,receiver);return 1;}
    if(old&&!same(old,receiver)){runtime.object(old).focused=false;focusedWindows.delete(key);notifyFocus(runtime,old,false,direction,rect);if(focusedWindows.has(key))return view.focused?1:0;}
    focusedWindows.set(key,receiver);view.focused=true;
    // View.handleFocusGainInternal: mParent.requestChildFocus(this, this) before onFocusChanged -- a scrolling parent (HorizontalScrollView, ScrollView) brings the focused view into view
    if(view.parent&&runtime.isSubtype(runtime.object(view.parent).type,'Landroid/view/ViewGroup;'))runtime.dispatch({owner:'Landroid/view/ViewGroup;',name:'requestChildFocus',signature:'(Landroid/view/View;Landroid/view/View;)V',parameters:['Landroid/view/View;','Landroid/view/View;'],result:'V'},[view.parent,receiver,receiver],'virtual');
    notifyFocus(runtime,receiver,true,direction,rect);return view.focused?1:0;};
   const children=()=>runtime.isSubtype(view.type,'Landroid/view/ViewGroup;')&&runtime.dispatch({owner:'Landroid/view/ViewGroup;',name:'onRequestFocusInDescendants',signature:'(ILandroid/graphics/Rect;)Z',parameters:['I','Landroid/graphics/Rect;'],result:'Z'},[receiver,direction,rect],'virtual')?1:0;
   const descendants=view.descendantFocusability??0x20000;
   if(descendants===0x60000)return own();if(descendants===0x40000)return children()||own();return own()||children();
  }finally{S.focusDepth--;}
 };
 const isAttached=(runtime,receiver)=>{const view=runtime.object(receiver);if(view.attached)return true;const frame=frameOf(runtime,receiver);if(!frame?.window||!frame.root)return false;const window=runtime.object(frame.window);return (same(receiver,window.decor)||same(receiver,window.content))&&!!runtime.object(frame.root).attached;};
 const windowToken=(runtime,receiver)=>{if(!isAttached(runtime,receiver))return null;ephemeronMap(runtime,tokens);const frame=frameOf(runtime,receiver),key=frame?.activity.ref??rootOf(runtime,receiver).ref;
  if(!tokens.has(key)){const value=runtime.makeObject(TOKEN);runtime.object(value).windowOwner=frame?.activity??rootOf(runtime,receiver);tokens.set(key,value);}return tokens.get(key);};
 const mainHandler=runtime=>platform.looperHost.mainHandler(runtime);
 const schedule=(runtime,when,task,metadata={})=>{const event={when,sequence:++platform.eventSequence,front:false,platformTask:task,...metadata},now=platform.clock.now();/* a Message of the main Looper's MessageQueue (looper-host.js); frame work and Choreographer callbacks are asynchronous, as in ViewRootImpl/Choreographer, so they pass sync barriers */platform.looperHost.postAt(runtime,event,when<=now?Math.floor(now):Math.ceil(when),{asynchronous:metadata.windowFrameTime!==undefined||metadata.windowCallback?.onAnimation===true});return event;};
 const run=(runtime,callback)=>runtime.dispatch({owner:RUNNABLE,name:'run',signature:'()V',parameters:[],result:'V'},[callback],'virtual');
 const enqueueView=(runtime,receiver,callback,delay,onAnimation)=>{
  if(nullish(callback))runtime.throwJava('Ljava/lang/NullPointerException;','View.post requires Runnable');runtime.object(callback);
  const record={receiver,callback,delay:Math.max(0,Number(delay)),onAnimation};if(!Number.isFinite(record.delay)||record.delay>2147483647)error('View callback delay exceeds web clock range');
  if(!isAttached(runtime,receiver)){const list=pendingViews.get(receiver.ref)??[];if(S.pendingViewCount>=1024)error('Aggregate detached View callback queue exceeds1024');list.push(record);S.pendingViewCount++;pendingViews.set(receiver.ref,list);return;}
  const now=platform.clock.now(),when=onAnimation?nextVsync(Math.max(now,S.lastFrameMs)+record.delay):now+record.delay;
  schedule(runtime,when,closure(runtime,'window view callback',{callback}),{windowCallback:record,roots:[callback]});
 };
 const ensureFrameEvent=(runtime,when)=>{
  // One queue task per frame lets callbacks posted while dispatching wait until a later frame.
  for(const event of platform.looperHost.pendingEvents())if(event.windowFrameTime===when)return;
  schedule(runtime,when,closure(runtime,'window frame',{when},()=>runFrame(runtime,when)),{windowFrameTime:when,roots:[]});   // this host's frame (a host made apart from the platform's, as tests do, runs its own); a restore makes it again by its kind, the platform's
 };
 // one frame of the 60 Hz clock: the frame event's body (a Message of the main queue, made again from its `when` by a restored process)
 const runFrame=(runtime,when)=>{
   const vsync=Math.max(when,latestVsync(platform.clock.now()));/* Choreographer skips frames it was too late for: the frame time is the latest vsync not after now */platform.framesSkipped=(platform.framesSkipped??0)+Math.max(0,Math.round((vsync-when)/frameInterval));/* vsyncs this frame was too late for */if(S.lastFrameMs>0&&vsync-S.lastFrameMs<frameInterval*1.5)platform.framesConsecutive=(platform.framesConsecutive??0)+1;/* frames one vsync after the previous: the animation ran at the full rate there */S.lastFrameMs=vsync;platform.lastFrameMs=vsync;S.frameTime=BigInt(Math.round(vsync*1000000));runtime.record(`FRAME ${S.frameTime} [explicit60HzwebVMclock]`);S.framesRun++;
   let animationClockLocked=false;
   const animationClock=(name,parameters,values)=>runtime.dispatch({owner:'Landroid/view/animation/AnimationUtils;',name,parameters,result:'V',signature:`(${parameters.join('')})V`},runtime.argumentWords(parameters,values),'static');
   try{if(runtime.dex.bootClasses?.has('Landroid/view/animation/AnimationUtils;')){animationClock('lockAnimationClock',['J'],[S.frameTime/1000000n]);animationClockLocked=true;}for(S.currentPhase=0;S.currentPhase<=4;S.currentPhase++){const due=pendingFrames.filter(x=>x.when<=when&&x.phase===S.currentPhase);for(const item of due)pendingFrames.splice(pendingFrames.indexOf(item),1);
    // Choreographer.doCallbacks: the due callbacks are extracted before any of them runs (a callback removed meanwhile still runs). Extracted, they are referenced only by this JavaScript local, so the batch is rooted while it runs: a collection at a safepoint inside the first doFrame would otherwise free the callbacks still waiting.
    runtime.hostRoots.push(due);
    try{for(const item of due){S.callbacksRun++;runtime.record(`FRAME callback phase=${S.currentPhase}`);if(item.js)item.js(runtime,vsync);else if(item.runnable)run(runtime,item.callback);else runtime.dispatch({owner:CALLBACK,name:'doFrame',signature:'(J)V',parameters:['J'],result:'V'},runtime.argumentWords(['J'],[S.frameTime],{receiver:item.callback}),'virtual');}}
    finally{runtime.hostRoots.pop();}
   }}finally{try{if(animationClockLocked)animationClock('unlockAnimationClock',[],[]);}finally{S.frameTime=null;S.currentPhase=-1;}}
 };
 const planFrame=(runtime,callback,delay,{phase=1,token=null,runnable=false}={})=>{
  if(nullish(callback))runtime.throwJava('Ljava/lang/NullPointerException;','Frame callback is null');runtime.object(callback);
  const amount=Math.max(0,Number(delay));if(!Number.isFinite(amount)||amount>2147483647)error('Frame delay exceeds web clock range');
  if(pendingFrames.length>=1024)error('Frame callback limit exceeded');
  const now=platform.clock.now(),sameFrame=S.frameTime!==null&&runnable&&phase>S.currentPhase&&amount===0;
  const when=sameFrame?S.lastFrameMs:nextVsync(Math.max(now,S.lastFrameMs)+amount);
  const entry={callback,token,runnable,phase,when};pendingFrames.push(entry);
  if(sameFrame)return;
  ensureFrameEvent(runtime,when);
 };
 /** A JS callback run in the next frame's traversal phase (RenderThread animators): `fn(runtime, frameTimeMs)`. */
 const planJsFrame=(runtime,fn,phase=3)=>{ if(pendingFrames.length>=1024)error('Frame callback limit exceeded'); const when=nextVsync(Math.max(platform.clock.now(),S.lastFrameMs)); pendingFrames.push({js:fn,callback:null,token:null,runnable:false,phase,when}); ensureFrameEvent(runtime,when); };
 /** Phase-locks Choreographer to the page's real requestAnimationFrame vsync and display refresh interval (no-op when not called, preserving deterministic 60 Hz clocks in tests). */
 const syncVsync=(vsyncAtEpochMs,refreshMs)=>{
  if(Number.isFinite(refreshMs)&&refreshMs>=6.5&&refreshMs<=20)frameInterval=refreshMs;
  if(Number.isFinite(vsyncAtEpochMs)){
   const nowEpoch=(globalThis.performance?.timeOrigin??0)+(globalThis.performance?.now?.()??0);
   const nowClock=platform.clock.now();
   // Target ~2 ms ahead of the display's rAF so frames arrive right before composite rather than beating against it.
   const rawPhase=((vsyncAtEpochMs-nowEpoch)+nowClock-2)%frameInterval;
   vsyncPhase=rawPhase<0?rawPhase+frameInterval:rawPhase;
   vsyncLocked=true;
  }
 };
 return { runFrame, planJsFrame, syncVsync, noteTraversalCommitted: () => { S.traversalsRun = (S.traversalsRun || 0) + 1; }, framesPending: () => pendingFrames.length, frameState: () => ({ framesRun: S.framesRun, traversalsRun: S.traversalsRun || 0, framesCommitted: S.framesRun + (S.traversalsRun || 0), callbacksRun: S.callbacksRun, pendingFrames: pendingFrames.length, nextFrameAt: pendingFrames.reduce((min, x) => Math.min(min, x.when), Infinity), lastFrameMs: S.lastFrameMs, detachedCallbacks: S.pendingViewCount, frameInterval }), state: Object.assign(S, { pendingViews, pendingFrames, tokens, focusedWindows }), [GC_ROOTS](visit) { visit(S.display); visit(S.choreographer); visit(S.handler); },
  supports:key=>keys.has(key),
  interfaces:type=>type===TOKEN?['Landroid/os/IBinder;']:[],
  parent:type=>type===TOKEN||type===DISPLAY?'Ljava/lang/Object;':null,
  /** ViewGroup.removeViewInternal / window removal: the focused descendant is un-focused BEFORE the subtree is detached (callbacks still see an attached hierarchy). */
  unfocusSubtree(runtime,receiver){clearFocus(runtime,receiver);},
  afterAttach(runtime,receiver,attached){if(attached){if(runtime.object(receiver).focused)focusedWindows.set(focusKey(runtime,receiver),receiver);let value=receiver;const seen=new Set();while(value){if(seen.has(value.ref)||seen.size>=4096)error('Cyclic View callback attachment hierarchy');seen.add(value.ref);const pending=pendingViews.get(value.ref)||[];pendingViews.delete(value.ref);S.pendingViewCount-=pending.length;for(const item of pending)enqueueView(runtime,value,item.callback,item.delay,item.onAnimation);value=runtime.object(value).parent;}}else clearFocus(runtime,receiver);},
  invoke(runtime,method,args){const name=method.name,receiver=args[0];
   if(method.owner===VIEW&&name==='generateViewId'){
    // AOSP View's process-wide 24-bit ID space; this VM has one Java thread.
    const value=platform.nextGeneratedViewId??1;platform.nextGeneratedViewId=value===0x00ffffff?1:value+1;return value;
   }


   if(method.owner===CHOREOGRAPHER){
    if(name==='getFrameDelay')return S.legacyFrameDelay;
    if(name==='setFrameDelay'){S.legacyFrameDelay=BigInt.asIntN(64,BigInt(args[0]));return;}
    if(name==='getInstance')return S.choreographer??=runtime.makeObject(CHOREOGRAPHER);
    runtime.object(receiver);
    if(name==='getFrameIntervalNanos')return BigInt(Math.round(frameInterval*1000000));
    if(name==='getFrameTimeNanos'||name==='getFrameTime'){if(S.frameTime===null)runtime.throwJava('Ljava/lang/IllegalStateException;','Must only be called as part of a frame callback');return name==='getFrameTime'?S.frameTime/1000000n:S.frameTime;}
    if(name==='removeFrameCallback'){for(let i=pendingFrames.length-1;i>=0;i--)if(!pendingFrames[i].runnable&&same(pendingFrames[i].callback,args[1]))pendingFrames.splice(i,1);return;}
    if(name==='removeCallbacks'){const phase=args[1];if(phase<0||phase>4)runtime.throwJava('Ljava/lang/IllegalArgumentException;','Invalid callback phase');for(let i=pendingFrames.length-1;i>=0;i--){const item=pendingFrames[i];if(item.runnable&&item.phase===phase&&(nullish(args[2])||same(item.callback,args[2]))&&(nullish(args[3])||same(item.token,args[3])||item.token===args[3]))pendingFrames.splice(i,1);}return;}
    if(name.startsWith('postFrameCallback'))return planFrame(runtime,args[1],args[2]??0n);
    if(name.startsWith('postCallback')){if(args[1]<0||args[1]>4)runtime.throwJava('Ljava/lang/IllegalArgumentException;','Invalid callback phase');return planFrame(runtime,args[2],args[4]??0n,{phase:args[1],token:args[3],runnable:true});}
    error(`Unsupported Choreographer operation ${name}`);
   }
   const view=runtime.object(receiver);
   if(name==='findOnBackInvokedDispatcher'){const frame=frameOf(runtime,receiver);return frame?platform.backDispatcher.forOwner(runtime,frame.activity):null;}   // View.findOnBackInvokedDispatcher: the dispatcher of the window the View is attached to, null when detached
   if(name==='isHardwareAccelerated')return platform.hardwareWindow===false?0:1;   // as a device's windows since Android 4: the View tree records through RecordingCanvas into RenderNodes (updateDisplayList) and the lab replays the display lists, on the GPU or the CPU; a Canvas over a Bitmap is still software
   if(name==='getDisplay'){if(!isAttached(runtime,receiver))return null;return platform.displayHost.get(runtime);}
   if(name==='isInTouchMode')return isAttached(runtime,receiver)&&S.inTouchMode?1:0;
   if(name==='hasFocusable'||name==='hasExplicitFocusable')return hasFocusable(runtime,receiver,name==='hasExplicitFocusable');
   if(name==='getFocusedChild'){for(const child of view.children??[])if(findFocus(runtime,child))return child;return null;}
   if(name==='isFocused')return view.focused?1:0;
   if(name==='hasFocus')return findFocus(runtime,receiver)?1:0;
   if(name==='findFocus')return findFocus(runtime,receiver);
   if(name==='clearFocus'){clearFocus(runtime,receiver);return;}
   if(name==='requestFocus'||name==='requestFocusFromTouch'){if(name==='requestFocusFromTouch')S.inTouchMode=false;const direction=args[1]??130;if(![1,2,17,33,66,130].includes(direction))runtime.throwJava('Ljava/lang/IllegalArgumentException;','Invalid focus direction');return requestFocus(runtime,receiver,direction,args[2]??null);}
   if(name==='isFocusable')return isFocusable(runtime,receiver)?1:0;
   if(name==='isFocusableInTouchMode')return inTouchFocusable(runtime,receiver)?1:0;
   if(name==='setFocusable'){const mode=method.parameters[0]==='Z'?(args[1]?1:0):args[1];if(![0,1,16].includes(mode))runtime.throwJava('Ljava/lang/IllegalArgumentException;','Invalid focusability');view.focusableMode=mode;if(!isFocusable(runtime,receiver))clearFocus(runtime,receiver);return;}
   if(name==='setFocusableInTouchMode'){view.focusableInTouchMode=!!args[1];if(args[1])view.focusableMode=1;return;}
   if(name==='setOnFocusChangeListener'){view.focusChangeListener=args[1];return;}
   if(name==='getOnFocusChangeListener')return view.focusChangeListener??null;
   if(name==='setDescendantFocusability'){if(![0x20000,0x40000,0x60000].includes(args[1]))runtime.throwJava('Ljava/lang/IllegalArgumentException;','Invalid descendant focusability');view.descendantFocusability=args[1];return;}
   if(name==='getDescendantFocusability')return view.descendantFocusability??0x20000;
   if(name==='onFocusChanged'){view.focused=!!args[1];platform.inputMethodService?.viewFocusChanged(runtime,receiver,!!args[1]);view.lastFocusDirection=args[2];view.previousFocusRect=args[3];if(!nullish(view.focusChangeListener))runtime.dispatch({owner:runtime.object(view.focusChangeListener).type,name:'onFocusChange',signature:'(Landroid/view/View;Z)V',parameters:[VIEW,'Z'],result:'V'},[view.focusChangeListener,receiver,args[1]],'virtual');return;}
   if(name==='getRootView')return rootOf(runtime,receiver);
   if(name==='isAttachedToWindow')return isAttached(runtime,receiver)?1:0;
   if(name==='getWindowToken'||name==='getApplicationWindowToken')return windowToken(runtime,receiver);
   if(name==='getWindowVisibility'){const frame=frameOf(runtime,receiver);return !isAttached(runtime,receiver)||frame?.finished||frame?.destroyed||frame&&frame.lifecycleStage<3?8:0;}
   if(name==='hasWindowFocus'){const frame=frameOf(runtime,receiver);return isAttached(runtime,receiver)&&(!frame||same(frame.activity,runtime.activity)&&frame.lifecycleStage===4)?1:0;}
   if(name==='getHandler')return isAttached(runtime,receiver)?mainHandler(runtime):null;
   if(name==='removeCallbacks'){
    if(nullish(args[1]))return 0;
    const match=item=>same(item.receiver,receiver)&&same(item.callback,args[1]);
    const before=pendingViews.get(receiver.ref)||[],after=before.filter(item=>!match(item));S.pendingViewCount-=before.length-after.length;
    if(after.length)pendingViews.set(receiver.ref,after);else pendingViews.delete(receiver.ref);
    platform.cancelEvents(runtime,event=>event.windowCallback&&match(event.windowCallback));return 1;
   }
   if(name.startsWith('post')){enqueueView(runtime,receiver,args[1],args[2]??0n,name.startsWith('postOnAnimation'));return name==='post'||name==='postDelayed'?1:undefined;}
   error(`Unsupported View window operation ${name}`);
  }
 };
}
