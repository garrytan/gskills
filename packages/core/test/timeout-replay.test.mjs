import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalLookup } from '../dist/util/model-pricing.js';
import { dispatchedTimeoutFallbackUsd } from '../dist/resolver/router.js';

test('replay the 135 December 3 Claude Code timeout holds at the session and cold rates', () => {
  const sizes = [
    [30, 8, 1], [34, 9, 1], [43, 11, 1], [44, 11, 2], [47, 12, 2], [48, 12, 1],
    [49, 13, 2], [51, 13, 1], [52, 13, 1], [53, 14, 1], [55, 14, 1], [56, 14, 2],
    [57, 15, 2], [58, 15, 1], [60, 15, 1], [61, 15, 1], [61, 16, 2], [64, 16, 2],
    [65, 17, 3], [66, 17, 1], [67, 17, 1], [68, 17, 1], [69, 18, 2], [70, 18, 1],
    [71, 18, 2], [72, 18, 2], [73, 19, 1], [74, 19, 1], [77, 20, 3], [78, 20, 4],
    [79, 19, 1], [80, 20, 2], [82, 21, 3], [83, 21, 3], [84, 21, 4], [85, 21, 1],
    [86, 22, 1], [88, 22, 2], [89, 23, 1], [91, 23, 3], [92, 23, 1], [93, 24, 2],
    [94, 24, 3], [96, 24, 1], [97, 25, 2], [98, 25, 1], [99, 25, 2], [100, 25, 2],
    [101, 26, 1], [102, 26, 2], [103, 26, 3], [104, 26, 2], [105, 27, 3], [108, 27, 1],
    [109, 28, 1], [110, 27, 1], [110, 28, 1], [111, 28, 1], [112, 28, 2], [114, 29, 2],
    [116, 29, 3], [117, 30, 2], [118, 29, 2], [120, 30, 1], [121, 31, 3], [123, 31, 1],
    [126, 32, 1], [127, 32, 2], [129, 33, 1], [130, 33, 3], [131, 33, 1], [133, 34, 2],
    [134, 34, 1], [136, 34, 1], [137, 35, 1], [149, 38, 2], [150, 38, 1], [151, 38, 1],
    [152, 38, 2], [158, 40, 1], [159, 40, 1],
  ];
  const price = canonicalLookup('anthropic:claude-haiku-5-5');
  let n = 0, legacy = 0, cold = 0, warm = 0;
  for (const [userBytes, userTokens, count] of sizes) {
    n += count;
    legacy += count * Math.round((34849 + userBytes + 64) * price.cache_write + 200 * price.output);
    cold += count * Math.round(dispatchedTimeoutFallbackUsd(8694, userTokens + 64, price, 200, true, false) * 1e6);
    warm += count * Math.round(dispatchedTimeoutFallbackUsd(8694, userTokens + 64, price, 200, true, true) * 1e6);
  }
  assert.equal(n, 135);
  assert.equal(legacy, 604226);
  const unchangedMicroUsd = 823448 - legacy;
  assert.equal(unchangedMicroUsd + cold, 369274);
  assert.equal(unchangedMicroUsd + warm, 234297);
});
