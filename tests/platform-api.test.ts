import {expect,test} from 'bun:test';
import {platformFiles} from '../scripts/platform-api';

const mr={type:'modrinth',projectId:'abc123'} as const, cf={type:'curseforge',modId:42} as const;
const sha1='ab'.repeat(20), sha512='cd'.repeat(64), cfCdn='https://mediafilez.forgecdn.net/files/';
const mrJar=(name:string,primary=false,hash=sha1)=>({filename:name,primary,url:'https://cdn.modrinth.com/data/abc123/'+encodeURIComponent(name),size:75,hashes:{sha1:hash,sha512}});
const cfFile=(id:number)=>({id,modId:42,displayName:'v1.0 Final',fileName:'demo.jar',isAvailable:true,isAlternate:false,
  hashes:[{algo:1,value:sha1.toUpperCase()}],fileLength:75,downloadUrl:cfCdn+id+'/demo.jar'});
const release=(id:string,files=[mrJar('demo-1.0.jar',true)])=>({id,project_id:mr.projectId,version_number:'v1.0+Wide',files});

function transport(reply:(url:URL,headers:Headers)=>Response) {
  const hits:URL[]=[];
  const send=(async(raw:RequestInfo|URL,opts?:RequestInit)=>{
    expect(opts?.redirect).toBe('manual');expect(opts?.method).toBe('GET');expect(opts?.credentials).toBe('omit');
    const url=new URL(String(raw));hits.push(url);
    return reply(url,new Headers(opts?.headers));
  }) as typeof fetch;
  return {send,hits};
}
function mrApi(ids:string[],batch:(wanted:string[])=>unknown, project={}) {
  return transport((u,h)=>{
    expect(u.origin).toBe('https://api.modrinth.com');expect(h.has('x-api-key')).toBe(false);
    if(u.pathname==='/v2/project/'+mr.projectId) return Response.json({id:mr.projectId,title:'Demo & More',description:'A < B',versions:ids,...project});
    expect(u.pathname).toBe('/v2/versions');return Response.json(batch(JSON.parse(u.searchParams.get('ids')!)));
  });
}
const keyVar='CURSEFORGE_API_KEY',useVar='CURSEFORGE_DISTRIBUTION_APPROVED';
async function env(fn:()=>Promise<void>) {
  const old=[process.env[keyVar],process.env[useVar]];
  try {process.env[keyVar]='fixture-not-a-real-key';process.env[useVar]='true';await fn();}
  finally {for(const [i,k] of [keyVar,useVar].entries()) if(old[i]!==undefined)process.env[k]=old[i]!;else delete process.env[k];}
}
function cfApi(permission:unknown,files:(index:number)=>Response) {
  return transport((u,h)=>{
    expect(u.origin).toBe('https://api.curseforge.com');expect(h.get('x-api-key')===process.env[keyVar]).toBe(true);
    if(u.pathname==='/v1/mods/42')return Response.json({data:{id:42,name:'CF project',summary:'public',allowModDistribution:permission}});
    expect(u.pathname).toBe('/v1/mods/42/files');expect(u.searchParams.get('pageSize')).toBe('50');return files(Number(u.searchParams.get('index')));
  });
}
const page=(index:number,data:unknown[],totalCount:number,overrides={})=>Response.json({data,pagination:{index,pageSize:50,resultCount:data.length,totalCount,...overrides}});

test('Modrinth uses the primary stem and each attachment identity, ignoring tags and list order',async()=>{
  const files=[mrJar('demo-1.0-debug-Symbols.jar',false,'ef'.repeat(20)),mrJar('demo-1.0.jar',true),mrJar('other.jar'),mrJar('demo-1.0-.jar'),mrJar('demo-1.0.txt')];
  const run=(props:object)=>platformFiles(mr,mrApi(['v1'],()=>[{...release('v1',files),...props}]).send);
  const result=await run({loaders:['fabric']});expect(await run({})).toEqual(result);expect(await run({loaders:['quilt']})).toEqual(result);
  expect(result).toHaveLength(2);expect(result[0]).toEqual({version:'v1.0+Wide',classifier:'debug-Symbols',id:JSON.stringify(['modrinth','abc123','v1',files[0].filename]),
    url:files[0].url,size:75,hashes:files[0].hashes,name:'Demo & More',description:'A < B'});expect(result[1].classifier).toBe('');
  for(const files of [[mrJar('other.jar')],[mrJar('one.jar',true),mrJar('two.jar',true)]])expect(await platformFiles(mr,mrApi(['v1'],()=>[release('v1',files)]).send)).toEqual([]);
});

test('Modrinth audits every listed release on every build; batches reject missing, repeated and foreign identities',async()=>{
  const ids=Array.from({length:51},(_,i)=>'v'+i), api=mrApi(ids,b=>b.toReversed().map(v=>release(v)));
  const result=await platformFiles(mr,api.send);expect(result).toHaveLength(51);expect(new Set(result.map(f=>f.id)).size).toBe(51);expect(api.hits.length).toBe(3);
  for(const b of [[],[release('foreign')],[release('v1'),release('v1')],[{...release('v1'),project_id:'other'}]]) {
    await expect(platformFiles(mr,mrApi(['v1'],()=>b).send)).rejects.toThrow();
  }
  await expect(platformFiles(mr,mrApi([],()=>[],{id:'other'}).send)).rejects.toThrow();
  await expect(platformFiles(mr,mrApi(['v1'],()=>[release('v1',[mrJar('same.jar',true),mrJar('same.jar')])]).send)).rejects.toThrow();
});

test('unsafe CDN URLs and malformed applicable digests never become public facts',async()=>{
  for(const url of ['https://example.org/a.jar','http://cdn.modrinth.com/a.jar','https://cdn.modrinth.com:9443/a.jar',
    'https://user@cdn.modrinth.com/a.jar','https://cdn.modrinth.com/a.jar?token=private','https://cdn.modrinth.com/%2e%2e/a.jar',
    'https://cdn.modrinth.com/a%2fb.jar','https://cdn.modrinth.com.evil.invalid/a.jar']) {
    const api=mrApi(['v1'],()=>[release('v1',[{...mrJar('one.jar',true),url}])]);await expect(platformFiles(mr,api.send)).rejects.toThrow();expect(api.hits).toHaveLength(2);
  }
  await expect(platformFiles(mr,mrApi(['v1'],()=>[release('v1',[mrJar('one.jar',true,'bad')])]).send)).rejects.toThrow(/digest/);
});

test('CurseForge requires both managed inputs and current explicit distribution permission',()=>env(async()=>{
  const denied=cfApi(false,()=>{throw Error('forbidden file request');});const first=await platformFiles(cf,denied.send);expect(first).toEqual([]);expect(denied.hits.length).toBe(1);
  for(const permission of [undefined,null,'true'])expect(await platformFiles(cf,cfApi(permission,()=>{throw Error('forbidden');}).send)).toEqual([]);
  delete process.env[keyVar];await expect(platformFiles(cf,denied.send)).rejects.toThrow(/managed API key/);expect(denied.hits.length).toBe(1);
  process.env[useVar]='false';expect(await platformFiles(cf,denied.send)).toEqual([]);
  process.env[keyVar]='fixture-not-a-real-key';for(const use of ['','TRUE','false']) {process.env[useVar]=use;expect(await platformFiles(cf,denied.send)).toEqual([]);}
  expect(denied.hits).toHaveLength(1);
}));

test('CurseForge binds official available main files across pages, rechecks revoked permission',()=>env(async()=>{
  const api=cfApi(true,i=>i===0?page(0,[cfFile(1),{...cfFile(2),downloadUrl:null}],6):page(2,[{...cfFile(3),isAlternate:true},
    {...cfFile(4),parentProjectFileId:1},{...cfFile(5),isAvailable:false},cfFile(6)],6));
  const files=await platformFiles(cf,api.send);expect(api.hits.slice(1).map(u=>u.searchParams.get('index'))).toEqual(['0','2']);
  expect(files.map(f=>JSON.parse(f.id))).toEqual([['curseforge',42,1],['curseforge',42,6]]);
  expect(files[0]).toMatchObject({classifier:'',url:cfFile(1).downloadUrl,version:'v1.0 Final',hashes:{sha1},size:75,name:'CF project',description:'public'});
  expect(JSON.stringify(files)).not.toContain(process.env[keyVar]!);
  expect(await platformFiles(cf,cfApi(false,()=>{throw Error('forbidden');}).send)).toEqual([]);
}));

test('malformed CurseForge eligibility or hash aborts even after an eligible file on a previous page',()=>env(async()=>{
  for(const change of [{isAvailable:undefined},{isAvailable:'false'},{isAlternate:null},{isAlternate:0},{fileName:undefined},{fileName:42},
    {displayName:undefined},{displayName:false},{id:null},{modId:undefined},{parentProjectFileId:'0'},{downloadUrl:false},{hashes:[{}]},
    {hashes:[{algo:'1',value:sha1}]},{hashes:[{algo:1,value:'af'}]},{hashes:[{algo:2,value:'z'.repeat(32)}]},{hashes:[{algo:3,value:2}]}]) {
    const api=cfApi(true,i=>i===0?page(0,[cfFile(1)],2):page(1,[{...cfFile(2),...change}],2));
    await expect(platformFiles(cf,api.send)).rejects.toThrow();expect(api.hits).toHaveLength(3);
  }
  for(const downloadUrl of [undefined,null,'']) {
    const api=cfApi(true,()=>page(0,[cfFile(1),{...cfFile(2),downloadUrl}],2));
    expect((await platformFiles(cf,api.send)).map(f=>f.id)).toEqual([JSON.stringify(['curseforge',42,1])]);
  }
}));

test('CurseForge never guesses unread or inconsistent pages, nor follows redirects with its key',()=>env(async()=>{
  for(const response of [()=>page(0,[cfFile(2)],2),()=>page(1,[],2),()=>page(1,[cfFile(1)],2),()=>page(1,[cfFile(2)],3),
    ()=>page(1,[{...cfFile(2),modId:43}],2),()=>page(1,[cfFile(2)],2,{resultCount:2}),()=>new Response(null,{status:500}),
    ()=>new Response(null,{status:302,headers:{location:'https://unapproved.example/'}}),()=>new Response(null,{status:302,headers:{location:cfCdn+'a.jar'}})]) {
    const api=cfApi(true,i=>i===0?page(0,[cfFile(1)],2):response());await expect(platformFiles(cf,api.send)).rejects.toThrow();expect(api.hits).toHaveLength(3);
  }
  const api=cfApi(true,i=>i===0?page(0,[cfFile(1)],2):new Response(null,{status:429,headers:{'Retry-After':'120'}}));
  await expect(platformFiles(cf,api.send)).rejects.toThrow(/429; Retry-After: 120 seconds/);expect(api.hits).toHaveLength(3);
}));

test('Modrinth slug and ID resolve to the same file identities',async()=>{
  const lookup=(ref:string,slug:string,owner=mr.projectId)=>platformFiles({...mr,projectId:ref},transport(u=>{
    if(u.pathname==='/v2/project/'+ref)return Response.json({id:mr.projectId,slug,versions:['v1']});
    expect(u.pathname).toBe('/v2/versions');return Response.json([{...release('v1'),project_id:owner}]);
  }).send);
  const slug='preloading-tricks';
  expect(await lookup(slug,slug)).toEqual(await lookup(mr.projectId,slug));
  await expect(lookup(slug,'different')).rejects.toThrow(/Invalid Modrinth project/);
  await expect(lookup(slug,slug,'foreign')).rejects.toThrow(/Mismatched Modrinth release/);
});

test('only project-level confirmed absence produces an empty inventory; bad IDs cause no traffic',async()=>{
  for(const status of [404,410])expect(await platformFiles(mr,transport(()=>new Response(null,{status})).send)).toEqual([]);
  const api=transport(()=>new Response(null,{status:403}));await expect(platformFiles(mr,api.send)).rejects.toThrow(/403/);
  await expect(platformFiles({...mr,projectId:'x/y'},api.send)).rejects.toThrow();await expect(platformFiles({...cf,modId:0},api.send)).rejects.toThrow();expect(api.hits).toHaveLength(1);
});
