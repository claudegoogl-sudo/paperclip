import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { activityLog, agentConfigRevisions, agents, approvals, budgetPolicies, companies, companyMemberships, createDb, principalPermissionGrants } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { createAgentLifecycle } from "../services/agent-lifecycle.js";
import { agentService } from "../services/agents.js";
import { approvalService } from "../services/approvals.js";
import { skillSourceSetupContext } from "../services/skill-source-sync.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("skill-write authority is passed on only by an actor that holds it", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-skill-hand-over-");
    db = createDb(tempDb.connectionString);
  }, 120_000);

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(principalPermissionGrants);
    await db.delete(companyMemberships);
    await db.delete(budgetPolicies);
    await db.delete(approvals);
    await db.delete(agentConfigRevisions);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedCompany() {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Paperclip", issuePrefix: `T${companyId.slice(0, 6).toUpperCase()}` });
    return companyId;
  }

  async function seedAgent(companyId: string, permissions: Record<string, unknown> = {}, grant: boolean | Record<string, unknown> = false) {
    const [agent] = await db.insert(agents).values({
      companyId, name: `Agent ${randomUUID()}`, role: "engineer", permissions,
      adapterType: "process", adapterConfig: {}, runtimeConfig: {},
    }).returning();
    // Real agents have a membership. Without it, access decisions stop before the grant check.
    await db.insert(companyMemberships).values({ companyId, principalType: "agent", principalId: agent!.id, status: "active", membershipRole: "member" });
    if (grant) {
      await db.insert(principalPermissionGrants).values({
        companyId, principalType: "agent", principalId: agent!.id, permissionKey: "skills:create",
        scope: grant === true ? null : grant,
      });
    }
    return agent!;
  }

  const storedSkillSetting = (id: string) => db.select().from(agents).where(eq(agents.id, id))
    .then((rows) => (rows[0]!.permissions as Record<string, unknown>).canCreateSkills);

  const hireInput = (extra: Record<string, unknown>) => ({
    name: `Hire ${randomUUID()}`, adapterType: "process", adapterConfig: { command: "echo safe" }, ...extra,
  });

  it("denies a hire that asks for skill writes the hiring agent lacks, and drops the role default", async () => {
    const companyId = await seedCompany();
    const lifecycle = createAgentLifecycle(db);
    const hirer = await seedAgent(companyId);
    const by = { createdByAgentId: hirer.id };

    await expect(lifecycle.requestHire(companyId, hireInput({ permissions: { canCreateSkills: true } }), by))
      .rejects.toMatchObject({ status: 403, message: "Missing permission: skills:create" });

    const cto = await lifecycle.requestHire(companyId, hireInput({ role: "cto", permissions: {} }), by);
    expect(await storedSkillSetting(cto.id)).toBe(false);
  });

  it("lets a hiring agent with a skills:create grant, or a board user, hand it over", async () => {
    const companyId = await seedCompany();
    const lifecycle = createAgentLifecycle(db);
    const holder = await seedAgent(companyId, {}, true);

    const byAgent = await lifecycle.requestHire(companyId, hireInput({ permissions: { canCreateSkills: true } }), { createdByAgentId: holder.id });
    expect(await storedSkillSetting(byAgent.id)).toBe(true);
    const byBoard = await lifecycle.requestHire(companyId, hireInput({ permissions: { canCreateSkills: true } }));
    expect(await storedSkillSetting(byBoard.id)).toBe(true);
    // An empty scope is no scope.
    const emptyScope = await seedAgent(companyId, {}, {});
    const byEmptyScope = await lifecycle.requestHire(companyId, hireInput({ permissions: { canCreateSkills: true } }), { createdByAgentId: emptyScope.id });
    expect(await storedSkillSetting(byEmptyScope.id)).toBe(true);
  });

  it.each([
    ["off", {}],
    ["on", { canCreateSkills: true }],
  ])("does not count a scoped skills:create grant with the setting %s, as a direct skill write refuses it", async (_state, permissions) => {
    const companyId = await seedCompany();
    const scoped = await seedAgent(companyId, permissions, { projectIds: [randomUUID()] });

    await expect(createAgentLifecycle(db).requestHire(companyId, hireInput({ permissions: { canCreateSkills: true } }), { createdByAgentId: scoped.id }))
      .rejects.toMatchObject({ status: 403, message: "Missing permission: skills:create" });
  });

  it("checks an importing agent's right in its own company, not in the company it hires into", async () => {
    const source = await seedCompany();
    const target = await seedCompany();
    const lifecycle = createAgentLifecycle(db);
    const hireAs = (agentId: string) => lifecycle.requestHire(target, hireInput({ permissions: { canCreateSkills: true } }),
      { createdByAgentId: agentId, createdByAgentCompanyId: source });

    const without = await seedAgent(source);
    await expect(hireAs(without.id)).rejects.toMatchObject({ status: 403, message: "Missing permission: skills:create" });

    const holder = await seedAgent(source, {}, true);
    expect(await storedSkillSetting((await hireAs(holder.id)).id)).toBe(true);
  });

  it("denies an agent's configuration write that turns skill writes on", async () => {
    const companyId = await seedCompany();
    const service = agentService(db);
    const actor = await seedAgent(companyId);
    const patch = { permissions: { canCreateSkills: true } };

    await expect(service.update(actor.id, patch as never, { recordRevision: { createdByAgentId: actor.id, source: "rollback" } }))
      .rejects.toMatchObject({ status: 403, message: "Missing permission: skills:create" });
    expect(await storedSkillSetting(actor.id)).toBeUndefined();

    await service.update(actor.id, patch as never);
    expect(await storedSkillSetting(actor.id)).toBe(true);
  });

  it("applies the hand-over rule to a hire that only names a skill-write actor (catalog team install)", async () => {
    const companyId = await seedCompany();
    const installer = await seedAgent(companyId);

    const cto = await createAgentLifecycle(db).requestHire(companyId, hireInput({ role: "cto", permissions: {} }),
      { skillWriteActor: { agentId: installer.id, companyId } });

    expect(await storedSkillSetting(cto.id)).toBe(false);
  });

  it("does not let an agent's role-only update turn skill writes on through the role default", async () => {
    const companyId = await seedCompany();
    const service = agentService(db);
    const promoteAs = async (writer: (targetId: string) => string | null, grant = false) => {
      const target = await seedAgent(companyId, {}, grant);
      const writerId = writer(target.id);
      await service.update(target.id, { role: "cto" },
        writerId ? { recordRevision: { createdByAgentId: writerId, source: "patch" } } : undefined);
      return storedSkillSetting(target.id);
    };

    expect(await promoteAs((id) => id)).toBe(false);
    expect(await promoteAs((id) => id, true)).toBeUndefined();
    expect(await promoteAs(() => null)).toBeUndefined();
  });

  const skillGrants = (agentId: string) => db.select().from(principalPermissionGrants)
    .where(eq(principalPermissionGrants.principalId, agentId));

  it("removes the skills:create grant only when skill writes change from on to off", async () => {
    const companyId = await seedCompany();
    const service = agentService(db);
    const cases = [
      { stored: true, patch: { canCreateSkills: false }, kept: 0 },
      { stored: false, patch: { canCreateSkills: false }, kept: 1 },
      { stored: true, patch: {}, kept: 1 },
    ];
    for (const { stored, patch, kept } of cases) {
      const agent = await seedAgent(companyId, { canCreateSkills: stored }, true);
      await service.updatePermissions(agent.id, { canCreateAgents: false, ...patch });
      expect(await skillGrants(agent.id), JSON.stringify({ stored, patch })).toHaveLength(kept);
    }
  });

  it("checks the acting agent again on the locked row when a permissions save turns skill writes on", async () => {
    const companyId = await seedCompany();
    const service = agentService(db);
    const turnOn = (targetId: string, actorAgentId: string | null) =>
      service.updatePermissions(targetId, { canCreateAgents: false, canCreateSkills: true }, { actorAgentId });
    const row = (id: string) => db.select().from(agents).where(eq(agents.id, id)).then((rows) => rows[0]!);
    const without = await seedAgent(companyId);
    const holder = await seedAgent(companyId, {}, true);
    // Off in the locked row: the state after a board turned it off behind the route's earlier read.
    const target = await seedAgent(companyId, { canCreateSkills: false });
    const before = await row(target.id);

    await expect(turnOn(target.id, without.id)).rejects.toMatchObject({ status: 403, message: "Missing permission: skills:create" });
    expect(await row(target.id)).toEqual(before);

    await turnOn(target.id, holder.id);
    expect(await storedSkillSetting(target.id)).toBe(true);
    // Saving a setting that is already on hands nothing over.
    await turnOn(target.id, without.id);
    expect(await storedSkillSetting(target.id)).toBe(true);

    const byBoard = await seedAgent(companyId, { canCreateSkills: false });
    await turnOn(byBoard.id, null);
    expect(await storedSkillSetting(byBoard.id)).toBe(true);
  });

  it("keeps the setting on when the grant cannot be removed, so a retry completes the removal", async () => {
    const companyId = await seedCompany();
    const service = agentService(db);
    const agent = await seedAgent(companyId, { canCreateSkills: true }, true);
    const turnOff = () => service.updatePermissions(agent.id, { canCreateAgents: false, canCreateSkills: false });
    await db.execute(sql`CREATE FUNCTION block_grant_delete() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'blocked by test'; END $$`);
    await db.execute(sql`CREATE TRIGGER block_grant_delete BEFORE DELETE ON principal_permission_grants FOR EACH ROW EXECUTE FUNCTION block_grant_delete()`);
    try {
      await expect(turnOff()).rejects.toThrow();
      expect(await storedSkillSetting(agent.id)).toBe(true);
    } finally {
      await db.execute(sql`DROP TRIGGER block_grant_delete ON principal_permission_grants`);
      await db.execute(sql`DROP FUNCTION block_grant_delete()`);
    }

    await turnOff();
    expect(await storedSkillSetting(agent.id)).toBe(false);
    expect(await skillGrants(agent.id)).toHaveLength(0);
  });

  it("does not let a resubmitted hire payload turn skill writes on at activation", async () => {
    const companyId = await seedCompany();
    const pending = await createAgentLifecycle(db).requestHire(companyId, hireInput({ status: "pending_approval" }));
    const approvalSvc = approvalService(db);
    const approval = await approvalSvc.create(companyId, {
      type: "hire_agent", requestedByAgentId: null, requestedByUserId: "board-user", status: "pending",
      payload: { agentId: pending.id, permissions: { canCreateSkills: true } },
      decisionNote: null, decidedByUserId: null, decidedAt: null, updatedAt: new Date(),
    });

    await approvalSvc.approve(approval.id, "board-user", "approved");

    expect(await storedSkillSetting(pending.id)).toBe(false);
  });

  it("stops an automatic source sync once the agent who set it up may not write skills", async () => {
    const companyId = await seedCompany();
    const denied = await seedAgent(companyId);
    const allowed = await seedAgent(companyId, { canCreateSkills: true });
    const authorize = async (refreshAgentId: string) => (await skillSourceSetupContext(db, {
      companyId, refreshUserId: null, refreshAgentId, refreshLocalTrusted: true,
      refreshGrantId: randomUUID(), connectionId: randomUUID(),
    })).authorize("skills.update", { sourceType: "git", sourceLocator: "https://github.com/acme/skills" });

    await expect(authorize(denied.id)).rejects.toMatchObject({
      status: 403,
      message: "The agent who connected this source no longer has permission to write company skills.",
    });
    await expect(authorize(allowed.id)).resolves.toBeUndefined();
  });
});
