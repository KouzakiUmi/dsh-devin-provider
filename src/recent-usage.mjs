// Plugin-owned, ephemeral UI data. Core 0.2.3-alpha.4's usage events carry tokens, not a USD bill.
// Never persist a prompt, credential, assignment JWT, endpoint, raw response or account identifier here.
export function createRecentUsage(limit = 128) {
  const sessions = new Map();
  let latest;
  const modelId = id => typeof id === 'string' && id.length > 0 && id.length <= 200 && !/[\x00-\x1f\x7f]/.test(id);
  return {
    record(sample) {
      if (!modelId(sample?.model) || !modelId(sample.responseModel)) return;
      const total = sample.cost?.total;
      const known = Number.isFinite(total) && total >= 0;
      const state = sample.pricingState === 'free' && known && total === 0 ? 'free'
        : sample.pricingState === 'estimated' && known ? 'estimated' : 'unknown';
      const row = { model: sample.model, responseModel: sample.responseModel, pricingState: state,
        ...(state !== 'unknown' ? { estimatedUsd: total } : {}) };
      latest = row;
      const sid = sample.sessionId;
      if (typeof sid !== 'string' || !sid.trim() || sid.length > 256 || /[\x00-\x1f\x7f]/.test(sid)) return;
      sessions.delete(sid);
      sessions.set(sid, row);
      while (sessions.size > limit) sessions.delete(sessions.keys().next().value);
    },
    get(sid) {
      const entry = sid === undefined ? latest : sessions.get(sid);
      return entry && { ...entry };
    }
  };
}
