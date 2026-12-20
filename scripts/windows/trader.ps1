# Runs the trader on Windows without Docker. Started at sign-in by the task that install-startup.ps1 creates.
#  - starts dist/main.js and starts it again 10 seconds after it ends
#  - makes Windows warn before a shutdown, restart or sign-out ("Shut down anyway" still works)
#  - opens the Upstox login once after start-up, only if the saved session is missing or expired
# Ending this script ends the trader with it (job object), so stopping the task is enough.
$ErrorActionPreference = 'Stop'
$repo = Split-Path (Split-Path $PSScriptRoot)
Set-Location $repo
$node = "$env:ProgramFiles\nodejs\node.exe"
if (-not (Test-Path $node)) { $node = (Get-Command node.exe).Source }
$port = 4300
if (Test-Path '.env') { foreach ($line in Get-Content '.env') { if ($line -match '^\s*PORT\s*=\s*(\d+)') { $port = [int]$Matches[1] } } }
$base = "http://localhost:$port"
New-Item -ItemType Directory -Force 'data\logs' | Out-Null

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
  public ShutdownGuard(string title, string reason) {
    this.reason = reason; Text = title; ShowInTaskbar = false; FormBorderStyle = FormBorderStyle.None; Opacity = 0;
    StartPosition = FormStartPosition.Manual; Location = new Point(-32000, -32000); Size = new Size(1, 1);
    SetProcessShutdownParameters(0x3FF, 0); // asked before the trader itself is told to end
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
$script:loginHandled = $false

function Start-Trader {
  $script:trader = Start-Process -FilePath $node -ArgumentList 'dist/main.js' -WorkingDirectory $repo -WindowStyle Hidden -RedirectStandardError 'data\logs\launcher-error.log' -PassThru
  [KillWithParent]::Add($script:trader)
}
function Test-Online {
  $client = New-Object Net.Sockets.TcpClient
  try { return $client.ConnectAsync('api.upstox.com', 443).Wait(2000) } catch { return $false } finally { $client.Close() }
}
# Waits for the trader and the internet, then asks for the login (with OTP) only when it is needed.
function Open-LoginIfNeeded {
  $page = "$base/api/auth/login"
  try { if ((Invoke-RestMethod -TimeoutSec 3 "$base/api/status").authenticated) { $script:loginHandled = $true; return } }
  catch {
    # With DASHBOARD_PASSWORD the state is not readable from here: show the dashboard instead.
    if ($_.Exception.Response -and [int]$_.Exception.Response.StatusCode -eq 401) { $page = $base } else { return }
  }
  if (-not (Test-Online)) { return }
  $script:loginHandled = $true
  Start-Process $page
}

$guard = New-Object ShutdownGuard 'Upstox Algo Trader', 'The algo trader is running. If you shut down, trading stops until this PC is on and you have signed in again.'
$timer = New-Object Windows.Forms.Timer
$timer.Interval = 2000
$timer.add_Tick({
  try {
    if ($script:trader -and $script:trader.HasExited) { $script:trader = $null; $script:startAt = (Get-Date).AddSeconds(10) }
    if (-not $script:trader) { if ((Get-Date) -ge $script:startAt) { Start-Trader }; return }
    if (-not $script:loginHandled) { Open-LoginIfNeeded }
  } catch { "$(Get-Date -Format s) $_" | Out-File 'data\logs\launcher.log' -Append -Encoding utf8 }
})
$timer.Start()
[Windows.Forms.Application]::Run($guard)
