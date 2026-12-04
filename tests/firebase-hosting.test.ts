import {expect,test} from 'bun:test';
import {createHash} from 'node:crypto';
import {existsSync,mkdtempSync,readdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {generateHosting} from '../scripts/firebase-hosting';

const root='https://author.example/repo/', base='org/example/demo/1.0/demo-1.0';
const file=(ext:string)=>({path:`${base}.${ext}`,url:`${root}demo.${ext}`});
const jarBytes=Buffer.alloc(22); jarBytes.writeUInt32LE(0x06054b50);
const manifest=(files: unknown[])=>({version:1,approvedRoots:[root],files});
async function fixture(run:(dir:string,build:(data:unknown,send:typeof fetch,output?:string)=>Promise<string>)=>Promise<void>){
  const dir=mkdtempSync(join(tmpdir(),'hub-release-test-'));
  try {
    await run(dir,async(data,send,output=join(dir,'release'))=>{
      const input=join(dir,'manifest.json'); writeFileSync(input,JSON.stringify(data));
      return generateHosting(input,output,send);
    });
  } finally {rmSync(dir,{recursive:true,force:true});}
}

test('complete package redirects only the exact JAR, preserves description bytes and hashes all actual bytes',async()=>{
  await fixture(async(dir,build)=>{
    const pom=Buffer.from('\uFEFF<project><url>https://example.com/homepage</url></project>\r\n'), module=Buffer.from('{"formatVersion":"1.1","variants":[]}\n'), jar=jarBytes;
    const data:Record<string,Buffer>={jar,pom,module}, files=Object.keys(data).map(file);
    writeFileSync(join(dir,'.env'),'do-not-copy');
    const send=(async(url:string,opts:RequestInit)=>{
      expect(opts.redirect).toBe('manual'); expect(opts.credentials).toBe('omit');
      const ext=url.split('.').at(-1)!;
      if(ext==='sha1')return new Response(createHash('sha1').update(data[url.split('.').at(-2)!]).digest('hex'));
      if(ext==='sha256')return new Response(null,{status:410});
      return new Response(data[ext]);
    }) as typeof fetch;
    const out=await build(manifest(files),send);
    const config=JSON.parse(readFileSync(join(out,'firebase.json'),'utf8'));
    const [redirect]=config.hosting.redirects; expect(config.hosting.redirects).toHaveLength(1);
    expect(redirect.destination).toBe(file('jar').url); expect(new RegExp(redirect.regex).test('/maven/'+base+'.jar')).toBe(true);
    for(const p of [base+'.jarx',base.replace('1.0','1Z0')+'.jar',base+'-sources.jar']) expect(new RegExp(redirect.regex).test('/maven/'+p)).toBe(false);
    expect(config.hosting.headers[0].headers[0].value).toContain('no-store');
    expect(readdirSync(join(out,'public')).sort()).toEqual(['404.html','assets','browse','index.html','maven']);
    expect(readFileSync(join(out,'public/404.html'),'utf8')).toContain('<a href="/">Browse the Maven catalog</a>');
    for(const [ext,bytes] of Object.entries(data)) {
      const path=join(out,'public/maven',file(ext).path);
      if(ext==='jar') expect(existsSync(path)).toBe(false); else expect(readFileSync(path)).toEqual(bytes);
      for(const alg of ['sha1','sha256']) expect(readFileSync(path+'.'+alg,'utf8').trim()).toBe(createHash(alg).update(bytes).digest('hex'));
    }
    await expect(build(manifest([]),send)).rejects.toThrow();
    const removed=await build(manifest([]),send,join(dir,'removed'));
    expect(readdirSync(join(removed,'public')).sort()).toEqual(['404.html','assets','index.html']);
    expect(JSON.parse(readFileSync(join(removed,'firebase.json'),'utf8')).hosting.redirects).toEqual([]);
    expect(readFileSync(join(out,'public/maven',file('pom').path))).toEqual(pom);
  });
});

test('reject invalid mappings before source access or output creation',async()=>{
  await fixture(async(dir,build)=>{
    let calls=0; const send=(async()=>{calls++;return new Response('data')}) as typeof fetch;
    const jar=file('jar'),pom=file('pom');
    for(const data of [
      manifest([jar,jar]),manifest([jar,{...jar,url:root+'else.jar'}]),manifest([jar,{...jar,path:jar.path.toUpperCase()}]),
      ...['../admin/x/1/x-1.pom','/org/example/demo/1.0/demo-1.0.pom',base+'?.pom',base+'.jar.sha1','com/con/demo/1/demo-1.pom','org/demo/1/not-demo.pom','org/%2e%2e/demo/1/demo-1.pom'].map(path=>manifest([{...pom,path}])),
      ...['file:///tmp/secret.pom','../.env',root+'.env','https://author.example/repo2/x.pom','https://author.example/repo/../x.pom',root+'%2e%2e/x.pom','https://user@author.example/repo/x.pom',root+'x.pom?token=a','https://other.example/repo/x.pom'].map(url=>manifest([{...pom,url}])),
      {...manifest([jar]),approvedRoots:['http://author.example/repo/']},manifest([{...pom,localPath:'.env'}]),{version:2,approvedRoots:[root],files:[]},
    ]) await expect(build(data,send)).rejects.toThrow();
    expect(calls).toBe(0);expect(readdirSync(dir)).toEqual(['manifest.json']);
  });
});

test('unsuccessful or partial source leaves no releasable directory',async()=>{
  await fixture(async(dir,build)=>{
    for(const response of [()=>Response.redirect('https://unapproved.example/x.jar'),()=>new Response(null,{status:404}),()=>new Response('partial',{headers:{'Content-Range':'bytes 0-6/200'}}),()=>new Response('partial',{headers:{'Content-Length':'300'}}),()=>new Response(null,{status:200}),()=>{throw Error('interrupted')}]){
      const send=(async(url:string)=>/\.sha(1|256)$/.test(url)?new Response(null,{status:404}):url.endsWith('.pom')?new Response('<project/>'):response()) as typeof fetch;
      await expect(build(manifest([file('pom'),file('jar')]),send)).rejects.toThrow();
      expect(readdirSync(dir)).toEqual(['manifest.json']);
    }
  });
});

test('reject soft errors, corrupt archives, inconclusive checksums and conflicting Gradle facts',async()=>{
  await fixture(async(dir,build)=>{
    const gmm=(ref:object)=>JSON.stringify({formatVersion:'1.1',variants:[{files:[{url:'demo-1.0.jar',...ref}]}]});
    const cases:Record<string,Response>[]=[
      {'jar':new Response('<html>not found</html>')},{'jar':new Response(jarBytes.subarray(0,17))},
      {'pom':new Response('<html>200 Error</html>')},{'pom':new Response('<project><unfinished/>')},
      ...['repositories','pluginRepositories'].map(tag=>({pom:new Response(`<project><profiles><profile><${tag}/></profile></profiles></project>`)})),
      {'module':new Response('{"error":true}')},{'module':new Response(gmm({size:3}))},{'module':new Response(gmm({sha512:'0'.repeat(128)}))},
      ...['https://external.example/a.jar','/direct.jar','../escape.jar','other.jar','demo-1.0.jar#frag','demo-1.0.jar?q'].map(url=>({module:new Response(gmm({url}))})),
      {module:new Response(JSON.stringify({formatVersion:'1.1',variants:[{'available-at':{url:'elsewhere.module'}}]}))},
      {module:new Response(JSON.stringify({formatVersion:'1.1',component:{url:'elsewhere.module'},variants:[]}))},
      {'sha1':new Response(null,{status:503})},{'sha256':new Response('0'.repeat(64))},
    ];
    for(const override of cases){
      const send=(async(url:string)=>{const ext=url.split('.').at(-1)!;return override[ext]?.clone() || (ext==='jar'?new Response(jarBytes):ext==='module'?new Response(gmm({size:jarBytes.length})):ext==='pom'?new Response('<project/>'):new Response(null,{status:404}));}) as typeof fetch;
      await expect(build(manifest(['jar','pom','module'].map(file)),send)).rejects.toThrow(); expect(readdirSync(dir)).toEqual(['manifest.json']);
    }
  });
});
