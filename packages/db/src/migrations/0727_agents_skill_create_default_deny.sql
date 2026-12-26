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

INSERT INTO "activity_log" ("company_id", "actor_type", "actor_id", "action", "entity_type", "entity_id", "agent_id", "details")
SELECT "company_id", 'system', 'migration-0727', 'agent.permissions_skills_default_deny_migrated', 'agent', "id"::text, "id",
  jsonb_build_object(
    'previousCanCreateSkills', CASE WHEN jsonb_typeof("permissions"->'canCreateSkills') = 'boolean' THEN "permissions"->'canCreateSkills' ELSE 'null'::jsonb END,
    'role', "role"
  )
FROM "agents"
WHERE lower(btrim(COALESCE("role", ''))) NOT IN ('ceo', 'cto')
  AND COALESCE("permissions"->'canCreateSkills', 'null'::jsonb) IS DISTINCT FROM 'false'::jsonb;--> statement-breakpoint

UPDATE "agents"
SET "permissions" = jsonb_set(
  CASE WHEN jsonb_typeof("permissions") = 'object' THEN "permissions" ELSE '{}'::jsonb END,
  '{canCreateSkills}', 'false'::jsonb, true)
WHERE lower(btrim(COALESCE("role", ''))) NOT IN ('ceo', 'cto')
  AND COALESCE("permissions"->'canCreateSkills', 'null'::jsonb) IS DISTINCT FROM 'false'::jsonb;
