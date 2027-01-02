import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { and, eq, sql } from "drizzle-orm";
import express from "express";
import request from "supertest";
import { WebSocketServer } from "ws";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  authUsers,
  boardApiKeys,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issueComments,
  issues,
} from "@paperclipai/db";
import { runningProcesses } from "../adapters/index.js";
import { registerActorContext } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { NO_REOPEN_WAKE_CANCEL_REASON } from "../modules/wake-queue/index.js";
import { issueRoutes } from "../routes/issues.js";
import { createBoardApiToken, hashBearerToken } from "../services/board-auth.js";
import { heartbeatService } from "../services/heartbeat.js";
import { checkUserCommentsWithoutWake } from "../services/recovery/ownership-invariant-report.js";
import { saveUndeliveredUserComments } from "../services/work-intent-outbox.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

// A comment from a board key locked to the `pa-job` profile never reopens a
// done or cancelled task. Every case posts through the real auth middleware and
// comment route, and the deferred cases go through the real release drain.

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping automation comment reopen tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

async function waitFor(condition: () => boolean | Promise<boolean>, timeoutMs = 60_000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("Timed out waiting for condition");
}

/** An OpenClaw gateway whose first turn stays open until the test releases it. */
async function createGateway() {
  const server = createServer();
  const wss = new WebSocketServer({ server });
  const turns: Array<Record<string, unknown>> = [];
  let release!: () => void;
  const firstTurn = new Promise<void>((resolve) => { release = resolve; });
  let waits = 0;

  wss.on("connection", (socket) => {
    const reply = (id: string, payload: Record<string, unknown>) =>
      socket.send(JSON.stringify({ type: "res", id, ok: true, payload }));
    socket.send(JSON.stringify({ type: "event", event: "connect.challenge", payload: { nonce: "nonce" } }));
    socket.on("message", async (raw) => {
      const frame = JSON.parse(String(raw)) as {
        type: string; id: string; method: string; params?: Record<string, unknown>;
      };
      if (frame.type !== "req") return;
      if (frame.method === "connect") {
        reply(frame.id, {
          type: "hello-ok",
          protocol: 3,
          server: { version: "test", connId: "conn" },
          features: { methods: ["connect", "agent", "agent.wait"], events: ["agent"] },
          snapshot: { version: 1, ts: Date.now() },
          policy: { maxPayload: 1_000_000, maxBufferedBytes: 1_000_000, tickIntervalMs: 30_000 },
        });
      } else if (frame.method === "agent") {
        turns.push(frame.params ?? {});
        reply(frame.id, { runId: frame.params?.idempotencyKey, status: "accepted", acceptedAt: Date.now() });
      } else if (frame.method === "agent.wait") {
        waits += 1;
        if (waits === 1) await firstTurn;
        reply(frame.id, { runId: frame.params?.runId, status: "ok", startedAt: 1, endedAt: 2 });
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No gateway address");
  return {
    url: `ws://127.0.0.1:${address.port}`,
    turns,
    release: () => release(),
    close: async () => {
      release();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

type ClosedStatus = "done" | "cancelled";

describeEmbeddedPostgres("comments from the pa-job automation key on finished tasks", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const gateways: Array<Awaited<ReturnType<typeof createGateway>>> = [];

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-automation-comment-");
    db = createDb(tempDb.connectionString);
  }, 120_000);

  afterEach(async () => {
    await Promise.all(gateways.splice(0).map((gateway) => gateway.close()));
    runningProcesses.clear();
  });

  afterAll(async () => {
    await heartbeatService(db).drainActiveRunExecutions();
    await db?.$client?.end?.({ timeout: 0 });
    await tempDb?.cleanup();
  });

  function app() {
    const testApp = express();
    testApp.use(express.json());
    registerActorContext(testApp, db, { deploymentMode: "authenticated" });
    testApp.use("/api", issueRoutes(db, {} as never, {}));
    testApp.use(errorHandler);
    return testApp;
  }

  async function seed(status: string = "todo") {
    const gateway = await createGateway();
    gateways.push(gateway);
    const companyId = randomUUID();
    const agentId = randomUUID();
    const otherAgentId = randomUUID();
    const issueId = randomUUID();
    const userId = `user-${companyId}`;
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({
      id: companyId, name: "Paperclip", issuePrefix,
      requireBoardApprovalForNewAgents: false, defaultResponsibleUserId: userId,
    });
    await db.insert(authUsers).values({
      id: userId, name: "Board user", email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date(),
    });
    await db.insert(companyMemberships).values({
      companyId, principalId: userId, principalType: "user", status: "active", membershipRole: "owner",
    });
    await db.insert(agents).values([agentId, otherAgentId].map((id, index) => ({
      id, companyId, name: index === 0 ? "Assignee" : "Other", role: "engineer", status: "idle",
      adapterType: "openclaw_gateway",
      adapterConfig: {
        url: gateway.url, headers: { "x-openclaw-token": "gateway-token" },
        payloadTemplate: { message: "wake now" }, waitTimeoutMs: 2_000,
      },
      runtimeConfig: {}, permissions: {},
    })));
    await db.insert(issues).values({
      id: issueId, companyId, title: "Report a job result", status, priority: "medium",
      responsibleUserId: userId, assigneeAgentId: agentId, issueNumber: 1, identifier: `${issuePrefix}-1`,
      completedAt: status === "done" ? new Date() : null,
      cancelledAt: status === "cancelled" ? new Date() : null,
    });

    const key = async (lockedProfile: string | null) => {
      const token = createBoardApiToken();
      await db.insert(boardApiKeys).values({
        userId, name: `key-${randomUUID()}`, keyHash: hashBearerToken(token), companyId, lockedProfile,
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      });
      return token;
    };
    return {
      gateway, companyId, agentId, otherAgentId, issueId, userId,
      jobKey: await key("pa-job"),
      upperJobKey: await key("PA-Job"),
      otherKey: await key("janitor"),
      userKey: await key(null),
    };
  }
  type Fixture = Awaited<ReturnType<typeof seed>>;

  async function postComment(f: Fixture, token: string, body: string, extra: Record<string, unknown> = {}) {
    const res = await request(app())
      .post(`/api/issues/${f.issueId}/comments`)
      .set("Authorization", `Bearer ${token}`)
      .send({ body, ...extra });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body as { id: string };
  }

  const readIssue = async (f: Fixture) =>
    (await db.select().from(issues).where(eq(issues.id, f.issueId)))[0]!;
  const readRuns = (f: Fixture) =>
    db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, f.companyId));
  const readWakes = (f: Fixture) =>
    db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, f.companyId));
  const wakeComments = (wake: { payload: Record<string, unknown> | null }) =>
    ((wake.payload?._paperclipWakeContext as { wakeCommentIds?: string[] } | undefined)?.wakeCommentIds ?? []);

  async function startRun(f: Fixture) {
    const run = await heartbeatService(db).wakeup(f.agentId, {
      source: "assignment", triggerDetail: "system", reason: "issue_assigned",
      payload: { issueId: f.issueId },
      contextSnapshot: { issueId: f.issueId, taskId: f.issueId, wakeReason: "issue_assigned" },
      requestedByActorType: "system", requestedByActorId: null,
    });
    expect(run).not.toBeNull();
    await waitFor(() => f.gateway.turns.length === 1);
    return run!;
  }

  /** Waits until one deferred wake of the assignee carries all of the comments. */
  async function waitForDeferred(f: Fixture, commentIds: string[]) {
    await waitFor(async () => (await readWakes(f)).some((wake) =>
      wake.status === "deferred_issue_execution" && commentIds.every((id) => wakeComments(wake).includes(id))));
  }

  /** The running agent closes (or parks) the task, then its run ends. */
  async function finishRun(f: Fixture, status: string) {
    await db.update(issues).set({
      status,
      completedAt: status === "done" ? new Date() : null,
      cancelledAt: status === "cancelled" ? new Date() : null,
      executionRunId: null, executionAgentNameKey: null, executionLockedAt: null,
      updatedAt: new Date(),
    }).where(eq(issues.id, f.issueId));
    f.gateway.release();
  }

  async function waitForRunsSettled(f: Fixture) {
    await waitFor(async () => {
      const runs = await readRuns(f);
      return runs.every((run) => !["queued", "running", "scheduled_retry"].includes(run.status)) &&
        (await readWakes(f)).every((wake) => wake.status !== "deferred_issue_execution");
    });
  }

  it.each(["done", "cancelled"] as ClosedStatus[])(
    "keeps the task %s when the pa-job comment arrived during the run that closed it",
    async (closeAs) => {
      const f = await seed();
      const run = await startRun(f);
      const comment = await postComment(f, f.jobKey, "[pa-job] `tests` finished: PASS");
      await waitForDeferred(f, [comment.id]);

      await finishRun(f, closeAs);
      await waitForRunsSettled(f);

      expect((await readIssue(f)).status).toBe(closeAs);
      expect((await readRuns(f)).map((row) => row.id)).toEqual([run.id]);
      expect(f.gateway.turns).toHaveLength(1);
      const wake = (await readWakes(f)).find((row) => wakeComments(row).includes(comment.id));
      expect(wake).toMatchObject({ status: "cancelled", error: NO_REOPEN_WAKE_CANCEL_REASON });
    },
    120_000,
  );

  it.each(["done", "cancelled"] as ClosedStatus[])(
    "keeps a %s task closed for a pa-job comment posted afterwards, also with reopen and resume",
    async (status) => {
      const f = await seed(status);
      await postComment(f, f.jobKey, "[pa-job] `tests` finished: PASS");
      await postComment(f, f.jobKey, "[pa-job] with flags", { reopen: true, resume: true });
      await postComment(f, f.upperJobKey, "[pa-job] the profile's case does not matter");
      const patched = await request(app())
        .patch(`/api/issues/${f.issueId}`)
        .set("Authorization", `Bearer ${f.jobKey}`)
        .send({ comment: "[pa-job] on the update route" });
      expect(patched.status, JSON.stringify(patched.body)).toBe(200);
      // The route enqueues wakes after it answered.
      await new Promise((resolve) => setTimeout(resolve, 500));

      expect((await readIssue(f)).status).toBe(status);
      expect(await readRuns(f)).toHaveLength(0);
      expect(await readWakes(f)).toHaveLength(0);
    },
  );

  it("keeps the key's profile when a retried pa-job post recovers a lost comment activity", async () => {
    const f = await seed("done");
    const body = "[pa-job] `tests` finished: PASS";
    const clientRequestId = randomUUID();
    const comment = await postComment(f, f.jobKey, body, { clientRequestId });
    const commentActivity = and(
      eq(activityLog.entityId, f.issueId), eq(activityLog.action, "issue.comment_added"),
    );
    // The server stopped after it saved the comment and before it wrote the activity.
    await db.delete(activityLog).where(commentActivity);

    const again = await postComment(f, f.jobKey, body, { clientRequestId });

    expect(again.id).toBe(comment.id);
    const [recovered] = await db.select().from(activityLog).where(commentActivity);
    expect(recovered!.details).toMatchObject({ commentId: comment.id, noReopenProfile: "pa-job" });
  });

  it("does not let the reconciler reopen a task for a pa-job comment that has no wake", async () => {
    const f = await seed("done");
    // The task ran and its agent closed it, so an unwoken user comment would be owed to it.
    await db.insert(heartbeatRuns).values({
      companyId: f.companyId, agentId: f.agentId, status: "succeeded",
      startedAt: new Date(Date.now() - 60_000), finishedAt: new Date(Date.now() - 50_000),
      createdAt: new Date(Date.now() - 60_000), contextSnapshot: { issueId: f.issueId },
    });
    await db.insert(activityLog).values({
      companyId: f.companyId, actorType: "agent", actorId: f.agentId, action: "issue.updated",
      entityType: "issue", entityId: f.issueId, details: { status: "done" },
    });
    const job = await postComment(f, f.jobKey, "[pa-job] `tests` finished: PASS");
    // Past the report's wake grace, and inside its one-hour lookback.
    const later = () => new Date(Date.now() + 5 * 60 * 1000);
    const violationIds = async () =>
      (await checkUserCommentsWithoutWake(db, later(), 100, later())).violations
        .filter((violation) => violation.companyId === f.companyId).map((violation) => violation.recordId);

    const save = (commentIds: string[]) => saveUndeliveredUserComments(db, {
      companyId: f.companyId, issueId: f.issueId, agentId: f.agentId, commentIds,
      allowedStatuses: ["done"], reopenAgentClosedDone: true,
    });

    expect(await violationIds()).toEqual([]);
    expect(await save([job.id])).toBeNull();
    expect((await readIssue(f)).status).toBe("done");

    // Control: in the same state, a person's comment is reported and saved as owed.
    const [person] = await db.insert(issueComments).values({
      companyId: f.companyId, issueId: f.issueId, authorUserId: f.userId, authorType: "user", body: "Please look",
    }).returning();
    expect(await violationIds()).toEqual([person!.id]);
    expect(await save([person!.id])).not.toBeNull();
  });

  it.each(["assignee", "mentioned agent"])("handles a stranded pa-job wake of the %s on a finished task", async (target) => {
    const f = await seed("done");
    const wakeAgentId = target === "assignee" ? f.agentId : f.otherAgentId;
    const comment = await postComment(f, f.jobKey, "[pa-job] `tests` finished: PASS");
    const [wake] = await db.insert(agentWakeupRequests).values({
      companyId: f.companyId, agentId: wakeAgentId, source: "automation", triggerDetail: "system",
      reason: "issue_commented", status: "deferred_issue_execution",
      requestedByActorType: "user", requestedByActorId: f.userId,
      payload: {
        issueId: f.issueId, commentId: comment.id,
        _paperclipWakeContext: {
          issueId: f.issueId, taskId: f.issueId, wakeReason: "issue_commented", wakeCommentIds: [comment.id],
        },
      },
    }).returning();

    await heartbeatService(db).sweepStrandedDeferredWakes();

    const [after] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wake!.id));
    expect((await readIssue(f)).status).toBe("done");
    if (target === "assignee") {
      expect(after).toMatchObject({ status: "cancelled", error: NO_REOPEN_WAKE_CANCEL_REASON });
      expect(await readRuns(f)).toHaveLength(0);
      return;
    }
    // The mentioned agent still gets the comment; only the reopen is withheld.
    expect(after!.runId).toBeTruthy();
    await waitFor(() => f.gateway.turns.length === 1);
    f.gateway.release();
    await waitForRunsSettled(f);
    expect((await readIssue(f)).status).toBe("done");
  });

  it.each(["in_review", "blocked", "in_progress"])(
    "wakes the assignee for a pa-job comment on an open task whose run ends %s",
    async (endAs) => {
      const f = await seed();
      await startRun(f);
      const comment = await postComment(f, f.jobKey, "[pa-job] `tests` finished: PASS");
      await waitForDeferred(f, [comment.id]);

      await finishRun(f, endAs);
      await waitFor(() => f.gateway.turns.length >= 2);
      await waitFor(async () => (await readRuns(f)).some((run) =>
        run.status === "succeeded" &&
        (run.contextSnapshot?.wakeCommentIds as string[] | undefined)?.includes(comment.id) === true));

      expect(["done", "cancelled"]).not.toContain((await readIssue(f)).status);
    },
    120_000,
  );

  it.each([
    { sender: "userKey" as const, body: "Please look at this" },
    { sender: "otherKey" as const, body: "[pa-job] `tests` finished: PASS" },
    { sender: "userKey" as const, body: "[pa-job] `tests` finished: PASS" },
  ])("reopens a done task for a $sender comment '$body' posted afterwards", async ({ sender, body }) => {
    const f = await seed("done");
    await postComment(f, f[sender], body);
    // The reopen happens in the request; the promoted run may already have checked the task out.
    expect(["todo", "in_progress"]).toContain((await readIssue(f)).status);
    await waitFor(() => f.gateway.turns.length === 1);
    f.gateway.release();
    await waitForRunsSettled(f);
  }, 120_000);

  it.each([
    { name: "a person's comment before the pa-job comment", order: ["userKey", "jobKey"] as const },
    { name: "a person's comment after the pa-job comment", order: ["jobKey", "userKey"] as const },
    { name: "another key's [pa-job] comment alone", order: ["otherKey"] as const },
  ])("reopens the task the run closed for $name", async ({ order }) => {
    const f = await seed();
    await startRun(f);
    const ids: string[] = [];
    for (const sender of order) {
      const comment = await postComment(f, f[sender], `[pa-job] from ${sender}`);
      ids.push(comment.id);
      await waitForDeferred(f, ids);
    }

    await finishRun(f, "done");
    await waitFor(() => f.gateway.turns.length >= 2);

    expect((await readIssue(f)).status).not.toBe("done");
    const promoted = (await readRuns(f)).find((run) =>
      ids.every((id) => (run.contextSnapshot?.wakeCommentIds as string[] | undefined)?.includes(id)));
    expect(promoted).toBeDefined();
    await waitForRunsSettled(f);
  }, 120_000);

  it.each(["pa-job first", "agent first"])(
    "reopens the task the run closed for another agent's comment batched with a pa-job comment (%s)",
    async (order) => {
      const f = await seed();
      await startRun(f);
      const ids: string[] = [];
      const fromJob = async () => {
        ids.push((await postComment(f, f.jobKey, "[pa-job] `tests` finished: PASS")).id);
      };
      const fromAgent = async () => {
        const [comment] = await db.insert(issueComments).values({
          companyId: f.companyId, issueId: f.issueId, authorAgentId: f.otherAgentId, authorType: "agent",
          body: "Use the new reference",
        }).returning();
        ids.push(comment!.id);
        await heartbeatService(db).wakeup(f.agentId, {
          source: "automation", triggerDetail: "system", reason: "issue_commented",
          payload: { issueId: f.issueId, commentId: comment!.id },
          contextSnapshot: {
            issueId: f.issueId, taskId: f.issueId, commentId: comment!.id, wakeCommentId: comment!.id,
            wakeReason: "issue_commented",
          },
          requestedByActorType: "agent", requestedByActorId: f.otherAgentId,
        });
      };
      for (const post of order === "pa-job first" ? [fromJob, fromAgent] : [fromAgent, fromJob]) {
        await post();
        await waitForDeferred(f, ids);
      }

      await finishRun(f, "done");
      await waitFor(() => f.gateway.turns.length >= 2);

      expect((await readIssue(f)).status).not.toBe("done");
      await waitForRunsSettled(f);
    },
    120_000,
  );
});
