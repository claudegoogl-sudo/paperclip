import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// The egress posture sweep, the task_bridge renewer and the fork retention
// sweeps used to be bare timers that the maintenance harness had to switch off.
// They now run on the maintenance clock. This guards the wiring: no test-only
// switch exists, and every loop is registered with the delivery coordinator.
describe("always-on loops wiring in index.ts", () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
  const src = read("../index.ts");

  it("registers every loop on the delivery coordinator, not as a bare timer", () => {
    for (const register of [
      "registerEgressPostureSweepWork(db as any, deliveryWork",
      "registerTaskBridgeRenewalWork(db as any, deliveryWork)",
      "registerRunHistoryRetentionWork(",
      "registerPluginWebhookDeliveryRetentionWork(",
      "registerBoardApiKeyAuthEventRetentionWork(",
    ]) expect(src).toContain(register);
    expect(src).not.toMatch(/\bstart(EgressPostureSweep|TaskBridgeRenewalSweep|RunHistoryRetention|PluginWebhookDeliveryRetention|BoardApiKeyAuthEventRetention)\(/);
  });

  it("keeps the posture sweep and the renewer outside the heartbeat scheduler flag", () => {
    const posture = src.indexOf("registerEgressPostureSweepWork(db as any, deliveryWork");
    const renewer = src.indexOf("registerTaskBridgeRenewalWork(db as any, deliveryWork)");
    for (const at of [posture, renewer]) {
      expect(at).toBeGreaterThan(0);
      expect(src.slice(Math.max(0, at - 300), at)).not.toContain("heartbeatSchedulerEnabled");
    }
  });

  it("has no switch that turns the loops off", () => {
    expect(src).not.toContain("ALWAYS_ON_LOOPS");
    expect(read("./helpers/maintenance/server-harness.ts")).not.toContain("ALWAYS_ON_LOOPS");
  });
});
