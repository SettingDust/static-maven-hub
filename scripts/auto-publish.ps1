#requires -Version 7.4
<# Install alongside trusted candidate.ts and platform-state.ts outside the checkout.
Only administrators may alter the installation, tools and PATH. Use a dedicated
publisher profile with ADC and no firebase login, on a host without ambient cloud
credentials. All publishers/rollbacks must acquire the same local NTFS file lock.
Under STATIC_PUBLISHER_ROOT provision state, candidates, publisher.json and
builder.credential.xml (MACHINE\builder PSCredential exported via Export-Clixml
by publisher). Config: absolute bun/git/python/firebase executable paths and
buildRoot. Python requires google-auth and requests. Builder needs write access
only to buildRoot, read access to checkout/state/candidates, and NO publisher
credentials. Remove inactive candidates and scratch/extract directories offline.
#>
[CmdletBinding()]param()
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
Set-StrictMode -Version Latest
$site = 'static-maven-hub'
$manifest = 'mappings/preloading-tricks-project.json'
function Require($ok,[string]$reason) { if (!$ok) { throw $reason } }
function LocalPath([string]$path) {
    Require ($path -match '^[A-Za-z]:[\\/]' -and (Test-Path -LiteralPath $path)) "Expected existing absolute local path: $path"
    $item = Get-Item -LiteralPath $path -Force; $full = $item.FullName
    while ($null -ne $item) {
        Require (-not ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) "Reparse point not permitted: $($item.FullName)"
        $item = if ($item -is [IO.FileInfo]) { $item.Directory } else { $item.Parent }
    }
    $full
}
function Within($a,$b) { $a -eq $b -or $a.StartsWith($b.TrimEnd('\')+'\',[StringComparison]::OrdinalIgnoreCase) }
function ReadJson($path) { Get-Content -Raw -LiteralPath $path -Encoding utf8 | ConvertFrom-Json -AsHashtable }
function AtomicJson($path,$value) {
    $tmp = "$path.$([guid]::NewGuid().ToString('N')).tmp"
    $bytes = [Text.Encoding]::UTF8.GetBytes(($value | ConvertTo-Json -Depth 40 -Compress)+"`n")
    $f = [IO.File]::Open($tmp,'CreateNew','Write','None')
    try { $f.Write($bytes); $f.Flush($true) } finally { $f.Dispose() }
    [IO.File]::Move($tmp,$path,$true)
}
function HashFile($path) { (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant() }
function GitText([string[]]$argv) {
    $out = & $git -C $workspace @argv
    Require ($LASTEXITCODE -eq 0) "Git failed: $($argv[0])"
    $out -join "`n"
}
function Verify($dir) {
    Push-Location $PSScriptRoot
    try { & $bun run $verifier verify $dir *> $null; Require ($LASTEXITCODE -eq 0) 'Candidate verification failed' }
    finally { Pop-Location }
    ReadJson (Join-Path $dir candidate.json)
}
function AssertCurrentManifest {
    $api='repos/SettingDust/static-maven-hub'
    $remote=& $gh api --hostname github.com -H 'Cache-Control: no-cache' "$api/contents/${manifest}?ref=main" --jq '.sha'
    Require ($LASTEXITCODE -eq 0 -and $remote -ceq $blob) 'Cannot confirm main manifest blob with read-only gh identity'
    $last=& $gh api --hostname github.com -H 'Cache-Control: no-cache' "$api/commits?sha=main&path=$manifest&per_page=1" --jq '.[0].sha'
    Require ($LASTEXITCODE -eq 0 -and $last -ceq $env:STATIC_MANIFEST_CHANGE) 'Main manifest changed; do not publish stale candidate'
}
function CloudGet($uri) {
    # Standard ADC, including GOOGLE_APPLICATION_CREDENTIALS and WIF. No token in argv/logs.
    $code = 'import google.auth; from google.auth.transport.requests import Request; c,_=google.auth.default(scopes=["https://www.googleapis.com/auth/cloud-platform"]); c.refresh(Request()); print(c.token)'
    $token = & $python -I -c $code 2>$null
    Require ($LASTEXITCODE -eq 0 -and $token -is [string] -and $token.Trim()) 'Cannot obtain ADC access token'
    try { Invoke-RestMethod -Uri $uri -Headers @{Authorization="Bearer $token"} -TimeoutSec 40 }
    catch { throw 'Google API read failed; refusing activation without remote evidence' }
}
function CheckBilling {
    $info = CloudGet "https://cloudbilling.googleapis.com/v1/projects/$site/billingInfo"
    Require ($info.projectId -ceq $site -and $info.billingEnabled -is [bool] -and !$info.billingEnabled) 'Cloud Billing not proven disabled'
}
function Live {
    $channel = CloudGet "https://firebasehosting.googleapis.com/v1beta1/sites/$site/channels/live"
    $rel = $channel.release
    Require ($channel.name -cmatch "^(projects/[^/]+/)?sites/$site/channels/live$" -and $rel.name -cmatch "^(projects/[^/]+/)?sites/$site/(channels/live/)?releases/([A-Za-z0-9._-]+)$") 'No identifiable live release; no automatic first release'
    $id = $Matches[3]
    Require ($rel.version.name -cmatch "^(projects/[^/]+/)?sites/$site/versions/[A-Za-z0-9._-]+$") 'No active site version'
    @{id=$id; message=[string]$rel.psobject.Properties['message']?.Value; type=$rel.type}
}
function PriorCandidate($pointer) {
    Require ($pointer.site -ceq $site -and $pointer.version -eq 1 -and $pointer.archiveSha256 -cmatch '^[0-9a-f]{64}$' -and $pointer.selectionsSha256 -cmatch '^[0-9a-f]{64}$') 'Invalid trusted activation'
    foreach ($dir in Get-ChildItem -LiteralPath $candidates -Directory) {
        if ($dir.Name.StartsWith('.incoming-')) { continue }
        $file = Join-Path $dir.FullName candidate.json
        if (!(Test-Path -LiteralPath $file -PathType Leaf)) { continue }
        $m = ReadJson $file
        if ($m.archive.sha256 -ceq $pointer.archiveSha256 -and $m['selections'] -and $m.selections.sha256 -ceq $pointer.selectionsSha256) {
            $null = Verify $dir.FullName
            Require ((ReadJson (Join-Path $dir.FullName selections.json)).site -ceq $site) 'Historical candidate belongs to another site'
            return $dir.FullName
        }
    }
    throw 'Restore the exact candidate matching activated archive and selections; never use --first to bypass missing history.'
}
function Builder([string]$script,[hashtable]$values,[string]$destination) {
    # Read-back also runs under the builder identity: no privileged read through a scratch symlink.
    $psi = [Diagnostics.ProcessStartInfo]::new((Join-Path $PSHOME 'pwsh.exe'))
    $psi.UseShellExecute=$false; $psi.WorkingDirectory=$buildRoot
    $parts=$cred.UserName.Split('\'); Require ($parts.Count -eq 2) 'Use MACHINE\builder credential'
    $psi.Domain=$parts[0]; $psi.UserName=$parts[1]; $psi.Password=$cred.Password
    $psi.Environment.Clear()
    foreach ($key in 'SystemRoot','windir','ComSpec','PATHEXT','SystemDrive','COMPUTERNAME') { $psi.Environment[$key]=[Environment]::GetEnvironmentVariable($key) }
    $psi.Environment['PATH']="$(Split-Path $git);$(Split-Path $bun);$env:SystemRoot\System32;$env:SystemRoot"
    $psi.Environment['TMP']=$buildRoot; $psi.Environment['TEMP']=$buildRoot
    $psi.Environment['GIT_CONFIG_COUNT']='1'; $psi.Environment['GIT_CONFIG_KEY_0']='safe.directory'; $psi.Environment['GIT_CONFIG_VALUE_0']=$workspace.Replace('\','/')
    foreach ($key in 'CURSEFORGE_API_KEY','CURSEFORGE_DISTRIBUTION_APPROVED') { if (Test-Path "env:$key") { $psi.Environment[$key]=[Environment]::GetEnvironmentVariable($key) } }
    $psi.Environment['HUB_ARGS']=ConvertTo-Json $values -Depth 8 -Compress
    $body='$ErrorActionPreference="Stop"; $a=$env:HUB_ARGS | ConvertFrom-Json -AsHashtable;' + $script
    foreach ($arg in '-NoProfile','-NonInteractive','-EncodedCommand',[Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($body))) { $psi.ArgumentList.Add($arg) }
    $psi.RedirectStandardOutput=$true; $psi.RedirectStandardError=$true
    $p=[Diagnostics.Process]::Start($psi)
    $stderrDrain=$p.StandardError.BaseStream.CopyToAsync([IO.Stream]::Null)
    try {
        if ($destination) {
            $file=[IO.File]::Open($destination,'CreateNew','Write','None')
            try { $p.StandardOutput.BaseStream.CopyTo($file) } finally { $file.Dispose() }
        } else { $p.StandardOutput.BaseStream.CopyTo([IO.Stream]::Null) }
        $stderrDrain.GetAwaiter().GetResult() | Out-Null
        $p.WaitForExit(); Require ($p.ExitCode -eq 0) 'Isolated build or transfer failed'
    } finally { $p.Dispose() }
}
function RecordRelease($pending,$live) {
    Require ($pending.id -cmatch '^[0-9a-f]{32}$' -and $live.type -ceq 'DEPLOY' -and $live.message -ceq $pending.message -and $live.id -cne $pending.before) 'Live release does not confirm pending deployment. Preserve journal; reconcile Hosting release history manually.'
    $dir=Join-Path $candidates $pending.id; $m=Verify $dir
    Require ($pending.message -ceq "hub:$($pending.id):$($m.archive.sha256)" -and $m.selections.sha256 -ceq $pending.selections) 'Pending candidate mismatch'
    AtomicJson $activation @{version=1;site=$site;release=$live.id;archiveSha256=$m.archive.sha256;selectionsSha256=$m.selections.sha256}
    AtomicJson $receipt @{change=$pending.change;release=$live.id;archive=$m.archive.sha256}
    [IO.File]::Delete($journal)
    Write-Host "Confirmed Hosting release $($live.id); activated archive $($m.archive.sha256)"
}

Require ($IsWindows -and $env:GITHUB_REPOSITORY -ieq 'SettingDust/static-maven-hub' -and $env:GITHUB_SHA -cmatch '^[0-9a-f]{40}$' -and $env:STATIC_MANIFEST_CHANGE -cmatch '^[0-9a-f]{40}$') 'Expected Windows publisher with approved repository, commit and manifest change'
$workspace=LocalPath $env:GITHUB_WORKSPACE; $root=LocalPath $env:STATIC_PUBLISHER_ROOT
$state=LocalPath (Join-Path $root state); $candidates=LocalPath (Join-Path $root candidates)
$cfg=ReadJson (LocalPath (Join-Path $root publisher.json)); $buildRoot=LocalPath $cfg.buildRoot
$verifier=LocalPath (Join-Path $PSScriptRoot candidate.ts); $null=LocalPath (Join-Path $PSScriptRoot platform-state.ts)
foreach ($dir in $state,$candidates,$PSScriptRoot,$buildRoot) {
    Require (!(Within $dir $workspace) -and !(Within $workspace $dir)) 'Checkout must be separate from tools, build scratch and publisher state'
}
Require (!(Within $root $workspace) -and !(Within $buildRoot $root) -and !(Within $root $buildRoot) -and !(Within $PSScriptRoot $buildRoot)) 'Unsafe publisher/build layout'
$bun=LocalPath $cfg.bun; $git=LocalPath $cfg.git; $python=LocalPath $cfg.python; $firebase=LocalPath $cfg.firebase
$gh=LocalPath (Get-Command gh.exe -CommandType Application | Select-Object -First 1).Source
Require (!$env:FIREBASE_TOKEN -and !$env:FIREBASE_CLI_EXPERIMENTS) 'Use a clean dedicated ADC publisher profile'
$secret=LocalPath (Join-Path $root builder.credential.xml); $cred=Import-Clixml -LiteralPath $secret
Require ($cred -is [pscredential]) 'Missing Windows build identity'
$publisherSid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$builderSid=([Security.Principal.NTAccount]$cred.UserName).Translate([Security.Principal.SecurityIdentifier]).Value
Require ($publisherSid -ne $builderSid) 'Publisher and builder must be different Windows accounts'
$activation=Join-Path $state "$site.activation.json"; $journal=Join-Path $state "$site.pending.json"; $receipt=Join-Path $state "$site.confirmed.json"
$lock=[IO.File]::Open((Join-Path $root publish.lock),'OpenOrCreate','ReadWrite','None')
try {
    CheckBilling; $live=Live
    if (Test-Path -LiteralPath $journal) { RecordRelease (ReadJson $journal) $live }
    Require (Test-Path -LiteralPath $activation -PathType Leaf) 'Missing activation: migrate trusted production state first'
    $active=ReadJson $activation
    Require ($live.id -ceq $active.release) 'Live release differs from activation; reconcile before publishing'
    $previous=PriorCandidate $active
    Require ((GitText @('rev-parse','HEAD')) -ceq $env:GITHUB_SHA -and !(GitText @('status','--porcelain','--untracked-files=all','--ignored'))) 'Checkout is dirty or not the approved SHA'
    $blob=GitText @('rev-parse',"HEAD:$manifest"); AssertCurrentManifest
    $inputFile=LocalPath (Join-Path $workspace $manifest)
    Require ((GitText @('hash-object','--no-filters','--',$inputFile)) -ceq $blob) 'Checkout manifest bytes differ from Git; use core.autocrlf=false'
    $inputDigest=HashFile $inputFile
    if (Test-Path -LiteralPath $receipt) {
        $done=ReadJson $receipt
        if ($done.change -ceq $env:STATIC_MANIFEST_CHANGE -and $done.release -ceq $live.id -and $done.archive -ceq $active.archiveSha256) { Write-Host 'Already activated this manifest change'; return }
    }
    $inputDoc=(GitText @('show',"HEAD:$manifest")) | ConvertFrom-Json -AsHashtable
    $platform=$false
    if ($inputDoc.version -eq 2) { foreach ($project in $inputDoc.projects) { foreach ($s in $project.sources) { if ($s.type -cin 'modrinth','curseforge') { $platform=$true } } } }
    $id=[guid]::NewGuid().ToString('N'); $out=Join-Path $buildRoot $id
    $argv=@('run','scripts/candidate.ts',$manifest,$out)
    if ($platform) { $argv+=@('--site',$site,'--state-root',$state,'--active',$live.id,'--previous',$previous) }
    $child=@'
$principal=[Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Administrator cannot build' }
foreach ($file in $a.denied) {
    try { $h=[IO.File]::OpenRead($file); $h.Dispose() } catch [UnauthorizedAccessException] { continue }
    throw 'Build account can read private publisher material'
}
foreach ($dir in $a.readOnly) {
    $probe=Join-Path $dir ('.acl-check-'+[guid]::NewGuid().ToString('N'))
    try { $h=[IO.File]::Open($probe,'CreateNew','Write','None') } catch [UnauthorizedAccessException] { continue }
    $h.Dispose(); [IO.File]::Delete($probe)
    throw 'Build account can write a trusted directory'
}
Set-Location -LiteralPath $a.workspace
$argv=$a.argv; & $a.bun @argv; exit $LASTEXITCODE
'@
    $adc=if ($env:GOOGLE_APPLICATION_CREDENTIALS) { $env:GOOGLE_APPLICATION_CREDENTIALS } else { Join-Path $env:APPDATA 'gcloud/application_default_credentials.json' }
    $denied=@($secret,(LocalPath $adc))
    Builder $child @{workspace=$workspace;bun=$bun;argv=$argv;denied=$denied;readOnly=@($PSScriptRoot,$root,$workspace,$state,$candidates,$previous)} ''
    # Stage under the candidates ACL but omit unfinished transfers from history.
    $dir=Join-Path $candidates ".incoming-$id"; $null=New-Item -Type Directory -Path $dir
    $files=@('candidate.json','hosting.tar'); if ($platform) { $files+='selections.json' }
    foreach ($name in $files) {
        Builder '$f=[IO.File]::OpenRead($a.path);try{$f.CopyTo([Console]::OpenStandardOutput())}finally{$f.Dispose()}' @{path=(Join-Path $out $name)} (Join-Path $dir $name)
    }
    $m=Verify $dir
    $packagerHash=HashFile (LocalPath (Join-Path $workspace 'scripts/candidate.ts'))
    Require ($m.commit -ceq $env:GITHUB_SHA -and $m.tools.packager.source -ceq 'HEAD' -and $m.tools.packager.sha256 -ceq $packagerHash -and $m.input.path -ceq $manifest -and $m.input.sha256 -ceq $inputDigest -and $m.version -eq (1+[int]$platform)) 'Candidate provenance mismatch; checkout with core.autocrlf=false'
    if (!$platform) {
        # A verified author-only archive has no activated platform choices. Attach
        # a bound empty list without changing hosting.tar; future mixed builds can resume.
        $selectionFile=Join-Path $dir selections.json
        AtomicJson $selectionFile @{version=1;site=$site;archiveSha256=$m.archive.sha256;choices=@{}}
        $m.version=2; $m.selections=@{path='selections.json';size=(Get-Item $selectionFile).Length;sha256=(HashFile $selectionFile)}
        AtomicJson (Join-Path $dir candidate.json) $m
        $m=Verify $dir
    }
    Require ((ReadJson (Join-Path $dir selections.json)).site -ceq $site) 'Wrong selection site'
    $verified=Join-Path $candidates $id; [IO.Directory]::Move($dir,$verified); $dir=$verified
    $extract=Join-Path $root "deploy-$id"; $null=New-Item -Type Directory -Path $extract
    [System.Formats.Tar.TarFile]::ExtractToDirectory((Join-Path $dir hosting.tar),$extract,$false)
    $config=Join-Path $extract firebase.json; $hosting=ReadJson $config
    Require ($hosting -is [Collections.IDictionary] -and $hosting.hosting -is [Collections.IDictionary] -and $hosting.hosting.public -ceq 'public' -and @($hosting.psbase.Keys | Where-Object { $_ -cnotin 'hosting','emulators' }).Count -eq 0 -and @($hosting.hosting.psbase.Keys | Where-Object { $_ -cnotin 'public','headers','redirects' }).Count -eq 0) 'Unexpected Firebase deploy config or hooks'
    CheckBilling; AssertCurrentManifest
    Require ((Live).id -ceq $live.id) 'Live changed during build'
    $pending=@{id=$id;before=$live.id;message="hub:${id}:$($m.archive.sha256)";selections=$m.selections.sha256;change=$env:STATIC_MANIFEST_CHANGE}
    AtomicJson $journal $pending
    Push-Location $extract
    try {
        try { & $firebase deploy --non-interactive --project $site --only hosting --config $config --message $pending.message *> $null }
        catch { Write-Warning 'CLI interrupted; checking live release' }
    } finally { Pop-Location }
    RecordRelease $pending (Live)
} finally { $lock.Dispose() }
