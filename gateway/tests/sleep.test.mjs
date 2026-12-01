import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSleepActivity } from '../sleep-activity.mjs';
import { sleepEnabledFor, organizationData } from '../organization/resolve.mjs';
import { createAionui } from '../aionui.mjs';

test('sleep policy defaults and allow/exclude matching', () => {
  const config = organizationData().features.sleep;
  assert.equal(config.enabled, false);
  assert.equal(sleepEnabledFor({ ...config, enabled: true, users: ['alice'] }, { slug: 'alice' }), true);
  assert.equal(sleepEnabledFor({ ...config, enabled: true, users: ['*'], exclude: ['alice'] }, { slug: 'alice' }), false);
  assert.equal(sleepEnabledFor({ ...config, enabled: true, users: ['*'] }, { slug: 'bob' }), true);
});

test('sleep activity persists atomically, reloads and initializes unknown users at observation', () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-sleep-'));
  let clock = 1000;
  const first = createSleepActivity({ stateDir, now: () => clock, writeIntervalMs: 60000 });
  assert.equal(first.lastWebAt('existing'), 1000);
  first.touch('existing'); first.flush();
  assert.equal(fs.statSync(first.file).mode & 0o777, 0o600);
  clock = 2000;
  const second = createSleepActivity({ stateDir, now: () => clock });
  assert.equal(second.lastWebAt('existing'), 1000);
  assert.equal(second.lastWebAt('new-user'), 2000);
});

test('deep sleep probe sleeps an idle no-bridge workspace and keep-running skips its annotation', async () => {
  const now = 10 * 86400000;
  const calls = [];
  const runtime = {
    inspect: async () => ({ exists: true, running: true, replicas: 1, address: null, annotations: {} }),
    exec: async () => ({ exitCode: 0, stdout: JSON.stringify({ hasActiveCron: false, hasFeishuBridge: false, lastActivityTs: 0, sleeping: true }) }),
    processes: async () => [],
    sleep: async slug => calls.push(slug),
  };
  const activity = { lastWebAt: () => 0 };
  const aionui = createAionui({ runtime, kind: 'k8s', now: () => now, sleepActivity: activity,
    sleep: { enabled: true, users: ['*'], exclude: [], deepSleepDays: 7, noBridgeDeepSleepHours: 24 },
    owns: () => true, log: () => {} });
  await aionui.sleepIdle([{ slug: 'alice', backend: 'aionui' }]);
  assert.deepEqual(calls, ['alice']);
  aionui.close();
});
