# OFMP startup diagnosis (ASCII only).
# Runs this package's OFMP.exe and the original package for comparison, and
# writes everything to ofmp-diagnose.txt next to this script.

$ErrorActionPreference = 'Continue'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$log  = Join-Path $here 'ofmp-diagnose.txt'
$mine = Join-Path $here 'OFMP.exe'
$orig = 'C:\Users\BlueDream\Desktop\OFMP-win32-x64\OFMP.exe'

Remove-Item $log -ErrorAction SilentlyContinue
function Log([string]$text) {
  $line = "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')  $text"
  Add-Content -Path $log -Value $line -Encoding UTF8
  Write-Host $line
}

Log "=== OFMP startup diagnosis ==="
Log "folder      : $here"
Log "os          : $([Environment]::OSVersion.VersionString)"
Log "64-bit os   : $([Environment]::Is64BitOperatingSystem)"
Log "ps version  : $($PSVersionTable.PSVersion)"
Log "ELECTRON_RUN_AS_NODE = $([Environment]::GetEnvironmentVariable('ELECTRON_RUN_AS_NODE'))"

Log ""
Log "--- files ---"
Log "OFMP.exe                          : $(Test-Path $mine)"
Log "resources\app\package.json        : $(Test-Path (Join-Path $here 'resources\app\package.json'))"
Log "resources\app\electron\main.cjs   : $(Test-Path (Join-Path $here 'resources\app\electron\main.cjs'))"
Log "resources\app\index.html          : $(Test-Path (Join-Path $here 'resources\app\index.html'))"
Log "resources\app\src\app.js          : $(Test-Path (Join-Path $here 'resources\app\src\app.js'))"
Log "file count in folder              : $((Get-ChildItem $here -Recurse -File -ErrorAction SilentlyContinue).Count)"
if (Test-Path $mine) {
  $item = Get-Item $mine
  Log "exe size                          : $([math]::Round($item.Length/1MB,1)) MB"
  Log "exe file version                  : $($item.VersionInfo.FileVersion)"
  $zones = Get-Item $mine -Stream Zone.Identifier -ErrorAction SilentlyContinue
  Log "marked as downloaded              : $($null -ne $zones)"
}

Log ""
Log "--- defender ---"
try {
  $threats = Get-MpThreatDetection -ErrorAction Stop | Select-Object -First 5
  if ($threats) {
    foreach ($t in $threats) { Log "threat: $($t.ThreatID) $($t.Resources)" }
  } else { Log "no threat detections" }
} catch {
  Log "cannot query defender: $($_.Exception.Message)"
}
try {
  $prefs = Get-MpPreference -ErrorAction Stop
  Log "defender realtime protection disabled: $($prefs.DisableRealtimeMonitoring)"
} catch { Log "cannot query defender preferences: $($_.Exception.Message)" }

function Try-Run([string]$label, [string]$exe) {
  Log ""
  Log "--- launching $label ---"
  Log "path: $exe"
  if (-not (Test-Path $exe)) { Log "SKIP: file not found"; return }
  $out = Join-Path $env:TEMP "ofmp-run-$([guid]::NewGuid().ToString('N')).out"
  $err = Join-Path $env:TEMP "ofmp-run-$([guid]::NewGuid().ToString('N')).err"
  $proc = $null
  try {
    $proc = Start-Process -FilePath $exe -ArgumentList '--enable-logging' -PassThru `
      -RedirectStandardOutput $out -RedirectStandardError $err -ErrorAction Stop
  } catch {
    Log "Start-Process failed: $($_.Exception.Message)"
    return
  }
  Start-Sleep -Seconds 12
  if ($proc.HasExited) {
    $code = $proc.ExitCode
    Log "exited, code = $code (0x$('{0:X8}' -f ($code -band 0xFFFFFFFF)))"
  } else {
    $live = Get-Process -Id $proc.Id -ErrorAction SilentlyContinue
    Log "STILL RUNNING: pid $($proc.Id), memory $([math]::Round($live.WorkingSet64/1MB)) MB, title '$($live.MainWindowTitle)'"
    $children = @(Get-CimInstance Win32_Process -Filter "ParentProcessId=$($proc.Id)" -ErrorAction SilentlyContinue).Count
    Log "child processes: $children"
    Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
    Log "closed by the diagnostic"
  }
  foreach ($file in @($out, $err)) {
    if (Test-Path $file) {
      Log "output of $(Split-Path $file -Leaf):"
      Get-Content $file -ErrorAction SilentlyContinue | Select-Object -Last 30 | ForEach-Object { Log "  $_" }
      Remove-Item $file -ErrorAction SilentlyContinue
    }
  }
}

Try-Run 'THIS PACKAGE (new build)' $mine
Try-Run 'ORIGINAL PACKAGE (reference)' $orig

Log ""
Log "--- application event log ---"
$events = Get-WinEvent -LogName Application -MaxEvents 60 -ErrorAction SilentlyContinue |
  Where-Object { $_.Message -match 'OFMP|electron' } | Select-Object -First 5
if ($events) {
  foreach ($e in $events) { Log "[$($e.TimeCreated)] $($e.ProviderName) id=$($e.Id): $((($e.Message -split "`n")[0..2]) -join ' | ')" }
} else { Log "no OFMP/electron events" }

Log ""
Log "done. log file: $log"
notepad $log
