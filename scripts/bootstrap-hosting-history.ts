import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { verifyCandidate } from './candidate';

const site = 'static-maven-hub';
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
function check(value: unknown, why: string): asserts value { if (!value) throw Error(why); }
function file(path: string) {
  check(lstatSync(path).isFile(), `Expected regular file: ${path}`);
  return readFileSync(path);
}
function parsed(bytes: Buffer) { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
function outside(parent: string, dest: string) {
  const rel = relative(realpathSync(parent), dest);
  return isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep);
}

// Invoke during exclusive publisher handover, with the current live-channel
// response and driver digest supplied by the trusted operator, never the build.
export function bootstrap(stateDir: string, candidate: string, livePath: string, driver: string,
                          driverDigest: string, capacity: number, output: string, acceptance: string, trustedRepo: string, freezeAt: number) {
  check(Number.isFinite(freezeAt) && freezeAt > 0 && freezeAt <= Date.now() / 1000, 'Invalid publisher freeze timestamp');
  check(Number.isSafeInteger(capacity) && capacity > 0, 'Invalid history capacity');
  const dest = resolve(output), canonical = join(realpathSync(dirname(dest)), basename(dest));
  check(outside(candidate, canonical) && outside(stateDir, canonical), 'Output overlaps evidence');
  check(!lstatSync(dest, { throwIfNoEntry: false }), 'Output already exists');
  const activationPath = join(stateDir, `${site}.activation.json`);
  const activation = file(activationPath), a = parsed(activation);
  const checkCurrent = () => {
    check(!lstatSync(join(stateDir, `${site}.pending.json`), { throwIfNoEntry: false }), 'Unreconciled pending publication');
    check(file(activationPath).equals(activation), 'Activation changed during import');
  };
  checkCurrent();
  const live = parsed(file(livePath)), prefix = `(?:projects/[^/]+/)?sites/${site}/`;
  check(new RegExp(`^${prefix}channels/live$`).test(live.name), 'Not the expected live channel');
  const release = new RegExp(`^${prefix}(?:channels/live/)?releases/([A-Za-z0-9._-]+)$`).exec(live.release?.name)?.[1];
  const version = new RegExp(`^${prefix}versions/([A-Za-z0-9._-]+)$`).exec(live.release?.version?.name)?.[1];
  check(release && version && a.version === 1 && a.site === site && a.release === release, 'Live/activation mismatch');
  const m = verifyCandidate(candidate), driverBytes = file(driver);
  check(driverBytes.length && sha(driverBytes) === driverDigest, 'Driver digest mismatch');
  const names = ['candidate.json', 'hosting.tar', 'selections.json'];
  const blobs = names.map(name => file(join(candidate, name)));
  const object = sha(blobs[0]), archive = sha(blobs[1]), selections = sha(blobs[2]);
  check(m.version === 2 && m.tools.packager.source === 'HEAD' && /^[a-f0-9]{40}$/.test(m.commit) &&
    parsed(blobs[2]).site === site && m.archive.sha256 === archive && m.selections.sha256 === selections &&
    a.archiveSha256 === archive && a.selectionsSha256 === selections, 'Candidate/activation mismatch');
  const receiptPath = join(stateDir, `${site}.confirmed.json`), receiptBytes = file(receiptPath), receipt = parsed(receiptBytes);
  check(receipt.release === release && receipt.archive === archive, 'Trusted publication receipt mismatch');
  if ('sha' in receipt) {
    check(receipt.sha === m.commit, 'Trusted build SHA mismatch');
  } else {
    // Legacy receipts name the triggering change, not the build. Recover the
    // build from the archive-bound release message and independent Git store.
    const manual = /^manual:([0-9a-f]{7,40}):([0-9a-f]{64})$/.exec(live.release.message ?? '');
    check(manual && manual[2] === archive, 'No archive-bound manual release receipt');
    const oid = execFileSync('git', ['-C', trustedRepo, 'rev-parse', '--disambiguate=' + manual[1]], { encoding: 'utf8' }).trim();
    check(oid === m.commit && execFileSync('git', ['-C', trustedRepo, 'cat-file', '-t', oid], { encoding: 'utf8' }).trim() === 'commit', 'Manual release does not identify a unique build commit');
  }
  const smoke = parsed(file(acceptance));
  check(smoke.schema === 1 && smoke.accepted === true && smoke.site === site && smoke.release === release &&
    smoke.version === version && smoke.archive === archive && smoke.selections === selections && Number.isFinite(Date.parse(smoke.observedAt)) &&
    ['browse','descriptor','checksum','jarGet','jarHead'].every(k => smoke.checks?.[k] === true) &&
    (smoke.checks.withdrawn === true || (smoke.checks.withdrawn === null && smoke.withdrawalReason === 'no-withdrawal-in-baseline')), 'Missing or mismatched public acceptance evidence');
  const state = { schema: 1, site, freezeAt, active: { release, version, sha: m.commit, archive, selections, object },
    pending: null, accepted: true, maxBytes: capacity };
  const stateBytes = Buffer.from(JSON.stringify(state) + '\n');
  check(blobs.reduce((n, b) => n + b.length, driverBytes.length + stateBytes.length) <= capacity, 'History capacity exceeded');
  mkdirSync(dest, { mode: 0o700 }); // Atomic reservation: never overwrite existing history.
  try {
    const obj = join(dest, 'objects', object);
    mkdirSync(obj, { recursive: true });
    names.forEach((name, i) => writeFileSync(join(obj, name), blobs[i], { flag: 'wx' }));
    const copied = verifyCandidate(obj);
    check(copied.commit === state.active.sha && copied.tools.packager.source === 'HEAD', 'Copied candidate provenance mismatch');
    mkdirSync(join(dest, 'trusted'));
    writeFileSync(join(dest, 'trusted', 'actions-live.py'), driverBytes, { flag: 'wx' });
    checkCurrent();
    check(file(receiptPath).equals(receiptBytes), 'Publication receipt changed during import');
    writeFileSync(join(dest, 'state.json'), stateBytes, { flag: 'wx' });
    return state;
  } catch (e) { rmSync(dest, { recursive: true, force: true }); throw e; }
}

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  check(args.length === 10, 'Usage: bootstrap-hosting-history.ts STATE_DIR CANDIDATE LIVE_CHANNEL_JSON REVIEWED_DRIVER DRIVER_SHA256 MAX_BYTES NEW_DIR TRUSTED_PUBLIC_ACCEPTANCE_JSON TRUSTED_GIT_REPO FREEZE_EPOCH_SECONDS');
  const [stateDir, candidate, live, driver, digest, cap, out, acceptance, repo, freeze] = args;
  console.log(JSON.stringify(bootstrap(stateDir, candidate, live, driver, digest, Number(cap), out, acceptance, repo, Number(freeze)).active));
}
