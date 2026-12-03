import { afterAll, beforeAll, expect, test } from 'bun:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const repo = 'SettingDust/static-maven-hub', manifest = 'mappings/projects.json', workflow = '.github/workflows/manifest-live.yml';
const poll = resolve(import.meta.dir, '../scripts/poll-manifest-live.ps1');
let tmp: string, origin: string, head: string, current: string, workflowBlob: string;
const changed = new Map<string,string>();
let env: NodeJS.ProcessEnv;
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'poll-manifest-'));
  origin = join(tmp, 'origin');
  mkdirSync(join(origin, 'mappings'), { recursive: true });
  env = { ...process.env, GIT_CONFIG_GLOBAL: join(tmp, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: 'file',
    GIT_AUTHOR_NAME: 'fixture', GIT_COMMITTER_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' };
  git(origin, 'config', '--global', `url.${pathToFileURL(origin).href}.insteadOf`, `https://github.com/${repo}.git`);
  git(origin, 'init', '-q', '-b', 'main');
  mkdirSync(join(origin, '.github/workflows'), { recursive: true }); mkdirSync(join(origin, 'scripts'));
  writeFileSync(join(origin, workflow), 'reviewed workflow\n'); writeFileSync(join(origin, manifest), '{}');
  git(origin, 'add', '.'); git(origin, 'commit', '-qm', 'manifest change');
  writeFileSync(join(origin, 'scripts/build.ts'), 'initial build\n');
  git(origin, 'add', '.'); git(origin, 'commit', '-qm', 'validated script-only push'); head = git(origin, 'rev-parse', 'HEAD');
  workflowBlob = git(origin, 'rev-parse', `HEAD:${workflow}`);
  writeFileSync(join(origin, 'README.md'), 'docs\n'); git(origin, 'add', '.'); git(origin, 'commit', '-qm', 'unrelated docs push'); current = git(origin, 'rev-parse', 'HEAD');
  for (const path of [manifest, workflow, 'scripts/build.ts', 'package.json', 'bun.lock', 'bun.lockb', 'bunfig.toml']) {
    git(origin, 'switch', '-q', '--detach', current);
    writeFileSync(join(origin, path), 'changed\n'); git(origin, 'add', '.'); git(origin, 'commit', '-qm', path);
    changed.set(path, git(origin, 'rev-parse', 'HEAD'));
    if (path === 'scripts/build.ts') { git(origin, 'revert', '--no-edit', 'HEAD'); changed.set('revert', git(origin, 'rev-parse', 'HEAD')); }
  }
  // Shadow gh inside this pwsh process; unrecognized queries must not fall through to a real CLI.
  writeFileSync(join(tmp, 'tick.ps1'), `
param($Poll,$Mirror)
$routes = Get-Content $env:POLL_ROUTES -Raw | ConvertFrom-Json -AsHashtable
function gh {
  $route = $args[-1]
  if (($args[0..4] -join '|') -cne 'api|--hostname|github.com|-H|Cache-Control: no-cache' -or !$routes.ContainsKey($route)) { throw "Unexpected gh: $args" }
  Add-Content $env:POLL_QUERIES $route
  $global:LASTEXITCODE = 0
  ConvertTo-Json -InputObject $routes[$route] -Depth 10 -Compress
}
& $Poll -Mirror $Mirror
`);
});
afterAll(() => { if (tmp) rmSync(tmp, { recursive: true, force: true }); });

function fixture(tip = current) {
  git(origin, 'update-ref', 'refs/heads/main', tip);
  const root = mkdtempSync(join(tmp, 'publisher-')), mirror = join(root, 'mirror.git');
  const receipt = join(root, 'last-published-sha.txt'), calls = join(root, 'calls.jsonl'), queries = join(root, 'queries.txt');
  git(root, 'init', '-q', '--bare', mirror);
  writeFileSync(join(root, 'publisher.json'), JSON.stringify({ git: Bun.which('git'), workflowBlob }));
  mkdirSync(join(root, 'bin'));
  writeFileSync(join(root, 'bin/auto-publish.ps1'), `
$workspace = $env:GITHUB_WORKSPACE
$checkout = git -C $workspace rev-parse HEAD
if ($LASTEXITCODE) { exit 7 }
@{workspace=$workspace; checkout=$checkout; sha=$env:GITHUB_SHA; repo=$env:GITHUB_REPOSITORY; id=$env:GITHUB_RUN_ID; attempt=$env:GITHUB_RUN_ATTEMPT} | ConvertTo-Json -Compress | Add-Content $env:POLL_CALLS
exit ([int]$env:POLL_PUBLISH_EXIT)
`);
  const jobs = 'actions/runs/42/attempts/2/jobs';
  const run = { id: 42, run_attempt: 2, path: workflow, event: 'push', head_branch: 'main', status: 'completed',
    conclusion: 'success', head_sha: head, repository: { full_name: repo }, head_repository: { full_name: repo } };
  const job = {name: 'Validate manifest', conclusion: 'success', head_sha: head, run_id: 42};
  const routes: Record<string, unknown> = {
    'actions/workflows/manifest-live.yml/runs?branch=main&event=push&per_page=1': { workflow_runs: [run] },
    [jobs]: { jobs: [job] },
  };
  function tick(publisherExit = 0) {
    const config = join(root, 'routes.json');
    writeFileSync(config, JSON.stringify(Object.fromEntries(Object.entries(routes).map(([k,v]) => [`repos/${repo}/${k}`, v]))));
    const p = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-File', join(tmp, 'tick.ps1'), poll, mirror], { cwd: root,
      env: { ...env, STATIC_PUBLISHER_ROOT: root, POLL_ROUTES: config, POLL_QUERIES: queries, POLL_CALLS: calls, POLL_PUBLISH_EXIT: String(publisherExit) }, encoding: 'utf8', timeout: 45_000 });
    if (p.error) throw p.error;
    return { status: p.status, log: p.stdout + p.stderr };
  }
  return { mirror, routes, run, job, jobs, receipt, calls, queries, tick };
}

for (const path of [manifest, workflow, 'scripts/build.ts', 'package.json', 'bun.lock', 'bun.lockb', 'bunfig.toml', 'revert']) {
  test(`poll refuses a later deployable change: ${path}`, () => {
    const f = fixture(changed.get(path)!); const p = f.tick();
    assert.equal(p.status, 0, p.log);
    for (const path of [f.calls, f.receipt]) expect(existsSync(path)).toBe(false);
  }, 60_000);
}

test('matching green run on unreviewed workflow bytes does not authorize publication', () => {
  const tip = changed.get(workflow)!; const f = fixture(tip);
  f.run.head_sha = f.job.head_sha = tip;
  const p = f.tick(); assert.notEqual(p.status, 0, p.log);
  expect(p.log).toContain('independently reviewed workflowBlob');
  expect(existsSync(f.calls)).toBe(false); expect(existsSync(f.receipt)).toBe(false);
}, 60_000);

for (const reason of ['skipped', 'job SHA mismatch', 'wrong event', 'foreign repository'] as const) {
  test(`poll ignores ${reason} before fetching or publishing`, () => {
    const f = fixture();
    if (reason === 'skipped') f.job.conclusion = 'skipped';
    if (reason === 'job SHA mismatch') f.job.head_sha = current;
    if (reason === 'wrong event') f.run.event = 'workflow_dispatch';
    if (reason === 'foreign repository') f.run.head_repository.full_name = 'another/repo';
    const p = f.tick(); assert.equal(p.status, 0, p.log);
    for (const path of [f.calls, f.receipt, join(f.mirror, 'FETCH_HEAD')]) expect(existsSync(path)).toBe(false);
  }, 60_000);
}

test('poll publishes the validated script-only checkout behind docs once and ignores duplicate attempt', () => {
  const f = fixture(), first = f.tick();
  assert.equal(first.status, 0, first.log);
  const call = JSON.parse(readFileSync(f.calls, 'utf8'));
  expect(call).toMatchObject({ sha: head, checkout: head, id: '42', attempt: '2', repo });
  expect(existsSync(call.workspace)).toBe(false);
  expect(readFileSync(f.receipt, 'utf8')).toBe(head);
  f.run.run_attempt++;
  f.routes['actions/runs/42/attempts/3/jobs'] = f.routes[f.jobs];
  const again = f.tick();
  assert.equal(again.status, 0, again.log);
  expect(JSON.parse(readFileSync(f.calls, 'utf8'))).toEqual(call);
}, 120_000);

test('a second successful script-only SHA is not deduplicated by unchanged manifest bytes', () => {
  const f = fixture(); const first = f.tick(); assert.equal(first.status, 0, first.log);
  const next = changed.get('scripts/build.ts')!;
  git(origin, 'update-ref', 'refs/heads/main', next);
  f.run.head_sha = f.job.head_sha = next; f.run.id = f.job.run_id = 43; f.run.run_attempt = 1;
  f.routes['actions/runs/43/attempts/1/jobs'] = { jobs: [f.job] };
  const second = f.tick(); assert.equal(second.status, 0, second.log);
  expect(readFileSync(f.receipt, 'utf8')).toBe(next);
  expect(readFileSync(f.calls, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line).checkout)).toEqual([head,next]);
}, 120_000);

test('failed publisher preserves the previous receipt, cleans the checkout and remains retryable', () => {
  const f = fixture();
  writeFileSync(f.receipt, 'previous-run');
  const failed = f.tick(9);
  assert.notEqual(failed.status, 0, failed.log);
  expect(failed.log).toContain('Trusted publisher failed');
  expect(readFileSync(f.receipt, 'utf8')).toBe('previous-run');
  expect(existsSync(JSON.parse(readFileSync(f.calls, 'utf8')).workspace)).toBe(false);
  const retry = f.tick();
  assert.equal(retry.status, 0, retry.log);
  expect(readFileSync(f.calls, 'utf8').trim().split(/\r?\n/)).toHaveLength(2);
  expect(readFileSync(f.receipt, 'utf8')).toBe(head);
}, 120_000);
