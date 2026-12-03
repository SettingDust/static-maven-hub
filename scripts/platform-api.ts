// Only public file facts leave this adapter. API credentials, responses and
// pagination cursors are never part of a candidate or download request.
export type PlatformFile = {version:string; classifier:string; url:string; id:string;
  hashes:Record<string,string>; size?:number; name?:string; description?:string};
type Source = {type:'modrinth';projectId:string}|{type:'curseforge';modId:number};
const mr = 'https://api.modrinth.com/v2/', cf = 'https://api.curseforge.com/v1/';
const cdns = {modrinth:['cdn.modrinth.com'], curseforge:['edge.forgecdn.net','media.forgecdn.net','mediafilez.forgecdn.net']};
const positiveId = (n:unknown):n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
const mrId = (s:unknown):s is string => typeof s === 'string' && /^[A-Za-z0-9]{1,64}$/.test(s);
export const mrProjectRef = (s:unknown):s is string => typeof s === 'string' && /^[\w!@$()`.+,"-]{1,64}$/.test(s) && s!=='.' && s!=='..';

function download(type:Source['type'], raw:unknown):string {
  if(typeof raw !== 'string' || !/^https:\/\/[a-z0-9.-]+\/[^?#\\\s\x00-\x1f\x7f]*\.jar$/.test(raw)) throw Error('Unsafe platform download URL');
  const u = new URL(raw);
  if(!cdns[type].includes(u.hostname) || u.href !== raw) throw Error('Unapproved platform download URL');
  for(const part of u.pathname.slice(1).split('/')) {
    const p = decodeURIComponent(part);
    if(!p || p==='.' || p==='..' || /[/\\\x00-\x1f\x7f]/.test(p)) throw Error('Unsafe CDN path segment');
  }
  return u.href;
}

// URLs are constructed here from validated IDs and integers, not response
// links. Refuse all redirects, including on an authenticated API request.
async function json(url:string, send:typeof fetch, optional:boolean, key?:string) {
  if(key !== undefined && !url.startsWith(cf)) throw Error('Unexpected credential target');
  const headers:Record<string,string> = {'accept':'application/json','accept-encoding':'identity','user-agent':'SettingDust/static-maven-hub'};
  if(key !== undefined) headers['x-api-key'] = key;
  const r = await send(url,{method:'GET',redirect:'manual',credentials:'omit',headers,signal:AbortSignal.timeout(120_000)});
  if(optional && (r.status===404 || r.status===410)) {await r.body?.cancel();return null;}
  if(r.status!==200 || !r.body || r.headers.has('content-range')) {
    await r.body?.cancel();
    // Stop this build. Never retry another page or fall back to another
    // source while rate limited. Report only normalized server timing.
    const raw = r.headers.get('retry-after'); let delay:string|undefined;
    if(raw && /^\d+$/.test(raw)) delay=`${raw} seconds`;
    else if(raw && Number.isFinite(Date.parse(raw))) delay=new Date(Date.parse(raw)).toUTCString();
    throw Error(`Platform API HTTP ${r.status}${r.status===429 && delay ? `; Retry-After: ${delay}` : ''}`);
  }
  const chunks:Uint8Array[]=[]; let size=0;
  for await(const chunk of r.body) {size+=chunk.length;if(size>16*1024*1024) throw Error('Excessive platform metadata');chunks.push(chunk);}
  const length=r.headers.get('content-length');
  if(length!==null && (r.headers.get('content-encoding')||'identity')==='identity' && (!/^\d+$/.test(length) || Number(length)!==size)) throw Error('Incomplete platform metadata');
  let data;
  try {data=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));}
  catch {throw Error('Malformed platform API JSON');}
  if(!data || typeof data!=='object') throw Error('Invalid platform API response');
  return data;
}

function metadata(name:unknown,description:unknown) {
  return {...(typeof name==='string' && name.trim() ? {name}:{}),...(typeof description==='string' && description.trim() ? {description}:{})};
}
function fileSize(size:unknown) {
  if(size===undefined) return {};
  if(!positiveId(size)) throw Error('Invalid platform file size');
  return {size};
}
const lengths:Record<string,number>={sha1:40,sha256:64,sha512:128,md5:32};
function hashes(entries:[string,unknown][]) {
  const result:Record<string,string>={};
  for(const [alg,value] of entries) {
    if(!Object.hasOwn(lengths,alg)) continue;
    if(typeof value!=='string' || value.length!==lengths[alg] || !/^[a-f\d]+$/i.test(value)) throw Error('Malformed platform digest');
    const hex=value.toLowerCase();if(result[alg] && result[alg]!==hex) throw Error('Conflicting platform digests');
    result[alg]=hex;
  }
  return result;
}
const jarName = (s:unknown):s is string => typeof s==='string' && s.length>4 && s.endsWith('.jar') && !/[\/\\\x00-\x1f\x7f]/.test(s);

async function modrinth(ref:string, send:typeof fetch) {
  if(!mrProjectRef(ref)) throw Error('Invalid Modrinth project ID or slug');
  const project=await json(mr+'project/'+encodeURIComponent(ref),send,true);
  if(project===null) return [];
  const ids=project.versions;
  const id=project.id;
  if(!mrId(id) || (id!==ref && project.slug!==ref) || !Array.isArray(ids) || !ids.every(mrId) || new Set(ids).size!==ids.length) throw Error('Invalid Modrinth project or version inventory');
  const result:PlatformFile[]=[];
  for(let i=0;i<ids.length;i+=50) {
    const batch=ids.slice(i,i+50), missing=new Set(batch);
    const releases=await json(mr+'versions?'+new URLSearchParams({ids:JSON.stringify(batch)}),send,false);
    if(!Array.isArray(releases)) throw Error('Invalid Modrinth version batch');
    for(const release of releases) {
      if(release?.project_id!==id || !missing.delete(release.id) || typeof release.version_number!=='string' || !Array.isArray(release.files)) throw Error('Mismatched Modrinth release');
      const files=release.files;
      if(!files.every((f:any)=>typeof f?.primary==='boolean' && typeof f.filename==='string')) throw Error('Incomplete Modrinth file metadata');
      const jars=files.filter((f:any)=>jarName(f.filename));
      const eligible=jars.filter((f:any)=>f.primary);
      if(eligible.length!==1) continue;
      const stem=eligible[0].filename.slice(0,-4);
      if(new Set(jars.map((f:any)=>f.filename)).size!==jars.length) throw Error('Duplicate Modrinth release file');
      for(const f of jars) {
        let classifier='';
        if(!f.primary) {
          if(!f.filename.startsWith(stem+'-')) continue;
          classifier=f.filename.slice(stem.length+1,-4);if(!classifier) continue;
        }
        if(!f.hashes || typeof f.hashes!=='object' || Array.isArray(f.hashes)) throw Error('Missing Modrinth hash inventory');
        result.push({version:release.version_number,classifier,id:JSON.stringify(['modrinth',id,release.id,f.filename]),url:download('modrinth',f.url),
          hashes:hashes(Object.entries(f.hashes)),...fileSize(f.size),...metadata(project.title,project.description)});
      }
    }
    if(missing.size) throw Error('Incomplete Modrinth version batch');
  }
  return result;
}

async function curseforge(id:number, send:typeof fetch) {
  if(!positiveId(id)) throw Error('Invalid CurseForge mod ID');
  const key=process.env.CURSEFORGE_API_KEY;
  if(process.env.CURSEFORGE_DISTRIBUTION_APPROVED!=='true') return [];
  if(!key?.trim()) throw Error('Approved CurseForge use requires a managed API key');
  const base=cf+'mods/'+id, response=await json(base,send,true,key);
  if(response===null) return [];
  const p=response.data;
  if(p?.id!==id) throw Error('Mismatched CurseForge mod');
  if(p.allowModDistribution!==true) return [];
  const result:PlatformFile[]=[], seen=new Set<number>();let index=0,total:number|undefined;
  do {
    const page=await json(`${base}/files?index=${index}&pageSize=50`,send,false,key), {pagination:n,data}=page;
    if(!Array.isArray(data) || n?.index!==index || !positiveId(n.pageSize) || n.pageSize>50 || data.length>n.pageSize || n.resultCount!==data.length ||
       !Number.isSafeInteger(n.totalCount) || n.totalCount<index+data.length || (total!==undefined && total!==n.totalCount) || (!data.length && n.totalCount!==index)) throw Error('Incomplete or unstable CurseForge pagination');
    total=n.totalCount;
    if(n.totalCount>=10_000) throw Error('Cannot establish complete inventory at CurseForge pagination limit');
    for(const f of data) {
      if(f?.modId!==id || !positiveId(f.id) || seen.has(f.id)) throw Error('Mismatched or repeated CurseForge file');seen.add(f.id);
      if(typeof f.isAvailable!=='boolean' || typeof f.isAlternate!=='boolean' || typeof f.fileName!=='string' || !f.fileName ||
         typeof f.displayName!=='string' || !f.displayName || (f.parentProjectFileId!=null && f.parentProjectFileId!==0 && !positiveId(f.parentProjectFileId)) ||
         (f.downloadUrl!=null && typeof f.downloadUrl!=='string')) throw Error('Incomplete CurseForge file eligibility');
      if(!f.isAvailable || f.isAlternate || f.parentProjectFileId || !jarName(f.fileName) || !f.downloadUrl) continue;
      if(!Array.isArray(f.hashes) || !f.hashes.every((h:any)=>positiveId(h?.algo) && typeof h.value==='string' && /^[a-f0-9]+$/i.test(h.value))) throw Error('Incomplete CurseForge file hashes');
      result.push({version:f.displayName,classifier:'',id:JSON.stringify(['curseforge',id,f.id]),url:download('curseforge',f.downloadUrl),
        hashes:hashes(f.hashes.map((h:any)=>[h.algo===1?'sha1':h.algo===2?'md5':'unknown',h.value])),...fileSize(f.fileLength),...metadata(p.name,p.summary)});
    }
    index+=data.length;
  } while(index<total!);
  return result;
}

export async function platformFiles(source:Source,send:typeof fetch):Promise<PlatformFile[]> {
  if(source.type==='modrinth') return modrinth(source.projectId,send);
  if(source.type==='curseforge') return curseforge(source.modId,send);
  throw Error('Unsupported platform');
}
