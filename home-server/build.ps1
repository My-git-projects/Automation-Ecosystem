<# Builds the Home Server binaries.
   - dist\home-server-linux-386  (the Centrino target)
   - dist\home-server-windows-amd64.exe (local dev / smoke tests)
   Usage: .\build.ps1 [-Test] [-SkipTests] #>
param(
    [switch]$Test,
    [switch]$SkipTests
)

$ErrorActionPreference = 'Stop'

$goCmd = Get-Command go -ErrorAction SilentlyContinue
$go = $null
if ($goCmd) { $go = $goCmd.Source }
if (-not $go) { $go = 'C:\Program Files\Go\bin\go.exe' }
if (-not (Test-Path $go)) { throw "Go toolchain not found at $go - install from https://go.dev/dl/ (winget: GoLang.Go)" }

Push-Location $PSScriptRoot
try {
    # React frontend (web/) -> built bundle in public/ (Go embed source).
    Write-Host '== react build (web -> public/) =='
    Push-Location web
    try {
        if (-not (Test-Path node_modules)) { npm install }
        if ($LASTEXITCODE -ne 0) { throw 'npm install failed' }
        npm run build
        if ($LASTEXITCODE -ne 0) { throw 'react build failed' }
    } finally { Pop-Location }

    if (-not $SkipTests) {
        Write-Host '== go vet =='
        & $go vet ./...
        Write-Host '== go test =='
        & $go test ./...
    }

    New-Item -ItemType Directory -Force -Path dist | Out-Null
    $env:CGO_ENABLED = '0'

    Write-Host '== linux/386 (Centrino) =='
    $env:GOOS = 'linux'; $env:GOARCH = '386'
    & $go build -trimpath -ldflags '-s -w' -o 'dist/home-server-linux-386' .
    if ($LASTEXITCODE -ne 0) { throw 'linux/386 build failed' }

    Write-Host '== windows/amd64 (local dev) =='
    $env:GOOS = 'windows'; $env:GOARCH = 'amd64'
    & $go build -trimpath -ldflags '-s -w' -o 'dist/home-server-windows-amd64.exe' .
    if ($LASTEXITCODE -ne 0) { throw 'windows build failed' }

    Get-ChildItem dist | Select-Object Name, Length
    Write-Output 'Builds OK.'
}
finally {
    Pop-Location
    Remove-Item Env:GOOS, Env:GOARCH -ErrorAction SilentlyContinue
}
