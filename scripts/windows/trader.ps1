# Runs the trader on Windows without Docker. Started at sign-in by the task that install-startup.ps1 creates.
#  - starts dist/main.js and starts it again 10 seconds after it ends
#  - makes Windows warn before a shutdown, restart or sign-out ("Shut down anyway" still works)
#  - opens the Upstox login when there is no valid session: after start-up, when it expires (daily 03:30 IST),
#    and again at 08:30 IST on weekdays if nobody has signed in by then
# Ending this script ends the trader with it (job object). It ends by itself when the process that started it ends,
# so stopping the task is enough, and a second copy exits at once.
# Starts and stops are written to data\logs\launcher.log.
$ErrorActionPreference = 'Stop'
$repo = Split-Path (Split-Path $PSScriptRoot)
Set-Location $repo
$node = "$env:ProgramFiles\nodejs\node.exe"
if (-not (Test-Path $node)) { $node = (Get-Command node.exe).Source }
$port = 4300
if (Test-Path '.env') { foreach ($line in Get-Content '.env') { if ($line -match '^\s*PORT\s*=\s*(\d+)') { $port = [int]$Matches[1] } } }
$base = "http://localhost:$port"
New-Item -ItemType Directory -Force 'data\logs' | Out-Null
$single = New-Object Threading.Mutex($false, 'Local\UpstoxAlgoTraderLauncher')
try { $first = $single.WaitOne(0) } catch [Threading.AbandonedMutexException] { $first = $true }
if (-not $first) { "$(Get-Date -Format s) another launcher is already running; pid $PID exits" | Out-File 'data\logs\launcher.log' -Append -Encoding utf8; exit }
$parentId = (Get-CimInstance Win32_Process -Filter "ProcessId=$PID").ParentProcessId
$script:parent = Get-Process -Id $parentId -ErrorAction SilentlyContinue

Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type -ReferencedAssemblies System.Windows.Forms, System.Drawing -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Windows.Forms;

/// Windows shows the reason only for a visible top-level window: this one is transparent and off-screen.
public class ShutdownGuard : Form {
  const int WM_QUERYENDSESSION = 0x11;
  const long ENDSESSION_CRITICAL = 0x40000000;
  readonly string reason;
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool ShutdownBlockReasonCreate(IntPtr window, string reason);
  [DllImport("kernel32.dll")] static extern bool SetProcessShutdownParameters(uint level, uint flags);
  [DllImport("kernel32.dll")] static extern bool SetConsoleCtrlHandler(IntPtr handler, bool add);
  public ShutdownGuard(string title, string reason) {
    this.reason = reason; Text = title; ShowInTaskbar = false; FormBorderStyle = FormBorderStyle.None; Opacity = 0;
    StartPosition = FormStartPosition.Manual; Location = new Point(-32000, -32000); Size = new Size(1, 1);
    SetProcessShutdownParameters(0x3FF, 0); // asked before the trader itself is told to end
    SetConsoleCtrlHandler(IntPtr.Zero, true); // a stray Ctrl+C on the hidden console must not end it
  }
  protected override bool ShowWithoutActivation { get { return true; } }
  protected override CreateParams CreateParams { get { var p = base.CreateParams; p.ExStyle |= 0x80; return p; } } // not in Alt+Tab
  protected override void OnHandleCreated(EventArgs e) { base.OnHandleCreated(e); ShutdownBlockReasonCreate(Handle, reason); }
  protected override void WndProc(ref Message m) {
    if (m.Msg == WM_QUERYENDSESSION && (m.LParam.ToInt64() & ENDSESSION_CRITICAL) == 0) { m.Result = IntPtr.Zero; return; }
    base.WndProc(ref m);
  }
}

/// Processes added here are ended by Windows when this process ends, however it ends.
public static class KillWithParent {
  [StructLayout(LayoutKind.Sequential)] struct Basic { public long a, b; public uint Flags; public UIntPtr c, d; public uint e; public UIntPtr f; public uint g, h; }
  [StructLayout(LayoutKind.Sequential)] struct Io { public ulong a, b, c, d, e, f; }
  [StructLayout(LayoutKind.Sequential)] struct Extended { public Basic Limits; public Io Counters; public UIntPtr a, b, c, d; }
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr CreateJobObject(IntPtr security, string name);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int kind, ref Extended info, int size);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  static IntPtr job;
  public static void Add(Process process) {
    if (job == IntPtr.Zero) {
      IntPtr created = CreateJobObject(IntPtr.Zero, null); if (created == IntPtr.Zero) throw new Win32Exception();
      var info = new Extended(); info.Limits.Flags = 0x2000;
      if (!SetInformationJobObject(created, 9, ref info, Marshal.SizeOf(typeof(Extended)))) throw new Win32Exception();
      job = created;
    }
    if (!AssignProcessToJobObject(job, process.Handle)) throw new Win32Exception();
  }
}
'@

$script:trader = $null
$script:startAt = Get-Date
$script:askedIn = $null
$script:nextLoginCheck = Get-Date

function Write-LauncherLog([string]$text) { "$(Get-Date -Format s) $text" | Out-File 'data\logs\launcher.log' -Append -Encoding utf8 }
function Start-Trader {
  $script:trader = Start-Process -FilePath $node -ArgumentList 'dist/main.js' -WorkingDirectory $repo -WindowStyle Hidden -RedirectStandardError 'data\logs\launcher-error.log' -PassThru
  [KillWithParent]::Add($script:trader)
  Write-LauncherLog "trader started, pid $($script:trader.Id)"
}
function Test-Online {
  $client = New-Object Net.Sockets.TcpClient
  try { return $client.ConnectAsync('api.upstox.com', 443).Wait(2000) } catch { return $false } finally { $client.Close() }
}
# The login is asked for once per slot. Slots start at 03:30 IST, and on weekdays also at 08:30 IST.
function Get-LoginSlot([datetime]$utc) {
  $ist = $utc.AddMinutes(330); $day = $ist.Date
  if ($ist -ge $day.AddMinutes(510) -and $ist.DayOfWeek -notin 'Saturday', 'Sunday') { return $day.AddMinutes(510) }
  if ($ist -ge $day.AddMinutes(210)) { return $day.AddMinutes(210) }
  return $day
}
# Waits for the trader and the internet, then opens the login (with OTP) only when it is needed.
function Open-LoginIfNeeded {
  $page = "$base/api/auth/login"
  try { if ((Invoke-RestMethod -TimeoutSec 3 "$base/api/status").authenticated) { $script:askedIn = $null; $script:nextLoginCheck = (Get-Date).AddSeconds(60); return } }
  catch {
    if (-not ($_.Exception.Response -and [int]$_.Exception.Response.StatusCode -eq 401)) { return }
    # With DASHBOARD_PASSWORD the session is not readable from here: show the dashboard once after start-up.
    if ($script:askedIn) { $script:nextLoginCheck = (Get-Date).AddSeconds(60); return }
    $page = $base
  }
  $slot = Get-LoginSlot ([datetime]::UtcNow)
  if ($script:askedIn -ne $slot) {
    if (-not (Test-Online)) { return }
    $script:askedIn = $slot
    Start-Process $page
  }
  $script:nextLoginCheck = (Get-Date).AddSeconds(60)
}
$guard = New-Object ShutdownGuard 'Upstox Algo Trader', 'The algo trader is running. If you shut down, trading stops until this PC is on and you have signed in again.'
$timer = New-Object Windows.Forms.Timer
$timer.Interval = 2000
$timer.add_Tick({
  try {
    if ($script:parent -and $script:parent.HasExited) { Write-LauncherLog 'the task that started this launcher has ended'; $timer.Stop(); [Windows.Forms.Application]::Exit(); return }
    if ($script:trader -and $script:trader.HasExited) { Write-LauncherLog "trader ended with exit code $($script:trader.ExitCode), starting again in 10 s"; $script:trader = $null; $script:startAt = (Get-Date).AddSeconds(10) }
    if (-not $script:trader) { if ((Get-Date) -ge $script:startAt) { Start-Trader }; return }
    if ((Get-Date) -ge $script:nextLoginCheck) { Open-LoginIfNeeded }
  } catch { Write-LauncherLog "error: $_" }
})
Write-LauncherLog "launcher started, pid $PID"
$timer.Start()
try { [Windows.Forms.Application]::Run($guard) } finally { Write-LauncherLog 'launcher ending' }
