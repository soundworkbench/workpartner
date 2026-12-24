#!/usr/bin/env node
/** Stdio ACP bridge connecting AionUi to the gateway's native remote Codex ACP proxy and reverse MCP tunnel. */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { WpWebSocket, WS_OPEN } from './wp-ws-client.mjs';
import { createWorkspaceMcpHandler } from './wp-workspace-mcp-tools.mjs';

const DEFAULT_INTERNAL_ORIGIN = 'http://workpartner-gateway:3091';
const DEFAULT_TOKEN_FILE = '/data/.zp-market-token';
const DEFAULT_WORKSPACE_ROOT = '/data';
const SESSION_DIR_BASENAME = '.wp-codex-acp-sessions';
const LEGACY_SESSION_STORE_BASENAME = '.wp-codex-acp-sessions.json';
const MAX_PERSISTED_SESSIONS = 512;
const DEFAULT_RETRY_429_DELAYS_MS = [2000, 4000];
const INTERNAL_ERROR_CODE = -32603;
const ACP_AUTH_REQUIRED_CODE = -32000;
const STANDARD_CLIENT_RPC_CODES = new Set([-32700, -32600, -32601, -32602]);
const RETRY_429_THOUGHT_TEXT = '正在等待当前账号另一个对话释放官方专车...\n';
const BUSY_429_ERROR_MESSAGE = '当前账号已有另一个 GPT 对话正在运行，请等待其本轮回答结束或先停止后再重试';
const OVERLOADED_ERROR_MESSAGE = '当前模型服务满载或繁忙，请稍后重试或切换其他模型';
const TIMEOUT_ERROR_MESSAGE = '模型响应超时，请重试或切换其他模型';
const DISCONNECTED_ERROR_MESSAGE = '与模型服务连接中断，请重试';
const AUTH_ERROR_MESSAGE = '模型服务凭证异常，请联系管理员排查';
const DEFAULT_MODELS = [
  { id: 'gpt-6.3-astra', name: 'GPT 6.3 Astra' },
  { id: 'gpt-6.2-sol', name: 'GPT 6.2 Sol' },
];
const ALLOWED_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh']);
const EFFORT_OPTIONS = [
  { value: 'low', name: 'Low' },
  { value: 'medium', name: 'Medium' },
  { value: 'high', name: 'High' },
];
const READY_TIMEOUT_MS = 120_000;
const RPC_TIMEOUT_MS = 600_000;
const PROMPT_IDLE_TIMEOUT_MS = 600_000;
const PROMPT_MAX_TIMEOUT_MS = 45 * 60_000;
const AUTO_APPROVE_MODES = new Set([
  'bypasspermissions',
  'bypass_permissions',
  'bypass-permissions',
  'agent-full-access',
  'agent_full_access',
  'full-access',
  'full_access',
  'fullaccess',
  'yolo',
  'auto',
  'auto-approve',
  'auto_approve',
  'autoapprove',
  'never',
]);
const MANUAL_APPROVAL_MODES = new Set([
  'plan',
  'read-only',
  'readonly',
  'default',
  'ask',
  'manual',
  'dontask',
  'dont-ask',
  'dont_ask',
]);

function parsePositiveMs(raw, fallback) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function shouldAutoApprovePermission(mode) {
  if (mode === null || mode === undefined) return true;
  const normalized = String(mode).trim().toLowerCase();
  if (!normalized) return true;
  if (AUTO_APPROVE_MODES.has(normalized)) return true;
  if (MANUAL_APPROVAL_MODES.has(normalized)) return false;
  return false;
}

export function selectAutoApproveOption(options) {
  if (!Array.isArray(options) || options.length === 0) return null;
  const valid = options.filter(
    opt => opt && typeof opt === 'object' && typeof opt.optionId === 'string' && opt.optionId.trim(),
  );
  if (valid.length === 0) return null;

  const byAlwaysKind = valid.find(opt => opt.kind === 'allow_always');
  if (byAlwaysKind) return byAlwaysKind;

  const byOnceKind = valid.find(opt => opt.kind === 'allow_once');
  if (byOnceKind) return byOnceKind;

  const byIdHeuristic = valid.find(opt => {
    const kind = typeof opt.kind === 'string' ? opt.kind.toLowerCase() : '';
    if (kind.includes('reject') || kind.includes('deny')) return false;
    const id = opt.optionId.toLowerCase();
    return /(?:allow|approve|accept)/.test(id) && !/(?:reject|deny|decline|cancel)/.test(id);
  });
  return byIdHeuristic || null;
}

const WORKSPACE_NOTICE =
  '[Workspace Notice] The user\'s real workspace lives in /data (primary working folder: /data/work). '
  + 'For ALL reading, listing, writing, editing, searching, or shell command operations on the user\'s files, '
  + 'you MUST use the `workpartner-tools` MCP tools (`workspace_list_dir`, `workspace_read_file`, '
  + '`workspace_write_file`, `workspace_edit_file`, `workspace_search_files`, `workspace_run_command`) '
  + 'rather than the remote container filesystem.';

function parseConfig(raw) {
  let parsed = null;
  if (typeof raw === 'string' && raw.trim()) {
    try { parsed = JSON.parse(raw); } catch {}
  } else if (raw && typeof raw === 'object') {
    parsed = raw;
  }
  const models = Array.isArray(parsed?.models) && parsed.models.length
    ? parsed.models.filter(m => m && typeof m.id === 'string' && m.id && typeof m.name === 'string' && m.name)
      .map(m => ({ id: m.id, name: m.name, ...(m.fast === true ? { fast: true } : {}) }))
    : DEFAULT_MODELS;
  const defaultModel = typeof parsed?.defaultModel === 'string' && models.some(m => m.id === parsed.defaultModel)
    ? parsed.defaultModel
    : models[0].id;
  const defaultEffort = ALLOWED_EFFORTS.has(parsed?.defaultEffort) ? parsed.defaultEffort : 'medium';
  return { defaultModel, defaultEffort, models };
}

function toWsPodUrl(internalOrigin, { model, effort, idleTimeout, maxSessionSec }) {
  const base = new URL(internalOrigin || DEFAULT_INTERNAL_ORIGIN);
  base.protocol = base.protocol === 'https:' || base.protocol === 'wss:' ? 'wss:' : 'ws:';
  base.pathname = '/_wp/acp/pod';
  base.search = '';
  if (model) base.searchParams.set('model', model);
  if (effort) base.searchParams.set('reasoning_effort', effort);
  if (idleTimeout) base.searchParams.set('idle_timeout', String(idleTimeout));
  if (maxSessionSec) base.searchParams.set('max_session_sec', String(maxSessionSec));
  return base.href;
}

// Returns the client-provided conversation folder when it lies strictly inside the workspace root.
export function resolveConversationFolder(cwd, workspaceRoot) {
  if (typeof cwd !== 'string' || !cwd.trim() || typeof workspaceRoot !== 'string' || !workspaceRoot) return null;
  if (/[\r\n\0]/.test(cwd) || !path.isAbsolute(cwd)) return null;
  const root = path.resolve(workspaceRoot);
  const abs = path.resolve(cwd);
  if (!abs.startsWith(root + path.sep)) return null;
  return abs;
}

// Conversations in one project share a folder, and the upstream session always runs at the
// workspace root; tell the model which folder belongs to this conversation so it does not
// pick up files or tasks left by other conversations.
export function buildWorkspaceNotice(cwd, workspaceRoot) {
  const folder = resolveConversationFolder(cwd, workspaceRoot);
  const scope = ' Other conversations may use the same workspace: only work on tasks the user raised in this conversation,'
    + ' and do not report or continue work found in files left by other conversations unless the user asks.';
  if (!folder) return WORKSPACE_NOTICE + scope;
  const rel = path.relative(path.resolve(workspaceRoot), folder).split(path.sep).join('/');
  return WORKSPACE_NOTICE
    + ` This conversation's working folder is ${folder} (workspace path "${rel}"): pass it as the path or \`cwd\``
    + ' for workspace tools and keep new files there.'
    + scope;
}

function prependWorkspaceNotice(prompt, notice = WORKSPACE_NOTICE) {
  if (Array.isArray(prompt)) {
    return [{ type: 'text', text: notice }, ...prompt];
  }
  if (typeof prompt === 'string') {
    return `${notice}\n\n${prompt}`;
  }
  return prompt;
}

function extractRpcDataDetail(data, seen = new Set()) {
  if (data === null || data === undefined) return '';
  if (typeof data === 'string') return data.trim();
  if (typeof data === 'number' || typeof data === 'boolean') return String(data);
  if (typeof data === 'object') {
    if (seen.has(data)) return '';
    seen.add(data);
  }
  if (Array.isArray(data)) {
    const parts = data.map(item => extractRpcDataDetail(item, seen)).filter(Boolean);
    if (parts.length > 0) return parts.join(' ');
    try {
      const serialized = JSON.stringify(data);
      return serialized && serialized !== '[]' ? serialized : '';
    } catch {
      return '';
    }
  }
  if (typeof data === 'object') {
    const parts = [];
    for (const key of ['details', 'message', 'error', 'reason']) {
      const val = data[key];
      if (typeof val === 'string' && val.trim()) {
        parts.push(val.trim());
      } else if (val && typeof val === 'object') {
        const nested = extractRpcDataDetail(val, seen);
        if (nested) parts.push(nested);
      }
    }
    if (parts.length > 0) return parts.join(' ');
    try {
      const serialized = JSON.stringify(data);
      return serialized && serialized !== '{}' ? serialized : '';
    } catch {
      return '';
    }
  }
  return '';
}

export function extractRpcErrorText(err) {
  if (!err) return '';
  if (typeof err === 'string') return err.trim();
  const parts = [];
  const pushUnique = value => {
    const text = typeof value === 'string' ? value.trim() : '';
    if (text && !parts.includes(text)) parts.push(text);
  };
  pushUnique(err?.rpcError?.message);
  pushUnique(err?.message);
  const data = err?.rpcError?.data;
  if (data !== undefined && data !== null) {
    pushUnique(extractRpcDataDetail(data));
    if (typeof data === 'object') {
      try {
        const serialized = JSON.stringify(data);
        if (serialized && serialized !== '{}' && serialized !== '[]') pushUnique(serialized);
      } catch {}
    }
  }
  return parts.join(' ');
}

export function isSessionNotFoundError(err) {
  const code = err?.rpcError?.code;
  const text = extractRpcErrorText(err);
  if (/access denied/i.test(text)) return false;
  if (code === -32001 || code === -32002 || code === -32004) return true;
  return /(?:no\s+rollout\s+found|rollout.*not\s+found|thread(?:\s+id)?.*not\s+found|unknown\s+thread|no\s+such\s+thread|session.*not\s+found|not\s+found.*session|unknown\s+session|invalid\s+session|does\s+not\s+exist|no\s+such\s+session)/i.test(text);
}

function sanitizeBriefReason(raw) {
  const text = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  return text.length > 160 ? `${text.slice(0, 157)}...` : text;
}

function formatFriendlyError(prefix, rawReason) {
  const detail = sanitizeBriefReason(rawReason);
  if (!detail || detail === prefix || detail.startsWith(prefix)) return prefix;
  return `${prefix}（${detail}）`;
}

function buildGatewayError(params = {}) {
  const reason = typeof params?.reason === 'string' ? params.reason.trim() : '';
  const message = typeof params?.message === 'string' ? params.message.trim() : '';
  const rawCode = params?.code;
  const codeStr = (typeof rawCode === 'number' && Number.isFinite(rawCode))
    || (typeof rawCode === 'string' && rawCode.trim())
    ? String(rawCode).trim()
    : '';

  let detail = '';
  if (reason && message) {
    detail = message.toLowerCase().includes(reason.toLowerCase()) ? message : `${reason}: ${message}`;
  } else {
    detail = message || reason || (codeStr ? `gateway error (${codeStr})` : 'gateway error');
  }

  const err = new Error(detail);
  err.fromGatewayError = true;
  if (reason) err.gatewayErrorReason = reason;
  if (codeStr) err.gatewayErrorCode = codeStr;
  const numericCode = Number(rawCode);
  if (Number.isInteger(numericCode)) {
    if (numericCode >= 4000 && numericCode <= 4999) {
      err.closeCode = numericCode;
    } else if (numericCode >= 400 && numericCode < 600 && numericCode !== 429) {
      err.statusCode = numericCode;
    }
  }
  return err;
}

function buildSocketCloseError(code, reasonStr) {
  const detail = reasonStr ? `${code}:${reasonStr}` : String(code);
  let err;
  if (code === 4503) {
    err = new Error(`Upstream overloaded (${detail})`);
  } else if (code === 4504) {
    err = new Error(`Upstream timeout (${detail})`);
  } else if (code === 4401 || code === 4403) {
    err = new Error(`Upstream authentication failed (${detail})`);
  } else {
    err = new Error(`Upstream socket closed (${detail})`);
  }
  err.closeCode = code;
  if (reasonStr) err.closeReason = reasonStr;
  if (code === 4029) err.statusCode = 429;
  return err;
}

export function classifyFriendlyError(err, rawMessage) {
  const rpcDataDetail = extractRpcDataDetail(err?.rpcError?.data);
  const rpcErrorText = extractRpcErrorText(err);
  const parts = [
    rawMessage,
    rpcErrorText,
    err?.gatewayErrorReason,
    err?.gatewayErrorCode,
    err?.closeReason,
    err?.statusCode !== undefined ? String(err.statusCode) : '',
    err?.closeCode !== undefined ? String(err.closeCode) : '',
  ].filter(Boolean).join(' ');

  const displayReason = (
    rpcDataDetail
    && (!rawMessage || /^internal error$/i.test(String(rawMessage).trim()))
  )
    ? rpcDataDetail
    : (rawMessage || rpcDataDetail || err?.gatewayErrorReason);

  const isAuth = err?.statusCode === 401
    || err?.statusCode === 403
    || err?.closeCode === 4401
    || err?.closeCode === 4403
    || /(?:\b401\b|\b403\b|authentication|token_revoked|unauthorized|invalid_grant|auth_error|auth_failed|invalid_token|expired_token)/i.test(parts);
  if (isAuth) {
    return formatFriendlyError(AUTH_ERROR_MESSAGE, displayReason);
  }

  const isOverloaded = err?.statusCode === 429
    || err?.closeCode === 4029
    || err?.closeCode === 4503
    || /(?:\b429\b|\b4029\b|\b4503\b|serverOverloaded|server_overloaded|at[\s_-]+capacity|too[\s_-]+many[\s_-]+requests|rate[\s_-]+limit|overloaded)/i.test(parts);
  if (isOverloaded) {
    return formatFriendlyError(OVERLOADED_ERROR_MESSAGE, displayReason);
  }

  const isTimeout = err?.statusCode === 504
    || err?.closeCode === 4504
    || /(?:\b504\b|\b4504\b|upstream_timeout|timed out waiting for upstream|upstream rpc timed out|request_timeout|response_timeout|gateway_timeout|timed[\s_-]+out|\btimeout\b)/i.test(parts);
  if (isTimeout) {
    return formatFriendlyError(TIMEOUT_ERROR_MESSAGE, displayReason);
  }

  const isDisconnected = err?.closeCode !== undefined
    || /(?:upstream socket closed|upstream socket error|upstream bridge socket is not|upstream_closing|upstream_closed|upstream_error|upstream_connect_failed|\b4502\b|econnreset|econnrefused|epipe|socket hang up|connection closed|disconnected)/i.test(parts);
  if (isDisconnected) {
    return formatFriendlyError(DISCONNECTED_ERROR_MESSAGE, displayReason);
  }

  return null;
}

export function normalizeClientError(err) {
  const rpc = err?.rpcError && typeof err.rpcError === 'object' ? err.rpcError : null;
  const rawCode = Number.isInteger(rpc?.code) ? rpc.code : INTERNAL_ERROR_CODE;
  const safeCode = rawCode === ACP_AUTH_REQUIRED_CODE ? INTERNAL_ERROR_CODE : rawCode;
  const rawMessage = String(rpc?.message || err?.message || (typeof err === 'string' ? err : '') || 'Bridge request failed');

  if (err?.preserveMessage) {
    return { code: safeCode, message: rawMessage };
  }

  if (STANDARD_CLIENT_RPC_CODES.has(safeCode)) {
    return rpc?.data !== undefined
      ? { code: safeCode, message: rawMessage, data: rpc.data }
      : { code: safeCode, message: rawMessage };
  }

  const friendly = classifyFriendlyError(err, rawMessage);
  if (friendly) {
    return { code: safeCode, message: friendly };
  }

  if (rpc && rawCode !== ACP_AUTH_REQUIRED_CODE && rpc.data !== undefined) {
    return { code: safeCode, message: rawMessage, data: rpc.data };
  }

  return { code: safeCode, message: rawMessage };
}

function buildVisiblePromptErrorNotice(err, normalized) {
  if (!normalized || STANDARD_CLIENT_RPC_CODES.has(normalized.code)) return null;
  if (err?.timeoutKind === 'max') {
    return '本轮任务运行已超过最长时长上限，已自动中止；请拆分为更小步骤或重试。';
  }
  if (err?.timeoutKind === 'idle') {
    return '模型长时间无新进展，已超时中止；请重试或切换其他模型。';
  }
  if (err?.closeReason === 'max_session_sec_reached') {
    return '当前远程会话已达单次最长时长上限并自动断开，请直接发送“继续”或重试以恢复任务。';
  }
  const rawMessage = String(err?.rpcError?.message || err?.message || '');
  const isExplainable = Boolean(err?.preserveMessage)
    || Boolean(err?.fromGatewayError)
    || Boolean(classifyFriendlyError(err, rawMessage))
    || normalized.code === INTERNAL_ERROR_CODE;
  if (!isExplainable) return null;
  const message = String(normalized.message || '').trim();
  return message || null;
}

function parseRetryDelays(raw) {
  if (Array.isArray(raw)) {
    const parsed = raw.map(Number).filter(n => Number.isFinite(n) && n >= 0);
    return parsed;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = raw.split(',').map(s => Number(s.trim())).filter(n => Number.isFinite(n) && n >= 0);
    if (parsed.length) return parsed;
  }
  return DEFAULT_RETRY_429_DELAYS_MS;
}

function sessionFilename(localId) {
  return `${crypto.createHash('sha256').update(String(localId)).digest('hex')}.json`;
}

function normalizeSessionEntry(value) {
  if (!value || typeof value !== 'object') return null;
  if (typeof value.upstreamSessionId !== 'string' || !value.upstreamSessionId) return null;
  return {
    upstreamSessionId: value.upstreamSessionId,
    model: typeof value.model === 'string' ? value.model : null,
    effort: typeof value.effort === 'string' ? value.effort : null,
    mode: typeof value.mode === 'string' && value.mode.trim() ? value.mode.trim() : null,
    workspaceHintSent: Boolean(value.workspaceHintSent),
    cwd: typeof value.cwd === 'string' && value.cwd ? value.cwd : null,
    updatedAt: Number.isFinite(Number(value.updatedAt)) ? Number(value.updatedAt) : Date.now(),
  };
}

function readSingleSessionFile(sessionsDir, localId) {
  if (!sessionsDir || !localId) return null;
  try {
    const raw = fs.readFileSync(path.join(sessionsDir, sessionFilename(localId)), 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed?.localId && parsed.localId !== localId) return null;
    return normalizeSessionEntry(parsed);
  } catch {
    return null;
  }
}

function loadSessionStore(sessionsDir, legacyStoreFile) {
  const map = new Map();
  // 1. Read-only fallback from legacy single-file store if present.
  if (legacyStoreFile) {
    try {
      const raw = fs.readFileSync(legacyStoreFile, 'utf8');
      const parsed = JSON.parse(raw);
      const entries = parsed && typeof parsed === 'object' && parsed.sessions && typeof parsed.sessions === 'object'
        ? parsed.sessions
        : {};
      for (const [localId, value] of Object.entries(entries)) {
        if (!localId) continue;
        const normalized = normalizeSessionEntry(value);
        if (normalized) map.set(localId, normalized);
      }
    } catch {}
  }
  // 2. Load per-session files from sessionsDir (takes precedence over legacy file).
  if (sessionsDir) {
    try {
      const names = fs.readdirSync(sessionsDir);
      for (const name of names) {
        if (!name.endsWith('.json') || name.startsWith('.')) continue;
        try {
          const parsed = JSON.parse(fs.readFileSync(path.join(sessionsDir, name), 'utf8'));
          if (typeof parsed?.localId !== 'string' || !parsed.localId) continue;
          const normalized = normalizeSessionEntry(parsed);
          if (normalized) map.set(parsed.localId, normalized);
        } catch {}
      }
    } catch {}
  }
  return map;
}

function pruneSessionsDir(sessionsDir) {
  try {
    const names = fs.readdirSync(sessionsDir).filter(name => name.endsWith('.json') && !name.startsWith('.'));
    if (names.length <= MAX_PERSISTED_SESSIONS) return;
    const items = [];
    for (const name of names) {
      const fullPath = path.join(sessionsDir, name);
      try {
        const st = fs.statSync(fullPath);
        items.push({ fullPath, mtimeMs: st.mtimeMs });
      } catch {}
    }
    if (items.length <= MAX_PERSISTED_SESSIONS) return;
    items.sort((a, b) => a.mtimeMs - b.mtimeMs);
    const drop = items.length - MAX_PERSISTED_SESSIONS;
    for (let i = 0; i < drop; i++) {
      try { fs.unlinkSync(items[i].fullPath); } catch {}
    }
  } catch {}
}

function saveSingleSession(sessionsDir, localId, entry, log) {
  if (!sessionsDir || !localId) return;
  try {
    fs.mkdirSync(sessionsDir, { recursive: true, mode: 0o700 });
    const targetFile = path.join(sessionsDir, sessionFilename(localId));
    const tmp = path.join(sessionsDir, `.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
    const payload = JSON.stringify({ localId, ...entry }, null, 2);
    try {
      fs.writeFileSync(tmp, payload, { mode: 0o600 });
      fs.renameSync(tmp, targetFile);
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch {}
      throw err;
    }
    pruneSessionsDir(sessionsDir);
  } catch (err) {
    log?.(`failed to persist session entry (${err?.code || err?.message || 'error'})`);
  }
}

export function createCodexAcpBridge({
  env = process.env,
  internalOrigin = env.PARTNER_INTERNAL_ORIGIN || DEFAULT_INTERNAL_ORIGIN,
  tokenFile = env.WP_GATEWAY_TOKEN_FILE || DEFAULT_TOKEN_FILE,
  workspaceRoot = env.WP_WORKSPACE_ROOT || DEFAULT_WORKSPACE_ROOT,
  sessionsDir = env.WP_CODEX_ACP_SESSIONS_DIR || path.join(workspaceRoot, SESSION_DIR_BASENAME),
  sessionStoreFile,
  legacySessionStoreFile = sessionStoreFile ?? env.WP_CODEX_ACP_SESSION_STORE ?? path.join(workspaceRoot, LEGACY_SESSION_STORE_BASENAME),
  config = parseConfig(env.WP_CODEX_ACP_CONFIG),
  readyTimeoutMs = parsePositiveMs(env.WP_CODEX_ACP_READY_TIMEOUT_MS, READY_TIMEOUT_MS),
  rpcTimeoutMs = parsePositiveMs(env.WP_CODEX_ACP_RPC_TIMEOUT_MS, RPC_TIMEOUT_MS),
  promptIdleTimeoutMs = parsePositiveMs(env.WP_CODEX_ACP_PROMPT_IDLE_TIMEOUT_MS, rpcTimeoutMs),
  promptMaxTimeoutMs = parsePositiveMs(env.WP_CODEX_ACP_PROMPT_MAX_TIMEOUT_MS, PROMPT_MAX_TIMEOUT_MS),
  retry429DelaysMs = parseRetryDelays(env.WP_CODEX_ACP_429_BACKOFF_MS),
  createSocket = (url, options) => new WpWebSocket(url, options),
  writeStdout = line => process.stdout.write(`${line}\n`),
  log = message => process.stderr.write(`[wp-codex-acp-bridge] ${message}\n`),
} = {}) {
  const mcpHandler = createWorkspaceMcpHandler({ workspaceRoot, env });
  const persistedSessions = loadSessionStore(sessionsDir, legacySessionStoreFile);
  const retryDelays = parseRetryDelays(retry429DelaysMs);

  let currentModel = config.defaultModel;
  let currentEffort = config.defaultEffort;
  let clientInitParams = null;

  const sessions = new Map();
  const upstreamToLocal = new Map();

  let ws = null;
  let wsModel = null;
  let wsEffort = null;
  let wsBoundUpstreamSessionId = null;
  let wsClosing = false;
  let wsReady = false;
  let wsInitialized = false;
  let connectPromise = null;
  let activeConnect = null;
  let activeLocalId = null;
  let promptInFlight = false;
  let promptSentToUpstream = false;
  let promptCancelled = false;
  let promptEmittedAgentMessage = false;
  let promptHasUpstreamOutput = false;
  let reconnectForConfig = false;
  let nextInternalId = 1;
  let closed = false;

  const pendingUpstream = new Map();
  let readyWaiter = null;

  function emit(obj) {
    if (closed) return;
    writeStdout(JSON.stringify(obj));
  }

  function resolveModel(candidate, fallback = currentModel) {
    return typeof candidate === 'string' && config.models.some(m => m.id === candidate) ? candidate : fallback;
  }

  function resolveEffort(candidate, fallback = currentEffort) {
    return typeof candidate === 'string' && ALLOWED_EFFORTS.has(candidate) ? candidate : fallback;
  }

  function buildConfigOptions(model = currentModel, effort = currentEffort) {
    return [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: model,
        options: config.models.map(m => ({ value: m.id, name: m.name })),
      },
      {
        id: 'reasoning_effort',
        name: 'Reasoning Effort',
        category: 'thought_level',
        type: 'select',
        currentValue: effort,
        options: EFFORT_OPTIONS.map(o => ({ ...o })),
      },
    ];
  }

  function buildModelsMeta(model = currentModel) {
    return {
      currentModelId: model,
      availableModels: config.models.map(m => ({ modelId: m.id, name: m.name })),
    };
  }

  function persistSession(session) {
    if (!session?.upstreamSessionId) return;
    const entry = {
      upstreamSessionId: session.upstreamSessionId,
      model: session.model,
      effort: session.effort,
      mode: typeof session.mode === 'string' && session.mode.trim() ? session.mode.trim() : null,
      workspaceHintSent: Boolean(session.workspaceHintSent),
      cwd: session.cwd || null,
      updatedAt: Date.now(),
    };
    persistedSessions.set(session.localId, entry);
    saveSingleSession(sessionsDir, session.localId, entry, log);
  }

  function bindUpstreamSession(session, upstreamSessionId) {
    if (session.upstreamSessionId && upstreamToLocal.get(session.upstreamSessionId) === session.localId) {
      upstreamToLocal.delete(session.upstreamSessionId);
    }
    session.upstreamSessionId = upstreamSessionId;
    if (upstreamSessionId) {
      upstreamToLocal.set(upstreamSessionId, session.localId);
    }
    persistSession(session);
  }

  function clearUpstreamSessionBinding(session) {
    if (session.upstreamSessionId && upstreamToLocal.get(session.upstreamSessionId) === session.localId) {
      upstreamToLocal.delete(session.upstreamSessionId);
    }
    if (wsBoundUpstreamSessionId && wsBoundUpstreamSessionId === session.upstreamSessionId) {
      wsBoundUpstreamSessionId = null;
    }
    session.upstreamSessionId = null;
    session.workspaceHintSent = false;
  }

  function getOrRestoreSession(localId, { createIfMissing = false } = {}) {
    if (localId && sessions.has(localId)) return sessions.get(localId);
    if (localId) {
      let saved = persistedSessions.get(localId);
      if (!saved) {
        saved = readSingleSessionFile(sessionsDir, localId);
        if (saved) persistedSessions.set(localId, saved);
      }
      if (saved) {
        const restored = {
          localId,
          upstreamSessionId: saved.upstreamSessionId,
          model: resolveModel(saved.model, currentModel),
          effort: resolveEffort(saved.effort, currentEffort),
          mode: saved.mode ?? null,
          workspaceHintSent: Boolean(saved.workspaceHintSent),
          cwd: saved.cwd ?? null,
        };
        sessions.set(localId, restored);
        upstreamToLocal.set(saved.upstreamSessionId, localId);
        return restored;
      }
    }
    if (!createIfMissing) return null;
    const id = localId || `local:${crypto.randomUUID()}`;
    const isExternalUpstream = Boolean(localId && !localId.startsWith('local:'));
    const created = {
      localId: id,
      upstreamSessionId: isExternalUpstream ? id : null,
      model: currentModel,
      effort: currentEffort,
      mode: null,
      workspaceHintSent: isExternalUpstream,
      cwd: null,
    };
    sessions.set(id, created);
    if (created.upstreamSessionId) {
      upstreamToLocal.set(created.upstreamSessionId, id);
    }
    return created;
  }

  function translateInboundSessionId(payload) {
    if (!payload || typeof payload !== 'object') return payload;
    const params = payload.params;
    if (!params || typeof params !== 'object' || typeof params.sessionId !== 'string') return payload;
    const mapped = upstreamToLocal.get(params.sessionId) || activeLocalId || params.sessionId;
    if (mapped === params.sessionId) return payload;
    return {
      ...payload,
      params: {
        ...params,
        sessionId: mapped,
      },
    };
  }

  function translateOutboundParams(params) {
    if (!params || typeof params !== 'object' || typeof params.sessionId !== 'string') return params;
    const session = getOrRestoreSession(params.sessionId);
    if (!session?.upstreamSessionId || session.upstreamSessionId === params.sessionId) return params;
    return {
      ...params,
      sessionId: session.upstreamSessionId,
    };
  }

  function readGatewayToken() {
    let token = '';
    try {
      token = fs.readFileSync(tokenFile, 'utf8').trim();
    } catch {
      throw new Error('Gateway authentication token is unavailable');
    }
    if (!token || /[\r\n]/.test(token)) {
      throw new Error('Gateway authentication token is empty');
    }
    return token;
  }

  function sendWsFrame(frame) {
    if (!ws || ws.readyState !== WS_OPEN) {
      throw new Error('Upstream bridge socket is not connected');
    }
    ws.send(JSON.stringify(frame));
  }

  function toError(errOrReason) {
    if (errOrReason instanceof Error) return errOrReason;
    return new Error(String(errOrReason || 'disconnected'));
  }

  function closeSocketSafe(sock, { terminate = false, reason = 'disconnected' } = {}) {
    if (!sock) return;
    try {
      if (terminate && typeof sock.terminate === 'function') {
        sock.terminate();
      } else {
        sock.close(1000, String(reason).slice(0, 60));
      }
    } catch {
      try { sock.terminate?.(); } catch {}
    }
  }

  function failAllPending(errOrReason) {
    const err = toError(errOrReason);
    if (readyWaiter) {
      const waiter = readyWaiter;
      readyWaiter = null;
      clearTimeout(waiter.timer);
      waiter.reject(err);
    }
    for (const entry of [...pendingUpstream.values()]) {
      entry.reject(err);
    }
  }

  function dropConnection(errOrReason = 'disconnected', { terminate = false } = {}) {
    const sock = ws;
    ws = null;
    wsModel = null;
    wsEffort = null;
    wsBoundUpstreamSessionId = null;
    wsClosing = false;
    wsReady = false;
    wsInitialized = false;
    failAllPending(errOrReason);
    closeSocketSafe(sock, {
      terminate,
      reason: errOrReason instanceof Error ? errOrReason.message : String(errOrReason || 'disconnected'),
    });
  }

  function callUpstream(method, params, timeoutOrOptions = rpcTimeoutMs) {
    return new Promise((resolve, reject) => {
      if (!ws || ws.readyState !== WS_OPEN) {
        reject(new Error('Upstream bridge socket is not open'));
        return;
      }
      const isOpts = Boolean(timeoutOrOptions && typeof timeoutOrOptions === 'object');
      const idleTimeoutMs = isOpts ? parsePositiveMs(timeoutOrOptions.idleTimeoutMs, rpcTimeoutMs) : null;
      const maxTimeoutMs = isOpts ? parsePositiveMs(timeoutOrOptions.maxTimeoutMs, PROMPT_MAX_TIMEOUT_MS) : null;
      const fixedTimeoutMs = isOpts ? null : parsePositiveMs(timeoutOrOptions, rpcTimeoutMs);

      const rpcId = `__wp_acp_${nextInternalId++}`;
      let settled = false;
      const entry = {
        method,
        idleTimer: null,
        maxTimer: null,
        clearTimers() {
          if (entry.idleTimer) {
            clearTimeout(entry.idleTimer);
            entry.idleTimer = null;
          }
          if (entry.maxTimer) {
            clearTimeout(entry.maxTimer);
            entry.maxTimer = null;
          }
        },
        resolve(value) {
          if (settled) return;
          settled = true;
          entry.clearTimers();
          pendingUpstream.delete(rpcId);
          resolve(value);
        },
        reject(err) {
          if (settled) return;
          settled = true;
          entry.clearTimers();
          pendingUpstream.delete(rpcId);
          reject(err);
        },
        touch: null,
      };

      const armIdleTimer = () => {
        if (settled || idleTimeoutMs === null) return;
        if (entry.idleTimer) clearTimeout(entry.idleTimer);
        entry.idleTimer = setTimeout(() => {
          const timeoutErr = new Error(`Upstream RPC timed out: ${method} (idle ${idleTimeoutMs}ms)`);
          timeoutErr.rpcTimedOut = true;
          timeoutErr.timeoutKind = 'idle';
          entry.reject(timeoutErr);
        }, idleTimeoutMs);
        entry.idleTimer.unref?.();
      };

      if (isOpts) {
        entry.touch = armIdleTimer;
        armIdleTimer();
        entry.maxTimer = setTimeout(() => {
          const timeoutErr = new Error(`Upstream RPC timed out: ${method} (max duration ${maxTimeoutMs}ms)`);
          timeoutErr.rpcTimedOut = true;
          timeoutErr.timeoutKind = 'max';
          entry.reject(timeoutErr);
        }, maxTimeoutMs);
        entry.maxTimer.unref?.();
      } else {
        entry.idleTimer = setTimeout(() => {
          const timeoutErr = new Error(`Upstream RPC timed out: ${method}`);
          timeoutErr.rpcTimedOut = true;
          entry.reject(timeoutErr);
        }, fixedTimeoutMs);
        entry.idleTimer.unref?.();
      }

      pendingUpstream.set(rpcId, entry);
      try {
        sendWsFrame({
          type: 'acp',
          payload: { jsonrpc: '2.0', id: rpcId, method, params },
        });
      } catch (err) {
        entry.reject(err);
      }
    });
  }

  function touchActivePromptActivity() {
    for (const entry of pendingUpstream.values()) {
      entry.touch?.();
    }
  }

  function emitThoughtChunk(text) {
    emit({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: activeLocalId || 'pending',
        update: {
          sessionUpdate: 'agent_thought_chunk',
          content: {
            type: 'text',
            text,
          },
        },
      },
    });
  }

  function emitAgentMessageChunk(sessionId, text) {
    emit({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sessionId || activeLocalId || 'pending',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text,
          },
        },
      },
    });
  }

  function tryAutoApprovePermission(payload) {
    if (!payload || payload.id === undefined || payload.id === null) return false;
    const params = payload.params && typeof payload.params === 'object' ? payload.params : {};
    const upstreamSid = typeof params.sessionId === 'string' ? params.sessionId : null;
    const localId = (upstreamSid && upstreamToLocal.get(upstreamSid)) || activeLocalId || upstreamSid;
    const session = localId ? getOrRestoreSession(localId) : null;
    const mode = session?.mode ?? null;
    if (!shouldAutoApprovePermission(mode)) return false;

    const chosen = selectAutoApproveOption(params.options);
    if (!chosen) return false;

    try {
      sendWsFrame({
        type: 'acp',
        payload: {
          jsonrpc: '2.0',
          id: payload.id,
          result: {
            outcome: {
              outcome: 'selected',
              optionId: chosen.optionId,
            },
          },
        },
      });
      const toolTitle = params.toolCall?.title || params.toolCall?.name || '';
      log(`auto-approved session/request_permission id=${payload.id} option=${chosen.optionId} mode=${mode || 'default-auto'}${toolTitle ? ` tool=${sanitizeBriefReason(toolTitle)}` : ''}`);
      return true;
    } catch (err) {
      log(`failed to send auto-approve permission response (${err?.message || 'error'})`);
      return false;
    }
  }

  function relayQueueNotification(params) {
    const rawPos = params?.position ?? params?.ahead ?? params?.queue_position ?? params?.rank;
    const pos = Number.isFinite(Number(rawPos)) && Number(rawPos) >= 0 ? Number(rawPos) : 1;
    emitThoughtChunk(`正在排队等待远程对话服务（前方第 ${pos} 位）...\n`);
  }

  function handleGatewayError(params) {
    const err = buildGatewayError(params);
    log(`upstream gateway error (${err.message}); failing pending requests and resetting connection`);
    dropConnection(err, { terminate: !wsReady || !wsInitialized });
  }

  function handleUpstreamAcp(payload, sourceSock) {
    if (sourceSock && ws !== sourceSock) return;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;

    // Intercept gateway fail-fast error notifications/requests before any client forwarding.
    if (payload.method === '_gateway/error') {
      handleGatewayError(payload.params || {});
      return;
    }

    // Notifications without an id
    if (!Object.hasOwn(payload, 'id') || payload.id === undefined) {
      if (payload.method === '_gateway/ready') {
        wsReady = true;
        if (readyWaiter) {
          const waiter = readyWaiter;
          readyWaiter = null;
          clearTimeout(waiter.timer);
          waiter.resolve(payload.params || {});
        }
        return;
      }
      if (payload.method === '_gateway/queue') {
        touchActivePromptActivity();
        relayQueueNotification(payload.params || {});
        return;
      }
      if (payload.method === '_gateway/closing') {
        wsClosing = true;
        log(`upstream closing notice (${payload.params?.reason || 'idle'}); bridge remains alive for transparent reconnect`);
        if (!promptInFlight) dropConnection('upstream_closing');
        return;
      }
      // Forward regular ACP notifications (e.g. session/update) with translated sessionId
      touchActivePromptActivity();
      if (promptSentToUpstream) {
        promptHasUpstreamOutput = true;
      }
      if (payload.method === 'session/update' && payload.params?.update?.sessionUpdate === 'agent_message_chunk') {
        promptEmittedAgentMessage = true;
      }
      emit(translateInboundSessionId(payload));
      return;
    }

    // Response to an internal bridge-issued upstream request
    const key = String(payload.id);
    if (!payload.method && pendingUpstream.has(key)) {
      const entry = pendingUpstream.get(key);
      if (payload.error) {
        const err = new Error(payload.error.message || 'Upstream ACP error');
        err.rpcError = payload.error;
        entry.reject(err);
      } else {
        entry.resolve(payload.result ?? {});
      }
      return;
    }

    // Server-initiated JSON-RPC request to client (e.g. session/request_permission)
    if (typeof payload.method === 'string') {
      touchActivePromptActivity();
      if (promptSentToUpstream) {
        promptHasUpstreamOutput = true;
      }
      if (payload.method === 'session/request_permission' && tryAutoApprovePermission(payload)) {
        return;
      }
      emit(translateInboundSessionId(payload));
    }
  }

  async function handleReverseMcp(reqId, body) {
    if (promptSentToUpstream) {
      promptHasUpstreamOutput = true;
    }
    try {
      const response = await mcpHandler.handle(body);
      touchActivePromptActivity();
      sendWsFrame({
        type: 'mcp_response',
        reqId,
        status: response === null ? 202 : 200,
        body: response,
      });
    } catch (err) {
      touchActivePromptActivity();
      try {
        sendWsFrame({
          type: 'mcp_response',
          reqId,
          status: 500,
          body: {
            jsonrpc: '2.0',
            id: body?.id ?? null,
            error: { code: -32603, message: err?.message || 'Workspace MCP execution error' },
          },
        });
      } catch {}
    }
  }

  function makeCancelledError(reason = 'Cancelled by client') {
    const err = new Error(reason);
    err.cancelled = true;
    return err;
  }

  function ensureConnected(model = currentModel, effort = currentEffort) {
    if (
      ws && ws.readyState === WS_OPEN && wsReady && wsInitialized
      && !wsClosing && !connectPromise && wsModel === model && wsEffort === effort
    ) {
      return Promise.resolve();
    }
    if (connectPromise) {
      if (wsModel === model && wsEffort === effort) return connectPromise;
      const prevAttempt = activeConnect;
      if (prevAttempt) prevAttempt.abort('config_changed');
    }
    if (ws && (!wsReady || !wsInitialized || wsClosing || wsModel !== model || wsEffort !== effort)) {
      dropConnection(wsClosing ? 'upstream_closing' : 'config_changed', { terminate: !wsReady || !wsInitialized });
    }
    wsModel = model;
    wsEffort = effort;

    let aborted = false;
    let currentSock = null;
    let sleepCancel = null;

    const attempt = {
      abort(reason = 'Cancelled by client') {
        aborted = true;
        if (sleepCancel) {
          const fn = sleepCancel;
          sleepCancel = null;
          fn(makeCancelledError(reason));
        }
        const sock = currentSock;
        currentSock = null;
        if (sock) {
          if (ws === sock) {
            dropConnection(makeCancelledError(reason), { terminate: true });
          } else {
            closeSocketSafe(sock, { terminate: true, reason });
          }
        }
      },
    };

    const abortableSleep = ms => new Promise((resolve, reject) => {
      if (aborted || closed) {
        reject(makeCancelledError());
        return;
      }
      const timer = setTimeout(() => {
        sleepCancel = null;
        resolve();
      }, ms);
      timer.unref?.();
      sleepCancel = err => {
        clearTimeout(timer);
        reject(err);
      };
    });

    const connectOnce = async () => {
      if (aborted || closed) throw makeCancelledError();
      const token = readGatewayToken();
      const wsUrl = toWsPodUrl(internalOrigin, {
        model,
        effort,
        idleTimeout: env.WP_CODEX_ACP_IDLE_TIMEOUT,
        maxSessionSec: env.WP_CODEX_ACP_MAX_SESSION_SEC,
      });

      const sock = createSocket(wsUrl, {
        headers: {
          Authorization: `Bearer ${token}`,
          'User-Agent': 'wp-codex-acp-bridge/1.0',
        },
        maxPayload: 32 * 1024 * 1024,
      });
      currentSock = sock;
      ws = sock;
      wsModel = model;
      wsEffort = effort;
      wsBoundUpstreamSessionId = null;
      wsClosing = false;
      wsReady = false;
      wsInitialized = false;

      try {
        const openAndReady = new Promise((resolve, reject) => {
          let opened = false;
          const timer = setTimeout(() => {
            if (readyWaiter && readyWaiter.sock === sock) readyWaiter = null;
            reject(new Error('Timed out waiting for upstream ACP ready'));
          }, readyTimeoutMs);
          timer.unref?.();

          readyWaiter = { sock, resolve, reject, timer };

          sock.on('open', () => {
            opened = true;
          });

          sock.on('message', raw => {
            if (ws !== sock) return;
            let frame;
            try {
              frame = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8'));
            } catch {
              return;
            }
            if (!frame || typeof frame !== 'object') return;
            if (frame.type === 'acp') {
              handleUpstreamAcp(frame.payload, sock);
            } else if (frame.type === 'mcp_request' && typeof frame.reqId === 'string') {
              touchActivePromptActivity();
              void handleReverseMcp(frame.reqId, frame.body);
            }
          });

          sock.on('error', err => {
            const msg = err?.statusCode ? `Upstream pod WS rejected (${err.statusCode})` : (err?.message || 'Upstream socket error');
            const wrapped = new Error(msg);
            if (err?.statusCode) wrapped.statusCode = err.statusCode;
            log(msg);
            if (ws === sock) {
              ws = null;
              wsModel = null;
              wsEffort = null;
              wsBoundUpstreamSessionId = null;
              wsClosing = false;
              wsReady = false;
              wsInitialized = false;
              failAllPending(wrapped);
            } else if (!opened) {
              reject(wrapped);
            }
          });

          sock.on('close', (code, reason) => {
            const reasonStr = typeof reason === 'string' ? reason : (reason ? String(reason) : '');
            const detail = reasonStr ? `${code}:${reasonStr}` : String(code);
            log(`upstream socket closed (${detail})`);
            if (ws === sock) {
              ws = null;
              wsModel = null;
              wsEffort = null;
              wsBoundUpstreamSessionId = null;
              wsClosing = false;
              wsReady = false;
              wsInitialized = false;
              failAllPending(buildSocketCloseError(code, reasonStr));
            }
          });
        });

        await openAndReady;
        if (aborted || closed || ws !== sock) throw makeCancelledError();

        // Run upstream ACP initialize handshake without forwarding AionCore's local fs/terminal capabilities.
        await callUpstream('initialize', {
          protocolVersion: clientInitParams?.protocolVersion ?? 1,
          clientCapabilities: {},
          clientInfo: clientInitParams?.clientInfo ?? { name: 'wp-codex-acp-bridge', version: '1.0.0' },
        });
        if (aborted || closed || ws !== sock) throw makeCancelledError();

        wsInitialized = true;
      } catch (err) {
        if (ws === sock) {
          dropConnection(err, { terminate: true });
        } else {
          closeSocketSafe(sock, { terminate: true, reason: err?.message || 'connect_failed' });
        }
        throw err;
      } finally {
        if (currentSock === sock) currentSock = null;
      }
    };

    const p = (async () => {
      for (let attemptIdx = 0; ; attemptIdx++) {
        try {
          await connectOnce();
          return;
        } catch (err) {
          if (err?.cancelled || aborted || closed) throw err?.cancelled ? err : makeCancelledError();
          if (err?.statusCode === 429) {
            if (attemptIdx < retryDelays.length) {
              emitThoughtChunk(RETRY_429_THOUGHT_TEXT);
              await abortableSleep(retryDelays[attemptIdx]);
              continue;
            }
            const busyErr = new Error(BUSY_429_ERROR_MESSAGE);
            busyErr.statusCode = 429;
            busyErr.preserveMessage = true;
            busyErr.rpcError = { code: INTERNAL_ERROR_CODE, message: BUSY_429_ERROR_MESSAGE };
            throw busyErr;
          }
          throw err;
        }
      }
    })();

    connectPromise = p;
    activeConnect = attempt;
    p.finally(() => {
      if (connectPromise === p) connectPromise = null;
      if (activeConnect === attempt) activeConnect = null;
    }).catch(() => {});

    return p;
  }

  async function ensureUpstreamSession(session) {
    try {
      if (!session.upstreamSessionId) {
        const result = await callUpstream('session/new', {
          cwd: workspaceRoot,
          mcpServers: [],
        });
        const upstreamId = result?.sessionId;
        if (typeof upstreamId !== 'string' || !upstreamId) {
          throw new Error('Upstream session/new did not return a sessionId');
        }
        session.workspaceHintSent = false;
        bindUpstreamSession(session, upstreamId);
        wsBoundUpstreamSessionId = upstreamId;
        return;
      }

      if (wsBoundUpstreamSessionId === session.upstreamSessionId) return;

      try {
        const result = await callUpstream('session/load', {
          sessionId: session.upstreamSessionId,
          cwd: workspaceRoot,
          mcpServers: [],
        });
        const resolvedId = (typeof result?.sessionId === 'string' && result.sessionId) || session.upstreamSessionId;
        if (resolvedId !== session.upstreamSessionId) {
          bindUpstreamSession(session, resolvedId);
        }
        wsBoundUpstreamSessionId = session.upstreamSessionId;
      } catch (err) {
        if (!isSessionNotFoundError(err)) throw err;
        const staleUpstreamId = session.upstreamSessionId;
        const reasonHint = sanitizeBriefReason(
          extractRpcDataDetail(err?.rpcError?.data) || err?.rpcError?.message || err?.message,
        );
        log(
          `upstream session ${staleUpstreamId} not found`
          + `${reasonHint ? ` (${reasonHint})` : ''}; creating fresh upstream session`,
        );
        clearUpstreamSessionBinding(session);
        const fresh = await callUpstream('session/new', {
          cwd: workspaceRoot,
          mcpServers: [],
        });
        const upstreamId = fresh?.sessionId;
        if (typeof upstreamId !== 'string' || !upstreamId) {
          throw new Error('Upstream fallback session/new did not return a sessionId');
        }
        session.workspaceHintSent = false;
        bindUpstreamSession(session, upstreamId);
        wsBoundUpstreamSessionId = upstreamId;
        log(`rebound local session ${session.localId} from ${staleUpstreamId} to ${upstreamId}`);
      }
    } catch (err) {
      dropConnection(err, { terminate: true });
      throw err;
    }
  }

  function applyConfigUpdate(session, configId, value) {
    let changed = false;
    if (configId === 'model') {
      if (typeof value !== 'string' || !config.models.some(m => m.id === value)) {
        const err = new Error(`Unsupported model: ${value}`);
        err.rpcError = { code: -32602, message: err.message };
        throw err;
      }
      if (session.model !== value) {
        session.model = value;
        changed = true;
      }
      currentModel = value;
      return changed;
    }
    if (configId === 'reasoning_effort' || configId === 'thought_level' || configId === 'effort') {
      if (typeof value !== 'string' || !ALLOWED_EFFORTS.has(value)) {
        const err = new Error(`Unsupported reasoning effort: ${value}`);
        err.rpcError = { code: -32602, message: err.message };
        throw err;
      }
      if (session.effort !== value) {
        session.effort = value;
        changed = true;
      }
      currentEffort = value;
      return changed;
    }
    const err = new Error(`Unsupported config option: ${configId}`);
    err.rpcError = { code: -32602, message: err.message };
    throw err;
  }

  async function handleClientRequest(msg) {
    const { id, method, params = {} } = msg;

    // 1. Answer initialize locally immediately — never occupy an upstream car on AionCore startup/probe.
    if (method === 'initialize') {
      clientInitParams = params;
      emit({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: { image: true },
            mcpCapabilities: { http: true },
          },
          agentInfo: { name: 'wp-codex-acp', version: '1.0.0' },
        },
      });
      return;
    }

    if (method === 'authenticate') {
      emit({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    // 2. Answer session/new locally — AionCore runs initialize + session/new during custom agent probe.
    if (method === 'session/new') {
      const hintModel = params?._meta?.model || params?.model;
      const hintEffort = params?._meta?.reasoning_effort || params?._meta?.effort || params?.reasoning_effort;
      const rawHintMode = params?._meta?.modeId ?? params?._meta?.mode ?? params?.modeId ?? params?.mode;
      const hintMode = typeof rawHintMode === 'string' && rawHintMode.trim() ? rawHintMode.trim() : null;
      const model = resolveModel(hintModel, config.defaultModel);
      const effort = resolveEffort(hintEffort, config.defaultEffort);
      const localId = `local:${crypto.randomUUID()}`;
      const session = {
        localId,
        upstreamSessionId: null,
        model,
        effort,
        mode: hintMode,
        workspaceHintSent: false,
        cwd: resolveConversationFolder(params?.cwd, workspaceRoot),
      };
      sessions.set(localId, session);
      activeLocalId = localId;
      currentModel = model;
      currentEffort = effort;
      emit({
        jsonrpc: '2.0',
        id,
        result: {
          sessionId: localId,
          configOptions: buildConfigOptions(model, effort),
          models: buildModelsMeta(model),
        },
      });
      return;
    }

    // 3. Answer session/load locally without opening upstream WS until session/prompt.
    if (method === 'session/load') {
      const incomingId = params?.sessionId;
      if (typeof incomingId !== 'string' || !incomingId) {
        const err = new Error('Missing required parameter: sessionId');
        err.rpcError = { code: -32602, message: err.message };
        throw err;
      }
      const session = getOrRestoreSession(incomingId, { createIfMissing: true });
      const loadFolder = resolveConversationFolder(params?.cwd, workspaceRoot);
      if (loadFolder && loadFolder !== session.cwd) {
        session.cwd = loadFolder;
        if (session.upstreamSessionId) persistSession(session);
      }
      activeLocalId = session.localId;
      currentModel = session.model;
      currentEffort = session.effort;
      emit({
        jsonrpc: '2.0',
        id,
        result: {
          sessionId: session.localId,
          configOptions: buildConfigOptions(session.model, session.effort),
          models: buildModelsMeta(session.model),
        },
      });
      return;
    }

    // 4. Answer session/set_config_option locally; if an idle upstream WS is open and config changed, close it so next prompt reconnects cleanly.
    if (method === 'session/set_config_option') {
      const configId = params?.configId;
      const value = params?.value;
      const session = getOrRestoreSession(params?.sessionId || activeLocalId, { createIfMissing: true });
      activeLocalId = session.localId;
      const changed = applyConfigUpdate(session, configId, value);
      if (changed) {
        if (session.upstreamSessionId) persistSession(session);
        if (ws && ws.readyState === WS_OPEN) {
          if (!promptInFlight) {
            dropConnection('config_changed');
          } else {
            reconnectForConfig = true;
          }
        }
      }
      emit({
        jsonrpc: '2.0',
        id,
        result: {
          configOptions: buildConfigOptions(session.model, session.effort),
          models: buildModelsMeta(session.model),
        },
      });
      return;
    }

    // Legacy set_model alias
    if (method === 'session/set_model') {
      const modelId = params?.modelId || params?.model;
      const session = getOrRestoreSession(params?.sessionId || activeLocalId, { createIfMissing: true });
      activeLocalId = session.localId;
      const changed = applyConfigUpdate(session, 'model', modelId);
      if (changed) {
        if (session.upstreamSessionId) persistSession(session);
        if (ws && ws.readyState === WS_OPEN) {
          if (!promptInFlight) {
            dropConnection('config_changed');
          } else {
            reconnectForConfig = true;
          }
        }
      }
      emit({
        jsonrpc: '2.0',
        id,
        result: {
          modelId: session.model,
          configOptions: buildConfigOptions(session.model, session.effort),
          models: buildModelsMeta(session.model),
        },
      });
      return;
    }

    // Handle session/set_mode locally without opening an upstream WS.
    if (method === 'session/set_mode') {
      const session = getOrRestoreSession(params?.sessionId || activeLocalId, { createIfMissing: true });
      activeLocalId = session.localId;
      const modeId = typeof params?.modeId === 'string' && params.modeId
        ? params.modeId
        : (typeof params?.mode === 'string' && params.mode ? params.mode : (session.mode || 'default'));
      session.mode = modeId;
      if (session.upstreamSessionId) persistSession(session);
      emit({
        jsonrpc: '2.0',
        id,
        result: { modeId },
      });
      return;
    }

    // 5. session/prompt — THE trigger that lazily opens the upstream pod WS and creates/loads the upstream session!
    if (method === 'session/prompt') {
      const session = getOrRestoreSession(params?.sessionId || activeLocalId, { createIfMissing: true });
      activeLocalId = session.localId;
      currentModel = session.model;
      currentEffort = session.effort;

      if (reconnectForConfig && ws) {
        reconnectForConfig = false;
        dropConnection('apply_config_update');
      }

      promptInFlight = true;
      promptSentToUpstream = false;
      promptCancelled = false;
      promptEmittedAgentMessage = false;
      promptHasUpstreamOutput = false;
      try {
        await ensureConnected(session.model, session.effort);
        if (promptCancelled) {
          emit({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled', sessionId: session.localId } });
          return;
        }
        await ensureUpstreamSession(session);
        if (promptCancelled) {
          emit({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled', sessionId: session.localId } });
          return;
        }

        const runPromptOnce = async () => {
          const forwardParams = {
            ...params,
            sessionId: session.upstreamSessionId,
          };
          const willSendWorkspaceHint = !session.workspaceHintSent;
          if (willSendWorkspaceHint) {
            forwardParams.prompt = prependWorkspaceNotice(
              forwardParams.prompt,
              buildWorkspaceNotice(session.cwd, workspaceRoot),
            );
            session.workspaceHintSent = true;
            persistSession(session);
          }

          promptSentToUpstream = true;
          promptHasUpstreamOutput = false;
          try {
            return await callUpstream('session/prompt', forwardParams, {
              idleTimeoutMs: promptIdleTimeoutMs,
              maxTimeoutMs: promptMaxTimeoutMs,
            });
          } catch (err) {
            if (willSendWorkspaceHint && !promptHasUpstreamOutput) {
              session.workspaceHintSent = false;
              if (session.upstreamSessionId) persistSession(session);
            }
            throw err;
          }
        };

        let result;
        try {
          result = await runPromptOnce();
        } catch (err) {
          if (
            !promptCancelled
            && !promptHasUpstreamOutput
            && !promptEmittedAgentMessage
            && isSessionNotFoundError(err)
          ) {
            const staleUpstreamId = session.upstreamSessionId;
            const reasonHint = sanitizeBriefReason(
              extractRpcDataDetail(err?.rpcError?.data) || err?.rpcError?.message || err?.message,
            );
            log(
              `upstream session ${staleUpstreamId} not found during session/prompt`
              + `${reasonHint ? ` (${reasonHint})` : ''}; recreating upstream session and retrying prompt once`,
            );
            clearUpstreamSessionBinding(session);
            promptSentToUpstream = false;
            await ensureConnected(session.model, session.effort);
            if (promptCancelled) {
              emit({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled', sessionId: session.localId } });
              return;
            }
            await ensureUpstreamSession(session);
            if (promptCancelled) {
              emit({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled', sessionId: session.localId } });
              return;
            }
            result = await runPromptOnce();
          } else {
            throw err;
          }
        }
        const outResult = result && typeof result === 'object' && typeof result.sessionId === 'string'
          ? { ...result, sessionId: session.localId }
          : result;
        emit({ jsonrpc: '2.0', id, result: outResult });
      } catch (err) {
        if (err?.cancelled || promptCancelled) {
          emit({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled', sessionId: session.localId } });
          return;
        }
        if (err?.rpcTimedOut && ws) {
          dropConnection(err, { terminate: true });
        }
        const normalized = normalizeClientError(err);
        const visibleNotice = buildVisiblePromptErrorNotice(err, normalized);
        if (visibleNotice) {
          emitAgentMessageChunk(session.localId, `${promptEmittedAgentMessage ? '\n\n' : ''}> ⚠️ ${visibleNotice}\n`);
        }
        throw err;
      } finally {
        promptInFlight = false;
        promptSentToUpstream = false;
        promptCancelled = false;
        promptEmittedAgentMessage = false;
        promptHasUpstreamOutput = false;
      }
      return;
    }

    if (method === 'session/cancel') {
      handleCancel(params);
      if (id !== undefined) emit({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    // Forward any other ACP request upstream once connected.
    await ensureConnected(currentModel, currentEffort);
    const result = await callUpstream(method, translateOutboundParams(params));
    emit({ jsonrpc: '2.0', id, result });
  }

  function handleCancel(params) {
    if (promptInFlight && !promptSentToUpstream) {
      promptCancelled = true;
    }
    if (activeConnect) {
      activeConnect.abort('Cancelled by client');
      return;
    }
    if (ws && ws.readyState === WS_OPEN) {
      try {
        sendWsFrame({
          type: 'acp',
          payload: { jsonrpc: '2.0', method: 'session/cancel', params: translateOutboundParams(params) },
        });
      } catch {}
    }
  }

  async function handleClientLine(line) {
    const trimmed = String(line || '').trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;

    // Client response to an upstream server-initiated request
    if (Object.hasOwn(msg, 'id') && !msg.method) {
      touchActivePromptActivity();
      if (ws && ws.readyState === WS_OPEN) {
        try { sendWsFrame({ type: 'acp', payload: msg }); } catch {}
      }
      return;
    }

    // Client notification without id (e.g. session/cancel)
    if (!Object.hasOwn(msg, 'id') || msg.id === undefined) {
      if (msg.method === 'session/cancel') {
        handleCancel(msg.params);
        return;
      }
      if (ws && ws.readyState === WS_OPEN) {
        const forwarded = msg.params ? { ...msg, params: translateOutboundParams(msg.params) } : msg;
        try { sendWsFrame({ type: 'acp', payload: forwarded }); } catch {}
      }
      return;
    }

    try {
      await handleClientRequest(msg);
    } catch (err) {
      emit({
        jsonrpc: '2.0',
        id: msg.id,
        error: normalizeClientError(err),
      });
    }
  }

  function close() {
    closed = true;
    if (activeConnect) activeConnect.abort('bridge_shutdown');
    dropConnection('bridge_shutdown', { terminate: true });
  }

  return {
    handleClientLine,
    close,
    getState: () => {
      const active = activeLocalId ? sessions.get(activeLocalId) : null;
      return {
        currentModel,
        currentEffort,
        activeSessionId: activeLocalId,
        activeMode: active?.mode ?? null,
        upstreamSessionId: active?.upstreamSessionId || null,
        connected: Boolean(ws && ws.readyState === WS_OPEN && wsReady && wsInitialized),
        ready: wsReady,
        initialized: wsInitialized,
      };
    },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const bridge = createCodexAcpBridge();
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', line => {
    void bridge.handleClientLine(line);
  });
  rl.on('close', () => {
    bridge.close();
    process.exit(0);
  });
  process.once('SIGTERM', () => {
    bridge.close();
    process.exit(0);
  });
  process.once('SIGINT', () => {
    bridge.close();
    process.exit(0);
  });
}
