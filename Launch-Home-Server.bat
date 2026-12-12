@echo off
rem Launch the Home Server STAGING environment (127.0.0.1:8081) and open it.
rem Fast path: reuses the previously built binary (-NoBuild).
rem Full rebuild: run  home-server\staging.ps1   (vet + test + build + start)
cd /d "%~dp0"
powershell -ExecutionPolicy Bypass -File "home-server\staging.ps1" -NoBuild -Smoke
if errorlevel 1 (
  echo.
  echo Staging failed to start - see messages above. Press any key to close.
  pause >nul
  exit /b 1
)
start "" http://127.0.0.1:8081
