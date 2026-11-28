@echo off
REM The Discord bot, kept running and up to date by scripts\supervise.js;
REM output to logs\bot.log. Started hidden by scripts\start-hidden.vbs.
REM Kept tiny on purpose: an update can rewrite this file while it runs.
cd /d "%~dp0.."
call scripts\use-node.bat
if not exist logs mkdir logs
:run
for %%F in (logs\bot.log) do if %%~zF GTR 5000000 move /y logs\bot.log logs\bot.old.log >nul
node scripts\supervise.js bot >> logs\bot.log 2>&1
ping -n 6 127.0.0.1 >nul
goto run
