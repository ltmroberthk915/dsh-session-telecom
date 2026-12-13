import { execFile } from 'node:child_process';
import { createServer } from 'node:net';
import { join, isAbsolute } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

// The packaged Desktop main process starts precisely this Node-mode Host with
// the runtime and its own profile directory as argv[2] and argv[3].
export function windowsDesktopRuntime(proc = process) {
  const [, entry, , profileDir] = proc.argv;
  if (proc.platform !== 'win32' || !proc.versions.electron || !proc.connected ||
      proc.env.ELECTRON_RUN_AS_NODE !== '1' || !isAbsolute(profileDir ?? '') ||
      !/[\\/]@deepseek-ai[\\/]dsh-desktop-host[\\/]lib[\\/]index\.js$/i.test(entry ?? '')) return;
  return {
    directory: join(profileDir, 'state', 'dsh-session-telecom'),
    boot: `${proc.pid}/${performance.timeOrigin}`,
    desktopPid: proc.ppid,
    hostPid: proc.pid,
    executable: proc.execPath,
    confirmBusy: (peers, preferRestart, signal) => confirmDesktopRestart(proc.ppid, peers, preferRestart, signal),
    launchRequestId: proc.env.DSH_TELECOM_RESTART_ID,
    monitorAlive(pid) {
      try { proc.kill(pid, 0); return true; }
      catch (error) {
        if (error.code === 'ESRCH') return false;
        if (error.code === 'EPERM') return true;
        throw error;
      }
    },
    start: startWindowsSupervisor,
  };
}

const powershell = () => join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

// Only invoked for a PowerShell tool call containing a process-stop command.
// Its body stays on stdin; the helper inspects the PowerShell AST without running it.
export function powerShellStopsDesktop(source, runtime, executableName, signal) {
  const script = fileURLToPath(new URL('./restart-inspect-pwsh.ps1', import.meta.url));
  return new Promise((resolve, reject) => {
    const child = execFile(powershell(), [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-File', script,
      String(runtime.desktopPid), String(runtime.hostPid), executableName,
    ], { windowsHide: true, timeout: 8000, signal }, (error, output) => {
      if (error || !['STOP', 'PASS'].includes(output.trim())) reject(new Error('无法核对 PowerShell 命令的进程目标。需要重启 DSH 时请调用 session_telecom_restart 并填写 text。'));
      else resolve(output.trim() === 'STOP');
    });
    child.stdin.on('error', () => {});
    child.stdin.end(source, 'utf8');
  });
}

// A Desktop-owned window also reaches users who are viewing another chat.
// Only its explicit affirmative button emits the acceptance token.
export function confirmDesktopRestart(desktopPid, peers, preferRestart, signal) {
  const script = fileURLToPath(new URL('./restart-choice.ps1', import.meta.url));
  const input = JSON.stringify({
    title: 'DSH 桌面重启确认',
    question: '还有 ' + peers.length + ' 个活动会话。要现在重启 DSH 吗？',
    detail: '重启可能中断下列会话的工作。重启后将自动回到发起请求的会话。',
    peers: peers.map(peer => peer.title === peer.id ? peer.id : peer.title + '  (' + peer.id + ')'),
    cancel: '本次不重启', restart: '仍然重启', preferRestart,
  });
  return new Promise(resolve => {
    const child = execFile(powershell(), [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'RemoteSigned',
      '-File', script, String(desktopPid),
    ], { windowsHide: true, timeout: 125000, signal }, (error, output) => {
      resolve(!error && output.trim() === 'RESTART');
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input, 'utf8');
  });
}

async function startWindowsSupervisor(directory, requestId) {
  const script = fileURLToPath(new URL('./restart-windows.ps1', import.meta.url));
  const server = createServer();
  const pipe = '\\\\.\\pipe\\dsh-telecom-' + requestId;
  let socket;
  let monitorPid;
  const ready = Promise.withResolvers();
  const armed = Promise.withResolvers();
  const done = Promise.withResolvers();
  // An early helper failure also settles the readiness wait.
  done.promise.catch(ready.reject);
  // The helper may disconnect before ARM is even sent.
  armed.promise.catch(() => {});
  done.promise.catch(armed.reject);
  server.once('connection', channel => {
    socket = channel;
    server.close();
    const lines = createInterface({ input: channel });
    let cancelled = false;
    lines.on('line', line => {
      if (/^INSTALL-MONITOR [1-9]\d*$/.test(line)) monitorPid = Number(line.slice('INSTALL-MONITOR '.length));
      else if (line === 'READY') ready.resolve();
      else if (line === 'ARMED') armed.resolve();
      else if (line === 'CANCELLED') cancelled = true;
      else if (line.startsWith('ERROR ')) done.reject(new Error(line.slice(6)));
    });
    channel.once('error', done.reject);
    channel.once('close', () => {
      if (cancelled) done.resolve();
      else done.reject(new Error('Windows restart helper disconnected'));
    });
  });
  const timeout = setTimeout(() => ready.reject(new Error('Windows restart helper readiness timed out')), 20000);
  try {
    await new Promise((resolve, reject) => server.once('error', reject).listen(pipe, resolve));
    const launch = promisify(execFile)(powershell(), [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-File', script,
      String(process.pid), String(process.ppid), process.execPath, directory, requestId, '-Broker',
    ], { windowsHide: true, timeout: 15000 });
    await Promise.all([launch, ready.promise]);
  } catch (error) {
    socket?.destroy();
    if (server.listening) server.close();
    throw error;
  } finally {
    clearTimeout(timeout);
  }
  return {
    monitorPid,
    async arm() {
      const timer = setTimeout(() => armed.reject(new Error('Windows restart helper did not acknowledge ARM')), 5000);
      try {
        socket.write('ARM\n');
        await armed.promise;
      } finally {
        clearTimeout(timer);
      }
    },
    restart: () => socket.write('GO\n'),
    cancel: () => socket.end('CANCEL\n'),
    done: done.promise,
  };
}
