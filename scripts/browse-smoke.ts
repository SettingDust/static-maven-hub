// bun run scripts/browse-smoke.ts [--clients]. Local demo emulator only.
import assert from 'node:assert/strict';
import {cpSync,existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {authorFixture,first,next,metadataPath,projectManifest} from '../tests/fixtures/static-author';
import {withHosting} from './firebase-smoke';
import {pastedClients} from './browse-clients';

assert.ok(Bun.argv.slice(2).every(arg=>arg==='--clients'));
const tmp=mkdtempSync(join(tmpdir(),'browse-run-')), evidence=mkdtempSync(join(tmpdir(),'browse-evidence-'));
console.log('Evidence:',evidence);
const cert=join(tmp,'cert.pem'),key=join(tmp,'key.pem');
async function run(args:string[],env=process.env,ok=true){const p=Bun.spawn(args,{env,stdout:'inherit',stderr:'inherit'});assert.equal(await p.exited===0,ok,args.join(' '));}
const ssl=process.env.OPENSSL_BIN||Bun.which('openssl')||(process.platform==='win32'&&['C:/Program Files/Git/usr/bin/openssl.exe','D:/Applications/Scoop/apps/git/current/usr/bin/openssl.exe'].find(existsSync));assert.ok(ssl,'Set OPENSSL_BIN');
await run([ssl,'req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=localhost','-addext','subjectAltName=IP:127.0.0.1','-keyout',key,'-out',cert]);
const a=authorFixture(), initialIndex=a.files.get(metadataPath)!;a.grow();
const other='org/other/demo/', otherPom=other+'1.0/demo-1.0.pom';
a.files.set(other+'maven-metadata.xml',Buffer.from(initialIndex.toString().replaceAll('org.example','org.other')));
a.files.set(otherPom,Buffer.from(a.files.get(first+'.pom')!.toString().replaceAll('org.example','org.other').replace(/<!--.*?-->/,'')));
a.files.set(other+'1.0/demo-1.0.jar',a.main);
const origin=Bun.serve({hostname:'127.0.0.1',port:0,tls:{key:Bun.file(key),cert:Bun.file(cert)},fetch(r){const path=new URL(r.url).pathname;assert.ok(path.startsWith('/approved/'));assert.ok(!r.headers.has('authorization'));return a.reply(path.slice('/approved/'.length),r.method);}});
const root=new URL('/approved/',origin.url).href, manifest=projectManifest(root);manifest.projects.push({coordinate:'org.other:demo',sources:[{type:'maven',root}]});
const special='org/special/index.html/index.html/index.html-index.html-sources.jar';
const mapped={version:1,approvedRoots:[root],files:[{path:special,url:root+first+'-sources.jar'},{path:next+'.jar',url:root+next+'.jar'}]};
const file=join(tmp,'manifest.json'),site='http://127.0.0.1:5000',h=(s:string)=>Buffer.from(s).toString('hex');
const project=`/browse/g-${h('org.example')}/a-${h('demo')}/`,link=(v:string)=>`${project}v-${h(v)}/`;
async function build(label:string,m:unknown,ok=true){writeFileSync(file,JSON.stringify(m));const dest=join(tmp,label);await run([process.execPath,'run',join(import.meta.dir,'firebase-hosting.ts'),file,dest],{...process.env,NODE_EXTRA_CA_CERTS:cert},ok);assert.equal(existsSync(dest),ok);return dest;}
const browser=async(mode:string)=>run(['node',join(import.meta.dir,'browse-browser.mjs'),evidence,mode]);
const switches:{method:string,path:string,status:number,location:string|null}[]=[];
async function probe(path:string,status:number){for(const method of ['GET','HEAD']){const r=await fetch(site+path,{method,redirect:'manual'});assert.equal(r.status,status,method+' '+path);const location=r.headers.get('location');if(status===302)assert.equal(location,root+path.slice('/maven/'.length));else assert.equal(location,null);switches.push({method,path,status,location});await r.body?.cancel();}}
try{
  const active=await build('active',manifest);cpSync(active,join(evidence,'candidate'),{recursive:true});
  const v1=await build('mapped',mapped);await withHosting(v1,tmp,async()=>{await browser('attachment');});
  const grownIndex=a.files.get(metadataPath)!;a.files.set(metadataPath,initialIndex);
  const approvedRollback=await build('approved-older',projectManifest(root));a.files.set(metadataPath,grownIndex);
  let partial='';
  await withHosting(active,tmp,async()=>{
    await browser('active');if(Bun.argv.includes('--clients'))await pastedClients(tmp,cert,JSON.parse(readFileSync(join(evidence,'clipboard.json'),'utf8')),a.files.get(next+'.jar')!,evidence,a.hits);
    const start=a.hits.length;a.failures.set(first+'-sources.jar',429);await build('failed',manifest,false);assert.ok(a.hits.slice(start).includes('HEAD '+first+'-sources.jar'));a.failures.clear();
    await probe(link('2.0'),200);await probe('/maven/'+next+'.jar',302);
    a.files.set(metadataPath,initialIndex);partial=await build('partial',manifest);await probe(link('2.0'),200);
  });
  const partialChecks=async()=>{const n=a.hits.length;await probe(link('2.0'),404);await probe('/maven/'+next+'.jar',404);await probe(link('1.0'),200);await probe('/maven/'+first+'.jar',302);assert.equal(a.hits.length,n);};
  await withHosting(partial,tmp,partialChecks);
  // Older, still-approved package has just org.example:demo:1.0, never 2.0.
  await withHosting(approvedRollback,tmp,async()=>{await partialChecks();await probe('/maven/'+otherPom,404);});
  const empty=await build('empty',{...mapped,files:[]});await withHosting(empty,tmp,async()=>{const n=a.hits.length;await probe(link('1.0'),404);await probe('/maven/'+first+'.jar',404);const r=await fetch(site);assert.equal(r.status,200);const html=await r.text();assert.ok(!html.includes('href="/browse/'));assert.match(html,/暂无已发布项目/);assert.equal(a.hits.length,n);});
  writeFileSync(join(evidence,'result.json'),JSON.stringify({passed:true,clients:Bun.argv.includes('--clients'),switches},null,2));
  console.log('PASS. Evidence:',evidence);
}finally{writeFileSync(join(evidence,'author-hits.json'),JSON.stringify(a.hits,null,2));await origin.stop(true);rmSync(tmp,{recursive:true,force:true});}
