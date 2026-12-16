@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>&1
if errorlevel 1 (
  echo Please install Node.js 20 or newer, then try again.
  pause
  exit /b 1
)
if not exist "node_modules\playwright-core\package.json" (
  call npm ci --ignore-scripts --no-audit --no-fund
  if errorlevel 1 (
    echo Failed to install playwright-core. Check npm and your connection.
    pause
    exit /b 1
  )
)
node dual.js
if errorlevel 1 pause
