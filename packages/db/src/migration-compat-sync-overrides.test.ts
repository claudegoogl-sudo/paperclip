import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { SYNC_MIGRATION_COMPAT_OVERRIDES } from "./migration-compat-sync-overrides.js";
import { classifyMigrationSql } from "./migration-compatibility.js";

const migrationsDir = fileURLToPath(new URL("./migrations", import.meta.url));

describe("sync migration compatibility sidecar", () => {
  const entries = Object.entries(SYNC_MIGRATION_COMPAT_OVERRIDES);

  it("names only migrations that exist and carry no header of their own", () => {
    expect(entries.length).toBeGreaterThan(0);
    for (const [file] of entries) {
      const full = path.join(migrationsDir, file);
      expect(existsSync(full), file).toBe(true);
      expect(readFileSync(full, "utf8"), file).not.toContain("paperclip:migration-compat");
    }
  });

  it("gives every entry a justification the classifier accepts as an override", () => {
    for (const [file, entry] of entries) {
      const sql = readFileSync(path.join(migrationsDir, file), "utf8");
      const result = classifyMigrationSql(`-- paperclip:migration-compat ${entry.compatibility}: ${entry.justification}\n${sql}`);
      expect(result.overrideError, file).toBeNull();
      expect(result.override, file).toBeTruthy();
      expect(result.compatibility, file).toBe(entry.compatibility);
    }
  });
});
