-- paperclip:migration-compat online_compatible: the previous release already reads canCreateSkills as a boolean, so false is a value it handles; the change adds one activity_log row and rewrites one small value per agent row; agents holds one row per agent, so the row locks are short.
-- Default-deny for company-skill writes by agent keys.
--
-- Until now an agent without an explicit value (and every agent created
-- through the schema default) could create, edit and delete company skills.
-- The code now treats a missing permissions.canCreateSkills as false, except
-- for the skill governance roles (ceo, cto), and no longer seeds a
-- skills:create grant for new agents. This migration writes the explicit
-- value on existing rows so reads, exports and the UI agree with enforcement.
--
-- Scope: agents whose role is not ceo/cto and whose permissions.canCreateSkills
-- is not already the boolean false. An agent holding a skills:create grant
-- keeps its access through the grant; this migration does not touch grants.
-- Idempotent: the WHERE clause excludes rows that already hold false, so a
-- second run updates nothing.
--
-- Rollback (manual, per row): the previous value of every changed row is
-- recorded in activity_log with action 'agent.permissions_skills_default_deny_migrated'
-- (details.previousCanCreateSkills is true, or null when the key was absent).
-- To restore: UPDATE agents SET permissions = jsonb_set(permissions, '{canCreateSkills}', 'true')
-- WHERE id = <entity_id of that activity row> AND details.previousCanCreateSkills was true;
-- for null, remove the key: permissions = permissions - 'canCreateSkills'.
-- The restore is never automatic: re-opening skill writes is an operator decision.

-- One locked row set drives both the audit row and the update, so a permission
-- write that commits during the migration is either recorded with its value or
-- waits for the migration.
WITH "target" AS (
  SELECT "id", "company_id", "role", "permissions"
  FROM "agents"
  -- Trim the ASCII whitespace that the server's role match trims, not only spaces.
  WHERE lower(btrim(COALESCE("role", ''), E' \t\n\x0B\f\r')) NOT IN ('ceo', 'cto')
    AND COALESCE("permissions"->'canCreateSkills', 'null'::jsonb) IS DISTINCT FROM 'false'::jsonb
  FOR NO KEY UPDATE
),
"audited" AS (
  INSERT INTO "activity_log" ("company_id", "actor_type", "actor_id", "action", "entity_type", "entity_id", "agent_id", "details")
  SELECT "company_id", 'system', 'migration-0727', 'agent.permissions_skills_default_deny_migrated', 'agent', "id"::text, "id",
    jsonb_build_object(
      'previousCanCreateSkills', CASE WHEN jsonb_typeof("permissions"->'canCreateSkills') = 'boolean' THEN "permissions"->'canCreateSkills' ELSE 'null'::jsonb END,
      'role', "role"
    )
  FROM "target"
)
UPDATE "agents"
SET "permissions" = jsonb_set(
  CASE WHEN jsonb_typeof("agents"."permissions") = 'object' THEN "agents"."permissions" ELSE '{}'::jsonb END,
  '{canCreateSkills}', 'false'::jsonb, true)
FROM "target"
WHERE "agents"."id" = "target"."id";
