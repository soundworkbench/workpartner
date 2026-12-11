import { organizationData } from '../organization/resolve.mjs';
import { hubConfig, listHubTools } from '../organization/mcp-hub.mjs';
import { spawnSync } from 'node:child_process';
import { desktopProxySettings } from './wp-desktop-mcp-settings.mjs';
import { oauthProxySettings } from './wp-oauth-mcp-settings.mjs';

let config, enabled = false;
try {
  config = hubConfig(organizationData().mcpHub);
  enabled = (await listHubTools(config, config && process.env[config.keyEnvironment])).length > 0;
} catch { console.warn('MCP hub discovery unavailable; managed tools disabled for this start.'); }
const configs = enabled ? [config] : [];
try {
  if (process.env.WP_DESKTOP_ENABLED === '1' || organizationData().desktop?.enabled === true) {
    const origin = new URL(process.env.PARTNER_INTERNAL_ORIGIN);
    if (!['http:', 'https:'].includes(origin.protocol) || origin.username || origin.password || origin.search || origin.hash) throw new Error('Invalid origin');
    configs.push(process.env.WP_ORCA === '1'
      ? { name: 'workpartner-desktop', url: desktopProxySettings().url }
      : { name: 'workpartner-desktop', url: new URL('/desktop-mcp', origin).href, headerScript: 'wp-desktop-mcp-headers.py' });
  }
} catch { console.warn('Desktop MCP configuration unavailable; managed desktop tools disabled for this start.'); }
try {
  const oauth = oauthProxySettings();
  if (oauth) {
    for (const server of oauth.servers) {
      if (server.autoRegister !== false) {
        configs.push({ name: server.id, url: server.url });
      }
    }
  }
} catch { console.warn('OAuth MCP configuration unavailable; managed OAuth tools disabled for this start.'); }
const result = spawnSync('python3', ['-I', new URL('./wp-mcp-config.py', import.meta.url).pathname], {
  input: JSON.stringify({ configs, home: process.env.HOME || '/data' }), encoding: 'utf8', timeout: 5000,
});
if (result.status !== 0) console.warn('MCP configuration was not updated; startup continues.');
