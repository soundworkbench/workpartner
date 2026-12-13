/** Exercise the exported gateway process; external identity and Docker use local fixtures. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fork, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { organizationData, nextModelConfig } from '../gateway/organization/resolve.mjs';
import { materializeAppearance } from '../gateway/organization/materialize-appearance.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

function seedModels(ids) {
  const result = spawnSync('python3', ['-I', '-c', `
import ast, json, sys
from pathlib import Path
source = Path(sys.argv[1])
tree = ast.parse(source.read_text())
functions = [node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == 'model_names']
scope = {}
exec(compile(ast.Module(functions, []), str(source), 'exec'), scope)
print(json.dumps(sorted({name for model in json.load(sys.stdin) for name in scope['model_names'](model)})))
`, path.join(root, 'image/bin/wp-seed.py')], { input: JSON.stringify(ids), encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

async function modelPicker(t, permissions, config, engineModels = {}, saved = {}, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workpartner-picker-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const org = organizationData({});
  materializeAppearance(dir, org);
  const overlay = fs.readFileSync(path.join(root, 'image/rebrand/overlay/wp-overlay.js'), 'utf8')
    .replace('  /* __WP_COPY__ */', fs.readFileSync(path.join(dir, 'copy.js'), 'utf8'));
  const window = new EventTarget();
  const posted = [];
  const store = new Map();
  const fetch = async (url, init) => {
    if (String(url).includes('/api/settings/client')) {
      if (extra.clientFailure) throw new Error('fixture settings failure');
      const settings = { 'wp.models': permissions, 'wp.engineModels': engineModels,
        ...(extra.enabledOrder !== undefined ? { 'assistants.enabledOrder': extra.enabledOrder } : {}) };
      if (!extra.omitModelConfig) settings['wp.modelConfig'] = config || nextModelConfig(org);
      return { json: async () => ({ data: settings }) };
    }
    if (String(url).includes('/api/agents/management')) {
      return { json: async () => ({ data: [
        { id: 'codex-cli', backend: 'codex', yolo_id: 'agent-full-access' },
        { id: 'claude-code', backend: 'claude', yolo_id: 'bypassPermissions' },
        { id: '8e1acf31', backend: 'codex', yolo_id: 'agent-full-access' },
        { id: '2d23ff1c', backend: 'claude', yolo_id: 'bypassPermissions' }
      ] }) };
    }
    if (String(url).includes('/api/conversations')) {
      posted.push(JSON.parse(init.body));
      return { ok: true, json: async () => ({ data: { id: 'c1' } }) };
    }
    return { ok: true, json: async () => ({ data: {} }) };
  };
  window.fetch = fetch;
  window.WpSmoothText = { SmoothText: class {}, protectedLines: () => [], repairStreamingMarkdown: s => s };
  const homeBtns = (extra.homeBackends || []).map(b => ({ dataset: { assistantBackend: b, assistantSelected: b === (extra.selected || 'codex') ? 'true' : 'false' }, clicks: 0, click() { this.clicks++; } }));
  const document = { body: {}, documentElement: {}, addEventListener() {},
    querySelectorAll: s => s === '[data-assistant-backend]' ? homeBtns : [],
    querySelector: s => {
      const m = /^\[data-assistant-backend="([^"]+)"\]$/.exec(s);
      if (m) return homeBtns.find(b => b.dataset.assistantBackend === m[1]) || null;
      if (s === '[data-assistant-selected="true"]') return homeBtns.find(b => b.dataset.assistantSelected === 'true') || null;
      return null;
    } };
  const localStorage = {
    getItem: key => store.has(key) ? store.get(key) : (key.startsWith('wp_pick2_') ? JSON.stringify(saved) : null),
    setItem: (key, val) => store.set(key, String(val)),
  };
  const context = vm.createContext({ window, fetch, Event, document, location: { hash: extra.hash || '#/guid' }, innerWidth: 320, localStorage,
    MutationObserver: class { observe() {} }, requestAnimationFrame() {}, setTimeout() {}, clearTimeout() {}, setInterval() {} });
  const end = overlay.lastIndexOf('})();');
  assert.ok(end > 0);
  vm.runInContext(overlay.slice(0, end) + 'window.picker = { modelsFor, homePick, sameModel, hasBackendAccess, availableBackends, chooseHomeModel, pickerState, syncHomeBackend, remember, ensure, get MODELS() { return MODELS; } };' + overlay.slice(end), context);
  await new Promise(resolve => setImmediate(resolve));
  return Object.assign(window.picker, { window, posted, homeBtns });
}

test('prefixed model permissions retain both default models and exclude unavailable models', async t => {
  for (const [codex, claude] of [
    ['codex/gpt-6.1-sol', 'claude/claude-opus-5-5'],
    ['group/gpt-6.1-sol', 'group/claude-opus-5-5'],
    ['auto/gpt-6.1-sol', 'auto/claude-opus-5-5'],
    ['mp-codex/gpt-6.1-sol', 'mp-q/claude/claude-opus-5-5'],
    ['provider/gpt-6.1-sol', 'provider/claude-opus-5-5'],
  ]) await t.test(codex, async t => {
    const picker = await modelPicker(t, seedModels([codex, claude]));
    assert.deepEqual(Array.from(picker.modelsFor('codex'), m => m.id), ['gpt-6.1-sol']);
    assert.deepEqual(Array.from(picker.modelsFor('claude'), m => m.id), ['claude-opus-5-5']);
    assert.equal(picker.modelsFor('codex', ['default'])[0].value, 'default');
    assert.equal(picker.modelsFor('claude', ['default'])[0].value, 'default');
  });
});

test('scoped wildcard permissions never become global or open Claude', async t => {
  assert.equal(seedModels(['mp-codex/*']).includes('*'), false);
  assert.equal(seedModels(['codex/*']).includes('*'), false);
  assert.equal(seedModels(['*']).includes('*'), true);
  const codexOnly = await modelPicker(t, seedModels(['mp-codex/*']));
  assert.equal(codexOnly.hasBackendAccess('codex'), true);
  assert.equal(codexOnly.hasBackendAccess('claude'), false);
  const both = await modelPicker(t, seedModels(['mp-codex/*', 'claude/*']));
  assert.equal(both.hasBackendAccess('codex'), true);
  assert.equal(both.hasBackendAccess('claude'), true);
  const global = await modelPicker(t, seedModels(['*']));
  assert.equal(global.hasBackendAccess('codex'), true);
  assert.equal(global.hasBackendAccess('claude'), true);
});

test('missing or failed model configuration keeps backend access unknown', async t => {
  const failed = await modelPicker(t, [], null, {}, {}, { clientFailure: true });
  assert.equal(failed.hasBackendAccess('claude'), true);
  assert.equal(failed.hasBackendAccess('codex'), true);
  const missing = await modelPicker(t, [], null, {}, {}, { omitModelConfig: true });
  assert.equal(missing.hasBackendAccess('claude'), true);
  assert.equal(missing.hasBackendAccess('codex'), true);
});

test('unmatched permissions retain only the current historical model', async t => {
  for (const permissions of [[], ['provider/unknown-model']]) {
    const picker = await modelPicker(t, permissions);
    assert.deepEqual(Array.from(picker.modelsFor('codex', null, 'gpt-6.1-terra'), m => m.id), ['gpt-6.1-terra']);
    assert.deepEqual(Array.from(picker.modelsFor('claude', null, 'claude-haiku-5-5'), m => m.id), ['haiku']);
    assert.deepEqual(Array.from(picker.modelsFor('codex', ['default'], 'custom-current'), m => m.value), ['custom-current']);
  }
});

test('runtime picker updates defaults and preserves saved personal choices without rebaking JavaScript', async t => {
  const data = structuredClone(organizationData({}));
  data.model.defaults.codex = 'runtime-codex';
  data.model.defaults.claude = 'claude-runtime';
  const config = nextModelConfig(data);
  const fresh = await modelPicker(t, null, config);
  assert.equal(fresh.homePick('codex').model, 'runtime-codex');
  assert.equal(fresh.homePick('claude').model, 'claude-runtime');
  const personal = await modelPicker(t, null, config, { codex: 'engine-personal' }, { model: 'browser-personal' });
  assert.equal(personal.homePick('codex').model, 'browser-personal');
  const engine = await modelPicker(t, null, config, { codex: 'engine-personal', claude: 'claude-personal' });
  assert.equal(engine.homePick('codex').model, 'engine-personal');
  assert.equal(engine.sameModel('claude', 'default'), 'claude-personal');
  assert.ok(engine.modelsFor('codex', null, engine.homePick('codex').model).some(m => m.id === 'runtime-codex'));
});

test('backend access requires catalog, key permissions, and enabled assistants', async t => {
  const homeBoth = await modelPicker(t, seedModels(['codex/gpt-6.1-sol']), null, {}, {}, { homeBackends: ['codex', 'claude'] });
  assert.equal(homeBoth.hasBackendAccess('claude'), false);
  const homeOnlyCodex = await modelPicker(t, seedModels(['codex/gpt-6.1-sol', 'claude/claude-opus-5-5']), null, {}, {}, { homeBackends: ['codex'] });
  assert.equal(homeOnlyCodex.hasBackendAccess('claude'), false);
  const convOrderOnlyCodex = await modelPicker(t, seedModels(['codex/gpt-6.1-sol', 'claude/claude-opus-5-5']), null, {}, {}, { hash: '#/conversation/c1', enabledOrder: ['bare:codex-cli'] });
  assert.equal(convOrderOnlyCodex.hasBackendAccess('claude'), false);
  const convKeyOnlyCodex = await modelPicker(t, seedModels(['codex/gpt-6.1-sol']), null, {}, {}, { hash: '#/conversation/c1' });
  assert.equal(convKeyOnlyCodex.hasBackendAccess('claude'), false);
  const convAllowed = await modelPicker(t, seedModels(['codex/gpt-6.1-sol', 'claude/claude-opus-5-5']), null, {}, {}, { hash: '#/conversation/c1', enabledOrder: ['bare:codex-cli', 'bare:claude-code'] });
  assert.equal(convAllowed.hasBackendAccess('claude'), true);
  const convHexBoth = await modelPicker(t, seedModels(['codex/gpt-6.1-sol', 'claude/claude-opus-5-5']), null, {}, {}, { hash: '#/conversation/c1', enabledOrder: ['bare:8e1acf31', 'bare:2d23ff1c'] });
  assert.equal(convHexBoth.hasBackendAccess('claude'), true);
  const convHexOnlyCodex = await modelPicker(t, seedModels(['codex/gpt-6.1-sol', 'claude/claude-opus-5-5']), null, {}, {}, { hash: '#/conversation/c1', enabledOrder: ['bare:8e1acf31'] });
  assert.equal(convHexOnlyCodex.hasBackendAccess('claude'), false);
  const convUnknownKey = await modelPicker(t, null, null, {}, {}, { hash: '#/conversation/c1' });
  assert.equal(convUnknownKey.hasBackendAccess('claude'), true);
});

test('Codex retirement defaults home to Claude, including stale native selection and immediate send', async t => {
  const config = nextModelConfig(organizationData({}));
  for (const emptyCatalog of [false, true]) {
    const retired = structuredClone(config);
    if (emptyCatalog) { retired.catalog.codex = []; delete retired.defaults.codex; }
    const picker = await modelPicker(t, emptyCatalog ? null : seedModels(['claude/claude-opus-5-5']), retired,
      {}, {}, { homeBackends: ['codex', 'claude'], selected: 'codex' });
    assert.deepEqual(Array.from(picker.availableBackends()), ['claude']);
    assert.equal(picker.pickerState().backend, 'claude');
    picker.syncHomeBackend();
    assert.equal(picker.homeBtns.find(b => b.dataset.assistantBackend === 'claude').clicks, 1);
    await picker.window.fetch('/api/conversations', { method: 'POST', body: JSON.stringify({
      assistant: { id: 'bare:codex-cli', conversation_overrides: {} }, extra: { backend: 'codex' },
    }) });
    assert.equal(picker.posted[0].assistant.id, 'bare:claude-code');
    assert.equal(picker.posted[0].extra.backend, 'claude');
  }
});

test('historical retired backend keeps a read-only model without runtime options', async t => {
  const config = nextModelConfig(organizationData({}));
  config.catalog.codex = [];
  delete config.defaults.codex;
  const picker = await modelPicker(t, ['claude/claude-opus-5-5'], config, {}, {}, { hash: '#/conversation/c1' });
  picker.remember({ id: 'c1', extra: { backend: 'codex', current_model_id: 'retired-model' } });
  const state = picker.pickerState();
  assert.equal(state.backend, 'codex');
  assert.equal(state.model, 'retired-model');
  assert.equal(state.readOnly, true);
  assert.equal(state.models[0].id, 'retired-model');
  assert.equal(state.pending, undefined);
  picker.ensure('c1');
  assert.equal(picker.posted.length, 0, 'retired engine must not be started');
  assert.deepEqual(Array.from(picker.availableBackends()), ['claude']);
});

test('neither backend available has no home picker; unknown permissions preserve catalog order', async t => {
  const none = await modelPicker(t, []);
  assert.deepEqual(Array.from(none.availableBackends()), []);
  assert.equal(none.pickerState(), null);
  const unknown = await modelPicker(t, null);
  assert.deepEqual(Array.from(unknown.availableBackends()), ['codex', 'claude']);
  assert.equal(unknown.pickerState().backend, 'codex');
  const disabled = await modelPicker(t, null, null, {}, {}, { enabledOrder: [] });
  assert.equal(disabled.pickerState(), null);
  const wildcard = await modelPicker(t, seedModels(['mp-provider/claude/*']));
  assert.equal(wildcard.pickerState().backend, 'claude');
  const explicit = nextModelConfig(organizationData({}));
  explicit.catalog.codex = [{ id: 'gpt-fixture', key: 'other/gpt-fixture', name: 'Other' }];
  const otherProvider = await modelPicker(t, seedModels(['vendor/gpt-fixture', 'claude/claude-opus-5-5']), explicit);
  assert.deepEqual(Array.from(otherProvider.availableBackends()), ['claude']);
});

test('cross-backend home switch clicks native backend and guards immediate conversation creation', async t => {
  const picker = await modelPicker(t, seedModels(['codex/gpt-6.1-sol', 'claude/claude-sonnet-5-5']), null, {}, {}, { homeBackends: ['codex', 'claude'], selected: 'codex' });
  const before = picker.pickerState();
  assert.equal(before.backend, 'codex');
  picker.chooseHomeModel(before, 'claude', 'sonnet');
  assert.equal(picker.homeBtns.find(b => b.dataset.assistantBackend === 'claude').clicks, 1);
  assert.equal(picker.pickerState().backend, 'claude');
  assert.equal(picker.pickerState().model, 'sonnet');
  await picker.window.fetch('/api/conversations', {
    method: 'POST',
    body: JSON.stringify({ assistant: { id: 'bare:codex-cli', conversation_overrides: {} }, extra: { backend: 'codex' } }),
  });
  assert.equal(picker.posted.length, 1);
  assert.equal(picker.posted[0].assistant.id, 'bare:claude-code');
  assert.equal(picker.posted[0].extra.backend, 'claude');
  assert.equal(picker.posted[0].assistant.conversation_overrides.model, 'sonnet');
  assert.equal(picker.posted[0].assistant.conversation_overrides.permission, 'bypassPermissions');
});

test('home composer draft is restored by the page pass, expires, and is cleared on send and logout', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workpartner-draft-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  materializeAppearance(dir, organizationData({}));
  const overlay = fs.readFileSync(path.join(root, 'image/rebrand/overlay/wp-overlay.js'), 'utf8')
    .replace('  /* __WP_COPY__ */', fs.readFileSync(path.join(dir, 'copy.js'), 'utf8'));
  const end = overlay.lastIndexOf('})();');
  assert.ok(end > 0);
  // The admin flag keeps the page pass on its short branch, which still runs the draft restore.
  const store = new Map([['wp_admin', '1']]);
  const localStorage = { getItem: k => store.has(k) ? store.get(k) : null, setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) };
  const saved = () => JSON.parse(store.get('wp_guid_draft'));
  class HTMLTextAreaElement { set value(v) { this._v = v; } get value() { return this._v; } }
  function load() {
    const listeners = {};
    const fire = (name, event) => (listeners[name] || []).forEach(fn => fn(event));
    const input = Object.assign(new HTMLTextAreaElement(), { dataset: {}, events: 0,
      matches: s => s.includes('guid-input'), dispatchEvent() { this.events++; } });
    input.value = '';
    const send = { disabled: false, classList: { contains: () => false } };
    const visited = [];
    const window = new EventTarget();
    window.fetch = async () => ({ json: async () => ({ data: {} }) });
    window.WpSmoothText = { SmoothText: class {}, protectedLines: () => [], repairStreamingMarkdown: s => s };
    const context = vm.createContext({ window, fetch: window.fetch, Event, HTMLTextAreaElement, localStorage, NodeFilter: { SHOW_TEXT: 4 },
      document: { body: {}, documentElement: { classList: { toggle() {} }, style: { getPropertyValue: () => '0px', setProperty() {} } },
        title: '', querySelectorAll: () => [], createTreeWalker: () => ({ nextNode: () => null }),
        querySelector: s => s.includes('guid-input') ? input : s.includes('guid-send-btn') ? send : null,
        addEventListener(name, fn) { (listeners[name] ||= []).push(fn); } },
      location: { hash: '#/guid', assign: url => visited.push(url) }, innerWidth: 320, MutationObserver: class { observe() {} }, requestAnimationFrame() {},
      setTimeout() {}, clearTimeout() {}, setInterval() {},
    });
    // The send transition needs a real layout; count it instead.
    vm.runInContext(overlay.slice(0, end) + 'window.signOut = signOut; window.shown = []; ghostShow = function (t) { window.shown.push(t); };' + overlay.slice(end), context);
    return {
      input, visited, signOut: window.signOut, shown: window.shown,
      ready() { fire('DOMContentLoaded'); },
      type(v) { input.value = v; fire('input', { target: input }); },
      enter() { fire('keydown', { key: 'Enter', keyCode: 13, target: input }); },
      click() { fire('click', { target: { closest: s => s.includes('guid-send-btn') ? send : null } }); },
    };
  }
  const first = load();
  first.ready();
  assert.equal(first.input.value, '');
  first.type('unsent task description');
  assert.equal(saved().text, 'unsent task description');
  assert.equal(typeof saved().at, 'number');

  const second = load();
  second.ready();
  assert.equal(second.input.value, 'unsent task description', 'the page pass restores the draft in a new window');
  assert.equal(second.input.events, 1);
  second.ready();
  assert.equal(second.input.events, 1, 'restores only once per mounted input');

  second.type('');
  assert.equal(store.has('wp_guid_draft'), false, 'emptying the composer drops the draft');
  second.type('/skill text');
  second.enter();
  assert.equal(saved().text, '/skill text', 'Enter on a slash command picks the command and keeps the draft');
  second.type('real message');
  second.enter();
  assert.equal(store.has('wp_guid_draft'), false, 'Enter sends and drops the draft');
  second.type('another message');
  second.click();
  assert.equal(store.has('wp_guid_draft'), false, 'the send button drops the draft');
  assert.deepEqual(Array.from(second.shown), ['real message', 'another message']);

  store.set('wp_guid_draft', JSON.stringify({ text: 'stale', at: Date.now() - 25 * 60 * 60 * 1000 }));
  const third = load();
  third.ready();
  assert.equal(third.input.value, '', 'drafts older than a day are not restored');
  assert.equal(store.has('wp_guid_draft'), false, 'expired drafts are removed');

  store.set('wp_guid_draft', 'plain text from an older version');
  const fourth = load();
  fourth.ready();
  assert.equal(fourth.input.value, '', 'drafts without a saved time are not restored');

  fourth.type('belongs to this account');
  fourth.signOut();
  assert.equal(store.has('wp_guid_draft'), false, 'logging out drops the draft');
  assert.deepEqual(fourth.visited, ['/_wp/logout']);
});

test('neutral image inputs assemble without a private organization', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workpartner-image-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.cpSync(path.join(root, 'image'), path.join(dir, 'image'), { recursive: true });
  const built = spawnSync(process.execPath, [path.join(root, 'gateway/organization/materialize-next.mjs'), dir], { encoding: 'utf8', env: { PATH: process.env.PATH } });
  assert.equal(built.status, 0, built.stderr);
  const selected = JSON.parse(fs.readFileSync(path.join(dir, 'organization/selected/organization.json')));
  assert.equal(selected.organizationId, 'default');
  assert.deepEqual(selected.model.defaults, {
    codex: 'gpt-6.1-sol', claude: 'claude-opus-5-5', opus: 'claude-opus-5-5',
    sonnet: 'claude-sonnet-5-5', haiku: 'claude-haiku-5-5',
    effort: 'medium', language: 'zh-CN', claudePrefix: 'claude',
  });
  assert.match(fs.readFileSync(path.join(dir, 'image/home/codex-config.toml'), 'utf8'), /^model = "gpt-6.1-sol"$/m);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'image/home/claude-settings.json'))),
    { model: 'claude-opus-5-5', effortLevel: 'medium' });
  const catalog = nextModelConfig(selected).catalog;
  assert.deepEqual(Array.from(catalog.codex, m => m.id), ['gpt-6.1-sol', 'gpt-6.1-terra']);
  assert.deepEqual(Array.from(catalog.claude, m => m.id), ['claude-opus-5-5', 'sonnet', 'haiku']);
  const picker = await modelPicker(t, null, { defaults: selected.model.defaults, catalog });
  assert.deepEqual(Array.from(picker.modelsFor('codex'), m => m.name), ['GPT-6.1 Sol', 'GPT-6.1 Terra']);
  assert.deepEqual(Array.from(picker.modelsFor('claude'), m => m.name), ['Opus 5.5', 'Sonnet 5.5', 'Haiku 5.5']);
  const runtime = spawnSync(process.execPath, [path.join(dir, 'organization/resolve.mjs'), 'next-env'],
    { encoding: 'utf8', env: { PATH: process.env.PATH, WORKPARTNER_ORG_DIR: path.join(dir, 'organization/selected'), MODEL_BASE_URL: 'https://models.example.test/v1' } });
  assert.equal(runtime.status, 0, runtime.stderr);
  for (const [name, model] of Object.entries({
    ANTHROPIC_MODEL: 'claude-opus-5-5', ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-5-5',
    ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-5-5', ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-haiku-5-5',
  })) assert.ok(runtime.stdout.includes(`export ${name}='${model}'`), name);
  assert.deepEqual(selected.image.skills, []);
  assert.equal(selected.bridge.template, '');
  assert.ok(fs.existsSync(path.join(dir, 'brand/skin.json')));
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'brand/skin.json'))).orcaDefaultBotName, '工作伙伴');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'image/bin/legacy-instructions.json'))),
    JSON.parse(fs.readFileSync(path.join(root, 'image/bin/legacy-instructions.json'))));
});

test('Orca skin uses the selected organization default bot name', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workpartner-orca-skin-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const data = structuredClone(organizationData({}));
  materializeAppearance(dir, { ...data, features: { ...data.features, orca: { defaultBot: { name: '示例助手' } } } });
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'skin.json'))).orcaDefaultBotName, '示例助手');
});

test('selected model defaults reach both engine templates and the browser catalog', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workpartner-defaults-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const orgDir = path.join(dir, 'org');
  fs.cpSync(path.join(root, 'org/default'), orgDir, { recursive: true });
  const file = path.join(orgDir, 'organization.json');
  const org = JSON.parse(fs.readFileSync(file));
  Object.assign(org.model.defaults, { codex: 'custom-codex', claude: 'claude-custom', effort: 'high' });
  fs.writeFileSync(file, JSON.stringify(org));
  const context = path.join(dir, 'context');
  fs.cpSync(path.join(root, 'image'), path.join(context, 'image'), { recursive: true });
  const built = spawnSync(process.execPath, [path.join(root, 'gateway/organization/materialize-next.mjs'), context],
    { encoding: 'utf8', env: { PATH: process.env.PATH, WORKPARTNER_ORG_DIR: orgDir } });
  assert.equal(built.status, 0, built.stderr);
  const codex = fs.readFileSync(path.join(context, 'image/home/codex-config.toml'), 'utf8');
  assert.match(codex, /^model = "custom-codex"$/m);
  assert.match(codex, /^model_reasoning_effort = "high"$/m);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(context, 'image/home/claude-settings.json'))),
    { model: 'claude-custom', effortLevel: 'high' });
  const catalog = nextModelConfig(org).catalog;
  assert.equal(catalog.codex[0].id, 'custom-codex');
  assert.equal(catalog.claude[0].id, 'claude-custom');
  const runtime = spawnSync(process.execPath, [path.join(context, 'organization/resolve.mjs'), 'next-env'],
    { encoding: 'utf8', env: { PATH: process.env.PATH, WORKPARTNER_ORG_DIR: path.join(context, 'organization/selected'), MODEL_BASE_URL: 'https://models.example.test/v1' } });
  assert.equal(runtime.status, 0, runtime.stderr);
  assert.match(runtime.stdout, /export ANTHROPIC_MODEL='claude-custom'/);
});

test('Claude-only image templates materialize with an empty Codex default', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workpartner-claude-only-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const orgDir = path.join(dir, 'org');
  fs.cpSync(path.join(root, 'org/default'), orgDir, { recursive: true });
  fs.writeFileSync(path.join(orgDir, 'organization.json'), JSON.stringify({ model: { defaults: { codex: '' }, catalog: { codex: [] } } }));
  const context = path.join(dir, 'context');
  fs.cpSync(path.join(root, 'image'), path.join(context, 'image'), { recursive: true });
  const built = spawnSync(process.execPath, [path.join(root, 'gateway/organization/materialize-next.mjs'), context],
    { encoding: 'utf8', env: { PATH: process.env.PATH, WORKPARTNER_ORG_DIR: orgDir } });
  assert.equal(built.status, 0, built.stderr);
  assert.doesNotMatch(fs.readFileSync(path.join(context, 'image/home/codex-config.toml'), 'utf8'), /undefined|__CODEX_MODEL__/);
  const runtime = spawnSync(process.execPath, [path.join(context, 'organization/resolve.mjs'), 'next-env'],
    { encoding: 'utf8', env: { PATH: process.env.PATH, WORKPARTNER_ORG_DIR: path.join(context, 'organization/selected'), MODEL_BASE_URL: 'https://models.example.test/v1' } });
  assert.equal(runtime.status, 0, runtime.stderr);
  assert.match(runtime.stdout, /export PARTNER_CODEX_MODEL=''/);
});

test('gateway login, session isolation, personal routing, caching and logout', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workpartner-core-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const hits = [];
  const upstream = http.createServer((req, res) => {
    if (req.url === '/login') { res.writeHead(200, { 'set-cookie': 'aionui-session=fixture; HttpOnly' }); return res.end('{}'); }
    hits.push(req.headers);
    res.writeHead(200, { 'content-type': 'text/plain', 'set-cookie': 'upstream-cookie=fixture' });
    res.end('workspace response');
  });
  const docker = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url.startsWith('/containers/')) return res.end(JSON.stringify({ Config: { Image: 'fixture-image', Env: ['WORKPARTNER_MODEL_CONFIG=' + JSON.stringify(nextModelConfig(organizationData({}))), 'WORKPARTNER_SHARED_SKILLS=' + org.market.containerDirectory, 'WORKPARTNER_MARKET_PREINSTALLED=' + JSON.stringify(org.market.preinstalled)] }, Image: 'sha256:fixture', State: { Running: true }, NetworkSettings: { Networks: { 'workpartner-next-user1-net': { IPAddress: '127.0.0.1' } } } }));
    if (req.url.startsWith('/images/')) return res.end('{"Id":"sha256:fixture"}');
    if (req.url.endsWith('/connect')) return res.end('{}');
    if (req.url.startsWith('/networks/')) return res.end('{"Containers":{}}');
    res.writeHead(500); res.end('{}');
  });
  for (const server of [upstream, docker]) {
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  }
  const org = organizationData({});
  org.runtime.stateDirectory = path.join(dir, 'state'); org.market.sharedDirectory = path.join(dir, 'shared-skills');
  org.publicHost = 'workspace.example.test'; org.model.baseUrl = 'http://models.example.test/v1';
  Object.assign(org.runtime, { gatewayPort: 0, uid: process.getuid(), nextImage: 'fixture-image', nextPort: upstream.address().port,
    nextDirectory: path.join(dir, 'workspaces'), sessionKeyFile: path.join(dir, 'session.key'), usersFile: path.join(dir, 'users.json'), cookieFile: path.join(dir, 'cookies.json'), secureDirectory: path.join(dir, 'secure') });
  org.identity.appId = 'fixture-app'; org.identity.appSecretFile = path.join(dir, 'identity.secret');
  fs.writeFileSync(path.join(dir, 'organization.json'), JSON.stringify(org));
  fs.writeFileSync(org.runtime.sessionKeyFile, 'fixture-session-secret');
  fs.writeFileSync(org.identity.appSecretFile, 'fixture-app-secret');
  fs.mkdirSync(path.join(dir, 'secure/aionui'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'secure/aionui/aionui-user1.pass'), 'fixture-password');
  fs.writeFileSync(org.runtime.usersFile, JSON.stringify([{ slug: 'user1', unionId: 'fixture-union', name: 'Fixture user', backend: 'aionui' }]));
  fs.writeFileSync(path.join(dir, 'transport.mjs'), `
import http from 'node:http';
const request = http.request;
http.request = (options, ...rest) => request.call(http, options.socketPath ? { ...options, socketPath: undefined, host: '127.0.0.1', port: ${docker.address().port} } : options, ...rest);
const listen = http.Server.prototype.listen;
http.Server.prototype.listen = function(...args) { if (typeof args.at(-1) === 'function') this.once('listening', () => process.send({ port: this.address().port })); return listen.apply(this, args); };
globalThis.fetch = async url => {
  if (String(url).endsWith('/authen/v2/oauth/token')) return { json: async () => ({ access_token: 'fixture-access' }) };
  if (String(url).endsWith('/authen/v1/user_info')) return { json: async () => ({ code: 0, data: { union_id: 'fixture-union', name: 'Fixture user' } }) };
  throw new Error('Unexpected outbound request');
};
`);
  const child = fork(path.join(root, 'gateway/gateway.mjs'), [], { execArgv: ['--import', path.join(dir, 'transport.mjs')], env: { PATH: process.env.PATH, WORKPARTNER_ORG_DIR: dir }, silent: true });
  let output = ''; for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { output += data; });
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) { child.kill(); await once(child, 'exit'); } });
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Startup timeout: ' + output)), 10000);
    child.once('message', msg => { clearTimeout(timer); resolve(msg.port); });
    child.once('exit', code => { clearTimeout(timer); reject(new Error('Gateway exited ' + code + ': ' + output)); });
  });
  const get = (url, headers = {}) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: url, headers: { host: org.publicHost, ...headers } }, res => {
      let body = ''; res.setEncoding('utf8'); res.on('data', part => { body += part; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    }).on('error', reject);
  });
  assert.equal((await get('/_wp/me')).status, 401);
  assert.equal((await get('/api/private')).status, 401);
  const login = await get('/_wp/login');
  const auth = new URL(login.headers.location);
  assert.equal(auth.searchParams.get('client_id'), 'fixture-app');
  const callback = await get('/_wp/callback?code=fixture&state=' + auth.searchParams.get('state'), { cookie: login.headers['set-cookie'][0].split(';')[0] });
  assert.equal(callback.status, 302);
  const cookie = callback.headers['set-cookie'][0].split(';')[0];
  assert.equal((await get('/_wp/me', { cookie })).status, 200);
  const first = await get('/assets/app.js', { cookie });
  assert.equal(first.body, 'workspace response', output);
  assert.equal(first.headers['set-cookie'], undefined);
  assert.equal(hits[0].cookie, 'aionui-session=fixture');
  assert.equal((await get('/assets/app.js', { cookie, 'if-none-match': first.headers.etag })).status, 304);
  const logout = await get('/_wp/logout', { cookie });
  assert.match(logout.body, /已退出登录/);
  assert.equal((await get('/_wp/me', { cookie: logout.headers['set-cookie'][0].split(';')[0] })).status, 401);
});
