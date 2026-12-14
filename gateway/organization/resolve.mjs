/** Resolve a local organization without reading credentials or writing profiles. */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { hubConfig } from './mcp-hub.mjs';
import defaults from './default.json' with { type: 'json' };

export function taskTier(resources = {}, warn = console.warn) {
  const { tier = 'standard', tasks, taskMemoryMiB } = resources ?? {};
  const positive = value => Number.isSafeInteger(value) && value > 0;
  if (!['standard', 'open', 'unlimited'].includes(tier)
    || (tasks !== undefined && tasks !== null && !positive(tasks))
    || (taskMemoryMiB !== undefined && !positive(taskMemoryMiB))) {
    warn('Invalid runtime.k8s.userResources task tier; using standard (3 tasks, 512 MiB)');
    return { tier: 'standard', tasks: 3, taskMemoryMiB: 512 };
  }
  return { tier, tasks: tasks === undefined ? { standard: 3, open: 5, unlimited: null }[tier] : tasks,
    taskMemoryMiB: taskMemoryMiB ?? (tier === 'standard' ? 512 : 1024) };
}

/** Fill omitted organization fields from the neutral configuration. */
function merge(base, selected) {
  const out = { ...base };
  for (const [key, value] of Object.entries(selected)) {
    out[key] = value && typeof value === 'object' && !Array.isArray(value)
      ? merge(base[key] || {}, value) : value;
  }
  return out;
}

/** Validate a deployment hostname; an empty optional hostname remains empty. */
function hostname(value, name, optional = false) {
  if (optional && !value) return '';
  if (typeof value !== 'string' || !/^[a-z0-9.-]+(?::[0-9]+)?$/iu.test(value)
    || new URL(`https://${value}`).host !== value.toLowerCase()) {
    throw new Error(`${name} must be a hostname without a scheme, path or credentials`);
  }
  return value;
}

/** Optional quick-line model at organization and runtime configuration boundaries. */
function quickLineModel(value) {
  if (value !== undefined && (typeof value !== 'string' || /[\r\n]/.test(value))) throw new Error('Invalid model.quickLineModel');
  return value || undefined;
}

/** Messaging-app model list in display order; with slug, only entries open to that user, without the person filter. */
export function feishuCatalog(entries, slug) {
  if (entries === undefined) return undefined;
  const text = value => typeof value === 'string' && value.trim() && !/[\r\n]/.test(value);
  if (!Array.isArray(entries) || !entries.length || entries.some(entry => !entry || Object.getPrototypeOf(entry) !== Object.prototype
    || !text(entry.name) || !text(entry.key)
    || (entry.fast !== undefined && typeof entry.fast !== 'boolean')
    || (entry.only !== undefined && (!Array.isArray(entry.only) || !entry.only.length || entry.only.some(value => !text(value)))))) {
    throw new Error('model.catalog.feishu must be a nonempty array of entries with name, key and an optional nonempty only array of user slugs');
  }
  return entries.filter(entry => !entry.only || entry.only.includes(slug)).map(({ name, key, fast }) => ({ name, key, ...(fast === true ? { fast: true } : {}) }));
}

/** Validate configured external OAuth MCP servers. */
export function oauthMcpConfig(entries) {
  if (entries === undefined) return [];
  if (!Array.isArray(entries)) throw new Error('oauthMcp must be an array');
  const seen = new Set();
  return entries.map(entry => {
    if (!entry || Object.getPrototypeOf(entry) !== Object.prototype) throw new Error('Invalid oauthMcp entry');
    if (typeof entry.id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,47}$/.test(entry.id)) throw new Error('Invalid oauthMcp.id');
    if (seen.has(entry.id)) throw new Error(`Duplicate oauthMcp.id: ${entry.id}`);
    seen.add(entry.id);
    if (typeof entry.name !== 'string' || !entry.name.trim() || /[\r\n]/.test(entry.name)) throw new Error(`Invalid oauthMcp.name for ${entry.id}`);
    let parsed;
    try { parsed = new URL(entry.url); } catch { throw new Error(`Invalid oauthMcp.url for ${entry.id}`); }
    const loopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
    if ((parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) || parsed.username || parsed.password) {
      throw new Error(`Invalid oauthMcp.url for ${entry.id}`);
    }
    if (entry.scope !== undefined && (typeof entry.scope !== 'string' || /[\r\n]/.test(entry.scope))) {
      throw new Error(`Invalid oauthMcp.scope for ${entry.id}`);
    }
    if (entry.clientId !== undefined && (typeof entry.clientId !== 'string' || !entry.clientId.trim() || /[\r\n]/.test(entry.clientId))) {
      throw new Error(`Invalid oauthMcp.clientId for ${entry.id}`);
    }
    if (entry.autoRegister !== undefined && typeof entry.autoRegister !== 'boolean') {
      throw new Error(`Invalid oauthMcp.autoRegister for ${entry.id}`);
    }
    if (entry.users !== undefined && (!Array.isArray(entry.users) || entry.users.some(value => typeof value !== 'string' || !value.trim() || /[\r\n]/.test(value)))) {
      throw new Error(`Invalid oauthMcp.users for ${entry.id}`);
    }
    return {
      id: entry.id,
      name: entry.name.trim(),
      url: parsed.href,
      ...(entry.scope !== undefined ? { scope: entry.scope } : {}),
      ...(entry.clientId !== undefined ? { clientId: entry.clientId.trim() } : {}),
      autoRegister: entry.autoRegister ?? true,
      ...(entry.users?.length ? { users: [...entry.users] } : {}),
    };
  });
}

/** Whether a user (slug string or { slug, unionId } object) is allowed to use an OAuth MCP entry. */
export function oauthMcpAllowed(entry, user) {
  if (!entry?.users?.length) return true;
  if (!user) return false;
  if (entry.users.includes('*')) return true;
  if (typeof user === 'string') return entry.users.includes(user);
  return (Boolean(user.slug) && entry.users.includes(user.slug))
    || (Boolean(user.unionId) && entry.users.includes(user.unionId));
}

/** Serialized container env value for enabled OAuth MCP servers for a user, or null when none apply. */
export function oauthMcpEnvValue(entries, user) {
  if (!Array.isArray(entries) || !entries.length) return null;
  const enabled = entries.filter(entry => oauthMcpAllowed(entry, user))
    .map(({ id, name, autoRegister }) => ({ id, name, autoRegister: autoRegister !== false }));
  return enabled.length ? JSON.stringify(enabled) : null;
}

/** Whether organization sleep policy applies to this user. */
export function sleepEnabledFor(sleepConfig, user) {
  const slug = typeof user === 'string' ? user : user?.slug;
  if (!sleepConfig?.enabled || !slug || !Array.isArray(sleepConfig.users)) return false;
  return (sleepConfig.users.includes('*') || sleepConfig.users.includes(slug))
    && !(Array.isArray(sleepConfig.exclude) && sleepConfig.exclude.includes(slug));
}

// Desktop admission is deliberately read from the live organization source.
// Callers that started with a desktop-enabled configuration must still close
// access when a live reload removes or disables the desktop section.
export function desktopPolicy(read = organizationData) {
  let data;
  try { data = typeof read === 'function' ? read() : read; } catch { return { enabled: false, allow: [] }; }
  const desktop = data?.desktop;
  const allow = desktop?.allow;
  return { enabled: desktop?.enabled === true, allow: Array.isArray(allow) ? allow : [] };
}
export function desktopEnabledFor(read, user) {
  const policy = desktopPolicy(read);
  return policy.enabled && policy.allow.some(item => item === '*' || item === user?.slug || item === user?.unionId);
}

const CODEX_ACP_EFFORTS = new Set(['low', 'medium', 'high']);

/** Validate and normalize the optional codexAcp native remote ACP configuration. */
export function codexAcpConfig(raw) {
  const value = raw === false || raw === undefined ? defaults.codexAcp : raw;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid codexAcp configuration');
  }
  const text = item => typeof item === 'string' && item.trim() && !/[\r\n]/.test(item);
  if (typeof value.enabled !== 'boolean') throw new Error('Invalid codexAcp.enabled');
  if (!Array.isArray(value.allow) || value.allow.some(item => !text(item))) {
    throw new Error('Invalid codexAcp.allow');
  }
  if (typeof value.upstreamUrl !== 'string' || /[\r\n]/.test(value.upstreamUrl)) {
    throw new Error('Invalid codexAcp.upstreamUrl');
  }
  let upstreamUrl = value.upstreamUrl.trim();
  // Gateway-only upstreamUrl/tokensDirectory may be stripped in image-materialized organization.json;
  // validate whenever non-empty, and the gateway relay fails closed unless both are configured.
  if (upstreamUrl) {
    let parsed;
    try { parsed = new URL(upstreamUrl); } catch { throw new Error('Invalid codexAcp.upstreamUrl'); }
    if (!['ws:', 'wss:'].includes(parsed.protocol) || parsed.username || parsed.password) {
      throw new Error('Invalid codexAcp.upstreamUrl');
    }
    upstreamUrl = parsed.href;
  }
  if (typeof value.tokensDirectory !== 'string' || /[\r\n]/.test(value.tokensDirectory)) {
    throw new Error('Invalid codexAcp.tokensDirectory');
  }
  const tokensDirectory = value.tokensDirectory.trim();
  if (tokensDirectory) {
    if (!tokensDirectory.startsWith('/') || tokensDirectory === '/' || tokensDirectory.split('/').includes('..')) {
      throw new Error('Invalid codexAcp.tokensDirectory');
    }
  }
  if (!text(value.defaultModel)) throw new Error('Invalid codexAcp.defaultModel');
  if (!CODEX_ACP_EFFORTS.has(value.defaultEffort)) throw new Error('Invalid codexAcp.defaultEffort');
  if (!Array.isArray(value.models) || !value.models.length) throw new Error('Invalid codexAcp.models');
  const seen = new Set();
  const models = value.models.map(entry => {
    if (!entry || Object.getPrototypeOf(entry) !== Object.prototype || !text(entry.id) || !text(entry.name)
      || (entry.fast !== undefined && typeof entry.fast !== 'boolean')) {
      throw new Error('Invalid codexAcp.models entry');
    }
    const id = entry.id.trim();
    if (seen.has(id)) throw new Error(`Duplicate codexAcp model id: ${id}`);
    seen.add(id);
    return { id, name: entry.name.trim(), ...(entry.fast === true ? { fast: true } : {}) };
  });
  const defaultModel = value.defaultModel.trim();
  if (!seen.has(defaultModel)) throw new Error('codexAcp.defaultModel must exist in codexAcp.models');
  return {
    enabled: value.enabled,
    allow: value.allow.map(item => item.trim()),
    upstreamUrl,
    tokensDirectory,
    defaultModel,
    defaultEffort: value.defaultEffort,
    models,
  };
}

/** Read live codexAcp policy from an organization object, codexAcp block, or reader function; fails closed on error. */
export function codexAcpPolicy(read = organizationData) {
  let data;
  try { data = typeof read === 'function' ? read() : read; } catch { return { ...structuredClone(defaults.codexAcp), enabled: false, allow: [] }; }
  const raw = data?.codexAcp ?? (data && Object.hasOwn(data, 'upstreamUrl') ? data : undefined);
  if (!raw || raw.enabled !== true) {
    return {
      enabled: false,
      allow: Array.isArray(raw?.allow) ? raw.allow : [],
      upstreamUrl: typeof raw?.upstreamUrl === 'string' ? raw.upstreamUrl : '',
      tokensDirectory: typeof raw?.tokensDirectory === 'string' ? raw.tokensDirectory : '',
      defaultModel: typeof raw?.defaultModel === 'string' ? raw.defaultModel : defaults.codexAcp.defaultModel,
      defaultEffort: CODEX_ACP_EFFORTS.has(raw?.defaultEffort) ? raw.defaultEffort : defaults.codexAcp.defaultEffort,
      models: Array.isArray(raw?.models) ? raw.models : structuredClone(defaults.codexAcp.models),
    };
  }
  try { return codexAcpConfig(raw); }
  catch { return { ...structuredClone(defaults.codexAcp), enabled: false, allow: [] }; }
}

/** Whether a user (slug string or { slug, unionId } object) is admitted to native remote Codex ACP. */
export function codexAcpAdmitted(org, user) {
  const policy = codexAcpPolicy(org);
  if (!policy.enabled) return false;
  const slug = typeof user === 'string' ? user : user?.slug;
  const unionId = typeof user === 'object' ? user?.unionId : undefined;
  if (!slug && !unionId) return false;
  return policy.allow.some(item => item === '*' || (slug && item === slug) || (unionId && item === unionId));
}

/** Non-secret serialized WP_CODEX_ACP_CONFIG JSON for an admitted user, or null when not admitted. */
export function codexAcpEnvValue(org, user) {
  if (!codexAcpAdmitted(org, user)) return null;
  const policy = codexAcpPolicy(org);
  return JSON.stringify({
    defaultModel: policy.defaultModel,
    defaultEffort: policy.defaultEffort,
    models: policy.models.map(({ id, name, fast }) => ({ id, name, ...(fast === true ? { fast: true } : {}) })),
  });
}

/** Whether the AI daily score feature applies to a user. */
export function aiScoreEnabledFor(config, user) {
  const value = config?.features?.aiScore ?? config?.aiScore ?? config;
  if (!value || value.enabled !== true) return false;
  const slug = typeof user === 'string' ? user : user?.slug;
  const unionId = typeof user === 'object' ? user?.unionId : undefined;
  if (!slug && !unionId) return false;
  const users = Array.isArray(value.users) ? value.users : [];
  const exclude = Array.isArray(value.exclude) ? value.exclude : [];
  if (exclude.includes('*') || (slug && exclude.includes(slug)) || (unionId && exclude.includes(unionId))) return false;
  return Boolean(users.includes('*') || (slug && users.includes(slug)) || (unionId && users.includes(unionId)));
}

/** Read non-secret release data without requiring deployment endpoints during a build. */
export function organizationData(environment = process.env) {
  const directory = environment.WORKPARTNER_ORG_DIR ? resolve(environment.WORKPARTNER_ORG_DIR) : fileURLToPath(new URL('../../org/default/', import.meta.url));
  const selected = environment.WORKPARTNER_ORG_DIR ? JSON.parse(readFileSync(resolve(directory, 'organization.json'), 'utf8')) : {};
  const data = merge(defaults, selected);
  // Older callers disable every feature flag generically; preserve that
  // convention for the structured Orca feature while keeping one canonical
  // validated shape for consumers.
  if (data.features?.orca === false) data.features.orca = { enabled: false, users: [], port: 6768 };
  if (data.features?.sleep === false) data.features.sleep = structuredClone(defaults.features.sleep);
  if (data.features?.aiScore === false) data.features.aiScore = structuredClone(defaults.features.aiScore);
  for (const resources of Object.values(data.runtime.k8s?.userResources ?? {})) {
    if (resources && ['tier', 'tasks', 'taskMemoryMiB'].some(key => Object.hasOwn(resources, key))) {
      Object.assign(resources, taskTier(resources));
    }
  }
  if (data.schemaVersion !== 1 || typeof data.organizationId !== 'string') throw new Error('Unsupported organization configuration');
  if (!/^\/_[a-z0-9]+\/callback$/.test(data.identity.callbackPath)) throw new Error('Invalid identity.callbackPath');
  if (!/^[A-Z_][A-Z0-9_]*$/.test(data.model.keyEnvironment) || !/^[A-Z_][A-Z0-9_]*$/.test(data.model.baseEnvironment)) throw new Error('Invalid model environment variable');
  if (!['pool', 'exec'].includes(data.model.keyMode)) throw new Error('Invalid model key mode');
  if (!['unrestricted', 'pilot-group'].includes(data.identity.admission)) throw new Error('Invalid admission policy');
  const desktop = data.desktop;
  if (!desktop || typeof desktop.enabled !== 'boolean' || !Array.isArray(desktop.allow)
    || desktop.allow.some(value => typeof value !== 'string' || !value)
    || !Number.isSafeInteger(desktop.tokenDays) || desktop.tokenDays < 1
    || !Number.isSafeInteger(desktop.keyRateLimitPerMinute) || desktop.keyRateLimitPerMinute < 1) {
    throw new Error('Invalid desktop configuration');
  }
  const orca = data.features?.orca;
  if (!orca || typeof orca !== 'object' || Array.isArray(orca)
    || typeof orca.enabled !== 'boolean' || !Array.isArray(orca.users)
    || orca.users.some(value => typeof value !== 'string' || (value !== '*' && !/^[a-zA-Z0-9_-]+$/.test(value)))
    || !Number.isInteger(orca.port) || orca.port < 1 || orca.port > 65535) {
    throw new Error('Invalid features.orca configuration');
  }
  const sleep = data.features?.sleep;
  const positive = value => Number.isSafeInteger(value) && value > 0;
  if (!sleep || typeof sleep !== 'object' || Array.isArray(sleep)
    || typeof sleep.enabled !== 'boolean'
    || !Array.isArray(sleep.users) || sleep.users.some(value => typeof value !== 'string' || !value.trim())
    || !Array.isArray(sleep.exclude) || sleep.exclude.some(value => typeof value !== 'string' || !value.trim())
    || !positive(sleep.idleReapMinutes) || !positive(sleep.webSleepMinutes)
    || !positive(sleep.deepSleepDays) || !positive(sleep.noBridgeDeepSleepHours)
    || !positive(sleep.scanIntervalMinutes)) {
    throw new Error('Invalid features.sleep configuration');
  }
  const aiScore = data.features?.aiScore;
  const validDate = item => {
    if (typeof item !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(item)) return false;
    const d = new Date(`${item}T00:00:00Z`);
    return d.toISOString().slice(0, 10) === item;
  };
  const dateList = value => Array.isArray(value) && value.every(validDate);
  if (!aiScore || typeof aiScore !== 'object' || Array.isArray(aiScore)
    || typeof aiScore.enabled !== 'boolean'
    || !Array.isArray(aiScore.users) || aiScore.users.some(value => typeof value !== 'string' || !value.trim())
    || !Array.isArray(aiScore.exclude) || aiScore.exclude.some(value => typeof value !== 'string' || !value.trim())
    || typeof aiScore.timezone !== 'string' || !aiScore.timezone.trim()
    || typeof aiScore.pushEnabled !== 'boolean' || typeof aiScore.autoPopupDaily !== 'boolean'
    || typeof aiScore.pushTime !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(aiScore.pushTime)
    || !dateList(aiScore.holidays) || !dateList(aiScore.workdays)
    || typeof aiScore.expectedScriptVersion !== 'string' || !aiScore.expectedScriptVersion.trim()
    || !Number.isFinite(aiScore.reviewThresholdPct) || aiScore.reviewThresholdPct < 1 || aiScore.reviewThresholdPct > 100) {
    throw new Error('Invalid features.aiScore configuration');
  }
  const dnsNdots = data.runtime.k8s?.dnsNdots;
  if (dnsNdots !== undefined && (!Number.isInteger(dnsNdots) || dnsNdots < 1 || dnsNdots > 15)) {
    throw new Error('runtime.k8s.dnsNdots must be an integer from 1 to 15');
  }
  const userImages = data.runtime.k8s?.userImages;
  if (userImages !== undefined && (!userImages || Object.getPrototypeOf(userImages) !== Object.prototype
    || Object.entries(userImages).some(([slug, image]) => !slug.trim() || typeof image !== 'string' || !image || /\s/u.test(image)))) {
    throw new Error('runtime.k8s.userImages must be an object mapping nonempty user slugs to nonempty image references without whitespace');
  }
  const reconcileExclude = data.runtime.k8s?.reconcileExclude;
  if (reconcileExclude !== undefined && (!Array.isArray(reconcileExclude) || reconcileExclude.some(slug => typeof slug !== 'string' || !slug.trim()))) {
    throw new Error('runtime.k8s.reconcileExclude must be an array of nonempty user slugs');
  }
  quickLineModel(data.model.quickLineModel);
  fallbackDefaults(data.model.fallbackDefaults);
  feishuCatalog(data.model.catalog?.feishu);
  const userCatalog = data.model.userCatalog;
  if (userCatalog !== undefined) {
    if (!userCatalog || Object.getPrototypeOf(userCatalog) !== Object.prototype || Object.entries(userCatalog).some(([slug, added]) => !slug.trim()
      || !added || Object.getPrototypeOf(added) !== Object.prototype
      || Object.entries(added).some(([backend, entries]) => !['codex', 'claude'].includes(backend) || !Array.isArray(entries) || !entries.length))) {
      throw new Error('model.userCatalog must be an object mapping nonempty user slugs to catalogs with nonempty codex or claude arrays');
    }
    for (const slug of Object.keys(userCatalog)) nextModelConfig(data, {}, slug);
  }
  const upgradeKeys = data.bridge.upgradeKeys;
  if (upgradeKeys !== undefined && (!Array.isArray(upgradeKeys) || upgradeKeys.some(entry => !entry || typeof entry.key !== 'string'
    || !/^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)+$/.test(entry.key)
    || (entry.key.startsWith('projects.') && (!/^projects\.((platforms|agent)\.options\.)?[A-Za-z0-9_-]+$/.test(entry.key)
      // Project-level scalar keys (reset_on_idle_mins…) are allowed; the project's name and subtables are not.
      || /^projects\.(name|agent|platforms)$/.test(entry.key)
      // The migrator owns these agent keys; the template cannot override them.
      || /^projects\.agent\.options\.(mode|model|reasoning_effort|append_system_prompt)$/.test(entry.key)))
    || (entry.from !== undefined && (!Array.isArray(entry.from) || entry.from.some(value => !['string', 'number', 'boolean'].includes(typeof value))))))) {
    throw new Error('Invalid bridge.upgradeKeys');
  }
  const market = data.market;
  if (typeof market.autoPublish !== 'boolean') throw new Error('Invalid market.autoPublish');
  if (!['strict', 'relaxed'].includes(market.autoPublishPolicy)) throw new Error('Invalid market.autoPublishPolicy');
  if (!Array.isArray(market.dauUsers) || market.dauUsers.some(value => typeof value !== 'string' || !value.trim())) throw new Error('Invalid market.dauUsers');
  if (!Array.isArray(market.awardsUsers) || market.awardsUsers.some(value => typeof value !== 'string' || !value.trim())) throw new Error('Invalid market.awardsUsers');
  for (const key of ['approvers', 'reservedPrefixes', 'protectedNames', 'preinstalled']) {
    if (!Array.isArray(market[key]) || market[key].some(value => typeof value !== 'string' || !value)) throw new Error(`Invalid market.${key}`);
  }
  if (!Array.isArray(market.trustedDomains) || market.trustedDomains.some(value => typeof value !== 'string' || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/.test(value))) throw new Error('Invalid market.trustedDomains');
  for (const key of ['sharedDirectory', 'containerDirectory']) {
    if (typeof market[key] !== 'string' || !/^\/[a-zA-Z0-9_/-]+$/.test(market[key]) || market[key].split('/').includes('..') || market[key] === '/') throw new Error(`Invalid market.${key}`);
  }
  if (market.preinstalled.some(name => !/^[a-z0-9][a-z0-9-]{0,63}$/.test(name))) throw new Error('Invalid market.preinstalled');
  hubConfig(data.mcpHub);
  data.oauthMcp = oauthMcpConfig(data.oauthMcp);
  data.codexAcp = codexAcpConfig(data.codexAcp);
  const result = { ...data, directory };
  if (environment.WORKPARTNER_ORG_DIR) Object.defineProperty(result, 'organizationFile', {
    value: resolve(directory, 'organization.json'), enumerable: false,
  });
  return result;
}

/** Optional Claude Code models for keys without any model.defaults.claudePrefix model. */
function fallbackDefaults(value) {
  if (value === undefined) return undefined;
  if (!value || Object.getPrototypeOf(value) !== Object.prototype
    || ['claude', 'haiku'].some(name => typeof value[name] !== 'string' || !value[name] || /[\r\n]/.test(value[name]))) {
    throw new Error('model.fallbackDefaults must set claude and haiku model names');
  }
  return { claude: value.claude, haiku: value.haiku };
}

/** Model defaults and optional catalog entries, shared by gateway and image startup; slug appends that user's model.userCatalog entries. */
export function nextModelConfig(data, environment = {}, slug) {
  const selected = environment.WORKPARTNER_MODEL_CONFIG
    ? JSON.parse(environment.WORKPARTNER_MODEL_CONFIG)
    : { defaults: data.model.defaults, catalog: data.model.catalog, quickLineModel: data.model.quickLineModel, fallbackDefaults: data.model.fallbackDefaults };
  const defaults = { ...selected.defaults };
  for (const [field, variable] of Object.entries({ claude: 'ANTHROPIC_MODEL', opus: 'ANTHROPIC_DEFAULT_OPUS_MODEL',
    sonnet: 'ANTHROPIC_DEFAULT_SONNET_MODEL', haiku: 'ANTHROPIC_DEFAULT_HAIKU_MODEL' })) {
    if (environment[variable]) defaults[field] = environment[variable];
  }
  for (const name of ['codex', 'claude', 'opus', 'sonnet', 'haiku', 'effort', 'language', 'claudePrefix']) {
    if (name === 'codex' && (defaults[name] === undefined || defaults[name] === '')) continue;
    if (typeof defaults?.[name] !== 'string' || !defaults[name] || /[\r\n]/.test(defaults[name])) throw new Error(`Invalid model.defaults.${name}`);
  }
  // An injected configuration already carries the user's entries.
  const added = environment.WORKPARTNER_MODEL_CONFIG || slug === undefined ? undefined : data.model.userCatalog?.[slug];
  const catalog = {};
  for (const backend of ['codex', 'claude']) {
    const entries = selected.catalog?.[backend] ?? (defaults[backend] ? [{ default: backend, also: ['default'] }] : []);
    if (!Array.isArray(entries)) throw new Error(`Invalid model.catalog.${backend}`);
    if (backend === 'claude' && !entries.length) throw new Error('Invalid model.catalog.claude');
    catalog[backend] = [...entries, ...(added?.[backend] || [])].filter(entry =>
      !(backend === 'codex' && entry?.default === 'codex' && !defaults.codex)
    ).map(entry => {
      const key = entry.default ? defaults[entry.default] : entry.key;
      const id = entry.id || key;
      if (typeof key !== 'string' || !key || typeof id !== 'string' || !id
        || (entry.fast !== undefined && typeof entry.fast !== 'boolean')
        || (entry.also && (!Array.isArray(entry.also) || entry.also.some(value => typeof value !== 'string')))) throw new Error('Invalid model catalog entry');
      return { id, key, name: entry.name || key.split('/').at(-1), also: entry.also || [], ...(entry.fast === true ? { fast: true } : {}) };
    });
  }
  // An explicit catalog can stand on its own without a legacy Codex default.
  if (!defaults.codex) defaults.codex = catalog.codex[0]?.key || '';
  // An injected list is already this user's; otherwise keep entries open to everyone or listing this user.
  const feishu = feishuCatalog(selected.catalog?.feishu, slug);
  if (feishu?.length) catalog.feishu = feishu;
  const quickModel = quickLineModel(selected.quickLineModel);
  const fallback = fallbackDefaults(selected.fallbackDefaults);
  return { defaults, catalog, ...(quickModel ? { quickLineModel: quickModel } : {}), ...(fallback ? { fallbackDefaults: fallback } : {}) };
}

/** Environment consumed by the next image; credentials remain in the mounted key file. */
export function nextEnvironment(data, environment = {}, user) {
  const model = data.model;
  const slug = typeof user === 'string' ? user : user?.slug;
  const config = nextModelConfig(data, environment, slug);
  const defaults = config.defaults;
  const quickModel = quickLineModel(environment.QUICK_LINE_MODEL !== undefined ? environment.QUICK_LINE_MODEL : config.quickLineModel);
  const base = environment.MODEL_BASE_URL || environment[model.baseEnvironment] || model.nextBaseUrl || model.baseUrl;
  const url = new URL(base);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Invalid MODEL_BASE_URL');
  const targetUser = user ?? environment.PARTNER_USER_SLUG;
  const codexAcpValue = targetUser !== undefined ? codexAcpEnvValue(data, targetUser) : null;
  return {
    WORKPARTNER_MODEL_CONFIG: JSON.stringify(config),
    ...(quickModel ? { QUICK_LINE_MODEL: quickModel } : {}),
    ...(codexAcpValue ? { WP_CODEX_ACP_ENABLED: '1', WP_CODEX_ACP_CONFIG: codexAcpValue } : {}),
    PARTNER_GATEWAY_ORIGIN: data.runtime.gatewayOrigin,
    PARTNER_INTERNAL_ORIGIN: data.runtime.internalOrigin,
    PARTNER_CODEX_MODEL: defaults.codex || '',
    PARTNER_BRIDGE_MODEL: defaults.claude,
    CLAUDE_CODE_SUBAGENT_MODEL: environment.CLAUDE_CODE_SUBAGENT_MODEL || defaults.haiku,
    PARTNER_MEMORY_BYTES: String(data.runtime.nextMemory),
    PARTNER_DEFAULT_EFFORT: defaults.effort,
    MODEL_BASE_URL: base,
    PARTNER_CODEX_PROVIDER: model.codexProvider,
    PARTNER_MODEL_KEY_FILE: environment.PARTNER_MODEL_KEY_FILE || data.runtime.nextModelKeyFile,
    PARTNER_MODEL_KEY_ENV: model.keyEnvironment,
    ANTHROPIC_BASE_URL: environment.ANTHROPIC_BASE_URL || base.replace(/\/v1\/?$/, ''),
    ANTHROPIC_MODEL: environment.ANTHROPIC_MODEL || defaults.claude,
    ANTHROPIC_DEFAULT_OPUS_MODEL: environment.ANTHROPIC_DEFAULT_OPUS_MODEL || defaults.opus,
    ANTHROPIC_DEFAULT_SONNET_MODEL: environment.ANTHROPIC_DEFAULT_SONNET_MODEL || defaults.sonnet,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: environment.ANTHROPIC_DEFAULT_HAIKU_MODEL || defaults.haiku,
    PARTNER_DEFAULT_LANGUAGE: defaults.language,
    PARTNER_CLAUDE_MODEL_PREFIX: defaults.claudePrefix,
    AIONUI_PORT: environment.AIONUI_PORT || String(data.runtime.nextPort),
  };
}

/**
 * Read organization.json from WORKPARTNER_ORG_DIR, otherwise use neutral defaults.
 * @param {NodeJS.ProcessEnv} environment Existing deployment variables; omitted uses process.env.
 * @returns {import('./resolve.mjs').Organization} Effective non-secret values and secret file references.
 */
export function resolveOrganization(environment = process.env) {
  const { directory, organizationFile, ...data } = organizationData(environment);
  const host = hostname(environment.PUBLIC_HOST || data.publicHost, 'PUBLIC_HOST');
  const projectHost = hostname(environment.MEEGLE_HOST || data.projectHost || '', 'MEEGLE_HOST', true);
  const previewHost = hostname(environment.PREVIEW_HOST || data.previewHost || '', 'PREVIEW_HOST', true);
  const legacyHosts = environment.OLD_HOSTS
    ? String(environment.OLD_HOSTS).split(',').map(value => value.trim()).filter(Boolean)
    : data.legacyHosts ?? [];
  if (!Array.isArray(legacyHosts) || legacyHosts.some(value => typeof value !== 'string')) {
    throw new Error('legacyHosts must be an array of hostname strings');
  }
  for (const value of legacyHosts) hostname(value, 'OLD_HOSTS');
  const baseUrl = environment.MODEL_BASE_URL || environment.MODEL_BASE_URL || data.model.baseUrl;
  const modelUrl = new URL(baseUrl);
  // HTTPS proxy support belongs to a later phase; retain the existing transport here.
  if (!['http:', 'https:'].includes(modelUrl.protocol) || modelUrl.username || modelUrl.password) throw new Error('Invalid MODEL_BASE_URL');
  const keyPrefix = environment.MODEL_KEY_PREFIX || environment.MODEL_KEY_PREFIX || data.model.keyPrefix;
  if (!/^[a-zA-Z0-9_-]+$/.test(keyPrefix)) throw new Error('Invalid MODEL_KEY_PREFIX');
  const result = {
    ...data,
    directory,
    server: {
      publicHost: host,
      publicOrigin: `https://${host}`,
      legacyHosts,
      previewHost,
      projectHost,
    },
    identity: { ...data.identity, appId: environment.FEISHU_APP_ID ?? data.identity.appId, pilotChatId: environment.ADMISSION_GROUP_ID ?? environment.ADMISSION_GROUP_ID ?? data.identity.pilotChatId },
    model: { ...data.model, baseUrl, keyPrefix, keyMode: environment.MODEL_KEYS || environment.MODEL_KEYS || data.model.keyMode },
    runtime: {
      ...data.runtime,
      modelContainer: environment.MODEL_CONTAINER ?? data.runtime.modelContainer ?? modelUrl.hostname,
      nextImage: environment.NEXT_IMAGE || data.runtime.nextImage,
      image: environment.PARTNER_IMAGE || data.runtime.image,
      hostData: environment.HOST_PARTNER_DATA || environment.PARTNER_DATA || data.runtime.hostData || '',
      hostSecure: environment.HOST_PARTNER_SECURE || environment.PARTNER_SECURE || data.runtime.hostSecure || '',
      hostConfig: environment.HOST_PARTNER_CONFIG || environment.PARTNER_CONFIG || data.runtime.hostConfig || '',
    },
  };
  if (organizationFile) Object.defineProperty(result, 'organizationFile', { value: organizationFile, enumerable: false });
  return result;
}

/**
 * Resolve only the pre-existing public desktop fields from environment or packaged defaults.
 * @param {NodeJS.ProcessEnv} environment Runtime or build overrides.
 * @param {{ PUBLIC_HOST?: unknown, MEEGLE_HOST?: unknown }} packaged Public packaged fields, used when an override is absent.
 * @returns {{ PUBLIC_HOST: string, MEEGLE_HOST: string }} Validated lowercase desktop package configuration.
 */
export function desktopPublicConfig(environment, packaged = {}) {
  return {
    PUBLIC_HOST: hostname(environment.PUBLIC_HOST ?? packaged.PUBLIC_HOST, 'PUBLIC_HOST').toLowerCase(),
    MEEGLE_HOST: hostname(environment.MEEGLE_HOST ?? packaged.MEEGLE_HOST ?? '', 'MEEGLE_HOST', true).toLowerCase(),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const mode = process.argv[2];
  if (mode === 'build-json') process.stdout.write(JSON.stringify(organizationData()));
  else if (mode === 'next-env') {
    for (const [name, value] of Object.entries(nextEnvironment(organizationData(), process.env))) {
      process.stdout.write(`export ${name}='${String(value).replaceAll("'", "'\\''")}'\n`);
    }
  } else {
    const organization = resolveOrganization();
    if (mode === 'json') process.stdout.write(JSON.stringify(organization));
    else throw new Error('Expected json, build-json, next-env or web-env');
  }
}
