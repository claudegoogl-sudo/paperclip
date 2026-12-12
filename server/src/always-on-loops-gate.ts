// Test-only gate for the fork's always-on loops (egress posture sweep,
// task_bridge key renewer, fork retention sweeps). Default is ON. The switch is
// honored only when it is exactly "1" AND the instance id is the maintenance
// harness id, so a stray line in a live service env file cannot turn off a
// security sweep (fail closed).
export const ALWAYS_ON_LOOPS_SWITCH_ENV = "PAPERCLIP_TEST_DISABLE_ALWAYS_ON_LOOPS";
export const ALWAYS_ON_LOOPS_HARNESS_INSTANCE_ID = "maintenance-test";

export type AlwaysOnLoopsGate = {
  /** True only when both the switch and the harness instance id are set. */
  disabled: boolean;
  /** True when the switch was set but ignored (instance id mismatch). */
  ignored: boolean;
};

export function resolveAlwaysOnLoopsGate(env: Record<string, string | undefined>): AlwaysOnLoopsGate {
  const switchSet = env[ALWAYS_ON_LOOPS_SWITCH_ENV] === "1";
  if (!switchSet) return { disabled: false, ignored: false };
  if (env.PAPERCLIP_INSTANCE_ID !== ALWAYS_ON_LOOPS_HARNESS_INSTANCE_ID) return { disabled: false, ignored: true };
  return { disabled: true, ignored: false };
}
