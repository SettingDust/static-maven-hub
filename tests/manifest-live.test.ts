import {expect, test} from 'bun:test';
import {execFileSync, spawnSync} from 'node:child_process';
import {mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';

const load = (name:string) => Bun.YAML.parse(readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8')) as any;
const wf = load('manifest-live');
const release = load('manifest-live-release');
const gate = wf.jobs.validate.steps.find((s:any) => s.id === 'change');

test('handoff preflight checks Hosting identity and live release without billing or usage access', () => {
  const preflight = Bun.YAML.parse(readFileSync(new URL('../docs/plans/actions-preflight.yml.example', import.meta.url), 'utf8')) as any;
  const check = preflight.jobs['project-read'].steps[0].run;
  expect([...new Set<string>(check.match(/[a-z0-9]+\.googleapis\.com/g))].sort()).toEqual([
    'cloudresourcemanager.googleapis.com', 'firebasehosting.googleapis.com', 'oauth2.googleapis.com',
  ]);
  expect(check).toContain('testIamPermissions');
  expect(check).toContain('/channels/live');
  expect(preflight.jobs['scratch-ref'].needs).toBe('project-read');
  expect(JSON.stringify([wf, release, preflight])).not.toMatch(/cloudbilling|monitoring\.googleapis|billingEnabled|STATIC_ACTIONS_FREE_VERIFIED|monthly_sent|storage\/total_bytes/i);
});

test('only ordinary pushes to main can enter the serialized release workflow', () => {
  expect(wf.on).toEqual({push:{branches:['main']}}); // no 300-path server filter
  expect(wf.permissions).toEqual({contents:'read'});
  expect(wf.jobs.validate.if.split(/\s*&&\s*/)).toEqual([
    "github.repository == 'SettingDust/static-maven-hub'", "github.event_name == 'push'", "github.ref == 'refs/heads/main'",
    '!github.event.deleted', '!github.event.created', '!github.event.forced',
  ]);
  expect(wf.jobs.release.needs).toBe('validate');
  expect(wf.jobs.release.if).toBe("needs.validate.outputs.eligible == 'true'");
  expect(wf.jobs.release.concurrency).toEqual({group:'hosting-live-static-maven-hub',queue:'max'});
  expect(wf.jobs.release.uses).toBe('./.github/workflows/manifest-live-release.yml');
  expect(Object.keys(release.on)).toEqual(['workflow_call']);
  expect(release.jobs.reconcile.if.split(/\s*&&\s*/)).toEqual(wf.jobs.validate.if.split(/\s*&&\s*/));
});

test('the actual full-Git-diff gate catches late paths and reverts but skips docs-only successors', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'hub-action-gate-'));
  const git = (...args:string[]) => execFileSync('git', args, {cwd,encoding:'utf8'}).trim();
  const commit = (title:string) => {git('add','--all');git('commit','--quiet','-m',title);return git('rev-parse','HEAD');};
  const bash = process.platform === 'win32' ? resolve(git('--exec-path'),'../../../bin/bash.exe') : 'bash';
  const output = join(cwd,'.git','step-output');
  const run = (BEFORE:string,GITHUB_SHA:string) => {
    writeFileSync(output,'');
    const r = spawnSync(bash, ['--noprofile','--norc','-c',gate.run], {cwd,encoding:'utf8',env:{...process.env,BEFORE,GITHUB_SHA,GITHUB_OUTPUT:'.git/step-output'}});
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
  const {reconcile,build,deploy} = release.jobs;
  expect(build.needs).toBe('reconcile');expect(build.permissions).toEqual({contents:'read'});
  expect(JSON.stringify(build)).not.toContain('secrets.');
  for(const s of build.steps.filter((s:any)=>s.uses?.startsWith('actions/checkout@'))) expect(s.with['persist-credentials']).toBe(false);
  expect(deploy.needs).toEqual(['reconcile','build']);
  const upload=build.steps.find((s:any)=>s.id==='upload');
  expect(upload.with['retention-days']).toBe(1);
  expect(build.outputs.artifact).toBe('${{ steps.upload.outputs.artifact-id }}');
  expect(deploy.steps.find((s:any)=>s.uses?.startsWith('actions/download-artifact@')).with['artifact-ids']).toBe('${{ needs.build.outputs.artifact }}');
  for(const job of [reconcile,build,deploy]) {
    expect(job.steps.some((s:any)=>s.run?.includes('sha256sum --strict -c'))).toBe(true);
    for(const s of job.steps.filter((s:any)=>s.uses)) expect(s.uses).toMatch(/@[a-f0-9]{40}$/);
  }
  for(const job of [reconcile,deploy]) {
    const secretSteps=job.steps.filter((s:any)=>JSON.stringify(s.env??{}).includes('secrets.'));
    expect(secretSteps).toHaveLength(1);
    expect(secretSteps[0].run).toContain('/usr/bin/python3 -I -B history/trusted/actions-live.py');
    expect(JSON.stringify(job.steps)).not.toContain('scripts/candidate.ts');
  }
  expect(deploy.steps.at(-1).env.EXPECTED_BASE_RELEASE).toBe('${{ needs.build.outputs.base }}');
  expect(deploy.steps.at(-1).env.EXPECTED_HISTORY_SHA).toBe('${{ needs.reconcile.outputs.history }}');
});
