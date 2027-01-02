import { AsyncLocalStorage } from "node:async_hooks";
import { and, eq, gte, inArray, sql } from "drizzle-orm";
import { agents, companies, heartbeatRuns, issues, type Db } from "@paperclipai/db";
import { parseObject } from "../../adapters/utils.js";
import { logger } from "../../middleware/logger.js";
import { startupQueuedRunPassOutstanding } from "../../startup-recovery-state.js";
import { dispatchForAgent } from "../agent-start-lock.js";
import { shouldCancelRunsForNonInvokableAgent, type AgentInvokability } from "../agent-invokability.js";
import {
  OLDEST_DISPATCH_SHARE,
  hasQueuedRunAged,
  isPersonRequestedRun,
  type QueuedRunDispatchFacts,
} from "./queued-run-dispatch-order.js";
import { queuedRunDispatchFacts, type QueuedRunDispatchRun } from "./queued-run-line.js";

/**
 * Fork: the ranked hand-out of free host run slots.
 *
 * The host-wide ceiling leaves agents waiting with queued runs. Without this, the agent whose
 * run just ended (or that was woken last) took the free slot back. Every dispatch request made
 * while another agent has queued work goes through here, and the slots are given out in this
 * order, read from the database so that every service instance sees the same waiting agents:
 *
 *  1. agents with a run a person waits on;
 *  2. then agents running nothing, then the agent whose run just ended, then busy agents;
 *  3. then the oldest queued run;
 *  4. but at least 1 of 4 hand-outs goes to the agent with the oldest run that has waited
 *     past the aging bound.
 *
 * One agent gets at most one slot per round. An agent that claims nothing is passed over. Which
 * of its runs starts stays the choice of the agent's own dispatch pass.
 *
 * Until the startup queued-run pass has finished, a dispatch request starts only its own agent:
 * other agents' queued runs may still wait on restart recovery.
 */

type AgentRow = typeof agents.$inferSelect;
type HeartbeatRun = typeof heartbeatRuns.$inferSelect;

export type RunSlotRequest = { attachSetupRequest: boolean; retryRefused: boolean };

type IssueRow = { id: string; status: string; priority: string | null; updatedAt: Date; executionRunId: string | null;
  createdByUserId: string | null };

type HandOutRequest = RunSlotRequest & {
  /** Agents whose caller asked for the hand-out; a refusal for lack of a slot is recorded for them. */
  requested: ReadonlySet<string>;
  /** Restricts the hand-out to these agents (startup dispatch). */
  only: ReadonlySet<string> | null;
};

export type RunSlotCandidate = {
  agentId: string;
  companyId: string;
  personWaiting: boolean;
  /** 0: runs nothing; 1: its run just ended; 2: already runs something; 3: nothing ready. */
  tier: 0 | 1 | 2 | 3;
  oldestQueuedAt: number;
  /** Creation time of its oldest ready run that waited past the aging bound, or null. */
  agedSince: number | null;
};

export function rankRunSlotCandidates(candidates: readonly RunSlotCandidate[]) {
  return [...candidates].sort((left, right) =>
    Number(right.personWaiting) - Number(left.personWaiting)
    || left.tier - right.tier
    || left.oldestQueuedAt - right.oldestQueuedAt);
}

/** The next agent to offer a slot to. `agedShare`: it is picked for its old run, not its rank. */
export function pickRunSlotCandidate(ranked: readonly RunSlotCandidate[], handOutsSinceAged: number) {
  if (handOutsSinceAged >= OLDEST_DISPATCH_SHARE - 1) {
    let oldest: RunSlotCandidate | null = null;
    for (const candidate of ranked) {
      if (candidate.agedSince !== null && (!oldest || candidate.agedSince < oldest.agedSince!)) oldest = candidate;
    }
    if (oldest) return { candidate: oldest, agedShare: true };
  }
  return { candidate: ranked[0]!, agedShare: false };
}

export function runSlotCandidate(agent: Pick<AgentRow, "id" | "companyId">, facts: readonly QueuedRunDispatchFacts[],
  input: { runningCount: number; justEnded: boolean; now: Date }): RunSlotCandidate {
  const ready = facts.filter(run => run.readinessRank < 3);
  const oldest = (runs: readonly QueuedRunDispatchFacts[]) => Math.min(...runs.map(run => run.createdAt.getTime()));
  const aged = ready.filter(run => !run.shareDeferred && hasQueuedRunAged(run, input.now));
  return {
    agentId: agent.id,
    companyId: agent.companyId,
    personWaiting: ready.some(run => isPersonRequestedRun(run) || run.personTask),
    tier: ready.length === 0 ? 3 : input.justEnded ? 1 : input.runningCount === 0 ? 0 : 2,
    oldestQueuedAt: oldest(ready.length ? ready : facts),
    agedSince: aged.length ? oldest(aged) : null,
  };
}

// Set while a dispatch pass runs, its post-pass effects included. A hand-out awaits dispatch
// passes, so a request made from inside one must not wait for the hand-out.
const insideDispatchPass = new AsyncLocalStorage<true>();
export const runInDispatchPass = <T>(fn: () => T): T => insideDispatchPass.run(true, fn);
export const outsideDispatchPass = <T>(fn: () => T): T => insideDispatchPass.exit(fn);

// Hand-outs run one at a time in this process, across service instances. The key shares the
// per-agent coalescing: a request made during a hand-out joins the one follow-up hand-out.
const HAND_OUT_KEY = "host:run-slot-hand-out";
// What happened while a caller waited. A request that joins the follow-up hand-out still sees
// what the running one did for its agent.
type Outcome = { claimed: HeartbeatRun[]; errors: Map<string, unknown> };
const waitingCallers = new Set<Outcome>();
// A hand-out starts other agents' runs. A server names one instance for that (the one that can
// execute any agent's run); with none named, the instance that asks runs the hand-out.
type HandOutPass = (request: HandOutRequest, signal: AbortSignal) => Promise<void>;
const ownerPassByDb = new WeakMap<Db, HandOutPass>();
const handOutsSinceAgedByDb = new WeakMap<Db, number>();

export function createRunSlotHandOut<R extends QueuedRunDispatchRun>(db: Db, deps: {
  /** True for the one instance of a server that runs the hand-outs of all instances. */
  ownsHandOut: boolean;
  /** False while this server starts no runs (shutdown, task drain). */
  isOpen: () => Promise<boolean>;
  /** A usage-limit park or an instance admission hold: nothing starts. */
  isBlocked: () => Promise<boolean>;
  dispatch: (agentId: string, request: RunSlotRequest & { maxClaims?: number }) => Promise<HeartbeatRun[]>;
  probeSlots: () => Promise<{ free: number; details: Record<string, unknown> }>;
  recordDeferral: (agentId: string, details: Record<string, unknown>) => void;
  getAgent: (agentId: string) => Promise<AgentRow | null>;
  getAgentInvokability: (agent: AgentRow) => Promise<AgentInvokability>;
  maxConcurrentRuns: (agent: AgentRow) => number;
  getCutoff: () => Promise<Date | null>;
  listQueuedRuns: (agentId: string, cutoff: Date | null) => Promise<R[]>;
  listDependencyReadiness: (companyId: string, runs: R[]) => Promise<Map<string, { isDependencyReady: boolean }>>;
  /** Whether the claim gate lets this run start although its task's dependencies are blocked. */
  mayRunWhileBlocked: (run: R) => Promise<boolean>;
  /** What the agent's own pass knows about refused claims of this run. */
  claimRefusal: (run: R, issueById: Map<string, IssueRow>) => { backedOff: boolean; shareDeferred: boolean };
  track: (promise: Promise<void>) => void;
}) {
  const queuedIn = (cutoff: Date | null) => and(
    eq(heartbeatRuns.status, "queued"),
    eq(companies.status, "active"),
    cutoff ? gte(heartbeatRuns.createdAt, cutoff) : undefined,
  );

  async function anotherAgentWaits(agentId: string) {
    const rows = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
      .innerJoin(companies, eq(companies.id, heartbeatRuns.companyId))
      .where(and(queuedIn(await deps.getCutoff()), sql`${heartbeatRuns.agentId} <> ${agentId}`))
      .limit(1);
    return rows.length > 0;
  }

  async function lastEndedAgentId() {
    const rows = await db.execute<{ agent_id: string }>(sql`
      select latest.agent_id from ${companies} c
      cross join lateral (
        select r.agent_id, r.finished_at from ${heartbeatRuns} r
        where r.company_id = c.id and r.finished_at is not null and r.started_at is not null
        order by r.finished_at desc nulls last limit 1
      ) latest
      where c.status = 'active'
      order by latest.finished_at desc limit 1`);
    return [...rows][0]?.agent_id ?? null;
  }

  type OnAgentError = (agentId: string, err: unknown) => void;

  /** Agents with queued runs: the ones that can be offered a slot, and the non-invokable ones. */
  async function waitingAgents(only: ReadonlySet<string> | null, cutoff: Date | null, onError: OnAgentError) {
    const rows = await db.selectDistinct({ agentId: heartbeatRuns.agentId }).from(heartbeatRuns)
      .innerJoin(companies, eq(companies.id, heartbeatRuns.companyId))
      .where(queuedIn(cutoff));
    const running = await db.select({ agentId: heartbeatRuns.agentId, count: sql<number>`count(*)` })
      .from(heartbeatRuns).where(eq(heartbeatRuns.status, "running")).groupBy(heartbeatRuns.agentId);
    const runningByAgent = new Map(running.map(row => [row.agentId, Number(row.count)]));
    const waiting: Array<{ agent: AgentRow; runningCount: number }> = [];
    const blocked: Array<{ agentId: string; cancel: boolean }> = [];
    for (const { agentId } of rows) {
      if (only && !only.has(agentId)) continue;
      try {
        const agent = await deps.getAgent(agentId);
        if (!agent) continue;
        const invokability = await deps.getAgentInvokability(agent);
        if (!invokability.invokable) {
          blocked.push({ agentId, cancel: shouldCancelRunsForNonInvokableAgent(invokability) });
          continue;
        }
        const runningCount = runningByAgent.get(agentId) ?? 0;
        if (runningCount < deps.maxConcurrentRuns(agent)) waiting.push({ agent, runningCount });
      } catch (err) {
        onError(agentId, err);
      }
    }
    return { waiting, blocked };
  }

  async function rankWaiting(waiting: Array<{ agent: AgentRow; runningCount: number }>, cutoff: Date | null,
    onError: OnAgentError) {
    const endedAgentId = await lastEndedAgentId();
    const now = new Date();
    const candidates: RunSlotCandidate[] = [];
    for (const { agent, runningCount } of waiting) {
      try {
        const queuedRuns = await deps.listQueuedRuns(agent.id, cutoff);
        if (queuedRuns.length === 0) continue;
        const dependencyReadiness = await deps.listDependencyReadiness(agent.companyId, queuedRuns);
        const issueIds = [...new Set(queuedRuns.flatMap(run => {
          const issueId = parseObject(run.contextSnapshot).issueId;
          return typeof issueId === "string" && issueId ? [issueId] : [];
        }))];
        const issueRows = issueIds.length
          ? await db.select({ id: issues.id, status: issues.status, priority: issues.priority, updatedAt: issues.updatedAt,
            executionRunId: issues.executionRunId, createdByUserId: issues.createdByUserId }).from(issues)
            .where(and(eq(issues.companyId, agent.companyId), inArray(issues.id, issueIds)))
          : [];
        const issueById = new Map(issueRows.map(row => [row.id, row]));
        const { facts } = await queuedRunDispatchFacts(db, { agent, queuedRuns, dependencyReadiness, issueById, now,
          checkPersonOrigin: true });
        // A blocked run that the claim gate lets run (a person's answer, for one) is ready for the rank.
        const permitted = new Set<string>();
        for (const entry of facts) {
          if (entry.readinessRank === 3 && await deps.mayRunWhileBlocked(entry.run)) permitted.add(entry.id);
        }
        // A run whose claim is backed off cannot lift its agent's rank: it ranks as not ready.
        const ranked = facts.map(entry => {
          const refusal = deps.claimRefusal(entry.run, issueById);
          return { ...entry, shareDeferred: refusal.shareDeferred,
            readinessRank: refusal.backedOff ? 3 : permitted.has(entry.id) ? 1 : entry.readinessRank };
        });
        candidates.push(runSlotCandidate(agent, ranked, { runningCount, justEnded: agent.id === endedAgentId, now }));
      } catch (err) {
        onError(agent.id, err);
      }
    }
    return rankRunSlotCandidates(candidates);
  }

  async function runHandOut(request: HandOutRequest, signal: AbortSignal) {
    if (!await deps.isOpen() || await deps.isBlocked()) return;
    // One agent's failure does not stop the hand-out; each caller decides whether it is its own.
    const onError = (agentId: string, err: unknown) => {
      for (const caller of waitingCallers) caller.errors.set(agentId, err);
      logger.warn({ err, agentId }, "an agent was left out of the run slot hand-out after an error");
    };
    const deferred = new Set<string>();
    const recordDeferrals = (agents: Array<{ agentId: string; companyId: string }>, details: Record<string, unknown>) => {
      for (const { agentId, companyId } of agents) {
        // A periodic pass has no requester and stays silent while the host is full.
        if (!request.requested.has(agentId) || deferred.has(agentId)) continue;
        deferred.add(agentId);
        deps.recordDeferral(agentId, { companyId, path: "hand_out", ...details });
      }
    };
    const offer = async (agentId: string, maxClaims?: number) => {
      try {
        return await deps.dispatch(agentId, { attachSetupRequest: request.attachSetupRequest,
          retryRefused: request.retryRefused, maxClaims });
      } catch (err) {
        onError(agentId, err);
        return [];
      }
    };
    for (let round = 0; !signal.aborted; round += 1) {
      const cutoff = await deps.getCutoff();
      const { waiting, blocked } = await waitingAgents(request.only, cutoff, onError);
      // Their pass claims nothing: it attaches the setup request and cancels runs that can never start.
      if (round === 0) {
        for (const { agentId, cancel } of blocked) {
          if (cancel || request.attachSetupRequest) await offer(agentId);
        }
      }
      if (waiting.length === 0) break;
      const slots = await deps.probeSlots();
      if (slots.free <= 0) {
        if (round === 0) {
          recordDeferrals(waiting.map(({ agent }) => ({ agentId: agent.id, companyId: agent.companyId })), slots.details);
        }
        break;
      }
      let remaining = await rankWaiting(waiting, cutoff, onError);
      let claimedInRound = false;
      while (remaining.length && !signal.aborted) {
        const left = await deps.probeSlots();
        if (left.free <= 0) {
          if (round === 0) recordDeferrals(remaining, left.details);
          break;
        }
        const sinceAged = handOutsSinceAgedByDb.get(db) ?? 0;
        const { candidate, agedShare } = pickRunSlotCandidate(remaining, sinceAged);
        const agedSince = remaining.flatMap(entry => entry.agedSince ?? []);
        remaining = remaining.filter(entry => entry !== candidate);
        const claimed = await offer(candidate.agentId, 1);
        if (claimed.length === 0) continue;
        claimedInRound = true;
        for (const caller of waitingCallers) caller.claimed.push(...claimed);
        const served = agedShare || agedSince.length === 0
          || claimed.some(run => run.createdAt.getTime() <= Math.min(...agedSince));
        handOutsSinceAgedByDb.set(db, served ? 0 : sinceAged + 1);
        for (const run of claimed) {
          logger.info({ runId: run.id, agentId: run.agentId, companyId: run.companyId,
            queuedForMs: Date.now() - run.createdAt.getTime(), agedShare, personWaiting: candidate.personWaiting,
            tier: candidate.tier, otherWaitingAgents: remaining.length },
          "host run slot handed out");
        }
      }
      if (!claimedInRound) break;
    }
  }

  if (deps.ownsHandOut) ownerPassByDb.set(db, runHandOut);

  async function requestHandOut(request: Partial<HandOutRequest>) {
    const outcome: Outcome = { claimed: [], errors: new Map() };
    waitingCallers.add(outcome);
    try {
      await dispatchForAgent<HandOutRequest, void>(HAND_OUT_KEY, {
        request: { attachSetupRequest: false, retryRefused: false, requested: new Set(), only: null, ...request },
        idle: undefined,
        merge: (current, next) => ({
          attachSetupRequest: current.attachSetupRequest || next.attachSetupRequest,
          retryRefused: current.retryRefused || next.retryRefused,
          requested: new Set([...current.requested, ...next.requested]),
          only: current.only && next.only ? new Set([...current.only, ...next.only]) : null,
        }),
        run: async (merged, signal) => ({ value: await (ownerPassByDb.get(db) ?? runHandOut)(merged, signal) }),
        track: deps.track,
      });
      return outcome;
    } finally {
      waitingCallers.delete(outcome);
    }
  }

  /**
   * Gives out the free slots in rank order, for a caller that is not one agent. Returns the runs
   * claimed while it waited; an agent's error is rethrown, so the caller retries.
   */
  async function handOut(request: Partial<HandOutRequest> = {}) {
    const { claimed, errors } = await requestHandOut(request);
    if (errors.size > 0) throw errors.values().next().value;
    return claimed;
  }

  /**
   * A dispatch request for one agent. With no other agent waiting it is that agent's own pass;
   * otherwise the free slots go out in rank order and only this agent's claims are returned.
   */
  async function startForAgent(agentId: string, request: RunSlotRequest): Promise<HeartbeatRun[]> {
    if (!await deps.isOpen()) return [];
    if (startupQueuedRunPassOutstanding() || !await anotherAgentWaits(agentId)) return deps.dispatch(agentId, request);
    const pending = requestHandOut({ ...request, requested: new Set([agentId]) });
    if (insideDispatchPass.getStore()) {
      void pending.catch(err => logger.warn({ err, agentId }, "run slot hand-out failed"));
      return [];
    }
    const { claimed, errors } = await pending;
    if (errors.has(agentId)) throw errors.get(agentId);
    return claimed.filter(run => run.agentId === agentId);
  }

  return {
    handOut,
    startForAgent(agentId: string, request: RunSlotRequest) {
      const pending = startForAgent(agentId, request);
      // Tracked from the request on, so a drain waits for it before the dispatch pass exists.
      deps.track(pending.then(() => undefined, () => undefined));
      return pending;
    },
  };
}
