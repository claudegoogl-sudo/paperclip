import { afterEach, describe, expect, it, vi } from "vitest";
import { installDatabaseWorkSignals } from "../../../packages/db/src/work-signals.js";
import { registerActivityGatedWork, type ActivityGatedRunResult } from "../services/activity-gated-work.js";
import { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";
import { DELIVERY_QUEUES } from "../services/delivery-work-notifications.js";
import { beginIdleTrackedWork, idleWorkSnapshot } from "../services/task-admission.js";

const coordinators: ReturnType<typeof createDeliveryWorkCoordinator>[] = [];
afterEach(async () => {
  for (const coordinator of coordinators.splice(0)) await coordinator.stop();
  vi.useRealTimers();
});
const intervalMs = 15 * 60_000;
function setup() {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-12T12:00:00Z"));
  const execute = vi.fn(async () => []);
  const owner = installDatabaseWorkSignals({ execute, transaction: vi.fn() });
  const canRun = vi.fn(() => true), canReconcile = vi.fn(() => true);
  const coordinator = createDeliveryWorkCoordinator({ owner, canRun, canReconcile, onError: vi.fn() });
  coordinators.push(coordinator);
  const run = vi.fn(async (): Promise<ActivityGatedRunResult> => ({}));
  const onError = vi.fn();
  return { coordinator, execute, canRun, canReconcile, run, onError };
}
/** One unit of tracked server work: a request, a heartbeat, other delivery work. */
async function activity() {
  const finish = beginIdleTrackedWork();
  await vi.advanceTimersByTimeAsync(0);
  finish();
  await vi.advanceTimersByTimeAsync(0);
}
const register = (s: ReturnType<typeof setup>, extra: object = {}) =>
  registerActivityGatedWork(s.coordinator, DELIVERY_QUEUES.egressPostureSweep, { intervalMs, run: s.run, onError: s.onError, ...extra });

describe("activity gated work", () => {
  it("runs once at startup and then stays silent for as long as the server is idle", async () => {
    const s = setup();
    const worker = register(s);
    await worker.ready;
    expect(s.run).toHaveBeenCalledOnce();
    // Eight hours with no tracked work: no run, no query, no timer, no idle hold.
    await vi.advanceTimersByTimeAsync(8 * 60 * 60_000);
    expect(s.run).toHaveBeenCalledOnce();
    expect(s.execute).not.toHaveBeenCalled();
    expect(s.coordinator.nextWakeAt()).toBeNull();
    expect(idleWorkSnapshot().active).toBe(0);
    await worker.stop();
  });

  it("does not treat a run of one sweep as activity for another sweep, so sweeps cannot keep each other alive", async () => {
    const s = setup();
    const runB = vi.fn(async (): Promise<ActivityGatedRunResult> => ({}));
    const a = register(s);
    await a.ready;
    // B starts after A's startup run is over: B's run must not make A due again.
    const b = registerActivityGatedWork(s.coordinator, DELIVERY_QUEUES.taskBridgeRenewal, { intervalMs, run: runB, onError: s.onError });
    await b.ready;
    expect(s.run).toHaveBeenCalledOnce();
    expect(runB).toHaveBeenCalledOnce();
    // Both startup runs are over and no real activity happened: eight hours of silence.
    await vi.advanceTimersByTimeAsync(8 * 60 * 60_000);
    expect(s.run).toHaveBeenCalledOnce();
    expect(runB).toHaveBeenCalledOnce();
    expect(s.coordinator.nextWakeAt()).toBeNull();
    await a.stop(); await b.stop();
  });

  it("keeps activity that arrives inside the interval and runs it when the interval ends, without more activity", async () => {
    const s = setup();
    const worker = register(s);
    await worker.ready;
    await vi.advanceTimersByTimeAsync(60_000);
    // Activity one minute after the startup run: not due yet, but not lost.
    await activity();
    await vi.advanceTimersByTimeAsync(intervalMs - 60_000 - 1);
    expect(s.run).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(s.run).toHaveBeenCalledTimes(2);
    // The kept request is consumed by that run. Nothing re-arms it: no timer, no query.
    await vi.advanceTimersByTimeAsync(8 * 60 * 60_000);
    expect(s.run).toHaveBeenCalledTimes(2);
    expect(s.execute).not.toHaveBeenCalled();
    expect(s.coordinator.nextWakeAt()).toBeNull();
    expect(idleWorkSnapshot().active).toBe(0);
    await worker.stop();
  });

  it("runs at once on activity after the interval, and a burst of activity collapses into one later run", async () => {
    const s = setup();
    const worker = register(s);
    await worker.ready;
    await vi.advanceTimersByTimeAsync(intervalMs);
    await activity();
    expect(s.run).toHaveBeenCalledTimes(2);
    for (let i = 0; i < 5; i++) await activity();
    expect(s.run).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(intervalMs);
    expect(s.run).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(8 * 60 * 60_000);
    expect(s.run).toHaveBeenCalledTimes(3);
    expect(idleWorkSnapshot().active).toBe(0);
    await worker.stop();
  });

  it("keeps activity that arrives while a run is in progress, even when the run outlasts the interval", async () => {
    const s = setup();
    let release!: () => void;
    s.run.mockImplementationOnce(() => new Promise<ActivityGatedRunResult>(resolve => { release = () => resolve({}); }));
    const worker = register(s);
    await vi.advanceTimersByTimeAsync(0);
    expect(s.run).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(intervalMs + 60_000);
    await activity();
    expect(s.run).toHaveBeenCalledOnce();
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(s.run).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(8 * 60 * 60_000);
    expect(s.run).toHaveBeenCalledTimes(2);
    await worker.stop();
  });

  it("keeps a request that arrives during drain and runs it after the drain without querying meanwhile", async () => {
    const s = setup();
    const worker = register(s);
    await worker.ready;
    await vi.advanceTimersByTimeAsync(intervalMs);
    s.canRun.mockReturnValue(false);
    await activity();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(s.run).toHaveBeenCalledOnce();
    expect(s.execute).not.toHaveBeenCalled();
    s.canRun.mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(s.run).toHaveBeenCalledTimes(2);
    await worker.stop();
  });

  it("retries a failed run without activity, with a delay that doubles per failure in a row, until it succeeds, then goes silent", async () => {
    const s = setup();
    s.run.mockRejectedValueOnce(new Error("db down")).mockRejectedValueOnce(new Error("db down"));
    const worker = register(s, { failureRetryMs: 60_000 });
    await worker.ready;
    expect(s.onError).toHaveBeenCalledOnce();
    expect(s.onError).toHaveBeenLastCalledWith(expect.any(Error), { consecutiveFailures: 1, retryInMs: 60_000 });
    await vi.advanceTimersByTimeAsync(59_000);
    expect(s.run).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(s.run).toHaveBeenCalledTimes(2);
    expect(s.onError).toHaveBeenCalledTimes(2);
    expect(s.onError).toHaveBeenLastCalledWith(expect.any(Error), { consecutiveFailures: 2, retryInMs: 120_000 });
    await vi.advanceTimersByTimeAsync(119_000);
    expect(s.run).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(s.run).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(8 * 60 * 60_000);
    expect(s.run).toHaveBeenCalledTimes(3);
    expect(s.coordinator.nextWakeAt()).toBeNull();
    await worker.stop();
  });

  it("grows the retry delay up to the cap while a run keeps failing, and starts again at the base delay after a success", async () => {
    const s = setup();
    const failures = (n: number) => { for (let i = 0; i < n; i += 1) s.run.mockRejectedValueOnce(new Error("statement timeout")); };
    // Base 5 minutes, cap 30 minutes (the interval is 15 minutes, so raise it to let the cap show).
    failures(6);
    const worker = registerActivityGatedWork(s.coordinator, DELIVERY_QUEUES.egressPostureSweep, {
      intervalMs: 60 * 60_000, run: s.run, onError: s.onError, failureRetryMs: 5 * 60_000, failureRetryMaxMs: 30 * 60_000,
    });
    await worker.ready;
    // Failure 1 at t=0 -> wait 5; failure 2 -> 10; failure 3 -> 20; failure 4 -> 30 (cap); failures 5 and 6 -> 30.
    const waits = [5, 10, 20, 30, 30, 30];
    let calls = 1;
    for (const [i, minutes] of waits.entries()) {
      expect(s.onError).toHaveBeenLastCalledWith(expect.any(Error), { consecutiveFailures: i + 1, retryInMs: minutes * 60_000 });
      await vi.advanceTimersByTimeAsync(minutes * 60_000 - 1);
      expect(s.run).toHaveBeenCalledTimes(calls);
      await vi.advanceTimersByTimeAsync(1);
      calls += 1;
      expect(s.run).toHaveBeenCalledTimes(calls);
    }
    // The seventh run succeeded (default mock). The run is reconciled: no timer.
    expect(s.coordinator.nextWakeAt()).toBeNull();
    // A new failure after that success starts again at the base delay, not at the cap.
    s.run.mockRejectedValueOnce(new Error("statement timeout"));
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    await activity();
    await vi.advanceTimersByTimeAsync(0);
    expect(s.onError).toHaveBeenLastCalledWith(expect.any(Error), { consecutiveFailures: 1, retryInMs: 5 * 60_000 });
    await worker.stop();
  });

  it("never waits longer than the interval between retries, and never shorter than the base delay", async () => {
    const s = setup();
    s.run.mockRejectedValue(new Error("down"));
    // Interval 15 minutes (see setup): the default 60 minute cap is held to the interval.
    const worker = register(s, { failureRetryMs: 5 * 60_000 });
    await worker.ready;
    for (const minutes of [5, 10, 15, 15]) {
      expect(s.onError).toHaveBeenLastCalledWith(expect.any(Error), expect.objectContaining({ retryInMs: minutes * 60_000 }));
      await vi.advanceTimersByTimeAsync(minutes * 60_000);
    }
    await worker.stop();
  });

  it("repeats a run that reports more work until the backlog is gone, then goes silent", async () => {
    const s = setup();
    s.run.mockResolvedValueOnce({ again: true }).mockResolvedValueOnce({ again: true });
    const worker = register(s, { continuationMs: 30_000 });
    await worker.ready;
    expect(s.run).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(29_000);
    expect(s.run).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(s.run).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(s.run).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(8 * 60 * 60_000);
    expect(s.run).toHaveBeenCalledTimes(3);
    expect(s.coordinator.nextWakeAt()).toBeNull();
    await worker.stop();
  });

  it("runs again at a deadline the run reports, without activity", async () => {
    const s = setup();
    const deadline = Date.now() + 2 * 60 * 60_000;
    s.run.mockResolvedValueOnce({ nextDueAt: deadline });
    const worker = register(s);
    await worker.ready;
    await vi.advanceTimersByTimeAsync(2 * 60 * 60_000 - 1);
    expect(s.run).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(s.run).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(8 * 60 * 60_000);
    expect(s.run).toHaveBeenCalledTimes(2);
    expect(s.coordinator.nextWakeAt()).toBeNull();
    await worker.stop();
  });

  it("does not move a deadline in the past into a busy loop", async () => {
    const s = setup();
    s.run.mockResolvedValueOnce({ nextDueAt: Date.now() - 1_000 }).mockResolvedValueOnce({});
    const worker = register(s, { continuationMs: 30_000 });
    await worker.ready;
    await vi.advanceTimersByTimeAsync(29_000);
    expect(s.run).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(s.run).toHaveBeenCalledTimes(2);
    await worker.stop();
  });

  it("does not run after stop", async () => {
    const s = setup();
    const worker = register(s);
    await worker.ready;
    await worker.stop();
    await vi.advanceTimersByTimeAsync(intervalMs);
    await activity();
    expect(s.run).toHaveBeenCalledOnce();
  });
});
