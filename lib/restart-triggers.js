import { randomUUID } from 'node:crypto';
import { win32 } from 'node:path';

const TOOL = 'session_telecom_restart';
const mutations = new Set(['set_plugin', 'set_bundle', 'install_bundle', 'remove_bundle', 'set_version_exemption']);
const guidance = 'Whenever the current task needs this DSH Desktop to restart and then continue, call session_telecom_restart with the next unfinished step. This applies to any task, including successive restarts. Honor a cancelled request and wait for new user input before trying again. Ordinary quits and restarts of other programs are separate operations.';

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

export function shellRestartIntent(exec, runtime) {
  if (!['bash', 'shell', 'powershell'].includes(exec.name)) return;
  const source = exec.arguments?.command;
  if (typeof source !== 'string' || source.length > 65536 || !runtime.executable) return;
  // Here-documents and here-strings can contain command-shaped file data.
  if (/<<|@["']\s*[\r\n]|<#/.test(source)) return;
  const exe = runtime.executable.toLowerCase();
  const basename = win32.basename(exe);
  const name = basename.replace(/\.exe$/, '');
  const matchesExe = word => word === basename || win32.normalize(word ?? '') === win32.normalize(exe);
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
  const actions = parts.map(part => {
    const [cmd, ...args] = part.map(word => word.toLowerCase());
    if (cmd === 'stop-process' || cmd === 'taskkill' || cmd === 'taskkill.exe' || cmd === 'kill') {
      const keys = args.filter(arg => !['-force', '/f', '/t', '-9', '-term'].includes(arg));
      if (keys.length === 2 && (['-id', '/pid'].includes(keys[0]) && pids.includes(keys[1]) ||
          ['-name', '/im'].includes(keys[0]) && [name, basename].includes(keys[1]))) return 'stop';
      if (keys.length === 1 && pids.includes(keys[0]) && cmd === 'kill') return 'stop';
    }
    if (cmd === 'get-process' && args[0] === '-name' && [name, basename].includes(args[1]) &&
        args[2] === '|' && args[3] === 'stop-process' && args.slice(4).every(arg => arg === '-force')) return 'stop';
    if (cmd === 'start-process') {
      const params = args[0] === '-filepath' ? args.slice(1) : args;
      if (params.length === 1 && matchesExe(params[0])) return 'launch';
    }
    if (cmd === 'start' && args.length === 2 && args[0] === '' && matchesExe(args[1])) return 'launch';
    if ((cmd === '&' && args.length === 1 && matchesExe(args[0])) || (!args.length && matchesExe(cmd))) return 'launch';
    return 'other';
  });
  if (actions.join(',') === 'stop,launch') return 'restart';
  if (actions.includes('stop')) return 'guard';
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

export function restartHooks(runtime, invoke) {
  return {
    async execute(exec, next) {
      if (!exec.agent) return next();
      const intent = shellRestartIntent(exec, runtime);
      if (!intent) return next();
      if (intent === 'guard') throw new Error('已拦截对当前 DSH 的关闭命令。需要回来继续时请调用 session_telecom_restart，其他命令请分开执行。');
      const receipt = await invoke(exec);
      // This shell body was intentionally never executed. Preserve that fact
      // for callers that rely on a shell command's exit status or stdout.
      throw new Error(receipt.armed
        ? '原始 Shell 命令已由桌面重启工具接管（' + receipt.requestId + '），请结束本轮等待原会话续接。'
        : '已拦截原始 Shell 命令。' + receipt.error);
    },
    async postExecute(exec, result, next) {
      const decision = await next();
      if (!exec.agent || decision.kind !== 'accept') return decision;
      const signal = restartSignal(exec, 'value' in decision ? { ...result, value: decision.value } : result);
      if (!signal) return decision;
      const receipt = await invoke(exec, signal.text);
      const message = receipt.armed ? '重启已受理，结束本轮后将在原会话继续。' : '本次重启未执行。' + receipt.error;
      if (receipt.armed) exec.concludeTurn?.();
      if (signal.change && !('content' in decision)) {
        return { ...decision, value: JSON.stringify({ ...signal.change, nextStep: message, restartRequest: receipt }) };
      }
      if ('value' in decision) return decision;
      return { ...decision, content: [...(decision.content ?? result.content), { type: 'text', text: message }] };
    },
  };
}

export function installRestartTriggers(ctx, control, warn) {
  ctx.inject(['systemPrompt', 'tools'], scope => scope.systemPrompt.section({
    name: 'tool:session-telecom-restart', order: 610,
    text: context => scope.tools.get(TOOL, context.scope) ? guidance : '',
  }));
  ctx.inject(['tools'], scope => {
    let pipeline;
    async function invoke(exec, text) {
      try {
        // Dispatch the managed tool through the Host so per-agent visibility,
        // policy, approval, guards, and the caller's cancellation still apply.
        const { ToolExecutionPipeline } = await import('@deepseek-ai/dsh-tools/pipeline');
        pipeline ??= new ToolExecutionPipeline(scope);
        const step = await pipeline.prepare({
          callId: randomUUID(), rootCallId: exec.rootCallId, parent: exec.token, name: TOOL,
          arguments: text === undefined ? {} : { text }, agent: exec.agent, toolSet: exec.toolSet, signal: exec.signal,
        });
        const outcome = step.kind === 'dispatch' ? await pipeline.dispatch(step.exec) : step;
        const result = await pipeline.complete(step.exec, outcome);
        if (!result.isError && typeof result.value?.armed === 'boolean') return result.value;
        return { armed: false, error: result.content?.map(block => block.text).filter(Boolean).join(' ') || '重启工具不可用。' };
      } catch (error) {
        warn(error);
        return { armed: false, error: String(error.message ?? error) };
      }
    }
    const hooks = restartHooks(control.runtimeIdentity, invoke);
    scope.on('tools/execute', hooks.execute);
    scope.on('tools/post-execute', hooks.postExecute);
  });
}
