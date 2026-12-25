import {expect,test} from 'bun:test';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {generateHosting} from '../scripts/firebase-hosting';
import {packSite,verifyCandidate} from '../scripts/candidate';
import {thinPom} from '../scripts/platform-projects';
import {authorFixture,first,metadataPath} from './fixtures/static-author';

const author='https://author.example/repo/',mr={type:'modrinth',projectId:'Demo'},maven={type:'maven',root:author};
const api='https://api.modrinth.com/v2/',cdn='https://cdn.modrinth.com/data/Demo/versions/',suffix='-debug-Symbols.jar';
const digest=(bytes:Buffer,alg='sha256')=>createHash(alg).update(bytes).digest('hex');
function setup(dir:string){
  const a=authorFixture(),hits:string[]=[],names=['r1'];
  const authors=new Map([[author,a]]);
  const origin=(id:string,file:string)=>cdn+id+'/'+file;
  const mainName='demo-1.0.jar',extraName='demo-1.0'+suffix;
  const make=(id:string,version='1.0')=>({id,project_id:'Demo',version_number:version,loaders:['unrelated'],files:[
    {filename:mainName,primary:true,url:origin(id,mainName),hashes:{sha1:digest(a.main,'sha1')},size:a.main.length},
    {filename:extraName,primary:false,url:origin(id,extraName),hashes:{sha1:digest(a.variant,'sha1')},size:a.variant.length}
  ]});
  const releases=new Map([['r1',make('r1')]]),special=new Map<string,()=>Response>();
  const send=(async(url:string,init:RequestInit)=>{
    hits.push((init.method??'GET')+' '+url);expect(init.redirect).toBe('manual');expect(init.credentials).toBe('omit');
    if(special.has(url))return special.get(url)!();
    for(const [root,repo] of authors)if(url.startsWith(root))return repo.reply(url.slice(root.length),init.method??'GET');
    if(url===api+'project/Demo')return Response.json({id:'Demo',versions:names,title:'<Demo & Co>',description:'simple & clear'});
    if(url.startsWith(api+'versions?'))return Response.json(names.map(n=>releases.get(n)));
    if(url.startsWith(cdn)){
      expect(new Headers(init.headers).has('x-api-key')).toBe(false);
      if(url.endsWith('/'+extraName))return new Response(a.variant);
      if(url.endsWith('/'+mainName))return new Response(a.main);
    }
    throw Error('Unexpected network request: '+url);
  }) as typeof fetch;
  async function build(name:string,sources:unknown[]=[mr],previous:Record<string,string>={},blockSave=false,warnOnError=false){
    const ctx=join(dir,'io-'+name),out=join(dir,name),manifest=join(dir,'projects.json');mkdirSync(ctx);
    writeFileSync(manifest,JSON.stringify({version:2,projects:[{coordinate:'org.example:demo',sources}]}));
    writeFileSync(join(ctx,'history.json'),JSON.stringify(previous));if(blockSave)writeFileSync(join(ctx,'choices.json'),'old');
    const restore=process.env.HUB_PLATFORM_IO;process.env.HUB_PLATFORM_IO=ctx;
    try{await generateHosting(manifest,out,send,warnOnError);}finally{if(restore===undefined)delete process.env.HUB_PLATFORM_IO;else process.env.HUB_PLATFORM_IO=restore;}
    const routes=(JSON.parse(readFileSync(join(out,'firebase.json'),'utf8')).hosting.redirects as {destination:string}[]).map(r=>r.destination);
    return {out,routes,choices:sources.some(s=>(s as {type:string}).type!=='maven')?JSON.parse(readFileSync(join(ctx,'choices.json'),'utf8')):{},bytes:(p:string)=>readFileSync(join(out,'public/maven',p)),has:(p:string)=>existsSync(join(out,'public/maven',p))};
  }
  return {a,authors,hits,make,releases,special,names,build,main:origin('r1',mainName),extra:origin('r1',extraName),dir};
}
async function fixture(run:(ctx:ReturnType<typeof setup>)=>Promise<void>){
  const dir=mkdtempSync(join(tmpdir(),'hub-platform-build-'));try{await run(setup(dir));}finally{rmSync(dir,{recursive:true,force:true});}
}

test('optional author cache requires verified blobs and current same-root checksums',()=>fixture(async({a,authors,dir,build,main})=>{
  const roots=['one','two'].map(repo=>`https://raw.githubusercontent.com/acme/${repo}/maven/`);
  const sources=[...roots.map(root=>({type:'maven',root})),mr];
  const second=authorFixture(),jar=first+'.jar',runtime=first+'-runtime.jar',src=first+'-sources.jar';
  const snapshots=join(dir,'trees.json'),cache=join(dir,'cache.json');
  const old=process.env.HUB_GITHUB_CHECKSUMS,prev=process.env.HUB_JAR_DIGEST_CACHE;
  second.files.delete(jar);
  // The second root declares the same file but supplies no strong digest.
  const weak=JSON.parse(second.files.get(first+'.module')!.toString());
  delete weak.variants[0].files[0].sha256;second.files.set(first+'.module',Buffer.from(JSON.stringify(weak)));
  a.files.set(jar+'.sha256',Buffer.from(digest(a.main)));a.files.set(src,a.main);
  let revision=0;
  function refresh(){
    const commit=(++revision).toString(16).padStart(40,'0');
    writeFileSync(snapshots,JSON.stringify(Object.fromEntries(roots.map((root,i)=>{
      const repo=i?second:a;authors.set(root.replace('/maven/',`/${commit}/`),repo);repo.hits.length=0;
      const tree=[...repo.files].map(([path,b])=>({type:'blob',mode:'100644',path,size:b.length,
        sha:createHash('sha1').update(`blob ${b.length}\0`).update(b).digest('hex')}));
      return [root,{commit,treeSha:commit,tree:{sha:commit,truncated:false,tree}}];
    }))));
  }
  try{
    process.env.HUB_GITHUB_CHECKSUMS=snapshots;process.env.HUB_JAR_DIGEST_CACHE=cache;
    refresh();const cold=await build('cold',sources);
    expect(a.hits).toContain('GET '+jar);expect(a.hits).toContain('GET '+runtime);
    refresh();const warm=await build('warm',sources);
    expect(a.hits.filter(h=>h.endsWith('.jar'))).toEqual(['GET '+src]);
    expect(warm.routes).toEqual(cold.routes);expect(warm.choices).toEqual(cold.choices);
    for(const file of [jar,runtime,src])expect(warm.bytes(file+'.sha256')).toEqual(cold.bytes(file+'.sha256'));
    const legacy=JSON.parse(readFileSync(cache,'utf8'));delete legacy[roots[0]+jar].blobSha;
    writeFileSync(cache,JSON.stringify(legacy));refresh();await build('upgrade',sources);
    expect(a.hits).toContain('GET '+jar);
    a.files.set(jar+'.sha256',Buffer.from('0'.repeat(64)));refresh();
    await expect(build('stale-sidecar',sources)).rejects.toThrow('checksum mismatch');
    expect(a.hits).toContain('GET '+jar);a.files.set(jar+'.sha256',Buffer.from(digest(a.main)));
    refresh();const wrong=JSON.parse(readFileSync(snapshots,'utf8'));
    wrong[roots[0]].tree.tree.find((f:{path:string})=>f.path===jar).sha='f'.repeat(40);
    writeFileSync(snapshots,JSON.stringify(wrong));await build('unbound',sources);
    expect(JSON.parse(readFileSync(cache,'utf8'))[roots[0]+jar].blobSha).toBeUndefined();
    refresh();await build('rebind',sources);expect(a.hits).toContain('GET '+jar);
    const mod=JSON.parse(a.files.get(first+'.module')!.toString());
    mod.variants.push({files:[{...mod.variants[0].files[0],sha256:'0'.repeat(64)}]});
    a.files.set(first+'.module',Buffer.from(JSON.stringify(mod)));refresh();
    await expect(build('conflict',sources)).rejects.toThrow('Gradle sha256 mismatch');
    expect(a.hits).toContain('GET '+runtime);
    a.files.set(first+'.module',authorFixture().files.get(first+'.module')!);
    const changed=Buffer.from(a.main);changed[changed.length-1]^=1;a.files.set(jar,changed);refresh();
    await expect(build('changed',sources)).rejects.toThrow('checksum mismatch');expect(a.hits).toContain('GET '+jar);
    a.files.delete(jar);a.files.delete(runtime);refresh();const fallback=await build('removed',sources);
    expect(fallback.routes).toContain(main);expect(fallback.routes).toContain(roots[1]+runtime);
    refresh();await build('other-root',sources);expect(second.hits).toContain('GET '+runtime);
  }finally{
    if(old===undefined)delete process.env.HUB_GITHUB_CHECKSUMS;else process.env.HUB_GITHUB_CHECKSUMS=old;
    if(prev===undefined)delete process.env.HUB_JAR_DIGEST_CACHE;else process.env.HUB_JAR_DIGEST_CACHE=prev;
  }
}));

test('pinned Maven snapshots skip absent candidates, refresh late files and never fall through on 503',()=>fixture(async({a,authors,build,hits,dir,main,extra,special})=>{
  const roots=['first','second'].map(repo=>`https://raw.githubusercontent.com/acme/${repo}/maven/`);
  const sources=[...roots.map(root=>({type:'maven',root})),mr];
  const second=authorFixture(),path=first+'.jar',file=join(dir,'snapshots.json');
  a.files.delete(path);second.files.delete(path);
  a.files.delete(first+'.pom');a.files.delete(first+'.module');
  const previous=process.env.HUB_GITHUB_CHECKSUMS;
  function refresh(commit:string){
    const entries=roots.map((root,i)=>{
      const repo=i?second:a;authors.set(root.replace('/maven/',`/${commit}/`),repo);
      const tree=[...repo.files].map(([path,bytes])=>({type:'blob',mode:'100644',path,size:bytes.length,sha:'c'.repeat(40)}));
      return [root,{commit,treeSha:commit,tree:{sha:commit,truncated:false,tree}}];
    });
    writeFileSync(file,JSON.stringify(Object.fromEntries(entries)));hits.length=0;
  }
  try{
    process.env.HUB_GITHUB_CHECKSUMS=file;refresh('a'.repeat(40));
    const fallback=await build('platform',sources);
    expect(fallback.routes).toContain(main);expect(fallback.routes).toContain(extra);
    for(const ext of ['.pom','.module']){
      expect(a.hits).not.toContain('GET '+first+ext);
      expect(second.hits).toContain('GET '+first+ext);
      expect(fallback.bytes(first+ext)).toEqual(second.files.get(first+ext)!);
    }
    expect(fallback.routes).toContain(roots[1]+first+'-runtime.jar');
    expect(hits.filter(h=>h.includes('githubusercontent') && (h.endsWith(path) || h.endsWith(suffix) || h.endsWith('-sources.jar')))).toEqual([]);
    a.files.set(first+'-sources.jar',a.variant);
    second.files.set(path,second.main);const commit='b'.repeat(40);refresh(commit);
    const restored=await build('restored',sources);
    expect(restored.routes).toContain(roots[1]+path);expect(hits).not.toContain('GET '+main);
    expect(restored.routes).toContain(roots[0]+first+'-sources.jar');
    const url=roots[1].replace('/maven/',`/${commit}/`)+path;
    special.set(url,()=>new Response(null,{status:503,headers:{'Retry-After':'0'}}));hits.length=0;
    await expect(build('unavailable',sources)).rejects.toThrow('503');
    expect(hits.filter(h=>h==='GET '+url)).toHaveLength(3);expect(hits).not.toContain('GET '+main);
  }finally{
    if(previous===undefined)delete process.env.HUB_GITHUB_CHECKSUMS;else process.env.HUB_GITHUB_CHECKSUMS=previous;
  }
}));

test('platform build publishes a thin XML POM; attachment and checksums ignore loader tags',()=>fixture(async({build,a,main,extra,releases})=>{
  const firstBuild=await build('first');expect(firstBuild.routes.sort()).toEqual([main,extra].sort());
  const browse='public/browse/org.example/demo/1.0/index.html';
  const page=readFileSync(join(firstBuild.out,browse),'utf8');
  for(const path of [first+'.jar',first+'.pom',first+suffix]){
    expect(page).toContain(`href="/maven/${path}"`);
    for(const alg of ['sha1','sha256'])expect(page).toContain('<code>'+firstBuild.bytes(path+'.'+alg).toString().trim()+'</code>');
  }
  expect(page).not.toContain('cdn.modrinth.com');
  expect(firstBuild.has(first+'.module')).toBe(false);expect(firstBuild.has(first+'.jar')).toBe(false);
  expect(firstBuild.bytes(first+'.pom').toString()).toContain('<name>&lt;Demo &amp; Co&gt;</name>');
  expect(firstBuild.bytes(first+'.pom').toString()).toContain('<description>simple &amp; clear</description>');
  expect(firstBuild.bytes(first+suffix+'.sha256').toString().trim()).toBe(digest(a.variant));
  expect(firstBuild.bytes(first+'.pom.sha1').toString().trim()).toBe(digest(firstBuild.bytes(first+'.pom'),'sha1'));
  delete (releases.get('r1') as any).loaders;const again=await build('again');expect(again.routes.sort()).toEqual(firstBuild.routes);
  expect(again.choices).toEqual(firstBuild.choices);expect(again.bytes(first+suffix+'.sha256')).toEqual(firstBuild.bytes(first+suffix+'.sha256'));
}));
test('mixed build probes unindexed author paths, restores late attachment and never generates an author POM',()=>fixture(async({build,a,main,extra,hits,dir})=>{
  a.files.delete(metadataPath);a.files.delete(first+'.pom');const mixed=await build('mixed',[maven,mr]);
  expect(mixed.routes).toContain(author+first+'.jar');expect(mixed.routes).not.toContain(main);expect(mixed.routes).toContain(extra);
  expect(mixed.has(first+'.pom')).toBe(false);expect(mixed.bytes(first+'.module')).toEqual(a.files.get(first+'.module')!);
  const path=first+suffix;expect(a.hits).toContain('GET '+path);expect(a.hits.some(hit=>hit.startsWith('HEAD '))).toBe(false);a.files.set(path,a.main);
  const start=hits.length,restored=await build('restored',[mr,maven],mixed.choices);
  expect(restored.routes).toContain(author+path);expect(restored.choices[path]).toBe(JSON.stringify(['maven']));
  expect(hits.slice(start)).not.toContain('GET '+extra);expect(restored.bytes(path+'.sha256').toString().trim()).toBe(digest(a.main));
  a.failures.set(path,429);await expect(build('unknown',[maven,mr],mixed.choices)).rejects.toThrow();expect(existsSync(join(dir,'unknown'))).toBe(false);
}));
test('reactivated attachment names require fresh author evidence even after platform withdrawal',()=>fixture(async({a,build,extra,releases,hits,dir})=>{
  const path=first+suffix,sources=[maven,mr];const fromPlatform=await build('from-platform',sources);
  releases.get('r1')!.files.pop();const checkpoint=hits.length;
  const gone=await build('both-absent',sources,fromPlatform.choices);
  expect(gone.has(path+'.sha256')).toBe(false);expect(gone.choices[path]).toBeUndefined();
  expect(hits.slice(checkpoint)).toContain('GET '+author+path);expect(hits.slice(checkpoint)).not.toContain('GET '+extra);
  a.files.set(path,a.main);const restored=await build('restored',sources,fromPlatform.choices);
  expect(restored.routes).toContain(author+path);expect(restored.routes).not.toContain(extra);
  expect(restored.bytes(path+'.sha256').toString().trim()).toBe(digest(a.main));
  expect(restored.bytes(path+'.sha256')).not.toEqual(fromPlatform.bytes(path+'.sha256'));
  const again=await build('after-activation',sources,restored.choices);expect(again.routes).toContain(author+path);
  a.failures.set(path,503);await expect(build('unknown',sources,restored.choices)).rejects.toThrow('503');expect(existsSync(join(dir,'unknown'))).toBe(false);
}));
test('first eligible file wins over history and later duplicates each warn',()=>fixture(async({build,names,make,releases,main,extra})=>{
  const active=await build('active');
  for(const id of ['r2','r3']){
    const release=make(id);release.files.pop();releases.set(id,release);names.unshift(id);
  }
  const warnings:string[]=[],warn=console.warn;
  try{
    console.warn=(message:string)=>{warnings.push(message);};
    const site=await build('duplicates',[mr],active.choices);
    expect(site.routes.sort()).toEqual([releases.get('r3')!.files[0].url,extra].sort());
    expect(site.routes).not.toContain(main);expect(site.has(first+'.pom')).toBe(true);
    expect(warnings).toHaveLength(2);
    for(const [i,id] of ['r2','r1'].entries()){
      expect(warnings[i]).toContain(first+'.jar');expect(warnings[i]).toContain('r3');expect(warnings[i]).toContain(id);
    }
  }finally{console.warn=warn;}
}));

test('stale author checksums cannot hide a removed JAR or suppress duplicate warnings',()=>fixture(async({a,dir,build,hits,make,releases,names,main})=>{
  const path=first+'.jar',old=process.env.HUB_JAR_DIGEST_CACHE,warn=console.warn;
  const warnings:string[]=[];
  try{
    process.env.HUB_JAR_DIGEST_CACHE=join(dir,'cache.json');
    a.files.set(path+'.sha256',Buffer.from(digest(a.main)));
    await build('cold',[maven,mr]);
    a.files.delete(path);hits.length=0;
    const duplicate=make('r2');duplicate.files.pop();names.push('r2');releases.set('r2',duplicate);
    console.warn=message=>{warnings.push(String(message));};
    const site=await build('warm',[maven,mr]);
    expect(site.routes).toContain(main);expect(site.routes).not.toContain(author+path);
    expect(site.choices[path]).toContain('r1');
    expect(hits.filter(hit=>hit.includes(author+path))).toEqual(['GET '+author+path]);
    expect(warnings).toHaveLength(1);expect(warnings[0]).toContain(path);expect(warnings[0]).toContain('r2');
  }finally{
    console.warn=warn;
    if(old===undefined)delete process.env.HUB_JAR_DIGEST_CACHE;else process.env.HUB_JAR_DIGEST_CACHE=old;
  }
}));
test('applicable module facts are checked on platform fallback, never unselected byte claims',()=>fixture(async({a,build,releases,dir})=>{
  const release=releases.get('r1')!;release.files[0].hashes.sha1='0'.repeat(40);
  release.files[1].filename='demo-1.0-runtime.jar';a.files.delete(first+'-runtime.jar');
  const valid=await build('valid',[mr,maven]);expect(valid.routes).toContain(release.files[1].url);
  const module=JSON.parse(a.files.get(first+'.module')!.toString());module.variants[0].files[0].sha256='0'.repeat(64);a.files.set(first+'.module',Buffer.from(JSON.stringify(module)));
  await expect(build('bad',[mr,maven])).rejects.toThrow('Gradle sha256 mismatch');expect(existsSync(join(dir,'bad'))).toBe(false);
}));
test('bad size, declared digest, redirected body and selection-save failure leave no release',()=>fixture(async({build,special,main,releases,hits,dir})=>{
  const f=releases.get('r1')!.files[0],size=f.size;
  f.size++;await expect(build('bad-size')).rejects.toThrow('size mismatch');f.size=size;
  const sha=f.hashes.sha1;f.hashes.sha1='0'.repeat(40);await expect(build('bad-hash')).rejects.toThrow('sha1 mismatch');f.hashes.sha1=sha;
  special.set(main,()=>Response.redirect('https://forbidden.example/x.jar'));await expect(build('bad-url')).rejects.toThrow();special.clear();
  expect(hits.some(x=>x.includes('forbidden.example'))).toBe(false);await expect(build('bad-save',[mr],{},true)).rejects.toThrow();
  for(const name of ['bad-size','bad-hash','bad-url','bad-save'])expect(existsSync(join(dir,name))).toBe(false);
}));
test('skip unsafe platform versions, reject case-folded output collisions',()=>fixture(async({build,make,releases,names,dir})=>{
  for(const [id,v] of [['r2','../out'],['r3','CON']]){releases.set(id,make(id,v));names.push(id);}
  const valid=await build('safe');expect(valid.bytes(metadataPath).toString()).not.toMatch(/CON|\.\.\/out/);expect(valid.routes).toHaveLength(2);
  for(const [id,v] of [['r4','v2'],['r5','V2']]){releases.set(id,make(id,v));names.push(id);}
  await expect(build('case')).rejects.toThrow('Conflicting Maven directory');expect(existsSync(join(dir,'case'))).toBe(false);
}));
test('a valid release can be packed alongside a platform version too long for ustar',()=>fixture(async({build,make,releases,names,dir})=>{
  const long='long'+('x'.repeat(150));releases.set('rLong',make('rLong',long));names.push('rLong');
  const warnings:string[]=[],save=console.warn;let site:Awaited<ReturnType<typeof build>>;
  try{console.warn=(s:string)=>{warnings.push(s);};site=await build('site');}finally{console.warn=save;}
  expect(warnings.some(s=>s.includes('archive') && s.includes('rLong'))).toBe(true);
  const out=join(dir,'candidate');mkdirSync(out);packSite(site.out,out,{commit:'1'.repeat(40),tools:{bun:Bun.version,git:'test',packager:{source:'working-tree',sha256:'a'.repeat(64)}},input:{path:'projects.json',size:2,sha256:'b'.repeat(64)}});
  verifyCandidate(out);const entries=await new Bun.Archive(readFileSync(join(out,'hosting.tar'))).files();
  expect([...entries.keys()].some(p=>p.includes(long))).toBe(false);
  expect(await entries.get('public/maven/'+metadataPath)!.text()).toContain('<version>1.0</version>');
  expect(await entries.get('public/maven/'+first+'.pom')!.text()).toContain('<version>1.0</version>');
}));
test('thin metadata omits genuinely absent fields and rejects non-XML text',()=>{
  const base={version:'1.0',classifier:'',url:'',id:'',hashes:{}};
  const pom=(meta:object)=>thinPom('org.example','demo','1.0',{...base,...meta}).toString();
  expect(pom({})).not.toMatch(/<name>|<description>|dependencies|loaders/);expect(pom({name:'Name'})).toContain('<name>Name</name>');
  expect(pom({name:'Name'})).not.toContain('<description>');expect(()=>pom({description:'invalid\u0001'})).toThrow('Invalid XML');
});

test('multiple Maven roots keep the first duplicate and fill missing files from the next root',()=>fixture(async({build,authors})=>{
  const primary='https://first.example/repo/';
  const firstAuthor=authorFixture();firstAuthor.files.delete(first+'-runtime.jar');
  authors.set(primary,firstAuthor);
  const site=await build('two-roots',[{type:'maven',root:primary},maven]);
  expect(site.routes).toContain(primary+first+'.jar');
  expect(site.routes).not.toContain(author+first+'.jar');
  expect(site.routes).toContain(author+first+'-runtime.jar');
}));

test('strict builds exclude empty versions even when both roots list them',()=>fixture(async({a,authors,build,hits})=>{
  const root='https://second.example/repo/';authors.set(root,a);
  for(const key of a.files.keys())if(key!==metadataPath)a.files.delete(key);
  const site=await build('empty',[maven,{type:'maven',root}]);
  expect(site.has(metadataPath)).toBe(false);expect(site.routes).toEqual([]);
  expect(hits.filter(h=>h.includes('-sources.jar'))).toEqual([author,root].map(r=>'GET '+r+first+'-sources.jar'));
}));

test('failed platform GET reports its URL, HTTP status and upstream explanation',()=>fixture(async({build,special,main})=>{
  special.set(main,()=>new Response('<Message>Invalid source configuration provided.</Message>',{status:400,headers:{'Content-Type':'application/xml'}}));
  await expect(build('bad-upstream')).rejects.toThrow('Upstream GET '+main+' for '+first+'.jar returned HTTP 400:');
  await expect(build('upstream-detail')).rejects.toThrow('Invalid source configuration provided.');
}));

test('unavailable or corrupt sources warn and leave the main artifact downloadable',()=>fixture(async({build,main,releases,special})=>{
  const attachment=releases.get('r1')!.files[1];attachment.filename='demo-1.0-sources.jar';
  for(const [name,reply] of [['http',()=>new Response(null,{status:400})],['network',()=>{throw Error('timeout');}],['invalid',()=>new Response('bad jar')]] as const){
    special.set(attachment.url,reply);const site=await build(name);
    expect(site.routes).toEqual([main]);expect(site.choices[first+'-sources.jar']).toBeUndefined();
    for(const alg of ['sha1','sha256'])expect(site.has(first+'-sources.jar.'+alg)).toBe(false);
  }
}));

test('release skips broken main and non-source attachments independently',()=>fixture(async({build,special,main,extra})=>{
  special.set(main,()=>new Response(null,{status:503}));
  const partial=await build('broken-main',undefined,{},false,true);
  expect(partial.routes).toEqual([extra]);expect(partial.has(first+'.pom')).toBe(false);
  expect(partial.has(first+'.jar.sha256')).toBe(false);expect(partial.choices[first+'.jar']).toBeUndefined();
  special.set(extra,()=>new Response('broken'));
  await expect(build('no-files',undefined,{},false,true)).rejects.toThrow('No verified files');
  special.delete(main);
  const healthy=await build('broken-variant',undefined,{},false,true);
  expect(healthy.routes).toEqual([main]);expect(healthy.has(first+suffix+'.sha1')).toBe(false);
}));
