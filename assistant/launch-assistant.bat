@echo off
setlocal EnableDelayedExpansion
REM Automation-Ecosystem AI assistant launcher (phase 6.9).
REM Ports 8765 and 8766 are NEVER used. Scans 8770..8819 for a healthy
REM assistant instance or the first free port, then opens the browser.
set "ASSISTANT_DIR=%~dp0"
set "PYTHON=%ASSISTANT_DIR%.venv\Scripts\python.exe"
set "OLLAMA_API=http://localhost:11434/api/tags"
set "OLLAMA_EXE="
set "BASE_PORT=8770"
pushd "%ASSISTANT_DIR%" || goto fail

if not exist "%PYTHON%" (
    echo Assistant Python environment not found: "%PYTHON%"
    goto fail
)

REM --- reuse a healthy assistant on a candidate port ---
set "SAVED_TOKEN="
if exist "%LOCALAPPDATA%\AutomationAssistant\token.txt" set /p SAVED_TOKEN=<"%LOCALAPPDATA%\AutomationAssistant\token.txt"
for /L %%P in (%BASE_PORT%,1,8819) do (
    if not "%%P"=="8765" if not "%%P"=="8766" (
        curl.exe --silent --fail --max-time 1 "http://127.0.0.1:%%P/api/health" 2>nul | findstr /C:""ok"": true" >nul 2>nul
        if not errorlevel 1 (
            if not defined SAVED_TOKEN echo Warning: no saved token found - the opened page may show locked. Restart the assistant server to refresh it.
            echo Assistant is already running at http://127.0.0.1:%%P/
            start "" "http://127.0.0.1:%%P/#t=!SAVED_TOKEN!"
            popd
            exit /b 0
        )
    )
)

REM --- pick the first free candidate port (never 8765/8766) ---
set "ASSISTANT_PORT="
for /L %%P in (%BASE_PORT%,1,8819) do (
    if not defined ASSISTANT_PORT if not "%%P"=="8765" if not "%%P"=="8766" (
        netstat -ano | findstr /R /C:":%%P .*LISTENING" >nul 2>nul
        if errorlevel 1 set "ASSISTANT_PORT=%%P"
    )
)
if not defined ASSISTANT_PORT (
    echo No free assistant port found in %BASE_PORT%..8819 ^(8765/8766 excluded^).
    goto fail
)
set "ASSISTANT_URL=http://127.0.0.1:%ASSISTANT_PORT%"
echo Using port %ASSISTANT_PORT% (ports 8765/8766 never used).

call :request_ok "%OLLAMA_API%"
if not errorlevel 1 goto start_assistant

for /f "delims=" %%I in ('where.exe ollama.exe 2^>nul') do if not defined OLLAMA_EXE set "OLLAMA_EXE=%%I"
if not defined OLLAMA_EXE if exist "%LOCALAPPDATA%\Programs\Ollama\ollama.exe" set "OLLAMA_EXE=%LOCALAPPDATA%\Programs\Ollama\ollama.exe"
if not defined OLLAMA_EXE if exist "%ProgramFiles%\Ollama\ollama.exe" set "OLLAMA_EXE=%ProgramFiles%\Ollama\ollama.exe"
if not defined OLLAMA_EXE (
    echo Ollama is not responding and ollama.exe was not found.
    goto fail
)

echo Starting local Ollama server (p6.26 GPU tuning: flash-attention, 1 loaded model)...
set "OLLAMA_FLASH_ATTENTION=1"
set "OLLAMA_MAX_LOADED_MODELS=1"
set "OLLAMA_KEEP_ALIVE=10m"
start "Ollama Local Server" /min "%OLLAMA_EXE%" serve
call :wait_for_url "%OLLAMA_API%" 60
if errorlevel 1 (
    echo Ollama did not respond at http://localhost:11434 within 60 seconds.
    goto fail
)

:start_assistant
for /f "delims=" %%T in ('powershell -NoProfile -Command "$r=[Security.Cryptography.RandomNumberGenerator]::Create(); $b=New-Object byte[] 32; $r.GetBytes($b); [BitConverter]::ToString($b).Replace('-','').ToLower()"') do set "ASSISTANT_TOKEN=%%T"
if not defined ASSISTANT_TOKEN (
    echo ERROR: could not generate the assistant session token. The browser would open locked.
    goto fail
)
echo Starting Automation-Ecosystem Assistant at %ASSISTANT_URL% ...
start "Automation-Ecosystem Assistant Server" /min "%PYTHON%" server.py
call :wait_for_url "%ASSISTANT_URL%/api/health" 60
if errorlevel 1 (
    echo Assistant did not respond at %ASSISTANT_URL% within 60 seconds.
    goto fail
)

echo Assistant is ready at %ASSISTANT_URL%/
start "" "%ASSISTANT_URL%/#t=%ASSISTANT_TOKEN%"
popd
exit /b 0

:request_ok
curl.exe --silent --show-error --fail --max-time 2 "%~1" >nul 2>nul
exit /b %ERRORLEVEL%

:wait_for_url
set "CHECK_URL=%~1"
set /a "WAIT_REMAINING=%~2"
:wait_loop
call :request_ok "%CHECK_URL%"
if not errorlevel 1 exit /b 0
set /a WAIT_REMAINING-=1
if %WAIT_REMAINING% LEQ 0 exit /b 1
ping -n 2 127.0.0.1 >nul
goto wait_loop

:fail
popd
pause
exit /b 1
