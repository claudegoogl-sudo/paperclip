import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { createRunSlotHandOut, pickRunSlotCandidate, rankRunSlotCandidates, type RunSlotCandidate } from "./run-slot-handout.js";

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
    configured: false,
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
    track: () => undefined,
    ...overrides,
  };
}

describe("run slot hand-out", () => {
  it("runs through the instance that can execute any agent, whichever instance asks", async () => {
    const db = stubDb(["agent"]);
    const configured = handOutDeps({ configured: true });
    createRunSlotHandOut(db, configured);
    const bare = handOutDeps();

    await createRunSlotHandOut(db, bare).handOut({ attachSetupRequest: true });

    expect(configured.dispatch).toHaveBeenCalledWith("agent", expect.anything());
    expect(bare.dispatch).not.toHaveBeenCalled();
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
