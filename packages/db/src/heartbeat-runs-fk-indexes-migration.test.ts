import { readFile } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import postgres from "postgres";
import { applyPendingMigrations } from "./client.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./test-embedded-postgres.js";

// Migration 0725 indexes the referencing column of every foreign key that points at
// heartbeat_runs (0726 adds tool_mcp_app_views.run_id, a table the 1207 sync brought in). Without an index, deleting one run makes Postgres seq-scan each child
// table once (the referential-integrity probe), so the 1,000-row retention batch ran far
// past the 15 s statement timeout (PLA-14631).
//
// The first test is the guard: it fails for ANY foreign key to heartbeat_runs(id), present
// or added later, whose referencing column has no index the probe can use.

const MIGRATION_URL = new URL("./migrations/0725_heartbeat_runs_fk_support_indexes.sql", import.meta.url);

const cleanups: Array<() => Promise<void>> = [];
const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

async function createMigratedDatabase(): Promise<string> {
  const db = await startEmbeddedPostgresTestDatabase("paperclip-db-run-fk-index-");
  cleanups.push(db.cleanup);
  await applyPendingMigrations(db.connectionString);
  return db.connectionString;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    await cleanup?.();
  }
});

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping heartbeat_runs FK index tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported"}`,
  );
}

type FkColumn = { child_table: string; child_column: string; constraint_name: string; indexed: boolean };

/**
 * Every (child table, child column) pair that references heartbeat_runs.id, with whether
 * a valid index leads with that column. A partial index counts only when its predicate is
 * `<column> IS NOT NULL`: the probe is `WHERE <column> = $1`, which implies that predicate,
 * while any other predicate hides rows from the probe.
 */
const FK_COLUMNS_SQL = `
  SELECT cl.relname AS child_table,
         att.attname AS child_column,
         con.conname AS constraint_name,
         EXISTS (
           SELECT 1 FROM pg_index idx
            WHERE idx.indrelid = con.conrelid
              AND idx.indisvalid
              AND idx.indexprs IS NULL
              AND idx.indkey[0] = att.attnum
              AND (
                idx.indpred IS NULL
                OR pg_get_expr(idx.indpred, idx.indrelid) ~ ('^\\(?"?' || att.attname || '"? IS NOT NULL\\)?$')
              )
         ) AS indexed
    FROM pg_constraint con
    JOIN pg_class cl ON cl.oid = con.conrelid
    JOIN pg_class parent ON parent.oid = con.confrelid AND parent.relname = 'heartbeat_runs'
    JOIN pg_namespace pn ON pn.oid = parent.relnamespace AND pn.nspname = 'public'
    CROSS JOIN LATERAL unnest(con.conkey, con.confkey) AS k(child_attnum, parent_attnum)
    JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = k.child_attnum
    JOIN pg_attribute patt ON patt.attrelid = con.confrelid AND patt.attnum = k.parent_attnum AND patt.attname = 'id'
   WHERE con.contype = 'f'
   ORDER BY cl.relname, att.attname`;

describeEmbeddedPostgres("heartbeat_runs foreign-key support indexes (migration 0725)", () => {
  it(
    "every foreign key to heartbeat_runs(id) has an index on its referencing column",
    async () => {
      const connectionString = await createMigratedDatabase();
      const sql = postgres(connectionString, { max: 1, onnotice: () => {} });
      try {
        const columns = await sql.unsafe<FkColumn[]>(FK_COLUMNS_SQL);
        // Sanity: the query sees the foreign keys (a broken query would pass vacuously).
        expect(columns.length).toBeGreaterThan(40);
        expect(columns.map((c) => `${c.child_table}.${c.child_column}`)).toEqual(
          expect.arrayContaining(["issues.execution_run_id", "issue_comments.deleted_by_run_id", "cost_events.heartbeat_run_id"]),
        );
        const unindexed = columns.filter((c) => !c.indexed).map((c) => `${c.child_table}.${c.child_column} (${c.constraint_name})`);
        expect(
          unindexed,
          "add `CREATE INDEX IF NOT EXISTS ... (<column>) WHERE <column> IS NOT NULL` in a new migration",
        ).toEqual([]);
      } finally {
        await sql.end();
      }
    },
    180_000,
  );

  it(
    "the foreign-key probe on a nullable referencing column uses the partial index",
    async () => {
      const connectionString = await createMigratedDatabase();
      const sql = postgres(connectionString, { max: 1, onnotice: () => {} });
      try {
        // The referential-integrity trigger runs a prepared statement with a generic plan:
        // reproduce that, and force the planner off Seq Scan so the plan shows whether the
        // index is usable at all on an empty table.
        await sql.begin(async (tx) => {
          await tx.unsafe(`SET LOCAL enable_seqscan = off`);
          await tx.unsafe(`SET LOCAL plan_cache_mode = force_generic_plan`);
          await tx.unsafe(`PREPARE fk_probe (uuid) AS SELECT 1 FROM ONLY issues WHERE execution_run_id = $1`);
          const plan = (await tx.unsafe<{ "QUERY PLAN": string }[]>(`EXPLAIN EXECUTE fk_probe ('00000000-0000-0000-0000-000000000000')`))
            .map((row) => row["QUERY PLAN"])
            .join("\n");
          expect(plan).toContain("issues_execution_run_id_idx");
        });
      } finally {
        await sql.end();
      }
    },
    180_000,
  );

  it(
    "deleting a run nulls or cascades every child reference",
    async () => {
      const connectionString = await createMigratedDatabase();
      const sql = postgres(connectionString, { max: 1, onnotice: () => {} });
      try {
        const [company] = await sql.unsafe<{ id: string }[]>(`INSERT INTO "companies" ("name") VALUES ('fk index co') RETURNING id`);
        const [agent] = await sql.unsafe<{ id: string }[]>(
          `INSERT INTO "agents" ("company_id", "name") VALUES ($1, 'fk index agent') RETURNING id`,
          [company.id],
        );
        const [run] = await sql.unsafe<{ id: string }[]>(
          `INSERT INTO "heartbeat_runs" ("company_id", "agent_id", "status") VALUES ($1, $2, 'succeeded') RETURNING id`,
          [company.id, agent.id],
        );
        const [retry] = await sql.unsafe<{ id: string }[]>(
          `INSERT INTO "heartbeat_runs" ("company_id", "agent_id", "status", "retry_of_run_id") VALUES ($1, $2, 'succeeded', $3) RETURNING id`,
          [company.id, agent.id, run.id],
        );
        const [issue] = await sql.unsafe<{ id: string }[]>(
          `INSERT INTO "issues" ("company_id", "title", "execution_run_id") VALUES ($1, 'fk index issue', $2) RETURNING id`,
          [company.id, run.id],
        );

        await sql.unsafe(`DELETE FROM "heartbeat_runs" WHERE id = $1`, [run.id]);

        const [survivingIssue] = await sql.unsafe<{ execution_run_id: string | null }[]>(
          `SELECT execution_run_id FROM "issues" WHERE id = $1`,
          [issue.id],
        );
        expect(survivingIssue).toBeDefined();
        expect(survivingIssue.execution_run_id).toBeNull();
        const [survivingRetry] = await sql.unsafe<{ retry_of_run_id: string | null }[]>(
          `SELECT retry_of_run_id FROM "heartbeat_runs" WHERE id = $1`,
          [retry.id],
        );
        expect(survivingRetry).toBeDefined();
        expect(survivingRetry.retry_of_run_id).toBeNull();
      } finally {
        await sql.end();
      }
    },
    180_000,
  );

  it(
    "is re-runnable (IF NOT EXISTS converges)",
    async () => {
      const connectionString = await createMigratedDatabase();
      const migrationSql = (await readFile(MIGRATION_URL, "utf8")).replaceAll("--> statement-breakpoint", "");
      const sql = postgres(connectionString, { max: 1, onnotice: () => {} });
      try {
        for (let i = 0; i < 2; i += 1) {
          await expect(sql.unsafe(migrationSql)).resolves.toBeDefined();
        }
        const columns = await sql.unsafe<FkColumn[]>(FK_COLUMNS_SQL);
        expect(columns.filter((c) => !c.indexed)).toEqual([]);
      } finally {
        await sql.end();
      }
    },
    180_000,
  );
});
