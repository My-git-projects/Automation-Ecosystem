[CmdletBinding()]
param(
    [switch]$ListOnly,
    [switch]$Headless
)

$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..\..')).Path
Set-Location $repoRoot

$playwrightArgs = @('--project=bdl-fleet-management', '--workers=1')
if ($ListOnly) {
    $playwrightArgs += @('--list', '--reporter=list')
} elseif (-not $Headless) {
    $playwrightArgs += '--headed'
}

Write-Host 'Running only BDL Fleet Management tests.' -ForegroundColor Cyan
& npx playwright test @playwrightArgs
exit $LASTEXITCODE
