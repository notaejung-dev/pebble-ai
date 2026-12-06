@echo off
rem Pebble AI server helper (double-click). Runs windows\make-pbw.ps1
chcp 65001 >nul
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0windows\make-pbw.ps1"
echo.
pause
