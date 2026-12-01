const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/;

function parseServers(raw) {
  const text = String(raw || '').trim();
  if (!text) return [];
  let items;
  if (text.startsWith('[')) {
    items = JSON.parse(text);
    if (!Array.isArray(items)) throw new Error('Invalid WP_OAUTH_MCP_SERVERS');
  } else {
    items = text.split(',').map(part => part.trim()).filter(Boolean).map(id => ({ id }));
  }
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const id = typeof item === 'string' ? item.trim() : item?.id;
    if (typeof id !== 'string' || !ID_PATTERN.test(id)) throw new Error('Invalid OAuth MCP server id');
    if (seen.has(id)) continue;
    seen.add(id);
    const name = typeof item === 'object' && typeof item.name === 'string' && item.name.trim() ? item.name.trim() : id;
    const autoRegister = typeof item === 'object' && item.autoRegister === false ? false : true;
    out.push({ id, name, autoRegister });
  }
  return out;
}

export function oauthProxySettings(env = process.env) {
  const parsedServers = parseServers(env.WP_OAUTH_MCP_SERVERS);
  if (!parsedServers.length) return null;
  if (!env.PARTNER_INTERNAL_ORIGIN) throw new Error('Missing PARTNER_INTERNAL_ORIGIN');
  const origin = new URL(env.PARTNER_INTERNAL_ORIGIN);
  if (!['http:', 'https:'].includes(origin.protocol) || origin.username || origin.password
    || origin.search || origin.hash || origin.pathname !== '/') {
    throw new Error('Invalid origin');
  }
  const portRaw = env.WP_OAUTH_MCP_PORT || '18761';
  const port = Number(portRaw);
  if (!/^\d+$/.test(portRaw) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Invalid port');
  }
  const servers = parsedServers.map(entry => ({
    ...entry,
    url: `http://127.0.0.1:${port}/mcp/${entry.id}`,
    upstream: new URL(`/oauth-mcp/${entry.id}`, origin),
  }));
  return { port, origin, servers };
}
