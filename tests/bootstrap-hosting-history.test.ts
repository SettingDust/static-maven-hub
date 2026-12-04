import { afterEach, beforeEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bootstrap } from '../scripts/bootstrap-hosting-history';
import { packSite, verifyCandidate } from '../scripts/candidate';

const site = 'static-maven-hub', prefix = `sites/${site}`, commit = 'a'.repeat(40);
const digest = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
let root: string, c: string, state: string, activation: string, evidence: string, driver: string, out: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'history-test-'));
  c = join(root, 'candidate'); state = join(root, 'state'); activation = join(state, `${site}.activation.json`);
  driver = join(root, 'driver'); evidence = join(root, 'live'); out = join(root, 'new-history');
  const generated = join(root, 'generated');
  mkdirSync(join(generated, 'public'), { recursive: true }); mkdirSync(c); mkdirSync(state);
  writeFileSync(join(generated, 'firebase.json'), '{}'); writeFileSync(join(generated, 'public', 'index.html'), 'test');
  packSite(generated, c, { commit, tools: { bun: 'test', git: 'test', packager: { source: 'HEAD', sha256: digest('source') } },
    input: { path: 'mappings/projects.json', size: 2, sha256: digest('{}') } }, { site, choices: {} });
  const m = verifyCandidate(c);
  writeFileSync(activation, JSON.stringify({ version: 1, site, release: 'r1', archiveSha256: m.archive.sha256, selectionsSha256: m.selections.sha256 }));
  writeFileSync(join(state, `${site}.confirmed.json`), JSON.stringify({ sha: commit, release:'r1', archive:m.archive.sha256 }));
  writeFileSync(join(root, 'acceptance'), JSON.stringify({ schema:1, site, release:'r1', version:'v1', archive:m.archive.sha256, selections:m.selections.sha256, accepted:true, observedAt:new Date().toISOString(), checks:{browse:true,descriptor:true,checksum:true,jarGet:true,jarHead:true,withdrawn:true} }));
  writeFileSync(evidence, JSON.stringify({ name: prefix + '/channels/live', release: { name: prefix + '/channels/live/releases/r1', version: { name: prefix + '/versions/v1' } } }));
  writeFileSync(driver, '# reviewed');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
const run = (cap = 1_000_000, pin = digest('# reviewed'), freezeAt = 1700000000.125) => bootstrap(state, c, evidence, driver, pin, cap, out, join(root, 'acceptance'), root, freezeAt);
test('invalid or future freeze timestamps cannot seed history', () => {
  for (const t of [NaN, Infinity, 0, Date.now() / 1000 + 300]) expect(() => run(1000000, digest('# reviewed'), t)).toThrow('freeze timestamp');
  expect(existsSync(out)).toBe(false);
});
test('import recovers the exact candidate and driver; existing history is untouched', () => {
  const imported = run(), a = imported.active;
  expect(imported.freezeAt).toBe(1700000000.125);
  expect(a).toMatchObject({ sha: commit, release: 'r1', version: 'v1', object: digest(readFileSync(join(c, 'candidate.json'))) });
  expect(JSON.parse(readFileSync(join(out, 'state.json'), 'utf8'))).toEqual(imported);
  const restored = verifyCandidate(join(out, 'objects', a.object));
  expect(restored.archive.sha256).toBe(a.archive); expect(restored.selections.sha256).toBe(a.selections);
  expect(readFileSync(join(out, 'trusted', 'actions-live.py'), 'utf8')).toBe('# reviewed');
  expect(() => run()).toThrow('already exists');
});
for (const key of ['release', 'archiveSha256', 'selectionsSha256']) test(`reject activation mismatch: ${key}`, () => {
  const a = JSON.parse(readFileSync(activation, 'utf8')); a[key] = 'wrong'; writeFileSync(activation, JSON.stringify(a));
  expect(() => run()).toThrow(); expect(existsSync(out)).toBe(false);
});
test('reject pending intent, insufficient capacity, unverified driver and preview evidence', () => {
  expect(() => run(1)).toThrow('capacity'); expect(() => run(100000, digest('wrong'))).toThrow('Driver digest');
  const pending = join(state, `${site}.pending.json`); writeFileSync(pending, '{}'); expect(() => run()).toThrow('pending'); rmSync(pending);
  const live = JSON.parse(readFileSync(evidence, 'utf8')); live.name = prefix + '/channels/test'; writeFileSync(evidence, JSON.stringify(live));
  expect(() => run()).toThrow('live channel'); expect(existsSync(out)).toBe(false);
});
test('candidate self-reported SHA does not establish trusted build provenance', () => {
  const path = join(c, 'candidate.json'), candidate = JSON.parse(readFileSync(path, 'utf8'));
  candidate.commit = 'b'.repeat(40); writeFileSync(path, JSON.stringify(candidate));
  expect(() => run()).toThrow('Trusted build SHA mismatch'); expect(existsSync(out)).toBe(false);
});
test('actual live activation without public acceptance for this archive cannot be imported', () => {
  const path = join(root, 'acceptance'), smoke = JSON.parse(readFileSync(path, 'utf8'));
  smoke.archive = 'b'.repeat(64); writeFileSync(path, JSON.stringify(smoke));
  expect(() => run()).toThrow('public acceptance'); expect(existsSync(out)).toBe(false);
  rmSync(path); expect(() => run()).toThrow(); expect(existsSync(out)).toBe(false);
});
test('legacy trigger receipt needs an archive-bound manual release and unique Git commit', () => {
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding:'utf8' }).trim();
  git('init','--quiet'); git('-c','user.name=test','-c','user.email=test@example.invalid','-c','commit.gpgsign=false','commit','--allow-empty','-m','test');
  const oid = git('rev-parse','HEAD');
  const path = join(c, 'candidate.json'), candidate = JSON.parse(readFileSync(path, 'utf8'));
  candidate.commit = oid; writeFileSync(path, JSON.stringify(candidate));
  writeFileSync(join(state, `${site}.confirmed.json`), JSON.stringify({ change:'c'.repeat(40), release:'r1', archive:candidate.archive.sha256 }));
  expect(() => run()).toThrow('No archive-bound');
  const live = JSON.parse(readFileSync(evidence, 'utf8'));
  live.release.message = `manual:0123456:${candidate.archive.sha256}`; writeFileSync(evidence, JSON.stringify(live));
  expect(() => run()).toThrow('unique build commit');
  live.release.message = `manual:${oid.slice(0,7)}:${candidate.archive.sha256}`; writeFileSync(evidence, JSON.stringify(live));
  expect(run().active.sha).toBe(oid);
});
