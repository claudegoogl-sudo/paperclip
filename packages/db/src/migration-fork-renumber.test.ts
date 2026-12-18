import { createHash } from "node:crypto";
import fs from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import postgres from "postgres";
import { inspectMigrations } from "./client.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./test-embedded-postgres.js";

// Fork migrations live in the 0700+ range (doc/DATABASE.md, "Fork migration
// number range"). The upstream sync of v2026.1207.0 renamed the 25 fork files
// from 0452-0476 (installed, fork.82) via 0500-0524 to 0700-0724. The SQL is
// byte-identical, and the runner matches an applied migration by content hash,
// so an installation that applied the old names must not replay the renamed
// files. This test simulates that installation: it drops the journal rows of
// the migrations that are new in v2026.1207.0 and expects exactly those to be
// pending.

const UPSTREAM_1207_NEW_MIGRATIONS = [
  "0500_funny_malcolm_colcord.sql",
  "0501_charming_living_lightning.sql",
  "0502_dapper_hedge_knight.sql",
  "0503_melted_meggan.sql",
  "0504_lucky_pepper_potts.sql",
  "0505_nice_rawhide_kid.sql",
  "0506_nappy_agent_brand.sql",
  "0507_special_kang.sql",
  "0508_normal_riptide.sql",
  "0509_recover_exhausted_github_responses.sql",
  "0510_clear_speedball.sql",
  "0511_simple_the_hunter.sql",
  "0512_stormy_the_hood.sql",
  "0513_closed_wither.sql",
] as const;

const FORK_RENAMED_MIGRATIONS = [
  "0700_activity_log_run_id_set_null.sql",
  "0701_backfill_plugin_secret_bindings.sql",
  "0702_secret_binding_egress_allowlist.sql",
  "0703_egress_would_deny_observations.sql",
  "0704_activity_log_company_entity_created_idx.sql",
  "0705_usage_limit_parks.sql",
  "0706_heartbeat_runs_context_issue_idx.sql",
  "0707_run_history_retention.sql",
  "0708_secret_binding_posture_audit.sql",
  "0709_activity_log_actor_provenance.sql",
  "0710_cost_events_denormalise_run_identifier.sql",
  "0711_plugin_webhook_deliveries_retention.sql",
  "0712_agent_runtime_state_session_params.sql",
  "0713_plugin_config_egress_allowlist.sql",
  "0714_plugin_config_egress_would_deny_observations.sql",
  "0715_agent_api_keys_expires_at.sql",
  "0716_board_api_keys_scope_config.sql",
  "0717_task_bridge_auto_renew.sql",
  "0718_board_api_key_auth_events.sql",
  "0719_plugin_private_egress_optin.sql",
  "0720_instance_admission_holds.sql",
  "0721_secret_binding_posture_audit_actor_nullif.sql",
  "0722_plugin_tool_grants.sql",
  "0723_strip_creation_credential_hashes.sql",
  "0724_strip_secret_value_digests.sql",
] as const;

const cleanups: Array<() => Promise<void>> = [];
const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

function migrationHash(migrationFile: string): string {
  const content = fs.readFileSync(new URL(`./migrations/${migrationFile}`, import.meta.url), "utf8");
  return createHash("sha256").update(content).digest("hex");
}

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

describe("fork migration range", () => {
  it("keeps every renamed fork migration file in the 0700+ range", () => {
    for (const file of FORK_RENAMED_MIGRATIONS) {
      expect(Number(file.slice(0, 4)), file).toBeGreaterThanOrEqual(700);
      expect(fs.existsSync(new URL(`./migrations/${file}`, import.meta.url)), file).toBe(true);
    }
  });
});

describeEmbeddedPostgres("fork migration rename", () => {
  it(
    "replays no renamed fork migration on a database that applied the old names",
    async () => {
      const db = await startEmbeddedPostgresTestDatabase("paperclip-db-fork-renumber-");
      cleanups.push(db.cleanup);

      const sql = postgres(db.connectionString, { max: 1, onnotice: () => {} });
      try {
        for (const file of UPSTREAM_1207_NEW_MIGRATIONS) {
          await sql.unsafe(`DELETE FROM "drizzle"."__drizzle_migrations" WHERE hash = '${migrationHash(file)}'`);
        }
      } finally {
        await sql.end();
      }

      const state = await inspectMigrations(db.connectionString);
      expect(state.status).toBe("needsMigrations");
      if (state.status !== "needsMigrations") return;
      expect([...state.pendingMigrations].sort()).toEqual([...UPSTREAM_1207_NEW_MIGRATIONS].sort());
      for (const file of FORK_RENAMED_MIGRATIONS) {
        expect(state.pendingMigrations, file).not.toContain(file);
        expect(state.appliedMigrations, file).toContain(file);
      }
    },
    60_000,
  );
});
