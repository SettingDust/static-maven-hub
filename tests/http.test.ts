import {expect,test} from 'bun:test';
import {mkdtempSync,rmSync,readFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {Store} from '../src/store';
import {handler,approval} from '../src/main';

test('register via HTTP, reopen SQLite, then fetch descriptor and follow JAR redirect to TLS origin',async()=>{
  const tmp=mkdtempSync(join(tmpdir(),'hub-e2e-'));
  const key=join(tmp,'key.pem'),cert=join(tmp,'cert.pem');
  const openssl=process.env.OPENSSL_BIN||Bun.which('openssl')||'C:/Program Files/Git/usr/bin/openssl.exe';
  let db:Store|undefined,hub:ReturnType<typeof Bun.serve>|undefined,origin:ReturnType<typeof Bun.serve>|undefined;
  try {
    execFileSync(openssl,['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=localhost','-addext','subjectAltName=IP:127.0.0.1','-keyout',key,'-out',cert],{stdio:'ignore'});
    const ca=readFileSync(cert,'utf8'), reads:string[]=[];
    const base='/repo/org/example/demo/1.0/demo-1.0';
    origin=Bun.serve({hostname:'127.0.0.1',port:0,tls:{key:Bun.file(key),cert:Bun.file(cert)},fetch(req){
      const path=new URL(req.url).pathname; reads.push(req.method+' '+path);
      if(path===base+'.pom')return new Response('<project/>',{headers:{'content-type':'application/xml'}});
      if(path===base+'.jar')return new Response(req.method==='HEAD'?null:'origin-bytes',{headers:{'content-type':'application/java-archive'}});
      return new Response(null,{status:404});
    }});
    const root=new URL('repo/',origin.url).href;
    const send=((url:any,opts:any)=>fetch(url,{...opts,tls:{ca}})) as typeof fetch;
    let approvedRoots=[root];
    function start(){db=new Store(join(tmp,'hub.sqlite'));return Bun.serve({hostname:'127.0.0.1',port:0,fetch:handler(db,'fixture-token',approval(approvedRoots),send)});}
    hub=start();
    const saved=await fetch(new URL('admin/mappings',hub.url),{method:'POST',headers:{authorization:'Bearer fixture-token','content-type':'application/json'},body:JSON.stringify({group:'org.example',artifact:'demo',root,classifiers:[],extensions:['pom','jar']})});
    expect(saved.status).toBe(201);
    await hub.stop(true);db!.close();db=undefined;hub=start();
    const url=new URL('maven/org/example/demo/1.0/demo-1.0',hub.url).href;
    const pom=await fetch(url+'.pom');expect(pom.status).toBe(200);expect(await pom.text()).toBe('<project/>');
    for(const method of ['HEAD','GET']){const r=await fetch(url+'.jar',{method,redirect:'manual'});expect(r.status).toBe(307);expect(r.headers.get('location')).toBe(new URL(base+'.jar',origin.url).href);expect(await r.text()).toBe('');}
    expect(reads.filter(s=>s==='GET '+base+'.jar')).toHaveLength(0);
    const download=await fetch(url+'.jar',{tls:{ca}});expect(await download.text()).toBe('origin-bytes');expect(reads.filter(s=>s==='GET '+base+'.jar')).toHaveLength(1);
    await hub.stop(true);db!.close();db=undefined;approvedRoots=[];hub=start();
    const disabled=await fetch(new URL('admin/mappings/org.example/demo',hub.url),{method:'PATCH',headers:{authorization:'Bearer fixture-token','content-type':'application/json'},body:JSON.stringify({enabled:false})});
    expect(disabled.status).toBe(200);
    await hub.stop(true);db!.close();db=undefined;approvedRoots=[root];hub=start();
    const blocked=await fetch(new URL('maven/org/example/demo/1.0/demo-1.0.jar',hub.url),{redirect:'manual'});expect(blocked.status).toBe(404);expect(blocked.headers.has('location')).toBe(false);
  }finally{await hub?.stop(true);await origin?.stop(true);db?.close();if(tmp.startsWith(join(tmpdir(),'hub-e2e-'))&&existsSync(tmp))rmSync(tmp,{recursive:true,force:true});}
});
