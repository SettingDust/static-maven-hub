// Project registration is deliberately separate from the v1 release manifest.
// Only this adapter performs discovery. It never buffers or probes a JAR body.
import {createHash} from 'node:crypto';

export type Entry={path:string,url:string,moduleRefs?:Record<string,unknown>[]};
export type Helpers={safeSegment:(s:string)=>boolean, root:(s:unknown)=>string,
  absent?:(url:string)=>boolean,
  cached?:(url:string,load:()=>Promise<Buffer|null>)=>Promise<Buffer|null>,
  sidecar:(entry:Entry,alg:string,digest:string,send:typeof fetch)=>Promise<unknown>};
async function request(url:string,method:'GET',send:typeof fetch,optional:boolean) {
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
function readDescriptor(url:string,optional:boolean,send:typeof fetch,h:Helpers,
  measure?:(stage:string,operation:()=>Promise<Buffer|null>)=>Promise<Buffer|null>,stage=''){
  if(optional && h.absent?.(url))return null;
  const fetchBytes=async()=>{
    const r=await request(url,'GET',send,optional);
    return r?bytes(r,url):null;
  };
  const load=()=>measure?measure(stage,fetchBytes):fetchBytes();
  return h.cached?h.cached(url,load):load();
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

// Bun keeps namespace declarations as attributes. Match only a direct Maven
// model field, never example XML, plugin configuration or a foreign element.
function isPomPackaging(pom:Buffer){
  const project=Bun.XML.parse(decode(pom),{compact:false});
  const ns=project.attributes.xmlns??'';
  if(project.name!=='project' || (ns!=='' && ns!=='http://maven.apache.org/POM/4.0.0'))return false;
  const fields=project.children.filter(n=>typeof n==='object' && 'name' in n && n.name==='packaging' && (n.attributes.xmlns??ns)===ns);
  if(fields.length!==1)return false;
  const field=fields[0];
  if(typeof field==='string' || !('children' in field) || field.children.some(n=>typeof n==='object' && 'name' in n))return false;
  return field.children.filter(n=>typeof n==='string').join('').trim()==='pom';
}
export function versionIndex(group:string,artifact:string,versions:Iterable<string>){
  return Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>\n<metadata><groupId>${group}</groupId><artifactId>${artifact}</artifactId><versioning><versions>${Array.from(versions,v=>`<version>${v}</version>`).join('')}</versions></versioning></metadata>\n`);
}

export async function authorVersions(root:string,group:string,artifact:string,send:typeof fetch,h:Helpers){
  const ga=group.replaceAll('.','/')+'/'+artifact;
  for(const name of ['maven-metadata.xml','maven-metadata-local.xml']){
    const path=ga+'/'+name,url=root+path;
    const index=await readDescriptor(url,true,send,h);
    if(!index)continue;
    for(const alg of ['sha1','sha256'])await h.sidecar({path,url},alg,createHash(alg).update(index).digest('hex'),send);
    return versionsFrom(decode(index),group,artifact,h);
  }
  return [];
}

// For mixed registrations, prove existence at each concrete author path,
// including versions and attachment names learned only from the platform.
export async function authorRelease(root:string,base:string,stem:string,classifiers:string[],mixed:boolean,send:typeof fetch,h:Helpers,
  measure:<T>(stage:string,operation:()=>Promise<T>)=>Promise<T>){
  const files:Entry[]=[],descriptors=new Map<string,Buffer>(),reasons=new Map<string,string>();
  const refs=new Map<string,Record<string,unknown>[]>();
  const add=(name:string,why:string,b?:Buffer)=>{
    const path=base+name,url=root+path;files.push({path,url,moduleRefs:refs.get(name)});reasons.set(path,why);if(b)descriptors.set(url,b);
  };
  const descriptor=(name:string,optional:boolean,stage:string)=>readDescriptor(root+base+name,optional,send,h,measure,stage);
  const pom=stem+'.pom',original=await descriptor(pom,mixed,'POM GET');
  if(original)add(pom,'已确认作者原始 POM',original);
  const jars=new Map<string,string>();
  if(!original || !isPomPackaging(original))jars.set(stem+'.jar','作者标准主包');
  const moduleName=stem+'.module',mod=await descriptor(moduleName,true,'Gradle module GET');
  if(mod){
    const g=JSON.parse(decode(mod));if(g?.formatVersion!=='1.1'||!Array.isArray(g.variants))throw Error('Invalid Gradle metadata');
    for(const variant of g.variants){
      if(!variant || typeof variant!=='object' || ('files' in variant && !Array.isArray(variant.files)))throw Error('Invalid Gradle variant');
      for(const f of variant.files||[]){const name=f?.url;
        if(typeof name!=='string'||!h.safeSegment(name)||!(name===stem+'.jar'||(name.startsWith(stem+'-')&&name.endsWith('.jar')&&h.safeSegment(name.slice(stem.length+1,-4)))))throw Error('Gradle reference is not a same-version Maven JAR');
        if(!jars.has(name))jars.set(name,'Gradle module 声明的变体文件');
        const list=refs.get(name)??[];list.push(f);refs.set(name,list);
      }
    }
    add(moduleName,'已获取同版本 Gradle module',mod);
  }
  const sources=stem+'-sources.jar',probeSources=!jars.has(sources);
  if(probeSources)jars.set(sources,'已确认存在的标准 sources 附件');
  for(const c of classifiers){const name=stem+(c?'-'+c:'')+'.jar';if(!jars.has(name))jars.set(name,'已确认作者提供同名附件');}
  for(const [name,why] of jars){
    add(name,why);
  }
  return {files,descriptors,reasons};
}
