/**
 * Allow-list for `issues.assigneeAdapterOverrides.adapterConfig`.
 *
 * A task override is merged over the assignee's adapter config for that task's
 * runs. Only the keys below can be set per task; every other adapter setting
 * belongs to the agent configuration.
 */
import { badRequest, forbidden } from "../errors.js";
import { logger } from "../middleware/logger.js";

/** Keys that any actor may set. Values are short strings (model and effort names). */
export const TASK_ADAPTER_OVERRIDE_KEYS: ReadonlySet<string> = new Set([
  "model",
  "thinking",
  "effort",
  "modelReasoningEffort",
  "reasoningEffort",
  "variant",
]);

export const TASK_ADAPTER_OVERRIDE_MAX_VALUE_LENGTH = 200;

const PATH_PREFIX = "assigneeAdapterOverrides";
const CONTROL_CHARACTER = /\p{Cc}/u;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * A task value that can reach a command line: no control character, and no
 * leading "-" (also after whitespace, which readers trim) that would read as a
 * flag.
 */
export function isSafeTaskArgument(value: unknown): value is string {
  return typeof value === "string"
    && !CONTROL_CHARACTER.test(value)
    && !value.trimStart().startsWith("-");
}

function isOverrideValue(key: string, value: unknown): value is string {
  if (typeof value !== "string" || value.length > TASK_ADAPTER_OVERRIDE_MAX_VALUE_LENGTH) return false;
  // Some adapters split "provider/model" and pass each part as its own argument.
  const parts = key === "model" ? value.split("/") : [value];
  return parts.every(isSafeTaskArgument);
}

/**
 * Key names are caller input: bound them before they go into an error or a log
 * line. The bound leaves room for a full setting path with its prefix.
 */
function printableKeys(keys: string[]): string[] {
  return keys.sort().slice(0, 20).map((key) => key.replace(/\p{Cc}/gu, "").slice(0, 128));
}

export function describeKeys(keys: string[]) {
  return printableKeys(keys).join(", ");
}

/**
 * Write-time check for every actor that is not a board user. Throws before
 * anything is stored: 403 for a key that is not allowed, 400 for a bad value.
 * Errors name keys only, never values.
 */
export function assertTaskAdapterOverridesAllowed(overrides: unknown): void {
  if (overrides === undefined || overrides === null) return;
  if (!isRecord(overrides)) throw badRequest(`${PATH_PREFIX} must be an object.`);

  const refused: string[] = [];
  const invalid: string[] = [];
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) continue;
    if (key === "useProjectWorkspace") {
      if (typeof value !== "boolean") invalid.push(`${PATH_PREFIX}.${key}`);
    } else if (key === "adapterConfig") {
      if (value === null) continue;
      if (!isRecord(value)) {
        invalid.push(`${PATH_PREFIX}.${key}`);
        continue;
      }
      for (const [configKey, configValue] of Object.entries(value)) {
        if (configValue === undefined) continue;
        const path = `${PATH_PREFIX}.adapterConfig.${configKey}`;
        if (!TASK_ADAPTER_OVERRIDE_KEYS.has(configKey)) refused.push(path);
        else if (!isOverrideValue(configKey, configValue)) invalid.push(path);
      }
    } else {
      refused.push(`${PATH_PREFIX}.${key}`);
    }
  }

  if (refused.length > 0) {
    throw forbidden(`Only a board user can set these task settings: ${describeKeys(refused)}.`);
  }
  if (invalid.length > 0) {
    throw badRequest(`Invalid value for task settings: ${describeKeys(invalid)}.`);
  }
}

/** Boolean switches that the board UI writes. Applied to a run, but agents and plugins cannot set them. */
const BOARD_UI_SWITCH_KEYS: ReadonlySet<string> = new Set(["chrome", "fastMode"]);

/**
 * Run-time filter for every stored row, also rows written by board users: the
 * keys above plus the boolean board switches. Dropped keys are logged by name.
 */
export function filterTaskAdapterConfigForRun(
  adapterConfig: Record<string, unknown>,
  issueId: string | null,
): Record<string, unknown> {
  const kept: Record<string, unknown> = {};
  const dropped: string[] = [];
  for (const [key, value] of Object.entries(adapterConfig)) {
    const allowed = BOARD_UI_SWITCH_KEYS.has(key)
      ? typeof value === "boolean"
      : TASK_ADAPTER_OVERRIDE_KEYS.has(key) && isOverrideValue(key, value);
    if (allowed) kept[key] = value;
    else dropped.push(key);
  }
  if (dropped.length > 0) {
    logger.warn(
      { issueId, droppedKeys: printableKeys(dropped) },
      "Task adapter override keys outside the allow-list were not applied",
    );
  }
  return kept;
}
