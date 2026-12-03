import {test,expect} from 'bun:test';
import {spawnSync} from 'node:child_process';
import {copyFileSync,existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {canArchivePath} from '../scripts/candidate';
import {validateChoices} from '../scripts/platform-state';

test('author reprobe marker carries no source location or other data',()=>{
  const path='org/demo/1/demo-1-debug.jar';
  expect(validateChoices({[path]:'["maven"]'})[path]).toBe('["maven"]');
  expect(()=>validateChoices({[path]:'["maven","https://author.invalid/file.jar"]'})).toThrow('Invalid platform file identity');
});

test('generator preflight uses the archive prefix and filename byte limits',()=>{
  const prefix='public/'+'p'.repeat(148);
  expect(canArchivePath(prefix+'/'+'n'.repeat(100))).toBe(true);
  expect(canArchivePath(prefix+'p/'+'n'.repeat(100))).toBe(false);
  expect(canArchivePath('public/'+'n'.repeat(101))).toBe(false);
  expect(canArchivePath('public/../state')).toBe(false);
});

// A minimal generator isolates the CLI/publisher protocol from discovery and networking.
// It consumes actual child-process history and returns a selection through the real helper.
const path='org/demo/1/demo-1.jar';
const jar=(id:string)=>JSON.stringify(['modrinth','project',id,'demo.jar']);
const bytes=(dir:string,name:string)=>readFileSync(join(dir,name));
const hash=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
const fixture=`import {readPlatformHistory,writePlatformSelections} from './platform-state';
import {readFileSync,mkdirSync,writeFileSync} from 'node:fs'; import {join} from 'node:path';
const [input,out]=Bun.argv.slice(2); const manifest=JSON.parse(readFileSync(input,'utf8'));
let choice='legacy';
if (manifest.version===2) {
 const current=readPlatformHistory()[${JSON.stringify(path)}];
 const ids=manifest.available; choice=ids.includes(current)?current:ids.length===1?ids[0]:null;
 writePlatformSelections(choice?{[${JSON.stringify(path)}]:choice}:{});
} else if (process.env.HUB_PLATFORM_IO) throw Error('Unexpected inherited history');
mkdirSync(join(out,'public'),{recursive:true}); writeFileSync(join(out,'firebase.json'),'{}');writeFileSync(join(out,'public/index.txt'),choice??'none');`;

test('publisher-only activation, process restart, immutable A/B/C and tamper rejection',()=>{
  const d=mkdtempSync(join(tmpdir(),'hub-publisher-test-')), repo=join(d,'repo'), publisher=join(d,'publisher'), injected=join(d,'injected');
  try {
    for(const dir of [join(repo,'scripts'),publisher,injected])mkdirSync(dir,{recursive:true});
    for(const file of ['candidate.ts','platform-state.ts'])copyFileSync(join(import.meta.dir,'../scripts',file),join(repo,'scripts',file));
    writeFileSync(join(repo,'scripts/firebase-hosting.ts'),fixture);
    const manifest=(name:string,available:string[])=>writeFileSync(join(repo,name+'.json'),JSON.stringify({version:2,projects:[{sources:[{type:'modrinth'}]}],available}));
    manifest('a',[jar('a')]);manifest('b',[jar('b')]);manifest('c',[jar('b'),jar('a')]);manifest('revoked',[jar('b'),jar('d')]);
    writeFileSync(join(repo,'legacy.json'),'{"version":1}');
    writeFileSync(join(injected,'history.json'),JSON.stringify({[path]:jar('b')}));
    const git=(...args:string[])=>{const r=spawnSync('git',args,{cwd:repo,encoding:'utf8'});expect(r.status).toBe(0);return r.stdout.trim();};
    git('init','-q');git('config','core.autocrlf','false');git('add','.');git('-c','user.email=test@example.invalid','-c','user.name=Test','-c','commit.gpgsign=false','commit','-qm','fixture');
    const cli=(...args:string[])=>spawnSync(process.execPath,['run','scripts/candidate.ts',...args],{cwd:repo,encoding:'utf8',env:{...process.env,HUB_PLATFORM_IO:injected}});
    const run=(...args:string[])=>{const r=cli(...args);if(r.status!==0)throw Error(r.stderr);};
    const cfg=['--site','demo','--state-root',publisher];
    const A=join(d,'A'),B=join(d,'B'),C=join(d,'C'), fail=join(d,'fail');
    const use=(dir:string,release='r1')=>[...cfg,'--active',release,'--previous',dir];
    const reject=(...flags:string[])=>{const r=cli('c.json',fail,...flags);expect(r.status).not.toBe(0);expect(existsSync(fail)).toBe(false);return r.stderr;};
    const rejectVerify=(dir:string)=>expect(cli('verify',dir).status).not.toBe(0);
    const choices=(dir:string)=>JSON.parse(bytes(dir,'selections.json').toString()).choices;
    run('legacy.json',join(d,'legacy'));expect(readdirSync(join(d,'legacy')).sort()).toEqual(['candidate.json','hosting.tar']);
    reject();reject(...use(A));run('a.json',A,...cfg,'--first');run('verify',A);
    expect(readdirSync(publisher)).toEqual([]);expect(choices(A)).toEqual({[path]:jar('a')});
    const m=JSON.parse(bytes(A,'candidate.json').toString());
    expect(m.commit).toBe(git('rev-parse','HEAD'));expect(m.tools.packager.source).toBe('HEAD');expect(m.input.sha256).toBe(hash(bytes(repo,'a.json')));
    expect(m.files.map((f:{path:string})=>f.path)).toEqual(['firebase.json','public/index.txt']);
    const record={version:1,site:'demo',release:'r1',archiveSha256:hash(bytes(A,'hosting.tar')),selectionsSha256:hash(bytes(A,'selections.json'))};
    const pointer=join(publisher,'demo.activation.json'), active=JSON.stringify(record);writeFileSync(pointer,active);
    run('b.json',B,...use(A));run('c.json',C,...use(A));expect(choices(B)).toEqual({[path]:jar('b')});expect(choices(C)).toEqual(choices(A));
    run('revoked.json',join(d,'revoked'),...use(A));expect(choices(join(d,'revoked'))).toEqual({});
    expect(readFileSync(pointer,'utf8')).toBe(active);expect(readdirSync(injected)).toEqual(['history.json']);
    reject(...cfg,'--first');reject(...use(A,'stale'));reject(...use(B));
    for(const patch of [{site:'other'},{archiveSha256:'c'.repeat(64)},{selectionsSha256:'f'.repeat(64)}]){
      writeFileSync(pointer,JSON.stringify({...record,...patch}));reject(...use(A));
    }
    writeFileSync(pointer,'this-private-sentinel-is-not-json');expect(reject(...use(A))).not.toContain('this-private-sentinel');writeFileSync(pointer,active);
    const oldTar=bytes(A,'hosting.tar'); const changed=Buffer.from(oldTar);changed[512]^=1;writeFileSync(join(A,'hosting.tar'),changed);rejectVerify(A);reject(...use(A));writeFileSync(join(A,'hosting.tar'),oldTar);
    const forged=JSON.parse(bytes(A,'selections.json').toString());forged.choices[path]=jar('b');const fake=Buffer.from(JSON.stringify(forged));writeFileSync(join(A,'selections.json'),fake);rejectVerify(A);
    m.selections.sha256=hash(fake);m.selections.size=fake.length;writeFileSync(join(A,'candidate.json'),JSON.stringify(m));run('verify',A);reject(...use(A));
  } finally {rmSync(d,{recursive:true,force:true});}
},120_000);
