import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import https from 'node:https';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createOrcaGateway } from '../orca.mjs';

const DOWNLOAD = 'https://github.com/stablyai/orca/releases/download/v1.4.281/orca-server-linux-x64.tar.gz';
const SHA256 = '5076e46d55d4221e55d2b3eec307be37c1f55a645b6535bb4b2fef378a759620';

async function command(file, args, options = {}) {
  return await new Promise((resolve, reject) => {
    const child = spawn(file, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
    const stdout = [], stderr = [];
    child.stdout.on('data', chunk => stdout.push(chunk)); child.stderr.on('data', chunk => stderr.push(chunk));
    child.on('error', reject); child.on('close', code => resolve({ code, stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString() }));
  });
}

async function packageFile() {
  const configured = process.env.ORCA_SERVER_PACKAGE;
  const file = configured || path.join(os.tmpdir(), 'orca-server-linux-x64.tar.gz');
  if (!fs.existsSync(file)) {
    try {
      const response = await fetch(DOWNLOAD);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      await fsp.writeFile(file, Buffer.from(await response.arrayBuffer()), { mode: 0o600 });
    } catch (error) { throw new Error(`下载 Orca 服务端包失败：${error.message}`); }
  }
  const hash = crypto.createHash('sha256').update(await fsp.readFile(file)).digest('hex');
  if (hash !== SHA256) throw new Error('Orca 服务端包 sha256 校验失败');
  return file;
}

async function startOrcad(root, home) {
  const web = path.join(home, 'web');
  await fsp.mkdir(web, { recursive: true });
  await fsp.cp(path.join(root, 'orcad', 'out', 'mobile-web'), web, { recursive: true });
  await fsp.copyFile(path.join(web, 'index.html'), path.join(web, 'web-index.html'));
  const node = (await command('find', [path.join(root, 'runtimes'), '-name', 'node', '-type', 'f'])).stdout.trim().split('\n')[0];
  const child = spawn(node, [path.join(root, 'orcad', 'orcad.js'), '--port', '0', '--bind', '127.0.0.1', '--json', '--web-client-root', web], {
    env: { ...process.env, HOME: home, ORCA_USER_DATA: home }, stdio: ['ignore', 'pipe', 'pipe']
  });
  const ready = await new Promise((resolve, reject) => {
    let text = '';
    const timer = setTimeout(() => reject(new Error('orcad 启动超时')), 30000);
    child.stdout.on('data', chunk => {
      text += chunk;
      for (const line of text.split('\n').slice(0, -1)) {
        try { const value = JSON.parse(line); if (value.type === 'orca_server_ready') { clearTimeout(timer); resolve(value); return; } } catch { /* startup log */ }
      }
      text = text.split('\n').at(-1) || '';
    });
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('exit', code => { if (code) { clearTimeout(timer); reject(new Error(`orcad 退出 ${code}`)); } });
  });
  return { child, ready, endpoint: new URL(ready.endpoint) };
}

async function stop(child) {
  if (!child || child.killed || child.exitCode !== null) return;
  await new Promise(resolve => {
    const timer = setTimeout(resolve, 3000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
    child.kill('SIGTERM');
  });
}

let requestProtocol = 'http:';
function request(port, route, options = {}) {
  return new Promise((resolve, reject) => {
    const transport = requestProtocol === 'https:' ? https : http;
    const req = transport.request({ protocol: requestProtocol, host: '127.0.0.1', port, path: route, method: options.method || 'GET', headers: options.headers || {}, ...(requestProtocol === 'https:' ? { rejectUnauthorized: false } : {}) }, res => {
      const chunks = []; res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject); req.end(options.body || undefined);
  });
}

test('Orca gateway real HTTP/WS forwarding, isolation, secret revocation and redacted logs', async t => {
  let archive;
  try { archive = await packageFile(); } catch (error) {
    console.log(`[orca-e2e] skipped: ${error.message}`); t.skip(error.message); return;
  }
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'orca-e2e-'));
  const extracted = path.join(directory, 'extract'); await fsp.mkdir(extracted);
  const untar = await command('tar', ['-xzf', archive, '-C', extracted]);
  assert.equal(untar.code, 0);
  const root = path.join(extracted, (await fsp.readdir(extracted)).find(name => name.startsWith('orca-server-')));
  const [a, b] = await Promise.all([startOrcad(root, path.join(directory, 'a')), startOrcad(root, path.join(directory, 'b'))]);
  const users = [{ slug: 'alice' }, { slug: 'bob' }];
  const logs = [];
  const addressed = [];
  const routedMarkers = [];
  let gateway;
  let gatewayPort;
  const tlsDirectory = path.join(directory, 'tls'); await fsp.mkdir(tlsDirectory);
  const tlsKey = path.join(tlsDirectory, 'key.pem'), tlsCert = path.join(tlsDirectory, 'cert.pem');
  const tls = await command('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1', '-keyout', tlsKey, '-out', tlsCert]);
  assert.equal(tls.code, 0, tls.stderr);
  const server = https.createServer({ key: await fsp.readFile(tlsKey), cert: await fsp.readFile(tlsCert) }, async (req, res) => {
    const handled = await gateway.handle(req, res, new URL(req.url, `http://127.0.0.1:${gatewayPort}`), users);
    if (!handled && !res.writableEnded) { res.writeHead(404); res.end(); }
  });
  server.on('upgrade', (req, socket, head) => gateway.upgrade(req, socket, head, users));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); gatewayPort = server.address().port; requestProtocol = 'https:';
  const organization = { features: { orca: { enabled: true, users: ['*'], port: 6768 } }, server: { publicHost: `127.0.0.1:${gatewayPort}`, publicOrigin: `https://127.0.0.1:${gatewayPort}`, previewHost: 'preview.example.test' }, runtime: { uid: process.getuid?.() } };
  const address = { alice: { host: a.endpoint.hostname, port: Number(a.endpoint.port) }, bob: { host: b.endpoint.hostname, port: Number(b.endpoint.port) } };
  const node = (await command('find', [path.join(root, 'runtimes'), '-name', 'node', '-type', 'f'])).stdout.trim().split('\n')[0];
  const cli = path.join(root, 'orcad', 'out', 'cli', 'index.js');
  const deviceIds = {};
  const offerFor = (daemon, endpoint) => {
    const url = new URL(daemon.ready.pairing.url);
    const payload = JSON.parse(Buffer.from(url.searchParams.get('code'), 'base64url').toString());
    payload.endpoint = endpoint;
    url.searchParams.set('code', Buffer.from(JSON.stringify(payload)).toString('base64url'));
    return { pairingUrl: url.toString(), endpoint, deviceId: daemon.ready.pairing.deviceId || payload.pairedDeviceId };
  };
  const runtime = {
    address: async slug => { addressed.push(slug); routedMarkers.push({ slug, deviceId: deviceIds[slug] }); return address[slug]; },
    exec: async (slug, args) => {
      if (runtime.failPair) return { exitCode: 1, stdout: '' };
      const endpoint = args.find(value => String(value).startsWith('wss://'));
      const offer = offerFor(slug === 'alice' ? a : b, endpoint);
      deviceIds[slug] = offer.deviceId;
      return { exitCode: 0, stdout: JSON.stringify({ result: offer }) };
    },
    failPair: false,
  };
  const sessionUser = req => ({ user: users.find(user => String(req.headers.cookie || '').includes(`wp_sid=${user.slug[0]}`)) || null });
  gateway = createOrcaGateway({ organization, runtime, userFor: sessionUser, stateFile: path.join(directory, 'desktop.json'), log: line => logs.push(String(line)) });
  try {
    const aliceHeaders = { cookie: 'wp_sid=a' }, bobHeaders = { cookie: 'wp_sid=b' };
    const page = await request(gatewayPort, '/_wp/orca/web-index.html', { headers: aliceHeaders });
    assert.equal(page.status, 200); assert.match(page.body, /<html|<!doctype/i); assert.equal(page.headers['cache-control'], 'no-store'); assert.equal(page.headers['x-content-type-options'], 'nosniff');
    assert.equal(addressed.at(-1), 'alice');
    const pageB = await request(gatewayPort, '/_wp/orca/web-index.html', { headers: bobHeaders });
    assert.equal(pageB.status, 200); assert.equal(addressed.at(-1), 'bob');
    const asset = await request(gatewayPort, '/_wp/orca/assets/001cddc9694ecfee.js', { headers: aliceHeaders });
    assert.equal(asset.status, 200);
    const pair = await request(gatewayPort, '/_wp/orca/pair', { method: 'POST', headers: { ...aliceHeaders, origin: organization.server.publicOrigin } });
    assert.equal(pair.status, 200); const pairValue = JSON.parse(pair.body);
    assert.match(pairValue.webClientUrl, new RegExp(`/_wp/orca/`));
    const pairB = await request(gatewayPort, '/_wp/orca/pair', { method: 'POST', headers: { ...bobHeaders, origin: organization.server.publicOrigin } });
    assert.equal(pairB.status, 200);
    const pairBValue = JSON.parse(pairB.body);
    assert.notEqual(deviceIds.alice, deviceIds.bob);

    // A session cannot select another user's daemon by path, Host, or query
    // parameters. Every successful response remains Alice's daemon response.
    const addressedBeforeCrossUser = addressed.length;
    const crossUser = [
      ['/_wp/orca/bob/web-index.html', { ...aliceHeaders }],
      ['/_wp/orca/web-index.html?slug=bob', { ...aliceHeaders, host: 'bob.example.invalid' }],
      ['/_wp/orca/web-index.html?user=bob', { ...aliceHeaders, host: 'bob.example.invalid' }],
    ];
    for (const [route, headers] of crossUser) {
      const result = await request(gatewayPort, route, { headers });
      assert.ok([200, 404].includes(result.status));
      assert.doesNotMatch(result.body, new RegExp(deviceIds.bob.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    }
    assert.deepEqual(addressed.slice(addressedBeforeCrossUser), Array(addressed.length - addressedBeforeCrossUser).fill('alice'));
    assert.deepEqual(routedMarkers.slice(-3).map(marker => marker.deviceId), Array(3).fill(deviceIds.alice));

    const noSession = await request(gatewayPort, '/_wp/orca/web-index.html'); assert.equal(noSession.status, 302);
    const invalidSecret = await request(gatewayPort, '/_wp/orca-d/invalid/web-index.html'); assert.equal(invalidSecret.status, 404);
    const desktopGet = await request(gatewayPort, '/_wp/orca/desktop/pair', { headers: aliceHeaders }); assert.equal(desktopGet.status, 405);
    const desktopCsrf = await request(gatewayPort, '/_wp/orca/desktop/generate', { method: 'POST', headers: { ...aliceHeaders, origin: 'https://evil.example.test' } }); assert.equal(desktopCsrf.status, 403);
    const desktop = await request(gatewayPort, '/_wp/orca/desktop/pair', { method: 'POST', headers: { ...aliceHeaders, origin: organization.server.publicOrigin } });
    assert.equal(desktop.status, 200);
    const desktopValue = JSON.parse(desktop.body);
    const pairingText = desktopValue.pairingUrl;
    const pairingCode = pairingText && new URL(pairingText).searchParams.get('code');
    const desktopSecretPath = pairingCode && JSON.parse(Buffer.from(pairingCode, 'base64url').toString()).endpoint.match(/\/_wp\/orca-d\/[^/]+\//)?.[0];
    assert.ok(desktopSecretPath);
    const desktopCrossUser = await request(gatewayPort, `${desktopSecretPath}bob/web-index.html`);
    assert.ok([200, 404].includes(desktopCrossUser.status));
    assert.doesNotMatch(desktopCrossUser.body, new RegExp(deviceIds.bob.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    const macHome = path.join(directory, 'mac'); await fsp.mkdir(macHome, { recursive: true });
    const macName = `mac-e2e-${process.pid}-${Date.now()}`;
    const macEnv = { ...process.env, HOME: macHome, ORCA_USER_DATA: macHome, NODE_TLS_REJECT_UNAUTHORIZED: '0' };
    const mac = await command(node, [cli, 'environment', 'add', '--name', macName, '--pairing-code', pairingText, '--json'], { env: macEnv });
    const redact = value => String(value).replace(/orca:\/\/[^\s"}]+|wss?:\/\/[^\s"}]+/g, '[redacted]');
    assert.equal(mac.code, 0, redact(`${mac.stderr} ${mac.stdout}`));
    // This command asks the paired server for its index status, exercising the
    // desktop pairing over the gateway's WebSocket path.
    const macStatus = await command(node, [cli, 'search', '--index-status', '--environment', macName, '--json'], { env: macEnv });
    assert.equal(macStatus.code, 0, redact(`${macStatus.stderr} ${macStatus.stdout}`));
    runtime.failPair = true;
    const failedDesktopPair = await request(gatewayPort, '/_wp/orca/desktop/pair', { method: 'POST', headers: { ...aliceHeaders, origin: organization.server.publicOrigin } });
    assert.equal(failedDesktopPair.status, 503);
    const oldSecretStillWorks = await command(node, [cli, 'search', '--index-status', '--environment', macName, '--json'], { env: macEnv });
    assert.equal(oldSecretStillWorks.code, 0, redact(`${oldSecretStillWorks.stderr} ${oldSecretStillWorks.stdout}`));
    runtime.failPair = false;
    const desktopPage = await request(gatewayPort, `${desktopSecretPath}web-index.html`); assert.equal(desktopPage.status, 404); assert.equal(desktopPage.body, '');
    const desktopWsNoOrigin = await new Promise(resolve => {
      const socket = https.request({ host: '127.0.0.1', port: gatewayPort, path: `${desktopSecretPath}websocket`, rejectUnauthorized: false, headers: { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' } });
      socket.on('upgrade', response => { resolve(response.statusCode); response.destroy(); }); socket.on('response', response => { resolve(response.statusCode); response.resume(); }); socket.on('error', () => resolve(0)); socket.end();
    });
    assert.equal(desktopWsNoOrigin, 101);
    const desktopWsPreviewOrigin = await new Promise(resolve => {
      const socket = https.request({ host: '127.0.0.1', port: gatewayPort, path: `${desktopSecretPath}websocket`, rejectUnauthorized: false, headers: { origin: 'https://preview.example.test', connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' } });
      socket.on('upgrade', response => { resolve(response.statusCode); response.destroy(); }); socket.on('response', response => { resolve(response.statusCode); response.resume(); }); socket.on('error', () => resolve(0)); socket.end();
    });
    assert.notEqual(desktopWsPreviewOrigin, 101);
    // A session WS must complete a real 101 handshake. 401/403 are valid only
    // for the negative unauthenticated case below.
    const wsResult = await new Promise(resolve => {
      const socket = https.request({ host: '127.0.0.1', port: gatewayPort, path: '/_wp/orca/websocket', rejectUnauthorized: false, headers: { ...aliceHeaders, origin: organization.server.publicOrigin, connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' } });
      socket.on('upgrade', response => { resolve(response.statusCode); response.destroy(); }); socket.on('response', response => { resolve(response.statusCode); response.resume(); }); socket.on('error', () => resolve(0)); socket.end();
    });
    assert.equal(wsResult, 101);
    assert.equal(addressed.at(-1), 'alice');
    const wsPreviewOrigin = await new Promise(resolve => {
      const socket = https.request({ host: '127.0.0.1', port: gatewayPort, path: '/_wp/orca/websocket', rejectUnauthorized: false, headers: { ...aliceHeaders, origin: 'https://preview.example.test', connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' } });
      socket.on('upgrade', response => { resolve(response.statusCode); response.destroy(); }); socket.on('response', response => { resolve(response.statusCode); response.resume(); }); socket.on('error', () => resolve(0)); socket.end();
    });
    assert.notEqual(wsPreviewOrigin, 101);
    const addressedBeforeAnonymous = addressed.length;
    const wsNoSession = await new Promise(resolve => {
      const socket = https.request({ host: '127.0.0.1', port: gatewayPort, path: '/_wp/orca/websocket', rejectUnauthorized: false, headers: { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' } });
      socket.on('upgrade', () => resolve(101)); socket.on('response', response => { resolve(response.statusCode); response.resume(); }); socket.on('error', () => resolve(0)); socket.end();
    });
    assert.notEqual(wsNoSession, 101);
    assert.equal(addressed.length, addressedBeforeAnonymous);

    const revoke = await request(gatewayPort, '/_wp/orca/desktop/revoke', { method: 'POST', headers: { ...aliceHeaders, origin: organization.server.publicOrigin } });
    assert.equal(revoke.status, 200);
    const revoked = await request(gatewayPort, `${desktopSecretPath}web-index.html`); assert.equal(revoked.status, 404);
    const revokedMac = await command(node, [cli, 'search', '--index-status', '--environment', macName, '--json'], { env: macEnv });
    assert.notEqual(revokedMac.code, 0, redact(`${revokedMac.stderr} ${revokedMac.stdout}`));
    const getRevoke = await request(gatewayPort, '/_wp/orca/desktop/revoke', { headers: aliceHeaders }); assert.equal(getRevoke.status, 404);

    // The gateway logger is real and deliberately excludes all credentials and
    // pairing material.  Check the actual values obtained above never appear.
    assert.ok(logs.length > 0);
    const forbidden = [pairingText, pairingCode, desktopSecretPath.split('/')[3], pairValue.pairingUrl, pairBValue.pairingUrl, deviceIds.alice, deviceIds.bob].filter(Boolean);
    assert.ok(logs.every(line => forbidden.every(value => !line.includes(value))));
  } finally {
    await new Promise(resolve => server.close(resolve)); await Promise.all([stop(a.child), stop(b.child)]);
    await fsp.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
