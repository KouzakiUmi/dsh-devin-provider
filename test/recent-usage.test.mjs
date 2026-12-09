import assert from 'node:assert/strict';
import test from 'node:test';
import { createRecentUsage } from '../src/recent-usage.mjs';

test('会话估价：未知不是零，拒绝错误免费，保留真正的零估价，不外传私有字段', () => {
  const store = createRecentUsage(2);
  const sample = {sessionId:'one',model:'family',responseModel:'family-high',pricingState:'unknown',cost:{total:0},key:'not-for-ui'};
  store.record(sample);
  assert.deepEqual(store.get('one'), {model:'family',responseModel:'family-high',pricingState:'unknown'});
  store.record({...sample,pricingState:'free',cost:{total:5}});
  assert.equal(store.get().pricingState,'unknown');
  store.record({...sample,pricingState:'estimated',cost:{total:0}});
  assert.equal(store.get().estimatedUsd,0);
  store.record({...sample,sessionId:'two',pricingState:'free',cost:{total:0}});
  assert.equal(store.get('two').pricingState,'free');
  store.record({...sample,sessionId:'three',pricingState:'estimated',cost:{total:0.03}});
  assert.equal(store.get('one'),undefined);
  assert.equal(store.get().estimatedUsd,0.03);
  store.get('two').estimatedUsd=1;
  assert.equal(store.get('two').estimatedUsd,0);
});
