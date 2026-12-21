/** Public gateway services. Credentials and all writable state stay outside the source tree. */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createDesktopMcp } from './desktop-mcp.mjs';
import { rejectUpgrade } from './desktop-relay.mjs';
import { POD_ACP_PATH } from './codex-acp-relay.mjs';
import { createOAuthMcpAuth } from './oauth-mcp-auth.mjs';
import { createOAuthMcpProxy } from './oauth-mcp-proxy.mjs';
import { createCrmPluginBridge } from './crm-plugin-bridge.mjs';
import { createMigration } from './migration.mjs';
import { createFeishu } from './feishu.mjs';
import { issueToken, tokenUser, writeContainerToken } from './market-auth.mjs';
import { createNextFeishuPreparation } from '../feishu/next.mjs';
import { createSettingsHandler } from '../feishu/settings.mjs';
import { createContainerProject } from '../feishu/container-project.mjs';
import { RELAY_PORT } from '../preview/policy.mjs';
import { createPreview, writeRelayKey } from '../preview/gateway.mjs';

/** Initialize organization-selected services with the gateway's identity and personal container resolver. */
export async function createGatewayServices({ organization, runtime: personalRuntime, legacyRuntime = personalRuntime, SESSION_KEY, users, userFor, cookieOf, aionui, legacy, dataTools, extraClient, organizationData = () => organization, desktopRelay, codexAcpRelay, presignCrmAttachment, migration = createMigration(organization) }) {
  const { features, runtime, server } = organization;
  const authenticate = req => tokenUser(req, SESSION_KEY, users());
  const crm = createCrmPluginBridge({
    presignAttachment: presignCrmAttachment,
    authenticate(req) {
      const user = authenticate(req);
      return user && migration.owns(user) ? user : null;
    },
  });
  // The relay is always constructed by the gateway.  Keep the internal route
  // mounted even when the live policy is currently disabled; desktopAuth and
  // the relay perform the per-request admission check and fail closed.
  const desktopMcp = desktopRelay ? createDesktopMcp({ authenticate, desktopRelay }) : undefined;
  const oauthMcpServers = () => organizationData().oauthMcp || [];
  const oauthMcpAuth = oauthMcpServers().length > 0 ? createOAuthMcpAuth({
    stateDir: path.join(runtime.stateDirectory, 'oauth-mcp'),
    servers: oauthMcpServers,
    publicOrigin: server.publicOrigin,
    sessionUser: req => userFor(req).user,
    appearance: organization.appearance?.gateway,
    productName: organization.productName,
    owns: migration.owns,
    assertOwned: migration.assertOwned,
  }) : undefined;
  const oauthMcpProxy = oauthMcpAuth && createOAuthMcpProxy({ authenticate, auth: oauthMcpAuth });
  const enabled = () => features.feishuAuthorization && process.env.FEISHU_USER_AUTH_ENABLED !== '0';
  const prepareNextFeishu = features.feishuAuthorization ? createNextFeishuPreparation({
    organization, runtime: personalRuntime, tokenFor: user => issueToken(SESSION_KEY, user),
  }) : undefined;
  const feishu = features.feishuAuthorization ? createFeishu({
    callbackPath: organization.identity.callbackPath,
    stateDir: path.join(runtime.stateDirectory, 'feishu'), appId: organization.identity.appId,
    secret: () => fs.readFileSync(organization.identity.appSecretFile, 'utf8').trim(),
    publicOrigin: server.publicOrigin, enabled,
    authenticate, owns: migration.owns, assertOwned: migration.assertOwned, sessionUser: req => userFor(req).user, readUsers: users, projectHost: server.projectHost,
  }) : undefined;
  const feishuSettings = feishu && createSettingsHandler({
    appearanceStyle: organization.appearance.authorizationStyle,
    basePath: '/_wp/feishu/', origin: server.publicOrigin, identify: req => userFor(req).user,
    status: async user => { await prepareNextFeishu(user); return feishu.status(user.unionId); },
    disconnect: user => feishu.disconnect(user.unionId), connectUrl: `${server.publicOrigin}/_wp/feishu/connect`,
    project: createContainerProject({ runtime: personalRuntime, legacyRuntime, uid: runtime.uid }),
  });
  const preview = features.preview && server.previewHost ? createPreview({
    publicHost: server.publicHost, previewHost: server.previewHost, key: SESSION_KEY, users, extraClient,
    upstream: async slug => {
      const user = users().find(user => user.slug === slug);
      if (!migration.owns(user)) return {};
      const up = user?.backend === 'aionui' ? await aionui.upstream(user) : await legacy?.upstream?.(slug);
      if (!up) return {};
      return { address: await (user?.backend === 'aionui' ? personalRuntime : legacyRuntime).address(slug, RELAY_PORT, up) };
    },
    sessionUser: req => {
      const { user } = userFor(req);
      if (!user) return null;
      const [data] = (cookieOf(req, 'wp_sid') || legacy?.sessionCookieNames?.map(name => cookieOf(req, name)).find(Boolean)).split('.');
      return { user, expires: JSON.parse(Buffer.from(data, 'base64url').toString()).e };
    },
  }) : undefined;
  const marketPrepared = new Map();
  async function prepare(user, options) {
    if (!migration.owns(user)) return;
    if ((crm.enabled || features.marketSkills || organization.dataTools || organizationData().desktop?.enabled === true || organizationData().codexAcp?.enabled === true || oauthMcpServers().length > 0)
      && !features.feishuAuthorization && user.backend === 'aionui'
      && (options?.force || (marketPrepared.get(user.slug) || 0) < Date.now())) {
      await writeContainerToken(SESSION_KEY, user, personalRuntime, runtime.uid);
      marketPrepared.set(user.slug, Date.now() + 86400000);
    }
    if (user.backend === 'aionui' && prepareNextFeishu) await prepareNextFeishu(user, options);
    if (preview && (user.backend === 'aionui' || legacy)) await writeRelayKey(SESSION_KEY, user, user.backend === 'aionui' ? personalRuntime : legacyRuntime);
  }
  for (const user of users()) {
    try { await prepare(user); }
    catch (error) { console.error(`[identity] ${user.slug}: personal setup unavailable (${error.code || error.name}); gateway startup continues`); }
  }
  // Renew container credentials even when no browser request visits this gateway.
  let preparing = false;
  const tokenTimer = (desktopRelay || oauthMcpAuth || codexAcpRelay || crm.enabled) && setInterval(async () => {
    if (preparing) return;
    preparing = true;
    try { for (const user of users()) { try { await prepare(user); } catch { /* Retry on the next pass; never log credentials. */ } } }
    catch { /* An unavailable user list or policy is retried without exposing details. */ }
    finally { preparing = false; }
  }, 60000);
  if (typeof tokenTimer?.unref === 'function') tokenTimer.unref();
  let internal, timer;
  if (feishu || oauthMcpAuth) {
    let maintaining = false;
    const maintain = async () => {
      if (maintaining) return;
      maintaining = true;
      try {
        if (feishu) {
          try { await feishu.maintain(); }
          catch { console.warn('飞书授权维护未完成，将在下次重试'); }
        }
        if (oauthMcpAuth) {
          try { await oauthMcpAuth.maintain(); }
          catch { console.warn('[oauth-mcp] token maintenance incomplete; will retry'); }
        }
      } finally { maintaining = false; }
    };
    timer = setInterval(maintain, 60000); timer.unref();
    void maintain();
  }
  // Only the internal listener dispatches this route. Requiring a loopback
  // peer restricts the trigger to an operator executing inside the gateway Pod.
  async function prepareInternal(req, res) {
    if (!req.url.startsWith('/internal/adopt/prepare/')) return false;
    const finish = status => { res.writeHead(status); res.end(); return true; };
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket?.remoteAddress)) return finish(403);
    if (req.method !== 'POST') return finish(405);
    const slug = req.url.slice('/internal/adopt/prepare/'.length);
    if (!/^[a-z][a-z0-9-]{1,30}$/.test(slug)) return finish(400);
    try {
      const user = users().find(user => user.slug === slug && user.backend === 'aionui');
      if (!user) return finish(404);
      if (migration.kind !== 'k8s' || !migration.owns(user)) return finish(409);
      await prepare(user, { force: true });
      return finish(204);
    } catch { return finish(503); } // Never return credentials or upstream errors.
  }
  return { prepareNextFeishu: prepare, preview, feishu, feishuSettings, oauthMcpAuth,
    listen(extension) {
      if (!feishu && !extension?.internal && !organization.dataTools && !desktopRelay && !oauthMcpProxy && !codexAcpRelay && !crm.enabled && migration.kind !== 'k8s') return;
      // This listener is internal-only; token services authenticate signed identities,
      // while adoption preparation requires a loopback peer and current ownership.
      internal = http.createServer(async (req, res) => {
        let url;
        try {
          url = new URL(req.url, 'http://gateway.internal');
        } catch (error) {
          const code = typeof error?.code === 'string' && /^[A-Za-z0-9_.:-]+$/.test(error.code) ? error.code : 'ERR_INVALID_URL';
          console.warn(`[internal] url ${code}`);
          try { if (!res.destroyed && !res.writableEnded) { res.writeHead(400); res.end(); } } catch { try { res.destroy?.(); } catch {} }
          return;
        }
        let route = 'desktopMcp';
        try {
          if (await desktopMcp?.(req, res, url)) return;
          route = 'oauthMcpProxy';
          if (await oauthMcpProxy?.(req, res, url)) return;
          route = 'crmPlugin';
          if (await crm.handle(req, res, url)) return;
          route = 'prepareInternal';
          if (await prepareInternal(req, res)) return;
          if (req.url === '/token' && feishu) {
            route = 'feishu.token';
            return await feishu.token(req, res);
          }
          route = 'dataTools';
          if (await dataTools?.(req, res, url)) return;
          route = 'extension.internal';
          if (await extension?.internal?.(req, res, url)) return;
          res.writeHead(404); res.end();
        } catch (error) {
          const code = typeof error?.code === 'string' && /^[A-Za-z0-9_.:-]+$/.test(error.code) ? error.code : 'ERR_INTERNAL';
          console.warn(`[internal] ${route} ${code}`);
          try {
            if (res.destroyed || res.writableEnded) return;
            if (!res.headersSent) res.writeHead(500);
            res.end();
          } catch { try { res.destroy?.(); } catch {} }
        }
      });
      if (typeof internal.on === 'function') {
        internal.on('upgrade', (req, socket, head) => {
          let url;
          try { url = new URL(req.url, 'http://gateway.internal'); }
          catch { return rejectUpgrade(socket, 400); }
          if (codexAcpRelay && url.pathname === POD_ACP_PATH) {
            return codexAcpRelay.upgrade(req, socket, head);
          }
          return rejectUpgrade(socket, 404);
        });
      }
      return internal.listen(runtime.internalPort, '0.0.0.0');
    },
    async close() { desktopRelay?.close(); codexAcpRelay?.close(); clearInterval(tokenTimer); clearInterval(timer); if (internal) await new Promise(resolve => internal.close(resolve)); },
  };
}
