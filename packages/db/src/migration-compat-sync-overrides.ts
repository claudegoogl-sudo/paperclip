// Compatibility classification of upstream-origin migrations that the v2026.1202.0 and
// v2026.1207.0 syncs bring in and that carry no `paperclip:migration-compat` header.
//
// The migrator identifies an applied file by the hash of its content, so these files are not
// edited to add the header. `scripts/migration-compatibility.ts --check` prepends the line below
// to the SQL it classifies, as if it were the first line of the file.
//
// Every entry is `requires_staging`: it is the conservative reading of what the classifier
// reported, not a claim that the previous release breaks. The sync release is installed with a
// maintenance deploy. Remove an entry when a review proves the file `online_compatible`.

export type SyncMigrationCompatOverride = {
  readonly compatibility: "online_compatible" | "requires_staging";
  readonly justification: string;
};

const SYNC_RELEASE = "Upstream-origin migration brought in by the v2026.1202.0/v2026.1207.0 sync, which ships as one maintenance deploy";

export const SYNC_MIGRATION_COMPAT_OVERRIDES: Readonly<Record<string, SyncMigrationCompatOverride>> = {
  "0452_secret_proposal_secret_cascade.sql": {
    compatibility: "requires_staging",
    justification: `${SYNC_RELEASE}; it drops and re-adds the company_secret_proposals secret foreign key with ON DELETE cascade (validated, scans the table) and the previous release relies on the old delete behaviour.`,
  },
  "0462_plugin_lifecycle_resource_cursors.sql": {
    compatibility: "requires_staging",
    justification: `${SYNC_RELEASE}; it creates plugin_lifecycle_resource_cursors and copies acknowledgment progress from resource_lifecycle_events inside one transaction, so its duration grows with that table, and the previous release keeps acknowledging through the old table.`,
  },
  "0464_project_environment.sql": {
    compatibility: "requires_staging",
    justification: `${SYNC_RELEASE}; it adds projects.environment_id with a validated foreign key and moves the value out of execution_workspace_policy for every project, and the previous release still reads and writes that policy key.`,
  },
  "0465_better_auth_account_identity.sql": {
    compatibility: "requires_staging",
    justification: `${SYNC_RELEASE}; it replaces the account identity index with a unique one on an existing table, and the previous release's writes can violate it.`,
  },
  "0466_drop_project_environment.sql": {
    compatibility: "requires_staging",
    justification: `${SYNC_RELEASE}; it drops projects.environment_id and its constraint, which the previous release may still read; 0467 adds the column again in the same release.`,
  },
  "0467_fair_human_torch.sql": {
    compatibility: "requires_staging",
    justification: `${SYNC_RELEASE}; it adds projects.environment_id with a validated foreign key (scans the table while writes wait). 0466 dropped the column just before, so the column exists again after the sync.`,
  },
};
