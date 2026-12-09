import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import module from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// This test runs under DSH_NODE_EXECUTABLE with ELECTRON_RUN_AS_NODE=1 and DSH_INSTALL_DIR set,
// exercising real @deepseek-ai/dsh-llm, @deepseek-ai/dsh-llm-pi-ai, and @earendil-works/pi-ai.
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

test('Real DSH Core integration: DevinAdapter + PiAiAdapter + devin-wire stream', { skip: !hasDshRuntime }, async () => {
  const { LlmAdapter, LlmError, resolveRetryPolicy } = await import('@deepseek-ai/dsh-llm');
  const { PiAiAdapter } = await import('@deepseek-ai/dsh-llm-pi-ai');
  const { AssistantMessageEventStream, InMemoryCredentialStore, calculateCost } = await import('@earendil-works/pi-ai');

  const { PB, frame, fields, dec } = await import('../src/pb.mjs');
  const { createDevinAdapter } = await import('../src/devin-adapter.mjs');
  const { getModelRows, profileFor, SNAPSHOT_FAMILIES } = await import('../src/catalog.mjs');
  const { initialState } = await import('../src/state.mjs');

  const state = initialState();
  state.accounts.push({ id: 'a1', label: 'Test', authMode: 'api-key', credentialStored: true });
  state.activeAccountId = 'a1';
  state.modelSettings.a1 = {
    'gpt-6-sol': { toolsEnabled: false },
    'swe-2': { defaultReasoning: 'medium' }
  };

  const filtered = profileFor(state).models;
  assert.ok(filtered.some((model) => model.id === 'gpt-6-2-sol'));
  assert.ok(!filtered.some((model) => model.id === 'glm-5-3' || model.id === 'gpt-6-sol'));
  state.settings.hideLegacyModels = false; // continue exercising older route variants in the full catalog
  const profile = profileFor(state);
  const facts = new Map(getModelRows(state, 'a1').map((r) => [r.id, r]));

  let lastRequestUrl = '';
  let lastRequestPb = null;
  const mockFetch = async (url, init) => {
    lastRequestUrl = url;
    lastRequestPb = init.body.slice(5);
    const usagePb = new PB().varint(2, 12).varint(3, 5).varint(4, 0).varint(5, 8).done();
    const f1 = frame(new PB().str(9, 'thinking...').done());
    const f2 = frame(new PB().str(3, 'Hello from Devin!').done());
    const f3 = frame(new PB().varint(5, 1).bytes(7, usagePb).done());
    return new Response(
      new ReadableStream({
        start(ctl) {
          ctl.enqueue(f1);
          ctl.enqueue(f2);
          ctl.enqueue(f3);
          ctl.close();
        }
      }),
      { status: 200 }
    );
  };

  const adapter = createDevinAdapter(
    { LlmAdapter, LlmError, PiAiAdapter, InMemoryCredentialStore, AssistantMessageEventStream, calculateCost, resolveRetryPolicy },
    {
      profile,
      facts,
      resolveCredential: async () => ({ key: 'cog_test_token', server: 'https://server.codeium.com' }),
      resolveSidekickRun: (sid, id) => sid === 'sidekick-session' && id === 'swe-2-1'
        ? { modelUid: 'swe-2-1-medium', cascadeId: 'sidekick-cascade' }
        : undefined,
      keepalive: { enabled: false },
      fetchImpl: mockFetch
    }
  );

  // 1. listModels & resolveModel
  const models = await adapter.listModels('devin');
  assert.ok(models.some((model) => model.id === 'fusion'));
  assert.ok(models.some((model) => model.id === 'swe-2-1'));
  assert.equal(models.some((model) => model.id === 'claude-opus-4.6'), true);
  const resolved = await adapter.resolveModel('devin', 'gpt-6-sol');
  assert.ok(resolved.reasoning.efforts.some((e) => e.id === 'off'));

  // 5. 图片请求目标：直接构造 pi profile 时 maxImageBytes 是内部字段，须显式为每图 1 MiB，
  //    不能依赖 pi-ai 的回退常量。
  const imageTarget = adapter.imageRequestTarget('devin', 'swe-2-1', { width: 1200, height: 800, bytes: 4096 });
  assert.equal(imageTarget.maxImageBytes, 1048576);

  // 2. prepareCall + stream with explicit 'off' reasoningEffort -> maps to gpt-6-sol-none (tools disabled on gpt-6-sol)
  const prepared = await adapter.prepareCall('devin', 'gpt-6-sol');
  const chunks = [];
  for await (const ch of prepared.stream({
    provider: 'devin',
    model: 'gpt-6-sol',
    reasoningEffort: 'off',
    tools: [{ name: 'read', description: 'Read file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }]
  })) {
    chunks.push(ch);
  }
  assert.ok(lastRequestUrl.endsWith('/GetChatMessage'));
  const reqFields = fields(lastRequestPb);
  const modelUidField = reqFields.find((f) => f.num === 21);
  assert.equal(dec.decode(modelUidField.data), 'gpt-6-sol-none');
  assert.equal(reqFields.filter((f) => f.num === 10).length, 0);

  // 2b. swe-2 (toolsEnabled: true) forwards tools through PiAiAdapter TranscriptContext into field 10
  const prepSwe = await adapter.prepareCall('devin', 'swe-2');
  for await (const _ of prepSwe.stream({
    provider: 'devin',
    model: 'swe-2',
    tools: [{ name: 'read', description: 'Read file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }]
  })) {}
  const sweFields = fields(lastRequestPb);
  const toolFields = sweFields.filter((f) => f.num === 10);
  assert.equal(toolFields.length, 1);
  assert.equal(dec.decode(fields(toolFields[0].data).find((x) => x.num === 1).data), 'read');

  // 2c. Actual Core passes the DSH child session id to the adapter; use the assigned UID verbatim.
  const prepSidekick = await adapter.prepareCall('devin', 'swe-2-1');
  for await (const _ of prepSidekick.stream({
    provider: 'devin', model: 'swe-2-1', sessionId: 'sidekick-session', reasoningEffort: 'high',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }]
  })) {}
  const childFields = fields(lastRequestPb);
  assert.equal(dec.decode(childFields.find((f) => f.num === 21).data), 'swe-2-1-medium');
  assert.equal(dec.decode(childFields.find((f) => f.num === 16).data), 'sidekick-cascade');

  assert.ok(chunks.some((c) => c.type === 'reasoning-delta' && c.text === 'thinking...'));
  assert.ok(chunks.some((c) => c.type === 'text-delta' && c.text === 'Hello from Devin!'));
  const finish = chunks.find((c) => c.type === 'finish');
  assert.equal(finish?.reason?.kind, 'stop');
  assert.equal(chunks.find((c) => c.type === 'usage')?.usage?.cacheReadTokens, 8);

  // 3. Also test tool call blocking when toolsEnabled === false
  const toolFetch = async () => {
    const tc = new PB().str(1, 'call_1').str(2, 'Bash').bytes(3, '{"cmd":"ls"}').done();
    const f1 = frame(new PB().bytes(6, tc).varint(5, 10).done());
    return new Response(
      new ReadableStream({
        start(ctl) {
          ctl.enqueue(f1);
          ctl.close();
        }
      }),
      { status: 200 }
    );
  };
  const blockedAdapter = createDevinAdapter(
    { LlmAdapter, LlmError, PiAiAdapter, InMemoryCredentialStore, AssistantMessageEventStream, calculateCost, resolveRetryPolicy },
    {
      profile,
      facts,
      resolveCredential: async () => ({ key: 'cog_test_token', server: 'https://server.codeium.com' }),
      keepalive: { enabled: false },
      fetchImpl: toolFetch
    }
  );
  await assert.rejects(async () => {
    for await (const _ of blockedAdapter.stream({
      provider: 'devin',
      model: 'gpt-6-sol',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Run' }] }]
    })) {}
  }, /工具调用/);
  blockedAdapter.dispose();
  adapter.dispose();

  state.settings.hideLegacyModels = true;
  state.catalogs.a1 = { families: SNAPSHOT_FAMILIES.filter((family) => family.uid === 'glm-5-3') };
  const emptyAdapter = createDevinAdapter(
    { LlmAdapter, LlmError, PiAiAdapter, InMemoryCredentialStore, AssistantMessageEventStream, calculateCost, resolveRetryPolicy },
    { profile: profileFor(state), facts: new Map(), resolveCredential: async () => ({ key: 'cog_test_token' }) }
  );
  try { assert.deepEqual(await emptyAdapter.listModels('devin'), []); }
  finally { emptyAdapter.dispose(); }

  // 4. Verify src/index.mjs exports & Config schema parse under real DSH runtime
  const hostMod = await import('../src/index.mjs');
  assert.equal(hostMod.name, 'dsh-devin-provider');
  assert.deepEqual(hostMod.inject, ['llm']);
  assert.equal(typeof hostMod.apply, 'function');
  const parsedCfg = hostMod.Config({});
  assert.equal(parsedCfg.statePath, '');
  assert.equal(parsedCfg.devinCliPath, '');

  // 5. Verify DSH plugin-manager / app-boot compatibility check passes for current host
  const boot = await import('@deepseek-ai/dsh-app-boot');
  const devinPkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const runtimeVersion = boot.getDshRuntimeVersion(process.env.DSH_INSTALL_DIR);
  assert.equal(boot.evaluatePluginCompatibility(devinPkg, {}, runtimeVersion), undefined);
});

test('Alpha 2 Core resolves the raw Fusion Sidekick tool schema only for Fusion', { skip: !hasDshRuntime }, async (t) => {
  const { Context } = await import('@deepseek-ai/cordis');
  const { ToolsService } = await import('@deepseek-ai/dsh-tools');
  if (typeof ToolsService?.prototype?.resolve !== 'function') return t.skip('requires the Alpha 2 tool resolver');
  const { registerFusionHandoff } = await import('../src/fusion-handoff.mjs');
  const root = new Context();
  const { SystemPrompt } = await import('@deepseek-ai/dsh-system-prompt');
  new SystemPrompt(root, {});
  const tools = new ToolsService(root);
  const parent = { id: 'test-agent' };
  const unregister = registerFusionHandoff({ tools, subagents: {
    getProvider: () => ({ capabilities: { agentOptions: true, depthLimit: true } }), resolveMaxDepth: () => 1, startActivation: () => {}
  } }, { live: () => ({ fusion: { sidekickUid: 'swe-2-1-medium' }, profile: {
    families: [{ uid: 'swe-2-1', models: [{ id: 'swe-2-1-medium' }] }], models: [{ id: 'swe-2-1' }]
  } }), runs: new Map(), resolveCredential: () => undefined });
  try {
    for (const model of ['fusion', 'swe-2-1']) {
      const step = await tools.resolve({ agent: parent, modelSelection: { provider: 'devin', model }, signal: new AbortController().signal });
      try {
        const tool = step.view(parent).get('devin_sidekick');
        assert.equal(Boolean(tool), model === 'fusion');
        if (tool) assert.deepEqual(tool.parameters.required, ['message']);
      } finally { step.dispose(); }
    }
  } finally { unregister(); }
});

test('当前 Core 回放保留实际快速 UID；会话美元估算独立于 Core 的 token-only 用量流', { skip: !hasDshRuntime }, async () => {
  const { LlmAdapter, LlmError, resolveRetryPolicy } = await import('@deepseek-ai/dsh-llm');
  const { PiAiAdapter } = await import('@deepseek-ai/dsh-llm-pi-ai');
  const { AssistantMessageEventStream, InMemoryCredentialStore, calculateCost } = await import('@earendil-works/pi-ai');
  const { DEFAULT_SERVER, PB, fields, dec, frame } = await import('../src/pb.mjs');
  const { initialState } = await import('../src/state.mjs');
  const { getModelRows, profileFor } = await import('../src/catalog.mjs');
  const { createDevinAdapter } = await import('../src/devin-adapter.mjs');
  const { createRecentUsage } = await import('../src/recent-usage.mjs');
  const state = initialState();
  state.activeAccountId = 'fixture';
  state.accounts.push({id:'fixture',authMode:'api-key',label:'Fixture'});
  const profile = profileFor(state);
  profile.pricingByUid = {'swe-2-1-medium-lightning': {input:5,output:25,cache:{read:0.5},source:'remote'}};
  const seen = createRecentUsage();
  const fetchImpl = async (url, {body}) => {
    assert.ok(url.endsWith('/GetChatMessage'));
    const uid = fields(body.subarray(5)).find(f => f.num === 21);
    assert.equal(dec.decode(uid.data), 'swe-2-1-medium-lightning');
    return new Response(frame(new PB().str(3,'OK').varint(5,1).bytes(7,new PB().varint(2,1000).varint(3,1000)).done()));
  };
  const adapter = createDevinAdapter({LlmAdapter,LlmError,PiAiAdapter,AssistantMessageEventStream,InMemoryCredentialStore,calculateCost,resolveRetryPolicy}, {
    profile, facts:new Map(getModelRows(state,'fixture').map(r=>[r.id,r])), fetchImpl,
    resolveCredential:async()=>({key:'fixture',server:DEFAULT_SERVER}), resolveFastMode:()=>true,
    onRequestUsage: sample=>seen.record(sample)
  });
  try {
    const chunks=[];
    for await (const chunk of adapter.stream({provider:'devin',model:'swe-2-1',reasoningEffort:'medium',sessionId:'offline-session',
      messages:[{role:'user',content:[{type:'text',text:'fixture'}]}]})) chunks.push(chunk);
    assert.equal(chunks.find(c=>c.type==='usage')?.usage?.totalTokens,2000);
    const { estimatedUsd, ...record } = seen.get('offline-session');
    assert.deepEqual(record, {model:'swe-2-1',responseModel:'swe-2-1-medium-lightning',pricingState:'estimated'});
    assert.ok(Math.abs(estimatedUsd - 0.03) < 1e-12);
    assert.equal(chunks.find(c=>c.type==='finish')?.replayState?.response?.responseModel, 'swe-2-1-medium-lightning');
  } finally { adapter.dispose(); }
});
