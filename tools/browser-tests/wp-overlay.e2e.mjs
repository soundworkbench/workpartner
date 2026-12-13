import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSuite, LONG } from './lib/suite.mjs';
import { ORIGIN } from './lib/harness.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const OVERLAY = fs.readFileSync(path.join(ROOT, 'image/rebrand/overlay/wp-overlay.js'), 'utf8');

const suite = createSuite('wp-overlay', async s => {
  s.main = await s.harness.startGateway('wp-overlay', { feedback: false });
});

async function runCase(page, order, persisted, retired = false) {
  await page.goto(ORIGIN + '/__wp-overlay-fixture__', { waitUntil: 'commit' });
  await page.setContent('<main class="layout-content"><div class="sendbox-panel"><textarea data-testid="sendbox-input"></textarea><div class="sendbox-actions"></div></div></main>');
  await page.evaluate(({ order, persisted, retired }) => {
    // Deliberately omit the new effort keys: the overlay must use its Chinese fallback.
    window.COPY = { 'zh-CN': { model: '模型', effort: '思考强度' } };
    window.WpSmoothText = class { constructor(value) { this.value = value; } update() {} tick() { return { text: this.value, streaming: false }; } };
    window.wpArchive = { render() {} };
    window.__bridgeEmitter = { emit() {} };
    window.ZpPet = class { constructor(host) { this.host = host; } set() {} destroy() {} follow() {} wake() {} nod() {} };
    window.wpSettings = { get: () => ({ language: 'zh-CN' }), subscribe() {}, ready: Promise.resolve() };
    let settingsResolve, effortResolve;
    const settings = new Promise(resolve => { settingsResolve = resolve; });
    const effort = new Promise(resolve => { effortResolve = resolve; });
    window.__resolveOverlaySettings = () => settingsResolve(new Response(JSON.stringify({ success: true, data: {
      'wp.modelConfig': retired ? { catalog: { codex: [], claude: [{ id: 'claude-fixture', key: 'claude/claude-fixture', name: 'Claude Fixture' }] }, defaults: { claude: 'claude-fixture' } } : { catalog: { codex: [
        { id: 'gpt-fast', key: 'codex/gpt-fast', name: '快速模型', fast: true },
        { id: 'gpt-normal', key: 'codex/gpt-normal', name: '标准模型' },
      ] }, defaults: { codex: 'gpt-normal' } },
      'wp.models': retired ? ['claude/claude-fixture'] : null,
      'wp.engineModels': { codex: 'gpt-normal' },
      // A stale native setting must not win over the persisted gateway value.
      'wp.effort': { codex: 'low' },
    } }), { headers: { 'content-type': 'application/json' } }));
    window.__resolveOverlayEffort = () => effortResolve(new Response(JSON.stringify({ effort: persisted }), { headers: { 'content-type': 'application/json' } }));
    window.fetch = function (input) {
      const url = String(input);
      if (url === '/api/settings/client') return settings;
      if (url === '/_wp/api/effort') return effort;
      return Promise.resolve(new Response('{}', { headers: { 'content-type': 'application/json' } }));
    };
  }, { order, persisted, retired });
  const errors = [];
  page.on('pageerror', error => errors.push(String(error?.stack || error)));
  await page.addScriptTag({ content: OVERLAY });
  await page.waitForTimeout(100);
  const beforeSettings = await page.locator('.wp-pick-btn').count();
  if (order === 'settings-first') {
    await page.evaluate(() => window.__resolveOverlaySettings());
    await page.waitForTimeout(0);
    await page.evaluate(() => window.__resolveOverlayEffort());
  } else {
    await page.evaluate(() => window.__resolveOverlayEffort());
    await page.waitForTimeout(0);
    await page.evaluate(() => window.__resolveOverlaySettings());
  }
  await page.waitForSelector('.wp-pick-btn');
  await page.click('.wp-pick-btn');
  await page.waitForSelector('.wp-pick-model-menu');
  const result = await page.evaluate(() => ({
    icon: document.querySelector('.wp-pick-btn img')?.getAttribute('src'),
    groups: [...document.querySelectorAll('.wp-pick-group')].map(g => g.dataset.backend),
    effort: [...document.querySelectorAll('.wp-pick-eff-opt')].map(button => button.textContent.trim()),
    selectedEffort: document.querySelector('.wp-pick-eff-opt.is-selected')?.textContent.trim(),
    models: [...document.querySelectorAll('.wp-pick-group .wp-pick-item')].map(button => ({
      text: (button.querySelector('.wp-pick-item-label')?.textContent || '').trim(), fast: Boolean(button.querySelector('.wp-pick-fast')),
    })),
  }));
  return { result, errors, beforeSettings };
}

test('overlay renders three efforts, normalizes history, and handles API response order', LONG, async () => {
  suite.harness.use(suite.main);
  await suite.session('overlay-effort', { route: null }, async ({ page, log }) => {
    for (const order of ['settings-first', 'effort-first']) {
      for (const persisted of ['xhigh', 'max']) {
        const { result, errors } = await runCase(page, order, persisted);
        assert.deepEqual(result.effort, ['快速', '标准', '深度'], `${order}/${persisted}`);
        assert.equal(result.selectedEffort, '深度', `${order}/${persisted}`);
        assert.deepEqual(result.models, [
          { text: '快速模型', fast: true },
          { text: '标准模型', fast: false },
        ], `${order}/${persisted}`);
        assert.deepEqual(errors, [], `${order}/${persisted} page errors`);
        assert.deepEqual(log.pageErrors, [], `${order}/${persisted} browser errors`);
        assert.ok(result.effort.every(label => !label.includes('undefined')));
      }
    }
  });
});


test('delayed settings with no Codex default render only Claude in either response order', LONG, async () => {
  suite.harness.use(suite.main);
  await suite.session('overlay-retired-codex', { route: null }, async ({ page, log }) => {
    for (const order of ['settings-first', 'effort-first']) {
      const { result, errors, beforeSettings } = await runCase(page, order, 'medium', true);
      assert.equal(beforeSettings, 0, 'do not flash a Codex picker before permissions load');
      assert.equal(result.icon, '/assets/wp-agents/claude.svg');
      assert.deepEqual(result.groups, ['claude']);
      assert.deepEqual(result.models, [{ text: 'Claude Fixture', fast: false }]);
      assert.deepEqual(errors, []);
      assert.deepEqual(log.pageErrors, []);
    }
  });
});
