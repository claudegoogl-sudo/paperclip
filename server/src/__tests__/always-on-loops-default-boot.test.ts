import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { resolveAlwaysOnLoopsGate } from "../always-on-loops-gate.js";

// Default ON: the test-only switch disables the always-on loops only together
// with the maintenance harness instance id. The env file the live service reads
// is writable by the agent OS user, so the switch alone must fail closed.
describe("always-on loops gate", () => {
  it("keeps the loops ON by default", () => {
    expect(resolveAlwaysOnLoopsGate({})).toEqual({ disabled: false, ignored: false });
    expect(resolveAlwaysOnLoopsGate({ PAPERCLIP_INSTANCE_ID: "maintenance-test" })).toEqual({ disabled: false, ignored: false });
  });
  it("ignores the switch on a non-harness instance id (fail closed)", () => {
    for (const instance of [undefined, "", "default", "maintenance-test2", "Maintenance-Test"]) {
      expect(resolveAlwaysOnLoopsGate({ PAPERCLIP_TEST_DISABLE_ALWAYS_ON_LOOPS: "1", PAPERCLIP_INSTANCE_ID: instance }))
        .toEqual({ disabled: false, ignored: true });
    }
  });
  it("turns the loops off only with switch \"1\" AND the harness instance id", () => {
    expect(resolveAlwaysOnLoopsGate({ PAPERCLIP_TEST_DISABLE_ALWAYS_ON_LOOPS: "1", PAPERCLIP_INSTANCE_ID: "maintenance-test" }))
      .toEqual({ disabled: true, ignored: false });
  });
  it("treats any other switch value as unset", () => {
    for (const value of ["0", "true", "yes", " 1", "1 ", ""]) {
      expect(resolveAlwaysOnLoopsGate({ PAPERCLIP_TEST_DISABLE_ALWAYS_ON_LOOPS: value, PAPERCLIP_INSTANCE_ID: "maintenance-test" }))
        .toEqual({ disabled: false, ignored: false });
    }
  });
});

describe("always-on loops wiring in index.ts", () => {
  const src = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
  it("routes both loops through the gate function", () => {
    expect(src).toContain("resolveAlwaysOnLoopsGate(process.env)");
    expect(src).not.toContain('process.env.PAPERCLIP_TEST_DISABLE_ALWAYS_ON_LOOPS === "1"');
    expect(src).toMatch(/else \{\s*startEgressPostureSweep\(/);
    expect(src).toContain("if (!alwaysOnLoopsDisabledForTest) startTaskBridgeRenewalSweep(db as any);");
  });
  it("does not set the switch anywhere outside test helpers", () => {
    expect(src).not.toMatch(/PAPERCLIP_TEST_DISABLE_ALWAYS_ON_LOOPS\s*=\s*["']1/);
  });
});
