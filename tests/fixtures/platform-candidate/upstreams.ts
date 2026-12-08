import {createHash} from 'node:crypto';

export const mr={type:'modrinth',projectId:'Fixture1'}, cf={type:'curseforge',modId:4321};
export const author={type:'maven',root:'https://author.example.test/repo/'};
export const ga='org/example/demo', base=`${ga}/1.0/demo-1.0`;
export const mrApi='https://api.modrinth.com/v2/project/Fixture1';
export const mrVersions='https://api.modrinth.com/v2/versions?ids='+encodeURIComponent('["Release1"]');
export const cfApi='https://api.curseforge.com/v1/mods/4321', cfFiles=cfApi+'/files?index=0&pageSize=50';
const mrCdn='https://cdn.modrinth.com/data/Fixture1/versions/Release1/';
export const primary=mrCdn+'demo-1.0.jar', attachment=mrCdn+'demo-1.0-debug-symbols.jar';
export const cfJar='https://edge.forgecdn.net/files/1000/123/cf-original.jar';
export const name='A & B <project>', description='A < B & C';
export const pom='<?xml version="1.0" encoding="UTF-8"?>\r\n<project><!-- original -->\r\n<modelVersion>4.0.0</modelVersion><groupId>org.example</groupId><artifactId>demo</artifactId><version>1.0</version></project>\r\n';
export const hash=(alg:string,b:Uint8Array|string)=>createHash(alg).update(b).digest('hex');
function jar(label:string){const b=Buffer.alloc(22);b.writeUInt32LE(0x06054b50);b.writeUInt16LE(label.length,20);return Buffer.concat([b,Buffer.from(label)]);}
export const recoveredAttachment=author.root+base+'-debug-symbols.jar';
export const jars=new Map([[primary,jar('MR primary')],[attachment,jar('MR classifier')],[cfJar,jar('CF primary')],[author.root+base+'.jar',jar('author main')],[recoveredAttachment,jar('author classifier')]]);
export type Settings={mrEmpty?:boolean; noLabels?:boolean; fields?:'name'|'none'; permission?:false|'unknown'; missingUrl?:boolean; badHash?:boolean; badCF?:boolean; restoredAttachment?:boolean; authorMain?:boolean; authorStatus?:number; noPom?:boolean; cfNextFailure?:boolean};
export type Reply={status:number; body?:string; headers?:Record<string,string>};
export function upstreams(s:Settings={}){
  const routes:Record<string,Reply>={};
  const put=(url:string,bytes?:Buffer|string,status=200,headers?:Record<string,string>)=>{routes[url]={status,body:bytes===undefined?undefined:Buffer.from(bytes).toString('base64'),headers};};
  const json=(url:string,data:unknown)=>put(url,JSON.stringify(data));
  json(mrApi,{id:mr.projectId,versions:s.mrEmpty?[]:['Release1'],title:s.fields==='none'?undefined:name,description:s.fields?undefined:description});
  const files=[primary,attachment].map((url,i)=>{const b=jars.get(url)!;return {filename:url.split('/').at(-1),url,primary:i===0,size:b.length,hashes:{sha1:s.badHash&&i===0?'0'.repeat(40):hash('sha1',b),sha512:hash('sha512',b)}};});
  json(mrVersions,[{id:'Release1',project_id:mr.projectId,version_number:'1.0',loaders:s.noLabels?undefined:['fabric'],dependencies:[{project_id:'OtherMod',dependency_type:'required'}],files:s.restoredAttachment?files.slice(0,1):files}]);
  json(cfApi,{data:{id:cf.modId,allowModDistribution:s.permission==='unknown'?undefined:s.permission??true,name,summary:description}});
  const b=jars.get(cfJar)!;
  json(cfFiles,{data:[{id:1000123,modId:cf.modId,isAvailable:true,isAlternate:false,displayName:'1.0',fileName:'cf-original.jar',downloadUrl:s.missingUrl?null:cfJar,fileLength:b.length,hashes:[{algo:1,value:s.badCF?'f'.repeat(40):hash('sha1',b)}]}],pagination:{index:0,pageSize:50,resultCount:1,totalCount:s.cfNextFailure?2:1}});
  if(s.cfNextFailure)put(cfApi+'/files?index=1&pageSize=50',undefined,503);
  for(const [url,bytes] of jars){put(url,bytes);for(const alg of ['sha1','sha256'])put(url+'.'+alg,undefined,404);}
  const index=author.root+ga+'/maven-metadata.xml';
  put(index,`<metadata><groupId>org.example</groupId><artifactId>demo</artifactId><versioning><versions><version>1.0</version></versions></versioning></metadata>`);
  put(author.root+base+'.pom',s.noPom?undefined:pom,s.noPom?404:200);
  for(const key of [index,author.root+base+'.pom'])for(const alg of ['sha1','sha256'])put(key+'.'+alg,undefined,404);
  for(const suffix of ['.module','-sources.jar'])put(author.root+base+suffix,undefined,404);
  if(!s.restoredAttachment)put(recoveredAttachment,undefined,404);
  for(const alg of ['sha1','sha256'])put(author.root+base+'-sources.jar.'+alg,undefined,404);
  if(!s.authorMain)put(author.root+base+'.jar',undefined,s.authorStatus??404,{'retry-after':'0'});
  return routes;
}
