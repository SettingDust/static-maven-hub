import {test,expect} from 'bun:test';
import {mkdtempSync,readFileSync,writeFileSync,existsSync,readdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {generateHosting} from '../scripts/firebase-hosting';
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

test('429 or server failure never removes a published attachment; only confirmed absence can omit it',()=>fixture(async({a,manifest,registration,temp,build,redirects})=>{
  a.grow();const active=await build('active'), sources=first+'-sources.jar', old=redirects(active);
  expect(old).toContain(root+sources);
  for(const [path,status] of [[sources,429],[sources,503],[first+'.module',429],[metadataPath,503]] as const){
    a.failures.set(path,status);const before=a.hits.length;
    await expect(build('failed')).rejects.toThrow();expect(a.hits.slice(before).some(h=>h.endsWith(' '+path))).toBe(true);
    expect(redirects(active)).toEqual(old);expect(readdirSync(temp).sort()).toEqual(['active','projects.json']);a.failures.clear();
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
