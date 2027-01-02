import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, asc, eq, inArray, isNotNull } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agentWakeupRequests,
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issueComments,
  issueRelations,
  issues,
  issueThreadInteractions,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { resetEmbeddedPostgresTestDatabase } from "./helpers/reset-test-database.js";
import { heartbeatService } from "../services/heartbeat.ts";
import { HOST_MAX_CONCURRENT_RUNS_ENV_VAR } from "../services/host-run-ceiling.ts";
import { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.ts";
import { usageLimitParkService } from "../services/usage-limit-park.ts";
import { resetStartupRecoveryStateForTests, setStartupQueuedRunPassPending } from "../startup-recovery-state.ts";
import { logger } from "../middleware/logger.ts";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres run-slot hand-out tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

// A process-adapter run stays `running` until the test writes a file named by its run id (or
// `stop`), and then ends through the real end path.
const WAIT_FOR_RELEASE = `
  const fs = require("fs");
  const dir = process.argv[1];
  setInterval(() => {
    if (fs.existsSync(dir + "/stop") || fs.existsSync(dir + "/" + process.env.PAPERCLIP_RUN_ID)) process.exit(0);
  }, 20);
`;

const WAIT = { timeout: 30_000, interval: 50 };
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);

// Real process runs: each test starts and ends child processes.
describeEmbeddedPostgres("ranked hand-out of free host run slots", { timeout: 120_000 }, () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let releaseDir = "";
  const services: Array<ReturnType<typeof heartbeatService>> = [];

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-run-slot-hand-out-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterEach(async () => {
    vi.restoreAllMocks();
    resetStartupRecoveryStateForTests();
    await db.update(heartbeatRuns).set({ status: "cancelled", finishedAt: new Date() })
      .where(inArray(heartbeatRuns.status, ["queued", "scheduled_retry"]));
    await writeFile(join(releaseDir, "stop"), "");
    for (const service of services.splice(0)) await service.drainActiveRunExecutions();
    await resetEmbeddedPostgresTestDatabase(db);
    await rm(releaseDir, { recursive: true, force: true });
    releaseDir = "";
  }, 60_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function buildHeartbeat(hostCeiling: number) {
    releaseDir ||= await mkdtemp(join(tmpdir(), "run-slot-hand-out-"));
    const heartbeat = heartbeatService(db, {
      runtimeEnv: { [HOST_MAX_CONCURRENT_RUNS_ENV_VAR]: String(hostCeiling) },
    });
    services.push(heartbeat);
    return heartbeat;
  }

  async function seedCompany() {
    const companyId = randomUUID();
    await db.insert(authUsers).values({ id: "responsible-user", name: "Sponsor", email: "sponsor@example.test",
      createdAt: new Date(), updatedAt: new Date() }).onConflictDoNothing();
    await db.insert(companies).values({
      id: companyId,
      name: `Company ${companyId.slice(0, 8)}`,
      issuePrefix: `H${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user",
      membershipRole: "operator", status: "active" });
    return companyId;
  }

  async function seedAgent(companyId: string, maxConcurrentRuns = 5) {
    const agentId = randomUUID();
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: `Agent${agentId.slice(0, 8)}`,
      role: "engineer",
      status: "idle",
      adapterType: "process",
      adapterConfig: { command: process.execPath, args: ["-e", WAIT_FOR_RELEASE, releaseDir] },
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns } },
      permissions: {},
    });
    return { companyId, agentId };
  }

  async function seedIssue(agent: { companyId: string; agentId: string }, input: { byPerson?: boolean } = {}) {
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId: agent.companyId,
      title: "Work",
      status: "todo",
      priority: "medium",
      assigneeAgentId: agent.agentId,
      responsibleUserId: "responsible-user",
      createdByUserId: input.byPerson ? "responsible-user" : null,
    });
    return issueId;
  }

  async function queueRun(agent: { companyId: string; agentId: string },
    input: { byPerson?: boolean; minutesOld?: number; issueId?: string } = {}) {
    const issueId = input.issueId ?? await seedIssue(agent, input);
    const runId = randomUUID();
    const wakeupRequestId = randomUUID();
    await db.insert(agentWakeupRequests).values({ id: wakeupRequestId, companyId: agent.companyId,
      agentId: agent.agentId, source: "assignment", status: "queued" });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: agent.companyId,
      agentId: agent.agentId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "queued",
      wakeupRequestId,
      contextSnapshot: { issueId, wakeReason: "issue_assigned" },
      createdAt: minutesAgo(input.minutesOld ?? 0),
    });
    return runId;
  }

  /** A slot held by a live process that no hand-out candidate owns. */
  async function occupySlot(companyId: string) {
    const agent = await seedAgent(companyId);
    // Only a tracked local adapter's live pid counts as an occupied host slot.
    await db.update(agents).set({ adapterType: "claude_local" }).where(eq(agents.id, agent.agentId));
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId: agent.agentId, status: "running",
      contextSnapshot: {}, startedAt: new Date(), processPid: process.pid });
    // Freed by a direct write: no event reaches the dispatcher.
    return async () => {
      await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() })
        .where(eq(heartbeatRuns.id, runId));
    };
  }

  const release = (runId: string) => writeFile(join(releaseDir, runId), "");

  /** Ends a run whose task is done, so its end queues no follow-up run. */
  async function finishTask(runId: string) {
    const [run] = await db.select({ context: heartbeatRuns.contextSnapshot }).from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId));
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, String(run!.context!.issueId)));
    await release(runId);
  }

  async function statusOf(runId: string) {
    const [row] = await db.select({ status: heartbeatRuns.status }).from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId));
    return row?.status;
  }

  const runningRuns = () => db.select({ id: heartbeatRuns.id, agentId: heartbeatRuns.agentId })
    .from(heartbeatRuns).where(eq(heartbeatRuns.status, "running")).orderBy(asc(heartbeatRuns.startedAt));

  async function startedInOrder(runIds: string[]) {
    const rows = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
      .where(and(inArray(heartbeatRuns.id, runIds), isNotNull(heartbeatRuns.startedAt)))
      .orderBy(asc(heartbeatRuns.startedAt));
    return rows.map((row) => row.id);
  }

  /** Limit 2: A has 5 queued runs, 2 of them run; then B queues one run. */
  async function busyAgentAndWaitingAgent() {
    const heartbeat = await buildHeartbeat(2);
    const companyId = await seedCompany();
    const a = await seedAgent(companyId);
    for (let index = 0; index < 5; index += 1) await queueRun(a, { minutesOld: 10 - index });
    await heartbeat.startNextQueuedRunForAgent(a.agentId);
    await vi.waitFor(async () => expect(await runningRuns()).toHaveLength(2), WAIT);
    const b = await seedAgent(companyId);
    const bRunId = await queueRun(b);
    const [aRun] = await runningRuns();
    return { heartbeat, a, b, bRunId, aRunId: aRun!.id };
  }

  it("AC1: the slot freed by a busy agent's run goes to the waiting agent", async () => {
    const { bRunId, aRunId } = await busyAgentAndWaitingAgent();

    await release(aRunId);

    await vi.waitFor(async () => expect(await statusOf(aRunId)).toBe("succeeded"), WAIT);
    await vi.waitFor(async () => expect(await runningRuns()).toHaveLength(2), WAIT);
    expect((await runningRuns()).map((run) => run.id)).toContain(bRunId);
  });

  it("AC2: the waiting agent still gets the slot when the run's end also promotes a wake of the busy agent", async () => {
    const { heartbeat, a, bRunId, aRunId } = await busyAgentAndWaitingAgent();
    const [{ context }] = await db.select({ context: heartbeatRuns.contextSnapshot }).from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, aRunId));
    const issueId = String(context!.issueId);
    await heartbeat.wakeup(a.agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_blockers_resolved",
      payload: { issueId },
      contextSnapshot: { issueId, wakeReason: "issue_blockers_resolved" },
    });
    const deferred = () => db.select({ status: agentWakeupRequests.status }).from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.status, "deferred_issue_execution"));
    expect(await deferred()).toHaveLength(1);
    // With a comment from the run, its end queues no comment retry and promotes the deferred wake.
    await db.insert(issueComments).values({ companyId: a.companyId, issueId, authorAgentId: a.agentId,
      createdByRunId: aRunId, body: "Progress." });

    await release(aRunId);

    await vi.waitFor(async () => expect(await deferred()).toHaveLength(0), WAIT);
    await vi.waitFor(async () => expect(await statusOf(bRunId)).toBe("running"), WAIT);
    expect(await runningRuns()).toHaveLength(2);
  });

  it("gives an idle agent the slot before the agent whose run just ended, though that one queued first", async () => {
    const heartbeat = await buildHeartbeat(1);
    const companyId = await seedCompany();
    const a = await seedAgent(companyId);
    const aRunId = await queueRun(a, { minutesOld: 12 });
    const aNextRunId = await queueRun(a, { minutesOld: 11 });
    await heartbeat.startNextQueuedRunForAgent(a.agentId);
    await vi.waitFor(async () => expect(await statusOf(aRunId)).toBe("running"), WAIT);
    const b = await seedAgent(companyId);
    const bRunId = await queueRun(b);

    await release(aRunId);

    await vi.waitFor(async () => expect(await statusOf(bRunId)).toBe("running"), WAIT);
    expect(await statusOf(aNextRunId)).toBe("queued");
  });

  it("AC3: a run a person waits on starts before older agent-made work of another agent", async () => {
    const heartbeat = await buildHeartbeat(1);
    const companyId = await seedCompany();
    const free = await occupySlot(companyId);
    const agentWork = await queueRun(await seedAgent(companyId), { minutesOld: 30 });
    const personWork = await queueRun(await seedAgent(companyId), { minutesOld: 1, byPerson: true });

    await free();
    await heartbeat.resumeQueuedRunsAfterDrain();

    await vi.waitFor(async () => expect(await statusOf(personWork)).toBe("running"), WAIT);
    expect(await statusOf(agentWork)).toBe("queued");
  });

  it("AC4: agent work older than 60 minutes gets at least 1 of 4 hand-outs while person work stays queued", async () => {
    const heartbeat = await buildHeartbeat(1);
    const companyId = await seedCompany();
    const free = await occupySlot(companyId);
    const personAgent = await seedAgent(companyId);
    const personRuns: string[] = [];
    for (let index = 0; index < 8; index += 1) {
      personRuns.push(await queueRun(personAgent, { byPerson: true, minutesOld: 5 }));
    }
    const oldWork = await queueRun(await seedAgent(companyId), { minutesOld: 120 });
    const all = [oldWork, ...personRuns];

    await free();
    await heartbeat.resumeQueuedRunsAfterDrain();
    for (let handOut = 1; handOut < 4; handOut += 1) {
      await vi.waitFor(async () => expect(await startedInOrder(all)).toHaveLength(handOut), WAIT);
      const [running] = await runningRuns();
      await finishTask(running!.id);
    }
    await vi.waitFor(async () => expect((await startedInOrder(all)).length).toBeGreaterThanOrEqual(4), WAIT);

    expect((await startedInOrder(all)).slice(0, 4)).toContain(oldWork);
  });

  it("AC5: when the top-ranked agent cannot claim, the slot goes to the next agent in the same round", async () => {
    const heartbeat = await buildHeartbeat(1);
    const companyId = await seedCompany();
    const free = await occupySlot(companyId);
    // Ranks first (person work, ready), and its claim is refused: its daily run cap is used up.
    const capped = await seedAgent(companyId);
    await db.update(agents).set({ runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 5,
      maxDailyRuns: 1 } } }).where(eq(agents.id, capped.agentId));
    await db.insert(heartbeatRuns).values({ id: randomUUID(), companyId, agentId: capped.agentId, status: "succeeded",
      contextSnapshot: {}, startedAt: new Date(), finishedAt: new Date() });
    const cappedRun = await queueRun(capped, { byPerson: true, minutesOld: 30 });
    const nextRun = await queueRun(await seedAgent(companyId), { minutesOld: 1 });

    await free();
    await heartbeat.resumeQueuedRunsAfterDrain();

    await vi.waitFor(async () => expect(await statusOf(nextRun)).toBe("running"), WAIT);
    expect(await statusOf(cappedRun)).toBe("cancelled");
  });

  it("AC5: a blocked dependency does not take the slot", async () => {
    const heartbeat = await buildHeartbeat(1);
    const companyId = await seedCompany();
    const free = await occupySlot(companyId);
    const blockedAgent = await seedAgent(companyId);
    const blockerId = await seedIssue(await seedAgent(companyId));
    const blockedId = await seedIssue(blockedAgent, { byPerson: true });
    await db.insert(issueRelations).values({ companyId, issueId: blockerId, relatedIssueId: blockedId, type: "blocks" });
    const blockedRun = await queueRun(blockedAgent, { issueId: blockedId, minutesOld: 30 });
    const nextRun = await queueRun(await seedAgent(companyId), { minutesOld: 1 });

    await free();
    await heartbeat.resumeQueuedRunsAfterDrain();

    await vi.waitFor(async () => expect(await statusOf(nextRun)).toBe("running"), WAIT);
    expect(await statusOf(blockedRun)).not.toBe("running");
  });

  it("ranks a person's answer on a dependency-blocked task as person work", async () => {
    const heartbeat = await buildHeartbeat(1);
    const companyId = await seedCompany();
    const free = await occupySlot(companyId);
    const olderWork = await queueRun(await seedAgent(companyId), { minutesOld: 30 });
    // One queued run on an agent-made task: only its wake request says that a person asked.
    const asker = await seedAgent(companyId);
    const blockedId = await seedIssue(asker);
    const blockerId = await seedIssue(await seedAgent(companyId));
    await db.insert(issueRelations).values({ companyId, issueId: blockerId, relatedIssueId: blockedId, type: "blocks" });
    const answerRun = await queueRun(asker, { issueId: blockedId, minutesOld: 1 });
    const [interaction] = await db.insert(issueThreadInteractions).values({ companyId, issueId: blockedId,
      kind: "ask_user_questions", status: "answered", createdByAgentId: asker.agentId,
      resolvedByUserId: "responsible-user", resolvedAt: new Date(), payload: { version: 1, questions: [] } })
      .returning({ id: issueThreadInteractions.id });
    const [{ wakeupRequestId }] = await db.update(heartbeatRuns).set({ contextSnapshot: { issueId: blockedId,
      wakeReason: "issue_commented", mutation: "interaction", interactionId: interaction!.id,
      interactionStatus: "answered", interactionKind: "ask_user_questions" } })
      .where(eq(heartbeatRuns.id, answerRun)).returning({ wakeupRequestId: heartbeatRuns.wakeupRequestId });
    await db.update(agentWakeupRequests).set({ requestedByActorType: "user", requestedByActorId: "responsible-user" })
      .where(eq(agentWakeupRequests.id, wakeupRequestId!));

    await free();
    await heartbeat.resumeQueuedRunsAfterDrain();

    await vi.waitFor(async () => expect(await statusOf(answerRun)).toBe("running"), WAIT);
    expect(await statusOf(olderWork)).toBe("queued");
  });

  it("AC6: a free slot with a claimable queued run and no new event is used within 60 seconds", async () => {
    const heartbeat = await buildHeartbeat(1);
    const companyId = await seedCompany();
    const free = await occupySlot(companyId);
    const runId = await queueRun(await seedAgent(companyId));
    const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true,
      canReconcile: () => true, onError: (error) => { throw error; } });
    try {
      const worker = heartbeat.registerRunDispatchWork(coordinator, () => true);
      await worker.ready;
      expect(await statusOf(runId)).toBe("queued");

      const freedAt = Date.now();
      await free();

      await vi.waitFor(async () => expect(await statusOf(runId)).toBe("running"), { timeout: 60_000, interval: 250 });
      expect(Date.now() - freedAt).toBeLessThan(60_000);
    } finally {
      await coordinator.stop();
    }
  });

  it("AC6: queued runs start after an instance admission hold ends by time, with no new wake", async () => {
    const heartbeat = await buildHeartbeat(2);
    const companyId = await seedCompany();
    const holdUntil = new Date(Date.now() + 15_000);
    await heartbeat.setInstanceAdmissionHold({ holdUntil, reason: "test", actorType: "system", actorId: null });
    const runIds = [await queueRun(await seedAgent(companyId)), await queueRun(await seedAgent(companyId))];
    const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true,
      canReconcile: () => true, onError: (error) => { throw error; } });
    try {
      const worker = heartbeat.registerRunDispatchWork(coordinator, () => true);
      await worker.ready;
      for (const runId of runIds) expect(await statusOf(runId)).toBe("queued");

      await vi.waitFor(async () => expect(await runningRuns()).toHaveLength(2), { timeout: 75_000, interval: 250 });

      const started = await db.select({ startedAt: heartbeatRuns.startedAt }).from(heartbeatRuns)
        .where(inArray(heartbeatRuns.id, runIds));
      for (const { startedAt } of started) {
        expect(startedAt!.getTime()).toBeGreaterThanOrEqual(holdUntil.getTime());
        expect(startedAt!.getTime()).toBeLessThan(holdUntil.getTime() + 60_000);
      }
    } finally {
      await coordinator.stop();
    }
  });

  it("AC7: with no free slot the periodic check claims nothing and writes no deferral warning", async () => {
    const heartbeat = await buildHeartbeat(1);
    const companyId = await seedCompany();
    await occupySlot(companyId);
    const runId = await queueRun(await seedAgent(companyId), { minutesOld: 90 });
    const warn = vi.spyOn(logger, "warn");

    await heartbeat.resumeQueuedRunsAfterDrain();
    await heartbeat.resumeQueuedRunsAfterDrain();

    expect(await statusOf(runId)).toBe("queued");
    expect((await heartbeat.getHostRunCeilingState()).deferralCount).toBe(0);
    expect(warn.mock.calls.filter((call) => String(call[1]).includes("deferred"))).toEqual([]);
  });

  it.each([
    ["boot dispatch of fresh turns", async (heartbeat: ReturnType<typeof heartbeatService>, free: () => Promise<void>) => {
      await free();
      await heartbeat.resumeFreshQueuedRunsAtStartup();
    }],
    ["clearing an instance admission hold", async (heartbeat: ReturnType<typeof heartbeatService>, free: () => Promise<void>) => {
      await heartbeat.setInstanceAdmissionHold({ holdUntil: new Date(Date.now() + 60_000), reason: "test",
        actorType: "system", actorId: null });
      await free();
      await heartbeat.clearInstanceAdmissionHold({ actorType: "system", actorId: null });
    }],
    ["clearing a usage-limit park", async (heartbeat: ReturnType<typeof heartbeatService>, free: () => Promise<void>) => {
      await usageLimitParkService(db).park({ parkedUntil: new Date(Date.now() + 60_000), reason: "test",
        rawLimitText: null, sourceRunId: null });
      await free();
      await heartbeat.clearUsageLimitPark({ actorType: "system" });
    }],
  ])("AC8: %s gives out the slot in rank order", async (_name, trigger) => {
    const heartbeat = await buildHeartbeat(1);
    const companyId = await seedCompany();
    const free = await occupySlot(companyId);
    const agentWork = await queueRun(await seedAgent(companyId), { minutesOld: 30 });
    const personWork = await queueRun(await seedAgent(companyId), { minutesOld: 1, byPerson: true });

    await trigger(heartbeat, free);

    await vi.waitFor(async () => expect(await statusOf(personWork)).toBe("running"), WAIT);
    expect(await statusOf(agentWork)).toBe("queued");
  });

  it("starts only the requested agent until the startup queued-run pass has finished", async () => {
    const heartbeat = await buildHeartbeat(2);
    const companyId = await seedCompany();
    const woken = await seedAgent(companyId);
    const wokenRun = await queueRun(woken, { minutesOld: 1 });
    // Ranks above the woken agent, and may still wait on restart recovery.
    const heldRun = await queueRun(await seedAgent(companyId), { minutesOld: 30, byPerson: true });
    setStartupQueuedRunPassPending(true);

    await heartbeat.startNextQueuedRunForAgent(woken.agentId);

    await vi.waitFor(async () => expect(await statusOf(wokenRun)).toBe("running"), WAIT);
    expect(await statusOf(heldRun)).toBe("queued");
  });

  it("AC9: simultaneous hand-outs from two service instances never pass the host limit", async () => {
    const first = await buildHeartbeat(2);
    const second = await buildHeartbeat(2);
    const companyId = await seedCompany();
    const contenders = [];
    for (let index = 0; index < 6; index += 1) {
      const agent = await seedAgent(companyId);
      await queueRun(agent);
      contenders.push(agent);
    }

    await Promise.all([
      ...contenders.map((agent, index) => (index % 2 ? first : second).startNextQueuedRunForAgent(agent.agentId)),
      first.resumeQueuedRunsAfterDrain(),
      second.resumeQueuedRunsAfterDrain(),
    ]);

    // The runs stay running until released, so every start that happened is visible.
    expect(await runningRuns()).toHaveLength(2);
    expect((await first.getHostRunCeilingState()).hostRunningCount).toBeLessThanOrEqual(2);
  });
});
