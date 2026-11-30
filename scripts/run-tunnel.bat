@echo off
REM The public link (scripts\tunnel.js, a Cloudflare quick tunnel) in a
REM self-restarting loop, output to logs\tunnel.log. Started hidden by
REM scripts\start-hidden.vbs on the bot PC only.
cd /d "%~dp0.."
call scripts\use-node.bat
if not exist logs mkdir logs
:run
for %%F in (logs\tunnel.log) do if %%~zF GTR 2000000 move /y logs\tunnel.log logs\tunnel.old.log >nul
node --env-file-if-exists=.env scripts\tunnel.js >> logs\tunnel.log 2>&1
ping -n 61 127.0.0.1 >nul
goto run
