/**
 * Core types for the Paperclip plugin worker-side SDK.
 *
 * These types define the stable public API surface that plugin workers import
 * from `@paperclipai/plugin-sdk`.  The host provides a concrete implementation
 * of `PluginContext` to the plugin at initialisation time.
 *
 * @see PLUGIN_SPEC.md §14 — SDK Surface
 * @see PLUGIN_SPEC.md §29.2 — SDK Versioning
 */

import type {
  RunStartupStage,
  PaperclipPluginManifestV1,
  PluginStateScopeKind,
  PluginEventType,
  PluginEntityQuery,
  PluginToolDeclaration,
  PluginLauncherDeclaration,
  Company,
  Project,
  Issue,
  IssueComment,
  IssueDocument,
  IssueDocumentSummary,
  IssueRelationIssueSummary,
  IssueAssigneeAdapterOverrides,
  IssueAttachment,
  IssueThreadInteraction,
  ConnectionIntentInteraction,
  ConnectionIntentPayload,
  ConnectionIntentResult,
  ConnectionIntentSetupOptions,
  ConnectionRequestResult,
  ConnectionsSearchResult,
  Approval,
  SuggestTasksInteraction,
  AskUserQuestionsInteraction,
  RequestConfirmationInteraction,
  RequestCheckboxConfirmationInteraction,
  CreateIssueThreadInteractionInput,
  PluginIssueOriginKind,
  IssueSurfaceVisibility,
  PluginManagedAgentResolution,
  PluginManagedProjectResolution,
  PluginManagedRoutineResolution,
  PluginManagedSkillResolution,
  CompanySkill,
  Routine,
  RoutineRun,
  Agent,
  Goal,
  HumanCompanyMembershipRole,
  InviteJoinType,
  MembershipStatus,
  PermissionKey,
  PrincipalPermissionGrant,
  PrincipalType,
  EnvSecretRefBinding,
} from "@paperclipai/shared";
import type { PluginPerformActionContext } from "./protocol.js";

// ---------------------------------------------------------------------------
// Re-exports from @paperclipai/shared (plugin authors import from one place)
// ---------------------------------------------------------------------------

export type {
  PaperclipPluginManifestV1,
  PluginEntityQuery,
  PluginJobDeclaration,
  PluginWebhookDeclaration,
  PluginToolDeclaration,
  PluginEnvironmentDriverDeclaration,
  PluginEnvironmentTemplateConfigBinding,
  PluginManagedAgentDeclaration,
  PluginManagedAgentResolution,
  PluginManagedProjectDeclaration,
  PluginManagedProjectResolution,
  PluginManagedRoutineDeclaration,
  PluginManagedRoutineResolution,
  PluginManagedSkillDeclaration,
  PluginManagedSkillFileDeclaration,
  PluginManagedSkillResolution,
  CompanySkill,
  Routine,
  RoutineRun,
  PluginLocalFolderDeclaration,
  PluginCompanySettings,
  PluginManagedResourceKind,
  PluginManagedResourceRef,
  PluginUiSlotDeclaration,
  PluginUiDeclaration,
  PluginLauncherActionDeclaration,
  PluginLauncherRenderDeclaration,
  PluginLauncherDeclaration,
  PluginMinimumHostVersion,
  PluginDatabaseDeclaration,
  PluginApiRouteDeclaration,
  PluginApiRouteCompanyResolution,
  PluginObjectReferenceRefreshPolicy,
  PluginObjectReferenceProviderDeclaration,
  PluginRecord,
  PluginDatabaseNamespaceRecord,
  PluginMigrationRecord,
  PluginConfig,
  JsonSchema,
  PluginStatus,
  PluginCategory,
  PluginCapability,
  PluginUiSlotType,
  PluginUiSlotEntityType,
  PluginLauncherPlacementZone,
  PluginLauncherAction,
  PluginLauncherBounds,
  PluginLauncherRenderEnvironment,
  PluginStateScopeKind,
  PluginJobStatus,
  PluginJobRunStatus,
  PluginJobRunTrigger,
  PluginWebhookDeliveryStatus,
  PluginDatabaseCoreReadTable,
  PluginDatabaseMigrationStatus,
  PluginDatabaseNamespaceMode,
  PluginDatabaseNamespaceStatus,
  PluginApiRouteAuthMode,
  PluginApiRouteCheckoutPolicy,
  PluginApiRouteMethod,
  PluginEventType,
  PluginBridgeErrorCode,
  Company,
  Project,
  Issue,
  IssueComment,
  IssueDocument,
  IssueDocumentSummary,
  IssueRelationIssueSummary,
  IssueThreadInteraction,
  ConnectionIntentInteraction,
  ConnectionIntentPayload,
  ConnectionIntentResult,
  ConnectionIntentSetupOptions,
  ConnectionRequestResult,
  ConnectionsSearchResult,
  SuggestTasksInteraction,
  AskUserQuestionsInteraction,
  RequestConfirmationInteraction,
  RequestCheckboxConfirmationInteraction,
  CreateIssueThreadInteraction,
  CreateIssueThreadInteractionInput,
  PluginIssueOriginKind,
  IssueSurfaceVisibility,
  Agent,
  Goal,
  HumanCompanyMembershipRole,
  InviteJoinType,
  MembershipStatus,
  PermissionKey,
  PrincipalPermissionGrant,
  PrincipalType,
  EnvSecretRefBinding,
} from "@paperclipai/shared";

// ---------------------------------------------------------------------------
// Scope key — identifies where plugin state is stored
// ---------------------------------------------------------------------------

/**
 * A scope key identifies the exact location where plugin state is stored.
 * Scope is partitioned by `scopeKind` and optional `scopeId`.
 *
 * Examples:
 * - `{ scopeKind: "instance" }` — single global value for the whole instance
 * - `{ scopeKind: "project", scopeId: "proj-uuid" }` — per-project state
 * - `{ scopeKind: "issue", scopeId: "iss-uuid" }` — per-issue state
 *
 * @see PLUGIN_SPEC.md §21.3 `plugin_state`
 */
export interface ScopeKey {
  /** What kind of Paperclip object this state is scoped to. */
  scopeKind: PluginStateScopeKind;
  /** UUID or text identifier for the scoped object. Omit for `instance` scope. */
  scopeId?: string;
  /** Optional sub-namespace within the scope to avoid key collisions. Defaults to `"default"`. */
  namespace?: string;
  /** The state key within the namespace. */
  stateKey: string;
}

// ---------------------------------------------------------------------------
// Event types
// ---------------------------------------------------------------------------

/**
 * Optional filter applied when subscribing to an event. The host evaluates
 * the filter server-side so filtered-out events never cross the process boundary.
 *
 * All filter fields are optional. If omitted the plugin receives every event
 * of the subscribed type.
 *
 * @see PLUGIN_SPEC.md §16.1 — Event Filtering
 */
export interface EventFilter {
  /** Only receive events for this project. */
  projectId?: string;
  /** Only receive events for this company. */
  companyId?: string;
  /** Only receive events for this agent. */
  agentId?: string;
  /** Additional arbitrary filter fields. */
  [key: string]: unknown;
}

/**
 * Envelope wrapping every domain event delivered to a plugin worker.
 *
 * @see PLUGIN_SPEC.md §16 — Event System
 */
export interface PluginEvent<TPayload = unknown> {
  /** Unique event identifier (UUID). */
  eventId: string;
  /** The event type (e.g. `"issue.created"`). */
  eventType: PluginEventType | `plugin.${string}`;
  /** ISO 8601 timestamp when the event occurred. */
  occurredAt: string;
  /** ID of the actor that caused the event, if applicable. */
  actorId?: string;
  /** Type of actor: `"user"`, `"agent"`, `"system"`, or `"plugin"`. */
  actorType?: "user" | "agent" | "system" | "plugin";
  /** Primary entity involved in the event. */
  entityId?: string;
  /** Type of the primary entity. */
  entityType?: string;
  /** UUID of the company this event belongs to. */
  companyId: string;
  /** Typed event payload. */
  payload: TPayload;
}

// ---------------------------------------------------------------------------
// Job context
// ---------------------------------------------------------------------------

/**
 * Context passed to a plugin job handler when the host triggers a scheduled run.
 *
 * @see PLUGIN_SPEC.md §13.6 — `runJob`
 */
export interface PluginJobContext {
  /** Stable job key matching the declaration in the manifest. */
  jobKey: string;
  /** UUID for this specific job run instance. */
  runId: string;
  /** What triggered this run. */
  trigger: "schedule" | "manual" | "retry";
  /** ISO 8601 timestamp when the run was scheduled to start. */
  scheduledAt: string;
}

// ---------------------------------------------------------------------------
// Tool run context
// ---------------------------------------------------------------------------

/**
 * Run context passed to a plugin tool handler when an agent invokes the tool.
 *
 * @see PLUGIN_SPEC.md §13.10 — `executeTool`
 */
export interface ToolRunContext {
  /** UUID of the agent invoking the tool. */
  agentId: string;
  /** UUID of the current agent run. */
  runId: string;
  /** UUID of the company the run belongs to. */
  companyId: string;
  /**
   * UUID of the project the run belongs to. Absent when the run is not
   * project-scoped — the host omits the field rather than substituting a
   * placeholder, so `undefined` means "unknown", never "any project".
   */
  projectId?: string;
  /**
   * The connection this call runs on. Present only for tools of a plugin
   * connector (`ctx.connectors.register`). The host resolves it from the
   * gateway session; tool arguments can never change it.
   */
  connection?: ToolRunConnection;
  /**
   * Cross-tenant artifact fetch client. The host authorizes on behalf of
   * the dispatching agent identified by `agentId` + `companyId`, not on
   * behalf of the plugin worker's tenant. Use this from inside a tool
   * handler to read attachments uploaded by an agent in another company.
   *
   * Injected by the worker RPC host when a tool handler runs; the
   * wire-format runContext carries identity fields only, so host-side
   * producers legitimately omit this field.
   *
   * @see {@link ToolRunContextArtifactsClient}
   */
  artifacts?: ToolRunContextArtifactsClient;
}

/**
 * Resolved artifact (attachment) bytes returned by
 * {@link ToolRunContextArtifactsClient.fetch}.
 */
export interface ToolRunContextArtifact {
  /** Raw attachment bytes. */
  bytes: Uint8Array;
  /** Original filename if known, otherwise `"attachment"`. */
  filename: string;
  /** MIME content type. */
  contentType: string;
  /** Total size in bytes. */
  byteSize: number;
}

/**
 * `runCtx.artifacts` — fetch attachment bytes on behalf of the dispatching
 * agent during a tool call.
 *
 * Authorization is performed against the **dispatching agent** (the agent
 * identified by this `ToolRunContext`), not against the plugin worker's own
 * tenant. The attachment is fetchable iff the dispatching agent has read
 * access to the attachment-owning company. This enables a Platform-tenant
 * worker to resolve a DPR-tenant attachment when a DPR agent dispatched the
 * tool call.
 *
 * The host validates the runContext server-side before returning bytes,
 * rate-limits per dispatching agent, and writes a six-field audit log entry
 * on every call (success or deny).
 */
export interface ToolRunContextArtifactsClient {
  /**
   * Fetch attachment bytes by ID.
   *
   * Returns `{ bytes, filename, contentType, byteSize }` on success.
   *
   * Throws on failure with a typed error code surfaced via JsonRpcCallError:
   * - `runcontext_invalid` — the runContext was not server-validated or has
   *   expired. Also surfaces if a worker tries to forge a runId.
   * - `forbidden` — the dispatching agent does not have read access to the
   *   attachment-owning company.
   * - `not_found` — the attachment does not exist OR the dispatching agent
   *   cannot see it (collapsed to a single error shape to prevent
   *   enumeration via timing/error-shape oracles).
   * - `rate_limited` — too many fetches from this dispatching agent (host
   *   enforces both a global per-agent ceiling and a per-(agent, attachment
   *   company) sub-bucket).
   *
   * @param attachmentId - The attachment UUID to fetch.
   * @returns Attachment bytes + metadata.
   */
  fetch(attachmentId: string): Promise<ToolRunContextArtifact>;

  /**
   * Store inbound bytes as a company-scoped Paperclip asset (the
   * inverse of {@link fetch}). Returns `{ attachmentId }` — the asset id, which
   * you pass to `issues.createComment`'s `attachmentIds` to surface the bytes
   * on a comment.
   *
   * Requires the `issue.attachments.create` capability (default-deny; declare
   * it in the manifest). The host:
   * - authorizes `companyId` against the dispatching/service scope (rejects
   *   cross-tenant writes with `forbidden`),
   * - enforces the human-upload size ceiling and a MIME allowlist (images,
   *   common documents, audio/voice); disallowed types throw `forbidden`,
   * - dedupes on `(companyId, sha256)` so retries converge (idempotent).
   *
   * Typed error codes via JsonRpcCallError: `runcontext_invalid`, `forbidden`,
   * `too_large`, `rate_limited`.
   *
   * @param input - target company, filename, MIME type, and raw bytes.
   * @returns `{ attachmentId }` — the created (or deduped) asset id.
   */
  create(input: ToolRunContextArtifactCreateInput): Promise<{ attachmentId: string }>;
}

/**
 * Input to {@link ToolRunContextArtifactsClient.create}.
 */
export interface ToolRunContextArtifactCreateInput {
  /** Target company UUID. Must match the dispatching/service scope. */
  companyId: string;
  /** Original filename (used for the stored asset's display name). */
  filename: string;
  /** MIME type; must be in the host's plugin-artifact allowlist. */
  mimeType: string;
  /** Raw bytes to store. */
  bytes: Uint8Array;
}

/**
 * `ctx.artifacts` — worker-level attachment client available on the full
 * {@link PluginContext}, not only inside a tool handler.
 *
 * Same method shape as {@link ToolRunContextArtifactsClient}, but reachable
 * from **service/background** code — a `setup()`-started loop (e.g. a
 * `getUpdates` long-poll), `onWebhook`, `onEvent`, or `runJob` — as well as
 * from tool dispatch. It takes no `runId`: the host backfills the active
 * run-context from the worker→host `paperclipInvocationId`
 * (`serviceScope` / `singleInFlightScope`), exactly as
 * {@link PluginSecretsClient.resolve} already does from these contexts.
 *
 * @see worker-ctx artifacts surface
 * @see messenger inbound media relay (the unblocked consumer)
 */
export interface PluginArtifactsClient {
  /**
   * Store inbound bytes as a company-scoped Paperclip asset, returning
   * `{ attachmentId }` for use in {@link PluginIssuesClient.createComment}'s
   * `attachmentIds`. Requires the `issue.attachments.create` capability
   * (default-deny). Host gates match {@link ToolRunContextArtifactsClient.create}:
   * company scope (cross-tenant writes throw `forbidden`), MIME allowlist, size
   * ceiling, and `(companyId, sha256)` dedupe (idempotent). Authorized from
   * `service`/`background` contexts (Gate 2) as well as tool dispatch.
   *
   * Typed error codes via JsonRpcCallError: `runcontext_invalid`, `forbidden`,
   * `too_large`, `rate_limited`.
   */
  create(input: ToolRunContextArtifactCreateInput): Promise<{ attachmentId: string }>;

  /**
   * Fetch attachment bytes by ID on behalf of the dispatching run-context.
   *
   * Works today from a **tool-dispatch** context. From a `service`/`background`
   * context the host currently rejects reads with `runcontext_invalid` — reads
   * are scoped to the dispatching agent; widening this is a separately
   * security-reviewed host change. This SDK surface is already correct
   * for both: no further SDK change is needed once that host change lands.
   */
  fetch(attachmentId: string): Promise<ToolRunContextArtifact>;
}

/**
 * A credential the host resolved for one connector call. It is valid for
 * that call only; the worker never reads the vault and never sees another
 * connection's credential.
 */
export interface ConnectionCredential {
  kind: "api_key";
  value: string;
}

/** The connection a plugin connector tool runs on. */
export interface ToolRunConnection {
  /** Connection id. */
  id: string;
  /** The app slug as declared in the manifest (not namespaced). */
  appSlug: string;
  /** The connection method key from the manifest. */
  methodKey: string;
  /** The grant whose credential the host resolved for this call. */
  grantId: string;
  /** Per-connection settings, validated against the method's `settingsSchema`. */
  settings: Record<string, unknown>;
  /** Present when the method authenticates. */
  credential?: ConnectionCredential;
}

/** The connection passed to `ctx.connectors.listTools`. */
export type ConnectorToolListConnection = Omit<ToolRunConnection, "grantId"> & { grantId?: string };

/** One tool a dynamic plugin connector offers for a connection. */
export interface ConnectorToolDescriptor {
  /** Lowercase letters, digits and underscores. */
  name: string;
  displayName?: string;
  description?: string;
  risk: "read" | "write" | "destructive";
  parametersSchema: Record<string, unknown>;
}

/** Tool run context for a plugin connector tool: `connection` is always present. */
export type ConnectorToolRunContext = ToolRunContext & { connection: ToolRunConnection };

/**
 * Result returned from a plugin tool handler.
 *
 * @see PLUGIN_SPEC.md §13.10 — `executeTool`
 */
export interface ToolResult {
  /** String content returned to the agent. Required for success responses. */
  content?: string;
  /** Structured data returned alongside or instead of string content. */
  data?: unknown;
  /** If present, indicates the tool call failed. */
  error?: string;
}

// ---------------------------------------------------------------------------
// Plugin entity store
// ---------------------------------------------------------------------------

/**
 * Input for creating or updating a plugin-owned entity.
 *
 * @see PLUGIN_SPEC.md §21.3 `plugin_entities`
 */
export interface PluginEntityUpsert {
  /** Plugin-defined entity type (e.g. `"linear-issue"`, `"github-pr"`). */
  entityType: string;
  /** Scope where this entity lives. */
  scopeKind: PluginStateScopeKind;
  /** Optional scope ID. */
  scopeId?: string;
  /** External identifier in the remote system (e.g. Linear issue ID). */
  externalId?: string;
  /** Human-readable title for display in the Paperclip UI. */
  title?: string;
  /** Optional status string. */
  status?: string;
  /** Full entity data blob. Must be JSON-serializable. */
  data: Record<string, unknown>;
}

/**
 * A plugin-owned entity record as returned by `ctx.entities.list()`.
 *
 * @see PLUGIN_SPEC.md §21.3 `plugin_entities`
 */
export interface PluginEntityRecord {
  /** UUID primary key. */
  id: string;
  /** Plugin-defined entity type. */
  entityType: string;
  /** Scope kind. */
  scopeKind: PluginStateScopeKind;
  /** Scope ID, if any. */
  scopeId: string | null;
  /** External identifier, if any. */
  externalId: string | null;
  /** Human-readable title. */
  title: string | null;
  /** Status string. */
  status: string | null;
  /** Full entity data. */
  data: Record<string, unknown>;
  /** ISO 8601 creation timestamp. */
  createdAt: string;
  /** ISO 8601 last-updated timestamp. */
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// Project workspace metadata (read-only via ctx.projects)
// ---------------------------------------------------------------------------

/**
 * Workspace metadata provided by the host. Plugins use this to resolve local
 * filesystem paths for file browsing, git, terminal, and process operations.
 *
 * @see PLUGIN_SPEC.md §7 — Project Workspaces
 * @see PLUGIN_SPEC.md §20 — Local Tooling
 */
export interface PluginWorkspace {
  /** UUID primary key. */
  id: string;
  /** UUID of the parent project. */
  projectId: string;
  /** Display name for this workspace. */
  name: string;
  /** Absolute filesystem path to the workspace directory. */
  path: string;
  /** Repository URL, when known. */
  repoUrl: string | null;
  /** Checkout/ref requested for the workspace, when known. */
  repoRef: string | null;
  /** Default comparison ref for workspace tooling, when known. */
  defaultRef: string | null;
  /** Whether this is the project's primary workspace. */
  isPrimary: boolean;
  /** ISO 8601 creation timestamp. */
  createdAt: string;
  /** ISO 8601 last-updated timestamp. */
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// Execution workspace metadata (read-only via ctx.executionWorkspaces)
// ---------------------------------------------------------------------------

/**
 * Plugin-safe execution workspace metadata provided by the host. This exposes
 * the local/repository coordinates plugins need for workspace tooling without
 * giving the SDK a host-owned diff engine.
 */
export interface PluginExecutionWorkspaceMetadata {
  /** UUID primary key. */
  id: string;
  /** UUID of the owning company. */
  companyId: string;
  projectId: string | null;
  /** UUID of the backing project workspace, when present. */
  projectWorkspaceId: string | null;
  /** Absolute filesystem path to the workspace when locally realized. */
  path: string | null;
  /** Current working directory for local workspace tooling. */
  cwd: string | null;
  /** Repository URL, when known. */
  repoUrl: string | null;
  /** Base ref configured for the workspace, when known. */
  baseRef: string | null;
  /** Branch name configured for the workspace, when known. */
  branchName: string | null;
  /** Host provider type for the realized workspace. */
  providerType: string | null;
  /** Provider metadata already safe for plugin consumption. */
  providerMetadata: Record<string, unknown> | null;
}

// ---------------------------------------------------------------------------
// Host API surfaces exposed via PluginContext
// ---------------------------------------------------------------------------

/**
 * `ctx.config` — read resolved operator configuration for this plugin.
 *
 * Plugin workers receive the resolved config at initialisation. Use `get()`
 * to access the current configuration at any time. The host calls
 * `configChanged` on the worker when the operator updates config at runtime.
 *
 * @see PLUGIN_SPEC.md §13.3 — `validateConfig`
 * @see PLUGIN_SPEC.md §13.4 — `configChanged`
 */
export interface PluginConfigClient {
  /**
   * Returns the resolved operator configuration for this plugin in a company.
   * When called during a host-scoped invocation, the host may derive the
   * companyId; otherwise callers must pass it explicitly.
   */
  get(companyId?: string): Promise<Record<string, unknown>>;
  /**
   * Fork-only background read: the company's effective plugin config
   * (company config row merged with the tenant `configOverrides` subtree),
   * for use OUTSIDE any dispatch (e.g. a `setup()`-started loop). The host
   * fail-closes unless the named company is genuinely provisioned for this
   * plugin install — it must hold a `plugin_config` row for it, and the
   * plugin must be installed and enabled for that company. Every denial
   * collapses to one opaque error, so a worker can only ever read config
   * for a company that configured THIS plugin.
   */
  getForServiceScope(companyId: string): Promise<Record<string, unknown>>;
}

export interface PluginLocalFolderProblem {
  code:
    | "not_configured"
    | "not_absolute"
    | "missing"
    | "not_directory"
    | "not_readable"
    | "not_writable"
    | "missing_directory"
    | "missing_file"
    | "path_traversal"
    | "symlink_escape"
    | "atomic_write_failed";
  message: string;
  path?: string;
}

export interface PluginLocalFolderStatus {
  folderKey: string;
  configured: boolean;
  path: string | null;
  realPath: string | null;
  access: "read" | "readWrite";
  readable: boolean;
  writable: boolean;
  requiredDirectories: string[];
  requiredFiles: string[];
  missingDirectories: string[];
  missingFiles: string[];
  healthy: boolean;
  problems: PluginLocalFolderProblem[];
  checkedAt: string;
}

export interface PluginLocalFolderConfigureInput {
  companyId: string;
  folderKey: string;
  path: string;
  access?: "read" | "readWrite";
  requiredDirectories?: string[];
  requiredFiles?: string[];
}

export interface PluginLocalFolderListOptions {
  relativePath?: string | null;
  recursive?: boolean;
  maxEntries?: number;
}

export interface PluginLocalFolderEntry {
  path: string;
  name: string;
  kind: "file" | "directory";
  size: number | null;
  modifiedAt: string | null;
}

export interface PluginLocalFolderListing {
  folderKey: string;
  relativePath: string | null;
  entries: PluginLocalFolderEntry[];
  truncated: boolean;
}

export interface PluginLocalFoldersClient {
  /** Manifest-declared local folders for this plugin. */
  declarations(): import("@paperclipai/shared").PluginLocalFolderDeclaration[];
  /** Persist a company-scoped local folder path after validating it. */
  configure(input: PluginLocalFolderConfigureInput): Promise<PluginLocalFolderStatus>;
  /** Check the stored folder readiness for a company and folder key. */
  status(companyId: string, folderKey: string): Promise<PluginLocalFolderStatus>;
  /** List entries below a configured folder after containment checks. */
  list(companyId: string, folderKey: string, options?: PluginLocalFolderListOptions): Promise<PluginLocalFolderListing>;
  /** Read a UTF-8 text file below a configured folder after containment checks. */
  readText(companyId: string, folderKey: string, relativePath: string): Promise<string>;
  /** Write a UTF-8 text file below a configured folder using atomic rename. */
  writeTextAtomic(
    companyId: string,
    folderKey: string,
    relativePath: string,
    contents: string,
  ): Promise<PluginLocalFolderStatus>;
  /** Delete a file below a configured folder after containment checks. Missing files are treated as already deleted. */
  deleteFile(companyId: string, folderKey: string, relativePath: string): Promise<PluginLocalFolderStatus>;
}

/**
 * `ctx.events` — subscribe to and emit Paperclip domain events.
 *
 * Requires `events.subscribe` capability for `on()`.
 * Requires `events.emit` capability for `emit()`.
 *
 * @see PLUGIN_SPEC.md §16 — Event System
 */
export interface PluginEventsClient {
  /** Read durable resource hooks. Requires events.subscribe and a company scope.
   * Creation is delivered first, then the remaining events in id order.
   * Prefer manifest resourceLifecycle + onResourceLifecycle for automatic delivery.
   * Manual consumers page using afterId and restart pagination to revisit unacknowledged events.
   * Events repeat until acknowledged; use a company-scoped provider idempotency key.
   */
  listLifecycle(companyId: string, limit?: number, afterId?: string): Promise<ResourceLifecycleEvent[]>;
  /** Acknowledge only after the provider operation succeeds. */
  acknowledgeLifecycle(companyId: string, eventId: string): Promise<void>;
  /**
   * Subscribe to a core Paperclip domain event or a plugin-namespaced event.
   *
   * @param name - Event type, e.g. `"issue.created"` or `"plugin.@acme/linear.sync-done"`
   * @param fn - Async event handler
   */
  on(name: PluginEventType | `plugin.${string}`, fn: (event: PluginEvent) => Promise<void>): () => void;

  /**
   * Subscribe to an event with an optional server-side filter.
   *
   * @param name - Event type
   * @param filter - Server-side filter evaluated before dispatching to the worker
   * @param fn - Async event handler
   * @returns An unsubscribe function that removes the handler
   */
  on(name: PluginEventType | `plugin.${string}`, filter: EventFilter, fn: (event: PluginEvent) => Promise<void>): () => void;

  /**
   * Emit a plugin-namespaced event. Other plugins with `events.subscribe` can
   * subscribe to it using `"plugin.<pluginId>.<eventName>"`.
   *
   * Requires the `events.emit` capability.
   *
   * Plugin-emitted events are automatically namespaced: if the plugin ID is
   * `"acme.linear"` and the event name is `"sync-done"`, the full event type
   * becomes `"plugin.acme.linear.sync-done"`.
   *
   * @see PLUGIN_SPEC.md §16.2 — Plugin-to-Plugin Events
   *
   * @param name - Bare event name (e.g. `"sync-done"`)
   * @param companyId - UUID of the company this event belongs to
   * @param payload - JSON-serializable event payload
   */
  emit(name: string, companyId: string, payload: unknown): Promise<void>;
}

export type ResourceLifecycleEvent = {
  /** Native private credentials for this plugin/project. Only supplied to automatic
   * project lifecycle callbacks with projects.instance-secrets. Never expose to UI. */
  instanceSecrets?: Record<string, string>;
  id: string;
  companyId: string;
  resourceId: string;
  createdAt: string;
} & (
  | { resourceType: "agent"; action: "create" | "pause" | "resume" | "terminate" }
  | { resourceType: "project"; action: "create" | "update" | "archive" | "delete" }
  | { resourceType: "agent_runtime"; action: "update" | "delete" }
);

/** Return acknowledged only after durable effects finish. Retry unfinished work;
 * defer when configuration is missing (replayed on configuration changes or startup).
 * Both retry and deferred leave the event unacknowledged.
 */
export interface ResourceLifecycleResult {
  eventId: string;
  status: "acknowledged" | "retry" | "deferred";
  /** Project-only patch, saved atomically with acknowledgment. Null removes a key.
   * Up to 16 lowercase snake_case keys, each value at most 128 KiB. */
  instanceSecrets?: Record<string, string | null>;
}

/**
 * `ctx.jobs` — register handlers for scheduled jobs declared in the manifest.
 *
 * Requires `jobs.schedule` capability.
 *
 * @see PLUGIN_SPEC.md §17 — Scheduled Jobs
 */
export interface PluginJobsClient {
  /**
   * Register a handler for a scheduled job.
   *
   * The `key` must match a `jobKey` declared in the plugin manifest.
   * The host calls this handler according to the job's declared `schedule`.
   *
   * @param key - Job key matching the manifest declaration
   * @param fn - Async job handler
   */
  register(key: string, fn: (job: PluginJobContext) => Promise<void>): void;
}

/**
 * A runtime launcher registration uses the same declaration shape as a
 * manifest launcher entry.
 */
export type PluginLauncherRegistration = PluginLauncherDeclaration;

/**
 * `ctx.launchers` — register launcher declarations at runtime.
 */
export interface PluginLaunchersClient {
  /**
   * Register launcher metadata for host discovery.
   *
   * If a launcher with the same id is registered more than once, the latest
   * declaration replaces the previous one.
   */
  register(launcher: PluginLauncherRegistration): void;
}

export interface PluginDatabaseClient {
  /** Host-derived PostgreSQL schema name for this plugin's namespace. */
  namespace: string;

  /** Run a restricted SELECT against the plugin namespace and whitelisted core tables. */
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;

  /** Run a restricted INSERT, UPDATE, or DELETE against the plugin namespace. */
  execute(sql: string, params?: unknown[]): Promise<{ rowCount: number }>;
}

/**
 * Permitted body shapes for `ctx.http.fetch`. Widened beyond
 * `RequestInit.body` so plugins can pass binary payloads (FormData,
 * Uint8Array, ArrayBuffer, Buffer) end-to-end without manual base64
 * plumbing through the worker→host RPC.
 */
export type PluginHttpFetchBody =
  | string
  | Uint8Array
  | ArrayBuffer
  | Buffer
  | FormData;

/**
 * `RequestInit`-shaped options accepted by `ctx.http.fetch`. Mirrors the
 * fields the SDK forwards over the worker→host RPC, but with a widened
 * `body` type to accept binary/multipart payloads.
 */
export interface PluginHttpFetchInit {
  method?: string;
  headers?: HeadersInit;
  body?: PluginHttpFetchBody | null;
}

/**
 * `ctx.http` — make outbound HTTP requests.
 *
 * Requires `http.outbound` capability.
 *
 * @see PLUGIN_SPEC.md §15.1 — Capabilities: Runtime/Integration
 */
export interface PluginHttpClient {
  /**
   * Perform an outbound HTTP request.
   *
   * The host enforces `http.outbound` capability before allowing the call.
   * Plugins may also use standard Node `fetch` or other libraries directly —
   * this client exists for host-managed tracing and audit logging.
   *
   * The `init.body` field accepts strings as well as binary/multipart
   * payloads (`Uint8Array`, `ArrayBuffer`, `Buffer`, `FormData`). Binary
   * bodies travel as base64 over the worker→host RPC and are decoded back
   * to bytes before they hit the wire, so byte-exact payloads (e.g.
   * gzip-compressed JSON, gcode uploads) round-trip without corruption.
   *
   * When `init.body instanceof FormData` and the caller did not set a
   * `Content-Type` header, the SDK fills in
   * `multipart/form-data; boundary=<boundary>` to match what `fetch()`
   * would emit natively.
   *
   * @param url - Target URL
   * @param init - Standard `RequestInit`-shaped options; see
   *               {@link PluginHttpFetchInit} for the widened `body` type.
   * @returns The response
   */
  fetch(url: string, init?: PluginHttpFetchInit): Promise<Response>;
}

/**
 * `ctx.secrets` — resolve secret references.
 *
 * Requires `secrets.read-ref` capability.
 *
 * Plugins store shared `{ type: "secret_ref", secretId, version? }` bindings in
 * company-scoped config. This client resolves a bound ref through the
 * Paperclip secret provider system at execution time.
 *
 * Resolution is scoped to the **dispatching company** of the active tool call:
 * the host re-derives the company from the `runId` you pass (never from the
 * worker) and authorizes the ref against that company's
 * `company_secret_bindings`. Resolution is therefore only possible from inside
 * a tool handler, where `runCtx.runId` is available. Calls without a valid
 * active-dispatch `runId` fail closed.
 *
 * @see PLUGIN_SPEC.md §22 — Secrets
 */
export interface PluginSecretsClient {
  /**
   * Resolve a secret reference to its current value, scoped to the dispatching
   * company of the active tool call.
   *
   * The reference must be the shared `secret_ref` object shape from plugin
   * config. Legacy string UUID references fail closed. Pass `runCtx.runId`
   * (via `options.runId`) so the host can authorize resolution against the
   * dispatching company.
   *
   * Secret values are resolved at call time and must never be cached or
   * written to logs, config, or other persistent storage.
   *
   * Throws a typed error (surfaced via JsonRpcCallError):
   * - `invalid_ref` — the ref is not a well-formed secret UUID.
   * - `runcontext_invalid` — no active dispatch for this `runId` (e.g. called
   *   outside a tool handler, or a forged/expired `runId`).
   * - `not_found` — the ref is not bound for the dispatching company, does not
   *   exist, or cannot be resolved (collapsed to one shape to prevent
   *   cross-company existence enumeration).
   * - `rate_limited` — too many resolutions from this dispatching agent.
   *
   * @param secretRef - The secret reference object from plugin config.
   * @param options.runId - The `runCtx.runId` of the active tool dispatch,
   *   when resolving from inside a tool handler.
   * @returns The resolved secret value.
   */
  resolve(
    secretRef: string | EnvSecretRefBinding,
    options?: { runId?: string; companyId?: string; configPath?: string },
  ): Promise<string>;

  /**
   * Fork-only background resolve for a worker-lifetime service context
   * (a `setup()`-started loop or background dispatch — e.g. the messenger
   * poll loop's bot token). The company is NEVER supplied by the caller: the
   * host derives it from the secret binding, refuses ambiguous cross-company
   * bindings, rate-limits per plugin, and requires the host-minted service
   * scope, so this only ever resolves a secret the plugin is genuinely bound
   * to outside any dispatch.
   *
   * @param secretRef - The secret reference object from plugin config.
   * @param options.configPath - Optional config path for binding
   *   disambiguation, mirroring {@link resolve}.
   * @returns The resolved secret value.
   */
  resolveService(
    secretRef: string | EnvSecretRefBinding,
    options?: { configPath?: string },
  ): Promise<string>;

  /**
   * Exchange a resolved secret plaintext for an opaque **borrowed handle**
   * (`vault-handle://<runId>/<128-bit-id>`) — Control 2.
   *
   * Return the handle to the agent INSTEAD of the plaintext. The host keeps the
   * real value in a per-run vault and substitutes it back in only at the
   * worker-dispatch edge of a downstream tool call, so the transcript and the
   * persisted call record only ever contain the handle, never the secret. The
   * value is also registered with the Control-1 value-exact redactor.
   *
   * Fail-closed: on any error, do NOT fall back to returning plaintext.
   *
   * Throws the same typed errors as {@link resolve} (`runcontext_invalid`,
   * `rate_limited`, …) when minting is refused.
   *
   * @param value - The resolved secret plaintext to borrow.
   * @param runId - The `runCtx.runId` of the active tool dispatch.
   * @param secretRef - Optional UUID of the secret being borrowed.
   *   When given, the host captures the secret's per-company binding egress
   *   allowlist onto the handle at mint time so downstream egress is gated to
   *   operator-approved destinations. The allowlist is always derived host-side
   *   from the binding row — naming the ref never lets the worker set it.
   * @returns The opaque borrowed handle string.
   */
  mintHandle(value: string, runId: string, secretRef?: string): Promise<string>;
}

/**
 * Input for writing a plugin activity log entry.
 *
 * @see PLUGIN_SPEC.md §21.4 — Activity Log Changes
 */
export interface PluginActivityLogEntry {
  /** UUID of the company this activity belongs to. Required for auditing. */
  companyId: string;
  /** Human-readable description of the activity. */
  message: string;
  /** Optional entity type this activity relates to. */
  entityType?: string;
  /** Optional entity ID this activity relates to. */
  entityId?: string;
  /** Optional additional metadata. */
  metadata?: Record<string, unknown>;
}

/**
 * `ctx.activity` — write plugin-originated activity log entries.
 *
 * Requires `activity.log.write` capability.
 *
 * @see PLUGIN_SPEC.md §21.4 — Activity Log Changes
 */
export interface PluginActivityClient {
  /**
   * Write an activity log entry attributed to this plugin.
   *
   * The host writes the entry with `actor_type = plugin` and
   * `actor_id = <pluginId>`.
   *
   * @param entry - The activity log entry to write
   */
  log(entry: PluginActivityLogEntry): Promise<void>;
}

/**
 * `ctx.environmentTasks` — status reporting for this plugin's Runner tasks.
 *
 * Requires `environment.drivers.register`.
 */
export interface PluginEnvironmentTasksClient {
  /**
   * Report the startup stage of one of this plugin's Runner tasks while the
   * host waits for an environment task operation on that task (for example
   * `starting_environment` while a stopped machine starts during `submit`).
   *
   * The board shows the reported stage only for the rest of that operation.
   * When it returns, the host's own stage for the run shows again. The host
   * ignores a report outside such an operation, for another plugin's task, or
   * after the run's agent turn has started. It never fails the operation.
   */
  reportStartupStage(input: { taskId: string; stage: RunStartupStage }): Promise<void>;
}

/**
 * `ctx.state` — read and write plugin-scoped key-value state.
 *
 * Each plugin gets an isolated namespace: state written by plugin A can never
 * be read or overwritten by plugin B. Within a plugin, state is partitioned by
 * a five-part composite key: `(pluginId, scopeKind, scopeId, namespace, stateKey)`.
 *
 * **Scope kinds**
 *
 * | `scopeKind` | `scopeId` | Typical use |
 * |-------------|-----------|-------------|
 * | `"instance"` | omit | Global flags, last full-sync timestamps |
 * | `"company"` | company UUID | Per-company sync cursors |
 * | `"project"` | project UUID | Per-project settings, branch tracking |
 * | `"project_workspace"` | workspace UUID | Per-workspace state |
 * | `"agent"` | agent UUID | Per-agent memory |
 * | `"issue"` | issue UUID | Idempotency keys, linked external IDs |
 * | `"goal"` | goal UUID | Per-goal progress |
 * | `"run"` | run UUID | Per-run checkpoints |
 *
 * **Namespaces**
 *
 * The optional `namespace` field (default: `"default"`) lets you group related
 * keys within a scope without risking collisions between different logical
 * subsystems inside the same plugin.
 *
 * **Security**
 *
 * Never store resolved secret values. Store only secret references and resolve
 * them at call time via `ctx.secrets.resolve()`.
 *
 * @example
 * ```ts
 * // Instance-global flag
 * await ctx.state.set({ scopeKind: "instance", stateKey: "schema-version" }, 2);
 *
 * // Idempotency key per issue
 * const synced = await ctx.state.get({ scopeKind: "issue", scopeId: issueId, stateKey: "synced-to-linear" });
 * if (!synced) {
 *   await syncToLinear(issueId);
 *   await ctx.state.set({ scopeKind: "issue", scopeId: issueId, stateKey: "synced-to-linear" }, true);
 * }
 *
 * // Per-project, namespaced for two integrations
 * await ctx.state.set({ scopeKind: "project", scopeId: projectId, namespace: "linear", stateKey: "cursor" }, cursor);
 * await ctx.state.set({ scopeKind: "project", scopeId: projectId, namespace: "github", stateKey: "last-event" }, eventId);
 * ```
 *
 * `plugin.state.read` capability required for `get()`.
 * `plugin.state.write` capability required for `set()` and `delete()`.
 *
 * SECURITY (company scope): `scopeKind: "company"` keys state by a company id.
 * Every company-scoped `get()` / `set()` / `delete()` is reach-checked
 * server-side — the named company must be one the plugin is genuinely
 * provisioned for (installed, enabled, and not company-disabled) — and a
 * missing/empty `scopeId` is rejected rather than served as the unkeyed
 * fallback partition. Calls naming any other company fail closed.
 *
 * @see PLUGIN_SPEC.md §21.3 `plugin_state`
 */
export interface PluginStateClient {
  /**
   * Read a state value.
   *
   * Returns the stored JSON value as-is, or `null` if no entry has been set
   * for this scope+key combination. Falsy values (`false`, `0`, `""`) are
   * returned correctly and are not confused with "not set".
   *
   * @param input - Scope key identifying the entry to read
   * @returns The stored JSON value, or `null` if no value has been set
   */
  get(input: ScopeKey): Promise<unknown>;

  /**
   * Write a state value. Creates the row if it does not exist; replaces it
   * atomically (upsert) if it does. Safe to call concurrently.
   *
   * Any JSON-serializable value is accepted: objects, arrays, strings,
   * numbers, booleans, and `null`.
   *
   * @param input - Scope key identifying the entry to write
   * @param value - JSON-serializable value to store
   */
  set(input: ScopeKey, value: unknown): Promise<void>;

  /**
   * Delete a state value. No-ops silently if the entry does not exist
   * (idempotent by design — safe to call without prior `get()`).
   *
   * @param input - Scope key identifying the entry to delete
   */
  delete(input: ScopeKey): Promise<void>;
}

/**
 * `ctx.entities` — create and query plugin-owned entity records.
 *
 * @see PLUGIN_SPEC.md §21.3 `plugin_entities`
 */
export interface PluginEntitiesClient {
  /**
   * Create or update a plugin entity record (upsert by `externalId` within
   * the given scope, or by `id` if provided).
   *
   * @param input - Entity data to upsert
   */
  upsert(input: PluginEntityUpsert): Promise<PluginEntityRecord>;

  /**
   * Query plugin entity records.
   *
   * @param query - Filter criteria
   * @returns Matching entity records
   */
  list(query: PluginEntityQuery): Promise<PluginEntityRecord[]>;
}

/**
 * `ctx.projects` — read project and workspace metadata.
 *
 * Requires `projects.read` capability.
 * Requires `project.workspaces.read` capability for workspace operations.
 *
 * @see PLUGIN_SPEC.md §7 — Project Workspaces
 */
export interface PluginProjectSnapshot {
  projectId: string;
  workspaces: PluginWorkspace[];
  entity: PluginEntityRecord | null;
  instanceSecrets: Record<string, string>;
}

export interface PluginProjectsClient {
  /** Transient GitHub credential for a stored repository in the current host-issued
   * lifecycle/workspace invocation. Requires projects.git-credentials. Never persist or log. */
  resolveGitCredential(projectId: string, workspaceId: string, companyId: string): Promise<string | null>;
  /** Trusted worker access to this plugin’s native project credentials.
   * Requires projects.instance-secrets; never expose via UI/data handlers. */
  getInstanceSecrets(projectId: string, companyId: string): Promise<Record<string, string>>;
  /** Read authorized project workspaces, instance secrets and one plugin-owned entity per project.
   * Missing or changing projects reject the batch. Null means the host does not support this method.
   * Keep the result in the trusted worker. */
  readSnapshots(projectIds: string[], companyId: string, entityType: string): Promise<PluginProjectSnapshot[] | null>;

  /**
   * List projects visible to the plugin.
   *
   * Requires the `projects.read` capability.
   */
  list(input: { companyId: string; limit?: number; offset?: number }): Promise<Project[]>;

  /**
   * Get a single project by ID.
   *
   * Requires the `projects.read` capability.
   */
  get(projectId: string, companyId: string): Promise<Project | null>;

  /**
   * List all workspaces attached to a project.
   *
   * @param projectId - UUID of the project
   * @param companyId - UUID of the company that owns the project
   * @returns All workspaces for the project, ordered with primary first
   */
  listWorkspaces(projectId: string, companyId: string): Promise<PluginWorkspace[]>;

  /**
   * Get the primary workspace for a project.
   *
   * @param projectId - UUID of the project
   * @param companyId - UUID of the company that owns the project
   * @returns The primary workspace, or `null` if no workspace is configured
   */
  getPrimaryWorkspace(projectId: string, companyId: string): Promise<PluginWorkspace | null>;

  /**
   * Resolve the primary workspace for an issue by looking up the issue's
   * project and returning its primary workspace.
   *
   * This is a convenience method that combines `issues.get()` and
   * `getPrimaryWorkspace()` in a single RPC call.
   *
   * @param issueId - UUID of the issue
   * @param companyId - UUID of the company that owns the issue
   * @returns The primary workspace for the issue's project, or `null` if
   *   the issue has no project or the project has no workspace
   *
   * @see PLUGIN_SPEC.md §20 — Local Tooling
   */
  getWorkspaceForIssue(issueId: string, companyId: string): Promise<PluginWorkspace | null>;

  /** Resolve and reconcile manifest-declared plugin-managed projects by stable key. Requires `projects.managed`. */
  managed: {
    get(projectKey: string, companyId: string): Promise<PluginManagedProjectResolution>;
    reconcile(projectKey: string, companyId: string): Promise<PluginManagedProjectResolution>;
    reset(projectKey: string, companyId: string): Promise<PluginManagedProjectResolution>;
  };
}

/**
 * `ctx.executionWorkspaces` — read execution workspace metadata.
 *
 * Requires `execution.workspaces.read`.
 */
export interface PluginExecutionWorkspacesClient {
  /**
   * Return plugin-safe metadata for an execution workspace. The host enforces
   * company access before returning any workspace coordinates.
   */
  get(workspaceId: string, companyId: string): Promise<PluginExecutionWorkspaceMetadata | null>;
}

/**
 * `ctx.routines` — resolve and reconcile plugin-managed Paperclip routines.
 *
 * Requires `routines.managed` capability.
 */
export interface PluginRoutinesClient {
  managed: {
    get(routineKey: string, companyId: string): Promise<PluginManagedRoutineResolution>;
    reconcile(
      routineKey: string,
      companyId: string,
      overrides?: { assigneeAgentId?: string | null; projectId?: string | null },
    ): Promise<PluginManagedRoutineResolution>;
    reset(
      routineKey: string,
      companyId: string,
      overrides?: { assigneeAgentId?: string | null; projectId?: string | null },
    ): Promise<PluginManagedRoutineResolution>;
    update(
      routineKey: string,
      companyId: string,
      patch: { status?: string },
    ): Promise<Routine>;
    run(
      routineKey: string,
      companyId: string,
      overrides?: { assigneeAgentId?: string | null; projectId?: string | null },
    ): Promise<RoutineRun>;
  };
}

/**
 * `ctx.skills` — resolve and reconcile plugin-managed company skills.
 *
 * Requires `skills.managed` capability.
 */
export interface PluginSkillsClient {
  managed: {
    get(skillKey: string, companyId: string): Promise<PluginManagedSkillResolution>;
    reconcile(skillKey: string, companyId: string): Promise<PluginManagedSkillResolution>;
    reset(skillKey: string, companyId: string): Promise<PluginManagedSkillResolution>;
  };
}

/**
 * `ctx.data` — register `getData` handlers that back `usePluginData()` in the
 * plugin's frontend components.
 *
 * The plugin's UI calls `usePluginData(key, params)` which routes through the
 * host bridge to the worker's registered handler.
 *
 * @see PLUGIN_SPEC.md §13.8 — `getData`
 */
export interface PluginDataClient {
  /**
   * Register a handler for a plugin-defined data key.
   *
   * @param key - Stable string identifier for this data type (e.g. `"sync-health"`)
   * @param handler - Async function that receives request params and returns JSON-serializable data
   */
  register(key: string, handler: (params: Record<string, unknown>) => Promise<unknown>): void;
}

/**
 * `ctx.actions` — register `performAction` handlers that back
 * `usePluginAction()` in the plugin's frontend components.
 *
 * @see PLUGIN_SPEC.md §13.9 — `performAction`
 */
export interface PluginActionsClient {
  /**
   * Register a handler for a plugin-defined action key.
   *
   * @param key - Stable string identifier for this action (e.g. `"resync"`)
   * @param handler - Async function that receives action params plus immutable host actor context and returns a result
   */
  register(
    key: string,
    handler: (params: Record<string, unknown>, context: PluginPerformActionContext) => Promise<unknown>,
  ): void;
}

/**
 * `ctx.tools` — register handlers for agent tools declared in the manifest.
 *
 * Requires `agent.tools.register` capability.
 *
 * Tool names are automatically namespaced by plugin ID at runtime.
 *
 * @see PLUGIN_SPEC.md §11 — Agent Tools
 */
export interface PluginToolsClient {
  /**
   * Register a handler for a plugin-contributed agent tool.
   *
   * @param name - Tool name matching the manifest declaration (without namespace prefix)
   * @param declaration - Tool metadata (displayName, description, parametersSchema)
   * @param fn - Async handler that executes the tool
   */
  register(
    name: string,
    declaration: Pick<PluginToolDeclaration, "displayName" | "description" | "parametersSchema">,
    fn: (params: unknown, runCtx: ToolRunContext) => Promise<ToolResult>,
  ): void;
}

/**
 * `ctx.connectors` — serve the tools of connectors this plugin declares in
 * `apps` with `transport: "plugin"`.
 *
 * Requires the `connectors.provide` capability. Declaring a connector grants
 * no tools: agents get them only from a connection installed for them or for
 * the whole company, exactly like built-in connectors.
 */
export interface PluginConnectorsClient {
  /**
   * Register the handler for one tool of a plugin connector. Every static
   * tool in the manifest needs a handler before `setup` returns, or the worker
   * fails to start.
   *
   * @param appSlug - App slug as declared in the manifest
   * @param toolName - Tool name (`[a-z0-9_]`)
   * @param fn - Handler. `runCtx.connection` identifies the connection, its
   *   settings and the credential the host resolved for this call.
   */
  register(
    appSlug: string,
    toolName: string,
    fn: (params: unknown, runCtx: ConnectorToolRunContext) => Promise<ToolResult>,
  ): void;
  /**
   * Provide the tool list of a `tools: { kind: "dynamic" }` connector for one
   * connection. The host caches the result in the connection's catalog and
   * refreshes it on connect, on settings change and on request.
   */
  listTools(
    appSlug: string,
    fn: (connection: ConnectorToolListConnection) => Promise<ConnectorToolDescriptor[]>,
  ): void;
}

/**
 * `ctx.logger` — structured logging from the plugin worker.
 *
 * Log output is captured by the host, stored, and surfaced in the plugin
 * health dashboard.
 *
 * @see PLUGIN_SPEC.md §26.1 — Logging
 */
export interface PluginLogger {
  /** Log an informational message. */
  info(message: string, meta?: Record<string, unknown>): void;
  /** Log a warning. */
  warn(message: string, meta?: Record<string, unknown>): void;
  /** Log an error. */
  error(message: string, meta?: Record<string, unknown>): void;
  /** Log a debug message (may be suppressed in production). */
  debug(message: string, meta?: Record<string, unknown>): void;
}

// ---------------------------------------------------------------------------
// Plugin tracer
// ---------------------------------------------------------------------------

/**
 * `ctx.tracer` — a minimal, OpenTelemetry-free span contract. The plugin worker
 * builds a real span through this surface; the host records it through the real
 * tracer. The shape is a subset of the `@opentelemetry/api` `Span` shape, so the
 * plugin SDK never imports `@opentelemetry/api`.
 *
 * A span with no active host trace context is a no-op: it accepts the calls and
 * ends without an effect. So a lifecycle hook can always open a span, and the
 * span records nothing until tracing is on.
 */
export interface PluginSpan {
  /** Set one bounded attribute. The host re-clamps every attribute at its trust
   * boundary, so an out-of-allowlist attribute never reaches a recorded span. */
  setAttribute(key: string, value: string | number | boolean): void;
  /** Set the span status. The host maps it onto the recorded span. */
  setStatus(status: { code: number; message?: string }): void;
  /** End the span. The worker sends the span data to the host once, here. */
  end(): void;
}

/**
 * `ctx.tracer` — a minimal, OpenTelemetry-free tracer contract. The plugin uses
 * it the same way as `ctx.logger`. The default is a no-op that never throws, so
 * a plugin span changes nothing until the host injects a live tracer and an
 * active host trace context.
 */
export interface PluginTracer {
  /** Invocation-wide monotonic clock anchored to epoch milliseconds. */
  now?(): number;
  isRecording?(): boolean;
  /** Completed bounded timing receipt; the host validates times and parentage. */
  recordSpan?(span: import("./protocol.js").PluginSpanRecord): void;
  /** Invocation-scoped nesting; absent on older hosts. No additional IPC per child. */
  withSpan?<T>(name: string, work: () => T | Promise<T>, attributes?: Record<string, string | number | boolean>): Promise<T>;
  /** Start one span. `options.attributes` seeds the span attributes. */
  startSpan(
    name: string,
    options?: { attributes?: Record<string, string | number | boolean> },
  ): PluginSpan;
}

/** A shared no-op span. It satisfies the span contract and does nothing, so a
 * plugin with no injected tracer changes no behavior. */
export const NOOP_PLUGIN_SPAN: PluginSpan = {
  setAttribute() {},
  setStatus() {},
  end() {},
};

/** The default tracer. It opens no real span, so a lifecycle hook that wraps
 * work in a span behaves exactly as before when no live tracer is injected. */
export const NOOP_PLUGIN_TRACER: PluginTracer = {
  startSpan: () => NOOP_PLUGIN_SPAN,
};

// ---------------------------------------------------------------------------
// Plugin metrics
// ---------------------------------------------------------------------------

/**
 * `ctx.metrics` — write plugin-contributed metrics.
 *
 * Requires `metrics.write` capability.
 *
 * @see PLUGIN_SPEC.md §15.1 — Capabilities: Data Write
 */
export interface PluginMetricsClient {
  /**
   * Write a numeric metric data point.
   *
   * @param name - Metric name (plugin-namespaced by the host)
   * @param value - Numeric value
   * @param tags - Optional key-value tags for filtering
   */
  write(name: string, value: number, tags?: Record<string, string>): Promise<void>;
}

/**
 * `ctx.telemetry` — emit plugin-scoped telemetry to the host's external
 * telemetry pipeline.
 *
 * Requires `telemetry.track` capability.
 */
export interface PluginTelemetryClient {
  /**
   * Track a plugin telemetry event.
   *
   * The host prefixes the final event name as `plugin.<pluginId>.<eventName>`
   * before forwarding it to the shared telemetry client.
   *
   * @param eventName - Bare plugin event slug (for example `"sync_completed"`)
   * @param dimensions - Optional structured dimensions
   */
  track(
    eventName: string,
    dimensions?: Record<string, string | number | boolean>,
  ): Promise<void>;
}

/**
 * `ctx.companies` — read company metadata.
 *
 * Requires `companies.read` capability.
 */
export interface PluginCompaniesClient {
  /**
   * List companies visible to this plugin.
   */
  list(input?: { limit?: number; offset?: number }): Promise<Company[]>;

  /**
   * Get one company by ID.
   */
  get(companyId: string): Promise<Company | null>;
}

/**
 * `ctx.issues.documents` — read and write issue documents.
 *
 * Requires:
 * - `issue.documents.read` for `list` and `get`
 * - `issue.documents.write` for `upsert` and `delete`
 *
 * @see PLUGIN_SPEC.md §14 — SDK Surface
 */
export interface PluginIssueDocumentsClient {
  /**
   * List all documents attached to an issue.
   *
   * Returns summary metadata (id, key, title, format, timestamps) without
   * the full document body. Use `get()` to fetch a specific document's body.
   *
   * Requires the `issue.documents.read` capability.
   */
  list(issueId: string, companyId: string): Promise<IssueDocumentSummary[]>;

  /**
   * Get a single document by key, including its full body content.
   *
   * Returns `null` if no document exists with the given key.
   *
   * Requires the `issue.documents.read` capability.
   *
   * @param issueId - UUID of the issue
   * @param key - Document key (e.g. `"plan"`, `"design-spec"`)
   * @param companyId - UUID of the company
   */
  get(issueId: string, key: string, companyId: string): Promise<IssueDocument | null>;

  /**
   * Create or update a document on an issue.
   *
   * If a document with the given key already exists, it is updated and a new
   * revision is created. If it does not exist, it is created.
   *
   * Requires the `issue.documents.write` capability.
   *
   * @param input - Document data including issueId, key, body, and optional title/format/changeSummary
   */
  upsert(input: {
    issueId: string;
    key: string;
    body: string;
    companyId: string;
    title?: string;
    format?: string;
    changeSummary?: string;
  }): Promise<IssueDocument>;

  /**
   * Delete a document and all its revisions.
   *
   * No-ops silently if the document does not exist (idempotent).
   *
   * Requires the `issue.documents.write` capability.
   *
   * @param issueId - UUID of the issue
   * @param key - Document key to delete
   * @param companyId - UUID of the company
   */
  delete(issueId: string, key: string, companyId: string): Promise<void>;
}

/**
 * Who a plugin issue write is attributed to. The host checks every id a plugin
 * sends and rejects the whole call (nothing is written, nobody is woken) when a
 * check fails. Omit an id, or pass `null`, to name nobody. While the worker
 * handles an agent's tool call or `performAction`, the host still records that
 * agent as the creator of a new issue and the author of a new comment, whatever
 * ids the plugin sends.
 */
export interface PluginIssueMutationActor {
  /**
   * Agent that initiated the plugin operation. The host accepts only:
   * - the agent of the current invocation (the agent whose tool call or
   *   `performAction` the worker is handling), in the same company, or
   * - an agent this plugin manages in that company (`ctx.agents.managed`).
   *
   * A scoped API route (`onApiRequest`) has no invoking agent, so only a managed
   * agent is accepted there.
   */
  actorAgentId?: string | null;
  /**
   * Board user that initiated the plugin operation. Requires the
   * `issue.comments.create_human_attributed` capability, and the user must be an
   * active, non-viewer member of the company.
   */
  actorUserId?: string | null;
  /** Heartbeat run that initiated the operation. Required for checkout-aware agent actions. */
  actorRunId?: string | null;
}

export interface PluginIssueRelationSummary {
  blockedBy: IssueRelationIssueSummary[];
  blocks: IssueRelationIssueSummary[];
}

export interface PluginIssueRelationsClient {
  /** Read blocker relationships for an issue. Requires `issue.relations.read`. */
  get(issueId: string, companyId: string): Promise<PluginIssueRelationSummary>;
  /** Replace the issue's blocked-by relation set. Requires `issue.relations.write`. */
  setBlockedBy(
    issueId: string,
    blockedByIssueIds: string[],
    companyId: string,
    actor?: PluginIssueMutationActor,
  ): Promise<PluginIssueRelationSummary>;
  /** Add one or more blockers while preserving existing blockers. Requires `issue.relations.write`. */
  addBlockers(
    issueId: string,
    blockerIssueIds: string[],
    companyId: string,
    actor?: PluginIssueMutationActor,
  ): Promise<PluginIssueRelationSummary>;
  /** Remove one or more blockers while preserving all other blockers. Requires `issue.relations.write`. */
  removeBlockers(
    issueId: string,
    blockerIssueIds: string[],
    companyId: string,
    actor?: PluginIssueMutationActor,
  ): Promise<PluginIssueRelationSummary>;
}

export interface PluginIssueCheckoutOwnership {
  issueId: string;
  status: Issue["status"];
  assigneeAgentId: string | null;
  checkoutRunId: string | null;
  adoptedFromRunId: string | null;
}

export interface PluginIssueWakeupResult {
  queued: boolean;
  runId: string | null;
}

/** Hard caps for `issues.listWakeupRequests`. */
export const PLUGIN_WAKEUP_REQUESTS_MAX_ISSUE_IDS = 200;
export const PLUGIN_WAKEUP_REQUESTS_MAX_ROWS = 1000;
export const PLUGIN_WAKEUP_REQUESTS_DEFAULT_STATUSES = ["queued", "deferred_issue_execution"] as const;

/**
 * Allow-listed view of one `agent_wakeup_requests` row. Payload, context
 * snapshot, idempotency key, actor ids and error text are never exposed.
 */
export interface PluginIssueWakeupRequest {
  id: string;
  issueId: string;
  agentId: string;
  status: string;
  reason: string | null;
  source: string;
  requestedAt: string;
}

export interface PluginIssueWakeupRequestListOptions {
  /**
   * Statuses to include. Defaults to `queued` + `deferred_issue_execution`
   * when `since` is not set. When `since` is set and `statuses` is omitted,
   * rows of ANY status requested at/after `since` are returned.
   */
  statuses?: string[];
  /** ISO timestamp; only rows with requestedAt >= since. */
  since?: string;
  /** Max rows (default + cap 1000). Newest first. */
  limit?: number;
}

export interface PluginIssueWakeupBatchResult {
  issueId: string;
  queued: boolean;
  runId: string | null;
}

export interface PluginIssueRunSummary {
  id: string;
  issueId: string | null;
  agentId: string;
  status: string;
  invocationSource: string;
  triggerDetail: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  error: string | null;
  createdAt: string;
}

export interface PluginIssueApprovalSummary {
  issueId: string;
  id: string;
  type: string;
  status: string;
  requestedByAgentId: string | null;
  requestedByUserId: string | null;
  decidedByUserId: string | null;
  decidedAt: string | null;
  createdAt: string;
}

/**
 * Field-minimized view of a pending board approval, returned by the
 * `approvals.list` reconcile read. Excludes the requester/decider
 * user-id and decision-note PII carried by {@link PluginIssueApprovalSummary};
 * the digest only needs to identify and relay the pending blocker.
 */
export interface PluginPendingApproval {
  id: string;
  type: string;
  status: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

/**
 * Field-minimized view of a pending issue thread interaction, returned by the
 * `interactions.list` reconcile read. Excludes creator/resolver
 * user-id PII and the free-form payload/result blobs.
 */
export interface PluginPendingInteraction {
  id: string;
  issueId: string;
  kind: string;
  status: string;
  title: string | null;
  summary: string | null;
  createdAt: string;
}

/**
 * `ctx.approvals` — reconcile read of pending board approvals.
 * Requires `board.approvals.read`. Company-scoped and read-only; intended for a
 * digest plugin to seed/reconcile its in-memory blocker set on worker startup.
 */
/**
 * `ctx.interactions` — reconcile read of pending issue thread interactions
 * Requires `issue.interactions.read`. Company-scoped, read-only.
 */
export interface PluginInteractionsClient {
  /**
   * List issue thread interactions for a company. Defaults to
   * `status:"pending"` when `status` is omitted. The host rejects a
   * missing/empty `companyId`.
   */
  list(companyId: string, status?: string): Promise<PluginPendingInteraction[]>;
}

export interface PluginIssueCostSummary {
  costCents: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  billingCode: string | null;
}

export interface PluginBudgetIncidentSummary {
  id: string;
  scopeType: string;
  scopeId: string;
  metric: string;
  windowKind: string;
  thresholdType: string;
  amountLimit: number;
  amountObserved: number;
  status: string;
  approvalId: string | null;
  createdAt: string;
}

export interface PluginIssueInvocationBlockSummary {
  issueId: string;
  agentId: string;
  scopeType: "company" | "agent" | "project";
  scopeId: string;
  scopeName: string;
  reason: string;
}

export interface PluginIssueOrchestrationSummary {
  issueId: string;
  companyId: string;
  subtreeIssueIds: string[];
  relations: Record<string, PluginIssueRelationSummary>;
  approvals: PluginIssueApprovalSummary[];
  runs: PluginIssueRunSummary[];
  costs: PluginIssueCostSummary;
  openBudgetIncidents: PluginBudgetIncidentSummary[];
  invocationBlocks: PluginIssueInvocationBlockSummary[];
}

export interface PluginIssueSubtreeOptions {
  /** Include the root issue in the result. Defaults to true. */
  includeRoot?: boolean;
  /** Include blocker relationship summaries keyed by issue ID. */
  includeRelations?: boolean;
  /** Include issue document summaries keyed by issue ID. */
  includeDocuments?: boolean;
  /** Include queued/running heartbeat runs keyed by issue ID. */
  includeActiveRuns?: boolean;
  /** Include assignee summaries keyed by agent ID. */
  includeAssignees?: boolean;
}

export interface PluginIssueAssigneeSummary {
  id: string;
  name: string;
  role: string;
  title: string | null;
  status: Agent["status"];
}

export interface PluginIssueSubtree {
  rootIssueId: string;
  companyId: string;
  issueIds: string[];
  issues: Issue[];
  relations?: Record<string, PluginIssueRelationSummary>;
  documents?: Record<string, IssueDocumentSummary[]>;
  activeRuns?: Record<string, PluginIssueRunSummary[]>;
  assignees?: Record<string, PluginIssueAssigneeSummary>;
}

/**
 * Attachment metadata exposed to plugin workers. Deliberately a
 * narrowed projection of the host `issue_attachments` row: raw storage details
 * (provider, objectKey, sha256) are withheld so a worker cannot address the
 * blob store directly — asset bytes go through `ctx.artifacts.fetch(assetId)`.
 * `issueCommentId` is null for issue-level attachments not bound to a comment.
 */
export interface PluginIssueAttachment {
  id: string;
  companyId: string;
  issueId: string;
  issueCommentId: string | null;
  assetId: string;
  contentType: string | null;
  byteSize: number | null;
  originalFilename: string | null;
  createdAt: Date | string;
}

export interface PluginIssueSummariesClient {
  /**
   * Read the compact orchestration inputs a workflow plugin needs for an
   * issue or issue subtree. Requires `issues.orchestration.read`.
   */
  getOrchestration(input: {
    issueId: string;
    companyId: string;
    includeSubtree?: boolean;
    billingCode?: string | null;
  }): Promise<PluginIssueOrchestrationSummary>;
}

/**
 * Attachment content bytes returned by `ctx.issues.getAttachmentContent`.
 * Bytes are base64-encoded; there is no URL surface.
 */
export interface PluginIssueAttachmentContent {
  attachmentId: string;
  contentType: string;
  byteSize: number;
  sha256: string;
  originalFilename: string | null;
  /** The attachment's raw bytes, base64-encoded. */
  contentBase64: string;
}

/**
 * `ctx.issues` — read and mutate issues plus comments.
 *
 * Requires:
 * - `issues.read` for read operations
 * - `issues.create` for create
 * - `issues.update` for update
 * - `issues.checkout` for checkout ownership assertions
 * - `issues.wakeup` for assignment wakeup requests
 * - `issues.orchestration.read` for orchestration summaries
 * - `issue.comments.read` for `listComments`
 * - `issue.attachments.read` for `listAttachments`
 * - `issue.comments.create` for `createComment`
 * - `issue.comments.create_human_attributed` for `createComment`, `create`, `update`, `relations.*`,
 *   `requestWakeup` and `requestWakeups` calls that pass `actorUserId` (not for `respondInteraction`)
 * - `issue.interactions.create` for `createInteraction`, `suggestTasks`, `askUserQuestions`, `requestConfirmation`, and `requestCheckboxConfirmation`
 * - `issue.interactions.read` for `listInteractions`
 * - `issue.interactions.respond` for `respondInteraction`
 * - `issue.attachments.read` for `listAttachments` and `getAttachmentContent`
 * - `issue.documents.read` for `documents.list` and `documents.get`
 * - `issue.documents.write` for `documents.upsert` and `documents.delete`
 */
export interface PluginIssuesClient {
  list(input: {
    companyId: string;
    projectId?: string;
    assigneeAgentId?: string;
    originKind?: PluginIssueOriginKind;
    originKindPrefix?: string;
    originId?: string;
    status?: Issue["status"];
    includePluginOperations?: boolean;
    limit?: number;
    offset?: number;
  }): Promise<Issue[]>;
  get(issueId: string, companyId: string): Promise<Issue | null>;
  create(input: {
    companyId: string;
    projectId?: string;
    goalId?: string;
    parentId?: string;
    /** Inherit this issue's project and workspace strategy. The new issue always gets its own workspace. */
    inheritExecutionWorkspaceFromIssueId?: string;
    title: string;
    description?: string;
    status?: Issue["status"];
    priority?: Issue["priority"];
    assigneeAgentId?: string;
    assigneeUserId?: string | null;
    requestDepth?: number;
    billingCode?: string | null;
    assigneeAdapterOverrides?: IssueAssigneeAdapterOverrides | null;
    surfaceVisibility?: IssueSurfaceVisibility;
    originKind?: PluginIssueOriginKind;
    originId?: string | null;
    originRunId?: string | null;
    blockedByIssueIds?: string[];
    labelIds?: string[];
    executionWorkspaceId?: string | null;
    executionWorkspacePreference?: string | null;
    executionWorkspaceSettings?: Record<string, unknown> | null;
    actor?: PluginIssueMutationActor;
  }): Promise<Issue>;
  /** Update an issue. The host rejects a patch with any field outside this type. */
  update(
    issueId: string,
    patch: Partial<Pick<
      Issue,
      | "title"
      | "description"
      | "status"
      | "priority"
      | "assigneeAgentId"
      | "assigneeUserId"
      | "billingCode"
      | "originKind"
      | "originId"
      | "originRunId"
      | "requestDepth"
      | "executionWorkspaceId"
      | "executionWorkspacePreference"
    >> & {
      blockedByIssueIds?: string[];
      labelIds?: string[];
      executionWorkspaceSettings?: Record<string, unknown> | null;
    },
    companyId: string,
    actor?: PluginIssueMutationActor,
  ): Promise<Issue>;
  /** `actorAgentId` follows the rule on {@link PluginIssueMutationActor.actorAgentId}. */
  assertCheckoutOwner(input: {
    issueId: string;
    companyId: string;
    actorAgentId: string;
    actorRunId: string;
  }): Promise<PluginIssueCheckoutOwnership>;
  /**
   * Read a root issue's descendants with optional relation/document/run/assignee
   * summaries. Requires `issue.subtree.read`.
   */
  getSubtree(
    issueId: string,
    companyId: string,
    options?: PluginIssueSubtreeOptions,
  ): Promise<PluginIssueSubtree>;
  /**
   * Read pending (default: `queued` | `deferred_issue_execution`) or, with
   * `since`, recent agent wakeup requests for up to 200 issues in one company.
   * Read-only, allow-listed fields. Requires `issue.wakeups.read`.
   */
  listWakeupRequests(
    issueIds: string[],
    companyId: string,
    options?: PluginIssueWakeupRequestListOptions,
  ): Promise<PluginIssueWakeupRequest[]>;
  requestWakeup(
    issueId: string,
    companyId: string,
    options?: {
      reason?: string;
      contextSource?: string;
      idempotencyKey?: string | null;
    } & PluginIssueMutationActor,
  ): Promise<PluginIssueWakeupResult>;
  requestWakeups(
    issueIds: string[],
    companyId: string,
    options?: {
      reason?: string;
      contextSource?: string;
      idempotencyKeyPrefix?: string | null;
    } & PluginIssueMutationActor,
  ): Promise<PluginIssueWakeupBatchResult[]>;
  listComments(issueId: string, companyId: string): Promise<IssueComment[]>;
  /**
   * List the attachments bound to an issue and its comments. Lets a
   * worker map a `issue.comment.created` event onto the asset ids attached to
   * that comment (filter the returned rows by `issueCommentId`), then fetch each
   * via `ctx.artifacts.fetch(assetId)`. Company-scoped: returns `[]` for an
   * issue outside `companyId`. Requires `issue.attachments.read` (default-deny).
   */
  listAttachments(issueId: string, companyId: string): Promise<PluginIssueAttachment[]>;
  /**
   * Post a comment on an issue.
   *
   * Pass `authorAgentId` to attribute the comment to an agent (requires
   * `issue.comments.create`). The host accepts only the agent of the current
   * invocation or an agent this plugin manages in the company, and rejects any
   * other id. Outside an agent invocation, omit it for a comment with no agent
   * author. Inside one, the invoking agent is the author.
   *
   * Pass `actorUserId` to attribute the comment to a real human instead —
   * for example, relaying a paired chat user's reply back into the issue
   * thread. Requires the additional `issue.comments.create_human_attributed`
   * capability. The host independently verifies that `actorUserId` is an
   * active human member of the issue's company before applying the
   * attribution — a plugin can only ever attribute comments to identities
   * that could have posted them in the web app. A human-attributed comment
   * also participates in the normal wake-the-assignee behavior a board
   * user's comment gets in the web app (subject to the same closed-issue /
   * no-assignee exclusions) — unlike a plugin's own agent-attributed
   * comments, which never wake anyone.
   */
  createComment(
    issueId: string,
    body: string,
    companyId: string,
    options?: {
      authorAgentId?: string;
      /** Resolve the target issue by identifier (e.g. `ACME-822`) instead of `issueId`. */
      actorUserId?: string;
      identifier?: string;
      /**
       * Wake the resolved issue's assignee. Body @-mentions are NOT honored as a
       * wake primitive: relay bodies are untrusted, so mention-wake is omitted to
       * avoid inbound content fanning out heartbeats.
       */
      wakeAssignee?: boolean;
      /**
       * Throw instead of inserting when the target issue is done/cancelled.
       * Defaults to `true` when `wakeAssignee` is set; pass `false` to opt out.
       */
      refuseClosed?: boolean;
      /**
       * Asset ids returned by `ctx.artifacts.create` to surface on this
       * comment. Each must belong to the comment's company. Omit/empty keeps the
       * existing text-only behaviour.
       */
      attachmentIds?: string[];
    },
  ): Promise<IssueComment>;
  /**
   * Create an interaction card on an issue. `options.authorAgentId` follows the
   * same rule as in `createComment`: the agent of the current invocation or an
   * agent this plugin manages. `interaction.sourceRunId` is optional. When set,
   * it must be the run of the current agent invocation (tool call or agent
   * `performAction`) in the same company, and a run of the invoking agent. Jobs
   * and events have no such run.
   * `interaction.payload.toolAction` and `interaction.payload.secretProposal`
   * are set by the server only, and the host refuses them. These rules also
   * apply to `suggestTasks`, `askUserQuestions`, `requestConfirmation`, and
   * `requestCheckboxConfirmation`.
   */
  createInteraction(
    issueId: string,
    interaction: CreateIssueThreadInteractionInput,
    companyId: string,
    options?: { authorAgentId?: string },
  ): Promise<IssueThreadInteraction>;
  /**
   * Retire (expire) a single pending interaction the plugin is
   * relaying an operator reply to — e.g. the messenger converting a free-text
   * Telegram reply into a comment and resolving the `request_confirmation` it
   * answered so nothing stays `pending`. Terminal status is always `expired`
   * (never `accepted`), so this cannot trigger accept side-effects. Requires the
   * default-deny `issue.interactions.resolve` capability. When `supersedingCommentId`
   * is given the outcome is `superseded_by_comment` + that comment; otherwise the
   * outcome is the dedicated `superseded`.
   */
  resolveInteraction(
    issueId: string,
    interactionId: string,
    companyId: string,
    options?: { supersedingCommentId?: string | null; reason?: string | null },
  ): Promise<IssueThreadInteraction>;
  suggestTasks(
    issueId: string,
    interaction: Omit<Extract<CreateIssueThreadInteractionInput, { kind: "suggest_tasks" }>, "kind">,
    companyId: string,
    options?: { authorAgentId?: string },
  ): Promise<SuggestTasksInteraction>;
  askUserQuestions(
    issueId: string,
    interaction: Omit<Extract<CreateIssueThreadInteractionInput, { kind: "ask_user_questions" }>, "kind">,
    companyId: string,
    options?: { authorAgentId?: string },
  ): Promise<AskUserQuestionsInteraction>;
  requestConfirmation(
    issueId: string,
    interaction: Omit<Extract<CreateIssueThreadInteractionInput, { kind: "request_confirmation" }>, "kind">,
    companyId: string,
    options?: { authorAgentId?: string },
  ): Promise<RequestConfirmationInteraction>;
  requestCheckboxConfirmation(
    issueId: string,
    interaction: Omit<Extract<CreateIssueThreadInteractionInput, { kind: "request_checkbox_confirmation" }>, "kind">,
    companyId: string,
    options?: { authorAgentId?: string },
  ): Promise<RequestCheckboxConfirmationInteraction>;
  /**
   * List the issue-thread interactions (decision cards) on an issue.
   * Requires `issue.interactions.read`.
   */
  listInteractions(issueId: string, companyId: string): Promise<IssueThreadInteraction[]>;
  /**
   * Resolve (accept/reject) a pending issue-thread interaction on behalf of a
   * paired board user. Requires `issue.interactions.respond`.
   *
   * `actorUserId` is the human company member the decision is attributed to.
   * The host independently re-verifies that this user is an active human
   * member of the issue's company before applying the decision — a plugin can
   * only ever resolve interactions as an identity that could have resolved
   * them in the web app (whose interaction-resolve routes are board-only).
   *
   * Returns the (possibly already-resolved) interaction and `applied`, which is
   * `true` when this call performed the resolution and `false` when the
   * interaction had already converged to a resolved state (idempotent replays).
   */
  respondInteraction(
    issueId: string,
    interactionId: string,
    input: { action: "accept" | "reject"; actorUserId?: string; reason?: string | null },
    companyId: string,
  ): Promise<{ interaction: IssueThreadInteraction; applied: boolean }>;
  /**
   * Read an attachment's content bytes (base64) through the capability-scoped
   * host bridge. Requires `issue.attachments.read`.
   *
   * Company-scoped and audit-logged host-side; there is no URL surface. Returns
   * `null` for an unknown or cross-company attachment id (indistinguishable by
   * design). Pass `maxBytes` to refuse over-cap assets — the host throws rather
   * than partially reading when the stored size exceeds the cap.
   */
  getAttachmentContent(
    attachmentId: string,
    companyId: string,
    options?: { maxBytes?: number | null },
  ): Promise<PluginIssueAttachmentContent | null>;
  /** Read and write issue documents. Requires `issue.documents.read` / `issue.documents.write`. */
  documents: PluginIssueDocumentsClient;
  /** Read and write blocker relationships. */
  relations: PluginIssueRelationsClient;
  /** Read compact orchestration summaries. */
  summaries: PluginIssueSummariesClient;
}

/**
 * `ctx.approvals` — read and decide company approvals.
 *
 * Requires `approvals.read` for `list` / `get`; `approvals.respond` for
 * `decide`. Approval payloads returned by `list` / `get` are redacted host-side
 * to match the web app's own approval read surface (no secret leakage through
 * the bridge).
 */
export interface PluginApprovalsClient {
  list(input: { companyId: string; status?: string | null }): Promise<Approval[]>;
  /**
   * Fork-only reconcile read of PENDING board approvals for a company,
   * field-minimized (no requester/decider user ids, no decision notes) and
   * fail-closed on provisioning. Intended for a digest plugin's
   * startup/poll reconcile outside any dispatch; the general {@link list}
   * read is dispatch-scoped upstream surface.
   */
  listPending(companyId: string): Promise<PluginPendingApproval[]>;
  get(approvalId: string, companyId: string): Promise<Approval | null>;
  /**
   * Approve or reject an approval on behalf of a paired board user.
   *
   * `actorUserId` is the human company member the decision is attributed to.
   * The host independently re-verifies that this user is an active human member
   * of the approval's company before applying the decision — a plugin can only
   * ever decide approvals as an identity that could have decided them in the
   * web app (whose approval-decision routes are board-only).
   *
   * `applied` is `true` when this call performed the decision and `false` when
   * the approval had already converged to a decided state (idempotent replays).
   */
  decide(
    approvalId: string,
    input: { action: "approve" | "reject"; actorUserId?: string; decisionNote?: string | null },
    companyId: string,
  ): Promise<{ approval: Approval; applied: boolean }>;
}

/**
 * `ctx.agents` — read and manage agents.
 *
 * Requires `agents.read` for reads; `agents.pause` / `agents.resume` /
 * `agents.invoke` for write operations.
 */
export interface PluginAgentRuntimeSkill {
  key: string;
  runtimeName: string;
  source: string;
  versionId?: string | null;
  currentVersionId?: string | null;
  sourceStatus?: "available" | "missing";
  missingDetail?: string | null;
}

export interface PluginAgentConnectionAssignments {
  features: { publicMcp: boolean; chatConnectors: boolean };
  connections: Array<{ id: string; name: string; transport: string; enabled: boolean; status: string }>;
  profileIds: string[];
}

export interface PluginAgentRuntimeState {
  connectionAssignments: PluginAgentConnectionAssignments;
  skills: PluginAgentRuntimeSkill[];
  /** Selected company skills omitted because the environment requires the same skill name. */
  shadowedSkills?: Array<{ key: string; shadowedBy: string }>;
  revision: string;
  agent: Agent;
  instructionsRootPath: string | null;
  instructionsEntryFile: string;
  /** Default entry content when the agent has no instruction directory. */
  instructionsEntryContent?: string;
  instanceSecrets: Record<string, string>;
}

export type PluginAgentRuntimeIdentity = Pick<PluginAgentRuntimeState, "revision" | "instanceSecrets"> & {
  agent: Pick<Agent, "id" | "companyId" | "status" | "lifecycleState" | "lifecycleVersion">;
};

export interface PluginAgentsClient {
  getRuntimeIdentity(agentId: string, companyId: string): Promise<PluginAgentRuntimeIdentity | null>;
  /** Lifecycle reconciliation can install missing environment skills; task and recovery reads leave this false. */
  getRuntime(agentId: string, companyId: string, environmentId?: string, installEnvironmentSkills?: boolean): Promise<PluginAgentRuntimeState | null>;
  list(input: { companyId: string; status?: Agent["status"]; limit?: number; offset?: number }): Promise<Agent[]>;
  get(agentId: string, companyId: string): Promise<Agent | null>;
  /** Pause an agent. Throws if agent is terminated or not found. Requires `agents.pause`. */
  pause(agentId: string, companyId: string): Promise<Agent>;
  /** Resume a paused agent (sets status to idle). Throws if terminated, pending_approval, or not found. Requires `agents.resume`. */
  resume(agentId: string, companyId: string): Promise<Agent>;
  /** Invoke (wake up) an agent with a prompt payload. Throws if paused, terminated, pending_approval, or not found. Requires `agents.invoke`. */
  invoke(agentId: string, companyId: string, opts: { prompt: string; reason?: string }): Promise<{ runId: string }>;
  /** Resolve and reconcile manifest-declared plugin-managed agents by stable key. Requires `agents.managed`. */
  managed: {
    get(agentKey: string, companyId: string): Promise<PluginManagedAgentResolution>;
    reconcile(agentKey: string, companyId: string): Promise<PluginManagedAgentResolution>;
    reset(agentKey: string, companyId: string): Promise<PluginManagedAgentResolution>;
  };
  /** Create, message, and close agent chat sessions. Requires `agent.sessions.*` capabilities. */
  sessions: PluginAgentSessionsClient;
}

// ---------------------------------------------------------------------------
// Agent Sessions — two-way chat with agents
// ---------------------------------------------------------------------------

/**
 * Represents an active conversational session with an agent.
 * Maps to an `AgentTaskSession` row on the host.
 */
export interface AgentSession {
  sessionId: string;
  agentId: string;
  companyId: string;
  status: "active" | "closed";
  createdAt: string;
}

/**
 * A streaming event received during a session's `sendMessage` call.
 * Delivered via JSON-RPC notifications from host to worker.
 */
export interface AgentSessionEvent {
  sessionId: string;
  runId: string;
  seq: number;
  /** The kind of event: "chunk" for output data, "status" for run state changes, "done" for end-of-stream, "error" for failures. */
  eventType: "chunk" | "status" | "done" | "error";
  stream: "stdout" | "stderr" | "system" | null;
  /**
   * Event text. On a successful `done` event this is the canonical final
   * user-facing assistant reply, or null when the run produced no reply text.
   */
  message: string | null;
  payload: Record<string, unknown> | null;
}

/**
 * Result of sending a message to a session.
 */
export interface AgentSessionSendResult {
  runId: string;
}

/**
 * `ctx.agents.sessions` — create, message, and close agent chat sessions.
 *
 * Requires `agent.sessions.create` for create, `agent.sessions.list` for list,
 * `agent.sessions.send` for sendMessage, `agent.sessions.close` for close.
 */
export interface PluginAgentSessionsClient {
  /** Create a new conversational session with an agent. Requires `agent.sessions.create`. */
  create(agentId: string, companyId: string, opts?: {
    taskKey?: string;
    reason?: string;
  }): Promise<AgentSession>;

  /** List active sessions for an agent owned by this plugin. Requires `agent.sessions.list`. */
  list(agentId: string, companyId: string): Promise<AgentSession[]>;

  /**
   * Send a message to a session and receive streaming events via the `onEvent` callback.
   * Returns immediately with `{ runId }`. Events are delivered asynchronously.
   * Requires `agent.sessions.send`.
   */
  sendMessage(sessionId: string, companyId: string, opts: {
    prompt: string;
    reason?: string;
    onEvent?: (event: AgentSessionEvent) => void;
  }): Promise<AgentSessionSendResult>;

  /** Close a session, releasing resources. Requires `agent.sessions.close`. */
  close(sessionId: string, companyId: string): Promise<void>;
}

/**
 * `ctx.goals` — read and mutate goals.
 *
 * Requires:
 * - `goals.read` for read operations
 * - `goals.create` for create
 * - `goals.update` for update
 */
export interface PluginGoalsClient {
  list(input: {
    companyId: string;
    level?: Goal["level"];
    status?: Goal["status"];
    limit?: number;
    offset?: number;
  }): Promise<Goal[]>;
  get(goalId: string, companyId: string): Promise<Goal | null>;
  create(input: {
    companyId: string;
    title: string;
    description?: string;
    level?: Goal["level"];
    status?: Goal["status"];
    parentId?: string;
    ownerAgentId?: string;
  }): Promise<Goal>;
  update(
    goalId: string,
    patch: Partial<Pick<
      Goal,
      "title" | "description" | "level" | "status" | "parentId" | "ownerAgentId"
    >>,
    companyId: string,
  ): Promise<Goal>;
}

// ---------------------------------------------------------------------------
// Access and Authorization
// ---------------------------------------------------------------------------

export interface PluginAccessMember {
  id: string;
  companyId: string;
  principalType: PrincipalType;
  principalId: string;
  status: MembershipStatus;
  membershipRole: string | null;
  grants: PrincipalPermissionGrant[];
  createdAt: Date | string;
  updatedAt: Date | string;
}

export interface PluginAccessInvite {
  id: string;
  companyId: string | null;
  inviteType: string;
  allowedJoinTypes: InviteJoinType;
  defaultsPayload: Record<string, unknown> | null;
  expiresAt: Date | string;
  invitedByUserId: string | null;
  revokedAt: Date | string | null;
  acceptedAt: Date | string | null;
  createdAt: Date | string;
  updatedAt: Date | string;
  state: "active" | "revoked" | "accepted" | "expired";
}

export interface PluginAccessMembersClient {
  list(input: { companyId: string; includeArchived?: boolean }): Promise<PluginAccessMember[]>;
  get(memberId: string, companyId: string): Promise<PluginAccessMember | null>;
  update(
    memberId: string,
    patch: {
      membershipRole?: HumanCompanyMembershipRole | null;
      status?: Extract<MembershipStatus, "pending" | "active" | "suspended">;
    },
    companyId: string,
  ): Promise<PluginAccessMember>;
}

export interface PluginAccessInvitesClient {
  list(input: {
    companyId: string;
    state?: PluginAccessInvite["state"];
    limit?: number;
    offset?: number;
  }): Promise<{ invites: PluginAccessInvite[]; nextOffset: number | null }>;
  create(input: {
    companyId: string;
    allowedJoinTypes?: InviteJoinType;
    humanRole?: HumanCompanyMembershipRole | null;
    defaultsPayload?: Record<string, unknown> | null;
    agentMessage?: string | null;
  }): Promise<PluginAccessInvite & { token: string }>;
  revoke(inviteId: string, companyId: string): Promise<PluginAccessInvite>;
}

export interface PluginAccessClient {
  /** Read and update company memberships. Requires `access.members.*`. */
  members: PluginAccessMembersClient;
  /** Read, create, and revoke company invites. Requires `access.invites.*`. */
  invites: PluginAccessInvitesClient;
}

export interface PluginAuthorizationPolicySummary {
  companyId: string;
  permissionsMode: "simple";
  memberCount: number;
  activeMemberCount: number;
  grantCount: number;
  advancedPolicyAvailable: false;
}

export interface PluginAuthorizationPolicyRecord {
  resourceType: "company" | "agent" | "project" | "issue";
  resourceId: string;
  companyId: string;
  policy: Record<string, unknown> | null;
  updatedAt: Date | string | null;
}

/**
 * Explicit actor provenance for plugin authorization previews. The host
 * validates these at runtime and denies (403) when the source is unset,
 * unknown, or does not match the actor type — privileged sources such as
 * "session" are never synthesized from an omitted field. `local_implicit` is
 * server-internal and cannot be claimed by plugins.
 */
export type PluginBoardActorSource = "session" | "board_key" | "cloud_tenant";
export type PluginAgentActorSource = "agent_key" | "agent_jwt";

export interface PluginAssignmentPreviewInput {
  companyId: string;
  actor:
    | {
        type: "board";
        userId?: string | null;
        companyIds?: string[];
        isInstanceAdmin?: boolean;
        source: PluginBoardActorSource;
      }
    | { type: "agent"; agentId: string; companyId: string; source: PluginAgentActorSource };
  target: {
    issueId?: string | null;
    projectId?: string | null;
    parentIssueId?: string | null;
    assigneeAgentId?: string | null;
    assigneeUserId?: string | null;
    status?: string | null;
  };
}

export interface PluginAuthorizationDecisionResult {
  allowed: boolean;
  action: string;
  explanation: string;
  reason: string;
  grant?: {
    principalType: PrincipalType;
    principalId: string;
    permissionKey: PermissionKey;
    scope: Record<string, unknown> | null;
  };
}

export interface PluginAuthorizationAuditEntry {
  id: string;
  companyId: string;
  actorType: string;
  actorId: string;
  action: string;
  entityType: string;
  entityId: string;
  details: Record<string, unknown> | null;
  createdAt: Date | string;
}

export interface PluginAuthorizationClient {
  grants: {
    list(input: { companyId: string; principalType?: PrincipalType; principalId?: string }): Promise<PrincipalPermissionGrant[]>;
    set(input: {
      companyId: string;
      principalType: PrincipalType;
      principalId: string;
      grants: Array<{ permissionKey: PermissionKey; scope?: Record<string, unknown> | null }>;
      /**
       * Board user recorded as the grantor. Requires
       * `issue.comments.create_human_attributed`, and the user must be an
       * active, non-viewer member of the company. Omit it to record no user.
       */
      grantedByUserId?: string | null;
    }): Promise<PrincipalPermissionGrant[]>;
  };
  policies: {
    summary(companyId: string): Promise<PluginAuthorizationPolicySummary>;
    get(input: { companyId: string; resourceType: PluginAuthorizationPolicyRecord["resourceType"]; resourceId: string }): Promise<PluginAuthorizationPolicyRecord | null>;
    update(input: {
      companyId: string;
      resourceType: PluginAuthorizationPolicyRecord["resourceType"];
      resourceId: string;
      policy: Record<string, unknown> | null;
    }): Promise<PluginAuthorizationPolicyRecord>;
    previewAssignment(input: PluginAssignmentPreviewInput): Promise<PluginAuthorizationDecisionResult>;
    explainAssignment(input: PluginAssignmentPreviewInput): Promise<PluginAuthorizationDecisionResult>;
  };
  audit: {
    search(input: {
      companyId: string;
      action?: string;
      actorType?: string;
      actorId?: string;
      entityType?: string;
      entityId?: string;
      decision?: string;
      limit?: number;
      offset?: number;
    }): Promise<PluginAuthorizationAuditEntry[]>;
  };
}

// ---------------------------------------------------------------------------
// Streaming (worker → UI push channel)
// ---------------------------------------------------------------------------

/**
 * `ctx.streams` — push real-time events from the worker to the plugin UI.
 *
 * The worker opens a named channel, emits events on it, and closes it when
 * done. On the UI side, `usePluginStream(channel)` receives these events in
 * real time via SSE.
 *
 * Streams are scoped to `(pluginId, channel, companyId)`. Multiple UI clients
 * can subscribe to the same channel concurrently.
 *
 * Attribution: the host tenant-verifies every notification. Open
 * the channel inside a dispatch for the target company — the host pins the
 * channel to that company, so later out-of-dispatch emits (status loops,
 * reconnect callbacks) are delivered against the pin. Emits that cannot be
 * attributed are dropped with a plugin-visible `streams.dropped` signal.
 *
 * Pins are bounded per worker: once the host's per-worker cap is reached,
 * capturing a new pin evicts the least-recently pinned channel, and the
 * eviction is reported with a `streams.dropped` signal
 * (`reason: "pin_cap_exceeded"`) naming the evicted channel. Close channels
 * you are done with (`ctx.streams.close`) to stay under the cap; an evicted
 * channel keeps working inside dispatches but loses its out-of-dispatch
 * attribution until it is re-opened.
 *
 * @example
 * ```ts
 * // Worker: stream chat tokens to the UI
 * ctx.streams.open("chat", companyId);
 * for await (const token of tokenStream) {
 *   ctx.streams.emit("chat", { type: "token", text: token });
 * }
 * ctx.streams.close("chat");
 * ```
 *
 * @see usePluginStream in `@paperclipai/plugin-sdk/ui`
 */
export interface PluginStreamsClient {
  /**
   * Open a named stream channel. Optional — `emit()` implicitly opens if needed.
   * Sends a `stream:open` event to connected UI clients.
   */
  open(channel: string, companyId: string): void;

  /**
   * Push an event to all UI clients subscribed to this channel.
   *
   * @param channel - Stream channel name (e.g. `"chat"`, `"logs"`)
   * @param event - JSON-serializable event payload
   */
  emit(channel: string, event: unknown): void;

  /**
   * Close a stream channel. Sends a `stream:close` event to connected UI
   * clients so they know no more events will arrive.
   */
  close(channel: string): void;

  /**
   * Subscribe to host `streams.dropped` feedback for this worker.
   *
   * The host tenant-verifies every worker→host `streams.*` notification and
   * sends a `streams.dropped` notification when it drops one (unknown
   * invocation scope, pin mismatch, unpinned channel, …). The SDK always
   * surfaces the drop on the plugin log; this subscription hands the same
   * notice to plugin code so a worker can repair local bookkeeping that
   * assumed delivery — e.g. clear a cached "channel is open" mirror so the
   * next dispatch re-opens the channel instead of deduping against a pin
   * the host never recorded.
   *
   * The handler is fire-and-forget: it runs synchronously off the host
   * notification loop, and a throw is contained (logged, never propagated
   * into the readline loop). Returns an unsubscribe function.
   */
  onDropped(handler: (notice: StreamDropNotice) => void): () => void;
}

/**
 * Host feedback that a worker→host `streams.*` notification was dropped.
 *
 * Mirrors the `streams.dropped` notification params the host sends (see
 * `PLUGIN_SPEC.md` §14 — SDK Surface): every field is optional because the
 * host omits what the dropped notification did not carry.
 */
export interface StreamDropNotice {
  /** The dropped worker→host notification method (`streams.open`, …). */
  method?: string;
  /** Channel of the dropped notification, when one was named. */
  channel?: string;
  /** Claimed companyId of the dropped notification, when one was sent. */
  companyId?: string;
  /** Why the host dropped it (`invalid_invocation_scope`, `pin_mismatch`, …). */
  reason?: string;
}

/**
 * `ctx.execution` — deliver incremental command output from an environment
 * driver's active `execute` call to the host runner log sink.
 *
 * A sandbox provider that streams a long-lived command's output calls
 * `ctx.execution.log(stream, chunk)` for each new chunk while the execute call
 * runs. The host correlates the chunk to the active execute invocation by the
 * host-issued invocation id on the message envelope, and delivers it to that
 * call's log callback before the final result. The default is a no-op that
 * never throws, so a provider that does not stream keeps its current behavior.
 *
 * The `chunk` is a text string, not raw bytes. The host drops a chunk with an
 * unknown stream name or a chunk that is empty or too large.
 */
export interface PluginExecutionClient {
  /**
   * Deliver one incremental output chunk of the active execute call.
   *
   * @param stream - Either `"stdout"` or `"stderr"`.
   * @param chunk - The new output text for that stream.
   */
  log(stream: "stdout" | "stderr", chunk: string): void;
}

/**
 * `ctx.loginPty` — stream one live login pseudo-terminal's output and exit
 * from a sandbox provider worker to the host.
 *
 * The worker opener registers the output listener on the session and forwards
 * each raw chunk through `output(hostRouteId, workerSessionId, chunk)`. It
 * forwards the child exit through `exit(hostRouteId, workerSessionId,
 * exitCode)`. Each call carries the host route identifier the open request
 * carried and the worker session identifier the open reply returned, so the
 * host can hold more than one concurrent login pseudo-terminal per worker and
 * bind each chunk to its own route. The host drops a chunk or an exit that
 * carries an unknown, a stale, or a mismatched identifier, and it never logs
 * the raw bytes. The default is a no-op that never throws.
 */
export interface PluginLoginPtyClient {
  /**
   * Deliver one raw output chunk of a live login pseudo-terminal.
   *
   * @param hostRouteId - The host route identifier the open request carried. The worker echoes it, so the host routes the chunk to its own route.
   * @param workerSessionId - The worker session identifier the open reply returned.
   * @param chunk - The raw terminal output text.
   */
  output(hostRouteId: string, workerSessionId: string, chunk: string): void;
  /**
   * Deliver the child exit of a live login pseudo-terminal.
   *
   * @param hostRouteId - The host route identifier the open request carried. The worker echoes it, so the host resolves the exit against its own route.
   * @param workerSessionId - The worker session identifier the open reply returned.
   * @param exitCode - The child exit code, or null when the child ended with no code.
   */
  exit(hostRouteId: string, workerSessionId: string, exitCode: number | null): void;
}

/**
 * `ctx.duplexChannel` — stream one persistent duplex channel's data and exit from
 * a sandbox provider worker to the host.
 *
 * The worker registers the data listener on the channel and forwards each raw
 * chunk through `data(workerSessionId, chunk)`. It forwards the child exit through
 * `exit(workerSessionId, exitCode)`. Each call carries the worker session
 * identifier the open reply returned, so the host binds the data to the open route
 * by that identifier while the route is open. The host drops a chunk or an exit
 * that carries an unknown or a mismatched identifier, and it never logs the raw
 * bytes. The default is a no-op that never throws. This client models the
 * `loginPty` client, but it carries no login command allowlist.
 */
export interface PluginDuplexChannelClient {
  /**
   * Deliver one raw data chunk of a persistent duplex channel.
   *
   * @param hostRouteId - The host route identifier the open request carried. The worker echoes it, so the host routes the exact pair.
   * @param workerSessionId - The worker session identifier the open reply returned.
   * @param chunk - The raw channel output bytes.
   */
  data(hostRouteId: string, workerSessionId: string, chunk: Uint8Array): void;
  /**
   * Deliver the child exit of a persistent duplex channel.
   *
   * @param hostRouteId - The host route identifier the open request carried. The worker echoes it, so the host routes the exact pair.
   * @param workerSessionId - The worker session identifier the open reply returned.
   * @param exitCode - The child exit code, or null when the child ended with no code.
   * @param transportClosed - True when the transport closed with no exit data, so the exit is a reason-less transport close, not a process exit. Absent marks a real process exit.
   */
  exit(
    hostRouteId: string,
    workerSessionId: string,
    exitCode: number | null,
    transportClosed?: boolean,
  ): void;
}

// ---------------------------------------------------------------------------
// Full plugin context
// ---------------------------------------------------------------------------

/**
 * The full plugin context object passed to the plugin worker at initialisation.
 *
 * This is the central interface plugin authors use to interact with the host.
 * Every client is capability-gated: calling a client method without the
 * required capability declared in the manifest results in a runtime error.
 *
 * @example
 * ```ts
 * import { definePlugin } from "@paperclipai/plugin-sdk";
 *
 * export default definePlugin({
 *   async setup(ctx) {
 *     ctx.events.on("issue.created", async (event) => {
 *       ctx.logger.info("Issue created", { issueId: event.entityId });
 *     });
 *
 *     ctx.data.register("sync-health", async ({ companyId }) => {
 *       const state = await ctx.state.get({ scopeKind: "company", scopeId: String(companyId), stateKey: "last-sync" });
 *       return { lastSync: state };
 *     });
 *   },
 * });
 * ```
 *
 * @see PLUGIN_SPEC.md §14 — SDK Surface
 */
export interface PluginContext {
  /** The plugin's manifest as validated at install time. */
  manifest: PaperclipPluginManifestV1;

  /** Read resolved operator configuration. */
  config: PluginConfigClient;

  /** Configure and safely access trusted company-scoped local folders. */
  localFolders: PluginLocalFoldersClient;

  /** Subscribe to and emit domain events. Requires `events.subscribe` / `events.emit`. */
  events: PluginEventsClient;

  /** Register handlers for scheduled jobs. Requires `jobs.schedule`. */
  jobs: PluginJobsClient;

  /** Register launcher metadata that the host can surface in plugin UI entry points. */
  launchers: PluginLaunchersClient;

  /** Restricted plugin-owned database namespace. Requires database namespace capabilities. */
  db: PluginDatabaseClient;

  /** Make outbound HTTP requests. Requires `http.outbound`. */
  http: PluginHttpClient;

  /** Resolve secret references. Requires `secrets.read-ref`. */
  secrets: PluginSecretsClient;

  /**
   * Create and fetch attachment bytes from service/background or tool-dispatch
   * code. `create` requires `issue.attachments.create` (default-deny). Takes no
   * `runId` — the host backfills the active run-context.
   */
  artifacts: PluginArtifactsClient;

  /** Write activity log entries. Requires `activity.log.write`. */
  activity: PluginActivityClient;

  /** Report Runner task startup stages. Requires `environment.drivers.register`. */
  environmentTasks: PluginEnvironmentTasksClient;

  /** Read and write scoped plugin state. Requires `plugin.state.read` / `plugin.state.write`. */
  state: PluginStateClient;

  /** Create and query plugin-owned entity records. */
  entities: PluginEntitiesClient;

  /** Read project and workspace metadata. Requires `projects.read` / `project.workspaces.read`. */
  projects: PluginProjectsClient;

  /** Read execution workspace metadata. Requires `execution.workspaces.read`. */
  executionWorkspaces: PluginExecutionWorkspacesClient;

  /** Resolve and reconcile plugin-managed routines. Requires `routines.managed`. */
  routines: PluginRoutinesClient;

  /** Resolve and reconcile plugin-managed company skills. Requires `skills.managed`. */
  skills: PluginSkillsClient;

  /** Read company metadata. Requires `companies.read`. */
  companies: PluginCompaniesClient;

  /** Read and write issues, comments, and documents. Requires issue capabilities. */
  issues: PluginIssuesClient;

  /** Read and decide company approvals. Requires `approvals.read` / `approvals.respond`. */
  approvals: PluginApprovalsClient;

  /** Reconcile read of pending issue thread interactions. Requires `issue.interactions.read`. */
  interactions: PluginInteractionsClient;

  /** Read and manage agents. Requires `agents.read` for reads; `agents.pause` / `agents.resume` / `agents.invoke` for write ops. */
  agents: PluginAgentsClient;

  /** Read and mutate goals. Requires `goals.read` for reads; `goals.create` / `goals.update` for write ops. */
  goals: PluginGoalsClient;

  /** Read and manage access memberships and invites. Requires `access.*` capabilities. */
  access: PluginAccessClient;

  /** Read and manage authorization grants, policy summaries, previews, and audit entries. Requires `authorization.*` capabilities. */
  authorization: PluginAuthorizationClient;

  /** Register getData handlers for the plugin's UI components. */
  data: PluginDataClient;

  /** Register performAction handlers for the plugin's UI components. */
  actions: PluginActionsClient;

  /** Push real-time events from the worker to the plugin UI via SSE. */
  streams: PluginStreamsClient;

  /** Deliver incremental command output from the active execute call to the
   * host runner log sink. The default is a no-op for a provider that does not
   * stream. */
  execution: PluginExecutionClient;

  /** Stream one live login pseudo-terminal's output and exit to the host.
   * The default is a no-op for a provider that opens no login
   * pseudo-terminal. */
  loginPty: PluginLoginPtyClient;

  /** Stream one persistent duplex channel's data and exit to the host. The
   * default is a no-op for a provider that opens no duplex channel. */
  duplexChannel: PluginDuplexChannelClient;

  /** Register agent tool handlers. Requires `agent.tools.register`. */
  tools: PluginToolsClient;

  /** Serve plugin connector tools. Requires `connectors.provide`. */
  connectors: PluginConnectorsClient;

  /** Write plugin metrics. Requires `metrics.write`. */
  metrics: PluginMetricsClient;

  /** Emit plugin-scoped external telemetry. Requires `telemetry.track`. */
  telemetry: PluginTelemetryClient;

  /** Structured logger. Output is captured and surfaced in the plugin health dashboard. */
  logger: PluginLogger;

  /** Tracer for provider spans. The default is a no-op; the host records a span
   * only when tracing is on and an active host trace context is present. */
  tracer: PluginTracer;
}
