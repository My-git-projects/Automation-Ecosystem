[CmdletBinding()]
param(
    [switch]$ListOnly,
    [switch]$Headless,
    [string]$Spec
)

$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..\..')).Path
Set-Location $repoRoot

$playwrightArgs = @()
if ($Spec) {
    $specPath = Join-Path $repoRoot (Join-Path 'tests\projects\pulse-admin-press2india' $Spec)
    if (-not (Test-Path -LiteralPath $specPath)) {
        throw "Pulse spec not found: $specPath"
    }
    $playwrightArgs += $specPath
}

$playwrightArgs += @('--project=pulse-admin', '--workers=1')
if ($ListOnly) {
    $playwrightArgs += @('--list', '--reporter=list')
} elseif (-not $Headless) {
    $playwrightArgs += '--headed'
}

Write-Host 'Running only Pulse Admin tests.' -ForegroundColor Cyan
& npx playwright test @playwrightArgs
exit $LASTEXITCODE
