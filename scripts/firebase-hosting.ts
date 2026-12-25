import {descriptorCache,githubChecksums} from './github-checksums';
import {parallelMap} from './parallel-map';
import {releaseWarning} from './release-warning';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {versionIndex} from './author-maven';
import {discoverProjects,type ArtifactCandidate,type ArtifactSource} from './platform-projects';
import {writePlatformSelections} from './platform-state';
import type {PlatformFile} from './platform-api';
import {writeBrowse, type PublishedFile} from './public-browse';

interface Entry { path: string; url: string }
const part = /^[A-Za-z0-9_+-][A-Za-z0-9_.+-]*$/;
function safeSegment(s: string) {
  return typeof s==='string' && s.length<=255 && part.test(s) && !s.endsWith('.') && !/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(s);
}
function exactKeys(o: unknown, names: string[]): boolean {
  return !!o && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).sort().join('\0') === names.sort().join('\0');
}
function source(input: unknown, root: boolean) {
  if (typeof input !== 'string' || input !== input.trim() || !/^https:\/\/[A-Za-z0-9.-]+(?::\d+)?\/[A-Za-z0-9_.+/\-]*$/.test(input))
    throw Error('Expected an uncredentialed HTTPS author URL without escapes, query or fragment');
  const u = new URL(input);
  const path = input.slice(input.indexOf('/',8));
  if (root !== path.endsWith('/') || (path !== '/' && !path.slice(1, root ? -1 : undefined).split('/').every(safeSegment)))
    throw Error('Unsafe source path; approved roots must end in /');
  if (u.pathname !== path) throw Error('Noncanonical source path');
  return u;
}
function entries(input: unknown): Entry[] {
  if (!exactKeys(input,['version','approvedRoots','files'])) throw Error('Expected version, approvedRoots and files');
  const {version, approvedRoots, files} = input as Record<string,unknown>;
  if (version !== 1 || !Array.isArray(approvedRoots) || !Array.isArray(files)) throw Error('Invalid version 1 manifest');
  const roots = approvedRoots.map(s=>source(s,true));
  const result: Entry[] = [];
  for (const item of files) {
    if (!exactKeys(item,['path','url']) || typeof item.path !== 'string') throw Error('Expected per-file path and url');
    const segments: string[] = item.path.split('/');
    const [artifact, version, name] = segments.slice(-3);
    if (segments.length < 4 || !segments.every(safeSegment) || !segments.slice(0,-3).every(s=>/^[A-Za-z0-9_-]+$/.test(s))) throw Error('Unsafe Maven path');
    const ext = name.slice(name.lastIndexOf('.')+1), stem = `${artifact}-${version}`;
    const classifier = name.slice(stem.length+1,-4);
    if (!['jar','pom','module'].includes(ext) || !(name === `${stem}.${ext}` || (ext === 'jar' && name.startsWith(stem+'-') && safeSegment(classifier)))) throw Error('Not a supported Maven filename');
    const url = source(item.url,false);
    if (!url.pathname.endsWith('.'+ext) || !roots.some(r=>r.origin === url.origin && url.pathname.startsWith(r.pathname))) throw Error('Unapproved author source or mismatched file type');
    result.push({path:item.path,url:url.href});
  }
  return result;
}
function validateTree(paths:Iterable<string>){
  const occupied=new Set<string>(),directories=new Map<string,string>();
  for(const p of paths){
    const segments=p.split('/');if(!segments.every(safeSegment))throw Error('Unsafe Maven path');
    for(let i=1;i<segments.length;i++){
      const dir=segments.slice(0,i).join('/'),key=dir.toLowerCase();
      if(occupied.has(key) || (directories.has(key) && directories.get(key)!==dir))throw Error('Conflicting Maven directory');
      directories.set(key,dir);
    }
    for(const suffix of ['', '.sha1', '.sha256']){
      const key=(p+suffix).toLowerCase();if(occupied.has(key) || directories.has(key))throw Error('Duplicate or conflicting Maven path');occupied.add(key);
    }
  }
}

function hasEntry(path: string) {
  try { lstatSync(path); return true; } catch(e) { if ((e as NodeJS.ErrnoException).code==='ENOENT') return false; throw e; }
}

const algorithms=['sha1','sha256','sha512','md5'] as const;
type Facts = {blobSha?:string,size:number, digests:Record<string,string>, checked:string[], moduleChecks:Record<string,string[]>, refs?: Record<string,unknown>[]};
function get(url:string, send:typeof fetch) {
  return send(url,{method:'GET',redirect:'manual',credentials:'omit',headers:{'Accept-Encoding':'identity'},signal:AbortSignal.timeout(120_000)});
}
async function readSidecar(entry:Entry, alg:string, send:typeof fetch, trees?:ReturnType<typeof githubChecksums>, expected?:string) {
  if(trees?.absent(entry.url+'.'+alg))return undefined;
  if(expected && trees?.matches(entry.url+'.'+alg,expected))return expected;
  const res=await get(entry.url+'.'+alg,send);
  if ([404,410].includes(res.status)) {await res.body?.cancel(); return undefined;}
  if (res.status!==200 || !res.body || res.headers.has('content-range')) {await res.body?.cancel(); throw Error(`Cannot verify ${entry.path}.${alg}: HTTP ${res.status}`);}
  const chunks:Uint8Array[]=[];let size=0;
  for await (const chunk of res.body) {size+=chunk.length;if(size>2048)throw Error('Oversized source checksum');chunks.push(chunk);}
  const text=new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)).trim();
  const [digest, label, ...extra]=text.split(/\s+/);
  if(!new RegExp(`^[a-f0-9]{${alg==='sha256'?64:40}}$`,'i').test(digest) || extra.length || (label && label.replace(/^\*/,'')!==new URL(entry.url).pathname.split('/').at(-1))) throw Error(`Author checksum mismatch: ${entry.path}.${alg}`);
  return digest.toLowerCase();
}
async function verifySidecar(entry:Entry,alg:string,actual:string,send:typeof fetch,trees?:ReturnType<typeof githubChecksums>){
  const digest=await readSidecar(entry,alg,send,trees,actual);
  if(digest && digest!==actual)throw Error(`Author checksum mismatch: ${entry.path}.${alg}`);
  return !!digest;
}
// Reject common error documents rather than publishing them as descriptors.
// The pilot accepts UTF-8 POM XML (no DTD), plus Gradle GMM 1.1.
function checkPom(text:string) {
  const tokens=/<\?xml\s[^?]*\?>|<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\/?[\w:.-]+(?:\s+[\w:.-]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*\s*\/?>|[^<]+/gy;
  const stack:string[]=[]; let root='',pos=0;
  while(pos<text.length){tokens.lastIndex=pos;const t=tokens.exec(text)?.[0];if(!t)throw Error('Invalid POM XML');pos+=t.length;
    if(t.startsWith('<!--') || (t.startsWith('<?xml') && !root))continue;
    if(!t.startsWith('<') || t.startsWith('<![CDATA[')){if(!stack.length && t.trim())throw Error('Unexpected POM text');continue;}
    const name=t.match(/^<\/?([\w:.-]+)/)![1];
    if(['repositories','pluginRepositories'].includes(name.split(':').at(-1)!))throw Error('Additional Maven repositories are not supported');
    if(t.startsWith('</')){if(stack.pop()!==name)throw Error('Unbalanced POM');}
    else {if(!stack.length){if(root || name!=='project')throw Error('Expected Maven project');root=name;}if(!t.endsWith('/>'))stack.push(name);}
  }
  if(!root || stack.length)throw Error('Incomplete POM');
}
function checkJar(head:Buffer,tail:Buffer,size:number){
  if(head.length!==4 || ![0x04034b50,0x06054b50].includes(head.readUInt32LE()))throw Error('Expected ZIP/JAR local header');
  for(let i=tail.length-22;i>=0;i--){if(tail.readUInt32LE(i)!==0x06054b50 || i+22+tail.readUInt16LE(i+20)!==tail.length)continue;
    const start=size-tail.length+i, count=tail.readUInt16LE(i+10), length=tail.readUInt32LE(i+12),offset=tail.readUInt32LE(i+16);
    if(tail.readUInt32LE(i+4)===0 && count===tail.readUInt16LE(i+8) && offset+length===start && (count ? length>=count*46 && head.readUInt32LE()===0x04034b50 : start===0))return;
  }throw Error('Missing or inconsistent ZIP/JAR end directory');
}

async function responseDetail(res:Response){
  if(!res.body)return 'empty response body';
  if(!/text|xml|json/i.test(res.headers.get('content-type')??'')){await res.body.cancel();return 'no textual error details';}
  const reader=res.body.getReader(),decoder=new TextDecoder();
  let remaining=2048,detail='';
  try{
    while(remaining>0){
      const {done,value}=await reader.read();if(done)break;
      const prefix=value.subarray(0,remaining);detail+=decoder.decode(prefix,{stream:true});remaining-=prefix.length;
    }
    detail+=decoder.decode();
  }catch{return 'unable to read error details';}finally{await reader.cancel().catch(()=>{});}
  return JSON.stringify(detail.replace(/\s+/g,' ').trim().slice(0,600));
}

function fileMetrics(trees:ReturnType<typeof githubChecksums>){
  const jars={hits:0,reusedBytes:0,noEntry:0,optional:0,noStrongDigest:0,mismatch:0,downloads:0,bytes:0,missing:0,fallbacks:0};
  const newHost=()=>({jarGets:0,sidecars:0,descriptors:0,missing:0,jarHeadersMs:0,sidecarHeadersMs:0,descriptorHeadersMs:0,jarBodyMs:0,bytes:0});
  const hosts=new Map<string,ReturnType<typeof newHost>>();
  function forHost(url:string){
    const host=new URL(url).host;
    if(!hosts.has(host))hosts.set(host,newHost());
    return hosts.get(host)!;
  }
  function track(send:typeof fetch){
    return (async(url:string,init:RequestInit)=>{
      const row=forHost(url);
      const kind=/\.sha(1|256)$/.test(url)?'sidecars':url.endsWith('.jar')?'jarGets':'descriptors';
      row[kind]++;
      const timer=kind==='sidecars'?'sidecarHeadersMs':kind==='jarGets'?'jarHeadersMs':'descriptorHeadersMs';
      const start=performance.now();
      try{
        const response=await send(url,init);
        if(response.status===404 || response.status===410){
          row.missing++;
          if(kind==='jarGets')jars.missing++;
        }
        return response;
      }finally{row[timer]+=performance.now()-start;}
    }) as typeof fetch;
  }
  function report(){
    trees.report();
    console.info(`[files] jars ${JSON.stringify(jars)}`);
    for(const [host,row] of hosts){
      const totals=Object.fromEntries(Object.entries(row).map(([key,value])=>[key,Math.round(value)]));
      console.info(`[files] host ${JSON.stringify({host,...totals})}`);
    }
  }
  return {jars,track,forHost,report,trees};
}

// No local descriptor paths, ambient credentials, or redirects. Digest the
// exact selected representation at build time; never write JAR bytes to disk.
type CachedJar=Pick<Facts,'size'|'digests'|'blobSha'>;
// Only references from this candidate’s own pinned repository can establish identity.
function moduleEvidence(refs:ArtifactSource['moduleRefs'],cached:CachedJar){
  let strong=false;
  for(const ref of refs??[]){
    if(ref.size!==undefined && ref.size!==cached.size)return 'conflict';
    for(const alg of algorithms){
      const value=ref[alg];
      if(value!==undefined && (typeof value!=='string' || value.toLowerCase()!==cached.digests?.[alg]))return 'conflict';
    }
    if(ref.size===cached.size && ref.sha256!==undefined)strong=true;
  }
  return strong?'strong':'none';
}
async function materialize(entry:Entry,pub:string,send:typeof fetch,metrics:ReturnType<typeof fileMetrics>,source:ArtifactSource,previous?:CachedJar){
  const {platform,optional:allowMissing,moduleRefs}=source;
  const stats=metrics.jars;
  const jar = entry.path.endsWith('.jar');
  const expected:Record<string,string>={...platform?.hashes};
  if(jar && allowMissing && !platform && metrics.trees.absent(entry.url))return null;
  // Optional files need a verified blob binding as well as a current strong checksum.
  const blob=jar && allowMissing && !platform ? metrics.trees.blob(entry.url) : undefined;
  const bound=blob && previous && blob.sha===previous.blobSha && blob.size===previous.size;
  const checkCache=jar && !platform && previous && (allowMissing ? bound : metrics.trees.canReuse(entry.url,previous.size));
  if(checkCache){
    for(const alg of ['sha1','sha256']){
      const digest=await readSidecar(entry,alg,send,metrics.trees,previous.digests?.[alg]);if(digest)expected[alg]=digest;
    }
  }
  const evidence=bound?moduleEvidence(moduleRefs,previous):'none';
  const strong=expected.sha512 || expected.sha256 || evidence==='strong';
  if(jar && previous?.digests && strong && evidence!=='conflict' &&
     algorithms.every(alg=>new RegExp(`^[0-9a-f]{${{md5:32,sha1:40,sha256:64,sha512:128}[alg]}}$`).test(previous.digests[alg])) &&
     Number.isSafeInteger(previous.size) && previous.size>0 && (platform?.size===undefined || previous.size===platform.size) &&
     Object.entries(expected).every(([alg,digest])=>previous.digests[alg]===digest)){
    stats.hits++;stats.reusedBytes+=previous.size;
    const path=join(pub,'maven',entry.path);mkdirSync(dirname(path),{recursive:true});
    for(const alg of ['sha1','sha256'])writeFileSync(path+'.'+alg,previous.digests[alg]+'\n',{flag:'wx'});
    return {blobSha:blob?.sha,size:previous.size,digests:previous.digests,checked:Object.keys(expected),moduleChecks:{}} as Facts;
  }
  if(jar){
    if(!previous)stats.noEntry++;
    else if(!platform && allowMissing)stats.optional++;
    else if(!strong)stats.noStrongDigest++;
    else stats.mismatch++;
  }
  const res = await get(entry.url,send);
  if(allowMissing && (res.status===404 || res.status===410)){await res.body?.cancel();return null;}
  if(res.status!==200)throw Error('Upstream GET '+entry.url+' for '+entry.path+' returned HTTP '+res.status+': '+await responseDetail(res));
  if (res.headers.has('content-range') || (res.headers.get('content-encoding')||'identity').toLowerCase()!=='identity' || !res.body) {
    await res.body?.cancel(); throw Error(`Need a complete unencoded 200 response for ${entry.path} (received ${res.status})`);
  }
  const hashers=algorithms.map(a=>createHash(a)), parts: Uint8Array[] = [];
  const blobHash=blob && createHash('sha1').update(`blob ${blob.size}\0`);
  let head=Buffer.alloc(0), tail=Buffer.alloc(0);
  let size = 0;
  const bodyStart=performance.now();
  try{
    for await (const chunk of res.body) {
      size += chunk.byteLength; for(const hash of hashers)hash.update(chunk);
      blobHash?.update(chunk);
      if(jar){if(head.length<4)head=Buffer.concat([head,chunk.subarray(0,4-head.length)]);
        const n=65557; tail=Buffer.concat([tail.subarray(Math.max(0,tail.length+chunk.length-n)),chunk.subarray(Math.max(0,chunk.length-n))]);}
      if (!jar) {
        if (size>8*1024*1024) throw Error(`Descriptor exceeds 8 MiB: ${entry.path}`);
        parts.push(chunk);
      }
    }
  }finally{
    if(jar){
      const row=metrics.forHost(entry.url);
      row.jarBodyMs+=performance.now()-bodyStart;
      row.bytes+=size;stats.bytes+=size;
    }
  }
  const length=res.headers.get('content-length');
  if (!size || (length!==null && (!/^\d+$/.test(length) || Number(length)!==size))) throw Error(`Incomplete representation: ${entry.path}`);
  if(jar)stats.downloads++;
  const path = join(pub,'maven',entry.path);
  mkdirSync(dirname(path),{recursive:true});
  const info: Facts={size,checked:[],moduleChecks:{},digests:Object.fromEntries(algorithms.map((a,i)=>[a,hashers[i].digest('hex')]))};
  if(jar){
    checkJar(head,tail,size);
    if(blob && blob.size===size && blobHash?.digest('hex')===blob.sha)info.blobSha=blob.sha;
  }
  else {
    const bytes=Buffer.concat(parts), text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
    if(entry.path.endsWith('.pom'))checkPom(text);
    else {const module=JSON.parse(text);if(module?.formatVersion!=='1.1' || !Array.isArray(module.variants))throw Error('Expected Gradle module metadata 1.1');
      if(module.component && Object.hasOwn(module.component,'url'))throw Error('External Gradle component metadata is not supported');
      info.refs=module.variants.flatMap((v:Record<string,unknown>)=>{
        if(!v || typeof v!=='object' || Array.isArray(v) || Object.hasOwn(v,'available-at'))throw Error('External or invalid Gradle variant is not supported');
        if(v.files===undefined)return []; if(!Array.isArray(v.files))throw Error('Invalid Gradle files');return v.files;});}
    writeFileSync(path,bytes);
  }
  if(platform || jar){
    if(platform?.size!==undefined && platform.size!==size)throw Error('Platform size mismatch: '+entry.path);
    for(const [alg,digest] of Object.entries(expected)){
      if(!Object.hasOwn(info.digests,alg) || digest.toLowerCase()!==info.digests[alg])throw Error(platform?`Platform ${alg} mismatch: ${entry.path}`:`Author checksum mismatch: ${entry.path}.${alg}`);
      info.checked.push(alg);
    }
  }
  for(const alg of ['sha1','sha256']){
    if(!platform && !checkCache && await verifySidecar(entry,alg,info.digests[alg],send,metrics.trees))info.checked.push(alg);
    writeFileSync(path+'.'+alg,info.digests[alg]+'\n',{flag:'wx'});
  }
  return info;
}

// Only retry transient Raw failures. Never turn a timeout or 503 into evidence of absence.
export function retryRaw(send:typeof fetch,wait=(ms:number)=>Bun.sleep(ms)){
  return (async(url:string,init:RequestInit)=>{
    if(!url.startsWith('https://raw.githubusercontent.com/'))return send(url,init);
    for(let attempt=0;;attempt++){
      const r=await send(url,init);
      if(attempt===2 || ![429,502,503,504].includes(r.status))return r;
      const header=r.headers.get('retry-after');
      const delay=header===null ? 500*2**attempt+Math.random()*250 : /^\d+$/.test(header)?Number(header)*1000:Date.parse(header)-Date.now();
      if(!Number.isFinite(delay) || delay>10000)return r;
      await r.body?.cancel();
      console.info(`[raw] HTTP ${r.status}, retry ${attempt+1}`);
      await wait(Math.max(0,delay));
    }
  }) as typeof fetch;
}

export async function generateHosting(manifestPath: string, output: string, send = fetch, warnOnError = false): Promise<string> {
  const dir=resolve(output);
  if (hasEntry(dir)) throw Error('Output must be a new directory');
  const input=JSON.parse(readFileSync(manifestPath,'utf8'));
  const discoveryStart=performance.now();
  const trees=githubChecksums(process.env.HUB_GITHUB_CHECKSUMS);
  const descriptors=descriptorCache(process.env.HUB_DESCRIPTOR_CACHE,trees);
  const project=input?.version===2?await discoverProjects(input,trees.pin(retryRaw(send)),{
    safeSegment,root:s=>source(s,true).href,absent:trees.absent,cached:descriptors.read,
    sidecar:(entry,alg,digest,request)=>verifySidecar(entry,alg,digest,request,trees)
  },warnOnError):null;
  const files:ArtifactCandidate[]=project?.files??entries(input).map(({path,url})=>({path,sources:[{url,reason:'逐文件清单显式映射'}]}));
  console.info(`[timing] Source discovery: ${((performance.now()-discoveryStart)/1000).toFixed(2)} s (${input.projects?.length??0} projects, ${files.length} files)`);
  validateTree([...files.map(f=>f.path),...project?.generated.keys()??[],...project?.indexPaths??[]]);
  // Reuse the exact module representation used for discovery; its sidecars
  // and all referenced JAR bytes are independently checked by the v1 packer.
  const metrics=fileMetrics(trees),network=trees.pin(retryRaw(metrics.track(send)));
  const selectedFetch=project?((url:string,init:RequestInit)=>{const b=project.descriptors.get(url);return b?Promise.resolve(new Response(b)):network(url,init);}) as typeof fetch:network;
  const staging=mkdtempSync(join(dirname(dir),'.hub-build-'));
  try {
    const pub=join(staging,'public'); mkdirSync(pub);
    writeFileSync(join(pub,'404.html'),'<!doctype html><html lang="en"><meta charset="utf-8"><title>404 · Static Maven Hub</title><main><h1>404 · Resource not found</h1><a href="/">Browse the Maven catalog</a></main></html>\n');
    const facts=new Map<string,Facts & {selected:ArtifactSource}>();
    const omitted=new Set<string>();
    function sourceAttachment(path:string){
      const parts=path.split('/');
      return parts.at(-1)===`${parts.at(-3)}-${parts.at(-2)}-sources.jar`;
    }
    function omit(path:string,error:unknown){
      releaseWarning(`Skipping ${path}: ${error instanceof Error?error.message:String(error)}`);
      omitted.add(path);facts.delete(path);
      for(const suffix of ['', '.sha1', '.sha256'])rmSync(join(pub,'maven',path+suffix),{force:true});
    }
    const cachePath=process.env.HUB_JAR_DIGEST_CACHE;
    let previous:Record<string,CachedJar>={};
    if(cachePath && hasEntry(cachePath)){
      try{previous=JSON.parse(readFileSync(cachePath,'utf8'))??{};}catch{releaseWarning('Ignoring unreadable JAR digest cache');}
    }
    const next:Record<string,CachedJar>={};
    const filesStart=performance.now();
    const results=await parallelMap(files,4,async entry=>{
      try{
        for(const selected of entry.sources){
          const {url}=selected;
          const result=await materialize({path:entry.path,url},pub,selectedFetch,metrics,selected,previous[url]);
          if(result){
            if(selected!==entry.sources[0])metrics.jars.fallbacks++;
            return {...result,selected};
          }
        }
        return null;
      }
      catch(error){
        if(!warnOnError && !sourceAttachment(entry.path))throw error;
        omit(entry.path,error);return null;
      }
    }).finally(metrics.report);
    const outputStart=performance.now();
    console.info(`[timing] File processing: ${((outputStart-filesStart)/1000).toFixed(2)} s`);
    for(const [i,result] of results.entries()){
      if(!result)continue;
      facts.set(files[i].path,result);
    }
    for (const [module,info] of facts) for (const ref of info.refs||[]) {
      if(!ref || typeof ref.url!=='string' || !ref.url.split('/').every(safeSegment) || !ref.url.endsWith('.jar')){
        if(!warnOnError)throw Error(`Unsafe Gradle JAR reference: ${module}`);
        omit(module,'unsafe Gradle JAR reference');break;
      }
      const target=module.slice(0,module.lastIndexOf('/')+1)+ref.url;
      if(omitted.has(target))continue;
      const selected=facts.get(target);
      if(!selected && (warnOnError || sourceAttachment(target))){omit(module,'unavailable JAR: '+ref.url);break;}
      if(!selected)throw Error(`Unmapped Gradle JAR: ${ref.url}`);
      try{
        if(ref.size!==undefined && ref.size!==selected.size)throw Error(`Gradle file size mismatch: ${ref.url}`);
        for(const alg of algorithms) if(ref[alg]!==undefined){
          if(typeof ref[alg]!=='string' || (ref[alg] as string).toLowerCase()!==selected.digests[alg])throw Error(`Gradle ${alg} mismatch: ${ref.url}`);
          const sources=selected.moduleChecks[alg]??=[];if(!sources.includes(module))sources.push(module);
        }
      }catch(error){if(!warnOnError && !sourceAttachment(target))throw error;omit(target,error);}
    }
    for(const [path,info] of facts){
      const prefix=path.slice(0,path.lastIndexOf('/')+1);
      if(info.refs?.some(ref=>omitted.has(prefix+ref.url)))omit(path,'references an omitted artifact');
    }
    const choices:Record<string,string>=Object.create(null);
    const published:PublishedFile[]=Array.from(facts,([path,{blobSha,size,digests,checked,moduleChecks,selected}])=>{
      if(path.endsWith('.jar'))next[selected.url]={blobSha,size,digests};
      if(selected.choice)choices[path]=selected.choice;
      return {path,size,sha1:digests.sha1,sha256:digests.sha256,checked,moduleChecks,
        source:new URL(selected.url).host,reason:selected.reason};
    });
    for(const [path,bytes] of project?.generated??[]){
      if(warnOnError && omitted.has(path.slice(0,-4)+'.jar'))continue;
      const dest=join(pub,'maven',path);mkdirSync(dirname(dest),{recursive:true});writeFileSync(dest,bytes,{flag:'wx'});
      const sum=(alg:string)=>createHash(alg).update(bytes).digest('hex'),sha1=sum('sha1'),sha256=sum('sha256');
      writeFileSync(dest+'.sha1',sha1+'\n',{flag:'wx'});writeFileSync(dest+'.sha256',sha256+'\n',{flag:'wx'});
      published.push({path,size:bytes.length,sha1,sha256,checked:[],source:'仓库生成',reason:'仅平台来源的薄 POM'});
    }
    const indexes=new Map<string,Buffer>();
    if(project){
      if(warnOnError && !published.length && input.projects.length)throw Error('No verified files remain to deploy');
      const versions=new Map<string,Set<string>>();
      for(const file of published){
        const parts=file.path.split('/');parts.pop();const version=parts.pop()!;
        const key=parts.join('/')+'/maven-metadata.xml';
        const visible=versions.get(key)??new Set<string>();visible.add(version);versions.set(key,visible);
      }
      for(const [key,visible] of versions){
        const parts=key.split('/');parts.pop();const artifact=parts.pop()!;
        indexes.set(key,versionIndex(parts.join('.'),artifact,visible));
      }
    }
    for(const [path,bytes] of indexes){
      const dst=join(pub,'maven',path);mkdirSync(dirname(dst),{recursive:true});writeFileSync(dst,bytes,{flag:'wx'});
      for(const alg of ['sha1','sha256'])writeFileSync(dst+'.'+alg,createHash(alg).update(bytes).digest('hex')+'\n',{flag:'wx'});
    }
    writeBrowse(pub,published,indexes);
    const redirects=Array.from(facts).filter(([path])=>path.endsWith('.jar')).map(([path,{selected}])=>({
      regex:`^/maven/${path.replace(/[.+]/g,'\\$&')}$`, destination:selected.url, type:302,
    }));
    const config={hosting:{public:'public',headers:[{glob:'**',headers:[{key:'Cache-Control',value:'no-store, max-age=0'}]}],redirects},emulators:{hosting:{host:'127.0.0.1',port:5000},ui:{enabled:false}}};
    writeFileSync(join(staging,'firebase.json'),JSON.stringify(config,null,2)+'\n');
    if(hasEntry(dir)) throw Error('Output already exists');
    if(project?.hasPlatforms)writePlatformSelections(choices);
    if(cachePath)writeFileSync(cachePath,JSON.stringify(next));
    if(project)descriptors.save();
    renameSync(staging,dir);
    console.info(`[timing] Hosting output: ${((performance.now()-outputStart)/1000).toFixed(2)} s`);
    return dir;
  } catch(e) { rmSync(staging,{recursive:true,force:true}); throw e; }
}

if (import.meta.main) {
  const [manifest, output, ...extra] = Bun.argv.slice(2);
  if (!manifest || !output || (extra.length && !(extra.length===1 && extra[0]==='--warn-on-error'))) throw Error('Usage: bun run scripts/firebase-hosting.ts MANIFEST NEW_DIRECTORY');
  console.log(await generateHosting(manifest,output,fetch,extra.length===1));
}
