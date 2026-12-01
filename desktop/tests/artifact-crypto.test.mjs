import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { transformArtifact } from '../scripts/artifact-crypto.mjs';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'artifact-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, input: join(dir, 'input'), encrypted: join(dir, 'encrypted'), output: join(dir, 'output') };
}

test('streaming encryption round trips empty, Unicode and large binary files with random salts', async t => {
  for (const data of [Buffer.alloc(0), Buffer.from('Desktop artifact \u2603'), randomBytes(8 * 1024 * 1024 + 17)]) {
    const { dir, input, encrypted, output } = await fixture(t);
    await writeFile(input, data);
    await transformArtifact('encrypt', input, encrypted, 'fixture-passphrase');
    await transformArtifact('encrypt', input, join(dir, 'second'), 'fixture-passphrase');
    assert.notDeepEqual(await readFile(encrypted), await readFile(join(dir, 'second')));
    await transformArtifact('decrypt', encrypted, output, 'fixture-passphrase');
    assert.deepEqual(await readFile(output), data);
  }
});

test('wrong passwords, modified headers, ciphertext and tags never publish plaintext', async t => {
  const { dir, input, encrypted, output } = await fixture(t);
  await writeFile(input, randomBytes(128 * 1024));
  await transformArtifact('encrypt', input, encrypted, 'fixture-passphrase');
  await assert.rejects(transformArtifact('decrypt', encrypted, output, 'wrong-passphrase'));
  const original = await readFile(encrypted);
  for (const index of [0, 8, 24, 36, original.length - 1]) {
    const changed = Buffer.from(original);
    changed[index] ^= 1;
    await writeFile(encrypted, changed);
    await assert.rejects(transformArtifact('decrypt', encrypted, output, 'fixture-passphrase'));
    assert.equal(existsSync(output), false);
    assert.deepEqual((await readdir(dir)).sort(), ['encrypted', 'input']);
  }
  for (const bytes of [0, 20, 51, original.length - 1]) {
    await writeFile(encrypted, original.subarray(0, bytes));
    await assert.rejects(transformArtifact('decrypt', encrypted, output, 'fixture-passphrase'));
  }
});

test('invalid modes, missing passwords and existing destinations fail without data loss', async t => {
  const { input, encrypted, output } = await fixture(t);
  await writeFile(input, 'keep');
  await writeFile(output, 'keep output');
  await assert.rejects(transformArtifact('encrypt', input, encrypted, ''));
  await assert.rejects(transformArtifact('invalid', input, encrypted, 'password'));
  await assert.rejects(transformArtifact('encrypt', input, input, 'password'));
  await assert.rejects(transformArtifact('encrypt', input, output, 'password'));
  assert.equal(await readFile(input, 'utf8'), 'keep');
  assert.equal(await readFile(output, 'utf8'), 'keep output');
});

test('CLI reads the password only from the environment and emits generic errors', async t => {
  const { input, encrypted, output } = await fixture(t);
  const cli = fileURLToPath(new URL('../scripts/artifact-crypto.mjs', import.meta.url));
  await writeFile(input, 'fixture payload');
  const run = (args, password) => spawnSync(process.execPath, [cli, ...args], {
    encoding: 'utf8', env: { ...process.env, DESKTOP_ARTIFACT_PASSPHRASE: password },
  });
  assert.equal(run(['encrypt', input, encrypted], 'fixture-passphrase').status, 0);
  assert.equal(run(['decrypt', encrypted, output], 'fixture-passphrase').status, 0);
  const failed = run(['decrypt', encrypted, output + '-failed'], 'wrong-passphrase');
  assert.equal(failed.status, 1);
  assert.equal(failed.stdout, '');
  for (const privateText of [input, encrypted, 'wrong-passphrase', 'fixture payload']) {
    assert.ok(!failed.stderr.includes(privateText));
  }
  assert.equal(existsSync(output + '-failed'), false);
});
