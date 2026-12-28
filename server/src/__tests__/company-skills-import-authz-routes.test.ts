import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  authUsers,
  companies,
  companyMemberships,
  companySkills,
  createDb,
  heartbeatRuns,
  principalPermissionGrants,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { createLocalAgentJwt } from "../agent-auth-jwt.js";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { companySkillRoutes } from "../routes/company-skills.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres company skill import auth route tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("company skill import authorization routes", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let paperclipHome: string | null = null;
  const cleanupDirs = new Set<string>();
  const previousAgentJwtSecret = process.env.PAPERCLIP_AGENT_JWT_SECRET;
  const previousPaperclipHome = process.env.PAPERCLIP_HOME;
  const previousPaperclipInstanceId = process.env.PAPERCLIP_INSTANCE_ID;

  beforeAll(async () => {
    process.env.PAPERCLIP_AGENT_JWT_SECRET = "company-skills-import-authz-test-secret";
    paperclipHome = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-company-skills-import-authz-home-"));
    process.env.PAPERCLIP_HOME = paperclipHome;
    process.env.PAPERCLIP_INSTANCE_ID = "default";
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-company-skills-import-authz-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(principalPermissionGrants);
    await db.delete(companyMemberships);
    await db.delete(companySkills);
    await db.delete(heartbeatRuns);
    await db.delete(agents);
    await db.delete(companies);
    await db.delete(authUsers);
    await Promise.all(Array.from(cleanupDirs, (dir) => fs.rm(dir, { recursive: true, force: true })));
    cleanupDirs.clear();
  });

  afterAll(async () => {
    await tempDb?.cleanup();
    if (paperclipHome) {
      await fs.rm(paperclipHome, { recursive: true, force: true });
    }
    if (previousAgentJwtSecret === undefined) delete process.env.PAPERCLIP_AGENT_JWT_SECRET;
    else process.env.PAPERCLIP_AGENT_JWT_SECRET = previousAgentJwtSecret;
    if (previousPaperclipHome === undefined) delete process.env.PAPERCLIP_HOME;
    else process.env.PAPERCLIP_HOME = previousPaperclipHome;
    if (previousPaperclipInstanceId === undefined) delete process.env.PAPERCLIP_INSTANCE_ID;
    else process.env.PAPERCLIP_INSTANCE_ID = previousPaperclipInstanceId;
  });

  function authenticatedApp() {
    const instance = express();
    instance.use(express.json());
    instance.use(actorMiddleware(db, { deploymentMode: "authenticated" }));
    instance.use("/api", companySkillRoutes(db));
    instance.use(errorHandler);
    return instance;
  }

  async function writeSkillFixture(companyId: string) {
    if (!paperclipHome) throw new Error("Expected Paperclip test home");
    // Local imports must originate from an approved root (managed-skill
    // directory or a configured workspace); a bare tmpdir is rejected with
    // skill_workspace_boundary_denied.
    const managedRoot = path.join(paperclipHome, "instances", "default", "skills", companyId);
    await fs.mkdir(managedRoot, { recursive: true });
    const skillDir = await fs.mkdtemp(path.join(managedRoot, "paperclip-import-authz-skill-"));
    cleanupDirs.add(skillDir);
    await fs.writeFile(
      path.join(skillDir, "SKILL.md"),
      [
        "---",
        "name: Import Authz Fixture",
        "description: Route-level import authorization fixture.",
        "---",
        "",
        "# Import Authz Fixture",
        "",
      ].join("\n"),
      "utf8",
    );
    return skillDir;
  }

  async function seedGrantedAgentWithResponsibleUser(options: {
    role?: string;
    permissions?: Record<string, unknown>;
    grant?: boolean;
    suggestGrant?: boolean;
  } = {}) {
    const { role = "ceo", permissions = { canCreateSkills: false }, grant = true, suggestGrant = false } = options;
    const [company] = await db.insert(companies).values({
      name: "Company Skill Import Authz",
      issuePrefix: `IA${randomUUID().replace(/-/g, "").slice(0, 6)}`,
    }).returning();
    const companyId = company!.id;

    const [agent] = await db.insert(agents).values({
      companyId,
      name: "Skill Import Agent",
      role,
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions,
    }).returning();
    const agentId = agent!.id;

    const responsibleUserId = `user-${randomUUID()}`;
    await db.insert(authUsers).values({
      id: responsibleUserId,
      name: "Responsible User",
      email: `${responsibleUserId}@example.com`,
      emailVerified: true,
      image: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    await db.insert(companyMemberships).values([
      {
        companyId,
        principalType: "agent",
        principalId: agentId,
        status: "active",
        membershipRole: "member",
      },
      {
        companyId,
        principalType: "user",
        principalId: responsibleUserId,
        status: "active",
        membershipRole: "operator",
      },
    ]);
    if (grant) {
      await db.insert(principalPermissionGrants).values({
        companyId,
        principalType: "agent",
        principalId: agentId,
        permissionKey: "skills:create",
        scope: null,
        grantedByUserId: null,
      });
    }
    if (suggestGrant) {
      await db.insert(principalPermissionGrants).values({
        companyId,
        principalType: "agent",
        principalId: agentId,
        permissionKey: "skills:suggest-changes",
        scope: null,
        grantedByUserId: null,
      });
    }

    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "running",
      responsibleUserId,
    });
    return { companyId, agent: agent!, responsibleUserId, runId };
  }

  it("lets a standard responsible-user agent JWT with skills:create import a company skill", async () => {
    const { companyId, agent, responsibleUserId, runId } = await seedGrantedAgentWithResponsibleUser();
    const skillDir = await writeSkillFixture(companyId);
    const token = createLocalAgentJwt(agent.id, companyId, agent.adapterType, runId, responsibleUserId);
    expect(token).toBeTruthy();

    const res = await request(authenticatedApp())
      .post(`/api/companies/${companyId}/skills/import`)
      .set("Authorization", `Bearer ${token}`)
      .set("X-Paperclip-Run-Id", runId)
      .send({ source: skillDir });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.imported).toHaveLength(1);
    expect(res.body.imported[0]).toMatchObject({
      slug: "import-authz-fixture",
      name: "Import Authz Fixture",
      sourceType: "local_path",
    });

    const [importActivity] = await db.select().from(activityLog);
    expect(importActivity).toMatchObject({
      companyId,
      actorType: "agent",
      actorId: agent.id,
      agentId: agent.id,
      runId,
      action: "company.skills_imported",
      entityType: "company",
      entityId: companyId,
    });
  });

  describe("default-deny for agent keys without a skill grant", () => {
    async function seedExistingSkill(companyId: string) {
      const [skill] = await db.insert(companySkills).values({
        companyId,
        key: `company/${companyId}/existing-skill`,
        slug: "existing-skill",
        name: "Existing Skill",
        markdown: "# Existing Skill\n",
        sourceType: "local_path",
      }).returning();
      return skill!;
    }

    function agentCall(seed: Awaited<ReturnType<typeof seedGrantedAgentWithResponsibleUser>>) {
      const token = createLocalAgentJwt(seed.agent.id, seed.companyId, seed.agent.adapterType, seed.runId, seed.responsibleUserId);
      expect(token).toBeTruthy();
      return {
        post: (url: string) => request(authenticatedApp()).post(url).set("Authorization", `Bearer ${token}`).set("X-Paperclip-Run-Id", seed.runId),
        patch: (url: string) => request(authenticatedApp()).patch(url).set("Authorization", `Bearer ${token}`).set("X-Paperclip-Run-Id", seed.runId),
        del: (url: string) => request(authenticatedApp()).delete(url).set("Authorization", `Bearer ${token}`).set("X-Paperclip-Run-Id", seed.runId),
        get: (url: string) => request(authenticatedApp()).get(url).set("Authorization", `Bearer ${token}`).set("X-Paperclip-Run-Id", seed.runId),
      };
    }

    for (const [label, permissions] of [["empty permissions", {}], ["explicit canCreateSkills=false", { canCreateSkills: false }]] as const) {
      it(`403s every skill write for an engineer agent with ${label} and no skills:create grant`, async () => {
        const seed = await seedGrantedAgentWithResponsibleUser({ role: "engineer", permissions, grant: false });
        const skillDir = await writeSkillFixture(seed.companyId);
        const skill = await seedExistingSkill(seed.companyId);
        const call = agentCall(seed);
        const base = `/api/companies/${seed.companyId}/skills`;

        const attempts = [
          ["POST import", call.post(`${base}/import`).send({ source: skillDir })],
          ["POST install-catalog", call.post(`${base}/install-catalog`).send({ catalogSkillId: "paperclipai:bundled:software-development:review" })],
          ["POST create", call.post(base).send({ name: "Injected", slug: "injected", markdown: "# Injected" })],
          ["PATCH skill", call.patch(`${base}/${skill.id}`).send({ description: "rewritten" })],
          ["PATCH skill file", call.patch(`${base}/${skill.id}/files`).send({ path: "SKILL.md", content: "# rewritten" })],
          ["DELETE skill", call.del(`${base}/${skill.id}`)],
        ] as const;
        for (const [name, pending] of attempts) {
          const res = await pending;
          expect(res.status, `${name}: ${JSON.stringify(res.body)}`).toBe(403);
          expect(res.body.error, name).toBe("Missing permission: skills:create");
          expect(res.body.code, name).toBe("skill_permission_missing");
        }

        // Nothing was written: the skill is intact and no import landed.
        const rows = await db.select().from(companySkills);
        expect(rows.map((row) => row.slug)).toEqual(["existing-skill"]);
        expect(rows[0]!.markdown).toBe("# Existing Skill\n");
      });
    }

    it("403s an engineer that holds only the default skills:suggest-changes grant (no consent, no canCreateSkills)", async () => {
      const seed = await seedGrantedAgentWithResponsibleUser({ role: "engineer", permissions: {}, grant: false, suggestGrant: true });
      const skillDir = await writeSkillFixture(seed.companyId);
      const call = agentCall(seed);
      const res = await call.post(`/api/companies/${seed.companyId}/skills/import`).send({ source: skillDir });
      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.code).toBe("skill_permission_missing");
      expect(await db.select().from(companySkills)).toHaveLength(0);
    });

    it("keeps read routes open for an agent without a skill grant", async () => {
      const seed = await seedGrantedAgentWithResponsibleUser({ role: "engineer", permissions: { canCreateSkills: true }, grant: false });
      const skillDir = await writeSkillFixture(seed.companyId);
      const call = agentCall(seed);
      const base = `/api/companies/${seed.companyId}/skills`;
      // A real imported skill, so the detail and comments routes can serve it.
      const imported = await call.post(`${base}/import`).send({ source: skillDir });
      expect(imported.status, JSON.stringify(imported.body)).toBe(201);
      const skillId = imported.body.imported[0].id as string;
      await db.update(agents).set({ permissions: {} }).where(eq(agents.id, seed.agent.id));
      expect((await call.post(`${base}/import`).send({ source: skillDir })).status).toBe(403);

      const list = await call.get(base);
      expect(list.status, JSON.stringify(list.body)).toBe(200);
      const detail = await call.get(`${base}/${skillId}`);
      expect(detail.status, JSON.stringify(detail.body)).toBe(200);
      expect(detail.body.id).toBe(skillId);
      const comments = await call.get(`${base}/${skillId}/comments`);
      expect(comments.status, JSON.stringify(comments.body)).toBe(200);
      expect(comments.body).toEqual([]);
    });

    it("lets an agent with explicit canCreateSkills=true and no grant import a skill", async () => {
      const seed = await seedGrantedAgentWithResponsibleUser({ role: "engineer", permissions: { canCreateSkills: true }, grant: false });
      const skillDir = await writeSkillFixture(seed.companyId);
      const res = await agentCall(seed).post(`/api/companies/${seed.companyId}/skills/import`).send({ source: skillDir });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
    });

    it("lets a cto or ceo agent with empty permissions and no grant import a skill (role default)", async () => {
      for (const role of ["cto", "ceo"]) {
        const seed = await seedGrantedAgentWithResponsibleUser({ role, permissions: {}, grant: false });
        const skillDir = await writeSkillFixture(seed.companyId);
        const res = await agentCall(seed).post(`/api/companies/${seed.companyId}/skills/import`).send({ source: skillDir });
        expect(res.status, `${role}: ${JSON.stringify(res.body)}`).toBe(201);
      }
    });

    it("lets an engineer with a skills:create grant import even when canCreateSkills=false", async () => {
      const seed = await seedGrantedAgentWithResponsibleUser({ role: "engineer", permissions: { canCreateSkills: false }, grant: true });
      const skillDir = await writeSkillFixture(seed.companyId);
      const res = await agentCall(seed).post(`/api/companies/${seed.companyId}/skills/import`).send({ source: skillDir });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
    });
  });
});
