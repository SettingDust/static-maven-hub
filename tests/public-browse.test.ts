import {expect,test} from 'bun:test';
import {existsSync,mkdtempSync,mkdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {generateHosting} from '../scripts/firebase-hosting';
import {writeBrowse} from '../scripts/public-browse';
import {authorFixture,first,next,projectManifest} from './fixtures/static-author';

const root='https://author.example/repo/';
const hex=(s:string)=>Buffer.from(s).toString('hex');
const route=(g:string,a?:string,v?:string)=>`browse/g-${hex(g)}/`+(a?`a-${hex(a)}/`:'')+(v?`v-${hex(v)}/`:'');
const html=(pub:string,url='')=>readFileSync(join(pub,url,'index.html'),'utf8');
const workspace=async(fn:(temp:string)=>Promise<void>)=>{
  const temp=mkdtempSync(join(tmpdir(),'hub-browse-test-'));
  try{await fn(temp);}finally{rmSync(temp,{recursive:true,force:true});}
};

test('v1 groups exact GAVs, handles reserved-looking names and suppresses main dependencies for attachments',()=>workspace(async temp=>{
  const a=authorFixture(), versions=['2.0','1.0'];
  const paths=[...versions.map(v=>`org/one/demo/${v}/demo-${v}.jar`),'org/two/demo/2.0/demo-2.0.jar',
    'org/two/index.html/index.html/index.html-index.html-sources.jar','org/two/demo/1.+/demo-1.+.jar'];
  const files=paths.map(path=>({path,url:root+'origin-private-path.jar'}));
  const manifest=join(temp,'input.json');writeFileSync(manifest,JSON.stringify({version:1,approvedRoots:[root],files}));
  const send=(async(url:string)=>url.endsWith('.jar')?new Response(a.main):new Response(null,{status:410})) as typeof fetch;
  const pub=join(await generateHosting(manifest,join(temp,'before'),send),'public'),home=html(pub);
  expect([...home.matchAll(/data-coordinate=/g)]).toHaveLength(3);
  expect(home).toContain('data-coordinate="org.one:demo"');
  expect(home).not.toContain('aria-label="版本：');
  expect(home).not.toContain('全部项目');expect(html(pub,route('org.one'))).toContain('<h1 class="list-title">org.one</h1>');
  expect(html(pub,route('org.one'))).not.toContain('org.two');
  const project=html(pub,route('org.one','demo'));
  expect(project).toContain('选定固定版本 1.0');expect(project).toContain('data-repo="false" data-gav="org.one:demo:1.0"');
  expect([...project.matchAll(/<strong class="mono">([^<]+)<\/strong>/g)].map(m=>m[1])).toEqual(['2.0','1.0']);
  for(const page of [route('org.two','index.html'), route('org.two','index.html','index.html')]){
    const text=html(pub,page);expect(text).toContain('仅附件');expect(text).toContain('data-repo="true" data-gav=""');
  }
  const version=html(pub,route('org.two','index.html','index.html'));
  expect(version).toContain('href="/maven/'+paths[3]+'"');expect(version).not.toContain('origin-private-path');
  expect(html(pub,route('org.two','demo','1.+'))).toContain('非固定依赖表达式');
  expect(existsSync(join(pub,'maven/org/one/demo/maven-metadata.xml'))).toBe(false);
  writeFileSync(manifest,JSON.stringify({version:1,approvedRoots:[root],files:files.slice(0,1)}));
  const after=join(await generateHosting(manifest,join(temp,'after'),send),'public');
  expect(existsSync(join(after,route('org.one','demo','1.0')))).toBe(false);
  expect(existsSync(join(after,route('org.two')))).toBe(false);expect(html(after,route('org.one','demo'))).toContain('选定固定版本 2.0');
}));

test('v2 exposes only materialized files and their two exact published digests',()=>workspace(async temp=>{
  const a=authorFixture();a.grow();const manifest=join(temp,'input.json');writeFileSync(manifest,JSON.stringify(projectManifest(root)));
  const send=(async(url:string,opts:RequestInit)=>a.reply(url.slice(root.length),opts.method!)) as typeof fetch;
  const pub=join(await generateHosting(manifest,join(temp,'pack'),send),'public');
  const version=html(pub,route('org.example','demo','1.0'));
  expect(version).not.toContain('unknown.jar');expect(version).not.toContain(next+'.jar');
  for(const path of [first+'.jar',first+'-runtime.jar',first+'.pom',first+'.module',first+'-sources.jar']){
    expect(version).toContain(`href="/maven/${path}"`);
    for(const alg of ['sha1','sha256'])expect(version).toContain('<code>'+readFileSync(join(pub,'maven',path+'.'+alg),'utf8').trim()+'</code>');
  }
  const panels=[...version.matchAll(/<div class="values">(.*?)<small role="status"><\/small>/g)];
  expect(panels).toHaveLength(5);
  for(const [,body] of panels)expect(body).toMatch(/^(<div class="sum"><strong>SHA-256<\/strong><button [^>]+>复制<\/button><code>[a-f0-9]{64}<\/code><\/div>)(<div class="sum"><strong>SHA-1<\/strong><button [^>]+>复制<\/button><code>[a-f0-9]{40}<\/code><\/div>)$/);
  for(const hidden of ['作者来源','已核对作者摘要','选取依据','构建时已读取','author.example'])expect(version).not.toContain(hidden);
  expect(html(pub,route('org.example','demo'))).toContain('选定固定版本 1.0');
  expect(html(pub)).not.toContain('PreloadingTricks');expect(a.hits.filter(h=>h==='GET '+first+'.jar')).toHaveLength(1);
}));

test('published release wins only if present, and long identifiers retain distinct reachable routes',()=>workspace(async temp=>{
  const groups=['a'.repeat(120),'a'.repeat(121)],file={source:'author.example',size:22,checked:[],sha1:'a'.repeat(40),sha256:'b'.repeat(64),reason:'测试'};
  const files=groups.flatMap(g=>['1','2','10'].map(v=>({...file,path:`${g}/demo/${v}/demo-${v}.jar`})));
  const indexes=new Map(groups.map((g,i)=>[`${g}/demo/maven-metadata.xml`,Buffer.from(`<metadata><versioning><release>${i?'9':'2'}</release></versioning></metadata>`)]));
  const pub=join(temp,'public');mkdirSync(pub);writeBrowse(pub,files,indexes);
  expect(html(pub)).toContain(`data-coordinate="${groups[0]}:demo:2"`);
  expect(html(pub)).toContain(`data-coordinate="${groups[1]}:demo"`);
  const groupLinks=[...html(pub).matchAll(/aria-label="分组：([^"]+)" href="([^"]+)"/g)];
  expect(groupLinks).toHaveLength(2);
  for(const [,g,url] of groupLinks){
    const groupPage=html(pub,url);
    const groupRows=[...groupPage.matchAll(/data-coordinate="([^"]+)"/g)].map(m=>m[1]);
    expect(groupRows).toEqual([g===groups[0]?`${g}:demo:2`:`${g}:demo`]);
    const projectLink=groupPage.match(/aria-label="构件：demo" href="([^"]+)"/)![1];
    const versions=[...html(pub,projectLink).matchAll(/<strong class="mono">([^<]+)<\/strong>/g)].map(m=>m[1]);
    expect(versions).toEqual(['10','2','1']);
  }
  const links=[...html(pub).matchAll(/aria-label="构件：demo" href="([^"]+)"/g)].map(m=>m[1]);
  expect(new Set(links).size).toBe(2);expect(html(pub,links[0])).toContain('索引 release 2');
  expect(html(pub,links.at(-1)!)).toContain('选定固定版本 1');
}));
