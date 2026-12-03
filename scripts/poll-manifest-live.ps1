# Install a reviewed copy outside the checkout. Run once per scheduler tick.
[CmdletBinding()]param([Parameter(Mandatory)][string]$Mirror)
$ErrorActionPreference = 'Stop'
$repo = 'SettingDust/static-maven-hub'
$workflow = '.github/workflows/manifest-live.yml'
$manifest = 'mappings/preloading-tricks-project.json'
$root = $env:STATIC_PUBLISHER_ROOT
if (!$root -or ![IO.Path]::IsPathFullyQualified($root)) { throw 'Set STATIC_PUBLISHER_ROOT to the persistent publisher directory' }
function Github([string]$path) {
    $result = & gh api "repos/$repo/$path"
    if ($LASTEXITCODE) { throw "GitHub query failed: $path" }
    return ($result | ConvertFrom-Json)
}
function GitMirror([string[]]$GitArgs) {
    $output = & git -C $Mirror @GitArgs
    if ($LASTEXITCODE) { throw "git $($GitArgs[0]) failed" }
    return $output
}
$pollLock = [IO.File]::Open((Join-Path $root 'poll.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
try {
    foreach ($key in 'STATIC_LIVE_ENABLED','STATIC_ACTIONS_FREE_VERIFIED') {
        if ((Github "actions/variables/$key").value -cne 'true') { Write-Output "Disabled: $key"; return }
    }
    $branch = Github 'branches/main'
    if (!$branch.protected) { throw 'main must be protected' }
    $current = $branch.commit.sha
    # Pin the latest change to the manifest, not just its contents (A -> B -> A).
    $change = @(Github "commits?sha=$current&path=$manifest&per_page=1")[0].sha
    $runs = (Github 'actions/workflows/manifest-live.yml/runs?branch=main&event=push&per_page=1').workflow_runs
    if (!$runs) { return }
    $run = $runs[0]
    if ($run.path -cne $workflow -or $run.head_repository.full_name -ine $repo -or $run.status -ne 'completed' -or $run.conclusion -ne 'success') { return }
    $sha = $run.head_sha
    if ($sha -notmatch '^[a-f0-9]{40}$') { throw 'Invalid run SHA' }
    $runChange = @(Github "commits?sha=$sha&path=$manifest&per_page=1")[0].sha
    if (!$change -or !$runChange -or $change -ne $runChange) { return }
    $jobs = (Github "actions/runs/$($run.id)/attempts/$($run.run_attempt)/jobs").jobs
    if (@($jobs | Where-Object { $_.name -ceq 'Validate manifest' -and $_.conclusion -ceq 'success' }).Count -ne 1) { return }
    $receipt = Join-Path $root 'last-manifest-run.txt'
    $key = $change
    if ((Test-Path $receipt) -and (Get-Content $receipt -Raw).Trim() -ceq $key) { return }
    # Mirror and worktree locations are admin-owned. Only fetch from the fixed repository.
    GitMirror @('fetch','--no-tags',"https://github.com/$repo.git",'refs/heads/main') | Out-Null
    GitMirror @('merge-base','--is-ancestor',$sha,'FETCH_HEAD') | Out-Null
    $workspace = Join-Path $root ('checkouts/' + [guid]::NewGuid().ToString())
    GitMirror @('worktree','add','--detach',$workspace,$sha) | Out-Null
    try {
        $env:GITHUB_REPOSITORY=$repo; $env:GITHUB_SHA=$sha; $env:GITHUB_WORKSPACE=$workspace
        $env:STATIC_MANIFEST_CHANGE=$change
        $env:GITHUB_RUN_ID=[string]$run.id; $env:GITHUB_RUN_ATTEMPT=[string]$run.run_attempt
        & pwsh -NoProfile -File (Join-Path $root 'bin/auto-publish.ps1')
        if ($LASTEXITCODE) { throw 'Trusted publisher failed; inspect live and pending state before retry' }
        $tmp = "$receipt.$([guid]::NewGuid()).tmp"
        [IO.File]::WriteAllText($tmp,$key); [IO.File]::Move($tmp,$receipt,$true)
    } finally { GitMirror @('worktree','remove','--force',$workspace) | Out-Null }
} finally { $pollLock.Dispose() }
