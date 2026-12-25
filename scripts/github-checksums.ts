import {createHash} from 'node:crypto';
import {readFileSync,writeFileSync} from 'node:fs';

// Scope snapshots to unambiguous simple branch names used by the Maven roots.
const raw=/^https:\/\/raw\.githubusercontent\.com\/([A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+)\/([A-Za-z0-9_-]+)\//;
const sha=/^[a-f0-9]{40}$/;
type BlobInfo={size:number,sha:string};
type Snapshot={commit:string,files:Map<string,BlobInfo>};
type Index=Record<string,{commit:string,treeSha:string,tree:unknown}>;

function parseSnapshot({commit,treeSha,tree}:Index[string]):Snapshot{
  const data=tree as any;
  if(!sha.test(commit) || !sha.test(treeSha) || data.sha!==treeSha || data.truncated!==false || !Array.isArray(data.tree) || !data.tree.length)throw Error('Incomplete Git snapshot');
  const files=new Map<string,BlobInfo>();
  for(const item of data.tree){
    if(typeof item.path!=='string' || !item.path || !sha.test(item.sha))throw Error('Invalid Git entry');
    if(item.type==='tree' && item.mode==='040000')continue;
    if(item.type!=='blob' || !['100644','100755'].includes(item.mode) || !Number.isSafeInteger(item.size) || item.size<0)throw Error('Unsupported Git entry');
    files.set(item.path,{size:item.size,sha:item.sha});
  }
  return {commit,files};
}

export async function checksumIndex(roots:string[],send:typeof fetch){
  const index:Index={};
  const prefixes=new Set(roots.map(root=>root.match(raw)?.[0]).filter((s):s is string=>!!s));
  for(const prefix of prefixes){
    const [,repo,ref]=prefix.match(raw)!;
    const api=async(path:string)=>{
      const r=await send(`https://api.github.com/repos/${repo}/${path}`,{redirect:'error',signal:AbortSignal.timeout(10000)});
      if(r.status!==200){await r.body?.cancel();throw Error(`HTTP ${r.status}`);}
      return r.json();
    };
    try{
      const branch=await api(`branches/${ref}`);
      const commit=branch.commit.sha,treeSha=branch.commit.commit.tree.sha;
      if(branch.name!==ref || !sha.test(commit) || !sha.test(treeSha))throw Error('Unexpected branch');
      const tree=await api(`git/trees/${treeSha}?recursive=1`);
      const entry={commit,treeSha,tree};
      parseSnapshot(entry);
      index[prefix]=entry;
    }catch{console.info(`[trees] ${repo}/${ref} unavailable, using Raw`);}
  }
  return index;
}

// Only exact bytes from a current, complete Git snapshot may replace a GET.
export function descriptorCache(path:string|undefined,trees:ReturnType<typeof githubChecksums>){
  let previous:Record<string,string>={};
  const next:Record<string,string>=Object.create(null);
  let hits=0,gets=0;
  if(path){
    try{previous=JSON.parse(readFileSync(path,'utf8'))??{};}
    catch{ /* Cold or unreadable cache: fetch the original bytes. */ }
  }
  return {
    async read(url:string,load:()=>Promise<Buffer|null>){
      const blob=path?trees.blob(url):undefined;
      if(blob && blob.size>0 && blob.size<=8*1024*1024){
        const valid=(data:Buffer)=>data.length===blob.size &&
          createHash('sha1').update(`blob ${data.length}\0`).update(data).digest('hex')===blob.sha;
        const encoded=next[blob.sha]??previous[blob.sha];
        if(typeof encoded==='string' && encoded.length===4*Math.ceil(blob.size/3)){
          const data=Buffer.from(encoded,'base64');
          if(valid(data)){next[blob.sha]=encoded;hits++;return data;}
        }
        gets++;
        const data=await load();
        if(data && valid(data))next[blob.sha]=data.toString('base64');
        return data;
      }
      gets++;return load();
    },
    save(){
      if(!path)return;
      console.info(`[descriptors] hits=${hits} gets=${gets} blobs=${Object.keys(next).length}`);
      try{writeFileSync(path,JSON.stringify(next));}
      catch{console.warn('[descriptors] could not save cache');}
    }
  };
}

export function githubChecksums(path?:string){
  const snapshots=new Map<string,Snapshot>();
  if(path){
    try{
      const index:Index=JSON.parse(readFileSync(path,'utf8'));
      for(const [prefix,entry] of Object.entries(index))snapshots.set(prefix,parseSnapshot(entry));
    }catch{snapshots.clear();console.info('[trees] no usable index, using Raw');}
  }
  function lookup(url:string){
    const match=url.match(raw);
    if(!match)return;
    const [prefix,repo]=match,snapshot=snapshots.get(prefix);
    if(!snapshot)return;
    const path=url.slice(prefix.length);
    return {blob:snapshot.files.get(path),pinned:`https://raw.githubusercontent.com/${repo}/${snapshot.commit}/${path}`};
  }
  let avoided=0,missingJars=0,missingChecksums=0,missingPoms=0,missingModules=0,missingIndexes=0;
  return {
    // Pin build reads only. The public route and cache key retain the registered URL.
    pin(send:typeof fetch){
      if(!snapshots.size)return send;
      return ((url:string,init:RequestInit)=>{
        return send(lookup(url)?.pinned??url,init);
      }) as typeof fetch;
    },
    absent(url:string){
      const match=lookup(url);
      if(!match || match.blob)return false;
      if(url.endsWith('.jar'))missingJars++;
      else if(url.endsWith('.pom'))missingPoms++;
      else if(url.endsWith('.module'))missingModules++;
      else if(url.endsWith('.xml'))missingIndexes++;
      else missingChecksums++;
      return true;
    },
    blob(url:string){return lookup(url)?.blob;},
    canReuse(url:string,size:number){
      const match=lookup(url);
      return !match || match.blob?.size===size;
    },
    matches(url:string,value:string){
      const blob=lookup(url)?.blob;
      if(!blob || blob.size!==value?.length || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value))return false;
      if(createHash('sha1').update(`blob ${value.length}\0${value}`).digest('hex')!==blob.sha)return false;
      avoided++;return true;
    },
    report(){
      if(!path)return;
      console.info(`[trees] checksum requests avoided=${avoided}`);
      console.info(`[trees] snapshots=${snapshots.size} missingJarGetsAvoided=${missingJars} missingChecksumGetsAvoided=${missingChecksums}`);
      console.info(`[trees] missingPomGetsAvoided=${missingPoms} missingModuleGetsAvoided=${missingModules} missingIndexGetsAvoided=${missingIndexes}`);
    }
  };
}

if(import.meta.main){
  const [manifest,out]=Bun.argv.slice(2);
  const input=JSON.parse(readFileSync(manifest,'utf8'));
  const roots=input.projects?.flatMap((p:any)=>p.sources.filter((s:any)=>s.type==='maven').map((s:any)=>s.root))??[];
  const index=await checksumIndex(roots,((url:string,init:RequestInit)=>fetch(url,{...init,headers:{Authorization:`Bearer ${process.env.GH_TOKEN}`}})) as typeof fetch);
  writeFileSync(out,JSON.stringify(index));
}
