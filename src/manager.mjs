import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { CLI_VERSION, DEFAULT_SERVER } from './pb.mjs';
import {
  ROUTE_ID,
  StateStore,
  account,
  assertModelId,
  assertSessionId,
  normalizeIdentity,
  normalizeKeepaliveSettings,
  normalizeModelSettings,
  normalizeFusionConfig,
  normalizeServerUrl,
  revision
} from './state.mjs';
import {
  catalogStatus,
  effectiveModel,
  fastModelMap,
  fetchCliModelConfigs,
  fusionCatalogOf,
  getModelRows
} from './catalog.mjs';
import { DevinCliError, cliCatalog, cliIdentity, cliModels, cliPath, homeFor, readCliCredentials } from './cli.mjs';
import { DevinOAuth } from './oauth.mjs';
import { fetchUsage, whoByKey } from './quota.mjs';
import { stopAllKeepalive } from './keepalive.mjs';

const CLI_ARCHIVED = '旧版重复的 CLI 配置已停用，模型与 Fusion 偏好已保留。请改用独立凭据引用、API Key 或浏览器登录。';
const BINDING_CHANGED = '账号或凭据绑定已改变，请刷新后重试';
const manual = (owner) => owner && ['oauth', 'api-key'].includes(owner.authMode);
const stamp = (owner) => [owner.authMode, owner.apiKeyRef ?? '', owner.cliArchived === true];
// Only a one-way comparison tag (never the credential) is persisted. The random ID also
// distinguishes A → B → A, deletion/recreation and old in-flight reads for the same card.
const keyFor = (owner, server, key) => createHash('sha256')
  .update(JSON.stringify([owner.id, ...stamp(owner), server ?? '', key ?? null])).digest('hex');
const observedOwner = (owner) => JSON.stringify([owner.bindingId, owner.bindingKey, owner.server, ...stamp(owner)]);
const snapshotCatalog = (catalog, owner) => ({ ...catalog, catalogBindingId: owner.bindingId, catalogServer: owner.boundServer,
  ...(catalog.catalogVersion === 2 ? { catalogCliVersion: CLI_VERSION } : {}),
  ...(Array.isArray(catalog.fusionRoutes) ? { fusionRoutesVersion: CLI_VERSION, fusionServer: owner.boundServer,
    fusionRoutesUpdatedAt: catalog.fusionRoutesUpdatedAt ?? catalog.updatedAt } : {}) });
const cliMessage = (err) => err instanceof DevinCliError ? err.message : 'Devin CLI 读取失败';
const rpcMessage = (err) => /^GetCliModelConfigs: HTTP [1-5]\d\d$/.test(err?.message) ? err.message : 'GetCliModelConfigs 未返回可用目录';

function bind(owner, current, verified) {
  // Never keep an automatically generated old email as a CLI slot's local display name.
  const { identity, identityVerified, loggedAt, credentialStored, boundServer, server, ...card } = owner;
  const label = owner.authMode === 'cli' && (owner.label === identity?.email || owner.label === identity?.name)
    ? 'Devin CLI' : owner.label;
  return account({ ...card, ...(owner.authMode !== 'cli' ? { server } : {}), label, bindingKey: current.bindingKey, bindingId: randomUUID(),
    ...(current.server ? { boundServer: current.server } : {}),
    ...(manual(owner) && current.cred ? { credentialStored: true } : {}), ...verified });
}

function modelRow(state, accountId, modelId) {
  const row = getModelRows(state, accountId).find((item) => item.id === modelId);
  if (!row) throw new Error('模型不在当前目录中，请先刷新模型目录');
  return row;
}

function identityChange(previous, next) {
  return ['email', 'orgId', 'teamId'].some((k) => previous?.[k] && next?.[k] && previous[k] !== next[k]);
}

function checkedIdentity(who, key) {
  const identity = normalizeIdentity(who);
  // Upstream bodies and CLI output are not trusted data: in particular, a server
  // can echo the submitted credential in an otherwise valid display name or org ID.
  for (const [field, text] of Object.entries(identity)) if (key && text.includes(key)) delete identity[field];
  return identity.email || identity.name ? identity : {};
}

function safeCatalog(data, key) {
  // Even allowlisted upstream strings (family label, UID, etc.) must not persist an echoed key.
  const strings = JSON.stringify(data);
  if (key && strings.includes(JSON.stringify(key).slice(1, -1))) throw new Error('模型目录包含敏感数据，已忽略该结果');
  return data;
}

// Ordinary rows remain RPC-authoritative. Supplement only the exact router UIDs that
// RPC omitted, including their per-unit prices/capabilities and each field's provenance.
function mergeRouterMetadata(catalog, other, uids) {
  const from = other.source;
  const overrides = {}, freeIds = new Set(catalog.freeIds ?? []);
  const add = (field, uid, value) => {
    overrides[field] ??= { ...catalog[field] };
    overrides[field][uid] = value;
  };
  for (const uid of new Set(uids)) {
    if (typeof uid !== 'string' || !uid || ['__proto__', 'constructor', 'prototype'].includes(uid)) continue;
    let addedFree = false;
    for (const [field, sources] of [['prices', 'pricingSources'], ['images', 'imageSources'], ['freeByUid', null]]) {
      if (!Object.hasOwn(other[field] ?? {}, uid) || Object.hasOwn(catalog[field] ?? {}, uid)) continue;
      add(field, uid, other[field][uid]);
      if (sources) add(sources, uid, other[sources]?.[uid] ?? from);
      if (field === 'freeByUid' && other[field][uid] === true) addedFree = true;
    }
    if (addedFree) freeIds.add(uid);
  }
  Object.assign(catalog, overrides);
  if (freeIds.size > (catalog.freeIds?.length ?? 0)) catalog.freeIds = [...freeIds];
}

const unknownAccountName = (key, server) =>
  `Devin · ${createHash('sha256').update(server || DEFAULT_SERVER).update('\0').update(key).digest('hex').slice(0, 12)}`;

export class DevinController {
  constructor({
    statePath,
    devinCliPath = '',
    resolveRef = async () => undefined,
    readGrant,
    writeGrant,
    deleteGrant,
    fetchImpl = fetch,
    cliCredentialsReader = readCliCredentials,
    cliIdentityReader = cliIdentity,
    cliModelsReader = cliModels
  }) {
    this.store = new StateStore(statePath);
    this.devinCliPath = devinCliPath;
    this.resolveRef = resolveRef;
    // Each credential belongs to one exact endpoint. Never replay its protobuf/JSON POST to
    // a redirected host (307/308 preserve the body even when an Authorization header is stripped).
    this.fetchImpl = (url, init) => fetchImpl(url, { ...init, redirect: 'error' });
    this.cliCredentialsReader = cliCredentialsReader;
    this.cliIdentityReader = cliIdentityReader;
    this.cliModelsReader = cliModelsReader;
    this.life = new AbortController();
    this.disposed = false;

    const credDir = join(dirname(statePath), 'credentials');
    this.readGrant =
      readGrant ??
      (async (accountId) => {
        try {
          return JSON.parse(await readFile(join(credDir, `${accountId}.json`), 'utf8'));
        } catch {
          return undefined;
        }
      });
    this.writeGrant =
      writeGrant ??
      (async (accountId, payload) => {
        await mkdir(credDir, { recursive: true, mode: 0o700 });
        await writeFile(join(credDir, `${accountId}.json`), JSON.stringify(payload), { mode: 0o600 });
      });
    this.deleteGrant =
      deleteGrant ??
      (async (accountId) => {
        await rm(join(credDir, `${accountId}.json`), { force: true }).catch(() => {});
      });

    this.quotaCachePath = join(dirname(statePath), 'quota-cache.json');
    this.quotaCache = new Map();
    this.quotaInflight = new Map();
    this.quotaCacheLoaded = false;
    this.quotaLoadPromise = null;
    this.quotaWriteQueue = Promise.resolve();
    this.bindingQueue = Promise.resolve();
    this.dataVersion = 0;
    this.refreshTimer = null;
    this.startupTimer = null;
    this.oauth = new DevinOAuth({
      fetchImpl: this.fetchImpl,
      onSuccess: (payload) => this.bindOAuthLogin(payload)
    });
    this.onChange = async () => {};
    this.operations = Promise.resolve();
    this.appliedAccount = undefined;
    this.routingError = undefined;
  }

  owner(id) {
    if (typeof id !== 'string' || !id) throw new Error('请选择账号');
    const found = this.store.current.accounts.find((a) => a.id === id);
    if (!found) throw new Error('账号不存在');
    return found;
  }

  async ensureQuotaCacheLoaded() {
    if (this.quotaCacheLoaded) return;
    if (!this.quotaLoadPromise) {
      this.quotaLoadPromise = (async () => {
        try {
          const parsed = JSON.parse(await readFile(this.quotaCachePath, 'utf8'));
          // v1 was keyed by card ID, could retain another identity and reported missing usage as zero.
          const entries = parsed?.version === 2 && parsed.entries && typeof parsed.entries === 'object' && !Array.isArray(parsed.entries)
            ? parsed.entries
            : {};
          for (const [id, item] of Object.entries(entries)) {
            if (!id || !item || typeof item !== 'object' || Array.isArray(item)) continue;
            if (!this.quotaCache.has(id)) {
              this.quotaCache.set(id, { ...item, accountId: id });
            }
          }
        } catch {}
        this.quotaCacheLoaded = true;
      })();
    }
    await this.quotaLoadPromise;
  }

  persistQuotaCache() {
    if (this.disposed) return Promise.resolve();
    const snapshot = {
      version: 2,
      entries: Object.fromEntries(
        [...this.quotaCache.entries()].map(([id, entry]) => [id, structuredClone(entry)])
      )
    };
    const task = this.quotaWriteQueue.then(async () => {
      if (this.disposed) return;
      await mkdir(dirname(this.quotaCachePath), { recursive: true, mode: 0o700 });
      if (this.disposed) return;
      const tmp = `${this.quotaCachePath}.${process.pid}.${randomUUID()}.tmp`;
      try {
        await writeFile(tmp, JSON.stringify(snapshot, null, 2) + '\n', { mode: 0o600 });
        if (this.disposed) {
          await rm(tmp, { force: true }).catch(() => {});
          return;
        }
        await rename(tmp, this.quotaCachePath);
      } catch (err) {
        await rm(tmp, { force: true }).catch(() => {});
        throw err;
      }
    });
    this.quotaWriteQueue = task.catch(() => {});
    return task;
  }

  clearCaches(accountId = null, { persist = true } = {}) {
    let changed = false;
    if (accountId) {
      changed = this.quotaCache.delete(accountId);
      this.quotaInflight.delete(accountId);
    } else {
      changed = this.quotaCache.size > 0;
      this.quotaCache.clear();
      this.quotaInflight.clear();
    }
    if (changed && persist && !this.disposed) {
      this.quotaCacheLoaded = true;
      return this.persistQuotaCache().catch(() => {});
    }
    return Promise.resolve();
  }

  serverFor(owner) {
    return normalizeServerUrl(owner?.server || process.env.WINDSURF_API_SERVER_URL?.trim() ||
      this.store.current?.settings?.serverUrl) || DEFAULT_SERVER;
  }

  loginServerFor(owner) { return owner?.boundServer || this.serverFor(owner); }

  async sampleBinding(owner) {
    let key, server, error;
    try {
      if (owner.cliArchived) error = CLI_ARCHIVED;
      else if (owner.authMode === 'cli') {
        const file = await this.cliCredentialsReader();
        key = file?.key;
        if (key) server = normalizeServerUrl(file.server) || DEFAULT_SERVER;
      } else if (owner.authMode === 'reference') {
        server = this.serverFor(owner);
        key = owner.apiKeyRef ? await this.resolveRef(owner.apiKeyRef) : undefined;
      } else {
        const grant = await this.readGrant(owner.id);
        key = grant?.key;
        // A stored manual/OAuth credential must NEVER follow a new global/env endpoint.
        // Real v0.1.8 grants included server. Very old ones without it have only the
        // previously pinned server, explicit account server, or official default to trust.
        if (key) server = normalizeServerUrl(grant.server || owner.boundServer || owner.server) || DEFAULT_SERVER;
      }
    } catch (err) {
      key = undefined;
      error = owner.authMode === 'cli' && err instanceof DevinCliError ? err.message : '凭据读取失败；请检查凭据配置或重新登录。';
    }
    const cred = typeof key === 'string' && key.trim() && server ? { key, server } : undefined;
    return { cred, server, error, bindingKey: keyFor(owner, server, cred?.key) };
  }

  async readCliSource() {
    let value;
    try { value = await this.cliCredentialsReader(); } catch (err) {
      if (err instanceof DevinCliError) throw err;
      throw new DevinCliError(err?.code === 'ENOENT' ? 'CLI_CREDENTIALS_NOT_FOUND' : 'CLI_CREDENTIALS_READ');
    }
    if (!value?.key) throw new Error('本机 devin CLI credentials.toml 中没有 windsurf_api_key');
    return { key: value.key, server: normalizeServerUrl(value.server) || DEFAULT_SERVER };
  }

  async notifyRoutes() {
    if (this.disposed) return;
    try { await this.onChange(); } catch {
      this.routingError ??= '设置已保存，但模型路由更新失败；请刷新后重试。';
    }
  }

  // Local reads only. Serializing observations prevents a slow, earlier read of the
  // credential source from restoring a binding already changed by a later observation.
  bindingFor(accountId, { notify = true } = {}) {
    const op = this.bindingQueue.then(async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        this.life.signal.throwIfAborted();
        const owner = this.owner(accountId);
        const before = observedOwner(owner);
        const referenceDefault = () => [this.store.current?.settings.serverUrl, process.env.WINDSURF_API_SERVER_URL].join('\0');
        const configured = owner.authMode === 'reference' ? referenceDefault() : undefined;
        const sample = await this.sampleBinding(owner);
        const matches = (a) => a && observedOwner(a) === before &&
          (configured === undefined || configured === referenceDefault());
        if (!matches(this.owner(accountId))) continue;
        if (owner.bindingKey === sample.bindingKey && owner.bindingId) return { ...sample, owner: this.owner(accountId) };
        let committed = false;
        const result = await this.store.updateCurrent((next) => {
          const idx = next.accounts.findIndex((a) => a.id === accountId);
          if (!matches(next.accounts[idx])) return null;
          next.accounts[idx] = bind(next.accounts[idx], sample, {
            needsCatalogRefresh: Boolean(next.catalogs[accountId] || next.accounts[idx].needsCatalogRefresh)
          });
          delete next.catalogs[accountId];
          committed = true;
          return next;
        }, { signal: this.life.signal });
        if (!committed) continue;
        stopAllKeepalive();
        await this.clearCaches(accountId);
        return { ...sample, owner: result.accounts.find((a) => a.id === accountId), changed: true };
      }
      throw new Error(BINDING_CHANGED);
    });
    this.bindingQueue = op.catch(() => {});
    return op.then(async (binding) => {
      // Run the routing callback outside the binding queue: route registration can
      // itself request local credentials via the adapter.
      if (binding.changed && notify) await this.notifyRoutes();
      return binding;
    });
  }

  async syncBindings(ids, { notify = true } = {}) {
    const result = new Map();
    for (const id of ids ?? this.store.current?.accounts.map((a) => a.id) ?? []) {
      if (this.store.current.accounts.some((a) => a.id === id)) result.set(id, await this.bindingFor(id, { notify: false }));
    }
    if (notify && [...result.values()].some((b) => b.changed)) await this.notifyRoutes();
    return result;
  }

  async refreshDiskBindings() {
    if (await this.store.refresh()) {
      stopAllKeepalive();
      await this.syncBindings(undefined, { notify: false });
      await this.notifyRoutes();
    }
  }

  onCredentialChanged(kind, subject) {
    const ids = this.store.current?.accounts.filter((a) => kind === 'reference'
      ? a.authMode === 'reference' && a.apiKeyRef === subject
      : kind === 'record' && manual(a) && a.id === subject).map((a) => a.id);
    if (!this.disposed && ids?.length) {
      // Do not await an operation in a credentials store event emitted by writeGrant itself.
      const check = this.operations.then(() => this.syncBindings(ids));
      this.operations = check.catch(() => {});
    }
  }

  resolveCredential(owner) { return this.resolveInferenceCredential(owner); }

  async resolveInferenceCredential(owner) {
    if (!owner) return undefined;
    if (this.disposed) throw new Error('插件已卸载');
    // Another host instance may edit the card/active selection without a local
    // credentials event. Never release its previously configured reference to an old adapter.
    await this.refreshDiskBindings();
    const active = () => this.store.current?.enabled && this.store.current.activeAccountId === owner.id;
    if (!active()) throw new Error(BINDING_CHANGED);
    const current = await this.bindingFor(owner.id);
    if (!active() || !owner.bindingId || this.owner(owner.id).bindingId !== owner.bindingId ||
        current.owner.bindingId !== owner.bindingId || owner.cliArchived) throw new Error(BINDING_CHANGED);
    return current.cred;
  }

  async resolveIdentity(key, server) {
    let who = await whoByKey(key, server, { fetchImpl: this.fetchImpl, signal: this.life.signal });
    if (who === undefined && cliPath(this.devinCliPath)) {
      try {
        const home = await homeFor(key, server, join(dirname(this.store.path), 'cli-cache'));
        const st = await this.cliIdentityReader(home, { executable: this.devinCliPath, signal: this.life.signal });
        if (st === null) who = null;
        else if (st?.user) who = { email: st.user, name: st.user, plan: st.plan || '', ...(st.teamId ? { teamId: st.teamId } : {}) };
      } catch (err) {
        if (err instanceof DevinCliError && err.code === 'CLI_CANCELLED') throw err;
      }
    }
    this.life.signal.throwIfAborted();
    if (who === null) throw Object.assign(new Error('Devin 拒绝了该凭据：未处于已登录状态'), { code: 'DEVIN_SIGNED_OUT' });
    const identity = checkedIdentity(who, key);
    if (Object.keys(identity).length) return { identity, verified: true };
    const fallback = unknownAccountName(key, server);
    return { identity: { email: fallback, name: fallback }, verified: false };
  }

  bindOAuthLogin(payload) {
    const next = this.operations.then(() => this.commitOAuthLogin(payload));
    this.operations = next.catch(() => {});
    return next;
  }

  async commitOAuthLogin({ accountId, key, server, revision: expected, signal }) {
    if (signal?.aborted || this.disposed) throw new Error('登录已取消');
    const { owner } = await this.bindingFor(accountId);
    if (expected !== revision(this.store.current) || server !== this.loginServerFor(owner)) throw new Error(BINDING_CHANGED);
    const { identity, verified } = await this.resolveIdentity(key, server);
    if (signal?.aborted || this.disposed) throw new Error('登录已取消');
    let catalog;
    try {
      catalog = safeCatalog(await fetchCliModelConfigs(key, server, this.fetchImpl, signal), key);
    } catch {}
    const latest = await this.bindingFor(accountId);
    if (latest.owner.bindingId !== owner.bindingId || this.loginServerFor(latest.owner) !== server) throw new Error(BINDING_CHANGED);
    const loggedAt = new Date().toISOString();
    await this.store.mutate(expected, (next) => {
      const idx = next.accounts.findIndex((a) => a.id === accountId);
      if (idx < 0) throw new Error('账号不存在');
      const card = account({ id: owner.id, label: owner.label, server: owner.server, authMode: 'oauth' });
      next.accounts[idx] = bind(card, { cred: { key, server }, server, bindingKey: keyFor(card, server, key) },
        { identity, identityVerified: verified, loggedAt });
      if (!next.activeAccountId) next.activeAccountId = accountId;
      if (catalog) next.catalogs[accountId] = snapshotCatalog(catalog, next.accounts[idx]);
      else {
        if (next.catalogs[accountId] || owner.needsCatalogRefresh) next.accounts[idx].needsCatalogRefresh = true;
        delete next.catalogs[accountId];
      }
      return next;
    }, { signal, beforeCommit: () => this.writeGrant(accountId, { key, server, updatedAt: loggedAt }) });
    stopAllKeepalive();
    await this.clearCaches(accountId);
    await this.notifyRoutes();
  }

  quotaSnapshotFor(accountId) {
    const cached = this.quotaCache.get(accountId);
    const bindingId = this.store.current?.accounts.find((a) => a.id === accountId)?.bindingId;
    const entry = bindingId && cached?.bindingId === bindingId ? cached : undefined;
    const refreshing = this.quotaInflight.has(accountId);
    if (!entry) {
      return {
        accountId,
        state: refreshing ? 'loading' : 'idle',
        windows: [],
        refreshing,
        stale: false,
        updatedAt: null
      };
    }
    const { bindingId: _internal, ...publicEntry } = entry;
    const ttl = publicEntry.state === 'ok' ? 60_000 : 15_000;
    const fresh = typeof publicEntry.fetchedAt === 'number' && Date.now() - publicEntry.fetchedAt < ttl;
    return {
      ...structuredClone(publicEntry),
      refreshing,
      stale: Boolean(publicEntry.stale) || !fresh
    };
  }

  async read(sessionId = '') {
    if (!this.store.current) throw new Error(this.routingError || '无法读取 Devin 账号元数据；原文件未覆盖');
    await this.ensureQuotaCacheLoaded();
    const bindings = await this.syncBindings();
    const state = this.store.current;
    const accounts = state.accounts.map(({ bindingId, bindingKey, ...owner }) => {
      const current = bindings.get(owner.id);
      const displayName = owner.identity?.email || owner.identity?.name || owner.label || owner.id;
      let loginServer;
      try { loginServer = this.loginServerFor(owner); } catch { /* bad environment target: never display it */ }
      return { ...owner, displayName, ...(loginServer ? { loginServer } : {}),
        hasCredential: current?.owner.bindingId === bindingId && Boolean(current?.cred),
        ...(current?.error ? { credentialError: current.error } : owner.needsCatalogRefresh ?
          { bindingNotice: '旧目录的凭据绑定已变更或不可核验。请重新拉取模型目录；本地偏好已保留。' } : {}) };
    });

    const activeStatus = catalogStatus(state, state.activeAccountId);
    const fusion = fusionCatalogOf(state, state.activeAccountId, activeStatus);
    const activeRows = getModelRows(state, state.activeAccountId, activeStatus);
    const sidekickChoices = new Map(activeRows.map((row) => [row.id, row]));
    const sidekicks = fusion.options.sidekicks.map((sidekick) => {
      const row = sidekickChoices.get(sidekick.familyId);
      return { ...sidekick,
        ...(!row ? { unavailable: 'missing' } : row.enabled === false ? { unavailable: 'disabled' }
          : row?.legacy && state.settings?.hideLegacyModels !== false ? { unavailable: 'legacy' } : {}) };
    });
    const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
    const lastAccountUsage = this.getSessionUsage?.();
    const lastRequestUsage = sid && this.getSessionUsage?.(sid);
    let defaultLoginServer;
    try { defaultLoginServer = this.serverFor(); } catch { /* invalid local override; login will explain */ }

    return {
      revision: revision(state),
      route: ROUTE_ID,
      enabled: state.enabled !== false,
      activeAccountId: state.activeAccountId ?? null,
      ...(defaultLoginServer ? { defaultLoginServer } : {}),
      accounts,
      ...(lastAccountUsage ? { lastAccountUsage } : {}),
      ...(lastRequestUsage ? { lastRequestUsage } : {}),
      settings: structuredClone(state.settings),
      ...(this.routingError ? { routingError: this.routingError } : {}),
      ...(this.appliedAccount !== undefined ? { appliedAccount: structuredClone(this.appliedAccount) } : {}),
      catalogs: state.accounts.map((a) => {
        const status = a.id === state.activeAccountId ? activeStatus : catalogStatus(state, a.id);
        const models = a.id === state.activeAccountId ? activeRows : getModelRows(state, a.id, status);
        const hideLegacy = state.settings?.hideLegacyModels !== false;
        const activeModels = hideLegacy ? models.filter((m) => !m.legacy) : models;
        return {
          accountId: a.id,
          count: status.broken ? 0 : models.length,
          visibleCount: status.broken ? 0 : activeModels.length,
          legacyCount: status.broken ? 0 : models.filter((m) => m.legacy).length,
          enabledCount: activeModels.filter((m) => m.enabled).length,
          totalEnabledCount: models.filter((m) => m.enabled).length,
          source: status.source,
          adaptiveState: status.adaptiveState,
          ...(status.broken ? { error: '模型缓存损坏，请重新拉取模型' } : {}),
          ...(status.updatedAt ? { updatedAt: status.updatedAt } : {}),
          models
        };
      }),
      quotas: Object.fromEntries(state.accounts.map((a) => [a.id, this.quotaSnapshotFor(a.id)])),
      fastMode: Boolean(sid && state.fastSessions?.[sid]),
      fastSessionsCount: Object.keys(state.fastSessions ?? {}).length,
      fastModels: activeStatus.broken
        ? {}
        : fastModelMap(activeStatus.families, { fusionFast: fusion.selection?.fastAllowed }),
      fusion: {
        source: fusion.source,
        state: fusion.state,
        ...(fusion.cached ? { cached: true } : {}),
        ...(fusion.updatedAt ? { updatedAt: fusion.updatedAt } : {}),
        handoffAvailable: this.handoffAvailable?.() === true,
        config: fusion.selection?.config ?? {},
        options: { ...fusion.options, sidekicks },
        perAccount: Object.fromEntries(state.accounts.map((a) => [a.id,
          (a.id === state.activeAccountId ? fusion : fusionCatalogOf(state, a.id)).selection?.config ?? {}]))
      },
      login: this.oauth.status()
    };
  }

  // 只读取本地凭据和缓存；首次迁移或发现外部轮换时先使旧快照失效。绝不发起上游请求。
  async readQuota(accountId) {
    await this.refreshDiskBindings();
    await this.ensureQuotaCacheLoaded();
    await this.bindingFor(accountId);
    return this.quotaSnapshotFor(accountId);
  }

  // 拉取与读取解耦：触发后台刷新并立即返回当前持久快照（attach refreshing: true），不卡死 UI。
  async pullQuota(accountId, force = true) {
    await this.refreshDiskBindings();
    await this.ensureQuotaCacheLoaded();
    const binding = await this.bindingFor(accountId);
    const current = this.quotaSnapshotFor(accountId);
    if (force || current.state === 'idle' || current.stale) {
      this.startQuotaRefresh(accountId, binding).catch(() => {});
    }
    return this.quotaSnapshotFor(accountId);
  }

  quota(accountId, force = false) {
    return this.pullQuota(accountId, force);
  }

  // 中间层后台刷新路径：并发获取用量与免费清单、写入持久化文件并支持故障时保留上次有效读数（inflight 去重）。
  startQuotaRefresh(accountId, binding) {
    if (this.disposed) return Promise.resolve();
    if (!binding) return this.bindingFor(accountId).then((b) => this.startQuotaRefresh(accountId, b));
    if (this.owner(accountId).bindingId !== binding.owner.bindingId) return Promise.resolve();
    if (this.quotaInflight.has(accountId)) return this.quotaInflight.get(accountId);
    const { owner, cred } = binding;
    const stillCurrent = () => !this.disposed && this.quotaInflight.get(accountId) === tracked &&
      this.store.current?.accounts.some((a) => a.id === accountId && a.bindingId === owner.bindingId);
    const task = (async () => {
      await this.ensureQuotaCacheLoaded();
      if (!stillCurrent()) return;
      const now = Date.now();
      const base = { accountId, bindingId: owner.bindingId, fetchedAt: now, updatedAt: new Date(now).toISOString() };
      const cached = this.quotaCache.get(accountId);
      const prev = cached?.bindingId === owner.bindingId && cached.state === 'ok' ? cached : undefined;
      let value;
      try {
        if (!cred?.key) {
          value = { ...base, state: 'no-key', windows: [], error: '该账号尚未配置可用凭据，请先登录或填写 API Key。' };
        } else {
          const cachedStatus = catalogStatus(this.store.current, accountId);
          const hasCachedCatalog = ['remote', 'cli'].includes(cachedStatus.source) &&
            this.store.current.catalogs[accountId]?.catalogBindingId === owner.bindingId;
          const usagePromise = fetchUsage(cred.key, cred.server, {
            fetchImpl: this.fetchImpl,
            signal: this.life.signal
          });
          const cfgPromise = hasCachedCatalog
            ? Promise.resolve({ freeIds: cachedStatus.freeIds ?? [], configError: '' })
            : fetchCliModelConfigs(cred.key, cred.server, this.fetchImpl, this.life.signal)
                .then((cfgs) => ({ freeIds: catalogStatus({ ...this.store.current,
                  catalogs: { [accountId]: snapshotCatalog(safeCatalog(cfgs, cred.key), owner) } }, accountId).freeIds, configError: '' }))
                .catch((err) => ({ freeIds: [], configError: rpcMessage(err) }));
          const [usageRes, cfgRes] = await Promise.all([usagePromise, cfgPromise]);
          const freeIds = cfgRes.freeIds ?? [];
          const configError = cfgRes.configError ?? '';
          const mergedUsage =
            freeIds.length || configError
              ? {
                  ...usageRes,
                  windows: (usageRes.windows ?? []).map((w) =>
                    w.kind === '1d' || w.kind === '7d'
                      ? { ...w, ...(freeIds.length ? { notModels: freeIds } : {}) }
                      : w
                  ),
                  ...(freeIds.length ? { freeModels: freeIds } : {}),
                  ...(configError ? { freeModelsNote: `免费模型清单暂未获取（${configError}）` } : {})
                }
              : usageRes;

          if (mergedUsage.expired) {
            value = { ...base, state: 'expired', windows: [], error: 'Devin 登录已失效，请重新登录' };
          } else if (mergedUsage.error) {
            if (prev) {
              value = {
                ...prev,
                fetchedAt: now,
                stale: true,
                staleReason: 'Devin 暂未返回可用额度；显示本绑定的上次结果。'
              };
            } else {
              value = { ...base, state: 'error', windows: [], error: 'Devin 暂未返回可用额度。' };
            }
          } else {
            value = { ...base, state: 'ok', stale: false, ...mergedUsage };
          }
        }
      } catch {
        const msg = '额度读取失败；请检查网络后重试。';
        if (prev) {
          value = { ...prev, fetchedAt: now, stale: true, staleReason: msg };
        } else {
          value = { ...base, state: 'error', windows: [], error: msg };
        }
      }
      // Check the *actual* source again even if no UI read/credentials event occurred while
      // the upstream request was pending. Both identity and quota use the same generation.
      if (!stillCurrent()) return;
      const checked = await this.bindingFor(accountId);
      if (!stillCurrent() || checked.owner.bindingId !== owner.bindingId) return;
      const identity = checkedIdentity(value.identity, cred?.key);
      if (value.identity) {
        if (Object.keys(identity).length) value.identity = identity;
        else delete value.identity;
      }
      const expired = value.state === 'expired';
      if ((expired && (checked.owner.identity || this.store.current.catalogs[accountId])) ||
          (value.state === 'ok' && !value.stale && Object.keys(identity).length &&
          (JSON.stringify(identity) !== JSON.stringify(checked.owner.identity ?? {}) || checked.owner.identityVerified !== true))) {
        let rebound;
        await this.store.updateCurrent((next) => {
          const idx = next.accounts.findIndex((a) => a.id === accountId && a.bindingId === owner.bindingId);
          if (idx < 0 || !stillCurrent()) return null;
          const prior = next.accounts[idx];
          if (expired || (prior.identityVerified === true && identityChange(prior.identity, identity))) {
            // Even an unchanged external token can now identify a different tenant/person.
            // Rotate generations as soon as a response provides evidence; drop old entitlement data.
            rebound = bind(prior, checked, { needsCatalogRefresh: Boolean(next.catalogs[accountId] || prior.needsCatalogRefresh),
              ...(!expired ? { identity, identityVerified: true } : {}) });
            next.accounts[idx] = rebound;
            delete next.catalogs[accountId];
          } else next.accounts[idx] = account({ ...prior, identity, identityVerified: true });
          return next;
        }, { signal: this.life.signal });
        if (rebound && this.quotaInflight.get(accountId) === tracked && this.owner(accountId).bindingId === rebound.bindingId) {
          stopAllKeepalive();
          // The new usage applies to the new identity, but exemption labels came from the former catalog.
          delete value.freeModels;
          delete value.freeModelsNote;
          value.windows = value.windows.map(({ notModels, ...w }) => w);
          value.bindingId = rebound.bindingId;
          this.quotaCache.set(accountId, value);
          this.dataVersion++;
          await this.persistQuotaCache().catch(() => {});
          await this.notifyRoutes();
          return;
        }
      }
      if (!stillCurrent()) return;
      this.quotaCache.set(accountId, value);
      this.dataVersion++;
      await this.persistQuotaCache().catch(() => {});
    })();
    const tracked = task.finally(() => {
      if (this.quotaInflight.get(accountId) === tracked) this.quotaInflight.delete(accountId);
    });
    this.quotaInflight.set(accountId, tracked);
    return tracked;
  }

  // 后台定时保暖：让活跃账号额度缓存与持久化文件常新，UI 只做纯读取，不因打开设置触发阻塞网络请求。
  startBackgroundRefresh() {
    if (this.disposed || this.refreshTimer) return;
    const maybeRefreshActive = async () => {
      const state = this.store.current;
      const accountId = state?.activeAccountId;
      if (this.disposed || !accountId) return;
      const owner = state.accounts.find((a) => a.id === accountId);
      if (!owner) return;
      await this.pullQuota(accountId, false);
    };
    this.startupTimer = setTimeout(() => {
      this.startupTimer = null;
      void maybeRefreshActive().catch(() => {});
    }, 1200);
    this.startupTimer.unref?.();
    this.refreshTimer = setInterval(() => {
      void maybeRefreshActive().catch(() => {});
    }, 30_000);
    this.refreshTimer.unref?.();
  }

  async invoke(request) {
    if (this.disposed) throw new Error('插件已卸载');
    if (!request || typeof request !== 'object') throw new Error('请求格式错误');
    const { op } = request;
    const sid = typeof request.sessionId === 'string' ? request.sessionId.trim() : '';
    if (op === 'read') {
      const read = this.operations.then(async () => {
        await this.refreshDiskBindings();
        return this.read(sid);
      });
      this.operations = read.catch(() => {});
      return read;
    }
    if (op === 'loginStatus') return this.oauth.status();
    if (op === 'cancelLogin') return this.oauth.cancel(request.jobId);
    if (op === 'readQuota') return this.readQuota(request.accountId);
    if (op === 'pullQuota') return this.pullQuota(request.accountId, request.force !== false);
    if (op === 'quota') return this.quota(request.accountId, request.force === true);
    if (op === 'setFastMode') {
      const nextOp = this.operations.then(async () => {
        if (this.disposed) throw new Error('插件已卸载');
        await this.refreshDiskBindings();
        const clearAll = request.clearAll === true;
        const targetSid = clearAll ? '' : assertSessionId(sid);
        if (!clearAll && typeof request.enabled !== 'boolean') {
          throw new Error('快速模式开关必须是布尔值');
        }
        await this.store.mutate(revision(this.store.current), (next) => {
          next.fastSessions ??= {};
          if (clearAll) {
            next.fastSessions = {};
          } else if (request.enabled) {
            // 维持最近使用上限：重新插入放到末尾并裁剪至上限内
            delete next.fastSessions[targetSid];
            next.fastSessions[targetSid] = true;
            const keys = Object.keys(next.fastSessions);
            if (keys.length > 500) {
              for (let i = 0; i < keys.length - 500; i++) delete next.fastSessions[keys[i]];
            }
          } else {
            delete next.fastSessions[targetSid];
          }
          return next;
        });
        return this.read(targetSid);
      });
      this.operations = nextOp.catch(() => {});
      return nextOp;
    }

    const next = this.operations.then(() => this.change(request));
    this.operations = next.catch(() => {});
    return next;
  }

  async importCli(request) {
    const accounts = this.store.current.accounts;
    const slot = accounts.find((a) => a.authMode === 'cli' && !a.cliArchived);
    if (request.accountId && request.accountId !== slot?.id) {
      throw new Error('CLI 导入仅更新跟随本机登录的专用账号卡，不会覆盖其他账号');
    }
    const card = slot ?? account({ id: this.generateAccountId(accounts, 'devin-cli'), label: 'Devin CLI', authMode: 'cli' });
    // Reconcile first: if import subsequently fails, do not leave the former identity on display.
    if (slot) await this.bindingFor(slot.id);
    const expected = revision(this.store.current);
    const cred = await this.readCliSource();
    const { key, server } = cred;
    let resolved;
    try { resolved = await this.resolveIdentity(key, server); }
    catch (err) {
      // A still-present file can already be signed out. Do not leave its former
      // verified identity/router catalog/quota attached when the import is refused.
      if (slot && err?.code === 'DEVIN_SIGNED_OUT') {
        const current = await this.bindingFor(slot.id);
        if (current.cred?.key === key && current.cred.server === server) {
          await this.store.updateCurrent((next) => {
            const idx = next.accounts.findIndex((a) => a.id === slot.id && a.bindingId === current.owner.bindingId);
            if (idx < 0) return null;
            next.accounts[idx] = bind(next.accounts[idx], current, { needsCatalogRefresh: true });
            delete next.catalogs[slot.id];
            return next;
          }, { signal: this.life.signal });
          stopAllKeepalive();
          await this.clearCaches(slot.id);
          await this.notifyRoutes();
        }
      }
      throw err;
    }
    const { identity, verified } = resolved;
    let catalog;
    try { catalog = safeCatalog(await fetchCliModelConfigs(key, server, this.fetchImpl, this.life.signal), key); } catch {}
    const current = slot ? (await this.bindingFor(slot.id)).cred : await this.readCliSource();
    if (current?.key !== key || current?.server !== server) throw new Error(BINDING_CHANGED);
    const bindingKey = keyFor(card, server, key);
    let bindingChanged = false;
    await this.store.mutate(expected, (next) => {
      const idx = next.accounts.findIndex((a) => a.id === card.id);
      const previous = next.accounts[idx];
      const same = previous?.bindingKey === bindingKey && !(previous?.identityVerified && verified && identityChange(previous.identity, identity));
      bindingChanged = Boolean(previous && !same);
      const base = same ? previous : bind(previous ?? card, { cred, server, bindingKey });
      const entry = account({ ...base, identity, identityVerified: verified, loggedAt: new Date().toISOString() });
      if (idx < 0) next.accounts.push(entry);
      else next.accounts[idx] = entry;
      if (!next.activeAccountId) next.activeAccountId = entry.id;
      // A repeated import of the very same binding need not overwrite a richer CLI+RPC catalog.
      if (catalog && (!same || !next.catalogs[entry.id])) {
        next.catalogs[entry.id] = snapshotCatalog(catalog, entry);
        delete entry.needsCatalogRefresh;
      }
      else if (!same) {
        if (next.catalogs[entry.id] || previous?.needsCatalogRefresh) entry.needsCatalogRefresh = true;
        delete next.catalogs[entry.id];
      }
      return next;
    }, { signal: this.life.signal });
    if (bindingChanged) { stopAllKeepalive(); await this.clearCaches(card.id); }
    await this.notifyRoutes();
    return this.read();
  }

  async saveAccount(request) {
    const input = request.account ?? {};
    if (Object.keys(input).some((k) => !['id', 'label', 'authMode', 'apiKeyRef', 'server'].includes(k))) {
      throw new Error('账号包含只读字段或不支持的凭据字段');
    }
    // Validate the ID, label, URL, mode and reference before any secret-store access or network I/O.
    const draft = account(input);
    const previous = this.store.current.accounts.find((a) => a.id === draft.id);
    if (request.createOnly === true && previous) throw new Error('账号 ID 已存在；请换用新 ID，或从原账号卡进入编辑');
    const plaintext = typeof request.apiKey === 'string' ? request.apiKey.trim() : '';
    if (plaintext && draft.authMode !== 'api-key') throw new Error('仅手动 API Key 模式接受新密钥');
    if (draft.authMode === 'cli' && (previous?.authMode !== 'cli' || draft.server)) {
      throw new Error('请使用「同步本机 CLI 登录」；本机 CLI 的凭据和服务地址均跟随其登录文件');
    }
    if (draft.authMode !== 'reference' && draft.apiKeyRef) throw new Error('仅凭据引用模式接受引用名');
    const candidate = account({ ...draft, ...(previous?.cliArchived && draft.authMode === 'cli' ? { cliArchived: true } : {}) });
    const sameMode = previous?.authMode === candidate.authMode;
    let grant;
    if (manual(candidate) && sameMode) {
      try { grant = await this.readGrant(candidate.id); }
      catch { throw new Error('无法读取已存凭据；请检查凭据存储后重试。'); }
    }
    const configuredChange = sameMode && (previous.server ?? '') !== (candidate.server ?? '');
    if (manual(candidate) && !plaintext && configuredChange && grant?.key) {
      throw new Error(candidate.authMode === 'api-key'
        ? '密钥仍绑定原服务地址；更换服务地址必须重新输入目标服务的 API Key，不会将旧密钥发往新地址。'
        : '浏览器登录凭据仍绑定原服务地址；请新建目标服务账号并重新登录。');
    }
    if (candidate.authMode === 'api-key' && !plaintext && !grant?.key) throw new Error('请输入 Devin API Key（cog_…）或 Session Token');

    let sample, verified, commitGrant;
    if (plaintext) {
      // A rotation on an existing card is NOT an endpoint migration. Prefer the actual
      // grant binding even if the default/env target changed since the first save.
      const server = sameMode && !configuredChange && grant?.key
        ? (normalizeServerUrl(grant.server || previous.boundServer || previous.server) || DEFAULT_SERVER)
        : this.serverFor(candidate);
      const who = await this.resolveIdentity(plaintext, server);
      const loggedAt = new Date().toISOString();
      verified = { identity: who.identity, identityVerified: who.verified, loggedAt };
      sample = { cred: { key: plaintext, server }, server, bindingKey: keyFor(candidate, server, plaintext) };
      commitGrant = () => this.writeGrant(candidate.id, { key: plaintext, server, updatedAt: loggedAt });
    } else if (manual(candidate) && !sameMode) {
      // A newly configured OAuth card never borrows an orphaned grant from a former card of the same ID.
      sample = { bindingKey: keyFor(candidate) };
      commitGrant = () => this.deleteGrant(candidate.id);
    } else {
      sample = await this.sampleBinding({ ...candidate, ...(sameMode && previous.boundServer ? { boundServer: previous.boundServer } : {}) });
      if (manual(previous) && !sameMode) commitGrant = () => this.deleteGrant(candidate.id);
    }
    const same = previous?.bindingKey === sample.bindingKey && !(previous?.identityVerified && verified?.identityVerified &&
      identityChange(previous.identity, verified.identity));
    const entry = same
      ? account({ ...previous, label: candidate.label, server: candidate.server, apiKeyRef: candidate.apiKeyRef, ...verified })
      : bind(candidate, sample, verified);
    await this.store.mutate(request.revision, (next) => {
      const idx = next.accounts.findIndex((a) => a.id === entry.id);
      if (idx < 0) next.accounts.push(entry);
      else next.accounts[idx] = entry;
      if (!next.activeAccountId && !entry.cliArchived) next.activeAccountId = entry.id;
      if (!same) {
        if (next.catalogs[entry.id] || previous?.needsCatalogRefresh) entry.needsCatalogRefresh = true;
        delete next.catalogs[entry.id];
      }
      return next;
    }, { signal: this.life.signal, beforeCommit: commitGrant });
    if (previous && !same) { stopAllKeepalive(); await this.clearCaches(entry.id); }
    await this.notifyRoutes();
    return this.read();
  }

  async readCliCatalog(cred) {
    if (!cliPath(this.devinCliPath)) throw new DevinCliError('CLI_NOT_FOUND');
    const home = await homeFor(cred.key, cred.server, join(dirname(this.store.path), 'cli-cache'));
    const opts = { executable: this.devinCliPath, signal: this.life.signal };
    const data = await (this.cliModelsReader === cliModels ? cliCatalog : this.cliModelsReader)(home, opts);
    const raw = Array.isArray(data) ? { families: data } : data;
    if (!Array.isArray(raw?.families)) throw new DevinCliError('CLI_PARSE');
    // An older reader returning just families is not a v2 account entitlement catalog.
    const fields = ['catalogVersion', 'families', 'prices', 'pricingSources', 'images', 'imageSources',
      'freeIds', 'freeByUid', 'fusionRoutes', 'adaptive'];
    return { ...Object.fromEntries(fields.filter((k) => Object.hasOwn(raw, k)).map((k) => [k, raw[k]])),
      source: 'cli', updatedAt: new Date().toISOString(),
      ...(Array.isArray(raw.fusionRoutes) ? { fusionSource: 'cli' } : {}) };
  }

  async refreshModels(accountId) {
    const { owner, cred } = await this.bindingFor(accountId);
    if (!cred) throw new Error(owner.cliArchived ? CLI_ARCHIVED : '该账号未配置凭据，无法核验模型目录');
    const previous = this.store.current.catalogs[accountId];
    let catalog, rpcError;
    try { catalog = await fetchCliModelConfigs(cred.key, cred.server, this.fetchImpl, this.life.signal); }
    catch (err) { rpcError = err; }
    this.life.signal.throwIfAborted();
    if (!catalog || !Object.hasOwn(catalog, 'adaptive') || !Array.isArray(catalog.fusionRoutes)) {
      let supplement, cached = false;
      try { supplement = await this.readCliCatalog(cred); }
      catch (err) {
        this.life.signal.throwIfAborted();
        if (!catalog) throw new Error(`模型目录读取失败：${cliMessage(err)}；RPC：${rpcMessage(rpcError)}`);
        if (err instanceof DevinCliError && err.code === 'CLI_CANCELLED') throw err;
        if (previous?.catalogVersion === 2 && previous.catalogBindingId === owner.bindingId &&
            previous.catalogServer === cred.server && previous.catalogCliVersion === CLI_VERSION) {
          supplement = previous;
          cached = true;
        }
      }
      if (!catalog) catalog = supplement;
      else if (supplement?.catalogVersion === 2) {
        const uids = [];
        if (!Object.hasOwn(catalog, 'adaptive') && Object.hasOwn(supplement, 'adaptive')) {
          catalog.adaptive = supplement.adaptive ? { ...supplement.adaptive,
            source: supplement.adaptive.source ?? supplement.source, ...(cached ? { cached: true } : {}) } : null;
          if (catalog.adaptive) uids.push(catalog.adaptive.routerUid);
        }
        if (!Array.isArray(catalog.fusionRoutes) && Array.isArray(supplement.fusionRoutes)) {
          catalog.fusionRoutes = supplement.fusionRoutes;
          catalog.fusionSource = supplement.fusionSource ?? supplement.source;
          if (cached) catalog.fusionRoutesCached = true;
          catalog.fusionRoutesUpdatedAt = supplement.fusionRoutesUpdatedAt ?? supplement.updatedAt;
          uids.push(...catalog.fusionRoutes);
        }
        // RPC may already list the router but omit its price/image declaration. Only a
        // matching exact UID in the supplement may add missing evidence. Never substitute
        // a lead/sidekick price or inferred capabilities for the composite/router UID.
        if (catalog.adaptive?.routerUid && catalog.adaptive.routerUid === supplement.adaptive?.routerUid) {
          uids.push(catalog.adaptive.routerUid);
        }
        if (Array.isArray(catalog.fusionRoutes) && Array.isArray(supplement.fusionRoutes)) {
          const reported = new Set(supplement.fusionRoutes);
          uids.push(...catalog.fusionRoutes.filter((uid) => reported.has(uid)));
        }
        mergeRouterMetadata(catalog, supplement, uids);
      }
    }
    const latest = await this.bindingFor(accountId);
    if (latest.owner.bindingId !== owner.bindingId) throw new Error(BINDING_CHANGED);
    safeCatalog(catalog, cred.key);
    await this.store.updateCurrent((next) => {
      if (!next.accounts.some((a) => a.id === accountId && a.bindingId === owner.bindingId)) throw new Error(BINDING_CHANGED);
      next.catalogs[accountId] = snapshotCatalog(catalog, owner);
      delete next.accounts.find((a) => a.id === accountId).needsCatalogRefresh;
      return next;
    }, { signal: this.life.signal });
    await this.notifyRoutes();
    return this.read();
  }

  async change(request) {
    if (request.revision !== revision(this.store.current)) throw new Error('设置已改变，请刷新后重试');
    if (this.disposed) throw new Error('插件已卸载');
    const { op, accountId } = request;

    if (op === 'startLogin') {
      const { owner } = await this.bindingFor(accountId);
      if (request.revision !== revision(this.store.current)) throw new Error(BINDING_CHANGED);
      const server = this.loginServerFor(owner);
      if (request.expectedServer !== undefined && request.expectedServer !== server) throw new Error('登录服务地址已改变，请刷新后重新确认');
      return this.oauth.start({ accountId, revision: request.revision, server });
    }

    if (op === 'importCli') return this.importCli(request);
    if (op === 'saveAccount') return this.saveAccount(request);

    if (op === 'models') return this.refreshModels(accountId);

    const previousActive = this.store.current.activeAccountId;
    const previousServer = this.store.current.settings.serverUrl;
    await this.store.mutate(request.revision, (next) => {
      if (op === 'removeAccount') {
        this.owner(accountId);
        if (this.oauth.status().accountId === accountId && ['launching', 'waiting', 'verifying'].includes(this.oauth.status().state)) {
          throw new Error('请先取消该账号的登录');
        }
        next.accounts = next.accounts.filter((a) => a.id !== accountId);
        if (next.activeAccountId === accountId) {
          next.activeAccountId = next.accounts.find((a) => !a.cliArchived)?.id ?? null;
        }
        delete next.catalogs[accountId];
        delete next.modelSettings[accountId];
        delete next.fusion[accountId];
      } else if (op === 'selectAccount') {
        if (accountId !== null && this.owner(accountId).cliArchived) throw new Error(CLI_ARCHIVED);
        next.activeAccountId = accountId;
      } else if (op === 'setProviderEnabled') {
        if (typeof request.enabled !== 'boolean') throw new Error('Provider 启用状态必须是布尔值');
        next.enabled = request.enabled;
      } else if (op === 'saveSettings') {
        const s = request.settings ?? {};
        const nextHideLegacy = s.hideLegacyModels === undefined
          ? (next.settings?.hideLegacyModels !== false)
          : s.hideLegacyModels;
        if (typeof nextHideLegacy !== 'boolean') throw new Error('过滤老旧模型开关必须是布尔值');
        // Omitted fields keep their current value, matching hideLegacyModels:
        // a partial saveSettings must not silently reset keepalive or the server.
        next.settings = {
          cacheKeepalive: s.cacheKeepalive === undefined
            ? next.settings?.cacheKeepalive ?? normalizeKeepaliveSettings(undefined)
            : normalizeKeepaliveSettings(s.cacheKeepalive),
          serverUrl: s.serverUrl === undefined
            ? next.settings?.serverUrl ?? ''
            : normalizeServerUrl(s.serverUrl),
          hideLegacyModels: nextHideLegacy
        };
      } else if (op === 'setHideLegacyModels') {
        if (typeof request.enabled !== 'boolean') throw new Error('过滤老旧模型开关必须是布尔值');
        next.settings = {
          ...next.settings,
          hideLegacyModels: request.enabled
        };
      } else if (op === 'setModelEnabled') {
        this.owner(accountId);
        assertModelId(request.modelId);
        if (typeof request.enabled !== 'boolean') throw new Error('模型启用状态必须是布尔值');
        const row = modelRow(next, accountId, request.modelId);
        const bucket = { ...(next.modelSettings[accountId] ?? {}) };
        bucket[request.modelId] = { ...row.settings, enabled: request.enabled };
        next.modelSettings[accountId] = bucket;
      } else if (op === 'saveModelSettings') {
        this.owner(accountId);
        assertModelId(request.modelId);
        const settings = normalizeModelSettings(request.settings ?? {});
        const row = modelRow(next, accountId, request.modelId);
        const effective = effectiveModel(row.defaults, settings);
        if (effective.maxTokens > effective.contextWindow) {
          throw new Error('maxTokens 不得超过有效 contextWindow');
        }
        if (settings.defaultReasoning !== undefined && settings.defaultReasoning !== null) {
          const efforts = effective.reasoningEfforts;
          if (!efforts || efforts === false || !(settings.defaultReasoning in efforts)) {
            throw new Error('默认思考档位未被有效思考档位映射支持');
          }
        }
        const bucket = { ...(next.modelSettings[accountId] ?? {}) };
        const previous = row.settings;
        const { enabled, ...parameters } = settings;
        const kept = enabled === undefined && previous.enabled !== undefined ? { enabled: previous.enabled } : {};
        const merged = enabled === undefined ? { ...kept, ...parameters } : { ...settings };
        if (Object.keys(merged).length) bucket[request.modelId] = merged;
        else delete bucket[request.modelId];
        if (Object.keys(bucket).length) next.modelSettings[accountId] = bucket;
        else delete next.modelSettings[accountId];
      } else if (op === 'resetModelSettings') {
        this.owner(accountId);
        assertModelId(request.modelId);
        modelRow(next, accountId, request.modelId);
        const bucket = { ...(next.modelSettings[accountId] ?? {}) };
        delete bucket[request.modelId];
        if (Object.keys(bucket).length) next.modelSettings[accountId] = bucket;
        else delete next.modelSettings[accountId];
      } else if (op === 'saveFusion') {
        this.owner(accountId);
        const config = normalizeFusionConfig(request.config ?? {});
        if (Object.keys(config).length) next.fusion[accountId] = config;
        else delete next.fusion[accountId];
      } else {
        throw new Error(`未知操作：${op}`);
      }
      return next;
    }, { signal: this.life.signal, ...(op === 'removeAccount' ? { beforeCommit: () => this.deleteGrant(accountId) } : {}) });

    if (op === 'removeAccount') {
      await this.clearCaches(accountId);
    }
    if (previousActive !== this.store.current.activeAccountId || this.store.current.enabled === false ||
        (op === 'saveSettings' && !this.store.current.settings.cacheKeepalive.enabled)) stopAllKeepalive();
    if (previousServer !== this.store.current.settings.serverUrl || previousActive !== this.store.current.activeAccountId) {
      await this.syncBindings(undefined, { notify: false });
    }
    await this.notifyRoutes();
    return this.read();
  }

  generateAccountId(accounts, prefix = 'account') {
    let i = 1;
    while (accounts.some((a) => a.id === `${prefix}-${i}`)) i++;
    return `${prefix}-${i}`;
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    if (this.startupTimer) clearTimeout(this.startupTimer);
    this.startupTimer = null;
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    this.refreshTimer = null;
    this.life.abort();
    this.oauth.dispose();
    stopAllKeepalive();
    this.clearCaches(null, { persist: false });
  }
}
