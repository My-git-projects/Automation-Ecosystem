<# Adds the Windows Firewall inbound rule for the staging server (TCP 8081).
   Self-elevates: if not running as administrator, relaunches via UAC.
   Usage: .\open-staging-firewall.ps1            (add rule)
          .\open-staging-firewall.ps1 -Remove    (remove rule)
#>
param([switch]$Remove)

$ErrorActionPreference = 'Stop'
$ruleName = 'HomeServer Staging 8081'
$log = Join-Path $PSScriptRoot 'staging\firewall-result.txt'

$isAdmin = ([Security.Principal.WindowsPrincipal] [Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    $argsList = "-NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`""
    if ($Remove) { $argsList += ' -Remove' }
    try {
        $p = Start-Process powershell -Verb RunAs -ArgumentList $argsList -Wait -PassThru
        "elevated exit=$($p.ExitCode)" | Out-File -FilePath $log -Encoding utf8
    } catch {
        "elevation failed/cancelled: $($_.Exception.Message)" | Out-File -FilePath $log -Encoding utf8
    }
    exit
}

if ($Remove) {
    netsh advfirewall firewall delete rule name="$ruleName" | Out-File -FilePath $log -Encoding utf8 -Append
    "removed at $(Get-Date -Format o)" | Out-File -FilePath $log -Encoding utf8 -Append
} else {
    netsh advfirewall firewall delete rule name="$ruleName" | Out-Null
    netsh advfirewall firewall add rule name="$ruleName" dir=in action=allow protocol=TCP localport=8081 profile=domain,private | Out-File -FilePath $log -Encoding utf8
    netsh advfirewall firewall show rule name="$ruleName" | Out-File -FilePath $log -Encoding utf8 -Append
    "added at $(Get-Date -Format o)" | Out-File -FilePath $log -Encoding utf8 -Append
}
