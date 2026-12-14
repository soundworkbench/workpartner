/** Non-secret effective configuration of the existing single-organization deployment. */
export interface Organization {
  schemaVersion: 1;
  revision: string;
  organizationId: string;
  directory: string;
  /** Mounted organization.json path used for Kubernetes tier hot reload when configured. */
  organizationFile?: string;
  productName: { zh: string; en: string };
  displayName: string;
  server: { publicHost: string; publicOrigin: string; legacyHosts: string[]; previewHost: string; projectHost: string };
  identity: { provider: 'feishu'; callbackPath: string; admission: 'pilot-group' | 'unrestricted'; appSecretFile: string; appId: string; pilotChatId: string };
  model: { quickLineModel?: string; fallbackDefaults?: { claude: string; haiku: string }; codexProvider: string; baseUrl: string; keyPrefix: string; keyMode: 'exec' | 'pool'; defaultsFile: string; keyEnvironment: string; baseEnvironment: string; nextBaseUrl: string; catalog?: Record<'codex' | 'claude', { default?: string; id?: string; key?: string; name?: string; also?: string[] }[]> & { feishu?: { name: string; key: string; only?: string[] }[] }; userCatalog?: Record<string, Partial<Record<'codex' | 'claude', { default?: string; id?: string; key?: string; name?: string; also?: string[] }[]>>>; defaults: { codex?: string; claude: string; opus: string; sonnet: string; haiku: string; effort: string; language: string; claudePrefix: string }; provision: null | { container: string; command: string[]; keyPattern: string; models: string[] } };
  runtime: {
    /** Omitted selects Docker; Kubernetes defaults are applied by the consuming modules. */
    kind?: 'docker' | 'k8s';
    migration?: { ownersFile?: string; peerOrigin?: string };
    k8s?: {
      namespace?: string; systemNamespace?: string; systemContainer?: string; clusterDomain?: string;
      /** Optional resolver ndots (integer 1–15); omitted preserves cluster defaults. */
      dnsNdots?: number;
      storageClass?: string; dataVolumeSize?: string; newUserNodeSelector?: Record<string, string>;
      /** Same-named claims in system/user namespaces must expose the same shared filesystem. */
      sharedSkillsClaim?: string;
      memoryRequest?: string; cpuRequest?: string; userPriorityClass?: string;
      /** Main container only: memory/cpu override limits; memoryRequest/cpuRequest override requests.
       * Nonempty strings or finite numbers are stringified; invalid or omitted keys use global values on the next create. */
      userResources?: Record<string, { memory?: string | number; cpu?: string | number;
        memoryRequest?: string | number; cpuRequest?: string | number;
        tier?: 'standard' | 'open' | 'unlimited'; tasks?: number | null; taskMemoryMiB?: number }>;
      userImages?: Record<string, string>;
      gatewayResources?: { cpu?: string; memory?: string };
      imageConfigMap?: string; governingService?: string; requiredPolicies?: string[];
      publishedDirectory?: string; publishedFiles?: string[];
      apiTimeoutMs?: number; podStartTimeoutMs?: number; terminationGraceSeconds?: number;
      inspectCacheMs?: number; keepRunningIntervalMs?: number; loadGatewayExtension?: boolean;
      /** Background replacement of idle stale workspaces; 0 or unset disables it. */
      reconcileImagesIntervalMs?: number; reconcileExclude?: string[];
      /** File helper cache and staging lease durations, independent of inspectCacheMs. */
      cacheMs?: number; leaseTtlMs?: number;
      /** Prefer the mounted ServiceAccount; never commit a credential-bearing kubeconfig. */
      inCluster?: boolean | { server?: string; namespaceFile?: string; tokenFile?: string; caFile?: string };
      kubeconfigJson?: string | Record<string, unknown>;
      deploy?: {
        gatewayImage?: string; gatewayNodeSelector?: Record<string, string>;
        entry?: { mode: 'hostPort'; hostIP: string; hostPort: number }
          | { mode: 'clusterIP'; clusterIP: string };
        hostPaths?: { organization?: string; secure?: string; state?: string; usersFile?: string };
        egressExceptCidrs?: string[]; modelEgressSelector?: Record<string, string>;
        modelEgressEndpoint?: { address: string; port: number };
        newUserStorage?: { provisioner?: string; parameters?: Record<string, string> };
      };
    };
    modelContainer: string; nextImage: string; buildImage: string; baseImage: string; nextContainerPrefix: string; nextUserLabel: string;
    nextDirectory: string; nextModelKeyFile: string; nextMemory: number; nextPidsLimit: number; nextPort: number;
    packageDirectory: string; gatewayContainer: string; protectedUsers: string[]; rolloutData: string; rolloutSecure: string; rolloutKeyPrefix: string;
    project: string; image: string; gatewayImage: string; containerPrefix: string; userLabel: string;
    network: string; uid: number; memory: number; nanoCpus: number; pidsLimit: number;
    stateDirectory: string; gatewayPort: number; internalPort: number; webPort: number; gatewayOrigin: string; internalOrigin: string;
    localAddress: string; configDirectory: string; usersFile: string; usersDirectory: string;
    modelKeyFile: string; sessionKeyFile: string; secureDirectory: string; cookieFile: string;
    hostData: string; hostSecure: string; hostConfig: string;
  };
  appearance: { authorizationStyle?: string; brandDirectory: string; timezoneFallback: string; themeColor: string; avatarColor: string; gateway: Record<string, string>; copy?: Record<string, unknown> };
  market: { autoPublish: boolean; autoPublishPolicy: 'strict' | 'relaxed'; approvers: string[]; dauUsers: string[]; awardsUsers: string[]; trustedDomains: string[]; reservedPrefixes: string[]; protectedNames: string[]; sharedDirectory: string; containerDirectory: string; preinstalled: string[] };
  image: { officialSkillsArchive?: string; homeDirectory: string; instructions: string; legacyInstructions: string; skillTranslations: string; skills: string[] };
  mcpHub?: null | { url: string; name?: string; keyEnvironment: string; displayNames?: string; hidden?: string[];
    defaultCategory?: string; categories?: { zh: string; en: string }[];
    platform?: { id: string; name: { zh: string; en: string } };
    tools?: Record<string, { category?: string; platform?: { id: string; name: { zh: string; en: string } }; example?: { zh: string; en: string } }> };
  oauthMcp: OAuthMcpEntry[];
  bridge: { template: string; upgradeKeys?: { key: string; from?: (string | number | boolean)[] }[] };
  tools?: { legacyRollout?: string };
  myKey: { allow: string[]; publicBaseUrl: string; revealSeconds: number };
  codexAcp: CodexAcpConfig;
  features: { myKey: boolean; feishuAuthorization: boolean; feishuOnboarding: boolean; marketSkills: boolean; autoTitle: boolean; preview: boolean; orca: { enabled: boolean; users: string[]; port: number }; sleep: SleepConfig; aiScore: AiScoreConfig };
  extensions: { configFiles: string[]; gatewayModule: string };
  dataTools?: { catalog: string; blockedPrefixes?: string[]; legacyPassthrough?: string[]; usageAliases?: string[]; provider: {
    origin: string; tokenFile: string; orgIdEnvironment: string; orgSlugEnvironment: string;
    enabledEnvironment: string; verifiedEnvironment: string; overridesFile?: string;
    limitEnvironment: Record<'daily' | 'monthly' | 'call', string>;
    budgetPath: string; callPath: string; usagePath?: string;
    headers: Record<'token' | 'organization' | 'tag' | 'routeMax' | 'cost' | 'callId', string>;
  } };
}
/** Read locally shipped data and existing environment overrides; never reads credentials or writes profiles. */
export function resolveOrganization(environment?: NodeJS.ProcessEnv): Organization;
/** Return only the pre-existing public desktop fields. */
export function desktopPublicConfig(environment: NodeJS.ProcessEnv, packaged?: { PUBLIC_HOST?: unknown; MEEGLE_HOST?: unknown }): { PUBLIC_HOST: string; MEEGLE_HOST: string };
/** Non-secret release data before deployment overrides. */
export type OrganizationData = Omit<Organization, "server" | "runtime"> & { publicHost?: string; previewHost?: string; legacyHosts?: string[]; projectHost?: string; organizationFile?: string; runtime: Omit<Organization["runtime"], "hostData" | "hostSecure" | "hostConfig" | "modelContainer"> & { modelContainer: string | null } };
/** Read organization data without requiring deployment endpoints. */
export function organizationData(environment?: NodeJS.ProcessEnv): OrganizationData;
export function taskTier(resources?: { tier?: unknown; tasks?: unknown; taskMemoryMiB?: unknown }, warn?: (message: string) => void): {
  tier: 'standard' | 'open' | 'unlimited'; tasks: number | null; taskMemoryMiB: number;
};
/** Resolve next image startup variables without reading a credential. */
export function nextEnvironment(organization: OrganizationData, environment?: NodeJS.ProcessEnv, user?: string | { slug?: string; unionId?: string }): Record<string, string>;
/** Resolve and validate model defaults and the runtime browser catalog; slug appends that user's model.userCatalog entries. */
export function nextModelConfig(organization: OrganizationData, environment?: NodeJS.ProcessEnv, slug?: string): {
  quickLineModel?: string;
  fallbackDefaults?: { claude: string; haiku: string };
  defaults: Organization['model']['defaults'];
  catalog: Record<'codex' | 'claude', { id: string; key: string; name: string; also: string[] }[]> & { feishu?: FeishuModel[] };
};
export type FeishuModel = { name: string; key: string };
/** Validate model.catalog.feishu; with a slug, keep the entries open to that user and drop the person filter. */
export function feishuCatalog(entries: unknown, slug?: string): FeishuModel[] | undefined;
export interface OAuthMcpEntry {
  id: string;
  name: string;
  url: string;
  scope?: string;
  clientId?: string;
  autoRegister: boolean;
  users?: string[];
}
export function oauthMcpConfig(entries: unknown): OAuthMcpEntry[];
export function oauthMcpAllowed(entry: OAuthMcpEntry, user?: string | { slug?: string; unionId?: string }): boolean;
export function oauthMcpEnvValue(entries: OAuthMcpEntry[] | undefined, user?: string | { slug?: string; unionId?: string }): string | null;
export interface SleepConfig {
  enabled: boolean; users: string[]; exclude: string[]; idleReapMinutes: number; webSleepMinutes: number;
  deepSleepDays: number; noBridgeDeepSleepHours: number; scanIntervalMinutes: number;
}
export function sleepEnabledFor(config: SleepConfig | undefined, user?: string | { slug?: string }): boolean;
export interface AiScoreConfig { enabled: boolean; users: string[]; exclude: string[]; timezone: string; pushEnabled: boolean; pushTime: string; holidays: string[]; workdays: string[]; expectedScriptVersion: string; reviewThresholdPct: number; autoPopupDaily: boolean }
export function aiScoreEnabledFor(config: AiScoreConfig | { features?: { aiScore?: AiScoreConfig } } | undefined, user?: string | { slug?: string; unionId?: string }): boolean;
export interface CodexAcpModel { id: string; name: string; fast?: boolean }
export interface CodexAcpConfig {
  enabled: boolean;
  allow: string[];
  upstreamUrl: string;
  tokensDirectory: string;
  defaultModel: string;
  defaultEffort: 'low' | 'medium' | 'high';
  models: CodexAcpModel[];
}
export function codexAcpConfig(raw: unknown): CodexAcpConfig;
export function codexAcpPolicy(read?: (() => OrganizationData) | OrganizationData | CodexAcpConfig): CodexAcpConfig;
export function codexAcpAdmitted(org: (() => OrganizationData) | OrganizationData | CodexAcpConfig | undefined, user?: string | { slug?: string; unionId?: string }): boolean;
export function codexAcpEnvValue(org: (() => OrganizationData) | OrganizationData | CodexAcpConfig | undefined, user?: string | { slug?: string; unionId?: string }): string | null;
