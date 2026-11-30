@echo off
setlocal
set "ASSISTANT_DIR=%~dp0"
set "PYTHON=%ASSISTANT_DIR%.venv\Scripts\python.exe"
set "ASSISTANT_URL=http://127.0.0.1:8765"
set "OLLAMA_API=http://localhost:11434/api/tags"
set "OLLAMA_EXE="
pushd "%ASSISTANT_DIR%" || goto fail

if not exist "%PYTHON%" (
    echo Assistant Python environment not found: "%PYTHON%"
    goto fail
)

call :request_ok "%ASSISTANT_URL%/api/health"
if not errorlevel 1 goto open_browser

netstat -ano | findstr /R /C:":8765 .*LISTENING" >nul
if not errorlevel 1 (
    echo Port 8765 is already in use, but the assistant health endpoint did not respond.
    echo Close the stale process shown below, then launch this file again.
    netstat -ano | findstr /R /C:":8765 .*LISTENING"
    goto fail
)

call :request_ok "%OLLAMA_API%"
if not errorlevel 1 goto start_assistant

for /f "delims=" %%I in ('where.exe ollama.exe 2^>nul') do if not defined OLLAMA_EXE set "OLLAMA_EXE=%%I"
if not defined OLLAMA_EXE if exist "%LOCALAPPDATA%\Programs\Ollama\ollama.exe" set "OLLAMA_EXE=%LOCALAPPDATA%\Programs\Ollama\ollama.exe"
if not defined OLLAMA_EXE if exist "%ProgramFiles%\Ollama\ollama.exe" set "OLLAMA_EXE=%ProgramFiles%\Ollama\ollama.exe"
if not defined OLLAMA_EXE (
    echo Ollama is not responding and ollama.exe was not found.
    goto fail
)

echo Starting local Ollama server...
start "Ollama Local Server" /min "%OLLAMA_EXE%" serve
call :wait_for_url "%OLLAMA_API%" 60
if errorlevel 1 (
    echo Ollama did not respond at http://localhost:11434 within 60 seconds.
    goto fail
)

:start_assistant
echo Starting Automation-Ecosystem Assistant...
start "Automation-Ecosystem Assistant Server" /min "%PYTHON%" server.py
call :wait_for_url "%ASSISTANT_URL%/api/health" 60
if errorlevel 1 (
    echo Assistant did not respond at %ASSISTANT_URL% within 60 seconds.
    goto fail
)

:open_browser
echo Assistant is ready at %ASSISTANT_URL%/
start "" "%ASSISTANT_URL%/"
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
