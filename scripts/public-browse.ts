import {copyFileSync, mkdirSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';

// Only approved, materialized files cross this boundary. Raw responses, URLs,
// source headers, filesystem locations and diagnostics are never serialized.
export interface PublishedFile {
  path:string; size:number; source:string; reason:string;
  sha1:string; sha256:string; checked:string[]; moduleChecks?:Record<string,string[]>;
}
type Release={group:string; artifact:string; version:string; files:PublishedFile[]};
const esc=(s:string)=>s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'",'&#39;');
// A long but legal Maven group can span several repository directories. Split
// long encodings into disjoint continuation segments below filesystem limits.
const hex=(s:string)=>Buffer.from(s).toString('hex').match(/.{1,240}/g)!.join('/x-');
const groupUrl=(g:string)=>`/browse/g-${hex(g)}/`;
const projectUrl=(g:string,a:string)=>`${groupUrl(g)}a-${hex(a)}/`;
export const browseVersionUrl=(group:string,artifact:string,version:string)=>`${projectUrl(group,artifact)}v-${hex(version)}/`;
const versionUrl=(r:Release)=>browseVersionUrl(r.group,r.artifact,r.version);
const gav=(r:Release)=>[r.group,r.artifact,r.version].join(':');
const basename=(f:PublishedFile)=>f.path.split('/').at(-1)!;
const hasMain=(r:Release)=>r.files.some(f=>basename(f)===`${r.artifact}-${r.version}.jar`);
const cube='<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"><path d="M12 2 22 7.5v9L12 22 2 16.5v-9zM2 7.5 12 13l10-5.5M12 13v9M7 5l10 5.5"/></svg>';
const search='<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="10" cy="10" r="6.5"/><path d="m15 15 6 6"/></svg>';

function aside(page:string,r?:Release,release=false){
  const title=page==='project'?'项目依赖':page==='version'?'依赖配置':'仓库接入';
  const main=r&&hasMain(r);
  // Some literal Maven paths are also client-side version selectors. Keep the
  // files available without suggesting a dependency that could resolve elsewhere.
  const literal=r&&!(/\+$|^latest\.|^(?:LATEST|RELEASE)$/.test(r.version));
  const dep=!!(main&&literal);
  const context=!r?'Maven 仓库':!main?`仅附件 · ${r.version}（无主 JAR）`:!literal?`仅文件 · ${r.version}（非固定依赖表达式）`:
    page==='project'?`${r.artifact} · ${release?'索引 release':'选定固定版本'} ${r.version}`:`仓库与依赖 · ${r.version}`;
  return `<aside aria-labelledby="cfg" data-repo="${page!=='project'||!dep}" data-gav="${dep?esc(gav(r!)):''}"><h2 id="cfg">${title}</h2><p>${esc(context)}</p><div class="tabs"><button id="m" aria-pressed="false">Maven</button><button id="g" aria-pressed="true">Gradle Kotlin</button></div><span role="status" id="msg"></span><div class="snippet"><button id="copy" aria-label="复制配置" title="复制配置"><svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2"/></svg></button><pre id="code" tabindex="0"></pre></div></aside>`;
}
function crumb(group:string,artifact?:string,version?:string){
  const items=[['构件目录','/'],[group,groupUrl(group)]];
  if(artifact)items.push([artifact,projectUrl(group,artifact)]);
  if(version)items.push([version,'']);
  return `<nav class="crumb" aria-label="当前位置">${items.map(([text,url],i)=>i===items.length-1?`<span aria-current="page">${esc(text)}</span>`:`<a href="${url}">${esc(text)}</a>`).join(' / ')}</nav>`;
}
type DirectoryEntry={group:string; artifact:string; version?:string};
function directory(releases:DirectoryEntry[],group?:string){
  const rows=releases.map(r=>{
    const chips=[[r.group,groupUrl(r.group),'分组'],[r.artifact,projectUrl(r.group,r.artifact),'构件']];
    if(r.version)chips.push([r.version,browseVersionUrl(r.group,r.artifact,r.version),'版本']);
    const coordinate=chips.map(([text])=>text).join(':');
    return `<div class="coords mono" data-coordinate="${esc(coordinate)}">${chips.map(([text,url,label],i)=>`<a class="chip${i===1?' artifact':''}" aria-label="${label}：${esc(text)}" href="${url}">${esc(text)}</a>`).join('<span aria-hidden="true">:</span>')}<a class="row-target" aria-hidden="true" tabindex="-1" href="${projectUrl(r.group,r.artifact)}"></a></div>`;
  });
  return `${group?crumb(group):''}<div class="layout"><section aria-label="构件目录">${group?`<h1 class="list-title">${esc(group)}</h1>`:''}<label class="search">${search}<input type="search" id="q" placeholder="搜索构件坐标" aria-label="搜索构件坐标"></label><div id="result">${rows.join('')}</div><p ${rows.length?'hidden ':''}id="empty" role="status">${rows.length?'没有匹配的项目':'暂无已发布项目'}</p></section>${aside('index')}</div>`;
}
function homeRelease(releases:Release[],index?:Buffer){
  const xml=index?.toString('utf8')??'';
  for(const tag of ['latest','release']){
    const named=xml.match(new RegExp(`<${tag}>([^<]+)</${tag}>`))?.[1];
    const match=releases.find(r=>r.version===named);
    if(match)return match;
  }
}
function intro(nav:string,title:string,detail:string){
  return `<div class="intro">${nav}<h1>${esc(title)}</h1><p class="mono">${esc(detail)}</p></div>`;
}
const versionOrder=new Intl.Collator('en',{numeric:true});
function project(releases:Release[],index?:Buffer){
  // The only input here is the packer's generated (not upstream) index.
  const named=index?.toString('utf8').match(/<release>([^<]+)<\/release>/)?.[1];
  const selected=releases.find(r=>r.version===named)??releases[0];
  const {group,artifact}=selected;
  const sorted=[...releases].sort((a,b)=>versionOrder.compare(b.version,a.version));
  const rows=sorted.map(r=>`<a class="release" href="${versionUrl(r)}"><strong class="mono">${esc(r.version)}</strong><small>${r.files.filter(f=>f.path.endsWith('.jar')).length} 个 JAR 文件</small></a>`);
  return crumb(group,artifact)+`<div class="layout"><section aria-label="版本列表">${rows.join('')}</section>${aside('project',selected,selected.version===named)}</div>`;
}
function fileRow(f:PublishedFile,i:number){
  const name=esc(basename(f));
  const sums=(['sha256','sha1'] as const).map((k,i)=>{
    const alg=i?'SHA-1':'SHA-256';
    return `<div class="sum"><strong>${alg}</strong><button class="copy-sum" aria-label="复制 ${name} 的 ${alg}">复制</button><code>${f[k]}</code></div>`;
  });
  return `<div class="file"><a class="mono" href="/maven/${esc(f.path)}">${name}</a><button class="reveal" aria-label="${name} 的校验值" aria-expanded="false" aria-controls="hash-${i}">校验值 <b aria-hidden="true"><svg width="16" height="16" style="display:block" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg></b></button></div><div class="digest" id="hash-${i}" inert><div><div class="values">${sums.join('')}<small role="status"></small></div></div></div>`;
}
function version(r:Release){
  return crumb(r.group,r.artifact,r.version)+`<div class="layout"><section aria-label="发布文件">${r.files.map(fileRow).join('')}</section>${aside('version',r)}</div>`;
}
function page(pub:string,url:string,kind:string,title:string,content:string){
  const dir=join(pub,url); mkdirSync(dir,{recursive:true});
  writeFileSync(join(dir,'index.html'),`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} · Static Maven Hub</title><link rel="stylesheet" href="/assets/browse.css"><script src="/assets/browse.js" defer></script></head><body data-page="${kind}"><header><div class="bar"><a class="brand" href="/">${cube} Static Maven Hub</a><span class="label">PUBLIC MAVEN REPOSITORY</span></div></header><main>${content}</main><footer><span>Static Maven Hub · 构件索引</span></footer></body></html>\n`,{flag:'wx'});
}
export function writeBrowse(pub:string,files:PublishedFile[],indexes?:Map<string,Buffer>){
  const groups=new Map<string,Map<string,Map<string,Release>>>();
  for(const file of files){
    const segments=file.path.split('/'),[artifact,version]=segments.slice(-3),group=segments.slice(0,-3).join('.');
    const projects=groups.get(group)??new Map<string,Map<string,Release>>();groups.set(group,projects);
    const versions=projects.get(artifact)??new Map<string,Release>();projects.set(artifact,versions);
    const release=versions.get(version)??{group,artifact,version,files:[]};versions.set(version,release);release.files.push(file);
  }
  const assets=join(pub,'assets');mkdirSync(assets);
  for(const name of ['browse.css','browse.js'])copyFileSync(join(import.meta.dir,'browse-assets',name),join(assets,name));
  const all:DirectoryEntry[]=[];
  for(const group of [...groups.keys()].sort()){
    const projects=groups.get(group)!,subset:DirectoryEntry[]=[];
    for(const artifact of [...projects.keys()].sort()){
      const versions=projects.get(artifact)!,releases=[...versions.keys()].sort().map(v=>versions.get(v)!);
      const index=indexes?.get(`${group.replaceAll('.','/')}/${artifact}/maven-metadata.xml`);
      for(const r of releases)page(pub,versionUrl(r),'version',gav(r),version(r));
      subset.push(homeRelease(releases,index)??{group,artifact});
      page(pub,projectUrl(group,artifact),'project',artifact,project(releases,index));
    }
    for(const entry of subset)all.push(entry);
    page(pub,groupUrl(group),'index',group,directory(subset,group));
  }
  page(pub,'/','index','构件目录',directory(all));
}
