import {authorRelease,authorVersions,versionIndex,type Entry,type Helpers} from './author-maven';
import {platformFiles,type PlatformFile} from './platform-api';
import {readPlatformHistory} from './platform-state';
import {canArchivePath} from './candidate';
import {browseVersionUrl} from './public-browse';

type Platform=Parameters<typeof platformFiles>[0];
const keys=(v:unknown,k:string[])=>!!v && typeof v==='object' && !Array.isArray(v) && JSON.stringify(Object.keys(v).sort())===JSON.stringify(k.sort());
function registrations(raw:any,h:Helpers){
  if(!keys(raw,['version','projects']) || raw.version!==2 || !Array.isArray(raw.projects))throw Error('Expected version 2 and projects');
  const seen=new Set<string>();
  return raw.projects.map((p:any)=>{
    if(!keys(p,['coordinate','sources']) || typeof p.coordinate!=='string' || !Array.isArray(p.sources) || !p.sources.length)throw Error('Expected coordinate and sources');
    const [group,artifact,...extra]=p.coordinate.split(':');
    if(extra.length || !group || !artifact || !group.split('.').every((s:string)=>h.safeSegment(s) && /^[A-Za-z0-9_-]+$/.test(s)) || !h.safeSegment(artifact))throw Error('Unsafe Maven coordinate');
    if(seen.has(p.coordinate.toLowerCase()))throw Error('Duplicate coordinate');seen.add(p.coordinate.toLowerCase());
    let root:string|undefined;const platforms:Platform[]=[],ids=new Set<string>();
    for(const s of p.sources){
      if(keys(s,['type','root']) && s.type==='maven' && !root){root=h.root(s.root);continue;}
      if(!(keys(s,['type','projectId']) && s.type==='modrinth' && typeof s.projectId==='string' && /^[A-Za-z0-9]{1,64}$/.test(s.projectId)) &&
         !(keys(s,['type','modId']) && s.type==='curseforge' && Number.isSafeInteger(s.modId) && s.modId>0))throw Error('Invalid or unsupported source registration');
      const key=s.type+':'+(s.projectId??s.modId);if(ids.has(key))throw Error('Duplicate source registration');ids.add(key);platforms.push(s);
    }
    return {group:group as string,artifact:artifact as string,root,platforms};
  }) as {group:string,artifact:string,root?:string,platforms:Platform[]}[];
}

function xml(text:string){
  if(/[^\u0009\u000a\u000d\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/u.test(text))throw Error('Invalid XML character in project metadata');
  return text.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('\r','&#13;');
}
export function thinPom(group:string,artifact:string,version:string,file:PlatformFile){
  const fields={modelVersion:'4.0.0',groupId:group,artifactId:artifact,version,name:file.name,description:file.description};
  return Buffer.from('<?xml version="1.0" encoding="UTF-8"?>\n<project xmlns="http://maven.apache.org/POM/4.0.0">\n'+Object.entries(fields).filter(([,v])=>v!==undefined && v.trim()).map(([k,v])=>`  <${k}>${xml(v!)}</${k}>`).join('\n')+'\n</project>\n');
}

export async function discoverProjects(raw:unknown,send:typeof fetch,h:Helpers){
  const projects=registrations(raw,h),hasPlatforms=projects.some(p=>p.platforms.length);
  const history=hasPlatforms?readPlatformHistory():{},choices:Record<string,string>=Object.create(null);
  const files:Entry[]=[],indexes=new Map<string,Buffer>(),descriptors=new Map<string,Buffer>(),generated=new Map<string,Buffer>();
  const reasons=new Map<string,string>(),platform=new Map<string,PlatformFile>();
  for(const {group,artifact,root,platforms} of projects){
    const ga=group.replaceAll('.','/')+'/'+artifact,mixed=platforms.length>0;
    const versions=new Set(root ? await authorVersions(root,group,artifact,send,h,mixed) : []);
    const offered=new Map<string,Map<string,PlatformFile[]>>();
    for(const s of platforms)for(const f of await platformFiles(s,send)){
      const identity=JSON.parse(f.id).slice(0,3).join(':');
      if(!h.safeSegment(f.version) || (f.classifier && !h.safeSegment(f.classifier))){console.warn(`Skipped unsafe platform version or classifier for ${ga} (${identity})`);continue;}
      const basename=artifact+'-'+f.version+(f.classifier?'-'+f.classifier:'')+'.jar';
      const mavenPath=`public/maven/${ga}/${f.version}/${basename}.sha256`;
      const browsePath='public'+browseVersionUrl(group,artifact,f.version)+'index.html';
      if(!canArchivePath(mavenPath) || !canArchivePath(browsePath)){
        console.warn(`Skipped unrepresentable archive path for ${ga} (${identity})`);continue;
      }
      versions.add(f.version);const byName=offered.get(f.version)??new Map<string,PlatformFile[]>();offered.set(f.version,byName);
      const candidates=byName.get(f.classifier)??[];candidates.push(f);byName.set(f.classifier,candidates);
    }
    const visible:string[]=[];
    // History contributes names only; never reuse an old URL or digest, or
    // resurrect a version absent from all current inventories.
    const remembered=new Map<string,Set<string>>();
    if(root && mixed)for(const path of Object.keys(history)){
      if(!path.startsWith(ga+'/'))continue;
      const [version,name,...extra]=path.slice(ga.length+1).split('/'),stem=artifact+'-'+version+'-';
      if(extra.length || !versions.has(version) || !name?.startsWith(stem) || !name.endsWith('.jar'))continue;
      const c=name.slice(stem.length,-4);if(!h.safeSegment(c) || !h.safeSegment(name))continue;
      const known=remembered.get(version)??new Set<string>();known.add(c);remembered.set(version,known);
    }
    for(const version of versions){
      const prefix=`${ga}/${version}/`,stem=`${artifact}-${version}`,byName=offered.get(version)??new Map<string,PlatformFile[]>();
      const first=files.length,authorPaths=new Set<string>();
      if(root){
        const classifiers=new Set([...byName.keys(),...remembered.get(version)??[]]);
        const a=await authorRelease(root,prefix,stem,[...classifiers],mixed,send,h);
        for(const f of a.files){files.push(f);authorPaths.add(f.path);}
        // A restored author attachment must still be checked after its next
        // activation, even if the platform never lists the name again.
        for(const c of classifiers)if(c){
          const path=prefix+stem+'-'+c+'.jar';if(authorPaths.has(path))choices[path]=JSON.stringify(['maven']);
        }
        for(const [k,v] of a.descriptors)descriptors.set(k,v);for(const [k,v] of a.reasons)reasons.set(k,v);
      }
      for(const [classifier,candidates] of byName){
        const path=prefix+stem+(classifier?'-'+classifier:'')+'.jar';if(authorPaths.has(path))continue;
        if(new Set(candidates.map(f=>f.id)).size!==candidates.length)throw Error('Duplicate platform file identity: '+path);
        const previous=candidates.find(f=>f.id===history[path]);const chosen=previous??(candidates.length===1?candidates[0]:undefined);
        if(!chosen){console.warn('Ambiguous platform file withheld: '+path);continue;}
        files.push({path,url:chosen.url});platform.set(path,chosen);choices[path]=chosen.id;
        reasons.set(path,previous?'上次激活选择已重新确认':'唯一合格的平台文件');
        if(!root && !classifier)generated.set(prefix+stem+'.pom',thinPom(group,artifact,version,chosen));
      }
      if(files.length!==first)visible.push(version);
    }
    if(visible.length)indexes.set(ga+'/maven-metadata.xml',versionIndex(group,artifact,visible));
  }
  return {files,indexes,descriptors,reasons,platform,generated,choices,hasPlatforms};
}
