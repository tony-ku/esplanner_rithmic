@echo off
setlocal
cd /d "%~dp0"

where npm.cmd >nul 2>nul
if errorlevel 1 (
  echo Node.js / npm was not found on PATH. Install Node.js 20 or newer first.
  exit /b 1
)

if not exist node_modules (
  echo Installing dependencies...
  call npm.cmd install --no-audit --no-fund
  if errorlevel 1 exit /b 1
)

echo Building...
call npm.cmd run build
if errorlevel 1 exit /b 1

echo Starting Rithmic Live Chart. Open http://127.0.0.1:3000 in your browser.
call npm.cmd start
