# Last install step (install.bat and SovereignSetup.exe): stops copies that
# are running, makes the "Sovereign" startup and desktop shortcuts, and
# starts it hidden in the background (scripts\start-hidden.vbs).
#   powershell -File scripts\finish-install.ps1 [-Open]
param([switch]$Open)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path.TrimEnd('\')
$vbs = Join-Path $root 'scripts\start-hidden.vbs'
$icon = Join-Path $root 'assets\sovereign.ico'

# Stop copies started the old way (or with old settings), then hand over.
& powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $root 'scripts\local-procs.ps1') -Stop | Out-Null
Remove-Item (Join-Path ([Environment]::GetFolderPath('Startup')) 'Sovereign bot.lnk') -ErrorAction SilentlyContinue

$ws = New-Object -ComObject WScript.Shell
$s = $ws.CreateShortcut((Join-Path ([Environment]::GetFolderPath('Startup')) 'Sovereign.lnk'))
$s.TargetPath = 'wscript.exe'; $s.Arguments = '"' + $vbs + '"'; $s.WorkingDirectory = $root; $s.IconLocation = $icon + ',0'
$s.Save()
$d = $ws.CreateShortcut((Join-Path ([Environment]::GetFolderPath('Desktop')) 'Sovereign.lnk'))
$d.TargetPath = 'wscript.exe'; $d.Arguments = '"' + $vbs + '" open'; $d.WorkingDirectory = $root; $d.IconLocation = $icon + ',0'
$d.Description = 'Open Sovereign (starts it if needed)'
$d.Save()
Write-Output 'Shortcuts: Startup and Desktop "Sovereign".'

$arg = '"' + $vbs + '"'
if ($Open) { $arg += ' open' }
Start-Process wscript.exe -ArgumentList $arg -WorkingDirectory $root
Write-Output 'Started in the background.'
