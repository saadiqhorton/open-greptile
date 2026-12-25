<#
.SYNOPSIS
  Screenshot a window, the screen, or a region on Windows for a PR's Before/After table.

.DESCRIPTION
  Uses System.Drawing CopyFromScreen with per-monitor DPI awareness, so the PNG matches
  real pixels on scaled displays. No modules or installs needed (Windows PowerShell 5.1 or pwsh 7).

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File capture.ps1 -Mode window -Title "Notepad" -Out .pr-assets\fix-x\before-1.png
.EXAMPLE
  pwsh -File capture.ps1 -Mode window -Active -Out after-1.png
.EXAMPLE
  pwsh -File capture.ps1 -Mode region -Region "100,100,800,600" -Out before-2.png
.EXAMPLE
  pwsh -File capture.ps1 -Mode screen -Out screen.png
#>
[CmdletBinding()]
param(
  [ValidateSet('window', 'screen', 'region')] [string] $Mode = 'window',
  [string] $Title,                 # part of the window title (case-insensitive)
  [string] $ProcessName,           # e.g. "notepad", "WindowsTerminal"
  [switch] $Active,                # the foreground window
  [string] $Region,                # "X,Y,W,H" for -Mode region
  [int]    $DelayMs = 300,         # time for the window to repaint after it is brought forward
  [Parameter(Mandatory = $true)] [string] $Out
)

$ErrorActionPreference = 'Stop'
if (-not ($IsWindows -or $env:OS -eq 'Windows_NT')) { throw 'capture.ps1 runs on Windows only. On Linux/macOS use capture.sh.' }

Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class PrCapNative {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr h, int attr, out RECT r, int size);
}
'@
[void][PrCapNative]::SetProcessDPIAware()

function Get-TargetWindow {
  if ($Active) { return [PrCapNative]::GetForegroundWindow() }
  $procs = Get-Process | Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero }
  if ($ProcessName) { $procs = $procs | Where-Object { $_.ProcessName -like "*$ProcessName*" } }
  if ($Title) { $procs = $procs | Where-Object { $_.MainWindowTitle -like "*$Title*" } }
  if (-not $ProcessName -and -not $Title) { throw 'Pass -Title, -ProcessName or -Active.' }
  $p = $procs | Select-Object -First 1
  if (-not $p) { throw "No window matched (Title='$Title' ProcessName='$ProcessName'). Get-Process | ? MainWindowTitle | select ProcessName,MainWindowTitle lists them." }
  return $p.MainWindowHandle
}

function Get-WindowBounds([IntPtr] $h) {
  if ([PrCapNative]::IsIconic($h)) { [void][PrCapNative]::ShowWindow($h, 9) }   # SW_RESTORE
  [void][PrCapNative]::SetForegroundWindow($h)
  Start-Sleep -Milliseconds $DelayMs
  $r = New-Object PrCapNative+RECT
  # DWMWA_EXTENDED_FRAME_BOUNDS (9) excludes the invisible resize border on Windows 10/11
  if ([PrCapNative]::DwmGetWindowAttribute($h, 9, [ref] $r, [Runtime.InteropServices.Marshal]::SizeOf($r)) -ne 0) {
    [void][PrCapNative]::GetWindowRect($h, [ref] $r)
  }
  return [Drawing.Rectangle]::FromLTRB($r.Left, $r.Top, $r.Right, $r.Bottom)
}

switch ($Mode) {
  'window' { $rect = Get-WindowBounds (Get-TargetWindow) }
  'screen' { $rect = [Windows.Forms.SystemInformation]::VirtualScreen }
  'region' {
    if (-not $Region) { throw '-Mode region needs -Region "X,Y,W,H".' }
    $v = $Region.Split(',') | ForEach-Object { [int]$_.Trim() }
    if ($v.Count -ne 4) { throw '-Region must be "X,Y,W,H".' }
    $rect = New-Object Drawing.Rectangle($v[0], $v[1], $v[2], $v[3])
  }
}
if ($rect.Width -le 0 -or $rect.Height -le 0) { throw "Empty capture area: $rect" }

$dir = Split-Path -Parent $Out
if ($dir -and -not (Test-Path $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
$bmp = New-Object Drawing.Bitmap($rect.Width, $rect.Height)
$g = [Drawing.Graphics]::FromImage($bmp)
try {
  $g.CopyFromScreen($rect.Location, [Drawing.Point]::Empty, $rect.Size)
  $full = [IO.Path]::GetFullPath($Out)
  $bmp.Save($full, [Drawing.Imaging.ImageFormat]::Png)
  Write-Output $full
} finally { $g.Dispose(); $bmp.Dispose() }
