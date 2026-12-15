@echo off
rem Launch the Home Server STAGING environment over HTTPS and open it.
rem Fast path: reuses the previously built binary (-NoBuild -Tls).
rem Full rebuild: run  home-server\staging.ps1 -Tls   (vet + test + build + start)
rem Plain HTTP http://192.168.10.8:8081 also works and redirects to HTTPS.
cd /d "%~dp0"
powershell -ExecutionPolicy Bypass -File "home-server\staging.ps1" -NoBuild -Tls -Smoke
if errorlevel 1 (
  echo.
  echo Staging failed to start - see messages above. Press any key to close.
  pause >nul
  exit /b 1
)
start "" https://192.168.10.8:8443
