<# Bundles the LIVE web UI into android/www for the Capacitor APK.
   Source of truth is the `livefix-vanilla` branch (the vanilla live UI —
   NOT the React migration on the mainline branch). Extracts that branch's
   home-server/public/* via git archive, then injects the Android-only
   api-shim.js into the COPIED index.html/login.html (never the source).
   Then copy www\* -> android\app\src\main\assets\public\ (manual fallback
   while `npx cap sync` is broken by node_modules corruption), or cap sync.
#>
$ErrorActionPreference = 'Stop'
$LiveRef = 'livefix-vanilla'
$repoRoot = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
$dst = Join-Path $PSScriptRoot 'www'

$tmpZip = Join-Path $env:TEMP 'livefix-public.zip'
$tmpDir = Join-Path $env:TEMP 'livefix-extract'
Remove-Item $tmpZip -Force -ErrorAction SilentlyContinue
Remove-Item $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
git -C $repoRoot archive --format=zip -o $tmpZip $LiveRef home-server/public
if ($LASTEXITCODE -ne 0) { throw "git archive failed for ref $LiveRef" }
Expand-Archive $tmpZip -DestinationPath $tmpDir -Force
$srcPublic = Join-Path $tmpDir 'home-server\public'
if (-not (Test-Path $srcPublic)) { throw "extracted public/ not found under $tmpDir" }

if (Test-Path $dst) { Remove-Item $dst -Recurse -Force }
New-Item -ItemType Directory -Force $dst | Out-Null
Copy-Item (Join-Path $srcPublic '*') $dst -Recurse -Force

# loadFiles race guard: rapid Files paging must not let a slow older
# response overwrite a newer page (seen as jumping back home / wrong
# pager totals). The guard now lives natively in livefix app.js
# (50ad6f5); patch only if an older livefix without it is ever synced.
$appJsPath = Join-Path $dst 'app.js'
$appJs = ([System.IO.File]::ReadAllText($appJsPath)) -replace "`r`n", "`n"
if ($appJs.Contains('__lfSeq')) {
    Write-Output 'loadFiles race guard already present in livefix app.js — skipping patch'
} else {
    $old1 = "  function loadFiles(p, push, keepPage, force) {`n    state.path = p || '';"
    $new1 = "  function loadFiles(p, push, keepPage, force) {`n    var __lfSeq = (state._lfSeq = (state._lfSeq || 0) + 1);`n    state.path = p || '';"
    $old2 = "    __promise.then(function (data) {`n      state.entries = data.entries || [];"
    $new2 = "    __promise.then(function (data) {`n      if (__lfSeq !== state._lfSeq) return; // stale response (rapid paging)`n      state.entries = data.entries || [];"
    if (-not $appJs.Contains($old1) -or -not $appJs.Contains($old2)) { throw 'loadFiles race-guard anchors not found — livefix app.js changed; update sync-www.ps1 patch' }
    $appJs = $appJs.Replace($old1, $new1).Replace($old2, $new2)
    [System.IO.File]::WriteAllText($appJsPath, $appJs, (New-Object System.Text.UTF8Encoding $false))
    Write-Output 'applied loadFiles race guard to www/app.js'
}

# Android-only transport shim (fetch/XHR -> ApiProxy plugin).
Copy-Item (Join-Path $PSScriptRoot 'api-shim.js') (Join-Path $dst 'api-shim.js') -Force
foreach ($name in @('index.html', 'login.html')) {
    $p = Join-Path $dst $name
    if (-not (Test-Path $p)) { continue }
    $html = Get-Content $p -Raw -Encoding UTF8
    if ($html -notmatch 'api-shim\.js') {
        $tag = '<script src="/api-shim.js"></script>'
        if ($html -match '<script') {
            $html = $html -replace '(<script)', ($tag + "`n" + '$1')
        } else {
            $html = $html -replace '</body>', ($tag + "`n</body>")
        }
        [System.IO.File]::WriteAllText($p, $html, (New-Object System.Text.UTF8Encoding $false))
    }
}
Write-Output "synced livefix-vanilla:home-server/public -> $dst (+ api-shim.js injected)"
Get-ChildItem $dst -File | ForEach-Object { "  $($_.Name) ($($_.Length) bytes)" }
Remove-Item $tmpZip -Force -ErrorAction SilentlyContinue
Remove-Item $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
