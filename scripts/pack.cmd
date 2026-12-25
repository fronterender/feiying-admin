@echo off
chcp 65001 >nul
setlocal
rem Wrapper for pack.ps1 - bypasses PowerShell execution policy.
rem   scripts\pack.cmd                    all modules
rem   scripts\pack.cmd light              light module only
rem   scripts\pack.cmd liman_alarm        Liman alarm module only
rem   scripts\pack.cmd lmbus              LMBUS module only
rem   scripts\pack.cmd light -Single      single exe (frontend embedded)
set "PS1=%~dp0pack.ps1"
if not exist "%PS1%" (
  echo Cannot find pack.ps1: %PS1%
  pause
  exit /b 1
)
powershell -NoProfile -ExecutionPolicy Bypass -File "%PS1%" %*
set "CODE=%ERRORLEVEL%"
if not "%CODE%"=="0" pause
endlocal & exit /b %CODE%
