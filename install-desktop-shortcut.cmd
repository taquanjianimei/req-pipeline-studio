@echo off
setlocal
rem Req Pipeline Studio desktop shortcut installer: prefer pwsh, fall back to Windows PowerShell.

where pwsh >nul 2>&1
if errorlevel 1 goto use_windows_powershell

pwsh -NoProfile -ExecutionPolicy Bypass -File "%~dp0install-desktop-shortcut.ps1" %*
set "exitCode=%errorlevel%"
goto finish

:use_windows_powershell
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install-desktop-shortcut.ps1" %*
set "exitCode=%errorlevel%"

:finish
if not "%exitCode%"=="0" (
    echo.
    echo [Req Pipeline Studio] Failed to create the desktop shortcut with exit code %exitCode%.
    echo See the error output above and retry.
    timeout /t 8 /nobreak >nul 2>&1
)
exit /b %exitCode%
