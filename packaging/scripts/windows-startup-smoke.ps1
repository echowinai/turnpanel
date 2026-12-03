# Exercise the installed resources, including paths containing spaces and non-ASCII characters.
param([Parameter(Mandatory=$true)][string]$Installer)
$ErrorActionPreference = 'Stop'
$installDir = Join-Path $env:RUNNER_TEMP 'TurnPanel smoke café'
# Exercise the actual shell defaults. Neither a data override nor a key override may hide setup bugs.
Remove-Item Env:TURNPANEL_DATA_DIR -ErrorAction SilentlyContinue
Remove-Item Env:TURNPANEL_SECRET_KEY_FILE -ErrorAction SilentlyContinue
[Environment]::SetEnvironmentVariable('TURNPANEL_SECRET_KEY_FILE', $null, 'User')
$configDir = Join-Path $env:APPDATA 'com.turnpanel.desktop'
$agentsRoot = Join-Path $env:USERPROFILE '.turnpanel'
$logFile = Join-Path $env:LOCALAPPDATA 'com.turnpanel.desktop\logs\server.log'
if ((Test-Path $configDir) -or (Test-Path $agentsRoot)) { throw 'Smoke test requires a clean runner profile' }
$setup = Start-Process -FilePath $Installer -ArgumentList @('/S', "/D=$installDir") -PassThru -Wait
if ($setup.ExitCode -ne 0) { throw "Installer failed: $($setup.ExitCode)" }
$exe = Join-Path $installDir 'turnpanel-desktop.exe'
Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class TauriWindows {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  /// The process's windows of the "Tauri Window" class: the app's own, never Tao's event target or an IME window.
  public static List<IntPtr> Of(uint pid) {
    var list = new List<IntPtr>();
    EnumWindows((h, l) => {
      uint p; GetWindowThreadProcessId(h, out p);
      if (p != pid) return true;
      var c = new StringBuilder(256); GetClassName(h, c, 256);
      if (c.ToString() == "Tauri Window") list.Add(h);
      return true;
    }, IntPtr.Zero);
    return list;
  }
}
"@
function Close-TauriWindow([int]$targetPid) {
  $windows = [TauriWindows]::Of([uint32]$targetPid)
  if ($windows.Count -eq 0) { return $false }
  foreach ($h in $windows) { [TauriWindows]::PostMessage($h, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null }
  return $true
}
function Start-And-Stop {
  $app = Start-Process -FilePath $exe -PassThru
  try {
    $ready = $false
    for ($i = 0; $i -lt 90; $i++) {
      if ($app.HasExited) { throw "Shell exited during startup: $($app.ExitCode)" }
      try {
        $health = Invoke-WebRequest -Uri 'http://127.0.0.1:7337/api/v1/health' -TimeoutSec 2
        if ($health.StatusCode -eq 200) { $ready = $true; break }
      } catch { Start-Sleep -Seconds 1 }
    }
    if (!$ready) { throw 'Installed desktop server did not become healthy' }
    $keyFile = Join-Path $configDir 'keys\secret.key'
    $dataDir = Join-Path $configDir 'data'
    if (!(Test-Path $keyFile) -or !(Test-Path (Join-Path $dataDir 'cluster.db'))) { throw 'Shell did not provision its own key and data' }
    $output = Get-Content -Raw -LiteralPath $logFile
    foreach ($expected in @("TURNPANEL_DATA_DIR=$dataDir", "TURNPANEL_SECRET_KEY_FILE=$keyFile", 'TURNPANEL_VARIANT=personal')) {
      if (!$output.Contains($expected)) { throw "Missing server environment: $expected" }
    }
    $acl = Get-Acl -LiteralPath $keyFile
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    foreach ($rule in $acl.Access) {
      if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value -ne $sid) {
        throw 'Secret key is accessible to another account'
      }
    }
    # Close the app's window itself. .NET's MainWindowHandle can pick Tao's hidden thread event target instead, and
    # WM_CLOSE there kills the event loop while the window stays open: a zombie that keeps the server running.
    if (!(Close-TauriWindow $app.Id)) { throw 'Could not close the splash or main window' }
    if (!$app.WaitForExit(15000)) { throw 'Shell did not quit after its last window closed' }
    Start-Sleep -Seconds 2
    $orphans = Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -like "$installDir\*" }
    if ($orphans) { throw "Orphaned installed processes: $($orphans.ProcessId -join ', ')" }
    $listener = Get-NetTCPConnection -LocalPort 7337 -State Listen -ErrorAction SilentlyContinue
    if ($listener) { throw 'Server port is still held after quit' }
  } finally {
    if (!$app.HasExited) { taskkill /PID $app.Id /T /F | Out-Null }
  }
}
Start-And-Stop
$keyBeforeUpgrade = Get-Content -Raw (Join-Path $configDir 'keys\secret.key')
# Install over an existing installation and reopen the same organization and shell-managed key.
$setup = Start-Process -FilePath $Installer -ArgumentList @('/S', "/D=$installDir") -PassThru -Wait
if ($setup.ExitCode -ne 0) { throw "Upgrade install failed: $($setup.ExitCode)" }
Start-And-Stop

if ((Get-Content -Raw (Join-Path $configDir 'keys\secret.key')) -ne $keyBeforeUpgrade) { throw 'Upgrade changed the secret key' }
# Keep the first scenario's state for diagnostics, then exercise a separate first launch with agents leftovers.
Move-Item -LiteralPath $configDir -Destination (Join-Path $env:RUNNER_TEMP 'clean-shell-config')
New-Item -ItemType Directory -Path (Join-Path $agentsRoot 'agents') -Force | Out-Null
$marker = Join-Path $agentsRoot 'agents\smoke-marker.txt'
Set-Content -LiteralPath $marker -Value 'fictional v1 agents leftovers'
Start-And-Stop
if ((Get-Content -Raw -LiteralPath $marker).Trim() -ne 'fictional v1 agents leftovers') { throw 'Agents leftovers were modified' }
Write-Host 'PASS: clean install, upgrade key continuity, v1 agents leftovers, explicit child environment, private key ACL and shutdown'
