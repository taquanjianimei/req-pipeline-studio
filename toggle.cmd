@echo off
setlocal
rem Req Pipeline Studio one-click launcher: prefer pwsh, fall back to powershell.
where pwsh >nul 2>&1
if errorlevel 1 goto use_windows_powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File "%~dp0toggle.ps1" %*
exit /b %errorlevel%

:use_windows_powershell
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0toggle.ps1" %*
exit /b %errorlevel%
