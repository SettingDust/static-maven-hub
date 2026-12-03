# Installed by an administrator alongside both entry points, never sourced from a candidate.
$PublisherRepo = 'SettingDust/static-maven-hub'
$PublisherWorkflow = '.github/workflows/manifest-live.yml'
$PublisherPaths = @('mappings/projects.json','scripts','package.json',':(top,glob)bun.lock*','bunfig.toml','.env',':(top,glob).env.*',$PublisherWorkflow)

function PublisherApi($gh, [string]$path) {
    $result = & $gh api --hostname github.com -H 'Cache-Control: no-cache' "repos/$PublisherRepo/$path"
    if ($LASTEXITCODE) { throw "GitHub query failed: $path" }
    return ($result | ConvertFrom-Json -AsHashtable)
}

function MirrorGit($git, $mirror, [string[]]$gitArgs) {
    $output = & $git --no-replace-objects -C $mirror @gitArgs
    if ($LASTEXITCODE) { throw "git $($gitArgs[0]) failed" }
    return $output
}

function ApprovedRun($gh, $git, $mirror, $workflowBlob) {
    if ($workflowBlob -cnotmatch '^[0-9a-f]{40}$') { throw 'Configure the reviewed workflowBlob in trusted publisher.json' }
    $runs = (PublisherApi $gh 'actions/workflows/manifest-live.yml/runs?branch=main&event=push&per_page=1').workflow_runs
    if (!$runs) { return }
    $run = $runs[0]; $sha = $run.head_sha
    if ($run.path -cne $PublisherWorkflow -or $run.repository.full_name -ine $PublisherRepo -or $run.head_repository.full_name -ine $PublisherRepo -or
        $run.event -cne 'push' -or $run.head_branch -cne 'main' -or $run.status -cne 'completed' -or $run.conclusion -cne 'success') { return }
    if ($sha -cnotmatch '^[0-9a-f]{40}$' -or $run.id -notmatch '^[1-9][0-9]*$' -or $run.run_attempt -notmatch '^[1-9][0-9]*$') { throw 'Invalid workflow run identity' }
    $jobs = (PublisherApi $gh "actions/runs/$($run.id)/attempts/$($run.run_attempt)/jobs").jobs
    if (@($jobs | Where-Object { $_.name -ceq 'Validate manifest' -and $_.conclusion -ceq 'success' -and $_.head_sha -ceq $sha -and $_.run_id -eq $run.id }).Count -ne 1) { return }

    MirrorGit $git $mirror @('fetch','--no-tags','--no-recurse-submodules',"https://github.com/$PublisherRepo.git",'refs/heads/main') | Out-Null
    $tip = MirrorGit $git $mirror @('rev-parse','FETCH_HEAD^{commit}')
    if ((MirrorGit $git $mirror @('rev-parse','--is-shallow-repository')) -cne 'false') { throw 'Full trusted mirror required' }
    if ($sha -cne $tip) {
        # Only tolerate later first-parent commits outside the trigger paths. Inspect
        # their history, not just final tree equality: A -> B -> A is a new change.
        $steps = MirrorGit $git $mirror @('rev-list','--first-parent','--count',"$sha..$tip")
        if ((MirrorGit $git $mirror @('rev-parse',"$tip~$steps")) -cne $sha) { return }
        if (MirrorGit $git $mirror (@('rev-list','--first-parent','-1',"$sha..$tip",'--') + $PublisherPaths)) { return }
    }
    $entry = MirrorGit $git $mirror @('ls-tree',$sha,'--',$PublisherWorkflow)
    if ($entry -cne "100644 blob $workflowBlob`t$PublisherWorkflow") { throw 'Workflow does not match independently reviewed workflowBlob' }
    return $run
}
