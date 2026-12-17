@echo off
setlocal
chcp 65001 >nul
pushd "%~dp0" || (
  echo Cannot access the launcher folder.
  pause
  exit /b 1
)
for %%F in (dual.js ark.js shared-bank.js course-helper.user.js package.json package-lock.json) do (
  if not exist "%%F" (
    echo 缺少 %%F。请先将整个 ZIP 解压到同一文件夹，再运行 start-dual.cmd。
    pause
    exit /b 1
  )
)
if exist "%ProgramFiles%\nodejs\node.exe" set "PATH=%ProgramFiles%\nodejs;%PATH%"
where node >nul 2>&1
if errorlevel 1 (
  echo Please install Node.js 20 or newer, then try again.
  pause
  exit /b 1
)
node -e "process.exit(Number(process.versions.node.split('.')[0]) >= 20 ? 0 : 1)"
if errorlevel 1 (
  echo 请安装 Node.js 20 或更高版本。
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
if errorlevel 1 (
  pause
  popd
  exit /b 1
)
popd
