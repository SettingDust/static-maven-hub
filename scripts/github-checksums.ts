import {createHash} from 'node:crypto';
import {readFileSync,writeFileSync} from 'node:fs';

// Only simple owner/repo/ref roots. Neither a missing tree entry nor API failure proves a Raw 404.
const raw=/^https:\/\/raw\.githubusercontent\.com\/([A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+)\/([A-Za-z0-9_-]+)\//;
type BlobInfo={size:number,sha:string};
type Index=Record<string,BlobInfo>;

export async function checksumIndex(roots:string[],send:typeof fetch){
  const index:Index={};
  const prefixes=new Set(roots.map(root=>root.match(raw)?.[0]).filter((s):s is string=>!!s));
  for(const prefix of prefixes){
    const [,repo,ref]=prefix.match(raw)!;
    try{
      const r=await send(`https://api.github.com/repos/${repo}/git/trees/${ref}?recursive=1`,{redirect:'error',signal:AbortSignal.timeout(10000)});
      if(!r.ok){await r.body?.cancel();throw Error(`HTTP ${r.status}`);}
      const data=await r.json();
      if(data.truncated!==false || !Array.isArray(data.tree))throw Error('incomplete tree');
      const entries:Index={};
      for(const item of data.tree){
        if(item.type!=='blob' || item.mode!=='100644' || !/\.(jar|sha1|sha256)$/.test(item.path))continue;
        entries[prefix+item.path]={size:item.size,sha:item.sha};
      }
      entries[prefix]={size:0,sha:data.sha};
      Object.assign(index,entries);
    }catch{console.info(`[trees] ${repo}/${ref} unavailable, using Raw`);}
  }
  return index;
}

export function githubChecksums(path?:string){
  let index:Index={};
  if(path){
    try{index=JSON.parse(readFileSync(path,'utf8'))??{};}catch{console.info('[trees] no usable index, using Raw');}
  }
  let avoided=0;
  return {
    // Never use a leftover checksum alone to reuse a JAR missing from this snapshot.
    canReuse(url:string,size:number){
      const prefix=url.match(raw)?.[0];
      return !prefix || !index[prefix] || index[url]?.size===size;
    },
    matches(url:string,value:string){
      const blob=index[url];
      if(!blob || blob.size!==value?.length || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value))return false;
      if(createHash('sha1').update(`blob ${value.length}\0${value}`).digest('hex')!==blob.sha)return false;
      avoided++;return true;
    },
    report(){if(path)console.info(`[trees] checksum requests avoided=${avoided}`);}
  };
}

if(import.meta.main){
  const [manifest,out]=Bun.argv.slice(2);
  const input=JSON.parse(readFileSync(manifest,'utf8'));
  const roots=input.projects?.flatMap((p:any)=>p.sources.filter((s:any)=>s.type==='maven').map((s:any)=>s.root))??[];
  const index=await checksumIndex(roots,((url:string,init:RequestInit)=>fetch(url,{...init,headers:{Authorization:`Bearer ${process.env.GH_TOKEN}`}})) as typeof fetch);
  writeFileSync(out,JSON.stringify(index));
}
