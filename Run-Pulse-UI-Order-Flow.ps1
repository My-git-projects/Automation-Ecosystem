[CmdletBinding()]
param(
    [switch]$ListOnly
)

$ErrorActionPreference = 'Stop'
$repo = $PSScriptRoot
$spec = Join-Path $repo 'tests\web-functional\pulse-ui-order-flow.spec.ts'

Set-Location $repo

if (-not (Test-Path -LiteralPath $spec)) {
    Write-Error "Pulse UI spec is not present yet: $spec`nReview PULSE-UI-Run-Record.md and implement the page objects/spec before running. No tests were started."
    exit 2
}

Write-Host 'Listing Pulse UI order-flow tests (report files are not overwritten)...' -ForegroundColor Cyan
& npx playwright test $spec --list --reporter=list
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
if ($ListOnly) { exit 0 }

Write-Host 'Running staging UI flow visibly in Chromium, with one worker...' -ForegroundColor Cyan
& npx playwright test $spec --project=chromium --workers=1 --headed
exit $LASTEXITCODE
