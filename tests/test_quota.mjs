import test from 'node:test';
import assert from 'node:assert/strict';
import { extractGeminiQuota } from '../sidecars/context/quota.mjs';

test('extractGeminiQuota returns null when no Gemini models have quotaInfo', () => {
  assert.equal(extractGeminiQuota(null), null);
  assert.equal(extractGeminiQuota({
    'claude-opus-5-5-high': { quotaInfo: { remainingFraction: 1, resetTime: '2026-11-29T21:59:21Z' } },
    'tab_flash_lite_preview': { quotaInfo: { remainingFraction: 1 } },
  }), null);
});

test('extractGeminiQuota prefers active Gemini model when present', () => {
  const models = {
    'gemini-3-flash': { quotaInfo: { remainingFraction: 0.5, resetTime: '2026-11-29T20:00:00Z' } },
    'gemini-4-neon-high': { recommended: true, quotaInfo: { remainingFraction: 0.94316715, resetTime: '2026-11-29T21:45:02Z' } },
  };
  const q = extractGeminiQuota(models, 'gemini-3-flash', '2026-11-29T17:00:00Z');
  assert.deepEqual(q, {
    group: 'Gemini models',
    remaining_fraction: 0.5,
    remaining_pct: 50,
    used_pct: 50,
    reset_time: '2026-11-29T20:00:00Z',
    fetched_at: '2026-11-29T17:00:00Z',
  });
});

test('extractGeminiQuota falls back to Gemini 4 model when active model is non-Gemini', () => {
  const models = {
    'claude-opus-5-5-high': { quotaInfo: { remainingFraction: 1, resetTime: '2026-11-29T21:59:21Z' } },
    'gemini-3-flash': { quotaInfo: { remainingFraction: 0.8, resetTime: '2026-11-29T21:00:00Z' } },
    'gemini-4-neon-high': { recommended: true, quotaInfo: { remainingFraction: 0.94316715, resetTime: '2026-11-29T21:45:02Z' } },
  };
  const q = extractGeminiQuota(models, 'claude-opus-5-5-high', '2026-11-29T17:00:00Z');
  assert.equal(q.remaining_pct, 94.3);
  assert.equal(q.used_pct, 5.7);
  assert.equal(q.reset_time, '2026-11-29T21:45:02Z');
});

test('extractGeminiQuota clamps out-of-range fractions and handles missing resetTime', () => {
  const models = {
    'gemini-4-hydrogen-high': { quotaInfo: { remainingFraction: 1.25 } },
  };
  const q = extractGeminiQuota(models, '', '2026-11-29T17:00:00Z');
  assert.equal(q.remaining_fraction, 1);
  assert.equal(q.remaining_pct, 100);
  assert.equal(q.used_pct, 0);
  assert.equal(q.reset_time, null);
});
