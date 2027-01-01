import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  instanceUserRoles,
  invites,
  principalPermissionGrants,
  routines,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { registerActorContext } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { accessRoutes } from "../routes/access.js";
import { issueRoutes } from "../routes/issues.js";
import { routineRoutes } from "../routes/routines.js";
import { secretRoutes } from "../routes/secrets.js";
import { accessService } from "../services/access.js";
import { boardAuthService } from "../services/board-auth.js";
import { caseHandoffActorContext, restoreCaseHandoffActor } from "../services/case-handoff-authority.js";

// A board API key bound to a company, a locked profile or client scopes never
// inherits the instance-admin role of its user (middleware/auth.ts). These
// cases drive real keys through the real actor middleware and the real access
// routes, so a route that re-reads the role from the user row turns red.

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

type Restriction = "company" | "lockedProfile" | "scopes";
const RESTRICTIONS: Restriction[] = ["company", "lockedProfile", "scopes"];

describeEmbeddedPostgres("restricted board API keys and instance-admin authority", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let companyId!: string;
  let otherCompanyId!: string;
  let bootstrapInviteId!: string;
  const adminUserId = "restricted-key-admin";
  const targetUserId = "restricted-key-target";

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-restricted-board-key-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  beforeEach(async () => {
    companyId = randomUUID();
    otherCompanyId = randomUUID();
    bootstrapInviteId = randomUUID();
    const now = new Date();
    await db.insert(authUsers).values(
      [adminUserId, targetUserId].map((id) => ({
        id,
        name: id,
        email: `${id}@example.com`,
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      })),
    );
    await db.insert(companies).values(
      [companyId, otherCompanyId].map((id) => ({
        id,
        name: `Company ${id.slice(0, 8)}`,
        issuePrefix: `R${id.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
        requireBoardApprovalForNewAgents: false,
      })),
    );
    // The admin's membership alone gives none of the permissions under test.
    await db.insert(companyMemberships).values(
      [companyId, otherCompanyId].map((id) => ({
        companyId: id,
        principalType: "user",
        principalId: adminUserId,
        status: "active",
        membershipRole: "operator",
      })),
    );
    await db.insert(instanceUserRoles).values({ userId: adminUserId, role: "instance_admin" });
    await db.insert(invites).values({
      id: bootstrapInviteId,
      inviteType: "bootstrap_ceo",
      tokenHash: randomUUID(),
      allowedJoinTypes: "human",
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    });
  });

  afterEach(async () => {
    await db.delete(invites);
    await db.delete(principalPermissionGrants);
    await db.delete(companyMemberships);
    await db.delete(instanceUserRoles);
    await db.delete(companies);
    await db.delete(authUsers);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  function buildApp() {
    const app = express();
    app.use(express.json());
    registerActorContext(app, db, { deploymentMode: "authenticated" });
    app.use(
      "/api",
      accessRoutes(db, {
        deploymentMode: "authenticated",
        deploymentExposure: "private",
        bindHost: "127.0.0.1",
        allowedHostnames: [],
      }),
    );
    app.use(errorHandler);
    return app;
  }

  async function createKey(restriction: Restriction | null) {
    const key = await boardAuthService(db).createNamedBoardApiKey({
      userId: adminUserId,
      name: `key-${restriction ?? "unrestricted"}`,
      scope: { kind: "standard" },
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      companyId: restriction === "company" ? companyId : null,
      lockedProfile: restriction === "lockedProfile" ? "profile-a" : null,
      scopes: restriction === "scopes" ? { actions: ["*"] } : null,
    });
    return { authorization: `Bearer ${key.token}` };
  }

  function instanceAdminRequests(app: express.Express) {
    return [
      ["GET /admin/users", () => request(app).get("/api/admin/users")],
      ["POST promote", () => request(app).post(`/api/admin/users/${targetUserId}/promote-instance-admin`)],
      ["POST demote", () => request(app).post(`/api/admin/users/${targetUserId}/demote-instance-admin`)],
      ["GET company-access", () => request(app).get(`/api/admin/users/${targetUserId}/company-access`)],
      ["PUT company-access", () =>
        request(app).put(`/api/admin/users/${targetUserId}/company-access`).send({ companyIds: [companyId] })],
      ["POST bootstrap invite revoke", () => request(app).post(`/api/invites/${bootstrapInviteId}/revoke`)],
    ] as const;
  }

  const permissionPaths = () => [
    `/api/companies/${companyId}/members`,
    `/api/companies/${companyId}/invites`,
    `/api/companies/${companyId}/join-requests`,
  ];

  it.each(RESTRICTIONS)("a %s-restricted key gets 403 on every instance-admin route", async (restriction) => {
    const app = buildApp();
    const auth = await createKey(restriction);
    for (const [name, send] of instanceAdminRequests(app)) {
      const res = await send().set(auth);
      expect([name, res.status]).toEqual([name, 403]);
    }
    const roles = await db.select().from(instanceUserRoles);
    expect(roles.map((row) => row.userId)).toEqual([adminUserId]);
    const [invite] = await db.select().from(invites).where(eq(invites.id, bootstrapInviteId));
    expect(invite.revokedAt).toBeNull();
  });

  it.each(RESTRICTIONS)("a %s-restricted key gets no company permission from instance admin", async (restriction) => {
    const app = buildApp();
    const auth = await createKey(restriction);
    for (const path of permissionPaths()) {
      const res = await request(app).get(path).set(auth);
      expect([path, res.status]).toEqual([path, 403]);
    }
  });

  it("a restricted key keeps a permission that the membership grants", async () => {
    const app = buildApp();
    const auth = await createKey("company");
    await db.insert(principalPermissionGrants).values({
      companyId,
      principalType: "user",
      principalId: adminUserId,
      permissionKey: "joins:approve",
    });
    const res = await request(app).get(`/api/companies/${companyId}/join-requests`).set(auth);
    expect(res.status).toBe(200);
  });

  it("an unrestricted key keeps instance-admin authority", async () => {
    const app = buildApp();
    const auth = await createKey(null);
    for (const path of permissionPaths()) {
      const res = await request(app).get(path).set(auth);
      expect([path, res.status]).toEqual([path, 200]);
    }
    for (const [name, send] of instanceAdminRequests(app)) {
      const res = await send().set(auth);
      expect([name, res.status < 300]).toEqual([name, true]);
    }
  });

  it("a cloud owner's attested admin flag does not open instance user administration", async () => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = {
        type: "board",
        userId: adminUserId,
        source: "cloud_tenant",
        companyIds: [companyId],
        isInstanceAdmin: true,
      };
      next();
    });
    app.use(
      "/api",
      accessRoutes(db, {
        deploymentMode: "authenticated",
        deploymentExposure: "private",
        bindHost: "127.0.0.1",
        allowedHostnames: [],
      }),
    );
    app.use(errorHandler);
    for (const [name, send] of instanceAdminRequests(app)) {
      const res = await send();
      expect([name, res.status]).toEqual([name, 403]);
    }
  });

  it.each([...RESTRICTIONS, null])("a restored case-handoff actor keeps the %s key restriction", async (restriction) => {
    const key = await boardAuthService(db).createNamedBoardApiKey({
      userId: adminUserId,
      name: "handoff-key",
      scope: { kind: "standard" },
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      companyId: restriction === "company" ? companyId : null,
      lockedProfile: restriction === "lockedProfile" ? "profile-a" : null,
      scopes: restriction === "scopes" ? { actions: ["*"] } : null,
    });
    const row = {
      companyId,
      actorType: "user",
      actorId: adminUserId,
      actorContext: caseHandoffActorContext(
        { type: "board", userId: adminUserId, source: "board_key", keyId: key.id },
        companyId,
      ),
    } as unknown as Parameters<typeof restoreCaseHandoffActor>[1];
    const actor = await restoreCaseHandoffActor(db, row, {} as Parameters<typeof restoreCaseHandoffActor>[2]);
    expect(actor.isInstanceAdmin).toBe(restriction === null);
    expect(actor.ignoreInstanceAdmin ?? false).toBe(restriction !== null);
  });

  it("a company-bound key actor gets no decision for another company", async () => {
    await db.insert(principalPermissionGrants).values({
      companyId: otherCompanyId,
      principalType: "user",
      principalId: adminUserId,
      permissionKey: "joins:approve",
    });
    const actor = {
      type: "board" as const,
      userId: adminUserId,
      source: "board_key" as const,
      ignoreInstanceAdmin: true,
    };
    const access = accessService(db);
    await expect(access.canUser(otherCompanyId, actor, "joins:approve")).resolves.toBe(true);
    await expect(
      access.canUser(otherCompanyId, { ...actor, keyCompanyId: companyId }, "joins:approve"),
    ).resolves.toBe(false);
  });
});

// The other side of the rule: the narrow keys that host tools hold must keep
// working through their user's company membership alone.
describeEmbeddedPostgres("restricted board API keys keep company member routes", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-restricted-board-key-member-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it.each([
    { role: "operator", companyBound: true },
    { role: "operator", companyBound: false },
    { role: "owner", companyBound: true },
    { role: "owner", companyBound: false },
  ])(
    "a locked-profile key (company bound: $companyBound) of an $role passes routine PATCH, assigned issue create and secret list",
    async ({ role, companyBound }) => {
      const companyId = randomUUID();
      const userId = randomUUID();
      const agentId = randomUUID();
      const routineId = randomUUID();
      const now = new Date();
      await db.insert(authUsers).values({
        id: userId,
        name: userId,
        email: `${userId}@example.com`,
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      });
      await db.insert(companies).values({
        id: companyId,
        name: "Member routes",
        issuePrefix: `M${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
        requireBoardApprovalForNewAgents: false,
      });
      await db.insert(companyMemberships).values({
        companyId,
        principalType: "user",
        principalId: userId,
        status: "active",
        membershipRole: role,
      });
      await db.insert(instanceUserRoles).values({ userId, role: "instance_admin" });
      await db.insert(agents).values({
        id: agentId,
        companyId,
        name: "Assignee",
        role: "engineer",
        adapterType: "process",
      });
      await db.insert(routines).values({
        id: routineId,
        companyId,
        assigneeAgentId: agentId,
        title: "Paused routine",
        status: "paused",
      });
      const key = await boardAuthService(db).createNamedBoardApiKey({
        userId,
        name: "tool-key",
        scope: { kind: "standard" },
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
        companyId: companyBound ? companyId : null,
        lockedProfile: "tool",
        scopes: null,
      });
      const app = express();
      app.use(express.json());
      registerActorContext(app, db, { deploymentMode: "authenticated" });
      app.use("/api", routineRoutes(db));
      app.use("/api", secretRoutes(db));
      app.use("/api", issueRoutes(db, {} as never));
      app.use(errorHandler);
      const auth = { authorization: `Bearer ${key.token}` };

      // Turning a routine on needs tasks:assign.
      const patched = await request(app).patch(`/api/routines/${routineId}`).set(auth).send({ status: "active" });
      expect([patched.status, patched.body.status]).toEqual([200, "active"]);
      const created = await request(app)
        .post(`/api/companies/${companyId}/issues`)
        .set(auth)
        .send({ title: "Assigned by a tool key", status: "backlog", assigneeAgentId: agentId });
      expect([created.status, created.body.assigneeAgentId]).toEqual([201, agentId]);
      const listed = await request(app).get(`/api/companies/${companyId}/secrets`).set(auth);
      expect(listed.status).toBe(200);
    },
  );
});

describe("route authorization reads the request actor", () => {
  // The first argument of canUser may hold one level of parentheses.
  const byUserId = /(canUser\(\s*(?:[^,()]|\([^()]*\))+,\s*|isInstanceAdmin\(\s*)req\.actor[?!]?\.userId/;

  it("the source scan finds each way to pass the caller's user id", () => {
    const found = [
      'canUser(companyId, req.actor.userId, "tasks:assign")',
      'canUser(companyId, req.actor?.userId, "tasks:assign")',
      'canUser(getCompanyId(req), req.actor!.userId, "tasks:assign")',
      'canUser(\n  req.params.companyId as string,\n  req.actor.userId,\n  "tasks:assign",\n)',
      "isInstanceAdmin( req.actor?.userId)",
      "isInstanceAdmin(\n  req.actor.userId,\n)",
    ];
    const allowed = ['canUser(companyId, req.actor, "tasks:assign")', "isInstanceAdmin(member.principalId)"];
    expect(found.filter((source) => !byUserId.test(source))).toEqual([]);
    expect(allowed.filter((source) => byUserId.test(source))).toEqual([]);
  });

  it("no route asks about the caller by user id alone", () => {
    const routesDir = new URL("../routes/", import.meta.url);
    const files = readdirSync(routesDir, { encoding: "utf8", recursive: true })
      .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"));
    // An empty list would make this test pass without reading anything.
    expect(files).toContain("access.ts");
    const offenders = files.filter((file) => byUserId.test(readFileSync(new URL(file, routesDir), "utf8")));
    expect(offenders).toEqual([]);
  });
});
