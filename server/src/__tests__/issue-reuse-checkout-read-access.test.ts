import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  documentRevisions,
  documents,
  heartbeatRuns,
  issueAccessGrants,
  issueCreateIdempotencyKeys,
  issuePlanDecompositions,
  issues,
  plugins,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { issueService } from "../services/issues.js";
import { buildHostServices } from "../services/plugin-host-services.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

const CANARY = "canary-7f3a";

describeEmbeddedPostgres("issue read access on reuse and checkout paths", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let previousPrivacyMode: string | undefined;
  let companyNumber = 0;

  beforeAll(async () => {
    previousPrivacyMode = process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;
    process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = "enforce";
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issue-reuse-read-access-");
    db = createDb(tempDb.connectionString);
  }, 120_000);

  afterAll(async () => {
    if (previousPrivacyMode === undefined) delete process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;
    else process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = previousPrivacyMode;
    await tempDb?.cleanup();
  });

  async function fixture() {
    const [company] = await db.insert(companies).values({
      name: randomUUID(),
      issuePrefix: `R${++companyNumber}`,
      requireBoardApprovalForNewAgents: false,
    }).returning();
    const companyId = company!.id;
    const owner = randomUUID();
    const member = randomUUID();
    await db.insert(authUsers).values([owner, member].map((id) => ({
      id, name: id, email: `${id}@example.test`, createdAt: new Date(), updatedAt: new Date(),
    })));
    await db.insert(companyMemberships).values([owner, member].map((principalId) => ({
      companyId, principalType: "user", principalId, status: "active", membershipRole: "operator",
    })));
    const createAgent = async (name: string) => (await db.insert(agents).values({
      companyId, name, role: "engineer", status: "active", adapterType: "process",
      adapterConfig: {}, runtimeConfig: {}, permissions: {},
    }).returning())[0]!;
    const unrelated = await createAgent("Unrelated agent");
    const insider = await createAgent("Insider agent");

    const agentActor = async (agentId: string) => {
      const runId = randomUUID();
      await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, status: "running" });
      return { type: "agent", agentId, companyId, runId, source: "agent_jwt" } as Express.Request["actor"];
    };
    const boardActor = (userId: string) => ({
      type: "board", userId, source: "session", companyIds: [companyId],
      memberships: [{ companyId, membershipRole: "operator", status: "active" }],
    }) as Express.Request["actor"];

    const svc = issueService(db);
    const privateIssue = (data: Record<string, unknown> = {}) => svc.create(companyId, {
      title: "Quarterly review",
      description: CANARY,
      status: "todo",
      visibility: "private",
      createdByUserId: owner,
      responsibleUserId: owner,
      ...data,
    } as Parameters<typeof svc.create>[1]);
    const grant = (issueId: string, agentId: string) => db.insert(issueAccessGrants).values({
      issueId, subjectType: "agent", subjectId: agentId, source: "explicit",
    });

    return { companyId, owner, member, unrelated, insider, agentActor, boardActor, svc, privateIssue, grant };
  }

  function appFor(actor: Express.Request["actor"]) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.actor = actor; next(); });
    app.use("/api", issueRoutes(db, {} as any));
    app.use(errorHandler);
    return app;
  }

  async function row(issueId: string) {
    return (await db.select().from(issues).where(eq(issues.id, issueId)))[0]!;
  }

  async function keyRows(companyId: string, key: string) {
    return db.select().from(issueCreateIdempotencyKeys).where(and(
      eq(issueCreateIdempotencyKeys.companyId, companyId),
      eq(issueCreateIdempotencyKeys.idempotencyKey, key),
    ));
  }

  async function reuseActivity(issueId: string) {
    return db.select().from(activityLog).where(and(
      eq(activityLog.entityId, issueId),
      eq(activityLog.action, "issue.create_reused"),
    ));
  }

  it.each(["agent", "board member"])("creates a new task when the title match is not readable (%s)", async (kind) => {
    const f = await fixture();
    const hidden = await f.privateIssue();
    const actor = kind === "agent" ? await f.agentActor(f.unrelated.id) : f.boardActor(f.member);

    const res = await request(appFor(actor))
      .post(`/api/companies/${f.companyId}/issues`)
      .send({ title: "Quarterly review", parentId: null });

    expect(res.status).toBe(201);
    expect(res.body.id).not.toBe(hidden.id);
    expect(res.body.deduplicated).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toContain(CANARY);
    expect(await reuseActivity(hidden.id)).toHaveLength(0);
  });

  it.each(["agent", "board member"])("refuses an idempotency key bound to an unreadable task (%s)", async (kind) => {
    const f = await fixture();
    const hidden = await f.privateIssue({ idempotencyKey: "weekly-1", reuseAccess: "internal" });
    const actor = kind === "agent" ? await f.agentActor(f.unrelated.id) : f.boardActor(f.member);
    const before = await db.select().from(issues).where(eq(issues.companyId, f.companyId));

    const res = await request(appFor(actor))
      .post(`/api/companies/${f.companyId}/issues`)
      .send({ title: "Something else", parentId: null, idempotencyKey: "weekly-1" });

    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: "Idempotency key is already in use" });
    expect(await db.select().from(issues).where(eq(issues.companyId, f.companyId))).toHaveLength(before.length);
    expect((await keyRows(f.companyId, "weekly-1")).map((entry) => entry.issueId)).toEqual([hidden.id]);
  });

  it("does not bind a new idempotency key to an unreadable title match", async () => {
    const f = await fixture();
    const hidden = await f.privateIssue();
    const app = appFor(await f.agentActor(f.unrelated.id));
    const send = () => request(app)
      .post(`/api/companies/${f.companyId}/issues`)
      .send({ title: "Quarterly review", parentId: null, idempotencyKey: "weekly-2" });

    const first = await send();
    const second = await send();

    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect(second.body.id).toBe(first.body.id);
    expect(second.body.id).not.toBe(hidden.id);
    expect(JSON.stringify([first.body, second.body])).not.toContain(CANARY);
    expect((await keyRows(f.companyId, "weekly-2")).map((entry) => entry.issueId)).toEqual([first.body.id]);
  });

  it("creates a new child when the matching child is not readable", async () => {
    const f = await fixture();
    const parent = await f.svc.create(f.companyId, { title: "Open parent", createdByUserId: f.owner });
    const hidden = await f.privateIssue({ parentId: parent.id });
    const app = appFor(await f.agentActor(f.unrelated.id));

    const res = await request(app)
      .post(`/api/companies/${f.companyId}/issues`)
      .send({ title: "Quarterly review", parentId: parent.id });

    expect(res.status).toBe(201);
    expect(res.body.id).not.toBe(hidden.id);
    expect(JSON.stringify(res.body)).not.toContain(CANARY);
  });

  it("reuses nothing in the service without a reuse access argument", async () => {
    const f = await fixture();
    const parent = await f.svc.create(f.companyId, { title: "Parent", createdByUserId: f.owner });
    const keyed = await f.svc.create(f.companyId, { title: "Keyed", idempotencyKey: "svc-key" });
    const titled = await f.svc.create(f.companyId, { title: "Titled" });
    const child = (await f.svc.createChild(parent.id, { title: "Keyed child", idempotencyKey: "svc-child" })).issue;

    await expect(f.svc.create(f.companyId, { title: "Keyed", idempotencyKey: "svc-key" }))
      .rejects.toMatchObject({ status: 409 });
    await expect(f.svc.createChild(parent.id, { title: "Keyed child", idempotencyKey: "svc-child" }))
      .rejects.toMatchObject({ status: 409 });
    expect((await f.svc.create(f.companyId, { title: "Titled", allowDuplicate: false })).id).not.toBe(titled.id);
    expect((await f.svc.createChild(parent.id, { title: "Keyed child", allowDuplicate: false })).issue.id)
      .not.toBe(child.id);

    // Server-derived identities opt in explicitly.
    expect((await f.svc.create(f.companyId, { title: "x", idempotencyKey: "svc-key", reuseAccess: "internal" })).id)
      .toBe(keyed.id);
    expect((await f.svc.createChild(parent.id, { title: "x", idempotencyKey: "svc-child", reuseAccess: "internal" }))
      .issue.id).toBe(child.id);
  });

  it("answers a child key the same way for every parent when the task is not readable", async () => {
    const f = await fixture();
    const parent = await f.svc.create(f.companyId, { title: "Parent", createdByUserId: f.owner });
    const otherParent = await f.svc.create(f.companyId, { title: "Other parent", createdByUserId: f.owner });
    await f.svc.createChild(parent.id, { title: "Keyed child", idempotencyKey: "svc-child-2" });

    await expect(f.svc.createChild(otherParent.id, {
      title: "x", idempotencyKey: "svc-child-2", reuseAccess: async () => false,
    })).rejects.toMatchObject({ status: 409, message: "Idempotency key is already in use" });
  });

  it("does not hand back a conversation without a reuse access argument", async () => {
    const f = await fixture();
    const input = {
      title: "Chat", assigneeAgentId: f.insider.id, conversationAgentId: f.insider.id,
      conversationUserId: f.owner, conversationState: "waiting" as const, status: "in_review",
      createdByUserId: f.owner,
    };
    const first = await f.svc.create(f.companyId, input);

    await expect(f.svc.create(f.companyId, input)).rejects.toMatchObject({ status: 409 });
    expect((await f.svc.create(f.companyId, { ...input, reuseAccess: "internal" })).id).toBe(first.id);
  });

  it.each(["agent", "board member"])("does not check out an unassigned unreadable task (%s)", async (kind) => {
    const f = await fixture();
    const hidden = await f.privateIssue();
    const actor = kind === "agent" ? await f.agentActor(f.unrelated.id) : f.boardActor(f.member);

    const res = await request(appFor(actor))
      .post(`/api/issues/${hidden.id}/checkout`)
      .send({ agentId: f.unrelated.id, expectedStatuses: ["todo"] });

    expect(res.status).toBe(404);
    expect(JSON.stringify(res.body)).not.toContain(CANARY);
    expect(await row(hidden.id)).toMatchObject({ status: "todo", assigneeAgentId: null, checkoutRunId: null });
  });

  it.each(["agent", "board member"])("does not take an unreadable task from a user (%s)", async (kind) => {
    const f = await fixture();
    const hidden = await f.privateIssue({ assigneeUserId: f.owner });
    const actor = kind === "agent" ? await f.agentActor(f.unrelated.id) : f.boardActor(f.member);

    const res = await request(appFor(actor))
      .post(`/api/issues/${hidden.id}/checkout`)
      .send({ agentId: f.unrelated.id, expectedStatuses: ["todo"] });

    expect(res.status).toBe(404);
    expect(await row(hidden.id)).toMatchObject({ status: "todo", assigneeAgentId: null, assigneeUserId: f.owner });
  });

  it("lets the assignee agent check out its own private task", async () => {
    const f = await fixture();
    const own = await f.privateIssue({ assigneeAgentId: f.insider.id });

    const res = await request(appFor(await f.agentActor(f.insider.id)))
      .post(`/api/issues/${own.id}/checkout`)
      .send({ agentId: f.insider.id, expectedStatuses: ["todo"] });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: own.id, status: "in_progress" });
  });

  it("does not create a child under an unreadable parent", async () => {
    const f = await fixture();
    const hidden = await f.privateIssue();

    const res = await request(appFor(await f.agentActor(f.unrelated.id)))
      .post(`/api/issues/${hidden.id}/children`)
      .send({ title: "New child" });

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "Parent issue not found" });
    expect(await db.select().from(issues).where(eq(issues.parentId, hidden.id))).toHaveLength(0);
  });

  async function bridgeKey(f: Awaited<ReturnType<typeof fixture>>, parentIssueIds: string[], keyId: string) {
    return appFor({
      ...(await f.agentActor(f.unrelated.id)),
      source: "agent_key",
      keyId,
      keyScope: { kind: "task_bridge", parentIssueIds },
    } as Express.Request["actor"]);
  }

  it("does not let a task-bridge key create under an unreadable parent inside its boundary", async () => {
    const f = await fixture();
    const foreign = await f.privateIssue();
    const app = await bridgeKey(f, [foreign.id], randomUUID());

    const res = await request(app).post(`/api/issues/${foreign.id}/children`).send({ title: "New child" });

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "Parent issue not found" });
    expect(await db.select().from(issues).where(eq(issues.parentId, foreign.id))).toHaveLength(0);
  });

  it("lets a task-bridge key create under a parent that it created or is assigned to", async () => {
    const f = await fixture();
    const keyId = randomUUID();
    const created = await f.privateIssue({
      title: "Bridge-created parent", createdByUserId: null, createdByAgentId: f.unrelated.id,
      originKind: "task_bridge", originId: keyId, trustExplicitResponsibleUserId: true,
    });
    const assigned = await f.privateIssue({ title: "Bridge-assigned parent", assigneeAgentId: f.unrelated.id });
    const app = await bridgeKey(f, [created.id, assigned.id], keyId);

    for (const parent of [created, assigned]) {
      const res = await request(app).post(`/api/issues/${parent.id}/children`).send({ title: "New child" });

      expect(res.status).toBe(201);
      expect(res.body.parentId).toBe(parent.id);
    }
  });

  async function seedDecomposition(companyId: string, sourceIssueId: string, childIssueIds: string[]) {
    const [document] = await db.insert(documents).values({ companyId, latestBody: "plan" }).returning();
    const [revision] = await db.insert(documentRevisions).values({
      companyId, documentId: document!.id, revisionNumber: 1, body: "plan",
    }).returning();
    await db.insert(issuePlanDecompositions).values({
      companyId,
      sourceIssueId,
      acceptedPlanRevisionId: revision!.id,
      status: "completed",
      requestFingerprint: "fingerprint",
      requestedChildCount: childIssueIds.length,
      childIssueIds,
    });
    return revision!.id;
  }

  it("does not list decompositions of an unreadable source", async () => {
    const f = await fixture();
    const source = await f.privateIssue();
    const child = await f.privateIssue({ parentId: source.id, title: "Private child" });
    await seedDecomposition(f.companyId, source.id, [child.id]);

    const res = await request(appFor(await f.agentActor(f.unrelated.id)))
      .get(`/api/issues/${source.id}/accepted-plan-decompositions`);

    expect(res.status).toBe(404);
    expect(JSON.stringify(res.body)).not.toContain("Private child");
  });

  it("lists only readable children of a readable source", async () => {
    const f = await fixture();
    const source = await f.svc.create(f.companyId, { title: "Open source", createdByUserId: f.owner });
    const open = await f.svc.create(f.companyId, { title: "Open child", parentId: source.id, createdByUserId: f.owner });
    const hidden = await f.privateIssue({ parentId: source.id, title: "Private child" });
    await seedDecomposition(f.companyId, source.id, [open.id, hidden.id]);

    const res = await request(appFor(await f.agentActor(f.unrelated.id)))
      .get(`/api/issues/${source.id}/accepted-plan-decompositions`);

    expect(res.status).toBe(200);
    expect(res.body[0].childIssues.map((child: { id: string }) => child.id)).toEqual([open.id]);
    expect(JSON.stringify(res.body)).not.toContain("Private child");
  });

  it("returns a reused task to a grant holder, hides unreadable blockers and logs the reuse", async () => {
    const f = await fixture();
    const blocker = await f.privateIssue({ title: "Blocker with a secret name" });
    const shared = await f.privateIssue({
      title: "Shared work", status: "blocked", blockedByIssueIds: [blocker.id],
      idempotencyKey: "shared-1", reuseAccess: "internal",
    });
    await f.grant(shared.id, f.insider.id);
    const app = appFor(await f.agentActor(f.insider.id));

    const byTitle = await request(app)
      .post(`/api/companies/${f.companyId}/issues`)
      .send({ title: "Shared work", parentId: null });
    const byKey = await request(app)
      .post(`/api/companies/${f.companyId}/issues`)
      .send({ title: "Anything", parentId: null, idempotencyKey: "shared-1" });

    for (const res of [byTitle, byKey]) {
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ id: shared.id, deduplicated: true });
      expect(res.body.blockedBy).toEqual([{ id: blocker.id, identifier: blocker.identifier, locked: true }]);
      expect(JSON.stringify(res.body)).not.toContain("secret name");
    }
    const logged = await reuseActivity(shared.id);
    expect(logged.map((entry) => (entry.details as { reason: string }).reason).sort())
      .toEqual(["idempotency_key", "recent_open_title"]);
    expect(logged.every((entry) => entry.agentId === f.insider.id && entry.actorType === "agent")).toBe(true);
  });

  it("skips an unreadable title match and reuses the next readable one", async () => {
    const f = await fixture();
    const hidden = await f.privateIssue();
    const open = await f.svc.create(f.companyId, { title: "Quarterly review", createdByUserId: f.owner });

    const res = await request(appFor(await f.agentActor(f.unrelated.id)))
      .post(`/api/companies/${f.companyId}/issues`)
      .send({ title: "Quarterly review", parentId: null });

    expect(res.status).toBe(200);
    expect(res.body.id).toBe(open.id);
    expect(res.body.id).not.toBe(hidden.id);
  });

  it("finds a readable title match behind many unreadable ones", async () => {
    const f = await fixture();
    for (let index = 0; index < 45; index += 1) await f.privateIssue();
    const open = await f.svc.create(f.companyId, { title: "Quarterly review", createdByUserId: f.owner });

    const res = await request(appFor(await f.agentActor(f.unrelated.id)))
      .post(`/api/companies/${f.companyId}/issues`)
      .send({ title: "Quarterly review", parentId: null });

    expect(res.status).toBe(200);
    expect(res.body.id).toBe(open.id);
    expect(JSON.stringify(res.body)).not.toContain(CANARY);
  });

  it("refuses reuse fields from a plugin and creates a new task on a title match", async () => {
    const f = await fixture();
    const hidden = await f.privateIssue({ idempotencyKey: "plugin-1", reuseAccess: "internal" });
    const [plugin] = await db.insert(plugins).values({
      pluginKey: `test.reuse-${randomUUID()}`, packageName: "@paperclipai/plugin-test", version: "0.1.0",
      manifestJson: { id: "test.reuse" } as any, status: "ready",
    }).returning();
    const services = buildHostServices(db, plugin!.id, plugin!.pluginKey, {
      forPlugin: () => ({ emit: vi.fn(), subscribe: vi.fn(), clear: vi.fn() }),
    } as any);

    await expect(services.issues.create({
      companyId: f.companyId, title: "Quarterly review",
      idempotencyKey: "plugin-1", reuseAccess: "internal",
    } as any)).rejects.toThrow("does not accept these fields: idempotencyKey, reuseAccess");

    const created = await services.issues.create({ companyId: f.companyId, title: "Quarterly review" });
    expect(created.id).not.toBe(hidden.id);
    expect(JSON.stringify(created)).not.toContain(CANARY);
    expect((await row(hidden.id)).description).toBe(CANARY);
    services.dispose();
  });
});
