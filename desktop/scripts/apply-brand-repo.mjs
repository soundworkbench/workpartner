import { execFileSync } from 'node:child_process';
import { chmod, cp, lstat, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export function childEnvironment() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('DESKTOP_') || key === 'GIT_SSH_COMMAND') delete env[key];
  }
  return env;
}

export function quietRun(command, args, options = {}) {
  try {
    return execFileSync(command, args, {
      env: childEnvironment(), stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024,
      windowsHide: true, ...options,
    });
  } catch (failure) {
    // Classify only fixed OS diagnostics. Never propagate raw subprocess output.
    const diagnostics = [
      ['No such file or directory', 'FILE_NOT_FOUND'], ['File exists', 'FILE_EXISTS'],
      ['Resource temporarily unavailable', 'RESOURCE_UNAVAILABLE'], ['Resource busy', 'RESOURCE_BUSY'],
      ['Operation not permitted', 'NOT_PERMITTED'], ['Permission denied', 'PERMISSION_DENIED'],
      ['Invalid argument', 'INVALID_ARGUMENT'], ['not recognized', 'NOT_RECOGNIZED'],
      ['Device not configured', 'DEVICE_UNAVAILABLE'], ['No space left', 'NO_SPACE'],
    ];
    const stderr = String(failure.stderr ?? '');
    const error = new Error('Desktop subprocess failed');
    error.reason = diagnostics.find(([needle]) => stderr.includes(needle))?.[1] ?? 'UNKNOWN';
    throw error;
  }
}

async function rejectLinks(path) {
  const info = await lstat(path);
  if (info.isSymbolicLink()) throw new Error('Brand files must not be symbolic links');
  if (info.isDirectory()) {
    for (const name of await readdir(path)) await rejectLinks(join(path, name));
  } else if (!info.isFile()) throw new Error('Unsupported brand file');
}

function windowsUser(run) {
  return run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    '[System.Security.Principal.WindowsIdentity]::GetCurrent().Name']).toString().trim();
}

export async function removeTree(targetPath, run = quietRun) {
  async function makeWritable(path) {
    try {
      const info = await lstat(path);
      // Never chmod or traverse links: their targets may be outside this tree.
      if (info.isSymbolicLink()) return;
      if (info.isDirectory()) {
        await chmod(path, 0o700);
        for (const name of await readdir(path)) await makeWritable(join(path, name));
      } else if (info.isFile()) {
        if (process.platform === 'win32' && basename(path) === 'deploy-key') {
          // The SSH key may retain the read-only ACL from an interrupted injection.
          run('icacls.exe', [path, '/grant:r', `${windowsUser(run)}:F`]);
        }
        await chmod(path, 0o600);
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  await makeWritable(targetPath);
  await rm(targetPath, { recursive: true, force: true, maxRetries: 3 });
}

export async function applyBrandRepo(brandRepo, desktopDir, profile) {
  if (!['stage', 'prod'].includes(profile)) throw new Error('Invalid brand profile');
  const source = join(brandRepo, 'desktop');
  await rejectLinks(source);
  const output = quietRun(process.execPath, [join(source, 'resolve-brand.mjs'), profile === 'stage' ? 'stage' : ''],
    { cwd: brandRepo, maxBuffer: 1024 * 1024 });
  const brand = JSON.parse(output.toString('utf8'));
  if (!brand || Array.isArray(brand) || typeof brand !== 'object') throw new Error('Invalid brand configuration');
  const target = join(desktopDir, 'brand/default');
  const defaults = JSON.parse(await readFile(join(target, 'brand.json'), 'utf8'));
  await writeFile(join(target, 'brand.json'), JSON.stringify({ ...defaults, ...brand }, null, 2) + '\n');
  await cp(join(source, 'resources'), join(target, 'resources'), { recursive: true });
  if (profile === 'stage') {
    const script = join(source, 'stage-icons.mjs');
    try { await lstat(script); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    quietRun(process.execPath, [script, join(target, 'resources')], { cwd: brandRepo });
  }
}

export function privateDirectory(workspace, runnerTemp) {
  if (!runnerTemp || !isAbsolute(runnerTemp)) throw new Error('Runner temporary directory is required');
  const temp = resolve(runnerTemp, 'workpartner-desktop-private');
  const rel = relative(resolve(workspace), temp);
  if (!rel || (!rel.startsWith('..' + (process.platform === 'win32' ? '\\' : '/')) && !isAbsolute(rel))) {
    throw new Error('Private checkout must be outside the workspace');
  }
  return temp;
}

export async function injectBrand(workspace, profile, runnerTemp = process.env.RUNNER_TEMP, run = quietRun) {
  if (profile === 'default') return;
  let phase = 'PREFLIGHT_FAILED', temp;
  try {
    if (!['stage', 'prod'].includes(profile)) throw new Error('Invalid brand profile');
    const repo = process.env.DESKTOP_BRAND_REPO, key = process.env.DESKTOP_BRAND_DEPLOY_KEY;
    if (!repo || !key) throw new Error('Brand secrets are required');
    // Only SSH URLs are accepted; do not allow local paths or credential-bearing HTTPS URLs.
    if (!/^(?:[\w.-]+@[\w.-]+:[\w./-]+|ssh:\/\/[\w.-]+@[\w.-]+(?::\d+)?\/[\w./-]+)$/.test(repo)) {
      throw new Error('An SSH repository URL is required');
    }
    const privatePath = privateDirectory(workspace, runnerTemp);
    await mkdir(privatePath, { mode: 0o700 });
    temp = privatePath;
    const keyFile = join(temp, 'deploy-key');
    phase = 'KEY_ACL_FAILED';
    await writeFile(keyFile, key.endsWith('\n') ? key : key + '\n', { mode: 0o600, flag: 'wx' });
    if (process.platform === 'win32') {
      const user = windowsUser(run);
      run('icacls.exe', [keyFile, '/inheritance:r', '/grant:r', `${user}:R`]);
    } else { await chmod(keyFile, 0o600); }
    const quote = value => "'" + value.replaceAll('\\', '/').replaceAll("'", "'\\''") + "'";
    const ssh = `ssh -i ${quote(keyFile)} -o StrictHostKeyChecking=accept-new -o IdentitiesOnly=yes -o BatchMode=yes -o UserKnownHostsFile=${quote(join(temp, 'known-hosts'))}`;
    const checkout = join(temp, 'repo');
    phase = 'CLONE_FAILED';
    run('git', ['clone', '--quiet', '--depth', '1', '--single-branch', '--no-tags', '--', repo, checkout],
      { env: { ...childEnvironment(), GIT_SSH_COMMAND: ssh, GIT_TERMINAL_PROMPT: '0' } });
    phase = 'CLEANUP_FAILED';
    await removeTree(keyFile, run);
    phase = 'APPLY_FAILED';
    await applyBrandRepo(checkout, join(workspace, 'desktop'), profile);
  } catch { throw new Error(phase); }
  finally {
    if (temp) {
      try { await removeTree(temp, run); }
      catch { throw new Error('CLEANUP_FAILED'); }
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { await injectBrand(process.cwd(), process.env.BRAND_PROFILE); }
  catch (error) {
    const phase = ['PREFLIGHT_FAILED', 'KEY_ACL_FAILED', 'CLONE_FAILED', 'APPLY_FAILED', 'CLEANUP_FAILED']
      .includes(error.message) ? error.message : 'FAILED';
    console.error(phase);
    process.exitCode = 1;
  }
}
