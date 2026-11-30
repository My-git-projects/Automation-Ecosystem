$ErrorActionPreference = 'Stop'
$assistantDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$python = Join-Path $assistantDir '.venv\Scripts\python.exe'
$requirements = Join-Path $assistantDir 'requirements.txt'
$url = 'http://127.0.0.1:8765'

if (-not (Test-Path -LiteralPath $python)) {
    throw "Assistant virtual environment not found: $python"
}

Set-Location -LiteralPath $assistantDir
$modules = @('fastapi','uvicorn','websockets','httpx','pydantic','pypdf','openpyxl','docx','xlrd','faster_whisper','av','openwakeword','sounddevice','numpy','piper')
$probe = "import importlib.util as u; names=$($modules | ConvertTo-Json -Compress); print(' '.join(n for n in names if u.find_spec(n) is None))"
$missing = (& $python -c $probe).Trim()
if ($LASTEXITCODE -ne 0) { throw 'Could not check assistant dependencies.' }
if ($missing) {
    Write-Host "Installing missing assistant packages: $missing"
    & $python -m pip install -r $requirements
    if ($LASTEXITCODE -ne 0) { throw 'Dependency installation failed. Check the messages above and try again when package access is available.' }
}

try {
    $null = Invoke-RestMethod -Uri "$url/api/health" -TimeoutSec 2
    Write-Host "Assistant is already running at $url. Opening it in your browser."
    Start-Process $url
    return
} catch {
    # No running assistant detected; continue with a fresh local process.
}

Write-Host 'Starting Automation-Ecosystem Assistant…'
$server = Start-Process -FilePath $python -ArgumentList 'server.py' -WorkingDirectory $assistantDir -PassThru -NoNewWindow
try {
    $deadline = (Get-Date).AddSeconds(30)
    $ready = $false
    while ((Get-Date) -lt $deadline) {
        if ($server.HasExited) { throw "Assistant server exited with code $($server.ExitCode)." }
        try {
            $null = Invoke-RestMethod -Uri "$url/api/health" -TimeoutSec 2
            $ready = $true
            break
        } catch {
            Start-Sleep -Milliseconds 500
        }
    }
    if (-not $ready) { throw "Assistant did not become ready at $url within 30 seconds." }
    Start-Process $url
    Write-Host "Assistant is open at $url. Keep this window open; press Ctrl+C here to stop it."
    while (-not $server.HasExited) { Start-Sleep -Seconds 1 }
} finally {
    if ($server -and -not $server.HasExited) {
        Stop-Process -Id $server.Id -Force -ErrorAction SilentlyContinue
    }
}
