// bun run scripts/firebase-smoke.ts [--clients]; no Firebase login or deployment.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {generateHosting} from './firebase-hosting';
import {verifyClients} from './firebase-clients';
import {authorFixture,projectManifest,first,next,metadataPath} from '../tests/fixtures/static-author';

const site = 'http://127.0.0.1:5000', repo = site+'/maven/';
const ga = 'org/example/demo/1.0/demo-1.0';
const redirects = new Set([301,302,303,307,308]);
const delay = (ms:number) => new Promise<void>(r => setTimeout(r,ms));
const sha = (algo:string, data:Uint8Array) => createHash(algo).update(data).digest('hex');
const noStore = (r:Response) => (r.headers.get('cache-control')||'').toLowerCase().split(',').some(d=>d.trim()==='no-store');
function checkRedirectCache(r:Response) {
  if (noStore(r)) return;
  // Without explicit freshness a temporary redirect is not heuristically
  // cacheable. Do not accept a permanent or explicitly fresh redirect here.
  assert.ok([302,303,307].includes(r.status) && !r.headers.has('cache-control') && !r.headers.has('expires'),`Reusable redirect: ${r.url}`);
}

// emulators:exec waits for Hosting readiness and handles graceful teardown on
// Windows too. This little handshake keeps the *same* probe process, origin,
// URLs and HTTP client alive across the two separately generated releases.
async function lease(dir:string) {
  writeFileSync(join(dir,'ready'),'');
  for (const end=Date.now()+600_000; Date.now()<end; await delay(100)) {
    if (existsSync(join(dir,'done'))) return;
  }
  throw Error('Emulator probe timed out');
}
async function withHosting(dir:string,tmp:string,probe:()=>Promise<void>) {
  const cli = process.env.FIREBASE_BIN || Bun.which('firebase');
  assert.ok(cli,'Install the Firebase CLI or set FIREBASE_BIN');
  const env = {...process.env, XDG_CONFIG_HOME:tmp, APPDATA:tmp, CI:'1', SMOKE_LEASE_DIR:dir};
  for (const key of ['FIREBASE_TOKEN','GOOGLE_APPLICATION_CREDENTIALS','FIREBASE_CONFIG']) delete (env as NodeJS.ProcessEnv)[key];
  const cmd = `"${process.execPath}" run "${import.meta.path}" --lease`;
  const proc = spawn(cli,['emulators:exec','--only','hosting','--project','demo-static-maven-hub',cmd],{cwd:dir,env,stdio:'inherit'});
  const closed = new Promise<number|null>((resolve,reject)=>{proc.once('error',reject);proc.once('close',resolve)});
  // Await either the ready marker or early CLI failure, not another process
  // which happened to have the expected TCP port open already.
  let waiting = true;
  try {
    await Promise.race([closed.then(code=>{throw Error(`Hosting CLI exited before readiness (${code})`)}), (async()=>{
      for (const end=Date.now()+90_000; waiting && Date.now()<end; await delay(100)) if (existsSync(join(dir,'ready'))) return;
      if (waiting) throw Error('Hosting CLI readiness timeout');
    })()]);
    waiting = false;
    await probe();
  } finally {
    waiting = false;
    writeFileSync(join(dir,'done'),'');
    const code = await closed;
    if (code !== 0) {
      const log = Bun.file(join(dir,'firebase-debug.log'));
      if (await log.exists()) console.error((await log.text()).split('\n').filter(l=> /Error:|Cannot find module| at .*superstatic/.test(l)).slice(-10).join('\n'));
      throw Error(`Hosting emulator failed (${code})`);
    }
  }
}

// A valid empty ZIP archive with a distinct ASCII archive comment, without
// depending on the system jar tool for the basic HTTP-only smoke.
function jar(comment:string) {
  const eocd = Buffer.alloc(22); eocd.writeUInt32LE(0x06054b50); eocd.writeUInt16LE(comment.length,20);
  return Buffer.concat([eocd,Buffer.from(comment)]);
}
async function smoke(tmp:string,clients:boolean) {
  const key = join(tmp,'key.pem'), cert = join(tmp,'cert.pem');
  const ssl = process.env.OPENSSL_BIN || Bun.which('openssl'); assert.ok(ssl,'Install OpenSSL or set OPENSSL_BIN');
  assert.equal(Bun.spawnSync([ssl,'req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=localhost','-addext','subjectAltName=IP:127.0.0.1','-keyout',key,'-out',cert],{stdout:'ignore',stderr:'inherit'}).exitCode,0);
  const ca = readFileSync(cert,'utf8');
  const request = (url:RequestInfo|URL, opts:RequestInit={}) => fetch(url,{...opts,tls:{ca}});
  const main = jar('main'), variant = jar('sources');
  const files = [
    {ext:'.jar', target:'author-main.jar', bytes:main},
    {ext:'-sources.jar', target:'release-sources.jar', bytes:variant},
    {ext:'.pom', target:'descriptor.pom', bytes:Buffer.from('<?xml version="1.0" encoding="UTF-8"?>\r\n<project><modelVersion>4.0.0</modelVersion><groupId>org.example</groupId><artifactId>demo</artifactId><version>1.0</version><!-- do_not_remove: published-with-gradle-metadata --></project>\r\n')},
    {ext:'.module', target:'descriptor.module', bytes:Buffer.from(JSON.stringify({formatVersion:'1.1',component:{group:'org.example',module:'demo',version:'1.0'},variants:[{name:'runtimeElements',attributes:{'org.gradle.usage':'java-runtime'},files:[{name:'demo-1.0-sources.jar',url:'demo-1.0-sources.jar',size:variant.length,sha256:sha('sha256',variant)}]}]},null,2)+'\r\n')},
  ];
  const hits:string[]=[];
  const origin = Bun.serve({hostname:'127.0.0.1',port:0,tls:{key:Bun.file(key),cert:Bun.file(cert)},fetch(req){
    const path = new URL(req.url).pathname; hits.push(req.method+' '+path);
    if (req.headers.has('authorization')) return new Response(null,{status:403});
    // Cover an author-declared checksum as well as missing source algorithms.
    if (path==='/approved/author-main.jar.sha1') return new Response(sha('sha1',main)+'\n');
    const f = files.find(f=>'/approved/'+f.target===path);
    return f ? new Response(req.method==='HEAD'?null:f.bytes,{headers:{'content-length':String(f.bytes.length),'content-type':f.ext.endsWith('.jar')?'application/java-archive':f.ext==='.pom'?'application/xml':'application/json'}}):new Response(null,{status:404});
  }});
  const root = new URL('/approved/',origin.url).href;
  const manifest = join(tmp,'manifest.json');
  const rows = files.map(f=>({path:ga+f.ext,url:root+f.target}));
  const save = (entries:typeof rows) => writeFileSync(manifest,JSON.stringify({version:1,approvedRoots:[root],files:entries}));
  const build = (dir:string) => generateHosting(manifest,join(tmp,dir),request as typeof fetch);
  async function absent(url:string,method:string) {
    const res=await request(url,{method,redirect:'manual'});
    assert.equal(res.status,404,method+' '+url); assert.equal(res.headers.get('location'),null,url);
    if (url.startsWith(repo)) assert.ok(noStore(res),`404 without no-store: ${url}`);
    if (method==='HEAD') assert.equal((await res.arrayBuffer()).byteLength,0); else await res.body?.cancel();
  }
  async function enabled(label:string) {
    for (const f of files) {
      const url=repo+ga+f.ext, source=root+f.target;
      for (const method of ['GET','HEAD']) {
        const at=hits.length;
        const res=await request(url,{method,redirect:'manual'});
        const direct=Buffer.from(await res.arrayBuffer());
        assert.deepEqual(hits.slice(at),[], 'Hosting contacted origin before client redirect');
        if (f.ext.endsWith('.jar')) {
          if(label==='published') console.log(`${method} ${url} redirect Cache-Control=${res.headers.get('cache-control') ?? '(absent)'}`);
          assert.ok(redirects.has(res.status),`${method} ${url}: ${res.status}`); assert.equal(res.headers.get('location'),source);
          checkRedirectCache(res);
          if(method==='HEAD') assert.equal(direct.length,0);
          const end=await request(url,{method}), bytes=Buffer.from(await end.arrayBuffer());
          assert.equal(end.status,200); assert.equal(end.url,source);
          assert.deepEqual(bytes,method==='GET'?f.bytes:Buffer.alloc(0));
          assert.deepEqual(hits.slice(at),[`${method} /approved/${f.target}`]);
          console.log(`${label} ${method} ${url} -> ${res.status} ${source} -> 200; origin hits=1; bytes=${bytes.length}`);
        } else {
          if(label==='published') console.log(`${method} ${url} descriptor Cache-Control=${res.headers.get('cache-control') ?? '(absent)'}`);
          assert.equal(res.status,200); assert.equal(res.headers.get('location'),null);
          assert.ok(noStore(res),`Descriptor without no-store: ${url}`);
          assert.deepEqual(direct,method==='GET'?f.bytes:Buffer.alloc(0));
        }
      }
      for (const algo of ['sha1','sha256']) {
        const sum=await request(url+'.'+algo,{redirect:'manual'}); assert.equal(sum.status,200); assert.equal((await sum.text()).trim(),sha(algo,f.bytes));
        assert.ok(noStore(sum),`Checksum without no-store: ${url}.${algo}`);
        if(label==='published') console.log(`GET ${url}.${algo} sidecar Cache-Control=${sum.headers.get('cache-control') ?? '(absent)'}`);
      }
    }
  }
  try {
    save(rows); const active=await build('enabled');
    let disabled:string;
    await withHosting(active,tmp,async()=>{
      const n=hits.length;
      for (const path of ['/admin/mappings','/.env','/hub.sqlite','/firebase.json','/manifest.json','/key.pem','/src/main.ts','/maven/'+ga+'-unknown.jar']) await absent(site+path,'GET');
      for (const method of ['POST','PATCH']) {
        const res = await request(site+'/admin/mappings',{method,redirect:'manual'});
        assert.ok([404,405].includes(res.status)); assert.equal(res.headers.get('location'),null); await res.body?.cancel();
      }
      assert.equal(hits.length,n); await enabled('published');
      if(clients) await verifyClients(repo,cert,tmp,main,variant);
      // Make a legal manifest with an actual missing upstream file: generation
      // fails after attempting a read, not just because an output dir existed.
      save([...rows,{path:ga+'-missing.jar',url:root+'missing.jar'}]);
      const at=hits.length;
      await assert.rejects(build('failed')); assert.ok(!existsSync(join(tmp,'failed')));
      assert.ok(hits.slice(at).includes('GET /approved/missing.jar'),'failure must exercise an actual missing origin object');
      await enabled('failed candidate not applied');
      save([]); disabled=await build('disabled');
      await enabled('removal generated but not applied');
    });
    await withHosting(disabled!,tmp,async()=>{
      const n=hits.length;
      for(const f of files) for(const suffix of ['','.sha1','.sha256']) for(const method of ['GET','HEAD']) await absent(repo+ga+f.ext+suffix,method);
      assert.equal(hits.length,n);
      console.log('Removal active: same URLs, GET/HEAD on both JARs, descriptors and checksums = 404; no Location; zero origin hits.');
    });
  } finally {await origin.stop(true)}
  await projectSmoke(tmp,key,cert,request as typeof fetch,clients);
}

async function projectSmoke(tmp:string,key:string,cert:string,request:typeof fetch,clients:boolean) {
  const a=authorFixture(), origin=Bun.serve({hostname:'127.0.0.1',port:0,tls:{key:Bun.file(key),cert:Bun.file(cert)},fetch(req){
    const path=new URL(req.url).pathname; assert.ok(path.startsWith('/approved/')); assert.ok(!req.headers.has('authorization'));
    return a.reply(path.slice('/approved/'.length),req.method);
  }});
  const root=new URL('/approved/',origin.url).href, manifest=join(tmp,'projects.json');
  const registration=Buffer.from(JSON.stringify(projectManifest(root))+'\n');writeFileSync(manifest,registration);
  const build=async(name:string)=>{assert.deepEqual(readFileSync(manifest),registration);return generateHosting(manifest,join(tmp,name),request)};
  function publishedIndex(pack:string,versions:string[]){const bytes=readFileSync(join(pack,'public/maven',metadataPath));assert.deepEqual(Array.from(bytes.toString().matchAll(/<version>([^<]+)<\/version>/g),m=>m[1]),versions);return {path:metadataPath,bytes};}
  const paths=async(list:{path:string,bytes:Buffer}[])=>{
    for(const f of list)for(const method of ['GET','HEAD']){
      const url=repo+f.path, at=a.hits.length, r=await request(url,{method,redirect:'manual'});
      assert.equal(a.hits.length,at);
      if(f.path.endsWith('.jar')){assert.equal(r.status,302);assert.equal(r.headers.get('location'),root+f.path);checkRedirectCache(r);await r.body?.cancel();
        const end=await request(url,{method});assert.equal(end.status,200);assert.equal(end.url,root+f.path);assert.deepEqual(Buffer.from(await end.arrayBuffer()),method==='GET'?f.bytes:Buffer.alloc(0));assert.deepEqual(a.hits.slice(at),[method+' '+f.path]);
      }else{assert.equal(r.status,200);assert.ok(noStore(r));assert.deepEqual(Buffer.from(await r.arrayBuffer()),method==='GET'?f.bytes:Buffer.alloc(0));}
    }
  };
  const missing=async(path:string)=>{for(const method of ['GET','HEAD']){const at=a.hits.length,r=await request(repo+path,{method,redirect:'manual'});assert.equal(r.status,404,path);assert.equal(r.headers.get('location'),null);assert.ok(noStore(r));await r.body?.cancel();assert.equal(a.hits.length,at);}};
  try {
    const active=await build('project-first'), oldIndex=publishedIndex(active,['1.0']);let grown='';
    await withHosting(active,tmp,async()=>{
      await paths([...a.entries,oldIndex]);for(const {path} of a.growth)await missing(path);
      a.grow(); grown=await build('project-grown');
      await paths([...a.entries,oldIndex]);for(const {path} of a.growth)await missing(path);await missing(first+'-unknown.jar');
      console.log('Same project registration: new candidate built; active metadata unchanged, next version and late attachment still 404.');
    });
    await withHosting(grown,tmp,async()=>{
      await paths([...a.entries,...a.growth,publishedIndex(grown,['1.0','2.0'])]);await missing(first+'-unknown.jar');
      if(clients)await verifyClients(repo,cert,tmp,a.main,a.variant,{next:a.files.get(next+'.jar')!,sources:a.files.get(first+'-sources.jar')!});
      const late=first+'-sources.jar',fail='project-rate-limited';const from=a.hits.length;a.failures.set(late,429);
      await assert.rejects(build(fail));assert.ok(a.hits.slice(from).includes('HEAD '+late));assert.ok(!existsSync(join(tmp,fail)));
      // Origin is still rate limiting: the *Hosting URL* must continue redirecting.
      for(const method of ['GET','HEAD']){const at=a.hits.length,r=await request(repo+late,{method,redirect:'manual'});assert.equal(r.status,302);assert.equal(r.headers.get('location'),root+late);await r.body?.cancel();assert.equal(a.hits.length,at);}
      a.failures.delete(late); await paths(a.growth);
      console.log('V2 active: new version + old sources reachable, unapproved JAR absent; 429 aborted candidate, same old URL still redirects and resolves after origin recovery.');
    });
    assert.deepEqual(readFileSync(manifest),registration);
  } finally {await origin.stop(true)}
}

if (import.meta.main) {
  if(Bun.argv[2]==='--lease') await lease(process.env.SMOKE_LEASE_DIR!);
  else {
    assert.ok(Bun.argv.length===2 || (Bun.argv.length===3 && Bun.argv[2]==='--clients'),'Usage: bun run scripts/firebase-smoke.ts [--clients]');
    const tmp=mkdtempSync(join(tmpdir(),'hub-static-smoke-'));
    try { await smoke(tmp,Bun.argv.includes('--clients')); }
    finally {rmSync(tmp,{recursive:true,force:true});}
  }
}
