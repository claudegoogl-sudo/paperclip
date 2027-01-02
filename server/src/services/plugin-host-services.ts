import { assertAgentInteraction } from "./agent-interaction-policy.js";
import { currentPluginInteractionOrigin } from "./plugin-interaction-context.js";
import { projectGitAuthorizationService } from "./project-git-authorization.js";
import { createLiveEventDelivery } from "../realtime/live-event-delivery.js";
import { createLiveRunEventRedactor } from "./live-run-event-redaction.js";
import { projectInstanceSecretService } from "./project-instance-secrets.js";
import { pluginAgentRuntimeState, pluginAgentRuntimeIdentity } from "./plugin-agent-runtime-state.js";
import { createAgentLifecycle } from "./agent-lifecycle.js";
import type { Db } from "@paperclipai/db";
import {
  activityLog,
  agentWakeupRequests,
  agentTaskSessions as agentTaskSessionsTable,
  agents as agentsTable,
  budgetIncidents,
  companyMemberships,
  costEvents,
  heartbeatRuns,
  invites,
  issues as issuesTable,
  pluginLogs,
  pluginManagedResources,
  principalPermissionGrants,
  projects as projectsTable,
} from "@paperclipai/db";
import { eq, and, like, desc, inArray, sql, isNull, isNotNull, gt, gte, lte } from "drizzle-orm";
import type {
  HostServices,
  Company,
  Agent,
  Project,
  Issue,
  Goal,
  PluginWorkspace,
  IssueComment,
  PluginIssueAssigneeSummary,
  PluginIssueAttachment,
  PluginIssueOrchestrationSummary,
  PluginExecutionWorkspaceMetadata,
  PluginIssuesClient,
  PluginIssueMutationActor,
} from "@paperclipai/plugin-sdk";
import type { CreateIssueThreadInteraction, InviteJoinType, IssueDocumentSummary, IssueRelationIssueSummary, PermissionKey, PrincipalType } from "@paperclipai/shared";
import {
  pluginOperationIssueOriginKind,
  isSuccessfulHeartbeatRunStatus,
  RUN_STARTUP_STAGES,
  isUuidLike,
  type RunStartupStage,
} from "@paperclipai/shared";
import { reportPluginStartupStage } from "./run-startup-stage.js";
import { companyService } from "./companies.js";
import { workspaceRootPolicy } from "./workspace-root-policy.js";
import { agentService } from "./agents.js";
import { projectService } from "./projects.js";
import { executionWorkspaceService } from "./execution-workspaces.js";
import { attachmentBoundActivityDetails, issueService } from "./issues.js";
import { issueThreadInteractionService } from "./issue-thread-interactions.js";
import { goalService } from "./goals.js";
import { documentService } from "./documents.js";
import { heartbeatService } from "./heartbeat.js";
import { budgetService } from "./budgets.js";
import { issueApprovalService } from "./issue-approvals.js";
import { approvalService } from "./approvals.js";
import { getStorageService } from "../storage/index.js";
import { subscribeCompanyLiveEvents } from "./live-events.js";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import path from "node:path";
import { pluginRegistryService } from "./plugin-registry.js";
import { pluginStateStore } from "./plugin-state-store.js";
import { pluginLifecycleInbox } from "./plugin-lifecycle-inbox.js";
import { pluginDatabaseService } from "./plugin-database.js";
import { pluginManagedAgentService } from "./plugin-managed-agents.js";
import { pluginManagedRoutineService } from "./plugin-managed-routines.js";
import { pluginManagedSkillService } from "./plugin-managed-skills.js";
import {
  assertConfiguredLocalFolder,
  assertWritableConfiguredLocalFolder,
  getStoredLocalFolders,
  deletePluginLocalFolderFile,
  inspectPluginLocalFolder,
  listPluginLocalFolderEntries,
  preparePluginLocalFolder,
  readPluginLocalFolderText,
  requireLocalFolderDeclaration,
  setStoredLocalFolder,
  writePluginLocalFolderTextAtomic,
} from "./plugin-local-folders.js";
import { createPluginSecretsHandler, type PluginSecretsResolveParams } from "./plugin-secrets-handler.js";
import { createPluginArtifactsHandler } from "./plugin-artifacts-handler.js";
import { enforcePluginConfigEgress } from "./plugin-config-egress.js";
import { filterOverrideToTenantScope } from "./plugin-config-scope.js";
import { normalizeIssueAttachmentMaxBytes } from "../attachment-types.js";
import {
  defaultPluginWakeRateLimiter,
  type PluginWakeRateLimiter,
} from "./plugin-wake-rate-limit.js";
import type { PluginRunContextRegistry } from "./plugin-run-context-registry.js";
import type { StorageService } from "../storage/types.js";
import { logActivity } from "./activity-log.js";
import type { PluginEventBus } from "./plugin-event-bus.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";
import { lookup as dnsLookup } from "node:dns/promises";
import type { IncomingMessage, RequestOptions as HttpRequestOptions } from "node:http";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import {
  canonicalizeIp,
  classifyEgressIp,
  isEgressAllowed,
  resolveCgnatMode,
  type ClassifyOptions,
} from "./plugin-egress-ip-classifier.js";
import {
  isPrivateEgressEligible,
  loadPluginPrivateEgressOrigins,
  normalizeStoredPrivateEgressOrigins,
  privateEgressRequestOrigin,
} from "./plugin-private-egress.js";
import { logger } from "../middleware/logger.js";
import { requireAgentActorSource, requirePluginBoardActorSource } from "./actor-source.js";
import { getTelemetryClient } from "../telemetry.js";
import { accessService } from "./access.js";
import { assertTaskAdapterOverridesAllowed } from "./task-adapter-overrides.js";
import {
  authorizationService,
  canActorReadIssuePrivacy,
  issuePrivacyMode,
  issueReadSqlCondition,
  type AuthorizationActor,
  type IssuePrivacyRow,
} from "./authorization.js";
import { redactEventPayload, sanitizeRecord } from "../redaction.js";
import { redactSecretsDeepForLog, redactSecretsForLog } from "../secret-patterns.js";
import type { WorkerHostCallContext } from "@paperclipai/plugin-sdk";
import { WORKSPACE_OPERATION_FAILURE_REASONS } from "@paperclipai/plugin-sdk";
import {
  normalizeProviderFamily,
  SANDBOX_STARTUP_SPAN_ATTRS,
} from "@paperclipai/adapter-utils/acpx-engine/startup-timing";
import { recordProviderPluginSpan, type ParsedTraceparent } from "../instrumentation.js";

// ---------------------------------------------------------------------------
// SSRF protection for plugin HTTP fetch
// ---------------------------------------------------------------------------

/** Maximum time (ms) a plugin fetch request may take before being aborted. */
const PLUGIN_FETCH_TIMEOUT_MS = 30_000;

/**
 * Opaque denial for the fork-only `config.getForServiceScope` read. Every
 * provisioning failure on that surface collapses to this single message so a
 * worker cannot distinguish "company unknown" from "company never configured
 * this plugin" (no existence oracle) — the `company_secret_bindings` posture.
 * The specific reason is logged server-side via `configGateLog`.
 */
const SERVICE_SCOPE_CONFIG_DENIED = "config not available for this service scope";

/** Value-free server-side logger for service-scope config denials. */
const configGateLog = logger.child({ service: "plugin-host-services.config-gate" });

/** Maximum time (ms) to wait for a DNS lookup before aborting. */
const DNS_LOOKUP_TIMEOUT_MS = 5_000;

/** Only these protocols are allowed for plugin HTTP requests. */
const ALLOWED_PROTOCOLS = new Set(["http:", "https:"]);
const TELEMETRY_EVENT_NAME_REGEX = /^[a-z0-9][a-z0-9_-]*$/;

/**
 * Validate a URL for plugin fetch: protocol whitelist + private IP blocking.
 *
 * SSRF Prevention Strategy:
 * 1. Parse and validate the URL syntax
 * 2. Enforce protocol whitelist (http/https only)
 * 3. Resolve the hostname to IP(s) via DNS
 * 4. Validate that ALL resolved IPs are non-private
 * 5. Pin the first safe IP into the URL so fetch() does not re-resolve DNS
 *
 * This prevents DNS rebinding attacks where an attacker controls DNS to
 * resolve to a safe IP during validation, then to a private IP when fetch() runs.
 *
 * @returns Request-routing metadata used to connect directly to the resolved IP
 *          while preserving the original hostname for HTTP Host and TLS SNI.
 */
export interface ValidatedFetchTarget {
  parsedUrl: URL;
  resolvedAddress: string;
  hostHeader: string;
  tlsServername?: string;
  useTls: boolean;
}

/** Injectable dependencies for {@link validateAndResolveFetchUrl} (tests). */
export interface FetchUrlValidationOptions {
  pluginId?: string;
  dnsLookup?: (hostname: string, options: { all: true }) => Promise<Array<{ address: string; family: number }>>;
  interfaces?: ClassifyOptions["interfaces"];
  env?: NodeJS.ProcessEnv;
  log?: Pick<typeof logger, "warn" | "info">;
  /**
   * Instance-admin private-origin opt-in for THIS plugin (see
   * `plugin-private-egress.ts`). Consulted only when every resolved address
   * is denied. Absent = today's behaviour, byte-identical.
   */
  loadPrivateEgressOrigins?: () => Promise<readonly string[]>;
}

type ClassifiedFetchAddress = {
  entry: { address: string; family: number };
  cls: ReturnType<typeof classifyEgressIp>;
};

/**
 * Private-origin opt-in decision. Returns the address to pin (the same
 * `ValidatedFetchTarget` path as any public target — no second resolve), or
 * null so the caller throws today's error text unchanged. Fails closed.
 */
async function resolvePrivateEgressOptIn(
  parsed: URL,
  originalHostname: string,
  classified: ClassifiedFetchAddress[],
  options: FetchUrlValidationOptions,
): Promise<ClassifiedFetchAddress | null> {
  const log = options.log ?? logger;
  // IP literals only: a hostname never matches, so DNS (rebinding or not)
  // can never select an opted-in address. An IP literal resolves to exactly
  // itself, so there is exactly one candidate.
  if (isIP(originalHostname) === 0 || classified.length !== 1) return null;
  const origin = privateEgressRequestOrigin(parsed);
  if (!origin) return null;
  const candidate = classified[0]!;
  // The pinned address must be the literal itself (classifier-canonical).
  const literal = canonicalizeIp(originalHostname);
  if (!literal || candidate.cls.canonical === null || literal.canonical !== candidate.cls.canonical) return null;
  let stored: readonly string[];
  try {
    stored = await options.loadPrivateEgressOrigins!();
  } catch (err) {
    log.warn(
      { err, event: "plugin.http_fetch.private_egress", decision: "deny", reason: "lookup_failed", pluginId: options.pluginId ?? null },
      "plugin.http_fetch.private_egress lookup failed; failing closed",
    );
    return null;
  }
  if (stored.length === 0) return null;
  // Re-validate on read against the CURRENT host interfaces. own_host and
  // loopback/link-local/metadata are never eligible, whatever is stored.
  const origins = normalizeStoredPrivateEgressOrigins(stored, { interfaces: options.interfaces });
  const matched = origins.includes(origin) && isPrivateEgressEligible(candidate.cls);
  // Value-free: scheme/IP/port origin only, never path, query or headers.
  log.info(
    {
      event: "plugin.http_fetch.private_egress",
      decision: matched ? "allow" : "deny",
      pluginId: options.pluginId ?? null,
      origin,
      matchedEntry: matched ? origin : null,
      category: candidate.cls.category,
    },
    matched ? "plugin.http_fetch.private_allowed" : "plugin.http_fetch.private_denied",
  );
  return matched ? candidate : null;
}

export async function validateAndResolveFetchUrl(
  urlString: string,
  checkConfigEgress?: (urlString: string) => Promise<void>,
  options: FetchUrlValidationOptions = {},
): Promise<ValidatedFetchTarget> {
  let parsed: URL;
  try {
    parsed = new URL(urlString);
  } catch {
    throw new Error(`Invalid URL: ${urlString}`);
  }

  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(
      `Disallowed protocol "${parsed.protocol}" — only http: and https: are permitted`,
    );
  }

  // Plugin config-key egress allowlist. Runs AFTER protocol
  // validation but BEFORE the DNS resolve/pin below — a denied destination
  // must never be resolved or connected to. Fail-closed: a lookup error
  // throws (see enforcePluginConfigEgress), it never silently allows.
  if (checkConfigEgress) {
    await checkConfigEgress(urlString);
  }

  // Resolve the hostname to an IP and check for private ranges.
  // We pin the resolved IP into the URL to eliminate the TOCTOU window
  // between DNS resolution here and the second resolution fetch() would do.
  const originalHostname = parsed.hostname.replace(/^\[|\]$/g, ""); // strip IPv6 brackets
  const hostHeader = parsed.host; // includes port if non-default

  // Race the DNS lookup against a timeout to prevent indefinite hangs
  // when DNS is misconfigured or unresponsive.
  const lookup = options.dnsLookup ?? dnsLookup;
  const dnsPromise = lookup(originalHostname, { all: true });
  const timeoutPromise = new Promise<never>((_, reject) => {
    setTimeout(
      () => reject(new Error(`DNS lookup timed out after ${DNS_LOOKUP_TIMEOUT_MS}ms for ${originalHostname}`)),
      DNS_LOOKUP_TIMEOUT_MS,
    );
  });

  try {
    const results = await Promise.race([dnsPromise, timeoutPromise]);
    if (results.length === 0) {
      throw new Error(`DNS resolution returned no results for ${originalHostname}`);
    }

    // Filter to only non-private IPs instead of rejecting the entire request
    // when some IPs are private. This handles multi-homed hosts that resolve
    // to both private and public addresses.
    // Parsed, deny-by-default classification (plugin-egress-ip-classifier):
    // embedded-IPv4 IPv6 forms are unwrapped, own-host addresses are always
    // denied, CGNAT follows the PAPERCLIP_PLUGIN_FETCH_CGNAT switch.
    const cgnatMode = resolveCgnatMode(options.env);
    const classified = results.map((entry) => ({
      entry,
      cls: classifyEgressIp(entry.address, { interfaces: options.interfaces }),
    }));
    const safe = classified.filter(({ cls }) => isEgressAllowed(cls, cgnatMode));
    if (safe.length === 0 && options.loadPrivateEgressOrigins) {
      const optedIn = await resolvePrivateEgressOptIn(parsed, originalHostname, classified, options);
      if (optedIn) safe.push(optedIn);
    }
    const safeResults = safe.map(({ entry }) => entry);
    if (safeResults.length === 0) {
      throw new Error(
        `All resolved IPs for ${originalHostname} are in private/reserved ranges`,
      );
    }

    const resolved = safeResults[0]!;
    if (safe[0]!.cls.category === "cgnat") {
      // Legacy CGNAT allowance must be visible. Scheme/IP/port only —
      // never path, query or headers.
      (options.log ?? logger).warn(
        {
          event: "plugin.http_fetch.cgnat_legacy_allowed",
          pluginId: options.pluginId ?? null,
          scheme: parsed.protocol.replace(/:$/, ""),
          ip: resolved.address,
          port: parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80,
        },
        "plugin.http_fetch.cgnat_legacy_allowed",
      );
    }
    return {
      parsedUrl: parsed,
      resolvedAddress: resolved.address,
      hostHeader,
      tlsServername: parsed.protocol === "https:" && isIP(originalHostname) === 0
        ? originalHostname
        : undefined,
      useTls: parsed.protocol === "https:",
    };
  } catch (err) {
    // Re-throw our own errors; wrap DNS failures
    if (err instanceof Error && (
      err.message.startsWith("All resolved IPs") ||
      err.message.startsWith("DNS resolution returned") ||
      err.message.startsWith("DNS lookup timed out")
    )) throw err;
    throw new Error(`DNS resolution failed for ${originalHostname}: ${(err as Error).message}`);
  }
}

/**
 * Body shape that the worker→host RPC forwards.
 *
 * `body` is always a string on the wire (JSON-RPC). `bodyEncoding` tells us
 * how to interpret it before writing to the upstream socket:
 *   - "utf8" (default if missing) — text body, written as-is.
 *   - "base64" — binary body, decoded into a Buffer before write so byte
 *                payloads (binary blobs, multipart) round-trip exactly.
 */
interface PluginFetchInit {
  method?: string;
  headers?: Record<string, string> | Headers | Array<[string, string]>;
  body?: string;
  bodyEncoding?: "utf8" | "base64";
}

function decodeFetchBody(init: PluginFetchInit | undefined): string | Buffer | undefined {
  if (!init || init.body === undefined || init.body === null) return undefined;
  if (init.bodyEncoding === "base64") {
    if (typeof init.body !== "string") {
      throw new Error("http.fetch: bodyEncoding='base64' requires body to be a base64 string");
    }
    return Buffer.from(init.body, "base64");
  }
  // Default / "utf8" — pass strings through. Coerce non-strings defensively
  // (legacy callers occasionally send buffer-like objects without bodyEncoding).
  return typeof init.body === "string" ? init.body : String(init.body);
}

function buildPinnedRequestOptions(
  target: ValidatedFetchTarget,
  init?: PluginFetchInit,
): { options: HttpRequestOptions & { servername?: string }; body: string | Buffer | undefined } {
  const headers = new Headers(init?.headers as HeadersInit | undefined);
  const method = init?.method ?? "GET";
  const body = decodeFetchBody(init);

  headers.set("Host", target.hostHeader);
  if (body !== undefined && !headers.has("content-length") && !headers.has("transfer-encoding")) {
    headers.set("content-length", String(Buffer.byteLength(body)));
  }

  const pathname = `${target.parsedUrl.pathname}${target.parsedUrl.search}`;
  const auth = target.parsedUrl.username || target.parsedUrl.password
    ? `${decodeURIComponent(target.parsedUrl.username)}:${decodeURIComponent(target.parsedUrl.password)}`
    : undefined;

  return {
    options: {
      protocol: target.parsedUrl.protocol,
      host: target.resolvedAddress,
      port: target.parsedUrl.port
        ? Number(target.parsedUrl.port)
        : target.useTls
          ? 443
          : 80,
      path: pathname,
      method,
      headers: Object.fromEntries(headers.entries()),
      auth,
      servername: target.tlsServername,
    },
    body,
  };
}

export async function executePinnedHttpRequest(
  target: ValidatedFetchTarget,
  init: PluginFetchInit | undefined,
  signal: AbortSignal,
  responseBase64: boolean,
): Promise<{
  status: number;
  statusText: string;
  headers: Record<string, string>;
  body: string;
  bodyEncoding?: "utf8" | "base64";
}> {
  const { options, body } = buildPinnedRequestOptions(target, init);

  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    const requestFn = target.useTls ? httpsRequest : httpRequest;
    const req = requestFn({ ...options, signal }, resolve);

    req.on("error", reject);

    if (body !== undefined) {
      req.write(body);
    }
    req.end();
  });

  const MAX_RESPONSE_BODY_BYTES = 200 * 1024 * 1024; // 200 MB
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  await new Promise<void>((resolve, reject) => {
    response.on("data", (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > MAX_RESPONSE_BODY_BYTES) {
        chunks.length = 0;
        response.destroy(new Error(`Response body exceeded ${MAX_RESPONSE_BODY_BYTES} bytes`));
        return;
      }
      chunks.push(buf);
    });
    response.on("end", resolve);
    response.on("error", reject);
  });

  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(response.headers)) {
    if (Array.isArray(value)) {
      headers[key] = value.join(", ");
    } else if (value !== undefined) {
      headers[key] = value;
    }
  }

  const raw = Buffer.concat(chunks);

  // Opt-in callers (new SDK, which announces `acceptResponseBodyEncoding:
  // "base64"` and decodes `result.bodyEncoding` on its end) get byte-exact
  // base64 for text AND binary. Legacy callers keep the lossy utf8 decode
  // (bytes >=0x80 collapse to U+FFFD) with NO `bodyEncoding` field — changing
  // it would break old-SDK plugins that read `result.body` as a plain utf8
  // string and ignore `bodyEncoding`.
  if (responseBase64) {
    return {
      status: response.statusCode ?? 500,
      statusText: response.statusMessage ?? "",
      headers,
      body: raw.toString("base64"),
      bodyEncoding: "base64",
    };
  }

  return {
    status: response.statusCode ?? 500,
    statusText: response.statusMessage ?? "",
    headers,
    body: raw.toString("utf8"),
  };
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PATH_LIKE_PATTERN = /[\\/]/;
const WINDOWS_DRIVE_PATH_PATTERN = /^[A-Za-z]:[\\/]/;

function looksLikePath(value: string): boolean {
  const normalized = value.trim();
  return (
    PATH_LIKE_PATTERN.test(normalized)
    || WINDOWS_DRIVE_PATH_PATTERN.test(normalized)
  ) && !UUID_PATTERN.test(normalized);
}

function sanitizeWorkspaceText(value: string): string {
  const trimmed = value.trim();
  if (!trimmed || UUID_PATTERN.test(trimmed)) return "";
  return trimmed;
}

function sanitizeWorkspacePath(cwd: string | null): string {
  if (!cwd) return "";
  return looksLikePath(cwd) ? cwd.trim() : "";
}

function sanitizeWorkspaceName(name: string, fallbackPath: string): string {
  const safeName = sanitizeWorkspaceText(name);
  if (safeName && !looksLikePath(safeName)) {
    return safeName;
  }
  const normalized = fallbackPath.trim().replace(/[\\/]+$/, "");
  const segments = normalized.split(/[\\/]/).filter(Boolean);
  return segments[segments.length - 1] ?? "Workspace";
}

// ---------------------------------------------------------------------------
// Buffered plugin log writes
// ---------------------------------------------------------------------------

/** How many buffered log entries trigger an immediate flush. */
const LOG_BUFFER_FLUSH_SIZE = 100;

/** How often (ms) the buffer is flushed regardless of size. */
const LOG_BUFFER_FLUSH_INTERVAL_MS = 5_000;

/** Max length for a single plugin log message (bytes/chars). */
const MAX_LOG_MESSAGE_LENGTH = 10_000;

/** Max serialised JSON size for plugin log meta objects. */
const MAX_LOG_META_JSON_LENGTH = 50_000;

/**
 * Defensive upper bound on rows returned by the reconcile reads
 * (`approvals.list` / `interactions.list`). A normal pending set is far smaller,
 * so this is a no-op in practice; it only prevents a pathological pending count
 * from ballooning a single response. When the cap is hit we emit one warn line.
 */
const RECONCILE_LIST_LIMIT = 500;

/** Max length for a metric name. */
const MAX_METRIC_NAME_LENGTH = 500;

/** Pino reserved field names that plugins must not overwrite. */
const PINO_RESERVED_KEYS = new Set([
  "level",
  "time",
  "pid",
  "hostname",
  "msg",
  "v",
]);

/** Truncate a string to `max` characters, appending a marker if truncated. */
function truncStr(s: string, max: number): string {
  if (s.length <= max) return s;
  return s.slice(0, max) + "...[truncated]";
}

/**
 * Sanitise a plugin-supplied meta object: strip reserved pino keys,
 * pattern-redact secret-shaped string leaves, and enforce the serialised size
 * limit. Exported so the plugin worker manager can apply the SAME semantics to
 * the meta it spreads into the host pino log line — one sanitiser, every
 * surface that persists or logs plugin-authored meta.
 */
/** Bounds for the plugin `issues.listWakeupRequests` read (issue.wakeups.read). */
const WAKEUP_REQUESTS_MAX_ISSUE_IDS = 200;
const WAKEUP_REQUESTS_MAX_ROWS = 1000;
const WAKEUP_REQUESTS_DEFAULT_STATUSES = ["queued", "deferred_issue_execution"] as const;

export function sanitiseMeta(meta: Record<string, unknown> | null | undefined): Record<string, unknown> | null {
  if (meta == null) return null;
  // Strip pino reserved keys
  const cleaned: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(meta)) {
    if (!PINO_RESERVED_KEYS.has(k)) {
      cleaned[k] = v;
    }
  }
  // SECURITY: pattern-redact every string leaf BEFORE the size check, so the
  // enforced size is the persisted size. Same shared pattern set the pino
  // host-log path uses (secret-patterns.ts) in its log-surface posture: every
  // credential shape is scrubbed regardless of issuer. `plugin_logs` is read
  // back raw by `GET /api/plugins/:pluginId/logs`, so a shape-valid secret in
  // worker-authored meta must never persist unredacted. A self-referential or
  // otherwise non-serialisable meta fails closed to the `_sanitised` marker.
  let redacted: Record<string, unknown>;
  try {
    redacted = redactSecretsDeepForLog(cleaned);
  } catch {
    return { _sanitised: true, _error: "meta was not JSON-serialisable" };
  }
  // Enforce total serialised size
  let json: string;
  try {
    json = JSON.stringify(redacted);
  } catch {
    return { _sanitised: true, _error: "meta was not JSON-serialisable" };
  }
  if (json.length > MAX_LOG_META_JSON_LENGTH) {
    return { _sanitised: true, _error: `meta exceeded ${MAX_LOG_META_JSON_LENGTH} chars` };
  }
  return redacted;
}

/** Levels the persist sink accepts verbatim; anything else normalises to "info". */
const KNOWN_PLUGIN_LOG_LEVELS: ReadonlySet<string> = new Set([
  "debug",
  "info",
  "warn",
  "error",
  // Host-minted by `metrics.write` (§26): metrics persist to `plugin_logs` so
  // they are queryable alongside regular logs. A worker cannot mint it — the
  // host service hard-codes it — but the allowlist must keep it working.
  "metric",
]);

/**
 * Normalise a plugin-controlled log level before persist: trim, lowercase,
 * known set passes through, everything else collapses to "info". The value
 * lands in `plugin_logs.level` and is used as a read filter
 * (`GET /api/plugins/:pluginId/logs?level=`), so a worker must never be able
 * to persist an unbounded string there.
 */
function normaliseLogLevel(level: string | null | undefined): string {
  const candidate = typeof level === "string" ? level.trim().toLowerCase() : "";
  return KNOWN_PLUGIN_LOG_LEVELS.has(candidate) ? candidate : "info";
}

interface BufferedLogEntry {
  db: Db;
  pluginId: string;
  /**
   * Owning tenant for `plugin_logs.company_id` — populated when the caller
   * attributes the log/metric to a specific company so the row participates
   * in the `ON DELETE CASCADE` from `companies`. `null` means instance-scope
   * (cron jobs / public webhooks without a tenant); those rows survive
   * company deletes but are still attributable.
   */
  companyId: string | null;
  level: string;
  message: string;
  meta: Record<string, unknown> | null;
}

const _logBuffer: BufferedLogEntry[] = [];

/**
 * Flush all buffered log entries to the database in a single batch insert per
 * unique db instance. Errors are swallowed with a console.error fallback so
 * flushing never crashes the process.
 */
export async function flushPluginLogBuffer(): Promise<void> {
  if (_logBuffer.length === 0) return;

  // Drain the buffer atomically so concurrent flushes don't double-insert.
  const entries = _logBuffer.splice(0, _logBuffer.length);

  // Group entries by db identity so multi-db scenarios are handled correctly.
  const byDb = new Map<Db, BufferedLogEntry[]>();
  for (const entry of entries) {
    const group = byDb.get(entry.db);
    if (group) {
      group.push(entry);
    } else {
      byDb.set(entry.db, [entry]);
    }
  }

  for (const [dbInstance, group] of byDb) {
    const values = group.map((e) => ({
      pluginId: e.pluginId,
      companyId: e.companyId,
      level: e.level,
      message: e.message,
      meta: e.meta,
    }));
    try {
      await dbInstance.insert(pluginLogs).values(values);
    } catch (err) {
      try {
        logger.warn({ err, count: values.length }, "Failed to batch-persist plugin logs to DB");
      } catch {
        console.error("[plugin-host-services] Batch log flush failed:", err);
      }
    }
  }
}

/**
 * Append one plugin log entry to the shared batch buffer, applying the exact
 * persist semantics of the `logger.log` host service: secret-pattern
 * redaction and truncation of the message, level normalisation to the known
 * set, and meta sanitisation (reserved pino keys stripped, secret-pattern
 * redaction of every string leaf, serialised size cap), then a
 * size-triggered flush.
 *
 * Exported so the plugin worker manager can persist worker `ctx.logger`
 * notifications (the `log` JSON-RPC notification) on the SAME buffered path —
 * every worker logger call must land in `plugin_logs` (§26.1), and the
 * operator logs panel reads only that table. Fire-and-forget: never throws
 * into the caller's notification path.
 */
export function bufferPluginLogEntry(entry: {
  db: Db;
  pluginId: string;
  companyId: string | null;
  level?: string;
  message?: unknown;
  meta?: Record<string, unknown> | null;
}): void {
  _logBuffer.push({
    db: entry.db,
    pluginId: entry.pluginId,
    companyId: entry.companyId ?? null,
    level: normaliseLogLevel(entry.level),
    // SECURITY: `message` is worker-authored free text and `plugin_logs` is
    // read back raw, so it goes through the same text redactor the pino
    // host-log path uses (log-surface posture) after truncation.
    message: redactSecretsForLog(truncStr(String(entry.message ?? ""), MAX_LOG_MESSAGE_LENGTH)),
    meta: sanitiseMeta(entry.meta ?? null),
  });
  if (_logBuffer.length >= LOG_BUFFER_FLUSH_SIZE) {
    flushPluginLogBuffer().catch((err) => {
      console.error("[plugin-host-services] Triggered log flush failed:", err);
    });
  }
}

/** Interval handle for the periodic log flush. */
const _logFlushInterval = setInterval(() => {
  flushPluginLogBuffer().catch((err) => {
    console.error("[plugin-host-services] Periodic log flush error:", err);
  });
}, LOG_BUFFER_FLUSH_INTERVAL_MS);

// Allow the interval to be unref'd so it doesn't keep the process alive in tests.
if (_logFlushInterval.unref) _logFlushInterval.unref();

/**
 * buildHostServices — creates a concrete implementation of the `HostServices`
 * interface for a specific plugin.
 *
 * This implementation delegates to the core Paperclip domain services,
 * providing the bridge between the plugin worker's SDK and the host platform.
 *
 * @param db - Database connection instance.
 * @param pluginId - The UUID of the plugin installation record.
 * @param pluginKey - The unique identifier from the plugin manifest (e.g., "acme.linear").
 * @param eventBus - The system-wide event bus for publishing plugin events.
 * @returns An object implementing the HostServices interface for the plugin SDK.
 */
/** Maximum time (ms) to keep a session event subscription alive before forcing cleanup. */
const SESSION_EVENT_SUBSCRIPTION_TIMEOUT_MS = 30 * 60 * 1_000; // 30 minutes

// ---------------------------------------------------------------------------
// Provider span trust boundary (the `span.record` host handler)
// ---------------------------------------------------------------------------
//
// The plugin worker runs in a separate process, so the host treats every field
// of a worker-sent span as untrusted input. The host re-clamps the span name
// and every attribute here, before it records the span. A worker-side or
// plugin-side helper is not sufficient; this is the single boundary.

const SPAN_ATTRS = SANDBOX_STARTUP_SPAN_ATTRS;

/** The closed set of provider span leaf names a plugin may emit. `pack` and
 * `transfer` are the host-local build and the byte upload. `ensureDirectory`,
 * `checkSymlinkEscape`, `promote`, `extractTarball`, and `postUploadCommand`
 * are the per-round-trip command spans in the inbound sync path. `session.open`
 * and `session.close` are the short spans that wrap a persistent-session create
 * and delete. */
const KNOWN_PROVIDER_SPAN_NAMES: ReadonlySet<string> = new Set([
  "pack",
  "transfer",
  "ensureDirectory",
  "checkSymlinkEscape",
  "promote",
  "extractTarball",
  "postUploadCommand",
  "session.open",
  "session.close",
  "lease.wait_for_teardown", "lease.lookup", "lease.refresh", "lease.channel_cleanup",
  "lease.start", "lease.recover", "lease.wait_transition", "lease.force_stop", "lease.verify", "lease.workspace", "lease.sentinel",
  "lease.shell", "lease.create", "lease.expiry", "lease.cleanup",
  "plugin.worker", "plugin.host.identity.read", "plugin.host.config.read", "plugin.host.progress.read", "plugin.host.progress.write",
  "plugin.workspace.prepare", "plugin.workspace.failure", "plugin.storage.queue", "plugin.storage.execute",
  "plugin.runtime.queue", "plugin.runtime.prepare", "plugin.runtime.reconcile", "plugin.runtime.verify",
  "plugin.remote.request", "plugin.remote.operation", "plugin.remote.lifecycle",
]);

/** Clamp the span name to a closed, namespaced set. A known name maps to
 * `sandbox.daytona.<name>`; any other value maps to `sandbox.daytona.other`, so
 * a span name never carries free-form data. Only the daytona provider emits
 * these spans today, so the segment is the literal `daytona`. When a second
 * provider emits provider spans, derive the segment from the normalized
 * `provider` family attribute on the span instead of this literal. */
function clampProviderSpanName(raw: unknown): string {
  const name = typeof raw === "string" && KNOWN_PROVIDER_SPAN_NAMES.has(raw) ? raw : "other";
  return name.startsWith("plugin.") ? name : `sandbox.daytona.${name}`;
}

/** The closed allowlist of attribute keys a provider span may carry. The host
 * drops every other key, so a command, an argument, a path, an id, a standard
 * output, a standard error, or an `extra` field can never ride a provider span. */
const PROVIDER_SPAN_ATTR_ALLOWLIST: ReadonlySet<string> = new Set<string>([
  SPAN_ATTRS.provider,
  SPAN_ATTRS.outcome,
  SPAN_ATTRS.packWallMs,
  SPAN_ATTRS.transferWallMs,
  SPAN_ATTRS.transferGuardCount,
  SPAN_ATTRS.transferDirection,
  SPAN_ATTRS.state,
  "plugin.operation", "plugin.reused", "plugin.item_count", "plugin.bytes", "plugin.call_count", "plugin.failure_reason",
]);

/** The closed value set for `plugin.failure_reason`: a workspace operation failure reason, or `unknown`. */
const KNOWN_PLUGIN_FAILURE_REASONS: ReadonlySet<string> = new Set<string>([...WORKSPACE_OPERATION_FAILURE_REASONS, "unknown"]);

/** The subset of allowed keys that carry a finite number. */
const PROVIDER_SPAN_NUMERIC_ATTRS: ReadonlySet<string> = new Set<string>([
  SPAN_ATTRS.packWallMs,
  SPAN_ATTRS.transferWallMs,
  SPAN_ATTRS.transferGuardCount,
  "plugin.item_count", "plugin.bytes", "plugin.call_count",
]);

/** The closed value set for the `outcome` attribute. */
const KNOWN_SPAN_OUTCOMES: ReadonlySet<string> = new Set(["ok", "skipped", "failed"]);

/** The closed value set for the `transfer.direction` attribute. */
const KNOWN_TRANSFER_DIRECTIONS: ReadonlySet<string> = new Set(["inbound", "outbound"]);

// Settled states plus the transitions a start waits out; anything else is dropped.
const PROVIDER_STARTUP_STATES: ReadonlySet<string> = new Set([
  "started", "stopped", "archived", "error", "other",
  "starting", "stopping", "restoring", "archiving", "resizing",
]);

/**
 * Re-clamp the worker-sent attributes at the trust boundary. Drop every key that
 * is not on the allowlist. Re-map `provider` through `normalizeProviderFamily`,
 * bound `outcome` and `transfer.direction` each to its closed set, and keep a
 * numeric attribute only when it is a finite number. The result holds only
 * bounded, low-cardinality values.
 */
export function clampProviderSpanAttributes(
  raw: Record<string, unknown> | undefined,
): Record<string, string | number | boolean> {
  const clamped: Record<string, string | number | boolean> = {};
  if (!raw) return clamped;
  for (const [key, value] of Object.entries(raw)) {
    if (!PROVIDER_SPAN_ATTR_ALLOWLIST.has(key)) continue;
    if (key === SPAN_ATTRS.state) {
      if (typeof value === "string" && PROVIDER_STARTUP_STATES.has(value)) clamped[key] = value;
      continue;
    }
    if (key === "plugin.operation") {
      if (typeof value === "string" && ["request", "queue.wait", "launch.wait", "mount.refresh", "guest.setup", "process.execute", "script.workspace", "script.git", "script.settings", "script.publication", "cleanup", "process.start", "hello", "checkpoint.load"].includes(value)) clamped[key] = value;
      continue;
    }
    if (key === "plugin.reused") { if (typeof value === "boolean") clamped[key] = value; continue; }
    if (key === "plugin.failure_reason") {
      if (typeof value === "string" && KNOWN_PLUGIN_FAILURE_REASONS.has(value)) clamped[key] = value;
      continue;
    }
    if (key === SPAN_ATTRS.provider) {
      clamped[key] = normalizeProviderFamily(typeof value === "string" ? value : undefined);
      continue;
    }
    if (key === SPAN_ATTRS.outcome) {
      if (typeof value === "string" && KNOWN_SPAN_OUTCOMES.has(value)) clamped[key] = value;
      continue;
    }
    if (key === SPAN_ATTRS.transferDirection) {
      if (typeof value === "string" && KNOWN_TRANSFER_DIRECTIONS.has(value)) clamped[key] = value;
      continue;
    }
    if (PROVIDER_SPAN_NUMERIC_ATTRS.has(key)) {
      if (typeof value === "number" && Number.isFinite(value) && (!key.startsWith("plugin.") || value >= 0 && value <= 1e12)) clamped[key] = value;
      continue;
    }
  }
  return clamped;
}

/**
 * Parse and validate a W3C `traceparent`. Return the parts, or `null` when the
 * value is absent or malformed. The host mints the value, but this is the trust
 * boundary, so it validates before use. It never logs the value.
 */
export function parseTraceparent(raw: string | undefined | null): ParsedTraceparent | null {
  if (typeof raw !== "string") return null;
  const match = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/.exec(raw);
  if (!match) return null;
  const [, version, traceId, spanId, flags] = match;
  if (version === "ff") return null; // the W3C spec forbids version 0xff
  if (traceId === "0".repeat(32)) return null; // an all-zero trace id is invalid
  if (spanId === "0".repeat(16)) return null; // an all-zero span id is invalid
  return { traceId, spanId, traceFlags: parseInt(flags, 16) };
}

/** Keep only the numeric status code. A status message could carry free-form
 * text, so the host drops it — never a standard-stream text on a span. */
function clampSpanStatus(
  status: { code?: unknown; message?: unknown } | undefined,
): { code: number } | undefined {
  if (!status || typeof status.code !== "number" || !Number.isFinite(status.code)) return undefined;
  return { code: status.code };
}

/** The largest span duration the host accepts as a real wall-clock width. A
 * larger difference means a skewed or wrong clock, so the host drops the pair. */
const MAX_PROVIDER_SPAN_DURATION_MS = 10 * 60 * 1000; // 10 minutes

/** The largest age the host accepts for a span start time relative to its own
 * clock. An older start means a stale or wrong clock, so the host drops the
 * pair. A small negative skew (a start slightly ahead of the host clock) is
 * allowed, because the host and the worker clocks can differ. */
const MAX_PROVIDER_SPAN_START_AGE_MS = 60 * 60 * 1000; // 1 hour

/** The largest amount by which the end time may be ahead of the host clock. A
 * larger lead means a wrong or skewed clock, so the host drops the pair. This
 * upper bound rejects a timestamp pair that is far in the future. It still
 * allows a small clock skew between the host and the worker. */
const MAX_PROVIDER_SPAN_END_SKEW_MS = 60 * 1000; // 1 minute

/**
 * Validate the worker-sent start-time and end-time pair at the trust boundary.
 * Return the pair only when it passes the clock-safety policy:
 * - both values are finite numbers;
 * - the start time is less than or equal to the end time;
 * - the duration is not larger than a bounded ceiling;
 * - the start time is not older than a bounded age relative to the host clock;
 * - the end time is not ahead of the host clock by more than a bounded skew.
 * Return `undefined` when any check fails, so the host falls back to the
 * synchronous open-and-end path.
 */
function validateProviderSpanTimes(
  startTimeMs: unknown,
  endTimeMs: unknown,
  maxDurationMs = MAX_PROVIDER_SPAN_DURATION_MS,
  maxAgeMs = MAX_PROVIDER_SPAN_START_AGE_MS,
): { startTimeMs: number; endTimeMs: number } | undefined {
  if (typeof startTimeMs !== "number" || !Number.isFinite(startTimeMs)) return undefined;
  if (typeof endTimeMs !== "number" || !Number.isFinite(endTimeMs)) return undefined;
  if (startTimeMs > endTimeMs) return undefined;
  if (endTimeMs - startTimeMs > maxDurationMs) return undefined;
  if (Date.now() - startTimeMs > maxAgeMs) return undefined;
  if (endTimeMs - Date.now() > MAX_PROVIDER_SPAN_END_SKEW_MS) return undefined;
  return { startTimeMs, endTimeMs };
}

/**
 * Record a worker-sent provider span through the real tracer. This is the host
 * trust boundary: it validates the host-minted `traceparent`, re-clamps the span
 * name and every attribute, mints the parentage host-side, and drops a status
 * message. It validates the optional start-time and end-time pair with a
 * clock-safety policy; a valid pair gives the span its true native width, and an
 * absent or invalid pair falls back to the synchronous open-and-end path. It
 * rejects a span with a missing or malformed `traceparent`. It never throws —
 * observability must not change control flow.
 */
export function recordWorkerProviderSpan(
  params: {
    name: string;
    attributes?: Record<string, unknown>;
    status?: { code?: unknown; message?: unknown };
    startTimeMs?: unknown;
    endTimeMs?: unknown;
    children?: unknown;
    relationship?: unknown;
  },
  context: WorkerHostCallContext | undefined,
): void {
  const parent = parseTraceparent(context?.traceparent);
  if (!parent) return; // reject a missing or malformed traceparent
  const budget = context?.providerSpanBudget ?? {remaining:256};
  const longInvocation = params.name === "plugin.worker";
  const invocationLimitMs = 24 * 60 * 60 * 1000;
  const visit = (params: { name: string; attributes?: Record<string, unknown>; status?: { code?: unknown }; startTimeMs?: unknown; endTimeMs?: unknown; children?: unknown; relationship?: unknown }, parent: ParsedTraceparent, depth: number, enclosing?: { startTimeMs: number; endTimeMs: number }) => {
    if (depth > 12 || budget.remaining-- <= 0) return;
    const times = validateProviderSpanTimes(params.startTimeMs, params.endTimeMs,
      depth === 0 && longInvocation ? invocationLimitMs : MAX_PROVIDER_SPAN_DURATION_MS,
      longInvocation ? invocationLimitMs : MAX_PROVIDER_SPAN_START_AGE_MS);
    const linked = params.relationship === "linked" && params.name === "plugin.remote.lifecycle";
    if (params.relationship !== undefined && !linked) return;
    if (linked && (!times || Date.now() - times.startTimeMs > MAX_PROVIDER_SPAN_DURATION_MS)) return;
    if (enclosing && (!times || (!linked && times.startTimeMs < enclosing.startTimeMs) || times.endTimeMs > enclosing.endTimeMs)) return;
    const status = clampSpanStatus(params.status);
    const childParent = recordProviderPluginSpan({
      name: clampProviderSpanName(params.name),
      parent,
      ...(linked ? { linked: true } : {}),
      attributes: clampProviderSpanAttributes(params.attributes),
      ...(status ? { status } : {}),
      ...(times ? { startTimeMs: times.startTimeMs, endTimeMs: times.endTimeMs } : {}),
    });
    if (childParent && times && Array.isArray(params.children)) for (const child of params.children.slice(0, 256)) {
      if (budget.remaining <= 0) break;
      if (child && typeof child === "object" && typeof child.name === "string") visit(child, childParent, depth + 1, times);
    }
  };
  try { visit(params, parent, 0); } catch {}
}

/**
 * Every field `issues.create` accepts from a worker. The issue service inserts
 * the remaining input as columns, so any other key is refused. The `Record` type
 * keeps this list equal to the protocol: a new protocol field fails the
 * typecheck until it is added here.
 */
const PLUGIN_ISSUE_CREATE_FIELDS: Record<keyof Parameters<HostServices["issues"]["create"]>[0], true> = {
  companyId: true,
  projectId: true,
  goalId: true,
  parentId: true,
  inheritExecutionWorkspaceFromIssueId: true,
  title: true,
  description: true,
  status: true,
  priority: true,
  assigneeAgentId: true,
  assigneeUserId: true,
  requestDepth: true,
  billingCode: true,
  assigneeAdapterOverrides: true,
  surfaceVisibility: true,
  originKind: true,
  originId: true,
  originRunId: true,
  blockedByIssueIds: true,
  labelIds: true,
  executionWorkspaceId: true,
  executionWorkspacePreference: true,
  executionWorkspaceSettings: true,
  actorAgentId: true,
  actorUserId: true,
  actorRunId: true,
};

/**
 * Every key an `issues.update` patch may hold: the fields of the SDK
 * `ctx.issues.update` patch type and the actor fields.
 */
const PLUGIN_ISSUE_PATCH_FIELDS: Record<
  keyof Parameters<PluginIssuesClient["update"]>[1] | keyof PluginIssueMutationActor,
  true
> = {
  title: true,
  description: true,
  status: true,
  priority: true,
  assigneeAgentId: true,
  assigneeUserId: true,
  billingCode: true,
  originKind: true,
  originId: true,
  originRunId: true,
  requestDepth: true,
  executionWorkspaceId: true,
  executionWorkspacePreference: true,
  executionWorkspaceSettings: true,
  blockedByIssueIds: true,
  labelIds: true,
  actorAgentId: true,
  actorUserId: true,
  actorRunId: true,
};

function assertPluginIssueFields(method: string, input: object, allowed: Record<string, true>): void {
  const unknown = Object.entries(input)
    .filter(([key, value]) => value !== undefined && !Object.hasOwn(allowed, key))
    .map(([key]) => key);
  if (unknown.length > 0) {
    throw new Error(`Plugin ${method} does not accept these fields: ${unknown.join(", ")}`);
  }
}

export function buildHostServices(
  db: Db,
  pluginId: string,
  pluginKey: string,
  eventBus: PluginEventBus,
  notifyWorker?: (method: string, params: unknown) => void,
  options: {
    pluginWorkerManager?: PluginWorkerManager;
    storageService?: StorageService;
    runContextRegistry?: PluginRunContextRegistry;
    manifest?: import("@paperclipai/shared").PaperclipPluginManifestV1;
    heartbeatRuntimeEnv?: Record<string, string | undefined>;
    wakeRateLimiter?: PluginWakeRateLimiter;
  } = {},
): HostServices & { dispose(): void } {
  const wakeRateLimiter = options.wakeRateLimiter ?? defaultPluginWakeRateLimiter;
  const registry = pluginRegistryService(db);
  const stateStore = pluginStateStore(db);
  const pluginDb = pluginDatabaseService(db);
  const secretsHandler = createPluginSecretsHandler({
    db,
    pluginDbId: pluginId,
    pluginKey,
    runContextRegistry: options.runContextRegistry,
    // SECURITY-CRITICAL: the service/background resolve paths learn their owning company
    // only inside the handler, so the enablement gate has to be injected rather
    // than applied out here. Wrapped in an arrow because
    // `requirePluginEnabledForCompany` is declared below this construction.
    ensurePluginEnabledForCompany: (companyId) => requirePluginEnabledForCompany(companyId),
  });
  const companies = companyService(db);
  const agents = agentService(db);
  const agentsLifecycle = createAgentLifecycle(db);
  const managedAgents = pluginManagedAgentService(db, {
    pluginId,
    pluginKey,
    manifest: options.manifest,
    instructionTemplateVariables: async (companyId) => {
      const variables: Record<string, string | null | undefined> = {};
      for (const declaration of options.manifest?.localFolders ?? []) {
        const status = await inspectPluginLocalFolder({
          folderKey: declaration.folderKey,
          declaration,
          storedConfig: await getStoredLocalFolderConfig(companyId, declaration.folderKey),
        });
        const prefix = `localFolders.${declaration.folderKey}`;
        variables[`${prefix}.path`] = status.realPath ?? status.path ?? null;
        variables[`${prefix}.agentsPath`] = status.realPath ? path.join(status.realPath, "AGENTS.md") : null;
      }
      return variables;
    },
  });
  const managedRoutines = pluginManagedRoutineService(db, {
    pluginId,
    pluginKey,
    manifest: options.manifest,
    pluginWorkerManager: options.pluginWorkerManager,
  });
  const managedSkills = pluginManagedSkillService(db, {
    pluginId,
    pluginKey,
    manifest: options.manifest,
  });
  const heartbeat = heartbeatService(db, {
    pluginWorkerManager: options.pluginWorkerManager,
    runtimeEnv: options.heartbeatRuntimeEnv,
  });
  const projects = projectService(db);
  const executionWorkspaces = executionWorkspaceService(db);
  const issues = issueService(db);
  const documents = documentService(db);
  const goals = goalService(db);
  const access = accessService(db);
  const authorization = authorizationService(db);
  const budgets = budgetService(db);
  const issueApprovals = issueApprovalService(db);
  const approvalSvc = approvalService(db);
  const interactions = issueThreadInteractionService(db);
  const scopedBus = eventBus.forPlugin(pluginKey);
  const lifecycleInbox = pluginLifecycleInbox(db, pluginId);

  // --- Issue privacy for plugin-facing reads (PAP-16091 / PAP-16050) ---------
  // Plugins are non-member principals: they hold no company membership, issue
  // access grant, or private-project access, so the canonical issue-visibility
  // predicate resolves them to the same scope as any other non-member — public
  // issues only. Notification/digest plugins (e.g. a Slack notifier) fan issue
  // data out to shared channels whose audience is, by definition, non-members,
  // so private issue content and relationship metadata must never reach them.
  //
  // A synthetic { type: "none" } actor produces exactly that scope: it yields a
  // null privacy principal (no implicit/grant/project-member match) and does not
  // trip the local-implicit / instance-admin bypasses inside the predicate. In
  // "off"/"shadow" modes these helpers are pass-through, matching every other
  // enforcement surface so the enforce flip stays the single behavioral switch.
  const pluginIssuePrivacyActor: AuthorizationActor = { type: "none" };
  const toIssuePrivacyRow = (issue: {
    id: string;
    companyId: string;
    visibility?: string | null;
    privacyRootIssueId?: string | null;
    responsibleUserId?: string | null;
    createdByUserId?: string | null;
    assigneeUserId?: string | null;
    assigneeAgentId?: string | null;
    projectId?: string | null;
  }): IssuePrivacyRow => ({
    id: issue.id,
    companyId: issue.companyId,
    visibility: issue.visibility ?? "open",
    privacyRootIssueId: issue.privacyRootIssueId ?? null,
    responsibleUserId: issue.responsibleUserId ?? null,
    createdByUserId: issue.createdByUserId ?? null,
    assigneeUserId: issue.assigneeUserId ?? null,
    assigneeAgentId: issue.assigneeAgentId ?? null,
    projectId: issue.projectId ?? null,
  });
  const pluginCanReadIssue = async (
    issue: Parameters<typeof toIssuePrivacyRow>[0] | null | undefined,
  ): Promise<boolean> => {
    if (!issue) return false;
    if (issuePrivacyMode() !== "enforce") return true;
    return canActorReadIssuePrivacy(db, pluginIssuePrivacyActor, toIssuePrivacyRow(issue));
  };
  const pluginReadableIssueIds = async (
    issueList: Array<Parameters<typeof toIssuePrivacyRow>[0]>,
  ): Promise<Set<string>> => {
    if (issuePrivacyMode() !== "enforce") return new Set(issueList.map((issue) => issue.id));
    const decisions = await Promise.all(
      issueList.map(async (issue) => ({
        id: issue.id,
        allowed: await canActorReadIssuePrivacy(db, pluginIssuePrivacyActor, toIssuePrivacyRow(issue)),
      })),
    );
    return new Set(decisions.filter((decision) => decision.allowed).map((decision) => decision.id));
  };
  // Column projection matching IssuePrivacyRow, for ad-hoc readability lookups
  // of bare issue IDs (relation targets, subtree descendants) that arrive
  // without their privacy columns loaded.
  const issuePrivacyRowColumns = {
    id: issuesTable.id,
    companyId: issuesTable.companyId,
    visibility: issuesTable.visibility,
    privacyRootIssueId: issuesTable.privacyRootIssueId,
    responsibleUserId: issuesTable.responsibleUserId,
    createdByUserId: issuesTable.createdByUserId,
    assigneeUserId: issuesTable.assigneeUserId,
    assigneeAgentId: issuesTable.assigneeAgentId,
    projectId: issuesTable.projectId,
  } as const;
  // Resolve which of the given issue IDs a non-member plugin may read. Loads
  // the privacy-relevant columns for those IDs and evaluates the canonical
  // predicate. An ID with no surviving row (deleted, cross-company) is absent
  // from the result set — fail closed.
  const pluginReadableIssueIdsByIds = async (
    companyId: string,
    ids: Iterable<string>,
  ): Promise<Set<string>> => {
    const uniqueIds = [...new Set(ids)];
    if (issuePrivacyMode() !== "enforce" || uniqueIds.length === 0) {
      return new Set(uniqueIds);
    }
    const rows = await db
      .select(issuePrivacyRowColumns)
      .from(issuesTable)
      .where(and(eq(issuesTable.companyId, companyId), inArray(issuesTable.id, uniqueIds)));
    return pluginReadableIssueIds(rows);
  };
  // Fetch an issue and require it be both in-company and readable by a
  // non-member plugin. A private (unreadable) issue throws the same "not found"
  // error a genuinely missing issue would, so its existence never leaks. This
  // is the single gate every issue-derived plugin read routes through, so no
  // method needs its own bespoke visibility check.
  const requirePluginReadableIssue = async (issueId: string, companyId: string): Promise<Issue> => {
    const issue = requireInCompany("Issue", await issues.getById(issueId), companyId);
    if (!(await pluginCanReadIssue(issue))) {
      throw new Error("Issue not found");
    }
    return issue as Issue;
  };
  // Redact a relation summary so blocker/blocked edges pointing at an issue the
  // plugin cannot read are dropped, recursing into nested terminal blockers. An
  // edge's title/status/assignee is relationship metadata a non-member must not
  // see even when the issue that owns the edge is itself public.
  const pluginRedactRelationSummary = async <
    R extends { blockedBy: IssueRelationIssueSummary[]; blocks: IssueRelationIssueSummary[] },
  >(
    companyId: string,
    relation: R,
  ): Promise<R> => {
    if (issuePrivacyMode() !== "enforce") return relation;
    const edgeIds = new Set<string>();
    const collect = (edges: IssueRelationIssueSummary[]) => {
      for (const edge of edges) {
        edgeIds.add(edge.id);
        if (edge.terminalBlockers?.length) collect(edge.terminalBlockers);
      }
    };
    collect(relation.blockedBy);
    collect(relation.blocks);
    if (edgeIds.size === 0) return relation;
    const readable = await pluginReadableIssueIdsByIds(companyId, edgeIds);
    const redact = (edges: IssueRelationIssueSummary[]): IssueRelationIssueSummary[] =>
      edges
        .filter((edge) => readable.has(edge.id))
        .map((edge) => (edge.terminalBlockers?.length
          ? { ...edge, terminalBlockers: redact(edge.terminalBlockers) }
          : edge));
    return { ...relation, blockedBy: redact(relation.blockedBy), blocks: redact(relation.blocks) };
  };

  // artifacts.fetch handler — only available when storage + a
  // run-context registry are wired. When absent (e.g. legacy test harnesses)
  // the slot stays unwired and any call throws a clear error.
  const artifactsHandler =
    options.storageService && options.runContextRegistry
      ? createPluginArtifactsHandler({
          db,
          pluginDbId: pluginId,
          pluginKey,
          storage: options.storageService,
          attachments: {
            async getAttachmentById(id: string) {
              const row = await issues.getAttachmentById(id);
              if (!row) return null;
              return {
                id: row.id,
                companyId: row.companyId,
                objectKey: row.objectKey,
                contentType: row.contentType,
                byteSize: row.byteSize,
                originalFilename: row.originalFilename ?? null,
              };
            },
          },
          // asset-write surface + per-company size ceiling for
          // artifacts.create (mirrors the human upload route's ceiling).
          assetWriter: {
            findReusableUnattachedAsset: (companyId, sha256) =>
              issues.findReusableUnattachedAsset(companyId, sha256),
            createStandaloneAsset: (input) => issues.createStandaloneAsset(input),
          },
          async resolveCompanyMaxBytes(companyId: string) {
            // Upstream removed the per-company attachment-limit column, so the
            // deployment-wide ceiling is the single bound for artifact writes.
            void companyId;
            return normalizeIssueAttachmentMaxBytes(null);
          },
          runContextRegistry: options.runContextRegistry,
        })
      : null;

  // Track active session event subscriptions for cleanup
  const activeSubscriptions = new Set<{ unsubscribe: () => void; timer: ReturnType<typeof setTimeout> }>();
  let disposed = false;

  const ensureCompanyId = (companyId?: string) => {
    if (!companyId) throw new Error("companyId is required for this operation");
    return companyId;
  };

  const parseWindowValue = (value: unknown): number | null => {
    if (typeof value === "number" && Number.isFinite(value)) {
      return Math.max(0, Math.floor(value));
    }
    if (typeof value === "string" && value.trim().length > 0) {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) {
        return Math.max(0, Math.floor(parsed));
      }
    }
    return null;
  };

  const applyWindow = <T>(rows: T[], params?: { limit?: unknown; offset?: unknown }): T[] => {
    const offset = parseWindowValue(params?.offset) ?? 0;
    const limit = parseWindowValue(params?.limit);
    if (limit == null) return rows.slice(offset);
    return rows.slice(offset, offset + limit);
  };

  const authorizationAuditDecisionCondition = (decisionFilter: string) => {
    const conditions = [
      sql`lower(${activityLog.details}->>'decision') = ${decisionFilter}`,
      decisionFilter === "allow" ? sql`left(coalesce(${activityLog.details}->>'reason', ''), 6) = 'allow_'` : undefined,
      decisionFilter === "deny" ? sql`left(coalesce(${activityLog.details}->>'reason', ''), 5) = 'deny_'` : undefined,
      decisionFilter === "allow" ? sql`${activityLog.details}->>'allowed' = 'true'` : undefined,
      decisionFilter === "deny" ? sql`${activityLog.details}->>'allowed' = 'false'` : undefined,
    ].filter((condition): condition is NonNullable<typeof condition> => Boolean(condition));
    return sql`(${sql.join(conditions, sql` OR `)})`;
  };

  /**
   * Plugins are instance-wide in the current runtime. Company IDs are still
   * required for company-scoped data access, but there is no per-company
   * availability gate to enforce on the GENERAL surface.
   *
   * SECURITY-NAMING NOTE: this is deliberately NOT named like an authz gate
   * (and not named `ensurePluginAvailableForCompany`) because it enforces
   * NOTHING — it is upstream's structural placeholder for a per-company
   * availability check this runtime does not have. Reading it as a security
   * control would be the false-assurance anti-pattern. The REAL, fail-closed
   * availability gate is `requirePluginEnabledForCompany` below, and ONLY the
   * fork-only reconcile/background reads (`approvals.listPending`,
   * `interactions.list`, `config.getForServiceScope`) plus the company-scoped
   * `state.get` / `state.set` / `state.delete` handlers (via
   * `requireStateCompanyReach`) run it.
   */
  const noPluginAvailabilityGate = async (_companyId: string) => {};

  /**
   * SECURITY-CRITICAL: real, method-scoped availability gate for the fork-only
   * reconcile/background reads (`approvals.listPending` / `interactions.list` /
   * `config.getForServiceScope`) and for company-scoped plugin state
   * (`state.get` / `state.set` / `state.delete` via `requireStateCompanyReach`
   * below). Unlike the instance-wide no-op stub above, this fail-closes so a
   * cross-tenant-sensitive enumeration can never run for a company the plugin
   * is not genuinely provisioned for. Pre-existing handlers are NOT rewired:
   * their per-entity `requireInCompany` cross-check stays as upstream wrote
   * it. Added consumers: the company-scoped state handlers, and the secrets
   * handler's service/background resolve paths — those have no per-entity
   * company to cross-check (the owning company is derived from the binding),
   * so this is the only gate that can enforce per-tenant disablement there.
   *
   * Denial order (each step throws rather than returning an empty list — a
   * silent empty would mask a misconfig and reopen the very downtime gap this
   * RPC closes):
   *   (a) companyId must be a non-empty string;
   *   (b) the company must exist;
   *   (c) the plugin install record must exist and be in an operational state
   *       (not `uninstalled` / `disabled`);
   *   (d) the company must not have explicitly disabled the plugin
   *       (`enabled !== false`; absent settings row ⇒ default-ON, matching the
   *       instance-wide install model).
   */
  const requirePluginEnabledForCompany = async (companyId: string): Promise<void> => {
    // (a)
    if (typeof companyId !== "string" || companyId.trim().length === 0) {
      throw new Error("companyId is required for this operation");
    }
    // (b)
    const company = await companies.getById(companyId);
    if (!company) {
      throw new Error("Company not found");
    }
    // (c)
    const plugin = await registry.getById(pluginId);
    if (!plugin || plugin.status === "uninstalled" || plugin.status === "disabled") {
      throw new Error("Plugin is not available for this company");
    }
    // (d)
    const settings = await registry.getCompanySettings(pluginId, companyId);
    if (settings && settings.enabled === false) {
      throw new Error("Plugin is disabled for this company");
    }
  };

  /**
   * SECURITY-CRITICAL: per-company reach check for COMPANY-scoped plugin state
   * (`scopeKind:"company"` — `scopeId` is a worker-chosen companyId).
   * Company-scoped `state.get` / `state.set` / `state.delete` are admitted
   * under the bare worker-lifetime `serviceScope` with no dispatch to pin a
   * tenant, so this is the compensating server-side reach-check the SDK
   * allowlist invariant requires (`SERVICE_SCOPE_COMPANY_METHODS` in the SDK
   * host-client-factory). It bounds the reachable company set to the plugin's
   * install reach — the identical gate the fork-only reconcile/background
   * reads run — so an idle worker can neither pre-poison an unprovisioned
   * company's state before adoption nor read/wipe partitions of companies it
   * does not serve (`plugin_state` BOLA).
   *
   * Fail-closed shapes:
   *   - `scopeKind:"company"` with a missing/empty `scopeId` is REJECTED
   *     rather than falling through to the store's NULL-`scopeId` partition
   *     (an unkeyed partition no legitimate company dispatch ever writes;
   *     kept unreachable so it cannot become a bypass channel);
   *   - unknown company / uninstalled or disabled install / company-disabled
   *     plugin all deny via `requirePluginEnabledForCompany`.
   *
   * Every other `scopeKind` keys state by an entity id (`instance`, `issue`,
   * `project`, `agent`, ...) that only the plugin itself can have written —
   * no company reach exists to widen — so the gate is a no-op there.
   */
  const requireStateCompanyReach = async (
    scopeKind: unknown,
    scopeId: unknown,
  ): Promise<void> => {
    if (scopeKind !== "company") return;
    if (typeof scopeId !== "string" || scopeId.trim().length === 0) {
      throw new Error("scopeId is required for company-scoped plugin state");
    }
    await requirePluginEnabledForCompany(scopeId.trim());
  };

  const getLocalFolderDeclaration = (folderKey: string) =>
    requireLocalFolderDeclaration(options.manifest?.localFolders, folderKey);

  const getStoredLocalFolderConfig = async (companyId: string, folderKey: string) => {
    ensureCompanyId(companyId);
    await noPluginAvailabilityGate(companyId);
    const settings = await registry.getCompanySettings(pluginId, companyId);
    return getStoredLocalFolders(settings?.settingsJson)[folderKey] ?? null;
  };

  const inspectStoredLocalFolder = async (companyId: string, folderKey: string) =>
    inspectPluginLocalFolder({
      folderKey,
      declaration: getLocalFolderDeclaration(folderKey),
      storedConfig: await getStoredLocalFolderConfig(companyId, folderKey),
    });

  const inCompany = <T extends { companyId: string | null | undefined }>(
    record: T | null | undefined,
    companyId: string,
  ): record is T => Boolean(record && record.companyId === companyId);

  const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);

  const readProviderMetadata = (metadata: Record<string, unknown> | null | undefined) => {
    if (!isRecord(metadata)) return null;
    if (isRecord(metadata.providerMetadata)) return { ...metadata.providerMetadata };
    const rebuild = metadata.rebuild;
    if (!isRecord(rebuild)) return null;
    const rebuildMetadata = rebuild.metadata;
    if (!isRecord(rebuildMetadata) || !isRecord(rebuildMetadata.providerMetadata)) return null;
    return { ...rebuildMetadata.providerMetadata };
  };

  /** Workspace folders are user data: a plugin gets no path for a folder the policy refuses. */
  const allowedWorkspaceFolder = async (companyId: string, value: string | null, policy = workspaceRootPolicy(db)) =>
    !value || await policy.isAllowed(value, companyId) ? value : null;

  const withoutRefusedFolders = async (project: Project, policy = workspaceRootPolicy(db)): Promise<Project> => {
    const checked = async (workspace: Project["workspaces"][number]) => {
      const cwd = await allowedWorkspaceFolder(project.companyId, workspace.cwd, policy);
      return cwd === workspace.cwd ? workspace : { ...workspace, cwd, runtimeServices: [] };
    };
    const localFolder = project.codebase?.localFolder ?? null;
    const codebaseAllowed = await allowedWorkspaceFolder(project.companyId, localFolder, policy) === localFolder;
    return {
      ...project,
      workspaces: await Promise.all((project.workspaces ?? []).map(checked)),
      primaryWorkspace: project.primaryWorkspace ? await checked(project.primaryWorkspace) : project.primaryWorkspace,
      codebase: codebaseAllowed ? project.codebase : { ...project.codebase, localFolder: null, effectiveLocalFolder: "" },
    };
  };

  const resolveManagedProject = async (input: Parameters<typeof projects.resolveManagedProject>[0]) => {
    const resolution = await projects.resolveManagedProject(input);
    return resolution.project
      ? { ...resolution, project: await withoutRefusedFolders(resolution.project) }
      : resolution;
  };

  const toPluginExecutionWorkspaceMetadata = async (
    workspace: NonNullable<Awaited<ReturnType<typeof executionWorkspaces.getById>>>,
  ): Promise<PluginExecutionWorkspaceMetadata> => {
    const cwd = await allowedWorkspaceFolder(workspace.companyId, workspace.cwd);
    // A provider reference is an opaque id unless it is a local path.
    const providerRef = workspace.providerRef && path.isAbsolute(workspace.providerRef)
      ? await allowedWorkspaceFolder(workspace.companyId, workspace.providerRef)
      : workspace.providerRef;
    return {
    id: workspace.id,
    companyId: workspace.companyId,
    projectId: workspace.projectId,
    projectWorkspaceId: workspace.projectWorkspaceId,
    path: cwd ?? providerRef,
    cwd,
    repoUrl: workspace.repoUrl,
    baseRef: workspace.baseRef,
    branchName: workspace.branchName,
    providerType: workspace.providerType,
    providerMetadata: readProviderMetadata(workspace.metadata),
    };
  };

  const requireInCompany = <T extends { companyId: string | null | undefined }>(
    entityName: string,
    record: T | null | undefined,
    companyId: string,
  ): T => {
    if (!inCompany(record, companyId)) {
      throw new Error(`${entityName} not found`);
    }
    return record;
  };

  /**
   * Verify `userId` is an active human member of `companyId` before letting a
   * plugin attribute a mutation to them. Mirrors the authorization bar the
   * web app's own board routes apply — a plugin can only ever attribute an
   * action to an identity that could have taken it in the web app itself.
   * Used by any plugin capability that accepts an `actorUserId`
   * (`createComment`'s human-attributed path, `respondInteraction`, and
   * `approvals.decide`).
   *
   * All current call sites are non-safe (write) actions, so by default this
   * also rejects a `viewer`-role member — the web app's board write-routes
   * treat `membershipRole === "viewer"` as read-only and 403 it ("Viewer
   * access is read-only", routes/authz.ts:115-116). Without this bar a plugin
   * holding `approvals.respond` / `issue.interactions.respond` could attribute
   * a decision to a viewer who is denied that same action in the web UI —
   * strictly more authority than the paired user has (privilege escalation).
   * A future *read-only* attribution path can opt into allowing viewers with
   * `{ allowViewer: true }`; the default is failure-closed.
   */
  const requireActiveHumanMember = async (
    companyId: string,
    userId: string,
    { allowViewer = false }: { allowViewer?: boolean } = {},
  ): Promise<void> => {
    const [membership] = await db
      .select({ id: companyMemberships.id, membershipRole: companyMemberships.membershipRole })
      .from(companyMemberships)
      .where(and(
        eq(companyMemberships.companyId, companyId),
        eq(companyMemberships.principalType, "user"),
        eq(companyMemberships.principalId, userId),
        eq(companyMemberships.status, "active"),
      ))
      .limit(1);
    if (!membership) {
      throw new Error(`actorUserId "${userId}" is not an active human member of this company`);
    }
    if (!allowViewer && membership.membershipRole === "viewer") {
      throw new Error(`actorUserId "${userId}" has viewer (read-only) access and cannot take this write action`);
    }
  };

  /**
   * SECURITY-CRITICAL: an agent id from a plugin worker is untrusted. The host
   * accepts it only when it is the agent of the current interaction in this
   * company, or an agent that this plugin manages in this company according to
   * `plugin_managed_resources` (`agents.metadata` is not trusted). An absent or
   * null id means "no agent". Call this before any write or wake.
   */
  const requirePluginActorAgent = async (
    companyId: string,
    agentId: unknown,
    field: "actorAgentId" | "authorAgentId",
  ): Promise<void> => {
    if (agentId === undefined || agentId === null) return;
    const origin = currentPluginInteractionOrigin();
    if (origin && origin.companyId === companyId && origin.agentId === agentId) return;
    if (typeof agentId === "string" && isUuidLike(agentId)) {
      const [managed] = await db
        .select({ id: pluginManagedResources.id })
        .from(pluginManagedResources)
        .where(and(
          eq(pluginManagedResources.pluginId, pluginId),
          eq(pluginManagedResources.companyId, companyId),
          eq(pluginManagedResources.resourceKind, "agent"),
          eq(pluginManagedResources.resourceId, agentId),
        ))
        .limit(1);
      if (managed) return;
    }
    throw new Error(
      `${field} "${String(agentId)}" is neither the invoking agent nor an agent managed by this plugin in this company`,
    );
  };

  /** A plugin may write as a user only if that user could take the action in the web app. */
  const requirePluginActorUser = async (companyId: string, userId: unknown): Promise<void> => {
    if (userId === undefined || userId === null) return;
    if (typeof userId !== "string" || userId.length === 0) {
      throw new Error("A plugin-supplied user id must be a non-empty string");
    }
    await requireActiveHumanMember(companyId, userId);
  };

  const requirePluginIssueActor = async (
    companyId: string,
    actor: { actorAgentId?: unknown; actorUserId?: unknown },
  ): Promise<void> => {
    await requirePluginActorAgent(companyId, actor.actorAgentId, "actorAgentId");
    await requirePluginActorUser(companyId, actor.actorUserId);
  };

  /**
   * Wake the assignee of a continuation issue after a plugin-relayed board-user
   * interaction resolution, mirroring the web app's board interaction routes
   * (routes/issues.ts's queueResolvedInteractionContinuationWakeup) so a
   * confirmation accepted/rejected from chat resumes the agent the same way it
   * would from the web app. Deliberately narrower than the HTTP helper: it
   * carries the core interaction context plus the plan-review continuation
   * payload (the confirmation kind the gateway resolves), and skips the
   * checkbox/tool-action/item-verdict extras that the gateway's yes/no decision
   * cards never produce. Failure-tolerant: a wake failure is logged, never
   * thrown back to the plugin (the decision itself already applied).
   */
  const queuePluginInteractionContinuationWakeup = (args: {
    issue: { id: string; assigneeAgentId: string | null; status: string };
    interaction: {
      id: string;
      kind: string;
      status: string;
      continuationPolicy: string;
      sourceCommentId?: string | null;
      sourceRunId?: string | null;
      payload?: unknown;
    };
    actorUserId: string;
    source: string;
  }): void => {
    const { interaction, issue } = args;
    if (
      interaction.continuationPolicy !== "wake_assignee"
      && interaction.continuationPolicy !== "wake_assignee_on_accept"
    ) return;
    if (
      interaction.continuationPolicy === "wake_assignee_on_accept"
      && interaction.status !== "accepted"
    ) return;
    if (interaction.status === "expired") return;
    if (!issue.assigneeAgentId || issue.status === "done" || issue.status === "cancelled") return;

    let planReviewInteraction: Record<string, unknown> | null = null;
    if (interaction.kind === "request_confirmation" && isRecord(interaction.payload)) {
      const target = isRecord(interaction.payload.target) ? interaction.payload.target : null;
      if (
        target
        && target.type === "issue_document"
        && target.key === "plan"
        && typeof target.issueId === "string"
        && target.issueId === issue.id
      ) {
        planReviewInteraction = {
          id: interaction.id,
          kind: interaction.kind,
          status: interaction.status,
          target,
          acceptedTargetRevision: interaction.status === "accepted" ? target : null,
        };
      }
    }

    void heartbeat.wakeup(issue.assigneeAgentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_commented",
      payload: {
        issueId: issue.id,
        interactionId: interaction.id,
        interactionKind: interaction.kind,
        interactionStatus: interaction.status,
        sourceCommentId: interaction.sourceCommentId ?? null,
        sourceRunId: interaction.sourceRunId ?? null,
        ...(planReviewInteraction ? { planReviewInteraction } : {}),
        mutation: "interaction",
      },
      requestedByActorType: "user",
      requestedByActorId: args.actorUserId,
      contextSnapshot: {
        issueId: issue.id,
        taskId: issue.id,
        interactionId: interaction.id,
        interactionKind: interaction.kind,
        interactionStatus: interaction.status,
        ...(planReviewInteraction ? { planReviewInteraction } : {}),
        wakeReason: "issue_commented",
        source: `plugin:${pluginKey}`,
      },
    }).catch((err) => logger.warn({
      err,
      issueId: issue.id,
      interactionId: interaction.id,
      agentId: issue.assigneeAgentId,
      source: args.source,
    }, "failed to wake assignee on plugin-relayed interaction resolution"));
  };

  /**
   * Redact an approval's payload before returning it through the plugin bridge,
   * mirroring the web app's own approval read routes (routes/approvals.ts's
   * redactApprovalPayload). Ensures the chat surface never receives secrets the
   * web app itself hides from an approval reader.
   */
  const redactApprovalPayload = <T extends { payload: Record<string, unknown> }>(approval: T): T => ({
    ...approval,
    payload: redactEventPayload(approval.payload) ?? {},
  });

  const pluginActivityDetails = (
    details: Record<string, unknown> | null | undefined,
    actor?: { actorAgentId?: string | null; actorUserId?: string | null; actorRunId?: string | null },
  ) => {
    const initiatingActorType = actor?.actorAgentId ? "agent" : actor?.actorUserId ? "user" : null;
    const initiatingActorId = actor?.actorAgentId ?? actor?.actorUserId ?? null;
    return {
      ...(details ?? {}),
      sourcePluginId: pluginId,
      sourcePluginKey: pluginKey,
      initiatingActorType,
      initiatingActorId,
      initiatingAgentId: actor?.actorAgentId ?? null,
      initiatingUserId: actor?.actorUserId ?? null,
      initiatingRunId: actor?.actorRunId ?? null,
      pluginId,
      pluginKey,
    };
  };

  const defaultPluginOriginKind = `plugin:${pluginKey}`;
  const normalizePluginOriginKind = (originKind: unknown = defaultPluginOriginKind) => {
    if (originKind == null || originKind === "") return defaultPluginOriginKind;
    if (typeof originKind !== "string") {
      throw new Error("Plugin issue originKind must be a string");
    }
    if (originKind === defaultPluginOriginKind || originKind.startsWith(`${defaultPluginOriginKind}:`)) {
      return originKind;
    }
    throw new Error(`Plugin may only use originKind values under ${defaultPluginOriginKind}`);
  };

  const assertReadableOriginFilter = (originKind: unknown) => {
    if (typeof originKind !== "string" || !originKind.startsWith("plugin:")) return;
    normalizePluginOriginKind(originKind);
  };

  const logPluginActivity = async (input: {
    companyId: string;
    action: string;
    entityType: string;
    entityId: string;
    details?: Record<string, unknown> | null;
    actor?: { actorAgentId?: string | null; actorUserId?: string | null; actorRunId?: string | null };
  }) => {
    await logActivity(db, {
      companyId: input.companyId,
      actorType: "plugin",
      actorId: pluginId,
      agentId: input.actor?.actorAgentId ?? null,
      runId: input.actor?.actorRunId ?? null,
      action: input.action,
      entityType: input.entityType,
      entityId: input.entityId,
      details: pluginActivityDetails(input.details, input.actor),
    });
  };

  const collectIssueSubtreeIds = async (companyId: string, rootIssueId: string) => {
    const seen = new Set<string>([rootIssueId]);
    let frontier = [rootIssueId];

    while (frontier.length > 0) {
      const children = await db
        .select({ id: issuesTable.id })
        .from(issuesTable)
        .where(and(eq(issuesTable.companyId, companyId), inArray(issuesTable.parentId, frontier)));
      frontier = children.map((child) => child.id).filter((id) => !seen.has(id));
      for (const id of frontier) seen.add(id);
    }

    return [...seen];
  };

  const getIssueRunSummaries = async (
    companyId: string,
    issueIds: string[],
    options: { activeOnly?: boolean } = {},
  ) => {
    if (issueIds.length === 0) return [];
    const issueIdExpr = sql<string | null>`${heartbeatRuns.contextSnapshot} ->> 'issueId'`;
    const statusCondition = options.activeOnly
      ? inArray(heartbeatRuns.status, ["queued", "running"])
      : undefined;
    const rows = await db
      .select({
        id: heartbeatRuns.id,
        issueId: issueIdExpr,
        agentId: heartbeatRuns.agentId,
        status: heartbeatRuns.status,
        invocationSource: heartbeatRuns.invocationSource,
        triggerDetail: heartbeatRuns.triggerDetail,
        startedAt: heartbeatRuns.startedAt,
        finishedAt: heartbeatRuns.finishedAt,
        error: heartbeatRuns.error,
        createdAt: heartbeatRuns.createdAt,
      })
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, companyId), inArray(issueIdExpr, issueIds), statusCondition))
      .orderBy(desc(heartbeatRuns.createdAt))
      .limit(100);

    return rows.map((row) => ({
      ...row,
      startedAt: row.startedAt?.toISOString() ?? null,
      finishedAt: row.finishedAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
    }));
  };

  const setBlockedByWithActivity = async (params: {
    issueId: string;
    companyId: string;
    blockedByIssueIds: string[];
    mutation: "set" | "add" | "remove";
    actorAgentId?: string | null;
    actorUserId?: string | null;
    actorRunId?: string | null;
  }) => {
    await requirePluginIssueActor(params.companyId, params);
    const existing = requireInCompany("Issue", await issues.getById(params.issueId), params.companyId);
    const previous = await issues.getRelationSummaries(params.issueId);
    await issues.update(params.issueId, {
      blockedByIssueIds: params.blockedByIssueIds,
      actorAgentId: params.actorAgentId ?? null,
      actorUserId: params.actorUserId ?? null,
    } as any);
    const relations = await issues.getRelationSummaries(params.issueId);
    await logPluginActivity({
      companyId: params.companyId,
      action: "issue.relations.updated",
      entityType: "issue",
      entityId: params.issueId,
      actor: {
        actorAgentId: params.actorAgentId,
        actorUserId: params.actorUserId,
        actorRunId: params.actorRunId,
      },
      details: {
        identifier: existing.identifier,
        mutation: params.mutation,
        blockedByIssueIds: params.blockedByIssueIds,
        previousBlockedByIssueIds: previous.blockedBy.map((relation) => relation.id),
      },
    });
    return relations;
  };

  const getIssueCostSummary = async (
    companyId: string,
    issueIds: string[],
    billingCode?: string | null,
  ) => {
    const scopeConditions = [
      issueIds.length > 0 ? inArray(costEvents.issueId, issueIds) : undefined,
      billingCode ? eq(costEvents.billingCode, billingCode) : undefined,
    ].filter((condition): condition is NonNullable<typeof condition> => Boolean(condition));
    if (scopeConditions.length === 0) {
      return {
        costCents: 0,
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        billingCode: billingCode ?? null,
      };
    }
    const scopeCondition = scopeConditions.length === 1 ? scopeConditions[0]! : and(...scopeConditions);
    const [row] = await db
      .select({
        costCents: sql<number>`coalesce(sum(${costEvents.costCents}), 0)::double precision`,
        inputTokens: sql<number>`coalesce(sum(${costEvents.inputTokens}), 0)::double precision`,
        cachedInputTokens: sql<number>`coalesce(sum(${costEvents.cachedInputTokens}), 0)::double precision`,
        outputTokens: sql<number>`coalesce(sum(${costEvents.outputTokens}), 0)::double precision`,
      })
      .from(costEvents)
      .where(and(eq(costEvents.companyId, companyId), scopeCondition));

    return {
      costCents: Number(row?.costCents ?? 0),
      inputTokens: Number(row?.inputTokens ?? 0),
      cachedInputTokens: Number(row?.cachedInputTokens ?? 0),
      outputTokens: Number(row?.outputTokens ?? 0),
      billingCode: billingCode ?? null,
    };
  };

  const getOpenBudgetIncidents = async (companyId: string) => {
    const rows = await db
      .select({
        id: budgetIncidents.id,
        scopeType: budgetIncidents.scopeType,
        scopeId: budgetIncidents.scopeId,
        metric: budgetIncidents.metric,
        windowKind: budgetIncidents.windowKind,
        thresholdType: budgetIncidents.thresholdType,
        amountLimit: budgetIncidents.amountLimit,
        amountObserved: budgetIncidents.amountObserved,
        status: budgetIncidents.status,
        approvalId: budgetIncidents.approvalId,
        createdAt: budgetIncidents.createdAt,
      })
      .from(budgetIncidents)
      .where(and(eq(budgetIncidents.companyId, companyId), eq(budgetIncidents.status, "open")))
      .orderBy(desc(budgetIncidents.createdAt));

    return rows.map((row) => ({
      ...row,
      createdAt: row.createdAt.toISOString(),
    }));
  };

  const INVITE_TOKEN_PREFIX = "pcp_invite_";
  // 256 bits of entropy, base64url-encoded. Keep in sync with createInviteToken
  // in routes/access.ts. The token is public, so it must not be brute-forceable.
  const INVITE_TOKEN_ENTROPY_BYTES = 32;
  const INVITE_TOKEN_MAX_RETRIES = 5;
  const COMPANY_INVITE_TTL_MS = 72 * 60 * 60 * 1000;

  const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

  const createInviteToken = () => {
    const suffix = randomBytes(INVITE_TOKEN_ENTROPY_BYTES).toString("base64url");
    return `${INVITE_TOKEN_PREFIX}${suffix}`;
  };

  const isInviteTokenHashCollisionError = (error: unknown) => {
    const candidates = [
      error,
      (error as { cause?: unknown } | null)?.cause ?? null,
    ];
    for (const candidate of candidates) {
      if (!candidate || typeof candidate !== "object") continue;
      const code = "code" in candidate && typeof candidate.code === "string" ? candidate.code : null;
      const message = "message" in candidate && typeof candidate.message === "string" ? candidate.message : "";
      const constraint = "constraint" in candidate && typeof candidate.constraint === "string" ? candidate.constraint : null;
      if (code !== "23505") continue;
      if (constraint === "invites_token_hash_unique_idx") return true;
      if (message.includes("invites_token_hash_unique_idx")) return true;
    }
    return false;
  };

  const inviteState = (invite: typeof invites.$inferSelect) => {
    if (invite.revokedAt) return "revoked" as const;
    if (invite.acceptedAt) return "accepted" as const;
    if (invite.expiresAt <= new Date()) return "expired" as const;
    return "active" as const;
  };

  const redactInvite = (invite: typeof invites.$inferSelect) => {
    const { tokenHash: _tokenHash, defaultsPayload, ...safeInvite } = invite;
    return {
      ...safeInvite,
      allowedJoinTypes: safeInvite.allowedJoinTypes as InviteJoinType,
      defaultsPayload: defaultsPayload && typeof defaultsPayload === "object"
        ? sanitizeRecord(defaultsPayload)
        : defaultsPayload ?? null,
      state: inviteState(invite),
    };
  };

  const inviteStateWhereClause = (state: unknown) => {
    const now = new Date();
    switch (state) {
      case "active":
        return and(isNull(invites.revokedAt), isNull(invites.acceptedAt), gt(invites.expiresAt, now));
      case "accepted":
        return isNotNull(invites.acceptedAt);
      case "expired":
        return and(isNull(invites.revokedAt), isNull(invites.acceptedAt), lte(invites.expiresAt, now));
      case "revoked":
        return isNotNull(invites.revokedAt);
      default:
        return undefined;
    }
  };

  const mergeInviteDefaults = (defaultsPayload: Record<string, unknown> | null | undefined, agentMessage: string | null, humanRole: string | null) => {
    const defaults = defaultsPayload && typeof defaultsPayload === "object"
      ? { ...defaultsPayload }
      : {};
    if (humanRole) {
      defaults.human = {
        ...(typeof defaults.human === "object" && defaults.human !== null ? defaults.human as Record<string, unknown> : {}),
        role: humanRole,
      };
    }
    if (agentMessage) {
      defaults.agent = {
        ...(typeof defaults.agent === "object" && defaults.agent !== null ? defaults.agent as Record<string, unknown> : {}),
        message: agentMessage,
      };
    }
    return sanitizeRecord(defaults);
  };

  const redactGrant = (grant: typeof principalPermissionGrants.$inferSelect) => ({
    ...grant,
    principalType: grant.principalType as PrincipalType,
    permissionKey: grant.permissionKey as PermissionKey,
    scope: grant.scope && typeof grant.scope === "object" ? sanitizeRecord(grant.scope) : grant.scope ?? null,
  });

  const loadPluginMember = async (companyId: string, memberId: string) => {
    const member = await access.getMemberById(companyId, memberId);
    if (!member) return null;
    const grants = await access.listPrincipalGrants(
      companyId,
      member.principalType as PrincipalType,
      member.principalId,
    );
    return {
      ...member,
      principalType: member.principalType as PrincipalType,
      status: member.status as "pending" | "active" | "suspended" | "archived",
      grants: grants.map(redactGrant),
    };
  };

  // Actor synthesis fails closed: the caller (plugin RPC input) must pass the
  // source it was authenticated with. "session" is never a default — an unset
  // or type-mismatched source denies (403) instead of synthesizing the most
  // privileged board provenance from an unvalidated actor payload.
  const pluginAssignmentActor = (actor: {
    type: "agent" | "board";
    agentId?: string | null;
    companyId?: string | null;
    userId?: string | null;
    companyIds?: string[];
    source?: unknown;
  }): AuthorizationActor => {
    if (actor.type === "agent") {
      return {
        type: "agent",
        agentId: actor.agentId ?? null,
        companyId: actor.companyId ?? null,
        source: requireAgentActorSource(actor.source),
      };
    }
    return {
      type: "board",
      userId: actor.userId ?? null,
      companyIds: Array.isArray(actor.companyIds) ? actor.companyIds : [],
      source: requirePluginBoardActorSource(actor.source),
    };
  };

  const policyPathForResource = (resourceType: "company" | "agent" | "project" | "issue") => {
    switch (resourceType) {
      case "agent":
        return { table: "agent" as const };
      case "project":
        return { table: "project" as const };
      case "issue":
        return { table: "issue" as const };
      case "company":
        return { table: "company" as const };
    }
  };

  const readAuthorizationPolicy = async (companyId: string, resourceType: "company" | "agent" | "project" | "issue", resourceId: string) => {
    const pathInfo = policyPathForResource(resourceType);
    if (pathInfo.table === "agent") {
      const agent = await agents.getById(resourceId);
      if (!inCompany(agent, companyId)) return null;
      const permissions = agent.permissions && typeof agent.permissions === "object" ? agent.permissions as Record<string, unknown> : {};
      return {
        resourceType,
        resourceId,
        companyId,
        policy: permissions.authorizationPolicy && typeof permissions.authorizationPolicy === "object"
          ? sanitizeRecord(permissions.authorizationPolicy as Record<string, unknown>)
          : null,
        updatedAt: agent.updatedAt,
      };
    }
    if (pathInfo.table === "project") {
      const project = await projects.getById(resourceId);
      if (!inCompany(project, companyId)) return null;
      const policy = project.executionWorkspacePolicy && typeof project.executionWorkspacePolicy === "object"
        ? (project.executionWorkspacePolicy as unknown as Record<string, unknown>).authorizationPolicy
        : null;
      return {
        resourceType,
        resourceId,
        companyId,
        policy: policy && typeof policy === "object" ? sanitizeRecord(policy as Record<string, unknown>) : null,
        updatedAt: project.updatedAt,
      };
    }
    if (pathInfo.table === "issue") {
      const issue = await issues.getById(resourceId);
      if (!inCompany(issue, companyId)) return null;
      const policy = issue.executionPolicy && typeof issue.executionPolicy === "object"
        ? (issue.executionPolicy as Record<string, unknown>).authorizationPolicy
        : null;
      return {
        resourceType,
        resourceId,
        companyId,
        policy: policy && typeof policy === "object" ? sanitizeRecord(policy as Record<string, unknown>) : null,
        updatedAt: issue.updatedAt,
      };
    }
    const company = await companies.getById(resourceId);
    if (!company || company.id !== companyId) return null;
    return { resourceType, resourceId, companyId, policy: null, updatedAt: company.updatedAt };
  };

  // Fork-only effective plugin config: the company's `plugin_config` row
  // shallow-merged with the tenant's `configOverrides` subtree. ONLY the
  // fork-only background read (`config.getForServiceScope`) serves this merged
  // view, so a background reconcile never sees a stale base value an operator
  // has overridden for its tenant. The upstream-named general `config.get`
  // deliberately stays base-only — upstream (v2026.824.1) returns
  // `configRow?.configJson ?? {}` — so the public surface remains
  // byte-compatible and a future sync never re-litigates it.
  const getEffectiveCompanyConfig = async (
    companyId: string,
  ): Promise<Record<string, unknown>> => {
    const [configRow, override] = await Promise.all([
      registry.getConfig(pluginId, companyId),
      registry.getCompanyConfigOverride(pluginId, companyId),
    ]);
    const base = (configRow?.configJson as Record<string, unknown> | undefined) ?? {};
    if (!override) return { ...base };
    // Merge-time scope filter (defense in depth): an override row written
    // before the write gate existed must not shadow an operator-plane key.
    const manifest = (await registry.getById(pluginId))?.manifestJson as
      | { instanceConfigSchema?: { properties?: Record<string, unknown> } }
      | undefined;
    const { kept, dropped } = filterOverrideToTenantScope(manifest?.instanceConfigSchema, override);
    if (dropped.length > 0) {
      configGateLog.warn(
        { pluginId, companyId, droppedKeys: dropped },
        "plugin.config_override.ignored_non_tenant_keys",
      );
    }
    return { ...base, ...kept };
  };

  /**
   * SECURITY-CRITICAL: provisioning gate for the fork-only background config
   * read (`config.getForServiceScope`). Mirrors the `company_secret_bindings`
   * posture of the secrets handler: the named company must hold a
   * `plugin_config` row for THIS plugin install, and every denial shape —
   * (a) unknown company, (b) install not operational (uninstalled/disabled),
   * (c) company-disabled plugin, (d) missing `plugin_config` row — collapses
   * into ONE opaque error at the worker boundary. A worker can therefore not
   * distinguish "company does not exist" from "company exists but never
   * configured this plugin": no company- or config-existence oracle. The
   * specific denial reason is logged server-side only (value-free reasons).
   *
   * Fail closed: unknown/unprovisioned → throw, never an empty config.
   * Deliberately scoped to the config read ONLY — the reconcile enumeration
   * reads (`approvals.listPending` / `interactions.list`) legitimately serve
   * companies that hold no config row, so they keep the shared
   * `requirePluginEnabledForCompany` gate with its distinct messages.
   */
  const requireConfigProvisionedForCompany = async (companyId: string): Promise<void> => {
    try {
      await requirePluginEnabledForCompany(companyId);
    } catch (err) {
      configGateLog.warn(
        { pluginId, reason: err instanceof Error ? err.message : String(err) },
        "service-scope config read denied; collapsing to opaque provisioning error",
      );
      throw new Error(SERVICE_SCOPE_CONFIG_DENIED);
    }
    // The company must hold a `plugin_config` row for THIS plugin install —
    // the same posture as `company_secret_bindings` for secret refs. Without
    // this, any worker of an enabled plugin could read any company's plugin
    // config metadata (routing ids, secret REF UUIDs — never values; values
    // stay binding-table-gated) the moment a plugin goes multi-company.
    const configRow = await registry.getConfig(pluginId, companyId);
    if (!configRow) {
      configGateLog.warn(
        { pluginId },
        "service-scope config read denied: company holds no plugin_config row for this install",
      );
      throw new Error(SERVICE_SCOPE_CONFIG_DENIED);
    }
  };

  const configService = {
    async get(params: Parameters<HostServices["config"]["get"]>[0]) {
      const companyId = ensureCompanyId(params.companyId);
      await noPluginAvailabilityGate(companyId);
      // Base-only on purpose: upstream parity for the general surface
      // (upstream v2026.824.1 `configRow?.configJson ?? {}`). The override
      // merge lives on the fork-only `getForServiceScope` read below.
      const configRow = await registry.getConfig(pluginId, companyId);
      return configRow?.configJson ?? {};
    },
    // Fork-only background read (serviceScope-reachable; see the SDK gate).
    // Fail-closed provisioning with an opaque, oracle-free denial:
    // unknown company / uninstalled / disabled plugin / company without a
    // `plugin_config` row for this install all collapse to ONE error.
    async getForServiceScope(
      params: Parameters<HostServices["config"]["getForServiceScope"]>[0],
    ): Promise<Record<string, unknown>> {
      const companyId = ensureCompanyId(params.companyId);
      await requireConfigProvisionedForCompany(companyId);
      return getEffectiveCompanyConfig(companyId);
    },
  };

  return {
    config: configService as unknown as HostServices["config"],

    localFolders: {
      async declarations() {
        return options.manifest?.localFolders ?? [];
      },

      async configure(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        const declaration = getLocalFolderDeclaration(params.folderKey);
        const existing = await registry.getCompanySettings(pluginId, companyId);
        const existingConfig = getStoredLocalFolders(existing?.settingsJson)[params.folderKey] ?? null;
        await preparePluginLocalFolder({
          folderKey: params.folderKey,
          declaration,
          storedConfig: existingConfig,
          overrideConfig: {
            path: params.path,
          },
        });
        const status = await inspectPluginLocalFolder({
          folderKey: params.folderKey,
          declaration,
          storedConfig: existingConfig,
          overrideConfig: {
            path: params.path,
          },
        });

        const nextSettings = setStoredLocalFolder(existing?.settingsJson, params.folderKey, {
          path: params.path,
          access: status.access,
          requiredDirectories: status.requiredDirectories,
          requiredFiles: status.requiredFiles,
        });
        await registry.upsertCompanySettings(pluginId, companyId, {
          enabled: existing?.enabled ?? true,
          settingsJson: nextSettings,
          lastError: status.healthy ? null : status.problems.map((item: { message: string }) => item.message).join("; "),
        });
        return status;
      },

      async status(params) {
        return inspectStoredLocalFolder(params.companyId, params.folderKey);
      },

      async list(params) {
        const status = await inspectStoredLocalFolder(params.companyId, params.folderKey);
        assertConfiguredLocalFolder(status);
        const listing = await listPluginLocalFolderEntries(status.realPath!, {
          relativePath: params.relativePath,
          recursive: params.recursive,
          maxEntries: params.maxEntries,
        });
        return { ...listing, folderKey: params.folderKey };
      },

      async readText(params) {
        const status = await inspectStoredLocalFolder(params.companyId, params.folderKey);
        assertConfiguredLocalFolder(status);
        return readPluginLocalFolderText(status.realPath!, params.relativePath);
      },

      async writeTextAtomic(params) {
        const companyId = ensureCompanyId(params.companyId);
        await preparePluginLocalFolder({
          folderKey: params.folderKey,
          declaration: getLocalFolderDeclaration(params.folderKey),
          storedConfig: await getStoredLocalFolderConfig(companyId, params.folderKey),
        });
        const status = await inspectStoredLocalFolder(companyId, params.folderKey);
        assertWritableConfiguredLocalFolder(status);
        await writePluginLocalFolderTextAtomic(status.realPath!, params.relativePath, params.contents);
        return inspectStoredLocalFolder(companyId, params.folderKey);
      },

      async deleteFile(params) {
        const companyId = ensureCompanyId(params.companyId);
        const status = await inspectStoredLocalFolder(companyId, params.folderKey);
        assertWritableConfiguredLocalFolder(status);
        await deletePluginLocalFolderFile(status.realPath!, params.relativePath, params.folderKey);
        return inspectStoredLocalFolder(companyId, params.folderKey);
      },
    },

    // SECURITY-CRITICAL: company-scoped plugin state is keyed by a
    // worker-chosen companyId. Under the bare worker-lifetime `serviceScope`
    // (idle worker, no dispatch pinning a tenant) the SDK allowlist admits
    // these calls for ANY company, so the per-company reach check below is the
    // compensating server-side gate between a worker and every company
    // partition of its own plugin's state (`plugin_state` BOLA: pre-poison a
    // company before it adopts the plugin, or wipe its partitions at will).
    // Identical fail-closed gate to the fork-only reconcile reads.
    state: {
      async get(params) {
        await requireStateCompanyReach(params.scopeKind, params.scopeId);
        return stateStore.get(pluginId, params.scopeKind as any, params.stateKey, {
          scopeId: params.scopeId,
          namespace: params.namespace,
        });
      },
      async set(params) {
        await requireStateCompanyReach(params.scopeKind, params.scopeId);
        await stateStore.set(pluginId, {
          scopeKind: params.scopeKind as any,
          scopeId: params.scopeId,
          namespace: params.namespace,
          stateKey: params.stateKey,
          value: params.value,
        });
      },
      async delete(params) {
        await requireStateCompanyReach(params.scopeKind, params.scopeId);
        await stateStore.delete(pluginId, params.scopeKind as any, params.stateKey, {
          scopeId: params.scopeId,
          namespace: params.namespace,
        });
      },
    },

    db: {
      async namespace() {
        return pluginDb.getRuntimeNamespace(pluginId);
      },
      async query(params) {
        return pluginDb.query(pluginId, params.sql, params.params);
      },
      async execute(params) {
        return pluginDb.execute(pluginId, params.sql, params.params);
      },
    },

    entities: {
      async upsert(params) {
        return registry.upsertEntity(pluginId, params as any) as any;
      },
      async list(params) {
        return registry.listEntities(pluginId, params) as any;
      },
    },

    events: {
      async listLifecycle(params) {
        return lifecycleInbox.list(ensureCompanyId(params.companyId), params.limit, params.afterId, options.manifest?.resourceLifecycle?.includes("agent_runtime") ? ["agent", "project", "agent_runtime"] : ["agent", "project"]);
      },
      async acknowledgeLifecycle(params) {
        await lifecycleInbox.acknowledge(ensureCompanyId(params.companyId), params.eventId);
      },
      async emit(params) {
        if (params.companyId) {
          await noPluginAvailabilityGate(params.companyId);
        }
        await scopedBus.emit(params.name, params.companyId, params.payload);
      },
      async subscribe(params: { eventPattern: string; filter?: Record<string, unknown> | null }) {
        const handler = async (event: import("@paperclipai/plugin-sdk").PluginEvent) => {
          if (notifyWorker) {
            notifyWorker("onEvent", { event });
          }
        };
        const { replaced } = params.filter
          ? scopedBus.subscribe(params.eventPattern as any, params.filter as any, handler)
          : scopedBus.subscribe(params.eventPattern as any, handler);
        // Observability: a plugin worker re-runs setup() (and therefore
        // re-issues every events.subscribe RPC) on each (re)start — e.g. a
        // dev-watcher hot reload or crash auto-restart. If the host-side
        // subscription ever fails to re-attach, board events silently stop
        // reaching the worker with no error. Logging the running per-plugin
        // subscription count on every (re)subscribe makes a detached relay
        // observable: a healthy worker logs a rising count right after restart;
        // a detached one logs nothing (count stuck at 0).
        //
        // `replaced` distinguishes a first bind from a re-bind that
        // adopted the current notify channel, which is why `subscriptionCount`
        // now stays flat across re-binds instead of climbing.
        logger.info(
          {
            pluginId,
            pluginKey,
            eventPattern: params.eventPattern,
            subscriptionCount: eventBus.subscriptionCount(pluginKey),
            replaced,
          },
          "plugin event subscription registered",
        );
      },
    },

    http: {
      async fetch(params) {
        // SSRF protection: validate protocol whitelist + block private IPs.
        // Resolve once, then connect directly to that IP to prevent DNS rebinding.
        // Gate on the plugin's own declared config-key egress
        // allowlist before any DNS resolution happens.
        const target = await validateAndResolveFetchUrl(params.url, (url) =>
          enforcePluginConfigEgress(db, pluginId, url),
          { pluginId, loadPrivateEgressOrigins: () => loadPluginPrivateEgressOrigins(db, pluginId) },
        );

        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), PLUGIN_FETCH_TIMEOUT_MS);

        try {
          const init = params.init as PluginFetchInit | undefined;
          // The SDK worker opts in by sending `acceptResponseBodyEncoding:
          // "base64"` as a top-level param (sibling of `url`/`init`). Old SDKs
          // never send it, so they stay on the legacy utf8 path.
          const responseBase64 =
            (params as { acceptResponseBodyEncoding?: "utf8" | "base64" })
              .acceptResponseBodyEncoding === "base64";
          return await executePinnedHttpRequest(
            target,
            init,
            controller.signal,
            responseBase64,
          );
        } finally {
          clearTimeout(timeout);
        }
      },
    },

    secrets: {
      async resolve(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        // Only the protocol fields go through: the handler also takes audit
        // attribution (actor, issue and run ids), which a worker must not set.
        return secretsHandler.resolve({
          secretRef: params.secretRef,
          runId: params.runId,
          configPath: params.configPath,
          companyId,
        });
      },
      // Fork-only worker-lifetime service-context read. NO companyId is
      // asserted here and no availability stub runs: the secrets handler
      // derives the company from the secret binding (ambiguous cross-company
      // bindings collapse to not_found), rate-limits per plugin, requires the
      // host-minted service run-context, and registers the value with the
      // run-scoped redactor. This keeps background secret reads (the messenger
      // poll loop's bot token) alive on the upstream-strict bridge.
      async resolveService(params: PluginSecretsResolveParams) {
        return secretsHandler.resolve(params);
      },
      async mintHandle(params) {
        return secretsHandler.mintHandle(params);
      },
    },

    artifacts: {
      async fetch(params) {
        if (!artifactsHandler) {
          throw new Error(
            "artifacts.fetch is not available — host was built without a storage service or run-context registry",
          );
        }
        return artifactsHandler.fetch(params);
      },
      async create(params) {
        if (!artifactsHandler) {
          throw new Error(
            "artifacts.create is not available — host was built without a storage service or run-context registry",
          );
        }
        return artifactsHandler.create(params);
      },
    },

    environmentTasks: {
      async reportStartupStage(params) {
        // Display only: the tracker accepts it during this plugin's own task operation.
        const stage = (params as { stage?: unknown } | undefined)?.stage;
        const taskId = (params as { taskId?: unknown } | undefined)?.taskId;
        if (typeof taskId !== "string" || !taskId || typeof stage !== "string"
          || !(RUN_STARTUP_STAGES as readonly string[]).includes(stage)) return;
        reportPluginStartupStage(pluginId, taskId, stage as RunStartupStage);
      },
    },

    activity: {
      async log(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        await logActivity(db, {
          companyId,
          actorType: "plugin",
          actorId: pluginId,
          action: params.message,
          entityType: params.entityType ?? "plugin",
          entityId: params.entityId ?? pluginId,
          details: pluginActivityDetails(params.metadata),
        });
      },
    },

    metrics: {
      async write(params) {
        const safeName = truncStr(String(params.name ?? ""), MAX_METRIC_NAME_LENGTH);
        logger.debug(
          redactSecretsDeepForLog({ pluginId, name: safeName, value: params.value, tags: params.tags }),
          "Plugin metric write",
        );

        // Persist metrics to plugin_logs via the batch buffer (same path as
        // logger.log) so they benefit from batched writes and are flushed
        // reliably on shutdown. Using level "metric" makes them queryable
        // alongside regular logs via the same API (§26).
        bufferPluginLogEntry({
          db,
          pluginId,
          companyId: params.companyId ?? null,
          level: "metric",
          message: safeName,
          meta: { value: params.value, tags: params.tags ?? null },
        });
      },
    },

    telemetry: {
      async track(params) {
        const eventName = String(params.eventName ?? "").trim();
        if (!TELEMETRY_EVENT_NAME_REGEX.test(eventName)) {
          throw new Error(
            'Plugin telemetry event names must be lowercase slugs using letters, numbers, "_" or "-".',
          );
        }
        const telemetryClient = getTelemetryClient();
        if (!telemetryClient) return;
        telemetryClient.trackDynamic(`plugin.${pluginKey}.${eventName}`, params.dimensions);
      },
    },

    logger: {
      async log(params) {
        const { level, meta } = params;
        // The host log line must meet the same secret-pattern bar as the
        // persisted row; the persist side re-applies truncation + redaction
        // on the raw value in `bufferPluginLogEntry` below.
        const safeMessage = redactSecretsForLog(truncStr(String(params.message ?? ""), MAX_LOG_MESSAGE_LENGTH));
        const safeMeta = sanitiseMeta(meta);
        const pluginLogger = logger.child({ service: "plugin-worker", pluginId });
        const logFields = {
          ...safeMeta,
          pluginLogLevel: level,
          pluginTimestamp: new Date().toISOString(),
        };

        if (level === "error") pluginLogger.error(logFields, `[plugin] ${safeMessage}`);
        else if (level === "warn") pluginLogger.warn(logFields, `[plugin] ${safeMessage}`);
        else if (level === "debug") pluginLogger.debug(logFields, `[plugin] ${safeMessage}`);
        else pluginLogger.info(logFields, `[plugin] ${safeMessage}`);

        // Persist to plugin_logs table via the module-level batch buffer (§26.1).
        // Fire-and-forget — logging should never block the worker. The shared
        // helper applies the same truncation/sanitisation semantics as above.
        bufferPluginLogEntry({
          db,
          pluginId,
          companyId: params.companyId ?? null,
          level,
          message: params.message,
          meta,
        });
      },
    },

    tracer: {
      async record(params, context) {
        // The host trust boundary: validate the host-minted `traceparent`,
        // re-clamp the span name and every attribute, mint the parentage
        // host-side, and record the span through the real tracer. The capability
        // gate in `createHostClientHandlers` already rejected an ungranted
        // plugin before this runs.
        recordWorkerProviderSpan(params, context);
      },
    },

    companies: {
      async list(params) {
        return applyWindow((await companies.list()) as Company[], params);
      },
      async get(params) {
        await noPluginAvailabilityGate(params.companyId);
        return (await companies.getById(params.companyId)) as Company;
      },
    },

    projects: {
      async resolveGitCredential(params, context) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        return projectGitAuthorizationService(db).resolve(params, context.invocationScope?.projectGit);
      },
      async getInstanceSecrets(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        return projectInstanceSecretService(db, pluginId).read(companyId, params.projectId);
      },
      async list(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        const policy = workspaceRootPolicy(db);
        const window = applyWindow((await projects.list(companyId)) as Project[], params);
        return Promise.all(window.map((project) => withoutRefusedFolders(project, policy)));
      },
      async get(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        const project = await projects.getById(params.projectId);
        return inCompany(project, companyId) ? await withoutRefusedFolders(project as Project) : null;
      },
      async listWorkspaces(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        const project = await projects.getById(params.projectId);
        if (!inCompany(project, companyId)) return [];
        const rows = await projects.listWorkspaces(params.projectId);
        return Promise.all(rows.map(async (row) => {
          const path = sanitizeWorkspacePath(await allowedWorkspaceFolder(companyId, row.cwd));
          const name = sanitizeWorkspaceName(row.name, path);
          return {
            id: row.id,
            projectId: row.projectId,
            name,
            path,
            repoUrl: row.repoUrl,
            repoRef: row.repoRef,
            defaultRef: row.defaultRef,
            isPrimary: row.isPrimary,
            createdAt: row.createdAt.toISOString(),
            updatedAt: row.updatedAt.toISOString(),
          };
        }));
      },
      async getPrimaryWorkspace(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        const project = await projects.getById(params.projectId);
        if (!inCompany(project, companyId)) return null;
        const row = project.primaryWorkspace;
        const path = sanitizeWorkspacePath(
          await allowedWorkspaceFolder(companyId, project.codebase.effectiveLocalFolder),
        );
        const name = sanitizeWorkspaceName(row?.name ?? project.name, path);
        return {
          id: row?.id ?? `${project.id}:managed`,
          projectId: project.id,
          name,
          path,
          repoUrl: row?.repoUrl ?? project.codebase.repoUrl,
          repoRef: row?.repoRef ?? project.codebase.repoRef,
          defaultRef: row?.defaultRef ?? project.codebase.defaultRef,
          isPrimary: true,
          createdAt: (row?.createdAt ?? project.createdAt).toISOString(),
          updatedAt: (row?.updatedAt ?? project.updatedAt).toISOString(),
        };
      },

      async getWorkspaceForIssue(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        const issue = await issues.getById(params.issueId);
        if (!inCompany(issue, companyId)) return null;
        const projectId = (issue as Record<string, unknown>).projectId as string | null;
        if (!projectId) return null;
        const project = await projects.getById(projectId);
        if (!inCompany(project, companyId)) return null;
        const row = project.primaryWorkspace;
        const path = sanitizeWorkspacePath(
          await allowedWorkspaceFolder(companyId, project.codebase.effectiveLocalFolder),
        );
        const name = sanitizeWorkspaceName(row?.name ?? project.name, path);
        return {
          id: row?.id ?? `${project.id}:managed`,
          projectId: project.id,
          name,
          path,
          repoUrl: row?.repoUrl ?? project.codebase.repoUrl,
          repoRef: row?.repoRef ?? project.codebase.repoRef,
          defaultRef: row?.defaultRef ?? project.codebase.defaultRef,
          isPrimary: true,
          createdAt: (row?.createdAt ?? project.createdAt).toISOString(),
          updatedAt: (row?.updatedAt ?? project.updatedAt).toISOString(),
        };
      },
      async getManaged(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        return resolveManagedProject({
          companyId,
          pluginId,
          pluginKey,
          projectKey: params.projectKey,
          createIfMissing: false,
        });
      },
      async reconcileManaged(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        return resolveManagedProject({
          companyId,
          pluginId,
          pluginKey,
          projectKey: params.projectKey,
        });
      },
      async resetManaged(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        return resolveManagedProject({
          companyId,
          pluginId,
          pluginKey,
          projectKey: params.projectKey,
          reset: true,
        });
      },
    },

    executionWorkspaces: {
      async get(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        const workspace = await executionWorkspaces.getById(params.workspaceId);
        if (inCompany(workspace, companyId)) {
          return await toPluginExecutionWorkspaceMetadata(workspace);
        }
        return null;
      },
    },

    routines: {
      async managedGet(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        return managedRoutines.get(params.routineKey, companyId);
      },
      async managedReconcile(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        return managedRoutines.reconcile(params.routineKey, companyId, {
          assigneeAgentId: params.assigneeAgentId,
          projectId: params.projectId,
        });
      },
      async managedReset(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        return managedRoutines.reset(params.routineKey, companyId, {
          assigneeAgentId: params.assigneeAgentId,
          projectId: params.projectId,
        });
      },
      async managedUpdate(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        return managedRoutines.update(params.routineKey, companyId, {
          status: params.status,
        });
      },
      async managedRun(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        return managedRoutines.run(params.routineKey, companyId, {
          assigneeAgentId: params.assigneeAgentId,
          projectId: params.projectId,
        });
      },
    },

    skills: {
      async managedGet(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        return managedSkills.get(params.skillKey, companyId);
      },
      async managedReconcile(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        return managedSkills.reconcile(params.skillKey, companyId);
      },
      async managedReset(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        return managedSkills.reset(params.skillKey, companyId);
      },
    },

    issues: {
      async list(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        assertReadableOriginFilter(params.originKind);
        // Push the non-member visibility predicate into the list query so private
        // issues are filtered at the SQL layer before they can reach a plugin.
        const readCondition = await issueReadSqlCondition(db, pluginIssuePrivacyActor);
        const limit = parseWindowValue(params.limit);
        const queried = (await issues.list(companyId, {
          ...(params as any),
          readCondition,
          limit: limit === 0 ? 1 : limit ?? undefined,
          offset: parseWindowValue(params.offset) ?? 0,
        })) as Issue[];
        return limit === 0 ? [] : queried;
      },
      async get(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        const issue = await issues.getById(params.issueId);
        if (!inCompany(issue, companyId)) return null;
        if (!(await pluginCanReadIssue(issue))) return null;
        return issue as Issue;
      },
      async create(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        assertPluginIssueFields("issues.create", params, PLUGIN_ISSUE_CREATE_FIELDS);
        await requirePluginIssueActor(companyId, params);
        const { actorAgentId, actorUserId, actorRunId, originKind, surfaceVisibility, ...issueInput } = params;
        // A plugin is not a board user, also when it names one as the actor.
        assertTaskAdapterOverridesAllowed((issueInput as { assigneeAdapterOverrides?: unknown }).assigneeAdapterOverrides);
        const normalizedOriginKind = normalizePluginOriginKind(
          surfaceVisibility === "plugin_operation" && !originKind
            ? pluginOperationIssueOriginKind(pluginKey)
            : originKind,
        );
        if (issueInput.parentId) await requirePluginReadableIssue(issueInput.parentId, companyId);
        const sourceRunId = params.originRunId ?? actorRunId;
        if (sourceRunId) {
          const [sourceRun] = await db.select().from(heartbeatRuns)
            .where(and(eq(heartbeatRuns.id, sourceRunId), eq(heartbeatRuns.companyId, companyId)));
          if (!sourceRun) throw new Error("Origin run not found");
          if (sourceRun.scopeKind !== "company") {
            if (!sourceRun.issueId) throw new Error("Origin run not found");
            await requirePluginReadableIssue(sourceRun.issueId, companyId);
          }
        }
        const issue = (await issues.create(companyId, {
          ...(issueInput as any),
          originKind: normalizedOriginKind,
          originId: params.originId ?? null,
          originRunId: params.originRunId ?? actorRunId ?? null,
          createdByAgentId: actorAgentId ?? null,
          createdByUserId: actorUserId ?? null,
          actorResponsibleUserId: actorUserId ?? null,
          trustExplicitResponsibleUserId: true,
        })) as Issue;
        await logPluginActivity({
          companyId,
          action: "issue.created",
          entityType: "issue",
          entityId: issue.id,
          actor: { actorAgentId, actorUserId, actorRunId },
          details: {
            title: issue.title,
            identifier: issue.identifier,
            originKind: normalizedOriginKind,
            originId: issue.originId,
            billingCode: issue.billingCode,
            blockedByIssueIds: params.blockedByIssueIds ?? [],
          },
        });
        return issue;
      },
      async update(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        const existing = requireInCompany("Issue", await issues.getById(params.issueId), companyId);
        await requirePluginReadableIssue(params.issueId, companyId);
        const patch = { ...(params.patch as Record<string, unknown>) };
        assertPluginIssueFields("issues.update", patch, PLUGIN_ISSUE_PATCH_FIELDS);
        await requirePluginIssueActor(companyId, patch);
        const actorAgentId = typeof patch.actorAgentId === "string" ? patch.actorAgentId : null;
        const actorUserId = typeof patch.actorUserId === "string" ? patch.actorUserId : null;
        const actorRunId = typeof patch.actorRunId === "string" ? patch.actorRunId : null;
        delete patch.actorAgentId;
        delete patch.actorUserId;
        delete patch.actorRunId;
        // The patch field list refuses this field today. This check stays in case the list gets it.
        assertTaskAdapterOverridesAllowed(patch.assigneeAdapterOverrides);
        if (patch.originKind !== undefined) {
          patch.originKind = normalizePluginOriginKind(patch.originKind);
        }
        const updated = (await issues.update(params.issueId, {
          ...(patch as any),
          actorAgentId,
          actorUserId,
        })) as Issue;
        await logPluginActivity({
          companyId,
          action: "issue.updated",
          entityType: "issue",
          entityId: updated.id,
          actor: { actorAgentId, actorUserId, actorRunId },
          details: {
            identifier: updated.identifier,
            patch,
            _previous: {
              status: existing.status,
              assigneeAgentId: existing.assigneeAgentId,
              assigneeUserId: existing.assigneeUserId,
            },
          },
        });
        return updated;
      },
      async getRelations(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        // Private root -> indistinguishable from missing; readable root ->
        // still redact any edge that points at an issue the plugin cannot read.
        await requirePluginReadableIssue(params.issueId, companyId);
        return await pluginRedactRelationSummary(
          companyId,
          await issues.getRelationSummaries(params.issueId),
        );
      },
      async setBlockedBy(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        // The echoed relation summary can name a private blocker target, so
        // redact unreadable edges before returning it to a non-member plugin.
        return pluginRedactRelationSummary(companyId, await setBlockedByWithActivity({
          companyId,
          issueId: params.issueId,
          blockedByIssueIds: params.blockedByIssueIds,
          mutation: "set",
          actorAgentId: params.actorAgentId,
          actorUserId: params.actorUserId,
          actorRunId: params.actorRunId,
        }));
      },
      async addBlockers(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        requireInCompany("Issue", await issues.getById(params.issueId), companyId);
        const previous = await issues.getRelationSummaries(params.issueId);
        const nextBlockedByIssueIds = [
          ...new Set([
            ...previous.blockedBy.map((relation) => relation.id),
            ...params.blockerIssueIds,
          ]),
        ];
        return pluginRedactRelationSummary(companyId, await setBlockedByWithActivity({
          companyId,
          issueId: params.issueId,
          blockedByIssueIds: nextBlockedByIssueIds,
          mutation: "add",
          actorAgentId: params.actorAgentId,
          actorUserId: params.actorUserId,
          actorRunId: params.actorRunId,
        }));
      },
      async removeBlockers(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        requireInCompany("Issue", await issues.getById(params.issueId), companyId);
        const previous = await issues.getRelationSummaries(params.issueId);
        const removals = new Set(params.blockerIssueIds);
        const nextBlockedByIssueIds = previous.blockedBy
          .map((relation) => relation.id)
          .filter((issueId) => !removals.has(issueId));
        return pluginRedactRelationSummary(companyId, await setBlockedByWithActivity({
          companyId,
          issueId: params.issueId,
          blockedByIssueIds: nextBlockedByIssueIds,
          mutation: "remove",
          actorAgentId: params.actorAgentId,
          actorUserId: params.actorUserId,
          actorRunId: params.actorRunId,
        }));
      },
      async assertCheckoutOwner(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        requireInCompany("Issue", await issues.getById(params.issueId), companyId);
        await requirePluginActorAgent(companyId, params.actorAgentId, "actorAgentId");
        const ownership = await issues.assertCheckoutOwner(
          params.issueId,
          params.actorAgentId,
          params.actorRunId,
        );
        if (ownership.adoptedFromRunId) {
          await logPluginActivity({
            companyId,
            action: "issue.checkout_lock_adopted",
            entityType: "issue",
            entityId: params.issueId,
            actor: {
              actorAgentId: params.actorAgentId,
              actorRunId: params.actorRunId,
            },
            details: {
              previousCheckoutRunId: ownership.adoptedFromRunId,
              checkoutRunId: params.actorRunId,
              reason: "stale_checkout_run",
            },
          });
        }
        return {
          issueId: ownership.id,
          status: ownership.status as Issue["status"],
          assigneeAgentId: ownership.assigneeAgentId,
          checkoutRunId: ownership.checkoutRunId,
          adoptedFromRunId: ownership.adoptedFromRunId,
        };
      },
      async listWakeupRequests(params) {
        // Company scoping: identical to getSubtree — companyId is mandatory,
        // the host only returns rows whose agent_wakeup_requests.company_id
        // equals it (instance-scoped plugins must call once per company).
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        const issueIds = Array.isArray(params.issueIds)
          ? [...new Set(params.issueIds.filter((id): id is string => typeof id === "string" && id.length > 0))]
          : null;
        if (!issueIds) throw new Error("issueIds must be an array");
        if (issueIds.length > WAKEUP_REQUESTS_MAX_ISSUE_IDS) {
          throw new Error(`issueIds exceeds limit of ${WAKEUP_REQUESTS_MAX_ISSUE_IDS}`);
        }
        if (issueIds.length === 0) return [];
        let since: Date | null = null;
        if (params.since !== undefined && params.since !== null) {
          since = new Date(params.since);
          if (Number.isNaN(since.getTime())) throw new Error("since must be an ISO timestamp");
        }
        const statuses = Array.isArray(params.statuses)
          ? params.statuses.filter((s): s is string => typeof s === "string").slice(0, 32)
          : since ? null : [...WAKEUP_REQUESTS_DEFAULT_STATUSES];
        if (statuses && statuses.length === 0) return [];
        const requested = typeof params.limit === "number" && Number.isFinite(params.limit)
          ? Math.floor(params.limit) : WAKEUP_REQUESTS_MAX_ROWS;
        const limit = Math.min(Math.max(1, requested), WAKEUP_REQUESTS_MAX_ROWS);
        const issueIdExpr = sql<string>`${agentWakeupRequests.payload} ->> 'issueId'`;
        // Allow-listed columns only: payload/context snapshot, idempotency
        // key, requester ids and error text are never selected.
        const rows = await db
          .select({
            id: agentWakeupRequests.id,
            issueId: issueIdExpr,
            agentId: agentWakeupRequests.agentId,
            status: agentWakeupRequests.status,
            reason: agentWakeupRequests.reason,
            source: agentWakeupRequests.source,
            requestedAt: agentWakeupRequests.requestedAt,
          })
          .from(agentWakeupRequests)
          .where(and(
            eq(agentWakeupRequests.companyId, companyId),
            inArray(issueIdExpr, issueIds),
            statuses ? inArray(agentWakeupRequests.status, statuses) : undefined,
            since ? gte(agentWakeupRequests.requestedAt, since) : undefined,
          ))
          .orderBy(desc(agentWakeupRequests.requestedAt))
          .limit(limit);
        return rows.map((row) => ({
          id: row.id,
          issueId: row.issueId,
          agentId: row.agentId,
          status: row.status,
          reason: row.reason ?? null,
          source: row.source,
          requestedAt: row.requestedAt instanceof Date ? row.requestedAt.toISOString() : String(row.requestedAt),
        }));
      },
      async getSubtree(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        // A private root is invisible to a non-member plugin: report not-found
        // rather than leak its existence or any descendant metadata.
        const rootIssue = await requirePluginReadableIssue(params.issueId, companyId);
        const includeRoot = params.includeRoot !== false;
        const subtreeIssueIds = await collectIssueSubtreeIds(companyId, rootIssue.id);
        const candidateIssueIds = includeRoot
          ? subtreeIssueIds
          : subtreeIssueIds.filter((issueId) => issueId !== rootIssue.id);
        const issueRows = candidateIssueIds.length > 0
          ? await db
            .select()
            .from(issuesTable)
            .where(and(eq(issuesTable.companyId, companyId), inArray(issuesTable.id, candidateIssueIds)))
          : [];
        // Filter private descendants BEFORE fetching any relations, documents,
        // runs, or assignees so private issue rows and their metadata never
        // enter the result. The root has already cleared the readability gate.
        const readableSubtreeIds = await pluginReadableIssueIds(issueRows);
        readableSubtreeIds.add(rootIssue.id);
        const issueIds = candidateIssueIds.filter((issueId) => readableSubtreeIds.has(issueId));
        const issuesById = new Map(
          issueRows
            .filter((issue) => readableSubtreeIds.has(issue.id))
            .map((issue) => [issue.id, issue as Issue]),
        );
        const outputIssues = issueIds
          .map((issueId) => issuesById.get(issueId))
          .filter((issue): issue is Issue => Boolean(issue));

        const assigneeAgentIds = [
          ...new Set(outputIssues.map((issue) => issue.assigneeAgentId).filter((id): id is string => Boolean(id))),
        ];

        const [relationPairs, documentPairs, activeRunRows, assigneeRows] = await Promise.all([
          params.includeRelations
            ? Promise.all(issueIds.map(async (issueId) => [
              issueId,
              await pluginRedactRelationSummary(companyId, await issues.getRelationSummaries(issueId)),
            ] as const))
            : Promise.resolve(null),
          params.includeDocuments
            ? Promise.all(
              issueIds.map(async (issueId) => {
                const docs = await documents.listIssueDocuments(issueId);
                const summaries: IssueDocumentSummary[] = docs.map((document) => {
                  const { body: _body, ...summary } = document as typeof document & { body?: string };
                  return { ...summary, format: "markdown" as const };
                });
                return [
                  issueId,
                  summaries,
                ] as const;
              }),
            )
            : Promise.resolve(null),
          params.includeActiveRuns
            ? getIssueRunSummaries(companyId, issueIds, { activeOnly: true })
            : Promise.resolve(null),
          params.includeAssignees && assigneeAgentIds.length > 0
            ? db
              .select({
                id: agentsTable.id,
                name: agentsTable.name,
                role: agentsTable.role,
                title: agentsTable.title,
                status: agentsTable.status,
              })
              .from(agentsTable)
              .where(and(eq(agentsTable.companyId, companyId), inArray(agentsTable.id, assigneeAgentIds)))
            : Promise.resolve(params.includeAssignees ? [] : null),
        ]);

        const activeRuns = activeRunRows
          ? Object.fromEntries(issueIds.map((issueId) => [
            issueId,
            activeRunRows.filter((run) => run.issueId === issueId),
          ]))
          : undefined;

        return {
          rootIssueId: rootIssue.id,
          companyId,
          issueIds,
          issues: outputIssues,
          ...(relationPairs ? { relations: Object.fromEntries(relationPairs) } : {}),
          ...(documentPairs ? { documents: Object.fromEntries(documentPairs) } : {}),
          ...(activeRuns ? { activeRuns } : {}),
          ...(assigneeRows
            ? {
                assignees: Object.fromEntries(assigneeRows.map((agent) => [
                  agent.id,
                  { ...agent, status: agent.status as Agent["status"] } as PluginIssueAssigneeSummary,
                ])),
              }
            : {}),
        };
      },
      async requestWakeup(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        await requirePluginIssueActor(companyId, params);
        const issue = requireInCompany("Issue", await issues.getById(params.issueId), companyId);
        if (!issue.assigneeAgentId) {
          throw new Error("Issue has no assigned agent to wake");
        }
        if (["backlog", "done", "cancelled"].includes(issue.status)) {
          throw new Error(`Issue is not wakeable in status: ${issue.status}`);
        }
        const relations = await issues.getRelationSummaries(issue.id);
        const unresolvedBlockers = relations.blockedBy.filter((blocker) => blocker.status !== "done");
        if (unresolvedBlockers.length > 0) {
          throw new Error("Issue is blocked by unresolved blockers");
        }
        const budgetBlock = await budgets.getInvocationBlock(companyId, issue.assigneeAgentId, {
          issueId: issue.id,
          projectId: issue.projectId,
        });
        if (budgetBlock) {
          throw new Error(budgetBlock.reason);
        }
        const contextSource = params.contextSource ?? "plugin.issue.requestWakeup";
        const run = await heartbeat.wakeup(issue.assigneeAgentId, {
          source: "assignment",
          triggerDetail: "system",
          reason: params.reason ?? "plugin_issue_wakeup_requested",
          payload: {
            issueId: issue.id,
            mutation: "plugin_wakeup",
            pluginId,
            pluginKey,
            contextSource,
          },
          idempotencyKey: params.idempotencyKey ?? null,
          requestedByActorType: "system",
          requestedByActorId: pluginId,
          contextSnapshot: {
            issueId: issue.id,
            taskId: issue.id,
            wakeReason: params.reason ?? "plugin_issue_wakeup_requested",
            source: contextSource,
            pluginId,
            pluginKey,
          },
        });
        await logPluginActivity({
          companyId,
          action: "issue.assignment_wakeup_requested",
          entityType: "issue",
          entityId: issue.id,
          actor: {
            actorAgentId: params.actorAgentId,
            actorUserId: params.actorUserId,
            actorRunId: params.actorRunId,
          },
          details: {
            identifier: issue.identifier,
            assigneeAgentId: issue.assigneeAgentId,
            runId: run?.id ?? null,
            reason: params.reason ?? "plugin_issue_wakeup_requested",
            contextSource,
          },
        });
        return { queued: Boolean(run), runId: run?.id ?? null };
      },
      async requestWakeups(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        await requirePluginIssueActor(companyId, params);
        const results = [];
        for (const issueId of [...new Set(params.issueIds)]) {
          const issue = requireInCompany("Issue", await issues.getById(issueId), companyId);
          if (!issue.assigneeAgentId) {
            throw new Error("Issue has no assigned agent to wake");
          }
          if (["backlog", "done", "cancelled"].includes(issue.status)) {
            throw new Error(`Issue is not wakeable in status: ${issue.status}`);
          }
          const relations = await issues.getRelationSummaries(issue.id);
          const unresolvedBlockers = relations.blockedBy.filter((blocker) => blocker.status !== "done");
          if (unresolvedBlockers.length > 0) {
            throw new Error("Issue is blocked by unresolved blockers");
          }
          const budgetBlock = await budgets.getInvocationBlock(companyId, issue.assigneeAgentId, {
            issueId: issue.id,
            projectId: issue.projectId,
          });
          if (budgetBlock) {
            throw new Error(budgetBlock.reason);
          }
          const contextSource = params.contextSource ?? "plugin.issue.requestWakeups";
          const run = await heartbeat.wakeup(issue.assigneeAgentId, {
            source: "assignment",
            triggerDetail: "system",
            reason: params.reason ?? "plugin_issue_wakeup_requested",
            payload: {
              issueId: issue.id,
              mutation: "plugin_wakeup",
              pluginId,
              pluginKey,
              contextSource,
            },
            idempotencyKey: params.idempotencyKeyPrefix ? `${params.idempotencyKeyPrefix}:${issue.id}` : null,
            requestedByActorType: "system",
            requestedByActorId: pluginId,
            contextSnapshot: {
              issueId: issue.id,
              taskId: issue.id,
              wakeReason: params.reason ?? "plugin_issue_wakeup_requested",
              source: contextSource,
              pluginId,
              pluginKey,
            },
          });
          await logPluginActivity({
            companyId,
            action: "issue.assignment_wakeup_requested",
            entityType: "issue",
            entityId: issue.id,
            actor: {
              actorAgentId: params.actorAgentId,
              actorUserId: params.actorUserId,
              actorRunId: params.actorRunId,
            },
            details: {
              identifier: issue.identifier,
              assigneeAgentId: issue.assigneeAgentId,
              runId: run?.id ?? null,
              reason: params.reason ?? "plugin_issue_wakeup_requested",
              contextSource,
            },
          });
          results.push({ issueId: issue.id, queued: Boolean(run), runId: run?.id ?? null });
        }
        return results;
      },
      async getOrchestrationSummary(params): Promise<PluginIssueOrchestrationSummary> {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        // A private root is invisible to a non-member plugin: report not-found
        // rather than leak its existence or any subtree relationship metadata.
        const rootIssue = await requirePluginReadableIssue(params.issueId, companyId);
        const rawSubtreeIssueIds = params.includeSubtree
          ? await collectIssueSubtreeIds(companyId, rootIssue.id)
          : [rootIssue.id];
        // Drop any private descendant the plugin may not read so its relations,
        // approvals, runs, costs, and budget blocks never enter the summary.
        const readableSubtreeIds = await pluginReadableIssueIdsByIds(companyId, rawSubtreeIssueIds);
        readableSubtreeIds.add(rootIssue.id);
        const subtreeIssueIds = rawSubtreeIssueIds.filter((id) => readableSubtreeIds.has(id));
        // Blocker edges can point at private issues outside the readable subtree
        // (e.g. a public task blocked by a private one). Their title/status/
        // assignee are relationship metadata a non-member must not see, so
        // pluginRedactRelationSummary drops any edge whose target is unreadable,
        // recursing into nested terminal blockers.
        const relationPairs = await Promise.all(
          subtreeIssueIds.map(async (issueId) => [
            issueId,
            await pluginRedactRelationSummary(companyId, await issues.getRelationSummaries(issueId)),
          ] as const),
        );
        const approvalRows = (
          await Promise.all(
            subtreeIssueIds.map(async (issueId) => {
              const rows = await issueApprovals.listApprovalsForIssue(issueId);
              return rows.map((approval) => ({
                issueId,
                id: approval.id,
                type: approval.type,
                status: approval.status,
                requestedByAgentId: approval.requestedByAgentId,
                requestedByUserId: approval.requestedByUserId,
                decidedByUserId: approval.decidedByUserId,
                decidedAt: approval.decidedAt?.toISOString() ?? null,
                createdAt: approval.createdAt.toISOString(),
              }));
            }),
          )
        ).flat();
        const [runs, costsSummary, openBudgetIncidents] = await Promise.all([
          getIssueRunSummaries(companyId, subtreeIssueIds),
          getIssueCostSummary(companyId, subtreeIssueIds, params.billingCode ?? rootIssue.billingCode ?? null),
          getOpenBudgetIncidents(companyId),
        ]);
        const issueRows = await db
          .select({
            id: issuesTable.id,
            assigneeAgentId: issuesTable.assigneeAgentId,
            projectId: issuesTable.projectId,
          })
          .from(issuesTable)
          .where(and(eq(issuesTable.companyId, companyId), inArray(issuesTable.id, subtreeIssueIds)));
        const invocationBlocks = (
          await Promise.all(
            issueRows
              .filter((issueRow) => issueRow.assigneeAgentId)
              .map(async (issueRow) => {
                const block = await budgets.getInvocationBlock(companyId, issueRow.assigneeAgentId!, {
                  issueId: issueRow.id,
                  projectId: issueRow.projectId,
                });
                return block
                  ? {
                    issueId: issueRow.id,
                    agentId: issueRow.assigneeAgentId!,
                    scopeType: block.scopeType,
                    scopeId: block.scopeId,
                    scopeName: block.scopeName,
                    reason: block.reason,
                  }
                  : null;
              }),
          )
        ).filter((block): block is NonNullable<typeof block> => block !== null);
        return {
          issueId: rootIssue.id,
          companyId,
          subtreeIssueIds,
          relations: Object.fromEntries(relationPairs),
          approvals: approvalRows,
          runs,
          costs: costsSummary,
          openBudgetIncidents,
          invocationBlocks,
        };
      },
      async listComments(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        const issue = await issues.getById(params.issueId);
        if (!inCompany(issue, companyId)) return [];
        // Comment visibility follows the ACL of the issue they were posted on.
        if (!(await pluginCanReadIssue(issue))) return [];
        return (await issues.listComments(params.issueId)) as IssueComment[];
      },
      async listAttachments(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        const attachmentIssue = await issues.getById(params.issueId);
        if (!inCompany(attachmentIssue, companyId)) return [];
        // Private issues are invisible to a plugin that is not a member.
        if (!attachmentIssue || !(await pluginCanReadIssue(attachmentIssue))) return [];
        // Narrow the host row to the plugin-facing projection:
        // raw storage addressing (provider, objectKey, sha256) and creator identity
        // are deliberately withheld so a worker cannot reach the blob store directly
        // or infer authorship — asset bytes go through artifacts.fetch(assetId).
        const rows = await issues.listAttachments(params.issueId, companyId);
        return rows.map((row) => ({
          id: row.id,
          companyId: row.companyId,
          issueId: row.issueId,
          issueCommentId: row.issueCommentId,
          assetId: row.assetId,
          contentType: row.contentType,
          byteSize: row.byteSize,
          originalFilename: row.originalFilename,
          createdAt: row.createdAt,
        })) as PluginIssueAttachment[];
      },
      async createComment(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        // Resolve target by identifier (e.g. an issue's public id) when no issueId is supplied.
        // requireInCompany keeps the tenant reach-check: an identifier that resolves
        // to a foreign company throws "Issue not found".
        const issue = params.identifier && !params.issueId
          ? requireInCompany("Issue", await issues.getByIdentifier(params.identifier), companyId)
          : requireInCompany("Issue", await issues.getById(params.issueId), companyId);
        const isClosed = issue.status === "done" || issue.status === "cancelled";
        // Secure default: on the relay/wake path, never land silently on a closed
        // issue unless the caller explicitly opts out (refuseClosed === false).
        const refuseClosed = params.refuseClosed ?? params.wakeAssignee === true;
        if (refuseClosed && isClosed) {
          throw new Error(`Issue is closed (status: ${issue.status})`);
        }
        // SECURITY-CRITICAL: a worker-supplied author is untrusted. Governance
        // leans on comment authorship (send-it-back-to-me, approvals, audit), so
        // the host binds both ids before anything is written.
        await requirePluginActorUser(companyId, params.actorUserId);
        await requirePluginActorAgent(companyId, params.authorAgentId, "authorAgentId");
        // Bind any standalone assets created via artifacts.create onto this
        // comment. The preflight runs BEFORE the comment row exists, so a
        // conflicting attachmentIds list fails createComment explicitly and
        // leaves no comment behind; the bind itself re-checks in-transaction
        // after addComment. Binding is idempotent for the same comment and
        // conflict-aware: an asset already bound to a different comment/issue
        // fails the call explicitly instead of silently dropping the
        // attachment.
        const attachmentIds = Array.isArray(params.attachmentIds)
          ? params.attachmentIds.filter((id): id is string => typeof id === "string" && id.length > 0)
          : [];
        if (attachmentIds.length > 0) {
          await issues.validateAssetsBindableToIssue({
            issueId: issue.id,
            assetIds: attachmentIds,
          });
        }
        const comment = (await issues.addComment(
          issue.id,
          params.body,
          { agentId: params.actorUserId ? undefined : params.authorAgentId, userId: params.actorUserId },
        )) as IssueComment;
        if (attachmentIds.length > 0) {
          const bound = await issues.attachAssetsToComment({
            issueId: issue.id,
            issueCommentId: comment.id,
            assetIds: attachmentIds,
          });
          for (const row of bound) {
            await logPluginActivity({
              companyId,
              action: "issue.attachment_bound",
              entityType: "issue",
              entityId: issue.id,
              actor: { actorAgentId: params.actorUserId ? null : params.authorAgentId ?? null, actorUserId: params.actorUserId ?? null },
              details: attachmentBoundActivityDetails(row),
            });
          }
        }
        await logPluginActivity({
          companyId,
          action: "issue.comment.created",
          entityType: "issue",
          entityId: issue.id,
          actor: { actorAgentId: params.actorUserId ? null : params.authorAgentId ?? null, actorUserId: params.actorUserId ?? null },
          details: {
            identifier: issue.identifier,
            commentId: comment.id,
            bodySnippet: comment.body.slice(0, 120),
            resolvedByIdentifier: Boolean(params.identifier && !params.issueId),
            wakeAssignee: params.wakeAssignee === true,
            attachmentCount: attachmentIds.length,
          },
        });

        // Human-attributed comments participate in the same "wake the
        // assignee" behavior a board user's comment gets in the web app
        // (routes/issues.ts's addComment route) — a plugin's own
        // agent-attributed comments never do this. Deliberately narrower
        // than the HTTP route: no reopen/resume/interrupt/scheduled-retry
        // handling here, just the core wake. An assignee-less or
        // closed-status issue is a silent no-op, matching the route's own
        // guard.
        //
        // The guard re-fetches the issue instead of trusting the pre-insert
        // `issue` snapshot: a concurrent close/unassign/reassign landing
        // between the initial fetch and here would otherwise wake the wrong
        // (or no-longer-relevant) agent off stale state.
        //
        // The comment is already committed above, so this best-effort wake
        // must never change that outcome: a failed re-fetch is logged and
        // falls back to the in-hand snapshot rather than rejecting
        // createComment — a rejection would surface to the caller as a failed
        // write and invite a retry that inserts a duplicate comment.
        if (params.actorUserId) {
          const postCommentIssue = (await issues.getById(issue.id).catch((err) => {
            logger.warn(
              { err, issueId: issue.id, commentId: comment.id },
              "failed to re-fetch issue for plugin-relayed human comment wake; falling back to pre-insert snapshot",
            );
            return null;
          })) ?? issue;
          if (
            postCommentIssue.assigneeAgentId
            && postCommentIssue.status !== "done"
            && postCommentIssue.status !== "cancelled"
          ) {
            await heartbeat.wakeup(postCommentIssue.assigneeAgentId, {
              source: "automation",
              triggerDetail: "system",
              reason: "issue_commented",
              payload: {
                issueId: issue.id,
                commentId: comment.id,
                mutation: "comment",
              },
              requestedByActorType: "user",
              requestedByActorId: params.actorUserId,
              contextSnapshot: {
                issueId: issue.id,
                taskId: issue.id,
                sourceCommentId: comment.id,
                wakeReason: "issue_commented",
                source: `plugin:${pluginKey}`,
              },
            }).catch((err) => logger.warn({
              err,
              issueId: issue.id,
              commentId: comment.id,
              agentId: postCommentIssue.assigneeAgentId,
            }, "failed to wake assignee on plugin-relayed human comment"));
          }
        }

        if (params.wakeAssignee && !isClosed) {
          // Assignee-only wake. Body @-mentions are deliberately NOT honored as a
          // wake primitive here: createComment bodies on the relay path are
          // untrusted operator/Telegram text, and mention-driven wake would let
          // inbound content fan out heartbeat runs to arbitrary same-company agents
          // (indirect prompt-injection / DoS). Capped, rate-limited mention-wake is
          // tracked as a follow-up.
          const authorAgentId = params.authorAgentId ?? null;
          const assigneeId = issue.assigneeAgentId;
          const selfComment = Boolean(authorAgentId && authorAgentId === assigneeId);
          // Throttle wakes per (plugin, company, assignee). A relay storm still
          // lands every comment, but only the first `maxWakes`/window enqueue a
          // heartbeat — the rest are dropped so untrusted inbound volume cannot
          // spam the assignee's runs or burn budget.
          const wakeAllowed =
            assigneeId && !selfComment
              ? wakeRateLimiter.consume({ pluginId, companyId, agentId: assigneeId }).allowed
              : true;
          if (assigneeId && !selfComment && !wakeAllowed) {
            logger.warn(
              { issueId: issue.id, agentId: assigneeId, companyId, pluginId, pluginKey },
              "plugin createComment: assignee wake rate-limited; comment landed but wakeup skipped",
            );
          }
          if (assigneeId && !selfComment && wakeAllowed) {
            await heartbeat
              .wakeup(assigneeId, {
                source: "automation",
                triggerDetail: "system",
                reason: "issue_commented",
                payload: { issueId: issue.id, commentId: comment.id, mutation: "comment", pluginId, pluginKey },
                requestedByActorType: "system",
                requestedByActorId: pluginId,
                contextSnapshot: {
                  issueId: issue.id,
                  taskId: issue.id,
                  commentId: comment.id,
                  wakeCommentId: comment.id,
                  source: "plugin.issue.comment",
                  wakeReason: "issue_commented",
                  pluginId,
                  pluginKey,
                },
              })
              .catch((err) =>
                logger.warn({ err, issueId: issue.id, agentId: assigneeId }, "plugin createComment: failed to wake assignee"),
              );
          }
        }
        return comment;
      },
      async createInteraction(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        const issue = requireInCompany("Issue", await issues.getById(params.issueId), companyId);
        await requirePluginActorAgent(companyId, params.authorAgentId, "authorAgentId");
        const interaction = await issueThreadInteractionService(db).create(issue, params.interaction as CreateIssueThreadInteraction, {
          agentId: params.authorAgentId ?? null,
        });
        await logPluginActivity({
          companyId,
          action: "issue.thread_interaction_created",
          entityType: "issue",
          entityId: issue.id,
          actor: { actorAgentId: params.authorAgentId ?? null },
          details: {
            identifier: issue.identifier,
            interactionId: interaction.id,
            interactionKind: interaction.kind,
            interactionStatus: interaction.status,
            continuationPolicy: interaction.continuationPolicy,
          },
        });
        return interaction as any;
      },
      async listInteractions(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        const issue = await issues.getById(params.issueId);
        if (!inCompany(issue, companyId)) return [];
        // Interaction payloads follow the ACL of the issue they belong to; a
        // private issue yields no interactions to a non-member plugin.
        if (!(await pluginCanReadIssue(issue))) return [];
        return (await interactions.listForIssue(params.issueId)) as any;
      },
      async respondInteraction(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        const issue = requireInCompany("Issue", await issues.getById(params.issueId), companyId);
        // Resolving an interaction is a board-user action (the web app's
        // interaction-resolve routes are board-only). The host re-verifies the
        // paired user is an active human member at apply time and never trusts
        // the plugin-supplied identity — matching the createComment bar.
        if (!params.actorUserId) {
          throw new Error("actorUserId is required to respond to an interaction on behalf of a board user");
        }
        await requireActiveHumanMember(companyId, params.actorUserId);

        const current = await interactions.getById(params.interactionId);
        if (!current || current.issueId !== issue.id || current.companyId !== companyId) {
          throw new Error(`Interaction "${params.interactionId}" not found for this issue`);
        }
        // Idempotent replay: an already-resolved interaction converges without
        // re-applying, so a duplicate button tap from chat is a safe no-op.
        if (current.status !== "pending") {
          return { interaction: current as any, applied: false };
        }

        const actor = { userId: params.actorUserId };
        let resolved: typeof current;
        let continuationTarget = {
          id: issue.id,
          assigneeAgentId: issue.assigneeAgentId,
          status: issue.status,
        };
        if (params.action === "accept") {
          const result = await interactions.acceptInteraction(
            {
              id: issue.id,
              companyId,
              projectId: issue.projectId ?? null,
              goalId: issue.goalId ?? null,
              status: issue.status,
            },
            params.interactionId,
            {},
            actor,
          );
          resolved = result.interaction as typeof current;
          if (result.continuationIssue) {
            continuationTarget = {
              id: result.continuationIssue.id,
              assigneeAgentId: result.continuationIssue.assigneeAgentId,
              status: result.continuationIssue.status,
            };
          }
        } else {
          resolved = (await interactions.rejectInteraction(
            { id: issue.id, companyId, status: issue.status },
            params.interactionId,
            { reason: params.reason ?? undefined },
            actor,
          )) as typeof current;
        }

        await logPluginActivity({
          companyId,
          action: params.action === "accept"
            ? "issue.thread_interaction_accepted"
            : "issue.thread_interaction_rejected",
          entityType: "issue",
          entityId: issue.id,
          actor: { actorUserId: params.actorUserId },
          details: {
            identifier: issue.identifier,
            interactionId: resolved.id,
            interactionKind: resolved.kind,
            interactionStatus: resolved.status,
          },
        });

        queuePluginInteractionContinuationWakeup({
          issue: continuationTarget,
          interaction: resolved,
          actorUserId: params.actorUserId,
          source: `plugin:${pluginKey}:interaction.${params.action}`,
        });

        return { interaction: resolved as any, applied: true };
      },
      // SECURITY-CRITICAL: retire (expire) a single pending interaction the plugin
      // is relaying an operator reply to. Least-privilege authorization:
      //  - gated by the default-deny `issue.interactions.resolve` capability
      //    (granted only to the messenger manifest),
      //  - `requireInCompany` binds the target issue to the plugin's own company,
      //    and the shared service re-checks the interaction belongs to that issue
      //    (cross-tenant interactionId -> notFound), and
      //  - actor `userId` is ALWAYS null: the messenger acts on the operator's
      //    behalf via free text but must NOT mint operator user authorship in the
      //    audit trail. Terminal status is always "expired",
      //    never "accepted", so no accept side-effect or continuation wake fires.
      async resolveInteraction(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        const issue = requireInCompany("Issue", await issues.getById(params.issueId), companyId);
        const interaction = await issueThreadInteractionService(db).supersedeInteractionById(
          issue,
          params.interactionId,
          { commentId: params.supersedingCommentId ?? null, reason: params.reason ?? null },
          { agentId: null, userId: null },
        );
        await logPluginActivity({
          companyId,
          action: "issue.thread_interaction_superseded",
          entityType: "issue",
          entityId: issue.id,
          actor: { actorAgentId: null },
          details: {
            identifier: issue.identifier,
            interactionId: interaction.id,
            interactionKind: interaction.kind,
            interactionStatus: interaction.status,
            supersededByActorType: "plugin",
            supersedingCommentId: params.supersedingCommentId ?? null,
          },
        });
        return interaction as any;
      },
      async getAttachmentContent(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        const attachment = await issues.getAttachmentById(params.attachmentId);
        // Unknown and cross-company ids are deliberately indistinguishable to
        // the plugin: both return null (no existence oracle across companies).
        if (!attachment || attachment.companyId !== companyId) return null;
        // A private issue's attachment content must not reach a non-member
        // plugin: gate on the parent issue's visibility, same null response.
        if (!(await pluginCanReadIssue(await issues.getById(attachment.issueId)))) return null;

        const maxBytes = typeof params.maxBytes === "number" && params.maxBytes > 0 ? params.maxBytes : null;
        if (maxBytes !== null && attachment.byteSize > maxBytes) {
          throw new Error(
            `attachment ${attachment.id} is ${attachment.byteSize} bytes, over the ${maxBytes}-byte cap`,
          );
        }

        const object = await getStorageService().getObject(attachment.companyId, attachment.objectKey);
        const chunks: Buffer[] = [];
        let total = 0;
        for await (const chunk of object.stream) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += buf.length;
          // Defense in depth: enforce the cap during streaming too, so a
          // metadata/object size mismatch can never exceed the requested cap.
          if (maxBytes !== null && total > maxBytes) {
            object.stream.destroy();
            throw new Error(`attachment ${attachment.id} exceeded the ${maxBytes}-byte cap while reading`);
          }
          chunks.push(buf);
        }
        const bytes = Buffer.concat(chunks);

        await logPluginActivity({
          companyId,
          action: "issue.attachment.read",
          entityType: "issue",
          entityId: attachment.issueId,
          details: {
            attachmentId: attachment.id,
            byteSize: bytes.length,
            contentType: attachment.contentType,
          },
        });

        return {
          attachmentId: attachment.id,
          contentType: attachment.contentType,
          byteSize: bytes.length,
          sha256: attachment.sha256,
          originalFilename: attachment.originalFilename ?? null,
          contentBase64: bytes.toString("base64"),
        };
      },
    },
    // SECURITY-CRITICAL: reconcile reads. Both run the real, fail-closed
    // `requirePluginEnabledForCompany` gate before any query (Complete
    // Mediation) and return a field-minimized projection (no requester/decider
    // user ids, no decision notes, no result blobs). Default to pending when no
    // status is supplied — the digest only cares about live blockers. A defensive
    // `RECONCILE_LIST_LIMIT` bounds each response so a pathological pending count
    // can't balloon a single read; a normal pending set is far below the cap, so
    // this is a no-op in practice.
    interactions: {
      async list(params) {
        const companyId = ensureCompanyId(params.companyId);
        await requirePluginEnabledForCompany(companyId);
        // This reconcile read is pending-only by design (the digest tracks live
        // blockers). Reject any other status rather than returning a silent
        // empty list, which would mask a caller misconfig.
        const status = params.status ?? "pending";
        if (status !== "pending") {
          throw new Error(`interactions.list only supports status="pending" (got "${status}")`);
        }
        const rows = await interactions.listPendingByCompany(companyId, RECONCILE_LIST_LIMIT);
        if (rows.length >= RECONCILE_LIST_LIMIT) {
          logger.warn(
            { companyId, limit: RECONCILE_LIST_LIMIT },
            "plugin interactions.list reconcile read hit the defensive row cap; response truncated",
          );
        }
        return rows.map((row) => ({
          id: row.id,
          issueId: row.issueId,
          kind: row.kind,
          status: row.status,
          title: row.title ?? null,
          summary: row.summary ?? null,
          createdAt: row.createdAt.toISOString(),
        }));
      },
    },

    approvals: {
      async list(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        const rows = await approvalSvc.list(companyId, params.status ?? undefined);
        // Match the web app's approval read surface: payloads are redacted so
        // the chat bridge never receives secrets the web app itself hides.
        return rows.map((approval) => redactApprovalPayload(approval)) as any;
      },
      // SECURITY-CRITICAL: fork-only reconcile read of PENDING board approvals
      // for the messenger digest. Unlike the general `list` above (upstream's
      // public surface), this runs the real, fail-closed
      // `requirePluginEnabledForCompany` gate before any query (Complete
      // Mediation), defaults to pending-only, projects a field-minimized row
      // (no requester/decider user ids, no decision notes), and bounds the
      // response with the defensive `RECONCILE_LIST_LIMIT`. A blocker created
      // while the plugin was down is surfaced by the pending query itself —
      // that is the missed-blocker seeding the digest depends on.
      async listPending(params: { companyId: string }) {
        const companyId = ensureCompanyId(params.companyId);
        await requirePluginEnabledForCompany(companyId);
        const rows = (await approvalSvc.list(companyId, "pending")).slice(0, RECONCILE_LIST_LIMIT);
        if (rows.length >= RECONCILE_LIST_LIMIT) {
          logger.warn(
            { companyId, limit: RECONCILE_LIST_LIMIT, status: "pending" },
            "plugin approvals.listPending reconcile read hit the defensive row cap; response truncated",
          );
        }
        return rows.map((row) => ({
          id: row.id,
          type: row.type,
          status: row.status,
          payload: redactEventPayload(row.payload) ?? {},
          createdAt: row.createdAt.toISOString(),
        }));
      },
      async get(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        const approval = await approvalSvc.getById(params.approvalId);
        if (!approval || approval.companyId !== companyId) return null;
        return redactApprovalPayload(approval) as any;
      },
      async decide(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        const existing = await approvalSvc.getById(params.approvalId);
        if (!existing || existing.companyId !== companyId) {
          throw new Error(`Approval "${params.approvalId}" not found`);
        }
        // Deciding an approval is a board-user action (the web app's approval
        // decision routes are board-only). Re-verify active membership at apply
        // time; never trust the plugin-supplied identity.
        if (!params.actorUserId) {
          throw new Error("actorUserId is required to decide an approval on behalf of a board user");
        }
        await requireActiveHumanMember(companyId, params.actorUserId);

        const { approval, applied } = params.action === "approve"
          ? await approvalSvc.approve(params.approvalId, params.actorUserId, params.decisionNote ?? null)
          : await approvalSvc.reject(params.approvalId, params.actorUserId, params.decisionNote ?? null);

        await logPluginActivity({
          companyId,
          action: params.action === "approve" ? "approval.approved" : "approval.rejected",
          entityType: "approval",
          entityId: approval.id,
          actor: { actorUserId: params.actorUserId },
          details: {
            type: approval.type,
            requestedByAgentId: approval.requestedByAgentId,
            applied,
          },
        });

        // Mirror the web app's approve/reject routes: wake the requesting agent
        // so it resumes after a chat-driven decision. Only on a fresh decision
        // (applied) and only when a requester agent exists.
        if (applied && approval.requestedByAgentId) {
          void heartbeat.wakeup(approval.requestedByAgentId, {
            source: "automation",
            triggerDetail: "system",
            reason: params.action === "approve" ? "approval_approved" : "approval_rejected",
            payload: {
              approvalId: approval.id,
              approvalStatus: approval.status,
            },
            requestedByActorType: "user",
            requestedByActorId: params.actorUserId,
            contextSnapshot: {
              source: `plugin:${pluginKey}:approval.${params.action}`,
              approvalId: approval.id,
              approvalStatus: approval.status,
              wakeReason: params.action === "approve" ? "approval_approved" : "approval_rejected",
            },
          }).catch((err) => logger.warn({
            err,
            approvalId: approval.id,
            requestedByAgentId: approval.requestedByAgentId,
          }, "failed to wake requester on plugin-relayed approval decision"));
        }

        return { approval: redactApprovalPayload(approval) as any, applied };
      },
    },

    issueDocuments: {
      async list(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        // Document bodies follow the issue ACL; a private issue is not-found.
        await requirePluginReadableIssue(params.issueId, companyId);
        const rows = await documents.listIssueDocuments(params.issueId);
        return rows as any;
      },
      async get(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        await requirePluginReadableIssue(params.issueId, companyId);
        const doc = await documents.getIssueDocumentByKey(params.issueId, params.key);
        return (doc ?? null) as any;
      },
      async upsert(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        const issue = requireInCompany("Issue", await issues.getById(params.issueId), companyId);
        const result = await documents.upsertIssueDocument({
          issueId: params.issueId,
          key: params.key,
          body: params.body,
          title: params.title ?? null,
          format: params.format ?? "markdown",
          changeSummary: params.changeSummary ?? null,
        });
        await logPluginActivity({
          companyId,
          action: "issue.document_upserted",
          entityType: "issue",
          entityId: issue.id,
          details: {
            identifier: issue.identifier,
            documentKey: params.key,
            title: params.title ?? null,
            format: params.format ?? "markdown",
          },
        });
        return result.document as any;
      },
      async delete(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        const issue = requireInCompany("Issue", await issues.getById(params.issueId), companyId);
        await documents.deleteIssueDocument(params.issueId, params.key);
        await logPluginActivity({
          companyId,
          action: "issue.document_deleted",
          entityType: "issue",
          entityId: issue.id,
          details: {
            identifier: issue.identifier,
            documentKey: params.key,
          },
        });
      },
    },

    agents: {
      async getRuntimeIdentity(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        return pluginAgentRuntimeIdentity(db, pluginId, companyId, params.agentId);
      },
      async getRuntime(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        return pluginAgentRuntimeState(db, pluginId, companyId, params.agentId, params.environmentId, params.installEnvironmentSkills);
      },
      async list(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        const rows = await agents.list(companyId);
        return applyWindow(
          rows.filter((agent) => !params.status || agent.status === params.status) as Agent[],
          params,
        );
      },
      async get(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        const agent = await agents.getById(params.agentId);
        return (inCompany(agent, companyId) ? agent : null) as Agent | null;
      },
      async pause(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        const agent = await agents.getById(params.agentId);
        requireInCompany("Agent", agent, companyId);
        return (await agentsLifecycle.pauseAgent(params.agentId)) as Agent;
      },
      async resume(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        const agent = await agents.getById(params.agentId);
        requireInCompany("Agent", agent, companyId);
        return (await agentsLifecycle.resumeAgent(params.agentId)) as Agent;
      },
      async invoke(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        const agent = await agents.getById(params.agentId);
        requireInCompany("Agent", agent, companyId);
        const origin = currentPluginInteractionOrigin();
        await assertAgentInteraction(db, { companyId, actorAgentId: origin?.agentId,
          operation: "assign", targetAgentId: params.agentId, texts: params.prompt ? [params.prompt] : [] });
        const run = await heartbeat.wakeup(params.agentId, {
          source: "automation",
          triggerDetail: "system",
          reason: params.reason ?? null,
          payload: { prompt: params.prompt },
          contextSnapshot: {
            wakeReason: params.reason ?? null,
            paperclipAgentMessage: {
              text: params.prompt,
              source: "plugin_invoke",
              pluginKey,
            },
          },
          requestedByActorType: origin ? "agent" : "system",
          requestedByActorId: origin?.agentId ?? pluginId,
        });
        if (!run) throw new Error("Agent wakeup was skipped by heartbeat policy");
        return { runId: run.id };
      },
      async managedGet(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        return managedAgents.get(params.agentKey, companyId);
      },
      async managedReconcile(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        return managedAgents.reconcile(params.agentKey, companyId);
      },
      async managedReset(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        return managedAgents.reset(params.agentKey, companyId);
      },
    },

    goals: {
      async list(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        const rows = await goals.list(companyId);
        return applyWindow(
          rows.filter((goal) =>
            (!params.level || goal.level === params.level) &&
            (!params.status || goal.status === params.status),
          ) as Goal[],
          params,
        );
      },
      async get(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        const goal = await goals.getById(params.goalId);
        return (inCompany(goal, companyId) ? goal : null) as Goal | null;
      },
      async create(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        return (await goals.create(companyId, {
          title: params.title,
          description: params.description,
          level: params.level as any,
          status: params.status as any,
          parentId: params.parentId,
          ownerAgentId: params.ownerAgentId,
        })) as Goal;
      },
      async update(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        requireInCompany("Goal", await goals.getById(params.goalId), companyId);
        return (await goals.update(params.goalId, params.patch as any)) as Goal;
      },
    },

    access: {
      async listMembers(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        const rows = await access.listMembers(companyId);
        const visibleRows = params.includeArchived ? rows : rows.filter((row) => row.status !== "archived");
        const grants = await db
          .select()
          .from(principalPermissionGrants)
          .where(eq(principalPermissionGrants.companyId, companyId));
        const grantsByPrincipal = new Map<string, typeof grants>();
        for (const grant of grants) {
          const key = `${grant.principalType}:${grant.principalId}`;
          const existing = grantsByPrincipal.get(key) ?? [];
          existing.push(grant);
          grantsByPrincipal.set(key, existing);
        }
        return visibleRows.map((member) => ({
          ...member,
          principalType: member.principalType as PrincipalType,
          status: member.status as "pending" | "active" | "suspended" | "archived",
          grants: (grantsByPrincipal.get(`${member.principalType}:${member.principalId}`) ?? []).map(redactGrant),
        }));
      },
      async getMember(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        return loadPluginMember(companyId, params.memberId);
      },
      async updateMember(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        const updated = await access.updateMember(companyId, params.memberId, params.patch);
        if (!updated) throw new Error("Member not found");
        await logPluginActivity({
          companyId,
          action: "company_member.updated_by_plugin",
          entityType: "company_membership",
          entityId: params.memberId,
          details: {
            patch: sanitizeRecord(params.patch as Record<string, unknown>),
          },
        });
        return (await loadPluginMember(companyId, params.memberId))!;
      },
      async listInvites(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        const limit = Math.min(Math.max(Number(params.limit ?? 20), 1), 100);
        const offset = Math.max(Number(params.offset ?? 0), 0);
        const stateClause = inviteStateWhereClause(params.state);
        const rows = await db
          .select()
          .from(invites)
          .where(stateClause ? and(eq(invites.companyId, companyId), stateClause) : eq(invites.companyId, companyId))
          .orderBy(desc(invites.createdAt))
          .limit(limit + 1)
          .offset(offset);
        const hasMore = rows.length > limit;
        return {
          invites: rows.slice(0, limit).map(redactInvite),
          nextOffset: hasMore ? offset + limit : null,
        };
      },
      async createInvite(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        const normalizedAgentMessage = typeof params.agentMessage === "string"
          ? params.agentMessage.trim() || null
          : null;
        const allowedJoinTypes = params.allowedJoinTypes ?? "both";
        const humanRole = allowedJoinTypes === "agent" ? null : params.humanRole ?? "operator";
        const insertValues = {
          companyId,
          inviteType: "company_join" as const,
          allowedJoinTypes,
          defaultsPayload: mergeInviteDefaults(params.defaultsPayload ?? null, normalizedAgentMessage, humanRole),
          expiresAt: new Date(Date.now() + COMPANY_INVITE_TTL_MS),
          invitedByUserId: null,
        };
        let token: string | null = null;
        let created: typeof invites.$inferSelect | null = null;
        for (let attempt = 0; attempt < INVITE_TOKEN_MAX_RETRIES; attempt += 1) {
          const candidateToken = createInviteToken();
          try {
            created = await db
              .insert(invites)
              .values({
                ...insertValues,
                tokenHash: hashToken(candidateToken),
              })
              .returning()
              .then((rows) => rows[0] ?? null);
            token = candidateToken;
            break;
          } catch (error) {
            if (!isInviteTokenHashCollisionError(error)) throw error;
          }
        }
        if (!token || !created) throw new Error("Failed to generate a unique invite token");
        await logPluginActivity({
          companyId,
          action: "invite.created_by_plugin",
          entityType: "invite",
          entityId: created.id,
          details: {
            allowedJoinTypes: created.allowedJoinTypes,
            expiresAt: created.expiresAt.toISOString(),
            hasAgentMessage: Boolean(normalizedAgentMessage),
          },
        });
        return { ...redactInvite(created), token };
      },
      async revokeInvite(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        const invite = await db
          .select()
          .from(invites)
          .where(and(eq(invites.id, params.inviteId), eq(invites.companyId, companyId)))
          .then((rows) => rows[0] ?? null);
        if (!invite) throw new Error("Invite not found");
        if (invite.acceptedAt) throw new Error("Invite already consumed");
        if (invite.revokedAt) return redactInvite(invite);
        const revoked = await db
          .update(invites)
          .set({ revokedAt: new Date(), updatedAt: new Date() })
          .where(eq(invites.id, invite.id))
          .returning()
          .then((rows) => rows[0] ?? invite);
        await logPluginActivity({
          companyId,
          action: "invite.revoked_by_plugin",
          entityType: "invite",
          entityId: invite.id,
        });
        return redactInvite(revoked);
      },
    },

    authorization: {
      async listGrants(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        const conditions = [
          eq(principalPermissionGrants.companyId, companyId),
          params.principalType ? eq(principalPermissionGrants.principalType, params.principalType) : undefined,
          params.principalId ? eq(principalPermissionGrants.principalId, params.principalId) : undefined,
        ].filter((condition): condition is NonNullable<typeof condition> => Boolean(condition));
        const rows = await db
          .select()
          .from(principalPermissionGrants)
          .where(and(...conditions))
          .orderBy(principalPermissionGrants.principalType, principalPermissionGrants.principalId, principalPermissionGrants.permissionKey);
        return rows.map(redactGrant);
      },
      async setGrants(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        if (params.principalType !== "agent" && params.principalType !== "user") {
          throw new Error("principalType must be 'agent' or 'user'");
        }
        await requirePluginActorUser(companyId, params.grantedByUserId);
        if (params.principalType === "agent") {
          requireInCompany("Agent", await agents.getById(params.principalId), companyId);
        } else {
          const membership = await access.getMembership(companyId, params.principalType as PrincipalType, params.principalId);
          if (!membership) throw new Error("Principal is not a member of this company");
        }
        await access.setPrincipalGrants(
          companyId,
          params.principalType as PrincipalType,
          params.principalId,
          params.grants.map((grant) => ({
            permissionKey: grant.permissionKey as PermissionKey,
            scope: grant.scope ? sanitizeRecord(grant.scope) : null,
          })),
          params.grantedByUserId ?? null,
        );
        await logPluginActivity({
          companyId,
          action: "authorization.grants_updated_by_plugin",
          entityType: "principal_permission_grants",
          entityId: `${params.principalType}:${params.principalId}`,
          details: { grantCount: params.grants.length },
        });
        return access
          .listPrincipalGrants(companyId, params.principalType as PrincipalType, params.principalId)
          .then((rows) => rows.map(redactGrant));
      },
      async policySummary(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        const [members, grants] = await Promise.all([
          access.listMembers(companyId),
          db
            .select({ id: principalPermissionGrants.id })
            .from(principalPermissionGrants)
            .where(eq(principalPermissionGrants.companyId, companyId)),
        ]);
        return {
          companyId,
          permissionsMode: "simple" as const,
          memberCount: members.length,
          activeMemberCount: members.filter((member) => member.status === "active").length,
          grantCount: grants.length,
          advancedPolicyAvailable: false as const,
        };
      },
      async getPolicy(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        return readAuthorizationPolicy(companyId, params.resourceType, params.resourceId);
      },
      async updatePolicy(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        const policy = params.policy ? sanitizeRecord(params.policy) : null;
        if (params.resourceType === "agent") {
          const agent = requireInCompany("Agent", await agents.getById(params.resourceId), companyId);
          await db.transaction(async tx => {
            await assertAgentInteraction(tx, { companyId, operation: "configure", targetAgentId: agent.id, lock: "update" });
            await tx.update(agentsTable)
              .set({ permissions: policy
                ? sql`jsonb_set(${agentsTable.permissions}, '{authorizationPolicy}', ${JSON.stringify(policy)}::jsonb)`
                : sql`${agentsTable.permissions} - 'authorizationPolicy'`, updatedAt: new Date() })
              .where(eq(agentsTable.id, agent.id));
          });
        } else if (params.resourceType === "project") {
          const project = requireInCompany("Project", await projects.getById(params.resourceId), companyId);
          const executionWorkspacePolicy = project.executionWorkspacePolicy && typeof project.executionWorkspacePolicy === "object"
            ? { ...(project.executionWorkspacePolicy as unknown as Record<string, unknown>) }
            : {};
          if (policy) executionWorkspacePolicy.authorizationPolicy = policy;
          else delete executionWorkspacePolicy.authorizationPolicy;
          await db
            .update(projectsTable)
            .set({ executionWorkspacePolicy, updatedAt: new Date() })
            .where(eq(projectsTable.id, project.id));
        } else if (params.resourceType === "issue") {
          await db.transaction(async tx => {
            const [locked] = await tx.select().from(issuesTable).where(and(
              eq(issuesTable.id, params.resourceId), eq(issuesTable.companyId, companyId))).for("update");
            const issue = requireInCompany("Issue", locked ?? null, companyId);
            await assertAgentInteraction(tx, { companyId, operation: "edit", issueId: issue.id, lock: true });
            const executionPolicy = issue.executionPolicy && typeof issue.executionPolicy === "object"
              ? { ...(issue.executionPolicy as Record<string, unknown>) } : {};
            if (policy) executionPolicy.authorizationPolicy = policy;
            else delete executionPolicy.authorizationPolicy;
            await tx.update(issuesTable).set({ executionPolicy, updatedAt: new Date() })
              .where(and(eq(issuesTable.id, issue.id), eq(issuesTable.companyId, companyId)));
          });
        } else {
          const company = await companies.getById(params.resourceId);
          if (!company || company.id !== companyId) throw new Error("Company not found");
          throw new Error("Company authorization policy updates are not supported by the current core schema");
        }
        await logPluginActivity({
          companyId,
          action: "authorization.policy_updated_by_plugin",
          entityType: params.resourceType,
          entityId: params.resourceId,
          details: { hasPolicy: Boolean(policy) },
        });
        const updated = await readAuthorizationPolicy(companyId, params.resourceType, params.resourceId);
        if (!updated) throw new Error("Policy resource not found");
        return updated;
      },
      async previewAssignment(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        return authorization.decide({
          actor: pluginAssignmentActor(params.actor),
          action: "tasks:assign",
          resource: { type: "issue", companyId, ...params.target },
          scope: {
            issueId: params.target.issueId ?? null,
            projectId: params.target.projectId ?? null,
            parentIssueId: params.target.parentIssueId ?? null,
            assigneeAgentId: params.target.assigneeAgentId ?? null,
            assigneeUserId: params.target.assigneeUserId ?? null,
          },
        });
      },
      async explainAssignment(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        return authorization.decide({
          actor: pluginAssignmentActor(params.actor),
          action: "tasks:assign",
          resource: { type: "issue", companyId, ...params.target },
          scope: {
            issueId: params.target.issueId ?? null,
            projectId: params.target.projectId ?? null,
            parentIssueId: params.target.parentIssueId ?? null,
            assigneeAgentId: params.target.assigneeAgentId ?? null,
            assigneeUserId: params.target.assigneeUserId ?? null,
          },
        });
      },
      async searchAudit(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        const limit = Math.min(Math.max(Number(params.limit ?? 50), 1), 100);
        const offset = Math.max(Number(params.offset ?? 0), 0);
        const decisionFilter = typeof params.decision === "string" && params.decision.trim()
          ? params.decision.trim().toLowerCase()
          : null;
        const conditions = [
          eq(activityLog.companyId, companyId),
          params.action ? eq(activityLog.action, params.action) : undefined,
          params.actorType ? eq(activityLog.actorType, params.actorType) : undefined,
          params.actorId ? eq(activityLog.actorId, params.actorId) : undefined,
          params.entityType ? eq(activityLog.entityType, params.entityType) : undefined,
          params.entityId ? eq(activityLog.entityId, params.entityId) : undefined,
          decisionFilter ? authorizationAuditDecisionCondition(decisionFilter) : undefined,
        ].filter((condition): condition is NonNullable<typeof condition> => Boolean(condition));
        const rows = await db
          .select()
          .from(activityLog)
          .where(and(...conditions))
          .orderBy(desc(activityLog.createdAt))
          .limit(limit)
          .offset(offset);
        return rows.map((row) => ({
          ...row,
          details: row.details && typeof row.details === "object"
            ? sanitizeRecord(row.details)
            : row.details ?? null,
        }));
      },
    },

    agentSessions: {
      async create(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        const agent = await agents.getById(params.agentId);
        requireInCompany("Agent", agent, companyId);
        const taskKey = params.taskKey ?? `plugin:${pluginKey}:session:${randomUUID()}`;

        const row = await db
          .insert(agentTaskSessionsTable)
          .values({
            companyId,
            agentId: params.agentId,
            adapterType: agent!.adapterType,
            taskKey,
            sessionParamsJson: null,
            sessionDisplayId: null,
            lastRunId: null,
            lastError: null,
          })
          .returning()
          .then((rows) => rows[0]);

        return {
          sessionId: row!.id,
          agentId: params.agentId,
          companyId,
          status: "active" as const,
          createdAt: row!.createdAt.toISOString(),
        };
      },

      async list(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        const rows = await db
          .select()
          .from(agentTaskSessionsTable)
          .where(
            and(
              eq(agentTaskSessionsTable.agentId, params.agentId),
              eq(agentTaskSessionsTable.companyId, companyId),
              like(agentTaskSessionsTable.taskKey, `plugin:${pluginKey}:session:%`),
            ),
          )
          .orderBy(desc(agentTaskSessionsTable.createdAt));

        return rows.map((row) => ({
          sessionId: row.id,
          agentId: row.agentId,
          companyId: row.companyId,
          status: "active" as const,
          createdAt: row.createdAt.toISOString(),
        }));
      },

      async sendMessage(params) {
        if (disposed) {
          throw new Error("Host services have been disposed");
        }

        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);

        // Verify session exists and belongs to this plugin
        const session = await db
          .select()
          .from(agentTaskSessionsTable)
          .where(
            and(
              eq(agentTaskSessionsTable.id, params.sessionId),
              eq(agentTaskSessionsTable.companyId, companyId),
              like(agentTaskSessionsTable.taskKey, `plugin:${pluginKey}:session:%`),
            ),
          )
          .then((rows) => rows[0] ?? null);
        if (!session) throw new Error(`Session not found: ${params.sessionId}`);

        const run = await heartbeat.wakeup(session.agentId, {
          source: "automation",
          triggerDetail: "system",
          reason: params.reason ?? null,
          payload: { prompt: params.prompt },
          contextSnapshot: {
            taskKey: session.taskKey,
            wakeReason: params.reason ?? null,
            wakeSource: "automation",
            wakeTriggerDetail: "system",
            paperclipAgentMessage: {
              text: params.prompt,
              source: "plugin_session",
              pluginKey,
              sessionId: params.sessionId,
            },
          },
          requestedByActorType: "system",
          requestedByActorId: pluginId,
        });
        if (!run) throw new Error("Agent wakeup was skipped by heartbeat policy");

        // Subscribe to live events and forward to the plugin worker as notifications.
        // Track the subscription so it can be cleaned up on dispose() if the run
        // never reaches a terminal status (hang, crash, network partition).
        if (notifyWorker) {
          const TERMINAL_STATUSES = new Set(["succeeded", "interrupted", "failed", "cancelled", "timed_out"]);

          let active = true;
          const cleanup = () => {
            stopDelivery();
            clearTimeout(timeoutTimer);
            activeSubscriptions.delete(entry);
          };
          const failDelivery = () => {
            if (!active) return;
            cleanup();
            try {
              notifyWorker("agents.sessions.event", { sessionId: params.sessionId, runId: run.id,
                seq: 0, eventType: "error", stream: "system", message: "Run event delivery unavailable",
                payload: { reason: "delivery_unavailable" } });
            } catch (err) {
              logger.warn({ err, pluginId, runId: run.id }, "plugin session delivery unavailable");
            }
          };
          const delivery = createLiveEventDelivery({
            socket: {
              get readyState() { return active ? 1 : 3; },
              send(encoded, callback) {
                const event = JSON.parse(encoded) as import("@paperclipai/shared").LiveEvent;
                const payload = event.payload;
                if (event.type === "heartbeat.run.log" || event.type === "heartbeat.run.event") {
                  notifyWorker("agents.sessions.event", {
                    sessionId: params.sessionId,
                    runId: run.id,
                    seq: (payload.seq as number) ?? 0,
                    eventType: "chunk",
                    stream: (payload.stream as string) ?? null,
                    message: (payload.chunk as string) ?? (payload.message as string) ?? null,
                    payload: payload,
                  });
                } else if (event.type === "heartbeat.run.status") {
                  const status = payload.status as string;
                  if (TERMINAL_STATUSES.has(status)) {
                    notifyWorker("agents.sessions.event", {
                      sessionId: params.sessionId,
                      runId: run.id,
                      seq: 0,
                      eventType: isSuccessfulHeartbeatRunStatus(status) ? "done" : "error",
                      stream: "system",
                      message: status === "succeeded"
                        ? (typeof payload.finalText === "string" ? payload.finalText : null)
                        : `Run ${status}`,
                      payload: payload,
                    });
                    cleanup();
                  } else {
                    notifyWorker("agents.sessions.event", {
                      sessionId: params.sessionId,
                      runId: run.id,
                      seq: 0,
                      eventType: "status",
                      stream: "system",
                      message: `Run status: ${status}`,
                      payload: payload,
                    });
                  }
                }
                callback?.();
              },
              close: failDelivery,
            },
            authorize: createLiveRunEventRedactor(db),
            decorate: async event => event,
            onError: err => {
              logger.warn({ err, pluginId, runId: run.id }, "plugin session event redaction failed");
              failDelivery();
            },
          });
          const unsubscribe = subscribeCompanyLiveEvents(companyId, event => {
            if (event.payload.runId === run.id &&
                ["heartbeat.run.log", "heartbeat.run.event", "heartbeat.run.status"].includes(event.type)) delivery.enqueue(event);
          });
          const stopDelivery = () => { active = false; delivery.dispose(); unsubscribe(); };

          // Safety-net timeout: if the run never reaches a terminal status,
          // force-cleanup the subscription to prevent unbounded leaks.
          const timeoutTimer = setTimeout(() => {
            logger.warn(
              { pluginId, pluginKey, runId: run.id },
              "session event subscription timed out — forcing cleanup",
            );
            failDelivery();
          }, SESSION_EVENT_SUBSCRIPTION_TIMEOUT_MS);

          const entry = { unsubscribe: stopDelivery, timer: timeoutTimer };
          activeSubscriptions.add(entry);
        }

        return { runId: run.id };
      },

      async close(params) {
        const companyId = ensureCompanyId(params.companyId);
        await noPluginAvailabilityGate(companyId);
        const deleted = await db
          .delete(agentTaskSessionsTable)
          .where(
            and(
              eq(agentTaskSessionsTable.id, params.sessionId),
              eq(agentTaskSessionsTable.companyId, companyId),
              like(agentTaskSessionsTable.taskKey, `plugin:${pluginKey}:session:%`),
            ),
          )
          .returning()
          .then((rows) => rows.length);
        if (deleted === 0) throw new Error(`Session not found: ${params.sessionId}`);
      },
    },

    /**
     * Clean up all active session event subscriptions and flush any buffered
     * log entries. Must be called when the plugin worker is stopped, crashed,
     * or unloaded to prevent leaked listeners and lost log entries.
     */
    dispose() {
      disposed = true;

      // Clear event bus subscriptions to prevent accumulation on worker restart.
      // Without this, each crash/restart cycle adds duplicate subscriptions.
      scopedBus.clear();

      // Snapshot to avoid iterator invalidation from concurrent sendMessage() calls
      const snapshot = Array.from(activeSubscriptions);
      activeSubscriptions.clear();

      for (const entry of snapshot) {
        clearTimeout(entry.timer);
        entry.unsubscribe();
      }

      // Flush any buffered log entries synchronously-as-possible on dispose.
      flushPluginLogBuffer().catch((err) => {
        console.error("[plugin-host-services] dispose() log flush failed:", err);
      });
    },
  };
}
