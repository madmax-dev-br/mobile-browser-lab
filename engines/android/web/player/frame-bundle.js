const __G = globalThis.__apkBundle ??= { mods: Object.create(null), cache: Object.create(null), chunks: Object.create(null) };
const __base = import.meta.url;
const __def = __G.def ??= (e, map) => {
  const d = Object.create(null);
  for (const k in map) d[k] = { enumerable: true, configurable: true, get: map[k] };
  Object.defineProperties(e, d);
};
const __r = __G.req ??= id => {
  let e = __G.cache[id];
  if (e) return e;
  const entry = __G.mods[id];
  if (!entry) throw new Error('Bundle missing module: ' + id);
  e = __G.cache[id] = Object.create(null);
  entry[0](e, __r, { url: entry[1] });
  return e;
};
const __imp = __G.imp ??= (chunkRel, id) => {
  if (__G.mods[id]) return Promise.resolve(__r(id));
  const href = new URL(chunkRel, __base).href;
  return (__G.chunks[href] ??= import(href)).then(() => __r(id));
};
const __reg = __G.reg ??= list => { for (const id in list) if (!__G.mods[id]) __G.mods[id] = list[id]; };
__reg({
"player/frame.js": [(__e, __r, __m) => {

const { APKWorkerClient } = __r("apk-worker-client.js");
const { createDeviceView, createViewState } = __r("device-view.js");
const { createGlSurfaces } = __r("gl-surfaces.js");
const { sanitizeSettings } = __r("device-settings.js");
const { createFrameController } = __r("player/frame-controller.js");
const { validateHostMessage, envelope, REVISION, CAPABILITIES } = __r("player/protocol.js");
const { createPluginHost } = __r("plugin-host.js");
const { captureImage } = __r("screen-capture.js");
const { layoutBoundsRects, drawLayoutBounds } = __r("layout-bounds.js");
const { PERMISSION_ICONS } = __r("permissions-panel.js");
const { createSandboxedWorkerFactory } = __r("player/plugin-sandbox.js");
const parentOrigin=new URLSearchParams(location.search).get('parent');
const $=id=>document.getElementById(id)??(frameStub[id]??=Object.assign(document.createElement('div'),{id}));
const frameStub={};
const status=message=>{const element=document.getElementById('player-status');if(!element)return;element.textContent=message||'';element.hidden=!message;};
const state={mode:'apk',runtime:null,inventory:null,apkRunning:false,canGoBack:false,busy:false,operation:0,lastAPKError:null,...createViewState()};
const query=new URLSearchParams(location.search);
const deviceState={settings:sanitizeSettings({}),clockTimer:null,pointerClicks:query.get('pointerClicks')==='real'?true:query.get('pointerClicks')==='semantic'?false:undefined,maxScale:query.get('scale')==='actual'?1:4,stagePadding:8,motionRaster:query.get('raster')!=='full'};
const vm=new APKWorkerClient();
const glSurfaces=createGlSurfaces();
vm.onGlFrame=frame=>glSurfaces.frame(frame);
vm.prewarm?.();
let lastReport='';
document.getElementById('player-error-copy')?.addEventListener('click',async event=>{
const button=event.currentTarget,pre=document.getElementById('player-error-report');let copied=false;
try{await navigator.clipboard.writeText(lastReport);copied=true;}catch{}
if(!copied){pre.textContent=lastReport;pre.hidden=false;const range=document.createRange();range.selectNodeContents(pre);const selection=getSelection();selection.removeAllRanges();selection.addRange(range);try{copied=document.execCommand('copy');}catch{}}
button.textContent=copied?'Diagnostics copied':'Selected: copy with Ctrl/Cmd+C';
setTimeout(()=>{button.textContent='Copy diagnostics';},2500);
});
const post=message=>{if(window.parent!==window&&parentOrigin)window.parent.postMessage(message,parentOrigin);};
const getHost=id=>state.viewElements.get(String(id))??null;
function redrawLayoutBounds(snapshot,settings){
const canvas=document.getElementById('layout-bounds-canvas');if(!canvas)return;
vm.syncLayoutBounds(!!settings?.layoutBounds);
const on=!!settings?.layoutBounds&&!!snapshot;canvas.hidden=!on;if(!on)return;
const screen=document.getElementById('android-screen'),frame=deviceState.bars?.contentFrame,width=screen?.clientWidth||deviceState.bars?.widthDp||411,height=screen?.clientHeight||deviceState.bars?.heightDp||914;
drawLayoutBounds(canvas,layoutBoundsRects(snapshot,{origin:{x:frame?.left??0,y:frame?.top??0}}),width,height,{density:snapshot.density??1});
}
const shortPermission=name=>String(name).replace(/^android\.permission\./,'').replace(/^com\.android\./,'');
function permissionDialog(request){
return new Promise(resolve=>{
const scrim=document.getElementById('permission-dialog');if(!scrim||!request.dialogs.length){resolve(null);return;}
const content=$('android-content'),layer=$('android-window-layer'),before={content:content.inert,layer:layer.inert},focusBack=document.activeElement,answers=[];
content.inert=true;layer.inert=true;
const button=id=>document.getElementById(id);
const close=value=>{scrim.hidden=true;scrim.onkeydown=null;for(const id of['perm-allow','perm-once','perm-deny'])if(button(id))button(id).onclick=null;content.inert=before.content;layer.inert=before.layer;try{focusBack?.focus?.();}catch{}resolve(value);};
const show=index=>{
const dialog=request.dialogs[index];
scrim.classList.toggle('dark',!!deviceState.settings.darkTheme);
button('perm-question').textContent=dialog.question;button('perm-detail').textContent=dialog.permissions.map(shortPermission).join(', ');
button('perm-icon').innerHTML=`<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${PERMISSION_ICONS[dialog.group]??PERMISSION_ICONS.OTHER}"/></svg>`;
button('perm-allow').textContent=dialog.oneTime?'While using the app':'Allow';button('perm-once').hidden=!dialog.oneTime;
const answer=choice=>{answers.push(choice);if(index+1<request.dialogs.length)show(index+1);else close(answers);};
button('perm-allow').onclick=()=>answer('allow');button('perm-once').onclick=()=>answer('once');button('perm-deny').onclick=()=>answer('deny');
scrim.onkeydown=event=>{
if(event.key==='Escape'){event.preventDefault();close(null);return;}
if(event.key!=='Tab')return;
const buttons=['perm-allow','perm-once','perm-deny'].map(button).filter(item=>item&&!item.hidden),first=buttons[0],last=buttons.at(-1);
if(event.shiftKey&&document.activeElement===first){event.preventDefault();last.focus();}else if(!event.shiftKey&&document.activeElement===last){event.preventDefault();first.focus();}
};
scrim.hidden=false;button('perm-allow').focus();
};
show(0);
});
}
let sandboxedWorkers=null;
const pluginHostFactory=callbacks=>createPluginHost({...callbacks,vm,createWorker:name=>(sandboxedWorkers??=createSandboxedWorkerFactory())(name),captureImage:request=>captureImage({...request,getHost})});
const controller=createFrameController({vm,state,deviceState,post,createPluginHost:pluginHostFactory,captureImage:request=>captureImage({...request,getHost}),hooks:{
rendered:redrawLayoutBounds,
permissionDialog,
error(info){
lastReport=info.report??info.message;
document.getElementById('player-error-title').textContent=info.kind;document.getElementById('player-error-message').textContent=info.cause??info.message;
document.getElementById('player-error-report').hidden=true;document.getElementById('player-error-copy').textContent='Copy diagnostics';
document.getElementById('player-error').hidden=false;status('');
},
cleared(){document.getElementById('player-error').hidden=true;status('Loading the APK…');},
stopped(){document.getElementById('android-device').hidden=true;status('The VM is stopped. Restart opens the app again.');},
interrupted(){$('android-content').inert=true;$('android-window-layer').inert=true;},
settingsChanged(){view.updateSystemBarIcons();},
destroyed(){document.getElementById('android-device').hidden=true;status('');},
}});
const view=createDeviceView({$,state,deviceState,hideError(){document.getElementById('player-error').hidden=true;},appendTrace(){},updateTrace(){},notifyParent(){},
reportAPKError:(error,title)=>controller.operations.reportAPKError(error,title),beginOperation:()=>controller.operations.beginOperation(),finishOperation:token=>controller.operations.finishOperation(token),
clickView:id=>controller.operations.clickView(id),
hooks:{glSurface:(element,info)=>glSurfaces.bind(element,info),navigationChanged:value=>controller.operations.navigationChanged(value),closed:snapshot=>{status('Activity stack is empty.');controller.operations.closed(snapshot);},rendered:snapshot=>{status('');lastPendingDelay=snapshot.pendingEventDelay??null;lastHealth=snapshot.vmHealth;lastRenderAt=performance.now();lastReduced=snapshot.rasterReduced===true;controller.operations.snapshotRendered(snapshot);}}});
controller.attach(view);view.bindVM(vm);
document.querySelector('.sysbar-back')?.addEventListener('click',()=>controller.handle({type:'back'}));
document.querySelector('.sysbar-home')?.addEventListener('click',()=>controller.handle({type:'home'}));
document.querySelector('.sysbar-recents')?.addEventListener('click',()=>controller.handle({type:'resume-task'}));
let lastPendingDelay=null,lastRenderAt=0,lastHealth=null,lastReduced=false;
if(typeof ResizeObserver!=='undefined')new ResizeObserver(()=>{if(deviceState.bars)view.fitDevice(deviceState.bars.widthDp,deviceState.bars.heightDp);}).observe(document.getElementById('preview-stage'));
window.addEventListener('message',event=>{
if(event.source!==window.parent||!parentOrigin||event.origin!==parentOrigin)return;
const result=validateHostMessage(event.data);
if(!result.ok){post(envelope('error',{kind:'protocol',message:result.error,phase:'message',frontier:null}));return;}
if(result.message.type==='init')status('Loading the APK…');
controller.handle(result.message);
});
document.addEventListener?.('visibilitychange',()=>{if(document.visibilityState==='hidden')vm.flushAppData();});globalThis.addEventListener?.('pagehide',()=>vm.flushAppData());
if(!parentOrigin||parentOrigin==='null')status('Missing or opaque ?parent= origin: this frame only runs inside <apk-player>.');
else post(envelope('hello',{revision:REVISION,capabilities:[...CAPABILITIES]}));
window.__apkPlayer={debugRequest:(type,payload)=>vm.request(type,payload,{timeoutMs:300000}),inputsDrained:()=>!state.busy&&!controller.inflight&&!state.pendingClicks&&!state.inputPromise&&!state.inputInFlight&&!state.composeInFlight&&!state.pointerInFlight&&!state.pendingInputs.size&&!state.pendingFocus.length&&!state.pendingComposeActions.length&&!state.pendingScrolls.size&&!state.pendingPointers.length&&!state.pendingScrollBys.size,idle:()=>!lastReduced&&(lastPendingDelay===null||performance.now()-lastRenderAt>=Math.min(lastPendingDelay+40,120))&&!view.runtimeFrames.vmBusy&&!state.busy&&!controller.inflight&&!state.pendingClicks&&!state.inputPromise&&!state.inputInFlight&&!state.pendingInputs.size&&!state.pendingFocus.length&&!state.pendingComposeActions.length&&!state.pendingScrolls.size&&!state.pendingPointers.length&&!state.pendingScrollBys.size&&!state.composeInFlight&&!view.runtimeFrames.requested&&!view.runtimeFrames.pending,running:()=>state.apkRunning,debug:()=>({pendingClicks:state.pendingClicks??0,inputPending:!!state.inputPromise,rasterReduced:lastReduced,reducedDrawn:view.runtimeFrames.reducedDrawn,droppedCount:controller.dropped.length,dropped:controller.dropped.slice(-3),health:lastHealth,vmBusy:view.runtimeFrames.vmBusy,sinceRender:Math.round(performance.now()-lastRenderAt),rendered:view.runtimeFrames.rendered,coalesced:view.runtimeFrames.coalesced,drawMs:view.runtimeFrames.drawMs,semanticsMs:view.runtimeFrames.semanticsMs,putMs:view.runtimeFrames.putMs,frameLog:view.runtimeFrames.log,drawLog:view.runtimeFrames.drawn,pendingDelay:lastPendingDelay,frames:{requested:view.runtimeFrames.requested,pending:!!view.runtimeFrames.pending},pendingPointers:state.pendingPointers.length,pointerInFlight:state.pointerInFlight??null,pointerLog:state.pointerLog??[],busy:state.busy,lastError:state.lastAPKError?String(state.lastAPKError.error?.message).slice(0,300):null})};

}, new URL("./frame.js?v=c69b9d5d6e0e", __base).href],
"apk-worker-client.js": [(__e, __r, __m) => {
__def(__e, { APKWorkerClient: () => APKWorkerClient });
const { createWebAudioPlayer } = __r("web-audio-player.js");
const { createRasterReceiver } = __r("raster-cache.js");
const { sanitizePower, DEFAULT_POWER } = __r("plugin-power.js");
const { createDebugChannelBuffer, sendDebugCommand } = __r("debug-channel.js");
const INPUT_SIGNAL_TYPES=new Set(['pointer','click','press','input','check','scroll','scrollby','compose-action','ime','focus','action-item','back']);
class APKWorkerClient{
constructor({workerURL=new URL('./runtime/apk-worker-boot.js?v=c69b9d5d6e0e',__m.url),workerFactory,loadTimeoutMs=120000,eventTimeoutMs=45000}={}){
this.workerURL=workerURL;
this.customFactory=typeof workerFactory==='function';
this.workerFactory=workerFactory||((url)=>{
if(typeof Worker==='undefined')throw new Error('Web Workers are not available in this browser. Use a browser that supports module Workers; the APK will not be processed on the main thread.');
return new Worker(url,{type:'module',name:'apk-dex-vm'});
});
this.loadTimeoutMs=loadTimeoutMs;this.eventTimeoutMs=eventTimeoutMs;
this.worker=null;this.pending=null;this.sequence=0;this.rasters=createRasterReceiver();this.pluginPower=DEFAULT_POWER;
}
prewarm(){
if(this.worker)return false;
try{this.ensureWorker();if(!this.fresh)this.worker.postMessage({type:'prewarm'});this.fresh=true;return true;}catch{return false;}
}
ensureWorker(){
if(this.worker)return;
this.rasters.reset();
let worker=null,prewarmed=false;
const early=!this.customFactory?globalThis.__apkEarlyWorker:null;
if(early?.worker){
let expected=null;
try{expected=new URL(this.workerURL,globalThis.location?.href).href;}catch{expected=null;}
if(expected&&early.url===expected){worker=early.worker;prewarmed=!!early.prewarmed;globalThis.__apkEarlyWorker=null;}
}
if(!worker)worker=this.workerFactory(this.workerURL);
this.worker=worker;this.fresh=prewarmed;this.inputSignal=null;
if(typeof SharedArrayBuffer==='function'&&(globalThis.crossOriginIsolated===true||typeof globalThis.window==='undefined')){
try{
const sab=new SharedArrayBuffer(4);
this.inputSignal=new Int32Array(sab);
worker.postMessage({type:'input-signal',buffer:sab});
}catch{this.inputSignal=null;}
}
worker.onmessage=({data})=>{
if(worker!==this.worker)return;
if(data?.snapshot){try{this.rasters.resolve(data.snapshot);}catch(error){this.cancel(error);return;}}
if(data?.type==='heartbeat'){this.lastHeartbeat={...data,receivedAt:Date.now()};this.onHeartbeat?.(data);this.rearm?.();return;}
if(data?.type==='screen-snapshot'){this.lastScreenSnapshot={text:data.text,receivedAt:Date.now()};return;}
if(data?.type==='permission-request'){this.onPermissionRequest?.(data.request);return;}
if(data?.type==='permission-config'){this.onPermissionConfig?.(data.config);return;}
if(data?.type==='system-picker-request'){this.onSystemPickerRequest?.(data.request);return;}
if(data?.type==='camera'){this.onCamera?.(data.message);return;}
const call=this.sideCalls?.get(data?.requestId);
if(call&&(data.type==='result'||data.type==='error')){clearTimeout(call.timer);this.sideCalls.delete(data.requestId);if(data.type==='result')call.resolve(data);else call.reject(Object.assign(new Error(data.error?.message||'VM failure.'),data.error||{}));return;}
const side=this.sideRequests?.get(data?.requestId);
if(side&&(data.type==='result'||data.type==='error')){clearTimeout(side.timer);this.sideRequests.delete(data.requestId);side.resolve(data.type==='result'?data.screenState:this.cachedScreenState());return;}
if(data?.type==='app-data'){this.appData=data.status;this.onAppData?.(data.status);return;}
if(data?.type==='microg-data'){this.microgData=data.status;this.onMicrogData?.(data.status);return;}
if(data?.type==='microg-account'){this.onMicrogAccount?.(data.outcome);return;}
if(data?.type==='logcat'){this.onLogcat?.(data);return;}
if(data?.type==='netlog'){this.onNetlog?.(data);return;}
if(data?.type==='recompositions'){this.onRecompositions?.(data.update);return;}
if(data?.type==='method-hook-calls'){this.onMethodHookCalls?.(data);return;}
if(data?.type==='net-route'){this.onNetRoute?.(data);return;}
if(data?.type==='debug-event'||data?.type==='debug-held'||data?.type==='debug-reply'){this.debugMessage(data);return;}
if(data?.type==='webview'){this.onWebView?.(data);return;}
if(data?.type==='gl-frame'){this.onGlFrame?.(data.frame);return;}
if(data?.type==='api-gaps'){this.apiGaps=data.report??null;this.onApiGaps?.(this.apiGaps);const waiting=this.apiGapWaiters;this.apiGapWaiters=null;for(const resolve of waiting??[])resolve(this.apiGaps);return;}
if(data?.type==='audio'){(this.audioPlayer??=createWebAudioPlayer()).handle(data);return;}
if(data?.type==='runtime-busy'){this.onRuntimeBusy?.(true);return;}
if(data?.type==='runtime-idle'){this.onRuntimeBusy?.(false);return;}
if(data?.type==='runtime-event'){this.onRuntimeSnapshot?.(data.snapshot,data.seq);return;}
if(data?.type==='thread-failure'){this.onThreadFailure?.(data.failure??{});return;}
if(data?.type==='runtime-error')this.onRuntimeBusy?.(false);
if(data?.type==='runtime-error'){const error=new Error(data.error?.message||'Failure in an asynchronous VM callback.');Object.assign(error,data.error||{});this.onRuntimeError?.(error);return;}
const pending=this.pending;
if(worker!==this.worker||!pending||data?.requestId!==pending.requestId)return;
if(data.type==='progress'){pending.onProgress?.(data.progress);return;}
clearTimeout(pending.timer);this.pending=null;
if(data.type==='result')pending.resolve(data);
else{
const error=new Error(data.error?.message||'Invalid response from the Worker.');
Object.assign(error,data.error||{});pending.reject(error);
}
};
worker.onerror=(event)=>{
if(worker!==this.worker)return;
event.preventDefault?.();
this.cancel(new Error(`Web Worker failure: ${event.message||'check the loading of the local modules'}. Reopen the APK to try again.`));
};
worker.onmessageerror=()=>{if(worker===this.worker)this.cancel(new Error('Could not receive the data from the VM. Reopen the APK.'));};
}
describeLastSignal(type){
const beat=this.lastHeartbeat;
if(!beat){
const before=this.beforeRequest,ago=before?Math.round((before.requestAt-before.receivedAt)/100)/10:null;
const text=before
?`No signal from the VM was received during the ${type} operation: the Worker did not start it, it was still busy with earlier work. Its last signal came ${ago} s before the request: ${before.operation??'scheduled work between requests'}, ${before.thread??'no thread'}, ${(before.stack??[]).join(' < ')||'no stack'}, host call: ${before.hostCall??'none'}${before.queueDepth!==null&&before.queueDepth!==undefined?`, queue: ${before.queueDepth}`:''}.`
:`No signal from the VM was received during the ${type} operation, and none before it: the Worker was busy with earlier work and did not start it.`;
return{heartbeat:before??null,silentSeconds:null,text};
}
const silent=Math.max(0,(Date.now()-beat.receivedAt)/1000),seconds=Math.round(silent*10)/10;
let text=`Last VM signal ${seconds} s ago: ${beat.operation??type}, ${beat.thread??'no thread'}, ${(beat.stack??[]).join(' < ')||'no stack'}, host call: ${beat.hostCall??'none'}, events in this operation: ${beat.events??0}, instructions: ${beat.instructions??0}`;
if(beat.busiest?.length)text+=`, busiest: ${beat.busiest.join(', ')}`;
if(beat.queueDepth!==null&&beat.queueDepth!==undefined)text+=`, queue: ${beat.queueDepth}${beat.nextDelay===null||beat.nextDelay===undefined?'':` (next in ${Math.round(beat.nextDelay)} ms)`}`;
text+='.';
if(silent>2)text+=` The VM has not responded since that signal${beat.hostCall?` (last host call in progress: ${beat.hostCall})`:''}.`;
return{heartbeat:beat,silentSeconds:seconds,text};
}
request(type,payload={},{onProgress,timeoutMs,transfer=[]}={}){
if(this.pending)return Promise.reject(Object.assign(new Error('A VM operation is already in progress.'),{kind:'vm-busy',operation:this.pending.type??null}));
try{this.ensureWorker();}catch(error){return Promise.reject(error);}
return new Promise((resolve,reject)=>{
const requestId=++this.sequence;if(type!=='screen-state'){if(this.lastHeartbeat)this.beforeRequest={...this.lastHeartbeat,requestAt:Date.now()};this.lastHeartbeat=null;}
const timer=setTimeout(()=>{
const signal=this.describeLastSignal(type),error=new Error(`The ${type} operation exceeded ${Math.round(timeoutMs/1000)} s. The Worker was terminated; reopen the APK to continue.${signal?' '+signal.text:''}`);
error.name='TimeoutError';if(signal)error.details={kind:'vm-timeout',operation:type,heartbeat:signal.heartbeat,silentSeconds:signal.silentSeconds,heartbeatText:signal.text};this.cancel(error);
},timeoutMs);
this.pending={requestId,resolve,reject,timer,onProgress,type,startedAt:Date.now()};
const fire=()=>{
const signal=this.describeLastSignal(type),error=new Error(`The ${type} operation exceeded ${Math.round(timeoutMs/1000)} s. The Worker was terminated; reopen the APK to continue.${signal?' '+signal.text:''}`);
error.name='TimeoutError';if(signal)error.details={kind:'vm-timeout',operation:type,heartbeat:signal.heartbeat,silentSeconds:signal.silentSeconds,heartbeatText:signal.text};this.cancel(error);
};
this.rearm=()=>{const pending=this.pending;if(!pending||pending.requestId!==requestId||Date.now()-pending.startedAt>timeoutMs*8)return;clearTimeout(pending.timer);pending.timer=setTimeout(fire,timeoutMs);};
try{
if(this.inputSignal&&INPUT_SIGNAL_TYPES.has(type))Atomics.store(this.inputSignal,0,1);
this.worker.postMessage({type,requestId,...payload},transfer);
}
catch(error){this.cancel(error);}
});
}
async load(buffer,{onProgress,arm64Native=false,arm64Translate=true,glesCpu=false,hardwareWindow=true,schedulingOf25=false,prepareFromLastRun=true,nativeVersionMismatch=false,device=null,frameworkDex=null,frameworkResources=null,resourceConfigBytes=null,resourceConfigMetadata=null,tolerateMissing='off',strictCrash=false,keepData=true,clearData=false,storageDb=null,webview=true,memoryMiB=0,methodOverrides=[],ignoredActivities=[],endpointMocks=[],eventSeconds=0,permissions=null,adsConfig=null,motionRaster=true,rasterScale=undefined,rasterNavigation=false,rasterSettled=1,logcatStreaming=false,renderer='cpu',headlessRender=false,engine='js',coreMemory=null,realThreads=false,microg=false,microgServices=null,customIdentity=null,textScale=1,loadImage=false}={}){
this.cancel(null,{keepFresh:true});this.rasters.reset();this.apiGaps=null;this.apiGapWaiters=null;this.fresh=false;
const isBlob=typeof Blob!=='undefined'&&buffer instanceof Blob;
const payloadInput=isBlob?{file:buffer}:{buffer};
const transfer=[...(!isBlob&&buffer instanceof ArrayBuffer?[buffer]:[]),...(frameworkDex?[frameworkDex]:[]),...(resourceConfigBytes?[resourceConfigBytes]:[])];
const response=await this.request('load',{...payloadInput,nativeVersionMismatch:nativeVersionMismatch===true,device,frameworkDex,frameworkResources,resourceConfigBytes,resourceConfigMetadata,tolerateMissing,strictCrash,keepData,clearData,storageDb:typeof storageDb==='string'&&storageDb?storageDb:null,webview,memoryMiB,methodOverrides,ignoredActivities,endpointMocks,eventSeconds,permissions,adsConfig:adsConfig&&typeof adsConfig==='object'?adsConfig:null,motionRaster,rasterScale,rasterNavigation,rasterSettled,logcatStreaming,renderer:renderer==='gpu'?'gpu':'cpu',headlessRender:headlessRender===true,engine:engine==='wasm'?'wasm':'js',coreMemory,realThreads:realThreads===true,arm64Native:arm64Native===true,arm64Translate:arm64Translate!==false,glesCpu:glesCpu===true,hardwareWindow:hardwareWindow!==false,schedulingOf25:schedulingOf25===true,prepareFromLastRun:prepareFromLastRun!==false,microg:microg===true,microgServices:microgServices&&typeof microgServices==='object'?{...microgServices}:null,customIdentity:customIdentity&&typeof customIdentity==='object'?{...customIdentity}:null,textScale:[1,2,3,4].includes(textScale)?textScale:1,loadImage:loadImage===true},{onProgress,timeoutMs:this.loadTimeoutMs,transfer});
this.appData=response.appData??null;this.microgData=response.microgData??null;this.renderer=response.renderer??null;this.realThreads=response.realThreads??null;this.adsState=response.adsState??null;
return{inventory:response.inventory,appData:this.appData,microgData:this.microgData,renderer:this.renderer,realThreads:this.realThreads,adsState:this.adsState};
}
async clearAppData(){const response=await this.request('app-data-clear',{},{timeoutMs:this.eventTimeoutMs});this.appData=response.appData??null;return this.appData;}
async clearMicrogData(){const response=await this.request('microg-data-clear',{},{timeoutMs:this.eventTimeoutMs});this.microgData=response.microgData??null;return this.microgData;}
webViewEvent(event){try{this.worker?.postMessage({...event,requestId:++this.sequence});}catch{}}
flushAppData(){try{this.worker?.postMessage({type:'app-data-flush',requestId:++this.sequence});}catch{}}
cachedScreenState(){
const last=this.lastScreenSnapshot;if(!last)return null;
return{text:`${last.text}\n(captured ${Math.round((Date.now()-last.receivedAt)/100)/10} s ago during a VM operation: the Worker does not respond while it runs VM code; the Compose semantics are not included)`,blank:false,reasons:[],stale:true};
}
requestApiGaps(timeoutMs=8000){
if(this.apiGaps)return Promise.resolve(this.apiGaps);
if(!this.worker)return Promise.resolve(null);
return new Promise(resolve=>{
const timer=setTimeout(()=>resolve(this.apiGaps??null),timeoutMs);const first=!this.apiGapWaiters;(this.apiGapWaiters??=[]).push(report=>{clearTimeout(timer);resolve(report);});
if(first){try{this.worker.postMessage({type:'api-gaps-request'});}catch{}}
});
}
ackFrame(seq,vsync=null){try{this.worker?.postMessage(vsync?{type:'frame-ack',seq,vsync}:{type:'frame-ack',seq});}catch{}}
sideCall(type,payload={},timeoutMs=8000){
if(!this.worker)return Promise.reject(new Error('No APK is loaded in the VM.'));
return new Promise((resolve,reject)=>{
const requestId=++this.sequence,calls=this.sideCalls??=new Map();
const timer=setTimeout(()=>{calls.delete(requestId);reject(new Error(`The VM did not respond to "${type}" in ${Math.round(timeoutMs/1000)} s (busy with an operation).`));},timeoutMs);
calls.set(requestId,{resolve,reject,timer});
try{this.worker.postMessage({...payload,type,requestId});}catch(error){clearTimeout(timer);calls.delete(requestId);reject(error);}
});
}
async debugAttach(options={}){
this.debugChannel??=createDebugChannelBuffer();
return(await this.sideCall('debug-attach',{...options,...(this.debugChannel?{channel:this.debugChannel}:{})})).debug;
}
async debug(name,args={},timeoutMs=30000){
const command=String(name).replace(/^debug-/,'');
if(command==='attach')return this.debugAttach(args);
if(this.debugHeld)return this.debugInPlace(command,args,timeoutMs);
return(await this.sideCall(`debug-${command}`,args,timeoutMs)).debug;
}
debugInPlace(name,args,timeoutMs){
const id=`c${++this.sequence}`,replies=this.debugReplies??=new Map();
return new Promise((resolve,reject)=>{
const timer=setTimeout(()=>{replies.delete(id);reject(new Error(`The held VM did not answer "${name}" in ${Math.round(timeoutMs/1000)} s.`));},timeoutMs);
replies.set(id,{resolve,reject,timer});
const queue=this.debugQueue??=[];
queue.push({id,name,args});this.flushDebugQueue();
});
}
flushDebugQueue(){
const queue=this.debugQueue;if(!queue?.length||!this.debugHeld||this.debugBusy)return;
if(!sendDebugCommand(this.debugChannel,queue[0]))return;
queue.shift();this.debugBusy=true;
}
debugMessage(data){
if(data.type==='debug-held'){this.debugHeld=true;this.debugBusy=false;const pending=this.pending;if(pending)clearTimeout(pending.timer);this.flushDebugQueue();this.onDebugHeld?.(data.state);return;}
if(data.type==='debug-reply'){
const call=this.debugReplies?.get(data.id);this.debugBusy=false;
if(call){clearTimeout(call.timer);this.debugReplies.delete(data.id);if(data.error)call.reject(Object.assign(new Error(data.error.message),data.error));else call.resolve(data.result);}
return;
}
const event=data.event;
if(event?.type==='resumed'||event?.type==='detached'){if(this.debugHeld){this.debugHeld=false;this.rearm?.();}}
if(event?.type==='paused'&&event.mode==='in-place'&&event.held!==false&&this.debugChannel)this.debugHeld=true;
this.onDebugEvent?.(event);
}
async receiveSms(from,body){return this.sideCall('incoming-sms',{from,body});}
async addMicrogAccount(){return this.sideCall('microg-add-account',{});}
async setMethodOverrides(overrides){return(await this.sideCall('method-overrides',{overrides})).statuses;}
async setRenderer(renderer){const response=await this.sideCall('renderer',{renderer:renderer==='gpu'?'gpu':'cpu'});this.renderer=response.renderer??null;return response.renderer;}
async setHeadless(enabled){const response=await this.sideCall('set-headless',{enabled:enabled===true});return!!response.headlessRender;}
async setRasterSettings({scale,navigation,settled}){return(await this.sideCall('raster-settings',{scale,navigation,settled})).raster;}
syncLayoutBounds(on){
const worker=this.worker,wanted=!!on;if(!worker)return Promise.resolve(false);
if((this.layoutBoundsWorker===worker)===wanted)return Promise.resolve(wanted);
this.layoutBoundsWorker=wanted?worker:null;
return this.sideCall('layout-bounds',{on:wanted}).then(reply=>!!reply.layoutBounds,()=>{if(this.layoutBoundsWorker===worker)this.layoutBoundsWorker=null;return false;});
}
syncFrameTiming(on){
const worker=this.worker,wanted=!!on;if(!worker)return Promise.resolve(false);
if((this.frameTimingWorker===worker)===wanted)return Promise.resolve(wanted);
this.frameTimingWorker=wanted?worker:null;
return this.sideCall('frame-timing',{on:wanted}).then(reply=>!!reply.frameTiming,()=>{if(this.frameTimingWorker===worker)this.frameTimingWorker=null;return false;});
}
async setTimeLimits(seconds){return(await this.sideCall('time-limits',{seconds})).limits;}
async setLogcatStreaming(open){if(!this.worker)return{streaming:false,total:0};return this.sideCall('logcat-stream',{open:!!open});}
async inspectCompose({maxNodes=2000}={}){if(!this.worker)return null;return(await this.sideCall('compose-inspect',{maxNodes},15000)).inspection??null;}
syncRecompositions(on){
const worker=this.worker,wanted=!!on;if(!worker||(this.recompositionsWorker===worker)===wanted)return Promise.resolve(null);
this.recompositionsWorker=wanted?worker:null;
return this.sideCall('compose-recompositions',{on:wanted}).then(reply=>reply.recompositions??null,()=>{if(this.recompositionsWorker===worker)this.recompositionsWorker=null;return null;});
}
async resetRecompositions(){if(!this.worker)return null;return(await this.sideCall('compose-recompositions',{reset:true})).recompositions??null;}
async pluginQuery(query,args={}){if(!this.worker)throw Object.assign(new Error('No APK is running.'),{code:'no-apk'});const reply=await this.sideCall('plugin-query',{query,args,power:this.pluginPower},10000);return{value:reply.value,ms:reply.ms};}
async setPluginPower(level){this.pluginPower=sanitizePower(level);if(!this.worker)return null;const reply=await this.sideCall('plugin-power',{level:this.pluginPower},4000);return{level:reply.level,stats:reply.stats};}
async pluginPowerStatus(){if(!this.worker)return null;const reply=await this.sideCall('plugin-power',{},2000);return{level:reply.level,stats:reply.stats};}
async setEndpointMocks(mocks){return(await this.sideCall('endpoint-mocks',{mocks})).statuses;}
async setHarReplay(config){return(await this.sideCall('har-replay',{config})).status;}
async noteConfigImport(note){return(await this.sideCall('config-import-note',{note})).count;}
async setBlockedCalls(rules){return(await this.sideCall('blocked-calls',{rules})).statuses;}
async setNetworkRoutes(routes){return(await this.sideCall('net-routes',{routes})).statuses;}
netRouteDecision(rid,decision){try{this.worker?.postMessage({type:'net-route-decision',rid,decision});}catch{}}
async methodHooks(op,payload={}){if(!this.worker)throw Object.assign(new Error('No APK is running.'),{code:'no-apk'});return this.sideCall('method-hooks',{...payload,op,power:this.pluginPower},15000);}
async codeService(op,args={}){
if(!this.worker)throw Object.assign(new Error('No APK is running.'),{code:'no-apk'});
if(this.debugHeld)return this.debugInPlace('code',{op,args},20000);
const reply=await this.sideCall('code-service',{op,args},20000);
if(!reply.loaded)throw Object.assign(new Error('No APK is running.'),{code:'no-apk'});
return reply.value;
}
async setMicrogMocks(mocks){return(await this.sideCall('microg-mocks',{mocks})).entryPoints??[];}
async setMicrogServices(services){return(await this.sideCall('microg-services',{services})).services??null;}
async setIgnoredActivities(entries){return(await this.sideCall('ignored-activities',{entries})).statuses;}
async setAdsConfig(config){if(!this.worker)return null;return(await this.sideCall('ads-config',{config})).adsState??null;}
async triggerAdsAction(action){if(!this.worker)return{ok:false,reason:'No APK is loaded.'};return this.sideCall('ads-action',{action});}
async setPermissions(payload){return this.sideCall('permissions-config',payload);}
async setSharedFiles(payload){return this.sideCall('shared-files',payload,30000);}
systemPickerResponse(id,selected){try{this.worker?.postMessage({type:'system-picker-response',requestId:++this.sequence,id,selected});}catch{}}
cameraMessage(message,transfer=[]){try{this.worker?.postMessage({type:'camera',message},transfer);}catch{}}
permissionResponse(id,config){try{this.worker?.postMessage({type:'permission-response',requestId:++this.sequence,id,config});}catch{}}
async searchMethods({query='',owner=null,name=null,parameters=[]}={}){const reply=await this.sideCall('method-search',{query,owner,name,parameters});return{methods:reply.methods,returnTypes:reply.returnTypes};}
screenState(){
if(!this.worker)return Promise.resolve(this.cachedScreenState());
return new Promise(resolve=>{
const requestId=++this.sequence,sides=this.sideRequests??=new Map();
const timer=setTimeout(()=>{sides.delete(requestId);resolve(this.cachedScreenState());},this.pending?1500:10000);
sides.set(requestId,{resolve,timer});
try{this.worker.postMessage({type:'screen-state',requestId});}catch{clearTimeout(timer);sides.delete(requestId);resolve(this.cachedScreenState());}
});
}
async startIntent(intent,{onProgress}={}){
const response=await this.request('intent',{intent},{onProgress,timeoutMs:this.eventTimeoutMs});
return{deepLink:response.snapshot?.deepLink??response.deepLink,snapshot:response.snapshot??null};
}
async launch(activity,{onProgress}={}){
return(await this.request('launch',{activity},{onProgress,timeoutMs:this.eventTimeoutMs})).snapshot;
}
async click(id,{onProgress}={}){
return(await this.request('click',{id},{onProgress,timeoutMs:this.eventTimeoutMs})).snapshot;
}
async setDevice(device){const response=await this.request('device',{device},{timeoutMs:this.eventTimeoutMs});return{outcome:response.outcome,snapshot:response.snapshot??null};}
async pointer(sample){return(await this.request('pointer',sample,{timeoutMs:this.eventTimeoutMs})).snapshot;}
async refreshSemantics(){return(await this.request('semantics-refresh',{},{timeoutMs:this.eventTimeoutMs})).snapshot??null;}
async renderFrame(){return(await this.request('render-frame',{},{timeoutMs:this.eventTimeoutMs})).snapshot??null;}
async scrollBy(id,dx,dy){return(await this.request('scrollby',{id,dx,dy},{timeoutMs:this.eventTimeoutMs})).snapshot;}
async press(id,pressed,x,y){return(await this.request('press',{id,pressed,x,y},{timeoutMs:this.eventTimeoutMs})).snapshot;}
async focus(id,focused){return(await this.request('focus',{id,focused},{timeoutMs:this.eventTimeoutMs})).snapshot;}
async input(id,text){return(await this.request('input',{id,text},{timeoutMs:this.eventTimeoutMs})).snapshot;}
async check(id,checked){return(await this.request('check',{id,checked},{timeoutMs:this.eventTimeoutMs})).snapshot;}
async scroll(id,x,y){return(await this.request('scroll',{id,x,y},{timeoutMs:this.eventTimeoutMs})).snapshot;}
async ime(ownerViewId,nodeId,ops){return(await this.request('ime',{ownerViewId,nodeId,ops},{timeoutMs:this.eventTimeoutMs})).snapshot;}
async actionItem(modeId,itemId){return(await this.request('action-item',{modeId,itemId},{timeoutMs:this.eventTimeoutMs})).snapshot;}
async composeAction(ownerViewId,nodeId,action,args=[]){return(await this.request('compose-action',{ownerViewId,nodeId,action,args},{timeoutMs:this.eventTimeoutMs})).snapshot;}
async reloadActivity({mode='recreate',onProgress}={}){
return(await this.request('reload-activity',{mode},{onProgress,timeoutMs:this.eventTimeoutMs})).snapshot;
}
async renderVariant(options={}){
const timeoutMs=Math.max(this.eventTimeoutMs,2*(Number(options?.timeoutMs)||0)+15000);
return(await this.request('render-variant',{options},{timeoutMs})).variant;
}
async home({onProgress}={}){return(await this.request('home',{},{onProgress,timeoutMs:this.eventTimeoutMs})).snapshot;}
async resumeTask({onProgress}={}){return(await this.request('resume-task',{},{onProgress,timeoutMs:this.eventTimeoutMs})).snapshot;}
async invokeMethod(payload){const response=await this.request('invoke-method',payload,{timeoutMs:this.eventTimeoutMs});return{invocation:response.invocation,snapshot:response.snapshot??null};}
async appStorage(payload){const response=await this.request('app-data',payload,{timeoutMs:this.eventTimeoutMs});return{appData:response.appData,snapshot:response.snapshot??null};}
async launcherInfo(){return(await this.request('launcher-info',{},{timeoutMs:this.eventTimeoutMs})).launcher;}
async back({onProgress}={}){
return(await this.request('back',{},{onProgress,timeoutMs:this.eventTimeoutMs})).snapshot;
}
async inspectNative(paths,limits,{onProgress}={}){
return this.request('inspect-native',{paths,limits},{onProgress,timeoutMs:this.loadTimeoutMs});
}
trimMemory({aggressive=false}={}){try{this.worker?.postMessage({type:'memory-trim',aggressive:aggressive===true});}catch{}}
cancel(error,{keepFresh=false}={}){
if(this.worker&&!(keepFresh&&this.fresh)){this.worker.terminate();this.worker=null;}
for(const side of this.sideRequests?.values()??[]){clearTimeout(side.timer);side.resolve(this.cachedScreenState());}
this.sideRequests?.clear();
for(const call of this.sideCalls?.values()??[]){clearTimeout(call.timer);call.reject(new Error('The VM was terminated.'));}
this.sideCalls?.clear();
if(this.pending){
clearTimeout(this.pending.timer);
const reject=this.pending.reject;this.pending=null;
if(!error){error=new Error('Operation canceled. The Worker was terminated; reopen the APK to continue.');error.name='AbortError';}
reject(error);
}else if(error)this.onRuntimeError?.(error);
}
}

}, new URL("../apk-worker-client.js?v=c69b9d5d6e0e", __base).href],
"device-view.js": [(__e, __r, __m) => {
__def(__e, { cssTransform: () => cssTransform, createViewState: () => createViewState, layerURLToShow: () => layerURLToShow, stackBackgroundImage: () => stackBackgroundImage, paintRgbaContentLayer: () => paintRgbaContentLayer, paintBitmapContentLayer: () => paintBitmapContentLayer, paintPixelLayer: () => paintPixelLayer, whenVmFree: () => whenVmFree, createDeviceView: () => createDeviceView });

const { updateWebViewSlot } = __r("webview-slot.js");
const { createWebViewManager, webViewIds } = __r("webview-frame.js");
const { isTrustedRasterURL } = __r("raster-cache.js");
const { gestureHost, claimKind, DRAG_SLOP } = __r("pointer-claim.js");
function cssTransform(m){
if(m[6]===0&&m[7]===0&&m[8]===1)return`matrix(${m[0]},${m[3]},${m[1]},${m[4]},${m[2]},${m[5]})`;
return`matrix3d(${m[0]},${m[3]},0,${m[6]},${m[1]},${m[4]},0,${m[7]},0,0,1,0,${m[2]},${m[5]},0,${m[8]})`;
}
function createViewState(){
return{viewElements:new Map(),shadowElements:new Map(),windowSurfaceElements:new Map(),viewSession:0,pendingInputs:new Map(),pendingFocus:[],pendingPointers:[],pendingScrollBys:new Map(),inputPromise:null,inputInFlight:null,pendingComposeActions:[],composeElements:new Map(),nativeOverlayElements:new Map(),composeInFlight:null,pendingScrolls:new Map(),scrollInFlight:null,scrollAcknowledging:null};
}
const LOADED_LAYERS=new Map(),LOADED_LAYER_LIMIT=256;
const layerLoaded=(url,image)=>{LOADED_LAYERS.delete(url);LOADED_LAYERS.set(url,image);while(LOADED_LAYERS.size>LOADED_LAYER_LIMIT)LOADED_LAYERS.delete(LOADED_LAYERS.keys().next().value);};
function layerURLToShow(element,url,{createImage=()=>new Image()}={}){
const order=element._layerOrder=(element._layerOrder??0)+1;
if(!url.startsWith('blob:')){element._layerShown=undefined;element._layerShownOrder=order;return url;}
if(LOADED_LAYERS.has(url)){layerLoaded(url,LOADED_LAYERS.get(url));element._layerShown=url;element._layerShownOrder=order;return url;}
const previous=element._layerShown&&element._layerShown!==url&&LOADED_LAYERS.has(element._layerShown)?element._layerShown:null;
if(previous===null){element._layerShown=url;element._layerShownOrder=order;}
const image=createImage();
const settle=loaded=>{
if(loaded)layerLoaded(url,image);
if(order<=element._layerShownOrder||element._layerShown===url)return;
const shown=element._layerShown;element._layerShown=url;element._layerShownOrder=order;
if(shown&&element.style.backgroundImage.includes(shown))element.style.backgroundImage=element.style.backgroundImage.replace(shown,url);
};
image.src=url;
(typeof image.decode==='function'?image.decode():new Promise((resolve,reject)=>{image.onload=resolve;image.onerror=reject;})).then(()=>settle(true),()=>settle(false));
return previous??url;
}
function stackBackgroundImage(image,existing){return existing&&!/^(?:none|initial|inherit|unset|revert)$/.test(existing)?`${image}, ${existing}`:image;}
function paintRgbaContentLayer(element,drawing,counters){
if(!(drawing.image?.width===drawing.width&&drawing.image?.height===drawing.height&&drawing.width>0&&drawing.height>0))throw new Error('Invalid Canvas content pixels received from the VM.');
if(drawing.scale!==undefined&&!(drawing.scale>0&&drawing.scale<=1))throw new Error('Invalid raster scale received from the VM.');
let layer=element._contentLayer;if(!layer||layer.tagName!=='CANVAS'){layer=element._contentLayer=document.createElement('canvas');layer._image=null;}
if(layer._image!==drawing.image){
if(layer.width!==drawing.width||layer.height!==drawing.height){layer.width=drawing.width;layer.height=drawing.height;}
const putStarted=globalThis.performance?.now?.()??Date.now();layer.getContext('2d').putImageData(drawing.image,0,0);counters.putMs+=(globalThis.performance?.now?.()??Date.now())-putStarted;layer._image=drawing.image;layer.dataset.rasterId=drawing.rasterId;
if(drawing.scale!==undefined&&drawing.scale<1){layer.dataset.rasterScale=String(drawing.scale);counters.reducedDrawn++;}else delete layer.dataset.rasterScale;
layer.setAttribute('aria-hidden','true');layer.className='android-canvas-content';layer.style.cssText='position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:0';
}
}
function paintBitmapContentLayer(element,drawing,counters){
if(!(drawing.image?.width===drawing.width&&drawing.image?.height===drawing.height&&drawing.width>0&&drawing.height>0))throw new Error('Invalid Canvas content GPU frame received from the VM.');
if(drawing.scale!==undefined&&!(drawing.scale>0&&drawing.scale<=1))throw new Error('Invalid raster scale received from the VM.');
let layer=element._contentLayer;if(!layer||layer.tagName!=='CANVAS'){layer=element._contentLayer=document.createElement('canvas');layer._image=null;}
if(layer._image!==drawing.image){
if(layer.width!==drawing.width||layer.height!==drawing.height){layer.width=drawing.width;layer.height=drawing.height;}
const putStarted=globalThis.performance?.now?.()??Date.now(),context=layer.getContext('2d');context.clearRect(0,0,drawing.width,drawing.height);context.drawImage(drawing.image,0,0);counters.putMs+=(globalThis.performance?.now?.()??Date.now())-putStarted;layer._image=drawing.image;layer.dataset.rasterId=drawing.rasterId;
counters.bitmapsDrawn=(counters.bitmapsDrawn??0)+1;
if(drawing.scale!==undefined&&drawing.scale<1){layer.dataset.rasterScale=String(drawing.scale);counters.reducedDrawn++;}else delete layer.dataset.rasterScale;
layer.setAttribute('aria-hidden','true');layer.className='android-canvas-content';layer.style.cssText='position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:0';
}
}
const isPixelLayer=drawing=>drawing?.kind==='rgba-raster'||drawing?.kind==='bitmap-raster';
function paintPixelLayer(element,slot,drawing,counters,className,css){
if(!(drawing.image?.width===(drawing.bufferWidth??drawing.width)&&drawing.image?.height===(drawing.bufferHeight??drawing.height)&&drawing.width>0&&drawing.height>0))throw new Error('Invalid View layer pixels received from the VM.');
if(drawing.scale!==undefined&&!(drawing.scale>0&&drawing.scale<=1))throw new Error('Invalid raster scale received from the VM.');
let layer=element[slot];if(!layer||layer.tagName!=='CANVAS'){layer=element[slot]=document.createElement('canvas');layer._image=null;layer.setAttribute('aria-hidden','true');}
if(layer._image!==drawing.image){
if(layer.width!==drawing.width||layer.height!==drawing.height){layer.width=drawing.width;layer.height=drawing.height;}
const started=globalThis.performance?.now?.()??Date.now();{const context=layer.getContext('2d');if(drawing.kind==='bitmap-raster'){context.clearRect(0,0,drawing.width,drawing.height);context.drawImage(drawing.image,0,0,drawing.width,drawing.height,0,0,drawing.width,drawing.height);counters.bitmapsDrawn=(counters.bitmapsDrawn??0)+1;}else context.putImageData(drawing.image,0,0);}counters.putMs+=(globalThis.performance?.now?.()??Date.now())-started;
layer._image=drawing.image;layer.dataset.rasterId=drawing.rasterId;layer.dataset.layer=slot;
if(drawing.scale!==undefined&&drawing.scale<1)layer.dataset.rasterScale=String(drawing.scale);else delete layer.dataset.rasterScale;
}
if(layer.className!==className)layer.className=className;
if(layer._css!==css){layer.style.cssText=css;layer._css=css;}
return layer;
}
const LAYER_PNG=new WeakMap();
function layerPngURL(drawing){
let url=LAYER_PNG.get(drawing.image);
if(!url){const canvas=document.createElement('canvas');canvas.width=drawing.width;canvas.height=drawing.height;{const context=canvas.getContext('2d');if(drawing.kind==='bitmap-raster')context.drawImage(drawing.image,0,0,drawing.width,drawing.height,0,0,drawing.width,drawing.height);else context.putImageData(drawing.image,0,0);}url=canvas.toDataURL('image/png');LAYER_PNG.set(drawing.image,url);}
return url;
}
function placeLayersFirst(element,layers){
let at=element.firstChild;
for(const layer of layers){if(layer===at)at=at.nextSibling;else element.insertBefore(layer,at);}
}
const LAYER_CSS='position:absolute;inset:0;width:100%;height:100%;pointer-events:none;';
async function whenVmFree(call,{attempts=200,waitMs=25}={}){
for(let attempt=0;;attempt++){
try{return await call();}
catch(error){if(error?.kind!=='vm-busy'||attempt>=attempts)throw error;await new Promise(resolve=>setTimeout(resolve,waitMs));}
}
}
function createDeviceView(ctx){
const{$,state,deviceState,hideError,appendTrace,updateTrace,reportAPKError,beginOperation,finishOperation,notifyParent,hooks={}}=ctx,clickView=id=>ctx.clickView(id);
let webviews=null;
const runtimeFrames={pending:null,requested:false,vmBusy:false,coalesced:0,rendered:0,seq:0,drawMs:0,semanticsMs:0,putMs:0,reducedDrawn:0,log:[],drawn:[]};
const FRAME_FALLBACK_MS=250;
let lastRafTs=0,rafIntervals=[],measuredRefreshMs=null;
const noteRafTimestamp=ts=>{
if(!Number.isFinite(ts)||ts<=0)return;
if(lastRafTs>0){
const dt=ts-lastRafTs;
if(dt>=6&&dt<=22){
rafIntervals.push(dt);
if(rafIntervals.length>9)rafIntervals.shift();
if(rafIntervals.length>=4){
const sorted=[...rafIntervals].sort((a,b)=>a-b);
const med=sorted[sorted.length>>1];
measuredRefreshMs=med<7.6?1000/144:med<9.7?1000/120:med<13.5?1000/90:1000/60;
}
}
}
lastRafTs=ts;
};
const nextFrame=globalThis.requestAnimationFrame?callback=>{
let done=false,frame=0,timer=0;
const run=ts=>{if(done)return;done=true;clearTimeout(timer);globalThis.cancelAnimationFrame?.(frame);if(Number.isFinite(ts))noteRafTimestamp(ts);callback(Number.isFinite(ts)?ts:null);};
frame=globalThis.requestAnimationFrame(run);timer=setTimeout(()=>run(null),FRAME_FALLBACK_MS);
}:callback=>setTimeout(()=>callback(null),16);
function flushRuntimeSnapshot(vm,rafTs=null){
runtimeFrames.requested=false;const snapshot=runtimeFrames.pending;runtimeFrames.pending=null;
if(!snapshot||state.runtime!==vm)return;
const drawStarted=nowMs();
try{renderSnapshot(snapshot);}catch(error){reportAPKError(error,'Failed to render a VM callback');}
runtimeFrames.drawMs+=nowMs()-drawStarted;
const vsync=Number.isFinite(rafTs)&&Number.isFinite(globalThis.performance?.timeOrigin)?{at:globalThis.performance.timeOrigin+rafTs,refreshMs:measuredRefreshMs}:null;
vm.ackFrame?.(runtimeFrames.seq,vsync);
}
function bindVM(vm){
vm.onRuntimeBusy=busy=>{runtimeFrames.vmBusy=busy;ctx.frameMeter?.busyChanged(busy);};
vm.onRuntimeSnapshot=(snapshot,seq)=>{
runtimeFrames.vmBusy=false;
if(state.runtime!==vm)return;
ctx.frameMeter?.received(snapshot);
if(runtimeFrames.log.length<50000)runtimeFrames.log.push([Date.now(),snapshot?.vmHealth?.framesProduced??null]);
if(runtimeFrames.pending)runtimeFrames.coalesced++;
if(Number.isSafeInteger(seq))runtimeFrames.seq=seq;
runtimeFrames.pending=snapshot;
if(!runtimeFrames.requested){
runtimeFrames.requested=true;
if(snapshot?.headless)queueMicrotask(()=>flushRuntimeSnapshot(vm,null));
else nextFrame(ts=>flushRuntimeSnapshot(vm,ts));
}
};
vm.onRuntimeError=error=>{if(state.runtime===vm)reportAPKError(error,'Asynchronous callback interrupted');};
vm.onThreadFailure=failure=>{
if(state.runtime!==vm)return;
const error=Object.assign(new Error(String(failure.message??'An app thread was interrupted by a lab error.')),{details:{kind:failure.kind??'thread-failure',thread:failure.thread}});
state.stickyError=true;reportAPKError(error,`Thread "${failure.thread??'?'}" interrompida`);
};
if(ctx.webViews!==false){webviews?.close();webviews=createWebViewManager({send:event=>vm.webViewEvent?.(event)});vm.onWebView=message=>{if(state.runtime===vm)webviews.handle(message);};}
}
function reconcileChildren(parent,children){
const existing=parent.children,n=children.length;
if(existing.length===n){
let same=true;
for(let i=0;i<n;i++)if(existing[i]!==children[i]){same=false;break;}
if(same)return;
}
const keep=n>8?new Set(children):null;
for(let i=existing.length-1;i>=0;i--){
const child=existing[i];
if(!(keep?keep.has(child):children.includes(child)))child.remove();
}
for(let i=0;i<n;i++){
const child=children[i];
if(parent.children[i]!==child)parent.insertBefore(child,parent.children[i]||null);
}
}
function renderNativeCanvasOverlays(views){
const activeLayers=new Set(),activeWrappers=new Set(),needed=new Map();
const isLiveSurface=view=>view.kind==='webview'||!!view.cameraSurface||!!view.glSurface;
const isContainer=view=>['linear','frame','scroll','group'].includes(view.kind);
const nativeControl=view=>isLiveSurface(view)||['input','button','check','image','progress','text'].includes(view.kind)||((!!view.clickable||!!view.selfScroll||!!view.touchInput)&&!view.type?.startsWith('Landroidx/compose/'));
const branchNeeded=view=>{if(view.visibility===4||view.visibility===8)return false;if(needed.has(view.id))return needed.get(view.id);const value=nativeControl(view)||(view.children||[]).some(branchNeeded);needed.set(view.id,value);return value;};
const overlay=(view,parent)=>{
if(view.visibility===4||view.visibility===8||!branchNeeded(view))return null;
const b=view.bounds;
if(!view.laidOut||!b||![b.left,b.top,b.right,b.bottom].every(Number.isFinite)||b.right<=b.left||b.bottom<=b.top)return null;
const interactive=nativeControl(view),domScroll=view.kind==='scroll'&&!view.selfScroll;
let element;
if(interactive||domScroll){
element=createView(view,parent.kind,true,parent.clipChildren!==false,false);
element.dataset.canvasNative='true';element.style.minWidth='0';element.style.minHeight='0';
if(isLiveSurface(view)){
element.style.opacity=String(view.renderAlpha??1);
element.style.pointerEvents='auto';
}else if(isContainer(view)){
element.style.opacity='1';element.style.background='transparent';element.style.backgroundImage='none';element.style.border='0';element.style.boxShadow='none';
if(domScroll)element.style.scrollbarWidth='none';
element.style.pointerEvents=(view.clickable||view.selfScroll||view.touchInput||domScroll)?'auto':'none';
}else{
element.style.opacity='0';
element.style.pointerEvents=(['button','input','check'].includes(view.kind)||view.clickable||view.touchInput)?'auto':'none';
}
}else{
const key=String(view.id);element=state.nativeOverlayElements.get(key);
if(!element){element=document.createElement('div');element.className='android-native-overlay-group';element.setAttribute('role','presentation');state.nativeOverlayElements.set(key,element);}
activeWrappers.add(key);
element.style.cssText=`position:absolute;left:${b.left}px;top:${b.top}px;width:${b.right-b.left}px;height:${b.bottom-b.top}px;margin:0;padding:0;border:0;pointer-events:none`;
if(parent.clipChildren!==false)element.style.clipPath='inset(0)';
if(view.transformMatrix){const m=view.transformMatrix;if(!Array.isArray(m)||m.length!==9||m.some(value=>!Number.isFinite(value)))throw new Error('Invalid matrix in the AndroidView overlay.');element.style.transformOrigin='0 0';element.style.transform=cssTransform(m);}
}
if(!interactive||isContainer(view)){
const clip=element._nativeClip||=document.createElement('div'),content=element._nativeContent||=document.createElement('div'),padding=view.padding||{};
clip.style.cssText='position:absolute;inset:0;pointer-events:none';
if(!domScroll&&view.clipToPadding!==false&&(padding.top||padding.right||padding.bottom||padding.left))clip.style.clipPath=`inset(${padding.top||0}px ${padding.right||0}px ${padding.bottom||0}px ${padding.left||0}px)`;
content.style.cssText='position:absolute;inset:0;pointer-events:none';
if(!domScroll&&(view.scrollX||view.scrollY))content.style.transform=`translate(${-view.scrollX||0}px,${-view.scrollY||0}px)`;
reconcileChildren(content,(view.children||[]).map(child=>overlay(child,view)).filter(Boolean));
reconcileChildren(clip,[content]);reconcileChildren(element,[clip]);
}
return element;
};
const visit=view=>{
const host=state.viewElements.get(String(view.id));
if(view.canvasChildrenCaptured&&view.contentRaster&&host&&inAndroidWindow(host)){
const children=(view.children||[]).map(child=>overlay(child,view)).filter(Boolean);
if(children.length){
const layer=host._nativeOverlayLayer||=document.createElement('div');activeLayers.add(layer);
layer.className='android-native-canvas-overlay';layer.style.cssText='position:absolute;inset:0;pointer-events:none;z-index:3';
const padding=view.padding||{};
if(view.clipToPadding!==false&&(padding.top||padding.right||padding.bottom||padding.left))layer.style.clipPath=`inset(${padding.top||0}px ${padding.right||0}px ${padding.bottom||0}px ${padding.left||0}px)`;
const content=layer._nativeContent||=document.createElement('div');
content.style.cssText='position:absolute;inset:0;pointer-events:none';
if(view.scrollX||view.scrollY)content.style.transform=`translate(${-view.scrollX||0}px,${-view.scrollY||0}px)`;
reconcileChildren(content,children);reconcileChildren(layer,[content]);
if(layer.parentNode!==host)host.append(layer);
}
}else for(const child of view.children||[])visit(child);
};
views.forEach(visit);
for(const element of state.viewElements.values())if(element._nativeOverlayLayer&&!activeLayers.has(element._nativeOverlayLayer))element._nativeOverlayLayer.remove();
for(const[key,element]of state.nativeOverlayElements)if(!activeWrappers.has(key)){element.remove();state.nativeOverlayElements.delete(key);}
}
function syncNativeScroll(views){
for(const view of views){
if(view.kind==='scroll'){
const element=state.viewElements.get(String(view.id)),pending=state.pendingScrolls.has(view.id)||state.scrollInFlight===view.id&&state.scrollAcknowledging!==view.id;
if(element&&inAndroidWindow(element)&&!pending){
const x=Number.isInteger(view.scrollX)?view.scrollX:0,y=Number.isInteger(view.scrollY)?view.scrollY:0;
if(Math.round(element.scrollLeft)!==x)element.scrollLeft=x;
if(Math.round(element.scrollTop)!==y)element.scrollTop=y;
element._vmScroll={x:Math.round(element.scrollLeft),y:Math.round(element.scrollTop)};
}
}
syncNativeScroll(view.children||[]);
}
}
const PNG_DATA_URL=/^data:image\/png;base64,[A-Za-z0-9+/=]+$/;
const pngURLOk=url=>typeof url==='string'&&(isTrustedRasterURL(url)||(url.length<=24*1024*1024&&PNG_DATA_URL.test(url)));
const cssColor=(argb)=>/^#[0-9a-f]{8}$/i.test(argb||'')?`#${argb.slice(3)}${argb.slice(1,3)}`:'';
function navBarPaint(nav){
const argb=nav.color>>>0,alpha=(argb>>>24)/255;
if(nav.mode!=='buttons')return{background:argbToCSS(argb),foreground:nav.light?'#1b1b1f':'#ffffff',adaptive:alpha<0.5};
if(alpha<0.5)return{background:'rgba(0,0,0,0.4)',foreground:'#ffffff'};
const luminance=(0.2126*((argb>>>16)&255)+0.7152*((argb>>>8)&255)+0.0722*(argb&255))/255;
return{background:argbToCSS(argb),foreground:luminance>0.55?'#1b1b1f':'#ffffff'};
}
const argbToCSS=argb=>{const a=argb>>>0;return`rgba(${(a>>>16)&255},${(a>>>8)&255},${a&255},${((a>>>24)/255).toFixed(3)})`;};
let clockFormatterKey='',clockFormatter=null,lastClockBucket=-1,lastClockFmtKey='',lastClockText='';
function formatClock(date=new Date()){
const settings=deviceState.settings;
const tz=settings.timeZone||'',key=`${settings.locale}|${settings.hour24?1:0}|${tz}`;
const bucket=Math.floor(date.getTime()/60000);
if(bucket===lastClockBucket&&key===lastClockFmtKey)return lastClockText;
let text;
try{
if(key!==clockFormatterKey||!clockFormatter){
clockFormatter=new Intl.DateTimeFormat(settings.locale,{hour:settings.hour24?'2-digit':'numeric',minute:'2-digit',hour12:!settings.hour24,timeZone:tz||undefined});
clockFormatterKey=key;
}
text=clockFormatter.format(date).replace(/\s?(AM|PM)$/i,'');
}catch{
text=date.toTimeString().slice(0,5);
}
lastClockBucket=bucket;lastClockFmtKey=key;lastClockText=text;
return text;
}
let lastSysbarIconsKey='',lastSysbarDevice=null;
function updateSystemBarIcons(){
const{connectivity,battery}=deviceState.settings,device=$('android-device');if(!device)return;
const clock=formatClock();
const key=`${clock}|${connectivity}|${battery.level}|${battery.charging?1:0}`;
if(lastSysbarDevice===device&&lastSysbarIconsKey===key)return;
lastSysbarDevice=device;lastSysbarIconsKey=key;
$('sysbar-clock').textContent=clock;
$('sysbar-wifi').hidden=connectivity!=='online';$('sysbar-cell').hidden=connectivity==='offline';
$('sysbar-battery-level').style.height=`${battery.level}%`;$('sysbar-bolt').hidden=!battery.charging;
$('sysbar-battery-level').style.opacity=battery.level<=15&&!battery.charging?'.55':'1';
}
const onWindowResize=()=>{if(deviceState.bars)fitDevice(deviceState.bars.widthDp,deviceState.bars.heightDp);};
globalThis.addEventListener?.('resize',onWindowResize);
function startClock(){clearInterval(deviceState.clockTimer);updateSystemBarIcons();deviceState.clockTimer=setInterval(updateSystemBarIcons,15000);}
function dispose(){
globalThis.removeEventListener?.('resize',onWindowResize);
clearInterval(deviceState.clockTimer);
deviceState.clockTimer=null;
stopInputWait();
}
let lastFitKey='',lastFitDevice=null;
function fitDevice(widthDp,heightDp){
const device=$('android-device'),stage=$('preview-stage');if(!device||!stage)return;
let fitted;
if(stage.dataset?.stageMode==='grid'&&!stage.classList?.contains?.('device-fullscreen')){
const count=Math.max(1,Number(stage.dataset.deviceCount)||1);
const cols=Math.min(count,Math.max(1,Math.floor((stage.clientWidth-24)/260)));
const slotW=Math.max(200,(stage.clientWidth-32-(cols-1)*18)/cols);
const slotH=Math.max(240,stage.clientHeight-88);
fitted=Math.min(deviceState.maxScale??0.62,slotW/(widthDp+10),slotH/(heightDp+10));
}else{
const available={w:Math.max(120,stage.clientWidth-(deviceState.stagePadding??24)),h:Math.max(160,stage.clientHeight-(deviceState.stagePadding?deviceState.stagePadding/2:16))};
fitted=Math.min(deviceState.maxScale??0.7,available.w/(widthDp+10),available.h/(heightDp+10));
}
const zoom=deviceState.zoom,scale=Number.isFinite(zoom)&&zoom>0&&!stage.classList?.contains?.('device-fullscreen')&&stage.dataset?.stageMode!=='grid'?zoom:fitted;
const scaleStr=scale.toFixed(4);
const snapX=Math.abs(scale-1)<1e-3&&stage.clientWidth>0&&(((stage.clientWidth-(widthDp+10))&1)!==0)?'-0.5px':'0px';
const snapY=Math.abs(scale-1)<1e-3&&stage.clientHeight>0&&(((stage.clientHeight-(heightDp+10))&1)!==0)?'-0.5px':'0px';
const fitKey=`${widthDp}|${heightDp}|${scaleStr}|${snapX}|${snapY}`;
if(lastFitDevice===device&&lastFitKey===fitKey)return;
lastFitDevice=device;lastFitKey=fitKey;
device.style.setProperty('--screen-w',String(widthDp));device.style.setProperty('--screen-h',String(heightDp));device.style.setProperty('--scale',scaleStr);
device.style.setProperty('--snap-x',snapX);device.style.setProperty('--snap-y',snapY);
}
let lastBarsKey='',lastBarsDevice=null;
function renderSystemBars(bars){
const device=$('android-device');if(!device||!bars)return;deviceState.bars=bars;
fitDevice(bars.widthDp,bars.heightDp);
const frame=bars.contentFrame;
const barsKey=`${bars.status.height}|${bars.status.visible?1:0}|${bars.status.color}|${bars.status.light?1:0}|${bars.nav.thickness}|${bars.nav.visible?1:0}|${bars.nav.mode}|${bars.nav.side}|${bars.nav.color}|${bars.nav.light?1:0}|${frame.left},${frame.top},${frame.right},${frame.bottom}`;
if(lastBarsDevice!==device||lastBarsKey!==barsKey){
lastBarsDevice=device;lastBarsKey=barsKey;
const status=$('sysbar-status'),nav=$('sysbar-nav'),content=$('android-content');
device.style.setProperty('--status-h',String(bars.status.height));device.style.setProperty('--nav-h',String(bars.nav.thickness));
status.hidden=!bars.status.visible;status.style.setProperty('--sb-bg',argbToCSS(bars.status.color));device.style.setProperty('--sb-fg',bars.status.light?'#1b1b1f':'#ffffff');device.style.setProperty('--sb-bg',argbToCSS(bars.status.color));
nav.hidden=!bars.nav.visible;nav.classList.toggle('buttons',bars.nav.mode==='buttons');nav.classList.toggle('side-right',bars.nav.side==='right');{const paint=navBarPaint(bars.nav);device.style.setProperty('--nav-bg',paint.background);device.style.setProperty('--nav-fg',paint.foreground);nav.classList.toggle('adaptive',!!paint.adaptive);}
Object.assign(content.style,{left:`${frame.left}px`,top:`${frame.top}px`,width:`${frame.right-frame.left}px`,height:`${frame.bottom-frame.top}px`});
}
if(!deviceState.clockTimer)startClock();else updateSystemBarIcons();
}
let liveShadowKeys=new Set();
function shadowElement(child){
const shadow=child.shadow,key=String(child.id);if(shadow)liveShadowKeys.add(key);
if(!shadow){state.shadowElements.delete(key);return null;}
if(!child.bounds||!['z','margin','width','height'].every(name=>Number.isFinite(shadow[name]))||shadow.width<=0||shadow.height<=0||!pngURLOk(shadow.dataURL))throw new Error('Invalid View shadow received from the VM.');
let element=state.shadowElements.get(key);
if(!element){element=document.createElement('img');element.className='android-view-shadow';element.alt='';element.draggable=false;element.setAttribute('aria-hidden','true');state.shadowElements.set(key,element);}
if(element.src!==shadow.dataURL)element.src=shadow.dataURL;
element.dataset.viewId=key;element.dataset.z=String(shadow.z);
const shadowCSS=`position:absolute;left:${child.bounds.left-shadow.margin}px;top:${child.bounds.top-shadow.margin}px;width:${shadow.width}px;height:${shadow.height}px;max-width:none;pointer-events:none;user-select:none`;
if(element._css!==shadowCSS){element.style.cssText=shadowCSS;element._css=shadowCSS;}
return element;
}
const SIGNATURE_SKIP=new Set(['children','image']);
function serializeSig(value){
if(value===null||value===undefined)return'n';
const t=typeof value;
if(t!=='object')return t==='string'?`s${value.length}:${value}`:`${t[0]}:${value}`;
if(ArrayBuffer.isView(value)||value instanceof ArrayBuffer)return'';
if(Array.isArray(value)){
let out='[';
for(let i=0;i<value.length;i++){
if(i>0)out+=',';
const item=value[i];
out+=item===undefined?'n':serializeSig(item);
}
return out+']';
}
if(value.kind==='raster'||value.kind==='rgba-raster'||value.kind==='bitmap-raster'){
const id=value.rasterId??value.rasterSerial??'';
return`{r:${value.kind}|${id}|${id?'':(value.dataURL??'')}|${value.scale??''}|${value.width??''}|${value.height??''}|${value.bufferWidth??''}|${value.bufferHeight??''}|${value.drawCalls??''}}`;
}
let out='{',first=true;
for(const key in value){
if(!Object.prototype.hasOwnProperty.call(value,key)||SIGNATURE_SKIP.has(key))continue;
const item=value[key];
if(item===undefined||typeof item==='function')continue;
if(!first)out+=',';first=false;
out+=`${key}:${serializeSig(item)}`;
}
return out+'}';
}
function viewSignature(view,parentKind,parentLaidOut,clipOwnBounds,renderChildren,focusBusy){
return`${parentKind}|${parentLaidOut}|${clipOwnBounds}|${renderChildren}|${focusBusy}|${state.viewSession}|${serializeSig(view)}`;
}
function createView(view,parentKind='',parentLaidOut=false,clipOwnBounds=false,renderChildren=true){
if(!view||typeof view!=='object')throw new Error('The VM returned an invalid interface tree.');
const kind=view.kind,key=String(view.id);
let element=state.viewElements.get(key);
if(element?.dataset.kind!==kind)element=null;
if(!element){
const session=state.viewSession;
if(kind==='button'){element=document.createElement('button');element.type='button';element.addEventListener('click',()=>{if(element._session===state.viewSession)clickView(view.id);});}
else if(kind==='input'){element=document.createElement('input');element.type='text';for(const event of['focus','blur'])element.addEventListener(event,()=>{if(session!==state.viewSession)return;if(state.pendingFocus.length>=128){reportAPKError(new Error('A fila de foco excedeu 128 eventos; reabra o APK.'),'Focus queue interrupted');return;}state.pendingFocus.push({id:view.id,focused:event==='focus'});flushPendingInputs();});element.addEventListener('input',()=>{if(session!==state.viewSession)return;state.pendingInputs.set(view.id,element.value);flushPendingInputs();});}
else if(kind==='check'){element=document.createElement('label');element._control=document.createElement('input');element._control.type='checkbox';element._label=document.createElement('span');element.append(element._control,element._label);element._control.addEventListener('change',()=>{if(element._session===state.viewSession)checkView(view.id,element._control.checked);});}
else if(kind==='progress')element=document.createElement('progress');
else if(['linear','frame','scroll','text','image','group','view','webview'].includes(kind)){element=document.createElement('div');if(kind==='text'||kind==='image'||kind==='view'){element.addEventListener('click',()=>{if(element._session===state.viewSession&&element.dataset.clickable==='true')clickView(view.id);});element.addEventListener('keydown',(event)=>{if(element._session===state.viewSession&&element.dataset.clickable==='true'&&['Enter',' '].includes(event.key)){event.preventDefault();clickView(view.id);}});}}
else throw new Error(`Interface type not supported by the renderer: ${view.type||kind}.`);
const ownControl=kind==='button'||kind==='check';
if(ownControl||['linear','frame','group','text','image','view'].includes(kind))for(const[event,pressed]of[['pointerdown',true],['pointerup',false],['pointercancel',false],['pointerleave',false]])element.addEventListener(event,pointer=>{
if(session!==state.viewSession||!!element._pressed===pressed||element.disabled)return;
if(!ownControl&&pressed){if(element.dataset.clickable!=='true'||pointer.button>0)return;const control=pointer.target?.closest?.('button,input,[data-kind="check"],[data-clickable="true"]');if(control&&control!==element)return;if(insideComposeHost(pointer.target,element))return;}
element._pressed=pressed;
if(state.pendingFocus.length>=128)return;
const rect=element.getBoundingClientRect(),scale=rect.width/(element.offsetWidth||rect.width)||1,at=pressed&&Number.isFinite(pointer?.clientX)?{x:(pointer.clientX-rect.left)/scale,y:(pointer.clientY-rect.top)/scale}:{};
state.pendingFocus.push({id:view.id,pressed,...at});flushPendingInputs();
});
if(view.selfScroll){element.dataset.listScroll='true';element.addEventListener('wheel',event=>{
if(element._session!==state.viewSession||!state.runtime||event.defaultPrevented||event.ctrlKey)return;event.preventDefault();
const rect=element.getBoundingClientRect(),scale=rect.width/(element.offsetWidth||rect.width)||1,unit=event.deltaMode===1?16:event.deltaMode===2?element.offsetHeight:1;
queueWheel({ownerViewId:view.id,action:8,x:(event.clientX-rect.left)/scale,y:(event.clientY-rect.top)/scale,dx:event.deltaX*unit/scale,dy:event.deltaY*unit/scale,t:event.timeStamp});
},{passive:false});}
if(kind==='scroll')element.addEventListener('scroll',()=>{
if(session!==state.viewSession||!state.runtime||state.lastAPKError)return;
const x=Math.round(element.scrollLeft),y=Math.round(element.scrollTop);
if(element._vmScroll?.x===x&&element._vmScroll?.y===y)return;
if(!state.pendingScrolls.has(view.id)&&state.pendingScrolls.size>=128){reportAPKError(new Error('A fila de rolagem excedeu 128 Views.'),'Scroll queue interrupted');return;}
state.pendingScrolls.set(view.id,{x,y});flushPendingInputs();
});
element.className=`android-view android-${kind}`;element.dataset.kind=kind;element.dataset.viewId=key;element._session=state.viewSession;state.viewElements.set(key,element);
}
const focused=document.activeElement===element,signature=viewSignature(view,parentKind,parentLaidOut,clipOwnBounds,renderChildren,focused&&(state.pendingInputs.has(view.id)||state.inputInFlight===view.id));
if(element._signature!==signature){
if(kind==='button'||kind==='text')element.textContent=view.ellipsizedText??view.displayText??view.text??'';
if(kind==='button'||kind==='text'){const shown=String(view.ellipsizedText??view.displayText??view.text??''),source=String(view.text??''),cased=String(view.displayText??view.text??'');if(source!==shown&&(source.toLowerCase()===cased.toLowerCase()))element.dataset.sourceText=source;else delete element.dataset.sourceText;}
if(view.textInContent)element.dataset.textInContent='true';else delete element.dataset.textInContent;
if(kind==='button')element.disabled=view.clickable===false||view.enabled===false;
if(kind==='text'||kind==='image'||kind==='view'){element.dataset.clickable=String(!!view.clickable&&!view.touchInput&&view.enabled!==false);element.tabIndex=view.clickable&&view.enabled!==false?0:-1;if(view.clickable)element.setAttribute('role','button');else element.removeAttribute('role');}
if(kind==='button'||view.clickable&&['text','view'].includes(kind))element.setAttribute('aria-label',view.contentDescription||view.displayText||view.text||`Action ${view.androidId||view.id}`);
if(kind==='image'){element.setAttribute('role',view.clickable?'button':'img');element.setAttribute('aria-label',view.contentDescription||'APK image');}
if(kind==='input'){if(!(focused&&(state.pendingInputs.has(view.id)||state.inputInFlight===view.id))&&element.value!==(view.text??''))element.value=view.text??'';element.readOnly=!!view.readOnly;element.placeholder=view.hint||'';element.setAttribute('aria-label',view.contentDescription||view.hint||`Field ${view.androidId||view.id}`);element.disabled=view.enabled===false;element.inputMode=(view.inputType&15)===2?'decimal':'text';}
const vmIndicator=kind==='check'&&(!!view.switchWidget||!!view.buttonSVG||!!view.textInContent||view.indicator===false);
if(kind==='check'){element._control.checked=!!view.checked;element._control.disabled=view.enabled===false;element._control.setAttribute('aria-label',view.text||'Option');element._label.textContent=view.text||'';element.classList.toggle('android-switch',view.type?.includes('/Switch;')&&!vmIndicator);element.classList.toggle('android-switch-vm',vmIndicator);}
if(kind==='check'){
const drawing=view.buttonSVG&&view.buttonBounds?view.buttonSVG:null;
if(drawing){
const layer=element._buttonLayer||=document.createElement('img'),b=view.buttonBounds;
if(drawing.kind!=='raster'||!pngURLOk(drawing.dataURL))throw new Error('Invalid compound button indicator received from the VM.');
if(layer._url!==drawing.dataURL){layer.src=drawing.dataURL;layer._url=drawing.dataURL;layer.alt='';layer.setAttribute('aria-hidden','true');layer.className='android-button-indicator';}
layer.style.cssText=`position:absolute;left:${b.left}px;top:${b.top}px;width:${b.right-b.left}px;height:${b.bottom-b.top}px;pointer-events:none;z-index:0`;
if(layer.parentNode!==element)element.insertBefore(layer,element._control);
}else{element._buttonLayer?.remove();element._buttonLayer=null;}
}
if(kind==='webview')updateWebViewSlot(element,view.webview,{manager:webviews});
if(kind==='progress'){element.max=view.max??100;if(view.indeterminate)element.removeAttribute('value');else element.value=view.progress||0;}
element.style.cssText='';
if(clipOwnBounds)element.style.clipPath='inset(0)';
if(Number.isFinite(view.renderAlpha))element.style.opacity=String(view.renderAlpha);
if(view.transformMatrix){const m=view.transformMatrix;if(!Array.isArray(m)||m.length!==9||m.some(value=>!Number.isFinite(value)))throw new Error('Invalid View transformation');element.style.transformOrigin='0 0';element.style.transform=cssTransform(m);}
if(view.defaultFocusHighlightEnabled===false)element.style.outline='none';
if(kind==='linear')element.style.flexDirection=view.orientation==='horizontal'?'row':'column';
if(view.laidOut&&view.bounds){element.style.width=`${view.bounds.right-view.bounds.left}px`;element.style.height=`${view.bounds.bottom-view.bounds.top}px`;if(parentLaidOut){element.style.position='absolute';element.style.left=`${view.bounds.left}px`;element.style.top=`${view.bounds.top}px`;}}
if(Number.isFinite(view.textLineHeight)&&view.textLineHeight>0){element.style.lineHeight=`${view.textLineHeight}px`;element.style.fontFamily='AndroidSkiaRoboto, AndroidRoboto, sans-serif';element.style.fontKerning='none';}
if(view.laidOut&&['group','frame','linear','scroll','webview'].includes(kind))element.style.position=parentLaidOut?'absolute':'relative';
if(kind==='webview'){if(!element.style.position)element.style.position='relative';element.style.overflow='hidden';}
if(Number.isFinite(view.textSize)&&view.textSize>0)element.style.fontSize=`${Math.min(200,view.textSize)}px`;
if(view.padding)element.style.padding=`${view.padding.top||0}px ${view.padding.right||0}px ${view.padding.bottom||0}px ${view.padding.left||0}px`;
const textBox=(kind==='text'||kind==='button')&&view.textPadding&&Number.isFinite(view.textBlockHeight)&&view.laidOut&&view.bounds?view.textPadding:null;
if(textBox){
const top=(textBox.top||0)+(view.textOffsetY||0),height=view.bounds.bottom-view.bounds.top;
element.style.padding=`${top}px ${textBox.right||0}px ${Math.max(0,height-top-view.textBlockHeight)}px ${textBox.left||0}px`;element.style.whiteSpace='pre';
}
if(kind==='check'&&view.switchWidget&&view.compoundPadding)element.style.padding=`${view.compoundPadding.top||0}px ${view.compoundPadding.right||0}px ${view.compoundPadding.bottom||0}px ${view.compoundPadding.left||0}px`;
if(vmIndicator&&view.textPadding&&Number.isFinite(view.textBlockHeight)&&view.laidOut&&view.bounds){
const box=view.textPadding,top=(box.top||0)+(view.textOffsetY||0),height=view.bounds.bottom-view.bounds.top;
element.style.display='block';element.style.whiteSpace='pre';element.style.padding=`${top}px ${box.right||0}px ${Math.max(0,height-top-view.textBlockHeight)}px ${box.left||0}px`;
if(Number.isFinite(view.textLineHeight)&&view.textLineHeight>0)element.style.lineHeight=`${view.textLineHeight}px`;
const gravity=view.gravity>0?view.gravity&7:0;element.style.textAlign=gravity===1?'center':gravity===5?'right':'';
}
if(view.margin&&!(view.laidOut&&parentLaidOut))element.style.margin=`${view.margin.top||0}px ${view.margin.right||0}px ${view.margin.bottom||0}px ${view.margin.left||0}px`;
if(!view.laidOut&&Number.isFinite(view.layoutWidth))element.style.width=view.layoutWidth===-1?'100%':view.layoutWidth===-2?'max-content':`${view.layoutWidth}px`;
if(!view.laidOut&&Number.isFinite(view.layoutHeight)){if(view.layoutHeight>=0)element.style.height=`${view.layoutHeight}px`;else if(view.layoutHeight===-1)element.style.height='100%';}
if(view.weight>0){element.style.flexGrow=String(view.weight);element.style.flexShrink='1';element.style.flexBasis='0';}
if(Number.isFinite(view.textFontWeight)){element.style.fontFamily='AndroidSkiaRoboto, AndroidRoboto, sans-serif';element.style.fontWeight=String(view.textFontWeight);element.style.fontStyle=view.textFontItalic?'italic':'normal';}
if(view.textStyle&1)element.style.fontWeight='700';if(view.textStyle&2)element.style.fontStyle='italic';
if(view.textAllCaps!==undefined)element.style.textTransform=view.textAllCaps?'uppercase':'none';
if(kind==='input'||kind==='check'){
const css=view.textCss??null,finite=values=>values.every(value=>Number.isFinite(value));
if(css&&(typeof css!=='object'||!finite([css.letterSpacing])||Math.abs(css.letterSpacing)>8||(css.shadow&&(!finite([css.shadow.radius,css.shadow.dx,css.shadow.dy,css.shadow.color])||css.shadow.radius<0||css.shadow.radius>512||Math.abs(css.shadow.dx)>4096||Math.abs(css.shadow.dy)>4096))||!Array.isArray(css.features)||css.features.length>64||css.features.some(feature=>!/^[A-Za-z0-9 ]{4}$/.test(feature?.name)||!Number.isInteger(feature.value)||feature.value<0||feature.value>65535)||![null,'serif','monospace'].includes(css.family??null)))throw new Error('Invalid text field style received from the VM.');
element.style.letterSpacing=css?.letterSpacing?`${css.letterSpacing}em`:'';
element.style.textShadow=css?.shadow?`${css.shadow.dx}px ${css.shadow.dy}px ${css.shadow.radius}px rgba(${css.shadow.color>>>16&255}, ${css.shadow.color>>>8&255}, ${css.shadow.color&255}, ${(css.shadow.color>>>24)/255})`:'';
element.style.fontFeatureSettings=css?.features.length?css.features.map(feature=>`"${feature.name}" ${feature.value}`).join(', '):'';
if(css?.family)element.style.fontFamily=css.family;
}
if(kind==='progress'){const tint=cssColor(view.progressTint)||'#009688';element.style.setProperty('--android-progress-color',tint);element.style.accentColor=tint;}
if(kind==='scroll'){element.style.overflow=view.selfScroll||view.canvasChildrenCaptured?'hidden':'auto';element.style.overscrollBehavior='contain';}
if(kind==='scroll'&&view.fillViewport)element.dataset.fillViewport='true';else delete element.dataset.fillViewport;
if(view.textColor)element.style.color=cssColor(view.textColor);
if(kind==='input')element.style.setProperty('--android-hint-color',view.hintColor?cssColor(view.hintColor):'');
if(kind==='input')element.style.webkitTextSecurity=view.password?'disc':'';
if(view.background)element.style.background=cssColor(view.background);
const pixelDrawable=isPixelLayer(view.drawableSVG)&&kind!=='input'&&kind!=='progress';
if(pixelDrawable){
if(!element.style.position)element.style.position='relative';element.style.isolation='isolate';element._layerShown=undefined;
paintPixelLayer(element,'_drawableLayer',view.drawableSVG,runtimeFrames,'android-drawable-layer',`${LAYER_CSS}z-index:-1`);
}else if(view.drawableSVG){
const drawing=view.drawableSVG;let url;
if(isPixelLayer(drawing))url=layerPngURL(drawing);
else if(drawing.kind==='raster'){url=drawing.dataURL;if(!pngURLOk(url))throw new Error('Invalid or excessive PNG raster received from the VM.');}
else{const svg=typeof drawing==='string'?drawing:drawing.svg;if(typeof svg!=='string'||svg.length>2*1024*1024||!svg.trimStart().startsWith('<svg'))throw new Error('Invalid or excessive vector drawing state.');url=`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;}
element.style.backgroundImage=`url("${layerURLToShow(element,url)}")`;element.style.backgroundRepeat='no-repeat';element.style.backgroundSize='100% 100%';
}else element._layerShown=undefined;
if(!pixelDrawable&&element._drawableLayer){element._drawableLayer.remove();element._drawableLayer=null;}
if(view.laidOut&&view.bounds){element.style.minHeight='0';element.style.minWidth='0';}
if(view.drawableSVG&&['input','button'].includes(kind)){element.style.border='0';element.style.borderRadius='0';element.style.boxShadow='none';element.style.backgroundColor='transparent';}
const pixelText=isPixelLayer(view.textRaster)&&['text','button'].includes(kind);
if(pixelText){
const drawing=view.textRaster;
const box=view.textPadding||view.compoundPadding||view.padding,left=box?.left||0,top=(box?.top||0)+(view.textOffsetY||0)+(view.textParagraph?.padTop||0);
const ps=drawing.pixelScale;
if(ps!==undefined&&!(ps>=1&&ps<=4))throw new Error('Invalid text raster scale received from the VM.');
const cssW=ps&&ps>1?drawing.width/ps:drawing.width,cssH=ps&&ps>1?drawing.height/ps:drawing.height;
if(!element.style.position)element.style.position='relative';element.style.isolation='isolate';
paintPixelLayer(element,'_textLayer',drawing,runtimeFrames,'android-text-layer',`position:absolute;left:${left}px;top:${top}px;width:${cssW}px;height:${cssH}px;pointer-events:none;z-index:-1`);
element.style.color='transparent';element.style.textShadow='none';
}else if(view.textRaster&&['text','button'].includes(kind)){
const drawing=view.textRaster;
if(!pngURLOk(drawing.dataURL)||!Number.isFinite(drawing.width)||!Number.isFinite(drawing.height))throw new Error('Invalid paragraph PNG received from the VM.');
const box=view.textPadding||view.compoundPadding||view.padding,image=`url("${drawing.dataURL}")`,size=`${drawing.width}px ${drawing.height}px`,position=`${box?.left||0}px ${(box?.top||0)+(view.textOffsetY||0)+(view.textParagraph?.padTop||0)}px`;
if(pixelDrawable){
const layer=element._textLayer||=document.createElement('div'),css=`${LAYER_CSS}z-index:-1;background-image:${image};background-size:${size};background-position:${position};background-repeat:no-repeat`;
if(layer._css!==css){layer.className='android-text-layer';layer.setAttribute('aria-hidden','true');layer.style.cssText=css;layer._css=css;}
}else{
element.style.backgroundImage=stackBackgroundImage(image,element.style.backgroundImage);
element.style.backgroundSize=view.drawableSVG?`${size}, 100% 100%`:size;
element.style.backgroundPosition=view.drawableSVG?`${position}, 0 0`:position;
element.style.backgroundRepeat='no-repeat';
}
element.style.color='transparent';element.style.textShadow='none';
}
if(element._textLayer&&!(pixelText||(pixelDrawable&&view.textRaster&&['text','button'].includes(kind)))){element._textLayer.remove();element._textLayer=null;}
const gravity=view.gravity>0?view.gravity:0;
if((gravity&7)===1){element.style.textAlign='center';if(kind==='linear')element.style.alignItems='center';}
if((gravity&7)===5){element.style.textAlign='right';if(kind==='linear')element.style.alignItems='flex-end';}
if((gravity&0x70)===0x10&&kind==='linear')element.style.justifyContent='center';
if((gravity&0x70)===0x50&&kind==='linear')element.style.justifyContent='flex-end';
const layoutGravity=view.layoutGravity>0?view.layoutGravity:0;
if(parentKind==='frame'&&!(view.laidOut&&parentLaidOut)){element.style.alignSelf=(layoutGravity&0x70)===0x50?'end':(layoutGravity&0x70)===0x10?'center':'start';element.style.justifySelf=(layoutGravity&7)===5?'end':(layoutGravity&7)===1?'center':'start';}
else if(layoutGravity&&!(view.laidOut&&parentLaidOut)){element.style.alignSelf=(layoutGravity&7)===5?'flex-end':(layoutGravity&1)?'center':'flex-start';element.style.justifySelf=(layoutGravity&7)===5?'end':(layoutGravity&1)?'center':'start';}
if(view.visibility===8)element.style.display='none';else if(view.visibility===4)element.style.visibility='hidden';
if(view.enabled===false)element.setAttribute('aria-disabled','true');else element.removeAttribute('aria-disabled');
if(view.cameraSurface||element._cameraInfo)hooks.cameraSurface?.(element,view.cameraSurface??null);
if(view.glSurface||element._glInfo)hooks.glSurface?.(element,view.glSurface??null);
element._signature=signature;
}
if((kind==='view'||kind==='progress')&&view.touchInput&&view.bounds)bindPointerInput(element,{ownerViewId:view.id,width:view.bounds.right-view.bounds.left,height:view.bounds.bottom-view.bounds.top},{skipControls:true});
if(['linear','frame','scroll','group'].includes(kind)){
const touchInput=!!view.touchInput,clickable=!!view.clickable&&!touchInput;
element.dataset.clickable=String(clickable&&view.enabled!==false);
if(clickable){element.setAttribute('role','button');element.tabIndex=view.enabled!==false?0:-1;}else{element.removeAttribute('role');element.removeAttribute('tabindex');}
if(touchInput&&view.bounds)bindPointerInput(element,{ownerViewId:view.id,width:view.bounds.right-view.bounds.left,height:view.bounds.bottom-view.bounds.top},{skipControls:true});
if(!element._groupClickInstalled){
element._groupClickInstalled=true;
element.addEventListener('click',event=>{if(element.dataset.clickable!=='true'||element._session!==state.viewSession)return;const control=event.target.closest('button,input,[data-kind="check"],[data-clickable="true"]');if(control&&control!==element)return;if(insideComposeHost(event.target,element))return;event.stopPropagation();clickView(view.id);});
element.addEventListener('keydown',event=>{if(event.target===element&&element._session===state.viewSession&&element.dataset.clickable==='true'&&['Enter',' '].includes(event.key)){event.preventDefault();event.stopPropagation();clickView(view.id);}});
}
const children=view.canvasChildrenCaptured||!renderChildren?[]:(view.children||[]).flatMap(child=>{const body=createView(child,kind,!!view.laidOut,view.clipChildren!==false),shadow=shadowElement(child);return shadow?[shadow,body]:[body];});
const padding=view.padding||{};
const scrolled=renderChildren&&!view.canvasChildrenCaptured&&kind!=='scroll'&&!!view.laidOut&&(!!view.selfScroll||!!view.scrollX||!!view.scrollY||!!element._scrollLayer);
let childNodes=children;
if(scrolled){
const layer=element._scrollLayer||=document.createElement('div'),sx=Number.isFinite(view.scrollX)?view.scrollX:0,sy=Number.isFinite(view.scrollY)?view.scrollY:0;
layer.className='android-scroll-layer';const css=`position:absolute;inset:0${sx||sy?`;transform:translate(${-sx}px,${-sy}px)`:''}`;if(layer._css!==css){layer.style.cssText=css;layer._css=css;}
reconcileChildren(layer,children);childNodes=[layer];
if(view.clipToPadding!==false&&!element.style.clipPath)element.style.clipPath='inset(0)';
}
if(kind!=='scroll'&&view.laidOut&&view.clipToPadding!==false&&Object.values(padding).some(value=>value>0)){
const layer=element._childLayer||=document.createElement('div');
layer.className='android-child-layer';layer.style.cssText=`position:absolute;inset:0;clip-path:inset(${padding.top||0}px ${padding.right||0}px ${padding.bottom||0}px ${padding.left||0}px)`;
reconcileChildren(layer,childNodes);reconcileChildren(element,[element._drawableLayer,element._textLayer,element._contentLayer,layer,element._overlayLayer,element._foregroundLayer,element._semanticsLayer,element._nativeOverlayLayer,!renderChildren?element._nativeClip:null].filter(Boolean));
}else reconcileChildren(element,[element._drawableLayer,element._textLayer,element._contentLayer,...childNodes,element._overlayLayer,element._foregroundLayer,element._semanticsLayer,element._nativeOverlayLayer,!renderChildren?element._nativeClip:null].filter(Boolean));
}
if(view.canvasChildrenCaptured&&!view.contentRaster)throw new Error('The Canvas capture did not return a content image.');
const contentDrawing=view.contentRaster&&view.contentRaster.drawCalls!==0?view.contentRaster:null;
if(contentDrawing){
const drawing=contentDrawing;
const replaced=kind==='input'||kind==='progress';
if(drawing.kind==='rgba-raster')paintRgbaContentLayer(element,drawing,runtimeFrames);
else if(drawing.kind==='bitmap-raster')paintBitmapContentLayer(element,drawing,runtimeFrames);
else{
let layer=element._contentLayer;if(!layer||layer.tagName!=='IMG')layer=element._contentLayer=document.createElement('img');
if(drawing.kind!=='raster'||!pngURLOk(drawing.dataURL)||!(drawing.width>0&&drawing.height>0))throw new Error('Invalid Canvas content PNG received from the VM.');
if(layer._url!==drawing.dataURL){layer.src=drawing.dataURL;layer._url=drawing.dataURL;layer.alt='';layer.setAttribute('aria-hidden','true');layer.className='android-canvas-content';layer.style.cssText='position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:0';}
}
const layer=element._contentLayer;
if(replaced){
if(kind==='progress'){element.classList.add('android-progress-vm');element.style.backgroundColor='transparent';}
const source=layer.tagName==='CANVAS'?layer._image:layer._url;
if(element._backgroundSource!==source){element._backgroundSource=source;element._backgroundURL=`url("${layer.tagName==='CANVAS'?layer.toDataURL('image/png'):layer._url}")`;}
if(element.style.backgroundImage!==element._backgroundURL){element.style.backgroundImage=element._backgroundURL;element.style.backgroundSize='100% 100%';element.style.backgroundRepeat='no-repeat';}
}else{
if(!element.style.position)element.style.position='relative';
if(layer.parentNode!==element)element.insertBefore(layer,element.firstChild??element.children[0]??null);
}
}else{element._contentLayer?.remove();element._contentLayer=null;if(kind==='progress')element.classList.remove('android-progress-vm');if(element._backgroundSource!==undefined){element._backgroundSource=undefined;element.style.backgroundImage='';}}
if(view.overlaySVG&&['linear','frame','scroll','group'].includes(kind)){
const drawing=view.overlaySVG;let layer;
if(isPixelLayer(drawing))layer=paintPixelLayer(element,'_overlayLayer',drawing,runtimeFrames,'android-overlay-layer',`${LAYER_CSS}z-index:1`);
else{
layer=element._overlayLayer;if(!layer||layer.tagName!=='IMG')layer=element._overlayLayer=document.createElement('img');
if(drawing.kind!=='raster'||!pngURLOk(drawing.dataURL))throw new Error('Invalid overlay PNG received from the VM.');
if(layer._url!==drawing.dataURL){layer.src=drawing.dataURL;layer._url=drawing.dataURL;layer.alt='';layer.setAttribute('aria-hidden','true');layer.className='android-overlay-layer';layer.style.cssText='position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:1';}
}
if(!element.style.position)element.style.position='relative';
if(layer.parentNode!==element)element.append(layer);
}else{element._overlayLayer?.remove();element._overlayLayer=null;}
if(view.foregroundSVG){
if(kind==='input'||kind==='progress')throw new Error('A foreground over this native HTML control requires a drawing container.');
const drawing=view.foregroundSVG;let layer,url;
if(isPixelLayer(drawing))layer=paintPixelLayer(element,'_foregroundLayer',drawing,runtimeFrames,'android-foreground-layer',`${LAYER_CSS}z-index:1`);
else{
layer=element._foregroundLayer;if(!layer||layer.tagName!=='IMG')layer=element._foregroundLayer=document.createElement('img');
if(drawing.kind==='raster'){url=drawing.dataURL;if(!pngURLOk(url))throw new Error('Invalid foreground PNG received from the VM.');}
else{const svg=typeof drawing==='string'?drawing:drawing.svg;if(typeof svg!=='string'||svg.length>2*1024*1024||!svg.trimStart().startsWith('<svg'))throw new Error('Invalid foreground SVG received from the VM.');url=`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;}
if(layer._url!==url){layer.src=url;layer._url=url;layer.alt='';layer.setAttribute('aria-hidden','true');layer.className='android-foreground-layer';layer.style.cssText='position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:1';}
}
if(!element.style.position)element.style.position='relative';
if(layer.parentNode!==element)element.append(layer);
}else element._foregroundLayer?.remove();
if((element._drawableLayer||element._textLayer)&&!['linear','frame','scroll','group'].includes(kind))placeLayersFirst(element,[element._drawableLayer,element._textLayer].filter(Boolean));
return element;
}
function queueComposeAction(ownerViewId,nodeId,action,args=[]){
if(!state.runtime||state.lastAPKError)return;
if(action==='ime'){
const key=`${ownerViewId}:${nodeId}`;
for(const op of args){
const last=state.pendingComposeActions.at(-1);
if(last?.key===key&&last.action==='ime'&&last.args.length<IME_OPS_PER_REQUEST)last.args.push(op);
else if(state.pendingComposeActions.length<128)state.pendingComposeActions.push({key,ownerViewId,nodeId,action,args:[op],session:state.viewSession,control:state.composeElements.get(key)});
else{reportAPKError(new Error('The Compose action queue exceeded 128 events; reopen the APK.'),'Accessibility queue interrupted');return;}
}
return flushPendingInputs();
}
const key=`${ownerViewId}:${nodeId}`,entry={key,ownerViewId,nodeId,action,args,session:state.viewSession,control:state.composeElements.get(key)};
const last=state.pendingComposeActions.at(-1);
const before=state.pendingComposeActions.at(-2);
if(action==='SetText'&&last?.key===key&&last.action===action)last.args=args;
else if(action==='SetSelection'&&last?.key===key&&last.action===action)last.args=args;
else if(action==='SetText'&&last?.key===key&&last.action==='SetSelection'&&before?.key===key&&before.action==='SetText'){before.args=args;return flushPendingInputs();}
else if(state.pendingComposeActions.length<128)state.pendingComposeActions.push(entry);
else{reportAPKError(new Error('The Compose action queue exceeded 128 events; reopen the APK.'),'Accessibility queue interrupted');return;}
flushPendingInputs();
}
function insideComposeHost(target,stop){
for(let node=target;node&&node!==stop;node=node.parentNode??node.parentElement)if(node._pointerBound)return true;
return false;
}
const IME_OPS_PER_REQUEST=64,META_SHIFT=0x41,META_ALT=0x12,META_CTRL=0x3000,KEYCODE_DEL=67,KEYCODE_FORWARD_DEL=112,KEYCODE_Z=54;
const CURSOR_KEYS={ArrowLeft:21,ArrowRight:22,ArrowUp:19,ArrowDown:20,Home:122,End:123,PageUp:92,PageDown:93};
function imeServes(ownerViewId){const ime=state.imeState;return!!ime?.connected&&ime.servedViewId===ownerViewId;}
function keyboardOperation(event,connected){
const type=event.inputType,data=event.data??event.dataTransfer?.getData?.('text/plain')??'';
switch(type){
case'insertText':case'insertReplacementText':case'insertFromPaste':case'insertFromDrop':case'insertFromYank':return data?{kind:'commit',text:String(data)}:null;
case'insertLineBreak':case'insertParagraph':return{kind:'enter'};
case'deleteContentBackward':case'deleteByCut':case'deleteByDrag':case'deleteContent':return{kind:'deleteBackward'};
case'deleteContentForward':return{kind:'deleteForward'};
}
if(!connected)return null;
switch(type){
case'deleteWordBackward':return{kind:'key',code:KEYCODE_DEL,meta:META_CTRL};
case'deleteWordForward':return{kind:'key',code:KEYCODE_FORWARD_DEL,meta:META_CTRL};
case'deleteSoftLineBackward':case'deleteHardLineBackward':return{kind:'key',code:KEYCODE_DEL,meta:META_ALT};
case'deleteSoftLineForward':case'deleteHardLineForward':return{kind:'key',code:KEYCODE_FORWARD_DEL,meta:META_ALT};
case'historyUndo':return{kind:'key',code:KEYCODE_Z,meta:META_CTRL};
case'historyRedo':return{kind:'key',code:KEYCODE_Z,meta:META_CTRL|META_SHIFT};
}
return null;
}
function echoEdit(control,op){
const value=control.value,start=Math.min(control.selectionStart??value.length,control.selectionEnd??value.length),end=Math.max(control.selectionStart??value.length,control.selectionEnd??value.length);
const low=at=>{const c=value.charCodeAt(at);return c>=0xdc00&&c<=0xdfff;},high=at=>{const c=value.charCodeAt(at);return c>=0xd800&&c<=0xdbff;};
let next=value,caret=start;
if(op.kind==='commit'||op.kind==='enter'){const text=op.kind==='enter'?'\n':op.text;next=value.slice(0,start)+text+value.slice(end);caret=start+text.length;}
else if(op.kind==='deleteBackward'){if(start!==end)next=value.slice(0,start)+value.slice(end);else if(start>0){const n=start>1&&low(start-1)&&high(start-2)?2:1;next=value.slice(0,start-n)+value.slice(start);caret=start-n;}}
else if(op.kind==='deleteForward'){if(start!==end)next=value.slice(0,start)+value.slice(end);else if(start<value.length){const n=high(start)&&low(start+1)?2:1;next=value.slice(0,start)+value.slice(start+n);}}
else return null;
control.value=next;try{control.setSelectionRange(caret,caret);}catch{}
return next;
}
const POINTER_CLICKS_DEFAULT=true;
const pointerClicks=()=>deviceState.pointerClicks??POINTER_CLICKS_DEFAULT;
function bindPointerInput(host,owner,{skipControls=false}={}){
host._composeOwner=owner;
if(host._pointerBound)return;host._pointerBound=true;host._pointerOptions={skipControls};host.dataset.pointerHost='true';
const onGlass=event=>{
const screen=$('android-screen')??host.ownerDocument?.getElementById?.('android-screen'),r=screen?.getBoundingClientRect?.();
if(!r||!(r.width>0)||!(r.height>0))return{clientX:event.clientX,clientY:event.clientY};
return{clientX:Math.min(Math.max(event.clientX,r.left),r.right-0.01),clientY:Math.min(Math.max(event.clientY,r.top),r.bottom-0.01)};
};
const session=state.viewSession,local=event=>{
const rect=host.getBoundingClientRect(),width=host.offsetWidth||host._composeOwner.width||rect.width,scale=rect.width/width||1,at=onGlass(event);
return{x:(at.clientX-rect.left)/scale,y:(at.clientY-rect.top)/scale};
};
const send=(action,event)=>{
if(session!==state.viewSession||!state.runtime||state.lastAPKError||!host._composeOwner)return;
if(state.pendingPointers.length>=512)return;
const point=local(event);state.pendingPointers.push({ownerViewId:host._composeOwner.ownerViewId,action,x:point.x,y:point.y,t:event.timeStamp});
flushPendingInputs();
};
let active=null,pending=null;
const track=event=>{
if(pending&&event.pointerId===pending.pointerId){
const from=local(pending),to=local(event);if(Math.hypot(to.x-from.x,to.y-from.y)<DRAG_SLOP)return;
const down=pending;pending=null;active=down.pointerId;host._swallowClick=true;markTouch(down);send(0,down);
}
if(event.pointerId===active)send(2,event);
};
const stop=()=>{win.removeEventListener('pointermove',track,true);win.removeEventListener('pointerup',onUp,true);win.removeEventListener('pointercancel',onCancel,true);};
const finish=(action,event)=>{
if(pending&&event.pointerId===pending.pointerId){pending=null;stop();return;}
if(event.pointerId!==active)return;active=null;stop();send(action,event);
if(host._swallowClick)setTimeout(()=>{host._swallowClick=false;},0);
};
const onUp=event=>finish(1,event),onCancel=event=>finish(3,event),win=host.ownerDocument?.defaultView??globalThis;
host.style.touchAction='none';
host.addEventListener('click',event=>{if(!host._swallowClick)return;host._swallowClick=false;event.stopPropagation();event.preventDefault();},true);
host.addEventListener('pointerdown',event=>{
if(active!==null||pending!==null||event.button>0)return;
const options={pointerClicks:pointerClicks()};
if(gestureHost(host,event.target,options)!==host)return;
const kind=claimKind(host,event.target,options);host._swallowClick=false;
win.addEventListener('pointermove',track,true);win.addEventListener('pointerup',onUp,true);win.addEventListener('pointercancel',onCancel,true);
if(kind==='deferred'){pending=event;return;}
active=event.pointerId;markTouch(event);
send(0,event);
});
if(!skipControls){
host.addEventListener('wheel',event=>{
if(session!==state.viewSession||!state.runtime||state.lastAPKError||!host._composeOwner||event.defaultPrevented||event.ctrlKey||!pointerClicks())return;
const rect=host.getBoundingClientRect(),width=host.offsetWidth||host._composeOwner.width||rect.width,scale=rect.width/width||1,at=onGlass(event);
const unit=event.deltaMode===1?16:event.deltaMode===2?(host.offsetHeight||host._composeOwner.height||rect.height):1;
event.preventDefault();event.stopPropagation();
queueWheel({ownerViewId:host._composeOwner.ownerViewId,action:8,x:(at.clientX-rect.left)/scale,y:(at.clientY-rect.top)/scale,dx:event.deltaX*unit/scale,dy:event.deltaY*unit/scale,t:event.timeStamp});
},{passive:false});
}
}
function queueWheel(sample){
if(!state.runtime||state.lastAPKError)return;
const last=state.pendingPointers.at(-1);
if(last&&last.action===8&&last.ownerViewId===sample.ownerViewId){last.dx+=sample.dx;last.dy+=sample.dy;last.x=sample.x;last.y=sample.y;last.t=sample.t;}
else{if(state.pendingPointers.length>=512)return;state.pendingPointers.push(sample);}
flushPendingInputs();
}
function markTouch(event){
const screen=$('android-screen');if(!screen?.getBoundingClientRect)return;
const r=screen.getBoundingClientRect(),scale=r.width/(screen.offsetWidth||r.width||1),mark=document.createElement('span');mark.className='touch-mark';
mark.style.left=`${(event.clientX-r.left)/scale}px`;mark.style.top=`${(event.clientY-r.top)/scale}px`;screen.append(mark);setTimeout(()=>mark.remove(),520);
}
function renderComposeSemantics(snapshot){
if(!document.getElementById('compose-accessibility-style')){
const style=document.createElement('style');style.id='compose-accessibility-style';
style.textContent='.compose-semantic-control:focus-visible{outline:2px solid #315ce8;outline-offset:-2px}.compose-semantic-control::selection{background:transparent;color:transparent}input[type=range].compose-semantic-control{-webkit-appearance:none;appearance:none;background:transparent}input[type=range].compose-semantic-control::-webkit-slider-runnable-track{background:transparent}input[type=range].compose-semantic-control::-webkit-slider-thumb{-webkit-appearance:none;opacity:0}input[type=range].compose-semantic-control::-moz-range-track,input[type=range].compose-semantic-control::-moz-range-thumb{background:transparent;border:0;opacity:0}';
document.head.append(style);
}
const owners=snapshot.composeSemantics?.owners||[];
const treeVersion=snapshot.composeSemantics?.version;
if(owners.length===1&&treeVersion!==undefined){
const o0=owners[0],id0=String(o0.ownerViewId),host0=state.viewElements.get(id0),memo0=host0?._semanticsMemo,layer0=host0?._semanticsLayer;
if(o0.attached&&host0&&layer0&&memo0&&!memo0.hasDynamic&&memo0.ownerCount===1&&memo0.version===treeVersion&&memo0.session===state.viewSession&&memo0.layer===layer0&&layer0.parentNode===host0&&layer0.children.length===memo0.controls.size&&state.composeElements.size===memo0.controls.size&&inAndroidWindow(host0)){
const findView=list=>{for(const v of list){if(String(v.id)===id0)return v;if(v.children?.length){const hit=findView(v.children);if(hit)return hit;}}return null;};
const v0=findView(snapshot.views);
if(v0?.contentRaster&&v0.canvasChildrenCaptured){
bindPointerInput(host0,o0);
return memo0.hasPlacedContent&&v0.contentRaster.drawCalls>0;
}
}
}
const views=new Map(),active=new Set(),layers=new Set();
const visit=view=>{views.set(String(view.id),view);for(const child of view.children||[])visit(child);};
snapshot.views.forEach(visit);
let readyOwners=0;
for(const owner of owners){
const id=String(owner.ownerViewId),view=views.get(id),host=state.viewElements.get(id);
if(!owner.attached||!view?.contentRaster||!view.canvasChildrenCaptured||!host||!inAndroidWindow(host))continue;
const treeVersion=snapshot.composeSemantics?.version,memo=host._semanticsMemo,unchanged=!!memo&&treeVersion!==undefined&&memo.version===treeVersion&&memo.session===state.viewSession&&memo.layer===host._semanticsLayer;
let layer=host._semanticsLayer;
if(!layer){
layer=host._semanticsLayer=document.createElement('div');
layer.className='compose-semantics-layer';
layer.style.cssText='position:absolute;inset:0;padding:0;margin:0;pointer-events:none;overflow:hidden;z-index:2';
}
bindPointerInput(host,owner);
layers.add(layer);
if(unchanged&&!memo.hasDynamic&&layer.parentNode===host&&layer.children.length===memo.controls.size){
for(const key of memo.controls.keys())active.add(key);
if(memo.hasPlacedContent&&view.contentRaster.drawCalls>0)readyOwners++;
continue;
}
const nodes=owner.nodes||[];
if(nodes.length>4096)throw new Error('Compose accessibility tree too large.');
const byId=new Map();
for(let ni=0;ni<nodes.length;ni++)byId.set(nodes[ni].nodeId,nodes[ni]);
const visCache=new Map();
const visible=node=>{
let cur=node,res=true;
const trail=[];
while(cur){
const hit=visCache.get(cur.nodeId);
if(hit!==undefined){res=hit===2;break;}
if(cur.invisibleToUser){res=false;break;}
visCache.set(cur.nodeId,1);
trail.push(cur.nodeId);
cur=byId.get(cur.parentId);
}
const code=res?2:3;
for(let ti=0;ti<trail.length;ti++)visCache.set(trail[ti],code);
return res;
};
const controls=[],controlKeys=[];let hasPlacedContent=false,hasDynamic=false;
for(const node of nodes){
const b=node.boundsInRoot;
if(!node.placed||!b||!Number.isFinite(b.left)||!Number.isFinite(b.top)||!Number.isFinite(b.right)||!Number.isFinite(b.bottom)||b.right<=0||b.bottom<=0||b.left>=owner.width||b.top>=owner.height||!visible(node))continue;
const rawActions=node.actions;
let editable=false,scrollable=false,hasSetProgress=false,activation=undefined;
if(rawActions&&rawActions.length){
for(let ai=0;ai<rawActions.length;ai++){
const an=rawActions[ai].name;
if(an==='SetText')editable=true;
else if(an==='ScrollBy')scrollable=true;
else if(an==='SetProgress')hasSetProgress=true;
else if(activation===undefined&&(an==='OnClick'||an==='Dismiss'||an==='Expand'||an==='Collapse'))activation=an;
}
if(activation!==undefined&&activation!=='OnClick'){
for(let ai=0;ai<rawActions.length;ai++){
const an=rawActions[ai].name;
if(an==='OnClick'){activation='OnClick';break;}
if(an==='Dismiss'&&activation!=='Dismiss')activation='Dismiss';
else if(an==='Expand'&&activation==='Collapse')activation='Expand';
}
}
}
const clickable=!!activation,slider=hasSetProgress&&!!node.rangeInfo;
if(editable||slider)hasDynamic=true;
const texts=[];
if(node.contentDescriptions)for(let ti=0;ti<node.contentDescriptions.length;ti++){const v=node.contentDescriptions[ti];if(typeof v==='string'&&v.length)texts.push(v);}
if(node.texts)for(let ti=0;ti<node.texts.length;ti++){const v=node.texts[ti];if(typeof v==='string'&&v.length)texts.push(v);}
if(!editable&&!clickable&&!scrollable&&!slider&&!texts.length)continue;
const actions=new Set();if(rawActions)for(let ai=0;ai<rawActions.length;ai++)actions.add(rawActions[ai].name);
hasPlacedContent=true;
const key=`${owner.ownerViewId}:${node.nodeId}`,kind=editable?'input':slider?'slider':clickable?'button':'text';
let control=state.composeElements.get(key);
if(control?.dataset.controlKind!==kind)control=null;
if(control&&unchanged&&!editable&&!slider&&memo.controls.get(key)===control){active.add(key);controls.push(control);controlKeys.push(key);continue;}
if(!control){
control=document.createElement(editable?'textarea':slider?'input':clickable?'button':'div');
control.dataset.controlKind=kind;control.className='compose-semantic-control';
const session=state.viewSession;
control.addEventListener('click',event=>event.stopPropagation());
if(editable){
control.spellcheck=false;control.setAttribute('autocomplete','off');control.setAttribute('autocorrect','off');control.setAttribute('autocapitalize','off');
const typing=()=>imeServes(owner.ownerViewId);
const type=op=>queueComposeAction(owner.ownerViewId,node.nodeId,'ime',[op]);
const selection=()=>{
if(session!==state.viewSession||!control._actions?.has('SetSelection')||typing())return;
const start=control.selectionStart??control.value.length,end=control.selectionEnd??control.value.length;
if(start!==end||start===control._caret)return;
control._caret=start;queueComposeAction(owner.ownerViewId,node.nodeId,'SetSelection',[start,start,false]);
};
control.addEventListener('beforeinput',event=>{
if(session!==state.viewSession||event.isComposing||control._composing)return;
const op=keyboardOperation(event,typing());if(!op)return;
event.preventDefault();op.fallbackText=echoEdit(control,op);type(op);
});
control.addEventListener('compositionstart',()=>{control._composing=true;});
control.addEventListener('compositionupdate',event=>{if(session===state.viewSession&&typing())type({kind:'composing',text:String(event.data??''),fallbackText:null});});
control.addEventListener('compositionend',event=>{control._composing=false;if(session===state.viewSession)type({kind:'commit',text:String(event.data??''),fallbackText:control.value});});
control.addEventListener('input',event=>{if(session===state.viewSession&&!event.isComposing&&!control._composing&&!/Composition/.test(event.inputType??'')){queueComposeAction(owner.ownerViewId,node.nodeId,'SetText',[control.value]);control._caret=control.value.length;selection();}});
control.addEventListener('keydown',event=>{
if(session!==state.viewSession||event.isComposing||!typing())return;
const code=CURSOR_KEYS[event.key],ctrl=event.ctrlKey||event.metaKey;
if(code)type({kind:'key',code,meta:(event.shiftKey?META_SHIFT:0)|(ctrl?META_CTRL:0)|(event.altKey?META_ALT:0),fallbackText:null});
else if(ctrl&&!event.altKey&&event.key.toLowerCase()==='a')type({kind:'selectAll',fallbackText:null});
});
control.addEventListener('keyup',event=>{if(['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Home','End','PageUp','PageDown'].includes(event.key)||(event.shiftKey&&event.key.startsWith('Arrow')))selection();});
control.addEventListener('mouseup',()=>{if(!pointerClicks())setTimeout(selection,0);});
control.addEventListener('select',()=>{if(!pointerClicks())selection();});
control.addEventListener('focus',()=>{if(session===state.viewSession&&control._actions.has('RequestFocus'))queueComposeAction(owner.ownerViewId,node.nodeId,'RequestFocus');});
}else if(slider){
control.type='range';
control.addEventListener('input',()=>{if(session===state.viewSession)queueComposeAction(owner.ownerViewId,node.nodeId,'SetProgress',[Number(control.value)]);});
}else if(clickable){
control.type='button';control.addEventListener('click',event=>{event.stopPropagation();if(pointerClicks()&&event.detail>0)return;
if(session===state.viewSession)queueComposeAction(owner.ownerViewId,node.nodeId,control._activation);});
}
control.addEventListener('contextmenu',event=>{
if(session===state.viewSession&&control._actions.has('OnLongClick')&&control.getAttribute('aria-disabled')!=='true'){event.preventDefault();event.stopPropagation();queueComposeAction(owner.ownerViewId,node.nodeId,'OnLongClick');}
});
control.addEventListener('wheel',event=>{
if(session!==state.viewSession||!control._scrollTarget||control._scrollTarget.disabled)return;
event.preventDefault();event.stopPropagation();const unit=event.deltaMode===1?16:event.deltaMode===2?owner.height:1;
queueComposeAction(owner.ownerViewId,control._scrollTarget.nodeId,'ScrollBy',[event.deltaX*unit,event.deltaY*unit]);
},{passive:false});
control.addEventListener('keydown',event=>{
if(editable||event.target!==control||!control._scrollTarget||control._scrollTarget.disabled||!['ArrowDown','ArrowUp','PageDown','PageUp'].includes(event.key))return;
event.preventDefault();const distance=event.key.startsWith('Page')?owner.height*.8:40;
queueComposeAction(owner.ownerViewId,control._scrollTarget.nodeId,'ScrollBy',[0,/Up$/.test(event.key)?-distance:distance]);
});
state.composeElements.set(key,control);
}
active.add(key);control._actions=actions;control._activation=activation;
let scrollTarget=node;const scrollSeen=new Set();
while(scrollTarget&&!scrollSeen.has(scrollTarget.nodeId)){scrollSeen.add(scrollTarget.nodeId);if(scrollTarget.actions?.some(action=>action.name==='ScrollBy'))break;scrollTarget=byId.get(scrollTarget.parentId);}
control._scrollTarget=scrollTarget||null;control.dataset.ownerViewId=id;control.dataset.nodeId=String(node.nodeId);
if(node.testTag)control.dataset.testTag=node.testTag;else delete control.dataset.testTag;
control.style.cssText=`position:absolute;left:${b.left}px;top:${b.top}px;width:${b.right-b.left}px;height:${b.bottom-b.top}px;box-sizing:border-box;min-width:0;min-height:0;margin:0;padding:0;border:0;border-radius:0;background:transparent;color:transparent;text-shadow:none;box-shadow:none;resize:none;overflow:hidden;caret-color:transparent;pointer-events:${editable||clickable||scrollable?'auto':'none'};font:16px sans-serif`;
const label=texts.join(' · ')||node.testTag||(editable?'APK text field':(node.actions||[]).find(action=>action.label)?.label)||'APK action';
control.setAttribute('aria-label',label);control.setAttribute('aria-disabled',String(!!node.disabled));
if(editable){
const pending=state.composeInFlight===key||state.pendingComposeActions.some(action=>action.key===key&&(action.action==='SetText'||action.action==='ime'))||!!control._composing;
if(!pending&&Array.isArray(node.textSelection))control._caret=node.textSelection[0]===node.textSelection[1]?node.textSelection[0]:null;
if(!pending&&document.activeElement===control&&control.value===(node.editableText||'')&&Array.isArray(node.textSelection)&&imeServes(owner.ownerViewId)
&&(control.selectionStart!==node.textSelection[0]||control.selectionEnd!==node.textSelection[1])){try{control.setSelectionRange(Math.min(node.textSelection[0],control.value.length),Math.min(node.textSelection[1],control.value.length));}catch{}}
if(!(document.activeElement===control&&pending)&&control.value!==(node.editableText||'')){
const text=node.editableText||'',focused=document.activeElement===control,fromEnd=control.value.length-(control.selectionEnd??control.value.length);
control.value=text;
if(focused){const[start,end]=Array.isArray(node.textSelection)?node.textSelection:[Math.max(0,text.length-fromEnd),Math.max(0,text.length-fromEnd)];try{control.setSelectionRange(Math.min(start,text.length),Math.min(end,text.length));}catch{}}
}
control.disabled=!!node.disabled;
}else if(slider){
const info=node.rangeInfo;control.min=String(info.start);control.max=String(info.end);control.step=info.steps>0?String((info.end-info.start)/(info.steps+1)):'any';
if(document.activeElement!==control||!state.composeInFlight)control.value=String(info.current);
control.disabled=!!node.disabled;control.style.pointerEvents='none';control.setAttribute('role','slider');control.setAttribute('aria-valuenow',String(info.current));control.setAttribute('aria-valuemin',String(info.start));control.setAttribute('aria-valuemax',String(info.end));
}else{
control.textContent=texts.join(' ');control.tabIndex=clickable&&!node.disabled||scrollable&&!node.disabled?0:-1;
if(clickable)control.disabled=!!node.disabled;
}
const role=String(node.role||'').toLowerCase();
if(editable){control.removeAttribute('role');control.removeAttribute('aria-checked');}
else if(node.toggleState){control.setAttribute('role',role.includes('switch')?'switch':'checkbox');control.setAttribute('aria-checked',node.toggleState==='Indeterminate'?'mixed':String(node.toggleState==='On'));}
else if(slider)control.removeAttribute('aria-checked');
else{control.removeAttribute('aria-checked');if(clickable)control.setAttribute('role','button');else if(!editable)control.removeAttribute('role');}
if(node.selected!==null&&node.selected!==undefined)control.setAttribute('aria-selected',String(node.selected));else control.removeAttribute('aria-selected');
controls.push(control);controlKeys.push(key);
}
reconcileChildren(layer,controls);
if(layer.parentNode!==host)host.append(layer);
host._semanticsMemo=treeVersion===undefined?null:{version:treeVersion,session:state.viewSession,ownerCount:owners.length,layer,hasDynamic,hasPlacedContent,controls:new Map(controlKeys.map((key,i)=>[key,controls[i]]))};
if(hasPlacedContent&&view.contentRaster.drawCalls>0)readyOwners++;
}
for(const element of state.viewElements.values())if(element._semanticsLayer&&!layers.has(element._semanticsLayer))element._semanticsLayer.remove();
for(const[key,control]of state.composeElements)if(!active.has(key)){control.remove();state.composeElements.delete(key);}
return owners.length?readyOwners===owners.length:null;
}
async function flushPendingInputs(){
if(state.inputPromise)return state.inputPromise;
if(state.busy||!state.runtime||!state.pendingInputs.size&&!state.pendingFocus.length&&!state.pendingComposeActions.length&&!state.pendingScrolls.size&&!state.pendingPointers.length&&!state.pendingScrollBys.size)return;
const token=state.operation;
state.inputPromise=(async()=>{
watchInputWait();
while((state.pendingInputs.size||state.pendingFocus.length||state.pendingComposeActions.length||state.pendingScrolls.size||state.pendingPointers.length||state.pendingScrollBys.size)&&!state.busy&&token===state.operation){
if(!state.pendingPointers.length&&state.pendingScrollBys.size){
const[id,delta]=state.pendingScrollBys.entries().next().value;state.pendingScrollBys.delete(id);
try{const snapshot=await whenVmFree(()=>state.runtime.scrollBy(id,delta.dx,delta.dy));if(token===state.operation)renderSnapshot(snapshot);}
catch(error){if(token===state.operation)reportAPKError(error,'List scrolling interrupted');state.pendingScrollBys.clear();break;}
continue;
}
if(state.pendingPointers.length){
while(state.pendingPointers.length>1&&state.pendingPointers[0].action===2&&state.pendingPointers[1].action===2&&state.pendingPointers[0].ownerViewId===state.pendingPointers[1].ownerViewId)state.pendingPointers.shift();
const sample=state.pendingPointers.shift();state.pointerInFlight=sample;(state.pointerLog??=[]).push([sample.action,Math.round(sample.x*10)/10,Math.round(sample.y*10)/10,sample.ownerViewId]);if(state.pointerLog.length>12)state.pointerLog.shift();
try{const snapshot=await whenVmFree(()=>state.runtime.pointer(sample));if(token===state.operation)renderSnapshot(snapshot);}
catch(error){if(token===state.operation)reportAPKError(error,'Pointer input interrupted');state.pendingPointers.length=0;break;}
finally{state.pointerInFlight=null;}
continue;
}
if(state.pendingFocus.length&&(state.pendingFocus[0].focused||!state.pendingInputs.size)){const event=state.pendingFocus.shift();try{const snapshot=await whenVmFree(()=>event.pressed!==undefined?state.runtime.press(event.id,event.pressed,event.x,event.y):state.runtime.focus(event.id,event.focused));if(token===state.operation)renderSnapshot(snapshot);}catch(error){if(token===state.operation)reportAPKError(error,'Callback de foco interrompido');state.pendingFocus.length=0;state.pendingInputs.clear();break;}continue;}
if(!state.pendingInputs.size&&state.pendingScrolls.size){
const[id,position]=state.pendingScrolls.entries().next().value;state.pendingScrolls.delete(id);state.scrollInFlight=id;
try{
const snapshot=await whenVmFree(()=>state.runtime.scroll(id,position.x,position.y));
if(token===state.operation){state.scrollAcknowledging=id;try{renderSnapshot(snapshot);}finally{state.scrollAcknowledging=null;}}
}catch(error){if(token===state.operation)reportAPKError(error,'Scroll callback interrupted');state.pendingScrolls.clear();break;}
finally{state.scrollInFlight=null;}
continue;
}
if(!state.pendingInputs.size&&state.pendingComposeActions.length){
const action=state.pendingComposeActions.shift();
if(action.session!==state.viewSession||action.control&&state.composeElements.get(action.key)!==action.control){appendTrace(`Compose action discarded: node ${action.key} is no longer on screen (${action.action}).`);continue;}
state.composeInFlight=action.key;
try{const snapshot=action.kind==='action-item'?await state.runtime.actionItem(action.modeId,action.itemId):action.action==='ime'?await state.runtime.ime(action.ownerViewId,action.nodeId,action.args):await state.runtime.composeAction(action.ownerViewId,action.nodeId,action.action,action.args);state.composeInFlight=null;if(token===state.operation)renderSnapshot(snapshot);}
catch(error){
if(error?.details?.kind==='compose-semantics-stale-node'){appendTrace(`Compose action discarded by the VM: ${error.message}`);continue;}
if(token===state.operation)reportAPKError(error,'Compose accessibility action interrupted');state.pendingComposeActions.length=0;state.pendingScrolls.clear();break;}
finally{state.composeInFlight=null;}
continue;
}
const[id,text]=state.pendingInputs.entries().next().value;state.pendingInputs.delete(id);state.inputInFlight=id;
try{const snapshot=await state.runtime.input(id,text);if(token===state.operation)renderSnapshot(snapshot);}
catch(error){if(token===state.operation)reportAPKError(error,'Text callback interrupted');state.pendingInputs.clear();break;}
finally{state.inputInFlight=null;}
}
})().finally(()=>{state.inputPromise=null;stopInputWait();});
return state.inputPromise;
}
const INPUT_WAIT_SHOW_MS=350;
let inputWaitTimer=null,inputWaitStart=0,inputWaitBar=null;
const nowMs=()=>globalThis.performance?.now?.()??Date.now();
function inputWaitElement(){
const screen=$('android-screen');if(!screen)return null;
let bar=inputWaitBar?.parentNode===screen?inputWaitBar:(typeof screen.querySelector==='function'?screen.querySelector('.input-wait'):null);
if(!bar){bar=document.createElement('div');bar.className='input-wait';bar.setAttribute('role','status');bar.setAttribute('aria-live','polite');bar.hidden=true;bar.innerHTML='<i aria-hidden="true"></i><span></span>';screen.append(bar);}
inputWaitBar=bar;
return bar;
}
function watchInputWait(){
stopInputWait();inputWaitStart=nowMs();
inputWaitTimer=setInterval(()=>{
const bar=inputWaitElement();if(!bar)return;
const waited=nowMs()-Math.max(inputWaitStart,state.lastSnapshotAt??0);
if(waited<INPUT_WAIT_SHOW_MS){bar.hidden=true;return;}
const beat=state.runtime?.lastHeartbeat,doing=beat?.hostCall??beat?.stack?.[0]??null;
bar.querySelector('span').textContent=`Working… ${(waited/1000).toFixed(1)} s`;
bar.title=doing?`The app is running: ${doing}`:'The app is running';
bar.hidden=false;
},100);
}
function stopInputWait(){if(inputWaitTimer!==null)clearInterval(inputWaitTimer);inputWaitTimer=null;const screen=$('android-screen'),bar=inputWaitBar??(typeof screen?.querySelector==='function'?screen.querySelector('.input-wait'):null);if(bar)bar.hidden=true;}
async function checkView(id,checked){
if(!state.runtime||state.busy)return;
await flushPendingInputs();const token=beginOperation('Updating option in the DEX…');
try{const snapshot=await state.runtime.check(id,checked);if(token===state.operation)renderSnapshot(snapshot);}
catch(error){if(token===state.operation)reportAPKError(error,'Option callback interrupted');}
finally{finishOperation(token);}
}
const inAndroidWindow=element=>$('android-content').contains(element)||$('android-window-layer').contains(element);
function renderWindowSurfaces(surfaces){
const layer=$('android-window-layer'),seen=new Set(),ordered=[];
for(const view of surfaces){
const window=view.windowSurface,id=String(window.id);
if(!Number.isFinite(window.id)||!['x','y','width','height','dimAmount'].every(name=>Number.isFinite(window[name])))throw new Error('The VM returned an invalid Android window.');
seen.add(id);let entry=state.windowSurfaceElements.get(id);
if(!entry){
entry={scrim:document.createElement('div'),box:document.createElement('div'),rootId:view.id};entry.scrim.className='android-window-scrim';entry.box.className='android-window-surface';state.windowSurfaceElements.set(id,entry);
const session=state.viewSession,owner=entry;
for(const[name,action]of[['pointerdown',0],['pointerup',1],['pointercancel',3]])owner.scrim.addEventListener(name,event=>{
if(session!==state.viewSession||!state.runtime||state.lastAPKError||owner.box.dataset.windowKind!=='popup'||event.button>0||state.pendingPointers.length>=512)return;
if(action===0)owner.outsidePointer=event.pointerId;else if(owner.outsidePointer!==event.pointerId)return;else owner.outsidePointer=null;
const rect=owner.box.getBoundingClientRect(),scale=rect.width/(owner.box.offsetWidth||rect.width||1)||1;
state.pendingPointers.push({ownerViewId:owner.rootId,action,x:(event.clientX-rect.left)/scale,y:(event.clientY-rect.top)/scale,t:event.timeStamp,outside:true});
flushPendingInputs();
});
}
entry.rootId=view.id;
entry.scrim.hidden=window.visible===false||!window.modal;entry.scrim.style.background=`rgba(0,0,0,${Math.max(0,Math.min(1,window.dimAmount))})`;entry.scrim.dataset.windowId=id;
entry.box.hidden=window.visible===false;entry.box.dataset.windowId=id;entry.box.dataset.windowKind=String(window.kind);entry.box.dataset.modal=String(!!window.modal);entry.box.dataset.focused=String(!!window.focused);
entry.box.style.left=`${window.x}px`;entry.box.style.top=`${window.y}px`;entry.box.style.width=`${window.width}px`;entry.box.style.height=`${window.height}px`;
reconcileChildren(entry.box,[createView(view)]);ordered.push(entry.scrim,entry.box);
}
for(const id of[...state.windowSurfaceElements.keys()])if(!seen.has(id))state.windowSurfaceElements.delete(id);
reconcileChildren(layer,ordered);
}
function actionModeLayer(){
let layer=$('android-action-mode-layer');
if(!layer?.isConnected){
const windows=$('android-window-layer');if(!windows?.isConnected||!windows.parentNode)return null;
layer=document.createElement('div');layer.id='android-action-mode-layer';layer.className='android-action-mode-layer';
layer.style.cssText='position:absolute;inset:0;overflow:hidden;pointer-events:none;z-index:5';
windows.parentNode.insertBefore(layer,windows.nextSibling);
}
return layer;
}
function queueActionItem(modeId,itemId){
if(!state.runtime||state.lastAPKError)return;
if(state.pendingComposeActions.length>=128){reportAPKError(new Error('The action queue exceeded 128 events; reopen the APK.'),'Input queue interrupted');return;}
state.pendingComposeActions.push({kind:'action-item',key:`action-mode:${modeId}:${itemId}`,modeId,itemId,session:state.viewSession,action:'ActionItem'});
flushPendingInputs();
}
const TOOLBAR_STYLE='position:absolute;pointer-events:auto;background:#fff;border-radius:8px;box-shadow:0 2px 6px #0004;z-index:1';
function toolbarButton(mode,item,metrics,padStart,padEnd,vertical,session){
const element=document.createElement('button');element.type='button';element.textContent=item.title;element.dataset.itemId=String(item.itemId);
if(item.contentDescription)element.setAttribute('aria-label',item.contentDescription);
element.style.cssText=`display:block;box-sizing:border-box;margin:0;border:0;background:transparent;color:#1f1f1f;font:500 ${metrics.textSize}px AndroidRoboto,Roboto,sans-serif;white-space:nowrap;cursor:pointer;height:${metrics.lineHeight}px;min-width:${metrics.buttonMinimumWidth}px;padding:0 ${padEnd}px 0 ${padStart}px;${vertical?'width:100%;text-align:start':''}`;
element.addEventListener('pointerdown',event=>{event.preventDefault();event.stopPropagation();});
element.addEventListener('click',event=>{event.preventDefault();event.stopPropagation();if(session===state.viewSession)queueActionItem(mode.id,item.id);});
return element;
}
function layoutToolbar(toolbar,layer,mode,viewport){
const m=mode.metrics,session=state.viewSession,panel=document.createElement('div'),overflow=document.createElement('div');
toolbar.replaceChildren();toolbar._overflowOpen=false;
panel.className='android-floating-toolbar-main';panel.style.cssText='display:flex;flex-direction:row;align-items:center';
toolbar.append(panel);if(toolbar.parentNode!==layer)layer.append(toolbar);
const toolbarWidth=Math.min(m.preferredWidth,Math.max(0,viewport.right-viewport.left-2*m.marginHorizontal));let available=toolbarWidth,index=0;
for(;index<mode.items.length;index++){
const item=mode.items[index],first=index===0,last=index===mode.items.length-1;
if(!first&&item.requiresOverflow)break;
const element=toolbarButton(mode,item,m,Math.trunc(first?1.5*m.buttonSidePadding:m.buttonSidePadding),Math.trunc(last?1.5*m.buttonSidePadding:m.buttonSidePadding),false,session);panel.append(element);
const itemWidth=Math.min(element.offsetWidth,toolbarWidth);
if(itemWidth<=available-m.overflowButtonWidth||(last&&itemWidth<=available))available-=itemWidth;else{element.remove();break;}
}
if(index>=mode.items.length)return;
const more=document.createElement('button');more.type='button';more.textContent='⋮';more.setAttribute('aria-label','More options');more.setAttribute('aria-expanded','false');
more.style.cssText=`display:block;box-sizing:border-box;margin:0;border:0;background:transparent;color:#1f1f1f;font:700 18px sans-serif;cursor:pointer;width:${m.overflowButtonWidth}px;height:${m.lineHeight}px;padding:0`;
more.addEventListener('pointerdown',event=>{event.preventDefault();event.stopPropagation();});
more.addEventListener('click',event=>{event.preventDefault();event.stopPropagation();toolbar._overflowOpen=!toolbar._overflowOpen;overflow.hidden=!toolbar._overflowOpen;more.setAttribute('aria-expanded',String(toolbar._overflowOpen));toolbar._place?.();});
panel.append(more);
overflow.className='android-floating-toolbar-overflow';overflow.hidden=true;
overflow.style.cssText=`position:absolute;left:0;min-width:100%;background:#fff;border-radius:8px;box-shadow:0 2px 6px #0004;padding:4px 0;max-height:${Math.max(m.minimumOverflowHeight,viewport.bottom-viewport.top-2*m.marginVertical)}px;overflow:auto`;
for(const item of mode.items.slice(index))overflow.append(toolbarButton(mode,item,m,16,16,true,session));
toolbar.append(overflow);
}
function renderActionModes(modes=[]){
const layer=actionModeLayer();if(!layer)return;
if(!Array.isArray(modes)||!modes.length){
if(layer.children?.length||layer.childNodes?.length)layer.replaceChildren();
return;
}
const screen=layer.parentNode,screenRect=screen.getBoundingClientRect(),scale=screenRect.width/(screen.offsetWidth||screenRect.width)||1;
const width=screen.offsetWidth||screenRect.width/scale,height=screen.offsetHeight||screenRect.height/scale,toolbars=[];
for(const mode of Array.isArray(modes)?modes:[]){
const origin=state.viewElements.get(String(mode.originViewId));
if(mode.type!=='floating'||!origin||!inAndroidWindow(origin)||!Array.isArray(mode.items)||!mode.items.length)continue;
if(![...mode.contentRect,...mode.viewport,...mode.viewLocation,...mode.windowLocation].every(Number.isFinite))throw new Error('The VM returned an invalid action bar.');
const box=origin.getBoundingClientRect(),dx=(box.left-screenRect.left)/scale-mode.viewLocation[0],dy=(box.top-screenRect.top)/scale-mode.viewLocation[1];
const m=mode.metrics,content={left:mode.contentRect[0]+dx,top:mode.contentRect[1]+dy,right:mode.contentRect[2]+dx,bottom:mode.contentRect[3]+dy};
const viewport={left:Math.max(0,mode.viewport[0]+dx),top:Math.max(0,mode.viewport[1]+dy),right:Math.min(width,mode.viewport[2]+dx),bottom:Math.min(height,mode.viewport[3]+dy)};
let toolbar=[...layer.children].find(child=>child.dataset.actionMode===String(mode.id));
if(!toolbar){toolbar=document.createElement('div');toolbar.dataset.actionMode=String(mode.id);toolbar.className='android-floating-toolbar';toolbar.setAttribute('role','toolbar');}
toolbar.style.cssText=TOOLBAR_STYLE;
const signature=JSON.stringify([mode.items,m,Math.round(viewport.right-viewport.left),state.viewSession]);
if(toolbar._signature!==signature){toolbar._signature=signature;layoutToolbar(toolbar,layer,mode,viewport);}
else if(toolbar.parentNode!==layer)layer.append(toolbar);
toolbar._place=()=>{
const w=toolbar.firstElementChild?.offsetWidth||0,lineWithMargin=m.lineHeight+2*m.marginVertical;
const above=content.top-viewport.top,below=viewport.bottom-content.bottom;
const y=above>=lineWithMargin?content.top-lineWithMargin:below>=lineWithMargin?content.bottom:below>=m.lineHeight?content.bottom-m.marginVertical:Math.max(viewport.top,content.top-lineWithMargin);
const x=Math.min((content.left+content.right)/2-w/2,viewport.right-w),left=Math.max(mode.windowLocation[0]+dx,x),top=Math.max(mode.windowLocation[1]+dy,y)+m.marginVertical;
toolbar.style.left=`${Math.round(left)}px`;toolbar.style.top=`${Math.round(top)}px`;
const overflow=toolbar.querySelector('.android-floating-toolbar-overflow');
if(overflow&&!overflow.hidden){const down=viewport.bottom-(top+m.lineHeight)>=Math.min(overflow.scrollHeight,m.minimumOverflowHeight)||top-viewport.top<viewport.bottom-top;overflow.style.top=down?`${m.lineHeight}px`:'';overflow.style.bottom=down?'':`${m.lineHeight}px`;}
};
toolbar._place();toolbars.push(toolbar);
}
reconcileChildren(layer,toolbars);
}
function renderSnapshot(snapshot){
const meter=ctx.frameMeter?.enabled?ctx.frameMeter:null,meterAt=meter?nowMs():0,putBefore=runtimeFrames.putMs;
state.lastSnapshotAt=nowMs();
if(runtimeFrames.pending&&state.runtime?.ackFrame)state.runtime.ackFrame(runtimeFrames.seq);
runtimeFrames.pending=null;runtimeFrames.rendered++;if(runtimeFrames.drawn.length<50000)runtimeFrames.drawn.push(Date.now());
if(snapshot&&'ime'in snapshot)state.imeState=snapshot.ime;
if(snapshot?.droppedComposeAction)appendTrace(`Compose action discarded: node ${snapshot.droppedComposeAction.ownerViewId}:${snapshot.droppedComposeAction.nodeId} no longer exists (${snapshot.droppedComposeAction.action}).`);
if(!state.stickyError)state.lastAPKError=null;
state.canGoBack=!!snapshot.canGoBack;hooks.navigationChanged?.(state.canGoBack);
if(snapshot.closed){
delete $('android-device').dataset.headless;
$('android-action-mode-layer')?.replaceChildren();
state.apkRunning=false;hideError();
updateTrace(snapshot);hooks.closed?.(snapshot);return;
}
if(!Array.isArray(snapshot?.views)||!snapshot.views.length)throw new Error('The Activity ran without producing a supported Android Views interface. See the execution log.');
if(snapshot.headless){
$('android-device').dataset.headless='true';
state.apkRunning=true;$('android-device').hidden=state.mode!=='apk';$('android-device').inert=state.mode!=='apk';if(!state.stickyError)hideError();
const composeReady=snapshot.composeSemantics?.owners?.some(owner=>owner.nodes?.length)?true:undefined;
hooks.rendered?.(snapshot,composeReady);
updateTrace(snapshot);
if(snapshot.imeFallback){const f=snapshot.imeFallback;state.imeFallbacks=(state.imeFallbacks??0)+1;appendTrace(`Keyboard: ${f.keys} key(s) without an InputConnection (${f.reason}); ${f.via==='SetText'?'used the SetText action with the field text':'key discarded'}.`);}
notifyParent('apk-lab-snapshot',{activityName:snapshot.activityName,texts:snapshot.texts,counters:snapshot.counters});
if(meter)meter.frame(snapshot,{at:meterAt,drawMs:nowMs()-meterAt,putMs:runtimeFrames.putMs-putBefore});
return;
}
delete $('android-device').dataset.headless;
renderSystemBars(snapshot.systemBars);
const surfaces=snapshot.views.filter(view=>view.windowSurface);
liveShadowKeys=new Set();
reconcileChildren($('android-content'),snapshot.views.filter(view=>!view.windowSurface).map(view=>createView(view)));
renderWindowSurfaces(surfaces);
webviews?.sweep(webViewIds(snapshot.views));
{const content=$('android-content'),background=snapshot.views.find(view=>!view.windowSurface)?.windowBackground;
const bgKey=!background?'none':background.kind==='color'?`c:${background.argb>>>0}`:`d:${background.drawing?.kind}:${background.drawing?.dataURL??background.drawing?.svg??''}`;
if(content._lastWindowBgKey!==bgKey){
content._lastWindowBgKey=bgKey;
content.style.background='';content.style.backgroundColor='#fff';content.style.backgroundImage='';
if(background?.kind==='color'){const a=background.argb>>>0;content.style.backgroundColor=`rgba(${(a>>>16)&255},${(a>>>8)&255},${a&255},${(a>>>24)/255})`;}
else if(background?.kind==='drawable'){const drawing=background.drawing;let url;if(drawing.kind==='raster'){url=drawing.dataURL;if(!pngURLOk(url))throw new Error('Invalid window background raster.');}else{const svg=drawing.svg;if(typeof svg!=='string'||svg.length>2*1024*1024||!svg.trimStart().startsWith('<svg'))throw new Error('Invalid window background vector.');url=`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;}content.style.backgroundImage=`url("${url}")`;content.style.backgroundSize='100% 100%';content.style.backgroundRepeat='no-repeat';}
}
}
for(const key of[...state.shadowElements.keys()])if(!liveShadowKeys.has(key))state.shadowElements.delete(key);
renderNativeCanvasOverlays(snapshot.views);
syncNativeScroll(snapshot.views);
const semanticsStarted=nowMs(),composeReady=renderComposeSemantics(snapshot);runtimeFrames.semanticsMs+=nowMs()-semanticsStarted;
renderActionModes(snapshot.actionModes);
const modalInert=surfaces.some(view=>view.windowSurface.modal&&view.windowSurface.visible!==false);
const contentEl=$('android-content');
if(contentEl.inert!==modalInert)contentEl.inert=modalInert;
$('android-window-layer').inert=false;
if(contentEl.style.padding!=='0px'&&contentEl.style.padding!=='0')contentEl.style.padding='0';
state.apkRunning=true;$('android-device').hidden=state.mode!=='apk';$('android-device').inert=state.mode!=='apk';if(!state.stickyError)hideError();
hooks.rendered?.(snapshot,composeReady);
updateTrace(snapshot);
if(snapshot.imeFallback){const f=snapshot.imeFallback;state.imeFallbacks=(state.imeFallbacks??0)+1;appendTrace(`Keyboard: ${f.keys} key(s) without an InputConnection (${f.reason}); ${f.via==='SetText'?'used the SetText action with the field text':'key discarded'}.`);}
notifyParent('apk-lab-snapshot',{activityName:snapshot.activityName,texts:snapshot.texts,counters:snapshot.counters});
if(meter)meter.frame(snapshot,{at:meterAt,drawMs:nowMs()-meterAt,putMs:runtimeFrames.putMs-putBefore});
}
return{resetWebViews:()=>webviews?.reset(),renderSnapshot,createView,queueComposeAction,flushPendingInputs,bindVM,runtimeFrames,renderSystemBars,updateSystemBarIcons,fitDevice,startClock,dispose};
}

}, new URL("../device-view.js?v=c69b9d5d6e0e", __base).href],
"gl-surfaces.js": [(__e, __r, __m) => {
__def(__e, { createGlSurfaces: () => createGlSurfaces });

function createGlSurfaces({doc=globalThis.document}={}){
const elements=new Map(),waiting=new Map(),stats={frames:0,dropped:0};
function draw(element,frame){
const canvas=element._glCanvas;if(!canvas||!frame.bitmap){frame.bitmap?.close?.();return;}
if(canvas.width!==frame.width)canvas.width=frame.width;if(canvas.height!==frame.height)canvas.height=frame.height;
const context=canvas._bitmapContext??=canvas.getContext('bitmaprenderer');
if(context)context.transferFromImageBitmap(frame.bitmap);else frame.bitmap.close?.();
element.style.backgroundColor=frame.opaque?'#000':element.style.backgroundColor;
stats.frames++;
}
return{
bind(element,info){
if(!info){element._glCanvas?.remove();element._glCanvas=null;if(element._glInfo)elements.delete(element._glInfo.viewId);element._glInfo=null;return;}
let canvas=element._glCanvas;
if(!canvas){
canvas=element._glCanvas=doc.createElement('canvas');canvas.className='android-gl-surface';canvas.setAttribute('aria-hidden','true');
canvas.style.cssText='position:absolute;left:0;top:0;width:100%;height:100%;pointer-events:none;image-rendering:auto';
}
if(canvas.parentNode!==element)element.prepend(canvas);
if(!element.style.position)element.style.position='relative';
element.style.overflow='hidden';element.setAttribute('role','img');element.setAttribute('aria-label','OpenGL ES surface');
element._glInfo=info;elements.set(info.viewId,element);
const pending=waiting.get(info.viewId);if(pending){waiting.delete(info.viewId);draw(element,pending);}
},
frame(frame){
if(!frame)return;const element=elements.get(frame.viewId);
if(element?.isConnected!==false&&element)return draw(element,frame);
const previous=waiting.get(frame.viewId);if(previous){previous.bitmap?.close?.();stats.dropped++;}
waiting.set(frame.viewId,frame);
},
reset(){for(const frame of waiting.values())frame.bitmap?.close?.();waiting.clear();elements.clear();},
stats,
};
}

}, new URL("../gl-surfaces.js?v=c69b9d5d6e0e", __base).href],
"device-settings.js": [(__e, __r, __m) => {
__def(__e, { sanitizeHosts: () => sanitizeHosts, sanitizeProxyUrl: () => sanitizeProxyUrl, proxyState: () => proxyState, relayChannelState: () => relayChannelState, sanitizeCustomIdentity: () => sanitizeCustomIdentity, customIdentityForLoad: () => customIdentityForLoad, DEFAULT_ENGINE: () => DEFAULT_ENGINE, sanitizeSettings: () => sanitizeSettings, defaultDeviceSettings: () => defaultDeviceSettings, SETTINGS_VERSION: () => SETTINGS_VERSION, loadDeviceSettings: () => loadDeviceSettings, saveDeviceSettings: () => saveDeviceSettings, resolveDevice: () => resolveDevice, checkCustomScreen: () => checkCustomScreen, vmDeviceModel: () => vmDeviceModel, deviceForVM: () => deviceForVM });
const { coreMemorySetting } = __r("core-memory.js");
const { isMemoryStep } = __r("memory-budget.js");
const { EVENT_SECONDS_STEPS } = __r("time-limits.js");
const { sanitizeHostMap } = __r("host-map.js");
const { DEFAULT_DEVICE, SCREEN_PRESETS, DEFAULT_CUSTOM_SCREEN, checkCustomScreen, resolveDevice } = __r("device-profile.js");
const { sanitizeLocation } = __r("runtime-permissions.js");
const { sanitizeRendererSetting } = __r("gpu-raster.js");
const { sanitizeMicrogServices } = __r("microg-services.js");
const { RELAY_AUTO_BASE, RELAY_AUTO_PROXY, RELAY_DEFAULT_PORT } = __r("relay-detect.js");
const { tunnelEndpoint } = __r("tcp-tunnel.js");
const { checkCustomIdentity } = __r("device-identity.js");
const { sanitizeAdsConfig } = __r("google-ads-config.js");
const { sanitizeNetworkCondition, DEFAULT_NETWORK_CONDITION } = __r("network-conditions.js");
const KEY='apk-lab-device-v1';
const ALLOWED={screen:[...SCREEN_PRESETS.map(p=>p.id),'custom'],orientation:['portrait','landscape'],connectivity:['online','offline','metered'],navigation:['gesture','buttons']};
const HOST_PATTERN=/^(?:\*|(?:\*\.)?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(?::\d{1,5})?|\[[0-9a-f:.]+\](?::\d{1,5})?|[0-9a-f:]+:[0-9a-f:.]*)$/;
function sanitizeHosts(list){
const entries=Array.isArray(list)?list:typeof list==='string'?list.split(/[\s,]+/):[],out=[];
for(const raw of entries){const host=typeof raw==='string'?raw.trim().toLowerCase():'';if(host&&host.length<=253&&HOST_PATTERN.test(host)&&!out.includes(host))out.push(host);if(out.length>=64)break;}
return out;
}
function sanitizeProxyUrl(value){
if(typeof value!=='string'||!value.trim()||value.length>2048)return'';
try{const url=new URL(value.trim().replace('{url}','TARGET'));const loopback=['localhost','127.0.0.1','[::1]'].includes(url.hostname);if(url.protocol==='https:'||(url.protocol==='http:'&&loopback))return value.trim();}catch{}
return'';
}
function proxyState(raw,detection=null,{inUse=null}={}){
const typed=String(raw??'').trim(),auto=RELAY_AUTO_BASE.replace(/^https?:\/\//,'');
const running=wanted=>inUse&&inUse.url!==wanted?` The app open now still uses ${inUse.url?(inUse.source==='auto'?`the relay at ${auto}`:`the proxy ${hostOfProxy(inUse.url)??inUse.url}`):'no proxy'}; it changes when the app is opened again.`:'';
if(!typed){
const status=detection?.status??'unknown';
if(detection?.found)return{state:'auto',text:`Relay found at ${auto} (automatic)${detection.version?`: APK Lab Relay ${detection.version}`:''}. The app's requests go through it; in Network they show the PROXY badge. Type an address here only for a custom proxy.${running(RELAY_AUTO_PROXY)}`};
if(status==='checking'||status==='unknown')return{state:'checking',text:`Looking for the APK Lab Relay on ${auto}…`};
if(status==='needs-permission')return{state:'off',text:`No relay looked for yet: this browser asks before a page reaches your computer. "Look for the relay" asks once; until then the browser fetches directly (CORS applies).${running('')}`,action:'look'};
if(status==='blocked')return{state:'off',text:`No relay: this browser blocks the page from reaching your computer (site settings › Local network access), so the browser fetches directly (CORS applies).${running('')}`,action:'look'};
return{state:'off',text:`No relay running: the browser fetches directly (CORS applies). Copy and run the command below in a terminal (port ${RELAY_DEFAULT_PORT}) and the lab finds it by itself, or type a custom proxy here.${running('')}`,action:'look'};
}
const kept=sanitizeProxyUrl(typed),host=kept?hostOfProxy(kept):null;
if(kept&&host)return{state:'on',text:`Custom proxy: the app's requests go through ${host}${kept.includes('{url}')?'':' (the target URL is appended at the end)'}. In Network they show the PROXY badge. Empty the field to use the APK Lab Relay found on this computer.${running(kept)}`};
return{state:'refused',text:`Proxy refused, not used: use https://… (or http:// only on localhost / 127.0.0.1), for example https://relay.example.com/?url={url}. Meanwhile ${detection?.found?`the relay found at ${auto} is used`:'the browser fetches directly (CORS applies)'}; empty, the field means "find the APK Lab Relay by itself".`};
}
const hostOfProxy=url=>{try{return new URL(String(url).replace('{url}','x')).host;}catch{return null;}};
function relayChannelState(on,proxyRaw,detection=null){
if(!on)return{state:'off',text:'Parallel relay channel off: every exchange through the relay is a separate browser request (a preflight for most, about 6 at a time).'};
const typed=String(proxyRaw??'').trim(),kept=typed?sanitizeProxyUrl(typed):(detection?.found?RELAY_AUTO_PROXY:'');
if(!kept)return{state:'idle',text:'Parallel relay channel on: it applies to exchanges through the APK Lab Relay, and no relay is in use now.'};
if(!tunnelEndpoint({proxyUrl:kept}))return{state:'warn',text:'Parallel relay channel on, but the custom Proxy is not an APK Lab Relay address (http://127.0.0.1:<port>/?url={url}): exchanges go as separate requests.'};
return{state:'on',text:'Parallel relay channel on: the app\'s exchanges share one WebSocket to the relay, all at once. A relay without it (older than 0.4.0) gets separate requests, as before; Network shows CHANNEL or NO CHANNEL on each entry.'};
}
function sanitizeCustomIdentity(input){
const{on,fields}=checkCustomIdentity(input&&typeof input==='object'?input:null);
return{on,...fields};
}
const customIdentityForLoad=settings=>checkCustomIdentity(settings?.customIdentity).value;
const DEFAULT_ENGINE='wasm';
function sanitizeSettings(input={}){
const out={...DEFAULT_DEVICE,battery:{...DEFAULT_DEVICE.battery},network:{allowedHosts:[],proxyUrl:'',hostMap:[],clientCertHosts:[],clientCertAuto:false,relayChannel:false,condition:{...DEFAULT_NETWORK_CONDITION}},memoryMiB:0,eventSeconds:0,location:sanitizeLocation(null)};
if(input.network&&typeof input.network==='object'){out.network.allowedHosts=sanitizeHosts(input.network.allowedHosts);out.network.proxyUrl=sanitizeProxyUrl(input.network.proxyUrl);out.network.hostMap=sanitizeHostMap(input.network.hostMap);out.network.clientCertHosts=sanitizeHosts(input.network.clientCertHosts).filter(host=>host!=='*');out.network.clientCertAuto=input.network.clientCertAuto!==false;out.network.relayChannel=input.network.relayChannel===true;out.network.condition=sanitizeNetworkCondition(input.network.condition);}
for(const[name,values]of Object.entries(ALLOWED))if(values.includes(input[name]))out[name]=input[name];
{const custom=checkCustomScreen(input.customScreen);out.customScreen=custom.value??DEFAULT_CUSTOM_SCREEN;if(out.screen==='custom'&&!custom.value)out.screen=DEFAULT_DEVICE.screen;}
if(Number.isFinite(Number(input.fontScale)))out.fontScale=Math.min(2,Math.max(0.85,Number(input.fontScale)));
if(Number.isFinite(Number(input.animatorScale)))out.animatorScale=Math.min(10,Math.max(0,Number(input.animatorScale)));
if(Number.isFinite(Number(input.statusBarHeightDp))&&input.statusBarHeightDp!==null&&input.statusBarHeightDp!=='')out.statusBarHeightDp=Math.min(64,Math.max(16,Number(input.statusBarHeightDp)));
if(isMemoryStep(Number(input.memoryMiB))&&input.memoryMiB!==null&&input.memoryMiB!==''&&input.memoryMiB!==true)out.memoryMiB=Number(input.memoryMiB);
if(EVENT_SECONDS_STEPS.includes(Number(input.eventSeconds))&&input.eventSeconds!==null&&input.eventSeconds!==''&&input.eventSeconds!==true)out.eventSeconds=Number(input.eventSeconds);
if(typeof input.darkTheme==='boolean')out.darkTheme=input.darkTheme;
if(typeof input.hour24==='boolean')out.hour24=input.hour24;
out.location=sanitizeLocation(input.location);
out.raster={motionScale:[1,0.75,0.5,0.35,0.25].includes(Number(input.raster?.motionScale))?Number(input.raster.motionScale):1,navigation:input.raster?.navigation===true,stillScale:[1,0.9,0.8].includes(Number(input.raster?.stillScale))?Number(input.raster.stillScale):1};
out.renderer=sanitizeRendererSetting(input.renderer);
out.headlessRender=input.headlessRender===true;
out.engine=input.engine==='wasm'||input.engine==='js'?input.engine:DEFAULT_ENGINE;
out.coreMemory=coreMemorySetting(input.coreMemory);
out.layoutBounds=input.layoutBounds===true;
out.frameGraph=input.frameGraph===true;
out.arm64Native=input.arm64Native===true;
out.arm64Translate=input.arm64Translate!==false;
out.prepareFromLastRun=input.prepareFromLastRun!==false;
out.schedulingOf25=input.schedulingOf25===true;
out.hardwareWindow=input.hardwareWindow!==false;
out.glesCpu=input.glesCpu===true;
out.loadImage=input.loadImage===true;
out.realThreads=input.realThreads===true;
out.microg=input.microg===true;
out.customIdentity=sanitizeCustomIdentity(input.customIdentity);
out.microgServices=sanitizeMicrogServices(input.microgServices);
out.ads=sanitizeAdsConfig(input.ads,{defaultEnabled:false});
if(typeof input.locale==='string'&&/^[a-z]{2}-[A-Z]{2}$/.test(input.locale))out.locale=input.locale;
if(typeof input.timeZone==='string'&&input.timeZone.length<64){try{if(input.timeZone)new Intl.DateTimeFormat('en-US',{timeZone:input.timeZone});out.timeZone=input.timeZone;}catch{}}
if(input.battery&&typeof input.battery==='object'){out.battery.level=Math.min(100,Math.max(0,Math.round(Number(input.battery.level)||0)));out.battery.charging=!!input.battery.charging;}
return out;
}
function defaultDeviceSettings(){return sanitizeSettings({network:{allowedHosts:['*'],relayChannel:true,clientCertAuto:true},animatorScale:1,ads:{enabled:true}});}
const SETTINGS_VERSION=8;
const OLD_DEFAULT_RELAY=/^http:\/\/(?:127\.0\.0\.1|localhost):8787\/[A-Za-z0-9_-]{8,128}\/\?url=\{url\}$/;
function loadDeviceSettings(){
try{
const text=globalThis.localStorage?.getItem(KEY);if(!text)return defaultDeviceSettings();
const stored=JSON.parse(text);
if(stored&&typeof stored==='object'&&!(stored.version>=2)&&!sanitizeHosts(stored.network?.allowedHosts).length)stored.network={...(stored.network??{}),allowedHosts:['*']};
if(stored&&typeof stored==='object'&&!(stored.version>=3)){delete stored.engine;delete stored.renderer;}
if(stored&&typeof stored==='object'&&!(stored.version>=6))stored.animatorScale=1;
if(stored&&typeof stored==='object'&&!(stored.version>=5))stored.raster={...(stored.raster??{}),motionScale:1,navigation:false};
if(stored&&typeof stored==='object'&&!(stored.version>=7)){const network={...(stored.network??{}),relayChannel:true};if(OLD_DEFAULT_RELAY.test(String(network.proxyUrl??'').trim()))network.proxyUrl='';stored.network=network;}
if(stored&&typeof stored==='object'&&!(stored.version>=8)&&!stored.ads)stored.ads={enabled:true};
return sanitizeSettings(stored);
}catch{return defaultDeviceSettings();}
}
function saveDeviceSettings(settings){try{globalThis.localStorage?.setItem(KEY,JSON.stringify({...settings,version:SETTINGS_VERSION}));return true;}catch{return false;}}

function vmDeviceModel(settings){const{raster,eventSeconds,memoryMiB,coreMemory,engine,...device}=deviceForVM(settings);return device;}
function deviceForVM(settings){const{location,ads,renderer,headlessRender,microg,microgServices,customIdentity,arm64Native,arm64Translate,glesCpu,hardwareWindow,schedulingOf25,prepareFromLastRun,layoutBounds,frameGraph,...device}=settings;return device;}

}, new URL("../device-settings.js?v=c69b9d5d6e0e", __base).href],
"player/frame-controller.js": [(__e, __r, __m) => {
__def(__e, { SCREENSHOT_GAP_MS: () => SCREENSHOT_GAP_MS, PLUGIN_OUTPUT_MS: () => PLUGIN_OUTPUT_MS, MAX_STREAM_BATCH: () => MAX_STREAM_BATCH, createFrameController: () => createFrameController });

const { configToSettings, parseConfig, settingsToConfig, labConfigOf, describeError, envelope, stubListsFromSnapshot, MAX_APK_BYTES, DEVICE_KEYS, STREAMS, PERMISSION_DIALOG } = __r("player/protocol.js");
const { buildDiagnosticReport } = __r("diagnostic-report.js");
const formatApiGapReport = (...__a) => __r("api-gap-scan.js").formatApiGapReport(...__a);
const { sanitizeSettings, deviceForVM } = __r("device-settings.js");
const normalizeMock = (...__a) => __r("endpoint-mocks.js").normalizeMock(...__a), validateMock = (...__a) => __r("endpoint-mocks.js").validateMock(...__a);
const parseMethodSpec = (...__a) => __r("method-overrides.js").parseMethodSpec(...__a);
const { sanitizeConfig: sanitizePermissionConfig, answerDialog, emptyConfig } = __r("runtime-permissions.js");
const { normalizeIntentRequest } = __r("intent-resolver.js");
const { buildDeepLinkRequest, describeDeepLink, DEFAULT_ACTION } = __r("deep-link-panel.js");
const buildLayoutBoundsElements = (...__a) => __r("compose-inspector-panel.js").buildLayoutBoundsElements(...__a);
const { screenFromSnapshot, screenKey, layoutBoundsElementOut, outputsOf, MAX_LOG_BATCH } = __r("plugin-host.js");
const { normalizePlugin, validatePlugin, MAX_PLUGINS } = __r("plugin-store.js");
const { rowToEntry } = __r("logcat.js");
const { parseRule, describeRule, ruleKey, hitText } = __r("host-map.js");
const SCREENSHOT_GAP_MS=250,PLUGIN_OUTPUT_MS=100,MAX_STREAM_BATCH=MAX_LOG_BATCH;
const LAB_LIVE=['methodOverrides','ignoredActivities','endpointMocks','permissions','location','permissionDialog'];
const callError=(code,message)=>Object.assign(new Error(message),{code});
const isPlain=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const shortText=(value,max,what)=>{if(value===undefined||value===null)return undefined;if(typeof value!=='string'||value.length>max)throw callError('bad-args',`${what} must be a string of at most ${max} characters`);return value;};
function createFrameController({vm,state,deviceState,post,fetchImpl=globalThis.fetch?.bind(globalThis),hooks={},createPluginHost=null,captureImage=null,now=()=>(globalThis.performance?.now?.()??Date.now())}){
let view=null,source=null,config={},lastActivity=null,destroyed=false,chain=Promise.resolve(),inflight=0,oomSeen=0,lastStubs={void:[],returns:[],classes:[]},packageName='',tolerateRunning='off';const dropped=[];
let lastSnapshot=null,lastScreenKey=null,frameCount=0,inventory=null,permConfig=emptyConfig(),lastError=null,lastShotAt=-Infinity,loaded={memoryMiB:0,strictCrash:false,engine:'js'};
let statuses={methodOverrides:[],ignoredActivities:[],endpointMocks:[]};
let rendererStatus=null;
const rendererOut=status=>({requested:status?.requested??deviceState.settings.renderer??'cpu',active:status?.active??'cpu',reason:status?.reason??null,api:status?.api??null,gpuRenderer:status?.gpuRenderer??null});
const subscribed={logcat:false,network:false,screen:false};let logcatSent=false;
let pluginHost=null,pluginTimer=null;const pluginChanged=new Set();
const pendingPermissions=new Map();
let lastFreshenAt=-Infinity;
async function freshenSemantics(){
if(!state.runtime||!state.apkRunning||typeof vm.refreshSemantics!=='function')return;
const token=state.operation;if(state.inputPromise)await state.inputPromise.catch(()=>{});
if(state.busy||token!==state.operation)return;
const snapshot=await vm.refreshSemantics();if(snapshot&&token===state.operation)view.renderSnapshot(snapshot);
}
const send=(type,payload)=>post(envelope(type,payload));
const tolerate=()=>config.tolerateMissing??'off';
const fail=(error,phase)=>{
lastError=error;
const info=describeError(error,phase,{packageName,tolerateMissing:tolerateRunning});
if(!error?.stubLists&&lastStubs.void.length+lastStubs.returns.length+lastStubs.classes.length){info.stubs=lastStubs;}
hooks.error?.(info);send('error',info);
};
const apiGapsText=async()=>{if(!vm.apiGaps&&vm.worker){try{await vm.requestApiGaps?.(3500);}catch{}}return vm.apiGaps?formatApiGapReport(vm.apiGaps):'(The static API estimate was not computed: no APK is loaded or its scan did not finish in time. Ask again, or run scripts/report-apk-api-gaps.mjs on the APK.)';};
const diagnostics=async id=>{
const gapsText=await apiGapsText();const{text}=buildDiagnosticReport({error:{message:'diagnostics requested (no error)'},product:'APK Player',packageName:packageName||'APK',tolerateMissing:tolerateRunning,stubs:[...lastStubs.void,...lastStubs.returns,...lastStubs.classes],apiGaps:gapsText});
return{id,stubs:lastStubs,tolerateMissing:tolerateRunning,packageName,report:text.slice(0,65000)};
};
const clearPending=()=>{state.pendingInputs.clear();state.pendingFocus.length=0;state.pendingComposeActions.length=0;state.pendingScrolls.clear();state.pendingPointers.length=0;state.pendingScrollBys.clear();};
const clearShownError=()=>{state.stickyError=false;state.lastAPKError=null;hooks.cleared?.();};
const enqueue=work=>{inflight++;chain=chain.then(()=>(destroyed?undefined:work())).catch(error=>fail(error,'operation')).finally(()=>{inflight--;});return chain;};
const serial=work=>{inflight++;const result=chain.then(()=>{if(destroyed)throw callError('destroyed','The player was destroyed.');return work();});chain=result.catch(()=>{}).finally(()=>{inflight--;});return result;};
const waitIdle=async(ms=5000)=>{for(let waited=0;vm.pending&&waited<ms;waited+=25)await new Promise(resolve=>setTimeout(resolve,25));};
const running=()=>state.runtime===vm&&state.apkRunning;
const applyConfig=patch=>{
const{config:parsed,rejected}=parseConfig(patch);
if(parsed.endpointMocks)parsed.endpointMocks=parsed.endpointMocks.map(normalizeMock);
const next={...config,...parsed},{settings,rejected:more}=configToSettings(next);
config=next;deviceState.settings=settings;return{settings,rejected:[...rejected,...more],parsed};
};
const manifestOf=()=>(inventory?{usesSdk:inventory.usesSdk,usesPermissions:inventory.usesPermissions??[],declaredPermissions:inventory.declaredPermissions??[]}:{});
const dialogMode=()=>config.permissionDialog??'none';
const wantsLogcat=()=>subscribed.logcat||!!pluginHost?.wantsLogs;
const syncLogcat=(force=false)=>{
const wanted=wantsLogcat();if(!vm.worker||typeof vm.setLogcatStreaming!=='function'||(!force&&wanted===logcatSent))return Promise.resolve();
logcatSent=wanted;return vm.setLogcatStreaming(wanted).catch(()=>{});
};
const chunks=rows=>{const out=[];for(let at=0;at<rows.length;at+=MAX_STREAM_BATCH)out.push(rows.slice(at,at+MAX_STREAM_BATCH));return out.length?out:[[]];};
vm.onLogcat=message=>{
pluginHost?.logcat(message);
if(!subscribed.logcat||message?.count)return;
chunks(Array.isArray(message?.rows)?message.rows:[]).forEach((rows,index)=>send('logcat',{entries:rows.map(rowToEntry),reset:index===0&&!!message.reset,dropped:message.dropped|0,total:message.total|0}));
};
vm.onNetlog=message=>{
pluginHost?.netlog(message);
if(!subscribed.network)return;
chunks(Array.isArray(message?.rows)?message.rows:[]).forEach((rows,index)=>send('network',{entries:rows,reset:index===0&&!!message.reset,dropped:message.dropped|0,total:message.total|0}));
};
const pluginSummary=plugin=>({id:plugin.id,name:plugin.name,enabled:plugin.enabled,packageFilter:plugin.packageFilter,status:plugin.status,reason:plugin.reason??'',badge:plugin.output.badge,blocks:plugin.output.blocks.slice(),outputs:outputsOf(plugin.output),
buttons:(plugin.buttons??[]).map(button=>({id:button.id,label:button.label,disabled:!!button.disabled,busy:!!button.busy})),
console:plugin.console.slice(-50).map(line=>({...line})),errors:plugin.errors.slice(-20).map(error=>({...error})),errorCount:plugin.errorCount});
const flushPlugins=()=>{pluginTimer=null;for(const id of pluginChanged){const plugin=pluginHost?.get(id);send('plugin-output',{plugin:plugin?pluginSummary(plugin):{id,removed:true,blocks:[]}});}pluginChanged.clear();};
function ensurePluginHost(){
if(pluginHost)return pluginHost;
if(typeof createPluginHost!=='function')throw callError('unsupported','Plugins are not available in this frame.');
pluginHost=createPluginHost({vm,freshen:freshenSemantics,getPackage:()=>packageName||null,onChange:id=>{pluginChanged.add(id);if(pluginTimer===null)pluginTimer=setTimeout(flushPlugins,PLUGIN_OUTPUT_MS);},onLogStreaming:()=>{syncLogcat();}});
if(lastSnapshot)pluginHost.snapshot(lastSnapshot);
return pluginHost;
}
const describeRequest=request=>({id:request.id,requestCode:request.requestCode??null,appLabel:String(request.appLabel??''),
dialogs:(request.dialogs??[]).map(dialog=>({group:String(dialog.group),section:String(dialog.section??''),label:String(dialog.label??''),question:String(dialog.question??'').replace('%s',request.appLabel??''),permissions:[...(dialog.permissions??[])],oneTime:!!dialog.oneTime}))});
vm.onPermissionRequest=request=>{
const mode=dialogMode();
if(mode==='none'||(mode==='frame'&&typeof hooks.permissionDialog!=='function')){vm.permissionResponse(request.id,null);return;}
permConfig=sanitizePermissionConfig(request.config??permConfig);
pendingPermissions.set(request.id,request);
const described=describeRequest(request);
if(mode==='host'){send('permission-request',{request:described});return;}
Promise.resolve().then(()=>hooks.permissionDialog(described)).then(answers=>answerPermission(request.id,answers),()=>answerPermission(request.id,null));
};
vm.onPermissionConfig=next=>{permConfig=sanitizePermissionConfig(next);send('permission-config',{config:permConfig});};
function answerPermission(id,answers){
const request=pendingPermissions.get(id);if(!request)return false;
pendingPermissions.delete(id);
if(answers===null||answers===undefined){vm.permissionResponse(id,null);return true;}
let next=sanitizePermissionConfig(request.config??permConfig);
(request.dialogs??[]).forEach((dialog,index)=>{next=answerDialog(next,manifestOf(),dialog,Array.isArray(answers)?answers[index]:answers);});
permConfig=next;vm.permissionResponse(id,next);send('permission-config',{config:next});
return true;
}
async function resolveOverrides(list,rejected){
const out=[];
for(const[index,row]of list.entries()){
const spec=parseMethodSpec(row.method);
if(spec.ok&&spec.result===null&&typeof vm.searchMethods==='function'){
try{
const{returnTypes}=await vm.searchMethods({owner:spec.owner,name:spec.name,parameters:spec.parameters});
if(returnTypes.length===1){out.push({...row,method:`${spec.owner}->${spec.name}(${spec.parameters.join('')})${returnTypes[0]}`});continue;}
rejected.push(`methodOverrides[${index}] (${returnTypes.length?`more than one return type: ${returnTypes.join(', ')}; write the type`:'no method with this name and parameters in the APK'})`);
}catch(error){rejected.push(`methodOverrides[${index}] (${String(error?.message??error).slice(0,200)})`);}
}
out.push(row);
}
return out;
}
async function pushLab(keys,rejected){
if(!vm.worker)return;
const attempt=async(key,work)=>{try{await work();}catch(error){rejected.push(`${key} (the VM did not apply it: ${String(error?.message??error).slice(0,200)})`);}};
if((keys.has('permissions')||keys.has('location')||keys.has('permissionDialog'))&&typeof vm.setPermissions==='function'){
const payload={dialogs:dialogMode()!=='none'};if(keys.has('permissions'))payload.config=permConfig;if(keys.has('location'))payload.location=config.location??null;
await attempt('permissions',()=>vm.setPermissions(payload));
}
if(keys.has('methodOverrides')&&typeof vm.setMethodOverrides==='function')await attempt('methodOverrides',async()=>{statuses.methodOverrides=await vm.setMethodOverrides(await resolveOverrides(config.methodOverrides??[],rejected));});
if(keys.has('ignoredActivities')&&typeof vm.setIgnoredActivities==='function')await attempt('ignoredActivities',async()=>{statuses.ignoredActivities=await vm.setIgnoredActivities((config.ignoredActivities??[]).filter(row=>row.name));});
if(keys.has('endpointMocks')&&typeof vm.setEndpointMocks==='function'){
(config.endpointMocks??[]).forEach((mock,index)=>{const{errors}=validateMock(mock);if(errors.length)rejected.push(`endpointMocks[${index}] (${errors.map(error=>error.message).join(' ')})`);});
await attempt('endpointMocks',async()=>{statuses.endpointMocks=await vm.setEndpointMocks(config.endpointMocks??[]);});
}
}
const loadKeys=()=>{
const keys=new Set();
if(config.permissions||config.location!==undefined||dialogMode()!=='none'||Object.keys(permConfig.states).length||Object.keys(permConfig.denials).length){keys.add('permissions');keys.add('permissionDialog');if(config.location!==undefined)keys.add('location');}
for(const key of['methodOverrides','ignoredActivities','endpointMocks'])if(config[key]?.length)keys.add(key);
return keys;
};
const copyStatuses=()=>({methodOverrides:statuses.methodOverrides.map(item=>({...item})),ignoredActivities:statuses.ignoredActivities.map(item=>({...item})),endpointMocks:statuses.endpointMocks.map(item=>({...item}))});
const effective=settings=>({...settingsToConfig(settings),tolerateMissing:tolerate(),...labConfigOf(config,settings)});
const operations={
beginOperation(){state.busy=true;return++state.operation;},
finishOperation(token){if(token!==state.operation)return;state.busy=false;if(state.pendingInputs.size||state.pendingFocus.length||state.pendingComposeActions.length||state.pendingScrolls.size||state.pendingPointers.length||state.pendingScrollBys.size)view?.flushPendingInputs();},
reportAPKError(error,title){
state.lastAPKError={error,title};clearPending();hooks.interrupted?.(error);
if(error?.navigation)state.canGoBack=!!error.navigation.canGoBack;
if(!vm.worker){state.runtime=null;state.apkRunning=false;}
fail(error,title||'runtime');
},
async clickView(id){
if(!state.runtime)return;
state.pendingClicks=(state.pendingClicks??0)+1;
try{
for(let waited=0;state.busy&&waited<15000;waited+=10){await new Promise(resolve=>setTimeout(resolve,10));if(!state.runtime||destroyed)return;}
if(state.busy)return;
await view.flushPendingInputs();
if(state.busy){for(let waited=0;state.busy&&waited<15000;waited+=10)await new Promise(resolve=>setTimeout(resolve,10));if(state.busy||!state.runtime)return;}
const token=operations.beginOperation();
try{const snapshot=await state.runtime.click(id);if(token===state.operation)view.renderSnapshot(snapshot);}
catch(error){if(token===state.operation)operations.reportAPKError(error,'click');}
finally{operations.finishOperation(token);}
}finally{state.pendingClicks--;}
},
snapshotRendered(snapshot){
if(snapshot?.droppedEvent||snapshot?.droppedComposeAction)dropped.push(snapshot.droppedEvent??snapshot.droppedComposeAction);
if(snapshot&&('missingVoid'in snapshot||'missingReturns'in snapshot||'missingClasses'in snapshot))lastStubs=stubListsFromSnapshot(snapshot);
if(snapshot){lastSnapshot=snapshot;frameCount++;pluginHost?.snapshot(snapshot);hooks.rendered?.(snapshot,deviceState.settings);}
const health=snapshot?.vmHealth;
if(health&&health.oomCount>oomSeen){
oomSeen=health.oomCount;fail(Object.assign(new Error(`java.lang.OutOfMemoryError: ${health.lastOom?.reason??'heap exhausted'} (${health.liveObjects} live objects, limit ${health.limit})`),{details:{kind:'java-heap-exhausted',...health,heap:health.heapCensus}}),'runtime');
}
if(snapshot&&subscribed.screen)sendScreen(false);
if(!snapshot?.activityName)return;
if(snapshot.activityName!==lastActivity){const first=lastActivity===null;lastActivity=snapshot.activityName;if(!first)send('activity-changed',{activity:snapshot.activityName,canGoBack:!!snapshot.canGoBack});}
},
navigationChanged(){},
closed(){send('closed');},
};
function sendScreen(force){
const screen=screenFromSnapshot(lastSnapshot,{packageName:packageName||null,frame:frameCount}),key=screenKey(screen);
if(!force&&key===lastScreenKey)return;lastScreenKey=key;send('screen',{screen});
}
let dataKey=null;
const reportData=status=>{
if(!status)return;const key=`${status.enabled}|${status.bytes}|${status.files}|${status.overLimit}|${status.error??''}`;if(key===dataKey)return;dataKey=key;
send('data-status',{status:{enabled:!!status.enabled,bytes:status.bytes|0,files:status.files|0,limitBytes:status.limitBytes|0,restoredFiles:status.restoredFiles|0,overLimit:!!status.overLimit,error:status.error??null}});
};
vm.onAppData=reportData;
async function load(buffer,activity,dataOptions={}){
state.viewSession++;clearPending();state.runtime=null;state.apkRunning=false;lastActivity=null;oomSeen=0;lastStubs={void:[],returns:[],classes:[]};packageName='';tolerateRunning=tolerate();lastError=null;lastSnapshot=null;lastScreenKey=null;inventory=null;
pendingPermissions.clear();statuses={methodOverrides:[],ignoredActivities:[],endpointMocks:[]};pluginHost?.vmChanged();clearShownError();
const token=operations.beginOperation();
try{
const keep=buffer.slice(0);source.bytes=keep;
const settings=deviceState.settings;loaded={memoryMiB:settings.memoryMiB??0,strictCrash:config.strictCrash===true,engine:settings.engine??'js'};
const result=await vm.load(buffer,{device:deviceForVM(settings),tolerateMissing:tolerateRunning,strictCrash:loaded.strictCrash,webview:config.webview==='on',keepData:source.keepData,clearData:!!dataOptions.clearData,motionRaster:deviceState.motionRaster!==false,memoryMiB:loaded.memoryMiB,eventSeconds:settings.eventSeconds??0,logcatStreaming:wantsLogcat(),renderer:settings.renderer??'cpu',textScale:Math.min(4,Math.max(1,Math.ceil(globalThis.devicePixelRatio||1))),engine:loaded.engine,coreMemory:settings.coreMemory,realThreads:settings.realThreads===true||config.realThreads===true,loadImage:settings.loadImage===true||config.loadImage===true,prepareFromLastRun:settings.prepareFromLastRun!==false&&config.prepareFromLastRun!==false});if(token!==state.operation)return;rendererStatus=result.renderer??null;
logcatSent=wantsLogcat();dataKey=null;reportData(result.appData);
state.runtime=vm;state.inventory=result.inventory;inventory=result.inventory;packageName=String(result.inventory?.packageName||'');
const rejected=[];await pushLab(loadKeys(),rejected);if(token!==state.operation)return;
pluginHost?.vmChanged();
const snapshot=await vm.launch(activity||undefined);if(token!==state.operation)return;
view.renderSnapshot(snapshot);
const inv=result.inventory;send('ready',{activity:snapshot.activityName||'',inventory:{packageName:String(inv.packageName||''),activities:Array.isArray(inv.activities)?inv.activities.map(value=>String(value.name??value)).slice(0,64):[]},statuses:copyStatuses(),rejected});
}finally{operations.finishOperation(token);}
}
async function bytesOf(message){
if(message.apk)return message.apk;
if(!fetchImpl)throw new Error('fetch is not available in this frame');
const response=await fetchImpl(message.url,{cache:'no-store',credentials:'omit'});
if(!response.ok)throw Object.assign(new Error(`Could not load the APK (HTTP ${response.status}).`),{details:{kind:'apk-fetch-failed',status:response.status}});
const buffer=await response.arrayBuffer();if(buffer.byteLength>MAX_APK_BYTES)throw Object.assign(new Error('The APK exceeds 1 GiB.'),{details:{kind:'apk-too-large'}});
return buffer;
}
const requireRunning=()=>{if(state.runtime!==vm||!vm.worker)throw callError('no-apk','No APK is running in the player.');};
function hostRedirectLines(){
const table=new Map((lastSnapshot?.hostMap??[]).map(record=>[record.key,record]));
return(deviceState.settings.network.hostMap??[]).filter(rule=>rule.enabled!==false).map(rule=>[rule,parseRule(rule)]).filter(([,parsed])=>!parsed.error&&!parsed.empty).map(([rule,parsed])=>`${describeRule(parsed)} (${hitText(table.get(ruleKey(rule)))})`);
}
const calls={
reloadActivity(args){
const mode=args?.mode??'recreate';if(mode!=='recreate'&&mode!=='reopen')throw callError('bad-args','mode must be "recreate" or "reopen"');
return serial(async()=>{
requireRunning();await waitIdle();await view?.flushPendingInputs();const token=operations.beginOperation();
try{const snapshot=await vm.reloadActivity({mode});if(token===state.operation&&snapshot)view.renderSnapshot(snapshot);return{activity:snapshot?.activityName??null};}
catch(error){if(token===state.operation)operations.reportAPKError(error,'reload');throw callError('vm',String(error?.message??error).slice(0,2000));}
finally{operations.finishOperation(token);}
});
},
openIntent(args){
const data=shortText(args.data??args.link,4096,'data'),action=shortText(args.action,512,'action'),component=shortText(args.component,512,'component'),type=shortText(args.type,256,'type');
const category=args.category??args.categories;if(category!==undefined&&!(typeof category==='string'?category.length<=512:Array.isArray(category)&&category.length<=16&&category.every(item=>typeof item==='string'&&item.length<=512)))throw callError('bad-args','category must be a string or at most 16 strings');
if(args.extras!==undefined&&!(isPlain(args.extras)&&Object.keys(args.extras).length<=64&&Object.entries(args.extras).every(([key,value])=>key.length<=256&&(typeof value!=='string'||value.length<=4096))))throw callError('bad-args','extras must be an object of at most 64 string, number or boolean values');
let request;
try{request=normalizeIntentRequest({...buildDeepLinkRequest({link:data??'',action:action??DEFAULT_ACTION,component:component??'',type:type??''}),type,category,extras:args.extras});}
catch(error){throw callError('bad-args',String(error?.message??error));}
return serial(async()=>{
requireRunning();await waitIdle();await view?.flushPendingInputs();const token=operations.beginOperation();
try{
const{deepLink,snapshot}=await vm.startIntent(request);
if(token===state.operation&&snapshot)view.renderSnapshot(snapshot);
return{deepLink:JSON.parse(JSON.stringify(deepLink??null)),...describeDeepLink(deepLink)};
}catch(error){if(token===state.operation)operations.reportAPKError(error,'intent');throw callError('vm',String(error?.message??error).slice(0,2000));}
finally{operations.finishOperation(token);}
});
},
async inspectCompose(args){
const maxNodes=args.maxNodes??2000;if(!Number.isSafeInteger(maxNodes)||maxNodes<1||maxNodes>4000)throw callError('bad-args','maxNodes must be an integer from 1 to 4000');
requireRunning();return vm.inspectCompose({maxNodes});
},
async layoutBounds(args){
if(args.names!==undefined&&typeof args.names!=='boolean')throw callError('bad-args','names must be a boolean');
if(!lastSnapshot)return[];
if(lastSnapshot.composeSemanticsStale&&(lastSnapshot.headless||!lastSnapshot.composeSemantics||performance.now()-lastFreshenAt>=150)){lastFreshenAt=performance.now();try{await freshenSemantics();}catch{}}
if(!lastSnapshot)return[];
let inspection=null;if(args.names!==false&&vm.worker&&typeof vm.inspectCompose==='function'){try{inspection=await vm.inspectCompose({maxNodes:2000});}catch{inspection=null;}}
return buildLayoutBoundsElements(inspection,lastSnapshot).map(layoutBoundsElementOut);
},
async screenshot(args){
const key=shortText(args.key,200,'key'),type=shortText(args.type,32,'type');
if(args.maxWidth!==undefined&&!(Number.isFinite(args.maxWidth)&&args.maxWidth>=16&&args.maxWidth<=4096))throw callError('bad-args','maxWidth must be a number from 16 to 4096');
if(typeof captureImage!=='function')throw callError('unsupported','Screen capture is not available in this frame.');
if(!lastSnapshot)throw callError('no-apk','No screen is shown.');
const wait=lastShotAt+SCREENSHOT_GAP_MS-now();if(wait>0)await new Promise(resolve=>setTimeout(resolve,wait));lastShotAt=now();
let element=null;
if(key){element=buildLayoutBoundsElements(null,lastSnapshot).find(item=>item.key===key)??null;if(!element)throw callError('not-found',`Element ${key.slice(0,60)} is not on the screen (layoutBounds() lists the current keys).`);}
const image=await captureImage({snapshot:lastSnapshot,element,maxWidth:args.maxWidth,type});
return{blob:image.blob,width:image.width,height:image.height,notes:Array.isArray(image.notes)?image.notes.slice(0,20).map(String):[]};
},
async screenState(){if(!vm.worker)return null;return vm.screenState();},
async diagnostic(){
const{text}=buildDiagnosticReport({error:lastError??{message:'diagnostics requested (no error)'},product:'APK Player',packageName:packageName||'APK',tolerateMissing:tolerateRunning,stubs:lastError?null:[...lastStubs.void,...lastStubs.returns,...lastStubs.classes],
methodOverrides:statuses.methodOverrides.filter(item=>item.state==='active').length,ignoredActivities:statuses.ignoredActivities.filter(item=>item.state==='active').length,endpointMocks:statuses.endpointMocks.filter(item=>item.state==='active').length,hostRedirects:hostRedirectLines()});
let screen=null;if(vm.worker){try{screen=await vm.screenState();}catch{screen=null;}}
return{text:[text,screen?.text??'',await apiGapsText()].filter(Boolean).join('\n\n').slice(0,400000)};
},
status(){
return{running:running(),activity:lastSnapshot?.activityName??null,packageName:packageName||null,statuses:copyStatuses(),hits:{methodOverrides:lastSnapshot?.methodOverrides??[],ignoredActivities:lastSnapshot?.ignoredActivities??[],endpointMocks:lastSnapshot?.endpointMocks??[],hostMap:lastSnapshot?.hostMap??[]},
permissions:{states:{...permConfig.states},denials:{...permConfig.denials},once:[...permConfig.once]},pendingPermissionRequests:[...pendingPermissions.keys()],streams:{...subscribed},plugins:pluginHost?pluginHost.list().length:0,
renderer:rendererOut(lastSnapshot?.vmHealth?.renderer??rendererStatus),engine:lastSnapshot?.vmHealth?.engine??loaded.engine,warmup:lastSnapshot?.warmup??null};
},
answerPermission(args){
if(!Number.isSafeInteger(args.id))throw callError('bad-args','id must be an integer');
const ok=value=>['allow','once','deny'].includes(value),answers=args.answers;
if(!(answers===null||ok(answers)||(Array.isArray(answers)&&answers.length<=32&&answers.every(ok))))throw callError('bad-args',"answers must be null, 'allow' | 'once' | 'deny', or one of them per dialog");
if(Array.isArray(answers)&&pendingPermissions.has(args.id)&&answers.length!==pendingPermissions.get(args.id).dialogs.length)throw callError('bad-args',`the request has ${pendingPermissions.get(args.id).dialogs.length} dialog(s)`);
if(!answerPermission(args.id,answers))throw callError('not-found',`No permission request ${args.id} is waiting.`);
return{config:{states:{...permConfig.states},denials:{...permConfig.denials},once:[...permConfig.once]}};
},
subscribe(args){
if(![...STREAMS,'screen'].includes(args.stream)||typeof args.on!=='boolean')throw callError('bad-args',`stream must be one of ${[...STREAMS,'screen'].join(', ')} and on a boolean`);
subscribed[args.stream]=args.on;
if(args.stream==='logcat')syncLogcat(args.on);
if(args.stream==='screen'&&args.on&&lastSnapshot)sendScreen(true);
return{stream:args.stream,on:args.on};
},
pluginsSet(args){
if(!Array.isArray(args.plugins)||args.plugins.length>MAX_PLUGINS||!args.plugins.every(isPlain))throw callError('bad-args',`plugins must be a list of at most ${MAX_PLUGINS} objects`);
const rejected=[],valid=[],ids=new Set();
args.plugins.forEach((item,index)=>{
const plugin=normalizePlugin({...item,enabled:item.enabled!==false}),{errors}=validatePlugin(plugin);
if(typeof item.code==='string'&&item.code.length>plugin.code.length)errors.push({field:'code',message:'code too long'});
if(ids.has(plugin.id))errors.push({field:'id',message:'duplicate id'});
if(errors.length){rejected.push(`plugins[${index}] (${errors.map(error=>error.message).join(' ')})`);return;}
ids.add(plugin.id);valid.push(plugin);
});
const host=ensurePluginHost();host.setPlugins(valid);
return{plugins:host.list().map(pluginSummary),rejected};
},
pluginsStop(args){const id=shortText(args.id,64,'id');const host=ensurePluginHost();if(!host.get(id))throw callError('not-found',`No plugin ${id}.`);host.stop(id);return pluginSummary(host.get(id));},
pluginsRestart(args){const id=shortText(args.id,64,'id');const host=ensurePluginHost();if(!host.get(id))throw callError('not-found',`No plugin ${id}.`);host.restart(id);return pluginSummary(host.get(id));},
pluginsList(){return pluginHost?pluginHost.list().map(pluginSummary):[];},
async pluginsClick(args){
const id=shortText(args.id,64,'id');if(!id)throw callError('bad-args','id must name a plugin (its id or name)');
const host=ensurePluginHost(),plugin=host.get(id)??host.list().find(item=>item.name===id);if(!plugin)throw callError('not-found',`No plugin ${id}.`);
const key=shortText(args.button,80,'button');if(!key)throw callError('bad-args','button must name a button (its id or label)');
const button=plugin.buttons.find(item=>item.id===key)??plugin.buttons.find(item=>item.label===key);
if(!button)throw callError('not-found',`Plugin ${plugin.name} has no button ${key}.`);
const waitMs=Number.isFinite(args.waitMs)?Math.min(50000,Math.max(0,args.waitMs)):10000;
let timer=null;
try{return await Promise.race([host.clickButton(plugin.id,button.id,{by:'mcp'}),new Promise(resolve=>{timer=setTimeout(()=>resolve({ok:null,reason:'still-running'}),waitMs);})]);}
finally{clearTimeout(timer);}
},
stop(){
state.operation++;state.busy=false;try{vm.cancel();}catch{}setTimeout(()=>{if(!destroyed)vm.prewarm?.();},0);
state.runtime=null;state.apkRunning=false;clearPending();pendingPermissions.clear();pluginHost?.vmChanged();clearShownError();hooks.stopped?.();send('stopped');
return{stopped:true};
},
};
const handlers={
init:message=>enqueue(async()=>{
source={name:message.name||'',url:message.url,activity:message.activity,bytes:null,keepData:message.keepData===true};
config={};const{rejected}=applyConfig(message.config);hooks.settingsChanged?.(deviceState.settings);
permConfig=config.permissions?sanitizePermissionConfig(config.permissions):emptyConfig();
if(rejected.length)send('config-applied',{config:effective(deviceState.settings),rejected,live:false,outcome:null});
try{await load(await bytesOf(message),message.activity,{clearData:message.clearData===true});}catch(error){fail(error,'load');}
}),
config:message=>enqueue(async()=>{
const{settings,rejected,parsed}=applyConfig(message.config);hooks.settingsChanged?.(settings);
const keys=new Set(Object.keys(parsed));
if(keys.has('permissions'))permConfig=sanitizePermissionConfig(config.permissions);
if(keys.has('layoutBounds'))hooks.rendered?.(lastSnapshot,settings);
const reply=extra=>send('config-applied',{config:effective(settings),rejected,...extra,statuses:copyStatuses(),...(message.id!==undefined?{id:message.id}:{})});
const live=running();
if(message.config.tolerateMissing!==undefined&&live&&tolerate()!==tolerateRunning)rejected.push(`tolerateMissing (applies at the next launch: restart() the player; running with ${tolerateRunning})`);
if(keys.has('engine')&&live&&(settings.engine??'js')!==loaded.engine)rejected.push(`engine (applies at the next launch: restart() the player; running with ${loaded.engine})`);
if(keys.has('memoryMiB')&&live&&(settings.memoryMiB??0)!==loaded.memoryMiB)rejected.push(`memoryMiB (applies at the next launch: restart() the player; running with ${loaded.memoryMiB||'automatic'})`);
if(keys.has('strictCrash')&&live&&(config.strictCrash===true)!==loaded.strictCrash)rejected.push(`strictCrash (applies at the next launch: restart() the player; running with ${loaded.strictCrash})`);
if(!live){reply({live:false,outcome:null});return;}
try{
let outcome=null;
if([...keys].some(key=>DEVICE_KEYS.includes(key))){
await waitIdle();
const result=await vm.setDevice(deviceForVM(settings));if(result.snapshot)view.renderSnapshot(result.snapshot);
outcome=result.outcome?{changed:result.outcome.changed|0,relaunched:result.outcome.relaunched|0,delivered:result.outcome.delivered|0}:null;
}
if(keys.has('renderer')&&typeof vm.setRenderer==='function'){try{rendererStatus=await vm.setRenderer(settings.renderer??'cpu');}catch(error){rejected.push(`renderer (the VM did not apply it: ${String(error?.message??error).slice(0,200)})`);}}
if(keys.has('eventSeconds')&&typeof vm.setTimeLimits==='function'){try{await vm.setTimeLimits(settings.eventSeconds??0);}catch(error){rejected.push(`eventSeconds (the VM did not apply it: ${String(error?.message??error).slice(0,200)})`);}}
await pushLab(new Set([...keys].filter(key=>LAB_LIVE.includes(key))),rejected);
reply({live:true,outcome});
}catch(error){fail(error,'config');}
}),
call:message=>{
const method=calls[message.method],args=message.args??{};
Promise.resolve().then(()=>method(args)).then(value=>send('reply',{id:message.id,ok:true,value}),error=>send('reply',{id:message.id,ok:false,error:{code:String(error?.code??'failed').slice(0,64),message:String(error?.message??error).slice(0,4000)}}));
},
diagnostics:message=>{diagnostics(message.id).then(value=>send('diagnostics',value),error=>fail(error,'diagnostics'));},
back:()=>enqueue(async()=>{
if(!state.runtime||!state.canGoBack)return;
await view.flushPendingInputs();const token=operations.beginOperation();
try{const snapshot=await vm.back();if(token===state.operation)view.renderSnapshot(snapshot);}catch(error){operations.reportAPKError(error,'back');}finally{operations.finishOperation(token);}
}),
home:()=>enqueue(async()=>{
if(!state.runtime)return;
await view.flushPendingInputs();const token=operations.beginOperation();
try{const snapshot=await vm.home();if(token===state.operation&&snapshot)view.renderSnapshot(snapshot);}catch(error){operations.reportAPKError(error,'home');}finally{operations.finishOperation(token);}
}),
'resume-task':()=>enqueue(async()=>{
if(!state.runtime)return;
await view.flushPendingInputs();const token=operations.beginOperation();
try{const snapshot=await vm.resumeTask();if(token===state.operation&&snapshot)view.renderSnapshot(snapshot);}catch(error){operations.reportAPKError(error,'resume-task');}finally{operations.finishOperation(token);}
}),
'memory-warning':()=>{try{vm.trimMemory({aggressive:true});}catch{}},
'send-text':message=>enqueue(async()=>{
if(!state.runtime)return;
const text=String(message.text??'');if(!text)return;
const active=document.activeElement;
if(active&&(active.tagName==='INPUT'||active.tagName==='TEXTAREA')&&!active.disabled){
const start=active.selectionStart??active.value.length,end=active.selectionEnd??active.value.length;
active.value=active.value.slice(0,start)+text+active.value.slice(end);
try{active.setSelectionRange(start+text.length,start+text.length);}catch{}
active.dispatchEvent(new Event('input',{bubbles:true}));
await view.flushPendingInputs();
return;
}
const ime=state.imeState;
if(ime?.connected&&ime.servedViewId){
const token=operations.beginOperation();
try{const snapshot=await vm.ime(ime.servedViewId,null,[{kind:'commit',text}]);if(token===state.operation&&snapshot)view.renderSnapshot(snapshot);}catch(error){operations.reportAPKError(error,'ime');}finally{operations.finishOperation(token);}
return;
}
const fallbackInput=document.querySelector('#android-window-layer input:not([type=checkbox]):not(:disabled), #android-content input:not([type=checkbox]):not(:disabled)');
if(fallbackInput){
fallbackInput.focus();
fallbackInput.value=(fallbackInput.value||'')+text;
fallbackInput.dispatchEvent(new Event('input',{bubbles:true}));
await view.flushPendingInputs();
}
}),
'send-key':message=>enqueue(async()=>{
if(!state.runtime)return;
const key=String(message.key??'');if(!key)return;
if(key==='Escape'||key==='GoBack'){handlers.back();return;}
const active=document.activeElement;
if(active&&(active.tagName==='INPUT'||active.tagName==='TEXTAREA')&&!active.disabled){
if(key==='Backspace'){
const start=active.selectionStart??active.value.length,end=active.selectionEnd??active.value.length;
if(start!==end)active.value=active.value.slice(0,start)+active.value.slice(end);
else if(start>0)active.value=active.value.slice(0,start-1)+active.value.slice(start);
active.dispatchEvent(new Event('input',{bubbles:true}));
await view.flushPendingInputs();
return;
}
if(key.length===1){
const start=active.selectionStart??active.value.length,end=active.selectionEnd??active.value.length;
active.value=active.value.slice(0,start)+key+active.value.slice(end);
try{active.setSelectionRange(start+1,start+1);}catch{}
active.dispatchEvent(new Event('input',{bubbles:true}));
await view.flushPendingInputs();
return;
}
}
const ime=state.imeState;
if(ime?.connected&&ime.servedViewId){
const op=key==='Backspace'?{kind:'deleteBackward'}:key==='Delete'?{kind:'deleteForward'}:key==='Enter'?{kind:'enter'}:key.length===1?{kind:'commit',text:key}:null;
if(op){
const token=operations.beginOperation();
try{const snapshot=await vm.ime(ime.servedViewId,null,[op]);if(token===state.operation&&snapshot)view.renderSnapshot(snapshot);}catch(error){operations.reportAPKError(error,'ime');}finally{operations.finishOperation(token);}
}
}
}),
restart:()=>enqueue(async()=>{
if(!source)return;
try{await load(source.bytes?source.bytes.slice(0):await bytesOf({url:source.url}),source.activity);}catch(error){fail(error,'restart');}
}),
'clear-data':()=>enqueue(async()=>{
if(!source)return;
try{
let status=null;if(vm.worker&&state.runtime===vm)status=await vm.clearAppData();
permConfig=config.permissions?sanitizePermissionConfig(config.permissions):emptyConfig();
await load(source.bytes?source.bytes.slice(0):await bytesOf({url:source.url}),source.activity,{clearData:true});
send('data-cleared',{status:{enabled:!!(status?.enabled??source.keepData),bytes:0,files:0,limitBytes:status?.limitBytes|0}});
}catch(error){fail(error,'clear-data');}
}),
destroy:()=>{destroyed=true;try{vm.cancel();}catch{}state.runtime=null;state.apkRunning=false;clearPending();pendingPermissions.clear();if(pluginTimer!==null)clearTimeout(pluginTimer);pluginTimer=null;pluginHost?.dispose();hooks.destroyed?.();},
};
return{operations,attach(value){view=value;},handle(message){handlers[message.type](message);},get config(){return{...config};},get inflight(){return inflight;},get dropped(){return dropped;},get pluginHost(){return pluginHost;},get subscribed(){return{...subscribed};},sanitizeSettings,PERMISSION_DIALOG};
}

}, new URL("./frame-controller.js?v=c69b9d5d6e0e", __base).href],
"player/protocol.js": [(__e, __r, __m) => {
__def(__e, { PROTOCOL: () => PROTOCOL, VERSION: () => VERSION, REVISION: () => REVISION, CAPABILITIES: () => CAPABILITIES, CALL_METHODS: () => CALL_METHODS, STREAMS: () => STREAMS, PERMISSION_DIALOG: () => PERMISSION_DIALOG, MAX_OVERRIDES: () => MAX_OVERRIDES, MAX_IGNORED: () => MAX_IGNORED, MAX_HOST_RULES: () => MAX_HOST_RULES, MAX_MOCK_ENTRIES: () => MAX_MOCK_ENTRIES, MAX_MOCK_TEXT: () => MAX_MOCK_TEXT, MAX_PERMISSION_ENTRIES: () => MAX_PERMISSION_ENTRIES, MAX_APK_BYTES: () => MAX_APK_BYTES, DEVICE_KEYS: () => DEVICE_KEYS, LAB_KEYS: () => LAB_KEYS, CONFIG_KEYS: () => CONFIG_KEYS, ATTRIBUTES: () => ATTRIBUTES, TOLERATE_MISSING: () => TOLERATE_MISSING, parseConfig: () => parseConfig, parseDeviceValue: () => parseDeviceValue, deviceValueOf: () => deviceValueOf, parseLabValue: () => parseLabValue, flattenConfig: () => flattenConfig, configFromAttributes: () => configFromAttributes, configToSettings: () => configToSettings, labConfigOf: () => labConfigOf, settingsToConfig: () => settingsToConfig, validateHostMessage: () => validateHostMessage, validateFrameMessage: () => validateFrameMessage, envelope: () => envelope, stubListsFromSnapshot: () => stubListsFromSnapshot, describeError: () => describeError });

const { checkCoreMemory } = __r("core-memory.js");
const { sanitizeSettings, checkCustomScreen } = __r("device-settings.js");
const { buildDiagnosticReport } = __r("diagnostic-report.js");
const { parseRule } = __r("host-map.js");
const { EVENT_SECONDS_STEPS } = __r("time-limits.js");
const { isMemoryStep } = __r("memory-budget.js");
const PROTOCOL='apk-player';
const VERSION=1;
const REVISION=2;
const CAPABILITIES=Object.freeze(['config-id','lab-config','call','streams','plugins','permission-dialog','screen-events']);
const CALL_METHODS=Object.freeze(['reloadActivity','openIntent','inspectCompose','layoutBounds','screenshot','screenState','diagnostic','status','answerPermission','subscribe','pluginsSet','pluginsStop','pluginsRestart','pluginsList','pluginsClick','stop']);
const STREAMS=Object.freeze(['logcat','network']);
const PERMISSION_DIALOG=Object.freeze(['none','frame','host']);
const MAX_OVERRIDES=200,MAX_IGNORED=100,MAX_HOST_RULES=50,MAX_MOCK_ENTRIES=50,MAX_MOCK_TEXT=6*1024*1024,MAX_PERMISSION_ENTRIES=500;
const MAX_APK_BYTES=1024*1024*1024;
const DEVICE_KEYS=Object.freeze(['device','orientation','locale','theme','fontScale','animatorScale','hour24','timeZone','battery','charging','connectivity','navigation','statusBarHeight','allowedHosts','proxyUrl','hostMap']);
const LAB_KEYS=Object.freeze(['hostMap','eventSeconds','memoryMiB','strictCrash','layoutBounds','methodOverrides','ignoredActivities','endpointMocks','permissions','location','permissionDialog','renderer','engine','coreMemory','realThreads','loadImage','prepareFromLastRun']);
const CONFIG_KEYS=Object.freeze(['device','orientation','locale','theme','fontScale','animatorScale','hour24','timeZone','battery','charging','connectivity','navigation','statusBarHeight','allowedHosts','proxyUrl','tolerateMissing','webview',...LAB_KEYS]);
const ATTRIBUTES=Object.freeze({device:'device',orientation:'orientation',locale:'locale',theme:'theme','font-scale':'fontScale','animator-scale':'animatorScale','hour-24':'hour24','time-zone':'timeZone',battery:'battery',charging:'charging',connectivity:'connectivity',navigation:'navigation','status-bar-height':'statusBarHeight','allowed-hosts':'allowedHosts','proxy-url':'proxyUrl','tolerate-missing':'tolerateMissing',webview:'webview',
'host-map':'hostMap','event-seconds':'eventSeconds','memory-mib':'memoryMiB','strict-crash':'strictCrash','layout-bounds':'layoutBounds','ignored-activities':'ignoredActivities','permission-dialog':'permissionDialog',renderer:'renderer',engine:'engine','real-threads':'realThreads','load-image':'loadImage','prepare-from-last-run':'prepareFromLastRun'});
const TOLERATE_MISSING=Object.freeze(['off','void','primitives','all']);
const bool=value=>value===true||value==='true'||value===''||value==='1'?true:value===false||value==='false'||value==='0'?false:undefined;
function parseConfig(input={}){
const config={},rejected=[];
for(const[key,raw]of Object.entries(input)){
if(raw===undefined||(raw===null&&key!=='location'))continue;
if(!CONFIG_KEYS.includes(key)){rejected.push(key);continue;}
if(key==='fontScale'||key==='animatorScale'||key==='battery'||key==='statusBarHeight'){const number=Number(raw);if(Number.isFinite(number))config[key]=number;else rejected.push(key);}
else if(key==='allowedHosts'){if(Array.isArray(raw)&&raw.every(item=>typeof item==='string'))config[key]=raw.slice();else if(typeof raw==='string')config[key]=raw.split(/[\s,]+/).filter(Boolean);else rejected.push(key);}
else if(key==='hour24'||key==='charging'){const value=bool(raw);if(value===undefined)rejected.push(key);else config[key]=value;}
else if(key==='webview'){if(raw==='on'||raw==='off')config[key]=raw;else rejected.push(key);}
else if(key==='tolerateMissing'){if(TOLERATE_MISSING.includes(raw))config[key]=raw;else rejected.push(key);}
else if(LAB_KEYS.includes(key)){const value=parseLabValue(key,raw);if(value===undefined)rejected.push(key);else config[key]=value;}
else if(key==='device'&&(plain(raw)||(typeof raw==='string'&&SCREEN_SIZE.test(raw)))){
const parsed=parseDeviceValue(raw);if(parsed.error)rejected.push(`device (${parsed.error})`);else config[key]=plain(raw)?{width:parsed.customScreen.width,height:parsed.customScreen.height,unit:parsed.customScreen.unit}:raw;
}
else if(typeof raw==='string')config[key]=raw;
else rejected.push(key);
}
return{config,rejected};
}
const SCREEN_SIZE=/^\s*(\d{1,5})\s*[x×]\s*(\d{1,5})\s*(dp|px)?\s*$/i;
function parseDeviceValue(value){
let custom=null;
if(plain(value))custom=value;
else if(typeof value==='string'){const match=SCREEN_SIZE.exec(value);if(!match)return{screen:value};custom={width:Number(match[1]),height:Number(match[2]),unit:(match[3]??'dp').toLowerCase()};}
else return{error:'not a preset id or a size'};
const checked=checkCustomScreen(custom);
return checked.value?{screen:'custom',customScreen:checked.value}:{error:checked.error};
}
function deviceValueOf(settings){return settings.screen==='custom'?`${settings.customScreen.width}x${settings.customScreen.height}${settings.customScreen.unit}`:settings.screen;}
const plain=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const shortString=(value,max)=>(typeof value==='string'&&value.length<=max?value:undefined);
function parseLabValue(key,raw){
switch(key){
case'eventSeconds':case'memoryMiB':{
const number=Number(raw);if(raw===''||typeof raw==='boolean'||raw===null||!Number.isFinite(number))return undefined;
return key==='eventSeconds'?(number===0||EVENT_SECONDS_STEPS.includes(number)?number:undefined):isMemoryStep(number)?number:undefined;
}
case'strictCrash':case'layoutBounds':case'realThreads':case'loadImage':case'prepareFromLastRun':return bool(raw);
case'permissionDialog':return PERMISSION_DIALOG.includes(raw)?raw:undefined;
case'renderer':return raw==='cpu'||raw==='gpu'?raw:undefined;
case'coreMemory':{if(!raw||typeof raw!=='object')return undefined;const checked=checkCoreMemory(raw);return checked.error?undefined:checked.value;}
case'engine':return raw==='js'||raw==='wasm'?raw:undefined;
case'hostMap':{
const list=typeof raw==='string'?raw.split(/[,;\n]+/).map(item=>item.trim()).filter(Boolean).map(item=>{const at=item.indexOf('->');return at<0?{from:item,to:''}:{from:item.slice(0,at).trim(),to:item.slice(at+2).trim()};}):raw;
if(!Array.isArray(list)||list.length>MAX_HOST_RULES||!list.every(rule=>plain(rule)&&shortString(rule.from??'',300)!==undefined&&shortString(rule.to??'',300)!==undefined&&(rule.enabled===undefined||typeof rule.enabled==='boolean')))return undefined;
return list.map(rule=>({from:String(rule.from??'').trim(),to:String(rule.to??'').trim(),enabled:rule.enabled!==false}));
}
case'methodOverrides':{
if(!Array.isArray(raw)||raw.length>MAX_OVERRIDES)return undefined;
const out=[];
for(const item of raw){
const valueOk=item?.value===undefined||item?.value===null||['string','number','boolean'].includes(typeof item?.value);
if(!plain(item)||shortString(item.method,2048)===undefined||!valueOk||String(item.value??'').length>4096||(item.enabled!==undefined&&typeof item.enabled!=='boolean'))return undefined;
out.push({method:item.method,value:item.value===null||item.value===undefined?'null':String(item.value),enabled:item.enabled!==false});
}
return out;
}
case'ignoredActivities':{
const list=typeof raw==='string'?raw.split(/[\s,]+/).filter(Boolean):raw;
if(!Array.isArray(list)||list.length>MAX_IGNORED)return undefined;
const out=[];
for(const item of list){
const name=typeof item==='string'?item:plain(item)?item.name:undefined;
if(shortString(name,512)===undefined||(plain(item)&&item.enabled!==undefined&&typeof item.enabled!=='boolean'))return undefined;
out.push({name:name.trim(),enabled:!(plain(item)&&item.enabled===false)});
}
return out;
}
case'endpointMocks':{
if(!Array.isArray(raw)||raw.length>MAX_MOCK_ENTRIES)return undefined;
for(const item of raw){if(!plain(item))return undefined;for(const field of['body','bodyBase64'])if(item[field]!==undefined&&item[field]!==null&&shortString(item[field],MAX_MOCK_TEXT)===undefined)return undefined;}
return raw.map(item=>({...item}));
}
case'permissions':{
if(!plain(raw))return undefined;
const states=plain(raw.states)?raw.states:raw,entries=Object.entries(states);
if(entries.length>MAX_PERMISSION_ENTRIES||!entries.every(([name,value])=>name.length<200&&['ask','allow','deny'].includes(value)))return undefined;
const denials=plain(raw.denials)?Object.fromEntries(Object.entries(raw.denials).filter(([name,count])=>name.length<200&&Number.isInteger(count)&&count>0).slice(0,MAX_PERMISSION_ENTRIES)):{};
return{states:Object.fromEntries(entries),denials};
}
case'location':{
if(raw===null)return null;
if(!plain(raw))return undefined;
const latitude=Number(raw.latitude),longitude=Number(raw.longitude),accuracy=Number(raw.accuracy??10);
if(!(latitude>=-90&&latitude<=90)||!(longitude>=-180&&longitude<=180)||!(accuracy>=0&&accuracy<=100000)||(raw.enabled!==undefined&&typeof raw.enabled!=='boolean'))return undefined;
return{enabled:raw.enabled!==false,latitude,longitude,accuracy};
}
default:return undefined;
}
}
function flattenConfig(input={}){
if(!plain(input))return{};
const{network,...rest}=input;if(!plain(network))return input;
const out={};for(const key of['allowedHosts','proxyUrl','hostMap'])if(network[key]!==undefined)out[key]=network[key];
return{...out,...rest};
}
function configFromAttributes(getAttribute){
const raw={};for(const[attribute,key]of Object.entries(ATTRIBUTES)){const value=getAttribute(attribute);if(value!==null&&value!==undefined)raw[key]=value;}
return parseConfig(raw);
}
const ALLOWED_THEMES=['light','dark'];
function configToSettings(config={}){
const input={},rejected=[];
let deviceRejected=null;
if(config.device!==undefined){const parsed=parseDeviceValue(config.device);if(parsed.error)deviceRejected=`device (${parsed.error})`;else{input.screen=parsed.screen;if(parsed.customScreen)input.customScreen=parsed.customScreen;}}
for(const key of['orientation','locale','fontScale','animatorScale','hour24','timeZone','connectivity','navigation'])if(config[key]!==undefined)input[key]=config[key];
if(config.theme!==undefined){if(ALLOWED_THEMES.includes(config.theme))input.darkTheme=config.theme==='dark';else rejected.push('theme');}
if(config.statusBarHeight!==undefined)input.statusBarHeightDp=config.statusBarHeight;
if(config.battery!==undefined||config.charging!==undefined)input.battery={level:config.battery??80,charging:!!config.charging};
if(config.allowedHosts!==undefined||config.proxyUrl!==undefined||config.hostMap!==undefined)input.network={allowedHosts:config.allowedHosts??[],proxyUrl:config.proxyUrl??'',hostMap:config.hostMap??[],clientCertAuto:false};
for(const key of['eventSeconds','memoryMiB','layoutBounds','renderer','engine','coreMemory'])if(config[key]!==undefined)input[key]=config[key];
const settings=sanitizeSettings(input);
(config.hostMap??[]).forEach((rule,index)=>{const parsed=parseRule(rule);if(parsed.error)rejected.push(`hostMap[${index}] (${parsed.error})`);});
if(config.allowedHosts!==undefined){const dropped=config.allowedHosts.filter(host=>!settings.network.allowedHosts.includes(String(host).trim().toLowerCase()));if(dropped.length)rejected.push(`allowedHosts (dropped: ${dropped.join(', ')})`);}
if(config.proxyUrl!==undefined&&config.proxyUrl!==''&&!settings.network.proxyUrl)rejected.push('proxyUrl');
if(deviceRejected)rejected.push(deviceRejected);
const effective={screen:settings.screen,orientation:settings.orientation,locale:settings.locale,fontScale:settings.fontScale,animatorScale:settings.animatorScale,hour24:settings.hour24,timeZone:settings.timeZone,connectivity:settings.connectivity,navigation:settings.navigation};
for(const[key,field]of[['device','screen'],['orientation','orientation'],['locale','locale'],['fontScale','fontScale'],['animatorScale','animatorScale'],['hour24','hour24'],['timeZone','timeZone'],['connectivity','connectivity'],['navigation','navigation']]){
if(config[key]===undefined||(key==='device'&&(deviceRejected||input.screen==='custom')))continue;
const wanted=key==='device'||key==='orientation'||key==='locale'||key==='timeZone'||key==='connectivity'||key==='navigation'||key==='hour24'?config[key]:Number(config[key]);
if(effective[field]!==wanted&&!['fontScale','animatorScale'].includes(key))rejected.push(key);
if(['fontScale','animatorScale'].includes(key)&&effective[field]!==wanted)rejected.push(key+' (clamped to '+effective[field]+')');
}
return{settings,rejected};
}
function labConfigOf(config,settings){
return{hostMap:settings.network.hostMap.map(rule=>({...rule})),eventSeconds:settings.eventSeconds??0,memoryMiB:settings.memoryMiB??0,layoutBounds:!!settings.layoutBounds,strictCrash:config.strictCrash===true,permissionDialog:config.permissionDialog??'none',renderer:settings.renderer??'cpu',engine:settings.engine??'js',coreMemory:{...settings.coreMemory},
methodOverrides:(config.methodOverrides??[]).map(item=>({...item})),ignoredActivities:(config.ignoredActivities??[]).map(item=>({...item})),
endpointMocks:(config.endpointMocks??[]).map(mock=>({id:mock.id??null,name:String(mock.name??''),method:String(mock.method??'ANY'),url:String(mock.url??''),enabled:mock.enabled!==false})),
permissions:config.permissions?{states:{...config.permissions.states}}:null,location:config.location??null};
}
function settingsToConfig(settings){
return{device:deviceValueOf(settings),orientation:settings.orientation,locale:settings.locale,theme:settings.darkTheme?'dark':'light',fontScale:settings.fontScale,animatorScale:settings.animatorScale,hour24:settings.hour24,timeZone:settings.timeZone,statusBarHeight:settings.statusBarHeightDp??null,battery:settings.battery.level,charging:settings.battery.charging,connectivity:settings.connectivity,navigation:settings.navigation,allowedHosts:settings.network.allowedHosts.slice(),proxyUrl:settings.network.proxyUrl};
}
const isObject=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const str=(value,max=4096)=>typeof value==='string'&&value.length<=max;
const isList=(value,max)=>Array.isArray(value)&&value.length<=max;
const isStubLists=value=>isObject(value)&&['void','returns','classes'].every(key=>Array.isArray(value[key])&&value[key].length<=2000&&value[key].every(item=>typeof item==='string'&&item.length<=1024));
const HOST_TYPES={
init:message=>{
if(!isObject(message.config))return'init.config must be an object';
if(message.apk!==undefined&&!(message.apk instanceof ArrayBuffer))return'init.apk must be an ArrayBuffer';
if(message.apk&&message.apk.byteLength>MAX_APK_BYTES)return'init.apk exceeds 1 GiB';
if(message.url!==undefined&&!str(message.url,8192))return'init.url must be a string';
if((message.apk===undefined)===(message.url===undefined))return'init needs exactly one of apk or url';
if(message.name!==undefined&&!str(message.name,256))return'init.name must be a short string';
if(message.activity!==undefined&&!str(message.activity,512))return'init.activity must be a string';
for(const key of['keepData','clearData'])if(message[key]!==undefined&&typeof message[key]!=='boolean')return`init.${key} must be a boolean`;
return null;
},
config:message=>(!isObject(message.config)?'config.config must be an object':message.id!==undefined&&!Number.isSafeInteger(message.id)?'config.id must be an integer':null),
call:message=>(!Number.isSafeInteger(message.id)?'call needs an integer id':!CALL_METHODS.includes(message.method)?`unknown call method ${String(message.method).slice(0,64)}`:message.args!==undefined&&!isObject(message.args)?'call.args must be an object':null),
back:()=>null,home:()=>null,'resume-task':()=>null,restart:()=>null,destroy:()=>null,'clear-data':()=>null,'memory-warning':()=>null,
'send-text':message=>(str(message.text,4096)?null:'send-text needs text'),
'send-key':message=>(str(message.key,64)?null:'send-key needs key'),
diagnostics:message=>(Number.isSafeInteger(message.id)?null:'diagnostics needs an integer id'),
};
const FRAME_TYPES={
hello:message=>(message.revision!==undefined&&!Number.isSafeInteger(message.revision)?'hello.revision must be an integer':message.capabilities!==undefined&&!(Array.isArray(message.capabilities)&&message.capabilities.length<=64&&message.capabilities.every(item=>str(item,64)))?'hello.capabilities must be a list of names':null),
ready:message=>(str(message.activity,512)&&isObject(message.inventory)?null:'ready needs activity and inventory'),
'activity-changed':message=>(str(message.activity,512)&&typeof message.canGoBack==='boolean'?null:'activity-changed needs activity and canGoBack'),
'config-applied':message=>(isObject(message.config)&&Array.isArray(message.rejected)&&typeof message.live==='boolean'&&(message.id===undefined||Number.isSafeInteger(message.id))&&(message.statuses===undefined||isObject(message.statuses))?null:'config-applied needs config, rejected and live'),
reply:message=>(Number.isSafeInteger(message.id)&&typeof message.ok==='boolean'&&(message.ok||(isObject(message.error)&&str(message.error.code,64)&&str(message.error.message,4096)))?null:'reply needs id, ok and, when not ok, error { code, message }'),
screen:message=>(isObject(message.screen)&&(message.screen.activity===null||str(message.screen.activity,512))?null:'screen needs screen { activity }'),
logcat:message=>(isList(message.entries,5000)&&Number.isSafeInteger(message.total)?null:'logcat needs entries and total'),
network:message=>(isList(message.entries,5000)&&Number.isSafeInteger(message.total)?null:'network needs entries and total'),
'plugin-output':message=>(isObject(message.plugin)&&str(message.plugin.id,64)&&isList(message.plugin.blocks,500)?null:'plugin-output needs plugin { id, blocks }'),
'permission-request':message=>(isObject(message.request)&&Number.isSafeInteger(message.request.id)&&isList(message.request.dialogs,32)?null:'permission-request needs request { id, dialogs }'),
'permission-config':message=>(isObject(message.config)?null:'permission-config needs config'),
stopped:()=>null,
closed:()=>null,
'data-status':message=>(isObject(message.status)?null:'data-status needs status'),
'data-cleared':message=>(isObject(message.status)?null:'data-cleared needs status'),
error:message=>(str(message.message,16384)&&str(message.kind,128)&&(message.frontier===null||isObject(message.frontier))&&str(message.phase,64)&&(message.cause===undefined||str(message.cause,16384))&&(message.report===undefined||str(message.report,65536))&&(message.stubs===undefined||isStubLists(message.stubs))?null:'error needs kind, message, phase and frontier (cause, report and stubs are optional but typed)'),
diagnostics:message=>(Number.isSafeInteger(message.id)&&isStubLists(message.stubs)&&str(message.tolerateMissing,16)&&str(message.packageName,512)&&str(message.report,65536)?null:'diagnostics needs id, stubs, tolerateMissing, packageName and report'),
};
function validate(table,data){
if(!isObject(data))return{ok:false,error:'message is not an object'};
if(data.protocol!==PROTOCOL)return{ok:false,error:'wrong protocol'};
if(data.version!==VERSION)return{ok:false,error:`unsupported protocol version ${String(data.version)} (expected ${VERSION})`};
const check=Object.hasOwn(table,data.type)?table[data.type]:null;
if(!check)return{ok:false,error:`unknown message type ${String(data.type).slice(0,64)}`};
const error=check(data);return error?{ok:false,error}:{ok:true,message:data};
}
const validateHostMessage=data=>validate(HOST_TYPES,data);
const validateFrameMessage=data=>validate(FRAME_TYPES,data);
const envelope=(type,payload={})=>({protocol:PROTOCOL,version:VERSION,type,...payload});
function stubListsFromSnapshot(snapshot){
const format=list=>(Array.isArray(list)?list.map(item=>`${item.key} x${item.count}`).slice(0,2000):[]);
return{void:format(snapshot?.missingVoid),returns:format(snapshot?.missingReturns),classes:format(snapshot?.missingClasses)};
}
function describeError(error,phase,context={}){
const details=error?.details&&typeof error.details==='object'?error.details:null;
const frontier=details?JSON.parse(JSON.stringify(details,(key,value)=>(typeof value==='bigint'?String(value):value))):null;
const message=String(error?.message||error).slice(0,16000);
const{cause,text}=buildDiagnosticReport({error:Object.assign(Object.create(null),{message,trace:error?.trace,stubs:error?.stubs}),product:'APK Player',packageName:context.packageName||'APK',tolerateMissing:context.tolerateMissing||'off'});
return{kind:String(details?.kind||error?.kind||error?.name||'error').slice(0,128),message,cause:cause.slice(0,16000),phase,frontier,report:text.slice(0,65000),stubs:stubsFromError(error)};
}
const EMPTY_STUBS=()=>({void:[],returns:[],classes:[]});
function stubsFromError(error){const lists=error?.stubLists;return isStubLists(lists)?{void:lists.void.slice(),returns:lists.returns.slice(),classes:lists.classes.slice()}:EMPTY_STUBS();}

}, new URL("./protocol.js?v=c69b9d5d6e0e", __base).href],
"plugin-host.js": [(__e, __r, __m) => {
__def(__e, { EVENT_MS: () => EVENT_MS, RENDER_MS: () => RENDER_MS, COMPOSE_TREE_MS: () => COMPOSE_TREE_MS, SCREENSHOT_MS: () => SCREENSHOT_MS, MAX_IMAGE_BYTES: () => MAX_IMAGE_BYTES, VM_QUERY_GAP_MS: () => VM_QUERY_GAP_MS, MAX_CONSOLE: () => MAX_CONSOLE, MAX_ERRORS: () => MAX_ERRORS, MAX_BLOCKS: () => MAX_BLOCKS, MAX_LOG_BATCH: () => MAX_LOG_BATCH, MAX_PENDING_CALLS: () => MAX_PENDING_CALLS, MAX_MESSAGES_PER_SECOND: () => MAX_MESSAGES_PER_SECOND, MAX_TEXT: () => MAX_TEXT, MAX_TABLE_ROWS: () => MAX_TABLE_ROWS, MAX_TABLE_COLUMNS: () => MAX_TABLE_COLUMNS, MAX_JSON_CHARS: () => MAX_JSON_CHARS, MAX_DEBUG_EVENTS: () => MAX_DEBUG_EVENTS, PLUGIN_EVENTS: () => PLUGIN_EVENTS, screenFromSnapshot: () => screenFromSnapshot, screenKey: () => screenKey, packageMatches: () => packageMatches, sanitizeBlock: () => sanitizeBlock, layoutBoundsElementOut: () => layoutBoundsElementOut, blockValue: () => blockValue, blockData: () => blockData, outputsOf: () => outputsOf, applyUiOps: () => applyUiOps, createPluginHost: () => createPluginHost });

const { pluginWorkerSource } = __r("plugin-runtime.js");
const { buildLayoutBoundsElements } = __r("compose-inspector-panel.js");
const { encodeVariantImages } = __r("render-variant-image.js");
const { BUTTON_LIMITS, buttonId, buttonOut, sanitizeButtonConfig } = __r("plugin-buttons.js");
const { sanitizePower, powerParams, BATCH_QUERIES, BATCH_MAX } = __r("plugin-power.js");
const { targetSelector, selectorResourceNames, resolveSelector, matchTargets, chooseTarget, targetNotFound } = __r("lab-target.js");
const EVENT_MS=250,RENDER_MS=100,COMPOSE_TREE_MS=1000,SCREENSHOT_MS=500,MAX_IMAGE_BYTES=8*1024*1024,VM_QUERY_GAP_MS=25,MAX_CONSOLE=200,MAX_ERRORS=20,MAX_BLOCKS=50,MAX_LOG_BATCH=2000;
const MAX_PENDING_CALLS=16,MAX_MESSAGES_PER_SECOND=1000,MAX_TEXT=10000,MAX_TABLE_ROWS=500,MAX_TABLE_COLUMNS=20,MAX_JSON_CHARS=50000;
const ACTION_METHODS=new Set(['reload','mock','unmock','mocks','modal']);
for(const method of['scrollTo','scrollInfo','tab'])ACTION_METHODS.add(method);
for(const method of['frame','invoke','adb'])ACTION_METHODS.add(method);
for(const method of['hook','unhook','hooks'])ACTION_METHODS.add(method);
ACTION_METHODS.add('route');
for(const method of['code','debug'])ACTION_METHODS.add(method);
const PACED_ACTIONS=new Set(['code','debug']);
const MAX_DEBUG_EVENTS=500;
const PLUGIN_EVENTS=Object.freeze(['screen','log','network','refresh','frame','modal','tab','overlay','track','call','debug']);
const UNCACHED_VM_METHODS=new Set(['scrollState']);
const VM_METHODS=new Set(['batch','methods','scrollState','resourceIds','viewModels','fragments','activity','inspect','field','composeTree','statics','staticField','classes','instances','referrers','compositionLocals','findCompositionLocal']);
function screenFromSnapshot(snapshot,{packageName=null,frame=0}={}){
if(!snapshot)return{activity:null,activityStack:[],tasks:[],windows:[],dialogs:0,canGoBack:false,closed:false,packageName,frame,ready:null};
const windows=(snapshot.views??[]).filter(view=>view?.windowSurface).map(view=>{const w=view.windowSurface;return{id:w.id??null,kind:String(w.kind??'window'),modal:!!w.modal,visible:w.visible!==false,focused:!!w.focused};});
const navigation=snapshot.navigation??{};
return{activity:snapshot.activityName??null,activityStack:Array.isArray(navigation.activityStack)?[...navigation.activityStack]:[],tasks:Array.isArray(navigation.tasks)?navigation.tasks.map(task=>({id:task.id??null,activityStack:[...(task.activityStack??[])]})):[],
windows,dialogs:windows.filter(w=>w.kind==='dialog').length,canGoBack:!!(snapshot.canGoBack??navigation.canGoBack),closed:!!snapshot.closed,packageName,frame,
ready:snapshot.screenReady?{ready:!!snapshot.screenReady.ready,activity:snapshot.screenReady.activity??null,readySince:snapshot.screenReady.readySince??null,waitingFor:[...(snapshot.screenReady.waitingFor??[])],network:snapshot.screenReady.network??0,onlyNetwork:!!snapshot.screenReady.onlyNetwork,fragments:(snapshot.screenReady.fragments??[]).map(f=>({...f}))}:null};
}
const screenKey=screen=>JSON.stringify([screen.activity,screen.activityStack,screen.windows,screen.closed,screen.packageName,screen.ready?.ready??null]);
function packageMatches(filter,packageName){
const patterns=String(filter??'').split(/[\s,]+/).map(item=>item.trim()).filter(Boolean);
if(!patterns.length||patterns.includes('*'))return true;
if(!packageName)return false;
return patterns.some(pattern=>new RegExp('^'+pattern.replace(/[.+?^${}()|[\]\\]/g,'\\$&').replaceAll('*','.*')+'$').test(packageName));
}
const clipText=(value,max=MAX_TEXT)=>{const text=String(value??'');return text.length>max?text.slice(0,max)+'…':text;};
function sanitizeBlock(op){
if(!op||typeof op!=='object')return null;
const id=op.id===undefined||op.id===null?null:clipText(op.id,80);
switch(op.op){
case'text':return{id,kind:'text',text:clipText(op.text)};
case'kv':return{id,kind:'kv',entries:(Array.isArray(op.entries)?op.entries:[]).slice(0,200).map(pair=>[clipText(pair?.[0],200),clipText(pair?.[1],2000)])};
case'table':{
const columns=(Array.isArray(op.columns)?op.columns:[]).slice(0,MAX_TABLE_COLUMNS).map(column=>clipText(column,100));
return{id,kind:'table',columns,rows:(Array.isArray(op.rows)?op.rows:[]).slice(0,MAX_TABLE_ROWS).map(row=>columns.map((_,index)=>clipText(Array.isArray(row)?row[index]:'',500)))};
}
case'image':{
const blob=op.blob;if(typeof Blob==='undefined'||!(blob instanceof Blob)||!/^image\//.test(blob.type)||blob.size>MAX_IMAGE_BYTES)return{id,kind:'text',text:`image refused: ${!(typeof Blob!=='undefined'&&blob instanceof Blob)?'not a Blob':blob.size>MAX_IMAGE_BYTES?'larger than 8 MiB':'type is not image/*'}`};
return{id,kind:'image',blob,caption:clipText(op.caption??'',300),width:Number.isFinite(op.width)?op.width:null,height:Number.isFinite(op.height)?op.height:null};
}
case'json':{let text;try{text=JSON.stringify(op.value,null,2)??'undefined';}catch{text=String(op.value);}return{id,kind:'json',text:clipText(text,MAX_JSON_CHARS)};}
default:return null;
}
}
function layoutBoundsElementOut(element){
const s=element.semantics??null,b=element.windowBounds??element.bounds??null;
return{key:element.key,kind:element.kind,name:element.name,nameSource:element.nameSource,id:element.id,viewId:element.kind==='view'&&Number.isFinite(element.androidId)&&element.androidId>0?element.androidId:null,bounds:b,size:b?{width:b.right-b.left,height:b.bottom-b.top}:null,
texts:s?.texts??(element.text?[element.text]:[]),editableText:s?.editableText??null,role:s?.role??null,testTag:s?.testTag??null,contentDescriptions:s?.contentDescriptions??(element.contentDescription?[element.contentDescription]:[]),
actions:s?.actions??[],enabled:s?s.enabled!==false:true,modifiers:(element.modifiers??[]).map(m=>m.label),measurePolicy:element.measurePolicy??null,type:element.type??null,hasImage:element.hostId!==null&&element.hostId!==undefined};
}
function blockValue(block){
switch(block?.kind){
case'text':return block.text;
case'kv':return Object.fromEntries(block.entries);
case'table':return block.rows.map(row=>Object.fromEntries(block.columns.map((column,index)=>[column,row[index]])));
case'json':try{return JSON.parse(block.text);}catch{return block.text;}
case'image':return{kind:'image',caption:block.caption||'',type:block.blob?.type??'',size:block.blob?.size??0,width:block.width??null,height:block.height??null};
default:return null;
}
}
function blockData(block,{withBlob=false}={}){
return{id:block.id,kind:block.kind,value:blockValue(block),...(withBlob&&block.kind==='image'?{blob:block.blob}:{})};
}
function outputsOf(model){
const out={};
for(const block of model?.blocks??[])if(block.id!==null&&block.id!==undefined)out[block.id]=blockValue(block);
return out;
}
function applyUiOps(model,ops){
for(const op of Array.isArray(ops)?ops.slice(0,500):[]){
if(op?.op==='clear'){model.blocks=[];continue;}
if(op?.op==='badge'){model.badge=clipText(op.text,40);continue;}
const block=sanitizeBlock(op);if(!block)continue;
const at=block.id!==null?model.blocks.findIndex(other=>other.id===block.id):-1;
if(at>=0)model.blocks[at]=block;else model.blocks.push(block);
if(model.blocks.length>MAX_BLOCKS)model.blocks.splice(0,model.blocks.length-MAX_BLOCKS);
}
return model;
}
function defaultCreateWorker(name){
if(typeof Worker==='undefined'||typeof Blob==='undefined'||typeof URL?.createObjectURL!=='function')throw new Error('This browser does not offer module Web Workers: plugins are unavailable.');
const url=URL.createObjectURL(new Blob([pluginWorkerSource()],{type:'text/javascript'}));
const worker=new Worker(url,{type:'module',name:`apk-lab-plugin:${String(name).slice(0,40)}`});
return{worker,release:()=>URL.revokeObjectURL(url)};
}
const FRESHEN_MIN_MS=150;
function createPluginHost({vm=null,createWorker=defaultCreateWorker,now=()=>performance.now(),setTimer=(fn,ms)=>setTimeout(fn,ms),clearTimer=id=>clearTimeout(id),
onLogStreaming=()=>{},onFrameWatch=()=>{},onChange=()=>{},onStopped=()=>{},getPackage=()=>null,captureImage=null,actions=null,freshen=null,power='normal'}={}){
let powerLevel=sanitizePower(power),P=powerParams(powerLevel);
const plugins=new Map();
let lastFreshenAt=-Infinity,lastSnapshot=null,frame=0,screen=null,screenSig=null,wantsLogs=false,lastLogSeq=-1;
let logBuffer=[],logDropped=0,netPending=new Map(),eventTimer=null;
let debugBuffer=[],debugDropped=0;
const cache=new Map();let cacheFrame=-1;
const vmQueue=[];let vmBusy=false,vmLastAt=-Infinity,vmTimer=null;
let workerStats=null;
const screenWaiters=new Set();
const wakeScreenWaiters=()=>{if(!screenWaiters.size)return;const list=[...screenWaiters];screenWaiters.clear();for(const wake of list)wake();};
const stats={vmQueries:0,cacheHits:0,vmMs:0,events:0,workersStarted:0};
const running=()=>[...plugins.values()].filter(plugin=>plugin.worker);
const subscribed=name=>running().filter(plugin=>plugin.subs.has(name));
const changed=plugin=>{try{onChange(plugin.id);}catch{}};
const currentScreen=()=>{if(!screen||screen.frame!==frame){screen=screenFromSnapshot(lastSnapshot,{packageName:getPackage()??null,frame});}return screen;};
let wantsFrame=false;
const updateFrameWanted=()=>{const wanted=subscribed('frame').length>0;if(wanted!==wantsFrame){wantsFrame=wanted;try{onFrameWatch(wanted);}catch{}}};
const updateLogWanted=()=>{const wanted=subscribed('log').length>0;if(wanted!==wantsLogs){wantsLogs=wanted;if(!wanted){logBuffer=[];logDropped=0;}try{onLogStreaming(wanted);}catch{}}};
const send=(plugin,message)=>{try{plugin.worker?.postMessage(message);}catch{}};
const record=(plugin,list,item,max)=>{list.push(item);if(list.length>max)list.splice(0,list.length-max);};
function scheduleEvents(){if(eventTimer===null)eventTimer=setTimer(flushEvents,EVENT_MS);}
function flushEvents(){
eventTimer=null;
if(logBuffer.length){const batch=logBuffer;logBuffer=[];const dropped=logDropped;logDropped=0;for(const plugin of subscribed('log')){plugin.stats.logLines+=batch.length;plugin.stats.logDropped+=dropped;send(plugin,{t:'event',name:'log',data:batch});}stats.events++;}
if(debugBuffer.length){const batch=debugBuffer,dropped=debugDropped;debugBuffer=[];debugDropped=0;for(const plugin of subscribed('debug'))send(plugin,{t:'event',name:'debug',data:dropped?batch.map(event=>({...event,dropped})):batch});stats.events++;}
if(netPending.size){const batch=[...netPending.values()];netPending=new Map();for(const plugin of subscribed('network'))send(plugin,{t:'event',name:'network',data:batch});stats.events++;}
}
function pumpVm(){
if(vmBusy||vmTimer!==null||!vmQueue.length)return;
const wait=vmLastAt+P.vmGapMs-now();if(wait>0){vmTimer=setTimer(()=>{vmTimer=null;pumpVm();},wait);return;}
const job=vmQueue.shift();vmBusy=true;vmLastAt=now();stats.vmQueries++;
const started=now();
Promise.resolve().then(()=>{if(!vm?.worker||typeof vm.pluginQuery!=='function')throw Object.assign(new Error('No APK is running.'),{code:'no-apk'});return vm.pluginQuery(job.method,job.args);})
.then(reply=>job.resolve(reply?.value??null),error=>job.reject(error))
.finally(()=>{stats.vmMs+=now()-started;vmBusy=false;vmLastAt=now();pumpVm();});
}
const vmCall=(method,args)=>new Promise((resolve,reject)=>{vmQueue.push({method,args,resolve,reject});pumpVm();});
function cached(key,run){
if(cacheFrame!==frame){cache.clear();cacheFrame=frame;}
const hit=cache.get(key);if(hit){stats.cacheHits++;return hit;}
const promise=run();cache.set(key,promise);promise.catch(()=>{if(cache.get(key)===promise)cache.delete(key);});
return promise;
}
const EMPTY={viewModels:()=>[],fragments:()=>[],activity:()=>null,composeTree:()=>({owners:[],totalNodes:0,truncated:false,notes:['no APK is running']})};
async function layoutBoundsFor(plugin,{names=true}={}){
if(!lastSnapshot)return[];
if(freshen&&lastSnapshot.composeSemanticsStale&&(lastSnapshot.headless||!lastSnapshot.composeSemantics||now()-lastFreshenAt>=FRESHEN_MIN_MS)){lastFreshenAt=now();try{await freshen();}catch{}}
if(!lastSnapshot)return[];
let tree=null;if(names){try{tree=await ask(plugin,'composeTree',{});}catch{tree=null;}}
return buildLayoutBoundsElements(tree,lastSnapshot);
}
const elementOut=layoutBoundsElementOut;
async function targetsFor(plugin,target){
const selector=targetSelector(target),names=selectorResourceNames(selector);let ids={};
if(names.length&&vm?.worker){try{ids=(await ask(plugin,'resourceIds',{names}))?.ids??{};}catch(error){if(error?.code!=='no-apk')throw error;}}
const resolved=resolveSelector(selector,ids),raw=await layoutBoundsFor(plugin,{names:selector.name!==null}),elements=raw.map(elementOut);
return{selector:resolved,raw,elements,matches:matchTargets(elements,resolved)};
}
async function withViewIdNames(plugin,list){
const ids=[...new Set(list.map(element=>element.viewId).filter(Number.isFinite))].slice(0,256);if(!ids.length||!vm?.worker)return list;
let names={};try{names=(await ask(plugin,'resourceIds',{ids}))?.names??{};}catch{return list;}
return list.map(element=>Number.isFinite(element.viewId)?{...element,viewIdName:names[element.viewId]??null}:element);
}
const pageCaller={id:'page',name:'page (MCP)',worker:{},stats:{queries:0,logLines:0,logDropped:0,droppedMessages:0},lastComposeAt:-Infinity,lastShotAt:-Infinity};
function buttonCall(plugin,args){
const op=String(args?.op??''),list=plugin.buttons;
const find=id=>list.find(button=>button.id===String(id??''))??null;
if(op==='add'){
const wanted=buttonId(args.config?.id),existing=wanted?find(wanted):null;
if(existing){Object.assign(existing,sanitizeButtonConfig(args.config,existing));changed(plugin);return{id:existing.id,replaced:true,button:buttonOut(existing)};}
if(list.length>=BUTTON_LIMITS.perPlugin)throw Object.assign(new Error(`At most ${BUTTON_LIMITS.perPlugin} buttons per plugin.`),{code:'limit'});
let id=wanted;while(!id||find(id))id=`b${++plugin.buttonSeq}`;
const button={id,...sanitizeButtonConfig(args.config),busy:false,clicks:0};list.push(button);changed(plugin);
return{id,replaced:false,button:buttonOut(button)};
}
if(op==='list')return list.map(buttonOut);
if(op==='clear'){const removed=list.length;list.splice(0);finishClicks(plugin,null,{ok:false,reason:'removed'});changed(plugin);return{removed};}
const button=find(args.id);if(!button)throw Object.assign(new Error('Button removed or unknown.'),{code:'not-found'});
if(op==='update'){Object.assign(button,sanitizeButtonConfig(args.config,button));changed(plugin);return buttonOut(button);}
if(op==='remove'){list.splice(list.indexOf(button),1);finishClicks(plugin,button.id,{ok:false,reason:'removed'});changed(plugin);return{removed:1};}
throw Object.assign(new Error(`Unknown button operation: ${op.slice(0,20)}`),{code:'bad-args'});
}
function finishClicks(plugin,id,result){
for(const[key,waiters]of plugin.clickWaiters){if(id!==null&&key!==id)continue;plugin.clickWaiters.delete(key);for(const resolve of waiters)resolve(result);}
}
async function serve(plugin,method,args){
if(method==='screen')return currentScreen();
if(method==='button'){if(plugin===pageCaller)throw Object.assign(new Error('Buttons belong to a plugin.'),{code:'unsupported'});return buttonCall(plugin,args??{});}
if(method==='overlay'||method==='track'){
const action=actions?.[method];if(typeof action!=='function')throw Object.assign(new Error(`lab.${method} is not available here.`),{code:'unsupported'});
const caller={id:plugin.id,name:plugin.name},op=String(args?.op??(method==='track'?'start':'open'));
const anchor=method==='overlay'?args?.config?.anchor:'target',target=method==='overlay'?args?.target:args?.target;
if((op==='open'||op==='update'||op==='start')&&anchor!==undefined&&anchor!=='screen'&&anchor!=='window'&&target!==undefined&&target!==null){
const found=await targetsFor(plugin,target);
if(!found.matches.length&&args?.required===true)throw targetNotFound(found.selector);
const keys=found.selector.name!==null?found.matches.map(element=>element.key):null;
return action(caller,{...args,op,selector:found.selector,keys,matches:found.matches.length});
}
return action(caller,{...args,op});
}
if(ACTION_METHODS.has(method)){
const action=actions?.[method];if(typeof action!=='function')throw Object.assign(new Error(`lab.${method} is not available here.`),{code:'unsupported'});
if(PACED_ACTIONS.has(method)&&args?.op!=='wait')return paced(plugin,()=>action({id:plugin.id,name:plugin.name},args??{}));
return action({id:plugin.id,name:plugin.name},args??{});
}
if(method==='find'){
const found=await targetsFor(plugin,args?.target),index=found.selector.index;
return withViewIdNames(plugin,index===null?found.matches.slice(0,200):found.matches.slice(index,index+1));
}
if(method==='highlight'){
const action=actions?.highlight;if(typeof action!=='function')throw Object.assign(new Error('lab.highlight is not available here.'),{code:'unsupported'});
const caller={id:plugin.id,name:plugin.name},op=String(args?.op??'show');
if(op!=='show')return action(caller,{op,id:args?.id,options:args?.options});
const found=await targetsFor(plugin,args?.target);
if(!found.matches.length&&args?.options?.required!==false)throw targetNotFound(found.selector);
return action(caller,{op:'show',id:args?.options?.id,selector:found.selector,elements:found.elements,options:args?.options});
}
if(method==='layoutBounds')return(await layoutBoundsFor(plugin,{names:args?.names!==false})).map(elementOut);
if(method==='renderVariant'){
const run=typeof actions?.renderVariant==='function'?actions.renderVariant:typeof vm?.renderVariant==='function'?(_caller,options)=>vm.renderVariant(options):null;
if(!run)throw Object.assign(new Error('lab.renderVariant is not available here.'),{code:'unsupported'});
const options=JSON.parse(JSON.stringify(args??{}));
let result;try{result=await run({id:plugin.id,name:plugin.name},options);}catch(error){throw Object.assign(error,{code:error?.code??(error?.kind==='vm-busy'?'busy':'failed')});}
return encodeVariantImages(result,{type:options.type,pixels:options.pixels===true});
}
if(method==='screenshot'){
if(typeof captureImage!=='function')throw Object.assign(new Error('Image capture is not available on this page.'),{code:'unsupported'});
const wait=(plugin.lastShotAt??-Infinity)+SCREENSHOT_MS-now();if(wait>0)await new Promise(resolve=>setTimer(resolve,wait));
if(!plugin.worker)throw Object.assign(new Error('Plugin stopped.'),{code:'stopped'});
plugin.lastShotAt=now();
let element=null,named=null;
if(args?.target!==undefined&&args?.target!==null){
const found=await targetsFor(plugin,args.target),chosen=chooseTarget(found.matches,found.selector);if(!chosen)throw targetNotFound(found.selector);
named={element:chosen,matches:found.matches.length};element=found.raw.find(item=>item.key===chosen.key);
}else if(args?.key){element=(await layoutBoundsFor(plugin,{names:false})).find(item=>item.key===String(args.key))??null;if(!element)throw Object.assign(new Error(`Element ${String(args.key).slice(0,60)} is not on the screen (use lab.layoutBounds() for the current keys).`),{code:'not-found'});}
let region=null;
if(args?.bounds!==undefined&&args?.bounds!==null){
const b=args.bounds;if(![b?.left,b?.top,b?.right,b?.bottom].every(Number.isFinite)||!(b.right>b.left&&b.bottom>b.top))throw Object.assign(new Error('bounds needs { left, top, right, bottom } with an area (window coordinates).'),{code:'bad-args'});
region={left:b.left,top:b.top,right:b.right,bottom:b.bottom};
}
const shot=await captureImage({snapshot:lastSnapshot,element:region?null:element,region,padding:named?args?.padding:0,maxWidth:args?.maxWidth,type:args?.type});
return named?{...shot,element:named.element,matches:named.matches}:shot;
}
if(method==='batch'){
const queries=Array.isArray(args?.queries)?args.queries:null;
if(!queries||!queries.length||queries.length>BATCH_MAX)throw Object.assign(new Error(`lab.batch takes 1 to ${BATCH_MAX} queries.`),{code:'bad-args'});
for(const item of queries)if(!BATCH_QUERIES.includes(item?.query))throw Object.assign(new Error(`Not allowed in lab.batch: ${String(item?.query).slice(0,40)}`),{code:'bad-query'});
}
if(!VM_METHODS.has(method))throw Object.assign(new Error(`Unknown method: ${String(method).slice(0,40)}`),{code:'bad-query'});
try{return await ask(plugin,method,args);}
catch(error){if(error?.code==='no-apk'&&EMPTY[method])return EMPTY[method]();throw error;}
}
async function paced(plugin,run){
const previous=plugin.pacedChain??Promise.resolve();let release;const mine=new Promise(resolve=>{release=resolve;});
plugin.pacedChain=previous.then(()=>mine);
await previous;
try{
const wait=(plugin.pacedAt??-Infinity)+P.vmGapMs-now();if(wait>0)await new Promise(resolve=>setTimer(resolve,wait));
if(plugin!==pageCaller&&!plugin.worker)throw Object.assign(new Error('Plugin stopped.'),{code:'stopped'});
return await run();
}finally{plugin.pacedAt=now();release();}
}
async function ask(plugin,method,args){
if(!vm?.worker&&EMPTY[method])return EMPTY[method]();
plugin.stats.queries++;
const safeArgs=JSON.parse(JSON.stringify(args??{}));
if(method==='composeTree'){
const key=`composeTree:${safeArgs.maxNodes??''}:${(safeArgs.locals??[]).join(',')}`;
if(cacheFrame===frame&&cache.has(key)){stats.cacheHits++;return cache.get(key);}
const wait=plugin.lastComposeAt+P.composeTreeMs-now();
if(wait>0)await new Promise(resolve=>setTimer(resolve,wait));
if(!plugin.worker)throw Object.assign(new Error('Plugin stopped.'),{code:'stopped'});
plugin.lastComposeAt=now();
return cached(key,()=>vmCall('composeTree',safeArgs));
}
if(UNCACHED_VM_METHODS.has(method))return vmCall(method,safeArgs);
return cached(`${method}:${JSON.stringify(safeArgs)}`,()=>vmCall(method,safeArgs));
}
function onMessage(plugin,data){
if(!data||typeof data!=='object'||!plugin.worker)return;
const t=now();if(t-plugin.rate.at>=1000){plugin.rate.at=t;plugin.rate.count=0;}
if(++plugin.rate.count>MAX_MESSAGES_PER_SECOND){plugin.stats.droppedMessages++;return;}
switch(data.t){
case'ready':plugin.release?.();plugin.release=null;send(plugin,{t:'power',watchMinMs:P.watchMinMs});send(plugin,{t:'start',id:plugin.id,name:plugin.name,code:plugin.code,info:{packageName:getPackage()??null}});return;
case'started':plugin.status='rodando';changed(plugin);return;
case'done':if(!data.ok){plugin.status='erro';if(data.phase==='compile')stopWorker(plugin,'erro');}plugin.finished=true;changed(plugin);return;
case'error':record(plugin,plugin.errors,{phase:clipText(data.phase,40),message:clipText(data.message,2000),stack:clipText(data.stack,4000),at:Date.now()},MAX_ERRORS);plugin.errorCount++;if(data.phase==='compile'||data.phase==='run')plugin.status='erro';changed(plugin);return;
case'console':record(plugin,plugin.console,{level:['log','info','warn','error','debug'].includes(data.level)?data.level:'log',text:clipText(data.text,2000),at:Date.now()},MAX_CONSOLE);changed(plugin);return;
case'ui':applyUiOps(plugin.output,data.ops);changed(plugin);return;
case'clicked':{
const id=String(data.id??''),button=plugin.buttons.find(item=>item.id===id),started=plugin.clickStarted.get(id)??now();plugin.clickStarted.delete(id);
if(button)button.busy=false;
finishClicks(plugin,id,{ok:data.ok!==false,handlers:Number(data.handlers)||0,ms:Math.round(now()-started),...(data.ok===false?{error:clipText(data.error,400)}:{})});changed(plugin);return;
}
case'sub':{
const name=String(data.name);if(!PLUGIN_EVENTS.includes(name))return;
if(data.on)plugin.subs.add(name);else plugin.subs.delete(name);
if(name==='log')updateLogWanted();
if(name==='frame')updateFrameWanted();
return;
}
case'call':{
const id=data.id;if(!Number.isSafeInteger(id))return;
if(plugin.pendingCalls>=MAX_PENDING_CALLS){send(plugin,{t:'reply',id,ok:false,error:{code:'busy',message:`More than ${MAX_PENDING_CALLS} pending queries in this plugin; wait for the replies.`}});return;}
plugin.pendingCalls++;
serve(plugin,String(data.method),data.args).then(value=>send(plugin,{t:'reply',id,ok:true,value}),error=>send(plugin,{t:'reply',id,ok:false,error:{code:error?.code??'failed',message:clipText(error?.message??error,400),...(Array.isArray(error?.errors)?{errors:error.errors.slice(0,50).map(item=>({line:Number(item?.line)||0,message:clipText(item?.message,400)}))}:{}),...(error?.exception&&typeof error.exception==='object'?{exception:{type:clipText(error.exception.type,200),message:clipText(error.exception.message,1000),stack:(Array.isArray(error.exception.stack)?error.exception.stack:[]).slice(0,12).map(line=>clipText(line,200)),cause:error.exception.cause?clipText(error.exception.cause,400):null}}:{})}}))
.finally(()=>{plugin.pendingCalls--;});
return;
}
default:return;
}
}
function startWorker(plugin){
if(plugin.worker)return;
let created;
try{created=createWorker(plugin.name);}catch(error){plugin.status='erro';record(plugin,plugin.errors,{phase:'worker',message:clipText(error?.message??error,2000),stack:'',at:Date.now()},MAX_ERRORS);changed(plugin);return;}
Object.assign(plugin,{worker:created.worker,release:created.release??null,status:'iniciando',subs:new Set(),pendingCalls:0,finished:false,lastComposeAt:-Infinity,startedAt:Date.now(),rate:{at:now(),count:0}});
plugin.output={blocks:[],badge:''};plugin.buttons=[];plugin.buttonSeq=0;plugin.clickStarted=new Map();stats.workersStarted++;
const worker=created.worker;
worker.onmessage=event=>{if(plugin.worker===worker)onMessage(plugin,event.data);};
worker.onerror=event=>{if(plugin.worker!==worker)return;event?.preventDefault?.();record(plugin,plugin.errors,{phase:'worker',message:clipText(event?.message||'The plugin Worker failed (module or memory error).',2000),stack:'',at:Date.now()},MAX_ERRORS);plugin.errorCount++;stopWorker(plugin,'erro');};
worker.onmessageerror=()=>{if(plugin.worker===worker){plugin.stats.droppedMessages++;}};
changed(plugin);
}
function stopWorker(plugin,status='parado'){
const worker=plugin.worker;
if(worker){plugin.worker=null;try{worker.terminate();}catch{}plugin.release?.();plugin.release=null;try{onStopped(plugin.id);}catch{}}
plugin.subs=new Set();plugin.pendingCalls=0;plugin.status=status;
plugin.buttons=[];plugin.clickStarted=new Map();finishClicks(plugin,null,{ok:false,reason:'stopped'});
updateLogWanted();updateFrameWanted();changed(plugin);
}
const normalize=item=>({id:String(item.id),name:String(item.name??'Plugin').slice(0,120),code:String(item.code??''),enabled:!!item.enabled,packageFilter:String(item.packageFilter??'')});
function blank(item){
return{...normalize(item),worker:null,release:null,status:'parado',reason:'',subs:new Set(),output:{blocks:[],badge:''},buttons:[],buttonSeq:0,clickWaiters:new Map(),clickStarted:new Map(),console:[],errors:[],errorCount:0,pendingCalls:0,finished:false,userStopped:false,
lastComposeAt:-Infinity,startedAt:null,rate:{at:0,count:0},stats:{queries:0,logLines:0,logDropped:0,droppedMessages:0}};
}
function reconcile(){
const pkg=getPackage()??null;
for(const plugin of plugins.values()){
const should=plugin.enabled&&!plugin.userStopped&&packageMatches(plugin.packageFilter,pkg);
plugin.reason=!plugin.enabled?'off':plugin.userStopped?'stopped in the panel':!packageMatches(plugin.packageFilter,pkg)?(pkg?`only for ${plugin.packageFilter}`:'waiting for an APK of the package'):'';
if(should&&!plugin.worker&&plugin.status!=='erro')startWorker(plugin);
else if(!should&&plugin.worker)stopWorker(plugin);
else changed(plugin);
}
}
return{
setPlugins(list){
const next=new Map();
for(const item of Array.isArray(list)?list:[]){
if(!item?.id)continue;const data=normalize(item);let plugin=plugins.get(data.id);
if(!plugin)plugin=blank(data);
else{
const restart=plugin.worker&&(plugin.code!==data.code||plugin.name!==data.name);
if(plugin.enabled!==data.enabled||plugin.code!==data.code){plugin.userStopped=false;if(plugin.status==='erro'&&!plugin.worker)plugin.status='parado';}
Object.assign(plugin,data);if(restart)stopWorker(plugin);
}
next.set(data.id,plugin);
}
for(const[id,plugin]of plugins)if(!next.has(id)){stopWorker(plugin);}
plugins.clear();for(const[id,plugin]of next)plugins.set(id,plugin);
reconcile();
},
stop(id){const plugin=plugins.get(id);if(!plugin)return;plugin.userStopped=true;stopWorker(plugin);plugin.reason='stopped in the panel';changed(plugin);},
query(method,args={}){return serve(pageCaller,String(method),args??{});},
refresh(id){const plugin=plugins.get(id);if(!plugin?.worker||!plugin.subs.has('refresh'))return false;send(plugin,{t:'event',name:'refresh',data:{at:Date.now()}});stats.events++;return true;},
routeMessage(id,message){const plugin=plugins.get(id);if(!plugin?.worker)return false;send(plugin,{t:'route',data:message});stats.events++;return true;},
emit(id,name,data){const plugin=plugins.get(id);if(!plugin?.worker||!plugin.subs.has(name))return false;send(plugin,{t:'event',name,data});stats.events++;return true;},
clickButton(id,buttonKey,{by='user'}={}){
const plugin=plugins.get(String(id));if(!plugin)return Promise.resolve({ok:false,reason:'not-found'});
if(!plugin.worker)return Promise.resolve({ok:false,reason:'stopped'});
const button=plugin.buttons.find(item=>item.id===String(buttonKey));if(!button)return Promise.resolve({ok:false,reason:'not-found'});
if(button.disabled)return Promise.resolve({ok:false,reason:'disabled'});
if(button.busy)return Promise.resolve({ok:false,reason:'busy'});
button.busy=true;button.clicks=(button.clicks??0)+1;plugin.clickStarted.set(button.id,now());
const before=new Map(plugin.output.blocks.filter(block=>block.id!==null).map(block=>[block.id,block]));
const done=new Promise(resolve=>{const list=plugin.clickWaiters.get(button.id)??[];list.push(resolve);plugin.clickWaiters.set(button.id,list);});
send(plugin,{t:'click',id:button.id,by:by==='mcp'?'mcp':'user'});stats.events++;changed(plugin);
return done.then(result=>typeof result.handlers!=='number'?result:{
...result,outputs:outputsOf(plugin.output),written:plugin.output.blocks.filter(block=>block.id!==null&&before.get(block.id)!==block).map(block=>block.id)});
},
restart(id){const plugin=plugins.get(id);if(!plugin)return;stopWorker(plugin);plugin.userStopped=false;plugin.status='parado';plugin.console=[];plugin.errors=[];plugin.errorCount=0;reconcile();},
snapshot(snapshot){
lastSnapshot=snapshot??null;frame++;
wakeScreenWaiters();
if(!plugins.size||!running().length)return;
const next=currentScreen(),sig=screenKey(next);
if(sig!==screenSig){screenSig=sig;for(const plugin of subscribed('screen'))send(plugin,{t:'event',name:'screen',data:next});stats.events++;}
},
waitScreenChange(timeoutMs=150){
return new Promise(resolve=>{
let settled=false,timer=null;
const done=()=>{
if(settled)return;
settled=true;
screenWaiters.delete(done);
if(timer!==null)clearTimer(timer);
resolve();
};
screenWaiters.add(done);
timer=setTimer(done,Math.max(1,Number(timeoutMs)||150));
});
},
frame(geometry){if(!plugins.size)return;const list=subscribed('frame');if(!list.length)return;for(const plugin of list)send(plugin,{t:'event',name:'frame',data:geometry});stats.events++;},
get wantsFrame(){return wantsFrame;},
logcat(message){
if(!wantsLogs||!Array.isArray(message?.rows)||message.count)return;
if(message.reset&&Number.isFinite(message.total)&&message.total<=lastLogSeq)lastLogSeq=-1;
for(const row of message.rows){
const seq=Number(row?.[0]);if(!(seq>lastLogSeq))continue;lastLogSeq=seq;
logBuffer.push({seq,uptime:row[1],wall:row[2],pid:row[3],tid:row[4],thread:row[5],level:row[6],tag:row[7],message:row[8]});
}
if(logBuffer.length>MAX_LOG_BATCH){logDropped+=logBuffer.length-MAX_LOG_BATCH;logBuffer=logBuffer.slice(logBuffer.length-MAX_LOG_BATCH);}
if(logBuffer.length)scheduleEvents();
},
hookCalls(message){
if(!plugins.size||!Array.isArray(message?.batches))return;
for(const batch of message.batches){
const plugin=plugins.get(String(batch?.owner??''));if(!plugin?.worker||!plugin.subs.has('call')||!Array.isArray(batch.calls)||!batch.calls.length)continue;
plugin.stats.calls=(plugin.stats.calls??0)+batch.calls.length;send(plugin,{t:'event',name:'call',data:batch.calls});stats.events++;
}
},
debugEvent(event){
if(!plugins.size||!subscribed('debug').length||!event||typeof event!=='object')return;
if(debugBuffer.length>=MAX_DEBUG_EVENTS){debugDropped++;return;}
let data;try{data=JSON.parse(JSON.stringify(event));}catch{return;}
debugBuffer.push(data);scheduleEvents();
},
netlog(message){
if(!Array.isArray(message?.rows)||!message.rows.length)return;
if(!plugins.size||!subscribed('network').length)return;
for(const row of message.rows){if(row&&Number.isFinite(row.seq))netPending.set(row.seq,row);}
if(netPending.size>MAX_LOG_BATCH)netPending=new Map([...netPending].slice(-MAX_LOG_BATCH));
scheduleEvents();
},
vmChanged(){
lastLogSeq=-1;cache.clear();cacheFrame=-1;frame++;lastSnapshot=null;screenSig=null;wakeScreenWaiters();reconcile();
if(wantsLogs){try{onLogStreaming(true);}catch{}}
},
get wantsLogs(){return wantsLogs;},
list(){return[...plugins.values()];},
get(id){return plugins.get(id)??null;},
outputs(idOrName){const key=String(idOrName??''),plugin=plugins.get(key)??[...plugins.values()].find(item=>item.name===key);return plugin?outputsOf(plugin.output):null;},
get runningCount(){return running().length;},
get stats(){return{...stats,queued:vmQueue.length,running:running().length,power:powerLevel,worker:workerStats};},
get power(){return powerLevel;},
setWorkerStats(status){workerStats=status??null;},
get workerStats(){return workerStats;},
setPower(level){
const next=sanitizePower(level);if(next===powerLevel)return powerLevel;
powerLevel=next;P=powerParams(next);
for(const plugin of running())send(plugin,{t:'power',watchMinMs:P.watchMinMs});
if(vmTimer!==null){clearTimer(vmTimer);vmTimer=null;pumpVm();}
return powerLevel;
},
dispose(){for(const plugin of plugins.values())stopWorker(plugin);plugins.clear();wakeScreenWaiters();if(eventTimer!==null)clearTimer(eventTimer);eventTimer=null;if(vmTimer!==null)clearTimer(vmTimer);vmTimer=null;},
};
}

}, new URL("../plugin-host.js?v=c69b9d5d6e0e", __base).href],
"screen-capture.js": [(__e, __r, __m) => {
__def(__e, { MAX_CAPTURE_WIDTH: () => MAX_CAPTURE_WIDTH, MAX_DOM_NODES: () => MAX_DOM_NODES, MAX_PADDING: () => MAX_PADDING, paintScreen: () => paintScreen, regionOf: () => regionOf, renderDomElement: () => renderDomElement, drawnByDom: () => drawnByDom, captureImage: () => captureImage });

const { flattenViews, cropRect } = __r("compose-inspector-panel.js");
const MAX_CAPTURE_WIDTH=2048,MAX_DOM_NODES=600,MAX_PADDING=64;
const TYPES=new Set(['image/png','image/jpeg','image/webp']);
const failure=(code,message)=>Object.assign(new Error(message),{code});
function layerSize(layer){
if(!layer)return{width:0,height:0};
return layer.tagName==='CANVAS'?{width:layer.width|0,height:layer.height|0}:{width:layer.naturalWidth|0,height:layer.naturalHeight|0};
}
function toBlob(canvas,type){
if(typeof canvas.convertToBlob==='function')return canvas.convertToBlob({type});
return new Promise((resolve,reject)=>canvas.toBlob(blob=>blob?resolve(blob):reject(failure('encode','The browser did not encode the image.')),type));
}
function paintScreen(snapshot,getHost,canvas,{limit=1080,fit=false}={}){
if(!snapshot)throw failure('no-apk','No screen shown.');
const views=flattenViews(snapshot),roots=views.filter(view=>view.depth===0&&view.bounds&&view.visible);
const width=Math.max(0,...roots.map(view=>view.bounds.right)),height=Math.max(0,...roots.map(view=>view.bounds.bottom));
if(!(width>0&&height>0))throw failure('no-image','The screen has no drawn content yet.');
const layers=[];let domViews=0;
for(const view of views){
if(!view.visible||!view.bounds)continue;
if(view.rasterHostId===null||view.rasterHostId===undefined){if(view.depth>0&&!view.compose)domViews++;continue;}
if(view.rasterHostId!==view.id)continue;
const layer=getHost(view.id)?._contentLayer,size=layerSize(layer);if(!(size.width>0&&size.height>0))continue;
layers.push({layer,size,b:view.bounds});
}
if(!layers.length)throw failure('no-image','No View of the screen has content raster (the screen is drawn by the page DOM).');
let k,dx=0,dy=0;
if(fit){k=Math.min(canvas.width/width,canvas.height/height);dx=(canvas.width-width*k)/2;dy=(canvas.height-height*k)/2;}
else{k=Math.min(1,limit/width);canvas.width=Math.max(1,Math.round(width*k));canvas.height=Math.max(1,Math.round(height*k));}
const ctx=canvas.getContext('2d');if(fit){ctx.fillStyle='#000';ctx.fillRect(0,0,canvas.width,canvas.height);}
for(const{layer,size,b}of layers)ctx.drawImage(layer,0,0,size.width,size.height,dx+b.left*k,dy+b.top*k,(b.right-b.left)*k,(b.bottom-b.top)*k);
return{width:canvas.width,height:canvas.height,drawn:layers.length,domViews};
}
function regionOf(value){
const box=value&&typeof value==='object'?(value.boundsInWindow??value.bounds??value):null;
if(!box||![box.left,box.top,box.right,box.bottom].every(Number.isFinite))return null;
return box.right>box.left&&box.bottom>box.top?{left:box.left,top:box.top,right:box.right,bottom:box.bottom}:null;
}
async function renderDomElement(host,canvas,{limit=1080,doc=globalThis.document,notes=[]}={}){
const view=doc.defaultView??globalThis,width=host.offsetWidth,height=host.offsetHeight;
if(!(width>0&&height>0))throw failure('no-image','The component has no size on screen (it has not been drawn yet, or it is hidden).');
const dataUrl=async url=>{const blob=await(await view.fetch(url)).blob();return new Promise((resolve,reject)=>{const reader=new view.FileReader();reader.onload=()=>resolve(reader.result);reader.onerror=()=>reject(reader.error);reader.readAsDataURL(blob);});};
const clone=host.cloneNode(true),pairs=[[host,clone]],waits=[];let nodes=0,lost=0;
while(pairs.length){
const[from,to]=pairs.pop();if(++nodes>MAX_DOM_NODES)throw failure('no-image',`The component has more than ${MAX_DOM_NODES} elements on the page: capture a smaller component.`);
const computed=view.getComputedStyle(from);let css='';
for(let i=0;i<computed.length;i++){const name=computed[i],value=computed.getPropertyValue(name);if(value)css+=`${name}:${value};`;}
if(from===host)css+='position:absolute;left:0;top:0;right:auto;bottom:auto;margin:0;transform:none;opacity:1;visibility:visible;';
if(from.tagName==='CANVAS'){
const image=doc.createElement('img');image.setAttribute('style',css);
try{const copy=doc.createElement('canvas');copy.width=from.width;copy.height=from.height;copy.getContext('2d').drawImage(from,0,0);image.setAttribute('src',copy.toDataURL('image/png'));}catch{lost++;}
to.replaceWith(image);continue;
}
to.setAttribute('style',css);
if(from.tagName==='IMG'&&from.currentSrc&&!from.currentSrc.startsWith('data:'))waits.push(dataUrl(from.currentSrc).then(url=>{to.setAttribute('src',url);to.removeAttribute('srcset');},()=>{lost++;to.removeAttribute('src');}));
if(from.tagName==='INPUT')to.setAttribute('value',from.value??'');else if(from.tagName==='TEXTAREA')to.textContent=from.value??'';
for(const match of computed.getPropertyValue('background-image').matchAll(/url\("((?:blob|https?):[^"]+)"\)/g))waits.push(dataUrl(match[1]).then(url=>{to.setAttribute('style',to.getAttribute('style').split(match[1]).join(url));},()=>{lost++;}));
for(let i=0;i<from.children.length;i++)if(to.children[i])pairs.push([from.children[i],to.children[i]]);
}
await Promise.all(waits);
if(lost)notes.push(`${lost} ${lost===1?'image of the component':'images of the component'} could not be copied and ${lost===1?'was':'were'} left out`);
const wrapper=doc.createElement('div');wrapper.setAttribute('xmlns','http://www.w3.org/1999/xhtml');wrapper.setAttribute('style',`position:relative;width:${width}px;height:${height}px;overflow:hidden;margin:0;padding:0`);wrapper.append(clone);
const k=Math.min(2,limit/width),w=Math.max(1,Math.round(width*k)),h=Math.max(1,Math.round(height*k));
const svg=`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${width} ${height}"><foreignObject x="0" y="0" width="${width}" height="${height}">${new view.XMLSerializer().serializeToString(wrapper)}</foreignObject></svg>`;
const image=new view.Image();image.decoding='sync';
await new Promise((resolve,reject)=>{image.onload=resolve;image.onerror=()=>reject(failure('no-image','The browser could not build the image of this component from the page DOM.'));image.src='data:image/svg+xml;charset=utf-8,'+encodeURIComponent(svg);});
canvas.width=w;canvas.height=h;canvas.getContext('2d').drawImage(image,0,0,w,h);
notes.push('View drawn by the page DOM: image built from the elements and styles the page shows');
}
function drawnByDom(element,host){
if(!host||element?.kind!=='view'||host.isConnected===false)return false;
if(host.dataset?.canvasNative==='true')return false;
return!(host._contentLayer&&String(element.hostId)===String(element.id))||!!host.querySelector?.('.android-view:not([data-canvas-native="true"])');
}
async function captureImage({snapshot,getHost,element=null,region=null,padding=0,maxWidth=1080,type='image/png',doc=globalThis.document,renderDom=renderDomElement}){
if(!snapshot)throw failure('no-apk','No screen shown.');
const format=TYPES.has(type)?type:'image/png',limit=Math.max(16,Math.min(MAX_CAPTURE_WIDTH,Number(maxWidth)||1080)),notes=[];
const canvas=doc.createElement('canvas'),margin=Math.max(0,Math.min(MAX_PADDING,Number(padding)||0));
const own=element&&!region?getHost(element.id):null,dom=drawnByDom(element,own);
if(dom){
await renderDom(own,canvas,{limit,doc,notes});
if(margin>0)notes.push('padding does not apply to a View drawn by the page DOM');
}else if(element&&!region&&(margin>0||element.hostId===null||element.hostId===undefined)){
const b=element.windowBounds??element.bounds;if(!b)throw failure('no-image','The element has no bounds in the window.');
region={left:b.left-margin,top:b.top-margin,right:b.right+margin,bottom:b.bottom+margin};
}
if(dom){}else if(region){
const views=flattenViews(snapshot),layers=[];
for(const view of views){
if(!view.visible||!view.bounds||view.rasterHostId!==view.id)continue;
const b=view.bounds;if(b.right<=region.left||b.left>=region.right||b.bottom<=region.top||b.top>=region.bottom)continue;
const layer=getHost(view.id)?._contentLayer,size=layerSize(layer);if(!(size.width>0&&size.height>0))continue;
layers.push({layer,size,b});
}
if(!layers.length)throw failure('no-image','No screen raster covers that area (off screen, or drawn by the page DOM).');
const rw=region.right-region.left,rh=region.bottom-region.top;
const native=Math.max(1,...layers.map(({size,b})=>size.width/Math.max(1,b.right-b.left))),k=Math.min(native,limit/rw);
canvas.width=Math.max(1,Math.round(rw*k));canvas.height=Math.max(1,Math.round(rh*k));
const ctx=canvas.getContext('2d');
for(const{layer,size,b}of layers)ctx.drawImage(layer,0,0,size.width,size.height,(b.left-region.left)*k,(b.top-region.top)*k,(b.right-b.left)*k,(b.bottom-b.top)*k);
}else if(element){
if(element.hostId===null||element.hostId===undefined)throw failure('no-image','This element is drawn by the page DOM: there is no raster to crop.');
const layer=getHost(element.hostId)?._contentLayer,size=layerSize(layer);
if(!(size.width>0&&size.height>0))throw failure('no-image','The displayed frame has no raster for this element yet (the app has not drawn yet).');
const r=cropRect(element.cropBounds,element.hostSize,size);if(!r)throw failure('no-image','The element is outside the visible area.');
const k=Math.min(1,limit/r.sw);canvas.width=Math.max(1,Math.round(r.sw*k));canvas.height=Math.max(1,Math.round(r.sh*k));
canvas.getContext('2d').drawImage(layer,r.sx,r.sy,r.sw,r.sh,0,0,canvas.width,canvas.height);
}else{
const painted=paintScreen(snapshot,getHost,canvas,{limit});
if(painted.domViews)notes.push(`${painted.domViews} Views drawn by the page DOM do not appear in the image`);
}
let blob;try{blob=await toBlob(canvas,format);}catch(error){if(!dom||error?.code)throw error;throw failure('no-image','This browser does not allow reading the image of a View built from the page DOM (canvas marked as cross-origin).');}
const width=canvas.width,height=canvas.height;canvas.width=0;canvas.height=0;
return{blob,width,height,type:format,notes};
}

}, new URL("../screen-capture.js?v=c69b9d5d6e0e", __base).href],
"layout-bounds.js": [(__e, __r, __m) => {
__def(__e, { LAYOUT_BOUNDS_COLORS: () => LAYOUT_BOUNDS_COLORS, MAX_LAYOUT_RECTS: () => MAX_LAYOUT_RECTS, layoutBoundsRects: () => layoutBoundsRects, drawLayoutBounds: () => drawLayoutBounds });

const LAYOUT_BOUNDS_COLORS={bounds:'#ff0000',corners:'rgb(63,127,255)',margin:'rgba(255,0,255,0.247)',compose:'#ff0000',modifier:'#0000ff',focus:'rgb(63,127,255)'};
const MAX_LAYOUT_RECTS=8000;
const OWNER=/AndroidComposeView;$/;
const finite=(...values)=>values.every(Number.isFinite);
const IDENTITY=Object.freeze([1,0,0,1,0,0]);
const multiply=(m,n)=>[m[0]*n[0]+m[2]*n[1],m[1]*n[0]+m[3]*n[1],m[0]*n[2]+m[2]*n[3],m[1]*n[2]+m[3]*n[3],m[0]*n[4]+m[2]*n[5]+m[4],m[1]*n[4]+m[3]*n[5]+m[5]];
const translate=(m,x,y)=>!x&&!y?m:[m[0],m[1],m[2],m[3],m[0]*x+m[2]*y+m[4],m[1]*x+m[3]*y+m[5]];
const apply=(m,x,y)=>[m[0]*x+m[2]*y+m[4],m[1]*x+m[3]*y+m[5]];
const plain=m=>Math.abs(m[1])<1e-9&&Math.abs(m[2])<1e-9;
const viewMatrix=t=>Array.isArray(t)&&t.length===9&&t.every(Number.isFinite)?[t[0],t[3],t[1],t[4],t[2],t[5]]:null;
const intersect=(a,b)=>!a?b:!b?a:{left:Math.max(a.left,b.left),top:Math.max(a.top,b.top),right:Math.min(a.right,b.right),bottom:Math.min(a.bottom,b.bottom)};
const boxOfQuad=q=>({left:Math.min(q[0],q[2],q[4],q[6]),top:Math.min(q[1],q[3],q[5],q[7]),right:Math.max(q[0],q[2],q[4],q[6]),bottom:Math.max(q[1],q[3],q[5],q[7])});
const quadOf=(m,l,t,r,b)=>[...apply(m,l,t),...apply(m,r,t),...apply(m,r,b),...apply(m,l,b)];
const mapBox=(m,b)=>plain(m)?(([l,t],[r,bo])=>({left:Math.min(l,r),top:Math.min(t,bo),right:Math.max(l,r),bottom:Math.max(t,bo)}))(apply(m,b.left,b.top),apply(m,b.right,b.bottom)):boxOfQuad(quadOf(m,b.left,b.top,b.right,b.bottom));
function layoutBoundsRects(snapshot,{origin={x:0,y:0},cap=MAX_LAYOUT_RECTS}={}){
const out=[],layoutByOwner=new Map(),semanticsByOwner=new Map();
for(const owner of snapshot?.composeLayout?.owners??[])if(owner?.source&&Array.isArray(owner.rects))layoutByOwner.set(String(owner.ownerViewId),owner.rects);
for(const owner of snapshot?.composeSemantics?.owners??[])if(owner?.attached!==false)semanticsByOwner.set(String(owner.ownerViewId),owner.nodes??[]);
const push=(item,m,clip)=>{
if(out.length>=cap)return;
const{left,top,right,bottom}=item;if(!finite(left,top,right,bottom))return;
let placed;
if(plain(m)){const box=mapBox(m,item);placed={...item,...box};if(item.inner)placed.inner=mapBox(m,item.inner);}
else{const quad=quadOf(m,left,top,right,bottom);placed={...item,...boxOfQuad(quad),quad};if(item.inner)placed.inner=mapBox(m,item.inner);}
if(clip){if(!(clip.right>clip.left&&clip.bottom>clip.top)||clip.right<=placed.left||clip.left>=placed.right||clip.bottom<=placed.top||clip.top>=placed.bottom)return;if(clip.left>placed.left||clip.top>placed.top||clip.right<placed.right||clip.bottom<placed.bottom)placed.clip=clip;}
out.push(placed);
};
const sized=b=>b&&finite(b.left,b.top,b.right,b.bottom)&&b.right>b.left&&b.bottom>b.top;
const childMarks=(child,m,clip)=>{
const b=child.bounds&&finite(child.bounds.left,child.bounds.top,child.bounds.right,child.bounds.bottom)?child.bounds:{left:0,top:0,right:0,bottom:0};
const g=child.margin;
if(g&&(g.left||g.top||g.right||g.bottom))push({kind:'margin',left:b.left-(g.left||0),top:b.top-(g.top||0),right:b.right+(g.right||0),bottom:b.bottom+(g.bottom||0),inner:{left:b.left,top:b.top,right:b.right,bottom:b.bottom}},m,clip);
if(child.visibility!==8&&sized(b))push({kind:'bounds',left:b.left,top:b.top,right:b.right,bottom:b.bottom},m,clip);
};
const visit=(view,m,clip,depth)=>{
if(!view||out.length>=cap||depth>128)return;
const b=view.bounds,width=b?b.right-b.left:0,height=b?b.bottom-b.top:0;
if(view.focused&&width>0&&height>0)push({kind:'focus',left:0,top:0,right:width,bottom:height},m,clip);
if(OWNER.test(String(view.type??''))){composeOwner(view,m,clip,depth);return;}
const children=view.children??[];if(!children.length)return;
const content=translate(m,-(view.scrollX||0),-(view.scrollY||0));
let inner=clip;
if(view.clipToPadding!==false&&width>0&&height>0){const p=view.padding??{};inner=intersect(clip,mapBox(m,{left:p.left||0,top:p.top||0,right:width-(p.right||0),bottom:height-(p.bottom||0)}));}
for(const child of children)childMarks(child,content,inner);
for(const child of children){
if(child.visibility!==0&&child.visibility!==undefined)continue;
if(child.laidOut===false||!sized(child.bounds)||!((child.alpha??1)>0))continue;
let cm=translate(content,child.bounds.left,child.bounds.top);const t=viewMatrix(child.transformMatrix);if(t)cm=multiply(cm,t);
const own=mapBox(cm,{left:0,top:0,right:child.bounds.right-child.bounds.left,bottom:child.bounds.bottom-child.bounds.top});
visit(child,cm,view.clipChildren!==false?intersect(inner,own):inner,depth+1);
}
};
const composeOwner=(view,m,clip,depth)=>{
const rects=layoutByOwner.get(String(view.id));
if(rects)for(const r of rects){
if(out.length>=cap)break;
let rclip=clip;if(r.clip)rclip=intersect(clip,mapBox(m,r.clip));
if(r.quad){const quad=[];for(let i=0;i<8;i+=2)quad.push(...apply(m,r.quad[i],r.quad[i+1]));const item={kind:r.kind,...boxOfQuad(quad),quad};pushPlaced(item,rclip);}
else push({kind:r.kind,left:r.left,top:r.top,right:r.right,bottom:r.bottom},m,rclip);
}else for(const node of semanticsByOwner.get(String(view.id))??[]){
const r=node.boundsInRoot;if(!r||node.invisibleToUser||node.placed===false||!sized(r))continue;
push({kind:'semantics',left:r.left,top:r.top,right:r.right,bottom:r.bottom},m,clip);
}
for(const layer of view.children??[]){
if(!layer?.children?.length)continue;
let lm=translate(m,layer.bounds?.left||0,layer.bounds?.top||0);const lt=viewMatrix(layer.transformMatrix);if(lt)lm=multiply(lm,lt);
for(const holder of layer.children){
if((holder.visibility??0)!==0||!sized(holder.bounds)||!holder.children?.length)continue;
let hm=translate(lm,holder.bounds.left,holder.bounds.top);const ht=viewMatrix(holder.transformMatrix);if(ht)hm=multiply(hm,ht);
visit(holder,hm,clip,depth+2);
}
}
};
const pushPlaced=(item,clip)=>{
if(out.length>=cap)return;
if(clip){if(!(clip.right>clip.left&&clip.bottom>clip.top)||clip.right<=item.left||clip.left>=item.right||clip.bottom<=item.top||clip.top>=item.bottom)return;if(clip.left>item.left||clip.top>item.top||clip.right<item.right||clip.bottom<item.bottom)item.clip=clip;}
out.push(item);
};
for(const root of snapshot?.views??[]){
if(out.length>=cap||!root)break;
const surface=root.windowSurface;
if(surface){
if(surface.visible===false||!finite(surface.x,surface.y))continue;
const window=finite(surface.width,surface.height)?{left:surface.x,top:surface.y,right:surface.x+surface.width,bottom:surface.y+surface.height}:null;
if(!sized(root.bounds)||root.laidOut===false)continue;
let m=translate(IDENTITY,surface.x+root.bounds.left,surface.y+root.bounds.top);const t=viewMatrix(root.transformMatrix);if(t)m=multiply(m,t);
visit(root,m,window,0);
}else{
const base=translate(IDENTITY,origin.x||0,origin.y||0);childMarks(root,base,null);
if(!sized(root.bounds)||root.laidOut===false||(root.visibility??0)!==0)continue;
let m=translate(base,root.bounds.left,root.bounds.top);const t=viewMatrix(root.transformMatrix);if(t)m=multiply(m,t);
visit(root,m,null,0);
}
}
return out;
}
function drawLayoutBounds(canvas,rects,width,height,{density=1}={}){
if(canvas.width!==width)canvas.width=width;if(canvas.height!==height)canvas.height=height;
const ctx=canvas.getContext('2d');ctx.clearRect(0,0,width,height);ctx.lineWidth=1;
const corner=Math.max(1,Math.floor(8*density+0.5)),line=Math.max(1,Math.floor(density+0.5));
const path=r=>{if(r.quad){const q=r.quad;ctx.moveTo(q[0]+0.5,q[1]+0.5);ctx.lineTo(q[2]-0.5,q[3]+0.5);ctx.lineTo(q[4]-0.5,q[5]-0.5);ctx.lineTo(q[6]+0.5,q[7]-0.5);ctx.closePath();}else ctx.rect(r.left+0.5,r.top+0.5,r.right-r.left-1,r.bottom-r.top-1);};
const marks=r=>{
const l=r.left,t=r.top,R=r.right,b=r.bottom;
ctx.rect(l,t,corner,line);ctx.rect(l,t,line,corner);ctx.rect(R-corner,t,corner,line);ctx.rect(R-line,t,line,corner);
ctx.rect(l,b-line,corner,line);ctx.rect(l,b-corner,line,corner);ctx.rect(R-corner,b-line,corner,line);ctx.rect(R-line,b-corner,line,corner);
};
const focus=r=>{const s=corner;ctx.rect(r.left,r.top,s,s);ctx.rect(r.right-s,r.top,s,s);ctx.rect(r.left,r.bottom-s,s,s);ctx.rect(r.right-s,r.bottom-s,s,s);};
const passes=[['margin','fill',LAYOUT_BOUNDS_COLORS.margin,r=>{ctx.rect(r.left,r.top,r.right-r.left,r.bottom-r.top);const i=r.inner;ctx.moveTo(i.left,i.top);ctx.lineTo(i.left,i.bottom);ctx.lineTo(i.right,i.bottom);ctx.lineTo(i.right,i.top);ctx.closePath();}],
['bounds','stroke',LAYOUT_BOUNDS_COLORS.bounds,path],['bounds','fill',LAYOUT_BOUNDS_COLORS.corners,marks],['semantics','stroke',LAYOUT_BOUNDS_COLORS.compose,path],
['compose','stroke',LAYOUT_BOUNDS_COLORS.compose,path],['modifier','stroke',LAYOUT_BOUNDS_COLORS.modifier,path],['focus','fill',LAYOUT_BOUNDS_COLORS.focus,focus],['focus','stroke',LAYOUT_BOUNDS_COLORS.focus,r=>{ctx.moveTo(r.left,r.top);ctx.lineTo(r.right,r.bottom);ctx.moveTo(r.left,r.bottom);ctx.lineTo(r.right,r.top);}]];
for(const[kind,mode,color,shape]of passes){
ctx.fillStyle=ctx.strokeStyle=color;ctx.beginPath();let any=false;
for(const r of rects)if(r.kind===kind&&!r.clip){shape(r);any=true;}
if(any)mode==='fill'?ctx.fill(kind==='margin'?'evenodd':'nonzero'):ctx.stroke();
for(const r of rects)if(r.kind===kind&&r.clip){
ctx.save();ctx.beginPath();ctx.rect(r.clip.left,r.clip.top,r.clip.right-r.clip.left,r.clip.bottom-r.clip.top);ctx.clip();
ctx.beginPath();shape(r);mode==='fill'?ctx.fill(kind==='margin'?'evenodd':'nonzero'):ctx.stroke();ctx.restore();
}
}
return rects.length;
}

}, new URL("../layout-bounds.js?v=c69b9d5d6e0e", __base).href],
"permissions-panel.js": [(__e, __r, __m) => {
__def(__e, { PERMISSION_ICONS: () => PERMISSION_ICONS, createPermissionsPanel: () => createPermissionsPanel });

const { answerDialog, computeGranted, emptyConfig, listRuntimePermissions, sanitizeConfig, setState } = __r("runtime-permissions.js");
const __re0 = __r("runtime-permissions.js"); __def(__e, { DEFAULT_LOCATION: () => __re0.DEFAULT_LOCATION, sanitizeLocation: () => __re0.sanitizeLocation });
const KEY_PREFIX='apkweb-permissions-v1:';
const PERMISSION_ICONS={
LOCATION:'M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7zm0 9.5a2.5 2.5 0 1 1 0-5 2.5 2.5 0 0 1 0 5z',
MICROPHONE:'M12 14c1.66 0 3-1.34 3-3V5c0-1.66-1.34-3-3-3S9 3.34 9 5v6c0 1.66 1.34 3 3 3zm5.3-3c0 3-2.54 5.1-5.3 5.1S6.7 14 6.7 11H5c0 3.41 2.72 6.23 6 6.72V21h2v-3.28c3.28-.48 6-3.3 6-6.72h-1.7z',
CAMERA:'M9 2 7.17 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2h-3.17L15 2H9zm3 15c-2.76 0-5-2.24-5-5s2.24-5 5-5 5 2.24 5 5-2.24 5-5 5z',
OTHER:'M12 1 3 5v6c0 5.55 3.84 10.74 9 12 5.16-1.26 9-6.45 9-12V5l-9-4z',
};
const shortName=name=>name.replace(/^android\.permission\./,'').replace(/^com\.android\./,'');
const storageKey=pkg=>KEY_PREFIX+pkg;
function loadConfig(pkg){try{const text=globalThis.localStorage?.getItem(storageKey(pkg));return text?{...sanitizeConfig(JSON.parse(text)),once:[]}:emptyConfig();}catch{return emptyConfig();}}
function saveConfig(pkg,config){try{globalThis.localStorage?.setItem(storageKey(pkg),JSON.stringify({states:config.states,denials:config.denials}));}catch{}}
function clearConfig(pkg){try{globalThis.localStorage?.removeItem(storageKey(pkg));}catch{}}
function createPermissionsPanel({$,vm,location}){
const S={pkg:null,manifest:null,list:[],config:emptyConfig(),queue:[],open:null,revokedNote:''};
const SELECT_LABELS=[['ask','Ask'],['allow','Allow'],['deny','Deny']];
const push=payload=>{if(!vm.worker)return Promise.resolve();return vm.setPermissions({dialogs:true,...payload}).catch(()=>{});};
function stateNote(entry){
const state=S.config.states[entry.name]??'ask',denials=S.config.denials[entry.name]??0,granted=computeGranted(S.config,S.manifest).has(entry.name);
if(!entry.applicable)return entry.note;
if(S.config.once.includes(entry.name))return'granted for this time only (until the app exits)';
if(state==='ask'&&denials>=2)return'denied twice: Android no longer shows the dialog (the request is denied at once)';
if(state==='ask'&&denials===1)return'denied once: the app may show an explanation before asking again';
if(state==='ask'&&granted)return entry.note;
return entry.note||'';
}
function render(){
const list=$('perms-list'),empty=$('perms-empty');list.replaceChildren();
empty.hidden=S.list.length>0;list.hidden=S.list.length===0;
if(!S.pkg)empty.textContent='Open an APK to see the runtime (dangerous) permissions the app requests in its manifest.';
else if(!S.list.length)empty.textContent='This app\'s manifest requests no runtime (dangerous) permissions. Normal permissions are granted at install time.';
const granted=S.pkg?computeGranted(S.config,S.manifest):new Set();
$('perms-summary').textContent=!S.pkg?'no app':S.list.length?`${S.list.filter(item=>granted.has(item.name)).length} of ${S.list.length} granted`:'none requested';
$('perms-reset').disabled=!S.pkg;if($('sms-send'))$('sms-send').disabled=!S.pkg;
let currentLabel=null,group=null;
for(const entry of S.list){
if(entry.label!==currentLabel){
currentLabel=entry.label;group=document.createElement('div');group.className='perm-group';const title=document.createElement('h4');title.className='perm-group-title';title.textContent=entry.label;group.append(title);list.append(group);
}
const row=document.createElement('div');row.className='perm-row';
const name=document.createElement('span');name.className='perm-name';name.title=entry.name;name.textContent=shortName(entry.name);
const select=document.createElement('select');select.id='perm-'+entry.name.replace(/[^A-Za-z0-9]+/g,'-');select.setAttribute('aria-label',`${entry.label}: ${shortName(entry.name)}`);
for(const[value,label]of SELECT_LABELS){const option=document.createElement('option');option.value=value;option.textContent=label;select.append(option);}
select.value=S.config.states[entry.name]??'ask';select.disabled=!entry.applicable;
select.addEventListener('change',()=>change(entry,select.value));
row.append(name,select);
const note=stateNote(entry);if(note){const small=document.createElement('span');small.className='perm-state';small.textContent=note;row.append(small);}
group.append(row);
}
}
function change(entry,state){
const before=computeGranted(S.config,S.manifest).has(entry.name);
S.config=setState(S.config,entry.name,state);
const after=computeGranted(S.config,S.manifest).has(entry.name);
if(before&&!after)$('perms-note').textContent=`${shortName(entry.name)} revoked. On Android the app process would be killed now; here the revocation takes effect at once and the app keeps running. Reopen the APK to see it restart without the permission.`;
else if(!before&&after)$('perms-note').textContent=`${shortName(entry.name)} granted: it applies from the app's next check (checkSelfPermission).`;
commit();
}
function commit(){if(S.pkg)saveConfig(S.pkg,S.config);render();push({config:S.config});}
const scrim=()=>$('permission-dialog');
function closeDialog(){
const dialog=scrim();dialog.hidden=true;$('perm-allow').onclick=$('perm-once').onclick=$('perm-deny').onclick=null;dialog.onkeydown=null;
const content=$('android-content'),layer=$('android-window-layer');if(S.open?.inertBefore){content.inert=S.open.inertBefore.content;layer.inert=S.open.inertBefore.layer;}
const focusBack=S.open?.focusBack;S.open=null;try{focusBack?.focus?.();}catch{}
}
function showNext(){
if(S.open||!S.queue.length)return;
const item=S.queue[0],{request,index}=item,dialog=request.dialogs[index],dialogEl=scrim();
const content=$('android-content'),layer=$('android-window-layer');
S.open={item,focusBack:document.activeElement,inertBefore:{content:content.inert,layer:layer.inert}};content.inert=true;layer.inert=true;
dialogEl.classList.toggle('dark',!!document.getElementById('dev-dark')?.checked);
$('perm-question').textContent=dialog.question.replace('%s',request.appLabel);
$('perm-detail').textContent=dialog.permissions.map(shortName).join(', ');
$('perm-icon').innerHTML=`<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${PERMISSION_ICONS[dialog.group]??PERMISSION_ICONS.OTHER}"/></svg>`;
$('perm-allow').textContent=dialog.oneTime?'While using the app':'Allow';$('perm-once').hidden=!dialog.oneTime;
const answer=choice=>{const taken=S.open;closeDialog();finish(taken.item,choice);};
$('perm-allow').onclick=()=>answer('allow');$('perm-once').onclick=()=>answer('once');$('perm-deny').onclick=()=>answer('deny');
dialogEl.onkeydown=event=>{
if(event.key==='Escape'){event.preventDefault();const taken=S.open;closeDialog();finish(taken.item,null);return;}
if(event.key!=='Tab')return;
const buttons=['perm-allow','perm-once','perm-deny'].map($).filter(button=>!button.hidden),first=buttons[0],last=buttons.at(-1);
if(event.shiftKey&&document.activeElement===first){event.preventDefault();last.focus();}else if(!event.shiftKey&&document.activeElement===last){event.preventDefault();first.focus();}
};
dialogEl.hidden=false;$('perm-allow').focus();
}
function finish(item,choice){
const{request,index}=item;
if(choice===null){S.queue.shift();vm.permissionResponse(request.id,null);showNext();return;}
if(item.ownConfig){
item.ownConfig=answerDialog(item.ownConfig,request.manifest,request.dialogs[index],choice);
if(index+1<request.dialogs.length)item.index=index+1;else{S.queue.shift();vm.permissionResponse(request.id,item.ownConfig);}
showNext();return;
}
S.config=answerDialog(S.config,S.manifest,request.dialogs[index],choice);
if(index+1<request.dialogs.length)item.index=index+1;
else{S.queue.shift();vm.permissionResponse(request.id,S.config);}
saveConfig(S.pkg,S.config);render();showNext();
}
vm.onPermissionRequest=request=>{
if(!S.pkg){vm.permissionResponse(request.id,null);return;}
if(request.package&&request.package!==S.pkg&&request.manifest){S.queue.push({request,index:0,ownConfig:sanitizeConfig(request.config)});showNext();return;}
S.config=sanitizeConfig(request.config??S.config);
S.queue.push({request,index:0});showNext();
};
vm.onPermissionConfig=config=>{S.config=sanitizeConfig(config);if(S.pkg)saveConfig(S.pkg,S.config);render();};
function writeLocation(){
const block=location.get();$('loc-enabled').checked=block.enabled;
for(const[id,value]of[['loc-lat',block.latitude],['loc-lon',block.longitude],['loc-acc',block.accuracy]])if(document.activeElement!==$(id)){$(id).value=String(value);$(id).removeAttribute('aria-invalid');}
}
function readLocation(){
const fields=[['loc-lat',-90,90,'Latitude'],['loc-lon',-180,180,'Longitude'],['loc-acc',0,100000,'Accuracy']],values=[];
for(const[id,lo,hi,label]of fields){
const text=$(id).value.trim().replace(',','.'),n=Number(text),valid=text!==''&&Number.isFinite(n)&&n>=lo&&n<=hi;
if(valid)$(id).removeAttribute('aria-invalid');else{$(id).setAttribute('aria-invalid','true');$('loc-note').textContent=`${label}: enter a number between ${lo} and ${hi}. The previous value still applies.`;return null;}
values.push(n);
}
return{enabled:$('loc-enabled').checked,latitude:values[0],longitude:values[1],accuracy:values[2]};
}
function onLocationInput(){
const block=readLocation();if(!block)return;
$('loc-note').textContent=block.enabled?'Location on: LocationManager delivers this position to the app (with the permission granted) and notifies the listeners when it changes.':'Location off: isLocationEnabled and isProviderEnabled are false, with no position for the app.';
location.set(block);push({location:block});
}
for(const id of['loc-enabled','loc-lat','loc-lon','loc-acc'])$(id).addEventListener('input',onLocationInput);
const smsButton=$('sms-send');
const sendSms=async()=>{
if(!vm.worker||!S.pkg)return;
const from=$('sms-from').value.trim(),body=$('sms-body').value;
if(!body.trim()){$('sms-note').textContent='Write the message text first.';return;}
smsButton.disabled=true;
try{await vm.receiveSms(from,body);$('sms-note').textContent=`SMS from ${from} received by the device (${body.length} characters): SMS_RECEIVED goes to the apps that hold RECEIVE_SMS.`;}
catch(error){$('sms-note').textContent=`Not delivered: ${error?.message??error}`;}
finally{smsButton.disabled=!S.pkg;}
};
smsButton?.addEventListener('click',sendSms);
$('perms-reset').addEventListener('click',()=>{if(!S.pkg)return;clearConfig(S.pkg);S.config=emptyConfig();$('perms-note').textContent='This app\'s permissions restored to "Ask".';render();push({config:S.config});});
return{
async attach(inventory){
if(S.open)closeDialog();S.queue.length=0;
S.pkg=inventory?.packageName??null;S.manifest=inventory?{usesSdk:inventory.usesSdk,usesPermissions:inventory.usesPermissions??[],declaredPermissions:inventory.declaredPermissions??[]}:null;
S.list=S.manifest?listRuntimePermissions(S.manifest):[];S.config=S.pkg?loadConfig(S.pkg):emptyConfig();render();writeLocation();
if(S.pkg)await push({config:S.config,location:location.get()});
},
detach(){if(S.open)closeDialog();S.queue.length=0;},
refreshLocation:writeLocation,
list(){const granted=computeGranted(S.config,S.manifest);return S.list.map(entry=>({name:entry.name,state:S.config.states[entry.name]??'ask',granted:granted.has(entry.name),applicable:!!entry.applicable}));},
exportConfig(){return{states:{...S.config.states}};},
replaceConfig(config){S.config=sanitizeConfig({states:config.states,denials:{},once:[]});S.revokedNote='';commit();},
set(name,state){
if(!['ask','allow','deny'].includes(state))throw new Error('state is ask, allow or deny');
const full=String(name).includes('.')?String(name):`android.permission.${name}`,entry=S.list.find(item=>item.name===full);
if(!entry)throw new Error(`${full} is not a runtime permission declared by this APK (there are: ${S.list.map(item=>item.name).join(', ')||'none'})`);
if(!entry.applicable)throw new Error(`${full} does not apply to this app (targetSdk / version)`);
change(entry,state);return this.list();
},
get state(){return S;},
};
}

}, new URL("../permissions-panel.js?v=c69b9d5d6e0e", __base).href],
"player/plugin-sandbox.js": [(__e, __r, __m) => {
__def(__e, { RELAY_SOURCE: () => RELAY_SOURCE, createSandboxedWorkerFactory: () => createSandboxedWorkerFactory });

const { pluginWorkerSource } = __r("plugin-runtime.js");
const RELAY_SOURCE=`<!doctype html><meta charset="utf-8"><title>plugins</title><script>
"use strict";
const workers = new Map();
addEventListener('message', event => {
  if (event.source !== parent) return;
  const d = event.data; if (!d || typeof d !== 'object') return;
  if (d.t === 'create' && typeof d.source === 'string' && !workers.has(d.id)) {
    let url = null, worker = null;
    try { url = URL.createObjectURL(new Blob([d.source], { type: 'text/javascript' })); worker = new Worker(url, { name: String(d.name || 'plugin').slice(0, 60) }); }   // classic: browsers refuse module Workers from a Blob URL of an opaque origin; the runtime has no imports
    catch (error) { if (url) URL.revokeObjectURL(url); parent.postMessage({ t: 'error', id: d.id, message: 'The plugin Worker could not be created in this browser (isolated origin): ' + String(error && error.message || error) }, '*'); return; }
    let revoked = false; const revoke = () => { if (!revoked) { revoked = true; URL.revokeObjectURL(url); } };
    worker.onmessage = e => { revoke(); parent.postMessage({ t: 'message', id: d.id, data: e.data }, '*'); };
    worker.onerror = e => { e.preventDefault(); revoke(); parent.postMessage({ t: 'error', id: d.id, message: String(e.message || 'The plugin Worker failed.') }, '*'); };
    worker.onmessageerror = () => parent.postMessage({ t: 'messageerror', id: d.id }, '*');
    workers.set(d.id, worker);
  } else if (d.t === 'post') { const worker = workers.get(d.id); if (worker) worker.postMessage(d.data); }
  else if (d.t === 'terminate') { const worker = workers.get(d.id); if (worker) worker.terminate(); workers.delete(d.id); }
});
parent.postMessage({ t: 'relay-ready' }, '*');
<\/script>`;
function createSandboxedWorkerFactory({doc=globalThis.document,win=globalThis,source=pluginWorkerSource}={}){
let iframe=null,ready=null,sequence=0;
const adapters=new Map();
win.addEventListener('message',event=>{
if(!iframe||event.source!==iframe.contentWindow)return;
const data=event.data;if(!data||typeof data!=='object')return;
if(data.t==='relay-ready'){ready?.resolve();return;}
const adapter=adapters.get(data.id);if(!adapter||adapter.terminated)return;
if(data.t==='message')adapter.onmessage?.({data:data.data});
else if(data.t==='error')adapter.onerror?.({message:String(data.message??'').slice(0,2000),preventDefault(){}});
else if(data.t==='messageerror')adapter.onmessageerror?.();
});
function relay(){
if(ready)return ready.promise;
let resolve;const promise=new Promise(done=>{resolve=done;});ready={promise,resolve};
iframe=doc.createElement('iframe');
iframe.setAttribute('sandbox','allow-scripts');iframe.setAttribute('aria-hidden','true');iframe.setAttribute('tabindex','-1');iframe.title='plugins';
iframe.style.cssText='position:absolute;width:0;height:0;border:0;visibility:hidden';
iframe.srcdoc=RELAY_SOURCE;doc.body.append(iframe);
return promise;
}
const to=message=>iframe?.contentWindow?.postMessage(message,'*');
return name=>{
const id=++sequence,queue=[];let live=false;
const adapter={
onmessage:null,onerror:null,onmessageerror:null,terminated:false,
postMessage(data){if(adapter.terminated)return;if(live)to({t:'post',id,data});else queue.push(data);},
terminate(){if(adapter.terminated)return;adapter.terminated=true;adapters.delete(id);if(live)to({t:'terminate',id});},
};
adapters.set(id,adapter);
relay().then(()=>{
if(adapter.terminated)return;
to({t:'create',id,name:String(name??'').slice(0,40),source:source()});live=true;
for(const data of queue.splice(0))to({t:'post',id,data});
});
return{worker:adapter,release(){}};
};
}

}, new URL("./plugin-sandbox.js?v=c69b9d5d6e0e", __base).href],
"web-audio-player.js": [(__e, __r, __m) => {
__def(__e, { createWebAudioPlayer: () => createWebAudioPlayer });

function createWebAudioPlayer({AudioContextClass=globalThis.AudioContext??globalThis.webkitAudioContext,listen=f=>globalThis.addEventListener?.('pointerdown',f,{passive:true})}={}){
let context=null;const tracks=new Map();
const ensure=()=>{if(!context&&AudioContextClass){context=new AudioContextClass();listen(()=>{if(context.state==='suspended')context.resume?.();});}return context;};
const track=id=>tracks.get(id);
const bufferOf=(t,pcm)=>{
const frames=Math.floor(pcm.length/t.channels),buffer=context.createBuffer(t.channels,frames,t.sampleRate);
for(let c=0;c<t.channels;c++){const channel=buffer.getChannelData(c);for(let i=0;i<frames;i++)channel[i]=pcm[i*t.channels+c];}
return buffer;
};
const stopSources=t=>{for(const source of t.sources){try{source.onended=null;source.stop();}catch{}}t.sources.length=0;t.next=0;};
return{
handle(message){
if(message?.type!=='audio')return false;
const ctx=ensure();if(!ctx)return true;
const{op,id}=message;
if(op==='open'){const gain=ctx.createGain();gain.connect(ctx.destination);tracks.set(id,{...message.format,gain,sources:[],next:0,playing:false,pending:[],rate:1});return true;}
const t=track(id);if(!t)return true;
if(op==='queue'){
if(!t.playing){t.pending.push(message.pcm);return true;}
const source=ctx.createBufferSource();source.buffer=bufferOf(t,message.pcm);source.playbackRate.value=t.rate;source.connect(t.gain);
const at=Math.max(ctx.currentTime,t.next);source.start(at);t.next=at+source.buffer.duration/t.rate;t.sources.push(source);source.onended=()=>{const i=t.sources.indexOf(source);if(i>=0)t.sources.splice(i,1);};
}else if(op==='static'){
stopSources(t);const{start=0,loopStart=0,loopEnd=0,loops=0}=message.options??{},source=ctx.createBufferSource();source.buffer=bufferOf(t,message.pcm);source.playbackRate.value=t.rate;source.connect(t.gain);
if(loops!==0&&loopEnd>loopStart){source.loop=true;source.loopStart=loopStart/t.sampleRate;source.loopEnd=loopEnd/t.sampleRate;}
source.start(0,start/t.sampleRate);t.sources.push(source);
}else if(op==='control'){
if(message.control==='play'){t.playing=true;if(ctx.state==='suspended')ctx.resume?.();const pending=t.pending.splice(0);for(const pcm of pending)this.handle({type:'audio',op:'queue',id,pcm});}
else if(message.control==='pause'){t.playing=false;ctx.suspend?.();}
else if(message.control==='stop'){t.playing=false;}
else if(message.control==='flush'){stopSources(t);t.pending.length=0;}
}else if(op==='volume')t.gain.gain.value=(message.left+message.right)/2;
else if(op==='rate'){t.rate=message.ratio;for(const source of t.sources)source.playbackRate.value=t.rate;}
else if(op==='close'){stopSources(t);t.gain.disconnect();tracks.delete(id);}
return true;
},
};
}

}, new URL("../web-audio-player.js?v=c69b9d5d6e0e", __base).href],
"raster-cache.js": [(__e, __r, __m) => {
__def(__e, { PNG_PREFIX: () => PNG_PREFIX, isTrustedRasterURL: () => isTrustedRasterURL, hashRaster: () => hashRaster, createRasterSender: () => createRasterSender, createRasterReceiver: () => createRasterReceiver });

const PNG_PREFIX='data:image/png;base64,';
const DATA_PNG=/^data:image\/png;base64,[A-Za-z0-9+/=]+$/,LIMIT_ENTRIES=128,LIMIT_BYTES=24*1024*1024,MAX_RASTER=24*1024*1024;
const trusted=new Set();
const isTrustedRasterURL=url=>typeof url==='string'&&trusted.has(url);
function hashRaster(text){
let h1=0xdeadbeef,h2=0x41c6ce57;
for(let i=0;i<text.length;i++){const ch=text.charCodeAt(i);h1=Math.imul(h1^ch,2654435761);h2=Math.imul(h2^ch,1597334677);}
h1=Math.imul(h1^(h1>>>16),2246822507)^Math.imul(h2^(h2>>>13),3266489909);h2=Math.imul(h2^(h2>>>16),2246822507)^Math.imul(h1^(h1>>>13),3266489909);
return`${(4294967296*(2097151&h2)+(h1>>>0)).toString(36)}-${text.length.toString(36)}`;
}
const RASTER_FREE=new Set([
'composeSemantics','composeSemanticsRef','vmHealth','trace','framework',
'missingVoid','missingReturns','missingClasses','missingLibraries',
'navigation','deviceOptions','counters','texts','screenReady',
'warmup','ime','composeLayout','methodOverrides','methodHooks',
'endpointMocks','netRoutes','blockedCalls','hostMap','ignoredActivities',
]);
const rasterObjects=(root,visit)=>{
const stack=[];if(root&&typeof root==='object'&&!Array.isArray(root)){const keys=Object.keys(root);for(let i=keys.length-1;i>=0;i--)if(!RASTER_FREE.has(keys[i])){const child=root[keys[i]];if(child&&typeof child==='object')stack.push(child);}if(typeof root.dataURL==='string'||typeof root.rasterId==='string'||root.kind==='rgba-raster'||root.kind==='bitmap-raster')visit(root);}else stack.push(root);
while(stack.length){
const value=stack.pop();if(!value||typeof value!=='object'||ArrayBuffer.isView(value)||value instanceof ArrayBuffer)continue;
if(Array.isArray(value)){for(let i=value.length-1;i>=0;i--)stack.push(value[i]);continue;}
if(typeof value.dataURL==='string'||typeof value.rasterId==='string'||value.kind==='rgba-raster'||value.kind==='bitmap-raster')visit(value);
const keys=Object.keys(value);for(let i=keys.length-1;i>=0;i--){const child=value[keys[i]];if(child&&typeof child==='object')stack.push(child);}
}
};
class BoundedLRU{
constructor(onEvict){this.map=new Map();this.bytes=0;this.onEvict=onEvict;}
has(id){return this.map.has(id);}
get(id){return this.map.get(id);}
touch(id,value,size){
if(this.map.has(id)){const entry=this.map.get(id);this.map.delete(id);this.map.set(id,entry);return entry;}
const entry={value,size};this.map.set(id,entry);this.bytes+=size;
while(this.map.size>1&&(this.map.size>LIMIT_ENTRIES||this.bytes>LIMIT_BYTES)){const[oldest,old]=this.map.entries().next().value;this.map.delete(oldest);this.bytes-=old.size;this.onEvict?.(old.value);}
return entry;
}
clear(){for(const entry of this.map.values())this.onEvict?.(entry.value);this.map.clear();this.bytes=0;}
}
function createRasterSender(){
const lru=new BoundedLRU();const stats={sent:0,deduped:0,bytesSent:0,bytesSaved:0,pixelsSent:0,pixelsDeduped:0};let transfers=[],lastSemanticsVersion=0;
return{stats,reset(){lru.clear();transfers=[];lastSemanticsVersion=0;},
holds(id){return lru.has(id);},
takeTransfers(){const list=transfers;transfers=[];return list;},
intern(snapshot){
if(snapshot&&typeof snapshot==='object'&&snapshot.composeSemantics&&typeof snapshot.composeSemantics.version==='number'){
const version=snapshot.composeSemantics.version;
if(version===lastSemanticsVersion){
snapshot.composeSemanticsRef=version;
delete snapshot.composeSemantics;
stats.semanticsDeduped=(stats.semanticsDeduped??0)+1;
}else{
lastSemanticsVersion=version;
}
}
rasterObjects(snapshot,value=>{
if(value.kind==='rgba-raster'){
const id=value.rasterId,bytes=value.pixels?.byteLength??value.rasterSize;
if(typeof id!=='string'||!(bytes>0))throw new Error('RGBA raster without an identifier or pixels.');
value.rasterSize=bytes;
if(lru.has(id)){lru.touch(id);delete value.pixels;stats.pixelsDeduped++;stats.bytesSaved+=bytes;}
else{lru.touch(id,null,bytes);const copy=value.pixels.slice().buffer;value.pixels=copy;transfers.push(copy);stats.pixelsSent++;stats.bytesSent+=bytes;}
return;
}
if(value.kind==='bitmap-raster'){
const id=value.rasterId,bytes=(value.bufferWidth??value.width)*(value.bufferHeight??value.height)*4;
if(typeof id!=='string'||!(bytes>0))throw new Error('GPU raster without an identifier or dimensions.');
value.rasterSize=bytes;
if(lru.has(id)){lru.touch(id);delete value.bitmap;stats.bitmapsDeduped=(stats.bitmapsDeduped??0)+1;stats.bytesSaved+=bytes;}
else if(value.bitmap&&value.bitmap.width>0){lru.touch(id,null,bytes);transfers.push(value.bitmap);stats.bitmapsSent=(stats.bitmapsSent??0)+1;}
else throw new Error('GPU raster already transferred and no longer cached in the page.');
return;
}
if(typeof value.dataURL!=='string')return;
const text=value.dataURL,id=hashRaster(text);value.rasterId=id;value.rasterSize=text.length;
if(lru.has(id)){lru.touch(id);delete value.dataURL;stats.deduped++;stats.bytesSaved+=text.length;}else{lru.touch(id,null,text.length);stats.sent++;stats.bytesSent+=text.length;}
});
return snapshot;
}};
}
const defaultToURL=base64=>{const binary=atob(base64),bytes=new Uint8Array(binary.length);for(let i=0;i<binary.length;i++)bytes[i]=binary.charCodeAt(i);return URL.createObjectURL(new Blob([bytes],{type:'image/png'}));};
const defaultToImage=(buffer,width,height)=>new ImageData(new Uint8ClampedArray(buffer),width,height);
const isBitmap=value=>(typeof ImageBitmap!=='undefined'?value instanceof ImageBitmap:!!value&&typeof value==='object'&&typeof value.close==='function'&&Number.isInteger(value.width)&&Number.isInteger(value.height));
function createRasterReceiver({toURL=defaultToURL,toImage=defaultToImage}={}){
const lru=new BoundedLRU(url=>{if(typeof url==='string'){trusted.delete(url);try{URL.revokeObjectURL?.(url);}catch{}}else if(typeof url?.close==='function'){try{url.close();}catch{}}});const stats={decoded:0,reused:0};let lastSemantics=null;
return{stats,reset(){lru.clear();lastSemantics=null;},resolve(snapshot){
if(snapshot&&typeof snapshot==='object'){
if(snapshot.composeSemanticsRef!==undefined){
const ref=snapshot.composeSemanticsRef;
delete snapshot.composeSemanticsRef;
if(!lastSemantics||lastSemantics.version!==ref)throw new Error('Raster cache out of sync with the VM; reopen the APK.');
snapshot.composeSemantics=lastSemantics;
}else if(snapshot.composeSemantics&&typeof snapshot.composeSemantics.version==='number'){
lastSemantics=snapshot.composeSemantics;
}
}
rasterObjects(snapshot,value=>{
const id=value.rasterId;
if(value.kind==='rgba-raster'){
const{width,height}=value;
if(!(Number.isInteger(width)&&Number.isInteger(height)&&width>0&&height>0&&width<=4096&&height<=4096&&width*height<=4*1024*1024))throw new Error('RGBA raster with invalid dimensions received from the VM.');
if(typeof id!=='string')throw new Error('RGBA raster without an identifier received from the VM.');
if(value.pixels!==undefined){
if(!(value.pixels instanceof ArrayBuffer)||value.pixels.byteLength!==width*height*4)throw new Error('RGBA raster with invalid pixels received from the VM.');
if(!lru.has(id)){lru.touch(id,toImage(value.pixels,width,height),value.pixels.byteLength);stats.decoded++;}else{lru.touch(id);stats.reused++;}
}else if(!lru.has(id))throw new Error('Raster cache out of sync with the VM; reopen the APK.');
else{lru.touch(id);stats.reused++;}
delete value.pixels;value.image=lru.get(id).value;return;
}
if(value.kind==='bitmap-raster'){
const{width,height}=value;
if(!(Number.isInteger(width)&&Number.isInteger(height)&&width>0&&height>0&&width<=4096&&height<=4096&&width*height<=4*1024*1024))throw new Error('GPU raster with invalid dimensions received from the VM.');
if(typeof id!=='string')throw new Error('GPU raster without an identifier received from the VM.');
if(value.bitmap!==undefined){
if(!isBitmap(value.bitmap)||value.bitmap.width!==(value.bufferWidth??width)||value.bitmap.height!==(value.bufferHeight??height))throw new Error('GPU raster with an invalid bitmap received from the VM.');
if(!lru.has(id)){lru.touch(id,value.bitmap,(value.bufferWidth??width)*(value.bufferHeight??height)*4);stats.decoded++;}else{lru.touch(id);stats.reused++;try{value.bitmap.close?.();}catch{}}
}else if(!lru.has(id))throw new Error('Raster cache out of sync with the VM; reopen the APK.');
else{lru.touch(id);stats.reused++;}
delete value.bitmap;value.image=lru.get(id).value;return;
}
if(typeof value.dataURL==='string'){
const text=value.dataURL;
if(text.startsWith('blob:')&&trusted.has(text))return;
if(text.length>MAX_RASTER||!DATA_PNG.test(text))throw new Error('Invalid or oversized PNG raster received from the VM.');
const actual=hashRaster(text);if(id!==undefined&&id!==actual)throw new Error('PNG raster with a mismatching identifier received from the VM.');
let entry=lru.has(actual)?lru.touch(actual):null;
if(!entry){const url=toURL(text.slice(PNG_PREFIX.length));trusted.add(url);entry=lru.touch(actual,url,text.length);stats.decoded++;}else stats.reused++;
value.rasterId=actual;value.dataURL=entry.value;return;
}
if(typeof id!=='string'||!lru.has(id))throw new Error('Raster cache out of sync with the VM; reopen the APK.');
value.dataURL=lru.touch(id).value;stats.reused++;
});
return snapshot;
}};
}

}, new URL("../raster-cache.js?v=c69b9d5d6e0e", __base).href],
"plugin-power.js": [(__e, __r, __m) => {
__def(__e, { POWER_LEVELS: () => POWER_LEVELS, DEFAULT_POWER: () => DEFAULT_POWER, POWER_STORAGE_KEY: () => POWER_STORAGE_KEY, POWER: () => POWER, POWER_NOTES: () => POWER_NOTES, sanitizePower: () => sanitizePower, powerParams: () => powerParams, loadPower: () => loadPower, savePower: () => savePower, planPluginServe: () => planPluginServe, withScanDefaults: () => withScanDefaults, BATCH_QUERIES: () => BATCH_QUERIES, BATCH_MAX: () => BATCH_MAX });

const POWER_LEVELS=Object.freeze(['normal','high','max']);
const DEFAULT_POWER='normal';
const POWER_STORAGE_KEY='apkweb.plugin-power.v1';
const POWER=Object.freeze({
normal:Object.freeze({label:'Normal',msPerSecond:40,inputQuietMs:120,retryMs:16,waitMs:6000,queueMax:64,scanBudgetMs:40,scanLimit:50,batchBudgetMs:25,vmGapMs:25,composeTreeMs:1000,watchMinMs:250,callsPerSecond:200}),
high:Object.freeze({label:'High',msPerSecond:250,inputQuietMs:120,retryMs:8,waitMs:15000,queueMax:128,scanBudgetMs:50,scanLimit:100,batchBudgetMs:30,vmGapMs:5,composeTreeMs:500,watchMinMs:100,callsPerSecond:1000}),
max:Object.freeze({label:'Max',msPerSecond:600,inputQuietMs:60,retryMs:4,waitMs:30000,queueMax:256,scanBudgetMs:60,scanLimit:200,batchBudgetMs:40,vmGapMs:0,composeTreeMs:250,watchMinMs:50,callsPerSecond:5000}),
});
const POWER_NOTES=Object.freeze({
normal:'Default: about 4 % of the VM thread, one query at a time.',
high:'About 25 % of the VM thread for extension reads, short pauses between queries.',
max:'Up to 60 % of the VM thread for extension reads. Input still waits for at most one query.',
});
const sanitizePower=value=>{const text=String(value??'').toLowerCase();return POWER_LEVELS.includes(text)?text:DEFAULT_POWER;};
const powerParams=level=>POWER[sanitizePower(level)];
function loadPower(storage=undefined){
try{const store=storage===undefined?globalThis.localStorage:storage;return sanitizePower(store?.getItem(POWER_STORAGE_KEY));}catch{return DEFAULT_POWER;}
}
function savePower(level,storage=undefined){
try{const store=storage===undefined?globalThis.localStorage:storage;if(!store)return false;store.setItem(POWER_STORAGE_KEY,sanitizePower(level));return true;}catch{return false;}
}
function planPluginServe(state,params){
const{now,queuedAt,busy}=state;let{windowAt,windowMs}=state;
if(now-queuedAt>params.waitMs)return{action:'reject',windowAt,windowMs};
if(now-windowAt>=1000){windowAt=now;windowMs=0;}
const quietLeft=params.inputQuietMs-(now-state.lastInputAt),spent=windowMs>=params.msPerSecond;
if(busy||quietLeft>0||spent)return{action:'defer',delay:busy?params.retryMs:Math.max(params.retryMs,quietLeft,spent?windowAt+1000-now:0),windowAt,windowMs};
return{action:'serve',windowAt,windowMs};
}
function withScanDefaults(query,args,params){
if(query!=='instances'&&query!=='referrers'&&query!=='findCompositionLocal')return args;
const out={...args};
if(out.budgetMs===undefined||out.budgetMs===null)out.budgetMs=query==='findCompositionLocal'?Math.max(150,params.scanBudgetMs):params.scanBudgetMs;
if((out.limit===undefined||out.limit===null)&&query!=='findCompositionLocal')out.limit=params.scanLimit;
return out;
}
const BATCH_QUERIES=Object.freeze(['activity','viewModels','fragments','inspect','field','statics','staticField','classes','compositionLocals','methods','resourceIds']);
const BATCH_MAX=50;

}, new URL("../plugin-power.js?v=c69b9d5d6e0e", __base).href],
"debug-channel.js": [(__e, __r, __m) => {
__def(__e, { DEBUG_CHANNEL_BYTES: () => DEBUG_CHANNEL_BYTES, createDebugChannelBuffer: () => createDebugChannelBuffer, sendDebugCommand: () => sendDebugCommand, SharedDebugChannel: () => SharedDebugChannel });

const DEBUG_CHANNEL_BYTES=1<<20;
const HEADER=8,EMPTY=0,FULL=1;
function createDebugChannelBuffer(bytes=DEBUG_CHANNEL_BYTES){
if(typeof SharedArrayBuffer!=='function'||typeof Atomics?.wait!=='function')return null;
try{return new SharedArrayBuffer(bytes);}catch{return null;}
}
function sendDebugCommand(buffer,command){
const state=new Int32Array(buffer,0,2),bytes=new TextEncoder().encode(JSON.stringify(command));
if(bytes.length>buffer.byteLength-HEADER)throw new Error('Debugger command too large for the channel');
if(Atomics.load(state,0)!==EMPTY)return false;
new Uint8Array(buffer,HEADER,bytes.length).set(bytes);
Atomics.store(state,1,bytes.length);Atomics.store(state,0,FULL);Atomics.notify(state,0);
return true;
}
class SharedDebugChannel{
constructor(buffer,post,{waitMs=1000}={}){this.buffer=buffer;this.state=new Int32Array(buffer,0,2);this.post=post;this.waitMs=waitMs;this.closed=false;}
receive(state){
try{this.post({type:'debug-held',state});}catch{}
for(;;){
if(this.closed)return null;
if(Atomics.load(this.state,0)===FULL){
const length=Atomics.load(this.state,1),copy=new Uint8Array(length);copy.set(new Uint8Array(this.buffer,HEADER,length));
Atomics.store(this.state,0,EMPTY);
try{return JSON.parse(new TextDecoder().decode(copy));}catch{return{id:null,name:'state'};}
}
Atomics.wait(this.state,0,EMPTY,this.waitMs);
}
}
reply(id,outcome){try{this.post({type:'debug-reply',id,...outcome});}catch{}}
close(){this.closed=true;}
}

}, new URL("../debug-channel.js?v=c69b9d5d6e0e", __base).href],
"webview-slot.js": [(__e, __r, __m) => {
__def(__e, { webViewSlotState: () => webViewSlotState, updateWebViewSlot: () => updateWebViewSlot });

const webViewSlotState=(info,hasFrame)=>!info?'':hasFrame?'page':info.loading?'loading':info.url?'page':info.backend?'empty':'no-backend';
function updateWebViewSlot(element,info,{manager=null}={}){
if(!element._webviewSlot){element._webviewSlot=true;element.setAttribute('role','region');element.setAttribute('aria-label','WebView');}
if(info&&manager)manager.attach(info.webviewId,element);
const hasFrame=!!manager?.frames.get(info?.webviewId)?.iframe;
element.dataset.webviewId=info?String(info.webviewId):'';
element.dataset.webviewState=webViewSlotState(info,hasFrame);
element.dataset.webviewUrl=info?.url??'';
element.dataset.webviewDocument=info?.document??'';
return element;
}

}, new URL("../webview-slot.js?v=c69b9d5d6e0e", __base).href],
"webview-frame.js": [(__e, __r, __m) => {
__def(__e, { FRAME_SANDBOX: () => FRAME_SANDBOX, FRAME_ATTRIBUTES: () => FRAME_ATTRIBUTES, RELAY_FRAME_ALLOW: () => RELAY_FRAME_ALLOW, sandboxFor: () => sandboxFor, sandboxIsSafe: () => sandboxIsSafe, staticTitle: () => staticTitle, frameSource: () => frameSource, withBase: () => withBase, createWebViewManager: () => createWebViewManager, webViewIds: () => webViewIds });

const { bridgeMarkup, injectIntoHead } = __r("webview-bridge.js");
const { rewriteDocument, RESOURCE_MAX_BYTES } = __r("webview-resources.js");
const FRAME_SANDBOX=Object.freeze({scripts:'allow-scripts',forms:'allow-forms'});
const FRAME_ATTRIBUTES=Object.freeze({allow:'',referrerpolicy:'no-referrer',loading:'eager','aria-label':'WebView'});
const RELAY_FRAME_ALLOW='local-network-access; loopback-network';
const GRACE_MS=1500;
const FORBIDDEN_TOKENS=['allow-same-origin','allow-top-navigation','allow-top-navigation-by-user-activation','allow-popups','allow-popups-to-escape-sandbox','allow-modals','allow-downloads','allow-pointer-lock','allow-presentation','allow-orientation-lock','allow-storage-access-by-user-activation'];
function sandboxFor({javascript}){return[javascript?FRAME_SANDBOX.scripts:null,FRAME_SANDBOX.forms].filter(Boolean).join(' ');}
const sandboxIsSafe=value=>String(value).split(/\s+/).every(token=>!FORBIDDEN_TOKENS.includes(token));
const escapeAttribute=text=>text.replace(/&/g,'&amp;').replace(/"/g,'&quot;');
const decodeBody=(data,encoding)=>{
if(encoding==='base64'){const bytes=Uint8Array.from(atob(data),c=>c.charCodeAt(0));return new TextDecoder().decode(bytes);}
try{return decodeURIComponent(data);}catch{return data;}
};
function staticTitle(html){
const match=/<title(?:\s[^>]*)?>([\s\S]*?)<\/title\s*>/i.exec(String(html).replace(/<!--[\s\S]*?-->/g,''));if(!match)return'';
return match[1].replace(/&(amp|lt|gt|quot|#39|#x27|nbsp);/g,(_,name)=>({amp:'&',lt:'<',gt:'>',quot:'"','#39':"'",'#x27':"'",nbsp:' '})[name]).replace(/\s+/g,' ').trim();
}
const isPage=type=>/^(text\/|image\/|application\/(xhtml\+xml|xml|json|pdf)|audio\/|video\/)/i.test(type)||type==='';
const isHtml=mime=>/^(text\/html|application\/xhtml\+xml)$/i.test(String(mime).split(';')[0].trim());
function frameSource(request,{labOrigin=''}={}){
const url=request.url??'';
if(request.kind==='url')return{src:url};
if(request.kind==='post'){
let params;try{params=new URLSearchParams(new TextDecoder('utf-8',{fatal:true}).decode(Uint8Array.from(request.body??[])));}catch{params=null;}
if(!params)return{error:{code:-1,description:'net::ERR_INVALID_ARGUMENT (the postUrl body is not application/x-www-form-urlencoded text, which is all a browser can post into a frame)'}};
return{form:{action:url,fields:[...params.entries()]}};
}
const text=request.kind==='data'?decodeBody(request.data,request.encoding):request.data;
if(!isHtml(request.mime)){
if(request.mime&&/^text\//i.test(request.mime))return{srcdoc:`<!doctype html><meta charset="utf-8"><pre style="white-space:pre-wrap;margin:0">${text.replace(/[&<>]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;'})[c])}</pre>`};
const base64=request.encoding==='base64'&&request.kind==='data'?request.data:btoa(unescape(encodeURIComponent(text)));
return{src:`data:${request.mime};base64,${base64}`};
}
let base=null;
if(request.kind==='dataBase'&&request.baseUrl&&request.baseUrl!=='about:blank'){
try{const parsed=new URL(request.baseUrl);if(/^https?:$/.test(parsed.protocol)&&parsed.origin!==labOrigin)base=parsed.href;}catch{}
}
return{srcdoc:withBase(text,base)};
}
function withBase(html,base){
if(!base||/<base[\s>]/i.test(html))return html;
const tag=`<base href="${escapeAttribute(base)}">`;
return/<head[\s>]/i.test(html)?html.replace(/<head([^>]*)>/i,`<head$1>${tag}`):`${tag}${html}`;
}
function createWebViewManager({send,labOrigin=globalThis.location?.origin??'',document:doc=globalThis.document,timers=globalThis,fetch:fetchImpl=globalThis.fetch?.bind(globalThis),win=globalThis,MessageChannel:Channel=globalThis.MessageChannel}={}){
const frames=new Map();
const slots=new Map();
const queued=new Map();
let holder=null;
const offscreen=()=>{
if(holder)return holder;
holder=doc.createElement('div');holder.className='android-webview-offscreen';holder.setAttribute('aria-hidden','true');
holder.style.cssText='position:fixed;left:-10000px;top:0;width:0;height:0;overflow:hidden;visibility:hidden;pointer-events:none';
doc.body?.append(holder);
return holder;
};
const adopt=(element,node)=>{if(typeof element.moveBefore==='function'&&node.isConnected&&element.isConnected){try{element.moveBefore(node,null);return;}catch{}}element.append(node);};
const supportsCredentialless=()=>{try{return'credentialless'in(doc.createElement('iframe'));}catch{return false;}};
const dispose=frame=>{
if(!frame)return;
timers.clearTimeout(frame.timer);frame.timer=null;
timers.clearTimeout(frame.grace);frame.grace=null;
try{frame.port?.close?.();}catch{}
frame.port=null;frame.bridge=null;frame.counts=null;
for(const settle of frame.pendingStatic?.values()??[])settle(null);
frame.pendingStatic?.clear();
frame.iframe?.remove?.();frame.form?.remove?.();frame.iframe=null;frame.form=null;
};
const fail=(frame,code,description)=>{timers.clearTimeout(frame.timer);frame.timer=null;send({type:'webview-event',id:frame.id,loadId:frame.loadId,event:'error',code,description});};
function load(id,message,{detached=false}={}){
const element=slots.get(id)??(detached||frames.get(id)?.element===holder?offscreen():null);
if(!element){(queued.get(id)??queued.set(id,[]).get(id)).push(message);return;}
let frame=frames.get(id);
if(!frame)frames.set(id,frame={id,element,iframe:null,form:null,loadId:0,timer:null});
dispose(frame);frame.element=element;frame.loadId=message.loadId;frame.relay=message.relay===true;
const source=frameSource(message.request,{labOrigin});
if(source.error){fail(frame,source.error.code,source.error.description);return;}
if(!frame.relay&&source.src&&labOrigin&&sameOrigin(source.src,labOrigin)&&fetchImpl){
frame.timer=timers.setTimeout(()=>{if(frame.loadId===message.loadId)fail(frame,-8,'net::ERR_TIMED_OUT (the lab document did not arrive)');},message.timeoutMs??30000);
const url=source.src,loadId=message.loadId;
Promise.resolve().then(()=>fetchImpl(url,{credentials:'omit',cache:'no-store',redirect:'error'})).then(async response=>{
if(frame.loadId!==loadId)return;
const type=(response.headers.get('content-type')??'').split(';')[0].trim(),disposition=response.headers.get('content-disposition')??'';
if(!response.ok)send({type:'webview-event',id,loadId,event:'http-error',status:response.status,reason:str(response.statusText,128),mime:str(type,200)});
else if(/^attachment/i.test(disposition)||!isPage(type)){
timers.clearTimeout(frame.timer);frame.timer=null;
send({type:'webview-event',id,loadId,event:'download',main:true,url,mime:str(type,200),disposition:str(disposition,512),length:Number(response.headers.get('content-length')??-1)|0});return;
}
const html=/html/i.test(type)||!response.ok?await response.text():null;
if(frame.loadId!==loadId)return;
timers.clearTimeout(frame.timer);frame.timer=null;
prepareFrame(frame,id,message,html===null?{src:url}:{srcdoc:withBase(html,url)});
}).catch(()=>{if(frame.loadId===loadId)fail(frame,-7,'net::ERR_FAILED (the lab document could not be fetched)');});
return;
}
prepareFrame(frame,id,message,source);
}
const sameOrigin=(url,origin)=>{try{return new URL(url,origin).origin===origin;}catch{return false;}};
const MAX_STATIC_BYTES=32*1024*1024;
function requestResource(frame,loadId,url,budget){
return new Promise(resolve=>{
frame.pendingStatic??=new Map();frame.staticRid=(frame.staticRid??0)+1;
const rid=-frame.staticRid;
frame.pendingStatic.set(rid,result=>{
if(!result||result.passthrough){resolve(null);return;}
if(result.failed||!result.bytes){resolve({status:502,mime:'text/plain',bytes:null});return;}
budget.bytes+=result.bytes.length;
resolve(budget.bytes>MAX_STATIC_BYTES?{status:502,mime:'text/plain',bytes:null}:{status:result.status,mime:result.mime,bytes:result.bytes});
});
send({type:'webview-event',id:frame.id,loadId,event:'resource',rid,url,method:'GET'});
});
}
async function prepareFrame(frame,id,message,source){
if(!message.resolve||!('srcdoc'in source)){attachFrame(frame,id,message,source);return;}
const loadId=message.loadId,budget={bytes:0};
timers.clearTimeout(frame.timer);
frame.timer=timers.setTimeout(()=>{if(frame.loadId===loadId&&!frame.iframe)fail(frame,-8,'net::ERR_TIMED_OUT (the sub-resources of the document did not arrive)');},message.timeoutMs??30000);
let rewritten=null;
try{rewritten=await rewriteDocument(source.srcdoc,{base:message.resolve.base,resolve:(url)=>requestResource(frame,loadId,url,budget)});}catch{rewritten=null;}
if(frame.loadId!==loadId)return;
timers.clearTimeout(frame.timer);frame.timer=null;
attachFrame(frame,id,message,{srcdoc:rewritten?rewritten.html:source.srcdoc});
}
function attachFrame(frame,id,message,source){
const element=frame.element;
const iframe=doc.createElement('iframe'),sandbox=sandboxFor({javascript:message.javascript});
if(!sandboxIsSafe(sandbox))throw new Error(`Unsafe WebView sandbox: ${sandbox}`);
iframe.setAttribute('sandbox',sandbox);
for(const[name,value]of Object.entries(FRAME_ATTRIBUTES))iframe.setAttribute(name,value);
if(frame.relay)iframe.setAttribute('allow',RELAY_FRAME_ALLOW);
if(supportsCredentialless())iframe.setAttribute('credentialless','');
iframe.className='android-webview-frame';iframe.title='WebView';
iframe.style.cssText='position:absolute;inset:0;width:100%;height:100%;border:0;background:#fff';
let armed=!source.form;
iframe.addEventListener('load',()=>{
const loadId=frame.relay?frame.loadId:message.loadId;
if(frame.iframe!==iframe||frame.loadId!==loadId)return;
if(!armed)return;
if(frame.finished===loadId)return;
frame.finished=loadId;
timers.clearTimeout(frame.timer);frame.timer=null;
const finished=()=>send({type:'webview-event',id,loadId,event:'finished'});
if(frame.staticTitle!==null){send({type:'webview-event',id,loadId,event:'dom',title:str(frame.staticTitle,1024)});finished();return;}
if(!frame.bridge||frame.domSeen){finished();return;}
frame.finishPending=finished;
frame.grace=timers.setTimeout(()=>{if(frame.iframe!==iframe||!frame.finishPending)return;frame.finishPending=null;if(!frame.port)send({type:'webview-event',id,loadId,event:'bridge-failed'});finished();},GRACE_MS);
});
if(message.bridge||(frame.relay&&message.javascript))listen();
frame.iframe=iframe;frame.bridge=null;frame.domSeen=false;frame.finishPending=null;frame.staticTitle=null;frame.counts={};
if('srcdoc'in source){
let document_=source.srcdoc;
if(message.bridge){frame.bridge=message.javascript?{...message.bridge,loadId:message.loadId}:null;document_=injectIntoHead(document_,bridgeMarkup({csp:message.bridge.csp,config:{...message.bridge.config,loadId:message.loadId},javascript:!!message.javascript}));}
if(message.bridge&&!message.javascript)frame.staticTitle=staticTitle(source.srcdoc);
iframe.setAttribute('srcdoc',document_);
}else if('src'in source)iframe.setAttribute('src',source.src);
if(frame.relay&&message.javascript)frame.bridge={relay:true,loadId:message.loadId};
const formTarget=source.form?`apkweb-webview-${id}-${message.loadId}`:null;if(formTarget)iframe.setAttribute('name',formTarget);
element.append(iframe);
if(source.form){
const form=doc.createElement('form');
form.method='POST';form.action=source.form.action;form.target=formTarget;form.enctype='application/x-www-form-urlencoded';form.hidden=true;
for(const[name,value]of source.form.fields){const input=doc.createElement('input');input.type='hidden';input.name=name;input.value=value;form.append(input);}
element.append(form);frame.form=form;form.submit();armed=true;
}
frame.timer=timers.setTimeout(()=>{if(frame.loadId===message.loadId&&frame.iframe===iframe)fail(frame,-8,'net::ERR_TIMED_OUT (no load event from the WebView frame)');},message.timeoutMs??30000);
}
const str=(value,max)=>(typeof value==='string'?value.slice(0,max):'');
const LIMITS={console:1000,js:5000,dialog:100,navigate:200,title:200,popup:20,resource:2000,metrics:20000,cookie:500,storage:20000,download:50,find:2000,ask:200};
const scalar=value=>(value===null?null:typeof value==='string'?value.slice(0,65536):typeof value==='number'||typeof value==='boolean'?value:value&&typeof value==='object'&&value.u===1?{u:1}:{o:1});
const wireArgument=value=>(value&&typeof value==='object'&&Array.isArray(value.a)?{a:value.a.slice(0,4096).map(scalar)}:scalar(value));
const size=value=>(Number.isFinite(value)&&value>=0?Math.min(Math.round(value),0x3fffffff):0);
const count=(frame,kind)=>(frame.counts[kind]=(frame.counts[kind]??0)+1)<=LIMITS[kind];
function forward(frame,data){
if(!data||typeof data!=='object'||frame.port===null)return;
const base={type:'webview-event',id:frame.id,loadId:frame.loadId};
switch(data.t){
case'ready':send({...base,event:'bridge-ready',title:str(data.title,1024)});break;
case'console':if(count(frame,'console')&&['log','info','warn','error','debug'].includes(data.level))send({...base,event:'console',level:data.level,text:str(data.text,4096),source:str(data.source,2048),line:Number.isSafeInteger(data.line)&&data.line>=0?data.line:0});break;
case'title':if(count(frame,'title'))send({...base,event:'title',title:str(data.title,1024)});break;
case'dom':{
if(frame.domSeen)break;frame.domSeen=true;
send({...base,event:'dom',title:str(data.title,1024)});
if(frame.finishPending){const finished=frame.finishPending;frame.finishPending=null;timers.clearTimeout(frame.grace);frame.grace=null;finished();}
break;
}
case'metrics':if(count(frame,'metrics'))send({...base,event:'metrics',x:size(data.x),y:size(data.y),width:size(data.width),height:size(data.height),viewWidth:size(data.viewWidth),viewHeight:size(data.viewHeight)});break;
case'cookie':if(count(frame,'cookie'))send({...base,event:'cookie',value:str(data.value,4096)});break;
case'storage':if(count(frame,'storage')&&['local','session'].includes(data.area)&&['set','remove','clear'].includes(data.op))send({...base,event:'storage',area:data.area,op:data.op,key:str(data.key,4096),value:str(data.value,1048576)});break;
case'download':if(count(frame,'download')&&typeof data.url==='string'&&data.url.length<=8192)send({...base,event:'download',url:data.url,name:str(data.name,512)});break;
case'find':if(count(frame,'find'))send({...base,event:'find',fid:size(data.fid),active:size(data.active),count:size(data.count)});break;
case'geolocation':if(count(frame,'ask')&&Number.isSafeInteger(data.aid))send({...base,event:'geolocation',aid:data.aid});break;
case'permission':if(count(frame,'ask')&&Number.isSafeInteger(data.aid)&&Array.isArray(data.resources))send({...base,event:'permission',aid:data.aid,resources:data.resources.filter(kind=>kind==='video'||kind==='audio').slice(0,2)});break;
case'chooser':if(count(frame,'ask')&&Number.isSafeInteger(data.aid))send({...base,event:'chooser',aid:data.aid,accept:str(data.accept,1024),multiple:data.multiple===true,capture:data.capture===true});break;
case'dialog':if(count(frame,'dialog')&&['alert','confirm','prompt'].includes(data.kind))send({...base,event:'dialog',kind:data.kind,text:str(data.text,4096),value:data.kind==='prompt'?str(data.value,4096):null});break;
case'popup':if(count(frame,'popup'))send({...base,event:'popup',url:str(data.url,8192),gesture:data.gesture===true});break;
case'js':{
if(!count(frame,'js')||typeof data.name!=='string'||typeof data.method!=='string'||!Array.isArray(data.args)||data.args.length>32)break;
const args=data.args.map(wireArgument);
send({...base,event:'js',name:data.name.slice(0,64),method:data.method.slice(0,128),args});
break;
}
case'navigate':if(count(frame,'navigate')&&typeof data.url==='string'&&data.url.length<=8192&&(data.method==='GET'||data.method==='POST'))send({...base,event:'navigate',url:data.url,method:data.method,body:data.method==='POST'?str(data.body,65536):null,gesture:data.gesture===true,title:str(data.title,1024)});break;
case'resource':if(count(frame,'resource')&&Number.isSafeInteger(data.rid)&&data.rid>0&&typeof data.url==='string'&&data.url.length<=8192&&['GET','POST','HEAD'].includes(data.method))send({...base,event:'resource',rid:data.rid,url:data.url,method:data.method});break;
case'eval-result':if(Number.isSafeInteger(data.evalId)&&typeof data.ok==='boolean')send({...base,event:'eval-result',evalId:data.evalId,ok:data.ok,json:data.ok?str(data.json,1048576):null});break;
default:break;
}
}
function onWindowMessage(event){
const data=event.data;
if(!data||data.apkwebBridge!=='hello')return;
for(const frame of frames.values()){
if(!frame.iframe||!frame.bridge||frame.port||event.source!==frame.iframe.contentWindow||data.loadId!==frame.loadId)continue;
const channel=new Channel();
frame.port=channel.port1;channel.port1.onmessage=e=>forward(frame,e.data);
event.source.postMessage({apkwebBridge:'port',loadId:frame.loadId},'*',[channel.port2]);
return;
}
}
let listening=false;
const listen=()=>{if(!listening){listening=true;win.addEventListener?.('message',onWindowMessage);}};
function evaluate(message){
const frame=frames.get(message.id);
if(!frame||!frame.port||frame.loadId!==message.loadId||typeof message.script!=='string'||!Number.isSafeInteger(message.evalId)){
send({type:'webview-event',id:message.id,loadId:message.loadId,event:'eval-result',evalId:message.evalId,ok:false,json:null});return;
}
frame.port.postMessage({t:'eval',evalId:message.evalId,script:message.script});
}
function adoptLoad(message){
const frame=frames.get(message.id);if(!frame||!frame.relay||!Number.isSafeInteger(message.loadId))return;
try{frame.port?.close?.();}catch{}
timers.clearTimeout(frame.grace);frame.grace=null;timers.clearTimeout(frame.timer);
Object.assign(frame,{loadId:message.loadId,port:null,domSeen:false,finishPending:null,counts:{},bridge:frame.bridge?{relay:true,loadId:message.loadId}:null});
frame.timer=timers.setTimeout(()=>{if(frame.loadId===message.loadId&&frame.finished!==message.loadId)fail(frame,-8,'net::ERR_TIMED_OUT (no load event from the WebView frame)');},message.timeoutMs??30000);
}
function resourceResult(message){
const frame=frames.get(message.id);
if(!frame||frame.loadId!==message.loadId||!Number.isSafeInteger(message.rid))return;
const bytes=message.bytes instanceof Uint8Array&&message.bytes.length<=RESOURCE_MAX_BYTES?message.bytes:null;
const result=message.passthrough===true?{passthrough:true}:typeof message.failed==='string'||(message.bytes&&!bytes)?{failed:true}
:{status:Number.isSafeInteger(message.status)?message.status:200,reason:str(message.reason,128),mime:str(message.mime,200)||'application/octet-stream',encoding:message.encoding?str(message.encoding,40):null,bytes};
if(message.rid<0){const settle=frame.pendingStatic?.get(message.rid);if(settle){frame.pendingStatic.delete(message.rid);settle(result);}return;}
if(frame.port){if(result.bytes)result.bytes=result.bytes.slice();frame.port.postMessage({t:'resource-result',rid:message.rid,...result});}
}
return{
frames,
attach(id,element){
slots.set(id,element);
const frame=frames.get(id);
if(frame&&frame.element!==element){frame.element=element;if(frame.iframe)adopt(element,frame.iframe);if(frame.form)element.append(frame.form);}
const pending=queued.get(id);if(pending){queued.delete(id);for(const message of pending)this.handle(message);}
},
handle(message){
if(!message||message.type!=='webview'||!Number.isSafeInteger(message.id))return;
if(message.op==='load')load(message.id,message);
else if(message.op==='eval')evaluate(message);
else if(message.op==='resource-result')resourceResult(message);
else if(message.op==='bridge'){const frame=frames.get(message.id);if(frame?.port&&frame.loadId===message.loadId&&message.payload?.t==='call')frame.port.postMessage(message.payload);}
else if(message.op==='adopt')adoptLoad(message);
else if(message.op==='stop'){const frame=frames.get(message.id);if(frame){dispose(frame);frame.loadId=-1;}queued.delete(message.id);}
else if(message.op==='destroy'){dispose(frames.get(message.id));frames.delete(message.id);queued.delete(message.id);slots.delete(message.id);}
},
sweep(liveIds){
for(const id of[...slots.keys()])if(!liveIds.has(id))slots.delete(id);
for(const[id,pending]of[...queued])if(!liveIds.has(id)){queued.delete(id);for(const message of pending)load(id,message,{detached:true});}
},
reset(){for(const frame of frames.values())dispose(frame);frames.clear();slots.clear();queued.clear();holder?.remove?.();holder=null;},
close(){if(listening){listening=false;win.removeEventListener?.('message',onWindowMessage);}for(const frame of frames.values())dispose(frame);frames.clear();slots.clear();queued.clear();holder?.remove?.();holder=null;},
};
}
function webViewIds(views,out=new Set()){
for(const view of views??[]){if(view?.kind==='webview'&&Number.isSafeInteger(view.webview?.webviewId))out.add(view.webview.webviewId);webViewIds(view?.children,out);}
return out;
}

}, new URL("../webview-frame.js?v=c69b9d5d6e0e", __base).href],
"pointer-claim.js": [(__e, __r, __m) => {
__def(__e, { CONTROL_SELECTOR: () => CONTROL_SELECTOR, SEMANTIC_CONTROL_SELECTOR: () => SEMANTIC_CONTROL_SELECTOR, DRAG_SLOP: () => DRAG_SLOP, claimKind: () => claimKind, gestureHost: () => gestureHost });

const CONTROL_SELECTOR='button,input,[data-kind="check"],[data-clickable="true"]';
const SEMANTIC_CONTROL_SELECTOR='button,textarea,input,[role=button],[role=switch],[role=checkbox]';
const DRAG_SLOP=4;
function claimKind(host,target,{pointerClicks=true}={}){
if(!target?.closest)return'direct';
if(!pointerClicks&&target.closest(SEMANTIC_CONTROL_SELECTOR))return null;
if(!host._pointerOptions?.skipControls)return'direct';
const control=target.closest(CONTROL_SELECTOR);
if(!control||control===host||!host.contains(control))return'direct';
for(let node=control;node&&node!==host;node=node.parentElement)if(node._pointerBound&&!node._pointerOptions?.skipControls)return'direct';
return'deferred';
}
function gestureHost(host,target,options){
let chosen=null;
for(let node=host;node;node=node.parentElement)if(node._pointerBound&&claimKind(node,target,options))chosen=node;
return chosen;
}

}, new URL("../pointer-claim.js?v=c69b9d5d6e0e", __base).href],
"core-memory.js": [(__e, __r, __m) => {
__def(__e, { CORE_MEMORY_MODES: () => CORE_MEMORY_MODES, CORE_MEMORY_DEFAULT: () => CORE_MEMORY_DEFAULT, CORE_MEMORY_LIMITS: () => CORE_MEMORY_LIMITS, CORE_MEMORY_LABELS: () => CORE_MEMORY_LABELS, CORE_FIRST_HEAP_MIB: () => CORE_FIRST_HEAP_MIB, sanitizeCoreMemory: () => sanitizeCoreMemory, checkCoreMemory: () => checkCoreMemory, coreMemorySetting: () => coreMemorySetting, sameCoreMemory: () => sameCoreMemory, coreLayout: () => coreLayout, coreStartMessage: () => coreStartMessage });

const MiB=1024*1024;
const SIZES=Object.freeze({heapMiB:512,metaMiB:512,threads:1000});
const CORE_MEMORY_MODES=Object.freeze(['dynamic','fixed']);
const CORE_MEMORY_DEFAULT=Object.freeze({mode:'dynamic',...SIZES});
const CORE_MEMORY_LIMITS=Object.freeze({heapMiB:Object.freeze([64,1536]),metaMiB:Object.freeze([64,1024]),threads:Object.freeze([16,1000]),totalMiB:2048});
const CORE_MEMORY_LABELS=Object.freeze({heapMiB:'heap',metaMiB:'metaspace',threads:'threads'});
const THREAD_SPAN_MIB=4,GUEST_SPAN_MIB=1,HEAP_ALIGN_MIB=32;
const CORE_FIRST_HEAP_MIB=64;
function sanitizeCoreMemory(input){
const out={mode:'dynamic',...SIZES},source=input&&typeof input==='object'?input:{};
for(const key of Object.keys(SIZES)){
const raw=source[key];if(raw===undefined||raw===null||raw===''||typeof raw==='boolean')continue;
const number=Number(raw);if(!Number.isFinite(number))continue;
const[min,max]=CORE_MEMORY_LIMITS[key];out[key]=Math.min(max,Math.max(min,Math.round(number)));
}
out.mode=CORE_MEMORY_MODES.includes(source.mode)?source.mode:out.heapMiB!==SIZES.heapMiB||out.threads!==SIZES.threads?'fixed':'dynamic';
return out;
}
const heapStartMiB=memory=>Math.ceil((memory.metaMiB+THREAD_SPAN_MIB+memory.threads*GUEST_SPAN_MIB)/HEAP_ALIGN_MIB)*HEAP_ALIGN_MIB;
const arenaStartMiB=memory=>Math.ceil((memory.metaMiB+THREAD_SPAN_MIB)/HEAP_ALIGN_MIB)*HEAP_ALIGN_MIB;
const firstMiB=memory=>{const start=arenaStartMiB(memory);return start+Math.ceil((CORE_MEMORY_LIMITS.totalMiB-start)/20)+CORE_FIRST_HEAP_MIB;};
function checkCoreMemory(input){
const value=sanitizeCoreMemory(input);
if(value.mode==='dynamic')return{value,totalMiB:CORE_MEMORY_LIMITS.totalMiB,firstMiB:firstMiB(value),areaMiB:CORE_MEMORY_LIMITS.totalMiB-arenaStartMiB(value),error:null};
const totalMiB=heapStartMiB(value)+value.heapMiB,over=totalMiB-CORE_MEMORY_LIMITS.totalMiB;
return{value,totalMiB,firstMiB:totalMiB,areaMiB:0,error:over>0?`heap ${value.heapMiB} MiB + metaspace ${value.metaMiB} MiB + ${value.threads} threads add up to ${totalMiB} MiB; the Wasm core has at most ${CORE_MEMORY_LIMITS.totalMiB} MiB: reduce by ${over} MiB`:null};
}
const coreMemorySetting=input=>{const checked=checkCoreMemory(input);return checked.error?{...CORE_MEMORY_DEFAULT}:checked.value;};
const sameCoreMemory=(a,b)=>{const x=sanitizeCoreMemory(a),y=sanitizeCoreMemory(b);return x.mode===y.mode&&x.metaMiB===y.metaMiB&&(x.mode==='dynamic'||(x.heapMiB===y.heapMiB&&x.threads===y.threads));};
function coreLayout(input=CORE_MEMORY_DEFAULT){
const{value,totalMiB,firstMiB:first,error}=checkCoreMemory(input);if(error)throw new Error(`vmcore: ${error}`);
const metaEnd=value.metaMiB*MiB,threads=metaEnd,guests=threads+THREAD_SPAN_MIB*MiB,dynamic=value.mode==='dynamic';
return Object.freeze({META:1*MiB,META_END:metaEnd,THREADS:threads,THREAD_SPAN:THREAD_SPAN_MIB*MiB,GUESTS:dynamic?0:guests,GUEST_SPAN:GUEST_SPAN_MIB*MiB,GUEST_COUNT:dynamic?CORE_MEMORY_LIMITS.threads[1]:value.threads,
HEAP:(dynamic?arenaStartMiB(value):heapStartMiB(value))*MiB,pages:totalMiB*16,firstPages:first*16,dynamic,memory:Object.freeze(value)});
}
function coreStartMessage(error){
const reason=String(error?.message??error).slice(0,400),hint="To open with the JavaScript VM: ?engine=js on the page (in the player, engine: 'js').";
return reason.includes('?engine=js')?reason:`The WebAssembly core did not start: ${reason}. ${hint}`;
}

}, new URL("../core-memory.js?v=c69b9d5d6e0e", __base).href],
"memory-budget.js": [(__e, __r, __m) => {
__def(__e, { BYTES_PER_OBJECT: () => BYTES_PER_OBJECT, MIB: () => MIB, DEFAULT_OBJECTS: () => DEFAULT_OBJECTS, MIN_OBJECTS: () => MIN_OBJECTS, MAX_OBJECTS: () => MAX_OBJECTS, memoryBudget: () => memoryBudget, MEMORY_STEPS_MIB: () => MEMORY_STEPS_MIB, isMemoryStep: () => isMemoryStep, heapLimitFor: () => heapLimitFor });

const BYTES_PER_OBJECT=1600,MIB=1048576,DEFAULT_OBJECTS=262144,MIN_OBJECTS=65536,MAX_OBJECTS=2097152;
function memoryBudget({deviceMemory=null,override=null}={}){
let budgetMiB,source;
if(override!==null&&override!==undefined){budgetMiB=Math.max(1,Math.floor(override));source='configured';}
else if(Number.isFinite(deviceMemory)&&deviceMemory>0){budgetMiB=Math.min(1024,Math.max(96,Math.round(deviceMemory*128)));source=`navigator.deviceMemory=${deviceMemory}`;}
else{budgetMiB=Math.floor(DEFAULT_OBJECTS*BYTES_PER_OBJECT/MIB);source='default';}
const maxHeapObjects=Math.min(MAX_OBJECTS,Math.max(MIN_OBJECTS,Math.floor(budgetMiB*MIB/BYTES_PER_OBJECT)));
return{maxHeapObjects,budgetMiB,source,bytesPerObject:BYTES_PER_OBJECT};
}
const MEMORY_STEPS_MIB=Object.freeze([512,1024,2048,3072,4096]);
const isMemoryStep=value=>value===0||MEMORY_STEPS_MIB.includes(value);
function heapLimitFor(options={},scope=globalThis){
if(Number.isInteger(options.maxHeapObjects))return options.maxHeapObjects;
if(MEMORY_STEPS_MIB.includes(options.memoryMiB))return memoryBudget({override:options.memoryMiB}).maxHeapObjects;
return memoryBudget({deviceMemory:scope.navigator?.deviceMemory??null}).maxHeapObjects;
}

}, new URL("../memory-budget.js?v=c69b9d5d6e0e", __base).href],
"time-limits.js": [(__e, __r, __m) => {
__def(__e, { EVENT_SECONDS_STEPS: () => EVENT_SECONDS_STEPS, DEFAULT_EVENT_WALL_MS: () => DEFAULT_EVENT_WALL_MS, DEFAULT_OPERATION_MS: () => DEFAULT_OPERATION_MS, DEFAULT_MAIN_EVENT_CAP_MS: () => DEFAULT_MAIN_EVENT_CAP_MS, DEFAULT_HARD_CAP_MS: () => DEFAULT_HARD_CAP_MS, timeLimitsFor: () => timeLimitsFor, applyTimeLimits: () => applyTimeLimits });

const EVENT_SECONDS_STEPS=[60,120,300];
const DEFAULT_EVENT_WALL_MS=25000,DEFAULT_OPERATION_MS=20000,DEFAULT_MAIN_EVENT_CAP_MS=120000,DEFAULT_HARD_CAP_MS=180000;
function timeLimitsFor(seconds){
const s=EVENT_SECONDS_STEPS.includes(Number(seconds))?Number(seconds)*1000:0;
if(!s)return{eventWallMs:DEFAULT_EVENT_WALL_MS,operationMs:DEFAULT_OPERATION_MS,mainEventCapMs:DEFAULT_MAIN_EVENT_CAP_MS,hardCapMs:DEFAULT_HARD_CAP_MS,seconds:0};
return{eventWallMs:s,operationMs:s,mainEventCapMs:Math.max(DEFAULT_MAIN_EVENT_CAP_MS,s),hardCapMs:Math.max(DEFAULT_HARD_CAP_MS,s+60000),seconds:s/1000};
}
function applyTimeLimits(runtime,seconds){
const limits=timeLimitsFor(seconds);
runtime.maxEventWallMs=limits.eventWallMs;
const monitor=runtime.monitor;
if(monitor){if(monitor.budgetMs>0||monitor.active)monitor.budgetMs=limits.operationMs;monitor.mainEventCapMs=limits.mainEventCapMs;monitor.hardCapMs=limits.hardCapMs;}
return limits;
}

}, new URL("../time-limits.js?v=c69b9d5d6e0e", __base).href],
"host-map.js": [(__e, __r, __m) => {
__def(__e, { isLoopbackHost: () => isLoopbackHost, ruleKey: () => ruleKey, parseRule: () => parseRule, describeRule: () => describeRule, sanitizeHostMap: () => sanitizeHostMap, mapUrl: () => mapUrl, hostMapServesHost: () => hostMapServesHost, noteRedirect: () => noteRedirect, describeRedirects: () => describeRedirects, hostMapSummaryLines: () => hostMapSummaryLines, hitText: () => hitText });

const MAX_RULES=50;
const HOST=/^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/i;
const IPV6=/^\[[0-9a-f:.]+\]$/i;
const isLoopbackHost=host=>{const name=String(host??'').toLowerCase();return name==='localhost'||name.endsWith('.localhost')||/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(name)||name==='[::1]'||name==='::1';};
function splitHostPort(text){
const match=/^(\[[^\]]+\]|[^:]+)(?::(\d{1,5}))?$/.exec(text);
if(!match)return null;
const port=match[2]===undefined?null:Number(match[2]);
if(port!==null&&(port<1||port>65535))return null;
return{host:match[1].toLowerCase(),port};
}
function splitScheme(text){
let scheme=null,rest=text;
const match=/^([a-z][a-z0-9+.-]*):\/\/(.*)$/i.exec(text);
if(match){scheme=match[1].toLowerCase();rest=match[2];}
rest=rest.replace(/\/\*?$/,'');
return{scheme,rest,path:rest.includes('/')};
}
const ruleKey=rule=>`${String(rule?.from??'').trim().toLowerCase()} -> ${String(rule?.to??'').trim()}`;
function parseRule(rule){
const from=String(rule?.from??'').trim(),to=String(rule?.to??'').trim(),enabled=rule?.enabled!==false;
if(!from&&!to)return{from,to,enabled,empty:true};
const left=splitScheme(from.toLowerCase());
if(left.scheme&&left.scheme!=='http'&&left.scheme!=='https')return{from,to,enabled,error:`Invalid source: the scheme ${left.scheme}:// is not HTTP; use http://, https:// or just the host.`};
if(left.path)return{from,to,enabled,error:'A source with a path is not supported: use just the host (e.g. https://api.example.com, api.example.com:8443 or *.example.com); the request path is kept.'};
const source=splitHostPort(left.rest);
if(!source||!(HOST.test(source.host)||IPV6.test(source.host)))return{from,to,enabled,error:'Invalid source: use a host, *.domain, host:port or https://host.'};
source.scheme=left.scheme;
if(!to)return{from,to,enabled,error:'The target is missing: host, host:port or http://host:port.'};
const right=splitScheme(to);
if(right.scheme&&right.scheme!=='http'&&right.scheme!=='https')return{from,to,enabled,error:`Invalid target: the scheme ${right.scheme}:// is not HTTP; use http:// or https://.`};
if(right.path)return{from,to,enabled,error:'Invalid target: only a host, host:port or http(s)://host:port (no path).'};
const target=splitHostPort(right.rest);
if(!target||target.host.startsWith('*.')||!(HOST.test(target.host)||IPV6.test(target.host)))return{from,to,enabled,error:'Invalid target: use a host, host:port or http(s)://host:port.'};
const scheme=right.scheme??(isLoopbackHost(target.host)?'http':null);
return{from,to,enabled,source,target:{...target,scheme,schemeDefaulted:!right.scheme&&scheme!==null}};
}
function describeRule(parsed){
if(!parsed?.source||!parsed?.target)return'';
const{source,target}=parsed;
const left=`${source.scheme??'http(s)'}://${source.host}${source.port!==null?':'+source.port:''}/*`;
const keepsPort=target.port===null&&(target.scheme===null||(target.schemeDefaulted&&source.scheme!=='https'));
const port=target.port!==null?':'+target.port:keepsPort&&source.port!==null&&(target.scheme===null||source.scheme===target.scheme)?':'+source.port:'';
const right=`${target.scheme??(source.scheme??'http(s)')}://${target.host}${port}/*`;
const notes=[];
if(target.scheme===null&&source.scheme===null)notes.push('same scheme as the app');
if(keepsPort&&(source.port===null||(target.schemeDefaulted&&source.scheme===null)))notes.push(target.schemeDefaulted?'the app port when it is http':'same port as the app');
return`${left} → ${right}${notes.length?` (${notes.join(', ')})`:''}`;
}
function sanitizeHostMap(list){
if(!Array.isArray(list))return[];
return list.slice(0,MAX_RULES).map(rule=>({from:String(rule?.from??'').trim().slice(0,260),to:String(rule?.to??'').trim().slice(0,300),enabled:rule?.enabled!==false}));
}
const matches=(source,host,port,scheme=null)=>{
if(source.scheme&&scheme&&source.scheme!==scheme)return false;
if(source.port!==null&&port!==null&&source.port!==Number(port))return false;
const name=String(host).toLowerCase(),wanted=source.host.replace(/^\[|\]$/g,''),plain=name.replace(/^\[|\]$/g,'');
if(source.host.startsWith('*.')){const suffix=source.host.slice(1);return plain.endsWith(suffix)&&plain.length>suffix.length;}
return plain===wanted;
};
const parsedCache=new WeakMap();
function activeRules(rules){
if(!Array.isArray(rules)||!rules.length)return[];
const signature=rules.map(raw=>`${raw?.enabled!==false}\u0000${raw?.from??''}\u0000${raw?.to??''}`).join('\n'),cached=parsedCache.get(rules);
if(cached?.signature===signature)return cached.list;
const list=rules.filter(raw=>raw?.enabled!==false).map(raw=>({raw,parsed:parseRule(raw)})).filter(({parsed})=>!parsed.error&&!parsed.empty);
parsedCache.set(rules,{signature,list});return list;
}
function mapUrl(url,rules){
const list=activeRules(rules);if(!list.length)return null;
let parsed;try{parsed=new URL(url);}catch{return null;}
const host=parsed.hostname.toLowerCase(),scheme=parsed.protocol.replace(/:$/,''),port=parsed.port?Number(parsed.port):scheme==='https'?443:80;
if(scheme!=='http'&&scheme!=='https')return null;
for(const{raw,parsed:rule}of list){
if(!matches(rule.source,host,port,scheme))continue;
const next=new URL(parsed.href),target=rule.target,changesScheme=target.scheme!==null&&target.scheme!==scheme;
if(target.scheme)next.protocol=target.scheme+':';
next.hostname=target.host;
next.port=target.port!==null?String(target.port):(target.scheme&&!target.schemeDefaulted)||changesScheme?'':parsed.port;
return{url:next.href,rule:`${rule.from} → ${rule.to}`,shape:describeRule(rule),key:ruleKey(raw)};
}
return null;
}
function hostMapServesHost(rules,host,port=null){
for(const{parsed}of activeRules(rules))if(matches(parsed.source,host,port))return true;
return false;
}
function noteRedirect(runtime,table,mapped,request){
let record=table.get(mapped.key);
if(!record){record={key:mapped.key,rule:mapped.rule,shape:mapped.shape,hits:0,responses:0,failures:0,closed:0,lastFailure:null};table.set(mapped.key,record);}
if(++record.hits===1)runtime.record?.(`LOG W APKWebLab: host redirecionado: ${request.method} ${request.url} -> ${mapped.url}`);
return record;
}
function describeRedirects(table){
return[...(table?.values()??[])].map(({key,hits,responses,failures,closed,lastFailure})=>({key,hits,responses,failures,closed,lastFailure}));
}
function hostMapSummaryLines(rules,table){
const active=activeRules(rules);if(!active.length)return null;
const counts=active.map(({raw,parsed})=>({shape:describeRule(parsed),record:table?.get(ruleKey(raw))??null}));
const hits=counts.reduce((sum,{record})=>sum+(record?.hits??0),0);
const lines=[`Hosts REDIRECTED: ${active.length} ${active.length===1?'active rule':'active rules'} (${hits} ${hits===1?'request went':'requests went'} to another target; the app saw the original URL)`];
for(const{shape,record}of counts.slice(0,8))lines.push(`  ${shape}: ${hitText(record)}`);
if(counts.length>8)lines.push(`  … and ${counts.length-8} more`);
return lines;
}
function hitText(record){
const responses=record?.responses??0,failures=record?.failures??0,pending=Math.max(0,(record?.hits??0)-responses-failures-(record?.closed??0));
const parts=[`${responses} ${responses===1?'response':'responses'}`];
if(failures)parts.push(`${failures} ${failures===1?'failure':'failures'}`);
if(pending)parts.push(`${pending} in progress`);
return parts.join(' · ');
}

}, new URL("../host-map.js?v=c69b9d5d6e0e", __base).href],
"device-profile.js": [(__e, __r, __m) => {
__def(__e, { SCREEN_PRESETS: () => SCREEN_PRESETS, SCREEN_DENSITY: () => SCREEN_DENSITY, CUSTOM_SCREEN_LIMITS: () => CUSTOM_SCREEN_LIMITS, DEFAULT_CUSTOM_SCREEN: () => DEFAULT_CUSTOM_SCREEN, checkCustomScreen: () => checkCustomScreen, DEFAULT_DEVICE: () => DEFAULT_DEVICE, GESTURE_NAVIGATION_INSET_DP: () => GESTURE_NAVIGATION_INSET_DP, resolveDevice: () => resolveDevice });

const SCREEN_PRESETS=Object.freeze([
{id:'phone',label:'Phone · 411 × 914 dp',widthDp:411,heightDp:914},
{id:'compact',label:'Compact · 360 × 800 dp',widthDp:360,heightDp:800},
{id:'large',label:'Large · 412 × 892 dp',widthDp:412,heightDp:892},
{id:'small',label:'Small · 320 × 640 dp',widthDp:320,heightDp:640},
{id:'tablet',label:'Tablet · 800 × 1280 dp',widthDp:800,heightDp:1280},
]);
const SCREEN_DENSITY=1;
const CUSTOM_SCREEN_LIMITS=Object.freeze({minPx:120,maxPx:4096});
const DEFAULT_CUSTOM_SCREEN=Object.freeze({width:411,height:914,unit:'dp'});
function checkCustomScreen(input,density=SCREEN_DENSITY){
if(!input||typeof input!=='object')return{error:'Enter the width and height.'};
const unit=input.unit===undefined?'dp':input.unit;
if(unit!=='dp'&&unit!=='px')return{error:'Invalid unit: use dp or px.'};
const read=value=>(typeof value==='number'||(typeof value==='string'&&/^\s*\d+\s*$/.test(value))?Number(value):NaN);
const width=read(input.width),height=read(input.height);
if(!Number.isInteger(width)||!Number.isInteger(height))return{error:'Enter width and height as whole numbers.'};
const{minPx,maxPx}=CUSTOM_SCREEN_LIMITS,toPx=value=>(unit==='px'?value:Math.round(value*density)),toDp=value=>(unit==='dp'?value:Math.round(value/density));
const widthPx=toPx(width),heightPx=toPx(height);
if(widthPx<minPx||widthPx>maxPx||heightPx<minPx||heightPx>maxPx){
const range=unit==='px'||density===1?`${minPx} and ${maxPx} ${unit}`:`${Math.ceil(minPx/density)} and ${Math.floor(maxPx/density)} dp (${minPx} to ${maxPx} px at density ${density})`;
return{error:`Each side must be between ${range}.`};
}
return{value:Object.freeze({width,height,unit}),widthDp:toDp(width),heightDp:toDp(height),widthPx,heightPx};
}
const DEFAULT_DEVICE=Object.freeze({
screen:'phone',customScreen:DEFAULT_CUSTOM_SCREEN,orientation:'portrait',fontScale:1,locale:'en-US',darkTheme:false,hour24:true,timeZone:'',animatorScale:1,
battery:{level:80,charging:false},connectivity:'online',navigation:'gesture',statusBarHeightDp:null,
network:Object.freeze({allowedHosts:Object.freeze([]),proxyUrl:'',hostMap:Object.freeze([]),clientCertHosts:Object.freeze([]),clientCertAuto:false,relayChannel:false}),
});
const GESTURE_NAVIGATION_INSET_DP=24;
function resolveDevice(settings={}){
const device={...DEFAULT_DEVICE,...settings,battery:{...DEFAULT_DEVICE.battery,...(settings.battery||{})}};
const custom=device.screen==='custom'?checkCustomScreen(device.customScreen):null;
const preset=custom?.value?{widthDp:Math.min(custom.widthDp,custom.heightDp),heightDp:Math.max(custom.widthDp,custom.heightDp)}:SCREEN_PRESETS.find(value=>value.id===device.screen)??SCREEN_PRESETS[0],landscape=device.orientation==='landscape';
device.widthDp=landscape?preset.heightDp:preset.widthDp;device.heightDp=landscape?preset.widthDp:preset.heightDp;
if(custom?.value)device.customScreen=custom.value;else{device.customScreen=DEFAULT_CUSTOM_SCREEN;if(device.screen==='custom')device.screen=SCREEN_PRESETS[0].id;}
device.network=Object.freeze({allowedHosts:Object.freeze([...(device.network?.allowedHosts??[])]),proxyUrl:device.network?.proxyUrl??'',hostMap:Object.freeze((device.network?.hostMap??[]).map(rule=>Object.freeze({...rule}))),clientCertHosts:Object.freeze([...(device.network?.clientCertHosts??[])]),clientCertAuto:device.network?.clientCertAuto===true,relayChannel:device.network?.relayChannel===true});
device.fontScale=Math.min(2,Math.max(0.85,Number(device.fontScale)||1));device.animatorScale=Math.min(10,Math.max(0,Number.isFinite(Number(device.animatorScale))?Number(device.animatorScale):1));
return Object.freeze(device);
}

}, new URL("../device-profile.js?v=c69b9d5d6e0e", __base).href],
"runtime-permissions.js": [(__e, __r, __m) => {
__def(__e, { DEVICE_SDK: () => DEVICE_SDK, BACKGROUND_LOCATION: () => BACKGROUND_LOCATION, FINE_LOCATION: () => FINE_LOCATION, COARSE_LOCATION: () => COARSE_LOCATION, SECTIONS: () => SECTIONS, OTHER_SECTION: () => OTHER_SECTION, sectionOf: () => sectionOf, groupOf: () => groupOf, levelOf: () => levelOf, requestOf: () => requestOf, listRuntimePermissions: () => listRuntimePermissions, emptyConfig: () => emptyConfig, sanitizeConfig: () => sanitizeConfig, stateOf: () => stateOf, computeGranted: () => computeGranted, rationale: () => rationale, planRequest: () => planRequest, answerDialog: () => answerDialog, setState: () => setState, settleRequest: () => settleRequest, DEFAULT_LOCATION: () => DEFAULT_LOCATION, sanitizeLocation: () => sanitizeLocation });

const { FRAMEWORK_PERMISSIONS } = __r("permission-data.js");
const { PERMISSION_GROUPS } = __r("permission-groups-data.js");
const DEVICE_SDK=33;
const P='android.permission.';
const BACKGROUND_LOCATION=P+'ACCESS_BACKGROUND_LOCATION',FINE_LOCATION=P+'ACCESS_FINE_LOCATION',COARSE_LOCATION=P+'ACCESS_COARSE_LOCATION';
const FOREGROUND_LOCATION=[FINE_LOCATION,COARSE_LOCATION];
const SECTIONS=Object.freeze({
LOCATION:{id:'location',label:'Location',question:'Allow %s to access this device\'s location?',order:0},
CAMERA:{id:'camera',label:'Camera',question:'Allow %s to take pictures and record video?',order:1},
MICROPHONE:{id:'microphone',label:'Microphone',question:'Allow %s to record audio?',order:2},
CONTACTS:{id:'contacts',label:'Contacts',question:'Allow %s to access your contacts?',order:3},
NOTIFICATIONS:{id:'notifications',label:'Notifications',question:'Allow %s to send you notifications?',order:4},
STORAGE:{id:'files',label:'Files and media',question:'Allow %s to access photos, media, and files on your device?',order:5},
READ_MEDIA_AURAL:{id:'files',label:'Files and media',question:'Allow %s to access music and other audio on your device?',order:5},
READ_MEDIA_VISUAL:{id:'files',label:'Files and media',question:'Allow %s to access photos and videos on your device?',order:5},
PHONE:{id:'phone',label:'Phone',question:'Allow %s to make and manage phone calls?',order:6},
CALL_LOG:{id:'calllog',label:'Call logs',question:'Allow %s to read and write phone call log?',order:7},
SMS:{id:'sms',label:'SMS',question:'Allow %s to send and view SMS messages?',order:8},
CALENDAR:{id:'calendar',label:'Calendar',question:'Allow %s to access your calendar?',order:9},
SENSORS:{id:'sensors',label:'Body sensors',question:'Allow %s to access sensor data about your vital signs?',order:10},
NEARBY_DEVICES:{id:'nearby',label:'Nearby devices',question:'Allow %s to find, connect to, and determine the relative position of nearby devices?',order:11},
ACTIVITY_RECOGNITION:{id:'activity',label:'Physical activity',question:'Allow %s to access your physical activity?',order:12},
});
const OTHER_SECTION=Object.freeze({id:'other',label:'Other',question:'Allow %s to use this permission?',order:99});
const sectionOf=group=>SECTIONS[group]??OTHER_SECTION;
const groupOf=permission=>{const group=PERMISSION_GROUPS[permission];return group&&SECTIONS[group]?group:null;};
const levelOf=permission=>String(FRAMEWORK_PERMISSIONS[permission]??'').split('|')[0];
const targetSdkOf=manifest=>{const value=Number(manifest?.usesSdk?.targetSdkVersion);return Number.isFinite(value)&&value>0?value:1;};
const requestOf=(manifest,permission)=>(manifest?.usesPermissions??[]).find(entry=>entry.name===permission&&(entry.maxSdkVersion===null||entry.maxSdkVersion===undefined||Number(entry.maxSdkVersion)>=DEVICE_SDK));
function listRuntimePermissions(manifest){
const targetSdk=targetSdkOf(manifest),seen=new Set(),out=[];
for(const entry of manifest?.usesPermissions??[]){
const name=entry.name;if(seen.has(name))continue;
const declared=(manifest.declaredPermissions??[]).some(own=>own.name===name);
if(!declared&&levelOf(name)!=='dangerous')continue;
seen.add(name);
const group=groupOf(name),section=sectionOf(group);
let applicable=true,note='';
if(!(entry.maxSdkVersion===null||entry.maxSdkVersion===undefined||Number(entry.maxSdkVersion)>=DEVICE_SDK)){applicable=false;note=`maxSdkVersion ${entry.maxSdkVersion}: does not apply on Android ${DEVICE_SDK}`;}
else if(name===P+'READ_EXTERNAL_STORAGE'&&targetSdk>=33){applicable=false;note='no effect with targetSdk 33 or higher: use READ_MEDIA_*';}
else if(name===P+'WRITE_EXTERNAL_STORAGE'&&targetSdk>=30)note='no extra access with scoped storage (targetSdk 30 or higher)';
else if(name===BACKGROUND_LOCATION)note='can only be granted after foreground location';
else if(targetSdk<23)note='old app (targetSdk below 23): granted at install, without a dialog';
out.push({name,group,section:section.id,label:section.label,applicable,note,order:section.order});
}
return out.sort((a,b)=>a.order-b.order||a.name.localeCompare(b.name));
}
const emptyConfig=()=>({states:{},denials:{},once:[]});
const STATES=['ask','allow','deny'];
function sanitizeConfig(input){
const out=emptyConfig();if(!input||typeof input!=='object')return out;
for(const[name,state]of Object.entries(input.states??{}))if(typeof name==='string'&&name.length<200&&STATES.includes(state)&&Object.keys(out.states).length<500)out.states[name]=state;
for(const[name,count]of Object.entries(input.denials??{}))if(typeof name==='string'&&name.length<200&&Number.isInteger(count)&&count>0&&Object.keys(out.denials).length<500)out.denials[name]=Math.min(count,99);
if(Array.isArray(input.once))out.once=input.once.filter(name=>typeof name==='string'&&name.length<200).slice(0,200);
return out;
}
const stateOf=(config,permission)=>config?.states?.[permission]??'ask';
const fixed=(config,permission)=>(config?.denials?.[permission]??0)>=2;
function grantable(manifest,permission){
const targetSdk=targetSdkOf(manifest);
if(!requestOf(manifest,permission))return false;
if(permission===P+'READ_EXTERNAL_STORAGE'&&targetSdk>=33)return false;
return true;
}
const isRuntime=(manifest,permission)=>levelOf(permission)==='dangerous'&&!(manifest?.declaredPermissions??[]).some(own=>own.name===permission);
function computeGranted(config,manifest){
const targetSdk=targetSdkOf(manifest),granted=new Set();
for(const entry of manifest?.usesPermissions??[]){
const name=entry.name;if(granted.has(name)||!isRuntime(manifest,name)||!grantable(manifest,name))continue;
const state=stateOf(config,name);
if(state==='allow'||config.once?.includes(name)||(state==='ask'&&targetSdk<23&&!fixed(config,name)))granted.add(name);
}
if(granted.has(BACKGROUND_LOCATION)&&!FOREGROUND_LOCATION.some(name=>granted.has(name)))granted.delete(BACKGROUND_LOCATION);
return granted;
}
function rationale(config,manifest,permission){
if(!isRuntime(manifest,permission)||!grantable(manifest,permission))return false;
if(computeGranted(config,manifest).has(permission))return false;
if(stateOf(config,permission)!=='ask')return false;
const denials=config?.denials?.[permission]??0;
return denials===1;
}
function planRequest(config,manifest,names){
const targetSdk=targetSdkOf(manifest),granted=computeGranted(config,manifest),results={},groups=new Map();
const mixedBackground=targetSdk>=30&&names.includes(BACKGROUND_LOCATION)&&names.some(name=>FOREGROUND_LOCATION.includes(name));
for(const name of names){
if(name in results)continue;
if(mixedBackground){results[name]=false;continue;}
if(!requestOf(manifest,name)){results[name]=false;continue;}
if(!isRuntime(manifest,name)){results[name]=holdsInstallTime(manifest,name);continue;}
if(!grantable(manifest,name)){results[name]=false;continue;}
if(granted.has(name)){results[name]=true;continue;}
const state=stateOf(config,name);
if(state==='deny'||fixed(config,name)){results[name]=false;continue;}
if(name===BACKGROUND_LOCATION&&!FOREGROUND_LOCATION.some(other=>granted.has(other))){results[name]=false;continue;}
if(targetSdk<23){results[name]=true;continue;}
results[name]=null;
const group=groupOf(name)??'OTHER';if(!groups.has(group))groups.set(group,[]);groups.get(group).push(name);
}
return{results,dialogs:[...groups].map(([group,permissions])=>({group,section:sectionOf(group==='OTHER'?null:group),permissions}))};
}
function holdsInstallTime(manifest,name){
const own=(manifest?.declaredPermissions??[]).find(entry=>entry.name===name);
return own?true:levelOf(name)==='normal';
}
function answerDialog(config,manifest,dialog,answer){
const next=sanitizeConfig(config),names=dialog.permissions;
if(answer==='allow'){
for(const name of names){next.states[name]='allow';delete next.denials[name];}
for(const entry of manifest?.usesPermissions??[])if(isRuntime(manifest,entry.name)&&groupOf(entry.name)===dialog.group&&entry.name!==BACKGROUND_LOCATION&&grantable(manifest,entry.name)&&stateOf(next,entry.name)==='ask')next.states[entry.name]='allow';
}else if(answer==='once'){
for(const name of names)if(!next.once.includes(name))next.once.push(name);
}else{
for(const name of names)next.denials[name]=Math.min(99,(next.denials[name]??0)+1);
}
return next;
}
function setState(config,permission,state){
const next=sanitizeConfig(config);
if(!STATES.includes(state))return next;
next.states[permission]=state;delete next.denials[permission];next.once=next.once.filter(name=>name!==permission);
return next;
}
function settleRequest(config,manifest,names){
const granted=computeGranted(config,manifest),out={};
for(const name of names)out[name]=isRuntime(manifest,name)?granted.has(name):holdsInstallTime(manifest,name)&&!!requestOf(manifest,name);
return out;
}
const DEFAULT_LOCATION=Object.freeze({enabled:false,latitude:-23.5505,longitude:-46.6333,accuracy:10});
function sanitizeLocation(input){
const out={...DEFAULT_LOCATION};if(!input||typeof input!=='object')return out;
out.enabled=input.enabled===true;
const latitude=Number(input.latitude),longitude=Number(input.longitude),accuracy=Number(input.accuracy);
if(input.latitude!==''&&input.latitude!==null&&latitude>=-90&&latitude<=90)out.latitude=latitude;
if(input.longitude!==''&&input.longitude!==null&&longitude>=-180&&longitude<=180)out.longitude=longitude;
if(input.accuracy!==''&&input.accuracy!==null&&accuracy>=0&&accuracy<=100000)out.accuracy=accuracy;
return out;
}

}, new URL("../runtime-permissions.js?v=c69b9d5d6e0e", __base).href],
"gpu-raster.js": [(__e, __r, __m) => {
__def(__e, { RENDERERS: () => RENDERERS, DEFAULT_RENDERER: () => DEFAULT_RENDERER, DEFAULT_SETTING_RENDERER: () => DEFAULT_SETTING_RENDERER, sanitizeRendererSetting: () => sanitizeRendererSetting, sanitizeRenderer: () => sanitizeRenderer, SHARED_MIN: () => SHARED_MIN, SHARED_MAX: () => SHARED_MAX, SLOW_FRAME_MS: () => SLOW_FRAME_MS, SLOW_FRAMES: () => SLOW_FRAMES, MAX_LOST_RECOVERIES: () => MAX_LOST_RECOVERIES, GpuRasterError: () => GpuRasterError, lostReason: () => lostReason, createWebGLRasterEngine: () => createWebGLRasterEngine, GpuRasterController: () => GpuRasterController, dropBackendRasters: () => dropBackendRasters, bitmapRasterUsable: () => bitmapRasterUsable });

const { trackWebGLContext, releaseWebGLContext, freeWebGLContexts, liveWebGLContexts, lossCause, WORKER_WEBGL_CONTEXTS } = __r("webgl-contexts.js");
const RENDERERS=Object.freeze(['cpu','gpu']);
const DEFAULT_RENDERER='cpu';
const DEFAULT_SETTING_RENDERER='gpu';
const sanitizeRendererSetting=value=>(value==='cpu'||value==='gpu'?value:DEFAULT_SETTING_RENDERER);
const sanitizeRenderer=value=>(value==='gpu'?'gpu':DEFAULT_RENDERER);
const SHARED_MIN=256,SHARED_MAX=512;
const SLOW_FRAME_MS=250,SLOW_FRAMES=3,MAX_LOST_RECOVERIES=2;
class GpuRasterError extends Error{
constructor(reason,cause=null,{lost=false}={}){super(reason);this.name='GpuRasterError';this.reason=reason;this.lost=lost;if(cause)this.cause=cause;}
}
const lostReason=cause=>`WebGL context lost (${cause||'the browser gave no cause: a GPU process reset, a driver error or GPU memory pressure'})`;
function createWebGLRasterEngine(CK,{createCanvas=null,resourceCacheLimitBytes=16*1024*1024}={}){
if(freeWebGLContexts()===0)throw new GpuRasterError(`no WebGL context left: the browser keeps at most ${WORKER_WEBGL_CONTEXTS} per Worker and the lab holds ${liveWebGLContexts().map(c=>c.label).join(', ')}`);
if(!CK||typeof CK.GetWebGLContext!=='function'||typeof CK.MakeWebGLContext!=='function'||typeof CK.MakeOnScreenGLSurface!=='function'||typeof CK.MakeRenderTarget!=='function')throw new GpuRasterError('this CanvasKit version has no WebGL backend');
if(!createCanvas&&typeof OffscreenCanvas==='undefined')throw new GpuRasterError('OffscreenCanvas unavailable in the Worker');
let canvas;
try{canvas=createCanvas?createCanvas(1,1):new OffscreenCanvas(1,1);}catch(error){throw new GpuRasterError('OffscreenCanvas unavailable in the Worker',error);}
if(!canvas||typeof canvas.transferToImageBitmap!=='function')throw new GpuRasterError('OffscreenCanvas without transferToImageBitmap');
let lost=false,lostMessage='',tracked=null,disposed=false;
canvas.addEventListener?.('webglcontextlost',event=>{lost=true;lostMessage=String(event?.statusMessage??'').slice(0,160);});
canvas.addEventListener?.('webglcontextrestored',()=>{if(disposed){try{canvas.getContext?.('webgl2')?.getExtension?.('WEBGL_lose_context')?.loseContext();}catch{}}});
let handle;
try{handle=CK.GetWebGLContext(canvas,{antialias:0,depth:0,stencil:8,alpha:1,premultipliedAlpha:1,preserveDrawingBuffer:0});}catch(error){throw new GpuRasterError('WebGL unavailable in the Worker',error);}
if(!handle||handle<0)throw new GpuRasterError('WebGL unavailable in the Worker (the context was not created)');
let gl=null;try{gl=canvas.getContext?.('webgl2')??null;}catch{gl=null;}if(!gl){try{gl=canvas.getContext?.('webgl')??null;}catch{gl=null;}}
tracked=trackWebGLContext('gpu-raster','the GPU raster (Skia)',gl);
const gr=CK.MakeWebGLContext(handle);if(!gr){releaseWebGLContext(tracked);throw new GpuRasterError('Skia did not create the GPU context (GrDirectContext)');}
try{gr.setResourceCacheLimitBytes?.(resourceCacheLimitBytes);}catch{}
const info={api:gl&&typeof WebGL2RenderingContext!=='undefined'&&gl instanceof WebGL2RenderingContext?'WebGL2':'WebGL',renderer:null};
try{const ext=gl?.getExtension?.('WEBGL_debug_renderer_info');if(ext)info.renderer=String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)??'').slice(0,160)||null;}catch{}
let width=0,height=0,frames=0,screen=null,screenBase=1,screenClean=false;
const lostError=()=>new GpuRasterError(lostReason(lossCause(tracked)??(lostMessage?`the browser said: ${lostMessage}`:null)),null,{lost:true});
const pristine=(drawing,w,h)=>{
const m=drawing.getTotalMatrix(),clip=drawing.getDeviceClipBounds();
return m[0]===1&&m[1]===0&&m[2]===0&&m[3]===0&&m[4]===1&&m[5]===0&&m[6]===0&&m[7]===0&&m[8]===1&&clip[0]===0&&clip[1]===0&&clip[2]===w&&clip[3]===h;
};
const dropScreen=()=>{if(screen!==null){try{screen.delete();}catch{}screen=null;}};
return{
kind:'webgl',info,
isLost(){try{return lost||!!gl?.isContextLost?.();}catch{return true;}},
begin(w,h,offscreen=false){
if(disposed)throw new GpuRasterError('the GPU context was disposed');
if(this.isLost())throw lostError();
if(offscreen==='shared'){
if(w>SHARED_MAX||h>SHARED_MAX)throw new GpuRasterError(`a layer of ${w}×${h} does not fit the shared layer buffer`);
const nw=Math.max(width,w,SHARED_MIN),nh=Math.max(height,h,SHARED_MIN);
if(nw!==width||nh!==height){canvas.width=nw;canvas.height=nh;width=nw;height=nh;dropScreen();}
w=width;h=height;
}else if(offscreen){const target=CK.MakeRenderTarget(gr,w,h);if(!target)throw new GpuRasterError(`Skia did not create the GPU texture (${w}×${h})`);return target;}
if(w!==width||h!==height){canvas.width=w;canvas.height=h;width=w;height=h;dropScreen();}
if(screen!==null){
const drawing=screen.getCanvas();
if(!screenClean){
drawing.restoreToCount(screenBase);
if(!pristine(drawing,w,h))dropScreen();
}
screenClean=false;
}
if(screen===null){
screen=CK.MakeOnScreenGLSurface(gr,w,h,CK.ColorSpace.SRGB);
if(!screen)throw new GpuRasterError(`Skia did not create the GPU surface (${w}×${h})`);
screenBase=screen.getCanvas().getSaveCount();
}
screen.getCanvas().save();
return screen;
},
get bufferWidth(){return width;},get bufferHeight(){return height;},
release(target){
if(target===screen){
try{
const drawing=target.getCanvas();
const count=drawing.getSaveCount();
drawing.restoreToCount(screenBase);
screenClean=count>=screenBase+1;
}catch{screenClean=false;}
return;
}
try{target?.delete();}catch{}
},
finish(target){
target.flush();
let bitmap;
try{bitmap=canvas.transferToImageBitmap();}catch(error){throw new GpuRasterError('the transfer of the GPU frame failed',error);}
if(!bitmap||bitmap.width!==width||bitmap.height!==height){try{bitmap?.close?.();}catch{}throw new GpuRasterError('the transfer of the GPU frame returned an invalid bitmap');}
if(this.isLost()){try{bitmap.close?.();}catch{}throw lostError();}
frames++;return bitmap;
},
memory(){let cache=null;try{cache=typeof gr._getResourceCacheUsageBytes==='function'?gr._getResourceCacheUsageBytes():null;}catch{cache=null;}return{drawingBufferBytes:width*height*4,skiaCacheBytes:Number.isFinite(cache)?cache:null,frames};},
trim(){if(disposed||lost)return;try{gr.setResourceCacheLimitBytes?.(0);gr.setResourceCacheLimitBytes?.(resourceCacheLimitBytes);}catch{}},
prewarm(typeface=null,{layer=false}={}){
if(disposed||lost)return;
let target=null,paint=null,font=null,img=null,path=null,cf=null,mf=null,blurMf=null,shader=null,shader3=null,radial=null,rtEffect=null,rtShader=null,layerPaint=null;
try{
target=this.begin(16,16);
const c=target.getCanvas();
c.clear(CK.TRANSPARENT);
paint=new CK.Paint();
paint.setAntiAlias(true);
paint.setColor(CK.Color(0,0,0,1));
paint.setStyle(CK.PaintStyle.Fill);
c.drawRect4f(0,0,8,8,paint);
const rr=CK.RRectXY(CK.LTRBRect(1,1,14,14),3,3);
const innerRr=CK.RRectXY(CK.LTRBRect(3,3,12,12),2,2);
c.drawRRect(rr,paint);
if(typeof c.drawDRRect==='function')c.drawDRRect(rr,innerRr,paint);
c.drawCircle(8,8,4,paint);
c.save();
c.clipRRect(rr,CK.ClipOp.Intersect,true);
c.drawRect4f(0,0,16,16,paint);
c.restore();
if(typeof CK.PathBuilder==='function'){
const pb=new CK.PathBuilder();
pb.moveTo(1,1);pb.lineTo(14,2);pb.lineTo(7,14);pb.close();
path=pb.detachAndDelete();
c.drawPath(path,paint);
}
if(typeof CK.MaskFilter?.MakeBlur==='function'&&CK.BlurStyle?.Normal!==undefined){
blurMf=CK.MaskFilter.MakeBlur(CK.BlurStyle.Normal,3,true);
if(blurMf){
paint.setMaskFilter(blurMf);
c.drawRRect(rr,paint);
paint.setMaskFilter(null);
}
}
paint.setStyle(CK.PaintStyle.Stroke);
paint.setStrokeWidth(1);
c.drawRRect(rr,paint);
if(typeof c.drawLine==='function')c.drawLine(1,8,15,8,paint);
if(path)c.drawPath(path,paint);
paint.setStyle(CK.PaintStyle.Fill);
if(typeof CK.Shader?.MakeLinearGradient==='function'){
shader=CK.Shader.MakeLinearGradient([0,0],[16,16],[CK.Color4f(0,0,0,1),CK.Color4f(1,1,1,1)],null,CK.TileMode.Clamp);
if(shader){paint.setShader(shader);c.drawRect4f(0,0,16,16,paint);paint.setShader(null);}
shader3=CK.Shader.MakeLinearGradient([0,0],[16,16],[CK.Color4f(0,0,0,1),CK.Color4f(0.5,0.5,0.5,1),CK.Color4f(1,1,1,1)],[0,0.5,1],CK.TileMode.Clamp);
if(shader3){paint.setShader(shader3);c.drawRRect(rr,paint);paint.setShader(null);}
}
if(typeof CK.Shader?.MakeRadialGradient==='function'){
radial=CK.Shader.MakeRadialGradient([8,8],8,[CK.Color4f(0,0,0,1),CK.Color4f(0,0,0,0)],null,CK.TileMode.Clamp);
if(radial){paint.setShader(radial);c.drawCircle(8,8,6,paint);paint.setShader(null);}
}
if(typeof CK.ColorFilter?.MakeBlend==='function'){
cf=CK.ColorFilter.MakeBlend(CK.Color(0,0,0,1),CK.BlendMode.SrcIn);
}
layerPaint=new CK.Paint();
layerPaint.setAlphaf(0.5);
if(cf)layerPaint.setColorFilter(cf);
c.saveLayer(layerPaint);
c.drawRect4f(2,2,10,10,paint);
c.restore();
if(typeof CK.RuntimeEffect?.Make==='function'){
rtEffect=CK.RuntimeEffect.Make('uniform float u; half4 main(float2 p){ return half4(u, 0.0, 0.0, 0.25); }');
if(rtEffect&&typeof rtEffect.makeShader==='function'){
rtShader=rtEffect.makeShader([0.5]);
if(rtShader){paint.setShader(rtShader);c.drawRRect(rr,paint);paint.setShader(null);}
}
}
if(typeface&&!layer){
font=new CK.Font(typeface,12);
c.drawText('H',1,12,paint,font);
paint.setAlphaf(0.6);
c.drawText('a',6,12,paint,font);
paint.setAlphaf(1);
c.save();
c.clipRRect(rr,CK.ClipOp.Intersect,true);
c.drawText('g',2,12,paint,font);
c.restore();
}
img=CK.MakeImage({width:2,height:2,colorType:CK.ColorType.RGBA_8888,alphaType:CK.AlphaType.Opaque,colorSpace:CK.ColorSpace.SRGB},new Uint8Array(16),8);
if(img){
c.drawImage(img,0,0,paint);
c.drawImageOptions(img,0,0,CK.FilterMode.Linear,CK.MipmapMode.None,paint);
c.drawImageRect(img,CK.LTRBRect(0,0,2,2),CK.LTRBRect(0,0,8,8),paint);
c.drawImageRectOptions(img,CK.LTRBRect(0,0,2,2),CK.LTRBRect(0,0,8,8),CK.FilterMode.Linear,CK.MipmapMode.None,paint);
c.save();
c.clipRRect(rr,CK.ClipOp.Intersect,true);
c.drawImageRectOptions(img,CK.LTRBRect(0,0,2,2),CK.LTRBRect(1,1,14,14),CK.FilterMode.Linear,CK.MipmapMode.None,paint);
c.restore();
if(cf){paint.setColorFilter(cf);c.drawImageRectOptions(img,CK.LTRBRect(0,0,2,2),CK.LTRBRect(0,0,8,8),CK.FilterMode.Linear,CK.MipmapMode.None,paint);paint.setColorFilter(null);}
paint.setAlphaf(0.5);
c.drawImageRectOptions(img,CK.LTRBRect(0,0,2,2),CK.LTRBRect(0,0,8,8),CK.FilterMode.Linear,CK.MipmapMode.None,paint);
paint.setAlphaf(1);
if(typeof CK.ColorFilter?.MakeMatrix==='function'){
mf=CK.ColorFilter.MakeMatrix([0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,1,0]);
if(mf){paint.setColorFilter(mf);c.drawImage(img,0,0,paint);paint.setColorFilter(null);}
}
}
target.flush();
}catch{}
finally{
try{img?.delete();}catch{}
try{font?.delete();}catch{}
try{layerPaint?.delete();}catch{}
try{rtShader?.delete();}catch{}
try{rtEffect?.delete();}catch{}
try{radial?.delete();}catch{}
try{shader3?.delete();}catch{}
try{blurMf?.delete();}catch{}
try{mf?.delete();}catch{}
try{cf?.delete();}catch{}
try{shader?.delete();}catch{}
try{path?.delete();}catch{}
try{paint?.delete();}catch{}
if(target)this.release(target);
dropScreen();width=0;height=0;
}
},
dispose(){
if(disposed)return;disposed=true;
dropScreen();
try{if(!lost)gr.releaseResourcesAndAbandonContext?.();}catch{}
try{gr.delete();}catch{}
releaseWebGLContext(tracked);
},
};
}
class GpuRasterController{
constructor({CanvasKit,createEngine=(CK,opts)=>createWebGLRasterEngine(CK,opts),onFallback=null,onRecover=null,slowFrameMs=SLOW_FRAME_MS,slowFrames=SLOW_FRAMES,layerBitmaps=true}={}){
this.CanvasKit=CanvasKit;this.createEngine=createEngine;this.onFallback=onFallback;this.onRecover=onRecover;this.slowFrameMs=slowFrameMs;this.slowFrames=slowFrames;
this.requested='cpu';this.active='cpu';this.reason=null;this.engine=null;this.slowRun=0;this.layers=null;this.layerBitmaps=layerBitmaps;
this.stats={frames:0,ms:0,maxMs:0,fallbacks:0,switches:0,recoveries:0};this.lastLoss=null;
}
get rasterOptions(){return this.active==='gpu'?{transport:'gpu'}:{transport:'rgba'};}
layerOptionsFor(runtime){const pixels=runtime?.layerPixels===true;return this.active==='gpu'?{transport:pixels?(this.layerBitmaps?'gpu-bitmap':'gpu-rgba'):'gpu-png'}:pixels?{transport:'rgba'}:undefined;}
layerEngine(){
if(this.active!=='gpu')return null;
if(this.layers)return this.layers;
if(!this.layerBitmaps)return null;
try{this.layers=this.createEngine(this.CanvasKit,{resourceCacheLimitBytes:8*1024*1024});}catch{this.layerBitmaps=false;this.layers=null;}
return this.layers;
}
get layerOptions(){return this.layerOptionsFor(null);}
apply(runtime){runtime.contentRasterOptions=this.rasterOptions;runtime.layerRasterOptions=this.layerOptionsFor(runtime);}
select(mode,runtime=null){
const wanted=sanitizeRenderer(mode),before=this.active;
this.requested=wanted;this.stats.switches++;
if(wanted==='cpu'){this.dispose();this.active='cpu';this.reason=null;}
else if(this.active!=='gpu'){
this.reason=null;this.slowRun=0;this.stats.recoveries=0;
try{this.engine=this.createEngine(this.CanvasKit,{resourceCacheLimitBytes:16*1024*1024});this.active='gpu';}
catch(error){this.engine=null;this.active='cpu';this.reason=error instanceof GpuRasterError?error.reason:`failed to start the GPU: ${String(error?.message??error).slice(0,160)}`;this.stats.fallbacks++;this.onFallback?.(this.reason);}
}
if(runtime){this.apply(runtime);if(before!==this.active)dropBackendRasters(runtime,before);}
return this.status();
}
fallback(reason,runtime=null){
if(this.active!=='gpu')return;
this.active='cpu';this.reason=String(reason||'unknown error').slice(0,240);this.stats.fallbacks++;this.dispose();
if(runtime){this.apply(runtime);dropBackendRasters(runtime,'gpu');}
this.onFallback?.(this.reason);
}
failed(error,runtime=null){
if(this.active!=='gpu')return false;
const reason=error instanceof GpuRasterError?error.reason:String(error?.message??error);
if(error instanceof GpuRasterError&&error.lost){
this.lastLoss=reason;
if(this.stats.recoveries<MAX_LOST_RECOVERIES){
this.dispose();
try{
this.engine=this.createEngine(this.CanvasKit);this.stats.recoveries++;this.slowRun=0;
this.onRecover?.(`${reason}; a new WebGL context took over (recovery ${this.stats.recoveries} of ${MAX_LOST_RECOVERIES})`);
return true;
}catch(cause){
this.engine=null;
this.fallback(`${reason}; a new WebGL context could not be created: ${cause instanceof GpuRasterError?cause.reason:String(cause?.message??cause).slice(0,160)}`,runtime);return false;
}
}
this.fallback(`${reason}; ${MAX_LOST_RECOVERIES} new contexts were lost already`,runtime);return false;
}
this.fallback(reason,runtime);return false;
}
noteFrame(ms,runtime=null){
this.stats.frames++;this.stats.ms+=ms;if(ms>this.stats.maxMs)this.stats.maxMs=ms;
if(ms>this.slowFrameMs){if(++this.slowRun>=this.slowFrames)this.fallback(`${this.slowFrames} consecutive frames above ${this.slowFrameMs} ms on the GPU`,runtime);}
else this.slowRun=0;
}
trim(){try{this.engine?.trim?.();}catch{}try{this.layers?.trim?.();}catch{}}
dispose(){const engine=this.engine,layers=this.layers;this.engine=null;this.layers=null;try{engine?.dispose();}catch{}try{layers?.dispose();}catch{}}
status(){
const memory=this.engine?.memory?.()??null;
return{requested:this.requested,active:this.active,reason:this.reason,api:this.active==='gpu'?this.engine?.info?.api??null:null,gpuRenderer:this.engine?.info?.renderer??null,
frames:this.stats.frames,gpuMs:Math.round(this.stats.ms),maxMs:Math.round(this.stats.maxMs),fallbacks:this.stats.fallbacks,recoveries:this.stats.recoveries,lastLoss:this.lastLoss,memory};
}
}
function dropBackendRasters(runtime,backend){
const cache=runtime.rasterCache;if(!cache)return 0;
const markers=backend==='gpu'?['"transport":"gpu"','"transport":"gpu-png"','"transport":"gpu-rgba"','"transport":"gpu-bitmap"']:['"transport":"rgba"'];let dropped=0;
for(const[key,entry]of cache){
const prefixEnd=key.indexOf(']');if(prefixEnd<0)continue;const prefix=key.slice(0,prefixEnd);
if(!markers.some(marker=>prefix.includes(marker)))continue;
cache.delete(key);runtime.rasterCacheBytes=(runtime.rasterCacheBytes??0)-entry.size;dropped++;
}
return dropped;
}
const bitmapRasterUsable=(runtime,value)=>value?.kind==='bitmap-raster'&&((value.bitmap?.width??0)>0||!!runtime.displayRasterHeld?.(value.rasterId));

}, new URL("../gpu-raster.js?v=c69b9d5d6e0e", __base).href],
"microg-services.js": [(__e, __r, __m) => {
__def(__e, { MICROG_SERVICES: () => MICROG_SERVICES, MICROG_SERVICE_IDS: () => MICROG_SERVICE_IDS, MICROG_SERVICES_OFF: () => MICROG_SERVICES_OFF, sanitizeMicrogServices: () => sanitizeMicrogServices, microgService: () => microgService, MICROG_NO_TELEMETRY_KEYS: () => MICROG_NO_TELEMETRY_KEYS, MICROG_ROM_DEFAULTS: () => MICROG_ROM_DEFAULTS, microgSettingRefusal: () => microgSettingRefusal, serviceOfKey: () => serviceOfKey });

const MICROG_SERVICES=Object.freeze([
Object.freeze({id:'checkin',label:'Device registration',who:'Google',hosts:Object.freeze(['android.clients.google.com']),
what:'Registers this virtual device with Google (check-in: an HTTPS POST to android.clients.google.com/checkin with the device data microG reports, its "native" profile: the device\'s own Build values). Google answers an Android ID and a security token; push needs them.',
keys:Object.freeze(['checkin_enable_service']),setters:Object.freeze([{owner:'org.microg.gms.checkin.CheckinPreferences',name:'setEnabled'}])}),
Object.freeze({id:'gcm',label:'Cloud messaging',who:'Google',hosts:Object.freeze(['android.clients.google.com','mtalk.google.com:5228','mtalk.google.com:443']),needs:'checkin',
what:'Push (GCM/FCM): microG registers each app that asks for a token (android.clients.google.com/c2dm/register3) and keeps a TLS connection to mtalk.google.com:5228 for incoming messages. In the browser that connection needs the APK Lab Relay as the Proxy (its TCP tunnel). Needs Device registration.',
keys:Object.freeze(['gcm_enable_mcs_service']),setters:Object.freeze([{owner:'org.microg.gms.gcm.GcmPrefs',companion:true,name:'setEnabled'}])}),
Object.freeze({id:'attestation',label:'Device attestation',who:'Google',hosts:Object.freeze(['www.googleapis.com','play-fe.googleapis.com']),
what:'SafetyNet and Play Integrity through DroidGuard, embedded mode only (DroidGuard\'s code comes from Google). Turns on microG\'s SafetyNet and DroidGuard switches, as microG\'s screen does.',
keys:Object.freeze(['safetynet_enabled','droidguard_enabled']),setters:Object.freeze([{owner:'org.microg.gms.safetynet.SafetyNetPreferences',name:'setEnabled'},{owner:'org.microg.gms.droidguard.core.DroidGuardPreferences',name:'setEnabled'}])}),
Object.freeze({id:'licensing',label:'Licensing',who:'Google',hosts:Object.freeze(['play-fe.googleapis.com']),
what:'Play licensing (LVL): microG\'s Play Store asks Google whether the app is licensed to the signed-in Google account. Without an account microG answers nothing and posts a sign-in notification.',
keys:Object.freeze(['vending_licensing']),setters:Object.freeze([{owner:'org.microg.gms.vending.VendingPreferences',name:'setLicensingEnabled'}])}),
Object.freeze({id:'billing',label:'Billing',who:'Google',hosts:Object.freeze(['play-fe.googleapis.com']),
what:'Play billing: microG\'s Play Store answers the Billing Library; purchases need a signed-in Google account (without one microG answers "No Google account found.").',
keys:Object.freeze(['vending_billing']),setters:Object.freeze([{owner:'org.microg.gms.vending.VendingPreferences',name:'setBillingEnabled'}])}),
Object.freeze({id:'location',label:'Online location',who:'BeaconDB and OpenStreetMap',hosts:Object.freeze(['api.beacondb.net','nominatim.openstreetmap.org']),
what:'microG\'s online location source (BeaconDB, from the Wi-Fi access points and cell towers the device sees) and its geocoder (OpenStreetMap Nominatim). Not Google. Contribution of location data stays off.',
keys:Object.freeze(['location_wifi_mls','location_cell_mls','location_geocoder_nominatim']),
setters:Object.freeze([{owner:'org.microg.gms.location.LocationSettings',instance:true,name:'setWifiIchnaea'},{owner:'org.microg.gms.location.LocationSettings',instance:true,name:'setCellIchnaea'},{owner:'org.microg.gms.location.LocationSettings',instance:true,name:'setGeocoderNominatim'}])}),
]);
const MICROG_SERVICE_IDS=Object.freeze(MICROG_SERVICES.map(service=>service.id));
const MICROG_SERVICES_OFF=Object.freeze(Object.fromEntries(MICROG_SERVICE_IDS.map(id=>[id,false])));
function sanitizeMicrogServices(input){
const source=input&&typeof input==='object'?input:{};
return Object.fromEntries(MICROG_SERVICE_IDS.map(id=>[id,source[id]===true]));
}
const microgService=id=>MICROG_SERVICES.find(service=>service.id===id)??null;
const MICROG_NO_TELEMETRY_KEYS=Object.freeze(['location_ichnaea_contribute','vending_device_sync','allow_upload_game_played','exposure_scanner_enabled']);
const MICROG_ROM_DEFAULTS=Object.freeze({device_profile:'native',droidguard_mode:'Embedded',location_ichnaea_contribute:false,vending_device_sync:false,allow_upload_game_played:false,exposure_scanner_enabled:false});
const truthy=value=>value===true||value===1||value==='1'||value==='true';
const blank=value=>value===null||value===undefined||value==='';
function microgSettingRefusal(key,value){
if(MICROG_NO_TELEMETRY_KEYS.includes(key))return truthy(value)?'microG\'s data-donation and telemetry switches stay off on this device (no telemetry of anyone but the app\'s own)':null;
if(key==='device_profile')return blank(value)||value==='native'?null:'microG\'s device profile stays "native" (the device\'s own Build values; no built-in or spoofed profile)';
if(key==='droidguard_mode')return blank(value)||value==='Embedded'?null:'DroidGuard runs embedded only: a remote DroidGuard server would attest another device';
if(key==='droidguard_network_server_url')return blank(value)?null:'DroidGuard runs embedded only: no remote DroidGuard server';
return null;
}
const serviceOfKey=key=>MICROG_SERVICES.find(service=>service.keys.includes(key))??null;

}, new URL("../microg-services.js?v=c69b9d5d6e0e", __base).href],
"relay-detect.js": [(__e, __r, __m) => {
__def(__e, { RELAY_DEFAULT_PORT: () => RELAY_DEFAULT_PORT, RELAY_NAME: () => RELAY_NAME, RELAY_DEFAULT_ORIGINS: () => RELAY_DEFAULT_ORIGINS, RELAY_SCRIPT_PATH: () => RELAY_SCRIPT_PATH, RELAY_AUTO_BASE: () => RELAY_AUTO_BASE, RELAY_AUTO_PROXY: () => RELAY_AUTO_PROXY, relayScriptUrl: () => relayScriptUrl, relayPortFromProxy: () => relayPortFromProxy, relayStartCommand: () => relayStartCommand, localNetworkAccess: () => localNetworkAccess, probeRelay: () => probeRelay, createRelayDetector: () => createRelayDetector, effectiveProxy: () => effectiveProxy, describeProxyForTrace: () => describeProxyForTrace });

const RELAY_DEFAULT_PORT=8787;
const RELAY_NAME='apk-lab-relay';
const RELAY_DEFAULT_ORIGINS=['https://madmax-dev-br.github.io','http://127.0.0.1:8765','http://localhost:8765'];
const RELAY_SCRIPT_PATH='tools/apk-lab-relay.cjs';
const RELAY_AUTO_BASE=`http://127.0.0.1:${RELAY_DEFAULT_PORT}`;
const RELAY_AUTO_PROXY=`${RELAY_AUTO_BASE}/?url={url}`;
const LOOPBACK=new Set(['127.0.0.1','localhost','[::1]','::1']);
function relayScriptUrl(href=globalThis.document?.baseURI||globalThis.location?.href){
try{
const resolved=new URL(RELAY_SCRIPT_PATH,String(href??''));
if(resolved.protocol==='http:'||resolved.protocol==='https:')return resolved.href;
}catch{}
return RELAY_SCRIPT_PATH;
}
function relayPortFromProxy(proxyUrl){
const typed=String(proxyUrl??'').trim();
if(!typed)return RELAY_DEFAULT_PORT;
try{
const parsed=new URL(typed.replace('{url}','x'));
if(parsed.protocol==='http:'&&LOOPBACK.has(parsed.hostname)&&parsed.port){
const port=Number(parsed.port);
if(Number.isInteger(port)&&port>=1&&port<=65535)return port;
}
}catch{}
return RELAY_DEFAULT_PORT;
}
function relayStartCommand({scriptUrl=RELAY_SCRIPT_PATH,origin=null,port=RELAY_DEFAULT_PORT,adb=false}={}){
const args=[];
const portNum=Number(port);
let effectiveOrigin=origin&&origin!=='null'?origin:null;
if(!effectiveOrigin){
try{
const parsed=new URL(String(scriptUrl??''));
if(parsed.protocol==='http:'||parsed.protocol==='https:')effectiveOrigin=parsed.origin;
}catch{}
}
if(Number.isInteger(portNum)&&portNum>=1&&portNum<=65535&&portNum!==RELAY_DEFAULT_PORT)args.push('--port',String(portNum));
if(effectiveOrigin&&/^https?:\/\//.test(effectiveOrigin)&&!RELAY_DEFAULT_ORIGINS.includes(effectiveOrigin))args.push('--origin',effectiveOrigin);
if(adb)args.push('--platform','android');
return args.length?`curl -fsSL ${scriptUrl} | node - ${args.join(' ')}`:`curl -fsSL ${scriptUrl} | node`;
}
async function localNetworkAccess({permissions=globalThis.navigator?.permissions,location=globalThis.location}={}){
try{if(LOOPBACK.has(String(location?.hostname??'')))return'granted';}catch{}
if(typeof permissions?.query!=='function')return'unsupported';
for(const name of['loopback-network','local-network-access']){
try{const status=await permissions.query({name});if(['granted','prompt','denied'].includes(status?.state))return status.state;}catch{}
}
return'unsupported';
}
async function probeRelay({fetchImpl=(...args)=>globalThis.fetch(...args),base=RELAY_AUTO_BASE,timeoutMs=1500,setTimer=(fn,ms)=>setTimeout(fn,ms),clearTimer=id=>clearTimeout(id)}={}){
const controller=typeof AbortController==='function'?new AbortController():null;let timedOut=false;
const timer=setTimer(()=>{timedOut=true;controller?.abort();},timeoutMs);
try{
const response=await fetchImpl(`${base}/hello`,{cache:'no-store',credentials:'omit',...(controller?{signal:controller.signal}:{})});
if(!response?.ok)return{found:false,reason:`another server answers on ${hostOf(base)} (HTTP ${response?.status??'?'})`};
let body=null;try{body=await response.json();}catch{body=null;}
if(body?.relay!==RELAY_NAME)return{found:false,reason:`another server answers on ${hostOf(base)}`};
return{found:true,version:typeof body.version==='string'?body.version.slice(0,32):'',features:Array.isArray(body.features)?body.features.map(String).slice(0,16):[]};
}catch{return{found:false,reason:timedOut?`no answer from ${hostOf(base)} in ${timeoutMs} ms`:`nothing answers on ${hostOf(base)}`};}
finally{clearTimer(timer);}
}
const hostOf=base=>{try{return new URL(base).host;}catch{return String(base);}};
function createRelayDetector({probe=options=>probeRelay(options),access=()=>localNetworkAccess(),now=()=>Date.now(),onChange=()=>{},maxAgeMs=3000}={}){
let state={status:'unknown',version:null,reason:null,checkedAt:null,found:false},inFlight=null;
const set=next=>{const before=`${state.status}|${state.version}|${state.reason}`;state={...state,...next};if(`${state.status}|${state.version}|${state.reason}`!==before){try{onChange(state);}catch{}}};
async function run(gesture){
const permission=await access().catch(()=>'unsupported');
if(permission==='denied'){set({status:'blocked',found:false,version:null,reason:'the browser blocks this page from reaching this computer',checkedAt:now()});return state;}
if(permission==='prompt'&&!gesture){if(!state.found)set({status:'needs-permission',reason:null,checkedAt:null});return state;}
if(!state.found)set({status:'checking'});
const result=await probe({});
set(result.found?{status:'found',found:true,version:result.version||null,features:result.features,reason:null,checkedAt:now()}:{status:'absent',found:false,version:null,reason:result.reason??null,checkedAt:now()});
return state;
}
return{
get state(){return state;},
check({gesture=false,maxAgeMs:age=maxAgeMs}={}){
if(state.checkedAt!==null&&now()-state.checkedAt<age&&(state.status==='found'||state.status==='absent'))return Promise.resolve(state);
if(!inFlight)inFlight=run(gesture).finally(()=>{inFlight=null;});
return inFlight;
},
};
}
function effectiveProxy(customUrl,detection){
const typed=String(customUrl??'').trim();
if(typed){let host=null;try{host=new URL(typed.replace('{url}','x')).host;}catch{host=null;}return{url:typed,source:'custom',host};}
if(detection?.found)return{url:RELAY_AUTO_PROXY,source:'auto',host:hostOf(RELAY_AUTO_BASE),version:detection.version??null};
return{url:'',source:'none',host:null};
}
function describeProxyForTrace(proxy){
if(proxy?.source==='custom')return`Network proxy: custom proxy ${proxy.host??proxy.url} (Controls › Network › Proxy)`;
if(proxy?.source==='auto')return`Network proxy: APK Lab Relay at ${proxy.host}${proxy.version?` ${proxy.version}`:''} (found automatically)`;
return'Network proxy: none (no relay running on 127.0.0.1:8787, Proxy field empty): the browser fetches each URL directly, CORS applies';
}

}, new URL("../relay-detect.js?v=c69b9d5d6e0e", __base).href],
"tcp-tunnel.js": [(__e, __r, __m) => {
__def(__e, { tunnelEndpoint: () => tunnelEndpoint, openTunnelSession: () => openTunnelSession });

function tunnelEndpoint(policy){
if(policy?.tunnelUrl)return String(policy.tunnelUrl);
const proxy=String(policy?.proxyUrl??'');if(!proxy.includes('{url}'))return null;
let parsed;try{parsed=new URL(proxy.replace('{url}','x'));}catch{return null;}
const scheme=parsed.protocol==='https:'?'wss:':'ws:';
if(parsed.pathname==='/'&&['127.0.0.1','localhost','[::1]'].includes(parsed.hostname))return`${scheme}//${parsed.host}/tcp`;
const match=/^\/([A-Za-z0-9_-]{8,128})\/?$/.exec(parsed.pathname);if(!match)return null;
return`${scheme}//${parsed.host}/${match[1]}/tcp`;
}
function openTunnelSession({endpoint,host,port,tls=false,alpn=[],create=url=>new globalThis.WebSocket(url),signal=()=>{},ready=null,clientIdentityKey=null,reregister=null}){
const session={connected:false,alpn:null,error:null,closed:false,queue:[],queued:0,pending:[],bytesIn:0,bytesOut:0,identityRenewed:false};
const query=new URLSearchParams({host,port:String(port),tls:tls?'1':'0',...(alpn.length?{alpn:alpn.join(',')}:{}),...(tls&&clientIdentityKey?{'client-identity-key':clientIdentityKey}:{})});
let socket=null,wanted=true;
const failed=text=>{if(!session.error){session.error={type:'Ljava/net/ConnectException;',message:`failed to connect to ${host}/${port}${text}`};signal();}};
const connect=()=>{
if(!wanted){session.closed=true;signal();return;}
let current;
try{current=socket=create(`${endpoint}?${query}`);}
catch(error){failed(` through the relay: ${error?.message??error}`);return;}
current.binaryType='arraybuffer';
current.onmessage=event=>{
if(current!==socket)return;
if(typeof event.data==='string'){
let message=null;try{message=JSON.parse(event.data);}catch{}
if(message?.connected){session.connected=true;session.alpn=message.alpn??null;for(const bytes of session.pending.splice(0))current.send(bytes);}
else if(message?.error?.code==='APKWEB_RELAY_NO_CLIENT_IDENTITY'&&reregister&&!session.identityRenewed){
session.identityRenewed=true;socket=null;try{current.close(1000);}catch{}
Promise.resolve().then(reregister).then(connect,error=>failed(`: the client certificate could not be handed to the relay again (${error?.message??error})`));
return;
}
else if(message?.error)session.error={type:message.error.code==='ETIMEDOUT'?'Ljava/net/SocketTimeoutException;':'Ljava/net/ConnectException;',message:`failed to connect to ${host}/${port}: ${message.error.code??''} ${message.error.message??''}`.trim(),code:message.error.code??null};
signal();return;
}
const bytes=new Uint8Array(event.data);session.queue.push(bytes);session.queued+=bytes.length;session.bytesIn+=bytes.length;signal();
};
current.onerror=()=>{if(current===socket&&!session.connected)failed(': the relay\'s tunnel did not answer (is APK Lab Relay running?)');};
current.onclose=()=>{if(current!==socket)return;if(!session.connected&&!session.error)session.error={type:'Ljava/net/ConnectException;',message:`failed to connect to ${host}/${port}: the relay closed the tunnel`};session.closed=true;signal();};
};
session.send=bytes=>{session.bytesOut+=bytes.length;if(session.connected)socket.send(bytes);else session.pending.push(bytes.slice());};
session.close=()=>{wanted=false;try{socket?.close(1000);}catch{}};
session.dispose=()=>{wanted=false;session.closed=true;try{if(socket&&socket.readyState<2)socket.close(1000);}catch{}};
if(ready)Promise.resolve(ready).then(connect,connect);
else connect();
return session;
}

}, new URL("../tcp-tunnel.js?v=c69b9d5d6e0e", __base).href],
"device-identity.js": [(__e, __r, __m) => {
__def(__e, { BUILD_FIELD_PROPERTIES: () => BUILD_FIELD_PROPERTIES, FINGERPRINT_PARTS: () => FINGERPRINT_PARTS, LAB_PLATFORM_CERTIFICATE_SHA256: () => LAB_PLATFORM_CERTIFICATE_SHA256, IDENTITY_PROPERTIES: () => IDENTITY_PROPERTIES, ABI_PROPERTY_NAMES: () => ABI_PROPERTY_NAMES, DEVICE_CPU_COUNT: () => DEVICE_CPU_COUNT, DEVICE_CPUS: () => DEVICE_CPUS, deviceCpuCount: () => deviceCpuCount, deviceCpus: () => deviceCpus, deviceCurrentCpu: () => deviceCurrentCpu, cpuListText: () => cpuListText, CPU_MASK_BYTES: () => CPU_MASK_BYTES, cpuMaskBytes: () => cpuMaskBytes, ARM64_HWCAP: () => ARM64_HWCAP, ARM64_CNTFRQ_HZ: () => ARM64_CNTFRQ_HZ, abiConfiguration: () => abiConfiguration, identityProperties: () => identityProperties, deviceProperty: () => deviceProperty, devicePropertyNames: () => devicePropertyNames, constructFingerprint: () => constructFingerprint, constructDescription: () => constructDescription, CUSTOM_IDENTITY_FIELDS: () => CUSTOM_IDENTITY_FIELDS, PROPERTY_VALUE_MAX_BYTES: () => PROPERTY_VALUE_MAX_BYTES, customIdentityFieldError: () => customIdentityFieldError, checkCustomIdentity: () => checkCustomIdentity, customIdentityProperties: () => customIdentityProperties, customIdentityFor: () => customIdentityFor, customIdentityFieldsText: () => customIdentityFieldsText, identitySummary: () => identitySummary, identityText: () => identityText, identityTraceLine: () => identityTraceLine, identityProblems: () => identityProblems });

const { DEVICE_IDENTITY_TAG, DEVICE_IDENTITY_PROPERTIES, DEVICE_IDENTITY_ABI_PROPERTIES, FINGERPRINT_PARTS, BUILD_FIELD_PROPERTIES, VARIANT_RULES, RELEASE_TAG_CHANGES, LAB_PLATFORM_CERTIFICATE_SHA256 } = __r("device-identity-data.js");

const IDENTITY_PROPERTIES=new Map(DEVICE_IDENTITY_PROPERTIES);
const ABI={default:new Map(DEVICE_IDENTITY_ABI_PROPERTIES.default),arm64:new Map(DEVICE_IDENTITY_ABI_PROPERTIES.arm64)};
const ABI_PROPERTY_NAMES=Object.freeze([...new Set([...ABI.default.keys(),...ABI.arm64.keys()])]);
const DEVICE_CPU_COUNT=1;
const DEVICE_CPUS=Object.freeze(Array.from({length:DEVICE_CPU_COUNT},(_,id)=>id));
function deviceCpuCount(runtime=null){return runtime?.wasm?.realThreads?.cpuCount??DEVICE_CPU_COUNT;}
function deviceCpus(runtime=null){const n=deviceCpuCount(runtime);return n===DEVICE_CPU_COUNT?DEVICE_CPUS:Array.from({length:n},(_,id)=>id);}
const deviceCurrentCpu=()=>DEVICE_CPUS[0];
function cpuListText(cpus=DEVICE_CPUS){
const ranges=[];let start=null,prev=null;
for(const id of[...cpus].sort((a,b)=>a-b)){
if(prev!==null&&id===prev+1){prev=id;continue;}
if(start!==null)ranges.push(start===prev?`${start}`:`${start}-${prev}`);
start=prev=id;
}
if(start!==null)ranges.push(start===prev?`${start}`:`${start}-${prev}`);
return ranges.join(',');
}
const CPU_MASK_BYTES=Math.ceil(DEVICE_CPU_COUNT/64)*8;
function cpuMaskBytes(size=CPU_MASK_BYTES,cpus=DEVICE_CPUS){
const out=new Uint8Array(size);for(const id of cpus)if(id>>3<size)out[id>>3]|=1<<(id&7);return out;
}
const ARM64_HWCAP=0x103;
const ARM64_CNTFRQ_HZ=19200000;
const abiConfiguration=source=>(source?.arm64?'arm64':'default');
function identityProperties(source=null){return new Map([...IDENTITY_PROPERTIES,...ABI[abiConfiguration(source)],...(source?.customIdentity?.properties??[])]);}
function deviceProperty(runtime,name,table=runtime?.nativeBindings?.systemProperties){
const custom=runtime?.customIdentity?.properties;if(custom?.has(name))return custom.get(name);
if(table?.has(name))return String(table.get(name));
const abi=ABI[abiConfiguration(runtime)];
if(abi.has(name))return abi.get(name);
return table?null:IDENTITY_PROPERTIES.get(name)??null;
}
function devicePropertyNames(runtime,table=runtime?.nativeBindings?.systemProperties){return[...new Set([...(table?.keys()??IDENTITY_PROPERTIES.keys()),...ABI[abiConfiguration(runtime)].keys()])];}
const constructFingerprint=get=>FINGERPRINT_PARTS.map(([kind,value])=>kind==='property'?(get(value)||'unknown'):value).join('');
const constructDescription=get=>`${get('ro.product.name')}-${get('ro.build.type')} ${get('ro.build.version.release')} ${get('ro.build.id')} ${get('ro.build.version.incremental')} ${get('ro.build.tags')}`;
const CUSTOM_IDENTITY_FIELDS=Object.freeze([
{key:'manufacturer',property:'ro.product.manufacturer',build:'MANUFACTURER',label:'Manufacturer',rule:'text'},
{key:'brand',property:'ro.product.brand',build:'BRAND',label:'Brand',rule:'name'},
{key:'model',property:'ro.product.model',build:'MODEL',label:'Model',rule:'text'},
{key:'device',property:'ro.product.device',build:'DEVICE',label:'Device',rule:'name'},
{key:'name',property:'ro.product.name',build:'PRODUCT',label:'Product name',rule:'name'},
{key:'board',property:'ro.product.board',build:'BOARD',label:'Board',rule:'name',optional:true},
{key:'hardware',property:'ro.hardware',build:'HARDWARE',label:'Hardware',rule:'name',optional:true},
].map(Object.freeze));
const PROPERTY_VALUE_MAX_BYTES=91;
const NAME_RULE=/^[a-zA-Z0-9_-]+$/,CONTROL=/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const utf8Length=text=>new TextEncoder().encode(text).length;
function customIdentityFieldError(field,value){
if(!value)return null;
if(CONTROL.test(value))return'no control characters or line breaks (a build.prop value is one line)';
if(utf8Length(value)>PROPERTY_VALUE_MAX_BYTES)return`at most ${PROPERTY_VALUE_MAX_BYTES} bytes (${utf8Length(value)} typed): PROP_VALUE_MAX is 92 with the final NUL`;
if(field.rule==='name'&&!NAME_RULE.test(value))return`only letters A–Z and a–z, digits, "_" and "-" (Build.${field.build}, CDD 3.2.2: ^[a-zA-Z0-9_-]+$)`;
return null;
}
function checkCustomIdentity(input=null){
const on=input?.on===true,fields={},errors={},problems=[];
for(const field of CUSTOM_IDENTITY_FIELDS){
const raw=input?.[field.key];fields[field.key]=typeof raw==='string'?raw.slice(0,256).trim():'';
const error=customIdentityFieldError(field,fields[field.key]);if(error)errors[field.key]=error;
}
const typed=Object.fromEntries(CUSTOM_IDENTITY_FIELDS.filter(field=>fields[field.key]).map(field=>[field.key,fields[field.key]]));
if(!Object.keys(errors).length&&Object.keys(typed).length){
const fingerprint=customIdentityProperties(typed).get('ro.build.fingerprint'),bytes=utf8Length(fingerprint);
if(bytes>PROPERTY_VALUE_MAX_BYTES)problems.push(`the fingerprint these names make (${fingerprint}) is ${bytes} bytes, more than the ${PROPERTY_VALUE_MAX_BYTES} native code reads: shorten Brand, Product name or Device`);
}
const value=on&&Object.keys(typed).length&&!Object.keys(errors).length&&!problems.length?typed:null;
return{on,fields,errors,problems,value};
}
function customIdentityProperties(fields,get=name=>IDENTITY_PROPERTIES.get(name)??null){
const out=new Map(),has=name=>get(name)!==null&&get(name)!==undefined;
for(const field of CUSTOM_IDENTITY_FIELDS){
const value=fields?.[field.key];if(!value)continue;
out.set(field.property,value);
const system=field.property.replace(/^ro\.product\./,'ro.product.system.');if(system!==field.property&&has(system))out.set(system,value);
}
if(fields?.device)out.set('ro.build.product',fields.device);
if(fields?.name)out.set('ro.build.flavor',`${fields.name}-${get('ro.build.type')}`);
if(fields?.hardware)out.set('ro.boot.hardware',fields.hardware);
const merged=name=>(out.has(name)?out.get(name):get(name));
const fingerprint=constructFingerprint(merged);out.set('ro.build.fingerprint',fingerprint);if(has('ro.system.build.fingerprint'))out.set('ro.system.build.fingerprint',fingerprint);
out.set('ro.build.description',constructDescription(merged));
return out;
}
function customIdentityFor(fields,get){
const typed=Object.fromEntries(CUSTOM_IDENTITY_FIELDS.filter(field=>typeof fields?.[field.key]==='string'&&fields[field.key]).map(field=>[field.key,fields[field.key]]));
if(!Object.keys(typed).length)return null;
return Object.freeze({fields:Object.freeze(typed),properties:customIdentityProperties(typed,get)});
}
const customIdentityFieldsText=fields=>CUSTOM_IDENTITY_FIELDS.filter(field=>fields?.[field.key]).map(field=>`${field.key==='name'?'product':field.key} ${fields[field.key]}`).join(', ');
function identitySummary(source=null){
const p=identityProperties(source),get=name=>(source?.nativeBindings?deviceProperty(source,name):p.get(name))??'';
return{tag:DEVICE_IDENTITY_TAG,release:get('ro.build.version.release'),sdk:Number(get('ro.build.version.sdk')),type:get('ro.build.type'),tags:get('ro.build.tags'),fingerprint:get('ro.build.fingerprint'),
buildId:get('ro.build.id'),incremental:get('ro.build.version.incremental'),securityPatch:get('ro.build.version.security_patch'),debuggable:get('ro.debuggable'),secure:get('ro.secure'),
abis:get('ro.product.cpu.abilist'),model:get('ro.product.model'),manufacturer:get('ro.product.manufacturer'),brand:get('ro.product.brand'),device:get('ro.product.device'),product:get('ro.product.name'),
board:get('ro.product.board'),hardware:get('ro.hardware'),custom:source?.customIdentity?.fields??null,platformCertificateSha256:LAB_PLATFORM_CERTIFICATE_SHA256};
}
function identityText(source=null,{customLabel='custom names typed in the Device panel'}={}){
const s=identitySummary(source);
return`${s.custom?`${customLabel} (${customIdentityFieldsText(s.custom)}); `:''}Android ${s.release} (API ${s.sdk}), ${s.type} build, ${s.tags}, security patch ${s.securityPatch}; fingerprint ${s.fingerprint}; ABIs ${s.abis}; ro.debuggable=${s.debuggable}, ro.secure=${s.secure}`;
}
const identityTraceLine=runtime=>`DEVICE identity${runtime?.customIdentity?' (CUSTOM, typed by the user in the Device panel)':''}: ${identityText(runtime)}; system packages signed with the lab's platform certificate (SHA-256 ${LAB_PLATFORM_CERTIFICATE_SHA256.slice(0,16)}…); ${runtime?.customIdentity?'the lab\'s build with the product names the user typed, the same for every app until the user removes them':'one fixed identity for every app'}`;
function identityProblems(get){
const problems=[],want=(name,value,why)=>{if(get(name)!==value)problems.push(`${name}=${get(name)} but ${why} needs ${value}`);};
const sdk=Number(get('ro.build.version.sdk')),release=get('ro.build.version.release');
if(sdk!==33||release!=='13')problems.push(`release ${release} with SDK ${sdk}: Android 13 is API 33`);
want('ro.build.version.codename','REL','a released platform');
want('ro.build.version.release_or_codename',release,'a REL build (PLATFORM_VERSION is the last stable release)');
want('ro.build.version.preview_sdk','0','a REL build');
want('ro.build.type','user','the owner decision of 2026-11-21');
const tags=(get('ro.build.tags')??'').split(',');
for(const change of RELEASE_TAG_CHANGES){const tag=change.slice(1);if(change[0]==='-'?tags.includes(tag):!tags.includes(tag))problems.push(`ro.build.tags=${get('ro.build.tags')} after release signing (${change})`);}
for(const[name,value]of Object.entries(VARIANT_RULES[get('ro.build.type')]??{}))want(name,value,`a ${get('ro.build.type')} build (core/main.mk)`);
const fingerprint=get('ro.build.fingerprint');
if(fingerprint!==constructFingerprint(get))problems.push(`ro.build.fingerprint=${fingerprint} is not what init's ConstructBuildFingerprint makes: ${constructFingerprint(get)}`);
if(!/^[^/:\s]+\/[^/:\s]+\/[^/:\s]+:[^/:\s]+\/[^/:\s]+\/[^/:\s]+:[^/:\s]+\/[^/:\s]+$/.test(fingerprint??''))problems.push(`ro.build.fingerprint=${fingerprint} is not brand/name/device:release/id/incremental:type/tags without spaces`);
want('ro.system.build.fingerprint',fingerprint,'the system partition of the same build');
for(const part of['id','tags','type','version.incremental','version.release','version.sdk'])want(`ro.system.build.${part}`,get(`ro.build.${part}`),'the system partition of the same build');
want('ro.build.display.id',get('ro.build.id'),'a release-signed user build (BUILD_ID, the keys tag removed by sign_target_files_apks.py)');
want('ro.build.description',constructDescription(get),'core/sysprop.mk BUILD_DESC');
want('ro.build.product',get('ro.product.device'),'tools/buildinfo.sh (TARGET_DEVICE)');
want('ro.build.flavor',`${get('ro.product.name')}-${get('ro.build.type')}`,'core/sysprop.mk TARGET_BUILD_FLAVOR');
want('ro.hardware',get('ro.boot.hardware'),'init (ExportKernelBootProps: ro.hardware from androidboot.hardware)');
for(const name of['brand','device','manufacturer','model','name'])want(`ro.product.${name}`,get(`ro.product.system.${name}`),'init (ro.product.* from the system partition)');
const list=get('ro.product.cpu.abilist')??'',list32=get('ro.product.cpu.abilist32')??'',list64=get('ro.product.cpu.abilist64')??'';
if(list!==[list64,list32].filter(Boolean).join(','))problems.push(`ro.product.cpu.abilist=${list} is not abilist64 then abilist32 (${list64} / ${list32})`);
if(get('ro.product.cpu.abi')!==list.split(',')[0])problems.push(`ro.product.cpu.abi=${get('ro.product.cpu.abi')} is not the first ABI of ${list}`);
want('ro.zygote',list64?(list32?'zygote64_32':'zygote64'):'zygote32',`the ABI lists ${list}`);
want('ro.build.version.security_patch',get('ro.build.version.security_patch')?.match(/^\d{4}-\d{2}-\d{2}$/)?get('ro.build.version.security_patch'):'YYYY-MM-DD','a production device (version_defaults.mk)');
return problems;
}

}, new URL("../device-identity.js?v=c69b9d5d6e0e", __base).href],
"google-ads-config.js": [(__e, __r, __m) => {
__def(__e, { AD_FORMATS: () => AD_FORMATS, AD_FORMAT_LABELS: () => AD_FORMAT_LABELS, AD_LOAD_ERRORS: () => AD_LOAD_ERRORS, AD_SHOW_ERRORS: () => AD_SHOW_ERRORS, AD_INSPECTOR_ERRORS: () => AD_INSPECTOR_ERRORS, AD_PRECISION_TYPES: () => AD_PRECISION_TYPES, ADS_DOMAIN: () => ADS_DOMAIN, DEFAULT_AD_ID: () => DEFAULT_AD_ID, MAX_AD_RULES: () => MAX_AD_RULES, MAX_AD_LATENCY_MS: () => MAX_AD_LATENCY_MS, MAX_AD_COUNTDOWN_SEC: () => MAX_AD_COUNTDOWN_SEC, newAdRuleId: () => newAdRuleId, defaultFormatConfig: () => defaultFormatConfig, defaultAdsConfig: () => defaultAdsConfig, defaultAdRule: () => defaultAdRule, sanitizeAdRule: () => sanitizeAdRule, sanitizeAdsConfig: () => sanitizeAdsConfig, ADS_PRESETS: () => ADS_PRESETS, applyAdsPreset: () => applyAdsPreset, matchesAdUnitPattern: () => matchesAdUnitPattern, resolveAdPlan: () => resolveAdPlan, adsBadgeSummary: () => adsBadgeSummary });

const AD_FORMATS=Object.freeze(['banner','interstitial','rewarded','rewardedInterstitial','appOpen','native']);
const AD_FORMAT_LABELS=Object.freeze({
banner:'Banner',
interstitial:'Interstitial',
rewarded:'Rewarded',
rewardedInterstitial:'Rewarded Interstitial',
appOpen:'App Open',
native:'Native',
});
const AD_LOAD_ERRORS=Object.freeze({
0:{code:0,name:'ERROR_CODE_INTERNAL_ERROR',message:'Internal error.'},
1:{code:1,name:'ERROR_CODE_INVALID_REQUEST',message:'Invalid ad request.'},
2:{code:2,name:'ERROR_CODE_NETWORK_ERROR',message:'Network error.'},
3:{code:3,name:'ERROR_CODE_NO_FILL',message:'No fill.'},
8:{code:8,name:'ERROR_CODE_APP_ID_MISSING',message:'The ad request was not made due to a missing app ID.'},
9:{code:9,name:'ERROR_CODE_MEDIATION_NO_FILL',message:'Mediation adapter failed to fill.'},
10:{code:10,name:'ERROR_CODE_REQUEST_ID_MISMATCH',message:'Request ID mismatch.'},
11:{code:11,name:'ERROR_CODE_INVALID_AD_STRING',message:'Invalid ad string.'},
});
const AD_SHOW_ERRORS=Object.freeze({
0:{code:0,name:'ERROR_CODE_INTERNAL_ERROR',message:'Internal error.'},
1:{code:1,name:'ERROR_CODE_AD_REUSED',message:'The ad has already been shown.'},
2:{code:2,name:'ERROR_CODE_NOT_READY',message:'The ad is not ready.'},
3:{code:3,name:'ERROR_CODE_APP_NOT_FOREGROUND',message:'The ad can not be shown when app is not in foreground.'},
4:{code:4,name:'ERROR_CODE_MEDIATION_SHOW_ERROR',message:'Mediation show error.'},
});
const AD_INSPECTOR_ERRORS=Object.freeze({
0:{code:0,name:'ERROR_CODE_INTERNAL_ERROR',message:'Internal error opening Ad Inspector.'},
1:{code:1,name:'ERROR_CODE_FAILED_TO_LOAD',message:'Ad Inspector failed to load.'},
2:{code:2,name:'ERROR_CODE_NOT_IN_TEST_MODE',message:'Device is not configured as a test device.'},
3:{code:3,name:'ERROR_CODE_ALREADY_OPEN',message:'Ad Inspector is already open.'},
});
const AD_PRECISION_TYPES=Object.freeze({
0:'UNKNOWN',
1:'ESTIMATED',
2:'PUBLISHER_PROVIDED',
3:'PRECISE',
});
const ADS_DOMAIN='com.google.android.gms.ads';
const DEFAULT_AD_ID='38400000-8cf0-11bd-b23e-10b96e40000d';
const MAX_AD_RULES=50;
const MAX_AD_LATENCY_MS=60000;
const MAX_AD_COUNTDOWN_SEC=60;
const VALID_LOAD_OUTCOMES=new Set(['fill',...Object.keys(AD_LOAD_ERRORS)]);
const VALID_FORMAT_OUTCOMES=new Set(['inherit',...VALID_LOAD_OUTCOMES]);
const VALID_SHOW_OUTCOMES=new Set(['ok',...Object.keys(AD_SHOW_ERRORS)]);
const VALID_RULE_SHOW_OUTCOMES=new Set(['inherit',...VALID_SHOW_OUTCOMES]);
const VALID_INIT_STATES=new Set(['READY','NOT_READY','TIMEOUT']);
const VALID_INSPECTOR_ERRORS=new Set(['none',...Object.keys(AD_INSPECTOR_ERRORS)]);
const VALID_PRESETS=new Set([
'fill','no-fill','network-error','slow-load','show-fail',
'init-not-ready','init-timeout','early-skip-reward','flaky-50','custom',
]);
const HEX_COLOR=/^#[0-9a-f]{6}$/i;
const CURRENCY_CODE=/^[A-Z]{3}$/;
let ruleCounter=0;
function newAdRuleId(){
try{
if(typeof globalThis.crypto?.randomUUID==='function')return'ar-'+globalThis.crypto.randomUUID().slice(0,12);
}catch{}
return`ar-${Date.now().toString(36)}-${(++ruleCounter).toString(36)}`;
}
const clampInt=(value,min,max,fallback)=>{
if(value===null||value===undefined||value===''||value===false||value===true)return fallback;
const n=Math.round(Number(value));
return Number.isFinite(n)?Math.min(max,Math.max(min,n)):fallback;
};
const clampFloat=(value,min,max,fallback)=>{
if(value===null||value===undefined||value===''||value===false||value===true)return fallback;
const n=Number(value);
return Number.isFinite(n)?Math.min(max,Math.max(min,n)):fallback;
};
const str=(value,max,fallback='')=>(typeof value==='string'?value.slice(0,max):fallback);
const colorOr=(value,fallback)=>(typeof value==='string'&&HEX_COLOR.test(value.trim())?value.trim().toLowerCase():fallback);
function defaultFormatConfig(format){
const base={
banner:{
outcome:'inherit',latencyMs:null,collapsible:false,
headline:'Sample Banner Ad',body:'Interactive test banner rendered by APK Browser Lab',
cta:'Open',advertiser:'Google Ads Test',accentColor:'#1a73e8',
},
interstitial:{
outcome:'inherit',latencyMs:null,showOutcome:'ok',countdownSec:2,
headline:'Sample Interstitial Ad',body:'Full-screen test ad for validating impression, click and dismiss callbacks.',
cta:'Learn more',advertiser:'Google Ads Test',accentColor:'#1a73e8',
},
rewarded:{
outcome:'inherit',latencyMs:null,showOutcome:'ok',countdownSec:5,
rewardAmount:10,rewardType:'coins',allowEarlySkip:true,grantRewardOnComplete:true,
headline:'Sample Rewarded Ad',body:'Watch until the countdown finishes to earn your reward.',
cta:'Claim offer',advertiser:'Google Ads Test',accentColor:'#0f9d58',
},
rewardedInterstitial:{
outcome:'inherit',latencyMs:null,showOutcome:'ok',countdownSec:3,
rewardAmount:5,rewardType:'coins',allowEarlySkip:true,grantRewardOnComplete:true,
headline:'Sample Rewarded Interstitial',body:'Full-screen rewarded interstitial test ad.',
cta:'Install',advertiser:'Google Ads Test',accentColor:'#9334e6',
},
appOpen:{
outcome:'inherit',latencyMs:null,showOutcome:'ok',countdownSec:2,
headline:'Sample App Open Ad',body:'Shown when returning to the app.',
cta:'Continue',advertiser:'Google Ads Test',accentColor:'#ea8600',
},
native:{
outcome:'inherit',latencyMs:null,
headline:'Sample Native Ad',body:'Native ad assets bound to your NativeAdView.',
cta:'Install',advertiser:'Google Ads Test',store:'Google Play',price:'FREE',
starRating:4.5,customMute:true,aspectRatio:1.78,accentColor:'#1a73e8',
},
};
return{...(base[format]??base.banner)};
}
function defaultAdsConfig({enabled=false}={}){
return{
enabled:enabled===true,
preset:'fill',
sdk:{
initState:'READY',
initLatencyMs:120,
initDescription:'',
extraAdapter:false,
extraAdapterName:'com.google.ads.mediation.TestMediationAdapter',
extraAdapterState:'READY',
adInspectorError:'none',
adId:DEFAULT_AD_ID,
limitAdTracking:false,
},
defaults:{
outcome:'fill',
fillRate:100,
latencyMs:250,
autoImpression:true,
emitPaidEvent:true,
paidMicros:1500,
paidCurrency:'USD',
paidPrecision:1,
adapterName:'com.google.ads.mediation.admob.AdMobAdapter',
adSourceName:'Google AdMob (Test Engine)',
testBadge:true,
},
formats:{
banner:defaultFormatConfig('banner'),
interstitial:defaultFormatConfig('interstitial'),
rewarded:defaultFormatConfig('rewarded'),
rewardedInterstitial:defaultFormatConfig('rewardedInterstitial'),
appOpen:defaultFormatConfig('appOpen'),
native:defaultFormatConfig('native'),
},
rules:[],
};
}
function defaultAdRule(overrides={}){
return sanitizeAdRule({
id:newAdRuleId(),
enabled:true,
adUnitId:'',
format:'any',
outcome:'inherit',
errorMessage:'',
errorDomain:ADS_DOMAIN,
latencyMs:null,
showOutcome:'inherit',
rewardAmount:null,
rewardType:'',
paidMicros:null,
headline:'',
cta:'',
once:false,
...overrides,
});
}
function sanitizeAdRule(raw){
const r=raw&&typeof raw==='object'?raw:{};
const id=typeof r.id==='string'&&/^[\w-]{1,40}$/.test(r.id)?r.id:newAdRuleId();
const format=r.format==='any'||AD_FORMATS.includes(r.format)?r.format:'any';
const outcomeStr=String(r.outcome??'inherit');
const outcome=VALID_FORMAT_OUTCOMES.has(outcomeStr)?outcomeStr:'inherit';
const showStr=String(r.showOutcome??'inherit');
const showOutcome=VALID_RULE_SHOW_OUTCOMES.has(showStr)?showStr:'inherit';
const latencyMs=r.latencyMs===null||r.latencyMs===undefined||r.latencyMs===''?null:clampInt(r.latencyMs,0,MAX_AD_LATENCY_MS,null);
const rewardAmount=r.rewardAmount===null||r.rewardAmount===undefined||r.rewardAmount===''?null:clampInt(r.rewardAmount,0,1000000,null);
const paidMicros=r.paidMicros===null||r.paidMicros===undefined||r.paidMicros===''?null:clampInt(r.paidMicros,0,1000000000,null);
return{
id,
enabled:r.enabled!==false,
adUnitId:str(r.adUnitId,200,'').trim(),
format,
outcome,
errorMessage:str(r.errorMessage,240,'').trim(),
errorDomain:str(r.errorDomain,120,ADS_DOMAIN).trim()||ADS_DOMAIN,
latencyMs,
showOutcome,
rewardAmount,
rewardType:str(r.rewardType,60,'').trim(),
paidMicros,
headline:str(r.headline,120,'').trim(),
cta:str(r.cta,48,'').trim(),
once:r.once===true,
};
}
function sanitizeFormat(format,raw){
const d=defaultFormatConfig(format);
const r=raw&&typeof raw==='object'?raw:{};
const outcomeStr=String(r.outcome??d.outcome);
const out={
...d,
outcome:VALID_FORMAT_OUTCOMES.has(outcomeStr)?outcomeStr:d.outcome,
latencyMs:r.latencyMs===null||r.latencyMs===undefined||r.latencyMs===''?null:clampInt(r.latencyMs,0,MAX_AD_LATENCY_MS,null),
headline:str(r.headline,120,d.headline).trim()||d.headline,
body:str(r.body,280,d.body).trim()||d.body,
cta:str(r.cta,48,d.cta).trim()||d.cta,
advertiser:str(r.advertiser,80,d.advertiser).trim()||d.advertiser,
accentColor:colorOr(r.accentColor,d.accentColor),
};
if(format==='banner'){
out.collapsible=r.collapsible===true;
}
if(format==='interstitial'||format==='rewarded'||format==='rewardedInterstitial'||format==='appOpen'){
const showStr=String(r.showOutcome??d.showOutcome);
out.showOutcome=VALID_SHOW_OUTCOMES.has(showStr)?showStr:d.showOutcome;
out.countdownSec=clampInt(r.countdownSec,0,MAX_AD_COUNTDOWN_SEC,d.countdownSec);
}
if(format==='rewarded'||format==='rewardedInterstitial'){
out.rewardAmount=clampInt(r.rewardAmount,0,1000000,d.rewardAmount);
out.rewardType=str(r.rewardType,60,d.rewardType).trim()||d.rewardType;
out.allowEarlySkip=r.allowEarlySkip!==false;
out.grantRewardOnComplete=r.grantRewardOnComplete!==false;
}
if(format==='native'){
out.store=str(r.store,60,d.store).trim()||d.store;
out.price=str(r.price,32,d.price).trim()||d.price;
out.starRating=Math.round(clampFloat(r.starRating,0,5,d.starRating)*10)/10;
out.customMute=r.customMute!==false;
out.aspectRatio=Math.round(clampFloat(r.aspectRatio,0.5,3,d.aspectRatio)*100)/100;
}
return out;
}
function sanitizeAdsConfig(input=null,{defaultEnabled=false}={}){
const base=defaultAdsConfig({enabled:defaultEnabled});
if(!input||typeof input!=='object')return base;
const out={
enabled:typeof input.enabled==='boolean'?input.enabled:defaultEnabled,
preset:input.preset===undefined?base.preset:(VALID_PRESETS.has(input.preset)?input.preset:'custom'),
sdk:{...base.sdk},
defaults:{...base.defaults},
formats:{...base.formats},
rules:[],
};
if(input.sdk&&typeof input.sdk==='object'){
const s=input.sdk;
out.sdk.initState=VALID_INIT_STATES.has(s.initState)?s.initState:base.sdk.initState;
out.sdk.initLatencyMs=clampInt(s.initLatencyMs,0,MAX_AD_LATENCY_MS,base.sdk.initLatencyMs);
out.sdk.initDescription=str(s.initDescription,200,'').trim();
out.sdk.extraAdapter=s.extraAdapter===true;
out.sdk.extraAdapterName=str(s.extraAdapterName,160,base.sdk.extraAdapterName).trim()||base.sdk.extraAdapterName;
out.sdk.extraAdapterState=s.extraAdapterState==='NOT_READY'?'NOT_READY':'READY';
const insp=String(s.adInspectorError??'none');
out.sdk.adInspectorError=VALID_INSPECTOR_ERRORS.has(insp)?insp:'none';
const adId=str(s.adId,64,base.sdk.adId).trim();
out.sdk.adId=/^[0-9a-f-]{8,64}$/i.test(adId)?adId:base.sdk.adId;
out.sdk.limitAdTracking=s.limitAdTracking===true;
}
if(input.defaults&&typeof input.defaults==='object'){
const d=input.defaults;
const outcomeStr=String(d.outcome??base.defaults.outcome);
out.defaults.outcome=VALID_LOAD_OUTCOMES.has(outcomeStr)?outcomeStr:base.defaults.outcome;
out.defaults.fillRate=clampInt(d.fillRate,0,100,base.defaults.fillRate);
out.defaults.latencyMs=clampInt(d.latencyMs,0,MAX_AD_LATENCY_MS,base.defaults.latencyMs);
out.defaults.autoImpression=d.autoImpression!==false;
out.defaults.emitPaidEvent=d.emitPaidEvent!==false;
out.defaults.paidMicros=clampInt(d.paidMicros,0,1000000000,base.defaults.paidMicros);
const cur=str(d.paidCurrency,8,base.defaults.paidCurrency).trim().toUpperCase();
out.defaults.paidCurrency=CURRENCY_CODE.test(cur)?cur:base.defaults.paidCurrency;
const prec=clampInt(d.paidPrecision,0,3,base.defaults.paidPrecision);
out.defaults.paidPrecision=prec;
out.defaults.adapterName=str(d.adapterName,160,base.defaults.adapterName).trim()||base.defaults.adapterName;
out.defaults.adSourceName=str(d.adSourceName,120,base.defaults.adSourceName).trim()||base.defaults.adSourceName;
out.defaults.testBadge=d.testBadge!==false;
}
const formatsIn=input.formats&&typeof input.formats==='object'?input.formats:{};
for(const format of AD_FORMATS)out.formats[format]=sanitizeFormat(format,formatsIn[format]);
if(Array.isArray(input.rules)){
const seen=new Set();
for(const raw of input.rules){
if(out.rules.length>=MAX_AD_RULES)break;
const rule=sanitizeAdRule(raw);
if(seen.has(rule.id))rule.id=newAdRuleId();
seen.add(rule.id);
out.rules.push(rule);
}
}
return out;
}
const ADS_PRESETS=Object.freeze({
fill:{label:'Fill all (default)',description:'SDK READY (120 ms), all formats fill cleanly (250 ms), impressions & paid events on.'},
'no-fill':{label:'No fill (error 3)',description:'All ad requests fail with LoadAdError code 3 (NO_FILL).'},
'network-error':{label:'Network error (error 2)',description:'All ad requests fail with LoadAdError code 2 (NETWORK_ERROR).'},
'slow-load':{label:'Slow load (2.5 s)',description:'All ad requests take 2500 ms before filling.'},
'show-fail':{label:'Show fails (NOT_READY)',description:'Full-screen ads load normally, then fail on show() with AdError code 2.'},
'init-not-ready':{label:'Init NOT_READY',description:'MobileAds.initialize finishes with AdapterStatus.State.NOT_READY.'},
'init-timeout':{label:'Init timeout (10 s)',description:'MobileAds.initialize times out after 10 s on the VM clock (NOT_READY · Timeout.).'},
'early-skip-reward':{label:'Rewarded early skip (5 s)',description:'Rewarded ads run a 5 s countdown with Skip enabled to verify no reward on early exit.'},
'flaky-50':{label:'Flaky fill (50%)',description:'Alternates Fill and NO_FILL (50% fill rate) to validate retry & fallback UX.'},
});
function applyAdsPreset(preset,current=null){
const base=sanitizeAdsConfig(current??defaultAdsConfig({enabled:true}),{defaultEnabled:true});
const fresh=defaultAdsConfig({enabled:base.enabled});
fresh.rules=base.rules;
fresh.sdk.adId=base.sdk.adId;
fresh.sdk.limitAdTracking=base.sdk.limitAdTracking;
fresh.preset=VALID_PRESETS.has(preset)?preset:'custom';
switch(fresh.preset){
case'no-fill':
fresh.defaults.outcome='3';
break;
case'network-error':
fresh.defaults.outcome='2';
break;
case'slow-load':
fresh.defaults.latencyMs=2500;
break;
case'show-fail':
for(const fmt of['interstitial','rewarded','rewardedInterstitial','appOpen'])fresh.formats[fmt].showOutcome='2';
break;
case'init-not-ready':
fresh.sdk.initState='NOT_READY';
fresh.sdk.initLatencyMs=600;
fresh.sdk.initDescription='Simulated adapter not ready.';
break;
case'init-timeout':
fresh.sdk.initState='TIMEOUT';
fresh.sdk.initLatencyMs=10000;
fresh.sdk.initDescription='Timeout.';
break;
case'early-skip-reward':
fresh.formats.rewarded.countdownSec=5;
fresh.formats.rewarded.allowEarlySkip=true;
fresh.formats.rewarded.grantRewardOnComplete=true;
break;
case'flaky-50':
fresh.defaults.fillRate=50;
break;
case'fill':
default:
break;
}
return fresh;
}
const escapeRe=text=>text.replace(/[.+?^${}()|[\]\\]/g,'\\$&');
function matchesAdUnitPattern(pattern,adUnitId){
const p=String(pattern??'').trim();
if(!p||p==='*')return true;
const id=String(adUnitId??'').trim();
if(!p.includes('*'))return p===id;
const re=new RegExp('^'+p.split('*').map(escapeRe).join('.*')+'$');
return re.test(id);
}
function resolveAdPlan(config,{format,adUnitId='',consumedOnce=null,attemptIndex=0}={}){
const cfg=config??defaultAdsConfig({enabled:false});
const fmt=cfg.formats?.[format]??defaultFormatConfig(format);
const defs=cfg.defaults??defaultAdsConfig().defaults;
let matchedRule=null;
for(const rule of cfg.rules??[]){
if(!rule.enabled)continue;
if(rule.once&&consumedOnce?.has(rule.id))continue;
if(rule.format!=='any'&&rule.format!==format)continue;
if(!matchesAdUnitPattern(rule.adUnitId,adUnitId))continue;
matchedRule=rule;
break;
}
let outcome=defs.outcome;
if(fmt.outcome&&fmt.outcome!=='inherit')outcome=fmt.outcome;
if(matchedRule&&matchedRule.outcome&&matchedRule.outcome!=='inherit')outcome=matchedRule.outcome;
const ruleForcedFill=matchedRule&&matchedRule.outcome==='fill';
if(outcome==='fill'&&!ruleForcedFill&&defs.fillRate<100){
if(defs.fillRate<=0)outcome='3';
else{
const prev=Math.floor((attemptIndex*defs.fillRate)/100);
const next=Math.floor(((attemptIndex+1)*defs.fillRate)/100);
if(next<=prev)outcome='3';
}
}
const latencyMs=matchedRule?.latencyMs??fmt.latencyMs??defs.latencyMs;
const showOutcome=(matchedRule&&matchedRule.showOutcome!=='inherit'?matchedRule.showOutcome:null)??fmt.showOutcome??'ok';
const paidMicros=matchedRule?.paidMicros??defs.paidMicros;
const rewardAmount=matchedRule?.rewardAmount??fmt.rewardAmount??10;
const rewardType=(matchedRule?.rewardType||fmt.rewardType||'coins');
const headline=matchedRule?.headline||fmt.headline;
const cta=matchedRule?.cta||fmt.cta;
let error=null;
if(outcome!=='fill'){
const baseErr=AD_LOAD_ERRORS[outcome]??AD_LOAD_ERRORS[0];
error={
code:baseErr.code,
name:baseErr.name,
message:matchedRule?.errorMessage||baseErr.message,
domain:matchedRule?.errorDomain||ADS_DOMAIN,
};
}
let showError=null;
if(showOutcome!=='ok'){
const baseErr=AD_SHOW_ERRORS[showOutcome]??AD_SHOW_ERRORS[0];
showError={
code:baseErr.code,
name:baseErr.name,
message:baseErr.message,
domain:ADS_DOMAIN,
};
}
return{
format,
adUnitId:String(adUnitId??''),
ruleId:matchedRule?.id??null,
ruleOnce:matchedRule?.once===true,
fill:outcome==='fill',
outcome,
error,
showOutcome,
showError,
latencyMs,
autoImpression:defs.autoImpression!==false,
emitPaidEvent:defs.emitPaidEvent!==false,
paidMicros,
paidCurrency:defs.paidCurrency||'USD',
paidPrecision:defs.paidPrecision??1,
adapterName:defs.adapterName||'com.google.ads.mediation.admob.AdMobAdapter',
adSourceName:defs.adSourceName||'Google AdMob (Test Engine)',
testBadge:defs.testBadge!==false,
collapsible:fmt.collapsible===true,
countdownSec:fmt.countdownSec??2,
rewardAmount,
rewardType,
allowEarlySkip:fmt.allowEarlySkip!==false,
grantRewardOnComplete:fmt.grantRewardOnComplete!==false,
creative:{
headline,
body:fmt.body,
cta,
advertiser:fmt.advertiser,
accentColor:fmt.accentColor,
store:fmt.store??'Google Play',
price:fmt.price??'FREE',
starRating:fmt.starRating??4.5,
customMute:fmt.customMute!==false,
aspectRatio:fmt.aspectRatio??1.78,
},
};
}
function adsBadgeSummary(config,runtimeState=null){
if(!config?.enabled)return runtimeState?.sdkDetected?'SDK detected · off':'off';
const activeRules=(config.rules??[]).filter(r=>r.enabled).length;
const presetLabel=config.preset==='fill'
?(config.defaults?.fillRate<100?`${config.defaults.fillRate}% fill`:'fill')
:config.preset==='no-fill'?'no fill'
:config.preset==='network-error'?'net error'
:config.preset==='slow-load'?'slow'
:config.preset==='show-fail'?'show fail'
:config.preset==='init-not-ready'?'init off'
:config.preset==='init-timeout'?'init timeout'
:config.preset==='flaky-50'?'50% fill'
:config.defaults?.outcome!=='fill'?`err ${config.defaults.outcome}`:'custom';
const parts=[presetLabel];
if(activeRules)parts.push(`${activeRules} rule${activeRules===1?'':'s'}`);
if(runtimeState?.counters?.loads)parts.push(`${runtimeState.counters.loads} req`);
return parts.join(' · ');
}

}, new URL("../google-ads-config.js?v=c69b9d5d6e0e", __base).href],
"network-conditions.js": [(__e, __r, __m) => {
__def(__e, { NETWORK_CONDITION_PROFILES: () => NETWORK_CONDITION_PROFILES, NETWORK_CONDITION_PROFILE_IDS: () => NETWORK_CONDITION_PROFILE_IDS, DEFAULT_NETWORK_CONDITION: () => DEFAULT_NETWORK_CONDITION, sanitizeNetworkCondition: () => sanitizeNetworkCondition, isConditionActive: () => isConditionActive, shouldDropPacket: () => shouldDropPacket, abortableDelay: () => abortableDelay, networkConditionSummaryLine: () => networkConditionSummaryLine });

const NETWORK_CONDITION_PROFILES=Object.freeze({
normal:Object.freeze({label:'Normal (no throttling)',latencyMs:0,bandwidthKbps:0,packetLossPct:0}),
'3g':Object.freeze({label:'3G (300 ms, 750 kbps)',latencyMs:300,bandwidthKbps:750,packetLossPct:0}),
'slow-3g':Object.freeze({label:'Slow 3G (800 ms, 250 kbps)',latencyMs:800,bandwidthKbps:250,packetLossPct:0}),
lossy:Object.freeze({label:'Lossy (120 ms, 15% packet loss)',latencyMs:120,bandwidthKbps:0,packetLossPct:15}),
custom:Object.freeze({label:'Custom',latencyMs:0,bandwidthKbps:0,packetLossPct:0}),
});
const NETWORK_CONDITION_PROFILE_IDS=Object.freeze(Object.keys(NETWORK_CONDITION_PROFILES));
const DEFAULT_NETWORK_CONDITION=Object.freeze({profile:'normal',latencyMs:0,bandwidthKbps:0,packetLossPct:0});
const clampInt=(value,min,max,fallback=0)=>{
const n=Number(value);
return Number.isFinite(n)?Math.min(max,Math.max(min,Math.round(n))):fallback;
};
function sanitizeNetworkCondition(input){
if(!input||typeof input!=='object')return{...DEFAULT_NETWORK_CONDITION};
const rawProfile=String(input.profile??'normal').trim().toLowerCase();
const profile=NETWORK_CONDITION_PROFILE_IDS.includes(rawProfile)?rawProfile:'normal';
if(profile!=='custom'){
const preset=NETWORK_CONDITION_PROFILES[profile];
return{profile,latencyMs:preset.latencyMs,bandwidthKbps:preset.bandwidthKbps,packetLossPct:preset.packetLossPct};
}
return{
profile:'custom',
latencyMs:clampInt(input.latencyMs,0,30000,0),
bandwidthKbps:clampInt(input.bandwidthKbps,0,1000000,0),
packetLossPct:clampInt(input.packetLossPct,0,100,0),
};
}
function isConditionActive(cond){
return!!cond&&(Number(cond.latencyMs)>0||Number(cond.bandwidthKbps)>0||Number(cond.packetLossPct)>0);
}
function shouldDropPacket(cond,seq){
const pct=Number(cond?.packetLossPct)||0;
if(pct<=0)return false;
if(pct>=100)return true;
const bucket=(Math.imul(((seq|0)+1),2654435761)>>>0)%100;
return bucket<pct;
}
function abortableDelay(ms,signal=null){
const wait=Math.max(0,Math.round(Number(ms)||0));
if(wait<=0)return Promise.resolve();
if(signal?.aborted)return Promise.resolve();
return new Promise(resolve=>{
const onAbort=()=>{clearTimeout(timer);resolve();};
const timer=setTimeout(()=>{signal?.removeEventListener?.('abort',onAbort);resolve();},wait);
signal?.addEventListener?.('abort',onAbort,{once:true});
});
}
function networkConditionSummaryLine(cond,stats=null){
if(!isConditionActive(cond))return null;
const parts=[];
if(cond.latencyMs>0)parts.push(`latency ${cond.latencyMs} ms`);
if(cond.bandwidthKbps>0)parts.push(`bandwidth ${cond.bandwidthKbps} kbps`);
if(cond.packetLossPct>0)parts.push(`packet loss ${cond.packetLossPct}%`);
const drops=Number(stats?.simulatedDrops)||0;
return`Network condition ACTIVE (${cond.profile}): ${parts.join(', ')}${drops?` (${drops} request${drops===1?'':'s'} dropped)`:''}`;
}

}, new URL("../network-conditions.js?v=c69b9d5d6e0e", __base).href],
"diagnostic-report.js": [(__e, __r, __m) => {
__def(__e, { causeOf: () => causeOf, stubsOf: () => stubsOf, buildDiagnosticReport: () => buildDiagnosticReport });

const FRAME_PREFIX=/^(?:L[^\n]+? \[[^\]\n]+\] at PC 0x[\da-f]+: )+/i;
const causeOf=raw=>String(raw??'').replace(FRAME_PREFIX,'');
const stubsOf=error=>(error?.stubs?.length?error.stubs:[...new Set((error?.trace??[]).filter(line=>/^STUB-/.test(line)))]);
function buildDiagnosticReport({error,product='APK Browser Lab',packageName='APK',tolerateMissing='off',build='',stubs=null,apiGaps=null,methodOverrides=0,appModified=0,ignoredActivities=0,endpointMocks=0,hostRedirects=[]}){
const raw=error?.message||String(error),cause=causeOf(raw);
const frames=[...raw.matchAll(/(L[^\s:]+?;->[^\s]+?) \[([^\]]+)\] at PC (0x[\da-f]+)/gi)].map(([,frame,dex,pc])=>`  ${frame} [${dex}] @${pc}`);
const trace=error?.trace??[],list=stubs??stubsOf(error);
const libStubs=list.filter(line=>/^STUB-LIB /.test(line)).length;
const consequence=libStubs&&!/UnsatisfiedLink|native|JNI|\.so\b/i.test(cause)
?`Warning: tolerant mode replaced ${libStubs} native librar${libStubs>1?'ies':'y'} (STUB-LIB) and this error does not mention native code: the failure may be a consequence of the replaced libraries listed below (their results are empty).`:'';
const text=[
`${product}${build?' '+build:''} · ${packageName} · tolerant mode: ${tolerateMissing}${methodOverrides>0?` · METHOD RETURNS REPLACED (${methodOverrides} methods: their original code did not run)`:''}${appModified>0?` · APP MODIFIED BY PLUGINS (${appModified} method change${appModified===1?'':'s'} chosen by the user)`:''}${ignoredActivities>0?` · IGNORED ACTIVITIES ACTIVE (${ignoredActivities}: their launches did not happen)`:''}${endpointMocks>0?` · ENDPOINT MOCKS ACTIVE (${endpointMocks}: the matching requests are answered by the lab, with no network)`:''}${hostRedirects?.length?` · HOSTS REDIRECTED (${hostRedirects.length}: ${hostRedirects.slice(0,4).join('; ')}${hostRedirects.length>4?'; …':''})`:''}`,
error?.details?.jsStack?`Internal error: ${String(error.details.jsStack).split('\n')[0]}`:'',
`Error: ${cause}`,
error?.summary?error.summary:'',
error?.details?.heartbeatText?error.details.heartbeatText:'',
error?.details?.jsStack?`Internal VM error (JavaScript) -- location:\n${error.details.jsStack}${error.details.vmContext?`\nContext: operation ${error.details.vmContext.operation??'?'}, thread ${error.details.vmContext.thread??'?'}, host call: ${error.details.vmContext.hostCall??'none'}, Java stack: ${(error.details.vmContext.stack??[]).join(' < ')||'empty'}`:''}`:'',
error?.uncaught?error.uncaught:'',
error?.details?.heap?.text?error.details.heap.text:'',
frames.length?`Stack (innermost last):\n${frames.slice(-12).join('\n')}`:'',
error?.details?.profile?.text?error.details.profile.text:'',
consequence,
list.length?`Stubbed APIs (${list.length}):\n${list.slice(0,60).join('\n')}`:'',
trace.length?`Last log lines:\n${trace.filter(line=>!/^STUB-/.test(line)).slice(-15).join('\n')}`:'',
apiGaps||'',
].filter(Boolean).join('\n\n');
return{cause,text};
}

}, new URL("../diagnostic-report.js?v=c69b9d5d6e0e", __base).href],
"api-gap-scan.js": [(__e, __r, __m) => {
__def(__e, { FRAMEWORK: () => FRAMEWORK, WIDTH: () => WIDTH, simpleType: () => simpleType, scanApiGaps: () => scanApiGaps, API_GAPS_TITLE: () => API_GAPS_TITLE, formatApiGapReport: () => formatApiGapReport, compactApiGapReport: () => compactApiGapReport });

const { PROTECTED_NATIVE_LIBRARY } = __r("protected-native.js");
const { describeNativeLibrary } = __r("native-library-hints.js");
const FRAMEWORK=/^L(android|java|javax|dalvik|libcore|sun|org\/(json|xml|w3c))\//;
const SDK_INT_FIELD='Landroid/os/Build$VERSION;->SDK_INT:I';
const API_HOLDER=/(^|[$\/])Api\d+(Impl)?;?$|\$Api\d+/;
const WIDTH=new Uint8Array(256).fill(1);
for(const[from,to,width]of[[0x02,0x02,2],[0x03,0x03,3],[0x05,0x05,2],[0x06,0x06,3],[0x08,0x08,2],[0x09,0x09,3],[0x13,0x13,2],[0x14,0x14,3],[0x15,0x16,2],[0x17,0x17,3],
[0x18,0x18,5],[0x19,0x19,2],[0x1a,0x1a,2],[0x1b,0x1b,3],[0x1c,0x1c,2],[0x1f,0x20,2],[0x22,0x23,2],[0x24,0x26,3],[0x29,0x29,2],[0x2a,0x2c,3],[0x2d,0x3d,2],
[0x44,0x6d,2],[0x6e,0x72,3],[0x74,0x78,3],[0x90,0xaf,2],[0xd0,0xe2,2],[0xfa,0xfb,4],[0xfc,0xfd,3],[0xfe,0xff,2]])WIDTH.fill(width,from,to+1);
function simpleType(type){
let dims=0;while(type[dims]==='[')dims++;
const base=type.slice(dims),prim={Z:'boolean',B:'byte',C:'char',S:'short',I:'int',J:'long',F:'float',D:'double',V:'void'}[base];
const name=prim??(FRAMEWORK.test(base)?base.slice(1,-1).split('/').pop().replaceAll('$','.'):'?');
return name+'[]'.repeat(dims);
}
const dotted=type=>type.slice(1,-1).replaceAll('/','.');
async function scanApiGaps(runtime,{archive=null,nativeLibraries=null,yieldFn=null,sliceMs=8,cancelled=()=>false,attribute=null,observe=null}={}){
const now=()=>(typeof performance!=='undefined'?performance.now():Date.now());
let sliceStart=now();
const tick=async()=>{if(yieldFn&&now()-sliceStart>=sliceMs){await yieldFn();sliceStart=now();}};
const appClasses=new Set();for(const name of runtime.classes.keys())if(runtime.dex.classes.has(name)&&!runtime.dex.bootClasses?.has(name))appClasses.add(name);
const isApp=type=>appClasses.has(type);
const perDex=new Map();
const dexState=dex=>{
let state=perDex.get(dex);
if(!state){const sdkFields=new Set();for(const f of dex.fieldsNamed('SDK_INT'))if(f.key===SDK_INT_FIELD)sdkFields.add(f.index);perDex.set(dex,state={methodCounts:new Map(),typeCounts:new Map(),sdkFields,nonVirtual:new Set(),sourceCounts:new Map()});}
return state;
};
let scannedMethods=0,interfaceSites=0;
for(const name of appClasses){
if(cancelled())return null;
const cls=runtime.classes.get(name);if(!cls?.dex)continue;
const state=dexState(cls.dex),view=cls.dex.reader.view,holder=API_HOLDER.test(name);
const label=attribute?attribute(name):null;
const sites=[];
let classReadsSdk=false;
for(const def of cls.methods.values()){
const code=def.code;if(!code?.units)continue;
scannedMethods++;
const base=code.offset,end=code.units;
let sdkAt=-1,i=0;
const local=[];
while(i<end){
const unit=view.getUint16(base+i*2,true),op=unit&0xff;
if(op===0x00&&unit!==0){
const size=view.getUint16(base+(i+1)*2,true);
i+=unit===0x0100?4+size*2:unit===0x0200?2+size*4:unit===0x0300?4+Math.ceil(view.getUint32(base+(i+2)*2,true)*size/2):1;
continue;
}
if(op>=0x52&&op<=0x6d){
const fieldIdx=view.getUint16(base+(i+1)*2,true);
if(op>=0x60&&sdkAt<0&&state.sdkFields.has(fieldIdx))sdkAt=i;
if(op>=0x60)local.push([0x60,view.getUint16(cls.dex.fieldIdsOffset+fieldIdx*8,true),i]);
}
else if(op===0x72||op===0x78)interfaceSites++;
else if((op>=0x6e&&op<=0x71)||(op>=0x74&&op<=0x77)){const idx=view.getUint16(base+(i+1)*2,true);if(op!==0x6e&&op!==0x74)state.nonVirtual.add(idx);local.push([0,idx,i]);}
else if(op===0x22||op===0x1c)local.push([op,view.getUint16(base+(i+1)*2,true),i]);
i+=WIDTH[op];
}
if(sdkAt>=0)classReadsSdk=true;
for(const[kind,idx,at]of local)sites.push([kind,idx,holder||(sdkAt>=0&&at>sdkAt)?1:sdkAt>=0?2:3]);
}
for(const[kind,idx,flag]of sites){
const slot=flag===1?1:flag===2?2:classReadsSdk?2:0;
const table=kind===0?state.methodCounts:state.typeCounts,key=kind===0?idx:`${kind}:${idx}`;
let counts=table.get(key);if(!counts)table.set(key,counts=[0,0,0]);
counts[slot]++;
if(label!==null){
let by=state.sourceCounts.get(key);if(!by)state.sourceCounts.set(key,by=new Map());
let c=by.get(label);if(!c)by.set(label,c=[0,0,0]);
c[slot]++;
}
}
await tick();
}
const framework=type=>FRAMEWORK.test(type)&&!isApp(type);
const classKnown=(type,kind=0)=>{try{return kind===0x22?runtime.allocatable(type):runtime.classResolvable(type);}catch{return true;}};
const frameworkNames=new Set();
for(const[type,cls]of runtime.classes){if(cancelled())return null;if(isApp(type))continue;for(const key of cls.methods.keys())frameworkNames.add(key.slice(0,key.indexOf('(')));await tick();}
const isFrameworkName=name=>frameworkNames.has(name);
const rejected=ref=>{
let owner=ref.owner;
if(owner[0]==='[')return null;
const appOwner=isApp(owner),key=ref.name+ref.signature,seen=new Set(),pending=[];
while(isApp(owner)&&!seen.has(owner)){
seen.add(owner);
const cls=runtime.classes.get(owner);if(!cls)return null;
if(cls.methods.has(key))return null;
pending.push(...(cls.interfaces??[]));
owner=cls.superclass;
if(!owner)return null;
}
while(pending.length){
const itf=pending.pop();if(seen.has(itf))continue;seen.add(itf);
if(isApp(itf)){const cls=runtime.classes.get(itf);if(!cls||cls.methods.has(key))return null;pending.push(...(cls.interfaces??[]));continue;}
try{if(runtime.methodAvailability({...ref,owner:itf}))return null;}catch{return null;}
}
if(!framework(owner)||(appOwner&&!isFrameworkName(ref.name)))return null;
try{return runtime.methodAvailability({...ref,owner})?null:owner;}catch{return null;}
};
const byClass=new Map();
let referenced=0,rejectedRefs=0,omitted=0,resolvedOnSubclass=0;
const entry=owner=>{let e=byClass.get(owner);if(!e)byClass.set(owner,e={methods:new Map(),sites:[0,0,0],classSites:[0,0,0],kinds:new Set(),missingClass:false,sources:new Map()});return e;};
for(const[dex,state]of perDex){
if(cancelled())return null;
for(const[idx,counts]of state.methodCounts){
await tick();
const ref=idx<dex.methods.length?dex.method(idx):null;if(!ref)continue;
referenced++;
const owner=rejected(ref);if(!owner){observe?.(ref,isApp(ref.owner)?'app':FRAMEWORK.test(ref.owner)?'ok':'non-framework',state.nonVirtual.has(idx));continue;}
if(!state.nonVirtual.has(idx)&&framework(owner)&&runtime.virtualProvider?.(owner,ref.name,ref.signature)){resolvedOnSubclass++;observe?.(ref,'on-subclass',false);continue;}
rejectedRefs++;
if(!framework(owner)){omitted++;observe?.(ref,'non-framework',state.nonVirtual.has(idx));continue;}
observe?.({...ref,owner,viaOwner:ref.owner},'gap',state.nonVirtual.has(idx));
const e=entry(owner),key=ref.name+ref.signature;
let m=e.methods.get(key);if(!m)e.methods.set(key,m={name:ref.name,signature:ref.signature,sites:[0,0,0],sources:new Map(),nonVirtual:false});
for(let k=0;k<3;k++){m.sites[k]+=counts[k];e.sites[k]+=counts[k];}
if(state.nonVirtual.has(idx))m.nonVirtual=true;
for(const[label,c]of state.sourceCounts.get(idx)??[]){const n=c[0]+c[1]+c[2];m.sources.set(label,(m.sources.get(label)??0)+n);e.sources.set(label,(e.sources.get(label)??0)+n);}
if(!classKnown(owner))e.missingClass=true;
}
for(const[key,counts]of state.typeCounts){
await tick();
const[kind,idx]=key.split(':').map(Number),type=dex.typeAt(idx);
if(!type||type[0]==='['||!framework(type)||classKnown(type,kind))continue;
const e=entry(type);e.missingClass=true;e.kinds.add({0x22:'new',0x1c:'class',0x60:'static field'}[kind]);
for(let k=0;k<3;k++)e.classSites[k]+=counts[k];
for(const[label,c]of state.sourceCounts.get(key)??[])e.sources.set(label,(e.sources.get(label)??0)+c[0]+c[1]+c[2]);
}
await tick();
}
const mark=sites=>(sites[0]?'direct':sites[2]?'unknown':'sdk');
const total=sites=>sites[0]+sites[1]+sites[2];
const classes=[...byClass].map(([type,e])=>({
name:dotted(type),missingClass:e.missingClass,kinds:[...e.kinds].sort(),
sites:total(e.sites)+total(e.classSites),methodCount:e.methods.size,
classSites:{direct:e.classSites[0],sdk:e.classSites[1],unknown:e.classSites[2]},
...(attribute?{sources:Object.fromEntries(e.sources)}:{}),
methods:[...e.methods.values()].map(m=>({name:m.name,params:parameters(m.signature),sites:total(m.sites),mark:mark(m.sites),by:{direct:m.sites[0],sdk:m.sites[1],unknown:m.sites[2]},
...(attribute?{signature:m.signature,virtual:!m.nonVirtual,sources:Object.fromEntries(m.sources)}:{})}))
.sort((a,b)=>b.sites-a.sites||a.name.localeCompare(b.name)),
})).sort((a,b)=>b.sites-a.sites||a.name.localeCompare(b.name));
const native=await nativeTable(runtime,archive,nativeLibraries);
return{
schema:1,estimate:'upper-bound',scannedClasses:appClasses.size,scannedMethods,interfaceSitesSkipped:interfaceSites,resolvedOnSubclass,referencedFrameworkMethods:referenced,rejectedMethods:rejectedRefs-omitted,
rejectedClasses:classes.filter(c=>c.missingClass).length,omittedNonFramework:omitted,classes,native,
};
}
function parameters(signature){
const out=[];let i=1;
while(signature[i]!==')'){
let start=i;while(signature[i]==='[')i++;
if(signature[i]==='L')i=signature.indexOf(';',i);
i++;out.push(simpleType(signature.slice(start,i)));
}
return out.join(', ');
}
const DESCRIBE_LIMIT=40;
async function nativeTable(runtime,archive,nativeLibraries){
const abis=nativeLibraries??{},bySoname=new Map();
for(const[abi,info]of Object.entries(abis))for(const name of info.libraries??info){if(!bySoname.has(name))bySoname.set(name,[]);bySoname.get(name).push(abi);}
const out=[];let described=0;
for(const[soname,where]of[...bySoname].sort((a,b)=>a[0].localeCompare(b[0]))){
let status=runtime.jni?.libraryStatus?.(soname)??{status:'missing'};
if(status.status==='missing'&&PROTECTED_NATIVE_LIBRARY.test(soname.replace(/^lib/,'').replace(/\.so$/,'')))status={status:'protected'};
else if(status.status==='missing'&&archive){
const abi=where.includes('arm64-v8a')?'arm64-v8a':where[0],path=`lib/${abi}/${soname}`;
try{if(archive.entries.has(path)&&isPacked(await archive.extractPrefix(path,4096)))status={status:'protected'};}catch{}
}
const entry={name:soname,abis:where.sort(),status:status.status,needs:status.needs??null};
if(archive&&status.status!=='available'&&described<DESCRIBE_LIMIT){
const abi=entry.abis.includes('arm64-v8a')?'arm64-v8a':entry.abis.find(a=>archive.entries.has(`lib/${a}/${soname}`));
if(abi){
described++;
try{entry.elf=describeNativeLibrary(await archive.extract(`lib/${abi}/${soname}`,32*1024*1024));entry.elf.abi=abi;}
catch(error){entry.elf={error:String(error.message??error).slice(0,80),abi};}
}
}
out.push(entry);
}
return out;
}
function isPacked(bytes){
if(!(bytes.length>=4&&bytes[0]===0x7f&&bytes[1]===0x45&&bytes[2]===0x4c&&bytes[3]===0x46))return true;
const counts=new Uint32Array(256);for(const b of bytes)counts[b]++;
let entropy=0;for(const c of counts)if(c){const p=c/bytes.length;entropy-=p*Math.log2(p);}
return entropy>7.5;
}
const NATIVE_LINE_MAX=420;
const sizeText=n=>n>=1048576?`${(n/1048576).toFixed(1)} MiB`:`${Math.max(1,Math.round(n/1024))} KiB`;
const HINT_KIND={provides:'seems to provide',uses:'uses',banner:'text indicates'};
function describeElf(e){
if(e.error)return`${e.size!==undefined?sizeText(e.size)+', ':''}unreadable ELF (${e.error})`;
const parts=[`${sizeText(e.size)} ${e.architecture} ${e.bits}-bit`];
if(e.noSymbols)parts.push('no dynamic symbol table');
else parts.push(`${e.exportCount} exported${e.exportSample.length?': '+e.exportSample.join(', ')+(e.exportCount>e.exportSample.length?', ...':''):''}`,`${e.importCount} imported`);
parts.push(`JNI_OnLoad ${e.jniOnLoad?'yes':'no'}`,`RegisterNatives ${e.registerNatives?'yes':'no'}`);
if(e.neededCount)parts.push(`needs ${e.needed.join(' ')}${e.neededCount>e.needed.length?` +${e.neededCount-e.needed.length}`:''}`);
if(e.hints?.length)parts.push(e.hints.map(h=>`${HINT_KIND[h.kind]} ${h.label}`).join(' / '));
return parts.join('; ');
}
const MARK={direct:'uncond.',sdk:'SDK_INT',unknown:'?'};
const STATUS={available:'available','version-gated':'version-gated',protected:'protected',missing:'missing'};
const API_GAPS_TITLE='Referenced APIs without an implementation (static estimate)';
function formatApiGapReport(report,{topClasses=20,topMethods=3,topNative=20}={}){
if(!report)return'';
const lines=[`${API_GAPS_TITLE}:`,
`Upper bound: counts call sites in the DEX (without calls through an interface, which depend on the object at run time), including code behind SDK_INT or features the app may not use; nothing was executed. Framework/JDK API names only. Marks: uncond. = no SDK_INT in the class, SDK_INT = after reading Build.VERSION.SDK_INT, ? = possible guard in another method.`,
`${report.rejectedMethods} methods and ${report.rejectedClasses} classes of the framework/JDK referenced and without an implementation, out of ${report.referencedFrameworkMethods} referenced methods (${report.scannedMethods} app methods scanned).`];
for(const c of report.classes.slice(0,topClasses)){
const detail=c.missingClass?`missing class${c.kinds.length?' ('+c.kinds.join('/')+')':''}`:`${c.methodCount} methods`;
lines.push(`- ${c.name}: ${c.sites} sites, ${detail}`);
for(const m of c.methods.slice(0,topMethods))lines.push(`    ${m.name}(${m.params}) x${m.sites} [${MARK[m.mark]}]`);
if(c.methods.length>topMethods)lines.push(`    ... +${c.methods.length-topMethods}`);
}
if(report.classes.length>topClasses)lines.push(`... +${report.classes.length-topClasses} classes`);
if(report.omittedNonFramework)lines.push(`(${report.omittedNonFramework} references outside the framework/JDK omitted)`);
const rank={protected:0,'version-gated':1,missing:2,available:3};
const libs=[...(report.native??[])].sort((x,y)=>(rank[x.status]??4)-(rank[y.status]??4)||x.name.localeCompare(y.name));
if(libs.length){
lines.push('Native libraries of the APK (state in the lab):');
for(const lib of libs.slice(0,topNative)){
const line=`- ${lib.name} [${lib.abis.join(',')}]: ${STATUS[lib.status]??lib.status}${lib.needs?` (needs ${lib.needs})`:''}${lib.elf?' | '+describeElf(lib.elf):''}`;
lines.push(line.length>NATIVE_LINE_MAX?line.slice(0,NATIVE_LINE_MAX-3)+'...':line);
}
if(libs.length>topNative)lines.push(`... +${libs.length-topNative} libraries`);
if(libs.some(l=>l.elf))lines.push('Static description read from the ELF itself (preferred ABI arm64-v8a); nothing was executed. RegisterNatives is only detectable as text in the image.');
const stubbed=libs.filter(l=>l.status==='missing').length;
if(stubbed)lines.push(`If tolerant mode replaced ${stubbed} missing native librar${stubbed>1?'ies':'y'} (STUB-LIB) and the run later fails with an error unrelated to native code, the failure may be a consequence of the replaced libraries listed above (their results are empty).`);
}
return lines.join('\n');
}
function compactApiGapReport(report,{classes=40,methods=6}={}){
return report&&{...report,classes:report.classes.slice(0,classes).map(c=>({...c,methods:c.methods.slice(0,methods)})),native:report.native.slice(0,60)};
}

}, new URL("../api-gap-scan.js?v=c69b9d5d6e0e", __base).href],
"endpoint-mocks.js": [(__e, __r, __m) => {
__def(__e, { MOCK_METHODS: () => MOCK_METHODS, MOCK_MODES: () => MOCK_MODES, MAX_MOCKS: () => MAX_MOCKS, MAX_BODY_BYTES: () => MAX_BODY_BYTES, MAX_DELAY_MS: () => MAX_DELAY_MS, MAX_HEADERS: () => MAX_HEADERS, STORAGE_PREFIX: () => STORAGE_PREFIX, EXPORT_FORMAT: () => EXPORT_FORMAT, HOST_PATTERN: () => HOST_PATTERN, IPV6: () => IPV6, newMockId: () => newMockId, applyJsonMergePatch: () => applyJsonMergePatch, defaultMock: () => defaultMock, normalizeMock: () => normalizeMock, parsePattern: () => parsePattern, sameQuery: () => sameQuery, gunzip: () => gunzip, bytesToBase64: () => bytesToBase64, validateMock: () => validateMock, mockMatches: () => mockMatches, matchEndpointMock: () => matchEndpointMock, mockServesHost: () => mockServesHost, mockLabel: () => mockLabel, applyEndpointMocks: () => applyEndpointMocks, noteMockHit: () => noteMockHit, describeEndpointMocks: () => describeEndpointMocks, endpointMockSummaryLines: () => endpointMockSummaryLines, loadMocks: () => loadMocks, saveMocks: () => saveMocks });

const { inflateRaw } = __r("inflate.js");
const { REASONS } = __r("virtual-http-socket.js");
const { utf8Length } = __r("json-tools.js");
const MOCK_METHODS=['ANY','GET','POST','PUT','PATCH','DELETE','HEAD','OPTIONS'];
const MOCK_MODES=['replace','json-patch'];
const MAX_MOCKS=50,MAX_BODY_BYTES=32*1024*1024,MAX_DELAY_MS=600000,MAX_HEADERS=64;
const STORAGE_PREFIX='apkweb-endpoint-mocks-v1:';
const EXPORT_FORMAT='apkweb-endpoint-mocks';
const TOKEN=/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const HOST_PATTERN=/^(\*|[a-z0-9]([a-z0-9-]*[a-z0-9])?)(\.(\*|[a-z0-9]([a-z0-9-]*[a-z0-9])?))*$/i;const IPV6=/^\[[0-9a-f:.]+\]$/i;
const encoder=new TextEncoder();
const decodeUtf8=bytes=>new TextDecoder('utf-8',{fatal:false}).decode(bytes);
const safeDecode=text=>{try{return decodeURIComponent(text);}catch{return text;}};
const escapeRe=text=>text.replace(/[.+?^${}()|[\]\\]/g,'\\$&');
let counter=0;
function newMockId(){
try{if(typeof globalThis.crypto?.randomUUID==='function')return'm-'+globalThis.crypto.randomUUID().slice(0,13);}catch{}
return`m-${Date.now().toString(36)}-${(++counter).toString(36)}`;
}
const isPlainObject=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
function applyJsonMergePatch(target,patch){
if(!isPlainObject(patch))return structuredClone(patch);
const out=isPlainObject(target)?structuredClone(target):{};
for(const[key,value]of Object.entries(patch)){
if(value===null)delete out[key];
else out[key]=applyJsonMergePatch(out[key],value);
}
return out;
}
function defaultMock(){
return{id:newMockId(),enabled:true,name:'',mode:'replace',method:'ANY',url:'',query:'ignore',bodyContains:'',status:200,reason:'',headers:[{name:'Content-Type',value:'application/json'}],body:'',bodyBase64:null,bodyFile:'',delayMs:0};
}
function headerRows(value){
if(Array.isArray(value))return value.slice(0,MAX_HEADERS*2).map(item=>Array.isArray(item)?{name:String(item[0]??''),value:String(item[1]??'')}:{name:String(item?.name??''),value:String(item?.value??'')});
if(value&&typeof value==='object')return Object.entries(value).slice(0,MAX_HEADERS*2).map(([name,v])=>({name,value:String(v??'')}));
return[];
}
function normalizeMock(raw){
const r=raw&&typeof raw==='object'?raw:{},text=(v,max)=>String(v??'').slice(0,max);
return{
id:typeof r.id==='string'&&/^[\w-]{1,40}$/.test(r.id)?r.id:newMockId(),
enabled:r.enabled!==false,name:text(r.name,120),mode:r.mode===undefined||r.mode==='replace'?'replace':r.mode==='json-patch'?'json-patch':text(r.mode,32),method:text(r.method??'ANY',20).trim().toUpperCase()||'ANY',url:text(r.url,4000).trim(),
query:r.query==='exact'?'exact':r.query===undefined||r.query==='ignore'?'ignore':text(r.query,20),bodyContains:text(r.bodyContains,2000),
status:r.status??200,reason:text(r.reason,200),headers:headerRows(r.headers),
body:text(r.body,MAX_BODY_BYTES+1),bodyBase64:typeof r.bodyBase64==='string'&&r.bodyBase64?r.bodyBase64.slice(0,Math.ceil(MAX_BODY_BYTES*4/3)+8):null,bodyFile:text(r.bodyFile,200),
delayMs:r.delayMs??0,bodyRef:r.bodyRef===true,
};
}
function parsePattern(input){
const raw=String(input??'').trim();
if(!raw)return{error:'Enter the URL or the path (e.g. https://api.example.com/v1/* or /v1/users/*).'};
if(/\s/.test(raw))return{error:'The URL cannot contain spaces.'};
if(raw.includes('#'))return{error:'The URL cannot have a fragment (#): it is not sent in the request.'};
let scheme=null,host=null,port=null,rest=raw;
const full=/^([a-z][a-z0-9+.-]*):\/\/([^/?]*)(.*)$/i.exec(raw);
if(full){
scheme=full[1].toLowerCase();
if(scheme!=='http'&&scheme!=='https')return{error:'Use http:// or https:// (or a path starting with / for any host).'};
const authority=/^(\[[^\]]+\]|[^:@]+)(?::(\d{1,5}))?$/.exec(full[2]);
if(!authority)return{error:'Invalid host: use a name, *.domain, an IP or host:port.'};
host=authority[1].toLowerCase();port=authority[2]===undefined?null:Number(authority[2]);
if(!(HOST_PATTERN.test(host)||IPV6.test(host)))return{error:'Invalid host: use a name, *.domain, an IP or host:port.'};
if(port!==null&&(port<1||port>65535))return{error:'Invalid port: use a number from 1 to 65535.'};
rest=full[3];
}else if(!raw.startsWith('/'))return{error:'Start with http://, https:// or / (a path on any host).'};
const mark=rest.indexOf('?'),path=(mark>=0?rest.slice(0,mark):rest)||'/',query=mark>=0?rest.slice(mark+1):null;
if(!path.startsWith('/'))return{error:'The path must start with /.'};
const segments=safeDecode(path).split('/').slice(1);
if(segments.some(segment=>segment.includes('**')&&segment!=='**'))return{error:'"**" must take a whole segment (e.g. /v1/**/details).'};
let pathSource='';
for(const segment of segments)pathSource+=segment==='**'?'(?:/[^/]*)*':'/'+(segment==='*'?'[^/]+':escapeRe(segment).replaceAll('*','[^/]*'));
const hostRe=host&&!IPV6.test(host)?new RegExp('^'+host.split('.').map(label=>label==='*'?'[^.]+':escapeRe(label)).join('\\.')+'$'):null;
return{scheme,host,port,path,query,hostRe,pathRe:new RegExp('^'+(pathSource||'/')+'$')};
}
const queryList=text=>{const out=[];for(const[name,value]of new URLSearchParams(text))out.push([name,value]);return out.sort((a,b)=>(a[0]<b[0]?-1:a[0]>b[0]?1:a[1]<b[1]?-1:a[1]>b[1]?1:0));};
function sameQuery(patternQuery,requestQuery){
const want=queryList(patternQuery??''),have=queryList(requestQuery??'');
if(want.length!==have.length)return false;
const pool=[...have];
for(const[name,value]of want){const at=pool.findIndex(([n,v])=>n===name&&(value==='*'||v===value));if(at<0)return false;pool.splice(at,1);}
return true;
}
function gunzip(bytes){
if(bytes.length<18||bytes[0]!==0x1f||bytes[1]!==0x8b||bytes[2]!==8)throw new Error('does not start with the gzip header');
const flags=bytes[3];let at=10;
if(flags&4)at+=2+(bytes[at]|(bytes[at+1]<<8));
if(flags&8){while(at<bytes.length&&bytes[at]!==0)at++;at++;}
if(flags&16){while(at<bytes.length&&bytes[at]!==0)at++;at++;}
if(flags&2)at+=2;
const end=bytes.length-8,size=(bytes[end+4]|(bytes[end+5]<<8)|(bytes[end+6]<<16)|(bytes[end+7]<<24))>>>0;
if(at>end||size>64*1024*1024)throw new Error('invalid gzip header');
const out=inflateRaw(bytes.subarray(at,end),size);
return out.length===size?out:out.subarray(0,size);
}
function base64Bytes(text){
if(typeof globalThis.atob!=='function')throw new Error('base64 unavailable');
const binary=globalThis.atob(text),out=new Uint8Array(binary.length);
for(let i=0;i<binary.length;i++)out[i]=binary.charCodeAt(i);
return out;
}
function bytesToBase64(bytes){
let binary='';for(let i=0;i<bytes.length;i+=8192)binary+=String.fromCharCode(...bytes.subarray(i,i+8192));
return globalThis.btoa(binary);
}
function validateMock(input,{checkBody=true,bodyBytes=null}={}){
const mock=normalizeMock(input),errors=[],warnings=[],error=(field,message)=>errors.push({field,message}),warn=(field,message)=>warnings.push({field,message});
if(!MOCK_MODES.includes(mock.mode))error('mode',`Invalid mode: use ${MOCK_MODES.join(' or ')}.`);
if(!MOCK_METHODS.includes(mock.method))error('method',`Invalid method: use ${MOCK_METHODS.join(', ')}.`);
const pattern=parsePattern(mock.url);if(pattern.error)error('url',pattern.error);
if(mock.query!=='ignore'&&mock.query!=='exact')error('query','Invalid query mode: use "ignore" or "exact".');
if(!pattern.error&&mock.query==='ignore'&&pattern.query)warn('query','The URL has a query, but the mode is "ignore": it is not compared.');
const statusText=String(mock.status).trim(),status=/^\d{3}$/.test(statusText)?Number(statusText):NaN;
if(!(status>=200&&status<=599))error('status','Invalid status: use a number from 200 to 599.');
if(/[\r\n]/.test(mock.reason))error('reason','The status message cannot contain a line break.');
const headers=[];
for(const[index,row]of mock.headers.entries()){
const name=row.name.trim(),value=row.value.trim();
if(!name&&!value)continue;
if(!TOKEN.test(name)){error(`header-${index}`,`Header ${index+1}: invalid name${name?` "${name.slice(0,40)}"`:' (empty)'}.`);continue;}
if(/[\r\n\0]/.test(value)){error(`header-${index}`,`Header ${name}: the value cannot contain a line break.`);continue;}
headers.push([name,value]);
}
if(headers.length>MAX_HEADERS)error('headers',`At most ${MAX_HEADERS} headers.`);
const header=name=>headers.filter(([n])=>n.toLowerCase()===name).map(([,v])=>v);
let body=new Uint8Array(0);
if(mock.bodyRef&&!mock.body&&!mock.bodyBase64)error('body','The body was kept in the browser storage (IndexedDB) and could not be read back: load it again.');
if(mock.bodyBase64){try{body=base64Bytes(mock.bodyBase64);}catch{error('body','The body file could not be read (invalid base64).');}}
else if(checkBody)body=encoder.encode(mock.body);
const bodyLength=mock.bodyBase64||checkBody?body.length:bodyBytes??utf8Length(mock.body);
if(bodyLength>MAX_BODY_BYTES)error('body',`The body is larger than ${MAX_BODY_BYTES/1048576} MiB.`);
const contentType=header('content-type')[0]??'';
let parsedPatch=null;
if(mock.mode==='json-patch'){
if(mock.bodyBase64)error('body','JSON Merge Patch requires a JSON text body, not a binary file.');
else if(checkBody){
const rawPatch=mock.body.trim()||'{}';
try{parsedPatch=JSON.parse(rawPatch);}catch(e){error('body',`JSON Merge Patch body is not valid JSON: ${String(e?.message??e).slice(0,120)}.`);}
}
}else if(checkBody&&/json/i.test(contentType)&&!mock.bodyBase64&&mock.body.trim()){
try{JSON.parse(mock.body);}catch(e){warn('body',`The body is not valid JSON (Content-Type ${contentType}): ${String(e?.message??e).slice(0,120)}. It will be sent anyway.`);}
}
if((status===204||status===304)&&bodyLength)warn('body',`${status} responses have no body: the configured body is not sent.`);
const encodings=header('content-encoding').join(',').split(',').map(v=>v.trim().toLowerCase()).filter(v=>v&&v!=='identity');
let delivered=body,decoded=false;
if(encodings.length){
if(encodings.length!==1||!['gzip','x-gzip'].includes(encodings[0]))error('headers',`Content-Encoding "${header('content-encoding').join(', ')}" is not supported in the mock: use gzip (with a real gzip body, loaded from a file) or none.`);
else{try{delivered=gunzip(body);decoded=true;}catch(e){error('body',`Content-Encoding: gzip, but the body is not valid gzip (${e?.message??e}). Load a .gz file or remove the header.`);}}
}
const lengths=header('content-length');
if(lengths.length>1)error('headers','Content-Length repetido.');
else if(lengths.length===1&&(!/^\d+$/.test(lengths[0])||Number(lengths[0])!==bodyLength))error('headers',`Content-Length (${lengths[0]}) differs from the body size (${bodyLength} bytes). Remove the header so the lab computes it.`);
const delayText=String(mock.delayMs??0).trim(),delayMs=delayText===''?0:/^\d+$/.test(delayText)?Number(delayText):NaN;
if(!(delayMs>=0&&delayMs<=MAX_DELAY_MS))error('delayMs',`Invalid delay: use 0 to ${MAX_DELAY_MS} ms.`);
if(errors.length||!checkBody)return{errors,warnings,compiled:null,mock,bodyBytes:bodyLength};
let out=decoded?headers.filter(([name])=>!['content-encoding','content-length'].includes(name.toLowerCase())):headers.slice();
if(!decoded&&!lengths.length&&status!==204&&status!==304)out=[...out,['Content-Length',String(body.length)]];
return{
errors,warnings,mock,bodyBytes:bodyLength,
compiled:{mode:mock.mode,method:mock.method,pattern,query:mock.query,bodyContains:mock.bodyContains,response:{status,reason:mock.reason.trim()||REASONS[status]||'',headers:out,body:status===204||status===304?new Uint8Array(0):delivered,delayMs,...(mock.mode==='json-patch'?{patch:parsedPatch}:{})}},
};
}
function mockMatches(compiled,request){
if(compiled.method!=='ANY'&&compiled.method!==String(request.method??'').toUpperCase())return false;
let url;try{url=new URL(request.url);}catch{return false;}
const pattern=compiled.pattern;
if(pattern.scheme&&url.protocol!==pattern.scheme+':')return false;
if(pattern.host){
if(pattern.hostRe?!pattern.hostRe.test(url.hostname.toLowerCase()):url.hostname.toLowerCase()!==pattern.host)return false;
if(pattern.port!==null&&pattern.port!==Number(url.port||(url.protocol==='https:'?443:80)))return false;
}
if(!pattern.pathRe.test(safeDecode(url.pathname)))return false;
if(compiled.query==='exact'&&!sameQuery(pattern.query??'',url.search.slice(1)))return false;
if(compiled.bodyContains){const body=request.body;if(!body?.length||!decodeUtf8(body).includes(compiled.bodyContains))return false;}
return true;
}
function matchEndpointMock(records,request){
for(const record of records??[])if(record.compiled&&mockMatches(record.compiled,request))return record;
return null;
}
function mockServesHost(records,host,port=null,{hostless=true}={}){
const name=String(host??'').toLowerCase().replace(/^\[|\]$/g,'');
for(const record of records??[]){
const pattern=record.compiled?.pattern;if(!pattern)continue;
if(record.compiled?.mode==='json-patch')continue;
if(!pattern.host){if(hostless)return true;continue;}
const hostOk=pattern.hostRe?pattern.hostRe.test(name):pattern.host.replace(/^\[|\]$/g,'')===name;
if(hostOk&&(pattern.port===null||port===null||pattern.port===Number(port)))return true;
}
return false;
}
const mockLabel=mock=>(String(mock?.name??'').trim()||`${mock?.method??'ANY'} ${mock?.url??''}`).slice(0,160);
function applyEndpointMocks(runtime,list){
const platform=runtime.platform,previous=platform.endpointMocksAll??new Map(),all=new Map(),active=[],statuses=[];
for(const raw of(Array.isArray(list)?list:[]).slice(0,MAX_MOCKS)){
const{errors,compiled,mock}=validateMock(raw);
const record=previous.get(mock.id)??all.get(mock.id)??{id:mock.id,hits:0,warned:false};
Object.assign(record,{label:mockLabel(mock),method:mock.method,url:mock.url,status:compiled?.response.status??null,compiled,enabled:mock.enabled&&!errors.length});
all.set(mock.id,record);
if(errors.length){statuses.push({id:mock.id,state:'invalid',hits:record.hits,error:errors.map(e=>e.message).join(' ')});continue;}
if(!mock.enabled){statuses.push({id:mock.id,state:'disabled',hits:record.hits});continue;}
active.push(record);statuses.push({id:mock.id,state:'active',hits:record.hits});
}
platform.endpointMocksAll=all;
platform.endpointMocks=active.length?active:null;
return statuses;
}
function noteMockHit(runtime,record,request){
const hits=++record.hits,status=record.compiled?.response.status;
if(hits===1||!record.warned){record.warned=true;runtime.record?.(`LOG W APKWebLab: endpoint mockado: ${request.method} ${request.url} -> ${status}`);}
}
function describeEndpointMocks(runtime){
return[...(runtime.platform?.endpointMocksAll?.values()??[])].map(record=>({id:record.id,label:record.label,hits:record.hits,active:!!record.enabled&&!!runtime.platform.endpointMocks?.includes(record)}));
}
function endpointMockSummaryLines(runtime){
const active=runtime.platform?.endpointMocks;if(!active?.length)return null;
const hits=active.reduce((sum,record)=>sum+record.hits,0);
const lines=[`Endpoint mocks ACTIVE: ${active.length} (${hits} ${hits===1?'request answered':'requests answered'} by the lab; those requests did not go to the network)`];
for(const record of active.slice(0,8))lines.push(`  ${record.label} -> ${record.status} (${record.hits} ${record.hits===1?'response':'responses'})`);
if(active.length>8)lines.push(`  … and ${active.length-8} more`);
return lines;
}
function loadMocks(pkg,storage=undefined){
try{
const store=storage===undefined?globalThis.localStorage:storage;
const list=JSON.parse(store?.getItem(STORAGE_PREFIX+pkg)??'[]');
return Array.isArray(list)?list.slice(0,MAX_MOCKS).map(normalizeMock):[];
}catch{return[];}
}
function saveMocks(pkg,mocks,storage=undefined){
try{const store=storage===undefined?globalThis.localStorage:storage;if(!store)return false;store.setItem(STORAGE_PREFIX+pkg,JSON.stringify(mocks.map(normalizeMock)));return true;}catch{return false;}
}

}, new URL("../endpoint-mocks.js?v=c69b9d5d6e0e", __base).href],
"method-overrides.js": [(__e, __r, __m) => {
__def(__e, { smaliTypeToJava: () => smaliTypeToJava, parseMethodSpec: () => parseMethodSpec, parseReturnValue: () => parseReturnValue, HOOK_KINDS: () => HOOK_KINDS, PAGE_OWNER: () => PAGE_OWNER, hookRegistry: () => hookRegistry, updateHooks: () => updateHooks, hookOn: () => hookOn, hookDetail: () => hookDetail, applyMethodOverrides: () => applyMethodOverrides, RUN_BODY: () => RUN_BODY, setMethodInterceptor: () => setMethodInterceptor, setMethodInterceptors: () => setMethodInterceptors, setMethodInterceptorMap: () => setMethodInterceptorMap, hookedMethodKeys: () => hookedMethodKeys, overrideHit: () => overrideHit, hookCall: () => hookCall, describeMethodOverrides: () => describeMethodOverrides, overrideSummaryLines: () => overrideSummaryLines, searchMethods: () => searchMethods, returnTypesOf: () => returnTypesOf });

const { PendingCall, BodyInvoke } = __r("interpreter.js");
const PRIMITIVES={Z:'boolean',B:'byte',S:'short',C:'char',I:'int',J:'long',F:'float',D:'double',V:'void'};
const JAVA_PRIMITIVES=Object.fromEntries(Object.entries(PRIMITIVES).map(([smali,name])=>[name,smali]));
const SIMPLE_NAME=/^(?:<init>|<clinit>|[A-Za-z_$][\w$]*)$/;
const CLASS_PATH=/^[A-Za-z_$][\w$]*(?:\/[A-Za-z_$][\w$]*)*$/;
const JAVA_CLASS=/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/;
function readSmaliType(text,at){
let i=at;while(text[i]==='[')i++;
if(i-at>255)return null;
if(text[i]==='L'){const end=text.indexOf(';',i);if(end<0||!CLASS_PATH.test(text.slice(i+1,end)))return null;return{type:text.slice(at,end+1),end:end+1};}
if(i<text.length&&'ZBSCIJFD'.includes(text[i]))return{type:text.slice(at,i+1),end:i+1};
return null;
}
function smaliParameters(text){
const out=[];let at=0;
while(at<text.length){const read=readSmaliType(text,at);if(!read||read.type==='V')return null;out.push(read.type);at=read.end;}
return out;
}
function javaTypeToSmali(name){
let dims=0,base=name.trim();while(base.endsWith('[]')){dims++;base=base.slice(0,-2).trim();}
const prim=JAVA_PRIMITIVES[base];
if(prim!==undefined)return'['.repeat(dims)+prim;
return JAVA_CLASS.test(base)?'['.repeat(dims)+'L'+base.replaceAll('.','/')+';':null;
}
function smaliTypeToJava(type){
let dims=0,base=type;while(base[0]==='['){dims++;base=base.slice(1);}
const name=base.length===1?PRIMITIVES[base]:base.slice(1,-1).replaceAll('/','.');
return name+'[]'.repeat(dims);
}
function parseMethodSpec(input){
const text=String(input??'').trim();
if(!text)return{ok:false,error:'Enter the method.'};
if(text.startsWith('L')&&text.includes('->')){
const arrow=text.indexOf('->'),owner=text.slice(0,arrow);
if(!/^L[^;\s]+;$/.test(owner)||!CLASS_PATH.test(owner.slice(1,-1)))return{ok:false,error:'Invalid class: use Lpackage/Class; before "->".'};
const open=text.indexOf('(',arrow),close=text.indexOf(')',open);
if(open<0||close<0)return{ok:false,error:'The parameter parentheses are missing: Lpkg/Class;->name(Params)Return.'};
const name=text.slice(arrow+2,open);if(!SIMPLE_NAME.test(name))return{ok:false,error:`Invalid method name: "${name}".`};
const parameters=smaliParameters(text.slice(open+1,close));if(!parameters)return{ok:false,error:'Invalid parameters: use smali types (I, Z, Ljava/lang/String;, [B...).'};
const result=text.slice(close+1),read=result==='V'?{type:'V',end:1}:readSmaliType(result,0);
if(!read||read.end!==result.length)return{ok:false,error:'Invalid return type: use a smali type (V, Z, I, Ljava/lang/String;...).'};
return finish(owner,name,parameters,result);
}
let rest=text,result=null;
const prefix=/^([\w$.]+(?:\[\])*)\s+(?=[\w$.]+\s*\()/.exec(rest);
if(prefix){result=prefix[1];rest=rest.slice(prefix[0].length);}
const suffix=/\)\s*:\s*([\w$.]+(?:\[\])*)\s*$/.exec(rest);
if(suffix){if(result!==null)return{ok:false,error:'Return type given twice.'};result=suffix[1];rest=rest.slice(0,suffix.index+1);}
const match=/^([\w$.]+)\.([\w$<>]+)\s*\(([^)]*)\)$/.exec(rest.trim());
if(!match)return{ok:false,error:'Format not recognized: use Lpkg/Class;->name(Params)Ret or package.Class.name(types).'};
const[,className,name,list]=match;if(!JAVA_CLASS.test(className)||!SIMPLE_NAME.test(name))return{ok:false,error:'Invalid class or method name.'};
const parameters=[];
for(const piece of list.split(',')){
const trimmed=piece.trim();if(!trimmed){if(list.trim())return{ok:false,error:'Empty parameter in the list.'};continue;}
const smali=javaTypeToSmali(trimmed);if(!smali||smali==='V')return{ok:false,error:`Invalid parameter type: "${trimmed}".`};
parameters.push(smali);
}
let smaliResult=null;
if(result!==null){smaliResult=javaTypeToSmali(result);if(!smaliResult)return{ok:false,error:`Invalid return type: "${result}".`};}
return finish('L'+className.replaceAll('.','/')+';',name,parameters,smaliResult);
}
function finish(owner,name,parameters,result){
return{ok:true,owner,name,parameters,result,key:result===null?null:`${owner}->${name}(${parameters.join('')})${result}`};
}
const INT_RANGES={B:[-128,127],S:[-32768,32767],C:[0,65535],I:[-2147483648,2147483647]};
const BITS=new ArrayBuffer(8),F32=new Float32Array(BITS),I32=new Int32Array(BITS),F64=new Float64Array(BITS),B64=new BigInt64Array(BITS);
function parseReturnValue(result,input){
const text=String(input??'');
if(result==='V')return{ok:true,value:undefined,display:'(void)'};
if(result==='Z'){const t=text.trim();if(t==='true')return{ok:true,value:1,display:'true'};if(t==='false')return{ok:true,value:0,display:'false'};return{ok:false,error:'boolean: use true or false.'};}
if(result in INT_RANGES){
const t=text.trim(),[lo,hi]=INT_RANGES[result],name=PRIMITIVES[result];
if(result==='C'&&/^'.'$/u.test(t)&&t.length===3)return{ok:true,value:t.charCodeAt(1),display:t};
if(!/^[+-]?\d+$/.test(t))return{ok:false,error:`${name}: use an integer between ${lo} and ${hi}.`};
const n=Number(t);if(!Number.isSafeInteger(n)||n<lo||n>hi)return{ok:false,error:`${name}: ${t} is out of range ${lo} to ${hi}.`};
return{ok:true,value:n,display:String(n)};
}
if(result==='J'){
const t=text.trim();if(!/^[+-]?\d+$/.test(t))return{ok:false,error:'long: use an integer between -9223372036854775808 and 9223372036854775807.'};
const n=BigInt(t);if(n<-(2n**63n)||n>2n**63n-1n)return{ok:false,error:`long: ${t} is out of the 64-bit range.`};
return{ok:true,value:n,display:String(n)};
}
if(result==='F'||result==='D'){
const t=text.trim(),name=PRIMITIVES[result],special={NaN:NaN,Infinity:Infinity,'+Infinity':Infinity,'-Infinity':-Infinity};
let n;if(t in special)n=special[t];else if(/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?[fFdD]?$/.test(t))n=Number(t.replace(/[fFdD]$/,''));else return{ok:false,error:`${name}: use a number (1.5, -2e3, NaN, Infinity).`};
if(result==='F'){F32[0]=n;if(Number.isFinite(n)&&!Number.isFinite(F32[0]))return{ok:false,error:'float: value out of the float range.'};return{ok:true,value:n!==n?0x7fc00000:I32[0],display:t};}
if(n!==n)return{ok:true,value:0x7ff8000000000000n,display:t};
F64[0]=n;return{ok:true,value:B64[0],display:t};
}
if(result==='Ljava/lang/String;'){
if(text.trim()==='null')return{ok:true,value:null,display:'null'};
const quoted=text.length>=2&&text.startsWith('"')&&text.endsWith('"')?text.slice(1,-1):text;
return{ok:true,value:quoted,display:JSON.stringify(quoted)};
}
if(typeof result==='string'&&(result[0]==='L'||result[0]==='[')){
if(text.trim()==='null')return{ok:true,value:null,display:'null'};
return{ok:false,error:`${smaliTypeToJava(result)}: only "null" is accepted for this reference type.`};
}
return{ok:false,error:'Unknown return type.'};
}
const HOOK_KINDS=Object.freeze(['returns','throws','observe','smali']);
const PAGE_OWNER=Object.freeze({kind:'page',id:'page',name:'Method returns'});
function hookRegistry(rt){return rt.methodHookRegistry??={seq:0,hooks:new Map()};}
function updateHooks(rt,{add=[],remove=[]}={}){
const registry=hookRegistry(rt),changed=new Set();
for(const id of remove){const hook=registry.hooks.get(id);if(hook){registry.hooks.delete(id);changed.add(hook.key);}}
for(const hook of add){registry.hooks.set(hook.id,hook);changed.add(hook.key);}
const table=new Map();for(const hook of registry.hooks.values())if(hook.active!==false)table.set(hook.key,hook);
rt.methodOverrides=table.size?table:null;
rt.methodOverrideEpoch=(rt.methodOverrideEpoch??0)+1;
if(changed.size){resetCachedSites(rt,changed);rt.onMethodHooksChanged?.();}
return changed;
}
function hookOn(rt,key){for(const hook of rt.methodHookRegistry?.hooks.values()??[])if(hook.key===key)return hook;return null;}
const ownerText=owner=>owner?.kind==='plugin'?`plugin "${owner.name}"`:'the page (Method returns)';
function hookDetail(hook){
switch(hook.kind){
case'returns':return`= ${hook.display}`;
case'throws':return`throws ${hook.throwType}${hook.message===null||hook.message===undefined?'':` "${String(hook.message).slice(0,80)}"`}`;
case'observe':return'observed';
case'smali':return`smali body (${hook.body?.units??0} code units)`;
default:return hook.kind;
}
}
function applyMethodOverrides(rt,specs){
const registry=hookRegistry(rt),previousAll=rt.methodOverridesAll??new Map(),nextAll=new Map(),statuses=[],add=[];
const previousPage=new Map();for(const hook of registry.hooks.values())if(hook.owner.kind==='page')previousPage.set(hook.key,hook);
for(const spec of Array.isArray(specs)?specs:[]){
const parsed=parseMethodSpec(spec?.method);
if(!parsed.ok){statuses.push({key:String(spec?.method??''),state:'invalid',error:parsed.error,hits:0});continue;}
if(parsed.result===null||parsed.key===null){statuses.push({key:String(spec?.method??''),state:'invalid',error:'Enter the return type (e.g. package.Class.name(int): boolean).',hits:0});continue;}
if(parsed.name==='<clinit>'){statuses.push({key:parsed.key,state:'invalid',error:'The static initializer (<clinit>) cannot be replaced.',hits:0});continue;}
const value=parseReturnValue(parsed.result,spec.value);
if(!value.ok){statuses.push({key:parsed.key,state:'invalid',error:value.error,hits:0});continue;}
const definition=rt.classes.get(parsed.owner)?.methods.get(parsed.name+parsed.key.slice(parsed.key.indexOf('(')));
const known=nextAll.get(parsed.key);if(known){statuses.push({key:parsed.key,state:'invalid',error:'Method repeated in the list.',hits:known.hits});continue;}
const other=hookOn(rt,parsed.key);if(other&&other.owner.kind!=='page'){statuses.push({key:parsed.key,state:'invalid',error:`This method is already changed by ${ownerText(other.owner)} (${other.kind}); remove that change first.`,hits:0});continue;}
const old=previousAll.get(parsed.key),same=old&&old.display===value.display&&Object.is(old.value,value.value);
const entry={key:parsed.key,result:parsed.result,value:value.value,display:value.display,enabled:spec.enabled!==false,hits:same?old.hits:0,refusedNative:!!(definition&&(definition.flags&0x100))};
nextAll.set(parsed.key,entry);
const state=entry.refusedNative?'refused':!definition?'missing':!entry.enabled?'disabled':'active';
if(entry.enabled&&!entry.refusedNative){
const was=previousPage.get(parsed.key),keep=was&&same;
const hook=keep?was:{id:`page:${parsed.key}`,key:parsed.key,kind:'returns',owner:PAGE_OWNER,result:parsed.result,value:value.value,display:value.display,hits:0,createdAt:Date.now(),framework:false};
hook.entry=entry;entry.hook=hook;if(keep)entry.hits=hook.hits;else hook.hits=entry.hits;
add.push(hook);
}
statuses.push({key:parsed.key,state,hits:entry.hits,...(state==='refused'?{error:'Native methods are not replaced: the body is the app\'s native code.'}:state==='missing'?{error:'No loaded class defines this method; nothing will be replaced until it exists.'}:{})});
}
const kept=new Set(add.filter(hook=>previousPage.get(hook.key)===hook).map(hook=>hook.id));
const remove=[...previousPage.values()].filter(hook=>!kept.has(hook.id)).map(hook=>hook.id);
for(const hook of add)if(!kept.has(hook.id))rt.record(`HOOK ${hook.id} returns ${hook.key} ${hookDetail(hook)} by ${ownerText(hook.owner)}`);
for(const id of remove){const hook=registry.hooks.get(id);if(hook&&!add.some(other=>other.id===id))rt.record(`UNHOOK ${id} ${hook.key} (${hook.hits} calls)`);}
rt.methodOverridesAll=nextAll;
updateHooks(rt,{remove:remove.filter(id=>!kept.has(id)),add:add.filter(hook=>!kept.has(hook.id))});
return statuses;
}
const RUN_BODY=Symbol('run the method body');
function setMethodInterceptor(rt,key,fn){
const map=rt.methodInterceptors??new Map();
if(fn)map.set(key,fn);else map.delete(key);
rt.methodInterceptors=map.size?map:null;
resetCachedSites(rt,new Set([key]));rt.onMethodHooksChanged?.();
}
function setMethodInterceptors(runtime,keys,fn){
const map=runtime.methodInterceptors??new Map(),changed=new Set(keys);if(!changed.size)return;
for(const key of changed)if(fn)map.set(key,fn);else map.delete(key);
runtime.methodInterceptors=map.size?map:null;
resetCachedSites(runtime,changed);runtime.onMethodHooksChanged?.();
}
function setMethodInterceptorMap(runtime,entries){
const map=runtime.methodInterceptors??new Map(),changed=new Set();
for(const[key,fn]of entries){if(fn)map.set(key,fn);else map.delete(key);changed.add(key);}
if(!changed.size)return;
runtime.methodInterceptors=map.size?map:null;
resetCachedSites(runtime,changed);runtime.onMethodHooksChanged?.();
}
function hookedMethodKeys(rt){
const keys=new Set(rt.methodOverrides?.keys()??[]);
for(const key of rt.methodInterceptors?.keys()??[])keys.add(key);
return keys;
}
function resetCachedSites(rt,keys){
for(const prog of rt.allProgs??[]){
prog.refs.forEach(site=>{
if(site===undefined||site===null||site.callee===undefined||site.poly===undefined)return;
let hit=site.callee!==null&&keys.has(site.callee.method.key);
if(!hit&&site.poly!==null)for(const entry of site.poly.values())if(keys.has(entry.callee.method.key)){hit=true;break;}
if(hit){site.callee=null;site.calleeProg=null;site.type=null;site.poly=null;}
});
}
}
function warnHit(rt,hook,hits){
if(hits!==1&&hits%100!==0)return;
rt.record(hook.owner.kind==='page'?`LOG W APKWebLab: return replaced: ${hook.key} = ${hook.display} (${hits} calls)`:`LOG W APKWebLab: app modified by ${ownerText(hook.owner)}: ${hook.key} ${hookDetail(hook)} (${hits} calls)`);
}
function overrideHit(rt,entry,definition,mode){
if(mode==='static')rt.initialize(definition.method.owner);
const hits=++entry.hits;if(entry.entry)entry.entry.hits=hits;
warnHit(rt,entry,hits);
return entry.value;
}
function hookCall(rt,hook,definition,args,mode,wantFrame){
const kind=hook.kind;
if(kind==='returns')return overrideHit(rt,hook,definition,mode);
if(mode==='static')rt.initialize(definition.method.owner);
const hits=++hook.hits;
if(kind==='observe'){
rt.recordMethod(definition.method);
const observer=rt.methodHookObserver,call=observer?observer.begin(rt,hook,definition,args,mode):null;
if(!wantFrame){
let value;try{value=rt.execute(definition.method,definition.code,args);}catch(error){if(call!==null)observer.end(rt,call,undefined,error);throw error;}
if(call!==null)observer.end(rt,call,value,null);
return value;
}
const body=new PendingCall(definition.method,definition.code,args,null);
if(call===null)return body;
return new BodyInvoke(body,value=>{observer.end(rt,call,value,null);return value;},error=>{observer.end(rt,call,undefined,error);throw error;});
}
warnHit(rt,hook,hits);
if(kind==='throws')return hook.raise(rt);
if(kind==='smali'){
const body=hook.body;rt.recordMethod(body.method);
if(args.length!==body.code.incoming)throw new Error(`smali body of ${hook.key}: ${args.length} argument words, the body takes ${body.code.incoming}`);
return wantFrame?new PendingCall(body.method,body.code,args,null):rt.execute(body.method,body.code,args);
}
throw new Error(`Unknown method change kind: ${kind}`);
}
function describeMethodOverrides(rt){
return[...(rt.methodOverridesAll?.values()??[])].map(entry=>({key:entry.key,value:entry.display,enabled:entry.enabled,hits:entry.hook?.hits??entry.hits}));
}
function overrideSummaryLines(rt){
const active=[...(rt.methodOverrides?.values()??[])];if(!active.length)return null;
const page=active.filter(hook=>hook.owner.kind==='page'),plugins=active.filter(hook=>hook.owner.kind!=='page'),lines=[];
if(page.length){
const calls=page.reduce((sum,hook)=>sum+hook.hits,0);
lines.push(`Method returns REPLACED: ${page.length} methods, ${calls} calls (debugging tool; the bodies of these methods do not run)`);
for(const hook of page.slice(0,6))lines.push(`  ${hook.key} = ${hook.display} (${hook.hits} calls)`);
if(page.length>6)lines.push(`  … and ${page.length-6} more`);
}
if(plugins.length){
const calls=plugins.reduce((sum,hook)=>sum+hook.hits,0),byKind=HOOK_KINDS.map(kind=>[kind,plugins.filter(hook=>hook.kind===kind).length]).filter(([,n])=>n).map(([kind,n])=>`${n} ${kind}`);
lines.push(`App modified by plugins: ${plugins.length} method changes (${byKind.join(', ')}), ${calls} calls (chosen by the user; listed on the page as "App modified")`);
for(const hook of plugins.slice(0,8))lines.push(`  ${hook.kind} ${hook.key} ${hook.kind==='observe'?'':hookDetail(hook)+' '}(${hook.hits} calls${hook.dropped?`, ${hook.dropped} not delivered`:''}) · ${ownerText(hook.owner)}`);
if(plugins.length>8)lines.push(`  … and ${plugins.length-8} more`);
}
return lines;
}
function searchMethods(rt,query,limit=50){
const words=String(query??'').toLowerCase().replaceAll('/','.').split(/\s+/).filter(Boolean),out=[];
if(!words.length)return out;
const boot=rt.dex.bootDexes;
for(const[owner,cls]of rt.classes){
if(boot?.has(cls.dex))continue;
const dotted=owner.slice(1,-1).replaceAll('/','.').toLowerCase();
for(const[nameSig,definition]of cls.methods){
const key=`${owner}->${nameSig}`,haystack=dotted+'.'+nameSig.toLowerCase().replaceAll('/','.');
if(!words.every(word=>haystack.includes(word)))continue;
out.push({key,owner,name:definition.method.name,signature:definition.method.signature,result:definition.method.result,abstract:!definition.code,native:!!(definition.flags&0x100)});
if(out.length>=limit)return out;
}
}
return out;
}
function returnTypesOf(rt,owner,name,parameters){
const cls=rt.classes.get(owner),prefix=`${name}(${parameters.join('')})`,out=[];
if(cls)for(const nameSig of cls.methods.keys())if(nameSig.startsWith(prefix))out.push(nameSig.slice(prefix.length));
return out;
}

}, new URL("../method-overrides.js?v=c69b9d5d6e0e", __base).href],
"intent-resolver.js": [(__e, __r, __m) => {
__def(__e, { MATCH_CATEGORY: () => MATCH_CATEGORY, MATCH_ADJUSTMENT_NORMAL: () => MATCH_ADJUSTMENT_NORMAL, NO_MATCH: () => NO_MATCH, CATEGORY_DEFAULT: () => CATEGORY_DEFAULT, ACTION_VIEW: () => ACTION_VIEW, parseUri: () => parseUri, matchGlob: () => matchGlob, matchAdvancedGlob: () => matchAdvancedGlob, matchData: () => matchData, describeFilter: () => describeFilter, matchFilter: () => matchFilter, normalizeIntentRequest: () => normalizeIntentRequest, describeIntent: () => describeIntent, resolveIntent: () => resolveIntent, resolveIntentFields: () => resolveIntentFields, unresolvedMessage: () => unresolvedMessage });

const MATCH_CATEGORY={EMPTY:0x0100000,SCHEME:0x0200000,HOST:0x0300000,PORT:0x0400000,PATH:0x0500000,TYPE:0x0600000};
const MATCH_ADJUSTMENT_NORMAL=0x8000;
const NO_MATCH={TYPE:-1,DATA:-2,ACTION:-3,CATEGORY:-4};
const CATEGORY_DEFAULT='android.intent.category.DEFAULT';
const ACTION_VIEW='android.intent.action.VIEW';
function parseUri(text){
if(typeof text!=='string'||!text.trim())return null;
const value=text.trim(),match=/^(?:([A-Za-z][A-Za-z0-9+.-]*):)?(?:\/\/([^/?#]*))?([^?#]*)(?:\?([^#]*))?(?:#(.*))?$/.exec(value);
if(!match)return null;
const[,scheme=null,authority=null,rawPath='',query=null,fragment=null]=match;
let host=null,port=-1,userInfo=null;
if(authority!==null){
let rest=authority;const at=rest.lastIndexOf('@');if(at>=0){userInfo=rest.slice(0,at);rest=rest.slice(at+1);}
const portMatch=/^(.*):(\d*)$/.exec(rest);if(portMatch&&!/^\[.*\]$/.test(rest)){rest=portMatch[1];port=portMatch[2]===''?-1:Number(portMatch[2]);}
host=rest===''?null:rest;
}
let path=rawPath;try{path=decodeURIComponent(rawPath);}catch{}
const opaque=scheme!==null&&authority===null&&rawPath!==''&&!rawPath.startsWith('/');
return{text:value,scheme:scheme===null?null:scheme.toLowerCase(),authority,userInfo,host,port,path:opaque?null:path,schemeSpecificPart:opaque?value.slice(scheme.length+1).replace(/#.*$/,''):null,query,fragment,opaque};
}
function matchGlob(pattern,text){
const np=pattern.length;if(np<=0)return text.length<=0;
let ip=0,im=0,nextChar=pattern[0];
while(ip<np&&im<text.length){
let c=nextChar;ip++;nextChar=ip<np?pattern[ip]:'\0';
let escaped=false;
if(c==='\\'){c=nextChar;escaped=true;ip++;nextChar=ip<np?pattern[ip]:'\0';}
if(nextChar==='*'){
if(!escaped&&c==='.'){
if(ip>=np-1)return true;
ip++;nextChar=pattern[ip];
if(nextChar==='\\'){ip++;nextChar=ip<np?pattern[ip]:'\0';}
do{if(text[im]===nextChar)break;im++;}while(im<text.length);
if(im===text.length)return false;
ip++;nextChar=ip<np?pattern[ip]:'\0';im++;
}else{
do{if(text[im]!==c)break;im++;}while(im<text.length);
ip++;nextChar=ip<np?pattern[ip]:'\0';
}
}else{
if(c!=='.'&&text[im]!==c)return false;
im++;
}
}
if(ip>=np&&im>=text.length)return true;
if(ip===np-2&&pattern[ip]==='.'&&pattern[ip+1]==='*')return true;
return false;
}
function matchAdvancedGlob(pattern,text){
let source='';
for(let i=0;i<pattern.length;i++){
const c=pattern[i];
if(c==='\\'){i++;if(i<pattern.length)source+=pattern[i].replace(/[.*+?^${}()|[\]\\]/g,'\\$&');}
else if(c==='['||c===']'||c==='{'||c==='}'||c==='.'||c==='*'||c==='+'||c==='?')source+=c;
else source+=c.replace(/[()|^$]/g,'\\$&');
}
try{return new RegExp(`^(?:${source})$`,'s').test(text);}catch{return false;}
}
const PATH_RULES=[['path',(rule,path)=>rule===path],['pathPrefix',(rule,path)=>path.startsWith(rule)],['pathPattern',matchGlob],['pathAdvancedPattern',matchAdvancedGlob],['pathSuffix',(rule,path)=>path.endsWith(rule)]];
function dataOf(filter){
const out={schemes:[],authorities:[],paths:[],types:[]};
for(const entry of filter.data??[]){
if(entry.scheme!==undefined)out.schemes.push(entry.scheme.toLowerCase());
if(entry.host!==undefined)out.authorities.push({host:entry.host,port:entry.port!==undefined&&/^\d+$/.test(entry.port)?Number(entry.port):-1});
for(const[kind]of PATH_RULES)if(entry[kind]!==undefined)out.paths.push({kind,rule:entry[kind]});
if(entry.mimeType!==undefined)out.types.push(entry.mimeType);
}
return out;
}
function matchAuthority(entry,uri){
let host=uri.host;if(host===null)return NO_MATCH.DATA;
const wild=entry.host.startsWith('*'),rule=wild?entry.host.slice(1):entry.host;
if(wild){if(host.length<rule.length)return NO_MATCH.DATA;host=host.slice(host.length-rule.length);}
if(host.toLowerCase()!==rule.toLowerCase())return NO_MATCH.DATA;
if(entry.port>=0)return entry.port===uri.port?MATCH_CATEGORY.PORT:NO_MATCH.DATA;
return MATCH_CATEGORY.HOST;
}
function matchMime(types,type){
if(type===null||type===undefined)return false;
const wanted=type.split(';')[0].trim().toLowerCase(),slash=wanted.indexOf('/');if(slash<0)return false;
for(const raw of types){
const have=raw.toLowerCase();
if(have===wanted)return true;
if(have==='*/*'||have==='*')return true;
if(have.endsWith('/*')&&have.slice(0,have.length-2)===wanted.slice(0,slash))return true;
}
return false;
}
function matchData(filter,type,uri){
const{schemes,authorities,paths,types}=dataOf(filter),scheme=uri?.scheme??null;
let match=MATCH_CATEGORY.EMPTY;
if(!types.length&&!schemes.length)return type==null&&uri==null?MATCH_CATEGORY.EMPTY+MATCH_ADJUSTMENT_NORMAL:NO_MATCH.DATA;
if(schemes.length){
if(!schemes.includes(scheme??''))return NO_MATCH.DATA;
match=MATCH_CATEGORY.SCHEME;
if(authorities.length){
let best=NO_MATCH.DATA;for(const entry of authorities){const value=matchAuthority(entry,uri);if(value>best)best=value;}
if(best<0)return NO_MATCH.DATA;
if(!paths.length)match=best;
else if(uri.path!==null&&paths.some(rule=>PATH_RULES.find(([kind])=>kind===rule.kind)[1](rule.rule,uri.path)))match=MATCH_CATEGORY.PATH;
else return NO_MATCH.DATA;
}else if(paths.length){
}
}else if(scheme!==null&&scheme!==''&&scheme!=='content'&&scheme!=='file')return NO_MATCH.DATA;
if(types.length){if(matchMime(types,type))match=MATCH_CATEGORY.TYPE;else return NO_MATCH.TYPE;}
else if(type!=null)return NO_MATCH.TYPE;
return match+MATCH_ADJUSTMENT_NORMAL;
}
function describeFilter(filter){
const short=name=>name.replace(/^android\.intent\.(?:action|category)\./,'');
const data=(filter.data??[]).map(entry=>{
const path=PATH_RULES.map(([kind])=>entry[kind]===undefined?'':kind==='path'?entry.path:kind==='pathPrefix'?`${entry.pathPrefix}*`:kind==='pathSuffix'?`*${entry.pathSuffix}`:`~${entry[kind]}`).join('');
return`${entry.scheme!==undefined?entry.scheme+'://':entry.host!==undefined||path?'*://':''}${entry.host??''}${entry.port?':'+entry.port:''}${path}${entry.mimeType?` type=${entry.mimeType}`:''}`.trim();
}).filter(Boolean);
return`${(filter.actions??[]).map(short).join('|')||'(no action)'} [${(filter.categories??[]).map(short).join(', ')}]${data.length?' '+data.join(' '):''}`;
}
const truthyAttr=value=>value===true||value==='true'||(typeof value==='number'&&value!==0);
const enabled=activity=>activity.enabled===undefined||activity.enabled===null||truthyAttr(activity.enabled)||activity.enabled==='true';
function matchFilter(filter,{action=null,categories=[],uri=null,type=null},{defaultOnly=true}={}){
const actions=filter.actions??[];
if(action!==null&&action!==undefined&&action!==''){if(!actions.includes(action))return{match:NO_MATCH.ACTION,reason:`action ${action} is not declared`};}
else if(!actions.length)return{match:NO_MATCH.ACTION,reason:'the filter declares no action'};
const data=matchData(filter,type,uri);
if(data<0)return{match:data,reason:data===NO_MATCH.TYPE?`MIME type ${type??'(none)'} does not match`:uri?`data ${uri.text} does not match the filter's scheme/host/path`:'the filter requires data and the Intent has none'};
const have=new Set(filter.categories??[]);
if(defaultOnly&&!have.has(CATEGORY_DEFAULT))return{match:NO_MATCH.CATEGORY,reason:'the filter lacks android.intent.category.DEFAULT'};
for(const category of categories)if(!have.has(category))return{match:NO_MATCH.CATEGORY,reason:`category ${category} is not declared`};
return{match:data,reason:null};
}
const componentOf=(packageName,text)=>{
const slash=text.indexOf('/');let pkg=packageName,cls=text;
if(slash>=0){pkg=text.slice(0,slash);cls=text.slice(slash+1);}
if(cls.startsWith('.'))cls=(pkg||packageName)+cls;else if(!cls.includes('.'))cls=`${pkg||packageName}.${cls}`;
return{packageName:pkg||packageName,className:cls};
};
function normalizeIntentRequest(input={}){
const request=input&&typeof input==='object'?input:{};
const text=value=>typeof value==='string'&&value.trim()?value.trim():null;
const extras={};
if(request.extras&&typeof request.extras==='object')for(const[key,value]of Object.entries(request.extras).slice(0,64)){
if(typeof key==='string'&&key&&(typeof value==='string'||typeof value==='boolean'||(typeof value==='number'&&Number.isFinite(value))))extras[key]=value;
else throw new TypeError(`Intent extra "${key}" must be a string, number or boolean`);
}
const categories=Array.isArray(request.category)?request.category.filter(value=>typeof value==='string'&&value.trim()).map(value=>value.trim()):typeof request.category==='string'&&request.category.trim()?[request.category.trim()]:[];
const out={action:text(request.action),data:text(request.data),type:text(request.type),category:[...new Set(categories)],extras,component:text(request.component)};
if(!out.action&&!out.data&&!out.component)throw new TypeError('Intent needs an action, data or component');
if(out.data&&!parseUri(out.data))throw new TypeError(`Malformed data URI: ${out.data}`);
return out;
}
function describeIntent(request){
const parts=[];
if(request.action)parts.push(`act=${request.action}`);
if(request.category?.length)parts.push(`cat=[${request.category.join(',')}]`);
if(request.data)parts.push(`dat=${request.data}`);
if(request.type)parts.push(`typ=${request.type}`);
if(request.component)parts.push(`cmp=${request.component}`);
return`Intent { ${parts.join(' ')} }`;
}
function resolveIntent(manifest,input){
const request=normalizeIntentRequest(input),packageName=manifest?.packageName??'',activities=manifest?.activities??[];
if(request.component){
const component=componentOf(packageName,request.component);
if(component.packageName!==packageName)return{kind:'explicit',request,matches:[],considered:[],error:`component ${request.component}: package ${component.packageName} is not this app (${packageName})`};
const activity=activities.find(value=>value.name===component.className);
if(!activity)return{kind:'explicit',request,matches:[],considered:[],error:`component ${request.component}: ${component.className} is not an Activity declared in the manifest`};
if(!enabled(activity))return{kind:'explicit',request,matches:[],considered:[],error:`component ${request.component}: ${component.className} is disabled (android:enabled="false")`};
return{kind:'explicit',request,matches:[{activity:activity.name,filter:null,filterText:null,match:null,priority:0}],considered:[]};
}
return{kind:'implicit',request,...resolveIntentFields(manifest,{action:request.action,data:request.data,type:request.type,categories:request.category})};
}
function resolveIntentFields(manifest,{action=null,data=null,type=null,categories=[],package:wanted=null}={},{defaultOnly=true}={}){
const packageName=manifest?.packageName??'',activities=manifest?.activities??[];
if(wanted&&wanted!==packageName)return{matches:[],considered:[{activity:wanted,filter:null,reason:`the Intent is restricted to package ${wanted}, which is not installed`}]};
const uri=data?parseUri(data):null,query={action:action||null,categories:categories??[],uri,type:type||null};
const matches=[],considered=[];let order=0;
for(const activity of activities){
if(!enabled(activity)){considered.push({activity:activity.name,filter:null,reason:'the Activity is disabled'});continue;}
for(const filter of activity.filters??[]){
const outcome=matchFilter(filter,query,{defaultOnly});
if(outcome.match>=0)matches.push({activity:activity.name,filter:describeFilter(filter),filterText:describeFilter(filter),match:outcome.match,priority:filter.priority|0,order:order++});
else considered.push({activity:activity.name,filter:describeFilter(filter),reason:outcome.reason});
}
if(!(activity.filters??[]).length)considered.push({activity:activity.name,filter:null,reason:'the Activity declares no intent filter (reachable only with an explicit component)'});
}
matches.sort((a,b)=>b.priority-a.priority||b.match-a.match||a.order-b.order);
const unique=[];for(const entry of matches)if(!unique.some(value=>value.activity===entry.activity))unique.push(entry);
return{matches:unique,considered};
}
function unresolvedMessage(resolution){
if(resolution.error)return`Activity not started: ${resolution.error}`;
const considered=resolution.considered??[],head=`Activity not started, unable to resolve ${describeIntent(resolution.request)}`;
if(!considered.length)return`${head}: the manifest declares no Activity`;
const noFilter=considered.filter(entry=>!entry.filter),otherAction=considered.filter(entry=>entry.filter&&/^action .* is not declared$|^the filter declares no action$/.test(entry.reason??'')),close=considered.filter(entry=>entry.filter&&!otherAction.includes(entry));
const rows=close.slice(0,12).map(entry=>`  ${entry.activity} [${entry.filter}]: ${entry.reason}`),rest=[];
if(close.length>12)rest.push(`${close.length-12} more filter(s) with this action`);
if(otherAction.length)rest.push(`${otherAction.length} filter(s) declare another action`);
if(noFilter.length)rest.push(`${noFilter.length} Activit${noFilter.length===1?'y has':'ies have'} no filter or are disabled`);
return`${head}. ${close.length?`Filters with this action that did not match:\n${rows.join('\n')}`:'No filter declares this action.'}${rest.length?`\n  (${rest.join('; ')})`:''}`;
}

}, new URL("../intent-resolver.js?v=c69b9d5d6e0e", __base).href],
"deep-link-panel.js": [(__e, __r, __m) => {
__def(__e, { DEFAULT_ACTION: () => DEFAULT_ACTION, buildDeepLinkRequest: () => buildDeepLinkRequest, describeDeepLink: () => describeDeepLink });

const DEFAULT_ACTION='android.intent.action.VIEW';
const text=value=>typeof value==='string'?value.trim():'';
const implicitByAction=(act,type)=>!!text(type)||(!!act&&act!==DEFAULT_ACTION);
function buildDeepLinkRequest({link='',action=DEFAULT_ACTION,component='',type=''}={}){
const data=text(link),cmp=text(component),act=text(action);
if(!data&&!cmp&&!implicitByAction(act,type))throw new Error('Enter a link (myapp://path or https://host/path), a component or an action other than VIEW (implicit Intent, such as SEND with a type).');
if(data&&!/^[A-Za-z][A-Za-z0-9+.-]*:\S*$/.test(data))throw new Error(`"${data}" is not a URI with a scheme. Example: myapp://path?id=1 or https://example.com/p/1.`);
if(cmp&&!/^(?:[\w.$]+\/)?[\w.$]+$/.test(cmp))throw new Error(`Invalid component: "${cmp}". Use package/.Activity or package/package.Activity.`);
const request={};
if(act)request.action=act;
if(data)request.data=data;
if(cmp)request.component=cmp;
return request;
}
const shortName=name=>String(name??'').split('.').pop();
function describeDeepLink(outcome){
if(!outcome)return{state:'error',message:'The Worker did not answer the link.',detail:''};
if(!outcome.ok)return{state:'error',message:outcome.error||'No Activity resolves this link.',detail:''};
const lead=outcome.launched?'App started with this Intent':'Activity started';
const alternatives=outcome.alternatives?.length?`Also matching: ${outcome.alternatives.map(entry=>shortName(entry.activity)).join(', ')} (the first one is used).`:'';
return{state:'ok',message:`${lead}: ${shortName(outcome.activity)}`,detail:[outcome.filter?`Filter: ${outcome.filter}`:'Explicit component',alternatives].filter(Boolean).join('\n')};
}

}, new URL("../deep-link-panel.js?v=c69b9d5d6e0e", __base).href],
"compose-inspector-panel.js": [(__e, __r, __m) => {
__def(__e, { MAX_COMPOSABLE_ROWS: () => MAX_COMPOSABLE_ROWS, BLINK_MS: () => BLINK_MS, MAX_BLINKS: () => MAX_BLINKS, flattenViews: () => flattenViews, semanticsName: () => semanticsName, buildLayoutBoundsElements: () => buildLayoutBoundsElements, recompositionBadge: () => recompositionBadge, recompositionTotal: () => recompositionTotal, causeText: () => causeText, sortComposables: () => sortComposables, elementOfComposable: () => elementOfComposable, REVIEW_NOTE: () => REVIEW_NOTE, buildElements: () => buildElements, screenKind: () => screenKind, SCREEN_KINDS: () => SCREEN_KINDS, formatBounds: () => formatBounds, cropProblem: () => cropProblem, cropRect: () => cropRect, fit: () => fit, matchesElement: () => matchesElement, exportJSON: () => exportJSON, detailRows: () => detailRows, createComposeInspectorPanel: () => createComposeInspectorPanel });

const { LAYOUT_BOUNDS_COLORS } = __r("layout-bounds.js");
const NO_RASTER='the displayed frame has no content raster for this element';
const DETAIL_W=360,DETAIL_H=260;
const COUNT_KEY='apkweb.layout.countRecompositions';
const MAX_COMPOSABLE_ROWS=300;
const BLINK_MS=700,MAX_BLINKS=48;
const NAME_SOURCES={composable:'composable name (source information from the slot table)',semantics:'semantics (Role, text or action of the node)',layout:'measure policy class and modifiers (no composable name in the APK)',view:'View class'};
const round=value=>Math.round(value*100)/100;
const simple=type=>{const name=String(type??'').replace(/^L|;$/g,'').replaceAll('/','.');return name.slice(name.lastIndexOf('.')+1)||name;};
const sizeOf=b=>b?{width:round(b.right-b.left),height:round(b.bottom-b.top)}:{width:0,height:0};
function flattenViews(snapshot){
const out=[];
const visit=(view,parent,depth,offset,raster,shown)=>{
if(!view||typeof view!=='object'||out.length>=4096||depth>96)return;
const b=view.laidOut&&view.bounds?view.bounds:null,own=b?{x:offset.x+b.left,y:offset.y+b.top}:offset;
const visible=shown&&view.visibility!==4&&view.visibility!==8,hasRaster=!!view.contentRaster;
const base=hasRaster?{hostId:view.id,x:own.x,y:own.y}:raster;
const local=b&&base?{left:round(own.x-base.x),top:round(own.y-base.y),right:round(own.x-base.x+b.right-b.left),bottom:round(own.y-base.y+b.bottom-b.top)}:null;
out.push({id:view.id,parentId:parent?.id??null,depth,type:view.type??null,kind:view.kind??null,text:typeof view.text==='string'?view.text:null,contentDescription:view.contentDescription??null,
androidId:view.androidId??null,resourceName:typeof view.resourceName==='string'?view.resourceName:null,visibility:view.visibility??0,visible,clickable:!!(view.hasClickListener??view.clickable),compose:/AndroidComposeView;$/.test(String(view.type??'')),
window:view.windowSurface?{id:view.windowSurface.id,kind:view.windowSurface.kind??null,modal:!!view.windowSurface.modal}:null,
bounds:b?{left:round(own.x),top:round(own.y),right:round(own.x+b.right-b.left),bottom:round(own.y+b.bottom-b.top)}:null,
rasterHostId:base?.hostId??null,rasterBounds:local});
for(const child of view.children??[])visit(child,view,depth+1,own,base,visible);
};
for(const root of snapshot?.views??[])visit(root,null,0,{x:root.windowSurface?.x??0,y:root.windowSurface?.y??0},null,root.windowSurface?.visible!==false);
return out;
}
function semanticsName(node){
const text=[...(node.texts??[]),...(node.contentDescriptions??[])].find(value=>typeof value==='string'&&value.trim()),short=value=>value.length>40?value.slice(0,39)+'…':value;
const actions=new Set((node.actions??[]).map(action=>action.name??action)),tag=node.testTag?` #${node.testTag}`:'';
if(node.role)return`${node.role}${text?` "${short(text)}"`:''}${tag}`;
if(actions.has('SetText'))return`Text field${node.editableText?` "${short(node.editableText)}"`:''}${tag}`;
if(text)return`Text "${short(text)}"${tag}`;
if(actions.has('OnClick'))return`Clickable${tag}`;
return node.testTag?`#${node.testTag}`:`Semantic node ${node.nodeId}`;
}
function buildLayoutBoundsElements(inspection,snapshot){
const density=inspection?.density??snapshot?.density??null,list=[],views=flattenViews(snapshot),viewById=new Map(views.map(view=>[String(view.id),view]));
const inspected=new Map();for(const owner of inspection?.owners??[])for(const node of owner.nodes??[]){const key=`${owner.ownerViewId}:${node.semanticsId}`,had=inspected.get(key);if(!had||(had.nameSource!=='composable'&&node.nameSource==='composable'))inspected.set(key,{...node,window:owner.window});}
for(const owner of snapshot?.composeSemantics?.owners??[]){
const ownerView=viewById.get(String(owner.ownerViewId));if(!ownerView?.bounds||owner.attached===false)continue;
const hostSize=sizeOf(ownerView.bounds);
for(const node of owner.nodes??[]){
const r=node.boundsInRoot;if(!r||node.invisibleToUser||node.placed===false||!(r.right>r.left&&r.bottom>r.top))continue;
const match=inspected.get(`${owner.ownerViewId}:${node.nodeId}`),semantics={texts:node.texts??[],editableText:node.editableText??null,role:node.role??null,testTag:node.testTag??null,contentDescriptions:node.contentDescriptions??[],
actions:(node.actions??[]).map(action=>action.name??action),enabled:!node.disabled,focused:node.focused??null,selected:node.selected??null,toggleState:node.toggleState??null,textSelection:node.textSelection??null};
const named=match&&(match.nameSource==='composable'||match.nameSource==='semantics'),fromSemantics=semanticsName(node),bare=fromSemantics.startsWith('Semantic node ');
const name=named?match.name:bare&&match?match.name:fromSemantics,nameSource=named?match.nameSource:bare&&match?match.nameSource:'semantics';
list.push({key:`c:${owner.ownerViewId}:${node.nodeId}`,kind:'compose',name,nameSource,id:node.nodeId,ownerViewId:owner.ownerViewId,
parentName:null,depth:match?.depth??0,childCount:match?.childCount??0,hostId:owner.ownerViewId,hostSize,cropBounds:r,bounds:match?.bounds??r,visibleBounds:r,windowBounds:shift(r,ownerView.bounds),
placed:true,attached:true,zIndex:match?.zIndex??null,measurePolicy:match?.measurePolicy??null,modifiers:match?.modifiers??[],semantics,calls:match?.calls??[],window:match?.window??ownerView.window,density,layoutBounds:true,...recompositionOf(inspection,match)});
}
}
for(const element of viewElements(views,viewById,density))if(element.bounds&&element.placed)list.push({...element,layoutBounds:true});
return list;
}
const recompositionOf=(inspection,node)=>inspection?.recompositions?.counting?{recomposition:node?.recomposition??{available:false,reason:'this element has no LayoutNode in the inspection'}}:{};
const plural=(n,one,many=one+'s')=>`${n} ${n===1?one:many}`;
function recompositionBadge(recomposition){
if(!recomposition?.available)return null;const{recompositions:n,skips}=recomposition;
return{text:`↻ ${n}${skips?` · skip ${skips}`:''}`,title:`${plural(n,'recomposition')}, ${plural(skips,'skip')}${recomposition.shared?' (of the restart group above it, which emits this element)':''}`,zero:n===0};
}
function recompositionTotal(status,on=true){
if(!on)return'not counting';if(!status)return'counting…';
if(!status.counting)return`not available: ${status.reason??'counting is off'}`;
return`Total: ${plural(status.total,'recomposition')} · ${plural(status.skips,'skip')}${status.unjoined?` · ${status.unjoined} in composables with no element of their own on the screen`:''}${status.review?` · ${plural(status.review,'composable')} to review`:''}${status.note?` · ${status.note}`:''}${status.evidence?` · ${status.evidence}`:''}`;
}
const recompositionRows=recomposition=>{
if(!recomposition)return[];
if(!recomposition.available)return[['Recompositions',`not available: ${recomposition.reason}`]];
const rows=[['Composable',recomposition.label?`${recomposition.label}${recomposition.composable?.obfuscated?' (obfuscated name)':''}`:'not known yet: it is named when it is composed while counting'],['Recompositions',`${recomposition.recompositions}${recomposition.shared?' (of the restart group above it: this element has none of its own)':''}`],['Skips',String(recomposition.skips)]];
if(recomposition.groups?.length>1)rows.push(['Restart groups',`${recomposition.groups.length}, outermost first: ${recomposition.groups.map(group=>`${group.composable?`${group.composable.name} `:''}${group.recompositions}${group.skips?` (skip ${group.skips})`:''}`).join(' › ')}`]);
return rows;
};
const causeText=row=>[['needed',row.needed],['likely avoidable',row.avoidable],['unnecessary',row.unnecessary],['unknown',row.unknown]].filter(([,n])=>n>0).map(([label,n])=>`${label} ${n}`).join(' · ')||'—';
const SORTS={name:(a,b)=>a.name.localeCompare(b.name),recompositions:(a,b)=>b.recompositions-a.recompositions,skips:(a,b)=>b.skips-a.skips,instances:(a,b)=>b.instances-a.instances,review:(a,b)=>(b.review.length>0)-(a.review.length>0)||(b.unnecessary+b.avoidable)-(a.unnecessary+a.avoidable)};
function sortComposables(rows,sort='recompositions',filter=''){
const words=String(filter).toLowerCase().split(/\s+/).filter(Boolean),text=row=>[row.name,row.declaredIn,row.detail,...row.reasons.map(item=>item.reason)].join('\n').toLowerCase();
return rows.filter(row=>words.every(word=>text(row).includes(word))).sort((a,b)=>SORTS[sort](a,b)||SORTS.recompositions(a,b)||SORTS.skips(a,b)||(a.key<b.key?-1:1));
}
const elementOfComposable=(element,key)=>element.kind==='compose'&&!!element.recomposition?.available&&(element.recomposition.composable?.key===key||(element.recomposition.groups??[]).some(group=>group.composable?.key===key));
const REVIEW_NOTE='An indication of what to analyse, not a verdict: "unnecessary" ran with the same inputs and nothing it reads changed, "likely avoidable" ran because an input is a new instance with the same content, "unknown" lacks evidence. Needs review: 3 or more of those two, at least half of the ones with a known cause. Frequent: 10 in one second, or 2 in one frame, of one instance.';
const viewElements=(views,viewById,density)=>views.map(view=>{
const label=view.text||view.contentDescription;
return{key:`v:${view.id}`,kind:'view',name:`${simple(view.type)}${view.resourceName?` #${view.resourceName}`:''}${label?` "${label.length>40?label.slice(0,39)+'…':label}"`:''}`,nameSource:'view',id:view.id,parentName:view.parentId!==null?simple(viewById.get(String(view.parentId))?.type):null,
depth:view.depth,hostId:view.rasterHostId,hostSize:view.rasterHostId===null?null:sizeOf(viewById.get(String(view.rasterHostId))?.bounds),cropBounds:view.rasterBounds,bounds:view.bounds,visibleBounds:view.bounds,windowBounds:view.bounds,placed:view.visible,
zIndex:null,type:view.type,viewKind:view.kind,text:view.text,contentDescription:view.contentDescription,androidId:view.androidId,resourceName:view.resourceName??null,visibility:view.visibility,clickable:view.clickable,compose:view.compose,window:view.window,density};
});
function buildElements(inspection,snapshot,{mode='tree'}={}){
if(mode==='layout')return buildLayoutBoundsElements(inspection,snapshot);
const density=inspection?.density??snapshot?.density??null,list=[],views=flattenViews(snapshot),viewById=new Map(views.map(view=>[String(view.id),view]));
const owners=new Map((inspection?.owners??[]).map(owner=>[String(owner.ownerViewId),owner]));
const nodesOf=(owner,base)=>{
const ownerView=viewById.get(String(owner.ownerViewId)),names=new Map(owner.nodes.map(node=>[node.id,node.name]));
for(const node of owner.nodes){
list.push({key:`c:${node.id}`,kind:'compose',name:node.name,nameSource:node.nameSource,id:node.semanticsId,ownerViewId:owner.ownerViewId,parentName:node.parentId?names.get(node.parentId)??null:null,
depth:base+node.depth,childCount:node.childCount,hostId:owner.ownerViewId,hostSize:{width:owner.width,height:owner.height},cropBounds:node.visibleBounds,bounds:node.bounds,visibleBounds:node.visibleBounds,
windowBounds:node.boundsInWindow??(ownerView?.bounds&&node.visibleBounds?shift(node.visibleBounds,ownerView.bounds):null),placed:node.placed,attached:node.attached,zIndex:node.zIndex,
measurePolicy:node.measurePolicy,modifiers:node.modifiers??[],semantics:node.semantics,calls:node.calls??[],window:owner.window,density,...recompositionOf(inspection,node)});
}
};
for(const element of viewElements(views,viewById,density)){
list.push(element);
const owner=owners.get(String(element.id));if(owner){owners.delete(String(element.id));nodesOf(owner,element.depth+1);}
}
for(const owner of owners.values())nodesOf(owner,0);
return list;
}
function screenKind(snapshot){
const views=flattenViews(snapshot);if(!views.length)return'empty';
const byId=new Map(views.map(view=>[String(view.id),view])),hosts=views.filter(view=>view.compose);if(!hosts.length)return'xml';
const containers=new Set(),inside=new Set();
for(const host of hosts)for(let at=byId.get(String(host.parentId));at;at=byId.get(String(at.parentId)))containers.add(String(at.id));
for(const view of views)for(let at=view;at;at=byId.get(String(at.parentId)))if(at.compose){inside.add(String(view.id));break;}
return views.some(view=>!containers.has(String(view.id))&&!inside.has(String(view.id))&&view.visible&&view.bounds)?'mixed':'compose';
}
const SCREEN_KINDS={xml:'XML Views',compose:'Compose',mixed:'XML Views + Compose',empty:'no View'};
const shift=(b,origin)=>({left:round(b.left+origin.left),top:round(b.top+origin.top),right:round(b.right+origin.left),bottom:round(b.bottom+origin.top)});
function formatBounds(b,density=null){
if(!b)return'no bounds';
const{width,height}=sizeOf(b),px=`${round(b.left)}, ${round(b.top)} · ${width} × ${height} px`;
return density>0?`${px} · ${round(width/density)} × ${round(height/density)} dp`:px;
}
function cropProblem(element,hostSize=element.hostSize){
if(element.kind==='compose'&&!element.attached)return'detached node (not in the tree)';
if(element.kind==='compose'&&!element.placed)return'not placed (isPlaced = false)';
if(element.kind==='view'&&!element.placed)return'invisible View (visibility GONE/INVISIBLE)';
if(element.hostId===null||element.hostId===undefined)return'no content raster (View drawn by the page DOM)';
const b=element.cropBounds;if(!b)return'no bounds';
const{width,height}=sizeOf(b);if(!(width>0&&height>0))return'zero size (or fully clipped by its parents)';
if(hostSize&&(b.right<=0||b.bottom<=0||b.left>=hostSize.width||b.top>=hostSize.height))return'outside the visible area';
return null;
}
function cropRect(bounds,hostSize,frameSize){
if(!bounds||!(hostSize?.width>0)||!(hostSize?.height>0)||!(frameSize?.width>0)||!(frameSize?.height>0))return null;
const kx=frameSize.width/hostSize.width,ky=frameSize.height/hostSize.height;
const left=Math.max(0,Math.floor(bounds.left*kx)),top=Math.max(0,Math.floor(bounds.top*ky)),right=Math.min(frameSize.width,Math.ceil(bounds.right*kx)),bottom=Math.min(frameSize.height,Math.ceil(bounds.bottom*ky));
return right>left&&bottom>top?{sx:left,sy:top,sw:right-left,sh:bottom-top}:null;
}
const fit=(w,h,maxW,maxH)=>{const k=Math.min(1,maxW/w,maxH/h);return{width:Math.max(1,Math.round(w*k)),height:Math.max(1,Math.round(h*k))};};
function matchesElement(element,text){
const words=String(text??'').toLowerCase().split(/\s+/).filter(Boolean);if(!words.length)return true;
const s=element.semantics,hay=[element.name,element.measurePolicy,element.type,element.text,element.contentDescription,element.kind,...(element.modifiers??[]).flatMap(m=>[m.label,m.className]),
...(s?[...(s.texts??[]),s.editableText,s.testTag,s.role,...(s.contentDescriptions??[]),...(s.actions??[])]:[]),...(element.calls??[]),element.recomposition?.label].filter(Boolean).join('\n').toLowerCase();
return words.every(word=>hay.includes(word));
}
function exportJSON(capture){
return JSON.stringify({capturedAt:capture?.capturedAt??null,activityName:capture?.inspection?.activityName??capture?.snapshot?.activityName??null,fullDensity:capture?.fullDensity??null,
compose:capture?.inspection??null,views:flattenViews(capture?.snapshot)},null,2);
}
function detailRows(element){
const rows=[['Name',element.name],['Name source',NAME_SOURCES[element.nameSource]??element.nameSource]];
if(element.calls?.length)rows.push(['Calls',element.calls.join(' › ')]);
rows.push([element.kind==='compose'?'Id (semanticsId)':'View id',String(element.id)],['Depth',`${element.depth}${element.parentName?` · parent: ${element.parentName}`:''}`]);
rows.push(...recompositionRows(element.recomposition));
if(element.kind==='compose'){
rows.push(['In the window (visible)',formatBounds(element.windowBounds,element.density)],['In the AndroidComposeView',formatBounds(element.bounds,element.density)]);
if(element.visibleBounds&&element.bounds&&JSON.stringify(element.visibleBounds)!==JSON.stringify(element.bounds))rows.push(['Clipped by parents',formatBounds(element.visibleBounds,element.density)]);
rows.push(['z-index',String(element.zIndex)],['Placed',element.placed?'yes (isPlaced)':'no'],['Children',String(element.childCount)],['Measure policy',element.measurePolicy??'—'],
['Modifiers',element.modifiers.length?element.modifiers.map(m=>m.label===simple(m.className)?m.label:`${m.label} (${simple(m.className)})`).join(', '):'—']);
const s=element.semantics;
if(s){
if(s.texts?.length)rows.push(['Text',s.texts.join(' · ')]);
if(s.editableText!==null&&s.editableText!==undefined)rows.push(['Editable text',s.editableText]);
if(s.role)rows.push(['Role',s.role]);
if(s.testTag)rows.push(['testTag',s.testTag]);
if(s.contentDescriptions?.length)rows.push(['contentDescription',s.contentDescriptions.join(' · ')]);
rows.push(['Actions',s.actions?.length?s.actions.join(', '):'—'],['Enabled',s.enabled?'yes':'no']);
if(s.focused!==null&&s.focused!==undefined)rows.push(['Focused',s.focused?'yes':'no']);
if(s.selected!==null&&s.selected!==undefined)rows.push(['Selected',s.selected?'yes':'no']);
if(s.toggleState)rows.push(['State',s.toggleState]);
if(Array.isArray(s.textSelection))rows.push(['Selection',s.textSelection.join('–')]);
}else rows.push(['Semantics','none on this node']);
}else{
rows.push(['Class',String(element.type??'').replace(/^L|;$/g,'').replaceAll('/','.')]);
if(element.androidId>0)rows.push(['Resource id',element.resourceName?`@id/${element.resourceName} (0x${(element.androidId>>>0).toString(16)})`:`0x${(element.androidId>>>0).toString(16)}`]);
rows.push(['Renderer type',element.viewKind??'—'],['In the window',formatBounds(element.windowBounds,element.density)]);
if(element.text)rows.push(['Text',element.text]);
if(element.contentDescription)rows.push(['contentDescription',element.contentDescription]);
rows.push(['Visible',element.placed?'yes':`no (visibility ${element.visibility})`],['Clickable',element.clickable?'yes':'no']);
if(element.compose)rows.push(['Compose','hosts a composition: its LayoutNodes are listed under it']);
}
if(element.window&&element.window.id!==null)rows.push(['Window',`${element.window.kind??'window'} ${element.window.id}${element.window.modal?' · modal':''}`]);
const problem=cropProblem(element);rows.push(['Crop',element.kind==='view'&&element.placed&&(element.hostId===null||element.hostId===undefined)?'built from the page\'s element of this View (drawn by the page DOM)':problem?`no crop: ${problem}`:'cut from the frame shown by the page']);
return rows;
}
function createComposeInspectorPanel({root,inspect,getSnapshot=()=>null,getHost=()=>null,getScreen=()=>null,copyText=text=>navigator.clipboard.writeText(text),fullDensityWaitMs=2000,domImage=null,resourceNames=null,recompositions=null,blinkMs=BLINK_MS,storage=(()=>{try{return globalThis.localStorage??null;}catch{return null;}})()}={}){
const q=selector=>root.querySelector(selector),body=q('.ci-body'),count=q('.ci-count'),captureButton=q('.ci-capture'),follow=q('.ci-follow'),filterInput=q('.ci-filter'),copyButton=q('.ci-copy');
const el=(tag,className='',text=null)=>{const node=document.createElement(tag);if(className)node.className=className;if(text!==null)node.textContent=text;return node;};
let treeToggle=q('.ci-tree');
if(!treeToggle&&follow?.parentElement?.parentElement){const label=document.createElement('label');label.className='logcat-auto';label.title='Shows every LayoutNode of the Compose tree, not only the boxes of \'Show layout bounds\'';treeToggle=document.createElement('input');treeToggle.type='checkbox';treeToggle.className='ci-tree';label.append(treeToggle,' Full tree');follow.parentElement.after(label);}
if(treeToggle)treeToggle.checked=true;
if(follow)follow.checked=true;
const mode=()=>treeToggle&&!treeToggle.checked?'layout':'tree';
const S={capture:null,elements:[],visible:[],selected:null,frames:new Map(),thumbs:[],highlight:null,token:0,waiters:[],followKey:null,followTimer:null,busy:false,recomposition:null,blinks:new Map(),rowBlinks:new Map(),composables:new Map(),composable:null,marks:[],sort:'recompositions',orderedAt:0,table:null};
const countToggle=q('.ci-recompose'),totalLine=q('.ci-recompose-total'),resetCounts=q('.ci-recompose-reset');
if(countToggle){try{countToggle.checked=storage?.getItem(COUNT_KEY)==='1';}catch{countToggle.checked=false;}}
const counting=()=>!!recompositions&&root.open&&!!countToggle?.checked;
const setCount=text=>{count.textContent=text;};
setCount('closed');
const navigationKey=snapshot=>{
if(!snapshot)return null;const owner=snapshot.composeSemantics?.owners?.[0];
return`${snapshot.activityName??''}|${JSON.stringify(snapshot.navigation??null).slice(0,400)}|${(owner?.nodes??[]).slice(0,24).map(node=>node.nodeId).join(',')}`;
};
const syncJSON=()=>{if(S.capture?.inspection?.recompositions?.counting)S.capture.inspection.recompositions={...S.recomposition,composables:sortComposables([...S.composables.values()])};};
const showTotal=()=>{const text=counting()?recompositionTotal(S.recomposition):'not counting';if(totalLine&&totalLine.textContent!==text)totalLine.textContent=text;if(resetCounts)resetCounts.disabled=!(counting()&&S.recomposition?.counting);};
const syncCounting=async()=>{
if(!recompositions)return;
const on=counting(),status=await recompositions.sync(on);
if(on!==counting())return;
if(!on){S.recomposition=null;S.composables.clear();clearBlinks();}else if(status)S.recomposition=status;
showTotal();
};
const clearBlinks=()=>{for(const{mark,timer}of S.blinks.values()){clearTimeout(timer);mark.remove();}S.blinks.clear();for(const{row,timer}of S.rowBlinks.values()){clearTimeout(timer);row.classList.remove('ci-row-blink');}S.rowBlinks.clear();};
const blinkRow=(key,row)=>{
const old=S.rowBlinks.get(key);if(old){clearTimeout(old.timer);old.row.classList.remove('ci-row-blink');void row.offsetWidth;}
row.style.setProperty?.('--ci-blink-ms',`${blinkMs}ms`);row.classList.add('ci-row-blink');
const entry={row,timer:setTimeout(()=>{row.classList.remove('ci-row-blink');if(S.rowBlinks.get(key)===entry)S.rowBlinks.delete(key);},blinkMs)};entry.timer?.unref?.();S.rowBlinks.set(key,entry);
};
const blink=(key,box)=>{
const old=S.blinks.get(key);if(old){clearTimeout(old.timer);old.mark.remove();S.blinks.delete(key);}
if(S.blinks.size>=MAX_BLINKS){const[first,entry]=S.blinks.entries().next().value;clearTimeout(entry.timer);entry.mark.remove();S.blinks.delete(first);}
const mark=el('div','ci-blink');mark.setAttribute('aria-hidden','true');mark.style.cssText=`left:${box.left}px;top:${box.top}px;width:${box.width}px;height:${box.height}px`;mark.style.animationDuration=`${blinkMs}ms`;
const entry={mark,timer:setTimeout(()=>{mark.remove();if(S.blinks.get(key)===entry)S.blinks.delete(key);},blinkMs)};entry.timer?.unref?.();
S.blinks.set(key,entry);getScreen()?.append(mark);
};
const setBadge=(row,element)=>{
const label=element.recomposition?.label??null,chip=row.querySelector('.ci-composable');
if(!label)chip?.remove();else{const node=chip??el('span','ci-composable'),text=element.recomposition.shared?`in ${label}`:label;if(node.textContent!==text)node.textContent=text;node.classList.toggle('shared',!!element.recomposition.shared);node.title=`${text}${element.recomposition.composable?.obfuscated?' (obfuscated name)':''}: the composable this element belongs to`;if(!chip)row.prepend(node);}
const badge=recompositionBadge(element.recomposition),at=row.querySelector('.ci-recount');
if(!badge){at?.remove();return;}
const node=at??el('span','ci-recount');node.textContent=badge.text;node.title=badge.title;node.setAttribute('aria-label',badge.title);node.setAttribute('aria-live','off');node.classList.toggle('zero',badge.zero);
if(!at)row.append(node);
};
const setCounts=changed=>{
const byKey=new Map(S.elements.map(element=>[element.key,element])),shown=new Map(treeRows().map(row=>[row._key,row]));
for(const[key,recomposition]of changed){
const element=byKey.get(key);if(!element?.recomposition)continue;
Object.assign(element.recomposition,recomposition);const row=shown.get(key);if(row)setBadge(row,element);
if(key===S.selected){const list=body.querySelector('.ci-props');if(list){list.setAttribute('aria-live','off');fillProps(list,element);}}
}
};
const COLUMNS=[['name','Composable'],['recompositions','↻','Recompositions'],['skips','Skips'],['instances','Inst.','Instances: the restart groups of it seen while counting'],['review','Why','What the recompositions were for; sorts the ones to review first']];
const tableRow=row=>{
const tr=el('tr','ci-crow');tr._key=row.key;tr.tabIndex=-1;
const name=el('td','ci-cname'),why=el('td','ci-cwhy');tr.append(name,el('td','ci-cnum'),el('td','ci-cnum'),el('td','ci-cnum'),why);
const choose=()=>selectComposable(row.key);tr.addEventListener('click',choose);
tr.addEventListener('keydown',event=>{
if(event.key==='Enter'||event.key===' '){event.preventDefault();choose();return;}
const rows=[...S.table.body.children],to=event.key==='ArrowDown'?rows.indexOf(tr)+1:event.key==='ArrowUp'?rows.indexOf(tr)-1:-1;if(!rows[to])return;event.preventDefault();for(const item of rows)item.tabIndex=item===rows[to]?0:-1;rows[to].focus();
});
return tr;
};
const fillRow=(tr,row)=>{
const[name,recomposed,skipped,instances,why]=tr.children;
name.replaceChildren(el('b','',row.name),el('small','',`${row.declaredIn}${row.obfuscated?' · obfuscated name':''}${row.library?' · library':''}`));name.title=row.detail;
recomposed.textContent=String(row.recompositions);skipped.textContent=String(row.skips);instances.textContent=String(row.instances);
why.replaceChildren();if(row.review.length){const flag=el('span','ci-review','needs review');flag.title=row.review.map(item=>`${item.count}× ${item.reason}`).join('\n');why.append(flag);}
if(row.frequent.length){const flag=el('span','ci-frequent','frequent');flag.title=row.frequent.join(', ');why.append(flag);}
why.append(el('span','ci-causes',causeText(row)));
if(row.key===S.composable){const reasons=el('ul','ci-reasons');for(const item of row.reasons)reasons.append(el('li','',`${item.count}× ${item.reason}`));for(const text of row.frequent)reasons.append(el('li','',`frequent: ${text}`));if(!reasons.children.length)reasons.append(el('li','','only skipped'));reasons.append(el('li','',elementsText(row.key)),el('li','',`${row.source}: ${row.detail}`));why.append(reasons);}
tr.classList.toggle('selected',row.key===S.composable);tr.setAttribute('aria-selected',String(row.key===S.composable));tr.classList.toggle('flagged',row.review.length>0);
};
const elementsText=key=>{const n=S.elements.filter(element=>elementOfComposable(element,key)).length;return n?`${plural(n,'element')} on this capture`:'no element of its own on this capture';};
const renderComposables=({order=true}={})=>{
const t=S.table;if(!t)return;
const all=[...S.composables.values()],rows=sortComposables(all,S.sort,filterInput.value),shown=rows.slice(0,MAX_COMPOSABLE_ROWS),review=all.filter(row=>row.review.length).length;
t.title.textContent=`Composables: ${all.length}${rows.length!==all.length?` · ${rows.length} match the filter`:''}${rows.length>shown.length?` · the first ${shown.length}`:''}${review?` · ${review} to review`:''}`;
const keys=new Set(shown.map(row=>row.key));for(const[key,tr]of t.rows)if(!keys.has(key)){tr.remove();t.rows.delete(key);}
const hovered=!order&&!!t.body.matches?.(':hover');
for(const row of shown){let tr=t.rows.get(row.key);if(!tr){t.rows.set(row.key,tr=tableRow(row));t.body.append(tr);}const selected=row.key===S.composable;if(tr._row!==row||tr._selected!==selected||selected){tr._row=row;tr._selected=selected;fillRow(tr,row);}}
if(!hovered&&(order||Date.now()-S.orderedAt>1000)){S.orderedAt=Date.now();const now=[...t.body.children];if(shown.some((row,i)=>now[i]?._key!==row.key)){const focus=document.activeElement;for(const row of shown)t.body.append(t.rows.get(row.key));if(focus?.isConnected&&t.body.contains?.(focus))focus.focus({preventScroll:true});}}
const first=t.body.children[0];if(first&&![...t.body.children].some(tr=>tr.tabIndex===0))first.tabIndex=0;
for(const th of t.heads){const on=th._sort===S.sort;th.setAttribute('aria-sort',on?(S.sort==='name'?'ascending':'descending'):'none');th.classList.toggle('sorted',on);}
t.empty.hidden=all.length>0;
};
const composablesTable=()=>{
if(!counting()||!S.recomposition?.counting){S.table=null;return null;}
const box=el('details','ci-composables');box.open=S.table?.box.open??true;const title=el('summary'),scroll=el('div','ci-ctable'),table=el('table'),head=el('thead'),tr=el('tr'),tbody=el('tbody'),heads=[];
for(const[sort,text,hint]of COLUMNS){const th=el('th'),button=el('button','',text);th._sort=sort;button.type='button';button.title=hint??`Sort by ${text.toLowerCase()}`;button.addEventListener('click',()=>{S.sort=sort;renderComposables();});th.append(button);heads.push(th);tr.append(th);}
table.setAttribute('aria-label','Composables and their recompositions');scroll.setAttribute('aria-live','off');head.append(tr);table.append(head,tbody);
const empty=el('p','logcat-empty','Nothing recomposed since counting started or was reset. Use the app.');scroll.append(table,empty);box.append(title,el('p','ci-cnote',REVIEW_NOTE),scroll);
S.table={box,title,body:tbody,rows:new Map(),heads,empty};renderComposables();return box;
};
const clearMarks=()=>{for(const mark of S.marks)mark.remove();S.marks=[];};
const markComposable=()=>{
clearMarks();const hits=S.composable?S.elements.filter(element=>elementOfComposable(element,S.composable)):[],keys=new Set(hits.map(element=>element.key));
for(const row of treeRows())row.classList.toggle('of-composable',keys.has(row._key));
for(const element of hits.slice(0,MAX_BLINKS)){const box=element.placed?boxOf(element):null;if(!box)continue;const mark=el('div','ci-highlight ci-highlight-composable');mark.setAttribute('aria-hidden','true');mark.style.cssText=`left:${box.left}px;top:${box.top}px;width:${box.width}px;height:${box.height}px`;getScreen().append(mark);S.marks.push(mark);}
return hits;
};
const selectComposable=key=>{
S.composable=S.composable===key?null:key;renderComposables({order:false});
const hits=markComposable(),row=hits.length?treeRows().find(item=>item._key===hits[0].key):null;
if(row){select(row._key);row.scrollIntoView?.({block:'nearest'});}
};
const release=()=>{
clearBlinks();clearMarks();S.recomposition=null;S.composables.clear();S.composable=null;S.table=null;
S.token++;clearTimeout(S.followTimer);S.followTimer=null;
for(const canvas of S.thumbs){canvas.width=0;canvas.height=0;}S.thumbs=[];
for(const frame of S.frames.values()){if(frame.canvas){frame.canvas.width=0;frame.canvas.height=0;}}S.frames.clear();
S.highlight?.remove();S.highlight=null;S.capture=null;S.elements=[];S.visible=[];S.selected=null;
for(const resolve of S.waiters.splice(0))resolve(null);
body.replaceChildren();
};
const fullDensity=()=>{
const now=getSnapshot();if(!now?.rasterReduced)return Promise.resolve(now);
return new Promise(resolve=>{const timer=setTimeout(()=>{S.waiters=S.waiters.filter(entry=>entry!==done);resolve(getSnapshot());},fullDensityWaitMs);const done=snapshot=>{clearTimeout(timer);resolve(snapshot);};S.waiters.push(done);});
};
const freeze=hostId=>{
const key=String(hostId);if(S.frames.has(key))return S.frames.get(key);
const layer=getHost(hostId)?._contentLayer;let frame={canvas:null,width:0,height:0,reduced:false};
try{
const width=layer?.tagName==='CANVAS'?layer.width:layer?.naturalWidth??0,height=layer?.tagName==='CANVAS'?layer.height:layer?.naturalHeight??0;
if(width>0&&height>0){const canvas=el('canvas');canvas.width=width;canvas.height=height;canvas.getContext('2d').drawImage(layer,0,0);frame={canvas,width,height,reduced:!!layer.dataset?.rasterScale};}
}catch{frame={canvas:null,width:0,height:0,reduced:false};}
if(frame.canvas)S.frames.set(key,frame);
return frame;
};
const paint=(element,canvas,maxW,maxH)=>{
const size=element.hostSize,problem=cropProblem(element,size);if(problem)return problem;
const frame=freeze(element.hostId);if(!frame.canvas)return NO_RASTER;
const r=cropRect(element.cropBounds,size,frame);if(!r)return'outside the visible area';
const css=fit(r.sw,r.sh,maxW,maxH),ratio=Math.min(2,globalThis.devicePixelRatio||1),px=fit(r.sw,r.sh,css.width*ratio,css.height*ratio);
canvas.width=px.width;canvas.height=px.height;canvas.style.width=`${css.width}px`;canvas.style.height="auto";
const ctx=canvas.getContext('2d');ctx.imageSmoothingQuality='high';ctx.drawImage(frame.canvas,r.sx,r.sy,r.sw,r.sh,0,0,px.width,px.height);
if(element.layoutBounds){const line=Math.max(1,Math.round(ratio));ctx.strokeStyle=LAYOUT_BOUNDS_COLORS.bounds;ctx.lineWidth=line;ctx.strokeRect(line/2,line/2,px.width-line,px.height-line);}
return null;
};
const boxOf=element=>{
const screen=getScreen(),host=getHost(element.kind==='compose'?element.hostId:element.id);if(!screen||!host?.getBoundingClientRect||!screen.getBoundingClientRect)return null;
const sr=screen.getBoundingClientRect(),hr=host.getBoundingClientRect(),scale=screen.offsetWidth>0?sr.width/screen.offsetWidth:1;
let box;
if(element.kind==='compose'){const b=element.visibleBounds;if(!b||!(b.right>b.left&&b.bottom>b.top))return null;const k=host.offsetWidth>0?hr.width/host.offsetWidth:scale;box={left:(hr.left-sr.left)/scale+b.left*k/scale,top:(hr.top-sr.top)/scale+b.top*k/scale,width:(b.right-b.left)*k/scale,height:(b.bottom-b.top)*k/scale};}
else box={left:(hr.left-sr.left)/scale,top:(hr.top-sr.top)/scale,width:hr.width/scale,height:hr.height/scale};
return box.width>0&&box.height>0?box:null;
};
const highlight=element=>{
S.highlight?.remove();S.highlight=null;if(!element||!element.placed)return;
const box=boxOf(element);if(!box)return;
const mark=el('div','ci-highlight');mark.setAttribute('aria-hidden','true');mark.style.cssText=`left:${box.left}px;top:${box.top}px;width:${box.width}px;height:${box.height}px`;
getScreen().append(mark);S.highlight=mark;
};
const treeRows=()=>[...body.querySelectorAll('.ci-row')];
const select=(key,{focus=false}={})=>{
const element=S.elements.find(item=>item.key===key);if(!element)return;S.selected=key;
for(const row of treeRows()){const on=row._key===key;row.setAttribute('aria-selected',String(on));row.classList.toggle('selected',on);row.tabIndex=on?0:-1;if(on&&focus){row.focus();row.scrollIntoView?.({block:'nearest'});}}
const details=body.querySelector('.ci-details');if(details)renderDetails(details,element);
highlight(element);
};
const renderDetails=(pane,element)=>{
for(const old of pane.querySelectorAll('canvas')){old.width=0;old.height=0;}S.thumbs=S.thumbs.filter(canvas=>canvas.width>0);
const canvas=el('canvas','ci-detail-image'),note=el('p','ci-noimage'),problem=paint(element,canvas,DETAIL_W,DETAIL_H);
if(problem){canvas.hidden=true;note.textContent=`no crop: ${problem}`;}else{note.hidden=true;S.thumbs.push(canvas);}
if(element.kind==='view'&&element.placed&&domImage){
const token=S.token;if(problem)note.textContent='building the image of this View from the page…';
Promise.resolve().then(()=>domImage(element,canvas)).then(done=>{
if(token!==S.token||!canvas.isConnected)return;if(!done){if(problem)note.textContent=`no crop: ${problem}`;return;}
const css=fit(canvas.width,canvas.height,DETAIL_W,DETAIL_H);canvas.style.width=`${css.width}px`;canvas.style.height='auto';canvas.hidden=false;note.hidden=true;if(!S.thumbs.includes(canvas))S.thumbs.push(canvas);
},error=>{if(token===S.token&&canvas.isConnected&&problem)note.textContent=`no crop: ${String(error?.message??error).slice(0,200)}`;});
}
const list=el('dl','ci-props');fillProps(list,element);
pane.replaceChildren(el('h4','',element.name),canvas,note,list);
};
const fillProps=(list,element)=>{list.replaceChildren();for(const[label,value]of detailRows(element))list.append(el('dt','',label),el('dd','',String(value??'—')));};
const emptyDetails=()=>el('p','logcat-empty','Click an element in the tree to see its crop and details.');
const treeRow=(element,index)=>{
const row=el('div','ci-row');row._key=element.key;row.tabIndex=-1;row.setAttribute('role','treeitem');row.setAttribute('aria-level',String(Math.max(0,element.depth??0)+1));row.setAttribute('aria-selected','false');
row.style.setProperty?.('--ci-depth',String(Math.min(element.depth??0,24)));
const{width,height}=sizeOf(element.windowBounds??element.bounds);
row.append(el('span','ci-name',element.name),el('small','ci-kind',`${element.kind==='compose'?'Compose':'View'} · ${width}×${height}`));
setBadge(row,element);
row.addEventListener('click',()=>select(element.key,{focus:true}));
row.addEventListener('keydown',event=>{
const rows=treeRows(),at=rows.indexOf(row),to=event.key==='ArrowDown'?at+1:event.key==='ArrowUp'?at-1:event.key==='Home'?0:event.key==='End'?rows.length-1:null;
if(event.key==='Enter'||event.key===' '){event.preventDefault();select(element.key,{focus:true});return;}
if(to===null||!rows[to])return;event.preventDefault();select(rows[to]._key,{focus:true});
});
return row;
};
const renderList=()=>{
const capture=S.capture;if(!capture)return;
for(const canvas of S.thumbs){canvas.width=0;canvas.height=0;}S.thumbs=[];
S.visible=S.elements.filter(element=>matchesElement(element,filterInput.value));
const compose=S.elements.filter(element=>element.kind==='compose').length,views=S.elements.length-compose;
const status=el('p','ci-status'),notes=[...(capture.inspection?.notes??[])];
for(const owner of capture.inspection?.owners??[])if(owner.names?.note)notes.push(owner.names.note);
if(!capture.fullDensity)notes.push('the frame was still at reduced density (screen moving): crops are less sharp');
const kind=screenKind(capture.snapshot);
status.textContent=`Screen: ${SCREEN_KINDS[kind]} · ${mode()==='layout'?'layout bounds: ':'full tree: '}${views} Views${compose||kind!=='xml'?` · ${compose} Compose elements`:''}${capture.inspection?.ms!==undefined?` · inspected in ${capture.inspection.ms} ms`:''}${S.visible.length!==S.elements.length?` · ${S.visible.length} match the filter`:''}${notes.length?' · '+[...new Set(notes)].join(' · '):''}`;
const split=el('div','ci-split'),tree=el('div','ci-tree'),details=el('div','ci-details');
tree.setAttribute('role','tree');tree.setAttribute('aria-label','Screen elements');
if(S.visible.length)tree.append(...S.visible.map(treeRow));else tree.append(el('p','logcat-empty',S.elements.length?'No element matches the filter.':'No element on the screen.'));
details.append(emptyDetails());split.append(tree,details);
const table=composablesTable();body.replaceChildren(...[status,table,split].filter(Boolean));
setCount(kind==='xml'?`XML · ${views} Views`:kind==='compose'?`Compose · ${compose} nodes`:`XML + Compose · ${views} Views · ${compose} nodes`);
if(S.selected&&!S.visible.some(element=>element.key===S.selected))S.selected=null;
const rows=treeRows();if(rows[0])rows[0].tabIndex=0;
if(S.selected)select(S.selected);else highlight(null);
markComposable();
};
const capture=async()=>{
if(!root.open||S.busy)return;S.busy=true;const token=++S.token;captureButton.disabled=true;setCount('capturing…');
if(!S.capture)body.replaceChildren(el('p','logcat-empty','Capturing the screen…'));
try{
const snapshot=await fullDensity();if(token!==S.token||!root.open)return;
if(!snapshot){body.replaceChildren(el('p','logcat-empty','No app is running. Run an APK and capture again.'));setCount('no screen');return;}
await syncCounting();if(token!==S.token||!root.open)return;
const inspection=await inspect();if(token!==S.token||!root.open)return;
if(counting()&&inspection?.recompositions&&inspection.recompositions.available!==null){const{composables=[],...status}=inspection.recompositions;S.recomposition=status;S.composables=new Map(composables.map(row=>[row.key,row]));showTotal();}
const shownNow=getSnapshot()??snapshot;
if(resourceNames){
const ids=[];(function walk(view){if(!view)return;if(Number.isInteger(view.androidId)&&view.androidId>0)ids.push(view.androidId);for(const child of view.children??[])walk(child);})({children:shownNow.views??[]});
const names=ids.length?await resourceNames([...new Set(ids)]).catch(()=>null):null;if(token!==S.token||!root.open)return;
if(names?.size)(function name(view){if(!view)return;const found=names.get(view.androidId);if(found)view.resourceName=String(found).replace(/^.*:id\//,'').replace(/^id\//,'');for(const child of view.children??[])name(child);})({children:shownNow.views??[]});
}
for(const frame of S.frames.values())if(frame.canvas){frame.canvas.width=0;frame.canvas.height=0;}S.frames.clear();
S.capture={inspection,snapshot:shownNow,fullDensity:!shownNow.rasterReduced,capturedAt:new Date().toISOString()};S.followKey=navigationKey(shownNow);
S.elements=buildElements(inspection,shownNow,{mode:mode()});
for(const element of S.elements)if(element.hostId!==null&&element.hostId!==undefined)freeze(element.hostId);
renderList();
}catch(error){
if(token!==S.token)return;
body.replaceChildren(el('p','logcat-empty',`Could not inspect the screen: ${String(error?.message??error).slice(0,300)}`));setCount('error');
}finally{if(token===S.token){S.busy=false;captureButton.disabled=false;}else S.busy=false;}
};
root.addEventListener('toggle',()=>{if(root.open)capture();else{release();setCount('closed');syncCounting();}});
countToggle?.addEventListener('change',async()=>{
try{storage?.setItem(COUNT_KEY,countToggle.checked?'1':'0');}catch{}
if(!root.open)return;
if(!countToggle.checked){
S.composables.clear();S.composable=null;clearMarks();
for(const element of S.elements)delete element.recomposition;
if(S.capture?.inspection){S.capture.inspection.recompositions=null;for(const owner of S.capture.inspection.owners??[])for(const node of owner.nodes??[])delete node.recomposition;}
}
showTotal();await syncCounting();
if(countToggle.checked){if(S.capture)capture();}else if(S.capture)renderList();
});
resetCounts?.addEventListener('click',async()=>{
const status=await recompositions?.reset();if(!status||!counting())return;
S.recomposition=status;S.composables.clear();S.composable=null;clearMarks();clearBlinks();showTotal();renderComposables();markComposable();
setCounts(S.elements.filter(element=>element.recomposition?.available).map(element=>[element.key,{recompositions:0,skips:0,groups:(element.recomposition.groups??[]).map(group=>({...group,recompositions:0,skips:0}))}]));
syncJSON();
});
captureButton.addEventListener('click',()=>capture());
filterInput.addEventListener('input',()=>{if(S.capture)renderList();});
treeToggle?.addEventListener('change',()=>{if(S.capture){S.elements=buildElements(S.capture.inspection,S.capture.snapshot,{mode:mode()});S.selected=null;renderList();}});
copyButton.addEventListener('click',async()=>{
if(!S.capture)return;const label=copyButton.textContent;
try{await copyText(exportJSON(S.capture));copyButton.textContent='Copied';}catch{copyButton.textContent='Failed';}
setTimeout(()=>{copyButton.textContent=label;},1800);
});
return{
state:S,
capture,
rendered(snapshot){
if(!root.open)return;
if(counting())syncCounting();
if(!snapshot?.rasterReduced&&S.waiters.length)for(const resolve of S.waiters.splice(0))resolve(snapshot);
if(S.selected)highlight(S.elements.find(element=>element.key===S.selected));
{const pane=body.querySelector('.ci-details'),chosen=S.elements.find(element=>element.key===S.selected);if(pane&&chosen&&pane.querySelector('.ci-noimage')?.textContent.includes(NO_RASTER))renderDetails(pane,chosen);}
if(follow?.checked&&S.capture&&!S.busy&&navigationKey(snapshot)!==S.followKey){clearTimeout(S.followTimer);S.followTimer=setTimeout(()=>{S.followTimer=null;capture();},600);}
},
recomposed(update){
if(!counting()||!update)return;
const{changed=[],composables=[],...status}=update;S.recomposition=status;showTotal();
for(const row of composables)if(row.recompositions>0||row.skips>0)S.composables.set(row.key,row);else S.composables.delete(row.key);
const keyOf=item=>`c:${item.ownerViewId}:${item.semanticsId}`;
setCounts(changed.map(item=>[keyOf(item),{available:item.available,recompositions:item.recompositions,skips:item.skips,shared:item.shared,groups:item.groups,composable:item.composable??null,label:item.label??null}]));
renderComposables({order:false});if(S.composable)markComposable();syncJSON();
const shown=new Map(treeRows().map(row=>[row._key,row]));
for(const item of changed)if(item.recomposed>0){
const key=keyOf(item),row=shown.get(key);if(row)blinkRow(key,row);
const box=item.bounds?boxOf({kind:'compose',hostId:item.ownerViewId,visibleBounds:item.bounds}):null;if(box)blink(key,box);
}
},
reset(){const open=root.open;release();setCount(open?'no capture':'closed');showTotal();if(open)body.replaceChildren(el('p','logcat-empty','Run the APK and use Capture.'));},
};
}

}, new URL("../compose-inspector-panel.js?v=c69b9d5d6e0e", __base).href],
"plugin-store.js": [(__e, __r, __m) => {
__def(__e, { STORAGE_KEY: () => STORAGE_KEY, MAX_PLUGINS: () => MAX_PLUGINS, MAX_CODE_CHARS: () => MAX_CODE_CHARS, MAX_NAME_CHARS: () => MAX_NAME_CHARS, newPluginId: () => newPluginId, normalizePlugin: () => normalizePlugin, blockHeight: () => blockHeight, validatePlugin: () => validatePlugin, loadPlugins: () => loadPlugins, savePlugins: () => savePlugins, BLANK_TEMPLATE: () => BLANK_TEMPLATE, blankPlugin: () => blankPlugin });

const STORAGE_KEY='apkweb.plugins.v1',MAX_PLUGINS=32,MAX_CODE_CHARS=200000,MAX_NAME_CHARS=120;
let counter=0;
const newPluginId=()=>`pl-${Date.now().toString(36)}-${(++counter).toString(36)}-${Math.floor(Math.random()*1e6).toString(36)}`;
function normalizePlugin(raw={}){
const item=raw&&typeof raw==='object'?raw:{};
return{id:typeof item.id==='string'&&/^[\w-]{1,64}$/.test(item.id)?item.id:newPluginId(),name:String(item.name??'').trim().slice(0,MAX_NAME_CHARS)||'Untitled extension',
code:String(item.code??'').slice(0,MAX_CODE_CHARS),enabled:item.enabled===true,packageFilter:String(item.packageFilter??'').trim().slice(0,400),
updates:item.updates==='manual'?'manual':'auto',height:blockHeight(item.height)};
}
function blockHeight(value){
if(value==='auto'||value==='wrap')return value;
const n=Math.round(Number(value));return Number.isFinite(n)&&n>0?Math.max(80,Math.min(2000,n)):'wrap';
}
function validatePlugin(plugin){
const errors=[];
if(!String(plugin.name??'').trim())errors.push({field:'name',message:'Give the extension a name.'});
if(String(plugin.code??'').length>MAX_CODE_CHARS)errors.push({field:'code',message:`The code exceeds ${MAX_CODE_CHARS} characters.`});
if(!String(plugin.code??'').trim())errors.push({field:'code',message:'Write the extension code (or add one from the store).'});
return{errors};
}
function loadPlugins(storage=undefined){
try{const store=storage===undefined?globalThis.localStorage:storage;const list=JSON.parse(store?.getItem(STORAGE_KEY)??'[]');return Array.isArray(list)?list.slice(0,MAX_PLUGINS).map(normalizePlugin):[];}catch{return[];}
}
function savePlugins(list,storage=undefined){
try{const store=storage===undefined?globalThis.localStorage:storage;if(!store)return false;store.setItem(STORAGE_KEY,JSON.stringify(list.slice(0,MAX_PLUGINS).map(normalizePlugin)));return true;}catch{return false;}
}
const BLANK_TEMPLATE={id:'blank',name:'Blank',description:'An empty extension.',code:"// Write here. Ready-made ones: the Extensions store (top of the page) or plugins.html#exemplos\nlab.on('screen', screen => lab.ui.text(screen.activity ?? '—', { id: 'screen' }));\n"};
function blankPlugin(){return normalizePlugin({name:'New extension',code:BLANK_TEMPLATE.code,enabled:true});}

}, new URL("../plugin-store.js?v=c69b9d5d6e0e", __base).href],
"logcat.js": [(__e, __r, __m) => {
__def(__e, { LEVELS: () => LEVELS, MAX_LINES: () => MAX_LINES, FLUSH_MS: () => FLUSH_MS, COUNT_MS: () => COUNT_MS, OPEN_TAIL: () => OPEN_TAIL, MAX_LINE_CHARS: () => MAX_LINE_CHARS, parseTraceLine: () => parseTraceLine, splitMessage: () => splitMessage, formatThreadtime: () => formatThreadtime, rowToEntry: () => rowToEntry, createLogcat: () => createLogcat });

const LEVELS=['V','D','I','W','E','A'];
const MAX_LINES=20000;
const FLUSH_MS=100;
const COUNT_MS=1000;
const OPEN_TAIL=2000;
const MAX_LINE_CHARS=4076;
function parseTraceLine(line){
if(typeof line!=='string'||!line.startsWith('LOG ')||line.length<6||line[5]!==' ')return null;
const level=line[4];if(!LEVELS.includes(level))return null;
const rest=line.slice(6),at=rest.indexOf(': ');
return at<0?{level,tag:'System',message:rest}:{level,tag:rest.slice(0,at),message:rest.slice(at+2)};
}
function splitMessage(message){
const text=String(message??'').replace(/\r\n/g,'\n'),lines=text.endsWith('\n')?text.slice(0,-1).split('\n'):text.split('\n');
return lines.map(line=>line.length>MAX_LINE_CHARS?line.slice(0,MAX_LINE_CHARS):line);
}
const pad=(value,width)=>String(value).padStart(width,'0');
function formatThreadtime(row,{utc=false}={}){
const d=new Date(row.wall),g=utc?{M:d.getUTCMonth(),D:d.getUTCDate(),h:d.getUTCHours(),m:d.getUTCMinutes(),s:d.getUTCSeconds(),ms:d.getUTCMilliseconds()}
:{M:d.getMonth(),D:d.getDate(),h:d.getHours(),m:d.getMinutes(),s:d.getSeconds(),ms:d.getMilliseconds()};
return`${pad(g.M+1,2)}-${pad(g.D,2)} ${pad(g.h,2)}:${pad(g.m,2)}:${pad(g.s,2)}.${pad(g.ms,3)} ${String(row.pid).padStart(5)} ${String(row.tid).padStart(5)} ${row.level} ${row.tag}: ${row.message}`;
}
const rowToEntry=r=>({seq:r[0],uptime:r[1],wall:r[2],pid:r[3],tid:r[4],thread:r[5],level:r[6],tag:r[7],message:r[8]});
function createLogcat({post=()=>{},clock={now:()=>0,wall:()=>Date.now()},identity=()=>({pid:0,tid:0,thread:'main'}),maxLines=MAX_LINES,flushMs=FLUSH_MS,
setTimer=(fn,ms)=>setTimeout(fn,ms),clearTimer=id=>clearTimeout(id),streaming=true,countMs=COUNT_MS,now=()=>Date.now()}={}){
let buffer=[],pending=[],dropped=0,total=0,seq=0,timer=null,reset=true,countedTotal=0,countedAt=-Infinity;
const sendCount=()=>{
if(total===countedTotal&&!reset)return;
if(now()-countedAt<countMs&&!reset){if(timer===null)timer=setTimer(send,countMs-(now()-countedAt));return;}
countedTotal=total;countedAt=now();const message={type:'logcat',count:true,rows:[],dropped,total};if(reset)message.reset=true;reset=false;post(message);
};
const send=()=>{
if(timer!==null){clearTimer(timer);timer=null;}
if(!streaming){sendCount();return;}
if(!pending.length&&!reset)return;
const message={type:'logcat',rows:pending,dropped,total};if(reset)message.reset=true;
pending=[];reset=false;post(message);
};
const trim=()=>{if(buffer.length>maxLines){dropped+=buffer.length-maxLines;buffer=buffer.slice(buffer.length-maxLines);}};
const push=row=>{
buffer.push(row);total++;
if(buffer.length>maxLines+256)trim();
if(!streaming)return;
pending.push(row);if(pending.length>maxLines)pending=pending.slice(pending.length-maxLines);
};
const log=(level,tag,message)=>{
const who=identity(),uptime=clock.now(),wall=clock.wall();
for(const line of splitMessage(message))push([seq++,Math.round(uptime*1000)/1000,Math.floor(wall),who.pid,who.tid,who.thread,level,String(tag),line]);
if(timer===null)timer=setTimer(send,streaming?flushMs:countMs);
};
return{
log,
traceLine(line){const parsed=parseTraceLine(line);if(parsed)log(parsed.level,parsed.tag,parsed.message);},
flush:send,
snapshot(){trim();return{rows:buffer.map(rowToEntry),dropped,total};},
clear(){buffer=[];pending=[];dropped=0;total=0;seq=0;countedTotal=0;reset=true;send();},
setStreaming(on,{tail=OPEN_TAIL}={}){
on=!!on;if(on===streaming&&!on)return;
streaming=on;if(timer!==null){clearTimer(timer);timer=null;}
if(on){trim();pending=buffer.slice(Math.max(0,buffer.length-tail));reset=true;send();}
else{pending=[];countedTotal=-1;countedAt=-Infinity;sendCount();}
},
get streaming(){return streaming;},
get size(){trim();return buffer.length;},
get dropped(){trim();return dropped;},
attach(runtime){
identity=()=>{const t=runtime.thread??runtime.scheduler?.mainThread?.();return{pid:runtime.platform?.virtualProcess?.pid??0,tid:Number(t?.id??0),thread:t?.name??'main'};};
clock=runtime.clock??clock;
runtime.logSink=line=>this.traceLine(line);
runtime.logEntry=log;
return this;
},
};
}

}, new URL("../logcat.js?v=c69b9d5d6e0e", __base).href],
"plugin-runtime.js": [(__e, __r, __m) => {
__def(__e, { pluginWorkerMain: () => pluginWorkerMain, pluginWorkerSource: () => pluginWorkerSource });

function pluginWorkerMain(scope){
const post=message=>{try{scope.postMessage(message);}catch{}};
const MAX_TEXT=4000,UI_FLUSH_MS=100,UI_MAX_OPS=200;
const pending=new Map(),handlers=new Map();let nextCall=1,started=false;
const textOf=value=>{if(typeof value==='string')return value;try{const seen=new WeakSet();return JSON.stringify(value,(key,item)=>{if(typeof item==='bigint')return String(item);if(item&&typeof item==='object'){if(seen.has(item))return'[ciclo]';seen.add(item);}return item;});}catch{return String(value);}};
const clip=text=>{text=String(text);return text.length>MAX_TEXT?text.slice(0,MAX_TEXT)+'…':text;};
const consoleOut={};for(const level of['log','info','warn','error','debug'])consoleOut[level]=(...args)=>post({t:'console',level,text:clip(args.map(textOf).join(' '))});
try{scope.console=Object.assign(Object.create(scope.console??null),consoleOut);}catch{}
const reportError=(error,phase)=>post({t:'error',phase,message:clip(error?.message??String(error)),stack:clip(String(error?.stack??'')).split('\n').slice(0,12).join('\n')});
scope.addEventListener?.('error',event=>{event.preventDefault?.();reportError(event.error??{message:event.message},'uncaught');});
scope.addEventListener?.('unhandledrejection',event=>{event.preventDefault?.();reportError(event.reason,'promise');});
const call=(method,args)=>new Promise((resolve,reject)=>{const id=nextCall++;pending.set(id,{resolve,reject});post({t:'call',id,method,args});});
let uiOps=[],uiTimer=null;
const flushUi=()=>{uiTimer=null;if(!uiOps.length)return;const ops=uiOps;uiOps=[];post({t:'ui',ops});};
const pushUi=op=>{
if(op.op==='clear')uiOps=[];
else if(op.id!==undefined)uiOps=uiOps.filter(other=>other.id!==op.id||other.op==='clear');
else if(op.op==='badge')uiOps=uiOps.filter(other=>other.op!=='badge');
uiOps.push(op);if(uiOps.length>UI_MAX_OPS)uiOps=uiOps.slice(uiOps.length-UI_MAX_OPS);
if(uiTimer===null)uiTimer=setTimeout(flushUi,UI_FLUSH_MS);
};
const blockId=options=>options&&options.id!==undefined&&options.id!==null?String(options.id).slice(0,80):undefined;
const plain=value=>{try{return JSON.parse(textOf(value));}catch{return String(value);}};
const ui=Object.freeze({
text:(text,options)=>pushUi({op:'text',id:blockId(options),text:clip(textOf(text))}),
kv:(object,options)=>pushUi({op:'kv',id:blockId(options),entries:Object.entries(object??{}).slice(0,200).map(([key,value])=>[clip(key),clip(typeof value==='string'?value:textOf(value))])}),
table:(rows,columns,options)=>{
if(columns&&!Array.isArray(columns)&&typeof columns==='object'){options=columns;columns=null;}
const list=Array.isArray(rows)?rows.slice(0,500):[],cols=(Array.isArray(columns)&&columns.length?columns:[...new Set(list.flatMap(row=>row&&typeof row==='object'?Object.keys(row):[]))]).slice(0,20).map(String);
pushUi({op:'table',id:blockId(options),columns:cols,rows:list.map(row=>cols.map(col=>{const value=Array.isArray(row)?row[cols.indexOf(col)]:row?.[col];return value===undefined||value===null?'':clip(typeof value==='string'?value:textOf(value)).slice(0,500);}))});
},
json:(value,options)=>pushUi({op:'json',id:blockId(options),value:plain(value)}),
image:(image,options)=>{const blob=image&&typeof image==='object'&&'blob'in image?image.blob:image;pushUi({op:'image',id:blockId(options),blob,caption:clip(textOf(options?.caption??'')),width:image?.width,height:image?.height});},
clear:()=>pushUi({op:'clear'}),
badge:text=>pushUi({op:'badge',text:clip(textOf(text??'')).slice(0,40)}),
});
const routeHandlers=new Map(),routeWaits=new Map();let routeSeq=0;
const utf8=new TextDecoder('utf-8',{fatal:false});
const headerObject=list=>{const out={};for(const[name,value]of list??[]){const key=String(name).toLowerCase();out[key]=key in out?`${out[key]}, ${value}`:String(value);}return out;};
const withBody=(target,body)=>Object.assign(target,{body:body??null,text:()=>(body?utf8.decode(body):''),json:()=>JSON.parse(body?utf8.decode(body):'null')});
const routeBadArgs=message=>Object.assign(new TypeError(message),{code:'bad-args'});
const routeFilter=filter=>{
if(filter===undefined||filter===null||filter==='*'||filter==='**')return{};
if(typeof filter==='string')return{url:filter,method:'ANY'};
if(typeof filter!=='object')throw routeBadArgs('lab.route(filter, handler): filter is a URL pattern or { url, method, query, bodyContains }');
return{url:filter.url===undefined?'':String(filter.url),method:filter.method===undefined?'ANY':String(filter.method),query:filter.query==='exact'?'exact':'ignore',bodyContains:filter.bodyContains===undefined?'':String(filter.bodyContains)};
};
const routeBody=value=>value!==null&&typeof value==='object'&&!(value instanceof Uint8Array)&&!ArrayBuffer.isView(value)&&!(value instanceof ArrayBuffer)?JSON.stringify(value):value;
const runRoute=async message=>{
const handler=routeHandlers.get(message.routeId),rid=message.rid,r=message.request??{};
let decided=null,fetched=false;
const wait=phase=>new Promise((resolve,reject)=>{routeWaits.set(`${rid}:${phase}`,{resolve,reject});});
const decide=(action,extra={})=>{
if(decided)return Promise.reject(Object.assign(new Error(`The request was already ${decided}.`),{code:'decided'}));
decided=action==='continue'?'continued':action==='fulfill'?'fulfilled':'aborted';
const done=wait('done');call('route',{op:'decide',rid,decision:{action,...extra}}).catch(error=>{const w=routeWaits.get(`${rid}:done`);routeWaits.delete(`${rid}:done`);w?.reject(error);});
return done;
};
const request=withBody({method:r.method,url:r.url,headerList:(r.headers??[]).map(([n,v])=>[n,v]),headers:headerObject(r.headers),api:r.api},r.body??null);
const route=Object.freeze({
request,
continue:(change={})=>decide('continue',{request:{url:change.url,method:change.method,headers:change.headers,...(change.body!==undefined?{body:routeBody(change.body)}:{})}}),
fulfill:(options={})=>{
const o=options??{},base=o.response??null;
const response={status:o.status??base?.status??200,reason:o.reason??(o.status===undefined?base?.reason:undefined)??'',headers:o.headers??base?.headerList??{},delayMs:o.delayMs,
body:o.json!==undefined?JSON.stringify(o.json):o.body!==undefined?routeBody(o.body):base?.body??''};
if(o.json!==undefined){const list=Array.isArray(response.headers)?response.headers:Object.entries(response.headers);if(!list.some(([n])=>String(n).toLowerCase()==='content-type'))response.headers=[...list,['Content-Type','application/json; charset=utf-8']];}
return decide('fulfill',{response,fetched:fetched||!!base});
},
abort:(error='connection')=>decide('abort',{error:String(error)}),
fetch:async(change={})=>{
if(decided)throw Object.assign(new Error(`The request was already ${decided}.`),{code:'decided'});
const answer=wait('response');
await call('route',{op:'decide',rid,decision:{action:'fetch',request:{url:change.url,method:change.method,headers:change.headers,...(change.body!==undefined?{body:routeBody(change.body)}:{})}}});
const reply=await answer;fetched=true;
if(reply.error)throw Object.assign(new Error(`route.fetch: ${reply.error}`),{code:'network'});
const res=reply.response;
return withBody({status:res.status,reason:res.reason,url:res.url,headerList:res.headers,headers:headerObject(res.headers),mock:res.mock??null},res.body??null);
},
});
try{if(handler)await handler(route,request);}catch(error){reportError(error,'route');}
if(!decided){try{await decide('continue');}catch(error){if(error?.code!=='decided')reportError(error,'route');}}
};
const onRouteMessage=message=>{
if(!message||typeof message!=='object')return;
if(!message.phase){runRoute(message);return;}
const key=`${message.rid}:${message.phase}`,w=routeWaits.get(key);if(!w)return;routeWaits.delete(key);
if(message.phase==='done'&&message.ok===false)w.reject(Object.assign(new Error(`lab.route: ${message.error}`),{code:'bad-args'}));else w.resolve(message);
};
const wrapError=error=>Object.assign(new Error(error?.message??'Query failed.'),{code:error?.code??'failed'},error?.exception?{exception:error.exception}:{},Array.isArray(error?.errors)?{errors:error.errors}:{});
const HOOK_KINDS=['returns','throws','observe','smali'];
const hookSpec=(method,options)=>{
const badArgs=message=>Object.assign(new TypeError(message),{code:'bad-args'});
const o=options&&typeof options==='object'?options:{},has=key=>Object.prototype.hasOwnProperty.call(o,key)&&(key!=='observe'||o.observe===true);
const kinds=HOOK_KINDS.filter(has);if(kinds.length!==1)throw badArgs(`lab.hook(method, options): give exactly one of { returns }, { throws, message }, { observe: true } or { smali } (got ${kinds.join(', ')||'none'})`);
const target=typeof method==='string'?{method}:method&&typeof method==='object'?{className:String(method.className??method.static??''),name:String(method.name??''),...(method.signature!==undefined?{signature:String(method.signature)}:{})}:null;
if(!target||(!target.method&&!target.className))throw badArgs("lab.hook: name the method ('Lpkg/Class;->name(Params)Ret' or { className, name, signature })");
const kind=kinds[0],value=o.returns,spec={...target,kind,persist:o.persist===true};
if(kind==='returns')spec.value=typeof value==='bigint'?{long:String(value)}:value===undefined?null:value;
if(kind==='throws'){spec.throws=String(o.throws??'');if(o.message!==undefined&&o.message!==null)spec.message=String(o.message);}
if(kind==='observe')for(const key of['depth','maxString','maxItems'])if(o[key]!==undefined)spec[key]=Number(o[key]);
if(kind==='smali'){if(typeof o.smali!=='string')throw badArgs('lab.hook: smali is the text of the body');spec.smali=o.smali;}
return spec;
};
let watchMinMs=250;
const watches=new Set(),readyWrappers=new Map(),modals=new Map();let modalSubscribed=false;
const tabs=new Map();let tabSubscribed=false;
const overlays=new Map();let overlaySubscribed=false;
const tracks=new Map();let trackSubscribed=false;
const overlayConfig=options=>{const out={};for(const key of['anchor','placement','align','offset','width','height','maxWidth','interactive','flip','title'])if(options?.[key]!==undefined)out[key]=options[key];if(out.anchor!==undefined&&out.anchor!=='screen'&&out.anchor!=='window')out.anchor='target';return out;};
const invokeArg=value=>typeof value==='bigint'?{long:String(value)}:value&&typeof value==='object'&&!Array.isArray(value)&&typeof value.handle==='string'&&value.long===undefined?{handle:value.handle}:value;
const buttons=new Map();
const buttonConfig=options=>{const out={};for(const key of['id','label','icon','title','variant','disabled','placement'])if(options?.[key]!==undefined)out[key]=options[key];return out;};
async function runClick(data){
const id=String(data.id??''),entry=buttons.get(id),handlers=entry?[...entry.handlers]:[];
let ok=true,message='';
await Promise.all(handlers.map(async fn=>{
try{await fn({id,by:data.by==='mcp'?'mcp':'user',button:entry.handle});}
catch(error){ok=false;message=clip(error?.message??String(error)).slice(0,400);reportError(error,`button('${id}')`);}
}));
if(uiTimer!==null){clearTimeout(uiTimer);flushUi();}
post({t:'clicked',id,ok,handlers:handlers.length,...(ok?{}:{error:message})});
}
function buttonHandle(id){
let entry=buttons.get(id);if(entry)return entry;
entry={handlers:new Set(),state:null,handle:null};
const listen=fn=>{if(typeof fn!=='function')throw new TypeError('button.onClick(function)');entry.handlers.add(fn);return()=>entry.handlers.delete(fn);};
entry.handle=Object.freeze({id,get state(){return entry.state;},
update:async(changes={})=>{entry.state=await call('button',{op:'update',id,config:buttonConfig(changes)});return entry.state;},
remove:async()=>{buttons.delete(id);return call('button',{op:'remove',id});},
onClick:listen});
buttons.set(id,entry);return entry;
}
const fire=(set,phase,...args)=>{for(const fn of[...set]){try{const result=fn(...args);if(result&&typeof result.then==='function')result.then(undefined,error=>reportError(error,phase));}catch(error){reportError(error,phase);}}};
const tabConfig=options=>{const out={};for(const key of['id','title','icon','side','width','height','mode','trigger','open','remember'])if(options?.[key]!==undefined)out[key]=options[key];return out;};
const scrollTarget=target=>target===undefined||target===null?null:typeof target==='string'?{testTag:target}:{key:target.key??undefined,testTag:target.key?undefined:target.testTag??undefined,text:target.key?undefined:target.text??undefined,x:target.key?undefined:target.x,y:target.key?undefined:target.y};
const targetArg=target=>{if(target===undefined||target===null||typeof target!=='object')return target??null;if(target.key!==undefined&&target.bounds)return{key:target.key,bounds:{}};const out={};for(const key of['id','key','testTag','viewId','nodeId','text','contentDescription','name','role','kind','index'])if(target[key]!==undefined)out[key]=target[key];return out;};
const highlightOptions=options=>{const out={};for(const key of['id','color','label','fill','width','padding','all','durationMs','required'])if(options?.[key]!==undefined)out[key]=options[key];return out;};
const viewOptions=options=>({depth:options?.depth,maxFields:options?.maxFields,maxItems:options?.maxItems,maxString:options?.maxString});
const pathArg=path=>Array.isArray(path)?path.map(part=>String(part??'')):String(path??'');
async function pages(query,args,options){
const limit=Math.max(1,Math.min(500,Number(options?.limit)||50)),maxPages=Math.max(1,Math.min(500,Number(options?.maxPages)||100)),items=[];
let after=Number(options?.after)||0,scanned=0,done=false,page=0;
for(;page<maxPages&&items.length<limit&&!done;page++){
const result=await call(query,{...args,limit:limit-items.length,after,budgetMs:options?.budgetMs});
items.push(...(result?.items??[]));scanned+=result?.scanned??0;done=!!result?.done;after=result?.next??after;
if(result?.next===null||result?.next===undefined)done=true;
}
return{items,scanned,done,next:done?null:after,pages:page};
}
const lab={
on(name,fn){
name=String(name);if(typeof fn!=='function')throw new TypeError('lab.on(name, function)');
if(name==='ready'){
let was=false;const wrapped=screen=>{const now=!!screen?.ready?.ready;if(now&&!was)fn(screen);was=now;};
readyWrappers.set(fn,wrapped);const off=lab.on('screen',wrapped);
lab.screen().then(screen=>{if(screen?.ready?.ready&&!was){was=true;fn(screen);}}).catch(()=>{});
return()=>{readyWrappers.delete(fn);off();};
}
if(!['screen','log','network','refresh','frame','modal','tab','overlay','track','call','debug'].includes(name))throw new TypeError(`Unknown event: ${name} (use 'screen', 'ready', 'log', 'network', 'refresh', 'frame', 'call' or 'debug')`);
let set=handlers.get(name);if(!set){set=new Set();handlers.set(name,set);post({t:'sub',name,on:true});}
set.add(fn);return()=>lab.off(name,fn);
},
off(name,fn){
if(String(name)==='ready'){if(fn){const wrapped=readyWrappers.get(fn);readyWrappers.delete(fn);if(wrapped)lab.off('screen',wrapped);}else{for(const wrapped of readyWrappers.values())lab.off('screen',wrapped);readyWrappers.clear();}return;}
const set=handlers.get(String(name));if(!set)return;
if(fn)set.delete(fn);else set.clear();
if(!set.size){handlers.delete(String(name));post({t:'sub',name:String(name),on:false});}
},
screen:()=>call('screen',{}),
reload:(mode='recreate')=>call('reload',{mode:mode==='reopen'?'reopen':'recreate'}),
mock:(spec={})=>call('mock',{...spec,headers:spec?.headers,body:typeof spec?.body==='string'||spec?.body===undefined?spec?.body:JSON.stringify(spec.body)}),
unmock:id=>call('unmock',{id:String(id??'')}),
mocks:()=>call('mocks',{}),
adb:command=>call('adb',Array.isArray(command)?{args:command.map(String)}:{command:String(command??'')}),
async dataUrl(image){const blob=image&&typeof image==='object'&&'blob'in image?image.blob:image;const bytes=new Uint8Array(await blob.arrayBuffer());let binary='';for(let i=0;i<bytes.length;i+=0x8000)binary+=String.fromCharCode.apply(null,bytes.subarray(i,i+0x8000));return`data:${blob.type||'application/octet-stream'};base64,${btoa(binary)}`;},
modal:Object.freeze({
async open(options={}){
if(!modalSubscribed){modalSubscribed=true;lab.on('modal',event=>{const entry=modals.get(event?.id);if(!entry)return;if(event.type==='closed'){modals.delete(event.id);for(const fn of entry.close)fn(event.reason);}else if(event.type==='message')for(const fn of entry.message)fn(event.data);});}
const{id}=await call('modal',{op:'open',title:String(options?.title??''),size:String(options?.size??'medium'),html:String(options?.html??'')});
const entry={message:new Set(),close:new Set()};modals.set(id,entry);
return Object.freeze({id,
update:(changes={})=>call('modal',{op:'update',id,...(changes.title!==undefined?{title:String(changes.title)}:{}),...(changes.size!==undefined?{size:String(changes.size)}:{}),...(changes.html!==undefined?{html:String(changes.html)}:{})}),
post:data=>call('modal',{op:'post',id,data}),
close:()=>call('modal',{op:'close',id}),
onMessage:fn=>{entry.message.add(fn);return()=>entry.message.delete(fn);},
onClose:fn=>{entry.close.add(fn);return()=>entry.close.delete(fn);}});
},
}),
tab:Object.freeze({
async open(options={}){
if(!tabSubscribed){
tabSubscribed=true;
lab.on('tab',event=>{
const entry=tabs.get(event?.id);if(!entry)return;
if(event.type==='closed'){tabs.delete(event.id);fire(entry.close,'tab.onClose',event.reason);}
else if(event.type==='message')fire(entry.message,'tab.onMessage',event.data);
else if(event.type==='toggle'){entry.open=!!event.open;fire(entry.toggle,'tab.onToggle',!!event.open,event.by);}
else if(event.type==='drag')fire(entry.drag,'tab.onDrag',event.event);
else if(event.type==='drop')fire(entry.drop,'tab.onDrop',event.event);
});
}
const reply=await call('tab',{op:'open',config:tabConfig(options),html:String(options?.html??'')}),id=reply.id;
let entry=tabs.get(id);if(!entry){entry={open:false,message:new Set(),toggle:new Set(),close:new Set(),drag:new Set(),drop:new Set()};tabs.set(id,entry);}
entry.open=!!reply.open;
const listen=set=>fn=>{if(typeof fn!=='function')throw new TypeError('Pass a function.');set.add(fn);return()=>set.delete(fn);};
const setOpen=async open=>{const answer=await call('tab',{op:'setOpen',id,open:open!==false});entry.open=!!answer.open;return entry.open;};
return Object.freeze({id,get isOpen(){return entry.open;},
update:(changes={})=>call('tab',{op:'update',id,...(Object.keys(tabConfig(changes)).length?{config:tabConfig(changes)}:{}),...(changes?.html!==undefined?{html:String(changes.html)}:{})}),
post:data=>call('tab',{op:'post',id,data}),
setOpen,expand:()=>setOpen(true),collapse:()=>setOpen(false),
close:()=>call('tab',{op:'close',id}),
onMessage:listen(entry.message),onToggle:listen(entry.toggle),onClose:listen(entry.close),onDrag:listen(entry.drag),onDrop:listen(entry.drop)});
},
}),
scrollInfo:target=>call('scrollInfo',{target:scrollTarget(target)}),
scrollTo:(options={})=>{const o=typeof options==='number'?{y:options}:options??{};return call('scrollTo',{target:scrollTarget(o.target),x:o.x,y:o.y});},
scrollToPercent:(options={})=>{const o=typeof options==='number'?{y:options}:options??{};return call('scrollTo',{target:scrollTarget(o.target),percentX:o.x,percentY:o.y});},
async waitReady(options={}){
const until=Date.now()+Math.max(100,Number(options?.timeoutMs)||15000);
for(;;){const screen=await lab.screen();if(screen?.ready?.ready)return screen;if(Date.now()>=until)throw Object.assign(new Error(`The screen did not become ready: ${(screen?.ready?.waitingFor??['no information']).join('; ')}`),{code:'timeout',screen});await new Promise(resolve=>setTimeout(resolve,100));}
},
composeTree:(options={})=>call('composeTree',{maxNodes:options?.maxNodes,locals:Array.isArray(options?.locals)?options.locals.map(String):options?.locals?[String(options.locals)]:undefined}),
layoutBounds:(options={})=>call('layoutBounds',{names:options?.names!==false}),
screenshot:(options={})=>{
const source=options?.bounds??options?.element??options?.node??null,box=source?(source.boundsInWindow??source.bounds??source):null;
if(options?.target!==undefined&&options?.target!==null)return lab.capture(options.target,options);
return call('screenshot',{key:options?.key??null,bounds:box?{left:Number(box.left),top:Number(box.top),right:Number(box.right),bottom:Number(box.bottom)}:null,maxWidth:options?.maxWidth,type:options?.type});
},
find:target=>call('find',{target:targetArg(target)}),
capture:(target,options={})=>call('screenshot',{target:targetArg(target),padding:options?.padding,maxWidth:options?.maxWidth,type:options?.type}),
async highlight(target,options={}){
const state=await call('highlight',{op:'show',target:targetArg(target),options:highlightOptions(options)}),id=state.id;let last=state;
return Object.freeze({id,get state(){return last;},
update:async(changes={})=>{last=await call('highlight',{op:'update',id,options:highlightOptions(changes)});return last;},
remove:()=>call('highlight',{op:'remove',id})});
},
highlights:Object.freeze({list:()=>call('highlight',{op:'list'}),clear:()=>call('highlight',{op:'clear'})}),
frame:()=>call('frame',{}),
async track(target,fn,options={}){
if(typeof fn!=='function')throw new TypeError('lab.track(target, function)');
if(!trackSubscribed){trackSubscribed=true;lab.on('track',event=>{const handler=tracks.get(event?.id);if(handler)handler(event);});}
const{id}=await call('track',{op:'start',target:targetArg(target),id:options?.id??null,all:options?.all===true});
tracks.set(id,value=>{try{const result=fn(value);if(result&&typeof result.then==='function')result.then(undefined,error=>reportError(error,'track'));}catch(error){reportError(error,'track');}});
const stop=()=>{if(!tracks.delete(id))return Promise.resolve({removed:false});return call('track',{op:'stop',id});};
return Object.assign(stop,{id});
},
overlay:Object.freeze({
async open(options={}){
if(!overlaySubscribed){
overlaySubscribed=true;
lab.on('overlay',event=>{
const entry=overlays.get(event?.id);if(!entry)return;
if(event.type==='closed'){overlays.delete(event.id);fire(entry.close,'overlay.onClose',event.reason);}
else if(event.type==='message')fire(entry.message,'overlay.onMessage',event.data);
});
}
const anchor=options?.anchor??'screen',target=anchor==='screen'||anchor==='window'?null:targetArg(anchor);
const reply=await call('overlay',{op:'open',id:options?.id??null,config:overlayConfig({...options,anchor}),target,html:String(options?.html??''),required:options?.required===true});
const id=reply.id;let entry=overlays.get(id);if(!entry){entry={message:new Set(),close:new Set(),state:null};overlays.set(id,entry);}
entry.state=reply.state;
const listen=set=>fn=>{if(typeof fn!=='function')throw new TypeError('Pass a function.');set.add(fn);return()=>set.delete(fn);};
return Object.freeze({id,get state(){return entry.state;},
update:async(changes={})=>{
const next=changes?.anchor,config=overlayConfig(changes);
const reply=await call('overlay',{op:'update',id,...(Object.keys(config).length?{config}:{}),...(next!==undefined&&next!=='screen'&&next!=='window'?{target:targetArg(next)}:{}),...(changes?.html!==undefined?{html:String(changes.html)}:{})});
entry.state=reply.state;return reply.state;
},
refresh:async()=>{const reply=await call('overlay',{op:'state',id});entry.state=reply.state;return reply.state;},
post:data=>call('overlay',{op:'post',id,data}),
close:()=>call('overlay',{op:'close',id}),
onMessage:listen(entry.message),onClose:listen(entry.close)});
},
list:()=>call('overlay',{op:'list'}),
}),
methods:(target,options={})=>call('methods',{...(typeof target==='string'&&!/^h\d+\./.test(target)?{className:target}:target&&typeof target==='object'&&target.static?{className:String(target.static)}:{handle:String(target?.handle??target??'')}),
match:options?.match===undefined?undefined:String(options.match),parameters:Number.isFinite(options?.parameters)?options.parameters:undefined,static:options?.static,inherited:options?.inherited,limit:options?.limit}),
invoke:(target,name,args=[],options={})=>call('invoke',{...(target&&typeof target==='object'&&target.static?{className:String(target.static)}:{handle:String(target?.handle??target??'')}),
method:String(name??''),args:(Array.isArray(args)?args:[args]).map(invokeArg),signature:options?.signature===undefined?undefined:String(options.signature)}),
renderVariant:(options={})=>call('renderVariant',options??{}),
route:async(filter,handler,options={})=>{
if(typeof filter==='function'){options=handler??{};handler=filter;filter=undefined;}
if(typeof handler!=='function')throw routeBadArgs('lab.route(filter, handler): handler is a function (route) => ...');
const result=await call('route',{op:'add',id:`x${++routeSeq}`,filter:routeFilter(filter),name:options?.name===undefined?'':String(options.name)});
routeHandlers.set(result.id,handler);
const remove=()=>{routeHandlers.delete(result.id);return call('route',{op:'remove',id:result.id});};
return Object.assign(remove,{id:result.id,state:result.state,remove});
},
unroute:id=>{routeHandlers.delete(String(id?.id??id??''));return call('route',{op:'remove',id:String(id?.id??id??'')});},
routes:()=>call('route',{op:'list'}),
hook:async(method,options={})=>call('hook',hookSpec(method,options)),
unhook:id=>call('unhook',{id:String(id?.id??id??'')}),
hooks:(options={})=>call('hooks',{all:options?.all===true}),
code:Object.freeze({
search:(query,options={})=>call('code',{op:'search',query:String(query??''),kinds:Array.isArray(options?.kinds)?options.kinds.map(String):undefined,limit:options?.limit,framework:options?.framework===true,cursor:options?.cursor??null}),
disassemble:(descriptor,method)=>call('code',{op:'disassemble',descriptor:String(descriptor??''),method:method===undefined||method===null?null:typeof method==='object'?{name:String(method.name??''),signature:method.signature===undefined?null:String(method.signature)}:String(method)}),
classInfo:descriptor=>call('code',{op:'classInfo',descriptor:String(descriptor??'')}),
decompile:(descriptor,method)=>call('code',{op:'decompile',descriptor:String(descriptor??''),method:method===undefined||method===null?null:typeof method==='object'?{name:String(method.name??''),signature:method.signature===undefined?null:String(method.signature)}:String(method)}),
readFile:path=>call('code',{op:'readFile',path:String(path??'')}),
files:()=>call('code',{op:'files'}),
editFile:(path,content)=>call('code',{op:'editFile',path:String(path??''),...(content instanceof Uint8Array?{bytes:content}:content instanceof ArrayBuffer?{bytes:new Uint8Array(content)}:{text:String(content??'')})}),
revertFile:path=>call('code',{op:'revertFile',path:String(path??'')}),
editMethod:(descriptor,method,smali,options={})=>{
const d=String(descriptor??'').trim(),owner=d.startsWith('L')&&d.endsWith(';')?d:`L${d.replaceAll('.','/')};`,m=String(method??'');
return lab.hook(m.includes('->')?m:`${owner}->${m}`,{smali:String(smali??''),persist:options?.persist===true});
},
}),
debug:Object.freeze({
attach:(options={})=>call('debug',{op:'attach',suspend:options?.suspend==='thread'?'thread':'all'}),
detach:()=>call('debug',{op:'detach'}),
state:()=>call('debug',{op:'state'}),
setBreakpoint:spec=>call('debug',{op:'setBreakpoint',breakpoint:spec&&typeof spec==='object'?JSON.parse(JSON.stringify(spec)):{}}),
removeBreakpoint:id=>call('debug',{op:'removeBreakpoint',id:String(id?.id??id??'')}),
enableBreakpoint:(id,enabled=true)=>call('debug',{op:'enableBreakpoint',id:String(id?.id??id??''),enabled:enabled!==false}),
breakpoints:(options={})=>call('debug',{op:'breakpoints',all:options?.all===true}),
pause:(options={})=>call('debug',{op:'pause',thread:options?.thread}),
resume:(options={})=>call('debug',{op:'resume',thread:options?.thread}),
step:(options={})=>call('debug',{op:'step',kind:typeof options==='string'?options:options?.kind,unit:options?.unit,thread:options?.thread}),
runTo:(target={})=>call('debug',{op:'runTo',method:target?.method,pc:target?.pc,className:target?.className,line:target?.line,thread:target?.thread}),
threads:()=>call('debug',{op:'threads'}),
frames:(options={})=>call('debug',{op:'frames',thread:options?.thread,start:options?.start,count:options?.count}),
locals:(options={})=>call('debug',{op:'locals',thread:options?.thread,frame:options?.frame??0}),
evaluate:(expression,options={})=>call('debug',{op:'evaluate',expression:String(expression??''),thread:options?.thread,frame:options?.frame??0}),
setLocal:(name,value,options={})=>call('debug',{op:'setLocal',name:String(name??''),value:typeof value==='bigint'?String(value):value,thread:options?.thread,frame:options?.frame??0}),
inspect:(handle,options={})=>call('debug',{op:'inspect',handle:String(handle?.$handle??handle??''),options:{depth:options?.depth??1}}),
wait:(options={})=>call('debug',{op:'wait',timeoutMs:options?.timeoutMs??10000,current:options?.current!==false}),
}),
viewModels:()=>call('viewModels',{}),
fragments:()=>call('fragments',{}),
activity:()=>call('activity',{}),
inspect:(handle,options={})=>call('inspect',{handle:String(handle??''),options:{depth:options?.depth,maxFields:options?.maxFields,maxItems:options?.maxItems,maxString:options?.maxString}}),
field:(handle,path='',options={})=>call('field',{handle:String(handle??''),path:pathArg(path),options:viewOptions(options)}),
statics:(className,options={})=>call('statics',{className:String(className??''),options:viewOptions(options)}),
staticField:(className,path='',options={})=>call('staticField',{className:String(className??''),path:pathArg(path),options:viewOptions(options)}),
classes:(match,options={})=>call('classes',{match:String(match??''),limit:options?.limit,initialized:!!options?.initialized}),
instances:(className,options={})=>pages('instances',{className:String(className??''),subclasses:options?.subclasses!==false},options),
referrers:(handle,options={})=>pages('referrers',{handle:String(handle??'')},options),
compositionLocals:(handle,options={})=>call('compositionLocals',{handle:String(handle??''),only:Array.isArray(options?.only)?options.only.map(String):options?.only?[String(options.only)]:null,options:viewOptions(options)}),
findCompositionLocal:(match,options={})=>call('findCompositionLocal',{match:Array.isArray(match)?match.map(String):String(match??''),limit:options?.limit,budgetMs:options?.budgetMs,options:viewOptions(options)}),
async batch(items){
if(!Array.isArray(items)||!items.length)throw new TypeError('lab.batch([[name, ...arguments], ...])');
const specs=items.slice(0,50).map(item=>{
const[name,a,b,c]=Array.isArray(item)?item:[item];
switch(name){
case'activity':case'viewModels':case'fragments':return{query:name,args:{}};
case'inspect':return{query:name,args:{handle:String(a??''),options:{depth:b?.depth,maxFields:b?.maxFields,maxItems:b?.maxItems,maxString:b?.maxString}}};
case'field':return{query:name,args:{handle:String(a??''),path:pathArg(b??''),options:viewOptions(c??{})}};
case'statics':return{query:name,args:{className:String(a??''),options:viewOptions(b??{})}};
case'staticField':return{query:name,args:{className:String(a??''),path:pathArg(b??''),options:viewOptions(c??{})}};
case'classes':return{query:name,args:{match:String(a??''),limit:b?.limit,initialized:!!b?.initialized}};
case'compositionLocals':return{query:name,args:{handle:String(a??''),only:Array.isArray(b?.only)?b.only.map(String):b?.only?[String(b.only)]:null,options:viewOptions(b??{})}};
case'methods':return{query:name,args:{...(typeof a==='string'&&!/^h\d+\./.test(a)?{className:a}:a&&typeof a==='object'&&a.static?{className:String(a.static)}:{handle:String(a?.handle??a??'')}),match:b?.match===undefined?undefined:String(b.match),limit:b?.limit}};
default:throw new TypeError(`lab.batch: "${String(name).slice(0,40)}" is not a batchable query (activity, viewModels, fragments, inspect, field, statics, staticField, classes, compositionLocals, methods)`);
}
});
const out=new Array(specs.length);let todo=specs.map((_,index)=>index);
for(let round=0;todo.length&&round<50;round++){
const reply=await call('batch',{queries:todo.map(index=>specs[index])}),next=[];
todo.forEach((index,i)=>{const result=reply?.results?.[i];if(!result||result.skipped)next.push(index);else out[index]=result.ok?{ok:true,value:result.value}:{ok:false,error:{code:result.error?.code??'failed',message:String(result.error?.message??'Query failed.')}};});
todo=next;
}
for(const index of todo)out[index]={ok:false,error:{code:'busy',message:'The VM did not get to this query.'}};
return out;
},
watch(handle,path,fn,options={}){
if(typeof fn!=='function')throw new TypeError('lab.watch(handle, path, function)');
const requested=Math.max(1,Number(options?.intervalMs)||500);let last,first=true,busy=false,stopped=false,timer=null;
const tick=async()=>{
if(busy||stopped)return;busy=true;
try{
const read=handle&&typeof handle==='object'&&handle.static?lab.staticField(handle.static,path,options):lab.field(handle,path,options);
const value=await read,text=textOf(value);
if(!stopped&&(first||text!==last)){const previous=first||last===undefined?undefined:JSON.parse(last);first=false;last=text;await fn(value,previous);}
}catch(error){
if(error?.code==='collected'||error?.code==='bad-handle'){stop();}
if(typeof options?.onError==='function'){try{options.onError(error);}catch(inner){reportError(inner,'watch');}}
else if(error?.code==='collected')consoleOut.warn(`watch stopped: ${error.message}`);
else if(error?.code!=='busy'&&error?.code!=='no-apk')reportError(error,'watch');
}finally{busy=false;}
};
const next=()=>{if(!stopped)timer=setTimeout(async()=>{await tick();next();},Math.max(watchMinMs,requested));};
const stop=()=>{if(stopped)return;stopped=true;clearTimeout(timer);watches.delete(stop);};
watches.add(stop);tick();next();return stop;
},
async button(options={},onClick){
if(typeof options==='string')options={label:options};
if(onClick!==undefined&&typeof onClick!=='function')throw new TypeError('lab.button(options, function)');
const reply=await call('button',{op:'add',config:buttonConfig(options)}),entry=buttonHandle(reply.id);
if(onClick){if(reply.replaced)entry.handlers.clear();entry.handlers.add(onClick);}
entry.state=reply.button;return entry.handle;
},
buttons:Object.freeze({
list:()=>call('button',{op:'list'}),
clear:async()=>{buttons.clear();return call('button',{op:'clear'});},
}),
sleep:ms=>new Promise(resolve=>setTimeout(resolve,Math.max(0,Number(ms)||0))),
ui,
info:Object.freeze({id:'',name:'',packageName:null}),
};
scope.lab=lab;
scope.onmessage=async({data})=>{
if(!data||typeof data!=='object')return;
if(data.t==='reply'){const waiter=pending.get(data.id);if(!waiter)return;pending.delete(data.id);if(data.ok)waiter.resolve(data.value);else waiter.reject(wrapError(data.error));return;}
if(data.t==='click'){runClick(data);return;}
if(data.t==='route'){onRouteMessage(data.data);return;}
if(data.t==='power'){const ms=Number(data.watchMinMs);if(Number.isFinite(ms))watchMinMs=Math.max(10,Math.min(1000,ms));return;}
if(data.t==='event'){
const set=handlers.get(data.name);if(!set)return;
if((data.name==='call'||data.name==='debug')&&Array.isArray(data.data)){
for(const item of data.data)for(const fn of[...set]){try{const result=fn(item);if(result&&typeof result.then==='function')result.then(undefined,error=>reportError(error,"on('call')"));}catch(error){reportError(error,"on('call')");}}
return;
}
for(const fn of[...set]){try{const result=fn(data.data);if(result&&typeof result.then==='function')result.then(undefined,error=>reportError(error,`on('${data.name}')`));}catch(error){reportError(error,`on('${data.name}')`);}}
return;
}
if(data.t==='start'&&!started){
started=true;lab.info=Object.freeze({id:String(data.id??''),name:String(data.name??''),packageName:data.info?.packageName??null});
let body;
try{const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;body=new AsyncFunction('lab',String(data.code??''));}
catch(error){reportError(error,'compile');post({t:'done',ok:false,phase:'compile'});return;}
post({t:'started'});
try{await body.call(undefined,lab);post({t:'done',ok:true});}catch(error){reportError(error,'run');post({t:'done',ok:false,phase:'run'});}
}
};
post({t:'ready'});
}
const pluginWorkerSource=()=>`(${pluginWorkerMain.toString()})(self);\n`;

}, new URL("../plugin-runtime.js?v=c69b9d5d6e0e", __base).href],
"render-variant-image.js": [(__e, __r, __m) => {
__def(__e, { encodeVariantImages: () => encodeVariantImages });

const TYPES=new Set(['image/png','image/jpeg','image/webp']);
async function encode(image,type,doc){
const{width,height}=image,data=new ImageData(new Uint8ClampedArray(image.pixels),width,height);
if(typeof OffscreenCanvas==='function'){const canvas=new OffscreenCanvas(width,height);canvas.getContext('2d').putImageData(data,0,0);return canvas.convertToBlob({type});}
const canvas=doc.createElement('canvas');canvas.width=width;canvas.height=height;canvas.getContext('2d').putImageData(data,0,0);
try{return await new Promise((resolve,reject)=>canvas.toBlob(blob=>blob?resolve(blob):reject(Object.assign(new Error('The browser did not encode the image.'),{code:'encode'})),type));}finally{canvas.width=0;canvas.height=0;}
}
async function encodeVariantImages(result,{type='image/png',pixels=false,doc=globalThis.document}={}){
const canEncode=typeof ImageData==='function'&&(typeof OffscreenCanvas==='function'||typeof doc?.createElement==='function');
if(!result||!canEncode)return result;
const format=TYPES.has(type)?type:'image/png';
for(const entry of[result,...(result.images??[])]){
const image=entry.image;if(!image?.pixels)continue;
const blob=await encode(image,format,doc);
entry.image={width:image.width,height:image.height,scale:image.scale,type:format,blob,...(pixels?{pixels:image.pixels}:{})};
}
return result;
}

}, new URL("../render-variant-image.js?v=c69b9d5d6e0e", __base).href],
"plugin-buttons.js": [(__e, __r, __m) => {
__def(__e, { BUTTON_LIMITS: () => BUTTON_LIMITS, BUTTON_VARIANTS: () => BUTTON_VARIANTS, BUTTON_PLACEMENTS: () => BUTTON_PLACEMENTS, buttonText: () => buttonText, buttonId: () => buttonId, sanitizeButtonConfig: () => sanitizeButtonConfig, buttonOut: () => buttonOut, syncButtons: () => syncButtons, buttonItems: () => buttonItems });

const BUTTON_LIMITS={perPlugin:12,label:40,title:200,icon:2,id:40};
const BUTTON_VARIANTS=['default','primary','danger'],BUTTON_PLACEMENTS=['plugin','toolbar'];
const CONTROL=/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g;
function buttonText(value,max){
const text=String(value??'').replace(CONTROL,' ').replace(/\s+/g,' ').trim(),chars=[...text];
return chars.length>max?chars.slice(0,max-1).join('')+'…':text;
}
function graphemes(text,max){
if(typeof Intl?.Segmenter==='function')return[...new Intl.Segmenter(undefined,{granularity:'grapheme'}).segment(text)].slice(0,max).map(part=>part.segment).join('');
return[...text].slice(0,max).join('');
}
const buttonId=value=>value===undefined||value===null?'':String(value).replace(/[^\w-]+/g,'-').replace(/^-+|-+$/g,'').slice(0,BUTTON_LIMITS.id);
function sanitizeButtonConfig(raw={},previous=null){
const item=raw&&typeof raw==='object'?raw:{},base=previous??{label:'',icon:'',title:'',variant:'default',disabled:false,placement:'plugin'};
const has=key=>Object.prototype.hasOwnProperty.call(item,key)&&item[key]!==undefined;
const out={
label:has('label')?buttonText(item.label,BUTTON_LIMITS.label):base.label,
icon:has('icon')?graphemes(buttonText(item.icon,16),BUTTON_LIMITS.icon):base.icon,
title:has('title')?buttonText(item.title,BUTTON_LIMITS.title):base.title,
variant:has('variant')?(BUTTON_VARIANTS.includes(item.variant)?item.variant:'default'):base.variant,
disabled:has('disabled')?item.disabled===true:base.disabled,
placement:has('placement')?(BUTTON_PLACEMENTS.includes(item.placement)?item.placement:'plugin'):base.placement,
};
if(!out.label&&!out.icon)out.label='Button';
return out;
}
const buttonOut=button=>({id:button.id,label:button.label,icon:button.icon,title:button.title,variant:button.variant,disabled:button.disabled,placement:button.placement,busy:!!button.busy,clicks:button.clicks??0});
function syncButtons(container,items,{onClick,toolbar=false}={}){
if(!container)return false;
const doc=container.ownerDocument??globalThis.document,old=new Map();
for(const node of container.children)if(node.dataset?.key)old.set(node.dataset.key,node);
const nodes=items.map(({key,pluginId,pluginName,button})=>{
let node=old.get(key);
if(!node){
node=doc.createElement('button');node.type='button';node.dataset.key=key;
const icon=doc.createElement('span'),label=doc.createElement('span');icon.className='pb-icon';icon.setAttribute('aria-hidden','true');label.className='pb-label';node.append(icon,label);
node.addEventListener('click',event=>{event?.preventDefault?.();const current=node.pbState;if(!current||current.button.busy||current.button.disabled)return;onClick?.(current.pluginId,current.button.id);});
}
const state={pluginId,pluginName,button};node.pbState=state;
const sig=JSON.stringify([button.label,button.icon,button.title,button.variant,button.disabled,!!button.busy,pluginName,toolbar]);
if(node.pbSig!==sig){
node.pbSig=sig;
node.className=`cp-button pb-button${toolbar?' pb-toolbar-button':''}${button.variant!=='default'?` pb-${button.variant}`:''}${button.busy?' is-busy':''}`;
node.dataset.plugin=pluginId;node.dataset.button=button.id;node.dataset.variant=button.variant;
const[icon,label]=node.children;icon.textContent=button.icon;icon.hidden=!button.icon;label.textContent=button.label;label.hidden=!button.label;
const tip=button.title||button.label||button.icon;
node.title=toolbar?`${tip} · extension ${pluginName}`:tip;
node.setAttribute('aria-label',toolbar?`${button.label||button.title||button.icon} (extension ${pluginName})`:(button.label||button.title||button.icon));
node.disabled=!!button.disabled;
node.setAttribute('aria-busy',button.busy?'true':'false');node.setAttribute('aria-disabled',button.busy||button.disabled?'true':'false');
}
return node;
});
if(nodes.length!==container.children.length||nodes.some((node,index)=>container.children[index]!==node))container.replaceChildren(...nodes);
container.hidden=!nodes.length;
return nodes.length>0;
}
const buttonItems=(plugin,live,placement)=>(live?.buttons??[]).filter(button=>button.placement===placement).map(button=>({key:`${plugin.id}:${button.id}`,pluginId:plugin.id,pluginName:plugin.name,button}));

}, new URL("../plugin-buttons.js?v=c69b9d5d6e0e", __base).href],
"lab-target.js": [(__e, __r, __m) => {
__def(__e, { TARGET_KEYS: () => TARGET_KEYS, targetSelector: () => targetSelector, resourceNameCandidates: () => resourceNameCandidates, selectorResourceNames: () => selectorResourceNames, resolveSelector: () => resolveSelector, matchTargets: () => matchTargets, chooseTarget: () => chooseTarget, describeSelector: () => describeSelector, targetNotFound: () => targetNotFound });

const TARGET_KEYS=Object.freeze(['id','key','testTag','viewId','nodeId','text','contentDescription','name','role','kind']);
const MAX_VALUE=400;
const fail=(code,message)=>Object.assign(new Error(message),{code});
const given=value=>value!==undefined&&value!==null&&value!=='';
const text=value=>String(value).slice(0,MAX_VALUE);
const integer=value=>(typeof value==='number'&&Number.isInteger(value))||(typeof value==='string'&&/^(0x[0-9a-f]+|\d+)$/i.test(value))?Number(value):null;
const LAYOUT_KEY=/^[cv]:\d/;
function targetSelector(raw){
if(!given(raw))throw fail('bad-args','Say which component: an id (testTag, android:id or layoutBounds key) or { testTag }, { viewId }, { nodeId }, { key }, { text }, { contentDescription }, { name }, { role }.');
if(typeof raw==='string'||typeof raw==='number')return blank({id:typeof raw==='number'?raw:text(raw)});
if(typeof raw!=='object')throw fail('bad-args','The target is an id or an object such as { testTag: "…" }.');
const pick=(...names)=>{for(const name of names)if(given(raw[name]))return raw[name];return null;};
const key=pick('key','element_key');
if(key!==null&&raw.bounds&&typeof raw.bounds==='object')return blank({key:text(key)});
const out=blank({id:pick('id'),key,testTag:pick('testTag','test_tag'),viewId:pick('viewId','view_id'),nodeId:pick('nodeId','node_id'),text:pick('text'),contentDescription:pick('contentDescription','content_description'),
name:pick('name'),role:pick('role'),kind:pick('kind'),index:pick('index')});
for(const name of['key','testTag','text','contentDescription','name','role','kind'])if(out[name]!==null)out[name]=text(out[name]);
if(out.id!==null&&typeof out.id!=='number')out.id=text(out.id);
if(out.viewId!==null&&typeof out.viewId!=='number')out.viewId=text(out.viewId);
if(out.nodeId!==null){const n=integer(out.nodeId);if(n===null)throw fail('bad-args','nodeId is the number of the Compose semantics node (the `id` of an element of lab.layoutBounds()).');out.nodeId=n;}
if(out.kind!==null&&out.kind!=='compose'&&out.kind!=='view')throw fail('bad-args',"kind is 'compose' or 'view'.");
if(out.index!==null){const n=Number(out.index);if(!(Number.isInteger(n)&&n>=0))throw fail('bad-args','index must be an integer >= 0.');out.index=n;}
if(!TARGET_KEYS.some(name=>name!=='kind'&&out[name]!==null))throw fail('bad-args',`The target needs at least one of: ${TARGET_KEYS.filter(name=>name!=='kind').join(', ')}.`);
return out;
}
const blank=values=>({id:null,key:null,testTag:null,viewId:null,nodeId:null,text:null,contentDescription:null,name:null,role:null,kind:null,index:null,...values});
function resourceNameCandidates(value){
if(typeof value!=='string')return[];
const name=value.trim().replace(/^@\+?/,'');
if(!name||/\s/.test(name)||integer(name)!==null||LAYOUT_KEY.test(name))return[];
return name.includes('/')?[name]:[`id/${name}`];
}
const selectorResourceNames=selector=>[...new Set([...resourceNameCandidates(selector.viewId),...resourceNameCandidates(selector.id)])];
function resolveSelector(selector,ids={}){
const numbers=value=>{const n=integer(value);if(n!==null)return[n>>>0];return resourceNameCandidates(value).map(name=>ids?.[name]).filter(Number.isFinite).map(id=>id>>>0);};
const viewIds=selector.viewId===null?null:numbers(selector.viewId);
return{...selector,viewIds,idViewIds:selector.id===null?null:numbers(selector.id),unknownViewId:viewIds!==null&&!viewIds.length?String(selector.viewId):null};
}
const lower=value=>String(value??'').toLowerCase();
const shown=element=>[...(element.texts??[]),...(element.editableText?[element.editableText]:[])];
function byText(elements,wanted,strings){
const needle=lower(wanted),exact=elements.filter(element=>strings(element).some(value=>value===wanted));
return exact.length?exact:elements.filter(element=>strings(element).some(value=>lower(value).includes(needle)));
}
function matchTargets(elements,selector){
if(!Array.isArray(elements)||!selector)return[];
let list=elements.filter(element=>element&&element.bounds);
if(selector.kind!==null)list=list.filter(element=>element.kind===selector.kind);
if(selector.key!==null)list=list.filter(element=>element.key===selector.key);
if(selector.testTag!==null)list=list.filter(element=>element.testTag===selector.testTag);
if(selector.nodeId!==null)list=list.filter(element=>element.kind==='compose'&&element.id===selector.nodeId);
if(selector.viewIds)list=list.filter(element=>element.kind==='view'&&Number.isFinite(element.viewId)&&selector.viewIds.includes(element.viewId>>>0));
if(selector.role!==null)list=list.filter(element=>element.role===selector.role);
if(selector.name!==null)list=list.filter(element=>element.name===selector.name);
if(selector.text!==null)list=byText(list,selector.text,shown);
if(selector.contentDescription!==null)list=byText(list,selector.contentDescription,element=>element.contentDescriptions??[]);
if(selector.id!==null){
const id=selector.id,number=integer(id),views=selector.idViewIds??[];
list=list.filter(element=>element.key===id||(typeof id==='string'&&element.testTag===id)
||(element.kind==='view'&&Number.isFinite(element.viewId)&&views.includes(element.viewId>>>0))
||(number!==null&&element.kind==='compose'&&element.id===number));
}
return list;
}
const chooseTarget=(matches,selector)=>matches[selector?.index??0]??null;
function describeSelector(selector){
const parts=[];
if(selector.id!==null)parts.push(`id ${JSON.stringify(selector.id)}`);
if(selector.key!==null)parts.push(`key ${selector.key}`);
if(selector.testTag!==null)parts.push(`testTag "${selector.testTag}"`);
if(selector.viewId!==null)parts.push(`android:id ${selector.viewId}`);
if(selector.nodeId!==null)parts.push(`node ${selector.nodeId}`);
if(selector.text!==null)parts.push(`text "${selector.text}"`);
if(selector.contentDescription!==null)parts.push(`contentDescription "${selector.contentDescription}"`);
if(selector.name!==null)parts.push(`name ${selector.name}`);
if(selector.role!==null)parts.push(`role ${selector.role}`);
if(selector.kind!==null)parts.push(selector.kind==='view'?'View':'Compose');
return parts.join(', ').slice(0,240);
}
function targetNotFound(selector){
const unknown=selector.unknownViewId?` The APK has no resource id ${String(selector.unknownViewId).slice(0,80)}.`:'';
return fail('not-found',`No component on the screen with ${describeSelector(selector)}.${unknown} See lab.layoutBounds() for the current ids and keys.`);
}

}, new URL("../lab-target.js?v=c69b9d5d6e0e", __base).href],
"webview-bridge.js": [(__e, __r, __m) => {
__def(__e, { isInterfaceName: () => isInterfaceName, buildCsp: () => buildCsp, bridgeScript: () => bridgeScript, injectIntoHead: () => injectIntoHead, bridgeMarkup: () => bridgeMarkup, asciiMarkup: () => asciiMarkup, relayCsp: () => relayCsp, ENCODE_SOURCE: () => ENCODE_SOURCE, encodeResult: () => encodeResult });

const isInterfaceName=name=>typeof name==='string'&&/^[A-Za-z_$][\w$]{0,63}$/.test(name)&&!['__proto__','constructor','prototype','window','document','top','parent','self','location','eval'].includes(name);
const sourceOfHost=(entry,schemes)=>{
const text=String(entry).trim().toLowerCase();
if(!text)return[];
if(text==='*')return['*'];
if(!/^(\*\.)?[a-z0-9.-]+(:\d{1,5})?$/.test(text))return[];
return schemes.map(scheme=>`${scheme}//${text}`);
};
function buildCsp({allowedHosts=[],labOrigin='',labPath='/webview/',javascript=true,blockNetworkLoads=false,blockNetworkImage=false,loadsImages=true,mixedContentMode=1,pageIsHttps=true}={}){
const schemes=mixedContentMode===0||!pageIsHttps?['http:','https:']:['https:'];
const hosts=blockNetworkLoads?[]:[...new Set(allowedHosts.flatMap(entry=>sourceOfHost(entry,schemes)))];
const lab=labOrigin?[`${labOrigin}${labPath}`]:[];
const fetchSources=[...hosts,...lab];
const images=!loadsImages?[`'none'`]:['data:','blob:',...(blockNetworkImage?lab:fetchSources)];
const directives=[
`default-src 'none'`,
`script-src ${javascript?[`'unsafe-inline'`,`'unsafe-eval'`,...fetchSources].join(' '):`'none'`}`,
`style-src 'unsafe-inline' ${fetchSources.join(' ')}`.trim(),
`img-src ${images.join(' ')}`,
`font-src data: ${fetchSources.join(' ')}`.trim(),
`media-src data: blob: ${fetchSources.join(' ')}`.trim(),
`connect-src ${fetchSources.length?fetchSources.join(' '):`'none'`}`,
`frame-src ${fetchSources.length?fetchSources.join(' '):`'none'`}`,
`form-action ${fetchSources.length?fetchSources.join(' '):`'none'`}`,
`object-src 'none'`,`worker-src 'none'`,
];
return directives.join('; ');
}
const escapeAttribute=text=>text.replace(/&/g,'&amp;').replace(/"/g,'&quot;');
const jsonForScript=value=>JSON.stringify(value).replace(/</g,'\\u003c').replace(new RegExp(String.fromCharCode(0x2028),'g'),'\\u2028').replace(new RegExp(String.fromCharCode(0x2029),'g'),'\\u2029');
function bridgeScript(config){
return BRIDGE.replace('__ENCODE__',()=>ENCODE_SOURCE).replace('__CONFIG__',()=>jsonForScript(config));
}
function injectIntoHead(html,snippet){
const text=String(html);
for(const pattern of[/<head(?:\s[^>]*)?>/i,/<html(?:\s[^>]*)?>/i,/<!doctype[^>]*>/i]){
const match=pattern.exec(text);
if(match)return text.slice(0,match.index+match[0].length)+snippet+text.slice(match.index+match[0].length);
}
return snippet+text;
}
function bridgeMarkup({csp,config,javascript}){
const zoom=Number(config?.textZoom);
const style=Number.isFinite(zoom)&&zoom>0&&zoom!==100?`<style>html{-webkit-text-size-adjust:${zoom}%;text-size-adjust:${zoom}%;font-size:${zoom}%}</style>`:'';
return`${csp?`<meta http-equiv="Content-Security-Policy" content="${escapeAttribute(csp)}">`:''}${javascript?`<script>${bridgeScript(config)}</script>`:''}${style}`;
}
const asciiMarkup=text=>String(text).replace(/[\u0080-￿]/g,c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0'));
function relayCsp({port,javascript=true,blockNetworkImage=false,loadsImages=true}){
const relay=`http://*.localhost:${port}`,images=!loadsImages?`'none'`:blockNetworkImage?'data: blob:':`${relay} data: blob:`;
return[`default-src 'none'`,`script-src ${javascript?`'unsafe-inline' 'unsafe-eval' ${relay} blob:`:`'none'`}`,`style-src 'unsafe-inline' ${relay} data:`,`img-src ${images}`,
`font-src ${relay} data:`,`media-src ${relay} data: blob:`,`connect-src ${relay}`,`frame-src ${relay} data: blob:`,`form-action ${relay}`,`worker-src ${relay} blob:`,
`manifest-src 'none'`,`object-src 'none'`].join('; ');
}
const ENCODE_SOURCE=`function (value) {
  var seen = [], HEX = '0123456789ABCDEF';
  function str(s) {
    var out = '"';
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      if (c === 34) out += '\\\\"'; else if (c === 92) out += '\\\\\\\\'; else if (c === 8) out += '\\\\b'; else if (c === 12) out += '\\\\f'; else if (c === 10) out += '\\\\n'; else if (c === 13) out += '\\\\r'; else if (c === 9) out += '\\\\t';
      else if (c < 32 || c === 60 || c === 0x2028 || c === 0x2029) out += '\\\\u' + HEX[c >> 12 & 15] + HEX[c >> 8 & 15] + HEX[c >> 4 & 15] + HEX[c & 15];
      else if (c >= 0xd800 && c <= 0xdfff) { var n = s.charCodeAt(i + 1); if (c <= 0xdbff && n >= 0xdc00 && n <= 0xdfff) { out += s.charAt(i) + s.charAt(i + 1); i++; } else out += String.fromCharCode(0xfffd); }
      else out += s.charAt(i);
    }
    return out + '"';
  }
  function conv(v, depth) {
    if (v === null) return 'null';
    var t = typeof v;
    if (t === 'boolean') return v ? 'true' : 'false';
    if (t === 'number') return isFinite(v) ? String(v) : undefined;
    if (t === 'string') return str(v);
    if (t !== 'object') return undefined;
    if (depth > 100) return undefined;
    if (seen.indexOf(v) >= 0) return 'null';
    seen.push(v);
    var parts = [], i, child;
    try {
      if (Array.isArray(v)) { for (i = 0; i < v.length; i++) { child = conv(v[i], depth + 1); parts.push(child === undefined ? 'null' : child); } return '[' + parts.join(',') + ']'; }
      var keys = Object.keys(v);
      for (i = 0; i < keys.length; i++) { child = conv(v[keys[i]], depth + 1); if (child !== undefined) parts.push(str(keys[i]) + ':' + child); }
      return '{' + parts.join(',') + '}';
    } catch (e) { return undefined; } finally { seen.pop(); }
  }
  var out = conv(value, 0);
  return out === undefined ? 'null' : out;
}`;
const encodeResult=new Function('return '+ENCODE_SOURCE)();
const BRIDGE=`(function () {
  'use strict';
  var C = __CONFIG__, encode = __ENCODE__, port = null, queue = [], consoleCount = 0, calls = 0, helloTries = 0, waiting = {}, R = C.resolve || null, RL = C.relay || null;
  /* a document the relay serves (C.relay): its synchronous calls are POSTs to its own slot, answered once the app answered (a JavaScript interface's return value, document.cookie,
     the app's shouldOverrideUrlLoading); the native XHR is kept before anything below wraps it */
  var XO = window.XMLHttpRequest && window.XMLHttpRequest.prototype, xhrOpen = XO && XO.open, xhrSend = XO && XO.send, xhrHeader = XO && XO.setRequestHeader;
  function relayCall(kind, payload) {
    var x = new XMLHttpRequest(); xhrOpen.call(x, 'POST', location.origin + '/__apkweb/' + kind, false); xhrHeader.call(x, 'content-type', 'text/plain');
    payload.key = RL.key; xhrSend.call(x, JSON.stringify(payload));
    if (x.status !== 200) throw new Error('relay ' + x.status);
    return JSON.parse(x.responseText);
  }
  function post(message) { if (port) { try { port.postMessage(message); } catch (e) { /* the page is gone */ } } else if (queue.length < 500) queue.push(message); }
  function text(value) {
    if (typeof value === 'string') return value;
    if (value instanceof Error) return value.stack || value.message || String(value);
    try { var s = JSON.stringify(value); return s === undefined ? String(value) : s; } catch (e) { return String(value); }
  }
  function limit(s, n) { s = String(s); return s.length > n ? s.slice(0, n) : s; }
  function hello() {
    if (port || helloTries++ > 5) return;
    try { parent.postMessage({ apkwebBridge: 'hello', loadId: C.loadId }, '*'); } catch (e) { /* no parent */ }
    setTimeout(hello, 150 * helloTries);
  }
  window.addEventListener('message', function (event) {
    var data = event.data;
    if (port || event.source !== parent || !data || data.apkwebBridge !== 'port' || data.loadId !== C.loadId || !event.ports || !event.ports[0]) return;
    port = event.ports[0]; port.onmessage = onCommand;
    post({ t: 'ready' });
    var pending = queue; queue = []; pending.forEach(post);
  });
  var commands = {};
  function onCommand(event) {
    var data = event.data;
    if (data && data.t === 'resource-result') { var waiter = waiting[data.rid]; if (waiter) { delete waiting[data.rid]; waiter(data); } return; }
    if (data && data.t === 'call' && typeof data.name === 'string' && Object.prototype.hasOwnProperty.call(commands, data.name)) { try { commands[data.name](data); } catch (e) { /* a command the document made impossible */ } return; }
    if (!data || data.t !== 'eval') return;
    try { var value = (0, eval)(String(data.script)); post({ t: 'eval-result', evalId: data.evalId, ok: true, json: limit(encode(value), 1048576) }); }
    catch (error) { post({ t: 'eval-result', evalId: data.evalId, ok: false, json: null }); }
  }
  /* console: Chromium's levels, mirrored to the app's WebChromeClient */
  ['log', 'info', 'warn', 'error', 'debug'].forEach(function (level) {
    var original = console[level];
    console[level] = function () {
      if (consoleCount++ < 1000) { try { post({ t: 'console', level: level, text: limit(Array.prototype.map.call(arguments, text).join(' '), 4096), source: location.href, line: 0 }); } catch (e) { /* never break the page for logging */ } }
      return original && original.apply(console, arguments);
    };
  });
  window.addEventListener('error', function (event) { if (consoleCount++ < 1000) post({ t: 'console', level: 'error', text: limit('Uncaught ' + (event.message || 'error'), 4096), source: String(event.filename || location.href), line: event.lineno | 0 }); });
  window.addEventListener('unhandledrejection', function (event) { if (consoleCount++ < 1000) post({ t: 'console', level: 'error', text: limit('Uncaught (in promise) ' + text(event.reason), 4096), source: location.href, line: 0 }); });
  /* title */
  /* The document is "committed" for the app once it is parsed and its DOMContentLoaded listeners ran: a navigation it starts from there reaches the app first, as on Android
     (shouldOverrideUrlLoading is asked before the Looper delivers onPageStarted of a document that navigates away while it loads). Titles are reported from then on. */
  var lastTitle = null, dom = false;
  function title() { if (!dom) return; var t = document.title || ''; if (t !== lastTitle) { lastTitle = t; post({ t: 'title', title: limit(t, 1024) }); } }
  function domReady() { if (dom) return; dom = true; lastTitle = document.title || ''; post({ t: 'dom', title: limit(lastTitle, 1024) }); metrics(); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function () { setTimeout(domReady, 0); }); else setTimeout(domReady, 0);
  try { new MutationObserver(title).observe(document, { childList: true, subtree: true, characterData: true }); } catch (e) { /* no observer */ }
  /* scroll position and content size (WebView.getScrollX/Y, getContentHeight), in CSS pixels = dp */
  var lastMetrics = '', metricsTimer = null;
  function metrics() {
    metricsTimer = null; if (!dom) return;
    var e = document.documentElement || {}, b = document.body || {};
    var m = { t: 'metrics', x: Math.round(window.scrollX || 0), y: Math.round(window.scrollY || 0), width: Math.max(e.scrollWidth || 0, b.scrollWidth || 0), height: Math.max(e.scrollHeight || 0, b.scrollHeight || 0), viewWidth: window.innerWidth || 0, viewHeight: window.innerHeight || 0 };
    var key = JSON.stringify(m); if (key !== lastMetrics) { lastMetrics = key; post(m); }
  }
  function metricsSoon() { if (metricsTimer === null) metricsTimer = setTimeout(metrics, 50); }
  window.addEventListener('scroll', metricsSoon, true); window.addEventListener('resize', metricsSoon); window.addEventListener('load', metricsSoon);
  commands.scrollTo = function (d) { window.scrollTo(Number(d.x) || 0, Number(d.y) || 0); metrics(); };
  commands.scrollBy = function (d) { window.scrollBy(Number(d.x) || 0, Number(d.y) || 0); metrics(); };
  /* WebView.postWebMessage: a MessageEvent on the window, with the origin of the app's side empty as on Android */
  commands.message = function (d) { window.dispatchEvent(new MessageEvent('message', { data: String(d.data), origin: '' })); };
  /* WebView.findAllAsync / findNext / clearMatches: the matches of the document's text, highlighted where the browser has the CSS Custom Highlight API */
  var found = [], active = -1;
  function paint() {
    try {
      if (!window.CSS || !CSS.highlights || typeof Highlight !== 'function') return;
      CSS.highlights.delete('apkweb-find'); CSS.highlights.delete('apkweb-find-active');
      if (!found.length) return;
      CSS.highlights.set('apkweb-find', new (Function.prototype.bind.apply(Highlight, [null].concat(found)))());
      if (found[active]) { CSS.highlights.set('apkweb-find-active', new Highlight(found[active])); var el = found[active].startContainer.parentElement; if (el && el.scrollIntoView) el.scrollIntoView({ block: 'nearest' }); }
    } catch (e) { /* highlighting is cosmetic */ }
  }
  commands.find = function (d) {
    found = []; active = -1;
    var needle = String(d.text || '').toLowerCase();
    if (needle && document.body) {
      var walker = document.createTreeWalker(document.body, 4), node;
      while ((node = walker.nextNode()) && found.length < 1000) {
        var parent = node.parentElement; if (parent && /^(SCRIPT|STYLE|NOSCRIPT)$/.test(parent.tagName)) continue;
        var hay = node.nodeValue.toLowerCase(), at = hay.indexOf(needle);
        while (at >= 0 && found.length < 1000) { var range = document.createRange(); range.setStart(node, at); range.setEnd(node, at + needle.length); found.push(range); at = hay.indexOf(needle, at + needle.length); }
      }
      if (found.length) active = 0;
    }
    paint(); post({ t: 'find', fid: d.fid | 0, active: Math.max(active, 0), count: found.length });
  };
  commands.findNext = function (d) { if (found.length) { active = (active + (d.forward === false ? found.length - 1 : 1)) % found.length; paint(); } post({ t: 'find', fid: d.fid | 0, active: Math.max(active, 0), count: found.length }); };
  commands.clearMatches = function () { found = []; active = -1; paint(); };
  try { var findStyle = document.createElement('style'); findStyle.textContent = '::highlight(apkweb-find){background:#ffff00;color:#000}::highlight(apkweb-find-active){background:#ff9632;color:#000}'; (document.head || document.documentElement).appendChild(findStyle); } catch (e) { /* no style */ }
  /* dialogs: no allow-modals in the sandbox, so alert is reported and does not block; confirm and prompt need the synchronous bridge */
  window.alert = function (message) { post({ t: 'dialog', kind: 'alert', text: limit(message === undefined ? '' : message, 4096) }); };
  window.confirm = function (message) { post({ t: 'dialog', kind: 'confirm', text: limit(message === undefined ? '' : message, 4096) }); return false; };
  window.prompt = function (message, value) { post({ t: 'dialog', kind: 'prompt', text: limit(message === undefined ? '' : message, 4096), value: limit(value === undefined ? '' : value, 4096) }); return null; };
  window.open = function (url) { var u = url === undefined || url === '' ? 'about:blank' : absolute(url) || String(url); post({ t: 'popup', url: limit(u, 8192), gesture: !!(navigator.userActivation && navigator.userActivation.isActive) }); return null; };
  /* @JavascriptInterface objects. An argument travels as Android's Java bridge sees it: a string, a number, a boolean, null, undefined ({ u: 1 }), an array of those ({ a: [...] }),
     or some other object ({ o: 1 }: Java receives null, or "undefined" for a String parameter). */
  function wire(a) {
    if (a === null) return null;
    var t = typeof a;
    if (t === 'string') return limit(a, 65536);
    if (t === 'number' || t === 'boolean') return a;
    if (t === 'undefined') return { u: 1 };
    if (Array.isArray(a)) return { a: Array.prototype.slice.call(a, 0, 4096).map(function (v) { return v === null ? null : typeof v === 'string' ? limit(v, 65536) : typeof v === 'number' || typeof v === 'boolean' ? v : typeof v === 'undefined' ? { u: 1 } : { o: 1 }; }) };
    return { o: 1 };
  }
  var names = C.interfaces || {};
  Object.keys(names).forEach(function (name) {
    if (!/^[A-Za-z_$][\\w$]{0,63}$/.test(name) || name === '__proto__' || name === 'constructor') return;
    var object = {};
    (names[name] || []).forEach(function (method) {
      Object.defineProperty(object, method, { enumerable: true, value: function () {
        if (++calls > 5000) return undefined;
        var args = Array.prototype.slice.call(arguments, 0, 32).map(wire);
        if (RL) {   /* as on Android: the page waits until the method returned on the app's JavaBridge thread, and gets its value */
          var answer = null;
          try { answer = relayCall('js', { name: name, method: method, args: args }); } catch (e) { answer = null; }
          if (answer && answer.ok) return answer.undefined ? undefined : answer.value;
          if (answer && answer.missing) throw new Error('Method not found');
          if (answer && answer.thrown) throw new Error(answer.thrown);
          if (answer) return undefined;
        }
        post({ t: 'js', name: name, method: method, args: args });
        return undefined;
      } });
    });
    try { Object.defineProperty(window, name, { value: object, configurable: true, writable: false, enumerable: false }); } catch (e) { /* a name the document already owns */ }
  });
  /* DOM storage: off means null (as in Android), on means an in-memory Storage (an opaque origin has no persistent one) */
  function memoryStorage() {
    var data = Object.create(null), api = {
      getItem: function (k) { k = String(k); return k in data ? data[k] : null; }, setItem: function (k, v) { data[String(k)] = String(v); },
      removeItem: function (k) { delete data[String(k)]; }, clear: function () { data = Object.create(null); }, key: function (i) { return Object.keys(data)[i] === undefined ? null : Object.keys(data)[i]; }
    };
    Object.defineProperty(api, 'length', { get: function () { return Object.keys(data).length; } });
    return api;
  }
  /* DOM storage belongs to the origin of the document's URL, kept by the lab's WebView profile (the frame itself is an opaque origin with no storage): the values arrive with
     the document and every change is reported. A document with no origin of its own (loadData, about:blank) has none, and reading the property throws as in Chromium. */
  var S = C.storage || null;
  function profileStorage(area, initial) {
    var data = Object.create(null), k;
    for (k in initial) if (Object.prototype.hasOwnProperty.call(initial, k)) data[k] = String(initial[k]);
    var api = {
      getItem: function (key) { key = String(key); return key in data ? data[key] : null; },
      setItem: function (key, value) { key = String(key); value = String(value); data[key] = value; post({ t: 'storage', area: area, op: 'set', key: limit(key, 4096), value: limit(value, 1048576) }); },
      removeItem: function (key) { key = String(key); if (key in data) { delete data[key]; post({ t: 'storage', area: area, op: 'remove', key: limit(key, 4096) }); } },
      clear: function () { data = Object.create(null); post({ t: 'storage', area: area, op: 'clear' }); }, key: function (i) { var keys = Object.keys(data); return keys[i] === undefined ? null : keys[i]; }
    };
    Object.defineProperty(api, 'length', { get: function () { return Object.keys(data).length; } });
    return api;
  }
  ['localStorage', 'sessionStorage'].forEach(function (name) {
    try {
      var area = name === 'localStorage' ? 'local' : 'session', value = !C.domStorage ? null : S ? profileStorage(area, S[area] || {}) : undefined;
      Object.defineProperty(window, name, { configurable: true, get: function () {
        if (value === undefined) throw new DOMException("Failed to read the '" + name + "' property from 'Window': Storage is disabled inside 'data:' URLs.", 'SecurityError');
        return value;
      } });
    } catch (e) { /* not definable */ }
  });
  /* document.cookie of a document the relay serves: read from and written to the app's CookieManager at the moment of the access (its requests change it too) */
  if (RL) {
    try {
      Object.defineProperty(document, 'cookie', { configurable: true,
        get: function () { try { var a = relayCall('cookie', { op: 'get' }); return a && typeof a.value === 'string' ? a.value : ''; } catch (e) { return ''; } },
        set: function (text) { try { relayCall('cookie', { op: 'set', value: limit(String(text), 4096) }); } catch (e) { /* the relay is gone */ } } });
    } catch (e) { /* not definable */ }
  }
  /* document.cookie: the cookies of the lab's CookieManager for the document's URL (not the browser's jar, which an opaque origin cannot use); assignments go to the CookieManager */
  if (C.cookies && !RL) (function () {
    var jar = Object.create(null);
    String(C.cookies.value || '').split(/;\\s*/).forEach(function (pair) { var at = pair.indexOf('='); if (pair) jar[at < 0 ? '' : pair.slice(0, at)] = at < 0 ? pair : pair.slice(at + 1); });
    try {
      Object.defineProperty(document, 'cookie', { configurable: true,
        get: function () { return Object.keys(jar).map(function (name) { return name === '' ? jar[name] : name + '=' + jar[name]; }).join('; '); },
        set: function (text) {
          text = String(text); if (!C.cookies.accept) return;
          var parts = text.split(';'), first = parts[0].trim(), at = first.indexOf('='), name = at < 0 ? '' : first.slice(0, at).trim(), value = at < 0 ? first : first.slice(at + 1).trim(), gone = false;
          for (var i = 1; i < parts.length; i++) {
            var attribute = parts[i].trim().toLowerCase();
            if (/^max-age=/.test(attribute) && Number(attribute.slice(8)) <= 0) gone = true;
            if (/^expires=/.test(attribute)) { var when = Date.parse(parts[i].trim().slice(8)); if (!isNaN(when) && when <= Date.now()) gone = true; }
            if (attribute === 'httponly') return;   // a script cannot set an HttpOnly cookie
          }
          if (gone) delete jar[name]; else jar[name] = value;
          post({ t: 'cookie', value: limit(text, 4096) });
        } });
    } catch (e) { /* not definable */ }
  })();
  /* what a sandboxed frame is never given by the browser reaches the app instead: WebChromeClient decides */
  var asks = {}, nextAsk = 0;
  function ask2(message, done) { var id = ++nextAsk; asks[id] = done; message.aid = id; post(message); }
  commands.answer = function (d) { var done = asks[d.aid]; if (done) { delete asks[d.aid]; done(d); } };
  try {
    var geo = {
      getCurrentPosition: function (ok, fail) {
        ask2({ t: 'geolocation' }, function (d) {
          if (d.allowed && d.position) { if (typeof ok === 'function') ok({ coords: { latitude: d.position.latitude, longitude: d.position.longitude, accuracy: d.position.accuracy, altitude: null, altitudeAccuracy: null, heading: null, speed: null }, timestamp: Date.now() }); }
          else if (typeof fail === 'function') fail({ code: d.allowed ? 2 : 1, message: d.allowed ? 'Position unavailable' : 'User denied Geolocation', PERMISSION_DENIED: 1, POSITION_UNAVAILABLE: 2, TIMEOUT: 3 });
        });
      },
      watchPosition: function (ok, fail) { geo.getCurrentPosition(ok, fail); return ++nextAsk; }, clearWatch: function () {}
    };
    Object.defineProperty(navigator, 'geolocation', { configurable: true, get: function () { return geo; } });
  } catch (e) { /* not definable */ }
  try {
    var media = { getUserMedia: function (constraints) {
      return new Promise(function (resolve, reject) {
        var resources = []; if (constraints && constraints.video) resources.push('video'); if (constraints && constraints.audio) resources.push('audio');
        if (!resources.length) { reject(new TypeError("Failed to execute 'getUserMedia' on 'MediaDevices': At least one of audio and video must be requested")); return; }
        ask2({ t: 'permission', resources: resources }, function (d) { reject(new DOMException(d.granted ? 'Could not start video source' : 'Permission denied', d.granted ? 'NotReadableError' : 'NotAllowedError')); });
      });
    }, enumerateDevices: function () { return Promise.resolve([]); }, addEventListener: function () {}, removeEventListener: function () {} };
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, get: function () { return media; } });
  } catch (e) { /* not definable */ }
  /* <input type=file>: WebChromeClient.onShowFileChooser picks; the files come back as bytes */
  document.addEventListener('click', function (event) {
    var input = event.target && event.target.closest ? event.target.closest('input[type=file]') : null;
    if (!input && event.target && event.target.closest) { var label = event.target.closest('label'); var control = label && (label.control || label.querySelector('input[type=file]')); if (control && control.type === 'file') input = control; }
    if (!input || input.tagName !== 'INPUT' || String(input.type).toLowerCase() !== 'file' || input.disabled || event.defaultPrevented) return;
    event.preventDefault();
    ask2({ t: 'chooser', accept: limit(input.getAttribute('accept') || '', 1024), multiple: !!input.multiple, capture: input.hasAttribute('capture') }, function (d) {
      if (!Array.isArray(d.files) || !d.files.length || typeof DataTransfer !== 'function') return;
      try {
        var transfer = new DataTransfer();
        d.files.forEach(function (f) { transfer.items.add(new File([f.bytes], String(f.name || 'file'), { type: String(f.type || '') })); });
        input.files = transfer.files;
        input.dispatchEvent(new Event('input', { bubbles: true })); input.dispatchEvent(new Event('change', { bubbles: true }));
      } catch (e) { /* the files could not be set */ }
    });
  }, true);
  if (C.userAgent) { try { Object.defineProperty(navigator, 'userAgent', { get: function () { return C.userAgent; }, configurable: true }); Object.defineProperty(navigator, 'appVersion', { get: function () { return C.userAgent.replace(/^Mozilla\\//, ''); }, configurable: true }); } catch (e) { /* not definable */ } }
  /* navigations the document starts are the app's to allow: shouldOverrideUrlLoading */
  function absolute(url) { try { return new URL(url, (R && R.base) || document.baseURI).href; } catch (e) { return null; } }
  function navigate(url, method, body, gesture) { post({ t: 'navigate', url: limit(url, 8192), method: method, body: body === null ? null : limit(body, 65536), gesture: !!gesture, title: limit(document.title || '', 1024) }); }
  /* a document the relay serves navigates by itself (its POST bodies, multipart forms, scripted navigations reach the relay intact); the app is asked first, synchronously, as on Android */
  if (RL) {
    try {
      if (window.navigation && window.navigation.addEventListener) window.navigation.addEventListener('navigate', function (event) {
        if (event.hashChange || event.downloadRequest !== null || event.destination.sameDocument) return;
        var url = event.destination.url; if (!url || /^(javascript|about|data|blob):/i.test(url)) return;
        var answer = null, again = event.navigationType === 'reload' || event.navigationType === 'traverse';
        try { answer = relayCall('nav', { url: limit(url, 8192), method: event.formData ? 'POST' : 'GET', user: !!event.userInitiated, reload: again }); } catch (e) { return; }
        if (answer && answer.allow === false && event.cancelable) event.preventDefault();
      });
    } catch (e) { /* no Navigation API: the document's own navigations are not reported (docs/NETWORK.md) */ }
    /* a URL a script builds for another origin goes to that origin's slot (the relay answers /__apkweb/go with a redirect to it); this document's own URLs already resolve to its slot */
    var mapUrl = function (u) {
      var abs; try { abs = new URL(String(u), document.baseURI); } catch (e) { return u; }
      if ((abs.protocol !== 'http:' && abs.protocol !== 'https:') || abs.origin === location.origin || /\\.localhost(:\\d+)?$/i.test(abs.host)) return u;
      return location.origin + '/__apkweb/go?u=' + encodeURIComponent(abs.href);
    };
    var relayFetch = window.fetch ? window.fetch.bind(window) : null;
    if (relayFetch) window.fetch = function (input, init) {
      try {
        if (typeof input === 'string' || (typeof URL !== 'undefined' && input instanceof URL)) input = mapUrl(input);
        else if (typeof Request !== 'undefined' && input instanceof Request) { var m = mapUrl(input.url); if (m !== input.url) input = new Request(m, input); }
      } catch (e) { /* left as it is: the policy refuses it */ }
      return relayFetch(input, init);
    };
    if (XO) XO.open = function (method, url) { var args = Array.prototype.slice.call(arguments); if (args.length > 1) args[1] = mapUrl(url); return xhrOpen.apply(this, args); };
    var nativeSet = window.Element && window.Element.prototype.setAttribute, relayTags = { IMG: 'src', SOURCE: 'src', AUDIO: 'src', VIDEO: 'src', TRACK: 'src', SCRIPT: 'src', LINK: 'href', IFRAME: 'src' };
    var relayGuard = function (name, prop) {
      var proto = window[name] && window[name].prototype, descriptor = proto && Object.getOwnPropertyDescriptor(proto, prop);
      if (!descriptor || !descriptor.set) return;
      Object.defineProperty(proto, prop, { configurable: true, enumerable: descriptor.enumerable, get: descriptor.get, set: function (value) { descriptor.set.call(this, mapUrl(value)); } });
    };
    relayGuard('HTMLImageElement', 'src'); relayGuard('HTMLSourceElement', 'src'); relayGuard('HTMLMediaElement', 'src'); relayGuard('HTMLTrackElement', 'src');
    relayGuard('HTMLScriptElement', 'src'); relayGuard('HTMLLinkElement', 'href'); relayGuard('HTMLIFrameElement', 'src');
    if (nativeSet) window.Element.prototype.setAttribute = function (name, value) {
      var prop = relayTags[this.tagName]; if (prop && String(name).toLowerCase() === prop) return nativeSet.call(this, name, mapUrl(value));
      return nativeSet.apply(this, arguments);
    };
    document.addEventListener('securitypolicyviolation', function (event) {
      if (consoleCount++ < 1000) post({ t: 'console', level: 'warn', text: limit('Refused to load ' + (event.blockedURI || 'a resource') + ' (' + event.effectiveDirective + '): a WebView document the relay serves reaches the network only through the relay', 4096), source: String(event.sourceFile || location.href), line: event.lineNumber | 0 });
    });
  }
  if (!RL) document.addEventListener('click', function (event) {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    var anchor = event.target && event.target.closest ? event.target.closest('a[href]') : null;
    if (!anchor) return;
    var href = anchor.getAttribute('href');
    if (anchor.hasAttribute('download')) {   // a download is the app's DownloadListener's to take (the sandbox has no allow-downloads)
      var target = href ? absolute(href) : null; if (!target) return;
      event.preventDefault(); post({ t: 'download', url: limit(target, 8192), name: limit(anchor.getAttribute('download') || '', 512) }); return;
    }
    if (!href || href.charAt(0) === '#' || /^javascript:/i.test(href)) return;
    var url = absolute(href); if (!url) return;
    event.preventDefault(); navigate(url, 'GET', null, event.isTrusted === true);
  }, true);
  if (!RL) document.addEventListener('submit', function (event) {
    if (event.defaultPrevented) return;
    var form = event.target, submitter = event.submitter;
    var method = String((submitter && submitter.getAttribute('formmethod')) || form.getAttribute('method') || 'GET').toUpperCase();
    var encoding = String((submitter && submitter.getAttribute('formenctype')) || form.getAttribute('enctype') || 'application/x-www-form-urlencoded').toLowerCase();
    if (encoding !== 'application/x-www-form-urlencoded' || (method !== 'GET' && method !== 'POST')) return;   // multipart and dialog forms are not representable: the frame submits them itself
    var data = new FormData(form), pairs = new URLSearchParams();
    var ok = true; data.forEach(function (value, key) { if (typeof value !== 'string') ok = false; else pairs.append(key, value); });
    if (!ok) return;
    var target = absolute((submitter && submitter.getAttribute('formaction')) || form.getAttribute('action') || document.baseURI); if (!target) return;
    event.preventDefault();
    if (method === 'GET') { var u = new URL(target); u.search = pairs.toString(); navigate(u.href, 'GET', null, true); } else navigate(target, 'POST', pairs.toString(), true);
  }, true);
  if (!RL) try {
    if (window.navigation && window.navigation.addEventListener) window.navigation.addEventListener('navigate', function (event) {
      if (!event.cancelable || event.hashChange || event.downloadRequest !== null || event.destination.sameDocument || event.navigationType === 'reload' || event.navigationType === 'traverse') return;
      var url = event.destination.url; if (!url || /^(javascript|about):/i.test(url)) return;
      event.preventDefault(); navigate(url, event.formData ? 'POST' : 'GET', null, event.userInitiated);
    });
  } catch (e) { /* no Navigation API: clicks and submits above still work */ }
  /* sub-resources (phase 3): when the document comes from the APK or the app intercepts requests, the lab answers them instead of the network */
  if (R) (function () {
    var nextRid = 0, local = /^(data|blob|about|javascript):/i, srcState = new WeakMap(), xhrState = new WeakMap();
    function resolveUrl(u) { try { return new URL(String(u), R.base || document.baseURI).href; } catch (e) { return null; } }
    function ask(url, method) {
      return new Promise(function (resolve, reject) {
        var id = ++nextRid; if (id > 5000) { reject(new TypeError('Failed to fetch')); return; }
        waiting[id] = resolve; post({ t: 'resource', rid: id, url: limit(url, 8192), method: method });
        setTimeout(function () { if (waiting[id]) { delete waiting[id]; reject(new TypeError('Failed to fetch')); } }, 30000);
      });
    }
    function mimeOf(res) { return String(res.mime || 'application/octet-stream') + (res.encoding && !/charset/i.test(res.mime || '') ? '; charset=' + res.encoding : ''); }
    function textOf(res) { try { return new TextDecoder(res.encoding || 'utf-8').decode(res.bytes); } catch (e) { return new TextDecoder().decode(res.bytes); } }
    function dataUrl(res) { var s = '', b = res.bytes; for (var i = 0; i < b.length; i += 32768) s += String.fromCharCode.apply(null, b.subarray(i, i + 32768)); return 'data:' + String(res.mime || 'application/octet-stream').split(';')[0] + ';base64,' + btoa(s); }
    var nativeFetch = window.fetch ? window.fetch.bind(window) : null;
    if (nativeFetch) window.fetch = function (input, init) {
      try {
        var isRequest = typeof Request !== 'undefined' && input instanceof Request, url = resolveUrl(isRequest ? input.url : input);
        var method = String((init && init.method) || (isRequest && input.method) || 'GET').toUpperCase();
        if (!url || local.test(url)) return nativeFetch(input, init);
        return ask(url, method).then(function (res) {
          if (res.passthrough) return nativeFetch(isRequest ? input : url, init);
          if (res.failed) throw new TypeError('Failed to fetch');
          var status = res.status >= 200 && res.status <= 599 ? res.status : 502, empty = status === 204 || status === 205 || status === 304 || method === 'HEAD';
          var response = new Response(empty ? null : res.bytes, { status: status, statusText: res.reason || '', headers: { 'content-type': mimeOf(res) } });
          try { Object.defineProperty(response, 'url', { value: url }); } catch (e) { /* read-only in this engine */ }
          return response;
        });
      } catch (e) { return Promise.reject(e); }
    };
    var XP = window.XMLHttpRequest && window.XMLHttpRequest.prototype;
    if (XP) {
      var nativeOpen = XP.open, nativeSend = XP.send;
      var finish = function (x, state, res) {
        var type = x.responseType || '', ok = !res.failed, status = ok ? res.status : 0, headers = ok ? 'content-type: ' + mimeOf(res) + '\\r\\n' : '', value = null;
        try { if (ok) value = type === 'arraybuffer' ? res.bytes.buffer.slice(0) : type === 'blob' ? new Blob([res.bytes], { type: res.mime }) : type === 'json' ? JSON.parse(textOf(res)) : textOf(res); } catch (e) { value = null; }
        var def = function (name, v) { try { Object.defineProperty(x, name, { configurable: true, get: function () { return v; } }); } catch (e) { /* not definable */ } };
        def('readyState', 4); def('status', status); def('statusText', ok ? (res.reason || '') : ''); def('responseURL', ok ? state.url : ''); def('response', value);
        def('responseText', type === '' || type === 'text' ? (ok ? value : '') : ''); def('responseXML', null);
        x.getResponseHeader = function (name) { return ok && String(name).toLowerCase() === 'content-type' ? mimeOf(res) : null; };
        x.getAllResponseHeaders = function () { return headers; };
        var fire = function (name) { try { x.dispatchEvent(typeof ProgressEvent === 'function' ? new ProgressEvent(name) : new Event(name)); } catch (e) { /* no events */ } };
        fire('readystatechange'); fire(ok ? 'load' : 'error'); fire('loadend');
      };
      XP.open = function (method, url, async) {
        var abs = resolveUrl(url), args = Array.prototype.slice.call(arguments);
        if (abs && arguments.length > 1) args[1] = abs;
        xhrState.set(this, abs && !local.test(abs) && async !== false ? { method: String(method).toUpperCase(), url: abs } : null);
        return nativeOpen.apply(this, args);
      };
      XP.send = function (body) {
        var x = this, state = xhrState.get(x);
        if (!state) return nativeSend.apply(x, arguments);
        ask(state.url, state.method).then(function (res) {
          if (res.passthrough) { nativeSend.call(x, body); return; }
          finish(x, state, res);
        }, function () { finish(x, state, { failed: true }); });
      };
    }
    /* elements that load a URL: the answer replaces the URL before the browser can fetch it */
    var nativeSetAttribute = window.Element && window.Element.prototype.setAttribute;
    function commit(element, prop, value) { if (nativeSetAttribute) nativeSetAttribute.call(element, prop, value); }
    function setResolved(element, prop, kind, value) {
      var url = resolveUrl(value);
      if (!url || local.test(String(value))) { srcState.delete(element); commit(element, prop, value); return; }
      var token = {}; srcState.set(element, { prop: prop, url: url, token: token });
      ask(url, 'GET').then(function (res) {
        var current = srcState.get(element); if (!current || current.token !== token) return;
        var event = function (name) { try { element.dispatchEvent(new Event(name)); } catch (e) { /* no events */ } };
        if (res.passthrough || res.failed) { commit(element, prop, url); return; }
        if (kind === 'script') { element.text = textOf(res); event('load'); }
        else if (kind === 'style') { var style = document.createElement('style'); style.textContent = textOf(res); if (element.parentNode) element.parentNode.insertBefore(style, element.nextSibling); else (document.head || document.documentElement).appendChild(style); event('load'); }
        else commit(element, prop, dataUrl(res));
      }, function () { commit(element, prop, url); });
    }
    function guard(name, prop, kind) {
      var proto = window[name] && window[name].prototype, descriptor = proto && Object.getOwnPropertyDescriptor(proto, prop);
      if (!descriptor || !descriptor.set) return;
      Object.defineProperty(proto, prop, { configurable: true, enumerable: descriptor.enumerable,
        get: function () { var known = srcState.get(this); return known && known.prop === prop ? known.url : descriptor.get.call(this); },
        set: function (value) { setResolved(this, prop, kind, value); } });
    }
    guard('HTMLImageElement', 'src', 'media'); guard('HTMLSourceElement', 'src', 'media'); guard('HTMLMediaElement', 'src', 'media'); guard('HTMLTrackElement', 'src', 'media');
    guard('HTMLScriptElement', 'src', 'script'); guard('HTMLLinkElement', 'href', 'style');
    var tagKinds = { IMG: ['src', 'media'], SOURCE: ['src', 'media'], AUDIO: ['src', 'media'], VIDEO: ['src', 'media'], TRACK: ['src', 'media'], SCRIPT: ['src', 'script'], LINK: ['href', 'style'] };
    if (window.Element && nativeSetAttribute) window.Element.prototype.setAttribute = function (name, value) {
      var entry = tagKinds[this.tagName], lower = String(name).toLowerCase();
      if (entry && entry[0] === lower && (lower !== 'href' || /stylesheet/i.test(this.getAttribute('rel') || ''))) { setResolved(this, lower, entry[1], value); return; }
      return nativeSetAttribute.apply(this, arguments);
    };
    /* markup inserted by script (innerHTML, insertAdjacentHTML) is parsed by the browser, which starts its loads at once; the answer replaces them afterwards */
    try {
      new MutationObserver(function (records) {
        records.forEach(function (record) {
          Array.prototype.forEach.call(record.addedNodes || [], function (node) {
            if (!node || node.nodeType !== 1) return;
            var all = [node].concat(Array.prototype.slice.call(node.querySelectorAll ? node.querySelectorAll('img[src],source[src],audio[src],video[src],track[src],link[rel~=stylesheet][href]') : []));
            all.forEach(function (element) {
              var entry = tagKinds[element.tagName]; if (!entry || srcState.has(element) || element.tagName === 'SCRIPT') return;
              var value = element.getAttribute(entry[0]); if (!value || local.test(value)) return;
              setResolved(element, entry[0], entry[1], value);
            });
          });
        });
      }).observe(document, { childList: true, subtree: true });
    } catch (e) { /* no observer */ }
  })();
  hello();
})();`;

}, new URL("../webview-bridge.js?v=c69b9d5d6e0e", __base).href],
"webview-resources.js": [(__e, __r, __m) => {
__def(__e, { MAX_RESOURCES: () => MAX_RESOURCES, MAX_CSS_DEPTH: () => MAX_CSS_DEPTH, RESOURCE_MAX_BYTES: () => RESOURCE_MAX_BYTES, mimeForPath: () => mimeForPath, ASSET_PREFIX: () => ASSET_PREFIX, assetEntry: () => assetEntry, toBase64: () => toBase64, dataUrl: () => dataUrl, tags: () => tags, rewriteCss: () => rewriteCss, rewriteDocument: () => rewriteDocument });

const MAX_RESOURCES=256;
const MAX_CSS_DEPTH=3;
const RESOURCE_MAX_BYTES=8*1024*1024;
const MIME={
html:'text/html',htm:'text/html',xhtml:'application/xhtml+xml',css:'text/css',js:'text/javascript',mjs:'text/javascript',json:'application/json',txt:'text/plain',xml:'text/xml',
svg:'image/svg+xml',png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',gif:'image/gif',webp:'image/webp',avif:'image/avif',ico:'image/x-icon',bmp:'image/bmp',
woff:'font/woff',woff2:'font/woff2',ttf:'font/ttf',otf:'font/otf',mp3:'audio/mpeg',ogg:'audio/ogg',wav:'audio/wav',m4a:'audio/mp4',mp4:'video/mp4',webm:'video/webm',wasm:'application/wasm',
};
const mimeForPath=path=>MIME[String(path).split(/[?#]/)[0].split('.').pop().toLowerCase()]??'application/octet-stream';
const ASSET_PREFIX='file:///android_asset/';
function assetEntry(url){
const text=String(url);
if(!text.startsWith(ASSET_PREFIX))return null;
let path;
try{path=decodeURIComponent(text.slice(ASSET_PREFIX.length).split(/[?#]/)[0]);}catch{return null;}
const parts=[];
for(const part of path.split('/')){
if(part===''||part==='.')continue;
if(part==='..'){if(!parts.length)return null;parts.pop();continue;}
parts.push(part);
}
return parts.length?'assets/'+parts.join('/'):null;
}
function toBase64(bytes){
let out='';
for(let i=0;i<bytes.length;i+=0x8000)out+=String.fromCharCode.apply(null,bytes.subarray(i,i+0x8000));
return btoa(out);
}
const dataUrl=(mime,bytes)=>`data:${String(mime||'application/octet-stream').split(';')[0].trim()};base64,${toBase64(bytes)}`;
const decoder=new TextDecoder('utf-8');
const textOf=bytes=>decoder.decode(bytes);
const RAW_TEXT=new Set(['script','style','textarea','title','xmp','noembed','noframes','plaintext']);
const MEDIA_SRC={img:['src'],source:['src'],video:['src','poster'],audio:['src'],track:['src']};
const escapeAttribute=text=>String(text).replace(/&/g,'&amp;').replace(/"/g,'&quot;');
const unescapeAttribute=text=>String(text).replace(/&quot;/g,'"').replace(/&#39;/g,"'").replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&amp;/g,'&');
const inlineScript=text=>text.replace(/<\/(script)/gi,'<\\/$1').replace(/<!--/g,'<\\!--');
const inlineStyle=text=>text.replace(/<\/(style)/gi,'<\\/$1');
function*tags(html){
const n=html.length;
let i=0;
while(i<n){
const lt=html.indexOf('<',i);
if(lt<0)return;
if(html.startsWith('<!--',lt)){const end=html.indexOf('-->',lt+4);i=end<0?n:end+3;continue;}
if(html[lt+1]==='!'||html[lt+1]==='?'||html[lt+1]==='/'){const end=html.indexOf('>',lt+1);i=end<0?n:end+1;continue;}
const nameMatch=/^[A-Za-z][^\s/>]*/.exec(html.slice(lt+1,lt+64));
if(!nameMatch){i=lt+1;continue;}
const name=nameMatch[0].toLowerCase(),attrs=[];
let p=lt+1+nameMatch[0].length;
for(;;){
while(p<n&&/[\s/]/.test(html[p]))p++;
if(p>=n)break;
if(html[p]==='>'){p++;break;}
const nameStart=p;
while(p<n&&!/[\s=/>]/.test(html[p]))p++;
if(p===nameStart){p++;continue;}
const attr={name:html.slice(nameStart,p).toLowerCase(),start:nameStart,value:null,valueStart:-1,valueEnd:-1};
let q=p;while(q<n&&/\s/.test(html[q]))q++;
if(html[q]==='='){
q++;while(q<n&&/\s/.test(html[q]))q++;
if(html[q]==='"'||html[q]==="'"){const close=html.indexOf(html[q],q+1);const end=close<0?n:close;attr.valueStart=q+1;attr.valueEnd=end;attr.value=unescapeAttribute(html.slice(q+1,end));p=close<0?n:close+1;}
else{let e=q;while(e<n&&!/[\s>]/.test(html[e]))e++;attr.valueStart=q;attr.valueEnd=e;attr.value=unescapeAttribute(html.slice(q,e));p=e;}
}
attr.end=p;attrs.push(attr);
}
const tag={name,start:lt,end:p,attrs,content:null,close:null};
if(RAW_TEXT.has(name)){
const closeAt=html.toLowerCase().indexOf('</'+name,p);
const contentEnd=closeAt<0?n:closeAt,closeEnd=closeAt<0?n:(html.indexOf('>',closeAt)<0?n:html.indexOf('>',closeAt)+1);
tag.content={start:p,end:contentEnd};tag.close={start:contentEnd,end:closeEnd};p=closeEnd;
}
yield tag;
i=p;
}
}
const attrOf=(tag,name)=>tag.attrs.find(a=>a.name===name);
const skippable=value=>!value||/^(#|data:|blob:|javascript:|about:|mailto:|tel:)/i.test(value.trim());
const absolute=(value,base)=>{try{return new URL(value.trim(),base).href;}catch{return null;}};
const tokens=value=>String(value??'').toLowerCase().split(/\s+/).filter(Boolean);
async function rewriteCss(css,{base,resolve,depth=0,budget={left:MAX_RESOURCES}}){
const edits=[];
const importPattern=/@import\s+(?:url\(\s*(['"]?)([^'")]+)\1\s*\)|(['"])([^'"]+)\3)\s*([^;]*);/gi;
for(const m of css.matchAll(importPattern)){
const target=m[2]??m[4],url=skippable(target)?null:absolute(target,base);
if(!url||depth>=MAX_CSS_DEPTH||budget.left--<=0)continue;
edits.push((async()=>{
const result=await resolve(url,'style');if(!result||result.status>=400)return null;
const inner=await rewriteCss(textOf(result.bytes),{base:url,resolve,depth:depth+1,budget});
return{start:m.index,end:m.index+m[0].length,text:(m[5].trim()?`@media ${m[5].trim()} {\n`:'')+inner+(m[5].trim()?'\n}':'')};
})());
}
const importRanges=(await Promise.all(edits.splice(0))).filter(Boolean);
for(const m of css.matchAll(/url\(\s*(['"]?)([^'")]*)\1\s*\)/gi)){
if(importRanges.some(e=>m.index>=e.start&&m.index<e.end)||/@import\s+$/i.test(css.slice(Math.max(0,m.index-12),m.index)))continue;
const url=skippable(m[2])?null:absolute(m[2],base);
if(!url||budget.left--<=0)continue;
edits.push((async()=>{
const result=await resolve(url,'image');if(!result||result.status>=400)return null;
return{start:m.index,end:m.index+m[0].length,text:`url("${dataUrl(result.mime,result.bytes)}")`};
})());
}
const all=[...importRanges,...(await Promise.all(edits)).filter(Boolean)].sort((a,b)=>a.start-b.start);
let out='',at=0;
for(const e of all){if(e.start<at)continue;out+=css.slice(at,e.start)+e.text;at=e.end;}
return out+css.slice(at);
}
async function rewriteDocument(html,{base,resolve}){
const text=String(html),budget={left:MAX_RESOURCES},stats={resolved:0,passthrough:0,failed:0};
let docBase=base;
const found=[...tags(text)];
const baseTag=found.find(t=>t.name==='base'&&attrOf(t,'href'));
if(baseTag){const resolved=absolute(attrOf(baseTag,'href').value,base);if(resolved)docBase=resolved;}
const count=outcome=>{stats[outcome]++;};
const fetchOne=async(url,kind)=>{
const result=await resolve(url,kind);
if(!result){count('passthrough');return null;}
if(result.status>=400||!result.bytes){count('failed');return null;}
count('resolved');return result;
};
const jobs=[];
for(const tag of found){
const take=()=>budget.left-->0;
if(MEDIA_SRC[tag.name]){
for(const name of MEDIA_SRC[tag.name]){
const attr=attrOf(tag,name);if(!attr||attr.value===null||skippable(attr.value))continue;
const url=absolute(attr.value,docBase);if(!url||!take())continue;
jobs.push(fetchOne(url,name==='poster'?'image':tag.name==='img'?'image':'media').then(r=>r&&{start:attr.valueStart,end:attr.valueEnd,text:escapeAttribute(dataUrl(r.mime,r.bytes))}));
}
}else if(tag.name==='script'){
const attr=attrOf(tag,'src');if(!attr||attr.value===null||skippable(attr.value))continue;
const url=absolute(attr.value,docBase);if(!url||!take())continue;
jobs.push(fetchOne(url,'script').then(r=>{
if(!r)return null;
const kept=tag.attrs.filter(a=>!['src','integrity','crossorigin','async','defer'].includes(a.name)).map(a=>text.slice(a.start,a.end)).join(' ');
return{start:tag.start,end:tag.close.end,text:`<script${kept?' '+kept:''}>${inlineScript(textOf(r.bytes))}</script>`};
}));
}else if(tag.name==='link'){
const rel=tokens(attrOf(tag,'rel')?.value),attr=attrOf(tag,'href');
if(!attr||attr.value===null||skippable(attr.value))continue;
if(rel.includes('stylesheet')){
const url=absolute(attr.value,docBase);if(!url||!take())continue;
const media=attrOf(tag,'media')?.value;
jobs.push(fetchOne(url,'style').then(async r=>r&&{start:tag.start,end:tag.end,text:`<style${media?` media="${escapeAttribute(media)}"`:''}>${inlineStyle(await rewriteCss(textOf(r.bytes),{base:url,resolve:fetchOne,budget}))}</style>`}));
}else if(rel.some(r=>['icon','shortcut','apple-touch-icon','preload','prefetch','modulepreload'].includes(r))){
jobs.push(Promise.resolve({start:tag.start,end:tag.end,text:''}));
}
}else if(tag.name==='style'&&tag.content){
const css=text.slice(tag.content.start,tag.content.end);
if(/url\(|@import/i.test(css))jobs.push(rewriteCss(css,{base:docBase,resolve:fetchOne,budget}).then(out=>({start:tag.content.start,end:tag.content.end,text:inlineStyle(out)})));
}
const style=attrOf(tag,'style');
if(style&&style.value&&/url\(/i.test(style.value)&&tag.name!=='style')jobs.push(rewriteCss(style.value,{base:docBase,resolve:fetchOne,budget}).then(out=>({start:style.valueStart,end:style.valueEnd,text:escapeAttribute(out)})));
}
const edits=(await Promise.all(jobs)).filter(Boolean).sort((a,b)=>a.start-b.start);
let out='',at=0;
for(const e of edits){if(e.start<at)continue;out+=text.slice(at,e.start)+e.text;at=e.end;}
return{html:out+text.slice(at),...stats};
}

}, new URL("../webview-resources.js?v=c69b9d5d6e0e", __base).href],
"permission-data.js": [(__e, __r, __m) => {
__def(__e, { PERMISSION_SOURCE: () => PERMISSION_SOURCE, FRAMEWORK_PERMISSIONS: () => FRAMEWORK_PERMISSIONS });

const PERMISSION_SOURCE={"project":"platform/frameworks/base","tag":"android-13.0.0_r1","path":"core/res/AndroidManifest.xml","url":"https://raw.githubusercontent.com/aosp-mirror/platform_frameworks_base/android-13.0.0_r1/core/res/AndroidManifest.xml","sha256":"27638066d65594d30e88ba6495fa875a909888e27a386a9c5a3b80d88479f1cf","bytes":374029};
const FRAMEWORK_PERMISSIONS={
"android.intent.category.MASTER_CLEAR.permission.C2D_MESSAGE":"signature",
"android.permission.ACCEPT_HANDOVER":"dangerous",
"android.permission.ACCESS_AMBIENT_CONTEXT_EVENT":"internal|role",
"android.permission.ACCESS_AMBIENT_LIGHT_STATS":"signature|privileged|development",
"android.permission.ACCESS_BACKGROUND_LOCATION":"dangerous|instant",
"android.permission.ACCESS_BLOBS_ACROSS_USERS":"signature|privileged|development|role",
"android.permission.ACCESS_BROADCAST_RADIO":"signature|privileged",
"android.permission.ACCESS_BROADCAST_RESPONSE_STATS":"signature|privileged|development",
"android.permission.ACCESS_CACHE_FILESYSTEM":"signature|privileged",
"android.permission.ACCESS_CHECKIN_PROPERTIES":"signature|privileged",
"android.permission.ACCESS_COARSE_LOCATION":"dangerous|instant",
"android.permission.ACCESS_CONTENT_PROVIDERS_EXTERNALLY":"signature",
"android.permission.ACCESS_CONTEXT_HUB":"signature|privileged",
"android.permission.ACCESS_DRM_CERTIFICATES":"signature|privileged",
"android.permission.ACCESS_FINE_LOCATION":"dangerous|instant",
"android.permission.ACCESS_FM_RADIO":"signature|privileged",
"android.permission.ACCESS_FPS_COUNTER":"signature|privileged",
"android.permission.ACCESS_IMS_CALL_SERVICE":"signature|privileged",
"android.permission.ACCESS_INPUT_FLINGER":"signature",
"android.permission.ACCESS_INSTANT_APPS":"signature|installer|verifier|role",
"android.permission.ACCESS_KEYGUARD_SECURE_STORAGE":"signature|setup",
"android.permission.ACCESS_LOCATION_EXTRA_COMMANDS":"normal",
"android.permission.ACCESS_LOCUS_ID_USAGE_STATS":"signature|role",
"android.permission.ACCESS_LOWPAN_STATE":"signature|privileged",
"android.permission.ACCESS_MEDIA_LOCATION":"dangerous",
"android.permission.ACCESS_MESSAGES_ON_ICC":"signature",
"android.permission.ACCESS_MOCK_LOCATION":"signature",
"android.permission.ACCESS_MTP":"signature|privileged",
"android.permission.ACCESS_NETWORK_CONDITIONS":"signature|privileged",
"android.permission.ACCESS_NETWORK_STATE":"normal|instant",
"android.permission.ACCESS_NOTIFICATIONS":"signature|privileged|appop",
"android.permission.ACCESS_NOTIFICATION_POLICY":"normal",
"android.permission.ACCESS_PDB_STATE":"signature|role",
"android.permission.ACCESS_RCS_USER_CAPABILITY_EXCHANGE":"internal|role",
"android.permission.ACCESS_SHARED_LIBRARIES":"signature|installer",
"android.permission.ACCESS_SHORTCUTS":"signature|role",
"android.permission.ACCESS_SURFACE_FLINGER":"signature",
"android.permission.ACCESS_TUNED_INFO":"signature|privileged|vendorPrivileged",
"android.permission.ACCESS_TV_DESCRAMBLER":"signature|privileged|vendorPrivileged",
"android.permission.ACCESS_TV_SHARED_FILTER":"signature|privileged|vendorPrivileged",
"android.permission.ACCESS_TV_TUNER":"signature|privileged|vendorPrivileged",
"android.permission.ACCESS_UCE_OPTIONS_SERVICE":"signature|privileged",
"android.permission.ACCESS_UCE_PRESENCE_SERVICE":"signature|privileged",
"android.permission.ACCESS_ULTRASOUND":"signature|privileged",
"android.permission.ACCESS_VIBRATOR_STATE":"signature|privileged",
"android.permission.ACCESS_VOICE_INTERACTION_SERVICE":"signature",
"android.permission.ACCESS_VR_MANAGER":"signature",
"android.permission.ACCESS_VR_STATE":"signature|preinstalled",
"android.permission.ACCESS_WIFI_STATE":"normal",
"android.permission.ACCOUNT_MANAGER":"signature",
"android.permission.ACTIVITY_EMBEDDING":"signature|privileged",
"android.permission.ACTIVITY_RECOGNITION":"dangerous|instant",
"android.permission.ACT_AS_PACKAGE_FOR_ACCESSIBILITY":"signature",
"android.permission.ADD_ALWAYS_UNLOCKED_DISPLAY":"signature|role",
"android.permission.ADD_TRUSTED_DISPLAY":"signature|role",
"android.permission.ADJUST_RUNTIME_PERMISSIONS_POLICY":"signature|installer",
"android.permission.ALLOCATE_AGGRESSIVE":"signature|privileged",
"android.permission.ALLOW_ANY_CODEC_FOR_PLAYBACK":"signature|privileged",
"android.permission.ALLOW_PLACE_IN_MULTI_PANE_SETTINGS":"signature",
"android.permission.ALLOW_SLIPPERY_TOUCHES":"signature|privileged|recents|role",
"android.permission.AMBIENT_WALLPAPER":"signature|preinstalled",
"android.permission.ANSWER_PHONE_CALLS":"dangerous|runtime",
"android.permission.APPROVE_INCIDENT_REPORTS":"signature|incidentReportApprover",
"android.permission.ASEC_ACCESS":"signature",
"android.permission.ASEC_CREATE":"signature",
"android.permission.ASEC_DESTROY":"signature",
"android.permission.ASEC_MOUNT_UNMOUNT":"signature",
"android.permission.ASEC_RENAME":"signature",
"android.permission.ASSOCIATE_COMPANION_DEVICES":"internal|role",
"android.permission.ASSOCIATE_INPUT_DEVICE_TO_DISPLAY":"signature",
"android.permission.AUTHENTICATE_ACCOUNTS":"normal",
"android.permission.BACKGROUND_CAMERA":"internal|role",
"android.permission.BACKUP":"signature|privileged",
"android.permission.BATTERY_PREDICTION":"signature|privileged",
"android.permission.BATTERY_STATS":"signature|privileged|development",
"android.permission.BIND_ACCESSIBILITY_SERVICE":"signature",
"android.permission.BIND_AMBIENT_CONTEXT_DETECTION_SERVICE":"signature",
"android.permission.BIND_APPWIDGET":"signature|privileged",
"android.permission.BIND_ATTENTION_SERVICE":"signature",
"android.permission.BIND_ATTESTATION_VERIFICATION_SERVICE":"signature",
"android.permission.BIND_AUGMENTED_AUTOFILL_SERVICE":"signature",
"android.permission.BIND_AUTOFILL":"signature",
"android.permission.BIND_AUTOFILL_FIELD_CLASSIFICATION_SERVICE":"signature",
"android.permission.BIND_AUTOFILL_SERVICE":"signature",
"android.permission.BIND_CACHE_QUOTA_SERVICE":"signature",
"android.permission.BIND_CALL_DIAGNOSTIC_SERVICE":"signature",
"android.permission.BIND_CALL_REDIRECTION_SERVICE":"signature|privileged",
"android.permission.BIND_CARRIER_MESSAGING_CLIENT_SERVICE":"signature",
"android.permission.BIND_CARRIER_MESSAGING_SERVICE":"signature|privileged",
"android.permission.BIND_CARRIER_SERVICES":"signature|privileged",
"android.permission.BIND_CELL_BROADCAST_SERVICE":"signature",
"android.permission.BIND_CHOOSER_TARGET_SERVICE":"signature",
"android.permission.BIND_COMPANION_DEVICE_MANAGER_SERVICE":"signature",
"android.permission.BIND_COMPANION_DEVICE_SERVICE":"signature",
"android.permission.BIND_CONDITION_PROVIDER_SERVICE":"signature",
"android.permission.BIND_CONNECTION_SERVICE":"signature|privileged",
"android.permission.BIND_CONTENT_CAPTURE_SERVICE":"signature",
"android.permission.BIND_CONTENT_SUGGESTIONS_SERVICE":"signature",
"android.permission.BIND_CONTROLS":"signature",
"android.permission.BIND_DEVICE_ADMIN":"signature|role",
"android.permission.BIND_DIRECTORY_SEARCH":"signature|privileged",
"android.permission.BIND_DISPLAY_HASHING_SERVICE":"signature",
"android.permission.BIND_DOMAIN_VERIFICATION_AGENT":"signature",
"android.permission.BIND_DREAM_SERVICE":"signature",
"android.permission.BIND_EUICC_SERVICE":"signature",
"android.permission.BIND_EXPLICIT_HEALTH_CHECK_SERVICE":"signature|privileged",
"android.permission.BIND_EXTERNAL_STORAGE_SERVICE":"signature",
"android.permission.BIND_GAME_SERVICE":"signature",
"android.permission.BIND_GBA_SERVICE":"signature",
"android.permission.BIND_HOTWORD_DETECTION_SERVICE":"signature",
"android.permission.BIND_IMS_SERVICE":"signature|privileged|vendorPrivileged",
"android.permission.BIND_INCALL_SERVICE":"signature|privileged",
"android.permission.BIND_INLINE_SUGGESTION_RENDER_SERVICE":"signature",
"android.permission.BIND_INPUT_METHOD":"signature",
"android.permission.BIND_INTENT_FILTER_VERIFIER":"signature",
"android.permission.BIND_JOB_SERVICE":"signature",
"android.permission.BIND_KEYGUARD_APPWIDGET":"signature|privileged",
"android.permission.BIND_MIDI_DEVICE_SERVICE":"signature",
"android.permission.BIND_MUSIC_RECOGNITION_SERVICE":"signature",
"android.permission.BIND_NETWORK_RECOMMENDATION_SERVICE":"signature",
"android.permission.BIND_NFC_SERVICE":"signature",
"android.permission.BIND_NOTIFICATION_ASSISTANT_SERVICE":"signature",
"android.permission.BIND_NOTIFICATION_LISTENER_SERVICE":"signature",
"android.permission.BIND_PACKAGE_VERIFIER":"signature",
"android.permission.BIND_PHONE_ACCOUNT_SUGGESTION_SERVICE":"signature",
"android.permission.BIND_PRINT_RECOMMENDATION_SERVICE":"signature",
"android.permission.BIND_PRINT_SERVICE":"signature",
"android.permission.BIND_PRINT_SPOOLER_SERVICE":"signature",
"android.permission.BIND_QUICK_ACCESS_WALLET_SERVICE":"signature",
"android.permission.BIND_QUICK_SETTINGS_TILE":"signature",
"android.permission.BIND_REMOTEVIEWS":"signature|privileged",
"android.permission.BIND_REMOTE_DISPLAY":"signature",
"android.permission.BIND_RESOLVER_RANKER_SERVICE":"signature",
"android.permission.BIND_RESUME_ON_REBOOT_SERVICE":"signature",
"android.permission.BIND_ROTATION_RESOLVER_SERVICE":"signature",
"android.permission.BIND_ROUTE_PROVIDER":"signature",
"android.permission.BIND_RUNTIME_PERMISSION_PRESENTER_SERVICE":"signature",
"android.permission.BIND_SCREENING_SERVICE":"signature|privileged",
"android.permission.BIND_SELECTION_TOOLBAR_RENDER_SERVICE":"signature",
"android.permission.BIND_SETTINGS_SUGGESTIONS_SERVICE":"signature",
"android.permission.BIND_SOUND_TRIGGER_DETECTION_SERVICE":"signature",
"android.permission.BIND_TELECOM_CONNECTION_SERVICE":"signature|privileged",
"android.permission.BIND_TELEPHONY_DATA_SERVICE":"signature",
"android.permission.BIND_TELEPHONY_NETWORK_SERVICE":"signature",
"android.permission.BIND_TEXTCLASSIFIER_SERVICE":"signature",
"android.permission.BIND_TEXT_SERVICE":"signature",
"android.permission.BIND_TIME_ZONE_PROVIDER_SERVICE":"signature",
"android.permission.BIND_TRACE_REPORT_SERVICE":"signature",
"android.permission.BIND_TRANSLATION_SERVICE":"signature",
"android.permission.BIND_TRUST_AGENT":"signature",
"android.permission.BIND_TV_INPUT":"signature|privileged",
"android.permission.BIND_TV_INTERACTIVE_APP":"signature|privileged",
"android.permission.BIND_TV_REMOTE_SERVICE":"signature|privileged",
"android.permission.BIND_VISUAL_VOICEMAIL_SERVICE":"signature|privileged",
"android.permission.BIND_VOICE_INTERACTION":"signature",
"android.permission.BIND_VPN_SERVICE":"signature",
"android.permission.BIND_VR_LISTENER_SERVICE":"signature",
"android.permission.BIND_WALLPAPER":"signature|privileged",
"android.permission.BIND_WALLPAPER_EFFECTS_GENERATION_SERVICE":"signature",
"android.permission.BLUETOOTH":"normal",
"android.permission.BLUETOOTH_ADMIN":"normal",
"android.permission.BLUETOOTH_ADVERTISE":"dangerous",
"android.permission.BLUETOOTH_CONNECT":"dangerous",
"android.permission.BLUETOOTH_MAP":"signature|role",
"android.permission.BLUETOOTH_PRIVILEGED":"signature|privileged",
"android.permission.BLUETOOTH_SCAN":"dangerous",
"android.permission.BLUETOOTH_STACK":"signature|role",
"android.permission.BODY_SENSORS":"dangerous",
"android.permission.BODY_SENSORS_BACKGROUND":"dangerous",
"android.permission.BRICK":"signature",
"android.permission.BRIGHTNESS_SLIDER_USAGE":"signature|privileged|development",
"android.permission.BROADCAST_CLOSE_SYSTEM_DIALOGS":"signature|privileged|recents",
"android.permission.BROADCAST_NETWORK_PRIVILEGED":"signature|privileged",
"android.permission.BROADCAST_PACKAGE_REMOVED":"signature",
"android.permission.BROADCAST_SMS":"signature",
"android.permission.BROADCAST_STICKY":"normal",
"android.permission.BROADCAST_WAP_PUSH":"signature",
"android.permission.BYPASS_ROLE_QUALIFICATION":"internal|role",
"android.permission.CACHE_CONTENT":"signature|role",
"android.permission.CALL_AUDIO_INTERCEPTION":"signature|privileged",
"android.permission.CALL_COMPANION_APP":"normal",
"android.permission.CALL_PHONE":"dangerous",
"android.permission.CALL_PRIVILEGED":"signature|privileged",
"android.permission.CAMERA":"dangerous|instant",
"android.permission.CAMERA_DISABLE_TRANSMIT_LED":"signature|privileged",
"android.permission.CAMERA_INJECT_EXTERNAL_CAMERA":"signature",
"android.permission.CAMERA_OPEN_CLOSE_LISTENER":"signature",
"android.permission.CAMERA_SEND_SYSTEM_EVENTS":"signature|privileged",
"android.permission.CAPTURE_AUDIO_HOTWORD":"signature|privileged|role",
"android.permission.CAPTURE_AUDIO_OUTPUT":"signature|privileged|role",
"android.permission.CAPTURE_BLACKOUT_CONTENT":"signature",
"android.permission.CAPTURE_MEDIA_OUTPUT":"signature|privileged|role",
"android.permission.CAPTURE_SECURE_VIDEO_OUTPUT":"signature",
"android.permission.CAPTURE_TUNER_AUDIO_INPUT":"signature|privileged",
"android.permission.CAPTURE_TV_INPUT":"signature|privileged",
"android.permission.CAPTURE_VIDEO_OUTPUT":"signature",
"android.permission.CAPTURE_VOICE_COMMUNICATION_OUTPUT":"signature|privileged|role",
"android.permission.CARRIER_FILTER_SMS":"signature|privileged",
"android.permission.CHANGE_ACCESSIBILITY_VOLUME":"signature",
"android.permission.CHANGE_APP_IDLE_STATE":"signature|privileged",
"android.permission.CHANGE_APP_LAUNCH_TIME_ESTIMATE":"signature|privileged",
"android.permission.CHANGE_BACKGROUND_DATA_SETTING":"signature",
"android.permission.CHANGE_COMPONENT_ENABLED_STATE":"signature|privileged|role",
"android.permission.CHANGE_CONFIGURATION":"signature|privileged|development|role",
"android.permission.CHANGE_DEVICE_IDLE_TEMP_WHITELIST":"signature|privileged",
"android.permission.CHANGE_HDMI_CEC_ACTIVE_SOURCE":"signature|privileged",
"android.permission.CHANGE_LOWPAN_STATE":"signature|privileged",
"android.permission.CHANGE_NETWORK_STATE":"normal",
"android.permission.CHANGE_OVERLAY_PACKAGES":"signature|privileged",
"android.permission.CHANGE_WIFI_MULTICAST_STATE":"normal",
"android.permission.CHANGE_WIFI_STATE":"normal",
"android.permission.CLEAR_APP_CACHE":"signature|privileged",
"android.permission.CLEAR_APP_GRANTED_URI_PERMISSIONS":"signature",
"android.permission.CLEAR_APP_USER_DATA":"signature|installer",
"android.permission.CLEAR_FREEZE_PERIOD":"signature",
"android.permission.COMPANION_APPROVE_WIFI_CONNECTIONS":"signature|privileged",
"android.permission.CONFIGURE_DISPLAY_BRIGHTNESS":"signature|privileged|development",
"android.permission.CONFIGURE_DISPLAY_COLOR_MODE":"signature",
"android.permission.CONFIGURE_INTERACT_ACROSS_PROFILES":"signature|role",
"android.permission.CONFIGURE_WIFI_DISPLAY":"signature",
"android.permission.CONFIRM_FULL_BACKUP":"signature",
"android.permission.CONNECTIVITY_INTERNAL":"signature|privileged",
"android.permission.CONNECTIVITY_USE_RESTRICTED_NETWORKS":"signature|privileged",
"android.permission.CONTROL_ALWAYS_ON_VPN":"signature",
"android.permission.CONTROL_AUTOMOTIVE_GNSS":"signature|privileged",
"android.permission.CONTROL_DEVICE_LIGHTS":"signature|privileged",
"android.permission.CONTROL_DEVICE_STATE":"signature",
"android.permission.CONTROL_DISPLAY_BRIGHTNESS":"signature",
"android.permission.CONTROL_DISPLAY_COLOR_TRANSFORMS":"signature|privileged",
"android.permission.CONTROL_DISPLAY_SATURATION":"signature|privileged",
"android.permission.CONTROL_INCALL_EXPERIENCE":"signature|privileged|role",
"android.permission.CONTROL_KEYGUARD":"signature",
"android.permission.CONTROL_KEYGUARD_SECURE_NOTIFICATIONS":"signature|privileged",
"android.permission.CONTROL_LOCATION_UPDATES":"signature|privileged",
"android.permission.CONTROL_OEM_PAID_NETWORK_PREFERENCE":"signature",
"android.permission.CONTROL_REMOTE_APP_TRANSITION_ANIMATIONS":"signature|privileged",
"android.permission.CONTROL_UI_TRACING":"signature|privileged|development",
"android.permission.CONTROL_VPN":"signature|privileged",
"android.permission.CONTROL_WIFI_DISPLAY":"signature",
"android.permission.COPY_PROTECTED_DATA":"signature",
"android.permission.CREATE_USERS":"signature",
"android.permission.CREATE_VIRTUAL_DEVICE":"internal|role",
"android.permission.CRYPT_KEEPER":"signature|privileged|role",
"android.permission.DELETE_CACHE_FILES":"signature|privileged",
"android.permission.DELETE_PACKAGES":"signature|privileged|role",
"android.permission.DELIVER_COMPANION_MESSAGES":"normal",
"android.permission.DEVICE_POWER":"signature|role",
"android.permission.DIAGNOSTIC":"signature",
"android.permission.DISABLE_HIDDEN_API_CHECKS":"signature",
"android.permission.DISABLE_INPUT_DEVICE":"signature",
"android.permission.DISABLE_KEYGUARD":"normal",
"android.permission.DISABLE_SYSTEM_SOUND_EFFECTS":"signature|privileged",
"android.permission.DISPATCH_NFC_MESSAGE":"signature|privileged",
"android.permission.DISPATCH_PROVISIONING_MESSAGE":"signature|privileged",
"android.permission.DOMAIN_VERIFICATION_AGENT":"internal|privileged",
"android.permission.DUMP":"signature|privileged|development",
"android.permission.DVB_DEVICE":"signature|privileged",
"android.permission.ENABLE_TEST_HARNESS_MODE":"signature",
"android.permission.ENTER_CAR_MODE_PRIORITIZED":"signature|privileged",
"android.permission.EXEMPT_FROM_AUDIO_RECORD_RESTRICTIONS":"signature|privileged|role",
"android.permission.EXPAND_STATUS_BAR":"normal",
"android.permission.FACTORY_TEST":"signature",
"android.permission.FILTER_EVENTS":"signature",
"android.permission.FLASHLIGHT":"normal",
"android.permission.FORCE_BACK":"signature",
"android.permission.FORCE_DEVICE_POLICY_MANAGER_LOGS":"signature",
"android.permission.FORCE_PERSISTABLE_URI_PERMISSIONS":"signature",
"android.permission.FORCE_STOP_PACKAGES":"signature|privileged",
"android.permission.FOREGROUND_SERVICE":"normal|instant",
"android.permission.FRAME_STATS":"signature",
"android.permission.FREEZE_SCREEN":"signature",
"android.permission.GET_ACCOUNTS":"dangerous",
"android.permission.GET_ACCOUNTS_PRIVILEGED":"signature|privileged",
"android.permission.GET_APP_GRANTED_URI_PERMISSIONS":"signature",
"android.permission.GET_APP_OPS_STATS":"signature|privileged|development",
"android.permission.GET_DETAILED_TASKS":"signature",
"android.permission.GET_HISTORICAL_APP_OPS_STATS":"internal|role",
"android.permission.GET_INTENT_SENDER_INTENT":"signature",
"android.permission.GET_PACKAGE_SIZE":"normal",
"android.permission.GET_PASSWORD":"signature",
"android.permission.GET_PEOPLE_TILE_PREVIEW":"signature|recents",
"android.permission.GET_PROCESS_STATE_AND_OOM_SCORE":"signature|privileged|development",
"android.permission.GET_RUNTIME_PERMISSIONS":"signature",
"android.permission.GET_TASKS":"normal",
"android.permission.GET_TOP_ACTIVITY_INFO":"signature|recents",
"android.permission.GLOBAL_SEARCH":"signature|privileged",
"android.permission.GLOBAL_SEARCH_CONTROL":"signature",
"android.permission.GRANT_PROFILE_OWNER_DEVICE_IDS_ACCESS":"signature",
"android.permission.GRANT_RUNTIME_PERMISSIONS":"signature|installer|verifier",
"android.permission.GRANT_RUNTIME_PERMISSIONS_TO_TELEPHONY_DEFAULTS":"signature",
"android.permission.HANDLE_CAR_MODE_CHANGES":"signature|privileged",
"android.permission.HARDWARE_TEST":"signature",
"android.permission.HDMI_CEC":"signature|privileged|vendorPrivileged",
"android.permission.HIDE_NON_SYSTEM_OVERLAY_WINDOWS":"signature|preinstalled",
"android.permission.HIDE_OVERLAY_WINDOWS":"normal",
"android.permission.HIGH_SAMPLING_RATE_SENSORS":"normal",
"android.permission.INJECT_EVENTS":"signature",
"android.permission.INPUT_CONSUMER":"signature",
"android.permission.INSTALL_DPC_PACKAGES":"signature|role",
"android.permission.INSTALL_DYNAMIC_SYSTEM":"signature|privileged",
"android.permission.INSTALL_GRANT_RUNTIME_PERMISSIONS":"signature|installer|verifier",
"android.permission.INSTALL_LOCATION_PROVIDER":"signature|privileged",
"android.permission.INSTALL_LOCATION_TIME_ZONE_PROVIDER_SERVICE":"signature|privileged",
"android.permission.INSTALL_PACKAGES":"signature|privileged",
"android.permission.INSTALL_PACKAGE_UPDATES":"signature|privileged",
"android.permission.INSTALL_SELF_UPDATES":"signature|privileged",
"android.permission.INSTALL_TEST_ONLY_PACKAGE":"signature",
"android.permission.INSTANT_APP_FOREGROUND_SERVICE":"signature|development|instant|appop",
"android.permission.INTENT_FILTER_VERIFICATION_AGENT":"signature|privileged",
"android.permission.INTERACT_ACROSS_PROFILES":"signature|appop",
"android.permission.INTERACT_ACROSS_USERS":"signature|privileged|development|role",
"android.permission.INTERACT_ACROSS_USERS_FULL":"signature|installer|role",
"android.permission.INTERNAL_DELETE_CACHE_FILES":"signature",
"android.permission.INTERNAL_SYSTEM_WINDOW":"signature",
"android.permission.INTERNET":"normal|instant",
"android.permission.INVOKE_CARRIER_SETUP":"signature|privileged",
"android.permission.KEEP_UNINSTALLED_PACKAGES":"signature",
"android.permission.KEYPHRASE_ENROLLMENT_APPLICATION":"signature|privileged",
"android.permission.KILL_BACKGROUND_PROCESSES":"normal",
"android.permission.KILL_UID":"signature|installer",
"android.permission.LAUNCH_DEVICE_MANAGER_SETUP":"signature|role",
"android.permission.LAUNCH_MULTI_PANE_SETTINGS_DEEP_LINK":"signature|preinstalled",
"android.permission.LAUNCH_TRUST_AGENT_SETTINGS":"signature|privileged",
"android.permission.LISTEN_ALWAYS_REPORTED_SIGNAL_STRENGTH":"signature|role",
"android.permission.LOADER_USAGE_STATS":"signature|privileged|appop",
"android.permission.LOCAL_MAC_ADDRESS":"signature|privileged",
"android.permission.LOCATION_BYPASS":"signature|privileged",
"android.permission.LOCATION_HARDWARE":"signature|privileged|role",
"android.permission.LOCK_DEVICE":"signature|privileged",
"android.permission.LOG_COMPAT_CHANGE":"signature|privileged",
"android.permission.LOOP_RADIO":"signature|privileged",
"android.permission.MAKE_UID_VISIBLE":"signature",
"android.permission.MANAGE_ACCESSIBILITY":"signature|setup|recents",
"android.permission.MANAGE_ACCOUNTS":"normal",
"android.permission.MANAGE_ACTIVITY_STACKS":"signature",
"android.permission.MANAGE_ACTIVITY_TASKS":"signature|recents",
"android.permission.MANAGE_APPOPS":"signature",
"android.permission.MANAGE_APP_HIBERNATION":"signature|installer",
"android.permission.MANAGE_APP_OPS_MODES":"signature|installer|verifier|role",
"android.permission.MANAGE_APP_OPS_RESTRICTIONS":"signature|installer",
"android.permission.MANAGE_APP_PREDICTIONS":"signature|role",
"android.permission.MANAGE_APP_TOKENS":"signature",
"android.permission.MANAGE_AUDIO_POLICY":"signature",
"android.permission.MANAGE_AUTO_FILL":"signature",
"android.permission.MANAGE_BIND_INSTANT_SERVICE":"signature",
"android.permission.MANAGE_BIOMETRIC":"signature",
"android.permission.MANAGE_BIOMETRIC_DIALOG":"signature",
"android.permission.MANAGE_BLUETOOTH_WHEN_WIRELESS_CONSENT_REQUIRED":"signature",
"android.permission.MANAGE_CAMERA":"signature",
"android.permission.MANAGE_CARRIER_OEM_UNLOCK_STATE":"signature|privileged",
"android.permission.MANAGE_CA_CERTIFICATES":"signature|privileged",
"android.permission.MANAGE_CLOUDSEARCH":"signature|privileged|role",
"android.permission.MANAGE_COMPANION_DEVICES":"signature|role",
"android.permission.MANAGE_CONTENT_CAPTURE":"signature",
"android.permission.MANAGE_CONTENT_SUGGESTIONS":"signature",
"android.permission.MANAGE_CRATES":"signature",
"android.permission.MANAGE_CREDENTIAL_MANAGEMENT_APP":"signature",
"android.permission.MANAGE_DEBUGGING":"signature|privileged",
"android.permission.MANAGE_DEVICE_ADMINS":"signature|role",
"android.permission.MANAGE_DOCUMENTS":"signature|role",
"android.permission.MANAGE_DYNAMIC_SYSTEM":"signature",
"android.permission.MANAGE_ETHERNET_NETWORKS":"signature",
"android.permission.MANAGE_EXTERNAL_STORAGE":"signature|appop|preinstalled",
"android.permission.MANAGE_FACTORY_RESET_PROTECTION":"signature|privileged",
"android.permission.MANAGE_FINGERPRINT":"signature|privileged",
"android.permission.MANAGE_GAME_ACTIVITY":"signature|privileged",
"android.permission.MANAGE_GAME_MODE":"signature|privileged",
"android.permission.MANAGE_HOTWORD_DETECTION":"internal|preinstalled",
"android.permission.MANAGE_IPSEC_TUNNELS":"signature|appop",
"android.permission.MANAGE_LOWPAN_INTERFACES":"signature|privileged",
"android.permission.MANAGE_LOW_POWER_STANDBY":"signature|privileged",
"android.permission.MANAGE_MEDIA":"signature|appop|preinstalled",
"android.permission.MANAGE_MEDIA_PROJECTION":"signature",
"android.permission.MANAGE_MUSIC_RECOGNITION":"signature|privileged|role",
"android.permission.MANAGE_NETWORK_POLICY":"signature",
"android.permission.MANAGE_NOTIFICATIONS":"signature",
"android.permission.MANAGE_NOTIFICATION_LISTENERS":"signature|installer",
"android.permission.MANAGE_ONE_TIME_PERMISSION_SESSIONS":"signature|installer",
"android.permission.MANAGE_ONGOING_CALLS":"signature|appop",
"android.permission.MANAGE_OWN_CALLS":"normal",
"android.permission.MANAGE_PROFILE_AND_DEVICE_OWNERS":"signature|role",
"android.permission.MANAGE_ROLE_HOLDERS":"signature|installer",
"android.permission.MANAGE_ROLLBACKS":"signature|privileged",
"android.permission.MANAGE_ROTATION_RESOLVER":"signature",
"android.permission.MANAGE_SAFETY_CENTER":"internal|installer|role",
"android.permission.MANAGE_SCOPED_ACCESS_DIRECTORY_PERMISSIONS":"signature",
"android.permission.MANAGE_SEARCH_UI":"signature|role",
"android.permission.MANAGE_SENSORS":"signature",
"android.permission.MANAGE_SENSOR_PRIVACY":"internal|role|installer",
"android.permission.MANAGE_SLICE_PERMISSIONS":"signature",
"android.permission.MANAGE_SMARTSPACE":"signature",
"android.permission.MANAGE_SOUND_TRIGGER":"signature|privileged|role",
"android.permission.MANAGE_SPEECH_RECOGNITION":"signature",
"android.permission.MANAGE_SUBSCRIPTION_PLANS":"signature|privileged",
"android.permission.MANAGE_TEST_NETWORKS":"signature",
"android.permission.MANAGE_TIME_AND_ZONE_DETECTION":"signature|privileged",
"android.permission.MANAGE_TOAST_RATE_LIMITING":"signature",
"android.permission.MANAGE_UI_TRANSLATION":"signature|privileged|role",
"android.permission.MANAGE_USB":"signature|privileged",
"android.permission.MANAGE_USERS":"signature|privileged",
"android.permission.MANAGE_USER_OEM_UNLOCK_STATE":"signature|privileged",
"android.permission.MANAGE_VOICE_KEYPHRASES":"signature|privileged",
"android.permission.MANAGE_WALLPAPER_EFFECTS_GENERATION":"signature|privileged",
"android.permission.MANAGE_WEAK_ESCROW_TOKEN":"signature|privileged",
"android.permission.MANAGE_WIFI_COUNTRY_CODE":"signature",
"android.permission.MANAGE_WIFI_INTERFACES":"signature|privileged|knownSigner",
"android.permission.MANAGE_WIFI_NETWORK_SELECTION":"signature|privileged|knownSigner",
"android.permission.MARK_DEVICE_ORGANIZATION_OWNED":"signature|role",
"android.permission.MASTER_CLEAR":"signature|privileged|role",
"android.permission.MEDIA_CONTENT_CONTROL":"signature|privileged",
"android.permission.MEDIA_RESOURCE_OVERRIDE_PID":"signature",
"android.permission.MODIFY_ACCESSIBILITY_DATA":"signature",
"android.permission.MODIFY_APPWIDGET_BIND_PERMISSIONS":"signature|privileged",
"android.permission.MODIFY_AUDIO_ROUTING":"signature|privileged|role",
"android.permission.MODIFY_AUDIO_SETTINGS":"normal",
"android.permission.MODIFY_CELL_BROADCASTS":"signature|privileged",
"android.permission.MODIFY_DAY_NIGHT_MODE":"signature|privileged",
"android.permission.MODIFY_DEFAULT_AUDIO_EFFECTS":"signature|privileged",
"android.permission.MODIFY_NETWORK_ACCOUNTING":"signature|privileged",
"android.permission.MODIFY_PARENTAL_CONTROLS":"signature|privileged",
"android.permission.MODIFY_PHONE_STATE":"signature|privileged|role",
"android.permission.MODIFY_QUIET_MODE":"signature|privileged|development|role",
"android.permission.MODIFY_REFRESH_RATE_SWITCHING_TYPE":"signature",
"android.permission.MODIFY_SETTINGS_OVERRIDEABLE_BY_RESTORE":"signature|setup",
"android.permission.MODIFY_THEME_OVERLAY":"signature",
"android.permission.MODIFY_TOUCH_MODE_STATE":"signature",
"android.permission.MODIFY_USER_PREFERRED_DISPLAY_MODE":"signature",
"android.permission.MONITOR_DEFAULT_SMS_PACKAGE":"signature|privileged",
"android.permission.MONITOR_DEVICE_CONFIG_ACCESS":"signature",
"android.permission.MONITOR_INPUT":"signature|recents",
"android.permission.MOUNT_FORMAT_FILESYSTEMS":"signature|privileged",
"android.permission.MOUNT_UNMOUNT_FILESYSTEMS":"signature|privileged",
"android.permission.MOVE_PACKAGE":"signature|privileged",
"android.permission.NEARBY_WIFI_DEVICES":"dangerous",
"android.permission.NETWORK_AIRPLANE_MODE":"signature",
"android.permission.NETWORK_BYPASS_PRIVATE_DNS":"signature",
"android.permission.NETWORK_CARRIER_PROVISIONING":"signature|privileged",
"android.permission.NETWORK_FACTORY":"signature|role",
"android.permission.NETWORK_MANAGED_PROVISIONING":"signature|role",
"android.permission.NETWORK_SCAN":"signature|privileged",
"android.permission.NETWORK_SETTINGS":"signature",
"android.permission.NETWORK_SETUP_WIZARD":"signature|setup",
"android.permission.NETWORK_SIGNAL_STRENGTH_WAKEUP":"signature|privileged",
"android.permission.NETWORK_STACK":"signature",
"android.permission.NETWORK_STATS_PROVIDER":"signature",
"android.permission.NET_ADMIN":"signature|role",
"android.permission.NET_TUNNELING":"signature|role",
"android.permission.NFC":"normal",
"android.permission.NFC_HANDOVER_STATUS":"signature|privileged",
"android.permission.NFC_PREFERRED_PAYMENT_INFO":"normal",
"android.permission.NFC_SET_CONTROLLER_ALWAYS_ON":"signature|privileged",
"android.permission.NFC_TRANSACTION_EVENT":"normal",
"android.permission.NOTIFICATION_DURING_SETUP":"signature|privileged",
"android.permission.NOTIFY_PENDING_SYSTEM_UPDATE":"signature|privileged",
"android.permission.NOTIFY_TV_INPUTS":"signature|privileged",
"android.permission.OBSERVE_APP_USAGE":"signature|privileged",
"android.permission.OBSERVE_GRANT_REVOKE_PERMISSIONS":"signature|privileged",
"android.permission.OBSERVE_NETWORK_POLICY":"signature",
"android.permission.OBSERVE_ROLE_HOLDERS":"signature|installer",
"android.permission.OBSERVE_SENSOR_PRIVACY":"internal|role|installer",
"android.permission.OEM_UNLOCK_STATE":"signature",
"android.permission.OPEN_ACCESSIBILITY_DETAILS_SETTINGS":"signature|installer",
"android.permission.OVERRIDE_COMPAT_CHANGE_CONFIG":"signature|privileged",
"android.permission.OVERRIDE_COMPAT_CHANGE_CONFIG_ON_RELEASE_BUILD":"signature|privileged",
"android.permission.OVERRIDE_DISPLAY_MODE_REQUESTS":"signature",
"android.permission.OVERRIDE_WIFI_CONFIG":"signature|privileged|knownSigner",
"android.permission.PACKAGE_ROLLBACK_AGENT":"signature",
"android.permission.PACKAGE_USAGE_STATS":"signature|privileged|development|appop|retailDemo",
"android.permission.PACKAGE_VERIFICATION_AGENT":"signature|privileged",
"android.permission.PACKET_KEEPALIVE_OFFLOAD":"signature|privileged",
"android.permission.PEEK_DROPBOX_DATA":"signature",
"android.permission.PEERS_MAC_ADDRESS":"signature|setup|role",
"android.permission.PERFORM_CDMA_PROVISIONING":"signature|privileged|role",
"android.permission.PERFORM_IMS_SINGLE_REGISTRATION":"internal|role",
"android.permission.PERFORM_SIM_ACTIVATION":"signature|privileged",
"android.permission.PERSISTENT_ACTIVITY":"normal",
"android.permission.POST_NOTIFICATIONS":"dangerous|instant",
"android.permission.POWER_SAVER":"signature|privileged",
"android.permission.PROCESS_OUTGOING_CALLS":"dangerous",
"android.permission.PROVIDE_RESOLVER_RANKER_SERVICE":"signature|privileged",
"android.permission.PROVIDE_TRUST_AGENT":"signature|privileged",
"android.permission.PROVISION_DEMO_DEVICE":"signature|setup",
"android.permission.QUERY_ADMIN_POLICY":"signature|role",
"android.permission.QUERY_ALL_PACKAGES":"normal",
"android.permission.QUERY_AUDIO_STATE":"signature|role",
"android.permission.QUERY_DO_NOT_ASK_CREDENTIALS_ON_BOOT":"signature",
"android.permission.QUERY_TIME_ZONE_RULES":"signature|privileged",
"android.permission.QUERY_USERS":"signature|role",
"android.permission.RADIO_SCAN_WITHOUT_LOCATION":"signature|companion",
"android.permission.READ_ACTIVE_EMERGENCY_SESSION":"signature",
"android.permission.READ_APP_SPECIFIC_LOCALES":"signature",
"android.permission.READ_ASSISTANT_APP_SEARCH_DATA":"internal|role",
"android.permission.READ_BASIC_PHONE_STATE":"normal",
"android.permission.READ_BLOCKED_NUMBERS":"signature",
"android.permission.READ_CALENDAR":"dangerous",
"android.permission.READ_CALL_LOG":"dangerous",
"android.permission.READ_CARRIER_APP_INFO":"signature",
"android.permission.READ_CELL_BROADCASTS":"dangerous",
"android.permission.READ_CLIPBOARD_IN_BACKGROUND":"signature|role",
"android.permission.READ_COMPAT_CHANGE_CONFIG":"signature|privileged",
"android.permission.READ_CONTACTS":"dangerous",
"android.permission.READ_CONTENT_RATING_SYSTEMS":"signature|privileged",
"android.permission.READ_DEVICE_CONFIG":"signature|preinstalled",
"android.permission.READ_DREAM_STATE":"signature|privileged",
"android.permission.READ_DREAM_SUPPRESSION":"signature",
"android.permission.READ_EXTERNAL_STORAGE":"dangerous",
"android.permission.READ_FRAME_BUFFER":"signature|recents",
"android.permission.READ_GLOBAL_APP_SEARCH_DATA":"internal|role",
"android.permission.READ_HOME_APP_SEARCH_DATA":"internal|role",
"android.permission.READ_INPUT_STATE":"signature",
"android.permission.READ_INSTALL_SESSIONS":"normal",
"android.permission.READ_LOGS":"signature|privileged|development",
"android.permission.READ_LOWPAN_CREDENTIAL":"signature|privileged",
"android.permission.READ_MEDIA_AUDIO":"dangerous",
"android.permission.READ_MEDIA_IMAGES":"dangerous",
"android.permission.READ_MEDIA_VIDEO":"dangerous",
"android.permission.READ_NEARBY_STREAMING_POLICY":"normal",
"android.permission.READ_NETWORK_USAGE_HISTORY":"signature|privileged",
"android.permission.READ_OEM_UNLOCK_STATE":"signature|privileged",
"android.permission.READ_PEOPLE_DATA":"signature|recents|role",
"android.permission.READ_PHONE_NUMBERS":"dangerous|instant",
"android.permission.READ_PHONE_STATE":"dangerous",
"android.permission.READ_PRECISE_PHONE_STATE":"signature|privileged",
"android.permission.READ_PRINT_SERVICES":"signature|preinstalled",
"android.permission.READ_PRINT_SERVICE_RECOMMENDATIONS":"signature|preinstalled",
"android.permission.READ_PRIVILEGED_PHONE_STATE":"signature|privileged|role",
"android.permission.READ_PROFILE":"normal",
"android.permission.READ_PROJECTION_STATE":"signature",
"android.permission.READ_RUNTIME_PROFILES":"signature|privileged",
"android.permission.READ_SAFETY_CENTER_STATUS":"signature|privileged",
"android.permission.READ_SEARCH_INDEXABLES":"signature|privileged",
"android.permission.READ_SMS":"dangerous",
"android.permission.READ_SOCIAL_STREAM":"normal",
"android.permission.READ_SYNC_SETTINGS":"normal",
"android.permission.READ_SYNC_STATS":"normal",
"android.permission.READ_SYSTEM_UPDATE_INFO":"signature|privileged",
"android.permission.READ_USER_DICTIONARY":"normal",
"android.permission.READ_WALLPAPER_INTERNAL":"signature|privileged",
"android.permission.READ_WIFI_CREDENTIAL":"signature|privileged",
"android.permission.REAL_GET_TASKS":"signature|privileged",
"android.permission.REBOOT":"signature|privileged",
"android.permission.RECEIVE_BLUETOOTH_MAP":"signature|privileged",
"android.permission.RECEIVE_BOOT_COMPLETED":"normal",
"android.permission.RECEIVE_DATA_ACTIVITY_CHANGE":"signature|privileged",
"android.permission.RECEIVE_DEVICE_CUSTOMIZATION_READY":"signature|preinstalled",
"android.permission.RECEIVE_EMERGENCY_BROADCAST":"signature|privileged",
"android.permission.RECEIVE_MEDIA_RESOURCE_USAGE":"signature|privileged",
"android.permission.RECEIVE_MMS":"dangerous",
"android.permission.RECEIVE_SMS":"dangerous",
"android.permission.RECEIVE_STK_COMMANDS":"signature|privileged",
"android.permission.RECEIVE_WAP_PUSH":"dangerous",
"android.permission.RECEIVE_WIFI_CREDENTIAL_CHANGE":"signature|privileged",
"android.permission.RECORD_AUDIO":"dangerous|instant",
"android.permission.RECORD_BACKGROUND_AUDIO":"internal|role",
"android.permission.RECOVERY":"signature|privileged",
"android.permission.RECOVER_KEYSTORE":"signature|privileged",
"android.permission.REGISTER_CALL_PROVIDER":"signature|privileged",
"android.permission.REGISTER_CONNECTION_MANAGER":"signature|privileged",
"android.permission.REGISTER_MEDIA_RESOURCE_OBSERVER":"signature|privileged",
"android.permission.REGISTER_SIM_SUBSCRIPTION":"signature|privileged",
"android.permission.REGISTER_STATS_PULL_ATOM":"signature|privileged",
"android.permission.REGISTER_WINDOW_MANAGER_LISTENERS":"signature",
"android.permission.REMOTE_AUDIO_PLAYBACK":"signature",
"android.permission.REMOTE_DISPLAY_PROVIDER":"signature|privileged",
"android.permission.REMOVE_DRM_CERTIFICATES":"signature|privileged",
"android.permission.REMOVE_TASKS":"signature|recents|role",
"android.permission.RENOUNCE_PERMISSIONS":"signature|privileged",
"android.permission.REORDER_TASKS":"normal",
"android.permission.REQUEST_COMPANION_PROFILE_APP_STREAMING":"signature|privileged",
"android.permission.REQUEST_COMPANION_PROFILE_AUTOMOTIVE_PROJECTION":"internal|role",
"android.permission.REQUEST_COMPANION_PROFILE_COMPUTER":"signature|privileged",
"android.permission.REQUEST_COMPANION_PROFILE_WATCH":"normal",
"android.permission.REQUEST_COMPANION_RUN_IN_BACKGROUND":"normal",
"android.permission.REQUEST_COMPANION_SELF_MANAGED":"signature|privileged",
"android.permission.REQUEST_COMPANION_START_FOREGROUND_SERVICES_FROM_BACKGROUND":"normal",
"android.permission.REQUEST_COMPANION_USE_DATA_IN_BACKGROUND":"normal",
"android.permission.REQUEST_DELETE_PACKAGES":"normal",
"android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS":"normal",
"android.permission.REQUEST_INCIDENT_REPORT_APPROVAL":"signature|privileged",
"android.permission.REQUEST_INSTALL_PACKAGES":"signature|appop",
"android.permission.REQUEST_NETWORK_SCORES":"signature|setup",
"android.permission.REQUEST_NOTIFICATION_ASSISTANT_SERVICE":"signature|privileged|role",
"android.permission.REQUEST_OBSERVE_COMPANION_DEVICE_PRESENCE":"normal",
"android.permission.REQUEST_PASSWORD_COMPLEXITY":"normal",
"android.permission.REQUEST_UNIQUE_ID_ATTESTATION":"signature",
"android.permission.RESET_APP_ERRORS":"signature",
"android.permission.RESET_FINGERPRINT_LOCKOUT":"signature",
"android.permission.RESET_PASSWORD":"signature|privileged",
"android.permission.RESET_SHORTCUT_MANAGER_THROTTLING":"signature",
"android.permission.RESTART_PACKAGES":"normal",
"android.permission.RESTART_WIFI_SUBSYSTEM":"signature|privileged",
"android.permission.RESTORE_RUNTIME_PERMISSIONS":"signature",
"android.permission.RESTRICTED_VR_ACCESS":"signature|preinstalled",
"android.permission.RETRIEVE_WINDOW_CONTENT":"signature|privileged",
"android.permission.RETRIEVE_WINDOW_TOKEN":"signature",
"android.permission.REVIEW_ACCESSIBILITY_SERVICES":"signature",
"android.permission.REVOKE_POST_NOTIFICATIONS_WITHOUT_KILL":"signature",
"android.permission.REVOKE_RUNTIME_PERMISSIONS":"signature|installer|verifier",
"android.permission.ROTATE_SURFACE_FLINGER":"signature|recents",
"android.permission.RUN_IN_BACKGROUND":"signature",
"android.permission.SCHEDULE_EXACT_ALARM":"normal|appop",
"android.permission.SCHEDULE_PRIORITIZED_ALARM":"signature|privileged",
"android.permission.SCORE_NETWORKS":"signature|privileged",
"android.permission.SECURE_ELEMENT_PRIVILEGED_OPERATION":"signature|privileged",
"android.permission.SEND_CATEGORY_CAR_NOTIFICATIONS":"signature|privileged",
"android.permission.SEND_DEVICE_CUSTOMIZATION_READY":"signature|privileged",
"android.permission.SEND_EMBMS_INTENTS":"signature|privileged",
"android.permission.SEND_RESPOND_VIA_MESSAGE":"signature|privileged",
"android.permission.SEND_SAFETY_CENTER_UPDATE":"internal|privileged",
"android.permission.SEND_SHOW_SUSPENDED_APP_DETAILS":"signature",
"android.permission.SEND_SMS":"dangerous",
"android.permission.SEND_SMS_NO_CONFIRMATION":"signature|privileged",
"android.permission.SERIAL_PORT":"signature|privileged",
"android.permission.SET_ACTIVITY_WATCHER":"signature",
"android.permission.SET_ALWAYS_FINISH":"signature|privileged|development",
"android.permission.SET_AND_VERIFY_LOCKSCREEN_CREDENTIALS":"signature",
"android.permission.SET_ANIMATION_SCALE":"signature|privileged|development",
"android.permission.SET_CLIP_SOURCE":"signature|recents",
"android.permission.SET_DEBUG_APP":"signature|privileged|development",
"android.permission.SET_DEFAULT_ACCOUNT_FOR_CONTACTS":"internal|role",
"android.permission.SET_DISPLAY_OFFSET":"signature|privileged",
"android.permission.SET_GAME_SERVICE":"signature",
"android.permission.SET_HARMFUL_APP_WARNINGS":"signature|verifier",
"android.permission.SET_INITIAL_LOCK":"signature|setup",
"android.permission.SET_INPUT_CALIBRATION":"signature",
"android.permission.SET_KEYBOARD_LAYOUT":"signature",
"android.permission.SET_MEDIA_KEY_LISTENER":"signature|privileged|development",
"android.permission.SET_ORIENTATION":"signature|recents",
"android.permission.SET_POINTER_SPEED":"signature",
"android.permission.SET_PREFERRED_APPLICATIONS":"signature|installer|verifier",
"android.permission.SET_PROCESS_LIMIT":"signature|privileged|development",
"android.permission.SET_SCREEN_COMPATIBILITY":"signature",
"android.permission.SET_SYSTEM_AUDIO_CAPTION":"signature|role",
"android.permission.SET_TIME":"signature|privileged|role",
"android.permission.SET_TIME_ZONE":"signature|privileged|role",
"android.permission.SET_UNRESTRICTED_KEEP_CLEAR_AREAS":"signature|privileged",
"android.permission.SET_VOLUME_KEY_LONG_PRESS_LISTENER":"signature|privileged|development",
"android.permission.SET_WALLPAPER":"normal",
"android.permission.SET_WALLPAPER_COMPONENT":"signature|privileged",
"android.permission.SET_WALLPAPER_DIM_AMOUNT":"signature|privileged",
"android.permission.SET_WALLPAPER_HINTS":"normal",
"android.permission.SHOW_KEYGUARD_MESSAGE":"signature|privileged",
"android.permission.SHUTDOWN":"signature|privileged|role",
"android.permission.SIGNAL_PERSISTENT_PROCESSES":"signature|privileged|development",
"android.permission.SIGNAL_REBOOT_READINESS":"signature|privileged",
"android.permission.SMS_FINANCIAL_TRANSACTIONS":"signature|appop",
"android.permission.SOUNDTRIGGER_DELEGATE_IDENTITY":"signature|privileged",
"android.permission.SOUND_TRIGGER_RUN_IN_BATTERY_SAVER":"signature|privileged",
"android.permission.START_ACTIVITIES_FROM_BACKGROUND":"signature|privileged|vendorPrivileged|oem|verifier|role",
"android.permission.START_ACTIVITY_AS_CALLER":"signature",
"android.permission.START_ANY_ACTIVITY":"signature",
"android.permission.START_CROSS_PROFILE_ACTIVITIES":"signature|role",
"android.permission.START_FOREGROUND_SERVICES_FROM_BACKGROUND":"signature|privileged|vendorPrivileged|oem|verifier|role",
"android.permission.START_REVIEW_PERMISSION_DECISIONS":"signature|installer",
"android.permission.START_TASKS_FROM_RECENTS":"signature|privileged|recents",
"android.permission.START_VIEW_APP_FEATURES":"signature|installer",
"android.permission.START_VIEW_PERMISSION_USAGE":"signature|installer",
"android.permission.STATSCOMPANION":"signature",
"android.permission.STATUS_BAR":"signature|privileged|recents",
"android.permission.STATUS_BAR_SERVICE":"signature",
"android.permission.STOP_APP_SWITCHES":"signature|privileged|recents",
"android.permission.STORAGE_INTERNAL":"signature",
"android.permission.SUBSCRIBED_FEEDS_READ":"normal",
"android.permission.SUBSCRIBED_FEEDS_WRITE":"normal",
"android.permission.SUBSCRIBE_TO_KEYGUARD_LOCKED_STATE":"internal|role",
"android.permission.SUBSTITUTE_NOTIFICATION_APP_NAME":"signature|privileged",
"android.permission.SUBSTITUTE_SHARE_TARGET_APP_NAME_AND_ICON":"signature|privileged",
"android.permission.SUGGEST_EXTERNAL_TIME":"signature|privileged",
"android.permission.SUGGEST_MANUAL_TIME_AND_ZONE":"signature",
"android.permission.SUGGEST_TELEPHONY_TIME_AND_ZONE":"signature",
"android.permission.SUPPRESS_CLIPBOARD_ACCESS_NOTIFICATION":"signature",
"android.permission.SUSPEND_APPS":"signature|role",
"android.permission.SYSTEM_ALERT_WINDOW":"signature|setup|appop|installer|pre23|development",
"android.permission.SYSTEM_APPLICATION_OVERLAY":"signature|recents|role|installer",
"android.permission.SYSTEM_CAMERA":"system|signature|role",
"android.permission.TABLET_MODE":"signature",
"android.permission.TEMPORARY_ENABLE_ACCESSIBILITY":"signature",
"android.permission.TEST_BIOMETRIC":"signature",
"android.permission.TEST_BLACKLISTED_PASSWORD":"signature",
"android.permission.TEST_MANAGE_ROLLBACKS":"signature",
"android.permission.TETHER_PRIVILEGED":"signature|privileged",
"android.permission.TIS_EXTENSION_INTERFACE":"signature|privileged|vendorPrivileged",
"android.permission.TOGGLE_AUTOMOTIVE_PROJECTION":"internal|role",
"android.permission.TRANSMIT_IR":"normal",
"android.permission.TRIGGER_LOST_MODE":"signature|role",
"android.permission.TRIGGER_SHELL_BUGREPORT":"signature",
"android.permission.TRIGGER_SHELL_PROFCOLLECT_UPLOAD":"signature",
"android.permission.TRIGGER_TIME_ZONE_RULES_CHECK":"signature",
"android.permission.TRUST_LISTENER":"signature",
"android.permission.TUNER_RESOURCE_ACCESS":"signature|privileged|vendorPrivileged",
"android.permission.TV_INPUT_HARDWARE":"signature|privileged|vendorPrivileged",
"android.permission.TV_VIRTUAL_REMOTE_CONTROLLER":"signature|privileged",
"android.permission.UNLIMITED_SHORTCUTS_API_CALLS":"signature|role",
"android.permission.UNLIMITED_TOASTS":"signature",
"android.permission.UPDATE_APP_OPS_STATS":"signature|privileged|installer|role",
"android.permission.UPDATE_CONFIG":"signature|privileged",
"android.permission.UPDATE_DEVICE_MANAGEMENT_RESOURCES":"signature|role",
"android.permission.UPDATE_DEVICE_STATS":"signature|privileged|role",
"android.permission.UPDATE_DOMAIN_VERIFICATION_USER_SELECTION":"signature",
"android.permission.UPDATE_FONTS":"signature|privileged",
"android.permission.UPDATE_LOCK":"signature|privileged",
"android.permission.UPDATE_LOCK_TASK_PACKAGES":"signature|setup",
"android.permission.UPDATE_PACKAGES_WITHOUT_USER_ACTION":"normal",
"android.permission.UPDATE_TIME_ZONE_RULES":"signature|privileged",
"android.permission.UPGRADE_RUNTIME_PERMISSIONS":"signature",
"android.permission.USER_ACTIVITY":"signature|privileged",
"android.permission.USE_ATTESTATION_VERIFICATION_SERVICE":"signature",
"android.permission.USE_BIOMETRIC":"normal",
"android.permission.USE_BIOMETRIC_INTERNAL":"signature",
"android.permission.USE_COLORIZED_NOTIFICATIONS":"signature|setup|role",
"android.permission.USE_CREDENTIALS":"normal",
"android.permission.USE_DATA_IN_BACKGROUND":"signature",
"android.permission.USE_EXACT_ALARM":"normal",
"android.permission.USE_FINGERPRINT":"normal",
"android.permission.USE_FULL_SCREEN_INTENT":"normal",
"android.permission.USE_ICC_AUTH_WITH_DEVICE_IDENTIFIER":"signature|appop",
"android.permission.USE_RESERVED_DISK":"signature|privileged",
"android.permission.USE_SIP":"dangerous",
"android.permission.UWB_PRIVILEGED":"signature|privileged",
"android.permission.UWB_RANGING":"dangerous",
"android.permission.VERIFY_ATTESTATION":"signature",
"android.permission.VIBRATE":"normal|instant",
"android.permission.VIBRATE_ALWAYS_ON":"signature",
"android.permission.VIEW_INSTANT_APPS":"signature|preinstalled",
"android.permission.VIRTUAL_INPUT_DEVICE":"signature",
"android.permission.WAKE_LOCK":"normal|instant",
"android.permission.WATCH_APPOPS":"signature|privileged",
"android.permission.WHITELIST_AUTO_REVOKE_PERMISSIONS":"signature|installer",
"android.permission.WHITELIST_RESTRICTED_PERMISSIONS":"signature|installer",
"android.permission.WIFI_ACCESS_COEX_UNSAFE_CHANNELS":"signature|role",
"android.permission.WIFI_SET_DEVICE_MOBILITY_STATE":"signature|privileged",
"android.permission.WIFI_UPDATE_COEX_UNSAFE_CHANNELS":"signature|role",
"android.permission.WIFI_UPDATE_USABILITY_STATS_SCORE":"signature|privileged",
"android.permission.WRITE_APN_SETTINGS":"signature|privileged",
"android.permission.WRITE_BLOCKED_NUMBERS":"signature",
"android.permission.WRITE_CALENDAR":"dangerous",
"android.permission.WRITE_CALL_LOG":"dangerous",
"android.permission.WRITE_CONTACTS":"dangerous",
"android.permission.WRITE_DEVICE_CONFIG":"signature|verifier|configurator",
"android.permission.WRITE_DREAM_STATE":"signature|privileged",
"android.permission.WRITE_EMBEDDED_SUBSCRIPTIONS":"signature|privileged|development",
"android.permission.WRITE_EXTERNAL_STORAGE":"dangerous",
"android.permission.WRITE_GSERVICES":"signature|privileged",
"android.permission.WRITE_MEDIA_STORAGE":"signature|privileged",
"android.permission.WRITE_OBB":"signature|privileged",
"android.permission.WRITE_PROFILE":"normal",
"android.permission.WRITE_SECURE_SETTINGS":"signature|privileged|development|role|installer",
"android.permission.WRITE_SECURITY_LOG":"signature|privileged",
"android.permission.WRITE_SETTINGS":"signature|preinstalled|appop|pre23|role",
"android.permission.WRITE_SETTINGS_HOMEPAGE_DATA":"signature|privileged",
"android.permission.WRITE_SMS":"normal",
"android.permission.WRITE_SOCIAL_STREAM":"normal",
"android.permission.WRITE_SYNC_SETTINGS":"normal",
"android.permission.WRITE_USER_DICTIONARY":"normal",
"com.android.alarm.permission.SET_ALARM":"normal",
"com.android.browser.permission.READ_HISTORY_BOOKMARKS":"normal",
"com.android.browser.permission.WRITE_HISTORY_BOOKMARKS":"normal",
"com.android.launcher.permission.INSTALL_SHORTCUT":"normal",
"com.android.launcher.permission.UNINSTALL_SHORTCUT":"normal",
"com.android.permission.INSTALL_EXISTING_PACKAGES":"signature|privileged|role",
"com.android.permission.USE_INSTALLER_V2":"signature|privileged",
"com.android.permission.USE_SYSTEM_DATA_LOADERS":"signature",
"com.android.voicemail.permission.ADD_VOICEMAIL":"dangerous",
"com.android.voicemail.permission.READ_VOICEMAIL":"signature|privileged|role",
"com.android.voicemail.permission.WRITE_VOICEMAIL":"signature|privileged|role"
};

}, new URL("../permission-data.js?v=c69b9d5d6e0e", __base).href],
"permission-groups-data.js": [(__e, __r, __m) => {
__def(__e, { PERMISSION_GROUPS: () => PERMISSION_GROUPS });

const PERMISSION_GROUPS={
"android.permission.ACCEPT_HANDOVER":"PHONE",
"android.permission.ACCESS_BACKGROUND_LOCATION":"LOCATION",
"android.permission.ACCESS_COARSE_LOCATION":"LOCATION",
"android.permission.ACCESS_FINE_LOCATION":"LOCATION",
"android.permission.ACCESS_MEDIA_LOCATION":"READ_MEDIA_VISUAL",
"android.permission.ACTIVITY_RECOGNITION":"ACTIVITY_RECOGNITION",
"android.permission.ANSWER_PHONE_CALLS":"PHONE",
"android.permission.BLUETOOTH_ADVERTISE":"NEARBY_DEVICES",
"android.permission.BLUETOOTH_CONNECT":"NEARBY_DEVICES",
"android.permission.BLUETOOTH_SCAN":"NEARBY_DEVICES",
"android.permission.BODY_SENSORS":"SENSORS",
"android.permission.BODY_SENSORS_BACKGROUND":"SENSORS",
"android.permission.CALL_PHONE":"PHONE",
"android.permission.CAMERA":"CAMERA",
"android.permission.GET_ACCOUNTS":"CONTACTS",
"android.permission.NEARBY_WIFI_DEVICES":"NEARBY_DEVICES",
"android.permission.POST_NOTIFICATIONS":"NOTIFICATIONS",
"android.permission.PROCESS_OUTGOING_CALLS":"CALL_LOG",
"android.permission.READ_CALENDAR":"CALENDAR",
"android.permission.READ_CALL_LOG":"CALL_LOG",
"android.permission.READ_CELL_BROADCASTS":"SMS",
"android.permission.READ_CONTACTS":"CONTACTS",
"android.permission.READ_EXTERNAL_STORAGE":"STORAGE",
"android.permission.READ_MEDIA_AUDIO":"READ_MEDIA_AURAL",
"android.permission.READ_MEDIA_IMAGES":"READ_MEDIA_VISUAL",
"android.permission.READ_MEDIA_VIDEO":"READ_MEDIA_VISUAL",
"android.permission.READ_PHONE_NUMBERS":"PHONE",
"android.permission.READ_PHONE_STATE":"PHONE",
"android.permission.READ_SMS":"SMS",
"android.permission.RECEIVE_MMS":"SMS",
"android.permission.RECEIVE_SMS":"SMS",
"android.permission.RECEIVE_WAP_PUSH":"SMS",
"android.permission.RECORD_AUDIO":"MICROPHONE",
"android.permission.SEND_SMS":"SMS",
"android.permission.USE_SIP":"PHONE",
"android.permission.UWB_RANGING":"NEARBY_DEVICES",
"android.permission.WRITE_CALENDAR":"CALENDAR",
"android.permission.WRITE_CALL_LOG":"CALL_LOG",
"android.permission.WRITE_CONTACTS":"CONTACTS",
"android.permission.WRITE_EXTERNAL_STORAGE":"STORAGE",
"com.android.voicemail.permission.ADD_VOICEMAIL":"PHONE"
};

}, new URL("../permission-groups-data.js?v=c69b9d5d6e0e", __base).href],
"webgl-contexts.js": [(__e, __r, __m) => {
__def(__e, { WORKER_WEBGL_CONTEXTS: () => WORKER_WEBGL_CONTEXTS, trackWebGLContext: () => trackWebGLContext, releaseWebGLContext: () => releaseWebGLContext, liveWebGLContexts: () => liveWebGLContexts, freeWebGLContexts: () => freeWebGLContexts, lossCause: () => lossCause, resetWebGLContexts: () => resetWebGLContexts });

const WORKER_WEBGL_CONTEXTS=4;
const live=[];
let nextId=1;
function trackWebGLContext(owner,label,gl=null){
const entry={id:nextId++,owner,label:String(label??owner),gl,evictedBy:null};
const before=live.filter(other=>!other.evictedBy);
if(before.length>=WORKER_WEBGL_CONTEXTS)before[0].evictedBy={label:entry.label,live:before.length+1};
live.push(entry);return entry;
}
function releaseWebGLContext(entry,{lose=true}={}){
if(!entry)return false;const at=live.indexOf(entry);if(at<0)return false;live.splice(at,1);
if(lose){try{if(!entry.gl?.isContextLost?.())entry.gl?.getExtension?.('WEBGL_lose_context')?.loseContext();}catch{}}
return true;
}
const liveWebGLContexts=()=>live.filter(entry=>!entry.evictedBy).map(({id,owner,label})=>({id,owner,label}));
const freeWebGLContexts=()=>Math.max(0,WORKER_WEBGL_CONTEXTS-live.filter(entry=>!entry.evictedBy).length);
function lossCause(entry){
if(!entry?.evictedBy)return null;
return`pushed out by a newer WebGL context (${entry.evictedBy.label}): the browser keeps at most ${WORKER_WEBGL_CONTEXTS} WebGL contexts per Worker and drops the oldest`;
}
function resetWebGLContexts(){live.length=0;nextId=1;}

}, new URL("../webgl-contexts.js?v=c69b9d5d6e0e", __base).href],
"device-identity-data.js": [(__e, __r, __m) => {
__def(__e, { DEVICE_IDENTITY_TAG: () => DEVICE_IDENTITY_TAG, DEVICE_IDENTITY_PROPERTIES: () => DEVICE_IDENTITY_PROPERTIES, DEVICE_IDENTITY_ABI_PROPERTIES: () => DEVICE_IDENTITY_ABI_PROPERTIES, FINGERPRINT_PARTS: () => FINGERPRINT_PARTS, BUILD_FIELD_PROPERTIES: () => BUILD_FIELD_PROPERTIES, VARIANT_RULES: () => VARIANT_RULES, RELEASE_TAG_CHANGES: () => RELEASE_TAG_CHANGES, LAB_PLATFORM_CERTIFICATE_SHA256: () => LAB_PLATFORM_CERTIFICATE_SHA256 });

const DEVICE_IDENTITY_TAG="android-13.0.0_r1";
const DEVICE_IDENTITY_PROPERTIES=[["ro.adb.secure","1"],["ro.allow.mock.location","0"],["ro.baseband","unknown"],["ro.boot.hardware","wasm-js"],["ro.bootloader","unknown"],["ro.bootmode","unknown"],["ro.build.date","Thu Jan  1 00:00:00 UTC 1970"],["ro.build.date.utc","0"],["ro.build.description","browser-vm-user 13 TP1A.220624.014 apkweb release-keys"],["ro.build.display.id","TP1A.220624.014"],["ro.build.fingerprint","apkweb/browser-vm/browser:13/TP1A.220624.014/apkweb:user/release-keys"],["ro.build.flavor","browser-vm-user"],["ro.build.host","apkweb-host"],["ro.build.id","TP1A.220624.014"],["ro.build.product","browser"],["ro.build.tags","release-keys"],["ro.build.type","user"],["ro.build.user","apkweb"],["ro.build.version.all_codenames","REL"],["ro.build.version.base_os",""],["ro.build.version.codename","REL"],["ro.build.version.incremental","apkweb"],["ro.build.version.known_codenames","Base,Base11,Cupcake,Donut,Eclair,Eclair01,EclairMr1,Froyo,Gingerbread,GingerbreadMr1,Honeycomb,HoneycombMr1,HoneycombMr2,IceCreamSandwich,IceCreamSandwichMr1,JellyBean,JellyBeanMr1,JellyBeanMr2,Kitkat,KitkatWatch,Lollipop,LollipopMr1,M,N,NMr1,O,OMr1,P,Q,R,S,Sv2,Tiramisu"],["ro.build.version.min_supported_target_sdk","23"],["ro.build.version.preview_sdk","0"],["ro.build.version.preview_sdk_fingerprint","REL"],["ro.build.version.release","13"],["ro.build.version.release_or_codename","13"],["ro.build.version.release_or_preview_display","13"],["ro.build.version.sdk","33"],["ro.build.version.security_patch","2022-08-05"],["ro.debuggable","0"],["ro.hardware","wasm-js"],["ro.product.board","apkweb"],["ro.product.brand","apkweb"],["ro.product.cpu.abilist32","wasm32"],["ro.product.device","browser"],["ro.product.manufacturer","APK Browser Lab"],["ro.product.model","APK Browser VM"],["ro.product.name","browser-vm"],["ro.product.system.brand","apkweb"],["ro.product.system.device","browser"],["ro.product.system.manufacturer","APK Browser Lab"],["ro.product.system.model","APK Browser VM"],["ro.product.system.name","browser-vm"],["ro.revision","0"],["ro.secure","1"],["ro.system.build.date","Thu Jan  1 00:00:00 UTC 1970"],["ro.system.build.date.utc","0"],["ro.system.build.fingerprint","apkweb/browser-vm/browser:13/TP1A.220624.014/apkweb:user/release-keys"],["ro.system.build.id","TP1A.220624.014"],["ro.system.build.tags","release-keys"],["ro.system.build.type","user"],["ro.system.build.version.incremental","apkweb"],["ro.system.build.version.release","13"],["ro.system.build.version.release_or_codename","13"],["ro.system.build.version.sdk","33"],["ro.system.product.cpu.abilist32","wasm32"],["ro.wifi.channels",""],["security.perf_harden","1"]];
const DEVICE_IDENTITY_ABI_PROPERTIES={"default":[["ro.product.cpu.abi","wasm32"],["ro.product.cpu.abilist","wasm32"],["ro.product.cpu.abilist64",""],["ro.system.product.cpu.abilist","wasm32"],["ro.system.product.cpu.abilist64",""],["ro.zygote","zygote32"]],"arm64":[["ro.product.cpu.abi","arm64-v8a"],["ro.product.cpu.abilist","arm64-v8a,wasm32"],["ro.product.cpu.abilist64","arm64-v8a"],["ro.system.product.cpu.abilist","arm64-v8a,wasm32"],["ro.system.product.cpu.abilist64","arm64-v8a"],["ro.zygote","zygote64_32"]]};
const FINGERPRINT_PARTS=[["property","ro.product.brand"],["separator","/"],["property","ro.product.name"],["separator","/"],["property","ro.product.device"],["separator",":"],["property","ro.build.version.release_or_codename"],["separator","/"],["property","ro.build.id"],["separator","/"],["property","ro.build.version.incremental"],["separator",":"],["property","ro.build.type"],["separator","/"],["property","ro.build.tags"]];
const BUILD_FIELD_PROPERTIES={"Build":[["ID","ro.build.id","string"],["DISPLAY","ro.build.display.id","string"],["PRODUCT","ro.product.name","string"],["DEVICE","ro.product.device","string"],["BOARD","ro.product.board","string"],["MANUFACTURER","ro.product.manufacturer","string"],["BRAND","ro.product.brand","string"],["MODEL","ro.product.model","string"],["BOOTLOADER","ro.bootloader","string"],["HARDWARE","ro.hardware","string"],["SKU","ro.boot.hardware.sku","string"],["ODM_SKU","ro.boot.product.hardware.sku","string"],["SERIAL","no.such.thing","string"],["SUPPORTED_ABIS","ro.product.cpu.abilist","list",","],["SUPPORTED_32_BIT_ABIS","ro.product.cpu.abilist32","list",","],["SUPPORTED_64_BIT_ABIS","ro.product.cpu.abilist64","list",","],["TYPE","ro.build.type","string"],["TAGS","ro.build.tags","string"],["USER","ro.build.user","string"],["HOST","ro.build.host","string"]],"VERSION":[["INCREMENTAL","ro.build.version.incremental","string"],["RELEASE","ro.build.version.release","string"],["RELEASE_OR_CODENAME","ro.build.version.release_or_codename","string"],["RELEASE_OR_PREVIEW_DISPLAY","ro.build.version.release_or_preview_display","string"],["BASE_OS","ro.build.version.base_os","raw",""],["SECURITY_PATCH","ro.build.version.security_patch","raw",""],["SDK","ro.build.version.sdk","string"],["PREVIEW_SDK_FINGERPRINT","ro.build.version.preview_sdk_fingerprint","raw","REL"],["CODENAME","ro.build.version.codename","string"]]};
const VARIANT_RULES={"user":{"ro.secure":"1","security.perf_harden":"1","ro.adb.secure":"1","ro.allow.mock.location":"0","ro.debuggable":"0"}};
const RELEASE_TAG_CHANGES=["-test-keys","-dev-keys","+release-keys"];
const LAB_PLATFORM_CERTIFICATE_SHA256="dcc4bbf5a80a560984d0385a865a7921962664772b10a69feacd2dacfa5df9f9";

}, new URL("../device-identity-data.js?v=c69b9d5d6e0e", __base).href],
"protected-native.js": [(__e, __r, __m) => {
__def(__e, { PROTECTED_NATIVE_LIBRARY: () => PROTECTED_NATIVE_LIBRARY });

const PROTECTED_NATIVE_LIBRARY=/^(?:[0-9a-f]{4,6}|.*(?:guard|protect|shield|tamper|tmxprofiling|threatmetrix|toolchecker|rootbeer|promon|appdome|arxan|jiagu|secneo|bangcle|ijiami|softpos|payment|attest|integrity).*)$/i;

}, new URL("../protected-native.js?v=c69b9d5d6e0e", __base).href],
"native-library-hints.js": [(__e, __r, __m) => {
__def(__e, { LIBRARY_HINTS: () => LIBRARY_HINTS, guessLibrary: () => guessLibrary, describeNativeLibrary: () => describeNativeLibrary });

const { inspectELF } = __r("native-inspector.js");
const LIBRARY_HINTS=[
{id:'mcrypt',label:'libmcrypt',provides:['mcrypt_','mdecrypt_'],banners:['libmcrypt']},
{id:'sqlite',label:'SQLite',provides:['sqlite3_'],banners:['SQLite format 3','SQLite version ']},
{id:'sqlcipher',label:'SQLCipher',provides:['sqlcipher_'],banners:['SQLCipher']},
{id:'openssl',label:'OpenSSL',provides:['SSL_','EVP_','OPENSSL_','CRYPTO_','BIO_','X509_','RSA_','EC_KEY_','BN_','OSSL_','ERR_get_error'],banners:['OpenSSL ']},
{id:'boringssl',label:'BoringSSL',provides:['CBS_','CBB_','OPENSSL_malloc'],banners:['BoringSSL']},
{id:'mbedtls',label:'Mbed TLS',provides:['mbedtls_'],banners:['mbed TLS']},
{id:'wolfssl',label:'wolfSSL',provides:['wolfSSL_','wc_'],banners:['wolfSSL']},
{id:'cryptopp',label:'Crypto++',contains:['CryptoPP'],banners:['Crypto++']},
{id:'libsodium',label:'libsodium',provides:['sodium_','crypto_secretbox','crypto_box_','crypto_sign_','crypto_aead_'],banners:['libsodium']},
{id:'zstd',label:'Zstandard',provides:['ZSTD_','ZSTDMT_','FSE_','HUF_'],banners:['Zstandard']},
{id:'lz4',label:'LZ4',provides:['LZ4_','LZ4F_','LZ4HC_','lz4'],banners:['LZ4 compression']},
{id:'lzma',label:'xz / liblzma',provides:['lzma_','LzmaDec','Lzma2Dec','Lzma2Enc'],banners:['XZ Utils','xz-embedded']},
{id:'brotli',label:'Brotli',provides:['Brotli'],banners:[]},
{id:'bzip2',label:'bzip2',provides:['BZ2_'],banners:['bzip2 1.']},
{id:'zlib',label:'zlib',provides:['zlibVersion','deflateInit_','inflateInit_','deflateInit2_','inflateInit2_','gzopen','adler32','compress2'],banners:['deflate 1.','inflate 1.']},
{id:'libpng',label:'libpng',provides:['png_'],banners:['libpng version']},
{id:'libjpeg',label:'libjpeg(-turbo)',provides:['jpeg_','tjCompress','tjDecompress','tjInit'],banners:['libjpeg-turbo']},
{id:'libwebp',label:'libwebp',provides:['WebPEncode','WebPDecode','WebPPicture','WebPConfig','WebPGet','VP8'],banners:['libwebp']},
{id:'giflib',label:'giflib',provides:['DGif','EGif','GifMakeMapObject'],banners:[]},
{id:'freetype',label:'FreeType',provides:['FT_'],banners:['FreeType']},
{id:'harfbuzz',label:'HarfBuzz',provides:['hb_'],banners:['HarfBuzz']},
{id:'opus',label:'Opus',provides:['opus_','celt_','silk_'],banners:['libopus']},
{id:'ffmpeg',label:'FFmpeg',provides:['av_','avcodec_','avformat_','avfilter_','swr_','sws_'],banners:['FFmpeg','Lavc']},
{id:'curl',label:'libcurl',provides:['curl_'],banners:['libcurl/']},
{id:'libxml2',label:'libxml2',provides:['xmlParse','xmlNew','xmlFree','xmlDoc','xmlReadMemory'],banners:['libxml2']},
{id:'expat',label:'Expat',provides:['XML_Parser','XML_Parse','XML_SetElementHandler'],banners:['expat_']},
{id:'protobuf',label:'Protocol Buffers',contains:['6google8protobuf'],banners:['google.protobuf']},
{id:'lua',label:'Lua',provides:['lua_','luaL_','luaopen_'],banners:['Lua 5.']},
{id:'uv',label:'libuv',provides:['uv_'],banners:[]},
{id:'boost',label:'Boost',contains:['5boost'],banners:[]},
];
const prefixCount=(names,prefixes,contains)=>{
let n=0;
for(const name of names)if(prefixes?.some(p=>name.startsWith(p))||contains?.some(c=>name.includes(c)))n++;
return n;
};
function guessLibrary({exportNames=[],importNames=[],bytes=null}={},table=LIBRARY_HINTS){
const found=[];
let text=null;
for(const hint of table){
const provided=prefixCount(exportNames,hint.provides,hint.contains);
if(provided){found.push({id:hint.id,label:hint.label,kind:'provides',matches:provided});continue;}
const used=prefixCount(importNames,hint.provides,hint.contains);
if(used>=2){found.push({id:hint.id,label:hint.label,kind:'uses',matches:used});continue;}
if(bytes&&hint.banners?.length){
text??=new TextDecoder('latin1').decode(bytes);
const banner=hint.banners.find(b=>text.includes(b));
if(banner)found.push({id:hint.id,label:hint.label,kind:'banner',matches:1});
}
}
const order={provides:0,uses:1,banner:2};
return found.sort((a,b)=>order[a.kind]-order[b.kind]||b.matches-a.matches||a.id.localeCompare(b.id));
}
const nameRank=n=>n.startsWith('Java_')||n.startsWith('JNI_')?0:n.startsWith('_')?2:1;
const sampleNames=names=>names.map((n,i)=>[n,i]).sort((a,b)=>nameRank(a[0])-nameRank(b[0])||a[1]-b[1]).slice(0,6).map(([n])=>n);
const ELF_ANALYSIS_LIMIT=32*1024*1024;
function describeNativeLibrary(bytes){
const out={size:bytes.length};
if(bytes.length>ELF_ANALYSIS_LIMIT)return{...out,error:'too large to analyze'};
let elf;
try{elf=inspectELF(bytes,{maxNames:4000,maxSymbols:20000});}
catch(error){return{...out,error:String(error.message??error).replace(/^ELF inspection: /,'').slice(0,80)};}
const text=new TextDecoder('latin1').decode(bytes);
return{
...out,bits:elf.bits,architecture:elf.architecture,
needed:elf.needed.slice(0,8),neededCount:elf.needed.length,
exportCount:elf.exportCount,exportSample:sampleNames(elf.exportNames).map(n=>n.length>60?n.slice(0,57)+'...':n),
importCount:elf.importCount,jniOnLoad:elf.jniOnLoad,registerNatives:text.includes('RegisterNatives'),
noSymbols:elf.exportCount+elf.importCount===0,
hints:guessLibrary({exportNames:elf.exportNames,importNames:elf.importNames,bytes}).slice(0,2),
};
}

}, new URL("../native-library-hints.js?v=c69b9d5d6e0e", __base).href],
"inflate.js": [(__e, __r, __m) => {
__def(__e, { inflateRaw: () => inflateRaw });

const LENGTH_BASE=new Uint16Array([3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258]);
const LENGTH_EXTRA=new Uint8Array([0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0]);
const DIST_BASE=new Uint16Array([1,2,3,4,5,7,9,13,17,25,33,49,65,97,129,193,257,385,513,769,1025,1537,2049,3073,4097,6145,8193,12289,16385,24577]);
const DIST_EXTRA=new Uint8Array([0,0,0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7,8,8,9,9,10,10,11,11,12,12,13,13]);
const CODE_ORDER=new Uint8Array([16,17,18,0,8,7,9,6,10,5,11,4,12,3,13,2,14,1,15]);
const FAST_BITS=10,FAST_SIZE=1<<FAST_BITS,FAST_MASK=FAST_SIZE-1;
const BIT_REV=new Uint16Array(FAST_SIZE);
for(let i=0;i<FAST_SIZE;i++){
let x=i,r=0;
for(let b=0;b<FAST_BITS;b++){r=(r<<1)|(x&1);x>>>=1;}
BIT_REV[i]=r;
}
function makeTable(maxSymbols,fastBits=FAST_BITS){
return{count:new Uint16Array(16),symbols:new Uint16Array(maxSymbols),fast:new Int32Array(1<<fastBits),fastBits,fastMask:(1<<fastBits)-1};
}
const OFFSETS=new Uint16Array(16);
const NEXT_CODE=new Uint16Array(16);
function buildHuffman(lengths,lenCount,table,mode=0){
const{count,symbols,fast,fastBits}=table;
count.fill(0);
for(let i=0;i<lenCount;i++){
const l=lengths[i];
if(l)count[l]++;
}
OFFSETS[0]=0;
let code=0;
for(let i=1;i<16;i++){
OFFSETS[i]=OFFSETS[i-1]+count[i-1];
code=(code+count[i-1])<<1;
NEXT_CODE[i]=code;
}
fast.fill(0);
const fastSize=1<<fastBits;
const revShift=FAST_BITS-fastBits;
for(let symbol=0;symbol<lenCount;symbol++){
const l=lengths[symbol];
if(!l)continue;
symbols[OFFSETS[l]++]=symbol;
if(l<=fastBits){
const c=NEXT_CODE[l]++;
if(c<(1<<l)){
const rev=BIT_REV[c<<(fastBits-l)]>>>revShift;
let entry;
if(mode===1){
if(symbol<256)entry=(symbol<<8)|l;
else if(symbol===256)entry=32|l;
else if(symbol<=285){const idx=symbol-257;entry=(LENGTH_BASE[idx]<<16)|(LENGTH_EXTRA[idx]<<8)|64|l;}
else entry=96|l;
}else if(mode===2){
entry=symbol<30?(DIST_BASE[symbol]<<12)|(DIST_EXTRA[symbol]<<5)|l:(31<<5)|l;
}else{
entry=(symbol<<5)|l;
}
const step=1<<l;
for(let idx=rev;idx<fastSize;idx+=step)fast[idx]=entry;
}
}else{
NEXT_CODE[l]++;
}
}
return table;
}
let fixedLiteral=null,fixedDistance=null;
const dynCode=makeTable(19,7);
const dynLit=makeTable(288,FAST_BITS);
const dynDist=makeTable(32,FAST_BITS);
const codeLengthsBuf=new Uint8Array(19);
const allLengthsBuf=new Uint8Array(320);
function inflateRaw(input,expectedSize){
const inputLen=input.length;
let position=0,bitBuffer=0,bitCount=0;
const out=new Uint8Array(expectedSize);
let outPosition=0;
const bits=(need)=>{
while(bitCount<need){
if(position>=inputLen)throw new Error('Unexpected end of deflate stream');
bitBuffer|=input[position++]<<bitCount;
bitCount+=8;
}
const value=bitBuffer&((1<<need)-1);
bitBuffer>>>=need;
bitCount-=need;
return value;
};
const decodeSlow=(table)=>{
const count=table.count,symbols=table.symbols;
let code=0,first=0,index=0;
for(let length=1;length<16;length++){
if(bitCount===0){
if(position>=inputLen)throw new Error('Unexpected end of deflate stream');
bitBuffer=input[position++];
bitCount=8;
}
code|=bitBuffer&1;
bitBuffer>>>=1;
bitCount--;
const c=count[length];
if(code-c<first)return symbols[index+(code-first)];
index+=c;first+=c;first<<=1;code<<=1;
}
throw new Error('Invalid Huffman code');
};
for(let last=0;!last;){
last=bits(1);const type=bits(2);
if(type===0){
position-=bitCount>>3;
bitBuffer=0;bitCount=0;
if(position+4>inputLen)throw new Error('Truncated stored block');
const length=input[position]|(input[position+1]<<8);position+=4;
if(position+length>inputLen||outPosition+length>expectedSize)throw new Error('Stored block exceeds bounds');
out.set(input.subarray(position,position+length),outPosition);position+=length;outPosition+=length;
}else if(type===1||type===2){
let literal,distance;
if(type===1){
if(!fixedLiteral){
const lengths=new Uint8Array(288);
lengths.fill(8,0,144);lengths.fill(9,144,256);lengths.fill(7,256,280);lengths.fill(8,280,288);
fixedLiteral=buildHuffman(lengths,288,makeTable(288,FAST_BITS),1);
fixedDistance=buildHuffman(new Uint8Array(30).fill(5),30,makeTable(30,5),2);
}
literal=fixedLiteral;distance=fixedDistance;
}else{
const nlen=bits(5)+257,ndist=bits(5)+1,ncode=bits(4)+4;
codeLengthsBuf.fill(0);
for(let i=0;i<ncode;i++)codeLengthsBuf[CODE_ORDER[i]]=bits(3);
buildHuffman(codeLengthsBuf,19,dynCode,0);
const total=nlen+ndist;
const cFast=dynCode.fast;
for(let index=0;index<total;){
while(bitCount<7&&position<inputLen){bitBuffer|=input[position++]<<bitCount;bitCount+=8;}
const entry=cFast[bitBuffer&127],l=entry&31;
let symbol;
if(l>0){
if(l>bitCount)throw new Error('Unexpected end of deflate stream');
bitBuffer>>>=l;bitCount-=l;symbol=entry>>>5;
}else{
symbol=decodeSlow(dynCode);
}
if(symbol<16)allLengthsBuf[index++]=symbol;
else{
let repeat,value=0;
if(symbol===16){if(!index)throw new Error('Repeat without previous length');value=allLengthsBuf[index-1];repeat=3+bits(2);}
else if(symbol===17)repeat=3+bits(3);else repeat=11+bits(7);
if(index+repeat>total)throw new Error('Too many code lengths');
while(repeat--)allLengthsBuf[index++]=value;
}
}
literal=buildHuffman(allLengthsBuf,nlen,dynLit,1);
distance=buildHuffman(allLengthsBuf.subarray(nlen,total),ndist,dynDist,2);
}
const litFast=literal.fast,distFast=distance.fast,distMask=distance.fastMask;
for(;;){
if(bitCount<15){
while(bitCount<=24&&position<inputLen){bitBuffer|=input[position++]<<bitCount;bitCount+=8;}
}
let entry=litFast[bitBuffer&FAST_MASK],l=entry&31;
let length,lex;
if(l>0){
if(l>bitCount)throw new Error('Unexpected end of deflate stream');
bitBuffer>>>=l;bitCount-=l;
const tag=entry&0xe0;
if(tag===0){
if(outPosition>=expectedSize)throw new Error('Inflated data exceeds declared size');
out[outPosition++]=entry>>>8;
continue;
}
if(tag===32)break;
if(tag===96)throw new Error('Invalid length symbol');
length=entry>>>16;
lex=(entry>>>8)&15;
}else{
const symbol=decodeSlow(literal);
if(symbol<256){
if(outPosition>=expectedSize)throw new Error('Inflated data exceeds declared size');
out[outPosition++]=symbol;
continue;
}
if(symbol===256)break;
const lengthIndex=symbol-257;
if(lengthIndex>=29)throw new Error('Invalid length symbol');
length=LENGTH_BASE[lengthIndex];
lex=LENGTH_EXTRA[lengthIndex];
}
if(lex){
while(bitCount<lex){
if(position>=inputLen)throw new Error('Unexpected end of deflate stream');
bitBuffer|=input[position++]<<bitCount;bitCount+=8;
}
length+=bitBuffer&((1<<lex)-1);
bitBuffer>>>=lex;bitCount-=lex;
}
if(bitCount<15){
while(bitCount<=24&&position<inputLen){bitBuffer|=input[position++]<<bitCount;bitCount+=8;}
}
entry=distFast[bitBuffer&distMask];l=entry&31;
let dist,dex;
if(l>0){
if(l>bitCount)throw new Error('Unexpected end of deflate stream');
bitBuffer>>>=l;bitCount-=l;
dex=(entry>>>5)&31;
if(dex===31)throw new Error('Invalid distance symbol');
dist=entry>>>12;
}else{
const distSymbol=decodeSlow(distance);
if(distSymbol>=30)throw new Error('Invalid distance symbol');
dist=DIST_BASE[distSymbol];
dex=DIST_EXTRA[distSymbol];
}
if(dex){
while(bitCount<dex){
if(position>=inputLen)throw new Error('Unexpected end of deflate stream');
bitBuffer|=input[position++]<<bitCount;bitCount+=8;
}
dist+=bitBuffer&((1<<dex)-1);
bitBuffer>>>=dex;bitCount-=dex;
}
if(dist>outPosition||outPosition+length>expectedSize)throw new Error('Invalid back-reference');
if(dist===1){
out.fill(out[outPosition-1],outPosition,outPosition+length);
outPosition+=length;
}else if(dist>=length&&length>=16){
out.copyWithin(outPosition,outPosition-dist,outPosition-dist+length);
outPosition+=length;
}else{
let src=outPosition-dist;
const end=outPosition+length;
while(outPosition<end)out[outPosition++]=out[src++];
}
}
}else throw new Error('Invalid deflate block type');
}
if(outPosition!==expectedSize)throw new Error('Inflated size mismatch');
return out;
}

}, new URL("../inflate.js?v=c69b9d5d6e0e", __base).href],
"virtual-http-socket.js": [(__e, __r, __m) => {
__def(__e, { HIGH_WATER: () => HIGH_WATER, CHUNK: () => CHUNK, MAX_HEAD: () => MAX_HEAD, MAX_BODY: () => MAX_BODY, SocketFailure: () => SocketFailure, NotServed: () => NotServed, describeBytes: () => describeBytes, badRequestLineByte: () => badRequestLineByte, RequestParser: () => RequestParser, REASONS: () => REASONS, serializeResponseHead: () => serializeResponseHead, CONTINUE: () => CONTINUE, targetUrl: () => targetUrl, VirtualHttpSocket: () => VirtualHttpSocket });

const HIGH_WATER=256*1024,CHUNK=64*1024,MAX_HEAD=64*1024,MAX_BODY=128*1024*1024;
const { websocketRequest, acceptKey, FrameDecoder, encodeFrame, closePayload, OPCODE } = __r("websocket-bridge.js");
const TUNNEL_PREFIX=64*1024;
const encoder=new TextEncoder();
const latin1=bytes=>{let text='';for(let i=0;i<bytes.length;i+=8192)text+=String.fromCharCode(...bytes.subarray(i,i+8192));return text;};
const bytesOf=text=>{const out=new Uint8Array(text.length);for(let i=0;i<text.length;i++)out[i]=text.charCodeAt(i)&255;return out;};
const concat=(a,b)=>{if(!a.length)return b;if(!b.length)return a;const out=new Uint8Array(a.length+b.length);out.set(a,0);out.set(b,a.length);return out;};
class SocketFailure extends Error{constructor(type,message){super(message);this.javaType=type;}}
class NotServed extends Error{constructor(message){super(message);this.kind='raw-socket-unsupported';}}
const hex=(bytes,count=16)=>[...bytes.subarray(0,count)].map(b=>b.toString(16).padStart(2,'0')).join(' ');
const printable=(bytes,count=16)=>JSON.stringify(String.fromCharCode(...[...bytes.subarray(0,count)].map(b=>(b>=0x20&&b<0x7f?b:0x2e))));
function describeBytes(bytes){
let what='';
if(bytes[0]===0x16&&bytes[1]===0x03)what=' (a TLS record: the app starts its own TLS handshake; the lab serves TLS only through SSLSocketFactory.createSocket(socket, host, port, autoClose), where the browser\'s fetch does the real TLS)';
else if(bytes.length>=4&&String.fromCharCode(...bytes.subarray(0,4))==='SSH-')what=' (an SSH banner)';
else if(bytes.length>=3&&String.fromCharCode(...bytes.subarray(0,3))==='PRI')what=' (the HTTP/2 connection preface; the lab serves HTTP/1.1 only, so the ALPN protocol it offers is http/1.1)';
else if(bytes[0]===0x00||bytes[0]===0x03||bytes[0]===0x05)what=' (a binary protocol)';
return`first bytes ${hex(bytes)} ${printable(bytes)}${what}`;
}
const isToken=b=>(b>=0x30&&b<=0x39)||(b>=0x41&&b<=0x5a)||(b>=0x61&&b<=0x7a)||b===0x21||(b>=0x23&&b<=0x27)||b===0x2a||b===0x2b||b===0x2d||b===0x2e||b===0x5e||b===0x5f||b===0x60||b===0x7c||b===0x7e;
const VERSION='HTTP/1.1';
function badRequestLineByte(bytes){
let phase=0,methodLength=0,targetLength=0,versionAt=0;
for(let i=0;i<bytes.length;i++){
const b=bytes[i];
if(phase===0){if(isToken(b)&&++methodLength<=32)continue;if(b===0x20&&methodLength>0){phase=1;continue;}return i;}
if(phase===1){if(b===0x20&&targetLength>0){phase=2;continue;}if(b<=0x20||b===0x7f||++targetLength>MAX_HEAD)return i;continue;}
if(versionAt<VERSION.length){const wanted=VERSION.charCodeAt(versionAt);if(b===wanted||(versionAt===7&&b===0x30)){versionAt++;continue;}return i;}
if(versionAt===VERSION.length){if(b===0x0d){versionAt++;continue;}return i;}
if(b===0x0a)return-1;
return i;
}
return-1;
}
class RequestParser{
constructor(){this.buffer=new Uint8Array(0);this.mode='head';this.head=null;this.body=[];this.remaining=0;this.chunkRemaining=-1;this.trailers=false;}
get idle(){return this.mode==='head'&&this.buffer.length===0;}
push(bytes){
this.buffer=concat(this.buffer,bytes);const events=[];
for(;;){
if(this.mode==='head'){
let skip=0;while(skip+1<this.buffer.length&&this.buffer[skip]===0x0d&&this.buffer[skip+1]===0x0a)skip+=2;
if(skip)this.buffer=this.buffer.subarray(skip);
if(this.buffer.length===0||(this.buffer.length===1&&this.buffer[0]===0x0d))return events;
const bad=badRequestLineByte(this.buffer);
if(bad>=0)throw new NotServed(`the bytes written to the socket are not an HTTP/1.1 request line (${describeBytes(this.buffer)})`);
const end=indexOfHeadEnd(this.buffer);
if(end<0){if(this.buffer.length>MAX_HEAD)throw new NotServed(`HTTP request head over ${MAX_HEAD} bytes without an end (${describeBytes(this.buffer)})`);return events;}
this.head=parseHead(this.buffer.subarray(0,end));this.buffer=this.buffer.subarray(end+4);
const{transferEncoding,contentLength}=this.head;
if(transferEncoding){this.mode='chunked';this.chunkRemaining=-1;this.trailers=false;}
else if(contentLength>0){this.mode='length';this.remaining=contentLength;}
else{events.push(this.finish());continue;}
if(this.head.expectContinue&&!(this.mode==='length'&&this.buffer.length>=this.remaining))events.push({type:'continue'});
continue;
}
if(this.mode==='length'){
const take=Math.min(this.remaining,this.buffer.length);if(take){this.body.push(this.buffer.slice(0,take));this.buffer=this.buffer.subarray(take);this.remaining-=take;}
if(this.remaining>0)return events;
events.push(this.finish());continue;
}
if(this.trailers){
const at=indexOfCrlf(this.buffer);if(at<0)return events;
const empty=at===0;this.buffer=this.buffer.subarray(at+2);
if(empty){events.push(this.finish());continue;}
continue;
}
if(this.chunkRemaining<0){
const at=indexOfCrlf(this.buffer);if(at<0){if(this.buffer.length>1024)throw new NotServed('chunk size line over 1 KiB');return events;}
const line=latin1(this.buffer.subarray(0,at)).split(';')[0].trim();
if(!/^[0-9a-fA-F]{1,8}$/.test(line))throw new NotServed(`invalid chunk size ${JSON.stringify(line)} in the request body`);
this.chunkRemaining=parseInt(line,16);this.buffer=this.buffer.subarray(at+2);
if(this.chunkRemaining===0){this.trailers=true;this.chunkRemaining=-1;}
continue;
}
if(this.buffer.length<this.chunkRemaining+2){
const take=Math.min(this.chunkRemaining,this.buffer.length);if(take){this.body.push(this.buffer.slice(0,take));this.buffer=this.buffer.subarray(take);this.chunkRemaining-=take;}
return events;
}
this.body.push(this.buffer.slice(0,this.chunkRemaining));
if(this.buffer[this.chunkRemaining]!==0x0d||this.buffer[this.chunkRemaining+1]!==0x0a)throw new NotServed('chunk data is not followed by CRLF in the request body');
this.buffer=this.buffer.subarray(this.chunkRemaining+2);this.chunkRemaining=-1;
}
}
finish(){
const total=this.body.reduce((n,piece)=>n+piece.length,0),body=new Uint8Array(total);let at=0;for(const piece of this.body){body.set(piece,at);at+=piece.length;}
if(total>MAX_BODY)throw new NotServed(`request body over ${MAX_BODY} bytes`);
const{method,target,version,headers,keepAlive}=this.head;
this.mode='head';this.head=null;this.body=[];
return{type:'request',method,target,version,headers,body,keepAlive,hasBody:total>0};
}
}
function indexOfHeadEnd(buffer){for(let i=0;i+3<buffer.length;i++)if(buffer[i]===0x0d&&buffer[i+1]===0x0a&&buffer[i+2]===0x0d&&buffer[i+3]===0x0a)return i;return-1;}
function indexOfCrlf(buffer){for(let i=0;i+1<buffer.length;i++)if(buffer[i]===0x0d&&buffer[i+1]===0x0a)return i;return-1;}
function parseHead(bytes){
const lines=latin1(bytes).split('\r\n'),match=/^(\S+) (\S+) HTTP\/1\.([01])$/.exec(lines[0]);
if(!match)throw new NotServed(`not an HTTP/1.x request line (${describeBytes(bytes)})`);
const headers=[];
for(const line of lines.slice(1)){
if(/^[ \t]/.test(line))throw new NotServed(`obsolete header line folding is not served (${JSON.stringify(line.slice(0,40))})`);
const colon=line.indexOf(':');if(colon<=0||!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(line.slice(0,colon)))throw new NotServed(`malformed request header ${JSON.stringify(line.slice(0,60))}`);
headers.push([line.slice(0,colon),line.slice(colon+1).replace(/^[ \t]+|[ \t]+$/g,'')]);
}
const all=name=>headers.filter(([n])=>n.toLowerCase()===name).map(([,v])=>v);
const connection=all('connection').join(',').toLowerCase().split(',').map(t=>t.trim());
const version=match[3]==='1'?'1.1':'1.0',keepAlive=version==='1.1'?!connection.includes('close'):connection.includes('keep-alive');
let transferEncoding=false,contentLength=0;
const te=all('transfer-encoding');
if(te.length){const codings=te.join(',').toLowerCase().split(',').map(t=>t.trim()).filter(Boolean);if(codings[codings.length-1]!=='chunked'||codings.length!==1)throw new NotServed(`request Transfer-Encoding ${JSON.stringify(te.join(','))} is not served (only a single chunked coding)`);transferEncoding=true;}
const lengths=[...new Set(all('content-length').flatMap(v=>v.split(',').map(t=>t.trim())))];
if(lengths.length>1||(lengths.length===1&&!/^\d{1,12}$/.test(lengths[0])))throw new NotServed(`invalid Content-Length ${JSON.stringify(lengths.join(','))}`);
if(lengths.length===1&&!transferEncoding){contentLength=Number(lengths[0]);if(contentLength>MAX_BODY)throw new NotServed(`request body of ${contentLength} bytes is over the ${MAX_BODY} byte limit`);}
const expectContinue=all('expect').some(v=>v.toLowerCase()==='100-continue')&&version==='1.1';
return{method:match[1],target:match[2],version,headers,keepAlive,transferEncoding,contentLength,expectContinue};
}
const REASONS={200:'OK',201:'Created',202:'Accepted',203:'Non-Authoritative Information',204:'No Content',205:'Reset Content',206:'Partial Content',300:'Multiple Choices',301:'Moved Permanently',302:'Found',303:'See Other',304:'Not Modified',
307:'Temporary Redirect',308:'Permanent Redirect',400:'Bad Request',401:'Unauthorized',402:'Payment Required',403:'Forbidden',404:'Not Found',405:'Method Not Allowed',406:'Not Acceptable',408:'Request Timeout',409:'Conflict',410:'Gone',
411:'Length Required',412:'Precondition Failed',413:'Payload Too Large',414:'URI Too Long',415:'Unsupported Media Type',416:'Range Not Satisfiable',418:"I'm a teapot",422:'Unprocessable Content',429:'Too Many Requests',500:'Internal Server Error',501:'Not Implemented',
502:'Bad Gateway',503:'Service Unavailable',504:'Gateway Timeout'};
const HOP_BY_HOP=new Set(['connection','keep-alive','proxy-authenticate','proxy-authorization','proxy-connection','te','trailer','transfer-encoding','upgrade']);
function serializeResponseHead(request,head,{closing}){
const status=head.status,noBody=request.method==='HEAD'||status===204||status===304||(status>=100&&status<200);
const lines=[`HTTP/1.1 ${status} ${head.reason||REASONS[status]||''}`.trimEnd()];let length=null;
for(const[name,value]of head.headers){
const lower=name.toLowerCase();
if(HOP_BY_HOP.has(lower))continue;
if(lower==='content-length'){if(/^\d+$/.test(String(value).trim()))length=Number(value);else continue;}
lines.push(`${name}: ${String(value).replace(/[\r\n]+/g,' ')}`);
}
const framing=noBody?'none':length!==null?'length':'chunked';
if(framing==='chunked')lines.push('Transfer-Encoding: chunked');
if(closing)lines.push('Connection: close');else if(request.version==='1.0')lines.push('Connection: keep-alive');
return{bytes:encoder.encode(lines.join('\r\n')+'\r\n\r\n'),framing,length,noBody};
}
const chunkFrame=piece=>{const head=encoder.encode(piece.length.toString(16)+'\r\n'),out=new Uint8Array(head.length+piece.length+2);out.set(head,0);out.set(piece,head.length);out[out.length-2]=0x0d;out[out.length-1]=0x0a;return out;};
const LAST_CHUNK=encoder.encode('0\r\n\r\n');
const CONTINUE=encoder.encode('HTTP/1.1 100 Continue\r\n\r\n');
function authorityOf(text){
const match=/^(?:\[([0-9a-fA-F:.%]+)\]|([^:\/\s]+))(?::(\d{1,5}))?$/.exec(String(text).trim());if(!match)return null;
return{host:(match[1]??match[2]).toLowerCase(),port:match[3]?Number(match[3]):null};
}
function targetUrl(request,peer,{https,sni}){
const absolute=/^(https?):\/\//i.exec(request.target);
if(absolute)return new URL(request.target);
if(request.method==='CONNECT')throw new NotServed(`CONNECT ${request.target}: tunnels (a Socket used as an HTTP proxy connection) are not served; the browser has no TCP to tunnel`);
if(!request.target.startsWith('/'))throw new NotServed(`request target ${JSON.stringify(request.target.slice(0,60))} is not an origin-form path (asterisk-form and authority-form are not served)`);
const scheme=https||peer.port===443||peer.port===8443?'https':'http',hostHeader=request.headers.find(([n])=>n.toLowerCase()==='host');
const authority=(hostHeader&&authorityOf(hostHeader[1]))??(sni?{host:sni.toLowerCase(),port:null}:{host:peer.host,port:null});
const port=authority.port??peer.port,defaultPort=scheme==='https'?443:80;
const host=authority.host.includes(':')?`[${authority.host}]`:authority.host;
return new URL(`${scheme}://${host}${port===defaultPort?'':':'+port}${request.target}`);
}
let socketCounter=0;
function switchingProtocols(upgrade,protocol){
const lines=['HTTP/1.1 101 Switching Protocols','Upgrade: websocket','Connection: Upgrade',`Sec-WebSocket-Accept: ${acceptKey(upgrade.key)}`];
if(protocol)lines.push(`Sec-WebSocket-Protocol: ${protocol}`);
return encoder.encode(lines.join('\r\n')+'\r\n\r\n');
}
class VirtualHttpSocket{
constructor({net,peer,local}){
this.net=net;this.peer=peer;this.local=local;this.id=++socketCounter;this.parser=new RequestParser();
this.https=false;this.sni=null;this.alpn='http/1.1';
this.requests=[];this.exchange=null;this.out=[];this.outBytes=0;
this.eof=false;this.error=null;this.errorDelivered=false;this.closed=false;this.readShut=false;this.writeShut=false;this.served=0;this.closing=false;this.prefix=new Uint8Array(0);this.raw=null;this.ws=null;
this.appended=0;this.taken=0;this.traces=[];
}
get label(){return`${this.peer.host}:${this.peer.port}`;}
markTls(host){this.https=true;if(host)this.sni=host;}
write(bytes){
if(this.closed)throw new SocketFailure('Ljava/net/SocketException;','Socket closed');
if(this.writeShut)throw new SocketFailure('Ljava/net/SocketException;','Socket output is shutdown');
if(this.ws)return this.writeFrames(bytes);
if(this.raw){this.raw.send(bytes);return this.pumpRaw();}
if(this.eof&&!this.exchange)throw new SocketFailure('Ljava/net/SocketException;','sendto failed: EPIPE (Broken pipe)');
if(this.prefix!==null&&this.prefix.length<TUNNEL_PREFIX)this.prefix=concat(this.prefix,bytes);
let events;
try{events=this.parser.push(bytes);}
catch(failure){
if(!(failure instanceof NotServed)||this.served||this.exchange||this.requests.length||this.prefix===null||typeof this.net.openTunnel!=='function')throw failure;
const session=this.net.openTunnel({host:this.peer.host,port:this.peer.port,tls:this.https,alpn:this.alpnOffered??[]});if(!session)throw failure;
this.raw=session;session.send(this.prefix);this.prefix=null;return this.pumpRaw();
}
for(const event of events){
if(event.type==='continue')this.append(CONTINUE);
else{this.requests.push(event);this.prefix=null;}
}
this.pump(true);
}
shutdown(how,SHUT_RD,SHUT_WR){
if(how===SHUT_RD||how===2){this.readShut=true;this.out=[];this.outBytes=0;}
if(how===SHUT_WR||how===2){this.writeShut=true;if(!this.exchange&&!this.requests.length)this.eof=true;}
}
dispose(){
if(this.closed)return;this.closed=true;this.ws?.session.dispose();this.raw?.dispose();
for(const trace of this.traces)this.net.trace?.finish(trace);this.traces=[];
if(this.exchange){this.net.discard(this.exchange.op);this.exchange=null;}
this.requests=[];this.out=[];this.outBytes=0;
}
append(bytes){if(bytes.length&&!this.readShut){this.out.push(bytes);this.outBytes+=bytes.length;this.appended+=bytes.length;}}
answerSize(){const ex=this.exchange;return Math.max(ex?.declared??0,ex?.op?.received??0,this.reading?.bytes??0,this.outBytes);}
get reading(){return this.traces[0]??null;}
get available(){return this.outBytes;}
readable(){this.pump();return this.outBytes>0||this.eof||this.closed||this.readShut||(this.error!==null&&!this.errorDelivered);}
take(length){
const out=new Uint8Array(Math.min(length,this.outBytes));let copied=0;
while(copied<out.length){
const piece=this.out[0],n=Math.min(piece.length,out.length-copied);
out.set(n===piece.length?piece:piece.subarray(0,n),copied);copied+=n;this.outBytes-=n;
if(n===piece.length)this.out.shift();else this.out[0]=piece.subarray(n);
}
this.taken+=copied;this.noteTaken();
this.pump();
return out;
}
noteTaken(){
const at=performance.now();
for(const trace of this.traces)if(!trace.headTaken&&trace.headEnd!==undefined&&this.taken>=trace.headEnd)trace.headTaken=at;
while(this.traces.length&&this.traces[0].bodyEnd!==undefined&&this.taken>=this.traces[0].bodyEnd){const trace=this.traces.shift();trace.bodyTaken=at;this.net.trace?.finish(trace);}
}
takeError(){
if(this.error===null)return null;
if(this.errorDelivered)return{type:'Ljava/net/SocketException;',message:'Connection reset'};
this.errorDelivered=true;return this.error;
}
pump(throwing=false){
if(this.closed)return;
if(this.ws)return this.pumpWebSocket();
if(this.raw)return this.pumpRaw();
for(let guard=0;guard<64;guard++){
if(!this.exchange){
if(this.error!==null||this.eof)return;
if(!this.requests.length){if(this.writeShut)this.eof=true;return;}
try{this.begin(this.requests.shift());}
catch(failure){
if(throwing)throw failure;
this.error=failure instanceof SocketFailure?{type:failure.javaType,message:failure.message}:{notServed:failure};this.eof=true;this.requests=[];return;
}
}
if(this.ws)return this.pumpWebSocket();
const ex=this.exchange,op=ex.op,net=this.net;
net.refresh(op);
if(!ex.headSent&&op.head){
const closing=!ex.request.keepAlive;ex.closing=closing;
const serialized=serializeResponseHead(ex.request,op.head,{closing});ex.framing=serialized.framing;ex.declared=serialized.length;ex.noBody=serialized.noBody;ex.headSent=true;
this.append(serialized.bytes);if(op.trace)op.trace.headEnd=this.appended;
}
if(ex.headSent){
while(this.outBytes<HIGH_WATER){
const pieces=net.drain(op,CHUNK);if(!pieces.length)break;
for(const piece of pieces){ex.delivered+=piece.length;if(!ex.noBody)this.append(ex.framing==='chunked'?chunkFrame(piece):piece);}
}
if(op.trace&&op.trace.bodyEnd===undefined&&(ex.noBody||(ex.framing==='length'&&ex.delivered===ex.declared))){op.trace.bodyEnd=this.appended;this.noteTaken();}
}
net.observe(op);
if(op.error!==null){
const failure=op.error;this.closeTrace(op);net.discard(op);this.exchange=null;this.error=failure;this.eof=true;
if(ex.headSent&&ex.framing==='chunked'){}
return;
}
if(op.ended&&op.queue.length===0&&ex.headSent){
if(ex.framing==='chunked')this.append(LAST_CHUNK);
else if(ex.framing==='length'&&ex.delivered!==ex.declared){this.error={type:'Ljava/net/SocketException;',message:'Connection reset'};this.eof=true;this.closeTrace(op);net.discard(op);this.exchange=null;return;}
this.closeTrace(op);net.discard(op);this.exchange=null;this.served++;
if(ex.closing){this.eof=true;this.requests=[];return;}
continue;
}
if(op.ended&&!ex.headSent){this.error={type:'Ljava/io/IOException;',message:'unexpected end of stream'};this.eof=true;this.closeTrace(op);net.discard(op);this.exchange=null;return;}
return;
}
}
closeTrace(op){const trace=op.trace;if(!trace)return;trace.bodyEnd??=this.appended;this.noteTaken();}
pumpRaw(){
const session=this.raw;
while(session.queue.length){const bytes=session.queue.shift();session.queued-=bytes.length;this.append(bytes);}
if(session.error&&!session.connected){this.error={type:session.error.type,message:session.error.message};this.eof=true;return;}
if(session.closed&&!session.queue.length)this.eof=true;
}
pumpWebSocket(){
const ws=this.ws,session=ws.session;
if(!ws.switched){
if(session.error){this.error={type:session.error.type,message:session.error.message};this.eof=true;return;}
if(!session.open)return;
ws.switched=true;this.append(switchingProtocols(ws.upgrade,session.protocol));
}
while(session.queue.length){const frame=session.queue.shift();session.queued-=frame.length;this.append(frame);}
if(session.closed&&!session.queue.length)this.eof=true;
}
writeFrames(bytes){
const ws=this.ws,session=ws.session;
if(!ws.switched)throw new SocketFailure('Ljava/net/SocketException;','WebSocket frames written before the server switched protocols');
let messages;
try{messages=ws.decoder.push(bytes);}
catch(error){session.close(1002,'protocol error');throw new NotServed(`a WebSocket conversation the lab cannot serve: ${error.message}`);}
for(const{opcode,payload}of messages){
if(opcode===OPCODE.TEXT||opcode===OPCODE.BINARY)session.send(opcode,payload);
else if(opcode===OPCODE.PING)this.append(encodeFrame(OPCODE.PONG,payload));
else if(opcode===OPCODE.CLOSE){const code=payload.length>=2?(payload[0]<<8)|payload[1]:1005,reason=new TextDecoder().decode(payload.subarray(2));session.close(code,reason);if(!session.open||session.closed){this.append(encodeFrame(OPCODE.CLOSE,closePayload(code===1005?0:code)));this.eof=true;}}
}
this.pumpWebSocket();
}
begin(request){
const net=this.net;
const url=targetUrl(request,this.peer,{https:this.https,sni:this.sni});
const upgrade=websocketRequest(request);
const port=Number(url.port||(url.protocol==='https:'?443:80)),host=url.hostname;
const headers=request.headers.filter(([name])=>name.toLowerCase()!=='host');
const block=net.matchBlock?.({method:request.method,url:url.href})??null;
if(block){
net.blockCall(block,{api:'Socket',method:request.method,url:url.href,host,port,headers,bytes:request.body.length},{type:'Ljava/net/SocketException;',message:'sendto failed: ENETUNREACH (Network is unreachable)'});
throw new SocketFailure('Ljava/net/SocketException;','sendto failed: ENETUNREACH (Network is unreachable)');
}
const mock=net.matchMock?.({method:request.method,url:url.href,body:request.body})??null;
if(!mock&&!net.harReplayHandles?.(host,port)&&!(net.permits?net.permits(url.href,host,port):net.online&&net.allowed(host,port))){
net.stats.denied++;if(!net.online)net.stats.offlineRejections++;
net.logRefusal({api:'Socket',method:request.method,url:url.href,host,port,headers,bytes:request.body.length});
throw new SocketFailure('Ljava/net/SocketException;','sendto failed: ENETUNREACH (Network is unreachable)');
}
if(upgrade){
if(typeof net.openWebSocket!=='function')throw new NotServed(`a WebSocket upgrade to ${url.href} (this network has no WebSocket)`);
const session=net.openWebSocket({url:url.href,headers:request.headers,protocols:upgrade.protocols});
this.ws={session,upgrade,decoder:new FrameDecoder(),switched:false,closeQueued:false};
if(this.requests.length)throw new NotServed('bytes after a WebSocket upgrade request, before the server answered it');
return;
}
net.noteHost(host);
const op=net.start({method:request.method,url:url.href,headers,body:request.body.length||!['GET','HEAD'].includes(request.method)?request.body:null,redirect:1,connectTimeout:0,readTimeout:0,api:'Socket',mock,block:null});
if(op.trace){op.trace.socket=true;this.traces.push(op.trace);}
this.exchange={op,request,headSent:false,framing:'none',declared:null,delivered:0,noBody:false,closing:false};
}
}

}, new URL("../virtual-http-socket.js?v=c69b9d5d6e0e", __base).href],
"json-tools.js": [(__e, __r, __m) => {
__def(__e, { utf8Length: () => utf8Length, createJsonScanner: () => createJsonScanner, checkJson: () => checkJson, createJsonFormatter: () => createJsonFormatter, formatJson: () => formatJson, runSteps: () => runSteps, tokenizeJsonLine: () => tokenizeJsonLine, matchBracketJson: () => matchBracketJson, positionOf: () => positionOf });

const WS=c=>c===32||c===10||c===13||c===9;
const DIGIT=c=>c>=48&&c<=57;
const HEX=c=>DIGIT(c)||(c>=65&&c<=70)||(c>=97&&c<=102);
const ESCAPES=new Set([34,92,47,98,102,110,114,116]);
const LITERALS={t:'true',f:'false',n:'null'};
const shown=c=>c===10?'a line break':c===13?'a carriage return':c===9?'a tab':c<32?`control character U+${c.toString(16).padStart(4,'0').toUpperCase()}`:`'${String.fromCharCode(c)}'`;
function utf8Length(text,from=0,to=text.length){
let bytes=0;
for(let i=from;i<to;i++){
const c=text.charCodeAt(i);
if(c<0x80)bytes+=1;
else if(c<0x800)bytes+=2;
else if(c>=0xd800&&c<=0xdbff&&i+1<text.length&&(text.charCodeAt(i+1)&0xfc00)===0xdc00){bytes+=4;i++;}
else bytes+=3;
}
return bytes;
}
function createJsonScanner(text,{json=true}={}){
const source=String(text??''),length=source.length;
let i=0,line=1,lineStart=0,bytes=0;
let state='value',mode=null,sub=0,word='',error=null,lastComma=null,commaLine=1,commaLineStart=0;
const stack=[];
const at=offset=>({offset,line,col:offset-lineStart+1});
const fail=(offset,message)=>{error={...at(offset),message};return false;};
const afterValue=()=>{state=stack.length?'after':'done';};
function charStep(c,k){
if(mode==='string'){
if(sub===1){if(ESCAPES.has(c))sub=0;else if(c===117){sub=2;word='';}else return fail(k,`Invalid escape '\\${String.fromCharCode(c)}' in a string (use \\" \\\\ \\/ \\b \\f \\n \\r \\t or \\uXXXX)`);return true;}
if(sub>=2){if(!HEX(c))return fail(k,`Invalid \\u escape: expected 4 hex digits, found ${shown(c)}`);if(++sub===6)sub=0;return true;}
if(c===34){mode=null;if(word==='key')state='colon';else afterValue();return true;}
if(c===92){sub=1;return true;}
if(c<32)return fail(k,c===10?'Unterminated string: a line break inside a string (write it as \\n)':`Invalid ${shown(c)} inside a string (escape it)`);
return true;
}
if(mode==='number'){
if(sub===1){if(c===48)sub=2;else if(DIGIT(c))sub=3;else return fail(k,`Invalid number: expected a digit after '-', found ${shown(c)}`);return true;}
if((sub===2||sub===3)&&c===46){sub=4;return true;}
if((sub===2||sub===3||sub===5)&&(c===101||c===69)){sub=6;return true;}
if(sub===2&&DIGIT(c))return fail(k,'Invalid number: a leading zero must not be followed by digits');
if(sub===3&&DIGIT(c))return true;
if(sub===4){if(DIGIT(c)){sub=5;return true;}return fail(k,`Invalid number: expected a digit after '.', found ${shown(c)}`);}
if(sub===5&&DIGIT(c))return true;
if(sub===6){if(c===43||c===45){sub=7;return true;}if(DIGIT(c)){sub=8;return true;}return fail(k,`Invalid number: expected the exponent's digits, found ${shown(c)}`);}
if(sub===7){if(DIGIT(c)){sub=8;return true;}return fail(k,`Invalid number: expected the exponent's digits, found ${shown(c)}`);}
if(sub===8&&DIGIT(c))return true;
mode=null;afterValue();
return structural(c,k);
}
if(mode==='literal'){
if(c!==word.charCodeAt(sub))return fail(k-sub,`Unexpected text: expected '${word}'`);
if(++sub===word.length){mode=null;afterValue();}
return true;
}
return structural(c,k);
}
function structural(c,k){
if(WS(c))return true;
if(state==='done')return fail(k,`Unexpected ${shown(c)} after the end of the JSON value`);
if(state==='colon'){if(c===58){state='value';return true;}return fail(k,`Expected ':' after the key, found ${shown(c)}`);}
if(state==='after'){
const top=stack[stack.length-1];
if(c===44){state=top.ch==='{'?'key':'value';lastComma=k;commaLine=line;commaLineStart=lineStart;return true;}
if((c===125&&top.ch==='{')||(c===93&&top.ch==='[')){stack.pop();afterValue();return true;}
if(c===125||c===93)return fail(k,`'${String.fromCharCode(c)}' does not close the '${top.ch}' opened at ${top.line}:${top.col}`);
return fail(k,`Expected ',' or '${top.ch==='{'?'}':']'}', found ${shown(c)}`);
}
if(state==='key-or-end'||state==='key'){
if(c===34){mode='string';sub=0;word='key';return true;}
if(c===125&&state==='key-or-end'){stack.pop();afterValue();return true;}
if(c===125){error={offset:lastComma,line:commaLine,col:lastComma-commaLineStart+1,message:"Trailing comma: a ',' before '}' (remove it)"};return false;}
return fail(k,`Expected a key in double quotes, found ${shown(c)}`);
}
if(c===93&&state==='value-or-end'){stack.pop();afterValue();return true;}
if(c===93&&stack.length&&stack[stack.length-1].ch==='['&&lastComma!==null){error={offset:lastComma,line:commaLine,col:lastComma-commaLineStart+1,message:"Trailing comma: a ',' before ']' (remove it)"};return false;}
if(c===123||c===91){stack.push({ch:c===123?'{':'[',...at(k)});state=c===123?'key-or-end':'value-or-end';lastComma=null;return true;}
if(c===34){mode='string';sub=0;word='value';return true;}
if(c===45){mode='number';sub=1;return true;}
if(c===48){mode='number';sub=2;return true;}
if(DIGIT(c)){mode='number';sub=3;return true;}
const literal=LITERALS[String.fromCharCode(c)];
if(literal){mode='literal';word=literal;sub=1;return true;}
if(c===39)return fail(k,"Strings need double quotes (\"), not single quotes (')");
return fail(k,`Expected a value, found ${shown(c)}`);
}
function finish(){
if(!json)return;
if(mode==='string'){fail(length,word==='key'?'Unterminated key: the closing " is missing':'Unterminated string: the closing " is missing');return;}
if(mode==='number'){if(sub===1||sub===4||sub===6||sub===7){fail(length,'Invalid number: it ends too early');return;}mode=null;afterValue();}
if(mode==='literal'){fail(length-sub,`Unexpected end: expected '${word}'`);return;}
if(stack.length){const top=stack[stack.length-1];fail(length,`Unexpected end: the '${top.ch}' opened at ${top.line}:${top.col} is not closed`);return;}
if(state!=='done')fail(length,'The document is empty: expected a JSON value');
}
const scanner={
result:null,
get progress(){return length?i/length:1;},
step(budget=262144){
if(scanner.result)return{done:true,error:scanner.result.error};
const end=Math.min(length,i+Math.max(1,budget));
for(;i<end;i++){
let c=source.charCodeAt(i);
if(mode==='string'&&sub===0&&!error){
while(c!==34&&c!==92&&c>=32&&c<0xd800){bytes+=c<0x80?1:c<0x800?2:3;if(++i>=end)break;c=source.charCodeAt(i);}
if(i>=end)break;
}
if(c<0x80)bytes+=1;else if(c<0x800)bytes+=2;
else if(c>=0xd800&&c<=0xdbff&&i+1<length&&(source.charCodeAt(i+1)&0xfc00)===0xdc00)bytes+=4;
else if(c>=0xdc00&&c<=0xdfff&&i>0&&(source.charCodeAt(i-1)&0xfc00)===0xd800)bytes+=0;
else bytes+=3;
if(json&&!error&&!charStep(c,i)){}
if(c===10){line++;lineStart=i+1;}
}
if(i>=length){
if(!error)finish();
scanner.result={valid:json?!error:null,error,bytes,lines:line,chars:length};
return{done:true,error};
}
return{done:false,error};
},
};
return scanner;
}
function checkJson(text,options){const scanner=createJsonScanner(text,options);while(!scanner.step(1<<20).done){}return scanner.result;}
function createJsonFormatter(text,{indent=2}={}){
const source=String(text??''),length=source.length,out=[],unit=' '.repeat(Math.max(0,indent));
let i=0,depth=0,inString=false,escape=false,pending=null,piece=[];
const newline=()=>'\n'+unit.repeat(depth);
const formatter={
result:null,
get progress(){return length?i/length:1;},
step(budget=262144){
if(formatter.result!==null)return{done:true};
const end=Math.min(length,i+Math.max(1,budget));
let runStart=inString?i:-1;
for(;i<end;i++){
let c=source.charCodeAt(i);
if(inString&&!escape){while(c!==34&&c!==92){if(++i>=end)break;c=source.charCodeAt(i);}if(i>=end)break;}
if(inString){
if(escape)escape=false;else if(c===92)escape=true;else if(c===34){inString=false;piece.push(source.slice(runStart,i+1));runStart=-1;}
continue;
}
if(WS(c))continue;
if(pending!==null){
if((pending===123&&c===125)||(pending===91&&c===93)){piece.push(String.fromCharCode(pending,c));pending=null;continue;}
depth++;piece.push(String.fromCharCode(pending)+(indent?newline():''));pending=null;
}
if(c===34){inString=true;runStart=i;continue;}
if(c===123||c===91){pending=c;continue;}
if(c===125||c===93){depth--;piece.push((indent?newline():'')+String.fromCharCode(c));continue;}
if(c===44){piece.push(indent?','+newline():',');continue;}
if(c===58){piece.push(indent?': ':':');continue;}
piece.push(source[i]);
}
if(inString&&runStart>=0)piece.push(source.slice(runStart,i));
if(piece.length){out.push(piece.join(''));piece=[];}
if(i>=length){if(pending!==null)out.push(String.fromCharCode(pending));if(indent)out.push('\n');formatter.result=out.join('');return{done:true};}
return{done:false};
},
};
return formatter;
}
function formatJson(text,options){const formatter=createJsonFormatter(text,options);while(!formatter.step(1<<20).done){}return formatter.result;}
const nextTask=()=>new Promise(resolve=>setTimeout(resolve,0));
async function runSteps(stepper,{chunk=131072,yieldTask=nextTask,isCancelled=()=>false,onSlice=null}={}){
for(;;){
if(isCancelled())return null;
const before=stepper.progress,state=stepper.step(chunk);
onSlice?.({before,after:stepper.progress,chunk});
if(state.done)return stepper.result;
await yieldTask();
}
}
function tokenizeJsonLine(line){
const tokens=[],length=line.length;
let i=0;
while(i<length){
const c=line.charCodeAt(i);
if(WS(c)){i++;continue;}
const start=i;
if(c===34){
i++;while(i<length){const d=line.charCodeAt(i);if(d===92)i+=2;else if(d===34){i++;break;}else i++;}
i=Math.min(i,length);
let j=i;while(j<length&&WS(line.charCodeAt(j)))j++;
tokens.push([start,i,line.charCodeAt(j)===58?'key':'string']);continue;
}
if(c===45||DIGIT(c)){i++;while(i<length&&/[0-9.eE+-]/.test(line[i]))i++;tokens.push([start,i,'number']);continue;}
if(c===123||c===125||c===91||c===93||c===44||c===58){tokens.push([start,i+1,'punct']);i++;continue;}
if(/[a-z]/i.test(line[i])){while(i<length&&/[A-Za-z0-9_$]/.test(line[i]))i++;const word=line.slice(start,i);tokens.push([start,i,word==='true'||word==='false'||word==='null'?'literal':'bad']);continue;}
tokens.push([start,i+1,'bad']);i++;
}
return tokens;
}
function matchBracketJson(text,offset){
const c=text[offset],open='{[(',close='}])';
if(!c||(!open.includes(c)&&!close.includes(c)))return-1;
const pairs=bracketPairs(text);
return pairs.get(offset)??-1;
}
let pairCache={text:null,pairs:null};
function bracketPairs(text){
if(pairCache.text===text)return pairCache.pairs;
const pairs=new Map(),stack=[];
let inString=false;
for(let i=0;i<text.length;i++){
const c=text.charCodeAt(i);
if(inString){if(c===92)i++;else if(c===34||c===10)inString=false;continue;}
if(c===34){inString=true;continue;}
if(c===123||c===91||c===40)stack.push(i);
else if(c===125||c===93||c===41){const from=stack.pop();if(from!==undefined&&'{[('.indexOf(text[from])==='}])'.indexOf(text[i])){pairs.set(from,i);pairs.set(i,from);}}
}
pairCache={text,pairs};
return pairs;
}
function positionOf(text,offset){
let line=1,start=0;
for(let i=text.indexOf('\n');i>=0&&i<offset;i=text.indexOf('\n',i+1)){line++;start=i+1;}
return{line,col:offset-start+1};
}

}, new URL("../json-tools.js?v=c69b9d5d6e0e", __base).href],
"interpreter.js": [(__e, __r, __m) => {
__def(__e, { bindSupport: () => bindSupport, PendingCall: () => PendingCall, Invoke: () => Invoke, BodyInvoke: () => BodyInvoke, Frame: () => Frame, T2_THRESHOLD: () => T2_THRESHOLD, JIT_THRESHOLD: () => JIT_THRESHOLD, JIT_LOOPS: () => JIT_LOOPS, foldDirectCalls: () => foldDirectCalls, missingResultCall: () => missingResultCall, debugCatchTarget: () => debugCatchTarget, currentThread: () => currentThread, runNested: () => runNested, runSlice: () => runSlice });
const { APKError } = __r("apk-error.js");
const { BUCKET } = __r("time-breakdown.js");
const { Blocked, QUANTUM } = __r("scheduler.js");
const { compileMethod, EXIT, YIELD, CALL, RET, MAX_COMPILED_UNITS, DIRECT_DEPTH } = __r("baseline-compiler.js");
let fail,isNull,int,wide,narrow,narrowVariant,equal,signed8,signed16,floatNumber,floatBits,doubleNumber,doubleBits,javaInt,javaLong,defaultValue,wordCount,methodKey,WIDE_HIGH,longArithmetic,arithmetic,JavaException;
function bindSupport(support){
({fail,isNull,int,wide,narrow,narrowVariant,equal,signed8,signed16,floatNumber,floatBits,doubleNumber,doubleBits,javaInt,javaLong,defaultValue,wordCount,methodKey,WIDE_HIGH,longArithmetic,arithmetic,JavaException}=support);
}
const H={
getWide(regs,n){if(regs[n+1]!==WIDE_HIGH)fail(`Invalid wide high register v${n+1}`);return wide(regs[n]);},
putWide(regs,n,value){regs[n]=BigInt.asIntN(64,value);regs[n+1]=WIDE_HIGH;},
};
class PendingCall{constructor(method,code,args,definition=null){this.method=method;this.code=code;this.args=args;this.definition=definition;}}
class Invoke{constructor(method,args,mode='virtual',then=null,onError=null){this.method=method;this.args=args;this.mode=mode;this.then=then;this.onError=onError;}}
Invoke.prototype.body=null;
class BodyInvoke extends Invoke{constructor(body,then,onError){super(body.method,body.args,'direct',then,onError);this.body=body;}}
class ContFrame{constructor(invoke){this.cont=invoke;this.method=null;this.code=null;}}
const OUT_FRAME=1,OUT_BLOCKED=2,DRIVE={kind:'drive'},NO_GETTER=Symbol('no getter'),HANDOFF=Symbol('bridge outcome handed to the run loop');
class Frame{
constructor(method,code,regs,prog){
this.method=method;this.code=code;this.prog=prog;this.regs=regs;this.pc=0;this.callPc=0;this.cur=-1;this.rv=undefined;this.result=undefined;this.pendingException=null;
this.handoff=null;this.handoffArgs=null;
this.busy=false;
}
}
const DEOPT={deopt:true},NO_REGS=Object.freeze([]),REENTRANT=2;
const T2_THRESHOLD=Number(globalThis.process?.env?.APKWEB_T2_THRESHOLD||5000);
const LITTLE_ENDIAN=new Uint8Array(new Uint16Array([1]).buffer)[0]===1;
function prepare(rt,method,code){
const known=code.progs?.get(rt);if(known!==undefined)return known;
const tb=rt.tb,previous=tb.enter(BUCKET.DECODE);
try{return prepareCore(rt,method,code);}finally{tb.leave(previous);}
}
function prepareCore(rt,method,code){
let progs=code.progs;if(progs===undefined)progs=code.progs=new WeakMap();
const existing=progs.get(rt);if(existing!==undefined)return existing;
const dex=method.dex??rt.dex;
if(!dex.reader)fail(`Method has no originating DEX reader: ${methodKey(method)}`);
const reader=dex.reader,byteStart=reader.bytes.byteOffset+code.offset;
reader.check(code.offset,code.units*2);
const units=(byteStart&1)===0&&LITTLE_ENDIAN?new Uint16Array(reader.bytes.buffer,byteStart,code.units):Uint16Array.from({length:code.units},(_,i)=>reader.view.getUint16(code.offset+i*2,true));
const origin=rt.methodOrigin(method);
const prog={dex,units,refs:new Array(code.units),tries:null,stats:rt.executionByOrigin[origin],key:method.key,filename:dex.filename??'DEX',calls:0,loops:0,fn:null,d:null,ghost:null,deopts:0,noDirect:false,dc:0,dn:0,info:undefined,method,code,getter:detectGetter(code,units),shape:detectShape(code,units),debug:false};
progs.set(rt,prog);(rt.allProgs??=[]).push(prog);
if(rt.debugger!==null)rt.debugger.prepared(prog);
return prog;
}
const IDENTITY=1,NULL_GUARD=2,STATIC_GET=3;
function detectShape(code,units){
if(code.tries)return null;
const w0=units[0],op0=w0&255,a0=w0>>8,first=code.registers-code.incoming;
if(code.units===1&&code.incoming===1&&(op0===0x0f||op0===0x11)&&a0===first)return{kind:IDENTITY,op:op0,count:1};
if((op0===0x38||op0===0x39)&&code.incoming>=1&&a0===first&&code.units>=3){
const target=((units[1]<<16)>>16);
if(op0===0x38&&(units[2]&255)===0x0e)return{kind:NULL_GUARD,op:op0,count:2};
if(op0===0x39&&target>0&&target<code.units&&(units[target]&255)===0x0e)return{kind:NULL_GUARD,op:op0,count:2};
return null;
}
if(code.units===3&&code.incoming===0&&op0>=0x60&&op0<=0x66){
const w2=units[2],op2=w2&255,expected=op0===0x61?0x10:op0===0x62?0x11:0x0f;
if(op2===expected&&(w2>>8)===a0)return{kind:STATIC_GET,op:op0,count:2};
}
return null;
}
function staticGetValue(rt,prog){
const site=prog.refs[0];if(site===undefined||!site.ready)return NO_GETTER;
const v=rt.staticFields.get(site.key);if(v===undefined)return NO_GETTER;
const variant=prog.shape.op-0x60;
return variant===3?v&1:variant===4?(v<<24)>>24:variant===5?v&65535:variant===6?(v<<16)>>16:v;
}
function detectGetter(code,units){
if(code.units!==3||code.incoming!==1||code.tries)return null;
const w0=units[0],op0=w0&255,destination=(w0>>8)&15,objectRegister=w0>>12,w2=units[2],op2=w2&255;
if(op0<0x52||op0>0x58||op0===0x53||(op2!==0x0f&&op2!==0x11)||(op0===0x54)!==(op2===0x11))return null;
if(objectRegister!==code.registers-1||destination!==(w2>>8))return null;
return op0;
}
const JIT_THRESHOLD=Number((typeof process!=='undefined'&&process.env?.APKWEB_JIT_THRESHOLD)||5000);
const JIT_LOOPS=Number((typeof process!=='undefined'&&process.env?.APKWEB_JIT_LOOPS)||50000);
function tick(rt,prog){const calls=++prog.calls;if(calls===rt.t2Threshold)compileDirect(rt,prog);if(calls===rt.jitThreshold)compileHot(rt,prog);}
function makeFrame(rt,method,code,args,known=null){
const prog=known??prepare(rt,method,code);
tick(rt,prog);
const regs=new Array(code.registers),base=code.registers-code.incoming;
for(let i=0;i<args.length;i++)regs[base+i]=args[i];
return new Frame(method,code,regs,prog);
}
function makeInvokeSite(dex,u,pc,op,a,hi){
if(!(u[pc+1]<dex.methods.length))fail('Invalid method index');const target=dex.method(u[pc+1]);
const range=op>=0x74,mode=op===0x71||op===0x77?'static':op===0x6f||op===0x75?'super':op===0x6e||op===0x72||op===0x74||op===0x78?'virtual':'direct';
const argc=range?a:hi;
if(!range&&hi>5)fail('Invalid invoke register count');
if(argc!==wordCount(target.parameters)+(mode==='static'?0:1))fail('Invalid invoke argument shape');
return{target,mode,virtual:mode==='virtual',isStatic:mode==='static',argc,first:range?u[pc+2]:-1,definition:null,type:null,callee:null,calleeProg:null,poly:null,initialized:false,bridge:null,bridgeEpoch:-1,bridgeType:null,bridgePoly:null,reentries:0};
}
function receiverKind(rt,type,object){
if(typeof type!=='string')return'not an object';
if(type.startsWith('['))return'array';
if(type==='Ljava/lang/Class;')return'class object';
if(object?.boxed!==undefined)return'boxed primitive';
return rt.classes.has(type)?'instance of a DEX class':'host-modelled object';
}
function invalidField(rt,reference,type,object){
const field=reference?`${reference.owner}->${reference.name}:${reference.type}`:'(no field reference)';
fail(`Invalid field/receiver: the field ${field} (declared by ${reference?.owner??'?'}) was accessed on a ${receiverKind(rt,type,object)} of class ${type}, which is not a ${reference?.owner??'subclass'}; thread ${rt.thread?.name??'?'}`);
}
function fieldSiteAt(rt,prog,pc,reference,type){
const site=prog.refs[pc];
if(site!==undefined){const more=site.more;if(more!==null&&more.has(type))return site;}
if(!reference||!rt.isSubtype(type,reference.owner))invalidField(rt,reference,type,null);
if(site!==undefined){(site.more??=new Set()).add(type);if(site.slot>=0&&rt.shapeOf(type).slotOf(site.key)!==site.slot)site.slot=-1;return site;}
const field=rt.resolveField(reference);
return prog.refs[pc]={type,key:field.key,def:defaultValue(field.type),more:null,slot:rt.shapeOf(type).slotOf(field.key)};
}
function subtypeAt(rt,prog,pc,valueType,type){
let site=prog.refs[pc];if(site===undefined)site=prog.refs[pc]={type:null,epoch:-1,answer:false};
const epoch=rt.dex.dynamicFiles?.length??0;
if(site.type!==valueType||site.epoch!==epoch){site.answer=rt.isSubtype(valueType,type);site.type=valueType;site.epoch=epoch;}
return site.answer;
}
function noteCall(rt,calleeMethod,prog){
const info=calleeInfo(calleeMethod,prog),ring=rt.traceRing;
if(rt.fastCallPaths===false||info===undefined||info.exempt||rt.traceMuted||ring==null||ring.head.length<128){rt.recordMethod(calleeMethod);return;}
info.stats.methods++;const evidence=info.evidence;if(evidence!==undefined&&evidence.calls<Number.MAX_SAFE_INTEGER)evidence.calls++;
if(ring.length===384){ring.tail[ring.start]=info.entry;ring.start=ring.start===383?0:ring.start+1;rt.traceDropped=(rt.traceDropped??0)+1;}
else ring.tail[(ring.start+ring.length++)%384]=info.entry;
}
function calleeInfo(calleeMethod,prog){
let info=prog.info;
if(info===undefined){info=calleeMethod.recordInfo;if(info!==undefined&&prog.method===calleeMethod)prog.info=info;}
return info;
}
function compileHot(rt,prog,frame=null){
const code=prog.code,method=prog.method;
if(prog.fn===null&&rt.jit&&rt.instructionProbe===undefined&&!prog.debug&&code.units<=MAX_COMPILED_UNITS){
const tries=prog.tries??=decodeTries(rt,code,prog.dex);
const tb=rt.tb,previous=tb.enter(BUCKET.COMPILE);try{prog.fn=compileMethod(rt,method,code,prog,tries,jitSupport(rt));}finally{tb.leave(previous);}
if(prog.fn!==null)rt.jitCompiled++;
}
return false;
}
function compileDirect(rt,prog){
const code=prog.code,method=prog.method;
if(prog.d!==null||prog.noDirect||prog.debug||!rt.jit||!rt.tier2||rt.instructionProbe!==undefined||code.units>MAX_COMPILED_UNITS||code.registers>240)return;
const tries=prog.tries??=decodeTries(rt,code,prog.dex);
if(prog.ghost===null){prog.ghost=new Frame(method,code,NO_REGS,prog);prog.ghost.busy=true;}
const tb=rt.tb,previous=tb.enter(BUCKET.COMPILE);try{prog.d=compileMethod(rt,method,code,prog,tries,jitSupport(rt),true);}finally{tb.leave(previous);}
if(prog.d!==null)rt.t2Compiled++;else prog.noDirect=true;
}
function slowInvoke(rt,prog,g,fb,site,pc,regs){
const thread=rt.thread,frames=thread.frames,frame=new Frame(prog.method,prog.code,regs,prog);
frame.pc=pc;frame.callPc=pc;frames[fb]=frame;rt.t2Slow++;
if(g.handoff!==null){frame.handoff=g.handoff;frame.handoffArgs=g.handoffArgs;g.handoff=null;g.handoffArgs=null;}
const previous=rt.t2Site,dstart=rt.dstart,dlimit=rt.dlimit;rt.t2Site=site;
try{const value=runLoop(rt,thread,fb+1,frame);frames[fb]=g;return value;}
catch(error){if(error!==DEOPT){frames.length=fb+1;frames[fb]=g;}throw error;}
finally{rt.t2Site=previous;rt.dstart=dstart;rt.dlimit=dlimit;}
}
function noteReentry(rt){const site=rt.t2Site;if(site!==null){site.reentries++;rt.t2Site=null;}return site;}
function foldDirectCalls(rt){
const dirty=rt.t2Dirty;if(dirty.length===0)return;
for(const prog of dirty){
const calls=prog.dc,fast=calls-prog.dn;prog.dc=0;prog.dn=0;rt.callStats.cached+=calls;prog.calls+=calls;
if(fast>0){const info=prog.method.recordInfo;info.stats.methods+=fast;const evidence=info.evidence;if(evidence!==undefined)evidence.calls=Math.min(Number.MAX_SAFE_INTEGER,evidence.calls+fast);}
}
dirty.length=0;
}
function enterDirect(rt,length){rt.dstart=length;const limit=rt.peakCallDepth-rt.depth;rt.dlimit=limit<length+DIRECT_DEPTH?limit:length+DIRECT_DEPTH;}
let support=null;
function jitSupport(rt){
if(support!==null)return support;
const cmp=(kind,gt,x,y)=>{
if(kind==='long')return x<y?-1:x>y?1:0;
const a=kind==='float'?floatNumber(x):doubleNumber(x),b=kind==='float'?floatNumber(y):doubleNumber(y);
return Number.isNaN(a)||Number.isNaN(b)?gt:a<b?-1:a>b?1:0;
};
const prepareCall=(rt,f,site,callee,prog,regs,returnPc,pcOfCall)=>{
rt.callStats.cached++;
if(site.isStatic&&!site.initialized&&rt.initialized.get(callee.method.owner)?.status!=='initialized')rt.initialize(callee.method.owner);
noteCall(rt,callee.method,prog);
const frames=rt.thread.frames;
if(frames.length+rt.depth>=rt.maxCallDepth)rt.throwJava('Ljava/lang/StackOverflowError;','stack size 1MB');
f.pc=returnPc;f.callPc=pcOfCall;
if(frames.length+rt.depth+1>rt.peakCallDepth)rt.peakCallDepth=frames.length+rt.depth+1;
tick(rt,prog);
const frame=new Frame(callee.method,callee.code,regs,prog);frames.push(frame);
return frame;
};
const getterCall=(rt,site,callee,prog,receiver,pending)=>{
const getter=prog.getter,shape=prog.shape;
if((getter===null&&shape===null)||rt.fastCallPaths===false||rt.steps+pending+2>rt.maxInstructionsPerEvent)return NO_GETTER;
let value,count=2;
if(getter!==null){
let target;if(receiver!==null&&typeof receiver==='object')target=rt.heap.get(receiver.ref);
if(target===undefined)return NO_GETTER;
const fieldSite=prog.refs[0];if(fieldSite===undefined||fieldSite.type!==target.type)return NO_GETTER;
const slot=fieldSite.slot;let v=slot>=0?target.slots[slot]:target.fields.get(fieldSite.key);if(v===undefined)v=fieldSite.def;
if(getter===0x55)v&=1;else if(getter===0x56)v=(v<<24)>>24;else if(getter===0x57)v&=65535;else if(getter===0x58)v=(v<<16)>>16;
value=getter===0x54&&(v===0||v===null)?null:v;
}else{
count=shape.count;
if(shape.kind===STATIC_GET){const v=staticGetValue(rt,prog);if(v===NO_GETTER)return NO_GETTER;value=shape.op===0x62&&v===0?null:v;}
else if(shape.kind===IDENTITY)value=shape.op===0x11&&(receiver===0||receiver===null)?null:receiver;
else if(receiver!==null&&receiver!==0)value=undefined;else return NO_GETTER;
}
if(site.isStatic&&!site.initialized&&rt.initialized.get(callee.method.owner)?.status!=='initialized')return NO_GETTER;
rt.callStats.cached++;noteCall(rt,callee.method,prog);
const frames=rt.thread.frames;
if(frames.length+rt.depth>=rt.maxCallDepth)rt.throwJava('Ljava/lang/StackOverflowError;','stack size 1MB');
if(frames.length+rt.depth+1>rt.peakCallDepth)rt.peakCallDepth=frames.length+rt.depth+1;
tick(rt,prog);
rt.steps+=count;prog.stats.instructions+=count;
return value;
};
const bridgeCall=(rt,f,site,args)=>{
let bridge=site.bridge;
if(bridge===null||site.bridgeEpoch!==rt.resolveEpoch||(site.isStatic&&!site.initialized)||rt.fastCallPaths===false)return NO_GETTER;
if(site.virtual){
const receiver=args[0];
if(typeof receiver==='string'){if(site.bridgeType!=='Ljava/lang/String;')return NO_GETTER;}
else{
if(receiver===null||receiver===0||typeof receiver!=='object')return NO_GETTER;
const record=rt.heap.get(receiver.ref);
if(record===undefined||record.annotationValues!==undefined||record.proxyHandler!==undefined)return NO_GETTER;
if(record.type!==site.bridgeType){const poly=site.bridgePoly,entry=poly===null?undefined:poly.get(record.type);if(entry===undefined)return NO_GETTER;bridge=entry;}
}
}
rt.callStats.bridged++;rt.jitBridged++;if(rt.profile.active)rt.profile.host(bridge.key);rt.monitor.hostEnter(bridge.key,bridge);
{
const plumbing=f.method.plumbing,ring=rt.traceRing;
if(rt.fastCallPaths===false||plumbing===undefined||rt.traceMuted||ring==null||ring.head.length<128)rt.record(bridge.text);
else if(plumbing===false){
if(ring.length===384){ring.tail[ring.start]=bridge.text;ring.start=ring.start===383?0:ring.start+1;rt.traceDropped=(rt.traceDropped??0)+1;}
else ring.tail[(ring.start+ring.length++)%384]=bridge.text;
}
}
const hostMark=rt.hostAllocs.length;
const outcome=rt.bridge(bridge.selected,args,site.mode,bridge.key,bridge);rt.hostCall=null;
if(outcome instanceof Blocked||outcome instanceof Invoke){f.handoff=outcome;f.handoffArgs=args;return HANDOFF;}
if(rt.hostAllocs.length>hostMark)rt.releaseHostAllocs(hostMark);
if(outcome instanceof PendingCall){f.handoff=outcome;f.handoffArgs=args;return HANDOFF;}
return outcome;
};
const deep=(rt,fb)=>{
const depth=fb+rt.depth;
if(depth>=rt.maxCallDepth)rt.throwJava('Ljava/lang/StackOverflowError;','stack size 1MB');
if(depth+1>rt.peakCallDepth)rt.peakCallDepth=depth+1;
const tooDeep=fb>=rt.dstart+DIRECT_DEPTH,limit=rt.peakCallDepth-rt.depth;
rt.dlimit=limit<rt.dstart+DIRECT_DEPTH?limit:rt.dstart+DIRECT_DEPTH;
if(tooDeep)rt.t2TooDeep=true;
return tooDeep||rt.q<=0;
};
const poll=rt=>{
const tooDeep=rt.t2TooDeep;rt.t2TooDeep=false;
if(rt.q>0){if(tooDeep){rt.t2Deopts++;throw DEOPT;}return;}
rt.q=QUANTUM;rt.budgetTick();
if(tooDeep||rt.gcWanted()||(rt.multiThreaded&&rt.thread!==rt.scheduler.main)||(rt.sliceDeadline!==0&&performance.now()>rt.sliceDeadline)){rt.deoptNeed=true;rt.t2Deopts++;throw DEOPT;}
};
const deopt=(rt,prog)=>{if(prog!==null&&++prog.deopts>16){prog.d=null;prog.noDirect=true;}rt.t2Deopts++;throw DEOPT;};
const materialize=(rt,prog,g,fb,pc,callPc,regs,result,pending)=>{
const frames=rt.thread.frames;
if(frames[fb]===g){
const frame=new Frame(prog.method,prog.code,regs,prog);frame.pc=pc;frame.callPc=callPc;frame.result=result;frame.pendingException=pending;
if(g.handoff!==null){frame.handoff=g.handoff;frame.handoffArgs=g.handoffArgs;g.handoff=null;g.handoffArgs=null;}
frames[fb]=frame;
}
};
const caught=(rt,error,prog,g,fb,pc,regs)=>{
const frames=rt.thread.frames;frames.length=fb+1;
if(g.handoff!==null){g.handoff=null;g.handoffArgs=null;}
let current=error;
if(!(error?.vmFatal===true||error?.looperYield===true)){
if(error instanceof JavaException&&error.message==='null object reference')refineNullPointerMessage(rt,error,prog.dex,prog.units,pc,regs);
rt.hostCall=null;
if(current instanceof APKError&&/^(Integer|Long) (divide|remainder) by zero/.test(current.message)){
try{rt.throwJava('Ljava/lang/ArithmeticException;',current.message);}catch(converted){current=converted;}
}
if(current instanceof JavaException){
const target=catchTarget(rt,g,pc,current.value);
if(target!==null){g.pendingException=current.value;rt.record(`CATCH ${rt.typeOf(current.value)} in ${g.method.key}`);rt.noteCaught(current.value,g.method.key);return target;}
current.message=`${g.method.key} [${prog.filename}] at PC 0x${pc.toString(16).padStart(4,'0')}: ${current.message}`;
}else{
const where=/^Expected (int|long|wide|object|reference)/.test(current.message??'')?` [opcode 0x${(prog.units[pc]&0xff).toString(16).padStart(2,'0')}${rt.lastHostCall?`; last host call ${rt.lastHostCall}`:''}]`:'';
const internal=!(current instanceof APKError);
current=new APKError(`${g.method.key} [${prog.filename}] at PC 0x${pc.toString(16).padStart(4,'0')}: ${current.message??current}${where}`,internal?{...(current.details??{}),kind:'internal-js-error',jsStack:String(current.stack??'').split('\n').slice(0,13).join('\n'),vmContext:rt.monitor.context()}:current.details);
}
}
frames.length=fb;
throw current;
};
const usable=(rt,type)=>{const state=rt.initialized.get(type);return state===undefined?!rt.classes.has(type):state.status==='initialized';};
return support={QUANTUM,WIDE_HIGH,makeInvokeSite,helpers:{
DEOPT,deep,poll,deopt,materialize,caught,slow:slowInvoke,
enter(rt){enterDirect(rt,rt.thread.frames.length);},
entryOf(prog){const info=prog.method.recordInfo;return info===undefined||info.exempt?null:info.entry;},
note(rt,prog){prog.dn++;rt.recordMethod(prog.method);},
fieldReady:(rt,reference)=>usable(rt,rt.resolveField(reference).owner),
typeReady:usable,
staticReady:(rt,site,callee)=>rt.initialized.get(callee.method.owner)?.status==='initialized'?(site.initialized=true):false,
bridge(rt,g,site,args){const previous=rt.t2Site;rt.t2Site=site;try{return bridgeCall(rt,g,site,args);}finally{rt.t2Site=previous;}},
throwValue(rt,value){if(isNull(value))rt.throwJava('Ljava/lang/NullPointerException;','throw with null exception');throw new JavaException(value,rt.object(value).message??rt.typeOf(value),rt.object(value).exceptionDetails);},
rare(rt,g,regs,pc){const prog=g.prog,u=prog.units,w=u[pc],a=w>>8;stepRare(rt,g,regs,u,prog.dex,pc,w&255,a,a&15,a>>4);const value=g.result;g.result=undefined;return value;},
prepareCall,getterCall,bridgeCall,NO_GETTER,HANDOFF,receiverType:(rt,receiver)=>receiver!==null&&typeof receiver==='object'?(rt.heap.get(receiver.ref)?.type??rt.typeOf(receiver)):rt.typeOf(receiver),
arith:arithmetic,long:(op,x,y)=>longArithmetic(op,x,y),num:(kind,op,x,y)=>numericBinary(kind==='float'?2:3,op,x,y),cmp,same:equal,
floatBits,floatNumber,doubleBits,doubleNumber,javaInt,javaLong,
fuse(max,rt){rt.budgetExceeded(`Instruction budget (${max}/event) exceeded`);},
castFail(rt,value,type){rt.throwJava('Ljava/lang/ClassCastException;',`Cannot cast ${rt.typeOf(value)} to ${type}`);},
fieldSite(rt,site,reference,object){
const type=object.type,more=site.more;if(more!==null&&more.has(type))return;
if(!reference||!rt.isSubtype(type,reference.owner))invalidField(rt,reference,type,object);
if(site.key!==null){(site.more??=new Set()).add(type);if(site.slot>=0&&rt.shapeOf(type).slotOf(site.key)!==site.slot)site.slot=-1;return;}
const field=rt.resolveField(reference);site.key=field.key;site.def=defaultValue(field.type);site.slot=rt.shapeOf(type).slotOf(field.key);site.type=type;
},
subtype(rt,site,valueType,type){
const epoch=rt.dex.dynamicFiles?.length??0;
if(site.type!==valueType||site.epoch!==epoch){site.answer=rt.isSubtype(valueType,type);site.type=valueType;site.epoch=epoch;}
return site.answer;
},
staticSite(rt,site,reference,afterWrite=false){
let value;
if(!afterWrite)value=rt.readStatic(reference);
const field=rt.resolveField(reference);site.key=field.key;
site.ready=rt.initialized.get(field.owner)?.status==='initialized'&&rt.staticFields.has(field.key);
return value;
},
}};
}
function decodeTries(rt,code,dex){
const out=[];
if(!code.tries)return out;
const b=dex.reader,start=code.offset+code.units*2+(code.units&1?2:0);
b.check(start,code.tries*8);
const handlers=start+code.tries*8;
for(let i=0;i<code.tries;i++){
const entry=start+i*8,from=b.u32(entry),count=b.u16(entry+4);
const cursor={p:handlers+b.u16(entry+6)},size=b.sleb(cursor);
if(Math.abs(size)>10000)fail('Exception handler limit exceeded');
const catches=[];
for(let j=0;j<Math.abs(size);j++){
const type=dex.typeAt(b.uleb(cursor)),address=b.uleb(cursor);
if(!type||address>=code.units)fail('Malformed DEX exception handler');
catches.push({type,address});
}
let catchAll=null;
if(size<=0){const address=b.uleb(cursor);if(address>=code.units)fail('Invalid catch-all address');catchAll=address;}
out.push({from,to:from+count,catches,catchAll});
}
return out;
}
function catchTarget(rt,frame,pc,exception){
const code=frame.code,prog=frame.prog;
if(!code.tries)return null;
const tries=prog.tries??=decodeTries(rt,code,prog.dex);
for(const entry of tries){
if(pc<entry.from||pc>=entry.to)continue;
const type=rt.typeOf(exception);
for(const handler of entry.catches)if(rt.isSubtype(type,handler.type))return handler.address;
return entry.catchAll;
}
return null;
}
function numericBinary(group,operation,x,y){
if(group===0)return arithmetic(operation,int(x),int(y));
if(group===1)return longArithmetic(operation,wide(x),operation>=8?int(y):wide(y));
const a=group===2?floatNumber(x):doubleNumber(x),b=group===2?floatNumber(y):doubleNumber(y);
const value=operation===0?a+b:operation===1?a-b:operation===2?a*b:operation===3?a/b:a%b;
return group===2?floatBits(value):doubleBits(value);
}
const PRIMITIVE_NAMES={Z:'boolean',B:'byte',S:'short',C:'char',I:'int',J:'long',F:'float',D:'double',V:'void'};
function typeName(descriptor){
let dimensions=0;while(descriptor[dimensions]==='[')dimensions++;
const base=descriptor.slice(dimensions),name=base[0]==='L'?base.slice(1,-1).replaceAll('/','.'):PRIMITIVE_NAMES[base]??base;
return name+'[]'.repeat(dimensions);
}
function refineNullPointerMessage(rt,error,dex,u,pc,regs){
try{
const w=u[pc],op=w&255,a=(w>>8)&15,b=w>>12;
let message=null;
const nullAt=register=>{const v=regs[register];return v===null||v===undefined||v===0;};
if((op>=0x6e&&op<=0x72)||(op>=0x74&&op<=0x78)){
const first=op>=0x74?u[pc+2]:u[pc+2]&15,target=u[pc+1]<dex.methods.length?dex.method(u[pc+1]):null;
if(target&&nullAt(first)){
const kind=op===0x72||op===0x78?'interface':op===0x70||op===0x76?'direct':'virtual';
message=`Attempt to invoke ${kind} method '${typeName(target.result)} ${typeName(target.owner)}.${target.name}(${target.parameters.map(typeName).join(', ')})' on a null object reference`;
}
}else if(op>=0x52&&op<=0x58&&nullAt(b)){const field=u[pc+1]<dex.fields.length?dex.field(u[pc+1]):null;if(field)message=`Attempt to read from field '${typeName(field.type)} ${typeName(field.owner)}.${field.name}' on a null object reference`;}
else if(op>=0x59&&op<=0x5f&&nullAt(b)){const field=u[pc+1]<dex.fields.length?dex.field(u[pc+1]):null;if(field)message=`Attempt to write to field '${typeName(field.type)} ${typeName(field.owner)}.${field.name}' on a null object reference`;}
else if(op>=0x44&&op<=0x4a&&nullAt(u[pc+1]&255))message='Attempt to read from null array';
else if(op>=0x4b&&op<=0x51&&nullAt(u[pc+1]&255))message='Attempt to write to null array';
else if(op===0x21&&nullAt(b))message='Attempt to get length of null array';
void a;
if(message!==null){error.message=message;const record=rt.object(error.value);record.message=message;}
}catch{}
}
function pump(rt,thread,input){
const frames=thread.frames;
for(;;){
switch(input.kind){
case'start':frames.push(new ContFrame(input.invoke));input={kind:'call'};continue;
case'drive':{
const driver=thread.driver;if(driver===null)return{done:true};
let R;
try{R=driver(rt,thread);}
catch(error){
let handler;
try{handler=rt.threadUncaught(thread,error);}catch(fatal){fatal.vmFatal=true;if(thread!==rt.scheduler.main)rt.noteThreadFailure(thread,fatal);throw fatal;}
if(handler instanceof Invoke){thread.driver=null;input={kind:'result',R:handler,fresh:true};continue;}
return{done:true};
}
if(R===undefined)return{done:true};
input={kind:'result',R,fresh:true};continue;
}
case'result':{
const R=input.R;
if(R instanceof Blocked){thread.blocked=R;thread.waitSite=rt.lastHostCall??null;thread.blockKind=input.fresh?'site':'step';thread.state='blocked';return OUT_BLOCKED;}
if(R instanceof PendingCall){frames.push(makeFrame(rt,R.method,R.code,R.args));return OUT_FRAME;}
if(R instanceof Invoke){
if(input.fresh)frames.push(new ContFrame(R));else frames[frames.length-1].cont=R;
input={kind:'call'};continue;
}
if(!input.fresh)frames.pop();
input={kind:'returned',value:R};continue;
}
case'call':{
const inv=frames[frames.length-1].cont;let R;
try{R=inv.body!==null?inv.body:rt.dispatch(inv.method,inv.args,inv.mode,null,true);}catch(error){input={kind:'error',error};continue;}
if(R instanceof PendingCall){frames.push(makeFrame(rt,R.method,R.code,R.args));return OUT_FRAME;}
if(R instanceof Blocked){thread.blocked=R;thread.blockKind='callee';thread.state='blocked';return OUT_BLOCKED;}
if(R instanceof Invoke){frames.push(new ContFrame(R));continue;}
input={kind:'returned',value:R};continue;
}
case'calleeResult':{
const R=input.R;
if(R instanceof Blocked){thread.blocked=R;thread.blockKind='callee';thread.state='blocked';return OUT_BLOCKED;}
frames.push(new ContFrame(R));input={kind:'call'};continue;
}
case'returned':{
const top=frames[frames.length-1];
if(top===undefined||top.cont===undefined)return{value:input.value};
let R;
try{R=top.cont.then===null?input.value:top.cont.then(input.value);}catch(error){frames.pop();input={kind:'error',error};continue;}
input={kind:'result',R,fresh:false};continue;
}
case'error':{
if(input.error?.vmFatal===true)throw input.error;
const top=frames[frames.length-1];
if(top===undefined||top.cont===undefined)return{error:input.error};
if(top.cont.onError!==null){
let R;
try{R=top.cont.onError(input.error);}catch(error){frames.pop();input={kind:'error',error};continue;}
input={kind:'result',R,fresh:false};continue;
}
frames.pop();continue;
}
default:fail(`Unknown host-step input ${input.kind}`);
}
}
}
function wakeInput(thread){
const blocked=thread.blocked,kind=thread.blockKind;thread.blocked=null;
let R;
try{R=blocked.finish(thread.timedOut===true);}catch(error){return{kind:'error',error};}
if(kind==='callee')return R instanceof Blocked||R instanceof Invoke?{kind:'calleeResult',R}:{kind:'returned',value:R};
return{kind:'result',R,fresh:kind==='site'};
}
function missingResultCall(dex,u,pc){
for(const width of[3,4]){
const at=pc-width;if(at<0)continue;
const op=u[at]&0xff;
if((op>=0x6e&&op<=0x78)||op===0xfa||op===0xfb){
let method=null;try{method=dex.method(u[at+1]);}catch{}
return`: the call at PC 0x${at.toString(16).padStart(4,'0')}${method?` to ${method.owner}->${method.name}${method.signature}`:` (opcode 0x${op.toString(16)})`} returned no value (a host method that answered undefined for a non-void signature, or a result lost on the way)`;
}
}
return'';
}
function debugStop(rt,thread,f,pc,owner,single,kind,thrown){
f.pc=pc;
const parkable=owner===null&&single===null&&rt.nestedRuns===1;
const parked=rt.debugger.stop(thread,f,pc,parkable,kind,thrown);
if(parked){thread.blocked=rt.debugger.parkBlocked(thread,kind,thrown);thread.blockKind='site';thread.state='blocked';}
return parked;
}
function debugCatchTarget(rt,frame,pc,value){return catchTarget(rt,frame,pc,value);}
function currentThread(rt){return rt.thread??rt.scheduler.mainThread();}
function heldBy(rt,thread){
let held=null;
if(rt.monitors!==undefined&&rt.monitors!==null)for(const[id,monitor]of rt.monitors)if(monitor.owner===thread)(held??=new Map()).set(id,monitor.count);
return held;
}
function releaseUnwound(rt,thread,held){
if(rt.monitors===undefined||rt.monitors===null)return;
for(const[id,monitor]of rt.monitors){
if(monitor.owner!==thread)continue;
const count=held===null?undefined:held.get(id);
if(count===undefined)rt.monitors.delete(id);else monitor.count=count;
}
}
function runNested(rt,method,code,args){
if(rt.nestedRuns===0){rt.thread=rt.scheduler.mainThread();rt.platform?.looperHost?.autoStart(rt);}
const thread=rt.thread,base=thread.frames.length;
if(args.length!==code.incoming)fail(`Argument/register mismatch: ${method.key}`);
if(base>=rt.maxCallDepth)rt.throwJava('Ljava/lang/StackOverflowError;','stack size 1MB');
if(++rt.nestedRuns>rt.maxNestedRuns){rt.nestedRuns--;rt.throwJava('Ljava/lang/StackOverflowError;','native re-entry depth exceeded');}
if(rt.nestedRuns===1)rt.scheduler.beginEvent(rt);
thread.frames.push(makeFrame(rt,method,code,args));
thread.nestedDepth++;
if(rt.debugger!==null)(thread.debugBases??=[]).push(base);
const parked=thread.blocked!==null?{blocked:thread.blocked,kind:thread.blockKind,state:thread.state,timedOut:thread.timedOut}:null;
if(parked!==null){thread.blocked=null;thread.state='runnable';}
const outermost=rt.nestedRuns===1,held=outermost?heldBy(rt,thread):null;
const directSite=noteReentry(rt),dstart=rt.dstart,dlimit=rt.dlimit;
let failure=null;
try{return runLoop(rt,thread,base);}
catch(error){failure=error;if(outermost&&!(error instanceof JavaException))releaseUnwound(rt,thread,held);throw error;}
finally{
rt.t2Site=directSite;rt.dstart=dstart;rt.dlimit=dlimit;if(rt.nestedRuns===1)foldDirectCalls(rt);
thread.frames.length=base;thread.nestedDepth--;rt.nestedRuns--;rt.thread=thread;
if(thread.debugBases!==undefined&&thread.debugBases[thread.debugBases.length-1]===base)thread.debugBases.pop();
if(parked!==null){thread.blocked=parked.blocked;thread.blockKind=parked.kind;thread.state=parked.state;thread.timedOut=parked.timedOut;}
else if(failure!==null)rt.scheduler.dropAbandonedWait(thread,failure);
if(rt.nestedRuns===0&&thread===rt.scheduler.main)rt.platform?.looperHost?.hostEventRan(rt);
}
}
function runSlice(rt){
if(++rt.nestedRuns>rt.maxNestedRuns){rt.nestedRuns--;rt.throwJava('Ljava/lang/StackOverflowError;','native re-entry depth exceeded');}
if(rt.nestedRuns===1)rt.scheduler.beginEvent(rt);
const previous=rt.thread,directSite=noteReentry(rt),dstart=rt.dstart,dlimit=rt.dlimit;
try{return runLoop(rt,null,0);}finally{rt.t2Site=directSite;rt.dstart=dstart;rt.dlimit=dlimit;if(rt.nestedRuns===1)foldDirectCalls(rt);rt.nestedRuns--;rt.thread=previous;}
}
function runLoop(rt,owner,base,single=null){
const sched=rt.scheduler,singlePc=single===null?-1:single.pc;
const mustYield=()=>(rt.multiThreaded&&sched.hasOtherRunnable(thread,owner))||(single!==null&&rt.gcWanted());
let thread=owner,frames=null,f=null,regs=null,prog=null,u=null,dex=null,stats=null,pc=0,start=0,returnValue,returning=false;
let need=owner===null,quantum=QUANTUM,ran=false,input=null;
const max=rt.maxInstructionsPerEvent,heapChunks=rt.heap.chunks,heapList={get:id=>{const chunk=heapChunks[id>>>12];return chunk===undefined?undefined:chunk[id&4095];}},fastCalls=rt.fastCallPaths!==false;let probe=rt.debugRearm===null?rt.instructionProbe:rt.debugRearm.probe;
if(owner!==null){frames=owner.frames;f=frames[frames.length-1];if(f===undefined)fail(`The run owner thread ${owner.name} (${owner.state}) has no frames to run`);regs=f.regs;prog=f.prog;u=prog.units;dex=prog.dex;stats=prog.stats;pc=f.pc;start=pc;}
for(;;){
probe=rt.debugRearm===null?rt.instructionProbe:rt.debugRearm.probe;
try{
while(input!==null){
const res=pump(rt,thread,input);input=null;
if(res===OUT_FRAME){f=frames[frames.length-1];regs=f.regs;prog=f.prog;u=prog.units;dex=prog.dex;stats=prog.stats;pc=0;start=0;}
else if(res===OUT_BLOCKED)need=true;
else if(res.done===true){sched.terminate(thread);need=true;}
else if(frames.length===0){thread.lastOutcome=res;input=DRIVE;}
else{
f=frames[frames.length-1];regs=f.regs;prog=f.prog;u=prog.units;dex=prog.dex;stats=prog.stats;pc=f.pc;start=f.callPc;
if('error'in res)throw res.error;
if(f===single&&pc!==singlePc)return res.value;
f.result=res.value;start=pc;
}
}
if(need){
if(single!==null){rt.deoptNeed=true;rt.t2Deopts++;throw DEOPT;}
need=false;
if(owner===null&&ran)return undefined;
if(rt.heap.size>rt.gcSafepointFloor||rt.gcPressure)rt.safepointCollect();
let picked=null;
for(;;){
if(owner!==null&&(owner.state==='blocked'||sched.starved))sched.serviceEvents();
const choice=sched.pick(thread,owner);
if(choice.thread!==null){picked=choice.thread;break;}
if(owner===null)return undefined;
if(sched.nestedReady())return undefined;
rt.thread=sched.mainThread();
sched.idle(choice.earliest,`${owner.name} is blocked (${owner.blocked?.reason??'unknown'})`);
rt.thread=thread??owner;
}
if(picked!==thread)sched.switching(rt,thread,picked);
thread=picked;rt.thread=thread;frames=thread.frames;quantum=QUANTUM;rt.budgetTick();rt.q=QUANTUM;rt.budgetTick();ran=true;
const top=frames[frames.length-1];
if(thread.blocked!==null){
if(thread.blocked.retry&&top!==undefined&&top.cont===undefined){
thread.blocked=null;f=top;regs=f.regs;prog=f.prog;u=prog.units;dex=prog.dex;stats=prog.stats;pc=f.pc;start=pc;
}else input=wakeInput(thread);
}else if(top===undefined)input=DRIVE;
else if(top.cont!==undefined)fail('Thread resumed on a host continuation without a pending step');
else{f=top;regs=f.regs;prog=f.prog;u=prog.units;dex=prog.dex;stats=prog.stats;pc=f.pc;start=pc;}
if(input!==null)continue;
}
inner:for(;;){
interp:{
if(prog.fn!==null&&f!==single&&f.handoff===null){
f.pc=pc;f.cur=-1;
const status=prog.fn(f);
if(status===RET){returnValue=f.rv;returning=true;break interp;}
if(status===CALL){
f=frames[frames.length-1];regs=f.regs;prog=f.prog;u=prog.units;dex=prog.dex;stats=prog.stats;pc=f.pc;
if(rt.q<=0){rt.q=QUANTUM;rt.budgetTick();if(rt.gcWanted())rt.safepointCollect();if(mustYield()||(owner===null&&rt.sliceDeadline!==0&&performance.now()>rt.sliceDeadline)){need=true;break inner;}}
continue inner;
}
pc=f.pc;
if(status===YIELD){if(mustYield()||(owner===null&&rt.sliceDeadline!==0&&performance.now()>rt.sliceDeadline)){need=true;break inner;}rt.q=QUANTUM;rt.budgetTick();if(rt.gcWanted())rt.safepointCollect();continue inner;}
}
start=pc;
if(++rt.steps>max)rt.budgetExceeded(`Instruction budget (${max}/event) exceeded`);
stats.instructions++;
const w=u[pc],op=w&255,a=w>>8,lo=a&15,hi=a>>4;
if(probe&&probe(f.method,dex,pc,op,probeWord(u,pc))===true&&rt.debugger!==null){
if(debugStop(rt,thread,f,pc,owner,single,'step',null)){rt.steps--;stats.instructions--;need=true;break inner;}
probe=rt.debugRearm===null?rt.instructionProbe:rt.debugRearm.probe;u=prog.units;
if(rt.debugger!==null&&rt.debugger.returns.size){const early=rt.debugger.takeReturn(thread,f);if(early!==undefined){rt.steps--;stats.instructions--;returnValue=early.value;returning=true;break interp;}}
}
switch(op){
case 0x00:if(w)fail('Attempted to execute a DEX data payload');pc++;break;
case 0x73:{
rt.steps--;stats.instructions--;
const dbg=rt.debugger;
if(dbg!==null&&!dbg.passing(thread,f,pc)){
if(debugStop(rt,thread,f,pc,owner,single,'breakpoint',null)){need=true;break inner;}
}
if(rt.debugger!==null&&rt.debugger.returns.size){const early=rt.debugger.takeReturn(thread,f);if(early!==undefined){returnValue=early.value;returning=true;break;}}
if(rt.debugger===null||!rt.debugger.passOver(prog,pc,thread,f)){if((u[pc]&255)===0x73)fail(`A debugger breakpoint opcode is left at PC 0x${pc.toString(16)} of ${f.method.key}`);}
probe=rt.debugRearm===null?rt.instructionProbe:rt.debugRearm.probe;
break;
}
case 0x01:case 0x07:regs[lo]=regs[hi];pc++;break;
case 0x02:case 0x08:regs[a]=regs[u[pc+1]];pc+=2;break;
case 0x03:case 0x09:regs[u[pc+1]]=regs[u[pc+2]];pc+=3;break;
case 0x0a:case 0x0c:if(f.result===undefined)fail(`move-result without result${missingResultCall(dex,u,pc)}`);regs[a]=f.result;f.result=undefined;pc++;break;
case 0x0b:if(typeof f.result!=='bigint')fail(`move-result-wide without wide result${missingResultCall(dex,u,pc)}`);regs[a]=BigInt.asIntN(64,f.result);regs[a+1]=WIDE_HIGH;f.result=undefined;pc++;break;
case 0x0d:if(!f.pendingException)fail('move-exception without caught exception');regs[a]=f.pendingException;f.pendingException=null;pc++;break;
case 0x0e:returnValue=undefined;returning=true;break;
case 0x0f:{const v=regs[a];if(v===undefined)fail(`Invalid/uninitialized register v${a}`);returnValue=v;returning=true;break;}
case 0x11:{const v=regs[a];if(v===undefined)fail(`Invalid/uninitialized register v${a}`);returnValue=isNull(v)?null:v;returning=true;break;}
case 0x10:{if(regs[a+1]!==WIDE_HIGH)fail(`Invalid wide high register v${a+1}`);returnValue=wide(regs[a]);returning=true;break;}
case 0x12:regs[lo]=hi>=8?hi-16:hi;pc++;break;
case 0x13:regs[a]=(u[pc+1]<<16)>>16;pc+=2;break;
case 0x14:regs[a]=u[pc+1]|(u[pc+2]<<16);pc+=3;break;
case 0x15:regs[a]=u[pc+1]<<16;pc+=2;break;
case 0x1a:case 0x1b:{
const index=op===0x1a?u[pc+1]:u[pc+1]+u[pc+2]*65536;
if(index>=dex.strings.length)fail('Invalid string index');
regs[a]=dex.string(index);pc+=op===0x1a?2:3;break;
}
case 0x1d:case 0x1e:{
const value=regs[a];if(isNull(value))rt.throwJava('Ljava/lang/NullPointerException;','null monitor');
if(op===0x1d){
if(!rt.monitorTryEnter(value,thread)){
f.pc=pc;thread.blocked=monitorWait(rt,value);thread.blockKind='site';thread.state='blocked';need=true;break inner;
}
}else rt.monitorExit(value,thread);
pc++;break;
}
case 0x1f:{
const type=dex.typeAt(u[pc+1]),value=regs[a];if(!type)fail('Invalid type index');
if(!isNull(value)&&!subtypeAt(rt,prog,pc,rt.typeOf(value),type)){rt.assertResolvable(type);rt.throwJava('Ljava/lang/ClassCastException;',`Cannot cast ${rt.typeOf(value)} to ${type}`);}
pc+=2;break;
}
case 0x20:{const type=dex.typeAt(u[pc+1]),value=regs[hi];if(!type)fail('Invalid instanceof type');regs[lo]=!isNull(value)&&subtypeAt(rt,prog,pc,rt.typeOf(value),type)?1:(rt.assertResolvable(type),0);pc+=2;break;}
case 0x21:regs[lo]=rt.vmArray(regs[hi]).cells.length;pc++;break;
case 0x22:{const type=dex.typeAt(u[pc+1]);if(!type)fail('Invalid allocation type');if(rt.initialized.get(type)?.status!=='initialized'){const gate=rt.initStep(type);if(gate!==undefined){f.pc=start;f.callPc=start;if(gate instanceof Blocked){thread.blocked=gate;thread.blockKind='site';thread.state='blocked';need=true;}else input={kind:'start',invoke:gate};break inner;}}rt.bytecodeAlloc=true;try{regs[a]=rt.allocate(type);}finally{rt.bytecodeAlloc=false;}pc+=2;break;}
case 0x23:{const type=dex.typeAt(u[pc+1]);if(!type)fail('Invalid array type');rt.bytecodeAlloc=true;try{regs[lo]=rt.newArray(type,int(regs[hi]));}finally{rt.bytecodeAlloc=false;}pc+=2;break;}
case 0x27:{const value=regs[a];if(isNull(value))rt.throwJava('Ljava/lang/NullPointerException;','throw with null exception');throw new JavaException(value,rt.object(value).message??rt.typeOf(value),rt.object(value).exceptionDetails);}
case 0x28:{const target=pc+((a<<24)>>24);if(target<0||target>=f.code.units)fail('Branch target outside method');pc=target;if(target<=start&&((++prog.loops===rt.jitLoops&&rt.jit)?compileHot(rt,prog):false,(--quantum<=0||rt.q<=0))){quantum=QUANTUM;rt.q=QUANTUM;rt.budgetTick();if(rt.gcWanted())rt.safepointCollect();if(mustYield()){f.pc=pc;need=true;break inner;}}break;}
case 0x29:{const target=pc+((u[pc+1]<<16)>>16);if(target<0||target>=f.code.units)fail('Branch target outside method');pc=target;if(target<=start&&((++prog.loops===rt.jitLoops&&rt.jit)?compileHot(rt,prog):false,(--quantum<=0||rt.q<=0))){quantum=QUANTUM;rt.q=QUANTUM;rt.budgetTick();if(rt.gcWanted())rt.safepointCollect();if(mustYield()){f.pc=pc;need=true;break inner;}}break;}
case 0x2a:{const target=pc+(u[pc+1]|(u[pc+2]<<16));if(target<0||target>=f.code.units)fail('Branch target outside method');pc=target;if(target<=start&&((++prog.loops===rt.jitLoops&&rt.jit)?compileHot(rt,prog):false,(--quantum<=0||rt.q<=0))){quantum=QUANTUM;rt.q=QUANTUM;rt.budgetTick();if(rt.gcWanted())rt.safepointCollect();if(mustYield()){f.pc=pc;need=true;break inner;}}break;}
case 0x32:case 0x33:case 0x34:case 0x35:case 0x36:case 0x37:{
const x=regs[lo],y=regs[hi];
const match=op===0x32?(x===y||equal(x,y)):op===0x33?(x!==y&&!equal(x,y)):op===0x34?x<y:op===0x35?x>=y:op===0x36?x>y:x<=y;
if(match){const t=pc+((u[pc+1]<<16)>>16);pc=t;if(t<=start&&((++prog.loops===rt.jitLoops&&rt.jit)?compileHot(rt,prog):false,(--quantum<=0||rt.q<=0))){quantum=QUANTUM;rt.q=QUANTUM;rt.budgetTick();if(rt.gcWanted())rt.safepointCollect();if(mustYield()){f.pc=pc;need=true;break inner;}}}else pc+=2;
break;
}
case 0x38:case 0x39:case 0x3a:case 0x3b:case 0x3c:case 0x3d:{
const x=regs[a];
const match=op===0x38?(x===null||x===0):op===0x39?(x!==null&&x!==0):op===0x3a?x<0:op===0x3b?x>=0:op===0x3c?x>0:x<=0;
if(match){const t=pc+((u[pc+1]<<16)>>16);pc=t;if(t<=start&&((++prog.loops===rt.jitLoops&&rt.jit)?compileHot(rt,prog):false,(--quantum<=0||rt.q<=0))){quantum=QUANTUM;rt.q=QUANTUM;rt.budgetTick();if(rt.gcWanted())rt.safepointCollect();if(mustYield()){f.pc=pc;need=true;break inner;}}}else pc+=2;
break;
}
case 0x44:case 0x45:case 0x46:case 0x47:case 0x48:case 0x49:case 0x4a:{
const packed=u[pc+1],index=regs[packed>>8],arrayRef=regs[packed&255];let array;if(arrayRef!==null&&typeof arrayRef==='object')array=heapList.get(arrayRef.ref);
if(array===undefined||array.cells===undefined||!(index>=0&&index<array.cells.length))array=rt.vmArray(arrayRef,index);
const variant=op-0x44,e=array.cells[index];
if(variant===1){regs[a]=e;regs[a+1]=WIDE_HIGH;}else regs[a]=variant===3?e&1:variant===4?(e<<24)>>24:variant===5?e&65535:variant===6?(e<<16)>>16:e;
pc+=2;break;
}
case 0x4b:case 0x4c:case 0x4d:case 0x4e:case 0x4f:case 0x50:case 0x51:{
const packed=u[pc+1],index=regs[packed>>8],arrayRef=regs[packed&255];let array;if(arrayRef!==null&&typeof arrayRef==='object')array=heapList.get(arrayRef.ref);
if(array===undefined||array.cells===undefined||!(index>=0&&index<array.cells.length))array=rt.vmArray(arrayRef,index);
const variant=op-0x4b,v=regs[a];
const value=variant===3?v&1:variant===4?(v<<24)>>24:variant===5?v&65535:variant===6?(v<<16)>>16:v;
if(variant===2){rt.checkArrayValue(array,value);if(array.id<rt.gcOldBound&&value!==null&&typeof value==='object'&&!(value.ref<rt.gcOldBound))rt.remember(array);}
array.cells[index]=value;
pc+=2;break;
}
case 0x52:case 0x53:case 0x54:case 0x55:case 0x56:case 0x57:case 0x58:{
const objectRef=regs[hi];let obj;if(objectRef!==null&&typeof objectRef==='object')obj=heapList.get(objectRef.ref);if(obj===undefined)obj=rt.vmObject(objectRef);
let site=prog.refs[pc];if(site===undefined||site.type!==obj.type)site=fieldSiteAt(rt,prog,pc,dex.field(u[pc+1]),obj.type);
const slot=site.slot;let v=slot>=0?obj.slots[slot]:obj.fields.get(site.key);if(v===undefined)v=site.def;
const variant=op-0x52;
if(variant===0||variant===2)regs[lo]=v;
else if(variant===1){regs[lo]=v;regs[lo+1]=WIDE_HIGH;}else regs[lo]=variant===3?v&1:variant===4?(v<<24)>>24:variant===5?v&65535:(v<<16)>>16;
pc+=2;break;
}
case 0x59:case 0x5a:case 0x5b:case 0x5c:case 0x5d:case 0x5e:case 0x5f:{
const objectRef=regs[hi];let obj;if(objectRef!==null&&typeof objectRef==='object')obj=heapList.get(objectRef.ref);if(obj===undefined)obj=rt.vmObject(objectRef);
let site=prog.refs[pc];if(site===undefined||site.type!==obj.type)site=fieldSiteAt(rt,prog,pc,dex.field(u[pc+1]),obj.type);
const variant=op-0x59,v=regs[lo],value=variant<=2?v:variant===3?v&1:variant===4?(v<<24)>>24:variant===5?v&65535:(v<<16)>>16;
const slot=site.slot;
if(slot>=0){const slots=obj.slots;if(slots[slot]!==undefined){slots[slot]=value;if(variant===2&&obj.id<rt.gcOldBound&&value!==null&&typeof value==='object'&&!(value.ref<rt.gcOldBound))rt.remember(obj);}else rt.storeSlot(obj,slot,site.key,value);}
else{const fields=obj.fields;if(fields.has(site.key)){fields.set(site.key,value);if(variant===2&&obj.id<rt.gcOldBound&&value!==null&&typeof value==='object'&&!(value.ref<rt.gcOldBound))rt.remember(obj);}else rt.storeField(fields,site.key,value);}
pc+=2;break;
}
case 0x60:case 0x61:case 0x62:case 0x63:case 0x64:case 0x65:case 0x66:{
let site=prog.refs[pc],v;
if(site!==undefined&&site.ready){v=rt.staticFields.get(site.key);if(v===undefined)v=rt.readStatic(dex.field(u[pc+1]));}
else{const reference=dex.field(u[pc+1]),field=rt.resolveField(reference);if(rt.initialized.get(field.owner)?.status!=='initialized'){const gate=rt.initStep(field.owner);if(gate!==undefined){f.pc=start;f.callPc=start;if(gate instanceof Blocked){thread.blocked=gate;thread.blockKind='site';thread.state='blocked';need=true;}else input={kind:'start',invoke:gate};break inner;}}v=rt.readStatic(reference);prog.refs[pc]={ready:rt.initialized.get(field.owner)?.status==='initialized'&&rt.staticFields.has(field.key),key:field.key};}
const variant=op-0x60;
if(variant===1){regs[a]=v;regs[a+1]=WIDE_HIGH;}else regs[a]=variant===3?v&1:variant===4?(v<<24)>>24:variant===5?v&65535:variant===6?(v<<16)>>16:v;
pc+=2;break;
}
case 0x67:case 0x68:case 0x69:case 0x6a:case 0x6b:case 0x6c:case 0x6d:{
const variant=op-0x67,v=regs[a],value=variant===3?v&1:variant===4?(v<<24)>>24:variant===5?v&65535:variant===6?(v<<16)>>16:v;
const site=prog.refs[pc];
if(site!==undefined&&site.ready&&rt.staticFields.has(site.key))rt.staticFields.set(site.key,value);
else{const reference=dex.field(u[pc+1]),field=rt.resolveField(reference);if(rt.initialized.get(field.owner)?.status!=='initialized'){const gate=rt.initStep(field.owner);if(gate!==undefined){f.pc=start;f.callPc=start;if(gate instanceof Blocked){thread.blocked=gate;thread.blockKind='site';thread.state='blocked';need=true;}else input={kind:'start',invoke:gate};break inner;}}rt.writeStatic(reference,value);prog.refs[pc]={ready:rt.initialized.get(field.owner)?.status==='initialized'&&rt.staticFields.has(field.key),key:field.key};}
pc+=2;break;
}
case 0xfa:case 0xfb:{
let site=prog.refs[pc];
if(site===undefined){
if(!(u[pc+1]<dex.methods.length))fail('Invalid method index');
const declared=dex.method(u[pc+1]),proto=dex.proto(u[pc+3]),argc=op===0xfb?a:hi;
if(op===0xfa&&hi>5)fail('Invalid invoke register count');
if(argc!==wordCount(proto.parameters)+1)fail('Invalid invoke-polymorphic argument shape');
site=prog.refs[pc]={target:{owner:declared.owner,name:declared.name,parameters:proto.parameters,result:proto.result,signature:proto.signature,key:`${declared.owner}->${declared.name}${proto.signature}`,declared},argc,first:op===0xfb?u[pc+2]:-1};
}
const argc=site.argc,args=new Array(argc);
if(site.first>=0){const first=site.first;for(let j=0;j<argc;j++)args[j]=regs[first+j];}
else{const packed=u[pc+2];switch(argc){case 5:args[4]=regs[lo];case 4:args[3]=regs[(packed>>12)&15];case 3:args[2]=regs[(packed>>8)&15];case 2:args[1]=regs[(packed>>4)&15];case 1:args[0]=regs[packed&15];}}
rt.callStats.dispatched++;
const outcome=rt.dispatch(site.target,args,'polymorphic',f.method.owner,true);
if(outcome instanceof PendingCall){
if(frames.length+rt.depth>=rt.maxCallDepth)rt.throwJava('Ljava/lang/StackOverflowError;','stack size 1MB');
if(outcome.args.length!==outcome.code.incoming)fail(`Argument/register mismatch: ${outcome.method.key}`);
f.pc=pc+4;f.callPc=start;if(frames.length+rt.depth+1>rt.peakCallDepth)rt.peakCallDepth=frames.length+rt.depth+1;
f=makeFrame(rt,outcome.method,outcome.code,outcome.args);frames.push(f);
regs=f.regs;prog=f.prog;u=prog.units;dex=prog.dex;stats=prog.stats;pc=0;
break;
}
if(outcome instanceof Blocked){f.pc=outcome.retry?start:pc+4;f.callPc=start;thread.blocked=outcome;thread.blockKind='site';thread.state='blocked';need=true;break inner;}
if(outcome instanceof Invoke){f.pc=pc+4;f.callPc=start;input={kind:'start',invoke:outcome};break inner;}
if(f===single)return outcome;
f.result=outcome;pc+=4;break;
}
case 0x6e:case 0x6f:case 0x70:case 0x71:case 0x72:
case 0x74:case 0x75:case 0x76:case 0x77:case 0x78:{
let site=prog.refs[pc];if(site===undefined)site=prog.refs[pc]=makeInvokeSite(dex,u,pc,op,a,hi);
if(f===single&&site.reentries>REENTRANT){rt.steps--;stats.instructions--;rt.t2Deopts++;if(++prog.deopts>16){prog.d=null;prog.noDirect=true;}throw DEOPT;}
let outcome,args;
const handoff=f.handoff;
if(handoff!==null){f.handoff=null;outcome=handoff;args=f.handoffArgs;f.handoffArgs=null;}
else{
let cached=site.callee,calleeProg=site.calleeProg;
if(cached!==null){
let hit=true;
if(site.virtual){
const receiver=regs[site.first>=0?site.first:u[pc+2]&15];
let receiverType;if(receiver!==null&&typeof receiver==='object'){const record=heapList.get(receiver.ref);receiverType=record!==undefined?record.type:rt.typeOf(receiver);}else receiverType=rt.typeOf(receiver);
if(receiverType!==site.type){
hit=false;const poly=site.poly;
if(poly!==null){const entry=poly.get(receiverType);if(entry!==undefined){cached=entry.callee;calleeProg=entry.prog;hit=true;}}
}
}
if(hit){
rt.callStats.cached++;
if(site.isStatic&&!site.initialized){{const gate=rt.initStep(cached.method.owner);if(gate!==undefined){f.pc=start;f.callPc=start;if(gate instanceof Blocked){thread.blocked=gate;thread.blockKind='site';thread.state='blocked';need=true;}else input={kind:'start',invoke:gate};break inner;}}site.initialized=rt.initialized.get(cached.method.owner)?.status==='initialized';}
const direct=calleeProg.d;
if(direct!==null&&!probe&&calleeProg.getter===null&&calleeProg.shape===null){
let value;const argc=site.argc;rt.callStats.cached--;f.pc=pc+3;f.callPc=start;enterDirect(rt,frames.length);
if(site.first>=0){const first=site.first;value=argc===1?direct(regs[first]):argc===2?direct(regs[first],regs[first+1]):direct(...regs.slice(first,first+argc));}
else{
const packed=u[pc+2];
switch(argc){
case 0:value=direct();break;
case 1:value=direct(regs[packed&15]);break;
case 2:value=direct(regs[packed&15],regs[(packed>>4)&15]);break;
case 3:value=direct(regs[packed&15],regs[(packed>>4)&15],regs[(packed>>8)&15]);break;
case 4:value=direct(regs[packed&15],regs[(packed>>4)&15],regs[(packed>>8)&15],regs[(packed>>12)&15]);break;
default:value=direct(regs[packed&15],regs[(packed>>4)&15],regs[(packed>>8)&15],regs[(packed>>12)&15],regs[lo]);
}
}
if(f===single)return value;
f.result=value;pc+=3;--quantum;break;
}
const calleeMethod=cached.method,info=calleeInfo(calleeMethod,calleeProg),ring=rt.traceRing;
if(!fastCalls||info===undefined||info.exempt||rt.traceMuted||ring==null||ring.head.length<128)rt.recordMethod(calleeMethod);
else{
info.stats.methods++;const evidence=info.evidence;if(evidence!==undefined&&evidence.calls<Number.MAX_SAFE_INTEGER)evidence.calls++;
if(ring.length===384){ring.tail[ring.start]=info.entry;ring.start=ring.start===383?0:ring.start+1;rt.traceDropped=(rt.traceDropped??0)+1;}
else ring.tail[(ring.start+ring.length++)%384]=info.entry;
}
if(frames.length+rt.depth>=rt.maxCallDepth)rt.throwJava('Ljava/lang/StackOverflowError;','stack size 1MB');
const calleeCode=cached.code,argc=site.argc,nregs=calleeCode.registers,at=nregs-argc;
f.pc=pc+3;f.callPc=start;if(frames.length+rt.depth+1>rt.peakCallDepth)rt.peakCallDepth=frames.length+rt.depth+1;
tick(rt,calleeProg);
const getter=calleeProg.getter;
if(getter!==null&&fastCalls&&quantum>1&&rt.steps+2<=max&&!probe){
const receiver=regs[site.first>=0?site.first:u[pc+2]&15];let target;if(receiver!==null&&typeof receiver==='object')target=heapList.get(receiver.ref);
if(target!==undefined){
const fieldSite=calleeProg.refs[0];
if(fieldSite!==undefined&&fieldSite.type===target.type){
const slot=fieldSite.slot;let v=slot>=0?target.slots[slot]:target.fields.get(fieldSite.key);if(v===undefined)v=fieldSite.def;
if(getter===0x55)v&=1;else if(getter===0x56)v=(v<<24)>>24;else if(getter===0x57)v&=65535;else if(getter===0x58)v=(v<<16)>>16;
rt.steps+=2;calleeProg.stats.instructions+=2;quantum--;
f.result=getter===0x54&&(v===0||v===null)?null:v;if(f===single)return f.result;pc+=3;break;
}
}
}
const shape=calleeProg.shape;
if(shape!==null&&fastCalls&&quantum>1&&rt.steps+2<=max&&!probe){
let value=NO_GETTER;
if(shape.kind===STATIC_GET){const v=staticGetValue(rt,calleeProg);if(v!==NO_GETTER)value=shape.op===0x62&&v===0?null:v;}
else{const p0=regs[site.first>=0?site.first:u[pc+2]&15];if(shape.kind===IDENTITY)value=shape.op===0x11&&(p0===0||p0===null)?null:p0;else if(p0!==null&&p0!==0)value=undefined;}
if(value!==NO_GETTER){rt.steps+=shape.count;calleeProg.stats.instructions+=shape.count;quantum--;if(f===single)return value;f.result=value;pc+=3;break;}
}
const nr=new Array(nregs);
if(site.first>=0){const first=site.first;for(let j=0;j<argc;j++)nr[at+j]=regs[first+j];}
else{const packed=u[pc+2];switch(argc){case 5:nr[at+4]=regs[lo];case 4:nr[at+3]=regs[(packed>>12)&15];case 3:nr[at+2]=regs[(packed>>8)&15];case 2:nr[at+1]=regs[(packed>>4)&15];case 1:nr[at]=regs[packed&15];}}
f=new Frame(cached.method,calleeCode,nr,calleeProg);frames.push(f);
regs=nr;prog=calleeProg;u=prog.units;dex=prog.dex;stats=prog.stats;pc=0;
if(--quantum<=0||rt.q<=0){quantum=QUANTUM;rt.q=QUANTUM;rt.budgetTick();if(rt.gcWanted())rt.safepointCollect();if(mustYield()){f.pc=0;need=true;break inner;}}
break;
}
}
if(site.isStatic&&!site.initialized){const owner=rt.staticOwner(site.target);if(rt.initialized.get(owner)?.status!=='initialized'){const gate=rt.initStep(owner);if(gate!==undefined){f.pc=start;f.callPc=start;if(gate instanceof Blocked){thread.blocked=gate;thread.blockKind='site';thread.state='blocked';need=true;}else input={kind:'start',invoke:gate};break inner;}}else site.initialized=true;}
const argc=site.argc;args=new Array(argc);
if(site.first>=0){const first=site.first;for(let j=0;j<argc;j++)args[j]=regs[first+j];}
else{const packed=u[pc+2];switch(argc){case 5:args[4]=regs[lo];case 4:args[3]=regs[(packed>>12)&15];case 3:args[2]=regs[(packed>>8)&15];case 2:args[1]=regs[(packed>>4)&15];case 1:args[0]=regs[packed&15];}}
let bridge=site.bridge,bridged=false;
if(bridge!==null&&site.bridgeEpoch===rt.resolveEpoch){
if(!site.virtual)bridged=true;
else{
const receiver=args[0];
if(typeof receiver==='string')bridged=site.bridgeType==='Ljava/lang/String;';
else if(receiver!==null&&receiver!==0){
const record=rt.heap.get(receiver.ref);
if(record!==undefined&&record.annotationValues===undefined&&record.proxyHandler===undefined){
if(record.type===site.bridgeType)bridged=true;
else{const poly=site.bridgePoly;if(poly!==null){const entry=poly.get(record.type);if(entry!==undefined){bridge=entry;bridged=true;}}}
}
}
}
}
if(bridged){
rt.callStats.bridged++;if(rt.profile.active)rt.profile.host(bridge.key);rt.monitor.hostEnter(bridge.key,bridge);
{
const plumbing=f.method.plumbing,ring=rt.traceRing;
if(!fastCalls||plumbing===undefined||rt.traceMuted||ring==null||ring.head.length<128)rt.record(bridge.text);
else if(plumbing===false){
if(ring.length===384){ring.tail[ring.start]=bridge.text;ring.start=ring.start===383?0:ring.start+1;rt.traceDropped=(rt.traceDropped??0)+1;}
else ring.tail[(ring.start+ring.length++)%384]=bridge.text;
}
}
const hostMark=rt.hostAllocs.length;
outcome=rt.bridge(bridge.selected,args,site.mode,bridge.key,bridge);rt.hostCall=null;
if(rt.hostAllocs.length>hostMark&&!(outcome instanceof Blocked||outcome instanceof Invoke))rt.releaseHostAllocs(hostMark);
}else{
rt.callStats.dispatched++;rt.lastBridge=null;const depthBefore=rt.depth;
outcome=rt.dispatch(site.target,args,site.mode,f.method.owner,true);
if(rt.lastBridge!==null&&rt.lastBridgeDepth===depthBefore+1){
const receiver=args[0],record=site.virtual&&typeof receiver!=='string'?rt.vmObject(receiver):null;
if(record===null||(record.annotationValues===undefined&&record.proxyHandler===undefined)){
const type=site.virtual?(record===null?'Ljava/lang/String;':record.type):null;
if(site.bridge===null||site.bridgeEpoch!==rt.resolveEpoch){site.bridge=rt.lastBridge;site.bridgeEpoch=rt.resolveEpoch;site.bridgeType=type;site.bridgePoly=null;}
else if(fastCalls&&site.virtual&&type!==site.bridgeType){const poly=site.bridgePoly??=new Map();if(poly.size<64)poly.set(type,rt.lastBridge);}
}
}
rt.lastBridge=null;
}
}
if(outcome instanceof PendingCall){
if(outcome.definition!==null&&!(site.virtual&&typeof args[0]!=='string'&&rt.vmObject(args[0]).annotationValues)){
if(fastCalls&&site.callee!==null&&site.virtual){
const type=rt.typeOf(args[0]),poly=site.poly??=new Map();
if(type!==site.type&&poly.size<128)poly.set(type,{callee:outcome.definition,prog:prepare(rt,outcome.method,outcome.code)});
}else{site.callee=outcome.definition;site.type=site.virtual?rt.typeOf(args[0]):null;site.calleeProg=prepare(rt,outcome.method,outcome.code);}
}
if(frames.length+rt.depth>=rt.maxCallDepth)rt.throwJava('Ljava/lang/StackOverflowError;','stack size 1MB');
if(outcome.args.length!==outcome.code.incoming)fail(`Argument/register mismatch: ${outcome.method.key}`);
f.pc=pc+3;f.callPc=start;if(frames.length+rt.depth+1>rt.peakCallDepth)rt.peakCallDepth=frames.length+rt.depth+1;
f=makeFrame(rt,outcome.method,outcome.code,outcome.args);frames.push(f);
regs=f.regs;prog=f.prog;u=prog.units;dex=prog.dex;stats=prog.stats;pc=0;
if(--quantum<=0||rt.q<=0){quantum=QUANTUM;rt.q=QUANTUM;rt.budgetTick();if(rt.gcWanted())rt.safepointCollect();if(mustYield()){f.pc=0;need=true;break inner;}}
break;
}
if(outcome instanceof Blocked){
f.pc=outcome.retry?start:pc+3;f.callPc=start;thread.blocked=outcome;thread.blockKind='site';thread.state='blocked';need=true;break inner;
}
if(outcome instanceof Invoke){
f.pc=pc+3;f.callPc=start;input={kind:'start',invoke:outcome};break inner;
}
if(f===single)return outcome;
f.result=outcome;pc+=3;break;
}
case 0x90:case 0x91:case 0x92:case 0x93:case 0x94:case 0x95:case 0x96:case 0x97:case 0x98:case 0x99:case 0x9a:{
const packed=u[pc+1];let x=regs[packed&255],y=regs[packed>>8];
if(typeof x!=='number'||(x|0)!==x)x=int(x);
if(typeof y!=='number'||(y|0)!==y)y=int(y);
const o=op-0x90;regs[a]=o===0?(x+y)|0:o===1?(x-y)|0:o===2?Math.imul(x,y):arithmetic(o,x,y);pc+=2;break;
}
case 0xb0:case 0xb1:case 0xb2:case 0xb3:case 0xb4:case 0xb5:case 0xb6:case 0xb7:case 0xb8:case 0xb9:case 0xba:{
let x=regs[lo],y=regs[hi];
if(typeof x!=='number'||(x|0)!==x)x=int(x);
if(typeof y!=='number'||(y|0)!==y)y=int(y);
const o=op-0xb0;regs[lo]=o===0?(x+y)|0:o===1?(x-y)|0:o===2?Math.imul(x,y):arithmetic(o,x,y);pc++;break;
}
case 0xd0:case 0xd1:case 0xd2:case 0xd3:case 0xd4:case 0xd5:case 0xd6:case 0xd7:{
let x=regs[hi];if(typeof x!=='number'||(x|0)!==x)x=int(x);
const y=(u[pc+1]<<16)>>16,o=op-0xd0;
regs[lo]=o===0?(x+y)|0:o===1?(y-x)|0:o===2?Math.imul(x,y):arithmetic(o,x,y);pc+=2;break;
}
case 0xd8:case 0xd9:case 0xda:case 0xdb:case 0xdc:case 0xdd:case 0xde:case 0xdf:case 0xe0:case 0xe1:case 0xe2:{
const packed=u[pc+1];let x=regs[packed&255];if(typeof x!=='number'||(x|0)!==x)x=int(x);
const y=((packed>>8)<<24)>>24,o=op-0xd8;
regs[a]=o===0?(x+y)|0:o===1?(y-x)|0:o===2?Math.imul(x,y):arithmetic(o,x,y);pc+=2;break;
}
default:pc=stepRare(rt,f,regs,u,dex,pc,op,a,lo,hi);break;
}
}
if(returning){
returning=false;frames.pop();
if(thread===owner&&frames.length<=base)return returnValue;
const caller=frames[frames.length-1];
if(caller===undefined){thread.lastOutcome={value:returnValue};input=DRIVE;break inner;}
if(caller.cont!==undefined){input={kind:'returned',value:returnValue};break inner;}
f=caller;regs=f.regs;prog=f.prog;u=prog.units;dex=prog.dex;stats=prog.stats;pc=f.pc;
f.result=returnValue;
}
}
}catch(error){
returning=false;input=null;
if(error===DEOPT){
if(single!==null)throw error;
f=frames[frames.length-1];regs=f.regs;prog=f.prog;u=prog.units;dex=prog.dex;stats=prog.stats;pc=f.pc;start=pc;
if(rt.deoptNeed){
rt.deoptNeed=false;
if(thread.blocked!==null||mustYield()||(owner===null&&rt.sliceDeadline!==0&&performance.now()>rt.sliceDeadline))need=true;
else if(rt.gcWanted())rt.safepointCollect();
}
continue;
}
if(error?.vmFatal===true||error?.looperYield===true||f===null)throw error;
if(frames.length===0||(thread===owner&&frames.length<=base))throw error;
f=frames[frames.length-1];
if(f.handoff!=null){f.handoff=null;f.handoffArgs=null;}
regs=f.regs;prog=f.prog;u=prog.units;dex=prog.dex;stats=prog.stats;
if(f.cur>=0){start=f.cur;f.cur=-1;}
if(error instanceof JavaException&&error.message==='null object reference')refineNullPointerMessage(rt,error,dex,u,start,regs);
rt.hostCall=null;
let current=error,innermost=true;
for(;;){
if(current instanceof APKError&&/^(Integer|Long) (divide|remainder) by zero/.test(current.message)){
try{rt.throwJava('Ljava/lang/ArithmeticException;',current.message);}catch(converted){current=converted;}
}
if(current instanceof JavaException){
if(innermost&&rt.debugger!==null&&rt.debugger.wantsThrow(current)&&debugStop(rt,thread,f,start,owner,single,'exception',current)){
f.pc=start;f.callPc=start;need=true;break;
}
const target=catchTarget(rt,f,start,current.value);
if(target!==null){f.pendingException=current.value;pc=target;rt.record(`CATCH ${rt.typeOf(current.value)} in ${f.method.key}`);rt.noteCaught(current.value,f.method.key);regs=f.regs;prog=f.prog;u=prog.units;dex=prog.dex;stats=prog.stats;break;}
current.message=`${f.method.key} [${prog.filename}] at PC 0x${start.toString(16).padStart(4,'0')}: ${current.message}`;
}else{
const where=innermost&&/^Expected (int|long|wide|object|reference)/.test(current.message??'')?` [opcode 0x${(u[start]&0xff).toString(16).padStart(2,'0')}${rt.lastHostCall?`; last host call ${rt.lastHostCall}`:''}]`:'';
if(globalThis.process?.env?.APKWEB_DEBUG_HOST_ERRORS&&innermost)console.error(current.stack);
const internal=!(current instanceof APKError);
current=new APKError(`${f.method.key} [${prog.filename}] at PC 0x${start.toString(16).padStart(4,'0')}: ${current.message??current}${where}`,internal?{...(current.details??{}),kind:'internal-js-error',jsStack:String(current.stack??'').split('\n').slice(0,13).join('\n'),vmContext:rt.monitor.context()}:current.details);
}
innermost=false;
frames.pop();
if(thread===owner&&frames.length<=base)throw current;
const below=frames[frames.length-1];
if(below===undefined){thread.lastOutcome={error:current};input=DRIVE;break;}
if(below.cont!==undefined){input={kind:'error',error:current};break;}
f=below;regs=f.regs;prog=f.prog;u=prog.units;dex=prog.dex;stats=prog.stats;start=f.callPc;pc=f.pc;
}
}
}
}
function stepRare(rt,f,regs,u,dex,pc,op,a,lo,hi){
switch(op){
case 0x04:{if(regs[hi+1]!==WIDE_HIGH)fail(`Invalid wide high register v${hi+1}`);regs[lo]=wide(regs[hi]);regs[lo+1]=WIDE_HIGH;pc++;break;}
case 0x05:{const s=u[pc+1];if(regs[s+1]!==WIDE_HIGH)fail(`Invalid wide high register v${s+1}`);regs[a]=wide(regs[s]);regs[a+1]=WIDE_HIGH;pc+=2;break;}
case 0x06:{const d=u[pc+1],s=u[pc+2];if(regs[s+1]!==WIDE_HIGH)fail(`Invalid wide high register v${s+1}`);regs[d]=wide(regs[s]);regs[d+1]=WIDE_HIGH;pc+=3;break;}
case 0x16:regs[a]=BigInt((u[pc+1]<<16)>>16);regs[a+1]=WIDE_HIGH;pc+=2;break;
case 0x17:regs[a]=BigInt(u[pc+1]|(u[pc+2]<<16));regs[a+1]=WIDE_HIGH;pc+=3;break;
case 0x18:regs[a]=BigInt.asIntN(64,BigInt(u[pc+1])|BigInt(u[pc+2])<<16n|BigInt(u[pc+3])<<32n|BigInt(u[pc+4])<<48n);regs[a+1]=WIDE_HIGH;pc+=5;break;
case 0x19:regs[a]=BigInt.asIntN(64,BigInt(u[pc+1])<<48n);regs[a+1]=WIDE_HIGH;pc+=2;break;
case 0x1c:{const type=dex.typeAt(u[pc+1]);if(!type)fail('Invalid class type');if(!rt.classes.has(type))rt.assertResolvable(type);regs[a]=rt.classObject(type);pc+=2;break;}
case 0x24:case 0x25:{
const type=dex.typeAt(u[pc+1]);if(!type?.startsWith('[')||['J','D'].includes(type.slice(1)))fail('Invalid filled-new-array type');
const registers=invokeRegisters(u,pc,regs,op,a,lo,hi);rt.bytecodeAlloc=true;let value;try{value=rt.newArray(type,registers.length);}finally{rt.bytecodeAlloc=false;}const array=rt.object(value);
for(let i=0;i<registers.length;i++){const entry=regs[registers[i]];rt.checkArrayValue(array,entry);array.cells[i]=narrow(entry,type.slice(1));}
f.result=value;pc+=3;break;
}
case 0x26:{
const array=rt.vmArray(regs[a]),payload=pc+(u[pc+1]|(u[pc+2]<<16)),tag=u[payload],width=u[payload+1];
const size=u[payload+2]+u[payload+3]*65536;
const expected={Z:1,B:1,C:2,S:2,I:4,F:4,J:8,D:8}[array.type.slice(1)];
if(tag!==0x0300||!expected||size>array.cells.length||width!==expected||payload+4+Math.ceil(size*width/2)>f.code.units)fail('Malformed fill-array-data payload');
const cells=array.cells,bytes=new Uint8Array(u.buffer,u.byteOffset+(payload+4)*2,size*width);
if(ArrayBuffer.isView(cells))new Uint8Array(cells.buffer,cells.byteOffset,cells.byteLength).set(bytes);
else{const type=array.type.slice(1),view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);for(let i=0;i<size;i++)cells[i]=narrow(width===1?view.getInt8(i):width===2?view.getUint16(i*2,true):width===4?view.getInt32(i*4,true):view.getBigInt64(i*8,true),type);}
pc+=3;break;
}
case 0x2b:case 0x2c:{
const value=int(regs[a]),payload=pc+(u[pc+1]|(u[pc+2]<<16)),expected=op===0x2b?0x0100:0x0200;
if(u[payload]!==expected)fail('Malformed switch payload');
const size=u[payload+1];if(size>65535)fail('Switch size exceeds limit');
let target=null;
if(op===0x2b){const index=value-(u[payload+2]|(u[payload+3]<<16));if(index>=0&&index<size){const at=payload+4+index*2;target=u[at]|(u[at+1]<<16);}}
else{
let low=0,high=size-1;
while(low<=high){
const middle=(low+high)>>>1,keyAt=payload+2+middle*2,key=u[keyAt]|(u[keyAt+1]<<16);
if(key===value){const at=payload+2+size*2+middle*2;target=u[at]|(u[at+1]<<16);break;}
if(key<value)low=middle+1;else high=middle-1;
}
}
if(target===null)pc+=3;else{const t=pc+target;if(t<0||t>=f.code.units)fail('Branch target outside method');pc=t;}
break;
}
case 0x2d:case 0x2e:case 0x2f:case 0x30:case 0x31:{
const packed=u[pc+1],left=packed&255,right=packed>>8;
let x,y;
if(op===0x31){x=H.getWide(regs,left);y=H.getWide(regs,right);}
else if(op<=0x2e){x=floatNumber(regs[left]);y=floatNumber(regs[right]);}
else{x=doubleNumber(H.getWide(regs,left));y=doubleNumber(H.getWide(regs,right));}
regs[a]=Number.isNaN(x)||Number.isNaN(y)?(op===0x2e||op===0x30?1:-1):x<y?-1:x>y?1:0;pc+=2;break;
}
case 0x7b:regs[lo]=(-int(regs[hi]))|0;pc++;break;
case 0x7c:regs[lo]=~int(regs[hi]);pc++;break;
case 0x7d:H.putWide(regs,lo,-H.getWide(regs,hi));pc++;break;
case 0x7e:H.putWide(regs,lo,~H.getWide(regs,hi));pc++;break;
case 0x7f:regs[lo]=floatBits(-floatNumber(regs[hi]));pc++;break;
case 0x80:H.putWide(regs,lo,doubleBits(-doubleNumber(H.getWide(regs,hi))));pc++;break;
case 0x81:H.putWide(regs,lo,BigInt(int(regs[hi])));pc++;break;
case 0x82:regs[lo]=floatBits(int(regs[hi]));pc++;break;
case 0x83:H.putWide(regs,lo,doubleBits(int(regs[hi])));pc++;break;
case 0x84:regs[lo]=Number(BigInt.asIntN(32,H.getWide(regs,hi)));pc++;break;
case 0x85:regs[lo]=floatBits(Number(H.getWide(regs,hi)));pc++;break;
case 0x86:H.putWide(regs,lo,doubleBits(Number(H.getWide(regs,hi))));pc++;break;
case 0x87:regs[lo]=javaInt(floatNumber(regs[hi]));pc++;break;
case 0x88:H.putWide(regs,lo,javaLong(floatNumber(regs[hi])));pc++;break;
case 0x89:H.putWide(regs,lo,doubleBits(floatNumber(regs[hi])));pc++;break;
case 0x8a:regs[lo]=javaInt(doubleNumber(H.getWide(regs,hi)));pc++;break;
case 0x8b:H.putWide(regs,lo,javaLong(doubleNumber(H.getWide(regs,hi))));pc++;break;
case 0x8c:regs[lo]=floatBits(doubleNumber(H.getWide(regs,hi)));pc++;break;
case 0x8d:regs[lo]=signed8(int(regs[hi]));pc++;break;
case 0x8e:regs[lo]=int(regs[hi])&65535;pc++;break;
case 0x8f:regs[lo]=signed16(int(regs[hi]));pc++;break;
default:{
if(op>=0x90&&op<=0xcf){
const two=op>=0xb0,relative=op-(two?0xb0:0x90);
const group=relative<11?0:relative<22?1:relative<27?2:3;
const operation=relative-(group===0?0:group===1?11:group===2?22:27);
const packed=two?0:u[pc+1],destination=two?lo:a,left=two?lo:packed&255,right=two?hi:packed>>8;
const wideLeft=group===1||group===3,wideRight=group===3||(group===1&&operation<8);
const x=wideLeft?H.getWide(regs,left):regs[left],y=wideRight?H.getWide(regs,right):regs[right];
const value=numericBinary(group,operation,x,y);
if(wideLeft)H.putWide(regs,destination,value);else regs[destination]=value;
pc+=two?1:2;
}else if(op>=0xd0&&op<=0xd7){
const x=int(regs[hi]),y=(u[pc+1]<<16)>>16,operation=op-0xd0;
regs[lo]=operation===1?(y-x)|0:arithmetic(operation,x,y);pc+=2;
}else if(op>=0xd8&&op<=0xe2){
const packed=u[pc+1],x=int(regs[packed&255]),y=((packed>>8)<<24)>>24,operation=op-0xd8;
regs[a]=operation===1?(y-x)|0:arithmetic(operation,x,y);pc+=2;
}else fail(`Unsupported opcode 0x${op.toString(16).padStart(2,'0')}`);
}
}
return pc;
}
function probeWord(u,pc){return offset=>u[pc+(offset??0)];}
function monitorWait(rt,value){return new Blocked({ready:()=>rt.monitorFree(value),reason:'monitor',retry:true});}
function invokeRegisters(u,pc,regs,op,a,lo,hi){
if(op===0x24||op===0x6e||op===0x6f||op===0x70||op===0x71||op===0x72){
if(hi>5)fail('Invalid invoke register count');
const packed=u[pc+2];
if(hi===0)return[];
const list=[packed&15,(packed>>4)&15,(packed>>8)&15,(packed>>12)&15,lo];
return list.slice(0,hi);
}
const first=u[pc+2];if(first+a>regs.length)fail('Invalid invoke-range registers');
const out=new Array(a);for(let j=0;j<a;j++)out[j]=first+j;return out;
}

}, new URL("../interpreter.js?v=c69b9d5d6e0e", __base).href],
"native-inspector.js": [(__e, __r, __m) => {
__def(__e, { inspectELF: () => inspectELF });
const { APKError } = __r("apk-error.js");
const fail=message=>{throw new APKError(`ELF inspection: ${message}`);};
const ARCHITECTURES=new Map([[3,'x86'],[8,'mips'],[40,'arm'],[62,'x86_64'],[183,'aarch64'],[243,'riscv']]);
const bounded=(value,fallback,maximum)=>{
if(value===undefined)return fallback;
if(!Number.isSafeInteger(value)||value<0)fail('inspection limits must be nonnegative safe integers');
return Math.min(value,maximum);
};
function inspectELF(input,options={}){
const bytes=input instanceof Uint8Array?input:new Uint8Array(input);
const maxBytes=bounded(options.maxBytes,32*1024*1024,64*1024*1024);
if(bytes.length<52||bytes.length>maxBytes)fail(`invalid file size (limit ${maxBytes} bytes)`);
if(bytes[0]!==0x7f||bytes[1]!==69||bytes[2]!==76||bytes[3]!==70)fail('not an ELF file');
const bits=bytes[4]===1?32:bytes[4]===2?64:null;
if(!bits||![1,2].includes(bytes[5])||bytes[6]!==1)fail('unsupported ELF class, byte order or version');
const little=bytes[5]===1,view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
const check=(offset,size)=>{
if(!Number.isSafeInteger(offset)||!Number.isSafeInteger(size)||offset<0||size<0||offset>bytes.length-size)
fail(`file range ${offset}+${size} is outside ${bytes.length} bytes`);
};
const u16=p=>{check(p,2);return view.getUint16(p,little);};
const u32=p=>{check(p,4);return view.getUint32(p,little);};
const word=p=>{
if(bits===32)return u32(p);
check(p,8);
const n=view.getBigUint64(p,little);
if(n>BigInt(Number.MAX_SAFE_INTEGER))fail('ELF address exceeds safe integer range');
return Number(n);
};
const headerSize=bits===64?64:52;
check(0,headerSize);
const machine=u16(18),type=u16(16),warnings=[];
const result={format:'ELF',bits,endianness:little?'little':'big',machine,
architecture:ARCHITECTURES.get(machine)??`machine-${machine}`,type,
needed:[],soname:null,jniExports:[],jniOnLoad:false,dynamicSymbolsScanned:0,
exportCount:0,exportNames:[],importCount:0,importNames:[],
symbolInspectionComplete:false,executed:false,warnings};
const maxHeaders=bounded(options.maxHeaders,1024,4096);
const maxSections=bounded(options.maxSections,4096,8192);
const maxSymbols=bounded(options.maxSymbols,100000,250000);
const maxNames=bounded(options.maxNames,0,20000);
const maxJNIExports=bounded(options.maxJNIExports,1024,4096);
const maxStringBytes=bounded(options.maxStringBytes,8*1024*1024,16*1024*1024);
const loads=[];
let dynamic=null;
const phoff=word(bits===64?32:28),phsize=u16(bits===64?54:42),phnum=u16(bits===64?56:44);
if(phnum>maxHeaders)fail('program-header count exceeds inspection limit');
if(phnum&&phsize<(bits===64?56:32))fail('invalid program-header size');
check(phoff,phnum*phsize);
for(let i=0;i<phnum;i++){
const p=phoff+i*phsize,kind=u32(p);
const offset=word(p+(bits===64?8:4)),address=word(p+(bits===64?16:8));
const size=word(p+(bits===64?32:16));
check(offset,size);
if(kind===1)loads.push({offset,address,size});
if(kind===2)dynamic={offset,size};
}
const atAddress=(address,length=1)=>{
const segment=loads.find(s=>address>=s.address&&address-s.address<=s.size-length);
if(!segment)fail(`unmapped ELF virtual address ${address}`);
return segment.offset+address-segment.address;
};
const text=(offset,limit)=>{
check(offset,limit);
let end=offset;
const cap=Math.min(offset+limit,offset+4096);
while(end<cap&&bytes[end])end++;
if(end===cap)fail('unterminated/excessive ELF string');
return new TextDecoder().decode(bytes.subarray(offset,end));
};
const tags=new Map(),neededOffsets=[];
if(dynamic){
const width=bits===64?16:8;
const count=Math.floor(dynamic.size/width);
if(count>8192)fail('dynamic entry count exceeds inspection limit');
for(let i=0;i<count;i++){
const p=dynamic.offset+i*width,tag=word(p),value=word(p+width/2);
if(!tag)break;
if(tag===1){if(neededOffsets.length>=256)fail('DT_NEEDED count exceeds limit');neededOffsets.push(value);}
else tags.set(tag,value);
}
if(tags.has(5)&&tags.has(10)){
const size=tags.get(10);
if(size>maxStringBytes)fail('dynamic string table exceeds limit');
const start=atAddress(tags.get(5),size);
const dynamicText=index=>{if(index>=size)fail('invalid dynamic string offset');return text(start+index,size-index);};
result.needed=neededOffsets.map(dynamicText);
if(tags.has(14))result.soname=dynamicText(tags.get(14));
}else if(neededOffsets.length)warnings.push('DT_NEEDED strings could not be resolved.');
}
const shoff=word(bits===64?40:32),shsize=u16(bits===64?58:46),shnum=u16(bits===64?60:48);
const sections=[];
if(shnum&&shnum<=maxSections){
if(shsize<(bits===64?64:40))fail('invalid section-header size');
check(shoff,shnum*shsize);
for(let i=0;i<shnum;i++){
const p=shoff+i*shsize;
sections.push({type:u32(p+4),offset:word(p+(bits===64?24:16)),
size:word(p+(bits===64?32:20)),link:u32(p+(bits===64?40:24)),
width:word(p+(bits===64?56:36))});
}
}else if(shnum)warnings.push('Section count exceeds limit; dynamic symbol inspection skipped.');
const symbolTables=[];
for(const section of sections.filter(s=>s.type===11)){
const strings=sections[section.link];
if(!strings||strings.type!==3||strings.size>maxStringBytes)fail('invalid/oversize dynamic symbol string table');
check(strings.offset,strings.size);check(section.offset,section.size);
symbolTables.push({...section,strings});
}
if(!symbolTables.length&&tags.has(6)&&tags.has(5)&&tags.has(10)){
let count=null;
if(tags.has(4))count=u32(atAddress(tags.get(4),8)+4);
else if(tags.has(0x6ffffef5)){
const hash=atAddress(tags.get(0x6ffffef5),16),buckets=u32(hash),firstSymbol=u32(hash+4),bloomWords=u32(hash+8);
if(buckets>250000||bloomWords>131072||firstSymbol>250000)fail('GNU hash header exceeds bounds');
const bucketOffset=hash+16+bloomWords*(bits/8);
check(bucketOffset,buckets*4);
let last=0;
for(let i=0;i<buckets;i++)last=Math.max(last,u32(bucketOffset+i*4));
if(last>250000)fail('GNU hash symbol index exceeds bounds');
if(!buckets||!last)count=firstSymbol;
else{
const chains=bucketOffset+buckets*4;
let scanned=0;
while(true){
if(last<firstSymbol||scanned++>=maxSymbols)fail('GNU hash chain exceeds bounded scan');
const value=u32(chains+(last-firstSymbol)*4);
last++;
if(value&1){count=last;break;}
}
}
}
const width=tags.get(11)??(bits===64?24:16);
const size=tags.get(10);
if(size>maxStringBytes)fail('dynamic symbol strings exceed limit');
if(count!==null){
if(count>maxSymbols)warnings.push('Dynamic symbol scan reached its limit.');
const bounded=Math.min(count,maxSymbols);
symbolTables.push({offset:atAddress(tags.get(6),bounded*width),size:bounded*width,width,
strings:{offset:atAddress(tags.get(5),size),size}});
}
}
let exportedBytes=0;
for(const table of symbolTables){
if(table.width<(bits===64?24:16))fail('invalid dynamic symbol entry width');
const count=Math.floor(table.size/table.width);
for(let i=0;i<count;i++){
if(result.dynamicSymbolsScanned>=maxSymbols){warnings.push('Dynamic symbol scan reached its limit.');break;}
result.dynamicSymbolsScanned++;
const p=table.offset+i*table.width,name=u32(p),info=bytes[p+(bits===64?4:12)];
const defined=u16(p+(bits===64?6:14))!==0;
if(!defined&&name&&name<table.strings.size&&[1,2].includes(info>>4)&&[0,2].includes(info&15)){
result.importCount++;
if(result.importNames.length<maxNames)result.importNames.push(text(table.strings.offset+name,table.strings.size-name));
continue;
}
if(!defined||![1,2].includes(info>>4)||![0,2].includes(info&15)||!name)continue;
if(name>=table.strings.size)fail('invalid symbol name offset');
const value=text(table.strings.offset+name,table.strings.size-name);
result.exportCount++;
if(result.exportNames.length<maxNames)result.exportNames.push(value);
if(value==='JNI_OnLoad')result.jniOnLoad=true;
if(value.startsWith('Java_')||value==='JNI_OnLoad'||value==='JNI_OnUnload'){
exportedBytes+=value.length;
if(result.jniExports.length>=maxJNIExports||exportedBytes>1024*1024){warnings.push('JNI export names reached their limit.');break;}
result.jniExports.push(value);
}
}
}
result.symbolInspectionComplete=symbolTables.length>0&&!warnings.some(w=>/scan reached|export names/.test(w));
if(!symbolTables.length)warnings.push('No inspectable dynamic symbol table; JNI may also use dynamic registration.');
return result;
}

}, new URL("../native-inspector.js?v=c69b9d5d6e0e", __base).href],
"websocket-bridge.js": [(__e, __r, __m) => {
__def(__e, { WS_GUID: () => WS_GUID, OPCODE: () => OPCODE, MAX_MESSAGE: () => MAX_MESSAGE, sha1: () => sha1, acceptKey: () => acceptKey, encodeFrame: () => encodeFrame, closePayload: () => closePayload, FrameDecoder: () => FrameDecoder, websocketRequest: () => websocketRequest, openWebSocketSession: () => openWebSocketSession });

const { unsharedBytes } = __r("java-arrays.js");
const WS_GUID='258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const OPCODE={CONTINUATION:0x0,TEXT:0x1,BINARY:0x2,CLOSE:0x8,PING:0x9,PONG:0xA};
const MAX_MESSAGE=64*1024*1024;
const utf8=new TextEncoder(),utf8Decode=new TextDecoder('utf-8',{fatal:false});
function sha1(bytes){
const words=new Uint32Array(80),length=bytes.length,padded=new Uint8Array(((length+9+63)>>6)<<6);
padded.set(bytes);padded[length]=0x80;const view=new DataView(padded.buffer);view.setUint32(padded.length-4,length*8>>>0);view.setUint32(padded.length-8,Math.floor(length/0x20000000));
let h0=0x67452301,h1=0xEFCDAB89,h2=0x98BADCFE,h3=0x10325476,h4=0xC3D2E1F0;
for(let block=0;block<padded.length;block+=64){
for(let i=0;i<16;i++)words[i]=view.getUint32(block+i*4);
for(let i=16;i<80;i++){const x=words[i-3]^words[i-8]^words[i-14]^words[i-16];words[i]=(x<<1)|(x>>>31);}
let a=h0,b=h1,c=h2,d=h3,e=h4;
for(let i=0;i<80;i++){
const f=i<20?(b&c)|(~b&d):i<40?b^c^d:i<60?(b&c)|(b&d)|(c&d):b^c^d,k=i<20?0x5A827999:i<40?0x6ED9EBA1:i<60?0x8F1BBCDC:0xCA62C1D6;
const t=(((a<<5)|(a>>>27))+f+e+k+words[i])>>>0;e=d;d=c;c=(b<<30)|(b>>>2);b=a;a=t;
}
h0=(h0+a)>>>0;h1=(h1+b)>>>0;h2=(h2+c)>>>0;h3=(h3+d)>>>0;h4=(h4+e)>>>0;
}
const out=new Uint8Array(20),outView=new DataView(out.buffer);[h0,h1,h2,h3,h4].forEach((h,i)=>outView.setUint32(i*4,h));return out;
}
const base64=bytes=>{let text='';for(const b of bytes)text+=String.fromCharCode(b);return btoa(text);};
const acceptKey=key=>base64(sha1(utf8.encode(String(key).trim()+WS_GUID)));
function encodeFrame(opcode,payload,fin=true){
const data=payload instanceof Uint8Array?payload:utf8.encode(String(payload??'')),n=data.length;
const head=n<126?2:n<65536?4:10,out=new Uint8Array(head+n),view=new DataView(out.buffer);
out[0]=(fin?0x80:0)|opcode;
if(n<126)out[1]=n;else if(n<65536){out[1]=126;view.setUint16(2,n);}else{out[1]=127;view.setUint32(2,Math.floor(n/0x100000000));view.setUint32(6,n>>>0);}
out.set(data,head);return out;
}
function closePayload(code,reason=''){if(!code)return new Uint8Array(0);const text=utf8.encode(reason).subarray(0,123),out=new Uint8Array(2+text.length);out[0]=code>>8;out[1]=code&255;out.set(text,2);return out;}
class FrameDecoder{
constructor(){this.buffer=new Uint8Array(0);this.fragments=null;this.fragmentOpcode=0;this.fragmentBytes=0;}
push(bytes){
const joined=new Uint8Array(this.buffer.length+bytes.length);joined.set(this.buffer);joined.set(bytes,this.buffer.length);this.buffer=joined;
const out=[];
for(;;){
const b=this.buffer;if(b.length<2)break;
const fin=(b[0]&0x80)!==0,rsv=b[0]&0x70,opcode=b[0]&0x0f,masked=(b[1]&0x80)!==0;let length=b[1]&0x7f,at=2;
if(rsv)throw new Error(`WebSocket frame with reserved bits ${rsv>>4} (an extension the lab does not negotiate)`);
if(length===126){if(b.length<4)break;length=(b[2]<<8)|b[3];at=4;}
else if(length===127){if(b.length<10)break;const view=new DataView(b.buffer,b.byteOffset);length=view.getUint32(2)*0x100000000+view.getUint32(6);at=10;}
if(length>MAX_MESSAGE)throw new Error(`WebSocket frame of ${length} bytes is over the lab's ${MAX_MESSAGE}-byte limit`);
const maskAt=at;if(masked)at+=4;if(b.length<at+length)break;
const payload=b.slice(at,at+length);if(masked)for(let i=0;i<length;i++)payload[i]^=b[maskAt+(i&3)];
this.buffer=b.subarray(at+length);
if(opcode>=0x8){if(!fin||length>125)throw new Error('A fragmented or oversized WebSocket control frame');out.push({opcode,payload});continue;}
if(opcode===OPCODE.CONTINUATION){if(!this.fragments)throw new Error('A WebSocket continuation frame without a message to continue');this.fragments.push(payload);this.fragmentBytes+=length;}
else{if(this.fragments)throw new Error('A new WebSocket message started before the previous one ended');this.fragments=[payload];this.fragmentOpcode=opcode;this.fragmentBytes=length;}
if(this.fragmentBytes>MAX_MESSAGE)throw new Error(`WebSocket message over the lab's ${MAX_MESSAGE}-byte limit`);
if(fin){
const parts=this.fragments,whole=new Uint8Array(this.fragmentBytes);let offset=0;for(const part of parts){whole.set(part,offset);offset+=part.length;}
out.push({opcode:this.fragmentOpcode,payload:whole});this.fragments=null;this.fragmentBytes=0;
}
}
return out;
}
}
function websocketRequest(request){
const get=name=>request.headers.find(([key])=>key.toLowerCase()===name)?.[1]??null;
const upgrade=get('upgrade'),connection=get('connection')??'';
if(!upgrade||upgrade.toLowerCase()!=='websocket'||!/\bupgrade\b/i.test(connection)||request.method!=='GET')return null;
const key=get('sec-websocket-key');if(!key)return null;
const protocols=(get('sec-websocket-protocol')??'').split(',').map(p=>p.trim()).filter(Boolean);
return{key,protocols,extensions:get('sec-websocket-extensions'),version:get('sec-websocket-version')};
}
function openWebSocketSession({url,protocols=[],create=(u,p)=>new globalThis.WebSocket(u,p),signal=()=>{},onLog=()=>{}}){
const session={open:false,error:null,closed:false,closeSent:false,queue:[],queued:0,protocol:'',socket:null,messagesIn:0,messagesOut:0,bytesIn:0,bytesOut:0};
const push=bytes=>{session.queue.push(bytes);session.queued+=bytes.length;signal();};
let socket;
try{socket=create(url,protocols.length?protocols:undefined);}
catch(error){session.error={type:'Ljava/net/ConnectException;',message:`failed to connect to ${url}: ${error?.message??error}`};return session;}
session.socket=socket;socket.binaryType='arraybuffer';
socket.onopen=()=>{session.open=true;session.protocol=socket.protocol??'';onLog('open');signal();};
socket.onmessage=event=>{
const data=event.data,bytes=typeof data==='string'?utf8.encode(data):new Uint8Array(data);
session.messagesIn++;session.bytesIn+=bytes.length;push(encodeFrame(typeof data==='string'?OPCODE.TEXT:OPCODE.BINARY,bytes));
};
socket.onerror=()=>{if(!session.open&&!session.error){session.error={type:'Ljava/net/ConnectException;',message:`failed to connect to ${url} (the WebSocket handshake did not complete)`};signal();}};
socket.onclose=event=>{
if(!session.open&&!session.error)session.error={type:'Ljava/net/ConnectException;',message:`failed to connect to ${url} (closed with ${event.code})`};
else if(session.open&&!session.closed)push(encodeFrame(OPCODE.CLOSE,closePayload(event.code===1005?0:event.code,event.reason??'')));
session.closed=true;onLog('closed',event.code);signal();
};
session.send=(opcode,payload)=>{
if(session.closeSent||session.closed)return;
session.messagesOut++;session.bytesOut+=payload.length;
socket.send(opcode===OPCODE.TEXT?utf8Decode.decode(unsharedBytes(payload)):unsharedBytes(payload));
};
session.close=(code,reason)=>{if(session.closeSent)return;session.closeSent=true;try{socket.close(code&&code!==1005&&code!==1006?code:1000,reason);}catch{try{socket.close();}catch{}}};
session.dispose=()=>{session.closed=true;try{if(socket.readyState<2)socket.close(1001);}catch{}};
return session;
}

}, new URL("../websocket-bridge.js?v=c69b9d5d6e0e", __base).href],
"apk-error.js": [(__e, __r, __m) => {
__def(__e, { APKError: () => APKError });

class APKError extends Error{
constructor(message,details=null){super(message);this.name='APKError';if(details)this.details=details;}
}

}, new URL("../apk-error.js?v=c69b9d5d6e0e", __base).href],
"time-breakdown.js": [(__e, __r, __m) => {
__def(__e, { clockNow: () => clockNow, BUCKET: () => BUCKET, BUCKET_COUNT: () => BUCKET_COUNT, BUCKET_KEYS: () => BUCKET_KEYS, inBucket: () => inBucket, bucketsText: () => bucketsText, TIME_SAMPLE_CROSSINGS: () => TIME_SAMPLE_CROSSINGS, overheadNow: () => overheadNow, measurementOverhead: () => measurementOverhead, TimeBreakdown: () => TimeBreakdown, timeReport: () => timeReport, createLoadTiming: () => createLoadTiming, loadTimingText: () => loadTimingText });

const clockNow=globalThis.performance.now.bind(globalThis.performance);
const BUCKET={CORE:0,INTERP:0,HOST:1,DECODE:2,COMPILE:3,INIT:4,GC:5,GLUE:6,SCAN:7,RASTER:8,SNAPSHOT:9,OTHER:10,IDLE:11,NATIVE:12};
const BUCKET_COUNT=13;
const BUCKET_KEYS=['core','host','decode','compile','init','gc','glue','scan','raster','snapshot','other','idle','native'];
const WORDS=[[[BUCKET.CORE],'the Java interpreter (WebAssembly core)'],[[BUCKET.GLUE],'bridge glue (JavaScript between the core and the hosts)'],[[BUCKET.HOST],'host code (Android classes in JavaScript)'],[[BUCKET.NATIVE],'native code (JNI: ARM64 interpreter, WebAssembly libraries)'],
[[BUCKET.DECODE,BUCKET.COMPILE,BUCKET.INIT],'first-time work (method preparation, compilation, class initialization)'],[[BUCKET.GC],'the core collector'],[[BUCKET.SCAN],'the collector\'s JavaScript scan'],
[[BUCKET.RASTER],'raster'],[[BUCKET.SNAPSHOT],'snapshot and transport to the page'],[[BUCKET.OTHER],'other Worker JavaScript']];
function inBucket(tb,bucket,body){if(!tb)return body();const previous=tb.enter(bucket);try{return body();}finally{tb.leave(previous);}}
function bucketsText(ms,label='Worker time',extra=[]){
let busy=0;for(let b=0;b<BUCKET_COUNT;b++)if(b!==BUCKET.IDLE)busy+=ms[b]??0;
for(const[value]of extra)busy+=value;
const idle=ms[BUCKET.IDLE]??0,parts=[...WORDS.map(([list,words])=>[list.reduce((total,b)=>total+(ms[b]??0),0),words]),...extra].filter(([value])=>value>=1).sort((a,b)=>b[0]-a[0])
.map(([value,words])=>`${words} ${Math.round(100*value/Math.max(1,busy))}% (${Math.round(value)} ms)`);
return`${label}: ${Math.round(busy)} ms busy${idle>=1?`, ${Math.round(idle)} ms idle (not counted)`:''}: ${parts.join(', ')||'nothing measured'}`;
}
const LEARN_CALLS=4;
const TIME_SAMPLE_CROSSINGS=32;
let overhead=null;
const ESTIMATE={glue:0.0002,host:0.0001,clockMs:0.00005,resolutionMs:0.1,slowMs:0.3,calibrated:false};
const overheadNow=()=>overhead!==null&&overhead.calibrated?overhead:ESTIMATE;
function measurementOverhead(){
if(overhead!==null&&overhead.calibrated===true)return overhead;
overhead={glue:0,host:0,calibrated:false};
const tb=new TimeBreakdown();tb.precise=true;tb.cur=BUCKET.CORE;let sink=0;
const holders=Array.from({length:128},()=>({})),keys=Array.from({length:128},(_,i)=>`Lcalibration/Site${i};->call${i}()V`);
const empty=()=>{sink++;};
const full=n=>{
for(let i=0;i<n;i++){
const holder=holders[i&127],t0=clockNow();tb.charge(t0);tb.sampling=true;
const previous=tb.callBegin(holder,keys[i&127]),startedAt=tb.last,runs=tb.runs;empty();tb.callEnd(holder,previous,startedAt,runs);tb.sampling=false;
const t1=clockNow();tb.charge(t1);tb.settleDeferred();
}
};
let n=1000;for(;n<1<<22;n*=2){const t0=clockNow();full(n);if(clockNow()-t0>=0.8)break;}
const time=(count,fn)=>{const t0=clockNow();fn(count);return(clockNow()-t0)/count;};
const median=values=>values.sort((x,y)=>x-y)[values.length>>1],runs=[[],[],[],[]];
for(let rep=0;rep<3;rep++){
runs[0].push(time(n*4,count=>{for(let i=0;i<count;i++){holders[i&127];empty();}}));
runs[1].push(time(n*4,count=>{for(let i=0;i<count;i++)sink+=clockNow()>0?1:0;}));
tb.nonCore=0;runs[2].push(time(n,full));runs[3].push(tb.nonCore/n);
}
const bare=median(runs[0]),now=median(runs[1]),withSpan=median(runs[2]),span=median(runs[3]);
const glue=Math.max(0,withSpan-bare-now-span),host=Math.max(0,span);
void sink;
let resolution=Infinity;
for(let i=0;i<6;i++){const a=clockNow();let b=a;for(let spin=0;b===a&&spin<2e6;spin++)b=clockNow();if(b>a&&b-a<resolution)resolution=b-a;}
const step=Number.isFinite(resolution)?resolution:0;
return overhead={glue,host,clockMs:now,resolutionMs:step,slowMs:Math.max(0.05,3*step),calibrated:true};
}
class TimeBreakdown{
constructor(base=BUCKET.CORE){this.base=base;this.precise=false;this.tracking=false;this.cur=base;this.depth=0;this.excl=new Float64Array(64);this.exclAt=new Float64Array(64);this.dOwn=0;this.crossings=0;this.timedCalls=0;this.countedCalls=0;this.nestCalls=0;this.slowCalls=0;this.lifeTimed=0;this.lifeCounted=0;this.glueSum=0;this.glueN=0;this.sampling=false;this.sampleTimed=false;this.glueHist=new Uint32Array(7);this.sampleHolder=null;this.dHolder=null;this.dPrevious=0;this.dRaw=0;this.pendingHolders=[];this.resolveCount=0;this.resolveUntimed=0;this.reset();}
reset(){
this.lifeMs??=new Float64Array(BUCKET_COUNT);this.lifeCounts??=new Float64Array(BUCKET_COUNT);if(this.pendingHolders.length)this.flushPending();
if(this.ms){this.charge(clockNow());const settled=this.derive(new Float64Array(this.ms));for(let i=0;i<BUCKET_COUNT;i++){this.lifeMs[i]+=settled[i];this.lifeCounts[i]+=this.counts[i];}}
this.lifeCrossings=(this.lifeCrossings??0)+this.crossings;this.crossings=0;this.lifeTimed+=this.timedCalls;this.lifeCounted+=this.countedCalls;this.timedCalls=0;this.countedCalls=0;
this.resolveCount=0;this.resolveUntimed=0;
this.ms=new Float64Array(BUCKET_COUNT);this.counts=new Float64Array(BUCKET_COUNT);this.last=this.startedAt=clockNow();this.nonCore=0;this.runs=0;this.threads=new Map();this.acc=this.accumulatorFor('main');this.host=new Map();this.event??=null;
}
accumulatorFor(name){let acc=this.threads.get(name);if(acc===undefined)this.threads.set(name,acc={name,ms:0,calls:0,hosts:new Map()});return acc;}
thread(name){if(this.pendingHolders.length)this.flushPending();this.charge(clockNow());this.acc=this.accumulatorFor(name);}
charge(now){const d=now-this.last;this.last=now;const cur=this.cur;this.ms[cur]+=d;this.excl[this.depth&63]+=d;if(cur===0)this.acc.ms+=d;else this.nonCore+=d;}
enter(bucket){const now=clockNow();this.charge(now);const previous=this.cur;this.cur=bucket;this.depth++;this.counts[bucket]++;if(bucket===0)this.runs++;return previous;}
leave(previous){this.charge(clockNow());this.cur=previous;this.depth--;}
resolveLeave(previous){
this.charge(clockNow());
const at=this.depth&63,own=this.excl[at]-this.exclAt[at];
this.cur=previous;this.depth--;
const pending=this.resolveUntimed;
if(pending>0){
this.resolveUntimed=0;
const cost=overheadNow(),ms=own-(cost.calibrated?cost.host:cost.clockMs);
const others=Math.max(-this.ms[BUCKET.DECODE],Math.min(pending*ms,Math.max(0,this.ms[previous])));
this.ms[BUCKET.DECODE]+=others;
this.ms[previous]-=others;
if(previous===0)this.acc.ms-=others;
}
}
setBase(bucket){const was=this.base;this.base=bucket;if(this.cur===was&&!this.tracking){this.charge(clockNow());this.cur=bucket;}}
taskBegin(kind,now){this.charge(now);this.tracking=true;this.cur=kind==='snapshot'?BUCKET.SNAPSHOT:this.base;}
taskEnd(now){this.charge(now);this.cur=BUCKET.IDLE;}
noteGlue(ms){this.glueSum+=ms;this.glueN++;const us=ms*1000;this.glueHist[us<0.25?0:us<0.5?1:us<1?2:us<2?3:us<5?4:us<20?5:6]++;}
derive(arr){
if(this.glueN>0&&this.crossings>0){const glue=Math.min(this.crossings*(this.glueSum/this.glueN),Math.max(0,arr[BUCKET.CORE]));arr[BUCKET.CORE]-=glue;arr[BUCKET.GLUE]+=glue;}
return arr;
}
cumulative(out){
const now=clockNow(),cur=new Float64Array(this.ms);cur[this.cur]+=now-this.last;this.derive(cur);
for(let i=0;i<BUCKET_COUNT;i++)out[i]=cur[i]+this.lifeMs[i];
return out;
}
callBegin(holder,key){
let timed=this.precise===true||holder.vmSlow===true||holder.vmNests===true;
if(!timed){const n=holder.vmCalls=(holder.vmCalls|0)+1;timed=n<=LEARN_CALLS||this.sampling===true||(n&31)===0;}
if(this.sampling===true&&timed){this.sampling=false;this.sampleTimed=true;this.sampleHolder=holder;}
if(holder.vmKey===undefined)holder.vmKey=key;
if(timed){++this.timedCalls;if(holder.vmSlow===true)++this.slowCalls;const previous=this.enter(BUCKET.HOST),at=this.depth&63;this.exclAt[at]=this.excl[at];return previous;}
this.counts[BUCKET.HOST]++;++this.countedCalls;holder.vmPending=(holder.vmPending|0)+1;holder.vmUntimed=(holder.vmUntimed|0)+1;
if(holder.vmListed!==true){holder.vmListed=true;this.pendingHolders.push(holder);}
return-1;
}
callEnd(holder,previous,startedAt,runs){
if(this.runs!==runs)holder.vmNests=true;
if(previous<0)return;
this.charge(clockNow());const at=this.depth&63,own=this.excl[at]-this.exclAt[at];this.cur=previous;this.depth--;
if(holder===this.sampleHolder&&this.dHolder===null){this.dHolder=holder;this.dPrevious=previous;this.dRaw=this.last-startedAt;this.dOwn=own;this.sampleHolder=null;return;}
this.settleCall(holder,previous,this.last-startedAt,own);
}
settleDeferred(){const holder=this.dHolder;this.dHolder=null;if(holder!==null)this.settleCall(holder,this.dPrevious,this.dRaw,this.dOwn);}
settleCall(holder,previous,raw,own){
const cost=overheadNow(),ms=own-cost.host,pending=holder.vmUntimed|0;holder.vmUntimed=0;
if(pending>0){
const others=Math.min(pending*ms,Math.max(0,this.ms[previous]));
this.ms[BUCKET.HOST]+=others;this.ms[previous]-=others;if(previous===0)this.acc.ms-=others;
this.hostCall(holder.vmKey,raw-cost.host+pending*ms);
}else this.hostCall(holder.vmKey,raw-cost.host);
if(holder.vmPending>0)this.flushHolder(holder);
if(ms>=cost.slowMs){holder.vmSlow=true;holder.vmFast=0;}else if(holder.vmSlow===true&&++holder.vmFast>=32)holder.vmSlow=false;
}
flushHolder(holder){
const n=holder.vmPending|0;holder.vmPending=0;if(!n)return;
const key=holder.vmKey;let entry=this.host.get(key);
if(entry===undefined){if(this.host.size<4000)this.host.set(key,entry={n:0,ms:0});}
if(entry!==undefined)entry.n+=n;
const acc=this.acc;acc.calls+=n;acc.hosts.set(key,(acc.hosts.get(key)??0)+n);
const event=this.event;if(event!==null&&acc.name==='main'){const own=event.host.get(key);if(own!==undefined)own.n+=n;else if(event.host.size<512)event.host.set(key,{n,ms:0});}
}
flushPending(){for(const holder of this.pendingHolders){this.flushHolder(holder);holder.vmListed=false;}this.pendingHolders.length=0;}
hostCall(key,ms){
const event=this.event;if(event!==null&&this.acc.name==='main'){const own=event.host.get(key);if(own===undefined){if(event.host.size<512)event.host.set(key,{n:1,ms});}else{own.n++;own.ms+=ms;}}
let entry=this.host.get(key);if(entry===undefined){if(this.host.size>=4000)return;this.host.set(key,entry={n:0,ms:0});}
entry.n++;entry.ms+=ms;
const acc=this.acc;acc.calls++;acc.hosts.set(key,(acc.hosts.get(key)??0)+1);
}
eventBegin(){const now=clockNow();this.charge(now);const event={parent:this.event,ms:Float64Array.from(this.ms),crossings:this.crossings,host:new Map()};this.event=event;return event;}
eventEnd(event){
const now=clockNow();this.charge(now);this.event=event.parent??null;
if(this.pendingHolders.length)this.flushPending();
const delta=new Float64Array(BUCKET_COUNT);for(let i=0;i<BUCKET_COUNT;i++)delta[i]=this.ms[i]-event.ms[i];
if(this.glueN>0){const glue=Math.min(Math.max(0,this.crossings-event.crossings)*(this.glueSum/this.glueN),Math.max(0,delta[BUCKET.CORE]));delta[BUCKET.CORE]-=glue;delta[BUCKET.GLUE]+=glue;}
const short=key=>String(key).replace(/^L/,'').replace(/;->/,'.').replace(/\(.*$/,'');
return{buckets:WORDS.map(([list,words])=>[words,Math.round(list.reduce((total,b)=>total+delta[b],0))]).filter(row=>row[1]>0),
hosts:[...event.host].sort((a,b)=>b[1].ms-a[1].ms||b[1].n-a[1].n).slice(0,6).map(([key,v])=>[short(key),v.n,Math.round(v.ms)])};
}
eventDrop(event){this.event=event.parent??null;}
snapshot(full=true){
if(this.pendingHolders.length)this.flushPending();
const copy=new Float64Array(this.ms),now=clockNow();copy[this.cur]+=now-this.last;this.derive(copy);
if(!full)return{pollers:[],hostByCount:[],hostByTime:[],ms:Array.from(copy,v=>Math.round(v)),counts:Array.from(this.counts,v=>Math.round(v)),threads:[]};
const threads=[...this.threads].map(([name,acc])=>[name,acc.ms]).sort((a,b)=>b[1]-a[1]).slice(0,6);
if(threads.length){const live=this.acc;for(const row of threads)if(this.threads.get(row[0])===live&&this.cur===0)row[1]+=now-this.last;}
const short=key=>String(key).replace(/^L/,'').replace(/;->/,'.').replace(/\(.*$/,'');
const hostRows=[...this.host];const top=(field)=>hostRows.sort((a,b)=>b[1][field]-a[1][field]).slice(0,5).map(([key,v])=>[short(key),v.n,Math.round(v.ms)]);
const seconds=Math.max(0.05,(now-this.startedAt)/1000),pollers=[];
for(const acc of this.threads.values()){
if(acc.calls/seconds<50000)continue;
const rows=[...acc.hosts].sort((a,b)=>b[1]-a[1]),two=rows.slice(0,2);if(two.reduce((sum,row)=>sum+row[1],0)<acc.calls*0.9)continue;
pollers.push({thread:acc.name,perSecond:Math.round(acc.calls/seconds),calls:two.map(([key,n])=>[short(key),n])});
}
return{pollers,hostByCount:top('n'),hostByTime:top('ms'),ms:Array.from(copy,v=>Math.round(v)),counts:Array.from(this.counts,v=>Math.round(v)),threads:threads.map(([name,ms])=>[name,Math.round(ms)])};
}
static details(snapshot){
if(!snapshot)return'';
return`${(snapshot.pollers??[]).map(p=>`; thread ${p.thread} is polling (${p.perSecond} host calls/s): ${p.calls.map(([key,n])=>`${key} ${n}×`).join(', ')}`).join('')}; core time by thread: ${snapshot.threads.map(([name,ms])=>`${name} ${ms} ms`).join(', ')||'-'}; most frequent host calls: ${(snapshot.hostByCount??[]).map(([key,n,ms])=>`${key} ${n}× (${ms} ms)`).join(', ')||'-'}; slowest (inclusive time): ${(snapshot.hostByTime??[]).map(([key,n,ms])=>`${key} ${ms} ms (${n}×)`).join(', ')||'-'}`.replace(/^; /,'');
}
static text(snapshot){
if(!snapshot)return'';
return`${bucketsText(snapshot.ms)}; ${TimeBreakdown.details(snapshot)}`;
}
}
function timeReport(tb){
const totals=tb?.cumulative?tb.cumulative(new Float64Array(BUCKET_COUNT)):null,cost=tb?measurementOverhead():null;
return{keys:BUCKET_KEYS,ms:totals?Array.from(totals):null,counts:tb?.counts?Array.from(tb.counts,(v,i)=>v+(tb.lifeCounts?.[i]??0)):null,
crossings:tb?{total:(tb.lifeCrossings??0)+tb.crossings,timedCalls:tb.lifeTimed+tb.timedCalls,countedCalls:tb.lifeCounted+tb.countedCalls,nestCalls:tb.nestCalls,slowCalls:tb.slowCalls,glueSamples:tb.glueN,
glueMeanUs:tb.glueN?Math.round(1e6*tb.glueSum/tb.glueN)/1000:null,glueHistogramUs:tb.glueHist?Array.from(tb.glueHist):null,clockResolutionUs:Math.round(cost.resolutionMs*1e5)/100,
overheadUs:Object.fromEntries(Object.entries(cost).filter(([,v])=>typeof v==='number').map(([k,v])=>[k,Math.round(v*1e6)/1000]))}:null};
}
function createLoadTiming(now=()=>performance.now()){
const started=now(),phases=new Map();let current='start',last=started;
const close=()=>{const at=now();phases.set(current,(phases.get(current)??0)+(at-last));last=at;};
return{
mark(phase){close();current=typeof phase==='string'&&phase?phase.slice(0,40):'other';},
finish(){close();return{totalMs:Math.round(last-started),phases:[...phases].map(([phase,ms])=>[phase,Math.round(ms)]).filter(row=>row[1]>0).sort((a,b)=>b[1]-a[1]).slice(0,16)};},
};
}
const loadTimingText=timing=>timing?`APK load: ${timing.totalMs} ms (${timing.phases.slice(0,8).map(([phase,ms])=>`${phase} ${ms} ms`).join(', ')})`:'';

}, new URL("../time-breakdown.js?v=c69b9d5d6e0e", __base).href],
"scheduler.js": [(__e, __r, __m) => {
__def(__e, { Blocked: () => Blocked, defineWaitKind: () => defineWaitKind, waitKindDefined: () => waitKindDefined, waitFromData: () => waitFromData, describeWait: () => describeWait, deadlineData: () => deadlineData, javaId: () => javaId, javaRef: () => javaRef, VMThread: () => VMThread, QUANTUM: () => QUANTUM, Scheduler: () => Scheduler });
const { APKError } = __r("apk-error.js");
class Blocked{
constructor({ready,deadline=Infinity,finish=()=>undefined,reason='blocked',retry=false,interruptible=false,roots=[],blocker=null,io=false,wait=null}){this.roots=roots;this.blocker=blocker;this.ready=ready;this.deadline=deadline;this.finish=finish;this.reason=reason;this.retry=retry;this.interruptible=interruptible;this.io=io;this.wait=wait;}
}
const WAIT_KINDS=new Map();
function defineWaitKind(kind,make){WAIT_KINDS.set(kind,make);}
const waitKindDefined=kind=>WAIT_KINDS.has(kind);
function waitFromData(runtime,thread,data){
const make=WAIT_KINDS.get(data?.kind);
if(make===undefined)throw new APKError(`A wait of kind ${data?.kind??'(none)'} cannot be made from data: no host declared that kind`,{kind:'wait-kind'});
const options=make(runtime,thread,data),blocked=new Blocked({...options,deadline:data.deadline===null||data.deadline===undefined?Infinity:data.deadline,reason:data.reason,wait:data});
if(options.holder)blocked.holder=options.holder;
if(options.what)blocked.what=options.what;
return blocked;
}
const describeWait=blocked=>(blocked?.wait&&WAIT_KINDS.has(blocked.wait.kind)?blocked.wait:null);
const deadlineData=deadline=>(deadline===Infinity?null:deadline);
const javaId=ref=>(ref===null||ref===undefined?null:ref.ref);
function javaRef(runtime,id){
if(id===null||id===undefined)return null;
const handles=runtime.wasm?.handles;
if(handles){const address=handles.addressOf(id);if(!address)throw new APKError(`A wait names Java object ${id}, which is no longer alive`,{kind:'wait-kind'});return handles.handleOf(address);}
return{ref:id};
}
let nextThreadId=2;
class VMThread{
constructor(name=`Thread-${nextThreadId}`,javaObject=null,id=BigInt(nextThreadId++)){
this.id=id;this.name=name;this.javaObject=javaObject;this.frames=[];this.state='new';
this.blocked=null;this.blockKind='site';this.nestedDepth=0;this.nestedBlock=false;this.driver=null;this.lastOutcome=null;this.began=false;this.daemon=false;this.priority=5;
this.coreQuantum=0;this.coreQuantumSize=0;this.coreQuantumAt=0;
this.interrupted=false;this.permit=false;this.waitingOn=null;this.finished=false;this.started=false;this.handler=null;this.target=null;
this.contextLoader=undefined;this.idleParks=0;this.blocker=null;this.uncaught=null;
this.boostAt=0;this.boostUsed=0;this.boostSize=0;
}
}
const QUANTUM=20000;
const IO_BOOST_WALL_FACTOR=8;
const IO_BOOST_SHARE=4;
const EVENT_GRACE_MS=50;
const QUIET_IDLE_LIMIT=50000;
const MAIN_NESTED_SKIP_LIMIT_MS=10*60*1000;
class Scheduler{
constructor(rt){this.rt=rt;this.threads=[];this.main=null;this.cursor=0;this.parkedServing=0;this.waitingNested=new Set();this.stats={idles:0,skippedMs:0,events:0,wakeups:0,rounds:0,boosts:0};this.quietIdles=0;this.fairTick=0;this.eventTotal=0;this.lastSteps=0;this.starved=false;this.dueSince=0;this.ioBoostMs=0;this.boosted=[];this.boostTurn=0;this.suspendedMain=null;this.held=null;}
get clock(){return this.rt.platform.clock;}
mainThread(){
if(!this.main){this.main=new VMThread('main',null,1n);this.main.state='runnable';this.main.started=true;this.threads.push(this.main);this.rt.thread=this.main;}
return this.main;
}
beginEvent(rt){if(rt.steps===0&&!this._batchDepth){rt.profile.reset();rt.eventWallStart=performance.now();this.eventTotal=0;this.lastSteps=0;for(let i=0;i<this.threads.length;i++)this.threads[i].budget=0;}}
switching(rt,previous,next){
rt.tb?.thread(next?.name??'main');
const steps=rt.steps;if(steps>(rt.peakThreadSteps??0))rt.peakThreadSteps=steps;
this.eventTotal+=steps>=this.lastSteps?steps-this.lastSteps:steps;
if(previous)previous.budget=previous.state==='runnable'?steps:0;
this.stats.rounds++;
if(this.eventTotal>(rt.peakEventTotal??0))rt.peakEventTotal=this.eventTotal;
if(this.eventTotal>rt.maxEventInstructions)rt.budgetExceeded(`Instruction budget (${rt.maxEventInstructions} across all threads of one event) exceeded; threads: ${this.describe()}`,{kind:'event-instruction-budget'});
rt.steps=this.lastSteps=next.budget??0;
}
add(thread){if(!this.threads.includes(thread))this.threads.push(thread);}
start(thread,driver){thread.driver=driver;thread.started=true;thread.state='runnable';this.add(thread);this.rt.multiThreaded=true;}
terminate(thread){
thread.state='terminated';thread.finished=true;thread.blocked=null;
thread.interrupted=false;
this.threads=this.threads.filter(candidate=>candidate!==thread);
if(this.lastPicked===thread)this.lastPicked=null;
if(this.cursor>=this.threads.length)this.cursor=0;
if(this.rt.monitors)for(const[id,monitor]of this.rt.monitors)if(monitor.owner===thread)this.rt.monitors.delete(id);
const ref=thread.javaObject;
if(ref!==undefined&&ref!==null){const waiters=this.rt.heap.get(ref.ref??ref)?.waiters;if(waiters)for(const waiter of waiters)waiter.notified=true;}
}
dropAbandonedWait(thread,failure){
if(thread.blocked===null&&!thread.coreWait)return false;
const reason=thread.blocked?.reason??'a wait of the core',why=` (${failure?.details?.kind??failure?.name??'error'})`;
this.rt.record(`SCHEDULER ${thread.name}: its wait (${reason}) ended with the run it was in, which stopped${why}; the thread no longer waits`);
thread.blocked=null;thread.state='runnable';thread.timedOut=false;thread.blockKind='site';if(thread.coreWait)thread.coreWait=null;
return true;
}
wake(){
const now=this.clock.now();let earliest=Infinity;
for(const thread of this.threads){
if(thread.state!=='blocked')continue;
const blocked=thread.blocked;
const monitor=this.rt.monitor,stats=this.stats;
if(thread.interrupted&&blocked.interruptible){thread.timedOut=false;thread.state='runnable';stats.wakeups++;monitor?.noteWake(thread,blocked,0);this.noteWake(thread,false);continue;}
if(blocked.ready()){thread.timedOut=false;thread.state='runnable';stats.wakeups++;monitor?.noteWake(thread,blocked,1);this.noteWake(thread,blocked.io);}
else if(blocked.deadline<=now){thread.timedOut=true;thread.state='runnable';stats.wakeups++;monitor?.noteWake(thread,blocked,2);this.noteWake(thread,false);}
else if(blocked.deadline<earliest)earliest=blocked.deadline;
}
return earliest;
}
noteWake(thread,io){
if(this.ioBoostMs<=0){if(thread.boostAt)thread.boostAt=0;return;}
if(!io){if(thread.boostAt){thread.boostAt=0;this.boosted=this.boosted.filter(other=>other!==thread);}return;}
if(!thread.boostAt)this.boosted.push(thread);
let size=0;if(typeof io==='function'){try{size=Number(io())||0;}catch{size=0;}}
thread.boostAt=performance.now();thread.boostUsed=0;thread.boostSize=size;this.stats.boosts++;
}
charge(thread,ms){if(thread?.boostAt&&ms>0)thread.boostUsed=(thread.boostUsed??0)+ms;}
boostHead(owner){
if(!this.boosted.length)return null;
const now=performance.now(),budget=this.ioBoostMs;let head=null;
for(let i=0;i<this.boosted.length;i++){
const thread=this.boosted[i];
const over=!thread.boostAt||thread.state==='terminated'||thread.state==='blocked'||(thread.boostUsed??0)>=budget||now-thread.boostAt>budget*IO_BOOST_WALL_FACTOR||!this.threads.includes(thread);
if(over){thread.boostAt=0;this.boosted.splice(i--,1);continue;}
if(thread.state==='runnable'&&(head===null||(thread.boostSize??0)<(head.boostSize??0))&&this.eligible(thread,owner))head=thread;
}
return head;
}
pumpSlice(owner){return owner===null&&this.rt.sliceDeadline>0;}
eligible(thread,owner){
if(thread!==owner&&thread.nestedDepth>0)return false;
if(thread!==owner&&this.waitingNested.has(thread))return false;
if(thread===this.main&&thread!==owner&&thread.frames.length===0)return false;
return true;
}
nestedReady(){for(const thread of this.waitingNested)if(thread.state==='runnable')return true;return false;}
pick(current,owner){
const earliest=this.wake(),n=this.threads.length;
if(this.main?.state==='blocked'&&typeof this.main.blocked?.holder==='function'){
const seen=new Set([this.main]);
let target=this.main;
for(let depth=0;depth<8&&target?.state==='blocked'&&typeof target.blocked?.holder==='function';depth++){
const next=target.blocked.holder();
if(!next||seen.has(next))break;
seen.add(next);
target=next;
if(target.state==='runnable'){
if((this.held===null||!this.held.has(target))&&this.eligible(target,owner)){
this.lastPicked=target;this.lastPickedName=target.name;
return{thread:target,earliest};
}
break;
}
}
}
const from=current!==null&&current!==undefined?this.threads.indexOf(current):this.cursor;
if(this.boosted.length&&this.pumpSlice(owner)){
const boosted=this.boostHead(owner);
if(boosted!==null&&(this.held===null||!this.held.has(boosted))&&++this.boostTurn%IO_BOOST_SHARE!==0){this.lastPicked=boosted;this.lastPickedName=boosted.name;return{thread:boosted,earliest};}
}
for(let i=1;i<=n;i++){
const at=(from+i+n)%n,thread=this.threads[at];
if(!thread||thread.state!=='runnable')continue;
if(this.held!==null&&this.held.has(thread))continue;
if(thread!==owner&&thread.nestedDepth>0)continue;
if(thread!==owner&&this.waitingNested.has(thread))continue;
if(thread===this.main&&thread!==owner&&thread.frames.length===0)continue;
this.cursor=at;this.lastPicked=thread;this.lastPickedName=thread.name;
return{thread,earliest};
}
return{thread:null,earliest};
}
hasRunnable(){this.wake();return this.threads.some(thread=>thread.state==='runnable'&&(this.held===null||!this.held.has(thread))&&thread.nestedDepth===0&&thread!==this.rt.thread&&!this.idleMain(thread));}
idleMain(thread){return thread===this.main&&thread.frames.length===0&&thread.driver===null;}
threadDelay(){
if(!this.rt.multiThreaded)return null;
const real=this.rt.wasm?.realThreads;
if(real)real.drain();
const earliest=this.wake();
if(this.threads.some(thread=>thread.state==='runnable'&&(this.held===null||!this.held.has(thread))&&thread.nestedDepth===0&&thread!==this.main))return 0;
const timed=earliest===Infinity?null:Math.max(0,earliest-this.clock.now());
if(real&&real.activeCount>0)return timed===null?2:Math.min(2,timed);
return timed;
}
hasOtherRunnable(current,owner){
if(current===this.main)return false;
this.wake();
if(owner&&owner.state==='blocked'&&this.servableEventDelay()===0)return true;
if(owner===null&&this.waitingNested.size&&this.innermostNestedReady())return true;
if(this.hostEventsStarved(owner))return true;
if(this.boosted.length&&this.pumpSlice(owner)){const head=this.boostHead(owner);if(head!==null)return head!==current;}
for(const thread of this.threads)if(thread!==current&&thread.state==='runnable'&&(this.held===null||!this.held.has(thread))&&(thread===owner||thread.nestedDepth===0))return true;
return false;
}
hostEventsStarved(owner){
if(owner===null?this.waitingNested.size===0:(owner===this.main||owner.state==='blocked'))return false;
const delay=this.servableEventDelay();
if(delay!==0){this.dueSince=0;return false;}
const now=performance.now();
if(!this.dueSince){this.dueSince=now;return false;}
return(this.starved=now-this.dueSince>=EVENT_GRACE_MS);
}
innermostNestedReady(){let innermost=null;for(const thread of this.waitingNested)innermost=thread;return innermost!==null&&innermost.state==='runnable';}
serviceEvents(){
this.starved=false;this.dueSince=0;
const platform=this.rt.platform,delay=this.servableEventDelay();
if(delay===null||delay===undefined||delay>0)return;
if(!this.mayServeEvents())return;
const previous=this.rt.thread;this.rt.thread=this.mainThread();
try{const processed=this.serveEvents(platform);if(processed){this.stats.events+=processed;this.quietIdles=0;}}finally{this.rt.thread=previous;}
}
mainParked(){const main=this.main;return main!==null&&(main.state==='blocked'||this.waitingNested.has(main)||this.suspendedMain!==null);}
servableEventDelay(){const platform=this.rt.platform;return this.mainParked()&&platform.nextParkedEventDelay?platform.nextParkedEventDelay():platform.nextEventDelay?.();}
mayServeEvents(){return!(this.parkedServing>0&&this.mainParked());}
serveEvents(platform){
const parked=this.mainParked();if(parked)this.parkedServing=(this.parkedServing??0)+1;
try{return platform.drainEvents?.(this.rt)?.processed??0;}finally{if(parked)this.parkedServing--;}
}
checkNestedDeadlock(thread){
const blocked=thread.blocked,holder=blocked?.holder?.()??null;
if(holder===null||holder===thread||!(holder.nestedDepth>0))return;
const what=blocked.what?.()??null,name=text=>String(text).replace(/^L/,'').replace(/;->/,'.');
const siteOf=t=>{const site=t.nestedSites?.at(-1);return site?name(site):'a host call that ran Java';};
throw new APKError(`Deadlock in nested host calls: ${thread.name} waits (${blocked.reason}${what?` of ${String(what).replace(/^L|;$/g,'').replaceAll('/','.')}`:''}) inside ${siteOf(thread)} for ${holder.name}, whose run is suspended beneath it on the JavaScript stack inside ${siteOf(holder)}: ${holder.name} goes on only once the run of ${thread.name} returns, and that run returns only once ${holder.name} goes on (threads: ${this.describe()})`,{kind:'cooperative-deadlock',waiter:thread.name,holder:holder.name,reason:blocked.reason});
}
checkEndlessMainWait(thread,blocked,skipStart,started){
if(thread!==this.main||Number.isFinite(blocked.deadline)||this.stats.skippedMs-skipStart<=MAIN_NESTED_SKIP_LIMIT_MS)return;
let what='';try{const target=blocked.blocker??thread.blocker;if(target)what=` on a ${String(this.rt.typeOf(target)).replace(/^L|;$/g,'').replaceAll('/','.')}`;}catch{}
const active=this.threads.filter(t=>t!==thread&&(t.state==='runnable'||(t.state==='blocked'&&Number.isFinite(t.blocked?.deadline)))).slice(0,6).map(t=>`${t.name} (${t.state==='runnable'?'runnable':t.blocked.reason})`);
throw new APKError(`Main thread wait that cannot end: main waits (${blocked.reason}${what}, no deadline) inside a nested host call, and in ${Math.round((this.stats.skippedMs-skipStart)/1000)} s of virtual time (${Math.round(performance.now()-started)} ms of host time) only timer-driven threads ran (${active.join(', ')||'none'}); nothing else can wake it. On a device the main thread would be reported as not responding (ANR)`,{kind:'cooperative-deadlock',wait:blocked.reason});
}
idle(earliest,why){
const platform=this.rt.platform;
if(this.rt.monitor?.active)this.rt.monitor.tick();
const real=this.rt.wasm?.realThreads;
if(real&&real.activeCount>0){
real.waitSync(10);
this.wake();
return;
}
let woken=this.stats.wakeups;
this.wake();if(this.stats.wakeups!==woken||this.threads.some(thread=>thread.state==='runnable'&&(this.held===null||!this.held.has(thread))&&!this.idleMain(thread)&&(thread.nestedDepth===0||this.waitingNested.has(thread))))return;
const serve=this.mayServeEvents();
const processed=serve?this.serveEvents(platform):0;
if(processed){this.stats.events+=processed;this.quietIdles=0;return;}
const network=this.rt.network;
if(network&&network.pending>0){
if(network.syncWait?.(this))return;
throw new APKError(`Network wait in a frame that cannot suspend: ${why}. ${network.pending} exchange(s) are in flight and the VM is inside a nested host call, so it cannot yield to the browser event loop (threads: ${this.describe()})`,{kind:'network-would-block'});
}
woken=this.stats.wakeups;
this.wake();if(this.stats.wakeups!==woken||this.threads.some(thread=>thread.state==='runnable'&&(this.held===null||!this.held.has(thread))&&thread.nestedDepth===0&&!this.idleMain(thread)))return;
const delay=serve?(this.servableEventDelay()??null):null,now=this.clock.now();
const next=Math.min(earliest===Infinity?Infinity:Math.max(0,earliest-now),delay===null?Infinity:delay);
if(next===Infinity)throw new APKError(`Deadlock: ${why}; no thread is runnable and no timer or event is pending${serve?'':' (main-Looper messages are queued, but the main thread is blocked inside a message that ran during its own wait: they run only when main is back in its Looper)'} (threads: ${this.describe()})`,{kind:'cooperative-deadlock'});
if(++this.quietIdles>QUIET_IDLE_LIMIT)throw new APKError(`Deadlock: ${why}; ${this.quietIdles} consecutive idle rounds advanced the clock by ${Math.round(this.stats.skippedMs-(this.quietSkipStart??0))} ms without an event, a network response or a thread completing a wait (threads: ${this.describe()})`,{kind:'cooperative-deadlock'});
if(this.quietIdles===1)this.quietSkipStart=this.stats.skippedMs;
this.stats.idles++;this.stats.skippedMs+=next;this.clock.skip(next);
}
enumerateRoots(visit){
const each=values=>{for(const value of values)if(value!==undefined&&value!==null&&typeof value==='object')visit(value);};
for(const thread of this.threads){
each([thread.javaObject,thread.target,thread.handler,thread.uncaught,thread.contextLoader,thread.blocker,thread.looper,thread.guardPolicy,thread.lastOutcome,thread.waitingOn,thread.driver]);
if(thread.blocked)each(thread.blocked.roots??[]);
for(const frame of thread.frames){
if(frame.cont){each(frame.cont.args??[]);each(frame.cont.roots??[]);continue;}
each(frame.regs);each([frame.rv,frame.result,frame.pendingException]);
}
}
}
describe(){return JSON.stringify(this.stats)+' '+this.threads.map(thread=>`${thread.name}:${thread.state}${thread.blocked?'('+thread.blocked.reason+(Number.isFinite(thread.blocked.deadline)?', prazo em '+Math.round(thread.blocked.deadline-this.clock.now())+' ms':', sem prazo')+(thread.blocker?', espera '+String(this.rt.typeOf(thread.blocker)).replace(/^L|;$/g,''):'')+')':''}${thread.nestedDepth?'@host':''}`).join(', ');}
resolveNested(blocked){
const parkedThread=this.rt.thread,parked=parkedThread.blocked!==null||parkedThread.coreWait?{blocked:parkedThread.blocked,state:parkedThread.state,timedOut:parkedThread.timedOut,coreWait:parkedThread.coreWait}:null;
if(parked!==null)parkedThread.coreWait=null;
try{return this.#resolveNested(blocked);}
finally{if(parked!==null){parkedThread.blocked=parked.blocked;parkedThread.state=parked.state;parkedThread.timedOut=parked.timedOut;parkedThread.coreWait=parked.coreWait;}}
}
#resolveNested(blocked){
for(;;){
const thread=this.rt.thread;
thread.blocked=blocked;thread.state='blocked';thread.nestedBlock=true;this.waitingNested.add(thread);
let timedOut=false;
try{
let idleRounds=0;const skipStart=this.stats.skippedMs,started=performance.now();
const pins=this.rt.wasm?.pins,mark=pins?.length??0;
for(;;){
if(pins&&pins.length>mark)pins.length=mark;
const real=this.rt.wasm?.realThreads;if(real)real.drain();
const earliest=this.wake();
if(thread.state==='runnable'){timedOut=thread.timedOut;break;}
this.checkNestedDeadlock(thread);
const{thread:next}=this.pick(thread,null);
if(next){this.rt.runThreads();this.serviceEvents();idleRounds=0;continue;}
this.idle(earliest,`${thread.name} is waiting (${blocked.reason}) and cannot be woken: the threads that could do it are suspended below this host call`);
if(real&&real.activeCount>0){idleRounds=0;continue;}
if(++idleRounds>100000)throw new APKError(`Deadlock: ${thread.name} waited ${idleRounds} idle rounds (${blocked.reason})`,{kind:'cooperative-deadlock'});
this.checkEndlessMainWait(thread,blocked,skipStart,started);
}
}finally{this.waitingNested.delete(thread);thread.nestedBlock=false;this.rt.thread=thread;}
thread.state='runnable';thread.blocked=null;
const result=blocked.finish(timedOut);
if(!(result instanceof Blocked))return result;
blocked=result;
}
}
}

}, new URL("../scheduler.js?v=c69b9d5d6e0e", __base).href],
"baseline-compiler.js": [(__e, __r, __m) => {
__def(__e, { EXIT: () => EXIT, YIELD: () => YIELD, CALL: () => CALL, RET: () => RET, MAX_COMPILED_UNITS: () => MAX_COMPILED_UNITS, DIRECT_DEPTH: () => DIRECT_DEPTH, compileMethod: () => compileMethod });

const STRING_INTRINSICS={
'Ljava/lang/String;->length()I':`n++; f.result = a0.length; pc = ${'${PC_NEXT}'}; continue;`,
'Ljava/lang/String;->isEmpty()Z':`n++; f.result = a0.length === 0 ? 1 : 0; pc = ${'${PC_NEXT}'}; continue;`,
'Ljava/lang/String;->charAt(I)C':`const i = a1 | 0; if (i >= 0 && i < a0.length) { n++; f.result = a0.charCodeAt(i); pc = ${'${PC_NEXT}'}; continue; }`,
'Ljava/lang/String;->equals(Ljava/lang/Object;)Z':`n++; f.result = a0 === a1 ? 1 : 0; pc = ${'${PC_NEXT}'}; continue;`,
'Ljava/lang/String;->startsWith(Ljava/lang/String;)Z':`if (typeof a1 === 'string') { n++; f.result = a0.startsWith(a1) ? 1 : 0; pc = ${'${PC_NEXT}'}; continue; }`,
};
const EXIT=1,YIELD=2,CALL=3,RET=4;
const MAX_COMPILED_UNITS=6000;
const DIRECT_DEPTH=96;
const UNITS=new Uint8Array(256).fill(0);
for(const op of[0x00,0x01,0x04,0x07,0x0a,0x0b,0x0c,0x0d,0x0e,0x0f,0x10,0x11,0x12,0x1d,0x1e,0x21,0x27,0x28])UNITS[op]=1;
for(let op=0x7b;op<=0x8f;op++)UNITS[op]=1;
for(let op=0xb0;op<=0xcf;op++)UNITS[op]=1;
for(let op=0x90;op<=0xaf;op++)UNITS[op]=2;
for(const op of[0x02,0x05,0x08,0x13,0x15,0x16,0x19,0x1a,0x1c,0x1f,0x20,0x22,0x23,0x29])UNITS[op]=2;
for(let op=0x2d;op<=0x3d;op++)UNITS[op]=2;
for(let op=0x44;op<=0x6d;op++)UNITS[op]=2;
for(let op=0xd0;op<=0xe2;op++)UNITS[op]=2;
for(const op of[0x03,0x06,0x09,0x14,0x17,0x1b,0x24,0x25,0x26,0x2a,0x2b,0x2c])UNITS[op]=3;
for(let op=0x6e;op<=0x72;op++)UNITS[op]=3;
for(let op=0x74;op<=0x78;op++)UNITS[op]=3;
UNITS[0x18]=5;
const EXITS=new Set([0x1d,0x1e,0x24,0x25,0x26,0x27]);
const INVOKES=new Set([0x6e,0x6f,0x70,0x71,0x72,0x74,0x75,0x76,0x77,0x78]);
const RETURNS=new Set([0x0e,0x0f,0x10,0x11]);
const THROWING=new Set([0x1c,0x1f,0x20,0x21,0x22,0x23,0x44,0x45,0x46,0x47,0x48,0x49,0x4a,0x4b,0x4c,0x4d,0x4e,0x4f,0x50,0x51]);
for(let op=0x52;op<=0x6d;op++)THROWING.add(op);
const signed16=n=>(n<<16)>>16,signed8=n=>(n<<24)>>24;
const OBJECT=(name,reg)=>`const ${name}r = ${reg}; let ${name} = ${name}r !== null && typeof ${name}r === 'object' ? rt.heap.get(${name}r.ref) : undefined; if (${name} === undefined) ${name} = rt.vmObject(${name}r);`;
const ARRAY=(name,reg,index)=>`const ${name}r = ${reg}; let ${name} = ${name}r !== null && typeof ${name}r === 'object' ? rt.heap.get(${name}r.ref) : undefined; if (${name} === undefined || ${name}.cells === undefined || !(${index} >= 0 && ${index} < ${name}.cells.length)) ${name} = rt.vmArray(${name}r, ${index});`;
const longBinary=(operation,x,y)=>{
switch(operation){
case 0:return`BigInt.asIntN(64, ${x} + ${y})`;case 1:return`BigInt.asIntN(64, ${x} - ${y})`;case 2:return`BigInt.asIntN(64, ${x} * ${y})`;
case 5:return`(${x} & ${y})`;case 6:return`(${x} | ${y})`;case 7:return`(${x} ^ ${y})`;
case 8:return`BigInt.asIntN(64, ${x} << BigInt(${y} & 63))`;case 9:return`(${x} >> BigInt(${y} & 63))`;case 10:return`BigInt.asIntN(64, BigInt.asUintN(64, ${x}) >> BigInt(${y} & 63))`;
default:return null;
}
};
const BARRIER=target=>`if (${target}.id < rt.gcOldBound && val !== null && typeof val === 'object' && !(val.ref < rt.gcOldBound)) rt.remember(${target});`;
function scan(u,units,handlerTargets){
const instructions=[],leaders=new Set([0,...handlerTargets]);
for(let pc=0;pc<units;){
const w=u[pc],op=w&255;
if(op===0x00&&(w>>8)!==0){
const tag=w;let length;
if(tag===0x0100)length=4+u[pc+1]*2;else if(tag===0x0200)length=2+u[pc+1]*4;else if(tag===0x0300)length=4+Math.ceil((u[pc+1]*(u[pc+2]|(u[pc+3]<<16)))/2);
else return null;
pc+=tag===0x0300?4+Math.ceil(u[pc+1]*(u[pc+2]|(u[pc+3]<<16))/2):length;continue;
}
const length=UNITS[op];if(length===0)return null;
instructions.push({pc,op,length,w});
const a=w>>8;
if(op===0x28)leaders.add(pc+signed8(a));
else if(op===0x29)leaders.add(pc+signed16(u[pc+1]));
else if(op===0x2a)leaders.add(pc+(u[pc+1]|(u[pc+2]<<16)));
else if((op>=0x32&&op<=0x3d)){leaders.add(pc+signed16(u[pc+1]));leaders.add(pc+2);}
else if(op===0x2b||op===0x2c){leaders.add(pc+3);}
if(EXITS.has(op)||INVOKES.has(op)||RETURNS.has(op)||op===0x28||op===0x29||op===0x2a)leaders.add(pc+length);
pc+=length;
}
return{instructions,leaders};
}
function compileMethod(rt,method,code,prog,tries,support,direct=false){
const{units,dex}=prog,u=units;
const handlerTargets=[];for(const entry of tries){for(const h of entry.catches)handlerTargets.push(h.address);if(entry.catchAll!==null)handlerTargets.push(entry.catchAll);}
const decoded=scan(u,code.units,handlerTargets);if(decoded===null){if(typeof process!=='undefined'&&process.env?.APKWEB_DEBUG_JIT)console.error(`JIT: ${method.key} stays interpreted: an opcode the compiler does not know`);return null;}
const{instructions,leaders}=decoded;
for(const ins of instructions)if(ins.op===0x2b||ins.op===0x2c){
const payload=ins.pc+(u[ins.pc+1]|(u[ins.pc+2]<<16)),size=u[payload+1],at32=i=>u[i]|(u[i+1]<<16);
if(ins.op===0x2b)for(let i=0;i<size;i++)leaders.add(ins.pc+at32(payload+4+i*2));else for(let i=0;i<size;i++)leaders.add(ins.pc+at32(payload+2+size*2+i*2));
}
const sites=[];
const site=init=>{sites.push(init);return sites.length-1;};
const lines=[];
const emit=s=>lines.push(s);
const R=direct?n=>`v${n}`:n=>`r[${n}]`,RES=direct?'res':'f.result',PEX=direct?'pex':'f.pendingException';
const FLUSH='rt.steps += n; ST.instructions += n; rt.jitInstructions += n;',REGS=`[${Array.from({length:code.registers},(_,i)=>`v${i}`).join(', ')}]`;
const W='W';
const put=(n,e)=>`${R(n)} = ${e};`;
const putWide=(n,e)=>`${R(n)} = ${e}; ${R(n+1)} = W;`;
const jump=(from,target)=>{
if(target<=from)return direct?`if (rt.steps + n > rt.maxInstructionsPerEvent) { const max = rt.maxInstructionsPerEvent; n -= rt.steps + n - max - 1; H.fuse(max, rt); } pc = ${target}; if (--rt.q <= 0) H.poll(rt); continue;`
:`if (rt.steps + n > max) { n -= rt.steps + n - max - 1; H.fuse(max, rt); } if (--rt.q <= 0) { rt.q = ${support.QUANTUM}; f.pc = ${target}; return ${YIELD}; } pc = ${target}; continue;`;
return`pc = ${target}; continue;`;
};
const intBinary=(operation,x,y,fromLiteral)=>{
switch(operation){
case 0:return`(${x} + ${y}) | 0`;case 1:return fromLiteral?`(${y} - ${x}) | 0`:`(${x} - ${y}) | 0`;case 2:return`Math.imul(${x}, ${y})`;
case 3:return fromLiteral?`H.arith(3, ${y}, ${x})`:`H.arith(3, ${x}, ${y})`;case 4:return fromLiteral?`H.arith(4, ${y}, ${x})`:`H.arith(4, ${x}, ${y})`;
case 5:return`${x} & ${y}`;case 6:return`${x} | ${y}`;case 7:return`${x} ^ ${y}`;
case 8:return`${x} << (${y} & 31)`;case 9:return`${x} >> (${y} & 31)`;case 10:return`(${x} >>> (${y} & 31)) | 0`;
default:return null;
}
};
if(direct){
const first=code.registers-code.incoming;
if(code.registers)emit(`let ${Array.from({length:code.registers},(_,i)=>i>=first?`v${i} = p${i-first}`:`v${i}`).join(', ')};`);
emit(`let pc = -1, n = 0, cur = 0, res, pex = null; const frames = rt.thread.frames, fb = frames.length, g = G, slow = fb >= rt.dlimit && H.deep(rt, fb); frames.push(g);`);
emit(`{ const c = P.dc; P.dc = c + 1; if (c === 0) rt.t2Dirty.push(P); const ring = rt.traceRing; if (E !== null && ring != null && ring.length === 384 && rt.traceMuted !== true && rt.fastCallPaths !== false) { const i = ring.start; ring.tail[i] = E; ring.start = i === 383 ? 0 : i + 1; rt.traceDropped = (rt.traceDropped ?? 0) + 1; } else H.note(rt, P); }`);
emit(`for (;;) { try { switch (pc) { case -1: pc = 0; if (slow) H.poll(rt);`);
}else{
emit('const r = f.regs, max = rt.maxInstructionsPerEvent; let pc = f.pc, n = 0, cur = 0;');
emit('try { for (;;) switch (pc) {');
}
let first=true;
for(let index=0;index<instructions.length;index++){
const ins=instructions[index],{pc,op,w}=ins,a=w>>8,lo=a&15,hi=a>>4,next=pc+ins.length;
if(leaders.has(pc)||first){emit(`case ${pc}:`);first=false;}
if(direct&&EXITS.has(op)){
if(op===0x1d)emit(`{ const v = ${R(a)}; if (v === null || v === 0 || v === undefined) { cur = ${pc}; n++; rt.throwJava('Ljava/lang/NullPointerException;', 'null monitor'); } if (!rt.monitorTryEnter(v, rt.thread)) { pc = ${pc}; H.deopt(rt, null); } n++; }`);
else if(op===0x1e)emit(`{ n++; cur = ${pc}; const v = ${R(a)}; if (v === null || v === 0 || v === undefined) rt.throwJava('Ljava/lang/NullPointerException;', 'null monitor'); rt.monitorExit(v, rt.thread); }`);
else if(op===0x27)emit(`n++; cur = ${pc}; H.throwValue(rt, ${R(a)});`);
else emit(`n++; cur = ${pc}; ${op===0x26?'':'res = '}H.rare(rt, g, ${REGS}, ${pc});`);
continue;
}
if(EXITS.has(op)){emit(`f.pc = ${pc}; return ${EXIT};`);continue;}
if(direct&&RETURNS.has(op)){
emit(`n++; ${FLUSH} frames.pop(); return ${op===0x0e?'undefined':op===0x11?`(${R(a)} === 0 ? null : ${R(a)})`:R(a)};`);
continue;
}
if(RETURNS.has(op)){
emit(op===0x0e?`n++; f.rv = undefined; return ${RET};`:op===0x11?`n++; f.rv = ${R(a)} === 0 ? null : ${R(a)}; return ${RET};`:`n++; f.rv = ${R(a)}; return ${RET};`);
continue;
}
if(INVOKES.has(op)){
let site;
try{site=prog.refs[pc]??=support.makeInvokeSite(dex,u,pc,op,a,hi);}catch(error){if(typeof process!=='undefined'&&process.env?.APKWEB_DEBUG_JIT)console.error(`JIT: ${method.key} stays interpreted: invoke site at pc ${pc} failed: ${error.message}`);return null;}
const k=site.argc,registers=site.first>=0?Array.from({length:k},(_,j)=>site.first+j):[u[pc+2]&15,(u[pc+2]>>4)&15,(u[pc+2]>>8)&15,(u[pc+2]>>12)&15,lo].slice(0,k);
const target=site.target,intrinsic=target?STRING_INTRINSICS[`${target.owner}->${target.name}${target.signature}`]:undefined;
if(intrinsic)emit(`{ const a0 = ${R(registers[0])}${registers.length>1?`, a1 = ${R(registers[1])}`:''}; if (typeof a0 === 'string') { ${intrinsic.replaceAll('${PC_NEXT}',String(pc+3)).replaceAll('f.result',RES)} } }`);
const index=sites.length;sites.push(site);
const args=registers.map((x,j)=>`a${j}`);
if(direct){
const virtualLookup=site.virtual?`const rr = a0 !== null && typeof a0 === 'object' ? rt.heap.get(a0.ref) : undefined, t = rr !== undefined ? rr.type : rt.typeOf(a0); if (t !== s.type) { const pe = s.poly === null ? undefined : s.poly.get(t); if (pe === undefined) ce = null; else { ce = pe.callee; cp = pe.prog; rt.jitPolymorphic++; } }`:'';
const ready=site.isStatic?' && (s.initialized || H.staticReady(rt, s, ce))':'';
const frameless=k<=2?`if (cp.getter !== null || cp.shape !== null) { const gv = H.getterCall(rt, s, ce, cp, ${k===0?'undefined':'a0'}, n + 1); if (gv !== H.NO_GETTER) { n++; res = gv; break c${pc}; } } `:'';
emit(`c${pc}: { const s = Z[${index}]; ${registers.map((x,j)=>`const a${j} = ${R(x)};`).join(' ')} cur = ${pc}; let ce = s.callee;
  if (ce !== null) { let cp = s.calleeProg; ${virtualLookup}
    if (ce !== null${ready}) { ${frameless}const d = cp.d; if (d !== null) { n++; pc = ${pc+3}; res = d(${args.join(', ')}); break c${pc}; } } }
  if (s.bridge !== null) {
    if (s.reenters === true) { pc = ${pc}; H.deopt(rt, P); }
    n++; ${FLUSH} n = 0; const bv = H.bridge(rt, g, s, [${args.join(', ')}]);
    if (bv !== H.NO_GETTER && bv !== H.HANDOFF) { res = bv; break c${pc}; }
    rt.steps--; ST.instructions--; rt.jitInstructions--; }   // no bridge for this receiver, or an outcome the interpreter's invoke takes over (left on the ghost: H.slow hands it on)
  ${FLUSH} n = 0; pc = ${pc+3}; res = H.slow(rt, P, g, fb, s, ${pc}, ${REGS}); }`);
continue;
}
const lookup=site.virtual?`const t = H.receiverType(rt, a0); if (t !== s.type) { const pe = s.poly === null ? undefined : s.poly.get(t); if (pe === undefined) ce = null; else { ce = pe.callee; cp = pe.prog; rt.jitPolymorphic++; } }`:'';
const getter=k<=2?`if (cp.getter !== null || cp.shape !== null) { const gv = H.getterCall(rt, s, ce, cp, ${k===0?'undefined':'a0'}, n); if (gv !== H.NO_GETTER) { f.result = gv; pc = ${pc+3}; continue; } } `:'';
const bridged=`if (s.bridge !== null) { n++; cur = ${pc}; rt.steps += n; f.prog.stats.instructions += n; rt.jitInstructions += n; n = 0; const bv = H.bridgeCall(rt, f, s, [${args.join(', ')}]);
  if (bv !== H.NO_GETTER && bv !== H.HANDOFF) { f.result = bv; pc = ${pc+3}; continue; } rt.steps--; f.prog.stats.instructions--; rt.jitInstructions--; }`;
emit(`{ const s = Z[${index}]; ${registers.map((x,j)=>`const a${j} = ${R(x)};`).join(' ')} let ce = s.callee; if (ce !== null) { let cp = s.calleeProg; ${lookup} if (ce !== null) {
  n++; cur = ${pc}; ${getter}{ const d = cp.d; if (d !== null${site.isStatic?' && (s.initialized || H.staticReady(rt, s, ce))':''}) { f.pc = ${pc+3}; f.callPc = ${pc}; H.enter(rt); f.result = d(${args.join(', ')}); pc = ${pc+3}; continue; } }
  const cc = ce.code, nr = new Array(cc.registers), at = cc.registers - ${k}; ${registers.map((x,j)=>`nr[at + ${j}] = a${j};`).join(' ')}
  const fb = H.prepareCall(rt, f, s, ce, cp, nr, ${pc+3}, ${pc}); const cf = cp.fn;
  if (cf !== null && rt.jitDepth < 80) {
    rt.jitDepth++; let st; try { st = cf(fb); } finally { rt.jitDepth--; }
    if (st === ${RET}) { rt.thread.frames.pop(); f.result = fb.rv; pc = ${pc+3}; continue; }
  }
  return ${CALL}; } }
  ${bridged}
  f.pc = ${pc}; return ${EXIT}; }`);
continue;
}
const divides=(op>=0x90&&op<=0xcf&&[3,4,14,15].includes((op>=0xb0?op-0xb0:op-0x90)))||[0xd3,0xd4,0xdb,0xdc].includes(op);
const track=THROWING.has(op)||divides?`cur = ${pc}; `:'';
const count='n++; ';
const body=(()=>{
switch(op){
case 0x00:return'';
case 0x01:case 0x07:return put(lo,R(hi));
case 0x02:case 0x08:return put(a,R(u[pc+1]));
case 0x03:case 0x09:return put(u[pc+1],R(u[pc+2]));
case 0x04:return putWide(lo,R(hi));
case 0x05:return putWide(a,R(u[pc+1]));
case 0x06:return putWide(u[pc+1],R(u[pc+2]));
case 0x0a:case 0x0c:return direct?`${R(a)} = res;`:`${R(a)} = f.result; f.result = undefined;`;
case 0x0b:return direct?`${R(a)} = res; ${R(a+1)} = W;`:`${R(a)} = f.result; ${R(a+1)} = W; f.result = undefined;`;
case 0x0d:return`${R(a)} = ${PEX}; ${PEX} = null;`;
case 0x12:return put(lo,hi>=8?hi-16:hi);
case 0x13:return put(a,signed16(u[pc+1]));
case 0x14:return put(a,u[pc+1]|(u[pc+2]<<16));
case 0x15:return put(a,u[pc+1]<<16);
case 0x16:return putWide(a,`${BigInt(signed16(u[pc+1]))}n`);
case 0x17:return putWide(a,`${BigInt(u[pc+1]|(u[pc+2]<<16))}n`);
case 0x18:return putWide(a,`${BigInt.asIntN(64,BigInt(u[pc+1])|BigInt(u[pc+2])<<16n|BigInt(u[pc+3])<<32n|BigInt(u[pc+4])<<48n)}n`);
case 0x19:return putWide(a,`${BigInt.asIntN(64,BigInt(u[pc+1])<<48n)}n`);
case 0x1a:case 0x1b:{const i=op===0x1a?u[pc+1]:u[pc+1]+u[pc+2]*65536;dex.string(i);return`${R(a)} = S[${i}];`;}
case 0x1c:return`{ const t = T[${u[pc+1]}]; if (!rt.classes.has(t)) rt.assertResolvable(t); ${R(a)} = rt.classObject(t); }`;
case 0x1f:{const s=site({type:null,epoch:-1,answer:false});return`{ const v = ${R(a)}; if (v !== null && v !== 0 && !H.subtype(rt, Z[${s}], rt.typeOf(v), T[${u[pc+1]}])) { rt.assertResolvable(T[${u[pc+1]}]); H.castFail(rt, v, T[${u[pc+1]}]); } }`;}
case 0x20:{const s=site({type:null,epoch:-1,answer:false});return`{ const v = ${R(hi)}; ${R(lo)} = v !== null && v !== 0 && H.subtype(rt, Z[${s}], rt.typeOf(v), T[${u[pc+1]}]) ? 1 : (rt.assertResolvable(T[${u[pc+1]}]), 0); }`;}
case 0x21:return`${R(lo)} = rt.vmArray(${R(hi)}).cells.length;`;
case 0x22:{const guard=direct?`{ const s = Z[${site({ready:false})}]; if (!s.ready) { if (H.typeReady(rt, T[${u[pc+1]}])) s.ready = true; else { n--; pc = ${pc}; H.deopt(rt, null); } } } `:'';return`${guard}rt.bytecodeAlloc = true; try { ${R(a)} = rt.allocate(T[${u[pc+1]}]); } finally { rt.bytecodeAlloc = false; }`;}
case 0x23:return`rt.bytecodeAlloc = true; try { ${R(lo)} = rt.newArray(T[${u[pc+1]}], ${R(hi)} | 0); } finally { rt.bytecodeAlloc = false; }`;
case 0x28:return jump(pc,pc+signed8(a));
case 0x29:return jump(pc,pc+signed16(u[pc+1]));
case 0x2a:return jump(pc,pc+(u[pc+1]|(u[pc+2]<<16)));
case 0x2b:case 0x2c:{
const payload=pc+(u[pc+1]|(u[pc+2]<<16)),size=u[payload+1],at32=i=>u[i]|(u[i+1]<<16),cases=[];
if(op===0x2b){const base=at32(payload+2);for(let i=0;i<size;i++)cases.push(`case ${(base+i)|0}: ${jump(pc,pc+at32(payload+4+i*2))}`);}
else for(let i=0;i<size;i++)cases.push(`case ${at32(payload+2+i*2)|0}: ${jump(pc,pc+at32(payload+2+size*2+i*2))}`);
return`switch (${R(a)} | 0) { ${cases.join(' ')} }`;
}
case 0x2d:case 0x2e:case 0x2f:case 0x30:case 0x31:{
const packed=u[pc+1],left=packed&255,right=packed>>8;
const kind=op===0x31?'long':op<=0x2e?'float':'double',gt=op===0x2e||op===0x30?1:-1;
if(kind==='long')return`{ const x = ${R(left)}, y = ${R(right)}; ${R(a)} = x < y ? -1 : x > y ? 1 : 0; }`;
return`${R(a)} = H.cmp('${kind}', ${gt}, ${R(left)}, ${R(right)});`;
}
case 0x32:case 0x33:case 0x34:case 0x35:case 0x36:case 0x37:{
const x=R(lo),y=R(hi),t=pc+signed16(u[pc+1]);
const cond=op===0x32?`(${x} === ${y} || H.same(${x}, ${y}))`:op===0x33?`(${x} !== ${y} && !H.same(${x}, ${y}))`:op===0x34?`${x} < ${y}`:op===0x35?`${x} >= ${y}`:op===0x36?`${x} > ${y}`:`${x} <= ${y}`;
return`if (${cond}) { ${jump(pc,t)} }`;
}
case 0x38:case 0x39:case 0x3a:case 0x3b:case 0x3c:case 0x3d:{
const x=R(a),t=pc+signed16(u[pc+1]);
const cond=op===0x38?`(${x} === null || ${x} === 0)`:op===0x39?`(${x} !== null && ${x} !== 0)`:op===0x3a?`${x} < 0`:op===0x3b?`${x} >= 0`:op===0x3c?`${x} > 0`:`${x} <= 0`;
return`if (${cond}) { ${jump(pc,t)} }`;
}
case 0x44:case 0x45:case 0x46:case 0x47:case 0x48:case 0x49:case 0x4a:{
const packed=u[pc+1],variant=op-0x44,array=R(packed&255),index=R(packed>>8);
return variant===1?`{ const i = ${index}; ${ARRAY('ar',array,'i')} ${R(a)} = ar.cells[i]; ${R(a+1)} = W; }`:`{ const i = ${index}; ${ARRAY('ar',array,'i')} ${R(a)} = ar.cells[i]; }`;
}
case 0x4b:case 0x4c:case 0x4d:case 0x4e:case 0x4f:case 0x50:case 0x51:{
const packed=u[pc+1],variant=op-0x4b,array=R(packed&255),index=R(packed>>8),v=R(a);
const value=variant===1?v:variant===3?`${v} & 1`:variant===4?`(${v} << 24) >> 24`:variant===5?`${v} & 65535`:variant===6?`(${v} << 16) >> 16`:v;
return`{ const i = ${index}; ${ARRAY('arr',array,'i')} const val = ${value}; ${op===0x4d?`rt.checkArrayValue(arr, val); ${BARRIER('arr')} `:''}arr.cells[i] = val; }`;
}
case 0x52:case 0x53:case 0x54:case 0x55:case 0x56:case 0x57:case 0x58:
case 0x59:case 0x5a:case 0x5b:case 0x5c:case 0x5d:case 0x5e:case 0x5f:{
const s=site({field:null,key:null,type:null,def:undefined,more:null,slot:-1}),store=op>=0x59,variant=op-(store?0x59:0x52),ref=u[pc+1];dex.field(ref);
const prelude=`${OBJECT('o',`${R(hi)}`)} const s = Z[${s}]; if (o.type !== s.type) H.fieldSite(rt, s, FR[${ref}], o);`;
if(!store){
const narrowed=variant===3?'v & 1':variant===4?'(v << 24) >> 24':variant===5?'v & 65535':variant===6?'(v << 16) >> 16':'v';
const load='const k = s.slot; let v = k >= 0 ? o.slots[k] : o.fields.get(s.key); if (v === undefined) v = s.def;';
return variant===1?`{ ${prelude} ${load} ${R(lo)} = v; ${R(lo+1)} = W; }`:`{ ${prelude} ${load} ${R(lo)} = ${narrowed}; }`;
}
const value=variant===3?`${R(lo)} & 1`:variant===4?`(${R(lo)} << 24) >> 24`:variant===5?`${R(lo)} & 65535`:variant===6?`(${R(lo)} << 16) >> 16`:R(lo);
const barrier=variant===2?` ${BARRIER('o')}`:'';
return`{ ${prelude} const k = s.slot, val = ${value}; if (k >= 0) { const sl = o.slots; if (sl[k] !== undefined) { sl[k] = val;${barrier} } else rt.storeSlot(o, k, s.key, val); } else { const m = o.fields; if (m.has(s.key)) { m.set(s.key, val);${barrier} } else rt.storeField(m, s.key, val); } }`;
}
case 0x60:case 0x61:case 0x62:case 0x63:case 0x64:case 0x65:case 0x66:
case 0x67:case 0x68:case 0x69:case 0x6a:case 0x6b:case 0x6c:case 0x6d:{
const s=site({field:null,key:null,ready:false}),store=op>=0x67,variant=op-(store?0x67:0x60),ref=u[pc+1];dex.field(ref);
if(!store){
const narrowed=variant===3?'v & 1':variant===4?'(v << 24) >> 24':variant===5?'v & 65535':variant===6?'(v << 16) >> 16':'v';
const read=`const s = Z[${s}]; ${direct?`if (!s.ready && !H.fieldReady(rt, FR[${ref}])) { n--; pc = ${pc}; H.deopt(rt, null); } `:''}let v; if (s.ready) { v = rt.staticFields.get(s.key); if (v === undefined) v = rt.readStatic(FR[${ref}]); } else v = H.staticSite(rt, s, FR[${ref}]);`;
return variant===1?`{ ${read} ${R(a)} = v; ${R(a+1)} = W; }`:`{ ${read} ${R(a)} = ${narrowed}; }`;
}
const value=variant===3?`${R(a)} & 1`:variant===4?`(${R(a)} << 24) >> 24`:variant===5?`${R(a)} & 65535`:variant===6?`(${R(a)} << 16) >> 16`:R(a);
return`{ const s = Z[${s}]; ${direct?`if (!s.ready && !H.fieldReady(rt, FR[${ref}])) { n--; pc = ${pc}; H.deopt(rt, null); } `:''}if (s.ready && rt.staticFields.has(s.key)) rt.staticFields.set(s.key, ${value}); else { rt.writeStatic(FR[${ref}], ${value}); H.staticSite(rt, s, FR[${ref}], true); } }`;
}
case 0x7b:return put(lo,`(-${R(hi)}) | 0`);
case 0x7c:return put(lo,`~${R(hi)}`);
case 0x7d:return putWide(lo,`BigInt.asIntN(64, -${R(hi)})`);
case 0x7e:return putWide(lo,`~${R(hi)}`);
case 0x7f:return put(lo,`H.floatBits(-H.floatNumber(${R(hi)}))`);
case 0x80:return putWide(lo,`H.doubleBits(-H.doubleNumber(${R(hi)}))`);
case 0x81:return putWide(lo,`BigInt(${R(hi)})`);
case 0x82:return put(lo,`H.floatBits(${R(hi)})`);
case 0x83:return putWide(lo,`H.doubleBits(${R(hi)})`);
case 0x84:return put(lo,`Number(BigInt.asIntN(32, ${R(hi)}))`);
case 0x85:return put(lo,`H.floatBits(Number(${R(hi)}))`);
case 0x86:return putWide(lo,`H.doubleBits(Number(${R(hi)}))`);
case 0x87:return put(lo,`H.javaInt(H.floatNumber(${R(hi)}))`);
case 0x88:return putWide(lo,`H.javaLong(H.floatNumber(${R(hi)}))`);
case 0x89:return putWide(lo,`H.doubleBits(H.floatNumber(${R(hi)}))`);
case 0x8a:return put(lo,`H.javaInt(H.doubleNumber(${R(hi)}))`);
case 0x8b:return putWide(lo,`H.javaLong(H.doubleNumber(${R(hi)}))`);
case 0x8c:return put(lo,`H.floatBits(H.doubleNumber(${R(hi)}))`);
case 0x8d:return put(lo,`(${R(hi)} << 24) >> 24`);
case 0x8e:return put(lo,`${R(hi)} & 65535`);
case 0x8f:return put(lo,`(${R(hi)} << 16) >> 16`);
default:{
if(op>=0x90&&op<=0xcf){
const two=op>=0xb0,relative=op-(two?0xb0:0x90);
const group=relative<11?0:relative<22?1:relative<27?2:3;
const operation=relative-(group===0?0:group===1?11:group===2?22:27);
const packed=two?0:u[pc+1],destination=two?lo:a,left=two?lo:packed&255,right=two?hi:packed>>8;
const x=R(left),y=R(right);
if(group===0){const e=intBinary(operation,x,y,false);return put(destination,e);}
if(group===1){const shift=operation>=8,inline=longBinary(operation,x,shift?`(${y} | 0)`:y);return putWide(destination,inline??`H.long(${operation}, ${x}, ${shift?`${y} | 0`:y})`);}
if(operation<=3){
const sign=['+','-','*','/'][operation];
return group===2?put(destination,`H.floatBits(H.floatNumber(${x}) ${sign} H.floatNumber(${y}))`):putWide(destination,`H.doubleBits(H.doubleNumber(${x}) ${sign} H.doubleNumber(${y}))`);
}
const kind=group===2?'float':'double';
return group===2?put(destination,`H.num('float', ${operation}, ${x}, ${y})`):putWide(destination,`H.num('double', ${operation}, ${x}, ${y})`);
}
if(op>=0xd0&&op<=0xd7){
const operation=op-0xd0,lit=signed16(u[pc+1]),e=intBinary(operation,R(hi),String(lit),operation===1);
return e===null?null:put(lo,e);
}
if(op>=0xd8&&op<=0xe2){
const packed=u[pc+1],operation=op-0xd8,lit=signed8(packed>>8),e=intBinary(operation,R(packed&255),String(lit),operation===1);
return e===null?null:put(a,e);
}
return null;
}
}
})();
if(body===null){if(typeof process!=='undefined'&&process.env?.APKWEB_DEBUG_JIT)console.error(`JIT: ${method.key} stays interpreted: opcode 0x${op.toString(16)} at pc ${pc} is not compiled`);return null;}
emit(`${count}${track}${body}`);
}
if(direct)emit(`default: throw new Error('direct code entered at an instruction that is not a block leader: ' + pc); } }
  catch (e) { ${FLUSH} n = 0; if (e === H.DEOPT) { H.materialize(rt, P, g, fb, pc, cur, ${REGS}, res, pex); throw e; } pc = H.caught(rt, e, P, g, fb, cur, ${REGS}); pex = g.pendingException; g.pendingException = null; } }`);
else emit(`default: f.pc = pc; return ${EXIT}; } } catch (e) { f.cur = cur; throw e; } finally { rt.steps += n; f.prog.stats.instructions += n; rt.jitInstructions += n; }`);
const named=globalThis.process?.env?.APKWEB_DEBUG_JIT_NAMES?`_${String(method.key).replace(/[^A-Za-z0-9]+/g,'_').slice(-70)}`:'';
const source=direct?`"use strict"; return function direct${named}(${Array.from({length:code.incoming},(_,i)=>`p${i}`).join(', ')}) {\n${lines.join('\n')}\n};`
:`"use strict"; return function compiled(f) {\n${lines.join('\n')}\n};`;
try{
const factory=new Function('rt','H','S','T','FR','Z','W','P','G','ST','E',source);
if(typeof process!=='undefined'&&process.env?.APKWEB_DEBUG_JIT_DUMP&&method.key.includes(process.env.APKWEB_DEBUG_JIT_DUMP))console.error('JIT',method.key,'\n'+source);
return factory(rt,support.helpers,dex.strings,dex.allTypes(),dex.fields,sites,support.WIDE_HIGH,prog,direct?prog.ghost:null,prog.stats,direct?support.helpers.entryOf(prog):null);
}catch(error){
if(typeof process!=='undefined'&&process.env?.APKWEB_DEBUG_JIT)console.error('JIT compile failed for',method.key,error.message,'\n',source.slice(0,2000));
return null;
}
}

}, new URL("../baseline-compiler.js?v=c69b9d5d6e0e", __base).href],
"java-arrays.js": [(__e, __r, __m) => {
__def(__e, { ByteCells: () => ByteCells, CharCells: () => CharCells, ShortCells: () => ShortCells, IntCells: () => IntCells, LongCells: () => LongCells, ELEMENT_BYTES: () => ELEMENT_BYTES, cellsClassOf: () => cellsClassOf, isPrimitiveArrayType: () => isPrimitiveArrayType, newCells: () => newCells, cellsFrom: () => cellsFrom, copyCells: () => copyCells, cellBytes: () => cellBytes, unsignedBytes: () => unsignedBytes, unsharedBytes: () => unsharedBytes, NO_FIELDS: () => NO_FIELDS });
const { APKError } = __r("apk-error.js");
const plainMap=function(fn,thisArg){const n=this.length,out=new Array(n);for(let i=0;i<n;i++)out[i]=fn.call(thisArg,this[i],i,this);return out;};
const plainConcat=function(...rest){return Array.prototype.concat.apply(Array.from(this),rest);};
const plainFlat=function(depth){return Array.prototype.flat.call(Array.from(this),depth);};
const plainFlatMap=function(fn,thisArg){return Array.prototype.flatMap.call(Array.from(this),fn,thisArg);};
const fixedSplice=function(start,deleteCount,...items){
const n=this.length;let from=start|0;if(from<0)from=Math.max(0,n+from);if(from>n)from=n;
const count=deleteCount===undefined?n-from:Math.max(0,Math.min(deleteCount|0,n-from));
if(items.length!==count)throw new APKError(`A Java array has a fixed length: splice(${start}, ${deleteCount}) with ${items.length} replacement value(s) on ${n} elements`,{kind:'java-array-fixed-length'});
const removed=this.slice(from,from+count);for(let i=0;i<count;i++)this[from+i]=items[i];return removed;
};
const noGrowth=name=>function(){throw new APKError(`A Java array has a fixed length: ${name} is not available on its elements`,{kind:'java-array-fixed-length'});};
const compat={map:plainMap,concat:plainConcat,flat:plainFlat,flatMap:plainFlatMap,splice:fixedSplice,push:noGrowth('push'),pop:noGrowth('pop'),shift:noGrowth('shift'),unshift:noGrowth('unshift')};
const adopt=klass=>{for(const[name,value]of Object.entries(compat))Object.defineProperty(klass.prototype,name,{value,writable:true,configurable:true,enumerable:false});return klass;};
const ByteCells=adopt(class ByteCells extends Int8Array{});
const CharCells=adopt(class CharCells extends Uint16Array{});
const ShortCells=adopt(class ShortCells extends Int16Array{});
const IntCells=adopt(class IntCells extends Int32Array{});
const LongCells=adopt(class LongCells extends BigInt64Array{});
const ELEMENT_BYTES={Z:1,B:1,C:2,S:2,I:4,F:4,J:8,D:8};
function cellsClassOf(type){
if(type.length!==2||type.charCodeAt(0)!==91)return null;
switch(type.charCodeAt(1)){
case 90:case 66:return ByteCells;
case 67:return CharCells;
case 83:return ShortCells;
case 73:case 70:return IntCells;
case 74:case 68:return LongCells;
default:return null;
}
}
const isPrimitiveArrayType=type=>cellsClassOf(type)!==null;
function newCells(type,length){
const klass=cellsClassOf(type);
return klass===null?new Array(length).fill(null):new klass(length);
}
function cellsFrom(type,values){
const klass=cellsClassOf(type);
if(klass===null)return Array.isArray(values)?values:Array.from(values);
if(values instanceof klass)return values;
if(ArrayBuffer.isView(values)&&values.BYTES_PER_ELEMENT===klass.BYTES_PER_ELEMENT)return new klass(values.buffer,values.byteOffset,values.length);
if(klass===LongCells){const n=values.length,out=new LongCells(n);for(let i=0;i<n;i++){const v=values[i];out[i]=typeof v==='bigint'?v:BigInt(Math.trunc(Number(v))||0);}return out;}
if(ArrayBuffer.isView(values)){const out=new klass(values.length);out.set(values);return out;}
const n=values.length,out=new klass(n);for(let i=0;i<n;i++){const v=values[i];out[i]=typeof v==='number'?v:v===true?1:v===false||v==null?0:Number(v);}return out;
}
function copyCells(cells,values){
const n=cells.length;
if(ArrayBuffer.isView(values)){
if(values.BYTES_PER_ELEMENT===cells.BYTES_PER_ELEMENT){new Uint8Array(cells.buffer,cells.byteOffset,cells.byteLength).set(new Uint8Array(values.buffer,values.byteOffset,Math.min(values.byteLength,cells.byteLength)));return cells;}
if(cells instanceof BigInt64Array){for(let i=0;i<n;i++)cells[i]=BigInt(Math.trunc(Number(values[i]))||0);return cells;}
cells.set(values.length>n?values.subarray(0,n):values);return cells;
}
if(cells instanceof BigInt64Array){for(let i=0;i<n;i++){const v=values[i];cells[i]=typeof v==='bigint'?v:BigInt(Math.trunc(Number(v))||0);}return cells;}
for(let i=0;i<n;i++){const v=values[i];cells[i]=typeof v==='number'?v:v===true?1:v===false||v==null?0:Number(v);}
return cells;
}
const cellBytes=cells=>ArrayBuffer.isView(cells)?cells.byteLength:cells.length*8;
function unsignedBytes(cells,from=0,to=cells.length){
if(ArrayBuffer.isView(cells))return new Uint8Array(cells.buffer,cells.byteOffset+from,to-from);
return Uint8Array.from(cells.slice(from,to),v=>v&255);
}
const HAS_SAB=typeof SharedArrayBuffer==='function';
function unsharedBytes(bytes){
return HAS_SAB&&ArrayBuffer.isView(bytes)&&bytes.buffer instanceof SharedArrayBuffer?new Uint8Array(bytes.buffer,bytes.byteOffset,bytes.byteLength).slice():bytes;
}
const NO_FIELDS=new(class NoFields extends Map{set(key){throw new APKError(`A Java array has no instance fields (storing ${String(key)})`,{kind:'java-array-no-fields'});}})();
Object.freeze(NO_FIELDS);

}, new URL("../java-arrays.js?v=c69b9d5d6e0e", __base).href],
});
__r("player/frame.js");
