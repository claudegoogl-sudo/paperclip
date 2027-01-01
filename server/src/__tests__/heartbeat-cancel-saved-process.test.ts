import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents, agentWakeupRequests, authUsers, companies, companyMemberships, costEvents, createDb, heartbeatRuns, issues,
} from "@paperclipai/db";
import { registerServerAdapter, runningProcesses, unregisterServerAdapter, type AdapterExecutionContext } from "../adapters/index.js";
import { errorHandler } from "../middleware/index.js";
import { logger } from "../middleware/logger.js";
import { agentRoutes } from "../routes/agents.js";
import { issueRoutes } from "../routes/issues.js";
import { budgetService, deliverBudgetEnforcement } from "../services/budgets.js";
import { currentProcessSpaceHash } from "../services/controller-process-identity.js";
import { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";
import { AGENT_LIFECYCLE_STOP_REASON } from "../services/governance-pause-stop.js";
import { heartbeatService } from "../services/heartbeat.js";
import { hostProcessGroupId, terminateHeartbeatRunProcess } from "../services/heartbeat/run-control.js";
import { readProcessStartedAt } from "../services/hot-restart.js";
import * as localServices from "../services/local-service-supervisor.js";
import { accountRunCost } from "../services/run-cost-accounting.js";
import { recoveryPostgresSupport, startRecoveryPostgres } from "./helpers/recovery-postgres.js";

// PLA-16026: a Stop must reach the process of an adapter that registers no live
// handle in the server. `prime_local` loads its own adapter-utils copy, ignores
// `ctx.signal`, and only reports its PID through `onSpawn`.

vi.mock("../services/local-service-supervisor.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../services/local-service-supervisor.js")>();
  return { ...actual, terminateLocalService: vi.fn(actual.terminateLocalService) };
});

vi.setConfig({ testTimeout: 60_000 });

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(complete => { resolve = complete; });
  return { promise, resolve };
}

function alive(target: number) {
  try {
    process.kill(target, 0);
    return true;
  } catch {
    return false;
  }
}

/** Stands in for the CLI: one descendant in its group; records whether a prompt arrived. */
const CLI = [
  "const { spawn } = require('node:child_process');",
  "spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
  "process.stdin.on('data', () => process.stdout.write('prompted'));",
  "setInterval(() => {}, 1000);",
].join("\n");

type Probe = {
  /** Held until the test releases them; used to place a Stop at an exact point. */
  beforeSpawn?: ReturnType<typeof deferred>;
  beforeOnSpawn?: ReturnType<typeof deferred>;
  reachedSpawnGate: ReturnType<typeof deferred>;
  reachedIdentityGate: ReturnType<typeof deferred>;
  started: ReturnType<typeof deferred>;
  used: boolean;
  child?: ChildProcess;
  prompted: boolean;
};

const describePostgres = recoveryPostgresSupport.supported ? describe : describe.skip;

describePostgres("a Stop reaches an adapter process that has no live handle (PLA-16026)", () => {
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>>;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;
  let home: string;
  const oldHome = process.env.PAPERCLIP_HOME;
  const probes = new Map<string, Probe>();
  /** The adapter's own registry. The server never reads it. */
  const ownProcesses = new Map<string, ChildProcess>();
  const spawned = new Set<number>();
  const board = { type: "board", userId: "board-user", source: "local_implicit", isInstanceAdmin: true } as Express.Request["actor"];

  async function execute(ctx: AdapterExecutionContext) {
    const result = {
      exitCode: 0 as number | null, signal: null as string | null, timedOut: false,
      usage: { inputTokens: 11, outputTokens: 7 }, usageBasis: "per_run" as const, costUsd: 0.02,
      provider: "test", model: "test-model", resultJson: {},
    };
    const probe = probes.get(ctx.agent.id);
    // Follow-up runs of the same agent finish at once.
    if (!probe || probe.used) return result;
    probe.used = true;
    probe.reachedSpawnGate.resolve();
    await probe.beforeSpawn?.promise;
    const child = spawn(process.execPath, ["-e", CLI], { detached: true, stdio: ["pipe", "pipe", "ignore"] });
    ownProcesses.set(ctx.runId, child);
    probe.child = child;
    spawned.add(child.pid!);
    child.stdout!.on("data", () => { probe.prompted = true; probe.started.resolve(); });
    child.stdin!.on("error", () => {});
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
      child.on("close", (code, signal) => resolve({ code, signal }));
    });
    probe.reachedIdentityGate.resolve();
    await probe.beforeOnSpawn?.promise;
    await ctx.onSpawn?.({ pid: child.pid!, processGroupId: child.pid!, startedAt: new Date().toISOString() });
    // As runChildProcess does: the prompt only follows the recorded identity.
    if (child.exitCode === null && child.signalCode === null) child.stdin!.write("prompt");
    const { code, signal } = await closed;
    ownProcesses.delete(ctx.runId);
    return { ...result, exitCode: code, signal };
  }

  beforeAll(async () => {
    temporary = await startRecoveryPostgres("heartbeat-cancel-saved-process-");
    db = createDb(temporary.connectionString);
    home = await mkdtemp(path.join(tmpdir(), "paperclip-cancel-saved-process-"));
    process.env.PAPERCLIP_HOME = home;
    heartbeat = heartbeatService(db);
    await db.insert(authUsers).values({ id: "board-user", name: "Board", email: "board@example.test",
      createdAt: new Date(), updatedAt: new Date() });
    registerServerAdapter({
      type: "prime_local", supportsLocalAgentJwt: false, execute,
      testEnvironment: async () => ({ adapterType: "prime_local", status: "pass", checks: [], testedAt: new Date().toISOString() }),
    });
  }, 120_000);

  afterEach(async () => {
    for (const probe of probes.values()) {
      probe.beforeSpawn?.resolve();
      probe.beforeOnSpawn?.resolve();
    }
    for (const pid of spawned) {
      try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ }
    }
    spawned.clear();
    await heartbeat.drainActiveRunExecutions();
    probes.clear();
    vi.mocked(localServices.terminateLocalService).mockClear();
  });

  afterAll(async () => {
    unregisterServerAdapter("prime_local");
    await db?.$client.end({ timeout: 0 });
    await temporary?.cleanup();
    if (oldHome === undefined) delete process.env.PAPERCLIP_HOME; else process.env.PAPERCLIP_HOME = oldHome;
    if (home) await rm(home, { recursive: true, force: true });
  });

  function app() {
    const instance = express();
    instance.use(express.json());
    instance.use((req, _res, next) => { req.actor = board; next(); });
    instance.use("/api", issueRoutes(db, {} as never));
    instance.use("/api", agentRoutes(db));
    instance.use(errorHandler);
    return instance;
  }

  function agentApp(actor: Express.Request["actor"]) {
    const instance = express();
    instance.use(express.json());
    instance.use((req, _res, next) => { req.actor = actor; next(); });
    instance.use("/api", issueRoutes(db, {} as never));
    instance.use(errorHandler);
    return instance;
  }

  async function seed() {
    const companyId = randomUUID(), agentId = randomUUID(), otherAgentId = randomUUID(), issueId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Stop fixture", issuePrefix: `S${companyId.slice(0, 6)}`,
      requireBoardApprovalForNewAgents: false });
    await db.insert(companyMemberships).values({ companyId, principalId: "board-user", principalType: "user",
      status: "active", membershipRole: "owner" });
    await db.insert(agents).values([
      { id: agentId, companyId, name: "Worker", role: "ceo", adapterType: "prime_local", status: "idle",
        adapterConfig: {}, permissions: { canCreateAgents: true } },
      { id: otherAgentId, companyId, name: "Successor", adapterType: "prime_local", status: "idle", adapterConfig: {} },
    ]);
    await db.insert(issues).values({ id: issueId, companyId, title: "Stop fixture", status: "todo",
      assigneeAgentId: agentId, responsibleUserId: "board-user", issueNumber: 1, identifier: `S${companyId.slice(0, 6)}-1` });
    return { companyId, agentId, otherAgentId, issueId };
  }
  type Fixture = Awaited<ReturnType<typeof seed>>;

  async function startRun(f: Fixture, gates: Pick<Probe, "beforeSpawn" | "beforeOnSpawn"> = {}) {
    const probe: Probe = { ...gates, reachedSpawnGate: deferred(), reachedIdentityGate: deferred(), started: deferred(),
      used: false, prompted: false };
    probes.set(f.agentId, probe);
    const run = await heartbeat.wakeup(f.agentId, { source: "on_demand", triggerDetail: "manual", reason: "manual",
      payload: { issueId: f.issueId }, contextSnapshot: { issueId: f.issueId } });
    expect(run).not.toBeNull();
    await probe.reachedSpawnGate.promise;
    return { runId: run!.id, probe };
  }

  async function row(runId: string) {
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    return run!;
  }

  const stopState = (run: typeof heartbeatRuns.$inferSelect) =>
    (run.resultJson?.executionCancellation as { state?: string } | undefined)?.state;

  const stops = {
    "direct pause route": async (f: Fixture) => {
      const response = await request(app()).post(`/api/agents/${f.agentId}/pause`).send({});
      expect(response.status, JSON.stringify(response.body)).toBe(200);
    },
    "lifecycle stop": async (f: Fixture) => {
      await heartbeat.agentInvocationStopBlocker([f.agentId], AGENT_LIFECYCLE_STOP_REASON);
    },
    "issue cancel route": async (f: Fixture) => {
      const response = await request(app()).patch(`/api/issues/${f.issueId}`).send({ status: "cancelled" });
      expect(response.status, JSON.stringify(response.body)).toBe(200);
    },
    "board reassignment": async (f: Fixture) => {
      const response = await request(app()).patch(`/api/issues/${f.issueId}`).send({ assigneeAgentId: f.otherAgentId });
      expect(response.status, JSON.stringify(response.body)).toBe(200);
    },
    "reassignment by the run itself": async (f: Fixture, runId: string) => {
      const actor = { type: "agent", companyId: f.companyId, agentId: f.agentId, runId, source: "agent_jwt",
        onBehalfOfUserId: null, onBehalfOfMemberships: [] } as Express.Request["actor"];
      const response = await request(agentApp(actor)).patch(`/api/issues/${f.issueId}`)
        .send({ assigneeAgentId: f.otherAgentId });
      expect(response.status, JSON.stringify(response.body)).toBe(200);
    },
  } satisfies Record<string, (f: Fixture, runId: string) => Promise<void>>;

  const timings = ["before spawn", "between spawn and identity save", "right after start", "later"] as const;

  describe.each(Object.keys(stops) as (keyof typeof stops)[])("%s", action => {
    it.each(timings)("leaves no process of the run alive: Stop %s", async timing => {
      const f = await seed();
      const gates = timing === "before spawn" ? { beforeSpawn: deferred() }
        : timing === "between spawn and identity save" ? { beforeOnSpawn: deferred() } : {};
      const { runId, probe } = await startRun(f, gates);
      if (timing === "between spawn and identity save") {
        await probe.reachedIdentityGate.promise;
        expect((await row(runId)).processPid).toBeNull();
      }
      if (timing === "right after start" || timing === "later") await probe.started.promise;
      if (timing === "later") await new Promise(resolve => setTimeout(resolve, 6_500));

      await stops[action](f, runId);
      gates.beforeSpawn?.resolve();
      gates.beforeOnSpawn?.resolve();

      await probe.reachedIdentityGate.promise;
      const group = probe.child!.pid!;
      await vi.waitFor(() => expect(alive(-group)).toBe(false), { timeout: 30_000, interval: 50 });
      await heartbeat.drainActiveRunExecutions();

      const run = await row(runId);
      expect(run.status).toBe("cancelled");
      expect(stopState(run)).toBe("acknowledged");
      // The stopped run's usage is still recorded. A write on the run during
      // accounting (a reassignment drops its hand-off marker) queues it for the
      // accounting reconciler; run that step here.
      if (run.costAccountingPending) await accountRunCost(db, runId);
      expect(run.usageJson).toMatchObject({ inputTokens: 11, outputTokens: 7 });
      const costs = await db.select().from(costEvents).where(eq(costEvents.heartbeatRunId, runId));
      expect(costs).not.toHaveLength(0);
      // A Stop that precedes the identity save stops the process before the prompt.
      if (timing === "before spawn" || timing === "between spawn and identity save") expect(probe.prompted).toBe(false);
      // The server never had a handle for this process.
      expect(runningProcesses.has(runId)).toBe(false);
      if (action === "board reassignment" || action === "reassignment by the run itself") {
        const [issue] = await db.select().from(issues).where(eq(issues.id, f.issueId));
        expect(issue!.assigneeAgentId).toBe(f.otherAgentId);
        // While the old process or its lease lives, the successor's wake is kept
        // as a deferred receipt. The 30 s receipt worker then starts it.
        await db.update(agentWakeupRequests).set({ updatedAt: new Date(Date.now() - 60_000) })
          .where(eq(agentWakeupRequests.agentId, f.otherAgentId));
        await heartbeat.resumeDeferredExecutionReceipts({ companyId: f.companyId });
        const wakes = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, f.otherAgentId));
        const successorRuns = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, f.otherAgentId));
        expect(successorRuns.length, JSON.stringify(wakes.map(wake => [wake.status, wake.reason, wake.error])))
          .toBeGreaterThan(0);
        await heartbeat.drainActiveRunExecutions();
      }
    });
  });

  it("stops the process on a budget hard stop", async () => {
    const f = await seed();
    const { runId, probe } = await startRun(f);
    await probe.started.promise;
    await db.insert(costEvents).values({ companyId: f.companyId, agentId: f.agentId, provider: "test",
      model: "test-model", costCents: 500, occurredAt: new Date() });
    await budgetService(db).upsertPolicy(f.companyId, { scopeType: "agent", scopeId: f.agentId, amount: 100,
      hardStopEnabled: true }, "board-user");
    // The delivery worker's step: it hands the committed hard stop to the runs.
    await deliverBudgetEnforcement(db, { cancelWorkForScope: heartbeat.cancelBudgetScopeWork }, f.companyId);
    await vi.waitFor(() => expect(alive(-probe.child!.pid!)).toBe(false), { timeout: 30_000, interval: 50 });
    await heartbeat.drainActiveRunExecutions();
    const run = await row(runId);
    expect(run.status).toBe("cancelled");
    expect(stopState(run)).toBe("acknowledged");
    expect(run.usageJson).toMatchObject({ inputTokens: 11 });
  });

  it("stops the process on a graceful server shutdown", async () => {
    const f = await seed();
    const { runId, probe } = await startRun(f);
    await probe.started.promise;
    await heartbeat.drainRunningRunsForShutdown("SIGTERM", new Date(), [runId]);
    await vi.waitFor(() => expect(alive(-probe.child!.pid!)).toBe(false), { timeout: 10_000, interval: 50 });
    expect((await row(runId)).status).toBe("interrupted");
  });

  it("stops a process saved after a graceful server shutdown interrupted the run", async () => {
    const f = await seed();
    const beforeOnSpawn = deferred();
    const { runId, probe } = await startRun(f, { beforeOnSpawn });
    await probe.reachedIdentityGate.promise;
    await heartbeat.drainRunningRunsForShutdown("SIGTERM", new Date(), [runId]);
    expect((await row(runId)).processPid).toBeNull();
    beforeOnSpawn.resolve();
    await vi.waitFor(() => expect(alive(-probe.child!.pid!)).toBe(false), { timeout: 10_000, interval: 50 });
    expect(probe.prompted).toBe(false);
    expect((await row(runId)).status).toBe("interrupted");
  });

  /** A run row with a real process and no executor, as after a server restart. */
  async function recorded(
    patch: Partial<typeof heartbeatRuns.$inferInsert> = {},
    options: { detached?: boolean; script?: string } = {},
  ) {
    const f = await seed();
    const detached = options.detached ?? true;
    const child = spawn(process.execPath, ["-e", options.script ?? "setInterval(() => {}, 1000)"],
      { detached, stdio: "ignore" });
    if (detached) spawned.add(child.pid!);
    const startedAt = new Date((await readProcessStartedAt(child.pid!))!);
    const [run] = await db.insert(heartbeatRuns).values({
      companyId: f.companyId, agentId: f.agentId, status: "running", runtimeMode: "legacy",
      runtimeModeResolvedAt: new Date(), startedAt: new Date(), processPid: child.pid!,
      processGroupId: detached ? child.pid! : hostProcessGroupId(), processStartedAt: startedAt,
      processHostHash: currentProcessSpaceHash(), ...patch,
    }).returning();
    return { f, child, runId: run!.id, startedAt };
  }

  it.each([
    ["a recycled PID that started after the recorded one", { processStartedAt: new Date(Date.now() - 3_600_000) }, "acknowledged"],
    ["a recorded start the live PID cannot have", { processStartedAt: new Date(Date.now() + 3_600_000) }, "requested"],
    ["a remote target", { processHostHash: "remote" }, undefined],
    ["another host's process space", { processHostHash: "0".repeat(32) }, undefined],
    ["a row without a process space", { processHostHash: null }, undefined],
  ])("sends no signal for %s", async (_name, patch, expected) => {
    const { child, runId } = await recorded(patch);
    await heartbeat.cancelRun(runId);
    expect(alive(child.pid!)).toBe(true);
    expect(localServices.terminateLocalService).not.toHaveBeenCalled();
    expect(stopState(await row(runId))).toBe(expected);
  });

  // The server's own group is read from /proc.
  it.skipIf(process.platform !== "linux")("never signals the server's process group", async () => {
    const group = hostProcessGroupId()!;
    expect(group).toBeGreaterThan(1);
    const original = process.kill.bind(process);
    const kill = vi.spyOn(process, "kill").mockImplementation(((pid: number, signal?: NodeJS.Signals | number) => {
      // A failed guard must fail this test, not end the test runner.
      if ((pid === -group || pid === process.pid || pid === 0 || pid === -1) && signal !== 0) return true;
      return original(pid, signal);
    }) as typeof process.kill);
    try {
      // A child in the server's own group: only its PID may be signalled.
      const { child, runId } = await recorded({}, { detached: false });
      await heartbeat.cancelRun(runId);
      await vi.waitFor(() => expect(child.exitCode !== null || child.signalCode !== null).toBe(true));
      for (const target of [{ pid: process.pid, processGroupId: group }, { pid: null, processGroupId: group },
        { pid: 0, processGroupId: null }, { pid: null, processGroupId: 1 }]) {
        expect(await terminateHeartbeatRunProcess({ ...target, trustedHandle: true })).toBe("no_process");
      }
      const signalled = kill.mock.calls.filter(([, signal]) => signal !== 0).map(([pid]) => pid);
      expect(signalled).toEqual([child.pid]);
    } finally {
      kill.mockRestore();
    }
  });

  it("stops the group of a leader that already exited", async () => {
    const leader = spawn(process.execPath, ["-e", [
      "const { spawn } = require('node:child_process');",
      "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
      "child.unref();",
      "process.stdout.write(String(child.pid));",
      "process.stdin.on('end', () => process.exit(0));",
      "process.stdin.resume();",
    ].join("\n")], { detached: true, stdio: ["pipe", "pipe", "ignore"] });
    spawned.add(leader.pid!);
    const member = await new Promise<number>(resolve => leader.stdout!.once("data", chunk => resolve(Number(chunk))));
    const startedAt = new Date((await readProcessStartedAt(leader.pid!))!);
    const exited = new Promise(resolve => leader.once("exit", resolve));
    leader.stdin!.end();
    await exited;
    expect(alive(member)).toBe(true);
    const { runId } = await recorded({ processPid: leader.pid!, processGroupId: leader.pid!, processStartedAt: startedAt });
    await heartbeat.cancelRun(runId);
    await vi.waitFor(() => expect(alive(-leader.pid!)).toBe(false), { timeout: 10_000, interval: 50 });
    expect(stopState(await row(runId))).toBe("acknowledged");
  });

  it("acknowledges only after the members of an exited handle are gone", async () => {
    const leader = spawn(process.execPath, ["-e", [
      "const { spawn } = require('node:child_process');",
      "spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }).unref();",
      "process.stdin.on('end', () => process.exit(0));",
      "process.stdin.resume();",
    ].join("\n")], { detached: true, stdio: ["pipe", "ignore", "ignore"] });
    spawned.add(leader.pid!);
    const startedAt = new Date((await readProcessStartedAt(leader.pid!))!);
    await new Promise(resolve => setTimeout(resolve, 500));
    const exited = new Promise(resolve => leader.once("exit", resolve));
    leader.stdin!.end();
    await exited;
    expect(alive(-leader.pid!)).toBe(true);
    const { runId } = await recorded({ processPid: leader.pid!, processGroupId: leader.pid!, processStartedAt: startedAt });
    // The server still holds the handle of the leader. Its Stop writes
    // "acknowledged" but cannot verify the exited leader, so it signals nothing.
    runningProcesses.set(runId, { child: leader, graceSec: 1, processGroupId: leader.pid! });
    try {
      await heartbeat.cancelRun(runId);
    } finally {
      runningProcesses.delete(runId);
    }
    expect(alive(-leader.pid!)).toBe(false);
    expect((await row(runId)).resultJson).toMatchObject({
      executionCancellation: { state: "acknowledged", proof: "local_process_exit" },
    });
  });

  describe("periodic check", () => {
    const errors: unknown[] = [];
    let coordinator: ReturnType<typeof createDeliveryWorkCoordinator> | undefined;
    afterEach(async () => {
      await coordinator?.stop();
      coordinator = undefined;
      expect(errors).toEqual([]);
    });
    const startCheck = async () => {
      coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, onError: error => errors.push(error) });
      await heartbeat.registerResidualRecoveryWork(coordinator, () => true).ready;
    };

    it("does not report a living group as stopped, then stops it", async () => {
      const { child, runId } = await recorded();
      // The signals are sent but do not end the group.
      vi.mocked(localServices.terminateLocalService).mockRejectedValueOnce(new Error("Failed to terminate"));
      const cancelled = await heartbeat.cancelRun(runId);
      expect(cancelled).toMatchObject({ status: "cancelled" });
      expect(alive(-child.pid!)).toBe(true);
      expect(stopState(await row(runId))).toBe("requested");
      await db.update(heartbeatRuns).set({ finishedAt: sql`now() - interval '1 minute'` }).where(eq(heartbeatRuns.id, runId));
      await startCheck();
      await vi.waitFor(async () => expect(stopState(await row(runId))).toBe("acknowledged"), { timeout: 20_000, interval: 100 });
      expect(alive(-child.pid!)).toBe(false);
    });

    /** The first receipt write of a Stop fails once, as on a lost connection. */
    async function failFirstStopReceipt(runId: string) {
      await db.execute(sql.raw(`
        create sequence stop_receipt_failure;
        create function fail_first_stop_receipt() returns trigger language plpgsql as $$
        begin
          if nextval('stop_receipt_failure') = 1 then raise exception 'injected receipt failure'; end if;
          return new;
        end $$;
        create trigger fail_first_stop_receipt before update of result_json on heartbeat_runs for each row
          when (old.id = '${runId}' and old.status = 'cancelled'
            and new.result_json->'executionCancellation'->>'state' = 'requested')
          execute function fail_first_stop_receipt();`));
      return async () => {
        await db.execute(sql.raw(`drop trigger fail_first_stop_receipt on heartbeat_runs;
          drop function fail_first_stop_receipt(); drop sequence stop_receipt_failure;`));
      };
    }
    const failedStops = (warn: { mock: { calls: unknown[][] } }) => warn.mock.calls
      .filter(([, message]) => message === "failed to stop the process of a cancelled run").length;

    it.each(["the Stop", "the late spawn"] as const)("tries again when %s fails on the database", async path => {
      const warn = vi.spyOn(logger, "warn");
      let restore: (() => Promise<void>) | undefined;
      try {
        await startCheck();
        let runId: string, group: number;
        if (path === "the Stop") {
          const run = await recorded();
          runId = run.runId;
          group = run.child.pid!;
          restore = await failFirstStopReceipt(runId);
          await heartbeat.cancelRun(runId);
        } else {
          const beforeOnSpawn = deferred();
          const started = await startRun(await seed(), { beforeOnSpawn });
          runId = started.runId;
          await started.probe.reachedIdentityGate.promise;
          group = started.probe.child!.pid!;
          restore = await failFirstStopReceipt(runId);
          await heartbeat.cancelRun(runId);
          beforeOnSpawn.resolve();
        }
        await vi.waitFor(() => expect(failedStops(warn)).toBe(1), { timeout: 10_000, interval: 50 });
        expect(alive(-group)).toBe(true);
        // The late spawn sends the second hint for one run. The worker reloads
        // one run at most every 30 s, so the retry can take that long.
        await vi.waitFor(async () => expect(stopState(await row(runId))).toBe("acknowledged"),
          { timeout: 45_000, interval: 200 });
        expect(alive(-group)).toBe(false);
      } finally {
        warn.mockRestore();
        await restore?.();
      }
    });

    it("does not repeat an unprovable check before its retry deadline", async () => {
      const { child, runId } = await recorded({ status: "cancelled", finishedAt: new Date(Date.now() - 60_000),
        processStartedAt: new Date(Date.now() + 3_600_000) });
      const warn = vi.spyOn(logger, "warn");
      const checks = () => warn.mock.calls.filter(([details, message]) =>
        message === "recorded run process is not confirmed stopped"
        && (details as unknown as { runId: string }).runId === runId).length;
      try {
        await startCheck();
        await vi.waitFor(() => expect(checks()).toBe(1), { timeout: 20_000, interval: 100 });
        // A hint from the check itself would reload and check again within 1 s.
        await new Promise(resolve => setTimeout(resolve, 4_000));
        expect(checks()).toBe(1);
        expect(alive(child.pid!)).toBe(true);
        expect(stopState(await row(runId))).toBe("requested");
      } finally {
        warn.mockRestore();
      }
    });

    it("stops only recently cancelled runs", async () => {
      const finished = (status: string, agoMs: number) =>
        recorded({ status, finishedAt: new Date(Date.now() - agoMs) });
      const cancelled = await finished("cancelled", 60_000);
      const succeeded = await finished("succeeded", 60_000);
      const failed = await finished("failed", 60_000);
      const old = await finished("cancelled", 25 * 60 * 60_000);
      await startCheck();
      await vi.waitFor(async () => expect(stopState(await row(cancelled.runId))).toBe("acknowledged"),
        { timeout: 20_000, interval: 100 });
      expect(alive(cancelled.child.pid!)).toBe(false);
      for (const untouched of [succeeded, failed, old]) {
        expect(alive(untouched.child.pid!)).toBe(true);
        expect(stopState(await row(untouched.runId))).toBeUndefined();
      }
    });
  });
});
