import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {lstatSync, readdirSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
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
// A canonical POSIX ustar header: regular files only, fixed mode/uid/gid/time.
// Verification compares the entire header, including type, name and checksum.
function header({path,size}: Entry) {
  check(safe(path) && (path==='firebase.json' || path.startsWith('public/')), `Unexpected hosting path: ${path}`);
  check(Number.isSafeInteger(size) && size>=0 && size<8**11,'Invalid tar file size');
  let name=path, prefix='';
  if(name.length>100) {
    const split=path.indexOf('/',path.length-101);
    check(split>0 && split<=155 && path.length-split-1<=100, `Path exceeds ustar limit: ${path}`);
    prefix=path.slice(0,split); name=path.slice(split+1);
  }
  const h=Buffer.alloc(512), oct=(n:number,width:number)=>n.toString(8).padStart(width-1,'0')+'\0';
  h.write(name,0); h.write(oct(0o644,8),100); h.write(oct(0,8),108); h.write(oct(0,8),116);
  h.write(oct(size,12),124); h.write(oct(0,12),136); h.fill(32,148,156); h.write('0',156);
  h.write('ustar\0',257); h.write('00',263); h.write(prefix,345);
  h.write(oct(h.reduce((a,b)=>a+b,0),7)+' ',148); return h;
}
const padding=(n:number)=>(512-n%512)%512;
export function packSite(site:string, out:string, provenance:Provenance) {
  const files:Entry[]=[], chunks:Buffer[]=[];
  for(const path of collect(site).sort()) {
    const bytes=regular(join(site,path)), f=record(path,bytes);
    files.push(f); chunks.push(header(f),bytes,Buffer.alloc(padding(f.size)));
  }
  const tar=Buffer.concat([...chunks,Buffer.alloc(1024)]);
  writeFileSync(join(out,'hosting.tar'),tar,{flag:'wx'});
  writeFileSync(join(out,'candidate.json'),JSON.stringify({version:1,...provenance,files,archive:record('hosting.tar',tar)},null,2)+'\n',{flag:'wx'});
}
const digest=(s:unknown)=>typeof s==='string' && /^[a-f0-9]{64}$/.test(s);
export function verifyCandidate(out:string) {
  check(lstatSync(out).isDirectory() && readdirSync(out).sort().join('\n')==='candidate.json\nhosting.tar','Unexpected candidate directory contents');
  const m=JSON.parse(regular(join(out,'candidate.json')).toString());
  check(m.version===1 && /^[a-f0-9]{40}([a-f0-9]{24})?$/.test(m.commit) && safe(m.input?.path) && digest(m.input.sha256) && Number.isSafeInteger(m.input.size) && m.input.size>=0,'Invalid source provenance');
  check(typeof m.tools?.bun==='string' && m.tools.bun && typeof m.tools.git==='string' && m.tools.git && ['HEAD','working-tree'].includes(m.tools.packager?.source) && digest(m.tools.packager.sha256),'Invalid tool provenance');
  const tar=regular(join(out,'hosting.tar'));
  check(m.archive?.path==='hosting.tar' && m.archive.size===tar.length && m.archive.sha256===sha(tar),'Archive digest or size mismatch');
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

export function buildCandidate(input:string, target:string) {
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
    const self=regular(import.meta.path), same=blobs.get('scripts/candidate.ts')?.equals(self);
    const site=join(source,'.generated');
    execFileSync(process.execPath,['run','scripts/firebase-hosting.ts',input,site],{cwd:source,stdio:'inherit'});
    const stage=mkdtempSync(join(dirname(out),'.hub-candidate-'));
    try {
      packSite(site,stage,{commit,tools:{bun:Bun.version,git:git('--version').toString().trim(),packager:{source:same?'HEAD':'working-tree',sha256:sha(self)}},input:record(input,manifest)});
      const m=verifyCandidate(stage); absent(); renameSync(stage,out); return m;
    } finally {rmSync(stage,{recursive:true,force:true});}
  } finally {rmSync(source,{recursive:true,force:true});}
}
if(import.meta.main) {
  const [first,second,...extra]=Bun.argv.slice(2);
  check(first && second && !extra.length,'Usage: bun run scripts/candidate.ts MANIFEST NEW_DIRECTORY | verify DIRECTORY');
  const m=first==='verify'?verifyCandidate(second):buildCandidate(first,second);
  console.log(`${m.archive.sha256}  hosting.tar (${m.files.length} files; commit ${m.commit}; packager ${m.tools.packager.source})`);
}
