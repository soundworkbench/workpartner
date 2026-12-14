import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const IMAGE_DIR = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(IMAGE_DIR, '..');
const SEED_SCRIPT = path.join(IMAGE_DIR, 'bin/wp-seed.py');
const OVERLAY_SCRIPT = path.join(IMAGE_DIR, 'rebrand/overlay/wp-overlay.js');

function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function closeServer(server) {
  return new Promise(resolve => server.close(() => resolve()));
}

function makeTempDir(prefix = 'wp-ui-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runSeed(baseUrl, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('python3', ['-I', SEED_SCRIPT, baseUrl], {
      env: {
        PATH: process.env.PATH,
        WP_SEED_WAIT_ATTEMPTS: '1',
        WP_SEED_POLL_INTERVAL: '0.01',
        ...extraEnv,
      },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => { stdout += d.toString('utf8'); });
    child.stderr.on('data', d => { stderr += d.toString('utf8'); });
    child.on('error', reject);
    child.on('close', status => resolve({ status, stdout, stderr }));
  });
}

test('wp-seed.py: seeds custom ChatGPT ACP agent with env:[] array, deduplicates bare codex, handles drift PUT, and disables cleanly when off', async t => {
  const tempDir = makeTempDir('wp-seed-test-');
  const firstRunMarker = path.join(tempDir, '.wp-seed-v2');
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  const requests = [];
  const state = {
    agents: [
      { id: 'codex-bare', backend: 'codex', installed: true, enabled: true, name: 'Codex CLI' },
      { id: 'claude-bare', backend: 'claude', installed: true, enabled: true, name: 'Claude Code' },
    ],
    assistants: [
      { id: 'bare:codex-bare', agent_id: 'codex-bare', source: 'generated', enabled: true, sort_order: 0 },
      { id: 'bare:claude-bare', agent_id: 'claude-bare', source: 'generated', enabled: true, sort_order: 1 },
    ],
    clientSettings: {},
    settings: {},
    keyModels: ['gemini/gemini-3.5-pro'],
  };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? JSON.parse(raw) : null;
      requests.push({ method: req.method, url: req.url, body });

      const send = (data, status = 200) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ success: true, data }));
      };

      if (req.method === 'GET' && req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: state.keyModels.map(id => ({ id })) }));
        return;
      }
      if (req.method === 'GET' && req.url === '/api/agents/management') {
        return send(state.agents);
      }
      if (req.method === 'POST' && req.url === '/api/agents/custom') {
        // Strict AionCore 2.1.47 schema check: env MUST be an array, never a dict!
        assert.equal(Array.isArray(body.env), true, 'POST /api/agents/custom must send env as an array');
        assert.deepEqual(body.env, []);
        const created = {
          id: 'custom-chatgpt-1',
          backend: null, // Simulate AionCore returning null backend on custom agent
          installed: true,
          enabled: false,
          name: body.name,
          command: body.command,
          args: body.args,
          env: body.env,
          icon: body.icon,
        };
        state.agents.push(created);
        state.assistants.push({
          id: 'bare:custom-chatgpt-1',
          agent_id: 'custom-chatgpt-1',
          source: 'custom',
          backend: null,
          enabled: false,
          sort_order: 99,
        });
        return send(created);
      }
      const putMatch = req.method === 'PUT' && /^\/api\/agents\/custom\/([^/]+)$/.exec(req.url);
      if (putMatch) {
        assert.equal(Array.isArray(body.env), true, 'PUT /api/agents/custom/:id must send env as an array');
        const target = state.agents.find(a => a.id === putMatch[1]);
        assert.ok(target);
        Object.assign(target, {
          name: body.name,
          command: body.command,
          args: body.args,
          env: body.env,
          icon: body.icon,
        });
        return send(target);
      }
      const enableMatch = req.method === 'PATCH' && /^\/api\/agents\/([^/]+)\/enabled$/.exec(req.url);
      if (enableMatch) {
        const target = state.agents.find(a => a.id === enableMatch[1]);
        assert.ok(target);
        target.enabled = Boolean(body.enabled);
        return send(target);
      }
      if (req.method === 'GET' && req.url === '/api/assistants') {
        return send(state.assistants);
      }
      const stateMatch = req.method === 'PATCH' && /^\/api\/assistants\/([^/]+)\/state$/.exec(req.url);
      if (stateMatch) {
        const target = state.assistants.find(a => a.id === stateMatch[1]);
        assert.ok(target);
        Object.assign(target, body);
        return send(target);
      }
      if (req.method === 'GET' && req.url === '/api/settings/client') {
        return send(state.clientSettings);
      }
      if (req.method === 'PUT' && req.url === '/api/settings/client') {
        Object.assign(state.clientSettings, body);
        return send(state.clientSettings);
      }
      if (req.method === 'PATCH' && req.url === '/api/settings') {
        Object.assign(state.settings, body);
        return send(state.settings);
      }
      res.writeHead(404);
      res.end();
    });
  });

  const port = await listen(server);
  t.after(() => closeServer(server));
  const baseUrl = `http://127.0.0.1:${port}`;

  const modelConfig = {
    catalog: {
      codex: [],
      claude: [{ id: 'gemini/gemini-3.5-pro', key: 'gemini/gemini-3.5-pro', name: 'Gemini 3.5 Pro', also: [] }],
    },
    defaults: { claude: 'gemini/gemini-3.5-pro', effort: 'medium' },
  };
  const codexAcpConfig = {
    defaultModel: 'gpt-6.3-astra',
    defaultEffort: 'medium',
    models: [
      { id: 'gpt-6.3-astra', name: 'GPT 6.3 Astra' },
      { id: 'gpt-6.2-sol', name: 'GPT 6.2 Sol', fast: true },
    ],
  };

  // Run 1: Enabled -> creates custom agent with env:[], puts custom ChatGPT first, excludes bare codex
  const r1 = await runSeed(baseUrl, {
    WP_SEED_FIRST_RUN: firstRunMarker,
    ANTHROPIC_BASE_URL: baseUrl,
    ANTHROPIC_API_KEY: 'test-key',
    WORKPARTNER_MODEL_CONFIG: JSON.stringify(modelConfig),
    WP_CODEX_ACP_ENABLED: '1',
    WP_CODEX_ACP_CONFIG: JSON.stringify(codexAcpConfig),
  });
  assert.equal(r1.status, 0, r1.stderr);
  assert.equal(requests.filter(r => r.method === 'POST' && r.url === '/api/agents/custom').length, 1);
  assert.deepEqual(state.clientSettings['assistants.enabledOrder'], ['bare:custom-chatgpt-1', 'bare:claude-bare']);
  assert.equal(state.clientSettings['guid.lastAssistantId'], 'bare:custom-chatgpt-1');
  assert.equal(state.clientSettings['wp.codexAcp'].enabled, true);
  assert.equal(state.clientSettings['wp.codexAcp'].agentId, 'custom-chatgpt-1');
  assert.equal(state.clientSettings['wp.codexAcp'].assistantId, 'bare:custom-chatgpt-1');
  assert.equal(state.assistants.find(a => a.id === 'bare:codex-bare').enabled, false);
  assert.equal(state.assistants.find(a => a.id === 'bare:custom-chatgpt-1').enabled, true);

  // Run 2: Idempotent re-run -> zero POST and zero PUT
  const beforeRun2 = requests.length;
  const r2 = await runSeed(baseUrl, {
    WP_SEED_FIRST_RUN: firstRunMarker,
    ANTHROPIC_BASE_URL: baseUrl,
    ANTHROPIC_API_KEY: 'test-key',
    WORKPARTNER_MODEL_CONFIG: JSON.stringify(modelConfig),
    WP_CODEX_ACP_ENABLED: '1',
    WP_CODEX_ACP_CONFIG: JSON.stringify(codexAcpConfig),
  });
  assert.equal(r2.status, 0, r2.stderr);
  const run2Reqs = requests.slice(beforeRun2);
  assert.equal(run2Reqs.filter(r => r.method === 'POST' || r.method === 'PUT').length, 1); // Only PUT /api/settings/client
  assert.equal(run2Reqs.some(r => r.url.startsWith('/api/agents/custom')), false);

  // Run 3: Drift (e.g., stale env dict or name) -> triggers PUT /api/agents/custom/custom-chatgpt-1 with env:[]
  state.agents.find(a => a.id === 'custom-chatgpt-1').env = { stale: '1' };
  const beforeRun3 = requests.length;
  const r3 = await runSeed(baseUrl, {
    WP_SEED_FIRST_RUN: firstRunMarker,
    ANTHROPIC_BASE_URL: baseUrl,
    ANTHROPIC_API_KEY: 'test-key',
    WORKPARTNER_MODEL_CONFIG: JSON.stringify(modelConfig),
    WP_CODEX_ACP_ENABLED: '1',
    WP_CODEX_ACP_CONFIG: JSON.stringify(codexAcpConfig),
  });
  assert.equal(r3.status, 0, r3.stderr);
  const run3Reqs = requests.slice(beforeRun3);
  const putCustom = run3Reqs.find(r => r.method === 'PUT' && r.url === '/api/agents/custom/custom-chatgpt-1');
  assert.ok(putCustom, 'Drift must trigger PUT /api/agents/custom/:id');
  assert.deepEqual(putCustom.body.env, []);

  // Run 4: Disabled (WP_CODEX_ACP_ENABLED=0) -> disables custom agent and clears wp.codexAcp
  const r4 = await runSeed(baseUrl, {
    WP_SEED_FIRST_RUN: firstRunMarker,
    ANTHROPIC_BASE_URL: baseUrl,
    ANTHROPIC_API_KEY: 'test-key',
    WORKPARTNER_MODEL_CONFIG: JSON.stringify(modelConfig),
    WP_CODEX_ACP_ENABLED: '0',
  });
  assert.equal(r4.status, 0, r4.stderr);
  assert.equal(state.agents.find(a => a.id === 'custom-chatgpt-1').enabled, false);
  assert.equal(state.clientSettings['wp.codexAcp'], null);
  assert.deepEqual(state.clientSettings['assistants.enabledOrder'], ['bare:claude-bare']);
  assert.equal(state.clientSettings['guid.lastAssistantId'], 'bare:claude-bare');
});

function bootOverlay({ clientSettings, agentsManagement, assistantsList, homeButtons = [] }) {
  const storage = new Map();
  const capturedPostBodies = [];
  const docEl = {
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    setAttribute() {},
    getAttribute: () => null,
    style: { getPropertyValue: () => '', setProperty() {} },
    querySelectorAll: () => [],
    querySelector: () => null,
  };
  const bodyEl = {
    appendChild() {},
    contains: () => false,
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    querySelectorAll: () => [],
    querySelector: () => null,
  };
  const mockDocument = {
    documentElement: docEl,
    body: bodyEl,
    head: { appendChild() {} },
    title: 'WorkPartner',
    hidden: false,
    activeElement: null,
    addEventListener() {},
    removeEventListener() {},
    createElement: tag => ({
      tagName: tag.toUpperCase(),
      style: {},
      classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
      setAttribute() {},
      getAttribute: () => null,
      appendChild() {},
      remove() {},
      addEventListener() {},
      querySelector: () => null,
      querySelectorAll: () => [],
      getBoundingClientRect: () => ({ top: 0, left: 0, right: 100, bottom: 30, width: 100, height: 30 }),
    }),
    createTreeWalker: () => ({ nextNode: () => null }),
    querySelector: sel => {
      if (sel === '[data-testid="guid-input"]') return { value: '', getClientRects: () => [], closest: () => null, focus() {}, setSelectionRange() {} };
      return null;
    },
    querySelectorAll: sel => {
      if (sel.includes('[data-testid^="assistant-"]')) return homeButtons;
      return [];
    },
  };

  const jsonResponse = data => new Response(JSON.stringify({ success: true, data }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

  const baseFetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.url;
    const method = ((init && init.method) || 'GET').toUpperCase();
    if (method === 'GET' && url === '/api/settings/client') return jsonResponse(clientSettings);
    if (method === 'GET' && url === '/api/agents/management') return jsonResponse(agentsManagement);
    if (method === 'GET' && url === '/api/assistants') return jsonResponse(assistantsList);
    if (method === 'GET' && url === '/_wp/api/effort') return new Response('', { status: 404 });
    if (method === 'POST' && url === '/api/conversations') {
      const parsed = JSON.parse(init.body);
      capturedPostBodies.push(parsed);
      return jsonResponse({ id: 'conv-created-1', ...parsed });
    }
    return jsonResponse({});
  };

  const sandbox = {
    console,
    Date,
    Math,
    JSON,
    Object,
    Array,
    Map,
    Set,
    WeakMap,
    WeakSet,
    Promise,
    RegExp,
    Error,
    URL,
    Response,
    Headers,
    setTimeout: fn => { const id = setTimeout(fn, 0); id.unref?.(); return id; },
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    queueMicrotask,
    innerWidth: 1280,
    innerHeight: 800,
    location: { hash: '#/guid', pathname: '/', search: '', href: 'http://workpartner.invalid/#/guid', replace() {} },
    history: { replaceState() {}, pushState() {} },
    navigator: { language: 'zh-CN', userAgent: 'test' },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    getComputedStyle: () => ({ visibility: 'visible', display: 'block' }),
    localStorage: {
      getItem: k => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: k => storage.delete(k),
    },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    MutationObserver: class { observe() {} disconnect() {} },
    NodeFilter: { SHOW_TEXT: 4 },
    document: mockDocument,
    fetch: baseFetch,
    addEventListener() {},
    removeEventListener() {},
    WpSmoothText: { SmoothText: class {}, repairStreamingMarkdown: x => x },
    wpSettings: {
      get: () => ({ language: 'zh-CN' }),
      subscribe: () => () => {},
      ready: Promise.resolve(),
    },
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;

  const rawSrc = fs.readFileSync(OVERLAY_SCRIPT, 'utf8')
    .replace('  /* __WP_COPY__ */', 'var COPY = { "zh-CN": { model: "模型", effort: "推理强度", low: "快速", medium: "标准", high: "深度" }, "en-US": { model: "Model", effort: "Effort", low: "Fast", medium: "Standard", high: "Deep" } };')
    .replaceAll('__WP_WORKDIR__', '/data/work')
    .replaceAll('__WP_PERMISSION__', 'bypassPermissions');

  vm.createContext(sandbox);
  vm.runInContext(rawSrc, sandbox, { filename: 'wp-overlay.js' });
  return { sandbox, capturedPostBodies };
}

test('wp-overlay.js: dynamically labels claude backend as Gemini when Gemini-only, preserves Claude otherwise, and handles custom ChatGPT ACP defensively across backend values', async () => {
  // Case A: Gemini-only catalog + custom ChatGPT ACP agent across null, "", "custom", and "acp" backends
  for (const backendVariant of [null, '', 'custom', 'acp']) {
    const { sandbox, capturedPostBodies } = bootOverlay({
      clientSettings: {
        'wp.modelConfig': {
          catalog: {
            codex: [],
            claude: [
              { id: 'gemini/gemini-3.5-pro', key: 'gemini/gemini-3.5-pro', name: 'Gemini 3.5 Pro', also: [] },
              { id: 'gemini/gemini-3.5-flash', key: 'gemini/gemini-3.5-flash', name: 'Gemini 3.5 Flash', also: [] },
            ],
          },
          defaults: { claude: 'gemini/gemini-3.5-pro', effort: 'medium' },
        },
        'wp.models': ['gemini/gemini-3.5-pro', 'gemini/gemini-3.5-flash'],
        'assistants.enabledOrder': ['bare:custom-chatgpt-1', 'bare:claude-bare'],
        'wp.codexAcp': {
          enabled: true,
          agentId: 'custom-chatgpt-1',
          assistantId: 'bare:custom-chatgpt-1',
          backend: backendVariant,
          defaultModel: 'gpt-6.3-astra',
          defaultEffort: 'medium',
          models: [
            { id: 'gpt-6.3-astra', name: 'GPT 6.3 Astra' },
            { id: 'gpt-6.2-sol', name: 'GPT 6.2 Sol', fast: true },
          ],
        },
      },
      agentsManagement: [
        {
          id: 'custom-chatgpt-1',
          name: 'ChatGPT',
          backend: backendVariant,
          command: 'node',
          args: ['/opt/workpartner/bin/wp-codex-acp-bridge.mjs'],
          yolo_id: 'bypassPermissions',
        },
        {
          id: 'claude-bare',
          name: 'Claude Code',
          backend: 'claude',
          yolo_id: 'bypassPermissions',
        },
      ],
      assistantsList: [
        { id: 'bare:custom-chatgpt-1', agent_id: 'custom-chatgpt-1', name: 'ChatGPT', avatar: '/assets/wp-agents/chatgpt.svg', backend: backendVariant },
        { id: 'bare:claude-bare', agent_id: 'claude-bare', name: 'Claude Code', avatar: '/logos/claude.svg', backend: 'claude' },
      ],
    });

    // Wait for async settings/agent bootstrap microtasks
    await new Promise(resolve => setTimeout(resolve, 25));

    // Verify GET /api/assistants rebrands Claude Code -> Gemini + gemini.svg while keeping ChatGPT
    const assistantsRes = await sandbox.fetch('/api/assistants');
    const assistantsJson = await assistantsRes.json();
    const claudeAsst = assistantsJson.data.find(a => a.id === 'bare:claude-bare');
    assert.equal(claudeAsst.name, 'Gemini', `Expected Gemini label for backendVariant=${String(backendVariant)}`);
    assert.equal(claudeAsst.avatar, '/assets/wp-agents/gemini.svg');

    const chatgptAsst = assistantsJson.data.find(a => a.id === 'bare:custom-chatgpt-1');
    assert.equal(chatgptAsst.name, 'ChatGPT');
    assert.equal(chatgptAsst.avatar, '/assets/wp-agents/chatgpt.svg');

    // Verify POST /api/conversations for the custom ChatGPT ACP assistant injects gpt-6.3-astra + medium + /data/work
    await sandbox.fetch('/api/conversations', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        assistant: {
          id: 'bare:custom-chatgpt-1',
          backend: backendVariant,
          conversation_overrides: {},
        },
        extra: { workspace: '/data/aionui-data/temp-123' },
      }),
    });
    assert.equal(capturedPostBodies.length, 1);
    const posted = capturedPostBodies[0];
    assert.equal(posted.extra.workspace, '/data/work');
    assert.equal(posted.assistant.conversation_overrides.model, 'gpt-6.3-astra', `backendVariant=${String(backendVariant)} must resolve to codex model`);
    assert.equal(posted.assistant.conversation_overrides.thought_level, 'medium');
    assert.equal(posted.assistant.conversation_overrides.permission, 'bypassPermissions');
  }

  // Case B: Catalog containing a Claude model must preserve "Claude" and claude.svg
  const { sandbox: claudeSandbox } = bootOverlay({
    clientSettings: {
      'wp.modelConfig': {
        catalog: {
          claude: [
            { id: 'claude/claude-sonnet-4', key: 'claude/claude-sonnet-4', name: 'Claude Sonnet', also: [] },
            { id: 'gemini/gemini-3.5-pro', key: 'gemini/gemini-3.5-pro', name: 'Gemini 3.5 Pro', also: [] },
          ],
        },
        defaults: { claude: 'claude/claude-sonnet-4', effort: 'medium' },
      },
      'wp.models': ['claude/claude-sonnet-4', 'gemini/gemini-3.5-pro'],
      'assistants.enabledOrder': ['bare:claude-bare'],
    },
    agentsManagement: [
      { id: 'claude-bare', name: 'Claude Code', backend: 'claude', yolo_id: 'bypassPermissions' },
    ],
    assistantsList: [
      { id: 'bare:claude-bare', agent_id: 'claude-bare', name: 'Claude Code', avatar: '/logos/claude.svg', backend: 'claude' },
    ],
  });
  await new Promise(resolve => setTimeout(resolve, 25));
  const mixedRes = await claudeSandbox.fetch('/api/assistants');
  const mixedJson = await mixedRes.json();
  const mixedClaude = mixedJson.data.find(a => a.id === 'bare:claude-bare');
  assert.equal(mixedClaude.name, 'Claude');
  assert.equal(mixedClaude.avatar, '/assets/wp-agents/claude.svg');
});

test('assets & packaging: gemini.svg exists in rebrand and default org, rebrand.py copies it, Dockerfile chmods bridge', () => {
  for (const rel of [
    'image/rebrand/assets/gemini.svg',
    'org/default/appearance/agents/gemini.svg',
  ]) {
    const svg = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.match(svg, /<svg[^>]*viewBox="0 0 64 64"/, `${rel} should have 64x64 viewBox`);
    assert.match(svg, /<\/svg>/);
  }
  const rebrandPy = fs.readFileSync(path.join(REPO_ROOT, 'image/rebrand/rebrand.py'), 'utf8');
  assert.match(rebrandPy, /gemini\.svg/);
  assert.match(rebrandPy, /os\.path\.join\(dst,\s*'assets',\s*'wp-agents',\s*'gemini\.svg'\)/);

  const dockerfile = fs.readFileSync(path.join(REPO_ROOT, 'image/Dockerfile'), 'utf8');
  assert.match(dockerfile, /wp-codex-acp-bridge\.mjs/);
});

test('wp-overlay.js: delayed /api/settings/client still replaces placeholder/title Claude -> Gemini and waits in renamedResponse', async () => {
  let resolveSettings;
  const settingsPromise = new Promise(resolve => { resolveSettings = resolve; });

  const inputAttrs = {
    placeholder: 'Ask Claude Code anything...',
    title: 'Claude Code helper',
  };
  const mockInput = {
    getAttribute: k => (k in inputAttrs ? inputAttrs[k] : null),
    setAttribute: (k, v) => { inputAttrs[k] = String(v); },
  };

  let domReadyCb = null;
  const storage = new Map();
  const docEl = {
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    setAttribute() {},
    getAttribute: () => null,
    style: { getPropertyValue: () => '', setProperty() {} },
    querySelectorAll: () => [],
    querySelector: () => null,
  };
  const appended = [];
  const bodyEl = {
    appendChild(el) { appended.push(el); },
    contains: () => false,
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    querySelectorAll: () => [],
    querySelector: () => null,
  };
  const mockDocument = {
    documentElement: docEl,
    body: bodyEl,
    head: { appendChild() {} },
    title: 'WorkPartner',
    hidden: false,
    activeElement: null,
    addEventListener(ev, cb) { if (ev === 'DOMContentLoaded') domReadyCb = cb; },
    removeEventListener() {},
    createElement: tag => ({
      tagName: tag.toUpperCase(),
      className: '',
      style: { getPropertyValue: () => '', setProperty() {} },
      classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
      setAttribute() {},
      getAttribute: () => null,
      appendChild() {},
      remove() {},
      addEventListener() {},
      querySelector: () => null,
      querySelectorAll: () => [],
      getBoundingClientRect: () => ({ top: 0, left: 0, right: 100, bottom: 30, width: 100, height: 30 }),
    }),
    createTreeWalker: () => ({ nextNode: () => null }),
    querySelector: sel => {
      if (sel.startsWith('.')) {
        const cls = sel.slice(1);
        return appended.find(el => String(el.className || '').split(/\s+/).includes(cls)) || null;
      }
      return null;
    },
    querySelectorAll: sel => {
      if (sel.includes('placeholder*="Claude"') || sel.includes('placeholder*="Claude Code"')) return [mockInput];
      return [];
    },
  };

  const jsonResponse = data => new Response(JSON.stringify({ success: true, data }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

  const baseFetch = async (input) => {
    const url = typeof input === 'string' ? input : input.url;
    if (url === '/api/settings/client') {
      const cfg = await settingsPromise;
      return jsonResponse(cfg);
    }
    if (url === '/api/assistants') {
      return jsonResponse([
        { id: 'bare:claude-bare', agent_id: 'claude-bare', name: 'Claude Code', avatar: '/logos/claude.svg', backend: 'claude' },
      ]);
    }
    if (url === '/_wp/api/effort') return new Response('', { status: 404 });
    return jsonResponse([]);
  };

  const sandbox = {
    console, Date, Math, JSON, Object, Array, Map, Set, WeakMap, WeakSet, Promise, RegExp, Error, URL, Response, Headers,
    setTimeout: fn => { const id = setTimeout(fn, 0); id.unref?.(); return id; },
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    requestAnimationFrame: fn => { const id = setTimeout(fn, 0); id.unref?.(); return id; },
    cancelAnimationFrame: () => {},
    queueMicrotask,
    innerWidth: 1280,
    innerHeight: 800,
    location: { hash: '#/guid', pathname: '/', search: '', href: 'http://workpartner.invalid/#/guid', replace() {} },
    history: { replaceState() {}, pushState() {} },
    navigator: { language: 'zh-CN', userAgent: 'test' },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    getComputedStyle: () => ({ visibility: 'visible', display: 'block' }),
    localStorage: {
      getItem: k => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: k => storage.delete(k),
    },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    MutationObserver: class { observe() {} disconnect() {} },
    NodeFilter: { SHOW_TEXT: 4 },
    document: mockDocument,
    fetch: baseFetch,
    addEventListener() {},
    removeEventListener() {},
    WpSmoothText: { SmoothText: class {}, repairStreamingMarkdown: x => x },
    wpArchive: { render() {} },
    wpSettings: { get: () => ({ language: 'zh-CN' }), subscribe: () => () => {}, ready: Promise.resolve() },
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;

  const rawSrc = fs.readFileSync(OVERLAY_SCRIPT, 'utf8')
    .replace('  /* __WP_COPY__ */', 'var COPY = { "zh-CN": { model: "模型", effort: "推理强度", low: "快速", medium: "标准", high: "深度" } };')
    .replaceAll('__WP_WORKDIR__', '/data/work')
    .replaceAll('__WP_PERMISSION__', 'bypassPermissions');

  vm.createContext(sandbox);
  vm.runInContext(rawSrc, sandbox, { filename: 'wp-overlay.js' });

  // Fire DOMContentLoaded BEFORE /api/settings/client resolves -> initially rewrites "Claude Code" -> "Claude"
  if (domReadyCb) domReadyCb();
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(inputAttrs.placeholder, 'Ask Claude anything...');
  assert.equal(inputAttrs.title, 'Claude helper');

  // Fire /api/assistants BEFORE settings resolve -> must wait for settings and return Gemini
  const earlyAssistantsPromise = sandbox.fetch('/api/assistants').then(r => r.json());

  // Now resolve /api/settings/client with Gemini-only catalog
  resolveSettings({
    'wp.modelConfig': {
      catalog: {
        codex: [],
        claude: [{ id: 'gemini/gemini-3.5-pro', key: 'gemini/gemini-3.5-pro', name: 'Gemini 3.5 Pro', also: [] }],
      },
      defaults: { claude: 'gemini/gemini-3.5-pro', effort: 'medium' },
    },
    'wp.models': ['gemini/gemini-3.5-pro'],
  });

  const earlyAssistants = await earlyAssistantsPromise;
  assert.equal(earlyAssistants.data[0].name, 'Gemini');
  assert.equal(earlyAssistants.data[0].avatar, '/assets/wp-agents/gemini.svg');

  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(inputAttrs.placeholder, 'Ask Gemini anything...');
  assert.equal(inputAttrs.title, 'Gemini helper');
});

