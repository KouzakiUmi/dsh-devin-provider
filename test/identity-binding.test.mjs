import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DevinController } from '../src/manager.mjs';
import { DevinCliError } from '../src/cli.mjs';
import { initialState, revision } from '../src/state.mjs';
import { CLI_VERSION, PB } from '../src/pb.mjs';
import { keeping, scheduleKeepalive } from '../src/keepalive.mjs';

const serverA = 'https://a.invalid';
const serverB = 'https://b.invalid';
const keyA = 'synthetic-A-not-a-credential', keyB = 'synthetic-B-not-a-credential';
const emailA = 'a@example.invalid', emailB = 'b@example.invalid';
const quota = (email, remaining) => Response.json({ userStatus: { email, planStatus: { dailyQuotaRemainingPercent: remaining } } });
const proto = (uid = 'swe-2-1-high', family = 'swe-2-1') => new Response(new PB().bytes(1,
  new PB().str(1, 'Test').str(22, uid).varint(18, 262000)
    .bytes(23, new PB().varint(13, 128000).str(23, family).done()).varint(5, 1).done()).done());
const prefs = (id) => ({ [id]: { 'swe-2-1': { enabled: false, temperature: 0.4 } } });
const models = (c, id) => change(c, 'models', { accountId: id });
const change = (c, op, props = {}) => c.invoke({ op, revision: revision(c.store.current), ...props });
const save = (c, card, apiKey) => change(c, 'saveAccount', { account: card, apiKey });
const ref = (id, apiKeyRef, server = '') => ({ id, label: `备注 ${id}`, authMode: 'reference', apiKeyRef, server });

function gate() {
  let open, reached;
  const pause = new Promise((r) => { open = r; });
  const started = new Promise((r) => { reached = r; });
  return { open, started, wait: () => { reached(); return pause; } };
}

async function rig(t, init = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'devin-binding-test-'));
  const statePath = join(dir, 'state.json'), fakeExe = join(dir, 'test-cli');
  await writeFile(fakeExe, 'injected readers only');
  if (init.state) await writeFile(statePath, JSON.stringify(init.state));
  if (init.quotaCache) await writeFile(join(dir, 'quota-cache.json'), JSON.stringify(init.quotaCache));
  const sim = { dir, statePath, refs: new Map(), grants: new Map(), calls: [], cli: { key: keyA, server: serverA } };
  const controllers = [];
  sim.make = async () => {
    const c = new DevinController({ statePath, devinCliPath: fakeExe,
      cliCredentialsReader: async () => sim.cli,
      readGrant: async (id) => sim.grants.get(id), writeGrant: async (id, value) => { sim.grants.set(id, value); },
      deleteGrant: async (id) => { sim.grants.delete(id); }, resolveRef: async (name) => sim.refs.get(name),
      cliIdentityReader: async () => undefined,
      cliModelsReader: async () => { if (sim.cliCatalog) return sim.cliCatalog(); throw new DevinCliError('CLI_PERMISSION'); },
      fetchImpl: async (url, req) => {
        sim.calls.push(url);
        assert.equal(req.redirect, 'error', 'metadata fetches must not replay credentials across redirects');
        if (url.endsWith('/GetUserStatus')) {
          const key = JSON.parse(req.body).metadata.apiKey;
          return sim.status ? sim.status(key, url) : key === keyA ? quota(emailA, 81) : quota(emailB, 14);
        }
        assert.ok(url.endsWith('/GetCliModelConfigs'), 'no network outside these injected RPCs');
        return sim.rpc ? sim.rpc(url) : proto();
      } });
    await c.store.load();
    controllers.push(c);
    return c;
  };
  t.after(async () => {
    for (const c of controllers) { c.dispose(); await c.quotaWriteQueue; await c.operations; }
    await rm(dir, { recursive: true, force: true });
  });
  sim.c = await sim.make();
  return sim;
}

test('reimport follows a single CLI slot, even when the new account returns no catalog', async (t) => {
  const sim = await rig(t), { c } = sim;
  const first = await change(c, 'importCli'), id = first.activeAccountId;
  assert.equal(first.accounts[0].displayName, emailA);
  const former = c.owner(id);
  await c.store.mutate(first.revision, (s) => ({ ...s, modelSettings: prefs(id), fusion: { [id]: { fastMode: true } } }));
  await c.startQuotaRefresh(id);
  assert.equal((await c.readQuota(id)).windows[0].remainingPercent, 81);
  sim.cli = { key: keyB, server: serverB };
  sim.rpc = () => new Response('', { status: 503 });
  const changed = await change(c, 'importCli');
  assert.equal(changed.accounts.length, 1);
  assert.equal(changed.activeAccountId, id);
  assert.equal(changed.accounts[0].displayName, emailB);
  assert.equal(changed.accounts[0].boundServer, serverB);
  assert.equal(changed.quotas[id].state, 'idle');
  assert.equal(c.store.current.catalogs[id], undefined);
  assert.deepEqual(c.store.current.modelSettings, prefs(id));
  assert.deepEqual(c.store.current.fusion[id], { fastMode: true });
  await assert.rejects(c.resolveInferenceCredential(former), /绑定已改变/);
  const calls = sim.calls.length;
  assert.deepEqual(await c.resolveInferenceCredential(c.owner(id)), sim.cli);
  assert.deepEqual(await c.resolveInferenceCredential(c.owner(id)), sim.cli);
  assert.equal(sim.calls.length, calls, 'chat credential resolution and cached reads never call GetUserStatus');
  sim.grants.set(id, { key: keyA, server: serverA }); // never a fallback for a CLI slot
  sim.cli = undefined;
  const signedOut = await c.invoke({ op: 'read' });
  assert.equal(signedOut.accounts[0].hasCredential, false);
  assert.equal(signedOut.accounts[0].identity, undefined);
  assert.equal(await c.resolveInferenceCredential(c.owner(id)), undefined);
  assert.doesNotMatch(JSON.stringify(signedOut), /synthetic-|bindingKey|bindingId|a@example|b@example/);
  assert.doesNotMatch(await readFile(sim.statePath, 'utf8'), /synthetic-|a@example|b@example/);
});

test('legacy CLI duplicates retain independent preferences but only the former active slot can follow the file', async (t) => {
  const state = initialState();
  state.accounts = ['old', 'active'].map((id) => ({ id, label: `备注 ${id}`, authMode: 'cli', identity: { email: emailA } }));
  state.activeAccountId = 'active';
  state.fusion = { old: { fastMode: false }, active: { fastMode: true } };
  state.modelSettings = { ...prefs('old'), ...prefs('active') };
  state.catalogs = { old: { source: 'remote' }, active: { source: 'cli' } };
  const sim = await rig(t, { state, quotaCache: { version: 1, entries: { active: { state: 'ok', windows: [{ usedPercent: 100 }] } } } });
  const c = sim.c;
  const snap = await c.invoke({ op: 'read' });
  assert.equal(snap.activeAccountId, 'active');
  assert.equal(snap.accounts[0].cliArchived, true);
  assert.equal(snap.accounts[0].hasCredential, false);
  assert.match(snap.accounts[0].credentialError, /偏好已保留/);
  assert.equal(snap.accounts[1].cliArchived, undefined);
  assert.equal(snap.accounts[1].hasCredential, true);
  assert.match(snap.accounts[1].bindingNotice, /重新拉取/);
  assert.equal(snap.accounts[1].identity, undefined);
  assert.deepEqual(c.store.current.catalogs, {});
  assert.deepEqual(c.store.current.modelSettings, state.modelSettings);
  assert.deepEqual(c.store.current.fusion, state.fusion);
  assert.equal(snap.quotas.active.state, 'idle');
  assert.equal(sim.calls.length, 0);
  await assert.rejects(change(c, 'selectAccount', { accountId: 'old' }), /旧版重复/);
  await assert.rejects(change(c, 'importCli', { accountId: 'old' }), /不会覆盖/);
  await assert.rejects(save(c, { id: 'shadow', label: 'Shadow', authMode: 'cli' }), /同步本机 CLI/);
  await change(c, 'importCli');
  assert.equal(c.store.current.accounts.length, 2);
  await change(c, 'removeAccount', { accountId: 'active' });
  assert.equal(c.store.current.activeAccountId, null, 'never promote archived slots silently');
  sim.refs.set('SEPARATE', keyB);
  const rebound = await save(c, ref('old', 'SEPARATE', serverB));
  assert.equal(rebound.activeAccountId, 'old');
  assert.equal(rebound.accounts[0].cliArchived, undefined);
  assert.deepEqual(await c.resolveInferenceCredential(c.owner('old')), { key: keyB, server: serverB });
  assert.deepEqual(c.store.current.modelSettings.old, state.modelSettings.old);
});

test('renaming a reference (even identical values), rotating its secret, or changing its inherited endpoint invalidates all observations', async (t) => {
  const sim = await rig(t), { c } = sim, id = 'main';
  sim.refs.set('FIRST', keyA); sim.refs.set('SECOND', keyA);
  await save(c, ref(id, 'FIRST', serverA));
  await c.startQuotaRefresh(id);
  await models(c, id);
  assert.equal(c.owner(id).identity.email, emailA);
  const a = c.owner(id);
  scheduleKeepalive({ id: 'binding', interval: 90_000, max: 1 }, 'fake', serverA, new Uint8Array([1]), Date.now(), async () => { throw Error('unexpected ping'); });
  const changed = await save(c, ref(id, 'SECOND', serverA));
  assert.deepEqual(keeping(), []);
  assert.equal(changed.accounts[0].identity, undefined);
  assert.equal(c.store.current.catalogs[id], undefined);
  assert.equal(changed.quotas[id].state, 'idle');
  assert.notEqual(c.owner(id).bindingId, a.bindingId);
  await c.startQuotaRefresh(id);
  await models(c, id);
  const before = c.owner(id), calls = sim.calls.length;
  sim.refs.set('SECOND', keyB);
  await assert.rejects(c.resolveInferenceCredential(before), /绑定已改变/);
  const immediate = await c.readQuota(id);
  assert.equal(immediate.state, 'idle');
  assert.equal(sim.calls.length, calls);
  assert.equal(c.store.current.catalogs[id], undefined);
  assert.equal(c.owner(id).identity, undefined);
  await c.startQuotaRefresh(id);
  const rotated = c.owner(id);
  await save(c, ref(id, 'SECOND'));
  await c.startQuotaRefresh(id);
  const inherited = c.owner(id);
  await change(c, 'saveSettings', { settings: { serverUrl: serverB } });
  assert.equal(c.owner(id).identity, undefined);
  assert.notEqual(c.owner(id).bindingId, inherited.bindingId);
  assert.deepEqual(await c.resolveInferenceCredential(c.owner(id)), { key: keyB, server: serverB });
  await assert.rejects(c.resolveInferenceCredential(rotated), /绑定已改变/);
  await c.startQuotaRefresh(id);
  sim.refs.set('SECOND', keyA);
  c.onCredentialChanged('reference', 'SECOND');
  await c.operations;
  assert.equal(c.owner(id).identity, undefined);
  assert.equal(c.quotaSnapshotFor(id).state, 'idle');
});

test('pinned API keys never follow edited card, global or environment URLs; grant rotation and restart cannot revive old snapshots', async (t) => {
  const sim = await rig(t), { c } = sim;
  const card = { id: 'work', label: 'Work', authMode: 'api-key', server: serverA };
  await save(c, card, keyA); await c.startQuotaRefresh(card.id); await models(c, card.id);
  const owner = c.owner(card.id), calls = sim.calls.length;
  const wasEnv = process.env.WINDSURF_API_SERVER_URL;
  process.env.WINDSURF_API_SERVER_URL = serverB;
  t.after(() => { if (wasEnv === undefined) delete process.env.WINDSURF_API_SERVER_URL; else process.env.WINDSURF_API_SERVER_URL = wasEnv; });
  await assert.rejects(save(c, { ...card, server: serverB }), /重新输入目标服务/);
  await change(c, 'saveSettings', { settings: { serverUrl: serverB } });
  await save(c, { ...card, label: '更改备注' });
  assert.equal(c.owner(card.id).identity.email, emailA);
  assert.equal(c.store.current.catalogs.work.catalogBindingId, owner.bindingId);
  assert.deepEqual(await c.resolveInferenceCredential(owner), { key: keyA, server: serverA });
  assert.equal(sim.calls.length, calls);
  c.dispose();
  sim.grants.set(card.id, { key: keyB, server: serverA });
  const restarted = await sim.make();
  const view = await restarted.invoke({ op: 'read' });
  assert.equal(view.accounts[0].identity, undefined);
  assert.equal(view.accounts[0].label, '更改备注');
  assert.equal(view.quotas.work.state, 'idle');
  assert.equal(restarted.store.current.catalogs.work, undefined);
  assert.equal(sim.calls.length, calls);
  const next = await save(restarted, { ...card, server: serverB }, keyB);
  assert.equal(next.accounts[0].boundServer, serverB);
  assert.equal(sim.grants.get('work').server, serverB);
  assert.ok(sim.calls.slice(calls).every((url) => url.startsWith(serverB + '/')));
  sim.grants.set(card.id, { key: keyA, server: serverA });
  restarted.onCredentialChanged('record', card.id);
  await restarted.operations;
  assert.equal(restarted.owner(card.id).identity, undefined);
});

test('an old slow quota response is discarded even across ABA and a concurrently completed new refresh', async (t) => {
  const sim = await rig(t), { c } = sim, id = 'sample';
  sim.refs.set('R', keyA);
  await save(c, ref(id, 'R', serverA));
  const held = gate();
  let first = true;
  sim.status = async (key) => {
    if (first) { first = false; await held.wait(); return quota('obsolete@example.invalid', 99); }
    return quota(key === keyA ? emailA : emailB, 17);
  };
  const a = c.owner(id);
  const pending = c.startQuotaRefresh(id);
  await held.started;
  sim.refs.set('R', keyB);
  await c.readQuota(id);
  sim.refs.set('R', keyA);
  await c.startQuotaRefresh(id);
  assert.notEqual(a.bindingId, c.owner(id).bindingId);
  held.open(); await pending;
  assert.equal(c.owner(id).identity.email, emailA);
  assert.equal((await c.readQuota(id)).windows[0].remainingPercent, 17);
  assert.doesNotMatch(await readFile(sim.statePath, 'utf8') + await readFile(c.quotaCachePath, 'utf8'), /obsolete|synthetic-/);
});

test('credential rotation during a catalog or quota fetch is caught at commit even without an event or interim read', async (t) => {
  const sim = await rig(t), { c } = sim, id = 'sample';
  sim.refs.set('R', keyA);
  await save(c, ref(id, 'R', serverA));
  const oldQuota = gate();
  sim.status = async () => { await oldQuota.wait(); return quota(emailA, 81); };
  const pulling = c.startQuotaRefresh(id);
  await oldQuota.started;
  sim.refs.set('R', keyB);
  oldQuota.open(); await pulling;
  assert.equal(c.owner(id).identity, undefined);
  assert.equal((await c.readQuota(id)).state, 'idle');
  const oldModels = gate();
  sim.rpc = async () => { await oldModels.wait(); return proto('former-uid', 'former-family'); };
  const pending = models(c, id);
  await oldModels.started;
  sim.refs.set('R', keyA);
  oldModels.open();
  await assert.rejects(pending, /绑定已改变/);
  assert.equal(c.store.current.catalogs[id], undefined);
});

test('CLI fallback preserves v2 evidence and reports both sanitized failures, never echoes stderr/RPC body or secrets', async (t) => {
  const sim = await rig(t), { c } = sim, id = 'models';
  sim.refs.set('R', keyA); await save(c, ref(id, 'R', serverA));
  const route = 'fusion-claude-opus-5-5-medium-sidekick-swe-2-1-medium';
  const cli = { catalogVersion: 2, families: [], adaptive: { routerUid: 'adaptive', source: 'cli' },
    prices: { adaptive: { input: 3, cache: { read: 0 } } }, images: { adaptive: false },
    pricingSources: { adaptive: 'cli' }, imageSources: { adaptive: 'cli' },
    freeIds: [], freeByUid: { adaptive: false }, fusionRoutes: [route] };
  let cliReads = 0;
  sim.cliCatalog = () => { cliReads++; return { ...cli, arbitrarySecret: keyA }; };
  sim.rpc = () => new Response(keyA, { status: 503 });
  await models(c, id);
  const full = c.store.current.catalogs[id];
  for (const [k, v] of Object.entries(cli)) assert.deepEqual(full[k], v, k);
  assert.equal(full.source, 'cli'); assert.equal(full.catalogServer, serverA);
  assert.equal(full.catalogBindingId, c.owner(id).bindingId);
  assert.equal(full.fusionRoutesVersion, CLI_VERSION);
  assert.equal(full.arbitrarySecret, undefined);
  assert.equal(cliReads, 1, 'no second CLI invocation just to enrich a CLI fallback');
  sim.cliCatalog = () => ({ catalogVersion: 2, families: [{ uid: 'ordinary', label: keyA, models: [] }] });
  await assert.rejects(models(c, id), /敏感数据/);
  assert.doesNotMatch(await readFile(sim.statePath, 'utf8'), /synthetic-/);
  sim.cliCatalog = () => { throw new DevinCliError('CLI_PERMISSION', 7); };
  await assert.rejects(models(c, id), (e) => /权限不足/.test(e.message) && /退出码 7/.test(e.message) && /HTTP 503/.test(e.message) && !e.message.includes(keyA));
  sim.cliCatalog = () => { throw Error('stderr contains ' + keyA); };
  sim.rpc = () => { throw Error('an upstream echo: ' + keyA); };
  await assert.rejects(models(c, id), (e) => /Devin CLI/.test(e.message) && /GetCliModelConfigs/.test(e.message) && !e.message.includes(keyA));
});

test('RPC + CLI router supplement retains exact cached evidence only within binding and protocol; explicit empty removes it', async (t) => {
  const sim = await rig(t), { c } = sim, id = 'probe';
  sim.refs.set('R', keyA); await save(c, ref(id, 'R', serverA));
  const route = 'fusion-claude-opus-5-5-medium-sidekick-swe-2-1-medium';
  const prices = { adaptive: { input: 0.25, output: 2 }, [route]: { input: 0.5 } };
  sim.cliCatalog = () => ({ catalogVersion: 2, families: [], adaptive: { source: 'cli', routerUid: 'adaptive' },
    fusionRoutes: [route], images: { adaptive: true, [route]: false }, prices: { ...prices, unlisted: { output: 100 } } });
  await models(c, id);
  let catalog = c.store.current.catalogs[id];
  assert.equal(catalog.source, 'remote'); assert.equal(catalog.fusionSource, 'cli');
  assert.equal(catalog.adaptive.routerUid, 'adaptive');
  assert.equal(catalog.pricingSources.adaptive, 'cli'); assert.equal(catalog.imageSources[route], 'cli');
  assert.deepEqual(catalog.prices.adaptive, prices.adaptive); assert.deepEqual(catalog.prices[route], prices[route]);
  assert.equal(catalog.prices.unlisted, undefined);
  sim.cliCatalog = () => { throw new DevinCliError('CLI_NOT_FOUND'); };
  await models(c, id);
  catalog = c.store.current.catalogs[id];
  assert.equal(catalog.fusionRoutesCached, true); assert.equal(catalog.adaptive.cached, true);
  assert.deepEqual(catalog.prices.adaptive, prices.adaptive); assert.equal(catalog.pricingSources[route], 'cli');
  sim.cliCatalog = () => ({ catalogVersion: 2, families: [], adaptive: null, fusionRoutes: [] });
  await models(c, id);
  catalog = c.store.current.catalogs[id];
  assert.deepEqual(catalog.fusionRoutes, []); assert.equal(catalog.adaptive, null);
  assert.equal(catalog.prices.adaptive, undefined); assert.equal(catalog.fusionRoutesCached, undefined);
  sim.refs.set('R', keyB);
  sim.cliCatalog = () => { throw new DevinCliError('CLI_NOT_FOUND'); };
  await models(c, id);
  catalog = c.store.current.catalogs[id];
  assert.equal(catalog.adaptive, undefined); assert.equal(catalog.fusionRoutes, undefined);
});

test('cancelled CLI validation and stale OAuth callbacks cannot write a grant or a false identity', async (t) => {
  const sim = await rig(t), { c } = sim, id = 'work';
  const before = revision(c.store.current);
  sim.status = () => { throw Error('offline'); };
  c.cliIdentityReader = () => { throw new DevinCliError('CLI_CANCELLED'); };
  await assert.rejects(save(c, { id, label: id, authMode: 'api-key', server: serverA }, keyA), /取消/);
  assert.equal(revision(c.store.current), before);
  assert.equal(sim.grants.has(id), false);
  await save(c, { id, label: id, authMode: 'oauth', server: serverA });
  const rev = revision(c.store.current);
  await save(c, { id, label: id, authMode: 'oauth', server: serverB });
  await assert.rejects(c.bindOAuthLogin({ accountId: id, server: serverA, key: keyA, revision: rev }), /绑定已改变/);
  assert.equal(sim.grants.has(id), false);
  assert.equal(c.owner(id).identity, undefined);
});

test('create-only saves cannot overwrite an existing card, and invalid/conflicted saves do not replace its grant', async (t) => {
  const sim = await rig(t), { c } = sim;
  const card = { id: 'test', label: 'Original', authMode: 'api-key', server: serverA };
  await save(c, card, keyA);
  const before = sim.calls.length;
  await assert.rejects(change(c, 'saveAccount', { account: { ...card, label: 'Overwrite' }, createOnly: true, apiKey: keyB }), /ID 已存在/);
  await assert.rejects(save(c, { ...card, label: '' }, keyB), /名称不合法/);
  await assert.rejects(save(c, { ...card, bindingKey: 'forged' }, keyB), /只读字段/);
  assert.equal(sim.calls.length, before);
  const blocked = gate();
  sim.status = async () => { await blocked.wait(); return quota(emailB, 14); };
  const pending = save(c, { ...card, server: serverB }, keyB);
  await blocked.started;
  // An independent instance changes the file after form validation but before credential commit.
  const other = await sim.make();
  await other.store.mutate(revision(other.store.current), (s) => ({ ...s, enabled: false }));
  blocked.open();
  await assert.rejects(pending, /设置已改变/);
  assert.equal(sim.grants.get('test').key, keyA);
  assert.equal(sim.grants.get('test').server, serverA);
  assert.equal(c.owner('test').label, 'Original');
});

test('key rotation and PKCE on a card with no explicit URL stay at its originally pinned default', async (t) => {
  const sim = await rig(t), { c } = sim;
  const card = { id: 'inherited', label: 'API', authMode: 'api-key' };
  const oldEnv = process.env.WINDSURF_API_SERVER_URL;
  delete process.env.WINDSURF_API_SERVER_URL;
  t.after(() => { if (oldEnv === undefined) delete process.env.WINDSURF_API_SERVER_URL; else process.env.WINDSURF_API_SERVER_URL = oldEnv; });
  await change(c, 'saveSettings', { settings: { serverUrl: serverA } });
  await save(c, card, keyA);
  const view = await change(c, 'saveSettings', { settings: { serverUrl: serverB } });
  assert.equal(view.defaultLoginServer, serverB);
  assert.equal(view.accounts[0].loginServer, serverA);
  const n = sim.calls.length;
  await save(c, card, keyB);
  assert.deepEqual(sim.calls.slice(n).map((u) => new URL(u).origin), [serverA]);
  assert.equal(sim.grants.get(card.id).server, serverA);
  c.oauth.start = async (info) => info;
  const login = await change(c, 'startLogin', { accountId: card.id });
  assert.equal(login.server, serverA);
  await assert.rejects(change(c, 'startLogin', { accountId: card.id, expectedServer: serverB }), /重新确认/);
  const end = sim.calls.length;
  await c.bindOAuthLogin({ ...login, key: keyA });
  assert.equal(c.owner(card.id).authMode, 'oauth');
  assert.ok(sim.calls.slice(end).every((u) => new URL(u).origin === serverA));
  await assert.rejects(save(c, { ...card, server: serverB, authMode: 'oauth' }), /新建目标服务账号/);
});

test('same-token upstream identity change/expiry invalidates old routing; echoed keys never become identity metadata', async (t) => {
  const sim = await rig(t), { c } = sim, id = 'person';
  sim.refs.set('R', keyA); await save(c, ref(id, 'R', serverA));
  await c.startQuotaRefresh(id); await models(c, id);
  const previous = c.owner(id);
  assert.equal(previous.identity.email, emailA);
  sim.status = () => quota(emailB, 28);
  await c.startQuotaRefresh(id);
  assert.equal(c.owner(id).identity.email, emailB);
  assert.notEqual(c.owner(id).bindingId, previous.bindingId);
  assert.equal(c.store.current.catalogs[id], undefined);
  await assert.rejects(c.resolveInferenceCredential(previous), /绑定已改变/);
  assert.equal((await c.readQuota(id)).windows[0].remainingPercent, 28);
  sim.status = () => new Response(keyA, { status: 401 });
  await c.startQuotaRefresh(id);
  assert.equal(c.owner(id).identity, undefined);
  assert.equal((await c.readQuota(id)).state, 'expired');
  sim.status = () => quota(keyA, 25);
  await c.startQuotaRefresh(id);
  assert.equal(c.owner(id).identity, undefined);
  assert.doesNotMatch(await readFile(c.quotaCachePath, 'utf8'), /synthetic-/);
});

test('a legacy CLI payload cannot promote an unconfirmed router into an RPC v2 account catalog', async (t) => {
  const sim = await rig(t), { c } = sim;
  sim.refs.set('R', keyA); await save(c, ref('work', 'R', serverA));
  const uid = 'fusion-claude-opus-5-5-medium-sidekick-swe-2-1-medium';
  sim.cliCatalog = () => ({ families: [], adaptive: { routerUid: 'adaptive' }, fusionRoutes: [uid], prices: { adaptive: { output: 0 } } });
  await models(c, 'work');
  const catalog = c.store.current.catalogs.work;
  assert.equal(catalog.catalogVersion, 2);
  assert.equal(catalog.adaptive, undefined);
  assert.equal(catalog.fusionRoutes, undefined);
  assert.equal(catalog.prices.adaptive, undefined);
});

test('reimporting an explicitly signed-out CLI leaves no old identity or eligible catalog', async (t) => {
  const sim = await rig(t), { c } = sim;
  const a = await change(c, 'importCli'), id = a.activeAccountId;
  await c.startQuotaRefresh(id);
  sim.status = () => new Response('signed out', { status: 401 });
  await assert.rejects(change(c, 'importCli'), /未处于已登录/);
  assert.equal(c.owner(id).identity, undefined);
  assert.equal(c.store.current.catalogs[id], undefined);
  assert.equal((await c.readQuota(id)).state, 'idle');
});

test('an edit in a second instance invalidates the first adapter and cached quota without an intervening settings read', async (t) => {
  const sim = await rig(t), { c } = sim, id = 'shared';
  sim.refs.set('R1', keyA); sim.refs.set('R2', keyB);
  await save(c, ref(id, 'R1', serverA));
  await c.startQuotaRefresh(id);
  const owner = c.owner(id);
  const other = await sim.make();
  await save(other, ref(id, 'R2', serverB));
  const quota = await c.readQuota(id);
  assert.equal(quota.state, 'idle');
  await assert.rejects(c.resolveInferenceCredential(owner), /绑定已改变/);
  assert.deepEqual(await c.resolveInferenceCredential(c.owner(id)), { key: keyB, server: serverB });
  await change(other, 'selectAccount', { accountId: null });
  await assert.rejects(c.resolveInferenceCredential(c.owner(id)), /绑定已改变/);
});
