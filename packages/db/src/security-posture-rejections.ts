/**
 * A block of schema columns deliberately *not* registered as security-posture
 * columns, and the reason.
 *
 * One entry may cover one column or every column of a table. The columns are
 * always enumerated: a table-level decision is a claim about the columns that
 * decision was made over, and if the enumeration were implied by "everything on
 * this table" then a column added tomorrow would inherit a classification nobody
 * made for it. That is the fail-open shape this list exists to close, so the
 * cost of listing names is the point rather than an accident.
 *
 * `reason` is required and is a falsifiable claim: it can be disproved by
 * pointing at a consumer that reads the column as a security predicate. Reasons
 * attached to a whole table are table-level claims — read them as "no column
 * here is read as a predicate", not as a per-column analysis of each one.
 */
export type SecurityPostureRejection = {
  readonly table: string;
  readonly columns: readonly string[];
  readonly reason: string;
};

/**
 * Every schema column that is not in `SECURITY_POSTURE_COLUMNS`.
 *
 * Together the two lists are a total classification of the schema, and
 * `assertSchemaColumnsClassified` fails when a column is in neither. That check
 * is what makes this list load-bearing rather than documentation: without it a
 * column added next week is unregistered, therefore unchecked, and nothing
 * anywhere notices.
 *
 * The entries below are ordered to match the analysis rather than the schema:
 * the individually-argued rejections first (the ones a later reader would
 * plausibly re-litigate, carried over from the sweep in
 * `doc/SECURITY-POSTURE-COLUMN-SWEEP.md`), then the table-level blocks.
 */

export const SECURITY_POSTURE_REJECTIONS = [
  {
    table: "plugin_tool_grants",
    columns: ["created_at", "created_by", "id", "review_due", "reviewed_by"],
    reason: "Row identity and audit metadata (who created/reviewed, when review is due, creation time); the dispatcher does not read them as an authorization predicate. The gating columns are registered in SECURITY_POSTURE_COLUMNS.",
  },
  // --- upstream v2026.1106.0 sync: provisional, pending security review ---
  {
    table: "budget_reservations",
    columns: ["prompt_injection_invocation_id"],
    reason: "Reviewed (PLA-14194), v2026.1106.0 sync addition: none of these columns is read as a security predicate. prompt_injection_invocation_id: Accounting link from a held reservation to its classifier call, used to settle/release it (prompt-injection-prevention.ts:179; agent-deletion.ts:38; billing-reconciliation.ts:160); cost bookkeeping, no access effect.",
  },
  {
    table: "case_access_sources",
    columns: ["company_id", "created_at", "id"],
    reason: "Reviewed (PLA-14194), v2026.1106.0 sync addition: none of these columns is read as a security predicate. The predicate columns of this table (case_id, source_id, source_kind) are registered posture columns. company_id: Tenancy key; the tenancy-key rule shape is deferred in doc/SECURITY-POSTURE-COLUMN-SWEEP.md. Used as scoping filter. created_at: Creation timestamp (audit/ordering); not compared in an access gate. id: Row identifier; used as lookup key, not as a decision input.",
  },
  {
    table: "case_handoffs",
    columns: ["assignment_applied_at", "attempt_count", "base_workflow_document_revision_id", "cancelled_at", "comment_id", "company_id", "completed_at", "created_at", "delivered_at", "id", "idempotency_key", "instructions", "last_error", "last_error_code", "lease_expires_at", "next_attempt_at", "phase", "updated_at", "wakeup_request_id", "workflow_prompt", "workflow_transition"],
    reason: "Reviewed (PLA-14194), v2026.1106.0 sync addition: none of these columns is read as a security predicate. The predicate columns of this table (actor_context, actor_id, actor_type, applied_issue_status_version, case_id, destination_kind, expected_issue_status_version, from_agent_id, input_fingerprint, issue_id, responsible_user_id, source_run_id, state, to_agent_id, version) are registered posture columns. assignment_applied_at: Timestamp written when the assignment applies (case-handoffs.ts:280); not read as a gate. attempt_count: Retry counter for delivery pacing; not an access decision. base_workflow_document_revision_id: Reference to the workflow document revision; stripped from the public row (case-handoffs.ts:30); content pointer, not a gate. cancelled_at: Timestamp set with state='cancelled' (case-handoff-delivery.ts:40); the state column is the gate. comment_id: Pointer to the authorizing comment; the comment is re-read with company and issue scope before use (case-context.ts:127-129). company_id: Tenancy key; the tenancy-key rule shape is deferred in doc/SECURITY-POSTURE-COLUMN-SWEEP.md. Used as scoping filter. completed_at: Completion timestamp; not read as a gate. created_at: Creation timestamp (audit/ordering); not compared in an access gate. delivered_at: Timestamp set with state='delivered' (case-handoff-delivery.ts:39); the state column is the gate. id: Row identifier; used as lookup key, not as a decision input. idempotency_key: Dedupe key looked up with actor scope (case-handoffs.ts:351); content mismatch is caught by input_fingerprint. instructions: Agent-facing text; delivered only if it equals an authorized comment body (case-context.ts:148,192). Untrusted content, not a decision input. last_error: Diagnostic text; not a gate. last_error_code: Diagnostic code; not a gate. lease_expires_at: Delivery-worker lease/CAS (case-handoff-delivery.ts:41,61,140); a flatten risks duplicate delivery (liveness), same judgment as controller leases in PLA-14190. next_attempt_at: Retry scheduling time (case-handoff-delivery.ts:131,140); pacing only. phase: Workflow phase label copied to the case on apply (case-handoffs.ts:277); no access decision. updated_at: Update timestamp (audit/ordering); not compared in an access gate. wakeup_request_id: Links the handoff to its wake request for context injection to the same target agent (queue.ts:838,2523); no authority input. workflow_prompt: Workflow text captured at handoff (case-handoffs.ts:514); content, stripped from the public row (case-handoffs.ts:30). workflow_transition: Records the workflow transition applied (case-handoffs.ts:280); not a gate.",
  },
  {
    table: "cases",
    columns: ["phase", "workflow_id"],
    reason: "Reviewed (PLA-14194), v2026.1106.0 sync addition: none of these columns is read as a security predicate. The predicate columns of this table (handoff_version, work_issue_id) are registered posture columns. phase: Workflow phase label shown to agents/UI (case-agent-read.ts:92; case-context.ts:145); written on handoff apply (case-handoffs.ts:277); no access decision. workflow_id: Selects the workflow definition used to build agent instructions (case-context.ts:74; case-handoffs.ts:277); content selection, the access and trust checks do not read it.",
  },
  {
    table: "chat_endpoint_resources",
    columns: ["execution_defaults"],
    reason: "Reviewed (PLA-14194), v2026.1106.0 sync addition: none of these columns is read as a security predicate. execution_defaults: Per-resource routing defaults merged by resolveChatExecutionDefaults and re-authorized at task creation (chat-channels.ts:2154-2169); write path also validates (resource-reconciliation.ts:273-280).",
  },
  {
    table: "chat_endpoints",
    columns: ["execution_defaults"],
    reason: "Reviewed (PLA-14194), v2026.1106.0 sync addition: none of these columns is read as a security predicate. execution_defaults: Routing defaults (project/workspace) for chat-created tasks; re-authorized at use by assertChatTaskCreationAccess for both the responsible user and the agent (chat-channels.ts:2156-2169), so a flatten cannot widen access.",
  },
  {
    table: "chat_slack_manager_grants",
    columns: ["company_id", "created_at", "expires_at", "id", "rate_limits", "updated_at", "workspace_name"],
    reason: "Reviewed (PLA-14194), v2026.1106.0 sync addition: none of these columns is read as a security predicate. The predicate columns of this table (access_secret_id, manager_app_id, refresh_secret_id, revision, slack_user_id, status, user_id, workspace_id) are registered posture columns. company_id: Tenancy key; the tenancy-key rule shape is deferred in doc/SECURITY-POSTURE-COLUMN-SWEEP.md. Used as scoping filter. created_at: Creation timestamp (audit/ordering); not compared in an access gate. expires_at: Refresh trigger (manager-grants.ts:196: refresh when within 60 s); Slack itself rejects an expired token, so a flatten fails closed. id: Row identifier; used as lookup key, not as a decision input. rate_limits: Provider-call throttle state per Slack method (manager-grants.ts:248,256); flatten loses throttling (availability), no access effect. updated_at: Update timestamp (audit/ordering); not compared in an access gate. workspace_name: Display text, length-validated on write (manager-grants.ts:121); not compared.",
  },
  {
    table: "company_observability",
    columns: ["company_id", "created_at", "last_test", "revision", "updated_at"],
    reason: "Reviewed (PLA-14194), v2026.1106.0 sync addition: none of these columns is read as a security predicate. The predicate columns of this table (capture, credentials_secret_id, destination, enabled, header_names) are registered posture columns. company_id: Tenancy key; the tenancy-key rule shape is deferred in doc/SECURITY-POSTURE-COLUMN-SWEEP.md. Used as scoping filter. created_at: Creation timestamp (audit/ordering); not compared in an access gate. last_test: Test receipt shown in the UI (agent-observability.ts:176); not a gate. revision: Compatibility/CAS counter for settings and the launch key (agent-observability.ts:30,176); stale settings fail closed on compare. updated_at: Update timestamp (audit/ordering); not compared in an access gate.",
  },
  {
    table: "company_prompt_injection_prevention",
    columns: ["company_id", "updated_at"],
    reason: "Reviewed (PLA-14194), v2026.1106.0 sync addition: none of these columns is read as a security predicate. The predicate columns of this table (connection_id, enabled, grant_id, model) are registered posture columns. company_id: Tenancy key; the tenancy-key rule shape is deferred in doc/SECURITY-POSTURE-COLUMN-SWEEP.md. Used as scoping filter. updated_at: Update timestamp (audit/ordering); not compared in an access gate.",
  },
  {
    table: "company_skill_import_budgets",
    columns: ["available_bytes", "company_id", "updated_at"],
    reason: "Reviewed (PLA-14194), v2026.1106.0 sync addition: none of these columns is read as a security predicate. available_bytes: Shared import byte budget (skill-source-import-budget.ts); flatten changes cost/throttling, not access. company_id: Tenancy key; the tenancy-key rule shape is deferred in doc/SECURITY-POSTURE-COLUMN-SWEEP.md. Used as scoping filter. updated_at: Update timestamp (audit/ordering); not compared in an access gate.",
  },
  {
    table: "company_skill_repository_snapshots",
    columns: ["company_id", "content_hash", "created_at", "file_inventory", "id"],
    reason: "Reviewed (PLA-14194), v2026.1106.0 sync addition: none of these columns is read as a security predicate. company_id: Tenancy key; the tenancy-key rule shape is deferred in doc/SECURITY-POSTURE-COLUMN-SWEEP.md. Used as scoping filter. content_hash: Integrity comparand: stored manifest is recomputed and must equal it (skill-package-store.ts:213,295,560); a flatten fails closed. For legacy rows with no storage receipt it is the only anchor for file_inventory (:325), so keep it out of routes. created_at: Creation timestamp (audit/ordering); not compared in an access gate. file_inventory: Legacy inline file list of a skill package; content, validated against content_hash before use (skill-package-store.ts:275,325). Writing it needs DB write access (already full compromise). id: Row identifier; used as lookup key, not as a decision input.",
  },
  {
    table: "company_skill_sources",
    columns: ["automatic_budget_at", "automatic_budget_bytes", "failure_count", "last_scan_tree_sha", "next_sync_at", "repository_package"],
    reason: "Reviewed (PLA-14194), v2026.1106.0 sync addition: none of these columns is read as a security predicate. The predicate columns of this table (access_scope, automatic_updates, import_new_skills, package_mode, refresh_agent_id, refresh_grant_id, refresh_local_trusted, refresh_user_id, removed_at) are registered posture columns. automatic_budget_at: Refill clock for the automatic-work budget (skill-source-refresh-budget.ts:21); resource pacing. automatic_budget_bytes: Byte budget for automatic imports (skill-source-refresh-budget.ts:41); flatten removes the cap (cost/availability), no access change. failure_count: Backoff counter, used as CAS on claim (skill-source-sync.ts:294); scheduling only. last_scan_tree_sha: Change-detection cache (skill-sources.ts:224,291): equal sha skips a rescan; a wrong value forces a rescan or delays an update, not an access change. next_sync_at: Sync schedule (skill-source-sync.ts:268); pacing only. repository_package: Descriptor of the repository package files, used to detect omitted installed files (skill-sources.ts:313); not an access input.",
  },
  {
    table: "company_skill_versions",
    columns: ["repository_skill_path", "repository_snapshot_id"],
    reason: "Reviewed (PLA-14194), v2026.1106.0 sync addition: none of these columns is read as a security predicate. repository_skill_path: Path of a skill inside a snapshot manifest, looked up as a manifest key, not a filesystem path (company-skills.ts:4473,5979). repository_snapshot_id: Reference to the snapshot; also the GC reference count (skill-package-maintenance.ts:96); a flatten risks deletion (data loss) or a dangling reference that fails to load, not widened access.",
  },
  {
    table: "dot_runner_operations",
    columns: ["observed_at"],
    reason: "Reviewed (PLA-14197): Telemetry: set when a terminal receipt is first observed for grok_bot (native-broker.ts:181,356); never read as a gate.",
  },
  {
    table: "dot_runner_operations",
    columns: ["pending_returned_at"],
    reason: "Reviewed (PLA-14197): Telemetry: set when a 'pending' answer is returned (native-broker.ts:185); never read as a gate.",
  },
  {
    table: "execution_workspace_repositories",
    columns: ["branch_name", "company_id", "created_at", "id", "request_key", "request_keys", "requested_ref", "updated_at"],
    reason: "Reviewed (PLA-14194), v2026.1106.0 sync addition: none of these columns is read as a security predicate. The predicate columns of this table (catalog_repository_id, execution_workspace_id, failure_code, pinned_commit, relative_path, repo_url, repository_identity, requested_by_issue_id, state) are registered posture columns. branch_name: Result of preparation written with pinned_commit (execution-workspace-repositories.ts:634); read only to detect an unprepared receipt (remote-workspace-migration.ts:65). company_id: Tenancy key; the tenancy-key rule shape is deferred in doc/SECURITY-POSTURE-COLUMN-SWEEP.md. Used as scoping filter. created_at: Creation timestamp (audit/ordering); not compared in an access gate. id: Row identifier; used as lookup key, not as a decision input. request_key: Idempotency key (execution-workspace-repositories.ts:182,199); mismatch fails closed. request_keys: Set of accepted idempotency keys (execution-workspace-repositories.ts:182,199); mismatch fails closed. requested_ref: Requested branch/ref compared on retry (execution-workspace-repositories.ts:191,392,558); same-repository ref, integrity compare only. updated_at: Update timestamp (audit/ordering); not compared in an access gate.",
  },
  {
    table: "execution_workspace_repository_access",
    columns: ["agent_id", "canonical_cwd", "company_id", "created_at", "id", "issue_id", "kind", "responsible_user_id", "root_key", "scope_id", "updated_at"],
    reason: "Reviewed (PLA-14194), v2026.1106.0 sync addition: none of these columns is read as a security predicate. agent_id: Legacy physical-root policy ledger, 'unused by runtime' per the schema comment; git grep at 7d44c69427 finds no non-test reader outside schema/registry. No decision input today; reclassify as predicate if a reader returns. canonical_cwd: Legacy physical-root policy ledger, 'unused by runtime' per the schema comment; git grep at 7d44c69427 finds no non-test reader outside schema/registry. No decision input today; reclassify as predicate if a reader returns. company_id: Tenancy key; the tenancy-key rule shape is deferred in doc/SECURITY-POSTURE-COLUMN-SWEEP.md. Used as scoping filter. created_at: Creation timestamp (audit/ordering); not compared in an access gate. id: Row identifier; used as lookup key, not as a decision input. issue_id: Legacy physical-root policy ledger, 'unused by runtime' per the schema comment; git grep at 7d44c69427 finds no non-test reader outside schema/registry. No decision input today; reclassify as predicate if a reader returns. kind: Legacy physical-root policy ledger, 'unused by runtime' per the schema comment; git grep at 7d44c69427 finds no non-test reader outside schema/registry. No decision input today; reclassify as predicate if a reader returns. responsible_user_id: Legacy physical-root policy ledger, 'unused by runtime' per the schema comment; git grep at 7d44c69427 finds no non-test reader outside schema/registry. No decision input today; reclassify as predicate if a reader returns. root_key: Legacy physical-root policy ledger, 'unused by runtime' per the schema comment; git grep at 7d44c69427 finds no non-test reader outside schema/registry. No decision input today; reclassify as predicate if a reader returns. scope_id: Legacy physical-root policy ledger, 'unused by runtime' per the schema comment; git grep at 7d44c69427 finds no non-test reader outside schema/registry. No decision input today; reclassify as predicate if a reader returns. updated_at: Update timestamp (audit/ordering); not compared in an access gate.",
  },
  {
    table: "execution_workspace_repository_roots",
    columns: ["canonical_cwd", "company_id", "created_at", "id", "mode", "root_key", "updated_at"],
    reason: "Reviewed (PLA-14194), v2026.1106.0 sync addition: none of these columns is read as a security predicate. canonical_cwd: Legacy physical-root policy ledger, 'unused by runtime' per the schema comment; git grep at 7d44c69427 finds no non-test reader outside schema/registry. No decision input today; reclassify as predicate if a reader returns. company_id: Tenancy key; the tenancy-key rule shape is deferred in doc/SECURITY-POSTURE-COLUMN-SWEEP.md. Used as scoping filter. created_at: Creation timestamp (audit/ordering); not compared in an access gate. id: Row identifier; used as lookup key, not as a decision input. mode: Legacy physical-root policy ledger, 'unused by runtime' per the schema comment; git grep at 7d44c69427 finds no non-test reader outside schema/registry. No decision input today; reclassify as predicate if a reader returns. root_key: Legacy physical-root policy ledger, 'unused by runtime' per the schema comment; git grep at 7d44c69427 finds no non-test reader outside schema/registry. No decision input today; reclassify as predicate if a reader returns. updated_at: Update timestamp (audit/ordering); not compared in an access gate.",
  },
  {
    table: "execution_workspace_restore_points",
    columns: ["activated_at", "byte_size", "checkout_name", "company_id", "created_at", "delete_after", "deleted_at", "execution_workspace_id", "generation", "id", "last_error", "object_key", "review_generation", "sha256", "source_issue_id", "status", "tree_closed_at", "updated_at"],
    reason: "Reviewed (PLA-14194), v2026.1106.0 sync addition: none of these columns is read as a security predicate. activated_at: Retention timing input (git-restore-point-ledger.ts:80); wrong value changes when objects are deleted (data loss/retention), not who can read. byte_size: Ledger copy of the size; restore checks the size from the workspace ref (git-restore-point-storage.ts:64,245). checkout_name: Part of the derived object key and ledger lookup (git-restore-point-storage.ts:54,144); the key is re-derived and compared on restore (:61-63). company_id: Tenancy key; the tenancy-key rule shape is deferred in doc/SECURITY-POSTURE-COLUMN-SWEEP.md. Used as scoping filter. created_at: Creation timestamp (audit/ordering); not compared in an access gate. delete_after: Retention deadline used by the janitor (git-restore-point-ledger.ts:82-83); flatten causes early deletion (data loss) or late deletion, no access effect. deleted_at: Set when an object is deleted (git-restore-point-ledger.ts:161); bookkeeping. execution_workspace_id: Ledger scope key (git-restore-point-storage.ts:142,183); the workspace id is also in the derived object key and AEAD identity. generation: Ledger copy of the generation; restore compares ref.generation and re-derives the key (git-restore-point-storage.ts:61-66). id: Row identifier; used as lookup key, not as a decision input. last_error: Diagnostic text; only used as a retry filter (git-restore-point-ledger.ts:126). object_key: Ledger copy of the storage key; restore re-derives the key from the workspace ref and refuses a mismatch (git-restore-point-storage.ts:61-63). review_generation: Optimistic-concurrency counter for ledger review (git-restore-point-ledger.ts:78). sha256: Ledger copy of the digest; restore verifies against the ref's sha256 (git-restore-point-storage.ts:168,248). source_issue_id: Retention scope: ties the object to the task whose tree closure starts retention (git-restore-point-ledger.ts:45,214). status: Retention state (pending/active/deleted) for the janitor (git-restore-point-ledger.ts:69,77); wrong value risks data loss, not access. tree_closed_at: Retention timing copy of tree closure (git-restore-point-ledger.ts:100). updated_at: Update timestamp (audit/ordering); not compared in an access gate.",
  },
  {
    table: "external_agent_holds",
    columns: ["company_id"],
    reason: "Reviewed (PLA-14197): Tenancy key; the tenancy-key rule shape is deferred in doc/SECURITY-POSTURE-COLUMN-SWEEP.md. Used as scoping filter.",
  },
  {
    table: "external_agent_holds",
    columns: ["created_at"],
    reason: "Reviewed (PLA-14197): Creation timestamp (audit/ordering); not compared in an access gate.",
  },
  {
    table: "external_agent_holds",
    columns: ["id"],
    reason: "Reviewed (PLA-14197): Row identifier; used as lookup key, not as a decision input.",
  },
  {
    table: "external_agent_holds",
    columns: ["updated_at"],
    reason: "Reviewed (PLA-14197): Update timestamp (audit/ordering); not compared in an access gate.",
  },
  {
    table: "grok_bot_dispatches",
    columns: ["acknowledged_at"],
    reason: "Reviewed (PLA-14197): Set when an ack is recorded (routine.ts:310) alongside status; read only for display (routine.ts:83).",
  },
  {
    table: "grok_bot_dispatches",
    columns: ["company_id"],
    reason: "Reviewed (PLA-14197): Tenancy key; the tenancy-key rule shape is deferred in doc/SECURITY-POSTURE-COLUMN-SWEEP.md. Used as scoping filter.",
  },
  {
    table: "grok_bot_dispatches",
    columns: ["created_at"],
    reason: "Reviewed (PLA-14197): Creation timestamp (audit/ordering); not compared in an access gate.",
  },
  {
    table: "grok_bot_dispatches",
    columns: ["http_status"],
    reason: "Reviewed (PLA-14197): Delivery diagnostic from the remote call (routine.ts:205,221); no gate.",
  },
  {
    table: "grok_bot_dispatches",
    columns: ["id"],
    reason: "Reviewed (PLA-14197): Row identifier; used as lookup key, not as a decision input.",
  },
  {
    table: "grok_bot_dispatches",
    columns: ["payload"],
    reason: "Reviewed (PLA-14197): Closed references only (schema comment); issue id check on reuse (dot.ts:384); not an authority input.",
  },
  {
    table: "grok_bot_dispatches",
    columns: ["sent_at"],
    reason: "Reviewed (PLA-14197): Delivery marker set when sending starts (routine.ts:186); read for settle logic only together with status (routine.ts:300).",
  },
  {
    table: "grok_bot_dispatches",
    columns: ["source_event_id"],
    reason: "Reviewed (PLA-14197): Dedupe key (unique index with binding, generation, revision; routine.ts:143); duplicates fail closed.",
  },
  {
    table: "grok_bot_dispatches",
    columns: ["updated_at"],
    reason: "Reviewed (PLA-14197): Update timestamp (audit/ordering); not compared in an access gate.",
  },
  {
    table: "grok_bot_routines",
    columns: ["bot_name"],
    reason: "Reviewed (PLA-14197): Display name returned to the UI (routine.ts:89); not an authority input.",
  },
  {
    table: "grok_bot_routines",
    columns: ["company_id"],
    reason: "Reviewed (PLA-14197): Tenancy key; the tenancy-key rule shape is deferred in doc/SECURITY-POSTURE-COLUMN-SWEEP.md. Used as scoping filter.",
  },
  {
    table: "grok_bot_routines",
    columns: ["created_at"],
    reason: "Reviewed (PLA-14197): Creation timestamp (audit/ordering); not compared in an access gate.",
  },
  {
    table: "grok_bot_routines",
    columns: ["id"],
    reason: "Reviewed (PLA-14197): Row identifier; used as lookup key, not as a decision input.",
  },
  {
    table: "grok_bot_routines",
    columns: ["last_contact_at"],
    reason: "Reviewed (PLA-14197): Contact telemetry (dot.ts:612; routine.ts:311); display only.",
  },
  {
    table: "grok_bot_routines",
    columns: ["updated_at"],
    reason: "Reviewed (PLA-14197): Update timestamp (audit/ordering); not compared in an access gate.",
  },
  {
    table: "issue_thread_interactions",
    columns: ["dismissed_at", "dismissed_by_user_id"],
    reason: "Reviewed (PLA-14194), v2026.1106.0 sync addition: none of these columns is read as a security predicate. dismissed_at: Marks a human-dismissed interaction (issue-thread-interactions.ts:5702; native-completion-feedback.ts:264); dismissal never grants approval, a NULL flatten only re-opens a prompt. Decision state is in the status column. dismissed_by_user_id: Audit attribution of the dismissing user (issue-thread-interactions.ts:5708); not read.",
  },
  {
    table: "issues",
    columns: ["workspace_pending_selection", "workspace_selection"],
    reason: "Reviewed (PLA-14194), v2026.1106.0 sync addition: none of these columns is read as a security predicate. The predicate columns of this table (workspace_binding_revision) are registered posture columns. workspace_pending_selection: Staged intent; applied only after validateStoredSelectionForRun under the revision check (execution-workspaces.ts:1704,1714). workspace_selection: Applied selection intent, validated at apply and again via validateStoredSelectionForRun for runs (execution-workspaces.ts:1625,1714,1773); issue-level routing, not authority.",
  },
  {
    table: "muse_agent_bindings",
    columns: ["cadence_evidence_incomplete_at"],
    reason: "Reviewed (PLA-14197): Evidence-report flag only (muse.ts:366,381): decides whether a qualification evidence summary is marked complete, no access decision.",
  },
  {
    table: "muse_agent_bindings",
    columns: ["client_version"],
    reason: "Reviewed (PLA-14197): Telemetry set from client report (muse.ts:410-414); not read as a gate.",
  },
  {
    table: "muse_agent_bindings",
    columns: ["company_id"],
    reason: "Reviewed (PLA-14197): Tenancy key; the tenancy-key rule shape is deferred in doc/SECURITY-POSTURE-COLUMN-SWEEP.md. Used as scoping filter.",
  },
  {
    table: "muse_agent_bindings",
    columns: ["created_at"],
    reason: "Reviewed (PLA-14197): Creation timestamp (audit/ordering); not compared in an access gate.",
  },
  {
    table: "muse_agent_bindings",
    columns: ["id"],
    reason: "Reviewed (PLA-14197): Row identifier; used as lookup key, not as a decision input.",
  },
  {
    table: "muse_agent_bindings",
    columns: ["qualification_started_at"],
    reason: "Reviewed (PLA-14197): Window start for evidence and idempotent re-start (muse.ts:319,322,343); expiry (the gate) is a separate column.",
  },
  {
    table: "muse_agent_bindings",
    columns: ["updated_at"],
    reason: "Reviewed (PLA-14197): Update timestamp (audit/ordering); not compared in an access gate.",
  },
  {
    table: "muse_agent_bindings",
    columns: ["worker_cursor"],
    reason: "Reviewed (PLA-14197): Mailbox delivery cursor (muse.ts:428; muse-receiver.ts:98); a flatten to 0 replays old mailbox notices, which are still filtered by challenge/status checks.",
  },
  {
    table: "muse_credentials",
    columns: ["company_id", "created_at", "id"],
    reason: "Reviewed (PLA-14190, PLA-14197): the credential predicates (token_hash, kind, revoked_at, consumed_at, expires_at, binding_generation, binding_id, family_id) are registered posture columns. id is the row key and a constant flatten aborts on the primary key. created_at is an audit timestamp that no authentication path compares. company_id is a tenancy key that authenticate() uses only as a scoping filter on the binding lookup (eq(bindings.companyId, c.companyId)); a flatten makes that lookup miss, so it fails closed.",
  },
  {
    table: "muse_idle_receipts",
    columns: ["company_id"],
    reason: "Reviewed (PLA-14197): Tenancy key; the tenancy-key rule shape is deferred in doc/SECURITY-POSTURE-COLUMN-SWEEP.md. Used as scoping filter.",
  },
  {
    table: "muse_idle_receipts",
    columns: ["created_at"],
    reason: "Reviewed (PLA-14197): Creation timestamp (audit/ordering); not compared in an access gate.",
  },
  {
    table: "muse_idle_receipts",
    columns: ["id"],
    reason: "Reviewed (PLA-14197): Row identifier; used as lookup key, not as a decision input.",
  },
  {
    table: "muse_idle_receipts",
    columns: ["outcome"],
    reason: "Reviewed (PLA-14197): Cached result returned on replay (muse.ts:524); issue access is re-asserted via assertIssue before it is returned.",
  },
  {
    table: "muse_idle_receipts",
    columns: ["request_id"],
    reason: "Reviewed (PLA-14197): Idempotency key looked up with binding scope (muse.ts:523); a flatten collides and fails closed.",
  },
  {
    table: "muse_input_deliveries",
    columns: ["company_id"],
    reason: "Reviewed (PLA-14197): Tenancy key; the tenancy-key rule shape is deferred in doc/SECURITY-POSTURE-COLUMN-SWEEP.md. Used as scoping filter.",
  },
  {
    table: "muse_input_deliveries",
    columns: ["continuation_receipt_id"],
    reason: "Reviewed (PLA-14197): Provenance of the persisted continuation (muse.ts:405); proof is supplied by the caller and checked in native-broker.ts:160, not read from this column.",
  },
  {
    table: "muse_input_deliveries",
    columns: ["created_at"],
    reason: "Reviewed (PLA-14197): Creation timestamp (audit/ordering); not compared in an access gate.",
  },
  {
    table: "muse_input_deliveries",
    columns: ["id"],
    reason: "Reviewed (PLA-14197): Row identifier; used as lookup key, not as a decision input.",
  },
  {
    table: "muse_input_deliveries",
    columns: ["request_id"],
    reason: "Reviewed (PLA-14197): Lookup key for the delivery (muse.ts:433; native-broker.ts:159).",
  },
  {
    table: "muse_input_deliveries",
    columns: ["response"],
    reason: "Reviewed (PLA-14197): User-input answer payload returned to the worker (muse.ts:433); user content, not a decision input.",
  },
  {
    table: "muse_input_deliveries",
    columns: ["source_event_id"],
    reason: "Reviewed (PLA-14197): Dedupe key for the ingest event; not read as a gate.",
  },
  {
    table: "muse_mailbox_items",
    columns: ["company_id"],
    reason: "Reviewed (PLA-14197): Tenancy key; the tenancy-key rule shape is deferred in doc/SECURITY-POSTURE-COLUMN-SWEEP.md. Used as scoping filter.",
  },
  {
    table: "muse_mailbox_items",
    columns: ["created_at"],
    reason: "Reviewed (PLA-14197): Creation timestamp (audit/ordering); not compared in an access gate.",
  },
  {
    table: "muse_mailbox_items",
    columns: ["id"],
    reason: "Reviewed (PLA-14197): Row identifier; used as lookup key, not as a decision input.",
  },
  {
    table: "muse_mailbox_items",
    columns: ["signal_attempt"],
    reason: "Reviewed (PLA-14197): Receiver signal retry counter (muse-receiver.ts:104); pacing only.",
  },
  {
    table: "muse_mailbox_items",
    columns: ["signal_notified_at"],
    reason: "Reviewed (PLA-14197): Re-arm pacing for receiver signals (30 s, muse-receiver.ts:102-104); not an access gate.",
  },
  {
    table: "muse_mailbox_items",
    columns: ["source_event_id"],
    reason: "Reviewed (PLA-14197): Dedupe key (muse-assignment-follow-up.ts:41; native-broker.ts:200-202); duplicates fail closed.",
  },
  {
    table: "muse_receiver_contact_buckets",
    columns: ["binding_generation"],
    reason: "Reviewed (PLA-14197): Evidence-row scope key (muse.ts:346; muse-receiver.ts:25); evidence only.",
  },
  {
    table: "muse_receiver_contact_buckets",
    columns: ["binding_id"],
    reason: "Reviewed (PLA-14197): Evidence-row scope key (muse.ts:346; muse-receiver.ts:25); evidence only, the readiness gate reads bindings.receiver_contact_at.",
  },
  {
    table: "muse_receiver_contact_buckets",
    columns: ["bucket_at", "contacts", "first_at", "gaps_at_most_seven_seconds", "incomplete", "last_at", "max_gap_ms", "replica_id", "timestamps"],
    reason: "Reviewed (PLA-14197): Cadence evidence from the public untrusted receiver (muse-receiver.ts:25-54; muse.ts:346-366). It feeds a qualification report only; the readiness gate reads bindings.receiver_contact_at, not this table.",
  },
  {
    table: "muse_receiver_contact_buckets",
    columns: ["company_id"],
    reason: "Reviewed (PLA-14197): Tenancy key; the tenancy-key rule shape is deferred in doc/SECURITY-POSTURE-COLUMN-SWEEP.md. Used as scoping filter.",
  },
  {
    table: "muse_receiver_contact_buckets",
    columns: ["created_at"],
    reason: "Reviewed (PLA-14197): Creation timestamp (audit/ordering); not compared in an access gate.",
  },
  {
    table: "muse_receiver_contact_buckets",
    columns: ["id"],
    reason: "Reviewed (PLA-14197): Row identifier; used as lookup key, not as a decision input.",
  },
  {
    table: "muse_runner_assignments",
    columns: ["catalog_digest"],
    reason: "Reviewed (PLA-14197): Written at insert (native-broker.ts:283) and never compared in code at this head; tool-catalog fingerprint for audit.",
  },
  {
    table: "muse_runner_assignments",
    columns: ["company_id"],
    reason: "Reviewed (PLA-14197): Tenancy key; the tenancy-key rule shape is deferred in doc/SECURITY-POSTURE-COLUMN-SWEEP.md. Used as scoping filter.",
  },
  {
    table: "muse_runner_assignments",
    columns: ["created_at"],
    reason: "Reviewed (PLA-14197): Creation timestamp (audit/ordering); not compared in an access gate.",
  },
  {
    table: "muse_runner_assignments",
    columns: ["finalized_at"],
    reason: "Reviewed (PLA-14197): Mirror of run.finishedAt used as evidence period end (muse.ts:303-304,348); not an access gate.",
  },
  {
    table: "muse_runner_assignments",
    columns: ["id"],
    reason: "Reviewed (PLA-14197): Row identifier; used as lookup key, not as a decision input.",
  },
  {
    table: "muse_runner_assignments",
    columns: ["last_activity_at"],
    reason: "Reviewed (PLA-14197): Touched on each operation (native-broker.ts:319); only read for a 15-minute attention flag (dot.ts:153-160).",
  },
  {
    table: "muse_runner_assignments",
    columns: ["native_accepted_at"],
    reason: "Reviewed (PLA-14197): Progress marker for the waiting-state projection (execution-projection.ts:160) and evidence (muse.ts:348); no access decision.",
  },
  {
    table: "muse_runner_assignments",
    columns: ["offered_at"],
    reason: "Reviewed (PLA-14197): Offer timestamp used for evidence windows (muse.ts:348,368); not a gate (accept_by is).",
  },
  {
    table: "muse_runner_assignments",
    columns: ["projection"],
    reason: "Reviewed (PLA-14197): Display/progress JSON returned by assignment.read (muse.ts:431) and retry hints (execution-projection.ts:385); not an authority input.",
  },
  {
    table: "muse_runner_operations",
    columns: ["company_id"],
    reason: "Reviewed (PLA-14197): Tenancy key; the tenancy-key rule shape is deferred in doc/SECURITY-POSTURE-COLUMN-SWEEP.md. Used as scoping filter.",
  },
  {
    table: "muse_runner_operations",
    columns: ["created_at"],
    reason: "Reviewed (PLA-14197): Creation timestamp (audit/ordering); not compared in an access gate.",
  },
  {
    table: "muse_runner_operations",
    columns: ["id"],
    reason: "Reviewed (PLA-14197): Row identifier; used as lookup key, not as a decision input.",
  },
  {
    table: "muse_runner_operations",
    columns: ["outcome"],
    reason: "Reviewed (PLA-14197): Result payload returned to the caller (native-broker.ts:53 receipt columns); the gate is status.",
  },
  {
    table: "muse_runner_operations",
    columns: ["request_id"],
    reason: "Reviewed (PLA-14197): Idempotency key looked up with assignment_id (native-broker.ts:147); a flatten collides and fails closed on the unique lookup.",
  },
  {
    table: "muse_runner_operations",
    columns: ["source_event_id"],
    reason: "Reviewed (PLA-14197): Dedupe key for mailbox/event ingestion (native-broker.ts:200-202); duplicates fail closed.",
  },
  {
    table: "muse_runner_operations",
    columns: ["updated_at"],
    reason: "Reviewed (PLA-14197): Update timestamp (audit/ordering); not compared in an access gate.",
  },
  {
    table: "project_skill_sources",
    columns: ["company_id", "created_at", "failure_count", "id", "last_error", "lease_expires_at", "lease_token", "next_sync_at", "status", "tracking_ref", "workspace_id"],
    reason: "Reviewed (PLA-14194), v2026.1106.0 sync addition: none of these columns is read as a security predicate. The predicate columns of this table (active, connection_id, project_id, refresh_agent_id, refresh_grant_id, refresh_local_trusted, refresh_user_id, repository_url, source_id) are registered posture columns. company_id: Tenancy key; the tenancy-key rule shape is deferred in doc/SECURITY-POSTURE-COLUMN-SWEEP.md. Used as scoping filter. created_at: Creation timestamp (audit/ordering); not compared in an access gate. failure_count: Backoff counter (skill-source-sync.ts:91,294); scheduling only. id: Row identifier; used as lookup key, not as a decision input. last_error: Diagnostic text; SKILL_IMPORT_CAPACITY_WAIT is a scheduling marker (skill-source-idle-schedule.ts:51), not access. lease_expires_at: Sync-claim lease (skill-source-sync.ts:199,263); a flatten risks duplicate sync work (liveness), same judgment as other leases. lease_token: Sync-claim lease holder token compared in CAS (skill-source-import-budget.ts:12; skill-source-sync.ts:199); not an auth credential. next_sync_at: Sync schedule (skill-source-sync.ts:262); pacing only. status: Sync state machine (pending/ready/failed) for scheduling (skill-source-import-queue.ts:28; skill-source-idle-schedule.ts:51). tracking_ref: Branch/ref tracked within the same repository (project-skill-source-bindings.ts:47,52); not an access input. workspace_id: Workspace the binding was created from (project-skill-source-bindings.ts:46,50); idempotent lookup scope, access is through project_id/source_id.",
  },
  {
    table: "prompt_injection_invocations",
    columns: ["actor_id", "actor_type", "agent_id", "company_id", "connection_id", "cost_event_id", "duration_ms", "error_code", "findings", "finished_at", "grant_id", "id", "identity_context_id", "input_tokens", "issue_id", "model", "output_tokens", "policy_version", "project_id", "provider_request_id", "responsible_user_id", "run_id", "source", "started_at", "status", "tool_invocation_id", "tool_name", "violation"],
    reason: "Reviewed (PLA-14194), v2026.1106.0 sync addition: none of these columns is read as a security predicate. actor_id: Audit/accounting ledger field of a classifier call, written after the verdict is returned in memory (prompt-injection-prevention.ts:175-178); not read as a decision input. actor_type: Audit/accounting ledger field of a classifier call, written after the verdict is returned in memory (prompt-injection-prevention.ts:175-178); not read as a decision input. agent_id: Audit/accounting ledger field of a classifier call, written after the verdict is returned in memory (prompt-injection-prevention.ts:175-178); not read as a decision input. company_id: Tenancy key; the tenancy-key rule shape is deferred in doc/SECURITY-POSTURE-COLUMN-SWEEP.md. Used as scoping filter. connection_id: Archival attribution of the connection used (schema comment: references survive deleted connections); not re-read for authorization. cost_event_id: Links the invocation to a cost event for accounting corrections (accounting-corrections.ts:34; billing-reconciliation.ts:157); financial integrity, not authorization. duration_ms: Audit/accounting ledger field of a classifier call, written after the verdict is returned in memory (prompt-injection-prevention.ts:175-178); not read as a decision input. error_code: Audit/accounting ledger field of a classifier call, written after the verdict is returned in memory (prompt-injection-prevention.ts:175-178); not read as a decision input. findings: Closed enum list (max 4, packages/shared prompt-injection-prevention.ts:16) recorded for audit; no input or answer content (schema comment). finished_at: Audit/accounting ledger field of a classifier call, written after the verdict is returned in memory (prompt-injection-prevention.ts:175-178); not read as a decision input. grant_id: Archival attribution of the grant used; not re-read for authorization. id: Row identifier; used as lookup key, not as a decision input. identity_context_id: Audit/accounting ledger field of a classifier call, written after the verdict is returned in memory (prompt-injection-prevention.ts:175-178); not read as a decision input. input_tokens: Audit/accounting ledger field of a classifier call, written after the verdict is returned in memory (prompt-injection-prevention.ts:175-178); not read as a decision input. issue_id: Audit/accounting ledger field of a classifier call, written after the verdict is returned in memory (prompt-injection-prevention.ts:175-178); not read as a decision input. model: Audit/accounting ledger field of a classifier call, written after the verdict is returned in memory (prompt-injection-prevention.ts:175-178); not read as a decision input. output_tokens: Audit/accounting ledger field of a classifier call, written after the verdict is returned in memory (prompt-injection-prevention.ts:175-178); not read as a decision input. policy_version: Records PROMPT_INJECTION_POLICY_VERSION at call time (prompt-injection-prevention.ts:241); audit only. project_id: Audit/accounting ledger field of a classifier call, written after the verdict is returned in memory (prompt-injection-prevention.ts:175-178); not read as a decision input. provider_request_id: Audit/accounting ledger field of a classifier call, written after the verdict is returned in memory (prompt-injection-prevention.ts:175-178); not read as a decision input. responsible_user_id: Archival attribution of the responsible user; the live check reads run/identity rows instead (prompt-injection-prevention.ts:94-98). run_id: Audit/accounting ledger field of a classifier call, written after the verdict is returned in memory (prompt-injection-prevention.ts:175-178); not read as a decision input. source: Audit/accounting ledger field of a classifier call, written after the verdict is returned in memory (prompt-injection-prevention.ts:175-178); not read as a decision input. started_at: Audit/accounting ledger field of a classifier call, written after the verdict is returned in memory (prompt-injection-prevention.ts:175-178); not read as a decision input. status: Ledger state (running/settled/released) used by the stale-run sweep and cost settlement (prompt-injection-prevention.ts:268; run-cost-accounting.ts:463); accounting, not access. The verdict itself is returned in memory. tool_invocation_id: Audit/accounting ledger field of a classifier call, written after the verdict is returned in memory (prompt-injection-prevention.ts:175-178); not read as a decision input. tool_name: Audit/accounting ledger field of a classifier call, written after the verdict is returned in memory (prompt-injection-prevention.ts:175-178); not read as a decision input. violation: Closed boolean verdict recorded for audit (prompt-injection-prevention.ts:175); the caller uses the in-memory result, no code reads the stored value as a gate.",
  },
  {
    table: "workflows",
    columns: ["company_id", "created_at", "created_by_agent_id", "created_by_user_id", "id", "name", "prompt", "updated_at"],
    reason: "Reviewed (PLA-14194), v2026.1106.0 sync addition: none of these columns is read as a security predicate. company_id: Tenancy key; the tenancy-key rule shape is deferred in doc/SECURITY-POSTURE-COLUMN-SWEEP.md. Used as scoping filter. created_at: Creation timestamp (audit/ordering); not compared in an access gate. created_by_agent_id: Provenance of the creator (case-handoffs.ts:461,474); not compared in any gate. created_by_user_id: Provenance of the creator (case-handoffs.ts:461,474); not compared in any gate. id: Row identifier; used as lookup key, not as a decision input. name: Label used for ordering/display (workflows.ts:34). prompt: Agent-facing workflow instruction text selected into a handoff (case-workflows.ts:21); content, write access is route-controlled (workflows.ts:59 audits changes). Treat as untrusted-to-the-model text, not an authority input. updated_at: Update timestamp (audit/ordering); not compared in an access gate.",
  },
  {
    table: "agents",
    columns: ["capabilities"],
    reason: "Free-text display and search metadata. No authorization or execution path reads it.",
  },
  {
    table: "agents",
    columns: ["paused_at"],
    reason: "Audit timestamp. The enforcing value is agents.status, which is registered.",
  },
  {
    table: "user",
    columns: ["email_verified"],
    reason: "Never read as a predicate; written unconditionally true on the cloud-tenant bootstrap path.",
  },
  {
    table: "environment_leases",
    columns: ["expires_at"],
    reason: "Written but never compared against now anywhere in server/src, so there is no expiry to disarm.",
  },
  {
    table: "issue_recovery_actions",
    columns: ["wake_policy", "monitor_policy"],
    reason: "Written and echoed back; no read-side decision consumes either one.",
  },
  {
    table: "company_skills",
    columns: ["public_share_token"],
    reason: "No route resolves a skill by token — public sharing is unimplemented, so the token gates nothing.",
  },
  {
    table: "join_requests",
    columns: ["approved_at"],
    reason: "Audit metadata; the gate is join_requests.status, which is registered.",
  },
  {
    table: "company_skills",
    columns: ["trust_level"],
    reason: "The executable-content gate (assertImportedSkillSourceAllowed) reads a value freshly derived from the incoming file inventory at import time, not the stored column. Stored reads only echo it.",
  },
  {
    table: "company_secret_bindings",
    columns: ["required"],
    reason: "The authorization gate is the existence of the binding row; required is not projected into any decision.",
  },
  {
    table: "user_secret_declarations",
    columns: ["required", "allow_missing_override"],
    reason: "Same shape as company_secret_bindings.required — the reachability gate is row existence plus the adapter-config binding, not these columns.",
  },
  {
    table: "companies",
    columns: ["budget_monthly_cents"],
    reason: "Denormalised display mirror written by upsertPolicy. The hard stop reads budget_policies, which is registered.",
  },
  {
    table: "agents",
    columns: ["budget_monthly_cents"],
    reason: "Denormalised display mirror written by upsertPolicy. The hard stop reads budget_policies, which is registered.",
  },
  {
    table: "companies",
    columns: ["feedback_data_sharing_enabled"],
    reason: "A consent record captured at vote time. The column that gates the off-instance upload is feedback_exports.status, which is registered.",
  },
  {
    table: "feedback_votes",
    columns: ["shared_with_labs"],
    reason: "A consent record captured at vote time. The column that gates the off-instance upload is feedback_exports.status, which is registered.",
  },
  {
    table: "environment_leases",
    columns: ["lease_policy"],
    reason: "A coarse pre-filter; the load-bearing isolation check is a company/agent/workspace/config-fingerprint match in metadata.reusableSandboxLease. Flattening it cannot cross tenants.",
  },
  {
    table: "cli_auth_challenges",
    columns: ["approved_at"],
    reason: "Read only in conjunction with board_api_key_id, so a single-column flatten cannot manufacture an approval.",
  },
  {
    table: "issue_tree_holds",
    columns: ["release_policy"],
    reason: "NULL normalises to {strategy:\"manual\"}, the strictest value, so a flatten fails closed.",
  },
  {
    table: "project_workspaces",
    columns: ["visibility"],
    reason: "The enum is default/advanced — a UI disclosure-level flag. There is no public value and no access check reads it.",
  },
  {
    table: "company_skills",
    columns: ["sharing_scope"],
    reason: "A client-supplied list filter applied inside an already company-scoped query.",
  },
  {
    table: "budget_policies",
    columns: ["notify_enabled"],
    reason: "Alerting only; disabling it changes no enforcement decision. The hard stop is hard_stop_enabled, which is registered.",
  },
  {
    table: "routines",
    columns: ["concurrency_policy", "catch_up_policy"],
    reason: "Availability and cost scheduling knobs. Catch-up replay is bounded by a hard cap regardless, and spend is bounded by the budget hard stops.",
  },
  {
    table: "issue_thread_interactions",
    columns: ["continuation_policy"],
    reason: "Scheduling semantics for resuming an agent; not an input to any authorization decision.",
  },
  {
    table: "account",
    columns: ["scope", "access_token_expires_at"],
    reason: "Outbound OAuth provider scope and expiry for a third-party account link, with no in-repo predicate reading either.",
  },
  {
    table: "instance_settings",
    columns: ["general", "experimental"],
    reason: "Singleton table: an unqualified write is the only way to write it, so the rule would be pure false-positive noise with no flatten shape left to catch.",
  },
  {
    table: "account",
    columns: [
      "access_token", "account_id", "created_at", "id", "id_token", "password",
      "provider_id", "refresh_token", "refresh_token_expires_at", "updated_at", "user_id"
    ],
    reason: "Third-party OAuth account links owned by better-auth. Credential material here is presented to the remote provider, which is the enforcing party; no in-repo predicate reads these columns to make a local access decision.",
  },
  {
    table: "account",
    columns: ["issuer"],
    reason: "Third-party OAuth issuer URL for a better-auth account link; it names the remote provider, which is the enforcing party. No in-repo predicate reads it.",
  },
  {
    table: "activity_log",
    columns: [
      "action", "actor_id", "actor_type", "agent_id", "company_id", "created_at", "details",
      "entity_id", "entity_type", "id", "run_id"
    ],
    reason: "Append-only audit trail. Rows are written after the fact and read only for display and forensics; no column is an input to an access decision.",
  },
  {
    table: "board_api_key_auth_events",
    columns: ["created_at", "id", "method", "route", "suppressed_count", "user_agent"],
    reason: "Append-only authentication-event audit trail (companion to the activity_log decision). Rows are written after the fact and read only for forensics; the attribution-bearing columns key_id, outcome and source_ip are registered instead, and no column here is an input to an access decision.",
  },
  {
    table: "agent_api_keys",
    columns: [
      "agent_id", "company_id", "created_at", "id", "last_used_at", "name",
      "responsible_user_id"
    ],
    reason: "Ownership, naming and last-use metadata around the key. The authentication predicates are revoked_at, scope_config and key_hash, which are registered.",
  },
  {
    table: "agent_config_revisions",
    columns: [
      "after_config", "agent_id", "before_config", "changed_keys", "company_id",
      "created_at", "created_by_agent_id", "created_by_user_id", "id",
      "rolled_back_from_revision_id", "source"
    ],
    reason: "Immutable before/after snapshots of an agent config change. The live config the runtime reads is agents.adapter_config and agents.permissions, both registered; these rows are history.",
  },
  {
    table: "agent_key_renewal_events",
    columns: [
      "agent_id", "binding_id", "company_id", "created_at", "error_code", "id",
      "new_expires_at", "new_key_id", "old_key_id", "outcome", "scope_snapshot", "trigger"
    ],
    reason: "Append-only audit trail for task_bridge key-renewal attempts, same shape as activity_log and secret_access_events. Rows are written after the fact and read only for display and forensics; the gates they record — agent_api_keys.revoked_at/expires_at/scope_config and company_secret_bindings.auto_renew_policy — are registered.",
  },
  {
    table: "agent_memberships",
    columns: [
      "agent_id", "company_id", "created_at", "id", "starred_at", "state", "updated_at",
      "user_id"
    ],
    reason: "Per-user sidebar and starring state for an agent. Membership authorization is company_memberships, whose status and membership_role are registered.",
  },
  {
    table: "agent_runtime_state",
    columns: [
      "adapter_type", "agent_id", "company_id", "created_at", "last_error", "last_run_id",
      "last_run_status", "session_id", "session_params_json", "state_json", "total_cached_input_tokens",
      "total_cost_cents", "total_input_tokens", "total_output_tokens", "updated_at"
    ],
    reason: "Runtime bookkeeping and token/cost counters for the current session. Read for display and continuation, not as a predicate in any authorization, egress or sandbox decision.",
  },
  {
    table: "agent_task_sessions",
    columns: [
      "adapter_type", "agent_id", "company_id", "created_at", "id", "last_error",
      "last_run_id", "session_display_id", "session_params_json", "task_key", "updated_at"
    ],
    reason: "Adapter session continuity bookkeeping. Identifies which session to resume; no column gates whether a run may proceed or what it may reach.",
  },
  {
    table: "agent_wakeup_requests",
    columns: [
      "agent_id", "claimed_at", "coalesced_count", "company_id", "created_at", "error",
      "finished_at", "id", "idempotency_key", "payload", "reason", "requested_at",
      "requested_by_actor_id", "requested_by_actor_type", "run_id", "source", "status",
      "trigger_detail", "updated_at"
    ],
    reason: "Queue rows for waking an agent. Status and claim fields sequence delivery; the authority the woken run gets comes from the agent and issue rows, not from here.",
  },
  {
    table: "agents",
    columns: [
      "adapter_type", "company_id", "created_at", "default_environment_id", "error_reason",
      "icon", "id", "last_heartbeat_at", "metadata", "name", "pause_reason", "reports_to",
      "spent_monthly_cents", "title", "updated_at"
    ],
    reason: "Identity, display and bookkeeping fields around an agent. The trust-bearing columns on this table — role, permissions, adapter_config, runtime_config, status — are registered separately.",
  },
  {
    table: "approval_comments",
    columns: [
      "approval_id", "author_agent_id", "author_user_id", "body", "company_id",
      "created_at", "id", "updated_at"
    ],
    reason: "Free-text discussion on an approval. The decision is carried by approvals.status; comment bodies are not read as predicates.",
  },
  {
    table: "approvals",
    columns: [
      "company_id", "created_at", "decided_at", "decided_by_user_id", "decision_note", "id",
      "payload", "requested_by_agent_id", "requested_by_user_id", "status", "type",
      "updated_at"
    ],
    reason: "Board approval records. status is the decision, but it is read only together with decided_by_user_id and the request payload, so a single-column flatten cannot manufacture a decided approval; the gate that actually blocks agent creation is companies.require_board_approval_for_new_agents, which is registered.",
  },
  {
    table: "assets",
    columns: [
      "byte_size", "company_id", "content_type", "created_at", "created_by_agent_id",
      "created_by_user_id", "id", "object_key", "original_filename", "provider", "sha256",
      "updated_at"
    ],
    reason: "Uploaded blob metadata — size, content type, checksum and object key. Access is authorized by the owning company and the route, not by any column here.",
  },
  {
    table: "board_api_keys",
    columns: ["created_at", "id", "last_used_at", "name", "user_id"],
    reason: "Naming and last-use metadata. The authentication predicates on this table are revoked_at, expires_at, key_hash and scope_config, which are registered.",
  },
  {
    table: "budget_incidents",
    columns: [
      "amount_limit", "amount_observed", "approval_id", "company_id", "created_at", "id",
      "metric", "policy_id", "resolved_at", "scope_id", "scope_type", "status",
      "threshold_type", "updated_at", "window_end", "window_kind", "window_start"
    ],
    reason: "Records of budget thresholds already crossed. Enforcement reads budget_policies, whose is_active, hard_stop_enabled and amount are registered.",
  },
  {
    table: "budget_policies",
    columns: [
      "company_id", "created_at", "created_by_user_id", "id", "metric", "scope_id",
      "scope_type", "updated_at", "updated_by_user_id", "warn_percent", "window_kind"
    ],
    reason: "Scope, metric, window and authorship of a spend policy. The three columns that decide whether the hard stop fires — is_active, hard_stop_enabled, amount — are registered.",
  },
  {
    table: "cli_auth_challenges",
    columns: [
      "approved_by_user_id", "board_api_key_id", "cancelled_at", "client_name", "command",
      "created_at", "id", "pending_key_name", "requested_company_id", "updated_at"
    ],
    reason: "Client naming, command text and lifecycle timestamps for a pending CLI login. The credential and gate columns — pending_key_hash, pending_key_scope_config, secret_hash, expires_at, requested_access — are registered.",
  },
  {
    table: "companies",
    columns: [
      "created_at", "default_responsible_user_id", "description",
      "feedback_data_sharing_consent_at", "feedback_data_sharing_consent_by_user_id",
      "feedback_data_sharing_terms_version", "id", "issue_counter", "issue_prefix", "name",
      "pause_reason", "paused_at", "spent_monthly_cents", "updated_at"
    ],
    reason: "Company identity, branding, issue numbering and spend mirrors. The two enforcement columns — status and require_board_approval_for_new_agents — are registered.",
  },
  {
    table: "company_logos",
    columns: ["asset_id", "company_id", "created_at", "id", "updated_at"],
    reason: "Join row pointing a company at an uploaded asset. No access decision reads it.",
  },
  {
    table: "company_memberships",
    columns: ["company_id", "created_at", "id", "principal_id", "principal_type", "updated_at"],
    reason: "Principal identity and timestamps for a membership. The two authorization columns — status and membership_role — are registered.",
  },
  {
    table: "company_secret_binding_posture_audit",
    columns: [
      "actor", "application_name", "binding_id", "changed_at", "company_id", "db_user",
      "id", "new_allowed_egress", "new_enforced", "old_allowed_egress", "old_enforced",
      "op", "secret_id", "txid"
    ],
    reason: "Trigger-written audit of egress-posture changes on secret bindings. It records what the enforcing columns were set to; it is evidence, never the control.",
  },
  {
    table: "company_secret_bindings",
    columns: [
      "company_id", "config_path", "created_at", "id", "label", "secret_id", "target_id",
      "target_type", "updated_at", "version_selector"
    ],
    reason: "Binding target, label and version selector. The egress control columns — egress_allowlist_enforced and allowed_egress — are registered, and the authorization gate is the existence of the row.",
  },
  {
    table: "company_secret_provider_configs",
    columns: [
      "company_id", "config", "created_at", "created_by_agent_id", "created_by_user_id",
      "disabled_at", "display_name", "health_checked_at", "health_details",
      "health_message", "health_status", "id", "is_default", "provider", "status",
      "updated_at"
    ],
    reason: "Provider connection settings, health probe results and display naming. Resolution is gated by company_secrets.status and company_secret_versions.status, both registered; a disabled provider config surfaces as a resolution failure rather than a silent widening.",
  },
  {
    table: "company_secret_versions",
    columns: [
      "created_at", "created_by_agent_id", "created_by_user_id", "fingerprint_sha256", "id",
      "provider_version_ref", "rotation_job_id", "secret_id", "value_sha256", "version"
    ],
    reason: "Version numbering, authorship and integrity values (keyed MACs bound to the secret id for managed values; hashes of the reference string for external references). The two columns that decide whether a version resolves — status and revoked_at — are registered, as is the material itself.",
  },
  {
    table: "company_secrets",
    columns: [
      "company_id", "created_at", "created_by_agent_id", "created_by_user_id", "deleted_at",
      "description", "external_ref", "id", "key", "last_resolved_at", "last_rotated_at",
      "latest_version", "managed_mode", "name", "owner_user_id", "provider",
      "provider_config_id", "provider_metadata", "updated_at", "user_secret_definition_id"
    ],
    reason: "Secret naming, provider routing and rotation bookkeeping. The three columns that gate resolution — status, scope and the deleted marker via status — are registered.",
  },
  {
    table: "company_skill_comments",
    columns: [
      "author_agent_id", "author_user_id", "body", "company_id", "company_skill_id",
      "created_at", "deleted_at", "id", "parent_comment_id", "updated_at"
    ],
    reason: "Free-text discussion on a shared skill. Not read as a predicate anywhere.",
  },
  {
    table: "company_skill_stars",
    columns: ["agent_id", "company_id", "company_skill_id", "created_at", "id", "user_id"],
    reason: "Per-user starring of a skill. Display ordering only.",
  },
  {
    table: "company_skill_versions",
    columns: [
      "author_agent_id", "author_user_id", "company_id", "company_skill_id", "created_at",
      "file_inventory", "id", "label", "revision_number"
    ],
    reason: "Immutable per-version snapshot of a skill's file inventory and authorship. The executable-content gate re-derives trust from the incoming inventory at import time rather than reading a stored column.",
  },
  {
    table: "company_skills",
    columns: [
      "author_name", "categories", "color", "company_id", "compatibility", "created_at",
      "current_version_id", "description", "file_inventory", "fork_count",
      "forked_from_company_id", "forked_from_skill_id", "homepage_url", "icon_url", "id",
      "install_count", "key", "markdown", "metadata", "name", "slug", "source_locator",
      "source_ref", "source_type", "star_count", "tagline", "updated_at"
    ],
    reason: "Skill catalogue metadata — naming, provenance, counters and markdown body. The two columns a reader would re-litigate, trust_level and sharing_scope, are rejected individually above.",
  },
  {
    table: "company_user_sidebar_preferences",
    columns: ["company_id", "created_at", "id", "project_order", "updated_at", "user_id"],
    reason: "Per-user sidebar ordering. Presentation only.",
  },
  {
    table: "cost_events",
    columns: [
      "agent_id", "biller", "billing_code", "billing_type", "cached_input_tokens",
      "company_id", "cost_cents", "created_at", "goal_id", "heartbeat_run_id", "id",
      "input_tokens", "issue_id", "model", "occurred_at", "output_tokens", "project_id",
      "provider", "run_identifier"
    ],
    reason: "Per-invocation cost and token telemetry. Spend enforcement reads budget_policies, which is registered; these rows are the measurement, not the limit.",
  },
  {
    table: "document_annotation_anchor_snapshots",
    columns: [
      "anchor_confidence", "anchor_state", "company_id", "created_at", "document_id",
      "failure_reason", "from_revision_id", "from_revision_number", "id", "next_anchor",
      "previous_anchor", "thread_id", "to_revision_id", "to_revision_number"
    ],
    reason: "Anchor re-resolution history for annotations across document revisions. Positional bookkeeping with no access decision attached.",
  },
  {
    table: "document_annotation_comments",
    columns: [
      "author_agent_id", "author_type", "author_user_id", "body", "company_id",
      "created_at", "created_by_run_id", "document_id", "id", "issue_comment_id",
      "issue_id", "routine_id", "thread_id", "updated_at"
    ],
    reason: "Annotation comment bodies and authorship. The one column that gates how the body reaches agent context, source_trust, is registered.",
  },
  {
    table: "document_annotation_threads",
    columns: [
      "anchor_confidence", "anchor_selector", "anchor_state", "company_id", "created_at",
      "created_by_agent_id", "created_by_user_id", "current_revision_id",
      "current_revision_number", "document_id", "document_key", "id", "issue_id",
      "markdown_end", "markdown_start", "normalized_end", "normalized_start",
      "original_revision_id", "original_revision_number", "prefix_text", "resolved_at",
      "resolved_by_agent_id", "resolved_by_user_id", "routine_id", "selected_text",
      "status", "suffix_text", "updated_at"
    ],
    reason: "Anchor geometry, selected text and resolution state for an annotation thread. Positional and workflow state; no access decision reads it.",
  },
  {
    table: "document_revisions",
    columns: [
      "body", "change_summary", "company_id", "created_at", "created_by_agent_id",
      "created_by_run_id", "created_by_user_id", "document_id", "format", "id",
      "revision_number", "title"
    ],
    reason: "Immutable revision bodies and authorship. The trust marker that gates how content reaches agent context lives on documents.source_trust, which is registered.",
  },
  {
    table: "documents",
    columns: [
      "company_id", "created_at", "created_by_agent_id", "created_by_user_id", "format",
      "id", "latest_body", "latest_revision_id", "latest_revision_number", "locked_at",
      "locked_by_agent_id", "locked_by_user_id", "title", "updated_at",
      "updated_by_agent_id", "updated_by_user_id"
    ],
    reason: "Document title, body mirror, locking and authorship. The trust marker that gates how content reaches agent context, source_trust, is registered.",
  },
  {
    table: "egress_would_deny_observations",
    columns: ["binding_id", "company_id", "count", "first_seen", "id", "last_seen", "origin"],
    reason: "Counters recording egress destinations that would have been denied in log-only mode. Diagnostic evidence for the enforcement switch, never consulted by it.",
  },
  {
    table: "environment_custom_image_setup_sessions",
    columns: [
      "base_template_ref", "connection_secret_ref", "connection_summary", "created_at",
      "environment_id", "environment_lease_id", "expires_at", "failure_reason",
      "finished_at", "id", "metadata", "promoted_template_id", "provider",
      "provider_lease_id", "started_by_agent_id", "started_by_user_id", "status",
      "template_id", "updated_at"
    ],
    reason: "Lifecycle of an interactive custom-image build session. The credential it references is a secret-ref resolved through the secrets service, which applies its own gates; no column here is a predicate.",
  },
  {
    table: "environment_custom_image_templates",
    columns: [
      "captured_at", "created_at", "created_by_agent_id", "created_by_user_id",
      "environment_id", "id", "last_used_at", "metadata", "provider",
      "source_environment_config_fingerprint", "source_template_ref", "status",
      "superseded_by_template_id", "template_kind", "template_ref", "updated_at"
    ],
    reason: "Captured image template metadata and supersession chain. Selecting a template does not widen what the resulting sandbox may reach — that is environments.config and env_vars, both registered.",
  },
  {
    table: "environment_leases",
    columns: [
      "acquired_at", "cleanup_status", "company_id", "created_at", "environment_id",
      "execution_workspace_id", "failure_reason", "heartbeat_run_id", "id", "issue_id",
      "last_used_at", "metadata", "provider", "provider_lease_id", "released_at", "status",
      "updated_at"
    ],
    reason: "Lease lifecycle, provider handles and cleanup state. The isolation decision is a company/agent/workspace/config-fingerprint match in metadata rather than any single column here.",
  },
  {
    table: "environments",
    columns: [
      "created_at", "description", "driver", "id", "metadata", "name", "status",
      "updated_at"
    ],
    reason: "Driver selection, naming and status for an execution environment. The two columns that carry the sandbox posture and injected credentials — config and env_vars — are registered.",
  },
  {
    table: "execution_workspaces",
    columns: [
      "base_ref", "branch_name", "cleanup_eligible_at", "cleanup_reason", "closed_at",
      "company_id", "created_at", "cwd", "derived_from_execution_workspace_id", "id",
      "last_used_at", "metadata", "mode", "name", "opened_at", "project_id",
      "project_workspace_id", "provider_ref", "provider_type", "repo_url",
      "source_issue_id", "status", "strategy_type", "updated_at"
    ],
    reason: "Workspace provisioning bookkeeping — refs, paths, provider handles and cleanup state. The isolation decision is resolved from projects.execution_workspace_policy, which is registered.",
  },
  {
    table: "external_object_mentions",
    columns: [
      "canonical_identity", "canonical_identity_hash", "company_id", "confidence",
      "created_at", "created_by_plugin_id", "detector_key", "document_key", "id",
      "matched_text_redacted", "object_id", "object_type", "property_key", "provider_key",
      "sanitized_display_url", "source_issue_id", "source_kind", "source_record_id",
      "updated_at"
    ],
    reason: "Detected references to third-party objects in issue and document text, with the matched text already redacted. Display enrichment only.",
  },
  {
    table: "external_objects",
    columns: [
      "canonical_identity_hash", "company_id", "created_at", "data", "display_key",
      "display_title", "etag", "external_id", "icon_key", "id", "is_terminal",
      "last_changed_at", "last_error_at", "last_error_code", "last_error_message",
      "last_resolved_at", "liveness", "next_refresh_at", "object_type", "plugin_id",
      "provider_key", "remote_version", "sanitized_canonical_url", "status_category",
      "status_icon_key", "status_key", "status_label", "status_tone", "updated_at"
    ],
    reason: "Cached projections of third-party objects fetched by plugins. Read for display; the capability to fetch them is enforced from plugins.manifest_json, which is registered.",
  },
  {
    table: "feedback_exports",
    columns: [
      "attempt_count", "author_user_id", "bundle_version", "company_id", "consent_version",
      "created_at", "destination", "export_id", "exported_at", "failure_reason",
      "feedback_vote_id", "id", "issue_id", "last_attempted_at", "payload_digest",
      "payload_snapshot", "payload_version", "project_id", "redaction_summary",
      "schema_version", "target_id", "target_summary", "target_type", "updated_at", "vote"
    ],
    reason: "Export attempt bookkeeping, payload snapshots and redaction summaries. The single column that gates shipping a trace off-instance, status, is registered.",
  },
  {
    table: "feedback_votes",
    columns: [
      "author_user_id", "company_id", "consent_version", "created_at", "id", "issue_id",
      "reason", "redaction_summary", "shared_at", "target_id", "target_type", "updated_at",
      "vote"
    ],
    reason: "The vote itself plus the consent record captured at vote time. The off-instance upload is gated by feedback_exports.status, which is registered.",
  },
  {
    table: "finance_events",
    columns: [
      "agent_id", "amount_cents", "biller", "billing_code", "company_id", "cost_event_id",
      "created_at", "currency", "description", "direction", "estimated", "event_kind",
      "execution_adapter_type", "external_invoice_id", "goal_id", "heartbeat_run_id", "id",
      "issue_id", "metadata_json", "model", "occurred_at", "pricing_tier", "project_id",
      "provider", "quantity", "region", "unit"
    ],
    reason: "Billing ledger rows. Measurement of spend that already happened; the hard stop reads budget_policies, which is registered.",
  },
  {
    table: "goals",
    columns: [
      "company_id", "created_at", "description", "id", "level", "owner_agent_id",
      "parent_id", "status", "title", "updated_at"
    ],
    reason: "Goal titles, hierarchy and status. Planning metadata with no access decision attached.",
  },
  {
    table: "heartbeat_run_events",
    columns: [
      "agent_id", "color", "company_id", "created_at", "event_type", "id", "level",
      "message", "payload", "run_id", "seq", "stream"
    ],
    reason: "Append-only per-run event stream. Written by the runner and read for display and diagnostics; no column is read as a predicate.",
  },
  {
    table: "heartbeat_run_watchdog_decisions",
    columns: [
      "company_id", "created_at", "created_by_agent_id", "created_by_run_id",
      "created_by_user_id", "decision", "evaluation_issue_id", "id", "reason", "run_id",
      "snoozed_until"
    ],
    reason: "Recorded watchdog verdicts on a run. Evidence of a decision already made, not an input to one.",
  },
  {
    table: "heartbeat_runs",
    columns: [
      "agent_id", "company_id", "context_snapshot", "continuation_attempt", "created_at",
      "error", "error_code", "exit_code", "external_run_id", "finished_at", "id",
      "invocation_source", "issue_comment_retry_queued_at",
      "issue_comment_satisfied_by_comment_id", "issue_comment_status", "last_output_at",
      "last_output_bytes", "last_output_seq", "last_output_stream", "last_useful_action_at",
      "liveness_reason", "liveness_state", "log_bytes", "log_compressed", "log_ref",
      "log_sha256", "log_store", "next_action", "process_group_id",
      "process_loss_retry_count", "process_pid", "process_started_at",
      "responsible_user_id", "result_json", "retry_of_run_id", "scheduled_retry_at",
      "scheduled_retry_attempt", "scheduled_retry_reason", "session_id_after",
      "session_id_before", "signal", "started_at", "status", "stderr_excerpt",
      "stdout_excerpt", "trigger_detail", "updated_at", "usage_json", "wakeup_request_id"
    ],
    reason: "Run lifecycle, process handles, log pointers and output excerpts. What a run is allowed to do is resolved from the agent and issue rows at launch; these columns record what happened.",
  },
  // completion_contracts — upstream completion contract records; the columns below are metadata-only.

  {
    table: "completion_contracts",
    columns: [
     "company_id",
     "created_by_actor_id",
     "id",
     "issue_id",
     "supersedes_contract_id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "completion_contracts",
    columns: [
     "canonical_sha256",
     "completion_authority",
     "contract_json",
     "incomplete_criteria_policy",
     "policy_version",
     "revision",
     "risk",
     "schema_version"
    ],
    reason: "Completion contract record: policy text, versioning and content digests describing how an issue may be completed. Read by the contract engine as a record of agreed policy, never as a row-level access predicate.",
  },
  {
    table: "completion_contracts",
    columns: [
     "created_at",
     "created_by_actor_type"
    ],
    reason: "Lifecycle timestamp and actor-type label for audit display; neither is consulted by an authorization decision.",
  },
  // heartbeat_run_events — upstream run event-stream records; the columns below are metadata-only.

  {
    table: "heartbeat_run_events",
    columns: [
     "protocol_schema_version",
     "source_event_id",
     "source_instance_id",
     "source_payload_sha256",
     "source_seq"
    ],
    reason: "Append-only run event-stream bookkeeping: sequence numbers, emitting-instance provenance and payload digests. No column here is read as a security predicate.",
  },
  {
    table: "heartbeat_runs",
    columns: [
     "completion_contract_id",
     "completion_contract_sha256",
     "driver_kind",
     "driver_version",
     "native_issue_id",
     "native_phase",
     "native_phase_updated_at",
     "native_session_id",
     "next_event_seq",
     "runner_instance_id",
     "runner_profile_json",
     "runtime_mode",
     "runtime_mode_reason",
     "runtime_mode_resolved_at",
     "runtime_mode_resolver_version"
    ],
    reason: "Native-run and runtime-mode bookkeeping added upstream: driver metadata, native session pointers and runtime-mode resolution state. Same claim as the lifecycle entry above — what a run may do is resolved from the agent and issue rows at launch; these columns record what happened.",
  },
  // issue_question_response_deliveries — upstream question-response delivery records; the columns below are metadata-only.

  {
    table: "issue_question_response_deliveries",
    columns: [
     "company_id",
     "correlation_id",
     "id",
     "interaction_id",
     "issue_id",
     "source_run_id",
     "target_run_id",
     "target_turn_id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "issue_question_response_deliveries",
    columns: [
     "acknowledged_at",
     "attempt_count",
     "created_at",
     "delivery_mode",
     "error_count",
     "last_attempt_at",
     "last_error_code",
     "payload_sha256",
     "status",
     "updated_at"
    ],
    reason: "At-least-once delivery bookkeeping: attempt counters, timestamps, delivery mode and payload digests. No column here is read as a security predicate.",
  },
  {
    table: "issues",
    columns: ["last_status_decision_id"],
    reason: "FK to the status_decisions row that last transitioned the issue; the decision row is itself a record, not a grant.",
  },
  {
    table: "issues",
    columns: ["status_version"],
    reason: "Optimistic-concurrency counter for status transitions; it orders writes and never gates access.",
  },
  // native_run_finalizations — upstream native run finalization records; the columns below are metadata-only.

  {
    table: "native_run_finalizations",
    columns: [
     "assessment_id",
     "company_id",
     "decision_id",
     "issue_id",
     "lease_owner",
     "result_id",
     "run_id",
     "attempt"
    ],
    reason: "Identifier, foreign-key or lease-ownership column; it points at another row or claims bookkeeping work and carries no authorization decision of its own.",
  },
  {
    table: "native_run_finalizations",
    columns: [
     "created_at",
     "lease_expires_at",
     "next_attempt_at",
     "updated_at"
    ],
    reason: "Lifecycle and retry-lease timestamps for bookkeeping; never consulted by an authorization decision.",
  },
  {
    table: "native_run_finalizations",
    columns: [
     "failure_code",
     "failure_detail",
     "phase"
    ],
    reason: "Finalization outcome details for diagnostics; not consulted by any authorization decision.",
  },
  // native_run_results — upstream native run result records; the columns below are metadata-only.

  {
    table: "native_run_results",
    columns: [
     "caller_result_id",
     "company_id",
     "completion_contract_id",
     "id",
     "issue_id",
     "run_id",
     "turn_id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "native_run_results",
    columns: ["caller_dedupe_key"],
    reason: "Server-scoped dedupe key for at-least-once result ingestion; matching is ingestion bookkeeping, not an access decision.",
  },
  {
    table: "native_run_results",
    columns: [
     "canonical_sha256",
     "rejection_code",
     "result_json",
     "schema_status",
     "server_fingerprint"
    ],
    reason: "Recorded run results and content digests — evidence of an outcome already produced, not an input to an access decision.",
  },
  {
    table: "native_run_results",
    columns: ["created_at"],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // status_decision_effects — upstream decision-effect delivery records; the columns below are metadata-only.

  {
    table: "status_decision_effects",
    columns: [
     "company_id",
     "decision_id",
     "id",
     "issue_id",
     "target_id",
     "target_type"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "status_decision_effects",
    columns: [
     "attempt_count",
     "created_at",
     "delivered_at",
     "delivery_state",
     "effect_kind",
     "idempotency_key",
     "last_error",
     "next_attempt_at",
     "ordinal",
     "payload",
     "updated_at"
    ],
    reason: "Delivery bookkeeping for an effect that was already decided: idempotency keys, payload snapshots and retry state. No column here is read as a security predicate.",
  },
  // status_decisions — upstream recorded status-transition decisions; the columns below are metadata-only.

  {
    table: "status_decisions",
    columns: [
     "assessment_id",
     "company_id",
     "id",
     "issue_id",
     "run_id",
     "supersedes_decision_id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "status_decisions",
    columns: [
     "application_state",
     "decision_digest",
     "decision_json",
     "decision_version",
     "from_status",
     "policy_version",
     "reason_code",
     "to_status"
    ],
    reason: "Recorded status-transition decisions — evidence of a decision already made, not an input to one.",
  },
  {
    table: "status_decisions",
    columns: [
     "applied_at",
     "created_at"
    ],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // work_assessments — upstream work assessment records; the columns below are metadata-only.

  {
    table: "work_assessments",
    columns: [
     "company_id",
     "contract_id",
     "id",
     "issue_id",
     "prior_decision_id",
     "result_id",
     "run_id",
     "supersedes_assessment_id",
     "trigger_actor_company_id",
     "turn_id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "work_assessments",
    columns: [
     "assessment_json",
     "input_digest",
     "policy_version",
     "prior_issue_status",
     "prior_status_version",
     "trigger_capability",
     "trigger_kind",
     "trigger_ref"
    ],
    reason: "Recorded work assessments — policy-versioned evidence about completed work. Evaluated by the decision engine as a record of analysis, not read as a row-level access predicate.",
  },
  {
    table: "work_assessments",
    columns: ["created_at"],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  {
    table: "inbox_dismissals",
    columns: [
      "company_id", "created_at", "dismissed_at", "id", "item_key", "updated_at", "user_id"
    ],
    reason: "Per-user inbox dismissal state. Presentation only.",
  },
  {
    table: "instance_settings",
    columns: ["created_at", "default_environment_id", "id", "singleton_key", "updated_at"],
    reason: "Singleton settings row. Every write to a singleton is unqualified by construction, so the rule has no flatten shape to catch here and would be pure false-positive noise.",
  },
  {
    table: "instance_user_roles",
    columns: ["created_at", "id", "updated_at", "user_id"],
    reason: "Instance-level role assignment. The one column that carries the grant, role, is registered.",
  },
  {
    table: "invites",
    columns: [
      "accepted_at", "company_id", "created_at", "defaults_payload", "id", "invite_type",
      "invited_by_user_id", "updated_at"
    ],
    reason: "Invite type, defaults payload and authorship. The four columns that gate redemption — revoked_at, expires_at, allowed_join_types, token_hash — are registered.",
  },
  {
    table: "issue_approvals",
    columns: [
      "approval_id", "company_id", "created_at", "issue_id", "linked_by_agent_id",
      "linked_by_user_id"
    ],
    reason: "Join row linking an issue to an approval record. The decision lives on approvals.",
  },
  {
    table: "issue_attachments",
    columns: [
      "asset_id", "company_id", "created_at", "id", "issue_comment_id", "issue_id",
      "updated_at"
    ],
    reason: "Join row linking an issue or comment to an uploaded asset. Access is authorized by the owning company and route.",
  },
  {
    table: "issue_comments",
    columns: [
      "author_agent_id", "author_type", "author_user_id", "body", "company_id",
      "created_at", "created_by_run_id", "deleted_at", "deleted_by_agent_id",
      "deleted_by_run_id", "deleted_by_type", "deleted_by_user_id",
      "derived_author_agent_id", "derived_author_source", "derived_created_by_run_id", "id",
      "issue_id", "metadata", "presentation", "updated_at"
    ],
    reason: "Comment bodies, authorship and deletion markers. The column that gates how a body reaches higher-trust agent context, source_trust, is registered.",
  },
  {
    table: "issue_documents",
    columns: ["company_id", "created_at", "document_id", "id", "issue_id", "key", "updated_at"],
    reason: "Join row linking an issue to a document under a key. The trust marker lives on documents.source_trust, which is registered.",
  },
  {
    table: "issue_execution_decisions",
    columns: [
      "actor_agent_id", "actor_user_id", "body", "company_id", "created_at",
      "created_by_run_id", "id", "issue_id", "outcome", "stage_id", "stage_type",
      "updated_at"
    ],
    reason: "Recorded stage decisions on an issue. Evidence of a decision, not an input to one; the transition graph is gated by pipelines.enforce_transitions, which is registered.",
  },
  {
    table: "issue_inbox_archives",
    columns: [
      "archived_at", "company_id", "created_at", "id", "issue_id", "updated_at", "user_id"
    ],
    reason: "Per-user archive state for an issue. Presentation only.",
  },
  {
    table: "issue_labels",
    columns: ["company_id", "created_at", "issue_id", "label_id"],
    reason: "Join row between an issue and a label. No access decision reads it.",
  },
  {
    table: "issue_plan_decompositions",
    columns: [
      "accepted_interaction_id", "accepted_plan_revision_id", "child_issue_ids",
      "company_id", "completed_at", "created_at", "id", "owner_agent_id", "owner_run_id",
      "owner_user_id", "request_fingerprint", "requested_child_count", "requested_children",
      "source_issue_id", "status", "updated_at"
    ],
    reason: "Bookkeeping for a plan-to-children expansion, including the accepted revision and the resulting child ids. Records what was accepted rather than gating it.",
  },
  {
    table: "issue_read_states",
    columns: [
      "company_id", "created_at", "id", "issue_id", "last_read_at", "updated_at", "user_id"
    ],
    reason: "Per-user read markers. Presentation only.",
  },
  {
    table: "issue_recovery_actions",
    columns: [
      "attempt_count", "cause", "company_id", "created_at", "evidence", "fingerprint", "id",
      "kind", "last_attempt_at", "max_attempts", "next_action", "outcome", "owner_agent_id",
      "owner_type", "owner_user_id", "previous_owner_agent_id", "recovery_issue_id",
      "resolution_note", "resolved_at", "return_owner_agent_id", "source_issue_id",
      "status", "timeout_at", "updated_at"
    ],
    reason: "Recovery attempt bookkeeping — cause, evidence, ownership handoff and attempt counters. Availability machinery; no column widens what a recovered run may reach.",
  },
  {
    table: "issue_reference_mentions",
    columns: [
      "company_id", "created_at", "document_key", "id", "matched_text", "source_issue_id",
      "source_kind", "source_record_id", "target_issue_id", "updated_at"
    ],
    reason: "Detected cross-references between issues in text. Display enrichment only.",
  },
  {
    table: "issue_relations",
    columns: [
      "company_id", "created_at", "created_by_agent_id", "created_by_user_id", "id",
      "issue_id", "related_issue_id", "type", "updated_at"
    ],
    reason: "Typed links between issues. Graph structure with no access decision attached.",
  },
  {
    table: "issue_thread_interactions",
    columns: [
      "company_id", "created_at", "created_by_agent_id", "created_by_user_id", "id",
      "idempotency_key", "issue_id", "kind", "payload", "resolved_at",
      "resolved_by_agent_id", "resolved_by_user_id", "result", "source_comment_id",
      "source_run_id", "status", "summary", "title", "updated_at"
    ],
    reason: "Interaction prompts, payloads and resolution state. The authority to act on a resolved interaction comes from the resolving principal, not from these columns.",
  },
  {
    table: "issue_tree_hold_members",
    columns: [
      "active_run_id", "active_run_status", "assignee_agent_id", "assignee_user_id",
      "company_id", "created_at", "depth", "hold_id", "id", "issue_id", "issue_identifier",
      "issue_status", "issue_title", "parent_issue_id", "skip_reason", "skipped"
    ],
    reason: "Denormalised snapshot of the issues covered by a hold. Display and progress reporting; the hold itself is the control.",
  },
  {
    table: "issue_tree_holds",
    columns: [
      "company_id", "created_at", "created_by_actor_type", "created_by_agent_id",
      "created_by_run_id", "created_by_user_id", "id", "mode", "reason", "release_metadata",
      "release_reason", "released_at", "released_by_actor_type", "released_by_agent_id",
      "released_by_run_id", "released_by_user_id", "root_issue_id", "status", "updated_at"
    ],
    reason: "Hold mode, status, authorship and release bookkeeping. The one column that could fail open, release_policy, is rejected individually above because NULL normalises to the strictest value.",
  },
  {
    table: "issue_watchdogs",
    columns: [
      "company_id", "created_at", "created_by_agent_id", "created_by_run_id",
      "created_by_user_id", "id", "instructions", "issue_id", "last_completed_at",
      "last_observed_fingerprint", "last_reviewed_fingerprint", "last_triggered_at",
      "status", "trigger_count", "updated_at", "updated_by_agent_id", "updated_by_run_id",
      "updated_by_user_id", "watchdog_agent_id", "watchdog_issue_id"
    ],
    reason: "Watchdog instructions, fingerprints and trigger counters. Schedules an observing agent; it does not widen what that agent may reach.",
  },
  {
    table: "issue_work_products",
    columns: [
      "company_id", "created_at", "created_by_run_id", "execution_workspace_id",
      "external_id", "health_status", "id", "is_primary", "issue_id", "metadata",
      "project_id", "provider", "review_state", "runtime_service_id", "status", "summary",
      "title", "type", "updated_at", "url"
    ],
    reason: "Work-product metadata — type, provider, health and review state. The column that gates how a quarantined preview is rendered, source_trust, is registered.",
  },
  {
    table: "issues",
    columns: [
      "assignee_agent_id", "assignee_user_id", "billing_code", "cancelled_at",
      "checkout_run_id", "company_id", "completed_at", "created_at", "created_by_agent_id",
      "created_by_user_id", "description", "execution_agent_name_key",
      "execution_locked_at", "execution_run_id", "execution_state",
      "execution_workspace_id", "goal_id", "hidden_at", "id", "identifier", "issue_number",
      "monitor_attempt_count", "monitor_last_triggered_at", "monitor_next_check_at",
      "monitor_notes", "monitor_scheduled_by", "monitor_wake_requested_at",
      "origin_fingerprint", "origin_id", "origin_kind", "origin_run_id", "parent_id",
      "priority", "project_id", "project_workspace_id", "request_depth",
      "responsible_user_id", "started_at", "status", "title", "updated_at", "work_mode"
    ],
    reason: "Issue title, body, status, assignment and scheduling. The four columns that carry execution authority — execution_policy, assignee_adapter_overrides, source_trust and the workspace preference — are registered.",
  },
  {
    table: "join_requests",
    columns: [
      "adapter_type", "agent_defaults_payload", "agent_name", "approved_by_user_id",
      "capabilities", "company_id", "created_agent_id", "created_at", "id", "invite_id",
      "rejected_at", "rejected_by_user_id", "request_email_snapshot", "request_ip",
      "request_type", "requesting_user_id", "updated_at"
    ],
    reason: "Request identity, snapshots and rejection bookkeeping. The columns that gate approval and key claim — status, claim_secret_expires_at, claim_secret_hash, claim_secret_consumed_at — are registered.",
  },
  {
    table: "labels",
    columns: ["color", "company_id", "created_at", "id", "name", "updated_at"],
    reason: "Label naming and colour. Presentation only.",
  },
  {
    table: "pipeline_automation_executions",
    columns: [
      "automation_id", "case_id", "company_id", "created_at", "error", "execution_issue_id",
      "generation", "id", "retry_of_execution_id", "routine_id", "status",
      "triggering_event_id", "updated_at"
    ],
    reason: "Bookkeeping for an automation run against a case. Records generation, retries and the resulting issue; the transition gate is pipelines.enforce_transitions, which is registered.",
  },
  {
    table: "pipeline_case_blockers",
    columns: ["blocked_by_case_id", "case_id", "company_id", "created_at", "id", "updated_at"],
    reason: "Join row expressing one case blocking another. Workflow structure only.",
  },
  {
    table: "pipeline_case_documents",
    columns: ["case_id", "company_id", "created_at", "document_id", "id", "key", "updated_at"],
    reason: "Join row linking a case to a document under a key. The trust marker lives on documents.source_trust.",
  },
  {
    table: "pipeline_case_events",
    columns: [
      "actor_agent_id", "actor_type", "actor_user_id", "case_id", "company_id",
      "created_at", "from_stage_id", "id", "payload", "run_id", "to_stage_id", "type",
      "updated_at"
    ],
    reason: "Append-only case event stream with actor attribution. Evidence of transitions already made.",
  },
  {
    table: "pipeline_case_issue_links",
    columns: [
      "automation_attempt_id", "case_id", "company_id", "created_at", "created_by_run_id",
      "id", "issue_id", "retired_at", "retired_by_attempt_id", "retired_reason", "role",
      "updated_at"
    ],
    reason: "Join rows between cases and issues, with retirement bookkeeping. Workflow structure only.",
  },
  {
    table: "pipeline_cases",
    columns: [
      "automation_attempt_id", "case_key", "child_count", "company_id", "created_at",
      "created_by_agent_id", "created_by_user_id", "fields", "hidden_from_board_at", "id",
      "lease_agent_id", "lease_owner_type", "lease_user_id", "origin_run_id",
      "parent_case_id", "parent_case_version", "pending_suggestion", "pipeline_id",
      "request_key", "retired_at", "retired_by_attempt_id", "retired_reason", "stage_id",
      "summary", "terminal_at", "terminal_child_count", "terminal_kind", "title",
      "updated_at", "version", "workspace_ref"
    ],
    reason: "Case fields, staging, hierarchy and retirement bookkeeping. The two columns that carry the work-claim lease — lease_token and lease_expires_at — are registered.",
  },
  {
    table: "pipeline_documents",
    columns: [
      "company_id", "created_at", "document_id", "id", "key", "pipeline_id", "updated_at"
    ],
    reason: "Join row linking a pipeline to a document under a key.",
  },
  {
    table: "pipeline_stages",
    columns: [
      "config", "created_at", "id", "key", "kind", "name", "pipeline_id", "position",
      "updated_at"
    ],
    reason: "Stage naming, ordering and per-stage config. Which stages exist is structure; whether they can be skipped is pipelines.enforce_transitions, which is registered.",
  },
  {
    table: "pipeline_transitions",
    columns: [
      "created_at", "from_stage_id", "id", "label", "pipeline_id", "to_stage_id",
      "updated_at"
    ],
    reason: "Allowed stage-to-stage edges. The edges are the graph, and the column that decides whether the graph is enforced at all, pipelines.enforce_transitions, is registered.",
  },
  {
    table: "pipelines",
    columns: [
      "archived_at", "company_id", "created_at", "created_by_agent_id",
      "created_by_user_id", "description", "id", "key", "name", "project_id", "updated_at"
    ],
    reason: "Pipeline naming, ownership and archival. The one integrity column, enforce_transitions, is registered.",
  },
  {
    table: "plugin_company_settings",
    columns: [
      "company_id", "created_at", "id", "last_error", "plugin_id", "settings_json",
      "updated_at"
    ],
    reason: "Per-company plugin settings payload and last error. The single opt-out gate, enabled, is registered.",
  },
  {
    table: "plugin_config",
    columns: ["created_at", "id", "last_error", "plugin_id", "updated_at"],
    reason: "Per-plugin last-error and timestamps. The column carrying secret-ref bindings and per-company policy, config_json, is registered.",
  },
  {
    table: "plugin_config_egress_allowlist",
    columns: ["company_id", "config_key", "created_at", "id", "plugin_id", "updated_at"],
    reason: "Row identity, tenant/config-key addressing, and timestamps for the config-key egress allowlist. The enforcement switch and destination list, egress_allowlist_enforced and allowed_egress, are registered.",
  },
  {
    table: "plugin_config_egress_would_deny_observations",
    columns: ["count", "first_seen", "id", "last_seen", "origin", "plugin_id"],
    reason: "Counters recording config-key egress destinations that would have been denied in log-only mode. Diagnostic evidence for the enforcement switch, never consulted by it.",
  },
  {
    table: "plugin_database_namespaces",
    columns: [
      "created_at", "id", "namespace_mode", "namespace_name", "plugin_id", "plugin_key",
      "status", "updated_at"
    ],
    reason: "Per-plugin database namespace allocation. The namespace bounds what a plugin's own migrations may touch, but it is assigned by the host from the plugin key rather than read back as a permission; the capability gate is plugins.manifest_json, which is registered.",
  },
  {
    table: "plugin_entities",
    columns: [
      "company_id", "created_at", "data", "entity_type", "external_id", "id", "plugin_id",
      "scope_id", "scope_kind", "status", "title", "updated_at"
    ],
    reason: "Plugin-owned entity rows scoped by company. Data the plugin stores; the reach that produced it is gated by plugins.manifest_json and plugin_company_settings.enabled, both registered.",
  },
  {
    table: "plugin_job_runs",
    columns: [
      "company_id", "created_at", "duration_ms", "error", "finished_at", "id", "job_id",
      "logs", "plugin_id", "started_at", "status", "trigger"
    ],
    reason: "Per-execution job run telemetry — timing, status and logs. Records what ran.",
  },
  {
    table: "plugin_jobs",
    columns: [
      "created_at", "id", "job_key", "last_run_at", "next_run_at", "plugin_id", "schedule",
      "status", "updated_at"
    ],
    reason: "Registered plugin job schedules and last/next run markers. Scheduling only; what a job may reach is the manifest capability set, which is registered.",
  },
  {
    table: "plugin_logs",
    columns: ["company_id", "created_at", "id", "level", "message", "meta", "plugin_id"],
    reason: "Plugin log lines. Diagnostics only.",
  },
  {
    table: "plugin_managed_resources",
    columns: [
      "company_id", "created_at", "defaults_json", "id", "plugin_id", "plugin_key",
      "resource_id", "resource_key", "resource_kind", "updated_at"
    ],
    reason: "Host resources a plugin declared and the host provisioned. Declaration is bounded by the manifest capabilities, which are registered.",
  },
  {
    table: "plugin_migrations",
    columns: [
      "applied_at", "checksum", "error_message", "id", "migration_key", "namespace_name",
      "plugin_id", "plugin_key", "plugin_version", "started_at", "status"
    ],
    reason: "Applied-migration ledger for a plugin's own namespace, with checksums. Records what ran inside an already-bounded namespace.",
  },
  {
    table: "plugin_state",
    columns: [
      "id", "namespace", "plugin_id", "scope_id", "scope_kind", "state_key", "updated_at",
      "value_json"
    ],
    reason: "Plugin key/value state scoped by kind and id. Data storage; the reach that wrote it is gated by the manifest, which is registered.",
  },
  {
    table: "plugin_webhook_deliveries",
    columns: [
      "company_id", "created_at", "duration_ms", "error", "external_id", "finished_at",
      "headers", "id", "payload", "plugin_id", "started_at", "status", "webhook_key"
    ],
    reason: "Inbound webhook delivery records — headers, payload, timing and status. Evidence of a delivery already authorized by the plugin's own gate.",
  },
  {
    table: "plugins",
    columns: [
      "api_version", "categories", "id", "install_order", "installed_at", "last_error",
      "package_name", "package_path", "plugin_key", "updated_at", "version"
    ],
    reason: "Plugin packaging, versioning and install bookkeeping. The two trust columns — status and manifest_json — are registered.",
  },
  {
    table: "principal_permission_grants",
    columns: [
      "company_id", "created_at", "granted_by_user_id", "id", "principal_id",
      "principal_type", "updated_at"
    ],
    reason: "Principal identity and grant authorship. The two columns that carry the grant itself — permission_key and scope — are registered.",
  },
  {
    table: "project_goals",
    columns: ["company_id", "created_at", "goal_id", "project_id", "updated_at"],
    reason: "Join row between a project and a goal.",
  },
  {
    table: "project_memberships",
    columns: [
      "company_id", "created_at", "id", "project_id", "starred_at", "state", "updated_at",
      "user_id"
    ],
    reason: "Per-user project membership and starring. Company-level authorization is company_memberships, whose status and membership_role are registered.",
  },
  {
    table: "project_workspaces",
    columns: [
      "company_id", "created_at", "cwd", "default_ref", "id", "is_primary", "metadata",
      "name", "project_id", "remote_provider", "remote_workspace_ref", "repo_ref",
      "repo_url", "shared_workspace_key", "source_type", "updated_at"
    ],
    reason: "Workspace naming, repo pointers and reuse keys. The two columns whose values are executed by the host shell — setup_command and cleanup_command — are registered.",
  },
  {
    table: "projects",
    columns: [
      "archived_at", "color", "company_id", "created_at", "description", "goal_id", "icon",
      "id", "lead_agent_id", "name", "pause_reason", "paused_at", "status", "target_date",
      "updated_at"
    ],
    reason: "Project naming, archival, pause bookkeeping and environment reference. The one column that resolves workspace isolation, execution_workspace_policy, is registered.",
  },
  {
    table: "routine_documents",
    columns: [
      "company_id", "created_at", "document_id", "id", "key", "routine_id", "updated_at"
    ],
    reason: "Join row linking a routine to a document under a key.",
  },
  {
    table: "routine_revisions",
    columns: [
      "change_summary", "company_id", "created_at", "created_by_agent_id",
      "created_by_run_id", "created_by_user_id", "description", "id", "responsible_user_id",
      "restored_from_revision_id", "revision_number", "routine_id", "snapshot", "title"
    ],
    reason: "Immutable snapshots of a routine definition. The live routine row is what dispatch reads.",
  },
  {
    table: "routine_runs",
    columns: [
      "coalesced_into_run_id", "company_id", "completed_at", "created_at",
      "dispatch_fingerprint", "failure_reason", "id", "idempotency_key", "linked_issue_id",
      "responsible_user_id", "routine_id", "routine_revision_id", "source", "status",
      "trigger_id", "trigger_payload", "triggered_at", "updated_at"
    ],
    reason: "Per-dispatch run bookkeeping — trigger payload, coalescing and outcome. Records what ran.",
  },
  {
    table: "routine_triggers",
    columns: [
      "company_id", "created_at", "created_by_agent_id", "created_by_user_id",
      "cron_expression", "id", "kind", "label", "last_fired_at", "last_result",
      "last_rotated_at", "next_run_at", "routine_id", "secret_id", "timezone", "updated_at",
      "updated_by_agent_id", "updated_by_user_id"
    ],
    reason: "Trigger naming, scheduling and rotation bookkeeping. The four columns that gate inbound webhook authentication — enabled, signing_mode, replay_window_sec, public_id — are registered.",
  },
  {
    table: "routines",
    columns: [
      "assignee_agent_id", "company_id", "created_at", "created_by_agent_id",
      "created_by_user_id", "description", "goal_id", "id", "last_enqueued_at",
      "last_triggered_at", "latest_revision_id", "latest_revision_number", "origin_id",
      "origin_kind", "parent_issue_id", "priority", "project_id", "responsible_user_id",
      "title", "updated_at", "updated_by_agent_id", "updated_by_user_id", "variables"
    ],
    reason: "Routine definition, ownership and scheduling metadata. The two columns that gate dispatch and injected environment — status and env — are registered.",
  },
  {
    table: "secret_access_events",
    columns: [
      "actor_id", "actor_type", "company_id", "config_path", "consumer_id", "consumer_type",
      "created_at", "credential_owner_user_id", "credential_subject_id",
      "credential_subject_type", "error_code", "heartbeat_run_id", "id", "issue_id",
      "outcome", "plugin_id", "provider", "responsible_user_id", "secret_id",
      "secret_scope", "user_secret_definition_id", "version"
    ],
    reason: "Append-only audit of secret resolution attempts and their outcomes. Evidence; the gates it records are on company_secrets and company_secret_versions, which are registered.",
  },
  {
    table: "session",
    columns: ["created_at", "id", "ip_address", "updated_at", "user_agent", "user_id"],
    reason: "Session identity, address and user-agent recorded by better-auth. The two columns that bound a session — expires_at and token — are registered on library-behaviour grounds.",
  },
  {
    table: "usage_limit_parks",
    columns: [
      "created_at", "id", "parked_until", "raw_limit_text", "reason", "singleton_key",
      "source_run_id", "updated_at"
    ],
    reason: "Singleton parking record for provider usage limits. Availability backoff; parking never widens what a resumed run may reach.",
  },
  {
    table: "instance_admission_holds",
    columns: [
      "created_at", "hold_until", "id", "reason", "set_by_actor_id", "set_by_actor_type", "singleton_key",
      "updated_at"
    ],
    reason: "Singleton operator admission hold (installer drain). Admission-only delay; a hold only defers when queued runs start and never widens what any run may reach.",
  },
  {
    table: "user",
    columns: ["created_at", "email", "id", "image", "name", "updated_at"],
    reason: "User identity and display fields owned by better-auth. Authorization is instance_user_roles.role and company_memberships, both registered.",
  },
  {
    table: "user_secret_declarations",
    columns: [
      "company_id", "config_path", "created_at", "env_key", "id", "label", "target_id",
      "target_type", "updated_at", "user_secret_definition_id", "version_selector"
    ],
    reason: "Declared per-user secret slots — key, label, target and version selector. The reachability gate is the existence of the declaration plus the adapter-config binding, not any column here.",
  },
  {
    table: "user_secret_definitions",
    columns: [
      "company_id", "created_at", "created_by_agent_id", "created_by_user_id", "deleted_at",
      "description", "id", "key", "managed_mode", "name", "provider", "provider_config_id",
      "provider_metadata", "status", "updated_at", "updated_by_agent_id",
      "updated_by_user_id", "usage_guidance"
    ],
    reason: "Definition naming, provider routing and authorship for a user-scoped secret. Resolution is gated by company_secrets.status and company_secret_versions.status, both registered.",
  },
  {
    table: "user_sidebar_preferences",
    columns: ["company_order", "created_at", "id", "updated_at", "user_id"],
    reason: "Per-user company ordering. Presentation only.",
  },
  {
    table: "verification",
    columns: ["created_at", "id", "identifier", "updated_at"],
    reason: "better-auth verification artefacts for email verification and password reset. The two columns that bound one — expires_at and value — are registered on library-behaviour grounds.",
  },
  {
    table: "workspace_operations",
    columns: [
      "command", "company_id", "created_at", "cwd", "execution_workspace_id", "exit_code",
      "finished_at", "heartbeat_run_id", "id", "issue_id", "log_bytes", "log_compressed",
      "log_ref", "log_sha256", "log_store", "metadata", "phase", "started_at", "status",
      "stderr_excerpt", "stdout_excerpt", "updated_at"
    ],
    reason: "Append-only record of workspace commands the host already ran, with captured output. The command text here is history; the columns the host reads to decide what to run are project_workspaces.setup_command and cleanup_command, which are registered.",
  },
  {
    table: "workspace_runtime_services",
    columns: [
      "command", "company_id", "created_at", "cwd", "execution_workspace_id",
      "health_status", "id", "issue_id", "last_used_at", "lifecycle", "owner_agent_id",
      "port", "project_id", "project_workspace_id", "provider", "provider_ref", "reuse_key",
      "scope_id", "scope_type", "service_name", "started_at", "started_by_run_id", "status",
      "stop_policy", "stopped_at", "updated_at", "url"
    ],
    reason: "Long-running dev-service bookkeeping — ports, health, lifecycle and provider handles. The command is supplied per start request rather than re-read from this row to launch a new process.",
  },

  // --- sync/upstream-v2026.824.1: columns introduced by upstream 707->824 (classified during the 824.1 superset re-land) ---
  // activity_log — fork activity log (new upstream columns); the columns below are metadata-only.

  {
    table: "activity_log",
    columns: ["responsible_user_id"],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  // adapter_auth_sessions — upstream adapter auth session/promotion records; the columns below are metadata-only.

  {
    table: "adapter_auth_sessions",
    columns: [
     "company_id",
     "environment_id",
     "id",
     "provider_lease_id",
     "started_by_user_id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "adapter_auth_sessions",
    columns: ["status"],
    reason: "Lifecycle status used for workflow bookkeeping and display; not consulted by any authorization decision.",
  },
  {
    table: "adapter_auth_sessions",
    columns: [
     "adapter_type",
     "failure_reason"
    ],
    reason: "Metadata column with no authorization semantics; the enforcing gates for this subsystem are registered as posture columns separately.",
  },
  {
    table: "adapter_auth_sessions",
    columns: [
     "created_at",
     "expires_at",
     "finished_at",
     "promotion_expires_at",
     "updated_at"
    ],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  {
    table: "adapter_auth_sessions",
    columns: ["bound_at"],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  {
    table: "adapter_auth_sessions",
    columns: ["public_session_id"],
    reason: "Public, unguessable session identifier handed to the login client for polling. It identifies the session but grants nothing: completion and binding require the separately verified device flow at the API layer.",
  },
  // built_in_managed_resources — upstream built-in managed resource catalog; the columns below are metadata-only.

  {
    table: "built_in_managed_resources",
    columns: ["bundle_key"],
    reason: "Bundle natural key (catalog identity), not a credential.",
  },
  {
    table: "built_in_managed_resources",
    columns: ["resource_key"],
    reason: "Resource natural key within a bundle, not a credential.",
  },
  {
    table: "built_in_managed_resources",
    columns: [
     "company_id",
     "id",
     "resource_id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "built_in_managed_resources",
    columns: [
     "defaults_json",
     "resource_kind"
    ],
    reason: "Metadata column with no authorization semantics; the enforcing gates for this subsystem are registered as posture columns separately.",
  },
  {
    table: "built_in_managed_resources",
    columns: [
     "stock_hash",
     "stock_version"
    ],
    reason: "Numeric bookkeeping (counts, durations, sizes, versions); it carries no authorization semantics.",
  },
  {
    table: "built_in_managed_resources",
    columns: [
     "created_at",
     "updated_at"
    ],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // case_attachments — upstream case attachment links; the columns below are metadata-only.

  {
    table: "case_attachments",
    columns: [
     "asset_id",
     "case_id",
     "company_id",
     "id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "case_attachments",
    columns: [
     "created_at",
     "updated_at"
    ],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // case_documents — upstream case-document links; the columns below are metadata-only.

  {
    table: "case_documents",
    columns: ["key"],
    reason: "Natural/uniqueness key column, not a credential.",
  },
  {
    table: "case_documents",
    columns: [
     "case_id",
     "company_id",
     "document_id",
     "id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "case_documents",
    columns: [
     "created_at",
     "updated_at"
    ],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // case_events — upstream Cases v1 event log; the columns below are metadata-only.

  {
    table: "case_events",
    columns: [
     "actor_agent_id",
     "actor_user_id",
     "case_id",
     "company_id",
     "id",
     "run_id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "case_events",
    columns: [
     "actor_type",
     "kind"
    ],
    reason: "Metadata column with no authorization semantics; the enforcing gates for this subsystem are registered as posture columns separately.",
  },
  {
    table: "case_events",
    columns: ["payload"],
    reason: "Payload or audit snapshot content; authorization is enforced by the service layer before this content is written.",
  },
  {
    table: "case_events",
    columns: [
     "created_at",
     "updated_at"
    ],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // case_issue_links — upstream case-issue links; the columns below are metadata-only.

  {
    table: "case_issue_links",
    columns: ["role"],
    reason: "Role label on a link row for display; authorization is enforced by membership tables.",
  },
  {
    table: "case_issue_links",
    columns: [
     "case_id",
     "company_id",
     "created_by_run_id",
     "id",
     "issue_id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "case_issue_links",
    columns: [
     "created_at",
     "updated_at"
    ],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // case_labels — upstream case label links; the columns below are metadata-only.

  {
    table: "case_labels",
    columns: [
     "case_id",
     "company_id",
     "id",
     "label_id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "case_labels",
    columns: [
     "created_at",
     "updated_at"
    ],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // cases — upstream Cases v1 case rows; the columns below are metadata-only.

  {
    table: "cases",
    columns: ["key"],
    reason: "Natural/uniqueness key column, not a credential.",
  },
  {
    table: "cases",
    columns: [
     "summary",
     "title"
    ],
    reason: "Display text rendered in the UI; it carries no authorization semantics.",
  },
  {
    table: "cases",
    columns: [
     "company_id",
     "created_by_agent_id",
     "created_by_user_id",
     "id",
     "parent_case_id",
     "project_id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "cases",
    columns: ["status"],
    reason: "Lifecycle status used for workflow bookkeeping and display; not consulted by any authorization decision.",
  },
  {
    table: "cases",
    columns: [
     "case_number",
     "case_type",
     "fields",
     "identifier"
    ],
    reason: "Metadata column with no authorization semantics; the enforcing gates for this subsystem are registered as posture columns separately.",
  },
  {
    table: "cases",
    columns: [
     "completed_at",
     "created_at",
     "updated_at"
    ],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // company_onboarding_seeds — upstream company onboarding seed spec; the columns below are metadata-only.

  {
    table: "company_onboarding_seeds",
    columns: ["agent_role"],
    reason: "Seed profile role label; not a runtime authorization decision.",
  },
  {
    table: "company_onboarding_seeds",
    columns: [
     "agent_id",
     "company_id",
     "goal_id",
     "id",
     "issue_id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "company_onboarding_seeds",
    columns: [
     "agent_name",
     "first_task_title",
     "mission"
    ],
    reason: "Metadata column with no authorization semantics; the enforcing gates for this subsystem are registered as posture columns separately.",
  },
  {
    table: "company_onboarding_seeds",
    columns: ["revision"],
    reason: "Numeric bookkeeping (counts, durations, sizes, versions); it carries no authorization semantics.",
  },
  {
    table: "company_onboarding_seeds",
    columns: ["first_task_details"],
    reason: "Payload or audit snapshot content; authorization is enforced by the service layer before this content is written.",
  },
  {
    table: "company_onboarding_seeds",
    columns: [
     "applied_at",
     "created_at",
     "updated_at"
    ],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // company_secret_bindings — fork secret binding rows (new fork columns); the columns below are metadata-only.

  {
    table: "company_secret_bindings",
    columns: ["projection_allowlist_key"],
    reason: "Names which config projection allowlist entry a binding mirrors; the allowlist itself lives in plugin config.",
  },
  {
    table: "company_secret_bindings",
    columns: ["projection_class"],
    reason: "Metadata column with no authorization semantics; the enforcing gates for this subsystem are registered as posture columns separately.",
  },
  // company_secret_proposals — fork+upstream secret-proposal workflow records; the columns below are metadata-only.

  {
    table: "company_secret_proposals",
    columns: ["created_secret_id"],
    reason: "FK to the company_secrets row created from an approved proposal; the secret row carries the authorization.",
  },
  {
    table: "company_secret_proposals",
    columns: ["secret_id"],
    reason: "FK to the company_secrets row; the secret row carries the authorization.",
  },
  {
    table: "company_secret_proposals",
    columns: ["secret_proposal_id"],
    reason: "FK within the proposals subsystem.",
  },
  {
    table: "company_secret_proposals",
    columns: ["interaction_id"],
    reason: "FK to the interaction that surfaced the proposal; the proposal row's own gates carry the authorization.",
  },
  {
    table: "company_secret_proposals",
    columns: ["proposed_key"],
    reason: "Proposed secret key name (label), not credential material.",
  },
  {
    table: "company_secret_proposals",
    columns: ["binding_target_policy_snapshot"],
    reason: "Snapshot of binding policy at proposal time for audit; live bindings carry the authorization.",
  },
  {
    table: "company_secret_proposals",
    columns: [
     "company_id",
     "id",
     "origin_issue_id",
     "origin_run_id",
     "proposed_by_agent_id",
     "resolved_by_user_id",
     "target_id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "company_secret_proposals",
    columns: ["status"],
    reason: "Lifecycle status used for workflow bookkeeping and display; not consulted by any authorization decision.",
  },
  {
    table: "company_secret_proposals",
    columns: [
     "applied_binding_config_path",
     "config_path",
     "justification",
     "kind",
     "projection_class",
     "proposed_description",
     "proposed_name",
     "resolution_reason",
     "target_type",
     "value_fingerprint_sha256",
     "value_length"
    ],
    reason: "Metadata column with no authorization semantics; the enforcing gates for this subsystem are registered as posture columns separately.",
  },
  {
    table: "company_secret_proposals",
    columns: [
     "proposer_ancestor_ids_snapshot",
     "target_ancestor_ids_snapshot"
    ],
    reason: "Payload or audit snapshot content; authorization is enforced by the service layer before this content is written.",
  },
  {
    table: "company_secret_proposals",
    columns: [
     "ciphertext_scrubbed_at",
     "created_at",
     "expires_at",
     "resolved_at",
     "updated_at"
    ],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // company_skill_policies — upstream company skill tool-access policies; the columns below are metadata-only.

  {
    table: "company_skill_policies",
    columns: ["company_id"],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "company_skill_policies",
    columns: [
     "revision",
     "schema_version"
    ],
    reason: "Numeric bookkeeping (counts, durations, sizes, versions); it carries no authorization semantics.",
  },
  {
    table: "company_skill_policies",
    columns: [
     "created_at",
     "updated_at"
    ],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // company_skill_test_inputs — upstream skill-studio test inputs; the columns below are metadata-only.

  {
    table: "company_skill_test_inputs",
    columns: ["name"],
    reason: "Display text rendered in the UI; it carries no authorization semantics.",
  },
  {
    table: "company_skill_test_inputs",
    columns: [
     "company_id",
     "id",
     "skill_id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "company_skill_test_inputs",
    columns: ["created_by"],
    reason: "Metadata column with no authorization semantics; the enforcing gates for this subsystem are registered as posture columns separately.",
  },
  {
    table: "company_skill_test_inputs",
    columns: ["content"],
    reason: "Payload or audit snapshot content; authorization is enforced by the service layer before this content is written.",
  },
  {
    table: "company_skill_test_inputs",
    columns: [
     "created_at",
     "deleted_at",
     "updated_at"
    ],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // company_skill_test_run_templates — upstream skill-studio test templates; the columns below are metadata-only.

  {
    table: "company_skill_test_run_templates",
    columns: [
     "description",
     "name"
    ],
    reason: "Display text rendered in the UI; it carries no authorization semantics.",
  },
  {
    table: "company_skill_test_run_templates",
    columns: [
     "company_id",
     "created_by_agent_id",
     "created_by_user_id",
     "id",
     "updated_by_agent_id",
     "updated_by_user_id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "company_skill_test_run_templates",
    columns: ["body"],
    reason: "Payload or audit snapshot content; authorization is enforced by the service layer before this content is written.",
  },
  {
    table: "company_skill_test_run_templates",
    columns: [
     "created_at",
     "deleted_at",
     "updated_at"
    ],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // company_skill_test_runs — upstream skill-studio test run records; the columns below are metadata-only.

  {
    table: "company_skill_test_runs",
    columns: ["output_document_key"],
    reason: "Object-store key of the produced document; access goes through the document ACLs.",
  },
  {
    table: "company_skill_test_runs",
    columns: [
     "agent_id",
     "company_id",
     "id",
     "input_id",
     "issue_id",
     "skill_id",
     "skill_version_id",
     "template_id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "company_skill_test_runs",
    columns: ["status"],
    reason: "Lifecycle status used for workflow bookkeeping and display; not consulted by any authorization decision.",
  },
  {
    table: "company_skill_test_runs",
    columns: [
     "harness_issue_description",
     "template_name"
    ],
    reason: "Metadata column with no authorization semantics; the enforcing gates for this subsystem are registered as posture columns separately.",
  },
  {
    table: "company_skill_test_runs",
    columns: [
     "agent_config_snapshot",
     "error",
     "input_snapshot",
     "output_snapshot",
     "rendered_template_body",
     "template_body"
    ],
    reason: "Payload or audit snapshot content; authorization is enforced by the service layer before this content is written.",
  },
  {
    table: "company_skill_test_runs",
    columns: [
     "created_at",
     "deleted_at",
     "harness_issue_deleted_at",
     "harness_issue_expires_at",
     "superseded_at",
     "updated_at"
    ],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // company_skill_versions — upstream skill version pointers; the columns below are metadata-only.

  {
    table: "company_skill_versions",
    columns: ["release_id"],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "company_skill_versions",
    columns: ["release_name"],
    reason: "Metadata column with no authorization semantics; the enforcing gates for this subsystem are registered as posture columns separately.",
  },
  {
    table: "company_skill_versions",
    columns: ["released_at"],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // company_skills — fork company skills (new upstream columns); the columns below are metadata-only.

  {
    table: "company_skills",
    columns: ["folder_id"],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  // company_transfer_runs — company import/export transfer runs; the columns below are metadata-only.

  {
    table: "company_transfer_runs",
    columns: ["idempotency_key"],
    reason: "Client-supplied idempotency discriminator, not a credential.",
  },
  {
    table: "company_transfer_runs",
    columns: ["actor_key"],
    reason: "Label of the transfer actor for audit; authority is checked from the session, not this column.",
  },
  {
    table: "company_transfer_runs",
    columns: [
     "company_id",
     "id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "company_transfer_runs",
    columns: ["status"],
    reason: "Lifecycle status used for workflow bookkeeping and display; not consulted by any authorization decision.",
  },
  {
    table: "company_transfer_runs",
    columns: [
     "completed_parts",
     "container_ref",
     "direction",
     "manifest",
     "manifest_sha256"
    ],
    reason: "Metadata column with no authorization semantics; the enforcing gates for this subsystem are registered as posture columns separately.",
  },
  {
    table: "company_transfer_runs",
    columns: [
     "blob_count",
     "chunk_count"
    ],
    reason: "Numeric bookkeeping (counts, durations, sizes, versions); it carries no authorization semantics.",
  },
  {
    table: "company_transfer_runs",
    columns: ["error"],
    reason: "Payload or audit snapshot content; authorization is enforced by the service layer before this content is written.",
  },
  {
    table: "company_transfer_runs",
    columns: [
     "created_at",
     "finished_at",
     "started_at",
     "updated_at"
    ],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // connection_grants — upstream connection grant registry; the columns below are metadata-only.

  {
    table: "connection_grants",
    columns: [
     "company_id",
     "connection_id",
     "created_by_agent_id",
     "created_by_user_id",
     "id",
     "revoked_by_agent_id",
     "revoked_by_user_id",
     "subject_user_id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "connection_grants",
    columns: ["status"],
    reason: "Lifecycle status used for workflow bookkeeping and display; not consulted by any authorization decision.",
  },
  {
    table: "connection_grants",
    columns: [
     "is_default",
     "kind",
     "provider_tenant"
    ],
    reason: "Metadata column with no authorization semantics; the enforcing gates for this subsystem are registered as posture columns separately.",
  },
  {
    table: "connection_grants",
    columns: [
     "created_at",
     "last_used_at",
     "revoked_at",
     "updated_at"
    ],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // connection_token_issuances — upstream connection token issuance audit; the columns below are metadata-only.

  {
    table: "connection_token_issuances",
    columns: ["issued_scope"],
    reason: "Audit of what was granted at issuance; enforcement happens against live connection grants.",
  },
  {
    table: "connection_token_issuances",
    columns: ["requested_scope"],
    reason: "Audit of what was requested during issuance; enforcement happens against live connection grants.",
  },
  {
    table: "connection_token_issuances",
    columns: [
     "agent_id",
     "application_id",
     "company_id",
     "connection_id",
     "id",
     "issue_id",
     "project_id",
     "responsible_user_id",
     "run_id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "connection_token_issuances",
    columns: [
     "error_code",
     "outcome",
     "path"
    ],
    reason: "Metadata column with no authorization semantics; the enforcing gates for this subsystem are registered as posture columns separately.",
  },
  {
    table: "connection_token_issuances",
    columns: ["ttl_seconds"],
    reason: "Numeric bookkeeping (counts, durations, sizes, versions); it carries no authorization semantics.",
  },
  {
    table: "connection_token_issuances",
    columns: ["metadata"],
    reason: "Payload or audit snapshot content; authorization is enforced by the service layer before this content is written.",
  },
  {
    table: "connection_token_issuances",
    columns: [
     "created_at",
     "expires_at"
    ],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // cost_events — fork cost events (new upstream column); the columns below are metadata-only.

  {
    table: "cost_events",
    columns: ["cost_status"],
    reason: "Metadata column with no authorization semantics; the enforcing gates for this subsystem are registered as posture columns separately.",
  },
  // decision_archive_notification_outbox — upstream decision archive notification outbox; the columns below are metadata-only.

  {
    table: "decision_archive_notification_outbox",
    columns: [
     "company_id",
     "id",
     "origin_agent_id",
     "origin_issue_id",
     "source_id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "decision_archive_notification_outbox",
    columns: ["status"],
    reason: "Lifecycle status used for workflow bookkeeping and display; not consulted by any authorization decision.",
  },
  {
    table: "decision_archive_notification_outbox",
    columns: ["source_kind"],
    reason: "Metadata column with no authorization semantics; the enforcing gates for this subsystem are registered as posture columns separately.",
  },
  {
    table: "decision_archive_notification_outbox",
    columns: [
     "archive_version",
     "attempt_count"
    ],
    reason: "Numeric bookkeeping (counts, durations, sizes, versions); it carries no authorization semantics.",
  },
  {
    table: "decision_archive_notification_outbox",
    columns: [
     "created_at",
     "delivered_at",
     "last_attempt_at",
     "updated_at"
    ],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // decision_bundles — upstream decision bundles; the columns below are metadata-only.

  {
    table: "decision_bundles",
    columns: [
     "summary",
     "title"
    ],
    reason: "Display text rendered in the UI; it carries no authorization semantics.",
  },
  {
    table: "decision_bundles",
    columns: [
     "company_id",
     "id",
     "origin_agent_id",
     "origin_issue_id",
     "origin_run_id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "decision_bundles",
    columns: ["created_at"],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // decision_effect_executions — upstream decision effect execution ledger; the columns below are metadata-only.

  {
    table: "decision_effect_executions",
    columns: [
     "activity_log_id",
     "decision_id",
     "id",
     "target_issue_id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "decision_effect_executions",
    columns: ["status"],
    reason: "Lifecycle status used for workflow bookkeeping and display; not consulted by any authorization decision.",
  },
  {
    table: "decision_effect_executions",
    columns: [
     "effect_index",
     "effect_type"
    ],
    reason: "Metadata column with no authorization semantics; the enforcing gates for this subsystem are registered as posture columns separately.",
  },
  {
    table: "decision_effect_executions",
    columns: [
     "error",
     "result"
    ],
    reason: "Payload or audit snapshot content; authorization is enforced by the service layer before this content is written.",
  },
  {
    table: "decision_effect_executions",
    columns: ["executed_at"],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // decision_queue_items — upstream decision queue items; the columns below are metadata-only.

  {
    table: "decision_queue_items",
    columns: ["added_by_agent_api_key_id"],
    reason: "Attribution FK recording which API key added the item.",
  },
  {
    table: "decision_queue_items",
    columns: [
     "added_by_agent_id",
     "added_by_run_id",
     "added_by_user_id",
     "company_id",
     "id",
     "queue_id",
     "responsible_user_id",
     "source_id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "decision_queue_items",
    columns: [
     "added_by_type",
     "source_kind"
    ],
    reason: "Metadata column with no authorization semantics; the enforcing gates for this subsystem are registered as posture columns separately.",
  },
  {
    table: "decision_queue_items",
    columns: ["created_at"],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // decision_queues — upstream decision queue config; the columns below are metadata-only.

  {
    table: "decision_queues",
    columns: ["created_by_agent_api_key_id"],
    reason: "Attribution FK recording which API key created the row; the key's authority is checked at the API layer.",
  },
  {
    table: "decision_queues",
    columns: ["key"],
    reason: "Natural/uniqueness key column, not a credential.",
  },
  {
    table: "decision_queues",
    columns: [
     "description",
     "title"
    ],
    reason: "Display text rendered in the UI; it carries no authorization semantics.",
  },
  {
    table: "decision_queues",
    columns: [
     "company_id",
     "created_by_agent_id",
     "created_by_run_id",
     "created_by_user_id",
     "id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "decision_queues",
    columns: [
     "created_by_type",
     "retention_days",
     "seed_rules",
     "seed_rules_enabled"
    ],
    reason: "Metadata column with no authorization semantics; the enforcing gates for this subsystem are registered as posture columns separately.",
  },
  {
    table: "decision_queues",
    columns: [
     "created_at",
     "updated_at"
    ],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // decision_retention — upstream decision archival/retention records; the columns below are metadata-only.

  {
    table: "decision_retention",
    columns: [
     "archived_by_agent_id",
     "archived_by_run_id",
     "archived_by_user_id",
     "company_id",
     "id",
     "source_id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "decision_retention",
    columns: [
     "archived_by_type",
     "archived_reason",
     "keep",
     "source_kind"
    ],
    reason: "Metadata column with no authorization semantics; the enforcing gates for this subsystem are registered as posture columns separately.",
  },
  {
    table: "decision_retention",
    columns: [
     "archive_version",
     "version"
    ],
    reason: "Numeric bookkeeping (counts, durations, sizes, versions); it carries no authorization semantics.",
  },
  {
    table: "decision_retention",
    columns: [
     "archived_at",
     "created_at",
     "source_activity_at",
     "updated_at"
    ],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // decision_target_issues — upstream decision target links; the columns below are metadata-only.

  {
    table: "decision_target_issues",
    columns: [
     "company_id",
     "decision_id",
     "issue_id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  // decision_training_examples — upstream decision training corpus; the columns below are metadata-only.

  {
    table: "decision_training_examples",
    columns: ["retention_policy"],
    reason: "Retention bucket label for cleanup ordering; not an authorization decision.",
  },
  {
    table: "decision_training_examples",
    columns: [
     "company_id",
     "created_by_user_id",
     "id",
     "issue_id",
     "source_id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "decision_training_examples",
    columns: [
     "decision_outcome",
     "notes_history",
     "source_kind"
    ],
    reason: "Metadata column with no authorization semantics; the enforcing gates for this subsystem are registered as posture columns separately.",
  },
  {
    table: "decision_training_examples",
    columns: [
     "notes",
     "snapshot"
    ],
    reason: "Payload or audit snapshot content; authorization is enforced by the service layer before this content is written.",
  },
  {
    table: "decision_training_examples",
    columns: [
     "created_at",
     "cutoff_at",
     "updated_at"
    ],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // decision_triage — upstream decision triage state; the columns below are metadata-only.

  {
    table: "decision_triage",
    columns: ["set_by_agent_api_key_id"],
    reason: "Attribution FK recording which API key last set the row; the key's authority is checked at the API layer.",
  },
  {
    table: "decision_triage",
    columns: [
     "company_id",
     "id",
     "responsible_user_id",
     "set_by_agent_id",
     "set_by_run_id",
     "set_by_user_id",
     "source_id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "decision_triage",
    columns: [
     "decide_by",
     "decide_by_date",
     "set_by_type",
     "snoozed_until",
     "source_kind"
    ],
    reason: "Metadata column with no authorization semantics; the enforcing gates for this subsystem are registered as posture columns separately.",
  },
  {
    table: "decision_triage",
    columns: ["version"],
    reason: "Numeric bookkeeping (counts, durations, sizes, versions); it carries no authorization semantics.",
  },
  {
    table: "decision_triage",
    columns: [
     "created_at",
     "updated_at"
    ],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // decision_triage_events — upstream decision triage audit events; the columns below are metadata-only.

  {
    table: "decision_triage_events",
    columns: ["agent_api_key_id"],
    reason: "Attribution FK recording which API key drove the triage event.",
  },
  {
    table: "decision_triage_events",
    columns: [
     "actor_agent_id",
     "actor_run_id",
     "actor_user_id",
     "company_id",
     "id",
     "queue_id",
     "responsible_user_id",
     "source_id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "decision_triage_events",
    columns: [
     "action",
     "actor_type",
     "source_kind"
    ],
    reason: "Metadata column with no authorization semantics; the enforcing gates for this subsystem are registered as posture columns separately.",
  },
  {
    table: "decision_triage_events",
    columns: ["details"],
    reason: "Payload or audit snapshot content; authorization is enforced by the service layer before this content is written.",
  },
  {
    table: "decision_triage_events",
    columns: ["created_at"],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // decisions — upstream Decisions v1 records; the columns below are metadata-only.

  {
    table: "decisions",
    columns: ["idempotency_key"],
    reason: "Client-supplied idempotency discriminator, not a credential.",
  },
  {
    table: "decisions",
    columns: ["rule_key"],
    reason: "Decision rule natural key; not a credential.",
  },
  {
    table: "decisions",
    columns: ["continuation_policy"],
    reason: "Scheduling semantics for resuming an agent; not an input to any authorization decision.",
  },
  {
    table: "decisions",
    columns: ["title"],
    reason: "Display text rendered in the UI; it carries no authorization semantics.",
  },
  {
    table: "decisions",
    columns: [
     "bundle_id",
     "chosen_option_id",
     "company_id",
     "decided_by_user_id",
     "id",
     "origin_agent_id",
     "origin_issue_id",
     "origin_run_id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "decisions",
    columns: ["status"],
    reason: "Lifecycle status used for workflow bookkeeping and display; not consulted by any authorization decision.",
  },
  {
    table: "decisions",
    columns: [
     "execution_status",
     "input_values",
     "options",
     "target_snapshots"
    ],
    reason: "Metadata column with no authorization semantics; the enforcing gates for this subsystem are registered as posture columns separately.",
  },
  {
    table: "decisions",
    columns: [
     "body",
     "inputs",
     "metadata"
    ],
    reason: "Payload or audit snapshot content; authorization is enforced by the service layer before this content is written.",
  },
  {
    table: "decisions",
    columns: [
     "created_at",
     "decided_at",
     "expires_at",
     "updated_at"
    ],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // document_annotation_comments — fork annotation comments (new upstream columns); the columns below are metadata-only.

  {
    table: "document_annotation_comments",
    columns: ["case_id"],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  // document_annotation_threads — fork annotation threads (new upstream columns); the columns below are metadata-only.

  {
    table: "document_annotation_threads",
    columns: ["case_id"],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  // document_memberships — upstream per-user document membership; the columns below are metadata-only.

  {
    table: "document_memberships",
    columns: [
     "company_id",
     "document_id",
     "id",
     "user_id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "document_memberships",
    columns: [
     "created_at",
     "starred_at",
     "updated_at"
    ],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // execution_workspace_runtime_leases — upstream execution-workspace lease mutual exclusion; the columns below are metadata-only.

  {
    table: "execution_workspace_runtime_leases",
    columns: ["owner_agent_id"],
    reason: "FK to the owning agent; the agent's authority is evaluated at the API layer.",
  },
  {
    table: "execution_workspace_runtime_leases",
    columns: ["owner_issue_id"],
    reason: "FK to the owning issue; lease authority is enforced via the lease columns.",
  },
  {
    table: "execution_workspace_runtime_leases",
    columns: ["owner_run_id"],
    reason: "FK to the owning run; lease authority is enforced via the lease columns.",
  },
  {
    table: "execution_workspace_runtime_leases",
    columns: ["owner_key"],
    reason: "Lease identity key for mutual-exclusion matching; not a credential.",
  },
  {
    table: "execution_workspace_runtime_leases",
    columns: [
     "company_id",
     "execution_workspace_id",
     "id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "execution_workspace_runtime_leases",
    columns: ["last_action"],
    reason: "Metadata column with no authorization semantics; the enforcing gates for this subsystem are registered as posture columns separately.",
  },
  {
    table: "execution_workspace_runtime_leases",
    columns: ["metadata"],
    reason: "Payload or audit snapshot content; authorization is enforced by the service layer before this content is written.",
  },
  {
    table: "execution_workspace_runtime_leases",
    columns: [
     "claimed_at",
     "created_at",
     "expires_at",
     "renewed_at",
     "updated_at"
    ],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // external_objects — upstream external object links (new columns); the columns below are metadata-only.

  {
    table: "external_objects",
    columns: ["refresh_started_at"],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // folders — upstream folder organization tree; the columns below are metadata-only.

  {
    table: "folders",
    columns: ["system_key"],
    reason: "Reserved-row discriminator key, not a credential.",
  },
  {
    table: "folders",
    columns: [
     "color",
     "name",
     "slug"
    ],
    reason: "Display text rendered in the UI; it carries no authorization semantics.",
  },
  {
    table: "folders",
    columns: [
     "company_id",
     "id",
     "parent_id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "folders",
    columns: [
     "kind",
     "position"
    ],
    reason: "Metadata column with no authorization semantics; the enforcing gates for this subsystem are registered as posture columns separately.",
  },
  {
    table: "folders",
    columns: [
     "created_at",
     "updated_at"
    ],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // inbox_dismissals — fork inbox dismissal rows (new upstream columns); the columns below are metadata-only.

  {
    table: "inbox_dismissals",
    columns: [
     "kind",
     "snoozed_until"
    ],
    reason: "Metadata column with no authorization semantics; the enforcing gates for this subsystem are registered as posture columns separately.",
  },
  // issue_comments — fork issue comments (new upstream columns); the columns below are metadata-only.

  {
    table: "issue_comments",
    columns: ["on_behalf_of_user_id"],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  // issue_create_idempotency_keys — upstream idempotent issue creation keys; the columns below are metadata-only.

  {
    table: "issue_create_idempotency_keys",
    columns: ["idempotency_key"],
    reason: "Client-supplied idempotency discriminator, not a credential.",
  },
  {
    table: "issue_create_idempotency_keys",
    columns: [
     "company_id",
     "id",
     "issue_id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "issue_create_idempotency_keys",
    columns: ["created_at"],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // issue_inbox_archives — upstream inbox archive attribution; the columns below are metadata-only.

  {
    table: "issue_inbox_archives",
    columns: [
     "archived_by_agent_id",
     "archived_by_run_id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "issue_inbox_archives",
    columns: ["archived_by_actor_type"],
    reason: "Metadata column with no authorization semantics; the enforcing gates for this subsystem are registered as posture columns separately.",
  },
  // issue_thread_interactions — fork interaction continuation rows (new upstream columns); the columns below are metadata-only.

  {
    table: "issue_thread_interactions",
    columns: ["effective_resolver_policy_source"],
    reason: "Provenance label of the resolved continuation policy.",
  },
  {
    table: "issue_thread_interactions",
    columns: ["resolver_policy_provenance"],
    reason: "Provenance label of the resolver policy actually applied.",
  },
  {
    table: "issue_thread_interactions",
    columns: ["requested_resolver_policy"],
    reason: "Requested (pre-resolution) continuation policy for audit.",
  },
  {
    table: "issue_thread_interactions",
    columns: ["effective_resolver_policy"],
    reason: "Resolved continuation-policy record for interaction wakeups; not an authorization decision.",
  },
  {
    table: "issue_thread_interactions",
    columns: [
     "addressee_agent_id",
     "resolved_by_run_id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  // issue_watchdogs — fork watchdog rows (new upstream columns); the columns below are metadata-only.

  {
    table: "issue_watchdogs",
    columns: [
     "last_observed_stop_snapshot",
     "last_reviewed_stop_snapshot"
    ],
    reason: "Payload or audit snapshot content; authorization is enforced by the service layer before this content is written.",
  },
  // issues — fork issue rows (new upstream columns); the columns below are metadata-only.

  {
    table: "issues",
    columns: ["review_policy"],
    reason: "Issue review routing preference; not an authorization decision (route-level authz applies).",
  },
  {
    table: "issues",
    columns: ["blocked_owner_notified_at"],
    reason: "Timestamp of owner notification for a blocked issue; audit only.",
  },
  {
    table: "issues",
    columns: [
     "harness_kind",
     "unblock_descriptor"
    ],
    reason: "Metadata column with no authorization semantics; the enforcing gates for this subsystem are registered as posture columns separately.",
  },
  {
    table: "issues",
    columns: ["blocked_transition_at"],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // plugin_config — plugin config rows (new upstream columns); the columns below are metadata-only.

  {
    table: "plugin_config",
    columns: ["company_id"],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  // routines — fork routine rows (new upstream columns); the columns below are metadata-only.

  {
    table: "routines",
    columns: ["activity_gate_policy"],
    reason: "Routine activity-gate mode label; enforcement lives in the routine scheduler.",
  },
  {
    table: "routines",
    columns: ["activity_gate_scope"],
    reason: "Routine activity-gate scope label; enforcement lives in the routine scheduler.",
  },
  {
    table: "routines",
    columns: ["folder_id"],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  // smoke_run_steps — upstream smoke-lab run step records; the columns below are metadata-only.

  {
    table: "smoke_run_steps",
    columns: [
     "company_id",
     "id",
     "run_id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "smoke_run_steps",
    columns: ["status"],
    reason: "Lifecycle status used for workflow bookkeeping and display; not consulted by any authorization decision.",
  },
  {
    table: "smoke_run_steps",
    columns: [
     "detail",
     "path",
     "scenario_step",
     "screenshot_artifact_ref"
    ],
    reason: "Metadata column with no authorization semantics; the enforcing gates for this subsystem are registered as posture columns separately.",
  },
  {
    table: "smoke_run_steps",
    columns: ["duration_ms"],
    reason: "Numeric bookkeeping (counts, durations, sizes, versions); it carries no authorization semantics.",
  },
  {
    table: "smoke_run_steps",
    columns: [
     "created_at",
     "updated_at"
    ],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // smoke_runs — upstream smoke-lab run records; the columns below are metadata-only.

  {
    table: "smoke_runs",
    columns: ["summary"],
    reason: "Display text rendered in the UI; it carries no authorization semantics.",
  },
  {
    table: "smoke_runs",
    columns: [
     "company_id",
     "id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "smoke_runs",
    columns: ["status"],
    reason: "Lifecycle status used for workflow bookkeeping and display; not consulted by any authorization decision.",
  },
  {
    table: "smoke_runs",
    columns: ["trigger"],
    reason: "Metadata column with no authorization semantics; the enforcing gates for this subsystem are registered as posture columns separately.",
  },
  {
    table: "smoke_runs",
    columns: [
     "created_at",
     "finished_at",
     "started_at",
     "updated_at"
    ],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // status_card_updates — upstream status-card generation/update runs; the columns below are metadata-only.

  {
    table: "status_card_updates",
    columns: [
     "card_id",
     "generation_issue_id",
     "id",
     "run_id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "status_card_updates",
    columns: ["status"],
    reason: "Lifecycle status used for workflow bookkeeping and display; not consulted by any authorization decision.",
  },
  {
    table: "status_card_updates",
    columns: [
     "change_summary",
     "changes",
     "kind",
     "model",
     "trigger"
    ],
    reason: "Metadata column with no authorization semantics; the enforcing gates for this subsystem are registered as posture columns separately.",
  },
  {
    table: "status_card_updates",
    columns: [
     "cost_cents",
     "input_tokens",
     "output_tokens",
     "query_version"
    ],
    reason: "Numeric bookkeeping (counts, durations, sizes, versions); it carries no authorization semantics.",
  },
  {
    table: "status_card_updates",
    columns: ["error"],
    reason: "Payload or audit snapshot content; authorization is enforced by the service layer before this content is written.",
  },
  {
    table: "status_card_updates",
    columns: [
     "finished_at",
     "started_at"
    ],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // status_cards — upstream status-card feature state; the columns below are metadata-only.

  {
    table: "status_cards",
    columns: ["refresh_policy"],
    reason: "UI refresh cadence label for the card; not security relevant.",
  },
  {
    table: "status_cards",
    columns: ["title"],
    reason: "Display text rendered in the UI; it carries no authorization semantics.",
  },
  {
    table: "status_cards",
    columns: [
     "agent_id",
     "archived_by_agent_id",
     "archived_by_user_id",
     "company_id",
     "created_by_agent_id",
     "created_by_user_id",
     "document_id",
     "generating_issue_id",
     "id",
     "query_compiled_by_agent_id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "status_cards",
    columns: ["state"],
    reason: "Lifecycle status used for workflow bookkeeping and display; not consulted by any authorization decision.",
  },
  {
    table: "status_cards",
    columns: [
     "failure_reason",
     "fingerprint",
     "interest_prompt",
     "last_model",
     "last_update_run_kind",
     "mentioned_issue_ids",
     "queries",
     "title_pinned"
    ],
    reason: "Metadata column with no authorization semantics; the enforcing gates for this subsystem are registered as posture columns separately.",
  },
  {
    table: "status_cards",
    columns: [
     "pending_change_count",
     "pending_change_hash",
     "query_version"
    ],
    reason: "Numeric bookkeeping (counts, durations, sizes, versions); it carries no authorization semantics.",
  },
  {
    table: "status_cards",
    columns: [
     "archived_at",
     "created_at",
     "fingerprint_at",
     "last_change_at",
     "last_generated_at",
     "next_eval_at",
     "query_compiled_at",
     "updated_at"
    ],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // summary_slots — upstream document summary slot state; the columns below are metadata-only.

  {
    table: "summary_slots",
    columns: ["slot_key"],
    reason: "Natural key for the slot, not a credential.",
  },
  {
    table: "summary_slots",
    columns: [
     "scope_id",
     "scope_kind"
    ],
    reason: "Scope discriminator for namespacing; not an authorization grant by itself.",
  },
  {
    table: "summary_slots",
    columns: [
     "company_id",
     "document_id",
     "generating_issue_id",
     "id",
     "last_generated_by_agent_id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "summary_slots",
    columns: ["status"],
    reason: "Lifecycle status used for workflow bookkeeping and display; not consulted by any authorization decision.",
  },
  {
    table: "summary_slots",
    columns: [
     "failure_reason",
     "last_model"
    ],
    reason: "Metadata column with no authorization semantics; the enforcing gates for this subsystem are registered as posture columns separately.",
  },
  {
    table: "summary_slots",
    columns: [
     "created_at",
     "last_generated_at",
     "updated_at"
    ],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // tool_access_audit_events — upstream tool access audit events; the columns below are metadata-only.

  {
    table: "tool_access_audit_events",
    columns: ["gateway_token_id"],
    reason: "FK to the gateway token row; the token hash column is the protected surface.",
  },
  {
    table: "tool_access_audit_events",
    columns: [
     "actor_id",
     "catalog_entry_id",
     "company_id",
     "connection_id",
     "correlation_id",
     "gateway_id",
     "gateway_public_id",
     "id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "tool_access_audit_events",
    columns: [
     "action",
     "actor_type",
     "client_name",
     "outcome",
     "reason_code"
    ],
    reason: "Metadata column with no authorization semantics; the enforcing gates for this subsystem are registered as posture columns separately.",
  },
  {
    table: "tool_access_audit_events",
    columns: ["details"],
    reason: "Payload or audit snapshot content; authorization is enforced by the service layer before this content is written.",
  },
  {
    table: "tool_access_audit_events",
    columns: ["created_at"],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // tool_action_requests — upstream gated tool action requests; the columns below are metadata-only.

  {
    table: "tool_action_requests",
    columns: [
     "company_id",
     "decided_by_agent_id",
     "decided_by_user_id",
     "id",
     "interaction_id",
     "invocation_id",
     "issue_id",
     "requested_by_agent_id",
     "requested_by_user_id",
     "resolved_by_agent_id",
     "resolved_by_user_id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "tool_action_requests",
    columns: ["status"],
    reason: "Lifecycle status used for workflow bookkeeping and display; not consulted by any authorization decision.",
  },
  {
    table: "tool_action_requests",
    columns: [
     "canonical_arguments_summary",
     "preview_markdown"
    ],
    reason: "Metadata column with no authorization semantics; the enforcing gates for this subsystem are registered as posture columns separately.",
  },
  {
    table: "tool_action_requests",
    columns: ["canonical_arguments_hash"],
    reason: "Numeric bookkeeping (counts, durations, sizes, versions); it carries no authorization semantics.",
  },
  {
    table: "tool_action_requests",
    columns: [
     "created_at",
     "decided_at",
     "expires_at",
     "resolved_at",
     "updated_at"
    ],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // tool_applications — upstream tool application registry; the columns below are metadata-only.

  {
    table: "tool_applications",
    columns: ["owner_agent_id"],
    reason: "FK to the owning agent; the agent's authority is evaluated at the API layer.",
  },
  {
    table: "tool_applications",
    columns: ["owner_user_id"],
    reason: "FK to the owning user; the user's authority is evaluated at the API layer.",
  },
  {
    table: "tool_applications",
    columns: ["application_key"],
    reason: "Natural key for the application binding, not a credential.",
  },
  {
    table: "tool_applications",
    columns: [
     "description",
     "name"
    ],
    reason: "Display text rendered in the UI; it carries no authorization semantics.",
  },
  {
    table: "tool_applications",
    columns: [
     "company_id",
     "id",
     "plugin_id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "tool_applications",
    columns: ["status"],
    reason: "Lifecycle status used for workflow bookkeeping and display; not consulted by any authorization decision.",
  },
  {
    table: "tool_applications",
    columns: ["type"],
    reason: "Metadata column with no authorization semantics; the enforcing gates for this subsystem are registered as posture columns separately.",
  },
  {
    table: "tool_applications",
    columns: ["metadata"],
    reason: "Payload or audit snapshot content; authorization is enforced by the service layer before this content is written.",
  },
  {
    table: "tool_applications",
    columns: [
     "archived_at",
     "created_at",
     "updated_at"
    ],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // tool_call_events — upstream tool-gateway audit event stream; the columns below are metadata-only.

  {
    table: "tool_call_events",
    columns: ["credential_scope_summary"],
    reason: "Audit summary of the credential scope for display; not the credential itself.",
  },
  {
    table: "tool_call_events",
    columns: ["matched_policy_ids"],
    reason: "Audit summary of which policies matched; enforcement lives in tool_policies evaluated at call time.",
  },
  {
    table: "tool_call_events",
    columns: ["header_policy_summary"],
    reason: "Audit summary text about header policy; not the enforcing configuration.",
  },
  {
    table: "tool_call_events",
    columns: ["gateway_token_id"],
    reason: "FK to the gateway token row; the token hash column is the protected surface.",
  },
  {
    table: "tool_call_events",
    columns: ["policy_explanation"],
    reason: "Human-readable audit text explaining the policy verdict; not the enforcing configuration.",
  },
  {
    table: "tool_call_events",
    columns: ["mcp_session_id"],
    reason: "Upstream MCP session correlation id, not an authorization grant.",
  },
  {
    table: "tool_call_events",
    columns: [
     "action_request_id",
     "actor_id",
     "agent_id",
     "application_id",
     "catalog_entry_id",
     "client_subject_id",
     "company_id",
     "connection_id",
     "correlation_id",
     "gateway_id",
     "gateway_public_id",
     "id",
     "invocation_id",
     "issue_id",
     "run_id",
     "runtime_slot_id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "tool_call_events",
    columns: [
     "actor_type",
     "arguments_summary",
     "client_name",
     "client_subject_type",
     "decision",
     "error_code",
     "error_message",
     "event_type",
     "outcome",
     "rate_limit_state",
     "reason_code",
     "redaction_plan",
     "request_summary",
     "result_summary",
     "tool_name"
    ],
    reason: "Metadata column with no authorization semantics; the enforcing gates for this subsystem are registered as posture columns separately.",
  },
  {
    table: "tool_call_events",
    columns: [
     "latency_ms",
     "request_hash",
     "result_hash",
     "result_size_bytes"
    ],
    reason: "Numeric bookkeeping (counts, durations, sizes, versions); it carries no authorization semantics.",
  },
  {
    table: "tool_call_events",
    columns: ["metadata"],
    reason: "Payload or audit snapshot content; authorization is enforced by the service layer before this content is written.",
  },
  {
    table: "tool_call_events",
    columns: ["created_at"],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // tool_catalog_entries — upstream tool catalog (discovered tools, schemas, review state); the columns below are metadata-only.

  {
    table: "tool_catalog_entries",
    columns: [
     "description",
     "name",
     "title"
    ],
    reason: "Display text rendered in the UI; it carries no authorization semantics.",
  },
  {
    table: "tool_catalog_entries",
    columns: [
     "application_id",
     "company_id",
     "connection_id",
     "id",
     "reviewed_by_agent_id",
     "reviewed_by_user_id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "tool_catalog_entries",
    columns: ["status"],
    reason: "Lifecycle status used for workflow bookkeeping and display; not consulted by any authorization decision.",
  },
  {
    table: "tool_catalog_entries",
    columns: [
     "annotations",
     "entry_kind",
     "input_schema",
     "is_destructive",
     "is_read_only",
     "is_write",
     "output_schema",
     "quarantine_reason",
     "risk_level",
     "tool_name"
    ],
    reason: "Metadata column with no authorization semantics; the enforcing gates for this subsystem are registered as posture columns separately.",
  },
  {
    table: "tool_catalog_entries",
    columns: [
     "schema_hash",
     "version",
     "version_hash"
    ],
    reason: "Numeric bookkeeping (counts, durations, sizes, versions); it carries no authorization semantics.",
  },
  {
    table: "tool_catalog_entries",
    columns: [
     "created_at",
     "first_seen_at",
     "last_seen_at",
     "quarantined_at",
     "reviewed_at",
     "updated_at"
    ],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // tool_connection_installs — upstream connection install scoping; the columns below are metadata-only.

  {
    table: "tool_connection_installs",
    columns: [
     "company_id",
     "connection_id",
     "created_by_agent_id",
     "created_by_user_id",
     "id",
     "target_id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "tool_connection_installs",
    columns: ["target_type"],
    reason: "Metadata column with no authorization semantics; the enforcing gates for this subsystem are registered as posture columns separately.",
  },
  {
    table: "tool_connection_installs",
    columns: ["created_at"],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // tool_connections — upstream outbound tool connection config; the columns below are metadata-only.

  {
    table: "tool_connections",
    columns: ["name"],
    reason: "Display text rendered in the UI; it carries no authorization semantics.",
  },
  {
    table: "tool_connections",
    columns: [
     "application_id",
     "company_id",
     "created_by_agent_id",
     "created_by_user_id",
     "id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "tool_connections",
    columns: ["status"],
    reason: "Lifecycle status used for workflow bookkeeping and display; not consulted by any authorization decision.",
  },
  {
    table: "tool_connections",
    columns: [
     "connection_kind",
     "enabled",
     "health_message",
     "health_status",
     "transport",
     "uid"
    ],
    reason: "Metadata column with no authorization semantics; the enforcing gates for this subsystem are registered as posture columns separately.",
  },
  {
    table: "tool_connections",
    columns: [
     "config",
     "last_error",
     "transport_config"
    ],
    reason: "Payload or audit snapshot content; authorization is enforced by the service layer before this content is written.",
  },
  {
    table: "tool_connections",
    columns: [
     "created_at",
     "health_checked_at",
     "last_catalog_refresh_at",
     "last_health_at",
     "updated_at"
    ],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // tool_gateway_rate_limit_counters — upstream gateway rate-limit counters; the columns below are metadata-only.

  {
    table: "tool_gateway_rate_limit_counters",
    columns: ["counter_key"],
    reason: "Rate-limit counter identity; limits live in code/config, not this column.",
  },
  {
    table: "tool_gateway_rate_limit_counters",
    columns: [
     "company_id",
     "id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "tool_gateway_rate_limit_counters",
    columns: ["limit"],
    reason: "Metadata column with no authorization semantics; the enforcing gates for this subsystem are registered as posture columns separately.",
  },
  {
    table: "tool_gateway_rate_limit_counters",
    columns: [
     "count",
     "window_ms"
    ],
    reason: "Numeric bookkeeping (counts, durations, sizes, versions); it carries no authorization semantics.",
  },
  {
    table: "tool_gateway_rate_limit_counters",
    columns: [
     "created_at",
     "reset_at",
     "updated_at",
     "window_start_at"
    ],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // tool_gateway_sessions — upstream gateway session registry; the columns below are metadata-only.

  {
    table: "tool_gateway_sessions",
    columns: ["gateway_token_id"],
    reason: "FK to the gateway token row; the token hash column is the protected surface.",
  },
  {
    table: "tool_gateway_sessions",
    columns: ["mcp_session_id"],
    reason: "Upstream MCP session correlation id, not an authorization grant.",
  },
  {
    table: "tool_gateway_sessions",
    columns: [
     "agent_id",
     "client_subject_id",
     "company_id",
     "correlation_id",
     "gateway_id",
     "gateway_public_id",
     "id",
     "issue_id",
     "project_id",
     "run_id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "tool_gateway_sessions",
    columns: [
     "client_name",
     "client_subject_type"
    ],
    reason: "Metadata column with no authorization semantics; the enforcing gates for this subsystem are registered as posture columns separately.",
  },
  {
    table: "tool_gateway_sessions",
    columns: [
     "created_at",
     "expires_at",
     "last_used_at",
     "revoked_at",
     "updated_at"
    ],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // tool_invocations — upstream tool-gateway invocation ledger (who called what, with what result); the columns below are metadata-only.

  {
    table: "tool_invocations",
    columns: ["credential_scope_summary"],
    reason: "Audit summary of the credential scope for display; not the credential itself.",
  },
  {
    table: "tool_invocations",
    columns: ["matched_policy_ids"],
    reason: "Audit summary of which policies matched; enforcement lives in tool_policies evaluated at call time.",
  },
  {
    table: "tool_invocations",
    columns: ["header_policy_summary"],
    reason: "Audit summary text about header policy; not the enforcing configuration.",
  },
  {
    table: "tool_invocations",
    columns: ["idempotency_key"],
    reason: "Client-supplied idempotency discriminator, not a credential.",
  },
  {
    table: "tool_invocations",
    columns: ["gateway_token_id"],
    reason: "FK to the gateway token row; the token hash column is the protected surface.",
  },
  {
    table: "tool_invocations",
    columns: ["policy_explanation"],
    reason: "Human-readable audit text explaining the policy verdict; not the enforcing configuration.",
  },
  {
    table: "tool_invocations",
    columns: ["application_key"],
    reason: "Natural key for the application binding, not a credential.",
  },
  {
    table: "tool_invocations",
    columns: ["mcp_session_id"],
    reason: "Upstream MCP session correlation id, not an authorization grant.",
  },
  {
    table: "tool_invocations",
    columns: [
     "actor_id",
     "agent_id",
     "application_id",
     "catalog_entry_id",
     "client_subject_id",
     "company_id",
     "connection_id",
     "correlation_id",
     "gateway_id",
     "gateway_public_id",
     "id",
     "issue_id",
     "result_artifact_id",
     "run_id",
     "upstream_request_id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "tool_invocations",
    columns: ["status"],
    reason: "Lifecycle status used for workflow bookkeeping and display; not consulted by any authorization decision.",
  },
  {
    table: "tool_invocations",
    columns: [
     "actor_type",
     "arguments_summary",
     "client_name",
     "client_subject_type",
     "error_code",
     "error_message",
     "provider_type",
     "result_summary",
     "risk_level",
     "tool_name",
     "upstream_tool_name"
    ],
    reason: "Metadata column with no authorization semantics; the enforcing gates for this subsystem are registered as posture columns separately.",
  },
  {
    table: "tool_invocations",
    columns: [
     "arguments_hash",
     "catalog_schema_hash",
     "catalog_version_hash",
     "result_hash",
     "result_size_bytes"
    ],
    reason: "Numeric bookkeeping (counts, durations, sizes, versions); it carries no authorization semantics.",
  },
  {
    table: "tool_invocations",
    columns: [
     "completed_at",
     "created_at",
     "started_at",
     "updated_at"
    ],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // tool_mcp_gateway_tokens — upstream MCP gateway API tokens; the columns below are metadata-only.

  {
    table: "tool_mcp_gateway_tokens",
    columns: ["token_prefix"],
    reason: "Display prefix for identifying a token in UI; token bytes/hash are protected separately.",
  },
  {
    table: "tool_mcp_gateway_tokens",
    columns: ["name"],
    reason: "Display text rendered in the UI; it carries no authorization semantics.",
  },
  {
    table: "tool_mcp_gateway_tokens",
    columns: [
     "company_id",
     "created_by_agent_id",
     "created_by_user_id",
     "expiry_override_by_agent_id",
     "expiry_override_by_user_id",
     "gateway_id",
     "id",
     "subject_id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "tool_mcp_gateway_tokens",
    columns: [
     "client_label",
     "expiry_override_reason",
     "owner_note",
     "subject_type"
    ],
    reason: "Metadata column with no authorization semantics; the enforcing gates for this subsystem are registered as posture columns separately.",
  },
  {
    table: "tool_mcp_gateway_tokens",
    columns: [
     "created_at",
     "expires_at",
     "expiry_override_at",
     "last_used_at",
     "revoked_at",
     "updated_at"
    ],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // tool_mcp_gateways — upstream MCP gateway configuration; the columns below are metadata-only.

  {
    table: "tool_mcp_gateways",
    columns: [
     "context_scope_id",
     "context_scope_type"
    ],
    reason: "Context discriminator for gateway calls; not an authorization grant by itself.",
  },
  {
    table: "tool_mcp_gateways",
    columns: ["approval_issue_id"],
    reason: "FK to the gating board issue; enforcement happens at action time via the approvals service.",
  },
  {
    table: "tool_mcp_gateways",
    columns: [
     "description",
     "name",
     "slug"
    ],
    reason: "Display text rendered in the UI; it carries no authorization semantics.",
  },
  {
    table: "tool_mcp_gateways",
    columns: [
     "agent_id",
     "company_id",
     "created_by_agent_id",
     "created_by_user_id",
     "gateway_public_id",
     "id",
     "issue_id",
     "profile_id",
     "project_id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "tool_mcp_gateways",
    columns: ["status"],
    reason: "Lifecycle status used for workflow bookkeeping and display; not consulted by any authorization decision.",
  },
  {
    table: "tool_mcp_gateways",
    columns: [
     "default_profile_mode",
     "display_slug"
    ],
    reason: "Metadata column with no authorization semantics; the enforcing gates for this subsystem are registered as posture columns separately.",
  },
  {
    table: "tool_mcp_gateways",
    columns: [
     "metadata",
     "on_demand_tools_config"
    ],
    reason: "Payload or audit snapshot content; authorization is enforced by the service layer before this content is written.",
  },
  {
    table: "tool_mcp_gateways",
    columns: [
     "archived_at",
     "created_at",
     "updated_at"
    ],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // tool_oauth_states — upstream OAuth flow state for tool connections; the columns below are metadata-only.

  {
    table: "tool_oauth_states",
    columns: ["requested_scopes"],
    reason: "Audit of the consent request; grants are enforced server-side at issuance, not from this column.",
  },
  {
    table: "tool_oauth_states",
    columns: ["created_by_session_id"],
    reason: "FK to the browser/session that started the OAuth flow; flow completion is validated server-side.",
  },
  {
    table: "tool_oauth_states",
    columns: [
     "company_id",
     "connection_id",
     "created_by_actor_id",
     "interaction_id",
     "issue_id",
     "subject_user_id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "tool_oauth_states",
    columns: ["state"],
    reason: "Lifecycle status used for workflow bookkeeping and display; not consulted by any authorization decision.",
  },
  {
    table: "tool_oauth_states",
    columns: [
     "created_by_actor_type",
     "return_to"
    ],
    reason: "Metadata column with no authorization semantics; the enforcing gates for this subsystem are registered as posture columns separately.",
  },
  {
    table: "tool_oauth_states",
    columns: [
     "created_at",
     "expires_at"
    ],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // tool_policies — upstream tool access policy definitions; the columns below are metadata-only.

  {
    table: "tool_policies",
    columns: ["policy_type"],
    reason: "Discriminator of which policy shape a row stores; not an authorization decision.",
  },
  {
    table: "tool_policies",
    columns: [
     "description",
     "name"
    ],
    reason: "Display text rendered in the UI; it carries no authorization semantics.",
  },
  {
    table: "tool_policies",
    columns: [
     "company_id",
     "created_by_agent_id",
     "created_by_user_id",
     "id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "tool_policies",
    columns: ["priority"],
    reason: "Numeric bookkeeping (counts, durations, sizes, versions); it carries no authorization semantics.",
  },
  {
    table: "tool_policies",
    columns: [
     "created_at",
     "updated_at"
    ],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // tool_profile_bindings — upstream tool profile bindings; the columns below are metadata-only.

  {
    table: "tool_profile_bindings",
    columns: [
     "company_id",
     "created_by_agent_id",
     "created_by_user_id",
     "id",
     "profile_id",
     "target_id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "tool_profile_bindings",
    columns: ["target_type"],
    reason: "Metadata column with no authorization semantics; the enforcing gates for this subsystem are registered as posture columns separately.",
  },
  {
    table: "tool_profile_bindings",
    columns: ["priority"],
    reason: "Numeric bookkeeping (counts, durations, sizes, versions); it carries no authorization semantics.",
  },
  {
    table: "tool_profile_bindings",
    columns: ["metadata"],
    reason: "Payload or audit snapshot content; authorization is enforced by the service layer before this content is written.",
  },
  {
    table: "tool_profile_bindings",
    columns: [
     "created_at",
     "updated_at"
    ],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // tool_profile_entries — upstream tool profile per-tool entries; the columns below are metadata-only.

  {
    table: "tool_profile_entries",
    columns: [
     "application_id",
     "catalog_entry_id",
     "company_id",
     "connection_id",
     "id",
     "profile_id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "tool_profile_entries",
    columns: [
     "conditions",
     "risk_level",
     "selector_type",
     "tool_name"
    ],
    reason: "Metadata column with no authorization semantics; the enforcing gates for this subsystem are registered as posture columns separately.",
  },
  {
    table: "tool_profile_entries",
    columns: [
     "created_at",
     "updated_at"
    ],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // tool_profiles — upstream tool access profiles; the columns below are metadata-only.

  {
    table: "tool_profiles",
    columns: ["profile_key"],
    reason: "Natural key for the profile, not a credential.",
  },
  {
    table: "tool_profiles",
    columns: [
     "description",
     "name"
    ],
    reason: "Display text rendered in the UI; it carries no authorization semantics.",
  },
  {
    table: "tool_profiles",
    columns: [
     "company_id",
     "id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "tool_profiles",
    columns: ["status"],
    reason: "Lifecycle status used for workflow bookkeeping and display; not consulted by any authorization decision.",
  },
  {
    table: "tool_profiles",
    columns: ["metadata"],
    reason: "Payload or audit snapshot content; authorization is enforced by the service layer before this content is written.",
  },
  {
    table: "tool_profiles",
    columns: [
     "created_at",
     "new_tools_reviewed_at",
     "updated_at"
    ],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // tool_rate_limit_counters — upstream tool rate-limit counters; the columns below are metadata-only.

  {
    table: "tool_rate_limit_counters",
    columns: ["policy_id"],
    reason: "FK to the tool_policies row; the policy row is the enforcing record.",
  },
  {
    table: "tool_rate_limit_counters",
    columns: ["counter_key"],
    reason: "Rate-limit counter identity; limits live in code/config, not this column.",
  },
  {
    table: "tool_rate_limit_counters",
    columns: [
     "scope_id",
     "scope_type"
    ],
    reason: "Scope discriminator for namespacing; not an authorization grant by itself.",
  },
  {
    table: "tool_rate_limit_counters",
    columns: [
     "company_id",
     "id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "tool_rate_limit_counters",
    columns: [
     "limit",
     "remaining",
     "window_kind"
    ],
    reason: "Metadata column with no authorization semantics; the enforcing gates for this subsystem are registered as posture columns separately.",
  },
  {
    table: "tool_rate_limit_counters",
    columns: [
     "created_at",
     "reset_at",
     "updated_at",
     "window_start_at"
    ],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // tool_runtime_metric_counters — upstream tool runtime metric counters; the columns below are metadata-only.

  {
    table: "tool_runtime_metric_counters",
    columns: [
     "company_id",
     "id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "tool_runtime_metric_counters",
    columns: ["metric"],
    reason: "Metadata column with no authorization semantics; the enforcing gates for this subsystem are registered as posture columns separately.",
  },
  {
    table: "tool_runtime_metric_counters",
    columns: ["count"],
    reason: "Numeric bookkeeping (counts, durations, sizes, versions); it carries no authorization semantics.",
  },
  {
    table: "tool_runtime_metric_counters",
    columns: [
     "bucket_start_at",
     "created_at",
     "updated_at"
    ],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // tool_runtime_slots — upstream tool-gateway runtime slot bookkeeping; the columns below are metadata-only.

  {
    table: "tool_runtime_slots",
    columns: ["credential_scope_hash"],
    reason: "Hash of the credential scope used for slot-reuse matching; no credential bytes.",
  },
  {
    table: "tool_runtime_slots",
    columns: ["reuse_key"],
    reason: "Hash used only to match reusable slot candidates; not credential material.",
  },
  {
    table: "tool_runtime_slots",
    columns: ["slot_key"],
    reason: "Natural key for the slot, not a credential.",
  },
  {
    table: "tool_runtime_slots",
    columns: ["workspace_scope"],
    reason: "Scope discriminator for workspace reuse matching; not an authorization grant.",
  },
  {
    table: "tool_runtime_slots",
    columns: [
     "owner_scope_id",
     "owner_scope_type"
    ],
    reason: "Scope discriminator naming the owning scope; authorization flows through the owner tables.",
  },
  {
    table: "tool_runtime_slots",
    columns: [
     "application_id",
     "company_id",
     "connection_id",
     "execution_workspace_id",
     "id",
     "issue_id",
     "process_id",
     "project_workspace_id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "tool_runtime_slots",
    columns: ["status"],
    reason: "Lifecycle status used for workflow bookkeeping and display; not consulted by any authorization decision.",
  },
  {
    table: "tool_runtime_slots",
    columns: [
     "command_template_key",
     "health_message",
     "health_status",
     "provider",
     "provider_ref",
     "runtime_kind"
    ],
    reason: "Metadata column with no authorization semantics; the enforcing gates for this subsystem are registered as posture columns separately.",
  },
  {
    table: "tool_runtime_slots",
    columns: [
     "last_error",
     "metadata"
    ],
    reason: "Payload or audit snapshot content; authorization is enforced by the service layer before this content is written.",
  },
  {
    table: "tool_runtime_slots",
    columns: [
     "created_at",
     "idle_deadline_at",
     "idle_expires_at",
     "last_health_check_at",
     "last_started_at",
     "last_used_at",
     "started_at",
     "stopped_at",
     "updated_at"
    ],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // tool_stdio_command_templates — upstream stdio tool command templates; the columns below are metadata-only.

  {
    table: "tool_stdio_command_templates",
    columns: ["env_keys"],
    reason: "Names of environment variables to forward; values resolve through the secret system at run time.",
  },
  {
    table: "tool_stdio_command_templates",
    columns: ["template_key"],
    reason: "Natural key for the command template, not a credential.",
  },
  {
    table: "tool_stdio_command_templates",
    columns: [
     "description",
     "name"
    ],
    reason: "Display text rendered in the UI; it carries no authorization semantics.",
  },
  {
    table: "tool_stdio_command_templates",
    columns: [
     "company_id",
     "created_by_agent_id",
     "created_by_user_id",
     "id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "tool_stdio_command_templates",
    columns: ["status"],
    reason: "Lifecycle status used for workflow bookkeeping and display; not consulted by any authorization decision.",
  },
  {
    table: "tool_stdio_command_templates",
    columns: [
     "args",
     "command",
     "tools"
    ],
    reason: "Metadata column with no authorization semantics; the enforcing gates for this subsystem are registered as posture columns separately.",
  },
  {
    table: "tool_stdio_command_templates",
    columns: [
     "created_at",
     "disabled_at",
     "updated_at"
    ],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // user_inbox_agent_policies — upstream per-user inbox agent policies; the columns below are metadata-only.

  {
    table: "user_inbox_agent_policies",
    columns: [
     "company_id",
     "id",
     "user_id"
    ],
    reason: "Identifier or foreign-key column; it points at another row and carries no authorization decision of its own.",
  },
  {
    table: "user_inbox_agent_policies",
    columns: ["mode"],
    reason: "Metadata column with no authorization semantics; the enforcing gates for this subsystem are registered as posture columns separately.",
  },
  {
    table: "user_inbox_agent_policies",
    columns: [
     "created_at",
     "updated_at"
    ],
    reason: "Lifecycle timestamp for bookkeeping and audit display; it is never consulted by an authorization decision.",
  },
  // workspace_runtime_services — upstream workspace runtime service registry; the columns below are metadata-only.

  {
    table: "workspace_runtime_services",
    columns: [
     "backend_url",
     "exposure",
     "exposure_handle"
    ],
    reason: "Metadata column with no authorization semantics; the enforcing gates for this subsystem are registered as posture columns separately.",
  },
  // --- sync/upstream-v2026.916.0: upstream-new tables/columns classified during the 916.0 sync merge ---
  // adapter_auth_sessions — upstream v2026.916.0 additions (classified during the 916.0 sync merge)
  {
    table: "adapter_auth_sessions",
    columns: [
     "ai_connection",
     "connection_method",
     "result_claim",
    ],
    reason: "Echo fields of a completed adapter auth session: the transport method used, the resolved AI connection payload echo, and the provider's final claim. Read for session-completion bookkeeping and display (device-login commit), not as authorization predicates; the binding that matters (connection_id, connection_grant_id) is registered above.",
  },

  // agent_session_goal_actions — upstream v2026.916.0 additions (classified during the 916.0 sync merge)
  {
    table: "agent_session_goal_actions",
    columns: [
     "action",
     "company_id",
     "completed_at",
     "created_at",
     "delivered_at",
     "error",
     "id",
     "payload_json",
     "request_id",
     "result_json",
     "session_id",
     "status",
     "updated_at",
    ],
    reason: "Goal-action delivery bookkeeping (ids, timestamps, status, request/result payloads). Sequences the goal subsystem's own messages; no consumer reads any of these as an authorization predicate.",
  },

  // agent_task_sessions — upstream v2026.916.0 additions (classified during the 916.0 sync merge)
  {
    table: "agent_task_sessions",
    columns: [
     "goal_capability_json",
     "goal_desired_state",
     "goal_json",
     "goal_observed_at",
     "goal_revision",
     "goal_source_cursor",
     "goal_source_id",
     "goal_status",
    ],
    reason: "Goal-state snapshot columns (desired state, observed state, revision, cursor, source ids). Drive goal evaluation and resumability, not authorization.",
  },

  // ai_connection_defaults — upstream v2026.916.0 additions (classified during the 916.0 sync merge)
  {
    table: "ai_connection_defaults",
    columns: [
     "company_id",
     "grant_id",
     "id",
     "method",
     "provider",
     "updated_at",
     "user_id",
    ],
    reason: "Per-company/user default connection preferences. grant_id selects among grants the company already holds; authority lives in connection_grants (registered) and the resolver's company scoping, so rewriting a default changes preference, not authority.",
  },

  // ai_provider_defaults — upstream v2026.916.0 additions (classified during the 916.0 sync merge)
  {
    table: "ai_provider_defaults",
    columns: [
     "company_id",
     "grant_id",
     "id",
     "provider",
     "updated_at",
     "user_id",
    ],
    reason: "Per-company/user default provider preferences; same grounds as ai_connection_defaults — authority lives in the grant and the resolver, not in which grant a preference points at.",
  },

  // announcement_dismissals — upstream v2026.916.0 additions (classified during the 916.0 sync merge)
  {
    table: "announcement_dismissals",
    columns: [
     "announcement_id",
     "dismissed_at",
     "user_id",
    ],
    reason: "Announcement dismissal bookkeeping (who dismissed what, when); display state only.",
  },

  // announcement_publications — upstream v2026.916.0 additions (classified during the 916.0 sync merge)
  {
    table: "announcement_publications",
    columns: [
     "announcement_id",
    ],
    reason: "Which announcement a publication row refers to; display bookkeeping.",
  },

  // chat_actions — upstream v2026.916.0 additions (classified during the 916.0 sync merge)
  {
    table: "chat_actions",
    columns: [
     "company_id",
     "conversation_id",
     "created_at",
     "delivery_id",
     "endpoint_id",
     "id",
     "kind",
     "payload",
     "principal_id",
     "provider_action_id",
     "result",
     "status",
     "updated_at",
    ],
    reason: "Chat action delivery records (kind, payload, result, provider action ids, status); delivery machinery and audit, not authorization predicates.",
  },

  // chat_agent_routes — upstream v2026.916.0 additions (classified during the 916.0 sync merge)
  {
    table: "chat_agent_routes",
    columns: [
     "company_id",
     "created_at",
     "created_by_user_id",
     "destination_endpoint_id",
     "enabled",
     "id",
     "max_hops",
     "source_endpoint_id",
     "trigger_mode",
     "updated_at",
    ],
    reason: "Routing rules (source/destination endpoints, trigger mode, hop limits). enabled gates whether a route fires — an availability switch; inbound trust is enforced at the endpoint gates and identity-link layers, which are registered.",
  },

  // chat_conversations — upstream v2026.916.0 additions (classified during the 916.0 sync merge)
  {
    table: "chat_conversations",
    columns: [
     "company_id",
     "created_at",
     "endpoint_id",
     "external_conversation_id",
     "external_label",
     "external_thread_id",
     "id",
     "is_direct_message",
     "issue_id",
     "last_activity_at",
     "provider_url",
     "resource_id",
     "session_generation",
     "state",
     "updated_at",
    ],
    reason: "Conversation metadata and provider identifiers (external ids, labels, state, timestamps); no consumer reads any as an authorization predicate.",
  },

  // chat_deliveries — upstream v2026.916.0 additions (classified during the 916.0 sync merge)
  {
    table: "chat_deliveries",
    columns: [
     "attempts",
     "company_id",
     "conversation_id",
     "created_at",
     "deduplication_key",
     "endpoint_id",
     "event_kind",
     "id",
     "next_attempt_at",
     "normalized_event",
     "principal_id",
     "processed_at",
     "provider_event_id",
     "received_at",
     "redacted_error",
     "state",
     "updated_at",
    ],
    reason: "Inbound event delivery queue state (attempts, dedup keys, normalized events, errors); queue machinery, not authorization.",
  },

  // chat_discord_command_owners — upstream v2026.916.0 additions (classified during the 916.0 sync merge)
  {
    table: "chat_discord_command_owners",
    columns: [
     "action_id",
     "application_id",
     "company_id",
     "created_at",
     "endpoint_id",
    ],
    reason: "Discord command ownership registry used to route commands to their owning action/endpoint; routing metadata, not an authorization gate.",
  },

  // chat_endpoint_leases — upstream v2026.916.0 additions (classified during the 916.0 sync merge)
  {
    table: "chat_endpoint_leases",
    columns: [
     "company_id",
     "created_at",
     "endpoint_id",
     "expires_at",
     "id",
     "lease_key",
     "updated_at",
    ],
    reason: "Lease bookkeeping around the registered token column; expires_at bounds lease validity for renewal/cleanup reads, and ownership itself is the exact-token match on the registered chat_endpoint_leases.token.",
  },

  // chat_endpoint_resources — upstream v2026.916.0 additions (classified during the 916.0 sync merge)
  {
    table: "chat_endpoint_resources",
    columns: [
     "availability",
     "company_id",
     "created_at",
     "detail",
     "enabled",
     "endpoint_id",
     "id",
     "label",
     "metadata",
     "parent_provider_resource_id",
     "provider_resource_id",
     "provider_url",
     "type",
     "updated_at",
    ],
    reason: "Provider resource inventory (labels, metadata, availability, provider urls); display and availability data.",
  },

  // chat_endpoints — upstream v2026.916.0 additions (classified during the 916.0 sync merge)
  {
    table: "chat_endpoints",
    columns: [
     "activated_at",
     "archived_at",
     "assigned_agent_id",
     "bot_avatar_url",
     "bot_display_name",
     "bot_external_id",
     "bot_username",
     "capabilities",
     "company_id",
     "concurrency_policy",
     "connection_id",
     "created_at",
     "deployment_mode",
     "external_execution_policy",
     "health_message",
     "id",
     "last_error",
     "last_event_at",
     "last_publication_at",
     "provider",
     "provider_account_id",
     "provider_account_label",
     "public_id",
     "publication_mode",
     "setup",
     "sponsor_user_id",
     "status",
     "updated_at",
    ],
    reason: "Endpoint configuration and health telemetry. The admission gates that are read as predicates (allow_direct_messages, allow_group_chats, allow_unlinked_people) are registered above; the rest is display config, provider account labels, and liveness telemetry, and execution/publication policy is enforced per-event through those registered gates and the identity-link layer.",
  },

  // chat_external_principals — upstream v2026.916.0 additions (classified during the 916.0 sync merge)
  {
    table: "chat_external_principals",
    columns: [
     "avatar_url",
     "company_id",
     "created_at",
     "display_name",
     "external_id",
     "handle",
     "id",
     "is_bot",
     "kind",
     "last_seen_at",
     "provider",
     "provider_account_id",
     "updated_at",
    ],
    reason: "External principal directory (handles, avatars, kinds, last-seen); identity resolution goes through the registered chat_identity_links binding, not through these profile fields.",
  },

  // chat_identity_links — upstream v2026.916.0 additions (classified during the 916.0 sync merge)
  {
    table: "chat_identity_links",
    columns: [
     "company_id",
     "confirmed_at",
     "created_at",
     "endpoint_id",
     "expires_at",
     "id",
     "principal_id",
     "revoked_at",
     "updated_at",
    ],
    reason: "Link bookkeeping around the registered gates: lifecycle timestamps, endpoint scoping, and the principal side of the pairing. revoked_at has no reader (revocation is observed through the registered status column), and principal_id names the external identity being bound, not a decision input.",
  },

  // chat_message_links — upstream v2026.916.0 additions (classified during the 916.0 sync merge)
  {
    table: "chat_message_links",
    columns: [
     "comment_id",
     "company_id",
     "conversation_id",
     "created_at",
     "delivery_id",
     "direction",
     "endpoint_id",
     "id",
     "provider_message_id",
     "publication_id",
    ],
    reason: "Message linkage bookkeeping (comment ↔ provider message ids, direction); mapping data, not authorization.",
  },

  // chat_publications — upstream v2026.916.0 additions (classified during the 916.0 sync merge)
  {
    table: "chat_publications",
    columns: [
     "attempts",
     "comment_id",
     "company_id",
     "conversation_id",
     "created_at",
     "endpoint_id",
     "id",
     "idempotency_key",
     "issue_id",
     "next_attempt_at",
     "payload",
     "provider_message_id",
     "provider_url",
     "published_at",
     "redacted_error",
     "state",
     "updated_at",
    ],
    reason: "Outbound publication queue state (attempts, idempotency keys, payloads, errors); queue machinery.",
  },

  // chat_sdk_state — upstream v2026.916.0 additions (classified during the 916.0 sync merge)
  {
    table: "chat_sdk_state",
    columns: [
     "company_id",
     "created_at",
     "endpoint_id",
     "expires_at",
     "id",
     "state_key",
     "updated_at",
     "value",
     "version",
    ],
    reason: "Provider SDK handshake scratch state with expiry, matched by state_key; transient protocol state, not authorization.",
  },

  // chat_teams_file_transfers — upstream v2026.916.0 additions (classified during the 916.0 sync merge)
  {
    table: "chat_teams_file_transfers",
    columns: [
     "aad_object_id",
     "attachment_id",
     "attempt_expires_at",
     "attempt_id",
     "authority_digest",
     "authorized_user_id",
     "bot_app_id",
     "byte_size",
     "comment_id",
     "company_id",
     "consent_message_id",
     "conversation_generation",
     "conversation_id",
     "created_at",
     "credential_fingerprint",
     "endpoint_id",
     "expires_at",
     "file_info_message_id",
     "filename",
     "id",
     "issue_id",
     "phase",
     "principal_id",
     "private_state",
     "provider_conversation_id",
     "provider_user_id",
     "publication_id",
     "reason",
     "response_activity_id",
     "response_digest",
     "runtime_generation",
     "sha256",
     "source_digest",
     "tenant_id",
     "token_sha256",
     "updated_at",
     "version",
    ],
    reason: "Teams file-transfer consent and transfer records. authorized_user_id and the digests record WHO consented and to WHAT bytes for audit; enforcement happens in the consent-message flow before the row is trusted, and no consumer reads these columns as a row-level authorization predicate.",
  },

  // connection_event_deliveries — upstream v2026.916.0 additions (classified during the 916.0 sync merge)
  {
    table: "connection_event_deliveries",
    columns: [
     "action",
     "attempts",
     "company_id",
     "created_at",
     "event",
     "id",
     "installation_id",
     "last_error",
     "normalized_payload",
     "processed_at",
     "provider",
     "provider_created_at",
     "provider_delivery_id",
     "repository_id",
     "status",
     "updated_at",
    ],
    reason: "GitHub connection webhook delivery queue (events, attempts, errors); queue machinery.",
  },

  // connection_grant_delegations — upstream v2026.916.0 additions (classified during the 916.0 sync merge)
  {
    table: "connection_grant_delegations",
    columns: [
     "agent_id",
     "company_id",
     "created_at",
     "created_by_user_id",
     "grant_id",
     "id",
    ],
    reason: "Audit of who created or delegated a grant; the grant's authority is the registered grant and member columns, not this provenance record.",
  },

  // connection_grant_members — upstream v2026.916.0 additions (classified during the 916.0 sync merge)
  {
    table: "connection_grant_members",
    columns: [
     "company_id",
     "created_at",
     "grant_id",
     "id",
    ],
    reason: "Membership-row bookkeeping (company, grant, timestamps); the binding that authorization resolves through (subject_id, subject_type) is registered above.",
  },

  // connection_intent_deliveries — upstream v2026.916.0 additions (classified during the 916.0 sync merge)
  {
    table: "connection_intent_deliveries",
    columns: [
     "company_id",
     "created_at",
     "delivered_at",
     "interaction_id",
     "next_attempt_at",
    ],
    reason: "Connection-intent delivery queue (interactions, timestamps); queue machinery.",
  },

  // email_endpoints — upstream v2026.916.0 additions (classified during the 916.0 sync merge)
  {
    table: "email_endpoints",
    columns: [
     "activation_at",
     "company_id",
     "endpoint_id",
     "last_sync_at",
     "sync_checkpoint",
     "webhook_id",
    ],
    reason: "Endpoint bookkeeping around the registered receive_mode/owned_api_key_id gates: activation/sync timestamps, webhook linkage, and the endpoint pointer.",
  },

  // email_messages — upstream v2026.916.0 additions (classified during the 916.0 sync merge)
  {
    table: "email_messages",
    columns: [
     "attachment_ids",
     "automatic",
     "company_id",
     "conversation_id",
     "direction",
     "endpoint_id",
     "envelope",
     "full_text",
     "id",
     "provider_message_id",
     "text",
     "timestamp",
    ],
    reason: "Inbound email content records (envelopes, texts, attachment ids); content storage, with trust enforced upstream of storage.",
  },

  // email_sends — upstream v2026.916.0 additions (classified during the 916.0 sync merge)
  {
    table: "email_sends",
    columns: [
     "actor",
     "company_id",
     "digest",
     "endpoint_id",
     "first_attempt_at",
     "outcome",
     "publication_id",
     "request",
    ],
    reason: "Outbound send records (actor, digest, outcome, request); audit of sends, not a gate.",
  },

  // heartbeat_runs — upstream v2026.916.0 additions (classified during the 916.0 sync merge)
  {
    table: "heartbeat_runs",
    columns: [
     "active_identity_context_id",
     "controller_boot_id",
     "controller_lease_expires_at",
     "execution_control_deadline_at",
     "execution_stage",
     "execution_status_delivery_id",
    ],
    reason: "Controller bookkeeping for run execution (boot ids, controller lease expiry, control deadlines, stage, delivery linkage). controller_lease_expires_at is a process-liveness lease over which controller process is active, not a row-mutation gate like pipeline_cases.lease_expires_at (registered); run authorization is enforced at check-in and by the registered run columns.",
  },

  // issue_attachments — upstream v2026.916.0 additions (classified during the 916.0 sync merge)
  {
    table: "issue_attachments",
    columns: [
     "originating_run_id",
    ],
    reason: "originating_run_id is a provenance pointer recorded for audit; run authority is enforced at run check-in, not by reading this column.",
  },

  // issue_comments — upstream v2026.916.0 additions (classified during the 916.0 sync merge)
  {
    table: "issue_comments",
    columns: [
     "client_request_id",
     "conversation_session_generation",
    ],
    reason: "Idempotency key (client_request_id) and conversation-session bookkeeping; the trust control on this table (source_trust) is registered.",
  },

  // issue_thread_interactions — upstream v2026.916.0 additions (classified during the 916.0 sync merge)
  {
    table: "issue_thread_interactions",
    columns: [
     "addressee_user_id",
     "origin_comment_ids",
     "source_identity_context_id",
    ],
    reason: "Interaction addressing and origin bookkeeping (addressee, origin comments, source identity context); delivery targeting, not authorization.",
  },

  // issues — upstream v2026.916.0 additions (classified during the 916.0 sync merge)
  {
    table: "issues",
    columns: [
     "continuation_identity_context_id",
     "conversation_agent_id",
     "conversation_boundary_comment_id",
     "conversation_session_generation",
     "conversation_state",
     "conversation_user_id",
     "origin_identity_context_id",
    ],
    reason: "Conversation state machine and identity-context pointers for the thread feature; the execution and trust controls on this table (source_trust, execution_policy, workspace columns) are registered.",
  },

  // managed_agent_profiles — upstream v2026.916.0 additions (classified during the 916.0 sync merge)
  {
    table: "managed_agent_profiles",
    columns: [
     "agent_version",
     "anthropic_agent_id",
     "beta_version",
     "company_id",
     "created_at",
     "default_max_list_cost_cents",
     "default_model",
     "display_name",
     "enabled",
     "environment_id",
     "id",
     "profile_key",
     "qualification",
     "qualified_at",
     "qualified_revision",
     "retention_acknowledged",
     "service",
     "updated_at",
    ],
    reason: "Profile inventory, qualification state, and billing defaults; the credential pin (api_key_secret_id) is registered. enabled gates whether a profile may be selected — an availability switch enforced at selection, not a row-level authorization predicate.",
  },

  // native_run_finalizations — upstream v2026.916.0 additions (classified during the 916.0 sync merge)
  {
    table: "native_run_finalizations",
    columns: [
     "control_deadline_at",
     "controller_boot_id",
     "controller_generation",
     "controller_pid",
     "controller_process_started_at",
     "recovery_history",
     "recovery_request_id",
     "recovery_state",
    ],
    reason: "Native runtime finalization bookkeeping (controller generation, pid, recovery state); recovery authority is enforced in the recovery service state machine, not by these telemetry columns.",
  },

  // provider_trace_records — upstream v2026.916.0 additions (classified during the 916.0 sync merge)
  {
    table: "provider_trace_records",
    columns: [
     "byte_count",
     "company_id",
     "created_at",
     "deleted_at",
     "digest",
     "expires_at",
     "frame_count",
     "id",
     "provider",
     "reason",
     "requested_by",
     "run_id",
     "status",
     "trace_ref",
     "updated_at",
    ],
    reason: "Provider trace storage with retention sweeps (expires_at drives cleanup); content is addressed by digest for debugging.",
  },

  // remote_agent_profiles — upstream v2026.916.0 additions (classified during the 916.0 sync merge)
  {
    table: "remote_agent_profiles",
    columns: [
     "company_id",
     "configuration",
     "created_at",
     "display_name",
     "enabled",
     "id",
     "profile_key",
     "qualification",
     "qualified_at",
     "qualified_revision",
     "retention_acknowledged",
     "service",
     "updated_at",
    ],
    reason: "Remote profile inventory and qualification state; same grounds as managed_agent_profiles minus the credential pin.",
  },

  // run_identity_contexts — upstream v2026.916.0 additions (classified during the 916.0 sync merge)
  {
    table: "run_identity_contexts",
    columns: [
     "accepted_at",
     "cause",
     "company_id",
     "correlation_id",
     "created_at",
     "github",
     "id",
     "message_id",
     "parent_context_id",
     "revision",
     "run_id",
     "status",
    ],
    reason: "Identity-context chain bookkeeping (revisions, correlation ids, message linkage, cause); the attribution predicate (responsible_user_id) is registered above.",
  },

  // tool_action_deliveries — upstream v2026.916.0 additions (classified during the 916.0 sync merge)
  {
    table: "tool_action_deliveries",
    columns: [
     "action_request_id",
     "company_id",
     "created_at",
     "delivered_at",
     "interaction_id",
     "issue_id",
    ],
    reason: "Delivery bookkeeping for tool action requests; the approval binding lives on tool_action_requests (registered).",
  },

  // tool_oauth_states — upstream v2026.916.0 additions (classified during the 916.0 sync merge)
  {
    table: "tool_oauth_states",
    columns: [
     "subject_agent_id",
    ],
    reason: "subject_agent_id is indexed for admin lookup of in-flight flows; rows are matched by the state token and swept by expiry, and no consumer reads it as an authorization predicate (code_verifier on this table is registered).",
  },

  // upstream v2026.1001.0 additions (classified during the 1001.0 sync merge)
  {
    table: "agents",
    columns: [
     "appearance",
    ],
    reason: "Display appearance metadata (avatar/colour). No authorization or execution path reads it.",
  },
  {
    table: "chat_conversations",
    columns: [
     "communication_guidance",
    ],
    reason: "Prompt guidance text for chat delivery. Content, not a control; no consumer reads it as a predicate.",
  },
  {
    table: "chat_endpoints",
    columns: [
     "communication_instructions",
    ],
    reason: "Operator-authored instruction text for an endpoint. Content, not a control; no consumer reads it as a predicate.",
  },
  {
    table: "chat_github_configurations",
    columns: [
     "company_id",
     "configuration",
     "created_at",
     "endpoint_id",
     "revision",
     "updated_at",
     "updated_by_user_id",
    ],
    reason: "Per-endpoint GitHub review configuration and its bookkeeping. In this release no server consumer reads these columns as an authorization predicate (only the schema and migration reference the table).",
  },
  {
    table: "chat_github_registrations",
    columns: [
     "company_id",
     "consumed_at",
     "created_at",
     "endpoint_id",
     "expires_at",
     "id",
     "state_hash",
     "status",
     "trusted_origin",
     "user_id",
    ],
    reason: "GitHub app registration handshake rows. In this release no server code reads the table (schema and migration only), so no column is evaluated as a predicate yet; revisit when a consumer lands.",
  },
  {
    table: "chat_github_reviews",
    columns: [
     "assessment",
     "check_id",
     "check_url",
     "company_id",
     "conclusion",
     "configuration_revision",
     "created_at",
     "delivery_id",
     "endpoint_id",
     "event",
     "head_sha",
     "id",
     "issue_id",
     "policy_snapshot",
     "publication_receipts",
     "pull_number",
     "repository",
     "repository_id",
     "run_id",
     "state",
     "summary_id",
     "summary_url",
     "updated_at",
    ],
    reason: "Review run records (check ids, URLs, assessment, receipts). Output/bookkeeping data; no consumer reads them as an authorization predicate.",
  },
  {
    table: "routine_triggers",
    columns: [
     "last_webhook_delivery",
    ],
    reason: "last_webhook_delivery is a display snapshot of the last inbound delivery; it is written for the UI and never compared in the admission check.",
  },
  {
    table: "routine_webhook_test_receipts",
    columns: [
     "company_id",
     "delivery_key_hash",
     "id",
     "received_at",
     "trigger_id",
    ],
    reason: "Webhook test-delivery receipts. delivery_key_hash only dedupes repeated test deliveries for one trigger; authentication of the delivery happens before the receipt is written.",
  },

  {
    table: "agent_instruction_heads",
    columns: [
     "agent_id",
     "company_id",
     "entry_file",
     "revision_id",
     "updated_at",
    ],
    reason: "Upstream agent-instruction versioning: pointer from an agent entry file to its current revision. Content bookkeeping; access is decided by the company/agent route authz, not by these columns.",
  },
  {
    table: "agent_instruction_revisions",
    columns: [
     "actor_agent_id",
     "actor_user_id",
     "agent_id",
     "base_revision_id",
     "byte_length",
     "company_id",
     "content_base64",
     "content_hash",
     "created_at",
     "entry_file",
     "id",
     "parent_revision_id",
     "responsible_user_id",
     "restored_from_revision_id",
     "source",
     "source_run_id",
    ],
    reason: "Upstream agent-instruction revision history (content, hashes, provenance actors). Stored data and audit provenance; no consumer reads these columns as an authorization predicate.",
  },
  {
    table: "agent_instruction_working_copies",
    columns: [
     "agent_id",
     "attempts",
     "base_hash",
     "base_revision_id",
     "candidate_base64",
     "candidate_hash",
     "company_id",
     "created_at",
     "entry_file",
     "error_code",
     "error_message",
     "execution_root",
     "local_root",
     "location",
     "next_attempt_at",
     "process_stopped_at",
     "receipt",
     "responsible_user_id",
     "run_id",
     "state",
     "updated_at",
    ],
    reason: "Upstream instruction working-copy sync state (candidate content, retry/backoff, error and receipt bookkeeping). Sync state only; authorization happens in the instruction routes before rows are written.",
  },
  {
    table: "browser_use_browsers",
    columns: [
     "company_id",
     "created_at",
     "expires_at",
     "id",
     "provider_browser_id",
     "session_id",
     "status",
    ],
    reason: "Upstream Browser Use provider browser records (provider ids, status, expiry). Provider bookkeeping; not an authorization predicate.",
  },
  {
    table: "browser_use_runs",
    columns: [
     "accounted_cents",
     "company_id",
     "created_at",
     "detached_until",
     "event_cursor",
     "events_drained",
     "heartbeat_run_id",
     "id",
     "invocation_id",
     "progress",
     "provider_run_id",
     "recovery_cursor",
     "result",
     "session_id",
     "status",
    ],
    reason: "Upstream Browser Use run accounting (cursors, progress, result, accounted cost). Output/accounting data; tool access is checked by the tool gateway before a run starts.",
  },
  {
    table: "browser_use_sessions",
    columns: [
     "agent_id",
     "company_id",
     "connection_id",
     "created_at",
     "error",
     "grant_id",
     "id",
     "idle_deadline",
     "issue_id",
     "lease_token",
     "lease_until",
     "next_poll_at",
     "provider_session_id",
     "status",
     "stop_requested",
     "updated_at",
    ],
    reason: "Upstream Browser Use session lifecycle (lease, poll and idle deadlines, provider ids, grant/connection references). The grant is validated by the tool gateway at session start. REVIEW: grant_id and lease_token are read by the session worker as fencing inputs and may act as security predicates; not yet audited, so posture registration is an open follow-up.",
  },
  {
    table: "browser_use_settings",
    columns: [
     "allowed_profile_ids",
     "company_id",
     "grant_id",
     "max_cost_usd",
    ],
    reason: "Upstream per-company Browser Use settings (grant, allowed profiles, cost cap). REVIEW: grant_id, allowed_profile_ids and max_cost_usd are policy inputs read by the Browser Use service and may act as security predicates; not yet audited, so posture registration is an open follow-up.",
  },
  {
    table: "chat_completion_deliveries",
    columns: [
     "attempts",
     "company_id",
     "created_at",
     "error",
     "id",
     "next_attempt_at",
     "response_comment_id",
     "status",
     "status_version",
     "target_run_id",
     "task_id",
    ],
    reason: "Upstream chat completion delivery outbox (status, attempts, target run, response comment). Delivery bookkeeping; not an authorization predicate.",
  },
  {
    table: "chat_task_handoffs",
    columns: [
     "agent_id",
     "company_id",
     "conversation_id",
     "created_at",
     "session_generation",
     "task_id",
    ],
    reason: "Upstream chat-to-task handoff mapping (conversation, task, agent, session generation). Routing data; authz is checked on the chat and issue routes.",
  },
  {
    table: "company_skill_source_entries",
    columns: [
     "company_id",
     "description",
     "error",
     "id",
     "inspection",
     "name",
     "path",
     "present",
     "selection",
     "skill_id",
     "source_id",
    ],
    reason: "Upstream skill-source scan results (paths, names, inspection output, selection). Discovery output; skill install is gated by the skill policy service.",
  },
  {
    table: "company_skill_sources",
    columns: [
     "company_id",
     "connection_id",
     "created_at",
     "enabled",
     "excluded_folders",
     "full_name",
     "id",
     "last_attempt_at",
     "last_error",
     "last_scan_commit",
     "last_success_at",
     "lease_expires_at",
     "lease_token",
     "repository_id",
     "repository_url",
     "revision",
     "tracking_ref",
    ],
    reason: "Upstream company skill sources (repository, tracking ref, scan lease and status). Sync bookkeeping; the connection is authorized when the source is created, and lease_token only fences scanners.",
  },
  {
    table: "issues",
    columns: [
     "title_needs_generation",
    ],
    reason: "title_needs_generation is a UI/automation flag that asks for a generated title; it never gates access.",
  },
  {
    table: "runner_api_response_reservations",
    columns: [
     "asset_id",
     "company_id",
     "created_at",
     "id",
     "reserved_bytes",
     "run_id",
    ],
    reason: "Upstream runner API response byte reservations (asset, reserved bytes). Quota bookkeeping for response storage; not an authorization predicate.",
  },
  {
    table: "ai_connection_pools",
    columns: [
     "company_id",
     "config",
     "created_at",
     "id",
     "plugin_key",
     "revision",
     "updated_at",
    ],
    reason: "Upstream AI connection router pool config (plugin key, config, revision). Routing selection bookkeeping; the pool's member authorization is checked per member at selection time, not read from these columns.",
  },
  {
    table: "ai_connection_router_cursors",
    columns: [
     "company_id",
     "last_member_id",
     "pool_id",
     "version",
    ],
    reason: "Upstream round-robin router cursor (pool, last member, version). Fairness bookkeeping only; never an authorization predicate.",
  },
  {
    table: "ai_connection_task_pins",
    columns: [
     "agent_id",
     "company_id",
     "created_at",
     "id",
     "member",
     "pool_id",
     "selection",
     "task_key",
    ],
    reason: "Upstream task-to-member pin (task key, member, selection). A routing preference re-validated against the authorized member list on use; not itself a grant.",
  },
  {
    table: "mcp_event_admissions",
    columns: [
     "company_id",
     "created_at",
     "expires_at",
     "finished_at",
     "grant_id",
     "id",
     "reserves_subscription",
     "subscription_id",
    ],
    reason: "Upstream MCP event admission slots (subscription, grant, reservation flags, timestamps). Concurrency/quota accounting; the subscription and grant rows carry the authorization state.",
  },
  {
    table: "mcp_event_deliveries",
    columns: [
     "activity_id",
     "attempts",
     "event",
     "finished_at",
     "id",
     "next_attempt_at",
     "outcome",
     "subscription_id",
    ],
    reason: "Upstream MCP event delivery ledger (activity, attempts, outcome, retry time). Delivery bookkeeping; not read as an authorization predicate.",
  },
  {
    table: "mcp_event_subscriptions",
    columns: [
     "arguments",
     "company_id",
     "delivery_material",
     "grant_id",
     "id",
     "name",
     "scanned_at",
     "starts_at",
     "task_id",
     "verified_at",
    ],
    reason: "Upstream MCP event subscription shape (name, arguments, delivery material, company, task, grant, timestamps). Identity and scheduling data; the enforcing values stopped_at and expires_at are registered.",
  },
  {
    table: "mcp_mutation_receipts",
    columns: [
     "arguments_hash",
     "company_id",
     "created_at",
     "grant_id",
     "id",
     "operation",
     "request_id",
     "result",
     "status",
     "user_id",
    ],
    reason: "Upstream MCP mutation idempotency receipts (arguments hash, operation, result, status). Replay-dedupe records written after authorization; not read as a predicate.",
  },
  {
    table: "mcp_oauth_clients",
    columns: [
     "created_at",
     "grant_types",
     "id",
     "name",
     "redirect_uris",
     "registration_source_hash",
    ],
    reason: "Upstream dynamic client registrations (name, redirect URIs, grant types, source hash). Redirect URIs are exact-matched at authorization time; the registry is public-client metadata, not a grant.",
  },
  {
    table: "mcp_oauth_device_requests",
    columns: [
     "client_id",
     "created_at",
     "device_code_hash",
     "grant_id",
     "id",
     "interval_seconds",
     "next_poll_at",
     "requested_company_id",
     "resource",
     "scopes",
     "source_hash",
     "user_code_hash",
    ],
    reason: "Upstream device-flow request shape (hashed device/user codes, client, resource, scopes, poll timing). Hashes and pacing data; the enforcing values status and expires_at are registered.",
  },
  {
    table: "mcp_oauth_grants",
    columns: [
     "client_id",
     "company_id",
     "created_at",
     "id",
     "resource",
     "user_id",
    ],
    reason: "Upstream OAuth grant identity (client, company, user, resource, created_at). Binding identifiers; the enforcing values revoked_at and scopes are registered.",
  },
  {
    table: "mcp_oauth_metadata_admissions",
    columns: [
     "expires_at",
     "id",
     "source_hash",
    ],
    reason: "Upstream metadata-fetch admission slots (source hash, expiry). Anti-abuse rate accounting for client metadata fetches; not an authorization predicate.",
  },
  {
    table: "mcp_oauth_requests",
    columns: [
     "challenge",
     "client_id",
     "code_hash",
     "created_at",
     "decided_at",
     "grant_id",
     "id",
     "redirect_uri",
     "requested_company_id",
     "resource",
     "scopes",
     "state",
    ],
    reason: "Upstream authorization request shape (PKCE challenge, hashed code, client, redirect, resource, scopes, state). Protocol parameters validated at redemption; the single-use and expiry markers consumed_at and expires_at are registered.",
  },
  {
    table: "mcp_oauth_tokens",
    columns: [
     "created_at",
     "grant_id",
     "id",
     "kind",
     "token_hash",
    ],
    reason: "Upstream token rows (hashed token, kind, grant, created_at). Lookup keys; the enforcing values expires_at and used_at are registered.",
  },
  {
    table: "resource_lifecycle_events",
    columns: [
     "action",
     "company_id",
     "created_at",
     "id",
     "resource_id",
     "resource_type",
    ],
    reason: "Upstream resource lifecycle event feed (resource type/id, action, company, created_at). Append-only event data for hooks; never an authorization predicate.",
  },
  {
    table: "tool_connection_app_snapshots",
    columns: [
     "accounts",
     "checked_at",
     "company_id",
     "connection_id",
     "credential_key",
     "error_at",
     "id",
     "status",
     "toolkit",
     "user_id",
    ],
    reason: "Upstream aggregator-managed account snapshots (connection, credential key, account metadata). Sync-derived display and grouping data; account access is authorized by the connection credential, not by these columns.",
  },
  {
    table: "tool_connection_app_syncs",
    columns: [
     "checked",
     "company_id",
     "connection_id",
     "credential_key",
     "failed",
     "id",
     "last_completed_at",
     "lease_id",
     "status",
     "total",
     "updated_at",
     "user_id",
    ],
    reason: "Upstream aggregator sync progress (status, counters, lease, timestamps). Job bookkeeping; lease_id only fences concurrent syncs.",
  },
  {
    table: "tool_connections",
    columns: [
     "agent_instructions",
    ],
    reason: "agent_instructions is saved free-text delivered to authorized agent turns; it is content, not an access gate, and delivery is authorized separately.",
  },
  {
    table: "accounting_runtime_baselines",
    columns: ["agent_id", "cached_input_tokens", "company_id", "cost_cents", "created_at", "input_tokens", "output_tokens"],
    reason: "Token/cost accounting baseline counters; metrics, not read as an authorization or execution gate.",
  },
  {
    table: "agent_commentary",
    columns: ["agent_id", "body", "company_id", "created_at", "id", "idempotency_key", "issue_id", "kind", "payload_hash", "run_id"],
    reason: "Agent-authored commentary content and idempotency/audit metadata; content, not an access gate (visibility inherits from the issue).",
  },
  {
    table: "agent_identity_keys",
    columns: ["agent_id", "algorithm", "company_id", "created_at", "key_id"],
    reason: "Non-predicate columns of agent_identity_keys: identifiers, timestamps and bookkeeping; the gating columns of this table are registered in SECURITY_POSTURE_COLUMNS.",
  },
  {
    table: "agents",
    columns: ["lifecycle_error", "lifecycle_operation", "lifecycle_version"],
    reason: "Non-predicate columns of agents: identifiers, timestamps and bookkeeping; the gating columns of this table are registered in SECURITY_POSTURE_COLUMNS.",
  },
  {
    table: "ai_subscription_connections",
    columns: ["company_id", "connection_id", "id", "subscription_id"],
    reason: "Non-predicate columns of ai_subscription_connections: identifiers, timestamps and bookkeeping; the gating columns of this table are registered in SECURITY_POSTURE_COLUMNS.",
  },
  {
    table: "ai_subscription_prices",
    columns: ["amount_cents", "cadence", "company_id", "currency", "effective_at", "id", "plan", "revision", "source", "source_url", "status", "subscription_id"],
    reason: "Price catalogue data for cost display/estimation; not an authorization input.",
  },
  {
    table: "ai_subscriptions",
    columns: ["account_key", "company_id", "created_at", "detected_plan", "id", "last_checked_at", "merged_into_id", "name", "observed_at", "provider", "refresh_status", "revision"],
    reason: "Non-predicate columns of ai_subscriptions: identifiers, timestamps and bookkeeping; the gating columns of this table are registered in SECURITY_POSTURE_COLUMNS.",
  },
  {
    table: "billing_invoice_lines",
    columns: ["amount_cents", "company_id", "cost_event_id", "external_id", "id", "invoice_id", "kind", "model", "occurred_at", "pricing", "provider_request_id", "run_id"],
    reason: "Imported invoice line data; accounting record only.",
  },
  {
    table: "billing_invoices",
    columns: ["biller", "company_id", "created_at", "currency", "external_id", "id", "imported_by", "receipt_hash"],
    reason: "Imported invoice header data; accounting record only.",
  },
  {
    table: "budget_policies",
    columns: ["enforcement_delivered_version", "enforcement_version"],
    reason: "Non-predicate columns of budget_policies: identifiers, timestamps and bookkeeping; the gating columns of this table are registered in SECURITY_POSTURE_COLUMNS.",
  },
  {
    table: "budget_reservations",
    columns: ["agent_id", "company_id", "created_at", "decision_invocation_id", "fast_response_request_id", "id", "project_id", "provider_started_at", "run_id"],
    reason: "Non-predicate columns of budget_reservations: identifiers, timestamps and bookkeeping; the gating columns of this table are registered in SECURITY_POSTURE_COLUMNS.",
  },
  {
    table: "chat_github_registrations",
    columns: ["app_name", "handoff", "owner_login", "owner_type"],
    reason: "GitHub app registration display/handoff metadata; credentials are referenced elsewhere (secret bindings).",
  },
  {
    table: "chat_slack_registrations",
    columns: ["app_id", "bot_user_id", "callback_uri", "client_id", "company_id", "created_at", "created_by_user_id", "endpoint_id", "error_code", "manifest", "manifest_hash", "request_id", "updated_at"],
    reason: "Non-predicate columns of chat_slack_registrations: identifiers, timestamps and bookkeeping; the gating columns of this table are registered in SECURITY_POSTURE_COLUMNS.",
  },
  {
    table: "chat_voice_callbacks",
    columns: ["company_id", "endpoint_id", "id", "updated_at", "user_id"],
    reason: "Non-predicate columns of chat_voice_callbacks: identifiers, timestamps and bookkeeping; the gating columns of this table are registered in SECURITY_POSTURE_COLUMNS.",
  },
  {
    table: "chat_voice_inbound_calls",
    columns: ["company_id", "created_at", "endpoint_id", "generation", "id", "intake_issue_id", "provider_session_id", "request_fingerprint", "requested_issue_id", "session_id", "updated_at"],
    reason: "Non-predicate columns of chat_voice_inbound_calls: identifiers, timestamps and bookkeeping; the gating columns of this table are registered in SECURITY_POSTURE_COLUMNS.",
  },
  {
    table: "chat_voice_phone_lines",
    columns: ["company_id", "endpoint_id", "provider_number_id", "updated_at"],
    reason: "Non-predicate columns of chat_voice_phone_lines: identifiers, timestamps and bookkeeping; the gating columns of this table are registered in SECURITY_POSTURE_COLUMNS.",
  },
  {
    table: "chat_voice_replies",
    columns: ["company_id", "created_at", "cursor", "delivered_at", "id", "publication_id", "session_id", "spoken_at"],
    reason: "Reply delivery cursor/timestamps; delivery bookkeeping.",
  },
  {
    table: "chat_voice_reports",
    columns: ["attempts", "company_id", "cost_micro_usd", "duration_seconds", "next_check_at", "provider_updated_at", "session_id", "status", "transcript", "updated_at"],
    reason: "Post-call report/transcript/cost data; retry bookkeeping, not a gate.",
  },
  {
    table: "chat_voice_sessions",
    columns: ["caller_id", "company_id", "conversation_id", "created_at", "ended_at", "endpoint_id", "error_code", "generation", "id", "idempotency_key", "issue_id", "provider_session_id", "reply_cursor", "request_fingerprint", "updated_at"],
    reason: "Non-predicate columns of chat_voice_sessions: identifiers, timestamps and bookkeeping; the gating columns of this table are registered in SECURITY_POSTURE_COLUMNS.",
  },
  {
    table: "chat_voice_tool_calls",
    columns: ["company_id", "created_at", "delivery_id", "fingerprint", "id", "provider_tool_call_id", "response", "session_id", "tool", "webhook_id"],
    reason: "Idempotency/response log for tool calls; authorization is by the session tool_token_hash, which is registered.",
  },
  {
    table: "company_decision_models",
    columns: ["company_id", "model", "provider", "updated_at"],
    reason: "Non-predicate columns of company_decision_models: identifiers, timestamps and bookkeeping; the gating columns of this table are registered in SECURITY_POSTURE_COLUMNS.",
  },
  {
    table: "company_fast_responses",
    columns: ["company_id", "model", "provider", "updated_at"],
    reason: "Non-predicate columns of company_fast_responses: identifiers, timestamps and bookkeeping; the gating columns of this table are registered in SECURITY_POSTURE_COLUMNS.",
  },
  {
    table: "cost_adjustments",
    columns: ["actor_id", "company_id", "corrected_cents", "cost_event_id", "created_at", "id", "idempotency_key", "invoice_line_id", "previous_cents", "previous_pricing", "previous_status", "pricing", "reason", "receipt_hash"],
    reason: "Append-only cost correction audit record.",
  },
  {
    table: "cost_events",
    columns: ["idempotency_key", "pricing_provenance", "provider_request_id", "receipt_hash", "reported_cost_cents", "responsible_user_id", "subscription_id", "usage_kind"],
    reason: "Cost/usage attribution and idempotency metadata; accounting only.",
  },
  {
    table: "decision_invocations",
    columns: ["actor_id", "actor_type", "agent_id", "company_id", "connection_id", "cost_event_id", "duration_ms", "error_code", "feature", "finished_at", "grant_id", "id", "identity_context_id", "input_tokens", "issue_id", "model", "output_tokens", "project_id", "provider", "provider_request_id", "question_types", "responsible_user_id", "run_id", "started_at", "status"],
    reason: "Audit log of decision-model invocations; the gating columns live in company_decision_models.",
  },
  {
    table: "dot_agent_bindings",
    columns: ["agent_id", "company_id", "created_at", "dot_url", "id", "operator_id", "ready_at", "updated_at"],
    reason: "Non-predicate columns of dot_agent_bindings: identifiers, timestamps and bookkeeping; the gating columns of this table are registered in SECURITY_POSTURE_COLUMNS.",
  },
  {
    table: "dot_mailbox_items",
    columns: ["assignment_id", "binding_id", "company_id", "created_at", "id", "kind", "references", "source_event_id"],
    reason: "Non-predicate columns of dot_mailbox_items: identifiers, timestamps and bookkeeping; the gating columns of this table are registered in SECURITY_POSTURE_COLUMNS.",
  },
  {
    table: "dot_runner_assignments",
    columns: ["accepted_at", "agent_id", "binding_id", "catalog_digest", "company_id", "created_at", "id", "last_activity_at", "normalized_session_id", "projection", "revision", "run_id", "settled_at", "turn_id"],
    reason: "Non-predicate columns of dot_runner_assignments: identifiers, timestamps and bookkeeping; the gating columns of this table are registered in SECURITY_POSTURE_COLUMNS.",
  },
  {
    table: "dot_runner_operations",
    columns: ["assignment_id", "command", "company_id", "created_at", "digest", "id", "outcome", "request_id", "source_event_id", "status", "updated_at"],
    reason: "Operation log with idempotency digests; fencing is done by registered dot_runner_assignments generation columns.",
  },
  {
    table: "fast_response_requests",
    columns: ["accepted_at", "agent_id", "comment_id", "company_id", "conversation_id", "cost_event_id", "delivery_id", "duration_ms", "endpoint_id", "error_code", "finished_at", "id", "input_tokens", "issue_id", "model", "output_tokens", "project_id", "provider", "provider_request_id", "publication_status", "responsible_user_id", "session_generation", "source_comment_id", "source_key", "started_at", "status"],
    reason: "Non-predicate columns of fast_response_requests: identifiers, timestamps and bookkeeping; the gating columns of this table are registered in SECURITY_POSTURE_COLUMNS.",
  },
  {
    table: "finance_events",
    columns: ["idempotency_key", "receipt_hash"],
    reason: "Idempotency/receipt hash for ledger events; accounting only.",
  },
  {
    table: "heartbeat_runs",
    columns: ["accounting_attempt_count", "accounting_last_attempt_at", "accounting_last_error", "accounting_projection_version", "cost_accounted_at", "cost_accounting_pending", "issue_id", "scope_kind"],
    reason: "Cost-accounting retry bookkeeping and scope tagging; not read as an execution gate.",
  },
  {
    table: "issue_access_grants",
    columns: ["created_at", "granted_by_agent_id", "granted_by_user_id", "id", "issue_id", "source"],
    reason: "Non-predicate columns of issue_access_grants: identifiers, timestamps and bookkeeping; the gating columns of this table are registered in SECURITY_POSTURE_COLUMNS.",
  },
  {
    table: "issue_comments",
    columns: ["fast_response_request_id", "origin"],
    reason: "Origin tag and link to a fast-response request; display/provenance only.",
  },
  {
    table: "mcp_attachment_uploads",
    columns: ["arguments_hash", "attachment_id", "byte_size", "company_id", "content_type", "created_at", "id", "original_filename", "request_id", "storage_provider", "task_id"],
    reason: "Non-predicate columns of mcp_attachment_uploads: identifiers, timestamps and bookkeeping; the gating columns of this table are registered in SECURITY_POSTURE_COLUMNS.",
  },
  {
    table: "mcp_event_deliveries",
    columns: ["mailbox_item_id"],
    reason: "Delivery bookkeeping reference.",
  },
  {
    table: "mcp_event_subscriptions",
    columns: ["binding_id"],
    reason: "Subscription reference to a binding; authorization is on the binding.",
  },
  {
    table: "mcp_file_tickets",
    columns: ["attachment_id", "company_id", "created_at"],
    reason: "Non-predicate columns of mcp_file_tickets: identifiers, timestamps and bookkeeping; the gating columns of this table are registered in SECURITY_POSTURE_COLUMNS.",
  },
  {
    table: "plugin_lifecycle_acknowledgments",
    columns: ["acknowledged_at", "event_id", "plugin_id"],
    reason: "Acknowledgment audit timestamps.",
  },
  {
    table: "project_access_members",
    columns: ["company_id", "created_at", "id", "project_id"],
    reason: "Non-predicate columns of project_access_members: identifiers, timestamps and bookkeeping; the gating columns of this table are registered in SECURITY_POSTURE_COLUMNS.",
  },
  {
    table: "provider_billing_snapshots",
    columns: ["account_id", "amount_cents", "company_id", "day", "id", "provider", "revision", "scope_id", "updated_at"],
    reason: "Provider billing snapshot data; reporting only.",
  },
  {
    table: "run_usage_receipts",
    columns: ["company_id", "complete", "created_at", "id", "receipt_hash", "receipt_json", "received_at", "run_id", "sequence", "source_id"],
    reason: "Usage receipt records and hashes; accounting only.",
  },
  {
    table: "user_company_preferences",
    columns: ["company_id", "created_at", "id", "primary_agent_id", "primary_agent_initialized", "updated_at", "user_id"],
    reason: "UI preference (primary agent selection); not an authorization input.",
  },
  {
    table: "agent_file_roots",
    columns: ["agent_id", "company_id", "entries", "generation", "updated_at"],
    reason: "Reviewed (PLA-13849), v2026.1117.0 sync addition: Per-agent managed file-tree head. Read as a (company_id, agent_id) lookup key and as a content-hash source for instruction change detection (agent-instructions.ts getManagedEntryFingerprint, agent-file-maintenance.ts); no access decision reads these columns. The company_id/agent_id keys are the tenancy-key rule shape deferred in doc/SECURITY-POSTURE-COLUMN-SWEEP.md.",
  },
  {
    table: "agents",
    columns: ["harness_verified_at", "harness_verified_digest"],
    reason: "Reviewed (PLA-13849), v2026.1117.0 sync addition: Verification pass cache. agent-harness-verification.ts skips the harness test only when the stored digest equals a digest recomputed from the current adapter config, account and runner, so a constant flatten never matches and NULL forces a re-test (fails closed). Both columns are stripped from public agent output (lib/agent-records.ts).",
  },
  {
    table: "budget_evaluation_work",
    columns: ["agent_id", "company_id", "created_at", "id", "project_id"],
    reason: "Reviewed (PLA-13849), v2026.1117.0 sync addition: Queue of pending budget re-evaluations (budgets.ts drains and deletes rows). Read for scheduling and company scoping only; the enforcement columns live on budget_policies and are registered.",
  },
  {
    table: "budget_policies",
    columns: ["evaluation_version"],
    reason: "Reviewed (PLA-13849), v2026.1117.0 sync addition: evaluation_version is a counter bumped to invalidate cached evaluations (budgets.ts), never compared against a limit. The enforcement columns of budget_policies (is_active, hard_stop_enabled, amount, ...) are registered.",
  },
  {
    table: "budget_resume_claims",
    columns: ["claimed_at", "company_id", "created_at", "incident_id", "reason", "request_id", "run_id", "settled_at", "state"],
    reason: "Reviewed (PLA-13849), v2026.1117.0 sync addition: Delivery state machine of a budget-resume continuation (budget-resume-continuation.ts): state, claimed_at and run_id gate idempotent delivery and stale-claim retry only. The attribution columns actor_user_id and actor_source are registered separately.",
  },
  {
    table: "chat_voice_inbound_calls",
    columns: ["cleanup_confirmed_at", "cleanup_next_attempt_at"],
    reason: "Reviewed (PLA-13849), v2026.1117.0 sync addition: Cleanup and retention bookkeeping of inbound voice calls (voice-inbound-cleanup.ts, voice-inbound-retention.ts): when to retry session teardown and when a call row may be pruned. The provider-account binding provider_account_id is registered separately.",
  },
  {
    table: "company_skill_mutation_receipts",
    columns: ["company_id", "created_at", "fingerprint", "key", "response", "skill_id", "version_id"],
    reason: "Reviewed (PLA-13849), v2026.1117.0 sync addition: Idempotency receipt for skill mutations, always read by (company_id, key) (routes/company-skills.ts); it replays a stored response to a retry of the same company's request and carries no authorization input.",
  },
  {
    table: "company_skill_repository_snapshots",
    columns: ["maintenance_at", "migration_at", "restore", "restore_retry_at", "storage", "upload"],
    reason: "Reviewed (PLA-13849), v2026.1117.0 sync addition: Storage, upload, restore and maintenance bookkeeping for skill package snapshots (managed-skill-content.ts, skill-package-store.ts, skill-package-work.ts). The import trust gate reads company_skill_policies (registered), not these columns.",
  },
  {
    table: "company_skill_versions",
    columns: ["migration_at", "package_file_map", "package_snapshot_id"],
    reason: "Reviewed (PLA-13849), v2026.1117.0 sync addition: Content-addressing pointers (package snapshot, file map) and a migration timestamp for a skill version (company-skills.ts, managed-skill-content.ts). Trust and sharing decisions are not read from them.",
  },
  {
    table: "controller_instances",
    columns: ["boot_id", "epoch", "fenced_at", "fenced_by_epoch", "lease_expires_at", "pid", "process_space", "renewed_at", "started_at", "stopped_at"],
    reason: "Reviewed (PLA-13849), v2026.1117.0 sync addition: Boot lease and fence liveness record used to recover background work orphaned by a crashed server (controller-instance-lease.ts). A flatten stalls or duplicates background work; no authorization, credential or egress decision reads it. Judgment call: a fenced boot exits on its next renewal, so fenced_at is treated as split-brain liveness, not as a revoked credential.",
  },
  {
    table: "cost_adjustments",
    columns: ["previous_usage_json"],
    reason: "Reviewed (PLA-13849), v2026.1117.0 sync addition: Prior usage snapshot kept for accounting corrections (accounting-corrections.ts); spend enforcement reads budget_policies, which is registered.",
  },
  {
    table: "cost_events",
    columns: ["reported_usage_json"],
    reason: "Reviewed (PLA-13849), v2026.1117.0 sync addition: Provider-reported usage snapshot kept for accounting corrections (accounting-corrections.ts); spend enforcement reads budget_policies, which is registered.",
  },
  {
    table: "execution_admission_project_charges",
    columns: ["admission_id", "company_id", "project_id"],
    reason: "Reviewed (PLA-13849), v2026.1117.0 sync addition: Per-project charge ledger of the concurrency admission module (modules/execution-admission/adapters/postgres.ts). It meters a concurrency quota, which is an availability and cost control, not an authorization decision (same class as routines.concurrency_policy in the sweep doc).",
  },
  {
    table: "execution_admissions",
    columns: ["admitted_project_ids", "attempt", "company_id", "context_revision", "created_at", "id", "primary_project_id", "run_id", "settled_at", "settlement_id"],
    reason: "Reviewed (PLA-13849), v2026.1117.0 sync addition: Concurrency admission ledger (modules/execution-admission/adapters/postgres.ts): which projects a run was admitted against and the settlement of that charge. It meters a concurrency quota, not an access decision.",
  },
  {
    table: "execution_workspace_snapshots",
    columns: ["byte_size", "company_id", "created_at", "delete_after", "epoch", "execution_workspace_id", "format", "generation", "id", "key", "last_error", "manifest_digest", "metadata", "object_key", "parent_snapshot_id", "sha256", "source_operation_id", "source_run_id", "status", "updated_at"],
    reason: "Reviewed (PLA-13849), v2026.1117.0 sync addition: Remote workspace snapshot lifecycle: status, epoch, generation and source_run_id are compared as optimistic fences for commit, retention and recovery (remote-workspaces.ts, remote-workspace-snapshot-retention.ts, workspace-recovery-receipt.ts); sha256, manifest_digest and object_key are integrity and storage metadata. None is read as an authorization decision; company_id is a tenancy key.",
  },
  {
    table: "heartbeat_runs",
    columns: ["controller_process", "legacy_process_settlement", "process_host_hash"],
    reason: "Reviewed (PLA-13849), v2026.1117.0 sync addition: Process ownership and settlement proof used for crash recovery (legacy-process-settlement.ts, recovery/ownership-registry.ts). Liveness bookkeeping only; run authorization reads other columns.",
  },
  {
    table: "issue_thread_interaction_idempotency_keys",
    columns: ["company_id", "created_at", "id", "idempotency_key", "interaction_id", "issue_id"],
    reason: "Reviewed (PLA-13849), v2026.1117.0 sync addition: Idempotency alias lookup for thread interactions, always scoped by (company_id, issue_id) (issue-thread-interactions.ts). It dedupes retries; it does not grant access.",
  },
  {
    table: "issues",
    columns: ["origin_issue_id"],
    reason: "Reviewed (PLA-13849), v2026.1117.0 sync addition: origin_issue_id is audit provenance (documented as never read for hierarchy or authorization in issues.ts). It is read in routes/issues.ts:4076 (resolveVisibleIssueCreationSource), and only after decideIssueAccess(issue:read) on the source issue passes, so a rewrite cannot widen disclosure; creation records only a public origin.",
  },
  {
    table: "mcp_oauth_client_changes",
    columns: ["client_id"],
    reason: "Reviewed (PLA-13979): client_id is the primary key of the outbox (one row per client). A constant flatten aborts on the primary key for any instance with two pending changes, so it cannot silently rewrite rows. The decision-carrying columns (operation, revision) are registered posture columns.",
  },
  {
    table: "mcp_oauth_client_mirror_state",
    columns: ["id"],
    reason: "Reviewed (PLA-13979): id is the singleton key, pinned to 'public' by the mcp_client_mirror_singleton check constraint, so a flatten cannot change it. The state columns (enabled, remote_responsibility, receipt, revision, device_cutover_*) are registered posture columns.",
  },
  {
    table: "mcp_oauth_device_requests",
    columns: ["ingress_owner"],
    reason: "Reviewed (PLA-13849), v2026.1117.0 sync addition: ingress_owner is written at device-code creation (public-mcp/oauth.ts) and read only by the idle-drain checks (idle-device-cutover.ts, idle-device-status.ts) to decide which legacy device requests must drain; the authorize and token paths do not read it.",
  },
  {
    table: "native_harness_backups",
    columns: ["company_id", "created_at", "id", "issue_id", "manifest_sha256", "reference", "run_id", "scope_digest", "status", "updated_at"],
    reason: "Reviewed (PLA-13849), v2026.1117.0 sync addition: Native harness backup lifecycle. Lookups are keyed (company_id, scope_digest) with status 'current' (native-harness-backup-*.ts); the partial unique index native_harness_backups_current_idx on (company_id, scope_digest) where status='current' makes a constant flatten of scope_digest abort for any company with two current backups. Not an authorization decision.",
  },
  {
    table: "native_provider_artifact_references",
    columns: ["artifact_id", "backup_id", "company_id", "created_at", "id", "run_id"],
    reason: "Reviewed (PLA-13849), v2026.1117.0 sync addition: Reference-count rows pinning a native provider artifact to a run or backup (native-provider-artifacts.ts), scoped by company_id. Retention bookkeeping only.",
  },
  {
    table: "native_provider_artifacts",
    columns: ["closure_digest", "company_id", "created_at", "descriptor", "id", "reference", "status", "updated_at", "upload_token"],
    reason: "Reviewed (PLA-13849), v2026.1117.0 sync addition: Native provider artifact lifecycle (native-provider-artifacts.ts). upload_token is a per-attempt compare-and-swap nonce generated and held in process memory (randomUUID at line 161, compared at the commit step), not a bearer credential handed to a client; closure_digest and reference are content metadata.",
  },
  {
    table: "native_run_finalizations",
    columns: ["controller_host_hash", "lease_holder"],
    reason: "Reviewed (PLA-13849), v2026.1117.0 sync addition: Finalizer lease proof (native-token-lease-settlement.ts, native-accepted-result-lease-settlement.ts): lease_holder and controller_host_hash identify which process owns a lease so a dead owner can be settled. Liveness bookkeeping, not an authorization decision.",
  },
  {
    table: "native_runner_checkpoints",
    columns: ["company_id", "issue_id", "material", "part", "run_id", "updated_at"],
    reason: "Reviewed (PLA-13849), v2026.1117.0 sync addition: Native runner checkpoint store keyed (company_id, issue_id, run_id, part) (native-runner-checkpoint.ts, native-harness-backup-expiration.ts). Resume and retention state. The material column holds AEAD ciphertext of the runner state; its header part can also hold a plaintext retirement marker that is a deny gate (native-runner-checkpoint-retirement.ts:12, native-runner-checkpoint.ts:136 and :228). A flatten removes the marker, but decrypt then fails, so the checkpoint cannot be resumed: it fails closed.",
  },
  {
    table: "project_task_execution_policies",
    columns: ["company_id", "created_at", "max_concurrent_tasks", "project_id", "updated_at"],
    reason: "Reviewed (PLA-13849), v2026.1117.0 sync addition: Per-project concurrency cap read by the admission policy (modules/execution-admission/application/policy.ts). A concurrency quota is an availability and cost control, not an authorization decision (same class as routines.concurrency_policy in the sweep doc).",
  },
  {
    table: "routine_runs",
    columns: ["created_by_run_id"],
    reason: "Reviewed (PLA-13849), v2026.1117.0 sync addition: created_by_run_id is provenance echoed by routines.ts and task-creation-provenance.ts; no access decision reads it.",
  },
  {
    table: "sandbox_creation_operations",
    columns: ["company_id", "created_at", "environment_id", "execution_workspace_id", "id", "issue_id", "lease_id", "next_attempt_at", "original_environment_id", "provider", "request_key", "run_id", "state", "updated_at"],
    reason: "Reviewed (PLA-14190), v2026.1117.0 sync addition: intent-record bookkeeping of a sandbox creation (state, retry schedule, run and lease links, provider copy used for the cleanup lease), read by reconcile and cleanup (sandbox-creation-operations.ts, environments.ts, sandbox-creation-intent-settlement.ts); no access decision reads these columns. Creation is authorized before the row is written (assertEnvironmentCompanyBinding), but recovery does read the stored row again: it re-resolves the secret refs in config and sends them to the plugin worker named by plugin_id and driver_key (environment-runtime.ts, around lines 4176-4207), guarded by the credential hashes in metadata (around lines 4208-4212). Those four columns are registered posture columns. company_id is a tenancy key used as a scoping filter.",
  },
  {
    table: "skill_package_deletions",
    columns: ["archive_key", "company_id", "delete_after", "id", "manifest_key", "provider"],
    reason: "Reviewed (PLA-13849), v2026.1117.0 sync addition: Retention queue of skill package objects awaiting deletion (skill-package-maintenance.ts, skill-package-work.ts); it gates a janitor, not access.",
  },
  {
    table: "status_cards",
    columns: ["next_eval_reason"],
    reason: "Reviewed (PLA-13849), v2026.1117.0 sync addition: next_eval_reason is a scheduling hint for the status card evaluator (status-cards.ts, status-card-idle-schedule.ts).",
  },
  {
    table: "user_workspace_preferences",
    columns: ["classic_workspace_enabled", "coordinator_workspace_enabled", "created_at", "id", "updated_at", "user_id"],
    reason: "Reviewed (PLA-13849), v2026.1117.0 sync addition: Per-user workspace layout preference (classic versus coordinator) read by workspace-preferences.ts; a UI toggle with no access input.",
  },
  // --- upstream v2026.1207.0 sync: reviewed (PLA-14539) ---
  {
    table: "agent_setup_progress",
    columns: ["company_id", "created_at", "created_by_user_id", "id", "items", "purpose", "subject_id", "summary", "update_count", "updated_at"],
    reason: "Reviewed (PLA-14539), v2026.1207.0 sync addition: Progress content shown to the setup UI (items, purpose, subject, summary, update counter, timestamps, creator, tenant key); access is decided by token_hash, expires_at and status, which are registered.",
  },
  {
    table: "automatic_run_brakes",
    columns: ["company_id", "next_creation_at", "next_probe_at", "opened_at", "probe_run_id", "probe_successes", "reason", "release_window_started_at", "release_window_starts", "state_changed_at", "updated_at"],
    reason: "Reviewed (PLA-14539), v2026.1207.0 sync addition: Probe scheduling and window counters of the run brake (automatic-run-brake.ts: next_creation_at, next_probe_at, probe_run_id, probe_successes, release_window_*, reason, timestamps); they pace recovery probes and do not decide whether runs are held; the state column that does is registered; company_id is the row key.",
  },
  {
    table: "board_events",
    columns: ["actor_id", "actor_name", "actor_profile", "actor_type", "channel_id", "channel_path", "company_id", "created_at", "event_type", "identifier", "issue_id", "payload", "seq"],
    reason: "Reviewed (PLA-14539), v2026.1207.0 sync addition: Append-only board event stream (actor labels, event type, payload, channel and issue links, seq) written by headless-board-events-write.ts and replayed by headless-board-event-stream.ts; no column is compared as an access decision, reads are authorized on the request and the channel gate.",
  },
  {
    table: "budget_reservations",
    columns: ["responsibility_summary_invocation_id"],
    reason: "Reviewed (PLA-14539), v2026.1207.0 sync addition: Link from a budget reservation to the responsibility-summary invocation that made it (accounting attribution); the limit itself is enforced from budget_policies.",
  },
  {
    table: "channel_access_members",
    columns: ["company_id", "created_at", "id"],
    reason: "Reviewed (PLA-14539), v2026.1207.0 sync addition: Row identity, tenant key and creation time of a membership row; the principal and channel columns that carry the grant are registered.",
  },
  {
    table: "channels",
    columns: ["archived_at", "company_id", "created_at", "created_by_agent_id", "created_by_profile", "created_by_user_id", "default_project_id", "description", "id", "last_activity_at", "path", "queue_config", "updated_at"],
    reason: "Reviewed (PLA-14539), v2026.1207.0 sync addition: Channel naming and bookkeeping (path, description, queue_config tuning for the headless work queue, default_project_id, archived_at list filter, activity timestamps, creator attribution); the access gate visibility is registered.",
  },
  {
    table: "cli_auth_challenges",
    columns: ["requested_agent_name"],
    reason: "Reviewed (PLA-14539), v2026.1207.0 sync addition: Requested_agent_name is the display name for the agent that is created on approval; the columns that decide which credential is minted are registered.",
  },
  {
    table: "companies",
    columns: ["budget_owner_user_id", "default_decision_owner_user_id"],
    reason: "Reviewed (PLA-14539), v2026.1207.0 sync addition: Budget_owner_user_id and default_decision_owner_user_id are routing targets of attention items (attention.ts, after an active-membership check on write in routes/companies.ts) and a my-decisions history filter (decision-history.ts); neither is compared with the actor to authorize a write.",
  },
  {
    table: "company_schemas",
    columns: ["company_id", "created_at", "created_by_agent_id", "created_by_profile", "created_by_user_id", "description", "id", "json_schema", "name", "version"],
    reason: "Reviewed (PLA-14539), v2026.1207.0 sync addition: Company-defined JSON schema documents for headless task payloads (name, version, json_schema, description, creator attribution); validation input, not an access decision.",
  },
  {
    table: "company_workload_identity_keys",
    columns: ["algorithm", "company_id", "created_at", "id", "status_changed_at"],
    reason: "Reviewed (PLA-14539), v2026.1207.0 sync addition: Algorithm is checked against the fixed ES256 constant before signing and a mismatch fails closed (workload-identity.ts); the rest is row identity, tenant key and status_changed_at audit time; the status, key id and key material columns are registered.",
  },
  {
    table: "controller_instances",
    columns: ["dispatch_lease_expires_at", "dispatching_at"],
    reason: "Reviewed (PLA-14539), v2026.1207.0 sync addition: Dispatch lease bookkeeping (dispatching_at, dispatch_lease_expires_at) that stops two workers dispatching one controller at once; a failure repeats work and does not widen access.",
  },
  {
    table: "document_annotation_comment_reactions",
    columns: ["actor_id", "actor_type", "comment_id", "company_id", "created_at", "id", "reaction", "removed_at"],
    reason: "Reviewed (PLA-14539), v2026.1207.0 sync addition: Emoji reactions on document annotation comments (reaction, actor, removed_at); display data with no access input.",
  },
  {
    table: "google_pending_revocations",
    columns: ["attempts", "company_id", "connection_id", "created_at", "grant_id", "id", "last_outcome", "next_attempt_at", "profile", "reason", "source_secret_id", "subject", "updated_at"],
    reason: "Reviewed (PLA-14539), v2026.1207.0 sync addition: Retry-queue bookkeeping of the Google token revocation (attempts, next_attempt_at, last_outcome, reason, profile, subject, links to connection, grant and source secret, timestamps); the digest, material and deadline that decide whether the token is revoked are registered.",
  },
  {
    table: "heartbeat_runs",
    columns: ["native_source_cursors"],
    reason: "Reviewed (PLA-14539), v2026.1207.0 sync addition: Native_source_cursors is a replay cursor map for native run sources; it positions a reader and gates no access.",
  },
  {
    table: "inbox_dismissals",
    columns: ["fingerprint"],
    reason: "Reviewed (PLA-14539), v2026.1207.0 sync addition: Fingerprint identifies which inbox item a dismissal covers; a user's own display preference.",
  },
  {
    table: "issue_batch_idempotency_keys",
    columns: ["company_id", "created_at", "id", "idempotency_key", "request_hash", "response_payload"],
    reason: "Reviewed (PLA-14539), v2026.1207.0 sync addition: Idempotency record of a batch issue create (key, request hash, stored response payload, tenant key, time); it replays a result and does not authorize one.",
  },
  {
    table: "issue_comments",
    columns: ["actor_profile", "kv_labels", "no_sync", "schema_blocks"],
    reason: "Reviewed (PLA-14539), v2026.1207.0 sync addition: Actor_profile, kv_labels, no_sync and schema_blocks are comment attribution and structured display content; no access decision reads them.",
  },
  {
    table: "issue_connection_content_deletions",
    columns: ["attempts", "company_id", "completed_at", "created_at", "id", "issue_id", "last_error", "not_before", "progress", "requested_at", "requested_by_actor_id", "requested_by_actor_type", "scope", "status", "updated_at"],
    reason: "Reviewed (PLA-14539), v2026.1207.0 sync addition: Work queue of content deletions for an issue's tool connections (scope, progress, attempts, not_before, status, requester attribution); it drives a janitor, not access.",
  },
  {
    table: "issue_recovery_deferrals",
    columns: ["company_id", "due_at", "issue_id", "queue"],
    reason: "Reviewed (PLA-14539), v2026.1207.0 sync addition: Scheduling data of recovery deferrals (queue, due_at, issue and company keys); it paces the recovery sweep.",
  },
  {
    table: "issue_recovery_full_passes",
    columns: ["company_id", "queue", "started_at"],
    reason: "Reviewed (PLA-14539), v2026.1207.0 sync addition: Bookkeeping of the last full recovery pass per queue (queue, started_at, company key); it paces the recovery sweep.",
  },
  {
    table: "issues",
    columns: ["claim_attempt_count", "claim_holder_profile", "claim_holder_user_id", "claim_leased_at", "created_by_profile", "kv_labels", "result_schema_ref", "schema_blocks"],
    reason: "Reviewed (PLA-14539), v2026.1207.0 sync addition: Claim_holder_user_id, claim_holder_profile, claim_leased_at and claim_attempt_count are attribution and retry counters written and cleared with the claim and not compared as predicates; kv_labels, schema_blocks, result_schema_ref and created_by_profile are structured content and attribution; the fencing and scope columns are registered.",
  },
  {
    table: "link_previews",
    columns: ["canonical_url", "channel", "checked_at", "expires_at", "id", "metadata", "resource_kind", "status"],
    reason: "Reviewed (PLA-14539), v2026.1207.0 sync addition: Cached preview content (canonical_url, channel, resource_kind, metadata, status, checked_at, expires_at, id); viewer_id and company_id, which scope reads, are registered; expires_at only drives cache freshness and retention (link-preview-store.ts).",
  },
  {
    table: "plugin_connector_legacy_access",
    columns: ["claimed_at", "company_id", "completed_at", "connection_id", "created_at", "id", "plugin_key"],
    reason: "Reviewed (PLA-14539), v2026.1207.0 sync addition: Migration queue that turns legacy plugin tool access into tool connections (claimed_at, completed_at, connection_id, plugin_key, company key); a retry finishes the same connection instead of adding another (plugin-connector-legacy-access.ts), so a rewrite repeats work and does not widen access.",
  },
  {
    table: "plugin_lifecycle_resource_cursors",
    columns: ["acknowledged_through_id", "company_id", "plugin_id", "resource_id", "resource_type", "updated_at"],
    reason: "Reviewed (PLA-14539), v2026.1207.0 sync addition: Acknowledgement cursors of plugin lifecycle events (acknowledged_through_id, resource type and id, plugin and company keys); they position a replay and gate no access.",
  },
  {
    table: "projects",
    columns: ["decision_owner_user_id", "environment_id"],
    reason: "Reviewed (PLA-14539), v2026.1207.0 sync addition: Decision_owner_user_id is an attention routing target (attention.ts) validated as a company member on write (routes/projects.ts); environment_id selects the execution environment, whose own posture columns are registered and which assertEnvironmentCompanyBinding re-checks.",
  },
  {
    table: "responsibilities",
    columns: ["area_id", "company_id", "confirmed_at", "created_at", "description", "evidence", "health_note", "health_override", "id", "metric_current", "metric_direction", "metric_high", "metric_kind", "metric_low", "metric_name", "metric_target", "metric_unit", "metric_updated_at", "proposed_by_agent_id", "sort_order", "source", "standard", "title", "updated_at"],
    reason: "Reviewed (PLA-14539), v2026.1207.0 sync addition: Descriptive and metric content (title, description, evidence, standard, health_note, health_override, metric_*, sort_order, source, area and proposer links, confirmed_at, timestamps); the owner, status and runner columns that authorize writes are registered.",
  },
  {
    table: "responsibility_areas",
    columns: ["company_id", "created_at", "description", "id", "proposed_by_agent_id", "sort_order", "source", "status", "title", "updated_at"],
    reason: "Reviewed (PLA-14539), v2026.1207.0 sync addition: Descriptive content (title, description, status, sort_order, source, proposer link, timestamps); owner_user_id, which scopes the dashboard, is registered; status only hides archived areas.",
  },
  {
    table: "responsibility_dashboard_versions",
    columns: ["actor_agent_id", "actor_user_id", "cause", "company_id", "created_at", "id", "interaction_id", "issue_id", "previous_version_id", "restored_from_version_id", "snapshot", "snapshot_hash", "summary"],
    reason: "Reviewed (PLA-14539), v2026.1207.0 sync addition: Saved dashboard snapshots (snapshot, snapshot_hash, summary, cause, links to issue, interaction and parent versions, actor attribution); owner_user_id, which scopes history and restore, is registered.",
  },
  {
    table: "responsibility_links",
    columns: ["company_id", "created_at", "id", "issue_id", "project_id", "responsibility_id", "routine_id", "skill_id"],
    reason: "Reviewed (PLA-14539), v2026.1207.0 sync addition: Links from a responsibility to an issue, project, routine or skill; the link grants nothing on the target.",
  },
  {
    table: "responsibility_metric_readings",
    columns: ["company_id", "created_at", "id", "metric_id", "note", "recorded_at", "recorded_by_agent_id", "recorded_by_user_id", "value"],
    reason: "Reviewed (PLA-14539), v2026.1207.0 sync addition: Metric reading values with recorder attribution; reporting data.",
  },
  {
    table: "responsibility_metrics",
    columns: ["company_id", "created_at", "created_by_agent_id", "created_by_user_id", "description", "direction", "display", "id", "position", "responsibility_id", "status", "target", "title", "unit", "updated_at"],
    reason: "Reviewed (PLA-14539), v2026.1207.0 sync addition: Metric definitions (title, display, unit, target, direction, position, status, creator attribution); reporting data.",
  },
  {
    table: "responsibility_status_reports",
    columns: ["agent_id", "company_id", "created_at", "detail", "id", "message", "responsibility_id", "status", "user_id"],
    reason: "Reviewed (PLA-14539), v2026.1207.0 sync addition: Status reports filed under a responsibility (status, message, detail, reporter attribution); reporting data.",
  },
  {
    table: "responsibility_summary_invocations",
    columns: ["actor_id", "actor_type", "company_id", "connection_id", "cost_event_id", "duration_ms", "error_code", "feature", "finished_at", "grant_id", "id", "input_tokens", "model", "output_tokens", "owner_user_id", "prompt_version", "provider", "provider_request_id", "responsibility_id", "responsible_user_id", "started_at", "status"],
    reason: "Reviewed (PLA-14539), v2026.1207.0 sync addition: Audit and accounting record of a summary-model invocation (provider, model, token counts, cost link, timing, error_code, status, prompt_version, feature, actor and owner attribution, grant and connection links); written by responsibility-summary-generator.ts and billing-reconciliation.ts after the grant was checked, and never read back as an access decision.",
  },
  {
    table: "runner_api_response_reservations",
    columns: ["pending_delete_object_key"],
    reason: "Reviewed (PLA-14539), v2026.1207.0 sync addition: Pending_delete_object_key names an object the janitor deletes; deletion bookkeeping.",
  },
  {
    table: "scheduled_board_posts",
    columns: ["author_agent_id", "author_profile", "author_user_id", "channel_id", "company_id", "created_at", "id", "interval_ms", "issue_id", "kv_labels", "last_run_at", "message", "next_run_at", "post_only", "run_count", "schema_blocks", "status", "target", "until_at", "updated_at"],
    reason: "Reviewed (PLA-14539), v2026.1207.0 sync addition: Schedule definition and bookkeeping of timed board posts (target, message, interval_ms, until_at, next_run_at, last_run_at, run_count, status, post_only, kv_labels, schema_blocks, author attribution, tenant key); post_only only suppresses the agent wake-up; the post is authorized when the schedule is created.",
  },
  {
    table: "stored_object_deletions",
    columns: ["attempts", "company_id", "created_at", "id", "kind", "last_error", "log_store", "not_before", "object_key"],
    reason: "Reviewed (PLA-14539), v2026.1207.0 sync addition: Retention queue of stored objects awaiting deletion (kind, object_key, log_store, attempts, not_before, last_error); it gates a janitor, not access.",
  },
  {
    table: "tailscale_connections",
    columns: ["company_id", "created_at", "created_by_user_id", "id", "name", "updated_at"],
    reason: "Reviewed (PLA-14539), v2026.1207.0 sync addition: Display and bookkeeping columns (name, creator, tenant key, timestamps); status, the device-login deadline and state binding, the secret link and the credential pin are registered.",
  },
  {
    table: "tool_catalog_entries",
    columns: ["icons", "ui_meta"],
    reason: "Reviewed (PLA-14539), v2026.1207.0 sync addition: Ui_meta and icons are display metadata of a tool catalog entry; tool access is decided by the grant and the catalog entry's own registered columns.",
  },
  {
    table: "tool_connection_content_deletions",
    columns: ["attempts", "company_id", "completed_at", "connection_id", "created_at", "id", "last_error", "not_before", "progress", "reason", "requested_at", "requested_by_actor_id", "requested_by_actor_type", "status", "updated_at"],
    reason: "Reviewed (PLA-14539), v2026.1207.0 sync addition: Work queue of content deletions for a tool connection (reason, progress, attempts, not_before, status, requester attribution); it drives a janitor, not access.",
  },
  {
    table: "tool_gateway_sessions",
    columns: ["created_by_user_id"],
    reason: "Reviewed (PLA-14539), v2026.1207.0 sync addition: Created_by_user_id is attribution of the session creator; the session secret and expiry columns are registered elsewhere.",
  },
  {
    table: "tool_invocations",
    columns: ["progress"],
    reason: "Reviewed (PLA-14539), v2026.1207.0 sync addition: Progress is the progress payload shown for a running tool call; display data.",
  },
  {
    table: "tool_mcp_app_views",
    columns: ["agent_id", "application_name", "catalog_entry_id", "company_id", "connection_id", "created_at", "id", "invocation_id", "issue_id", "model_context", "model_context_updated_at", "resource_uri", "responsible_user_id", "run_id", "tool_input", "tool_name", "tool_result", "upstream_tool_name"],
    reason: "Reviewed (PLA-14539), v2026.1207.0 sync addition: Snapshot of an MCP app view (tool input and result, model context, resource uri, upstream tool name, attribution links); stored after the grant was checked, it is content and not a predicate.",
  },
  {
    table: "tool_mcp_elicitations",
    columns: ["agent_id", "arguments_identity", "call_identity", "catalog_tool_name", "claimed_until", "company_id", "connection_id", "created_at", "dedupe_key", "era", "id", "invocation_id", "issue_id", "questions", "run_id", "sealed_request_state", "sent_at", "updated_at"],
    reason: "Reviewed (PLA-14539), v2026.1207.0 sync addition: Elicitation content and plumbing (questions, sealed_request_state, call and arguments identity, claimed_until single-flight claim, sent_at, links, era, timestamps); status, expiry and grant, which gate replies, are registered.",
  },
  {
    table: "tool_mcp_skill_files",
    columns: ["company_id", "connection_id", "content_base64", "created_at", "file_uri", "id", "size"],
    reason: "Reviewed (PLA-14539), v2026.1207.0 sync addition: Cached bytes and metadata of skill files (content_base64, file_uri, size, links, timestamps); the digest that ties bytes to the approved manifest is registered.",
  },
  {
    table: "tool_mcp_skills",
    columns: ["company_id", "connection_id", "created_at", "description", "frontmatter", "id", "last_seen_at", "manifest", "name", "reviewed_at", "reviewed_by_user_id", "skill_uri", "status_reason", "updated_at"],
    reason: "Reviewed (PLA-14539), v2026.1207.0 sync addition: Skill content and review attribution (name, description, frontmatter, manifest, skill_uri, status_reason, reviewed_at, reviewed_by_user_id, last_seen_at, links, timestamps); the approval and digest columns are registered.",
  },
  {
    table: "tool_mcp_tasks",
    columns: ["actor_type", "agent_id", "answered_input_keys", "arguments_identity", "catalog_tool_name", "company_id", "connection_id", "created_at", "created_by_user_id", "delivered_at", "error_code", "id", "identity_context_id", "input_wake_at", "input_wake_count", "invocation_id", "issue_id", "last_invocation_id", "last_polled_at", "lease_expires_at", "lease_owner", "next_poll_at", "poll_failures", "poll_interval_ms", "protocol_version", "responsible_user_id", "run_id", "sealed_caller_headers", "sealed_provider_task_id", "surfaced_input_keys", "ttl_ms", "updated_at", "wake_requested_at"],
    reason: "Reviewed (PLA-14539), v2026.1207.0 sync addition: Task plumbing and content (lease_owner and lease_expires_at single-flight lease, poll scheduling and failure counters, input wake counters, answered and surfaced input keys, ttl_ms, protocol_version, sealed_provider_task_id and sealed_caller_headers which are encrypted at rest, error_code, delivered_at, attribution and run links); the lease stops duplicate polling and does not widen access; the status, expiry, grant, actor and binding hashes are registered.",
  },
  {
    table: "user_workspace_preferences",
    columns: ["time_zone"],
    reason: "Reviewed (PLA-14539), v2026.1207.0 sync addition: Time_zone is a per-user display preference with no access input.",
  },
  {
    table: "issue_attachments",
    columns: ["issue_level"],
    reason: "Reviewed, v2026.1214.0 sync addition: Display flag that marks a file a person attached to the task itself (as opposed to a comment-composer upload). It decides where the file is listed; access is still authorised by the owning company and route.",
  },
  {
    table: "tool_invocations",
    columns: ["execution_run_id"],
    reason: "Reviewed, v2026.1214.0 sync addition: Nullable link from an invocation row to the heartbeat run that executed it, for audit and joins. It is not read by any authorization decision.",
  },
  {
    table: "user_recent_tasks",
    columns: ["company_id", "created_at", "id", "issue_id", "recorded_at", "updated_at", "user_id"],
    reason: "Reviewed, v2026.1214.0 sync addition: Per-person sidebar Recents list (which task, for which user, when). It only orders a personal shortcut list; reads are scoped by company and signed-in user and no column grants access.",
  },
];
