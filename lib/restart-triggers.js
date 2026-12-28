import { randomUUID } from 'node:crypto';
import { win32 } from 'node:path';
import { powerShellStopsDesktop } from './restart-windows.js';

const mutations = new Set(['set_plugin', 'set_bundle', 'install_bundle', 'remove_bundle', 'set_version_exemption']);
const handoff = '请调用 session_telecom_restart，在 text 中写明进度、下一步和验收方法。独立安装程序负责重开桌面时，传入其 installerPid。';
export const restartGuidance = {
  section: 'tool:session-telecom-restart', order: 'TOOL_SESSION_QUERY',
  text: '重启 DSH 桌面并续接本会话时，' + handoff + '不要手动结束 Host。用户取消后等待新请求。',
};

// Recognize literal commands only. Text inside a quoted argument, paths to a
// different installation, unrelated PIDs and comments carry no restart intent.
function commands(source) {
  const parts = [];
  let words = [], word = '', quoted = '', started = false;
  const pushWord = () => { if (started) words.push(word); word = ''; started = false; };
  const pushPart = () => { pushWord(); if (words.length) parts.push(words); words = []; };
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (quoted) {
      if (ch === quoted) quoted = '';
      else word += ch;
    } else if (ch === '"' || ch === "'") {
      started = true;
      quoted = ch;
    } else if (ch === '#' && !started) {
      const end = source.indexOf('\n', i);
      i = end < 0 ? source.length : end - 1;
    } else if (ch === ';' || ch === '\n' || source.startsWith('&&', i)) {
      if (ch === '&') i++;
      pushPart();
    } else if (/\s/.test(ch)) pushWord();
    else { word += ch; started = true; }
  }
  if (quoted) return [];
  pushPart();
  return parts;
}

async function stopsDesktop(exec, runtime) {
  if (!['bash', 'shell', 'powershell', 'pwsh'].includes(exec.name)) return;
  const source = exec.arguments?.command;
  if (typeof source !== 'string' || !runtime.executable || !/\b(?:stop-process|taskkill|kill|spps)\b/i.test(source)) return;
  if (exec.name === 'pwsh' || exec.name === 'powershell') {
    return powerShellStopsDesktop(source, runtime, win32.basename(runtime.executable), exec.signal);
  }
  if (source.length > 65536) return;
  // Here-documents and here-strings can contain command-shaped file data.
  if (/<<|@["']\s*[\r\n]|<#/.test(source)) return;
  const basename = win32.basename(runtime.executable).toLowerCase();
  const name = basename.replace(/\.exe$/, '');
  const pids = [runtime.desktopPid, runtime.hostPid].filter(Number.isInteger).map(String);
  let parts = commands(source.trim());
  if (parts.length === 1) {
    const [program, ...args] = parts[0];
    const options = args.map(arg => arg.toLowerCase());
    const commandAt = options.indexOf('-command');
    if (/^(powershell|pwsh)(\.exe)?$/i.test(win32.basename(program)) && commandAt >= 0 &&
        options.slice(0, commandAt).every(opt => ['-noprofile', '-noninteractive', '-nologo'].includes(opt)) &&
        args.length === commandAt + 2) parts = commands(args[commandAt + 1]);
  }
  return parts.some(part => {
    const [cmd, ...args] = part.map(word => word.toLowerCase());
    if (cmd === 'stop-process' || cmd === 'taskkill' || cmd === 'taskkill.exe' || cmd === 'kill') {
      const keys = args.filter(arg => !['-force', '/f', '/t', '-9', '-term'].includes(arg));
      if (keys.length === 1) return cmd === 'kill' && pids.includes(keys[0]);
      return keys.length === 2 && (['-id', '/pid'].includes(keys[0]) && pids.includes(keys[1]) ||
        ['-name', '/im'].includes(keys[0]) && [name, basename].includes(keys[1]));
    }
    return cmd === 'get-process' && args[0] === '-name' && [name, basename].includes(args[1]) &&
      args[2] === '|' && args[3] === 'stop-process' && args.slice(4).every(arg => arg === '-force');
  });
}

function restartSignal(exec, result) {
  if (result.isError) return;
  if (exec.name === 'plugin_manager' && mutations.has(exec.arguments?.action) && typeof result.value === 'string') {
    let change;
    try { change = JSON.parse(result.value); } catch { return; }
    if (change?.application === 'restart-required') return { change };
  }
  // Tool-owned presentation metadata is separate from shell output, document
  // contents, or other untrusted text that might mention restarting.
  const signal = result.meta?.dshRestart;
  if (signal?.target === 'desktop' && signal.resume === true &&
      (signal.text === undefined || typeof signal.text === 'string')) return { text: signal.text };
}

export function restartHooks(runtime) {
  return {
    async execute(exec, next) {
      if (!exec.agent || !await stopsDesktop(exec, runtime)) return next();
      throw new Error('已拦截对当前 DSH 桌面或 Host 的关闭命令。' + handoff + ' 其他操作请分开执行。');
    },
    async postExecute(exec, result, next) {
      const decision = await next();
      if (!exec.agent || decision.kind !== 'accept') return decision;
      const signal = restartSignal(exec, 'value' in decision ? { ...result, value: decision.value } : result);
      if (!signal) return decision;
      const message = '此操作需要重启桌面。' + handoff + (signal.text ? '\n工具提供的后续步骤供参考：' + signal.text : '');
      if (signal.change && !('content' in decision)) {
        // Keep the host's reason-specific instructions, including any HMR diagnostics.
        const original = signal.change.nextStep;
        const nextStep = typeof original === 'string' && original.trim()
          ? original + '\n需要在重启后继续本会话时，' + handoff
          : message;
        return { ...decision, value: JSON.stringify({ ...signal.change, nextStep, restartRequest: { armed: false, needsResumeText: true } }) };
      }
      if ('value' in decision) {
        const reminder = Object.freeze({
          id: randomUUID(), role: 'user',
          source: Object.freeze({ kind: 'runtime-context', form: 'notice', summary: '桌面重启交接' }),
          content: Object.freeze([Object.freeze({ type: 'text', text: message })]),
        });
        return { ...decision, additionalContexts: [...(decision.additionalContexts ?? []), reminder] };
      }
      return { ...decision, content: [...(decision.content ?? result.content), { type: 'text', text: message }] };
    },
  };
}

export function installRestartTriggers(ctx, control) {
  ctx.inject(['tools'], scope => {
    const hooks = restartHooks(control.runtimeIdentity);
    scope.on('tools/execute', hooks.execute);
    scope.on('tools/post-execute', hooks.postExecute);
  });
}
