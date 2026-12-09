// These are catalog estimates in USD, never Devin's ACU/credit/quota ledger. Only the
// active account's confirmed USD/1M entry for the exact billable UID is eligible.
const dimensions = ['input', 'output', 'cacheRead', 'cacheWrite'];
const validRate = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;
export const emptyPiCost = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 });

export function requestPricing({ pricingByUid, priceUid, tokens, calculateCost }) {
  const unknown = { pricingState: 'unknown' };
  if (!pricingByUid || !Object.hasOwn(pricingByUid, priceUid)) return unknown;
  const quote = pricingByUid[priceUid];
  if (!quote || !tokens || !['remote', 'cli'].includes(quote.source)
    || !dimensions.every((d) => Number.isSafeInteger(tokens[d]) && tokens[d] >= 0)) return unknown;
  const rates = { input: quote.input, output: quote.output, cacheRead: quote.cache?.read, cacheWrite: quote.cache?.write };
  if (Object.values(rates).some((rate) => rate !== undefined && !validRate(rate))) return unknown;
  if (quote.free === true) {
    // A free tier plus a positive token price is ambiguous; neither overrides the other.
    return Object.values(rates).some((rate) => rate > 0) ? unknown : { pricingState: 'free', cost: emptyPiCost() };
  }
  if (!Object.values(rates).some(validRate)) return unknown;

  const cost = {};
  const usedRates = {};
  for (const dimension of dimensions) {
    const count = tokens[dimension];
    const rate = rates[dimension];
    // A missing write price doesn't affect an instance with zero writes. It must
    // not turn a positive write count into zero cost, or become a catalog rate.
    if (count === 0 || rate !== undefined) {
      usedRates[dimension] = rate ?? 0;
      const amount = count * (usedRates[dimension] / 1e6);
      if (!Number.isFinite(amount)) return unknown;
      cost[dimension] = amount;
    }
  }
  if (dimensions.some((d) => !Object.hasOwn(cost, d))) return { pricingState: 'unknown', cost };

  // Equivalent arithmetic above also supports hosts without the pi helper. Never use
  // the requested family descriptor (or its tiers) to price a concrete response.
  if (calculateCost) {
    try {
      const native = calculateCost({ id: priceUid, cost: usedRates }, { ...tokens, cost: emptyPiCost() });
      if (dimensions.every((d) => validRate(native?.[d])) && validRate(native.total)) {
        return { pricingState: 'estimated', cost: { ...Object.fromEntries(dimensions.map((d) => [d, native[d]])), total: native.total } };
      }
    } catch { /* The arithmetic below is equivalent for Devin's flat USD/1M quotes. */ }
  }
  const total = dimensions.reduce((sum, d) => sum + cost[d], 0);
  return Number.isFinite(total) ? { pricingState: 'estimated', cost: { ...cost, total } } : unknown;
}
