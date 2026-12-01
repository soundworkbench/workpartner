import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { applyBrandRepo, injectBrand, privateDirectory } from '../scripts/apply-brand-repo.mjs';
import { cleanup } from '../scripts/build-desktop.mjs';

async function fixture(t) {
  const base = await mkdtemp(join(tmpdir(), 'brand-test-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const repo = join(base, 'private'), workspace = join(base, 'workspace');
  const desktop = join(workspace, 'desktop'), target = join(desktop, 'brand/default');
  await mkdir(join(repo, 'desktop/resources/nested'), { recursive: true });
  await mkdir(join(target, 'resources'), { recursive: true });
  await writeFile(join(target, 'brand.json'), JSON.stringify({
    productName: 'WorkPartner', loginOrigins: ['https://login.example.test'], extraDefault: true,
  }));
  await writeFile(join(repo, 'desktop/resources/nested/icon.png'), 'fixture icon');
  await writeFile(join(repo, 'desktop/resolve-brand.mjs'), `
    console.error('PRIVATE_FIXTURE_MARKER');
    console.log(JSON.stringify({ productName: 'Fixture Desktop', displayName: 'Fixture',
      defaultGatewayUrl: 'https://gateway.example.test', profile: process.argv[2] }));
  `);
  await writeFile(join(repo, 'desktop/stage-icons.mjs'), `
    import { writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    console.log('PRIVATE_FIXTURE_MARKER');
    writeFileSync(join(process.argv[2], 'stage-badge'), 'stage');
  `);
  return { base, repo, workspace, desktop, target };
}

test('brand merge preserves defaults, copies nested resources and badges stage only', async t => {
  for (const profile of ['stage', 'prod']) {
    const { repo, desktop, target } = await fixture(t);
    await applyBrandRepo(repo, desktop, profile);
    assert.deepEqual(JSON.parse(await readFile(join(target, 'brand.json'), 'utf8')), {
      productName: 'Fixture Desktop', displayName: 'Fixture', defaultGatewayUrl: 'https://gateway.example.test',
      loginOrigins: ['https://login.example.test'], extraDefault: true, profile: profile === 'stage' ? 'stage' : '',
    });
    assert.equal(await readFile(join(target, 'resources/nested/icon.png'), 'utf8'), 'fixture icon');
    assert.equal(existsSync(join(target, 'resources/stage-badge')), profile === 'stage');
  }
});

test('stage icon helper is optional; malformed brand data and helper failures are fatal', async t => {
  const { repo, desktop } = await fixture(t);
  await rm(join(repo, 'desktop/stage-icons.mjs'));
  await applyBrandRepo(repo, desktop, 'stage');
  for (const result of ['[]', 'null', 'invalid']) {
    await writeFile(join(repo, 'desktop/resolve-brand.mjs'), `console.log(${JSON.stringify(result)})`);
    await assert.rejects(applyBrandRepo(repo, desktop, 'prod'));
  }
  await writeFile(join(repo, 'desktop/resolve-brand.mjs'), `throw new Error('PRIVATE_FIXTURE_MARKER')`);
  await assert.rejects(applyBrandRepo(repo, desktop, 'prod'), error => !error.message.includes('PRIVATE_FIXTURE_MARKER'));
});

test('brand resources cannot smuggle symbolic links into packaged applications', async t => {
  const { base, repo, desktop } = await fixture(t);
  const source = join(base, 'outside');
  await mkdir(source);
  await symlink(source, join(repo, 'desktop/resources/linked'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(applyBrandRepo(repo, desktop, 'prod'), /symbolic links/);
});

test('default injection needs no secrets; private paths must stay outside the workspace', async t => {
  const { base, workspace } = await fixture(t);
  await injectBrand(workspace, 'default');
  assert.throws(() => privateDirectory(workspace, workspace));
  assert.throws(() => privateDirectory(workspace, 'relative'));
  assert.equal(privateDirectory(workspace, base), join(base, 'workpartner-desktop-private'));
});

test('cleanup removes private keys, checkouts and intermediate build files but preserves upload', async t => {
  const { base, workspace, desktop } = await fixture(t);
  const temp = privateDirectory(workspace, base);
  await mkdir(join(temp, 'repo'), { recursive: true });
  await writeFile(join(temp, 'deploy-key'), 'fixture key');
  for (const path of [join(desktop, 'dist'), join(desktop, 'release'), join(workspace, 'upload')]) await mkdir(path);
  await cleanup(workspace, base);
  await cleanup(workspace, base);
  for (const path of [temp, join(desktop, 'dist'), join(desktop, 'release'), join(desktop, 'brand/default')]) {
    assert.equal(existsSync(path), false);
  }
  assert.equal(existsSync(join(workspace, 'upload')), true);
});

test('missing or invalid secrets fail without logging repository addresses or key material', async t => {
  const { base, workspace } = await fixture(t);
  for (const [repo, key] of [['', ''], ['https://private.example.test/fixture', 'PRIVATE_FIXTURE_KEY']]) {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/apply-brand-repo.mjs', import.meta.url))], {
      cwd: workspace, encoding: 'utf8', env: { ...process.env, RUNNER_TEMP: base, BRAND_PROFILE: 'stage',
        DESKTOP_BRAND_REPO: repo, DESKTOP_BRAND_DEPLOY_KEY: key },
    });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.ok(!result.stderr.includes('PRIVATE_FIXTURE_KEY'));
    assert.ok(!result.stderr.includes('private.example.test'));
    assert.equal(existsSync(privateDirectory(workspace, base)), false);
  }
});

test('subprocess failure after key creation immediately removes the key and private checkout', async t => {
  const { base, workspace } = await fixture(t);
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/apply-brand-repo.mjs', import.meta.url))], {
    cwd: workspace, encoding: 'utf8', env: { ...process.env, PATH: base, RUNNER_TEMP: base, BRAND_PROFILE: 'stage',
      DESKTOP_BRAND_REPO: 'git@private.example.test:fixture/repo.git', DESKTOP_BRAND_DEPLOY_KEY: 'PRIVATE_FIXTURE_KEY' },
  });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, 'Brand injection failed; verify profile and brand secrets.\n');
  assert.equal(existsSync(privateDirectory(workspace, base)), false);
});
