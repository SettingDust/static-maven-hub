import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { packSite } from '../scripts/candidate';

const driver = fileURLToPath(new URL('../scripts/auto-publish.ps1', import.meta.url));
const pwsh = Bun.which('pwsh');
const site = 'static-maven-hub';
const manifest = 'mappings/projects.json';
const commit = 'a'.repeat(40);
function makeCandidate(dir: string, config: Record<string, unknown> = { hosting: { public: 'public' } }) {
  const tree = join(dir, 'staging'), candidate = join(dir, 'candidate');
  mkdirSync(join(tree, 'public'), { recursive: true }); mkdirSync(candidate);
  writeFileSync(join(tree, 'firebase.json'), JSON.stringify(config));
  writeFileSync(join(tree, 'public', 'index.html'), 'fixture');
  packSite(tree, candidate, { commit, input: { path: manifest, size: 2, sha256: 'b'.repeat(64) },
    tools: { bun: 'test', git: 'test', packager: { source: 'HEAD', sha256: 'c'.repeat(64) } } }, { site, choices: {} });
}

// Load production function bodies without executing the installed publisher entry point.
const loadFunctions = String.raw`
$ErrorActionPreference = 'Stop'
$tokens = $errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($env:TEST_SCRIPT, [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw $errors[0] }
foreach ($node in $ast.EndBlock.Statements) {
  if ($node -is [System.Management.Automation.Language.FunctionDefinitionAst]) {
    . ([ScriptBlock]::Create($node.Extent.Text))
  }
}
function Invoke-RestMethod { throw 'Unexpected network request' }
function Invoke-WebRequest { throw 'Unexpected network request' }
function Rejects([scriptblock]$action, [string]$reason) {
  try { & $action | Out-Null } catch { if ($_.Exception.Message -like $reason) { return }; throw }
  throw "Did not reject: $reason"
}
`;

function runPS(body: string, setup?: (dir: string) => void) {
  if (!pwsh) throw Error('PowerShell 7 is required to exercise the publisher');
  const dir = mkdtempSync(join(tmpdir(), 'hub-publisher-'));
  try {
    setup?.(dir);
    const env: Record<string,string> = { TEST_SCRIPT: driver, TEST_ROOT: dir, HOME: dir, USERPROFILE: dir,
      TEMP: dir, TMP: dir, PATH: dir, TEST_BUN: process.execPath, POWERSHELL_TELEMETRY_OPTOUT: '1' };
    for (const key of ['SystemRoot','WINDIR','ComSpec','PATHEXT']) if (process.env[key]) env[key] = process.env[key]!;
    const result = Bun.spawnSync([pwsh, '-NoProfile', '-NonInteractive', '-EncodedCommand',
      Buffer.from(loadFunctions + body, 'utf16le').toString('base64')], { cwd: dir, env, timeout: 20000 });
    expect(result.stdout.toString() + result.stderr.toString()).not.toContain('FAKE-CLOUD-CANARY');
    if (result.exitCode !== 0) throw Error(result.stdout.toString() + result.stderr.toString());
    return result.stdout.toString().trim();
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('preflight refuses unknown billing or a non-live release on another site', () => {
  expect(runPS(String.raw`
$site='static-maven-hub'
function CloudGet($uri) { $script:lastUri=$uri; $answer }
$answer=[pscustomobject]@{projectId=$site;billingEnabled=$false}; CheckBilling
Require ($lastUri -ceq "https://cloudbilling.googleapis.com/v1/projects/$site/billingInfo") 'wrong billing endpoint'
foreach ($v in $true, 'false', $null) { $answer.billingEnabled=$v; Rejects { CheckBilling } '*Billing*' }
$answer.billingEnabled=$false; $answer.projectId='elsewhere'; Rejects { CheckBilling } '*Billing*'
$answer=[pscustomobject]@{name="sites/$site/channels/live";release=[pscustomobject]@{name="sites/$site/releases/R1";version=@{name="sites/$site/versions/V1"};type='DEPLOY';message='published'}}
$release=Live; Require ($release.id -ceq 'R1' -and $release.message -ceq 'published') 'lost live identity'
Require ($lastUri -ceq "https://firebasehosting.googleapis.com/v1beta1/sites/$site/channels/live") 'wrong hosting endpoint'
$answer.release.version.name='sites/elsewhere/versions/V1'; Rejects { Live } '*active site version*'
$answer.release.name='sites/elsewhere/releases/R1'; Rejects { Live } '*live release*'
'passed'
`)).toBe('passed');
});

test('activation is bound to the exact candidate and confirmed remote deployment; journal survives errors', () => {
  const out = runPS(String.raw`
$site='static-maven-hub'; $candidates=$env:TEST_ROOT; $id='1'*32
$dir=Join-Path $candidates $id; Move-Item (Join-Path $candidates candidate) $dir
$activation=Join-Path $candidates active.json; $journal=Join-Path $candidates pending.json; $receipt=Join-Path $candidates receipt.json
$bun=$env:TEST_BUN; $verifier=Join-Path (Split-Path $env:TEST_SCRIPT) candidate.ts
$m=ReadJson (Join-Path $dir candidate.json)
$pending=@{id=$id;before='R1';message=('hub:'+ $id + ':' + $m.archive.sha256);change='a'*40;selections=$m.selections.sha256}
$live=@{id='R2';type='DEPLOY';message=$pending.message}
AtomicJson $journal $pending; AtomicJson $activation @{release='R1'}
function Unchanged { Require ((ReadJson $activation).release -ceq 'R1' -and (Test-Path $journal) -and !(Test-Path $receipt)) 'unconfirmed release advanced state' }
$live.id='R1'; Rejects { RecordRelease $pending $live } '*does not confirm*'; Unchanged
$live.id='R2'; $live.type='ROLLBACK'; Rejects { RecordRelease $pending $live } '*does not confirm*'; Unchanged
$live.type='DEPLOY'; $live.message='foreign'; Rejects { RecordRelease $pending $live } '*does not confirm*'; Unchanged
$live.message=$pending.message; $pending.selections='e'*64; Rejects { RecordRelease $pending $live } '*mismatch*'; Unchanged
$pending=ReadJson $journal
$tar=Join-Path $dir hosting.tar; $bytes=[IO.File]::ReadAllBytes($tar); [IO.File]::WriteAllBytes($tar, [byte[]](42))
Rejects { RecordRelease $pending $live } '*verification failed*'; Unchanged; [IO.File]::WriteAllBytes($tar,$bytes)
# Simulate confirmed live activation followed by a local receipt write failure.
$realReceipt=$receipt; $receipt=Join-Path $candidates 'missing/receipt.json'
try { RecordRelease $pending $live } catch { if (!(Test-Path $journal) -or (ReadJson $activation).release -cne 'R2') { throw } }
$receipt=$realReceipt; RecordRelease (ReadJson $journal) $live
$active=ReadJson $activation
Require ($active.site -ceq $site -and $active.release -ceq 'R2' -and $active.archiveSha256 -ceq (HashFile $tar) -and $active.selectionsSha256 -ceq (HashFile (Join-Path $dir selections.json))) 'activation not bound to exact bytes'
Require (!(Test-Path $journal) -and (ReadJson $receipt).sha -ceq $m.commit -and (PriorCandidate $active) -ceq $dir) 'recovery not complete'
$active.selectionsSha256='f'*64; Rejects { PriorCandidate $active } '*exact candidate*'
'passed'
`, makeCandidate);
  expect(out.split(/\r?\n/).at(-1)).toBe('passed');
}, 30000);

test('isolated builder receives only explicit system paths and public build arguments', () => {
  expect(runPS(String.raw`
$git='C:\tools\git.exe'; $bun='C:\tools\bun.exe'; $buildRoot=$env:TEST_ROOT; $workspace=$env:TEST_ROOT
$keys='CURSEFORGE_API_KEY','CURSEFORGE_DISTRIBUTION_APPROVED','GOOGLE_APPLICATION_CREDENTIALS','GH_TOKEN','GITHUB_TOKEN','FIREBASE_TOKEN','UNKNOWN_FUTURE_SECRET'
foreach ($key in $keys) { [Environment]::SetEnvironmentVariable($key, 'fake-private-value') }
$psi=[Diagnostics.ProcessStartInfo]::new(); SetBuilderEnvironment $psi @{argv=@('run')}
foreach ($key in $keys) { Require (!$psi.Environment.ContainsKey($key)) 'builder environment leaked a private input' }
Require ($psi.Environment['GIT_CONFIG_KEY_0'] -ceq 'safe.directory' -and $psi.Environment['HUB_ARGS'] -ceq '{"argv":["run"]}') 'missing builder inputs'
'passed'
`)).toBe('passed');
});

test('real publish tail gates, journals, deploys to fixed live site and confirms independently', () => {
  expect(runPS(String.raw`
$site='static-maven-hub'; $extract=$env:TEST_ROOT; $id='1'*32; $env:GITHUB_SHA='a'*40
$journal=Join-Path $extract pending.json; $dir=Join-Path $extract candidate; $m=ReadJson (Join-Path $dir candidate.json)
$live=@{id='before'}; $firebase='MockFirebase'; $script:events=@(); $script:mode='ok'
function CheckBilling { $script:events+='billing'; if ($mode -eq 'billing') { throw 'billing blocked' } }
function AssertCurrentRun { $script:events+='approval'; if ($mode -eq 'stale') { throw 'stale' } }
function Live { $script:events+='live'; if ($mode -eq 'changed') { return @{id='foreign'} }; $live }
function MockFirebase {
  $script:events+='deploy'
  Require ((Get-Location).Path -eq $extract -and (Test-Path $journal)) 'deploy not from journaled extract'
  $entry=ReadJson $journal; $argv=@('deploy','--non-interactive','--project',$site,'--only','hosting','--config',(Join-Path $extract firebase.json),'--message',$entry.message)
  Require (($args -join '|') -ceq ($argv -join '|')) 'wrong deploy target or arguments'
  $global:LASTEXITCODE=1 # CLI status cannot confirm whether Hosting received the request.
}
function RecordRelease($p,$remote) { $script:events+='confirm'; Require ($remote.id -cne $p.before) 'unconfirmed' }
# Exercise the exact final preflight and deploy block; skip the Windows identity provisioning entry.
$outer=@($ast.EndBlock.Statements | Where-Object { $_ -is [System.Management.Automation.Language.TryStatementAst] })[-1]
$ops=@($outer.Body.Statements); $start=@(0..($ops.Count-1) | Where-Object { $ops[$_].Extent.Text -match '^\$config\s*=' })
Require ($start.Count -eq 1) 'cannot locate deploy preflight'
$tail=[ScriptBlock]::Create(($ops[$start[0]..($ops.Count-1)] | ForEach-Object { $_.Extent.Text }) -join [Environment]::NewLine)
$config=Join-Path $extract firebase.json
foreach ($bad in '{"hosting":{"public":"public","site":"elsewhere"}}','{"hosting":{"public":"public","predeploy":["cmd"]}}','{"hosting":[{"public":"public"}]}','{"hosting":{"public":"public"},"functions":{}}') {
  [IO.File]::WriteAllText($config,$bad)
  Rejects { & $tail } '*config*'; Require (!$events.Count -and !(Test-Path $journal)) 'unexpected side effect for invalid target'
}
[IO.File]::WriteAllText($config,'{"hosting":{"public":"public"}}')
foreach ($scenario in 'billing','stale','changed') {
  $script:mode=$scenario
  $script:events=@(); Rejects { & $tail } '*'; Require ('deploy' -notin $events -and !(Test-Path $journal)) 'deployed despite failed preflight'
}
$script:mode='ok'; $script:events=@(); Rejects { & $tail } '*unconfirmed*'
Require (($events -join ',') -ceq 'billing,live,approval,deploy,live,confirm' -and (ReadJson $journal).sha -ceq $env:GITHUB_SHA) 'wrong mutation order or missing journal'
'passed'
`, makeCandidate)).toBe('passed');
});

test('publisher independently requires the exact still-current approved SHA, run and attempt', () => {
  expect(runPS(String.raw`
$cfg=@{workflowBlob='b'*40}; $env:GITHUB_SHA='a'*40; $env:GITHUB_RUN_ID='42'; $env:GITHUB_RUN_ATTEMPT='1'
$r=@{head_sha=$env:GITHUB_SHA;id=42;run_attempt=1}
function ApprovedRun($gh,$git,$mirror,$blob) { Require ($blob -ceq $cfg.workflowBlob) 'missing trusted pin'; $r }
AssertCurrentRun
foreach ($key in 'head_sha','id','run_attempt') { $old=$r[$key]; $r[$key]='99'; Rejects { AssertCurrentRun } '*exact workflow run*'; $r[$key]=$old }
$r=$null; Rejects { AssertCurrentRun } '*exact workflow run*'
'passed'
`)).toBe('passed');
});

test('ADC and server diagnostic text do not escape CloudGet on success or failure', () => {
  expect(runPS(String.raw`
$python='MockToken'; $secret='FAKE-CLOUD-CANARY'; $script:failRead=$false
function MockToken { $global:LASTEXITCODE=0; Write-Error ('SDK '+$secret) -ErrorAction Continue; $secret }
function Invoke-RestMethod($Uri,$Headers,$TimeoutSec) {
  Require ($Headers.Authorization -ceq "Bearer $secret" -and $Uri -ceq 'https://example.invalid/no-network') 'token or endpoint mismatch'
  if ($failRead) { throw ('private response echoed '+$secret) }; return 'ok'
}
Require ((CloudGet 'https://example.invalid/no-network') -ceq 'ok') 'read failed'
$script:failRead=$true
try { CloudGet 'https://example.invalid/no-network'; throw 'should refuse' } catch { Require ($_.Exception.Message -like 'Google API read failed*') 'unsafe or missing cloud failure' }
'passed'
`)).toBe('passed');
});

test('candidate provenance rejects mismatched HEAD, packager, manifest bytes or schema', () => {
  expect(runPS(String.raw`
$dir=Join-Path $env:TEST_ROOT candidate
$m=ReadJson (Join-Path $dir candidate.json); $env:GITHUB_SHA='a'*40; $platform=$true
$manifest='mappings/projects.json'; $inputDigest='b'*64; $packagerHash='c'*64
$guards=@($ast.FindAll({param($n) $n -is [System.Management.Automation.Language.CommandAst] -and $n.GetCommandName() -eq 'Require' -and $n.Extent.Text.Contains('Candidate provenance mismatch')},$true))
Require ($guards.Count -eq 1) 'cannot locate candidate provenance check'
$guard=[ScriptBlock]::Create($guards[0].Extent.Text); & $guard
foreach ($change in { $m.commit='f'*40 },{ $m.tools.packager.source='working-tree' },{ $m.tools.packager.sha256='f'*64 },{ $m.input.path='other.json' },{ $m.input.sha256='f'*64 },{ $m.version=1 }) {
  $m=ReadJson (Join-Path $dir candidate.json); & $change; Rejects { & $guard } '*provenance mismatch*'
}
'passed'
`, makeCandidate)).toBe('passed');
});
