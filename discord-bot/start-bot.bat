@echo off
REM Runs the Sovereign Discord bot in this window, kept running and up to date
REM by scripts\supervise.js. Normally the bot runs hidden instead (install.bat,
REM output in logs\bot.log) -- stop that one first with stop-all.bat.
cd /d "%~dp0"
title Sovereign bot
call "%~dp0..\scripts\use-node.bat"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is missing -- run SovereignSetup.exe, which downloads it.
  pause
  exit /b 1
)
if not exist ".env" (
  echo Missing discord-bot\.env -- run install.bat. See README.md.
  pause
  exit /b 1
)

:run
node ..\scripts\supervise.js bot
ping -n 6 127.0.0.1 >nul
goto run
