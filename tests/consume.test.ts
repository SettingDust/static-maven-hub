import { expect, test } from 'bun:test';
import { consume } from '../src/consume';
import type { Store } from '../src/store';

const root = 'https://author.test/repo/';
const cdn = 'https://cdn.test/files/';
const base = 'io/example/Mod/1.0+build/';
const stem = 'Mod-1.0+build';
function fakeStore() {
  const mapping = {group:'io.example',artifact:'Mod',root,enabled:true,generation:1,classifiers:['sources'],extensions:['zip']};
  const cache = new Map<string,string>();
  return {mapping,cache,store:{
    get:(g:string,a:string) => g === mapping.group && a === mapping.artifact ? {...mapping} : null,
    remember:(m:typeof mapping,p:string,u:string) => {
      if (!mapping.enabled || m.generation !== mapping.generation) return false;
      cache.set(`${m.generation}:${p}`,u); return true;
    },
    lookup:(m:typeof mapping,p:string) => cache.get(`${m.generation}:${p}`) ?? null,
  } as Store};
}
function request(path:string, method='GET') {
  return new Request(`http://hub.test/maven/${path}`, {method,headers:{Authorization:'Bearer local',Cookie:'local=true'}});
}
const allowed = (u:string) => u.startsWith(root) || u.startsWith(cdn);
const send = (fn:(url:string, init:RequestInit)=>Response | Promise<Response>) => ((url:string,init:RequestInit)=>fn(url,init)) as typeof fetch;

for (const ext of ['pom','module']) test(`serves original ${ext} bytes and supports HEAD`,async () => {
  const {store} = fakeStore();
  const p = `${base}${stem}.${ext}`;
  // Leading UTF-8 BOM, non-ASCII and CRLF detect re-encoding or serialization.
  const bytes = new TextEncoder().encode(`\uFEFF${ext === 'pom' ? '<name>汉</name>' : '{"name":"汉"}'}\r\n`);
  for (const method of ['GET','HEAD']) {
    const res = await consume(request(p,method),store,allowed,send((url,init) => {
      expect(url).toBe(root+p); expect(init.method).toBe(method);
      return new Response(method === 'GET' ? bytes : null);
    }));
    expect(res.status).toBe(200); expect(new Uint8Array(await res.arrayBuffer())).toEqual(method === 'GET' ? bytes : new Uint8Array());
    expect(res.headers.get('Cache-Control')).toBe('no-store');
  }
});

test('cold binary probes only with HEAD; cache uses the approved final URL without upstream requests', async () => {
  const {store} = fakeStore();
  for (const suffix of ['.jar','-sources.jar','.zip','-sources.zip']) {
    const p = `${base}${stem}${suffix}`; const dest = cdn+stem+suffix;
    const calls:string[]=[];
    for (const method of ['GET','HEAD']) {
      const res = await consume(request(p,method),store,allowed,send((url,init) => {
        calls.push(url); expect(init.method).toBe('HEAD'); expect(init.redirect).toBe('manual');
        expect(init.credentials).toBe('omit'); const h = new Headers(init.headers);
        expect(h.has('Authorization') || h.has('Cookie')).toBe(false);
        return url === dest ? new Response(null) : Response.redirect(dest,302);
      }));
      expect(res.status).toBe(307); expect(res.headers.get('Location')).toBe(dest); expect(res.body).toBeNull();
    }
    expect(calls).toEqual([root+p,dest]);
    const denied = await consume(request(p),store,u=>u.startsWith(root),send(()=>{throw Error('unexpected');}));
    expect(denied.status).toBe(502); expect(denied.headers.has('Location')).toBe(false);
  }
});

test('unknown GA, unsafe path, disallowed files and writes never contact upstream',async () => {
  const {store,cache} = fakeStore(); let calls=0;
  const net=send(()=>{calls++; return new Response();});
  const p = base+stem+'.jar';
  for (const path of [p.replace('Mod/','Other/'),p.replace('io/example','io.example'),p.replace('example','example%2Fother'),p.replace('example','example%255Cother'), p.replace('example',''),base+stem+'-private.jar',base+stem+'.rar',base+stem+'.jar.sha256',base+'Mod-2.jar']) {
    expect((await consume(request(path),store,allowed,net)).status).toBe(404);
  }
  const res = await consume(request(p,'PUT'),store,allowed,net);
  expect(res.status).toBe(405); expect(res.headers.get('Allow')).toBe('GET, HEAD');
  expect(cache.size).toBe(0); expect(calls).toBe(0);
});

test('every hop is checked, including HTTPS and URL credentials independently of host approval',async () => {
  for (const dest of ['http://cdn.test/files/a','https://user:pass@cdn.test/files/a','https://foreign.test/a']) {
    const {store,cache}=fakeStore(); let calls=0;
    const res=await consume(request(base+stem+'.jar'),store,u=>new URL(u).hostname !== 'foreign.test',send(()=>{ calls++; return Response.redirect(dest,301); }));
    expect(res.status).toBe(502); expect(calls).toBe(1); expect(cache.size).toBe(0);
  }
});

test('only confirmed absence returns 404; do not cache failed probes',async () => {
  const {store,cache}=fakeStore();
  for (const [origin,status] of [[404,404],[410,404],[403,502],[429,503],[500,502],[503,503],[504,504],[206,502]]) {
    const res=await consume(request(base+stem+'.jar'),store,allowed,send(()=>new Response(null,{status:origin,headers:{'Retry-After':'15'}})));
    expect(res.status).toBe(status); if (status===503) expect(res.headers.get('Retry-After')).toBe('15');
  }
  expect(cache.size).toBe(0);
});

test('an in-flight response cannot publish a retired generation; cached paths cannot bypass disable',async () => {
  for (const ext of ['jar','pom']) {
    const {store,mapping,cache}=fakeStore(); const req=request(base+stem+'.'+ext);
    const stale=await consume(req,store,allowed,send(()=>{mapping.generation++;return new Response();}));
    expect(stale.status).toBe(503);expect(stale.body).toBeNull();expect(stale.headers.has('Location')).toBe(false);expect(cache.size).toBe(0);
    const fresh=await consume(req,store,allowed,send(()=>new Response('ok'))); expect(fresh.status).toBe(ext==='jar'?307:200);
    mapping.enabled=false;
    expect((await consume(req,store,allowed,send(()=>{throw Error('unexpected');}))).status).toBe(404);
  }
});

test('failed persistence cannot release a redirect or descriptor',async () => {
  const {store}=fakeStore(); store.remember=()=>{throw Error('unavailable');};
  for (const ext of ['jar','module']) {
    const res=await consume(request(base+stem+'.'+ext),store,allowed,send(()=>new Response('data')));
    expect(res.status).toBe(503);expect(res.body).toBeNull();expect(res.headers.has('Location')).toBe(false);
  }
});

test('even an upstream that sends bytes on HEAD cannot cause a JAR body read', async () => {
  const {store}=fakeStore(); let pulls=0, cancelled=false;
  const body=new ReadableStream<Uint8Array>({pull(){pulls++;throw Error('must not read body');},cancel(){cancelled=true;}},{highWaterMark:0});
  const res=await consume(request(base+stem+'.jar'),store,allowed,send(()=>new Response(body)));
  expect(res.status).toBe(307); expect(pulls).toBe(0); expect(cancelled).toBe(true);
});

test('interrupted metadata cannot create a successful observation',async () => {
  const {store,cache}=fakeStore();
  const body=new ReadableStream<Uint8Array>({start(c){c.enqueue(new Uint8Array([60]));},pull(c){c.error(Error('interrupted'));}});
  const res=await consume(request(base+stem+'.pom'),store,allowed,send(()=>new Response(body)));
  expect(res.status).toBe(502); expect(cache.size).toBe(0);
});
