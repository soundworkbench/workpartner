import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { feishuCatalog, nextModelConfig, organizationData } from '../organization/resolve.mjs';

function data(t, model) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workpartner-resolve-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'organization.json'), JSON.stringify({ model }));
  return organizationData({ WORKPARTNER_ORG_DIR: dir });
}

test('fast model catalog flags pass through only when true', t => {
  const config = data(t, { catalog: {
    codex: [{ default: 'codex', fast: true }, { id: 'ordinary', key: 'ordinary', name: 'Ordinary', fast: false }],
    claude: [{ default: 'claude' }],
    feishu: [{ name: 'Fast', key: 'vendor/fast', fast: true }, { name: 'Normal', key: 'vendor/normal', fast: false }],
  } });
  assert.deepEqual(nextModelConfig(config).catalog.feishu, [{ name: 'Fast', key: 'vendor/fast', fast: true }, { name: 'Normal', key: 'vendor/normal' }]);
  const models = nextModelConfig(config).catalog.codex;
  assert.equal(models[0].fast, true);
  assert.equal(Object.hasOwn(models[1], 'fast'), false);
});

test('fast fields reject non-boolean values', t => {
  for (const catalog of [
    { feishu: [{ name: 'Bad', key: 'bad', fast: 'yes' }] },
    { codex: [{ default: 'codex', fast: 1 }] },
  ]) {
    assert.throws(() => nextModelConfig(data(t, { catalog })), /fast|catalog/);
  }
  assert.deepEqual(feishuCatalog([{ name: 'Normal', key: 'normal', fast: false }]), [{ name: 'Normal', key: 'normal' }]);
});
