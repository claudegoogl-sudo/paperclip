import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  authUsers,
  companyMemberships,
  activityLog,
  agentWakeupRequests,
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issueComments,
  issueRelations,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { issueService } from "../services/issues.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres stale execution lock route tests on this host: ${
      embeddedPostgresSupport.reason ?? "unsupported environment"
    }`,
  );
}

describeEmbeddedPostgres("stale issue execution lock routes", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-stale-execution-lock-routes-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(issueComments);
    await db.delete(issueRelations);
    await db.delete(activityLog);
    await db.delete(issues);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(agents);
    await db.delete(companyMemberships);
    await db.delete(companies);
    await db.delete(authUsers);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  function createApp(actor: Express.Request["actor"]) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = actor;
      next();
    });
    app.use("/api", issueRoutes(db, {} as any));
    app.use(errorHandler);
    return app;
  }

  async function seedCompanyAgentAndRuns() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const failedRunId = randomUUID();
    const currentRunId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(authUsers).values({ id: "board-user", name: "Board", email: "board@example.test", createdAt: new Date(), updatedAt: new Date() }).onConflictDoNothing();
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "board-user", status: "active", membershipRole: "admin" });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(heartbeatRuns).values([
      {
        id: failedRunId,
        companyId,
        agentId,
        status: "failed",
        invocationSource: "manual",
        finishedAt: new Date(),
      },
      {
        id: currentRunId,
        companyId,
        agentId,
        status: "running",
        invocationSource: "manual",
        startedAt: new Date(),
      },
    ]);

    return { companyId, agentId, failedRunId, currentRunId };
  }

  function agentActor(companyId: string, agentId: string, runId: string): Express.Request["actor"] {
    return {
      type: "agent",
      agentId,
      companyId,
      runId,
      source: "agent_jwt",
    };
  }

  function boardActor(companyId: string): Express.Request["actor"] {
    return {
      type: "board",
      userId: "board-user",
      companyIds: [companyId],
      memberships: [{ companyId, membershipRole: "admin", status: "active" }],
      isInstanceAdmin: false,
      source: "session",
    };
  }

  async function seedScheduledRetryHolder(opts: {
    companyId: string;
    agentId: string;
    holderAgentId?: string;
    holderStatus?: string;
    holderStartedAt?: Date | null;
  }) {
    const holderRunId = randomUUID();
    const wakeupRequestId = randomUUID();
    await db.insert(agentWakeupRequests).values({
      id: wakeupRequestId,
      companyId: opts.companyId,
      agentId: opts.holderAgentId ?? opts.agentId,
      source: "heartbeat",
      status: "queued",
      runId: holderRunId,
    });
    await db.insert(heartbeatRuns).values({
      id: holderRunId,
      companyId: opts.companyId,
      agentId: opts.holderAgentId ?? opts.agentId,
      status: opts.holderStatus ?? "scheduled_retry",
      invocationSource: "automation",
      wakeupRequestId,
      startedAt: opts.holderStartedAt ?? null,
    });
    return { holderRunId, wakeupRequestId };
  }

  it("allows an assigned agent PATCH to recover a terminal stale executionRunId", async () => {
    const { companyId, agentId, failedRunId, currentRunId } = await seedCompanyAgentAndRuns();
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Stale execution lock",
      status: "in_progress",
      priority: "high",
      assigneeAgentId: agentId,
      checkoutRunId: null,
      executionRunId: failedRunId,
      executionAgentNameKey: "codexcoder",
      executionLockedAt: new Date(),
    });
    await db.update(heartbeatRuns)
      .set({ contextSnapshot: { issueId } })
      .where(eq(heartbeatRuns.id, currentRunId));

    const res = await request(createApp(agentActor(companyId, agentId, currentRunId)))
      .patch(`/api/issues/${issueId}`)
      .send({ title: "Recovered execution lock" });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.title).toBe("Recovered execution lock");

    const row = await db
      .select({
        title: issues.title,
        checkoutRunId: issues.checkoutRunId,
        executionRunId: issues.executionRunId,
      })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(row).toEqual({
      title: "Recovered execution lock",
      checkoutRunId: currentRunId,
      executionRunId: currentRunId,
    });
  });

  it.each([
    { status: "done" as const, title: "Done release preserves owner", completedAt: new Date(), retainAssignee: true },
    { status: "cancelled" as const, title: "Cancelled release preserves owner", cancelledAt: new Date(), retainAssignee: true },
    { status: "in_review" as const, title: "In review release preserves status" },
    { status: "blocked" as const, title: "Blocked release preserves status" },
    { status: "backlog" as const, title: "Backlog release relinquishes ownership" },
    { status: "todo" as const, title: "Todo release relinquishes ownership" },
    { status: "in_progress" as const, title: "Active release requeues work", expectedStatus: "todo" },
  ])(
    "$title and clears execution locks",
    async ({ status, title, completedAt, cancelledAt, retainAssignee, expectedStatus = status }) => {
      const { companyId, agentId, currentRunId } = await seedCompanyAgentAndRuns();
      const issueId = randomUUID();
      await db.insert(issues).values({
        id: issueId,
        companyId,
        title,
        status,
        priority: "medium",
        assigneeAgentId: agentId,
        checkoutRunId: currentRunId,
        executionRunId: currentRunId,
        executionAgentNameKey: "codexcoder",
        executionLockedAt: new Date(),
        ...(completedAt ? { completedAt } : {}),
        ...(cancelledAt ? { cancelledAt } : {}),
      });

      const res = await request(createApp(agentActor(companyId, agentId, currentRunId)))
        .post(`/api/issues/${issueId}/release`)
        .send();

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const expectedAssignee = retainAssignee ? agentId : null;
      expect(res.body).toMatchObject({ status: expectedStatus, assigneeAgentId: expectedAssignee });

      const row = await db
        .select({
          status: issues.status,
          assigneeAgentId: issues.assigneeAgentId,
          checkoutRunId: issues.checkoutRunId,
          executionRunId: issues.executionRunId,
          executionAgentNameKey: issues.executionAgentNameKey,
          executionLockedAt: issues.executionLockedAt,
          completedAt: issues.completedAt,
          cancelledAt: issues.cancelledAt,
        })
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0]);
      expect(row).toEqual({
        status: expectedStatus,
        assigneeAgentId: expectedAssignee,
        checkoutRunId: null,
        executionRunId: null,
        executionAgentNameKey: null,
        executionLockedAt: null,
        completedAt: completedAt ?? null,
        cancelledAt: cancelledAt ?? null,
      });

      const events = await db.select().from(activityLog).where(eq(activityLog.entityId, issueId));
      expect(events).toContainEqual(expect.objectContaining({
        action: "issue.released", companyId, agentId, runId: currentRunId,
      }));

      if (retainAssignee) {
        // Repeated cleanup, including by the board, must not erase attribution.
        const retried = await request(createApp(boardActor(companyId)))
          .post(`/api/issues/${issueId}/release`)
          .send();
        expect(retried.status, JSON.stringify(retried.body)).toBe(200);
        expect(retried.body).toMatchObject({ status, assigneeAgentId: agentId, checkoutRunId: null, executionRunId: null });
        const [saved] = await db.select().from(issues).where(eq(issues.id, issueId));
        expect(saved).toMatchObject(row);
      }
    },
  );

  it("allows the rightful assignee to release after the owning run failed", async () => {
    const { companyId, agentId, failedRunId, currentRunId } = await seedCompanyAgentAndRuns();
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Failed run release",
      status: "in_progress",
      priority: "high",
      assigneeAgentId: agentId,
      checkoutRunId: failedRunId,
      executionRunId: failedRunId,
      executionAgentNameKey: "codexcoder",
      executionLockedAt: new Date(),
    });

    const res = await request(createApp(agentActor(companyId, agentId, currentRunId)))
      .post(`/api/issues/${issueId}/release`)
      .send();

    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const row = await db
      .select({
        status: issues.status,
        assigneeAgentId: issues.assigneeAgentId,
        checkoutRunId: issues.checkoutRunId,
        executionRunId: issues.executionRunId,
        executionLockedAt: issues.executionLockedAt,
      })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(row).toEqual({
      status: "todo",
      assigneeAgentId: null,
      checkoutRunId: null,
      executionRunId: null,
      executionLockedAt: null,
    });
  });

  it("lets the current assignee recover a timed_out stale checkout owner during PATCH", async () => {
    const { companyId, agentId, currentRunId } = await seedCompanyAgentAndRuns();
    const timedOutRunId = randomUUID();
    const issueId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: timedOutRunId,
      companyId,
      agentId,
      status: "timed_out",
      invocationSource: "manual",
      finishedAt: new Date(),
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Stale checkout lock",
      status: "in_progress",
      priority: "high",
      assigneeAgentId: agentId,
      checkoutRunId: timedOutRunId,
      executionRunId: timedOutRunId,
      executionAgentNameKey: "codexcoder",
      executionLockedAt: new Date(),
    });
    await db.update(heartbeatRuns)
      .set({ contextSnapshot: { issueId } })
      .where(eq(heartbeatRuns.id, currentRunId));

    const res = await request(createApp(agentActor(companyId, agentId, currentRunId)))
      .patch(`/api/issues/${issueId}`)
      .send({ title: "Recovered stale checkout lock" });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const row = await db
      .select({
        checkoutRunId: issues.checkoutRunId,
        executionRunId: issues.executionRunId,
      })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(row).toEqual({
      checkoutRunId: currentRunId,
      executionRunId: currentRunId,
    });
  });

  it("still returns 409 when a different live checkout owner is active", async () => {
    const { companyId, agentId, failedRunId } = await seedCompanyAgentAndRuns();
    const liveOwnerRunId = randomUUID();
    const issueId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: liveOwnerRunId,
      companyId,
      agentId,
      status: "running",
      invocationSource: "manual",
      startedAt: new Date(),
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Live checkout lock",
      status: "in_progress",
      priority: "high",
      assigneeAgentId: agentId,
      checkoutRunId: liveOwnerRunId,
      executionRunId: liveOwnerRunId,
      executionAgentNameKey: "codexcoder",
      executionLockedAt: new Date(),
    });

    const res = await request(createApp(agentActor(companyId, agentId, failedRunId)))
      .patch(`/api/issues/${issueId}`)
      .send({ title: "Should fail" });

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body?.error).toBe("Issue run ownership conflict");
  });

  // a bounded transient retry hands executionRunId to a
  // not-yet-started scheduled_retry run reserved for the same agent
  // (heartbeat.ts's scheduleTransientHeartbeatRetry). That reservation must
  // yield to the same agent's own live run instead of wedging it out with a
  // 409 for the whole backoff window.
  describe("yieldable scheduled_retry execution lock", () => {
    it("yields to the same agent's live run on PATCH and cancels the superseded retry", async () => {
      const { companyId, agentId, currentRunId } = await seedCompanyAgentAndRuns();
      const { holderRunId, wakeupRequestId } = await seedScheduledRetryHolder({ companyId, agentId });
      const issueId = randomUUID();
      await db.insert(issues).values({
        id: issueId,
        companyId,
        title: "Yieldable scheduled_retry lock",
        status: "in_progress",
        priority: "high",
        assigneeAgentId: agentId,
        checkoutRunId: null,
        executionRunId: holderRunId,
        executionAgentNameKey: "codexcoder",
        executionLockedAt: new Date(),
      });

      const res = await request(createApp(agentActor(companyId, agentId, currentRunId)))
        .patch(`/api/issues/${issueId}`)
        .send({ title: "Recovered from scheduled_retry hold" });

      expect(res.status, JSON.stringify(res.body)).toBe(200);

      const row = await db
        .select({
          checkoutRunId: issues.checkoutRunId,
          executionRunId: issues.executionRunId,
        })
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0]);
      expect(row).toEqual({ checkoutRunId: currentRunId, executionRunId: currentRunId });

      const holderRun = await db
        .select({ status: heartbeatRuns.status })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, holderRunId))
        .then((rows) => rows[0]);
      expect(holderRun?.status).toBe("cancelled");

      const wakeupRequest = await db
        .select({ status: agentWakeupRequests.status })
        .from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.id, wakeupRequestId))
        .then((rows) => rows[0]);
      expect(wakeupRequest?.status).toBe("cancelled");
    });

    it("yields to the same agent's live run on release and cancels the superseded retry", async () => {
      const { companyId, agentId, currentRunId } = await seedCompanyAgentAndRuns();
      const { holderRunId } = await seedScheduledRetryHolder({ companyId, agentId });
      const issueId = randomUUID();
      await db.insert(issues).values({
        id: issueId,
        companyId,
        title: "Yieldable scheduled_retry lock (release)",
        status: "in_progress",
        priority: "high",
        assigneeAgentId: agentId,
        checkoutRunId: null,
        executionRunId: holderRunId,
        executionAgentNameKey: "codexcoder",
        executionLockedAt: new Date(),
      });

      const res = await request(createApp(agentActor(companyId, agentId, currentRunId)))
        .post(`/api/issues/${issueId}/release`)
        .send();

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const row = await db
        .select({ checkoutRunId: issues.checkoutRunId, executionRunId: issues.executionRunId })
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0]);
      expect(row).toEqual({ checkoutRunId: null, executionRunId: null });
      const holderRun = await db
        .select({ status: heartbeatRuns.status })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, holderRunId))
        .then((rows) => rows[0]);
      expect(holderRun?.status).toBe("cancelled");
    });

    it("does not yield when the issue was reassigned away from the actor", async () => {
      const { companyId, agentId, currentRunId } = await seedCompanyAgentAndRuns();
      const otherAgentId = randomUUID();
      await db.insert(agents).values({
        id: otherAgentId,
        companyId,
        name: "OtherAgent",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      });
      const { holderRunId } = await seedScheduledRetryHolder({ companyId, agentId });
      const issueId = randomUUID();
      await db.insert(issues).values({
        id: issueId,
        companyId,
        title: "Reassigned-away scheduled_retry lock",
        status: "in_progress",
        priority: "high",
        assigneeAgentId: otherAgentId,
        checkoutRunId: null,
        executionRunId: holderRunId,
        executionAgentNameKey: "codexcoder",
        executionLockedAt: new Date(),
      });

      const app = createApp(agentActor(companyId, agentId, currentRunId));
      const patchRes = await request(app).patch(`/api/issues/${issueId}`).send({ title: "Should fail" });
      expect(patchRes.status, JSON.stringify(patchRes.body)).toBe(409);
      const checkoutRes = await request(app)
        .post(`/api/issues/${issueId}/checkout`)
        .send({ agentId, expectedStatuses: ["in_progress"] });
      expect(checkoutRes.status, JSON.stringify(checkoutRes.body)).toBe(409);

      const row = await db
        .select({ assigneeAgentId: issues.assigneeAgentId, executionRunId: issues.executionRunId })
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0]);
      expect(row).toEqual({ assigneeAgentId: otherAgentId, executionRunId: holderRunId });
      const holderRun = await db
        .select({ status: heartbeatRuns.status })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, holderRunId))
        .then((rows) => rows[0]);
      expect(holderRun?.status).toBe("scheduled_retry");
    });

    it("still returns 409 when a different agent holds the scheduled_retry lock", async () => {
      const { companyId, agentId, currentRunId } = await seedCompanyAgentAndRuns();
      const otherAgentId = randomUUID();
      await db.insert(agents).values({
        id: otherAgentId,
        companyId,
        name: "OtherAgent",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      });
      const { holderRunId } = await seedScheduledRetryHolder({
        companyId,
        agentId,
        holderAgentId: otherAgentId,
      });
      const issueId = randomUUID();
      await db.insert(issues).values({
        id: issueId,
        companyId,
        title: "Cross-agent scheduled_retry lock",
        status: "in_progress",
        priority: "high",
        assigneeAgentId: agentId,
        checkoutRunId: null,
        executionRunId: holderRunId,
        executionAgentNameKey: "otheragent",
        executionLockedAt: new Date(),
      });

      const res = await request(createApp(agentActor(companyId, agentId, currentRunId)))
        .patch(`/api/issues/${issueId}`)
        .send({ title: "Should fail" });

      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body?.error).toBe("Issue run ownership conflict");

      const holderRun = await db
        .select({ status: heartbeatRuns.status })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, holderRunId))
        .then((rows) => rows[0]);
      expect(holderRun?.status).toBe("scheduled_retry");
    });

    it("still returns 409 when the scheduled_retry holder has already started", async () => {
      const { companyId, agentId, currentRunId } = await seedCompanyAgentAndRuns();
      const { holderRunId } = await seedScheduledRetryHolder({
        companyId,
        agentId,
        holderStartedAt: new Date(),
      });
      const issueId = randomUUID();
      await db.insert(issues).values({
        id: issueId,
        companyId,
        title: "Started scheduled_retry lock",
        status: "in_progress",
        priority: "high",
        assigneeAgentId: agentId,
        checkoutRunId: null,
        executionRunId: holderRunId,
        executionAgentNameKey: "codexcoder",
        executionLockedAt: new Date(),
      });

      const res = await request(createApp(agentActor(companyId, agentId, currentRunId)))
        .patch(`/api/issues/${issueId}`)
        .send({ title: "Should fail" });

      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body?.error).toBe("Issue run ownership conflict");
    });

    it("still returns 409 when the holder run is running rather than scheduled_retry", async () => {
      const { companyId, agentId, currentRunId } = await seedCompanyAgentAndRuns();
      const { holderRunId } = await seedScheduledRetryHolder({
        companyId,
        agentId,
        holderStatus: "running",
      });
      const issueId = randomUUID();
      await db.insert(issues).values({
        id: issueId,
        companyId,
        title: "Running holder, unowned checkout",
        status: "in_progress",
        priority: "high",
        assigneeAgentId: agentId,
        checkoutRunId: null,
        executionRunId: holderRunId,
        executionAgentNameKey: "codexcoder",
        executionLockedAt: new Date(),
      });

      const res = await request(createApp(agentActor(companyId, agentId, currentRunId)))
        .patch(`/api/issues/${issueId}`)
        .send({ title: "Should fail" });

      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body?.error).toBe("Issue run ownership conflict");
    });

    it("still returns 409 when the actor's own run is terminal", async () => {
      const { companyId, agentId, failedRunId } = await seedCompanyAgentAndRuns();
      const { holderRunId } = await seedScheduledRetryHolder({ companyId, agentId });
      const issueId = randomUUID();
      await db.insert(issues).values({
        id: issueId,
        companyId,
        title: "Terminal actor run",
        status: "in_progress",
        priority: "high",
        assigneeAgentId: agentId,
        checkoutRunId: null,
        executionRunId: holderRunId,
        executionAgentNameKey: "codexcoder",
        executionLockedAt: new Date(),
      });

      const res = await request(createApp(agentActor(companyId, agentId, failedRunId)))
        .patch(`/api/issues/${issueId}`)
        .send({ title: "Should fail" });

      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body?.error).toBe("Issue run ownership conflict");

      const holderRun = await db
        .select({ status: heartbeatRuns.status })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, holderRunId))
        .then((rows) => rows[0]);
      expect(holderRun?.status).toBe("scheduled_retry");
    });
  });

  // PATCH/release route through assertCheckoutOwner (fixed by the
  // same-agent yield), but POST /issues/:id/checkout calls svc.checkout, a separate
  // code path with its own unowned-checkout adoption branch that did not
  // reuse isYieldableExecutionLockHolder. Same predicate, same transactional
  // adoption helper (adoptUnownedCheckoutRun) — just wired into the other
  // entry point too.
  describe("yieldable scheduled_retry execution lock via checkout", () => {
    const expectedStatuses = ["todo", "backlog", "blocked", "in_review"];

    it("yields to the same agent's live run on checkout and cancels the superseded retry", async () => {
      const { companyId, agentId, currentRunId } = await seedCompanyAgentAndRuns();
      const { holderRunId, wakeupRequestId } = await seedScheduledRetryHolder({ companyId, agentId });
      const issueId = randomUUID();
      await db.insert(issues).values({
        id: issueId,
        companyId,
        title: "Yieldable scheduled_retry lock via checkout",
        status: "in_progress",
        priority: "high",
        assigneeAgentId: agentId,
        checkoutRunId: null,
        executionRunId: holderRunId,
        executionAgentNameKey: "codexcoder",
        executionLockedAt: new Date(),
      });

      const res = await request(createApp(agentActor(companyId, agentId, currentRunId)))
        .post(`/api/issues/${issueId}/checkout`)
        .send({ agentId, expectedStatuses });

      expect(res.status, JSON.stringify(res.body)).toBe(200);

      const row = await db
        .select({
          status: issues.status,
          checkoutRunId: issues.checkoutRunId,
          executionRunId: issues.executionRunId,
        })
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0]);
      expect(row).toEqual({
        status: "in_progress",
        checkoutRunId: currentRunId,
        executionRunId: currentRunId,
      });

      const holderRun = await db
        .select({ status: heartbeatRuns.status })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, holderRunId))
        .then((rows) => rows[0]);
      expect(holderRun?.status).toBe("cancelled");

      const wakeupRequest = await db
        .select({ status: agentWakeupRequests.status })
        .from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.id, wakeupRequestId))
        .then((rows) => rows[0]);
      expect(wakeupRequest?.status).toBe("cancelled");
    });

    it("still returns 409 Issue checkout conflict when a different agent holds the scheduled_retry lock", async () => {
      const { companyId, agentId, currentRunId } = await seedCompanyAgentAndRuns();
      const otherAgentId = randomUUID();
      await db.insert(agents).values({
        id: otherAgentId,
        companyId,
        name: "OtherAgent",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      });
      const { holderRunId } = await seedScheduledRetryHolder({
        companyId,
        agentId,
        holderAgentId: otherAgentId,
      });
      const issueId = randomUUID();
      await db.insert(issues).values({
        id: issueId,
        companyId,
        title: "Cross-agent scheduled_retry lock via checkout",
        status: "in_progress",
        priority: "high",
        assigneeAgentId: agentId,
        checkoutRunId: null,
        executionRunId: holderRunId,
        executionAgentNameKey: "otheragent",
        executionLockedAt: new Date(),
      });

      const res = await request(createApp(agentActor(companyId, agentId, currentRunId)))
        .post(`/api/issues/${issueId}/checkout`)
        .send({ agentId, expectedStatuses });

      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body?.error).toBe("Issue checkout conflict");

      const holderRun = await db
        .select({ status: heartbeatRuns.status })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, holderRunId))
        .then((rows) => rows[0]);
      expect(holderRun?.status).toBe("scheduled_retry");
    });

    it("still returns 409 Issue checkout conflict when the scheduled_retry holder has already started", async () => {
      const { companyId, agentId, currentRunId } = await seedCompanyAgentAndRuns();
      const { holderRunId } = await seedScheduledRetryHolder({
        companyId,
        agentId,
        holderStartedAt: new Date(),
      });
      const issueId = randomUUID();
      await db.insert(issues).values({
        id: issueId,
        companyId,
        title: "Started scheduled_retry lock via checkout",
        status: "in_progress",
        priority: "high",
        assigneeAgentId: agentId,
        checkoutRunId: null,
        executionRunId: holderRunId,
        executionAgentNameKey: "codexcoder",
        executionLockedAt: new Date(),
      });

      const res = await request(createApp(agentActor(companyId, agentId, currentRunId)))
        .post(`/api/issues/${issueId}/checkout`)
        .send({ agentId, expectedStatuses });

      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body?.error).toBe("Issue checkout conflict");
    });

    it("still returns 409 Issue checkout conflict when the holder run is running rather than scheduled_retry", async () => {
      const { companyId, agentId, currentRunId } = await seedCompanyAgentAndRuns();
      const { holderRunId } = await seedScheduledRetryHolder({
        companyId,
        agentId,
        holderStatus: "running",
      });
      const issueId = randomUUID();
      await db.insert(issues).values({
        id: issueId,
        companyId,
        title: "Running holder via checkout",
        status: "in_progress",
        priority: "high",
        assigneeAgentId: agentId,
        checkoutRunId: null,
        executionRunId: holderRunId,
        executionAgentNameKey: "codexcoder",
        executionLockedAt: new Date(),
      });

      const res = await request(createApp(agentActor(companyId, agentId, currentRunId)))
        .post(`/api/issues/${issueId}/checkout`)
        .send({ agentId, expectedStatuses });

      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body?.error).toBe("Issue checkout conflict");
    });

    it("leaves consistent state so a same-run PATCH still succeeds after a checkout-path yield", async () => {
      const { companyId, agentId, currentRunId } = await seedCompanyAgentAndRuns();
      const { holderRunId } = await seedScheduledRetryHolder({ companyId, agentId });
      const issueId = randomUUID();
      await db.insert(issues).values({
        id: issueId,
        companyId,
        title: "Checkout yield then PATCH",
        status: "in_progress",
        priority: "high",
        assigneeAgentId: agentId,
        checkoutRunId: null,
        executionRunId: holderRunId,
        executionAgentNameKey: "codexcoder",
        executionLockedAt: new Date(),
      });

      const checkoutRes = await request(createApp(agentActor(companyId, agentId, currentRunId)))
        .post(`/api/issues/${issueId}/checkout`)
        .send({ agentId, expectedStatuses });
      expect(checkoutRes.status, JSON.stringify(checkoutRes.body)).toBe(200);

      const patchRes = await request(createApp(agentActor(companyId, agentId, currentRunId)))
        .patch(`/api/issues/${issueId}`)
        .send({ title: "Patched after checkout-path yield" });

      expect(patchRes.status, JSON.stringify(patchRes.body)).toBe(200);
      expect(patchRes.body.title).toBe("Patched after checkout-path yield");

      const row = await db
        .select({
          checkoutRunId: issues.checkoutRunId,
          executionRunId: issues.executionRunId,
        })
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0]);
      expect(row).toEqual({ checkoutRunId: currentRunId, executionRunId: currentRunId });
    });
  });

  it("preserves live checkout ownership on checkout conflicts without retry side effects", async () => {
    const { companyId, agentId, currentRunId } = await seedCompanyAgentAndRuns();
    const contenderRunId = randomUUID();
    const issueId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: contenderRunId,
      companyId,
      agentId,
      status: "running",
      invocationSource: "assignment",
      startedAt: new Date(),
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Live checkout race",
      status: "in_progress",
      priority: "high",
      assigneeAgentId: agentId,
      checkoutRunId: currentRunId,
      executionRunId: currentRunId,
      executionAgentNameKey: "codexcoder",
      executionLockedAt: new Date(),
    });

    const res = await request(createApp(agentActor(companyId, agentId, contenderRunId)))
      .post(`/api/issues/${issueId}/checkout`)
      .send({
        agentId,
        expectedStatuses: ["todo", "backlog", "blocked", "in_review"],
      });

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body).toMatchObject({
      error: "Issue checkout conflict",
    });

    const row = await db
      .select({
        status: issues.status,
        assigneeAgentId: issues.assigneeAgentId,
        checkoutRunId: issues.checkoutRunId,
        executionRunId: issues.executionRunId,
      })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(row).toEqual({
      status: "in_progress",
      assigneeAgentId: agentId,
      checkoutRunId: currentRunId,
      executionRunId: currentRunId,
    });

    const checkoutActivity = await db
      .select()
      .from(activityLog)
      .where(eq(activityLog.action, "issue.checked_out"));
    expect(checkoutActivity).toHaveLength(0);
  });

  it("restricts admin force-release to board users with company access and writes an audit event", async () => {
    const { companyId, agentId, failedRunId, currentRunId } = await seedCompanyAgentAndRuns();
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Admin force release",
      status: "in_progress",
      priority: "high",
      assigneeAgentId: agentId,
      checkoutRunId: currentRunId,
      executionRunId: failedRunId,
      executionAgentNameKey: "codexcoder",
      executionLockedAt: new Date(),
    });

    await request(createApp(agentActor(companyId, agentId, currentRunId)))
      .post(`/api/issues/${issueId}/admin/force-release`)
      .expect(403);
    await request(createApp({
      type: "board",
      userId: "outside-user",
      companyIds: [],
      memberships: [],
      isInstanceAdmin: false,
      source: "session",
    }))
      .post(`/api/issues/${issueId}/admin/force-release`)
      .expect(404);

    const res = await request(createApp(boardActor(companyId)))
      .post(`/api/issues/${issueId}/admin/force-release?clearAssignee=true`)
      .send();

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.issue).toMatchObject({
      id: issueId,
      assigneeAgentId: null,
      checkoutRunId: null,
      executionRunId: null,
      executionLockedAt: null,
    });
    expect(res.body.previous).toEqual({
      checkoutRunId: currentRunId,
      executionRunId: failedRunId,
    });

    const audit = await db
      .select({
        action: activityLog.action,
        actorType: activityLog.actorType,
        actorId: activityLog.actorId,
        details: activityLog.details,
      })
      .from(activityLog)
      .where(eq(activityLog.action, "issue.admin_force_release"))
      .then((rows) => rows[0]);
    expect(audit).toMatchObject({
      action: "issue.admin_force_release",
      actorType: "user",
      actorId: "board-user",
      details: {
        issueId,
        actorUserId: "board-user",
        prevCheckoutRunId: currentRunId,
        prevExecutionRunId: failedRunId,
        clearAssignee: true,
      },
    });
  });

  it("self-heals a stale checkoutRunId via clearCheckoutRunIfTerminal on checkout (Fix B path)", async () => {
    // Reproduces the recurrence pattern: prior owning run died, executionRunId
    // was cleared by releaseIssueExecutionAndPromote, but checkoutRunId stayed
    // pinned to the dead run. The new agent's POST /checkout would 409 forever
    // without the clearCheckoutRunIfTerminal helper in svc.checkout.
    const { companyId, failedRunId } = await seedCompanyAgentAndRuns();
    const issueId = randomUUID();
    const otherAgentId = randomUUID();
    await db.insert(agents).values({
      id: otherAgentId,
      companyId,
      name: "OtherAgent",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    // The new assignee checks out with its own run: a run of another agent
    // cannot hold the lock.
    const otherRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: otherRunId,
      companyId,
      agentId: otherAgentId,
      status: "running",
      invocationSource: "manual",
      startedAt: new Date(),
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Stale checkout lock after reassignment",
      // Status off in_progress + checkoutRunId still set — adoptStaleCheckoutRun
      // cannot recover from this; only clearCheckoutRunIfTerminal can.
      status: "todo",
      priority: "high",
      assigneeAgentId: otherAgentId,
      checkoutRunId: failedRunId,
      executionRunId: null,
      executionAgentNameKey: null,
      executionLockedAt: null,
    });

    const res = await request(createApp(agentActor(companyId, otherAgentId, otherRunId)))
      .post(`/api/issues/${issueId}/checkout`)
      .send({
        agentId: otherAgentId,
        expectedStatuses: ["todo", "backlog", "blocked", "in_review"],
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const row = await db
      .select({
        status: issues.status,
        assigneeAgentId: issues.assigneeAgentId,
        checkoutRunId: issues.checkoutRunId,
        executionRunId: issues.executionRunId,
      })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(row).toEqual({
      status: "in_progress",
      assigneeAgentId: otherAgentId,
      checkoutRunId: otherRunId,
      executionRunId: otherRunId,
    });
  });

  it("keeps a report's live run bound when its manager tries to move the running task to backlog", async () => {
    // A lead "pausing" work by editing statuses: before this guard the status
    // change released the execution lock and left the report's run running,
    // no longer bound to its task.
    const { companyId, agentId: reportAgentId, currentRunId: reportRunId } = await seedCompanyAgentAndRuns();
    const leadAgentId = randomUUID();
    const leadRunId = randomUUID();
    const issueId = randomUUID();
    await db.insert(agents).values({
      id: leadAgentId,
      companyId,
      name: "LaunchLead",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.update(agents).set({ reportsTo: leadAgentId }).where(eq(agents.id, reportAgentId));
    await db.insert(heartbeatRuns).values({
      id: leadRunId,
      companyId,
      agentId: leadAgentId,
      status: "running",
      invocationSource: "manual",
      startedAt: new Date(),
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Build the launch website",
      status: "in_progress",
      priority: "high",
      assigneeAgentId: reportAgentId,
      checkoutRunId: reportRunId,
      executionRunId: reportRunId,
      executionAgentNameKey: "codexcoder",
      executionLockedAt: new Date(),
    });
    await db.update(heartbeatRuns)
      .set({ contextSnapshot: { issueId } })
      .where(eq(heartbeatRuns.id, reportRunId));

    const res = await request(createApp(agentActor(companyId, leadAgentId, leadRunId)))
      .patch(`/api/issues/${issueId}`)
      .send({ status: "backlog" });

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.details).toMatchObject({ code: "issue_status_change_live_run", runId: reportRunId });
    expect(res.body.error).toContain("More task actions, then Pause subtree");

    const row = await db
      .select({
        status: issues.status,
        assigneeAgentId: issues.assigneeAgentId,
        checkoutRunId: issues.checkoutRunId,
        executionRunId: issues.executionRunId,
      })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(row).toEqual({
      status: "in_progress",
      assigneeAgentId: reportAgentId,
      checkoutRunId: reportRunId,
      executionRunId: reportRunId,
    });
    const run = await db.select({ status: heartbeatRuns.status }).from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, reportRunId)).then((rows) => rows[0]);
    expect(run?.status).toBe("running");
  });

  it("rejects a status change whose checked execution lock changed before the write", async () => {
    // The route checks the lock, then a checkout lands before the write. The
    // write must not release the newly acquired lock.
    const { companyId, agentId, currentRunId } = await seedCompanyAgentAndRuns();
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Checked out after the check",
      status: "in_progress",
      priority: "high",
      assigneeAgentId: agentId,
      checkoutRunId: currentRunId,
      executionRunId: currentRunId,
      executionAgentNameKey: "codexcoder",
      executionLockedAt: new Date(),
    });

    await expect(issueService(db).update(issueId, {
      status: "backlog",
      expectedExecutionLock: { executionRunId: null, checkoutRunId: null },
    })).rejects.toMatchObject({ status: 409, details: { code: "issue_execution_lock_changed" } });

    const row = await db
      .select({ status: issues.status, checkoutRunId: issues.checkoutRunId, executionRunId: issues.executionRunId })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]);
    expect(row).toEqual({ status: "in_progress", checkoutRunId: currentRunId, executionRunId: currentRunId });

    // A lock that was released after the check (the route's own confirmed Stop)
    // does not block the write.
    await db.update(issues).set({ checkoutRunId: null, executionRunId: null }).where(eq(issues.id, issueId));
    const updated = await issueService(db).update(issueId, {
      status: "backlog",
      expectedExecutionLock: { executionRunId: currentRunId, checkoutRunId: currentRunId },
    });
    expect(updated?.status).toBe("backlog");
  });
});
