import {expect,test} from 'bun:test';
import {mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {buildCandidate,packSite,verifyCandidate} from '../scripts/candidate';

function fixture(fn:(out:string,site:string)=>void) {
  const d=mkdtempSync(join(tmpdir(),'hub-candidate-test-')), out=join(d,'out'),site=join(d,'site');
  try {
    mkdirSync(out); mkdirSync(join(site,'public'),{recursive:true}); writeFileSync(join(site,'firebase.json'),'{}'); writeFileSync(join(site,'public','index.html'),'test');
    packSite(site,out,{commit:'1'.repeat(40),tools:{bun:'test',git:'test',packager:{source:'working-tree',sha256:'a'.repeat(64)}},input:{path:'mappings/example.json',size:2,sha256:'b'.repeat(64)}}); fn(out,site);
  } finally {rmSync(d,{recursive:true,force:true});}
}
test('candidate tar is independently readable, with only deployable files', async()=>{
  let tar!:Buffer; fixture(out=>{const m=verifyCandidate(out); expect(m.tools.packager.source).toBe('working-tree'); tar=readFileSync(join(out,m.archive.path));});
  const files=await new Bun.Archive(tar).files(); expect([...files.keys()].sort()).toEqual(['firebase.json','public/index.html']); expect(await files.get('public/index.html')!.text()).toBe('test');
});
test('reject modified payload even after recomputing archive hash',()=>fixture(out=>{
  const m=verifyCandidate(out), path=join(out,'hosting.tar'), b=readFileSync(path); b[512]^=1; writeFileSync(path,b);
  expect(()=>verifyCandidate(out)).toThrow('Archive digest'); m.archive.sha256=createHash('sha256').update(b).digest('hex'); writeFileSync(join(out,'candidate.json'),JSON.stringify(m)); expect(()=>verifyCandidate(out)).toThrow('File digest');
}));
test('forbid non-hosting paths, omissions and extra output',()=>fixture((out,site)=>{
  const m=verifyCandidate(out); m.files[1].path='public/../private'; writeFileSync(join(out,'candidate.json'),JSON.stringify(m)); expect(()=>verifyCandidate(out)).toThrow('hosting path');
  writeFileSync(join(out,'unexpected'),''); expect(()=>verifyCandidate(out)).toThrow('directory contents');
  expect(()=>buildCandidate('mappings/example.json',site)).toThrow('new directory');
}));
test('missing or non-relative input leaves no candidate',()=>fixture(out=>{
  const target=join(out,'new'); expect(()=>buildCandidate('../private',target)).toThrow('repository-relative');
  expect(()=>buildCandidate('mappings/not-a-committed-input.json',target)).toThrow('not tracked'); expect(existsSync(target)).toBe(false);
}));
