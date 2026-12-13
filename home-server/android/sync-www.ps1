<# Copies the web UI (home-server/public) into android/www so Capacitor
   bundles the app inside the APK. Run after changing anything in public/,
   then: npx cap sync android
#>
$ErrorActionPreference = 'Stop'
$src = Join-Path $PSScriptRoot '..\public'
$dst = Join-Path $PSScriptRoot 'www'
if (-not (Test-Path $src)) { throw "web source not found: $src" }
New-Item -ItemType Directory -Force $dst | Out-Null
Copy-Item (Join-Path $src '*') $dst -Recurse -Force
Write-Output "synced $src -> $dst"
Get-ChildItem $dst -File | ForEach-Object { "  $($_.Name) ($($_.Length) bytes)" }
