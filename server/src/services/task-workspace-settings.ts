/**
 * Allow-list for `issues.executionWorkspaceSettings`, the per-task workspace
 * settings. An agent or plugin can choose the mode and the git refs of a task
 * workspace. Every other setting (paths, commands, runtime services, network
 * access, environment) is a board decision.
 *
 * There is no run-time filter: board users set the other keys on purpose.
 */
import { badRequest, forbidden } from "../errors.js";
import { describeKeys, isRecord, isSafeTaskArgument } from "./task-adapter-overrides.js";

const PATH_PREFIX = "executionWorkspaceSettings";
const STRATEGY_KEY = "workspaceStrategy";

type ValueCheck = (value: unknown) => boolean;

const isString: ValueCheck = (value) => typeof value === "string";

// Maps, not object literals: a key like "constructor" must not match.
const SETTING_CHECKS: ReadonlyMap<string, ValueCheck> = new Map([
  ["mode", isString],
  ["sharedWorkspaceConcurrency", isString],
]);

const STRATEGY_CHECKS: ReadonlyMap<string, ValueCheck> = new Map([
  ["type", isString],
  ["baseRef", isSafeTaskArgument],
  ["branchTemplate", isSafeTaskArgument],
  ["existingBranch", isSafeTaskArgument],
]);

/**
 * Write-time check for every actor that is not a board user. Throws before
 * anything is stored: 403 for a key that is not allowed, 400 for a bad value.
 * `null` clears the settings or one allowed key. Errors name keys only, never
 * values.
 */
export function assertTaskWorkspaceSettingsAllowed(settings: unknown): void {
  if (settings === undefined || settings === null) return;
  if (!isRecord(settings)) throw badRequest(`${PATH_PREFIX} must be an object.`);

  const refused: string[] = [];
  const invalid: string[] = [];
  const check = (entries: Record<string, unknown>, checks: ReadonlyMap<string, ValueCheck>, prefix: string) => {
    for (const [key, value] of Object.entries(entries)) {
      if (value === undefined) continue;
      const isValid = checks.get(key);
      if (!isValid) refused.push(`${prefix}.${key}`);
      else if (value !== null && !isValid(value)) invalid.push(`${prefix}.${key}`);
    }
  };

  const { [STRATEGY_KEY]: strategy, ...rest } = settings;
  check(rest, SETTING_CHECKS, PATH_PREFIX);
  if (isRecord(strategy)) check(strategy, STRATEGY_CHECKS, `${PATH_PREFIX}.${STRATEGY_KEY}`);
  else if (strategy !== undefined && strategy !== null) invalid.push(`${PATH_PREFIX}.${STRATEGY_KEY}`);

  if (refused.length > 0) {
    throw forbidden(`Only a board user can set these task settings: ${describeKeys(refused)}.`);
  }
  if (invalid.length > 0) {
    throw badRequest(`Invalid value for task settings: ${describeKeys(invalid)}.`);
  }
}
