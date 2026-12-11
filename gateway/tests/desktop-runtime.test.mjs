import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { desktopEnabledFor } from '../organization/resolve.mjs';
import { createDockerRuntime } from '../runtime/docker.mjs';
import { createK8sRuntime } from '../runtime/k8s.mjs';
import { createAionui } from '../aionui.mjs';

const user = { slug: 'person-a', unionId: 'union-a', name: 'Test' };

test('desktopEnabledFor matches allow entries and fails closed', () => {
  const read = value => value;
  assert.equal(desktopEnabledFor(read({ desktop: { enabled: true, allow: [user.slug] } }), user), true);
  assert.equal(desktopEnabledFor(read({ desktop: { enabled: true, allow: ['someone-else'] } }), user), false);
  assert.equal(desktopEnabledFor(read({ desktop: { enabled: false, allow: ['*'] } }), user), false);
  assert.equal(desktopEnabledFor(read({}), user), false);
});

function tempRuntime(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-runtime-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'data')); fs.mkdirSync(path.join(dir, 'secure'));
  fs.writeFileSync(path.join(dir, 'secure', 'model-person-a.key'), 'key');
  return dir;
}

test('Docker runtime injects WP_DESKTOP_ENABLED only when enabled', async t => {
  const dir = tempRuntime(t), requests = [];
  const docker = async (method, route, body) => {
    requests.push({ method, route, body });
    return { status: 201, body: Buffer.from('') };
  };
  const runtime = createDockerRuntime({ docker, image: 'img', modelBaseUrl: 'https://model', secureDir: path.join(dir, 'secure'),
    hostSecure: path.join(dir, 'secure'), hostData: path.join(dir, 'data'), dataDir: path.join(dir, 'data'), keyPrefix: 'model-', uid: null });
  for (const options of [{ desktopEnabled: true }, { desktopEnabled: false }, {}]) {
    requests.length = 0;
    await runtime.create(user, options);
    const env = requests.find(request => request.route.startsWith('/containers/create')).body.Env;
    assert.equal(env.includes('WP_DESKTOP_ENABLED=1'), options.desktopEnabled === true);
  }
});

test('Kubernetes runtime injects WP_DESKTOP_ENABLED only when enabled', async t => {
  const dir = tempRuntime(t), created = [];
  const client = {
    namespace: 'ns',
    async get(route) {
      if (route.includes('/configmaps/workpartner-images')) return { data: { 'images.json': JSON.stringify({ img: 'sha' }) } };
      if (route.includes('/networkpolicies/')) return {};
      return null;
    },
    async create(_route, object) { created.push(object); return object; },
    async patch(_route, object) { return object; },
  };
  const runtime = createK8sRuntime({ client, namespace: 'ns', storageClass: 'sc', image: 'img', secureDir: path.join(dir, 'secure'), keyPrefix: 'model-', uid: 1001 });
  for (const options of [{ desktopEnabled: true }, { desktopEnabled: false }, {}]) {
    created.length = 0;
    await runtime.create(user, options);
    const statefulSet = created.find(object => object.kind === 'StatefulSet');
    const env = statefulSet.spec.template.spec.containers[0].env;
    assert.equal(env.some(item => item.name === 'WP_DESKTOP_ENABLED' && item.value === '1'), options.desktopEnabled === true);
  }
});

test('createAionui marks a container stale when desktopEnabled flips', async t => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', () => {});
  const dir = tempRuntime(t), passDir = path.join(dir, 'passes'); fs.mkdirSync(passDir);
  fs.writeFileSync(path.join(passDir, 'aionui-person-a.pass'), 'pass');
  let enabled = false, env = [], creates = 0, removes = 0;
  const info = () => ({ exists: true, running: false, image: 'img', imageId: 'sha', env, name: 'container', address: null });
  const runtime = {
    inspect: async () => info(), imageId: async () => 'sha', ensureIsolation: async () => {}, ensureTier: async () => {},
    remove: async () => { removes++; }, create: async () => { creates++; }, start: async () => {}, address: async () => null,
  };
  const aionui = createAionui({ runtime, image: 'img', secretDir: passDir, desktopEnabled: () => enabled, owns: () => true, maxJobs: 1, waitTimeoutMs: 1 });
  const settled = async () => { while (aionui.pending(user.slug)) await new Promise(resolve => setTimeout(resolve, 0)); };
  await aionui.upstream(user);
  await settled();
  assert.equal(creates, 0); assert.equal(removes, 0);
  enabled = true;
  await aionui.upstream(user);
  await settled();
  assert.equal(creates, 1); assert.equal(removes, 1);
  env = ['WP_DESKTOP_ENABLED=1']; enabled = true;
  await aionui.upstream(user);
  await settled();
  assert.equal(creates, 1); assert.equal(removes, 1);
  enabled = false;
  await aionui.upstream(user);
  await settled();
  assert.equal(creates, 2); assert.equal(removes, 2);
  aionui.close();
});
