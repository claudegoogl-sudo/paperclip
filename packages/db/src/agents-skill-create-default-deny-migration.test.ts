import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { afterEach, describe, expect, it } from "vitest";
import {
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./test-embedded-postgres.js";

const cleanups: Array<() => Promise<void>> = [];
const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

const migrationPath = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "migrations",
  "0727_agents_skill_create_default_deny.sql",
);

describeEmbeddedPostgres("agent skill-create default-deny migration", () => {
  it(
    "sets canCreateSkills=false for non ceo/cto agents, keeps ceo/cto, records previous values, and is idempotent",
    async () => {
      const database = await startEmbeddedPostgresTestDatabase("paperclip-skill-create-default-deny-");
      cleanups.push(database.cleanup);
      const sql = postgres(database.connectionString, { max: 2, onnotice: () => {} });
      cleanups.push(async () => sql.end());

      const [company] = await sql`
        INSERT INTO companies (name, issue_prefix) VALUES ('Skill default deny', 'SDD') RETURNING id
      `;
      const insertAgent = async (name: string, role: string, permissions: Record<string, unknown>) => {
        const [row] = await sql`
          INSERT INTO agents (company_id, name, role, adapter_type, permissions)
          VALUES (${company.id}, ${name}, ${role}, 'process', ${sql.json(permissions as never)})
          RETURNING id
        `;
        return row.id as string;
      };
      const ids = {
        engineerTrue: await insertAgent("engineer-true", "engineer", { canCreateAgents: false, canCreateSkills: true }),
        engineerMissing: await insertAgent("engineer-missing", "engineer", { canCreateAgents: true }),
        engineerEmpty: await insertAgent("engineer-empty", "qa", {}),
        engineerFalse: await insertAgent("engineer-false", "designer", { canCreateSkills: false }),
        general: await insertAgent("general", "general", { canCreateSkills: true, trustPreset: "standard" }),
        ceo: await insertAgent("ceo", "ceo", { canCreateSkills: true }),
        ctoMissing: await insertAgent("cto-missing", "CTO", {}),
        ctoPadded: await insertAgent("cto-padded", "\tCTO\n", { canCreateSkills: true }),
      };

      const statements = readFileSync(migrationPath, "utf8")
        .split("--> statement-breakpoint")
        .map((statement) => statement.trim())
        .filter(Boolean);
      const run = async () => {
        for (const statement of statements) await sql.unsafe(statement);
      };
      const permissionsOf = async (id: string) => {
        const [row] = await sql`SELECT permissions FROM agents WHERE id = ${id}`;
        return row.permissions as Record<string, unknown>;
      };

      await run();

      expect(await permissionsOf(ids.engineerTrue)).toEqual({ canCreateAgents: false, canCreateSkills: false });
      expect(await permissionsOf(ids.engineerMissing)).toEqual({ canCreateAgents: true, canCreateSkills: false });
      expect(await permissionsOf(ids.engineerEmpty)).toEqual({ canCreateSkills: false });
      expect(await permissionsOf(ids.engineerFalse)).toEqual({ canCreateSkills: false });
      expect(await permissionsOf(ids.general)).toEqual({ canCreateSkills: false, trustPreset: "standard" });
      expect(await permissionsOf(ids.ceo)).toEqual({ canCreateSkills: true });
      expect(await permissionsOf(ids.ctoMissing)).toEqual({});
      expect(await permissionsOf(ids.ctoPadded)).toEqual({ canCreateSkills: true });

      const audit = async () => sql`
        SELECT entity_id, details FROM activity_log
        WHERE action = 'agent.permissions_skills_default_deny_migrated' ORDER BY entity_id
      `;
      const rows = await audit();
      const previousById = new Map(rows.map((row) => [row.entity_id as string, row.details.previousCanCreateSkills]));
      expect(previousById.size).toBe(4);
      expect(previousById.get(ids.engineerTrue)).toBe(true);
      expect(previousById.get(ids.general)).toBe(true);
      expect(previousById.get(ids.engineerMissing)).toBeNull();
      expect(previousById.get(ids.engineerEmpty)).toBeNull();
      // Already-false rows and ceo/cto rows are untouched and unrecorded.
      expect(previousById.has(ids.engineerFalse)).toBe(false);
      expect(previousById.has(ids.ceo)).toBe(false);
      expect(previousById.has(ids.ctoMissing)).toBe(false);
      expect(previousById.has(ids.ctoPadded)).toBe(false);

      // A second run changes nothing and records nothing.
      const before = await sql`SELECT id, permissions, updated_at FROM agents ORDER BY id`;
      await run();
      const after = await sql`SELECT id, permissions, updated_at FROM agents ORDER BY id`;
      expect(after).toEqual(before);
      expect(await audit()).toHaveLength(4);
    },
    EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  );
});
