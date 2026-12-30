@echo off
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0get-engine.ps1"
if errorlevel 1 (
  echo.
  pause
  exit /b 1
)
start "" "node_modules\electron\dist\electron.exe" .
