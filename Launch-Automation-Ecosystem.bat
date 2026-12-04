@echo off
setlocal
for %%I in ("%~dp0.") do set "ROOT=%%~fI"
cd /d "%ROOT%" || goto :ROOT_ERROR
if not exist "%ROOT%\Launch-Automation-Ecosystem.ps1" goto :ROOT_ERROR

rem Keep this console open while the supervisor owns its Appium/dashboard processes.
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%ROOT%\Launch-Automation-Ecosystem.ps1"
exit /b %ERRORLEVEL%

:ROOT_ERROR
echo Automation-Ecosystem launcher files were not found in %ROOT%.
pause
exit /b 2
