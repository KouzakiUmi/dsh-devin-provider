import test from 'node:test';
import assert from 'node:assert/strict';
import { createDevinAdapter } from '../src/devin-adapter.mjs';
import { streamDevinChat } from '../src/devin-wire.mjs';
import { PB, dec, fields, frame } from '../src/pb.mjs';
import { keeping, stopAllKeepalive, useTimers } from '../src/keepalive.mjs';
import { requestPricing } from '../src/pricing.mjs';

class Capture {
  constructor() { this.result = new Promise((resolve) => { this.resolve = resolve; }); }
  push(event) { this.last = event; }
  end() { this.resolve(this.last); }
}

const server = 'https://server.example.test';
const key = 'test-credential';
const resolveCredential = async () => ({ key, server });
const context = { systemPrompt: 'System instruction', messages: [{ role: 'user', content: 'Synthetic input' }] };
const family = { uid: 'swe-test', models: [{ id: 'swe-test-high' }, { id: 'swe-test-high-lightning' }] };
const model = (id) => ({ id, provider: 'devin', api: 'openai-completions', cost: { input: 9999, output: 9999 } });
const confirmed = (input, output, read, write) => ({ input, output, cache: { read, write }, source: 'cli' });
const usage = (input = 1e6, output = 4e6, write = 2e6, read = 3e6) =>
  new PB().varint(2, input).varint(3, output).varint(4, write).varint(5, read);
const reply = (counters) => {
  const b = new PB().str(3, 'OK').varint(5, 1);
  if (counters) b.bytes(7, counters);
  return new Response(frame(b.done()));
};
const field = (bytes, tag) => fields(bytes).find((f) => f.num === tag);
const text = (bytes, tag) => field(bytes, tag)?.data && dec.decode(field(bytes, tag).data);
const assign = (actual, jwt = 'test-assignment') => new Response(new PB().bytes(1, new PB().str(1, jwt).str(2, actual)).done());

async function run(id, config = {}) {
  const records = [];
  const stream = streamDevinChat({ model: model(id), context, options: { sessionId: 'test-session' }, families: [family],
    resolveCredential, AssistantMessageEventStream: Capture, fetchImpl: async () => reply(usage()),
    onRequestUsage: (r) => records.push(r), ...config });
  return { terminal: await stream.result, records };
}

test('目录估算只选本次实际 UID：标准 / Fast / Fusion lead / Sidekick、4 类 token', async () => {
  const standard = 'swe-test-high', fast = 'swe-test-high-lightning', lead = 'claude-test-high-fast', child = 'swe-test-medium';
  const prices = { 'swe-test': confirmed(500, 500, 500, 500), fusion: confirmed(999, 999, 999, 999),
    [standard]: confirmed(1, 2, 3, 4), [fast]: confirmed(5, 6, 7, 8), [lead]: confirmed(9, 10, 11, 12), [child]: confirmed(0, 2, 0, 4) };
  const fusion = { routeUid: 'fusion-claude-test-high-sidekick-swe-test-medium', fastRouteUid: `fusion-${lead}-sidekick-${child}` };
  const cases = [
    ['swe-test', { requestedEffort: 'high' }, standard, 26],
    ['swe-test', { requestedEffort: 'high', fastMode: true }, fast, 66],
    ['fusion', { fusionConfig: fusion, fastMode: true }, lead, 106],
    ['swe-test', { sidekickRun: { cascadeId: 'child-cascade', modelUid: child, providerServer: server }, fastMode: true }, child, 16]
  ];
  for (const [requested, selection, actual, total] of cases) {
    let nChat = 0;
    const { terminal, records } = await run(requested, { ...selection, pricingByUid: prices, fetchImpl: async (url, init) => {
      assert.equal(init.redirect, 'error');
      if (url.endsWith('/AssignModel')) {
        assert.equal(text(init.body, 2), fusion.fastRouteUid);
        return assign(actual);
      }
      nChat++;
      const chat = init.body.subarray(5);
      assert.equal(text(chat, 21), actual);
      if (selection.sidekickRun) {
        assert.equal(text(chat, 16), 'child-cascade');
        assert.equal(text(chat, 26), undefined);
      }
      return reply(usage());
    } });
    assert.equal(nChat, 1);
    assert.equal(terminal.type, 'done');
    assert.equal(terminal.message.model, requested);
    assert.equal(terminal.message.responseModel, actual);
    assert.deepEqual(records.map((r) => [r.model, r.responseModel, r.priceUid, r.pricingState]), [[requested, actual, actual, 'estimated']]);
    assert.deepEqual(records[0].tokens, { input: 1e6, output: 4e6, cacheWrite: 2e6, cacheRead: 3e6, totalTokens: 10e6 });
    assert.equal(records[0].cost.total, total);
    assert.equal(terminal.message.usage.cost.total, total);
    assert.equal(terminal.message.usage.cost.totalFromProvider, false);
  }
});

test('缺任一已使用维度报价时总价未知；0、免费标签、缓存写价格及来源各自独立', () => {
  const tokens = { input: 1e6, output: 4e6, cacheRead: 3e6, cacheWrite: 2e6 };
  const price = (quote, override = tokens) => requestPricing({ pricingByUid: { exact: quote }, priceUid: 'exact', tokens: override });
  for (const q of [undefined, { source: 'cli', free: false }, { ...confirmed(9, 10, 11, 12), source: 'legacy-cache' },
    { source: 'local-snapshot', free: true }, { ...confirmed(1, 2, 3, 4), free: true }, { source: 'remote', input: '0' }]) {
    assert.deepEqual(price(q), { pricingState: 'unknown' });
  }
  const partial = price(confirmed(0, 2, 3, undefined));
  assert.equal(partial.pricingState, 'unknown');
  assert.deepEqual(partial.cost, { input: 0, output: 8, cacheRead: 9 });
  assert.equal(price(confirmed(0, 2, 3, undefined), { ...tokens, cacheWrite: 0 }).cost.total, 17);
  assert.equal(price(confirmed(0, 2, 3, 0)).cost.total, 17);
  assert.equal(price(confirmed(0, 0, 0, 0)).pricingState, 'estimated'); // a zero USD quote is not a free-tier declaration
  const free = price({ free: true, source: 'remote' });
  assert.equal(free.pricingState, 'free');
  assert.equal(free.cost.total, 0);
  assert.equal(price(confirmed(1, 2, 3, 4), null).pricingState, 'unknown');
  assert.deepEqual(requestPricing({ pricingByUid: Object.create({ exact: confirmed(1, 2, 3, 4) }), priceUid: 'exact', tokens }), { pricingState: 'unknown' });
});

test('委托给 pi 的只是精确计价 UID 和率，异常时只可回落到相同单价的数学计算', () => {
  const inputs = { pricingByUid: { exact: confirmed(1, 2, 3, 4) }, priceUid: 'exact', tokens: { input: 1e6, output: 1e6, cacheRead: 1e6, cacheWrite: 1e6 } };
  let received;
  const calculateCost = (m, u) => {
    received = [m, u.cacheWrite];
    return { ...m.cost, total: 10, totalFromProvider: true }; // even a helper cannot promote the catalog total to a billing statement
  };
  assert.deepEqual(requestPricing({ ...inputs, calculateCost }), { pricingState: 'estimated', cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total: 10 } });
  assert.deepEqual(received, [{ id: 'exact', cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 } }, 1e6]);
  assert.deepEqual(requestPricing({ ...inputs, calculateCost: () => { throw new Error(); } }), requestPricing(inputs));
});

test('Adaptive 成功：实际 UID 决定 Claude 签名与缓存编码；估价只用本账号 Adaptive 路由', async () => {
  const actual = 'claude-test-medium', jwt = 'opaque-test-assignment';
  const urls = [];
  let cascade;
  const config = { adaptive: { routerUid: 'adaptive' }, fastMode: true, context: { ...context, messages: [
    { role: 'user', content: 'First' },
    { role: 'assistant', responseModel: actual, content: [{ type: 'thinking', thinking: 'Prior thought', thinkingSignature: 'prior' }, { type: 'text', text: 'A' }] },
    { role: 'user', content: 'Final question' }
  ] }, fetchImpl: async (url, init) => {
    assert.equal(init.redirect, 'error');
    urls.push(url.split('/').at(-1));
    if (url.endsWith('/AssignModel')) {
      const b = init.body;
      assert.equal(text(b, 2), 'adaptive');
      assert.ok(cascade = text(b, 3));
      assert.equal(text(field(b, 5).data, 3), 'Final question');
      assert.equal(field(b, 6), undefined);
      return assign(actual, jwt);
    }
    const b = init.body.subarray(5);
    assert.equal(text(b, 16), cascade);
    assert.equal(text(b, 21), actual);
    assert.equal(text(b, 26), jwt);
    const prompts = fields(b).filter((f) => f.num === 3).map((f) => f.data);
    assert.ok(prompts.some((p) => text(p, 12) === 'prior'));
    assert.ok(prompts.some((p) => field(p, 8)));
    return new Response(frame(new PB().str(9, 'Think').str(10, 'sig-new').str(21, 'anthropic').str(3, 'OK').bytes(7, usage(1e6, 1e6, 0, 1e6)).done()));
  } };
  const expensiveBase = { [actual]: confirmed(10, 20, 30, 40) };
  const { terminal, records } = await run('adaptive', { ...config, pricingByUid: { ...expensiveBase, adaptive: confirmed(0.5, 2, 0.1, undefined) } });
  assert.deepEqual(urls, ['AssignModel', 'GetChatMessage']);
  assert.equal(terminal.type, 'done');
  assert.equal(terminal.message.content[0].thinkingSignature, 'sig-new');
  assert.equal(records[0].responseModel, actual);
  assert.equal(records[0].priceUid, 'adaptive');
  assert.equal(records[0].cost.total, 2.6);
  assert.doesNotMatch(JSON.stringify(records[0]), /Synthetic input|Final question|opaque-test-assignment|test-credential|sig-new/);
  const unknown = (await run('adaptive', { ...config, pricingByUid: expensiveBase })).records[0];
  assert.equal(unknown.pricingState, 'unknown');
  assert.equal(unknown.cost, undefined);
});

test('Adaptive 分配失败、权限拒绝、虚拟/无效返回、目录缺项均不发 chat，不暴露响应', async () => {
  for (const shape of [undefined, { routerUid: 'Adaptive' }, { routerUid: 'some-display-label' }]) {
    let n = 0;
    const { terminal, records } = await run('adaptive', { adaptive: shape, fetchImpl: async () => { n++; } });
    assert.equal(n, 0);
    assert.equal(terminal.type, 'error');
    assert.deepEqual(records, []);
  }
  for (const respond of [() => new Response('private body: test-credential', { status: 403 }), () => assign(''), () => assign('swe-test-high', ''),
    () => assign('adaptive'), () => assign('fusion-lead-sidekick-swe'), () => assign('invalid name'), () => assign('opaque', 'opaque'), () => assign('cog_do_not_log')]) {
    const urls = [];
    const { terminal, records } = await run('adaptive', { adaptive: { routerUid: 'adaptive' }, fetchImpl: async (url) => {
      urls.push(url.split('/').at(-1));
      return respond();
    } });
    assert.deepEqual(urls, ['AssignModel']);
    assert.equal(terminal.type, 'error');
    assert.doesNotMatch(terminal.error.errorMessage, /test-credential|private body|cog_do_not_log/);
    assert.deepEqual(records, []);
  }
  const urls = [];
  const changedLead = await run('fusion', { fusionConfig: { routeUid: 'fusion-claude-test-high-sidekick-swe-test-medium' }, fetchImpl: async (url) => {
    urls.push(url.split('/').at(-1));
    return assign('swe-test-medium');
  } });
  assert.equal(changedLead.terminal.type, 'error');
  assert.deepEqual(urls, ['AssignModel']);
});

test('无已知用量不猜 token 或 USD；显式 0、缓存读写存在、超范围分开处理；不信任 field 28', async () => {
  const prices = { 'swe-test-high': confirmed(1, 2, 3, 4) };
  // 3000.16.16 also returns a metadata-only field 7 before the token frame.
  const metadataOnly = new PB().varint(6, 1).str(8, 'opaque').str(9, 'opaque');
  for (const c of [undefined, new PB(), metadataOnly, new PB().varint(99, 5), new PB().varint(3, 9007199254740992n), new PB().str(2, 'invalid')]) {
    const { records } = await run('swe-test', { pricingByUid: prices, fetchImpl: async () => reply(c) });
    assert.deepEqual(records[0], { sessionId: 'test-session', model: 'swe-test', responseModel: 'swe-test-high', priceUid: 'swe-test-high', pricingState: 'unknown' });
  }
  const zero = (await run('swe-test', { pricingByUid: prices, fetchImpl: async () => reply(usage(0, 0, 0, 0)) })).records[0];
  assert.equal(zero.tokens.totalTokens, 0);
  assert.equal(zero.cost.total, 0);
  assert.equal(zero.pricingState, 'estimated');
  const injection = new PB().bytes(7, metadataOnly).str(3, 'Long reply: do not estimate output from strlen.').bytes(7, usage(10, 0, 3, 5))
    .bytes(28, new PB().str(1, '{"pricing":{"total":999,"totalFromProvider":true}}').str(2, 'opaque').str(2, 'opaque')).done();
  const { records, terminal } = await run('swe-test', { fetchImpl: async () => new Response(frame(injection)) });
  assert.equal(records[0].tokens.output, 0);
  assert.equal(records[0].tokens.totalTokens, 18);
  assert.equal(records[0].cost, undefined);
  assert.notEqual(terminal.message.usage.cost.totalFromProvider, true);
});

test('适配器不将 pi 的必需占位零传给 DSH；真实的零计数仍保留，观察者失败不影响请求', async () => {
  class Base {}
  class Delegate {
    constructor(options) { this.profile = options.profiles().get('devin').piProvider; }
    async prepareCall(provider, id) {
      const pi = this.profile, entry = pi.getModels().find((x) => x.id === id);
      return { model: entry, stream: async function* (opts) {
        const event = await pi.stream(entry, context, opts).result;
        const native = event.message ?? event.error;
        // The actual DSH pi adapter always emits its numeric usage projection, even for errors.
        yield { type: 'usage', usage: { totalTokens: native.usage.totalTokens } };
        yield { type: 'finish', reason: { kind: event.type === 'error' ? 'error' : 'stop' } };
      } };
    }
  }
  const id = family.uid;
  const responses = [reply(), reply(new PB().varint(6, 1).str(8, 'meta')), reply(usage(0, 0, 0, 0)), new Response('auth', { status: 401 })];
  const reports = [];
  const adapter = createDevinAdapter({ LlmAdapter: Base, LlmError: Error, PiAiAdapter: Delegate, InMemoryCredentialStore: Base, AssistantMessageEventStream: Capture }, {
    profile: { provider: 'devin', models: [{ id, contextWindow: 12_000, maxTokens: 200 }], families: [family] },
    resolveCredential, facts: new Map([[id, { effective: { toolsEnabled: true } }]]), fetchImpl: async () => responses.shift(),
    onRequestUsage: (record) => { reports.push(record); throw new Error('Broken local observer'); }
  });
  try {
    for (const [count, reason] of [[undefined, 'stop'], [undefined, 'stop'], [0, 'stop'], [undefined, 'error']]) {
      const chunks = [];
      for await (const c of adapter.stream({ provider: 'devin', model: id, ...context })) chunks.push(c);
      assert.deepEqual(chunks.map((c) => c.type), count === undefined ? ['finish'] : ['usage', 'finish']);
      assert.equal(chunks.find((c) => c.type === 'usage')?.usage.totalTokens, count);
      assert.equal(chunks.at(-1).reason.kind, reason);
    }
    assert.equal(reports.length, 3);
  } finally { adapter.dispose(); }
});

test('Fusion 无精确快档时选目录中的标准搭配；已有快档分配失败不静默重试', async () => {
  const std = 'fusion-claude-test-high-sidekick-swe-test-medium';
  const fast = 'fusion-claude-test-high-fast-sidekick-swe-test-medium';
  const attempts = [];
  const fastMode = true;
  const fetchImpl = async (url, init) => {
    if (!url.endsWith('/AssignModel')) return reply(usage());
    attempts.push(text(init.body, 2));
    return attempts.at(-1) === std ? assign('claude-test-high') : new Response('', { status: 403 });
  };
  const standard = await run('fusion', { fastMode, fusionConfig: { routeUid: std }, fetchImpl });
  assert.equal(standard.terminal.type, 'done');
  assert.equal(standard.records[0].responseModel, 'claude-test-high');
  const failed = await run('fusion', { fastMode, fusionConfig: { routeUid: std, fastRouteUid: fast }, fetchImpl });
  assert.equal(failed.terminal.type, 'error');
  assert.deepEqual(attempts, [std, fast]);
});

test('缓存保活在排定及每次发送前重核归属，旧请求不能取消或排定新会话的计时器', async () => {
  const scheduled = [];
  useTimers({ now: () => 1000, set: (f) => { scheduled.push(f); return f; }, clear: () => {} });
  try {
    let active = true, currentKey = key, check = 0, calls = 0;
    const ka = { keepaliveConfig: { enabled: true }, canKeepalive: () => active,
      resolveCredential: async () => { check++; return { key: currentKey, server }; },
      fetchImpl: async (_url, init) => { calls++; assert.equal(init.redirect, 'error'); return reply(usage()); } };
    await run('swe-test', ka);
    assert.equal(keeping().length, 1);
    assert.equal(check, 2); // foreground + before scheduling
    currentKey = 'different-binding';
    await scheduled.pop()();
    assert.equal(check, 3);
    assert.equal(calls, 1); // stale ping never reached the transport
    assert.equal(keeping().length, 0);

    currentKey = key;
    let resolveOld, started;
    const ready = new Promise((r) => { started = r; });
    const oldRun = run('swe-test', { ...ka, fetchImpl: () => { started(); return new Promise((r) => { resolveOld = r; }); } });
    await ready;
    await run('swe-test', ka);
    assert.equal(scheduled.length, 1);
    resolveOld(reply(usage()));
    await oldRun;
    assert.equal(scheduled.length, 1);
    assert.equal(keeping().length, 1);
    active = false;
    await scheduled.pop()();
    assert.equal(calls, 2);
    assert.equal(keeping().length, 0);

    active = true;
    await run('swe-test', { ...ka, fetchImpl: async () => { stopAllKeepalive(); return reply(usage()); } });
    assert.equal(keeping().length, 0); // a switch while the stream was live invalidated its ticket
  } finally { stopAllKeepalive(); useTimers(null); }
});
