@echo off
REM Puts the Node.js that SovereignSetup.exe downloaded (the node\ folder
REM next to scripts\) first on PATH, so nothing has to be installed on the PC.
if exist "%~dp0..\node\node.exe" set "PATH=%~dp0..\node;%PATH%"
