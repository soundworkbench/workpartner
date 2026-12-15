// 工作伙伴网关：网关自己对接飞书登录（飞书内免确认），按飞书 union_id 把每个人带到自己的容器。
// 名单里 backend 为 "aionui" 的人去新版容器（aionui.mjs），其余去 旧版后端 容器。
// 容器停了就启动；旧版后端 的一次性口令在这里换成登录 cookie，浏览器只和网关打交道。
import { gatewayExtension } from './optional-modules.mjs';
import { createGatewayServices } from './services.mjs';
import { createDesktopRelay, rejectUpgrade } from './desktop-relay.mjs';
import { createCodexAcpRelay } from './codex-acp-relay.mjs';
import { resolveOrganization, organizationData, desktopPolicy, desktopEnabledFor, codexAcpEnvValue, nextModelConfig } from "./organization/resolve.mjs";
import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import crypto from "node:crypto";
import { createRuntime, createLegacyRuntime } from "./runtime/index.mjs";
import { createMigration, previewSessionUser } from "./migration.mjs";
import { tokenUser } from "./market-auth.mjs";
import { authorizeUrl, identify, provision, provisioning, readUsers, slugFor } from "./onboard.mjs";
import { createAionui, aionuiHeaders, aionuiResponseHeaders, aionuiEtag, etagMatches, upgradeHead } from "./aionui.mjs";
import { clientResponse } from './client-response.mjs';
import { compressible, compressor, encodedEtag, encodingFor, mergeVary } from './compress.mjs';
import { createFeishuOnboarding } from "./feishu-onboarding.mjs";
import { createChatTitles } from "./title.mjs";
import { isNavigation, notReady, updatingText } from "./starting.mjs";
import { guidHideGuardClient } from './guid-hide-guard-client.mjs';
import { proxyPipeline } from './proxy-pipeline.mjs';
import { createOrcaGateway } from './orca.mjs';
import { allowedUpgradeOrigin } from './ws-origin.mjs';
import { createSleepActivity } from './sleep-activity.mjs';
import { createAiScore } from './ai-score.mjs';
import { createAiScoreFeishu } from './ai-score-feishu.mjs';

import { createSharedSkillStore, createSharedSkillsHandler } from './market-shared.mjs';
import { createMarketModelReview } from './market-model-review.mjs';
import { marketNotifications } from './market-notifications.mjs';
import { createMarketSkills, skillExecutor } from "./market-skills.mjs";

import { createDataTools } from './data-tools.mjs';
import { createMarketTools } from "./market-tools.mjs";

const organization = resolveOrganization();
const PORT = organization.runtime.gatewayPort;
const PUBLIC_HOST = organization.server.publicHost;
const MODEL = new URL(organization.model.baseUrl);
const MODEL_KEY_PREFIX = organization.model.keyPrefix;
const USERS_FILE = organization.runtime.usersFile;
const users = readUsers;

const migration = createMigration(organization);
if (migration.kind === 'docker' && Object.keys(organization.runtime.k8s?.userImages ?? {}).length) {
  console.warn('runtime.k8s.userImages is only supported on Kubernetes; ignoring it for Docker');
}
const runtime = migration.guardRuntime(createRuntime(organization), users);
const sleepActivity = organization.features.sleep?.enabled === true
  ? createSleepActivity({ stateDir: organization.runtime.stateDirectory }) : null;
const orca = createOrcaGateway({
  organization, runtime, userFor: req => userFor(req), uid: organization.runtime.uid,
  log: message => console.warn(`[orca] ${message}`),
});
const legacyRuntime = migration.kind === 'k8s' ? undefined : migration.guardRuntime(createLegacyRuntime(organization), users);
const aionui = createAionui({
  runtime, owns: migration.owns, kind: migration.kind, sleep: organization.features.sleep, sleepActivity,
  desktopEnabled: user => {
    return desktopEnabledFor(organizationData, user);
  },
  codexAcpConfig: user => codexAcpEnvValue(organizationData, user),
  modelConfig: slug => nextModelConfig(organizationData(), {}, slug), image: organization.runtime.nextImage,
  orca: organization.features.orca, oauthMcp: organization.oauthMcp, publicHost: PUBLIC_HOST,
  userImages: migration.kind === 'k8s' ? organization.runtime.k8s?.userImages : undefined,
  uid: organization.runtime.uid, reconcileExclude: organization.runtime.k8s?.reconcileExclude,
  secretDir: `${organization.runtime.secureDirectory}/aionui`,
  sharedSkills: organization.features.marketSkills ? {
    container: organization.market.containerDirectory, preinstalled: organization.market.preinstalled,
  } : undefined,
});
const executeSkill = skillExecutor(runtime, organization.runtime.uid);
const marketSkills = createMarketSkills({
  execute: (user, action, data) => action === 'delete' && sharedStore ? sharedStore.uninstall(user, data.name, executeSkill) : executeSkill(user, action, data),
  authenticate: req => userFor(req).user, runtime, uid: organization.runtime.uid, origin: `https://${PUBLIC_HOST}`,
});
const feishuOnboarding = createFeishuOnboarding({
  authenticate: req => userFor(req).user, runtime, uid: organization.runtime.uid,
  origin: `https://${PUBLIC_HOST}`, restarted: slug => { aionui.forget(slug); feishuBot?.invalidate?.(slug); },
});

// 登录凭证：{u: union_id, n: 姓名, e: 到期秒} 的 base64url 加 HMAC 签名，30 天有效。
const SESSION_KEY = (() => {
  const f = organization.runtime.sessionKeyFile;
  if (!fs.existsSync(f)) fs.writeFileSync(f, crypto.randomBytes(32).toString("hex"), { mode: 0o600 });
  return fs.readFileSync(f, "utf8").trim();
})();
const SESSION_DAYS = 30;
const sign = (data) => crypto.createHmac("sha256", SESSION_KEY).update(data).digest("base64url");
const MARKET_REVIEW_KEY = crypto.createHmac('sha256', SESSION_KEY).update('market-review-link.v1').digest();
const marketReviewSignature = values => crypto.createHmac('sha256', MARKET_REVIEW_KEY).update(values.join('\n')).digest('base64url');
const createReviewToken = (name, id, action, reviewNoticeId) => {
  const exp = Math.floor(Date.now() / 1000) + 7 * 86400;
  const encoded = Buffer.from(String(exp)).toString('base64url');
  return `${encoded}.${marketReviewSignature(['market-review.v1', name, id, action, reviewNoticeId, String(exp)])}`;
};
const verifyReviewToken = (token, name, id, action, reviewNoticeId) => {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, signature] = parts;
  if (!encoded || !signature) return null;
  let exp;
  try {
    exp = Number(Buffer.from(encoded, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!Number.isSafeInteger(exp) || exp < Math.floor(Date.now() / 1000)) return null;
  const expected = marketReviewSignature([
    'market-review.v1', name, id, action, reviewNoticeId, String(exp),
  ]);
  const left = Buffer.from(signature);
  const right = Buffer.from(expected);
  if (left.length !== right.length || !crypto.timingSafeEqual(left, right)) return null;
  return { name, id, action, noticeId: reviewNoticeId, exp };
};

function issueSession(who) {
  const data = Buffer.from(JSON.stringify({ u: who.unionId, n: who.name, a: who.avatar || "", e: Math.floor(Date.now() / 1000) + SESSION_DAYS * 86400 })).toString("base64url");
  return `wp_sid=${data}.${sign(data)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}`;
}

const loadExtension = migration.kind !== 'k8s' || organization.runtime.k8s?.loadGatewayExtension;
const docker = migration.kind === 'k8s' ? undefined : (await import('./runtime/docker.mjs')).docker;
const legacy = loadExtension ? await gatewayExtension(organization, {
  routePrefix: "/_wp", organization, docker, runtime: legacyRuntime, personalRuntime: runtime, SESSION_KEY, users, userFor, cookieOf, page, redirect: (...args) => redirect(...args), MODEL, MODEL_KEY_PREFIX, PUBLIC_HOST,
}) : null;
const modelKeyFile = user => `${organization.runtime.secureDirectory}/${MODEL_KEY_PREFIX}${user.slug}.key`;
const modelKeyFor = user => fs.readFileSync(modelKeyFile(user), 'utf8').trim();
async function fetchGatewayUsage(user, date) {
  let key;
  try { key = modelKeyFor(user); } catch { return null; }
  if (!key || !/^\d{4}-\d{2}-\d{2}$/.test(String(date))) return null;
  const base = MODEL.href.replace(/\/+$/, '');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const response = await fetch(`${base}/magpie/usage/requests?period=${encodeURIComponent(`${date}..${date}`)}&limit=1&offset=0`, { headers: { authorization: `Bearer ${key}` }, signal: controller.signal, redirect: 'error' });
    if (!response.ok) return null;
    const data = await response.json();
    return data?.calls !== null && data?.calls !== '' && Number.isFinite(Number(data?.calls)) ? { calls: Number(data.calls) } : null;
  } catch { return null; } finally { clearTimeout(timer); }
}
const sharedStore = organization.features.marketSkills ? createSharedSkillStore({
  stateDir: `${organization.runtime.stateDirectory}/skill-market`, sharedDir: organization.market.sharedDirectory,
  ...organization.market, ...marketNotifications(organization), createReviewToken, verifyReviewToken,
  modelReview: createMarketModelReview({ baseUrl: MODEL.href, keyFor: modelKeyFor }),
}) : null;
const sharedSkills = sharedStore && createSharedSkillsHandler({
  store: sharedStore, authenticate: req => userFor(req).user || (sharedStore.admin(userFor(req).who) ? userFor(req).who : null),
  tokenAuthenticate: req => tokenUser(req, SESSION_KEY, users()), origin: organization.server.publicOrigin,
  execute: executeSkill,
});
const dataTools = createDataTools({ organization, authenticate: req => tokenUser(req, SESSION_KEY, users()), sessionAuthenticate: req => userFor(req).user });
const allowedGatewayHost = host => host === PUBLIC_HOST || host === `${PUBLIC_HOST}:443`
  || (Boolean(legacy) && organization.server.legacyHosts.includes(host)) || host === new URL(organization.runtime.gatewayOrigin).host;
const desktopAuth = createDesktopAuth({ organization, organizationData, users, sessionAuthenticate: sessionOf,
  keyFor: modelKeyFor, keyFile: modelKeyFile, sessionKey: SESSION_KEY, onRevoke: unionId => desktopRelay?.revoke(unionId) });
// Keep the relay and its internal MCP route mounted for the lifetime of the
// gateway.  Admission is evaluated by desktopAuth against organizationData()
// on every request, so a live policy reload can enable or disable desktop
// access without recreating listeners (and without a startup-time 404).
const desktopRelay = createDesktopRelay({ desktopAuth, migration, allowedHost: allowedGatewayHost });
const codexAcpRelay = createCodexAcpRelay({
  organizationData,
  sessionKey: SESSION_KEY,
  authenticate: req => tokenUser(req, SESSION_KEY, users()),
  publicOrigin: organization.server.publicOrigin,
});
let feedback, myKey, voice, feishuBot, aiScore, effort; // Preview callbacks run per request after feature initialization.
const extraClient = user => (user ? guidHideGuardClient() : '') + (feedback?.clientFor(user) || '') + (myKey?.clientFor(user) || '')
  + (voice?.clientFor(user) || '') + (feishuBot?.clientFor(user) || '') + (aiScore?.clientFor(user) || '');
const services = await createGatewayServices({ extraClient, dataTools, desktopRelay, codexAcpRelay, organizationData, organization, runtime, legacyRuntime, SESSION_KEY, users, userFor, cookieOf, aionui, legacy, migration });
const { prepareNextFeishu, preview, feishu, feishuSettings, oauthMcpAuth } = services;
services.listen(legacy);
aionui.startKeepRunning(users, organization.runtime.k8s?.keepRunningIntervalMs);
aionui.startReconcileImages(users, organization.runtime.k8s?.reconcileImagesIntervalMs);
aionui.startSleepIdle(users, (organization.features.sleep?.scanIntervalMinutes ?? 15) * 60000);
const marketTools = createMarketTools({ organization, authenticate: req => userFor(req).user, keyFor: modelKeyFor });
const chatTitles = createChatTitles({ enabled: organization.features.autoTitle, baseUrl: MODEL.href, keyFor: modelKeyFor,
  timeoutMs: process.env.WP_TITLE_TIMEOUT_MS, models: process.env.WP_TITLE_MODELS });
import { createFeedback } from './feedback.mjs';
import { createMyKey } from './my-key.mjs';
import { createDesktopAuth } from './desktop-auth.mjs';
import { createVoice } from './voice.mjs';
import { createFeishuBot } from './feishu-bot.mjs';
import { createFeishuModel } from './feishu-model.mjs';
import { createEffort } from './effort.mjs';
voice = createVoice({ organization, organizationData, authenticate: req => userFor(req).user });
feedback = organization.features.feedback ? createFeedback({ organization, organizationData,
  authenticate: req => userFor(req).user, tokenAuthenticate: req => tokenUser(req, SESSION_KEY, users()),
  sessionAuthenticate: sessionOf,
}) : undefined;

myKey = organization.features.myKey === true ? createMyKey({ organization, organizationData,
  authenticate: req => userFor(req).user, sessionAuthenticate: sessionOf, keyFor: modelKeyFor,
  runtime, restarted: slug => aionui.forget(slug), keyFile: modelKeyFile,
}) : undefined;

feishuBot = createFeishuBot({ organization, organizationData,
  authenticate: req => userFor(req).user, runtime, cacheEnabled: true,
  invalidated: slug => feishuOnboarding.invalidate(slug),
});

const aiScoreFeishu = organization.features.aiScore?.enabled ? createAiScoreFeishu(organization) : null;
aiScore = organization.features.aiScore?.enabled ? createAiScore({ organization, organizationData,
  authenticate: req => userFor(req).user,
  sessionAuthenticate: sessionOf,
  tokenAuthenticate: req => tokenUser(req, SESSION_KEY, users()),
  users,
  sendCard: (unionId, data) => aiScoreFeishu?.sendCard(unionId, data),
  fetchGatewayUsage,
}) : undefined;
aiScore?.startScheduler();

const feishuModel = createFeishuModel({ organization, organizationData,
  authenticate: req => userFor(req).user, keyFor: modelKeyFor, runtime,
});
effort = createEffort({ organization, authenticate: req => userFor(req).user, runtime });

function sessionOf(req) {
  const [data, mac] = String(cookieOf(req, "wp_sid") || legacy?.sessionCookieNames?.map(name => cookieOf(req, name)).find(Boolean) || "").split(".");
  if (!data || !mac || mac.length !== 43 || !crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(sign(data)))) return null;
  const s = JSON.parse(Buffer.from(data, "base64url").toString());
  return s.e > Date.now() / 1000 ? { unionId: s.u, name: s.n, avatar: s.a || "" } : null;
}

function userFor(req) {
  const who = sessionOf(req);
  return { who, user: who && users().find((x) => x.unionId === who.unionId) };
}

function page(res, status, title, text, refresh) {
  res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${refresh ? '<meta http-equiv="refresh" content="3">' : ""}<title>${organization.productName?.zh || "工作伙伴"}</title><body style="font-family:-apple-system,'PingFang SC','Noto Sans CJK SC',sans-serif;display:grid;place-items:center;height:90vh;color:${organization.appearance?.gateway?.accent || "#333"}"><div style="text-align:center"><h2 style="font-weight:600">${title}</h2><p style="color:#555">${text}</p></div></body>`);
}

/** Workspace not ready: a self-refreshing page for page loads, 503 for requests made by the page. */
function preparing(req, res, title, text, waking = false) {
  if (!isNavigation(req)) return notReady(res, 3, waking ? { "x-wp-waking": "1" } : {});
  page(res, 200, title, text, true);
}

async function resolve(req) {
  const { who, user } = userFor(req);
  if (!user) return { deny: who };
  migration.assertOwned(user);
  if (user.backend === "aionui") {
    try { await prepareNextFeishu?.(user); }
    catch (error) { console.error(`[feishu] ${user.slug}: CLI configuration unavailable (${error.code || error.name}); routing to personal container continues`); }
    const up = await aionui.upstream(user);
    if (!up) return { user, backend: "aionui", updating: aionui.updating(user.slug), waking: aionui.waking(user.slug) };
    const cookie = await aionui.session(user.slug, up);
    return { user, up, cookie, backend: "aionui", port: up.address.port, headers: aionuiHeaders, responseHeaders: aionuiResponseHeaders,
      waking: !cookie && aionui.waking(user.slug),
      etag: (req) => aionuiEtag(up.imageId, req),
      relogin: () => aionui.session(user.slug, up, true), lost: () => aionui.forget(user.slug) };
  }
  if (!legacy?.resolve) return { missing: user };
  const result = await legacy.resolve(req, user);
  if (result.up) return { ...result, up: { ...result.up, address: await legacyRuntime.address(user.slug, result.port, result.up) } };
  return result;
}

function conditionalHeaders(headers) {
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !['content-length', 'content-encoding', 'transfer-encoding', 'content-type'].includes(name.toLowerCase())));
}

function sendProxyResponse(req, res, r, etag, requestedEncoding, titleCreate, statusCode, upstreamHeaders, stream, lost = r.lost) {
  if (res.destroyed || res.closed || res.writableEnded) {
    stream.destroy();
    return;
  }
  const responseHeaders = r.responseHeaders(upstreamHeaders, etag, statusCode, req.url, req.method);
  const useCompression = compressible(upstreamHeaders, statusCode, req, requestedEncoding);
  const responseEtag = encodedEtag(responseHeaders.etag, useCompression ? requestedEncoding : null);
  if (responseEtag) responseHeaders.etag = responseEtag;
  if (useCompression) {
    delete responseHeaders['content-length'];
    responseHeaders['content-encoding'] = requestedEncoding;
    responseHeaders.vary = mergeVary(responseHeaders.vary, 'accept-encoding');
  }
  res.writeHead(statusCode, statusCode === 304 ? conditionalHeaders(responseHeaders) : responseHeaders);
  if (titleCreate && statusCode >= 200 && statusCode < 300) {
    const parts = []; let size = 0;
    stream.on("data", chunk => { size += chunk.length; if (size <= 65536) parts.push(chunk); });
    stream.on("end", () => { if (size <= 65536) chatTitles.created(r, Buffer.concat(parts).toString()); });
  }
  proxyPipeline(stream, res, { transform: useCompression ? compressor(requestedEncoding) : null, lost });
}

const HOLD_BODY_BYTES = 4096;
const CONTINUE_WAIT_MS = 3000;
const UPLOAD_IDLE_MS = Number(process.env.WP_UPLOAD_IDLE_MS) || 90_000;
// AionUi 2.1.47's internal Bun 1.3.14 server sometimes stops forwarding an upload body to aioncore after ~1.7 MB, even
// on a fresh connection, and never answers. aioncore then never sees the whole multipart body, so nothing is stored and
// the buffered body can safely go again on a new connection. Early attempts give up after UPLOAD_RETRY_IDLE_MS without
// progress; the last one waits the full UPLOAD_IDLE_MS.
const UPLOAD_RETRIES = Number(process.env.WP_UPLOAD_RETRIES ?? 3);
const UPLOAD_RETRY_IDLE_MS = Math.min(Number(process.env.WP_UPLOAD_RETRY_IDLE_MS) || 8_000, UPLOAD_IDLE_MS);
const UPLOAD_QUEUE_WAIT_MS = Number(process.env.WP_UPLOAD_QUEUE_WAIT_MS) || 180_000;
const uploadQueues = new Map();

// One multipart upload per person reaches the workspace at a time; others wait their turn, at most UPLOAD_QUEUE_WAIT_MS.
// Resolves to a release function, or null when the browser left or the wait ran out (the response is already sent).
function uploadTurn(slug, res, label) {
  const queue = uploadQueues.get(slug) || [];
  uploadQueues.set(slug, queue);
  return new Promise((resolve) => {
    const entry = { start: null };
    const leave = () => {
      const i = queue.indexOf(entry);
      if (i >= 0) queue.splice(i, 1);
      if (i === 0) queue[0]?.start();
      if (!queue.length) uploadQueues.delete(slug);
    };
    const timer = setTimeout(() => {
      leave();
      console.error(`[upload] ${label}: waited ${UPLOAD_QUEUE_WAIT_MS / 1000}s behind earlier uploads; failed`);
      if (!res.headersSent) {
        res.writeHead(503, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "retry-after": "10" });
        res.end(JSON.stringify({ success: false, code: "UPLOAD_BUSY", msg: "Earlier uploads are still in progress. Please try again shortly." }));
      }
      resolve(null);
    }, UPLOAD_QUEUE_WAIT_MS);
    const gone = () => { if (entry.started) return; clearTimeout(timer); leave(); resolve(null); };
    res.on("close", gone);
    entry.start = () => {
      entry.started = true; clearTimeout(timer); res.off("close", gone);
      let released = false;
      resolve(() => { if (!released) { released = true; leave(); } });
    };
    queue.push(entry);
    if (queue.length === 1) entry.start();
  });
}

function proxy(req, res, r, body, retried, attempt = 0) {
  // Only the resolved container's image + URL validates static content. Encoding variants
  // share that content, even if compression is now disabled or Accept-Encoding changed.
  const etag = r.etag?.(req);
  const variants = etag ? [etag, encodedEtag(etag, 'br'), encodedEtag(etag, 'gzip')] : [];
  const matched = String(req.headers['if-none-match'] || '').split(',').map(value => value.trim())
    .find(value => variants.some(candidate => etagMatches({ headers: { 'if-none-match': value } }, candidate)));
  if (matched && req.headers.range === undefined) {
    if (res.destroyed || res.closed || res.writableEnded) return;
    const headers = r.responseHeaders({}, undefined, 304, req.url, req.method);
    headers.etag = matched;
    headers.vary = mergeVary(headers.vary, 'accept-encoding');
    res.writeHead(304, conditionalHeaders(headers));
    return res.end();
  }

  if (res.destroyed || res.closed || res.writableEnded) return;
  const requestedEncoding = encodingFor(req);
  const titleCreate = r.backend === "aionui" && req.method === "POST" && /^\/api\/conversations(?:\?|$)/.test(req.url);
  const headers = r.headers(req, r.cookie);
  if (titleCreate) headers["accept-encoding"] = "identity";
  // The buffered body is what is sent upstream, so its length is the only length the workspace may be told.
  if (headers["content-length"] !== undefined) headers["content-length"] = String(body.length);
  // AionUi 2.1.47's TCP pre-router (aionui-web spliceToTcpEndpoint, fixed upstream in 2.1.57 / iOfficeAI/AionUi#4066)
  // drops body bytes that arrive on a new connection before it has dialled its internal server. Holding the body
  // until the workspace answers 100 Continue guarantees that splice is in place before any body byte is sent.
  // The gate only holds on a fresh connection: on a reused keep-alive socket the request never reaches the pre-router,
  // and AionUi 2.1.47's Bun 1.3.14 HTTP server stalls large keep-alive bodies. So every gated request dials its own
  // connection and closes it afterwards.
  const gated = r.backend === "aionui" && body.length > HOLD_BODY_BYTES;
  if (gated) {
    delete headers["transfer-encoding"]; delete headers["keep-alive"];
    headers["content-length"] = String(body.length); headers.expect = "100-continue"; headers.connection = "close";
  }
  const label = `${r.user?.slug || "unknown"}: ${req.method} ${req.url.split("?")[0]} ${body.length} bytes`;
  // Upload failures carry the stages the request reached towards the workspace, e.g. "connected 2ms, 100 4ms, sent 9ms".
  const started = Date.now();
  const stages = [];
  const stage = name => stages.push(`${name} ${Date.now() - started}ms`);
  let upSocket = null;
  const trace = () => `[${[...stages, upSocket ? `wrote ${upSocket.bytesWritten - upSocket.writableLength} B, read ${upSocket.bytesRead} B` : "no socket"].join(", ")}]`;
  const idleMs = attempt >= UPLOAD_RETRIES ? UPLOAD_IDLE_MS : UPLOAD_RETRY_IDLE_MS;
  let stalled = false;
  let clientAborted = false;
  let upstreamResponse = false;
  let routeLost = false;
  const markLost = () => { if (!routeLost) { routeLost = true; r.lost(); } };
  let onClientClose;
  const up = http.request({ ...r.up.address, path: req.url, method: req.method,
    headers, ...(gated ? { agent: false } : {}) }, async (ur) => {
    upstreamResponse = true;
    if (gated) { up.setTimeout(0); stage(`response ${ur.statusCode}`); }
    res.off('close', onClientClose);
    if (clientAborted || res.destroyed || res.closed || res.writableEnded) {
      ur.destroy();
      return;
    }
    if (ur.statusCode === 401 && !retried) {
      ur.resume();
      r.cookie = await r.relogin();
      if (res.destroyed || res.closed || res.writableEnded) return;
      return proxy(req, res, r, body, true, attempt);
    }
    if (gated && ur.statusCode >= 400) console.error(`[upload] ${label}: workspace answered ${ur.statusCode} ${trace()}`);
    if (ur.statusCode === 503 && String(ur.headers['x-wp-waking'] || '') === '1' && isNavigation(req)) {
      ur.resume();
      return preparing(req, res, "正在唤醒你的工作伙伴", "马上就好，页面会自动刷新。", true);
    }
    sendProxyResponse(req, res, r, etag, requestedEncoding, titleCreate, ur.statusCode, ur.headers, ur, markLost);
  });
  onClientClose = () => {
    if (res.writableFinished) return;
    clientAborted = true;
    if (!upstreamResponse) up.destroy();
  };
  res.once('close', onClientClose);
  up.on("error", (error) => {
    res.off('close', onClientClose);
    if (clientAborted || res.destroyed || res.closed || res.writableEnded) return;
    const last = attempt >= UPLOAD_RETRIES;
    if (gated && stalled && !last) {
      console.error(`[upload] ${label}: no progress for ${idleMs / 1000}s; retrying on a new connection ${trace()}`);
      return proxy(req, res, r, body, retried, attempt + 1);
    }
    if (gated) console.error(`[upload] ${label}: ${stalled ? `no progress for ${idleMs / 1000}s` : error.code || error.message}; failed ${trace()}`);
    if (!stalled) markLost();
    if (res.headersSent) return res.destroy();
    if (!gated) return preparing(req, res, "正在准备你的工作伙伴", "马上就好，页面会自动刷新。");
    res.writeHead(stalled ? 504 : 502, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", connection: "close" });
    res.end(JSON.stringify({ success: false, code: stalled ? "UPLOAD_TIMEOUT" : "UPLOAD_FAILED", msg: "The upload did not reach your workspace. Please try again." }));
  });
  if (!gated) return up.end(body);
  // A stuck workspace must not hold the browser forever: no byte moving either way for idleMs retries, then fails, the upload.
  up.setTimeout(idleMs, () => { stalled = true; up.destroy(); });
  up.on("socket", socket => { upSocket = socket; socket.once("connect", () => stage("connected")); });
  up.on("finish", () => stage("sent"));
  let sent = false;
  const send = how => { if (!sent) { sent = true; stage(how); clearTimeout(fallback); up.end(body); } };
  // A workspace that ignores Expect still gets the body; by then the splice has long been dialled.
  const fallback = setTimeout(send, CONTINUE_WAIT_MS, "no 100");
  up.on("continue", () => send("100"));
  up.on("response", (ur) => {
    clearTimeout(fallback);
    // Answered before the body was asked for (such as 401): the body is never sent, so this socket cannot be reused.
    if (!sent) { sent = true; ur.on("end", () => up.destroy()); }
  });
  up.on("close", () => clearTimeout(fallback));
  up.flushHeaders();
}

// 网关以本人身份直接调 旧版后端 接口的兼容逻辑在组织的可选扩展中。
const MARK = organization.appearance?.gateway?.mark || "";

function welcome(res, { title, lines, action, note }) {
  res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  res.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${organization.productName?.zh || "工作伙伴"}</title>
<style>
body{margin:0;min-height:100vh;display:grid;place-items:center;background:${organization.appearance?.gateway?.background || "#333"};color:${organization.appearance?.gateway?.foreground || "#333"};font:16px/1.7 -apple-system,"PingFang SC","Noto Sans CJK SC","Microsoft YaHei",sans-serif}
main{width:min(440px,calc(100vw - 48px));padding:40px 32px 32px;background:#fff;border-radius:20px;box-shadow:0 1px 0 ${organization.appearance?.gateway?.shadow || "none"}}
h1{margin:20px 0 6px;font-size:24px;font-weight:650;color:${organization.appearance?.gateway?.accent || "#333"}}
ul{margin:16px 0 0;padding:0;list-style:none}
li{padding:10px 0;border-top:1px solid ${organization.appearance?.gateway?.divider || "#333"}}
li:first-child{border-top:0}
a.go{display:block;margin-top:28px;padding:13px 0;border-radius:12px;background:${organization.appearance?.gateway?.accent || "#333"};color:#fff;text-align:center;text-decoration:none;font-weight:600}
a.go:focus-visible{outline:3px solid ${organization.appearance?.gateway?.focus || "#333"};outline-offset:2px}
p.note{margin:14px 0 0;color:${organization.appearance?.gateway?.muted || "#333"};font-size:14px;text-align:center}
</style><main>${MARK}<h1>${title}</h1><ul>${lines.map((l) => `<li>${l}</li>`).join("")}</ul>${action ? `<a class="go" href="${action.href}">${action.text}</a>` : ""}${note ? `<p class="note">${note}</p>` : ""}</main>${title === "已退出登录" ? `<script>for(const k of ['wp.orca.pairedFor','orca.web.runtimeEnvironment.v1'])try{localStorage.removeItem(k)}catch{}</script>` : ""}</html>`);
}

function cookieOf(req, name) {
  return String(req.headers.cookie || "").split(/;\s*/).find((c) => c.startsWith(name + "="))?.slice(name.length + 1);
}

const redirect = (res, location, cookie) => { res.writeHead(302, { location, "cache-control": "no-store", ...(cookie ? { "set-cookie": cookie } : {}) }); res.end(); };
const PREPARING = ["正在准备你的工作伙伴", "第一次开通大约需要半分钟，页面会自动进入。"];

// 登录与开通：/_wp/login 去飞书授权（?onboard=1 时多要查群权限）→ /_wp/callback 发登录凭证，开通时检查试用群并建空间。
async function login(req, res, url, host) {
  if (url.pathname === "/_wp/login") {
    const state = crypto.randomBytes(16).toString("hex");
    const onboard = url.searchParams.get("onboard") === "1";
    const next = onboard ? "/_wp/preparing" : (url.searchParams.get("next") || "/").replace(/^(?!\/(?!\/)).*/, "/");
    return redirect(res, authorizeUrl(state, onboard, host), `wp_state=${state}|${onboard ? 1 : 0}|${encodeURIComponent(next)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600`);
  }
  // /_wp/callback
  const [state, onboard, next] = String(cookieOf(req, "wp_state") || "").split("|");
  if (!url.searchParams.get("code") || url.searchParams.get("state") !== state) {
    return welcome(res, { title: "飞书登录没有完成", lines: ["授权已过期或被取消。"], action: { href: "/_wp/login", text: "重新登录" } });
  }
  let who;
  try {
    who = await identify(url.searchParams.get("code"), onboard === "1", host);
  } catch (e) {
    console.log("登录回调出错", e.message);
    // 已登录的人（多半是刷新了回调页）直接进去；其他人重新走一遍飞书登录，授权码只能用一次。
    if (userFor(req).who) return redirect(res, decodeURIComponent(next || "/"));
    return welcome(res, { title: "飞书登录没有完成", lines: ["请再登录一次。"], action: { href: onboard === "1" ? "/_wp/login?onboard=1" : "/_wp/login", text: "重新登录" } });
  }
  const session = issueSession(who);
  if (onboard === "1" && !users().some((x) => x.unionId === who.unionId)) {
    if (!who.inPilot) {
      console.log(`不在试用群 ${who.name}`);
      return redirect(res, "/_wp/pilot", session);
    }
    const candidate = { ...who, slug: slugFor(who.unionId), backend: 'aionui' };
    const owner = migration.owner(candidate);
    if (owner !== migration.kind) {
      console.log('[migration] Onboarding denied', JSON.stringify({ slug: candidate.slug, name: who.name, owner, kind: migration.kind }));
      return page(res, 503, "工作区迁移中", "请稍后重试。");
    }
    legacy?.clear?.(slugFor(who.unionId)); // 同一人删掉重开时，旧空间的登录凭证不能沿用
    provision(migration.guardRuntime(runtime, users, candidate), who).catch((e) => console.log("开通失败", who.name, e.message));
  }
  return redirect(res, decodeURIComponent(next || "/"), session);
}

function welcomeNew(res, who) {
  return welcome(res, {
    title: "工作伙伴",
    lines: [
      `${who.name}，这是你的专属 AI 工作伙伴：写文档、做表格、查资料、分析文件，都可以交给它。`,
      "每人一个独立空间，同事之间看不到彼此的对话和文件。",
      "开通后第一步，把它连到你的飞书，以后在飞书里直接找它。",
    ],
    action: { href: "/_wp/login?onboard=1", text: "开通我的工作伙伴" },
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `https://${PUBLIC_HOST}`);
    if (url.pathname === "/desktop-mcp") { res.writeHead(404); return res.end(); }
    if (url.pathname === "/oauth-mcp" || url.pathname.startsWith("/oauth-mcp/")) { res.writeHead(404); return res.end(); }
    if (!desktopAuth.isDesktopRoute(url) && !codexAcpRelay.isMcpRoute(url) && migration.forward(req, res, null)) return;
    const host = String(req.headers.host || "").toLowerCase();
    const oldHost = Boolean(legacy) && organization.server.legacyHosts.includes(host);
    if (preview?.isPreviewHost(host) && (url.pathname.startsWith('/_wp/orca') || url.pathname.startsWith('/_wp/orca-d/'))) {
      res.writeHead(403, { 'cache-control': 'no-store' }); return res.end();
    }
    if (preview?.isPreviewHost(host)) {
      const user = previewSessionUser(req, { key: SESSION_KEY, host: organization.server.previewHost, users });
      if (migration.forward(req, res, user)) return;
      if (await preview.handle(req, res, url)) return;
    }
    // A preview is untrusted code, even when it is a sibling on the same registrable domain.
    if (req.headers.origin && preview?.isPreviewHost(new URL(req.headers.origin).host)) {
      res.writeHead(403, { 'cache-control': 'no-store' }); return res.end();
    }
    if (!allowedGatewayHost(host)) {
      res.writeHead(403, { 'cache-control': 'no-store' }); return res.end();
    }
    if (url.pathname === '/_wp/orca' || url.pathname.startsWith('/_wp/orca/') || url.pathname.startsWith('/_wp/orca-d/')) {
      if (await orca.handle(req, res, url, users())) return;
    }
    if (await desktopAuth(req, res, url)) return;
    if (await codexAcpRelay.handleMcp(req, res, url)) return;
    const user = userFor(req).user || (req.headers.authorization && tokenUser(req, SESSION_KEY, users()));
    if (user) sleepActivity?.touch(user.slug);
    const loginCallback = (url.pathname === '/_wp/callback' || url.pathname === organization.identity.callbackPath)
      && !String(url.searchParams.get('state') || '').startsWith('feishu-');
    const local = ['/_wp/login', '/_wp/logout', '/_wp/pilot'].includes(url.pathname)
      || loginCallback
      || (url.pathname === '/_wp/preparing' && !user)
      || url.pathname.startsWith('/_wp/preview/');
    if (!local && migration.forward(req, res, user)) return;
    // Token reports are handled after migration forwarding and before workspace resolution.
    if (aiScore && url.pathname === '/_wp/api/ai-score/report') return await aiScore(req, res, url);
    if (sharedSkills && await sharedSkills(req, res, url)) return;
    if (await dataTools(req, res, url)) return;
    if ((!user || migration.owns(user)) && await legacy?.handle(req, res, url)) return;
    if (await preview?.handle(req, res, url)) return;
    if (!preview && url.pathname === "/_wp/preview/client.js") {
      const currentUser = userFor(req).user;
      const body = "// Workspace preview is disabled." + extraClient(currentUser);
      return clientResponse(req, res, body, { "content-type": "text/javascript" }, { compress: Boolean(currentUser), cache: Boolean(currentUser) });
    }
    if (organization.features.feishuOnboarding && await feishuOnboarding(req, res, url)) return;
    if (url.pathname === "/_wp/feishu") return redirect(res, "/_wp/feishu/");
    if (await feishu?.handle(req, res, url)) return;
    if (url.pathname.startsWith("/_wp/feishu/") && !userFor(req).user) return redirect(res, "/_wp/login?next=%2F_wp%2Ffeishu%2F");
    if (await feishuSettings?.(req, res, url)) return;
    if (await oauthMcpAuth?.handle(req, res, url)) return;
    if (url.pathname.startsWith("/_wp/ds-tools/")) { res.writeHead(404); return res.end(); } // Internal port only.
    if (await marketTools(req, res, url)) return;
    if (organization.features.marketSkills && await marketSkills(req, res, url)) return;
    if (feedback && await feedback(req, res, url)) return;
    if (myKey && await myKey(req, res, url)) return;
    if (await voice(req, res, url)) return;
    if (await feishuBot(req, res, url)) return;
    if (await feishuModel(req, res, url)) return;
    if (await effort(req, res, url)) return;
    if (aiScore && await aiScore(req, res, url)) return;
    if (url.pathname === "/_wp/logout") {
      res.setHeader("set-cookie", [...new Set(["wp_sid", ...(legacy?.sessionCookieNames || [])])].map(name => `${name}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`));
      return welcome(res, { title: "已退出登录", lines: ["此浏览器已退出工作伙伴。"], action: { href: "/_wp/login", text: "重新登录" } });
    }
    if (url.pathname === "/_wp/login" || url.pathname === "/_wp/callback" || loginCallback) return await login(req, res, url, oldHost ? host : PUBLIC_HOST);
    if (url.pathname === "/_wp/me") {
      const { who, user } = userFor(req);
      if (!user) { res.writeHead(401); return res.end(); }
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      return res.end(JSON.stringify({ name: who.name, avatar: who.avatar, union_id: who.unionId }));
    }
    const r = await resolve(req);
    if (r.deny !== undefined) {
      if (!r.deny) {
        if (req.method === "GET" && !url.pathname.startsWith("/api/")) return redirect(res, `/_wp/login?next=${encodeURIComponent(req.url)}`);
        res.writeHead(401); return res.end();
      }
      if (url.pathname === "/_wp/preparing") {
        if (provisioning(r.deny.unionId)) return page(res, 200, ...PREPARING, true);
        return welcome(res, { title: "工作伙伴待开通", lines: ["开通暂未完成，模型钥匙或工作空间尚未准备好。", "请稍后重试；如果仍无法开通，请联系管理员。"], action: { href: "/_wp/login?onboard=1", text: "重新开通" } });
      }
      if (url.pathname === "/_wp/pilot") return welcome(res, { title: "目前在小范围试用", lines: [organization.appearance.copy.admissionMessage, "加入指定群组以后，重新打开就能开通。"], action: { href: "/_wp/login?onboard=1", text: "我已入群，重新开通" } });
      return welcomeNew(res, r.deny);
    }
    if (url.pathname === "/_wp/preparing") {
      if (!r.cookie) return page(res, 200, ...PREPARING, true);
      if (r.backend !== "aionui") await legacy?.prepared?.(r);
      return redirect(res, cookieOf(req, "wp_desktop") === "1" ? "/_wp/desktop-login" : "/?zp-welcome=1");
    }
    const titleMatch = /^\/_wp\/next-title\/([\w-]+)$/.exec(url.pathname);
    if (titleMatch && organization.features.autoTitle) {
      if (req.method !== "POST" || (req.headers.origin && req.headers.origin !== `https://${PUBLIC_HOST}`)) {
        res.writeHead(403); return res.end();
      }
      const changed = r.backend === "aionui" && r.cookie ? await chatTitles.generate(r, titleMatch[1]) : false;
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      return res.end(JSON.stringify({ changed }));
    }
    if (url.pathname.startsWith("/_wp/")) { res.writeHead(404); return res.end(); }
    if (r.missing) return page(res, 503, "工作空间还没建好", "请联系管理员。");
    if (r.waking) return preparing(req, res, "正在唤醒你的工作伙伴", "马上就好，页面会自动刷新。", true);
    if (!r.cookie) {
      if (r.updating) return preparing(req, res, ...updatingText(req));
      return preparing(req, res, "正在准备你的工作空间", "通常不超过半分钟，页面会自动刷新。");
    }
    if (url.pathname === "/" && (req.method === "GET" || req.method === "HEAD")
        && orca.enabledFor(r.user) && !url.searchParams.has("classic")) return redirect(res, "/_wp/orca/open");
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      try {
        const body = Buffer.concat(chunks);
        // Node only ends a request after every declared byte was parsed, so a shorter buffer means chunks were
        // lost inside this process. Refuse it instead of storing a silently truncated file.
        const declared = req.headers["content-length"];
        if (declared !== undefined && req.headers["transfer-encoding"] === undefined && Number(declared) !== body.length) {
          console.error(`[upload] ${r.user?.slug || "unknown"}: ${req.method} ${req.url.split("?")[0]} declared ${declared} bytes, received ${body.length}; rejected`);
          res.writeHead(400, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", connection: "close" });
          return res.end(JSON.stringify({ success: false, code: "INCOMPLETE_UPLOAD", msg: "The upload was not received completely. Please try again." }));
        }
        const titleWrite = chatTitles.before(req, r, body);
        if (titleWrite) await titleWrite;
        if (r.backend === "aionui" && /^multipart\//i.test(String(req.headers["content-type"] || ""))) {
          const release = await uploadTurn(r.user.slug, res, `${r.user.slug}: ${req.method} ${req.url.split("?")[0]} ${body.length} bytes`);
          if (!release) return;
          res.on("close", release);
          if (res.destroyed) return release();
        }
        await proxy(req, res, r, body);
      } catch (e) {
        console.log("出错", e.message);
        if (!res.headersSent) preparing(req, res, "正在准备你的工作伙伴", "马上就好，页面会自动刷新。");
      }
    });
  } catch (e) {
    console.log("出错", e.message);
    if (!res.headersSent && e.code === 'WORKSPACE_NOT_OWNED') return page(res, 503, "工作区迁移中", "请稍后重试。");
    if (!res.headersSent) preparing(req, res, "正在准备你的工作伙伴", "马上就好，页面会自动刷新。");
  }
});

server.on("upgrade", async (req, socket, head) => {
  try {
    // Desktop ownership is resolved only after authenticating its wpd. bearer.
    if (new URL(req.url, 'http://gateway').pathname === '/_wp/desktop/ws') {
      if (req.headers.origin && preview?.isPreviewHost(new URL(req.headers.origin).host)) return socket.destroy();
      const desktopEnabled = desktopPolicy(organizationData).enabled;
      if (!desktopEnabled) return rejectUpgrade(socket, 404);
      return desktopRelay.upgrade(req, socket, head);
    }
    if (preview?.isPreviewHost(String(req.headers.host || '').toLowerCase())
      && new URL(req.url, 'http://gateway').pathname.startsWith('/_wp/orca')) return socket.destroy();
    const upgradePath = new URL(req.url, 'http://gateway').pathname;
    if (upgradePath.startsWith('/_wp/orca/') || upgradePath.startsWith('/_wp/orca-d/')) {
      const desktopOrca = upgradePath.startsWith('/_wp/orca-d/');
      if (!allowedUpgradeOrigin(req.headers.origin, {
        publicOrigin: organization.server.publicOrigin,
        isPreviewHost: value => preview?.isPreviewHost?.(value),
        desktop: desktopOrca,
      })) return socket.destroy();
      return await orca.upgrade(req, socket, head, users());
    }
    if (migration.forward(req, socket, null, head)) return;
    if (preview?.isPreviewHost(String(req.headers.host || "").toLowerCase())) {
      const user = previewSessionUser(req, { key: SESSION_KEY, host: organization.server.previewHost, users });
      if (migration.forward(req, socket, user, head)) return;
      return await preview.upgrade(req, socket, head);
    }
    if (req.headers.origin && preview?.isPreviewHost(new URL(req.headers.origin).host)) return socket.destroy();
    if (migration.forward(req, socket, userFor(req).user || (req.headers.authorization && tokenUser(req, SESSION_KEY, users())), head)) return;
    if (legacy?.upgrade?.(req, socket, head)) return;
    const wsUser = userFor(req).user || (req.headers.authorization && tokenUser(req, SESSION_KEY, users()));
    if (wsUser) sleepActivity?.touch(wsUser.slug);
    const r = await resolve(req);
    if (!r.cookie) return socket.destroy();
    const up = net.connect(r.up.address.port, r.up.address.host, () => {
      up.write(upgradeHead(req, r.headers(req, r.cookie)));
      if (head?.length) up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    });
    up.on("error", () => socket.destroy());
    socket.on("error", () => up.destroy());
  } catch {
    socket.destroy();
  }
});

// Give connected assistants a bounded shutdown notification before the process exits.
let stopping = false;
const shutdown = () => {
  if (stopping) return;
  stopping = true;
  desktopRelay?.close();
  codexAcpRelay?.close();
  aionui.close();
  sleepActivity?.close();
  aiScore?.close();
  server.close();
  void services.close().catch(() => {});
  setTimeout(() => process.exit(0), 1500).unref();
};
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);

server.listen(PORT, "0.0.0.0", () => console.log(`工作伙伴网关 :${PORT}`));
