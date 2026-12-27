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
  for (const peer of ['@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-tools']) {
    assert.equal(pkg.peerDependencies[peer], pkg.engines.dsh);
  }
  for (const release of ['^0.2.0-rc.2', '^0.3.0-rc.1', '^0.4.0-rc.1']) {
    assert.ok(pkg.engines.dsh.split(' || ').includes(release), release);
  }
});

test('desktop loader accepts supported releases without exemptions and rejects untested 0.5', async t => {
  const modules = process.env.DSH_KERNEL_ROOT;
  if (!modules) return t.skip('Set DSH_KERNEL_ROOT to test the packaged loader');
  const file = join(modules, '@deepseek-ai', 'dsh-app-boot', 'lib', 'index.js');
  const { evaluatePluginCompatibility } = await import(pathToFileURL(file));
  if (!evaluatePluginCompatibility) return t.skip('Older host without a compatibility gate');
  for (const release of ['0.2.0-rc.2', '0.3.0-rc.1', '0.4.0-rc.1', '0.4.0']) {
    assert.equal(evaluatePluginCompatibility(pkg, {}, release), undefined, release);
  }
  assert.equal(evaluatePluginCompatibility(pkg, {}, '0.5.0-rc.1')?.exempted, false);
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
