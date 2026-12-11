const API = '/_wp/api/effort';
const VALUES = new Set(['low', 'medium', 'high']);
const fail = status => Object.assign(new Error('Effort request failed'), { status });
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function read(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', chunk => { size += chunk.length; if (size > 1024) reject(fail(400)); else chunks.push(chunk); });
    req.on('error', () => reject(fail(400)));
    req.on('end', () => { try { const body = JSON.parse(Buffer.concat(chunks).toString()); if (!object(body) || Object.keys(body).length !== 1 || !VALUES.has(body.effort)) throw fail(400); resolve(body.effort); } catch (error) { reject(error.status ? error : fail(400)); } });
  });
}

export function createEffort({ organization, authenticate, runtime }) {
  const origin = organization.server.publicOrigin || `https://${organization.server.publicHost}`;
  const reply = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }); res.end(JSON.stringify(body)); };
  const run = async (user, ...args) => {
    const result = await runtime.exec(user.slug, ['python3', '/opt/workpartner/bin/wp-effort.py', ...args], { user: String(organization.runtime.uid), timeout: 10000, maxOutputBytes: 64 * 1024 });
    let data; try { data = JSON.parse(result.stdout); } catch { throw fail(503); }
    if (result.exitCode !== 0 || !object(data) || data.ok !== true || !VALUES.has(data.effort)) throw fail(503);
    return data.effort;
  };
  const admitted = user => Boolean(user && typeof user.slug === 'string' && /^[a-z0-9][a-z0-9-]{0,62}$/.test(user.slug) && user.unionId);
  return async (req, res, url) => {
    if (url.pathname !== API) return false;
    try {
      const user = authenticate(req); if (!admitted(user)) throw fail(401);
      if (req.method === 'GET') reply(res, 200, { effort: await run(user, 'get') });
      else if (req.method === 'POST') {
        if (req.headers.origin !== origin || !/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) throw fail(403);
        reply(res, 200, { effort: await run(user, 'set', await read(req)) });
      } else throw fail(405);
    } catch (error) { reply(res, error.status || 503, { error: 'Effort request failed' }); }
    return true;
  };
}
