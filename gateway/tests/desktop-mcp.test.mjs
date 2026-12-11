import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { createDesktopMcp } from '../desktop-mcp.mjs';

async function fixture(t) {
  const calls = [];
  const handler = createDesktopMcp({ authenticate: () => ({ unionId: 'test-user' }), desktopRelay: {
    async call(user, params) { calls.push({ user, params }); return { isError: false, content: [{ type: 'text', text: 'ok' }] }; },
  } });
  const server = http.createServer((req, res) => handler(req, res, new URL(req.url, 'http://gateway.example.test')));
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  function request(chunks) {
    return new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: server.address().port, path: '/desktop-mcp', method: 'POST' }, res => {
        let body = ''; res.setEncoding('utf8'); res.on('data', part => { body += part; });
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body) }));
        res.on('error', reject);
      });
      req.on('error', reject);
      for (const chunk of chunks) req.write(chunk);
      req.end();
    });
  }
  return { calls, request };
}

const LIMIT = 3145728;
test('MCP accepts exactly 3 MiB of JSON across chunks and rejects one additional byte', async t => {
  const f = await fixture(t);
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'desktop_write_file', arguments: { path: '/documents/a', content: 'hello' } } });
  const exact = Buffer.from(body + ' '.repeat(LIMIT - Buffer.byteLength(body)));
  assert.equal(exact.length, LIMIT);
  const accepted = await f.request([exact.subarray(0, 262144), exact.subarray(262144)]);
  assert.equal(accepted.status, 200); assert.equal(accepted.body.result.isError, false); assert.equal(f.calls.length, 1);
  const rejected = await f.request([exact, Buffer.from(' ')]);
  assert.equal(rejected.status, 413); assert.deepEqual(rejected.body, { error: 'PAYLOAD_TOO_LARGE' }); assert.equal(f.calls.length, 1);
});

test('MCP request limit counts UTF-8 bytes rather than characters', async t => {
  const f = await fixture(t);
  const prefix = '{"jsonrpc":"2.0","id":1,"method":"ping","padding":"', suffix = '"}';
  const room = LIMIT - Buffer.byteLength(prefix + suffix);
  const body = prefix + '文'.repeat(Math.floor(room / 3)) + 'x'.repeat(room % 3) + suffix;
  assert.ok(body.length < LIMIT); assert.equal(Buffer.byteLength(body), LIMIT);
  const accepted = await f.request([body]); assert.equal(accepted.status, 200); assert.deepEqual(accepted.body.result, {});
  const rejected = await f.request([body, '文']); assert.equal(rejected.status, 413);
});

test('MCP lists all desktop tools offline and exposes complete stage 3 schemas', async t => {
  const f = await fixture(t);
  const response = await f.request([JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })]);
  const tools = response.body.result.tools;
  assert.equal(tools.length, 12); assert.equal(f.calls.length, 0);
  const keyboard = tools.find(tool => tool.name === 'desktop_keyboard_action').inputSchema;
  assert.equal(keyboard.properties.modifiers.type, 'array');
  assert.deepEqual(keyboard.properties.modifiers.items.enum, ['command', 'control', 'alt', 'shift']);
  assert.equal(tools.find(tool => tool.name === 'desktop_write_file').inputSchema.properties.content.maxLength, 2097152);
});
