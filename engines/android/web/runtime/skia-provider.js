import {APKError} from './apk-runtime.js?v=c69b9d5d6e0e';
import {defineSkiaKind,describeSkia} from './snapshot-kinds.js?v=c69b9d5d6e0e';
import {PathApproxProvider} from './path-approx-provider.js?v=c69b9d5d6e0e';
import {createSkiaCanvasHost,rasterizeSkiaCanvas,measureSkiaText} from './skia-canvas-host.js?v=c69b9d5d6e0e';
import {prewarmSkiaParagraph} from './skia-paragraph.js?v=c69b9d5d6e0e';
import {createFontFallback} from './font-fallback.js?v=c69b9d5d6e0e';
import {SYSTEM_FONT_IMAGE,FONTS_XML} from './system-font-image-data.js?v=c69b9d5d6e0e';
import {createSystemFontStore,systemFontFile} from './system-fonts.js?v=c69b9d5d6e0e';
import {FontShelf,digestAhead} from './font-shelf.js?v=c69b9d5d6e0e';
import {loadMinikin} from './minikin-provider.js?v=c69b9d5d6e0e';
import {createMinikinText} from './minikin-text.js?v=c69b9d5d6e0e';
import {sharedAssetBytesIfLoaded} from './shared-asset-bytes.js?v=c69b9d5d6e0e';
import { loadLabCodecs, LAB_CODECS_VERSION } from './image-codecs.js?v=c69b9d5d6e0e';
// A Roboto face of the backend is named by its weight and slant (snapshot restore asks the backend for the same face again; src/snapshot-kinds.js).
defineSkiaKind('Roboto face',(runtime,{weight,italic})=>runtime.skia.selectTypeface(weight,italic));
const MAX_WASM=16*1024*1024,MAX_FONT=4*1024*1024,MAX_MODULE=1024*1024;
const hash=async bytes=>{
 if(bytes.byteOffset===0&&bytes.byteLength===bytes.buffer.byteLength){
  const pre=globalThis.__apkBootstrapDigests?.get(bytes.buffer);
  if(pre!==undefined){globalThis.__apkBootstrapDigests.delete(bytes.buffer);return pre;}
 }
 const d=new Uint8Array(await crypto.subtle.digest('SHA-256',bytes));let s='';for(let i=0;i<d.length;i++)s+=(d[i]<16?'0':'')+d[i].toString(16);return s;
};
async function read(fetchImpl,url,limit){
 if(new URL(url).protocol==='file:'&&typeof process==='object'&&process.versions?.node){const{readFile}=await import('node:fs/promises');const bytes=new Uint8Array(await readFile(url));if(bytes.length>limit)throw new APKError('Skia asset exceeds VM limit');return bytes;}
 if(typeof fetchImpl!=='function')throw new APKError('Skia assets require a fetch implementation');
 const response=await fetchImpl(url);if(!response.ok)throw new APKError(`Skia asset HTTP ${response.status}: ${url}`);if(Number(response.headers?.get('content-length'))>limit)throw new APKError('Skia asset exceeds VM limit');
 if(!response.body?.getReader){const bytes=new Uint8Array(await response.arrayBuffer());if(bytes.length>limit)throw new APKError('Skia asset exceeds VM limit');return bytes;}
 const reader=response.body.getReader(),chunks=[];let count=0;while(true){const{value,done}=await reader.read();if(done)break;count+=value.length;if(count>limit){await reader.cancel();throw new APKError('Skia asset exceeds VM limit');}chunks.push(value);}const result=new Uint8Array(count);let at=0;for(const b of chunks){result.set(b,at);at+=b.length;}return result;
}
/** Synchronous reader for lazily loaded fallback fonts: a Worker's synchronous XMLHttpRequest (Node injects fs in loadOnce). */
function browserSyncReader(url,limit){
 if(typeof XMLHttpRequest!=='function')throw new APKError('Android font fallback needs XMLHttpRequest (Worker) or Node fs to load fonts lazily');
 const request=new XMLHttpRequest();request.open('GET',String(url),false);
 let binary=false;try{request.responseType='arraybuffer';}catch{binary=true;}
 if(binary)request.overrideMimeType('text/plain; charset=x-user-defined');
 request.send(null);if(request.status!==200&&request.status!==0)throw new APKError(`Skia fallback font HTTP ${request.status}: ${url}`);
 let bytes;if(binary){const text=request.responseText;bytes=new Uint8Array(text.length);for(let i=0;i<text.length;i++)bytes[i]=text.charCodeAt(i)&255;}else bytes=new Uint8Array(request.response);
 if(bytes.length>limit)throw new APKError('Skia fallback font exceeds VM limit');return bytes;
}
/** Official, pinned Skia CPU backend. Initialization is async; every drawing call is synchronous. */
export class SkiaProvider{
 constructor({codecTimeoutMs=20000,codecReadBytes=null,fontReader=null,baseURL=new URL('../vendor/canvaskit/0.42.0/',import.meta.url),metadata=null,wasmBytes=null,fontBytes=null,moduleBytes=null,fetchImpl=globalThis.fetch,initialize=null,pathApproxProvider=null,inflatePool=null}={}){
  this.baseURL=baseURL;this.codecTimeoutMs=codecTimeoutMs;this.codecReadBytes=codecReadBytes;this.fontReader=fontReader;this.metadata=metadata;this.wasmBytes=wasmBytes;this.fontBytes=fontBytes;this.moduleBytes=moduleBytes;this.fetch=typeof fetchImpl==='function'?fetchImpl.bind(globalThis):null;this.initialize=initialize;this.pathApproxProvider=pathApproxProvider;this.inflatePool=inflatePool;this.pending=null;
 }
 load({onProgress=null}={}){return this.pending??=this.loadOnce(onProgress).catch(error=>{this.pending=null;throw error;});}
 // Asset bytes fetched ahead, while the Worker waits for an APK (src/apk-worker.js warmAssets): the image codec modules apk-loader prepares for most apps, and the font fallback
 // manifest (android-fonts) that the first text run Roboto cannot cover reads with a synchronous XMLHttpRequest inside the launch. Nothing is checked or parsed here: the reads
 // that take these bytes apply the limits and integrity checks they always did, and a prefetch that failed (or exceeds the reader's limit) is read again by that reader.
 prefetch(){
  if(this.prefetched||typeof this.fetch!=='function'||this.codecReadBytes||this.fontReader)return this.prefetched??null;
  const node=typeof globalThis.process==='object'&&!!globalThis.process.versions?.node;if(node)return null;
  this.prefetched={bytes:new Map(),sync:new Map()};
  const codecs=this.codecBaseURL();
  for(const[name,limit]of[['provenance.json',1<<20],['lab-codecs.mjs',1<<20],['lab-codecs.wasm',16<<20]]){const url=new URL(name,codecs);const job=read(this.fetch,url,limit);job.catch(()=>{});this.prefetched.bytes.set(url.href,job);}
  const manifest=new URL('manifest.json',this.fallbackBaseURL());
  const manifestJob=read(this.fetch,manifest,2*1024*1024).then(bytes=>{this.prefetched.sync.set(manifest.href,bytes);},()=>{});
  // the text layout module (src/minikin-provider.js), which the launch of nearly every app reads with synchronous requests
  const minikin=new URL('../../minikin/android-13.0.0_r1/',this.baseURL);
  const minikinJobs=['provenance.json','minikin.wasm','icudt70l-minikin.dat'].map(name=>{const url=new URL(name,minikin);return read(this.fetch,url,8*1024*1024).then(async bytes=>{const compiled=name==='minikin.wasm'&&typeof WebAssembly?.compile==='function'?WebAssembly.compile(bytes).catch(()=>null):null;await digestAhead(bytes);if(compiled){const module=await compiled;if(module)this.minikinCompiled={bytes,module};}this.prefetched.sync.set(url.href,bytes);},()=>{});});
  // the fonts earlier visits used (src/font-shelf.js), and the variable Roboto behind sans-serif-medium and the other system families, which the first Material screen asks for inside a tap
  this.shelf??=new FontShelf();
  const roboto=new URL('system/Roboto-Regular.ttf',this.fallbackBaseURL());
  const robotoJob=this.shelf.load(this.prefetched.sync,this.fallbackBaseURL()).then(async()=>{
   if(this.prefetched.sync.has(roboto.href)||this.shelf.kept.has(roboto.href))return;
   const bytes=await read((url,options)=>this.fetch(url,{...options,priority:'low'}),roboto,16*1024*1024);await digestAhead(bytes);if(!this.prefetched.sync.has(roboto.href))this.prefetched.sync.set(roboto.href,bytes);
  }).catch(()=>{});
  this.prefetched.textReady=Promise.allSettled([manifestJob,...minikinJobs,robotoJob]);
  return this.prefetched;
 }
 /** The files of /system/fonts (src/system-font-image.js) fetched ahead, for an app whose native code opens them all at start: its reads are synchronous and inside the launch. A file that failed is read again by its reader. */
 async prefetchSystemFonts(){
  if(typeof this.fetch!=='function'||this.fontReader||(typeof globalThis.process==='object'&&!!globalThis.process.versions?.node))return;
  const sync=(this.prefetched??={bytes:new Map(),sync:new Map()}).sync,paths=new Set([FONTS_XML.path,...SYSTEM_FONT_IMAGE.map(([,path])=>path)]);
  if(this.systemFontsFetched)return;this.systemFontsFetched=true;
  await Promise.allSettled([...paths].map(async path=>{const url=new URL(path,this.fallbackBaseURL()),bytes=await read(this.fetch,url,16*1024*1024);await digestAhead(bytes);sync.set(url.href,bytes);}));
 }
 codecBaseURL(){return new URL('../../lab-codecs/'+LAB_CODECS_VERSION+'/',this.baseURL);}
 fallbackBaseURL(){return new URL('../../android-fonts/android-13.0.0_r1/',this.baseURL);}
 /** The prefetched bytes of `url` (taken once), else a read. */
 readCodecBytes(url,limit){const job=this.prefetched?.bytes.get(String(url));if(job){this.prefetched.bytes.delete(String(url));return job.then(bytes=>bytes.length>limit?read(this.fetch,url,limit):bytes,()=>read(this.fetch,url,limit));}return read(this.fetch,url,limit);}
 /** Drops unused prefetched asset buffers after APK loading or launch completes. */
 clearCodecPrefetch(){this.prefetched?.bytes?.clear();}
 clearPrefetch(){this.prefetched?.bytes?.clear();this.prefetched?.sync?.clear();this.minikinCompiled=null;}
 async loadOnce(onProgress){
  await onProgress?.({phase:'skia',completed:0,total:3,message:'Loading official Skia CPU WebAssembly'});
  const pathApproxLoading=(this.pathApproxProvider??new PathApproxProvider({fetchImpl:this.fetch})).load();pathApproxLoading.catch(()=>{});
  // Start downloading the known core Skia files in parallel with provenance.json so large Wasm bytes begin transferring on the very first round trip; every byte is still verified against provenance.json below.
  const eagerWasm=!this.wasmBytes&&typeof this.fetch==='function'?read(this.fetch,new URL('canvaskit.wasm',this.baseURL),MAX_WASM):null;
  const eagerModule=!this.moduleBytes&&typeof this.fetch==='function'?read(this.fetch,new URL('canvaskit.mjs',this.baseURL),MAX_MODULE):null;
  const eagerRegular=!this.fontBytes&&typeof this.fetch==='function'?read(this.fetch,new URL('Roboto-Regular.ttf',this.baseURL),MAX_FONT):null;
  const eagerFonts=!this.metadata&&typeof this.fetch==='function'?Object.fromEntries(['Roboto-Bold.ttf','Roboto-Italic.ttf','Roboto-BoldItalic.ttf','Roboto-Medium.ttf'].map(name=>{const p=read(this.fetch,new URL(name,this.baseURL),MAX_FONT);p.catch(()=>{});return [name,p];})):{};
  eagerWasm?.catch(()=>{});eagerModule?.catch(()=>{});eagerRegular?.catch(()=>{});
  const metadata=this.metadata??JSON.parse(new TextDecoder().decode(await read(this.fetch,new URL('provenance.json',this.baseURL),1024*1024)));
  if(metadata.package!=='canvaskit-wasm'||metadata.version!=='0.42.0')throw new APKError('Unexpected pinned Skia package metadata');
  if(!globalThis.crypto?.subtle)throw new APKError('Pinned Skia asset integrity requires Web Crypto');
  const fonts=metadata.fonts??[{file:'Roboto-Regular.ttf',family:'Roboto',style:0,weight:400,italic:false}];if(fonts.length>12||fonts.some(f=>!/^Roboto-[A-Za-z]+\.ttf$/.test(f.file)))throw new APKError('Invalid pinned font manifest');
  const assets={};let totalFontBytes=0;
  // every file at once (one round trip for all of them instead of one each), each checked against its pinned size and SHA-256 before anything uses it
  const eagerByName={'canvaskit.wasm':eagerWasm,'canvaskit.mjs':eagerModule,'Roboto-Regular.ttf':eagerRegular,...eagerFonts};
  const verifyFile=async(name,injected,limit)=>{
   const bytes=injected?new Uint8Array(injected):eagerByName[name]?await eagerByName[name]:await read(this.fetch,new URL(name,this.baseURL),limit);
   if(bytes.length>limit||bytes.length!==metadata.files[name]?.bytes||await hash(bytes)!==metadata.files[name]?.sha256)throw new APKError(`Pinned Skia asset integrity mismatch: ${name}`);
   return bytes;
  };
  // Verify core Wasm + JS loader + fonts in parallel, but start importing & compiling CanvasKit as soon as wasm+mjs are verified (don't wait for the 5 font files).
  const wasmReady=verifyFile('canvaskit.wasm',this.wasmBytes,MAX_WASM);
  const modReady=verifyFile('canvaskit.mjs',this.moduleBytes,MAX_MODULE);
  const fontTasks=fonts.map(f=>verifyFile(f.file,f.file==='Roboto-Regular.ttf'?this.fontBytes:null,MAX_FONT));
  const fontsReady=Promise.all(fontTasks);
  fontsReady.catch(()=>{});
  const [wasmBytesVerified,modBytesVerified]=await Promise.all([wasmReady,modReady]);
  assets['canvaskit.wasm']=wasmBytesVerified; assets['canvaskit.mjs']=modBytesVerified;
  await onProgress?.({phase:'skia',completed:1,total:3,message:'Initializing Skia CPU rasterizer'});
  const node=typeof globalThis.process==='object'&&!!globalThis.process.versions?.node;
  let init=this.initialize;
  if(!init){
   if(!node&&typeof URL.createObjectURL==='function'&&assets['canvaskit.mjs']){
    const modURL=URL.createObjectURL(new Blob([assets['canvaskit.mjs'],`\n//# sourceURL=${new URL('canvaskit.mjs',this.baseURL).href}\n`],{type:'text/javascript'}));
    try{init=(await import(modURL)).default;}finally{URL.revokeObjectURL(modURL);}
   }else{
    init=(await import(new URL('canvaskit.mjs',this.baseURL).href)).default;
   }
  }
  // CanvasKit0.42 deliberately accepts locateFile, not wasmBinary/instantiateWasm.
  // Browser Workers execute the verified bytes via a Blob URL rather than fetching
  // a location inferred from apk-worker.js. Node's official loader uses fs paths.
  let wasmURL,revoke=false;
  if(node){const {fileURLToPath}=await import('node:url');wasmURL=fileURLToPath(new URL('canvaskit.wasm',this.baseURL));}
  else{wasmURL=URL.createObjectURL(new Blob([assets['canvaskit.wasm']],{type:'application/wasm'}));revoke=true;}
  let CK;
  try{[CK]=await Promise.all([init({locateFile:name=>name==='canvaskit.wasm'?wasmURL:new URL(name,this.baseURL).href}),fontsReady.then(list=>{fonts.forEach((f,i)=>{assets[f.file]=list[i];totalFontBytes+=list[i].length;if(totalFontBytes>16*1024*1024)throw new APKError('Pinned font data exceeds16MiB');});})]);}
  finally{if(revoke)URL.revokeObjectURL(wasmURL);}
  const typeface=CK.Typeface.MakeFreeTypeFaceFromData(assets['Roboto-Regular.ttf']);if(!typeface)throw new APKError('Original Roboto font could not be decoded by Skia');
  const fontManager=CK.FontMgr.FromData(...fonts.map(f=>assets[f.file]));if(!fontManager)throw new APKError('Skia FontMgr could not parse pinned fonts');
  const selectedFaces=new Map([['400:false',describeSkia(typeface,'Roboto face',{weight:400,italic:false})]]);
  // Requested weights are resolved by the original Skia FontMgr against the
  // installed, verified faces. This preserves native nearest-style matching;
  // it does not invent a new font file or synthesize a 600-weight outline.
  const selectTypeface=(weight=400,italic=false)=>{if(!Number.isInteger(weight)||weight<0||weight>1000)throw new APKError('Roboto font weight must be0..1000',{kind:'font-unavailable'});const key=weight+':'+italic;if(!selectedFaces.has(key)){const face=fontManager.matchFamilyStyle('Roboto',{weight,width:5,slant:italic?1:0});if(!face)throw new APKError('Skia FontMgr did not find an installed Roboto face');selectedFaces.set(key,describeSkia(face,'Roboto face',{weight,italic}));}return selectedFaces.get(key);};
  let readSync=this.fontReader??browserSyncReader;
  if(!this.fontReader&&node){const fs=await import('node:fs'),{fileURLToPath}=await import('node:url');readSync=(url,limit)=>{const bytes=new Uint8Array(fs.readFileSync(fileURLToPath(url)));if(bytes.length>limit)throw new APKError('Skia fallback font exceeds VM limit');return bytes;};}
  if(!this.fontReader&&!node){
   const direct=readSync,ahead=new Set();   // ahead: the URLs whose last bytes came from memory (a prefetch, or the browser's storage) and not from the server
   readSync=(url,limit)=>{const key=String(url),hit=this.prefetched?.sync.get(key);ahead.delete(key);if(hit){this.prefetched.sync.delete(key);if(hit.length<=limit){ahead.add(key);return hit;}}return direct(url,limit);};
   readSync.refused=url=>{const key=String(url);if(!ahead.delete(key))return false;this.shelf?.drop(key);return true;};
   readSync.verified=(url,bytes,keep)=>{ahead.delete(String(url));if(keep)this.shelf?.keep(url,bytes);};
  }   // a prefetched manifest instead of a synchronous request
  const fallback=createFontFallback({CK,baseURL:this.fallbackBaseURL(),readSync,robotoFiles:fonts.map(f=>({file:f.file,bytes:assets[f.file]})),selectTypeface});
  const fontBoxes=new WeakMap();   // Skia typeface -> the font's head bounding box, for the faces whose metrics CanvasKit gives without bounds (variable fonts)
  const systemFonts=createSystemFontStore({CK,fallback,fontBoxes});   // the named families of Android's fonts.xml; a font file is read when a family is first asked for
  const pathApprox=await pathApproxLoading;
  const result={pathApprox,codecs:null,codecsError:null,prepareCodecs:null,CanvasKit:CK,typeface,fontManager,selectTypeface,fallback,systemFonts,fontBoxes,metadata:{...metadata,enabled:true,backend:'official-Skia-Wasm/CPU-MakeSurface',integrity:'verified-SHA-256',wasmTransport:node?'verified-local-file':'verified-Blob-URL',heapBytes:CK.HEAPU8.buffer.byteLength,font:'Roboto Regular',fontMatching:'original-Skia-FontMgr/nearest-installed-style',domRequired:false,webGLRequired:false,pathApproximation:pathApprox.metadata,textShaping:'Roboto simple glyph runs; other text is itemized through the Android 13 fallback chain (vendor/android-fonts) and shaped by SkParagraph/HarfBuzz; code points no chain font has fail explicitly'},createHost:runtime=>createSkiaCanvasHost(runtime,result),measureText:(text,state={})=>measureSkiaText(result,text,state),rasterizeCanvas:(runtime,graphics,receiver,width,height,options)=>rasterizeSkiaCanvas(runtime,result,graphics,receiver,width,height,options)};
  // AOSP Minikin (src/minikin-provider.js, src/minikin-text.js): read and instantiated synchronously the first time a text native asks for it, over the same font files
  // the backend draws with; one module and one set of font copies per policy for the life of the backend.
  const backendFaces=fonts.map(f=>({weight:f.weight,italic:!!f.italic,bytes:assets[f.file]})),minikinTexts=new Map();let minikinModule=null;
  result.minikinText=(policy='drawing')=>{
   if(!minikinTexts.has(policy)){
    const icuBaseURL=new URL('../../icu/70.1/',this.baseURL);
    minikinModule??=loadMinikin({readSync,baseURL:new URL('../../minikin/android-13.0.0_r1/',this.baseURL),icuBaseURL,sharedIcuData:sharedAssetBytesIfLoaded(new URL('icudt70l.dat',icuBaseURL)),compiledModule:this.minikinCompiled});this.minikinCompiled=null;
    minikinTexts.set(policy,createMinikinText(minikinModule,{backendFaces,systemBytes:file=>fallback.readSystemFont(file,systemFontFile(file)),manifest:()=>fallback.manifest(),fallbackBytes:stem=>fallback.readFallbackFont(stem)},{policy}));
   }
   return minikinTexts.get(policy);
  };
  /** Pre-warms SkParagraph shaper, Minikin + default Roboto faces, and variable Roboto when their prefetched bytes are already in memory (never triggers sync network XHR). */
  result.prewarmText=()=>{
   const sync=this.prefetched?.sync;
   if(!sync)return;
   const manifestHref=new URL('manifest.json',this.fallbackBaseURL()).href;
   if(sync.has(manifestHref))prewarmSkiaParagraph(result);
   const minikinBase=new URL('../../minikin/android-13.0.0_r1/',this.baseURL),icuBase=new URL('../../icu/70.1/',this.baseURL);
   const hasIcu=!!sharedAssetBytesIfLoaded(new URL('icudt70l.dat',icuBase));
   if(!minikinTexts.has('drawing')&&hasIcu&&sync.has(new URL('provenance.json',minikinBase).href)&&sync.has(new URL('minikin.wasm',minikinBase).href)&&sync.has(new URL('icudt70l-minikin.dat',minikinBase).href)){
    try{result.minikinText('drawing').warmDefault?.();}catch{/* left to first use */}
   }
   const robotoHref=new URL('system/Roboto-Regular.ttf',this.fallbackBaseURL()).href;
   if(sync.has(robotoHref)){
    try{systemFonts.fileFace('Roboto-Regular.ttf');}catch{/* left to first use */}
   }
  };
  // JPEG/WebP/AVIF codecs (vendor/lab-codecs) are not part of Skia's own load: apk-loader prepares them when the APK can decode or encode images. The load is bounded; a failure is recorded in codecsError
  // (the hosts that need a codec then fail with that message) instead of blocking the run.
  result.prepareSystemFonts=()=>this.prefetchSystemFonts();
  result.clearCodecPrefetch=()=>this.clearCodecPrefetch();
  result.clearPrefetch=()=>this.clearPrefetch();
  result.prepareCodecs=({avif=true}={})=>{
   const p=this.codecsPending??=loadLabCodecs({baseURL:this.codecBaseURL(),readBytes:this.codecReadBytes??((url,limit)=>this.readCodecBytes(url,limit)),timeoutMs:this.codecTimeoutMs,includeAvif:avif}).then(codecs=>{result.codecs=codecs;return codecs;},error=>{result.codecsError=error;return null;});
   return avif?p.then(async codecs=>{if(codecs&&!codecs.hasAvif&&codecs.loadAvif)await codecs.loadAvif();return codecs;}):p;
  };
  await onProgress?.({phase:'skia',completed:3,total:3,message:'Skia CPU rasterizer ready'});return result;
 }
}
