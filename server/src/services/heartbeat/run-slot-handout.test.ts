import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { createRunSlotHandOut, pickRunSlotCandidate, rankRunSlotCandidates, runSlotCandidate,
  type RunSlotCandidate } from "./run-slot-handout.js";

const candidate = (agentId: string, values: Partial<RunSlotCandidate> = {}): RunSlotCandidate =>
  ({ agentId, companyId: "company", personWaiting: false, tier: 0, oldestQueuedAt: 1_000, agedSince: null, ...values });

describe("run slot rank", () => {
  it("puts person work first, then the tier, then the oldest queued run", () => {
    const ranked = rankRunSlotCandidates([
      candidate("busy", { tier: 2, oldestQueuedAt: 1 }),
      candidate("ended", { tier: 1, oldestQueuedAt: 2 }),
      candidate("idle-newer", { oldestQueuedAt: 9 }),
      candidate("idle-older", { oldestQueuedAt: 3 }),
      candidate("person-busy", { personWaiting: true, tier: 2 }),
    ]);
    expect(ranked.map(entry => entry.agentId)).toEqual(["person-busy", "idle-older", "idle-newer", "ended", "busy"]);
  });

  it("lifts no rank for a run that is not ready, and keeps a deferred one out of the aged share", () => {
    const now = new Date(10 * 60 * 60_000);
    const run = (values: object) => ({ id: "run", createdAt: new Date(0), wakeReason: null, requestedByUser: false,
      sourceEndedAt: null, readinessRank: 0, priorityRank: 2, personTask: true, ...values });
    const input = { runningCount: 0, justEnded: false, now };
    const agent = { id: "agent", companyId: "company" };

    expect(runSlotCandidate(agent, [run({ readinessRank: 3 })], input))
      .toMatchObject({ personWaiting: false, tier: 3, agedSince: null });
    expect(runSlotCandidate(agent, [run({ shareDeferred: true })], input))
      .toMatchObject({ personWaiting: true, tier: 0, agedSince: null });
    expect(runSlotCandidate(agent, [run({})], input)).toMatchObject({ agedSince: 0 });
  });

  it("gives the fourth hand-out to the oldest aged run", () => {
    const ranked = [candidate("first"), candidate("aged", { agedSince: 5 }), candidate("older", { agedSince: 4 })];
    expect(pickRunSlotCandidate(ranked, 2)).toMatchObject({ candidate: { agentId: "first" }, agedShare: false });
    expect(pickRunSlotCandidate(ranked, 3)).toMatchObject({ candidate: { agentId: "older" }, agedShare: true });
  });
});

/** Two queued agents, nothing running: enough for the reads before the ranking. */
function stubDb(agentIds: string[]) {
  return {
    selectDistinct: () => ({ from: () => ({ innerJoin: () => ({ where: async () => agentIds.map(agentId => ({ agentId })) }) }) }),
    select: () => ({ from: () => ({
      innerJoin: () => ({ where: () => ({ limit: async () => [{ id: "queued" }] }) }),
      where: () => ({ groupBy: async () => [] }),
    }) }),
  } as unknown as Db;
}

function handOutDeps(overrides: Partial<Parameters<typeof createRunSlotHandOut>[1]> = {}) {
  return {
    ownsHandOut: false,
    isOpen: async () => true,
    isBlocked: async () => false,
    dispatch: vi.fn(async () => []),
    probeSlots: async () => ({ free: 0, details: {} }),
    recordDeferral: vi.fn(),
    getAgent: vi.fn(async (agentId: string) => ({ id: agentId }) as never),
    getAgentInvokability: async () => ({ invokable: false, reason: "paused" }) as never,
    maxConcurrentRuns: () => 1,
    getCutoff: async () => null,
    listQueuedRuns: async () => [],
    listDependencyReadiness: async () => new Map(),
    mayRunWhileBlocked: async () => false,
    claimRefusal: () => ({ backedOff: false, shareDeferred: false }),
    track: () => undefined,
    ...overrides,
  };
}

describe("run slot hand-out", () => {
  it("runs through the instance the server named, whichever instance asks", async () => {
    const db = stubDb(["agent"]);
    const owner = handOutDeps({ ownsHandOut: true });
    createRunSlotHandOut(db, owner);
    const other = handOutDeps();

    await createRunSlotHandOut(db, other).handOut({ attachSetupRequest: true });

    expect(owner.dispatch).toHaveBeenCalledWith("agent", expect.anything());
    expect(other.dispatch).not.toHaveBeenCalled();
  });

  it("runs through the asking instance when no instance is named", async () => {
    const db = stubDb(["agent"]);
    const earlier = handOutDeps();
    createRunSlotHandOut(db, earlier);
    const asking = handOutDeps();

    await createRunSlotHandOut(db, asking).handOut({ attachSetupRequest: true });

    expect(asking.dispatch).toHaveBeenCalledWith("agent", expect.anything());
    expect(earlier.dispatch).not.toHaveBeenCalled();
  });

  it("leaves an agent that fails out of the hand-out and still serves the others", async () => {
    const getAgent = vi.fn(async (agentId: string) => {
      if (agentId === "broken") throw new Error("broken agent");
      return { id: agentId } as never;
    });
    const deps = handOutDeps({ getAgent });

    // A caller that asked for the healthy agent is not failed by the broken one.
    await expect(createRunSlotHandOut(stubDb(["broken", "healthy"]), deps)
      .startForAgent("healthy", { attachSetupRequest: true, retryRefused: false })).resolves.toEqual([]);
    expect(deps.dispatch).toHaveBeenCalledExactlyOnceWith("healthy", expect.anything());

    // The broken agent's own caller and a pass without one get the error, so they retry.
    await expect(createRunSlotHandOut(stubDb(["broken"]), handOutDeps({ getAgent }))
      .startForAgent("broken", { attachSetupRequest: false, retryRefused: false })).rejects.toThrow("broken agent");
    await expect(createRunSlotHandOut(stubDb(["broken"]), handOutDeps({ getAgent })).handOut())
      .rejects.toThrow("broken agent");
  });
});
