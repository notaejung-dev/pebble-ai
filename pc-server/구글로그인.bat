@echo off
rem Pebble AI server helper (double-click). Runs windows\google-login.ps1
chcp 65001 >nul
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0windows\google-login.ps1"
echo.
pause
