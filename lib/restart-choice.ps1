param([int] $DesktopProcessId)
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
$choice = [Console]::In.ReadToEnd() | ConvertFrom-Json
$desktop = [Diagnostics.Process]::GetProcessById($DesktopProcessId)
if (![Environment]::UserInteractive -or $desktop.SessionId -ne [Diagnostics.Process]::GetCurrentProcess().SessionId) { return }

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -ReferencedAssemblies System.Windows.Forms -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Windows.Forms;
public sealed class TelecomWindowOwner : IWin32Window {
    public IntPtr Handle { get; private set; }
    public TelecomWindowOwner(IntPtr handle) { Handle = handle; }
    [DllImport("user32.dll")] private static extern bool ShowWindow(IntPtr window, int command);
    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr window);
    public static void Present(IntPtr window) {
        // The launcher hides PowerShell's console. Windows can apply that
        // initial SW_HIDE to the first Form show as well.
        ShowWindow(window, 5);
        SetForegroundWindow(window);
    }
}
'@
[Windows.Forms.Application]::EnableVisualStyles()
$form = [Windows.Forms.Form]::new()
$timer = [Windows.Forms.Timer]::new()
try {
    $form.Text = $choice.title
    $form.Font = [Drawing.SystemFonts]::MessageBoxFont
    $form.AutoScaleMode = 'Dpi'
    $form.ClientSize = [Drawing.Size]::new(520, 260)
    $form.FormBorderStyle = 'FixedDialog'
    $form.StartPosition = 'CenterParent'
    $form.MaximizeBox = $false
    $form.MinimizeBox = $false
    $form.ShowInTaskbar = $true
    $heading = [Windows.Forms.Label]::new()
    $heading.SetBounds(18, 16, 484, 24)
    $heading.Text = $choice.question
    $explanation = [Windows.Forms.Label]::new()
    $explanation.SetBounds(18, 46, 484, 36)
    $explanation.Text = $choice.detail
    $list = [Windows.Forms.ListBox]::new()
    $list.SetBounds(18, 84, 484, 108)
    $list.HorizontalScrollbar = $true
    foreach ($peer in $choice.peers) { $null = $list.Items.Add($peer) }
    $stay = [Windows.Forms.Button]::new()
    $stay.FlatStyle = 'System'
    $stay.SetBounds(250, 211, 122, 32)
    $stay.Text = $choice.cancel
    $stay.DialogResult = 'Cancel'
    $go = [Windows.Forms.Button]::new()
    $go.FlatStyle = 'System'
    $go.SetBounds(380, 211, 122, 32)
    $go.Text = $choice.restart
    $go.DialogResult = 'Yes'
    $form.Controls.AddRange(@($heading, $explanation, $list, $stay, $go))
    $form.CancelButton = $stay
    $default = if ($choice.preferRestart -eq $true) { $go } else { $stay }
    $form.AcceptButton = $default
    $form.ActiveControl = $default
    $form.Add_Shown({ [TelecomWindowOwner]::Present($form.Handle); $default.Select() })
    $timer.Interval = 120000
    $timer.Add_Tick({ $form.DialogResult = 'Cancel'; $form.Close() })
    $timer.Start()
    $result = if ($desktop.MainWindowHandle -eq [IntPtr]::Zero) {
        $form.StartPosition = 'CenterScreen'
        $form.ShowDialog()
    } else {
        $form.ShowDialog([TelecomWindowOwner]::new($desktop.MainWindowHandle))
    }
    if ($result -eq [Windows.Forms.DialogResult]::Yes) { [Console]::WriteLine('RESTART') }
} finally {
    $timer.Dispose()
    $form.Dispose()
}
