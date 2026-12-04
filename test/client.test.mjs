import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = dirname(dirname(fileURLToPath(import.meta.url)));

/**
 * 浏览器半区的静态验收：不启浏览器、不装 React 渲染器，
 * 只把它当成"模块加载器眼里的一个 CJS 工厂"跑一遍，断言注册的东西对不对。
 */
function loadClient() {
  const source = readFileSync(join(root, 'client.js'), 'utf8');
  const captured = [];
  const fakeWindow = { __ModuleLoader__: { load: (entry) => captured.push(entry) } };

  const react = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (value) => [value, () => {}],
    useEffect: () => {},
  };

  const previous = globalThis.window;
  globalThis.window = fakeWindow;
  try {
    // eslint-disable-next-line no-new-func
    new Function('window', source)(fakeWindow);
  } finally {
    globalThis.window = previous;
  }

  assert.equal(captured.length, 1, 'client.js 应当只注册一个模块');
  const entry = captured[0];
  const exports = entry.factory((spec) => {
    if (spec === 'react') return react;
    throw new Error(`unexpected require: ${spec}`);
  });
  return { entry, exports };
}

test('client half registers under the package name', () => {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const { entry } = loadClient();
  assert.equal(entry.id, pkg.name, 'loader id 必须等于包名，否则宿主找不到它');
  assert.equal(pkg.exports['./client'], './client.js', 'package.json 必须导出 ./client');
  assert.equal(pkg.dsh.client.platform, 'web');
});

test('client half declares its services and the row key', () => {
  const { exports } = loadClient();
  assert.deepEqual(exports.inject, ['slots', 'locale']);
  assert.equal(exports.ROW_KEY, 'dsh-memory-atlas#memory-index');
  assert.deepEqual(exports.POLICIES, ['ask', 'conservative']);
});

test('apply registers the dictionary and the row config slot', () => {
  const { exports } = loadClient();
  const registered = [];
  const dictionaries = [];
  const ctx = {
    effect: (fn) => {
      const cleanup = fn();
      return typeof cleanup === 'function' ? cleanup : () => {};
    },
    locale: { register: (ns, dict) => { dictionaries.push({ ns, dict }); return () => {}; } },
    slots: {
      inject: (name, factory) => {
        const dispose = factory();
        return typeof dispose === 'function' ? dispose : () => {};
      },
      register: (options, component) => {
        registered.push({ options, component });
        return () => {};
      },
    },
  };

  exports.apply(ctx);

  assert.equal(dictionaries.length, 1);
  assert.equal(dictionaries[0].ns, 'dshMemoryMap');
  assert.ok(dictionaries[0].dict.zh && dictionaries[0].dict.en, '中英字典都要在');

  assert.equal(registered.length, 1);
  assert.equal(registered[0].options.name, 'plugins.row.config');
  assert.equal(registered[0].options.key, 'dsh-memory-atlas#memory-index');
  assert.equal(registered[0].options.locale, 'dshMemoryMap');
  assert.equal(typeof registered[0].component, 'function');
});

test('summary view is a short label, page view builds without throwing', () => {
  const { exports } = loadClient();
  const t = (key) => `«${key}»`;
  const summary = exports.RowConfig({ t, view: 'summary' });
  assert.equal(summary, '«summary»');

  const page = exports.RowConfig({
    t,
    view: 'page',
    form: { state: { status: 'ready', writable: true, revision: 7, value: { mergePolicy: 'ask' } }, mutate: async () => ({ ok: true }) },
  });
  assert.ok(page, '页面视图要能构造出来');
  assert.equal(page.props.form.state.revision, 7, 'form 要原样传给表单组件');

  // 没有 form 也不能崩，只给只读提示
  const bare = exports.RowConfig({ t, view: 'page' });
  assert.ok(bare, '缺 form 时仍要返回节点');
});

test('policyOp writes one volatile field and normalizes junk', () => {
  const { exports } = loadClient();
  assert.deepEqual(exports.policyOp('conservative'), [{ op: 'set', path: ['mergePolicy'], value: 'conservative' }]);
  assert.deepEqual(exports.policyOp('whatever'), [{ op: 'set', path: ['mergePolicy'], value: 'ask' }]);
  assert.equal(exports.normalize(undefined), 'ask');
  assert.equal(exports.readValue({ state: { value: { mergePolicy: 'conservative' } } }), 'conservative');
  assert.equal(exports.readValue({ state: { value: {} } }), 'ask');
  assert.equal(exports.readValue(undefined), 'ask');
});

test('editable guards status, writable and revision', () => {
  const { exports } = loadClient();
  assert.equal(exports.editable({ state: { status: 'ready', writable: true } }), true);
  assert.equal(exports.editable({ state: { status: 'loading', writable: true } }), false);
  assert.equal(exports.editable({ state: { status: 'ready', writable: false } }), false);
  assert.equal(exports.editable(undefined), false);
});
