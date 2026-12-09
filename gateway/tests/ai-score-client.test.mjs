import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { aiScoreClient } from '../ai-score-client.mjs';

test('client installer is valid, injects menu and iframe popup controls', () => {
  const script = aiScoreClient({ autoPopupDaily: true });
  assert.match(script, /data-wp-ai-score/);
  assert.ok(script.includes('/_wp/ai-score?embed=1'));
  assert.match(script, /wp-ai-score-seen/);
  assert.match(script, /latestDate/);
  assert.ok(script.includes('dialog[open]'));
  assert.match(script, /textContent/);
  assert.doesNotMatch(script, /容器/);
  assert.doesNotThrow(() => new vm.Script(script));
});
test('client option serializes only the daily flag', () => {
  const script = aiScoreClient({ autoPopupDaily: false, injected: '<script>' });
  assert.ok(script.includes('{"autoPopupDaily":false}'));
  assert.doesNotMatch(script, /injected/);
  assert.doesNotMatch(script, /<script>/);
});
test('client handles delayed DOM, menu cleanup, manual popup races and iframe refresh', () => {
  const script = aiScoreClient({ autoPopupDaily: true });
  assert.match(script, /readyState === 'loading'/);
  assert.match(script, /\.wp-pick-menu/);
  assert.match(script, /aria-expanded/);
  assert.match(script, /manuallyOpened/);
  assert.match(script, /Date\.now\(\)/);
  assert.match(script, /localStorage\.setItem\('wp-ai-score-seen'/);
});
test('client defers pending daily popup with a bounded review timer', () => {
  const script = aiScoreClient({ autoPopupDaily: true });
  assert.match(script, /data\.pending === true/); assert.match(script, /!date \|\| data\.pending === true/); assert.match(script, /120000/); assert.match(script, /pendingChecks < 3/); assert.match(script, /stopPendingReview/);
});
