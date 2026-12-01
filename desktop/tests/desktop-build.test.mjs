import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import yaml from 'js-yaml';
import { preflight, prepareArtifact, requiresEncryption } from '../scripts/build-desktop.mjs';
import { transformArtifact } from '../scripts/artifact-crypto.mjs';

async function fixture(t, target) {
  const workspace = await mkdtemp(join(tmpdir(), 'desktop-artifact-test-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const release = join(workspace, 'desktop/release');
  const installer = target === 'mac' ? 'Fixture Desktop-1.0-arm64.dmg' : 'Fixture Desktop Setup 1.0.exe';
  const bytes = randomBytes(8192);
  await mkdir(release, { recursive: true });
  await writeFile(join(release, installer), bytes);
  return { workspace, release, installer, bytes, upload: join(workspace, 'upload') };
}

test('encryption is mandatory for private profiles even when explicitly disabled', () => {
  for (const profile of ['default', 'stage', 'prod']) {
    for (const requested of ['true', 'false']) {
      const encrypted = profile !== 'default' || requested === 'true';
      assert.equal(requiresEncryption(profile, requested), encrypted);
      const env = { BRAND_PROFILE: profile, ENCRYPT_ARTIFACT: requested,
        DESKTOP_BRAND_REPO: 'fixture', DESKTOP_BRAND_DEPLOY_KEY: 'fixture' };
      if (encrypted) assert.throws(() => preflight(env), /passphrase/);
      else assert.equal(preflight(env), false);
      assert.equal(preflight({ ...env, DESKTOP_ARTIFACT_PASSPHRASE: 'fixture' }), encrypted);
    }
  }
  assert.throws(() => requiresEncryption('unknown', 'false'));
  assert.throws(() => requiresEncryption('default', ''));
  assert.throws(() => preflight({ BRAND_PROFILE: 'stage', ENCRYPT_ARTIFACT: 'false', DESKTOP_ARTIFACT_PASSPHRASE: 'fixture' }), /Brand secrets/);
});

test('private artifacts contain only authenticated ciphertext, with installers and checksums inside the tar', async t => {
  for (const target of ['mac', 'win']) {
    for (const profile of ['default', 'stage', 'prod']) {
      const { workspace, release, installer, bytes, upload } = await fixture(t, target);
      await prepareArtifact(workspace, target, profile, profile === 'default' ? 'true' : 'false', 'fixture-passphrase');
      const expected = `workpartner-desktop-${target === 'mac' ? 'mac-arm64' : 'win-x64'}.tar.enc`;
      assert.deepEqual(await readdir(upload), [expected]);
      assert.equal(existsSync(release), false);
      const tar = join(workspace, 'decrypted.tar');
      await transformArtifact('decrypt', join(upload, expected), tar, 'fixture-passphrase');
      const output = join(workspace, 'extracted');
      await mkdir(output);
      execFileSync('tar', ['-xf', tar, '-C', output]);
      assert.deepEqual((await readdir(output)).sort(), [installer, 'SHA256SUMS.txt'].sort());
      assert.deepEqual(await readFile(join(output, installer)), bytes);
      assert.equal(await readFile(join(output, 'SHA256SUMS.txt'), 'utf8'), `${createHash('sha256').update(bytes).digest('hex')}  ${installer}\n`);
    }
  }
});

test('only explicit neutral builds may upload plaintext', async t => {
  const { workspace, release, installer, bytes, upload } = await fixture(t, 'mac');
  await prepareArtifact(workspace, 'mac', 'default', 'false', '');
  assert.deepEqual((await readdir(upload)).sort(), [installer, 'SHA256SUMS.txt'].sort());
  assert.deepEqual(await readFile(join(upload, installer)), bytes);
  assert.equal(existsSync(release), false);
});

test('missing passphrase and ambiguous installers fail closed', async t => {
  const { workspace, release, upload } = await fixture(t, 'win');
  await assert.rejects(prepareArtifact(workspace, 'win', 'stage', 'false', ''), /passphrase/);
  assert.equal(existsSync(upload), false);
  await writeFile(join(release, 'Extra.exe'), 'fixture');
  await assert.rejects(prepareArtifact(workspace, 'win', 'prod', 'false', 'fixture'), /exactly one/);
  assert.equal(existsSync(upload), false);
  assert.equal(existsSync(release), false);
});

test('manual workflow restricts secrets, runners, upload paths and unconditional cleanup', async () => {
  const source = await readFile(new URL('../../.github/workflows/desktop-build.yml', import.meta.url), 'utf8');
  const workflow = yaml.load(source);
  assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch']);
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  const inputs = workflow.on.workflow_dispatch.inputs;
  assert.deepEqual(inputs.target.options, ['mac', 'win', 'both']);
  assert.equal(inputs.target.default, 'both');
  assert.deepEqual(inputs.brand_profile.options, ['default', 'stage', 'prod']);
  assert.equal(inputs.brand_profile.default, 'default');
  assert.equal(inputs.encrypt_artifact.type, 'boolean');
  assert.equal(inputs.encrypt_artifact.default, true);
  assert.deepEqual(Object.keys(workflow.jobs), ['build-mac', 'build-win']);
  for (const target of ['mac', 'win']) {
    const job = workflow.jobs[`build-${target}`], steps = job.steps;
    assert.equal(job['runs-on'], target === 'mac' ? 'macos-15' : 'windows-latest');
    assert.equal(job.if, `inputs.target == '${target}' || inputs.target == 'both'`);
    assert.deepEqual(job.env, { BUILD_TARGET: target, BRAND_PROFILE: '${{ inputs.brand_profile }}', ENCRYPT_ARTIFACT: '${{ inputs.encrypt_artifact }}' });
    assert.equal(steps[0].with['persist-credentials'], false);
    assert.equal(steps[1].uses, 'actions/setup-node@v4');
    assert.equal(steps[1].with['node-version'], '22');
    const brand = steps.find(step => step.run === 'node desktop/scripts/apply-brand-repo.mjs');
    assert.equal(brand.if, "inputs.brand_profile != 'default'");
    assert.deepEqual(Object.keys(brand.env).sort(), ['DESKTOP_BRAND_DEPLOY_KEY', 'DESKTOP_BRAND_REPO']);
    const artifact = steps.findIndex(step => step.run?.endsWith(' artifact'));
    const cleanup = steps.findIndex(step => step.run?.endsWith(' cleanup'));
    const upload = steps.findIndex(step => step.uses === 'actions/upload-artifact@v4');
    assert.equal(steps[artifact].if, undefined);
    assert.equal(steps[cleanup].if, 'always()');
    assert.ok(artifact < cleanup && cleanup < upload);
    assert.equal(steps[upload].if, undefined);
    assert.deepEqual(steps[upload].with, { name: `workpartner-desktop-${target === 'mac' ? 'mac-arm64' : 'win-x64'}`,
      path: 'upload/', 'if-no-files-found': 'error', 'retention-days': 3 });
    for (const step of steps) {
      assert.ok(!step['continue-on-error']);
      if (step.run) assert.match(step.run, /^node desktop\/scripts\/(?:build-desktop\.mjs (?:preflight|install|build|artifact|cleanup)|apply-brand-repo\.mjs)$/);
      for (const [name, value] of Object.entries(step.env ?? {})) assert.equal(value, '${{ secrets.' + name + ' }}');
    }
  }
  // Workflow content is generic: no repository URLs, domains or literal credentials.
  assert.doesNotMatch(source, /https?:\/\/|git@|BEGIN .*PRIVATE KEY|defaultGatewayUrl|productName|displayName/);
});
