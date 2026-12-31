# Finds (and optionally stops) this checkout's website, Discord bot and
# public link (tunnel).
# Matched by command line and this folder's path, plus whatever listens on
# the website's port (3001), so another app's copies -- e.g. Capital
# Records on port 3000 -- are never touched.
#
#   powershell -File scripts\local-procs.ps1 -Check website   # exit 0 if running
#   powershell -File scripts\local-procs.ps1 -Check bot
#   powershell -File scripts\local-procs.ps1 -Check tunnel
#   powershell -File scripts\local-procs.ps1 -Stop            # stop all three
#   powershell -File scripts\local-procs.ps1 -Stop -Only tunnel   # just one
#   powershell -File scripts\local-procs.ps1 -Started tunnel  # when its loop's
#     program started (Unix ms; 0 = not running), for scripts\host-guard.js
param([string]$Check, [switch]$Stop, [ValidateSet('', 'website', 'bot', 'tunnel')][string]$Only = '', [string]$Started)

$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path.TrimEnd('\')
$cmds = Get-CimInstance Win32_Process -Filter "Name='cmd.exe'"

function Find-Website {
  $port = @(Get-NetTCPConnection -LocalPort 3001 -State Listen -ErrorAction SilentlyContinue | ForEach-Object {
    Get-CimInstance Win32_Process -Filter "ProcessId=$($_.OwningProcess)"
  })
  # The hidden restart loop too, or it would bring the website straight back.
  @($cmds | Where-Object { $_.CommandLine -like "*$root\scripts\run-website.bat*" }) + $port | Where-Object { $_ } | Sort-Object ProcessId -Unique
}
function Find-Bot {
  # The hidden loop (run-bot.bat), or a visible start-bot.bat window.
  @($cmds | Where-Object { $_.CommandLine -like "*$root\discord-bot\start-bot.bat*" -or $_.CommandLine -like "*$root\scripts\run-bot.bat*" })
}

function Find-Tunnel {
  # The hidden loop (run-tunnel.bat) and the cloudflared it started.
  $exe = "$root\tools\cloudflared.exe"
  @($cmds | Where-Object { $_.CommandLine -like "*$root\scripts\run-tunnel.bat*" }) +
    @(Get-CimInstance Win32_Process -Filter "Name='cloudflared.exe'" | Where-Object { $_.ExecutablePath -eq $exe }) | Where-Object { $_ }
}

if ($Check -eq 'website') { if (Find-Website) { exit 0 } else { exit 1 } }
if ($Check -eq 'bot') { if (Find-Bot) { exit 0 } else { exit 1 } }
if ($Check -eq 'tunnel') { if (Find-Tunnel) { exit 0 } else { exit 1 } }

if ($Started -eq 'tunnel') {
  # The node program inside the loop: the loop itself outlives its restarts.
  $loops = @(Find-Tunnel | Where-Object { $_.Name -eq 'cmd.exe' } | ForEach-Object { $_.ProcessId })
  $node = Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $loops -contains $_.ParentProcessId } | Select-Object -First 1
  if ($node) { Write-Output ([DateTimeOffset]$node.CreationDate).ToUnixTimeMilliseconds() } else { Write-Output 0 }
  exit 0
}

if ($Stop) {
  foreach ($pair in @(@('Website', (Find-Website)), @('Bot', (Find-Bot)), @('Public link', (Find-Tunnel)))) {
    $key = @{ 'Website' = 'website'; 'Bot' = 'bot'; 'Public link' = 'tunnel' }[$pair[0]]
    if ($Only -and $Only -ne $key) { continue }
    $name = $pair[0]; $procs = @($pair[1] | Where-Object { $_ })
    if (-not $procs.Count) { Write-Output "$name was not running."; continue }
    foreach ($p in $procs) { & taskkill /pid $p.ProcessId /t /f *> $null }
    Write-Output "$name stopped."
    if ($name -eq 'Bot') {
      # Nothing else shows the bot as offline in Discord now (no Vercel).
      Push-Location (Join-Path $root 'discord-bot')
      & cmd /c "call ..\scripts\use-node.bat && node mark-offline.js" 2>&1 | Write-Output
      Pop-Location
    }
  }
}
