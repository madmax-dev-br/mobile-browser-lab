import { runtimeStateMap } from './runtime-state.js?v=c69b9d5d6e0e';
import {APKError} from './apk-error.js?v=c69b9d5d6e0e';
import {MAX_REGEX_HANDLES} from './icu-break-provider.js?v=c69b9d5d6e0e';

const PATTERN='Lcom/android/icu/util/regex/PatternNative;',MATCHER='Lcom/android/icu/util/regex/MatcherNative;',REGISTRY='Llibcore/util/NativeAllocationRegistry;';
const FINALIZERS=new Map([[0x5245475001n,'pattern'],[0x5245474d01n,'matcher']]);
export const REGEX_CLEANER='Lapkweb/bridge/RegexCleaner;';
const states=runtimeStateMap('src/regex-native.js regex sessions');
const fail=(message,kind='regex-native-boundary')=>{throw new APKError(message,{kind,backend:'original-ICU4C70.1/Wasm'});};
const stateFor=r=>{
 let state=states.get(r);if(state)return state;
 if(!r.icuBreakBackend?.createRegexSession)fail('Java regex requires the verified original ICU Wasm backend');
 state={session:r.icuBreakBackend.createRegexSession(),handles:new Map()};states.set(r,state);r.icuRegexMetadata=r.icuBreakBackend.metadata;return state;
};
const checked=(r,handle,kind)=>{
 const state=stateFor(r),record=state.handles.get(handle);
 if(!record||kind&&record!==kind)fail('Invalid, released or mismatched ICU regex token');
 return {state,token:Number(handle)};
};
const remember=(r,token,kind)=>{const state=stateFor(r),handle=BigInt(token);state.handles.set(handle,kind);return handle;};
// Patterns and Matchers that became garbage keep their ICU objects until a collection frees their holders (NativeAllocationRegistry, below). A loop that makes a Matcher per item
// (one per ZIP entry, per line) inside a single event can run past the session's handle limit before the heap itself asks for a collection: as ART's registry paces collections by
// native allocations, the many live handles ask for one (both engines), and at the limit a collection runs right away before the new handle is refused.
const REGEX_PACE=1024;
const room=r=>{const state=stateFor(r);if(state.handles.size>=MAX_REGEX_HANDLES-2)r.collectForNativeHandles?.('java.util.regex Pattern/Matcher');};
const close=(r,handle)=>{const {state,token}=checked(r,handle);state.session.close(token);state.handles.delete(handle);};
function syntaxError(r,error,pattern){
 const owner='Ljava/util/regex/PatternSyntaxException;',reference=r.allocate(owner),description=error.icuErrorName||error.message;
 r.dispatch({owner,name:'<init>',parameters:['Ljava/lang/String;','Ljava/lang/String;','I'],result:'V',signature:'(Ljava/lang/String;Ljava/lang/String;I)V'},[reference,description,pattern,Number.isInteger(error.offset)?error.offset:-1],'direct');
 r.throwJavaReference(reference,`${description}: ${pattern}`,{kind:'regex-syntax',icuStatus:error.code});
}
function boundary(r,operation,{pattern}={}){
 try{return operation();}catch(error){
  if(error.name==='ICURegexLimitError'||['U_REGEX_TIME_OUT','U_REGEX_STACK_OVERFLOW'].includes(error.icuErrorName))fail(error.message,'regex-execution-limit');
  if(error.name==='ICURegexError'){
   if(pattern!==undefined)syntaxError(r,error,pattern);
   r.throwJava('Ljava/lang/IllegalArgumentException;',error.message);
  }
  throw error;
 }
}
export function createRegexNativeBindings(){
 const bindings=new Map(),add=(owner,signature,callback)=>bindings.set(owner+'->'+signature,callback);
 add(PATTERN,'getNativeFinalizer()J',()=>0x5245475001n);add(MATCHER,'getNativeFinalizer()J',()=>0x5245474d01n);
 add(PATTERN,'compileImpl(Ljava/lang/String;I)J',(r,[text,flags])=>{
  const pattern=r.stringCharacters(text);room(r);return boundary(r,()=>remember(r,stateFor(r).session.compile(pattern,flags),'pattern'),{pattern});
 });
 add(PATTERN,'openMatcherImpl(J)J',(r,[handle])=>{room(r);const {state,token}=checked(r,handle,'pattern');return boundary(r,()=>remember(r,state.session.openMatcher(token),'matcher'));});
 add(PATTERN,'getMatchedGroupIndexImpl(JLjava/lang/String;)I',(r,[handle,name])=>{const {state,token}=checked(r,handle,'pattern');return boundary(r,()=>state.session.matchedGroupIndex(token,r.stringCharacters(name)));});
 add(MATCHER,'setInputImpl(JLjava/lang/String;II)V',(r,[handle,text,start,end])=>{const {state,token}=checked(r,handle,'matcher');return boundary(r,()=>state.session.setInput(token,r.stringCharacters(text),start,end));});
 const matching=(r,handle,output,operation,start)=>{
  const {state,token}=checked(r,handle,'matcher'),array=r.array(output);
  if(array.type!=='[I'||array.elements.length!==(state.session.groupCount(token)+1)*2)fail('Regex native output requires an exactly sized original Matcher offset array');
  const result=boundary(r,()=>state.session[operation](token,...(start===undefined?[]:[start])));
  if(result.matched){if(!Array.isArray(result.offsets)||result.offsets.length!==array.elements.length||result.offsets.some(value=>!Number.isInteger(value)||value< -1||value>65536))fail('Invalid ICU UTF-16 group offsets');array.elements.splice(0,array.elements.length,...result.offsets);}
  return result.matched?1:0;
 };
 add(MATCHER,'findImpl(JI[I)Z',(r,[handle,start,output])=>matching(r,handle,output,'find',start));
 for(const operation of ['findNext','matches','lookingAt'])add(MATCHER,`${operation}Impl(J[I)Z`,(r,[handle,output])=>matching(r,handle,output,operation));
 add(MATCHER,'groupCountImpl(J)I',(r,[handle])=>{const {state,token}=checked(r,handle,'matcher');return boundary(r,()=>state.session.groupCount(token));});
 for(const operation of ['hitEnd','requireEnd'])add(MATCHER,`${operation}Impl(J)Z`,(r,[handle])=>{const {state,token}=checked(r,handle,'matcher');return boundary(r,()=>state.session[operation](token)?1:0);});
 for(const operation of ['useAnchoringBounds','useTransparentBounds'])add(MATCHER,`${operation}Impl(JZ)V`,(r,[handle,value])=>{const {state,token}=checked(r,handle,'matcher');return boundary(r,()=>state.session[operation](token,!!value));});
 return bindings;
}
export function regexRegistryBridge(r,method,args){
 if(method.owner===REGISTRY&&method.name==='createMalloced'&&method.signature===`(Ljava/lang/ClassLoader;J)${REGISTRY}`&&FINALIZERS.has(args[1])){
  const reference=r.makeObject(REGISTRY);r.object(reference).regexFinalizer=FINALIZERS.get(args[1]);return{value:reference};
 }
 if(method.owner===REGISTRY&&method.name==='registerNativeAllocation'&&method.signature==='(Ljava/lang/Object;J)Ljava/lang/Runnable;'){
  const kind=r.object(args[0]).regexFinalizer;if(!kind)return null;
  const referent=r.object(args[1]),handle=args[2];checked(r,handle,kind);const reference=r.makeObject(REGEX_CLEANER);r.object(reference).regexCleanup=handle;
  // ART runs the NativeAllocationRegistry cleaner when the referent (the Pattern/Matcher native holder) becomes unreachable; this VM has no finalizers, so the collector calls this when it frees the referent.
  referent.onFree=()=>{const state=states.get(r);if(state?.handles.has(handle)){try{close(r,handle);}catch{/* already released */}}};
  {const state=stateFor(r);state.registered=(state.registered??0)+1;if(state.handles.size>=128&&(r.engine!=='wasm'||state.registered-(state.requestedAt??0)>=REGEX_PACE)){state.requestedAt=state.registered;r.requestNativeCollection?.('regex');}}   // many live native regex objects: ask for a collection at the next safepoint (the JavaScript VM's gcPressure, the core's requested collection) instead of waiting for heap pressure
  return{value:reference};
 }
 if(method.name==='run'&&method.signature==='()V'&&args[0]&&r.object(args[0]).type===REGEX_CLEANER){
  const cleaner=r.object(args[0]);if(cleaner.regexCleanup){if(states.get(r)?.handles.has(cleaner.regexCleanup))close(r,cleaner.regexCleanup);cleaner.regexCleanup=0n;}return{value:undefined};
 }
 return null;
}
/** Live native regex handles (patterns + matchers) of this runtime. */
export const regexHandleCount=r=>states.get(r)?.handles.size??0;
export function disposeRegex(r){const state=states.get(r);if(state){state.session.dispose();state.handles.clear();states.delete(r);}}
