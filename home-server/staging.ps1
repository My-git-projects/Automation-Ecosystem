<# Staging environment for the Home Server — runs on THIS machine (main PC),
   fully isolated from the live Centrino install (own data/storage dirs).
   WORKFLOW (2026-12-16): features are built + committed, deployed HERE
   first, UAT'd, and only then promoted to live (livefix-vanilla + Centrino).
   Staging runs the VANILLA live build (the React staging bundle was
   discarded); pass -SourceDir <worktree> to stage a specific candidate
   (defaults to this repo root, which must hold vanilla public/app.js).

   Usage:
     .\staging.ps1 -SourceDir <path>   # build vanilla binary from <path>, seed, start
     .\staging.ps1 -NoBuild -Tls       # reuse dist binary (fast shortcut launches)
     .\staging.ps1 -Stop               # stop staging
     .\staging.ps1 -Status             # show staging status (health + pid)
     .\staging.ps1 -Smoke              # run smoke checks against the running staging

   Staging URL: http://127.0.0.1:8081  (also http://192.168.10.8:8081 on LAN; -Tls = https :8443)
   Staging logins (local only): stageadmin / StageAdmin1!  (admin)
                                 stageowner  / StageOwner1!   (editor)
                                 stagefamily / StageFamily1!  (viewer)
#>
param(
    [switch]$Stop,
    [switch]$Status,
    [switch]$Smoke,
    [switch]$NoBuild,
    [switch]$Tls,
    [string]$SourceDir = ""
)

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$stageDir = Join-Path $root 'staging'
$dataDir = Join-Path $stageDir 'data'
$storageDir = Join-Path $stageDir 'storage'
$pidFile = Join-Path $stageDir 'staging.pid'
$logFile = Join-Path $stageDir 'staging.log'
$port = if ($Tls) { 8443 } else { 8081 }
$scheme = if ($Tls) { 'https' } else { 'http' }
$base = "${scheme}://127.0.0.1:$port"

$goCmd = Get-Command go -ErrorAction SilentlyContinue
$go = if ($goCmd) { $goCmd.Source } else { 'C:\Program Files\Go\bin\go.exe' }
if (-not (Test-Path $go)) { throw "Go toolchain not found at $go" }
$exe = Join-Path $root 'dist\home-server-windows-amd64.exe'

function Get-StagingPid {
    if (Test-Path $pidFile) {
        $p = (Get-Content $pidFile -Raw).Trim()
        if ($p -match '^\d+$') { return [int]$p }
    }
    return $null
}

function Invoke-Smoke {
    if ($Tls) { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12; [Net.ServicePointManager]::ServerCertificateValidationCallback = { $true } }
    if ($Tls) {
        # PS 5.1 HttpWebRequest cannot complete the handshake with Go's TLS stack; use curl.exe.
        $jar = Join-Path $env:TEMP 'hs-staging-cookies.txt'
        Remove-Item $jar -ErrorAction SilentlyContinue
        Write-Host "== smoke (curl): $base =="
        $null = curl.exe -k -s -f -m 10 "$base/api/health"
        if ($LASTEXITCODE -ne 0) { throw 'health check failed (curl)' }
        Write-Host 'health OK (curl)'
        $bodyFile = Join-Path $env:TEMP 'hs-login.json'
        Set-Content -NoNewline -Path $bodyFile -Value '{"username":"stageadmin","password":"StageAdmin1!"}'
        $null = curl.exe -k -s -f -m 10 -c $jar -H 'X-Home-App: 1' -H 'Content-Type: application/json' --data-binary "@$bodyFile" "$base/api/auth/login"
        if ($LASTEXITCODE -ne 0) { throw 'login failed (curl)' }
        Write-Host 'login OK (stageadmin, curl)'
        $st = (curl.exe -k -s -f -m 10 -b $jar "$base/api/status") | ConvertFrom-Json
        Write-Host "status OK (disk known=$($st.disk.known))"
        if ($null -eq $st.stats) { Write-Host 'note: stats field absent on this branch (p5f feature) - not a failure' }
        $roles = (curl.exe -k -s -f -m 10 -b $jar "$base/api/admin/roles") | ConvertFrom-Json
        Write-Host "roles OK ($($roles.roleNames -join ', '))"
        $index = (curl.exe -k -s -f -m 10 -b $jar "$base/") -join "`n"
        if ($index -notmatch 'id="greeting"') { throw 'index missing vanilla SPA greeting (not the vanilla build?)' }
        $js = (curl.exe -k -s -f -m 10 -b $jar "$base/app.js") -join "`n"
        if ($js -notmatch 'loadFiles' -or $js -notmatch '_lfSeq') { throw 'app.js missing vanilla markers (stale binary?)' }
        Write-Host 'assets OK (vanilla index + app.js current, curl)'
        Write-Host 'SMOKE PASS'
        return
    }
    Write-Host "== smoke: $base =="
    $h = Invoke-RestMethod "$base/api/health" -TimeoutSec 5
    if (-not $h.ok) { throw 'health check failed' }
    Write-Host "health OK (version $($h.version))"

    $sess = New-Object Microsoft.PowerShell.Commands.WebRequestSession
    $loginBody = @{ username = 'stageadmin'; password = 'StageAdmin1!' } | ConvertTo-Json
    $null = Invoke-RestMethod "$base/api/auth/login" -Method Post -Body $loginBody -ContentType 'application/json' -Headers @{ 'X-Home-App' = '1' } -WebSession $sess -TimeoutSec 10
    Write-Host 'login OK (stageadmin)'

    $st = Invoke-RestMethod "$base/api/status" -WebSession $sess -TimeoutSec 10
    Write-Host "status OK (disk known=$($st.disk.known), sysVisibleToAll=$($st.sysVisibleToAll))"
    if ($null -eq $st.stats) { Write-Host 'note: stats field absent on this branch (p5f feature) - not a failure' }

    $roles = Invoke-RestMethod "$base/api/admin/roles" -WebSession $sess -TimeoutSec 10
    Write-Host "roles OK ($($roles.roleNames -join ', '))"

    $index = Invoke-WebRequest "$base/" -WebSession $sess -UseBasicParsing -TimeoutSec 10
    if ($index.Content -notmatch 'id="greeting"') { throw 'index missing vanilla SPA greeting (not the vanilla build?)' }
    $js = Invoke-WebRequest "$base/app.js" -WebSession $sess -UseBasicParsing -TimeoutSec 10
    if ($js.Content -notmatch 'loadFiles' -or $js.Content -notmatch '_lfSeq') { throw 'app.js missing vanilla markers (stale binary?)' }
    Write-Host 'assets OK (vanilla index + app.js current)'
    Write-Host 'SMOKE PASS'
}

if ($Status) {
    $stagePid = Get-StagingPid
    if ($stagePid -and (Get-Process -Id $stagePid -ErrorAction SilentlyContinue)) {
        Write-Host "staging RUNNING pid=$stagePid url=$base"
        try { Invoke-RestMethod "$base/api/health" -TimeoutSec 3 | Out-Null; Write-Host 'health OK' }
        catch { Write-Host "health FAILED: $($_.Exception.Message)" }
    } else {
        Write-Host 'staging NOT running'
    }
    exit 0
}

if ($Stop) {
    $stagePid = Get-StagingPid
    if ($stagePid -and (Get-Process -Id $stagePid -ErrorAction SilentlyContinue)) {
        Stop-Process -Id $stagePid -Force
        Write-Host "staging stopped (pid $stagePid)"
    } else {
        Write-Host 'staging not running'
    }
    Remove-Item $pidFile -ErrorAction SilentlyContinue
    exit 0
}

# --- build (skipped with -NoBuild for fast shortcut launches) ---
if ($NoBuild -and (Test-Path $exe)) {
    Write-Host '== -NoBuild: skipping vet/test/build, reusing existing binary =='
} else {
# Vanilla build (no npm step): build from $SourceDir (default: this root).
# The source tree must hold the vanilla SPA (public/app.js) — React-migrated
# trees are rejected so staging always mirrors live.
$srcRoot = if ($SourceDir) { $SourceDir } else { $root }
if (-not (Test-Path (Join-Path $srcRoot 'public\app.js'))) { throw "SourceDir $srcRoot has no vanilla public/app.js - staging runs the vanilla live build, not React" }
Push-Location $srcRoot
try {
    Write-Host "== go vet + test (source: $srcRoot) =="
    & $go vet ./...
    & $go test ./...
    Write-Host '== build windows/amd64 (staging binary) =='
    $env:CGO_ENABLED = '0'; $env:GOOS = 'windows'; $env:GOARCH = 'amd64'
    New-Item -ItemType Directory -Force -Path (Join-Path $root 'dist') | Out-Null
    & $go build -trimpath -ldflags '-s -w' -o $exe .
    if ($LASTEXITCODE -ne 0) { throw 'staging build failed' }
    New-Item -ItemType Directory -Force -Path $stageDir | Out-Null
    Set-Content -Path (Join-Path $stageDir 'staging-source.txt') -Value $srcRoot
}
finally {
    Pop-Location
    Remove-Item Env:GOOS, Env:GOARCH -ErrorAction SilentlyContinue
}
}

# --- stop any previous staging instance ---
$oldPid = Get-StagingPid
if ($oldPid -and (Get-Process -Id $oldPid -ErrorAction SilentlyContinue)) {
    Stop-Process -Id $oldPid -Force
    Start-Sleep -Milliseconds 500
    Write-Host "stopped previous staging (pid $oldPid)"
}

# --- isolated dirs + env ---
New-Item -ItemType Directory -Force -Path $dataDir, $storageDir | Out-Null
$env:HOME_ADDR = "0.0.0.0:$port"   # LAN-accessible (phone/tablet can reach http://192.168.10.8:8081)
if ($Tls) {
    $tlsCrt = Join-Path $stageDir 'tls\tls.crt'
    $tlsKey = Join-Path $stageDir 'tls\tls.key'
    if (-not (Test-Path $tlsCrt) -or -not (Test-Path $tlsKey)) {
        throw "TLS cert/key missing under staging\tls - generate with: mkcert -cert-file staging\tls\tls.crt -key-file staging\tls\tls.key 192.168.10.8 127.0.0.1 localhost"
    }
    $env:HOME_TLS_CERT = $tlsCrt
    $env:HOME_TLS_KEY = $tlsKey
    $env:HOME_HTTP_ADDR = '0.0.0.0:8081'  # plain HTTP here 301-redirects to https://…:8443
    Write-Host "TLS enabled: https on $port (cert staging\tls), http->https redirect on 8081"
}
$env:HOME_DATA_DIR = $dataDir
$env:HOME_STORAGE_DIR = $storageDir

# --- seed staging users (idempotent-ish: skip if users.json already has them) ---
$usersFile = Join-Path $dataDir 'auth\users.json'
$seed = @(
    @{ name = 'stageadmin';  role = 'admin';  pw = 'StageAdmin1!' },
    @{ name = 'stageowner';  role = 'editor'; pw = 'StageOwner1!' },
    @{ name = 'stagefamily'; role = 'viewer'; pw = 'StageFamily1!' }
)
foreach ($u in $seed) {
    $exists = $false
    if (Test-Path $usersFile) {
        try { $exists = ((Get-Content $usersFile -Raw) -match "`"username`":\s*`"$($u.name)`"") } catch { $exists = $false }
    }
    if (-not $exists) {
        $env:HOME_USER_PASSWORD = $u.pw
        & $exe create-user $u.name --role $u.role
        Write-Host "seeded $($u.name) ($($u.role))"
    }
}
Remove-Item Env:HOME_USER_PASSWORD -ErrorAction SilentlyContinue

# --- allow LAN access through Windows Firewall (best-effort; needs admin once) ---
try {
    if (-not (Get-NetFirewallRule -DisplayName 'Home Server Staging $port' -ErrorAction SilentlyContinue)) {
        New-NetFirewallRule -DisplayName 'Home Server Staging $port' -Direction Inbound -Action Allow -Protocol TCP -LocalPort $port -Profile Private -ErrorAction Stop | Out-Null
        Write-Host "firewall: incoming TCP $port allowed on Private networks (phones/tablets can connect)"
    }
} catch {
    Write-Host "firewall: could not add rule automatically ($($_.Exception.Message)) - allow port $port inbound manually if phones cannot connect"
}

# --- start staging (detached, logs to staging.log) ---
$errLogFile = Join-Path $stageDir 'staging.err.log'
$proc = Start-Process -FilePath $exe -PassThru -WindowStyle Hidden `
    -RedirectStandardOutput $logFile -RedirectStandardError $errLogFile
Set-Content -Path $pidFile -Value $proc.Id
Write-Host "staging starting pid=$($proc.Id) url=$base"
Start-Sleep -Seconds 2
try {
    if ($Tls) { $null = curl.exe -k -s -f -m 5 "$base/api/health"; if ($LASTEXITCODE -ne 0) { throw 'health probe failed (curl)' } }
    else { Invoke-RestMethod "$base/api/health" -TimeoutSec 5 | Out-Null }
    Write-Host 'staging health OK'
} catch {
    Write-Host "staging log tail:"
    if (Test-Path $logFile) { Get-Content $logFile -Tail 20 }
    throw "staging did not come up: $($_.Exception.Message)"
}

if ($Smoke) { Invoke-Smoke }

Write-Host ''
Write-Host "STAGING LIVE: $base  (LAN: ${scheme}://192.168.10.8:$port)"
Write-Host '  admin:  stageadmin / StageAdmin1!'
Write-Host '  editor: stageowner / StageOwner1!'
Write-Host '  viewer: stagefamily / StageFamily1!'
Write-Host 'Stop with: .\staging.ps1 -Stop   |   Rebuild+restart: .\staging.ps1'
