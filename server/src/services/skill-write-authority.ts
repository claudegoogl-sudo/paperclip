import { and, eq } from "drizzle-orm";
import { agents, principalPermissionGrants, type Db } from "@paperclipai/db";
import { forbidden } from "../errors.js";
import { normalizeAgentPermissions } from "../lib/agent-permissions.js";

/**
 * Skill-write authority is passed on only by an agent that holds it. Without this
 * an agent with hiring, permission or configuration rights could hire, import or
 * roll back its way around the default-deny on company skill writes.
 */
export async function agentHoldsSkillWrite(db: Db, companyId: string, agentId: string): Promise<boolean> {
  const [agent] = await db.select({ role: agents.role, permissions: agents.permissions }).from(agents)
    .where(and(eq(agents.companyId, companyId), eq(agents.id, agentId)));
  if (!agent) return false;
  // A grant decides before the setting: a direct company-skill write sends no
  // scope, so it refuses a scoped grant even when the setting is on.
  const [grant] = await db.select({ scope: principalPermissionGrants.scope }).from(principalPermissionGrants).where(and(
    eq(principalPermissionGrants.companyId, companyId), eq(principalPermissionGrants.principalType, "agent"),
    eq(principalPermissionGrants.principalId, agentId), eq(principalPermissionGrants.permissionKey, "skills:create")));
  if (grant) return Object.keys(grant.scope ?? {}).length === 0;
  return normalizeAgentPermissions(agent.permissions, { role: agent.role }).canCreateSkills;
}

export function skillWriteHandOverDenied(reason = "Only an actor that can write company skills may turn this on for an agent.") {
  return forbidden("Missing permission: skills:create", {
    code: "skill_permission_missing",
    permission: "skills:create",
    reason,
  });
}
