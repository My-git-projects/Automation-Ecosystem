param([switch]$CheckOnly)
$ErrorActionPreference = 'Stop'

$Root = $PSScriptRoot
$Port = 3000
$AppiumPort = 4723
$DashboardUrl = "http://127.0.0.1:$Port"
$LoginUrl = "$DashboardUrl/login.html"
# Unauthenticated readiness probe: /api/config now returns 401 behind the
# login gate, so probe /api/health (allowlisted) instead.
$ConfigUrl = "$DashboardUrl/api/health"
$AppiumUrl = "http://127.0.0.1:$AppiumPort/status"

$JobSource = @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;

public sealed class EcosystemProcessJob : IDisposable {
    private IntPtr job;
    private const uint CREATE_SUSPENDED = 0x00000004;
    private const uint JOB_OBJECT_EXTENDED_LIMIT_INFORMATION = 9;
    private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;

    [StructLayout(LayoutKind.Sequential)] private struct BASIC_LIMIT {
        public long PerProcessUserTimeLimit, PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }
    [StructLayout(LayoutKind.Sequential)] private struct IO_COUNTERS {
        public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
        public ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
    }
    [StructLayout(LayoutKind.Sequential)] private struct EXTENDED_LIMIT {
        public BASIC_LIMIT BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
    }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] private struct STARTUPINFO {
        public int cb;
        public IntPtr lpReserved, lpDesktop, lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2;
        public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }
    [StructLayout(LayoutKind.Sequential)] private struct PROCESS_INFORMATION {
        public IntPtr hProcess, hThread;
        public int dwProcessId, dwThreadId;
    }

    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] private static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError=true)] private static extern bool SetInformationJobObject(IntPtr job, uint infoClass, ref EXTENDED_LIMIT info, uint length);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] private static extern bool CreateProcess(string app, StringBuilder command, IntPtr procAttrs, IntPtr threadAttrs, bool inherit, uint flags, IntPtr environment, string cwd, ref STARTUPINFO startup, out PROCESS_INFORMATION info);
    [DllImport("kernel32.dll", SetLastError=true)] private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError=true)] private static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll", SetLastError=true)] private static extern bool TerminateProcess(IntPtr process, uint code);
    [DllImport("kernel32.dll", SetLastError=true)] private static extern bool CloseHandle(IntPtr handle);

    public EcosystemProcessJob() {
        job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error(), "Could not create launcher process group");
        EXTENDED_LIMIT limits = new EXTENDED_LIMIT();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if (!SetInformationJobObject(job, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION, ref limits, (uint)Marshal.SizeOf(typeof(EXTENDED_LIMIT))))
            throw new Win32Exception(Marshal.GetLastWin32Error(), "Could not enable automatic process cleanup");
    }

    private static string Quote(string value) { return "\"" + value.Replace("\\", "\\\\").Replace("\"", "\\\"") + "\""; }

    public int Start(string app, string arguments, string cwd) {
        STARTUPINFO si = new STARTUPINFO(); si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
        PROCESS_INFORMATION pi;
        StringBuilder command = new StringBuilder(Quote(app) + (String.IsNullOrWhiteSpace(arguments) ? "" : " " + arguments));
        if (!CreateProcess(app, command, IntPtr.Zero, IntPtr.Zero, true, CREATE_SUSPENDED, IntPtr.Zero, cwd, ref si, out pi))
            throw new Win32Exception(Marshal.GetLastWin32Error(), "Could not start " + app);
        try {
            if (!AssignProcessToJobObject(job, pi.hProcess)) throw new Win32Exception(Marshal.GetLastWin32Error(), "Could not attach process to launcher cleanup group");
            if (ResumeThread(pi.hThread) == 0xFFFFFFFF) throw new Win32Exception(Marshal.GetLastWin32Error(), "Could not start " + app);
            return pi.dwProcessId;
        } catch {
            TerminateProcess(pi.hProcess, 1);
            throw;
        } finally {
            CloseHandle(pi.hThread); CloseHandle(pi.hProcess);
        }
    }

    public void Dispose() { if (job != IntPtr.Zero) { CloseHandle(job); job = IntPtr.Zero; } }
}
'@

Add-Type -TypeDefinition $JobSource -Language CSharp
if ($CheckOnly) {
    $checkJob = New-Object EcosystemProcessJob
    $powershellExe = (Get-Command powershell.exe -ErrorAction Stop).Source
    $childPid = $checkJob.Start($powershellExe, '-NoProfile -Command "Start-Sleep -Seconds 30"', $Root)
    Start-Sleep -Milliseconds 350
    if (-not (Get-Process -Id $childPid -ErrorAction SilentlyContinue)) {
        $checkJob.Dispose()
        throw 'Cleanup self-check child exited before the job-close check.'
    }
    $checkJob.Dispose()
    Start-Sleep -Milliseconds 250
    if (Get-Process -Id $childPid -ErrorAction SilentlyContinue) { throw 'Cleanup self-check child survived closing the job.' }
    Write-Output 'Launcher supervisor compiled; cleanup job successfully stopped its test child.'
    exit 0
}

function Test-TcpPort([int]$Number) {
    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $pending = $client.BeginConnect('127.0.0.1', $Number, $null, $null)
        if (-not $pending.AsyncWaitHandle.WaitOne(700)) { return $false }
        $client.EndConnect($pending)
        return $true
    } catch { return $false } finally { $client.Dispose() }
}

function Get-DashboardConfig {
    try { return Invoke-RestMethod -Uri $ConfigUrl -TimeoutSec 2 } catch { return $null }
}

function Test-AppiumReady {
    try { $null = Invoke-RestMethod -Uri $AppiumUrl -TimeoutSec 2; return $true } catch { return $false }
}

if (-not (Test-Path (Join-Path $Root 'package.json'))) { throw "Repository not found at $Root" }
$env:ECOSYSTEM_ENV = 'dev'
$env:DASHBOARD_HOST = '0.0.0.0'
$env:DASHBOARD_PORT = [string]$Port
$node = (Get-Command node.exe -ErrorAction Stop).Source
$appiumCmd = Get-Command appium.cmd -ErrorAction SilentlyContinue
$job = New-Object EcosystemProcessJob
$owned = [ordered]@{ Appium = $false; Dashboard = $false }

try {
    # Appium is a service; reuse an existing healthy server, but never terminate one we did not start.
    if (Test-AppiumReady) {
        Write-Host "Reusing existing Appium service at 127.0.0.1:$AppiumPort (not owned by this launcher)."
    } elseif (Test-TcpPort $AppiumPort) {
        Write-Warning "Port $AppiumPort is occupied, but Appium did not answer its status check. Leaving it untouched."
    } elseif ($appiumCmd) {
        $comspec = $env:ComSpec
        $cmdArgs = '/d /s /c ""' + $appiumCmd.Source + '" --address 127.0.0.1 --port ' + $AppiumPort + '"'
        $appiumPid = $job.Start($comspec, $cmdArgs, $Root)
        $owned.Appium = $true
        Write-Host "Started Appium (PID $appiumPid); waiting for :$AppiumPort/status..."
        $ready = $false
        for ($i = 0; $i -lt 45; $i++) {
            if (Test-AppiumReady) { $ready = $true; break }
            Start-Sleep -Seconds 1
        }
        if ($ready) { Write-Host "Appium is ready at $AppiumUrl" }
        else { Write-Warning 'Appium did not become ready. Check UiAutomator2 driver installation; dashboard and Playwright can still run.' }
    } else {
        Write-Warning 'Appium CLI was not found on PATH. Install Appium globally to enable Android runs.'
    }

    $existing = Get-DashboardConfig
    if ($existing -and $existing.environment.name -eq 'dev' -and $existing.gate) {
        Write-Host "Reusing existing dev dashboard at $DashboardUrl (not owned by this launcher)."
    } elseif (Test-TcpPort $Port) {
        throw "Port $Port is occupied by a service that is not a current gated dashboard (possibly an older pre-gate instance). It was left untouched; stop that process and relaunch."
    } else {
        $serverJs = Join-Path $Root 'dashboard/phase3/server/server.js'
        $dashboardPid = $job.Start($node, ('"' + $serverJs + '"'), $Root)
        $owned.Dashboard = $true
        Write-Host "Started Automation-Ecosystem dashboard / Playwright runner (PID $dashboardPid)."
        $ready = $false
        for ($i = 0; $i -lt 30; $i++) {
            $existing = Get-DashboardConfig
            if ($existing -and $existing.environment.name -eq 'dev') { $ready = $true; break }
            Start-Sleep -Seconds 1
        }
        if (-not $ready) { throw 'Dashboard did not become ready within 30 seconds.' }
    }

    Write-Host "Dashboard login: $LoginUrl"
    Start-Process $LoginUrl
    Write-Host ''
    Write-Host 'Playwright and k6 are command-run tools, not idle servers. Dashboard-triggered test processes run inside this launcher cleanup group.'
    Write-Host 'Press Q or Ctrl+C, or close this launcher window, to stop services and test processes started by this launcher.'
    Write-Host 'Any healthy service that was already running before launch is reused and left running.'

    while ($true) {
        if ([Console]::KeyAvailable) {
            $key = [Console]::ReadKey($true)
            if ($key.Key -eq [ConsoleKey]::Q) { break }
        }
        Start-Sleep -Milliseconds 250
    }
} finally {
    Write-Host 'Stopping services and test processes started by this launcher...'
    # Closing the job handle kills its suspended/started processes and all descendants.
    $job.Dispose()
    Write-Host 'Launcher-owned process group stopped.'
}
