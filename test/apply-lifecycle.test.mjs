import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import module from 'node:module';
import { pathToFileURL } from 'node:url';

// 与 core-integration.test.mjs 相同：从指定宿主解析真实 DSH Core 包。
const hasDshRuntime = Boolean(process.env.DSH_INSTALL_DIR);

if (hasDshRuntime) {
  const anchorUrl = pathToFileURL(join(process.env.DSH_INSTALL_DIR, 'package.json')).href;
  const loaderCode = `
    export async function resolve(specifier, context, nextResolve) {
      if (specifier.startsWith('@deepseek-ai/') || specifier.startsWith('@earendil-works/')) {
        return nextResolve(specifier, { ...context, parentURL: ${JSON.stringify(anchorUrl)} });
      }
      return nextResolve(specifier, context);
    }
  `;
  module.register('data:text/javascript;base64,' + Buffer.from(loaderCode).toString('base64'));
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, label, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(25);
  }
  throw new Error(`等待超时：${label}`);
}

test('插件卸载后重新启用仍注册 devin 模型路由（DSH 0.2.3-alpha.2）', { skip: !hasDshRuntime }, async () => {
  const { Context } = await import('@deepseek-ai/cordis');
  const { LlmRuntime } = await import('@deepseek-ai/dsh-llm');
  const { initialState } = await import('../src/state.mjs');
  const plugin = await import('../src/index.mjs');

  const root = new Context();
  const llm = new LlmRuntime(root, {});
  const dir = mkdtempSync(join(tmpdir(), 'devin-apply-'));
  const statePath = join(dir, 'state.json');
  const state = initialState();
  state.accounts.push({ id: 'a1', label: 'Test', authMode: 'api-key', credentialStored: true });
  state.activeAccountId = 'a1';
  writeFileSync(statePath, JSON.stringify(state));

  const providers = () => llm.listProviders().map((provider) => provider.id);
  const hasDevin = () => providers().includes('devin');

  // 统计插件运行期间创建的定时器：Cordis 4.2 不触发 dispose 事件，清理只能靠 fiber effect，
  // 定时器是否被回收是判断 controller.dispose() 真正执行的直接证据。
  const liveTimers = new Set();
  const baseline = liveTimers.size;
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  globalThis.setInterval = (...args) => {
    const id = realSetInterval(...args);
    liveTimers.add(id);
    return id;
  };
  globalThis.clearInterval = (id) => {
    liveTimers.delete(id);
    return realClearInterval(id);
  };

  try {
    const first = root.plugin(plugin, { statePath, devinCliPath: '' });
    try {
      await waitFor(hasDevin, '首次启用注册 devin 路由');
      await waitFor(() => liveTimers.size > baseline, '后台刷新定时器已启动');
    } finally {
      first.dispose();
    }
    await waitFor(() => !hasDevin(), '卸载后释放 devin 路由');
    await waitFor(() => liveTimers.size === baseline, '卸载后清理后台刷新定时器');

    // 宿主重载插件（例如桌面壳重新启用 bundle）后必须重新注册，且不能遗留旧定时器。
    const second = root.plugin(plugin, { statePath, devinCliPath: '' });
    try {
      await waitFor(hasDevin, '重新启用注册 devin 路由');
      const models = await llm.listModels('devin');
      for (const model of models) {
        assert.ok(model.contextWindow - model.maxTokens > 65536, `${model.id} 缺少压缩压力预算`);
      }
    } finally {
      second.dispose();
    }
    await waitFor(() => !hasDevin(), '第二次卸载后释放 devin 路由');
    await waitFor(() => liveTimers.size === baseline, '第二次卸载后清理后台刷新定时器');
    assert.deepEqual(providers(), []);
  } finally {
    globalThis.setInterval = realSetInterval;
    globalThis.clearInterval = realClearInterval;
  }
});

test('Alpha 3 Host offers Devin Sidekick only to agents on the active Fusion route', { skip: !hasDshRuntime }, async (t) => {
  const { Context } = await import('@deepseek-ai/cordis');
  const { LlmRuntime } = await import('@deepseek-ai/dsh-llm');
  const { default: SessionProjectionRegistry } = await import('@deepseek-ai/dsh-session-projection');
  const { default: SystemPrompt } = await import('@deepseek-ai/dsh-system-prompt');
  const { default: ToolRuntime, ToolsService } = await import('@deepseek-ai/dsh-tools');
  if (typeof ToolsService?.prototype?.setRoot !== 'function') return t.skip('requires Alpha 3 tool registries');
  const nativeRoot = await import('@deepseek-ai/dsh-tool-registry-native');
  const { ToolStep } = await import('@deepseek-ai/dsh-tools/pipeline');
  const { rmSync } = await import('node:fs');
  const { initialState } = await import('../src/state.mjs');
  const plugin = await import('../lib/index.mjs');

  const dir = mkdtempSync(join(tmpdir(), 'devin-fusion-alpha3-'));
  const root = new Context();
  t.after(async () => {
    await root.fiber.dispose();
    rmSync(dir, { recursive: true, force: true });
  });
  await root.plugin(SessionProjectionRegistry);
  await root.plugin(SystemPrompt, {});
  await root.plugin(ToolRuntime);
  await root.plugin(nativeRoot);
  const llm = new LlmRuntime(root, {});
  let spawnAvailable = true;
  root.provide('subagents', {
    getProvider: name => name === 'spawn' && spawnAvailable
      ? { capabilities: { agentOptions: true, depthLimit: true } } : undefined,
    startActivation: () => assert.fail('no credential or subagent should be used in the fixture')
  });

  const state = initialState();
  state.accounts.push({ id: 'a1', label: 'Test', authMode: 'api-key', credentialStored: true });
  state.activeAccountId = 'a1';
  state.fusion.a1 = { sidekick: 'swe-2-1' };
  const statePath = join(dir, 'state.json');
  writeFileSync(statePath, JSON.stringify(state));
  const fiber = root.plugin(plugin, { statePath, devinCliPath: '' });
  await waitFor(() => llm.listProviders().some(provider => provider.id === 'devin'), 'Devin route registered');

  let selection = { provider: 'devin', model: 'fusion' };
  const lead = { id: 'lead', model: { current: () => selection } };
  const child = { id: 'child', model: { current: () => ({ provider: 'devin', model: 'swe-2-1' }) } };
  const toolFor = agent => ToolStep.capture(root.tools, agent).declarations.find(tool => tool.name === 'devin_sidekick');
  const sidekick = toolFor(lead);
  assert.ok(sidekick, 'Fusion agent receives a Sidekick tool from the mounted plugin');
  assert.deepEqual(sidekick.parameters.required, ['message']);
  assert.equal(toolFor(child), undefined);
  assert.equal(root.tools.get('devin_sidekick', child), undefined);
  assert.equal(toolFor({ id: 'preset', model: 'fusion' }), undefined);
  selection = { provider: 'devin', model: 'swe-2-1' };
  assert.equal(toolFor(lead), undefined);
  selection = { provider: 'devin', model: 'fusion' };
  assert.equal(toolFor(lead), sidekick);
  spawnAvailable = false;
  assert.equal(toolFor(lead), undefined);
  spawnAvailable = true;
  assert.equal(toolFor(lead), sidekick);
  await fiber.dispose();
  assert.equal(toolFor(lead), undefined);
});
