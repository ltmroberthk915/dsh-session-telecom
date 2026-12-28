import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assertDependencyIsolation } from '../scripts/check-package.mjs';

const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
test('package, lockfile and optional DSH peers declare the same supported releases', async () => {
  const lock = JSON.parse(await readFile(new URL('../package-lock.json', import.meta.url), 'utf8'));
  const root = lock.packages[''];
  assert.equal(lock.version, pkg.version);
  assert.equal(root.version, pkg.version);
  assert.deepEqual(root.engines, pkg.engines);
  assert.deepEqual(root.peerDependencies, pkg.peerDependencies);
  assert.equal(pkg.engines.dsh, '^0.4.0-rc.1');
  assert.equal(pkg.peerDependencies['@deepseek-ai/dsh-tools'], pkg.engines.dsh);
  assert.equal(pkg.peerDependencies['@deepseek-ai/dsh-llm'], undefined);
  assert.deepEqual(root.peerDependenciesMeta, pkg.peerDependenciesMeta);
});

test('desktop loader accepts 0.4 and rejects older and untested release lines', async t => {
  const modules = process.env.DSH_KERNEL_ROOT;
  if (!modules) return t.skip('Set DSH_KERNEL_ROOT to test the packaged loader');
  const file = join(modules, '@deepseek-ai', 'dsh-app-boot', 'lib', 'index.js');
  const { evaluatePluginCompatibility } = await import(pathToFileURL(file));
  for (const release of ['0.4.0-rc.1', '0.4.0']) {
    assert.equal(evaluatePluginCompatibility(pkg, {}, release), undefined, release);
  }
  for (const release of ['0.2.0-rc.2', '0.3.0-rc.5', '0.3.0', '0.4.0-alpha.3', '0.5.0-rc.1']) {
    assert.equal(evaluatePluginCompatibility(pkg, {}, release)?.exempted, false, release);
  }
});
test('release has no automatic host dependencies', () => assertDependencyIsolation(pkg));
test('regression: direct and optional DSH runtime copies are rejected', () => {
  for (const field of ['dependencies', 'optionalDependencies']) {
    assert.throws(() => assertDependencyIsolation({ ...pkg, [field]: { '@deepseek-ai/dsh-tools': '^0.2.0-rc.1' } }));
  }
});
test('regression: non-optional peers would allow automatic installation', () => {
  assert.throws(() => assertDependencyIsolation({ ...pkg, peerDependenciesMeta: {} }));
});
