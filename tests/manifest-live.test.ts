import {expect, test} from 'bun:test';
import {readFileSync} from 'node:fs';

const workflow = Bun.YAML.parse(readFileSync(new URL('../.github/workflows/manifest-live.yml', import.meta.url), 'utf8')) as any;
const manifest = 'mappings/projects.json';

test('only main pushes changing deployment inputs trigger validation', () => {
  expect(workflow.name).toBe('Manifest live');
  expect(workflow.on).toEqual({push: {branches: ['main'], paths: [
    manifest, 'scripts/**', 'package.json', 'bun.lock*', 'bunfig.toml', '.env', '.env.*', '.github/workflows/manifest-live.yml',
  ]}});
  const matches = (event: string, branch: string, paths: string[]) => {
    const filter = workflow.on[event];
    return !!filter && filter.branches.includes(branch) && paths.some(path =>
      filter.paths.some((pattern: string) => new Bun.Glob(pattern).match(path)));
  };
  for (const path of [manifest, 'scripts/a.ts', 'scripts/sub/a.ts', 'package.json', 'bun.lock', 'bun.lockb', 'bunfig.toml', '.env', '.env.production', '.github/workflows/manifest-live.yml'])
    expect(matches('push', 'main', ['README.md', path])).toBe(true);
  for (const event of ['pull_request', 'pull_request_target', 'workflow_dispatch', 'workflow_run'])
    expect(matches(event, 'main', [manifest])).toBe(false);
  expect(matches('push', 'release', [manifest])).toBe(false);
  expect(matches('push', 'main', ['README.md', 'docs/setup.md', 'mappings/preloading-tricks.json',
    'other/package.json', 'other/bun.lock', 'scripts-old/a.ts', '.github/workflows/other.yml'])).toBe(false);
});

test('read-only validation requires an ordinary push and verifies its revision and changed inputs', () => {

  expect(workflow.permissions).toEqual({contents: 'read'});
  expect(workflow.concurrency).toEqual({group: 'manifest-live-main', 'cancel-in-progress': false});
  expect(Object.keys(workflow.jobs)).toEqual(['validate']);
  const job = workflow.jobs.validate;
  expect(job.name).toBe('Validate manifest');
  expect(job['runs-on']).toBe('ubuntu-24.04');
  expect(job.if.split(/\s*&&\s*/)).toEqual([
    "github.repository == 'SettingDust/static-maven-hub'", "github.event_name == 'push'",
    "github.ref == 'refs/heads/main'",
    '!github.event.deleted', '!github.event.created', '!github.event.forced',
  ]);
  expect(Object.keys(job).sort()).toEqual(['if', 'name', 'runs-on', 'steps', 'timeout-minutes']);
  const [checkout, change, setup, checks] = job.steps;
  expect(job.steps).toHaveLength(4);
  expect(checkout).toEqual({uses: 'actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683', with: {
    ref: '${{ github.sha }}', 'fetch-depth': 0, 'persist-credentials': false,
  }});
  expect(change.env).toEqual({BEFORE: '${{ github.event.before }}'});
  expect(change.run).toContain(`manifest=${manifest}\n`);
  expect(change.run).toContain('"$(git rev-parse HEAD)" == "$GITHUB_SHA"');
  expect(change.run).toContain('git merge-base --is-ancestor "$BEFORE" "$GITHUB_SHA"');
  expect(change.run).toContain('git diff --no-renames --name-only "$BEFORE" "$GITHUB_SHA" --');
  expect(change.run).toContain(`"$manifest" ':(top,glob)scripts/**' package.json ':(top,glob)bun.lock*' bunfig.toml .env ':(top,glob).env.*' .github/workflows/manifest-live.yml`);
  expect(change.run).toContain('[[ -n "$changed" && -f "$manifest" && ! -L "$manifest" ]]');
  expect(change['continue-on-error']).toBeUndefined();
  expect(change.if).toBeUndefined();
  expect(setup).toEqual({uses: 'oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6', with: {
    'bun-version': '1.4.2', 'no-cache': true,
  }});
  expect(checks).toEqual({name: 'Run controlled tests', run: 'bun test tests/manifest-live.test.ts tests/candidate.test.ts tests/firebase-projects.test.ts tests/platform-projects.test.ts tests/platform-candidate-e2e.test.ts'});
});
