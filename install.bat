@echo off
REM Sovereign -- one-time setup on this PC. Double-click it.
REM Installs the website and the Discord screenshot bot, asks for the live
REM database URL and bot settings, then makes both run hidden in the
REM background: now, and every time you sign in to Windows (restarting by
REM themselves if they crash). Safe to run again: it only asks for what's missing.
cd /d "%~dp0"
title Sovereign installer
call "%~dp0scripts\use-node.bat"

echo.
echo ==============================================
echo   Sovereign -- install
echo ==============================================
echo.

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is missing -- run SovereignSetup.exe, which downloads it.
  pause
  exit /b 1
)
for /f "tokens=1 delims=." %%v in ('node -p "process.versions.node"') do set NODE_MAJOR=%%v
if %NODE_MAJOR% LSS 22 (
  echo Node.js 22 or newer is needed ^(this PC has version %NODE_MAJOR%^). Update it from https://nodejs.org .
  pause
  exit /b 1
)

echo [1/4] Installing the website's packages...
call npm install --no-audit --no-fund
if errorlevel 1 goto :failed
echo.
echo [2/4] Installing the bot's packages...
pushd discord-bot
call npm install --no-audit --no-fund
if errorlevel 1 (
  popd
  goto :failed
)
popd

echo.
echo [3/4] Settings...
node scripts\setup-env.js
if errorlevel 1 (
  echo.
  echo Setup did not finish -- see above. Run it again.
  pause
  exit /b 1
)
findstr /b /c:"DATABASE_URL=postgres" .env >nul 2>nul
if errorlevel 1 (
  echo.
  echo No database URL was saved -- run it again and enter the passphrase.
  pause
  exit /b 1
)

echo.
REM The host PC (bot token set) also gets the public address.
findstr /b /r /c:"DISCORD_TOKEN=." discord-bot\.env >nul 2>nul
if not errorlevel 1 (
  echo [host] Public address https://nc-sovereign.pages.dev -- a browser may open to sign in to Cloudflare...
  node scripts\setup-domain.js
  if errorlevel 1 echo Public address setup failed -- the site still works here. Run: node scripts\setup-domain.js
  echo.
)

echo [4/4] Setting it to run in the background...
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\finish-install.ps1" -Open
if errorlevel 1 (
  echo Could not finish -- start it with start-all.bat instead.
)

echo.
echo ==============================================
echo   Done. Sovereign now runs in the background
echo   ^(no windows^) and starts with Windows by itself.
echo.
echo   Website:  http://localhost:3001  ^(opening now^)
echo   Desktop:  "Sovereign" shortcut opens it
echo   Logs:     logs\website.log, logs\bot.log
echo   Stop:     stop-all.bat     Remove:  uninstall.bat
echo ==============================================
echo.
echo This window closes in 15 seconds.
ping -n 16 127.0.0.1 >nul
exit /b 0

:failed
echo.
echo Installing packages failed -- see the messages above ^(internet connection?^).
pause
exit /b 1
