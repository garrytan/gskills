import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CANONICAL_PRICING, canonicalLookup, priceAtPromptSize, pricingForRoute } from '@gskills/core/model-pricing';
import { CANONICAL_PRICING as bundledPricing } from '../../../lib/core/model-pricing.js';
import { createBudgetLedger } from '../dist/resolver/budget-ledger.js';
import { __setPickerTransportForTests, pickerReasons } from '../dist/resolver/router-http.js';
import { pickSkills } from '../dist/resolver/router.js';

const astra = 'openai:gpt-6.3-astra';
const previous = 'openai:gpt-6.2-astra';
const base = { input: 8, output: 40, cache_read: 0.4 };
const long = { input: 16, output: 60, cache_read: 0.8 };
const expected = { ...base, long_prompt: { threshold_tokens: 272_000, ...long } };

test('GPT-6.3 Astra has identical standard and long-context rates in core and the generated bundle', () => {
  assert.deepEqual(CANONICAL_PRICING[astra], expected);
  assert.equal(CANONICAL_PRICING[astra].cache_write, undefined);
  assert.deepEqual(bundledPricing[astra], CANONICAL_PRICING[astra]);
});

test('GPT-6.3 Astra lookup accepts direct IDs but not proxies, other providers or snapshots', () => {
  for (const id of [
    astra, 'openai/gpt-6.3-astra', 'gpt-6.3-astra',
    ' OPENAI:GPT-6.3-ASTRA ', ' OpenAI/GPT-6.3-Astra ', ' GPT-6.3-ASTRA ',
  ]) {
    assert.deepEqual(canonicalLookup(id), expected, id);
  }
  for (const id of [
    'openrouter:openai/gpt-6.3-astra', 'openrouter/openai/gpt-6.3-astra',
    'anthropic:gpt-6.3-astra', 'proxy:gpt-6.3-astra', ':gpt-6.3-astra', '/gpt-6.3-astra',
    'openai:gpt-6.3-astra-2026-12-11',
  ]) {
    assert.equal(canonicalLookup(id), undefined, id);
  }
});

test('GPT-6.3 Astra bills the whole request at long-context rates only above 272K', () => {
  const row = canonicalLookup(astra);
  for (const size of [0, 272_000, null, undefined, NaN]) {
    assert.deepEqual(priceAtPromptSize(row, size), base, String(size));
  }
  assert.deepEqual(priceAtPromptSize(row, 272_001), long);
  assert.deepEqual(pricingForRoute(row, 'sync'), expected);
  assert.deepEqual(pricingForRoute(row, 'batch'), {
    input: 4, output: 20, cache_read: 0.2,
    long_prompt: { threshold_tokens: 272_000, input: 8, output: 30, cache_read: 0.4 },
  });
});

test('existing model rates stay flat and canonical IDs remain unique ignoring case', () => {
  assert.deepEqual(canonicalLookup(previous), base);
  assert.deepEqual(canonicalLookup('openai:gpt-6-astra'), { input: 10, output: 50 });
  assert.deepEqual(canonicalLookup('openai:gpt-6.2-sol'), { input: 2, output: 10, cache_read: 0.1 });
  assert.deepEqual(canonicalLookup('anthropic:claude-opus-5-5'), { input: 4, output: 20, cache_read: 0.2, cache_write: 5 });
  assert.deepEqual(canonicalLookup('google:gemini-4-carbon'), { input: 4, output: 20, cache_read: 0.2 });
  assert.deepEqual(canonicalLookup('xai:grok-4.7'), { input: 2, output: 6, cache_read: 0.5 });
  const keys = Object.keys(CANONICAL_PRICING);
  assert.equal(new Set(keys.map((id) => id.toLowerCase())).size, keys.length);
});

test('the picker reserves reasoning output and settles Astra usage at the actual prompt tier', async () => {
  assert.equal(pickerReasons(astra), true);
  assert.equal(pickerReasons(previous), true);
  const short = { input: 600, cacheRead: 400, cacheWrite: 0, output: 200 };
  const boundary = { input: 271_000, cacheRead: 1_000, cacheWrite: 0, output: 100 };
  const over = { input: 272_001, cacheRead: 0, cacheWrite: 0, output: 100 };
  const now = Date.UTC(2026, 0, 1);
  for (const [model, usage, usd] of [
    [astra, short, 0.01296], [astra, boundary, 2.1724], [astra, over, 4.358016],
    [previous, short, 0.01296], [previous, over, 2.180008],
  ]) {
    const home = mkdtempSync(join(tmpdir(), 'picker-pricing-'));
    try {
      let request;
      __setPickerTransportForTests(async (req) => {
        request = req;
        return { text: '{"needed":true,"skills":["books"]}', refused: false, usage };
      });
      const result = await pickSkills(
        home, 'sort books', [{ id: 'books', description: 'sort books' }],
        { model, promptVersion: null, maxUsdPerDay: 10 }, 5000, {}, () => now,
        { configFile: join(home, 'config.json') },
      );
      assert.equal(result.ok, true, result.code);
      assert.equal(request.model, model);
      assert.equal(request.maxTokens, 1024);
      assert.equal(result.usd, usd);
      assert.equal((await createBudgetLedger(home).readSpend(now)).settled_usd, usd);
    } finally {
      __setPickerTransportForTests(null);
      rmSync(home, { recursive: true, force: true });
    }
  }
});
