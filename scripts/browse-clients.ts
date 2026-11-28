// The clipboard blocks are used verbatim. A tiny local Maven plugin requests
// dependency resolution without preloading any application or Central cache.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

export async function pastedClients(tmp:string,cert:string,clips:{m:string,g:string},jar:Buffer,evidence:string,hits:string[]){
  const root=mkdtempSync(join(tmp,'clipboard-build-')), win=process.platform==='win32';
  const preferred='D:/Applications/Scoop/apps/intellij-jbr25-sdk-jcef/current';
  const java=win&&existsSync(preferred)?preferred:process.env.JAVA_HOME;
  assert.ok(java,'Set JAVA_HOME to a JDK');
  const mvnHome=process.env.MAVEN_HOME||process.env.M2_HOME;assert.ok(mvnHome,'Set MAVEN_HOME for the offline probe plugin');
  const env={...process.env,JAVA_HOME:java,GRADLE_USER_HOME:join(root,'gradle-home'),MAVEN_ARGS:'',MAVEN_OPTS:'',JAVA_TOOL_OPTIONS:'',_JAVA_OPTIONS:'',JDK_JAVA_OPTIONS:''};
  const tool=(n:string)=>join(java,'bin',win?n+'.exe':n);
  async function run(name:string,args:string[],log?:string){
    const p=Bun.spawn([name,...args],{cwd:root,env,stdout:'pipe',stderr:'pipe'});
    const [code,out,err]=await Promise.all([p.exited,new Response(p.stdout).text(),new Response(p.stderr).text()]);
    if(log)writeFileSync(join(evidence,log),out+'\n'+err);
    assert.equal(code,0,`${name}\n${out.slice(-3000)}\n${err.slice(-1500)}`);return out;
  }
  const trust=join(root,'trust.p12');await run(tool('keytool'),['-importcert','-noprompt','-alias','fixture','-file',cert,'-keystore',trust,'-storepass','changeit']);
  const tls=[`-Djavax.net.ssl.trustStore=${trust}`,'-Djavax.net.ssl.trustStorePassword=changeit'];
  const classes=join(root,'classes'), descriptors=join(classes,'META-INF/maven'), pluginRepo=join(root,'plugins'), plugin=join(pluginRepo,'fixture/probe/1');
  mkdirSync(descriptors,{recursive:true});mkdirSync(plugin,{recursive:true});
  writeFileSync(join(root,'Probe.java'),'public class Probe extends org.apache.maven.plugin.AbstractMojo {public void execute() {getLog().info("runtime dependencies resolved");}}');
  await run(tool('javac'),['-cp',join(mvnHome,'lib','*'),'-d',classes,join(root,'Probe.java')]);
  const coord='<groupId>fixture</groupId><artifactId>probe</artifactId><version>1</version>';
  writeFileSync(join(descriptors,'plugin.xml'),`<plugin><name>Probe</name><description>Local fixture</description>${coord}<goalPrefix>probe</goalPrefix><requiredMavenVersion>3.9.0</requiredMavenVersion><mojos><mojo><goal>resolve</goal><description>Resolve application dependencies</description><requiresDependencyResolution>runtime</requiresDependencyResolution><requiresProject>true</requiresProject><implementation>Probe</implementation><language>java</language><instantiationStrategy>per-lookup</instantiationStrategy><executionStrategy>once-per-session</executionStrategy></mojo></mojos></plugin>`);
  writeFileSync(join(plugin,'probe-1.pom'),`<project><modelVersion>4.0.0</modelVersion>${coord}<packaging>maven-plugin</packaging></project>`);
  await run(tool('jar'),['cf',join(plugin,'probe-1.jar'),'-C',classes,'.']);
  for(const ext of ['jar','pom']){const p=join(plugin,'probe-1.'+ext);writeFileSync(p+'.sha1',createHash('sha1').update(readFileSync(p)).digest('hex'));}
  const repo='http://127.0.0.1:5000/maven/';for(const clip of Object.values(clips))assert.ok(clip.includes(repo),'Clipboard must address the emulator');
  // Disable Central; the pasted repository is never mirrored to a known-good URL.
  const settings=join(root,'settings.xml');writeFileSync(settings,`<settings><mirrors><mirror><id>off</id><mirrorOf>central</mirrorOf><url>${pathToFileURL(pluginRepo).href}</url></mirror></mirrors></settings>`);
  const pom=`<project><modelVersion>4.0.0</modelVersion><groupId>fixture</groupId><artifactId>consumer</artifactId><version>1</version>${clips.m}<pluginRepositories><pluginRepository><id>fixture-tools</id><url>${pathToFileURL(pluginRepo).href}</url></pluginRepository></pluginRepositories></project>`;
  writeFileSync(join(root,'pom.xml'),pom);writeFileSync(join(evidence,'pasted-pom.xml'),pom);
  const cache=join(root,'m2'), expected='org/example/demo/2.0/demo-2.0.jar';
  const start=hits.length;const mlog=await run(win?'mvn.cmd':'mvn',['-B','-C','-gs',settings,'-s',settings,`-Dmaven.repo.local=${cache}`,...tls,'fixture:probe:1:resolve'],'maven.log');
  assert.ok(mlog.includes(repo+expected));assert.deepEqual(readFileSync(join(cache,expected)),jar);assert.ok(hits.slice(start).includes('GET '+expected));
  writeFileSync(join(root,'settings.gradle.kts'),'rootProject.name="consumer"');
  const gradle=`plugins { java }\n${clips.g}\ntasks.register("resolve") { doLast { file("resolved.jar").writeBytes(configurations.runtimeClasspath.get().singleFile.readBytes()) } }`;
  writeFileSync(join(root,'build.gradle.kts'),gradle);writeFileSync(join(evidence,'pasted-build.gradle.kts'),gradle);
  const before=hits.length;const glog=await run(win?'gradle.cmd':'gradle',['--no-daemon','--info','--console=plain','--max-workers=1',...tls,'resolve'],'gradle.log');
  assert.ok(glog.includes(repo+expected));assert.deepEqual(readFileSync(join(root,'resolved.jar')),jar);assert.ok(hits.slice(before).includes('GET '+expected));
  console.log('Clipboard Maven and Gradle: empty independent caches, exact emulator JAR URL and author GET observed, bytes match.');
}
