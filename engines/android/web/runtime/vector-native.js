import { runtimeStateMap } from './runtime-state.js?v=c69b9d5d6e0e';
import { addCleaner, defineCleanerKind, closure, defineClosureKind } from './snapshot-kinds.js?v=c69b9d5d6e0e';
import { APKError } from './apk-error.js?v=c69b9d5d6e0e';
import { getSolidPaint, recordedPaint } from './paint-host.js?v=c69b9d5d6e0e';
import { getMatrixValues } from './matrix-native.js?v=c69b9d5d6e0e';
import { getColorFilterSnapshot } from './color-filter-native.js?v=c69b9d5d6e0e';
import { bitmapExtentProblem } from './bitmap-extent.js?v=c69b9d5d6e0e';

const VECTOR='Landroid/graphics/drawable/VectorDrawable;', PARSER='Landroid/util/PathParser;';
const bits=new DataView(new ArrayBuffer(4));
const f32=n=>{bits.setInt32(0,n,true);return bits.getFloat32(0,true);};
const rawFloat=n=>{bits.setFloat32(0,n,true);return bits.getInt32(0,true);};
const problem=(message,kind='vector-backend-unsupported')=>{throw new APKError(message,{kind});};
const finite=n=>{if(!Number.isFinite(n))problem('Vector geometry contains a non-finite number');return n;};
const xml=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'}[c]));
const parameters={M:2,L:2,H:1,V:1,C:6,S:4,Q:4,T:2,A:7,Z:0};
/** SVG and Android pathData share this command grammar. Keep commands for source morphing. */
function parsePath(text){
 if(typeof text!=='string'||text.length>1024*1024)problem('Invalid or oversized vector pathData','invalid-vector-path');
 const tokens=text.match(/[MmLlHhVvCcSsQqTtAaZz]|[-+]?(?:\d*\.\d+|\d+\.?\d*)(?:[eE][-+]?\d+)?/g)||[];
 if(text.replace(/[MmLlHhVvCcSsQqTtAaZz]|[-+]?(?:\d*\.\d+|\d+\.?\d*)(?:[eE][-+]?\d+)?|[\s,]/g,''))problem('Invalid vector pathData syntax','invalid-vector-path');
 const commands=[];let i=0;
 while(i<tokens.length){const verb=tokens[i++];if(!(verb.toUpperCase() in parameters))problem('Path command is missing','invalid-vector-path');const values=[];
  while(i<tokens.length&&!/^[a-z]$/i.test(tokens[i]))values.push(finite(Number(tokens[i++])));
  const size=parameters[verb.toUpperCase()];if((!size&&values.length)||(size&&(!values.length||values.length%size)))problem('Invalid vector path command arity','invalid-vector-path');
  if(verb.toUpperCase()==='A')for(let k=0;k<values.length;k+=7)if(![0,1].includes(values[k+3])||![0,1].includes(values[k+4])||values[k]<0||values[k+1]<0)problem('Invalid SVG arc flags/radii','invalid-vector-path');
  commands.push({verb,values});if(commands.length>100000)problem('Vector command count limit exceeded');
 }
 if(commands.length&&!/^[Mm]$/.test(commands[0].verb))problem('Vector path must begin with moveTo','invalid-vector-path');
 return commands;
}
const pathString=commands=>commands.map(c=>c.verb+c.values.join(' ')).join(' ');
const sameShape=(a,b)=>a.length===b.length&&a.every((c,i)=>c.verb===b[i].verb&&c.values.length===b[i].values.length);
const clone=value=>structuredClone(value);
const FULL_DEFAULTS={strokeWidth:0,strokeColor:0,strokeAlpha:1,fillColor:0,fillAlpha:1,trimPathStart:0,trimPathEnd:1,trimPathOffset:0,strokeLineCap:0,strokeLineJoin:0,strokeMiterLimit:4,fillType:0};
/**
 * The matrix of a software Canvas is [a, b, c, d, e, f] (x' = a x + c y + e, y' = b x + d y + f). Under a perspective transform (Canvas.concat / setMatrix with a matrix whose
 * third row is not 0 0 1: a View rotated about its X or Y axis drawn by its parent) it carries that row as a tail, [.., p0, p1, p2]; every consumer that hands the matrix to
 * Skia reads the tail when it is there. M := M * N for an affine N in the same layout, in place.
 */
export function preConcatCanvasMatrix(m,n){
 const [a0,b0,c0,d0,e0,f0]=m;m[0]=a0*n[0]+c0*n[1];m[1]=b0*n[0]+d0*n[1];m[2]=a0*n[2]+c0*n[3];m[3]=b0*n[2]+d0*n[3];m[4]=a0*n[4]+c0*n[5]+e0;m[5]=b0*n[4]+d0*n[5]+f0;
 if(m.length>6){const p0=m[6],p1=m[7],p2=m[8];m[6]=p0*n[0]+p1*n[1];m[7]=p0*n[2]+p1*n[3];m[8]=p0*n[4]+p1*n[5]+p2;}
}
/** The address of the core record a canvas state is bound to (vmcore/js/canvas-record.js CORE): set only on the WebAssembly core, where that record's payload is the truth for the
 *  matrix, the clip count and the save stack. Every host reaches a canvas state through VectorGraphics.get, which pulls what the core's natives changed; a host that changes the
 *  matrix, the clips or the stack pushes it back (pushCanvasMatrix, pushCanvasClips, syncCanvas) and reads the stack only after pullCanvasStack. */
const CORE=Symbol.for('apkweb canvas record');
const GROUP_DEFAULTS={rotation:0,pivotX:0,pivotY:0,scaleX:1,scaleY:1,translateX:0,translateY:0};
const groupKeys=Object.keys(GROUP_DEFAULTS), propertyKeys=Object.keys(FULL_DEFAULTS);
const states=runtimeStateMap('src/vector-native.js vector graphics');
defineClosureKind('vector graphics collection pacing',(runtime,{graphics})=>()=>{graphics.atCollection=graphics.handles.size;graphics.collectionAsked=false;});
defineCleanerKind('vector canvas handle',(runtime,{handle})=>()=>{const graphics=getVectorGraphics(runtime),object=graphics.handles.get(handle);if(object?.kind==='canvas'){graphics.handles.delete(handle);graphics.canvases.delete(handle);graphics._canvasListDirty=true;graphics.invalidateTotals();}},(runtime,{handle})=>getVectorGraphics(runtime).handles.get(handle)?.kind==='canvas');
/** Graphics handles (Canvas, vector trees and nodes, path data) created since the last collection before they ask for one (VectorGraphics.create). */
export const VECTOR_PACE_MIN=4096;
/** Per-canvas recorded draw command ceiling (hwui/Skia has no 1024-op cap; a complex Compose or View display list easily records thousands of commands in one RecordingCanvas). */
export const MAX_CANVAS_COMMANDS=65536;

export class VectorGraphics {
 // No ceiling on the handles (Android has none on Canvas, VectorDrawable trees and path data): they are freed by their owners' finalizers, i.e. by collections. So, as ART paces
 // collections by native growth (NativeAllocationRegistry), handles that doubled since the last collection (at least VECTOR_PACE_MIN more) ask for one, once per collection.
 constructor(runtime){this.runtime=runtime;this.handles=new Map();this.canvases=new Map();this._canvasList=[];this._canvasHandles=[];this._canvasListDirty=false;this.next=0x200000000n;this.commandCount=0;this.pathChars=0;this.accountedBytes=0n;this.atCollection=0;this.collectionAsked=false;this._totalBytes=0;this._totalCells=0;this._totalRasterBytes=0;this._totalsValid=false;
  (runtime.nativeCollectionHooks??=new Set()).add(closure(runtime,'vector graphics collection pacing',{graphics:this}));}
 invalidateTotals(){this._totalsValid=false;}
 noteDraw(canvas,draw){
  if(!this._totalsValid)return;
  const draws=canvas.draws,n=draws.length;let memo=canvas.drawMemo;
  if(memo===undefined){memo=canvas.drawMemo={draws,count:0,bytes:0,cells:0,rasterBytes:0,last:undefined};}
  else if(memo.draws!==draws||memo.count!==n-1||(memo.count>0&&draws[memo.count-1]!==memo.last)){this._totalsValid=false;return;}
  const cmdLen=draw.commands?.length??0,textLen=draw.text?.length??0;
  const dBytes=(draw.svg?.length??0)+cmdLen*4+textLen,dCells=draw.commands?.length??textLen,dRaster=(draw.raster?.byteSize??draw.raster?.dataURL?.length??0)+(draw.pixelData?.base64?.length??0);
  memo.bytes+=dBytes;memo.cells+=dCells;memo.rasterBytes+=dRaster;memo.count=n;memo.last=draw;
  this._totalBytes+=dBytes;this._totalCells+=dCells;this._totalRasterBytes+=dRaster;
 }
 create(kind,props={}){const handle=this.next++,entry={kind,refs:0,...props};this.handles.set(handle,entry);if(kind==='canvas'){this.canvases.set(handle,entry);this._canvasList.push(entry);this._canvasHandles.push(handle);}
  if(!this.collectionAsked&&this.handles.size-this.atCollection>Math.max(VECTOR_PACE_MIN,this.atCollection)){this.collectionAsked=true;this.runtime.requestNativeCollection?.('vector');}
  return handle;}
 release(handle){this.get(handle);const pending=[handle],seen=new Set();while(pending.length){const h=pending.pop();if(seen.has(h)||!this.handles.has(h))continue;seen.add(h);const object=this.get(h);if(object.kind==='tree')pending.push(object.root);else if(object.kind==='group')pending.push(...object.children);this.pathChars-=(object.path||'').length;this.handles.delete(h);if(this.canvases.delete(h)){this._canvasListDirty=true;this._totalsValid=false;}}}
 get(handle,kind=null){const value=this.handles.get(handle);if(!value||kind&&value.kind!==kind)problem(`Invalid ${kind||'graphics'} VM handle ${handle}`,'invalid-vector-handle');if(value[CORE])this.runtime.wasm.canvases.pull(value);return value;}
 /** The canvas state's save stack as the core's natives left it (a no-op without the core, or for a canvas no record is bound to). */
 pullCanvasStack(state){if(state[CORE])this.runtime.wasm.canvases.pullStack(state);return state;}
 /** A host changed the matrix (or the non-finite flag), the clip list, or the save stack (after pullCanvasStack, or replacing it): the bound record takes it. */
 pushCanvasMatrix(state){if(state[CORE])this.runtime.wasm.canvases.pushMatrix(state);}
 pushCanvasClips(state){if(state[CORE])this.runtime.wasm.canvases.pushClips(state);}
 syncCanvas(state){if(state[CORE])this.runtime.wasm.canvases.sync(state);}
 /** Canvas record `ref` made canvas `handle` (its constructor, a Picture's recording canvas, setBitmap(null)): on the core the record is bound to its state (vmcore/js/canvas-record.js). */
 bindCanvas(ref,handle){const records=this.runtime.wasm?.canvases;if(records)records.bind(ref,this.get(handle,'canvas'),handle);}
 /** Canvas record `ref` is about to take another handle than `handle` (setBitmap): it is unbound from that handle's state first. */
 unbindCanvas(ref,handle){const records=this.runtime.wasm?.canvases;if(records)records.unbind(ref,handle==null?null:this.handles.get(handle)??null);}
 copy(handle,kind){const value=clone(this.get(handle,kind));value.refs=0;return this.create(kind,value);}
 setPath(handle,text){const value=this.get(handle);const commands=parsePath(text);this.pathChars+=text.length-(value.path||'').length;if(this.pathChars>8*1024*1024)problem('Aggregate vector path storage limit exceeded');value.commands=commands;value.path=pathString(commands);}
 snapshot(handle,{width=null,height=null,mirrored=false}={}){
  const tree=this.get(handle,'tree');width??=tree.viewportWidth;height??=tree.viewportHeight;
  if(!(width>0&&height>0&&tree.viewportWidth>0&&tree.viewportHeight>0))problem('Vector dimensions and viewport must be positive');
  const seen=new Set();let serial=0,pathCount=0;
  const color=(argb,alpha)=>{const v=argb>>>0;return {color:'#'+(v&0xffffff).toString(16).padStart(6,'0'),alpha:((v>>>24)/255)*alpha};};
  const render=(nodeHandle,depth=0)=>{
   if(depth>128||seen.has(nodeHandle))problem('Cyclic/excessive vector tree');seen.add(nodeHandle);const node=this.get(nodeHandle);let result='';
   if(node.kind==='group'){
    const p=node.props;let body='',clips=0;
    for(const child of node.children){const object=this.get(child);if(object.kind==='clip'){
     const id=`vector-clip-${serial++}`;body+=`<defs><clipPath id="${id}"><path d="${xml(object.path||'')}"/></clipPath></defs><g clip-path="url(#${id})">`;clips++;
    }else body+=render(child,depth+1);}
    body+='</g>'.repeat(clips);result=`<g transform="translate(${p.translateX+p.pivotX} ${p.translateY+p.pivotY}) rotate(${p.rotation}) scale(${p.scaleX} ${p.scaleY}) translate(${-p.pivotX} ${-p.pivotY})">${body}</g>`;
   }else if(node.kind==='full'){
    const p=node.props;if((p.trimPathStart!==0||p.trimPathEnd!==1)&&!this.runtime.skia?.rasterizeCanvas)problem('Vector trimPath requires a measured-path backend (the Skia raster backend); the SVG fallback cannot trim');   // with Skia the recorded vector state is rasterized by sourceVector, which trims the path (SkPathMeasure)
    
    if(![0,1].includes(p.fillType))problem('Unsupported vector fill rule');
    const fill=color(p.fillColor,p.fillAlpha),stroke=color(p.strokeColor,p.strokeAlpha);pathCount++;
    result=`<path d="${xml(node.path||'')}" fill="${fill.color}" fill-opacity="${fill.alpha}" fill-rule="${p.fillType?'evenodd':'nonzero'}" stroke="${stroke.color}" stroke-opacity="${stroke.alpha}" stroke-width="${p.strokeWidth}" stroke-linecap="${['butt','round','square'][p.strokeLineCap]||problem('Invalid stroke cap')}" stroke-linejoin="${['miter','round','bevel'][p.strokeLineJoin]||problem('Invalid stroke join')}" stroke-miterlimit="${p.strokeMiterLimit}"/>`;
   }else problem(`Cannot render vector node ${node.kind}`);
   seen.delete(nodeHandle);return result;
  };
  const body=render(tree.root);const transform=mirrored?` transform="translate(${tree.viewportWidth} 0) scale(-1 1)"`:'';
  const svg=`<svg xmlns="http://www.w3.org/2000/svg" width="${finite(width)}" height="${finite(height)}" viewBox="0 0 ${tree.viewportWidth} ${tree.viewportHeight}" preserveAspectRatio="none"${tree.antiAlias?'':' shape-rendering="crispEdges"'}><g opacity="${tree.alpha}"${transform}>${body}</g></svg>`;
  return {kind:'svg',svg,width,height,viewportWidth:tree.viewportWidth,viewportHeight:tree.viewportHeight,pathCount,source:'AOSP-VectorDrawable-DEX/web-native-graphics'};
 }
 snapshotDrawable(receiver){const vm=this.runtime,object=vm.object(receiver);const state=object.fields.get(`${VECTOR}->mVectorState:Landroid/graphics/drawable/VectorDrawable$VectorDrawableState;`);if(!state)problem('VectorDrawable state is absent');
  const fields=vm.object(state).fields,tree=fields.get('Landroid/graphics/drawable/VectorDrawable$VectorDrawableState;->mNativeTree:Lcom/android/internal/util/VirtualRefBasePtr;');
  for(const [key,value]of [...object.fields,...fields])if(/->(?:mTint|mTintFilter|mColorFilter|mBlendModeColorFilter):/.test(key)&&value!==null&&value!==0)problem('Vector tint/color filter requires a web color-filter backend');
  const handle=vm.object(tree).fields.get('Lcom/android/internal/util/VirtualRefBasePtr;->mNativePtr:J');
  return this.snapshot(handle,{width:fields.get('Landroid/graphics/drawable/VectorDrawable$VectorDrawableState;->mBaseWidth:I'),height:fields.get('Landroid/graphics/drawable/VectorDrawable$VectorDrawableState;->mBaseHeight:I')});
 }
 createCanvas(){return this.create('canvas',{draws:[],matrix:[1,0,0,1,0,0],stack:[]});}
 /** The native canvas of a Java object (a Canvas, a Bitmap, a Picture's recording) goes with it: a cleaner on the owner's record releases the handle when the collector frees the owner,
  *  as Android's NativeAllocationRegistry frees an SkCanvas / SkBitmap. Without it every Canvas ever created kept its recorded draws (and their rasters) for the life of the VM. */
 releaseWithOwner(owner,handle){addCleaner(this.runtime,this.runtime.object(owner),'vector canvas handle',{handle});}
 canvasDraws(handle){return this.get(handle,'canvas').draws.slice();}
 captureVector(handle){const tree=this.get(handle,'tree'),active=new Set();let count=0;const capture=(pointer,depth=0)=>{if(depth>128||active.has(pointer)||++count>20000)problem('Cyclic/excessive vector draw snapshot');active.add(pointer);const node=this.get(pointer),copy={kind:node.kind,props:{...node.props},path:node.path??''};if(node.kind==='group')copy.children=node.children.map(child=>capture(child,depth+1));active.delete(pointer);return copy;};return {...tree,root:capture(tree.root)};}
 /** Updates aggregate recorded draw bytes, Skia geometry/text cells, and raster bytes across live canvases without allocating. */
 syncTotals(){
  let bytes=0,cells=0,rasterBytes=0;
  const list=this._canvasList,cHandles=this._canvasHandles,handles=this.handles;
  let write=0;
  for(let k=0;k<list.length;k++){
   const object=list[k],h=cHandles[k];
   if(handles.get(h)!==object){this.canvases.delete(h);continue;}
   if(write!==k){list[write]=object;cHandles[write]=h;}
   write++;
   const draws=object.draws,n=draws.length;let memo=object.drawMemo;
   if(memo===undefined||memo.draws!==draws||memo.count>n||(memo.count>0&&draws[memo.count-1]!==memo.last))memo=object.drawMemo={draws,count:0,bytes:0,cells:0,rasterBytes:0,last:undefined};
   for(let i=memo.count;i<n;i++){
    const draw=draws[i],cmdLen=draw.commands?.length??0,textLen=draw.text?.length??0;
    memo.bytes+=(draw.svg?.length??0)+cmdLen*4+textLen;
    memo.cells+=draw.commands?.length??textLen;
    memo.rasterBytes+=(draw.raster?.byteSize??draw.raster?.dataURL?.length??0)+(draw.pixelData?.base64?.length??0);
   }
   memo.count=n;memo.last=n?draws[n-1]:undefined;bytes+=memo.bytes;cells+=memo.cells;rasterBytes+=memo.rasterBytes;
  }
  if(write!==list.length){list.length=write;cHandles.length=write;}
  this._canvasListDirty=false;
  this._totalBytes=bytes;this._totalCells=cells;this._totalRasterBytes=rasterBytes;this._totalsValid=true;
 }
 /** Sums recorded draw bytes, Skia geometry/text cells, and raster bytes across live canvases (incremental per-canvas memo; handles external draws/handles mutations safely). */
 canvasTotals(){
  this.syncTotals();
  return {bytes:this._totalBytes,cells:this._totalCells,rasterBytes:this._totalRasterBytes};
 }
 /** Checks an aggregate recorded draw storage total against the limit. */
 checkDrawStorage(used){if(used>32*1024*1024)problem('Aggregate recorded graphics storage limit exceeded');}
 /** Every recorded command checks the storage of all live canvases' draws plus `extra` against the limit. */
 reserveDrawStorage(extra){
  this.syncTotals();
  this.checkDrawStorage(extra+this._totalBytes);
 }
 recordedSkiaCells(){this.syncTotals();return this._totalCells;}
 recordedRasterBytes(){this.syncTotals();return this._totalRasterBytes;}
 resetCanvas(receiver,width=null,height=null){const canvas=this.get(this.runtime.object(receiver).nativeCanvasHandle,'canvas');canvas.draws.length=0;this._totalsValid=false;canvas.matrix=[1,0,0,1,0,0];canvas.stack.length=0;canvas.clips=[];canvas.nonFinite=false;canvas.reorderBarrier=false;if(width!==null)canvas.width=width;if(height!==null)canvas.height=height;this.syncCanvas(canvas);}
 snapshotCanvas(receiver,width,height,options){
  if(!(Number.isFinite(width)&&Number.isFinite(height)&&width>0&&height>0))problem('Invalid canvas snapshot extent');
  {const extent=bitmapExtentProblem(Math.ceil(width),Math.ceil(height),4);if(extent)problem(`Invalid canvas snapshot extent (${width}x${height}): ${extent}`);}
  if(this.runtime.skia?.rasterizeCanvas)return this.runtime.skia.rasterizeCanvas(this.runtime,this,receiver,width,height,options);
  const handle=this.runtime.object(receiver).nativeCanvasHandle,draws=this.get(handle,'canvas').draws;
  if(draws.some(draw=>draw.matrix.length>6))problem('A perspective Canvas transform needs the Skia raster backend (the SVG canvas snapshot is affine)');
  const body=draws.map(draw=>`<g transform="matrix(${draw.matrix.join(' ')})"><g transform="translate(${draw.x} ${draw.y})">${draw.svg}</g></g>`).join('');
  return {kind:'svg',svg:`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${body}</svg>`,width,height,drawCalls:draws.length,source:'original-Drawable.draw/web-software-canvas'};
 }
}
export function getVectorGraphics(runtime){if(!states.has(runtime))states.set(runtime,new VectorGraphics(runtime));return states.get(runtime);}

/** Registered exact native declarations only. Runtime dispatch additionally enforces boot origin. */
export function createVectorNativeBindings(){
 const bindings=new Map();
 const add=(owner,name,parameters,result,fn)=>bindings.set(`${owner}->${name}(${parameters.join('')})${result}`,(vm,args)=>{
  const decoded=args.map((v,i)=>parameters[i]==='F'?f32(v):v);let answer;
  try{answer=fn(getVectorGraphics(vm),decoded,vm);}catch(error){if(error.details?.kind==='invalid-vector-path')vm.throwJava('Ljava/lang/IllegalArgumentException;',error.message);throw error;}
  return result==='F'?rawFloat(answer):answer;
 });
 const vector=(name,p,r,fn)=>add(VECTOR,name,p,r,fn),parser=(name,p,r,fn)=>add(PARSER,name,p,r,fn);
 for(const [suffix,kind]of [['Group','group'],['FullPath','full'],['ClipPath','clip']]){
  const empty=g=>g.create(kind,{props:clone(kind==='group'?GROUP_DEFAULTS:FULL_DEFAULTS),children:[],path:'',commands:[]});
  // hwui Group(const Group&) / FullPath(const FullPath&) / ClipPath(const ClipPath&) (VectorDrawable.cpp): the name and the properties of the source node, never its children: the
  // Java VGroup copy constructor adds copies of the children itself (nAddChild). A copied group that kept the source's children drew the source's paths too, under the copies.
  vector('nCreate'+suffix,[],'J',g=>empty(g));vector('nCreate'+suffix,['J'],'J',(g,[h])=>{const node=g.copy(h,kind);if(kind==='group')g.get(node,'group').children=[];return node;});
 }
 vector('nCreateTree',['J'],'J',(g,[root])=>{g.get(root,'group');return g.create('tree',{root,viewportWidth:0,viewportHeight:0,alpha:1,antiAlias:true,allowCaching:true});});
 vector('nCreateTreeFromCopy',['J','J'],'J',(g,[source,root])=>{const tree=clone(g.get(source,'tree'));g.get(root,'group');return g.create('tree',{...tree,root,refs:0});});
 vector('nAddChild',['J','J'],'V',(g,[parent,child])=>{const group=g.get(parent,'group');g.get(child);if(group.children.length>=20000)problem('Vector child limit exceeded');group.children.push(child);});
 vector('nSetName',['J','Ljava/lang/String;'],'V',(g,[h,name])=>{if(typeof name!=='string'||name.length>65536)problem('Invalid vector name');g.get(h).name=name;});
 vector('nSetPathString',['J','Ljava/lang/String;','I'],'V',(g,[h,text,length])=>{if(text?.length!==length)problem('Invalid vector path string length');g.setPath(h,text);});
 vector('nSetPathData',['J','J'],'V',(g,[h,data])=>g.setPath(h,g.get(data,'pathData').path));
 vector('nSetRendererViewportSize',['J','F','F'],'V',(g,[h,w,v])=>{const t=g.get(h,'tree');t.viewportWidth=finite(w);t.viewportHeight=finite(v);});
 vector('nSetRootAlpha',['J','F'],'Z',(g,[h,a])=>{const tree=g.get(h,'tree'),changed=tree.alpha!==a;tree.alpha=finite(a);return changed?1:0;});
 vector('nGetRootAlpha',['J'],'F',(g,[h])=>g.get(h,'tree').alpha);
 for(const [name,field]of [['nSetAntiAlias','antiAlias'],['nSetAllowCaching','allowCaching']])vector(name,['J','Z'],'V',(g,[h,v])=>{g.get(h,'tree')[field]=!!v;});
 vector('nUpdateGroupProperties',['J',...Array(7).fill('F')],'V',(g,[h,...values])=>{const p=g.get(h,'group').props;groupKeys.forEach((key,i)=>p[key]=finite(values[i]));});
 vector('nGetGroupProperties',['J','[F','I'],'Z',(g,[h,array,length],vm)=>{if(length!==7||vm.array(array).elements.length<length)return 0;vm.array(array).cells.set(groupKeys.map(k=>rawFloat(g.get(h,'group').props[k])));return 1;});
 vector('nUpdateFullPathProperties',['J','F','I','F','I','F','F','F','F','F','I','I','I'],'V',(g,[h,...values])=>{
  const order=['strokeWidth','strokeColor','strokeAlpha','fillColor','fillAlpha','trimPathStart','trimPathEnd','trimPathOffset','strokeMiterLimit','strokeLineCap','strokeLineJoin','fillType'];const p=g.get(h,'full').props;order.forEach((key,i)=>p[key]=finite(values[i]));});
 vector('nGetFullPathProperties',['J','[B','I'],'Z',(g,[h,array,length],vm)=>{if(length!==48||vm.array(array).elements.length<length)return 0;const buf=new DataView(new ArrayBuffer(48)),p=g.get(h,'full').props;propertyKeys.forEach((key,i)=>{if(['strokeColor','fillColor','strokeLineCap','strokeLineJoin','fillType'].includes(key))buf.setInt32(i*4,p[key],true);else buf.setFloat32(i*4,p[key],true);});vm.array(array).cells.set(new Int8Array(buf.buffer));return 1;});
 for(const [kind,keys]of [['group',groupKeys],['full',propertyKeys]])for(const property of keys){const suffix=property[0].toUpperCase()+property.slice(1),integer=['strokeColor','fillColor','strokeLineCap','strokeLineJoin','fillType'].includes(property),type=integer?'I':'F';
  if(kind==='full'&&!['strokeWidth','strokeColor','strokeAlpha','fillColor','fillAlpha','trimPathStart','trimPathEnd','trimPathOffset'].includes(property))continue;
  vector('nGet'+suffix,['J'],type,(g,[h])=>g.get(h,kind).props[property]);vector('nSet'+suffix,['J',type],'V',(g,[h,v])=>{g.get(h,kind).props[property]=finite(v);});}
 for(const name of ['nUpdateFullPathFillGradient','nUpdateFullPathStrokeGradient'])vector(name,['J','J'],'V',(g,[h,gradient])=>{g.get(h,'full');if(gradient!==0n)problem('Vector gradient requires a web shader backend');});
 parser('nCreateEmptyPathData',[],'J',g=>g.create('pathData',{path:'',commands:[]}));
 parser('nCreatePathData',['J'],'J',(g,[h])=>g.copy(h,'pathData'));
 parser('nCreatePathDataFromString',['Ljava/lang/String;','I'],'J',(g,[text,length])=>{if(text?.length!==length)problem('Invalid pathData string length');const h=g.create('pathData');g.setPath(h,text);return h;});
 parser('nSetPathData',['J','J'],'V',(g,[to,from])=>g.setPath(to,g.get(from,'pathData').path));
 parser('nCanMorph',['J','J'],'Z',(g,[a,b])=>sameShape(g.get(a,'pathData').commands,g.get(b,'pathData').commands)?1:0);
 parser('nInterpolatePathData',['J','J','J','F'],'Z',(g,[to,a,b,t])=>{const from=g.get(a,'pathData').commands,target=g.get(b,'pathData').commands;if(!sameShape(from,target))return 0;const commands=from.map((c,i)=>({verb:c.verb,values:c.values.map((n,j)=>finite(n*(1-t)+target[i].values[j]*t))}));g.setPath(to,pathString(commands));return 1;});
 parser('nFinalize',['J'],'V',(g,[h])=>{g.get(h,'pathData');g.handles.delete(h);});
 parser('nParseStringForPath',['J','Ljava/lang/String;','I'],'V',(g,[handle,text,length],vm)=>{if(typeof text!=='string'||text.length!==length||length>1000000)problem('Invalid bounded SVG pathData input');if(!vm.skiaHost?.parsePath)problem('PathParser requires the verified Skia Path backend');vm.skiaHost.parsePath(handle,text);});
 parser('nCreatePathFromPathData',['J','J'],'V',(g,[handle,data],vm)=>{if(!vm.skiaHost?.parsePath)problem('PathParser requires the verified Skia Path backend');vm.skiaHost.parsePath(handle,g.get(data,'pathData').path);});
 vector('nDraw',['J','J','J','Landroid/graphics/Rect;','Z','Z'],'I',(g,[tree,canvas,filter,rect,mirror],vm)=>{
  const colorFilter=getColorFilterSnapshot(vm,filter);if(colorFilter&&!vm.skia?.rasterizeCanvas)problem('Filtered vectors require the original Skia raster backend');const fields=vm.object(rect).fields,get=n=>fields.get(`Landroid/graphics/Rect;->${n}:I`)??0,w=get('right')-get('left'),h=get('bottom')-get('top');if(w<=0||h<=0)return 0;
  {const extent=bitmapExtentProblem(Math.ceil(w),Math.ceil(h),4);if(extent)problem(`Vector raster: ${extent}`);}/* as large as a bitmap may be (src/bitmap-extent.js) */const draw=g.snapshot(tree,{width:w,height:h,mirrored:!!mirror});draw.colorFilter=colorFilter;draw.x=get('left');draw.y=get('top');const output=g.get(canvas,'canvas');draw.matrix=output.matrix.slice();draw.clips=(output.clips??[]).slice();draw.vectorTree=tree;draw.vectorState=g.captureVector(tree);draw.mirrored=!!mirror;if(output.draws.length>=MAX_CANVAS_COMMANDS)problem('Vector canvas command limit exceeded');g.reserveDrawStorage(draw.svg.length);output.draws.push(draw);g.noteDraw(output,draw);return Math.ceil(w*h);
 });
 for(const [name,delta]of [['nIncStrong',1],['nDecStrong',-1]])add('Lcom/android/internal/util/VirtualRefBasePtr;',name,['J'],'V',(g,[h])=>{const object=g.get(h);if(object.refs+delta<0)problem('Unbalanced vector handle release');object.refs+=delta;if(!object.refs&&delta<0)g.release(h);});
 for(const [name,delta]of [['registerNativeAllocation',1n],['registerNativeFree',-1n]])add('Ldalvik/system/VMRuntime;',name,['J'],'V',(g,args,vm)=>{
  // dalvik.system.VMRuntime.registerNativeAllocation(long) / registerNativeFree(long) (art runtime/native/dalvik_system_VMRuntime.cc): a negative size is a RuntimeException
  // ("allocation size negative N"); otherwise the bytes are added to, or taken from, what the heap has registered (Heap::RegisterNativeAllocation / RegisterNativeFree: a free of
  // more than is registered leaves zero), and growth paces the collector. There is no ceiling: an app and the framework's own classes (VectorDrawable, Bitmap owners, Compose
  // layers) register whatever native memory they hold, and a fixed 64 MiB cap here ended the run of an app that registered more. The instance native gets its receiver first.
  const bytes=args[1];if(typeof bytes!=='bigint')problem('Invalid VM native allocation accounting');
  if(bytes<0n)vm.throwJava('Ljava/lang/RuntimeException;',`allocation size negative ${bytes}`);
  const amount=bytes>BigInt(Number.MAX_SAFE_INTEGER)?Number.MAX_SAFE_INTEGER:Number(bytes);
  if(delta>0n)g.accountedBytes+=bytes;else g.accountedBytes-=bytes<g.accountedBytes?bytes:g.accountedBytes;
  vm.nativeBytesRegistered?.(delta>0n?amount:-amount);});
 return bindings;
}

/** Software Canvas system boundary; drawable algorithms still execute their boot DEX. */
export function createVectorCanvasHost(){
 const owner='Landroid/graphics/Canvas;',keys=new Set(['<init>()V','getNativeCanvasWrapper()J','isHardwareAccelerated()Z','save()I','restore()V','restoreToCount(I)V','getSaveCount()I','translate(FF)V','scale(FF)V','rotate(F)V','rotate(FFF)V','scale(FFFF)V','setMatrix(Landroid/graphics/Matrix;)V','skew(FF)V','getDensity()I','setDensity(I)V','drawRect(Landroid/graphics/Rect;Landroid/graphics/Paint;)V','drawRect(FFFFLandroid/graphics/Paint;)V'].map(s=>owner+'->'+s));
 return {
  supports:key=>keys.has(key),canAllocate:type=>type===owner,parent:type=>type===owner?'Ljava/lang/Object;':null,
  invoke(runtime,method,args){
   const object=runtime.object(args[0]),graphics=getVectorGraphics(runtime),name=method.name;
   if(name==='<init>'){if(object.nativeCanvasHandle)problem('Canvas is already initialized');object.nativeCanvasHandle=graphics.createCanvas();graphics.releaseWithOwner(args[0],object.nativeCanvasHandle);object.canvasDensity=160;graphics.bindCanvas(args[0],object.nativeCanvasHandle);return;}
   runtime.skiaHost?.bitmaps?.flattenFullCanvas(object.nativeCanvasHandle);   // a Bitmap's command list is folded into one pixel command before it reaches the command limit
   const canvas=graphics.get(object.nativeCanvasHandle,'canvas');
   if(name==='getNativeCanvasWrapper')return object.nativeCanvasHandle;
   if(name==='isHardwareAccelerated')return 0;
   if(name==='getDensity')return object.canvasDensity;
   if(name==='setDensity'){object.canvasDensity=args[1];return;}
   if(name==='drawRect'){
    let left,top,right,bottom,paint;
    if(method.parameters.length===2){const fields=runtime.object(args[1]).fields,get=n=>fields.get(`Landroid/graphics/Rect;->${n}:I`)??0;left=get('left');top=get('top');right=get('right');bottom=get('bottom');paint=args[2];}
    else{[left,top,right,bottom]=args.slice(1,5).map(f32);paint=args[5];}
    for(const n of [left,top,right,bottom])finite(n);
    const width=right-left,height=bottom-top;if(width<=0||height<=0)return;if(width*height>16*1024*1024)problem('Canvas rectangle exceeds VM extent limit');
    const solid=getSolidPaint(runtime,paint);if(solid.maskFilter&&solid.maskFilter.blur?.style!==0)problem('BlurMaskFilter styles other than Blur.NORMAL are not implemented for Canvas.drawRect');if(canvas.draws.length>=MAX_CANVAS_COMMANDS)problem('Canvas command limit exceeded');
    if(![0,1,2].includes(solid.style))problem('Unsupported Paint style');
    // BlurMaskFilter(radius, Blur.NORMAL): a Gaussian blur of the shape with Skia's sigma (the Skia replay applies it from the paint; the SVG carries the same blur)
    const blur=solid.maskFilter?.blur??null,spread=blur?Math.ceil(blur.sigma*3):0,blurFilter=blur?`<filter id="blur" filterUnits="userSpaceOnUse" x="${-spread}" y="${-spread}" width="${width+2*spread}" height="${height+2*spread}"><feGaussianBlur stdDeviation="${blur.sigma}"/></filter>`:'';
    const fill=solid.style===1?'none':solid.color,stroke=solid.style===0?'':` stroke="${solid.color}" stroke-opacity="${solid.alpha}" stroke-width="${solid.strokeWidth||1}" stroke-miterlimit="${solid.strokeMiter}" stroke-linecap="${['butt','round','square'][solid.strokeCap]}" stroke-linejoin="${['miter','round','bevel'][solid.strokeJoin]}"${solid.strokeWidth===0?' vector-effect="non-scaling-stroke"':''}`;
    const svg=`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" overflow="visible">${blurFilter}<rect width="${width}" height="${height}" fill="${fill}" fill-opacity="${solid.alpha}"${stroke}${solid.flags&1?'':' shape-rendering="crispEdges"'}${blur?' filter="url(#blur)"':''}/></svg>`;graphics.reserveDrawStorage(svg.length);const entry={kind:'svg',svg,x:left,y:top,width,height,matrix:canvas.matrix.slice(),clips:(canvas.clips??[]).slice(),argb:solid.argb,paint:recordedPaint(solid),source:'original-Drawable.draw/web-Paint/Canvas'};canvas.draws.push(entry);graphics.noteDraw(canvas,entry);return;
   }
   if(name==='getSaveCount')return graphics.pullCanvasStack(canvas).stack.length+1;
   if(name==='save'){graphics.pullCanvasStack(canvas);if(canvas.stack.length>=256)problem('Canvas save stack limit exceeded');const count=canvas.stack.length+1;canvas.stack.push({matrix:canvas.matrix.slice(),clips:(canvas.clips??[]).slice(),saveMatrix:true,saveClips:true,layer:false,nonFinite:!!canvas.nonFinite});graphics.syncCanvas(canvas);return count;}   // the level the Skia host and the core's save keep (vmcore/js/canvas-record.js)
   if(name==='restore'||name==='restoreToCount'){
    graphics.pullCanvasStack(canvas);const count=name==='restore'?canvas.stack.length:args[1];if(count<1||count>canvas.stack.length+1)runtime.throwJava('Ljava/lang/IllegalStateException;','Underflow in restore');
    while(canvas.stack.length+1>count){const state=canvas.stack.pop();if(state.saveMatrix!==false){canvas.matrix=state.matrix??state;canvas.nonFinite=!!state.nonFinite;}if(state.saveClips!==false)canvas.clips=state.clips??[];}graphics.syncCanvas(canvas);return;   // as the Skia host's restore and the core's: the matrix with its non-finite flag, the clips
   }
   try{   // the matrix operations: what they change goes to the record bound to the canvas (pushCanvasMatrix), also when they fail half way
   if(name==='setMatrix'){   // Canvas.setMatrix(Matrix): replaces the current transform (null = identity); a perspective matrix keeps its third row (see preConcatCanvasMatrix)
    canvas.matrix.length=6;
    if(args[1]===null||args[1]===0){canvas.matrix[0]=1;canvas.matrix[1]=0;canvas.matrix[2]=0;canvas.matrix[3]=1;canvas.matrix[4]=0;canvas.matrix[5]=0;return;}
    const v=getMatrixValues(runtime,args[1]);
    canvas.matrix[0]=finite(v[0]);canvas.matrix[1]=finite(v[3]);canvas.matrix[2]=finite(v[1]);canvas.matrix[3]=finite(v[4]);canvas.matrix[4]=finite(v[2]);canvas.matrix[5]=finite(v[5]);
    if(v[6]!==0||v[7]!==0||v[8]!==1)canvas.matrix.push(finite(v[6]),finite(v[7]),finite(v[8]));return;
   }
   if((name==='rotate'&&method.parameters.length===3)||(name==='scale'&&method.parameters.length===4)){   // about a pivot: M * T(px,py) * op * T(-px,-py)
    const v=args.slice(1).map(w=>finite(f32(w))),m=canvas.matrix;let n;
    if(name==='rotate'){const radians=v[0]*Math.PI/180,s=Math.sin(radians),k=Math.cos(radians);n=[k,s,-s,k,v[1]-k*v[1]+s*v[2],v[2]-s*v[1]-k*v[2]];}
    else n=[v[0],0,0,v[1],v[2]-v[0]*v[2],v[3]-v[1]*v[3]];
    preConcatCanvasMatrix(m,n);return;
   }
   const matrix=canvas.matrix,[a,b,c,d,e,f]=matrix,x=finite(f32(args[1])),y=method.parameters.length>1?finite(f32(args[2])):0;
   if(matrix.length>6&&['translate','scale','skew','rotate'].includes(name)){   // a canvas under a perspective transform: the same operation with the third row carried along
    const radians=x*Math.PI/180;preConcatCanvasMatrix(matrix,name==='translate'?[1,0,0,1,x,y]:name==='scale'?[x,0,0,y,0,0]:name==='skew'?[1,y,x,1,0,0]:[Math.cos(radians),Math.sin(radians),-Math.sin(radians),Math.cos(radians),0,0]);return;
   }
   if(name==='translate'){matrix[4]=a*x+c*y+e;matrix[5]=b*x+d*y+f;return;}
   if(name==='scale'){matrix[0]=a*x;matrix[1]=b*x;matrix[2]=c*y;matrix[3]=d*y;return;}
   if(name==='skew'){matrix[0]=a+c*y;matrix[1]=b+d*y;matrix[2]=a*x+c;matrix[3]=b*x+d;return;}   // M x [1 sx 0; sy 1 0]: Canvas.skew(sx, sy)
   if(name==='rotate'){const radians=x*Math.PI/180,s=Math.sin(radians),cos=Math.cos(radians);matrix[0]=a*cos+c*s;matrix[1]=b*cos+d*s;matrix[2]=c*cos-a*s;matrix[3]=d*cos-b*s;return;}
   problem(`Unsupported Canvas operation ${name}`);
   }finally{graphics.pushCanvasMatrix(canvas);}
  },
 };
}
