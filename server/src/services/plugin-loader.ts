import { resolveBundledPluginRuntimeLoader } from "./bundled-plugin-runtime.js";
import { finishServiceShutdown } from "../shutdown.js";
/**
 * PluginLoader — discovery, installation, and runtime activation of plugins.
 *
 * This service is the entry point for the plugin system's I/O boundary:
 *
 * 1. **Discovery** — Scans the local plugin directory
 *    (`~/.paperclip/plugins/`) and `node_modules` for packages matching
 *    the `paperclip-plugin-*` naming convention. Aggregates results with
 *    path-based deduplication.
 *
 * 2. **Installation** — `installPlugin()` downloads from npm (or reads a
 *    local path), validates the manifest, checks capability consistency,
 *    and persists the install record.
 *
 * 3. **Runtime activation** — `activatePlugin()` wires up a loaded plugin
 *    with all runtime services: resolves its entrypoint, builds
 *    capability-gated host handlers, spawns a worker process, syncs job
 *    declarations, registers event subscriptions, and discovers tools.
 *
 * 4. **Shutdown** — `shutdownAll()` gracefully stops all active workers
 *    and unregisters runtime hooks.
 *
 * @see PLUGIN_SPEC.md §8 — Plugin Discovery
 * @see PLUGIN_SPEC.md §10 — Package Contract
 * @see PLUGIN_SPEC.md §12 — Process Model
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, lstat, mkdir, readdir, readFile, realpath, rename, rm, stat } from "node:fs/promises";
import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual, promisify } from "node:util";
import type { Db } from "@paperclipai/db";
import { PLUGIN_RPC_ERROR_CODES } from "@paperclipai/plugin-sdk";
import type {
  PaperclipPluginManifestV1,
  PluginLauncherDeclaration,
  PluginRecord,
  PluginUiSlotDeclaration,
} from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";
import { pluginManifestValidator } from "./plugin-manifest-validator.js";
import { pluginCapabilityValidator } from "./plugin-capability-validator.js";
import { pluginRegistryService } from "./plugin-registry.js";
import { announcePluginManifestChange } from "./plugin-manifest-revision.js";
import type { PluginWorkerManager, WorkerStartOptions, WorkerToHostHandlers } from "./plugin-worker-manager.js";
import type { PluginEventBus } from "./plugin-event-bus.js";
import type { PluginJobScheduler } from "./plugin-job-scheduler.js";
import type { PluginJobStore } from "./plugin-job-store.js";
import type { PluginToolDispatcher } from "./plugin-tool-dispatcher.js";
import type { PluginLifecycleManager } from "./plugin-lifecycle.js";
import { pluginDatabaseService } from "./plugin-database.js";
import type { DistributionPlugin } from "./distribution-plugin-catalog.js";
import { resolveBundledCatalogRoot } from "./bundled-plugins.js";
import { collectSecretRefPaths } from "./json-schema-secret-refs.js";
import { managedPluginWorkerEnvGrant } from "./managed-plugin-worker-env.js";
import { createWorkScheduler } from "./work-scheduler.js";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, "../../..");
export const BUNDLED_LOCAL_PLUGIN_ROOT = path.join(REPO_ROOT, "packages", "plugins");
export const STANDALONE_BUNDLED_PLUGIN_ROOT = path.join(BUNDLED_LOCAL_PLUGIN_ROOT, "sandbox-providers");
export const LOCAL_PLUGIN_AUTOBUILD_TIMEOUT_MS = 120_000;
const STANDALONE_BUNDLED_PLUGIN_SDK_PACKAGE = "@paperclipai/plugin-sdk";

/** Logger for module-level helpers that run outside the loader closure. */
const moduleLog = logger.child({ service: "plugin-loader" });

// ---------------------------------------------------------------------------
// Manifest dynamic-import cache-bust
// ---------------------------------------------------------------------------

/**
 * Load a plugin manifest module via dynamic `import()`, cache-busting on the
 * file's content digest so that rebuilds during install/upgrade are observed
 * without a host restart.
 *
 * Node's ESM loader keys cached modules by absolute specifier (URL). A bare
 * `import('/.../manifest.js')` therefore returns the originally-imported
 * module for the lifetime of the process, even if the file on disk has been
 * rebuilt — every install/upgrade silently uses the stale manifest.
 *
 * Appending `?digest=<sha256>` to a `file://` URL is an ESM-spec-compliant
 * way to make the specifier change when (and only when) the file's bytes
 * change: unchanged files keep the same URL → the cached import is reused →
 * no perf regression; changed files get a fresh URL → a fresh import → the
 * new manifest contents win.
 *
 * The key must be content-derived, not mtime-derived. `npm pack` normalizes
 * every tar entry mtime to a fixed epoch, so an upgrade stage can replace a
 * module with different bytes that carry the SAME mtime as the file they
 * replace. An mtime-keyed URL is then identical, Node serves the cached OLD
 * module, and the upgrade reports the old version as installed. A digest key
 * makes the cache-bust independent of filesystem timestamp behavior.
 *
 * Returns the raw module's default export (or the module itself if there is
 * no default), unvalidated. Validation is the caller's responsibility.
 *
 * Exported so the regression tests in `plugin-loader.test.ts` can exercise
 * the cache-bust properties directly without spinning up the full install
 * pipeline.
 *
 * Host bugs this fixes: (1) plugin manifest re-import hits ESM cache and
 * silently keeps serving the pre-rebuild manifest; (2) an mtime-keyed URL
 * served the OLD module after an upgrade whose staged files kept the same
 * (normalized) mtime.
 */
export async function loadManifestModule(
  manifestPath: string,
): Promise<unknown> {
  // Content digest of the module bytes — see the npm-pack mtime-normalization
  // note above for why the cache key must not be the mtime.
  const bytes = await readFile(manifestPath);
  const digest = createHash("sha256").update(bytes).digest("hex");
  const url = `${pathToFileURL(manifestPath).href}?digest=${digest}`;
  const mod = (await import(url)) as Record<string, unknown>;
  // The manifest may be the default export or the module namespace itself
  return mod["default"] ?? mod;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/**
 * Naming convention for npm-published Paperclip plugins.
 * Packages matching this pattern are considered Paperclip plugins.
 *
 * @see PLUGIN_SPEC.md §10 — Package Contract
 */
export const NPM_PLUGIN_PACKAGE_PREFIX = "paperclip-plugin-";

/**
 * Default local plugin directory.  The loader scans this directory for
 * locally-installed plugin packages.
 *
 * @see PLUGIN_SPEC.md §8.1 — On-Disk Layout
 */
export const DEFAULT_LOCAL_PLUGIN_DIR = path.join(
  os.homedir(),
  ".paperclip",
  "plugins",
);

const DEV_TSX_LOADER_PATH = path.resolve(__dirname, "../../../cli/node_modules/tsx/dist/loader.mjs");

/**
 * Model-provider API keys that sandbox-provider plugins (e.g.
 * `@paperclipai/plugin-kubernetes`) are allowed to read from the
 * server's process environment so they can inject them into per-run
 * pod Secrets. All other host env vars remain stripped from plugin
 * workers (see `PluginWorkerManager.spawnProcess`). The passthrough
 * is gated on the plugin manifest declaring
 * `environment.drivers.register` — non-sandbox plugins never receive
 * these keys.
 */
const ADAPTER_ENV_PASSTHROUGH = [
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "GOOGLE_API_KEY",
  "GEMINI_API_KEY",
  "OPENROUTER_API_KEY",
];

/**
 * In-cluster Kubernetes service-discovery vars. A sandbox-provider plugin that
 * runs in-cluster (e.g. `@paperclipai/plugin-kubernetes` with inCluster=true)
 * builds its API client via `KubeConfig.loadFromCluster()`, which reads these
 * to construct the apiserver URL. Without them the worker fails with "Invalid
 * URL" at lease acquisition. The CA + token are files under
 * /var/run/secrets/kubernetes.io/serviceaccount and are readable directly.
 * Gated, like ADAPTER_ENV_PASSTHROUGH, on environment-driver registration.
 */
const K8S_IN_CLUSTER_ENV_PASSTHROUGH = [
  "KUBERNETES_SERVICE_HOST",
  "KUBERNETES_SERVICE_PORT",
  "KUBERNETES_SERVICE_PORT_HTTPS",
];

/**
 * Each first-party sandbox provider's documented credential fallback env
 * var. Environment rows may omit `config.apiKey` (managed/platform-
 * provisioned rows always do — see `managed-environments.ts`), in which
 * case the provider reads its documented process env var. That fallback
 * executes inside the plugin worker, whose environment is scrubbed, so
 * the deployment-level var must be forwarded explicitly.
 *
 * Keyed by the installed npm package name and cross-checked against the
 * manifest's declared driver key — but name and manifest are both
 * plugin-authored, so neither is proof of identity on its own. The gate
 * therefore also requires a trusted install origin: a registry install
 * (`packagePath` null — the `@paperclipai` scope is project-controlled at
 * the registry), or a local path inside the repo/bundled plugin catalog,
 * which ships inside the release image and is as trusted as the server
 * code itself. An operator-added local plugin directory can claim any
 * name and driver key and still receives nothing.
 */
const SANDBOX_PROVIDER_CREDENTIAL_ENV_PASSTHROUGH: Record<
  string,
  { driverKey: string; envVars: readonly string[] }
> = {
  "@paperclipai/plugin-boxd": { driverKey: "boxd", envVars: ["BOXD_API_KEY"] },
  "@paperclipai/plugin-createos": { driverKey: "createos", envVars: ["CREATEOS_API_KEY"] },
  "@paperclipai/plugin-daytona": { driverKey: "daytona", envVars: ["DAYTONA_API_KEY"] },
  "@paperclipai/plugin-e2b": { driverKey: "e2b", envVars: ["E2B_API_KEY"] },
  "@paperclipai/plugin-exe-dev": { driverKey: "exe-dev", envVars: ["EXE_API_KEY"] },
  "@paperclipai/plugin-novita-sandbox": { driverKey: "novita", envVars: ["NOVITA_API_KEY"] },
};

export function buildPluginWorkerEnv(input: {
  manifest: Pick<PaperclipPluginManifestV1, "capabilities"> & {
    environmentDrivers?: ReadonlyArray<{ driverKey: string }>;
  };
  packageName?: string;
  /** Local install path (`PluginRecord.packagePath`); null for registry installs. */
  packagePath?: string | null;
  /** Selected image distribution verified during managed package activation. */
  verifiedDistribution?: Pick<DistributionPlugin, "workerCredentialEnv">;
  /** Test seam; defaults to the repo plugin tree and the bundled catalog root. */
  trustedLocalPluginRoots?: readonly string[];
  grantedEnvVars?: readonly string[];
  instanceInfo: { deploymentMode?: string | null; deploymentExposure?: string | null };
  processEnv?: NodeJS.ProcessEnv;
}): Record<string, string> {
  const processEnv = input.processEnv ?? process.env;
  const env: Record<string, string> = {
    PAPERCLIP_DEPLOYMENT_MODE: input.instanceInfo.deploymentMode ?? "",
    PAPERCLIP_DEPLOYMENT_EXPOSURE: input.instanceInfo.deploymentExposure ?? "",
  };
  for (const key of input.grantedEnvVars ?? []) {
    const value = processEnv[key];
    if (value && value.trim().length > 0) env[key] = value;
  }
  const canRegisterEnvironmentDrivers = Array.isArray(input.manifest.capabilities)
    && input.manifest.capabilities.includes("environment.drivers.register");
  if (!canRegisterEnvironmentDrivers) return env;

  const trustedLocalRoots = input.trustedLocalPluginRoots
    ?? [BUNDLED_LOCAL_PLUGIN_ROOT, resolveBundledCatalogRoot(processEnv)];
  const installOriginTrusted =
    input.packagePath == null
    || trustedLocalRoots.some((root) => isPathWithin(root, path.resolve(input.packagePath as string)));
  const credentialEntry = installOriginTrusted && input.packageName
    ? SANDBOX_PROVIDER_CREDENTIAL_ENV_PASSTHROUGH[input.packageName]
    : undefined;
  const credentialKeys =
    credentialEntry
      && (input.manifest.environmentDrivers ?? []).some(
        (driver) => driver.driverKey === credentialEntry.driverKey,
      )
      ? credentialEntry.envVars
      : [];
  for (const key of [
    ...ADAPTER_ENV_PASSTHROUGH,
    ...K8S_IN_CLUSTER_ENV_PASSTHROUGH,
    ...credentialKeys,
    ...(input.verifiedDistribution?.workerCredentialEnv ?? []),
  ]) {
    const value = processEnv[key];
    if (value && value.trim().length > 0) {
      env[key] = value;
    }
  }
  return env;
}

// ---------------------------------------------------------------------------
// Discovery result types
// ---------------------------------------------------------------------------

/**
 * A plugin package found during discovery from any source.
 */
export interface DiscoveredPlugin {
  /** Absolute path to the root of the npm package directory. */
  packagePath: string;
  /** The npm package name as declared in package.json. */
  packageName: string;
  /** Semver version from package.json. */
  version: string;
  /** Source that found this package. */
  source: PluginSource;
  /** The parsed and validated manifest if available, null if discovery-only. */
  manifest: PaperclipPluginManifestV1 | null;
  /**
   * SECURITY-CRITICAL: content digest (`sha256:<hex>`) over the resolved
   * package's own files, the integrity anchor for a parked capability-escalating
   * upgrade. A version string alone is forgeable for a mutable source (a
   * `localPath` dir swapped after approval, or a re-published version/tag), so
   * `completeUpgrade` pins the applied package to the digest captured at park.
   *
   * Populated by {@link fetchAndValidate} (the install/upgrade path). Left
   * undefined by discovery scans, which do not hash every candidate package.
   */
  digest?: string;
}

/**
 * Sources from which plugins can be discovered.
 *
 * @see PLUGIN_SPEC.md §8.1 — On-Disk Layout
 */
export type PluginSource =
  | "local-filesystem"  // ~/.paperclip/plugins/ local directory
  | "npm"               // npm packages matching paperclip-plugin-* convention
  | "registry";         // future: remote plugin registry URL

type ParsedSemver = {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
};

/**
 * Result of a discovery scan.
 */
export interface PluginDiscoveryResult {
  /** Plugins successfully discovered and validated. */
  discovered: DiscoveredPlugin[];
  /** Packages found but with validation errors. */
  errors: Array<{ packagePath: string; packageName: string; error: string }>;
  /** Source(s) that were scanned. */
  sources: PluginSource[];
}

type PluginEntrypointKey = "manifest" | "worker" | "ui";

type PluginEntrypointPath = {
  key: PluginEntrypointKey;
  absolutePath: string;
};

type LocalPluginBuildCommand = {
  file: string;
  args: string[];
  cwd: string;
};

function getDeclaredPageRoutePaths(manifest: PaperclipPluginManifestV1): string[] {
  return (manifest.ui?.slots ?? [])
    .filter((slot): slot is PluginUiSlotDeclaration => slot.type === "page" && typeof slot.routePath === "string" && slot.routePath.length > 0)
    .map((slot) => slot.routePath!);
}

// ---------------------------------------------------------------------------
// Loader options
// ---------------------------------------------------------------------------

/**
 * Options for the plugin loader service.
 */
export interface PluginLoaderOptions {
  resolvePackageRoot?: (plugin: PluginRecord) => string;
  prebuiltOnly?: boolean;
  /** Check image policy and return verified distribution evidence when available. */
  assertPackageActivation?: (input: {
    pluginKey?: string;
    packageRoot: string;
    /** Persisted source path, even when package resolution used a fallback. */
    installedPackagePath?: string | null;
    manifest?: PaperclipPluginManifestV1;
    /** Persisted grants, supplied before a runtime manifest refresh is saved. */
    previousManifest?: PaperclipPluginManifestV1;
  }) => DistributionPlugin | void;
  /**
   * Path to the local plugin directory to scan.
   * Defaults to ~/.paperclip/plugins/
   */
  localPluginDir?: string;

  /** Optional direct Postgres connection used for plugin DDL migrations. */
  migrationDb?: Db;

  /**
   * Whether to scan the local filesystem directory for plugins.
   * Defaults to true.
   */
  enableLocalFilesystem?: boolean;

  /**
   * Whether to discover installed npm packages matching the paperclip-plugin-*
   * naming convention.
   * Defaults to true.
   */
  enableNpmDiscovery?: boolean;

  /**
   * Future: URL of the remote plugin registry to query.
   * When set, the loader will also fetch available plugins from this endpoint.
   * Registry support is not yet implemented; this field is reserved.
   */
  registryUrl?: string;

  /**
   * Governance hook used when an upgrade introduces new capabilities.
   *
   * When provided, a cap-escalating `upgradePlugin` parks the plugin in
   * `upgrade_pending` and files a capability-escalation approval via this
   * gateway instead of throwing. When omitted, the loader fails closed and
   * throws on any escalation — preserving the "no silent cap escalation"
   * default. Injected (rather than constructed here) so the loader stays free
   * of company/board governance policy; the host wiring decides which company
   * the approval is filed against.
   */
  escalationGateway?: CapabilityEscalationGateway;

  /**
   * Capabilities a FRESH install may declare without a board approval when an
   * escalation gateway is configured. Default empty: any declared capability
   * parks a fresh install. Ignored when no gateway is configured.
   */
  installCapabilityAllowlist?: readonly string[];

  /** Delays between retries of an activation whose worker `initialize` timed out. */
  activationTimeoutRetryDelaysMs?: readonly number[];

  /** Shortest interval between on-demand re-activations of a plugin errored by activation timeouts. */
  activationTimeoutOnDemandIntervalMs?: number;
}

export const PLUGIN_ACTIVATION_TIMEOUT_ERROR_PREFIX = "Activation timed out";
const DEFAULT_ACTIVATION_TIMEOUT_RETRY_DELAYS_MS = [5_000, 15_000, 45_000, 120_000] as const;
const DEFAULT_ACTIVATION_TIMEOUT_ON_DEMAND_INTERVAL_MS = 60_000;

export function isPluginActivationTimeout(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current instanceof Error; depth++) {
    if ((current as { code?: unknown }).code === PLUGIN_RPC_ERROR_CODES.TIMEOUT) return true;
    current = current.cause;
  }
  return false;
}

export function isPluginActivationTimeoutError(plugin: { status: string; lastError: string | null }): boolean {
  return plugin.status === "error" && plugin.lastError?.startsWith(PLUGIN_ACTIVATION_TIMEOUT_ERROR_PREFIX) === true;
}

// ---------------------------------------------------------------------------
// Capability-escalation governance
// ---------------------------------------------------------------------------

/**
 * Details of a capability-escalating upgrade, handed to the escalation gateway
 * so the board approval names exactly what is being requested.
 */
export interface CapabilityEscalationRequest {
  pluginId: string;
  pluginKey: string;
  /** Currently-installed version (unchanged while parked). */
  fromVersion: string;
  /** Version the upgrade would move to once approved. */
  toVersion: string;
  /** Capabilities declared by the installed (old) manifest. */
  fromCapabilities: string[];
  /** Capabilities declared by the requested (new) manifest. */
  toCapabilities: string[];
  /** Capabilities present in the new manifest but not the old one. */
  addedCapabilities: string[];
  /**
   * Content digest (`sha256:<hex>`) of the exact package the board is approving,
   * captured at park. Persisted on the approval so `completeUpgrade` can pin the
   * applied package to the approved contents and reject a swapped/re-published
   * package that declares the same version.
   */
  digest: string;
  /**
   * Which entry point parked the plugin. `"upgrade"` (default) = `/upgrade`;
   * a rejection restores `ready`. `"install"` = install or reinstall; a
   * rejection leaves the plugin inactive (`uninstalled`).
   */
  origin?: CapabilityEscalationOrigin;
  /** Package name of the approved source (install/reinstall parks). */
  packageName?: string;
  /** Local path of the approved source (install/reinstall parks, local only). */
  packagePath?: string;
}

/** Entry point that parked a capability escalation. */
export type CapabilityEscalationOrigin = "upgrade" | "install";

/**
 * Capabilities present in `next` but not in `prev`. The single escalation
 * predicate shared by `upgradePlugin` and `installPlugin` (reinstall + fresh).
 */
export function diffAddedCapabilities(
  prev: readonly string[] | null | undefined,
  next: readonly string[] | null | undefined,
): string[] {
  const prevSet = new Set(prev ?? []);
  return (next ?? []).filter((c) => !prevSet.has(c));
}

/**
 * Error thrown when an escalation needs board approval but no escalation
 * gateway is configured. Shared by `/upgrade` and reinstall so both refuse with
 * the same message.
 */
export function ungovernedEscalationError(
  pluginRef: string,
  addedCapabilities: readonly string[],
  previousCapabilities: readonly string[],
): Error {
  return new Error(
    `Upgrade for "${pluginRef}" introduces new capabilities that require approval: ${addedCapabilities.join(", ")}. ` +
      `The previous version declared [${previousCapabilities.join(", ")}]. ` +
      `Please review and approve the capability escalation before upgrading.`,
  );
}

/**
 * Gateway the loader uses to file and look up capability-escalation approvals.
 *
 * Kept as an injected interface so the loader does not embed governance policy
 * (which company/board owns the approval). The production implementation is
 * wired by the host; tests can supply a stub.
 */
export interface CapabilityEscalationGateway {
  /**
   * Return the id of an existing *pending* capability-escalation approval for
   * this plugin + target version, or `null` if none exists. Used for
   * idempotency so a repeat upgrade call while already parked does not
   * double-file the approval.
   */
  findPending(input: { pluginId: string; toVersion: string }): Promise<string | null>;

  /** File a new pending capability-escalation approval; returns its id. */
  file(input: CapabilityEscalationRequest): Promise<string>;

  /**
   * SECURITY-CRITICAL: return the *granted* (board-approved) capability-escalation
   * contract for this plugin, or `null` if none is approved. `completeUpgrade` uses
   * this as the integrity anchor: the package it applies must match the version and
   * stay within the capabilities the board actually saw and approved. The
   * loader self-enforces against this rather than trusting the caller's
   * upgrade options — closing the approve-time TOCTOU where the applied
   * package could otherwise diverge from what the board reviewed.
   */
  findApproved(input: { pluginId: string }): Promise<ApprovedUpgrade | null>;
}

/**
 * SECURITY-CRITICAL: the capability-escalation contract the board approved for
 * a parked upgrade — the integrity anchor `completeUpgrade` verifies the
 * applied package against.
 */
export interface ApprovedUpgrade {
  /** The approval record id. */
  approvalId: string;
  /** The exact version the board approved moving to. */
  toVersion: string;
  /** The capabilities the board approved adding (the upgrade must not exceed these). */
  addedCapabilities: string[];
  /**
   * Content digest (`sha256:<hex>`) of the package the board approved, captured
   * at park. When present, `completeUpgrade` rejects any fetched
   * package whose digest differs — closing the mutable-source TOCTOU residual
   * that the version + caps checks alone leave open. Optional so approvals filed
   * before this anchor existed still resolve (version + caps still enforced).
   */
  digest?: string | null;
  /**
   * Source the board approved (install/reinstall parks only). A reinstall park
   * does not write the new source to the row; `completeUpgrade` applies it.
   */
  packageName?: string | null;
  packagePath?: string | null;
}

/**
 * Result of `upgradePlugin`.
 *
 * - `status: "ready"` — a non-escalating upgrade was applied in place.
 * - `status: "upgrade_pending"` — the upgrade adds capabilities and was parked
 *   pending board approval; `approvalId` names the filed (or pre-existing)
 *   capability-escalation approval and `addedCapabilities` the new caps.
 */
export interface UpgradePluginResult {
  oldManifest: PaperclipPluginManifestV1;
  newManifest: PaperclipPluginManifestV1;
  discovered: DiscoveredPlugin;
  /** Capabilities present in the new manifest but not the old one (may be empty). */
  addedCapabilities: string[];
  status: "ready" | "upgrade_pending";
  /** Set only when parked; the capability-escalation approval id. */
  approvalId: string | null;
}

// ---------------------------------------------------------------------------
// Install options
// ---------------------------------------------------------------------------

/**
 * Options for installing a single plugin package.
 */
export interface PluginInstallOptions {
  /**
   * npm package name to install (e.g. "paperclip-plugin-linear" or "@acme/plugin-linear").
   * Either packageName or localPath must be set.
   */
  packageName?: string;

  /**
   * Absolute or relative path to a local plugin directory for development installs.
   * When set, the plugin is loaded from this path without npm install.
   * Either packageName or localPath must be set.
   */
  localPath?: string;

  /**
   * Version specifier passed to npm install (e.g. "^1.2.0", "latest").
   * Ignored when localPath is set.
   */
  version?: string;

  /**
   * Plugin install directory where packages are managed.
   * Defaults to the localPluginDir configured on the service.
   */
  installDir?: string;

  /**
   * SECURITY-CRITICAL: skip the install-time capability-escalation gate. Only
   * for host-driven boot provisioning of bundled plugins (env + filesystem
   * control already equals host control). Never set from an HTTP request.
   */
  exemptFromCapabilityGate?: boolean;
}

/**
 * Result of `installPlugin`: the discovered package plus the gate outcome.
 *
 * - `installStatus: "installed"` — row written as `installed`; the caller moves
 *   it to `ready`.
 * - `installStatus: "upgrade_pending"` — the install added capabilities and was
 *   parked for a board approval (`approvalId`). The caller must NOT load it.
 */
export type InstallPluginResult = DiscoveredPlugin & {
  installStatus: "installed" | "upgrade_pending";
  /** Capability-escalation approval id when parked, else `null`. */
  approvalId: string | null;
  /** Capabilities the installed manifest declares. */
  capabilities: string[];
  /** Capabilities that needed approval (empty when not parked). */
  addedCapabilities: string[];
};

// ---------------------------------------------------------------------------
// Runtime options — services needed for initializing loaded plugins
// ---------------------------------------------------------------------------

/**
 * Runtime services passed to the loader for plugin initialization.
 *
 * When these are provided, the loader can fully activate plugins (spawn
 * workers, register event subscriptions, sync jobs, register tools).
 * When omitted, the loader operates in discovery/install-only mode.
 *
 * @see PLUGIN_SPEC.md §8.3 — Install Process
 * @see PLUGIN_SPEC.md §12 — Process Model
 */
export interface PluginRuntimeServices {
  /** Worker process manager for spawning and managing plugin workers. */
  workerManager: PluginWorkerManager;
  /** Event bus for registering plugin event subscriptions. */
  eventBus: PluginEventBus;
  /** Job scheduler for registering plugin cron jobs. */
  jobScheduler: PluginJobScheduler;
  /** Job store for syncing manifest job declarations to the DB. */
  jobStore: PluginJobStore;
  /** Tool dispatcher for registering plugin-contributed agent tools. */
  toolDispatcher: PluginToolDispatcher;
  /** Lifecycle manager for state transitions and worker lifecycle events. */
  lifecycleManager: PluginLifecycleManager;
  /**
   * Factory that creates worker-to-host RPC handlers for a given plugin.
   *
   * The returned handlers service worker→host calls (e.g. state.get,
   * events.emit, config.get). Each plugin gets its own set of handlers
   * scoped to its capabilities and plugin ID.
   */
  buildHostHandlers: (pluginId: string, manifest: PaperclipPluginManifestV1) => WorkerToHostHandlers;
  /**
   * Host instance information passed to the worker during initialization.
   * Includes the instance ID and host version.
   */
  instanceInfo: {
    instanceId: string;
    hostVersion: string;
    deploymentMode?: "local_trusted" | "authenticated";
    deploymentExposure?: "private" | "public";
  };
}

// ---------------------------------------------------------------------------
// Load results
// ---------------------------------------------------------------------------

/**
 * Result of activating (loading) a single plugin at runtime.
 *
 * Contains the plugin record, activation status, and any error that
 * occurred during the process.
 */
export interface PluginLoadResult {
  /** The plugin record from the database. */
  plugin: PluginRecord;
  /** Whether the plugin was successfully activated. */
  success: boolean;
  /** Error message if activation failed. */
  error?: string;
  /** Which subsystems were registered during activation. */
  registered: {
    /** True if the worker process was started. */
    worker: boolean;
    /** Number of event subscriptions registered (from manifest event declarations). */
    eventSubscriptions: number;
    /** Number of job declarations synced to the database. */
    jobs: number;
    /** Number of webhook endpoints declared in manifest. */
    webhooks: number;
    /** Number of agent tools registered. */
    tools: number;
  };
}

export interface PluginLoadSingleOptions {
  /** Allow restarting the previous version of a plugin parked in `upgrade_pending`. */
  allowUpgradePending?: boolean;
  /**
   * When false, activation failures are reported to the caller but do not
   * transition the shared plugin row to `error`. Partially-registered local
   * runtime state (worker process, scheduler/tool registrations) is still
   * torn down in this process.
   */
  markErrorOnFailure?: boolean;
}

interface PluginActivateOptions {
  markErrorOnFailure: boolean;
  activationTimeoutRetry?: number;
}

/**
 * Result of activating all ready plugins at server startup.
 */
export interface PluginLoadAllResult {
  /** Total number of plugins that were attempted. */
  total: number;
  /** Number of plugins successfully activated. */
  succeeded: number;
  /** Number of plugins that failed to activate. */
  failed: number;
  /** Per-plugin results. */
  results: PluginLoadResult[];
}

/**
 * Normalized UI contribution metadata extracted from a plugin manifest.
 *
 * The host serves all plugin UI bundles from the manifest's `entrypoints.ui`
 * directory and currently expects the bundle entry module to be `index.js`.
 */
export interface PluginUiContributionMetadata {
  uiEntryFile: string;
  slots: PluginUiSlotDeclaration[];
  launchers: PluginLauncherDeclaration[];
}

// ---------------------------------------------------------------------------
// Service interface
// ---------------------------------------------------------------------------

export interface PluginLoader {
  /**
   * Discover all available plugins from configured sources.
   *
   * This performs a non-destructive scan of all enabled sources and returns
   * the discovered plugins with their parsed manifests.  No installs or DB
   * writes happen during discovery.
   *
   * @param npmSearchDirs - Optional override for node_modules directories to search.
   *   Passed through to discoverFromNpm. When omitted the defaults are used.
   *
   * @see PLUGIN_SPEC.md §8.1 — On-Disk Layout
   * @see PLUGIN_SPEC.md §8.3 — Install Process
   */
  discoverAll(npmSearchDirs?: string[]): Promise<PluginDiscoveryResult>;

  /**
   * Scan the local filesystem plugin directory for installed plugin packages.
   *
   * Reads the plugin directory, attempts to load each subdirectory as an npm
   * package, and validates the plugin manifest.
   *
   * @param dir - Directory to scan (defaults to configured localPluginDir).
   */
  discoverFromLocalFilesystem(dir?: string): Promise<PluginDiscoveryResult>;

  /**
   * Discover Paperclip plugins installed as npm packages in the current
   * Node.js environment matching the "paperclip-plugin-*" naming convention.
   *
   * Looks for packages in node_modules that match the naming convention.
   *
   * @param searchDirs - node_modules directories to search (defaults to process cwd resolution).
   */
  discoverFromNpm(searchDirs?: string[]): Promise<PluginDiscoveryResult>;

  /**
   * Load and parse the plugin manifest from a package directory.
   *
   * Reads the package.json, finds the manifest entrypoint declared under
   * the "paperclipPlugin.manifest" key, loads the manifest module, and
   * validates it against the plugin manifest schema.
   *
   * Returns null if the package is not a Paperclip plugin.
   * Throws if the package is a Paperclip plugin but the manifest is invalid.
   *
   * @see PLUGIN_SPEC.md §10 — Package Contract
   */
  loadManifest(packagePath: string): Promise<PaperclipPluginManifestV1 | null>;

  /**
   * Install a plugin package and register it in the database.
   *
   * Follows the install process described in PLUGIN_SPEC.md §8.3:
   * 1. Resolve npm package / local path.
   * 2. Install into the plugin directory (npm install).
   * 3. Read and validate plugin manifest.
   * 4. Reject incompatible plugin API versions.
   * 5. Validate manifest capabilities.
   * 6. Persist install record in Postgres.
   * 7. Return the discovered plugin for the caller to use.
   *
   * Worker spawning and lifecycle management are handled by the caller
   * (pluginLifecycleManager and the server startup orchestration).
   *
   * @see PLUGIN_SPEC.md §8.3 — Install Process
   */
  installPlugin(options: PluginInstallOptions): Promise<InstallPluginResult>;

  /**
   * Upgrade an already-installed plugin to a newer version.
   *
   * Similar to installPlugin, but:
   * 1. Requires the plugin to already exist in the database.
   * 2. Uses the existing packageName if not provided in options.
   * 3. Updates the existing plugin record instead of creating a new one.
   * 4. Returns the old and new manifests for capability comparison.
   *
   * @see PLUGIN_SPEC.md §25.3 — Upgrade Lifecycle
   */
  upgradePlugin(pluginId: string, options: Omit<PluginInstallOptions, "installDir">): Promise<UpgradePluginResult>;

  /**
   * Complete a previously parked (`upgrade_pending`) capability-escalating
   * upgrade after its board approval was granted. Re-fetches the target
   * package, applies the new version + manifest (and therefore the new
   * capabilities) and returns the plugin to `ready`.
   *
   * Plugin-scoped data lives in separate tables (`plugin_config`,
   * `plugin_state`, secret-ref bindings) and is left untouched. Idempotent: a
   * call against a plugin that is not `upgrade_pending` is a no-op that returns
   * the current row.
   */
  completeUpgrade(
    pluginId: string,
    options?: Omit<PluginInstallOptions, "installDir">,
  ): Promise<PluginRecord>;

  /**
   * Revert a parked (`upgrade_pending`) upgrade after its board approval was
   * rejected. Because parking never mutates the version/manifest/capabilities,
   * this only restores the lifecycle status to `ready`. Idempotent.
   */
  revertPendingUpgrade(
    pluginId: string,
    options?: { origin?: CapabilityEscalationOrigin },
  ): Promise<PluginRecord>;

  /**
   * Check whether a plugin API version is supported by this host.
   */
  isSupportedApiVersion(apiVersion: number): boolean;

  /**
   * Remove runtime-managed on-disk install artifacts for a plugin.
   *
   * This only cleans files under the managed local plugin directory. Local-path
   * source checkouts outside that directory are intentionally left alone.
   */
  cleanupInstallArtifacts(plugin: PluginRecord): Promise<void>;

  /**
   * Get the local plugin directory this loader is configured to use.
   */
  getLocalPluginDir(): string;

  // -----------------------------------------------------------------------
  // Runtime initialization (requires PluginRuntimeServices)
  // -----------------------------------------------------------------------

  /**
   * Load and activate all plugins that are in `ready` status.
   *
   * This is the main server-startup orchestration method. For each plugin
   * that is persisted as `ready`, it:
   * 1. Resolves the worker entrypoint from the manifest.
   * 2. Spawns the worker process via the worker manager.
   * 3. Syncs job declarations from the manifest to the `plugin_jobs` table.
   * 4. Registers the plugin with the job scheduler.
   * 5. Registers event subscriptions declared in the manifest (scoped via the event bus).
   * 6. Registers agent tools from the manifest via the tool dispatcher.
   *
   * Plugins that fail to activate are marked as `error` in the database.
   * Activation failures are non-fatal — other plugins continue loading.
   *
   * **Requires** `PluginRuntimeServices` to have been provided at construction.
   * Throws if runtime services are not available.
   *
   * @returns Aggregated results for all attempted plugin loads.
   *
   * @see PLUGIN_SPEC.md §8.4 — Server-Start Plugin Loading
   * @see PLUGIN_SPEC.md §12 — Process Model
   */
  loadAll(): Promise<PluginLoadAllResult>;

  /**
   * Activate a single plugin that is in `installed` or `ready` status.
   *
   * Used after a fresh install (POST /api/plugins/install) or after
   * enabling a previously disabled plugin. Performs the same subsystem
   * registration as `loadAll()` but for a single plugin.
   *
   * If the plugin is in `installed` status, transitions it to `ready`
   * via the lifecycle manager before spawning the worker.
   *
   * **Requires** `PluginRuntimeServices` to have been provided at construction.
   *
   * @param pluginId - UUID of the plugin to activate
   * @returns The activation result for this plugin
   *
   * @see PLUGIN_SPEC.md §8.3 — Install Process
   */
  loadSingle(pluginId: string, options?: PluginLoadSingleOptions): Promise<PluginLoadResult>;

  /**
   * Deactivate a single plugin — stop its worker and unregister all
   * subsystem registrations (events, jobs, tools).
   *
   * Used during plugin disable, uninstall, and before upgrade. Does NOT
   * change the plugin's status in the database — that is the caller's
   * responsibility (via the lifecycle manager).
   *
   * **Requires** `PluginRuntimeServices` to have been provided at construction.
   *
   * @param pluginId - UUID of the plugin to deactivate
   * @param pluginKey - The plugin key (manifest ID) for scoped cleanup
   *
   * @see PLUGIN_SPEC.md §8.5 — Uninstall Process
   */
  unloadSingle(pluginId: string, pluginKey: string): Promise<void>;

  /**
   * Re-activate a plugin that is in `error` only because its worker's
   * `initialize` timed out, at most once per interval. Returns whether an
   * activation is now in flight; the caller treats the plugin as starting.
   */
  requestActivationTimeoutRecovery(plugin: { id: string; status: string; lastError: string | null }): boolean;

  /** Cancel pending activation-timeout retries and await the ones already running. */
  stopActivationTimeoutRecovery(): Promise<void>;

  /**
   * Stop all managed plugin workers. Called during server shutdown.
   *
   * Stops the job scheduler and then stops all workers via the worker
   * manager. Does NOT change plugin statuses in the database — plugins
   * remain in `ready` so they are restarted on next boot.
   *
   * **Requires** `PluginRuntimeServices` to have been provided at construction.
   */
  shutdownAll(): Promise<void>;

  /**
   * Whether runtime services are available for plugin activation.
   */
  hasRuntimeServices(): boolean;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Check whether a package name matches the Paperclip plugin naming convention.
 * Accepts both the "paperclip-plugin-" prefix and scoped "@scope/plugin-" packages.
 *
 * @see PLUGIN_SPEC.md §10 — Package Contract
 */
export function isPluginPackageName(name: string): boolean {
  if (name.startsWith(NPM_PLUGIN_PACKAGE_PREFIX)) return true;
  // Also accept scoped packages like @acme/plugin-linear or @paperclipai/plugin-*
  if (name.includes("/")) {
    const localPart = name.split("/")[1] ?? "";
    return localPart.startsWith("plugin-");
  }
  return false;
}

/**
 * Read and parse a package.json from a directory path.
 * Returns null if no package.json exists.
 */
async function readPackageJson(
  dir: string,
): Promise<Record<string, unknown> | null> {
  const pkgPath = path.join(dir, "package.json");
  if (!existsSync(pkgPath)) return null;

  try {
    const raw = await readFile(pkgPath, "utf-8");
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function buildLocalPluginBuildCommand(pkgJson: Record<string, unknown>): string | null {
  const packageName = pkgJson["name"];
  if (typeof packageName !== "string" || packageName.trim().length === 0) return null;
  return `pnpm --filter ${packageName} build`;
}

function readPackageDependencyNames(
  pkgJson: Record<string, unknown>,
  field: "dependencies" | "optionalDependencies",
): string[] {
  const deps = pkgJson[field];
  if (deps === null || typeof deps !== "object" || Array.isArray(deps)) return [];
  return Object.keys(deps as Record<string, unknown>);
}

function resolvePackageInstallPath(packageRoot: string, packageName: string): string {
  return path.join(packageRoot, "node_modules", ...packageName.split("/"));
}

function isPathWithin(root: string, target: string): boolean {
  const relativePath = path.relative(root, target);
  return relativePath === "" || (!relativePath.startsWith("..") && !path.isAbsolute(relativePath));
}

export function isRepoBundledPluginPath(
  packageRoot: string,
  options: { repoRoot?: string } = {},
): boolean {
  const repoPluginsRoot = path.join(options.repoRoot ?? REPO_ROOT, "packages", "plugins");
  return isPathWithin(repoPluginsRoot, packageRoot);
}

export function isStandaloneBundledPluginPath(
  packageRoot: string,
  options: { repoRoot?: string } = {},
): boolean {
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  return isPathWithin(path.join(repoRoot, "packages", "plugins", "sandbox-providers"), packageRoot);
}

export function resolveDeclaredPluginEntrypoints(
  packageRoot: string,
  pkgJson: Record<string, unknown>,
): PluginEntrypointPath[] {
  const paperclipPlugin = pkgJson["paperclipPlugin"];
  if (
    paperclipPlugin === null
    || typeof paperclipPlugin !== "object"
    || Array.isArray(paperclipPlugin)
  ) {
    return [];
  }

  const entrypoints: PluginEntrypointPath[] = [];
  for (const key of ["manifest", "worker", "ui"] as const) {
    const relativePath = (paperclipPlugin as Record<string, unknown>)[key];
    if (typeof relativePath === "string" && relativePath.length > 0) {
      entrypoints.push({
        key,
        absolutePath: path.resolve(packageRoot, relativePath),
      });
    }
  }

  return entrypoints;
}

export function listMissingDeclaredPluginEntrypoints(
  packageRoot: string,
  pkgJson: Record<string, unknown>,
): PluginEntrypointPath[] {
  return resolveDeclaredPluginEntrypoints(packageRoot, pkgJson).filter(
    (entrypoint) => !existsSync(entrypoint.absolutePath),
  );
}

function listMissingStandaloneBundledPluginRuntimeDependencies(
  packageRoot: string,
  pkgJson: Record<string, unknown>,
): string[] {
  // optionalDependencies are intentionally allowed to be absent (e.g.
  // platform-specific packages), so they must not be treated as required here —
  // otherwise post-build verification fails even when install/build succeeded.
  const dependencyNames = new Set<string>([
    STANDALONE_BUNDLED_PLUGIN_SDK_PACKAGE,
    ...readPackageDependencyNames(pkgJson, "dependencies"),
  ]);

  return [...dependencyNames].filter(
    (packageName) => !existsSync(resolvePackageInstallPath(packageRoot, packageName)),
  );
}

function formatLocalPluginManualBuildHint(
  packageRoot: string,
  pkgJson: Record<string, unknown>,
  options: { processEnv?: NodeJS.ProcessEnv; repoRoot?: string } = {},
): string {
  if (!isRepoBundledPluginPath(packageRoot, { repoRoot: options.repoRoot })) return "";

  const manualBuildCommand = buildLocalPluginRecoveryCommand(packageRoot, pkgJson, { repoRoot: options.repoRoot });
  if (!manualBuildCommand) return "";

  const autoBuildDisabled = (options.processEnv ?? process.env)["PAPERCLIP_DISABLE_PLUGIN_AUTOBUILD"] === "1"
    ? " Auto-build is disabled by PAPERCLIP_DISABLE_PLUGIN_AUTOBUILD=1."
    : "";

  return `${autoBuildDisabled} Run \`${manualBuildCommand}\` from the repo root and retry.`;
}

function buildStandaloneBundledPluginInstallArgs(
  packageRoot: string,
): string[] {
  const packageLockfilePath = path.join(packageRoot, "pnpm-lock.yaml");
  // Never let plugin-supplied workspace settings broaden dependency resolution
  // or script execution. When a plugin declares a local install policy, disable
  // dependency lifecycle scripts instead of loading that workspace configuration.
  const scriptArgs = existsSync(path.join(packageRoot, "pnpm-workspace.yaml")) ? ["--ignore-scripts"] : [];
  return ["install", "--ignore-workspace", ...scriptArgs, existsSync(packageLockfilePath) ? "--frozen-lockfile" : "--no-lockfile"];
}

function buildStandaloneBundledPluginInstallCommand(
  packageRoot: string,
): string {
  return `pnpm ${buildStandaloneBundledPluginInstallArgs(packageRoot).join(" ")}`;
}

function buildLocalPluginRecoveryCommand(
  packageRoot: string,
  pkgJson: Record<string, unknown>,
  options: { repoRoot?: string } = {},
): string | null {
  if (isStandaloneBundledPluginPath(packageRoot, { repoRoot: options.repoRoot })) {
    const repoRoot = options.repoRoot ?? REPO_ROOT;
    const relativePath = path.relative(repoRoot, packageRoot) || ".";
    const installCommand = buildStandaloneBundledPluginInstallCommand(packageRoot);
    return `cd ${relativePath} && ${installCommand} && pnpm build`;
  }

  return buildLocalPluginBuildCommand(pkgJson);
}

function buildLocalPluginBuildCommands(
  packageRoot: string,
  pkgJson: Record<string, unknown>,
  options: {
    repoRoot?: string;
    needsBuild?: boolean;
    needsStandaloneRuntimeBootstrap?: boolean;
  } = {},
): LocalPluginBuildCommand[] {
  if (isStandaloneBundledPluginPath(packageRoot, { repoRoot: options.repoRoot })) {
    const commands: LocalPluginBuildCommand[] = [];
    const shouldInstallStandaloneRuntime =
      options.needsStandaloneRuntimeBootstrap === true
      || (!existsSync(path.join(packageRoot, "node_modules")) && options.needsBuild !== false);

    if (shouldInstallStandaloneRuntime) {
      commands.push({
        file: "pnpm",
        args: buildStandaloneBundledPluginInstallArgs(packageRoot),
        cwd: packageRoot,
      });
    }

    if (options.needsBuild !== false) {
      commands.push({
        file: "pnpm",
        args: ["build"],
        cwd: packageRoot,
      });
    }
    return commands;
  }

  const packageName = pkgJson["name"];
  if (typeof packageName !== "string" || packageName.trim().length === 0) return [];
  return [{
    file: "pnpm",
    args: ["--filter", packageName, "build"],
    cwd: options.repoRoot ?? REPO_ROOT,
  }];
}

export async function ensureLocalPluginBuilt(
  packageRoot: string,
  pkgJson: Record<string, unknown>,
  options: {
    processEnv?: NodeJS.ProcessEnv;
    repoRoot?: string;
    execFileAsyncImpl?: (
      file: string,
      args: readonly string[],
      options: { cwd: string; timeout: number },
    ) => Promise<{ stdout: string; stderr: string }>;
  } = {},
): Promise<void> {
  const processEnv = options.processEnv ?? process.env;
  if (processEnv["PAPERCLIP_DISABLE_PLUGIN_AUTOBUILD"] === "1") return;
  if (!isRepoBundledPluginPath(packageRoot, { repoRoot: options.repoRoot })) return;

  const missingEntrypoints = listMissingDeclaredPluginEntrypoints(packageRoot, pkgJson);
  const missingStandaloneRuntimeDeps = isStandaloneBundledPluginPath(packageRoot, { repoRoot: options.repoRoot })
    ? listMissingStandaloneBundledPluginRuntimeDependencies(packageRoot, pkgJson)
    : [];
  if (missingEntrypoints.length === 0 && missingStandaloneRuntimeDeps.length === 0) return;

  const packageName = pkgJson["name"];
  const manualBuildCommand = buildLocalPluginRecoveryCommand(packageRoot, pkgJson, { repoRoot: options.repoRoot });
  if (typeof packageName !== "string" || packageName.trim().length === 0 || !manualBuildCommand) return;

  const runExecFileAsync = options.execFileAsyncImpl ?? execFileAsync;
  const buildCommands = buildLocalPluginBuildCommands(packageRoot, pkgJson, {
    repoRoot: options.repoRoot,
    needsBuild: missingEntrypoints.length > 0,
    needsStandaloneRuntimeBootstrap: missingStandaloneRuntimeDeps.length > 0,
  });

  try {
    for (const command of buildCommands) {
      await runExecFileAsync(
        command.file,
        command.args,
        { cwd: command.cwd, timeout: LOCAL_PLUGIN_AUTOBUILD_TIMEOUT_MS },
      );
    }
  } catch (error) {
    const stderr = typeof (error as { stderr?: unknown }).stderr === "string"
      ? (error as { stderr: string }).stderr.trim()
      : "";
    const timeoutMessage = (error as { killed?: unknown }).killed === true
      ? ` after timing out at ${LOCAL_PLUGIN_AUTOBUILD_TIMEOUT_MS}ms`
      : "";
    const stderrMessage = stderr.length > 0 ? ` stderr: ${stderr}` : "";
    throw new Error(
      `Failed to auto-build bundled local plugin ${packageName}${timeoutMessage}. ` +
        `Run \`${manualBuildCommand}\` from the repo root and retry.${stderrMessage}`,
    );
  }

  const stillMissingEntrypoints = listMissingDeclaredPluginEntrypoints(packageRoot, pkgJson);
  const stillMissingStandaloneRuntimeDeps = isStandaloneBundledPluginPath(packageRoot, { repoRoot: options.repoRoot })
    ? listMissingStandaloneBundledPluginRuntimeDependencies(packageRoot, pkgJson)
    : [];
  if (stillMissingEntrypoints.length > 0 || stillMissingStandaloneRuntimeDeps.length > 0) {
    const missingDetails: string[] = [];
    if (stillMissingEntrypoints.length > 0) {
      missingDetails.push(`built entrypoints: ${stillMissingEntrypoints.map((entrypoint) => entrypoint.key).join(", ")}`);
    }
    if (stillMissingStandaloneRuntimeDeps.length > 0) {
      missingDetails.push(`runtime dependencies: ${stillMissingStandaloneRuntimeDeps.join(", ")}`);
    }
    throw new Error(
      `Bundled local plugin ${packageName} is still missing ${missingDetails.join("; ")} after auto-build. ` +
        `Run \`${manualBuildCommand}\` from the repo root and retry.`,
    );
  }
}

/**
 * SECURITY-CRITICAL: compute a deterministic content digest (`sha256:<hex>`)
 * over a resolved plugin package's own files — the integrity anchor for a
 * parked capability-escalating upgrade.
 *
 * The digest covers every regular file under `packageRoot`, keyed by its
 * POSIX-normalized relative path and length so a rename, truncation, or content
 * swap all change it. Files are hashed in sorted path order so the result is
 * independent of filesystem enumeration order.
 *
 * `node_modules` and `.git` are skipped: dependency trees and VCS metadata vary
 * by install/platform and would make the digest non-deterministic, while the
 * threat this closes is a swap of the plugin's *own* code under an unchanged
 * version. Symlinks are not followed (neither `isFile` nor `isDirectory`),
 * keeping the walk inside the package tree.
 */
async function computePackageContentDigest(packageRoot: string): Promise<string> {
  const files: string[] = [];
  async function walk(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === ".git") continue;
        await walk(path.join(dir, entry.name));
      } else if (entry.isFile()) {
        files.push(path.join(dir, entry.name));
      }
    }
  }
  await walk(packageRoot);

  const rels = files
    .map((abs) => ({ abs, rel: path.relative(packageRoot, abs).split(path.sep).join("/") }))
    .sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));

  const hash = createHash("sha256");
  for (const { abs, rel } of rels) {
    const bytes = await readFile(abs);
    hash.update(rel, "utf8");
    hash.update("\0");
    hash.update(String(bytes.length));
    hash.update("\0");
    hash.update(bytes);
  }
  return `sha256:${hash.digest("hex")}`;
}

// ---------------------------------------------------------------------------
// Verified-upgrade snapshotting to immutable storage
// ---------------------------------------------------------------------------

/**
 * SECURITY-CRITICAL: subdirectory of the local plugin dir holding
 * content-addressed snapshots of verified upgrade packages. Each parked cap-escalating upgrade from a
 * local-path source is copied here, keyed by the content digest captured at
 * park, so `completeUpgrade` and the worker load the board-approved bytes from a
 * host-controlled copy instead of re-reading the mutable `localPath` source.
 */
const UPGRADE_SNAPSHOT_DIRNAME = ".upgrade-snapshots";

/** Absolute path of the snapshot for a given `sha256:<hex>` digest. */
function upgradeSnapshotPathFor(localPluginDir: string, digest: string): string {
  const hex = digest.startsWith("sha256:") ? digest.slice("sha256:".length) : digest;
  return path.join(localPluginDir, UPGRADE_SNAPSHOT_DIRNAME, hex);
}

/**
 * Hard caps on a single snapshot copy. They defend the copy-time DoS
 * angle the snapshot fix introduced: with a blanket `dereference: true`, a
 * symlink to a huge file or an unbounded device (`/dev/zero`) could exhaust host
 * disk or hang `park`. The walk aborts — and the caller discards the partial
 * temp tree — once either bound is crossed. Sized generously enough for real
 * plugin trees (incl. vendored `node_modules`) while still bounding the blast.
 */
const MAX_SNAPSHOT_BYTES = 1_073_741_824; // 1 GiB
const MAX_SNAPSHOT_FILES = 200_000;

/** Thrown when a snapshot copy violates a trust/size constraint. */
class SnapshotCopyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SnapshotCopyError";
  }
}

/**
 * Recursively copy a verified local-path package into the snapshot tree under
 * strict trust-boundary constraints, replacing a blanket
 * `cp(packageRoot, dest, { recursive: true, dereference: true })`:
 *
 * - **Symlinks are dereferenced only when their resolved real path stays inside
 *   `srcRoot`.** A legit in-tree vendored / pnpm-style `node_modules` link is
 *   materialized into the snapshot (preserving the OWASP-A08 snapshot fix), while
 *   a link whose target escapes the tree — `./vendor/leak -> ~/.paperclip/
 *   secrets/x`, `-> /etc/passwd`, or another tenant's data — is **skipped**, so
 *   the host file's bytes never land in the worker-readable snapshot. The
 *   content digest excludes symlinks, so such smuggled bytes would otherwise
 *   pass the digest re-check unchanged.
 * - **Only regular files and directories are copied.** Devices, FIFOs, and
 *   sockets — whether a direct entry or a symlink target — are refused, killing
 *   the hang / `/dev/zero` DoS angle.
 * - **Total bytes and file count are bounded** (see {@link MAX_SNAPSHOT_BYTES} /
 *   {@link MAX_SNAPSHOT_FILES}).
 *
 * Symlink cycles are bounded by both caps and a visited-realpath set on
 * directories, so an in-tree `a -> .` loop terminates instead of recursing
 * forever.
 */
async function copyVerifiedPackageTree(srcRoot: string, destRoot: string): Promise<void> {
  const rootReal = await realpath(srcRoot);
  let totalBytes = 0;
  let fileCount = 0;

  // A real path counts as in-tree iff it is the root itself or strictly within.
  const isInsideRoot = (real: string): boolean =>
    real === rootReal || real.startsWith(rootReal + path.sep);

  async function copyRegularFile(srcPath: string, destPath: string, size: number): Promise<void> {
    if (fileCount + 1 > MAX_SNAPSHOT_FILES) {
      throw new SnapshotCopyError(
        `upgrade snapshot exceeds file-count cap (${MAX_SNAPSHOT_FILES}) — refusing copy`,
      );
    }
    if (totalBytes + size > MAX_SNAPSHOT_BYTES) {
      throw new SnapshotCopyError(
        `upgrade snapshot exceeds size cap (${MAX_SNAPSHOT_BYTES} bytes) — refusing copy`,
      );
    }
    fileCount += 1;
    totalBytes += size;
    await copyFile(srcPath, destPath);
  }

  // `ancestors` holds the real paths on the current recursion branch. A real dir
  // that reappears on its own branch is a symlink cycle (e.g. `a -> .`) and is
  // cut; a dir shared across *different* branches (the common pnpm case) is
  // still copied to each destination — only the byte/file caps bound that.
  async function walk(srcDir: string, destDir: string, ancestors: Set<string>): Promise<void> {
    const realSrcDir = await realpath(srcDir);
    if (ancestors.has(realSrcDir)) {
      moduleLog.warn({ srcDir, realSrcDir }, "plugin-loader: snapshot cut a symlink directory cycle");
      return;
    }
    const nextAncestors = new Set(ancestors);
    nextAncestors.add(realSrcDir);

    await mkdir(destDir, { recursive: true });
    const entries = await readdir(srcDir, { withFileTypes: true });
    for (const entry of entries) {
      const srcPath = path.join(srcDir, entry.name);
      const destPath = path.join(destDir, entry.name);

      // Classify WITHOUT following the link first.
      const lst = await lstat(srcPath);

      if (lst.isSymbolicLink()) {
        let real: string;
        try {
          real = await realpath(srcPath);
        } catch {
          // Dangling link — nothing safe to materialize; skip it.
          moduleLog.warn({ srcPath }, "plugin-loader: snapshot skipped dangling symlink");
          continue;
        }
        if (!isInsideRoot(real)) {
          // Out-of-tree target: never copy its bytes into the snapshot.
          moduleLog.warn(
            { srcPath, real },
            "plugin-loader: snapshot skipped symlink whose target escapes the package root",
          );
          continue;
        }
        // In-tree target — resolve its type via the followed stat.
        const tst = await stat(srcPath);
        if (tst.isDirectory()) {
          await walk(real, destPath, nextAncestors);
        } else if (tst.isFile()) {
          await copyRegularFile(real, destPath, tst.size);
        } else {
          throw new SnapshotCopyError(
            `upgrade snapshot refuses non-regular symlink target (device/FIFO/socket) at ${srcPath}`,
          );
        }
        continue;
      }

      if (lst.isDirectory()) {
        await walk(srcPath, destPath, nextAncestors);
      } else if (lst.isFile()) {
        await copyRegularFile(srcPath, destPath, lst.size);
      } else {
        // Direct device/FIFO/socket entry in the source tree.
        throw new SnapshotCopyError(
          `upgrade snapshot refuses non-regular file (device/FIFO/socket) at ${srcPath}`,
        );
      }
    }
  }

  await walk(srcRoot, destRoot, new Set());
}

/**
 * Resolve the manifest entrypoint from a package.json and package root.
 *
 * The spec defines a "paperclipPlugin" key in package.json with a "manifest"
 * subkey pointing to the manifest module.  This helper resolves the path.
 *
 * @see PLUGIN_SPEC.md §10 — Package Contract
 */
function resolveManifestPath(
  packageRoot: string,
  pkgJson: Record<string, unknown>,
): string | null {
  const paperclipPlugin = pkgJson["paperclipPlugin"];
  if (
    paperclipPlugin !== null &&
    typeof paperclipPlugin === "object" &&
    !Array.isArray(paperclipPlugin)
  ) {
    const manifestRelPath = (paperclipPlugin as Record<string, unknown>)[
      "manifest"
    ];
    if (typeof manifestRelPath === "string") {
      // NOTE: the resolved path is returned as-is even if the file does not yet
      // exist on disk (e.g. the package has not been built).  Callers MUST guard
      // with existsSync() before passing the path to loadManifestFromPath().
      return path.resolve(packageRoot, manifestRelPath);
    }
  }

  // Fallback: look for dist/manifest.js as a convention
  const conventionalPath = path.join(packageRoot, "dist", "manifest.js");
  if (existsSync(conventionalPath)) {
    return conventionalPath;
  }

  // Fallback: look for manifest.js at package root
  const rootManifestPath = path.join(packageRoot, "manifest.js");
  if (existsSync(rootManifestPath)) {
    return rootManifestPath;
  }

  return null;
}

function parseSemver(version: string): ParsedSemver | null {
  const match = version.match(
    /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/,
  );
  if (!match) return null;

  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split(".") : [],
  };
}

function compareIdentifiers(left: string, right: string): number {
  const leftIsNumeric = /^\d+$/.test(left);
  const rightIsNumeric = /^\d+$/.test(right);

  if (leftIsNumeric && rightIsNumeric) {
    return Number(left) - Number(right);
  }

  if (leftIsNumeric) return -1;
  if (rightIsNumeric) return 1;
  return left.localeCompare(right);
}

function compareSemver(left: string, right: string): number {
  const leftParsed = parseSemver(left);
  const rightParsed = parseSemver(right);

  if (!leftParsed || !rightParsed) {
    throw new Error(`Invalid semver comparison: '${left}' vs '${right}'`);
  }

  const coreOrder = (
    ["major", "minor", "patch"] as const
  ).map((key) => leftParsed[key] - rightParsed[key]).find((delta) => delta !== 0);
  if (coreOrder) {
    return coreOrder;
  }

  if (leftParsed.prerelease.length === 0 && rightParsed.prerelease.length === 0) {
    return 0;
  }
  if (leftParsed.prerelease.length === 0) return 1;
  if (rightParsed.prerelease.length === 0) return -1;

  const maxLength = Math.max(leftParsed.prerelease.length, rightParsed.prerelease.length);
  for (let index = 0; index < maxLength; index += 1) {
    const leftId = leftParsed.prerelease[index];
    const rightId = rightParsed.prerelease[index];
    if (leftId === undefined) return -1;
    if (rightId === undefined) return 1;

    const diff = compareIdentifiers(leftId, rightId);
    if (diff !== 0) return diff;
  }

  return 0;
}

function getMinimumHostVersion(manifest: PaperclipPluginManifestV1): string | undefined {
  return manifest.minimumHostVersion ?? manifest.minimumPaperclipVersion;
}

/**
 * Extract UI contribution metadata from a manifest for route serialization.
 *
 * Returns `null` when the plugin does not declare any UI slots or launchers.
 * Launcher declarations are aggregated from both the legacy top-level
 * `launchers` field and the preferred `ui.launchers` field.
 */
export function getPluginUiContributionMetadata(
  manifest: PaperclipPluginManifestV1,
): PluginUiContributionMetadata | null {
  const slots = manifest.ui?.slots ?? [];
  const launchers = [
    ...(manifest.launchers ?? []),
    ...(manifest.ui?.launchers ?? []),
  ];

  if (slots.length === 0 && launchers.length === 0) {
    return null;
  }

  return {
    uiEntryFile: "index.js",
    slots,
    launchers,
  };
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/**
 * Create a PluginLoader service.
 *
 * The loader is responsible for plugin discovery, installation, and runtime
 * activation.  It reads plugin packages from the local filesystem and npm,
 * validates their manifests, registers them in the database, and — when
 * runtime services are provided — initialises worker processes, event
 * subscriptions, job schedules, webhook endpoints, and agent tools.
 *
 * Usage (discovery & install only):
 * ```ts
 * const loader = pluginLoader(db, { enableLocalFilesystem: true });
 *
 * // Discover all available plugins
 * const result = await loader.discoverAll();
 * for (const plugin of result.discovered) {
 *   console.log(plugin.packageName, plugin.manifest?.id);
 * }
 *
 * // Install a specific plugin
 * const discovered = await loader.installPlugin({
 *   packageName: "paperclip-plugin-linear",
 *   version: "^1.0.0",
 * });
 * ```
 *
 * Usage (full runtime activation at server startup):
 * ```ts
 * const loader = pluginLoader(db, loaderOpts, {
 *   workerManager,
 *   eventBus,
 *   jobScheduler,
 *   jobStore,
 *   toolDispatcher,
 *   lifecycleManager,
 *   buildHostHandlers: (pluginId, manifest) => ({ ... }),
 *   instanceInfo: { instanceId: "inst-1", hostVersion: "1.0.0" },
 * });
 *
 * // Load all ready plugins at startup
 * const loadResult = await loader.loadAll();
 * console.log(`Loaded ${loadResult.succeeded}/${loadResult.total} plugins`);
 *
 * // Load a single plugin after install
 * const singleResult = await loader.loadSingle(pluginId);
 *
 * // Shutdown all plugin workers on server exit
 * await loader.shutdownAll();
 * ```
 *
 * @see PLUGIN_SPEC.md §8.1 — On-Disk Layout
 * @see PLUGIN_SPEC.md §8.3 — Install Process
 * @see PLUGIN_SPEC.md §12 — Process Model
 */

/**
 * Deliver each configured company's stored config to a (re)started worker via
 * the same `configChanged` path an operator config-save uses. Shared by the
 * loader's activation path (step 5b) and the lifecycle manager's bare worker
 * restart fallback, so every worker start — activation or bounce — receives
 * its stored config. Best-effort per company; never throws.
 */
export async function deliverStoredPluginConfig(input: {
  workerManager: Pick<PluginWorkerManager, "call">;
  pluginId: string;
  pluginKey: string;
  configRows: ReadonlyArray<{ companyId: string; configJson: unknown }>;
  log: { warn: (obj: object, msg: string) => void; debug: (obj: object, msg: string) => void; info: (obj: object, msg: string) => void };
}): Promise<{ delivered: number; failed: number }> {
  const { workerManager, pluginId, pluginKey, configRows, log } = input;
  let delivered = 0;
  let failed = 0;
  for (const row of configRows) {
    try {
      await workerManager.call(pluginId, "configChanged", {
        config: (row.configJson ?? {}) as Record<string, unknown>,
        companyId: row.companyId,
      });
      delivered += 1;
    } catch (configErr) {
      // A single-tenant worker fails closed (CROSS_TENANT_CONFIG) rather
      // than collapse onto a second company's config — surface that at
      // warn so the misconfiguration (multiple distinct companies
      // configured for a single-tenant plugin) is visible, instead of
      // being lost in the best-effort debug stream.
      failed += 1;
      const code = (configErr as { code?: number } | null)?.code;
      const details = {
        pluginId,
        pluginKey,
        companyId: row.companyId,
        code,
        err: configErr instanceof Error ? configErr.message : String(configErr),
      };
      if (code === PLUGIN_RPC_ERROR_CODES.CROSS_TENANT_CONFIG) {
        log.warn(
          details,
          "plugin-loader: startup config delivery rejected — single-tenant plugin configured for multiple companies",
        );
      } else {
        log.debug(details, "plugin-loader: startup config delivery skipped for company");
      }
    }
  }
  log.info(
    { pluginId, pluginKey, configuredCompanies: configRows.length, delivered, failed },
    "plugin-loader: startup config delivery complete",
  );
  return { delivered, failed };
}

/**
 * Key-order-independent JSON serialisation. `plugins.manifest_json` is jsonb,
 * which re-orders object keys (by length, then bytes), so a plain
 * `JSON.stringify` compare against an authored manifest reports a difference
 * when the content is identical. Object keys are sorted recursively; array
 * order is preserved (it is content). `undefined` members are dropped, as in
 * `JSON.stringify`.
 */
export function canonicalJson(value: unknown): string {
  const norm = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map((e) => (e === undefined ? null : norm(e)));
    if (v && typeof v === "object") {
      const src = v as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(src).sort()) {
        if (src[k] !== undefined) out[k] = norm(src[k]);
      }
      return out;
    }
    return v;
  };
  return JSON.stringify(norm(value)) ?? "undefined";
}

/**
 * Privilege-bearing additions between an approved (registry) manifest and a
 * candidate (on-disk) manifest. Empty = candidate is a privilege subset and
 * may be applied without the capability-escalation approval gate.
 */
export function diffPrivilegeEscalations(
  approved: PaperclipPluginManifestV1 | null | undefined,
  candidate: PaperclipPluginManifestV1,
): string[] {
  const out: string[] = [];
  const added = (a: readonly string[] | undefined, b: readonly string[] | undefined) => {
    const base = new Set(a ?? []);
    return [...new Set(b ?? [])].filter((x) => !base.has(x)).sort();
  };
  const names = (list: unknown, key: string): string[] =>
    Array.isArray(list)
      ? list.map((e) => (e && typeof e === "object" ? String((e as Record<string, unknown>)[key] ?? "") : ""))
      : [];
  const a = (approved ?? {}) as unknown as Record<string, unknown>;
  const c = candidate as unknown as Record<string, unknown>;
  // Reuse the shared escalation predicate used by upgrade/install.
  const caps = [...new Set(diffAddedCapabilities(a.capabilities as string[] | undefined, c.capabilities as string[] | undefined))].sort();
  if (caps.length) out.push(`adds capabilities that were not granted: ${caps.join(", ")}`);
  const tools = added(names(a.tools, "name"), names(c.tools, "name"));
  if (tools.length) out.push(`adds tools ${tools.join(", ")}`);
  const hooks = added(names(a.webhooks, "endpointKey"), names(c.webhooks, "endpointKey"));
  if (hooks.length) out.push(`adds webhooks ${hooks.join(", ")}`);
  if (c.database !== undefined && canonicalJson(c.database) !== canonicalJson(a.database)) {
    out.push("changes database declaration");
  }
  // Reuse the host's own secret-ref walker (follows properties/items AND
  // allOf/anyOf/oneOf) so this gate cannot diverge from the binding path.
  const secretPaths = (schema: unknown): string[] =>
    schema && typeof schema === "object"
      ? [...collectSecretRefPaths(schema as Record<string, unknown>)]
      : [];
  const secrets = added(secretPaths(a.instanceConfigSchema), secretPaths(c.instanceConfigSchema));
  if (secrets.length) out.push(`adds secret-ref config fields ${secrets.join(", ")}`);
  return out;
}

export function pluginLoader(
  db: Db,
  options: PluginLoaderOptions = {},
  runtimeServices?: PluginRuntimeServices,
): PluginLoader {
  const {
    localPluginDir = DEFAULT_LOCAL_PLUGIN_DIR,
    migrationDb = db,
    enableLocalFilesystem = true,
    enableNpmDiscovery = true,
    escalationGateway,
    assertPackageActivation,
    installCapabilityAllowlist = [],
    resolvePackageRoot,
    prebuiltOnly = false,
    activationTimeoutRetryDelaysMs = DEFAULT_ACTIVATION_TIMEOUT_RETRY_DELAYS_MS,
    activationTimeoutOnDemandIntervalMs = DEFAULT_ACTIVATION_TIMEOUT_ON_DEMAND_INTERVAL_MS,
  } = options;
  const installCapabilityAllowSet = new Set(installCapabilityAllowlist);

  const registry = pluginRegistryService(db);
  const activationRetryScheduler = createWorkScheduler();
  const activeActivationRecoveries = new Set<Promise<unknown>>();
  const onDemandActivations = new Map<string, { at: number; inFlight: boolean }>();
  let shuttingDown = false;

  function trackActivationRecovery(work: () => Promise<unknown>, label: string, pluginId: string) {
    const running = work().catch((err: unknown) => {
      log.warn({ pluginId, err: err instanceof Error ? err.message : String(err) }, label);
    });
    activeActivationRecoveries.add(running);
    void running.finally(() => activeActivationRecoveries.delete(running));
  }

  async function stopActivationTimeoutRecovery() {
    shuttingDown = true;
    activationRetryScheduler.stop();
    while (activeActivationRecoveries.size > 0) await Promise.allSettled([...activeActivationRecoveries]);
  }

  async function activateForRecovery(plugin: PluginRecord, activationTimeoutRetry: number) {
    const result = await activatePlugin(plugin, { markErrorOnFailure: true, activationTimeoutRetry });
    if (!result.success) return;
    const latest = (await registry.getById(plugin.id)) as PluginRecord | null;
    if (latest?.status === "ready" && !shuttingDown) return;
    log.info({ pluginId: plugin.id, pluginKey: plugin.pluginKey, status: latest?.status ?? null },
      "plugin-loader: stopping a recovered plugin that an operator changed during its activation");
    await teardownPluginRuntime(plugin.id, plugin.pluginKey);
  }

  async function discardFailedWorkerHandle(pluginId: string) {
    const handle = runtimeServices?.workerManager.getWorker(pluginId);
    if (!handle || (handle.status !== "crashed" && handle.status !== "stopped")) return;
    await runtimeServices!.workerManager.stopWorker(pluginId);
  }
  const manifestValidator = pluginManifestValidator();
  const capabilityValidator = pluginCapabilityValidator();
  const log = logger.child({ service: "plugin-loader" });
  const hostVersion = runtimeServices?.instanceInfo.hostVersion;

  async function assertPageRoutePathsAvailable(manifest: PaperclipPluginManifestV1): Promise<void> {
    const requestedRoutePaths = getDeclaredPageRoutePaths(manifest);
    if (requestedRoutePaths.length === 0) return;

    const uniqueRequested = new Set(requestedRoutePaths);
    if (uniqueRequested.size !== requestedRoutePaths.length) {
      throw new Error(`Plugin ${manifest.id} declares duplicate page routePath values`);
    }

    const installedPlugins = await registry.listInstalled();
    for (const plugin of installedPlugins) {
      if (plugin.pluginKey === manifest.id) continue;
      const installedManifest = plugin.manifestJson as PaperclipPluginManifestV1 | null;
      if (!installedManifest) continue;
      const installedRoutePaths = new Set(getDeclaredPageRoutePaths(installedManifest));
      const conflictingRoute = requestedRoutePaths.find((routePath) => installedRoutePaths.has(routePath));
      if (conflictingRoute) {
        throw new Error(
          `Plugin ${manifest.id} routePath "${conflictingRoute}" conflicts with installed plugin ${plugin.pluginKey}`,
        );
      }
    }
  }

  // -------------------------------------------------------------------------
  // Internal helpers
  // -------------------------------------------------------------------------

  /**
   * Fetch a plugin from npm or local path, then parse and validate its manifest.
   *
   * This internal helper encapsulates the core plugin retrieval and validation
   * logic used by both install and upgrade operations. It handles:
   * 1. Resolving the package from npm or local filesystem.
   * 2. Installing the package via npm if necessary.
   * 3. Reading and parsing the plugin manifest.
   * 4. Validating API version compatibility.
   * 5. Validating manifest capabilities.
   *
   * @param installOptions - Options specifying the package to fetch.
   * @returns A `DiscoveredPlugin` object containing the validated manifest.
   */
  async function fetchAndValidate(
    installOptions: PluginInstallOptions,
  ): Promise<DiscoveredPlugin> {
    const { packageName, localPath, version, installDir } = installOptions;
    if (prebuiltOnly && !localPath) throw new Error("Managed plugins must come from the current image catalog");

    if (!packageName && !localPath) {
      throw new Error("Either packageName or localPath must be provided");
    }

    const targetInstallDir = installDir ?? localPluginDir;

    // Step 1 & 2: Resolve and install package
    let resolvedPackagePath: string;
    let resolvedPackageName: string;

    if (localPath) {
      // Local path install — validate the directory exists
      const absLocalPath = path.resolve(localPath);
      if (!existsSync(absLocalPath)) {
        throw new Error(`Local plugin path does not exist: ${absLocalPath}`);
      }
      resolvedPackagePath = absLocalPath;
      const pkgJson = await readPackageJson(absLocalPath);
      resolvedPackageName =
        typeof pkgJson?.["name"] === "string"
          ? pkgJson["name"]
          : path.basename(absLocalPath);

      log.info(
        { localPath: absLocalPath, packageName: resolvedPackageName },
        "plugin-loader: fetching plugin from local path",
      );
    } else {
      // npm install
      const spec = version ? `${packageName}@${version}` : packageName!;

      log.info(
        { spec, installDir: targetInstallDir },
        "plugin-loader: fetching plugin from npm",
      );

      try {
        // Use execFile (not exec) to avoid shell injection from package name/version.
        // --ignore-scripts prevents preinstall/install/postinstall hooks from
        // executing arbitrary code on the host before manifest validation.
        await execFileAsync(
          "npm",
          ["install", spec, "--prefix", targetInstallDir, "--save", "--ignore-scripts"],
          { timeout: 120_000 }, // 2 minute timeout for npm install
        );
      } catch (err) {
        throw new Error(`npm install failed for ${spec}: ${String(err)}`);
      }

      // Resolve the package path after installation
      const nodeModulesPath = path.join(targetInstallDir, "node_modules");
      resolvedPackageName = packageName!;

      // Handle scoped packages
      if (resolvedPackageName.startsWith("@")) {
        const [scope, name] = resolvedPackageName.split("/");
        resolvedPackagePath = path.join(nodeModulesPath, scope!, name!);
      } else {
        resolvedPackagePath = path.join(nodeModulesPath, resolvedPackageName);
      }

      if (!existsSync(resolvedPackagePath)) {
        throw new Error(
          `Package directory not found after installation: ${resolvedPackagePath}`,
        );
      }
    }

    // Step 3: Read and validate plugin manifest
    // Note: this.loadManifest (used via current context)
    assertPackageActivation?.({ packageRoot: resolvedPackagePath });
    const pkgJson = await readPackageJson(resolvedPackagePath);
    if (!pkgJson) throw new Error(`Missing package.json at ${resolvedPackagePath}`);

    if (localPath && !prebuiltOnly) {
      await ensureLocalPluginBuilt(resolvedPackagePath, pkgJson);
    }

    const manifestPath = resolveManifestPath(resolvedPackagePath, pkgJson);
    if (!manifestPath || !existsSync(manifestPath)) {
      const manualBuildHint = localPath
        ? formatLocalPluginManualBuildHint(resolvedPackagePath, pkgJson)
        : "";
      throw new Error(
        `Package ${resolvedPackageName} at ${resolvedPackagePath} does not appear to be a Paperclip plugin (no manifest found).${manualBuildHint}`,
      );
    }

    const manifest = await loadManifestFromPath(manifestPath);
    assertPackageActivation?.({ packageRoot: resolvedPackagePath, pluginKey: manifest.id, manifest });

    // Step 4: Reject incompatible plugin API versions
    if (!manifestValidator.getSupportedVersions().includes(manifest.apiVersion)) {
      throw new Error(
        `Plugin ${manifest.id} declares apiVersion ${manifest.apiVersion} which is not supported by this host. ` +
          `Supported versions: ${manifestValidator.getSupportedVersions().join(", ")}`,
      );
    }

    // Step 5: Validate manifest capabilities are consistent
    const capResult = capabilityValidator.validateManifestCapabilities(manifest);
    if (!capResult.allowed) {
      throw new Error(
        `Plugin ${manifest.id} manifest has inconsistent capabilities. ` +
          `Missing required capabilities for declared features: ${capResult.missing.join(", ")}`,
      );
    }

    await assertPageRoutePathsAvailable(manifest);

    // Step 6: Reject plugins that require a newer host than the running server
    const minimumHostVersion = getMinimumHostVersion(manifest);
    if (minimumHostVersion && hostVersion) {
      if (compareSemver(hostVersion, minimumHostVersion) < 0) {
        throw new Error(
          `Plugin ${manifest.id} requires host version ${minimumHostVersion} or newer, ` +
            `but this server is running ${hostVersion}`,
        );
      }
    }

    // Use the version declared in the manifest (required field per the spec)
    const resolvedVersion = manifest.version;

    // Content digest of the resolved package — the integrity anchor a parked
    // upgrade is pinned to at completion.
    const digest = await computePackageContentDigest(resolvedPackagePath);

    return {
      packagePath: resolvedPackagePath,
      packageName: resolvedPackageName,
      version: resolvedVersion,
      source: localPath ? "local-filesystem" : "npm",
      manifest,
      digest,
    };
  }

  /**
   * Snapshot a verified local-path package into content-addressed immutable
   * storage and return the snapshot path. Copies the *entire resolved
   * tree* — including `node_modules` and dereferencing in-tree symlinks, which
   * {@link computePackageContentDigest} deliberately excludes — so the bytes
   * that will be required at load time are a host-controlled copy, not the
   * mutable (board-approved but attacker-writable) source dir.
   *
   * The copy is performed by {@link copyVerifiedPackageTree}, NOT a blanket
   * `cp(..., { dereference: true })`: out-of-tree symlink targets, devices,
   * FIFOs, and sockets are refused/skipped and the total size/file count is
   * bounded, so the snapshot cannot become a vehicle for smuggling
   * arbitrary host-file bytes into the worker-readable tree or for a copy-time
   * disk/hang DoS.
   *
   * Closes the two residuals the digest-only anchor left open:
   * - **Verify-then-load TOCTOU**: `completeUpgrade` and the worker load this
   *   snapshot, so a swap of the source *after* approval can no longer reach the
   *   loader — the check-time and use-time bytes are the same immutable copy.
   * - **Unhashed deps/symlinks (OWASP A08)**: the loaded artifact is the
   *   snapshot, whose `node_modules`/symlinked code cannot be swapped after the
   *   copy, making the digest's `node_modules`/symlink exclusion moot for what
   *   actually runs.
   *
   * Content-addressed and idempotent: a re-park at the same digest reuses an
   * existing, still-matching snapshot; a corrupt/mismatched one is rebuilt. The
   * tree is built under a temp name and atomically `rename`d into place, so a
   * crash mid-copy never publishes a partial snapshot and a concurrent park to
   * the same digest converges on byte-equivalent content.
   */
  async function ensureUpgradeSnapshot(packageRoot: string, digest: string): Promise<string> {
    const dest = upgradeSnapshotPathFor(localPluginDir, digest);
    if (existsSync(dest)) {
      try {
        if ((await computePackageContentDigest(dest)) === digest) return dest;
      } catch {
        // fall through and rebuild from the source
      }
      log.warn(
        { dest, digest },
        "plugin-loader: existing upgrade snapshot failed its digest re-check — rebuilding",
      );
      await rm(dest, { recursive: true, force: true });
    }

    await mkdir(path.dirname(dest), { recursive: true });
    const tmp = `${dest}.tmp-${randomUUID()}`;
    await rm(tmp, { recursive: true, force: true });
    // Materialize in-tree symlink targets (a symlinked entrypoint or pnpm-style
    // node_modules) while refusing out-of-tree targets, devices/FIFOs/sockets,
    // and oversized trees. On any violation, discard the partial temp
    // tree so a rejected/over-budget copy never publishes a snapshot.
    try {
      await copyVerifiedPackageTree(packageRoot, tmp);
    } catch (err) {
      await rm(tmp, { recursive: true, force: true });
      throw err;
    }
    try {
      await rename(tmp, dest);
    } catch (err) {
      // A concurrent park may have published the same content first. Snapshots
      // are content-addressed, so an existing dest is byte-equivalent — drop
      // ours and converge on theirs.
      await rm(tmp, { recursive: true, force: true });
      if (!existsSync(dest)) throw err;
    }
    return dest;
  }

  /**
   * Prune upgrade snapshots no longer referenced by any installed plugin's
   * `packagePath`. Snapshots are content-addressed and accumulate one
   * dir per distinct digest; nothing else removes them, so without this they
   * grow unbounded on disk. Called after a successful completion, a revert, and
   * an uninstall — the points at which a snapshot can become unreferenced.
   *
   * Best-effort and idempotent: it never throws into its caller (a GC failure
   * must not fail an upgrade/uninstall), skips in-flight `*.tmp-*` builds, and
   * keeps every snapshot still pointed at by a live plugin row.
   */
  async function pruneUnreferencedSnapshots(): Promise<void> {
    const snapRoot = path.join(localPluginDir, UPGRADE_SNAPSHOT_DIRNAME);
    if (!existsSync(snapRoot)) return;
    try {
      const installed = (await registry.listInstalled()) as PluginRecord[];
      const referenced = new Set(
        installed
          .map((p) => p.packagePath)
          .filter((p): p is string => !!p)
          .map((p) => path.resolve(p)),
      );
      const entries = await readdir(snapRoot);
      for (const entry of entries) {
        // Leave partially-built temp trees to their own copy path.
        if (entry.includes(".tmp-")) continue;
        const abs = path.join(snapRoot, entry);
        if (referenced.has(path.resolve(abs))) continue;
        await rm(abs, { recursive: true, force: true });
        log.info({ snapshot: abs }, "plugin-loader: pruned unreferenced upgrade snapshot");
      }
    } catch (err) {
      log.warn(
        { err: err instanceof Error ? err.message : String(err) },
        "plugin-loader: upgrade-snapshot GC failed (non-fatal)",
      );
    }
  }

  /**
   * Attempt to load and validate a plugin manifest from a resolved path.
   * Returns the manifest on success or throws with a descriptive error.
   *
   * Uses {@link loadManifestModule} so install/upgrade observe rebuilds on
   * disk instead of a stale ESM-cached module.
   */
  async function loadManifestFromPath(
    manifestPath: string,
  ): Promise<PaperclipPluginManifestV1> {
    let raw: unknown;

    try {
      raw = await loadManifestModule(manifestPath);
    } catch (err) {
      throw new Error(
        `Failed to load manifest module at ${manifestPath}: ${String(err)}`,
      );
    }

    return manifestValidator.parseOrThrow(raw);
  }

  async function loadManifestFromPackageRoot(
    packageRoot: string,
  ): Promise<PaperclipPluginManifestV1 | null> {
    const pkgJson = await readPackageJson(packageRoot);
    if (!pkgJson) return null;

    const manifestPath = resolveManifestPath(packageRoot, pkgJson);
    if (!manifestPath || !existsSync(manifestPath)) return null;

    return loadManifestFromPath(manifestPath);
  }

  async function refreshPluginManifestFromPackage(
    plugin: PluginRecord,
    packageRoot: string,
  ): Promise<PluginRecord> {
    const manifest = await loadManifestFromPackageRoot(packageRoot);
    if (!manifest) {
      throw new Error(`Plugin package ${plugin.packageName} no longer exposes a Paperclip manifest`);
    }
    if (manifest.id !== plugin.pluginKey) {
      throw new Error(
        `Plugin manifest ID '${manifest.id}' does not match installed plugin '${plugin.pluginKey}'`,
      );
    }

    assertPackageActivation?.({ packageRoot, installedPackagePath: plugin.packagePath, pluginKey: plugin.pluginKey, manifest, previousManifest: plugin.manifestJson });
    if (canonicalJson(manifest) === canonicalJson(plugin.manifestJson)) {
      return plugin;
    }

    // SECURITY: activation-time refresh must never widen privilege. Any
    // privilege-bearing addition must go through POST /api/plugins/:id/upgrade
    // (capability-escalation approval gate). Fail activation closed instead.
    const escalations = diffPrivilegeEscalations(
      plugin.manifestJson as PaperclipPluginManifestV1 | null,
      manifest,
    );
    if (escalations.length > 0) {
      log.warn(
        { pluginId: plugin.id, pluginKey: plugin.pluginKey, escalations },
        "plugin-loader: on-disk manifest escalates privilege — refusing activation-time refresh",
      );
      throw new Error(
        `On-disk manifest for plugin ${plugin.pluginKey} escalates privilege (${escalations.join("; ")}); ` +
          `refusing to apply outside the approval gate — use POST /api/plugins/${plugin.id}/upgrade`,
      );
    }

    log.warn(
      {
        pluginId: plugin.id,
        pluginKey: plugin.pluginKey,
        fromVersion: plugin.version,
        toVersion: manifest.version,
      },
      "plugin-loader: applying non-escalating on-disk manifest drift outside /upgrade",
    );

    await registry.update(plugin.id, {
      packageName: plugin.packageName,
      version: manifest.version,
      manifest,
    });

    return {
      ...plugin,
      version: manifest.version,
      apiVersion: manifest.apiVersion,
      categories: manifest.categories,
      manifestJson: manifest,
    };
  }

  /**
   * Build a DiscoveredPlugin from a resolved package directory, or null
   * if the package is not a Paperclip plugin.
   */
  async function buildDiscoveredPlugin(
    packagePath: string,
    source: PluginSource,
  ): Promise<DiscoveredPlugin | null> {
    assertPackageActivation?.({ packageRoot: packagePath });
    const pkgJson = await readPackageJson(packagePath);
    if (!pkgJson) return null;

    const packageName = typeof pkgJson["name"] === "string" ? pkgJson["name"] : "";
    const version = typeof pkgJson["version"] === "string" ? pkgJson["version"] : "0.0.0";

    // Determine if this is a plugin package at all
    const hasPaperclipPlugin = "paperclipPlugin" in pkgJson;
    const nameMatchesConvention = isPluginPackageName(packageName);

    if (!hasPaperclipPlugin && !nameMatchesConvention) {
      return null;
    }

    const manifestPath = resolveManifestPath(packagePath, pkgJson);
    if (!manifestPath || !existsSync(manifestPath)) {
      // Found a potential plugin package but no manifest entry point — treat
      // as a discovery-only result with no manifest
      return {
        packagePath,
        packageName,
        version,
        source,
        manifest: null,
      };
    }

    try {
      const manifest = await loadManifestFromPath(manifestPath);
      assertPackageActivation?.({ packageRoot: packagePath, pluginKey: manifest.id, manifest });
      return {
        packagePath,
        packageName,
        version,
        source,
        manifest,
      };
    } catch (err) {
      // Rethrow with context — callers catch and route to the errors array
      throw new Error(
        `Plugin ${packageName}: ${String(err)}`,
      );
    }
  }

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  return {
    // -----------------------------------------------------------------------
    // discoverAll
    // -----------------------------------------------------------------------

    async discoverAll(npmSearchDirs?: string[]): Promise<PluginDiscoveryResult> {
      const allDiscovered: DiscoveredPlugin[] = [];
      const allErrors: Array<{ packagePath: string; packageName: string; error: string }> = [];
      const sources: PluginSource[] = [];

      if (enableLocalFilesystem) {
        sources.push("local-filesystem");
        const fsResult = await this.discoverFromLocalFilesystem();
        allDiscovered.push(...fsResult.discovered);
        allErrors.push(...fsResult.errors);
      }

      if (enableNpmDiscovery) {
        sources.push("npm");
        const npmResult = await this.discoverFromNpm(npmSearchDirs);
        // Deduplicate against already-discovered packages (same package path)
        const existingPaths = new Set(allDiscovered.map((d) => d.packagePath));
        for (const plugin of npmResult.discovered) {
          if (!existingPaths.has(plugin.packagePath)) {
            allDiscovered.push(plugin);
          }
        }
        allErrors.push(...npmResult.errors);
      }

      // Future: registry source (options.registryUrl)
      if (options.registryUrl) {
        sources.push("registry");
        log.warn(
          { registryUrl: options.registryUrl },
          "plugin-loader: remote registry discovery is not yet implemented",
        );
      }

      log.info(
        {
          discovered: allDiscovered.length,
          errors: allErrors.length,
          sources,
        },
        "plugin-loader: discovery complete",
      );

      return { discovered: allDiscovered, errors: allErrors, sources };
    },

    // -----------------------------------------------------------------------
    // discoverFromLocalFilesystem
    // -----------------------------------------------------------------------

    async discoverFromLocalFilesystem(dir?: string): Promise<PluginDiscoveryResult> {
      const scanDir = dir ?? localPluginDir;
      const discovered: DiscoveredPlugin[] = [];
      const errors: Array<{ packagePath: string; packageName: string; error: string }> = [];

      if (!existsSync(scanDir)) {
        log.debug(
          { dir: scanDir },
          "plugin-loader: local plugin directory does not exist, skipping",
        );
        return { discovered, errors, sources: ["local-filesystem"] };
      }

      let entries: string[];
      try {
        entries = await readdir(scanDir);
      } catch (err) {
        log.warn({ dir: scanDir, err }, "plugin-loader: failed to read local plugin directory");
        return { discovered, errors, sources: ["local-filesystem"] };
      }

      for (const entry of entries) {
        // Skip dot-directories: these are host-managed internals (e.g. the
        // `.upgrade-snapshots` content-addressed store), not plugin
        // packages. Without this the non-recursive sweep calls
        // `buildDiscoveredPlugin` on them every pass and logs a spurious
        // "no manifest" error entry on every pass (discovery noise).
        if (entry.startsWith(".")) continue;

        const entryPath = path.join(scanDir, entry);

        // Check if entry is a directory
        let entryStat;
        try {
          entryStat = await stat(entryPath);
        } catch {
          continue;
        }
        if (!entryStat.isDirectory()) continue;

        // Handle scoped packages: @scope/plugin-name is a subdirectory
        if (entry.startsWith("@")) {
          let scopedEntries: string[];
          try {
            scopedEntries = await readdir(entryPath);
          } catch {
            continue;
          }
          for (const scopedEntry of scopedEntries) {
            const scopedPath = path.join(entryPath, scopedEntry);
            try {
              const scopedStat = await stat(scopedPath);
              if (!scopedStat.isDirectory()) continue;
              const plugin = await buildDiscoveredPlugin(scopedPath, "local-filesystem");
              if (plugin) discovered.push(plugin);
            } catch (err) {
              errors.push({
                packagePath: scopedPath,
                packageName: `${entry}/${scopedEntry}`,
                error: String(err),
              });
            }
          }
          continue;
        }

        try {
          const plugin = await buildDiscoveredPlugin(entryPath, "local-filesystem");
          if (plugin) discovered.push(plugin);
        } catch (err) {
          const pkgJson = await readPackageJson(entryPath);
          const packageName =
            typeof pkgJson?.["name"] === "string" ? pkgJson["name"] : entry;
          errors.push({ packagePath: entryPath, packageName, error: String(err) });
        }
      }

      log.debug(
        { dir: scanDir, discovered: discovered.length, errors: errors.length },
        "plugin-loader: local filesystem scan complete",
      );

      return { discovered, errors, sources: ["local-filesystem"] };
    },

    // -----------------------------------------------------------------------
    // discoverFromNpm
    // -----------------------------------------------------------------------

    async discoverFromNpm(searchDirs?: string[]): Promise<PluginDiscoveryResult> {
      const discovered: DiscoveredPlugin[] = [];
      const errors: Array<{ packagePath: string; packageName: string; error: string }> = [];

      // Determine the node_modules directories to search.
      // When searchDirs is undefined OR empty, fall back to the conventional
      // defaults (cwd/node_modules and localPluginDir/node_modules).
      // To search nowhere explicitly, pass a non-empty array of non-existent paths.
      const dirsToSearch: string[] = searchDirs && searchDirs.length > 0 ? searchDirs : [];

      if (dirsToSearch.length === 0) {
        // Default: search node_modules relative to the process working directory
        // and also the local plugin dir's node_modules
        const cwdNodeModules = path.join(process.cwd(), "node_modules");
        const localNodeModules = path.join(localPluginDir, "node_modules");

        if (existsSync(cwdNodeModules)) dirsToSearch.push(cwdNodeModules);
        if (existsSync(localNodeModules)) dirsToSearch.push(localNodeModules);
      }

      for (const nodeModulesDir of dirsToSearch) {
        if (!existsSync(nodeModulesDir)) continue;

        let entries: string[];
        try {
          entries = await readdir(nodeModulesDir);
        } catch {
          continue;
        }

        for (const entry of entries) {
          const entryPath = path.join(nodeModulesDir, entry);

          // Handle scoped packages (@scope/*)
          if (entry.startsWith("@")) {
            let scopedEntries: string[];
            try {
              scopedEntries = await readdir(entryPath);
            } catch {
              continue;
            }
            for (const scopedEntry of scopedEntries) {
              const fullName = `${entry}/${scopedEntry}`;
              if (!isPluginPackageName(fullName)) continue;

              const scopedPath = path.join(entryPath, scopedEntry);
              try {
                const plugin = await buildDiscoveredPlugin(scopedPath, "npm");
                if (plugin) discovered.push(plugin);
              } catch (err) {
                errors.push({
                  packagePath: scopedPath,
                  packageName: fullName,
                  error: String(err),
                });
              }
            }
            continue;
          }

          // Non-scoped packages: check naming convention
          if (!isPluginPackageName(entry)) continue;

          let entryStat;
          try {
            entryStat = await stat(entryPath);
          } catch {
            continue;
          }
          if (!entryStat.isDirectory()) continue;

          try {
            const plugin = await buildDiscoveredPlugin(entryPath, "npm");
            if (plugin) discovered.push(plugin);
          } catch (err) {
            const pkgJson = await readPackageJson(entryPath);
            const packageName =
              typeof pkgJson?.["name"] === "string" ? pkgJson["name"] : entry;
            errors.push({ packagePath: entryPath, packageName, error: String(err) });
          }
        }
      }

      log.debug(
        { searchDirs: dirsToSearch, discovered: discovered.length, errors: errors.length },
        "plugin-loader: npm discovery scan complete",
      );

      return { discovered, errors, sources: ["npm"] };
    },

    // -----------------------------------------------------------------------
    // loadManifest
    // -----------------------------------------------------------------------

    async loadManifest(packagePath: string): Promise<PaperclipPluginManifestV1 | null> {
      assertPackageActivation?.({ packageRoot: packagePath });
      const pkgJson = await readPackageJson(packagePath);
      if (!pkgJson) return null;

      const hasPaperclipPlugin = "paperclipPlugin" in pkgJson;
      const packageName = typeof pkgJson["name"] === "string" ? pkgJson["name"] : "";
      const nameMatchesConvention = isPluginPackageName(packageName);

      if (!hasPaperclipPlugin && !nameMatchesConvention) {
        return null;
      }

      const manifestPath = resolveManifestPath(packagePath, pkgJson);
      if (!manifestPath || !existsSync(manifestPath)) return null;

      const manifest = await loadManifestFromPath(manifestPath);
      assertPackageActivation?.({ packageRoot: packagePath, pluginKey: manifest.id, manifest });
      return manifest;
    },

    // -----------------------------------------------------------------------
    // installPlugin
    // -----------------------------------------------------------------------

    async installPlugin(installOptions: PluginInstallOptions): Promise<InstallPluginResult> {
      const discovered = await fetchAndValidate(installOptions);
      const manifest = discovered.manifest!;
      const declaredCapabilities: string[] = [...(manifest.capabilities ?? [])];

      // SECURITY-CRITICAL: install-time capability-escalation gate. Install
      // must not be a side door around the `/upgrade` approval:
      // - Reinstall over a soft-uninstalled row reuses the same plugin id and
      //   all plugin data, so it is diffed against the stored (granted)
      //   capabilities exactly like an upgrade.
      // - A fresh install (no row) with a gateway configured parks when it
      //   declares any capability outside the operator allowlist. Without a
      //   gateway, fresh installs keep the previous behavior.
      const existing = (await registry.getByKey(manifest.id)) as PluginRecord | null;
      let park:
        | { fromCapabilities: string[]; fromVersion: string; addedCapabilities: string[] }
        | null = null;
      if (!installOptions.exemptFromCapabilityGate) {
        if (existing && existing.status === "uninstalled") {
          const grantedCapabilities: string[] = [...(existing.manifestJson?.capabilities ?? [])];
          const addedCapabilities = diffAddedCapabilities(grantedCapabilities, declaredCapabilities);
          if (addedCapabilities.length > 0) {
            if (!escalationGateway) {
              log.warn(
                { pluginId: existing.id, pluginKey: manifest.id, addedCapabilities },
                "plugin-loader: reinstall introduces new capabilities and no escalation gateway is configured — refusing",
              );
              throw ungovernedEscalationError(manifest.id, addedCapabilities, grantedCapabilities);
            }
            park = {
              fromCapabilities: grantedCapabilities,
              fromVersion: existing.version,
              addedCapabilities,
            };
          }
        } else if (!existing && escalationGateway) {
          const notAllowlisted = declaredCapabilities.filter((c) => !installCapabilityAllowSet.has(c));
          if (notAllowlisted.length > 0) {
            // The approval lists ALL declared capabilities: nothing is granted yet.
            park = { fromCapabilities: [], fromVersion: "", addedCapabilities: declaredCapabilities };
          }
        }
      }

      if (park && escalationGateway) {
        const gateway = escalationGateway;
        const gate = park;
        // Snapshot the verified bytes BEFORE filing (same anchor as /upgrade).
        if (discovered.source === "local-filesystem") {
          await ensureUpgradeSnapshot(discovered.packagePath, discovered.digest!);
        }
        let pluginId = "";
        let approvalId = "";
        // One transaction: the row write and the approval filing succeed
        // together. If the gateway throws, the row change rolls back — a fresh
        // install leaves no row and a reinstall stays `uninstalled` (fail closed).
        // Known gap: the gateway writes on the outer db, so a commit failure
        // AFTER `file` succeeded leaves an orphan pending approval. Approving it
        // is a no-op (completeUpgrade requires `upgrade_pending`), so it is
        // harmless and the board can reject it.
        await db.transaction(async (tx) => {
          const txRegistry = pluginRegistryService(tx as unknown as Db);
          if (existing) {
            pluginId = existing.id;
            // Do NOT write the new source to the row. version, manifest,
            // packageName and packagePath stay the granted contract. The new
            // source travels in the approval payload, and only
            // `completeUpgrade` applies it. A rejection then leaves the row on
            // its previous source.
          } else {
            // Store the manifest with NO granted capabilities. `completeUpgrade`
            // then diffs against [] so the approval must cover every declared
            // capability, and an operator `enable` on the parked row can never
            // run the worker with unapproved capabilities.
            const row = await txRegistry.install(
              {
                packageName: discovered.packageName,
                packagePath: discovered.source === "local-filesystem" ? discovered.packagePath : undefined,
              },
              { ...manifest, capabilities: [] },
            );
            if (!row) throw new Error(`Plugin install did not return a registry row: ${manifest.id}`);
            pluginId = row.id;
          }
          await txRegistry.updateStatus(pluginId, { status: "upgrade_pending" });
          approvalId =
            (await gateway.findPending({ pluginId, toVersion: manifest.version })) ??
            (await gateway.file({
              pluginId,
              pluginKey: manifest.id,
              fromVersion: gate.fromVersion,
              toVersion: manifest.version,
              fromCapabilities: gate.fromCapabilities,
              toCapabilities: declaredCapabilities,
              addedCapabilities: gate.addedCapabilities,
              digest: discovered.digest!,
              origin: "install",
              packageName: discovered.packageName,
              ...(discovered.source === "local-filesystem" ? { packagePath: discovered.packagePath } : {}),
            }));
        });

        log.warn(
          {
            pluginId,
            pluginKey: manifest.id,
            approvalId,
            reinstall: Boolean(existing),
            capabilities: declaredCapabilities,
            addedCapabilities: gate.addedCapabilities,
          },
          "plugin-loader: install requires capability approval — parked in upgrade_pending pending board approval",
        );

        return {
          ...discovered,
          installStatus: "upgrade_pending",
          approvalId,
          capabilities: declaredCapabilities,
          addedCapabilities: gate.addedCapabilities,
        };
      }

      // Step 6: Persist install record and apply plugin-owned schema migrations
      // in one database transaction. If migration validation fails, the plugin
      // row, namespace record, migration ledger, and created schema all roll back.
      const installDb = manifest.database ? migrationDb : db;
      await installDb.transaction(async (tx) => {
        const txDb = tx as unknown as Db;
        const txRegistry = pluginRegistryService(txDb);
        const installed = await txRegistry.install(
          {
            packageName: discovered.packageName,
            packagePath: discovered.source === "local-filesystem" ? discovered.packagePath : undefined,
          },
          manifest,
          { idempotent: prebuiltOnly },
        );

        if (!installed) {
          throw new Error(`Plugin install did not return a registry row: ${manifest.id}`);
        }

        if (manifest.database) {
          await pluginDatabaseService(txDb).applyMigrations(
            installed.id,
            manifest,
            discovered.packagePath,
            { persistFailure: false },
          );
        }
      }).finally(announcePluginManifestChange);

      log.info(
        {
          pluginId: manifest.id,
          packageName: discovered.packageName,
          version: discovered.version,
          capabilities: manifest.capabilities,
        },
        "plugin-loader: plugin installed successfully",
      );

      return {
        ...discovered,
        installStatus: "installed",
        approvalId: null,
        capabilities: declaredCapabilities,
        addedCapabilities: [],
      };
    },

    // -----------------------------------------------------------------------
    // upgradePlugin
    // -----------------------------------------------------------------------

    /**
     * Upgrade an already-installed plugin to a newer version.
     *
     * This method:
     * 1. Fetches and validates the new plugin package using `fetchAndValidate`.
     * 2. Ensures the new manifest ID matches the existing plugin ID for safety.
     * 3. Detects capability escalation (caps in the new manifest but not the old).
     *    - No new caps → updates the record in place and returns `status: "ready"`.
     *    - New caps + an escalation gateway → parks the row in `upgrade_pending`
     *      and files a capability-escalation approval WITHOUT mutating the
     *      version/manifest/caps, returning `status: "upgrade_pending"`.
     *    - New caps + no gateway → throws (fail-closed default).
     *
     * @param pluginId - The UUID of the plugin to upgrade.
     * @param upgradeOptions - Options for the upgrade (packageName, localPath, version).
     * @returns Old/new manifests, discovery metadata, the added caps, and whether
     *   the upgrade was applied (`ready`) or parked for approval (`upgrade_pending`).
     * @throws {Error} If the plugin is not found, the new manifest ID differs, or
     *   the upgrade escalates capabilities and no escalation gateway is configured.
     */
    async upgradePlugin(
      pluginId: string,
      upgradeOptions: Omit<PluginInstallOptions, "installDir">,
    ): Promise<UpgradePluginResult> {
      const plugin = (await registry.getById(pluginId)) as PluginRecord | null;
      if (!plugin) throw new Error(`Plugin not found: ${pluginId}`);

      const oldManifest = plugin.manifestJson;
      const {
        packageName = plugin.packageName,
        // For local-path installs, fall back to the stored packagePath so
        // `upgradePlugin` can re-read the manifest from disk without needing
        // the caller to re-supply the path every time.
        localPath = resolvePackageRoot ? resolvePackageRoot(plugin) : plugin.packagePath ?? undefined,
        version,
      } = upgradeOptions;

      log.info(
        { pluginId, packageName, version, localPath },
        "plugin-loader: upgrading plugin",
      );

      // 1. Fetch/Install the new version
      const discovered = await fetchAndValidate({
        packageName,
        localPath,
        version,
        installDir: localPluginDir,
      });

      const newManifest = discovered.manifest!;

      // 2. Validate it's the same plugin ID
      if (newManifest.id !== oldManifest.id) {
        throw new Error(
          `Upgrade failed: new manifest ID '${newManifest.id}' does not match existing plugin ID '${oldManifest.id}'`,
        );
      }

      // 3. Detect capability escalation — new capabilities not in the old manifest
      const oldCaps = new Set(oldManifest.capabilities ?? []);
      const newCaps = newManifest.capabilities ?? [];
      const addedCapabilities = diffAddedCapabilities(oldManifest.capabilities, newCaps);

      if (addedCapabilities.length > 0) {
        // Fail closed when no governance path is wired: never silently escalate.
        if (!escalationGateway) {
          log.warn(
            { pluginId, addedCapabilities, oldVersion: oldManifest.version, newVersion: newManifest.version },
            "plugin-loader: upgrade introduces new capabilities and no escalation gateway is configured — refusing",
          );
          throw ungovernedEscalationError(pluginId, addedCapabilities, [...oldCaps]);
        }

        // SECURITY-CRITICAL: snapshot the verified bytes to immutable storage
        // BEFORE filing, so the approval the board sees is backed by a stored,
        // content-addressed copy and a later swap of the source can reach
        // neither `completeUpgrade` nor the worker. Only local-path sources load in place; npm
        // packages resolve hoisted deps from the shared `node_modules` and must
        // not be copied in isolation, so they keep the digest-only anchor.
        if (discovered.source === "local-filesystem") {
          await ensureUpgradeSnapshot(discovered.packagePath, discovered.digest!);
        }

        // Idempotency: if we are already parked for this exact target version,
        // converge — do NOT file a second approval (criterion 5).
        const existingApprovalId = await escalationGateway.findPending({
          pluginId,
          toVersion: newManifest.version,
        });
        if (existingApprovalId && plugin.status === "upgrade_pending") {
          log.info(
            { pluginId, approvalId: existingApprovalId, toVersion: newManifest.version },
            "plugin-loader: upgrade already parked for this target — converging without re-filing",
          );
          return {
            oldManifest,
            newManifest,
            discovered,
            addedCapabilities,
            status: "upgrade_pending",
            approvalId: existingApprovalId,
          };
        }

        // SECURITY-CRITICAL lifecycle guard: parking is the `→ upgrade_pending`
        // transition, which `VALID_TRANSITIONS` permits ONLY from `ready`. Refuse
        // to park a plugin an operator has deliberately disabled or that is
        // error-quarantined, so a (later rejected) upgrade cannot silently flip
        // it back to `ready` via `revertPendingUpgrade`. The idempotent converge
        // path above is the one legitimate non-`ready` entry and is handled first.
        if (plugin.status !== "ready") {
          throw new Error(
            `Cannot park plugin "${pluginId}" for capability-escalation approval from status "${plugin.status}": ` +
              `only a "ready" plugin may enter "upgrade_pending". ` +
              `A disabled or error-quarantined plugin must be re-enabled by an operator before it can be upgraded.`,
          );
        }

        const approvalId =
          existingApprovalId ??
          (await escalationGateway.file({
            pluginId,
            pluginKey: plugin.pluginKey,
            fromVersion: oldManifest.version,
            toVersion: newManifest.version,
            fromCapabilities: [...oldCaps],
            toCapabilities: [...newCaps],
            addedCapabilities,
            // Anchor the approval to the exact package contents.
            digest: discovered.digest!,
            origin: "upgrade",
          }));

        // Park WITHOUT touching version/manifest/caps. Because nothing else is
        // mutated, a rejection is a pure status restore and capabilities can
        // only ever grow through `completeUpgrade` (criteria 3 & 6).
        await registry.updateStatus(pluginId, { status: "upgrade_pending" });

        log.warn(
          { pluginId, approvalId, addedCapabilities, oldVersion: oldManifest.version, newVersion: newManifest.version },
          "plugin-loader: upgrade introduces new capabilities — parked in upgrade_pending pending board approval",
        );

        return {
          oldManifest,
          newManifest,
          discovered,
          addedCapabilities,
          status: "upgrade_pending",
          approvalId,
        };
      }

      // 4. Non-escalating upgrade — apply in place (criterion 4).
      await registry.update(pluginId, {
        packageName: discovered.packageName,
        version: discovered.version,
        manifest: newManifest,
      });

      return {
        oldManifest,
        newManifest,
        discovered,
        addedCapabilities: [],
        status: "ready",
        approvalId: null,
      };
    },

    // -----------------------------------------------------------------------
    // completeUpgrade / revertPendingUpgrade
    // -----------------------------------------------------------------------

    /**
     * SECURITY-CRITICAL: complete a parked (`upgrade_pending`) upgrade after
     * board approval. Re-fetches the target package, applies the new version +
     * manifest (and therefore the new capabilities), and returns the plugin to
     * `ready`. Plugin-scoped data (`plugin_config`, `plugin_state`, secret-ref
     * bindings) lives in separate tables and is left untouched. Idempotent.
     *
     * The applied package is bound to the board-approved contract: the loader
     * fetches the approval from the escalation gateway and refuses to apply a
     * package whose version differs from the approved `toVersion` or whose
     * capability delta exceeds the approved `addedCapabilities`. This is
     * enforced loader-side rather than trusting the caller's `upgradeOptions`,
     * so a swapped/re-published package cannot silently escalate capabilities
     * the board never saw.
     *
     * The applied package is additionally pinned to the content digest captured
     * at park: a package declaring the approved version and caps but carrying
     * different code (a mutable `localPath` swapped after approval) is
     * rejected. This closes the code-integrity residual the version + caps
     * checks alone leave open (OWASP A08).
     *
     * For local-path sources the bytes are loaded from the immutable snapshot
     * taken at park rather than re-read from the mutable source, which fully
     * closes the verify-then-load TOCTOU and covers the `node_modules`/
     * symlinked code the digest excludes. The completed row's `packagePath` is
     * repointed at that snapshot so the worker requires the approved bytes.
     */
    async completeUpgrade(
      pluginId: string,
      upgradeOptions: Omit<PluginInstallOptions, "installDir"> = {},
    ): Promise<PluginRecord> {
      const plugin = (await registry.getById(pluginId)) as PluginRecord | null;
      if (!plugin) throw new Error(`Plugin not found: ${pluginId}`);

      // Idempotency: nothing parked → no-op (converge).
      if (plugin.status !== "upgrade_pending") {
        log.info(
          { pluginId, status: plugin.status },
          "plugin-loader: completeUpgrade called on a plugin that is not upgrade_pending — no-op",
        );
        return plugin;
      }

      // Bind to the board-approved contract. Without a gateway we cannot verify
      // what was approved, so fail closed rather than apply an unbound package.
      if (!escalationGateway) {
        throw new Error(
          `Cannot complete parked upgrade for "${pluginId}": no escalation gateway is configured to verify the board-approved contract.`,
        );
      }
      const approved = await escalationGateway.findApproved({ pluginId });
      if (!approved) {
        throw new Error(
          `Cannot complete parked upgrade for "${pluginId}": no approved capability-escalation contract was found. ` +
            `The upgrade must be approved by the board before it can be applied.`,
        );
      }

      const oldManifest = plugin.manifestJson as PaperclipPluginManifestV1;
      // An install/reinstall park carries the approved source on the approval;
      // the row still points at the previous source until this step.
      const {
        packageName = approved.packageName ?? plugin.packageName,
        localPath = approved.packagePath ?? plugin.packagePath ?? undefined,
      } = upgradeOptions;

      // Prefer the immutable snapshot captured at park over the
      // mutable source. Loading the approved bytes from host-controlled storage
      // closes the verify-then-load TOCTOU and covers the `node_modules`/
      // symlinked code the digest excludes: a swap of the source after approval
      // can no longer reach the loader. Falls back to the source only for legacy
      // approvals with no snapshot (predating this anchor, or npm-sourced), preserving the
      // prior digest-only behavior and never widening it.
      let loadFromLocalPath = localPath;
      let snapshotPath: string | null = null;
      if (approved.digest) {
        const candidate = upgradeSnapshotPathFor(localPluginDir, approved.digest);
        if (existsSync(candidate)) {
          snapshotPath = candidate;
          loadFromLocalPath = candidate;
        }
      }

      // Pin the fetched version to the approved target — ignore any divergent
      // caller-supplied `version`.
      const discovered = await fetchAndValidate({
        packageName,
        localPath: loadFromLocalPath,
        version: approved.toVersion,
        installDir: localPluginDir,
      });
      const newManifest = discovered.manifest!;

      if (newManifest.id !== oldManifest.id) {
        throw new Error(
          `Upgrade completion failed: new manifest ID '${newManifest.id}' does not match existing plugin ID '${oldManifest.id}'`,
        );
      }

      // SECURITY-CRITICAL approval-binding checks. A version string is not an
      // integrity anchor for a mutable source, so verify BOTH the version and
      // the capability delta against the approved contract; fail closed (no
      // mutation, row stays parked) on any mismatch.
      if (discovered.version !== approved.toVersion) {
        log.warn(
          { pluginId, discoveredVersion: discovered.version, approvedVersion: approved.toVersion },
          "plugin-loader: completeUpgrade fetched a version that differs from the approved target — refusing",
        );
        throw new Error(
          `Cannot complete parked upgrade for "${pluginId}": fetched version "${discovered.version}" ` +
            `does not match the board-approved version "${approved.toVersion}".`,
        );
      }
      const fetchedAddedCaps = diffAddedCapabilities(oldManifest.capabilities, newManifest.capabilities);
      const approvedAddedCaps = new Set(approved.addedCapabilities);
      const unapprovedCaps = fetchedAddedCaps.filter((c) => !approvedAddedCaps.has(c));
      if (unapprovedCaps.length > 0) {
        log.warn(
          { pluginId, unapprovedCaps, approvedAddedCapabilities: approved.addedCapabilities },
          "plugin-loader: completeUpgrade fetched a manifest declaring capabilities the board never approved — refusing",
        );
        throw new Error(
          `Cannot complete parked upgrade for "${pluginId}": fetched manifest adds capabilities that were not approved: ` +
            `${unapprovedCaps.join(", ")}. The board approved [${approved.addedCapabilities.join(", ")}].`,
        );
      }

      // SECURITY-CRITICAL content-integrity check. The version + caps checks above pass a
      // package that declares the approved version and caps but carries
      // *different code* (a mutable `localPath` swapped after approval, or a
      // re-published version/tag). Pin to the digest captured at park: fail
      // closed (no mutation, row stays parked) on any mismatch. When the
      // approval predates this anchor (no stored digest) we cannot compare, so
      // fall through on version + caps — never widening, only adding a check.
      if (approved.digest) {
        if (discovered.digest !== approved.digest) {
          log.warn(
            { pluginId, discoveredDigest: discovered.digest, approvedDigest: approved.digest },
            "plugin-loader: completeUpgrade fetched package contents differ from the approved package — refusing",
          );
          throw new Error(
            `Cannot complete parked upgrade for "${pluginId}": fetched package content digest ` +
              `"${discovered.digest}" does not match the board-approved digest "${approved.digest}". ` +
              `The package contents changed after approval (same version, different code).`,
          );
        }
      } else {
        log.warn(
          { pluginId, approvalId: approved.approvalId },
          "plugin-loader: completeUpgrade has no approved content digest to verify against (approval predates the digest anchor) — applying on version + capability checks only",
        );
      }

      await registry.update(pluginId, {
        packageName: discovered.packageName,
        version: discovered.version,
        manifest: newManifest,
        // Repoint at the immutable snapshot so the worker requires the approved
        // bytes, not the mutable source. Left unset for legacy/npm
        // paths, which keep their existing packagePath.
        ...(snapshotPath ? { packagePath: snapshotPath } : {}),
      });
      const updated = await registry.updateStatus(pluginId, { status: "ready" });

      log.info(
        { pluginId, fromVersion: oldManifest.version, toVersion: newManifest.version },
        "plugin-loader: parked upgrade approved and completed",
      );

      // The prior packagePath (or any superseded snapshot) is now unreferenced.
      await pruneUnreferencedSnapshots();

      return (updated as PluginRecord | null) ?? ((await registry.getById(pluginId)) as PluginRecord);
    },

    /**
     * Revert a parked (`upgrade_pending`) upgrade after board rejection.
     * Parking never mutated the version/manifest/caps, so this only restores
     * the lifecycle status to `ready`. Idempotent.
     */
    async revertPendingUpgrade(
      pluginId: string,
      revertOptions: { origin?: CapabilityEscalationOrigin } = {},
    ): Promise<PluginRecord> {
      const plugin = (await registry.getById(pluginId)) as PluginRecord | null;
      if (!plugin) throw new Error(`Plugin not found: ${pluginId}`);

      if (plugin.status !== "upgrade_pending") {
        log.info(
          { pluginId, status: plugin.status },
          "plugin-loader: revertPendingUpgrade called on a plugin that is not upgrade_pending — no-op",
        );
        return plugin;
      }

      // An install/reinstall park never had an approved install, so a
      // rejection leaves it inactive. An /upgrade park restores `ready` at the
      // still-installed version.
      const restoreStatus = revertOptions.origin === "install" ? "uninstalled" : "ready";
      const updated = await registry.updateStatus(pluginId, { status: restoreStatus });

      log.info(
        { pluginId, version: plugin.version, origin: revertOptions.origin ?? "upgrade", restoreStatus },
        "plugin-loader: parked capability escalation rejected and reverted",
      );

      // The rejected upgrade's snapshot (if any) is no longer referenced.
      await pruneUnreferencedSnapshots();

      return (updated as PluginRecord | null) ?? ((await registry.getById(pluginId)) as PluginRecord);
    },

    // -----------------------------------------------------------------------
    // isSupportedApiVersion
    // -----------------------------------------------------------------------

    isSupportedApiVersion(apiVersion: number): boolean {
      return manifestValidator.getSupportedVersions().includes(apiVersion);
    },

    // -----------------------------------------------------------------------
    // cleanupInstallArtifacts
    // -----------------------------------------------------------------------

    async cleanupInstallArtifacts(plugin: PluginRecord): Promise<void> {
      if (prebuiltOnly) return;
      const managedTargets = new Set<string>();
      const managedNodeModulesDir = resolveManagedInstallPackageDir(localPluginDir, plugin.packageName);
      const directManagedDir = path.join(localPluginDir, plugin.packageName);

      managedTargets.add(managedNodeModulesDir);
      if (isPathInsideDir(directManagedDir, localPluginDir)) {
        managedTargets.add(directManagedDir);
      }
      if (plugin.packagePath && isPathInsideDir(plugin.packagePath, localPluginDir)) {
        managedTargets.add(path.resolve(plugin.packagePath));
      }

      const packageJsonPath = path.join(localPluginDir, "package.json");
      if (existsSync(packageJsonPath)) {
        try {
          await execFileAsync(
            "npm",
            ["uninstall", plugin.packageName, "--prefix", localPluginDir, "--ignore-scripts"],
            { timeout: 120_000 },
          );
        } catch (err) {
          log.warn(
            {
              pluginId: plugin.id,
              pluginKey: plugin.pluginKey,
              packageName: plugin.packageName,
              err: err instanceof Error ? err.message : String(err),
            },
            "plugin-loader: npm uninstall failed during cleanup, falling back to direct removal",
          );
        }
      }

      for (const target of managedTargets) {
        if (!existsSync(target)) continue;
        await rm(target, { recursive: true, force: true });
      }

      // The uninstalled plugin's snapshot (if its packagePath pointed at one) is
      // now unreferenced; reclaim it.
      await pruneUnreferencedSnapshots();
    },

    // -----------------------------------------------------------------------
    // getLocalPluginDir
    // -----------------------------------------------------------------------

    getLocalPluginDir(): string {
      return localPluginDir;
    },

    // -----------------------------------------------------------------------
    // hasRuntimeServices
    // -----------------------------------------------------------------------

    hasRuntimeServices(): boolean {
      return runtimeServices !== undefined;
    },

    // -----------------------------------------------------------------------
    // -----------------------------------------------------------------------
    // loadAll
    // -----------------------------------------------------------------------

    /**
     * loadAll — Loads and activates all plugins that are currently in 'ready' status.
     *
     * This method is typically called during server startup. It fetches all ready
     * plugins from the registry and attempts to activate them in parallel using
     * Promise.allSettled. Failures in individual plugins do not prevent others from loading.
     *
     * @returns A promise that resolves with summary statistics of the load operation.
     */
    async loadAll(): Promise<PluginLoadAllResult> {
      if (!runtimeServices) {
        throw new Error(
          "Cannot loadAll: no PluginRuntimeServices provided. " +
            "Pass runtime services as the third argument to pluginLoader().",
        );
      }

      log.info("plugin-loader: loading all ready plugins");

      // Fetch all plugins in ready status, ordered by installOrder
      const readyPlugins = (await registry.listByStatus("ready")) as PluginRecord[];

      // Retry plugins stranded in error status. An activation failure is often
      // environmental — missing package dependencies, a stale build output, a
      // module that moved under a pull — and the fix lands on disk without any
      // write to the plugin row, so the row would otherwise stay dead until an
      // operator flips it back by hand. One attempt per boot cannot crash-loop
      // within a running process, and a failed attempt re-records the error
      // through the normal markError path. The flip to ready must run BEFORE
      // activation: the error status only legally transitions to ready or
      // uninstalled, so a retry that failed while still in error status could
      // not re-mark itself as errored.
      const erroredPlugins = (await registry.listByStatus("error")) as PluginRecord[];
      const retriedPlugins: PluginRecord[] = [];
      for (const plugin of erroredPlugins) {
        try {
          const flipped = (await registry.updateStatus(plugin.id, { status: "ready" })) as PluginRecord | null;
          if (flipped) retriedPlugins.push(flipped);
        } catch (err) {
          log.warn(
            {
              pluginId: plugin.id,
              pluginKey: plugin.pluginKey,
              err: err instanceof Error ? err.message : String(err),
            },
            "plugin-loader: could not queue errored plugin for a boot retry",
          );
        }
      }
      if (retriedPlugins.length > 0) {
        log.info(
          { count: retriedPlugins.length, pluginKeys: retriedPlugins.map((plugin) => plugin.pluginKey) },
          "plugin-loader: retrying plugins that failed activation on a previous boot",
        );
      }

      const pluginsToLoad = [...readyPlugins, ...retriedPlugins];

      if (pluginsToLoad.length === 0) {
        log.info("plugin-loader: no ready plugins to load");
        return { total: 0, succeeded: 0, failed: 0, results: [] };
      }

      log.info(
        { count: pluginsToLoad.length },
        "plugin-loader: found ready plugins to load",
      );

      // Load plugins in parallel
      const results = await Promise.allSettled(
        pluginsToLoad.map((plugin) => activatePlugin(plugin))
      );

      const loadResults = results.map((r, i) => {
        if (r.status === "fulfilled") return r.value;
        return {
          plugin: pluginsToLoad[i]!,
          success: false,
          error: String(r.reason),
          registered: { worker: false, eventSubscriptions: 0, jobs: 0, webhooks: 0, tools: 0 },
        };
      });

      const succeeded = loadResults.filter((r) => r.success).length;
      const failed = loadResults.filter((r) => !r.success).length;

      log.info(
        {
          total: pluginsToLoad.length,
          succeeded,
          failed,
        },
        "plugin-loader: loadAll complete",
      );

      return {
        total: pluginsToLoad.length,
        succeeded,
        failed,
        results: loadResults,
      };
    },

    // -----------------------------------------------------------------------
    // loadSingle
    // -----------------------------------------------------------------------

    /**
     * loadSingle — Loads and activates a single plugin by its ID.
     *
     * This method retrieves the plugin from the registry, ensures it's in a valid
     * state, and then calls activatePlugin to start its worker and register its
     * capabilities (tools, jobs, etc.).
     *
     * @param pluginId - The UUID of the plugin to load.
     * @param options - Optional activation behavior overrides.
     * @returns A promise that resolves with the result of the activation.
     */
    async loadSingle(pluginId: string, options: PluginLoadSingleOptions = {}): Promise<PluginLoadResult> {
      if (!runtimeServices) {
        throw new Error(
          "Cannot loadSingle: no PluginRuntimeServices provided. " +
            "Pass runtime services as the third argument to pluginLoader().",
        );
      }

      const plugin = (await registry.getById(pluginId)) as PluginRecord | null;
      if (!plugin) {
        throw new Error(`Plugin not found: ${pluginId}`);
      }

      // If the plugin is in 'installed' status, transition it to 'ready' first.
      // lifecycleManager.load() transitions the status AND activates the plugin
      // via activateReadyPlugin() → loadSingle() (recursive call with 'ready'
      // status) → activatePlugin(). We must NOT call activatePlugin() again here,
      // as that would double-start the worker and duplicate registrations.
      if (plugin.status === "installed") {
        await runtimeServices.lifecycleManager.load(pluginId);
        const updated = (await registry.getById(pluginId)) as PluginRecord | null;
        if (!updated) throw new Error(`Plugin not found after status update: ${pluginId}`);
        return {
          plugin: updated,
          success: true,
          registered: { worker: true, eventSubscriptions: 0, jobs: 0, webhooks: 0, tools: 0 },
        };
      }

      // A parked upgrade never mutated version/manifest/caps, so the previous
      // version may keep running while the capability approval is pending.
      const parkedOk = options.allowUpgradePending === true && plugin.status === "upgrade_pending";
      if (plugin.status !== "ready" && !parkedOk) {
        throw new Error(
          `Cannot load plugin in status '${plugin.status}'. ` +
            `Plugin must be in 'installed' or 'ready' status.`,
        );
      }

      return activatePlugin(plugin, {
        markErrorOnFailure: options.markErrorOnFailure ?? true,
      });
    },

    // -----------------------------------------------------------------------
    // unloadSingle
    // -----------------------------------------------------------------------

    async unloadSingle(pluginId: string, pluginKey: string): Promise<void> {
      if (!runtimeServices) {
        throw new Error(
          "Cannot unloadSingle: no PluginRuntimeServices provided.",
        );
      }

      log.info(
        { pluginId, pluginKey },
        "plugin-loader: unloading single plugin",
      );

      await teardownPluginRuntime(pluginId, pluginKey);

      log.info(
        { pluginId, pluginKey },
        "plugin-loader: plugin unloaded successfully",
      );
    },

    // -----------------------------------------------------------------------
    // shutdownAll
    // -----------------------------------------------------------------------

    requestActivationTimeoutRecovery(plugin) {
      if (!runtimeServices || shuttingDown || !isPluginActivationTimeoutError(plugin)) return false;
      const previous = onDemandActivations.get(plugin.id);
      if (previous?.inFlight) return true;
      if (previous && Date.now() - previous.at < activationTimeoutOnDemandIntervalMs) return false;
      const attempt = { at: Date.now(), inFlight: true };
      onDemandActivations.set(plugin.id, attempt);
      trackActivationRecovery(async () => {
        try {
          const flipped = (await registry.updateStatusIf(plugin.id,
            { status: "error", lastErrorPrefix: PLUGIN_ACTIVATION_TIMEOUT_ERROR_PREFIX }, { status: "ready" })) as PluginRecord | null;
          if (!flipped || shuttingDown) return;
          log.info({ pluginId: plugin.id, pluginKey: flipped.pluginKey },
            "plugin-loader: re-activating a plugin errored by activation timeouts on demand");
          await discardFailedWorkerHandle(plugin.id);
          await activateForRecovery(flipped, activationTimeoutRetryDelaysMs.length);
        } finally { attempt.inFlight = false; }
      }, "plugin-loader: on-demand re-activation failed", plugin.id);
      return true;
    },

    stopActivationTimeoutRecovery,

    async shutdownAll(): Promise<void> {
      await stopActivationTimeoutRecovery();
      if (!runtimeServices) {
        throw new Error(
          "Cannot shutdownAll: no PluginRuntimeServices provided.",
        );
      }

      log.info("plugin-loader: shutting down all plugins");

      const { workerManager, jobScheduler } = runtimeServices;

      await finishServiceShutdown(() => jobScheduler.stop(), () => workerManager.stopAll());

      log.info("plugin-loader: all plugins shut down");
    },
  };

  // -------------------------------------------------------------------------
  // Internal: teardownPluginRuntime — shared by unloadSingle and activation
  // failure cleanup
  // -------------------------------------------------------------------------

  /**
   * Tear down a plugin's runtime state in this process: scheduler
   * registration, event subscriptions, agent tools, and the worker process.
   * Does not touch the plugin's database row.
   */
  async function teardownPluginRuntime(
    pluginId: string,
    pluginKey: string,
  ): Promise<void> {
    if (!runtimeServices) return;

    const {
      workerManager,
      eventBus,
      jobScheduler,
      toolDispatcher,
    } = runtimeServices;

    // 1. Unregister from job scheduler (cancels in-flight runs)
    try {
      await jobScheduler.unregisterPlugin(pluginId);
    } catch (err) {
      log.warn(
        { pluginId, err: err instanceof Error ? err.message : String(err) },
        "plugin-loader: failed to unregister from job scheduler (best-effort)",
      );
    }

    // 2. Clear event subscriptions
    eventBus.clearPlugin(pluginKey);

    // 3. Unregister agent tools
    toolDispatcher.unregisterPluginTools(pluginKey);

    // 4. Stop the worker process
    try {
      if (workerManager.isRunning(pluginId)) {
        await workerManager.stopWorker(pluginId);
      }
    } catch (err) {
      log.warn(
        { pluginId, err: err instanceof Error ? err.message : String(err) },
        "plugin-loader: failed to stop worker during unload (best-effort)",
      );
    }
  }

  // -------------------------------------------------------------------------
  // Internal: activatePlugin — shared logic for loadAll and loadSingle
  // -------------------------------------------------------------------------

  /**
   * Activate a single plugin: spawn its worker, register event subscriptions,
   * sync jobs, register tools.
   *
   * This is the core orchestration logic shared by `loadAll()` and `loadSingle()`.
   * Failures are caught and reported in the result. By default the plugin is
   * marked as `error` in the database when activation fails.
   */
  async function activatePlugin(
    plugin: PluginRecord,
    options: PluginActivateOptions = { markErrorOnFailure: true },
  ): Promise<PluginLoadResult> {
    const pluginId = plugin.id;
    const pluginKey = plugin.pluginKey;
    let activePlugin = plugin;
    let manifest = activePlugin.manifestJson;

    const registered: PluginLoadResult["registered"] = {
      worker: false,
      eventSubscriptions: 0,
      jobs: 0,
      webhooks: 0,
      tools: 0,
    };

    // Guard: runtime services must exist (callers already checked)
    if (!runtimeServices) {
      return {
        plugin,
        success: false,
        error: "No runtime services available",
        registered,
      };
    }

    const {
      workerManager,
      eventBus,
      jobScheduler,
      jobStore,
      toolDispatcher,
      lifecycleManager,
      buildHostHandlers,
      instanceInfo,
    } = runtimeServices;

    try {
      log.info(
        { pluginId, pluginKey, version: plugin.version },
        "plugin-loader: activating plugin",
      );

      // ------------------------------------------------------------------
      // 1. Resolve worker entrypoint
      // ------------------------------------------------------------------
      const packageRoot = resolvePackageRoot ? resolvePackageRoot(activePlugin) : resolvePluginPackageRoot(activePlugin, localPluginDir);
      assertPackageActivation?.({ pluginKey, packageRoot, installedPackagePath: activePlugin.packagePath });
      activePlugin = await refreshPluginManifestFromPackage(activePlugin, packageRoot);
      manifest = activePlugin.manifestJson;
      const verifiedDistribution = assertPackageActivation?.({ pluginKey, packageRoot, installedPackagePath: activePlugin.packagePath, manifest });
      const workerEntrypoint = resolvePackageRoot
        ? path.resolve(packageRoot, manifest.entrypoints.worker)
        : resolveWorkerEntrypoint(activePlugin, localPluginDir);

      // ------------------------------------------------------------------
      // 2. Apply restricted database migrations before worker startup
      // ------------------------------------------------------------------
      const databaseNamespace = manifest.database
        ? (await pluginDatabaseService(migrationDb).applyMigrations(pluginId, manifest, packageRoot))?.namespaceName ?? null
        : null;

      // ------------------------------------------------------------------
      // 3. Build host handlers for this plugin
      // ------------------------------------------------------------------
      const hostHandlers = buildHostHandlers(pluginId, manifest);

      // ------------------------------------------------------------------
      // 4. Bootstrap worker config
      // ------------------------------------------------------------------
      // Plugin configuration is company-scoped. Workers receive an empty
      // bootstrap config and must use ctx.config.get(companyId) at runtime.
      // Stored config is delivered right after the worker starts (step 5b) via
      // the same configChanged path an operator config-save uses.
      const config: Record<string, unknown> = {};

      // ------------------------------------------------------------------
      // 4b. Load stored company configs BEFORE starting the worker
      // ------------------------------------------------------------------
      // The worker authorizes its proactive (no-invocation) company scopes from
      // its configured companies. A proactive plugin — e.g. the chat gateway —
      // issues its one-shot events.subscribe calls from setup(), which runs
      // while startWorker is still awaiting the worker's initialize response, so
      // the authorized company set must be seeded onto the worker handle BEFORE
      // startWorker spawns the process — not after startWorker resolves.
      // Setting it afterwards (the previous ordering) was too late for those
      // setup()-time subscribes: the governed-access gate rejected every one
      // with "company context is required" and outbound push stayed dead
      // (eventSubscriptions: 0) for the worker's life (LOOA-695). The same rows
      // drive startup config delivery in step 5b below. Listing is best-effort:
      // if it fails the worker still starts, just with no proactive access.
      let configRows: Awaited<ReturnType<typeof registry.listConfigs>> = [];
      try {
        configRows = await registry.listConfigs(pluginId);
      } catch (listErr) {
        log.debug(
          {
            pluginId,
            pluginKey,
            err: listErr instanceof Error ? listErr.message : String(listErr),
          },
          "plugin-loader: could not list stored configs before worker start",
        );
      }

      // ------------------------------------------------------------------
      // 5. Spawn worker process
      // ------------------------------------------------------------------
      const workerOptions: WorkerStartOptions = {
        entrypointPath: workerEntrypoint,
        manifest,
        config,
        instanceInfo,
        apiVersion: manifest.apiVersion,
        databaseNamespace,
        hostHandlers,
        autoRestart: true,
        env: buildPluginWorkerEnv({
          manifest,
          packageName: activePlugin.packageName,
          packagePath: resolvePackageRoot ? packageRoot : activePlugin.packagePath,
          verifiedDistribution: resolvePackageRoot && verifiedDistribution ? verifiedDistribution : undefined,
          instanceInfo,
          grantedEnvVars: managedPluginWorkerEnvGrant(activePlugin.pluginKey),
        }),
        // Authorize the worker to act on each configured company from its
        // proactive loops/timers (LOOA-629). Seeded here so it is in place
        // before any setup()-time worker→host call (LOOA-695). The authorized
        // set is exactly the plugin's configured companies — proactive access
        // never reaches an unconfigured company.
        proactiveCompanyScopes: configRows.map((row) => row.companyId),
      };

      if (prebuiltOnly) {
        workerOptions.execArgv = ["--import", resolveBundledPluginRuntimeLoader()];
      } else if (activePlugin.packagePath && existsSync(DEV_TSX_LOADER_PATH)) {
        workerOptions.execArgv = ["--import", DEV_TSX_LOADER_PATH];
      }

      await workerManager.startWorker(pluginId, workerOptions);
      registered.worker = true;

      log.info(
        { pluginId, pluginKey },
        "plugin-loader: worker started",
      );

      // ------------------------------------------------------------------
      // 5b. Deliver stored configuration to the freshly-started worker
      // ------------------------------------------------------------------
      // The worker is spawned with an empty bootstrap config and is expected to
      // read company-scoped config via ctx.config.get(companyId). That call
      // only resolves inside a company-scoped invocation (event/action/tool),
      // so a proactive plugin that does company work from setup() — e.g. the
      // chat gateway opening a Slack Socket Mode connection — can never read
      // its own config and comes up inert. Replay each configured company's
      // config through the same configChanged path an operator config-save
      // uses (routes/plugins.ts), so the worker receives it at startup.
      // Best-effort: a worker that doesn't implement onConfigChanged
      // (METHOD_NOT_IMPLEMENTED) or is momentarily unavailable simply keeps the
      // runtime ctx.config.get(companyId) model. onConfigChanged is idempotent
      // for well-behaved plugins, so replaying an unchanged config is safe.
      //
      // Reuses the `configRows` loaded in step 4b (which also seeded the
      // worker's proactive company scopes before startup); no second listConfigs
      // round-trip is needed here.
      await deliverStoredPluginConfig({ workerManager, pluginId, pluginKey, configRows, log });

      // ------------------------------------------------------------------
      // 6. Sync job declarations and register with scheduler
      // ------------------------------------------------------------------
      const jobDeclarations = manifest.jobs ?? [];
      await jobStore.syncJobDeclarations(pluginId, jobDeclarations);
      await jobScheduler.registerPlugin(pluginId);
      if (jobDeclarations.length > 0) {
        registered.jobs = jobDeclarations.length;

        log.info(
          { pluginId, pluginKey, jobs: jobDeclarations.length },
          "plugin-loader: job declarations synced and plugin registered with scheduler",
        );
      }

      // ------------------------------------------------------------------
      // 6. Register event subscriptions
      //
      // Note: Event subscriptions are declared at runtime by the plugin
      // worker via the SDK's ctx.events.on() calls. The event bus manages
      // per-plugin subscription scoping. Here we ensure the event bus has
      // a scoped handle ready for this plugin — the actual subscriptions
      // are registered by the host handler layer when the worker calls
      // events.subscribe via RPC.
      //
      // The bus.forPlugin() call creates the scoped handle if needed.
      //
      // On a restart (dev-watcher hot reload / crash auto-restart)
      // unloadSingle() has already called eventBus.clearPlugin(), so this
      // plugin starts with ZERO subscriptions; the new worker process must
      // re-issue every events.subscribe RPC from its setup() for the relay to
      // re-attach. That happens asynchronously AFTER startWorker() resolves,
      // so the count read here is a point-in-time snapshot (typically 0 right
      // after (re)activation) — the authoritative per-subscribe count is logged
      // by the host events.subscribe handler as each subscription lands. A relay
      // that stays at 0 (worker alive but no "plugin event subscription
      // registered" lines) is the detached-subscription signature.
      // ------------------------------------------------------------------
      const _scopedBus = eventBus.forPlugin(pluginKey);
      registered.eventSubscriptions = eventBus.subscriptionCount(pluginKey);

      log.debug(
        { pluginId, pluginKey, subscriptionsAtActivation: registered.eventSubscriptions },
        "plugin-loader: event bus scoped handle ready (worker re-subscribes asynchronously)",
      );

      // ------------------------------------------------------------------
      // 7. Register webhook endpoints (manifest-declared)
      //
      // Webhooks are statically declared in the manifest. The actual
      // endpoint routing is handled by the plugin routes module which
      // checks the manifest for declared webhooks. No explicit
      // registration step is needed here — the manifest is persisted
      // in the DB and the route handler reads it at request time.
      //
      // We track the count for the result reporting.
      // ------------------------------------------------------------------
      const webhookDeclarations = manifest.webhooks ?? [];
      registered.webhooks = webhookDeclarations.length;

      if (webhookDeclarations.length > 0) {
        log.info(
          { pluginId, pluginKey, webhooks: webhookDeclarations.length },
          "plugin-loader: webhook endpoints declared in manifest",
        );
      }

      // ------------------------------------------------------------------
      // 8. Register agent tools
      // ------------------------------------------------------------------
      const toolDeclarations = manifest.tools ?? [];
      if (toolDeclarations.length > 0) {
        // Pass the DB UUID (`pluginId`) as the third arg so dispatch can correlate
        // each tool to the worker manager (keyed by DB UUID, not by plugin key).
        // Without this, `workerManager.isRunning(tool.pluginDbId)` checks the plugin
        // KEY against a UUID-keyed map and fails closed.
        toolDispatcher.registerPluginTools(pluginKey, manifest, pluginId);
        registered.tools = toolDeclarations.length;

        log.info(
          { pluginId, pluginKey, tools: toolDeclarations.length },
          "plugin-loader: agent tools registered",
        );
      }

      // ------------------------------------------------------------------
      // Done — plugin fully activated
      // ------------------------------------------------------------------
      log.info(
        {
          pluginId,
          pluginKey,
          version: activePlugin.version,
          registered,
        },
        "plugin-loader: plugin activated successfully",
      );

      if (activePlugin.lastError?.startsWith(PLUGIN_ACTIVATION_TIMEOUT_ERROR_PREFIX)) {
        activePlugin = ((await registry.updateStatusIf(pluginId,
          { status: "ready", lastErrorPrefix: PLUGIN_ACTIVATION_TIMEOUT_ERROR_PREFIX }, { status: "ready", lastError: null })) as PluginRecord | null)
          ?? activePlugin;
      }

      return { plugin: activePlugin, success: true, registered };
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);

      log.error(
        { pluginId, pluginKey, err: errorMessage },
        "plugin-loader: failed to activate plugin",
      );

      const timedOut = isPluginActivationTimeout(err);
      const timeoutRetry = options.activationTimeoutRetry ?? 0;
      if (options.markErrorOnFailure && timedOut && timeoutRetry < activationTimeoutRetryDelaysMs.length && !shuttingDown) {
        const delayMs = activationTimeoutRetryDelaysMs[timeoutRetry]!;
        try {
          if (registered.worker) await teardownPluginRuntime(pluginId, pluginKey);
          await discardFailedWorkerHandle(pluginId);
          await registry.updateStatusIf(pluginId, { status: "ready" }, { status: "ready", lastError:
            `${PLUGIN_ACTIVATION_TIMEOUT_ERROR_PREFIX}; retrying in ${Math.round(delayMs / 1000)}s `
            + `(retry ${timeoutRetry + 1} of ${activationTimeoutRetryDelaysMs.length}): ${errorMessage}` });
        } catch (retryErr) {
          log.warn({ pluginId, pluginKey, err: retryErr instanceof Error ? retryErr.message : String(retryErr) },
            "plugin-loader: could not record a timed-out activation before retrying it");
        }
        log.warn({ pluginId, pluginKey, delayMs, retry: timeoutRetry + 1 },
          "plugin-loader: plugin activation timed out; retrying");
        activationRetryScheduler.schedule(`plugin-activation:${pluginId}`, Date.now() + delayMs, () => {
          trackActivationRecovery(async () => {
            const current = (await registry.getById(pluginId)) as PluginRecord | null;
            if (shuttingDown || !current || current.status !== "ready" || workerManager.isRunning(pluginId)) return;
            await discardFailedWorkerHandle(pluginId);
            await activateForRecovery(current, timeoutRetry + 1);
          }, "plugin-loader: timed-out activation retry failed", pluginId);
        });
      } else if (options.markErrorOnFailure) {
        // Mark the plugin as errored in the database. The running process
        // leaves it inactive; the next boot's loadAll retries it once, and the
        // lifecycle enable() path can revive it sooner by hand.
        // markError also deactivates the plugin runtime in this process.
        try {
          await lifecycleManager.markError(pluginId, timedOut
            ? `${PLUGIN_ACTIVATION_TIMEOUT_ERROR_PREFIX} after ${timeoutRetry} retries: ${errorMessage}`
            : `Activation failed: ${errorMessage}`);
        } catch (markErr) {
          log.error(
            {
              pluginId,
              err: markErr instanceof Error ? markErr.message : String(markErr),
            },
            "plugin-loader: failed to mark plugin as error after activation failure",
          );
        }
      } else if (registered.worker) {
        // The shared plugin row stays untouched, but this process spawned a
        // worker before the failure — tear down the partially-registered
        // runtime so a half-activated plugin does not linger locally.
        try {
          await teardownPluginRuntime(pluginId, pluginKey);
        } catch (cleanupErr) {
          log.warn(
            {
              pluginId,
              pluginKey,
              err: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
            },
            "plugin-loader: failed to tear down partially-activated plugin runtime",
          );
        }
      }

      return {
        plugin: activePlugin,
        success: false,
        error: errorMessage,
        registered,
      };
    }
  }
}

// ---------------------------------------------------------------------------
// Worker entrypoint resolution
// ---------------------------------------------------------------------------

/**
 * Resolve the absolute path to a plugin's worker entrypoint from its manifest
 * and known install locations.
 *
 * The manifest `entrypoints.worker` field is relative to the package root.
 * We check the local plugin directory (where the package was installed) and
 * also the package directory if it was a local-path install.
 *
 * @see PLUGIN_SPEC.md §10 — Package Contract
 */
function resolveWorkerEntrypoint(
  plugin: PluginRecord & { packagePath?: string | null },
  localPluginDir: string,
): string {
  const manifest = plugin.manifestJson;
  const workerRelPath = manifest.entrypoints.worker;

  // For local-path installs we persist the resolved package path; use it first
  if (plugin.packagePath && existsSync(plugin.packagePath)) {
    const entrypoint = path.resolve(plugin.packagePath, workerRelPath);
    if (entrypoint.startsWith(path.resolve(plugin.packagePath)) && existsSync(entrypoint)) {
      return entrypoint;
    }
  }

  // Try the local plugin directory (standard npm install location)
  const packageName = plugin.packageName;
  let packageDir: string;

  if (packageName.startsWith("@")) {
    // Scoped package: @scope/plugin-name → localPluginDir/node_modules/@scope/plugin-name
    const [scope, name] = packageName.split("/");
    packageDir = path.join(localPluginDir, "node_modules", scope!, name!);
  } else {
    packageDir = path.join(localPluginDir, "node_modules", packageName);
  }

  // Also check if the package exists directly under localPluginDir
  // (for direct local-path installs or symlinked packages)
  const directDir = path.join(localPluginDir, packageName);

  // Try in order: node_modules path, direct path
  for (const dir of [packageDir, directDir]) {
    const entrypoint = path.resolve(dir, workerRelPath);

    // Security: ensure entrypoint is actually inside the directory (prevent path traversal)
    if (!entrypoint.startsWith(path.resolve(dir))) {
      continue;
    }

    if (existsSync(entrypoint)) {
      return entrypoint;
    }
  }

  // Fallback: try the worker path as-is (absolute or relative to cwd)
  // ONLY if it's already an absolute path and we trust the manifest (which we've already validated)
  if (path.isAbsolute(workerRelPath) && existsSync(workerRelPath)) {
    return workerRelPath;
  }

  throw new Error(
    `Worker entrypoint not found for plugin "${plugin.pluginKey}". ` +
      `Checked: ${path.resolve(packageDir, workerRelPath)}, ` +
      `${path.resolve(directDir, workerRelPath)}`,
  );
}

function resolvePluginPackageRoot(
  plugin: PluginRecord & { packagePath?: string | null },
  localPluginDir: string,
): string {
  if (plugin.packagePath && existsSync(plugin.packagePath)) {
    return path.resolve(plugin.packagePath);
  }

  const packageName = plugin.packageName;
  const packageDir = packageName.startsWith("@")
    ? path.join(localPluginDir, "node_modules", ...packageName.split("/"))
    : path.join(localPluginDir, "node_modules", packageName);
  if (existsSync(packageDir)) return packageDir;

  const directDir = path.join(localPluginDir, packageName);
  if (existsSync(directDir)) return directDir;

  throw new Error(`Package root not found for plugin "${plugin.pluginKey}"`);
}

function resolveManagedInstallPackageDir(localPluginDir: string, packageName: string): string {
  if (packageName.startsWith("@")) {
    return path.join(localPluginDir, "node_modules", ...packageName.split("/"));
  }
  return path.join(localPluginDir, "node_modules", packageName);
}

function isPathInsideDir(candidatePath: string, parentDir: string): boolean {
  const resolvedCandidate = path.resolve(candidatePath);
  const resolvedParent = path.resolve(parentDir);
  const relative = path.relative(resolvedParent, resolvedCandidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}
