import {expect, test} from 'bun:test';
import {readFileSync} from 'node:fs';

const workflow = Bun.YAML.parse(readFileSync(new URL('../.github/workflows/manifest-live.yml', import.meta.url), 'utf8')) as any;
const manifest = 'mappings/preloading-tricks-project.json';

test('only protected main manifest pushes can authorize the hosted read-only validation job', () => {
  expect(workflow.name).toBe('Manifest live');
  expect(workflow.on).toEqual({push: {branches: ['main'], paths: [manifest]}});
  const matches = (event: string, branch: string, paths: string[]) => {
    const filter = workflow.on[event];
    return !!filter && filter.branches.includes(branch) && paths.some(path => filter.paths.includes(path));
  };
  expect(matches('push', 'main', ['README.md', manifest])).toBe(true);
  for (const event of ['pull_request', 'pull_request_target', 'workflow_dispatch', 'workflow_run'])
    expect(matches(event, 'main', [manifest])).toBe(false);
  expect(matches('push', 'release', [manifest])).toBe(false);
  expect(matches('push', 'main', ['README.md', 'mappings/preloading-tricks.json'])).toBe(false);

  expect(workflow.permissions).toEqual({contents: 'read'});
  expect(workflow.concurrency).toEqual({group: 'manifest-live-main', 'cancel-in-progress': false});
  expect(Object.keys(workflow.jobs)).toEqual(['validate']);
  const job = workflow.jobs.validate;
  expect(job.name).toBe('Validate manifest');
  expect(job['runs-on']).toBe('ubuntu-24.04');
  expect(job.if.split(/\s*&&\s*/)).toEqual([
    "github.repository == 'SettingDust/static-maven-hub'", "github.event_name == 'push'",
    "github.ref == 'refs/heads/main'", 'github.ref_protected',
    '!github.event.deleted', '!github.event.created', '!github.event.forced',
    "vars.STATIC_LIVE_ENABLED == 'true'", "vars.STATIC_ACTIONS_FREE_VERIFIED == 'true'",
  ]);
  expect(Object.keys(job).sort()).toEqual(['if', 'name', 'runs-on', 'steps', 'timeout-minutes']);
  const [checkout, change, setup, checks] = job.steps;
  expect(job.steps).toHaveLength(4);
  expect(checkout).toEqual({uses: 'actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683', with: {
    ref: '${{ github.sha }}', 'fetch-depth': 0, 'persist-credentials': false,
  }});
  expect(change.env).toEqual({BEFORE: '${{ github.event.before }}'});
  expect(change.run).toContain(`manifest=${manifest}\n`);
  expect(change.run).toContain('git diff --no-renames --name-only "$BEFORE" "$GITHUB_SHA" -- "$manifest"');
  expect(change.run).toContain('"$changed" == "$manifest" && -f "$manifest" && ! -L "$manifest"');
  expect(change['continue-on-error']).toBeUndefined();
  expect(change.if).toBeUndefined();
  expect(setup).toEqual({uses: 'oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6', with: {
    'bun-version': '1.4.2', 'no-cache': true,
  }});
  expect(checks).toEqual({name: 'Run controlled tests', run: 'bun test tests/manifest-live.test.ts tests/candidate.test.ts tests/firebase-projects.test.ts tests/platform-projects.test.ts tests/platform-candidate-e2e.test.ts'});
});
