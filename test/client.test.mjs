import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const readSource = (rel) => readFileSync(join(ROOT, rel), 'utf8');
const tick = (ms) => new Promise((r) => setTimeout(r, ms));

function createMiniReact() {
  const instances = new Map();
  const pendingEffects = [];
  let current = null;
  let dirty = false;

  const instanceOf = (path) => {
    let inst = instances.get(path);
    if (!inst) {
      inst = { state: [], refs: [], deps: [], callbacks: [], cleanups: [], index: 0 };
      instances.set(path, inst);
    }
    return inst;
  };
  const depsChanged = (inst, idx, deps) => {
    const prev = inst.deps[idx];
    if (!prev || !deps || prev.length !== deps.length) return true;
    return deps.some((d, i) => !Object.is(d, prev[i]));
  };
  function useState(initial) {
    const inst = current;
    const idx = inst.index++;
    if (!(idx in inst.state)) inst.state[idx] = typeof initial === 'function' ? initial() : initial;
    return [
      inst.state[idx],
      (v) => {
        const next = typeof v === 'function' ? v(inst.state[idx]) : v;
        if (!Object.is(next, inst.state[idx])) {
          inst.state[idx] = next;
          dirty = true;
        }
      }
    ];
  }
  function useRef(initial) {
    const inst = current;
    const idx = inst.index++;
    if (!(idx in inst.refs)) inst.refs[idx] = { current: initial };
    return inst.refs[idx];
  }
  function useCallback(fn, deps) {
    const inst = current;
    const idx = inst.index++;
    if (depsChanged(inst, idx, deps)) inst.callbacks[idx] = fn;
    inst.deps[idx] = deps ? [...deps] : undefined;
    return inst.callbacks[idx];
  }
  function useEffect(fn, deps) {
    const inst = current;
    const idx = inst.index++;
    if (!depsChanged(inst, idx, deps)) return;
    inst.deps[idx] = deps ? [...deps] : undefined;
    pendingEffects.push({ inst, idx, fn });
  }
  function useSyncExternalStore(_sub, getSnapshot) {
    return getSnapshot();
  }
  function createElement(type, props, ...children) {
    const flat = children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false);
    return { type, props: props || {}, children: flat };
  }
  function renderNode(node, path = '0') {
    if (!node || typeof node !== 'object') return node;
    if (typeof node.type === 'function') {
      const inst = instanceOf(path);
      inst.index = 0;
      const prev = current;
      current = inst;
      let rendered;
      try {
        rendered = node.type({ ...node.props, children: node.children });
      } finally {
        current = prev;
      }
      return renderNode(rendered, path + '>0');
    }
    return {
      ...node,
      children: node.children.map((c, i) => renderNode(c, `${path}.${i}`))
    };
  }
  async function flush(rootFactory) {
    let tree;
    for (let i = 0; i < 8; i++) {
      dirty = false;
      tree = renderNode(rootFactory());
      const effects = pendingEffects.splice(0, pendingEffects.length);
      for (const e of effects) {
        if (typeof e.inst.cleanups[e.idx] === 'function') e.inst.cleanups[e.idx]();
        e.inst.cleanups[e.idx] = e.fn();
      }
      await tick(5);
      if (!dirty && !pendingEffects.length) break;
    }
    return tree;
  }
  function unmountAll() {
    for (const inst of instances.values()) {
      for (const c of inst.cleanups) if (typeof c === 'function') c();
    }
  }
  return { React: { createElement, useState, useRef, useCallback, useEffect, useSyncExternalStore }, flush, unmountAll };
}

function findAll(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (pred(node)) out.push(node);
  for (const c of node.children ?? []) findAll(c, pred, out);
  return out;
}

function textOf(node) {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (!node || typeof node !== 'object') return '';
  return (node.children ?? []).map(textOf).join('');
}

// Exercise the shipped module-loader factory, using the same mini React/slot harness
// as the source tests above. npm test builds this file before running this suite.
function builtClientFixture(value, extra = {}) {
  const mini = createMiniReact();
  const entries = new Map();
  const calls = [];
  const cleanups = [];
  let bundle;
  const window = { __ModuleLoader__: { load: (x) => { bundle = x; } } };
  eval(readSource('lib/client.js'));
  assert.equal(bundle.id, 'dsh-devin-provider');
  const mod = bundle.factory((id) => { assert.equal(id, 'react'); return mini.React; });
  const ctx = {
    effect: (fn) => { const dispose = fn(); if (typeof dispose === 'function') cleanups.push(dispose); },
    get: (id) => id === 'locale' ? extra.locale : id === 'remote.devinProvider' ? {
      invoke: async (req) => { calls.push(req); return { ok: true, value: await value(req) }; }
    } : null,
    remote: { $mount: async () => () => {} },
    slots: {
      inject: (_id, fn) => fn(),
      register: (meta, comp) => { entries.set(meta.id, { meta, comp }); return () => {}; }
    },
    modelDirectories: { directoryFor: () => ({ store: { subscribe: () => () => {}, getSnapshot: () => ({ current: { provider: 'devin', model: extra.model || 'fusion' } }) } }) },
    inject: (deps, fn) => { if (deps.includes('modelDirectories')) fn(ctx); }
  };
  mod.apply(ctx);
  function render(id = 'devin-provider', sid) {
    const entry = entries.get(id);
    const props = entry.meta.inject(sid);
    return mini.flush(() => mini.React.createElement(entry.comp, props));
  }
  return { calls, render, dispose() { mini.unmountAll(); for (const fn of cleanups.reverse()) fn(); } };
}

const within = (tree, pred) => {
  const node = findAll(tree, pred)[0];
  assert.ok(node, `missing element: ${pred}`);
  return node;
};
const byButton = (tree, s) => within(tree, (n) => n.type === 'button' && textOf(n) === s);
const rowOf = (tree, id) => within(tree, (n) => n.props.className === 'ddp-row' && findAll(n, (m) => m.props.className === 'ddp-model-id' && textOf(m) === id).length > 0);
const freshFixture = () => ({
  revision: 'r1', enabled: true, activeAccountId: 'main',
  accounts: [{ id: 'main', label: 'Main', authMode: 'api-key', hasCredential: true }],
  catalogs: [{ accountId: 'main', source: 'remote', models: [] }], quotas: {}, settings: {},
  login: { state: 'idle' }
});

test('src/client.js mounts settings.section, renders quota/keepalive/models/accounts and invokes RPCs', async () => {
  const remote = readSource('src/remote.mjs').replace(/^export /gm, '');
  const client = readSource('src/client.js').replace(/^export /gm, '');
  const wrapped = `(require, React) => {\n'use strict';\n${remote}\n${client}\nreturn { name, inject, apply, DevinProviderSection };\n}`;
  const factory = eval(wrapped);
  const mini = createMiniReact();
  const mod = factory(() => mini.React, mini.React);

  const calls = [];
  const cachedQuota = {
    accountId: 'a1',
    state: 'ok',
    stale: true,
    updatedAt: new Date().toISOString(),
    windows: [{ kind: '1d', label: '每日额度', usedPercent: 10, remainingPercent: 90 }]
  };
  const refreshedQuota = {
    accountId: 'a1',
    state: 'ok',
    stale: false,
    updatedAt: new Date().toISOString(),
    windows: [{ kind: '1d', label: '每日额度', usedPercent: 20, remainingPercent: 80 }],
    overageBalance: '$5.00'
  };
  const snapshot = {
    revision: 'r1',
    route: 'devin',
    enabled: true,
    activeAccountId: 'a1',
    accounts: [{ id: 'a1', label: 'Devin Pro', displayName: 'u@example.com', authMode: 'oauth', hasCredential: true }],
    settings: { cacheKeepalive: { enabled: false, intervalSec: 285, maxPings: 6 }, serverUrl: '' },
    quotas: { a1: cachedQuota },
    fastSessionsCount: 1,
    catalogs: [
      {
        accountId: 'a1',
        count: 2,
        enabledCount: 2,
        source: 'remote',
        models: [
          {
            id: 'swe-2',
            name: 'SWE-2',
            free: true,
            pricingState: 'reported',
            fastTier: 'lightning',
            fastLabel: 'Lightning',
            fastCost: { input: 1, output: 5, cache: { read: 0.1 } },
            fastPricingState: 'partial',
            enabled: true,
            settings: {},
            defaults: { contextWindow: 262000, maxTokens: 128000, imageInput: true, toolsEnabled: true, reasoningEfforts: { medium: 'medium', high: 'high', max: 'max' }, defaultReasoning: null },
            effective: { contextWindow: 262000, maxTokens: 128000, imageInput: true, toolsEnabled: true, reasoningEfforts: { medium: 'medium', high: 'high', max: 'max' }, defaultReasoning: null }
          },
          {
            id: 'claude-opus-5-5',
            name: 'Claude Opus 5.5',
            free: false,
            cost: { input: 4, output: 20, cache: { read: 0.2, write: 1.5 } },
            pricingState: 'reported',
            fastTier: 'fast',
            fastLabel: 'Fast',
            fastCost: { input: 8, output: 40, cache: { read: 0.4, write: 3 } },
            fastPricingState: 'reported',
            enabled: true,
            settings: {},
            defaults: { contextWindow: 1000000, maxTokens: 128000, imageInput: true, toolsEnabled: true, reasoningEfforts: { medium: 'medium', high: 'high' }, defaultReasoning: null },
            effective: { contextWindow: 1000000, maxTokens: 128000, imageInput: true, toolsEnabled: true, reasoningEfforts: { medium: 'medium', high: 'high' }, defaultReasoning: null }
          }
        ]
      }
    ],
    login: { jobId: null, accountId: null, state: 'idle', message: '', url: null }
  };

  let slotEntry = null;
  const ctx = {
    effect(fn) { fn(); },
    get(name) {
      if (name === 'remote.devinProvider') {
        return {
          invoke: async (req) => {
            calls.push(req);
            if (req.op === 'read') return { ok: true, value: snapshot };
            if (req.op === 'readQuota') return { ok: true, value: refreshedQuota };
            if (req.op === 'pullQuota') {
              snapshot.quotas = { a1: refreshedQuota };
              return { ok: true, value: refreshedQuota };
            }
            if (req.op === 'saveSettings') {
              return { ok: true, value: { ...snapshot, revision: 'r2', settings: req.settings } };
            }
            return { ok: true, value: snapshot };
          }
        };
      }
      return null;
    },
    inject() {},
    remote: { $mount: async () => () => {} },
    slots: {
      inject: (_id, cb) => cb(),
      register: (meta, comp) => {
        slotEntry = { meta, comp };
        return () => {};
      }
    }
  };

  try {
    mod.apply(ctx);
    assert.equal(slotEntry.meta.id, 'devin-provider');
    assert.equal(slotEntry.meta.label(), 'Devin Provider');
    const injected = slotEntry.meta.inject();

    let tree = await mini.flush(() => mini.React.createElement(slotEntry.comp, injected));
    assert.ok(textOf(tree).includes('Devin Provider'));
    assert.ok(calls.some((c) => c.op === 'read'));
    // 打开设置时直接使用持久化 quotas 快照，绝不强行发起 pullQuota/quota 请求
    assert.equal(calls.some((c) => c.op === 'pullQuota' || c.op === 'quota'), false);
    assert.ok(textOf(tree).includes('90%'));

    // 模型名称下方直接展示标准/快速价格标签，不再渲染重复的「模型价格表」独立区块
    assert.equal(textOf(tree).includes('模型价格表'), false);
    assert.ok(textOf(tree).includes('标准免费'));
    assert.ok(textOf(tree).includes('⚡ Lightning · 输入 $1 · 缓存读 $0.1 · 输出 $5 · 部分未报价'));
    assert.ok(textOf(tree).includes('标准 · 输入 $4 · 缓存读 $0.2 · 缓存写 $1.5 · 输出 $20'));
    assert.ok(textOf(tree).includes('⚡ Fast · 输入 $8 · 缓存读 $0.4 · 缓存写 $3 · 输出 $40'));
    assert.ok(textOf(tree).includes('按会话独立设置'));

    // 点击「刷新额度」触发解耦后的 pullQuota，且不泄露事件循环引用
    const quotaBtn = findAll(tree, (n) => n.type === 'button' && textOf(n).includes('刷新额度'))[0];
    assert.ok(quotaBtn);
    const fakeEvent = { target: { __reactFiber: null } };
    fakeEvent.target.__reactFiber = fakeEvent;
    quotaBtn.props.onClick(fakeEvent);
    tree = await mini.flush(() => mini.React.createElement(slotEntry.comp, injected));
    assert.doesNotThrow(() => JSON.stringify(calls));
    assert.equal(calls.find((c) => c.op === 'pullQuota')?.force, true);
    assert.ok(textOf(tree).includes('80%'));
    assert.ok(textOf(tree).includes('$5.00'));

    // Save keepalive settings
    const saveSettingsBtn = findAll(tree, (n) => n.type === 'button' && textOf(n).includes('保存保活与服务设置'))[0];
    assert.ok(saveSettingsBtn);
    saveSettingsBtn.props.onClick();
    tree = await mini.flush(() => mini.React.createElement(slotEntry.comp, injected));
    assert.ok(calls.some((c) => c.op === 'saveSettings'));
  } finally {
    mini.unmountAll();
  }
});

test('Model catalog defaults to filtering legacy models, sorts enabled models first, and toggles setHideLegacyModels', async () => {
  const remote = readSource('src/remote.mjs').replace(/^export /gm, '');
  const client = readSource('src/client.js').replace(/^export /gm, '');
  const wrapped = `(require, React) => {\n'use strict';\n${remote}\n${client}\nreturn { name, inject, apply };\n}`;
  const mini = createMiniReact();
  const mod = eval(wrapped)(() => mini.React, mini.React);

  const calls = [];
  let hideLegacy = true;
  let onlyOld = false;
  const makeModel = (id, name, { enabled = true, legacy = false } = {}) => ({
    id,
    name,
    free: false,
    legacy,
    enabled,
    settings: enabled ? {} : { enabled: false },
    defaults: { contextWindow: 262144, maxTokens: 65536, imageInput: true, toolsEnabled: true, reasoningEfforts: { medium: 'medium', high: 'high' }, defaultReasoning: null },
    effective: { contextWindow: 262144, maxTokens: 65536, imageInput: true, toolsEnabled: true, reasoningEfforts: { medium: 'medium', high: 'high' }, defaultReasoning: null }
  });
  const makeSnapshot = () => ({
    revision: hideLegacy ? 'r-on' : 'r-off',
    route: 'devin',
    enabled: true,
    activeAccountId: 'a1',
    accounts: [{ id: 'a1', label: 'Devin', displayName: 'u@example.com', authMode: 'oauth', hasCredential: true }],
    settings: { cacheKeepalive: { enabled: false, intervalSec: 285, maxPings: 6 }, serverUrl: '', hideLegacyModels: hideLegacy },
    quotas: {},
    fastSessionsCount: 0,
    catalogs: [{
      accountId: 'a1',
      count: onlyOld ? 1 : 4,
      source: 'remote',
      // 故意把已停用模型放在前面，验证前端渲染仍保证已启用置顶
      models: onlyOld ? [makeModel('glm-5-3', 'GLM-5.3', { legacy: true })] : [
        makeModel('gpt-6-2-sol', 'GPT-6.2 Sol', { enabled: false, legacy: false }),
        makeModel('swe-2-1', 'SWE-2.1', { enabled: true, legacy: false }),
        makeModel('claude-opus-4.6', 'Claude Opus 4.6', { enabled: true, legacy: true }),
        makeModel('claude-opus-5-5', 'Claude Opus 5.5', { enabled: true, legacy: false })
      ]
    }],
    login: { jobId: null, accountId: null, state: 'idle', message: '', url: null }
  });

  let slotEntry = null;
  const ctx = {
    effect(fn) { fn(); },
    get(name) {
      if (name === 'remote.devinProvider') {
        return {
          invoke: async (req) => {
            calls.push(req);
            if (req.op === 'setHideLegacyModels') hideLegacy = Boolean(req.enabled);
            return { ok: true, value: makeSnapshot() };
          }
        };
      }
      return null;
    },
    inject() {},
    remote: { $mount: async () => () => {} },
    slots: {
      inject: (_id, cb) => cb(),
      register: (meta, comp) => { slotEntry = { meta, comp }; return () => {}; }
    }
  };

  try {
    mod.apply(ctx);
    const injected = slotEntry.meta.inject();
    let tree = await mini.flush(() => mini.React.createElement(slotEntry.comp, injected));

    // 默认开启最新代筛选。
    const filterSwitch = findAll(tree, (n) => n.type === 'input' && n.props?.['aria-label'] === '仅显示最新代')[0];
    assert.ok(filterSwitch, '应渲染「仅显示最新代」开关');
    assert.equal(filterSwitch.props.checked, true);

    const renderedIds = (t) => findAll(t, (n) => n.props?.className === 'ddp-model-id').map(textOf);
    // 最新代已启用模型排在停用的 GPT-6.2 Sol 前。
    assert.deepEqual(renderedIds(tree), ['swe-2-1', 'claude-opus-5-5', 'gpt-6-2-sol']);
    assert.equal(textOf(tree).includes('Claude Opus 4.6'), false);

    // 关闭筛选后恢复完整目录，且已启用模型依然排在前面。
    filterSwitch.props.onChange({ target: { checked: false } });
    tree = await mini.flush(() => mini.React.createElement(slotEntry.comp, injected));
    assert.ok(calls.some((c) => c.op === 'setHideLegacyModels' && c.enabled === false));
    assert.deepEqual(renderedIds(tree), ['swe-2-1', 'claude-opus-4.6', 'claude-opus-5-5', 'gpt-6-2-sol']);
    assert.ok(textOf(tree).includes('非当前代'));

    onlyOld = true;
    findAll(tree, (n) => n.type === 'input' && n.props?.['aria-label'] === '仅显示最新代')[0].props.onChange({ target: { checked: true } });
    tree = await mini.flush(() => mini.React.createElement(slotEntry.comp, injected));
    assert.deepEqual(renderedIds(tree), []);
    assert.ok(textOf(tree).includes('当前账号目录暂无已核实的最新代模型'));
    const showAll = findAll(tree, (n) => n.type === 'button' && textOf(n) === '显示全部模型')[0];
    assert.ok(showAll);
    showAll.props.onClick();
    tree = await mini.flush(() => mini.React.createElement(slotEntry.comp, injected));
    assert.deepEqual(renderedIds(tree), ['glm-5-3']);
  } finally {
    mini.unmountAll();
  }
});

test('FusionPillEntry shows lightning button only for fast-capable models and toggles setFastMode', async () => {
  const remote = readSource('src/remote.mjs').replace(/^export /gm, '');
  const client = readSource('src/client.js').replace(/^export /gm, '');
  const wrapped = `(require, React) => {\n'use strict';\n${remote}\n${client}\nreturn { name, inject, apply };\n}`;
  const mini = createMiniReact();
  const mod = eval(wrapped)(() => mini.React, mini.React);

  const calls = [];
  const fastBySession = {};
  let currentModel = 'swe-2';
  const baseSnap = (sid) => ({
    revision: 'r1',
    route: 'devin',
    enabled: true,
    activeAccountId: 'a1',
    fastMode: Boolean(sid && fastBySession[sid]),
    fastModels: {
      'swe-2': { tier: 'lightning', label: 'Lightning', efforts: ['medium', 'high', 'max'] },
      fusion: { tier: 'fast', label: 'Fast', efforts: [] }
    },
    fusion: {
      source: 'cli', state: 'listed', handoffAvailable: true,
      config: { lead: 'claude-opus-5-5', leadEffort: 'medium', sidekick: 'swe-2', sidekickEffort: 'medium' },
      options: {
        leads: [{
          id: 'claude-opus-5-5', name: 'Claude Opus 5.5', variants: [
            { effort: 'medium', sidekicks: [{ id: 'swe-2', efforts: ['medium'], fastEfforts: [] }] },
            { effort: 'high', sidekicks: [{ id: 'gpt-6-luna', efforts: ['high'], fastEfforts: ['high'] }] }
          ]
        }],
        sidekicks: [
          { id: 'swe-2', name: 'SWE-2', efforts: ['medium', 'high'] },
          { id: 'gpt-6-luna', name: 'GPT-6 Luna', efforts: ['high'] }
        ]
      }
    }
  });

  let pillEntry = null;
  const scope = {
    effect(fn) { fn(); },
    modelDirectories: {
      directoryFor: () => ({
        store: {
          subscribe: () => () => {},
          getSnapshot: () => ({ current: { provider: 'devin', model: currentModel } })
        }
      })
    },
    slots: {
      inject: (_id, cb) => cb(),
      register: (meta, comp) => { pillEntry = { meta, comp }; return () => {}; }
    }
  };
  const ctx = {
    effect(fn) { fn(); },
    get(name) {
      if (name === 'remote.devinProvider') {
        return {
          invoke: async (req) => {
            calls.push(req);
            if (req.op === 'setFastMode' && req.sessionId) fastBySession[req.sessionId] = Boolean(req.enabled);
            return { ok: true, value: baseSnap(req.sessionId) };
          }
        };
      }
      return null;
    },
    inject(deps, fn) {
      if (deps.includes('modelDirectories')) fn(scope);
    },
    remote: { $mount: async () => () => {} },
    slots: { inject: (_id, cb) => cb(), register: () => () => {} }
  };

  try {
    mod.apply(ctx);
    assert.equal(pillEntry.meta.id, 'devin-fusion');
    const injected1 = pillEntry.meta.inject('sess-1');
    const injected2 = pillEntry.meta.inject('sess-2');
    assert.equal(injected1.sessionId, 'sess-1');

    const hasClass = (node, token) => String(node?.props?.className || '').split(/\s+/).includes(token);
    // 1) swe-2 supports Lightning: shows ⚡ button only (NO Fusion selector bar until fusion model is selected)
    let tree = await mini.flush(() => mini.React.createElement(pillEntry.comp, injected1));
    const fastBtn = findAll(tree, (n) => n.type === 'button' && hasClass(n, 'ddp-fast-btn'))[0];
    assert.ok(fastBtn, 'swe-2 应显示 ⚡ 按钮');
    assert.equal(findAll(tree, (n) => n.type === 'button' && hasClass(n, 'ddp-fusion-trigger')).length, 0, '非 Fusion 模型不应显示 Fusion 模式选择条');
    assert.equal(fastBtn.props['aria-pressed'], false);

    fastBtn.props.onClick();
    tree = await mini.flush(() => mini.React.createElement(pillEntry.comp, injected1));
    assert.ok(calls.some((c) => c.op === 'setFastMode' && c.sessionId === 'sess-1' && c.enabled === true));
    const fastBtnOn = findAll(tree, (n) => n.type === 'button' && hasClass(n, 'ddp-fast-btn'))[0];
    assert.equal(fastBtnOn.props['aria-pressed'], true);

    // 切换至另一个会话 sess-2 时必须独立，不继承 sess-1 的 ⚡ 开关
    tree = await mini.flush(() => mini.React.createElement(pillEntry.comp, injected2));
    const fastBtnS2 = findAll(tree, (n) => n.type === 'button' && hasClass(n, 'ddp-fast-btn'))[0];
    assert.equal(fastBtnS2.props['aria-pressed'], false);

    // 2) Unsupported non-fusion model hides both ⚡ button and Fusion trigger completely
    currentModel = 'kimi-k3';
    tree = await mini.flush(() => mini.React.createElement(pillEntry.comp, injected1));
    assert.equal(tree, null, '不支持快速模式且非 Fusion 模型时应完全隐藏药丸');
    assert.equal(findAll(tree, (n) => n.type === 'button' && hasClass(n, 'ddp-fast-btn')).length, 0);
    assert.equal(findAll(tree, (n) => n.type === 'button' && hasClass(n, 'ddp-fusion-trigger')).length, 0);

    // fastModels.fusion alone is not evidence that the selected pair supports fast.
    currentModel = 'fusion';
    tree = await mini.flush(() => mini.React.createElement(pillEntry.comp, injected1));
    assert.equal(findAll(tree, (n) => n.type === 'button' && hasClass(n, 'ddp-fast-btn')).length, 0);
    const pillTriggerActive = findAll(tree, (n) => n.type === 'button' && hasClass(n, 'ddp-fusion-trigger'))[0];
    assert.ok(pillTriggerActive);
    assert.equal(pillTriggerActive.props['data-active'], 'true');
    assert.equal(textOf(pillTriggerActive), 'Claude Opus 5.5 + SWE-2');
    assert.equal(textOf(pillTriggerActive).includes('Fusion:'), false);
    pillTriggerActive.props.onClick();
    tree = await mini.flush(() => mini.React.createElement(pillEntry.comp, injected1));
    const popover = findAll(tree, (n) => hasClass(n, 'ddp-fusion-popover'))[0];
    assert.ok(popover, '点击 Fusion 药丸应展开统一样式的 .ddp-fusion-popover');
    assert.ok(findAll(popover, (n) => hasClass(n, 'ddp-pop-head')).length === 1);
    assert.ok(findAll(popover, (n) => hasClass(n, 'ddp-pop-close')).length === 1);
    assert.ok(textOf(popover).includes('Devin · Fusion'));
    assert.ok(textOf(popover).includes('Lead 主模型'));
    assert.ok(textOf(popover).includes('Sidekick 副模型'));
    assert.equal(textOf(popover).includes('本会话快速模式'), false, 'Fusion 弹窗内不应重复显示快速模式开关');
    assert.equal(findAll(popover, (n) => n.type === 'input' && n.props?.type === 'checkbox').length, 0);
    assert.ok(findAll(popover, (n) => hasClass(n, 'ddp-pop-foot')).length === 1);
    // 官方组合表限制：Lead 的 sidekick 下拉只保留允许项，未允许的 sidekick 不出现
    assert.ok(textOf(popover).includes('SWE-2'));
    assert.equal(textOf(popover).includes('GPT-6 Luna'), false, '未在该 Lead 官方搭配中的 sidekick 不应出现在下拉');
    assert.equal(textOf(popover).includes('支持 ⚡ 快速模式'), false, '当前 sidekick 没有 fast 组合时不显示快速模式提示');
    findAll(popover, (n) => n.type === 'select')[1].props.onChange({ target: { value: 'high' } });
    tree = await mini.flush(() => mini.React.createElement(pillEntry.comp, injected1));
    const changed = findAll(tree, (n) => hasClass(n, 'ddp-fusion-popover'))[0];
    assert.deepEqual(findAll(changed, (n) => n.type === 'select').map(n => n.props.value), ['claude-opus-5-5', 'high', 'gpt-6-luna', 'high']);
    assert.ok(textOf(changed).includes('目录列出 ⚡ Fast'));

    // 切离 fusion 模型时自动收起弹窗并隐藏选择条
    currentModel = 'swe-2';
    tree = await mini.flush(() => mini.React.createElement(pillEntry.comp, injected1));
    assert.equal(findAll(tree, (n) => hasClass(n, 'ddp-fusion-trigger')).length, 0);
    assert.equal(findAll(tree, (n) => hasClass(n, 'ddp-fusion-popover')).length, 0);

    currentModel = 'fusion';
    tree = await mini.flush(() => mini.React.createElement(pillEntry.comp, injected1));
    findAll(tree, (n) => n.type === 'button' && hasClass(n, 'ddp-fusion-trigger'))[0].props.onClick();
    tree = await mini.flush(() => mini.React.createElement(pillEntry.comp, injected1));
    let popoverAgain = findAll(tree, (n) => hasClass(n, 'ddp-fusion-popover'))[0];
    assert.equal(findAll(popoverAgain, (n) => hasClass(n, 'ddp-pop-btn-primary'))[0].props.disabled, true);
    findAll(popoverAgain, (n) => n.type === 'select')[1].props.onChange({ target: { value: 'high' } });
    tree = await mini.flush(() => mini.React.createElement(pillEntry.comp, injected1));
    popoverAgain = findAll(tree, (n) => hasClass(n, 'ddp-fusion-popover'))[0];
    const saveBtn = findAll(popoverAgain, (n) => n.type === 'button' && hasClass(n, 'ddp-pop-btn-primary'))[0];
    assert.ok(saveBtn);
    saveBtn.props.onClick();
    tree = await mini.flush(() => mini.React.createElement(pillEntry.comp, injected1));
    assert.ok(calls.some((c) => c.op === 'saveFusion'));
    assert.equal(findAll(tree, (n) => hasClass(n, 'ddp-fusion-popover')).length, 0);
  } finally {
    mini.unmountAll();
  }
});

test('CLIENT_STYLES keeps pill typography compact and popover right-aligned without fixed offset drift', async () => {
  const { readFile } = await import('node:fs/promises');
  const src = await readFile(new URL('../src/client.js', import.meta.url), 'utf8');
  assert.ok(src.includes(':where(.ddp-fusion-wrap,.ddp-fusion-popover) :is(button,select,input)'), '基础字体重置应使用 :where 零权重');
  assert.ok(src.includes('.ddp-fusion-trigger{display:inline-flex;align-items:center;gap:6px;min-height:24px;max-width:min(46vw,240px);padding:3px 10px 3px 8px;border-radius:999px;border:1px solid rgba(128,128,128,.3);background:transparent;color:inherit;font-size:11.5px;'));
  assert.ok(src.includes('.ddp-fusion-popover{position:absolute;bottom:calc(100% + 6px);right:0;z-index:50;width:min(312px,calc(100vw - 24px))'));
  assert.equal(src.includes('font:12px/1.5 sans-serif'), false, '弹窗不应覆盖宿主字体族为 sans-serif');
  assert.equal(src.includes("position: 'fixed'"), false, '弹窗定位不应在未 portal 时强改 position: fixed 导致 Transform 祖先偏移裁切');
});

test('built settings distinguishes unknown, zero, conflicting and reference prices and router capabilities', async () => {
  const snap = freshFixture();
  const catalog = snap.catalogs[0];
  const adaptive = { id: 'adaptive', type: 'adaptive', source: 'cli', cached: true, routerUid: 'adaptive',
    pricingState: 'unknown', enabled: true, settings: { imageInput: true, reasoningEfforts: { low: 'low' } },
    defaults: { contextWindow: 200000, maxTokens: 128000, imageInput: false }, effective: { contextWindow: 200000, maxTokens: 128000, imageInput: false } };
  catalog.models = [adaptive,
    { id: 'sparse', fastTier: 'fast', fastPricingState: 'unknown', pricingState: 'partial', cost: { cache: { write: 0 } } },
    { id: 'zeros', pricingState: 'reported', cost: { input: 0, output: 0, cache: { read: 0, write: 0 } } },
    { id: 'conflict', pricingState: 'unknown', pricingConflict: true, free: true, fastTier: 'fast', fastFree: true, fastPricingState: 'reported' },
    { id: 'old', free: true, cost: { output: 3 } }
  ];
  snap.quotas.main = { accountId: 'main', state: 'ok', windows: [{ kind: '1d', label: '重置窗口', resetsAt: '2024-01-01T12:00:00Z' }, { kind: 'acu', label: 'ACU', detail: { limit: 5, unit: 'ACUs' } }] };
  snap.lastAccountUsage = { model: 'adaptive', responseModel: 'assigned-model', pricingState: 'unknown', estimatedUsd: 0 };
  const f = builtClientFixture(() => structuredClone(snap));
  try {
    let t = await f.render();
    const quotas = within(t, (n) => n.props['aria-label'] === '订阅额度');
    assert.match(textOf(quotas), /额度余量未报告/);
    assert.match(textOf(quotas), /上限 5 ACUs/);
    assert.doesNotMatch(textOf(quotas), /额度充足|账号可用|\d+%|undefined|NaN/);
    assert.equal(findAll(quotas, (n) => n.props.className === 'ddp-quota-fill').length, 0);
    const usage = within(t, (n) => n.type === 'section' && textOf(n).includes('本地费用估算'));
    assert.match(textOf(usage), /当前账号最近一次有记录.*实际模型 assigned-model.*费用未知.*非账单、非累计/);
    assert.doesNotMatch(textOf(usage), /\$/);
    assert.match(textOf(rowOf(t, 'sparse')), /缓存写 \$0.*部分未报价.*⚡ fast · 价格未知/);
    assert.doesNotMatch(textOf(rowOf(t, 'sparse')), /输入 \$0|缓存读 \$0/);
    assert.doesNotMatch(textOf(rowOf(t, 'zeros')), /免费/);
    assert.match(textOf(rowOf(t, 'conflict')), /免费标记与报价冲突，费用未知.*⚡ fast免费/);
    assert.doesNotMatch(textOf(rowOf(t, 'conflict')), /标准免费|各档报价不一/);
    assert.match(textOf(rowOf(t, 'old')), /旧版缓存（来源未核实）/);
    assert.doesNotMatch(textOf(rowOf(t, 'old')), /标准免费/);
    assert.match(textOf(rowOf(t, 'adaptive')), /上游动态路由.*此前的 Adaptive 记录.*不能套用底层模型标价.*图片能力未确认/);
    assert.doesNotMatch(textOf(rowOf(t, 'adaptive')), /手动允许图片|目录标为纯文本|非当前代/);
    byButton(rowOf(t, 'adaptive'), '参数').props.onClick();
    t = await f.render();
    assert.match(textOf(rowOf(t, 'adaptive')), /不能手动开启.*不提供手动档位或快速开关/);
    assert.doesNotMatch(textOf(rowOf(t, 'adaptive')), /自定义 JSON 映射/);
    byButton(rowOf(t, 'adaptive'), '保存参数').props.onClick();
    t = await f.render();
    assert.deepEqual(f.calls.find((r) => r.op === 'saveModelSettings').settings, {});
    snap.lastAccountUsage = { model: 'sample', pricingState: 'free', estimatedUsd: 0 };
    catalog.source = 'local-snapshot';
    catalog.models = [{ id: 'sample', free: true, pricingState: 'unknown' }];
    byButton(t, '刷新').props.onClick();
    t = await f.render();
    assert.match(textOf(t), /内置参考（非账号目录）.*尚未确认此账号的模型权限/);
    assert.match(textOf(t), /估算 \$0/);
    assert.doesNotMatch(textOf(rowOf(t, 'sample')), /免费/);
    catalog.adaptiveState = 'unsupported';
    byButton(t, '刷新').props.onClick();
    t = await f.render();
    assert.match(textOf(t), /列出了 Adaptive，但这个路由的协议尚未验证/);
  } finally { f.dispose(); }
});

test('built account form rejects duplicate creates, distinguishes archived CLI and explains credential migration', async () => {
  const snap = freshFixture();
  snap.accounts[0].server = 'https://old.example.test';
  snap.accounts[0].boundServer = 'https://old.example.test';
  snap.accounts[0].loginServer = 'https://old.example.test';
  snap.defaultLoginServer = 'https://new.example.test';
  snap.accounts.push({ id: 'cli', authMode: 'cli', label: 'CLI', hasCredential: true, boundServer: 'https://cli.example.test' },
    { id: 'old-cli', authMode: 'cli', cliArchived: true, hasCredential: false, label: 'retired' });
  const f = builtClientFixture(() => structuredClone(snap));
  try {
    let t = await f.render();
    const select = within(t, (n) => n.props['aria-label'] === '当前使用账号');
    assert.equal(within(select, (n) => n.props.value === 'old-cli').props.disabled, true);
    assert.match(textOf(t), /只用一张卡跟随本机 Devin CLI 当前登录/);
    const archived = within(t, (n) => n.props.className === 'ddp-row' && textOf(n).includes('旧备注：retired'));
    assert.equal(byButton(archived, '使用此账号').props.disabled, true);
    assert.equal(byButton(archived, '编辑').props.disabled, false);
    const account = within(t, (n) => n.props.className === 'ddp-row' && textOf(n).includes('ID: main'));
    byButton(account, 'PKCE 登录').props.onClick();
    t = await f.render();
    assert.match(textOf(t), /不会新建账号卡.*用于本次登录的 API 地址：https:\/\/old.example.test/);
    byButton(t, '取消').props.onClick();
    t = await f.render();
    byButton(t, '浏览器登录新账号').props.onClick();
    t = await f.render();
    assert.match(textOf(t), /用于本次登录的 API 地址：https:\/\/new.example.test/);
    byButton(t, '取消').props.onClick();
    t = await f.render();
    byButton(t, '手动新增').props.onClick();
    t = await f.render();
    const input = (root, placeholder) => within(root, (n) => n.props.placeholder === placeholder);
    input(t, '例如 work-devin').props.onChange({ target: { value: 'main' } });
    t = await f.render();
    byButton(t, '保存账号').props.onClick();
    t = await f.render();
    assert.match(textOf(t), /ID 已存在/);
    assert.ok(!f.calls.some((r) => r.op === 'saveAccount'));
    input(t, '例如 work-devin').props.onChange({ target: { value: 'new' } });
    input(t, '例如 Devin 主号').props.onChange({ target: { value: 'New' } });
    within(t, (n) => n.type === 'input' && n.props.type === 'password').props.onChange({ target: { value: 'synthetic-test-only' } });
    t = await f.render();
    byButton(t, '保存账号').props.onClick();
    t = await f.render();
    assert.deepEqual(f.calls.filter((r) => r.op === 'saveAccount').map((r) => [r.account.id, r.createOnly]), [['new', true]]);
    byButton(within(t, (n) => n.props.className === 'ddp-row' && textOf(n).includes('ID: main')), '编辑').props.onClick();
    t = await f.render();
    input(t, '留空使用全局地址').props.onChange({ target: { value: 'https://new.example.test' } });
    t = await f.render();
    byButton(t, '保存账号').props.onClick();
    t = await f.render();
    assert.match(textOf(t), /原地址的凭据不会迁移/);
    assert.equal(f.calls.filter((r) => r.op === 'saveAccount').length, 1);
    within(t, (n) => n.props['aria-label'] === '全局 API 服务地址').props.onChange({ target: { value: 'https://new.example.test' } });
    t = await f.render();
    assert.match(textOf(t), /使用全局地址的凭据引用将在新地址发送同一引用的凭据/);
    assert.ok(!f.calls.some((r) => r.op === 'saveSettings'));
  } finally { f.dispose(); }
});

test('quota refresh uses one account snapshot across in-place CLI rotation and even after import failure', async () => {
  let serial = 1;
  const f = builtClientFixture((req) => {
    if (req.op === 'pullQuota') {
      serial = 2;
      return { accountId: 'cli', state: 'ok', windows: [{ kind: '1d', remainingPercent: 97 }] };
    }
    if (req.op === 'importCli') { serial = 3; throw new Error('synthetic CLI unavailable'); }
    const identity = serial === 1 ? 'Before' : 'After';
    return { ...freshFixture(), activeAccountId: 'cli',
      accounts: [{ id: 'cli', authMode: 'cli', identity: serial === 3 ? undefined : { email: identity }, hasCredential: serial !== 3 }],
      quotas: { cli: { accountId: 'cli', state: 'ok', windows: serial === 3 ? [] : [{ kind: '1d', remainingPercent: serial === 1 ? 61 : 32 }] } },
      ...(serial === 3 ? {} : { lastAccountUsage: { model: identity, pricingState: 'estimated', estimatedUsd: serial === 1 ? 0.33 : 0.021 } })
    };
  });
  try {
    let t = await f.render();
    assert.match(textOf(t), /61%/);
    byButton(t, '刷新额度').props.onClick();
    t = await f.render();
    assert.deepEqual(f.calls.map((r) => r.op), ['read', 'pullQuota', 'read']);
    assert.match(textOf(t), /32%/);
    assert.match(textOf(t), /After · 估算 \$0\.021/);
    assert.doesNotMatch(textOf(t), /Before|61%|97%|\$0\.33/);
    byButton(t, '同步本机 CLI 登录').props.onClick();
    t = await f.render();
    assert.deepEqual(f.calls.slice(-2).map((r) => r.op), ['importCli', 'read']);
    assert.match(textOf(t), /synthetic CLI unavailable/);
    assert.doesNotMatch(textOf(t), /After|32%|\$0\.021|本地费用估算/);
  } finally { f.dispose(); }
});

test('PKCE submits the API destination the user saw, including after createOnly adds a new card', async () => {
  const snap = freshFixture();
  snap.accounts[0].loginServer = 'https://first.example.test';
  snap.defaultLoginServer = 'https://first.example.test';
  const f = builtClientFixture((req) => {
    if (req.op === 'startLogin') return { state: 'idle' };
    if (req.op === 'saveAccount') snap.defaultLoginServer = 'https://after-create.example.test';
    return structuredClone(snap);
  });
  try {
    let t = await f.render();
    byButton(t, 'PKCE 登录').props.onClick();
    t = await f.render();
    snap.accounts[0].loginServer = 'https://changed.example.test';
    byButton(t, '刷新').props.onClick();
    t = await f.render();
    assert.match(textOf(t), /用于本次登录的 API 地址：https:\/\/first.example.test/);
    byButton(t, '确认生成登录链接').props.onClick();
    t = await f.render();
    byButton(t, '浏览器登录新账号').props.onClick();
    t = await f.render();
    byButton(t, '确认生成登录链接').props.onClick();
    await f.render();
    assert.deepEqual(f.calls.filter((r) => r.op === 'startLogin').map((r) => [r.accountId, r.expectedServer]), [
      ['main', 'https://first.example.test'], ['devin-1', 'https://first.example.test']
    ]);
    assert.equal(f.calls.find((r) => r.op === 'saveAccount')?.createOnly, true);
  } finally { f.dispose(); }
});

test('Fusion popover separates reference combinations, missing child and host handoff from current-session cost', async () => {
  const snap = freshFixture();
  const combo = { lead: 'planner', leadEffort: 'high', sidekick: 'helper', sidekickEffort: 'low' };
  snap.fusion = { config: combo, state: 'unconfirmed', source: 'local-snapshot', handoffAvailable: false,
    options: { leads: [{ id: 'planner', variants: [{ effort: 'high', sidekicks: [{ id: 'helper', efforts: ['low'], fastEfforts: ['low'] }] }] }],
      sidekicks: [{ id: 'helper', unavailable: 'disabled' }] } };
  snap.fastModels = { fusion: { label: 'Fast' } };
  snap.lastAccountUsage = { model: 'other-session', pricingState: 'free', estimatedUsd: 0 };
  const f = builtClientFixture((req) => ({ ...snap, ...(req.sessionId === 's1' ? { lastRequestUsage: { model: 'planner', pricingState: 'estimated', estimatedUsd: 0.000012 } } : {}) }));
  const pill = (id) => f.render('devin-fusion', id);
  try {
    let t = await pill('s1');
    const trigger = (tree) => within(tree, (n) => String(n.props.className).includes('ddp-fusion-trigger'));
    assert.equal(trigger(t).props['data-active'], 'false');
    assert.ok(!findAll(t, (n) => String(n.props.className).includes('ddp-fast-btn')).length);
    trigger(t).props.onClick();
    t = await pill('s1');
    assert.match(textOf(t), /未经账号确认.*未启用.*本会话最近一次有记录的调用.*估算 \$0\.000012.*本地 Sidekick 交接不可用/);
    assert.equal(within(t, (n) => n.type === 'option' && n.props.value === 'helper').props.disabled, true);
    assert.equal(byButton(t, '保存搭配').props.disabled, true);
    assert.doesNotMatch(textOf(t), /other-session|当前激活|支持 ⚡/);
    t = await pill('s2');
    trigger(t).props.onClick();
    t = await pill('s2');
    assert.doesNotMatch(textOf(t), /本会话最近一次|\$0|other-session/);
    snap.fusion = { ...snap.fusion, state: 'listed', source: 'cli', cached: true, handoffAvailable: true,
      options: { ...snap.fusion.options, sidekicks: [{ id: 'helper' }] } };
    t = await pill('s3');
    assert.ok(findAll(t, (n) => String(n.props.className).includes('ddp-fast-btn')).length);
    trigger(t).props.onClick();
    t = await pill('s3');
    assert.match(textOf(t), /沿用此前的组合缓存.*目录列出 ⚡ Fast/);
  } finally { f.dispose(); }
});
