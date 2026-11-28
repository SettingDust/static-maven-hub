// Optional real-client check for the local static Hosting smoke fixture.
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';

export async function verifyClients(siteMavenUrl:string, originCertPath:string, tempRoot:string, mainBytes:Uint8Array, variantBytes:Uint8Array, growth?:{next:Uint8Array,sources:Uint8Array}) {
  const repo = new URL(siteMavenUrl);
  assert.equal(repo.href,'http://127.0.0.1:5000/maven/');
  const root = await mkdtemp(join(tempRoot,'clients-'));
  const win = process.platform === 'win32';
  const preferred = 'D:/Applications/Scoop/apps/intellij-jbr25-sdk-jcef/current';
  const java = (win && await Bun.file(join(preferred,'bin/java.exe')).exists()) ? preferred : process.env.JAVA_HOME;
  assert.ok(java,'Set JAVA_HOME to a JDK');
  const env = {...process.env,JAVA_HOME:java, GRADLE_USER_HOME:join(root,'gradle-home'), MAVEN_ARGS:'',MAVEN_OPTS:'', JAVA_TOOL_OPTIONS:'',_JAVA_OPTIONS:'',JDK_JAVA_OPTIONS:''};
  async function run(cmd:string,args:string[]) {
    const p = Bun.spawn([cmd,...args],{cwd:root,env,stdout:'inherit',stderr:'inherit'});
    assert.equal(await p.exited,0,`${cmd} failed`);
  }
  const trust=join(root,'trust.p12');
  await run(join(java,'bin',win?'keytool.exe':'keytool'),['-importcert','-noprompt','-alias','fixture-author','-file',originCertPath,'-keystore',trust,'-storepass','changeit']);
  const tls=[`-Djavax.net.ssl.trustStore=${trust}`,'-Djavax.net.ssl.trustStorePassword=changeit'];
  // A dependency-free build extension makes Maven resolve both POM and JAR in
  // validate without bootstrapping a third-party lifecycle/dependency plugin.
  const settings=join(root,'settings.xml');
  await writeFile(settings,`<settings><mirrors><mirror><id>firebase-only</id><mirrorOf>*</mirrorOf><url>${repo.href}</url></mirror></mirrors></settings>`);
  const mvnVersion=growth?'2.0':'1.0';
  await writeFile(join(root,'pom.xml'),`<project><modelVersion>4.0.0</modelVersion><groupId>fixture</groupId><artifactId>consumer</artifactId><version>1</version><packaging>pom</packaging><build><extensions><extension><groupId>org.example</groupId><artifactId>demo</artifactId><version>${mvnVersion}</version></extension></extensions></build></project>`);
  const mvnCache=join(root,'maven-repo');
  await run(win?'mvn.cmd':'mvn',['-B','-C','-gs',settings,'-s',settings,`-Dmaven.repo.local=${mvnCache}`,...tls,'validate']);
  assert.deepEqual(await readFile(join(mvnCache,'org','example','demo',mvnVersion,`demo-${mvnVersion}.jar`)),Buffer.from(growth?.next||mainBytes));
  const project=join(root,'gradle-project'); await mkdir(project);
  await writeFile(join(project,'settings.gradle'),`rootProject.name = 'consumer'\n`);
  await writeFile(join(project,'build.gradle'),`repositories { maven { url = uri('${repo.href}'); allowInsecureProtocol = true; metadataSources { gradleMetadata(); mavenPom() } } }
configurations { incoming { canBeConsumed = false; canBeResolved = true; attributes { attribute(Usage.USAGE_ATTRIBUTE, objects.named(Usage, Usage.JAVA_RUNTIME)) } } }
dependencies { incoming 'org.example:demo:1.0' }
${growth?`configurations { lateSources { canBeConsumed = false; canBeResolved = true } }
dependencies { lateSources 'org.example:demo:1.0:sources@jar' }`:''}
tasks.register('verifyDownload') { doLast { file('resolved.bin').bytes = configurations.incoming.singleFile.bytes; ${growth?"file('late-sources.bin').bytes = configurations.lateSources.singleFile.bytes":''} } }
`);
  await run(win?'gradle.cmd':'gradle',['--no-daemon','--console=plain','--max-workers=1','--gradle-user-home',env.GRADLE_USER_HOME,'-p',project,...tls,'verifyDownload']);
  assert.deepEqual(await readFile(join(project,'resolved.bin')),Buffer.from(variantBytes));
  if(growth)assert.deepEqual(await readFile(join(project,'late-sources.bin')),Buffer.from(growth.sources));
  console.log(`Maven -C ${mvnVersion} main JAR and Gradle runtime variant${growth?' plus late sources':''}: both resolved through Firebase from empty independent caches; bytes match.`);
}
