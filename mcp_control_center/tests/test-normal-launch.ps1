# Isolated process only. Never invoke bootstrap, select a version or contact a Host.
Set-StrictMode -Version 3.0
$ErrorActionPreference='Stop'
$root=Split-Path -Parent $PSScriptRoot
Import-Module (Join-Path $root 'src\McpControlCenter.Deployment.psm1') -Force
function Check([bool]$Pass,[string]$Code) { if(-not $Pass){throw $Code} }
function Reject([scriptblock]$Call,[string]$Code) {
    try { & $Call } catch { if($_.Exception.Message -ceq $Code){return};throw }
    throw ('EXPECTED_'+$Code)
}
foreach($file in @('start-runtime-tray','runtime-bootstrap')){
    $path=Join-Path $root ('scripts\'+$file+'.ps1')
    $tokens=$null;$errors=$null
    $null=[Management.Automation.Language.Parser]::ParseFile($path,[ref]$tokens,[ref]$errors)
    Check ($errors.Count -eq 0) 'PARSE_FAILED'
    $scriptText=[IO.File]::ReadAllText($path)
    $guard=$scriptText.IndexOf('Assert-McpCcNormalLaunch $launcher')
    $start=if($file -eq 'runtime-bootstrap'){'Stop-BootstrapTray $tray'}else{'$child.Start()'}
    Check ($guard -ge 0 -and $guard -lt $scriptText.IndexOf($start)) 'GUARD_ORDER'
}
Check ($scriptText -match 'Assert-McpCcNormalLaunch \$observed -RequireListener') 'LISTENER_GATE_MISSING'

# Only the inspection inputs are substituted. The fixture uses an unrelated
# random pipe and never publishes a production owner identity.
Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
public static class McpCcNormalNative {
    public sealed class Sample { public bool inAnyJob,elevated; public int session=1; public long startedUtcTicks; }
    public static Sample sample=new Sample();
    public static Sample Inspect(Process process){sample.startedUtcTicks=process.StartTime.ToUniversalTime().Ticks;return sample;}
}
public static class McpCcNormalPipe {
    public static Guid channel=Guid.NewGuid();
    public static Guid OwnerChannel(McpCcNormalNative.Sample sample){return channel;}
}
'@
$current=[Diagnostics.Process]::GetCurrentProcess()
try {
    [McpCcNormalNative]::sample.inAnyJob=$true
    Reject { Assert-McpCcNormalLaunch $current } 'OWNER_IN_JOB'
    [McpCcNormalNative]::sample.inAnyJob=$false
    [McpCcNormalNative]::sample.elevated=$true
    Reject { Assert-McpCcNormalLaunch $current } 'NORMAL_TOKEN_REJECTED'
    [McpCcNormalNative]::sample.elevated=$false
    Assert-McpCcNormalLaunch $current
    $name='codex-normal-v1-'+[McpCcNormalPipe]::channel.ToString('N')
    $pipe=[IO.Pipes.NamedPipeServerStream]::new($name)
    try {
        Assert-McpCcNormalLaunch $current -RequireListener
        Check (-not $pipe.IsConnected) 'PROBE_CONNECTED'
    } finally { $pipe.Dispose() }
    Reject { Assert-McpCcNormalLaunch $current -RequireListener } 'NORMAL_HOST_LISTENER_NOT_RUNNING'
} finally { $current.Dispose() }
'PASS: independent launcher, ordering, owner rejection, passive listener and missing listener'
