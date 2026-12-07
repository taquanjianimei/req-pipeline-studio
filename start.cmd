@echo off
setlocal
rem Req Pipeline Studio startup entry: prefer pwsh, fall back to Windows PowerShell.

where pwsh >nul 2>&1
if errorlevel 1 goto use_windows_powershell

pwsh -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" %*
set "exitCode=%errorlevel%"
goto finish

:use_windows_powershell
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" %*
set "exitCode=%errorlevel%"

:finish
if not "%exitCode%"=="0" (
    echo.
    echo [Req Pipeline Studio] Startup failed with exit code %exitCode%.
    echo See the error output above and the launcher log: .panel-launcher-^<port^>.log
    echo If the port is occupied, use netstat -ano to find the owning process.
    timeout /t 8 /nobreak >nul 2>&1
)
exit /b %exitCode%
