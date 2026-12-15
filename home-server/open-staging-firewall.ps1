<# Adds Windows Firewall inbound rules for the staging server:
   TCP 8081 (HTTP->HTTPS redirect) and TCP 8443 (HTTPS).
   Self-elevates: if not running as administrator, relaunches via UAC.
   Usage: .\open-staging-firewall.ps1            (add rules)
          .\open-staging-firewall.ps1 -Remove    (remove rules)
#>
param([switch]$Remove)

$ErrorActionPreference = 'Stop'
$ruleNames = @('HomeServer Staging 8081', 'HomeServer Staging 8443')
$rulePorts = @('8081', '8443')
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
    foreach ($ruleName in $ruleNames) {
        netsh advfirewall firewall delete rule name="$ruleName" | Out-File -FilePath $log -Encoding utf8 -Append
    }
    "removed at $(Get-Date -Format o)" | Out-File -FilePath $log -Encoding utf8 -Append
} else {
    foreach ($i in 0..($ruleNames.Count - 1)) {
        netsh advfirewall firewall delete rule name="$($ruleNames[$i])" | Out-Null
        netsh advfirewall firewall add rule name="$($ruleNames[$i])" dir=in action=allow protocol=TCP localport=$($rulePorts[$i]) profile=domain,private | Out-File -FilePath $log -Encoding utf8 -Append
    }
    netsh advfirewall firewall show rule name="HomeServer Staging 8443" | Out-File -FilePath $log -Encoding utf8 -Append
    "added at $(Get-Date -Format o)" | Out-File -FilePath $log -Encoding utf8 -Append
}
