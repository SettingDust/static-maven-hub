import {expect, test} from 'bun:test';
import {execFileSync, spawnSync} from 'node:child_process';
import {mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';

const load = (name:string) => Bun.YAML.parse(readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8')) as any;
const wf = load('manifest-live');
const release = load('manifest-live-release');
const {build,deploy} = release.jobs;
const gate = build.steps.find((s:any) => s.id === 'change');

test('only main pushes and explicit or scheduled main refreshes can enter the serialized release workflow', () => {
  expect(wf.on).toEqual({push:{branches:['main']}, workflow_dispatch:null, schedule:[{cron:'17 3 * * *'}]});
  expect(wf.permissions).toEqual({contents:'read'});
  expect(wf.jobs.release.if).toBe("github.repository == 'SettingDust/static-maven-hub' && github.ref == 'refs/heads/main' && (github.event_name == 'workflow_dispatch' || github.event_name == 'schedule' || (github.event_name == 'push' && !github.event.deleted && !github.event.created && !github.event.forced))");
  expect(Object.keys(wf.jobs)).toEqual(['release']);
  expect(wf.jobs.release.needs).toBeUndefined();
  expect(wf.jobs.release.concurrency).toEqual({group:'hosting-live-static-maven-hub',queue:'max'});
  expect(wf.jobs.release.uses).toBe('./.github/workflows/manifest-live-release.yml');
  expect(Object.keys(release.on)).toEqual(['workflow_call']);
  expect(build.if).toBe(wf.jobs.release.if);
});

test('one checkout and Bun setup serve both validation and the gated candidate build', () => {
  const {steps} = build;
  const actions = (prefix:string) => steps.filter((s:any) => s.uses?.startsWith(prefix));
  expect(actions('actions/checkout@')).toHaveLength(1);
  expect(actions('oven-sh/setup-bun@')).toHaveLength(1);
  const [checkout,change,bun,tests,offline] = steps;
  expect(checkout.with).toEqual({ref:'${{ github.sha }}','fetch-depth':0,'persist-credentials':false});
  expect(change).toBe(gate);
  expect(change.if).toBe("steps.checkout.outcome == 'success'");
  expect(bun.if).toBe("steps.change.outcome == 'success' && steps.change.outputs.eligible == 'true'");
  expect(tests.run).toContain('bun test ');
  expect(tests.if).toContain("steps.bun.outcome == 'success'");
  expect(offline.run).toBe('python3 -IB tests/deploy-hosting.py');
  expect(offline.if).toContain("steps.tests.outcome == 'success'");
  const candidate = steps.findIndex((s:any) => s.id === 'candidate');
  expect(candidate).toBeGreaterThan(4);
  for (const step of steps.slice(5,candidate+1)) expect(step.if).toBe("steps.offline.outcome == 'success'");
  for (const job of [build,deploy]) {
    for (const step of job.steps.slice(0,-1)) expect(step['continue-on-error']).toBe(true);
    expect(job.steps.at(-1).if).toBe("!cancelled() && contains(steps.*.outcome, 'failure')");
    expect(job.steps.at(-1).run).toContain('::warning::');
  }
});

test('the actual full-Git-diff gate catches late paths and reverts but skips docs-only successors', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'hub-action-gate-'));
  const git = (...args:string[]) => execFileSync('git', args, {cwd,encoding:'utf8'}).trim();
  const commit = (title:string) => {git('add','--all');git('commit','--quiet','-m',title);return git('rev-parse','HEAD');};
  const bash = process.platform === 'win32' ? resolve(git('--exec-path'),'../../../bin/bash.exe') : 'bash';
  const output = join(cwd,'.git','step-output');
  const run = (BEFORE:string,GITHUB_SHA:string,GITHUB_EVENT_NAME='push') => {
    writeFileSync(output,'');
    const r = spawnSync(bash, ['--noprofile','--norc','-c',gate.run], {cwd,encoding:'utf8',env:{...process.env,BEFORE,GITHUB_SHA,GITHUB_EVENT_NAME,GITHUB_OUTPUT:'.git/step-output'}});
    if (r.error) throw r.error;
    return {code:r.status, output:readFileSync(output,'utf8').trim()};
  };
  try {
    git('init','--quiet');git('config','user.name','gate');git('config','user.email','gate@example.invalid');git('config','commit.gpgsign','false');
    mkdirSync(join(cwd,'mappings'));writeFileSync(join(cwd,'mappings/projects.json'),'{"version":2,"projects":[]}');
    const base=commit('baseline');
    mkdirSync(join(cwd,'docs'));for(let i=0;i<320;i++) writeFileSync(join(cwd,'docs',`${i}.md`),'text');
    const docs=commit('documentation');
    expect(run(base,docs)).toEqual({code:0,output:'eligible=false'});
    for (const event of ['workflow_dispatch','schedule']) {
      expect(run('',docs,event)).toEqual({code:0,output:'eligible=true'});
      expect(run('',base,event).code).not.toBe(0);
    }
    expect(run('',docs,'pull_request').code).not.toBe(0);
    mkdirSync(join(cwd,'scripts','deep'),{recursive:true});writeFileSync(join(cwd,'scripts/deep/late.ts'),'build');
    const input=commit('last path changes build');
    expect(run(base,input)).toEqual({code:0,output:'eligible=true'});
    git('revert','--no-edit',input);const revert=git('rev-parse','HEAD');
    expect(run(input,revert)).toEqual({code:0,output:'eligible=true'});
    writeFileSync(join(cwd,'README.md'),'more docs');const next=commit('non-input successor');
    expect(run(revert,next)).toEqual({code:0,output:'eligible=false'});
    expect(run('0'.repeat(40),next).code).not.toBe(0);
    for (const input of ['mappings/projects.json','package.json','bun.lock','bunfig.toml','.env','.env.local','.github/workflows/manifest-live.yml','.github/workflows/manifest-live-release.yml']) {
      const before=git('rev-parse','HEAD');
      mkdirSync(resolve(cwd,input,'..'),{recursive:true});
      writeFileSync(join(cwd,input),input==='mappings/projects.json'?' {"version":2,"projects":[]}':'changed');
      const after=commit('deployment input');expect(run(before,after)).toEqual({code:0,output:'eligible=true'});
    }
  } finally {rmSync(cwd,{recursive:true,force:true});}
},60_000);

test('candidate build is read-only and deploy consumes the exact immutable artifact', () => {
  expect(Object.keys(release.jobs)).toEqual(['build','deploy']);
  expect(deploy.needs).toBe('build');
  for (const job of [wf.jobs.release,build,deploy]) expect(job.permissions).toEqual({contents:'read'});
  expect(JSON.stringify(build)).not.toContain('secrets.');
  const upload = build.steps.find((s:any) => s.uses?.startsWith('actions/upload-artifact@'));
  expect(upload.if).toBe("steps.candidate.outcome == 'success'");
  expect(deploy.if).toBe("needs.build.outputs.artifact != ''");
  expect(build.outputs.artifact).toBe('${{ steps.upload.outputs.artifact-id }}');
  expect(upload.with['retention-days']).toBe(1);
  const download = deploy.steps.find((s:any) => s.uses?.startsWith('actions/download-artifact@'));
  expect(download.with['artifact-ids']).toBe('${{ needs.build.outputs.artifact }}');
  expect(JSON.stringify(deploy)).not.toMatch(/bun run|firebase deploy|hosting-history/);
  expect(JSON.stringify(deploy.env ?? {})).not.toContain('secrets.');
  const python = deploy.steps.find((s:any) => s.uses?.startsWith('actions/setup-python@'));
  expect(python.with.cache).toBe('pip');
  expect(python.with['cache-dependency-path']).toBe('source/scripts/requirements-hosting.txt');
  const install = deploy.steps.find((s:any) => s.env?.PYTHON && !s.env.SERVICE_ACCOUNT);
  const publish = deploy.steps.find((s:any) => s.env?.SERVICE_ACCOUNT);
  expect(install.env.PYTHON).toBe('${{ steps.' + python.id + '.outputs.python-path }}');
  expect(publish.env.PYTHON).toBe(install.env.PYTHON);
  expect(deploy.steps.filter((s:any) => JSON.stringify(s).includes('secrets.'))).toEqual([publish]);
  expect(publish.env.SERVICE_ACCOUNT).toBe('${{ secrets.FIREBASE_SERVICE_ACCOUNT_STATIC_MAVEN_HUB }}');
  for(const job of [build,deploy]) for(const s of job.steps.filter((s:any)=>s.uses)) expect(s.uses).toMatch(/@[a-f0-9]{40}$/);
});
