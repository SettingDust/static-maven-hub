import { afterAll, beforeAll, expect, test } from 'bun:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const repo = 'SettingDust/static-maven-hub', manifest = 'mappings/preloading-tricks-project.json';
const poll = resolve(import.meta.dir, '../scripts/poll-manifest-live.ps1');
let tmp: string, origin: string, manifestChange: string, head: string, current: string;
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
  writeFileSync(join(origin, manifest), '{}');
  git(origin, 'add', '.'); git(origin, 'commit', '-qm', 'manifest change'); manifestChange = git(origin, 'rev-parse', 'HEAD');
  git(origin, 'commit', '-q', '--allow-empty', '-m', 'validated push'); head = git(origin, 'rev-parse', 'HEAD');
  git(origin, 'commit', '-q', '--allow-empty', '-m', 'unrelated push'); current = git(origin, 'rev-parse', 'HEAD');
  // Shadow gh inside this pwsh process; unrecognized queries must not fall through to a real CLI.
  writeFileSync(join(tmp, 'tick.ps1'), `
param($Poll,$Mirror)
$routes = Get-Content $env:POLL_ROUTES -Raw | ConvertFrom-Json -AsHashtable
function gh($command,$route) {
  if ($command -cne 'api' -or !$routes.ContainsKey($route)) { throw "Unexpected gh: $command $route" }
  Add-Content $env:POLL_QUERIES $route
  $global:LASTEXITCODE = 0
  ConvertTo-Json -InputObject $routes[$route] -Depth 10 -Compress
}
& $Poll -Mirror $Mirror
`);
});
afterAll(() => { if (tmp) rmSync(tmp, { recursive: true, force: true }); });

function fixture() {
  const root = mkdtempSync(join(tmp, 'publisher-')), mirror = join(root, 'mirror.git');
  const receipt = join(root, 'last-manifest-run.txt'), calls = join(root, 'calls.jsonl'), queries = join(root, 'queries.txt');
  git(root, 'init', '-q', '--bare', mirror);
  mkdirSync(join(root, 'bin'));
  writeFileSync(join(root, 'bin/auto-publish.ps1'), `
$workspace = $env:GITHUB_WORKSPACE
$checkout = git -C $workspace rev-parse HEAD
if ($LASTEXITCODE) { exit 7 }
@{workspace=$workspace; checkout=$checkout; sha=$env:GITHUB_SHA; repo=$env:GITHUB_REPOSITORY; id=$env:GITHUB_RUN_ID; attempt=$env:GITHUB_RUN_ATTEMPT} | ConvertTo-Json -Compress | Add-Content $env:POLL_CALLS
exit ([int]$env:POLL_PUBLISH_EXIT)
`);
  const jobs = 'actions/runs/42/attempts/2/jobs';
  const change = (sha: string) => `commits?sha=${sha}&path=${manifest}&per_page=1`;
  const run = { id: 42, run_attempt: 2, path: '.github/workflows/manifest-live.yml', status: 'completed',
    conclusion: 'success', head_sha: head, head_repository: { full_name: repo } };
  const routes: Record<string, unknown> = {
    'actions/variables/STATIC_LIVE_ENABLED': { value: 'true' },
    'actions/variables/STATIC_ACTIONS_FREE_VERIFIED': { value: 'true' },
    'branches/main': { protected: true, commit: { sha: current } },
    [change(current)]: [{ sha: manifestChange }], [change(head)]: [{ sha: manifestChange }],
    'actions/workflows/manifest-live.yml/runs?branch=main&event=push&per_page=1': { workflow_runs: [run] },
    [jobs]: { jobs: [{ name: 'Validate manifest', conclusion: 'success' }] },
  };
  function tick(publisherExit = 0) {
    const config = join(root, 'routes.json');
    writeFileSync(config, JSON.stringify(Object.fromEntries(Object.entries(routes).map(([k,v]) => [`repos/${repo}/${k}`, v]))));
    const p = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-File', join(tmp, 'tick.ps1'), poll, mirror], { cwd: root,
      env: { ...env, STATIC_PUBLISHER_ROOT: root, POLL_ROUTES: config, POLL_QUERIES: queries, POLL_CALLS: calls, POLL_PUBLISH_EXIT: String(publisherExit) }, encoding: 'utf8', timeout: 45_000 });
    if (p.error) throw p.error;
    return { status: p.status, log: p.stdout + p.stderr };
  }
  return { mirror, routes, run, jobs, change, receipt, calls, queries, tick };
}

for (const reason of ['skipped', 'stale'] as const) {
  test(`poll ignores a ${reason} validation before fetching or publishing`, () => {
    const f = fixture();
    if (reason === 'skipped') f.routes[f.jobs] = { jobs: [{ name: 'Validate manifest', conclusion: 'skipped' }] };
    else f.routes[f.change(current)] = [{ sha: current }];
    const p = f.tick();
    assert.equal(p.status, 0, p.log);
    expect(readFileSync(f.queries, 'utf8')).toContain(reason === 'skipped' ? f.jobs : f.change(head));
    for (const path of [f.calls, f.receipt, join(f.mirror, 'FETCH_HEAD')]) expect(existsSync(path)).toBe(false);
  }, 60_000);
}

test('poll publishes the validated checkout once and ignores the duplicate tick', () => {
  const f = fixture(), first = f.tick();
  assert.equal(first.status, 0, first.log);
  const call = JSON.parse(readFileSync(f.calls, 'utf8'));
  expect(call).toMatchObject({ sha: head, checkout: head, id: '42', attempt: '2', repo });
  expect(existsSync(call.workspace)).toBe(false);
  expect(readFileSync(f.receipt, 'utf8')).toBe(manifestChange);
  f.run.run_attempt++;
  f.routes['actions/runs/42/attempts/3/jobs'] = f.routes[f.jobs];
  const again = f.tick();
  assert.equal(again.status, 0, again.log);
  expect(JSON.parse(readFileSync(f.calls, 'utf8'))).toEqual(call);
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
  expect(readFileSync(f.receipt, 'utf8')).toBe(manifestChange);
}, 120_000);
