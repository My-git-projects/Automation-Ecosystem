[CmdletBinding()]
param(
    [switch]$ListOnly
)

$ErrorActionPreference = 'Stop'
$runner = Join-Path $PSScriptRoot 'run-tests.ps1'
$runnerArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $runner, '-Spec', 'web-functional\pulse-ui-order-flow.spec.ts')
if ($ListOnly) { $runnerArgs += '-ListOnly' }
& powershell @runnerArgs
exit $LASTEXITCODE
