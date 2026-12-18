import { and, asc, eq, lte, notInArray, sql } from "drizzle-orm";
import { agentWakeupRequests, companies, issues, type Db } from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";
import { getExecutionBlocker } from "../execution-blocker.js";
import { notifyDeferredExecutionWork } from "../deferred-execution-notifications.js";

/**
 * A handoff wake (review requested, changes requested, assignment, continuation)
 * that reaches a task while the previous run's provider process is still
 * exiting. The handoff cancels the old run at once, but its process can live a
 * few seconds longer. Admission must not start the new run in that window, and
 * it must not drop the wake either: nothing re-queues a terminal skip.
 *
 * Entry point: enqueueWakeup -> deferBlockedExecution (heartbeat/queue.ts).
 * Guard: getConversationOwnershipBlocker -> `execution_owner_active`.
 * Re-dispatch: resumeDeferredHandoffWakes, called by the deferred receipt
 * worker (30 s cadence) through resumeDeferredExecutionReceipts.
 */
export const HANDOFF_WAIT_KIND = "handoff_owner_active";
export const HANDOFF_WAKE_MAX_WAIT_MS = 15 * 60_000;
export const HANDOFF_WAKE_RECHECK_MS = 30_000;
const DEFERRED_WAKE_CONTEXT_KEY = "_paperclipWakeContext";
const HANDOFF_WAKE_REASONS: ReadonlySet<string> = new Set([
  "execution_review_requested",
  "execution_approval_requested",
  "execution_changes_requested",
  "issue_assigned",
  "issue_continuation_needed",
]);

type WakeRow = typeof agentWakeupRequests.$inferSelect;

/** Only a live process or lease of the previous owner is a temporary gate. */
export function isDeferrableHandoffWake(reason: string | null | undefined, cause: string): boolean {
  return cause === "execution_owner_active" && typeof reason === "string" && HANDOFF_WAKE_REASONS.has(reason);
}

function readObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/**
 * Save the wake as a deferred receipt instead of a terminal skip. The caller
 * holds the company-scoped issue row lock. A repeat of the same handoff while
 * the receipt waits merges into it, so the task owes the agent one run.
 */
export async function saveDeferredHandoffWake(
  tx: Db,
  input: {
    request: Omit<typeof agentWakeupRequests.$inferInsert, "status" | "payload" | "error">;
    issueId: string;
    payload: Record<string, unknown>;
    condition: Record<string, unknown>;
    blocker: { cause: string; runId?: string | null; nextAction: string };
    /** The caller's task-state guard: re-applied when the wake is re-dispatched. */
    issueStateGuard?: { statuses: readonly string[]; assigneeAgentId: string | null } | null;
    now?: Date;
  },
): Promise<{ created: boolean; id: string }> {
  const now = input.now ?? new Date();
  const [existing] = await tx.select().from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.companyId, input.request.companyId),
    eq(agentWakeupRequests.agentId, input.request.agentId),
    eq(agentWakeupRequests.status, "deferred_issue_execution"),
    eq(agentWakeupRequests.reason, input.request.reason ?? ""),
    sql`${agentWakeupRequests.payload}->>'issueId' = ${input.issueId}`,
    sql`${agentWakeupRequests.payload}->'executionWait'->>'kind' = ${HANDOFF_WAIT_KIND}`,
  )).orderBy(asc(agentWakeupRequests.requestedAt)).limit(1).for("update");
  const firstDeferredAt = readObject(existing?.payload?.executionWait).firstDeferredAt;
  const executionWait = {
    ...input.condition,
    kind: HANDOFF_WAIT_KIND,
    cause: input.blocker.cause,
    blockerRunId: input.blocker.runId ?? null,
    ...(input.issueStateGuard
      ? { issueStateGuard: { statuses: [...input.issueStateGuard.statuses], assigneeAgentId: input.issueStateGuard.assigneeAgentId } }
      : {}),
    firstDeferredAt: typeof firstDeferredAt === "string" ? firstDeferredAt : now.toISOString(),
  };
  const payload = { ...input.payload, issueId: input.issueId, executionWait };
  await notifyDeferredExecutionWork(tx, { companyId: input.request.companyId });
  if (existing) {
    await tx.update(agentWakeupRequests).set({
      payload, error: input.blocker.nextAction, updatedAt: now,
      coalescedCount: sql`${agentWakeupRequests.coalescedCount} + 1`,
    }).where(eq(agentWakeupRequests.id, existing.id));
    return { created: false, id: existing.id };
  }
  const [row] = await tx.insert(agentWakeupRequests).values({
    ...input.request, payload, error: input.blocker.nextAction, status: "deferred_issue_execution",
  }).returning({ id: agentWakeupRequests.id });
  return { created: true, id: row!.id };
}

type EnqueueWakeup = (agentId: string, opts: Record<string, unknown>) => Promise<{ id: string } | null>;

async function settleReceipt(db: Db, wake: WakeRow, patch: Partial<typeof agentWakeupRequests.$inferInsert>) {
  await db.update(agentWakeupRequests).set({ finishedAt: new Date(), updatedAt: new Date(), ...patch }).where(and(
    eq(agentWakeupRequests.id, wake.id), eq(agentWakeupRequests.status, "deferred_issue_execution"),
  ));
}

/**
 * Re-dispatch saved handoff wakes whose gate cleared. One pass claims a receipt
 * by moving its update time, so two workers never resume the same receipt. The
 * wake goes back through normal admission, which reads the gate again under the
 * issue lock: a live process of the previous owner still blocks it there.
 * A gate that never clears ends in a visible `skipped` receipt with its reason.
 */
export async function resumeDeferredHandoffWakes(
  db: Db,
  enqueueWakeup: EnqueueWakeup,
  scope: { companyId?: string; requestId?: string; onError?: (error: unknown) => void } = {},
  now: Date = new Date(),
): Promise<{ resumed: number; expired: number; closed: number }> {
  const result = { resumed: 0, expired: 0, closed: 0 };
  const due = await db.select({ wake: agentWakeupRequests }).from(agentWakeupRequests)
    .innerJoin(companies, and(eq(companies.id, agentWakeupRequests.companyId), eq(companies.status, "active")))
    .where(and(
      scope.companyId ? eq(agentWakeupRequests.companyId, scope.companyId) : undefined,
      scope.requestId ? eq(agentWakeupRequests.id, scope.requestId) : undefined,
      eq(agentWakeupRequests.status, "deferred_issue_execution"),
      sql`${agentWakeupRequests.payload}->'executionWait'->>'kind' = ${HANDOFF_WAIT_KIND}`,
      lte(agentWakeupRequests.updatedAt, new Date(now.getTime() - HANDOFF_WAKE_RECHECK_MS)),
    )).orderBy(asc(agentWakeupRequests.updatedAt)).limit(50);
  for (const { wake: candidate } of due) {
    // Advance the cursor before any work, so one damaged receipt cannot starve
    // the others, and so a concurrent pass skips this receipt.
    const [wake] = await db.update(agentWakeupRequests).set({ updatedAt: now }).where(and(
      eq(agentWakeupRequests.id, candidate.id), eq(agentWakeupRequests.companyId, candidate.companyId),
      eq(agentWakeupRequests.status, "deferred_issue_execution"),
      lte(agentWakeupRequests.updatedAt, new Date(now.getTime() - HANDOFF_WAKE_RECHECK_MS)),
    )).returning();
    if (!wake) continue;
    try {
      const issueId = typeof wake.payload?.issueId === "string" ? wake.payload.issueId : null;
      if (!issueId) { await settleReceipt(db, wake, { status: "cancelled", error: "Saved handoff wake has no task" }); result.closed++; continue; }
      const [issue] = await db.select({ status: issues.status, hiddenAt: issues.hiddenAt }).from(issues).where(and(
        eq(issues.companyId, wake.companyId), eq(issues.id, issueId), notInArray(issues.status, ["done", "cancelled"]),
      ));
      if (!issue || issue.hiddenAt) {
        await settleReceipt(db, wake, { status: "cancelled", error: "The task was closed before the previous provider process stopped" });
        result.closed++; continue;
      }
      const wait = readObject(wake.payload?.executionWait);
      const blocker = await getExecutionBlocker(db, wake.companyId, issueId);
      if (blocker) {
        const since = typeof wait.firstDeferredAt === "string" ? Date.parse(wait.firstDeferredAt) : wake.requestedAt.getTime();
        if (now.getTime() - (Number.isFinite(since) ? since : wake.requestedAt.getTime()) >= HANDOFF_WAKE_MAX_WAIT_MS) {
          const minutes = Math.round(HANDOFF_WAKE_MAX_WAIT_MS / 60_000);
          await settleReceipt(db, wake, { status: "skipped", reason: "execution_reconciliation_required",
            error: `${blocker.nextAction} Gave up re-dispatching this wake after ${minutes} minutes.` });
          logger.warn({ requestId: wake.id, issueId, agentId: wake.agentId, blockerRunId: blocker.runId, cause: blocker.cause },
            "handoff wake expired while the previous execution still held the task");
          result.expired++;
        }
        continue;
      }
      const { executionWait: _wait, [DEFERRED_WAKE_CONTEXT_KEY]: context, ...payload } = readObject(wake.payload);
      const run = await enqueueWakeup(wake.agentId, {
        source: wake.source, triggerDetail: wake.triggerDetail, reason: wake.reason ?? undefined,
        payload, contextSnapshot: readObject(context),
        ...(wait.issueStateGuard ? { issueStateGuard: wait.issueStateGuard } : {}),
        requestedByActorType: wake.requestedByActorType ?? undefined,
        requestedByActorId: wake.requestedByActorId ?? undefined,
      });
      if (run) {
        await settleReceipt(db, wake, { status: "coalesced", runId: run.id, error: null });
        result.resumed++;
      } else if (!(await getExecutionBlocker(db, wake.companyId, issueId))) {
        // Admission answered without a run and wrote its own receipt (a skip
        // with its reason, or a coalesced run). This copy has nothing left to do.
        await settleReceipt(db, wake, { status: "cancelled", error: "Re-dispatched without a new run; see the newer wake request" });
        result.closed++;
      }
    } catch (error) {
      scope.onError?.(error);
      logger.warn({ err: error, requestId: wake.id }, "a saved handoff wake could not be re-dispatched");
    }
  }
  return result;
}
