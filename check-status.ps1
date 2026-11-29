$Root = "D:\Automation-Ecosystem"
$Timestamp = Get-Date -Format "yyyy-MM-dd HH:mm:ss"

# 1. Check live running processes (Node/Playwright/Appium/k6)
$RunningProcs = Get-Process -Name "node", "k6", "adb" -ErrorAction SilentlyContinue |
    Select-Object ProcessName, Id, @{Name="MemoryMB";Expression={[math]::Round($_.WorkingSet64 / 1MB, 1)}}

# 2. Check Appium port 4723 status
$AppiumPort = Get-NetTCPConnection -LocalPort 4723 -State Listen -ErrorAction SilentlyContinue
$AppiumStatus = if ($AppiumPort) { "RUNNING (Port 4723 active)" } else { "STOPPED" }

# 3. Check connected Android devices via ADB
$AdbOutput = (adb devices 2>$null | Select-String -Pattern "\tdevice$") -join ", "
if (-not $AdbOutput) { $AdbOutput = "No Android device/emulator connected" }

# 4. Read STATUS.json & HANDOFF.md
$StatusJson = if (Test-Path "$Root\shared-state\STATUS.json") {
    Get-Content "$Root\shared-state\STATUS.json" -Raw
} else {
    "STATUS.json not found yet."
}

$HandoffMd = if (Test-Path "$Root\HANDOFF.md") {
    Get-Content "$Root\HANDOFF.md" -Raw
} else {
    "HANDOFF.md not found yet."
}

# 5. Check last Playwright test results (if JSON reporter is enabled)
$ResultsFile = "$Root\test-results\.last-run.json"
$LastRun = if (Test-Path $ResultsFile) {
    Get-Content $ResultsFile -Raw
} else {
    "No recent Playwright run log found."
}

# 6. Build clean report and copy to clipboard
$Report = @"
=== AUTOMATION ECOSYSTEM SNAPSHOT ($Timestamp) ===
[INFRASTRUCTURE]
- Appium Server: $AppiumStatus
- Android ADB: $AdbOutput
- Active Processes: $(if ($RunningProcs) { ($RunningProcs | ForEach-Object { "$($_.ProcessName) (PID:$($_.Id), $($_.MemoryMB)MB)" }) -join "; " } else { "None" })

[LAST PLAYWRIGHT RUN]
$LastRun

[STATUS.JSON]
$StatusJson

[HANDOFF.MD]
$HandoffMd
=============================================================
"@

$Report | Set-Clipboard
Write-Host $Report -ForegroundColor Cyan
Write-Host "`n[OK] Snapshot copied to clipboard! Paste it into Gemini with your next planned test." -ForegroundColor Green
