import os from 'node:os';
import { createRequire } from 'node:module';
import { createK8sRuntime } from './k8s.mjs';
import { organizationData, desktopEnabledFor, codexAcpEnvValue } from '../organization/resolve.mjs';

// Keep the runtime factory synchronous while loading Docker only when selected (Node 24 require(ESM)).
const require = createRequire(import.meta.url);

/** Select the configured runtime at startup; omitted kind preserves Docker deployments.
 * Runtime methods are asynchronous; inspect returns normalized state and address returns {host, port} or null.
 * Kubernetes inspect also includes StatefulSet replicas (null when absent) and annotations ({} when absent).
 * Kubernetes ensureTier(slug) reconciles only the personal tier ConfigMap, preserving the running Pod and template.
 * create(user, {modelConfig}) uses the configured image and limits; exec/execNamed return {exitCode, stdout, stderr, logs}.
 * logs preserves stdout/stderr frame order; createTimeout and timeout control exec creation and start separately.
 * Incomplete output frames are ignored unless strictOutput is true or maxOutputBytes is supplied.
 * Detached exec returns a null exitCode. runOnce accepts {name, image, entrypoint, cmd, timeoutMs}.
 * File paths are relative to the personal data root; putFiles accepts [{path, content, mode}].
 * Its optional cleanup paths return an opaque lease to pass to removeFiles(slug, paths, lease) after use.
 * This retains staging ownership and cleanup across a worker's filesystem changes.
 */
export function createRuntime(organization, overrides = {}) {
  const { runtime: r, model = {} } = organization;
  const kind = r.kind === undefined ? 'docker' : r.kind;
  const orca = organization.features?.orca?.enabled ? {
    ...organization.features.orca,
    publicHost: organization.server?.publicHost || organization.publicHost,
    addressPrefix: '/_wp/orca/',
  } : undefined;
  const sharedSkills = organization.features?.marketSkills ? {
    ...(kind === 'k8s' ? { claim: r.k8s?.sharedSkillsClaim ?? 'workpartner-shared-skills' }
      : { host: `${r.hostData}${organization.market.sharedDirectory}` }),
    container: organization.market.containerDirectory, preinstalled: organization.market.preinstalled,
  } : undefined;
  const oauthMcp = organization.oauthMcp?.length ? organization.oauthMcp : undefined;
  const sleep = organization.features?.sleep;
  const desktopAdmission = user => {
    return desktopEnabledFor(organizationData, user);
  };
  const codexAcpFor = user => codexAcpEnvValue(organizationData, user);
  if (kind === 'k8s') return createK8sRuntime({
    ...r.k8s, sharedSkills, orca, oauthMcp, image: r.nextImage, containerPrefix: r.nextContainerPrefix, userLabel: r.nextUserLabel,
    modelKeyFile: r.nextModelKeyFile, port: r.nextPort, uid: r.uid,
    secureDir: r.secureDirectory, keyPrefix: model.keyPrefix,
    organizationFile: organization.organizationFile,
    modelBaseUrl: model.baseUrl ? new URL(model.baseUrl).href : undefined, modelBaseEnvironment: model.baseEnvironment, sleep,
    memory: r.nextMemory, nanoCpus: r.nanoCpus, desktopEnabledFor: desktopAdmission, codexAcpFor, ...overrides,
  });
  if (kind !== 'docker') throw new Error(`Unsupported runtime kind: ${kind}`);
  const { createDockerRuntime } = require('./docker.mjs');
  return createDockerRuntime({
    sharedSkills, orca, oauthMcp, sleep, self: os.hostname(), modelContainer: r.modelContainer, modelBaseUrl: model.baseUrl ? new URL(model.baseUrl).href : undefined, modelBaseEnvironment: model.baseEnvironment,
    image: r.nextImage, containerPrefix: r.nextContainerPrefix, userLabel: r.nextUserLabel,
    modelKeyFile: r.nextModelKeyFile, port: r.nextPort, uid: r.uid,
    dataDir: r.nextDirectory, hostData: `${r.hostData}${r.nextDirectory}`,
    usersDir: r.usersDirectory, hostUsers: `${r.hostData}/users`, secureDir: r.secureDirectory,
    hostSecure: r.hostSecure, keyPrefix: model.keyPrefix,
    memory: r.nextMemory, nanoCpus: r.nanoCpus, pidsLimit: r.nextPidsLimit,
    desktopEnabledFor: desktopAdmission, codexAcpFor, ...overrides,
  });
}

/** Legacy containers only support operations independent of next-runtime image, mounts and networks. */
export function createLegacyRuntime(organization, overrides = {}) {
  if (organization.runtime.kind === 'k8s') {
    const unavailable = async () => {
      const error = new Error('LegacyRuntimeUnavailable');
      error.name = error.code = 'LegacyRuntimeUnavailable';
      throw error;
    };
    return Object.fromEntries(['putFiles', 'readFile', 'removeFiles', 'exec', 'stop', 'remove', 'address'].map(name => [name, unavailable]));
  }
  const runtime = createRuntime(organization, {
    ...overrides, containerPrefix: organization.runtime.containerPrefix, dataDir: organization.runtime.usersDirectory,
  });
  const { putFiles, readFile, removeFiles, exec, stop, remove } = runtime;
  return { putFiles, readFile, removeFiles, exec, stop, remove,
    address: async (slug, port, existing) => {
      if (existing === undefined) throw new Error('Legacy runtime does not support address lookup without an existing endpoint');
      return runtime.address(slug, port, existing);
    },
  };
}
