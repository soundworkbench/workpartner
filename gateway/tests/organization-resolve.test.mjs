import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { feishuCatalog, nextModelConfig, nextEnvironment, organizationData } from '../organization/resolve.mjs';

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


test('empty Codex catalog and absent or empty default survive organization and container resolution', t => {
  for (const value of [undefined, '']) {
    const org = data(t, { catalog: { codex: [], feishu: [{ name: 'Claude', key: 'claude/fixture' }] },
      defaults: value === undefined ? {} : { codex: value } });
    // The organization merge inherits omitted fields; injected configs may omit them entirely.
    if (value === undefined) delete org.model.defaults.codex;
    const resolved = nextModelConfig(org);
    assert.deepEqual(resolved.catalog.codex, []);
    assert.equal(resolved.defaults.codex, '');
    assert.deepEqual(resolved.catalog.feishu, [{ name: 'Claude', key: 'claude/fixture' }]);
    const env = nextEnvironment(org, { MODEL_BASE_URL: 'https://models.example.test/v1' });
    assert.equal(env.PARTNER_CODEX_MODEL, '');
    assert.deepEqual(nextModelConfig(org, env).catalog.codex, []);
    assert.ok(env.PARTNER_BRIDGE_MODEL);
  }
  const inherited = nextModelConfig(data(t, { catalog: { codex: [] } }));
  assert.deepEqual(inherited.catalog.codex, []);
});

test('Claude catalog must stay nonempty while Codex may be explicitly empty', t => {
  const codexDisabled = data(t, { catalog: { codex: [], claude: [{ default: 'claude' }] } });
  assert.deepEqual(nextModelConfig(codexDisabled).catalog.codex, []);
  const claudeDisabled = data(t, { catalog: { codex: [], claude: [] } });
  assert.throws(() => nextModelConfig(claudeDisabled), /Invalid model\.catalog\.claude/);
});

test('Codex catalog without defaults resolves explicit entries or an empty implicit catalog', () => {
  const org = structuredClone(organizationData({}));
  delete org.model.defaults.codex;
  delete org.model.catalog.codex;
  assert.deepEqual(nextModelConfig(org).catalog.codex, []);
  org.model.catalog.codex = [{ key: 'vendor/custom-codex', id: 'custom-codex' }];
  assert.equal(nextModelConfig(org).defaults.codex, 'vendor/custom-codex');
  org.model.defaults.codex = '\nbad';
  assert.throws(() => nextModelConfig(org), /Invalid model.defaults.codex/);
});
