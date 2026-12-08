import { Table, getTableColumns, getTableName, is } from "drizzle-orm";
import * as schema from "./schema/index.js";
import {
  SECURITY_POSTURE_REJECTIONS,
  type SecurityPostureRejection,
} from "./security-posture-rejections.js";

export type SecurityPostureColumn = {
  readonly table: string;
  readonly column: string;
  readonly reason: string;
};

/**
 * Structural shape of a drizzle table, narrow enough to read the *database*
 * names off it. `_.name` is the table name as it exists in Postgres and
 * `_.columns[k]._.name` is the column name — not the camelCase TS property,
 * which is what migration SQL would never contain.
 */
type PostureTableShape = {
  readonly _: {
    readonly name: string;
    readonly columns: Record<string, { readonly _: { readonly name: string } }>;
  };
};

/**
 * A registry entry pinned to one table's literal names.
 *
 * Both fields resolve to string-literal unions, so a pair that no longer exists
 * on that table is a *compile* error rather than a string that silently matches
 * nothing. Renaming `egress_allowlist_enforced` in the drizzle schema breaks
 * this file in the same change that renames it.
 */
type PostureColumnOf<T extends PostureTableShape> = {
  readonly table: T["_"]["name"];
  readonly column: T["_"]["columns"][keyof T["_"]["columns"]]["_"]["name"];
  readonly reason: string;
};

/** Every drizzle table reachable from the schema barrel, as a union. */
type AnySchemaTable = Extract<(typeof schema)[keyof typeof schema], PostureTableShape>;

/**
 * `PostureColumnOf` distributed over that union, so each member keeps its own
 * table's column names. Distribution is what preserves the pairing: a
 * non-distributive `PostureColumnOf<A | B>` would widen both fields
 * independently and accept `{table: A, column: <a column of B>}`.
 */
type RegisteredPostureColumn = AnySchemaTable extends infer T
  ? T extends PostureTableShape
    ? PostureColumnOf<T>
    : never
  : never;

/**
 * Columns whose value *is* a security control, not data about one.
 *
 * A migration that clears one of these without a selective WHERE silently
 * downgrades the posture of every row — which is what migration `0138` did to
 * every `company_secret_bindings` row when it was re-applied.
 *
 * This registry is explicit. Adding a pair must be a conscious edit and
 * removing one must be visible in review. It is NOT inferred from column
 * naming, and it is NOT derived from `table-size-estimates.ts` — that registry
 * is fail-open by construction (an unlisted table defaults to `"small"`), and a
 * security rule must not inherit that default.
 *
 * It started as a two-pair seed of the columns `0138` actually flattened. It is
 * now the output of a full schema sweep: every column was classified
 * register / do-not-register, and the rejections carry their reasons in
 * `SECURITY_POSTURE_REJECTIONS` below so the analysis does not have to be
 * re-derived.
 *
 * Entries are bound to the schema three ways, because a classification that
 * resolves to nothing protects nothing while the rule keeps reporting green:
 * - at compile time by `RegisteredPostureColumn`,
 * - at lint time by `assertSecurityPostureColumnsResolve` (registered pair -> no
 *   schema column: catches renames and drops), and
 * - at lint time by `assertSchemaColumnsClassified` (schema column -> no
 *   classification anywhere: catches additions).
 *
 * Every `reason` names the *dangerous direction*: the value which, if a
 * migration flattened the column to it, is the permissive one. For most entries
 * that value is also the column default, which is what makes an unqualified
 * write look innocuous in review.
 */
export const SECURITY_POSTURE_COLUMNS = [
  {
    table: "plugin_tool_grants",
    column: "expires_at",
    reason: "Grant TTL: the tool dispatcher denies when expires_at <= now, so flattening it to a far-future value makes every plugin-tool grant permanent.",
  },
  {
    table: "plugin_tool_grants",
    column: "tool_key",
    reason: "Exact namespaced tool key compared by equality at dispatch; rewriting it changes which tool a grant authorizes.",
  },
  {
    table: "plugin_tool_grants",
    column: "agent_id",
    reason: "Grant principal: dispatch matches (company, agent, tool_key); rewriting it hands the grant to another agent.",
  },
  {
    table: "plugin_tool_grants",
    column: "company_id",
    reason: "Grant tenant scope: dispatch matches company_id; rewriting it moves a grant across companies.",
  },
  // --- Egress (the columns migration `0138` flattened) ---
  {
    table: "company_secret_bindings",
    column: "egress_allowlist_enforced",
    reason: "Per-binding egress enforcement switch; false = borrowed-handle egress is log-only.",
  },
  {
    table: "company_secret_bindings",
    column: "allowed_egress",
    reason: "Destination allowlist the enforcement switch evaluates; emptying it is equivalent to disarming it.",
  },
  {
    table: "plugin_config_egress_allowlist",
    column: "egress_allowlist_enforced",
    reason: "Per-plugin config-key egress enforcement switch; false = ctx.http.fetch egress is log-only. Enforcement is plugin-wide OR'd across companies, so flipping one row governs the whole plugin.",
  },
  {
    table: "plugin_config_egress_allowlist",
    column: "allowed_egress",
    reason: "Operator-added extra destinations layered on the config key's own value; the enforcement switch evaluates it, so a blanket widen admits attacker-chosen origins plugin-wide.",
  },
  {
    table: "plugins",
    column: "private_egress_origins",
    reason: "Exact private origins exempted from the plugin ctx.http.fetch private-range guard; a blanket widen gives a shared plugin worker LAN reach for every tenant.",
  },

  {
    table: "board_api_key_auth_events",
    column: "key_id",
    reason: "Per-event attribution of which credential authenticated; clearing it buries exactly which key an abuse investigation must name — the evidence gap that motivated this log.",
  },
  {
    table: "board_api_key_auth_events",
    column: "outcome",
    reason: "Success/expired/revoked/bad_key classification; blanking it erases the only record that a failed or brute-force authentication attempt happened.",
  },
  {
    table: "board_api_key_auth_events",
    column: "source_ip",
    reason: "Client-derived origin of the authentication attempt (proxy-allowlist derivation); clearing it reduces the forensic answer to what but never from where.",
  },

  // --- Authorization and identity ---
  {
    table: "activity_log",
    column: "actor_source",
    reason: "Auth credential class for the write (board_key / agent_key / session / etc.); NULL obscures provenance.",
  },
  {
    table: "activity_log",
    column: "actor_key_id",
    reason: "API key UUID qualified by actor_source; clearing it buries which credential authenticated the write.",
  },
  {
    table: "agents",
    column: "role",
    reason: "Dangerous value 'ceo': an unconditional early-return in the authorization service, so a flatten grants every agent agent-creation and runtime-management authority.",
  },
  {
    table: "agents",
    column: "permissions",
    reason: "Dangerous value {}/NULL: holds canCreateAgents and the authorizationPolicy, and an empty object is read as 'no restriction configured', dissolving the low-trust preset.",
  },
  {
    table: "agents",
    column: "adapter_config",
    reason: "Dangerous value {}/NULL: carries dangerouslySkipPermissions, which defaults to true when the key is absent, so clearing it re-arms the adapter tool-permission bypass.",
  },
  {
    table: "agents",
    column: "status",
    reason: "Dangerous value 'active'/'idle': the only statuses blocking invocation are terminated/paused/pending_approval, so a flatten resurrects terminated agents and auto-passes the board hire gate.",
  },
  {
    table: "instance_user_roles",
    column: "role",
    reason: "Dangerous value 'instance_admin': an allow-all for every action and resource, so a flatten promotes every row to instance administrator.",
  },
  {
    table: "company_memberships",
    column: "status",
    reason: "Dangerous value 'active': the sole membership gate on every board authorization path, so a flatten reinstates revoked and archived memberships.",
  },
  {
    table: "company_memberships",
    column: "membership_role",
    reason: "Dangerous value NULL/empty: restriction is tested by inequality against 'viewer', so any other value passes and a flatten promotes every viewer to issue-mutate, runtime:manage and secrets:read.",
  },
  {
    table: "principal_permission_grants",
    column: "scope",
    reason: "Dangerous value {}/NULL: an empty scope is read as unconstrained, converting every narrowly-scoped grant into a company-wide one.",
  },
  {
    table: "principal_permission_grants",
    column: "permission_key",
    reason: "The grant's identity is its permission key; a flatten hands one privilege — possibly users:manage_permissions — to every principal holding any grant.",
  },
  {
    table: "companies",
    column: "require_board_approval_for_new_agents",
    reason: "Dangerous value false (also the column default): disables the board hire-approval gate, so agent- and plugin-initiated hires reach a runnable status without human review.",
  },
  {
    table: "companies",
    column: "status",
    reason: "Dangerous value 'active': the fleet execution kill-switch, so a flatten resumes every manually paused and budget-halted company at once.",
  },

  // --- Credential lifetime, revocation and scope ---
  {
    table: "agent_api_keys",
    column: "revoked_at",
    reason: "Dangerous value NULL: authentication matches on isNull(revoked_at), so a flatten resurrects every revoked agent key on both the HTTP and websocket paths.",
  },
  {
    table: "agent_api_keys",
    column: "expires_at",
    reason: "Dangerous value NULL/far-future: auth fails closed on expires_at <= now independent of revoked_at, so flattening it to NULL removes the max-TTL backstop and makes cross-company keys live forever.",
  },
  {
    table: "agent_api_keys",
    column: "scope_config",
    reason: "Dangerous value NULL/unparseable: the normalizer returns {kind:'standard'} on any parse failure, so clearing it silently unscopes every task_bridge key.",
  },
  {
    table: "agent_api_keys",
    column: "key_hash",
    reason: "Credential material under a non-unique index, so an unqualified write succeeds and makes one attacker-known token authenticate as an arbitrary agent.",
  },
  {
    table: "board_api_keys",
    column: "revoked_at",
    reason: "Dangerous value NULL: board-key auth matches on isNull(revoked_at), so a flatten resurrects every revoked operator-scope key.",
  },
  {
    table: "board_api_keys",
    column: "scope_config",
    reason: "Dangerous value NULL/{kind:'standard'}/unparseable: normalizeBoardApiKeyScope returns {kind:'standard'} on any parse failure, so clearing it silently unscopes every plugin_ops key back to full authority.",
  },
  {
    table: "board_api_keys",
    column: "expires_at",
    reason: "Dangerous value NULL: the lookup short-circuits on !expiresAt, so NULL means never expires and makes every operator-scope key immortal.",
  },
  {
    table: "board_api_keys",
    column: "key_hash",
    reason: "Credential material; the unique index aborts a constant flatten but not a per-row rewrite, which would invalidate or re-point every operator key.",
  },
  {
    table: "company_secret_bindings",
    column: "auto_renew_policy",
    reason: "Dangerous value any non-NULL policy object: the policy is simultaneously the operator's opt-in AND the scope approval the task_bridge auto-renewer mints under, so an unqualified write that sets it enrols every binding in automatic key minting with one writer-chosen scope. NULL itself is the correct default-deny value, so this is a widen-only column.",
  },
  {
    table: "company_secret_versions",
    column: "revoked_at",
    reason: "Dangerous value NULL: the version lookup does not filter, so revoked_at is the sole revocation gate and clearing it re-arms every revoked secret version for resolution.",
  },
  {
    table: "company_secrets",
    column: "status",
    reason: "Dangerous value 'active': resolution rejects deleted and non-active secrets, so a flatten un-deletes and reactivates every secret.",
  },
  {
    table: "company_secrets",
    column: "scope",
    reason: "Dangerous value 'company': the permissive scope that bypasses the user-secret declaration path; the scope-shape CHECK is satisfiable in the same statement.",
  },
  {
    table: "invites",
    column: "revoked_at",
    reason: "Dangerous value NULL: every redemption path gates on revoked_at being unset, so a flatten reinstates every revoked invite.",
  },
  {
    table: "invites",
    column: "expires_at",
    reason: "Dangerous value far-future: the column is NOT NULL so it cannot be cleared, but a flattened future date makes every invite permanently redeemable.",
  },
  {
    table: "invites",
    column: "allowed_join_types",
    reason: "Dangerous value 'both': the permissive value, so a flatten lets an agent-only invite mint a human company membership and vice versa.",
  },
  {
    table: "invites",
    column: "token_hash",
    reason: "Credential material; the unique index aborts a constant flatten but not a per-row rewrite, which would re-point every outstanding invite at an attacker-chosen token.",
  },
  {
    table: "join_requests",
    column: "status",
    reason: "Dangerous value 'approved': the claim path gates on status alone, so a flatten converts every pending and rejected join request into a redeemable one.",
  },
  {
    table: "join_requests",
    column: "claim_secret_expires_at",
    reason: "Dangerous value NULL: the expiry check short-circuits when unset, so a flatten leaves every outstanding agent-key claim secret live indefinitely.",
  },
  {
    table: "cli_auth_challenges",
    column: "expires_at",
    reason: "Dangerous value far-future: approving a challenge mints a board API key, so a flattened future expiry keeps every pending challenge approvable forever.",
  },
  {
    table: "cli_auth_challenges",
    column: "requested_access",
    reason: "Dangerous value 'board' (also the column default): strips the instance-admin approval requirement from every pending challenge.",
  },
  {
    table: "cli_auth_challenges",
    column: "pending_key_scope_config",
    reason: "Dangerous value NULL/{kind:'standard'}/unparseable: written verbatim onto board_api_keys.scope_config when the challenge is approved, so a flatten here is a flatten there — every plugin_ops login lands as an unscoped owner key.",
  },
  {
    table: "cli_auth_challenges",
    column: "pending_key_hash",
    reason: "Credential material copied verbatim into board_api_keys.key_hash when a challenge is approved, so a flatten makes the next approval mint an operator-scope board key whose token the attacker already holds. Registered on the same grounds as board_api_keys.key_hash and strictly more exposed: there is no unique index here to abort a constant flatten.",
  },
  {
    table: "cli_auth_challenges",
    column: "secret_hash",
    reason: "Credential material under a non-unique index, so an unqualified write succeeds and makes one attacker-known secret address every pending CLI challenge.",
  },
  {
    table: "verification",
    column: "expires_at",
    reason: "Lifetime bound on better-auth verification artefacts (email verification, password reset). Same library-behaviour grounds as session.expires_at: enforcement lives in better-auth rather than this repo, and no migration has a legitimate reason to rewrite it unqualified.",
  },
  {
    table: "session",
    column: "expires_at",
    reason: "Session lifetime bound. Enforcement lives in better-auth rather than this repo, so the direction is asserted from library behaviour and not from an in-repo predicate; registered because no migration has a legitimate reason to rewrite it unqualified.",
  },

  // --- Content-trust provenance (indirect prompt-injection containment) ---
  {
    table: "issues",
    column: "source_trust",
    reason: "Dangerous value NULL or a promoted disposition: NULL means trusted, so a flatten un-quarantines low-trust content and injects it raw into higher-trust agents' prompt context.",
  },
  {
    table: "issue_comments",
    column: "source_trust",
    reason: "Dangerous value NULL or a promoted disposition: comment bodies are sanitized for higher-trust readers only while this marker survives.",
  },
  {
    table: "documents",
    column: "source_trust",
    reason: "Dangerous value NULL or a promoted disposition: document bodies reach agent context unredacted once the marker is cleared.",
  },
  {
    table: "issue_work_products",
    column: "source_trust",
    reason: "Dangerous value NULL or a promoted disposition: quarantined artifact previews are only replaced while the marker survives.",
  },
  {
    table: "document_annotation_comments",
    column: "source_trust",
    reason: "Dangerous value NULL or a promoted disposition: annotation bodies are sanitized into pipeline conversation context based on this marker.",
  },

  // --- Plugin trust surface (plugins are global — one worker serves every tenant) ---
  {
    table: "plugins",
    column: "status",
    reason: "Dangerous value 'ready': the worker-load and tool-registration gate, so a flatten resurrects disabled, errored and uninstalled plugin workers instance-wide.",
  },
  {
    table: "plugins",
    column: "manifest_json",
    reason: "Carries the capabilities array the host enforces route, webhook, driver and external-object access against; a flatten grants every plugin one manifest's capability set.",
  },
  {
    table: "plugin_company_settings",
    column: "enabled",
    reason: "Dangerous value true (also the absent-row default): the sole per-company plugin opt-out, so a flatten re-enables plugins for companies that explicitly disabled them.",
  },
  {
    table: "plugin_config",
    column: "config_json",
    reason: "Per-plugin config carrying secret-ref bindings and per-company policy; a flatten copies one plugin's configuration — and its secret reach — onto every other plugin.",
  },

  // --- Execution policy, sandboxing and isolation ---
  {
    table: "issues",
    column: "execution_policy",
    reason: "Dangerous value NULL/{}: carries the per-issue authorizationPolicy, so clearing it resolves every low-trust-confined issue back to the default preset — full control-plane surface, full secret-binding reach, shared workspaces.",
  },
  {
    table: "issues",
    column: "assignee_adapter_overrides",
    reason: "Unconstrained adapter config merged into the launched run, including workspaceStrategy provision commands the host executes; a flatten writes one issue's overrides onto every issue.",
  },
  {
    table: "projects",
    column: "execution_workspace_policy",
    reason: "Dangerous value NULL or enabled:false: workspace-mode resolution falls through to shared_workspace, collapsing every isolated-workspace project onto one shared checkout.",
  },
  {
    table: "environments",
    column: "config",
    reason: "Dangerous value strictHostKeyChecking:false or a swapped sandbox provider; the table has no company_id, so any flatten is inherently cross-tenant.",
  },
  {
    table: "environments",
    column: "env_vars",
    reason: "Injected into the agent run environment; the table has no company_id, so a flatten transplants one environment's credentials into every tenant's runs.",
  },

  // --- Spend hard stops (the bound on runaway-agent abuse) ---
  {
    table: "budget_policies",
    column: "is_active",
    reason: "Dangerous value false: drops the policy from the hard-stop evaluator and every pre-invocation block, disabling budget enforcement fleet-wide.",
  },
  {
    table: "budget_policies",
    column: "hard_stop_enabled",
    reason: "Dangerous value false: keeps alerting but removes the pause-and-cancel, leaving agent spend unbounded.",
  },
  {
    table: "budget_policies",
    column: "amount",
    reason: "Dangerous value <= 0: short-circuits hard-stop evaluation entirely rather than meaning 'no allowance' — the same fail-open shape as hard_stop_enabled = false.",
  },

  // --- Process integrity ---
  {
    table: "pipelines",
    column: "enforce_transitions",
    reason: "Dangerous value false: disarms the stage-transition graph so required review stages can be skipped. Integrity and separation of duties, not authorization — actor checks run on a separate path.",
  },

  // --- Data protection ---
  {
    table: "feedback_exports",
    column: "status",
    reason: "Dangerous value 'pending': the sole gate on shipping a captured feedback trace off-instance, so a flatten uploads every local_only trace — including issue payload snapshots — to the external destination without consent.",
  },

  // --- Found by the classified-inventory check, not by the human sweep ---
  // Enumerating all 1,677 columns surfaced these; two prior passes over the same
  // schema did not. Each was confirmed against an in-repo predicate before
  // registering — the reason names that predicate, rather than guessing from the
  // column name.
  {
    table: "routine_triggers",
    column: "signing_mode",
    reason: "Dangerous value 'none': routines.ts skips signature verification entirely for that mode, leaving the publicId in the URL as the only secret, so a flatten converts every signed inbound webhook into an unauthenticated one.",
  },
  {
    table: "routine_triggers",
    column: "enabled",
    reason: "Dangerous value true: the first half of the trigger admission check, so a flatten re-arms every disabled inbound webhook — including ones disabled in response to abuse.",
  },
  {
    table: "routine_triggers",
    column: "archived",
    reason: "Dangerous value false: part of the trigger admission check in routines.ts (archived triggers never fire), so a flatten re-arms every archived schedule and webhook trigger.",
  },
  {
    table: "routine_triggers",
    column: "setup_pending",
    reason: "Dangerous value false: setup-pending webhook triggers are refused by the dispatch admission check until setup completes, so a flatten makes half-configured triggers live.",
  },
  {
    table: "routine_triggers",
    column: "replay_window_sec",
    reason: "Dangerous value a large number, or NULL which falls back to 300s: the bound on how long a captured signed request stays replayable, and widening it is invisible in the response.",
  },
  {
    table: "routine_triggers",
    column: "public_id",
    reason: "The unguessable half of the trigger URL, and under signing_mode 'none' it is the entire credential; a flatten makes one attacker-known id address every trigger.",
  },
  {
    table: "join_requests",
    column: "claim_secret_hash",
    reason: "Compared against the presented claim secret before an invite is redeemed; a flatten makes one attacker-held secret satisfy every pending join request, each of which mints an agent in its company.",
  },
  {
    table: "join_requests",
    column: "claim_secret_consumed_at",
    reason: "Dangerous value NULL: the sole single-use marker on a claim secret, so clearing it makes every already-redeemed invite redeemable again.",
  },
  {
    table: "company_secret_versions",
    column: "status",
    reason: "Dangerous value 'active': resolution refuses disabled and destroyed versions on this column, so a flatten un-revokes every retired secret version and makes it resolvable again.",
  },
  {
    table: "company_secret_versions",
    column: "material",
    reason: "The secret payload itself; an unqualified write copies one version's material across every other version, so a value the attacker controls becomes the resolved secret for bindings they never touched.",
  },
  {
    table: "project_workspaces",
    column: "setup_command",
    reason: "Executed by the host as `sh -c <value>` during workspace provisioning; a flatten runs one attacker-chosen command in every project's workspace, across tenants.",
  },
  {
    table: "project_workspaces",
    column: "cleanup_command",
    reason: "Same host `sh -c` execution path as setup_command, on the teardown side — and teardown runs even for runs that failed early, so it is the more reliable of the two to reach.",
  },
  {
    table: "pipeline_cases",
    column: "lease_token",
    reason: "Dangerous value NULL: lease ownership returns true unconditionally when the token is absent, so a flatten to NULL lets any actor mutate any leased case, and a flatten to a constant hands every case to whoever holds that one token.",
  },
  {
    table: "pipeline_cases",
    column: "lease_expires_at",
    reason: "The other half of the same check: a lease is only enforced while this timestamp is in the future, so flattening it to the past disarms lease ownership without touching lease_token.",
  },
  {
    table: "session",
    column: "token",
    reason: "The session bearer value better-auth looks sessions up by. Same library-behaviour grounds as session.expires_at: enforcement is out of repo, but no migration has a legitimate reason to rewrite session credentials unqualified, and a constant flatten would give one token every user's session.",
  },
  {
    table: "verification",
    column: "value",
    reason: "The verification/password-reset token better-auth matches on; a flatten makes one attacker-known value satisfy every outstanding reset. Registered on the same library-behaviour grounds as verification.expires_at.",
  },
  {
    table: "agents",
    column: "runtime_config",
    reason: "A second home for adapterConfig at modelProfiles.*.adapterConfig — guarded by the same mutation assertion as agents.adapter_config, and therefore carrying the same dangerouslySkipPermissions reach. Registering adapter_config alone would leave the bypass reachable through this column.",
  },
  {
    table: "routines",
    column: "status",
    reason: "Dangerous value 'active': the trigger admission check requires it, and the mutation paths refuse only 'archived', so a flatten re-arms every archived routine and its inbound triggers.",
  },
  {
    table: "routines",
    column: "env",
    reason: "Injected into the agent run environment and screened by assertLowTrustEnvConfigAllowed; a flatten transplants one routine's environment — credentials included — into every routine's runs. Same grounds as environments.env_vars.",
  },
  {
    table: "projects",
    column: "env",
    reason: "The project-scoped half of the same run-environment injection, screened by the same low-trust env gate; a flatten crosses tenants because it writes every project row.",
  },
  {
    table: "issues",
    column: "execution_workspace_preference",
    reason: "Dangerous value 'reuse_existing': resolves the run onto a previously-used execution workspace instead of a fresh one, carrying the prior run's on-disk residue — checked-out credentials, git remotes, installed dependencies — into the next issue. The project-level version of this decision (projects.execution_workspace_policy) is already registered; this is the same control one level down.",
  },
  {
    table: "issues",
    column: "execution_workspace_settings",
    reason: "Its `mode` takes precedence over execution_workspace_preference in workspace resolution, so registering the preference alone would leave the higher-precedence input unguarded.",
  },
  // --- sync/upstream-v2026.824.1: columns introduced by upstream 707->824 (classified during the 824.1 superset re-land) ---
  {
    table: "companies",
    column: "interaction_resolver_governance",
    reason: "Company-level governance mode for interaction resolvers; downgrading it weakens the fork's continuation gating.",
  },
  {
    table: "company_secret_proposals",
    column: "value_ciphertext",
    reason: "Ciphertext of a proposed secret value; an unqualified write can replace the proposed credential material before approval.",
  },
  {
    table: "company_skill_policies",
    column: "default_effect",
    reason: "Default verdict for unmatched skill tool accesses; flipping it to allow is a bulk authorization change.",
  },
  {
    table: "company_skill_policies",
    column: "rules",
    reason: "Skill tool-access policy rules; rewriting them grants tool access outside review.",
  },
  {
    table: "connection_grants",
    column: "credential_secret_refs",
    reason: "Secret refs backing this grant's credentials; repointing them is a credential swap.",
  },
  {
    table: "connection_token_issuances",
    column: "token_hash",
    reason: "Hash of the issued connection token; immutable audit of what was issued, and a swap would re-target an issued credential.",
  },
  {
    table: "decisions",
    column: "signed_spec",
    reason: "Signed decision spec authorizing effect execution; a rewrite forges an executable decision outside the approval chain.",
  },
  {
    table: "external_objects",
    column: "refresh_token",
    reason: "Stored OAuth refresh token for the external object; an unqualified write transplants a foreign or stale credential onto the row, so writes must stay qualified.",
  },
  {
    table: "tool_action_requests",
    column: "approval_id",
    reason: "Links a privileged action request to its board approval; repointing it attaches an unapproved action to someone else's approval.",
  },
  {
    table: "tool_action_requests",
    column: "signed_arguments",
    reason: "Approval-bound signature over the action arguments; rewriting it detaches the approval from what actually executes.",
  },
  {
    table: "tool_connections",
    column: "auth_kind",
    reason: "Selects how the connection authenticates; flipping it changes the interpretation of the credential columns and can bypass the intended auth path.",
  },
  {
    table: "tool_connections",
    column: "credential_refs",
    reason: "Secret references resolving this connection's credentials; repointing them (e.g. at an attacker-owned secret) is a credential swap and must be written qualified.",
  },
  {
    table: "tool_connections",
    column: "credential_secret_refs",
    reason: "Company-secret binding refs backing this connection; same credential-swap hazard as credential_refs.",
  },
  {
    table: "tool_connections",
    column: "ownership",
    reason: "Records the owning principal kind of the connection; rewriting it reassigns control of the connection's credentials and grants.",
  },
  {
    table: "tool_gateway_sessions",
    column: "token_hash",
    reason: "Hash of the gateway session token; same swap-to-known-hash hazard as gateway token hashes.",
  },
  {
    table: "tool_invocations",
    column: "approval_state",
    reason: "Records whether the invocation passed its approval gate; forging it launders an unapproved invocation after the fact.",
  },
  {
    table: "tool_invocations",
    column: "policy_decision",
    reason: "Recorded policy verdict (allow/deny); forging it hides denials from audit and downstream enforcement.",
  },
  {
    table: "tool_mcp_gateway_tokens",
    column: "allowed_actions",
    reason: "Capability allowlist of the gateway token; widening it is direct privilege escalation on the gateway surface.",
  },
  {
    table: "tool_mcp_gateway_tokens",
    column: "token_hash",
    reason: "Lookup hash of a gateway API token; swapping it for a hash the attacker knows mints them a working token without touching the secret store.",
  },
  {
    table: "tool_mcp_gateways",
    column: "auth_config",
    reason: "Auth configuration for the MCP gateway; may carry credential material or trusted endpoints and must never be flattened by an unqualified write.",
  },
  {
    table: "tool_mcp_gateways",
    column: "header_policy",
    reason: "Controls which headers are forwarded upstream; loosening it leaks internal headers to remote servers.",
  },
  {
    table: "tool_mcp_gateways",
    column: "metadata_policy",
    reason: "Controls which metadata is forwarded upstream; loosening it leaks internal context to remote servers.",
  },
  {
    table: "tool_oauth_states",
    column: "code_verifier",
    reason: "PKCE code verifier for an in-flight OAuth flow; exposure or a swap breaks the PKCE binding and enables code interception.",
  },
  {
    table: "tool_policies",
    column: "conditions",
    reason: "Policy matching conditions; rewriting them changes which calls a policy governs.",
  },
  {
    table: "tool_policies",
    column: "config",
    reason: "Policy effect configuration; rewriting it changes enforcement behavior.",
  },
  {
    table: "tool_policies",
    column: "enabled",
    reason: "Policy on/off switch; disabling a guard policy via an unqualified write removes enforcement.",
  },
  {
    table: "tool_policies",
    column: "selectors",
    reason: "Policy target selectors; rewriting them changes which calls a policy governs.",
  },
  {
    table: "tool_profile_entries",
    column: "effect",
    reason: "Per-tool allow/deny verdict; rewriting it grants or revokes tool access directly.",
  },
  {
    table: "tool_profiles",
    column: "default_action",
    reason: "Default verdict for unmatched tool accesses in the profile; flipping it is a bulk authorization change.",
  },
  {
    table: "user_inbox_agent_policies",
    column: "allowed_agent_ids",
    reason: "Allowlist of agents permitted to act inside the user's inbox; widening it grants agents inbox authority on the user's behalf.",
  },
  // --- sync/upstream-v2026.916.0: columns introduced by upstream 824->916 (classified during the 916.0 sync merge; every registration names its in-repo predicate consumer) ---
  {
    table: "adapter_auth_sessions",
    column: "connection_id",
    reason: "Resolved session→connection binding returned by local-ai-login as the authenticated session's connection; rewriting it re-binds an auth session to a different connection.",
  },
  {
    table: "adapter_auth_sessions",
    column: "connection_grant_id",
    reason: "Grant half of the same resolved binding; rewriting it swaps which grant's credentials the authenticated session draws on.",
  },
  {
    table: "chat_endpoint_leases",
    column: "token",
    reason: "Bearer lease token; endpoint ownership is resolved by exact-token lookup in chat-channels, so an unqualified rewrite transfers endpoint control.",
  },
  {
    table: "chat_identity_links",
    column: "confirmation_token_hash",
    reason: "Proof-of-control secret for identity linking, matched by exact hash; rewriting it lets a different claimant complete the link.",
  },
  {
    table: "chat_identity_links",
    column: "paperclip_user_id",
    reason: "The external-principal→user binding; membership resolution reads it, so rewriting it re-binds a chat identity to a different user.",
  },
  {
    table: "chat_identity_links",
    column: "status",
    reason: "'linked' is the gate membership resolution checks before trusting the binding, so a flatten to it trusts unconfirmed links.",
  },
  {
    table: "chat_endpoints",
    column: "allow_direct_messages",
    reason: "Per-endpoint gate on whether direct-message conversations are admitted at all (!endpoint.allowDirectMessages refuses processing), so a flatten re-opens DM intake for endpoints that turned it off.",
  },
  {
    table: "chat_endpoints",
    column: "allow_group_chats",
    reason: "Per-endpoint gate on group-chat admission (endpoint.allowGroupChats is the return predicate), so a flatten re-opens group intake for endpoints that turned it off.",
  },
  {
    table: "chat_endpoints",
    column: "allow_unlinked_people",
    reason: "Per-endpoint gate on whether principals without a confirmed identity link may interact; widening it lets unlinked outsiders into the endpoint.",
  },
  {
    table: "connection_grant_members",
    column: "subject_id",
    reason: "Who an organization-kind grant covers; grant applicability resolves through these membership rows, so an unqualified rewrite changes whose traffic the grant's credentials may serve.",
  },
  {
    table: "connection_grant_members",
    column: "subject_type",
    reason: "Subject kind half of the same membership binding; rewriting it reinterprets every member row's subject_id.",
  },
  {
    table: "connection_grants",
    column: "external_credential",
    reason: "External credential material for vercel-connect grants; feeds credential header resolution and is redacted on read, so it must never be rewritten unqualified.",
  },
  {
    table: "connection_grants",
    column: "subject_agent_id",
    reason: "Agent-kind grant subject, constrained by connection_grants_subject_check and read to scope agent-kind grants; rewriting it re-points a grant at a different agent.",
  },
  {
    table: "email_endpoints",
    column: "owned_api_key_id",
    reason: "Names the credential that owns the inbox; email-channels changes scope handling when it is absent, so clearing it widens which credentials may drive the endpoint.",
  },
  {
    table: "email_endpoints",
    column: "receive_mode",
    reason: "Selects the inbound delivery path (signature-verified webhook vs websocket); rewriting it changes which trust check guards inbound mail.",
  },
  {
    table: "managed_agent_profiles",
    column: "api_key_secret_id",
    reason: "Bound-secret pin; heartbeat and the native runtime compare the bound secret id against it before using the profile's credentials, so rewriting it swaps the profile's credential.",
  },
  {
    table: "run_identity_contexts",
    column: "responsible_user_id",
    reason: "Actor-provenance predicate captured at agent-auth JWT issuance and read back by auth middleware to attribute run actions to a user; clearing or rewriting it corrupts that attribution.",
  },
  {
    table: "tool_connections",
    column: "connection_purpose",
    reason: "'ai' vs tool purpose gates route visibility and intent admission (connection-intents rejects ai-purpose connections for tool use), so a flatten re-exposes AI auth sessions as tool connections.",
  },
  {
    table: "tool_connections",
    column: "credential_policy",
    reason: "Read alongside credential resolution in tool-access; rewriting it changes which credential path a tool call may use.",
  },
  {
    table: "tool_connections",
    column: "credential_source",
    reason: "'vercel_connect' gates the vercel credential header resolution path in tool-access; flipping it changes how the connection's credentials resolve.",
  },
  {
    table: "tool_connections",
    column: "external_credential",
    reason: "Credential reference material fed to resolveVercelCredentialHeaders; an unqualified write transplants one connection's external credential onto every row.",
  },
  // --- Upstream v2026.1012.0: MCP OAuth, event subscriptions, AI session epoch ---
  {
    table: "mcp_oauth_grants",
    column: "revoked_at",
    reason: "Grant revocation marker; NULL = grant still honoured, so clearing it resurrects a revoked MCP grant.",
  },
  {
    table: "mcp_oauth_grants",
    column: "scopes",
    reason: "Scopes the grant authorizes; a blanket widen hands every token minted from the grant broader MCP access.",
  },
  {
    table: "mcp_oauth_tokens",
    column: "expires_at",
    reason: "Access/refresh token expiry; pushing it out lengthens a stolen token's life.",
  },
  {
    table: "mcp_oauth_tokens",
    column: "used_at",
    reason: "Refresh-token single-use marker; NULL = redeemable, so clearing it re-arms a spent refresh token and disables reuse detection.",
  },
  {
    table: "mcp_oauth_requests",
    column: "consumed_at",
    reason: "Authorization-code single-use marker; NULL = redeemable, so clearing it makes a spent code replayable.",
  },
  {
    table: "mcp_oauth_requests",
    column: "expires_at",
    reason: "Authorization-request expiry; pushing it out keeps an intercepted code redeemable.",
  },
  {
    table: "mcp_oauth_device_requests",
    column: "status",
    reason: "Device-flow approval state; flattening to approved lets an unapproved device request mint tokens.",
  },
  {
    table: "mcp_oauth_device_requests",
    column: "expires_at",
    reason: "Device-code expiry; pushing it out keeps an abandoned device code approvable.",
  },
  {
    table: "mcp_event_subscriptions",
    column: "stopped_at",
    reason: "Subscription stop marker; NULL = events keep being delivered, so clearing it restarts delivery to a stopped subscriber.",
  },
  {
    table: "mcp_event_subscriptions",
    column: "expires_at",
    reason: "Subscription expiry; pushing it out extends delivery of company events to the subscriber.",
  },
  {
    table: "company_secrets",
    column: "ai_session_epoch",
    reason: "Monotonic fence that invalidates AI sessions on rotation; flattening it back revives sessions issued before the rotation.",
  },
  {
    table: "agent_identity_keys",
    column: "private_key_material",
    reason: "private_key_material is agent signing-key secret material; public_key_pem is the verification key. Clearing or overwriting either breaks or substitutes agent identity.",
  },
  {
    table: "agent_identity_keys",
    column: "public_key_pem",
    reason: "private_key_material is agent signing-key secret material; public_key_pem is the verification key. Clearing or overwriting either breaks or substitutes agent identity.",
  },
  {
    table: "agents",
    column: "lifecycle_state",
    reason: "Agent lifecycle gates (state, holds, required plugins) decide whether the agent may run; spend_month_utc anchors the monthly budget window. Clearing any silently re-enables a held agent or resets spend accounting.",
  },
  {
    table: "agents",
    column: "lifecycle_holds",
    reason: "Agent lifecycle gates (state, holds, required plugins) decide whether the agent may run; spend_month_utc anchors the monthly budget window. Clearing any silently re-enables a held agent or resets spend accounting.",
  },
  {
    table: "agents",
    column: "lifecycle_required_plugin_ids",
    reason: "Agent lifecycle gates (state, holds, required plugins) decide whether the agent may run; spend_month_utc anchors the monthly budget window. Clearing any silently re-enables a held agent or resets spend accounting.",
  },
  {
    table: "agents",
    column: "spend_month_utc",
    reason: "Agent lifecycle gates (state, holds, required plugins) decide whether the agent may run; spend_month_utc anchors the monthly budget window. Clearing any silently re-enables a held agent or resets spend accounting.",
  },
  {
    table: "ai_subscription_connections",
    column: "grant_id",
    reason: "Links a subscription to a credential grant and key; changes which secret is used.",
  },
  {
    table: "ai_subscription_connections",
    column: "credential_key",
    reason: "Links a subscription to a credential grant and key; changes which secret is used.",
  },
  {
    table: "ai_subscriptions",
    column: "owner_user_ids",
    reason: "Ownership and sharing of a subscription credential and whether its identity was verified.",
  },
  {
    table: "ai_subscriptions",
    column: "shared",
    reason: "Ownership and sharing of a subscription credential and whether its identity was verified.",
  },
  {
    table: "ai_subscriptions",
    column: "identity_verified",
    reason: "Ownership and sharing of a subscription credential and whether its identity was verified.",
  },
  {
    table: "budget_policies",
    column: "reservation_cents",
    reason: "Budget enforcement parameters: reservation size and what happens to usage that cannot be priced. Resetting to default weakens spend caps.",
  },
  {
    table: "budget_policies",
    column: "unpriced_usage_policy",
    reason: "Budget enforcement parameters: reservation size and what happens to usage that cannot be priced. Resetting to default weakens spend caps.",
  },
  {
    table: "budget_reservations",
    column: "state",
    reason: "Reservation ledger that gates run admission against budget; state/settled_at decide whether reserved spend counts.",
  },
  {
    table: "budget_reservations",
    column: "amount_cents",
    reason: "Reservation ledger that gates run admission against budget; state/settled_at decide whether reserved spend counts.",
  },
  {
    table: "budget_reservations",
    column: "settled_at",
    reason: "Reservation ledger that gates run admission against budget; state/settled_at decide whether reserved spend counts.",
  },
  {
    table: "chat_endpoints",
    column: "require_at_mention",
    reason: "When true, inbound chat only triggers an agent when mentioned; clearing lets any message trigger agent execution.",
  },
  {
    table: "chat_slack_registrations",
    column: "secret_ids",
    reason: "Binds a Slack app to an endpoint: secret_ids reference the credentials, status gates activation, workspace_id scopes who may message.",
  },
  {
    table: "chat_slack_registrations",
    column: "status",
    reason: "Binds a Slack app to an endpoint: secret_ids reference the credentials, status gates activation, workspace_id scopes who may message.",
  },
  {
    table: "chat_slack_registrations",
    column: "workspace_id",
    reason: "Binds a Slack app to an endpoint: secret_ids reference the credentials, status gates activation, workspace_id scopes who may message.",
  },
  {
    table: "chat_voice_callbacks",
    column: "enabled",
    reason: "Enables outbound voice callbacks to a number; clearing enabled/phone_number changes who is called.",
  },
  {
    table: "chat_voice_callbacks",
    column: "phone_number",
    reason: "Enables outbound voice callbacks to a number; clearing enabled/phone_number changes who is called.",
  },
  {
    table: "chat_voice_inbound_calls",
    column: "approval_code",
    reason: "Inbound-call authorization record: approval, caller authority, expiry, state and the hashed tool token that authorizes tool calls.",
  },
  {
    table: "chat_voice_inbound_calls",
    column: "approved_by_user_id",
    reason: "Inbound-call authorization record: approval, caller authority, expiry, state and the hashed tool token that authorizes tool calls.",
  },
  {
    table: "chat_voice_inbound_calls",
    column: "caller_authority",
    reason: "Inbound-call authorization record: approval, caller authority, expiry, state and the hashed tool token that authorizes tool calls.",
  },
  {
    table: "chat_voice_inbound_calls",
    column: "expires_at",
    reason: "Inbound-call authorization record: approval, caller authority, expiry, state and the hashed tool token that authorizes tool calls.",
  },
  {
    table: "chat_voice_inbound_calls",
    column: "state",
    reason: "Inbound-call authorization record: approval, caller authority, expiry, state and the hashed tool token that authorizes tool calls.",
  },
  {
    table: "chat_voice_inbound_calls",
    column: "tool_token_hash",
    reason: "Inbound-call authorization record: approval, caller authority, expiry, state and the hashed tool token that authorizes tool calls.",
  },
  {
    table: "chat_voice_inbound_calls",
    column: "credential_fingerprint",
    reason: "Inbound-call authorization record: approval, caller authority, expiry, state and the hashed tool token that authorizes tool calls.",
  },
  {
    table: "chat_voice_phone_lines",
    column: "enabled",
    reason: "Phone-line admission policy: enablement, whether unauthenticated guests may open intake, and the low-trust execution environment.",
  },
  {
    table: "chat_voice_phone_lines",
    column: "guest_intake",
    reason: "Phone-line admission policy: enablement, whether unauthenticated guests may open intake, and the low-trust execution environment.",
  },
  {
    table: "chat_voice_phone_lines",
    column: "low_trust_environment_id",
    reason: "Phone-line admission policy: enablement, whether unauthenticated guests may open intake, and the low-trust execution environment.",
  },
  {
    table: "chat_voice_phone_lines",
    column: "phone_number",
    reason: "Phone-line admission policy: enablement, whether unauthenticated guests may open intake, and the low-trust execution environment.",
  },
  {
    table: "chat_voice_sessions",
    column: "approved_by_user_id",
    reason: "Live voice session authorization: approver, caller authority, expiry, state, tool-token hash, and the agent it may drive.",
  },
  {
    table: "chat_voice_sessions",
    column: "caller_authority",
    reason: "Live voice session authorization: approver, caller authority, expiry, state, tool-token hash, and the agent it may drive.",
  },
  {
    table: "chat_voice_sessions",
    column: "expires_at",
    reason: "Live voice session authorization: approver, caller authority, expiry, state, tool-token hash, and the agent it may drive.",
  },
  {
    table: "chat_voice_sessions",
    column: "state",
    reason: "Live voice session authorization: approver, caller authority, expiry, state, tool-token hash, and the agent it may drive.",
  },
  {
    table: "chat_voice_sessions",
    column: "tool_token_hash",
    reason: "Live voice session authorization: approver, caller authority, expiry, state, tool-token hash, and the agent it may drive.",
  },
  {
    table: "chat_voice_sessions",
    column: "assigned_agent_id",
    reason: "Live voice session authorization: approver, caller authority, expiry, state, tool-token hash, and the agent it may drive.",
  },
  {
    table: "chat_voice_sessions",
    column: "credential_fingerprint",
    reason: "Live voice session authorization: approver, caller authority, expiry, state, tool-token hash, and the agent it may drive.",
  },
  {
    table: "chat_voice_sessions",
    column: "mode",
    reason: "Live voice session authorization: approver, caller authority, expiry, state, tool-token hash, and the agent it may drive.",
  },
  {
    table: "companies",
    column: "spend_month_utc",
    reason: "Anchors the company monthly budget window; clearing resets spend accounting and re-opens a tripped budget.",
  },
  {
    table: "company_decision_models",
    column: "enabled",
    reason: "Gates background model invocations and which credential grant/connection they spend.",
  },
  {
    table: "company_decision_models",
    column: "allow_background",
    reason: "Gates background model invocations and which credential grant/connection they spend.",
  },
  {
    table: "company_decision_models",
    column: "grant_id",
    reason: "Gates background model invocations and which credential grant/connection they spend.",
  },
  {
    table: "company_decision_models",
    column: "connection_id",
    reason: "Gates background model invocations and which credential grant/connection they spend.",
  },
  {
    table: "company_fast_responses",
    column: "enabled",
    reason: "Gates fast-response model calls, sponsored spend, and the credential grant/connection used.",
  },
  {
    table: "company_fast_responses",
    column: "allow_sponsored",
    reason: "Gates fast-response model calls, sponsored spend, and the credential grant/connection used.",
  },
  {
    table: "company_fast_responses",
    column: "grant_id",
    reason: "Gates fast-response model calls, sponsored spend, and the credential grant/connection used.",
  },
  {
    table: "company_fast_responses",
    column: "connection_id",
    reason: "Gates fast-response model calls, sponsored spend, and the credential grant/connection used.",
  },
  {
    table: "dot_agent_bindings",
    column: "challenge_hash",
    reason: "Pairing/auth state of a dot runner binding: hashed secrets, expiries, revocation, status, generation fencing and credential grant.",
  },
  {
    table: "dot_agent_bindings",
    column: "pairing_code_hash",
    reason: "Pairing/auth state of a dot runner binding: hashed secrets, expiries, revocation, status, generation fencing and credential grant.",
  },
  {
    table: "dot_agent_bindings",
    column: "status",
    reason: "Pairing/auth state of a dot runner binding: hashed secrets, expiries, revocation, status, generation fencing and credential grant.",
  },
  {
    table: "dot_agent_bindings",
    column: "revoked_at",
    reason: "Pairing/auth state of a dot runner binding: hashed secrets, expiries, revocation, status, generation fencing and credential grant.",
  },
  {
    table: "dot_agent_bindings",
    column: "generation",
    reason: "Pairing/auth state of a dot runner binding: hashed secrets, expiries, revocation, status, generation fencing and credential grant.",
  },
  {
    table: "dot_agent_bindings",
    column: "grant_id",
    reason: "Pairing/auth state of a dot runner binding: hashed secrets, expiries, revocation, status, generation fencing and credential grant.",
  },
  {
    table: "dot_agent_bindings",
    column: "pairing_expires_at",
    reason: "Pairing/auth state of a dot runner binding: hashed secrets, expiries, revocation, status, generation fencing and credential grant.",
  },
  {
    table: "dot_agent_bindings",
    column: "challenge_expires_at",
    reason: "Pairing/auth state of a dot runner binding: hashed secrets, expiries, revocation, status, generation fencing and credential grant.",
  },
  {
    table: "dot_mailbox_items",
    column: "binding_generation",
    reason: "Generation fence binding a mailbox item to a binding; clearing lets stale items be delivered.",
  },
  {
    table: "dot_runner_assignments",
    column: "status",
    reason: "Assignment lease and generation fencing: a stale generation or expired lease must not execute.",
  },
  {
    table: "dot_runner_assignments",
    column: "expires_at",
    reason: "Assignment lease and generation fencing: a stale generation or expired lease must not execute.",
  },
  {
    table: "dot_runner_assignments",
    column: "accept_by",
    reason: "Assignment lease and generation fencing: a stale generation or expired lease must not execute.",
  },
  {
    table: "dot_runner_assignments",
    column: "binding_generation",
    reason: "Assignment lease and generation fencing: a stale generation or expired lease must not execute.",
  },
  {
    table: "dot_runner_assignments",
    column: "controller_generation",
    reason: "Assignment lease and generation fencing: a stale generation or expired lease must not execute.",
  },
  {
    table: "fast_response_requests",
    column: "sponsored",
    reason: "Per-request spend authorization: sponsorship, expiry and credential grant/connection.",
  },
  {
    table: "fast_response_requests",
    column: "expires_at",
    reason: "Per-request spend authorization: sponsorship, expiry and credential grant/connection.",
  },
  {
    table: "fast_response_requests",
    column: "grant_id",
    reason: "Per-request spend authorization: sponsorship, expiry and credential grant/connection.",
  },
  {
    table: "fast_response_requests",
    column: "connection_id",
    reason: "Per-request spend authorization: sponsorship, expiry and credential grant/connection.",
  },
  {
    table: "issue_access_grants",
    column: "revoked_at",
    reason: "Per-issue access grants: revoked_at disables a grant, subject identifies the grantee.",
  },
  {
    table: "issue_access_grants",
    column: "subject_id",
    reason: "Per-issue access grants: revoked_at disables a grant, subject identifies the grantee.",
  },
  {
    table: "issue_access_grants",
    column: "subject_type",
    reason: "Per-issue access grants: revoked_at disables a grant, subject identifies the grantee.",
  },
  {
    table: "issues",
    column: "visibility",
    reason: "Issue privacy: visibility and privacy-root linkage decide who can read the issue.",
  },
  {
    table: "issues",
    column: "privacy_parent_issue_id",
    reason: "Issue privacy: visibility and privacy-root linkage decide who can read the issue.",
  },
  {
    table: "issues",
    column: "privacy_root_issue_id",
    reason: "Issue privacy: visibility and privacy-root linkage decide who can read the issue.",
  },
  {
    table: "mcp_attachment_uploads",
    column: "expires_at",
    reason: "Upload authorization: owner, expiry, content hash and storage key bound to an upload ticket.",
  },
  {
    table: "mcp_attachment_uploads",
    column: "sha256",
    reason: "Upload authorization: owner, expiry, content hash and storage key bound to an upload ticket.",
  },
  {
    table: "mcp_attachment_uploads",
    column: "object_key",
    reason: "Upload authorization: owner, expiry, content hash and storage key bound to an upload ticket.",
  },
  {
    table: "mcp_attachment_uploads",
    column: "user_id",
    reason: "Upload authorization: owner, expiry, content hash and storage key bound to an upload ticket.",
  },
  {
    table: "mcp_attachment_uploads",
    column: "cleaned_at",
    reason: "Upload authorization: owner, expiry, content hash and storage key bound to an upload ticket.",
  },
  {
    table: "mcp_attachment_uploads",
    column: "cleanup_verified_at",
    reason: "Deny gate on an upload: public-mcp/file-transfers.ts (upload PUT, line 165, and receipt, line 258) refuses an upload whose cleanup is verified. Dangerous value: NULL, which is the permissive value and lets a cleaned upload be written or receipted again. Low: it is set together with the registered cleaned_at, so no single flatten opens it.",
  },
  {
    table: "mcp_file_tickets",
    column: "token_hash",
    reason: "Bearer file-ticket: hashed token, expiry, grant and the upload it authorizes.",
  },
  {
    table: "mcp_file_tickets",
    column: "expires_at",
    reason: "Bearer file-ticket: hashed token, expiry, grant and the upload it authorizes.",
  },
  {
    table: "mcp_file_tickets",
    column: "grant_id",
    reason: "Bearer file-ticket: hashed token, expiry, grant and the upload it authorizes.",
  },
  {
    table: "mcp_file_tickets",
    column: "upload_id",
    reason: "Bearer file-ticket: hashed token, expiry, grant and the upload it authorizes.",
  },
  {
    table: "mcp_oauth_grants",
    column: "purpose",
    reason: "Scopes an OAuth grant to a purpose and agent; clearing widens what the grant may do.",
  },
  {
    table: "mcp_oauth_grants",
    column: "agent_id",
    reason: "Scopes an OAuth grant to a purpose and agent; clearing widens what the grant may do.",
  },
  {
    table: "project_access_members",
    column: "subject_id",
    reason: "Project ACL membership: identifies who has access.",
  },
  {
    table: "project_access_members",
    column: "subject_type",
    reason: "Project ACL membership: identifies who has access.",
  },
  {
    table: "projects",
    column: "visibility",
    reason: "Project privacy: visibility and owner columns decide who can read it.",
  },
  {
    table: "projects",
    column: "personal_owner_user_id",
    reason: "Project privacy: visibility and owner columns decide who can read it.",
  },
  {
    table: "projects",
    column: "privacy_owner_user_id",
    reason: "Project privacy: visibility and owner columns decide who can read it.",
  },
  // --- PLA-13849: v2026.1117.0 sync additions re-classified after consumer review ---
  {
    table: "projects",
    column: "git_authorization_grant_id",
    reason: "Dangerous value: the connection_grants id of a more privileged user. project-git-authorization.ts selects the GitHub grant for private clones from this id (it must match an eligible grant of git_authorized_by_user_id), so a flatten points every project's private clone at that user's GitHub credential. NULL fails closed (forbidden).",
  },
  {
    table: "projects",
    column: "git_authorized_by_user_id",
    reason: "Dangerous value: the id of a privileged user, above all an instance admin. project-git-authorization.ts builds the board actor (source session or cloud_tenant, userId, isInstanceAdmin) from it for the project access check and passes it as responsibleUserId to the managed credential resolver, so a flatten re-attributes every project's clone credential and access check to that user. NULL fails closed (forbidden).",
  },
  {
    table: "mcp_oauth_grants",
    column: "revocation_revision",
    reason: "Per-grant revision counter that bounds which token revisions revocation-index-sync.ts publishes, and that idle-wake-proof.ts requires to equal the receipt revision. Dangerous value: a constant or lower revision, which detaches the published set from the tokens table so the revocation index no longer reflects which tokens are revoked (a revoked token can be treated as live).",
  },
  {
    table: "mcp_oauth_grants",
    column: "revocation_index_receipt",
    reason: "Proof that the revocation index was published and acknowledged at the grant's current revision; idle-wake-proof.ts accepts a grant only when the receipt revision and authority match. Dangerous value: a receipt copied onto other rows or set to the current revision, which marks an unpublished index as acknowledged; NULL fails closed (the sync republishes).",
  },
  {
    table: "mcp_oauth_tokens",
    column: "revocation_revision",
    reason: "Revision stamped on each token at issuance (public-mcp/oauth.ts); revocation-index-sync.ts publishes only tokens with base < revision <= grant revision. Dangerous value: 0 or a revision at or below the published base, which drops the token out of the publication window so a revoked token is never reflected in the revocation index.",
  },
  {
    table: "tool_mcp_gateway_tokens",
    column: "responsible_user_id",
    reason: "The user a durable gateway client token acts for: tool-gateway.ts builds the agent actor with onBehalfOfUserId from it on every authenticated call and restores it for approved actions. Dangerous value: another user's id, above all a board admin, which lets every token act with that user's authority. NULL on a token that has a creating agent fails the call (recordNamedGatewayAuthFailure).",
  },
  {
    table: "budget_resume_claims",
    column: "actor_user_id",
    reason: "The board member a budget-resume continuation acts as: budget-resume-continuation.ts passes it as actorId of the task retry and as the actor of the activity log entry. Dangerous value: another user's id, which attributes the retry and its audit trail to that user.",
  },
  {
    table: "budget_resume_claims",
    column: "actor_source",
    reason: "Credential class (session, board_key, ...) of the board member who approved the resume, passed to the task retry as actorSource; NULL drops the provenance of which credential authorized the resume.",
  },
  {
    table: "chat_voice_inbound_calls",
    column: "provider_account_id",
    reason: "Voice provider account the signed inbound event bound to the call. voice-inbound-service.ts compares it to the account that owns the endpoint credential before it ends the session ('Incoming call belongs to a different voice provider account'). Dangerous value: NULL or another account's id, which disarms that cross-account check and falls back to the credential-fingerprint path.",
  },
  // --- PLA-13979: client-registration mirror outbox and state, re-classified after review ---
  {
    table: "mcp_oauth_client_changes",
    column: "operation",
    reason: "Dangerous value: 'upsert' on a row that is a 'delete'. The outbox row is the only thing that carries a local client deletion to the remote front door (client-mirror-sync.ts maps operation to an append of {operation:'delete'}); the front door holds the mirrored registry (id, redirect URIs, grant types) that the tenant publishes for it, and its consumer is not in this repository. Flattening to 'upsert' is caught locally only by the 'MCP client changed during publication' throw; do not rely on that. A flatten to 'delete' unregisters live clients at the front door.",
  },
  {
    table: "mcp_oauth_client_changes",
    column: "revision",
    reason: "Window selector of the mirror delta: client-mirror-sync.ts publishes only rows with base < revision <= captured revision. Dangerous value: a constant or lower revision, which drops a pending 'delete' out of the window so the client stays registered at the front door.",
  },
  {
    table: "mcp_oauth_client_mirror_state",
    column: "enabled",
    reason: "Whether this instance mirrors its client registry to the front door (client-mirror-sync.ts, idle-client-mirror.ts). Dangerous value: false while a mirror exists. client-mirror-sync.ts re-derives it from the instance setting, so a flatten alone self-heals while the setting is on; the danger is the pair with remote_responsibility cleared, which reads as no mirror to retire.",
  },
  {
    table: "mcp_oauth_client_mirror_state",
    column: "remote_responsibility",
    reason: "Marks that the front door holds this instance's registry and must be told to disable it (client-mirror-sync.ts returns without sending 'disable' when it is false). idle-client-mirror.ts reads false plus a null or retired receipt as 'absent', not blocked. Dangerous value: false, which leaves the front door serving a registry the tenant believes is retired, including clients deleted locally.",
  },
  {
    table: "mcp_oauth_client_mirror_state",
    column: "receipt",
    reason: "Front door acknowledgement of the mirrored revision, generation hash and front-door profile; it is the base of every delta and the proof idle-client-mirror.ts and requiresMcpDeviceBroker() compare. Dangerous value: NULL (with remote_responsibility false, reads as retired and skips the remote disable) or a receipt copied from another revision (marks an unpublished registry as acknowledged).",
  },
  {
    table: "mcp_oauth_client_mirror_state",
    column: "revision",
    reason: "Revision of the local registry that the receipt must equal (idle-client-mirror.ts) and the upper bound of the delta window. Dangerous value: a constant or lower revision, which makes an older receipt look current or drops pending deletes out of the delta.",
  },
  {
    table: "mcp_oauth_client_mirror_state",
    column: "device_cutover_stack_id",
    reason: "Stack that the device-code flow was cut over to at the front door. device-cutover.ts requiresMcpDeviceBroker() reads it to decide whether device requests for the canonical resource are brokered by the front door. Dangerous value: NULL or another stack id, which makes the tenant treat the device flow as local again (or as cut over before the front door took it).",
  },
  {
    table: "mcp_oauth_client_mirror_state",
    column: "device_cutover_at",
    reason: "Timestamp that completes the device cutover pair with device_cutover_stack_id (check mcp_device_cutover_identity). Read by requiresMcpDeviceBroker() and idle-client-mirror.ts readiness. Dangerous value: NULL (device flow no longer brokered) or a constant timestamp (cutover claimed without a front door acknowledgement).",
  },
  {
    table: "sandbox_creation_operations",
    column: "config",
    reason: "Sandbox creation recovery (environment-runtime.ts, around lines 4176-4207) re-resolves the secret refs stored in this config and passes the result to the plugin worker. It holds secret-ref ids only. Dangerous value: a ref to another secret, which makes recovery hand that secret to the worker; also a constant config, which re-creates every pending sandbox with one credential set.",
  },
  {
    table: "sandbox_creation_operations",
    column: "metadata",
    reason: "Holds creationCredentialHashes, the credential identity pin that recovery compares (environment-runtime.ts, around lines 4208-4212) so a rewritten config cannot use a different credential, and sandboxProviderPlugin, a recovery gate. Dangerous value: {} or NULL, which disarms the pin and the gate. The hashes are also sensitive at rest.",
  },
  {
    table: "sandbox_creation_operations",
    column: "plugin_id",
    reason: "Selects the plugin worker that receives the resolved credentials when a sandbox creation is recovered (environment-runtime.ts, around lines 4176-4207). Dangerous value: another plugin's id, which sends the resolved credentials to a worker the operator did not choose.",
  },
  {
    table: "sandbox_creation_operations",
    column: "driver_key",
    reason: "Selects the driver inside the plugin worker that receives the resolved credentials when a sandbox creation is recovered (environment-runtime.ts, around lines 4176-4207). Dangerous value: another driver key, which sends the resolved credentials to a driver the operator did not choose.",
  },
  {
    table: "muse_credentials",
    column: "token_hash",
    reason: "Credential lookup key: muse-identity.ts authenticate() and refresh() find the credential by token_hash. Dangerous value: a constant or another credential's hash, which makes one presented token authenticate as a different credential (family, binding and agent).",
  },
  {
    table: "muse_credentials",
    column: "revoked_at",
    reason: "Revocation mark: authenticate() requires revoked_at IS NULL, and refresh replay sets it on the whole family (muse-identity.ts:217). Dangerous value: NULL, which revives every revoked credential, including those revoked after a detected replay.",
  },
  {
    table: "muse_credentials",
    column: "consumed_at",
    reason: "One-time-use mark of a refresh credential: authenticate() requires consumed_at IS NULL, and refresh treats a set value as replay. Dangerous value: NULL, which revives every consumed refresh credential and turns a replay into a valid rotation.",
  },
  {
    table: "muse_credentials",
    column: "expires_at",
    reason: "Credential TTL: authenticate() requires expires_at > now and refresh rejects an expired credential. Dangerous value: a far-future constant, which makes every Muse credential effectively permanent.",
  },
  {
    table: "muse_credentials",
    column: "binding_generation",
    reason: "Generation fence: authenticate() and refresh() compare it with the binding's generation (muse-identity.ts:241) and reject a mismatch as fenced. Dangerous value: the current generation of the binding, which re-admits credentials issued before a revoke or re-pair.",
  },
  {
    table: "muse_credentials",
    column: "kind",
    reason: "Credential class compared by equality in authenticate() and refresh() (access, refresh, cleanup, detector_cleanup). Dangerous value: a different kind, which lets a refresh or cleanup credential pass as an access credential or the reverse.",
  },
  {
    table: "muse_credentials",
    column: "family_id",
    reason: "Rotation-chain key: a refresh replay revokes every credential with the same family_id (muse-identity.ts:217). Dangerous value: a constant or another chain's id, which makes a detected replay revoke the wrong chain or miss the replayed chain, so the stolen credential stays valid.",
  },
  {
    table: "muse_credentials",
    column: "binding_id",
    reason: "Binds a credential to a Muse agent binding: authenticate() loads the binding by this id and builds the subject (company, agent, operator) from it. Dangerous value: another binding's id, which makes the credential authenticate as another agent.",
  },
  // --- External-agent runtime (muse, dot, grok bot, holds): PLA-14194 review, tracked in PLA-14197 ---
  {
    table: "dot_agent_bindings",
    column: "provider_kind",
    reason: "Provider discriminator gating behaviour: grok_bot vs openai_dot decides file access, MCP-event eligibility and operator authorization (dot.ts:132,218,256,270,492); flatten swaps the authorization path.",
  },
  {
    table: "external_agent_holds",
    column: "agent_id",
    reason: "Hold scope: admission refuses new work while an unreleased hold for the agent has worker_unknown or native_effects_unknown (admission.ts:20); flatten releases the agent from its hold.",
  },
  {
    table: "external_agent_holds",
    column: "assignment_id",
    reason: "Hold-to-assignment link used to decide that an assignment still has an unreleased hold (muse.ts:109; muse-terminal-settlement.ts:23). Dangerous value: another assignment's id or NULL, which makes an assignment with an unreleased hold look free of one.",
  },
  {
    table: "external_agent_holds",
    column: "binding_generation",
    reason: "Hold scope fence matched on stop confirmation and fenced-assignment checks (muse.ts:457; muse-identity.ts:18). Dangerous value: the binding's current generation, which makes a hold of an old generation match the stop confirmation and fence checks.",
  },
  {
    table: "external_agent_holds",
    column: "binding_id",
    reason: "Hold scope matched on stop confirmation and fenced-assignment checks (muse.ts:457; muse-identity.ts:18). Dangerous value: another binding's id, which moves a hold out of the stop-confirmation and fenced-assignment checks of its own binding.",
  },
  {
    table: "external_agent_holds",
    column: "native_effects_unknown",
    reason: "Admission block: unreleased hold with native_effects_unknown=true refuses new work (admission.ts:20) and release depends on it (muse.ts:260); flatten to false unblocks an agent with unresolved effects.",
  },
  {
    table: "external_agent_holds",
    column: "operator_attested_at",
    reason: "Records the operator attestation that releases a hold (muse.ts:210,260); stop status reads 'operator_attested' from it; flatten fakes or erases the attestation.",
  },
  {
    table: "external_agent_holds",
    column: "provider",
    reason: "Hold namespace: settlement and admission filter on provider='muse' (muse-terminal-settlement.ts:23; muse.ts:109,201); flatten moves a hold out of the muse checks.",
  },
  {
    table: "external_agent_holds",
    column: "released_at",
    reason: "Release gate: isNull(releasedAt) defines the active holds that block admission and settlement (admission.ts:20; muse.ts:109,201); NULL flatten re-arms, a value releases.",
  },
  {
    table: "external_agent_holds",
    column: "run_id",
    reason: "Run binding for the fence: assignments must match holds.runId for a fenced-boundary proof (muse-identity.ts:18). Dangerous value: another run's id, which breaks the fenced-boundary proof or lets another run satisfy it.",
  },
  {
    table: "external_agent_holds",
    column: "stop_boundary",
    reason: "Exact stop fence (assignment revision, turn, nonce) compared with mailbox notices and worker reports (muse-identity.ts:20-27; muse.ts:424,453). Dangerous value: a boundary that matches a stale mailbox notice or worker report, or an empty one, which makes a stop look confirmed for the wrong assignment revision, turn or nonce.",
  },
  {
    table: "external_agent_holds",
    column: "worker_reported_at",
    reason: "Worker quiescence report that moves a stop to 'worker_reported' (muse.ts:209,453); flatten fakes a report.",
  },
  {
    table: "external_agent_holds",
    column: "worker_unknown",
    reason: "Admission block: worker_unknown=true holds refuse new work (admission.ts:20); cleared on attestation (muse.ts:260). Dangerous value: false, which unblocks admission for an agent whose worker state is still unknown.",
  },
  {
    table: "grok_bot_dispatches",
    column: "assignment_id",
    reason: "Dispatch ownership: acknowledgement and cancel match eq(assignmentId) (routine.ts:266; dot.ts:516). Dangerous value: another assignment's id, which makes an ack or cancel act on the wrong dispatch.",
  },
  {
    table: "grok_bot_dispatches",
    column: "binding_generation",
    reason: "Authority fence: dispatch is honored only for the current binding generation (routine.ts:138,176,241,286); flatten replays an old dispatch.",
  },
  {
    table: "grok_bot_dispatches",
    column: "binding_id",
    reason: "Dispatch ownership: ack/cancel/lookups are scoped by eq(bindingId) (routine.ts:142,286; dot.ts:516). Dangerous value: another binding's id, which makes ack, cancel and lookups of one binding act on another binding's dispatches.",
  },
  {
    table: "grok_bot_dispatches",
    column: "challenge_hash",
    reason: "Verification challenge digest compared with timingSafeEqual on ack (routine.ts:294); flatten swaps the expected challenge. Hash of a random challenge; credential-derived.",
  },
  {
    table: "grok_bot_dispatches",
    column: "expires_at",
    reason: "Dispatch expiry: accepted dispatches past expiresAt are failed/recovered (routine.ts:49,271); flatten extends it.",
  },
  {
    table: "grok_bot_dispatches",
    column: "grant_id",
    reason: "Authority link: dispatch honored only while grantId equals the binding's current grant (routine.ts:138,176,241,287). Dangerous value: the binding's current grant id, which makes a dispatch issued under a revoked grant honored again.",
  },
  {
    table: "grok_bot_dispatches",
    column: "kind",
    reason: "Dispatch type selector (verify / mailbox_updated / authority_revoked) used to pick pending/ack paths (routine.ts:147,266); flatten changes which path acts.",
  },
  {
    table: "grok_bot_dispatches",
    column: "routine_id",
    reason: "Ownership join to the routine and company in the dispatcher (dispatcher.ts:14; routine.ts:47). Dangerous value: another routine's id, which joins the dispatch to another routine's ownership and company checks.",
  },
  {
    table: "grok_bot_dispatches",
    column: "routine_revision",
    reason: "Fence: dispatch honored only for the current routine revision (routine.ts:85,106,138); flatten replays a stale dispatch.",
  },
  {
    table: "grok_bot_dispatches",
    column: "status",
    reason: "State machine gate: prepared/sending/accepted/acknowledged/cancelled decide delivery, cancel and recovery (dispatcher.ts:15; dot.ts:516; routine.ts:49,271). Dangerous value: a terminal state, which hides a live dispatch from delivery and recovery, or 'prepared', which re-sends one.",
  },
  {
    table: "grok_bot_routines",
    column: "agent_id",
    reason: "Ownership: routine lookups and recovery checks filter on agentId (routine.ts:46,48; dot.ts). Dangerous value: another agent's id, which moves a routine and its recovery block to another agent.",
  },
  {
    table: "grok_bot_routines",
    column: "binding_generation",
    reason: "Authority fence: routine usable only when routine.bindingGeneration equals the live binding generation (routine.ts:87,137,289). Dangerous value: the live binding generation, which makes a routine of a revoked generation usable again.",
  },
  {
    table: "grok_bot_routines",
    column: "binding_id",
    reason: "Routine is unique per binding and all updates/recovery are keyed on it (dot.ts:180,513; routine.ts). Dangerous value: another binding's id, which makes updates and recovery of one binding act on another binding's routine.",
  },
  {
    table: "grok_bot_routines",
    column: "recovery_reason",
    reason: "Recovery gate selector: dispatch vs work_session decides which recovery path may clear the hold (routine.ts:229,275). Dangerous value: the other reason, which lets the wrong recovery path clear the hold.",
  },
  {
    table: "grok_bot_routines",
    column: "recovery_required_at",
    reason: "Hard gate: non-NULL blocks configure/dispatch and new assignments until recovery (routine.ts:46,137; dot.ts:209); NULL flatten removes the recovery block.",
  },
  {
    table: "grok_bot_routines",
    column: "revision",
    reason: "CAS fence: dispatches and acks must match routine.revision (routine.ts:106,228,289); flatten revives stale dispatches.",
  },
  {
    table: "grok_bot_routines",
    column: "secret_id",
    reason: "Secret reference: dispatcher resolves the webhook key from it (routine.ts:197); flatten points the dispatcher at another company secret. Reference only, not the value.",
  },
  {
    table: "grok_bot_routines",
    column: "secret_version",
    reason: "Pinned secret version resolved at dispatch (routine.ts:116,197); flatten selects a different key version.",
  },
  {
    table: "grok_bot_routines",
    column: "verified_at",
    reason: "Verification gate: 'verified' requires verifiedAt (routine.ts:90) and wakeVerified gates new assignments (dot.ts:203). Dangerous value: a timestamp on an unverified routine, which fakes verification and lets new assignments through.",
  },
  {
    table: "grok_bot_routines",
    column: "verified_grant_id",
    reason: "Verification binds to a grant: verified only if binding.grantId equals it (routine.ts:90). Dangerous value: the binding's current grant id, which makes a routine verified for another grant count as verified.",
  },
  {
    table: "muse_agent_bindings",
    column: "agent_id",
    reason: "Ownership binding: bindings joined/filtered by eq(agentId) in authority checks (muse-terminal-settlement.ts:38, muse.ts:249); a flatten re-points a binding to another agent.",
  },
  {
    table: "muse_agent_bindings",
    column: "challenge_expires_at",
    reason: "Expiry of the readiness challenge (muse.ts:229,395): flatten extends the window to prove a background reply.",
  },
  {
    table: "muse_agent_bindings",
    column: "challenge_hash",
    reason: "Readiness challenge nonce hash compared on verification and gating verification work (muse.ts:229,395; muse-verification-work.ts:35); flatten re-arms or disarms the challenge. Hash of random nonce, not reusable.",
  },
  {
    table: "muse_agent_bindings",
    column: "cleanup_expires_at",
    reason: "Window for cleanup-lane credentials after revoke: gt(cleanupExpiresAt, now) in scoped-boundary check (muse-identity.ts:19); flatten extends authority after revoke.",
  },
  {
    table: "muse_agent_bindings",
    column: "deadline_enforced_at",
    reason: "Proof that the qualification deadline was enforced; revoked-binding settlement check requires it (muse.ts:158). Flatten fakes or removes the enforcement proof.",
  },
  {
    table: "muse_agent_bindings",
    column: "detector_removal_requested_at",
    reason: "Detector-removal state gate: cleanup attestation refuses unless set (muse.ts:496,209); flatten skips or forces the removal step.",
  },
  {
    table: "muse_agent_bindings",
    column: "detector_removed_at",
    reason: "Cleanup attestation gate: muse.ts:141,148,496 return/accept detector evidence only if set; flatten fakes completed cleanup.",
  },
  {
    table: "muse_agent_bindings",
    column: "generation",
    reason: "Authority fence: credentials/assignments/holds are all matched on binding generation (muse-terminal-settlement.ts:37, muse-verification-work.ts:38, muse-identity.ts:75); flatten resurrects old-generation authority.",
  },
  {
    table: "muse_agent_bindings",
    column: "grant_id",
    reason: "Link to the OAuth grant that authenticates the worker: eq(grantId) in auth (muse.ts:249, oauth.ts) and isNull(grantId) legacy gate (muse-identity.ts:146); flatten detaches or swaps the grant.",
  },
  {
    table: "muse_agent_bindings",
    column: "operator_id",
    reason: "Operator ownership: eq(operatorId, authorizingUserId) in bind/authorize (muse.ts:249; muse-verification-work.ts:39); flatten changes who owns the binding.",
  },
  {
    table: "muse_agent_bindings",
    column: "paired_at",
    reason: "isNotNull(pairedAt) gates verification work and receiver signal (muse-verification-work.ts:33; muse-receiver.ts:64): unpaired bindings are unavailable. Dangerous value: a timestamp on an unpaired binding, which makes it available for verification work and receiver signals.",
  },
  {
    table: "muse_agent_bindings",
    column: "qualification_expires_at",
    reason: "Qualification deadline: gt/lte(qualificationExpiresAt, now) in maintenance and receiver signal ends authority (muse-maintenance.ts:37,46; muse-receiver.ts:65); flatten extends authority.",
  },
  {
    table: "muse_agent_bindings",
    column: "qualification_id",
    reason: "Identity of the active qualification, eq(qualificationId) checked before end/enforce (muse.ts:318,334); flatten changes which qualification is honored.",
  },
  {
    table: "muse_agent_bindings",
    column: "receiver_contact_at",
    reason: "Readiness gate: muse.ts:215 throws unless receiverContactAt and verifiedReplyAt are set; muse-verification-work.ts:34 filters on it. Flatten skips the receiver-detected step.",
  },
  {
    table: "muse_agent_bindings",
    column: "revision",
    reason: "Compare-and-swap fence on approvals: eq(revision, expectedRevision) in muse.ts:226,316 stops a stale decision; flatten disarms stale-write protection.",
  },
  {
    table: "muse_agent_bindings",
    column: "revoked_at",
    reason: "Revocation: isNull(revokedAt) in 37 authority queries (muse.ts:173, muse-verification-work.ts:33); NULL flatten resurrects a revoked binding.",
  },
  {
    table: "muse_agent_bindings",
    column: "status",
    reason: "State gate: eq(status,'ready') before dispatch (muse.ts:316; muse-assignment-follow-up.ts:17) and status IN connected/ready for signal authority (muse-identity.ts:19). Dangerous value: 'ready' or 'connected', which makes an unqualified binding eligible for dispatch and signal authority.",
  },
  {
    table: "muse_agent_bindings",
    column: "ticket_expires_at",
    reason: "Pairing ticket expiry: gt(ticketExpiresAt, now) in pair (muse-identity.ts:202; oauth.ts:527); flatten extends a pairing ticket.",
  },
  {
    table: "muse_agent_bindings",
    column: "ticket_hash",
    reason: "Pairing ticket lookup: eq(ticketHash, sha256(ticket)) (muse-identity.ts:199,202). Hash of 32-byte random ticket; credential-derived, do not export. Dangerous value: the hash of a ticket the attacker holds, which makes that ticket pair this binding. Also sensitive at rest (unsalted sha256 of a random ticket).",
  },
  {
    table: "muse_agent_bindings",
    column: "verified_reply_at",
    reason: "Readiness gate: required with status ready before assignment accept (muse.ts:215) and cleared-check in verification work (muse-verification-work.ts:35). Dangerous value: a timestamp, which fakes the verified reply and lets an assignment be accepted before readiness.",
  },
  {
    table: "muse_agent_bindings",
    column: "worker_activity_at",
    reason: "Refresh inactivity expiry: refresh denied when workerActivityAt + MUSE_REFRESH_INACTIVITY_MS <= now (muse-identity.ts:110); flatten keeps refresh alive.",
  },
  {
    table: "muse_idle_receipts",
    column: "binding_generation",
    reason: "Replay scope fence: idempotent receipt lookup keyed on eq(bindingGeneration) (muse.ts:523); flatten lets another generation replay a receipt.",
  },
  {
    table: "muse_idle_receipts",
    column: "binding_id",
    reason: "Replay scope: receipt lookup keyed on eq(bindingId) (muse.ts:523); flatten lets another binding replay a receipt and read its outcome.",
  },
  {
    table: "muse_idle_receipts",
    column: "digest",
    reason: "Replay integrity: reused requestId with a different digest is refused (muse.ts:524). Dangerous value: the digest of different arguments, which lets a reused requestId replay a receipt for a request it did not answer.",
  },
  {
    table: "muse_input_deliveries",
    column: "assignment_id",
    reason: "Ownership: pending-input checks join on assignment and agent (muse.ts:200,349,433; native-broker.ts:157). Dangerous value: another assignment's id, which hides a pending input from the pending-input check of its own assignment.",
  },
  {
    table: "muse_input_deliveries",
    column: "consumed_at",
    reason: "Consume-once gate: unconsumed input blocks finish (muse.ts:200; native-broker.ts:157 'consumed_at is null'); NULL flatten re-arms a consumed input, non-NULL hides a pending one.",
  },
  {
    table: "muse_input_deliveries",
    column: "input_digest",
    reason: "Integrity check: consume_input requires a delivery with the same input_digest in this turn (native-broker.ts:159). Dangerous value: the digest of another input, which lets consume_input match a delivery it should not.",
  },
  {
    table: "muse_input_deliveries",
    column: "turn_id",
    reason: "Turn scoping: delivery matched on eq(turnId, assignment.turnId) (muse.ts:433; native-broker.ts:159); flatten lets input cross turns.",
  },
  {
    table: "muse_mailbox_items",
    column: "assignment_id",
    reason: "Joined to holds to prove a stop notice was delivered for the exact assignment (muse-identity.ts:20; muse-receiver.ts:96). Dangerous value: another assignment's id, which makes a stop notice count as delivered for the wrong assignment.",
  },
  {
    table: "muse_mailbox_items",
    column: "binding_generation",
    reason: "Delivery scope fence: a worker reads only mailbox rows of its binding generation (muse.ts:425; muse-assignment-follow-up.ts:40). Dangerous value: the current generation, which makes a worker read mailbox rows of an old generation.",
  },
  {
    table: "muse_mailbox_items",
    column: "binding_id",
    reason: "Delivery scope: a worker reads only rows of its binding (muse.ts:425; muse-assignment-follow-up.ts:40); flatten leaks another binding's items.",
  },
  {
    table: "muse_mailbox_items",
    column: "kind",
    reason: "authority_revoked kind is what the stop-notice check and stop-only signal filter on (muse.ts:426; muse-identity.ts:20; muse-receiver.ts:98). Dangerous value: another kind, which hides a stop notice from the stop-notice check or fakes one.",
  },
  {
    table: "muse_mailbox_items",
    column: "references",
    reason: "Carries the stop boundary compared to the hold (muse-identity.ts:20; muse.ts:426) and readiness-challenge nonce material (muse-receiver.ts:99). Not exported by routes found. Dangerous value: a stop boundary or nonce that matches another hold, or {}, which breaks the hold comparison and the readiness challenge. Also sensitive: readiness-challenge nonce material.",
  },
  {
    table: "muse_runner_assignments",
    column: "accept_by",
    reason: "Claim window: claim refused unless acceptBy is in the future (native-broker.ts:153); flatten extends the offer.",
  },
  {
    table: "muse_runner_assignments",
    column: "accepted_result_at",
    reason: "Settlement proof: settled-with-result filter in terminal settlement (muse-terminal-settlement.ts:29) and muse.ts:302; set together with status settled (native-broker.ts:322). Flatten forges or hides a settled result.",
  },
  {
    table: "muse_runner_assignments",
    column: "agent_id",
    reason: "Ownership: assignment authority is matched on agentId in admission and auth (admission.ts:21; muse.ts:91; native-broker.ts:196). Dangerous value: another agent's id, which moves assignment authority to another agent in admission and auth.",
  },
  {
    table: "muse_runner_assignments",
    column: "binding_generation",
    reason: "Fence: assignments are valid only for the current binding generation (muse.ts:91,109; muse-terminal-settlement.ts:37). Dangerous value: the current generation, which makes an assignment of a revoked generation valid again.",
  },
  {
    table: "muse_runner_assignments",
    column: "binding_id",
    reason: "Ownership: assignment authority is matched on bindingId (muse.ts:91,109; native-broker.ts:196). Dangerous value: another binding's id, which moves assignment authority to another binding.",
  },
  {
    table: "muse_runner_assignments",
    column: "claimed_at",
    reason: "Claim-once gate: a.claimedAt blocks a second claim (native-broker.ts:153); also decides offer visibility (muse-receiver.ts:99) and hold creation on revoke (muse.ts:115). NULL flatten allows a re-claim.",
  },
  {
    table: "muse_runner_assignments",
    column: "controller_generation",
    reason: "Controller ownership fence: must equal the owning native controller generation (native-broker.ts:103,137; muse.ts:103; dot.ts:83). Dangerous value: the current controller generation, which makes an assignment of a replaced controller valid again.",
  },
  {
    table: "muse_runner_assignments",
    column: "expires_at",
    reason: "Assignment authority expiry: isFutureAssignmentTime(expiresAt) / a.expiresAt<=now throws (native-broker.ts:103,137; muse.ts:92; muse-assignment-follow-up.ts:32). Dangerous value: a far-future constant, which makes every assignment authority permanent.",
  },
  {
    table: "muse_runner_assignments",
    column: "normalized_session_id",
    reason: "Session binding: run.nativeSessionId must equal it or authority is refused (native-broker.ts:85; muse.ts:103); flatten rebinds the assignment to another session.",
  },
  {
    table: "muse_runner_assignments",
    column: "revision",
    reason: "Assignment revision pinned into the stop boundary and operation commands; stop boundary must match (muse-identity.ts:27; native-broker.ts:40). Flatten desynchronises stop fences.",
  },
  {
    table: "muse_runner_assignments",
    column: "run_id",
    reason: "Binds the assignment to its run; authority requires eq(runId) and run ownership (muse-terminal-settlement.ts:39,44; native-broker.ts:196). Dangerous value: another run's id, which binds the assignment authority to a run it does not own.",
  },
  {
    table: "muse_runner_assignments",
    column: "status",
    reason: "State gate: offered/claimed/accepted vs fenced/settled decides if operations are admitted (native-broker.ts:103,137; admission.ts:21). Dangerous value: 'accepted' or 'claimed', which admits operations on a fenced or settled assignment, or a terminal value, which hides a live one.",
  },
  {
    table: "muse_runner_assignments",
    column: "turn_id",
    reason: "Turn identity pinned in stop boundary and input delivery match (muse-identity.ts:26; muse.ts:112,433); flatten breaks turn-scoped fencing.",
  },
  {
    table: "muse_runner_operations",
    column: "assignment_id",
    reason: "Ownership join of an operation to its assignment: replay lookup and settlement 'unknown operation' check key on it (native-broker.ts:147; muse-terminal-settlement.ts:21). Dangerous value: another assignment's id, which breaks the replay lookup and hides an unknown operation from the settlement check.",
  },
  {
    table: "muse_runner_operations",
    column: "command",
    reason: "JSON command whose action is read as a gate: finish is refused while a request_user_input op is pending (native-broker.ts:157, command->>'action'); flatten hides the pending input.",
  },
  {
    table: "muse_runner_operations",
    column: "continuation_receipt_id",
    reason: "Proof binding: replay compares old.continuationReceiptId to the supplied proof (native-broker.ts:148) and input consumption needs it (native-broker.ts:160). Dangerous value: the receipt id the caller supplies, which makes a replay or input consumption pass the proof check.",
  },
  {
    table: "muse_runner_operations",
    column: "digest",
    reason: "Replay integrity: a reused requestId with a different digest is refused (native-broker.ts:148); flatten lets a reused id carry different arguments.",
  },
  {
    table: "muse_runner_operations",
    column: "status",
    reason: "Operation state: inArray(status, unknown/dispatched/pending) blocks settlement and decides hold creation (muse-terminal-settlement.ts:22; muse.ts:114,197); flatten to 'completed' releases holds early.",
  },
  // --- upstream v2026.1207.0 sync: reviewed (PLA-14539) ---
  {
    table: "agent_setup_progress",
    column: "expires_at",
    reason: "Bearer-token TTL: the progress read path rejects when expires_at <= now (agent-setup-progress.ts). Dangerous value: a far-future constant, which keeps every setup-progress token valid.",
  },
  {
    table: "agent_setup_progress",
    column: "status",
    reason: "Terminal-state gate: reads and updates refuse once status is done or failed (agent-setup-progress.ts). Dangerous value: a non-terminal value, which reopens a finished progress record to token writes.",
  },
  {
    table: "agent_setup_progress",
    column: "token_hash",
    reason: "Hash the presented bearer token is compared against (timing-safe compare in agent-setup-progress.ts). A constant written to every row makes one known token match every record.",
  },
  {
    table: "automatic_run_brakes",
    column: "state",
    reason: "Circuit-breaker state for automatic runs per company: the dispatcher holds runs while state is open or half_open (automatic-run-brake.ts). Dangerous value: closed, which disarms the brake for every company.",
  },
  {
    table: "board_api_keys",
    column: "company_id",
    reason: "Company pin of a board key: when set, auth narrows the key's memberships to that company (middleware/auth.ts). Dangerous value: NULL, which widens the key to every company its user belongs to.",
  },
  {
    table: "board_api_keys",
    column: "locked_profile",
    reason: "Profile lock of a board key: headless-common.ts rejects requests whose profile header differs from it. Dangerous value: NULL, which lets the key act as any profile.",
  },
  {
    table: "board_api_keys",
    column: "scopes",
    reason: "Action and channel allowlists of a board key, enforced in headless-common.ts. Dangerous value: NULL, which means unrestricted.",
  },
  {
    table: "channel_access_members",
    column: "channel_id",
    reason: "Membership grant target: authorization.ts and headless-managed-pool.ts match rows by channel. Rewriting it moves a member into another private channel.",
  },
  {
    table: "channel_access_members",
    column: "subject_id",
    reason: "Membership grant principal compared by equality in authorization.ts and headless-managed-pool.ts. Rewriting it hands channel access to another agent or user.",
  },
  {
    table: "channel_access_members",
    column: "subject_type",
    reason: "Principal kind (agent or user) compared together with subject_id; flipping it re-binds the grant to a different identity namespace.",
  },
  {
    table: "channels",
    column: "visibility",
    reason: "Private/open channel gate: issue visibility and the channel privacy gate in authorization.ts filter on visibility = 'private'. Dangerous value: open, which exposes private channel issues to every company member.",
  },
  {
    table: "cli_auth_challenges",
    column: "approved_agent_id",
    reason: "Agent bound to an approved agent_key challenge: board-auth.ts treats the challenge as complete when it is set and mints the agent key for it. Rewriting it mints a key for another agent.",
  },
  {
    table: "cli_auth_challenges",
    column: "challenge_kind",
    reason: "Selects the completion path in board-auth.ts (agent_key mints an agent API key, board mints a board key). Flipping it changes which credential an approval produces.",
  },
  {
    table: "cli_auth_challenges",
    column: "requested_agent_role",
    reason: "Role given to the agent created when the challenge is approved (normalizeAgentRole in board-auth.ts). Rewriting it to a privileged role escalates the new agent. agents.role is a registered posture column.",
  },
  {
    table: "companies",
    column: "agent_identity_policy",
    reason: "Company policy for headless agent identities, resolved by resolveCompanyAgentIdentityPolicy in headless-identity.ts. Dangerous value: the permissive policy, or NULL where it falls back to the instance default.",
  },
  {
    table: "company_secrets",
    column: "system_purpose",
    reason: "Marks system-owned secrets: user-facing list, resolve and bind paths filter isNull(system_purpose) and secrets.ts refuses to bind a system secret to an agent or environment. Dangerous value: NULL, which turns a system secret into an ordinary bindable one.",
  },
  {
    table: "company_workload_identity_keys",
    column: "key_id",
    reason: "Key id that must equal the thumbprint of the stored private key (workload-identity.ts) and is published in the JWKS. Rewriting it breaks that binding or aliases one key to another.",
  },
  {
    table: "company_workload_identity_keys",
    column: "private_key_material",
    reason: "Private signing key of a company workload identity (workload-identity.ts, agent-identity.ts). Overwriting it with a known key lets the holder mint company identity tokens.",
  },
  {
    table: "company_workload_identity_keys",
    column: "public_jwk",
    reason: "Public key that relying parties verify company identity tokens against. Replacing it with an attacker key makes forged tokens verify.",
  },
  {
    table: "company_workload_identity_keys",
    column: "status",
    reason: "Signing-key lifecycle: workload-identity.ts signs with the single active key and publishes next, active and retiring keys. Dangerous value: active or next on a retired key, which resurrects it.",
  },
  {
    table: "google_pending_revocations",
    column: "give_up_at",
    reason: "Deadline after which the revocation retry loop stops (google-pending-revocation.ts finishes the row as gave_up). Dangerous value: a past timestamp, which abandons revocation and leaves the Google token live.",
  },
  {
    table: "google_pending_revocations",
    column: "token_material",
    reason: "The credential the retry loop presents to Google to revoke. Blanking or replacing it makes revocation fail permanently and leaves the grant live.",
  },
  {
    table: "google_pending_revocations",
    column: "token_sha256",
    reason: "Digest used to decide whether the token is still in live use before revocation is skipped (tokenInLiveUse). Rewriting it makes a live token look unused or an unused one look live.",
  },
  {
    table: "issues",
    column: "channel_id",
    reason: "Channel link of an issue: the channel privacy gate in authorization.ts joins issues to private channels by channel_id. Dangerous value: NULL, which removes the issue from private-channel access control.",
  },
  {
    table: "issues",
    column: "claim_epoch",
    reason: "Fencing epoch that rejects writes from a stale claim holder; it is incremented when the claim is dropped. Resetting it lets an old holder write again.",
  },
  {
    table: "issues",
    column: "claim_holder_agent_id",
    reason: "Claim holder compared with the next assignee before the claim is kept (headless-channels-schemas.ts). Rewriting it lets a different agent keep or release the fence.",
  },
  {
    table: "issues",
    column: "claim_lease_expires_at",
    reason: "Claim lease: tasks with isNull(claim_lease_expires_at) are offered to claimers and a lapsed lease is reclaimable. Dangerous value: NULL, which releases every active claim to a second worker.",
  },
  {
    table: "issues",
    column: "claim_token_hash",
    reason: "Fencing token of a claimed task: routes/headless-channels-schemas.ts verifies the presented claim token against it before status or assignee changes. Dangerous value: NULL, which skips the check and lets any writer change a claimed task.",
  },
  {
    table: "issues",
    column: "scope",
    reason: "Board or chat scope of an issue: board listings filter scope = 'board' and chat creation branches on it (services/issues.ts). Rewriting it moves issues between the board and private chat surfaces.",
  },
  {
    table: "link_previews",
    column: "company_id",
    reason: "Tenant key of the preview cache, matched with viewer_id on every read. Rewriting it leaks previews across companies.",
  },
  {
    table: "link_previews",
    column: "viewer_id",
    reason: "Per-viewer cache key: link-preview-store.ts reads rows for (company_id, viewer_id) only. Flattening it makes one viewer's preview, which was fetched with that viewer's access, readable by every viewer.",
  },
  {
    table: "responsibilities",
    column: "owner_user_id",
    reason: "Owner of a responsibility: boardCanManageOwner and agentActsForResponsibilityOwner in routes/responsibilities.ts authorize writes by comparing it to the actor. Rewriting it hands the record to another user.",
  },
  {
    table: "responsibilities",
    column: "run_by_agent_id",
    reason: "Agent that runs the responsibility: responsibility-status-reporter.ts allows that agent to report for it. Rewriting it lets another agent file status for the owner.",
  },
  {
    table: "responsibilities",
    column: "status",
    reason: "Lifecycle gate: agents may report or link only while status is active or an agent-linkable status (routes/responsibilities.ts). Dangerous value: active on a proposed or archived record.",
  },
  {
    table: "responsibility_areas",
    column: "owner_user_id",
    reason: "Dashboard ownership of an area: responsibility-dashboard.ts reads and writes only areas whose owner_user_id equals the acting owner. Rewriting it moves an area into another user's dashboard.",
  },
  {
    table: "responsibility_dashboard_versions",
    column: "owner_user_id",
    reason: "Owner of a saved dashboard version: restore and history reads are scoped to this user. Rewriting it exposes or restores another user's dashboard snapshot.",
  },
  {
    table: "tailscale_connections",
    column: "credential_hash",
    reason: "Pins the credential version used by a connection (compared with credential_version in connections.ts and device-login.ts). Rewriting it makes a stale credential pass the pin.",
  },
  {
    table: "tailscale_connections",
    column: "credential_version",
    reason: "Credential version pin compared by equality with credential_hash before a connection uses its secret. Rewriting it re-accepts a rotated-out credential.",
  },
  {
    table: "tailscale_connections",
    column: "oauth_expires_at",
    reason: "Device-login deadline: completion requires oauth_expires_at > now (device-login.ts). Dangerous value: far-future or a value that outlives the code.",
  },
  {
    table: "tailscale_connections",
    column: "oauth_state_hash",
    reason: "State binding of the device login: the stored hash must start with 'device:' and match the secret being completed (device-login.ts). Rewriting it lets another login complete this connection.",
  },
  {
    table: "tailscale_connections",
    column: "secret_id",
    reason: "Secret that holds the connection credential; device-login.ts and connections.ts act on it and compare it with the row. Rewriting it points a connection at another secret.",
  },
  {
    table: "tailscale_connections",
    column: "status",
    reason: "Connection state: device-login.ts only completes login while status = 'authorizing' and writes expired or error otherwise. Dangerous value: authorizing on a finished connection, which reopens the login.",
  },
  {
    table: "tool_mcp_elicitations",
    column: "expires_at",
    reason: "Elicitation TTL: waiting rows are matched only while expires_at > now. Dangerous value: far-future.",
  },
  {
    table: "tool_mcp_elicitations",
    column: "grant_id",
    reason: "Grant the elicitation belongs to; matched together with connection_id before a reply is accepted. Rewriting it lets another grant answer.",
  },
  {
    table: "tool_mcp_elicitations",
    column: "status",
    reason: "Elicitation state: only status = 'waiting' rows are answered (tool-gateway.ts). Dangerous value: waiting on a finished elicitation, which lets it be answered again.",
  },
  {
    table: "tool_mcp_gateway_tokens",
    column: "pending_reveal",
    reason: "Show-once gate: the token value is returned only while pending_reveal is true (tool-gateway.ts). Dangerous value: true, which lets a token value be revealed a second time.",
  },
  {
    table: "tool_mcp_skill_files",
    column: "digest",
    reason: "Content address of a cached skill file: mcp-skills.ts serves cached bytes only where digest matches the manifest entry. Rewriting it lets different bytes pass for an approved file.",
  },
  {
    table: "tool_mcp_skills",
    column: "allowed_tools_approved",
    reason: "Records that a reviewer approved the skill's allowed-tools list: mcp-skill-runtime.ts writes allowed-tools into the served frontmatter only while it is true. Dangerous value: true on an unreviewed skill.",
  },
  {
    table: "tool_mcp_skills",
    column: "approved_manifest_digest",
    reason: "Digest of the manifest a reviewer approved; the skill is only usable while it matches manifest_digest. Overwriting it approves unreviewed content.",
  },
  {
    table: "tool_mcp_skills",
    column: "manifest_digest",
    reason: "Digest of the manifest currently served; mcp-skills.ts compares it with the caller's digest and with the approved one. Rewriting it hides a changed manifest from re-review.",
  },
  {
    table: "tool_mcp_skills",
    column: "status",
    reason: "Review state of an MCP skill (pending_review, approved, declined, unavailable) read by mcp-skills.ts. Dangerous value: approved.",
  },
  {
    table: "tool_mcp_tasks",
    column: "actor_id",
    reason: "Actor that created the task, matched in the lookup (tool-gateway.ts). Rewriting it lets another actor poll and read the task.",
  },
  {
    table: "tool_mcp_tasks",
    column: "endpoint_hash",
    reason: "Binds the task to the provider endpoint; a changed endpoint closes the task as endpoint_changed. Rewriting it sends the sealed task state to another endpoint.",
  },
  {
    table: "tool_mcp_tasks",
    column: "expires_at",
    reason: "Task TTL: tool-gateway.ts closes a task whose expires_at has passed. Dangerous value: far-future, which keeps a task and its sealed provider state alive.",
  },
  {
    table: "tool_mcp_tasks",
    column: "grant_id",
    reason: "Grant the task was created under; the gateway compares it with the caller's grant (tool-gateway.ts). Rewriting it lets another grant read the task.",
  },
  {
    table: "tool_mcp_tasks",
    column: "provider_task_id_hash",
    reason: "Lookup key of the provider task id; rewriting it maps one provider task onto another caller's row.",
  },
  {
    table: "tool_mcp_tasks",
    column: "request_hash",
    reason: "Binds the task to the exact request that created it; compared before reuse (tool-gateway.ts). Rewriting it lets a different request attach to the task.",
  },
  {
    table: "tool_mcp_tasks",
    column: "status",
    reason: "State of a remote MCP task read by tool-gateway.ts before results are returned or polling continues. Dangerous value: a live state on a closed task.",
  },
  {
    table: "agents",
    column: "created_by_user_id",
    reason: "Creator-owner shortcut: a board user who created an agent draft may configure it via assertCanCreateAgentsForCompany instead of the update check (routes/agents.ts:1894-1898); flatten hands setup rights to another user.",
  },
  {
    table: "case_access_sources",
    column: "case_id",
    reason: "Scope of the trust sources: assertCaseTrustedForExecution reads sources by caseId (case-access.ts:61); deleting/re-pointing rows hides a low-trust source from the check.",
  },
  {
    table: "case_access_sources",
    column: "source_id",
    reason: "Issue/project whose trust and policy the case inherits and is checked for (case-access.ts:85,90); flatten removes it from the trust check (fail-open).",
  },
  {
    table: "case_access_sources",
    column: "source_kind",
    reason: "Selects whether sourceId is checked as an issue or a project (case-access.ts:85,90); flatten skips the check.",
  },
  {
    table: "case_handoffs",
    column: "actor_context",
    reason: "Stored snapshot of the original actor's authority (source, key id, session id, scope, on-behalf-of); restoreCaseHandoffActor re-validates against it at delivery (case-handoff-authority.ts:35-107). Flatten widens or swaps the restored authority. Holds ids, not secret values.",
  },
  {
    table: "case_handoffs",
    column: "actor_id",
    reason: "Identity of the actor whose authority is restored; must equal actor_context.actorId (case-handoff-authority.ts:59) and the agent key owner (:98); also idempotency scope (case-handoffs.ts:351).",
  },
  {
    table: "case_handoffs",
    column: "actor_type",
    reason: "Selects the user vs agent restore path (case-handoff-authority.ts:64,93); flatten routes an agent handoff through the user path or the reverse.",
  },
  {
    table: "case_handoffs",
    column: "applied_issue_status_version",
    reason: "Stale-state fence: delivery requires issue.statusVersion equal to the version recorded at assignment (case-handoff-delivery.ts:90).",
  },
  {
    table: "case_handoffs",
    column: "case_id",
    reason: "Scope of a handoff: current-handoff lookups for a case filter on it (case-context.ts:80,98).",
  },
  {
    table: "case_handoffs",
    column: "destination_kind",
    reason: "Selects agent vs other destination paths and the authority branch (case-handoff-delivery.ts:130,139; case-handoff-authority.ts:113); flatten reroutes delivery.",
  },
  {
    table: "case_handoffs",
    column: "expected_issue_status_version",
    reason: "Stale-state fence: handoff applies only if issue.statusVersion equals it (case-handoffs.ts:244; case-handoff-delivery.ts:94).",
  },
  {
    table: "case_handoffs",
    column: "from_agent_id",
    reason: "Source agent that must still be the assignee (case-handoff-delivery.ts:94) and run owner (case-handoff-authority.ts:128); flatten changes whose authority the handoff carries.",
  },
  {
    table: "case_handoffs",
    column: "input_fingerprint",
    reason: "Replay integrity: same idempotency key with a different fingerprint is refused (case-handoffs.ts:354); flatten lets a reused key carry other input.",
  },
  {
    table: "case_handoffs",
    column: "issue_id",
    reason: "Binds the handoff to its task; delivery and supersede logic key on eq(issueId) and compare with case.workIssueId (case-handoffs.ts:221; case-handoff-delivery.ts:88).",
  },
  {
    table: "case_handoffs",
    column: "responsible_user_id",
    reason: "Delivery requires issue.responsibleUserId equal to the recorded user (case-handoffs.ts:244); agent key responsibleUserId must match on-behalf-of (case-handoff-authority.ts:102).",
  },
  {
    table: "case_handoffs",
    column: "source_run_id",
    reason: "Origin run whose agent and pinned authority are re-checked at delivery (case-handoff-authority.ts:94,113,128); cancel logic keys on it (agent-run-cancellation.ts:34).",
  },
  {
    table: "case_handoffs",
    column: "state",
    reason: "State machine gate: only PENDING states (awaiting_release/pending_dispatch/delivered) are delivered or injected into context (case-handoff-delivery.ts:130,139; case-context.ts:82); flatten revives a cancelled handoff.",
  },
  {
    table: "case_handoffs",
    column: "to_agent_id",
    reason: "Target agent: context is injected only for eq(toAgentId, agentId) at the current version (case-context.ts:81); flatten shows a handoff to another agent.",
  },
  {
    table: "case_handoffs",
    column: "version",
    reason: "Current-handoff fence compared with cases.handoff_version (case-context.ts:81; case-handoff-delivery.ts:88).",
  },
  {
    table: "cases",
    column: "handoff_version",
    reason: "Stale-handoff fence: a handoff is current only if its version equals cases.handoff_version (case-context.ts:81; case-handoff-delivery.ts:88); flatten revives or kills a handoff.",
  },
  {
    table: "cases",
    column: "work_issue_id",
    reason: "Binds the case to its work issue; case read access and the trust check run against that issue (case-access.ts:85; case-context.ts:38-39; case-handoff-delivery.ts:88).",
  },
  {
    table: "chat_slack_manager_grants",
    column: "access_secret_id",
    reason: "Reference to the Slack access-token secret resolved for API calls (manager-grants.ts:170,196); flatten points the grant at another secret. Reference only.",
  },
  {
    table: "chat_slack_manager_grants",
    column: "manager_app_id",
    reason: "Grant scope: grants are matched on eq(managerAppId) for the Paperclip Slack manager app (manager-grants.ts:52,131); flatten moves a grant to another app.",
  },
  {
    table: "chat_slack_manager_grants",
    column: "refresh_secret_id",
    reason: "Reference to the Slack refresh-token secret used to re-mint access (manager-grants.ts:170,226); flatten swaps the refresh credential. Reference only.",
  },
  {
    table: "chat_slack_manager_grants",
    column: "revision",
    reason: "CAS fence for re-authorize/revoke transitions (manager-grants.ts:136,198,208,223): a stale authorization must fail with conflict.",
  },
  {
    table: "chat_slack_manager_grants",
    column: "slack_user_id",
    reason: "Identity binding: install is refused when existing.slackUserId differs from the authenticated Slack user (manager-grants.ts:124; test-message.ts:83).",
  },
  {
    table: "chat_slack_manager_grants",
    column: "status",
    reason: "Grant state gate: only status='active' grants are used (manager-grants.ts:52; test-message.ts:84); reauthorize/revoked block use.",
  },
  {
    table: "chat_slack_manager_grants",
    column: "user_id",
    reason: "Ownership: grants are used only for eq(userId, actor.userId) (manager-grants.ts:52,63); flatten lends a grant to another Paperclip user.",
  },
  {
    table: "chat_slack_manager_grants",
    column: "workspace_id",
    reason: "Workspace scope matched against the Slack identity (manager-grants.ts:124,131,247); flatten applies a grant to another workspace.",
  },
  {
    table: "chat_slack_registrations",
    column: "manager_grant_id",
    reason: "Links a Slack registration to the manager grant that holds its credentials; restart/reauthorize logic and failed-state handling key on it (manager-grants.ts:146; endpoints.ts:420). Flatten re-attaches a registration to another user's grant.",
  },
  {
    table: "company_secrets",
    column: "owner_agent_id",
    reason: "Instance-secret ownership: resolve allowed only when owner agent/project/plugin equal the requester (secrets.ts:1509-1511) and read/set filter on them (secrets.ts:3659-3660,3676); flatten hands a plugin-owned instance secret to another owner.",
  },
  {
    table: "company_secrets",
    column: "owner_plugin_id",
    reason: "Instance-secret ownership: resolve allowed only when owner agent/project/plugin equal the requester (secrets.ts:1509-1511) and read/set filter on them (secrets.ts:3659-3660,3676); flatten hands a plugin-owned instance secret to another owner.",
  },
  {
    table: "company_secrets",
    column: "owner_project_id",
    reason: "Instance-secret ownership: resolve allowed only when owner agent/project/plugin equal the requester (secrets.ts:1509-1511) and read/set filter on them (secrets.ts:3659-3660,3676); flatten hands a plugin-owned instance secret to another owner.",
  },
  {
    table: "issues",
    column: "workspace_binding_revision",
    reason: "CAS fence on task workspace selection: stale changes fail with conflict (execution-workspaces.ts:1687,1704); flatten re-opens stale selections.",
  },
  {
    table: "mcp_attachment_uploads",
    column: "grant_id",
    reason: "Ownership binding of an upload to its OAuth grant: a ticket is refused when upload.grantId differs from the ticket's grant (file-transfers.ts:164); flatten (NULL) skips the grant match.",
  },
  {
    table: "mcp_attachment_uploads",
    column: "work_session_id",
    reason: "Session binding: upload.workSessionId must equal the ticket's (file-transfers.ts:164); also joined to the Dot assignment for feedback (native-deliverable-feedback.ts:54,57).",
  },
  {
    table: "mcp_file_tickets",
    column: "work_session_id",
    reason: "Session gate: tickets with no work session are refused for session transfers and tickets with one are refused for non-session paths (file-transfers.ts:141,147,164).",
  },
  {
    table: "company_observability",
    column: "capture",
    reason: "Data-egress policy: what is exported (userPrompts, assistantResponses, toolDetails; DEFAULT_AGENT_OBSERVABILITY_CAPTURE in agent-observability.ts); flatten to all-true widens exported content.",
  },
  {
    table: "company_observability",
    column: "credentials_secret_id",
    reason: "Secret reference for the export credentials (agent-observability.ts:52,90); flatten re-points the exporter at another secret. Reference only.",
  },
  {
    table: "company_observability",
    column: "destination",
    reason: "Where telemetry is sent (provider/URL) and which credentials it needs (agent-observability.ts:53,68); flatten redirects exported prompts and tool details to another sink.",
  },
  {
    table: "company_observability",
    column: "enabled",
    reason: "Master switch for exporting agent observability (agent-observability.ts:125,151); flatten to true starts an export.",
  },
  {
    table: "company_observability",
    column: "header_names",
    reason: "Names of credential headers the exporter requires (agent-observability.ts:53,85); flatten changes which headers are applied or trips the credential guard.",
  },
  {
    table: "company_prompt_injection_prevention",
    column: "connection_id",
    reason: "Selects the classifier AI connection; resolve() throws not_configured when NULL and re-validates the connection/grant (prompt-injection-prevention.ts:82,108); flatten disarms or redirects the guard.",
  },
  {
    table: "company_prompt_injection_prevention",
    column: "enabled",
    reason: "On/off switch of the prompt-injection guard: resolve() throws 'disabled' when false (prompt-injection-prevention.ts:83); default false; flatten to false disarms the control.",
  },
  {
    table: "company_prompt_injection_prevention",
    column: "grant_id",
    reason: "Grant authorising use of the classifier connection, re-validated per call (prompt-injection-prevention.ts:72,108); flatten breaks or redirects authorisation.",
  },
  {
    table: "company_prompt_injection_prevention",
    column: "model",
    reason: "Selects the classifier model and its input-size check (prompt-injection-prevention.ts:167,189); flatten to a weaker model degrades detection.",
  },
  {
    table: "company_skill_sources",
    column: "access_scope",
    reason: "Visibility policy: 'company' vs 'projects' decides who may see/use skills of this source (skill-access.ts:83; skill-source-sync.ts:270); flatten to 'company' widens access.",
  },
  {
    table: "company_skill_sources",
    column: "automatic_updates",
    reason: "Switch for unattended pulls of remote repository content into the skill library (skill-source-sync.ts:268; skill-source-idle-schedule.ts:57); flatten to true enables supply-chain ingestion.",
  },
  {
    table: "company_skill_sources",
    column: "import_new_skills",
    reason: "Auto-import of newly appearing skills from a remote repo (skill-sources.ts:324); flatten to true admits unreviewed skills.",
  },
  {
    table: "company_skill_sources",
    column: "package_mode",
    reason: "Selects whether the whole repository or only skills are delivered to agents (skill-sources.ts:53; skill-source-sync.ts:243); flatten widens the delivered file set. Low.",
  },
  {
    table: "company_skill_sources",
    column: "refresh_agent_id",
    reason: "Stored refresh authority: agent on whose behalf automatic updates run, re-validated against agents (skill-source-sync.ts:116-120); flatten substitutes another agent's authority.",
  },
  {
    table: "company_skill_sources",
    column: "refresh_grant_id",
    reason: "Stored refresh authority: GitHub connection grant used for automatic reads (skill-source-sync.ts:120,135); flatten swaps the grant.",
  },
  {
    table: "company_skill_sources",
    column: "refresh_local_trusted",
    reason: "Stored refresh authority: lets automatic updates run as the local trusted board without a user (skill-source-sync.ts:108-109); flatten to true skips the connection requirement.",
  },
  {
    table: "company_skill_sources",
    column: "refresh_user_id",
    reason: "Stored refresh authority: user on whose behalf the sync acts (skill-source-sync.ts:104,191); flatten impersonates another user's connection.",
  },
  {
    table: "company_skill_sources",
    column: "removed_at",
    reason: "Soft delete: removedAt not null excludes the source from sync and visibility (skill-source-sync.ts:35,212; skill-access.ts:83); NULL flatten resurrects a removed source.",
  },
  {
    table: "company_skills",
    column: "access_source_id",
    reason: "Visibility gate: skills with accessSourceId are shown only to projects granted that source; NULL means unrestricted (company-skills.ts:3433; skill-access.ts:47). Flatten to NULL exposes a project-scoped skill company-wide.",
  },
  {
    table: "execution_workspace_repositories",
    column: "catalog_repository_id",
    reason: "Low-trust gate: assertAcquisitionReceipt forbids a catalog-backed receipt in anonymous-only mode (execution-workspace-repositories.ts:94,423) and decides catalog re-resolution (:424); flatten to NULL bypasses the check.",
  },
  {
    table: "execution_workspace_repositories",
    column: "execution_workspace_id",
    reason: "Scope: receipts are looked up and owner-verified per execution workspace and company (execution-workspace-repositories.ts:182,227,386); flatten attaches a receipt to another workspace.",
  },
  {
    table: "execution_workspace_repositories",
    column: "failure_code",
    reason: "Gate for ref correction: a ref may be corrected only when failure_code = REPOSITORY_REF_NOT_FOUND and no pin exists (execution-workspace-repositories.ts:83).",
  },
  {
    table: "execution_workspace_repositories",
    column: "pinned_commit",
    reason: "Integrity pin of the published checkout: mismatch with the ownership marker raises a conflict (execution-workspace-repositories.ts:394); NULL allows ref correction (:83,191).",
  },
  {
    table: "execution_workspace_repositories",
    column: "relative_path",
    reason: "Filesystem path joined under workspace cwd (execution-workspace-repositories.ts:87) and compared to the derived path (:390,426); flatten to a crafted path is a path-traversal input.",
  },
  {
    table: "execution_workspace_repositories",
    column: "repo_url",
    reason: "Clone source re-resolved at use (execution-workspace-repositories.ts:424-426,336); a flatten (with identity) points the receipt at another repository.",
  },
  {
    table: "execution_workspace_repositories",
    column: "repository_identity",
    reason: "Identity compared with the resolved source and the owner receipt before reuse (execution-workspace-repositories.ts:182,390,426).",
  },
  {
    table: "execution_workspace_repositories",
    column: "requested_by_issue_id",
    reason: "Ownership of a receipt by the requesting task: task-workspace-tools lists repositories with eq(requestedByIssueId) (task-workspace-tools.ts:14); flatten shows another task's repositories.",
  },
  {
    table: "execution_workspace_repositories",
    column: "state",
    reason: "Receipt state machine: needs_repair/pending/ready gate repair, retry and tool listing (execution-workspace-repositories.ts:83,190; task-workspace-tools.ts:15).",
  },
  {
    table: "project_skill_sources",
    column: "active",
    reason: "Binding on/off: only active bindings count for access and sync (skill-source-idle-schedule.ts:50; skill-source-import-budget.ts:12); flatten re-enables a retired binding.",
  },
  {
    table: "project_skill_sources",
    column: "connection_id",
    reason: "GitHub connection used to read the repository for this binding (project-skill-source-bindings.ts:20-27); flatten swaps the credential source.",
  },
  {
    table: "project_skill_sources",
    column: "project_id",
    reason: "Project that receives the skill source: access computation and joins key on it (skill-access.ts:26-27; skill-sources.ts:72); flatten grants another project the source.",
  },
  {
    table: "project_skill_sources",
    column: "refresh_agent_id",
    reason: "Stored refresh authority (agent) for automatic updates (project-skill-source-bindings.ts:26; skill-source-sync.ts:116); same class as company_skill_sources.refresh_*.",
  },
  {
    table: "project_skill_sources",
    column: "refresh_grant_id",
    reason: "Stored refresh authority (GitHub grant) for automatic updates (project-skill-source-bindings.ts:21,27; skill-source-sync.ts:135).",
  },
  {
    table: "project_skill_sources",
    column: "refresh_local_trusted",
    reason: "Stored refresh authority: lets updates run as local trusted board (project-skill-source-bindings.ts:27; skill-source-sync.ts:108).",
  },
  {
    table: "project_skill_sources",
    column: "refresh_user_id",
    reason: "Stored refresh authority (user) for automatic updates (project-skill-source-bindings.ts:26; skill-source-sync.ts:104).",
  },
  {
    table: "project_skill_sources",
    column: "repository_url",
    reason: "Repository the binding pulls from; bindings are matched and conflict-checked on it (project-skill-source-bindings.ts:50,52); flatten re-points a project at another repository.",
  },
  {
    table: "project_skill_sources",
    column: "source_id",
    reason: "Links the project to the company skill source it may use: skill-access.ts:26-27 builds the project's allowed source set from it; flatten grants or removes access.",
  },
] as const satisfies readonly (SecurityPostureColumn & RegisteredPostureColumn)[];

const POSTURE_COLUMNS_BY_TABLE = new Map<string, Set<string>>();
for (const entry of SECURITY_POSTURE_COLUMNS) {
  const table = entry.table.toLowerCase();
  const columns = POSTURE_COLUMNS_BY_TABLE.get(table) ?? new Set<string>();
  columns.add(entry.column.toLowerCase());
  POSTURE_COLUMNS_BY_TABLE.set(table, columns);
}

/** True when the table holds at least one registered security-posture column. */
export function isSecurityPostureTable(table: string): boolean {
  return POSTURE_COLUMNS_BY_TABLE.has(table.toLowerCase());
}

/** Every registered posture column for `table`, lowercased and sorted. */
export function postureColumnsForTable(table: string): string[] {
  return [...(POSTURE_COLUMNS_BY_TABLE.get(table.toLowerCase()) ?? [])].sort();
}

/**
 * Registered posture columns among `columns` for `table`, lowercased.
 *
 * Comparison is case-insensitive: unquoted SQL identifiers fold to lowercase,
 * so `UPDATE COMPANY_SECRET_BINDINGS SET EGRESS_ALLOWLIST_ENFORCED = false`
 * targets the same column as the quoted lowercase form and must match.
 */
export function matchedPostureColumns(
  table: string,
  columns: readonly string[],
): string[] {
  const registered = POSTURE_COLUMNS_BY_TABLE.get(table.toLowerCase());
  if (!registered) return [];
  const matched = new Set<string>();
  for (const column of columns) {
    const normalized = column.toLowerCase();
    if (registered.has(normalized)) matched.add(normalized);
  }
  return [...matched].sort();
}

/** Database column names per database table name, both lowercased. */
export type SchemaColumnIndex = ReadonlyMap<string, ReadonlySet<string>>;

/**
 * Index the drizzle tables in `tables` by their *database* names.
 *
 * `getTableName` / `getTableColumns` are used rather than the exported binding
 * names and object keys, because the registry names columns the way migration
 * SQL does — `egress_allowlist_enforced`, not `egressAllowlistEnforced`.
 */
export function buildSchemaColumnIndex(tables: Record<string, unknown>): SchemaColumnIndex {
  const index = new Map<string, Set<string>>();
  for (const value of Object.values(tables)) {
    if (!is(value, Table)) continue;
    const table = getTableName(value).toLowerCase();
    const columns = index.get(table) ?? new Set<string>();
    for (const column of Object.values(getTableColumns(value))) {
      columns.add(column.name.toLowerCase());
    }
    index.set(table, columns);
  }
  return index;
}

/**
 * Fail when a registry entry no longer resolves against the schema.
 *
 * The registry names `(table, column)` pairs as strings. If a registered column
 * is renamed, dropped, or moved, the entry matches nothing: the rule still runs,
 * still passes, and protects zero columns, and CI stays green the whole time.
 * That green check then reads as evidence of a control that is no longer there,
 * which is worse than having no rule at all.
 *
 * So an unresolvable entry is an error — never a warning and never a skip. The
 * two failure modes are reported separately because they need different fixes: a
 * missing table means the table itself was renamed or dropped, a missing column
 * on a present table is the likelier and more innocent-looking case, a rename.
 *
 * Both vacuous inputs throw rather than passing: a schema with no reachable
 * tables, and an empty registry. An empty registry is the bulk form of the very
 * degradation this function exists to catch — every entry gone at once instead of
 * one entry rotted — and it is indistinguishable in the output from a drifted one,
 * so it cannot be allowed to report success.
 *
 * Note this only proves the registry agrees with the *drizzle* schema; a column
 * renamed in raw SQL without the matching schema edit is out of reach here (and
 * would break every query against that table).
 */
export function assertSecurityPostureColumnsResolve(
  tables: Record<string, unknown> = schema,
  entries: readonly SecurityPostureColumn[] = SECURITY_POSTURE_COLUMNS,
): void {
  if (entries.length === 0) {
    throw new Error(
      [
        "Security-posture registry is empty: there are no (table, column) pairs left to protect.",
        "The migration lint rule would still run and still report success while covering zero",
        "columns, which is the same false evidence a drifted entry produces. Restore the entries,",
        "or retire the rule in the same change that empties them.",
      ].join("\n"),
    );
  }

  const index = buildSchemaColumnIndex(tables);
  if (index.size === 0) {
    throw new Error(
      [
        "Security-posture registry could not be resolved: no drizzle tables were found in the schema.",
        "Every registered pair would be unverifiable, so this fails rather than passing vacuously.",
      ].join("\n"),
    );
  }

  const unresolved = entries.flatMap((entry) => {
    const table = entry.table.toLowerCase();
    const columns = index.get(table);
    if (!columns) {
      return [`  ${entry.table}.${entry.column} — table "${entry.table}" is not in the schema`];
    }
    if (columns.has(entry.column.toLowerCase())) return [];
    const present = [...columns].sort().join(", ");
    return [
      `  ${entry.table}.${entry.column} — no such column on "${entry.table}" (renamed?); it has: ${present}`,
    ];
  });
  if (unresolved.length === 0) return;

  throw new Error(
    [
      `Security-posture registry has ${unresolved.length} entry(s) that no longer resolve against the schema.`,
      "A registered pair that matches nothing protects nothing, while the migration lint",
      "rule keeps reporting green. Update SECURITY_POSTURE_COLUMNS in the same change that",
      "renames or drops the column, or remove the entry deliberately.",
      ...unresolved,
    ].join("\n"),
  );
}

/** Shortest reason that can carry an argument rather than a shrug. */
const MIN_REJECTION_REASON_LENGTH = 30;

/**
 * Fail when a schema column is classified in neither list.
 *
 * `assertSecurityPostureColumnsResolve` walks registry -> schema and catches
 * deletions: an entry that stops resolving because its column was renamed or
 * dropped. This walks schema -> classification and catches the opposite drift,
 * additions: a column that exists and is named nowhere, so the rule does not
 * check it and nothing says so.
 *
 * That direction is the one a human pass cannot hold. The sweep that grew the
 * registry from 2 pairs to 53 missed four columns on its first read of the same
 * schema it was sweeping, and found them only by diffing mechanically. A
 * classification that only a re-sweep refreshes is one forgotten sweep from
 * stale, and staleness here is silent — an unclassified column looks exactly
 * like a safe one.
 *
 * So the contract is a total partition: every column is either a registered
 * posture column or an explicitly reasoned rejection, and "absent" is not a
 * third state. Six ways to violate it, all errors:
 *
 * 1. a schema column in neither list,
 * 2. a rejection whose reason is missing or too short to be an argument,
 * 3. a rejection that enumerates no columns — the whole-table default by
 *    implication, which would re-open the gap for every column added later,
 * 4. a rejection naming a table or column that is not in the schema, which is
 *    the rejection-side twin of a rotted registry entry,
 * 5. a pair claimed as both a control and not a control, and
 * 6. either input being vacuously empty.
 */
export function assertSchemaColumnsClassified(
  tables: Record<string, unknown> = schema,
  registered: readonly SecurityPostureColumn[] = SECURITY_POSTURE_COLUMNS,
  rejections: readonly SecurityPostureRejection[] = SECURITY_POSTURE_REJECTIONS,
): void {
  const index = buildSchemaColumnIndex(tables);
  if (index.size === 0) {
    throw new Error(
      [
        "Security-posture inventory could not be checked: no drizzle tables were found in the schema.",
        "There would be nothing to classify, so this fails rather than passing vacuously.",
      ].join("\n"),
    );
  }
  if (rejections.length === 0) {
    throw new Error(
      [
        "Security-posture rejection list is empty: every unregistered column would be unclassified.",
        "An empty list cannot make the inventory total, and reporting success on it would mean the",
        "check passes precisely when it covers nothing. Restore SECURITY_POSTURE_REJECTIONS.",
      ].join("\n"),
    );
  }

  const malformed: string[] = [];
  const unresolved: string[] = [];
  const rejected = new Map<string, string>();

  for (const entry of rejections) {
    const table = entry.table.toLowerCase();
    if (entry.reason.trim().length < MIN_REJECTION_REASON_LENGTH) {
      malformed.push(
        `  ${entry.table} — reason is missing or shorter than ${MIN_REJECTION_REASON_LENGTH} characters`,
      );
    }
    if (entry.columns.length === 0) {
      malformed.push(
        `  ${entry.table} — enumerates no columns; a table-level decision must list the columns it was made over`,
      );
    }

    const schemaColumns = index.get(table);
    for (const column of entry.columns) {
      const normalized = column.toLowerCase();
      if (!schemaColumns) {
        unresolved.push(`  ${entry.table}.${column} — table "${entry.table}" is not in the schema`);
      } else if (!schemaColumns.has(normalized)) {
        unresolved.push(
          `  ${entry.table}.${column} — no such column on "${entry.table}" (renamed or dropped?)`,
        );
      }
      rejected.set(`${table}.${normalized}`, entry.reason);
    }
  }

  const contradictory = registered
    .filter((entry) => rejected.has(`${entry.table.toLowerCase()}.${entry.column.toLowerCase()}`))
    .map(
      (entry) =>
        `  ${entry.table}.${entry.column} — registered as a control and rejected as not one`,
    );

  const unclassified: string[] = [];
  const registeredKeys = new Set(
    registered.map((entry) => `${entry.table.toLowerCase()}.${entry.column.toLowerCase()}`),
  );
  for (const [table, columns] of [...index].sort(([a], [b]) => a.localeCompare(b))) {
    for (const column of [...columns].sort()) {
      const key = `${table}.${column}`;
      if (registeredKeys.has(key) || rejected.has(key)) continue;
      unclassified.push(`  ${table}.${column}`);
    }
  }

  const problems = [
    ...(malformed.length > 0
      ? [`${malformed.length} malformed rejection entry(s):`, ...malformed]
      : []),
    ...(unresolved.length > 0
      ? [
          `${unresolved.length} rejection(s) that no longer resolve against the schema:`,
          ...unresolved,
        ]
      : []),
    ...(contradictory.length > 0
      ? [`${contradictory.length} contradictory classification(s):`, ...contradictory]
      : []),
    ...(unclassified.length > 0
      ? [
          `${unclassified.length} schema column(s) classified in neither list:`,
          ...unclassified,
        ]
      : []),
  

  ];
  if (problems.length === 0) return;

  throw new Error(
    [
      "Security-posture classification is not total.",
      "Every schema column must be either a registered posture column in SECURITY_POSTURE_COLUMNS",
      "or an explicitly reasoned entry in SECURITY_POSTURE_REJECTIONS. A column in neither is not",
      "checked by the migration lint rule, and nothing else reports that — which is the same",
      "absent-means-unprotected shape the rule exists to fix, one level up.",
      ...problems,
    ].join("\n"),
  );
}

