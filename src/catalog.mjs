import { readFile } from 'node:fs/promises';
import { CLI_VERSION, DEFAULT_SERVER, MODEL_CONFIGS_RPC, PB, dec, fields, metadata } from './pb.mjs';
import { CORE_THINKING_LEVELS, FUSION_MODEL_ID, ROUTE_DISPLAY_NAME, ROUTE_ID, assertModelId } from './state.mjs';
import { fusionRouteIndex, parseFusionRoute, selectFusionRoute } from './fusion-routes.mjs';
import { isLegacyModelFamily, normalizeModelId } from './model-generations.mjs';

export const snapshotData = JSON.parse(await readFile(new URL('./catalog-snapshot.json', import.meta.url), 'utf8'));

export const isClaude = (id) => /claude/i.test(String(id));

export function familiesOf(rows) {
  return rows.map(([uid, label, aliases, vs]) => ({
    uid,
    label,
    aliases,
    models: vs.map(([id, name, context, output]) => ({ id, name, context, output }))
  }));
}

export const SNAPSHOT_FAMILIES = familiesOf(snapshotData.families);
export const SNAPSHOT_FREE = Array.isArray(snapshotData.freeIds) ? snapshotData.freeIds : [];
export const SNAPSHOT_PRICES = snapshotData.prices && typeof snapshotData.prices === 'object' ? snapshotData.prices : {};
export const SNAPSHOT_FUSION_ROUTES = snapshotData.fusionRoutes;
const NO_IMAGES = new Set(snapshotData.noImages);
export const SNAPSHOT_IMAGES = Object.fromEntries(
  snapshotData.families.flatMap(([, , , vs]) => vs.map(([id]) => [id, !NO_IMAGES.has(id)]))
);
// v1 could write the entire built-in catalog with source='remote' after an empty parse.
// A source label alone is not evidence of this account's prices or routing privileges.
export const CATALOG_VERSION = 2;
const accountSource = (source) => source === 'remote' || source === 'cli';
const record = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const validId = (v) => { try { assertModelId(v); return true; } catch { return false; } };
const routerName = (id) => ['adaptive', 'fusion'].includes(id?.toLowerCase());
const positiveInteger = (v) => Number.isSafeInteger(v) && v > 0 ? v : undefined;

export const LEVEL_RANK = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const LEVELS = [
  ['none', 'none'],
  ['xhigh', 'xhigh'],
  ['minimal', 'minimal'],
  ['min', 'minimal'],
  ['low', 'low'],
  ['medium', 'medium'],
  ['high', 'high'],
  ['max', 'max']
];
const TIERS = [
  ['fast', 'Fast'],
  ['priority', 'Priority'],
  ['lightning', 'Lightning']
];
const FAST_TIERS = ['lightning', 'fast', 'priority'];
const FAST_TIER_LABELS = { lightning: 'Lightning', fast: 'Fast', priority: 'Fast' };
const fastLabelOf = (tier, models) => tier === 'lightning' && models.some((m) => /\bUltrafast\b/i.test(m?.name))
  ? 'Ultrafast' : FAST_TIER_LABELS[tier] || 'Fast';
const FAST_ID_SUFFIX_RE = /-(?:lightning|fast|priority)(?:-(?:none|minimal|min|low|medium|high|xhigh|max))?$/i;

export const isFastVariantId = (id) => FAST_ID_SUFFIX_RE.test(String(id ?? ''));

export function levelOf(id) {
  const low = String(id).toLowerCase();
  for (const [word, level] of LEVELS) {
    if (low.endsWith('-' + word) || low.endsWith('_' + word)) return level;
  }
  return '';
}

export function tierOf(id) {
  const low = String(id).toLowerCase();
  for (const [word] of TIERS) {
    for (const sep of ['-', '_']) {
      if (low.endsWith(sep + word)) {
        const l = levelOf(low.slice(0, -(sep + word).length));
        if (l) return [word, l];
      }
    }
  }
  return ['', levelOf(id)];
}

const named = (f, id) => f.uid === id || (Array.isArray(f.aliases) && f.aliases.includes(id));

export function byLevel(f, tier) {
  const out = {};
  for (const m of f.models ?? []) {
    const [t, l] = tierOf(m.id);
    if (t === tier && l && m.id !== f.uid && !out[l]) out[l] = m.id;
  }
  return out;
}

export const efforts = (f, tier) => {
  const by = byLevel(f, tier);
  return LEVEL_RANK.filter((l) => by[l]);
};

export const tiers = (f) => TIERS.map(([w]) => w).filter((t) => Object.keys(byLevel(f, t)).length > 0);

function suffixed(id) {
  const i = id.lastIndexOf('-');
  if (i < 0) return false;
  const word = id.slice(i + 1).toLowerCase();
  return !TIERS.some(([w]) => w === word) && levelOf(id.slice(0, i)) !== '';
}

export function defaultModel(f) {
  return f.models.find((m) => !suffixed(m.id)) ?? f.models[0];
}

export function defaultLevel(f) {
  if (f.models.length) {
    const [t, l] = tierOf(defaultModel(f).id);
    if (!t && l) return l;
  }
  return 'medium';
}

export function nearest(want, levels) {
  const at = LEVEL_RANK.indexOf(want);
  if (at < 0 || !levels.length || levels.includes(want)) return want;
  let best = want;
  let dist = LEVEL_RANK.length;
  for (const l of levels) {
    const i = LEVEL_RANK.indexOf(l);
    const d = Math.abs(i - at);
    if (d < dist || (d === dist && i > at)) [best, dist] = [l, d];
  }
  return best;
}

function fastSiblingOf(families, baseFamily) {
  if (!Array.isArray(families) || !baseFamily?.uid) return null;
  for (const tier of FAST_TIERS) {
    const sibling = families.find((g) => g !== baseFamily && named(g, `${baseFamily.uid}-${tier}`));
    if (sibling?.models?.length) return { tier, family: sibling };
  }
  return null;
}

function baseUidForFastFamily(families, family) {
  if (!Array.isArray(families) || !family?.uid) return null;
  for (const tier of FAST_TIERS) {
    if (!family.uid.endsWith('-' + tier)) continue;
    const base = family.uid.slice(0, -(tier.length + 1));
    if (families.some((g) => g !== family && named(g, base))) return { tier, base };
  }
  return null;
}

export function fastTierOf(family, families = []) {
  return FAST_TIERS.find((tier) => Object.keys(byLevel(family, tier)).length > 0)
    || fastSiblingOf(families, family)?.tier
    || '';
}

export function fastModelMap(families, { fusionFast = false } = {}) {
  const out = {};
  for (const f of families ?? []) {
    if (baseUidForFastFamily(families, f)) continue;
    const directTier = FAST_TIERS.find((tier) => Object.keys(byLevel(f, tier)).length > 0) ?? '';
    if (directTier) {
      const ls = efforts(f, directTier);
      if (ls.length) {
        out[f.uid] = { tier: directTier, label: fastLabelOf(directTier, f.models), efforts: ls };
        continue;
      }
    }
    const sib = fastSiblingOf(families, f);
    if (sib) {
      out[f.uid] = { tier: sib.tier, label: fastLabelOf(sib.tier, sib.family.models), efforts: efforts(sib.family, '') };
    }
  }
  if (fusionFast) {
    out[FUSION_MODEL_ID] = { tier: 'fast', label: 'Fast', efforts: [] };
  }
  return out;
}

// Map DSH effort ('off') to Devin's effort ('none') before resolving variant.
const toDevinEffort = (e) => (e === 'off' ? 'none' : e);

export function variantFor(families, model, effort, { fast = false } = {}) {
  const devinEffort = toDevinEffort(effort);
  for (const f of families) {
    if (!named(f, model) || !f.models?.length) continue;
    if (fast) {
      const directFt = FAST_TIERS.find((t) => Object.keys(byLevel(f, t)).length > 0) ?? '';
      if (directFt) {
        const ls = efforts(f, directFt);
        const by = byLevel(f, directFt);
        if (devinEffort && ls.length) {
          const id = by[nearest(devinEffort, ls)];
          if (id) return id;
        }
        if (ls.length) return by[nearest(defaultLevel(f), ls)] || by[ls[0]];
      }
      const sib = fastSiblingOf(families, f);
      if (sib) {
        const s = sib.family;
        const ls = efforts(s, '');
        const by = byLevel(s, '');
        const pick = devinEffort && ls.length ? by[nearest(devinEffort, ls)] : undefined;
        // For sibling fast families where max-level is bare defaultModel (e.g. swe-1-7-lightning vs -medium):
        if (pick && (!devinEffort || ['none', 'minimal', 'low', 'medium'].includes(devinEffort) || ls.includes(devinEffort))) {
          return pick;
        }
        return defaultModel(s)?.id || pick || s.models[0].id;
      }
    }
    const ls = efforts(f, '');
    const by = byLevel(f, '');
    if (devinEffort && ls.length) {
      const id = by[nearest(devinEffort, ls)];
      if (id) return id;
    }
    if (defaultModel(f)) {
      if (devinEffort) {
        const id = by[nearest(devinEffort, ls)];
        if (id) return id;
      }
      return defaultModel(f).id;
    }
  }
  for (const f of families) {
    for (const tier of tiers(f)) {
      if (!model.endsWith('-' + tier) || !named(f, model.slice(0, -(tier.length + 1)))) continue;
      const by = byLevel(f, tier);
      const ls = efforts(f, tier);
      return by[nearest(devinEffort || defaultLevel(f), ls)] || by[ls[0]];
    }
  }
  // The offline profile already supplies SNAPSHOT_FAMILIES. Never use official
  // aliases/variants to fill holes in a private or explicitly empty account catalog.
  return model;
}

const unanimous = (values) => values.length && values.every((v) => v === values[0]) ? values[0] : undefined;
const hasPositivePrice = (p) => [p?.input, p?.output, p?.cache?.read, p?.cache?.write].some((n) => n > 0);

function pricingFlags(ids, free, prices, evidence) {
  const flags = ids.map((id) => free.has(id) ? true : evidence.freeByUid?.[id]);
  const conflicting = ids.map((id, i) => flags[i] === true && hasPositivePrice(prices.get(id)));
  const conflict = conflicting.includes(true);
  const clearFlags = flags.map((flag, i) => conflicting[i] ? undefined : flag);
  const isFree = unanimous(clearFlags);
  const known = ids.filter((id) => prices.has(id));
  const first = prices.get(known[0]);
  // Prices are canonical records; never project one quoted effort as *all* efforts' price.
  const mixed = known.some((id) => JSON.stringify(prices.get(id)) !== JSON.stringify(first));
  const complete = known.length === ids.length;
  const source = unanimous(known.map((id) => evidence.pricingSources?.[id] ?? evidence.source));
  return {
    ...(typeof isFree === 'boolean' ? { free: isFree } : {}),
    ...(clearFlags.includes(true) && isFree !== true ? { mixedFree: true } : {}),
    ...(!conflict && !mixed && complete && first ? { cost: first } : {}),
    ...(conflict ? { pricingConflict: true } : mixed ? { mixedCost: true } : {}),
    ...(source ? { costSource: source } : {}),
    pricingState: conflict ? 'unknown' : mixed ? 'mixed' : isFree === true ? 'reported' : !first ? 'unknown'
      : complete && [first.input, first.output, first.cache?.read, first.cache?.write].every(Number.isFinite) ? 'reported' : 'partial'
  };
}

export function listed(families, images = {}, free = new Set(), prices = new Map(), evidence = {}) {
  const priceFor = (ids) => pricingFlags(ids, free, prices, evidence);
  const imageFor = (ids) => {
    const image = unanimous(ids.map((id) => images[id]));
    if (typeof image !== 'boolean') return {};
    const source = unanimous(ids.map((id) => evidence.imageSources?.[id] ?? evidence.source));
    return { image, ...(source ? { imageSource: source } : {}) };
  };
  const fastMetaFor = (f) => {
    const directTier = FAST_TIERS.find((t) => Object.keys(byLevel(f, t)).length > 0) ?? '';
    const sib = directTier ? null : fastSiblingOf(families, f);
    const ft = directTier || sib?.tier || '';
    if (!ft) return {};
    const ids = directTier ? Object.values(byLevel(f, directTier)) : (sib?.family?.models ?? []).map((m) => m.id);
    const cf = priceFor(ids);
    return {
      fastTier: ft,
      fastLabel: fastLabelOf(ft, directTier ? f.models : sib.family.models),
      ...(cf.cost ? { fastCost: cf.cost } : {}),
      ...(cf.mixedCost ? { fastMixedCost: true } : {}),
      ...(cf.pricingConflict ? { fastPricingConflict: true } : {}),
      ...(typeof cf.free === 'boolean' ? { fastFree: cf.free } : {}),
      ...(cf.mixedFree ? { fastMixedFree: true } : {}),
      ...(cf.costSource ? { fastCostSource: cf.costSource } : {}),
      fastPricingState: cf.pricingState
    };
  };
  const out = [];
  const seen = new Set();
  const add = (m) => {
    if (seen.has(m.id) || routerName(m.id)) return;
    seen.add(m.id);
    out.push(m);
  };
  for (const f of families) {
    // 快速模式变体（-lightning / -fast / -priority）不在模型列表中单独展示，统一通过 ⚡ 快速模式开关触发。
    if (!f.models.length || baseUidForFastFamily(families, f)) continue;
    const context = f.models.find((m) => m.context)?.context ?? 0;
    const output = f.models.find((m) => m.output)?.output ?? 0;
    const ids = [...new Set([defaultModel(f).id, ...Object.values(byLevel(f, ''))])];
    const sibling = fastSiblingOf(families, f)?.family;
    const imageIds = [...f.models.map((m) => m.id), ...(sibling?.models ?? []).map((m) => m.id)];
    const isLegacy = isLegacyModelFamily(f.uid) && f.models.every((m) => isLegacyModelFamily(m.id));
    add({
      id: f.uid,
      name: f.label,
      context,
      output,
      efforts: efforts(f, ''),
      legacy: isLegacy,
      ...imageFor(imageIds),
      ...priceFor(ids),
      ...fastMetaFor(f)
    });
    if (f.models.length === 1) continue;
    for (const m of f.models) {
      if (m.id === f.uid || tierOf(m.id)[1] || isFastVariantId(m.id)) continue;
      add({
        id: m.id,
        name: m.name,
        context: m.context || context,
        output: m.output || output,
        efforts: [],
        ...imageFor([m.id]),
        ...priceFor([m.id]),
        legacy: isLegacyModelFamily(m.id)
      });
    }
  }
  return out;
}

// ── Protobuf & CLI catalog parsing ──────────────────────────────────────────────

const priceDimensions = new Map([
  ['input', 'input'], ['output', 'output'], ['cached input', 'read'], ['cache read', 'read'],
  ['cache write', 'write'], ['cache creation', 'write']
]);
const nonnegative = (n) => typeof n === 'number' && Number.isFinite(n) && n >= 0;
const modelLabel = (value, fallback) => typeof value === 'string' && value.trim() ? value : fallback;

function priceFrom(input, output, read, write) {
  const price = {};
  if (nonnegative(input)) price.input = input;
  if (nonnegative(output)) price.output = output;
  if (nonnegative(read) || nonnegative(write)) {
    price.cache = { ...(nonnegative(read) ? { read } : {}), ...(nonnegative(write) ? { write } : {}) };
  }
  return Object.keys(price).length ? price : undefined;
}

function readPrice(bytes, p) {
  let label = '';
  let unit = '';
  let value;
  for (const h of fields(bytes)) {
    if (h.num === 1 && h.wire === 2) label = dec.decode(h.data).trim().toLowerCase();
    else if (h.num === 3 && h.wire === 2) unit = dec.decode(h.data);
    else if (h.num === 2 && h.wire === 5) value = new DataView(h.data.buffer, h.data.byteOffset, 4).getFloat32(0, true);
  }
  const dimension = priceDimensions.get(label);
  if (dimension && unit === '1M tokens' && nonnegative(value)) p[dimension] = +value.toPrecision(7);
}

// Only structured router families, or the exact router UID, identify Adaptive.
// A family label or model name alone is not an entitlement. Multiple distinct
// routers with no declared selector are ambiguous; do not silently pick one.
function selectAdaptive(candidates) {
  return new Set(candidates.map((c) => c.routerUid)).size === 1 ? candidates[0] : undefined;
}

function adaptiveFrom(uid, name, context, output, image, source) {
  return { routerUid: uid, name: name || 'Adaptive', source,
    ...(positiveInteger(context) ? { context } : {}), ...(positiveInteger(output) ? { output } : {}),
    ...(typeof image === 'boolean' ? { image } : {}) };
}

function parseRpcCatalog(b, official = true) {
  const fams = new Map();
  const images = {};
  const freeByUid = {};
  const prices = {};
  const routes = new Set();
  const candidates = [];
  let sawFusion = false;
  let sawAdaptive = false;
  const top = fields(b);
  if (b.length && !top.length) throw new Error('GetCliModelConfigs: 模型配置无法解析');
  for (const f of top) {
    if (f.num !== 1 || f.wire !== 2) continue;
    let uid = '';
    let name = '';
    let context, output, image, tier;
    let fam = '';
    let famLabel = '';
    const p = {};
    for (const g of fields(f.data)) {
      if (g.num === 22 && g.wire === 2) uid = dec.decode(g.data);
      else if (g.num === 1 && g.wire === 2) name = dec.decode(g.data);
      else if (g.num === 5 && g.wire === 0) image = g.n !== 0;
      else if (g.num === 18 && g.wire === 0) context = g.n;
      else if (g.num === 24 && g.wire === 0) tier = g.n;
      else if (g.num === 32 && g.wire === 2) readPrice(g.data, p);
      else if (g.num === 23 && g.wire === 2) {
        for (const h of fields(g.data)) {
          if (h.num === 13 && h.wire === 0) output = h.n;
          else if (h.num === 23 && h.wire === 2) fam = dec.decode(h.data);
        }
      } else if (g.num === 30 && g.wire === 2) {
        for (const h of fields(g.data)) if (h.num === 1 && h.wire === 2) famLabel = dec.decode(h.data);
      }
    }
    // Prefer structured family metadata, not marketing names. When the family
    // UID is absent, field 30 is the family label (unlike field 1: model name).
    const family = (fam || famLabel).toLowerCase();
    const adaptive = family === 'adaptive' || (!family && uid.toLowerCase() === 'adaptive');
    const fusion = family === 'fusion' || Boolean(parseFusionRoute(uid));
    sawAdaptive ||= adaptive;
    sawFusion ||= fusion;
    if (!validId(uid)) continue;
    if (typeof image === 'boolean') images[uid] = image;
    if ([1, 2, 3, 4].includes(tier)) freeByUid[uid] = tier === 4;
    const price = priceFrom(p.input, p.output, p.read, p.write);
    if (price) prices[uid] = price;
    if (adaptive) {
      candidates.push(adaptiveFrom(uid, name || famLabel, context, output, image, 'remote'));
      continue;
    }
    if (fusion) {
      if (parseFusionRoute(uid)) routes.add(uid);
      continue;
    }
    const id = fam || famLabel || uid;
    if (!validId(id) || routerName(id) || routerName(uid)) continue;
    let e = fams.get(id);
    if (!e) {
      const known = official && snapshotData.families.find(([u]) => u === id);
      fams.set(id, (e = { uid: id, label: famLabel || name || id, aliases: known ? known[2] : [], models: [] }));
    }
    e.models.push({ id: uid, name: name || uid, context: positiveInteger(context) ?? 0, output: positiveInteger(output) ?? 0 });
  }
  const router = selectAdaptive(candidates);
  return { catalogVersion: CATALOG_VERSION, families: [...fams.values()], images, freeByUid, prices,
    freeIds: Object.keys(freeByUid).filter((id) => freeByUid[id] && !hasPositivePrice(prices[id])),
    ...(sawFusion ? { fusionRoutes: [...routes] } : {}),
    ...(router ? { adaptive: router } : sawAdaptive && !candidates.length ? { adaptive: null } : {}) };
}

export const parseModelConfigs = (b) => parseRpcCatalog(b).images;
export const parseFree = (b) => new Set(parseRpcCatalog(b).freeIds);
export const parsePrices = (b) => new Map(Object.entries(parseRpcCatalog(b).prices));
export const parseConfigFamilies = (b) => parseRpcCatalog(b).families;
export const parseFusionRoutesFromConfig = (b) => parseRpcCatalog(b).fusionRoutes ?? [];

export function parseCostSummary(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const p = {};
  for (const m of text.matchAll(/(?:^|[\s·;,])\$(\d+(?:\.\d+)?)\s*\/\s*1M\s+(cached input|cache read|cache write|cache creation|input|output)\b/gi)) {
    p[priceDimensions.get(m[2].toLowerCase())] = Number(m[1]);
  }
  return priceFrom(p.input, p.output, p.read, p.write) ?? null;
}

export function parseCliCatalog(text) {
  let list;
  try { list = JSON.parse(text); } catch {}
  // No version marker on malformed/unrecognized output. A valid empty families
  // array is distinct and must not fall back to a previously broader catalog.
  if (!Array.isArray(list?.families)) return { families: [] };
  const families = [];
  const images = {};
  const freeByUid = {};
  const prices = {};
  const fusionRoutes = new Set();
  const candidates = [];
  for (const f of list.families) {
    if (!validId(f?.family_uid) || !Array.isArray(f.variants)) return { families: [] };
    const family = f.family_uid.toLowerCase();
    const models = [];
    for (const v of f.variants) {
      const uid = v?.model_uid;
      if (!validId(uid)) continue;
      const name = modelLabel(v.label, uid);
      const tier = typeof v.cost_tier === 'string' ? v.cost_tier.trim().toLowerCase() : '';
      if (tier === 'free') freeByUid[uid] = true;
      else if (['low cost', 'med cost', 'medium cost', 'high cost'].includes(tier)) freeByUid[uid] = false;
      const cost = parseCostSummary(v.cost_summary);
      if (cost) prices[uid] = cost;
      // Most CLI releases do not expose an image flag. Never borrow a lead's
      // or a same-named public model's capability for a router/private model.
      if (typeof v.supports_images === 'boolean') images[uid] = v.supports_images;
      const context = positiveInteger(v.max_context_tokens);
      const output = positiveInteger(v.max_output_tokens);
      if (family === 'adaptive') candidates.push(adaptiveFrom(uid, modelLabel(v.label, modelLabel(f.family_label, 'Adaptive')), context, output, images[uid], 'cli'));
      else if (family === 'fusion') { if (parseFusionRoute(uid)) fusionRoutes.add(uid); }
      else if (!routerName(uid) && !parseFusionRoute(uid)) models.push({ id: uid, name, context: context ?? 0, output: output ?? 0 });
    }
    if (models.length) families.push({
      uid: f.family_uid,
      label: modelLabel(f.family_label, f.family_uid),
      aliases: Array.isArray(f.aliases) ? f.aliases.filter(validId) : [],
      models
    });
  }
  const router = selectAdaptive(candidates);
  return { catalogVersion: CATALOG_VERSION, families, images, freeByUid, prices,
    freeIds: Object.keys(freeByUid).filter((id) => freeByUid[id] && !hasPositivePrice(prices[id])),
    ...(router ? { adaptive: router } : !candidates.length ? { adaptive: null } : {}), fusionRoutes: [...fusionRoutes] };
}

export const parseFamilies = (text) => parseCliCatalog(text).families;
export const parseFusionRoutesFromFamilies = (text) => parseCliCatalog(text).fusionRoutes ?? [];

export async function fetchCliModelConfigs(key, server, fetchImpl = fetch, signal) {
  const res = await fetchImpl(server + MODEL_CONFIGS_RPC, {
    method: 'POST', redirect: 'error',
    headers: { 'Content-Type': 'application/proto', 'Connect-Protocol-Version': '1' },
    body: new PB().bytes(1, metadata(key)).done(),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000)
  });
  if (!res.ok) throw new Error(`GetCliModelConfigs: HTTP ${res.status}`);
  const catalogServer = server.replace(/\/+$/, '');
  const catalog = parseRpcCatalog(new Uint8Array(await res.arrayBuffer()), catalogServer === DEFAULT_SERVER);
  return {
    ...catalog, catalogServer, source: 'remote',
    ...(catalog.fusionRoutes ? { fusionRoutesVersion: CLI_VERSION, fusionServer: catalogServer, fusionSource: 'remote' } : {}),
    updatedAt: new Date().toISOString()
  };
}

// ── Per-model defaults, overrides & Core projection ─────────────────────────────

// DSH 的 compaction-basic 在 contextWindow - maxTokens - headroomTokens（默认 65536）<= 0 时
// 判定目标模型没有压力预算，自动压缩和模型切换会直接失败；过高的默认输出预留也会
// 挤占消息与压缩判定空间。因此默认输出上限不超过 128K（131072），同时仍受
// completionBudgetTokens 约束，手工覆盖仍可在安全预算内按需调高。
export const COMPLETION_CONTEXT_RATIO = 3 / 4;
export const COMPACTION_HEADROOM_TOKENS = 65536;
export const DEFAULT_MAX_OUTPUT_TOKENS = 131072;

export function completionBudgetTokens(contextWindow) {
  const window = positiveInteger(contextWindow);
  if (window === undefined) return undefined;
  return Math.max(
    1,
    Math.min(Math.floor(window * COMPLETION_CONTEXT_RATIO), window - COMPACTION_HEADROOM_TOKENS - 1)
  );
}

function defaultMaxOutputTokens(contextWindow, reportedOutput) {
  const budget = completionBudgetTokens(contextWindow);
  const cap = budget === undefined ? DEFAULT_MAX_OUTPUT_TOKENS : Math.min(DEFAULT_MAX_OUTPUT_TOKENS, budget);
  const reported = positiveInteger(reportedOutput);
  return reported === undefined ? cap : Math.min(reported, cap);
}

function coreEffortsFromDevin(effortsList) {
  if (!Array.isArray(effortsList) || !effortsList.length) return false;
  const out = {};
  for (const e of effortsList) {
    if (e === 'none') out.off = 'none';
    else if (CORE_THINKING_LEVELS.includes(e)) out[e] = e;
  }
  return Object.keys(out).some((k) => k !== 'off') ? out : false;
}

export function defaultReasoningFor(effortsMap, declared = null) {
  if (!effortsMap || effortsMap === false || typeof effortsMap !== 'object' || Array.isArray(effortsMap)) return null;
  return typeof declared === 'string' && Object.hasOwn(effortsMap, declared) ? declared : null;
}

export function modelDefaults(entry) {
  const contextWindow = positiveInteger(entry?.context) ?? 200000;
  const maxTokens = defaultMaxOutputTokens(contextWindow, entry?.output);
  const reasoningEfforts = coreEffortsFromDevin(entry?.efforts);
  const imageInput = entry?.image === true;
  return {
    contextWindow,
    maxTokens,
    reasoningEfforts,
    defaultReasoning: null,
    imageInput,
    toolsEnabled: true
  };
}

export function effectiveModel(defaults, settings = {}) {
  const effective = { ...defaults };
  if (settings.contextWindow !== undefined) effective.contextWindow = settings.contextWindow;
  if (settings.maxTokens !== undefined) effective.maxTokens = settings.maxTokens;
  const maxTokensLimit = completionBudgetTokens(effective.contextWindow);
  if (maxTokensLimit !== undefined && effective.maxTokens > maxTokensLimit) effective.maxTokens = maxTokensLimit;
  if (settings.reasoningEfforts !== undefined) effective.reasoningEfforts = settings.reasoningEfforts;
  if (settings.temperature !== undefined) effective.temperature = settings.temperature;
  if (settings.imageInput !== undefined) effective.imageInput = settings.imageInput;
  if (settings.toolsEnabled !== undefined) effective.toolsEnabled = settings.toolsEnabled;
  effective.defaultReasoning = defaultReasoningFor(
    effective.reasoningEfforts,
    settings.defaultReasoning === undefined ? defaults.defaultReasoning : settings.defaultReasoning
  );
  return effective;
}

function validateCatalogFamilies(families) {
  if (!Array.isArray(families) || families.length > 1000) {
    throw new Error('本地模型缓存格式错误');
  }
  for (const f of families) {
    if (!record(f) || !Array.isArray(f.models) || f.models.some((m) => !validId(m?.id))) {
      throw new Error('本地模型缓存格式错误');
    }
    assertModelId(f.uid);
  }
  // Router capabilities live in their own authenticated catalog records. An
  // old/manually written family named Adaptive must not become an ordinary model.
  return families.filter((f) => !routerName(f.uid) && !parseFusionRoute(f.uid) && f.models.length);
}

const serverOf = (state, owner) => (owner?.boundServer || process.env.WINDSURF_API_SERVER_URL?.trim()
  || owner?.server || state?.settings?.serverUrl || DEFAULT_SERVER).replace(/\/+$/, '');

function emptyStatus(source, server) {
  return { source, server, families: [], images: {}, freeIds: [], freeByUid: {}, prices: new Map(),
    pricingByUid: {}, fusionRoutes: [], fusionSource: 'unknown', adaptiveState: 'unknown' };
}

function uncachedStatus(server, owner) {
  if (server !== DEFAULT_SERVER || !owner || owner.needsCatalogRefresh || owner.cliArchived) return emptyStatus('unknown', server);
  const status = emptyStatus('local-snapshot', server);
  // Snapshot prices are offline estimates, never account free-tier assertions.
  return { ...status, families: SNAPSHOT_FAMILIES, images: SNAPSHOT_IMAGES, prices: new Map(Object.entries(SNAPSHOT_PRICES)),
    pricingByUid: Object.fromEntries(Object.entries(SNAPSHOT_PRICES).map(([uid, p]) => [uid, { ...p, source: status.source }])) };
}

function cachedAdaptive(raw, source) {
  if (!validId(raw?.routerUid) || parseFusionRoute(raw.routerUid) || raw.routerUid.toLowerCase() === 'fusion') return undefined;
  return { ...adaptiveFrom(raw.routerUid, typeof raw.name === 'string' ? raw.name : '', raw.context, raw.output,
    raw.image, accountSource(raw.source) ? raw.source : source), ...(raw.cached === true ? { cached: true } : {}) };
}

export function catalogStatus(state, accountId) {
  const owner = state?.accounts?.find((a) => a.id === accountId);
  const server = serverOf(state, owner);
  if (owner?.cliArchived) return emptyStatus('unknown', server);
  const cached = owner ? state?.catalogs?.[accountId] : undefined;
  if (!cached || (cached.catalogServer && cached.catalogServer !== server)
    || (cached.catalogBindingId && cached.catalogBindingId !== owner?.bindingId)
    || (owner?.bindingId && cached.catalogVersion === CATALOG_VERSION && cached.catalogBindingId !== owner.bindingId)) {
    return uncachedStatus(server, owner);
  }
  // An unbound legacy cache may have come from the public server. Do not pass
  // its routes/prices to a private endpoint. Per-account settings remain intact.
  if (server !== DEFAULT_SERVER && !cached.catalogServer && cached.fusionServer !== server) return emptyStatus('unknown', server);
  try {
    const families = validateCatalogFamilies(cached.families);
    const current = cached.catalogVersion === CATALOG_VERSION && cached.catalogServer === server && accountSource(cached.source)
      && (!cached.catalogCliVersion || cached.catalogCliVersion === CLI_VERSION);
    const source = current ? cached.source : 'legacy-cache';
    const reportedAdaptive = current ? cachedAdaptive(cached.adaptive, source) : undefined;
    // AssignModel has been verified for this exact router, not arbitrary custom
    // protocol names. Retain extracted metadata, but don't publish an unusable route.
    const adaptive = reportedAdaptive?.routerUid === 'adaptive' ? reportedAdaptive : undefined;
    const routesBound = Array.isArray(cached.fusionRoutes) && cached.fusionRoutesVersion === CLI_VERSION
      && cached.fusionServer === server;
    const fusionRoutes = routesBound ? cached.fusionRoutes.filter((uid) => parseFusionRoute(uid)) : [];
    const fusionReported = routesBound && (current || fusionRoutes.length > 0);
    const fusionSource = fusionReported ? (current && accountSource(cached.fusionSource) ? cached.fusionSource : source) : 'unknown';
    const ids = new Set(families.flatMap((f) => f.models.map((m) => m.id)).concat(fusionRoutes));
    if (adaptive) ids.add(adaptive.routerUid);
    const freeSet = new Set(current && Array.isArray(cached.freeIds) ? cached.freeIds : []);
    const images = {}, imageSources = {}, freeByUid = {}, pricingByUid = {}, pricingSources = {};
    const prices = new Map();
    const perSource = (s) => current && accountSource(s) ? s : source;
    const observed = (v) => current || v > 0 ? v : undefined;
    for (const id of ids) {
      const rawImage = cached.images?.[id] ?? (adaptive?.routerUid === id ? adaptive.image : undefined);
      // Older RPC parsers turned omitted image flags into false. Don't assert
      // that false was actually reported; a positive flag is useful with its source.
      if (typeof rawImage === 'boolean' && (current || rawImage)) {
        images[id] = rawImage;
        imageSources[id] = perSource(cached.imageSources?.[id] ?? (adaptive?.routerUid === id ? adaptive.source : undefined));
      }
      const flag = cached.freeByUid?.[id];
      const free = current ? (typeof flag === 'boolean' ? flag : freeSet.has(id) ? true : undefined) : undefined;
      if (typeof free === 'boolean') freeByUid[id] = free;
      const p = cached.prices?.[id];
      // Older parsers filled missing dimensions with 0; those zeroes cannot be
      // distinguished from observed zeroes until this account is refreshed.
      const price = priceFrom(observed(p?.input), observed(p?.output), observed(p?.cache?.read), observed(p?.cache?.write));
      if (price) prices.set(id, price);
      if (!price && free === undefined) continue;
      const ps = perSource(cached.pricingSources?.[id] ?? (adaptive?.routerUid === id ? adaptive.source : undefined));
      pricingSources[id] = ps;
      pricingByUid[id] = { ...price, ...(typeof free === 'boolean' ? { free } : {}), source: ps };
    }
    return {
      families, images, imageSources, prices, source, server, pricingByUid, pricingSources, freeByUid,
      // A contradictory 'Free' flag and a positive quote must not exempt this
      // UID from quota accounting. Keep both inputs in pricingByUid for diagnosis.
      freeIds: Object.keys(freeByUid).filter((id) => freeByUid[id] && !hasPositivePrice(prices.get(id))),
      adaptiveState: adaptive ? 'listed' : reportedAdaptive ? 'unsupported' : current && cached.adaptive === null ? 'unavailable' : 'unknown',
      ...(adaptive ? { adaptive } : {}), fusionRoutes, fusionSource, fusionReported,
      ...(cached.fusionRoutesCached === true && fusionReported ? { fusionCached: true } : {}),
      ...(fusionReported && cached.fusionRoutesUpdatedAt ? { fusionUpdatedAt: cached.fusionRoutesUpdatedAt } : {}),
      ...(cached.updatedAt ? { updatedAt: cached.updatedAt } : {})
    };
  } catch {
    return { ...emptyStatus('invalid-cache', server), broken: true };
  }
}

export function getModelRows(state, accountId, status = catalogStatus(state, accountId)) {
  if (status.broken) return [];
  const free = new Set(status.freeIds);
  const entries = listed(status.families, status.images, free, status.prices, status);
  if (status.adaptive) {
    const { routerUid, name, context, output, source, cached } = status.adaptive;
    entries.push({ id: 'adaptive', type: 'adaptive', routerUid, name, context, output, source,
      ...(cached ? { cached: true } : {}), image: status.images[routerUid], imageSource: status.imageSources[routerUid],
      ...pricingFlags([routerUid], free, status.prices, status) });
  }
  const bucket = accountId && state?.modelSettings?.[accountId] && typeof state.modelSettings[accountId] === 'object'
    ? state.modelSettings[accountId]
    : {};
  const rows = entries.map((entry) => {
    const override = Object.hasOwn(bucket, entry.id) ? bucket[entry.id] : undefined;
    const settings = override && typeof override === 'object' && !Array.isArray(override) ? override : {};
    const defaults = modelDefaults(entry);
    const effective = effectiveModel(defaults, settings);
    const warnings = [];
    if (entry.type === 'adaptive') {
      // Its backend and effort are assigned per turn. Local overrides cannot
      // create reasoning choices or image capability the router did not report.
      effective.reasoningEfforts = false;
      effective.defaultReasoning = null;
      if (!defaults.imageInput && effective.imageInput) {
        effective.imageInput = false;
        warnings.push('Adaptive 路由未声明图片输入；已忽略手工开启设置。');
      }
      if (settings.reasoningEfforts || typeof settings.defaultReasoning === 'string') {
        warnings.push('Adaptive 由服务端按轮选择模型与思考能力，手工思考档位不生效。');
      }
    } else if (settings.imageInput === true && defaults.imageInput === false) {
      warnings.push('已强制开启图片输入：目录未声明该模型支持图片，请确认服务端能力。');
    }
    if (entry.type !== 'adaptive' && typeof settings.defaultReasoning === 'string' && settings.defaultReasoning !== effective.defaultReasoning) {
      warnings.push(`已保存的默认思考档位 ${settings.defaultReasoning} 不在当前目录中；暂不强制该档位，请重新选择。`);
    }
    const completionBudget = completionBudgetTokens(effective.contextWindow);
    if (settings.maxTokens !== undefined && completionBudget !== undefined && settings.maxTokens > completionBudget) {
      warnings.push(`已保存的最大输出 ${settings.maxTokens} 超过为自动压缩预留空间后的上限 ${completionBudget}：有效调用按上限收敛，原设置保留，请按需下调或恢复默认。`);
    }
    const { context, output, efforts: _efforts, image, imageSource, ...row } = entry;
    return {
      ...row, name: entry.name || entry.id, source: entry.source ?? status.source,
      ...(typeof image === 'boolean' ? { imageInputSupported: image, imageSource } : {}),
      ...(positiveInteger(context) ? { reportedContext: context } : {}),
      ...(positiveInteger(output) ? { reportedOutput: output } : {}),
      legacy: entry.legacy === true,
      enabled: settings.enabled !== false,
      settings: structuredClone(settings),
      ...(warnings.length ? { settingsWarning: warnings.join(' ') } : {}),
      defaults,
      effective
    };
  });
  // 已启用模型置顶，各自内部保持原有目录顺序。
  rows.sort((a, b) => Number(b.enabled) - Number(a.enabled));
  return rows;
}

// A reported combo is separate evidence from its individual models. A public
// snapshot can supply *candidate* combinations, never an account entitlement.
export function fusionCatalogOf(state, accountId, status = catalogStatus(state, accountId)) {
  const latestOnly = state?.settings?.hideLegacyModels !== false;
  const families = latestOnly
    ? status.families
      .map((f) => ({ ...f, models: f.models.filter((m) => !isLegacyModelFamily(m.id)) }))
      .filter((f) => f.models.length)
    : status.families;
  const ids = new Set(families.flatMap((f) => f.models.map((m) => normalizeModelId(m?.id))));
  const knownIds = new Set([
    ...families.flatMap((f) => [f.uid, ...(Array.isArray(f.aliases) ? f.aliases : [])]),
    ...ids
  ].map(normalizeModelId));
  const available = (uid) => {
    const { lead, sidekick } = parseFusionRoute(uid, knownIds) ?? {};
    const untiered = ({ uid, tier } = {}) => normalizeModelId(tier ? uid.slice(0, -(tier.length + 1)) : uid);
    return ids.has(untiered(lead)) && ids.has(untiered(sidekick));
  };
  let routes = [], source = 'unknown', availability = 'unknown';
  if (accountId && !status.broken && status.fusionReported) {
    source = status.fusionSource;
    availability = source === 'legacy-cache' ? 'unconfirmed' : status.fusionRoutes.length ? 'listed' : 'unavailable';
    routes = latestOnly ? status.fusionRoutes.filter(available) : status.fusionRoutes;
  } else if (accountId && !status.broken && status.server === DEFAULT_SERVER && ids.size) {
    routes = SNAPSHOT_FUSION_ROUTES.filter(available);
    if (routes.length) { source = 'local-snapshot'; availability = 'unconfirmed'; }
  }
  const index = fusionRouteIndex(routes, families);
  const selection = selectFusionRoute(index, state?.fusion?.[accountId]);
  const origin = { source, state: availability,
    ...(status.fusionCached ? { cached: true } : {}), ...(status.fusionUpdatedAt ? { updatedAt: status.fusionUpdatedAt } : {}) };
  return {
    ...origin, selection: selection ? { ...selection, ...origin } : null,
    options: { leads: index.leads, sidekicks: index.sidekicks }
  };
}

function fusionDescriptor(selection, status) {
  const lead = status.families.flatMap((f) => f.models).find((m) => m?.id === selection.leadUid);
  const contextWindow = positiveInteger(lead?.context) ?? 200000;
  const maxTokens = defaultMaxOutputTokens(contextWindow, lead?.output);
  // A single profile is shared by standard and session-fast calls. Enable
  // images only when every selectable *combination UID* explicitly supports it.
  const routes = [selection.routeUid, selection.fastRouteUid].filter(Boolean);
  const image = selection.state === 'listed' && routes.every((id) => status.images[id] === true);
  return {
    id: FUSION_MODEL_ID,
    name: selection.state === 'unconfirmed' ? 'Fusion（未确认）' : 'Fusion',
    api: isClaude(selection.leadUid) ? 'anthropic-messages' : 'openai-completions',
    contextWindow,
    maxTokens,
    input: image ? ['text', 'image'] : ['text'],
    // lead 的思考档位由 Fusion 配置（leadEffort）决定，不走 DSH 逐次档位选择。
    reasoningEfforts: false
  };
}

function profileCost(row) {
  if (row.free === true) return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const p = row.cost;
  if (!p) return undefined;
  return { ...(nonnegative(p.input) ? { input: p.input } : {}), ...(nonnegative(p.output) ? { output: p.output } : {}),
    ...(nonnegative(p.cache?.read) ? { cacheRead: p.cache.read } : {}), ...(nonnegative(p.cache?.write) ? { cacheWrite: p.cache.write } : {}) };
}

export function profileFor(state, fusionSelection, resolvedCatalog) {
  if (state.enabled === false) return null;
  const accountId = state.activeAccountId;
  const owner = state.accounts?.find((a) => a.id === accountId);
  if (!owner) return null;
  const status = resolvedCatalog?.status ?? catalogStatus(state, accountId);
  if (status.broken) throw new Error('模型缓存损坏，请重新拉取模型');
  const rows = resolvedCatalog?.rows ?? getModelRows(state, accountId, status);
  const hideLegacy = state?.settings?.hideLegacyModels !== false;
  const models = rows
    .filter((row) => row.enabled && (!hideLegacy || !row.legacy))
    .map((row) => ({
      id: row.id,
      name: row.name,
      api: isClaude(row.id) ? 'anthropic-messages' : 'openai-completions',
      contextWindow: row.effective.contextWindow,
      maxTokens: row.effective.maxTokens,
      input: row.effective.imageInput ? ['text', 'image'] : ['text'],
      ...(row.cost || row.free === true ? { cost: profileCost(row) } : {}),
      ...(row.effective.reasoningEfforts ? { reasoningEfforts: row.effective.reasoningEfforts } : { reasoningEfforts: false })
    }));
  const selection = fusionSelection === undefined ? fusionCatalogOf(state, accountId, status).selection : fusionSelection;
  if (selection) models.push(fusionDescriptor(selection, status));
  return {
    provider: ROUTE_ID,
    displayName: ROUTE_DISPLAY_NAME,
    families: status.families,
    pricingByUid: status.pricingByUid,
    ...(models.some((m) => m.id === 'adaptive') ? { adaptive: status.adaptive } : {}),
    models
  };
}
