import type { createDeliveryWorkCoordinator } from "./delivery-work-coordinator.js";
import type { DeliveryQueue } from "./delivery-work-notifications.js";
import { subscribeIdleWorkStarted } from "./task-admission.js";

/**
 * Housekeeping that must not keep a quiet server awake.
 *
 * The task runs once at startup. After that it runs only when the server does
 * tracked work (HTTP requests, heartbeats, other delivery work) and at least
 * `intervalMs` has passed since the last run started. It has no timer of its
 * own: a server that does nothing issues no query for it, however long it
 * idles. The delivery coordinator supplies the rest of the maintenance clock:
 * the task is paused during idle drain and warm standby, and its run is idle
 * tracked, so the instance cannot sleep in the middle of a sweep.
 *
 * Use it for sweeps that look at state which only changes when the server is
 * active. Do not use it for a deadline that exists in the data (use
 * `registerDeadlineWork`).
 */
export function registerActivityGatedWork(
  coordinator: Pick<ReturnType<typeof createDeliveryWorkCoordinator>, "register">,
  queue: DeliveryQueue,
  task: {
    intervalMs: number;
    run: (signal: AbortSignal) => Promise<unknown>;
    /** Called when `run` throws. The failed run is retried after `failureRetryMs`. */
    onError?: (error: unknown) => void;
    /** Minimum wait before activity re-triggers a failed run. Default: 5 minutes, at most `intervalMs`. */
    failureRetryMs?: number;
    now?: () => number;
  },
) {
  const now = task.now ?? Date.now;
  const failureRetryMs = Math.min(task.failureRetryMs ?? 5 * 60_000, task.intervalMs);
  const retryMs = 30_000;
  let lastRunAt = Number.NEGATIVE_INFINITY;
  // The first run is the startup run.
  let requested = true, running = false, stopped = false;
  const worker = coordinator.register(queue, {
    retryMs,
    pausePassiveMaintenance: true,
    hasPending: async () => false,
    // A request that arrived while the coordinator could not run (drain,
    // standby) stays due. The coordinator retries without querying anything.
    nextRunAt: () => requested && !running && !stopped ? now() : null,
    run: async signal => {
      if (stopped || !requested || running) return;
      requested = false;
      running = true;
      lastRunAt = now();
      try {
        await task.run(signal);
      } catch (error) {
        lastRunAt = now() - task.intervalMs + failureRetryMs;
        try { task.onError?.(error); } catch { /* reporting must not fail the worker */ }
      } finally {
        running = false;
      }
    },
  });
  const unsubscribe = subscribeIdleWorkStarted(() => {
    if (stopped || running || requested) return;
    if (now() - lastRunAt < task.intervalMs) return;
    requested = true;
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
