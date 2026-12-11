import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isLegacyModelFamily } from '../src/model-generations.mjs';

test('known current generations and same-generation branches stay visible', () => {
  for (const id of [
    'swe-2-1', 'swe-2-flash', 'claude-opus-5-5', 'claude-fable-5-2',
    'gpt-6-2-astra', 'gpt-6-2-sol', 'gpt-6-3-astra', 'gemini-4-neon',
    'kimi-k3-1-pro', 'glm-5.4', 'grok-4-7', 'muse-wonder-full-1-0',
    'nemotron-3-5-super-vl', 'deepseek-v4-1-flash-1017', 'deepseek-v4-pro', 'ergo-1-0'
  ]) assert.equal(isLegacyModelFamily(id), false, id);
});

test('known older generations stay hidden', () => {
  for (const id of [
    'swe-2', 'swe-1.7', 'claude-opus-4.8', 'claude-opus-5', 'claude-5-fable',
    'gpt-6-astra', 'gpt-6-1-terra', 'gpt-5.4', 'gemini-3.8-flash',
    'kimi-k3', 'glm-5.3', 'grok-4-6', 'nemotron-3-ultra', 'deepseek-v4-flash'
  ]) assert.equal(isLegacyModelFamily(id), true, id);
});

test('newer recognized versions and unknown families stay visible', () => {
  for (const id of [
    'swe-2-2', 'claude-opus-5-6', 'gpt-6-4-sol', 'gemini-5-pro',
    'kimi-k3-2', 'glm-5-5', 'grok-4-8', 'nemotron-3-6', 'deepseek-v4-2',
    'private-model', 'pudding-jelly', 'ergo-2-0'
  ]) assert.equal(isLegacyModelFamily(id), false, id);
});
