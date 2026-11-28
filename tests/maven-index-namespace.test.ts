import {test,expect} from 'bun:test';
import {mkdtempSync,writeFileSync,existsSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {generateHosting} from '../scripts/firebase-hosting';
import {authorFixture,projectManifest,metadataPath} from './fixtures/static-author';

const ns='http://maven.apache.org/METADATA/1.1.0';
const cases:[string,string,string,boolean][]=[
  ['no namespace','','',true],
  ['Maven default',` xmlns="${ns}" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"`,'',true],
  ['same nested declaration',` xmlns='${ns}'`,` xmlns='${ns}'`,true],
  ['namespace-like attribute text',` note="name xmlns='urn:foreign'"`,'',true],
  ['foreign root',` xmlns='urn:foreign'`,'',false],
  ['foreign version','',` xmlns='urn:foreign'`,false],
  ['cleared namespace',` xmlns='${ns}'`, ` xmlns=''`,false],
  ['locally rebound namespace','',` xmlns='${ns}'`,false],
  ['duplicate declarations',` xmlns='' xmlns='${ns}'`,'',false],
];
for(const [name,rootAttrs,versionAttrs,ok] of cases)test(`project version index XML: ${name}`,async()=>{
  const root='https://author.example/repo/',repo=authorFixture(),dir=mkdtempSync(join(tmpdir(),'hub-index-ns-'));
  try {
    const source=repo.files.get(metadataPath)!.toString().replace('<metadata>',`<metadata${rootAttrs}>`).replace('<version>',`<version${versionAttrs}>`);
    repo.files.set(metadataPath,Buffer.from(source)); const input=join(dir,'projects.json'),out=join(dir,'release');
    writeFileSync(input,JSON.stringify(projectManifest(root)));
    const send=(async(url:string,init:RequestInit)=>repo.reply(url.slice(root.length),init.method||'GET')) as typeof fetch;
    const build=generateHosting(input,out,send);
    if(ok){await build;expect(readFileSync(join(out,'public/maven',metadataPath),'utf8')).toContain('<version>1.0</version>');}
    else {await expect(build).rejects.toThrow();expect(existsSync(out)).toBe(false);expect(repo.hits.some(hit=>hit.includes('/1.0/'))).toBe(false);}
  }finally{rmSync(dir,{recursive:true,force:true});}
});
