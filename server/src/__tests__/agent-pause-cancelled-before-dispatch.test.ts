import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  agentWakeupRequests,
  applyPendingMigrations,
  authUsers,
  closeRegisteredClients,
  companies,
  companyMemberships,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRunEvents,
  heartbeatRuns,
  issues,
  type Db,
} from "@paperclipai/db";
import type { AdapterExecutionContext, AdapterExecutionResult } from "../adapters/index.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
import { createAgentLifecycle, configureAgentLifecycle } from "../services/agent-lifecycle.js";
import { createLifecycleDriver } from "../services/agent-lifecycle-driver.js";
import { agentExecutionStopBlocker } from "../services/agent-execution-stop.js";
import * as executionContinuation from "../services/execution-continuation.js";
import { heartbeatService } from "../services/heartbeat.js";

const success = (): AdapterExecutionResult => ({
  exitCode: 0, signal: null, timedOut: false, errorMessage: null, summary: "Done.", provider: "test", model: "test-model",
});
const mockAdapterExecute = vi.hoisted(() =>
  vi.fn<(context: AdapterExecutionContext) => Promise<AdapterExecutionResult>>());

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return {
    ...actual,
    getServerAdapter: vi.fn(() => ({ supportsLocalAgentJwt: false, execute: mockAdapterExecute })),
  };
});

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_AGENT_LIFECYCLE_TEST_DATABASE_URL");
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();

type RunPatch = Partial<typeof heartbeatRuns.$inferInsert>;
const at = new Date("2026-12-29T10:00:00Z");
const cancellation = { source: "control_plane", expected: true, initiator: { type: "system" },
  reason: "Cancelled before dispatch", recordedAt: at.toISOString() };
const bootstrapReceipt = { kind: "bootstrap", providerWorkStarted: false };

// The three shapes of cancelled, never-dispatched runs found on a live server.
const shapes = {
  continuation_task_ownership_changed: (): RunPatch => ({
    errorCode: "continuation_task_ownership_changed",
    resultJson: { executionRecovery: bootstrapReceipt, cancellation },
  }),
  legacy_disposition_repair_suppressed: (): RunPatch => ({
    errorCode: "legacy_disposition_repair_suppressed",
    resultJson: { cancellation: { ...cancellation, source: "unknown", expected: false } },
    usageJson: { accountingProviderWorkStarted: false },
  }),
  issue_reassigned: (): RunPatch => ({
    errorCode: "issue_reassigned",
    resultJson: { executionRecovery: bootstrapReceipt, cancellation,
      executionCancellation: { state: "requested", requestedAt: at.toISOString() } },
  }),
};

(support.supported ? describe : describe.skip)("agent pause with a run cancelled before dispatch", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: Db;
  let heartbeat: ReturnType<typeof heartbeatService>;

  beforeAll(async () => {
    if (external) { await applyPendingMigrations(external); db = createDb(external); }
    else { temporary = await startEmbeddedPostgresTestDatabase("paperclip-cancelled-before-dispatch-"); db = createDb(temporary.connectionString); }
    heartbeat = heartbeatService(db, { runtimeEnv: { ...process.env, PAPERCLIP_IN_WORKTREE: "false" } });
    await db.insert(authUsers).values({ id: "responsible-user", name: "Fixture user",
      email: "responsible-user@example.test", createdAt: at, updatedAt: at }).onConflictDoNothing();
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    if (external) await closeRegisteredClients(external);
    else await temporary?.cleanup();
  });

  async function seedAgent() {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Stop proof",
      issuePrefix: `S${companyId.replace(/-/g, "").slice(0, 7).toUpperCase()}`,
      defaultResponsibleUserId: "responsible-user", requireBoardApprovalForNewAgents: false });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user",
      status: "active", membershipRole: "member" });
    const [agent] = await db.insert(agents).values({ companyId, name: "Coder", role: "engineer",
      adapterType: "prime_local", status: "idle", lifecycleState: "ready",
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } } }).returning();
    return agent!;
  }

  async function seedCancelledRun(patch: RunPatch) {
    const agent = await seedAgent();
    const [run] = await db.insert(heartbeatRuns).values({
      companyId: agent.companyId, agentId: agent.id, invocationSource: "assignment", status: "cancelled",
      runtimeMode: "legacy", executionStage: "settled", startedAt: at, finishedAt: at,
      controllerBootId: randomUUID(), controllerLeaseExpiresAt: null,
      runnerProfileJson: { adapterDispatch: { adapterType: "prime_local" } },
      ...patch,
    }).returning();
    return { agent, run: run! };
  }

  const addEvent = (run: typeof heartbeatRuns.$inferSelect, eventType: string, extra: { sourceEventId?: string } = {}) =>
    db.insert(heartbeatRunEvents).values({ companyId: run.companyId, agentId: run.agentId, runId: run.id,
      seq: 1000, eventType, ...extra });

  const currentAgent = async (id: string) => (await db.select().from(agents).where(eq(agents.id, id)))[0]!;

  function lifecycleWorker() {
    return configureAgentLifecycle(db, { requiredPluginIds: async () => [], runPlugin: async () => "complete",
      runHost: createLifecycleDriver(db, {} as never).runHost });
  }

  async function expectPauseAndResume(agentId: string) {
    const work = lifecycleWorker();
    try {
      await createAgentLifecycle(db).pauseAgent(agentId);
      await work.process(agentId);
      expect(await currentAgent(agentId)).toMatchObject({ status: "paused", lifecycleState: "paused" });
      await createAgentLifecycle(db).resumeAgent(agentId);
      await work.process(agentId);
      expect(await currentAgent(agentId)).toMatchObject({ status: "idle", lifecycleState: "ready" });
    } finally { await work.stop(); }
  }

  it("pauses and resumes after a continuation_task_ownership_changed cancel with a bootstrap receipt", async () => {
    const { agent } = await seedCancelledRun(shapes.continuation_task_ownership_changed());
    await expectPauseAndResume(agent.id);
  });

  it("pauses and resumes after a legacy_disposition_repair_suppressed cancel with only the accounting receipt", async () => {
    const { agent, run } = await seedCancelledRun(shapes.legacy_disposition_repair_suppressed());
    await addEvent(run, "legacy.case_handoff_cleanup_intent");
    await expectPauseAndResume(agent.id);
  });

  it("pauses and resumes after an issue_reassigned cancel whose Stop stays requested", async () => {
    const { agent, run } = await seedCancelledRun(shapes.issue_reassigned());
    await expectPauseAndResume(agent.id);
    const [after] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id));
    expect(after!.resultJson).toMatchObject({ executionCancellation: { state: "requested" } });
  });

  it("ends a pause that is already pausing and then applies the resume", async () => {
    const { agent } = await seedCancelledRun(shapes.continuation_task_ownership_changed());
    const work = lifecycleWorker();
    try {
      await createAgentLifecycle(db).pauseAgent(agent.id);
      await createAgentLifecycle(db).resumeAgent(agent.id);
      expect(await currentAgent(agent.id)).toMatchObject({ lifecycleState: "pausing" });
      await work.process(agent.id);
      expect(await currentAgent(agent.id)).toMatchObject({ status: "idle", lifecycleState: "ready" });
    } finally { await work.stop(); }
  });

  // Each case starts from a run that counts as stopped and adds one contradiction.
  it.each<[string, RunPatch, string]>([
    ["a living process", { processPid: process.pid }, "run_process_alive"],
    ["a dispatch handoff", { usageJson: { accountingProviderWorkStarted: false,
      budgetDispatch: { handedOffAt: at.toISOString() } } }, "legacy_stop_unproven"],
    ["no receipt", { resultJson: { cancellation } }, "legacy_stop_unproven"],
    ["providerWorkStarted: true", { resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: true } },
      usageJson: { accountingProviderWorkStarted: false } }, "legacy_stop_unproven"],
    ["a wait receipt of another kind", { resultJson: { executionRecovery: { kind: "interrupted", providerWorkStarted: false } } },
      "legacy_stop_unproven"],
    ["a preparing stage", { executionStage: "preparing" }, "legacy_stop_unproven"],
    ["a dispatching stage", { executionStage: "dispatching" }, "legacy_stop_unproven"],
    ["no finish time", { finishedAt: null }, "legacy_stop_unproven"],
    ["a process start time", { processStartedAt: at }, "legacy_stop_unproven"],
    ["a provider session", { sessionIdAfter: "provider-session" }, "legacy_stop_unproven"],
    ["a native session", { nativeSessionId: randomUUID() }, "legacy_stop_unproven"],
    // A failure code with the v1 recovery record is not covered here: the existing
    // `settled` exception already decides that shape, and it stays as it is.
    ["a workspace restore failure", { resultJson: { executionRecovery: bootstrapReceipt,
      workspaceRestoreFailure: "restore_lock_timeout" } }, "legacy_stop_unproven"],
    ["a workspace restore record", { resultJson: { executionRecovery: bootstrapReceipt,
      workspaceRestoreRecovery: { schema: "another-recovery-schema" } } }, "legacy_stop_unproven"],
  ])("still blocks a run with %s", async (_name, patch, reason) => {
    const { agent, run } = await seedCancelledRun(shapes.continuation_task_ownership_changed());
    expect(await agentExecutionStopBlocker(db, [agent.id])).toBeNull();
    await db.update(heartbeatRuns).set(patch).where(eq(heartbeatRuns.id, run.id));
    expect(await agentExecutionStopBlocker(db, [agent.id])).toBe(reason);
  });

  it.each(["adapter.invoke", "provider.event", "source_event"])("still blocks a run with a recorded %s", async eventType => {
    const { agent, run } = await seedCancelledRun(shapes.continuation_task_ownership_changed());
    expect(await agentExecutionStopBlocker(db, [agent.id])).toBeNull();
    await addEvent(run, eventType, eventType === "source_event" ? { sourceEventId: "provider-event" } : {});
    expect(await agentExecutionStopBlocker(db, [agent.id])).toBe("legacy_stop_unproven");
  });

  async function seedQueuedRun(context: Record<string, unknown> = {}) {
    const agent = await seedAgent();
    const { companyId, id: agentId } = agent;
    const issueId = randomUUID(), runId = randomUUID(), wakeupRequestId = randomUUID();
    await db.insert(agentWakeupRequests).values({ id: wakeupRequestId, companyId, agentId, source: "assignment",
      triggerDetail: "system", reason: "issue_assigned", payload: { issueId }, status: "queued", runId });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, invocationSource: "assignment",
      triggerDetail: "system", status: "queued", wakeupRequestId,
      contextSnapshot: { issueId, taskId: issueId, wakeReason: "issue_assigned", ...context } });
    await db.insert(issues).values({ id: issueId, companyId, title: "Implement export", status: "in_progress",
      assigneeAgentId: agentId, checkoutRunId: runId, executionRunId: runId, responsibleUserId: "responsible-user",
      startedAt: at });
    await db.update(heartbeatRuns).set({ scopeKind: "issue", issueId }).where(eq(heartbeatRuns.id, runId));
    return { agent, runId };
  }

  async function settle(runId: string) {
    await heartbeat.resumeQueuedRuns();
    await vi.waitFor(async () => {
      expect(["queued", "running", "scheduled_retry"]).not.toContain((await heartbeat.getRun(runId))?.status);
    }, { timeout: 15_000, interval: 50 });
    await heartbeat.waitForRunExecutionDrain(runId);
    return (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)))[0]!;
  }

  it("keeps a receipt when a retry of a conversation run is cancelled as stale", async () => {
    mockAdapterExecute.mockReset();
    mockAdapterExecute.mockResolvedValue({ ...success(), exitCode: 1 });
    const { agent, runId } = await seedQueuedRun();
    await settle(runId);
    const [retry] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, runId));
    expect(retry).toMatchObject({ status: "scheduled_retry",
      resultJson: { conversationContinuation: "continue_conversation_v1" } });
    const calls = mockAdapterExecute.mock.calls.length;
    const build = vi.spyOn(executionContinuation, "buildExecutionContinuation").mockRejectedValueOnce(
      new executionContinuation.StaleExecutionContinuationError("continuation_task_ownership_changed"));
    try {
      await heartbeat.promoteDueScheduledRetries(new Date(retry!.scheduledRetryAt!.getTime() + 1));
      const cancelled = await settle(retry!.id);
      expect(cancelled).toMatchObject({ status: "cancelled", errorCode: "continuation_task_ownership_changed",
        executionStage: "settled", usageJson: { accountingProviderWorkStarted: false } });
      // The settlement writes no receipt for a conversation run. Only the executor's receipt is left.
      expect(cancelled.resultJson?.executionRecovery).toBeUndefined();
      expect(mockAdapterExecute.mock.calls.length).toBe(calls);
      await expectPauseAndResume(agent.id);
    } finally { build.mockRestore(); }
  }, 60_000);

  it("keeps a receipt when dispatch suppresses a disposition repair", async () => {
    mockAdapterExecute.mockReset();
    mockAdapterExecute.mockResolvedValue(success());
    // No source run is bound to the episode, so the dispatch check suppresses the repair.
    const { agent, runId } = await seedQueuedRun({ legacyDispositionEpisode: { id: randomUUID(), attempt: 1, maxAttempts: 5 } });
    const cancelled = await settle(runId);
    expect(cancelled).toMatchObject({ status: "cancelled", errorCode: "legacy_disposition_repair_suppressed",
      executionStage: "settled", usageJson: { accountingProviderWorkStarted: false } });
    expect(mockAdapterExecute).not.toHaveBeenCalled();
    await expectPauseAndResume(agent.id);
  }, 60_000);
});
