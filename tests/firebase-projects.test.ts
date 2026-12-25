import {test,expect} from 'bun:test';
import {mkdtempSync,readFileSync,writeFileSync,existsSync,readdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {generateHosting,retryRaw} from '../scripts/firebase-hosting';
import {checksumIndex} from '../scripts/github-checksums';
import {authorFixture,first,next,metadataPath,projectManifest} from './fixtures/static-author';

const root='https://author.example/repo/';
async function fixture(run:(f:ReturnType<typeof setup>)=>Promise<void>){
  const temp=mkdtempSync(join(tmpdir(),'hub-project-test-'));
  try{await run(setup(temp));}finally{rmSync(temp,{recursive:true,force:true});}
}
function setup(temp:string){
  const a=authorFixture(),manifest=join(temp,'projects.json');
  const registration=Buffer.from(JSON.stringify(projectManifest(root))+'\n');writeFileSync(manifest,registration);
  const send=(async(input:RequestInfo|URL,opts:RequestInit={})=>{
    const u=String(input);expect(u.startsWith(root)).toBe(true);expect(opts.redirect).toBe('manual');
    return a.reply(u.slice(root.length),opts.method||'GET');
  }) as typeof fetch;
  const build=(name:string)=>generateHosting(manifest,join(temp,name),send);
  const redirects=(pack:string):string[]=>JSON.parse(readFileSync(join(pack,'firebase.json'),'utf8')).hosting.redirects.map((r:{destination:string})=>r.destination).sort();
  return {temp,a,manifest,registration,build,redirects};
}
const versions=(xml:Buffer)=>Array.from(xml.toString().matchAll(/<version>([^<]+)<\/version>/g),m=>m[1]);

const pluginId='org.example.greeting', markerId=pluginId+'.gradle.plugin';
const markerDir=pluginId.replaceAll('.','/')+'/'+markerId+'/', markerBase=markerDir+'1.0/'+markerId+'-1.0';
function markerFixture(a:ReturnType<typeof authorFixture>, manifest:string, packaging:string){
  const pom=Buffer.from([
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<project xmlns="http://maven.apache.org/POM/4.0.0" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="http://maven.apache.org/POM/4.0.0 https://maven.apache.org/xsd/maven-4.0.0.xsd">',
    '  <modelVersion>4.0.0</modelVersion>',
    `  <groupId>${pluginId}</groupId><artifactId>${markerId}</artifactId><version>1.0</version>`,
    packaging,
    '  <dependencies><dependency><groupId>org.example</groupId><artifactId>greeting-impl</artifactId><version>1.0</version></dependency></dependencies>',
    '</project>','',
  ].join('\r\n'));
  writeFileSync(manifest, JSON.stringify({version:2,projects:[{coordinate:pluginId+':'+markerId,sources:[{type:'maven',root}]}]}));
  a.files.clear(); a.files.set(markerDir+'maven-metadata.xml',Buffer.from(`<metadata><groupId>${pluginId}</groupId><artifactId>${markerId}</artifactId><versioning><versions><version>1.0</version></versions></versioning></metadata>`));
  a.files.set(markerBase+'.pom',pom); return pom;
}
test('publishes the original Gradle plugin marker POM and implementation dependency without a main JAR',()=>fixture(async({a,manifest,build,redirects})=>{
  const pom=markerFixture(a,manifest,'  <packaging>pom</packaging>');
  const out=await build('marker'), path=join(out,'public/maven',markerBase);
  expect(readFileSync(path+'.pom')).toEqual(pom);
  expect(versions(readFileSync(join(out,'public/maven',markerDir,'maven-metadata.xml')))).toEqual(['1.0']);
  expect(redirects(out)).toEqual([]); expect(existsSync(path+'.jar')).toBe(false);
}));
for(const [name,packaging] of [
  ['default',''], ['explicit jar','<packaging>jar</packaging>'],
  ['nested packaging','<properties><packaging>pom</packaging></properties>'],
])test(`${name}: a missing main JAR still rejects the candidate`,()=>fixture(async({a,manifest,temp,build})=>{
  markerFixture(a,manifest,packaging);
  await expect(build('rejected')).rejects.toThrow();
  expect(a.hits.some(h=>h.endsWith(' '+markerBase+'.jar'))).toBe(true);
  expect(existsSync(join(temp,'rejected'))).toBe(false);
}));

test('one project registration discovers version additions, late sources and only GMM-referenced variants',()=>fixture(async({a,manifest,registration,build,redirects})=>{
  const published=await build('first'), read=(out:string,path:string)=>readFileSync(join(out,'public/maven',path));
  const old=[first+'.jar',first+'-runtime.jar'].map(p=>root+p).sort();
  expect(redirects(published)).toEqual(old);const oldIndex=read(published,metadataPath);
  expect(versions(oldIndex)).toEqual(['1.0']);expect(a.hits).not.toContain('GET '+first+'-unknown.jar');
  a.grow();const candidate=await build('second');
  expect(readFileSync(manifest)).toEqual(registration);expect(redirects(published)).toEqual(old);expect(read(published,metadataPath)).toEqual(oldIndex);
  expect(redirects(candidate)).toEqual([...old,root+first+'-sources.jar',root+next+'.jar'].sort());
  expect(a.files.has(first+'-unknown.jar')).toBe(true);expect(a.hits.some(h=>h.endsWith('-unknown.jar'))).toBe(false);
  const generatedIndex=read(candidate,metadataPath);expect(versions(generatedIndex)).toEqual(['1.0','2.0']);
  for(const {path,bytes} of [...a.entries,...a.growth,{path:metadataPath,bytes:generatedIndex}]){
    if(path.endsWith('.jar'))expect(existsSync(join(candidate,'public/maven',path))).toBe(false);else expect(read(candidate,path)).toEqual(bytes);
    for(const alg of ['sha1','sha256'])expect(read(candidate,path+'.'+alg).toString().trim()).toBe(createHash(alg).update(bytes).digest('hex'));
  }
}));

test('source probe errors omit the attachment while metadata errors still abort',()=>fixture(async({a,manifest,registration,temp,build,redirects})=>{
  a.grow();const active=await build('active'), sources=first+'-sources.jar', old=redirects(active);
  expect(old).toContain(root+sources);
  for(const [path,status] of [[first+'.module',429],[metadataPath,503]] as const){
    a.failures.set(path,status);const before=a.hits.length;
    await expect(build('failed')).rejects.toThrow();expect(a.hits.slice(before).some(h=>h.endsWith(' '+path))).toBe(true);
    expect(redirects(active)).toEqual(old);expect(readdirSync(temp).sort()).toEqual(['active','projects.json']);a.failures.clear();
  }
  for(const status of [429,503]){
    a.failures.set(sources,status);const partial=await build('source-warning-'+status);
    expect(redirects(partial)).toEqual(old.filter(u=>u!==root+sources));
  }
  a.failures.set(sources,410);const smaller=await build('without-sources');
  expect(redirects(smaller)).toEqual(old.filter(u=>u!==root+sources));expect(readFileSync(manifest)).toEqual(registration);
}));

test('confirmed missing GA index falls back to same-root local index; throttling never falls back',()=>fixture(async({temp,a,build})=>{
  const alt=metadataPath.replace('.xml','-local.xml');a.files.set(alt,a.files.get(metadataPath)!);
  for(const status of [404,410]){a.failures.set(metadataPath,status);const i=a.hits.length,pack=await build('fallback-'+status);
    expect(a.hits.slice(i)).toContain('GET '+alt);expect(versions(readFileSync(join(pack,'public/maven',metadataPath)))).toEqual(['1.0']);expect(existsSync(join(pack,'public/maven',alt))).toBe(false);
  }
  a.failures.set(metadataPath,429);const i=a.hits.length;await expect(build('unknown-index')).rejects.toThrow();expect(a.hits.slice(i)).not.toContain('GET '+alt);expect(existsSync(join(temp,'unknown-index'))).toBe(false);
}));

test('absent author indexes do not block other registered projects',()=>fixture(async({a,manifest,build,redirects})=>{
  const {projects}=projectManifest(root), ga='org/example/pending/';
  const registration=JSON.stringify({version:2,projects:[{...projects[0],coordinate:'org.example:pending'},...projects]});
  writeFileSync(manifest,registration);
  const standard=ga+'maven-metadata.xml',local=ga+'maven-metadata-local.xml';
  a.failures.set(standard,404);a.failures.set(local,410);
  const pack=await build('partial');expect(redirects(pack)).toContain(root+first+'.jar');
  expect(a.hits).toContain('GET '+local);expect(existsSync(join(pack,'public/maven',ga))).toBe(false);
  expect(readFileSync(manifest,'utf8')).toBe(registration);
  a.failures.set(local,503);await expect(build('unknown')).rejects.toThrow();
}));

test('project registration rejects per-file knobs and unsupported sources before contacting origin',()=>fixture(async({manifest,a,temp,build})=>{
  const p=projectManifest(root).projects[0];
  for(const projects of [[{...p,version:'1.0'}],[{...p,files:[]}],[{...p,coordinate:'org.example:demo:1.0'}],[{...p,sources:[{type:'modrinth',projectId:'../demo'}]}],[{...p,sources:[{type:'maven',root:'http://author.example/'}]}],[p,p]]){
    writeFileSync(manifest,JSON.stringify({version:2,projects}));await expect(build('bad')).rejects.toThrow();
    expect(a.hits).toHaveLength(0);expect(readdirSync(temp)).toEqual(['projects.json']);
  }
}));

test('reuse verified JAR only while upstream SHA-256 agrees',()=>fixture(async({a,temp,build})=>{
  const path=first+'.jar';
  const updateChecksum=()=>a.files.set(path+'.sha256',Buffer.from(createHash('sha256').update(a.files.get(path)!).digest('hex')));
  const old=process.env.HUB_JAR_DIGEST_CACHE;
  const log=console.info, summaries:any[]=[], hosts:any[]=[];
  try{
    console.info=(line:string)=>{
      if(line.startsWith('[files] jars '))summaries.push(JSON.parse(line.slice(13)));
      if(line.startsWith('[files] host '))hosts.push(JSON.parse(line.slice(13)));
    };
    process.env.HUB_JAR_DIGEST_CACHE=join(temp,'digests.json');
    updateChecksum();await build('cold');expect(a.hits).toContain('GET '+path);
    a.hits.length=0;await build('warm');expect(a.hits).not.toContain('GET '+path);expect(a.hits).not.toContain('HEAD '+path);
    expect(a.hits).toContain('GET '+path+'.sha256');
    a.files.set(path,a.variant);a.files.delete(path+'.sha1');updateChecksum();
    a.hits.length=0;await build('changed');expect(a.hits).toContain('GET '+path);
    expect(summaries.map(s=>[s.hits,s.downloads,s.bytes,s.missing])).toEqual([
      [0,2,a.main.length+a.variant.length,1],[1,1,a.variant.length,1],[0,2,2*a.variant.length,1],
    ]);
    expect(summaries[1].reusedBytes).toBe(a.main.length);
    expect(summaries[2].mismatch).toBe(1);
    expect(hosts[1]).toMatchObject({host:'author.example',jarGets:2,sidecars:8,descriptors:0,bytes:a.variant.length});
  }finally{console.info=log;if(old===undefined)delete process.env.HUB_JAR_DIGEST_CACHE;else process.env.HUB_JAR_DIGEST_CACHE=old;}
}));

test('descriptor bytes follow the pinned tree across warm builds, corruption and index changes',()=>fixture(async({a,temp,manifest})=>{
  const root='https://raw.githubusercontent.com/acme/lib/main/',cache=join(temp,'descriptors.json'),file=join(temp,'snapshot.json');
  writeFileSync(manifest,JSON.stringify(projectManifest(root)));
  const prior=process.env.HUB_DESCRIPTOR_CACHE,old=process.env.HUB_GITHUB_CHECKSUMS;
  const hash=(b:Buffer)=>createHash('sha1').update(`blob ${b.length}\0`).update(b).digest('hex');
  const sha256=(b:Buffer)=>Buffer.from(createHash('sha256').update(b).digest('hex'));
  const pom=first+'.pom',mod=first+'.module',local=metadataPath.replace('.xml','-local.xml');
  const index=a.files.get(metadataPath)!;a.files.set(metadataPath+'.sha256',sha256(index));
  let revision=0;
  async function build(name:string){
    const commit=(++revision).toString(16).padStart(40,'0'),prefix=root.replace('/main/',`/${commit}/`);
    const tree=[...a.files].map(([path,b])=>({path,mode:'100644',type:'blob',sha:hash(b),size:b.length}));
    writeFileSync(file,JSON.stringify({[root]:{commit,treeSha:commit,tree:{sha:commit,truncated:false,tree}}}));
    a.hits.length=0;
    return generateHosting(manifest,join(temp,name),((url:string)=>{
      expect(url.startsWith(prefix)).toBe(true);return a.reply(url.slice(prefix.length),'GET');
    }) as typeof fetch);
  }
  try{
    process.env.HUB_DESCRIPTOR_CACHE=cache;process.env.HUB_GITHUB_CHECKSUMS=file;
    const cold=await build('cold');
    for(const p of [metadataPath,pom,mod])expect(a.hits).toContain('GET '+p);
    expect(a.hits).not.toContain('GET '+metadataPath+'.sha256');
    const warm=await build('warm');
    expect(a.hits.filter(h=>!h.includes('.jar'))).toEqual([]);
    const files=(dir:string)=>readdirSync(dir,{recursive:true,withFileTypes:true}).filter(f=>f.isFile()).map(f=>join(f.parentPath,f.name).slice(dir.length)).sort();
    expect(files(warm)).toEqual(files(cold));
    for(const p of files(cold))expect(readFileSync(warm+p)).toEqual(readFileSync(cold+p));
    const bad=JSON.parse(readFileSync(cache,'utf8')),bytes=a.files.get(pom)!;
    bad[hash(bytes)]=Buffer.alloc(bytes.length).toString('base64');writeFileSync(cache,JSON.stringify(bad));
    await build('repair');expect(a.hits.filter(h=>!h.includes('.jar'))).toEqual(['GET '+pom]);
    a.files.set(metadataPath+'.sha256',Buffer.from('0'.repeat(64)));
    await expect(build('bad-index')).rejects.toThrow('checksum mismatch');
    a.files.delete(metadataPath+'.sha256');a.files.delete(metadataPath);a.files.set(local,index);
    await build('local');expect(a.hits.filter(h=>!h.includes('.jar'))).toEqual([]);
    a.grow();a.files.set(mod,Buffer.concat([a.files.get(mod)!,Buffer.from(' ')]));
    const grown=await build('grown');expect(a.hits).toContain('GET '+metadataPath);expect(a.hits).toContain('GET '+mod);
    expect(a.hits).not.toContain('GET '+pom);expect(existsSync(join(grown,'public/maven',next+'.pom'))).toBe(true);
    expect(readFileSync(join(grown,'public/maven',mod))).toEqual(a.files.get(mod)!);
    writeFileSync(file,'{}');a.hits.length=0;
    await generateHosting(manifest,join(temp,'no-snapshot'),((url:string)=>{
      expect(url.startsWith(root)).toBe(true);return a.reply(url.slice(root.length),'GET');
    }) as typeof fetch);
    for(const p of [metadataPath,pom,mod])expect(a.hits).toContain('GET '+p);
  }finally{
    if(prior===undefined)delete process.env.HUB_DESCRIPTOR_CACHE;else process.env.HUB_DESCRIPTOR_CACHE=prior;
    if(old===undefined)delete process.env.HUB_GITHUB_CHECKSUMS;else process.env.HUB_GITHUB_CHECKSUMS=old;
  }
}));

test('complete Git snapshot pins reads and avoids absent optional files without changing output',()=>fixture(async({a,temp,manifest})=>{
  const prefix='https://raw.githubusercontent.com/acme/lib/main/';
  writeFileSync(manifest,JSON.stringify(projectManifest(prefix)));
  const commit='a'.repeat(40),treeSha='b'.repeat(40),pinned=prefix.replace('/main/',`/${commit}/`);
  const branch={name:'main',commit:{sha:commit,commit:{tree:{sha:treeSha}}}};
  let active=prefix;
  const send=((url:string)=>{expect(url.startsWith(active)).toBe(true);return a.reply(url.slice(active.length),'GET');}) as typeof fetch;
  const build=(name:string)=>generateHosting(manifest,join(temp,name),send);
  const paths=a.entries.map(f=>f.path);
  for(const path of paths)for(const alg of ['sha1','sha256']){
    a.files.set(path+'.'+alg,Buffer.from(createHash(alg).update(a.files.get(path)!).digest('hex')));
  }
  const tree=()=>[...a.files].map(([path,b])=>({path,mode:'100644',type:'blob',size:b.length,
    sha:createHash('sha1').update(`blob ${b.length}\0`).update(b).digest('hex')}));
  const roots=[prefix,prefix+'repo/'],file=join(temp,'trees.json');
  let calls=0;
  const snapshot=async()=>writeFileSync(file,JSON.stringify(await checksumIndex(roots,(async(url:string)=>{
    calls++;if(url.endsWith('/branches/main'))return Response.json(branch);
    expect(url).toBe(`https://api.github.com/repos/acme/lib/git/trees/${treeSha}?recursive=1`);
    return Response.json({sha:treeSha,truncated:false,tree:tree()});
  }) as typeof fetch)));
  const old=process.env.HUB_GITHUB_CHECKSUMS,cache=process.env.HUB_JAR_DIGEST_CACHE;
  try{
    delete process.env.HUB_GITHUB_CHECKSUMS;process.env.HUB_JAR_DIGEST_CACHE=join(temp,'cache.json');
    const baseline=await build('baseline');a.hits.length=0;await build('warm');const before=a.hits.length;
    await snapshot();expect(calls).toBe(2);process.env.HUB_GITHUB_CHECKSUMS=file;a.hits.length=0;active=pinned;
    const optimized=await build('optimized');
    expect(before-a.hits.length).toBe(11);
    expect(a.hits).not.toContain('GET '+first+'-sources.jar');
    for(const path of readdirSync(baseline,{recursive:true,withFileTypes:true})){
      if(path.isFile()){const file=join(path.parentPath,path.name);expect(readFileSync(file)).toEqual(readFileSync(optimized+file.slice(baseline.length)));}
    }
    a.files.set(first+'.pom.sha1',Buffer.from('0'.repeat(40)));await snapshot();
    await expect(build('bad')).rejects.toThrow('checksum mismatch');
    a.files.delete(first+'.pom.sha1');a.files.delete(first+'.jar');await snapshot();
    await expect(build('removed')).rejects.toThrow('404');
    a.files.delete(first+'.pom');await snapshot();a.hits.length=0;
    await expect(build('required-pom')).rejects.toThrow('404');
    expect(a.hits).toContain('GET '+first+'.pom');
    a.files.set(first+'.pom',a.entries.find(f=>f.path===first+'.pom')!.bytes);
    a.files.delete(first+'.module');
    const complete={sha:treeSha,truncated:false,tree:tree()};
    for(const data of [{...complete,truncated:true},{...complete,sha:commit},{...complete,tree:[...tree(),{...tree()[0],mode:'120000'}]}]){
      const index=await checksumIndex(roots,(async(url:string)=>Response.json(url.endsWith('/branches/main')?branch:data)) as typeof fetch);
      expect(index).toEqual({});
    }
    expect(await checksumIndex(roots,(async()=>new Response(null,{status:403})) as typeof fetch)).toEqual({});
    writeFileSync(file,'{}');active=prefix;a.hits.length=0;
    a.files.set(first+'.jar',a.main);await build('fallback');
    expect(a.hits).toContain('GET '+first+'-sources.jar');
    expect(a.hits).toContain('GET '+first+'.module');
  }finally{
    if(old===undefined)delete process.env.HUB_GITHUB_CHECKSUMS;else process.env.HUB_GITHUB_CHECKSUMS=old;
    if(cache===undefined)delete process.env.HUB_JAR_DIGEST_CACHE;else process.env.HUB_JAR_DIGEST_CACHE=cache;
  }
}));

test('Raw retries transient failures with bounded waits and preserves final status',async()=>{
  const url='https://raw.githubusercontent.com/acme/lib/main/file.jar';
  for(const statuses of [[503,200],[429,503,503],[404],[410]]){
    let calls=0;const waits:number[]=[];
    const send=retryRaw((async()=>new Response(null,{status:statuses[calls++]})) as typeof fetch,async ms=>{waits.push(ms);});
    expect((await send(url)).status).toBe(statuses.at(-1)!);expect(calls).toBe(statuses.length);
    expect(waits.length).toBe(calls-1);
  }
});
