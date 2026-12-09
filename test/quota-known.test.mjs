import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchUsage, parseUsageResponse, userStatus } from '../src/quota.mjs';

const status = (overrides = {}) => ({ planStatus: {
  planInfo: { billingStrategy: 'BILLING_STRATEGY_QUOTA' }, dailyQuotaResetAtUnix: 1794600000, acuLimit: '100', ...overrides
} });

test('仅有重置时间或 ACU 上限不意味着额度耗尽或充足', () => {
  for (const value of [undefined, null, '', ' ', 'not a value', false, -1, Infinity]) {
    const { windows: [day, acu] } = parseUsageResponse(status({ dailyQuotaRemainingPercent: value, acuConsumed: value }));
    assert.ok(day.resetsAt);
    assert.deepEqual(acu.detail, { limit: 100, unit: 'ACUs' });
    for (const window of [day, acu]) {
      assert.equal(Object.hasOwn(window, 'remainingPercent'), false);
      assert.equal(Object.hasOwn(window, 'usedPercent'), false);
    }
  }
});

test('上游明确零值与缺失值区分，隐藏窗口仍不显示', () => {
  const { windows: [day, acu] } = parseUsageResponse(status({ dailyQuotaRemainingPercent: '0', acuConsumed: 0 }));
  assert.equal(day.usedPercent, 100);
  assert.equal(acu.remainingPercent, 100);
  assert.equal(acu.detail.used, 0);
  assert.equal(parseUsageResponse({ planStatus: { dailyQuotaRemainingPercent: 0, planInfo: { hideDailyQuota: true } } }).windows.length, 0);
});

test('凭据所在的额度请求不跟随重定向', async () => {
  await userStatus('fixture', undefined, { fetchImpl: async (_, init) => { assert.equal(init.redirect, 'error'); } });
});

test('上游错误可用于区别限流/权限，但原始诊断不会进入额度缓存或客户端', async () => {
  for (const code of [403, 429, 502]) {
    const value = await fetchUsage('fixture-secret', undefined, { fetchImpl: async () =>
      new Response('private body: fixture-secret / account@example.test', {status:code}) });
    assert.match(value.error, new RegExp(`HTTP ${code}`));
    assert.doesNotMatch(JSON.stringify(value), /fixture-secret|private body|account@example/);
  }
});
