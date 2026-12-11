import { organizationData } from '../organization/resolve.mjs';

export function desktopOrigin() {
  if (process.env.WP_DESKTOP_ENABLED !== '1' && organizationData().desktop?.enabled !== true) return null;
  const origin = new URL(process.env.PARTNER_INTERNAL_ORIGIN);
  if (!['http:', 'https:'].includes(origin.protocol) || origin.username || origin.password
      || origin.search || origin.hash || origin.pathname !== '/') throw new Error('Invalid origin');
  return origin;
}

export function desktopProxySettings() {
  if (process.env.WP_ORCA !== '1') return null;
  const origin = desktopOrigin();
  if (!origin) return null;
  const value = process.env.WP_DESKTOP_MCP_PROXY_PORT || '18760';
  const port = Number(value);
  if (!/^\d+$/.test(value) || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid port');
  const url = process.env.WP_DESKTOP_MCP_PROXY_URL || `http://127.0.0.1:${port}/mcp`;
  if (url !== `http://127.0.0.1:${port}/mcp`) throw new Error('Invalid proxy URL');
  return { port, url, upstream: new URL('/desktop-mcp', origin) };
}
