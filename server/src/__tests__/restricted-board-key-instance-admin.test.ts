import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agents,
  authUsers,
  chatEndpoints,
  companies,
  companyMemberships,
  companySecrets,
  connectionGrants,
  createDb,
  heartbeatRuns,
  instanceUserRoles,
  invites,
  issues,
  principalPermissionGrants,
  routines,
  toolApplications,
  toolConnectionInstalls,
  toolConnections,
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
import { chatChannelRoutes } from "../routes/chat-channels.js";
import { connectionIntentBoardRoutes } from "../routes/connection-intents.js";
import { executionWorkspaceRoutes } from "../routes/execution-workspaces.js";
import { toolGatewayRoutes } from "../routes/tool-gateway.js";
import { resolveInstructionActor } from "../services/agent-instruction-authorization.js";
import { authorizationService } from "../services/authorization.js";
import { chatChannelService } from "../services/chat-channels.js";
import { connectionIntentService } from "../services/connection-intents.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { issueThreadInteractionService } from "../services/issue-thread-interactions.js";
import type { ToolGatewayService } from "../services/tool-gateway.js";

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

describeEmbeddedPostgres("restricted board API keys on connection, tool and sign-in paths", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let keyDir!: string;
  let companyId!: string;
  let userId!: string;
  let agentId!: string;

  beforeAll(async () => {
    keyDir = await mkdtemp(join(tmpdir(), "restricted-key-secrets-"));
    vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY_FILE", join(keyDir, "key"));
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-restricted-board-key-paths-");
    db = createDb(tempDb.connectionString);
    await instanceSettingsService(db).updateExperimental({ enableChatConnectors: true });
  }, 60_000);

  // Every test gets its own company. The user is an instance admin whose
  // membership alone gives no permission.
  beforeEach(async () => {
    companyId = randomUUID();
    userId = `restricted-paths-${randomUUID()}`;
    agentId = randomUUID();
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
      name: "Restricted paths",
      issuePrefix: `P${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: userId,
      status: "active",
      membershipRole: "operator",
    });
    await db.insert(instanceUserRoles).values({ userId, role: "instance_admin" });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Target agent",
      role: "engineer",
      adapterType: "process",
    });
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await tempDb?.cleanup();
    await rm(keyDir, { recursive: true, force: true });
  });

  async function grant(permissionKey: "agents:configure" | "tools:manage_connections") {
    await db.insert(principalPermissionGrants).values({
      companyId,
      principalType: "user",
      principalId: userId,
      permissionKey,
    });
  }

  async function createKey(restriction: Restriction | null) {
    const key = await boardAuthService(db).createNamedBoardApiKey({
      userId,
      name: `key-${restriction ?? "unrestricted"}`,
      scope: { kind: "standard" },
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      companyId: restriction === "company" ? companyId : null,
      lockedProfile: restriction === "lockedProfile" ? "profile-a" : null,
      scopes: restriction === "scopes" ? { actions: ["*"] } : null,
    });
    return { authorization: `Bearer ${key.token}` };
  }

  function appWith(...routers: express.Router[]) {
    const app = express();
    app.use(express.json());
    registerActorContext(app, db, { deploymentMode: "authenticated" });
    for (const router of routers) app.use("/api", router);
    app.use(errorHandler);
    return app;
  }

  describe("Speko voice tool setup", () => {
    // Answers what the setup asks the provider for.
    const spekoFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(url)).pathname;
      const read = (init?.method ?? "GET") === "GET";
      const body =
        read && path === "/v1/agents/agent_test"
          ? { id: "agent_test", organizationId: `org_${companyId.slice(0, 8)}`, name: "Test voice" }
          : read && path.endsWith("/tools")
            ? []
            : read && path === "/v1/webhooks"
              ? { data: [] }
              : { id: "item_test" };
      return new Response(JSON.stringify(body), { status: 200 });
    }) as typeof fetch;

    async function setUp(restriction: Restriction | null) {
      const chat = chatChannelService(db, {
        heartbeat: { wakeup: async () => undefined },
        webhookPublicBaseUrl: "https://paperclip.example.test",
        fetch: spekoFetch,
        deferWebhookProcessing: true,
      });
      const endpoint = await chat.create(companyId, { provider: "speko", assignedAgentId: agentId }, userId);
      const app = appWith(chatChannelRoutes(db, { service: chat, heartbeat: { wakeup: async () => undefined } }));
      const send = async () =>
        request(app)
          .post(`/api/chat-endpoints/${endpoint.id}/setup`)
          .set(await createKey(restriction))
          .send({
            action: "configure",
            credentials: { apiKey: "test-api-key", agentId: "agent_test", signingSecret: `whsec_${"A".repeat(43)}=` },
          });
      const installs = () =>
        db.select().from(toolConnectionInstalls).where(eq(toolConnectionInstalls.companyId, companyId));
      // What setup writes before it installs the tools.
      const saved = async () => ({
        secrets: (await db.select().from(companySecrets).where(eq(companySecrets.companyId, companyId))).length,
        botExternalId: (await db.select().from(chatEndpoints).where(eq(chatEndpoints.id, endpoint.id)))[0]
          ?.botExternalId ?? null,
      });
      return { chat, send, installs, saved };
    }

    it.each(RESTRICTIONS)("a %s-restricted key that may not edit the agent installs no voice tools on it", async (restriction) => {
      await grant("tools:manage_connections");
      const { chat, send, installs, saved } = await setUp(restriction);
      try {
        const before = await saved();
        const res = await send();
        expect([res.status, res.body.error]).toEqual([403, "Editing this agent is required to install Speko phone tools"]);
        expect(await installs()).toEqual([]);
        expect(await saved()).toEqual(before);
      } finally {
        await chat.shutdown();
      }
    });

    it.each([
      { restriction: "company" as const, grants: ["tools:manage_connections", "agents:configure"] as const },
      { restriction: null, grants: [] as const },
    ])("a key with the right to edit the agent installs them (restriction: $restriction)", async ({ restriction, grants }) => {
      for (const permissionKey of grants) await grant(permissionKey);
      const { chat, send, installs, saved } = await setUp(restriction);
      try {
        const before = await saved();
        const res = await send();
        expect([res.status, res.body.error]).toEqual([200, undefined]);
        expect((await installs()).map((row) => row.targetId)).toEqual([agentId]);
        // Control: a successful setup changes what the refused one must leave alone.
        expect((await saved()).secrets).toBeGreaterThan(before.secrets);
        expect((await saved()).botExternalId).not.toBeNull();
      } finally {
        await chat.shutdown();
      }
    });
  });

  describe("connection request setup audience", () => {
    async function setUp() {
      const [issue] = await db
        .insert(issues)
        .values({ companyId, title: "Connect a tool", status: "in_progress", assigneeAgentId: agentId })
        .returning();
      const [run] = await db
        .insert(heartbeatRuns)
        .values({ companyId, agentId, status: "running", responsibleUserId: userId, contextSnapshot: { issueId: issue.id } })
        .returning();
      const [application] = await db
        .insert(toolApplications)
        .values({ companyId, applicationKey: randomUUID(), name: "notion", type: "mcp_http", metadata: { sourceTemplateKey: "notion" } })
        .returning();
      const [connection] = await db
        .insert(toolConnections)
        .values({
          companyId, applicationId: application.id, uid: randomUUID(), name: "Saved notion", transport: "mcp_remote",
          authKind: "none", credentialPolicy: "shared", enabled: true, status: "active", healthStatus: "ok",
          config: { sourceTemplateKey: "notion" },
        })
        .returning();
      await db.insert(connectionGrants).values({ companyId, connectionId: connection.id, kind: "organization", status: "active" });
      const interaction = await issueThreadInteractionService(db).createConnectionIntent(issue, {
        payload: { version: 1, serviceSlug: "notion", serviceName: "Notion", requestingAgentId: agentId, requestingAgentName: "Target agent", phase: "requested" },
        sourceRunId: run.id, addresseeUserId: userId, idempotencyKey: randomUUID(),
      });
      const setupAccess = { connectionId: connection.id, access: { agentIds: [agentId] } };
      return { interaction, connection, setupAccess };
    }

    it.each(RESTRICTIONS)("a %s-restricted key cannot name an agent it may not edit", async (restriction) => {
      const { interaction, setupAccess } = await setUp();
      const app = appWith(connectionIntentBoardRoutes(db, {} as never));
      const res = await request(app)
        .post(`/api/connection-intents/${interaction.id}/phase`)
        .set(await createKey(restriction))
        .send({ phase: "authorizing", setupAccess });
      expect(res.status).toBe(403);
      expect(res.body.error).toContain(`You cannot edit agent ${agentId}`);
    });

    it("an unrestricted key can name the agent", async () => {
      const { interaction, setupAccess } = await setUp();
      const app = appWith(connectionIntentBoardRoutes(db, {} as never));
      const res = await request(app)
        .post(`/api/connection-intents/${interaction.id}/phase`)
        .set(await createKey(null))
        .send({ phase: "authorizing", setupAccess });
      expect([res.status, res.body.error]).toEqual([200, undefined]);
    });

    // Only the OAuth callback completes with a saved audience, so this one
    // goes to the service with the actor that the callback passes on.
    it("the OAuth completion rechecks the saved audience with the request actor", async () => {
      const { interaction, connection, setupAccess } = await setUp();
      const service = connectionIntentService(db);
      await service.updatePhase(interaction.id, "authorizing", userId, { setupAccess });
      const actor = { type: "board" as const, userId, source: "board_key" as const, ignoreInstanceAdmin: true };
      await expect(
        service.complete(interaction.id, connection.id, userId, { actor, oauthCompletion: true, canManageOrganizationGrant: true }),
      ).rejects.toMatchObject({ status: 403, message: expect.stringContaining(`You cannot edit agent ${agentId}`) });
      expect((await service.loadIntent(interaction.id)).interaction.status).toBe("pending");
    });
  });

  // The only tool-gateway permission check with no management guard before it.
  describe("tool gateway token reveal", () => {
    async function reveal(restriction: Restriction | null) {
      const revealNamedGatewayToken = vi.fn(async () => ({ id: "token" }));
      const gateway = { revealNamedGatewayToken } as unknown as ToolGatewayService;
      const res = await request(appWith(toolGatewayRoutes(db, gateway)))
        .post(`/api/tool-gateway/gateway-tokens/${randomUUID()}/reveal`)
        .set(await createKey(restriction))
        .send({ companyId });
      return { res, revealNamedGatewayToken };
    }

    it.each(RESTRICTIONS)("a %s-restricted key without tools:admin reveals nothing", async (restriction) => {
      const { res, revealNamedGatewayToken } = await reveal(restriction);
      expect([res.status, res.body.error]).toEqual([403, "Missing permission: tools:admin"]);
      expect(revealNamedGatewayToken).not.toHaveBeenCalled();
    });

    it("an unrestricted key reveals the token", async () => {
      const { res, revealNamedGatewayToken } = await reveal(null);
      expect(res.status).toBe(200);
      expect(revealNamedGatewayToken).toHaveBeenCalledOnce();
    });
  });

  // A handoff ticket becomes a user session with no key restriction.
  describe("workspace login handoff", () => {
    const open = async (restriction: Restriction | null) =>
      request(appWith(executionWorkspaceRoutes(db)))
        .post(`/api/execution-workspaces/${randomUUID()}/login-handoff`)
        .set(await createKey(restriction))
        .send({});

    it.each(RESTRICTIONS)("a %s-restricted key cannot mint one", async (restriction) => {
      const res = await open(restriction);
      expect([res.status, res.body.details?.code]).toEqual([403, "restricted_credential"]);
    });

    it("an unrestricted key passes the credential check", async () => {
      // 404: the check is passed and the made-up workspace does not exist.
      expect((await open(null)).status).toBe(404);
    });
  });

  it("an instruction edit keeps the company boundary of the key", async () => {
    await grant("agents:configure");
    const actor = await resolveInstructionActor(db, {
      type: "board",
      userId,
      source: "board_key",
      ignoreInstanceAdmin: true,
      keyCompanyId: randomUUID(),
    });
    const decision = await authorizationService(db).decide({
      actor,
      action: "agent_instructions:update",
      resource: { type: "agent", companyId, agentId },
    });
    expect([decision.allowed, decision.reason]).toEqual([false, "deny_company_boundary"]);
  });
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

  // The role of a user is not the authority of the request: a restricted key
  // has less. A new reader of the role table must be checked for that before it
  // is listed here. On a request path, decide on req.actor.
  const roleReaders: Record<string, number> = {
    "board-claim.ts": 2,
    "first-admin-claim.ts": 1,
    "index.ts": 1,
    "middleware/auth.ts": 2,
    "realtime/live-events-ws.ts": 2,
    "routes/access.ts": 1,
    "routes/health.ts": 1,
    "services/access.ts": 2,
    "services/authorization.ts": 1,
    "services/board-auth.ts": 1,
    "services/chat-github-management.ts": 1,
    "services/email-channels.ts": 1,
    // Authority of the person on a phone call, taken from the run, not a request.
    "services/voice/speko-agent-tools.ts": 1,
    "services/voice/voice-session-store.ts": 1,
    "services/workspace-login-handoff-issuer.ts": 1,
  };
  const roleRead =
    /(?:\bfrom\(\s*|Join\(\s*|\b(?:from|join)\s+\$\{\s*|\balias\(\s*|\bquery\.)instanceUserRoles\b|\b(?:from|join)\s+instance_user_roles\b/g;

  it("only the listed server files read the instance-admin role table", () => {
    const sourceDir = new URL("../", import.meta.url);
    const found: Record<string, number> = {};
    for (const file of readdirSync(sourceDir, { encoding: "utf8", recursive: true })) {
      if (!file.endsWith(".ts") || file.endsWith(".test.ts") || file.includes("__tests__")) continue;
      const source = readFileSync(new URL(file, sourceDir), "utf8");
      // A file that names the table in a form the pattern misses gets 0 and fails too.
      if (/instanceUserRoles|instance_user_roles/.test(source)) found[file] = source.match(roleRead)?.length ?? 0;
    }
    expect(found).toEqual(roleReaders);
  });
});
