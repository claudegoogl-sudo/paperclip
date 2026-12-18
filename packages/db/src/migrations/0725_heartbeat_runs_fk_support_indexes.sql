-- Index the referencing column of every foreign key that points at heartbeat_runs
-- and has no index on it, so deleting a run does not seq-scan each child table.
--
-- Why (PLA-14631): the run-history retention sweep (0459) deleted its batch of
-- 1,000 terminal heartbeat_runs with one DELETE and hit the 15 s statement
-- timeout on every pass, on every release since the sweep shipped (nothing was
-- ever pruned: heartbeat_runs holds ~55k rows and 1.7 GB). Deleting a parent
-- row makes Postgres probe every child table once per deleted row, with a
-- `WHERE <fk column> = $1` lookup (a lock probe for ON DELETE no action, an
-- UPDATE ... SET NULL for ON DELETE set null, a DELETE for cascade). The probe
-- can only use an index whose first column is the foreign-key column. 0459
-- added those indexes for cost_events, finance_events and agent_task_sessions,
-- but 52 other referencing columns (added by later migrations, or missed by
-- 0459) had none. On a restored copy of the live database each deleted run
-- seq-scanned about 30 child tables, among them issues (17k rows, twice),
-- issue_comments (52k rows, three times), document_revisions (46k),
-- workspace_operations (43k) and heartbeat_runs itself (55k, retry_of_run_id).
-- Measured on a scratch restore of the 2026-12-15 dump (EXPLAIN ANALYZE, rolled
-- back): batch of 100 runs = 13.5 s before (retry_of_run_id 3.8 s, the three
-- issue_comments run columns 5.7 s, document_revisions 1.3 s, issues 1.5 s),
-- so 1,000 runs overran the 15 s timeout (cancelled at 15 s). After this
-- migration 1,000 runs = 4.0 s, and 20 committed batches of 1,000 took 1.7-10.5 s
-- each (95 s for 20,000 runs), with no foreign-key error. Building the 52
-- indexes took 0.4 s on that copy.
--
-- Every index is partial on `IS NOT NULL`: the probe is an equality lookup, and
-- equality implies not null, so the planner uses the index for it, while the
-- mostly-null columns (deleted_by_run_id, retry_of_run_id, ...) stay tiny.
-- Composite foreign keys (company_id, issue_id, run_id) are served by the index
-- on their run column: a run id is a uuid and selects at most a few rows.
--
-- Idempotent: CREATE INDEX IF NOT EXISTS. No rows change.
-- Guard: heartbeat-runs-fk-indexes-migration.test.ts fails when a later
-- migration adds a foreign key to heartbeat_runs(id) without such an index.

CREATE INDEX IF NOT EXISTS "agent_commentary_run_id_idx" ON "agent_commentary" USING btree ("run_id") WHERE "run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "agent_instruction_working_copies_run_id_idx" ON "agent_instruction_working_copies" USING btree ("run_id") WHERE "run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "browser_use_runs_heartbeat_run_id_idx" ON "browser_use_runs" USING btree ("heartbeat_run_id") WHERE "heartbeat_run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "budget_reservations_run_id_idx" ON "budget_reservations" USING btree ("run_id") WHERE "run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "budget_resume_claims_run_id_idx" ON "budget_resume_claims" USING btree ("run_id") WHERE "run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "chat_completion_deliveries_target_run_id_idx" ON "chat_completion_deliveries" USING btree ("target_run_id") WHERE "target_run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "chat_github_reviews_run_id_idx" ON "chat_github_reviews" USING btree ("run_id") WHERE "run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "company_secret_proposals_origin_run_id_idx" ON "company_secret_proposals" USING btree ("origin_run_id") WHERE "origin_run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "connection_token_issuances_run_id_idx" ON "connection_token_issuances" USING btree ("run_id") WHERE "run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "decision_bundles_origin_run_id_idx" ON "decision_bundles" USING btree ("origin_run_id") WHERE "origin_run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "decision_queue_items_added_by_run_id_idx" ON "decision_queue_items" USING btree ("added_by_run_id") WHERE "added_by_run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "decision_queues_created_by_run_id_idx" ON "decision_queues" USING btree ("created_by_run_id") WHERE "created_by_run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "decision_retention_archived_by_run_id_idx" ON "decision_retention" USING btree ("archived_by_run_id") WHERE "archived_by_run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "decision_triage_set_by_run_id_idx" ON "decision_triage" USING btree ("set_by_run_id") WHERE "set_by_run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "decision_triage_events_actor_run_id_idx" ON "decision_triage_events" USING btree ("actor_run_id") WHERE "actor_run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "decisions_origin_run_id_idx" ON "decisions" USING btree ("origin_run_id") WHERE "origin_run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "document_annotation_comments_created_by_run_id_idx" ON "document_annotation_comments" USING btree ("created_by_run_id") WHERE "created_by_run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "document_revisions_created_by_run_id_idx" ON "document_revisions" USING btree ("created_by_run_id") WHERE "created_by_run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "execution_workspace_runtime_leases_owner_run_id_idx" ON "execution_workspace_runtime_leases" USING btree ("owner_run_id") WHERE "owner_run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "heartbeat_run_watchdog_decisions_created_by_run_id_idx" ON "heartbeat_run_watchdog_decisions" USING btree ("created_by_run_id") WHERE "created_by_run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "heartbeat_run_watchdog_decisions_run_id_idx" ON "heartbeat_run_watchdog_decisions" USING btree ("run_id") WHERE "run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "heartbeat_runs_retry_of_run_id_idx" ON "heartbeat_runs" USING btree ("retry_of_run_id") WHERE "retry_of_run_id" IS NOT NULL;--> statement-breakpoint
-- paperclip:migration-safety-ignore large-create-index-not-concurrently: CONCURRENTLY cannot run inside the migration runner's transaction (applyPendingMigrations wraps every migration file in an explicit BEGIN/COMMIT; CREATE INDEX CONCURRENTLY fails with SQLSTATE 25001 in that shape, same constraint documented on 0140, 0142 and 0459). Accepting the plain build: it takes a SHARE lock that blocks writes to the table for the build duration (reads are unaffected). Partial IS NOT NULL index over a mostly-null or small column; all 52 builds took 0.4 s on a restored copy of the live database. Migrations run at startup before the server serves traffic, so the lock window does not overlap live writes.
CREATE INDEX IF NOT EXISTS "issue_comments_created_by_run_id_idx" ON "issue_comments" USING btree ("created_by_run_id") WHERE "created_by_run_id" IS NOT NULL;--> statement-breakpoint
-- paperclip:migration-safety-ignore large-create-index-not-concurrently: CONCURRENTLY cannot run inside the migration runner's transaction (applyPendingMigrations wraps every migration file in an explicit BEGIN/COMMIT; CREATE INDEX CONCURRENTLY fails with SQLSTATE 25001 in that shape, same constraint documented on 0140, 0142 and 0459). Accepting the plain build: it takes a SHARE lock that blocks writes to the table for the build duration (reads are unaffected). Partial IS NOT NULL index over a mostly-null or small column; all 52 builds took 0.4 s on a restored copy of the live database. Migrations run at startup before the server serves traffic, so the lock window does not overlap live writes.
CREATE INDEX IF NOT EXISTS "issue_comments_deleted_by_run_id_idx" ON "issue_comments" USING btree ("deleted_by_run_id") WHERE "deleted_by_run_id" IS NOT NULL;--> statement-breakpoint
-- paperclip:migration-safety-ignore large-create-index-not-concurrently: CONCURRENTLY cannot run inside the migration runner's transaction (applyPendingMigrations wraps every migration file in an explicit BEGIN/COMMIT; CREATE INDEX CONCURRENTLY fails with SQLSTATE 25001 in that shape, same constraint documented on 0140, 0142 and 0459). Accepting the plain build: it takes a SHARE lock that blocks writes to the table for the build duration (reads are unaffected). Partial IS NOT NULL index over a mostly-null or small column; all 52 builds took 0.4 s on a restored copy of the live database. Migrations run at startup before the server serves traffic, so the lock window does not overlap live writes.
CREATE INDEX IF NOT EXISTS "issue_comments_derived_created_by_run_id_idx" ON "issue_comments" USING btree ("derived_created_by_run_id") WHERE "derived_created_by_run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "issue_execution_decisions_created_by_run_id_idx" ON "issue_execution_decisions" USING btree ("created_by_run_id") WHERE "created_by_run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "issue_inbox_archives_archived_by_run_id_idx" ON "issue_inbox_archives" USING btree ("archived_by_run_id") WHERE "archived_by_run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "issue_plan_decompositions_owner_run_id_idx" ON "issue_plan_decompositions" USING btree ("owner_run_id") WHERE "owner_run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "issue_question_response_deliveries_source_run_id_idx" ON "issue_question_response_deliveries" USING btree ("source_run_id") WHERE "source_run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "issue_question_response_deliveries_target_run_id_idx" ON "issue_question_response_deliveries" USING btree ("target_run_id") WHERE "target_run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "issue_thread_interactions_resolved_by_run_id_idx" ON "issue_thread_interactions" USING btree ("resolved_by_run_id") WHERE "resolved_by_run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "issue_thread_interactions_source_run_id_idx" ON "issue_thread_interactions" USING btree ("source_run_id") WHERE "source_run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "issue_tree_hold_members_active_run_id_idx" ON "issue_tree_hold_members" USING btree ("active_run_id") WHERE "active_run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "issue_tree_holds_created_by_run_id_idx" ON "issue_tree_holds" USING btree ("created_by_run_id") WHERE "created_by_run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "issue_tree_holds_released_by_run_id_idx" ON "issue_tree_holds" USING btree ("released_by_run_id") WHERE "released_by_run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "issue_watchdogs_created_by_run_id_idx" ON "issue_watchdogs" USING btree ("created_by_run_id") WHERE "created_by_run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "issue_watchdogs_updated_by_run_id_idx" ON "issue_watchdogs" USING btree ("updated_by_run_id") WHERE "updated_by_run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "issue_work_products_created_by_run_id_idx" ON "issue_work_products" USING btree ("created_by_run_id") WHERE "created_by_run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "issues_checkout_run_id_idx" ON "issues" USING btree ("checkout_run_id") WHERE "checkout_run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "issues_execution_run_id_idx" ON "issues" USING btree ("execution_run_id") WHERE "execution_run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "native_run_finalizations_run_id_idx" ON "native_run_finalizations" USING btree ("run_id") WHERE "run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "native_runner_checkpoints_run_id_idx" ON "native_runner_checkpoints" USING btree ("run_id") WHERE "run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "routine_revisions_created_by_run_id_idx" ON "routine_revisions" USING btree ("created_by_run_id") WHERE "created_by_run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "run_usage_receipts_run_id_idx" ON "run_usage_receipts" USING btree ("run_id") WHERE "run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "runner_api_response_reservations_run_id_idx" ON "runner_api_response_reservations" USING btree ("run_id") WHERE "run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "status_card_updates_run_id_idx" ON "status_card_updates" USING btree ("run_id") WHERE "run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "tool_call_events_run_id_idx" ON "tool_call_events" USING btree ("run_id") WHERE "run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "tool_gateway_sessions_run_id_idx" ON "tool_gateway_sessions" USING btree ("run_id") WHERE "run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "tool_invocations_run_id_idx" ON "tool_invocations" USING btree ("run_id") WHERE "run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "usage_limit_parks_source_run_id_idx" ON "usage_limit_parks" USING btree ("source_run_id") WHERE "source_run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "work_assessments_run_id_idx" ON "work_assessments" USING btree ("run_id") WHERE "run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "workspace_operations_heartbeat_run_id_idx" ON "workspace_operations" USING btree ("heartbeat_run_id") WHERE "heartbeat_run_id" IS NOT NULL;
