<#
.SYNOPSIS
  Launch the Automation-Ecosystem AI assistant chatbox.

.DESCRIPTION
  Scans ports from $BasePort upward for a healthy assistant instance or a
  free port, then starts the server (ASSISTANT_PORT) and opens the browser.
  Ports 8765 and 8766 are NEVER used (hard user constraint, phase 6.9) —
  the server itself also remaps them (see server.py PORT guard).

.PARAMETER BasePort
  First candidate port (default 8770).

.PARAMETER NoBrowser
  Start the server without opening a browser (for scripting/tests).
#>
param(
    [int]$BasePort = 8770,
    [switch]$NoBrowser
)

$ErrorActionPreference = 'Stop'
function New-AssistantToken { $rng = [Security.Cryptography.RandomNumberGenerator]::Create(); $bytes = New-Object byte[] 32; $rng.GetBytes($bytes); return [BitConverter]::ToString($bytes).Replace('-', '').ToLower() }
function Get-SavedAssistantToken { $f = Join-Path $env:LOCALAPPDATA 'AutomationAssistant\token.txt'; if (Test-Path -LiteralPath $f) { return (Get-Content -LiteralPath $f -Raw).Trim() } return '' }
$assistantDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$python = Join-Path $assistantDir '.venv\Scripts\python.exe'
$requirements = Join-Path $assistantDir 'requirements.txt'
$forbidden = @(8765, 8766)
$candidates = ($BasePort..($BasePort + 49)) | Where-Object { $_ -notin $forbidden }

if ($BasePort -in $forbidden) { throw "BasePort $BasePort is forbidden (8765/8766 are never used)." }

if (-not (Test-Path -LiteralPath $python)) {
    throw "Assistant virtual environment not found: $python"
}

Set-Location -LiteralPath $assistantDir
$modules = @('fastapi','uvicorn','websockets','httpx','pydantic','pypdf','openpyxl','docx','xlrd','faster_whisper','av','openwakeword','sounddevice','numpy','piper','mcp')
$namesLiteral = '[' + (($modules | ForEach-Object { "'$_'" }) -join ',') + ']'
$probe = "import importlib.util as u; names=$namesLiteral; print(' '.join(n for n in names if u.find_spec(n) is None))"
$probeOut = & $python -c $probe
$missing = if ($probeOut) { "$probeOut".Trim() } else { '' }
if ($LASTEXITCODE -ne 0) { throw 'Could not check assistant dependencies.' }
if ($missing) {
    Write-Host "Installing missing assistant packages: $missing"
    & $python -m pip install -r $requirements
    if ($LASTEXITCODE -ne 0) { throw 'Dependency installation failed. Check the messages above and try again when package access is available.' }
}

function Test-AssistantHealth([int]$Port) {
    try {
        $h = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/health" -TimeoutSec 2
        return [bool]$h.ok
    } catch { return $false }
}

function Test-PortFree([int]$Port) {
    $listener = $null
    try {
        $listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, $Port)
        $listener.Start()
        return $true
    } catch { return $false }
    finally { if ($listener) { $listener.Stop() } }
}

# Reuse an already-running healthy assistant on a candidate port.
foreach ($candidate in $candidates) {
    if (Test-AssistantHealth $candidate) {
        $saved = Get-SavedAssistantToken
        $url = "http://127.0.0.1:$candidate" + $(if ($saved) { "#t=$saved" } else { '' })
        Write-Host "Assistant is already running at http://127.0.0.1:$candidate. Opening it in your browser."
        if (-not $NoBrowser) { Start-Process $url }
        return
    }
}

# Otherwise pick the first free candidate port (never 8765/8766).
$port = $candidates | Where-Object { Test-PortFree $_ } | Select-Object -First 1
if (-not $port) { throw "No free assistant port found in $BasePort..$($BasePort + 49) (8765/8766 excluded)." }
$url = "http://127.0.0.1:$port"

Write-Host "Starting Automation-Ecosystem Assistant on $url (ports 8765/8766 never used)…"
$env:ASSISTANT_PORT = "$port"
$env:ASSISTANT_TOKEN = New-AssistantToken
$url = "$url/#t=$env:ASSISTANT_TOKEN"
$server = Start-Process -FilePath $python -ArgumentList 'server.py' -WorkingDirectory $assistantDir -PassThru -NoNewWindow
try {
    $deadline = (Get-Date).AddSeconds(60)
    $ready = $false
    while ((Get-Date) -lt $deadline) {
        if ($server.HasExited) { throw "Assistant server exited with code $($server.ExitCode)." }
        if (Test-AssistantHealth $port) { $ready = $true; break }
        Start-Sleep -Milliseconds 500
    }
    if (-not $ready) { throw "Assistant did not become ready at $url within 60 seconds." }
    if (-not $NoBrowser) { Start-Process $url }
    Write-Host "Assistant is open at http://127.0.0.1:$port (tokenized link opened in browser). Keep this window open; press Ctrl+C here to stop it."
    while (-not $server.HasExited) { Start-Sleep -Seconds 1 }
} finally {
    if ($server -and -not $server.HasExited) {
        Stop-Process -Id $server.Id -Force -ErrorAction SilentlyContinue
    }
}
