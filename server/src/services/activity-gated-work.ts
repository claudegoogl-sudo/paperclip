import type { createDeliveryWorkCoordinator } from "./delivery-work-coordinator.js";
import type { DeliveryQueue } from "./delivery-work-notifications.js";
import { subscribeIdleWorkStarted } from "./task-admission.js";

/** What a run reports back. A plain `void` means "reconciled, nothing more to do". */
export type ActivityGatedRunResult = {
  /** More work is left (for example a batch ceiling was reached): run again after `continuationMs`. */
  again?: boolean;
  /** Epoch ms of a deadline that exists in the data (for example a key expiry). Null or absent: none. */
  nextDueAt?: number | null;
} | void;

/**
 * Housekeeping that must not keep a quiet server awake.
 *
 * The task runs once at startup. After that it runs only when it is due. A run
 * becomes due in four ways, and in no other way:
 *  - the server does tracked work (HTTP requests, heartbeats, other delivery
 *    work): the run is due at `intervalMs` after the last run started. Activity
 *    inside the interval, or while a run is in progress, is kept and the run
 *    happens at that deadline. It is never dropped.
 *  - the run failed: it is retried after `failureRetryMs`, until it succeeds.
 *  - the run reports `again`: it is repeated after `continuationMs`, until the
 *    backlog is gone.
 *  - the run reports `nextDueAt`: a deadline that exists in the data.
 * A reconciled task holds no deadline and has no timer. A server that does
 * nothing issues no query for it, however long it idles. The delivery
 * coordinator supplies the rest of the maintenance clock: the task is paused
 * during idle drain and warm standby (a due run stays due and starts after
 * the pause), and its run is idle tracked, so the instance cannot sleep in
 * the middle of a sweep.
 *
 * Use it for sweeps that look at state which only changes when the server is
 * active. A run that is itself a deadline over a domain table should use
 * `registerDeadlineWork`.
 */
export function registerActivityGatedWork(
  coordinator: Pick<ReturnType<typeof createDeliveryWorkCoordinator>, "register">,
  queue: DeliveryQueue,
  task: {
    intervalMs: number;
    run: (signal: AbortSignal) => Promise<ActivityGatedRunResult>;
    /** Called when `run` throws. The failed run is retried after `failureRetryMs`. */
    onError?: (error: unknown) => void;
    /** Wait before a failed run is retried. Default: 5 minutes, at most `intervalMs`. */
    failureRetryMs?: number;
    /** Wait before a run that reported `again` is repeated. Default: 30 seconds, at most `intervalMs`. */
    continuationMs?: number;
    now?: () => number;
  },
) {
  const now = task.now ?? Date.now;
  const failureRetryMs = Math.min(task.failureRetryMs ?? 5 * 60_000, task.intervalMs);
  const continuationMs = Math.min(task.continuationMs ?? 30_000, task.intervalMs);
  const retryMs = 30_000;
  let lastRunAt = Number.NEGATIVE_INFINITY;
  // Epoch ms at which a run is wanted; null when reconciled. The first run is
  // the startup run.
  let dueAt: number | null = now();
  let running = false, stopped = false;
  const wanted = (at: number) => { dueAt = dueAt === null ? at : Math.min(dueAt, at); };
  const worker = coordinator.register(queue, {
    retryMs,
    pausePassiveMaintenance: true,
    // A sweep is not server activity. Without this, five sweeps would keep
    // each other running forever on an idle server.
    quietRuns: true,
    hasPending: async () => false,
    // A due run that could not start (drain, standby) stays due. The
    // coordinator retries without querying anything.
    nextRunAt: () => dueAt !== null && !running && !stopped ? dueAt : null,
    run: async signal => {
      if (stopped || running || dueAt === null || now() < dueAt) return;
      dueAt = null;
      running = true;
      lastRunAt = now();
      try {
        const result = await task.run(signal);
        if (result && result.again) wanted(now() + continuationMs);
        if (result && result.nextDueAt != null) wanted(Math.max(result.nextDueAt, now() + continuationMs));
      } catch (error) {
        wanted(now() + failureRetryMs);
        try { task.onError?.(error); } catch { /* reporting must not fail the worker */ }
      } finally {
        running = false;
      }
    },
  });
  const unsubscribe = subscribeIdleWorkStarted(() => {
    // A deadline is already held: it covers this activity. The coordinator's
    // own start of this queue lands here too, with the deadline still held.
    if (stopped || dueAt !== null) return;
    wanted(Math.max(now(), lastRunAt + task.intervalMs));
    worker.wake();
  });
  return {
    ...worker,
    async stop() {
      stopped = true;
      unsubscribe();
      await worker.stop();
    },
  };
}
