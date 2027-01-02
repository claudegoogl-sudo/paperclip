import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { agents, type Db } from "@paperclipai/db";
import { readConfigFile } from "../config-file.js";
import { HttpError, unprocessable } from "../errors.js";
import { logger } from "../middleware/logger.js";
import {
  expandHomePrefix,
  resolveDefaultBackupDir,
  resolveDefaultEmbeddedPostgresDir,
  resolveDefaultLogsDir,
  resolveDefaultSecretsKeyFilePath,
  resolveHomeAwarePath,
  resolvePaperclipHomeDir,
  resolvePaperclipInstanceRoot,
} from "../home-paths.js";
import { resolvePaperclipConfigPath, resolvePaperclipEnvPath } from "../paths.js";
import { loadStorageConfig } from "../storage/config.js";

export const DENIED_WORKSPACE_ROOT_CODE = "denied_workspace_root";

const CREDENTIAL_FOLDERS = [".ssh", ".aws", ".claude", ".prime", ".codex", ".config", ".gnupg", ".docker", ".kube"];
const CREDENTIAL_FOLDER_VARIABLES = ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "GNUPGHOME", "DOCKER_CONFIG", "XDG_CONFIG_HOME"];
const SYSTEM_FOLDERS = ["/proc", "/sys", "/dev", "/run/secrets"];
// A service account can live below one of these (`/var/lib/<user>`, `/root`). Folders in that home stay usable.
const OPERATING_SYSTEM_FOLDERS = ["/etc", "/run", "/root", "/var/lib", "/var/log"];
const SHARED_TEMP_FOLDERS = ["/tmp", "/var/tmp"];
const ALLOWED_HIDDEN_HOME_FOLDER = ".paperclip-worktrees";
const COMPANY_MANAGED_FOLDERS = ["projects", "isolated-workspaces", "isolated-workspace-attempts", "isolated-repository-sources"];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function within(parent: string, child: string) {
  const relative = path.relative(parent, child);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function overlaps(left: string, right: string) {
  return within(left, right) || within(right, left);
}

async function physicalPath(value: string) {
  const real = await fs.realpath(value).catch(() => null);
  if (real) return real;
  let current = path.resolve(value);
  const missing: string[] = [];
  while (current !== path.dirname(current)) {
    missing.unshift(path.basename(current));
    current = path.dirname(current);
    const parent = await fs.realpath(current).catch(() => null);
    if (parent) return path.join(parent, ...missing);
  }
  return path.resolve(value);
}

/** Whether the first part of `root` below `home` is a hidden folder. */
function belowHiddenFolder(home: string, root: string) {
  if (!within(home, root)) return false;
  const [first] = path.relative(home, root).split(path.sep);
  return first.startsWith(".") && first !== ALLOWED_HIDDEN_HOME_FOLDER;
}

/** Targets of hidden home folders that are links. Their real path does not show that they are hidden. */
async function linkedHiddenFolders(homes: string[]) {
  const targets: string[] = [];
  for (const home of homes) {
    for (const name of await fs.readdir(home).catch(() => [])) {
      const entry = path.join(home, name);
      if (!belowHiddenFolder(home, entry) || !(await fs.lstat(entry).catch(() => null))?.isSymbolicLink()) continue;
      const target = await fs.realpath(entry).catch(() => null);
      // A link to a folder that holds a home would refuse every folder in that home.
      if (!target || homes.some((other) => within(target, other))) continue;
      if ((await fs.stat(target).catch(() => null))?.isDirectory()) targets.push(target);
    }
  }
  return targets;
}

function physicalPaths(values: Array<string | null | undefined>) {
  return Promise.all(values.filter((value): value is string => Boolean(value?.trim()))
    .map((value) => physicalPath(resolveHomeAwarePath(value))));
}

function accountHomeDir() {
  try {
    return os.userInfo().homedir;
  } catch {
    return null;
  }
}

async function loadProtectedPaths() {
  const env = process.env;
  const file = readConfigFile();
  const homes = [os.homedir(), accountHomeDir()].filter((home): home is string => Boolean(home));
  const paperclipHomes = await physicalPaths([resolvePaperclipHomeDir(), resolvePaperclipInstanceRoot()]);
  const instanceRoot = await physicalPath(resolvePaperclipInstanceRoot());
  const worktreesDir = env.PAPERCLIP_WORKTREES_DIR?.trim();
  const accountHomes = await physicalPaths(homes);
  return {
    paperclipHomes,
    homes: accountHomes,
    notContained: [...paperclipHomes, ...accountHomes, ...await physicalPaths([os.tmpdir(), ...SHARED_TEMP_FOLDERS])],
    operatingSystem: await physicalPaths(OPERATING_SYSTEM_FOLDERS),
    data: await physicalPaths([
      ...SYSTEM_FOLDERS,
      resolvePaperclipConfigPath(),
      resolvePaperclipEnvPath(),
      env.PAPERCLIP_SECRETS_MASTER_KEY_FILE ?? file?.secrets.localEncrypted.keyFilePath ?? resolveDefaultSecretsKeyFilePath(),
      file?.database.embeddedPostgresDataDir ?? resolveDefaultEmbeddedPostgresDir(),
      env.PAPERCLIP_DB_BACKUP_DIR ?? file?.database.backup.dir ?? resolveDefaultBackupDir(),
      loadStorageConfig(file).storageLocalDiskBaseDir,
      env.PAPERCLIP_LOG_DIR?.trim() || file?.logging.logDir?.trim() || resolveDefaultLogsDir(),
      env.RUN_LOG_BASE_PATH,
      env.WORKSPACE_OPERATION_LOG_BASE_PATH,
      env.PROVIDER_TRACE_BASE_PATH,
    ]),
    companyFolders: await physicalPaths(COMPANY_MANAGED_FOLDERS.map((name) => path.join(instanceRoot, name))),
    agentFolder: await physicalPath(path.join(instanceRoot, "workspaces")),
    private: [
      ...await linkedHiddenFolders(accountHomes),
      ...await physicalPaths([
        ...homes.flatMap((home) => [...CREDENTIAL_FOLDERS, ".paperclip"].map((name) => path.join(home, name))),
        ...CREDENTIAL_FOLDER_VARIABLES.map((name) => env[name]),
        ...[worktreesDir, ...homes.map((home) => path.join(home, ALLOWED_HIDDEN_HOME_FOLDER))]
          .map((dir) => dir ? path.join(expandHomePrefix(dir), "instances") : null),
      ]),
    ],
  };
}

/** The one decision on whether a local folder may be a workspace root of a company. */
export function workspaceRootPolicy(db: Pick<Db, "select">) {
  let loaded: ReturnType<typeof loadProtectedPaths> | undefined;

  async function decide(root: string, companyId: string): Promise<boolean> {
    const protectedPaths = await (loaded ??= loadProtectedPaths());
    // A path that does not exist yet can be stored. The read check decides again when it exists.
    const stats = await fs.stat(root).catch(() => null);
    if (stats && !stats.isDirectory()) return false;
    if (protectedPaths.notContained.some((target) => within(root, target))) return false;
    if (protectedPaths.data.some((target) => overlaps(root, target))) return false;

    const companyFolder = protectedPaths.companyFolders.find((folder) => within(folder, root));
    if (companyFolder) {
      const [owner, child] = path.relative(companyFolder, root).split(path.sep);
      return owner === companyId && Boolean(child);
    }
    if (within(protectedPaths.agentFolder, root)) {
      const [agentId] = path.relative(protectedPaths.agentFolder, root).split(path.sep);
      if (!agentId || !UUID_RE.test(agentId)) return false;
      const rows = await db.select({ id: agents.id }).from(agents)
        .where(and(eq(agents.id, agentId), eq(agents.companyId, companyId))).limit(1);
      return rows.length > 0;
    }
    if ([...protectedPaths.companyFolders, protectedPaths.agentFolder].some((folder) => within(root, folder))) return false;
    if (protectedPaths.paperclipHomes.some((home) => within(home, root))) return false;
    if (protectedPaths.homes.some((home) => belowHiddenFolder(home, root))) return false;
    const inOwnHome = (folder: string) =>
      protectedPaths.homes.some((home) => within(folder, home) && within(home, root));
    if (protectedPaths.operatingSystem.some((folder) => overlaps(root, folder) && !inOwnHome(folder))) return false;
    return !protectedPaths.private.some((target) => overlaps(root, target));
  }

  async function isAllowed(rootPath: string, companyId: string): Promise<boolean> {
    const root = await physicalPath(rootPath);
    const allowed = await decide(root, companyId);
    if (!allowed) logger.warn({ companyId, rootPath: root }, "workspace root refused");
    return allowed;
  }

  async function assertAllowed(rootPath: string, companyId: string) {
    if (await isAllowed(rootPath, companyId)) return;
    throw new HttpError(403, "Workspace folder is not allowed", { code: DENIED_WORKSPACE_ROOT_CODE });
  }

  return { isAllowed, assertAllowed };
}

/** Write-time form of the same decision. Empty and `null` values clear the field and always pass. */
export async function assertWritableWorkspaceRoot(db: Pick<Db, "select">, companyId: string, value: unknown) {
  if (typeof value !== "string" || !value.trim()) return;
  if (await workspaceRootPolicy(db).isAllowed(expandHomePrefix(value.trim()), companyId)) return;
  throw unprocessable(
    "This folder cannot be a workspace root. Choose a folder outside the server data and credential folders.",
    { code: DENIED_WORKSPACE_ROOT_CODE },
  );
}
