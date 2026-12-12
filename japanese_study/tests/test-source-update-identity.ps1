Set-StrictMode -Version 3.0
$ErrorActionPreference = 'Stop'
$componentRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
. (Join-Path $componentRoot '..\project_reading\scripts\node-source-update.ps1')

$script:assertions = 0
function Assert-Update($Condition, [string]$Message) {
    if (-not $Condition) { throw "Assertion failed: $Message" }
    $script:assertions++
}

# Exercise the component's real callbacks and shared update engine against an isolated owner.
$tokens = $null; $parseErrors = $null
$wrapper = [Management.Automation.Language.Parser]::ParseFile(
    (Join-Path $componentRoot 'scripts\update-from-source.ps1'), [ref]$tokens, [ref]$parseErrors)
Assert-Update (@($parseErrors).Count -eq 0) 'update wrapper parses'
function Get-UpdateCallback([string]$Name) {
    $assignment = $wrapper.Find({ param($item)
        $item -is [Management.Automation.Language.AssignmentStatementAst] -and $item.Left.Extent.Text -ceq ('$' + $Name)
    }, $true)
    return $assignment.Right.Find({ param($item)
        $item -is [Management.Automation.Language.ScriptBlockExpressionAst]
    }, $true).ScriptBlock.GetScriptBlock()
}
$observe = Get-UpdateCallback 'observe'
$preflight = Get-UpdateCallback 'preflight'

$root = Join-Path $componentRoot ('.tmp\source-update-identity-' + [guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory((Join-Path $root 'src'))
[IO.File]::WriteAllText((Join-Path $root 'src\fixture.ts'), 'new source')
$powershell = 'fixture-owner-only'
$old = [pscustomobject]@{version='1.3.0';contractVersion='learning-content-v8.1';toolCount=37;buildId='1111111111111111'}
$candidate = [pscustomobject]@{version='1.4.0';contractVersion='learning-content-v8.2';toolCount=37;buildId='2222222222222222'}
$unexpected = [pscustomobject]@{version='1.4.0';contractVersion='learning-content-v8.2';toolCount=37;buildId='3333333333333333'}
$script:running = $old
$script:ownerReady = $true
$script:statusReads = 0
$script:reloads = 0
$script:loadCandidateBeforeFailure = $false
$script:healthOverride = $null
Write-ComponentUpdateJson -Path (Join-Path $root 'dist\identity.json') -Value $old

function Invoke-RestMethod([string]$Uri, [int]$TimeoutSec) {
    if ($Uri -cne 'http://127.0.0.1:18790/health') { throw 'Unexpected health route.' }
    if ($null -ne $script:healthOverride) { return $script:healthOverride }
    [pscustomobject]@{ok=$true;service='japanese-study-mcp';version=$script:running.version;
        contractVersion=$script:running.contractVersion;toolCount=$script:running.toolCount;buildId=$script:running.buildId}
}
function Get-FixtureStatusArguments($Expected, [switch]$PinBuild) {
    $command = '-NoProfile -NonInteractive -File "'+(Join-Path $root 'scripts\runtime-control.ps1')+'" -Action Status' +
        ' -ExpectedMcpVersion "'+$Expected.version+'" -ExpectedContractVersion "'+$Expected.contractVersion+'" -ExpectedToolCount '+$Expected.toolCount
    if ($PinBuild) { $command += ' -ExpectedBuildId "'+$Expected.buildId+'"' }
    return $command
}
function Invoke-ComponentUpdateProcess([string]$Executable, [string]$Arguments, [string]$WorkingDirectory, [switch]$Json) {
    if ($Executable -cne $powershell -or $WorkingDirectory -cne $root -or -not $Json) { throw 'Unexpected owner dispatch.' }
    $script:statusReads++
    $installed = Read-ComponentUpdateJson (Join-Path $root 'dist\identity.json')
    $pinnedMatch = $Arguments -ceq (Get-FixtureStatusArguments $script:running -PinBuild)
    $installedMatch = $Arguments -ceq (Get-FixtureStatusArguments $installed) -and $script:running.buildId -ceq $installed.buildId
    $current = $script:ownerReady -and ($pinnedMatch -or $installedMatch)
    [pscustomobject]@{ok=$true;after=[pscustomobject]@{
        status=$(if ($current) {'Ready'} else {'Unhealthy'})
        hub=[pscustomobject]@{ownership='OwnedReady';healthy=$true}
        mcp=[pscustomobject]@{ownership='OwnedReady';healthy=$current;identityStatus=$(if ($current) {'Current'} else {'Incompatible'})}
        tunnel=[pscustomobject]@{ownership='OwnedReady';ready=$true}
    }}
}

$build = { param($stageDist) Write-ComponentUpdateJson -Path (Join-Path $stageDist 'identity.json') -Value $candidate }
$identity = { param($distRoot) Read-ComponentUpdateJson (Join-Path $distRoot 'identity.json') }
$reload = {
    $script:reloads++
    if ($script:loadCandidateBeforeFailure) { $script:running = $candidate }
    throw 'UPDATE_OWNER_NOT_READY'
}
function Invoke-Fixture([string]$Action, [string]$Id, [string]$Version, [string]$Digest) {
    Invoke-NodeSourceUpdate -ComponentRoot $root -ComponentId 'japanese_study_identity_test' -SourcePaths @('src') `
        -Action $Action -RequestId $Id -VersionId $Version -ExpectedSourceDigest $Digest `
        -Build $build -Identity $identity -Preflight $preflight -Reload $reload -Observe $observe
}

Assert-Update (Test-NodeUpdateIdentity $old (& $observe)) 'owner independently verifies the older running release'
Assert-Update ((& $preflight).allowed) 'the new source permits preflight against the installed older release'
$script:ownerReady = $false
Assert-Update (-not (& $observe).ready) 'live identity without owner readiness is unverified'
$script:ownerReady = $true
$reads = $script:statusReads
$script:healthOverride = [pscustomobject]@{ok=$true;service='japanese-study-mcp';version='1.3.0" -Action ReloadRuntime';
    buildId=$old.buildId;contractVersion=$old.contractVersion;toolCount=$old.toolCount}
Assert-Update (-not (& $observe).ready -and $script:statusReads -eq $reads) 'invalid health version cannot enter owner arguments'
$script:healthOverride.version = $old.version
$script:running = $candidate
Assert-Update (-not (& $observe).ready) 'a health identity that changed before the owner probe cannot be confirmed'
$script:running = $old
$script:healthOverride = $null

$preview = Invoke-Fixture Preview '' '' ''
$id = [guid]::NewGuid().ToString('D')
$failed = Invoke-Fixture Update $id 'rollback-case' $preview.sourceDigest
Assert-Update ($failed.phase -ceq 'RECOVERY_REQUIRED' -and $failed.code -ceq 'UPDATE_OWNER_NOT_READY') 'failed reload leaves a recoverable operation'
$prepared = Read-ComponentUpdateJson (Join-Path $root ('.local\source-updates\'+$id+'\prepared.json'))
Assert-Update (Test-NodeUpdateIdentity $old $prepared.previousIdentity) 'previous four-field identity was pinned before replacement'

$script:running = $unexpected
$unknown = Invoke-Fixture Recover $id 'rollback-case' $preview.sourceDigest
Assert-Update ($unknown.code -ceq 'UPDATE_LOADED_IDENTITY_UNVERIFIED' -and $script:reloads -eq 1) 'owner-verified third identity cannot authorize rollback'
$script:running = $old
$rollback = Invoke-Fixture Recover $id 'rollback-case' $preview.sourceDigest
Assert-Update ($rollback.code -ceq 'UPDATE_ROLLED_BACK' -and $rollback.ready -and $script:reloads -eq 1) 'failure with the pinned previous live identity rolls back without reload'
Assert-Update ((& $identity (Join-Path $root 'dist')).buildId -ceq $old.buildId) 'rollback restored the previous artifact'

$id = [guid]::NewGuid().ToString('D')
$script:loadCandidateBeforeFailure = $true
$failed = Invoke-Fixture Update $id 'candidate-case' $preview.sourceDigest
Assert-Update ($failed.phase -ceq 'RECOVERY_REQUIRED') 'candidate load with a failed acknowledgement stays recoverable'
$recovered = Invoke-Fixture Recover $id 'candidate-case' $preview.sourceDigest
Assert-Update ($recovered.code -ceq 'UPDATE_RECOVERED' -and (Test-NodeUpdateIdentity $candidate $recovered.observedIdentity) -and
    $script:reloads -eq 2) 'recovery accepts the exact pinned candidate without a second reload'
[pscustomobject]@{ok=$true;assertions=$script:assertions;fixture=$root} | ConvertTo-Json
