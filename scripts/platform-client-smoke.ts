// Run: bun run scripts/platform-client-smoke.ts CANDIDATE [--clients]
// --baseline-v2: fixed author's 3.7.4 index. --mixed --main: normative 3.7.3 sample.
// Reads the verified archive through Firebase Hosting Emulator; never deploys.
// Requires port 5000, Bun and Firebase CLI. For clients: Maven/Gradle, JDK,
// MAVEN_HOME. SMOKE_SOCKS_PORT optionally uses an existing loopback SOCKS proxy.
// Output is retained under the printed evidence directory. Public origin methods
// are observed client-side; server-side method logs require a controlled origin.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';
import {verifyCandidate} from './candidate';
import {withHosting} from './firebase-smoke';

const group='settingdust.preloading_tricks', artifact='PreloadingTricks';
const fixture=(version:string)=>({version,ga:group.replaceAll('.','/')+'/'+artifact+'/'+version+'/',stem:artifact+'-'+version});
const pinned='fc270a364f888a432c3d29051cf999752117650c';
const variants=['','-platform-fabric','-platform-forge-modlauncher','-platform-neoforge-modlauncher','-platform-neoforge-fancy-mod-loader'];
const digest=(b:Uint8Array,alg='sha256')=>createHash(alg).update(b).digest('hex');
async function request(url:string,method='GET') {
  return fetch(url,{method,redirect:'manual',credentials:'omit',headers:{'User-Agent':'static-maven-hub/local-acceptance','Accept-Encoding':'identity'},signal:AbortSignal.timeout(120000)});
}
async function bytes(url:string){const r=await request(url);assert.equal(r.status,200,url);return Buffer.from(await r.arrayBuffer());}

async function clients(root:string,repo:string,hashes:Map<string,string>,reverse:boolean,{version,ga,stem}:ReturnType<typeof fixture>) {
  const win=process.platform==='win32',preferred='D:/Applications/Scoop/apps/intellij-jbr25-sdk-jcef/current';
  const java=win&&existsSync(preferred)?preferred:process.env.JAVA_HOME;
  const mvnHome=process.env.MAVEN_HOME||process.env.M2_HOME;
  assert.ok(java&&mvnHome,'Set JAVA_HOME and MAVEN_HOME');
  const env={...process.env,JAVA_HOME:java,GRADLE_USER_HOME:join(root,'gradle-home'),MAVEN_ARGS:'',MAVEN_OPTS:'',JAVA_TOOL_OPTIONS:'',_JAVA_OPTIONS:'',JDK_JAVA_OPTIONS:''};
  const proxy=process.env.HTTPS_PROXY||process.env.https_proxy;
  const jvm:string[]=[];let proxyXml='';
  // Some Maven transports bypass their repository proxy on cross-host redirects.
  const socks=process.env.SMOKE_SOCKS_PORT;
  if(socks){assert.match(socks,/^\d{1,5}$/);assert.ok(+socks>0&&+socks<65536);env.MAVEN_OPTS=`-DsocksProxyHost=127.0.0.1 -DsocksProxyPort=${socks}`;}
  if(proxy){const p=new URL(proxy);assert.ok(['127.0.0.1','localhost'].includes(p.hostname)&&p.protocol==='http:'&&!p.username&&!p.password,'Only an unauthenticated local HTTP proxy is supported');
    jvm.push('-Dhttps.proxyHost='+p.hostname,'-Dhttps.proxyPort='+(p.port||80),'-Dhttp.nonProxyHosts=127.0.0.1');
    proxyXml=`<proxies><proxy><id>local</id><active>true</active><protocol>http</protocol><host>${p.hostname}</host><port>${p.port||80}</port><nonProxyHosts>127.*|localhost</nonProxyHosts></proxy></proxies>`;
  }
  async function run(cmd:string,args:string[],label:string) {
    const p=Bun.spawn([cmd,...args],{cwd:root,env,stdout:'pipe',stderr:'pipe'});
    const [code,out,err]=await Promise.all([p.exited,new Response(p.stdout).text(),new Response(p.stderr).text()]);
    writeFileSync(join(root,label+'.log'),out+'\n'+err); assert.equal(code,0,`${label}: ${root}\n${(out+'\n'+err).slice(-2000)}`);
  }
  async function maven(){
    // As in browse-clients: tool-only local Mojo requests runtime resolution;
    // application artifacts are never executed or seeded in the empty cache.
    const cls=join(root,'classes'),desc=join(cls,'META-INF/maven'),toolRepo=join(root,'probe-repo'),plugin=join(toolRepo,'fixture/probe/1');
    mkdirSync(desc,{recursive:true});mkdirSync(plugin,{recursive:true});
    const coord='<groupId>fixture</groupId><artifactId>probe</artifactId><version>1</version>';
    writeFileSync(join(root,'Probe.java'),'public class Probe extends org.apache.maven.plugin.AbstractMojo {public void execute(){}}');
    const exe=(n:string)=>join(java!,'bin',win?n+'.exe':n);
    await run(exe('javac'),['-cp',join(mvnHome!,'lib','*'),'-d',cls,'Probe.java'],'javac');
    writeFileSync(join(desc,'plugin.xml'),`<plugin><name>Probe</name><description>Local only</description>${coord}<goalPrefix>probe</goalPrefix><requiredMavenVersion>3.9.0</requiredMavenVersion><mojos><mojo><goal>resolve</goal><description>Resolve dependencies</description><requiresDependencyResolution>runtime</requiresDependencyResolution><implementation>Probe</implementation><language>java</language><instantiationStrategy>per-lookup</instantiationStrategy><executionStrategy>once-per-session</executionStrategy></mojo></mojos></plugin>`);
    writeFileSync(join(plugin,'probe-1.pom'),`<project><modelVersion>4.0.0</modelVersion>${coord}<packaging>maven-plugin</packaging></project>`);
    await run(exe('jar'),['cf',join(plugin,'probe-1.jar'),'-C',cls,'.'],'jar');
    for(const ext of ['pom','jar']){const f=join(plugin,'probe-1.'+ext);writeFileSync(f+'.sha1',digest(readFileSync(f),'sha1'));}
    writeFileSync(join(root,'settings.xml'),`<settings>${proxyXml}<mirrors><mirror><id>candidate</id><mirrorOf>*,!probe</mirrorOf><url>${repo}</url></mirror></mirrors></settings>`);
    writeFileSync(join(root,'pom.xml'),`<project><modelVersion>4.0.0</modelVersion><groupId>fixture</groupId><artifactId>consumer</artifactId><version>1</version><pluginRepositories><pluginRepository><id>probe</id><url>${pathToFileURL(toolRepo).href}</url></pluginRepository></pluginRepositories><dependencies><dependency><groupId>${group}</groupId><artifactId>${artifact}</artifactId><version>${version}</version><exclusions><exclusion><groupId>*</groupId><artifactId>*</artifactId></exclusion></exclusions></dependency></dependencies></project>`);
    await run(win?'mvn.cmd':'mvn',['-B','-C','-gs','settings.xml','-s','settings.xml','-Dmaven.repo.local='+join(root,'m2'),'fixture:probe:1:resolve'],'maven');
    for(const ext of ['jar','pom'])assert.equal(digest(readFileSync(join(root,'m2',ga,stem+'.'+ext))),hashes.get(stem+'.'+ext));
  }
  async function gradle(){
    writeFileSync(join(root,'settings.gradle'),"rootProject.name='candidate-smoke'\n");
    const configs=variants.map((s,i)=>`def c${i}=configurations.create('v${i}') { canBeConsumed=false; canBeResolved=true; transitive=false; attributes { attribute(Usage.USAGE_ATTRIBUTE,objects.named(Usage,Usage.JAVA_RUNTIME)); attribute(Attribute.of('earth.terrarium.cloche.modLoader',String),'${s?s.split('-')[2]:'common'}') } }; dependencies.add('v${i}','${group}:${artifact}:${version}') ${s?`{ capabilities { requireCapability('${group}:${artifact}${s}') } }`:''}`).join('\n');
    writeFileSync(join(root,'build.gradle'),`repositories { maven { url=uri('${repo}'); allowInsecureProtocol=true; metadataSources { gradleMetadata() } } }\n${configs}\ntasks.register('checkVariants') { doLast { ${variants.map((s,i)=>`def f${i}=c${i}.singleFile; assert f${i}.name=='${stem+s}.jar'; file('v${i}.sha256').text=java.security.MessageDigest.getInstance('SHA-256').digest(f${i}.bytes).encodeHex().toString()`).join('\n')} } }`);
    await run(win?'gradle.cmd':'gradle',['--no-daemon','--console=plain','--max-workers=1',...jvm,'checkVariants'],'gradle');
    variants.forEach((s,i)=>assert.equal(readFileSync(join(root,`v${i}.sha256`),'utf8'),hashes.get(stem+s+'.jar')));
  }
  for(const start of reverse?[gradle,maven]:[maven,gradle])await start();
}

export async function smoke(directory:string,flags:string[]) {
  assert.ok(flags.every(f=>['--clients','--main','--mixed','--baseline-v2'].includes(f)));
  assert.ok(!(flags.includes('--mixed')&&flags.includes('--baseline-v2')));
  const sample=fixture(flags.includes('--baseline-v2')?'3.7.4':'3.7.3'),{ga,stem,version}=sample;
  const candidate=verifyCandidate(directory); assert.equal(candidate.tools.packager.source,'HEAD');
  const files=await new Bun.Archive(readFileSync(join(directory,candidate.archive.path))).files();
  assert.ok(![...files.keys()].some(p=>p.endsWith('.jar')),'Unexpected JAR mirror');
  const config=JSON.parse(await files.get('firebase.json')!.text());
  const root=mkdtempSync(join(tmpdir(),'hub-real-smoke-'));console.log('Evidence:',root);
  const author=`https://raw.githubusercontent.com/settingdust/maven/${flags.includes('--main')?'main':pinned}/repository/${ga}`;
  const hashes=new Map<string,string>(),report:any[]=[];
  const expected=new Map<string,string>();
  for(const s of [...variants,'-sources'])expected.set(stem+s+'.jar',author+stem+s+'.jar');
  const mrHashes=new Map<string,string>();
  if(flags.includes('--mixed')){
    const record=JSON.parse((await bytes('https://api.modrinth.com/v2/version/2XxN0NBv')).toString());assert.equal(record.project_id,'FFeAJNCx');assert.equal(record.version_number,version);
    for(const loader of ['fabric','forge','neoforge']){const name=stem+'-'+loader+'.jar',matches=record.files.filter((f:any)=>f.filename===`preloading-tricks-${version}-${loader}.jar`);assert.equal(matches.length,1);const f=matches[0];assert.equal(new URL(f.url).origin,'https://cdn.modrinth.com');expected.set(name,f.url);mrHashes.set(name,f.hashes.sha512);}
  }
  for(const [name,url] of expected){const path='/maven/'+ga+name;const matches=config.hosting.redirects.filter((r:any)=>new RegExp(r.regex).test(path));assert.equal(matches.length,1,name);assert.equal(matches[0].destination,url,name);}
  const unpacked=join(root,'hosting');
  for(const [path,file] of files){const dst=join(unpacked,path);mkdirSync(dirname(dst),{recursive:true});writeFileSync(dst,Buffer.from(await file.arrayBuffer()),{flag:'wx'});}
  await withHosting(unpacked,root,async()=>{
    const repo='http://127.0.0.1:5000/maven/';
    for(const ext of ['pom','module']){const name=stem+'.'+ext;const local=await bytes(repo+ga+name),upstream=await bytes(author+name);assert.deepEqual(local,upstream);for(const alg of ['sha1','sha256'])assert.equal((await bytes(repo+ga+name+'.'+alg)).toString().trim(),digest(upstream,alg));hashes.set(name,digest(upstream));report.push({name,sha256:digest(upstream),size:upstream.length});}
    for(const [name,url] of expected){const path=repo+ga+name;let sha256='',size=0;const methods=[];
      for(const method of ['GET','HEAD']){const first=await request(path,method);assert.ok([301,302,303,307,308].includes(first.status));assert.equal(first.headers.get('location'),url);const res=await request(url,method);assert.equal(res.status,200,url);const body=Buffer.from(await res.arrayBuffer());methods.push({method,first:first.status,location:url,final:res.status});
        if(method==='HEAD'){assert.equal(body.length,0);continue;}sha256=digest(body);size=body.length;for(const alg of ['sha1','sha256'])assert.equal((await bytes(path+'.'+alg)).toString().trim(),digest(body,alg));if(mrHashes.has(name))assert.equal(digest(body,'sha512'),mrHashes.get(name));}
      hashes.set(name,sha256);report.push({name,path:new URL(path).pathname,sha256,size,methods});}
    writeFileSync(join(root,'files.json'),JSON.stringify({commit:candidate.commit,archive:candidate.archive.sha256,files:report},null,2));
    if(flags.includes('--clients'))for(const reverse of [false,true]){const sub=join(root,reverse?'gradle-maven':'maven-gradle');mkdirSync(sub);await clients(sub,repo,hashes,reverse,sample);}
    console.log(`${expected.size} JARs, 2 original descriptors${flags.includes('--clients')?', both cold client orders and five Gradle variants':''}: OK`);
  });
}
if(import.meta.main){const [dir,...flags]=Bun.argv.slice(2);assert.ok(dir,'Usage: platform-client-smoke.ts CANDIDATE [--main] [--mixed | --baseline-v2] [--clients]');await smoke(resolve(dir),flags);}

