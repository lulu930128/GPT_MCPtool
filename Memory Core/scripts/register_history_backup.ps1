# Explicit, owner-run opt-in. Do not replace an existing task.
[CmdletBinding(SupportsShouldProcess)]
param(
    [ValidatePattern('^([01][0-9]|2[0-3]):[0-5][0-9]$')]
    [string]$At = "21:00",
    [ValidateRange(1,65535)][int]$BackendPort = 18765
)
$ErrorActionPreference = "Stop"
$name = "Memory Core - daily verified backup"
$script = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot "start_memory_core_viewer.ps1")).Path
$exe = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"
if ($PSCmdlet.ShouldProcess($name, "Register daily backup for current interactive user")) {
    $action = New-ScheduledTaskAction -Execute $exe -Argument (
        '-NoProfile -NonInteractive -WindowStyle Hidden -File "{0}" -Backup -BackendPort {1}' -f $script,$BackendPort
    )
    $trigger = New-ScheduledTaskTrigger -Daily -At ([datetime]::ParseExact($At,"HH:mm",$null))
    $user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
    $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew
    Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Principal $principal -Settings $settings
}
