// Local-only author repository fixture shared by the package and Hosting probes.
import {createHash} from 'node:crypto';

export const groupPath='org/example/demo/';
export const metadataPath=groupPath+'maven-metadata.xml';
const base=(v:string)=>`${groupPath}${v}/demo-${v}`;
export const first=base('1.0'), next=base('2.0');
export const projectManifest=(root:string)=>({version:2,projects:[{coordinate:'org.example:demo',sources:[{type:'maven',root}]}]});
function jar(comment:string) {
  // An empty ZIP with its own archive comment: valid, distinct bytes without a JDK.
  const header=Buffer.alloc(22);header.writeUInt32LE(0x06054b50);header.writeUInt16LE(comment.length,20);
  return Buffer.concat([header,Buffer.from(comment)]);
}
function pom(v:string,withModule=false) {
  return Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>\r\n<project><modelVersion>4.0.0</modelVersion><groupId>org.example</groupId><artifactId>demo</artifactId><version>${v}</version>${withModule?'<!-- do_not_remove: published-with-gradle-metadata -->':''}</project>\r\n`);
}
export function authorFixture(){
  const main=jar('main'), variant=jar('runtime');
  const entries=[
    {path:first+'.jar',bytes:main},
    {path:first+'-runtime.jar',bytes:variant},
    {path:first+'.pom',bytes:pom('1.0',true)},
    {path:first+'.module',bytes:Buffer.from(JSON.stringify({formatVersion:'1.1',component:{group:'org.example',module:'demo',version:'1.0'},variants:[{name:'runtimeElements',attributes:{'org.gradle.usage':'java-runtime'},files:[{name:'demo-1.0-runtime.jar',url:'demo-1.0-runtime.jar',size:variant.length,sha256:createHash('sha256').update(variant).digest('hex')}]}]},null,2)+'\r\n')},
  ];
  const growth=[{path:first+'-sources.jar',bytes:jar('late sources')},{path:next+'.jar',bytes:jar('new version')},{path:next+'.pom',bytes:pom('2.0')}];
  const files=new Map(entries.map(f=>[f.path,f.bytes]));
  files.set(first+'-unknown.jar',jar('present, but not referenced or allowed'));
  files.set(first+'.jar.sha1',Buffer.from(createHash('sha1').update(main).digest('hex')+'\n'));
  function index(versions:string[]) {return Buffer.from(`<?xml version="1.0"?>\r\n<metadata><groupId>org.example</groupId><artifactId>demo</artifactId><versioning><versions>${versions.map(v=>`<version>${v}</version>`).join('')}</versions></versioning></metadata>\r\n`)}
  files.set(metadataPath,index(['1.0']));
  const failures=new Map<string,number>(),hits:string[]=[];
  function reply(path:string,method:string) {
    hits.push(method+' '+path);
    if(failures.has(path))return new Response(null,{status:failures.get(path),headers:{'Retry-After':'120'}});
    const bytes=files.get(path);
    return bytes ? new Response(method==='HEAD'?null:bytes,{headers:{'Content-Length':String(bytes.length),'Content-Type':path.endsWith('.jar')?'application/java-archive':path.endsWith('.module')?'application/json':path.endsWith('.pom')||path.endsWith('.xml')?'application/xml':'text/plain'}}):new Response(null,{status:404});
  }
  function grow(){for(const f of growth)files.set(f.path,f.bytes);files.set(metadataPath,index(['1.0','2.0']));}
  return {main,variant,entries,growth,files,failures,hits,reply,grow};
}
