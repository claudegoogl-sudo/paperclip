import { open, readdir, readFile, stat } from "node:fs/promises";
import type { Stats } from "node:fs";
import { basename, join, resolve } from "node:path";

export type DatabaseBackupHealthWarningCode =
  | "database_backup_check_failed"
  | "database_backup_last_failure"
  | "database_backup_missing"
  | "database_backup_stale"
  | "database_backup_content_empty";

export type DatabaseBackupHealthWarning = {
  code: DatabaseBackupHealthWarningCode;
  message: string;
};

export type DatabaseBackupHealthStatus = {
  enabled: boolean;
  status: "ok" | "warning";
  backupDir: string;
  maxAgeHours: number;
  latestBackup: {
    name: string;
    path: string;
    mtime: string;
    ageHours: number;
    sizeBytes: number;
    uncompressedSizeBytes: number;
    isEmpty: boolean;
  } | null;
  lastFailure: {
    path: string;
    mtime: string;
    message: string;
  } | null;
  warnings: DatabaseBackupHealthWarning[];
};

export type InspectDatabaseBackupHealthOptions = {
  enabled: boolean;
  backupDir: string;
  maxAgeHours: number;
  alertFile?: string;
  alertFiles?: string[];
  now?: Date;
};

function roundHours(value: number): number {
  return Math.round(value * 10) / 10;
}

function alertFileCandidates(opts: InspectDatabaseBackupHealthOptions) {
  return [...new Set([
    opts.alertFile,
    ...(opts.alertFiles ?? []),
    join(opts.backupDir, "db-backup-to-s3.failure"),
    resolve(opts.backupDir, "..", "db-backup-to-s3.failure"),
  ].filter((value): value is string => Boolean(value)))];
}

/**
 * Read the ISIZE field from a gzip archive (last 4 bytes, little-endian).
 * Returns null if the file cannot be read.
 */
async function readGzipIsize(archivePath: string, size: number): Promise<number | null> {
  try {
    if (size < 4) return null;
    const handle = await open(archivePath, "r");
    try {
      const buffer = Buffer.alloc(4);
      await handle.read(buffer, 0, 4, size - 4);
      return buffer.readUInt32LE(0);
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

async function readLastFailure(alertFiles: string[]) {
  const failures = (await Promise.all(alertFiles.map(async (alertFile) => {
    try {
      const metadata = await stat(alertFile);
      const message = (await readFile(alertFile, "utf8")).trim().split(/\r?\n/)[0] ||
        "Database backup failure marker is present.";
      return {
        path: alertFile,
        mtime: new Date(metadata.mtimeMs).toISOString(),
        mtimeMs: metadata.mtimeMs,
        message,
      };
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  })))
    .filter((failure) => failure !== null)
    .sort((left, right) => right.mtimeMs - left.mtimeMs);
  const latest = failures[0];
  if (!latest) return null;
  return {
    path: latest.path,
    mtime: latest.mtime,
    message: latest.message,
  };
}

async function findLatestBackup(backupDir: string, nowMs: number) {
  let names: string[];
  try {
    names = await readdir(backupDir);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
  let latest: { fullPath: string; stat: Stats } | null = null;
  // Keep bounded parallelism so a retained history neither floods the
  // filesystem thread pool nor waits for every metadata read sequentially.
  const archives = names.filter((name) => name.endsWith(".sql.gz"));
  for (let index = 0; index < archives.length; index += 4) {
    const batch = await Promise.all(archives.slice(index, index + 4).map(async (name) => {
      const fullPath = join(backupDir, name);
      try {
        return { fullPath, stat: await stat(fullPath) };
      } catch (error) {
        // Retention can remove a listed backup while its metadata is read.
        if (isMissing(error)) return null;
        throw error;
      }
    }));
    for (const candidate of batch) {
      if (candidate && (!latest || candidate.stat.mtimeMs > latest.stat.mtimeMs)) {
        latest = candidate;
      }
    }
  }
  if (!latest) return null;

  const isize = await readGzipIsize(latest.fullPath, latest.stat.size);
  const uncompressedSizeBytes = isize ?? 0;

  return {
    name: basename(latest.fullPath),
    path: latest.fullPath,
    mtime: new Date(latest.stat.mtimeMs).toISOString(),
    ageHours: roundHours((nowMs - latest.stat.mtimeMs) / 3_600_000),
    sizeBytes: latest.stat.size,
    uncompressedSizeBytes,
    isEmpty: uncompressedSizeBytes === 0,
  };
}

export async function inspectDatabaseBackupHealth(
  opts: InspectDatabaseBackupHealthOptions,
): Promise<DatabaseBackupHealthStatus> {
  const warnings: DatabaseBackupHealthWarning[] = [];
  const now = opts.now ?? new Date();
  const maxAgeHours = Math.max(1, opts.maxAgeHours);

  let latestBackup: DatabaseBackupHealthStatus["latestBackup"] = null;
  let lastFailure: DatabaseBackupHealthStatus["lastFailure"] = null;

  function formatBackupSize(sizeBytes: number): string {
    if (sizeBytes < 1024) return `${sizeBytes}B`;
    if (sizeBytes < 1024 * 1024) return `${(sizeBytes / 1024).toFixed(1)}K`;
    return `${(sizeBytes / (1024 * 1024)).toFixed(1)}M`;
  }

  try {
    latestBackup = await findLatestBackup(opts.backupDir, now.getTime());
    lastFailure = await readLastFailure(alertFileCandidates(opts));

    if (!latestBackup) {
      warnings.push({
        code: "database_backup_missing",
        message: `No .sql.gz database backups found in ${opts.backupDir}.`,
      });
    } else if (latestBackup.isEmpty) {
      warnings.push({
        code: "database_backup_content_empty",
        message: `Latest database backup (${latestBackup.name}) has no uncompressed content (ISIZE=0). Compressed: ${formatBackupSize(latestBackup.sizeBytes)}.`,
      });
    } else if (latestBackup.ageHours > maxAgeHours) {
      warnings.push({
        code: "database_backup_stale",
        message: `Latest database backup is ${latestBackup.ageHours}h old, exceeding ${maxAgeHours}h.`,
      });
    }

    if (lastFailure) {
      warnings.push({
        code: "database_backup_last_failure",
        message: lastFailure.message,
      });
    }
  } catch (error) {
    warnings.push({
      code: "database_backup_check_failed",
      message: `Database backup health check failed: ${error instanceof Error ? error.message : String(error)}`,
    });
  }

  return {
    enabled: opts.enabled,
    status: warnings.length > 0 ? "warning" : "ok",
    backupDir: opts.backupDir,
    maxAgeHours,
    latestBackup,
    lastFailure,
    warnings,
  };
}
