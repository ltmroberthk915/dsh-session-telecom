param(
    [int] $HostProcessId,
    [int] $DesktopProcessId,
    [string] $DesktopExecutable,
    [string] $JournalDirectory,
    [guid] $RequestId,
    [switch] $Broker
)
$ErrorActionPreference = 'Stop'
# WMI creates the worker outside the Desktop process tree. Pass the launcher
# environment in memory so custom DSH_HOME and the interactive session survive.
if ($Broker) {
    $launcher = Join-Path $PSHOME 'powershell.exe'
    $line = '"{0}" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File "{1}" {2} {3} "{4}" "{5}" {6}' -f
        $launcher, $PSCommandPath, $HostProcessId, $DesktopProcessId, $DesktopExecutable, $JournalDirectory, $RequestId
    $variables = [Environment]::GetEnvironmentVariables().GetEnumerator() | ForEach-Object { "$($_.Key)=$($_.Value)" }
    $startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{
        ShowWindow = [uint16]0
        EnvironmentVariables = [string[]]$variables
    }
    $result = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
        CommandLine = $line
        ProcessStartupInformation = $startup
    }
    if ($result.ReturnValue -ne 0) { throw "Windows could not create the restart helper ($($result.ReturnValue))" }
    return
}
$stage = 'verify'
function Write-InstallResult($record, [int]$exitCode) {
    $file = [IO.Path]::Combine($JournalDirectory, "install-$RequestId.json")
    $temp = "$file.$([guid]::NewGuid()).tmp"
    $json = [ordered]@{
        version = 1; requestId = $RequestId.ToString(); sessionId = $record.sessionId
        installerPid = $record.installerPid; monitorPid = $PID; exitCode = $exitCode
    } | ConvertTo-Json -Compress
    $bytes = [Text.Encoding]::UTF8.GetBytes($json)
    try {
        $stream = [IO.File]::Open($temp, 'CreateNew', 'Write', 'None')
        try {
            $stream.Write($bytes, 0, $bytes.Length)
            $stream.Flush($true)
        } finally { $stream.Dispose() }
        [IO.File]::Move($temp, $file)
    } finally { [IO.File]::Delete($temp) }
}
try {
    $pipe = [IO.Pipes.NamedPipeClientStream]::new('.', "dsh-telecom-$RequestId", [IO.Pipes.PipeDirection]::InOut)
    $pipe.Connect(10000)
    $reader = [IO.StreamReader]::new($pipe)
    $writer = [IO.StreamWriter]::new($pipe, [Text.UTF8Encoding]::new($false))
    $writer.AutoFlush = $true
    $hostInfo = Get-CimInstance Win32_Process -Filter "ProcessId=$HostProcessId"
    $desktopInfo = Get-CimInstance Win32_Process -Filter "ProcessId=$DesktopProcessId"
    $shellProcess = [Diagnostics.Process]::GetProcessById($DesktopProcessId)
    $hostProcess = [Diagnostics.Process]::GetProcessById($HostProcessId)
    # Retain kernel handles so PID reuse cannot redirect shutdown or exit waits.
    $null = $shellProcess.Handle
    $null = $hostProcess.Handle
    if ($hostInfo.ParentProcessId -ne $DesktopProcessId -or
        $shellProcess.Path -ne $DesktopExecutable -or $hostProcess.Path -ne $DesktopExecutable -or
        $shellProcess.SessionId -ne [Diagnostics.Process]::GetCurrentProcess().SessionId -or
        $shellProcess.StartTime -gt $hostProcess.StartTime) {
        throw 'Cannot verify the Desktop main process and its Host'
    }
    $command = [regex]::Match($desktopInfo.CommandLine, '^\s*(?:"[^"]+"|\S+)(?:\s+(.*))?\s*$', 'Singleline')
    if (!$command.Success) { throw 'Cannot recover the Desktop launch arguments' }
    $launch = New-Object Diagnostics.ProcessStartInfo
    $launch.FileName = $DesktopExecutable
    $launch.Arguments = $command.Groups[1].Value
    $launch.WorkingDirectory = [IO.Path]::GetDirectoryName($DesktopExecutable)
    $launch.UseShellExecute = $false
    $launch.EnvironmentVariables['DSH_TELECOM_RESTART_ID'] = $RequestId.ToString()
    foreach ($key in @('ELECTRON_RUN_AS_NODE','NODE_CHANNEL_FD','NODE_CHANNEL_SERIALIZATION_MODE','DSH_PRIMARY_RUNTIME')) {
        $launch.EnvironmentVariables.Remove($key)
    }
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class TelecomRestartManager {
    [StructLayout(LayoutKind.Sequential)]
    public struct ProcessIdentity {
        public int pid;
        public System.Runtime.InteropServices.ComTypes.FILETIME started;
    }
    [DllImport("rstrtmgr.dll", CharSet=CharSet.Unicode)]
    public static extern int RmStartSession(out uint session, uint flags, StringBuilder key);
    [DllImport("rstrtmgr.dll", CharSet=CharSet.Unicode)]
    public static extern int RmRegisterResources(uint session, uint files, IntPtr names,
        uint count, ProcessIdentity[] processes, uint services, IntPtr serviceNames);
    [DllImport("rstrtmgr.dll")]
    public static extern int RmShutdown(uint session, uint flags, IntPtr callback);
    [DllImport("rstrtmgr.dll")]
    public static extern int RmEndSession(uint session);
    public static uint Register(int pid, long time) {
        uint session;
        int error = RmStartSession(out session, 0, new StringBuilder(33));
        if (error != 0) throw new System.ComponentModel.Win32Exception(error);
        var identity = new ProcessIdentity { pid = pid };
        identity.started.dwLowDateTime = unchecked((int)time);
        identity.started.dwHighDateTime = (int)(time >> 32);
        error = RmRegisterResources(session, 0, IntPtr.Zero, 1, new[] { identity }, 0, IntPtr.Zero);
        if (error != 0) {
            RmEndSession(session);
            throw new System.ComponentModel.Win32Exception(error);
        }
        return session;
    }
}
'@
    $rm = [TelecomRestartManager]::Register($DesktopProcessId, $shellProcess.StartTime.ToFileTimeUtc())
    $recordFile = [IO.Path]::Combine($JournalDirectory, 'pending.json')
    try {
        $writer.WriteLine("INSTALL-MONITOR $PID")
        $writer.WriteLine('READY')
        if ($reader.ReadLine() -ne 'ARM') { $writer.WriteLine('CANCELLED'); return }
        $record = Get-Content -LiteralPath $recordFile -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($record.requestId -ne $RequestId.ToString()) { throw 'Restart request changed before ARM' }
        $installer = $null
        if ($null -ne $record.installerPid) {
            if ($record.version -ne 2 -or $record.monitorPid -ne $PID) {
                throw 'The running Host must load the installation receipt protocol before scheduling an offline restart'
            }
            $installer = [Diagnostics.Process]::GetProcessById($record.installerPid)
            $null = $installer.Handle
            if ($installer.HasExited -or $installer.SessionId -ne $shellProcess.SessionId -or
                $installer.Id -in @($DesktopProcessId, $HostProcessId)) {
                throw 'Cannot verify the installer responsible for reopening the Desktop'
            }
        }
        $writer.WriteLine('ARMED')
        try { $decision = $reader.ReadLine() } catch [IO.IOException] { $decision = $null }
        if ($decision -eq 'CANCEL') { $writer.WriteLine('CANCELLED'); return }
        $stage = 'shutdown'
        if ($decision -eq 'GO') {
            if ($installer -and $installer.HasExited) { throw 'The installer exited before Desktop shutdown' }
            if (!$shellProcess.HasExited) {
                $code = [TelecomRestartManager]::RmShutdown($rm, 0, [IntPtr]::Zero)
                if ($code -ne 0 -and !$shellProcess.HasExited) { throw "Restart Manager returned $code" }
            }
        } elseif ($null -ne $decision) { throw 'Unexpected restart command' }
        # EOF after ARM also covers an independent quit by the initiating Host.
        if (!$shellProcess.WaitForExit(60000) -or !$hostProcess.WaitForExit(60000)) {
            throw 'Timed out waiting for the old Desktop and Host to exit'
        }
        $record = Get-Content -LiteralPath $recordFile -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($record.requestId -ne $RequestId.ToString() -or $record.awaitingChoice) { return }
    } finally {
        $null = [TelecomRestartManager]::RmEndSession($rm)
        $shellProcess.Dispose()
        $hostProcess.Dispose()
    }
    if ($installer) {
        $stage = 'install'
        # Observe the handle opened before ARM; a recycled PID or a new
        # Desktop cannot supply this installer's exit status.
        try {
            $installer.WaitForExit()
            $exitCode = $installer.ExitCode
            if ($null -eq $exitCode) { throw 'Windows did not report the installer exit code' }
            Write-InstallResult $record $exitCode
        } finally { $installer.Dispose() }
        return
    }
    $stage = 'launch'
    $newProcess = [Diagnostics.Process]::Start($launch)
    $newProcess.Dispose()
} catch {
    $message = "$stage - $($_.Exception.Message)"
    if ($stage -ne 'verify') {
        [IO.File]::WriteAllText([IO.Path]::Combine($JournalDirectory, 'supervisor-error.txt'), "$RequestId $message")
    }
    if ($writer) { try { $writer.WriteLine("ERROR $message") } catch {} }
    exit 1
}
