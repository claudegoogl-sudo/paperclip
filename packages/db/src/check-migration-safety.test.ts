import { readFileSync } from "node:fs";
import { boolean, pgTable, text, uuid } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import {
  analyzeMigrationSafety,
  assertSecurityBaselineReasons,
  runMigrationSafetyCheck,
  type MigrationSafetyInput,
} from "./check-migration-safety.js";
import { MIGRATION_SAFETY_BASELINE } from "./migration-safety-baseline.js";
import * as schema from "./schema/index.js";
import {
  assertSchemaColumnsClassified,
  assertSecurityPostureColumnsResolve,
  buildSchemaColumnIndex,
  postureColumnsForTable,
  SECURITY_POSTURE_COLUMNS,
  type SecurityPostureColumn,
} from "./security-posture-columns.js";
import {
  SECURITY_POSTURE_REJECTIONS,
  type SecurityPostureRejection,
} from "./security-posture-rejections.js";
import {
  TABLE_SIZE_ESTIMATE_FACTOR,
  TABLE_SIZE_BUCKET_THRESHOLDS,
  type TableSizeEstimate,
} from "./table-size-estimates.js";

const testEstimates: readonly TableSizeEstimate[] = [
  {
    table: "issue_comments",
    localRows: 5_034,
    estimateFactor: TABLE_SIZE_ESTIMATE_FACTOR,
    estimatedRows: 5_034 * TABLE_SIZE_ESTIMATE_FACTOR,
    bucket: "large",
  },
  {
    table: "companies",
    localRows: 1,
    estimateFactor: TABLE_SIZE_ESTIMATE_FACTOR,
    estimatedRows: TABLE_SIZE_ESTIMATE_FACTOR,
    bucket: "small",
  },
];

function analyze(sql: string) {
  const migrations: readonly MigrationSafetyInput[] = [{ fileName: "9999_fixture.sql", sql }];
  return analyzeMigrationSafety(migrations, { baselineIds: [], estimates: testEstimates });
}

describe("migration safety check", () => {
  it("documents the large table threshold used by the estimates", () => {
    expect(TABLE_SIZE_BUCKET_THRESHOLDS.largeRows).toBe(1_000_000);
    expect(testEstimates[0]?.estimatedRows).toBeGreaterThanOrEqual(
      TABLE_SIZE_BUCKET_THRESHOLDS.largeRows,
    );
  });

  it("fails a 0126-shaped batched loop over a large table without a support index", () => {
    const result = analyze(`
      DO $$
      DECLARE
        last_comment_id uuid := '00000000-0000-0000-0000-000000000000'::uuid;
      BEGIN
        LOOP
          WITH batch AS MATERIALIZED (
            SELECT c."id"
            FROM "issue_comments" c
            WHERE c."id" > last_comment_id
              AND c."author_agent_id" IS NULL
            ORDER BY c."id"
            LIMIT 5000
          )
          UPDATE "issue_comments" c
          SET "derived_author_agent_id" = NULL
          FROM batch b
          WHERE c."id" = b."id";

          EXIT WHEN NOT FOUND;
        END LOOP;
      END $$;
    `);

    expect(result.newFindings.map((finding) => finding.rule)).toEqual(
      expect.arrayContaining([
        "loop-mutation-large-table",
        "batched-mutation-large-table-missing-index",
      ]),
    );
    expect(result.newFindings[0]?.table).toBe("issue_comments");
  });

  it("passes the same bounded large-table backfill when a matching concurrent support index exists", () => {
    const result = analyze(`
      CREATE INDEX CONCURRENTLY IF NOT EXISTS "issue_comments_fixture_backfill_idx"
        ON "issue_comments" USING btree ("id")
        WHERE "author_agent_id" IS NULL;--> statement-breakpoint
      DO $$
      DECLARE
        last_comment_id uuid := '00000000-0000-0000-0000-000000000000'::uuid;
      BEGIN
        LOOP
          WITH batch AS MATERIALIZED (
            SELECT c."id"
            FROM "issue_comments" c
            WHERE c."id" > last_comment_id
              AND c."author_agent_id" IS NULL
            ORDER BY c."id"
            LIMIT 5000
          )
          UPDATE "issue_comments" c
          SET "derived_author_agent_id" = NULL
          FROM batch b
          WHERE c."id" = b."id";

          EXIT WHEN NOT FOUND;
        END LOOP;
      END $$;
    `);

    expect(result.newFindings).toEqual([]);
  });

  it("does not suppress missing-index finding when a partial support index predicate is incompatible with the batch WHERE", () => {
    const result = analyze(`
      CREATE INDEX CONCURRENTLY IF NOT EXISTS "issue_comments_fixture_backfill_idx"
        ON "issue_comments" USING btree ("id")
        WHERE "author_agent_id" IS NOT NULL;--> statement-breakpoint
      DO $$
      DECLARE
        last_comment_id uuid := '00000000-0000-0000-0000-000000000000'::uuid;
      BEGIN
        LOOP
          WITH batch AS MATERIALIZED (
            SELECT c."id"
            FROM "issue_comments" c
            WHERE c."id" > last_comment_id
              AND c."author_agent_id" IS NULL
            ORDER BY c."id"
            LIMIT 5000
          )
          UPDATE "issue_comments" c
          SET "derived_author_agent_id" = NULL
          FROM batch b
          WHERE c."id" = b."id";

          EXIT WHEN NOT FOUND;
        END LOOP;
      END $$;
    `);

    expect(result.newFindings.map((finding) => finding.rule)).toContain(
      "batched-mutation-large-table-missing-index",
    );
  });

  it("passes a batched backfill over a small-bucket table", () => {
    const result = analyze(`
      DO $$
      BEGIN
        LOOP
          WITH batch AS (
            SELECT "id"
            FROM "companies"
            ORDER BY "id"
            LIMIT 100
          )
          UPDATE "companies" c
          SET "description" = c."description"
          FROM batch b
          WHERE c."id" = b."id";

          EXIT WHEN NOT FOUND;
        END LOOP;
      END $$;
    `);

    expect(result.newFindings).toEqual([]);
  });

  it("flags UPDATE ... FROM (SELECT ... LIMIT N) subquery batch on a large table", () => {
    const result = analyze(`
      UPDATE "issue_comments" c
      SET "derived_author_agent_id" = NULL
      FROM (
        SELECT "id"
        FROM "issue_comments"
        WHERE "author_agent_id" IS NULL
        ORDER BY "id"
        LIMIT 5000
      ) batch
      WHERE c."id" = batch."id";
    `);

    expect(result.newFindings.map((f) => f.rule)).toContain(
      "batched-mutation-large-table-missing-index",
    );
  });

  it("flags UPDATE ... FROM (SELECT ... FETCH FIRST N ROWS ONLY) subquery batch on a large table", () => {
    const result = analyze(`
      UPDATE "issue_comments" c
      SET "derived_author_agent_id" = NULL
      FROM (
        SELECT "id"
        FROM "issue_comments"
        WHERE "author_agent_id" IS NULL
        ORDER BY "id"
        FETCH FIRST 5000 ROWS ONLY
      ) batch
      WHERE c."id" = batch."id";
    `);

    expect(result.newFindings.map((f) => f.rule)).toContain(
      "batched-mutation-large-table-missing-index",
    );
  });

  it("flags UPDATE ... FROM (SELECT ... FETCH NEXT N ROWS ONLY) subquery batch on a large table", () => {
    const result = analyze(`
      UPDATE "issue_comments" c
      SET "derived_author_agent_id" = NULL
      FROM (
        SELECT "id"
        FROM "issue_comments"
        WHERE "author_agent_id" IS NULL
        ORDER BY "id"
        FETCH NEXT 5000 ROWS ONLY
      ) batch
      WHERE c."id" = batch."id";
    `);

    expect(result.newFindings.map((f) => f.rule)).toContain(
      "batched-mutation-large-table-missing-index",
    );
  });

  it("flags UPDATE ... FROM (SELECT ... FETCH FIRST N ROWS WITH TIES) subquery batch on a large table", () => {
    const result = analyze(`
      UPDATE "issue_comments" c
      SET "derived_author_agent_id" = NULL
      FROM (
        SELECT "id"
        FROM "issue_comments"
        WHERE "author_agent_id" IS NULL
        ORDER BY "id"
        FETCH FIRST 5000 ROWS WITH TIES
      ) batch
      WHERE c."id" = batch."id";
    `);

    expect(result.newFindings.map((f) => f.rule)).toContain(
      "batched-mutation-large-table-missing-index",
    );
  });

  it("flags UPDATE ... FROM (SELECT ... FETCH FIRST ROW ONLY) subquery batch on a large table", () => {
    const result = analyze(`
      UPDATE "issue_comments" c
      SET "derived_author_agent_id" = NULL
      FROM (
        SELECT "id"
        FROM "issue_comments"
        WHERE "author_agent_id" IS NULL
        ORDER BY "id"
        FETCH FIRST ROW ONLY
      ) batch
      WHERE c."id" = batch."id";
    `);

    expect(result.newFindings.map((f) => f.rule)).toContain(
      "batched-mutation-large-table-missing-index",
    );
  });

  it("flags UPDATE ... WHERE IN (SELECT ... LIMIT N) subquery batch on a large table", () => {
    const result = analyze(`
      UPDATE "issue_comments"
      SET "derived_author_agent_id" = NULL
      WHERE "id" IN (
        SELECT "id"
        FROM "issue_comments"
        WHERE "author_agent_id" IS NULL
        ORDER BY "id"
        LIMIT 5000
      );
    `);

    expect(result.newFindings.map((f) => f.rule)).toContain(
      "batched-mutation-large-table-missing-index",
    );
  });

  it("flags a CTE with a selective WHERE when the outer UPDATE has no WHERE clause", () => {
    const result = analyze(`
      WITH selective AS (
        SELECT "id" FROM "issue_comments" WHERE "author_agent_id" IS NULL
      )
      UPDATE "issue_comments"
      SET "derived_author_agent_id" = NULL
      FROM selective;
    `);

    expect(result.newFindings.map((f) => f.rule)).toContain(
      "full-table-mutation-large-table",
    );
  });

  it("does not treat WHERE inside a block comment as a selective predicate", () => {
    const result = analyze(`
      UPDATE "issue_comments"
      SET "derived_author_agent_id" = NULL /* ignored
        /* nested WHERE "id" > '0' */
        still ignored
      */;
    `);

    expect(result.newFindings.map((f) => f.rule)).toContain(
      "full-table-mutation-large-table",
    );
  });

  it("does not treat WHERE inside an inline line comment as a selective predicate", () => {
    const result = analyze(`
      UPDATE "issue_comments"
      SET "derived_author_agent_id" = NULL -- WHERE "id" > '0'
    `);

    expect(result.newFindings.map((f) => f.rule)).toContain(
      "full-table-mutation-large-table",
    );
  });

  it("does not treat WHERE inside a string literal as a selective predicate", () => {
    const result = analyze(`
      UPDATE "issue_comments"
      SET "body" = 'WHERE "id" > ''0''';
    `);

    expect(result.newFindings.map((f) => f.rule)).toContain(
      "full-table-mutation-large-table",
    );
  });

  it("does not treat WHERE inside a tagged dollar-quoted string as a selective predicate", () => {
    const result = analyze(`
      UPDATE "issue_comments"
      SET "body" = $msg$WHERE "id" > '0'$msg$;
    `);

    expect(result.newFindings.map((f) => f.rule)).toContain(
      "full-table-mutation-large-table",
    );
  });

  it("does not treat WHERE inside an untagged dollar-quoted string as a selective predicate", () => {
    const result = analyze(`
      UPDATE "issue_comments"
      SET "body" = $$WHERE "id" > '0'$$;
    `);

    expect(result.newFindings.map((f) => f.rule)).toContain(
      "full-table-mutation-large-table",
    );
  });

  it("still accepts a real selective WHERE clause", () => {
    const result = analyze(`
      UPDATE "issue_comments"
      SET "derived_author_agent_id" = NULL
      WHERE "id" > '0';
    `);

    expect(result.newFindings.map((f) => f.rule)).not.toContain(
      "full-table-mutation-large-table",
    );
  });

  it("does not suppress full-table finding when WHERE only constrains a joined table", () => {
    const result = analyze(`
      UPDATE "issue_comments"
        SET "derived_author_agent_id" = NULL
        FROM "companies"
        WHERE "companies"."id" = '00000000-0000-0000-0000-000000000000';
    `);

    expect(result.newFindings.map((f) => f.rule)).toContain(
      "full-table-mutation-large-table",
    );
  });

  it("does not suppress full-table finding when WHERE only constrains a joined table via an unquoted alias", () => {
    const result = analyze(`
      UPDATE "issue_comments"
        SET "derived_author_agent_id" = NULL
        FROM "companies" c
        WHERE c."id" = '00000000-0000-0000-0000-000000000000';
    `);

    expect(result.newFindings.map((f) => f.rule)).toContain(
      "full-table-mutation-large-table",
    );
  });

  it("does not suppress full-table finding when WHERE only constrains an unquoted joined table", () => {
    const result = analyze(`
      UPDATE "issue_comments"
        SET "derived_author_agent_id" = NULL
        FROM companies
        WHERE companies.id = '00000000-0000-0000-0000-000000000000';
    `);

    expect(result.newFindings.map((f) => f.rule)).toContain(
      "full-table-mutation-large-table",
    );
  });

  it("does not suppress missing-index finding when support index uses an expression", () => {
    const result = analyze(`
      CREATE INDEX CONCURRENTLY IF NOT EXISTS "issue_comments_expr_idx"
        ON "issue_comments" ((lower("body")));--> statement-breakpoint
      UPDATE "issue_comments" c
        SET "derived_author_agent_id" = NULL
        FROM (
          SELECT "id"
          FROM "issue_comments"
          ORDER BY "id"
          LIMIT 5000
        ) b
        WHERE c."id" = b."id";
    `);

    expect(result.newFindings.map((f) => f.rule)).toContain(
      "batched-mutation-large-table-missing-index",
    );
  });

  it("flags a batch backfill when the support index does not cover the ORDER BY key", () => {
    const result = analyze(`
      CREATE INDEX CONCURRENTLY IF NOT EXISTS "issue_comments_author_idx"
        ON "issue_comments" ("author_agent_id");--> statement-breakpoint
      DO $$
      DECLARE
        last_id uuid := '00000000-0000-0000-0000-000000000000'::uuid;
      BEGIN
        LOOP
          WITH batch AS MATERIALIZED (
            SELECT "id"
            FROM "issue_comments"
            WHERE "id" > last_id
            ORDER BY "id"
            LIMIT 5000
          )
          UPDATE "issue_comments" c
          SET "derived_author_agent_id" = NULL
          FROM batch b
          WHERE c."id" = b."id";

          EXIT WHEN NOT FOUND;
        END LOOP;
      END $$;
    `);

    expect(result.newFindings.map((f) => f.rule)).toContain(
      "batched-mutation-large-table-missing-index",
    );
  });

  it("flags a batch backfill when the support index only covers a later ORDER BY column", () => {
    const result = analyze(`
      CREATE INDEX CONCURRENTLY IF NOT EXISTS "issue_comments_created_idx"
        ON "issue_comments" ("created_at");--> statement-breakpoint
      DO $$
      DECLARE
        last_id uuid := '00000000-0000-0000-0000-000000000000'::uuid;
      BEGIN
        LOOP
          WITH batch AS MATERIALIZED (
            SELECT "id"
            FROM "issue_comments"
            WHERE "id" > last_id
            ORDER BY "id", "created_at"
            LIMIT 5000
          )
          UPDATE "issue_comments" c
          SET "derived_author_agent_id" = NULL
          FROM batch b
          WHERE c."id" = b."id";

          EXIT WHEN NOT FOUND;
        END LOOP;
      END $$;
    `);

    expect(result.newFindings.map((f) => f.rule)).toContain(
      "batched-mutation-large-table-missing-index",
    );
  });

  it("honors suppressions only when they name a rule and reason", () => {
    const result = analyze(`
      -- paperclip:migration-safety-ignore full-table-mutation-large-table: one-time metadata reset approved in issue thread
      UPDATE "issue_comments"
      SET "derived_author_source" = NULL;
    `);

    expect(result.newFindings).toEqual([]);
  });
});

const POSTURE_RULE = "unqualified-mutation-security-posture-column";
const MIGRATION_0233 = "0702_secret_binding_egress_allowlist.sql";

function postureFindings(sql: string) {
  return analyze(sql).newFindings.filter((finding) => finding.rule === POSTURE_RULE);
}

describe("unqualified mutation of a security-posture column", () => {
  // The regression test that matters: the real historical statement, read off
  // disk, not a synthetic reconstruction of it.
  const migration0138 = readFileSync(
    new URL(`./migrations/${MIGRATION_0233}`, import.meta.url),
    "utf8",
  );

  it("fires as an error on the real 0225 text that flattened every binding", () => {
    const result = analyzeMigrationSafety([{ fileName: MIGRATION_0233, sql: migration0138 }], {
      baselineIds: [],
      estimates: testEstimates,
    });

    const finding = result.newFindings.find((entry) => entry.rule === POSTURE_RULE);
    expect(finding).toBeDefined();
    expect(finding?.severity).toBe("error");
    expect(finding?.table).toBe("company_secret_bindings");
    expect(finding?.message).toContain("egress_allowlist_enforced");
    expect(finding?.statement).toContain('UPDATE "company_secret_bindings"');
  });

  it("does not lean on a migration's own claim that its write runs once", () => {
    // 0225's header used to assert "The UPDATE runs once (drizzle journal-gated)"
    // and the re-run that flattened the flag disproved it. That header has since
    // been rewritten, so the claim is pinned here as a fixture rather than read
    // off 0225: the property under test is that the rule scores the statement,
    // never the migration's narration of its own execution. Asserting on 0225's
    // prose coupled this test to a comment and broke it when the prose was fixed.
    const claimsRunOnce = `
      -- The UPDATE runs once (drizzle journal-gated); new rows are untouched.
      UPDATE "company_secret_bindings" SET "egress_allowlist_enforced" = false;
    `;
    expect(postureFindings(claimsRunOnce)).toHaveLength(1);

    // The live file still has to produce exactly one finding, whatever its header
    // says today -- that is the half of the old assertion worth keeping.
    expect(postureFindings(migration0138)).toHaveLength(1);
  });

  it("keeps 0225 green in CI through a baseline entry that states a reason", () => {
    const result = analyzeMigrationSafety([{ fileName: MIGRATION_0233, sql: migration0138 }], {
      estimates: testEstimates,
    });
    expect(result.newFindings).toEqual([]);
    expect(result.baselineFindings.map((entry) => entry.rule)).toContain(POSTURE_RULE);

    // Select by migration, not just rule: the merged baseline carries older
    // upstream entries with the same rule (e.g. 0173), and `.find` on the
    // rule alone would return whichever lands first in the array.
    const entry = MIGRATION_SAFETY_BASELINE.find(
      (candidate) => candidate.rule === POSTURE_RULE && candidate.migration === MIGRATION_0233,
    );
    expect(entry?.migration).toBe(MIGRATION_0233);
    expect(entry?.reason.trim().length).toBeGreaterThan(20);
  });

  it("covers the in-flight rewrite of 0225 so either merge order stays green", () => {
    // A separate change rewrites 0225's rollout UPDATE into a DO block gated on
    // whether that run created the column. The finding id hashes the normalized
    // statement, so the rewrite produces a different id — whichever change lands
    // second would go red on an uncovered finding. Both texts are baselined.
    // The rule still fires on the rewritten form by design: it recognises a
    // selective WHERE, not an arbitrary PL/pgSQL guard.
    const rewritten = `
      DO $$
      DECLARE
        column_existed boolean;
      BEGIN
        SELECT EXISTS (
          SELECT 1
          FROM pg_attribute
          WHERE attrelid = to_regclass('"company_secret_bindings"')
            AND attname = 'egress_allowlist_enforced'
            AND attnum > 0
            AND NOT attisdropped
        ) INTO column_existed;

        ALTER TABLE "company_secret_bindings"
          ADD COLUMN IF NOT EXISTS "egress_allowlist_enforced" boolean DEFAULT true NOT NULL;

        IF NOT column_existed THEN
          UPDATE "company_secret_bindings" SET "egress_allowlist_enforced" = false;
        END IF;
      END
      $$;
    `;
    expect(postureFindings(rewritten)).toHaveLength(1);

    const result = analyzeMigrationSafety([{ fileName: MIGRATION_0233, sql: rewritten }], {
      estimates: testEstimates,
    });
    expect(result.newFindings).toEqual([]);
  });

  it("rejects a baseline that silences a security rule without a reason", () => {
    expect(() => assertSecurityBaselineReasons()).not.toThrow();
    expect(() =>
      assertSecurityBaselineReasons([
        { id: "deadbeefdeadbeef", rule: POSTURE_RULE, reason: "   " },
      ]),
    ).toThrow(/no reason/);
  });

  it("ignores row count: the registry, not the size bucket, decides", () => {
    // company_secret_bindings is absent from TABLE_SIZE_ESTIMATES and holds four
    // rows, so every size-gated rule skips it. This rule must not.
    const findings = postureFindings(
      `UPDATE "company_secret_bindings" SET "egress_allowlist_enforced" = false;`,
    );
    expect(findings).toHaveLength(1);
    expect(analyze(`UPDATE "company_secret_bindings" SET "egress_allowlist_enforced" = false;`)
      .newFindings.map((entry) => entry.rule))
      .toEqual([POSTURE_RULE]);
  });

  it("stays silent on a genuinely selective write", () => {
    expect(
      postureFindings(`
        UPDATE "company_secret_bindings"
        SET "egress_allowlist_enforced" = false
        WHERE "company_id" = '00000000-0000-0000-0000-000000000000';
      `),
    ).toEqual([]);
  });

  it("stays silent on a non-registered column of a registered table", () => {
    expect(
      postureFindings(`UPDATE "company_secret_bindings" SET "updated_at" = now();`),
    ).toEqual([]);
  });

  it("treats WHERE true and WHERE 1=1 as unqualified", () => {
    expect(
      postureFindings(
        `UPDATE "company_secret_bindings" SET "egress_allowlist_enforced" = false WHERE true;`,
      ),
    ).toHaveLength(1);
    expect(
      postureFindings(
        `UPDATE "company_secret_bindings" SET "allowed_egress" = '{}' WHERE 1 = 1;`,
      ),
    ).toHaveLength(1);
  });

  it("requires the rule to be named: the `all` wildcard does not silence it", () => {
    const sql = `
      -- paperclip:migration-safety-ignore all: perf reviewed, four-row table
      UPDATE "company_secret_bindings" SET "egress_allowlist_enforced" = false;
    `;
    expect(postureFindings(sql)).toHaveLength(1);
  });

  it("honors a per-statement opt-out that names the rule and gives a reason", () => {
    const sql = `
      -- paperclip:migration-safety-ignore unqualified-mutation-security-posture-column: one-time arming backfill, reviewed and approved
      UPDATE "company_secret_bindings" SET "egress_allowlist_enforced" = true;
    `;
    expect(postureFindings(sql)).toEqual([]);
  });

  it("flags an unqualified DELETE and TRUNCATE against a posture table", () => {
    expect(postureFindings(`DELETE FROM "company_secret_bindings";`)).toHaveLength(1);
    expect(postureFindings(`TRUNCATE TABLE "company_secret_bindings" CASCADE;`)).toHaveLength(1);
    expect(postureFindings(`TRUNCATE ONLY public."company_secret_bindings" RESTART IDENTITY;`))
      .toHaveLength(1);
    // Both named tables are registered, so the multi-table form must report
    // one finding per table rather than collapsing to the first match.
    expect(
      postureFindings(`TRUNCATE "companies", "company_secret_bindings";`)
        .map((finding) => finding.table)
        .sort(),
    ).toEqual(["companies", "company_secret_bindings"]);
    expect(
      postureFindings(
        `DELETE FROM "company_secret_bindings" WHERE "id" = '00000000-0000-0000-0000-000000000000';`,
      ),
    ).toEqual([]);
  });

  it("reports every registered posture column a DELETE takes with the row", () => {
    const [finding] = postureFindings(`DELETE FROM "company_secret_bindings";`);
    const columns = postureColumnsForTable("company_secret_bindings");
    expect(columns.length).toBeGreaterThan(0);
    for (const column of columns) {
      expect(finding?.message).toContain(column);
    }
    // Scoped to the deleted table: posture columns registered elsewhere must
    // not be attributed to this row.
    expect(finding?.message).not.toContain("membership_role");
  });
});

// A lint gate is only as good as the statement shapes its
// parser reaches: an unparsed line means no rule runs, and the resulting green
// check is false evidence. Every shape below is asserted in both directions —
// unqualified must fire, selective must stay silent — so a parser regression
// that stops reaching a shape fails the first half rather than passing silently.
describe("unqualified-mutation-security-posture-column parse-miss probe", () => {
  const unqualified: readonly (readonly [string, string])[] = [
    [
      "UPDATE ... FROM ... whose WHERE only constrains the joined table",
      `UPDATE "company_secret_bindings"
       SET "allowed_egress" = '{}'
       FROM "companies" c
       WHERE c."id" IS NOT NULL;`,
    ],
    [
      "WITH x AS (...) UPDATE ...",
      `WITH stale AS (SELECT "id" FROM "company_secret_bindings" WHERE "created_at" < now())
       UPDATE "company_secret_bindings" SET "egress_allowlist_enforced" = false;`,
    ],
    [
      "DELETE inside a CTE, with the outer statement carrying the only WHERE",
      `WITH removed AS (DELETE FROM "company_secret_bindings" RETURNING "id")
       SELECT "id" FROM removed WHERE "id" IS NOT NULL;`,
    ],
    [
      "UPDATE inside a DO $$ ... $$ block",
      `DO $$
       BEGIN
         UPDATE "company_secret_bindings" SET "egress_allowlist_enforced" = false;
       END $$;`,
    ],
    [
      "DO block where a LATER statement is the one carrying a WHERE",
      `DO $$
       BEGIN
         UPDATE "company_secret_bindings" SET "egress_allowlist_enforced" = false;
         UPDATE "company_secret_bindings" SET "allowed_egress" = '{}'
           WHERE "id" = '00000000-0000-0000-0000-000000000000';
       END $$;`,
    ],
    [
      "bare `;` split inside one --> statement-breakpoint segment",
      `ALTER TABLE "company_secret_bindings" ADD COLUMN IF NOT EXISTS "probe" boolean;--> statement-breakpoint
       UPDATE "company_secret_bindings" SET "egress_allowlist_enforced" = false;
       UPDATE "company_secret_bindings" SET "allowed_egress" = '{}'
         WHERE "id" = '00000000-0000-0000-0000-000000000000';`,
    ],
    [
      "statement isolated by --> statement-breakpoint",
      `ALTER TABLE "company_secret_bindings" ADD COLUMN IF NOT EXISTS "probe" boolean;--> statement-breakpoint
       UPDATE "company_secret_bindings" SET "egress_allowlist_enforced" = false;`,
    ],
    [
      "schema-qualified and quoted",
      `UPDATE public."company_secret_bindings" SET "egress_allowlist_enforced" = false;`,
    ],
    [
      "schema-qualified with a non-public schema",
      `UPDATE "app"."company_secret_bindings" SET "egress_allowlist_enforced" = false;`,
    ],
    [
      "fully unquoted and mixed case",
      `UPDATE Public.Company_Secret_Bindings SET Egress_Allowlist_Enforced = FALSE;`,
    ],
    [
      "UPDATE ONLY",
      `UPDATE ONLY "company_secret_bindings" SET "egress_allowlist_enforced" = false;`,
    ],
    [
      "aliased target",
      `UPDATE "company_secret_bindings" AS b SET "egress_allowlist_enforced" = false;`,
    ],
    [
      "multi-column SET (a, b) = (...)",
      `UPDATE "company_secret_bindings"
       SET ("allowed_egress", "egress_allowlist_enforced") = ('{}', false);`,
    ],
    [
      "posture column assigned alongside a non-posture column",
      `UPDATE "company_secret_bindings"
       SET "updated_at" = now(), "egress_allowlist_enforced" = false;`,
    ],
  ];

  for (const [shape, sql] of unqualified) {
    it(`reaches and flags: ${shape}`, () => {
      expect(postureFindings(sql).length).toBeGreaterThan(0);
    });
  }

  const selective: readonly (readonly [string, string])[] = [
    [
      "UPDATE ... FROM ... joined back to the target",
      `UPDATE "company_secret_bindings" b
       SET "allowed_egress" = '{}'
       FROM "companies" c
       WHERE c."id" = b."company_id";`,
    ],
    [
      "WITH x AS (...) UPDATE ... WHERE id IN (x)",
      `WITH stale AS (SELECT "id" FROM "company_secret_bindings" WHERE "created_at" < now())
       UPDATE "company_secret_bindings" SET "egress_allowlist_enforced" = false
       WHERE "id" IN (SELECT "id" FROM stale);`,
    ],
    [
      "UPDATE inside a DO $$ ... $$ block with its own WHERE",
      `DO $$
       BEGIN
         UPDATE "company_secret_bindings" SET "egress_allowlist_enforced" = false
           WHERE "company_id" = '00000000-0000-0000-0000-000000000000';
       END $$;`,
    ],
    [
      "sub-select in SET does not leak the sub-select's FROM table",
      `UPDATE "company_secret_bindings"
       SET "allowed_egress" = (SELECT "hosts" FROM "companies" WHERE "id" = "company_id")
       WHERE "id" = '00000000-0000-0000-0000-000000000000';`,
    ],
    [
      "unrelated table with an identically named column",
      `UPDATE "some_other_table" SET "egress_allowlist_enforced" = false;`,
    ],
  ];

  for (const [shape, sql] of selective) {
    it(`reaches and clears: ${shape}`, () => {
      expect(postureFindings(sql)).toEqual([]);
    });
  }
});

describe("security-posture registry coverage", () => {
  const schemaColumns = buildSchemaColumnIndex(schema as Record<string, unknown>);

  it("discovers the schema it is about to validate against", () => {
    // Guards the two tests below from passing vacuously on an empty map.
    expect(schemaColumns.size).toBeGreaterThan(100);
    expect(schemaColumns.get("company_secret_bindings")).toContain("egress_allowlist_enforced");
  });

  it.each(SECURITY_POSTURE_COLUMNS.map((entry) => [`${entry.table}.${entry.column}`, entry] as const))(
    "%s names a real schema column",
    (_label, entry) => {
      // A typo here does not fail loudly — it silently un-registers the column
      // and the rule goes back to fail-open on it, which is the exact shape
      // this registry exists to prevent.
      expect(schemaColumns.get(entry.table)).toBeDefined();
      expect(schemaColumns.get(entry.table)).toContain(entry.column);
    },
  );

  it.each(SECURITY_POSTURE_COLUMNS.map((entry) => [`${entry.table}.${entry.column}`, entry] as const))(
    "%s is reachable by the rule",
    (_label, entry) => {
      expect(postureFindings(`UPDATE "${entry.table}" SET "${entry.column}" = NULL;`)).toHaveLength(1);
    },
  );

  it("stays registry-driven: an unregistered column on a registered table does not fire", () => {
    expect(schemaColumns.get("issues")).toContain("title");
    expect(postureFindings(`UPDATE "issues" SET "title" = '';`)).toEqual([]);
  });

  it("states the dangerous direction in every reason", () => {
    // The checker enforces that a reason is non-empty; it cannot judge quality.
    // The sweep's contract is that a reviewer can see *which* value is the
    // permissive one without re-deriving it, so hold the reasons to that.
    for (const entry of SECURITY_POSTURE_COLUMNS) {
      expect(entry.reason.trim().length, `${entry.table}.${entry.column}`).toBeGreaterThan(40);
    }
  });
});

describe("security-posture registry resolves against the schema", () => {
  // Fixtures are real drizzle tables, not hand-built name maps, so the test also
  // exercises the database-name extraction. A fixture keyed on `egressAllowlistEnforced`
  // rather than on `egress_allowlist_enforced` would pass a hand-built map and
  // still miss every rename in real SQL.
  const baseColumns = {
    id: uuid("id").primaryKey(),
    companyId: uuid("company_id").notNull(),
    allowedEgress: text("allowed_egress").notNull(),
  };

  const enforcedEntry = SECURITY_POSTURE_COLUMNS.find(
    (entry) => entry.column === "egress_allowlist_enforced",
  );

  it("registers egress_allowlist_enforced, which the drift fixtures below rename away", () => {
    expect(enforcedEntry).toBeDefined();
  });

  it("passes against the live schema", () => {
    expect(() => assertSecurityPostureColumnsResolve()).not.toThrow();
  });

  it("fails when a registered column is renamed, naming the pair", () => {
    const renamed = {
      companySecretBindings: pgTable("company_secret_bindings", {
        ...baseColumns,
        egressAllowlistEnforcedV2: boolean("egress_allowlist_enforced_v2").notNull(),
      }),
    };

    expect(() => assertSecurityPostureColumnsResolve(renamed)).toThrow(
      /company_secret_bindings\.egress_allowlist_enforced/,
    );
    // The rename is the innocent-looking case, so the message has to point at it
    // and show the name that replaced it.
    expect(() => assertSecurityPostureColumnsResolve(renamed)).toThrow(
      /renamed\?.*egress_allowlist_enforced_v2/,
    );
  });

  it("fails when a registered column is dropped, naming the pair", () => {
    const dropped = { companySecretBindings: pgTable("company_secret_bindings", baseColumns) };

    expect(() => assertSecurityPostureColumnsResolve(dropped)).toThrow(
      /company_secret_bindings\.egress_allowlist_enforced/,
    );
  });

  it("fails when the registered table itself is renamed away", () => {
    const moved = {
      companySecretBindings: pgTable("company_secret_bindings_v2", {
        ...baseColumns,
        egressAllowlistEnforced: boolean("egress_allowlist_enforced").notNull(),
      }),
    };

    expect(() => assertSecurityPostureColumnsResolve(moved)).toThrow(
      /company_secret_bindings\.egress_allowlist_enforced .*is not in the schema/,
    );
  });

  it("fails closed rather than passing vacuously when no table is reachable", () => {
    expect(() => assertSecurityPostureColumnsResolve({})).toThrow(/no drizzle tables were found/);
  });

  it("fails closed rather than passing vacuously when the registry itself is empty", () => {
    // The registry-side twin of the case above. Emptying the registry — a merge
    // conflict resolved the wrong way, say — degrades the rule to zero coverage in
    // a single edit, and there is no surviving entry for the per-entry loop to
    // report, so without this it reads as a clean pass.
    expect(() => assertSecurityPostureColumnsResolve(undefined, [])).toThrow(/registry is empty/);
  });

  it("rejects an emptied registry from the same entry point the migration lint step runs", async () => {
    // Otherwise the CLI prints "Migration safety check passed" and exits 0 while
    // the rule covers nothing.
    await expect(runMigrationSafetyCheck([])).rejects.toThrow(/registry is empty/);
  });

  it("resolves case-insensitively, matching how the rule folds SQL identifiers", () => {
    const shouting: readonly SecurityPostureColumn[] = [
      {
        table: "COMPANY_SECRET_BINDINGS",
        column: "EGRESS_ALLOWLIST_ENFORCED",
        reason: "unquoted SQL identifiers fold to lowercase",
      },
    ];

    expect(() => assertSecurityPostureColumnsResolve(undefined, shouting)).not.toThrow();
  });

  it("rejects drift from the same entry point the migration lint step runs", async () => {
    const drifted: readonly SecurityPostureColumn[] = [
      {
        table: "company_secret_bindings",
        column: "egress_allowlist_enforced_v2",
        reason: "stale entry left behind by a rename",
      },
    ];

    await expect(runMigrationSafetyCheck(drifted)).rejects.toThrow(
      /company_secret_bindings\.egress_allowlist_enforced_v2/,
    );
    await expect(runMigrationSafetyCheck()).resolves.toMatch(/Migration safety check passed/);
  });
});

describe("security-posture classification is total", () => {
  // Fixtures are real drizzle tables for the same reason as the block above: the
  // check reads *database* column names, and a hand-built map keyed on camelCase
  // TS properties would pass while missing every real column.
  const fixtureSchema = (extra: Record<string, unknown> = {}) => ({
    companySecretBindings: pgTable("company_secret_bindings", {
      id: uuid("id").primaryKey(),
      egressAllowlistEnforced: boolean("egress_allowlist_enforced").notNull(),
      label: text("label"),
      ...extra,
    }),
  });

  const registered: readonly SecurityPostureColumn[] = [
    {
      table: "company_secret_bindings",
      column: "egress_allowlist_enforced",
      reason: "Per-binding egress enforcement switch; false is the permissive value.",
    },
  ];
  const rejections: readonly SecurityPostureRejection[] = [
    {
      table: "company_secret_bindings",
      columns: ["id", "label"],
      reason: "Surrogate key and display label; neither is read as a security predicate.",
    },
  ];

  const classify = (
    extra?: Record<string, unknown>,
    entries: readonly SecurityPostureRejection[] = rejections,
  ) => () => assertSchemaColumnsClassified(fixtureSchema(extra), registered, entries);

  it("passes against the live schema and the real lists", () => {
    expect(() => assertSchemaColumnsClassified()).not.toThrow();
  });

  it("passes when every fixture column is classified", () => {
    expect(classify()).not.toThrow();
  });

  it("fails when a schema column is classified in neither list, naming the pair", () => {
    // The whole point of the check: a column added to the schema next week is in
    // neither list, so the migration lint rule does not check it and nothing else
    // says so. This is the assertion that is red before the fix.
    expect(classify({ sourceTrust: text("source_trust") })).toThrow(
      /company_secret_bindings\.source_trust/,
    );
    expect(classify({ sourceTrust: text("source_trust") })).toThrow(/classified in neither list/);
  });

  it("fails on a rejection with no usable reason", () => {
    // The reason is the falsifiable claim. An entry without one silences the
    // check while recording no decision, which is worse than the gap it fills.
    expect(
      classify(undefined, [{ table: "company_secret_bindings", columns: ["id", "label"], reason: "n/a" }]),
    ).toThrow(/reason is missing or shorter/);
  });

  it("fails on a rejection that enumerates no columns", () => {
    // A table-level decision with no column list is the whole-table default by
    // implication, and absence is exactly what must not confer a classification.
    expect(
      classify(undefined, [
        ...rejections,
        {
          table: "company_secret_bindings",
          columns: [],
          reason: "Everything else on this table is fine, honest — the shape AC5 forbids.",
        },
      ]),
    ).toThrow(/enumerates no columns/);
  });

  it("fails when a rejection names a column that is not in the schema", () => {
    // The rejection-side twin of a rotted registry entry: the column was renamed
    // or dropped, and the surviving entry now classifies nothing.
    expect(
      classify(undefined, [
        ...rejections,
        {
          table: "company_secret_bindings",
          columns: ["label_v2"],
          reason: "Stale entry left behind by a rename; classifies no live column.",
        },
      ]),
    ).toThrow(/company_secret_bindings\.label_v2 — no such column/);
  });

  it("fails when a pair is claimed as both a control and not a control", () => {
    expect(
      classify(undefined, [
        ...rejections,
        {
          table: "company_secret_bindings",
          columns: ["egress_allowlist_enforced"],
          reason: "Contradicts the registry entry for the same pair, so one of them is stale.",
        },
      ]),
    ).toThrow(/registered as a control and rejected as not one/);
  });

  it("resolves case-insensitively, matching how the rule folds SQL identifiers", () => {
    expect(
      classify(undefined, [
        {
          table: "COMPANY_SECRET_BINDINGS",
          columns: ["ID", "LABEL"],
          reason: "Unquoted SQL identifiers fold to lowercase, so the check must too.",
        },
      ]),
    ).not.toThrow();
  });

  it("fails closed rather than passing vacuously when no table is reachable", () => {
    expect(() => assertSchemaColumnsClassified({}, registered, rejections)).toThrow(
      /no drizzle tables were found/,
    );
  });

  it("fails closed rather than passing vacuously when the rejection list is empty", () => {
    // The symmetric guard. An emptied rejection list makes every unregistered
    // column unclassified, so without this the check would report success at
    // precisely the moment it stopped covering anything.
    expect(classify(undefined, [])).toThrow(/rejection list is empty/);
  });

  it("rejects an unclassified column from the same entry point the migration lint step runs", async () => {
    // Guards against the check existing but never being called: otherwise the CLI
    // prints "Migration safety check passed" and exits 0 with the gap wide open.
    await expect(
      runMigrationSafetyCheck(undefined, [
        {
          table: "company_secret_bindings",
          columns: ["label"],
          reason: "A rejection list covering one column out of the whole schema.",
        },
      ]),
    ).rejects.toThrow(/classified in neither list/);
    await expect(runMigrationSafetyCheck()).resolves.toMatch(/Migration safety check passed/);
  });
});

describe("v2026.1117.0 sync columns read as security predicates are registered", () => {
  // The sync's provisional triage rejected these as "not read as an authorization
  // predicate", which left the migration lint blind to them. Each pair below has a
  // consumer that reads it as a predicate (grant or actor selection, revocation
  // index, gateway token identity, attribution, provider-account binding).
  const syncPredicates: readonly (readonly [string, string])[] = [
    ["projects", "git_authorization_grant_id"],
    ["projects", "git_authorized_by_user_id"],
    ["mcp_oauth_grants", "revocation_revision"],
    ["mcp_oauth_grants", "revocation_index_receipt"],
    ["mcp_oauth_tokens", "revocation_revision"],
    ["tool_mcp_gateway_tokens", "responsible_user_id"],
    ["budget_resume_claims", "actor_user_id"],
    ["budget_resume_claims", "actor_source"],
    ["chat_voice_inbound_calls", "provider_account_id"],
  ];

  it.each(syncPredicates)("%s.%s is registered and not rejected", (table, column) => {
    expect(SECURITY_POSTURE_COLUMNS.some((entry) => entry.table === table && entry.column === column)).toBe(true);
    expect(
      SECURITY_POSTURE_REJECTIONS.some((entry) => entry.table === table && entry.columns.includes(column)),
    ).toBe(false);
  });

  it.each(syncPredicates)("a migration that clears %s.%s without a WHERE fails the lint", (table, column) => {
    // Red on the provisional classification (no finding), green on the registry.
    const result = analyzeMigrationSafety(
      [{ fileName: "9999_clear_posture_column.sql", sql: `UPDATE "${table}" SET "${column}" = NULL;` }],
      { baselineIds: [], estimates: testEstimates },
    );
    const finding = result.newFindings.find((entry) => entry.rule === POSTURE_RULE);
    expect(finding?.severity).toBe("error");
    expect(finding?.table).toBe(table);
    expect(finding?.message).toContain(column);
  });

  it("still lets a selective write to a registered sync column through", () => {
    expect(
      postureFindings(`UPDATE "projects" SET "git_authorized_by_user_id" = NULL WHERE "id" = '00000000-0000-0000-0000-000000000000';`),
    ).toEqual([]);
  });

  it("keeps the classification total", () => {
    expect(() => assertSchemaColumnsClassified()).not.toThrow();
  });

  it("leaves no reviewed rejection carrying the provisional triage text", () => {
    for (const entry of SECURITY_POSTURE_REJECTIONS) {
      expect(entry.reason, `${entry.table}: ${entry.columns.join(", ")}`).not.toMatch(
        /Needs a security review before it is relied on/,
      );
    }
  });
});

describe("mcp client-registration mirror state and outbox are registered posture columns (PLA-13979)", () => {
  // The mirror outbox carries local client deletions to the remote front door, and the
  // state row decides whether that front door is told to disable the mirrored registry.
  // A flatten of these is a registry-downgrade, not delivery bookkeeping.
  const mirrorPredicates: readonly (readonly [string, string])[] = [
    ["mcp_oauth_client_changes", "operation"],
    ["mcp_oauth_client_changes", "revision"],
    ["mcp_oauth_client_mirror_state", "enabled"],
    ["mcp_oauth_client_mirror_state", "remote_responsibility"],
    ["mcp_oauth_client_mirror_state", "receipt"],
    ["mcp_oauth_client_mirror_state", "revision"],
    ["mcp_oauth_client_mirror_state", "device_cutover_stack_id"],
    ["mcp_oauth_client_mirror_state", "device_cutover_at"],
  ];

  it.each(mirrorPredicates)("%s.%s is registered and not rejected", (table, column) => {
    expect(SECURITY_POSTURE_COLUMNS.some((entry) => entry.table === table && entry.column === column)).toBe(true);
    expect(
      SECURITY_POSTURE_REJECTIONS.some((entry) => entry.table === table && entry.columns.includes(column)),
    ).toBe(false);
  });

  it.each(mirrorPredicates)("a migration that clears %s.%s without a WHERE fails the lint", (table, column) => {
    const result = analyzeMigrationSafety(
      [{ fileName: "9999_clear_posture_column.sql", sql: `UPDATE "${table}" SET "${column}" = NULL;` }],
      { baselineIds: [], estimates: testEstimates },
    );
    const finding = result.newFindings.find((entry) => entry.rule === POSTURE_RULE);
    expect(finding?.severity).toBe("error");
    expect(finding?.table).toBe(table);
    expect(finding?.message).toContain(column);
  });

  it("flattening a pending delete to an upsert fails the lint", () => {
    const result = analyzeMigrationSafety(
      [{ fileName: "9999_flatten_client_change.sql", sql: `UPDATE "mcp_oauth_client_changes" SET "operation" = 'upsert';` }],
      { baselineIds: [], estimates: testEstimates },
    );
    expect(result.newFindings.find((entry) => entry.rule === POSTURE_RULE)?.severity).toBe("error");
  });

  it("still lets a selective write to the mirror outbox through", () => {
    expect(
      postureFindings(`UPDATE "mcp_oauth_client_changes" SET "operation" = 'delete' WHERE "client_id" = 'one-client';`),
    ).toEqual([]);
  });

  it("keeps the two key columns as reasoned rejections", () => {
    for (const [table, column] of [["mcp_oauth_client_changes", "client_id"], ["mcp_oauth_client_mirror_state", "id"]] as const) {
      expect(SECURITY_POSTURE_REJECTIONS.some((entry) => entry.table === table && entry.columns.includes(column))).toBe(true);
    }
    expect(() => assertSchemaColumnsClassified()).not.toThrow();
  });
});

describe("1117-sync reviewed predicates, muse_credentials and corrected reasons are registered posture columns (PLA-14191)", () => {
  // PLA-14190 review of the 186 provisional columns found five more predicates, two wrong
  // reasons, and muse_credentials still triaged as "not a predicate". The write that matters
  // is a migration clearing the column without a WHERE: each pair below has a consumer that
  // reads it as a deny gate, a credential pin or a credential-identity selector.
  const reviewedPredicates: readonly (readonly [string, string])[] = [
    ["mcp_attachment_uploads", "cleanup_verified_at"],
    ["sandbox_creation_operations", "config"],
    ["sandbox_creation_operations", "metadata"],
    ["sandbox_creation_operations", "plugin_id"],
    ["sandbox_creation_operations", "driver_key"],
    ["muse_credentials", "token_hash"],
    ["muse_credentials", "revoked_at"],
    ["muse_credentials", "consumed_at"],
    ["muse_credentials", "expires_at"],
    ["muse_credentials", "binding_generation"],
    ["muse_credentials", "kind"],
    ["muse_credentials", "binding_id"],
  ];

  it.each(reviewedPredicates)("%s.%s is registered and not rejected", (table, column) => {
    expect(SECURITY_POSTURE_COLUMNS.some((entry) => entry.table === table && entry.column === column)).toBe(true);
    expect(
      SECURITY_POSTURE_REJECTIONS.some((entry) => entry.table === table && entry.columns.includes(column)),
    ).toBe(false);
  });

  it.each(reviewedPredicates)("a migration that clears %s.%s without a WHERE fails the lint", (table, column) => {
    // Red on the provisional classification (no finding), green on the registry.
    const result = analyzeMigrationSafety(
      [{ fileName: "9999_clear_posture_column.sql", sql: `UPDATE "${table}" SET "${column}" = NULL;` }],
      { baselineIds: [], estimates: testEstimates },
    );
    const finding = result.newFindings.find((entry) => entry.rule === POSTURE_RULE);
    expect(finding?.severity).toBe("error");
    expect(finding?.table).toBe(table);
    expect(finding?.message).toContain(column);
  });

  it.each(reviewedPredicates)("a selective write to %s.%s passes the lint", (table, column) => {
    expect(
      postureFindings(`UPDATE "${table}" SET "${column}" = NULL WHERE "id" = '00000000-0000-0000-0000-000000000000';`),
    ).toEqual([]);
  });

  it("clearing revoked_at or consumed_at revives a credential, so the unqualified write is an error", () => {
    for (const column of ["revoked_at", "consumed_at"]) {
      expect(postureFindings(`UPDATE "muse_credentials" SET "${column}" = NULL;`)).toHaveLength(1);
    }
  });

  it("keeps the non-predicate columns of muse_credentials and sandbox_creation_operations as reasoned rejections", () => {
    const rejectedReason = (table: string, column: string) =>
      SECURITY_POSTURE_REJECTIONS.find((entry) => entry.table === table && entry.columns.includes(column))?.reason;
    for (const column of ["created_at", "id", "company_id"]) {
      const reason = rejectedReason("muse_credentials", column);
      expect(reason, `muse_credentials.${column}`).toBeDefined();
      expect(reason).not.toMatch(/UNREVIEWED|provisionally/);
    }
    for (const column of ["state", "run_id", "lease_id", "request_key", "next_attempt_at"]) {
      expect(rejectedReason("sandbox_creation_operations", column), column).toBeDefined();
    }
    expect(() => assertSchemaColumnsClassified()).not.toThrow();
  });

  it("no longer carries the reasons PLA-14190 found false", () => {
    const text = SECURITY_POSTURE_REJECTIONS.map((entry) => entry.reason).join("\n");
    expect(text).not.toContain("gates a janitor, not access to the file");
    expect(text).not.toContain("the stored config is not re-authorized from");
  });

  it("states the retirement marker on native_runner_checkpoints.material and the access check on issues.origin_issue_id", () => {
    const reasonOf = (table: string, column: string) =>
      SECURITY_POSTURE_REJECTIONS.find((entry) => entry.table === table && entry.columns.includes(column))?.reason ?? "";
    const material = reasonOf("native_runner_checkpoints", "material");
    expect(material).not.toContain("no access decision reads it");
    expect(material).toMatch(/retirement marker/);
    expect(material).toMatch(/fails closed/);
    const origin = reasonOf("issues", "origin_issue_id");
    expect(origin).toContain("routes/issues.ts");
    expect(origin).toContain("decideIssueAccess");
  });
});

describe("external-agent runtime columns are reviewed: predicates registered, no provisional reasons left (PLA-14197)", () => {
  // PLA-14194 reviewed the provisional upstream-1106 classification of the muse, dot,
  // grok bot and hold tables. The columns below are read as fences, expiries, revocation
  // marks, state gates or credential identity by the runtime; a migration that clears one
  // without a WHERE would disarm the gate, and the lint was blind to them.
  const runtimePredicates: readonly (readonly [string, string])[] = [
    ["dot_agent_bindings", "provider_kind"],
    ["external_agent_holds", "agent_id"],
    ["external_agent_holds", "assignment_id"],
    ["external_agent_holds", "binding_generation"],
    ["external_agent_holds", "binding_id"],
    ["external_agent_holds", "native_effects_unknown"],
    ["external_agent_holds", "operator_attested_at"],
    ["external_agent_holds", "provider"],
    ["external_agent_holds", "released_at"],
    ["external_agent_holds", "run_id"],
    ["external_agent_holds", "stop_boundary"],
    ["external_agent_holds", "worker_reported_at"],
    ["external_agent_holds", "worker_unknown"],
    ["grok_bot_dispatches", "assignment_id"],
    ["grok_bot_dispatches", "binding_generation"],
    ["grok_bot_dispatches", "binding_id"],
    ["grok_bot_dispatches", "challenge_hash"],
    ["grok_bot_dispatches", "expires_at"],
    ["grok_bot_dispatches", "grant_id"],
    ["grok_bot_dispatches", "kind"],
    ["grok_bot_dispatches", "routine_id"],
    ["grok_bot_dispatches", "routine_revision"],
    ["grok_bot_dispatches", "status"],
    ["grok_bot_routines", "agent_id"],
    ["grok_bot_routines", "binding_generation"],
    ["grok_bot_routines", "binding_id"],
    ["grok_bot_routines", "recovery_reason"],
    ["grok_bot_routines", "recovery_required_at"],
    ["grok_bot_routines", "revision"],
    ["grok_bot_routines", "secret_id"],
    ["grok_bot_routines", "secret_version"],
    ["grok_bot_routines", "verified_at"],
    ["grok_bot_routines", "verified_grant_id"],
    ["muse_agent_bindings", "agent_id"],
    ["muse_agent_bindings", "challenge_expires_at"],
    ["muse_agent_bindings", "challenge_hash"],
    ["muse_agent_bindings", "cleanup_expires_at"],
    ["muse_agent_bindings", "deadline_enforced_at"],
    ["muse_agent_bindings", "detector_removal_requested_at"],
    ["muse_agent_bindings", "detector_removed_at"],
    ["muse_agent_bindings", "generation"],
    ["muse_agent_bindings", "grant_id"],
    ["muse_agent_bindings", "operator_id"],
    ["muse_agent_bindings", "paired_at"],
    ["muse_agent_bindings", "qualification_expires_at"],
    ["muse_agent_bindings", "qualification_id"],
    ["muse_agent_bindings", "receiver_contact_at"],
    ["muse_agent_bindings", "revision"],
    ["muse_agent_bindings", "revoked_at"],
    ["muse_agent_bindings", "status"],
    ["muse_agent_bindings", "ticket_expires_at"],
    ["muse_agent_bindings", "ticket_hash"],
    ["muse_agent_bindings", "verified_reply_at"],
    ["muse_agent_bindings", "worker_activity_at"],
    ["muse_credentials", "binding_generation"],
    ["muse_credentials", "binding_id"],
    ["muse_credentials", "consumed_at"],
    ["muse_credentials", "expires_at"],
    ["muse_credentials", "family_id"],
    ["muse_credentials", "kind"],
    ["muse_credentials", "revoked_at"],
    ["muse_credentials", "token_hash"],
    ["muse_idle_receipts", "binding_generation"],
    ["muse_idle_receipts", "binding_id"],
    ["muse_idle_receipts", "digest"],
    ["muse_input_deliveries", "assignment_id"],
    ["muse_input_deliveries", "consumed_at"],
    ["muse_input_deliveries", "input_digest"],
    ["muse_input_deliveries", "turn_id"],
    ["muse_mailbox_items", "assignment_id"],
    ["muse_mailbox_items", "binding_generation"],
    ["muse_mailbox_items", "binding_id"],
    ["muse_mailbox_items", "kind"],
    ["muse_mailbox_items", "references"],
    ["muse_runner_assignments", "accept_by"],
    ["muse_runner_assignments", "accepted_result_at"],
    ["muse_runner_assignments", "agent_id"],
    ["muse_runner_assignments", "binding_generation"],
    ["muse_runner_assignments", "binding_id"],
    ["muse_runner_assignments", "claimed_at"],
    ["muse_runner_assignments", "controller_generation"],
    ["muse_runner_assignments", "expires_at"],
    ["muse_runner_assignments", "normalized_session_id"],
    ["muse_runner_assignments", "revision"],
    ["muse_runner_assignments", "run_id"],
    ["muse_runner_assignments", "status"],
    ["muse_runner_assignments", "turn_id"],
    ["muse_runner_operations", "assignment_id"],
    ["muse_runner_operations", "command"],
    ["muse_runner_operations", "continuation_receipt_id"],
    ["muse_runner_operations", "digest"],
    ["muse_runner_operations", "status"],
  ];
  const runtimeNonPredicates: readonly (readonly [string, string])[] = [
    ["dot_runner_operations", "observed_at"],
    ["dot_runner_operations", "pending_returned_at"],
    ["external_agent_holds", "company_id"],
    ["external_agent_holds", "created_at"],
    ["external_agent_holds", "id"],
    ["external_agent_holds", "updated_at"],
    ["grok_bot_dispatches", "acknowledged_at"],
    ["grok_bot_dispatches", "company_id"],
    ["grok_bot_dispatches", "created_at"],
    ["grok_bot_dispatches", "http_status"],
    ["grok_bot_dispatches", "id"],
    ["grok_bot_dispatches", "payload"],
    ["grok_bot_dispatches", "sent_at"],
    ["grok_bot_dispatches", "source_event_id"],
    ["grok_bot_dispatches", "updated_at"],
    ["grok_bot_routines", "bot_name"],
    ["grok_bot_routines", "company_id"],
    ["grok_bot_routines", "created_at"],
    ["grok_bot_routines", "id"],
    ["grok_bot_routines", "last_contact_at"],
    ["grok_bot_routines", "updated_at"],
    ["muse_agent_bindings", "cadence_evidence_incomplete_at"],
    ["muse_agent_bindings", "client_version"],
    ["muse_agent_bindings", "company_id"],
    ["muse_agent_bindings", "created_at"],
    ["muse_agent_bindings", "id"],
    ["muse_agent_bindings", "qualification_started_at"],
    ["muse_agent_bindings", "updated_at"],
    ["muse_agent_bindings", "worker_cursor"],
    ["muse_credentials", "company_id"],
    ["muse_credentials", "created_at"],
    ["muse_credentials", "id"],
    ["muse_idle_receipts", "company_id"],
    ["muse_idle_receipts", "created_at"],
    ["muse_idle_receipts", "id"],
    ["muse_idle_receipts", "outcome"],
    ["muse_idle_receipts", "request_id"],
    ["muse_input_deliveries", "company_id"],
    ["muse_input_deliveries", "continuation_receipt_id"],
    ["muse_input_deliveries", "created_at"],
    ["muse_input_deliveries", "id"],
    ["muse_input_deliveries", "request_id"],
    ["muse_input_deliveries", "response"],
    ["muse_input_deliveries", "source_event_id"],
    ["muse_mailbox_items", "company_id"],
    ["muse_mailbox_items", "created_at"],
    ["muse_mailbox_items", "id"],
    ["muse_mailbox_items", "signal_attempt"],
    ["muse_mailbox_items", "signal_notified_at"],
    ["muse_mailbox_items", "source_event_id"],
    ["muse_receiver_contact_buckets", "binding_generation"],
    ["muse_receiver_contact_buckets", "binding_id"],
    ["muse_receiver_contact_buckets", "bucket_at"],
    ["muse_receiver_contact_buckets", "company_id"],
    ["muse_receiver_contact_buckets", "contacts"],
    ["muse_receiver_contact_buckets", "created_at"],
    ["muse_receiver_contact_buckets", "first_at"],
    ["muse_receiver_contact_buckets", "gaps_at_most_seven_seconds"],
    ["muse_receiver_contact_buckets", "id"],
    ["muse_receiver_contact_buckets", "incomplete"],
    ["muse_receiver_contact_buckets", "last_at"],
    ["muse_receiver_contact_buckets", "max_gap_ms"],
    ["muse_receiver_contact_buckets", "replica_id"],
    ["muse_receiver_contact_buckets", "timestamps"],
    ["muse_runner_assignments", "catalog_digest"],
    ["muse_runner_assignments", "company_id"],
    ["muse_runner_assignments", "created_at"],
    ["muse_runner_assignments", "finalized_at"],
    ["muse_runner_assignments", "id"],
    ["muse_runner_assignments", "last_activity_at"],
    ["muse_runner_assignments", "native_accepted_at"],
    ["muse_runner_assignments", "offered_at"],
    ["muse_runner_assignments", "projection"],
    ["muse_runner_operations", "company_id"],
    ["muse_runner_operations", "created_at"],
    ["muse_runner_operations", "id"],
    ["muse_runner_operations", "outcome"],
    ["muse_runner_operations", "request_id"],
    ["muse_runner_operations", "source_event_id"],
    ["muse_runner_operations", "updated_at"],
  ];
  const runtimeTables = [...new Set([...runtimePredicates, ...runtimeNonPredicates].map(([table]) => table))];

  it("covers 92 predicate and 80 non-predicate columns in 13 tables", () => {
    expect(runtimePredicates).toHaveLength(92);
    expect(runtimeNonPredicates).toHaveLength(80);
    expect(runtimeTables).toHaveLength(13);
  });

  it.each(runtimePredicates)("%s.%s is registered and not rejected", (table, column) => {
    expect(SECURITY_POSTURE_COLUMNS.some((entry) => entry.table === table && entry.column === column)).toBe(true);
    expect(
      SECURITY_POSTURE_REJECTIONS.some((entry) => entry.table === table && entry.columns.includes(column)),
    ).toBe(false);
  });

  it.each(runtimePredicates)("a migration that clears %s.%s without a WHERE fails the lint", (table, column) => {
    const result = analyzeMigrationSafety(
      [{ fileName: "9999_clear_posture_column.sql", sql: `UPDATE "${table}" SET "${column}" = NULL;` }],
      { baselineIds: [], estimates: testEstimates },
    );
    const finding = result.newFindings.find((entry) => entry.rule === POSTURE_RULE);
    expect(finding?.severity).toBe("error");
    expect(finding?.table).toBe(table);
    expect(finding?.message).toContain(column);
  });

  it.each(runtimeNonPredicates)("%s.%s stays a rejection with a reviewed reason", (table, column) => {
    const rejection = SECURITY_POSTURE_REJECTIONS.find((entry) => entry.table === table && entry.columns.includes(column));
    expect(rejection, "must be classified as a rejection").toBeDefined();
    expect(rejection?.reason).not.toMatch(/^UNREVIEWED/);
    expect(SECURITY_POSTURE_COLUMNS.some((entry) => entry.table === table && entry.column === column)).toBe(false);
  });

  it("leaves no provisional UNREVIEWED rejection on these tables", () => {
    for (const entry of SECURITY_POSTURE_REJECTIONS) {
      if (!runtimeTables.includes(entry.table)) continue;
      expect(entry.reason, `${entry.table}: ${entry.columns.join(", ")}`).not.toMatch(/^UNREVIEWED/);
    }
  });

  it("keeps the registry a total classification of the schema", () => {
    expect(() => assertSchemaColumnsClassified()).not.toThrow();
  });
});

describe("1106-sync part B predicates (case, chat, secrets, agents, issues, mcp) are registered posture columns (PLA-14198)", () => {
  // PLA-14194 reviewed the 400 provisional columns of the 1106 sync. These 37 are read as gates,
  // fences, ownership bindings or credential references. A migration that rewrites one without a
  // WHERE downgrades every row, so the lint must see them.
  const partBPredicates: readonly (readonly [string, string])[] = [
    ["agents", "created_by_user_id"],
    ["case_access_sources", "case_id"],
    ["case_access_sources", "source_id"],
    ["case_access_sources", "source_kind"],
    ["case_handoffs", "actor_context"],
    ["case_handoffs", "actor_id"],
    ["case_handoffs", "actor_type"],
    ["case_handoffs", "applied_issue_status_version"],
    ["case_handoffs", "case_id"],
    ["case_handoffs", "destination_kind"],
    ["case_handoffs", "expected_issue_status_version"],
    ["case_handoffs", "from_agent_id"],
    ["case_handoffs", "input_fingerprint"],
    ["case_handoffs", "issue_id"],
    ["case_handoffs", "responsible_user_id"],
    ["case_handoffs", "source_run_id"],
    ["case_handoffs", "state"],
    ["case_handoffs", "to_agent_id"],
    ["case_handoffs", "version"],
    ["cases", "handoff_version"],
    ["cases", "work_issue_id"],
    ["chat_slack_manager_grants", "access_secret_id"],
    ["chat_slack_manager_grants", "manager_app_id"],
    ["chat_slack_manager_grants", "refresh_secret_id"],
    ["chat_slack_manager_grants", "revision"],
    ["chat_slack_manager_grants", "slack_user_id"],
    ["chat_slack_manager_grants", "status"],
    ["chat_slack_manager_grants", "user_id"],
    ["chat_slack_manager_grants", "workspace_id"],
    ["chat_slack_registrations", "manager_grant_id"],
    ["company_secrets", "owner_agent_id"],
    ["company_secrets", "owner_plugin_id"],
    ["company_secrets", "owner_project_id"],
    ["issues", "workspace_binding_revision"],
    ["mcp_attachment_uploads", "grant_id"],
    ["mcp_attachment_uploads", "work_session_id"],
    ["mcp_file_tickets", "work_session_id"],
  ];
  const partBTables: readonly string[] = ["agents", "budget_reservations", "case_access_sources", "case_handoffs", "cases", "chat_endpoint_resources", "chat_endpoints", "chat_slack_manager_grants", "chat_slack_registrations", "company_secrets", "issue_thread_interactions", "issues", "mcp_attachment_uploads", "mcp_file_tickets", "workflows"];

  it("lists the 37 reviewed predicate columns", () => {
    expect(partBPredicates).toHaveLength(37);
  });

  it.each(partBPredicates)("%s.%s is registered and not rejected", (table, column) => {
    expect(SECURITY_POSTURE_COLUMNS.some((entry) => entry.table === table && entry.column === column)).toBe(true);
    expect(
      SECURITY_POSTURE_REJECTIONS.some((entry) => entry.table === table && entry.columns.includes(column)),
    ).toBe(false);
  });

  it.each(partBPredicates)("a migration that clears %s.%s without a WHERE fails the lint", (table, column) => {
    const result = analyzeMigrationSafety(
      [{ fileName: "9999_clear_posture_column.sql", sql: `UPDATE "${table}" SET "${column}" = NULL;` }],
      { baselineIds: [], estimates: testEstimates },
    );
    const finding = result.newFindings.find((entry) => entry.rule === POSTURE_RULE);
    expect(finding?.severity).toBe("error");
    expect(finding?.table).toBe(table);
    expect(finding?.message).toContain(column);
  });

  it.each(partBPredicates)("a selective write to %s.%s passes the lint", (table, column) => {
    expect(
      postureFindings(`UPDATE "${table}" SET "${column}" = NULL WHERE "id" = '00000000-0000-0000-0000-000000000000';`),
    ).toEqual([]);
  });

  it("no rejection entry of these tables still carries the provisional UNREVIEWED reason", () => {
    const stale = SECURITY_POSTURE_REJECTIONS.filter(
      (entry) => partBTables.includes(entry.table) && /^UNREVIEWED/.test(entry.reason),
    );
    expect(stale.map((entry) => entry.table)).toEqual([]);
  });

  it("keeps the registry a total classification", () => {
    expect(() => assertSchemaColumnsClassified()).not.toThrow();
  });
});

describe("1106-sync part C predicates (skills, execution workspace, observability, prompt injection) are registered posture columns (PLA-14199)", () => {
  // PLA-14194 reviewed the 400 provisional columns of the 1106 sync. These 37 are read as gates,
  // fences, ownership bindings or credential references. A migration that rewrites one without a
  // WHERE downgrades every row, so the lint must see them.
  const partCPredicates: readonly (readonly [string, string])[] = [
    ["company_observability", "capture"],
    ["company_observability", "credentials_secret_id"],
    ["company_observability", "destination"],
    ["company_observability", "enabled"],
    ["company_observability", "header_names"],
    ["company_prompt_injection_prevention", "connection_id"],
    ["company_prompt_injection_prevention", "enabled"],
    ["company_prompt_injection_prevention", "grant_id"],
    ["company_prompt_injection_prevention", "model"],
    ["company_skill_sources", "access_scope"],
    ["company_skill_sources", "automatic_updates"],
    ["company_skill_sources", "import_new_skills"],
    ["company_skill_sources", "package_mode"],
    ["company_skill_sources", "refresh_agent_id"],
    ["company_skill_sources", "refresh_grant_id"],
    ["company_skill_sources", "refresh_local_trusted"],
    ["company_skill_sources", "refresh_user_id"],
    ["company_skill_sources", "removed_at"],
    ["company_skills", "access_source_id"],
    ["execution_workspace_repositories", "catalog_repository_id"],
    ["execution_workspace_repositories", "execution_workspace_id"],
    ["execution_workspace_repositories", "failure_code"],
    ["execution_workspace_repositories", "pinned_commit"],
    ["execution_workspace_repositories", "relative_path"],
    ["execution_workspace_repositories", "repo_url"],
    ["execution_workspace_repositories", "repository_identity"],
    ["execution_workspace_repositories", "requested_by_issue_id"],
    ["execution_workspace_repositories", "state"],
    ["project_skill_sources", "active"],
    ["project_skill_sources", "connection_id"],
    ["project_skill_sources", "project_id"],
    ["project_skill_sources", "refresh_agent_id"],
    ["project_skill_sources", "refresh_grant_id"],
    ["project_skill_sources", "refresh_local_trusted"],
    ["project_skill_sources", "refresh_user_id"],
    ["project_skill_sources", "repository_url"],
    ["project_skill_sources", "source_id"],
  ];
  const partCTables: readonly string[] = ["company_observability", "company_prompt_injection_prevention", "company_skill_import_budgets", "company_skill_repository_snapshots", "company_skill_sources", "company_skill_versions", "company_skills", "execution_workspace_repositories", "execution_workspace_repository_access", "execution_workspace_repository_roots", "execution_workspace_restore_points", "project_skill_sources", "prompt_injection_invocations"];

  it("lists the 37 reviewed predicate columns", () => {
    expect(partCPredicates).toHaveLength(37);
  });

  it.each(partCPredicates)("%s.%s is registered and not rejected", (table, column) => {
    expect(SECURITY_POSTURE_COLUMNS.some((entry) => entry.table === table && entry.column === column)).toBe(true);
    expect(
      SECURITY_POSTURE_REJECTIONS.some((entry) => entry.table === table && entry.columns.includes(column)),
    ).toBe(false);
  });

  it.each(partCPredicates)("a migration that clears %s.%s without a WHERE fails the lint", (table, column) => {
    const result = analyzeMigrationSafety(
      [{ fileName: "9999_clear_posture_column.sql", sql: `UPDATE "${table}" SET "${column}" = NULL;` }],
      { baselineIds: [], estimates: testEstimates },
    );
    const finding = result.newFindings.find((entry) => entry.rule === POSTURE_RULE);
    expect(finding?.severity).toBe("error");
    expect(finding?.table).toBe(table);
    expect(finding?.message).toContain(column);
  });

  it.each(partCPredicates)("a selective write to %s.%s passes the lint", (table, column) => {
    expect(
      postureFindings(`UPDATE "${table}" SET "${column}" = NULL WHERE "id" = '00000000-0000-0000-0000-000000000000';`),
    ).toEqual([]);
  });

  it("no rejection entry of these tables still carries the provisional UNREVIEWED reason", () => {
    const stale = SECURITY_POSTURE_REJECTIONS.filter(
      (entry) => partCTables.includes(entry.table) && /^UNREVIEWED/.test(entry.reason),
    );
    expect(stale.map((entry) => entry.table)).toEqual([]);
  });

  it("keeps the registry a total classification", () => {
    expect(() => assertSchemaColumnsClassified()).not.toThrow();
  });
});
