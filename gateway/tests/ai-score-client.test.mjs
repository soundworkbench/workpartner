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
