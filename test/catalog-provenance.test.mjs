import test from 'node:test';
import assert from 'node:assert/strict';
import { CLI_VERSION, DEFAULT_SERVER, PB } from '../src/pb.mjs';
import { initialState } from '../src/state.mjs';
import { CATALOG_VERSION, catalogStatus, fetchCliModelConfigs, fusionCatalogOf, getModelRows, parseCliCatalog,
  parseCostSummary, profileFor, SNAPSHOT_FAMILIES, SNAPSHOT_FREE, variantFor } from '../src/catalog.mjs';

// Synthetic fixtures only. No credential, CLI install, account, or network access is needed.
const privateServer = 'https://private.example';
const family = (id, ...ids) => ({ uid: id, label: id, aliases: [], models: ids.map((uid) => ({ id: uid, name: uid })) });
const cliFamily = (uid, ...variants) => ({ family_uid: uid, family_label: uid, aliases: [], variants });
const parseCli = (...families) => parseCliCatalog(JSON.stringify({ families }));
function fixture(catalog, server = DEFAULT_SERVER) {
  const s = initialState();
  s.accounts = [{ id: 'a', boundServer: server, bindingId: 'a-revision' }];
  s.activeAccountId = 'a';
  if (catalog) s.catalogs.a = catalog;
  return s;
}
const bound = (c, server = DEFAULT_SERVER) => ({ ...c, source: 'cli', catalogServer: server,
  fusionRoutesVersion: CLI_VERSION, fusionServer: server, catalogBindingId: 'a-revision' });
const rpc = async (bytes, server = DEFAULT_SERVER) => fetchCliModelConfigs('fixture-only', server, async (_url, init) => {
  assert.equal(init.redirect, 'error');
  return new Response(bytes);
}).then((catalog) => ({ ...catalog, catalogBindingId: 'a-revision' })); // manager associates the successful pull
function quote(label, value, unit = '1M tokens') {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setFloat32(0, value, true);
  return Uint8Array.from([...new PB().str(1, label).done(), 0x15, ...bytes, ...new PB().str(3, unit).done()]);
}
const model = (uid, fam, name = uid) => new PB().str(22, uid).str(1, name).bytes(23, new PB().str(23, fam));

test('成功的空 RPC / 完整空 CLI 保留权威空目录；未知路由与当前目录未列不同', async () => {
  const fromRpc = await rpc(new Uint8Array());
  assert.equal(fromRpc.catalogVersion, CATALOG_VERSION);
  assert.equal(fromRpc.source, 'remote');
  assert.deepEqual(fromRpc.families, []);
  assert.equal(Object.hasOwn(fromRpc, 'fusionRoutes'), false);
  const s = fixture(fromRpc);
  assert.deepEqual(profileFor(s).models, []);
  assert.deepEqual(profileFor(s).pricingByUid, {});
  assert.equal(catalogStatus(s, 'a').adaptiveState, 'unknown');
  assert.equal(fusionCatalogOf(s, 'a').state, 'unknown');
  s.catalogs.a = bound(parseCli());
  assert.deepEqual(profileFor(s).models, []);
  assert.equal(catalogStatus(s, 'a').adaptiveState, 'unavailable');
  assert.equal(fusionCatalogOf(s, 'a').state, 'unavailable');
  for (const text of ['{}', 'null', '{"families":{}}', 'bad', '{"families":[{"family_uid":"Adaptive"}]}']) {
    assert.equal(parseCliCatalog(text).catalogVersion, undefined, text);
  }
  await assert.rejects(() => rpc(Uint8Array.from([0x0a, 0x80])), /无法解析/);
});

test('仅 Adaptive 的 RPC/CLI 使用目录中的精确路由和元数据；不从营销名或歧义候选猜测', async () => {
  const uid = 'adaptive';
  const routeConfig = new PB().str(1, 'Team Adaptive').str(22, uid).varint(5, 0).varint(18, 262144)
    .bytes(23, new PB().str(23, 'Adaptive').varint(13, 4096)).bytes(32, quote('Input', 0.5));
  const remote = await rpc(new PB().bytes(1, routeConfig).done(), privateServer);
  const state = fixture(remote, privateServer);
  assert.deepEqual(remote.families, []);
  const profile = profileFor(state);
  assert.deepEqual(profile.models.map((m) => m.id), ['adaptive']); // default latest-only still on
  assert.deepEqual(profile.adaptive, { routerUid: uid, name: 'Team Adaptive', context: 262144, output: 4096, image: false, source: 'remote' });
  assert.deepEqual(profile.pricingByUid[uid], { input: .5, source: 'remote' });
  assert.deepEqual(profile.models[0].input, ['text']);
  assert.deepEqual(profile.models[0].cost, { input: .5 });
  assert.equal(profile.models[0].maxTokens, 4096);
  const [row] = getModelRows(state, 'a');
  assert.equal(row.legacy, false);
  assert.equal(row.source, 'remote');
  assert.equal(row.imageInputSupported, false);
  assert.equal(row.imageSource, 'remote');
  state.modelSettings.a = { adaptive: { enabled: false } };
  assert.equal(profileFor(state).adaptive, undefined);
  assert.deepEqual(profileFor(state).models, []);

  // Same schema as CLI 3000.16.16: no tier, context, output limit or image flag.
  const cli = parseCli(cliFamily('Adaptive', { model_uid: 'adaptive', label: 'Adaptive',
    cost_summary: '$0.5 / 1M Input · $0.1 / 1M Cached input · $2 / 1M Output' }));
  const cliState = fixture(bound(cli));
  const cliProfile = profileFor(cliState);
  assert.deepEqual(cliProfile.models.map((m) => m.id), ['adaptive']);
  assert.deepEqual(cliProfile.pricingByUid.adaptive, { input: .5, output: 2, cache: { read: .1 }, source: 'cli' });
  assert.equal(cliProfile.adaptive.image, undefined);
  assert.equal(getModelRows(cliState, 'a')[0].reportedContext, undefined);
  assert.equal(getModelRows(cliState, 'a')[0].free, undefined);
  assert.deepEqual(cliProfile.models[0].input, ['text']);
  cliState.modelSettings.a = { adaptive: { imageInput: true, reasoningEfforts: { high: 'high' }, defaultReasoning: 'high' } };
  const [overridden] = getModelRows(cliState, 'a');
  assert.equal(overridden.effective.imageInput, false);
  assert.equal(overridden.effective.reasoningEfforts, false);
  assert.equal(overridden.effective.defaultReasoning, null);
  assert.equal(overridden.fastTier, undefined);
  assert.match(overridden.settingsWarning, /已忽略手工开启/);
  cliState.catalogs.a.catalogCliVersion = 'obsolete';
  assert.equal(catalogStatus(cliState, 'a').source, 'legacy-cache');
  assert.equal(profileFor(cliState).adaptive, undefined);
  assert.equal(parseCli(cliFamily('Adaptive')).adaptive, null);
  assert.equal(parseCli(cliFamily('Adaptive', { model_uid: 'x' }, { model_uid: 'y' })).adaptive, undefined);
  assert.equal(parseCli(cliFamily('Private', { model_uid: 'regular', label: 'Adaptive' })).adaptive, null);
  assert.equal((await rpc(new PB().bytes(1, model('regular', 'Research', 'Adaptive')).done())).adaptive, undefined);
  const unsupported = await rpc(new PB().bytes(1, model('enterprise/router-51', 'Adaptive')).done(), privateServer);
  assert.equal(unsupported.adaptive.routerUid, 'enterprise/router-51'); // extracted verbatim for diagnostics
  const unsupportedState = fixture(unsupported, privateServer);
  assert.equal(catalogStatus(unsupportedState, 'a').adaptiveState, 'unsupported');
  assert.deepEqual(profileFor(unsupportedState).models, []);
});

test('报价和免费状态逐 UID 归属，不补缺项，不把实际 0、免费和未知混为一谈', async () => {
  const mixed = 'swe-2-1-medium', fast = 'swe-2-1-medium-lightning';
  const plain = model(mixed, 'swe-2-1').varint(24, 4); // explicitly free
  const quoteOnly = model(fast, 'swe-2-1').varint(24, 1).bytes(32, quote('Input', 0))
    .bytes(32, quote('Cache write', 0.125)).bytes(32, quote('Output', 45, '1K tokens'));
  const cfg = await rpc(new PB().bytes(1, plain).bytes(1, quoteOnly).bytes(1, model('another', 'another')).done());
  const p = profileFor(fixture(cfg));
  assert.deepEqual(cfg.freeIds, [mixed]);
  assert.deepEqual(p.pricingByUid[mixed], { free: true, source: 'remote' });
  assert.deepEqual(p.pricingByUid[fast], { input: 0, cache: { write: .125 }, free: false, source: 'remote' });
  assert.equal(p.pricingByUid.another, undefined);
  assert.equal(Object.getPrototypeOf(p.pricingByUid), Object.prototype);
  const swe = getModelRows(fixture(cfg), 'a').find((m) => m.id === 'swe-2-1');
  assert.equal(swe.free, true);
  assert.equal(swe.fastFree, false);
  assert.deepEqual(swe.fastCost, { input: 0, cache: { write: .125 } });
  assert.equal(swe.fastPricingState, 'partial');
  assert.equal(swe.fastCostSource, 'remote');
  assert.deepEqual(parseCostSummary('$0 / 1M Output · $0 / 1M Cache write'), { output: 0, cache: { write: 0 } });
  assert.equal(parseCostSummary('2 ACUs / 1M Input · 5 credits / 1M Output · €3 / 1M Input'), null);
  assert.equal(parseCostSummary('$9 / 1K Output'), null);
  const cli = parseCli(cliFamily('metered', { model_uid: 'costly', cost_tier: 'Med cost' },
    { model_uid: 'mystery', cost_tier: 'Future tier' }, { model_uid: 'contradiction', cost_tier: 'Free', cost_summary: '$1 / 1M Input' }));
  assert.equal(cli.freeByUid.costly, false);
  assert.equal(cli.freeByUid.mystery, undefined);
  assert.deepEqual(cli.freeIds, []);
  assert.deepEqual(profileFor(fixture(bound(cli))).pricingByUid.contradiction, { input: 1, free: true, source: 'cli' });
  const conflict = parseCli(cliFamily('swe-2-1',
    { model_uid: 'swe-2-1-medium', cost_tier: 'Free', cost_summary: '$1 / 1M Input' },
    { model_uid: 'swe-2-1-high', cost_tier: 'High cost', cost_summary: '$3 / 1M Input' },
    { model_uid: 'swe-2-1-medium-lightning', cost_tier: 'Free', cost_summary: '$5 / 1M Input' }));
  const [conflictingRow] = getModelRows(fixture(bound(conflict)), 'a');
  assert.equal(conflictingRow.free, undefined);
  assert.equal(conflictingRow.mixedFree, undefined);
  assert.equal(conflictingRow.mixedCost, undefined);
  assert.equal(conflictingRow.pricingConflict, true);
  assert.equal(conflictingRow.pricingState, 'unknown');
  assert.equal(conflictingRow.fastPricingState, 'unknown');
  assert.equal(conflictingRow.fastPricingConflict, true);
});

test('无价的账号目录不继承内置福利、价格、能力或其他账号；旧缓存降级为参考', async () => {
  const uid = 'swe-2-1-medium', paid = 'claude-opus-5-5-medium';
  assert.ok(SNAPSHOT_FREE.includes(uid));
  const cfg = await rpc(new PB().bytes(1, model(uid, 'swe-2-1')).bytes(1, model(paid, 'claude-opus-5-5')).done());
  const s = fixture(cfg);
  const status = catalogStatus(s, 'a');
  assert.deepEqual(status.freeIds, []);
  assert.equal(status.prices.size, 0);
  assert.deepEqual(status.images, {});
  assert.deepEqual(profileFor(s).pricingByUid, {});
  for (const r of getModelRows(s, 'a')) {
    assert.equal(r.free, undefined);
    assert.equal(r.pricingState, 'unknown');
    assert.equal(r.imageInputSupported, undefined);
  }
  const unconfirmed = fusionCatalogOf(s, 'a');
  assert.equal(unconfirmed.state, 'unconfirmed');
  assert.equal(unconfirmed.source, 'local-snapshot');
  assert.equal(unconfirmed.selection.state, 'unconfirmed');
  assert.match(profileFor(s).models.find((m) => m.id === 'fusion').name, /未确认/);
  s.catalogs.a = { source: 'remote', families: SNAPSHOT_FAMILIES, freeIds: [uid],
    adaptive: { routerUid: 'unverified-router' }, prices: { [paid]: { input: 4, output: 0, cache: { read: 0 } } } };
  const old = catalogStatus(s, 'a');
  assert.equal(old.source, 'legacy-cache');
  assert.deepEqual(old.freeIds, []);
  assert.equal(profileFor(s).adaptive, undefined);
  assert.deepEqual(profileFor(s).pricingByUid[paid], { input: 4, source: 'legacy-cache' });
  s.catalogs.a.catalogVersion = CATALOG_VERSION; // no binding from a new pull
  assert.equal(catalogStatus(s, 'a').source, 'local-snapshot');
  s.catalogs.a.catalogBindingId = 'a-revision'; // binding alone does not confirm source/server
  assert.equal(catalogStatus(s, 'a').source, 'legacy-cache');
  s.catalogs.a.source = 'manual';
  s.catalogs.a.catalogServer = DEFAULT_SERVER;
  assert.equal(profileFor(s).adaptive, undefined);
  assert.equal(catalogStatus(s, 'a').source, 'legacy-cache');
  delete s.catalogs.a;
  const offline = catalogStatus(s, 'a');
  assert.equal(offline.source, 'local-snapshot');
  assert.deepEqual(offline.freeIds, []);
  assert.equal(offline.pricingByUid[paid].source, 'local-snapshot');
  assert.equal(offline.pricingByUid[uid]?.free, undefined);
});

test('Fusion 上报/未报告/明确为空/来源不匹配分开；组合图片须覆盖当前标准与快速精确 UID', () => {
  const lead = 'claude-opus-5-5-medium', side = 'swe-2-1-medium';
  const base = `fusion-${lead}-sidekick-${side}`, fast = `fusion-${lead}-fast-sidekick-${side}`;
  const ordinary = [family('claude-opus-5-5', lead), family('swe-2-1', side)];
  const s = fixture({ ...bound(parseCli()), families: ordinary, images: { [lead]: true, [side]: true } });
  assert.equal(fusionCatalogOf(s, 'a').state, 'unavailable');
  assert.equal(fusionCatalogOf(s, 'a').selection, null);
  assert.equal(profileFor(s).models.some((m) => m.id === 'fusion'), false);
  const c = s.catalogs.a;
  c.fusionRoutes = [base, fast];
  c.fusionRoutesCached = true;
  assert.equal(fusionCatalogOf(s, 'a').cached, true);
  assert.equal(fusionCatalogOf(s, 'a').source, 'cli');
  assert.equal(fusionCatalogOf(s, 'a').state, 'listed');
  const fusionModel = () => profileFor(s).models.find((m) => m.id === 'fusion');
  assert.deepEqual(fusionModel().input, ['text']); // lead and sidekick can both see images; router has not said so
  c.images[base] = true;
  assert.deepEqual(fusionModel().input, ['text']);
  c.images[fast] = true;
  assert.deepEqual(fusionModel().input, ['text', 'image']);
  delete c.fusionRoutes;
  assert.equal(fusionCatalogOf(s, 'a').state, 'unconfirmed');
  assert.deepEqual(fusionModel().input, ['text']);
  // Declared ACL/plan entitlements are separate from model names and quotas:
  // ordinary component availability alone must not authorize a private Fusion.
  c.catalogServer = privateServer;
  c.fusionServer = privateServer;
  s.accounts[0].boundServer = privateServer;
  assert.equal(fusionCatalogOf(s, 'a').state, 'unknown');
  assert.equal(fusionModel(), undefined);
  assert.equal(profileFor(s).models.length, ordinary.length);
  s.accounts[0].boundServer = 'https://another.example';
  assert.deepEqual(profileFor(s).models, []);
});

test('私服无缓存和跨服务/账号缓存不拼官方，账号绑定优先于全局地址', async () => {
  const s = fixture(undefined, privateServer);
  s.settings.serverUrl = DEFAULT_SERVER;
  assert.equal(catalogStatus(s, 'a').source, 'unknown');
  assert.deepEqual(profileFor(s).models, []);
  const cli = parseCli(cliFamily('Adaptive', { model_uid: 'adaptive', supports_images: true }));
  s.catalogs.a = bound(cli, DEFAULT_SERVER);
  assert.equal(profileFor(s).adaptive, undefined);
  s.catalogs.a = bound(cli, privateServer);
  assert.equal(profileFor(s).adaptive.routerUid, 'adaptive');
  assert.deepEqual(profileFor(s).models[0].input, ['text', 'image']);
  delete s.catalogs.a.catalogBindingId;
  assert.equal(catalogStatus(s, 'a').source, 'unknown');
  assert.equal(profileFor(s).adaptive, undefined);
  s.catalogs.a = bound(cli, privateServer);
  s.accounts[0].bindingId = 'new-revision';
  assert.deepEqual(profileFor(s).models, []);
  s.catalogs.a = { source: 'remote', families: SNAPSHOT_FAMILIES }; // unbound legacy cache
  assert.deepEqual(profileFor(s).models, []);
  assert.equal(variantFor([], 'swe-2-1', 'high', { fast: true }), 'swe-2-1');
  const conventional = await rpc(new PB().bytes(1, model('gpt-6-sol-custom', 'gpt-6-sol')).done(), privateServer);
  assert.deepEqual(conventional.families[0].aliases, []);
  s.accounts[0].boundServer = DEFAULT_SERVER;
  s.accounts[0].needsCatalogRefresh = true;
  delete s.catalogs.a;
  assert.equal(catalogStatus(s, 'a').source, 'unknown'); // rebound account, not first-run offline mode
  assert.deepEqual(profileFor(s).models, []);
});
