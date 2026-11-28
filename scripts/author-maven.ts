// Project registration is deliberately separate from the v1 release manifest.
// Only this adapter performs discovery. It never buffers or probes a JAR body.
import {createHash} from 'node:crypto';

type Entry={path:string,url:string};
type Project={coordinate:string,sources:{type:'maven',root:string}[]};
type Helpers={safeSegment:(s:string)=>boolean, root:(s:unknown)=>string,
  sidecar:(entry:Entry,alg:string,digest:string,send:typeof fetch)=>Promise<unknown>};
const keys=(v:unknown,k:string[])=>!!v && typeof v==='object' && !Array.isArray(v) && JSON.stringify(Object.keys(v).sort())===JSON.stringify(k.sort());
function registrations(raw:unknown,h:Helpers) {
  if(!keys(raw,['version','projects']) || (raw as any).version!==2 || !Array.isArray((raw as any).projects))throw Error('Expected version 2 and projects');
  const seen=new Set<string>();
  return ((raw as any).projects as Project[]).map(p=>{
    if(!keys(p,['coordinate','sources']) || typeof p.coordinate!=='string' || !Array.isArray(p.sources) || p.sources.length!==1)throw Error('Expected coordinate and exactly one author Maven source');
    const [group,artifact,...extra]=p.coordinate.split(':');
    if(extra.length || !group || !artifact || !group.split('.').every(s=>h.safeSegment(s) && /^[A-Za-z0-9_-]+$/.test(s)) || !h.safeSegment(artifact)) throw Error('Unsafe Maven coordinate');
    if(seen.has(p.coordinate.toLowerCase()))throw Error('Duplicate coordinate');seen.add(p.coordinate.toLowerCase());
    const s=p.sources[0];if(!keys(s,['type','root']) || s.type!=='maven')throw Error('Unsupported source: expected author Maven');
    return {group,artifact,root:h.root(s.root)};
  });
}
async function request(url:string,method:'GET'|'HEAD',send:typeof fetch,optional:boolean) {
  const r=await send(url,{method,redirect:'manual',credentials:'omit',headers:{'Accept-Encoding':'identity'},signal:AbortSignal.timeout(120_000)});
  if(optional && [404,410].includes(r.status)){await r.body?.cancel();return null;}
  if(r.status!==200 || r.headers.has('content-range') || (r.headers.get('content-encoding')||'identity').toLowerCase()!=='identity'){await r.body?.cancel();throw Error(`Cannot discover ${url}: HTTP ${r.status}`);}
  return r;
}
async function bytes(r:Response,url:string){
  if(!r.body)throw Error(`Empty descriptor: ${url}`);
  const chunks:Uint8Array[]=[];let n=0;for await(const c of r.body){n+=c.length;if(n>8*1024*1024)throw Error('Metadata exceeds 8 MiB');chunks.push(c);}
  const length=r.headers.get('content-length');if(!n || (length!==null && (!/^\d+$/.test(length)||Number(length)!==n)))throw Error(`Incomplete metadata: ${url}`);
  return Buffer.concat(chunks);
}
const decode=(b:Uint8Array)=>new TextDecoder('utf-8',{fatal:true}).decode(b);
// Restricted Maven metadata XML: match direct children only; no entities, DTD,
// foreign namespaces, processing instructions, or malformed/incomplete trees.
const metadataNamespaces=new Set(['','http://maven.apache.org/METADATA/1.1.0']);
function namespaceOf(openTag:string,inherited:string){
  let namespace=inherited;const attributes=new Set<string>();
  // Consume entire quoted values, so text such as xmlns='...' inside another
  // attribute cannot be mistaken for a namespace declaration.
  for(const m of openTag.matchAll(/\s+([\w:.-]+)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/g)){
    const [,key,dq,sq]=m;if(attributes.has(key))throw Error('Duplicate Maven index XML attribute');attributes.add(key);
    if(key==='xmlns')namespace=dq??sq;
  }
  return namespace;
}
function versionsFrom(xml:string,group:string,artifact:string,h:Helpers){
  const tag=/<\?xml\s+[^?]*\?>|<!--[\s\S]*?-->|<\/[A-Za-z][\w.-]*\s*>|<[A-Za-z][\w.-]*(?:\s+[\w:.-]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*\s*\/?>|[^<]+/gy;
  const stack:{name:string,text:string,child:boolean}[]=[], data=new Map<string,string[]>();let opened=false,pos=0;
  let rootNamespace='';
  while(pos<xml.length){tag.lastIndex=pos;const t=tag.exec(xml)?.[0];if(!t)throw Error('Malformed Maven index XML');pos+=t.length;
    if(t.startsWith('<!--') || (t.startsWith('<?xml') && !opened))continue;
    if(t[0]!=='<'){if(!stack.length){if(t.trim())throw Error('Unexpected metadata text');}else stack.at(-1)!.text+=t;continue;}
    const name=t.match(/^<\/?([\w.-]+)/)![1];
    if(!t.startsWith('</')){if(!stack.length){if(opened||name!=='metadata')throw Error('Invalid metadata root');opened=true;}else stack.at(-1)!.child=true;
      const namespace=namespaceOf(t,rootNamespace);
      if(!metadataNamespaces.has(namespace) || (stack.length && namespace!==rootNamespace))throw Error('Unsupported Maven index XML namespace or namespace rebinding');
      if(!stack.length)rootNamespace=namespace;
      stack.push({name,text:'',child:false});if(!t.endsWith('/>'))continue;}
    const path=stack.map(v=>v.name).join('/'),node=stack.pop();if(!node || node.name!==name)throw Error('Unbalanced Maven index');
    if(!node.child){const values=data.get(path)??[];values.push(node.text.trim());data.set(path,values);}
    else if(node.text.trim())throw Error('Mixed Maven metadata content');
  }
  const versions=data.get('metadata/versioning/versions/version')||[];
  if(stack.length || JSON.stringify(data.get('metadata/groupId'))!==JSON.stringify([group]) || JSON.stringify(data.get('metadata/artifactId'))!==JSON.stringify([artifact]) || !versions.length)throw Error('Missing versions or mismatched Maven coordinate');
  if(versions.some(v=>!h.safeSegment(v)||v.endsWith('-SNAPSHOT')))throw Error('Unsafe version or unsupported SNAPSHOT');
  return [...new Set(versions)];
}
export async function discoverProjects(raw:unknown,send:typeof fetch,h:Helpers){
  const projects=registrations(raw,h),files:Entry[]=[], indexes=new Map<string,Buffer>(),descriptors=new Map<string,Buffer>();
  const reasons=new Map<string,string>();
  for(const {group,artifact,root} of projects){
    const ga=group.replaceAll('.','/')+'/'+artifact, path=ga+'/maven-metadata.xml',url=root+path;
    let indexPath=path,indexUrl=url,response=await request(indexUrl,'GET',send,true);
    // Some git-backed repositories publish Maven Local metadata only. Never
    // downgrade a transient failure to absence or search outside the root.
    if(!response){indexPath=ga+'/maven-metadata-local.xml';indexUrl=root+indexPath;response=await request(indexUrl,'GET',send,false);}
    const index=await bytes(response!,indexUrl);
    for(const alg of ['sha1','sha256'])await h.sidecar({path:indexPath,url:indexUrl},alg,createHash(alg).update(index).digest('hex'),send);
    const versions=versionsFrom(decode(index),group,artifact,h);
    for(const version of versions){
      const prefix=`${ga}/${version}/`,stem=`${artifact}-${version}`;
      const add=(name:string,reason:string)=>{files.push({path:prefix+name,url:root+prefix+name});reasons.set(prefix+name,reason);};
      const jars=new Map([[stem+'.jar','作者版本索引中的标准主包']]);add(stem+'.pom','作者版本索引中的标准 POM');
      const moduleName=stem+'.module',moduleUrl=root+prefix+moduleName, mod=await request(moduleUrl,'GET',send,true);
      if(mod){const b=await bytes(mod,moduleUrl),g=JSON.parse(decode(b));if(g?.formatVersion!=='1.1'||!Array.isArray(g.variants))throw Error('Invalid Gradle metadata');
        for(const variant of g.variants){if(!variant || typeof variant!=='object' || ('files' in variant && !Array.isArray(variant.files)))throw Error('Invalid Gradle variant');
          for(const f of variant.files||[]){const name=f?.url;
            if(typeof name!=='string'||!h.safeSegment(name)||!(name===stem+'.jar'||(name.startsWith(stem+'-')&&name.endsWith('.jar')&&h.safeSegment(name.slice(stem.length+1,-4)))))throw Error('Gradle reference is not a same-version Maven JAR');
            if(!jars.has(name))jars.set(name,'Gradle module 声明的变体文件');}}
        descriptors.set(moduleUrl,b);add(moduleName,'已获取同版本 Gradle module');}
      const sources=stem+'-sources.jar';if(!jars.has(sources)){const r=await request(root+prefix+sources,'HEAD',send,true);if(r){await r.body?.cancel();jars.set(sources,'已确认存在的标准 sources 附件');}}
      for(const [name,reason] of jars)add(name,reason);
    }
    // Only versions whose files pass materialization will become visible: the
    // containing release is committed atomically, never version by version.
    indexes.set(path,Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>\n<metadata><groupId>${group}</groupId><artifactId>${artifact}</artifactId><versioning><versions>${versions.map(v=>`<version>${v}</version>`).join('')}</versions></versioning></metadata>\n`));
  }
  return {manifest:{version:1,approvedRoots:projects.map(p=>p.root),files},indexes,descriptors,reasons};
}
