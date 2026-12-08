import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {lstatSync, readdirSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {basename, dirname, isAbsolute, join, relative, resolve, sep} from 'node:path';
import {childEnvironment, parseObject, validateChoices, type Choices} from './platform-state';
import {tmpdir} from 'node:os';

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const record = (path: string, bytes: Buffer) => ({path, size: bytes.length, sha256: sha(bytes)});
type Entry = ReturnType<typeof record>;
type Provenance = {commit:string; tools:{bun:string; git:string; packager:{source:'HEAD'|'working-tree'; sha256:string}}; input:Entry};
function check(ok: unknown, message: string): asserts ok { if (!ok) throw Error(message); }
function safe(path: string) {
  return typeof path === 'string' && path.split('/').every(s => /^[A-Za-z0-9_+-][A-Za-z0-9_+.~-]*$/.test(s) && !s.endsWith('.') && !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(s));
}
function regular(path:string) {check(lstatSync(path).isFile(), `Expected regular file: ${path}`); return readFileSync(path);}
function collect(dir: string, prefix = ''): string[] {
  return readdirSync(dir,{withFileTypes:true}).flatMap(e => {
    const path=prefix+e.name; check(safe(path), `Unsafe generated path: ${path}`);
    if(e.isDirectory()) return collect(join(dir,e.name),path+'/');
    check(e.isFile(), `Unexpected file type: ${path}`); return [path];
  });
}
function ustarParts(path:string) {
  if(!safe(path) || !(path==='firebase.json' || path.startsWith('public/'))) return undefined;
  if(path.length<=100) return {name:path,prefix:''};
  const split=path.indexOf('/',path.length-101);
  if(split<=0 || split>155 || path.length-split-1>100) return undefined;
  return {name:path.slice(split+1),prefix:path.slice(0,split)};
}
export function canArchivePath(path:string):boolean { return !!ustarParts(path); }
// A canonical POSIX ustar header: regular files only, fixed mode/uid/gid/time.
// Verification compares the entire header, including type, name and checksum.
function header({path,size}: Entry) {
  const parts=ustarParts(path); check(parts,`Unexpected hosting path: ${path}`);
  const {name,prefix}=parts;
  check(Number.isSafeInteger(size) && size>=0 && size<8**11,'Invalid tar file size');
  const h=Buffer.alloc(512), oct=(n:number,width:number)=>n.toString(8).padStart(width-1,'0')+'\0';
  h.write(name,0); h.write(oct(0o644,8),100); h.write(oct(0,8),108); h.write(oct(0,8),116);
  h.write(oct(size,12),124); h.write(oct(0,12),136); h.fill(32,148,156); h.write('0',156);
  h.write('ustar\0',257); h.write('00',263); h.write(prefix,345);
  h.write(oct(h.reduce((a,b)=>a+b,0),7)+' ',148); return h;
}
const padding=(n:number)=>(512-n%512)%512;
type SelectionInput = {site:string; choices:Choices};
export function packSite(site:string, out:string, provenance:Provenance, selected?:SelectionInput) {
  const files:Entry[]=[], chunks:Buffer[]=[];
  for(const path of collect(site).sort()) {
    const bytes=regular(join(site,path)), f=record(path,bytes);
    files.push(f); chunks.push(header(f),bytes,Buffer.alloc(padding(f.size)));
  }
  const tar=Buffer.concat([...chunks,Buffer.alloc(1024)]);
  writeFileSync(join(out,'hosting.tar'),tar,{flag:'wx'});
  const archive=record('hosting.tar',tar);
  let selections: Entry | undefined;
  if (selected) {
    const bytes=Buffer.from(JSON.stringify({version:1,site:selected.site,archiveSha256:archive.sha256,choices:validateChoices(selected.choices)},null,2)+'\n');
    selections=record('selections.json',bytes);
    writeFileSync(join(out,selections.path),bytes,{flag:'wx',mode:0o600});
  }
  writeFileSync(join(out,'candidate.json'),JSON.stringify({version:selected?2:1,...provenance,files,archive,selections},null,2)+'\n',{flag:'wx'});
}
const digest=(s:unknown)=>typeof s==='string' && /^[a-f0-9]{64}$/.test(s);
export function verifyCandidate(out:string) {
  check(lstatSync(out).isDirectory(),'Expected candidate directory');
  const names=readdirSync(out).sort().join('\n');
  check(['candidate.json\nhosting.tar','candidate.json\nhosting.tar\nselections.json'].includes(names),'Unexpected candidate directory contents');
  const m=parseObject(regular(join(out,'candidate.json')));
  check((m.version===1 && !m.selections && !names.endsWith('selections.json')) || (m.version===2 && names.endsWith('selections.json')), 'Invalid candidate version or missing selections');
  check(/^[a-f0-9]{40}([a-f0-9]{24})?$/.test(m.commit) && safe(m.input?.path) && digest(m.input.sha256) && Number.isSafeInteger(m.input.size) && m.input.size>=0,'Invalid source provenance');
  check(typeof m.tools?.bun==='string' && m.tools.bun && typeof m.tools.git==='string' && m.tools.git && ['HEAD','working-tree'].includes(m.tools.packager?.source) && digest(m.tools.packager.sha256),'Invalid tool provenance');
  const tar=regular(join(out,'hosting.tar'));
  check(m.archive?.path==='hosting.tar' && m.archive.size===tar.length && m.archive.sha256===sha(tar),'Archive digest or size mismatch');
  if (m.version===2) selectionList(out,m);
  check(Array.isArray(m.files) && m.files[0]?.path==='firebase.json' && m.files.length>=2,'Missing hosting files');
  const paths=new Set<string>(), dirs=new Set<string>(); let offset=0, last='';
  for(const f of m.files) {
    const h=header(f), key=f.path.toLowerCase();
    check(f.path>last && !paths.has(key) && !dirs.has(key),'Duplicate or unordered hosting path');
    for(let i=key.indexOf('/');i>=0;i=key.indexOf('/',i+1)) {const d=key.slice(0,i); check(!paths.has(d),'File/directory collision'); dirs.add(d);}
    paths.add(key); last=f.path;
    check(tar.subarray(offset,offset+512).equals(h),'Unexpected tar header'); offset+=512;
    const bytes=tar.subarray(offset,offset+f.size); check(bytes.length===f.size && sha(bytes)===f.sha256,'File digest mismatch: '+f.path); offset+=f.size;
    const pad=padding(f.size); check(tar.subarray(offset,offset+pad).equals(Buffer.alloc(pad)),'Invalid tar padding'); offset+=pad;
  }
  check(tar.subarray(offset).equals(Buffer.alloc(1024)), 'Unexpected tar trailer'); return m;
}

const siteId=(id:unknown)=>typeof id==='string' && /^[a-z0-9][a-z0-9-]{0,62}$/.test(id) && safe(id);
const sameKeys=(o:object, keys:string[])=>Object.keys(o).sort().join('\n')===keys.sort().join('\n');
function selectionList(dir:string,m:Record<string,any>) {
  const bytes=regular(join(dir,'selections.json'));
  check(m.selections?.path==='selections.json' && m.selections.sha256===sha(bytes) && m.selections.size===bytes.length,'Selection digest or size mismatch');
  const list=parseObject(bytes);
  check(sameKeys(list,['version','site','archiveSha256','choices']) && list.version===1 && siteId(list.site) && list.archiveSha256===m.archive.sha256,'Invalid selection binding');
  return {site:list.site,choices:validateChoices(list.choices)};
}

type Activation = {site:string;stateRoot:string;active?:string;previous?:string;first?:boolean};
function within(root:string,path:string) {
  const rel=relative(root,path); return !isAbsolute(rel) && rel!=='..' && !rel.startsWith('..'+sep);
}
function activeHistory(options:Activation,root:string,out:string) {
  const {site,stateRoot,first,active,previous}=options;
  check(siteId(site) && isAbsolute(stateRoot) && lstatSync(stateRoot).isDirectory(),'Expected site ID and absolute existing trusted publisher directory');
  const trusted=realpathSync(stateRoot);
  const repo=realpathSync(root), destination=join(realpathSync(dirname(out)),basename(out));
  check(!within(repo,trusted) && !within(trusted,repo) && !within(trusted,destination),'Separate publisher state from repository and candidate output');
  const pointer=join(trusted,`${site}.activation.json`);
  const read=()=>lstatSync(pointer,{throwIfNoEntry:false}) ? regular(pointer) : undefined;
  const observed=read();
  const recheck=()=>{
    const current=read();
    check(observed ? current && observed.equals(current) : current===undefined,'Activation changed during candidate build');
  };
  if (first) {
    check(!active && !previous && observed===undefined,'First build requires no active record');
    return {choices:{} as Choices,recheck};
  }
  check(active && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(active) && previous && observed,'Missing current release, previous candidate or activation record');
  const p=parseObject(observed);
  check(sameKeys(p,['version','site','release','archiveSha256','selectionsSha256']) && p.version===1 && p.site===site && p.release===active && digest(p.archiveSha256) && digest(p.selectionsSha256),'Invalid activation record or unexpected site/release');
  const m=verifyCandidate(previous);
  check(m.version===2 && m.archive.sha256===p.archiveSha256 && m.selections.sha256===p.selectionsSha256,'Activated digests do not match previous candidate');
  const list=selectionList(previous,m); // Rehash the exact bytes whose choices enter generation.
  check(list.site===site,'Previous candidate belongs to a different site');
  return {choices:list.choices,recheck};
}

export function buildCandidate(input:string, target:string, options?:Activation) {
  check(safe(input),'Manifest must be a repository-relative path'); const out=resolve(target);
  const absent=()=>check(!lstatSync(out,{throwIfNoEntry:false}),'Output must be a new directory'); absent();
  const git=(...args:string[])=>execFileSync('git',args,{maxBuffer:128*1024*1024});
  const root=git('rev-parse','--show-toplevel').toString().trim();
  const commit=git('-C',root,'rev-parse','--verify','HEAD^{commit}').toString().trim();
  const source=mkdtempSync(join(tmpdir(),'hub-source-'));
  try {
    const rows=git('-C',root,'ls-tree','-rz',commit,'--','scripts',input).toString().split('\0').filter(Boolean);
    const blobs=new Map<string,Buffer>();
    for(const row of rows) {
      const match=/^100(?:644|755) blob ([0-9a-f]+)\t(.+)$/.exec(row);
      check(match && safe(match[2]),'Expected tracked regular source files'); const [,oid,path]=match;
      const b=git('-C',root,'cat-file','blob',oid); blobs.set(path,b);
      const dst=join(source,path); mkdirSync(dirname(dst),{recursive:true}); writeFileSync(dst,b,{flag:'wx'});
    }
    const manifest=blobs.get(input); check(manifest,'Manifest not tracked in HEAD');
    const self=regular(import.meta.path);
    const same=blobs.get('scripts/candidate.ts')?.equals(self) && blobs.get('scripts/platform-state.ts')?.equals(regular(join(import.meta.dir,'platform-state.ts')));
    const site=join(source,'.generated');
    const parsed=JSON.parse(manifest.toString());
    const platform=parsed?.version===2 && Array.isArray(parsed.projects) && parsed.projects.some((p:any)=>Array.isArray(p?.sources) && p.sources.some((s:any)=>s?.type==='modrinth' || s?.type==='curseforge'));
    check(!platform || options,'Platform manifest requires explicit activation context');
    check(!options || (parsed?.version===2 && Array.isArray(parsed.projects)),'Activation context requires a version 2 project manifest');
    const history=options && activeHistory(options,root,out);
    const io=history && platform ? join(source,'.platform-io') : undefined;
    if (io && history) {mkdirSync(io,{mode:0o700});writeFileSync(join(io,'history.json'),JSON.stringify(history.choices),{flag:'wx',mode:0o600});}
    execFileSync(process.execPath,['run','scripts/firebase-hosting.ts',input,site,...(process.env.HUB_WARN_ON_ERROR==='1'?['--warn-on-error']:[])],{cwd:source,stdio:'inherit',env:childEnvironment(io)});
    const selected=options ? {site:options.site,choices:io ? validateChoices(parseObject(regular(join(io,'choices.json')))) : {}} : undefined;
    const stage=mkdtempSync(join(dirname(out),'.hub-candidate-'));
    try {
      const packStart=performance.now();
      packSite(site,stage,{commit,tools:{bun:Bun.version,git:git('--version').toString().trim(),packager:{source:same?'HEAD':'working-tree',sha256:sha(self)}},input:record(input,manifest)},selected);
      const verifyStart=performance.now();
      console.info(`[timing] Archive packaging: ${((verifyStart-packStart)/1000).toFixed(2)} s`);
      const m=verifyCandidate(stage);
      console.info(`[timing] Packaged candidate verification: ${((performance.now()-verifyStart)/1000).toFixed(2)} s`);
      history?.recheck(); absent(); renameSync(stage,out); return m;
    } finally {rmSync(stage,{recursive:true,force:true});}
  } finally {rmSync(source,{recursive:true,force:true});}
}
if(import.meta.main) {
  const [first,second,...extra]=Bun.argv.slice(2);
  const usage='Usage: bun run scripts/candidate.ts MANIFEST NEW_DIRECTORY [--site SITE --state-root ABS_DIR (--first | --active RELEASE --previous CANDIDATE_DIR)] | verify DIRECTORY';
  check(first && second && (first!=='verify' || !extra.length),usage);
  let options:Activation|undefined;
  if (extra.length) {
    check(extra[0]==='--site' && extra[2]==='--state-root' && ((extra.length===5 && extra[4]==='--first') || (extra.length===8 && extra[4]==='--active' && extra[6]==='--previous')),usage);
    options={site:extra[1],stateRoot:extra[3],first:extra[4]==='--first',active:extra[5],previous:extra[7]};
  }
  const m=first==='verify'?verifyCandidate(second):buildCandidate(first,second,options);
  console.log(`${m.archive.sha256}  hosting.tar (${m.files.length} files; commit ${m.commit}; packager ${m.tools.packager.source})`);
}
