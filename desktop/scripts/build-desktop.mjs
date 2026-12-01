import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, lstat, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { childEnvironment, privateDirectory, quietRun } from './apply-brand-repo.mjs';
import { transformArtifact } from './artifact-crypto.mjs';

export function requiresEncryption(profile, requested) {
  if (!['default', 'stage', 'prod'].includes(profile) || !['true', 'false'].includes(requested)) {
    throw new Error('Invalid build inputs');
  }
  return profile !== 'default' || requested === 'true';
}

export function preflight(env = process.env) {
  const encrypted = requiresEncryption(env.BRAND_PROFILE, env.ENCRYPT_ARTIFACT);
  if (encrypted && !env.DESKTOP_ARTIFACT_PASSPHRASE) throw new Error('Artifact passphrase is required');
  if (env.BRAND_PROFILE !== 'default' && (!env.DESKTOP_BRAND_REPO || !env.DESKTOP_BRAND_DEPLOY_KEY)) {
    throw new Error('Brand secrets are required');
  }
  return encrypted;
}

function targetInfo(target) {
  if (target === 'mac') return { suffix: 'mac-arm64', extension: '.dmg' };
  if (target === 'win') return { suffix: 'win-x64', extension: '.exe' };
  throw new Error('Invalid build target');
}

function safeComponent(value) {
  if (typeof value !== 'string' || !value || /[\x00-\x1f<>:"/\\|?*]/.test(value)
    || /[. ]$/.test(value) || value.startsWith('-')) throw new Error('Invalid installer name');
  return value;
}

export async function buildInstaller(workspace, target) {
  targetInfo(target);
  const desktop = join(workspace, 'desktop');
  const release = join(desktop, 'release');
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  // cmd.exe is needed for npm.cmd on Windows. Arguments here are fixed, never brand values.
  const npmRun = args => quietRun(npm, args, {
    cwd: desktop, shell: process.platform === 'win32',
    env: { ...childEnvironment(), CSC_IDENTITY_AUTO_DISCOVERY: 'false', WP_DESKTOP_OUTPUT: 'release' },
  });
  await rm(release, { recursive: true, force: true });
  try {
    npmRun(['run', 'package', '--', ...(target === 'mac' ? ['--mac', 'dir', '--arm64'] : ['--win', 'nsis', '--x64']), '--publish', 'never']);
  } catch { throw new Error('PACKAGE_FAILED'); }
  if (target === 'mac') {
    const brand = JSON.parse(await readFile(join(desktop, 'brand/default/brand.json'), 'utf8'));
    const pkg = JSON.parse(await readFile(join(desktop, 'package.json'), 'utf8'));
    const name = safeComponent(brand.productName), version = safeComponent(pkg.version);
    const hybridPrefix = 'installer-hybrid';
    try {
      quietRun('hdiutil', ['makehybrid', '-hfs', '-hfs-volume-name', name, '-o', join(release, hybridPrefix), join(release, 'mac-arm64')]);
    } catch { throw new Error('DMG_HYBRID_FAILED'); }
    // hdiutil may append an image extension. Use the file it actually created.
    const hybrids = (await readdir(release)).filter(file => file === hybridPrefix || file.startsWith(hybridPrefix + '.'));
    if (hybrids.length !== 1 || !(await lstat(join(release, hybrids[0]))).isFile()) throw new Error('DMG_HYBRID_FAILED');
    const intermediate = join(release, hybrids[0]);
    try {
      quietRun('hdiutil', ['convert', intermediate, '-format', 'UDZO', '-o', join(release, `${name}-${version}-arm64.dmg`)]);
    } catch (error) { throw new Error(`DMG_CONVERT_FAILED:${error.reason}`); }
    await rm(intermediate, { force: true });
  }
}

export async function prepareArtifact(workspace, target, profile, requested, passphrase = process.env.DESKTOP_ARTIFACT_PASSPHRASE) {
  const { suffix, extension } = targetInfo(target);
  const encrypted = requiresEncryption(profile, requested);
  if (encrypted && !passphrase) throw new Error('Artifact passphrase is required');
  const release = join(workspace, 'desktop/release'), upload = join(workspace, 'upload');
  const staging = join(release, 'artifact');
  const tar = join(release, 'artifact.tar');
  await rm(upload, { recursive: true, force: true });
  try {
    const installers = (await readdir(release)).filter(name => name.endsWith(extension));
    if (installers.length !== 1) throw new Error('Expected exactly one installer');
    const installer = safeComponent(installers[0]), source = join(release, installer);
    const info = await lstat(source);
    if (!info.isFile() || !info.size) throw new Error('Installer is missing or invalid');
    await mkdir(staging);
    await copyFile(source, join(staging, installer));
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(source)) hash.update(chunk);
    await writeFile(join(staging, 'SHA256SUMS.txt'), `${hash.digest('hex')}  ${installer}\n`);
    await mkdir(upload);
    if (encrypted) {
      quietRun('tar', ['-cf', tar, '-C', staging, '--', installer, 'SHA256SUMS.txt']);
      await transformArtifact('encrypt', tar, join(upload, `workpartner-desktop-${suffix}.tar.enc`), passphrase);
    } else {
      await copyFile(join(staging, installer), join(upload, installer));
      await copyFile(join(staging, 'SHA256SUMS.txt'), join(upload, 'SHA256SUMS.txt'));
    }
    // Upload is a separate step and cannot run until this deletion succeeds.
    await rm(release, { recursive: true, force: true });
  } catch (error) {
    await rm(upload, { recursive: true, force: true });
    throw error;
  } finally { await rm(release, { recursive: true, force: true }); }
}

export async function cleanup(workspace, runnerTemp = process.env.RUNNER_TEMP) {
  // Attempt every deletion even if an earlier one fails (e.g. a locked file).
  const paths = [privateDirectory(workspace, runnerTemp), ...['release', 'dist', 'brand/default'].map(p => join(workspace, 'desktop', p))];
  const results = await Promise.allSettled(paths.map(path => rm(path, { recursive: true, force: true, maxRetries: 3 })));
  if (results.some(result => result.status === 'rejected')) throw new Error('Private file cleanup failed');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const workspace = process.cwd(), mode = process.argv[2], target = process.env.BUILD_TARGET;
    if (mode === 'preflight') preflight();
    else if (mode === 'install') {
      quietRun(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['ci', '--no-fund', '--no-audit'],
        { cwd: join(workspace, 'desktop'), shell: process.platform === 'win32' });
    } else if (mode === 'build') await buildInstaller(workspace, target);
    else if (mode === 'artifact') await prepareArtifact(workspace, target, process.env.BRAND_PROFILE, process.env.ENCRYPT_ARTIFACT);
    else if (mode === 'cleanup') await cleanup(workspace);
    else throw new Error('Invalid operation');
  } catch (error) {
    const phase = /^(?:PACKAGE_FAILED|DMG_HYBRID_FAILED|DMG_CONVERT_FAILED:(?:FILE_NOT_FOUND|FILE_EXISTS|RESOURCE_UNAVAILABLE|RESOURCE_BUSY|NOT_PERMITTED|PERMISSION_DENIED|INVALID_ARGUMENT|NOT_RECOGNIZED|DEVICE_UNAVAILABLE|NO_SPACE|UNKNOWN))$/.test(error.message) ? error.message : 'FAILED';
    console.error(`Desktop operation ${phase}; verify inputs, secrets and build prerequisites.`);
    process.exitCode = 1;
  }
}
