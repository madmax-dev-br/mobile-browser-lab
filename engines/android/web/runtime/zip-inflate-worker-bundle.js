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
"runtime/zip-inflate-worker.js": [(__e, __r, __m) => {

const { crc32, inflateEntryWithCrc, inflateEntryGzipVerified, warmCrc32, contentSum } = __r("runtime/zip-entry.js");
let loadImageModule=null;
let busyWork=false;
setTimeout(async()=>{for(let round=0;round<3&&!busyWork;round++){warmCrc32();if(!busyWork)await new Promise(resolve=>setTimeout(resolve,150));}},400);
function precomputeDexIndex(bytes){
const len=bytes.length;
if(len<112||len>64*1024*1024)return null;
if(bytes[0]!==0x64||bytes[1]!==0x65||bytes[2]!==0x78||bytes[3]!==0x0a||bytes[4]!==0x30||bytes[5]<0x33||bytes[5]>0x34||bytes[7]!==0)return null;
const view=new DataView(bytes.buffer,bytes.byteOffset,len);
if(view.getUint32(32,true)!==len||view.getUint32(36,true)!==112||view.getUint32(40,true)!==0x12345678)return null;
const sn=view.getUint32(56,true),so=view.getUint32(60,true);
const tn=view.getUint32(64,true),to=view.getUint32(68,true);
const cn=view.getUint32(96,true),co=view.getUint32(100,true);
if(so+sn*4>len||to+tn*4>len||co+cn*32>len)return null;
let previous=-1;
for(let i=0,p=to;i<tn;i++,p+=4){
const idx=view.getUint32(p,true);
if(idx>=sn||idx<=previous)return null;
previous=idx;
}
const classDefByType=new Int32Array(tn).fill(-1);
const classHashes=new Int32Array(cn);
const aligned=((bytes.byteOffset|co|to|so)&3)===0;
const u32=aligned?new Uint32Array(bytes.buffer,bytes.byteOffset,len>>>2):null;
const coW=co>>>2,toW=to>>>2,soW=so>>>2;
for(let ci=0;ci<cn;ci++){
const ti=u32!==null?u32[coW+ci*8]:view.getUint32(co+ci*32,true);
if(ti>=tn||classDefByType[ti]!==-1)return null;
classDefByType[ti]=ci;
const si=u32!==null?u32[toW+ti]:view.getUint32(to+ti*4,true);
let p=u32!==null?u32[soW+si]:view.getUint32(so+si*4,true);
if(p>=len)return null;
while(p<len&&bytes[p++]>=0x80){}
let h=0x811c9dc5|0,ch;
while(p<len&&(ch=bytes[p++])!==0)h=Math.imul(h^ch,0x01000193);
classHashes[ci]=h;
}
return{classDefByType,classHashes};
}
self.onmessage=async({data})=>{
busyWork=true;
const{id,compressed,name,size,crc,limit}=data??{};
if(data?.op==='gunzip'){
try{
const compressedBytes=new Uint8Array(data.bytes),max=data.limit??(64*1024*1024);
const compressedShaPromise=data.compressedDigest?crypto.subtle.digest('SHA-256',compressedBytes).then(buf=>[...new Uint8Array(buf)].map(b=>b.toString(16).padStart(2,'0')).join('')):null;
const reader=new ReadableStream({start(c){c.enqueue(compressedBytes);c.close();}}).pipeThrough(new DecompressionStream('gzip')).getReader();
const chunks=[];let total=0;
while(true){
const{value,done}=await reader.read();if(done)break;
total+=value.byteLength;
if(total>max){await reader.cancel();throw new Error(`${data.label??'gzip'} exceeds limit`);}
chunks.push(value);
}
const out=new Uint8Array(total);let at=0;
for(const chunk of chunks){out.set(chunk,at);at+=chunk.byteLength;}
const sha256=data.digest?[...new Uint8Array(await crypto.subtle.digest('SHA-256',out))].map(b=>b.toString(16).padStart(2,'0')).join(''):null;
const compressedSha256=compressedShaPromise?await compressedShaPromise:null;
self.postMessage({id,bytes:out,sha256,compressedSha256},[out.buffer]);
}catch(error){self.postMessage({id,error:String(error?.message??error)});}
return;
}
if(data?.op==='sha256'){
try{const digest=await crypto.subtle.digest(data.algorithm??'SHA-256',data.bytes);self.postMessage({id,digest},[digest]);}
catch(error){self.postMessage({id,error:String(error?.message??error)});}
return;
}
if(data?.op==='crc32'){
try{self.postMessage({id,crc:crc32(data.bytes)});}
catch(error){self.postMessage({id,error:String(error?.message??error)});}
return;
}
if(data?.op==='image-file'){
try{const{readImageFileHere}=loadImageModule??=await import('./load-image.js?v=c69b9d5d6e0e');const at=performance.now(),bytes=await readImageFileHere(data),sum=contentSum(bytes);self.postMessage({id,bytes,sum,ms:performance.now()-at},[bytes.buffer]);}
catch(error){self.postMessage({id,error:`${error?.name??'Error'}: ${String(error?.message??error)}`});}
return;
}
try{
const{bytes,crc:outCrc}=crc!==undefined
?await inflateEntryGzipVerified(new Uint8Array(compressed),{name,size,crc,limit})
:await inflateEntryWithCrc(new Uint8Array(compressed),{name,size,limit});
const dexPre=typeof name==='string'&&name.endsWith('.dex')?precomputeDexIndex(bytes):null;
if(dexPre)self.postMessage({id,bytes,crc:outCrc,dexPre},[bytes.buffer,dexPre.classDefByType.buffer,dexPre.classHashes.buffer]);
else self.postMessage({id,bytes,crc:outCrc},[bytes.buffer]);
}catch(error){self.postMessage({id,error:String(error?.message??error)});}
};

}, new URL("./zip-inflate-worker.js?v=c69b9d5d6e0e", __base).href],
"runtime/inflate.js": [(__e, __r, __m) => {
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

}, new URL("./inflate.js?v=c69b9d5d6e0e", __base).href],
"runtime/zip-entry.js": [(__e, __r, __m) => {
__def(__e, { crc32: () => crc32, crc32Combine: () => crc32Combine, warmCrc32: () => warmCrc32, ContentSum: () => ContentSum, contentSum: () => contentSum, inflateEntryGzipVerified: () => inflateEntryGzipVerified, inflateEntryWithCrc: () => inflateEntryWithCrc, inflateEntry: () => inflateEntry });

const { APKError } = __r("runtime/apk-error.js");
const fail=message=>{throw new APKError(message);};
const CRC_TABLES=(()=>{
const t=new Uint32Array(8*256);
for(let n=0;n<256;n++){let c=n;for(let j=0;j<8;j++)c=c&1?0xedb88320^(c>>>1):c>>>1;t[n]=c>>>0;}
for(let n=0;n<256;n++)for(let k=1;k<8;k++)t[k*256+n]=(t[(k-1)*256+n]>>>8)^t[t[(k-1)*256+n]&255];
return t;
})();
function crc32(bytes,previous=0){
const t=CRC_TABLES,n=bytes.length;let crc=~previous,i=0;
for(const end=n-(n&7);i<end;i+=8){
const a=crc^(bytes[i]|bytes[i+1]<<8|bytes[i+2]<<16|bytes[i+3]<<24);
crc=t[1792+(a&255)]^t[1536+((a>>>8)&255)]^t[1280+((a>>>16)&255)]^t[1024+(a>>>24)]
^t[768+bytes[i+4]]^t[512+bytes[i+5]]^t[256+bytes[i+6]]^t[bytes[i+7]];
}
for(;i<n;i++)crc=t[(crc^bytes[i])&255]^(crc>>>8);
return~crc>>>0;
}
const CRC_POLY=0xedb88320;
function multModP(a,b){
let m=1<<31,p=0;
for(;;){
if(a&m){p^=b;if((a&(m-1))===0)break;}
m>>>=1;b=b&1?(b>>>1)^CRC_POLY:b>>>1;
}
return p>>>0;
}
const X2N=(()=>{const t=new Uint32Array(32);let p=1<<30;t[0]=p;for(let n=1;n<32;n++)t[n]=p=multModP(p,p);return t;})();
function x2nModP(n,k){let p=1<<31;while(n){if(n&1)p=multModP(X2N[k&31],p);n=Math.floor(n/2);k++;}return p>>>0;}
function crc32Combine(crcA,crcB,lengthB){return(multModP(x2nModP(lengthB,3),crcA>>>0)^(crcB>>>0))>>>0;}
function warmCrc32(bytes=1<<20){const scratch=new Uint8Array(bytes);for(let i=0;i<3;i++){crc32(scratch);contentSum(scratch);}}
const LITTLE_ENDIAN=new Uint8Array(new Uint16Array([1]).buffer)[0]===1;
class ContentSum{
constructor(){this.a=1;this.b=0;this.length=0;}
update(bytes){
let a=this.a,b=this.b;const n=bytes.length,whole=n&~3;
if(whole){
if(LITTLE_ENDIAN&&(bytes.byteOffset&3)===0){const words=new Int32Array(bytes.buffer,bytes.byteOffset,whole>>>2);for(let i=0;i<words.length;i++){a=(a+words[i])|0;b=(b+a)|0;}}
else{const view=new DataView(bytes.buffer,bytes.byteOffset,whole);for(let i=0;i<whole;i+=4){a=(a+view.getInt32(i,true))|0;b=(b+a)|0;}}
}
if(n&3){let tail=0;for(let i=whole;i<n;i++)tail|=bytes[i]<<((i-whole)*8);a=(a+tail)|0;b=(b+a)|0;}
this.a=a;this.b=b;this.length+=n;return this;
}
hex(){return`${(this.a>>>0).toString(16).padStart(8,'0')}${(this.b>>>0).toString(16).padStart(8,'0')}-${this.length.toString(16)}`;}
}
const contentSum=bytes=>new ContentSum().update(bytes).hex();
const GZIP_HEADER=new Uint8Array([0x1f,0x8b,0x08,0,0,0,0,0,0,0]);
async function inflateEntryGzipVerified(compressed,{name,size,crc,limit}){
if(typeof DecompressionStream!=='function'||!Number.isSafeInteger(size)||size<=0||size>limit||size>64*1024*1024||crc===undefined){
return inflateEntryWithCrc(compressed,{name,size,limit});
}
const trailer=new Uint8Array(8);
const dv=new DataView(trailer.buffer);
dv.setUint32(0,crc>>>0,true);
dv.setUint32(4,size>>>0,true);
const stream=new ReadableStream({
start(controller){controller.enqueue(GZIP_HEADER);controller.enqueue(compressed);controller.enqueue(trailer);controller.close();},
});
const reader=stream.pipeThrough(new DecompressionStream('gzip')).getReader();
const out=new Uint8Array(size);
let length=0;
try{
while(true){
const{value,done}=await reader.read();
if(done)break;
const next=length+value.length;
if(next>size||next>limit){await reader.cancel();throw new Error('size exceeded');}
out.set(value,length);
length=next;
}
}catch(error){
return inflateEntryWithCrc(compressed,{name,size,limit});
}
if(length!==size)return inflateEntryWithCrc(compressed,{name,size,limit});
return{bytes:out,crc:crc>>>0};
}
async function inflateEntryWithCrc(compressed,{name,size,limit}){
if(typeof DecompressionStream!=='function')fail('This browser requires DecompressionStream with deflate-raw support');
let decompressor;
try{decompressor=new DecompressionStream('deflate-raw');}
catch{fail('This browser does not support local ZIP deflate-raw decompression; use a recent Chromium browser');}
const stream=new ReadableStream({start(controller){controller.enqueue(compressed);controller.close();}});
const reader=stream.pipeThrough(decompressor).getReader();
const prealloc=Number.isSafeInteger(size)&&size>0&&size<=limit&&size<=64*1024*1024;
const out=prealloc?new Uint8Array(size):null,chunks=prealloc?null:[];
let length=0,crc=0;
try{
while(true){
const{value,done}=await reader.read();
if(done)break;
const next=length+value.length;
if(next>size||next>limit){await reader.cancel();fail(`ZIP expansion exceeds declared size/limit: ${name}`);}
if(out)out.set(value,length);
else chunks.push(value);
crc=crc32(value,crc);
length=next;
}
}catch(error){fail(`Unable to decompress ${name}: ${error.message??error}`);}
if(out)return{bytes:length===size?out:out.slice(0,length),crc};
const data=new Uint8Array(length);
let p=0;
for(const chunk of chunks){data.set(chunk,p);p+=chunk.length;}
return{bytes:data,crc};
}
async function inflateEntry(compressed,{name,size,limit}){
if(typeof DecompressionStream!=='function')fail('This browser requires DecompressionStream with deflate-raw support');
let decompressor;
try{decompressor=new DecompressionStream('deflate-raw');}
catch{fail('This browser does not support local ZIP deflate-raw decompression; use a recent Chromium browser');}
const stream=new ReadableStream({start(controller){controller.enqueue(compressed);controller.close();}});
const reader=stream.pipeThrough(decompressor).getReader();
const prealloc=Number.isSafeInteger(size)&&size>0&&size<=limit&&size<=64*1024*1024;
const out=prealloc?new Uint8Array(size):null,chunks=prealloc?null:[];
let length=0;
try{
while(true){
const{value,done}=await reader.read();
if(done)break;
const next=length+value.length;
if(next>size||next>limit){await reader.cancel();fail(`ZIP expansion exceeds declared size/limit: ${name}`);}
if(out)out.set(value,length);
else chunks.push(value);
length=next;
}
}catch(error){fail(`Unable to decompress ${name}: ${error.message??error}`);}
if(out)return length===size?out:out.slice(0,length);
const data=new Uint8Array(length);
let p=0;
for(const chunk of chunks){data.set(chunk,p);p+=chunk.length;}
return data;
}

}, new URL("./zip-entry.js?v=c69b9d5d6e0e", __base).href],
"runtime/apk-error.js": [(__e, __r, __m) => {
__def(__e, { APKError: () => APKError });

class APKError extends Error{
constructor(message,details=null){super(message);this.name='APKError';if(details)this.details=details;}
}

}, new URL("./apk-error.js?v=c69b9d5d6e0e", __base).href],
});
__r("runtime/zip-inflate-worker.js");
