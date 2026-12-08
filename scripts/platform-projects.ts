import {parallelMap} from './parallel-map';
import {releaseWarning} from './release-warning';
import {authorRelease,authorVersions,versionIndex,type Entry,type Helpers} from './author-maven';
import {mrProjectRef,platformFiles,type PlatformFile} from './platform-api';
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
    const roots:string[]=[];const platforms:Platform[]=[],ids=new Set<string>();
    for(const s of p.sources){
      if(keys(s,['type','root']) && s.type==='maven'){
        const root=h.root(s.root);
        if(roots.includes(root))throw Error('Duplicate Maven source: '+root);
        roots.push(root);continue;
      }
      if(!(keys(s,['type','projectId']) && s.type==='modrinth' && mrProjectRef(s.projectId)) &&
         !(keys(s,['type','modId']) && s.type==='curseforge' && Number.isSafeInteger(s.modId) && s.modId>0))throw Error('Invalid or unsupported source registration');
      const key=s.type+':'+(s.projectId??s.modId);if(ids.has(key))throw Error('Duplicate source registration');ids.add(key);platforms.push(s);
    }
    return {group:group as string,artifact:artifact as string,roots,platforms};
  }) as {group:string,artifact:string,roots:string[],platforms:Platform[]}[];
}

function xml(text:string){
  if(/[^\u0009\u000a\u000d\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/u.test(text))throw Error('Invalid XML character in project metadata');
  return text.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('\r','&#13;');
}
export function thinPom(group:string,artifact:string,version:string,file:PlatformFile){
  const fields={modelVersion:'4.0.0',groupId:group,artifactId:artifact,version,name:file.name,description:file.description};
  return Buffer.from('<?xml version="1.0" encoding="UTF-8"?>\n<project xmlns="http://maven.apache.org/POM/4.0.0">\n'+Object.entries(fields).filter(([,v])=>v!==undefined && v.trim()).map(([k,v])=>`  <${k}>${xml(v!)}</${k}>`).join('\n')+'\n</project>\n');
}

export async function discoverProjects(raw:unknown,send:typeof fetch,h:Helpers,warnOnError=false){
  async function discover<T>(description:string,request:Promise<T>,fallback:T):Promise<T>{
    try{return await request;}catch(error){
      if(!warnOnError)throw error;
      releaseWarning(`Skipping ${description}: ${error}`);return fallback;
    }
  }
  const projects=registrations(raw,h),hasPlatforms=projects.some(p=>p.platforms.length);
  const history=hasPlatforms?readPlatformHistory():{};
  function outputs(){
    const files:Entry[]=[],indexes=new Map<string,Buffer>(),descriptors=new Map<string,Buffer>(),generated=new Map<string,Buffer>();
    const reasons=new Map<string,string>(),platform=new Map<string,PlatformFile>();
    const jarSources=new Map<string,{url:string,reason:string,choice?:string,platform?:PlatformFile,optional?:boolean}[]>();
    const choices:Record<string,string>=Object.create(null);
    return {files,indexes,descriptors,reasons,platform,generated,choices,jarSources};
  }
  const projectsFound=await parallelMap(projects,4,async ({group,artifact,roots,platforms})=>{
    const started=performance.now();
    const timings=new Map<string,{calls:number,ms:number}>();
    async function measure<T>(stage:string,operation:()=>Promise<T>):Promise<T>{
      const start=performance.now();
      try{return await operation();}finally{
        const total=timings.get(stage)??{calls:0,ms:0};
        total.calls++; total.ms+=performance.now()-start; timings.set(stage,total);
      }
    }
    const result=outputs();
    const {files,indexes,descriptors,reasons,platform,generated,choices}=result;
    const ga=group.replaceAll('.','/')+'/'+artifact,mixed=platforms.length>0;
    const versions=new Set<string>(), inventories=new Map<string,Set<string>>();
    for(const root of roots){
      const inventory=new Set(await discover(root+ga,measure('Maven index + checksums',()=>authorVersions(root,group,artifact,send,h)),[]));
      inventories.set(root,inventory);
      for(const version of inventory)versions.add(version);
    }
    const offered=new Map<string,Map<string,PlatformFile[]>>();
    for(const s of platforms)for(const f of await discover(JSON.stringify(s),measure('Platform listing',()=>platformFiles(s,send)),[])){
      const identity=JSON.parse(f.id).slice(0,3).join(':');
      if(!h.safeSegment(f.version) || (f.classifier && !h.safeSegment(f.classifier))){releaseWarning(`Skipped unsafe platform version or classifier for ${ga} (${identity})`);continue;}
      const basename=artifact+'-'+f.version+(f.classifier?'-'+f.classifier:'')+'.jar';
      const mavenPath=`public/maven/${ga}/${f.version}/${basename}.sha256`;
      const browsePath='public'+browseVersionUrl(group,artifact,f.version)+'index.html';
      if(!canArchivePath(mavenPath) || !canArchivePath(browsePath)){
        releaseWarning(`Skipped unrepresentable archive path for ${ga} (${identity})`);continue;
      }
      versions.add(f.version);const byName=offered.get(f.version)??new Map<string,PlatformFile[]>();offered.set(f.version,byName);
      const candidates=byName.get(f.classifier)??[];candidates.push(f);byName.set(f.classifier,candidates);
    }
    const visible:string[]=[];
    // History contributes names only; never reuse an old URL or digest, or
    // resurrect a version absent from all current inventories.
    const remembered=new Map<string,Set<string>>();
    if(roots.length && mixed)for(const path of Object.keys(history)){
      if(!path.startsWith(ga+'/'))continue;
      const [version,name,...extra]=path.slice(ga.length+1).split('/'),stem=artifact+'-'+version+'-';
      if(extra.length || !versions.has(version) || !name?.startsWith(stem) || !name.endsWith('.jar'))continue;
      const c=name.slice(stem.length,-4);if(!h.safeSegment(c) || !h.safeSegment(name))continue;
      const known=remembered.get(version)??new Set<string>();known.add(c);remembered.set(version,known);
    }
    for(const version of versions){
      const prefix=`${ga}/${version}/`,stem=`${artifact}-${version}`,byName=offered.get(version)??new Map<string,PlatformFile[]>();
      const first=files.length,authorPaths=new Set<string>();
      for(const root of roots){
        if(!mixed && !inventories.get(root)!.has(version))continue;
        const classifiers=new Set([...byName.keys(),...remembered.get(version)??[]]);
        const a=await discover(root+prefix,authorRelease(root,prefix,stem,[...classifiers],mixed || roots.length>1,send,h,measure),null);
        if(!a)continue;
        for(const f of a.files){
          if(f.path.endsWith('.jar')){
            const candidates=result.jarSources.get(f.path)??[];
            const remember=[...classifiers].some(c=>c && f.path===prefix+stem+'-'+c+'.jar');
            candidates.push({url:f.url,optional:mixed || roots.length>1 || f.path===prefix+stem+'-sources.jar',reason:a.reasons.get(f.path)!,choice:remember?JSON.stringify(['maven']):undefined});
            result.jarSources.set(f.path,candidates);
          }
          if(authorPaths.has(f.path))continue;
          files.push(f);authorPaths.add(f.path);
          const reason=a.reasons.get(f.path);if(reason)reasons.set(f.path,reason);
        }
        for(const [k,v] of a.descriptors)descriptors.set(k,v);
      }
      for(const [classifier,candidates] of byName){
        const path=prefix+stem+(classifier?'-'+classifier:'')+'.jar';
        const [chosen,...duplicates]=candidates;
        const authorCandidates=result.jarSources.get(path);
        if(authorCandidates){
          authorCandidates.push({url:chosen.url,platform:chosen,choice:chosen.id,reason:'按来源及平台列表顺序选择的首个合格文件'});
          continue;
        }
        for(const duplicate of duplicates){
          releaseWarning(`Duplicate platform file for ${path}: keeping ${chosen.id}, skipping ${duplicate.id}`);
        }
        files.push({path,url:chosen.url});platform.set(path,chosen);choices[path]=chosen.id;
        reasons.set(path,'按来源及平台列表顺序选择的首个合格文件');
        if(!roots.length && !classifier)generated.set(prefix+stem+'.pom',thinPom(group,artifact,version,chosen));
      }
      if(files.length!==first)visible.push(version);
    }
    if(visible.length)indexes.set(ga+'/maven-metadata.xml',versionIndex(group,artifact,visible));
    const detail=Array.from(timings,([stage,{calls,ms}])=>`${stage}: ${(ms/1000).toFixed(2)} s (${calls} calls)`);
    console.info(`[timing] ${group}:${artifact} discovery: ${((performance.now()-started)/1000).toFixed(2)} s (${versions.size} versions) | ${detail.join(' | ')}`);
    return result;
  });
  const merged=outputs();
  for(const result of projectsFound){
    for(const file of result.files)merged.files.push(file);
    Object.assign(merged.choices,result.choices);
    for(const [path,candidates] of result.jarSources)merged.jarSources.set(path,candidates);
    for(const [path,file] of result.platform)merged.platform.set(path,file);
    for(const [path,reason] of result.reasons)merged.reasons.set(path,reason);
    for(const key of ['indexes','descriptors','generated'] as const){
      for(const [path,bytes] of result[key])merged[key].set(path,bytes);
    }
  }
  return {...merged,hasPlatforms};
}
