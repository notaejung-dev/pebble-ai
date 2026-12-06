@echo off
rem Pebble AI server helper (double-click). Runs windows\install.ps1
chcp 65001 >nul
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0windows\install.ps1"
echo.
pause
