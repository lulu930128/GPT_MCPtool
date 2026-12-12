param(
    [ValidateSet('Preview','Update','Recover')][string]$Action='Preview',
    [string]$RequestId, [string]$VersionId, [string]$ExpectedSourceDigest
)
Set-StrictMode -Version 3.0
$ErrorActionPreference='Stop'
$root=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
. (Join-Path $root '..\project_reading\scripts\node-source-update.ps1')
$descriptor=Read-ComponentUpdateJson (Join-Path $root 'control-center\update.json')
$node=(Get-Command node.exe -ErrorAction Stop).Source
$powershell=Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$build={
    param($stageDist,$childJournalRoot)
    Invoke-ComponentUpdateProcess -Executable $node -Arguments ('"'+(Join-Path $root 'node_modules\typescript\bin\tsc')+'" -p "'+(Join-Path $root 'tsconfig.json')+'" --outDir "'+$stageDist+'"') -WorkingDirectory $root -ChildJournalRoot $childJournalRoot | Out-Null
    Invoke-ComponentUpdateProcess -Executable $node -Arguments ('"'+(Join-Path $root 'scripts\build-ui.mjs')+'" "'+$stageDist+'"') -WorkingDirectory $root -ChildJournalRoot $childJournalRoot | Out-Null
}
$identity={
    param($distRoot)
    Invoke-ComponentUpdateProcess -Executable $node -Arguments ('"'+(Join-Path $root 'scripts\build-identity.mjs')+'" "'+$distRoot+'"') -WorkingDirectory $root -Json
}
$preflight={
    # Check the running artifact against the installed release before promoting the candidate.
    $installedIdentity=& $identity (Join-Path $root 'dist')
    $statusArguments='-NoProfile -NonInteractive -File "'+(Join-Path $root 'scripts\runtime-control.ps1')+'" -Action Status' +
        ' -ExpectedMcpVersion "'+$installedIdentity.version+'" -ExpectedContractVersion "'+$installedIdentity.contractVersion+'" -ExpectedToolCount '+$installedIdentity.toolCount
    $reply=Invoke-ComponentUpdateProcess -Executable $powershell -Arguments $statusArguments -WorkingDirectory $root -Json
    $status=$reply.after
    # The running artifact may predate the source, but the owner and each live endpoint must be verified.
    $allowed=($reply.ok -eq $true -and $null -ne $status -and
        $status.hub.ownership -eq 'OwnedReady' -and $status.hub.healthy -eq $true -and
        $status.mcp.ownership -eq 'OwnedReady' -and
        $status.tunnel.ownership -eq 'OwnedReady' -and $status.tunnel.ready -eq $true -and
        (($status.status -eq 'Ready' -and $status.mcp.healthy -eq $true) -or
         ($status.status -eq 'Unhealthy' -and $status.mcp.identityStatus -eq 'ArtifactMismatch')))
    [pscustomobject]@{ allowed=$allowed; code='UPDATE_OWNER_PREFLIGHT_REJECTED' }
}
$reload={
    $reply=Invoke-ComponentUpdateProcess -Executable $powershell -Arguments ('-NoProfile -NonInteractive -File "'+(Join-Path $root 'scripts\runtime-control.ps1')+'" -Action ReloadRuntime') -WorkingDirectory $root -TimeoutMs 240000 -Json -Lifecycle
    if (-not $reply.ok -or $reply.after.status -ne 'Ready') { throw 'UPDATE_OWNER_NOT_READY' }
}
$observe={
    $unverified=[pscustomobject]@{ready=$false}
    try { $health=Invoke-RestMethod -Uri 'http://127.0.0.1:18790/health' -TimeoutSec 5 -ErrorAction Stop }
    catch { return $unverified }
    if ($null -eq $health) { return $unverified }
    foreach ($field in @('ok','service','version','contractVersion','toolCount','buildId')) {
        if ($null -eq $health.PSObject.Properties[$field]) { return $unverified }
    }
    if ($health.ok -isnot [bool] -or -not $health.ok -or
        $health.service -isnot [string] -or $health.service -cne 'japanese-study-mcp' -or
        $health.version -isnot [string] -or $health.version -cnotmatch '\A[A-Za-z0-9][A-Za-z0-9._+-]{0,99}\z' -or
        $health.contractVersion -isnot [string] -or $health.contractVersion -cnotmatch '\A[A-Za-z0-9][A-Za-z0-9._-]{0,99}\z' -or
        $health.buildId -isnot [string] -or $health.buildId -cnotmatch '\A[a-f0-9]{16,64}\z' -or
        ($health.toolCount -isnot [int] -and $health.toolCount -isnot [long]) -or
        $health.toolCount -le 0 -or $health.toolCount -gt [int]::MaxValue) { return $unverified }

    # The owner corroborates the observed identity against the exact running listener.
    # The shared updater still compares this receipt to the pinned candidate or previous release.
    $statusArguments='-NoProfile -NonInteractive -File "'+(Join-Path $root 'scripts\runtime-control.ps1')+'" -Action Status' +
        ' -ExpectedMcpVersion "'+$health.version+'" -ExpectedContractVersion "'+$health.contractVersion+'" -ExpectedToolCount '+$health.toolCount +
        ' -ExpectedBuildId "'+$health.buildId+'"'
    try { $reply=Invoke-ComponentUpdateProcess -Executable $powershell -Arguments $statusArguments -WorkingDirectory $root -Json }
    catch { return $unverified }
    if ($null -eq $reply -or -not $reply.ok -or $null -eq $reply.after -or
        $reply.after.status -cne 'Ready' -or $reply.after.mcp.identityStatus -cne 'Current' -or
        $reply.after.mcp.ownership -cne 'OwnedReady') { return $unverified }
    [pscustomobject]@{ ready=$true; status=$reply.after.status; version=$health.version; buildId=$health.buildId; contractVersion=$health.contractVersion; toolCount=$health.toolCount }
}
$result=Invoke-NodeSourceUpdate -ComponentRoot $root -ComponentId 'japanese_study' -SourcePaths $descriptor.sourcePaths -Action $Action -RequestId $RequestId -VersionId $VersionId -ExpectedSourceDigest $ExpectedSourceDigest -Build $build -Identity $identity -Preflight $preflight -Reload $reload -Observe $observe
$result | ConvertTo-Json -Depth 12
if ($result.phase -in @('PREVIEW','ACCEPTED')) { exit 0 }
exit 1
