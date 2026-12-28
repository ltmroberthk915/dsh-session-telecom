// Lead 侧冒烟：把构建产物 client/client.js 放进一个最小化的"假浏览器"里执行，
// 断言它确实注册进了模块系统，并驱动「发送消息到会话」菜单行验证"点击 → 关菜单 → 开模态"。
//
// 为什么值得单独做：产物是"经典脚本 + __ModuleLoader__.load"格式，语法错误、
// 误用 ESM、误内联 react 这三类问题在静态 grep 里看不出来，而真机验证成本高。
//
// 注意：本机没有任何 node_modules 提供 react，因此这里自带一个**最小 react 替身**
// （createElement / useState / useRef / useEffect / jsx-runtime），只覆盖插件用到的那几个
// hook。它不参与生产，只服务于这个冒烟。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';
import { sessionTelecomFetchHandler } from '../lib/web-rpc.js';
import { SESSION_TELECOM_RPC_CHANNEL } from '../lib/api.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const bundlePath = join(root, 'client/client.js');

// ---------------------------------------------------------------- 最小 react 替身

let hookSlots = [];
let hookIndex = 0;

function createElement(type, props, ...children) {
  const flat = children.length === 0 ? undefined : children.length === 1 ? children[0] : children;
  return { $$typeof: 'element', type, props: { ...(props ?? {}), ...(flat === undefined ? {} : { children: flat }) }, key: null };
}

const ReactStub = {
  createElement,
  Fragment: Symbol('react.fragment'),
  useState(initial) {
    const index = hookIndex++;
    if (hookSlots[index] === undefined) hookSlots[index] = typeof initial === 'function' ? initial() : initial;
    return [hookSlots[index], (next) => {
      hookSlots[index] = typeof next === 'function' ? next(hookSlots[index]) : next;
    }];
  },
  useRef(initial) {
    const index = hookIndex++;
    if (hookSlots[index] === undefined) hookSlots[index] = { current: initial };
    return hookSlots[index];
  },
  useEffect() {
    hookIndex += 1;
  },
  useMemo(factory) {
    hookIndex += 1;
    return factory();
  },
  useCallback(fn) {
    hookIndex += 1;
    return fn;
  },
  useSyncExternalStore(_subscribe, getSnapshot) {
    return getSnapshot();
  },
};

const jsxRuntimeStub = {
  jsx: (type, props, key) => createElement(type, props, ...(props?.children === undefined ? [] : [props.children])),
  jsxs: (type, props, key) => createElement(type, props, ...(props?.children === undefined ? [] : [props.children])),
  Fragment: ReactStub.Fragment,
};

/** 每次调用组件前重置 hook 槽位（等价于"挂载一个新组件实例"）。 */
function renderComponent(component, props) {
  hookSlots = [];
  hookIndex = 0;
  return component(props);
}

// ---------------------------------------------------------------- 假浏览器

function makeFakeDom() {
  const makeElement = (tag) => {
    const style = {
      setProperty() {},
      removeProperty() {},
      getPropertyValue() {
        return '';
      },
    };
    return {
      tagName: String(tag).toUpperCase(),
      nodeType: 1,
      style,
      dataset: {},
      attributes: {},
      childNodes: [],
      parentNode: null,
      textContent: '',
      setAttribute(name, value) {
        this.attributes[name] = value;
      },
      getAttribute(name) {
        return this.attributes[name];
      },
      appendChild(child) {
        child.parentNode = this;
        this.childNodes.push(child);
        return child;
      },
      removeChild(child) {
        const index = this.childNodes.indexOf(child);
        if (index >= 0) this.childNodes.splice(index, 1);
        child.parentNode = null;
        return child;
      },
      remove() {
        this.parentNode?.removeChild(this);
      },
      addEventListener() {},
      removeEventListener() {},
      focus() {},
      select() {},
      setSelectionRange() {},
    };
  };
  const document = {
    head: makeElement('head'),
    body: makeElement('body'),
    createElement: makeElement,
    querySelector: () => null,
    getElementById: () => null,
    addEventListener() {},
    removeEventListener() {},
    execCommand: () => true,
  };
  return { document };
}

/** 执行产物，返回模块系统收到的注册项 + 沙箱里的 navigator（供测试注入剪贴板）。 */
async function loadBundle() {
  const source = await readFile(bundlePath, 'utf8');
  const registrations = [];
  const { document } = makeFakeDom();
  const navigatorStub = { clipboard: { writeText: async () => {} } };
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(registration) {
          registrations.push(registration);
        },
      },
    },
    document,
    navigator: navigatorStub,
    console,
    setTimeout,
    clearTimeout,
    queueMicrotask,
    Promise,
  };
  sandbox.window.document = document;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  new vm.Script(source, { filename: 'client/client.js' }).runInContext(sandbox);
  return { registrations, navigator: navigatorStub };
}

function factoryRequire(specifier) {
  if (specifier === 'react') return ReactStub;
  if (specifier === 'react/jsx-runtime') return jsxRuntimeStub;
  throw new Error(`unexpected require: ${specifier}`);
}

/** 假 ctx：记录槽位注入与注册。 */
function makeCtx(registered, injected) {
  return {
    locale: { register: () => () => {} },
    effect: (fn) => {
      const disposer = fn();
      return () => disposer?.();
    },
    slots: {
      inject(key, callback) {
        injected.push(key);
        callback();
        return () => {};
      },
      register(entry, component) {
        registered.push({ entry, component });
        return () => {};
      },
    },
    connection: { rpc: { call: async () => ({ ok: false, error: { code: 'stub', message: 'stub' } }) } },
  };
}

// ---------------------------------------------------------------- 断言

test('client.js 向模块系统注册了与包名一致的 id', async () => {
  const { registrations } = await loadBundle();
  assert.equal(registrations.length, 1, '应当恰好注册一次');
  assert.equal(registrations[0].id, 'dsh-session-telecom');
  assert.equal(typeof registrations[0].factory, 'function');
});

test('factory 产出的模块面满足客户端插件契约，apply 只注册不抛错', async () => {
  const { registrations } = await loadBundle();
  const moduleExports = registrations[0].factory(factoryRequire);
  assert.equal(typeof moduleExports.apply, 'function', '必须导出 apply');
  assert.equal(moduleExports.name, 'dsh-session-telecom');

  const injected = [];
  const registered = [];
  assert.ok(moduleExports.inject.includes('locale'), '语言服务必须在运行时注入');
  const ctx = makeCtx(registered, injected);
  let labels;
  ctx.locale.register = (_namespace, dictionaries) => { labels = dictionaries; return () => {}; };
  assert.doesNotThrow(() => moduleExports.apply(ctx));
  assert.match(labels.zh['dialog.costTip'], /非缓存输入和输出.*缓存读取 ÷（非缓存输入 \+ 缓存读取）.*不含缓存写入/);
  assert.match(labels.en['dialog.costTip'], /excluding cache writes/);
  assert.ok(injected.includes('sidebar.workspaces.session.menu.item'), '必须注入会话菜单槽位');
  const sendEntry = registered.find((row) => row.entry.id === 'session-toolkit-send-message');
  assert.ok(sendEntry !== undefined, '必须注册「发送消息到会话」菜单行');
  assert.equal(sendEntry.entry.order, 260);
  assert.equal(typeof sendEntry.component, 'function');
  // 2026-11-08：宿主官方菜单已自带「复制 Session ID」（dsh-client-ui-workspace 的
  // SessionIdMenuItem → menu.sessionId → actions.copySessionId），插件不再重复注册，
  // 免得右键菜单变长。这里锁住"不许回来"。
  assert.equal(
    registered.find((row) => row.entry.id === 'session-toolkit-copy-id'),
    undefined,
    '不许再注册「复制会话 ID」行（官方宿主已提供）',
  );
});

test('通用设置从宿主读取确认框默认值，通过同一槽位写回，并显示保存失败', async () => {
  const { registrations } = await loadBundle();
  const react = { ...ReactStub, useEffect(setup) {
    const index = hookIndex++;
    if (!hookSlots[index]) { hookSlots[index] = true; setup(); }
  } };
  const client = registrations[0].factory(name => name === 'react' ? react : factoryRequire(name));
  const registered = [], calls = [];
  let saved = false, fail = false, recoverCrashes = true, nativeRecovery = false;
  const ctx = makeCtx(registered, []);
  ctx.connection.rpc.call = async (channel, method, payload) => {
    calls.push([channel, method]);
    if (method === 'restart/set-preferences') {
      if (fail) throw Error('save failed');
      saved = payload.preferRestart ?? saved;
      recoverCrashes = payload.recoverCrashes ?? recoverCrashes;
    }
    return { ok: true, value: { available: true, preferRestart: saved, recoverCrashes, nativeRecovery } };
  };
  client.apply(ctx);
  const row = registered.find(({ entry }) => entry.name === 'settings.general.item' && entry.id === 'session-telecom-restart');
  const props = row.entry.inject();
  const render = () => { hookIndex = 0; return row.component(props); };
  hookSlots = [];
  assert.equal(render(), null);
  await new Promise(resolve => setImmediate(resolve));
  const select = () => render().props.children[0].props.children[1];
  assert.equal(select().props.value, 'stay');
  await select().props.onChange({ target: { value: 'restart' } });
  assert.equal(select().props.value, 'restart');
  const recoverySelect = () => render().props.children[3].props.children[0].props.children[1];
  assert.equal(recoverySelect().props.value, 'on');
  await recoverySelect().props.onChange({ target: { value: 'off' } });
  assert.equal(recoverySelect().props.value, 'off');
  assert.equal(select().props.value, 'restart');
  nativeRecovery = true;
  await select().props.onChange({ target: { value: 'restart' } });
  assert.equal(recoverySelect(), false);
  assert.match(render().props.children[3].props.children[1].props.children, /官方/);
  fail = true;
  await select().props.onChange({ target: { value: 'stay' } });
  assert.equal(select().props.value, 'restart');
  assert.equal(render().props.children[2].props.role, 'alert');
  assert.deepEqual(calls.map(call => call[1]), ['restart/preferences', ...Array(4).fill('restart/set-preferences')]);
  assert.ok(calls.every(call => call[0] === '/dsh-session-telecom'));
});

test('菜单行：发送消息到会话…点击后关闭菜单并打开模态', async () => {
  const { registrations } = await loadBundle();
  const moduleExports = registrations[0].factory(factoryRequire);
  const registered = [];
  moduleExports.apply(makeCtx(registered, []));
  const sendRow = registered.find((row) => row.entry.id === 'session-toolkit-send-message');
  assert.ok(sendRow !== undefined);

  const closed = [];
  const tree = renderComponent(sendRow.component, {
    sessionId: 'session-abc-123',
    displayTitle: '示例会话',
    t: undefined,
    useMenuOpenState: () => [false, (value) => closed.push(value)],
  });
  assert.equal(tree.type, 'div');
  const button = tree.props.children;
  assert.equal(button.props.role, 'menuitem');
  assert.equal(button.props.disabled, false);
  // 图标（svg）+ 文案（span）
  const children = Array.isArray(button.props.children) ? button.props.children : [button.props.children];
  assert.equal(children.length, 2, '一行 = 图标 + 文案');
  const labelSpan = children.find((child) => child?.type === 'span' && typeof child.props.children === 'string');
  assert.ok(labelSpan !== undefined, '文案要用 span 渲染');
  assert.match(labelSpan.props.children, /发送消息到会话/);

  assert.doesNotThrow(() => button.props.onClick({ preventDefault() {}, stopPropagation() {} }));
  assert.deepEqual(closed, [false], '应当先关闭菜单，再打开模态');
});

test('菜单行：sessionId 缺失时置灰', async () => {
  const { registrations } = await loadBundle();
  const moduleExports = registrations[0].factory(factoryRequire);
  const registered = [];
  moduleExports.apply(makeCtx(registered, []));
  const sendRow = registered.find((row) => row.entry.id === 'session-toolkit-send-message');
  assert.ok(sendRow !== undefined);

  const tree = renderComponent(sendRow.component, { sessionId: undefined, t: undefined });
  const button = tree.props.children;
  assert.equal(button.props.disabled, true, '拿不到 sessionId 必须置灰');
  assert.doesNotThrow(() => button.props.onClick({ preventDefault() {}, stopPropagation() {} }));
});

// Run against the desktop ASAR with ELECTRON_RUN_AS_NODE=1. The real browser
// transport serializes requests and parses replies, but never leaves this VM.
test('DSH 0.4 browser modules accept the menu, overlay, settings and RPC responses', async t => {
  const modules = process.env.DSH_KERNEL_ROOT ??
    (process.env.DSH_TEST_RUNTIME && join(process.env.DSH_TEST_RUNTIME, 'node_modules'));
  if (!modules) return t.skip('Set DSH_KERNEL_ROOT or DSH_TEST_RUNTIME for the desktop client check');
  const host = (name, path) => readFile(join(modules, '@deepseek-ai', 'dsh-client-' + name, path), 'utf8');
  const { version } = JSON.parse(await host('connection', 'package.json'));
  assert.match(version, /^0\.4\./, 'Run against the supported desktop browser modules');
  async function browserModule(name, file) {
    let registration;
    vm.runInNewContext(await host(name, 'lib/' + file), {
      window: { __ModuleLoader__: { load: entry => { registration = entry; } } },
      crypto: globalThis.crypto, queueMicrotask, console,
    }, { filename: file });
    return registration.factory(factoryRequire);
  }
  const { SlotCore, standardHookPropName } = await browserModule('ui-slots', 'client.js');
  const { installConnection } = await browserModule('connection', 'client.browser.js');
  const slots = new SlotCore();
  const menu = 'sidebar.workspaces.session.menu.item';
  const overlay = 'shell.overlay';
  const general = 'settings.general.item';
  const children = {};
  for (const [slot, owner] of [[menu, 'ui-workspace'], [overlay, 'ui-layout'], [general, 'ui-settings-general']]) {
    assert.ok((await host(owner, 'lib/client.js')).includes(slot), owner + ' must still expose ' + slot);
    children[slot] = { kind: 'list', scope: 'root' };
  }
  slots.register({ name: 'root', children }, () => null);
  const ctx = makeCtx([], []);
  ctx.slots.register = slots.register.bind(slots);
  ctx.provide = (key, service) => { ctx[key] = service; };
  const route = sessionTelecomFetchHandler(SESSION_TELECOM_RPC_CHANNEL, async endpoint => {
    if (endpoint === 'sessions/list') return { sessions: [{ id: 'sample', billableTokens: 1200 }] };
    if (endpoint === 'restart/preferences') return { available: true, nativeRecovery: true };
    throw new Error('fixture failure');
  });
  installConnection(ctx, { transport: {
    fetch: (path, init) => route.fetch(new Request(new URL(path, 'http://dsh.internal/'), init)),
  } });
  const { registrations } = await loadBundle();
  const client = registrations[0].factory(factoryRequire);
  client.apply(ctx);
  const entry = key => {
    const entries = slots.entriesOfSlot(key);
    assert.equal(entries.length, 1, key);
    return entries[0];
  };
  let open = true;
  const row = entry(menu).component({
    sessionId: 'sample', displayTitle: 'Sample',
    [standardHookPropName('menuOpenState')]: () => [open, next => { open = next; }],
  });
  row.props.children.props.onClick();
  assert.equal(open, false);
  const dialog = entry(overlay).component(entry(overlay).inject());
  assert.equal(dialog.props.initialTargetId, 'sample');
  const list = await dialog.props.rpc('sessions/list', {});
  assert.equal(list.ok, true);
  assert.equal(client.describeSessionRow(list.value.sessions[0]).costText, '1.2k tok');
  const settings = await entry(general).inject().rpc('restart/preferences', {});
  assert.equal(settings.value.nativeRecovery, true);
  const failure = await dialog.props.rpc('sessions/send', {});
  assert.equal(failure.ok, false);
  assert.equal(failure.error.code, 'gateway/internal');
});
