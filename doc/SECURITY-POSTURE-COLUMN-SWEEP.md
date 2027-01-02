# Security-posture column sweep

Backing analysis for `packages/db/src/security-posture-columns.ts`, the registry
that drives the migration-lint rule `unqualified-mutation-security-posture-column`.

The rule shipped with a two-pair seed: the columns of the incident that motivated
it. Migration `0138` ran `UPDATE "company_secret_bindings" SET
"egress_allowlist_enforced" = false;` with no `WHERE` and disarmed egress
enforcement on every binding. Two registered pairs meant the rule's guarantee was
"the columns someone remembered to register" — absent means unchecked, the same
fail-open shape the rule exists to fix. This sweep is the answer to that.

**Scope of the claim, stated precisely.** The schema holds 1,677 columns across
118 tables, and every one now carries a recorded decision: 76 registered in
`SECURITY_POSTURE_COLUMNS` and 1,601 rejected with a reason in
`SECURITY_POSTURE_REJECTIONS`. The two lists are a total partition, enforced by
`assertSchemaColumnsClassified` — a column in neither fails the migration lint,
so "absent" is no longer a third state a column can be in.

That totality is what changed since this sweep first shipped. The original pass
wrote down only the candidates: 53 registered and ~30 rejections argued in prose
below, with the remainder — timestamps, foreign keys, titles, bodies, counters —
carrying no recorded decision at all. Those prose tables are kept here as the
*argument*; the machine-readable list is the artifact the lint reads. Where they
disagree, the list wins.

**The inventory found what the human pass did not.** Enumerating all 1,677
columns to build the rejection list surfaced 23 further genuine controls that two
prior reads of this same schema had missed — among them
`routine_triggers.signing_mode`, whose `'none'` value disables signature
verification on an inbound webhook entirely, and
`project_workspaces.setup_command` / `.cleanup_command`, whose values the host
executes as `sh -c`. Each was confirmed against an in-repo predicate before being
registered; none was inferred from its name. This is the sweep's own thesis
landing on the sweep: the direction that a human pass cannot hold is *additions*,
because there is no prompt to re-read a table you already classified.

## What qualifies

A column is registered when its **value is itself a control** — something the
server reads to make a security decision — rather than data *about* a control.
Concretely, a column qualifies if flattening it across all rows would:

1. disarm an enforcement decision (authorization, egress, sandboxing, trust), or
2. widen a scope, grant, or capability, or
3. resurrect a credential, session, or grant that had been revoked or expired.

For every registered pair the `reason` field names the **dangerous direction** —
which value is the permissive one. This matters more than it looks: for most of
these the dangerous value is also the column *default*, so an unqualified write
to it reads as harmless in review. `NULL` is the permissive value far more often
than not (`revoked_at`, `expires_at`, `source_trust`, `scope`, `permissions`,
`execution_policy`), because absent almost always decodes to "no restriction
configured" rather than "deny".

## What does not qualify

Recorded here so the analysis does not have to be re-derived. Each rejection is a
claim that can be falsified by pointing at a consumer I missed.

### No runtime consumer

| Column | Reason |
| --- | --- |
| `agents.capabilities` | Free-text display/search metadata. No authorization or execution path reads it. |
| `agents.paused_at` | Audit timestamp. The enforcing value is `agents.status`, which is registered. |
| `user.email_verified` | Never read as a predicate; written unconditionally `true` on the cloud-tenant bootstrap path. |
| `environment_leases.expires_at` | Written but never compared against `now` anywhere in `server/src`. |
| `issue_recovery_actions.wake_policy`, `.monitor_policy` | Written and echoed; no read-side decision. |
| `company_skills.public_share_token` | No route resolves a skill by token — public sharing is unimplemented. |
| `join_requests.approved_at` | Audit metadata; the gate is `join_requests.status`, which is registered. |

### The control lives elsewhere

| Column | Reason |
| --- | --- |
| `company_skills.trust_level` | The executable-content gate (`assertImportedSkillSourceAllowed`) reads a value freshly derived from the incoming file inventory at import time, not the stored column. Stored reads only echo it. |
| `company_secret_bindings.required` | The authorization gate is the *existence* of the binding row; `required` is not projected into any decision. |
| `user_secret_declarations.required`, `.allow_missing_override` | Same shape — the reachability gate is row existence plus the adapter-config binding, not these columns. |
| `companies.budget_monthly_cents`, `agents.budget_monthly_cents` | Denormalised display mirrors written by `upsertPolicy`. The hard stop reads `budget_policies`, which is registered. |
| `companies.feedback_data_sharing_enabled`, `feedback_votes.shared_with_labs` | Consent *records* captured at vote time. The column that actually gates the off-instance upload is `feedback_exports.status`, which is registered. |
| `environment_leases.lease_policy` | A coarse pre-filter; the load-bearing isolation check is a company/agent/workspace/config-fingerprint match in `metadata.reusableSandboxLease`. Flattening it cannot cross tenants. |
| `cli_auth_challenges.approved_at` | Read only in conjunction with `board_api_key_id`, so a single-column flatten cannot manufacture an approval. |

### No fail-open value exists

| Column | Reason |
| --- | --- |
| `companies.attachment_max_bytes` | `<= 0` and `NULL` normalise to the *default*, not to unlimited, and every value is `Math.min`-ed against a process ceiling. |
| `issue_tree_holds.release_policy` | `NULL` normalises to `{strategy:"manual"}`, the strictest value; a flatten fails closed. |
| `board_api_keys.key_hash`, `invites.token_hash` (constant flatten) | A unique index aborts it. Registered anyway for the per-row-rewrite case. Note this reasoning does *not* transfer to a hash column without a unique index — see `cli_auth_challenges.secret_hash` / `.pending_key_hash`, which are registered because a constant flatten does succeed there. |

### Not a security control

| Column | Reason |
| --- | --- |
| `project_workspaces.visibility` | The enum is `default` / `advanced` — a UI disclosure-level flag. There is no `public` value and no access check reads it. |
| `company_skills.sharing_scope` | A client-supplied list filter applied inside an already company-scoped query. |
| `budget_policies.notify_enabled` | Alerting only; disabling it changes no enforcement decision. |
| `routines.concurrency_policy`, `.catch_up_policy` | Availability/cost scheduling knobs. Catch-up replay is bounded by a hard cap regardless, and spend is bounded by the budget hard stops. |
| `issue_thread_interactions.continuation_policy` | Scheduling semantics for resuming an agent; no authorization input. |
| `cloud_upstream_connections.scopes` | *Outbound* requested consent sent to a remote instance, which is the enforcing party. Empty falls back to defaults; widening still requires the remote to approve. |
| `account.scope`, `account.access_token_expires_at` | Outbound OAuth provider scope/expiry with no in-repo predicate. |
| `instance_settings.general`, `.experimental` | Singleton table. An unqualified write is the *only* way to write it, so the rule would be pure false-positive noise with no flatten shape to catch. |

### Deferred as a separate rule shape

Tenancy and binding keys — `company_id` everywhere, `plugin_state.scope_kind` /
`scope_id`, `plugin_entities.scope_kind` / `scope_id`, `budget_policies.scope_type`
/ `scope_id` — are **not** registered. Flattening one does breach isolation, but
they are a different rule shape ("unqualified write to a tenancy key"), and
registering a handful of them piecemeal would imply a coverage this registry does
not have. Tracked separately rather than half-covered here.

`principal_permission_grants.permission_key` *is* registered despite looking like
a key, because the row's entire purpose is to be a grant and the key names the
privilege being granted.

## Known limits

- **The rejections are a snapshot; the *inventory* is not.** A column added
  tomorrow fails the lint until someone classifies it, so it cannot be silently
  unchecked. What can still go stale is a rejection's *reason*: a column
  rejected as "no runtime consumer" stays rejected after a consumer is added for
  it, and nothing detects that. Rejections are falsifiable by construction —
  each can be disproved by naming a consumer that reads the column as a
  predicate — but falsifying one requires a human to look.
- **Table-level reasons are table-level claims.** A block covering 30 columns
  asserts "no column here is read as a predicate", not 30 separate analyses. The
  columns are enumerated rather than implied precisely so that a column added to
  such a table does not inherit a claim nobody made for it — but the strength of
  the claim over the columns already listed is one argument, not many.
- **A human pass misses things.** Two reads of this schema missed 27 columns
  between them. The first pass missed four, all credential material whose *hash*
  is the control — `cli_auth_challenges.pending_key_hash` is the sharpest, copied
  verbatim into `board_api_keys.key_hash` on approval, so an operator-scope
  credential one join from an already-registered column. Building the total
  inventory then surfaced 23 more. Neither set was found by re-reading tables;
  both came out of a mechanical diff against the schema. That is the whole
  argument for the two resolvability checks.
- **`session.expires_at`** and **`verification.expires_at`** are registered on
  library-behaviour grounds. Enforcement is inside `better-auth`, so the
  direction is not backed by an in-repo predicate.
- **Parser reach** bounds everything here: a statement shape the checker cannot
  parse is unchecked regardless of what is registered. The known gaps are
  documented on the rule itself and probed in both directions by
  `check-migration-safety.test.ts`.

## Result

76 pairs registered across 33 tables, up from the 2-pair seed, and 1,601 columns
rejected with reasons — a total classification of the schema. Re-running the lint
against all historical migrations surfaced **no new findings**, so nothing was
baselined and no historical posture flatten needed escalating.

## Binding egress posture across config re-saves

The two registered pairs on `company_secret_bindings` — `allowed_egress` and
`egress_allowlist_enforced` — are **operator state keyed by the binding identity
`(company_id, target_type, target_id, config_path)`**, not by the row id. Binding
rows are re-created (fresh id, fresh `created_at`) by every delete+reinsert sync
when a config save reconciles the bindings for a target, so the write paths —
not the schema — decide whether posture survives. The invariants, all routed
through the single shared helper `preservedEgressPosture`
(`server/src/services/egress-posture.ts`) and enforced by
`server/src/__tests__/secret-binding-egress-posture-preserve.test.ts`:

- **Posture is preserved across delete+reinsert.** Every sync that deletes and
  re-inserts bindings (`syncSecretRefsForTarget`, `syncEnvBindingsForTarget`,
  `replaceSecretRefsForInstanceTarget`, and the revoke+rebind branch of
  `syncPluginSecretBindings`) captures the old rows' posture before the delete
  and carries it onto the new rows. A config re-save never silently changes
  posture in either direction — before this fix,
  `replaceSecretRefsForInstanceTarget` wiped an operator allowlist back to `[]`
  (deny-all while enforcing) on every instance-target save.
- **New bindings are born enforcing** with an empty allowlist: no prior row at
  the same binding identity resolves to the column defaults
  (`allowed_egress = '{}'`, `egress_allowlist_enforced = true`). No write path
  inserts `false`.
- **A legacy log-only row stays log-only** (`egress_allowlist_enforced = false`,
  the 0092/0138 flattening) until an operator flips it via the binding
  egress-allowlist API; preservation carries it forward through re-saves, it
  does not re-arm it. Reconciling the remaining legacy rows is a separate,
  operator-gated change.

Zero new findings is also what a completely broken registry produces, so it is
not evidence on its own. The registry is proved live four ways: every pair is
asserted to resolve against the schema and to be reachable by the rule
(`security-posture registry coverage`), every pair is asserted still to name a
live schema column (`assertSecurityPostureColumnsResolve`, catching renames and
drops), every schema column is asserted to be classified somewhere
(`assertSchemaColumnsClassified`, catching additions), and a planted unqualified
write to a newly registered column was confirmed to fail the lint at exit 1.

The last of those was proved the same way: adding a fabricated
`project_workspaces.skip_egress_checks` column to the drizzle schema and
confirming `check:migrations` exits 1 naming that exact pair. All three
assertions run inside `runMigrationSafetyCheck`, so they share the single CI step
the rest of the lint already occupies rather than needing a new one.

## v2026.1117.0 sync: provisional rejections re-reviewed

The 1117 upstream sync added 37 rejection entries (186 columns) with the
provisional reason "not read as an authorization predicate ... needs a security
review". That text was a placeholder to make the totality check pass, and it left
the migration lint blind to whatever those columns really are. Every column was
re-checked against non-test consumers in `server/src` and `packages`
(`rg` for the table property in WHERE, comparison and actor-build positions).

Moved to `SECURITY_POSTURE_COLUMNS` (9 pairs):

| Column | Consumer | Dangerous direction |
| --- | --- | --- |
| `projects.git_authorization_grant_id`, `.git_authorized_by_user_id` | `project-git-authorization.ts` picks the GitHub grant for private clones and builds the board actor from them | another user's grant or id; NULL fails closed |
| `mcp_oauth_grants.revocation_revision`, `.revocation_index_receipt`, `mcp_oauth_tokens.revocation_revision` | `revocation-index-sync.ts`, `idle-wake-proof.ts` | revision or receipt detached from the tokens table, so the revocation index stops reflecting revoked tokens |
| `tool_mcp_gateway_tokens.responsible_user_id` | `tool-gateway.ts` builds `onBehalfOfUserId` from it on every call | another user's id |
| `budget_resume_claims.actor_user_id`, `.actor_source` | `budget-resume-continuation.ts` passes them to the task retry as the actor | another user's id; NULL drops provenance |
| `chat_voice_inbound_calls.provider_account_id` | `voice-inbound-service.ts` compares it to the account of the endpoint credential | NULL or another account |

The remaining entries keep a rejection, with a per-table claim in place of the
placeholder. These classes were judgment calls and are open to a different ruling
by the security reviewer:

- Concurrency quotas (`execution_admissions`, `project_task_execution_policies`)
  and lease/fence liveness (`controller_instances`, `native_run_finalizations`,
  `heartbeat_runs`) are treated as availability controls, in line with
  `routines.concurrency_policy` above.
- `native_provider_artifacts.upload_token` is a process-local compare-and-swap
  nonce, not a bearer credential.
- `issues.origin_issue_id` is audit provenance; the reader re-checks `issue:read`.
- Tenancy keys (`company_id`, `agent_id`, ...) stay in the deferred tenancy-key
  rule shape.

## Client-mirror outbox and state re-reviewed (PLA-13849 review note)

`mcp_oauth_client_changes` (`operation`, `revision`) and `mcp_oauth_client_mirror_state`
(`enabled`, `remote_responsibility`, `receipt`, `revision`, `device_cutover_stack_id`,
`device_cutover_at`) were first rejected as delivery bookkeeping. They are now registered.

- The front door that consumes the mirror is not in this repository, so "the remote
  re-checks the client against the grant" cannot be shown from the source here. The
  mirrored fields (client id, redirect URIs, grant types) are what an authorization
  front door validates against, so the safe reading is that the mirror is a predicate.
- `operation` is the only carrier of a local client deletion to the front door.
  The publisher throws on an `upsert` row whose client is gone, which recovers with a
  full resync, but that is an incidental guard and not a reason to leave the column unlinted.
- `remote_responsibility = false` with a NULL or retired `receipt` reads as "absent" in
  `idle-client-mirror.ts`, and `client-mirror-sync.ts` then never sends `disable`. The
  earlier claim that a flatten fails toward "blocked" was wrong for this pair.
- `device_cutover_*` is read by `requiresMcpDeviceBroker()` to decide whether device
  requests are brokered by the front door.
- Still rejected, with a reason: `mcp_oauth_client_changes.client_id` (primary key) and
  `mcp_oauth_client_mirror_state.id` (singleton key with a check constraint).

## Security review of the 186 provisional columns (PLA-14190, applied in PLA-14191)

The security review of the 186 columns found five more predicates, two wrong reasons,
and one table outside the 186 that still carried the provisional text.

Registered (12 pairs):

| Column | Consumer | Dangerous direction |
| --- | --- | --- |
| `mcp_attachment_uploads.cleanup_verified_at` | `public-mcp/file-transfers.ts` refuses an upload PUT and receipt for a cleaned upload | NULL (the permissive value). Low: set together with `cleaned_at` |
| `sandbox_creation_operations.config` | recovery re-resolves its secret refs and gives them to the plugin worker | a ref to another secret |
| `sandbox_creation_operations.metadata` | `creationCredentialHashes` is the credential identity pin; `sandboxProviderPlugin` is a recovery gate | `{}` or NULL disarms both |
| `sandbox_creation_operations.plugin_id`, `.driver_key` | pick the worker and driver that receive the resolved credentials | another plugin or driver |
| `muse_credentials.token_hash`, `.kind`, `.binding_id` | `muse-identity.ts` `authenticate()` finds the credential and builds the subject from them | another credential's hash, another kind, another binding |
| `muse_credentials.revoked_at`, `.consumed_at`, `.expires_at` | `authenticate()` requires NULL, NULL and a future value; a refresh replay sets `revoked_at` | NULL or far future revives a revoked, consumed or expired credential |
| `muse_credentials.binding_generation` | compared with the binding generation (`muse-identity.ts:241`) | the current generation re-admits fenced credentials |

Reason text corrected, classification unchanged: `native_runner_checkpoints.material`
(the header part can hold a plaintext retirement marker that is a deny gate; a flatten
fails closed because decrypt then fails) and `issues.origin_issue_id` (read in
`routes/issues.ts` only after `decideIssueAccess(issue:read)` on the source issue).
`muse_credentials` keeps `id`, `created_at` and `company_id` as reasoned rejections.
`family_id` was moved to a registered predicate in PLA-14197: the PLA-14194 review found
that a replay revokes by `family_id`, so a wrong value revokes the wrong chain.

## External-agent runtime tables (PLA-14194 review, applied in PLA-14197)

The 1106 sync left 400 columns in 41 tables classified as "not a predicate" without a
review. The security review (PLA-14194) classified them. This part covers the 13
external-agent runtime tables (`muse_*`, `dot_*`, `grok_bot_*`, `external_agent_holds`):
92 predicates and 80 non-predicates.

- Registered: 84 predicate columns. The 8 `muse_credentials` predicates were already
  registered (above). Each reason names the consumer and the dangerous value.
  - Fences and generations: `binding_generation`, `controller_generation`, `revision`,
    `routine_revision`, `generation`.
  - Expiry and revocation marks: `expires_at`, `accept_by`, `revoked_at`, `ticket_expires_at`,
    `qualification_expires_at`, `cleanup_expires_at`, `challenge_expires_at`.
  - State gates: `status`, `recovery_required_at`, `released_at`, `worker_unknown`,
    `native_effects_unknown`, `verified_at`, `paired_at`.
  - Ownership and credential identity: `agent_id`, `binding_id`, `operator_id`, `grant_id`,
    `secret_id`, `secret_version`, `ticket_hash`, `challenge_hash`.
- Sensitive as well as predicate: `muse_agent_bindings.ticket_hash`,
  `grok_bot_dispatches.challenge_hash`, `muse_mailbox_items.references`. They hold
  sha256 of random values or nonce material, not low-entropy credentials.
- Rejected with a reviewed reason: 77 columns (row ids, `company_id` tenancy keys,
  timestamps, display and telemetry fields, dedupe and idempotency keys, evidence rows of
  `muse_receiver_contact_buckets`). The `UNREVIEWED` text is gone from these tables.
- Lint only. No runtime code changed. The other tables of the 400 columns are separate parts of PLA-14194.


## Review of the v2026.1207.0 sync columns (PLA-14539)

The v2026.1207.0 merge adds 50 tables and columns that were in neither list (471 pairs). Each was classified by reading its consumers in `server/src`, not by its name.

Registered (58 pairs) in `SECURITY_POSTURE_COLUMNS`, each with its dangerous direction:

| Table | Registered columns |
| --- | --- |
| `agent_setup_progress` | `expires_at`, `status`, `token_hash` |
| `automatic_run_brakes` | `state` |
| `board_api_keys` | `company_id`, `locked_profile`, `scopes` |
| `channel_access_members` | `channel_id`, `subject_id`, `subject_type` |
| `channels` | `visibility` |
| `cli_auth_challenges` | `approved_agent_id`, `challenge_kind`, `requested_agent_role` |
| `companies` | `agent_identity_policy` |
| `company_secrets` | `system_purpose` |
| `company_workload_identity_keys` | `key_id`, `private_key_material`, `public_jwk`, `status` |
| `google_pending_revocations` | `give_up_at`, `token_material`, `token_sha256` |
| `issues` | `channel_id`, `claim_epoch`, `claim_holder_agent_id`, `claim_lease_expires_at`, `claim_token_hash`, `scope` |
| `link_previews` | `company_id`, `viewer_id` |
| `responsibilities` | `owner_user_id`, `run_by_agent_id`, `status` |
| `responsibility_areas` | `owner_user_id` |
| `responsibility_dashboard_versions` | `owner_user_id` |
| `tailscale_connections` | `credential_hash`, `credential_version`, `oauth_expires_at`, `oauth_state_hash`, `secret_id`, `status` |
| `tool_mcp_elicitations` | `expires_at`, `grant_id`, `status` |
| `tool_mcp_gateway_tokens` | `pending_reveal` |
| `tool_mcp_skill_files` | `digest` |
| `tool_mcp_skills` | `allowed_tools_approved`, `approved_manifest_digest`, `manifest_digest`, `status` |
| `tool_mcp_tasks` | `actor_id`, `endpoint_hash`, `expires_at`, `grant_id`, `provider_task_id_hash`, `request_hash`, `status` |

The other 413 pairs are rejected with a per-table reason in `SECURITY_POSTURE_REJECTIONS`. They are content, bookkeeping queues, attribution, display data or tenant and row keys. The reasons are claims that a missed consumer can falsify; they are the part for the security review to check.

Two schema notes from the same merge: `agent_api_keys.expires_at` is added by both upstream (migration 0512) and the fork (migration 0715); both use `ADD COLUMN IF NOT EXISTS`, and the schema now declares the column once. Fork migrations moved to the 0700+ range.

## Security review of the 1106-sync provisional columns, part B (PLA-14194, applied in PLA-14198)

PLA-14194 classified the 400 columns that carried the text "UNREVIEWED upstream v2026.1106.0 sync
addition". Part B covers the case, chat, secrets, agents, issues, mcp and misc tables: 37
predicate columns are now registered in `SECURITY_POSTURE_COLUMNS`, and the 48 non-predicate
columns carry a reviewed, per-column reason in `SECURITY_POSTURE_REJECTIONS` (still enumerated).
The full per-column list with consumers is the `column-classification` document on PLA-14194.

| Table | Registered predicate columns | Rejected (reasoned) |
| --- | --- | --- |
| `agents` | `created_by_user_id` | 0 |
| `budget_reservations` | - | 1 |
| `case_access_sources` | `case_id`, `source_id`, `source_kind` | 3 |
| `case_handoffs` | `actor_context`, `actor_id`, `actor_type`, `applied_issue_status_version`, `case_id`, `destination_kind`, `expected_issue_status_version`, `from_agent_id`, `input_fingerprint`, `issue_id`, `responsible_user_id`, `source_run_id`, `state`, `to_agent_id`, `version` | 21 |
| `cases` | `handoff_version`, `work_issue_id` | 2 |
| `chat_endpoint_resources` | - | 1 |
| `chat_endpoints` | - | 1 |
| `chat_slack_manager_grants` | `access_secret_id`, `manager_app_id`, `refresh_secret_id`, `revision`, `slack_user_id`, `status`, `user_id`, `workspace_id` | 7 |
| `chat_slack_registrations` | `manager_grant_id` | 0 |
| `company_secrets` | `owner_agent_id`, `owner_plugin_id`, `owner_project_id` | 0 |
| `issue_thread_interactions` | - | 2 |
| `issues` | `workspace_binding_revision` | 2 |
| `mcp_attachment_uploads` | `grant_id`, `work_session_id` | 0 |
| `mcp_file_tickets` | `work_session_id` | 0 |
| `workflows` | - | 8 |

Runtime code is unchanged. The registry is read by `check-migration-safety.ts` only, so the
effect is that a migration which rewrites one of these columns without a selective WHERE now
fails the lint. The tables `muse_*`, `dot_*`, `grok_bot_*` and `external_agent_holds` are in
other parts of PLA-14194.

## Security review of the 1106-sync provisional columns, part C (PLA-14194, applied in PLA-14199)

Part C covers the skills, execution workspace, observability and prompt-injection tables: 37
predicate columns are now registered in `SECURITY_POSTURE_COLUMNS`, and the 106 non-predicate
columns carry a reviewed, per-column reason in `SECURITY_POSTURE_REJECTIONS` (still enumerated).
The full per-column list with consumers is the `column-classification` document on PLA-14194.

| Table | Registered predicate columns | Rejected (reasoned) |
| --- | --- | --- |
| `company_observability` | `capture`, `credentials_secret_id`, `destination`, `enabled`, `header_names` | 5 |
| `company_prompt_injection_prevention` | `connection_id`, `enabled`, `grant_id`, `model` | 2 |
| `company_skill_import_budgets` | - | 3 |
| `company_skill_repository_snapshots` | - | 5 |
| `company_skill_sources` | `access_scope`, `automatic_updates`, `import_new_skills`, `package_mode`, `refresh_agent_id`, `refresh_grant_id`, `refresh_local_trusted`, `refresh_user_id`, `removed_at` | 6 |
| `company_skill_versions` | - | 2 |
| `company_skills` | `access_source_id` | 0 |
| `execution_workspace_repositories` | `catalog_repository_id`, `execution_workspace_id`, `failure_code`, `pinned_commit`, `relative_path`, `repo_url`, `repository_identity`, `requested_by_issue_id`, `state` | 8 |
| `execution_workspace_repository_access` | - | 11 |
| `execution_workspace_repository_roots` | - | 7 |
| `execution_workspace_restore_points` | - | 18 |
| `project_skill_sources` | `active`, `connection_id`, `project_id`, `refresh_agent_id`, `refresh_grant_id`, `refresh_local_trusted`, `refresh_user_id`, `repository_url`, `source_id` | 11 |
| `prompt_injection_invocations` | - | 28 |

Runtime code is unchanged. The registry is read by `check-migration-safety.ts` only, so the
effect is that a migration which rewrites one of these columns without a selective WHERE now
fails the lint. `execution_workspace_repository_access` and `execution_workspace_repository_roots`
are legacy ledgers with no runtime reader at the reviewed tree; they are classified non-predicate
with the condition "reclassify when a reader returns". The `muse_*`, `dot_*`, `grok_bot_*` and
`external_agent_holds` tables are in other parts of PLA-14194.
