import { addCleaner, defineCleanerKind, defineSkiaClass, defineSkiaKind, describeSkia } from './snapshot-kinds.js?v=c69b9d5d6e0e';
import { runtimeStateMap } from './runtime-state.js?v=c69b9d5d6e0e';
import {APKError} from './apk-runtime.js?v=c69b9d5d6e0e';
import {getVectorGraphics,preConcatCanvasMatrix,MAX_CANVAS_COMMANDS} from './vector-native.js?v=c69b9d5d6e0e';
import {getSolidPaint,getPaintState,pushPaintState,recordedPaint} from './paint-host.js?v=c69b9d5d6e0e';
import {createMatrixAllocationHost,getMatrixValues,disposeMatrixScratch} from './matrix-native.js?v=c69b9d5d6e0e';
import {measureSkiaRun,measureSkiaRunAdvances,measureSkiaTextBounds,drawSkiaTextRun,drawSkiaTextRunCommand,drawSkiaParagraph,measureSkiaShapedText,disposeShapedRuns,disposeParagraphCache,parseFontFeatureSettings} from './skia-paragraph.js?v=c69b9d5d6e0e';
import {DEFAULT_SYSTEM_FAMILY,systemFamilyOf} from './system-fonts.js?v=c69b9d5d6e0e';
import {getRenderNodeSnapshot,getRenderNodeReadOnly,renderNodeShadowCaster,renderLightInfo,renderNodeStretchMatrix,disposeRenderNodeScratch} from './rendernode-native.js?v=c69b9d5d6e0e';
import {makeSkiaColorFilter} from './color-filter-native.js?v=c69b9d5d6e0e';
import {createBitmapHost} from './bitmap-host.js?v=c69b9d5d6e0e';
import { gcRoot, markNoJavaRefs, withGcRootOwner } from './heap-gc.js?v=c69b9d5d6e0e';
import {sha256Hex} from './sha256-sync.js?v=c69b9d5d6e0e';
import {colorLongToArgb} from './color-long.js?v=c69b9d5d6e0e';
import {sfntMember,sfntAxes,sfntStyle,sfntBounds} from './sfnt.js?v=c69b9d5d6e0e';
import {GpuRasterError,bitmapRasterUsable,SHARED_MAX} from './gpu-raster.js?v=c69b9d5d6e0e';
import {renderNodeByHandle} from './rendernode-native.js?v=c69b9d5d6e0e';
import {transformPaint,transformColor,transformColorInverse,bitmapPalette,fillColorsPalette,bitmapShouldInvert,invertLightnessPixels,invertLightnessColor,nodeTransform} from './force-dark.js?v=c69b9d5d6e0e';
import {BUCKET} from './time-breakdown.js?v=c69b9d5d6e0e';
import { bitmapExtentProblem } from './bitmap-extent.js?v=c69b9d5d6e0e';
const PATH='Landroid/graphics/Path;',CANVAS='Landroid/graphics/Canvas;';
const MAX_REPLAY_COMMANDS=262144;
const isClosingDrawOp=op=>op==='layerEnd'||op==='reorderEnd'||op==='usageEnd';
const isIdentityCommandMatrix=m=>!m||(m[0]===1&&m[1]===0&&m[2]===0&&m[3]===1&&m[4]===0&&m[5]===0&&(m.length<=6||(m[6]===0&&m[7]===0&&m[8]===1)));
const isTranslationCommandMatrix=m=>!!m&&m[0]===1&&m[1]===0&&m[2]===0&&m[3]===1&&(m.length<=6||(m[6]===0&&m[7]===0&&m[8]===1));
const isIdentitySkiaMatrix=m=>!m||(m.length===9&&m[0]===1&&m[1]===0&&m[2]===0&&m[3]===0&&m[4]===1&&m[5]===0&&m[6]===0&&m[7]===0&&m[8]===1);
const scaleArgbAlpha=(argbVal,mult)=>{if(mult>=254.5/255)return argbVal>>>0;const u=argbVal>>>0,a=Math.max(0,Math.min(255,Math.round(((u>>>24)&255)*mult)));return((a<<24)|(u&0x00ffffff))>>>0;};
const scalePaintAlpha=(paintObj,mult)=>(!paintObj||mult>=254.5/255)?paintObj:{...paintObj,argb:scaleArgbAlpha(paintObj.argb,mult)};
const canPropagateAlpha=list=>{if(!Array.isArray(list))return false;for(const op of list){if(op.op==='layerBegin'||op.op==='picture'||op.op==='ripple'||op.op==='circleProps'||op.op==='roundRectProps')return false;}return true;};
const ALPHA_RASTER_PAINT={argb:0xff000000,flags:0,style:0,strokeWidth:0,strokeMiter:4,strokeCap:0,strokeJoin:0,blendMode:3};
const bits=new DataView(new ArrayBuffer(4));const number=n=>{bits.setInt32(0,n,true);return bits.getFloat32(0,true);};
const fail=message=>{throw new APKError(message,{kind:'skia-backend-unsupported'});};
const matrix=m=>[m[0],m[2],m[4],m[1],m[3],m[5],m[6]??0,m[7]??0,m[8]??1];   // the canvas matrix [a,b,c,d,e,f] with its perspective row as a tail when it has one (vector-native.js preConcatCanvasMatrix)
const finite=values=>{if(values.some(v=>!Number.isFinite(v)))fail('Non-finite Skia geometry');return values;};
const MATRIX_OPS=new Set(['concat','translate','scale','rotate','skew','setMatrix']),CLIP_OPS=new Set(['clipRect','clipPath','clipOutRect','clipOutPath']);
const NON_FINITE_PATH_OPS=new Set(['moveTo','lineTo','quadTo','cubicTo','rMoveTo','rLineTo','rQuadTo','rCubicTo','arcTo','addArc','addRect','addOval','addCircle','addRoundRect','offset','setLastPoint']);
const argb=(CK,color,alpha=1)=>{const c=color>>>0;return CK.Color((c>>>16)&255,(c>>>8)&255,c&255,(c>>>24)/255*alpha);};
/** Android BitmapShader over a snapshot raster. ALPHA_8 bitmaps are coverage only: Skia exposes them as (0,0,0,a), later tinted by the Paint's color filter. */
function buildBitmapShader(CK,shader){
 const raster=shader.raster;
 if(raster?.kind!=='raster')fail('Unsupported Paint shader description');
 let image;
 if(raster.rawPixels instanceof Uint8Array){
  image=CK.MakeImage({width:raster.width,height:raster.height,colorType:CK.ColorType.RGBA_8888,alphaType:raster.rawAlpha?CK.AlphaType.Premul:CK.AlphaType.Opaque,colorSpace:CK.ColorSpace.SRGB},raster.rawPixels,raster.width*4);
 }else if(raster.pngBytes instanceof Uint8Array){
  image=CK.MakeImageFromEncoded(raster.pngBytes);
 }else{
  if(!raster.dataURL?.startsWith('data:image/png;base64,'))fail('Unsupported Paint shader description');
  const bytes=Uint8Array.from(atob(raster.dataURL.slice(22)),c=>c.charCodeAt(0));
  image=CK.MakeImageFromEncoded(bytes);
 }
 if(!image)fail('Skia rejected the BitmapShader raster');
 let source=image,coverage=null;
 try{
  if(shader.alpha8){
   const surface=CK.MakeSurface(image.width(),image.height());if(!surface)fail('Skia BitmapShader mask allocation failed');
   const mask=new CK.Paint(),filter=CK.ColorFilter.MakeBlend(CK.Color(0,0,0,1),CK.BlendMode.SrcIn);mask.setColorFilter(filter);
   try{surface.getCanvas().clear(CK.TRANSPARENT);surface.getCanvas().drawImage(image,0,0,mask);surface.flush();coverage=surface.makeImageSnapshot();source=coverage;}finally{mask.delete();filter.delete();surface.dispose();}
  }
  const modes=[CK.TileMode.Clamp,CK.TileMode.Repeat,CK.TileMode.Mirror,CK.TileMode.Decal];
  return source.makeShaderOptions(modes[shader.tileX],modes[shader.tileY],CK.FilterMode.Linear,CK.MipmapMode.None,shader.matrix?shader.matrix.slice():undefined);
 }finally{coverage?.delete();image.delete();}
}
/** AGSL (android.graphics.RuntimeShader) as an SkSL runtime effect: uniforms are matched by name to the effect's uniform slots, `uniform shader` children in declaration order. */
// A compiled SkSL program is immutable and depends on its source only, so it is compiled once per source and kept (bounded, least recently used first): hwui keeps the
// compiled program in the RuntimeShader too. Compiling the ripple's shader took 20-40 ms per replay, more than every other command of a frame together.
const RUNTIME_EFFECTS=new Map(),RUNTIME_EFFECT_LIMIT=64;
function runtimeEffectFor(CK,source){
 const known=RUNTIME_EFFECTS.get(source);if(known){RUNTIME_EFFECTS.delete(source);RUNTIME_EFFECTS.set(source,known);return known;}
 const effect=CK.RuntimeEffect.Make(source,message=>fail('AGSL/SkSL compile error: '+message));if(!effect)fail('Skia rejected the AGSL runtime effect');
 RUNTIME_EFFECTS.set(source,effect);while(RUNTIME_EFFECTS.size>RUNTIME_EFFECT_LIMIT){const [oldest,old]=RUNTIME_EFFECTS.entries().next().value;RUNTIME_EFFECTS.delete(oldest);old.delete?.();}
 return effect;
}
function buildRuntimeShader(CK,shader,overrides){
 const effect=runtimeEffectFor(CK,shader.source);
 const floats=new Float32Array(effect.getUniformFloatCount()),values=new Map(shader.uniforms.map(u=>[u.name,u.values]));
 for(const[name,v]of overrides??[])values.set(name,v);
 for(let i=0;i<effect.getUniformCount();i++){const u=effect.getUniform(i),name=effect.getUniformName(i),v=values.get(name);if(!v)continue;if(v.length>u.rows*u.columns)fail(`AGSL uniform ${name} has more values than its type`);floats.set(v,u.slot);}
 const childNames=[...shader.source.matchAll(/uniform\s+shader\s+(\w+)\s*;/g)].map(m=>m[1]),children=childNames.map(name=>{const input=shader.inputs.find(([n])=>n===name)?.[1];return input?buildShader(CK,input):CK.Shader.MakeColor(CK.Color4f(0,0,0,0));/* an unset child samples transparent black, as in hwui */});
 try{return effect.makeShaderWithChildren(floats,children,shader.matrix?shader.matrix.slice():undefined);}finally{for(const c of children)c.delete();}
}
function buildShader(CK,shader,overrides){
 if(shader.kind==='bitmap')return buildBitmapShader(CK,shader);
 if(shader.kind==='runtime')return buildRuntimeShader(CK,shader,overrides);
 if(shader.kind==='linear'||shader.kind==='radial'||shader.kind==='sweep'||shader.kind==='compose')return buildGradientShader(CK,shader,overrides);
 return fail('Unsupported Paint shader description');
}
/** Android gradients: sRGB stops, premultiplied interpolation (Gradient.cpp's kInterpolateColorsInPremul_Flag), Android TileMode ordinals CLAMP/REPEAT/MIRROR/DECAL. */
function buildGradientShader(CK,shader,overrides){
 const matrix=shader.matrix?shader.matrix.slice():undefined,modes=[CK.TileMode.Clamp,CK.TileMode.Repeat,CK.TileMode.Mirror,CK.TileMode.Decal];
 if(shader.kind==='compose'){const dst=buildShader(CK,shader.dst,overrides),src=buildShader(CK,shader.src,overrides);try{return CK.Shader.MakeBlend({value:shader.blend},dst,src);}finally{dst.delete();src.delete();}}
 const colors=shader.colors.map(c=>CK.Color4f(((c>>>16)&255)/255,((c>>>8)&255)/255,(c&255)/255,(c>>>24)/255)),pos=shader.positions?Float32Array.from(shader.positions):null,flags=1;
 if(shader.kind==='linear')return CK.Shader.MakeLinearGradient(shader.p0,shader.p1,colors,pos,modes[shader.tile],matrix,flags);
 if(shader.kind==='radial')return shader.focal?CK.Shader.MakeTwoPointConformalGradient(shader.focal,0,shader.center,shader.radius,colors,pos,modes[shader.tile],matrix,flags):CK.Shader.MakeRadialGradient(shader.center,shader.radius,colors,pos,modes[shader.tile],matrix,flags);
 return CK.Shader.MakeSweepGradient(shader.center[0],shader.center[1],colors,pos,CK.TileMode.Clamp,matrix,flags,0,360);
}
/** Android BitmapShader over a snapshot raster. ALPHA_8 bitmaps are coverage only: Skia exposes them as (0,0,0,a), later tinted by the Paint's color filter. */
function attachShader(CK,paint,shader,overrides){const built=buildShader(CK,shader,overrides);paint.setShader(built);built.delete();}
const EMPTY_CLIPS=Object.freeze([]),IDENTITY_CMD_MATRIX=Object.freeze([1,0,0,1,0,0]);
const SCRATCH_RECT4=new Float32Array(4),SCRATCH_RECT4B=new Float32Array(4),SCRATCH_RRECT12=new Float32Array(12),SCRATCH_MAT9=new Float32Array(9);
const SCRATCH_Z3=new Float32Array(3),SCRATCH_LIGHT3=new Float32Array(3),SCRATCH_AMB4=new Float32Array(4),SCRATCH_SPOT4=new Float32Array(4);
const scratchBuffers=runtimeStateMap('src/skia-canvas-host.js wasm scratch');
function wasmScratchFor(CK){
 let s=scratchBuffers.get(CK);
 if(s!==undefined)return s;
 if(typeof CK.Malloc==='function'&&typeof CK.Free==='function'){
  s={owned:true,rect4:CK.Malloc(Float32Array,4),rrect12:CK.Malloc(Float32Array,12),z3:CK.Malloc(Float32Array,3),light3:CK.Malloc(Float32Array,3),amb4:CK.Malloc(Float32Array,4),spot4:CK.Malloc(Float32Array,4)};
 }else{
  s={owned:false,rect4:{toTypedArray:()=>SCRATCH_RECT4},rrect12:{toTypedArray:()=>SCRATCH_RRECT12},z3:{toTypedArray:()=>SCRATCH_Z3},light3:{toTypedArray:()=>SCRATCH_LIGHT3},amb4:{toTypedArray:()=>SCRATCH_AMB4},spot4:{toTypedArray:()=>SCRATCH_SPOT4}};
 }
 scratchBuffers.set(CK,s);return s;
}
function disposeWasmScratch(CK){const s=scratchBuffers.get(CK);if(!s)return;if(s.owned){CK.Free(s.rect4);CK.Free(s.rrect12);CK.Free(s.z3);CK.Free(s.light3);CK.Free(s.amb4);CK.Free(s.spot4);}scratchBuffers.delete(CK);}
const setColor4f=(out,value,alpha)=>{const c=value>>>0;out[0]=((c>>>16)&255)/255;out[1]=((c>>>8)&255)/255;out[2]=(c&255)/255;out[3]=Math.max(0,Math.min(1,(c>>>24)/255*alpha));return out;};
const setRect4=(out,l,t,r,b)=>{out[0]=l;out[1]=t;out[2]=r;out[3]=b;return out;};
const setRRectXY=(out,l,t,r,b,rx,ry)=>{out[0]=l;out[1]=t;out[2]=r;out[3]=b;out[4]=rx;out[5]=ry;out[6]=rx;out[7]=ry;out[8]=rx;out[9]=ry;out[10]=rx;out[11]=ry;return out;};
const setMat9=(out,m)=>{out[0]=m[0];out[1]=m[2];out[2]=m[4];out[3]=m[1];out[4]=m[3];out[5]=m[5];out[6]=m[6]??0;out[7]=m[7]??0;out[8]=m[8]??1;return out;};
const ckEnumMap=runtimeStateMap('src/skia-canvas-host.js ck enums');
function ckEnums(CK){
 let e=ckEnumMap.get(CK);
 if(e===undefined){
  const blendModes=new Array(32);for(let i=0;i<32;i++)blendModes[i]={value:i};
  const fillTypes=[CK.FillType.Winding,CK.FillType.EvenOdd,CK.FillType.InverseWinding,CK.FillType.InverseEvenOdd];
  e={paintStyles:[CK.PaintStyle.Fill,CK.PaintStyle.Stroke,CK.PaintStyle.StrokeAndFill],strokeCaps:[CK.StrokeCap.Butt,CK.StrokeCap.Round,CK.StrokeCap.Square],strokeJoins:[CK.StrokeJoin.Miter,CK.StrokeJoin.Round,CK.StrokeJoin.Bevel],fillTypes,blendModes,blurStyles:[CK.BlurStyle.Normal,CK.BlurStyle.Solid,CK.BlurStyle.Outer,CK.BlurStyle.Inner],path1d:[CK.Path1DEffect.Translate,CK.Path1DEffect.Rotate,CK.Path1DEffect.Morph]};
  ckEnumMap.set(CK,e);
 }
 return e;
}
const setPaintColor=(paint,c)=>{const u=c>>>0;paint.setColorComponents(((u>>>16)&255)/255,((u>>>8)&255)/255,(u&255)/255,(u>>>24)/255);};
const PAINT_CACHE_MAX=512,paintCaches=runtimeStateMap('src/skia-canvas-host.js paint cache');
function cachedPaintFor(CK,state){
 let cache=paintCaches.get(CK);if(cache===undefined)paintCaches.set(CK,cache={byState:new WeakMap(),lru:new Map()});
 let paint=cache.byState.get(state);
 if(paint!==undefined){cache.lru.delete(state);cache.lru.set(state,paint);return paint;}
 paint=makePaint(CK,state);paint._cached=true;
 cache.byState.set(state,paint);cache.lru.set(state,paint);
 if(cache.lru.size>PAINT_CACHE_MAX){const [oldKey,oldPaint]=cache.lru.entries().next().value;cache.lru.delete(oldKey);cache.byState.delete(oldKey);oldPaint.delete();}
 return paint;
}
function disposePaintCache(CK){const cache=paintCaches.get(CK);if(!cache)return;for(const p of cache.lru.values())p.delete();paintCaches.delete(CK);}
const PATH_CACHE_MAX=512,pathCaches=runtimeStateMap('src/skia-canvas-host.js path cache');
function cachedPathFor(CK,owner,commands,fillType){
 let cache=pathCaches.get(CK);if(cache===undefined)pathCaches.set(CK,cache={byOwner:new WeakMap(),lru:new Map()});
 let path=cache.byOwner.get(owner);
 if(path!==undefined){cache.lru.delete(owner);cache.lru.set(owner,path);return path;}
 path=CK.Path.MakeFromCmds(commands);path.setFillType(ckEnums(CK).fillTypes[fillType]??{value:fillType});
 cache.byOwner.set(owner,path);cache.lru.set(owner,path);
 if(cache.lru.size>PATH_CACHE_MAX){const [oldKey,oldPath]=cache.lru.entries().next().value;cache.lru.delete(oldKey);cache.byOwner.delete(oldKey);oldPath.delete();}
 return path;
}
function disposePathCache(CK){const cache=pathCaches.get(CK);if(cache){for(const p of cache.lru.values())p.delete();pathCaches.delete(CK);}const rrc=rrectPathCaches.get(CK);if(rrc){for(const p of rrc.values())p.delete();rrectPathCaches.delete(CK);}}
const RRECT_PATH_CACHE_MAX=256,rrectPathCaches=runtimeStateMap('src/skia-canvas-host.js rrect path cache');
function cachedRRectPath(CK,rect,radius){
 let cache=rrectPathCaches.get(CK);if(cache===undefined)rrectPathCaches.set(CK,cache=new Map());
 const key=`${rect[0]},${rect[1]},${rect[2]},${rect[3]},${radius}`;
 let path=cache.get(key);
 if(path!==undefined){cache.delete(key);cache.set(key,path);return path;}
 const builder=new CK.PathBuilder();builder.addRRect(setRRectXY(SCRATCH_RRECT12,rect[0],rect[1],rect[2],rect[3],radius,radius));path=builder.snapshot();builder.delete();
 cache.set(key,path);
 if(cache.size>RRECT_PATH_CACHE_MAX){const [oldKey,oldPath]=cache.entries().next().value;cache.delete(oldKey);oldPath.delete();}
 return path;
}
function makePaint(CK,state){const e=ckEnums(CK),paint=new CK.Paint();paint.setAntiAlias(!!(state.flags&1));setPaintColor(paint,state.argb);paint.setBlendMode(e.blendModes[state.blendMode??3]??{value:state.blendMode??3});paint.setStyle(e.paintStyles[state.style]);paint.setStrokeWidth(state.strokeWidth);paint.setStrokeMiter(state.strokeMiter);paint.setStrokeCap(e.strokeCaps[state.strokeCap]);paint.setStrokeJoin(e.strokeJoins[state.strokeJoin]);if(state.colorFilterSnapshot){const filter=makeSkiaColorFilter(CK,state.colorFilterSnapshot);paint.setColorFilter(filter);filter?.delete();}if(state.pathEffect){
  let effect;
  if(state.pathEffect.dash)effect=CK.PathEffect.MakeDash(state.pathEffect.dash.intervals,state.pathEffect.dash.phase);
  else if(state.pathEffect.path1d){   // PathDashPathEffect: SkPath1DPathEffect::Make(shape, advance, phase, style); no effect when Skia makes none (an advance that is not positive, an empty shape)
   const pe=state.pathEffect.path1d,shape=CK.Path.MakeFromCmds(pe.commands);
   if(shape){try{shape.setFillType(e.fillTypes[pe.fillType]??{value:pe.fillType});effect=CK.PathEffect.MakePath1D(shape,pe.advance,pe.phase,e.path1d[pe.style]);}finally{shape.delete();}}
  }
  else effect=CK.PathEffect.MakeCorner(state.pathEffect.corner);
  if(effect){paint.setPathEffect(effect);effect.delete();}
 }if(state.maskFilter?.blur){const blur=CK.MaskFilter.MakeBlur(e.blurStyles[state.maskFilter.blur.style]??CK.BlurStyle.Normal,state.maskFilter.blur.sigma,true);if(!blur)fail('Skia made no blur mask filter for this Paint');paint.setMaskFilter(blur);blur.delete();}if(state.shadowLayer)setShadowLayer(CK,paint,state);if(state.shader)attachShader(CK,paint,state.shader);return paint;}
/**
 * Paint.setShadowLayer(radius, dx, dy, color): what hwui's BlurDrawLooper does, a copy of the draw in the shadow color, blurred and offset by (dx, dy), below the draw itself, as one
 * drop-shadow image filter. Sigma is SkBlurMask::ConvertRadiusToSigma (0.57735 × radius + 0.5, as BlurMaskFilter). The shadow takes the shape's coverage; its alpha follows
 * Paint.setShadowLayer's contract: the paint's alpha when the shadow color is opaque, the color's own alpha otherwise (the filter multiplies by the drawn alpha, so that alpha is divided
 * back out of the color's).
 */
function setShadowLayer(CK,paint,state){
 const {radius,dx,dy,color}=state.shadowLayer,sigma=0.57735*radius+0.5,shadowAlpha=(color>>>24)/255,paintAlpha=((state.argb>>>0)>>>24)/255;
 const alpha=shadowAlpha>=1?1:paintAlpha>0?Math.min(1,shadowAlpha/paintAlpha):0;
 const filter=CK.ImageFilter.MakeDropShadow(dx,dy,sigma,sigma,CK.Color(((color>>>16)&255),((color>>>8)&255),(color&255),alpha),null);
 if(!filter)fail('Skia made no drop-shadow filter for this Paint shadow layer');paint.setImageFilter(filter);filter.delete();
}
const FONT_CACHE_MAX=128,fontCache=runtimeStateMap('src/skia-canvas-host.js font cache');
function fontEntryKey(cache,face,state){
 let id=0;if(face){id=cache.faceIds.get(face);if(id===undefined){id=cache.nextFaceId++;cache.faceIds.set(face,id);}}
 const size=state.textSize??12,scaleX=state.textScaleX??1,skewX=(state.textSkewX??0)+(state.fakeItalic?-0.25:0);
 const bits=(!!(state.flags&0x20)||!!state.fakeBold?1:0)|(state.flags&0x40?2:0)|(state.flags&0x80?4:0)|(state.flags&0x400?8:0)|(state.flags&1?16:0)|(state.hinting===0?32:0);
 return `${id}:${size}:${scaleX}:${skewX}:${bits}`;
}
function cachedFont(backend,state){
 const CK=backend.CanvasKit,face=state.nativeTypeface??backend.typeface;
 let cache=fontCache.get(CK);if(cache===undefined)fontCache.set(CK,cache={fonts:new Map(),faceIds:new WeakMap(),nextFaceId:1});
 const key=fontEntryKey(cache,face,state);let entry=cache.fonts.get(key);
 if(entry!==undefined){cache.fonts.delete(key);cache.fonts.set(key,entry);return entry;}
 const font=new CK.Font(face,state.textSize??12);font.setScaleX(state.textScaleX??1);font.setSkewX((state.textSkewX??0)+(state.fakeItalic?-0.25:0));font.setEmbolden(!!(state.flags&0x20)||!!state.fakeBold);font.setLinearMetrics(!!(state.flags&0x40));font.setSubpixel(!!(state.flags&0x80));font.setEmbeddedBitmaps(!!(state.flags&0x400));
 // Embind's public enum ABI is {value:number};0.42 omits the Alias symbol (SkFont::Edging::kAlias=0).
 font.setEdging(state.flags&1?CK.FontEdging.AntiAlias:(CK.FontEdging.Alias??{value:0}));
 font.setHinting(state.hinting===0?CK.FontHinting.None:CK.FontHinting.Normal);
 entry={font,metrics:null};cache.fonts.set(key,entry);
 if(cache.fonts.size>FONT_CACHE_MAX){const [oldKey,old]=cache.fonts.entries().next().value;cache.fonts.delete(oldKey);old.font.delete();}
 return entry;
}
function disposeFontCache(CK){const cache=fontCache.get(CK);if(!cache)return;for(const entry of cache.fonts.values())entry.font.delete();fontCache.delete(CK);}
function makeFont(backend,state,text){
 const CK=backend.CanvasKit;if(typeof text!=='string'||text.length>65536)fail('Skia text run exceeds65536characters');
 const size=state.textSize??12,scale=state.textScaleX??1,skew=state.textSkewX??0;if(![size,scale,skew].every(Number.isFinite)||size<0||size>512||Math.abs(scale)>16||Math.abs(skew)>16)fail('Skia font extent exceeds VM limits');
 if(state.hyphenEdit)fail('Text drawing with Android hyphen edits requires the Minikin boundary');
 if(state.flags&0x800)fail('The CanvasKit font API does not expose force-auto-hinting');
 // A simple glyph run is exact for scripts without contextual shaping (Latin, punctuation, symbols) that Roboto covers;
 // complex scripts, combining marks, emoji/joiner sequences, letter/word spacing, font feature settings and code points Roboto lacks are shaped
 // run by run through the Android font fallback chain (SkParagraph/HarfBuzz) instead: makeFont then returns {shaped:true}.
 const shaped=state.letterSpacing||state.wordSpacing||state.fontVariations?.length||(state.fontFeatureSettings&&parseFontFeatureSettings(state.fontFeatureSettings).length)||/[\p{Mark}\u200c\u200d\ufe0e\ufe0f\p{Extended_Pictographic}]|[\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}\p{Script=Devanagari}\p{Script=Bengali}\p{Script=Gurmukhi}\p{Script=Gujarati}\p{Script=Oriya}\p{Script=Tamil}\p{Script=Telugu}\p{Script=Kannada}\p{Script=Malayalam}\p{Script=Sinhala}\p{Script=Thai}\p{Script=Lao}\p{Script=Tibetan}\p{Script=Myanmar}\p{Script=Khmer}\p{Script=Mongolian}\p{Script=Hangul}]/u.test(text);
 if(shaped)return {shaped:true};
 const entry=cachedFont(backend,state),glyphs=entry.font.getGlyphIDs(text);if(glyphs.some(id=>id===0))return {shaped:true};return {font:entry.font,entry,glyphs};
}
const RTL_SCRIPT=/[\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}\p{Script=Adlam}\p{Script=Samaritan}\p{Script=Mandaic}]/u;
/** Paint.BIDI_DEFAULT_LTR: the paragraph direction of Canvas.drawText(String) is that of the first strong character. */
const firstStrongRtl=text=>{for(const char of text)if(/\p{L}/u.test(char))return RTL_SCRIPT.test(char);return false;};
const mergeMetrics=(base,extra)=>{const m={...base};for(const e of extra){m.ascent=Math.min(m.ascent,e.ascent);m.descent=Math.max(m.descent,e.descent);m.leading=Math.max(m.leading??0,e.leading??0);if(m.bounds&&e.bounds){m.bounds=[Math.min(m.bounds[0],e.bounds[0]),Math.min(m.bounds[1],e.bounds[1]),Math.max(m.bounds[2],e.bounds[2]),Math.max(m.bounds[3],e.bounds[3])];}}return m;};
/**
 * SkFontMetrics as Android reads them. For a variable font Skia marks fTop / fBottom / fXMin / fXMax as not exact and CanvasKit then leaves `bounds` out; Paint.getFontMetrics
 * reads the values all the same. They are the font's bounding box (head table) at the font's size, which is what Skia's FreeType scaler puts there.
 */
function fontMetrics(backend,font,state){
 const metrics=font.getMetrics();if(metrics.bounds)return metrics;
 const box=backend.fontBoxes?.get(state.nativeTypeface??backend.typeface),size=state.textSize??12,scale=box?size/box.unitsPerEm:0;
 return {...metrics,bounds:box?[box.xMin*scale*(state.textScaleX??1),-box.yMax*scale,box.xMax*scale*(state.textScaleX??1),-box.yMin*scale]:[0,metrics.ascent,0,metrics.descent]};
}
function cachedFontMetrics(backend,entry,state){return entry.metrics??=fontMetrics(backend,entry.font,state);}
export function measureSkiaText(backend,text,state={}){const made=makeFont(backend,state,text);
 if(made.shaped){const entry=cachedFont(backend,state);
   const run=measureSkiaShapedText(backend,text,{...state,weight:state.weight??400,italic:!!state.italic});
   return {width:run.width,metrics:mergeMetrics(cachedFontMetrics(backend,entry,state),run.fontMetrics),glyphCount:run.glyphCount,source:'official-Skia-SkParagraph/Roboto+Android-fallback-chain'};}
 const {font,entry,glyphs}=made;return {width:font.getGlyphWidths(glyphs).reduce((a,b)=>a+b,0),metrics:cachedFontMetrics(backend,entry,state),glyphCount:glyphs.length,source:'official-Skia-Font/Roboto/simple-glyph-run'};}
function applyClips(CK,canvas,clips,s=null){
 if(!clips?.length)return;
 const r4=s?s.rect4:null;
 for(let i=0;i<clips.length;i++){
  const clip=clips[i],op=clip.difference?CK.ClipOp.Difference:CK.ClipOp.Intersect,aa=!!clip.antiAlias;
  if(!clip.commands){
   const m=clip.matrix;
   if(!m||(m.length<=6&&m[1]===0&&m[2]===0)){
    const r=clip.rect,out=r4?r4.toTypedArray():SCRATCH_RECT4;
    if(!m){canvas.clipRect(setRect4(out,r[0],r[1],r[2],r[3]),op,aa);continue;}
    const x0=m[0]*r[0]+m[4],x1=m[0]*r[2]+m[4],y0=m[3]*r[1]+m[5],y1=m[3]*r[3]+m[5];
    canvas.clipRect(setRect4(out,x0<x1?x0:x1,y0<y1?y0:y1,x0<x1?x1:x0,y0<y1?y1:y0),op,aa);
    continue;
   }
  }
  canvas.clipPath(clipShape(CK,clip),op,aa);
 }
}
/**
 * The device-space path of a recorded clip (its rect or path under the matrix it was recorded with), made once per clip object: a clip object is immutable once recorded
 * (Canvas.clip* pushes a new one; save copies the list, not the clips), and every draw recorded under it carries it again, so a replay applied the same clip once per draw
 * and every clip query of the recording applied the whole clip list again, each time building the path twice in Skia. Bounded, oldest first; the path is the same one.
 */
const CLIP_SHAPES_MAX=1024,clipShapes=runtimeStateMap('src/skia-canvas-host.js clip shapes');
function clipShape(CK,clip){
 let cache=clipShapes.get(CK);if(cache===undefined)clipShapes.set(CK,cache=new Map());
 let shape=cache.get(clip);if(shape!==undefined)return shape;
 let path,builder;
 if(clip.commands)path=CK.Path.MakeFromCmds(clip.commands);else{builder=new CK.PathBuilder();builder.addRect(clip.rect);path=builder.snapshot();builder.delete();}
 if(clip.fillType!==undefined)path.setFillType({value:clip.fillType});
 const transformed=new CK.PathBuilder(path);transformed.transform(matrix(clip.matrix));shape=transformed.snapshot();transformed.delete();path.delete();
 cache.set(clip,shape);
 if(cache.size>CLIP_SHAPES_MAX){const [oldest,old]=cache.entries().next().value;cache.delete(oldest);old.delete();}   // a clip already applied keeps its effect: Skia copied the path into its clip stack
 return shape;
}
/** Frees the clip paths kept for a CanvasKit instance (the Skia host is being disposed). */
function disposeClipShapes(CK){const cache=clipShapes.get(CK);if(!cache)return;for(const shape of cache.values())shape.delete();clipShapes.delete(CK);}
// VectorDrawable trim paths (VectorDrawable.cpp FullPath::getUpdatedPath / VFullPath.applyTrim): the first contour of the path, from (trimPathStart + trimPathOffset) to (trimPathEnd + trimPathOffset)
// as fractions of its length modulo 1, wrapping through the contour end when start > end, taken with SkPathMeasure::getSegment (CanvasKit ContourMeasure).
function trimVectorPath(CK,path,props){
 const start=(props.trimPathStart+props.trimPathOffset)%1,end=(props.trimPathEnd+props.trimPathOffset)%1,iter=new CK.ContourMeasureIter(path,false,1),contour=iter.next();
 try{
  const builder=new CK.PathBuilder();
  if(contour){const length=contour.length(),add=(from,to)=>{const segment=contour.getSegment(from,to,true);if(segment){builder.addPath(segment);segment.delete();}};
   if(start>end){add(start*length,length);add(0,end*length);}else add(start*length,end*length);}
  const trimmed=builder.snapshot();builder.delete();return trimmed;
 }finally{contour?.delete();iter.delete();path.delete();}
}
function sourceVector(CK,canvas,graphics,handle,colorFilter=null){const tree=typeof handle==='object'?handle:graphics.get(handle,'tree'),seen=new Set(),get=pointer=>typeof pointer==='object'?pointer:graphics.get(pointer);
 const walk=(pointer,depth=0)=>{if(depth>128||seen.has(pointer))fail('Cyclic/excessive Skia vector tree');seen.add(pointer);const node=get(pointer);
  if(node.kind==='group'){const p=node.props;canvas.save();canvas.translate(p.translateX+p.pivotX,p.translateY+p.pivotY);canvas.rotate(p.rotation,0,0);canvas.scale(p.scaleX,p.scaleY);canvas.translate(-p.pivotX,-p.pivotY);
   for(const child of node.children){if(get(child).kind==='clip'){const path=CK.Path.MakeFromSVGString(get(child).path);if(!path)fail('Skia rejected a vector clip path');canvas.clipPath(path,CK.ClipOp.Intersect,tree.antiAlias);path.delete();}else walk(child,depth+1);}canvas.restore();
  }else if(node.kind==='full'){const p=node.props;let path=CK.Path.MakeFromSVGString(node.path);if(!path)fail('Skia rejected vector pathData');if(p.trimPathStart!==0||p.trimPathEnd!==1)path=trimVectorPath(CK,path,p);path.setFillType(p.fillType?CK.FillType.EvenOdd:CK.FillType.Winding);
   for(const [stroke,color,alpha]of [[false,p.fillColor,p.fillAlpha],[true,p.strokeColor,p.strokeAlpha]]){if(!(color>>>24)||stroke&&p.strokeWidth<=0)continue;const paint=new CK.Paint();paint.setAntiAlias(tree.antiAlias);paint.setColor(argb(CK,color,alpha));paint.setStyle(stroke?CK.PaintStyle.Stroke:CK.PaintStyle.Fill);if(stroke){paint.setStrokeWidth(p.strokeWidth);paint.setStrokeMiter(p.strokeMiterLimit);paint.setStrokeCap([CK.StrokeCap.Butt,CK.StrokeCap.Round,CK.StrokeCap.Square][p.strokeLineCap]);paint.setStrokeJoin([CK.StrokeJoin.Miter,CK.StrokeJoin.Round,CK.StrokeJoin.Bevel][p.strokeLineJoin]);}canvas.drawPath(path,paint);paint.delete();}path.delete();
  }else fail('Unsupported Skia vector node '+node.kind);seen.delete(pointer);
 };const alpha=new CK.Paint();alpha.setAlphaf(tree.alpha);if(colorFilter){const filter=makeSkiaColorFilter(CK,colorFilter);alpha.setColorFilter(filter);filter?.delete();}canvas.saveLayer(alpha);walk(tree.root);canvas.restore();alpha.delete();
}
/**
 * Identical recorded content rasterizes to identical pixels: Skia is deterministic and every input of a replay is part of the recorded commands, the RenderNode
 * snapshots they reference, the CanvasProperty values they read (read at replay) and the window light. The key is that complete input; a replay that depends on
 * state the key cannot see (vector trees reached through pointers, Maps, host objects) is not cached. Result objects are returned as copies.
 */
const NO_KEY=Symbol('uncacheable'),OBJECT_IDS=new WeakMap();let nextObjectId=1;   // host objects in a key (CanvasKit typefaces, immutable) are named by a process-wide identity
// A recorded command is immutable once it is in a display list (Canvas calls push fresh objects; RenderNode.finish stores copies), so the text of a command that reads
// nothing live (no RenderNode reference, no CanvasProperty) is computed once and named by a small integer: an unchanged RenderNode display list costs one WeakMap
// lookup per command per frame instead of a JSON.stringify of every path, paint and (large) bitmap raster. Commands that read live state (renderNode, *Props, ripple) are
// re-serialized at every call. The integer table is bounded; after a reset the same text just gets a new id (a miss, never a wrong hit).
const LIST_KEYS=new WeakMap(),COMMAND_IDS=new WeakMap(),COMMAND_TEXTS=new Map(),NODE_PROPS_KEYS=new WeakMap();let nextCommandId=1,commandTextChars=0;
// Large data strings of recorded draws (a Bitmap's PNG data URL or pixel rows) get a short id for the raster keys: the key of a draw of a photo used to carry the whole
// encoding, copied by JSON.stringify and hashed again on every frame. Equal strings get the same id (Map keys compare by value; V8 keeps a string's hash, so the same Bitmap's
// string is hashed once). Cleared with the command texts when it grows large, like them.
const DATA_IDS=new Map();let nextDataId=1,dataChars=0;
function dataId(text){let id=DATA_IDS.get(text);if(id===undefined){if(dataChars>64*1024*1024){DATA_IDS.clear();dataChars=0;}id=nextDataId++;DATA_IDS.set(text,id);dataChars+=text.length;}return id;}
function commandId(text){let id=COMMAND_TEXTS.get(text);if(id===undefined){if(commandTextChars>16*1024*1024){COMMAND_TEXTS.clear();commandTextChars=0;}id=nextCommandId++;COMMAND_TEXTS.set(text,id);commandTextChars+=text.length;}return id;}
/** The part of a raster key that names the output format: extent and options (transport, scale). The same recording at two scales has two keys with one body. */
const rasterKeyPrefix=(width,height,options)=>JSON.stringify([width,height,options??null]);
/**
 * The raster cache keeps a digest of the key text, not the text: a screen's key is the whole recording (nested RenderNode display lists included) and can be megabytes; kept as the
 * Map key it was flattened and hashed again on every lookup of every frame and held in the cache. 128 bits from four 32-bit lanes (FNV-1a style, distinct seeds and primes, a final
 * avalanche per lane) plus the length: an accidental collision (two different recordings with one digest) is not a practical concern for a cache of at most a few thousand entries.
 */
function keyDigest(text){
 let a=0x811c9dc5,b=0x9747b28c,c=0x85ebca6b,d=0xc2b2ae35;
 for(let i=0;i<text.length;i++){const x=text.charCodeAt(i);a=Math.imul(a^x,0x01000193);b=Math.imul(b^x,0x5bd1e995);c=Math.imul(c^x,0x27d4eb2f);d=Math.imul(d^x,0x165667b1);}
 const fin=h=>{h^=h>>>16;h=Math.imul(h,0x85ebca6b);h^=h>>>13;h=Math.imul(h,0xc2b2ae35);h^=h>>>16;return (h>>>0).toString(36);};
 return `${fin(a)}.${fin(b^a)}.${fin(c^b)}.${fin(d^c)}.${text.length.toString(36)}`;
}
function rasterKeyBody(runtime,graphics,state,width){return commandsKeyBody(runtime,graphics,state.draws,width);}
/** The key body of a list of recorded commands: a frame's draws, or the display list of one RenderNode (the stretch layer below), with every RenderNode it reaches. */
function commandsKeyBody(runtime,graphics,commands,width){
 let depth=0,nodes=false,dynamic=false;
 const resolve=value=>Object.fromEntries(Object.entries(value).map(([name,handle])=>[name,graphics.get(handle)]));
 const replacer=function(name,value){
  if(typeof value==='string'&&value.length>1024&&(name==='dataURL'||name==='base64'))return '\u0000d'+dataId(value);   // a Bitmap's encoded pixels: named by an id, not copied into every key
  if(typeof value==='bigint')return 'n'+value;
  if(value===null||typeof value!=='object')return value;
  if(value.kind==='raster'&&typeof value.rawKey==='string')return {kind:'raster',rawKey:value.rawKey,width:value.width,height:value.height,...(value.scale!==undefined?{scale:value.scale}:{})};
  if(ArrayBuffer.isView(value))return {t:value.constructor.name,d:Array.from(value)};
  if(!Array.isArray(value)&&Object.getPrototypeOf(value)!==Object.prototype){
   if(value instanceof Map||value instanceof Set)throw NO_KEY;
   if(!OBJECT_IDS.has(value))OBJECT_IDS.set(value,nextObjectId++);return {id:OBJECT_IDS.get(value)};   // CanvasKit objects (immutable typefaces): identity
  }
  if(value.vectorTree!==undefined)throw NO_KEY;
  if(value.op==='renderNode'&&value.node!==undefined){
   if(++depth>128)throw NO_KEY;nodes=true;dynamic=true;
   try{
    const n=getRenderNodeReadOnly(runtime,value.node),dl=n.displayList;
    let cached=NODE_PROPS_KEYS.get(n);
    if(cached===undefined||cached.ver!==n.propVersion){
     const snapshot=getRenderNodeSnapshot(runtime,value.node),{displayList:_dl,...rest}=snapshot;
     cached={ver:n.propVersion,key:JSON.stringify(rest,replacer)};
     NODE_PROPS_KEYS.set(n,cached);
    }
    return {...value,node:cached.key+'|'+(Array.isArray(dl)?listKey(dl):String(dl))};
   }finally{depth--;}
  }
  if((value.op==='circleProps'||value.op==='roundRectProps'||value.op==='ripple')&&value.props){dynamic=true;return {...value,props:resolve(value.props)};}
  return value;
 };
 // The display list of a nested RenderNode, as a digest: its text would be a JSON string inside the JSON text of the node that draws it, and every level of nesting escapes the
 // quotes and backslashes of the levels below again (the text doubles per level). A list is immutable once recorded; one that reads nothing live keeps its digest.
 const listKey=list=>{
  const known=LIST_KEYS.get(list);if(known!==undefined)return known;
  const outer=dynamic;dynamic=false;
  try{const digest=keyDigest(list.map(commandKey).join(','));if(!dynamic)LIST_KEYS.set(list,digest);return digest;}finally{dynamic=outer||dynamic;}
 };
 const commandKey=command=>{
  if(command===null||typeof command!=='object')return JSON.stringify(command,replacer);
  const known=COMMAND_IDS.get(command);if(known!==undefined)return '#'+known;
  const outer=dynamic;dynamic=false;
  try{const text=JSON.stringify(command,replacer);if(dynamic)return text;const id=commandId(text);COMMAND_IDS.set(command,id);return '#'+id;}finally{dynamic=outer||dynamic;}
 };
 try{
  const key=commands.map(commandKey).join(',');
  if(key.length>4*1024*1024)return null;
  // Shadows are lit by the window theme's light: part of the input whenever a RenderNode is replayed.
  if(!nodes)return keyDigest(key);
  try{return keyDigest(key+JSON.stringify(renderLightInfo(runtime,width)));}catch{return null;}
 }catch(error){if(error===NO_KEY)return null;throw error;}
}
const RASTER_CACHE_BYTES=16*1024*1024;
// Rasters recorded into live Canvas objects (text paragraphs, decoded bitmaps drawn, flattened bitmap pixels), counted in the characters they are held as. A VM guard, not an
// Android limit: sized so that a screen with several large images fits; what counts are the canvases still reachable from the app.
const RECORDED_RASTER_BYTES=192*1024*1024;
const recordedRasterBytes=graphics=>graphics.recordedRasterBytes();
const samePixels=(a,b)=>{if(!a||!b||a.length!==b.length)return false;for(let i=0;i<a.length;i++)if(a[i]!==b[i])return false;return true;};
/** Cached rasters are bounded by their size (keys plus PNG data URLs, 32 MiB, least recently used first) and dropped with the Skia host. `runtime.rasterCacheDisabled = true` switches the cache off. */
function cacheRaster(runtime,key,result){
 const cache=runtime.rasterCache??=new Map(),size=key.length+(result.dataURL?.length??0)+(result.pixels?.byteLength??0);if(size>RASTER_CACHE_BYTES*3/4)return;
 cache.set(key,{result:{...result},size});runtime.rasterCacheBytes=(runtime.rasterCacheBytes??0)+size;
 for(const [oldKey,entry] of cache){if(runtime.rasterCacheBytes<=RASTER_CACHE_BYTES&&cache.size<=32)break;cache.delete(oldKey);runtime.rasterCacheBytes-=entry.size;}
}
const base64Bytes=text=>{const binary=atob(text),bytes=new Uint8Array(binary.length);for(let i=0;i<binary.length;i++)bytes[i]=binary.charCodeAt(i);return bytes;};
const MAX_ENCODED_RASTER_BYTES=64*1024*1024,MAX_DATA_URL_RASTER_CHARS=96*1024*1024;
/** A recorded 'raster' command's image: raw RGBA8 pixels, encoded PNG bytes/data URL, or exact pixel data (command.pixelData: base64 of rows in colorType/alphaType, written by Bitmap pixel setters). */
function decodeRasterImage(CK,raster){
 if(raster?.kind!=='raster')fail(`Canvas raster requires kind "raster" (got ${raster?.kind??typeof raster})`);
 if(raster.rawPixels instanceof Uint8Array){
  const extent=bitmapExtentProblem(raster.width,raster.height,4);
  if(extent)fail(`Recorded Canvas raster (${raster.width}x${raster.height}): ${extent}`);
  const expected=raster.width*raster.height*4;
  if(raster.rawPixels.byteLength!==expected)fail(`Recorded Canvas raw raster byte length ${raster.rawPixels.byteLength} does not match ${raster.width}x${raster.height} RGBA8 (${expected})`);
  const image=CK.MakeImage({width:raster.width,height:raster.height,colorType:CK.ColorType.RGBA_8888,alphaType:raster.rawAlpha?CK.AlphaType.Premul:CK.AlphaType.Opaque,colorSpace:CK.ColorSpace.SRGB},raster.rawPixels,raster.width*4);
  if(!image)fail(`Skia rejected a recorded raw raster (${raster.width}x${raster.height})`);return image;
 }
 if(raster.pngBytes instanceof Uint8Array){
  if(raster.pngBytes.byteLength===0||raster.pngBytes.byteLength>MAX_ENCODED_RASTER_BYTES)fail(`Recorded Canvas PNG raster (${raster.pngBytes.byteLength} bytes, ${raster.width??'?'}x${raster.height??'?'}) exceeds the ${MAX_ENCODED_RASTER_BYTES/1048576} MiB encoded limit`);
  const image=CK.MakeImageFromEncoded(raster.pngBytes);
  if(!image)fail(`Skia rejected a recorded PNG raster (${raster.width??'?'}x${raster.height??'?'}, ${raster.pngBytes.byteLength} bytes)`);return image;
 }
 if(!raster.dataURL?.startsWith('data:image/png;base64,'))fail(`Canvas raster requires an actual PNG data URL (${raster.width??'?'}x${raster.height??'?'}, dataURL=${typeof raster.dataURL})`);
 if(raster.dataURL.length>MAX_DATA_URL_RASTER_CHARS)fail(`Canvas raster PNG data URL (${raster.dataURL.length} chars, ${raster.width??'?'}x${raster.height??'?'}) exceeds the ${MAX_DATA_URL_RASTER_CHARS/1048576} MiB encoded limit`);
 const image=CK.MakeImageFromEncoded(base64Bytes(raster.dataURL.slice(22)));if(!image)fail(`Skia rejected a recorded widget raster (${raster.width??'?'}x${raster.height??'?'})`);return image;
}
/**
 * The decoded image of a recorded 'raster' command, kept between replays: the recording holds a Bitmap's pixels encoded (a PNG data URL, or base64 pixel rows), and decoding them
 * on every replay was most of the Worker's time on a screen of photos (every frame of a scrolling list decoded every visible image again). Keyed by the encoded data itself (a
 * screen re-records its draws every frame, so the command objects are new while the Bitmap's data string is the same one: its hash is computed once), plus the pixel format for
 * pixel rows; bounded by decoded bytes, least recently used first. An evicted image is deleted at once unless a replay is using it (then when that replay releases it).
 * Per CanvasKit instance.
 */
const REPLAYED_LISTS=new WeakSet();
// Retained SkPicture cache per CanvasKit instance for unchanged RenderNode display-list subtrees: promotes a displayList on its 2nd replay (skipping dynamic CanvasProperty / live vectorTree
// / force-dark / translucent-inherited / stretched nodes and containers whose child versions keep changing). 100% bit-exact: Skia replays the same vector/glyph commands at the live CTM.
const NODE_PICTURE_MAX=512,NODE_PICTURE_RASTER_BYTES=16*1024*1024,nodePictures=runtimeStateMap('src/skia-canvas-host.js node pictures');
function disposeNodePictures(CK){const cache=nodePictures.get(CK);if(!cache)return;for(const entry of cache.values())entry.picture?.delete();cache.clear();cache.rasterBytes=0;nodePictures.delete(CK);}
// Stretch layers (rasterizeSkiaCanvasUncached drawStretchLayer): per runtime and backend (the CanvasKit instance for CPU replays, the GPU engine for GPU ones), RenderNode
// handle -> { key, seen, image, bytes }, least recently used first; bounded by count and bytes, an evicted image is deleted at once (a replay never holds one across the
// eviction). The layers of a GPU engine that is no longer the session's (a renderer switch, a fallback) are dropped at the next stretched replay; all of them with the Skia host.
const STRETCH_LAYERS_MAX=6,STRETCH_LAYER_BYTES=16*1024*1024,STRETCH_LAYERS=runtimeStateMap('src/skia-canvas-host.js stretch layers');   // runtime -> Map(owner -> layers), outside the runtime so the heap walk never visits CanvasKit objects
function stretchLayers(runtime,owner,CK){
 let all=STRETCH_LAYERS.get(runtime);if(!all)STRETCH_LAYERS.set(runtime,all=new Map());let layers=all.get(owner);
 if(!layers){for(const [other,old] of all)if(other!==CK){for(const entry of old.values())dropStretchLayer(old,entry);all.delete(other);}all.set(owner,layers=new Map());}
 return layers;
}
function dropStretchLayer(layers,entry){if(!entry.image)return;try{entry.image.delete();}catch{/* a lost GPU context */}entry.image=null;entry.key=null;layers.bytes=Math.max(0,(layers.bytes??0)-entry.bytes);entry.bytes=0;}
function trimStretchLayers(layers,keep){for(const [handle,entry] of layers){if(layers.size<=STRETCH_LAYERS_MAX&&(layers.bytes??0)<=STRETCH_LAYER_BYTES)break;if(handle===keep)continue;dropStretchLayer(layers,entry);layers.delete(handle);}}
/** Drops every stretch layer a runtime keeps (its Skia host is being disposed). */
function disposeStretchLayers(runtime){const all=STRETCH_LAYERS.get(runtime);if(!all)return;for(const layers of all.values())for(const entry of layers.values())dropStretchLayer(layers,entry);STRETCH_LAYERS.delete(runtime);}
const DECODED_IMAGE_BYTES=48*1024*1024,decodedImages=runtimeStateMap('src/skia-canvas-host.js decoded images');
export function recordedImage(CK,command){
 const pixels=command.pixelData,data=pixels?pixels.base64:(command.raster?.rawKey??command.raster?.dataURL);
 const key=typeof data!=='string'?null:pixels?`${pixels.colorType}/${pixels.alphaType}/${pixels.width}x${pixels.height}:${data}`:data;
 let cache=decodedImages.get(CK);if(!cache)decodedImages.set(CK,cache={entries:new Map(),bytes:0});
 const known=key===null?undefined:cache.entries.get(key);
 if(known!==undefined){cache.entries.delete(key);cache.entries.set(key,known);known.users++;return known.image;}
 const image=pixels?makePixelDataImage(CK,pixels):decodeRasterImage(CK,command.raster);
 if(key===null)return image;
 const bytes=image.width()*image.height()*4;if(bytes>DECODED_IMAGE_BYTES/4)return image;
 const entry={image,bytes,users:1,evicted:false};cache.entries.set(key,entry);cache.bytes+=bytes;imageEntries.set(image,entry);
 for(const [oldKey,old] of cache.entries){if(cache.bytes<=DECODED_IMAGE_BYTES)break;if(old!==entry)evictDecoded(cache,oldKey,old);}
 return image;
}
const imageEntries=new WeakMap();
function evictDecoded(cache,key,entry){cache.entries.delete(key);cache.bytes-=entry.bytes;entry.evicted=true;if(entry.users===0)entry.image.delete();}
/** Primes the decoded-image LRU with an already-decoded SkImage whose pixels are bit-identical to decoding `dataURL` (transfers ownership of `image` when accepted and returns true). */
export function primeDecodedImage(CK,dataURL,image){
 if(typeof dataURL!=='string'||!image)return false;
 const bytes=image.width()*image.height()*4;if(bytes>DECODED_IMAGE_BYTES/4)return false;
 let cache=decodedImages.get(CK);if(!cache)decodedImages.set(CK,cache={entries:new Map(),bytes:0});
 if(cache.entries.has(dataURL))return false;
 const entry={image,bytes,users:0,evicted:false};cache.entries.set(dataURL,entry);cache.bytes+=bytes;imageEntries.set(image,entry);
 for(const [oldKey,old] of cache.entries){if(cache.bytes<=DECODED_IMAGE_BYTES)break;if(old!==entry)evictDecoded(cache,oldKey,old);}
 return true;
}
/** The replay is done with an image from recordedImage: an uncached one is deleted, a cached one stays (or goes now, if it was evicted while in use). */
export function releaseRecordedImage(image){const entry=imageEntries.get(image);if(entry===undefined){image.delete();return;}entry.users--;if(entry.evicted&&entry.users===0)entry.image.delete();}
/** Drops every decoded image of a CanvasKit instance (the Skia host is being disposed). */
export function disposeDecodedImages(CK){const cache=decodedImages.get(CK);if(!cache)return;for(const [key,entry] of [...cache.entries])evictDecoded(cache,key,entry);decodedImages.delete(CK);}
/** Trims Skia/GPU caches to release idle memory; aggressive mode (e.g. hidden tab) drops replay and clip caches as well. */
export function trimSkiaMemory(runtime,backend,{aggressive=false}={}){
 const CK=backend?.CanvasKit;
 if(CK){
  disposeCpuSurfaces(CK);
  const imgs=decodedImages.get(CK),maxBytes=aggressive?0:8*1024*1024;
  if(imgs){for(const [key,entry] of [...imgs.entries]){if(imgs.bytes<=maxBytes)break;if(entry.users===0)evictDecoded(imgs,key,entry);}}
  if(aggressive){disposeClipShapes(CK);disposePaintCache(CK);disposePathCache(CK);disposeNodePictures(CK);disposeParagraphCache(CK);}
 }
 if(runtime){
  disposeStretchLayers(runtime);
  if(aggressive&&runtime.rasterCache){runtime.rasterCache.clear();runtime.rasterCacheBytes=0;}
  if(aggressive)runtime.gpuRaster?.trim?.();
 }
}
// ---- force dark (src/force-dark.js): what RecordingCanvas.cpp's colorTransformForOp does to the ops of a node, at replay -------------------------------------------------------------
// A bitmap's palette (Bitmap::palette, computed from its pixels once per content): named by the recorded data, as recordedImage names the decoded image. Bounded.
const PALETTES=new Map();
function imagePalette(CK,command,image){
 const pixels=command.pixelData,data=pixels?pixels.base64:(command.raster?.rawKey??command.raster?.dataURL),key=typeof data==='string'?(pixels?`${pixels.colorType}/${pixels.alphaType}/${pixels.width}x${pixels.height}:`:'')+dataId(data):null;
 if(key!==null&&PALETTES.has(key))return PALETTES.get(key);
 const w=image.width(),h=image.height(),px=image.readPixels(0,0,{width:w,height:h,colorType:CK.ColorType.RGBA_8888,alphaType:CK.AlphaType.Unpremul,colorSpace:CK.ColorSpace.SRGB});
 const opaque=pixels?pixels.alphaType==='Opaque'||pixels.colorType==='RGB_565':image.getImageInfo?.().alphaType?.value===CK.AlphaType.Opaque.value;
 const palette=px?bitmapPalette(px,w,h,opaque):'unknown';
 if(key!==null){if(PALETTES.size>=512)PALETTES.clear();PALETTES.set(key,palette);}
 return palette;
}
/** SkColorFilter::filterColor of a recorded colour-filter description: the colour drawn through it on a 1x1 surface, read back unpremultiplied. */
function filterColorThrough(CK,descriptor,color){
 const surface=CK.MakeSurface(1,1);if(!surface)fail('Skia scratch surface allocation failed');const paint=new CK.Paint(),filter=makeSkiaColorFilter(CK,descriptor);
 try{paint.setColor(argb(CK,color));paint.setBlendMode(CK.BlendMode.Src);if(filter)paint.setColorFilter(filter);const c=surface.getCanvas();c.clear(CK.TRANSPARENT);c.drawPaint(paint);surface.flush();const image=surface.makeImageSnapshot();
  try{const px=image.readPixels(0,0,{width:1,height:1,colorType:CK.ColorType.RGBA_8888,alphaType:CK.AlphaType.Unpremul,colorSpace:CK.ColorSpace.SRGB});return px?(px[3]<<24|px[0]<<16|px[1]<<8|px[2])>>>0:color>>>0;}finally{image.delete();}}
 finally{filter?.delete();paint.delete();surface.dispose();}
}
/** The pixels `draw(canvas)` makes on a w x h scratch surface, with SkHighContrastFilter's lightness inversion applied after them, as a new image (unpremultiplied sRGB). */
function invertedOffscreen(CK,w,h,draw){
 {const extent=bitmapExtentProblem(w,h,4);if(extent)fail(`Force-dark inverted layer (${w}x${h}): ${extent}`);}
 const surface=CK.MakeSurface(w,h);if(!surface)fail('Skia force-dark layer allocation failed');
 try{const c=surface.getCanvas();c.clear(CK.TRANSPARENT);draw(c);surface.flush();const snap=surface.makeImageSnapshot();let px;
  try{px=snap.readPixels(0,0,{width:w,height:h,colorType:CK.ColorType.RGBA_8888,alphaType:CK.AlphaType.Unpremul,colorSpace:CK.ColorSpace.SRGB});}finally{snap.delete();}
  if(!px)fail('Skia force-dark layer read-back failed');invertLightnessPixels(px);
  const image=CK.MakeImage({width:w,height:h,alphaType:CK.AlphaType.Unpremul,colorType:CK.ColorType.RGBA_8888,colorSpace:CK.ColorSpace.SRGB},px,w*4);if(!image)fail('Skia rejected the force-dark layer');return image;}
 finally{surface.dispose();}
}
/**
 * A recorded bitmap draw under a node's colour transform (transformPaint with the bitmap's palette): null when it is drawn as recorded, else { image, paint }: the image with the
 * lightness inversion composed after the paint's colour filter (SkHighContrastFilter::Make(...)->makeComposed(paint colour filter)), and the paint without that filter. An ALPHA_8
 * bitmap is drawn in its paint colour, so inverting the image is inverting that colour. The returned image belongs to the caller (deleted after the draw).
 */
function rasterForceDark(CK,command,transform){
 const image=recordedImage(CK,command);
 try{
  const palette=imagePalette(CK,command,image),filter=command.paint?.colorFilterSnapshot??null;
  if(!bitmapShouldInvert(transform,palette,filter?color=>filterColorThrough(CK,filter,color):null))return null;
  const paint={...(command.paint??{argb:0xff000000,flags:1,style:0,strokeWidth:0,strokeMiter:4,strokeCap:0,strokeJoin:0,blendMode:3}),colorFilterSnapshot:null};
  if(command.alpha8){const tint=(command.paint?.argb??0xff000000)>>>0,shown=filter?filterColorThrough(CK,filter,tint|0xff000000):tint|0xff000000;paint.argb=(tint&0xff000000|invertLightnessColor(shown)&0xffffff)>>>0;return {image:null,paint};}
  const inverted=invertedOffscreen(CK,image.width(),image.height(),c=>{const p=new CK.Paint();try{if(filter){const f=makeSkiaColorFilter(CK,filter);p.setColorFilter(f);f?.delete();}c.drawImage(image,0,0,p);}finally{p.delete();}});
  return {image:inverted,paint};
 }finally{releaseRecordedImage(image);}
}
/** Tree::computePalette's input: the fill colour of every full path of a captured vector tree (FullPath::forEachFillColor). */
function vectorFillColors(graphics,tree){
 const out=[],seen=new Set(),get=pointer=>typeof pointer==='object'?pointer:graphics.get(pointer);
 const walk=(pointer,depth=0)=>{if(depth>128||seen.has(pointer))return;seen.add(pointer);const node=get(pointer);if(node?.kind==='group')for(const child of node.children)walk(child,depth+1);else if(node?.kind==='full')out.push(node.props.fillColor>>>0);};
 walk(tree.root);return out;
}
/** Canvas.drawBitmapMesh: the bitmap sampled (bilinear, clamped) over a (meshWidth+1)x(meshHeight+1) lattice of two-triangle cells; per-vertex colors modulate it (SkBlendMode::kModulate). */
function drawBitmapMesh(CK,canvas,image,mesh,paint){
 const cw=mesh.width,ch=mesh.height,count=(cw+1)*(ch+1),tex=new Float32Array(count*2),indices=[];
 for(let y=0;y<=ch;y++)for(let x=0;x<=cw;x++){const at=(y*(cw+1)+x)*2;tex[at]=x*mesh.bitmapWidth/cw;tex[at+1]=y*mesh.bitmapHeight/ch;}
 for(let y=0;y<ch;y++)for(let x=0;x<cw;x++){const a=y*(cw+1)+x,b=a+1,c=a+cw+1,d=c+1;indices.push(a,b,c,b,d,c);}
 const colors=mesh.colors?Float32Array.from(mesh.colors.flatMap(c=>[((c>>>16)&255)/255,((c>>>8)&255)/255,(c&255)/255,(c>>>24)/255])):null;
 const vertices=CK.MakeVertices(CK.VertexMode.Triangles,Float32Array.from(mesh.positions),tex,colors,indices);
 const shader=image.makeShaderOptions(CK.TileMode.Clamp,CK.TileMode.Clamp,CK.FilterMode.Linear,CK.MipmapMode.None),meshPaint=paint?paint.copy():new CK.Paint();
 try{meshPaint.setShader(shader);canvas.drawVertices(vertices,CK.BlendMode.Modulate,meshPaint);}finally{meshPaint.delete();shader.delete();vertices.delete();}
}
const PIXEL_BYTES={RGBA_8888:4,RGB_565:2,RGBA_F16:8,RGBA_1010102:4};
function makePixelDataImage(CK,data){
 const bpp=PIXEL_BYTES[data.colorType];if(!bpp||CK.ColorType[data.colorType]===undefined||CK.AlphaType[data.alphaType]===undefined)fail('Unsupported Bitmap pixel data format '+data.colorType+'/'+data.alphaType);
 const bytes=base64Bytes(data.base64);if(bytes.length!==data.width*data.height*bpp)fail('Bitmap pixel data length does not match its extent');
 const image=CK.MakeImage({width:data.width,height:data.height,colorType:CK.ColorType[data.colorType],alphaType:CK.AlphaType[data.alphaType],colorSpace:CK.ColorSpace.SRGB},bytes,data.width*bpp);if(!image)fail('Skia rejected Bitmap pixel data');return image;
}
/** Skia color types a Bitmap config rasterizes on (RGB_565 opaque 2 B, RGBA_F16 8 B, RGBA_1010102 4 B); other configs use the N32 surface. */
function bitmapSurfaceSpec(CK,type){
 const spec={RGB_565:[CK.ColorType.RGB_565,2,CK.AlphaType.Opaque],RGBA_F16:[CK.ColorType.RGBA_F16,8,CK.AlphaType.Premul],RGBA_1010102:[CK.ColorType.RGBA_1010102,4,CK.AlphaType.Premul]}[type];
 if(!spec)fail('No Skia surface color type for Bitmap config '+type);if(spec[0]===undefined)fail('This CanvasKit build has no color type for Bitmap.Config.'+type);
 return {colorType:spec[0],bytes:spec[1],alphaType:spec[2]};
}
// A raster of a recorded canvas owns the clock as the raster bucket of the time breakdown (src/time-breakdown.js): two clock reads per raster, not per draw call.
export function rasterizeSkiaCanvas(runtime,backend,graphics,receiver,width,height,options={}){
 const tb=runtime.tb;if(!tb)return rasterizeSkiaCanvasTimed(runtime,backend,graphics,receiver,width,height,options);
 const previous=tb.enter(BUCKET.RASTER);try{return rasterizeSkiaCanvasTimed(runtime,backend,graphics,receiver,width,height,options);}finally{tb.leave(previous);}
}
function rasterizeSkiaCanvasTimed(runtime,backend,graphics,receiver,width,height,options={}){
 if(options?.transport==='gpu'||options?.transport==='gpu-png'||options?.transport==='gpu-rgba'||options?.transport==='gpu-bitmap')return rasterizeSkiaCanvasGpu(runtime,backend,graphics,receiver,width,height,options);   // experimental GPU replay (src/gpu-raster.js); the CPU path below is unchanged
 const stats=runtime.rasterStats??={calls:0,rasterized:0,hits:0,keyMs:0,replayMs:0,encodeMs:0};stats.calls++;
 const state=graphics.get(runtime.object(receiver).nativeCanvasHandle,'canvas');
 const t0=performance.now();
 const body=options?.pixels||runtime.rasterCacheDisabled?null:rasterKeyBody(runtime,graphics,state,width);stats.keyMs+=performance.now()-t0;
 const cache=runtime.rasterCache??=new Map(),hit=key=>{const entry=cache.get(key);cache.delete(key);cache.set(key,entry);stats.hits++;return entry;};
 // A reduced-scale request (progressive raster, src/motion-raster.js) is served the full-density raster of the same recording when that is already cached: never worse, and no replay.
 // The scale is part of the key, so a full-density request is never served a reduced raster.
 if(body!==null&&(options?.scale??1)<1){const {scale,...rest}=options,full=Object.keys(rest).length?rest:undefined,fullKey=rasterKeyPrefix(width,height,full)+body;if(cache.has(fullKey)){stats.fullForReduced=(stats.fullForReduced??0)+1;return {...hit(fullKey).result};}}
 const key=body===null?null:rasterKeyPrefix(width,height,options)+body;
 if(key!==null&&cache.has(key)){
  const entry=hit(key);
  // runtime.rasterCacheVerify: shadow-check every hit against a fresh raster (A/B evidence that the key covers everything the pixels depend on).
  if(runtime.rasterCacheVerify){stats.verified=(stats.verified??0)+1;const fresh=rasterizeSkiaCanvasUncached(runtime,backend,graphics,receiver,width,height,options);if(fresh?.dataURL!==entry.result.dataURL||fresh?.pixels&&!samePixels(fresh.pixels,entry.result.pixels))fail(`Raster cache hit differs from a fresh raster (${width}x${height}, ${state.draws.length} commands)`);}
  return {...entry.result};
 }
 stats.rasterized++;
 const result=rasterizeSkiaCanvasUncached(runtime,backend,graphics,receiver,width,height,options);
 if(result?.kind==='rgba-raster')result.rasterId='p'+(runtime.rasterUid=(runtime.rasterUid??0)+1);   // identity of one rasterization: a cache hit returns the same id, so the page already holding it needs no pixels
 else if(result?.scale<1)result.rasterSerial='r'+(runtime.rasterUid=(runtime.rasterUid??0)+1);   // a reduced PNG's identity for the progressive raster's settle rule (src/deferred-raster.js); the page names PNGs by their hash
 if(key!==null&&(result?.kind==='raster'||result?.kind==='rgba-raster'))cacheRaster(runtime,key,result);
 return result;
}
/**
 * options.transport 'gpu' (src/gpu-raster.js, renderer "GPU (experimental)"): the same recording replayed by the same code on the session's WebGL surface; the result is
 * a `bitmap-raster` (an ImageBitmap the Worker transfers to the page). 'gpu-png' (View Drawable layers): the same GPU replay read back and encoded as the PNG raster the
 * CPU path makes (the page shows it the same way). The cache works as on the CPU (the transport is part of the key, so a CPU raster and a GPU raster of
 * the same recording are separate entries; a reduced request is served the cached full GPU raster), except that an entry whose ImageBitmap already left the Worker is served
 * only while the page still holds it. A GPU failure switches the session to CPU (a lost context first gets a new one: GpuRasterController.failed) and the same raster is replayed on the CPU at once; a replay that fails on the CPU as well is
 * the recording's own error and propagates as on the CPU path.
 */
// A GPU raster whose key missed the cache KEY_MISS_STREAK times in a row for its extent (a screen that scrolls or animates: its recording, nested RenderNode display lists included,
// is new on every frame) skips the key for the next KEY_SKIPS rasters of that extent and is replayed without being cached: on a large screen the key alone took about a millisecond
// per frame and never hit. The next raster after the skips computes the key again, and one hit ends the streak. The pixels are the same either way (the cache only returns the
// raster of an identical recording); what changes is that a raster replayed while skipping is not kept for a later identical frame.
const KEY_MISS_STREAK=3,KEY_SKIPS=12,KEY_SKIPS_MAX=60,KEY_STREAKS=runtimeStateMap('src/skia-canvas-host.js raster key streaks');
const keyStreak=(runtime,slot)=>{let streaks=KEY_STREAKS.get(runtime);if(streaks===undefined)KEY_STREAKS.set(runtime,streaks=new Map());let streak=streaks.get(slot);if(streak===undefined){if(streaks.size>=256)streaks.clear();streaks.set(slot,streak={misses:0,skips:0,skipLimit:KEY_SKIPS});}return streak;};
function rasterizeSkiaCanvasGpu(runtime,backend,graphics,receiver,width,height,options){
 const gpu=runtime.gpuRaster,png=options.transport!=='gpu'&&options.transport!=='gpu-bitmap',cpuOptions=options.transport==='gpu-png'?(({transport,...rest})=>Object.keys(rest).length?rest:undefined)(options):{...options,transport:'rgba'};   // the CPU request this one stands for (same key as on a CPU session); png: a raster read back on the Worker (a View layer: 'gpu-png' as a PNG, 'gpu-rgba' as raw pixels), not a frame transferred as an ImageBitmap
 if(gpu?.active!=='gpu'||!gpu.engine)return rasterizeSkiaCanvas(runtime,backend,graphics,receiver,width,height,cpuOptions);
 if(options.transport==='gpu-bitmap'&&(width>SHARED_MAX||height>SHARED_MAX)){return rasterizeSkiaCanvas(runtime,backend,graphics,receiver,width,height,{...options,transport:'gpu-rgba'});}   // a layer larger than the shared layer buffer is read back as pixels
 if(options.transport==='gpu-bitmap'&&!gpu.layerEngine()){gpu.apply(runtime);return rasterizeSkiaCanvas(runtime,backend,graphics,receiver,width,height,{...options,transport:'gpu-rgba'});}   // no second context for the layers: they are read back on the main one
 const stats=runtime.rasterStats??={calls:0,rasterized:0,hits:0,keyMs:0,replayMs:0,encodeMs:0};stats.calls++;
 const state=graphics.get(runtime.object(receiver).nativeCanvasHandle,'canvas');
 const streak=keyStreak(runtime,png?`p${width}x${height}`:`g${width}x${height}`),skip=streak.misses>=KEY_MISS_STREAK&&streak.skips<streak.skipLimit;
 if(skip){streak.skips++;stats.keysSkipped=(stats.keysSkipped??0)+1;}
 const t0=performance.now();
 const body=runtime.rasterCacheDisabled||skip?null:rasterKeyBody(runtime,graphics,state,width);stats.keyMs+=performance.now()-t0;
 const cache=runtime.rasterCache??=new Map(),usable=key=>cache.has(key)&&(png||bitmapRasterUsable(runtime,cache.get(key).result)),hit=key=>{const entry=cache.get(key);cache.delete(key);cache.set(key,entry);stats.hits++;streak.misses=0;streak.skips=0;streak.skipLimit=KEY_SKIPS;return entry;};
 if(body!==null){streak.skips=0;streak.misses++;if(streak.misses>KEY_MISS_STREAK)streak.skipLimit=Math.min(KEY_SKIPS_MAX,streak.skipLimit*2);}   // exponential backoff during sustained scrolling; a hit below resets it to 0
 if(body!==null&&(options.scale??1)<1){const {scale,...rest}=options,fullKey=rasterKeyPrefix(width,height,rest)+body;if(usable(fullKey)){stats.fullForReduced=(stats.fullForReduced??0)+1;return {...hit(fullKey).result};}}
 const key=body===null?null:rasterKeyPrefix(width,height,options)+body;
 if(key!==null&&usable(key))return {...hit(key).result};
 if(key!==null&&cache.has(key)){const stale=cache.get(key);cache.delete(key);runtime.rasterCacheBytes-=stale.size;}   // its ImageBitmap left the Worker and the page dropped it: replay
 stats.rasterized++;
 let result;const g0=performance.now();
 try{result=rasterizeSkiaCanvasUncached(runtime,backend,graphics,receiver,width,height,options);}
 catch(error){
  if(error instanceof GpuRasterError){gpu.failed(error,runtime);return rasterizeSkiaCanvas(runtime,backend,graphics,receiver,width,height,cpuOptions);}
  const cpu=rasterizeSkiaCanvas(runtime,backend,graphics,receiver,width,height,cpuOptions);   // throws when the recording itself fails: the GPU is not the cause
  gpu.fallback(`GPU replay error: ${String(error?.message??error).slice(0,160)}`,runtime);return cpu;
 }
 gpu.noteFrame(performance.now()-g0,runtime);
 if(result.kind==='bitmap-raster')result.rasterId='g'+(runtime.rasterUid=(runtime.rasterUid??0)+1);
 else if(result.kind==='rgba-raster')result.rasterId='p'+(runtime.rasterUid=(runtime.rasterUid??0)+1);   // a View layer read back as raw pixels: named as on the CPU path
 else if(result.scale<1)result.rasterSerial='r'+(runtime.rasterUid=(runtime.rasterUid??0)+1);   // as the CPU path names a reduced PNG
 if(key!==null)cacheRaster(runtime,key,result);
 return result;
}
const CPU_SURFACE_POOL_MAX=2,cpuSurfaces=runtimeStateMap('src/skia-canvas-host.js cpu surfaces');
function disposeCpuSurfaces(CK){const pool=cpuSurfaces.get(CK);if(!pool)return;for(const surface of pool.values())surface.dispose();cpuSurfaces.delete(CK);}
function rasterizeSkiaCanvasUncached(runtime,backend,graphics,receiver,width,height,options={}){
 {const problem=bitmapExtentProblem(width,height,4);if(problem)fail(`Skia raster: ${problem}`);}   // the raster of a bitmap or a View: as large as Android allows a bitmap (src/bitmap-extent.js)
 // options.scale (0 < scale < 1): the same recording replayed on a surface of round(width*scale) x round(height*scale) pixels (progressive raster while the screen is moving, src/compose-canvas-host.js
 // setContentRaster); the page stretches the smaller bitmap over the View's box. Pixel read-backs (Bitmap.getPixel) and typed surfaces are never scaled: they are the bitmap's own memory.
 const scale=options?.scale??1;if(!(Number.isFinite(scale)&&scale>0&&scale<=1))fail('Skia raster scale must be in (0, 1]');
 const pixelScale=options?.pixelScale??1;if(!(Number.isFinite(pixelScale)&&pixelScale>=1&&pixelScale<=4))fail('Skia raster pixelScale must be in [1, 4]');
 if((scale!==1||pixelScale!==1)&&(options?.pixels||options?.surfaceType))fail('Skia raster scale applies to display rasters only');
 const totalScale=scale*pixelScale;
 const pw=totalScale===1?width:Math.max(1,Math.round(width*totalScale)),ph=totalScale===1?height:Math.max(1,Math.round(height*totalScale));
 {const problem=bitmapExtentProblem(pw,ph,4);if(problem)fail(`Skia raster: ${problem}`);}
 const gpuTransport=options?.transport==='gpu'||options?.transport==='gpu-png'||options?.transport==='gpu-rgba'||options?.transport==='gpu-bitmap',gpu=gpuTransport?(options.transport==='gpu-bitmap'?runtime.gpuRaster?.layerEngine():runtime.gpuRaster?.engine):null;if(gpuTransport&&(!gpu||options.pixels||options.surfaceType))fail('Skia GPU raster needs an active GPU engine and a display raster');
 const CK=backend.CanvasKit,state=graphics.get(runtime.object(receiver).nativeCanvasHandle,'canvas'),typed=options?.surfaceType?bitmapSurfaceSpec(CK,options.surfaceType):null,memory=typed?CK.Malloc(Uint8Array,width*height*typed.bytes):null;
 let surfacePool=null,surfaceKey=null,surface=null;
 if(typed)surface=CK.MakeRasterDirectSurface({width,height,colorType:typed.colorType,alphaType:typed.alphaType,colorSpace:CK.ColorSpace.SRGB},memory,width*typed.bytes);
 else if(gpu){const b0=performance.now();try{surface=gpu.begin(pw,ph,options.transport==='gpu-bitmap'?'shared':options.transport==='gpu-png'||options.transport==='gpu-rgba');}finally{if(gpu&&runtime.rasterStats)runtime.rasterStats.gpuBeginMs=(runtime.rasterStats.gpuBeginMs??0)+performance.now()-b0;}}
 else if(pw*ph<=4*1024*1024){surfacePool=cpuSurfaces.get(CK);if(surfacePool===undefined)cpuSurfaces.set(CK,surfacePool=new Map());surfaceKey=`${pw}x${ph}`;surface=surfacePool.get(surfaceKey)??null;if(surface!==null)surfacePool.delete(surfaceKey);else surface=CK.MakeSurface(pw,ph);}
 else surface=CK.MakeSurface(pw,ph);
 if(!surface){if(memory)CK.Free(memory);fail('Skia CPU surface allocation failed');}
 let canvas=surface.getCanvas();const baseSave=canvas.save();
 let scratchPaint=null;const spState={aa:null,argb:null,blend:null,style:null,width:null,miter:null,cap:null,join:null};
 const enums=ckEnums(CK),ws=wasmScratchFor(CK);
 const plainPaint=s=>!s.colorFilterSnapshot&&!s.pathEffect&&!s.maskFilter?.blur&&!s.shadowLayer&&!s.shader;
 const obtainScratchPaint=(s,argbOverride)=>{
  const p=scratchPaint??=new CK.Paint(),aa=!!(s.flags&1),c=(argbOverride!==undefined?argbOverride:s.argb)>>>0,blend=s.blendMode??3;
  if(spState.aa!==aa){p.setAntiAlias(aa);spState.aa=aa;}if(spState.argb!==c){setPaintColor(p,c);spState.argb=c;}if(spState.blend!==blend){p.setBlendMode(enums.blendModes[blend]??{value:blend});spState.blend=blend;}
  if(spState.style!==s.style){p.setStyle(enums.paintStyles[s.style]);spState.style=s.style;}if(spState.width!==s.strokeWidth){p.setStrokeWidth(s.strokeWidth);spState.width=s.strokeWidth;}
  if(spState.miter!==s.strokeMiter){p.setStrokeMiter(s.strokeMiter);spState.miter=s.strokeMiter;}if(spState.cap!==s.strokeCap){p.setStrokeCap(enums.strokeCaps[s.strokeCap]);spState.cap=s.strokeCap;}
  if(spState.join!==s.strokeJoin){p.setStrokeJoin(enums.strokeJoins[s.strokeJoin]);spState.join=s.strokeJoin;}
  return p;
 };
 try{
 canvas.clear(CK.TRANSPARENT);if(options?.transport==='gpu-bitmap')canvas.clipRect(CK.LTRBRect(0,0,pw,ph),CK.ClipOp.Intersect,false);if(totalScale!==1)canvas.scale(pw/width,ph/height);
 const activeNodes=new Set();let replayCount=0;   // a reduced replay (scale < 1) also scales the shadow light geometry, which Skia takes in device pixels (drawNodeShadow)
 // Force dark (src/force-dark.js; src/force-dark-host.js decides it per window and per View layer): options.forceDark is the colour transform of this canvas's own ops ('light' or
 // 'dark'; absent when the window has no force dark, or a View on the way allowed none). Each RenderNode replayed under it gets its own (RenderNode::handleForceDark: its usage hint,
 // its text, its child nodes), none under a node that disallows force dark; a 'usageBegin' marker scope is a background (View.drawBackground's USAGE_BACKGROUND RenderNode).
 let fd=options?.forceDark==='light'||options?.forceDark==='dark'?options.forceDark:null;const fdScopes=[];
 const nodeForceDark=(handle,node)=>{
   const children=[];let hasText=false;
   for(const op of Array.isArray(node.displayList)?node.displayList:[]){
    if(op.op==='renderNode'){const n=renderNodeByHandle(runtime,op.node);children.push({n,hint:n.usageHint??0,x:n.left+n.translationX,y:n.top+n.translationY,width:n.right-n.left,height:n.bottom-n.top});}
    else if(op.op==='text'||op.op==='paragraphRun'||op.op==='skParagraph'||op.text===true)hasText=true;   // DisplayListData::drawTextBlob sets mHasText
   }
   return nodeTransform({hint:renderNodeByHandle(runtime,handle).usageHint??0,hasText,children},child=>{child.n.usageHint=1;});   // RenderNode::setUsageHint(Background) stays set
 };
 const withForceDark=(transform,body)=>{const saved=fd;fd=transform;try{body();}finally{fd=saved;}};
 let lightDx=0,lightDy=0,inheritedAlpha=1,activePic=null;   // inside a stretch layer the device origin is the layer's: the light (device pixels of the whole surface) is moved by it
 const canUsePictures=typeof CK.PictureRecorder==='function'&&!typed;
 let picCache=null;
 const getPicCache=()=>{if(picCache)return picCache;picCache=nodePictures.get(CK);if(!picCache){picCache=new Map();picCache.rasterBytes=0;nodePictures.set(CK,picCache);}return picCache;};
 const picDepsMatch=deps=>{for(let i=0;i<deps.length;i+=3){const cn=renderNodeByHandle(runtime,deps[i]);if(cn.propVersion!==deps[i+1]||cn.displayList!==deps[i+2])return false;}return true;};
 // Pre-check before starting a PictureRecorder so ops whose SkPicture recording can differ from direct draw (SkRecordSaveLayerElimination on saveLayer, device-space drawShadow) or read live state never record or draw through a Picture.
 // Returns aggregate raster byte weight (>=0) when eligible, or -1 when ineligible.
 const picEligible=(list,depth=0)=>{
  if(depth>32||!Array.isArray(list)||list.length===0)return -1;
  let inReorder=false,rBytes=0;
  for(let i=0;i<list.length;i++){
   const c=list[i],op=c.op;
   if(op==='reorderBegin'){inReorder=true;continue;}
   if(op==='reorderEnd'){inReorder=false;continue;}
   if(op==='layerBegin'||op==='layerEnd'||op==='circleProps'||op==='roundRectProps'||op==='ripple'||op==='usageBegin'||op==='usageEnd'||op==='picture'||c.vectorTree)return -1;
   if(op==='raster'){
    if(c.alpha8&&c.paint&&!plainPaint(c.paint))return -1;
    const len=(c.raster?.byteSize??c.raster?.dataURL?.length??0)+(c.pixelData?.base64?.length??0);
    if(len>2*1024*1024)return -1;
    rBytes+=len;
    continue;
   }
   if(op==='renderNode'){
    if(activeNodes.has(c.node))return -1;
    const cn=getRenderNodeReadOnly(runtime,c.node);
    if(cn.layerPaint||cn.layerType!==0||cn.stretch)return -1;
    if(cn.alpha<1&&!(cn.overlap===false&&canPropagateAlpha(cn.displayList)))return -1;
    if(inReorder&&renderNodeShadowCaster(cn)>0)return -1;
    if(cn.displayList){const sub=picEligible(cn.displayList,depth+1);if(sub<0)return -1;rBytes+=sub;}
   }
  }
  return rBytes;
 };
 let cachedLight=null;
 const drawNodeShadow=node=>{
   const z=renderNodeShadowCaster(node);if(!z)return;if(activePic)activePic.hasDynamic=true;const outline=node.outline,casterAlpha=node.alpha*inheritedAlpha*outline.alpha;
   const path=outline.commands?cachedPathFor(CK,outline,outline.commands,outline.fillType):cachedRRectPath(CK,outline.rect,outline.radius);
   const light=cachedLight??(cachedLight=renderLightInfo(runtime,width));
   const z3=ws.z3.toTypedArray(),l3=ws.light3.toTypedArray(),amb4=ws.amb4.toTypedArray(),spot4=ws.spot4.toTypedArray();
   z3[0]=0;z3[1]=0;z3[2]=z*totalScale;
   l3[0]=light.x*totalScale-lightDx;l3[1]=light.y*totalScale-lightDy;l3[2]=light.z*totalScale;
   setColor4f(amb4,node.ambientShadowColor,light.ambientShadowAlpha*casterAlpha);
   setColor4f(spot4,node.spotShadowColor,light.spotShadowAlpha*casterAlpha);
   const nm=node._matrix;
   canvas.save();if(node.left!==0||node.top!==0)canvas.translate(node.left,node.top);if(node.staticMatrix)canvas.concat(node.staticMatrix);if(node.animationMatrix)canvas.concat(node.animationMatrix);if(!isIdentitySkiaMatrix(nm))canvas.concat(nm);
   try{canvas.drawShadow(path,z3,l3,light.radius*totalScale,amb4,spot4,casterAlpha<1?1:0);}finally{canvas.restore();}
 };
 // A stretched RenderNode drawn from a layer, as hwui draws it (RenderProperties::promotedToLayer: a non-empty StretchEffect requires a layer; RenderNodeDrawable draws
 // the layer's image through the stretch, sampled linearly). OFF by default (runtime.stretchLayer: 'gpu' = GPU replays, true = every replay): measured, it does not pay
 // (docs/INTERACTION-PERFORMANCE.md section 26). The node's content is rendered once, without its stretch, into an offscreen surface of the part of the screen it can show;
 // every frame that only changes the stretch (a pull at the edge, the spring-back, a fling absorbed by the edge: the content stands still, the EdgeEffect animates the
 // RenderNode property) draws that image through the stretch matrix instead of replaying the subtree under a new scale. The image is kept per node and per backend (the CPU
 // CanvasKit, or the GPU engine whose context holds the texture) under the key of the node's display list (commandsKeyBody: every command and every RenderNode it reaches,
 // its own stretch excluded) and the device geometry; a node is promoted when its content key repeats from one replay to the next, so content that changes every frame (a
 // list scrolling while stretched) is drawn directly and pays no layer. On the GPU the saved CanvasKit time (~0.3 ms a frame on the heavy feed) is what the subtree's key
 // costs, since Compose re-records the stretched node every frame; on the CPU the resampled image (the raster pipeline in WebAssembly, pixel by pixel) costs more than
 // replaying light content (6-7 ms against 3.6 ms for a 411x722 list of cards and text in Node). Returns false when the node must be drawn directly.
 const drawStretchLayer=(handle,node,stretch)=>{
   if(!runtime.stretchLayer||runtime.stretchLayer==='gpu'&&!gpu||typed||options?.pixels||!Array.isArray(node.displayList)||typeof surface.makeSurface!=='function')return false;
   const m=canvas.getTotalMatrix(),stats=runtime.rasterStats;
   if(m.length<9||m[1]!==0||m[3]!==0||m[6]!==0||m[7]!==0||m[8]!==1||!(m[0]>0)||!(m[4]>0))return false;   // an axis-aligned scale and translation only (no rotation, skew, mirror or perspective)
   const w=node.right-node.left,h=node.bottom-node.top,nl=m[2],nt=m[5],nr=m[0]*w+m[2],nb=m[4]*h+m[5],s=node.stretch,clip=canvas.getDeviceClipBounds();
   // The source pixels the stretched draw can show: the visible clip, extended on a stretched axis to the edge the stretch is anchored at (the stretch moves content away
   // from that edge, so what shows at the clip comes from between the clip and the anchor), within the node's bounds (a layer is the node's size, as in hwui).
   let l=clip[0],t=clip[1],r=clip[2],b=clip[3];
   if(stretch[0]!==1){if(s.vecX>0)l=Math.min(l,Math.floor(nl));else r=Math.max(r,Math.ceil(nr));}
   if(stretch[4]!==1){if(s.vecY>0)t=Math.min(t,Math.floor(nt));else b=Math.max(b,Math.ceil(nb));}
   l=Math.max(l,Math.floor(nl));t=Math.max(t,Math.floor(nt));r=Math.min(r,Math.ceil(nr));b=Math.min(b,Math.ceil(nb));
   if(!(r>l&&b>t))return true;   // nothing of the node can show
   if((r-l)*(b-t)>4*1024*1024)return false;
   const k0=performance.now();const body=commandsKeyBody(runtime,graphics,node.displayList,width);if(stats)stats.stretchLayerKeyMs=(stats.stretchLayerKeyMs??0)+performance.now()-k0;if(body===null)return false;
   const key=`${body}|${l},${t},${r},${b}|${m[0]},${m[2]},${m[4]},${m[5]}|${totalScale}|${fd}`,layers=stretchLayers(runtime,gpu??CK,CK);
   let entry=layers.get(handle);if(entry)layers.delete(handle);else entry={key:null,seen:null,image:null,bytes:0};layers.set(handle,entry);   // most recently used last
   if(!(entry.image&&entry.key===key)){
    if(entry.seen!==key){entry.seen=key;dropStretchLayer(layers,entry);return false;}   // first replay of this content: drawn directly; promoted if the next one repeats it
    dropStretchLayer(layers,entry);
    const layer=surface.makeSurface({width:r-l,height:b-t,colorType:CK.ColorType.RGBA_8888,alphaType:CK.AlphaType.Premul,colorSpace:CK.ColorSpace.SRGB});if(!layer)return false;
    const outer=canvas,odx=lightDx,ody=lightDy;
    try{canvas=layer.getCanvas();canvas.clear(CK.TRANSPARENT);canvas.concat([m[0],0,m[2]-l,0,m[4],m[5]-t,0,0,1]);lightDx=odx+l;lightDy=ody+t;replay(node.displayList);layer.flush();entry.image=layer.makeImageSnapshot();}
    finally{canvas=outer;lightDx=odx;lightDy=ody;layer.delete();}
    if(!entry.image)return false;
    entry.key=key;entry.bytes=(r-l)*(b-t)*4;layers.bytes=(layers.bytes??0)+entry.bytes;trimStretchLayers(layers,handle);
    if(stats)stats.stretchLayerMisses=(stats.stretchLayerMisses??0)+1;
   }else if(stats)stats.stretchLayerHits=(stats.stretchLayerHits??0)+1;
   // device = M * S * M^-1: the layer's pixels (rendered at M) go through the node's stretch; drawn at the layer's device origin, sampled linearly as hwui samples its layer
   const d0=performance.now();canvas.save();try{canvas.concat(stretch);canvas.concat([1/m[0],0,-m[2]/m[0],0,1/m[4],-m[5]/m[4],0,0,1]);canvas.drawImageOptions(entry.image,l,t,CK.FilterMode.Linear,CK.MipmapMode.None,null);}finally{canvas.restore();}if(stats)stats.stretchLayerDrawMs=(stats.stretchLayerDrawMs??0)+performance.now()-d0;
   return true;
 };
 const run=(command,shadow=false)=>{
   if(activePic)activePic.commandCount++;
   if(command.op==='layerBegin'){
    const paint=command.paint?(command.paint.isLayerAlpha?(()=>{const p=new CK.Paint();p.setAlphaf(command.paint.alpha);return p;})():makePaint(CK,fd?transformPaint(fd,command.paint):command.paint)):null;   // SaveLayer has a paint: transformed
    // The bounds are in the coordinates of the matrix current at saveLayer; the replay keeps the canvas at the node's base matrix and gives each command its own, so the
    // layer's bounds are mapped here (their bounding box under a rotation: Skia treats saveLayer bounds as a hint to size the layer, the clip is the commands' own).
    if(command.bounds&&!(command.matrix?.length>6)){const m=command.matrix??[1,0,0,1,0,0],[l,t,r2,b]=command.bounds,xs=[l,r2].flatMap(x=>[t,b].map(y=>m[0]*x+m[2]*y+m[4])),ys=[l,r2].flatMap(x=>[t,b].map(y=>m[1]*x+m[3]*y+m[5]));canvas.saveLayer(paint,CK.LTRBRect(Math.min(...xs),Math.min(...ys),Math.max(...xs),Math.max(...ys)));}else canvas.saveLayer(paint);paint?.delete();return;   // under a perspective matrix the layer is not sized by the hint
   }
   if(command.op==='layerEnd'){canvas.restore();return;}
   const hasClips=!!command.clips?.length,hasMat=!isIdentityCommandMatrix(command.matrix);
   const mutatesCanvas=command.op==='renderNode'||command.op==='picture'||!!command.vectorTree||(command.kind==='skia'&&command.op==='raster'&&(!!command.imageMatrix||(command.imageScale&&command.imageScale!==1)));
   const needSave=hasClips||hasMat||mutatesCanvas;
   if(needSave)canvas.save();
   if(hasClips)applyClips(CK,canvas,command.clips,ws);
   if(hasMat){if(isTranslationCommandMatrix(command.matrix))canvas.translate(command.matrix[4],command.matrix[5]);else canvas.concat(setMat9(SCRATCH_MAT9,command.matrix));}
   if(command.op==='picture'){withForceDark(null,()=>replay(command.draws));}   // DrawPicture: only its paint would be transformed, never the picture's own ops
   else if(command.op==='renderNode'){
    if(activeNodes.has(command.node)||activeNodes.size>=128)fail('Cyclic/excessive RenderNode display-list graph');
    const node=getRenderNodeReadOnly(runtime,command.node),nm=node._matrix,rawAlpha=Math.max(0,Math.min(1,node.alpha)),effectiveAlpha=rawAlpha*inheritedAlpha,alphaByte=Math.round(effectiveAlpha*255),hasLayerProp=!!node.layerPaint||node.layerType!==0;
    if(activePic){activePic.deps.push(command.node,node.propVersion,node.displayList);if(node.stretch)activePic.hasDynamic=true;}
    if(node.displayList&&(hasLayerProp||alphaByte>0)){
     if(shadow)drawNodeShadow(node);activeNodes.add(command.node);
     const pureTrans=!node.staticMatrix&&!node.animationMatrix&&nm.length===9&&nm[0]===1&&nm[1]===0&&nm[3]===0&&nm[4]===1&&nm[6]===0&&nm[7]===0&&nm[8]===1;
     if(pureTrans){const tx=node.left+nm[2],ty=node.top+nm[5];if(tx!==0||ty!==0)canvas.translate(tx,ty);}
     else{if(node.left!==0||node.top!==0)canvas.translate(node.left,node.top);if(node.staticMatrix)canvas.concat(node.staticMatrix);if(node.animationMatrix)canvas.concat(node.animationMatrix);if(!isIdentitySkiaMatrix(nm))canvas.concat(nm);}
     if(node.clipToBounds)canvas.clipRect(setRect4(ws.rect4.toTypedArray(),0,0,node.right-node.left,node.bottom-node.top),CK.ClipOp.Intersect,false);
     if(node.clipBounds)canvas.clipRect(setRect4(ws.rect4.toTypedArray(),node.clipBounds[0],node.clipBounds[1],node.clipBounds[2],node.clipBounds[3]),CK.ClipOp.Intersect,false);
     if(node.clipToOutline&&node.outline){if(node.outline.commands){canvas.clipPath(cachedPathFor(CK,node.outline,node.outline.commands,node.outline.fillType),CK.ClipOp.Intersect,true);}else if(node.outline.empty)canvas.clipRect(setRect4(ws.rect4.toTypedArray(),0,0,0,0),CK.ClipOp.Intersect,false);else if(node.outline.radius===0){const or=node.outline.rect;canvas.clipRect(setRect4(ws.rect4.toTypedArray(),or[0],or[1],or[2],or[3]),CK.ClipOp.Intersect,true);}else{const or=node.outline.rect;canvas.clipRRect(setRRectXY(ws.rrect12.toTypedArray(),or[0],or[1],or[2],or[3],node.outline.radius,node.outline.radius),CK.ClipOp.Intersect,true);}}
     const stretch=renderNodeStretchMatrix(node);   // hwui StretchEffect (approximation documented at renderNodeStretchMatrix); after the clips so the bounds stay fixed
     const needsAlpha=alphaByte<255,singleChildNode=!hasLayerProp&&!stretch&&Array.isArray(node.displayList)&&node.displayList.length===1&&node.displayList[0].op==='renderNode';
     const propagate=!hasLayerProp&&!stretch&&needsAlpha&&(singleChildNode||(node.overlap===false&&canPropagateAlpha(node.displayList)));
     const isolate=hasLayerProp||(needsAlpha&&!propagate);
     if(isolate){
      const layer=node.layerPaint?makePaint(CK,node.layerPaint):new CK.Paint();layer.setAlphaf((node.layerPaint?.alpha??1)*effectiveAlpha);
      let bL=-Infinity,bT=-Infinity,bR=Infinity,bB=Infinity;
      if(node.clipToBounds){bL=Math.max(bL,0);bT=Math.max(bT,0);bR=Math.min(bR,Math.max(0,node.right-node.left));bB=Math.min(bB,Math.max(0,node.bottom-node.top));}
      if(node.clipBounds){bL=Math.max(bL,node.clipBounds[0]);bT=Math.max(bT,node.clipBounds[1]);bR=Math.min(bR,node.clipBounds[2]);bB=Math.min(bB,node.clipBounds[3]);}
      if(node.clipToOutline&&node.outline&&!node.outline.commands&&!node.outline.empty&&node.outline.rect){bL=Math.max(bL,node.outline.rect[0]);bT=Math.max(bT,node.outline.rect[1]);bR=Math.min(bR,node.outline.rect[2]);bB=Math.min(bB,node.outline.rect[3]);}
      if(Number.isFinite(bL)&&Number.isFinite(bT)&&Number.isFinite(bR)&&Number.isFinite(bB))canvas.saveLayer(layer,setRect4(ws.rect4.toTypedArray(),bL,bT,Math.max(bL,bR),Math.max(bT,bB)));else canvas.saveLayer(layer);
      layer.delete();
     }
     let wasReplayed=false;
     {const stats=runtime.rasterStats,list=node.displayList;if(Array.isArray(list)){wasReplayed=REPLAYED_LISTS.has(list);if(!wasReplayed)REPLAYED_LISTS.add(list);if(stats){stats.nodeReplays=(stats.nodeReplays??0)+1;stats.nodeCommands=(stats.nodeCommands??0)+list.length;if(wasReplayed){stats.nodeReplaysSame=(stats.nodeReplaysSame??0)+1;stats.nodeCommandsSame=(stats.nodeCommandsSame??0)+list.length;}}}}   // how often a node replays the display list it replayed before (what retained layers could reuse)
     // RenderNode::prepareTreeImpl: a node that disallows force dark disables it for its subtree; a View layer node of this VM (drawable-view-host recordLayer) is the View's own
     // node, whose transform the View tree decided (options.forceDark); any other node takes its own (handleForceDark)
     const nodeFd=fd===null||node.allowForceDark===false?null:node.viewLayer?fd:nodeForceDark(command.node,node);
     const savedAlpha=inheritedAlpha,savedFd=fd;inheritedAlpha=isolate?1:(propagate?effectiveAlpha:1);fd=nodeFd;
     try{
     if(!stretch){
      const list=node.displayList;
      let drewPic=false;
      if(canUsePictures&&activePic===null&&nodeFd===null&&inheritedAlpha===1&&Array.isArray(list)&&list.length>0){
       const cache=getPicCache();
       let entry=cache.get(list);
       const fontGen=backend.fallback?.generation??0;
       if(entry&&entry.picture){
        const valid=(!entry.hasText||entry.fontGen===fontGen)&&picDepsMatch(entry.deps);
        if(valid){
         replayCount+=entry.commandCount;if(replayCount>MAX_REPLAY_COMMANDS)fail('RenderNode replay command limit exceeded');
         cache.delete(list);cache.set(list,entry);
         canvas.drawPicture(entry.picture);
         drewPic=true;
        }else{
         entry.picture.delete();entry.picture=null;entry.deps=null;cache.rasterBytes=Math.max(0,(cache.rasterBytes??0)-(entry.rBytes??0));entry.rBytes=0;entry.misses=(entry.misses??0)+1;
        }
       }
       if(!drewPic&&wasReplayed&&(entry?.misses??0)<2){
        const rBytes=picEligible(list);
        if(rBytes<0){if(entry)entry.misses=99;else if(cache.size<NODE_PICTURE_MAX)cache.set(list,{picture:null,misses:99,rBytes:0});}
        else{
         const recorder=new CK.PictureRecorder(),cull=setRect4(ws.rect4.toTypedArray(),-1e6,-1e6,1e6,1e6);
         const outerCanvas=canvas,info={deps:[],hasDynamic:false,hasText:false,commandCount:0};
         let pic=null,stored=false;
         try{
          canvas=recorder.beginRecording(cull);activePic=info;
          replay(list);
          pic=recorder.finishRecordingAsPicture();
         }finally{canvas=outerCanvas;activePic=null;recorder.delete();}
         try{
          canvas.drawPicture(pic);drewPic=true;
          if(!info.hasDynamic&&info.commandCount>0){
           const nextEntry={picture:pic,deps:info.deps,hasText:info.hasText,fontGen,commandCount:info.commandCount,misses:entry?.misses??0,rBytes};
           cache.delete(list);cache.set(list,nextEntry);cache.rasterBytes=(cache.rasterBytes??0)+rBytes;stored=true;
           while(cache.size>NODE_PICTURE_MAX||(cache.rasterBytes>NODE_PICTURE_RASTER_BYTES&&cache.size>1)){
            const [oldKey,old]=cache.entries().next().value;
            if(oldKey===list)break;
            cache.delete(oldKey);cache.rasterBytes=Math.max(0,cache.rasterBytes-(old.rBytes??0));old.picture?.delete();
           }
          }else{cache.set(list,{picture:null,misses:99,rBytes:0});}
         }finally{if(!stored)pic?.delete();}
        }
       }
      }
      if(!drewPic)replay(list);
     }
     else{const stats=runtime.rasterStats;if(stats)stats.stretchReplays=(stats.stretchReplays??0)+1;if(!drawStretchLayer(command.node,node,stretch)){if(stats)stats.stretchDirect=(stats.stretchDirect??0)+1;canvas.concat(stretch);replay(node.displayList);}}
     }finally{fd=savedFd;inheritedAlpha=savedAlpha;}
     if(isolate)canvas.restore();activeNodes.delete(command.node);
    }
   }else if(command.vectorTree){if(activePic&&!command.vectorState)activePic.hasDynamic=true;const baseTree=command.vectorState??graphics.get(command.vectorTree,'tree'),tree=inheritedAlpha<254.5/255?{...baseTree,alpha:baseTree.alpha*inheritedAlpha}:baseTree;canvas.translate(command.x,command.y);canvas.scale(command.width/tree.viewportWidth,command.height/tree.viewportHeight);if(command.mirrored){canvas.translate(tree.viewportWidth,0);canvas.scale(-1,1);}canvas.clipRect(CK.LTRBRect(0,0,tree.viewportWidth,tree.viewportHeight),CK.ClipOp.Intersect,true);
    // DrawVectorDrawable has a palette (Tree::computePalette of the fill colours) and the tree's paint (its tint as colour filter, its root alpha): a bitmap op. Inverted, the tree is
    // drawn at device resolution into a scratch layer through its colour filter, inverted, and drawn back at the root alpha.
    if(fd&&bitmapShouldInvert(fd,fillColorsPalette(vectorFillColors(graphics,tree)),command.colorFilter?color=>filterColorThrough(CK,command.colorFilter,color):null)){
     const m=canvas.getTotalMatrix(),sx=Math.hypot(m[0],m[3]),sy=Math.hypot(m[1],m[4]),w=Math.max(1,Math.ceil(tree.viewportWidth*sx)),h=Math.max(1,Math.ceil(tree.viewportHeight*sy));
     const image=invertedOffscreen(CK,w,h,c=>{c.scale(w/tree.viewportWidth,h/tree.viewportHeight);sourceVector(CK,c,graphics,{...tree,alpha:1},command.colorFilter);});
     const p=new CK.Paint();p.setAlphaf(tree.alpha);try{canvas.drawImageRectOptions(image,CK.LTRBRect(0,0,w,h),CK.LTRBRect(0,0,tree.viewportWidth,tree.viewportHeight),CK.FilterMode.Linear,CK.MipmapMode.None,p);}finally{p.delete();image.delete();}
    }else sourceVector(CK,canvas,graphics,tree,command.colorFilter);
   }else if(command.argb!==undefined&&command.kind!=='skia'){const rawPaint=command.paint??{argb:command.argb,flags:1,style:0,strokeWidth:0,strokeMiter:4,strokeCap:0,strokeJoin:0},recorded=scalePaintAlpha(fd?transformPaint(fd,rawPaint):rawPaint,inheritedAlpha),paint=plainPaint(recorded)?obtainScratchPaint(recorded):makePaint(CK,recorded);try{canvas.drawRect4f(command.x,command.y,command.x+command.width,command.y+command.height,paint);}finally{if(paint!==scratchPaint)paint.delete();}
   }else if(command.kind==='skia'){
    // force dark: a paint is transformed (applyColorTransform), a bitmap by its palette, a ripple by the inverse; the RenderThread-animated circle / round rect are drawables, untouched
    const fdRaster=fd&&command.op==='raster'&&command.text!==true?rasterForceDark(CK,command,fd):null,untouched=fd===null||command.op==='raster'||command.op==='skParagraph'||command.op==='circleProps'||command.op==='roundRectProps'||command.op==='ripple';
    const basePaint=fdRaster?fdRaster.paint:untouched?command.paint:transformPaint(fd,command.paint),scaledAlpha=inheritedAlpha<254.5/255?inheritedAlpha:1;
    let paint;
    if(basePaint){
     if(scaledAlpha===1&&basePaint===command.paint&&basePaint.shader?.kind!=='runtime')paint=cachedPaintFor(CK,basePaint);
     else{const isPlain=plainPaint(basePaint);paint=isPlain?obtainScratchPaint(basePaint,scaledAlpha<1?scaleArgbAlpha(basePaint.argb,scaledAlpha):undefined):makePaint(CK,scaledAlpha<1?scalePaintAlpha(basePaint,scaledAlpha):basePaint);}
    }else paint=scaledAlpha<1&&command.op==='raster'&&!command.alpha8?obtainScratchPaint(ALPHA_RASTER_PAINT,scaleArgbAlpha(0xff000000,scaledAlpha)):null;
    const opPaint=basePaint?(scaledAlpha<1&&!plainPaint(basePaint)?scalePaintAlpha(basePaint,scaledAlpha):basePaint):null;
    if(command.op==='path'){canvas.drawPath(cachedPathFor(CK,command,command.commands,command.fillType),paint);}
    else if(command.op==='line'){const a=command.args;canvas.drawLine(a[0],a[1],a[2],a[3],paint);}
    else if(command.op==='point')canvas.drawPoints(CK.PointMode.Points,command.args,paint);
    else if(command.op==='arc'){const a=command.args;canvas.drawArc(setRect4(ws.rect4.toTypedArray(),a[0],a[1],a[2],a[3]),a[4],a[5],command.useCenter,paint);}
    else if(command.op==='circle'){const a=command.args;canvas.drawCircle(a[0],a[1],a[2],paint);}
    else if(command.op==='oval'){const a=command.args;canvas.drawOval(setRect4(ws.rect4.toTypedArray(),a[0],a[1],a[2],a[3]),paint);}
    else if(command.op==='roundRect'){const a=command.args;canvas.drawRRect(setRRectXY(ws.rrect12.toTypedArray(),a[0],a[1],a[2],a[3],a[4],a[5]),paint);}
    else if(command.op==='doubleRoundRect'){const rr=v=>command.pair?CK.RRectXY(v.slice(0,4),v[4],v[5]):new Float32Array(v);canvas.drawDRRect(rr(command.outer),rr(command.inner),paint);}
    else if(command.op==='rect'){const a=command.args;canvas.drawRect4f(a[0],a[1],a[2],a[3],paint);}
    else if(command.op==='circleProps'||command.op==='roundRectProps'||command.op==='ripple'){
     if(activePic)activePic.hasDynamic=true;
     // RecordingCanvas draws whose geometry/paint are CanvasProperty tokens: the values are read NOW, so RenderThread animators (RenderNodeAnimator) move them between frames.
     const value=h=>graphics.get(h),number=h=>{const v=value(h);if(v.kind!=='float')fail('CanvasProperty<Float> expected');return v.value;},paintOf=h=>{const v=value(h);if(v.kind!=='paint')fail('CanvasProperty<Paint> expected');return v.paint;};
     const props=command.props;let drawPaint;
     if(command.op==='ripple'){
      const shader=command.shader,progress=number(props.progress),noise=number(props.noise),f=Math.fround,PI=Math.PI,scale=1.5;
      const circle=(a,b,k,c,sn)=>[f(scale*a+noise*k*Math.cos(scale*c)),f(scale*a+noise*k*Math.sin(scale*sn))];
      // hwui AnimatedRipple::draw: the shader's progress / noise-phase uniforms come from the animated CanvasProperties (same formulas as RippleShader.setNoisePhase).
      const overrides=[['in_progress',[f(progress)]],['in_noisePhase',[f(noise*0.001)]],['in_turbulencePhase',[f(noise)]],
       ['in_tCircle1',[f(scale*0.5+noise*0.01*Math.cos(scale*0.55)),f(scale*0.5+noise*0.01*Math.sin(scale*0.55))]],
       ['in_tCircle2',[f(scale*0.2+noise*-0.0066*Math.cos(scale*0.45)),f(scale*0.2+noise*-0.0066*Math.sin(scale*0.45))]],
       ['in_tCircle3',[f(scale+noise*-0.0066*Math.cos(scale*0.35)),f(scale+noise*-0.0066*Math.sin(scale*0.35))]]];
      const rot=(angle)=>[f(Math.cos(angle)),f(Math.sin(angle))];
      overrides.push(['in_tRotation1',rot(noise*PI*0.0078125+1.7*PI)],['in_tRotation2',rot(noise*PI*-0.0078125+2*PI)],['in_tRotation3',rot(noise*PI*0.0078125+2.75*PI)]);
      if(fd&&command.color!==undefined){const c=transformColorInverse(fd,command.color);overrides.push(['in_color',[((c>>>16)&255)/255,((c>>>8)&255)/255,(c&255)/255,(c>>>24)/255]]);}   // DrawRippleDrawable: mParams.color, the in_color AnimatedRippleDrawable sets
      drawPaint=makePaint(CK,{...paintOf(props.paint),shader:null});attachShader(CK,drawPaint,shader,overrides);
      if(!Number.isFinite(progress))fail('Non-finite ripple progress');
     }else drawPaint=makePaint(CK,paintOf(props.paint));
     try{
      if(command.op==='roundRectProps')canvas.drawRRect(CK.RRectXY([number(props.left),number(props.top),number(props.right),number(props.bottom)],number(props.rx),number(props.ry)),drawPaint);
      else canvas.drawCircle(number(props.cx),number(props.cy),number(props.radius),drawPaint);
     }finally{drawPaint.delete();}
    }
    else if(command.op==='color')canvas.drawColor(argb(CK,fd?transformColor(fd,command.color):command.color,scaledAlpha),{value:command.blendMode??3});   // SkCanvas::drawColor records a DrawPaint
    else if(command.op==='paint')canvas.drawPaint(paint);
    else if(command.op==='raster'){if(command.paint?.maskFilter)fail('Drawing a bitmap with a Paint that carries a BlurMaskFilter is not implemented');const image=fdRaster?.image??recordedImage(CK,command);try{{const extent=bitmapExtentProblem(image.width(),image.height(),4);if(extent)fail(`Recorded widget raster (${image.width()}x${image.height()}): ${extent}`);}const drawImage=p=>{if(command.mesh){drawBitmapMesh(CK,canvas,image,command.mesh,p);return;}if(command.imageMatrix)canvas.concat(command.imageMatrix);if(command.src&&command.dst){const sr=command.src,dr=command.dst;if(command.filter)canvas.drawImageRectOptions(image,setRect4(SCRATCH_RECT4,sr[0],sr[1],sr[2],sr[3]),setRect4(SCRATCH_RECT4B,dr[0],dr[1],dr[2],dr[3]),CK.FilterMode.Linear,CK.MipmapMode.None,p);else canvas.drawImageRect(image,setRect4(SCRATCH_RECT4,sr[0],sr[1],sr[2],sr[3]),setRect4(SCRATCH_RECT4B,dr[0],dr[1],dr[2],dr[3]),p);}else{if(command.imageScale&&command.imageScale!==1){canvas.translate(command.args[0],command.args[1]);canvas.scale(command.imageScale,command.imageScale);if(command.filter)canvas.drawImageOptions(image,0,0,CK.FilterMode.Linear,CK.MipmapMode.None,p);else canvas.drawImage(image,0,0,p);}else if(command.filter)canvas.drawImageOptions(image,command.args[0],command.args[1],CK.FilterMode.Linear,CK.MipmapMode.None,p);else canvas.drawImage(image,command.args[0],command.args[1],p);}};
     if(command.alpha8){
      // ALPHA_8 is coverage only: Skia tints it with the Paint color, then applies the Paint's alpha/filter/blend to the result.
      const c=scaledAlpha<1?scaleArgbAlpha(opPaint?.argb??0xff000000,scaledAlpha):(opPaint?.argb??0xff000000)>>>0,mask=new CK.Paint();
      if(!opPaint||plainPaint(opPaint)){
       const filter=CK.ColorFilter.MakeMatrix([0,0,0,0,((c>>>16)&255)/255,0,0,0,0,((c>>>8)&255)/255,0,0,0,0,(c&255)/255,0,0,0,((c>>>24)&255)/255,0]);
       if(opPaint)mask.setAntiAlias(!!(opPaint.flags&1));
       mask.setBlendMode(enums.blendModes[opPaint?.blendMode??3]??{value:opPaint?.blendMode??3});mask.setColorFilter(filter);
       try{drawImage(mask);}finally{mask.delete();filter.delete();}
      }else{
       const filter=CK.ColorFilter.MakeMatrix([0,0,0,0,((c>>>16)&255)/255,0,0,0,0,((c>>>8)&255)/255,0,0,0,0,(c&255)/255,0,0,0,1,0]);
       mask.setColorFilter(filter);
       const bounds=command.dst?CK.LTRBRect(...command.dst):(!command.imageMatrix&&!command.mesh?CK.XYWHRect(command.args[0],command.args[1],image.width()*(command.imageScale??1),image.height()*(command.imageScale??1)):null);
       if(bounds)canvas.saveLayer(paint,bounds);else canvas.saveLayer(paint);
       try{drawImage(mask);}finally{canvas.restore();mask.delete();filter.delete();}
      }
     }else drawImage(paint);}finally{releaseRecordedImage(image);}}
    else if(command.op==='skParagraph'){
     if(activePic)activePic.hasText=true;
     const baseColor=(command.color??0xff000000)>>>0,fdColor=fd?transformColor(fd,baseColor):baseColor,finalColor=scaledAlpha<1?scaleArgbAlpha(fdColor,scaledAlpha):fdColor;
     const rawShadow=command.shadow,finalShadow=rawShadow&&rawShadow.radius>0?{...rawShadow,color:scaledAlpha<1?scaleArgbAlpha(fd?transformColor(fd,rawShadow.color>>>0):rawShadow.color>>>0,scaledAlpha):(fd?transformColor(fd,rawShadow.color>>>0):rawShadow.color>>>0)}:null;
     drawSkiaParagraph(backend,canvas,command.text,command.args[0],command.args[1],{width:command.width,textSize:command.textSize,weight:command.weight,italic:command.italic,families:command.families,fontVariations:command.fontVariations,nativeTypeface:command.nativeTypeface,direction:command.direction,maxLines:command.maxLines,ellipsis:command.ellipsis,alignment:command.alignment,letterSpacing:command.letterSpacing,lineSpacing:command.lineSpacing,color:finalColor,shadow:finalShadow});
    }
    else if(command.op==='paragraphRun'){if(activePic)activePic.hasText=true;drawSkiaTextRunCommand(backend,canvas,command,paint);}
    else if(command.op==='text'){
     if(activePic)activePic.hasText=true;
     const made=makeFont(backend,command.paint,command.text);
     if(made.shaped)drawSkiaTextRun(backend,canvas,command.text,command.args[0],command.args[1],{...command.paint,weight:command.paint.weight??400,italic:!!command.paint.italic},firstStrongRtl(command.text),paint);
     else{const {font,glyphs}=made;canvas.drawText(command.text,command.args[0],command.args[1],paint,font);
      if(command.paint.flags&0x18){const metrics=font.getMetrics(),width=font.getGlyphWidths(glyphs).reduce((a,b)=>a+b,0),decoration=paint.copy();decoration.setStyle(CK.PaintStyle.Fill);
       if(command.paint.flags&8)canvas.drawRect4f(command.args[0],command.args[1]+metrics.underlinePosition,command.args[0]+width,command.args[1]+metrics.underlinePosition+metrics.underlineThickness,decoration);
       if(command.paint.flags&16)canvas.drawRect4f(command.args[0],command.args[1]+metrics.strikeoutPosition,command.args[0]+width,command.args[1]+metrics.strikeoutPosition+metrics.strikeoutThickness,decoration);decoration.delete();}
     }
    }else fail('Unsupported recorded Skia command '+command.op);if(paint&&!paint._cached&&paint!==scratchPaint)paint.delete();
   }else fail('A legacy graphics command has no Skia representation');if(needSave)canvas.restore();
 };
 const replay=commands=>{let group=null;
  const flush=()=>{
   if(!group)return;
   const g=group;group=null;
   const len=g.length;
   if(len===0)return;
   if(len===1){const n=getRenderNodeReadOnly(runtime,g[0].node);run(g[0],(n.elevation+n.translationZ)>0);return;}
   let anyZ=false;
   for(let i=0;i<len;i++){const n=getRenderNodeReadOnly(runtime,g[i].node);if(n.elevation!==0||n.translationZ!==0){anyZ=true;break;}}
   if(!anyZ){for(let i=0;i<len;i++)run(g[i],false);return;}
   const items=new Array(len);
   for(let i=0;i<len;i++){const n=getRenderNodeReadOnly(runtime,g[i].node);items[i]={command:g[i],index:i,z:n.elevation+n.translationZ};}
   items.sort((x,y)=>x.z-y.z||x.index-y.index);
   for(let i=0;i<len;i++)run(items[i].command,items[i].z>0);
  };
  for(const command of commands){if(++replayCount>MAX_REPLAY_COMMANDS)fail('RenderNode replay command limit exceeded');
   if(command.op==='usageBegin'){if(activePic)activePic.hasDynamic=true;fdScopes.push(fd);if(fd!==null)fd=command.usage===1?'dark':'light';continue;}if(command.op==='usageEnd'){if(activePic)activePic.hasDynamic=true;if(fdScopes.length)fd=fdScopes.pop();continue;}
   if(command.op==='reorderBegin'){flush();group=[];continue;}if(command.op==='reorderEnd'){flush();continue;}
   if(group&&command.op==='renderNode'){group.push(command);continue;}run(command);}
  flush();
 };
 const r0=performance.now();replay(state.draws);
  if(gpu&&(options.transport==='gpu'||options.transport==='gpu-bitmap')){const f0=performance.now(),bitmap=gpu.finish(surface),stats=runtime.rasterStats;if(stats){const ms=performance.now()-r0;stats.replayMs+=ms;stats.gpu=(stats.gpu??0)+1;stats.gpuMs=(stats.gpuMs??0)+ms;stats.gpuFinishMs=(stats.gpuFinishMs??0)+performance.now()-f0;if(options.transport==='gpu-bitmap')stats.gpuLayers=(stats.gpuLayers??0)+1;if(scale!==1){stats.reduced=(stats.reduced??0)+1;stats.reducedMs=(stats.reducedMs??0)+ms;}}return {kind:'bitmap-raster',width:pw,height:ph,...(options.transport==='gpu-bitmap'?{bufferWidth:bitmap.width,bufferHeight:bitmap.height}:{}),...(scale===1?{}:{scale}),...(pixelScale===1?{}:{pixelScale}),bitmap,drawCalls:state.draws.length,source:'official-Skia-Wasm/WebGL'};}
  surface.flush();const image=surface.makeImageSnapshot();
  // options.pixels: the canvas as straight (unpremultiplied) sRGB RGBA8 bytes, for Bitmap.getPixel / compress.
  // options.surfaceType (RGB_565 / RGBA_F16 / RGBA_1010102): the canvas was rasterized on a Skia surface of that color type; options.halfFloats also returns the unpremultiplied RGBA_F16 words (little-endian bytes) for Bitmap.getColor.
  if(options?.pixels){try{const pixels=image.readPixels(0,0,{width,height,colorType:CK.ColorType.RGBA_8888,alphaType:CK.AlphaType.Unpremul,colorSpace:CK.ColorSpace.SRGB});if(!pixels)fail('Skia pixel read-back failed');let raw=null;if(options.raw){   // the bitmap's memory: a typed surface is directly backed by it, the N32 surface is read as premultiplied RGBA8
   if(memory)raw=Uint8Array.from(memory.toTypedArray());else{raw=image.readPixels(0,0,{width,height,colorType:CK.ColorType.RGBA_8888,alphaType:CK.AlphaType.Premul,colorSpace:CK.ColorSpace.SRGB});if(!raw)fail('Skia native pixel read-back failed');raw=Uint8Array.from(raw);}}let halfFloats=null;if(options.halfFloats){halfFloats=image.readPixels(0,0,{width,height,colorType:CK.ColorType.RGBA_F16,alphaType:CK.AlphaType.Unpremul,colorSpace:CK.ColorSpace.SRGB});if(!halfFloats)fail('Skia RGBA_F16 read-back failed');halfFloats=Uint8Array.from(halfFloats);}return {kind:'pixels',width,height,pixels:Uint8Array.from(pixels),raw,halfFloats};}finally{image.delete();}}
  const stats=runtime.rasterStats;const e0=performance.now();if(stats){stats.replayMs+=e0-r0;if(scale!==1){stats.reduced=(stats.reduced??0)+1;stats.reducedMs=(stats.reducedMs??0)+(e0-r0);}if(gpu){stats.gpuPng=(stats.gpuPng??0)+1;stats.gpuMs=(stats.gpuMs??0)+(e0-r0);}}
  const reduced={...(scale===1?{}:{scale}),...(pixelScale===1?{}:{pixelScale})};   // a full-density raster is byte-identical to one made without the option
  // options.transport 'rgba': straight (unpremultiplied) sRGB RGBA8 bytes for the page to put on a canvas (no PNG encode, no base64, no decode); the page keeps a PNG path for every other raster.
  if(options?.transport==='rgba'||options?.transport==='gpu-rgba'){try{const pixels=image.readPixels(0,0,{width:pw,height:ph,colorType:CK.ColorType.RGBA_8888,alphaType:CK.AlphaType.Unpremul,colorSpace:CK.ColorSpace.SRGB});if(!pixels)fail('Skia pixel read-back failed');if(stats)stats.encodeMs+=performance.now()-e0;return {kind:'rgba-raster',width:pw,height:ph,...reduced,pixels,drawCalls:state.draws.length,source:gpu?'official-Skia-Wasm/WebGL':'official-Skia-Wasm/CPU'};}finally{image.delete();}}
 try{const png=image.encodeToBytes(CK.ImageFormat.PNG);if(stats)stats.encodeMs+=performance.now()-e0;if(!png)fail('Skia PNG encoding failed');let binary='';for(let at=0;at<png.length;at+=32768)binary+=String.fromCharCode(...png.subarray(at,at+32768));return {kind:'raster',dataURL:'data:image/png;base64,'+btoa(binary),width:pw,height:ph,...reduced,drawCalls:state.draws.length,source:gpu?'official-Skia-Wasm/WebGL':'official-Skia-Wasm/CPU',pngBytes:png.length};}finally{image.delete();}
 }finally{scratchPaint?.delete();try{surface.getCanvas().restoreToCount(baseSave);}catch{/* a lost GPU context */}if(gpu)gpu.release(surface);else if(surfacePool&&!surfacePool.has(surfaceKey)){surfacePool.set(surfaceKey,surface);if(surfacePool.size>CPU_SURFACE_POOL_MAX){const [oldKey,old]=surfacePool.entries().next().value;surfacePool.delete(oldKey);old.dispose();}}else surface.dispose();if(memory)CK.Free(memory);}
}
// The SkPath of an android.graphics.Path is freed with its Java owner (the cleaner, by kind), and a PathBuilder is described by its contents (src/snapshot-kinds.js)
defineCleanerKind('skia path',(runtime,{ref})=>()=>runtime.skiaHost.releasePath(ref),(runtime,{ref})=>runtime.skiaHost.state.paths.has(ref));
defineSkiaClass('PathBuilder',{describe:builder=>{const path=builder.snapshot();try{return{commands:Array.from(path.toCmds()),fillType:path.getFillType().value};}finally{path.delete();}},
 make:(runtime,{commands,fillType})=>{const CK=runtime.skia.CanvasKit,path=CK.Path.MakeFromCmds(commands);path.setFillType({value:fillType});try{return new CK.PathBuilder(path);}finally{path.delete();}}});
// An app font file's face: made from the font's bytes and registered once with the paragraph font provider under its content-derived name; a snapshot names it by
// that name and those bytes and makes it again the same way (src/snapshot-kinds.js).
function appFontFace(backend,name,data){
 const CK=backend.CanvasKit,ck=CK.Typeface.MakeFreeTypeFaceFromData(data.buffer.slice(data.byteOffset,data.byteOffset+data.byteLength));if(!ck)return null;
 const registeredNames=backend.customFontNames??=new Set();
 if(!registeredNames.has(name)){if(registeredNames.size>=1024)fail('Registered custom font limit (1024) exceeded');backend.fallback.registerCustom(name,data);registeredNames.add(name);}
 backend.fontBoxes?.set(ck,sfntBounds(data,0));return describeSkia(ck,'app font file',{name,data});
}
defineSkiaKind('app font file',(runtime,{name,data})=>appFontFace(runtime.skia,name,data)??fail('App font file '+name+' could not be made again'));
export function createSkiaCanvasHost(runtime,backend){
 const matrixHost=createMatrixAllocationHost();
 const CK=backend.CanvasKit,paths=new Map(),pathHandles=new Map(),keys=new Set();
 // The host's state is one object (host.state), so that a snapshot sees it (docs/SNAPSHOT-RESTORE.md stage 4): a closure's own variables are invisible to any walk.
 const S=withGcRootOwner(runtime?.platform??null,()=>({nextPathHandle:0x620000000n,pathCells:0,clipCells:0,customCount:0,specSeq:0,paths,pathHandles,typefaces:gcRoot(new Map()),faceCache:gcRoot(new Map()),fontFiles:markNoJavaRefs(new Map())}));
 // on the host object the runtime's tables reach, so the collector's host walk would see these: they keep no Java object alive (a Path's SkPath dies with the Path, by its cleaner), as when they were closure variables; pathHandles maps a native handle to the Path's reference number, not to the Path, so that no walk finds a Java object in it
 markNoJavaRefs(paths);markNoJavaRefs(pathHandles);
 // pathCells only grows between recounts (a reset or a released Path does not subtract): past the limit it is recounted over the live paths, so the guard bounds
 // the geometry held now, not every point an app has ever built.
 const overPathLimit=(extra=0)=>{if(S.pathCells+extra<=1000000)return false;S.pathCells=0;for(const p of paths.values())S.pathCells+=p.builder.countPoints();return S.pathCells+extra>1000000;};
 // The SkPath of an android.graphics.Path goes with its Java owner (Path registers it with NativeAllocationRegistry): the cleaner on the owner's record frees it when the collector frees the Path.
 const releasePath=ref=>{const state=paths.get(ref);if(!state)return;paths.delete(ref);if(pathHandles.get(state.handle)===ref)pathHandles.delete(state.handle);S.pathCells=Math.max(0,S.pathCells-state.builder.countPoints());state.builder.delete();};const releasePathWithOwner=receiver=>addCleaner(runtime,runtime.object(receiver),'skia path',{ref:receiver.ref});const add=(owner,signatures)=>signatures.forEach(s=>keys.add(owner+'->'+s));
 const TYPEFACE='Landroid/graphics/Typeface;',PAINT='Landroid/graphics/Paint;',{typefaces,faceCache,fontFiles}=S;
 add(TYPEFACE,[`create(Ljava/lang/String;I)${TYPEFACE}`,`create(${TYPEFACE}I)${TYPEFACE}`,`create(${TYPEFACE}IZ)${TYPEFACE}`,`defaultFromStyle(I)${TYPEFACE}`,'getStyle()I','getWeight()I','isBold()Z','isItalic()Z']);
 add(PAINT,[`setTypeface(${TYPEFACE})${TYPEFACE}`,`getTypeface()${TYPEFACE}`,'getFillPath(Landroid/graphics/Path;Landroid/graphics/Path;)Z']);
 // System faces: the system font map of Android 13's fonts.xml (src/system-fonts.js): sans-serif and its weight aliases, sans-serif-condensed, serif, monospace, serif-monospace,
 // casual, cursive, sans-serif-smallcaps, source-sans-pro and their aliases. A name outside the map answers the default family, as Typeface.create(String, int) does: it is not
 // an error. The Roboto faces of the Skia backend draw sans-serif at the weights and slants it has; every other font is the file fonts.xml names, read when it is first needed.
 const apiStyle=(weight,italic)=>(weight>=600?1:0)|(italic?2:0);   // Typeface.cpp computeAPIStyle
 const variationKey=axes=>axes?.length?axes.map(axis=>axis.tag+'='+axis.value).join(','):'';
 /** The Typeface of a system family at an absolute weight and slant (one object per distinct family, weight, slant, base weight, API style and variation). */
 const systemTypeface=(family,weight,italic,base,api,variation=null)=>{
  const key=family+':'+weight+':'+italic+':'+base+':'+api+':'+variationKey(variation);
  if(faceCache.has(key))return faceCache.get(key);
  const picked=backend.systemFonts?backend.systemFonts.select(family,weight,italic,variation):{backend:true},value=runtime.makeObject(TYPEFACE);
  const info=picked.backend?{face:backend.selectTypeface(weight,italic),...(variation?.length?{fontVariations:variation.map(axis=>({axis:axis.tag,value:axis.value}))}:{})}
   :{custom:true,system:true,systemFont:picked.font,face:picked.file.ck,families:[picked.file.name],fontVariations:picked.fontVariations.length?picked.fontVariations:undefined,fakeBold:weight>=600&&weight-picked.font.weight>=200,fakeItalic:italic&&!picked.font.italic};
  Object.assign(info,{family,style:api,weight,baseWeight:base,italic,reference:value,variation:variation?.length?variation:null});
  typefaces.set(value.ref,info);faceCache.set(key,value);return value;
 };
 const makeTypeface=(family='sans-serif',style=0,weight=null,italic=null,baseHint=null,variation=null)=>{
  const name=typeof family==='string'||family===null||family===undefined?family:runtime.stringCharacters(family),known=systemFamilyOf(name??DEFAULT_SYSTEM_FAMILY)??{family:DEFAULT_SYSTEM_FAMILY,base:400};
  const relative=weight===null,base=baseHint??known.base;
  if((style&~3)!==0)style=0;weight??=Math.min(1000,base+(style&1?300:0));italic??=!!(style&2);   // Typeface::computeRelativeStyle: bold adds 300 to the base weight
  return systemTypeface(known.family,weight,italic,base,relative?style:apiStyle(weight,italic),variation);
 };
 // App fonts: one registered face per distinct font file (content hash + collection index), shared by every Typeface built from it, and registered once with the paragraph font provider under a content-derived family
 // name so SkParagraph can shape and fall back through [app family..., Roboto].
 const registeredNames=backend.customFontNames??=new Set();
 /** A face from font bytes (ttc selects a collection member); null when it is not a font FreeType can read. */
 const registerFontFile=({bytes,ttc=0})=>{
  const hash=sha256Hex(bytes)+':'+ttc,known=fontFiles.get(hash);if(known)return known;
  if(fontFiles.size>=256)fail('Custom font limit (256) exceeded');
  const data=sfntMember(bytes,ttc);if(!data||!sfntStyle(data,0))return null;
  const name='apk-font-'+hash.slice(0,32).replace(':','-'),ck=appFontFace(backend,name,data);if(!ck)return null;
  const entry={ck,name,axes:sfntAxes(data,0),size:data.length,bytes:data};fontFiles.set(hash,entry);return entry;   // bytes: the font file Minikin's collections open (src/minikin-text.js)
 };
 // Minikin FontFamily::getClosestMatch (score = weight grades apart + 2 for a slant mismatch) and computeFakery (fake bold when the wanted weight is >= 600 and 200+ above the font's; fake italic for an italic request on an upright font)
 const closest=(fonts,weight,italic)=>{let best=null,score=Infinity;for(const f of fonts){const s=Math.abs(Math.trunc(weight/100)-Math.trunc(f.weight/100))+(italic===f.italic?0:2);if(s<score){best=f;score=s;}}return best;};
 const bindCustom=info=>{
  const chain=info.spec.families.map(fonts=>closest(fonts,info.weight,info.italic)),primary=chain[0];
  info.selected=primary;info.face=primary.file.ck;info.families=chain.map(font=>font.file.name);
  info.fontVariations=primary.axes?.length?primary.axes.map(axis=>({axis:axis.tag,value:axis.value})):undefined;
  info.fakeBold=info.weight>=600&&info.weight-primary.weight>=200;info.fakeItalic=info.italic&&!primary.italic;
 };
 const makeCustom=(spec,weight,italic,baseWeight,style)=>{
  const key=weight+':'+italic+':'+baseWeight+':'+style;if(spec.cache.has(key))return spec.cache.get(key);
  if(S.customCount>=4096)fail('Custom Typeface limit (4096) exceeded');
  const value=runtime.makeObject(TYPEFACE),info={custom:true,spec,family:'custom',weight,italic,baseWeight,style,reference:value};bindCustom(info);
  typefaces.set(value.ref,info);spec.cache.set(key,value);S.customCount++;return value;
 };
 /** Typeface.CustomFallbackBuilder / Typeface.Builder result: `families` is the chain [[{file,weight,italic,axes}]...] (file from registerFontFile); the style picks the font of each family at use. */
 const customTypeface=({families,weight,italic,baseWeight,style})=>makeCustom({id:S.specSeq++,families,cache:new Map()},weight,italic,baseWeight??weight,style??apiStyle(weight,italic));
 const resolveTypeface=reference=>{if(reference===null||reference===undefined||reference===0)reference=makeTypeface();const info=typefaces.get(reference.ref);if(!info)fail('Typeface has no installed native Skia font state');return info;};
 /** What the text paths need of a Typeface: the Skia face, the paragraph family chain, variation coordinates and the synthetic styles Android applies. */
 const faceState=info=>({nativeTypeface:info.face,weight:info.weight,italic:info.italic,...(info.families?{families:info.families}:{}),...(info.fontVariations?{fontVariations:info.fontVariations}:{}),...(info.fakeBold?{fakeBold:true}:{}),...(info.fakeItalic?{fakeItalic:true}:{})});
 add(PATH,['<init>()V',`<init>(${PATH})V`,'reset()V','rewind()V','moveTo(FF)V','rMoveTo(FF)V','lineTo(FF)V','rLineTo(FF)V','quadTo(FFFF)V','rQuadTo(FFFF)V','cubicTo(FFFFFF)V','rCubicTo(FFFFFF)V','close()V','isEmpty()Z','approximate(F)[F',`set(${PATH})V`,`addPath(${PATH})V`,'setFillType(Landroid/graphics/Path$FillType;)V','getFillType()Landroid/graphics/Path$FillType;']);
 add(PATH,['addRoundRect(FFFFFFLandroid/graphics/Path$Direction;)V']);
 const PICTURE='Landroid/graphics/Picture;';
 add(PICTURE,['<init>()V',`<init>(${PICTURE})V`,'beginRecording(II)Landroid/graphics/Canvas;','endRecording()V','getWidth()I','getHeight()I','requiresHardwareAcceleration()Z','draw(Landroid/graphics/Canvas;)V']);
 add(CANVAS,[`drawPicture(${PICTURE})V`,`drawPicture(${PICTURE}Landroid/graphics/RectF;)V`,`drawPicture(${PICTURE}Landroid/graphics/Rect;)V`]);
 const OP='Landroid/graphics/Path$Op;',OPS=['DIFFERENCE','INTERSECT','UNION','XOR','REVERSE_DIFFERENCE'],CK_OPS=['Difference','Intersect','Union','XOR','ReverseDifference'];
 add(PATH,[`op(${PATH}${OP})Z`,`op(${PATH}${PATH}${OP})Z`]);add(OP,[`values()[${OP}`]);
 add(PATH,['readOnlyNI()J','getNativeInstance()J']);
 // Path geometry added in the Lottie/Glide round: shapes, arcs, offsets and transforms over CanvasKit's PathBuilder (SkPath::addRect/addOval/addCircle/addArc/arcTo/offset/transform).
 const DIR='Landroid/graphics/Path$Direction;',RF='Landroid/graphics/RectF;',MATRIX='Landroid/graphics/Matrix;';
 add(PATH,[`addRect(${RF}${DIR})V`,`addRect(FFFF${DIR})V`,`addOval(${RF}${DIR})V`,`addOval(FFFF${DIR})V`,`addCircle(FFF${DIR})V`,`addArc(${RF}FF)V`,'addArc(FFFFFF)V',`arcTo(${RF}FFZ)V`,`arcTo(${RF}FF)V`,'arcTo(FFFFFFZ)V',
  'offset(FF)V',`offset(FF${PATH})V`,`transform(${MATRIX})V`,`transform(${MATRIX}${PATH})V`,`addPath(${PATH}${MATRIX})V`,`addPath(${PATH}FF)V`,`computeBounds(${RF}Z)V`,'incReserve(I)V','toggleInverseFillType()V','isInverseFillType()Z']);
 add(PATH,['addRoundRect(Landroid/graphics/RectF;[FLandroid/graphics/Path$Direction;)V']);
 add(PATH,['addRoundRect(Landroid/graphics/RectF;FFLandroid/graphics/Path$Direction;)V','addRoundRect(FFFF[FLandroid/graphics/Path$Direction;)V']);
 add(CANVAS,['drawColor(ILandroid/graphics/PorterDuff$Mode;)V','drawDoubleRoundRect(Landroid/graphics/RectF;FFLandroid/graphics/RectF;FFLandroid/graphics/Paint;)V','drawDoubleRoundRect(Landroid/graphics/RectF;[FLandroid/graphics/RectF;[FLandroid/graphics/Paint;)V']);
 add(CANVAS,[`drawPath(${PATH}Landroid/graphics/Paint;)V`,'drawCircle(FFFLandroid/graphics/Paint;)V','drawOval(FFFFLandroid/graphics/Paint;)V','drawRoundRect(FFFFFFLandroid/graphics/Paint;)V','drawColor(I)V','drawText(Ljava/lang/String;FFLandroid/graphics/Paint;)V','drawText(Ljava/lang/String;IIFFLandroid/graphics/Paint;)V','drawText(Ljava/lang/CharSequence;IIFFLandroid/graphics/Paint;)V','drawText([CIIFFLandroid/graphics/Paint;)V','clipRect(FFFF)Z','clipRect(Landroid/graphics/Rect;)Z',`clipPath(${PATH})Z`]);
 add(CANVAS,['drawRect(Landroid/graphics/RectF;Landroid/graphics/Paint;)V','drawRoundRect(Landroid/graphics/RectF;FFLandroid/graphics/Paint;)V','drawOval(Landroid/graphics/RectF;Landroid/graphics/Paint;)V','saveLayer(FFFFLandroid/graphics/Paint;)I','save()I','restore()V','restoreToCount(I)V','getSaveCount()I']);
 add(CANVAS,['setCompatibilityVersion(I)V','<init>(J)V','getClipBounds(Landroid/graphics/Rect;)Z','getClipBounds()Landroid/graphics/Rect;']);
 add(CANVAS,['quickReject(FFFF)Z','quickReject(Landroid/graphics/RectF;)Z',`quickReject(${PATH})Z`,'quickReject(FFFFLandroid/graphics/Canvas$EdgeType;)Z','quickReject(Landroid/graphics/RectF;Landroid/graphics/Canvas$EdgeType;)Z',`quickReject(${PATH}Landroid/graphics/Canvas$EdgeType;)Z`,'drawColor(J)V','getDrawFilter()Landroid/graphics/DrawFilter;','setDrawFilter(Landroid/graphics/DrawFilter;)V']);
 add(CANVAS,['drawLine(FFFFLandroid/graphics/Paint;)V','drawPoint(FFLandroid/graphics/Paint;)V','drawArc(FFFFFFZLandroid/graphics/Paint;)V','drawArc(Landroid/graphics/RectF;FFZLandroid/graphics/Paint;)V']);
 add(CANVAS,['drawTextRun(Ljava/lang/CharSequence;IIIIFFZLandroid/graphics/Paint;)V','drawTextRun(Ljava/lang/String;IIIIFFZLandroid/graphics/Paint;)V','drawTextRun([CIIIIFFZLandroid/graphics/Paint;)V']);
 add(CANVAS,['clipRect(FFFFLandroid/graphics/Region$Op;)Z','clipRect(IIIILandroid/graphics/Region$Op;)Z','clipRect(Landroid/graphics/Rect;Landroid/graphics/Region$Op;)Z','clipRect(Landroid/graphics/RectF;Landroid/graphics/Region$Op;)Z',`clipPath(${PATH}Landroid/graphics/Region$Op;)Z`,'clipOutRect(FFFF)Z','clipOutRect(IIII)Z','clipOutRect(Landroid/graphics/Rect;)Z','clipOutRect(Landroid/graphics/RectF;)Z',`clipOutPath(${PATH})Z`]);
 add(CANVAS,['concat(Landroid/graphics/Matrix;)V','clipRect(IIII)Z','save(I)I']);
 add(CANVAS,['clipRect(Landroid/graphics/RectF;)Z']);
 // Canvas.saveLayer / saveLayerAlpha: a real offscreen layer (SkCanvas::saveLayer) bounded by the rectangle when one is given, composited back with the paint's alpha / blend / color filter on restore.
 add(CANVAS,[`saveLayer(${RF}Landroid/graphics/Paint;)I`,`saveLayer(${RF}Landroid/graphics/Paint;I)I`,'saveLayer(FFFFLandroid/graphics/Paint;I)I',`saveLayerAlpha(${RF}I)I`,`saveLayerAlpha(${RF}II)I`,'saveLayerAlpha(FFFFI)I','saveLayerAlpha(FFFFII)I',`getMatrix(${MATRIX})V`,`getMatrix()${MATRIX}`]);
 // android.graphics.PathMeasure over CanvasKit's ContourMeasure (SkContourMeasureIter): the current contour of the path set with setPath, advanced by nextContour().
 const PATH_MEASURE='Landroid/graphics/PathMeasure;',measures=new Map(),floatBitsOf=x=>{bits.setFloat32(0,x,true);return bits.getInt32(0,true);};
 add(PATH_MEASURE,['<init>()V',`<init>(${PATH}Z)V`,`setPath(${PATH}Z)V`,'getLength()F','isClosed()Z','nextContour()Z','getPosTan(F[F[F)Z',`getSegment(FF${PATH}Z)Z`,'getMatrix(FLandroid/graphics/Matrix;I)Z']);
 const releaseMeasure=state=>{state.contour?.delete();state.iter?.delete();state.shape?.delete();state.contour=state.iter=state.shape=null;};
 const setMeasurePath=(state,pathRef,forceClosed)=>{releaseMeasure(state);if(!pathRef)return;state.shape=path(pathRef).builder.snapshot();state.iter=new CK.ContourMeasureIter(state.shape,!!forceClosed,1);state.contour=state.iter.next();};
 const measure=(vm,ref)=>{const state=measures.get(ref.ref);if(!state)fail('PathMeasure used before construction');return state;};
 const rectF=ref=>finite(['left','top','right','bottom'].map(field=>number(runtime.object(ref).fields.get(`Landroid/graphics/RectF;->${field}:F`)??0)));
 const path=ref=>{const value=paths.get(ref?.ref);if(!value)fail('Path native state is unavailable');return value;};
 const snapshot=ref=>{const p=path(ref).builder.snapshot();try{return {commands:new Float32Array(p.toCmds()),fillType:p.getFillType().value};}finally{p.delete();}};
 const canvasState=ref=>getVectorGraphics(runtime).get(runtime.object(ref).nativeCanvasHandle,'canvas');
 // Clip queries (clipRect/clipPath's empty answer, getClipBounds, concat) run on a scratch raster canvas: one per extent, kept and reused inside save/restoreToCount, so its clip and
 // matrix start clean every time. Allocating (and zeroing) a surface of the whole canvas for every clip call was most of the Worker's time while a list scrolled (thousands of
 // clips a second). Skia answers the same; nothing is ever drawn on these surfaces. A few extents are kept, least recently used first.
 const scratchSurfaces=new Map();
 const withScratch=(width,height,use)=>{
  let key,surface;
  if(width<=512&&height<=128){
   key='small';surface=scratchSurfaces.get(key);
   if(surface===undefined){surface=CK.MakeSurface(512,128);if(!surface)fail('Skia clip scratch allocation failed');scratchSurfaces.set(key,surface);}
  }else{
   key=width+'x'+height;surface=scratchSurfaces.get(key);
   if(surface===undefined){
    surface=CK.MakeSurface(width,height);if(!surface)fail('Skia clip scratch allocation failed');
    let large=0,oldestKey=null;
    for(const k of scratchSurfaces.keys())if(k!=='small'){if(oldestKey===null)oldestKey=k;large++;}
    if(large>=4&&oldestKey!==null){scratchSurfaces.get(oldestKey).dispose();scratchSurfaces.delete(oldestKey);}
   }else scratchSurfaces.delete(key);
   scratchSurfaces.set(key,surface);
  }
  const canvas=surface.getCanvas(),count=canvas.save();
  try{if(key==='small')canvas.clipRect(CK.LTRBRect(0,0,width,height),CK.ClipOp.Intersect,false);return use(canvas);}finally{canvas.restoreToCount(count);}
 };
 // The clip storage the live canvases still hold (their clip stacks, saved states and recorded draws), each clip once. clipCells only grows between recounts,
 // so this runs when it passes the limit: the guard bounds what is held now, not every clip an app has made (a scrolling list clips thousands of times a second).
 const liveClipCells=()=>{const seen=new Set();let cells=0;const count=list=>{for(const clip of list??[])if(!seen.has(clip)){seen.add(clip);cells+=clip.commands?.length??8;}};const graphics=getVectorGraphics(runtime);for(const object of graphics.handles.values())if(object.kind==='canvas'){graphics.pullCanvasStack(object);count(object.clips);for(const saved of object.stack??[])count(saved.clips);for(const draw of object.draws??[])count(draw.clips);}return cells;};
 const record=(receiver,command)=>{const state=canvasState(receiver),graphics=getVectorGraphics(runtime);bitmaps.flattenFullCanvas(runtime.object(receiver).nativeCanvasHandle);graphics.syncTotals();const cmdBytes=(command.commands?.length??0)*4+(command.text?.length??0);graphics.checkDrawStorage(cmdBytes+graphics._totalBytes);if(state.draws.length>=MAX_CANVAS_COMMANDS&&!isClosingDrawOp(command.op))fail('Skia command limit exceeded');const cells=(command.commands?.length??command.text?.length??0)+graphics._totalCells;if(cells>1000000)fail('Aggregate recorded Skia geometry/text limit exceeded');const entry={kind:'skia',...command,...(command.paint?{paint:recordedPaint(command.paint)}:{}),matrix:isIdentityCommandMatrix(state.matrix)?IDENTITY_CMD_MATRIX:state.matrix.slice(),clips:state.clips?.length?state.clips.slice():EMPTY_CLIPS};state.draws.push(entry);graphics.noteDraw(state,entry);};
 let host;const bitmaps=createBitmapHost(runtime,{recordNative:(handle,command)=>host.recordNative(handle,command),rectF,matrixValues:getMatrixValues});
 host={
  state:S,releasePath,
  bitmaps,
  supports:key=>keys.has(key)||matrixHost.supports(key)||bitmaps.supports(key),canAllocate:type=>type===PATH||type===PICTURE||type===PATH_MEASURE||!!matrixHost.parent(type),parent:type=>matrixHost.parent(type)??bitmaps.parent(type)??(type===OP?'Ljava/lang/Enum;':type===CANVAS?'Landroid/graphics/BaseCanvas;':type==='Landroid/graphics/BaseCanvas;'?'Ljava/lang/Object;':type===PATH||type===TYPEFACE||type===PATH_MEASURE||type===PICTURE?'Ljava/lang/Object;':null),
  interfaces:type=>matrixHost.interfaces?.(type)??[],
  resolveTypeface,customTypeface,registerFontFile,faceState,
  /** Typeface.createFromTypefaceWithVariation: the same family chain with the supported axes (those the font file declares in fvar) set on every font; null when no axis is supported. */
  variationTypeface(reference,axes){
   const info=resolveTypeface(reference);
   if(!info.spec){   // a Typeface of the system font map: Typeface.isSupportedAxes asks the family's fonts and the fallback chain; a font without the axis is left as it is
    const known=backend.systemFonts?.supportedAxes(info.family),kept=axes.filter(axis=>known?.has(axis.tag));if(!kept.length)return axes.length?null:info.variation?systemTypeface(info.family,info.weight,info.italic,info.baseWeight,info.style,null):null;
    return systemTypeface(info.family,info.weight,info.italic,info.baseWeight,info.style,[...(info.variation??[]).filter(axis=>!kept.some(k=>k.tag===axis.tag)),...kept.map(axis=>({tag:axis.tag,value:axis.value}))]);
   }
   const supported=axes.filter(a=>info.spec.families.some(fonts=>fonts.some(f=>f.file.axes.some(x=>x.tag===a.tag))));if(!supported.length)return null;
   const apply=font=>font.file.axes.length?{...font,axes:[...(font.axes??[]).filter(x=>!supported.some(a=>a.tag===x.tag)),...supported.filter(a=>font.file.axes.some(x=>x.tag===a.tag)).map(a=>({tag:a.tag,value:a.value}))]}:font;
   return makeCustom({id:S.specSeq++,families:info.spec.families.map(fonts=>fonts.map(apply)),cache:new Map()},info.weight,info.italic,info.baseWeight,info.style);
  },
  parsePath(handle,text){const ref=pathHandles.get(handle);if(ref===undefined)fail('Invalid or released VM SkPath token');const state=path({ref}),shape=CK.Path.MakeFromSVGString(text);if(!shape)runtime.throwJava('Ljava/lang/IllegalArgumentException;','Invalid SVG pathData');try{const count=shape.countPoints(),old=state.builder.countPoints();if(count>100000||overPathLimit(count-old))fail('Parsed SkPath exceeds bounded geometry storage');const replacement=new CK.PathBuilder(shape);state.builder.delete();state.builder=replacement;S.pathCells=S.pathCells-old+count;}finally{shape.delete();}},
  /** The commands and fill type of the Path object `ref` (what JNI code sees through Path.mNativePath: src/skia-path-layout.js). */
  pathSnapshot(ref){return snapshot(ref);},
  pathByHandle(handle){const ref=pathHandles.get(handle);if(ref===undefined)fail('Invalid or released VM SkPath token');return snapshot({ref});},
  recordNative(handle,command){const graphics=getVectorGraphics(runtime),state=graphics.get(handle,'canvas');bitmaps.flattenFullCanvas(handle);let rasterBytes=(command.raster?.byteSize??command.raster?.dataURL?.length??0)+(command.pixelData?.base64?.length??0);if(rasterBytes>0&&rasterBytes+recordedRasterBytes(graphics)>RECORDED_RASTER_BYTES){runtime.collectForNativeHandles?.('recorded Canvas rasters');if(rasterBytes+recordedRasterBytes(graphics)>RECORDED_RASTER_BYTES)fail(`Recorded Canvas rasters of the live canvases exceed ${RECORDED_RASTER_BYTES/1048576} MiB`);}/* a collection first: canvases the app dropped release theirs (vector-native releaseWithOwner) */graphics.reserveDrawStorage((command.commands?.length??0)*4+(command.text?.length??0));if(state.draws.length>=MAX_CANVAS_COMMANDS&&!isClosingDrawOp(command.op))fail('Skia command limit exceeded');const entry={kind:'skia',...command,...(command.paint?{paint:recordedPaint(command.paint)}:{}),matrix:isIdentityCommandMatrix(state.matrix)?IDENTITY_CMD_MATRIX:state.matrix.slice(),clips:state.clips?.length?state.clips.slice():EMPTY_CLIPS};state.draws.push(entry);graphics.noteDraw(state,entry);},
  textBounds(text,state={}){const face=resolveTypeface(state.typefaceRef);return measureSkiaTextBounds(backend,text,{...state,...faceState(face)});},
  measureRun(text,options={},state={}){const face=resolveTypeface(state.typefaceRef);return measureSkiaRun(backend,text,{...state,...options,...faceState(face)});},
  measureRunAdvances(text,options={},state={}){const face=resolveTypeface(state.typefaceRef);return measureSkiaRunAdvances(backend,text,{...state,...options,...faceState(face)});},
  /** Paint.hasGlyph: the paint's typeface (else Roboto of its weight/style) has a glyph for every character, the Android fallback chain included. */
  hasGlyph(text,state={}){if(!text.length)return false;const face=resolveTypeface(state.typefaceRef),CK=backend.CanvasKit,font=new CK.Font(face.face??backend.typeface,12);
   try{const ids=font.getGlyphIDs(text);if(ids.length&&ids.every(id=>id!==0))return true;}finally{font.delete();}
   return !!backend.fallback?.covers(text,{weight:face.weight,italic:face.italic});},
  measureText(text,state={}){const face=resolveTypeface(state.typefaceRef);return measureSkiaText(backend,text,{...state,...faceState(face)});},
  readStatic(vm,field){const bitmapStatic=bitmaps.readStatic(field);if(bitmapStatic)return bitmapStatic;if(field.owner===OP&&OPS.includes(field.name))return{handled:true,value:bitmaps.enumValue(OP,OPS,field.name)};if(field.owner===TYPEFACE&&['DEFAULT','DEFAULT_BOLD','SANS_SERIF','SERIF','MONOSPACE'].includes(field.name))return{handled:true,value:makeTypeface(field.name==='SERIF'?'serif':field.name==='MONOSPACE'?'monospace':'sans-serif',field.name==='DEFAULT_BOLD'?1:0)};return null;},
  dispose(){runtime.rasterCache?.clear();runtime.rasterCacheBytes=0;disposeStretchLayers(runtime);disposeDecodedImages(CK);disposeShapedRuns(CK);disposeParagraphCache(CK);disposeClipShapes(CK);disposePaintCache(CK);disposePathCache(CK);disposeNodePictures(CK);disposeFontCache(CK);disposeCpuSurfaces(CK);disposeWasmScratch(CK);disposeMatrixScratch(runtime);disposeRenderNodeScratch(runtime);for(const surface of scratchSurfaces.values())surface.dispose();scratchSurfaces.clear();for(const f of fontFiles.values())f.ck.delete();fontFiles.clear();for(const m of measures.values())releaseMeasure(m);measures.clear();for(const p of paths.values())p.builder.delete();paths.clear();pathHandles.clear();},
  // A Canvas draw with a non-finite coordinate (an arc of NaN degrees, a rectangle of an Infinity scale) is dropped by Skia (SkCanvas quick-rejects it, a non-finite path
  // is not drawn): the same draws nothing here, said once in the trace, instead of ending the frame.
  // A transform that makes the matrix non-finite (a rotation by NaN degrees, a scale by Infinity) leaves the canvas drawing nothing until the restore that undoes it, as every draw
  // through a non-finite SkMatrix is rejected.
  invoke(vm,method,args){
   const canvasOp=vm.isSubtype?.(method.owner,CANVAS)&&typeof args[0]==='object'&&args[0]&&vm.object(args[0]).nativeCanvasHandle!==undefined,state=canvasOp?canvasState(args[0]):null;
   if(state?.nonFinite&&(method.name.startsWith('draw')||MATRIX_OPS.has(method.name)))return method.result==='Z'?0:undefined;
   if(state?.nonFinite&&CLIP_OPS.has(method.name))return 0;
   try{return host.invokeChecked(vm,method,args);}
   catch(error){
    if(error?.name!=='APKError'||error.message!=='Non-finite Skia geometry'||!canvasOp||!(method.name.startsWith('draw')||MATRIX_OPS.has(method.name)))throw error;
    if(MATRIX_OPS.has(method.name)){state.nonFinite=true;getVectorGraphics(vm).pushCanvasMatrix(state);}
    if(!vm.nonFiniteDrawNoted){vm.nonFiniteDrawNoted=true;vm.record(`HOST Canvas.${method.name} with a non-finite coordinate: nothing is drawn (SkCanvas rejects it)`);}
    return method.result==='Z'?0:undefined;
   }
  },
  invokeChecked(vm,method,args){if(bitmaps.supports(method.owner+'->'+method.name+method.signature))return bitmaps.invoke(vm,method,args);if(matrixHost.supports(method.owner+'->'+method.name+method.signature))return matrixHost.invoke(vm,method,args);const name=method.name,receiver=args[0];
   if(method.owner===CANVAS&&name==='setCompatibilityVersion'){vm.canvasCompatibilityVersion=args[0]|0;vm.record(`CANVAS compatibility target=${vm.canvasCompatibilityVersion} [actual process graphics policy]`);return;}
   if(method.owner===TYPEFACE){
    if(name==='create'){
     if(method.parameters[0]==='Ljava/lang/String;')return makeTypeface(args[0],args[1]);   // an unknown family name answers the default typeface (no exception)
     const source=resolveTypeface(args[0]);
     if(method.parameters.length===3){   // create(Typeface, weight, italic): an absolute style over the same family chain
      if(args[1]<0||args[1]>1000)vm.throwJava('Ljava/lang/IllegalArgumentException;','Typeface weight must be0..1000');
      return source.spec?makeCustom(source.spec,args[1],!!args[2],source.baseWeight,apiStyle(args[1],!!args[2])):makeTypeface(source.family,0,args[1],!!args[2],source.baseWeight,source.variation);
     }
     let style=args[1];if((style&~3)!==0)style=0;
     if(style===source.style)return source.reference;
     return source.spec?makeCustom(source.spec,Math.min(1000,source.baseWeight+(style&1?300:0)),!!(style&2),source.baseWeight,style):makeTypeface(source.family,style,null,null,source.baseWeight,source.variation);
    }
    if(name==='defaultFromStyle')return makeTypeface('sans-serif',args[0]);
    const info=resolveTypeface(receiver);return name==='getStyle'?info.style:name==='getWeight'?info.weight:name==='isBold'?(info.style&1?1:0):info.italic?1:0;
   }
   if(method.owner===PAINT&&name==='getFillPath'){
    // Paint.getFillPath(src, dst): the outline the paint would draw (SkPaint::getFillPath). A fill paint gives the source path; a stroke paint gives its stroked outline (width, cap, join,
    // miter); a zero-width stroke is a hairline: dst is the source and the result is false. Path effects (dashes) are not applied: the paint host does not hold them.
    const state=getPaintState(vm,receiver);if(args[1]==null||args[1]===0||args[2]==null||args[2]===0)vm.throwJava('Ljava/lang/NullPointerException;',null);
    const source=path(args[1]).builder.snapshot();let outline=null,filled=1;
    try{
     const style=state.style|0,width=Number(state.strokeWidth??0);
     if(style!==0&&width>0){const caps=[CK.StrokeCap.Butt,CK.StrokeCap.Round,CK.StrokeCap.Square],joins=[CK.StrokeJoin.Miter,CK.StrokeJoin.Round,CK.StrokeJoin.Bevel];
      outline=source.makeStroked({width,miter_limit:Number(state.strokeMiter??4),cap:caps[state.strokeCap|0]??caps[0],join:joins[state.strokeJoin|0]??joins[0]});if(!outline)filled=0;}
     else if(style!==0)filled=0;   // hairline
     const target=path(args[2]),replacement=new CK.PathBuilder(outline??source);target.builder.delete();target.builder=replacement;S.pathCells+=replacement.countPoints();
    }finally{source.delete();outline?.delete();}
    return filled;
   }
   if(method.owner===PAINT){const state=getPaintState(vm,receiver);if(name==='getTypeface')return state.typefaceRef??null;const value=args[1]==null||args[1]===0?null:args[1];if(value)resolveTypeface(value);state.typefaceRef=value;pushPaintState(vm,receiver);return value;}
   if(method.owner===CANVAS&&name==='<init>'){const handle=args[1];getVectorGraphics(vm).get(handle,'canvas');const object=vm.object(receiver);object.nativeCanvasHandle=handle;for(const[field,type,value]of [['mNativeCanvasWrapper','J',handle],['mDensity','I',0],['mScreenDensity','I',0]])vm.storeField(object.fields,`${CANVAS}->${field}:${type}`,value);object.canvasDensity=0;if(!bitmaps.isBitmapCanvas(handle))getVectorGraphics(vm).bindCanvas(receiver,handle);return;}
   if(method.owner===PICTURE||(method.owner===CANVAS&&name==='drawPicture')){
    // android.graphics.Picture: a recorded command list (a software Canvas that is frozen by endRecording()) replayed under the target canvas's matrix and clip.
    const graphics=getVectorGraphics(vm);
    const play=(canvasRef,pictureRef,dst)=>{
     const picture=vm.object(pictureRef).picture;if(!picture)fail('Picture used before construction');
     if(picture.recording)endRecording(pictureRef);
     const state=canvasState(canvasRef),saved=state.matrix.slice();
     try{
      if(dst&&state.matrix.length>6){const scaled=picture.width>0&&picture.height>0;preConcatCanvasMatrix(state.matrix,[scaled?(dst.right-dst.left)/picture.width:1,0,0,scaled?(dst.bottom-dst.top)/picture.height:1,dst.left,dst.top]);}
      else if(dst){const[a,b,c,d]=state.matrix;state.matrix[4]+=a*dst.left+c*dst.top;state.matrix[5]+=b*dst.left+d*dst.top;
       if(picture.width>0&&picture.height>0){const sx=(dst.right-dst.left)/picture.width,sy=(dst.bottom-dst.top)/picture.height;state.matrix[0]=a*sx;state.matrix[1]=b*sx;state.matrix[2]=c*sy;state.matrix[3]=d*sy;}}
      record(canvasRef,{op:'picture',draws:picture.draws});
     }finally{state.matrix.length=saved.length;for(let i=0;i<saved.length;i++)state.matrix[i]=saved[i];}
    };
    const endRecording=ref=>{const picture=vm.object(ref).picture;if(!picture.recording)return;picture.draws=graphics.get(vm.object(picture.recording).nativeCanvasHandle,'canvas').draws.slice();picture.recording=null;};
    if(method.owner===CANVAS){
     const rect=args[2]?(method.parameters[1]===RF?rectF(args[2]):['left','top','right','bottom'].map(n=>vm.object(args[2]).fields.get(`Landroid/graphics/Rect;->${n}:I`)??0)):null;
     play(receiver,args[1],rect&&{left:rect[0],top:rect[1],right:rect[2],bottom:rect[3]});return;
    }
    if(name==='<init>'){
     const source=args[1]?vm.object(args[1]).picture:null;if(args[1]&&!source)fail('Picture copy source used before construction');
     if(source?.recording)endRecording(args[1]);
     vm.object(receiver).picture={width:source?.width??0,height:source?.height??0,draws:source?source.draws:[],recording:null};return;
    }
    const picture=vm.object(receiver).picture;if(!picture)fail('Picture used before construction');
    if(name==='beginRecording'){
     if(picture.recording)vm.throwJava('Ljava/lang/IllegalStateException;','Picture already recording, must call #endRecording()');
     const canvas=vm.allocate(CANVAS),object=vm.object(canvas),handle=graphics.createCanvas();graphics.releaseWithOwner(canvas,handle);
     object.nativeCanvasHandle=handle;object.canvasDensity=0;object.canvasWidth=args[1];object.canvasHeight=args[2];
     for(const[field,type,value]of [['mNativeCanvasWrapper','J',handle],['mDensity','I',0],['mScreenDensity','I',0]])vm.storeField(object.fields,`${CANVAS}->${field}:${type}`,value);
     picture.width=args[1];picture.height=args[2];picture.recording=canvas;picture.draws=[];graphics.bindCanvas(canvas,handle);return canvas;
    }
    if(name==='endRecording'){endRecording(receiver);return;}
    if(name==='getWidth')return picture.width;if(name==='getHeight')return picture.height;
    if(name==='requiresHardwareAcceleration')return 0;
    if(name==='draw'){play(args[1],receiver,null);return;}
   }
   if(method.owner===PATH_MEASURE){
    if(name==='<init>'){const state={shape:null,iter:null,contour:null};measures.set(receiver.ref,state);if(args[1])setMeasurePath(state,args[1],args[2]);return;}
    const state=measure(vm,receiver),contour=state.contour;
    if(name==='setPath'){setMeasurePath(state,args[1],args[2]);return;}
    if(name==='getLength')return floatBitsOf(contour?contour.length():0);
    if(name==='isClosed')return contour&&contour.isClosed()?1:0;
    if(name==='nextContour'){if(!state.iter)return 0;state.contour?.delete();state.contour=state.iter.next();return state.contour?1:0;}
    if(name==='getPosTan'||name==='getMatrix'){
      if(!contour)return 0;const distance=number(args[1]),length=contour.length();if(!(distance>=0&&distance<=length))return 0;
      const pos=contour.getPosTan(distance);
      if(name==='getPosTan'){
        for(const [index,offset] of [[2,0],[3,2]]){const array=args[index];if(!array)continue;const target=vm.array(array);if(target.elements.length<2)vm.throwJava('Ljava/lang/ArrayIndexOutOfBoundsException;','array.length < 2');target.elements[0]=floatBitsOf(pos[offset]);target.elements[1]=floatBitsOf(pos[offset+1]);}
        return 1;
      }
      const flags=args[3],m=[1,0,0,0,1,0,0,0,1];
      if(flags&2){m[0]=pos[2];m[1]=-pos[3];m[3]=pos[3];m[4]=pos[2];}
      if(flags&1){m[2]=pos[0];m[5]=pos[1];}
      const values=vm.newArray('[F',9);vm.array(values).elements=m.map(floatBitsOf);
      vm.dispatch({owner:'Landroid/graphics/Matrix;',name:'setValues',parameters:['[F'],result:'V',signature:'([F)V'},[args[2],values],'virtual');return 1;
    }
    if(name==='getSegment'){
      if(!contour)return 0;let start=number(args[1]),stop=number(args[2]);const length=contour.length();if(start<0)start=0;if(stop>length)stop=length;if(!(start<=stop))return 0;
      const segment=contour.getSegment(start,stop,!!args[4]);if(!segment)return 0;
      try{const target=path(args[3]).builder;
        if(args[4]||target.countPoints()===0)target.addPath(segment);
        else{const commands=segment.toCmds();let at=0;while(at<commands.length){const verb=commands[at++];const arity=[2,2,4,5,6,0][verb]??fail('Unknown path verb');const v=commands.slice(at,at+arity);at+=arity;if(verb===0)continue;if(verb===1)target.lineTo(...v);else if(verb===2)target.quadTo(...v);else if(verb===3)target.conicTo(...v);else if(verb===4)target.cubicTo(...v);else target.close();}}
        S.pathCells+=segment.countPoints();return 1;
      }finally{segment.delete();}
    }
    fail('Unknown PathMeasure operation '+name);
   }
   if(method.owner===OP){const array=vm.newArray('['+OP,OPS.length);vm.object(array).elements=OPS.map(item=>bitmaps.enumValue(OP,OPS,item));return array;}
   if(method.owner===PATH){
    if(name==='<init>'){if(paths.size>=4096)runtime.collectForNativeHandles?.('android.graphics.Path');if(paths.size>=4096)fail('Skia Path limit exceeded');let builder;if(args[1]){const source=path(args[1]).builder.snapshot();builder=new CK.PathBuilder(source);source.delete();}else builder=new CK.PathBuilder();if(overPathLimit(builder.countPoints())){builder.delete();fail('Aggregate Skia Path point limit exceeded');}S.pathCells+=builder.countPoints();const pathHandle=S.nextPathHandle++;paths.set(receiver.ref,{builder,handle:pathHandle});pathHandles.set(pathHandle,receiver.ref);releasePathWithOwner(receiver);vm.storeField(vm.object(receiver).fields,`${PATH}->mNativePath:J`,pathHandle);vm.storeField(vm.object(receiver).fields,`${PATH}->isSimplePath:Z`,0);return;}
    const state=path(receiver),builder=state.builder;
    // SkPath takes non-finite coordinates without complaint and becomes a non-finite path, which SkCanvas then refuses to draw (onDrawPath: !path.isFinite() -> nothing):
    // a shape computed from a zero-sized box (a corner shadow of an empty arc, a ratio of a 0 width) draws nothing on Android and nothing here. reset / rewind make it finite again.
    if(name==='reset'||name==='rewind')state.nonFinite=false;
    if(name==='set'&&args[1])state.nonFinite=!!path(args[1]).nonFinite;
    if(name==='addPath'&&args[1]&&path(args[1]).nonFinite)state.nonFinite=true;
    if(NON_FINITE_PATH_OPS.has(name)){
     const numbers=method.parameters.flatMap((type,index)=>type==='F'?[number(args[index+1])]:type===RF&&args[index+1]?['left','top','right','bottom'].map(field=>number(vm.object(args[index+1]).fields.get(`${RF}->${field}:F`)??0)):type==='[F'&&args[index+1]?vm.array(args[index+1]).elements.slice(0,8).map(number):[]);
     if(numbers.some(value=>!Number.isFinite(value))){if(!state.nonFinite)vm.record(`HOST Path.${name} with a non-finite coordinate: the path is not finite and draws nothing (SkPath/SkCanvas)`);state.nonFinite=true;return;}
    }
    if(name==='op'){   // Path.op(Path, Op) / Path.op(Path, Path, Op): SkPathOps over the two snapshots; false when Skia cannot build a result
      const two=method.parameters.length===3,left=two?args[1]:receiver,right=two?args[2]:args[1],ordinal=vm.object(args.at(-1)).enumOrdinal;
      if(!Number.isInteger(ordinal)||ordinal<0||ordinal>=CK_OPS.length)fail('Path.op requires the Path.Op enum');
      const a=path(left).builder.snapshot(),b=path(right).builder.snapshot();let result;
      try{result=CK.Path.MakeFromOp(a,b,CK.PathOp[CK_OPS[ordinal]]);}finally{a.delete();b.delete();}
      if(!result)return 0;
      const count=result.countPoints();if(count>100000||overPathLimit(count)){result.delete();fail('Aggregate Skia Path point limit exceeded');}
      const replacement=new CK.PathBuilder(result);result.delete();state.builder.delete();state.builder=replacement;S.pathCells+=count;return 1;
    }
    if(name==='readOnlyNI'||name==='getNativeInstance'){if(!state.handle){state.handle=S.nextPathHandle++;pathHandles.set(state.handle,receiver.ref);}return state.handle;}
    if(name==='reset'||name==='rewind'){if(name==='reset'){const shape=builder.snapshot(),fill=shape.getFillType();shape.delete();builder.reset();builder.setFillType(fill);}else builder.reset();return;}
    if(name==='set'){if(receiver.ref===args[1]?.ref)return;const source=path(args[1]).builder.snapshot(),count=source.countPoints();if(count>100000||overPathLimit(count)){source.delete();fail('Aggregate Skia Path point limit exceeded');}const replacement=new CK.PathBuilder(source);source.delete();state.builder.delete();state.builder=replacement;S.pathCells+=count;return;}
    if(name==='approximate'){const error=number(args[1]);if(error<0)vm.throwJava('Ljava/lang/IllegalArgumentException;','acceptableError must be greater than or equal to 0');if(!backend.pathApprox)fail('Original AOSP Path approximation Wasm is unavailable');const shape=builder.snapshot();let result;try{result=backend.pathApprox.approximate(shape.toCmds(),error);}finally{shape.delete();}vm.executionByOrigin.host.calls++;vm.record('HOST Path.approximate [original AOSP C++ Wasm / CanvasKit SkPath geometry]');const value=vm.newArray('[F',result.length);vm.array(value).elements=Array.from(result,x=>{bits.setFloat32(0,x,true);return bits.getInt32(0,true);});return value;}
    if(name==='isEmpty'){const shape=builder.snapshot();try{return shape.isEmpty()?1:0;}finally{shape.delete();}}
    if(name==='setFillType'){const index=vm.object(args[1]).fields.get('Landroid/graphics/Path$FillType;->nativeInt:I');if(!Number.isInteger(index)||index<0||index>3)fail('Path requires original FillType enum');builder.setFillType([CK.FillType.Winding,CK.FillType.EvenOdd,CK.FillType.InverseWinding,CK.FillType.InverseEvenOdd][index]);return;}
    if(name==='getFillType'){const shape=builder.snapshot();const index=shape.getFillType().value;shape.delete();const names=['WINDING','EVEN_ODD','INVERSE_WINDING','INVERSE_EVEN_ODD'],owner='Landroid/graphics/Path$FillType;',name=names[index];return vm.readStatic({owner,name,type:owner,key:`${owner}->${name}:${owner}`});}
    if(name==='addPath'&&method.parameters.length===1){const shape=path(args[1]).builder.snapshot(),count=shape.countPoints();if(overPathLimit(count)){shape.delete();fail('Aggregate Skia Path point limit exceeded');}builder.addPath(shape);shape.delete();S.pathCells+=count;return;}
    if(name==='addRoundRect'&&method.parameters[0]==='F'&&method.parameters[4]==='[F'){   // addRoundRect(l, t, r, b, float[] radii, dir): eight radii, x then y per corner
      const radii=vm.array(args[5]);if(radii.elements.length<8)vm.throwJava('Ljava/lang/ArrayIndexOutOfBoundsException;','radii[] needs 8 values');
      const direction=vm.object(args[6]).fields.get('Landroid/graphics/Path$Direction;->nativeInt:I');if(direction!==0&&direction!==1)fail('Path requires original Direction enum');
      const before=builder.countPoints();builder.addRRect(new Float32Array([...finite(args.slice(1,5).map(number)),...finite(radii.elements.slice(0,8).map(number))]),direction===1);
      S.pathCells+=builder.countPoints()-before;if(overPathLimit())fail('Aggregate Skia Path point limit exceeded');return;
    }
    if(name==='addRoundRect'&&method.parameters[0]==='Landroid/graphics/RectF;'&&method.parameters[1]==='F'){   // addRoundRect(RectF, rx, ry, dir)
      const direction=vm.object(args[4]).fields.get('Landroid/graphics/Path$Direction;->nativeInt:I');if(direction!==0&&direction!==1)fail('Path requires original Direction enum');
      const before=builder.countPoints();builder.addRRect(CK.RRectXY(rectF(args[1]),number(args[2]),number(args[3])),direction===1);
      S.pathCells+=builder.countPoints()-before;if(overPathLimit())fail('Aggregate Skia Path point limit exceeded');return;
    }
    if(name==='addRoundRect'&&method.parameters[0]==='F'){const values=finite(args.slice(1,7).map(number)),direction=vm.object(args[7]).fields.get('Landroid/graphics/Path$Direction;->nativeInt:I');if(direction!==0&&direction!==1)fail('Path requires original Direction enum');const before=builder.countPoints();builder.addRRect(CK.RRectXY(values.slice(0,4),values[4],values[5]),direction===1);S.pathCells+=builder.countPoints()-before;if(overPathLimit())fail('Aggregate Skia Path point limit exceeded');return;}
    if(name==='addRoundRect'){
      const radii=vm.array(args[2]);if(radii.type!=='[F')vm.throwJava('Ljava/lang/ClassCastException;','Round rectangle radii require float[]');
      if(radii.elements.length<8)vm.throwJava('Ljava/lang/ArrayIndexOutOfBoundsException;','radii[] needs8values');
      const direction=vm.object(args[3]).fields.get('Landroid/graphics/Path$Direction;->nativeInt:I');if(direction!==0&&direction!==1)fail('Path requires original Direction enum');
      const before=builder.countPoints();builder.addRRect(new Float32Array([...rectF(args[1]),...finite(radii.elements.slice(0,8).map(number))]),direction===1);
      S.pathCells+=builder.countPoints()-before;if(overPathLimit())fail('Aggregate Skia Path point limit exceeded');return;
    }
    {
      const direction=ref=>{const index=vm.object(ref).fields.get(`${DIR}->nativeInt:I`);if(index!==0&&index!==1)fail('Path requires original Direction enum');return index===1;};
      const grow=before=>{S.pathCells+=Math.max(0,builder.countPoints()-before);if(overPathLimit())fail('Aggregate Skia Path point limit exceeded');};
      const before=builder.countPoints();
      if(name==='addRect'){const r=method.parameters[0]===RF?rectF(args[1]):finite(args.slice(1,5).map(number));builder.addRect(r,direction(args.at(-1)));grow(before);return;}
      if(name==='addOval'){const r=method.parameters[0]===RF?rectF(args[1]):finite(args.slice(1,5).map(number));builder.addOval(r,direction(args.at(-1)),1);grow(before);return;}
      if(name==='addCircle'){const[x,y,r]=finite(args.slice(1,4).map(number));if(r<0)return;builder.addCircle(x,y,r,direction(args[4]));grow(before);return;}
      if(name==='addArc'||name==='arcTo'){
        const rectArg=method.parameters[0]===RF,r=rectArg?rectF(args[1]):finite(args.slice(1,5).map(number)),angles=finite((rectArg?args.slice(2,4):args.slice(5,7)).map(number)),forceMoveTo=name==='addArc'?true:method.parameters.at(-1)==='Z'?!!args.at(-1):false;
        builder.arcToOval(r,angles[0],angles[1],forceMoveTo);grow(before);return;
      }
      if(name==='offset'||name==='transform'||(name==='addPath'&&method.parameters.length===2)){
        const m=name==='addPath'?null:name==='offset'?[1,0,number(args[1]),0,1,number(args[2]),0,0,1]:finite(Array.from(getMatrixValues(vm,args[1])));
        if(name==='addPath'){const source=path(args[1]).builder.snapshot();try{builder.addPath(source,getMatrixValues(vm,args[2]));}finally{source.delete();}grow(before);return;}
        const destination=name==='offset'?args[3]:args[2];
        if(destination){const source=builder.snapshot(),copy=new CK.PathBuilder(source);source.delete();copy.transform(m);const target=path(destination);target.builder.delete();target.builder=copy;}else builder.transform(m);
        return;
      }
      if(name==='addPath'&&method.parameters[1]==='F'){const source=path(args[1]).builder.snapshot();try{builder.addPath(source,[1,0,number(args[2]),0,1,number(args[3]),0,0,1]);}finally{source.delete();}grow(before);return;}
      if(name==='computeBounds'){const b=builder.getBounds(),target=vm.object(args[1]);['left','top','right','bottom'].forEach((field,i)=>vm.storeField(target.fields,`${RF}->${field}:F`,floatBitsOf(b[i])));return;}
      if(name==='incReserve')return;
      if(name==='toggleInverseFillType'||name==='isInverseFillType'){const shape=builder.snapshot(),index=shape.getFillType().value;shape.delete();if(name==='isInverseFillType')return index>=2?1:0;builder.setFillType([CK.FillType.InverseWinding,CK.FillType.InverseEvenOdd,CK.FillType.Winding,CK.FillType.EvenOdd][index]);return;}
    }
    if(builder.countPoints()>100000)fail('Skia Path point limit exceeded');if(name==='close'){builder.close();return;}
    const before=builder.countPoints(),values=finite(args.slice(1).map(number));if(typeof builder[name]!=='function')fail('Unsupported Path operation '+name);builder[name](...values);S.pathCells+=Math.max(0,builder.countPoints()-before);if(overPathLimit())fail('Aggregate Skia Path point limit exceeded');return;
   }
   const state=canvasState(receiver),values=args.slice(1).map((value,index)=>method.parameters[index]==='F'?number(value):value);
   if(name==='getClipBounds'&&method.parameters.length===0){   // Canvas.getClipBounds(): a new Rect filled by getClipBounds(Rect)
    const rect=vm.allocate('Landroid/graphics/Rect;');vm.dispatch({owner:'Landroid/graphics/Rect;',name:'<init>',parameters:[],result:'V',signature:'()V'},[rect],'direct');
    vm.dispatch({owner:CANVAS,name:'getClipBounds',parameters:['Landroid/graphics/Rect;'],result:'Z',signature:'(Landroid/graphics/Rect;)Z'},[receiver,rect],'virtual');return rect;
   }
   if(name==='getClipBounds'){
    if(args[1]===null||args[1]===0)vm.throwJava('Ljava/lang/NullPointerException;','Clip bounds Rect is null');const target=vm.object(args[1]);let bounds=[0,0,0,0],nonempty=false;
    if(state.width>0&&state.height>0){withScratch(state.width,state.height,c=>{applyClips(CK,c,state.clips);c.concat(matrix(state.matrix));const device=c.getDeviceClipBounds(),inverse=CK.Matrix.invert(c.getTotalMatrix());if(device[2]>device[0]&&device[3]>device[1]&&inverse){const points=CK.Matrix.mapPoints(inverse,[device[0],device[1],device[2],device[1],device[2],device[3],device[0],device[3]]);finite(points);bounds=[Math.min(points[0],points[2],points[4],points[6]),Math.min(points[1],points[3],points[5],points[7]),Math.max(points[0],points[2],points[4],points[6]),Math.max(points[1],points[3],points[5],points[7])].map(v=>Math.max(-2147483648,Math.min(2147483647,Math.floor(v+.5)))|0);nonempty=true;}});}
    ['left','top','right','bottom'].forEach((field,i)=>vm.storeField(target.fields,`Landroid/graphics/Rect;->${field}:I`,bounds[i]));return nonempty?1:0;
   }
   if(name==='quickReject'){   // Canvas.quickReject (SkCanvas::quickReject): true when the rectangle, or the path's bounds, lies outside the current clip under the current matrix. The EdgeType is ignored, as it is on Android
    let rect;
    if(method.parameters[0]==='F')rect=finite(values.slice(0,4));
    else{
     if(args[1]===null||args[1]===0)vm.throwJava('Ljava/lang/NullPointerException;',null);
     if(method.parameters[0]===PATH){const p=path(args[1]).builder.snapshot();try{if(p.isEmpty())return 1;if(p.getFillType().value>=2)return 0;rect=finite([...p.getBounds()]);}finally{p.delete();}}   // an empty path is rejected, an inverse fill never is
     else rect=rectF(args[1]);
    }
    const width=state.width??411,height=state.height??840;if(!(width>0&&height>0))return 1;
    return withScratch(width,height,c=>{applyClips(CK,c,state.clips);c.concat(matrix(state.matrix));return c.quickReject(CK.LTRBRect(rect[0],rect[1],rect[2],rect[3]))?1:0;});
   }
   if(name==='getDrawFilter')return state.drawFilter??null;
   if(name==='setDrawFilter'){   // Canvas.setDrawFilter: null clears it; a filter (PaintFlagsDrawFilter) would change the flags of every paint that draws afterwards, which the recording backend does not do
    if(args[1]!==null&&args[1]!==0)fail('Canvas.setDrawFilter with a DrawFilter requires a paint-flags filter in the Skia recording backend');
    state.drawFilter=null;return;
   }
   if(name==='concat'){
    const transform=getMatrixValues(vm,args[1]);
    // Skia composes; a result with a perspective row (a View rotated about its X or Y axis, a Camera matrix) keeps the row as the tail of the canvas matrix
    withScratch(1,1,canvas=>{canvas.concat(matrix(state.matrix));canvas.concat(transform);const result=canvas.getTotalMatrix(),next=finite([result[0],result[3],result[1],result[4],result[2],result[5]]);if(result[6]!==0||result[7]!==0||result[8]!==1)next.push(...finite([result[6],result[7],result[8]]));state.matrix=next;});getVectorGraphics(vm).pushCanvasMatrix(state);return;
   }
   if(name==='getSaveCount')return getVectorGraphics(vm).pullCanvasStack(state).stack.length+1;
   if(name==='getMatrix'){   // Canvas.getMatrix(Matrix): the current transform as a 3x3 (the canvas keeps [a,b,c,d,e,f]); getMatrix() is the deprecated allocating form
    const m=state.matrix,rows=matrix(m);
    const target=method.parameters.length?args[1]:(()=>{const ref=vm.allocate(MATRIX);vm.dispatch({owner:MATRIX,name:'<init>',parameters:[],result:'V',signature:'()V'},[ref],'direct');return ref;})();
    if(target===null||target===0)vm.throwJava('Ljava/lang/NullPointerException;','ctm is null');
    const array=vm.newArray('[F',9);vm.array(array).elements=rows.map(value=>{bits.setFloat32(0,value,true);return bits.getInt32(0,true);});
    vm.dispatch({owner:MATRIX,name:'setValues',parameters:['[F'],result:'V',signature:'([F)V'},[target,array],'virtual');return method.parameters.length?undefined:target;
   }
   if(name==='save'||name==='saveLayer'||name==='saveLayerAlpha'){
    getVectorGraphics(vm).pullCanvasStack(state);if(state.stack.length>=256)fail('Canvas save stack limit exceeded');const count=state.stack.length+1;
    let layerFlags=3;
    if(name!=='save'){
     // bounds: a RectF (null = unbounded) or four floats; then the Paint (saveLayer) or the 0..255 alpha (saveLayerAlpha); an optional trailing int is the deprecated save-flags word
     const byRect=method.parameters[0]===RF,bounds=byRect?(args[1]===null||args[1]===0?null:rectF(args[1])):finite(values.slice(0,4)),at=byRect?2:5;
     if(bounds)finite(bounds);
     let paint;
     if(name==='saveLayerAlpha'){const alpha=Math.max(0,Math.min(255,args[at]|0));paint={argb:(alpha<<24)>>>0|0x00ffffff,flags:1,style:0,strokeWidth:0,blendMode:3,alpha:alpha/255,isLayerAlpha:true};}
     else paint=args[at]?getSolidPaint(vm,args[at]):null;
     if(method.parameters.length>at+1&&method.parameters[at+1]==='I')layerFlags=args[at+1];
     record(receiver,{op:'layerBegin',paint,bounds});
    }
    const flags=name==='save'&&method.parameters.length?args[1]:layerFlags;
    state.stack.push({matrix:state.matrix.slice(),clips:(state.clips??[]).slice(),saveMatrix:!!(flags&1),saveClips:!!(flags&2),layer:name!=='save',nonFinite:!!state.nonFinite});getVectorGraphics(vm).syncCanvas(state);return count;
   }
   if(name==='restore'||name==='restoreToCount'){
    getVectorGraphics(vm).pullCanvasStack(state);const count=name==='restore'?state.stack.length:args[1];if(count<1||count>state.stack.length+1)vm.throwJava('Ljava/lang/IllegalStateException;','Underflow in restore');
    while(state.stack.length+1>count){const previous=state.stack.pop();if(previous.layer)record(receiver,{op:'layerEnd'});if(previous.saveMatrix!==false){state.matrix=previous.matrix??previous;state.nonFinite=!!previous.nonFinite;}if(previous.saveClips!==false)state.clips=previous.clips??[];}getVectorGraphics(vm).syncCanvas(state);return;
   }
   if(['clipRect','clipPath','clipOutRect','clipOutPath'].includes(name)){
    let operation=name.startsWith('clipOut')?0:1;const hasOp=method.parameters.at(-1)==='Landroid/graphics/Region$Op;';
    if(hasOp){if(!args.at(-1))vm.throwJava('Ljava/lang/NullPointerException;','Region.Op is null');operation=vm.object(args.at(-1)).fields.get('Landroid/graphics/Region$Op;->nativeInt:I');if(!Number.isInteger(operation)||operation<0||operation>5)fail('Clip operation requires the original Region.Op enum');if(operation>1){if((vm.canvasCompatibilityVersion??vm.targetSdkVersion??Number(vm.platform?.manifest?.usesSdk?.targetSdkVersion??1))>=28)vm.throwJava('Ljava/lang/IllegalArgumentException;','Invalid Region.Op - only INTERSECT and DIFFERENCE are allowed');fail('Legacy expanding Region.Op clip needs Skia path-operation clip state');}}
    let clip;if(name==='clipPath'||name==='clipOutPath')clip={...snapshot(args[1]),matrix:state.matrix.slice()};else{let rect;if(method.parameters[0]==='Landroid/graphics/Rect;'){const fields=vm.object(args[1]).fields;rect=['left','top','right','bottom'].map(n=>fields.get(`Landroid/graphics/Rect;->${n}:I`)??0);}else if(method.parameters[0]==='Landroid/graphics/RectF;')rect=rectF(args[1]);else rect=finite(hasOp?values.slice(0,-1):values);clip={rect,matrix:state.matrix.slice()};}clip.difference=operation===0;clip.antiAlias=false;
    const cells=clip.commands?.length??8;S.clipCells+=cells;if(S.clipCells>1000000){S.clipCells=liveClipCells()+cells;if(S.clipCells>1000000)fail('Aggregate Skia clip storage limit exceeded');}if((state.clips??=[]).length>=128)fail('Skia clip limit exceeded');state.clips.push(clip);getVectorGraphics(vm).pushCanvasClips(state);
    const width=state.width??411,height=state.height??840;if(!(width>0&&height>0))return 0;   // a canvas with no area (a RenderNode recorded at 0x0): every clip leaves it empty, as Canvas.clipRect answers false; Skia cannot even allocate the scratch surface
    return withScratch(width,height,canvas=>{applyClips(CK,canvas,state.clips);return canvas.quickReject(CK.LTRBRect(0,0,width,height))?0:1;});
   }
   if(name==='drawColor'&&method.parameters[0]==='J'){   // Canvas.drawColor(@ColorLong long): BlendMode.SRC_OVER with the color's sRGB 8-bit value (Color.toArgb(long)), as Paint.setColor(long) draws it
    const packed=BigInt.asIntN(64,BigInt(args[1])),argb=colorLongToArgb(packed);
    if(argb===null)fail(`Canvas.drawColor(long) with ColorSpace id ${Number(BigInt.asUintN(64,packed)&63n)} is not implemented (sRGB, linear sRGB and their extended variants are)`);
    record(receiver,{op:'color',color:argb});return;
   }
   if(name==='drawColor'){
    if(method.parameters.length===2){const mode=vm.object(args[2]).fields.get('Landroid/graphics/PorterDuff$Mode;->nativeInt:I');if(!Number.isInteger(mode)||mode<0||mode>28)fail('drawColor needs an original PorterDuff.Mode');record(receiver,{op:'color',color:args[1],blendMode:mode});return;}
    record(receiver,{op:'color',color:args[1]});return;
   }
   if(name==='drawDoubleRoundRect'){   // an outer rounded rectangle minus an inner one (SkCanvas::drawDRRect); radii are either one rx/ry pair or eight values per rectangle
    const paint=getSolidPaint(vm,args.at(-1)),shape=(rectRef,a,b)=>{const rect=rectF(rectRef);if(method.parameters[1]==='F')return [...rect,number(a),number(b)];const radii=vm.array(a);if(radii.elements.length<8)vm.throwJava('Ljava/lang/ArrayIndexOutOfBoundsException;','radii[] needs 8 values');return [...rect,...radii.elements.slice(0,8).map(number)];};
    const byPair=method.parameters[1]==='F',outer=byPair?shape(args[1],args[2],args[3]):shape(args[1],args[2]),inner=byPair?shape(args[4],args[5],args[6]):shape(args[3],args[4]);
    finite(outer);finite(inner);record(receiver,{op:'doubleRoundRect',outer,inner,pair:byPair,paint});return;
   }
   const paintFace=resolveTypeface(getPaintState(vm,args.at(-1)).typefaceRef),paint={...getSolidPaint(vm,args.at(-1)),...faceState(paintFace)};
   if(name==='drawPath'){if(path(args[1]).nonFinite)return;record(receiver,{op:'path',...snapshot(args[1]),paint});return;}
   if(name==='drawArc'){const rect=method.parameters[0]==='Landroid/graphics/RectF;'?rectF(args[1]):finite(values.slice(0,4)),angles=method.parameters[0]==='Landroid/graphics/RectF;'?[number(args[2]),number(args[3])]:values.slice(4,6),useCenter=!!args[method.parameters[0]==='Landroid/graphics/RectF;'?4:7];record(receiver,{op:'arc',args:finite([...rect,...angles]),useCenter,paint});return;}
   if(method.parameters[0]==='Landroid/graphics/RectF;'){
    const bounds=rectF(args[1]),op={drawRect:'rect',drawRoundRect:'roundRect',drawOval:'oval'}[name];if(!op)fail('Unsupported RectF drawing operation '+name);
    record(receiver,{op,args:name==='drawRoundRect'?[...bounds,...finite([number(args[2]),number(args[3])])]:bounds,paint});return;
   }
   if(name==='drawTextRun'){
    const value=args[1],array=method.parameters[0]==='[C',start=args[2],end=array?start+args[3]:args[3],cs=args[4],ce=array?cs+args[5]:args[5];if(value===null||value===0)vm.throwJava('Ljava/lang/NullPointerException;','text is null');
    const length=array?vm.array(value).elements.length:typeof value==='string'?value.length:vm.typeOf(value)==='Ljava/lang/String;'?vm.stringCharacters(value).length:vm.dispatch({owner:vm.typeOf(value),name:'length',parameters:[],result:'I',signature:'()I'},[value],'virtual');
    if(cs<0||start<cs||end<start||ce<end||ce>length)vm.throwJava('Ljava/lang/IndexOutOfBoundsException;','Text run range');if(ce-cs>65536)fail('Text shaping context exceeds65536UTF16units');
    if(!array&&typeof value!=='string'&&vm.isSubtype(vm.typeOf(value),'Landroid/text/GraphicsOperations;'))return vm.dispatch({owner:'Landroid/text/GraphicsOperations;',name:'drawTextRun',parameters:[CANVAS.replace('Canvas;','BaseCanvas;'),'I','I','I','I','F','F','Z','Landroid/graphics/Paint;'],result:'V',signature:'(Landroid/graphics/BaseCanvas;IIIIFFZLandroid/graphics/Paint;)V'},[value,receiver,start,end,cs,ce,args[6],args[7],args[8],args[9]],'virtual');
    let text;if(typeof value==='string')text=value.slice(cs,ce);else if(vm.typeOf(value)==='Ljava/lang/String;')text=vm.stringCharacters(value).slice(cs,ce);else{const chars=array?vm.array(value).elements.slice(cs,ce):(()=>{const ref=vm.newArray('[C',ce-cs);vm.dispatch({owner:'Landroid/text/TextUtils;',name:'getChars',parameters:['Ljava/lang/CharSequence;','I','I','[C','I'],result:'V',signature:'(Ljava/lang/CharSequence;II[CI)V'},[value,cs,ce,ref,0],'static');return vm.array(ref).elements;})();text='';for(let i=0;i<chars.length;i+=16384)text+=String.fromCharCode(...chars.slice(i,i+16384));}
    const face=resolveTypeface(paint.typefaceRef);record(receiver,{op:'paragraphRun',text,runStart:start-cs,runEnd:end-cs,args:finite([number(args[6]),number(args[7])]),isRtl:!!args[8],paint:{...paint,...faceState(face)}});return;
   }
   if(name==='drawText'&&method.parameters[0]==='[C'){   // drawText(char[] text, int index, int count, float x, float y, Paint)
    if(args[1]==null||args[1]===0)vm.throwJava('Ljava/lang/NullPointerException;',null);const chars=vm.array(args[1]).elements,index=args[2],count=args[3];
    if((index|count)<0||index+count>chars.length)vm.throwJava('Ljava/lang/IndexOutOfBoundsException;','Text range');
    if(count>65536)fail('Skia text run limit exceeded');record(receiver,{op:'text',text:String.fromCharCode(...chars.slice(index,index+count).map(v=>v&0xffff)),args:finite([number(args[4]),number(args[5])]),paint});return;
  }
  if(name==='drawText'){let text=args[1],x,y;if(method.parameters[0]==='Ljava/lang/CharSequence;'){if(text==null||text===0)vm.throwJava('Ljava/lang/NullPointerException;',null);if(typeof text!=='string')text=vm.stringCharacters(vm.dispatch({owner:'Ljava/lang/Object;',name:'toString',parameters:[],result:'Ljava/lang/String;',signature:'()Ljava/lang/String;'},[text],'virtual'));}if(typeof text!=='string')fail('Canvas.drawText requires a String');if(method.parameters.length===6){const from=args[2],to=args[3];if(from<0||to<from||to>text.length)vm.throwJava('Ljava/lang/IndexOutOfBoundsException;','Text range');text=text.slice(from,to);x=number(args[4]);y=number(args[5]);}else{x=number(args[2]);y=number(args[3]);}if(text.length>65536)fail('Skia text run limit exceeded');record(receiver,{op:'text',text,args:finite([x,y]),paint});return;}
   const op={drawCircle:'circle',drawOval:'oval',drawRoundRect:'roundRect',drawLine:'line',drawPoint:'point'}[name];if(!op)fail('Unsupported Skia Canvas operation '+name);record(receiver,{op,args:finite(values.slice(0,-1)),paint});
  },
  };
 return host;
}
