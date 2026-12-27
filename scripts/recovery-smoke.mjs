// Run with Node on Windows. DSH_NODE_EXECUTABLE and DSH_TEST_RUNTIME must
// identify the packaged desktop and its app.asar/dsh. Nothing uses the live profile.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const { DSH_NODE_EXECUTABLE: exe, DSH_TEST_RUNTIME: runtime } = process.env;
assert.ok(process.platform === 'win32' && exe && runtime);
const entry = join(runtime, 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'index.js');
const source = resolve(process.argv[2] ?? join(import.meta.dirname, '..'));
const pkg = JSON.parse(readFileSync(join(source, 'package.json')));
assert.equal(pkg.name, 'dsh-session-telecom');
const probe = 'telecom-recovery-probe';
const native = '@deepseek-ai/dsh-session-auto-resume';

function setup(dir, scenario) {
  const modules = join(dir, 'node_modules');
  const plugin = join(modules, pkg.name);
  const test = join(modules, probe);
  const bundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-desktop-host', probe, pkg.name];
  if (scenario !== 'standalone') bundles.push(native);
  for (const folder of [test, join(plugin, 'lib'), join(plugin, 'client')]) mkdirSync(folder, { recursive: true });
  for (const file of ['package.json', 'cordis.patch.yml', 'client/client.js', ...readdirSync(join(source, 'lib')).map(f => join('lib', f))]) {
    copyFileSync(join(source, file), join(plugin, file));
  }
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-desktop', private: true, dependencies: { [pkg.name]: pkg.version, [probe]: '1.0.0' },
    dsh: { profile: { bundles } },
  }));
  writeFileSync(join(test, 'package.json'), JSON.stringify({
    name: probe, version: '1.0.0', type: 'module', main: './index.js', dsh: { bundle: { patch: './cordis.patch.yml' } },
  }));
  writeFileSync(join(test, 'cordis.patch.yml'), '- insert:\n    - id: ' + probe + '\n      name: ' + probe + '\n');
  copyFileSync(join(import.meta.dirname, 'recovery-probe.mjs'), join(test, 'index.js'));
  const policy = ['ask', 'off'].includes(scenario) ? scenario : 'resume';
  writeFileSync(join(dir, 'cordis.patch.yml'), [
    '- id: web-runtime', '  config:', '    printUrl: false', '    openBrowser: false',
    '- id: session-title-llm', '  disabled: true', '- id: desktop-product-telemetry', '  disabled: true',
    '- id: agent-default-model', '  config:', '    provider: telecom-regression', '    model: fixture',
    ...(scenario === 'standalone' ? [] : ['- id: session-auto-resume', '  config:', '    policy: ' + policy, '    unsettledPolicy: ' + policy]),
    '',
  ].join('\n'));
}

function run(home, dir, scenario, phase) {
  return new Promise((accept, reject) => {
    const child = spawn(exe, ['--expose-internals', entry, runtime, dir, process.env.DSH_PRIMARY_RUNTIME ?? ''], {
      cwd: dir, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: { ...process.env, DSH_HOME: home, TMP: home, TEMP: home, ELECTRON_RUN_AS_NODE: '1', DSH_TELEMETRY_DISABLED: '1',
        TELECOM_CASE: scenario, TELECOM_PHASE: phase },
    });
    let result;
    const stop = () => { if (child.connected) child.send({ type: 'shutdown' }); };
    const deadline = setTimeout(stop, 30000);
    child.on('error', reject);
    child.on('message', message => {
      if (message.type === 'fatal') result = { error: message.message };
      if (message.type !== 'telecom-test') return;
      result = message;
      if (phase !== 'interrupt' || result.error) stop();
    });
    child.on('exit', code => {
      clearTimeout(deadline);
      if (!result?.ok || code !== 0) reject(new Error(scenario + '/' + phase + ': ' + (result?.error ?? 'exit ' + code)));
      else { console.log(scenario, phase, result.detail); accept(); }
    });
    child.send({ type: 'desktop-auth', secret: randomBytes(32).toString('base64url') });
  });
}

for (const scenario of process.argv.slice(3).length ? process.argv.slice(3) : ['standalone', 'native', 'ask', 'off', 'planned']) {
  const home = mkdtempSync(join(tmpdir(), 'telecom-recovery-'));
  const dir = join(home, 'profiles', 'desktop');
  try {
    setup(dir, scenario);
    for (const phase of ['interrupt', 'recover', 'reopen']) await run(home, dir, scenario, phase);
  } finally { rmSync(home, { recursive: true, force: true, maxRetries: 3 }); }
}
