import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { applyBrandRepo, injectBrand, privateDirectory, quietRun, removeTree } from '../scripts/apply-brand-repo.mjs';
import { cleanup } from '../scripts/build-desktop.mjs';

async function fixture(t) {
  const base = await mkdtemp(join(tmpdir(), 'brand-test-'));
  t.after(() => removeTree(base));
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

function readonlyCheckout(repo) {
  const pack = join(repo, '.git/objects/pack');
  mkdirSync(pack, { recursive: true });
  for (const suffix of ['idx', 'pack']) {
    const file = join(pack, `pack-fixture.${suffix}`);
    writeFileSync(file, 'fixture pack');
    chmodSync(file, 0o444);
  }
  for (const path of [pack, join(repo, '.git/objects'), join(repo, '.git'), repo]) chmodSync(path, 0o500);
}

test('removeTree deletes read-only trees and dangling links without touching link targets', async t => {
  const { base } = await fixture(t);
  const tree = join(base, 'tree'), outside = join(base, 'outside');
  readonlyCheckout(outside);
  await mkdir(tree);
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  await symlink(outside, join(tree, 'linked'), linkType);
  await symlink(join(base, 'missing'), join(tree, 'dangling'), linkType);
  readonlyCheckout(tree);
  const outsideFile = join(outside, '.git/objects/pack/pack-fixture.idx');
  const mode = statSync(outsideFile).mode;
  const directoryMode = statSync(outside).mode;
  await removeTree(tree);
  await removeTree(tree);
  assert.equal(existsSync(tree), false);
  assert.equal(readFileSync(outsideFile, 'utf8'), 'fixture pack');
  assert.equal(statSync(outsideFile).mode, mode);
  assert.equal(statSync(outside).mode, directoryMode);
  await removeTree(outside);
  assert.equal(existsSync(outside), false);
});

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
  readonlyCheckout(join(temp, 'repo'));
  const keyFile = join(temp, 'deploy-key');
  await writeFile(keyFile, 'fixture key');
  chmodSync(keyFile, 0o444);
  if (process.platform === 'win32') {
    const user = quietRun('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      '[System.Security.Principal.WindowsIdentity]::GetCurrent().Name']).toString().trim();
    quietRun('icacls.exe', [keyFile, '/inheritance:r', '/grant:r', `${user}:R`]);
  }
  for (const path of [join(desktop, 'dist'), join(desktop, 'release'), join(workspace, 'upload')]) await mkdir(path);
  for (const path of [join(desktop, 'dist'), join(desktop, 'release'), join(desktop, 'brand/default')]) readonlyCheckout(path);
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
    assert.equal(result.stderr, 'PREFLIGHT_FAILED\n');
    assert.ok(!result.stderr.includes('PRIVATE_FIXTURE_KEY'));
    assert.ok(!result.stderr.includes('private.example.test'));
    assert.equal(existsSync(privateDirectory(workspace, base)), false);
  }
});

test('CLI failures print only fixed phase codes, including failures containing secrets and paths', async t => {
  for (const phase of ['KEY_ACL_FAILED', 'CLONE_FAILED', 'APPLY_FAILED', 'CLEANUP_FAILED']) {
    const { base, repo, workspace } = await fixture(t);
    const temp = privateDirectory(workspace, base);
    const loader = join(base, 'failure-loader.mjs');
    const secret = `PRIVATE_FIXTURE_KEY git@private.example.test:fixture/repo.git ${temp}`;
    if (phase === 'APPLY_FAILED') {
      await writeFile(join(repo, 'desktop/resolve-brand.mjs'), `throw new Error(${JSON.stringify(secret)});`);
    }
    await writeFile(loader, `
      import childProcess from 'node:child_process';
      import fsPromises from 'node:fs/promises';
      import { cpSync, chmodSync, mkdirSync, writeFileSync } from 'node:fs';
      import { basename, join } from 'node:path';
      import { syncBuiltinESMExports } from 'node:module';
      const phase = ${JSON.stringify(phase)};
      const fail = () => { throw new Error(${JSON.stringify(secret)}); };
      const originalRun = childProcess.execFileSync;
      childProcess.execFileSync = (command, args, options) => {
        if (command !== 'git') return originalRun(command, args, options);
        cpSync(${JSON.stringify(repo)}, args.at(-1), { recursive: true });
        (${readonlyCheckout.toString()})(args.at(-1));
        if (phase === 'CLONE_FAILED') fail();
        return Buffer.alloc(0);
      };
      const originalWrite = fsPromises.writeFile, originalRm = fsPromises.rm;
      fsPromises.writeFile = async (path, ...args) => {
        const result = await originalWrite(path, ...args);
        if (phase === 'KEY_ACL_FAILED' && basename(path) === 'deploy-key') fail();
        return result;
      };
      fsPromises.rm = async (path, ...args) => {
        if (phase === 'CLEANUP_FAILED' && path === ${JSON.stringify(temp)}) fail();
        return originalRm(path, ...args);
      };
      syncBuiltinESMExports();
    `);
    const result = spawnSync(process.execPath, ['--import', pathToFileURL(loader).href,
      fileURLToPath(new URL('../scripts/apply-brand-repo.mjs', import.meta.url))], {
      cwd: workspace, encoding: 'utf8', env: { ...process.env, RUNNER_TEMP: base, BRAND_PROFILE: 'stage',
        DESKTOP_BRAND_REPO: 'git@private.example.test:fixture/repo.git', DESKTOP_BRAND_DEPLOY_KEY: 'PRIVATE_FIXTURE_KEY' },
    });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, `${phase}\n`);
    if (phase === 'CLEANUP_FAILED') await cleanup(workspace, base);
    assert.equal(existsSync(temp), false);
  }
});

test('injection restricts the deploy key and cleans read-only clones on success, resolver failure and clone failure', async t => {
  const { base, repo, workspace, target } = await fixture(t);
  const previous = [process.env.DESKTOP_BRAND_REPO, process.env.DESKTOP_BRAND_DEPLOY_KEY];
  process.env.DESKTOP_BRAND_REPO = 'git@private.example.test:fixture/repo.git';
  process.env.DESKTOP_BRAND_DEPLOY_KEY = 'PRIVATE_FIXTURE_KEY';
  t.after(() => {
    for (const [index, name] of ['DESKTOP_BRAND_REPO', 'DESKTOP_BRAND_DEPLOY_KEY'].entries()) {
      if (previous[index] === undefined) delete process.env[name]; else process.env[name] = previous[index];
    }
  });
  const temp = privateDirectory(workspace, base);
  let clones = 0;
  let failClone = false;
  const run = (command, args, options) => {
    if (command !== 'git') return quietRun(command, args, options);
    clones++;
    assert.deepEqual(args.slice(0, 8), ['clone', '--quiet', '--depth', '1', '--single-branch', '--no-tags', '--', process.env.DESKTOP_BRAND_REPO]);
    assert.equal(args.at(-1), join(temp, 'repo'));
    assert.equal(readFileSync(join(temp, 'deploy-key'), 'utf8'), 'PRIVATE_FIXTURE_KEY\n');
    if (process.platform !== 'win32') assert.equal(statSync(join(temp, 'deploy-key')).mode & 0o777, 0o600);
    for (const flag of ['StrictHostKeyChecking=accept-new', 'IdentitiesOnly=yes', 'BatchMode=yes', 'UserKnownHostsFile=']) {
      assert.ok(options.env.GIT_SSH_COMMAND.includes(flag));
    }
    assert.equal(options.env.DESKTOP_BRAND_DEPLOY_KEY, undefined);
    assert.equal(options.env.DESKTOP_BRAND_REPO, undefined);
    cpSync(repo, args.at(-1), { recursive: true });
    readonlyCheckout(args.at(-1));
    if (failClone) throw new Error('PRIVATE_FIXTURE_MARKER');
  };
  await injectBrand(workspace, 'stage', base, run);
  assert.equal(existsSync(temp), false);
  assert.equal(existsSync(join(target, 'resources/stage-badge')), true);
  await writeFile(join(repo, 'desktop/resolve-brand.mjs'), `throw new Error('PRIVATE_FIXTURE_MARKER')`);
  await assert.rejects(injectBrand(workspace, 'prod', base, run), { message: 'APPLY_FAILED' });
  assert.equal(existsSync(temp), false);
  failClone = true;
  await assert.rejects(injectBrand(workspace, 'prod', base, run), { message: 'CLONE_FAILED' });
  assert.equal(existsSync(temp), false);
  assert.equal(clones, 3);
});
