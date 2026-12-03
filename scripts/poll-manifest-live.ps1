# Install a reviewed copy outside the checkout. Run once per scheduler tick.
[CmdletBinding()]param([Parameter(Mandatory)][string]$Mirror)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot publisher-gate.ps1)
$root = $env:STATIC_PUBLISHER_ROOT
if (!$root -or ![IO.Path]::IsPathFullyQualified($root)) { throw 'Set STATIC_PUBLISHER_ROOT to the persistent publisher directory' }
$Mirror = (Resolve-Path -LiteralPath $Mirror).Path
$cfg = Get-Content -LiteralPath (Join-Path $root publisher.json) -Raw | ConvertFrom-Json -AsHashtable
$pollLock = [IO.File]::Open((Join-Path $root 'poll.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
try {
    $run = ApprovedRun gh $cfg.git $Mirror $cfg.workflowBlob
    if (!$run) { return }
    $sha = $run.head_sha
    $receipt = Join-Path $root 'last-published-sha.txt'
    if ((Test-Path -LiteralPath $receipt) -and (Get-Content -LiteralPath $receipt -Raw).Trim() -ceq $sha) { return }
    $workspace = Join-Path $root ('checkouts/' + [guid]::NewGuid().ToString())
    MirrorGit $cfg.git $Mirror @('worktree','add','--detach',$workspace,$sha) | Out-Null
    try {
        $env:GITHUB_REPOSITORY=$PublisherRepo; $env:GITHUB_SHA=$sha; $env:GITHUB_WORKSPACE=$workspace
        $env:STATIC_PUBLISHER_MIRROR=$Mirror
        $env:GITHUB_RUN_ID=[string]$run.id; $env:GITHUB_RUN_ATTEMPT=[string]$run.run_attempt
        & pwsh -NoProfile -File (Join-Path $root 'bin/auto-publish.ps1')
        if ($LASTEXITCODE) { throw 'Trusted publisher failed; inspect live and pending state before retry' }
        $tmp = "$receipt.$([guid]::NewGuid()).tmp"
        [IO.File]::WriteAllText($tmp,$sha); [IO.File]::Move($tmp,$receipt,$true)
    } finally { MirrorGit $cfg.git $Mirror @('worktree','remove','--force',$workspace) | Out-Null }
} finally { $pollLock.Dispose() }
