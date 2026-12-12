import { randomUUID } from "node:crypto";
import { eq, inArray, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agentRuntimeState,
  agentWakeupRequests,
  agentTaskSessions,
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { heartbeatService } from "../services/heartbeat.ts";
import { runningProcesses } from "../adapters/index.ts";

// The adapter's returned prompt-bundle key. Tests mutate this between wakes to
// mirror a charter/instructions edit changing the freshly-computed bundle key.
let adapterPromptBundleKey = "bundle-A";
// The sessionParams each adapter.execute() call received on its `runtime` input.
// Index i is the i-th call's runtime.sessionParams (null when none was resumed).
const observedRuntimeSessionParams: Array<Record<string, unknown> | null> = [];

const mockAdapterExecute = vi.hoisted(() => vi.fn());

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return {
    ...actual,
    getServerAdapter: vi.fn(() => ({
      supportsLocalAgentJwt: false,
      execute: mockAdapterExecute,
    })),
  };
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres system-session prompt-bundle tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

function installAdapterMock() {
  mockAdapterExecute.mockReset();
  mockAdapterExecute.mockImplementation(async (input: any) => {
    observedRuntimeSessionParams.push((input?.runtime?.sessionParams ?? null) as Record<string, unknown> | null);
    return {
      exitCode: 0,
      signal: null,
      timedOut: false,
      errorMessage: null,
      summary: "System-session prompt-bundle test run.",
      provider: "test",
      model: "test-model",
      // System/heartbeat session-resume params. promptBundleKey is what the
      // claude-local adapter's resume guard compares against on the next wake.
      sessionParams: { sessionId: "sys-session-1", promptBundleKey: adapterPromptBundleKey },
    };
  });
}

async function cleanupFixture(db: ReturnType<typeof createDb>) {
  // Heartbeat finalize writes (runtime state / task session upserts, thread
  // comments) can land shortly after a run flips to succeeded. Retry the
  // truncate so a late write racing the delete doesn't fail teardown.
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      await db.execute(sql.raw(`
        TRUNCATE TABLE
          "issue_comments",
          "issues",
          "heartbeat_run_events",
          "cost_events",
          "activity_log",
          "heartbeat_runs",
          "agent_wakeup_requests",
          "agent_task_sessions",
          "agent_runtime_state",
          "agents",
          "companies"
        RESTART IDENTITY CASCADE
      `));
      return;
    } catch (error) {
      // Each test file owns its own embedded Postgres cluster, so there is no
      // cross-file lock contention. The contention is inside this file: a late
      // heartbeat finalize write holds a lock the TRUNCATE (AccessExclusive)
      // needs, while it waits for a lock the TRUNCATE already holds. Postgres
      // aborts one side with 40P01 "deadlock detected". The failed TRUNCATE is
      // atomic (nothing is deleted), so the retry is safe. The jittered backoff
      // lets the late writer's transaction commit before the next attempt.
      const code = (error as { code?: string; cause?: { code?: string } } | null)?.code
        ?? (error as { cause?: { code?: string } } | null)?.cause?.code;
      const message = error instanceof Error ? error.message : "";
      const causeMessage = error instanceof Error && error.cause instanceof Error ? error.cause.message : "";
      const isDeadlock =
        code === "40P01" || message.includes("deadlock detected") || causeMessage.includes("deadlock detected");
      const isLateWriteRace =
        error instanceof Error &&
        (message.includes("foreign key constraint") || message.includes("_fk"));
      if (!(isLateWriteRace || isDeadlock) || attempt === 9) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100 + Math.floor(Math.random() * 100)));
    }
  }
}

// Polls until the heartbeat service has been quiet for QUIET_POLLS consecutive
// polls (see afterEach). Bounded: it gives up after about 10 s and lets the
// drain + the deadlock-tolerant cleanup below decide, so a stuck row never hangs
// the suite.
async function waitForHeartbeatQuiet(db: ReturnType<typeof createDb>) {
  const QUIET_POLLS = 5;
  let quietPolls = 0;
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const runs = await db.select({ status: heartbeatRuns.status }).from(heartbeatRuns);
    const activeRun = runs.some((run) => run.status === "queued" || run.status === "running");
    const wakes = await db
      .select({ status: agentWakeupRequests.status })
      .from(agentWakeupRequests)
      .where(inArray(agentWakeupRequests.status, ["queued", "claimed", "deferred_issue_execution"]));
    const busyBackends = await db.execute<{ n: number }>(sql`
      select count(*)::int as n
      from pg_stat_activity
      where datname = current_database()
        and pid <> pg_backend_pid()
        and backend_type = 'client backend'
        and state is not null
        and state <> 'idle'
    `);
    const busy = Number(busyBackends[0]?.n ?? 0) > 0;
    if (!activeRun && wakes.length === 0 && !busy) {
      quietPolls += 1;
      if (quietPolls >= QUIET_POLLS) return;
    } else {
      quietPolls = 0;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

// Time-bound poll. The 30 s budget is for a loaded CI host (3 vCPU VPS): the first
// heartbeat run in a file pays cold module-load and finalize costs that exceed a
// 5 s budget there, which made the persist assertions fail on a slow machine and
// pass on a fast one. It still returns as soon as the condition holds.
async function waitForCondition(fn: () => Promise<boolean>, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return fn();
}

describeEmbeddedPostgres("heartbeat system-session prompt-bundle resume params", () => {
  let db!: ReturnType<typeof createDb>;
  let heartbeat!: ReturnType<typeof heartbeatService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-heartbeat-sys-session-");
    db = createDb(tempDb.connectionString);
    heartbeat = heartbeatService(db);
    const now = new Date();
    await db.insert(authUsers).values({
      id: "responsible-user",
      name: "Responsible User",
      email: "responsible-user@example.test",
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    });
  }, 20_000);

  afterEach(async () => {
    adapterPromptBundleKey = "bundle-A";
    observedRuntimeSessionParams.length = 0;
    runningProcesses.clear();
    // Wait until the heartbeat service is quiet for several consecutive polls.
    // Run status alone is not proof: a run's status flips to succeeded just
    // before its finalize writes commit, and the wake-queue / work-intent outbox
    // and recovery paths can still write after that. Quiet means: no queued or
    // running run, no pending wake request (queued, claimed or deferred), and no
    // other backend of this database executing a statement or holding an open
    // transaction (that last check covers write paths this test does not name).
    await waitForHeartbeatQuiet(db);
    // Drain the heartbeat service's own in-flight wakeups and run executions
    // before the TRUNCATE. Run status alone is not enough: the finalize tail
    // (session/runtime-state upserts, run events, activity log) can still hold
    // row/relation locks after status flips, and that is what deadlocks with the
    // TRUNCATE's AccessExclusive locks even when this file runs alone. The retry
    // in cleanupFixture stays as a backstop.
    await heartbeat.drainActiveRunExecutions();
    await cleanupFixture(db);
  });

  afterAll(async () => {
    await heartbeat?.drainActiveRunExecutions();
    await tempDb?.cleanup();
  });

  async function seedAgent(): Promise<{ companyId: string; agentId: string }> {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      defaultResponsibleUserId: "responsible-user",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: "responsible-user",
      status: "active",
      membershipRole: "member",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "SystemSessionAgent",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {
        heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 },
      },
      permissions: {},
    });
    return { companyId, agentId };
  }

  async function waitForNoActiveRuns() {
    await waitForCondition(async () => {
      const runs = await db.select({ status: heartbeatRuns.status }).from(heartbeatRuns);
      return !runs.some((run) => run.status === "queued" || run.status === "running");
    });
  }

  // Drives one system/heartbeat wake to completion. The run's status flips to
  // succeeded *before* updateRuntimeState commits the session params, so waiting
  // on run status alone races the persist. Wait until the stored params reflect
  // this wake's key, which is exactly the finalize write under test.
  async function systemWakeAndFinish(agentId: string, expectedKey: string) {
    installAdapterMock();
    const run = await heartbeat.wakeup(agentId, { source: "on_demand", triggerDetail: "manual" });
    expect(run).not.toBeNull();
    const persisted = await waitForCondition(async () => {
      const [row] = await db
        .select({ params: agentRuntimeState.sessionParamsJson })
        .from(agentRuntimeState)
        .where(eq(agentRuntimeState.agentId, agentId));
      return (row?.params as Record<string, unknown> | null)?.promptBundleKey === expectedKey;
    });
    expect(persisted, `system session params with promptBundleKey=${expectedKey} were not persisted in time`).toBe(true);
    await waitForNoActiveRuns();
    return run!;
  }

  it("persists a system session's resume params and feeds the stored promptBundleKey back into runtime.sessionParams on the next wake", async () => {
    const { agentId } = await seedAgent();

    // Wake #1: no session stored yet, so the adapter resumes nothing.
    await systemWakeAndFinish(agentId, "bundle-A");
    expect(observedRuntimeSessionParams[0]).toBeNull();

    // The system session's params (incl. promptBundleKey) must land on
    // agent_runtime_state — the home the system/heartbeat session never had, so
    // the adapter's resume guard finally has a stored key to compare against.
    const [runtimeAfterFirst] = await db
      .select({ params: agentRuntimeState.sessionParamsJson })
      .from(agentRuntimeState)
      .where(eq(agentRuntimeState.agentId, agentId));
    expect(runtimeAfterFirst?.params).toMatchObject({
      sessionId: "sys-session-1",
      promptBundleKey: "bundle-A",
    });

    // System sessions have no per-issue row; the params live only on runtime state.
    const taskSessions = await db
      .select({ id: agentTaskSessions.id })
      .from(agentTaskSessions)
      .where(eq(agentTaskSessions.agentId, agentId));
    expect(taskSessions).toHaveLength(0);

    // Wake #2 (unchanged charter): the stored promptBundleKey flows back into
    // runtime.sessionParams. The guard compares this against the fresh bundle
    // key — equal here, so the session resumes (stays true when unchanged).
    await systemWakeAndFinish(agentId, "bundle-A");
    expect(observedRuntimeSessionParams[1]).toMatchObject({
      sessionId: "sys-session-1",
      promptBundleKey: "bundle-A",
    });
  }, 90_000);

  it("surfaces a changed promptBundleKey on the next wake so the resume guard can bust the pinned session", async () => {
    const { agentId } = await seedAgent();

    // Wake #1 stores promptBundleKey "bundle-A".
    await systemWakeAndFinish(agentId, "bundle-A");

    // Charter/instructions edit → the freshly-computed bundle key changes. The
    // adapter now reports "bundle-B" going forward.
    adapterPromptBundleKey = "bundle-B";

    // Wake #2: the guard receives the PREVIOUSLY stored "bundle-A" on
    // runtime.sessionParams and compares it against the fresh key. They differ,
    // so hasMatchingPromptBundle → false and the pinned session is busted. This
    // is the exact input that was always empty before the fix.
    await systemWakeAndFinish(agentId, "bundle-B");
    expect(observedRuntimeSessionParams[1]).toMatchObject({ promptBundleKey: "bundle-A" });

    // After wake #2 finishes, the new key is persisted for subsequent wakes.
    const [runtimeAfterSecond] = await db
      .select({ params: agentRuntimeState.sessionParamsJson })
      .from(agentRuntimeState)
      .where(eq(agentRuntimeState.agentId, agentId));
    expect(runtimeAfterSecond?.params).toMatchObject({ promptBundleKey: "bundle-B" });
  }, 90_000);

  it("does not touch agent_runtime_state.session_params_json for per-issue runs (those persist in agent_task_sessions)", async () => {
    const { companyId, agentId } = await seedAgent();
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Per-issue work",
      responsibleUserId: "responsible-user",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
    });

    installAdapterMock();
    const run = await heartbeat.wakeup(agentId, {
      source: "on_demand",
      triggerDetail: "manual",
      payload: { issueId },
    });
    expect(run).not.toBeNull();
    // The task-session upsert is the finalize write under test; wait for the row
    // rather than run status (status flips succeeded before the upsert commits).
    const taskSessionPersisted = await waitForCondition(async () => {
      const rows = await db
        .select({ id: agentTaskSessions.id })
        .from(agentTaskSessions)
        .where(eq(agentTaskSessions.agentId, agentId));
      return rows.length > 0;
    });
    expect(taskSessionPersisted, "per-issue task session was not persisted in time").toBe(true);
    await waitForNoActiveRuns();

    // Per-issue params live in agent_task_sessions; the system-session column
    // stays untouched (null) — no behaviour change for per-issue sessions.
    const [runtime] = await db
      .select({ params: agentRuntimeState.sessionParamsJson })
      .from(agentRuntimeState)
      .where(eq(agentRuntimeState.agentId, agentId));
    expect(runtime?.params ?? null).toBeNull();

    const taskSessions = await db
      .select({ params: agentTaskSessions.sessionParamsJson })
      .from(agentTaskSessions)
      .where(eq(agentTaskSessions.agentId, agentId));
    expect(taskSessions).toHaveLength(1);
    expect(taskSessions[0]?.params).toMatchObject({ promptBundleKey: "bundle-A" });
  }, 90_000);
});
