// Test processes only; no native-fetch fallback, even for unexpected URLs.
import {readFileSync,appendFileSync} from 'node:fs';
import type {Reply} from './upstreams';
const routes:Record<string,Reply>=JSON.parse(readFileSync(process.env.HUB_FIXTURE_ROUTES!,'utf8'));
const log=(event:object)=>appendFileSync(process.env.HUB_FIXTURE_LOG!,JSON.stringify(event)+'\n');
log({boot:process.argv.at(1),pid:process.pid});
globalThis.fetch=(async(input,init)=>{
  const req=new Request(input,init), u=new URL(req.url), method=req.method;
  function key(raw:string){const v=new URL(raw);v.searchParams.sort();return v.href;}
  const path=Object.keys(routes).find(x=>key(x)===key(u.href));
  const apiKey=req.headers.get('x-api-key'), cf=u.origin==='https://api.curseforge.com';
  const safe=!req.headers.has('authorization')&&!req.headers.has('cookie')&&(cf?apiKey===process.env.CURSEFORGE_API_KEY:apiKey===null);
  log({url:path??u.origin+u.pathname,method,safe,known:!!path,pid:process.pid});
  if(!path || !safe || !['GET','HEAD'].includes(method))throw Error('Blocked unexpected test network request');
  const r=routes[path], bytes=r.body===undefined?null:Buffer.from(r.body,'base64');
  return new Response(method==='HEAD'?null:bytes,{status:r.status,headers:{...(bytes?{'content-length':String(bytes.length)}:{}),...r.headers}});
}) as typeof fetch;
