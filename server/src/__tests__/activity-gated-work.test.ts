import { afterEach, describe, expect, it, vi } from "vitest";
import { installDatabaseWorkSignals } from "../../../packages/db/src/work-signals.js";
import { registerActivityGatedWork } from "../services/activity-gated-work.js";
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
  const run = vi.fn(async (): Promise<unknown> => ({}));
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

  it("runs on activity only after the interval has passed since the last run", async () => {
    const s = setup();
    const worker = register(s);
    await worker.ready;
    await vi.advanceTimersByTimeAsync(intervalMs - 1);
    await activity();
    expect(s.run).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    await activity();
    expect(s.run).toHaveBeenCalledTimes(2);
    // Burst of activity inside the interval: no extra run, and the sweep's own
    // tracked work does not re-trigger it.
    for (let i = 0; i < 5; i++) await activity();
    expect(s.run).toHaveBeenCalledTimes(2);
    expect(idleWorkSnapshot().active).toBe(0);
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

  it("retries a failed run on the next activity after the failure delay, not the full interval", async () => {
    const s = setup();
    s.run.mockRejectedValueOnce(new Error("db down"));
    const worker = register(s, { failureRetryMs: 60_000 });
    await worker.ready;
    expect(s.onError).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(59_000);
    await activity();
    expect(s.run).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1_000);
    await activity();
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
