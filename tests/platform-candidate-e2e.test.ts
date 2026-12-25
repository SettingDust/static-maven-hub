import {afterAll,beforeAll,expect,test} from 'bun:test';
import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {cpSync,existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {attachment,author,base,cf,cfApi,cfFiles,cfJar,description,ga,hash,jars,mr,mrApi,mrVersions,name,pom,primary,recoveredAttachment,upstreams,type Settings} from './fixtures/platform-candidate/upstreams';

const site='demo-platform-fixture', preload=resolve(import.meta.dir,'fixtures/platform-candidate/preload.ts');
const manifests={mr:[mr],cf:[cf],mixed:[mr,author],dual:[mr,cf],author:[author]};
type Kind=keyof typeof manifests;
let tmp:string, repo:string, head:string;
const fakeKey=randomUUID(), env={...process.env,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:process.platform==='win32'?'NUL':'/dev/null',GIT_AUTHOR_DATE:'2026-01-01T00:00:00Z',GIT_COMMITTER_DATE:'2026-01-01T00:00:00Z'};
const git=(...args:string[])=>execFileSync('git',args,{cwd:repo,env});
const manifest=(kind:Kind)=>`registrations/${kind}.json`;
beforeAll(()=>{
  assert.ok(existsSync(preload));tmp=mkdtempSync(join(tmpdir(),'platform-candidate-'));repo=join(tmp,'repo');
  mkdirSync(join(repo,'registrations'),{recursive:true});cpSync(resolve(import.meta.dir,'../scripts'),join(repo,'scripts'),{recursive:true});
  for(const kind of Object.keys(manifests) as Kind[])writeFileSync(join(repo,manifest(kind)),JSON.stringify({version:2,projects:[{coordinate:'org.example:demo',sources:manifests[kind]}]})+'\n');
  git('init','--quiet');git('config','core.autocrlf','false');git('config','core.hooksPath',join(tmp,'no-hooks'));git('add','--','scripts','registrations');
  git('-c','user.name=Offline fixture','-c','user.email=fixture@example.invalid','commit','--quiet','-m','Pin candidate and registrations');
  head=git('rev-parse','HEAD').toString().trim();assert.equal(git('remote').length,0);
  // Poison the working-tree input; only the HEAD bytes may reach the generator.
  for(const kind of Object.keys(manifests) as Kind[])writeFileSync(join(repo,manifest(kind)),'not the committed registration');
},30_000);
afterAll(()=>{if(!tmp)return;if(process.env.HUB_KEEP_PLATFORM_E2E==='1')console.log('Retained offline platform fixtures:',tmp);else rmSync(tmp,{recursive:true,force:true});});

type Event={pid:number;boot?:string;url?:string;method?:string;safe?:boolean;known?:boolean};
function run(kind:Kind,s:Settings,previous?:{state:string;out:string},release='release-a'){
  const round=mkdtempSync(join(tmp,'round-')), out=join(round,'candidate'), state=previous?.state??join(round,'publisher');
  if(!previous)mkdirSync(state);
  const routes=join(round,'routes.json'), log=join(round,'events.jsonl');writeFileSync(routes,JSON.stringify(upstreams(s)));
  const config=join(round,'config');mkdirSync(config);
  writeFileSync(join(config,'.bunfig.toml'),`preload = [${JSON.stringify(preload.replaceAll('\\','/'))}]\n[install]\nauto = "disable"\n`);
  const childEnv={...env,XDG_CONFIG_HOME:config,HOME:config,USERPROFILE:config,BUN_OPTIONS:`--preload=${preload.replaceAll('\\','/')} --no-install`,HTTPS_PROXY:'http://127.0.0.1:1',HTTP_PROXY:'http://127.0.0.1:1',ALL_PROXY:'http://127.0.0.1:1',NO_PROXY:'',HUB_FIXTURE_ROUTES:routes,HUB_FIXTURE_LOG:log,CURSEFORGE_API_KEY:fakeKey,CURSEFORGE_DISTRIBUTION_APPROVED:'true'};
  execFileSync(process.execPath,['--no-install','-e','0'],{cwd:repo,env:childEnv});assert.ok(existsSync(log),'offline preload must boot before running the candidate CLI');
  const cli=(...args:string[])=>{
    const p=spawnSync(process.execPath,['run','scripts/candidate.ts',...args],{cwd:repo,env:childEnv,encoding:'utf8',timeout:90_000});
    if(p.error)throw p.error;
    const output=p.stdout+p.stderr;assert.ok(!output.includes(fakeKey),'credential appeared in CLI output');return {code:p.status,output};
  };
  const result=cli(manifest(kind),out,'--site',site,'--state-root',state,...(previous?['--active',release,'--previous',previous.out]:['--first']));
  const events:Event[]=existsSync(log)?readFileSync(log,'utf8').trim().split('\n').map(v=>JSON.parse(v)):[];
  assert.ok(events.some(e=>e.boot?.endsWith('candidate.ts')),`candidate preload missing: ${result.output}`);
  const requests=events.filter(e=>e.url), booted=new Set(events.filter(e=>e.boot?.endsWith('firebase-hosting.ts')).map(e=>e.pid));assert.ok(requests.length,`no generator requests: ${result.output}`);
  for(const e of requests){assert.ok(booted.has(e.pid));assert.ok(e.safe&&e.known,`unauthorized or unexpected request: ${e.method} ${e.url}`);}
  const hits=(url:string,method='GET')=>requests.filter(e=>e.url===url&&e.method===method).length;
  return {state,out,result,hits,cli,kind};
}
type Run=ReturnType<typeof run>;
type Redirect={regex:string;destination:string;type:number};
async function unpack(r:Run){
  assert.equal(r.result.code,0,r.result.output);const verify=r.cli('verify',r.out);assert.equal(verify.code,0,verify.output);
  const tar=readFileSync(join(r.out,'hosting.tar')), m=JSON.parse(readFileSync(join(r.out,'candidate.json'),'utf8'));
  expect(m.commit).toBe(head);expect(m.input.sha256).toBe(hash('sha256',git('show',`HEAD:${manifest(r.kind)}`)));
  expect(m.tools.packager).toEqual({source:'HEAD',sha256:hash('sha256',git('show','HEAD:scripts/candidate.ts'))});expect(m.archive.sha256).toBe(hash('sha256',tar));
  for(const f of readdirSync(r.out))assert.ok(!readFileSync(join(r.out,f)).includes(fakeKey),'credential in candidate');
  const files=await new Bun.Archive(tar).files(), paths=[...files.keys()];expect(paths.filter(p=>p.endsWith('.jar')||/(?:selections|activation)\.json$/.test(p))).toEqual([]);
  for(const b of jars.values())assert.ok(!tar.includes(b),'archive contains fixture JAR bytes');
  const cfg=JSON.parse(await files.get('firebase.json')!.text()).hosting;
  const text=(suffix:string)=>files.get(`public/maven/${base}${suffix}`)?.text();
  const redirects:Redirect[]=cfg.redirects??[];
  if(process.env.HUB_KEEP_PLATFORM_E2E==='1')console.log(`${r.kind}: ${r.out} | HEAD ${head} | tar sha256 ${m.archive.sha256}`);
  return {files,text,redirects,tarHash:m.archive.sha256};
}
type Package=Awaited<ReturnType<typeof unpack>>;

// Share verified first-build artifacts only. Activation records belong to each scenario.
type BaselineKind='mr'|'mixed';
const baselines:Partial<Record<BaselineKind,ReturnType<typeof buildBaseline>>>={};
async function baseline(kind:BaselineKind){
  const {r,p}=await (baselines[kind]??=buildBaseline(kind));
  return {r:{...r,state:mkdtempSync(join(tmp,'publisher-'))},p};
}
async function buildBaseline(kind:BaselineKind){
  const r=run(kind,{});
  return {r,p:await unpack(r)};
}

async function routes(p:Package,expected:Record<string,string>){
  expect(p.redirects.length).toBe(Object.keys(expected).length);
  // Exercise only loopback HTTP. The first hop reads the archive rules and static
  // entries; the controlled origin records the method of each explicit follow.
  const seen:string[]=[], origin=Bun.serve({hostname:'127.0.0.1',port:0,fetch(req){
    const u=new URL(req.url).searchParams.get('url')??'', bytes=jars.get(u);seen.push(`${req.method} ${u}`);
    return new Response(req.method==='HEAD'?null:bytes,{status:bytes?200:404});
  }}), host=Bun.serve({hostname:'127.0.0.1',port:0,fetch(req){
    const path=new URL(req.url).pathname, rule=p.redirects.find(r=>new RegExp(r.regex).test(path));
    if(rule)return new Response(null,{status:rule.type,headers:{location:rule.destination}});
    const file=p.files.get('public'+path);return new Response(req.method==='HEAD'?null:file,{status:file?200:404});
  }});
  try {
  if(!Object.hasOwn(expected,'.jar'))for(const method of ['GET','HEAD']){
    const miss=await fetch(new URL('/maven/'+base+'.jar',host.url),{method,redirect:'manual'});expect(miss.status).toBe(404);expect(miss.headers.get('location')).toBeNull();await miss.body?.cancel();
  }
  for(const [suffix,url] of Object.entries(expected)){
    const path='/maven/'+base+suffix, matches=p.redirects.filter(r=>new RegExp(r.regex).test(path));expect(matches.length).toBe(1);const [r]=matches;
    expect(r.regex).toBe('^'+path.replace(/[.+]/g,'\\$&')+'$');expect(r.destination).toBe(url);expect(r.type).toBe(302);
    for(const alg of ['sha1','sha256'])expect((await p.text(suffix+'.'+alg))?.trim()).toBe(hash(alg,jars.get(url)!));
    for(const method of ['GET','HEAD']){
      const first=await fetch(new URL(path,host.url),{method,redirect:'manual'});expect(first.status).toBe(302);expect(first.headers.get('location')).toBe(url);expect((await first.arrayBuffer()).byteLength).toBe(0);
      const local=new URL(origin.url);local.searchParams.set('url',first.headers.get('location')!);
      const at=seen.length, final=await fetch(local,{method});expect(seen.slice(at)).toEqual([`${method} ${url}`]);expect(final.status).toBe(200);
      const bytes=Buffer.from(await final.arrayBuffer());if(method==='HEAD')expect(bytes.length).toBe(0);else expect(bytes).toEqual(jars.get(url)!);
    }
    const sum=await fetch(new URL(path+'.sha256',host.url));expect(sum.status).toBe(200);expect((await sum.text()).trim()).toBe(hash('sha256',jars.get(url)!));
  }
  } finally {await host.stop(true);await origin.stop(true);}
}
async function thin(p:Package,optional:Record<string,string>){
  // The fixture uses Python's standard XML parser, not a comparison of serialized text.
  const xml=await p.text('.pom');assert.ok(xml);
  const parse=`import sys,json,xml.etree.ElementTree as E\nr=E.fromstring(sys.stdin.buffer.read()); tag=lambda e:e.tag.split('}')[-1]\nassert tag(r)=='project' and all(len(e)==0 for e in r)\nv={tag(e):e.text for e in r};assert len(v)==len(r);print(json.dumps(v))`;
  const fields=JSON.parse(execFileSync('python',['-I','-c',parse],{input:xml,encoding:'utf8'}));
  expect(fields).toEqual({modelVersion:'4.0.0',groupId:'org.example',artifactId:'demo',version:'1.0',...optional});expect(await p.text('.module')).toBeUndefined();
}

test('pure MR: HEAD provenance, exact redirects, thin POM round-trip and loader-independent classifier',async()=>{
  const expected={'.jar':primary,'-debug-symbols.jar':attachment}, {r,p}=await baseline('mr');
  expect(r.hits(mrApi)).toBeGreaterThan(0);expect(r.hits(mrVersions)).toBeGreaterThan(0);await routes(p,expected);await thin(p,{name,description});
  const labels=await unpack(run('mr',{noLabels:true}));expect(labels.tarHash).toBe(p.tarHash);
  for(const fields of ['name','none'] as const){const variant=await unpack(run('mr',{fields}));await thin(variant,fields==='name'?{name}:{});}
},240_000);
test('pure CF: official URL only; refused, unknown and absent download URL leave no route or source request',async()=>{
  const r=run('cf',{}), p=await unpack(r);await routes(p,{'.jar':cfJar});await thin(p,{name,description});expect(r.hits(cfFiles)).toBeGreaterThan(0);
  for(const opts of [{permission:false},{permission:'unknown'},{missingUrl:true}] as const){
    const denied=run('cf',opts), empty=await unpack(denied);expect(denied.hits(cfApi)).toBeGreaterThan(0);expect(denied.hits(cfJar)).toBe(0);expect(denied.hits(cfJar,'HEAD')).toBe(0);
    await routes(empty,{});expect([...empty.files.keys()].filter(x=>x.startsWith('public/maven/'+ga+'/'))).toEqual([]);
  }
},240_000);
test('mixed registration: author descriptors remain original, eligible author files return, absent POM is not synthesized',async()=>{
  const {p}=await baseline('mixed');await routes(p,{'.jar':primary,'-debug-symbols.jar':attachment});expect(await p.text('.pom')).toBe(pom);
  const recovered=await unpack(run('mixed',{authorMain:true}));await routes(recovered,{'.jar':author.root+base+'.jar','-debug-symbols.jar':attachment});expect(await recovered.text('.pom')).toBe(pom);
  const missing=await unpack(run('mixed',{noPom:true}));expect(await missing.text('.pom')).toBeUndefined();await routes(missing,{'.jar':primary,'-debug-symbols.jar':attachment});
},180_000);
test('removing all platform registrations validates the active release but drops its choices',async()=>{
  const {r:prev,p}=await baseline('mr');
  const previousSelections=readFileSync(join(prev.out,'selections.json'));
  expect(Object.keys(JSON.parse(previousSelections.toString()).choices).length).toBeGreaterThan(0);
  const activation=join(prev.state,site+'.activation.json');
  writeFileSync(activation,JSON.stringify({version:1,site,release:'release-a',archiveSha256:p.tarHash,selectionsSha256:hash('sha256',previousSelections)}));
  const next=run('author',{authorMain:true},prev);await unpack(next);
  expect(JSON.parse(readFileSync(join(next.out,'selections.json'),'utf8')).choices).toEqual({});
  const old=join(tmp,'legacy-author-candidate');
  const legacy=next.cli(manifest('author'),old);assert.equal(legacy.code,0,legacy.output);
  expect(JSON.parse(readFileSync(join(old,'candidate.json'),'utf8')).version).toBe(1);
  const invalid=join(tmp,'invalid-active');
  const stale=next.cli(manifest('author'),invalid,'--site',site,'--state-root',prev.state,'--active','wrong-release','--previous',prev.out);
  expect(stale.code).not.toBe(0);expect(existsSync(invalid)).toBe(false);
},180_000);
test('digest disagreement, unread CF page and temporary author failure cannot deliver a partial package',()=>{
  for(const [kind,s,hit,method] of [['mr',{badHash:true},primary,'GET'],['cf',{cfNextFailure:true},cfApi+'/files?index=1&pageSize=50','GET'],['mixed',{authorStatus:503},author.root+base+'.jar','GET'],['mixed',{authorStatus:429},author.root+base+'.jar','GET']] as const){
    const r=run(kind,s);expect(r.hits(hit,method)).toBeGreaterThan(0);assert.notEqual(r.result.code,0);expect(existsSync(r.out)).toBe(false);
  }
},240_000);
test('separate real CLI processes: current candidate order wins over activation history; revocation removes A',async()=>{
  const a=run('dual',{mrEmpty:true}), pa=await unpack(a);await routes(pa,{'.jar':cfJar});expect(readdirSync(a.state)).toEqual([]);
  const activation=join(a.state,site+'.activation.json'), record=JSON.stringify({version:1,site,release:'release-a',archiveSha256:pa.tarHash,selectionsSha256:hash('sha256',readFileSync(join(a.out,'selections.json')))});
  writeFileSync(activation,record);
  const stale=run('dual',{mrEmpty:true,badCF:true},a);expect(stale.hits(cfJar)).toBeGreaterThan(0);assert.notEqual(stale.result.code,0);expect(existsSync(stale.out)).toBe(false);
  const b=await unpack(run('dual',{permission:false},a));await routes(b,{'.jar':primary,'-debug-symbols.jar':attachment});
  const c=await unpack(run('dual',{},a));await routes(c,{'.jar':primary,'-debug-symbols.jar':attachment});
  const revoked=await unpack(run('dual',{mrEmpty:true,permission:false},a));await routes(revoked,{});expect(readFileSync(activation,'utf8')).toBe(record);
},240_000);
test('after B activates a restored author attachment, C probes the author again without a current platform listing',async()=>{
  function activate(r:Run,p:Package,release:string){
    writeFileSync(join(r.state,site+'.activation.json'),JSON.stringify({version:1,site,release,archiveSha256:p.tarHash,selectionsSha256:hash('sha256',readFileSync(join(r.out,'selections.json')))}));
  }
  const {r:a,p:pa}=await baseline('mixed');await routes(pa,{'.jar':primary,'-debug-symbols.jar':attachment});activate(a,pa,'release-a');
  const expected={'.jar':primary,'-debug-symbols.jar':recoveredAttachment};
  const b=run('mixed',{restoredAttachment:true},a), pb=await unpack(b);await routes(pb,expected);expect(b.hits(recoveredAttachment)).toBeGreaterThan(0);activate(b,pb,'release-b');
  const c=run('mixed',{restoredAttachment:true},b,'release-b');await routes(await unpack(c),expected);expect(c.hits(recoveredAttachment)).toBeGreaterThan(0);
},180_000);
