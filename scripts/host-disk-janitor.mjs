#!/usr/bin/env node
/**
 * host-disk-janitor.mjs
 *
 * Durable disk-retention janitor for a Paperclip operator host. Prunes four
 * categories that otherwise grow without bound: DB backup dumps, run-log
 * files, stale `~/work` / `~/pla*` git worktrees and clones, and `/tmp` agent
 * scratch. Also checks host disk usage against an alarm threshold and (in
 * --apply mode) files a Paperclip issue when it is exceeded.
 *
 * Safety model:
 *   - `--dry-run` is the default. Nothing is deleted and no network call is
 *     made unless `--apply` is passed explicitly.
 *   - DEFAULT-DENY for `~/work/*` / `~/pla*` (2026-12-15: the janitor deleted
 *     the live prime_local adapter, a `not-a-repo` dir, and every agent run
 *     was empty for ~75 minutes). A dir is deletion-eligible only if it is
 *     a git repo with zero tracked modifications (`git status --porcelain
 *     --untracked-files=no`) whose HEAD is reachable from a remote-tracking
 *     branch AND it is either a registered `git worktree` of a known object
 *     store (`git worktree list`) or on the explicit allowlist
 *     (`~/.config/host-disk-janitor/delete-allowlist.txt`). A `not-a-repo`
 *     dir and a plain clone that is not a registered worktree are NEVER
 *     deleted (logged `skipped: not-a-repo` / `skipped: unregistered-clone`).
 *     Anything else (stranded commits, tracked edits) is left alone too.
 *   - Live-runtime denylist, checked before every delete: built-in
 *     (`~/work/paperclip-adapter-prime-local`, `~/work/prime-agent-patched`),
 *     `~/.config/host-disk-janitor/denylist.txt`, and every `localPath` in
 *     `~/.paperclip/adapter-plugins.json`. A missing/unreadable/malformed
 *     denylist source fails closed: the worktree category deletes nothing.
 *     With `--apply`, each deleted-path line names the rule that allowed it.
 *   - All four categories additionally require the directory/file to be
 *     older than its retention threshold, where "age" is the newest mtime of
 *     any file *inside* the tree (never a top-level directory mtime, which a
 *     host reboot resets for everything at once).
 *   - Deleting a worktree directory does not destroy any commit: this host's
 *     worktrees all share one object store (see WORKTREE_ROOTS below) and
 *     branches are additionally pushed to `fork` and `origin`. Only
 *     uncommitted *tracked* edits are at risk, and those are excluded above.
 *     Fully untracked (never `git add`ed) files are NOT protected by this
 *     check -- see README notes in the PR description.
 *
 *   - A directory at, inside, or containing a path registered as a live
 *     plugin install (`plugins.package_path` in the embedded Postgres) is
 *     NEVER deletion-eligible, regardless of age or git state. A plain-copy
 *     install has no .git and mtimes as old as its source tag, which otherwise
 *     classifies exactly like an abandoned worktree -- that is how a live
 *     deploy tree was reaped on 2026-09-09. If the registry
 *     lookup fails, the worktree and /tmp categories fail closed for that
 *     run (nothing deleted) and the failure is printed loudly.
 *   - A directory at, inside, or containing a path that a live scheduler or
 *     agent references is NEVER deletion-eligible (the 2026-10-03 reap of a
 *     cron-driven tool that nobody had edited in 30 days). References come
 *     from: `crontab -l`; every `~/.config/systemd/user/*.service|*.timer`
 *     (ExecStart*, WorkingDirectory, EnvironmentFile; `%h` -> $HOME);
 *     non-archived `routines` (title + description); non-terminated
 *     `agents.adapter_config` (every string). References at or above a scan
 *     root (e.g. an agent cwd of $HOME) are ignored as too broad. If ANY of
 *     these sources cannot be read, the worktree category deletes nothing
 *     that run and the failure is printed loudly.
 *   - Explicit keep-list for anything the scan cannot see:
 *       * a `.janitor-keep` file inside a directory keeps that directory;
 *       * `~/.config/host-disk-janitor/keep.txt` -- one absolute path per
 *         line (`#` comments, `~/` allowed); a listed path is treated like a
 *         live reference.
 *     Excluded dirs are logged as `excluded (referenced by <source>): <dir>`.
 *     Operator guide: docs/host-disk-janitor.md.
 * PLA-14720: backups keep the newest 6 dumps ("hourly") + the newest dump of
 * each of the last 3 calendar days that have no dump in the hourly window
 * (<= 9 files; weekly off). A report-only "refill watch" (never deletes) names
 * big idle ~/work dirs, an over-full backups dir and a >= 5 point / 24 h rise of
 * root fs use; with --apply it files one deduped issue.
 * PLA-14947: two more rules. `wt-closed` deletes `~/work/wt/<ISSUE-KEY>*` dirs whose issue is
 * done/cancelled and that are clean, pushed and idle 3+ days (status source: a JSON file or the
 * Paperclip API via env; none = skipped). `pa-ci-jobs` deletes `~/work/pa-ci/jobs/*` older than 7 days that do
 * not look running. Both list every candidate with action + reason; `--only wt-closed,pa-ci-jobs` runs just them.
 * PLA-15140: `wt-closed` is the default-deny retention rule for `~/work/wt`. A `wt/<ISSUE-KEY>*` entry is a candidate
 * only when ALL hold: (1) a registered, unlocked git worktree of the object store; (2) its issue is done/cancelled
 * for >= 7 days (API completedAt/cancelledAt; unknown or API error = keep); (3) `git status --porcelain` is empty
 * (no untracked files) and no merge/rebase/cherry-pick/revert/bisect is in progress; (4) HEAD is contained in a
 * remote branch; (5) not on the denylist, not DB-registered, not referenced by crontab/systemd/routine/agent, no
 * `.janitor-keep`, no live process in it. Removal is `git worktree remove` WITHOUT --force (git refuses a dirty or
 * locked tree; no rm fallback), then `git worktree prune`; at most 20 per run. Loose files and unregistered dirs in
 * `wt` are report-only (KEEP). The status source falls back to the scoped janitor key file when the env has none.
 * PLA-15134: these two rules are OPT-IN for deleting. A full run (cron, `--apply`, no `--only`) only REPORTS them
 * (dry-run behaviour, no delete). They delete only when named: `--only wt-closed,pa-ci-jobs --apply`, or
 * `--apply --enable-rules wt-closed,pa-ci-jobs` on a full run. The `<work>/wt` children scan (rule
 * `registered-git-worktree`, category `worktrees`, PLA-15113) is opt-in the same way: `--enable-rules wt-children`; without it
 * those dirs are listed as report-only lines in dry-run and --apply alike. Every size the script reports or decides on counts
 * only bytes that deleting the path really frees: hard-linked files (pnpm store links, link count > 1) are left
 * out unless ALL their links are inside the deleted path.
 * PLA-15147 (v3.1): (F1) before DELETE the worktree's IGNORED files are listed (`git status --porcelain -z --ignored`);
 * any ignored path outside CONFIG.WT_CLOSED_IGNORED_ALLOW (node_modules, dist, build, ... = regenerable output) keeps it
 * (`ignored-files(<path>)`), because `git worktree remove` deletes ignored files without asking. (F2) registered paths,
 * live references, denylist and registry are reloaded right before the delete loop. (F3) a missing live-process scan
 * = KEEP. (F4) `<dir>/.git` must resolve to `<store>/.git/worktrees/<name>`, else KEEP.
 * The F1 listing and the dirty check pass `--untracked-files=normal`, so `status.showUntrackedFiles=no` in git config cannot blind them.
 * All retention values live in one place: CONFIG below. Every path is also
 * overridable via environment variable so this script can be pointed at an
 * isolated sandbox directory tree for testing without touching production
 * paths (see host-disk-janitor.test.mjs).
 */

import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import {
  closeSync,
  existsSync,
  openSync,
  readSync,
  readlinkSync,
  realpathSync,
  readdirSync,
  readFileSync,
  lstatSync,
  statSync,
  rmSync,
  unlinkSync,
  mkdirSync,
  writeFileSync,
  statfsSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------------------
// CONFIG -- every retention/threshold value lives here. No magic numbers
// below this block.
// ---------------------------------------------------------------------------
const HOME = process.env.PLA_JANITOR_HOME_DIR || os.homedir();
const DAY_MS = 24 * 60 * 60 * 1000;

/** Positive finite number from an env string, else the default (a bad value never disables a guard). */
function positiveNumber(raw, dflt) {
  const n = Number(raw);
  return raw !== undefined && raw !== "" && Number.isFinite(n) && n > 0 ? n : dflt;
}

export const CONFIG = {
  // -- DB backup dumps: ~/.paperclip/instances/default/data/backups --
  // Grandfather-father-son rotation. Filenames encode their own timestamp
  // (paperclip-YYYYMMDD-HHMMSS.sql[.gz]), so retention does not depend on
  // wall-clock "now" -- it is purely relative to the most recent dump.
  BACKUPS_DIR:
    process.env.PLA_JANITOR_BACKUPS_DIR ||
    path.join(HOME, ".paperclip/instances/default/data/backups"),
  BACKUPS_FILENAME_PATTERN: /^paperclip-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})\.sql(\.gz)?$/,
  // PLA-14720 (CEO ruling PLA-14719): 6 hourly + 3 daily = 9 files at most.
  //   hourly = the newest BACKUPS_KEEP_HOURLY dumps (a dump is ~1.3 GB now);
  //   daily  = the newest dump of each calendar day that has NO dump in the
  //            hourly window, at most BACKUPS_KEEP_DAILY days;
  //   weekly = off (0): the weekly loop in classifyBackups never keeps a file.
  BACKUPS_KEEP_HOURLY: 6,
  BACKUPS_KEEP_DAILY: 3,
  BACKUPS_KEEP_WEEKLY: 0,

  // -- run-logs: ~/.paperclip/instances/default/data/run-logs --
  // Flat age retention on individual leaf files, then prune emptied dirs.
  RUN_LOGS_DIR:
    process.env.PLA_JANITOR_RUN_LOGS_DIR ||
    path.join(HOME, ".paperclip/instances/default/data/run-logs"),
  RUN_LOGS_MAX_AGE_DAYS: 30,

  // -- worktrees/clones: ~/work/* and ~/pla* --
  // Both roots' immediate directory entries are in scope. All of them share
  // one object store at ~/upstream-paperclip/.git; branches are additionally
  // pushed to `fork` and `origin`, so directory deletion never destroys a
  // commit -- only uncommitted tracked edits are at risk (excluded below).
  WORKTREE_SCAN_DIRS: [process.env.PLA_JANITOR_WORK_DIR || path.join(HOME, "work")],
  WORKTREE_HOME_GLOB_ROOT: process.env.PLA_JANITOR_HOME_GLOB_ROOT || HOME,
  // Patterns, not a bare prefix: a bare `startsWith("pla")` also captures
  // `platform-*` (e.g. a stray `platform-*.tgz`, or a future
  // `~/platform-scratch` directory) and `playwright-*` scratch dirs that
  // share the "pla" prefix -- exactly the over-match bug class the /tmp
  // scratch fix above closed. Anchor to `pla` followed by a digit
  // (ticket-numbered dirs like `pla2008-...`), same shape as
  // TMP_SCRATCH_PATTERNS.
  WORKTREE_HOME_GLOB_PATTERNS: [/^pla\d/],
  WORKTREE_MAX_AGE_DAYS: 30,
  // -- closed-issue dirs in ~/work/wt (PLA-14947, option B of PLA-14944) --
  // A direct subdir of <work>/wt named `<ISSUE-KEY>...` is deleted only when the
  // issue is done/cancelled AND the checkout is clean, has no own stash (a linked
  // worktree ignores the shared repo stash, PLA-14957) and its HEAD
  // is on a remote branch AND it is idle for WT_CLOSED_MIN_AGE_DAYS. Unknown
  // issue / lookup error / any other status keeps it (fail closed). null dirs =
  // derived from WORKTREE_SCAN_DIRS[0] at run time, so a sandboxed config stays sandboxed.
  WT_CLOSED_DIR: null, // null = <WORKTREE_SCAN_DIRS[0]>/wt
  WT_CLOSED_MIN_AGE_DAYS: positiveNumber(process.env.PLA_JANITOR_WT_CLOSED_MIN_AGE_DAYS, 3),
  // PLA-15140: the issue must have been done/cancelled this long (API completedAt / cancelledAt; no date = KEEP).
  WT_CLOSED_MIN_CLOSED_DAYS: positiveNumber(process.env.PLA_JANITOR_WT_CLOSED_MIN_CLOSED_DAYS, 7),
  // PLA-15140: at most this many worktrees are removed per run (bounds a bug's blast radius); the rest wait for the next run.
  WT_CLOSED_MAX_DELETE_PER_RUN: positiveNumber(process.env.PLA_JANITOR_WT_CLOSED_MAX_DELETE, 20),
  WT_CLOSED_STATUSES: ["done", "cancelled"],
  // PLA-15147 (v3.1, F1 of PLA-15144): `git worktree remove` (no --force) deletes IGNORED files without asking.
  // A worktree that holds an ignored path outside this allowlist is KEEP (default-deny). An ignored path is allowed
  // only when one of its path components equals a name in NAMES, or its file name matches a glob in GLOBS
  // (`*` = any characters except `/`). Review this list before every install; extend it only for regenerable build output.
  WT_CLOSED_IGNORED_ALLOW: {
    NAMES: ["node_modules", "dist", "build", "target", ".turbo", ".next", "coverage", ".cache", "ui-dist"],
    GLOBS: ["*.tsbuildinfo"],
  },
  // Status source (a): JSON map {"PLA-123":"done",...}. Source (b) (optional, when no file):
  // live GET <PAPERCLIP_API_URL>/api/issues/<KEY> with PAPERCLIP_API_KEY, read from the
  // environment at call time only (never stored in CONFIG, never printed).
  ISSUE_STATUS_FILE: process.env.PLA_JANITOR_ISSUE_STATUS_FILE || "",
  ISSUE_LOOKUP_TIMEOUT_MS: 10 * 1000,
  WT_GIT_TIMEOUT_MS: 2 * 60 * 1000,
  WT_SIZE_TIMEOUT_MS: 10 * 60 * 1000,
  // PLA-15149 (v4): `git fetch --all --prune` of ONE object store before the pushed check (once per store per phase).
  // Any failure or timeout = KEEP `fetch-failed`. `WT_FETCH_FN` replaces it in tests only.
  WT_FETCH_TIMEOUT_MS: 5 * 60 * 1000,
  WT_FETCH_FN: null,
  // PLA-15149 (v4): a pa-job (`<work>/pa-jobs/*.meta`) or a pa-ci job (`<PA_CI_JOBS_DIR>/*`) newer than this that names
  // the dir keeps it. File reads are capped per file. null dir = <WORKTREE_SCAN_DIRS[0]>/pa-jobs.
  PA_JOBS_DIR: null,
  WT_JOB_REF_RECENT_MS: 24 * 60 * 60 * 1000,
  WT_JOB_REF_READ_BYTES: 64 * 1024,
  // -- <work>/pa-ci/jobs age rule (PLA-14947) --
  PA_CI_JOBS_DIR: null, // null = <WORKTREE_SCAN_DIRS[0]>/pa-ci/jobs
  PA_CI_JOBS_MAX_AGE_DAYS: positiveNumber(process.env.PA_CI_JOBS_MAX_AGE_DAYS, 7),
  PA_CI_JOBS_RUNNING_GRACE_MS: 60 * 60 * 1000, // newest mtime younger than this = looks running
  // Hard exclusions for the two rules above (realpath overlap in either direction => KEEP).
  // null = built-in list: instances/default/{workspaces,db,data,backups,projects} and <work>/pa-ci/repo.
  PROTECTED_PATHS: null,
  // -- ~/work/wt children as a second worktree root (PLA-15113) --
  // Every direct child dir of <work>/wt gets the SAME default-deny rule as ~/work/*
  // (registered worktree or allowlist, clean, pushed, not live-referenced, not denylisted)
  // with a shorter idle limit, and an extra "no untracked files" check (deleting a
  // worktree loses untracked files; they are in no remote).
  WT_CHILD_MAX_AGE_DAYS: 14,
  // Each child is sized with its OWN niced `du` (one `du` of the whole dir took 14+ min and timed out).
  WT_CHILD_DU_TIMEOUT_MS: 5 * 60 * 1000,
  WT_CHILD_DU_BUDGET_MS: 45 * 60 * 1000,      // total sizing time per run; children not reached are "size unknown"
  WT_CHILD_UNKNOWN_NIGHTS: 2,                 // "size unknown" on this many runs on different days in a row = refill-watch finding
  WT_CHILD_STATE_FILE: "wt-child-sizes.json", // in STATE_DIR; written by --apply runs only
  // PLA-15134: rules that delete on a full run only when named in --enable-rules (a full --apply run only reports them).
  OPT_IN_RULES: ["wt-closed", "pa-ci-jobs", "wt-children"],

  // -- nightly top-dirs snapshot (PLA-15113): `du --max-depth` of the roots below, diffed vs the previous day --
  // Own mode (`--only=snapshot`), scheduled after the 02:00 run. Writes ONLY into STATE_DIR/topdirs/
  // (also in dry-run: the snapshot is the point of the run). Roots must not overlap (no double walk).
  SNAPSHOT_ROOTS: [
    { path: path.join(HOME, "work"), depth: 2 },
    { path: path.join(HOME, ".paperclip"), depth: 3 },
    { path: path.join(HOME, ".paperclip-worktrees"), depth: 2 },
    { path: path.join(HOME, ".prime"), depth: 2 },
    { path: path.join(HOME, ".local"), depth: 2 },
    { path: path.join(HOME, ".cache"), depth: 2 },
    { path: path.join(HOME, "backups"), depth: 2 },
    { path: path.join(HOME, "jukebox"), depth: 2 },
    { path: path.join(HOME, "android-sdk"), depth: 1 },
    { path: process.env.PLA_JANITOR_TMP_DIR || os.tmpdir(), depth: 2 },
  ],
  SNAPSHOT_DU_TIMEOUT_MS: 40 * 60 * 1000,     // per root; a root over this is recorded "timeout" and left out of the diff
  SNAPSHOT_KEEP_DAYS: 14,
  SNAPSHOT_DIFF_MIN_BYTES: 10 * 1024 ** 2,    // diff file lists changes of at least this size
  SNAPSHOT_DIFF_PRINT: 20,                    // top changes printed

  // -- agent checkouts (PLA-10159): cop*_wt / pla* git checkouts under
  // instances/default/workspaces/* and ~/.paperclip-worktrees/*. Stricter than
  // the category above: ANY dirty file (untracked included) or unpushed commit
  // keeps the checkout. Per-run deletion cap bounds a bug's blast radius.
  AGENT_CHECKOUT_ROOTS: process.env.PLA_JANITOR_AGENT_CHECKOUT_ROOTS
    ? process.env.PLA_JANITOR_AGENT_CHECKOUT_ROOTS.split(path.delimiter)
    : [
        path.join(HOME, ".paperclip/instances/default/workspaces"),
        path.join(HOME, ".paperclip-worktrees"),
      ],
  AGENT_CHECKOUT_PATTERNS: [/^cop\d+_wt$/, /^pla\d/],
  AGENT_CHECKOUT_MAX_AGE_DAYS: 14,
  AGENT_CHECKOUT_MAX_DELETE_BYTES: 5 * 1024 ** 3,
  // gear-camera-app: only stale children of test-builds/ and .cache/.
  GEAR_CAMERA_DIR: process.env.PLA_JANITOR_GEAR_CAMERA_DIR || path.join(HOME, "work/gear-camera-app"),
  // The shared object store all `~/work/*` / `~/pla*` worktrees register
  // against. After deleting eligible worktree directories, `git worktree
  // prune` here clears their now-dangling registrations so re-adding a
  // worktree at the same path later doesn't collide with a stale entry.
  WORKTREE_OBJECT_STORE_DIR:
    process.env.PLA_JANITOR_OBJECT_STORE_DIR || path.join(HOME, "upstream-paperclip"),
  // The cron entry points this very script at a checkout that lives under
  // one of the roots it scans. Without this, the janitor could delete the
  // copy of itself that cron invokes, silently disabling both pruning and
  // the disk alarm from that point on. Never rely on a crontab comment
  // alone for this -- the guard belongs in code.
  SELF_SCRIPT_PATH: process.env.PLA_JANITOR_SELF_PATH || fileURLToPath(import.meta.url),

  // -- DB-registered plugin package paths (the 2026-09-09 live-deploy reap fix) --
  // The plugins table's package_path column is the authority on "this
  // directory is a deployed plugin install". Registered roots -- and any
  // directory at, inside, or containing one -- are never deletion-eligible.
  // -- live-reference guard (the 2026-10-03 inbox-watchdog reap fix) --
  // A stable tool nobody edits ages exactly like an abandoned worktree. Any
  // directory a live scheduler/agent references is never deletion-eligible.
  // Sources: crontab, systemd user units, non-archived routines, and
  // non-terminated agents' adapter_config. Any source read failure => the
  // worktree category deletes nothing that run (fail closed).
  CRONTAB_FILE_OVERRIDE: process.env.PLA_JANITOR_CRONTAB_FILE || "", // test: read this file instead of `crontab -l`
  SYSTEMD_USER_DIR: process.env.PLA_JANITOR_SYSTEMD_USER_DIR || path.join(HOME, ".config/systemd/user"),
  DB_REFS_JSON_OVERRIDE: process.env.PLA_JANITOR_DB_REFS_JSON || "", // test: {"routines":[{title,description}],"agents":[{adapter_config}]}
  // Explicit keep-list for anything the scan cannot see: one absolute path
  // per line (`#` comments, blank lines and `~/` allowed). Missing file = empty.
  KEEP_LIST_FILE: process.env.PLA_JANITOR_KEEP_LIST_FILE || path.join(HOME, ".config/host-disk-janitor/keep.txt"),
  // A directory containing this marker file is never deletion-eligible.
  KEEP_MARKER_NAME: ".janitor-keep",

  // -- default-deny worktree deletion (the 2026-12-15 prime_local adapter reap) --
  // A direct subdir of ~/work is deleted ONLY when it is a clean, pushed git
  // checkout that is (a) a registered `git worktree` of a known object store,
  // or (b) on the explicit allowlist, AND is not on the denylist. A
  // `not-a-repo` dir is never deletion-eligible, however old.
  // Denylist = BUILTIN_DENYLIST + DENYLIST_FILE + every path in
  // ADAPTER_PLUGINS_FILE. DENYLIST_FILE and ADAPTER_PLUGINS_FILE must be
  // readable: a missing/unreadable/malformed file fails closed (the whole
  // worktree category deletes nothing that run).
  BUILTIN_DENYLIST: [
    path.join(HOME, "work/paperclip-adapter-prime-local"),
    path.join(HOME, "work/prime-agent-patched"),
  ],
  DENYLIST_FILE:
    process.env.PLA_JANITOR_DENYLIST_FILE || path.join(HOME, ".config/host-disk-janitor/denylist.txt"),
  ADAPTER_PLUGINS_FILE:
    process.env.PLA_JANITOR_ADAPTER_PLUGINS_FILE || path.join(HOME, ".paperclip/adapter-plugins.json"),
  // Optional: one path per line (same format as keep.txt). Missing = empty =
  // nothing allowlisted (default-deny).
  ALLOWLIST_FILE:
    process.env.PLA_JANITOR_ALLOWLIST_FILE || path.join(HOME, ".config/host-disk-janitor/delete-allowlist.txt"),
  // Object stores whose `git worktree list` defines "registered worktree", in
  // addition to WORKTREE_OBJECT_STORE_DIR.
  WORKTREE_EXTRA_STORES: process.env.PLA_JANITOR_EXTRA_STORES
    ? process.env.PLA_JANITOR_EXTRA_STORES.split(path.delimiter).filter(Boolean)
    : [],
  REGISTERED_PATHS_JSON_OVERRIDE:
    process.env.PLA_JANITOR_REGISTERED_PATHS_JSON || "", // test/ops override: JSON array of paths
  PG_DATA_DIR: process.env.PLA_JANITOR_PG_DATA_DIR || "",
  PG_PORT: Number(process.env.PLA_JANITOR_PG_PORT || 54329),
  PG_USER: process.env.PLA_JANITOR_PG_USER || "paperclip",
  PG_DATABASE: process.env.PLA_JANITOR_PG_DATABASE || "paperclip",
  PG_CREDENTIAL_SUFFIX: ".pg-credential",
  // Where to find the `pg` driver, tried in order. The embedded-postgres
  // client library ships inside the paperclipai global module on this host;
  // the bare "pg" fallback only resolves when run from a tree that has it.
  PG_MODULE_PATHS: (
    process.env.PLA_JANITOR_PG_MODULE_PATHS ||
    [
      "/usr/lib/node_modules/paperclipai/node_modules/pg",
      path.join(HOME, "upstream-paperclip/node_modules/pg"),
      "pg",
    ].join(":")
  )
    .split(":")
    .filter(Boolean),

  // -- /tmp agent scratch --
  // Patterns, not bare prefixes: a bare `startsWith("pla")` also captures
  // `playwright-artifacts-*` / `playwright_chromiumdev_profile-*`, which are
  // unrelated live browser-test scratch dirs. Anchor the agent-scratch
  // pattern to `pla` followed by a digit (ticket-numbered dirs like
  // `pla2008-...`) so it cannot collide with `playwright*`.
  TMP_DIR: process.env.PLA_JANITOR_TMP_DIR || os.tmpdir(),
  // `pv-XXXXXX` is the per-invocation test root that scripts/run-vitest-stable.mjs
  // (pa-ci / pa-job test runs) creates with mkdtemp. Older runner builds never
  // removed it (PLA-13758), so each run leaked a few tens of MB.
  // PLA-15113: `qa*`, `f8*`, `sync-*` agent scratch (QA checkouts, short-lived sync/staging
  // dirs) joins the category with a 3 day idle limit (rule override below).
  TMP_SCRATCH_PATTERNS: [/^pcvt-/, /^pla\d/, /^pv-/, /^qa/, /^f8/, /^sync-/],
  TMP_MAX_AGE_DAYS: 30,
  // Per-pattern overrides of the default retention above. `maxAgeHours`
  // replaces TMP_MAX_AGE_DAYS for names matching `pattern`; `skipInUse` also
  // skips a dir that is the cwd, root, mmap or open fd of a live process (and
  // fails closed when the live-process scan fails). CEO ruling on PLA-13517:
  // /tmp/pv-* older than 24h may be pruned; ops kept one dir that was in use.
  TMP_SCRATCH_RULE_OVERRIDES: [
    { pattern: /^pv-/, maxAgeHours: 24, skipInUse: true },
    { pattern: /^(qa|f8|sync-)/, maxAgeHours: 3 * 24, skipInUse: true },
  ],
  // Unmatched /tmp category: any top-level entry owned by the janitor's own
  // uid (the `paperclip` agent user), any name, whose newest leaf-file mtime
  // is older than this. Agents name scratch dirs freely (`f53rb`,
  // `sync8241-staging`, ...) so the pattern rule above misses most of it.
  TMP_UNMATCHED_MAX_AGE_DAYS: Number(process.env.PLA_JANITOR_TMP_UNMATCHED_MAX_AGE_DAYS || 14),
  // Destructive-scope gate: the unmatched category is REPORT-ONLY until this
  // is enabled (CEO approval required to expand deletion scope). With the
  // gate off, --apply lists candidates but deletes nothing in this category.
  TMP_UNMATCHED_DELETE: process.env.PLA_JANITOR_TMP_UNMATCHED_DELETE === "1",
  TMP_OWNER_UID: typeof process.getuid === "function" ? process.getuid() : -1,
  // Never touched by the unmatched category, whatever the owner or age.
  TMP_UNMATCHED_EXCLUDE_PATTERNS: [/^\./, /^paperclip-pg-/, /^systemd-private-/, /^tmux-/, /^snap-private-tmp$/, /^claude-/, /^claude$/, /^prime-/, /^prime$/],
  PROC_DIR: process.env.PLA_JANITOR_PROC_DIR || "/proc",
  // Report-only: large paths outside janitor roots that need an owner call.
  OWNER_DECISION_GLOBS: [
    { dir: HOME, pattern: /^\.pap18/ },
  ],
  OWNER_DECISION_PATHS: [path.join(HOME, ".ipython/profile_default/history.sqlite")],

  // -- disk alarm --
  DISK_ALARM_PATH: process.env.PLA_JANITOR_DISK_PATH || "/",
  DISK_ALARM_THRESHOLD_PCT: 85,

  // -- regenerable package caches (npm _cacache, pnpm store) --
  // Pruned only when disk use >= PKG_CACHE_DISK_PCT OR combined cache size
  // > PKG_CACHE_MAX_BYTES, and never while an npm/pnpm process runs.
  PKG_CACHE_DISK_PCT: Number(process.env.PLA_JANITOR_PKG_CACHE_DISK_PCT || 80),
  PKG_CACHE_MAX_BYTES: Number(process.env.PLA_JANITOR_PKG_CACHE_MAX_GB || 10) * 1024 ** 3,
  NPM_CACHE_DIR: process.env.PLA_JANITOR_NPM_CACHE_DIR || path.join(HOME, ".npm/_cacache"),
  PNPM_STORE_DIR: process.env.PLA_JANITOR_PNPM_STORE_DIR || "",
  DISK_ALARM_ISSUE_TITLE_MARKER: "[host-disk-alarm]",
  // The alarm must wake a named owner: new alarm issues are assigned (todo),
  // and a deduped open alarm that is unassigned/backlog is re-assigned.
  DISK_ALARM_ASSIGNEE_AGENT_ID:
    process.env.PLA_JANITOR_ALARM_ASSIGNEE_AGENT_ID || "ca7c92dd-2c00-4811-ae20-dd3bb1782c1d",
  // companyId is not a secret (it is a UUID identifying the operator
  // company, not a credential) so it is safe to keep as a plain config
  // default. The bearer token itself is never stored here -- see
  // readApiCredential() below, which reads it from the scoped key file
  // (PAPERCLIP_KEY_FILE_PATH) at run time.
  DISK_ALARM_COMPANY_ID: process.env.PAPERCLIP_COMPANY_ID || "d49b266c-50dc-42c5-b45e-308c7f3ffc1f",
  // PLA-11601: scoped per-caller key file (raw token). NO fallback to auth.json.
  PAPERCLIP_KEY_FILE_PATH:
    process.env.PLA_JANITOR_KEY_FILE || path.join(HOME, ".paperclip/keys/janitor.key"),
  PAPERCLIP_API_BASE_FALLBACK: "http://localhost:3100",

  // -- refill watch (PLA-14720, report-only: nothing is ever deleted) --
  // Files or reports when the disk can refill silently. Findings go to the
  // run summary / log and, with --apply, to ONE deduped issue (marker below).
  REFILL_WORK_DIR: null,                      // null = first WORKTREE_SCAN_DIRS entry (~/work; sandboxed configs stay sandboxed)
  REFILL_WORK_MIN_BYTES: 5 * 1024 ** 3,       // top-level ~/work dir larger than this ...
  REFILL_WORK_IDLE_DAYS: 3,                   // ... untouched for this many days (newest leaf mtime) ...
  //                                          // ... and without KEEP_MARKER_NAME is reported.
  REFILL_BACKUPS_MAX_BYTES: 14 * 1024 ** 3,   // backups dir total size alarm (max recognized dumps = KEEP_HOURLY + KEEP_DAILY)
  REFILL_DISK_RISE_PCT: 5,                    // root fs use up this many points ...
  REFILL_DISK_WINDOW_MS: DAY_MS,              // ... within this window
  REFILL_SAMPLES_KEEP_MS: 3 * DAY_MS,         // samples older than this are dropped from the state file
  REFILL_DU_TIMEOUT_MS: 20 * 60 * 1000,       // one `du` per ~/work dir; over this the dir is listed as "size unknown", not flagged
  REFILL_ISSUE_RECEIPT_FILE: "refill-issue-receipt.json", // in STATE_DIR: {day (UTC), identifier}; one refill issue per UTC day even if it was closed
  REFILL_SAMPLES_FILE: "disk-samples.json",   // in STATE_DIR: [{ts (ISO), usePercent}]
  REFILL_ISSUE_TITLE_MARKER: "[host-disk-refill-watch]",

  // -- observability --
  STATE_DIR: process.env.PLA_JANITOR_STATE_DIR || path.join(HOME, ".paperclip/host-disk-janitor"),
};

// ---------------------------------------------------------------------------
// Backups: hourly/daily/weekly rotation
// ---------------------------------------------------------------------------

/** Parse a backup filename into a comparable Date, or null if unrecognized. */
export function parseBackupTimestamp(filename, pattern = CONFIG.BACKUPS_FILENAME_PATTERN) {
  const match = pattern.exec(filename);
  if (!match) return null;
  const [, year, month, day, hour, minute, second] = match;
  // Constructed from the filename's literal digits (no timezone conversion)
  // so grouping by "calendar date" and "ISO week" is stable and reproducible.
  return new Date(Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second)));
}

function isoDateKey(date) {
  return date.toISOString().slice(0, 10);
}

function isoWeekKey(date) {
  // ISO 8601 week-year key, e.g. "2026-W31".
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((d - yearStart) / DAY_MS + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, "0")}`;
}

/**
 * Read the ISIZE field from a gzip archive (last 4 bytes, little-endian).
 * Returns null if the file cannot be read or is too small to be a valid gzip
 * archive. This is the same on-disk check used by backup-lib's runBackup, but
 * duplicated here so the janitor does not depend on the db package.
 */
export function readGzipIsize(archivePath) {
  try {
    const stat = lstatSync(archivePath);
    if (stat.size < 8) return null;
    const buffer = Buffer.alloc(4);
    const fd = openSync(archivePath, "r");
    try {
      readSync(fd, buffer, 0, 4, stat.size - 4);
      return buffer.readUInt32LE(0);
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

/**
 * Check if a gzip archive passes verification (has non-zero ISIZE).
 */
export function isArchiveVerified(archivePath) {
  const isize = readGzipIsize(archivePath);
  return isize !== null && isize > 0;
}

/**
 * Classify backup dump files into keep/prune/unrecognized sets.
 *
 * `entries` is `[{ name, sizeBytes, verified? }]`. Pure function -- no
 * filesystem or wall-clock access -- so it is fully unit-testable. Callers
 * that have access to the filesystem should populate `verified` from
 * `isArchiveVerified()`; entries with `verified === false` are excluded from
 * keep slots (AC7) and surfaced in `unverified` instead. Entries with
 * `verified === undefined` default to "verified" so synthetic test fixtures
 * and callers that do not care about content checks keep working.
 */
export function classifyBackups(entries, config = CONFIG) {
  const parsed = [];
  const unrecognized = [];
  const unverified = [];

  for (const entry of entries) {
    // Exclude .partial files and .sql files (only .sql.gz are complete backups)
    if (!entry.name.endsWith(".sql.gz") || entry.name.endsWith(".partial")) {
      unrecognized.push(entry);
      continue;
    }

    const ts = parseBackupTimestamp(entry.name, config.BACKUPS_FILENAME_PATTERN);
    if (!ts) {
      unrecognized.push(entry);
      continue;
    }

    // AC7: an archive that fails content verification cannot occupy a keep
    // slot. `verified === undefined` is treated as verified so the function
    // remains pure and unit-testable without touching the filesystem.
    if (entry.verified === false) {
      unverified.push(entry);
      continue;
    }

    parsed.push({ ...entry, ts });
  }

  parsed.sort((a, b) => b.ts.getTime() - a.ts.getTime());

  const keep = new Set();
  const hourly = parsed.slice(0, config.BACKUPS_KEEP_HOURLY);
  for (const e of hourly) keep.add(e.name);

  const remaining = parsed.slice(config.BACKUPS_KEEP_HOURLY);
  // PLA-14720: a calendar day that already has a dump in the hourly window is
  // covered by it and takes no daily slot (its older dumps are pruned). A day
  // is therefore never kept twice, and the total is <= hourly + daily.
  const hourlyDays = new Set(hourly.map((e) => isoDateKey(e.ts)));
  const seenDays = new Set();
  for (const e of remaining) {
    const key = isoDateKey(e.ts);
    if (hourlyDays.has(key)) continue;
    if (seenDays.has(key)) continue;
    if (seenDays.size >= config.BACKUPS_KEEP_DAILY) continue;
    seenDays.add(key);
    keep.add(e.name);
  }

  const remainingAfterDaily = remaining.filter((e) => !keep.has(e.name));
  const seenWeeks = new Set();
  for (const e of remainingAfterDaily) {
    const key = isoWeekKey(e.ts);
    if (seenWeeks.has(key)) continue;
    if (seenWeeks.size >= config.BACKUPS_KEEP_WEEKLY) continue;
    seenWeeks.add(key);
    keep.add(e.name);
  }

  const prune = parsed.filter((e) => !keep.has(e.name));
  return {
    keep: parsed.filter((e) => keep.has(e.name)),
    prune,
    unrecognized,
    unverified,
  };
}

// ---------------------------------------------------------------------------
// Age helper shared by run-logs, worktrees, and /tmp scratch: "age" is always
// the newest mtime of any file *inside* the tree, never the top-level
// directory mtime (a host reboot resets every top-level /tmp mtime at once).
// ---------------------------------------------------------------------------

/**
 * Returns true as soon as it finds any *leaf* file (or symlink) inside
 * `rootPath` with mtimeMs > cutoffMs, short-circuiting the walk. Directory
 * entries' own mtimes are never compared -- a directory's mtime changes any
 * time an entry is added or removed inside it (e.g. `.git/objects`,
 * `.git/logs` churn from a routine `git status`/`push` even on an otherwise
 * abandoned branch), so treating it as content age would make every git
 * worktree look permanently "fresh". `skipDirNames` lets callers exclude
 * whole subtrees (worktree evaluation uses this to skip `.git` entirely, so
 * VCS bookkeeping never counts as working-tree activity).
 *
 * Does not follow symlinked directories (pnpm-style circular symlinks are
 * common under node_modules). If `rootPath` is itself a plain file, checks
 * its own mtime.
 *
 * A tree with *zero* leaf files anywhere (a brand-new empty directory, e.g.
 * mid `mkdir && git worktree add`) has no file-age evidence at all. Treating
 * that absence as "vacuously old" is the bug this function used to have: it
 * always returned `false` for an empty tree, which every caller inverted
 * into "old enough to delete" -- so a directory created seconds ago read as
 * 30+ days old. Absence of evidence must mean keep, not delete, so an empty
 * tree instead falls back to the root directory's own ctime (inode change
 * time -- the closest available proxy for "created" on Linux, since
 * birthtime isn't reliably exposed) compared against the same cutoff.
 */
export function directoryHasFileNewerThan(rootPath, cutoffMs, skipDirNames = []) {
  let rootStat;
  try {
    rootStat = lstatSync(rootPath);
  } catch {
    return false;
  }
  if (!rootStat.isDirectory()) {
    return rootStat.mtimeMs > cutoffMs;
  }

  const skip = new Set(skipDirNames);
  const stack = [rootPath];
  let sawLeafFile = false;
  while (stack.length > 0) {
    const dir = stack.pop();
    let children;
    try {
      children = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const child of children) {
      if (skip.has(child.name)) continue;
      const childPath = path.join(dir, child.name);
      let st;
      try {
        st = lstatSync(childPath);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        stack.push(childPath);
      } else {
        sawLeafFile = true;
        if (st.mtimeMs > cutoffMs) return true;
      }
    }
  }
  if (sawLeafFile) return false;
  return rootStat.ctimeMs > cutoffMs;
}

// ---------------------------------------------------------------------------
// run-logs: flat age retention + empty-dir cleanup
// ---------------------------------------------------------------------------

/** Recursively collects every regular file under `rootDir` with its mtime. */
export function collectFiles(rootDir) {
  const results = [];
  if (!existsSync(rootDir)) return results;
  const stack = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    let children;
    try {
      children = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const child of children) {
      const childPath = path.join(dir, child.name);
      if (child.isDirectory() && !child.isSymbolicLink()) {
        stack.push(childPath);
      } else {
        let st;
        try {
          st = lstatSync(childPath);
        } catch {
          continue;
        }
        results.push({ path: childPath, mtimeMs: st.mtimeMs, sizeBytes: st.size, dev: st.dev, ino: st.ino, nlink: st.nlink, isFile: st.isFile() });
      }
    }
  }
  return results;
}

export function classifyRunLogFiles(files, nowMs, maxAgeDays) {
  const cutoffMs = nowMs - maxAgeDays * DAY_MS;
  const prune = [];
  const keep = [];
  for (const f of files) {
    if (f.mtimeMs < cutoffMs) prune.push(f);
    else keep.push(f);
  }
  return { keep, prune };
}

/** Removes directories left empty after file deletion, deepest-first. */
function pruneEmptyDirs(rootDir) {
  if (!existsSync(rootDir)) return 0;
  let removed = 0;
  function walk(dir) {
    let children;
    try {
      children = readdirSync(dir, { withFileTypes: true });
    } catch {
      return true;
    }
    let allEmpty = true;
    for (const child of children) {
      const childPath = path.join(dir, child.name);
      if (child.isDirectory() && !child.isSymbolicLink()) {
        const childEmpty = walk(childPath);
        if (childEmpty) {
          try {
            rmSync(childPath, { recursive: false });
            removed += 1;
          } catch {
            allEmpty = false;
          }
        } else {
          allEmpty = false;
        }
      } else {
        allEmpty = false;
      }
    }
    return allEmpty;
  }
  walk(rootDir);
  return removed;
}

// ---------------------------------------------------------------------------
// Worktrees / clones: ~/work/* and ~/pla*
// ---------------------------------------------------------------------------

function runGit(args, cwd) {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return null;
  }
}

/**
 * Classifies a directory as one of:
 *   - "not-a-repo"  -- no .git entry at all
 *   - "safe"        -- git repo, zero tracked modifications, HEAD reachable
 *                       from at least one remote-tracking branch
 *   - "review"      -- git repo with stranded commits and/or tracked edits;
 *                       never deletion-eligible regardless of age
 */
export function classifyWorktree(dirPath) {
  if (!existsSync(path.join(dirPath, ".git"))) {
    return "not-a-repo";
  }
  const status = runGit(["status", "--porcelain", "--untracked-files=no"], dirPath);
  if (status === null) return "review"; // can't prove safety -> exclude
  if (status.trim().length > 0) return "review"; // tracked edits

  const head = runGit(["rev-parse", "HEAD"], dirPath);
  if (head === null) return "review";
  const containing = runGit(["branch", "-r", "--contains", head.trim()], dirPath);
  if (containing === null || containing.trim().length === 0) return "review"; // stranded

  return "safe";
}

/** Lists immediate subdirectories (not files) of `dir`. */
function listSubdirs(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => path.join(dir, e.name));
}

/** Lists immediate entries of `dir` that are directories and match any of `patterns`. */
function listGlobDirs(dir, patterns) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && patterns.some((pattern) => pattern.test(e.name)))
    .map((e) => path.join(dir, e.name));
}

export function scanWorktreeCandidates(config = CONFIG) {
  const seen = new Set();
  const candidates = [];
  for (const root of config.WORKTREE_SCAN_DIRS) {
    for (const p of listSubdirs(root)) {
      if (seen.has(p)) continue;
      seen.add(p);
      candidates.push(p);
    }
  }
  for (const p of listGlobDirs(config.WORKTREE_HOME_GLOB_ROOT, config.WORKTREE_HOME_GLOB_PATTERNS)) {
    if (seen.has(p)) continue;
    seen.add(p);
    candidates.push(p);
  }
  // PLA-15113: the direct child dirs of <work>/wt are a second root (the container itself stays "protected-root").
  for (const p of listSubdirs(wtClosedRoot(config))) {
    if (seen.has(p)) continue;
    seen.add(p);
    candidates.push(p);
  }
  return candidates;
}

/** True when `dirPath` is a direct child of <work>/wt (the PLA-15113 second root). */
export function isWtChild(dirPath, config = CONFIG) {
  const root = path.resolve(wtClosedRoot(config));
  return path.dirname(path.resolve(dirPath)) === root;
}

/** True if `targetPath` resolves to a location inside `candidateDir`. */
export function isPathAncestorOf(candidateDir, targetPath) {
  const rel = path.relative(path.resolve(candidateDir), path.resolve(targetPath));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export function worktreeScanRoots(config = CONFIG) {
  // <work>/wt is a root too (PLA-15113): a reference AT the container (an agent cwd of ~/work/wt) says
  // nothing about one child; a reference inside a child still shields that child.
  return [...config.WORKTREE_SCAN_DIRS, config.WORKTREE_HOME_GLOB_ROOT, wtClosedRoot(config)];
}

function samePathOrReal(a, b) {
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  if (ra === rb) return true;
  return safeRealpath(ra) === safeRealpath(rb);
}

function safeRealpath(p) {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/**
 * First denylist entry at, inside, or containing `dirPath` (lexically or
 * after symlink resolution), or null. Unlike findReferenceOverlap there is
 * NO scan-root exemption: an entry at or above the scan root denies
 * everything under it (fail safe).
 */
export function findDenylistOverlap(dirPath, entries) {
  const forms = (p) => [...new Set([path.resolve(p), safeRealpath(p)])];
  const dirForms = forms(dirPath);
  for (const entry of entries || []) {
    for (const ef of forms(entry.path)) {
      for (const df of dirForms) {
        if (df === ef || isPathAncestorOf(df, ef) || isPathAncestorOf(ef, df)) return entry;
      }
    }
  }
  return null;
}

/** Strict denylist-file parser: one absolute (or ~/) path per line, `#` comments. Throws on a bad line. */
export function parseDenylistText(text, home = HOME) {
  const out = [];
  for (const raw of String(text).split("\n")) {
    const line = raw.replace(/#.*$/, "").trim();
    if (!line) continue;
    const expanded = line.replace(/^(~|\$HOME|%h)(?=\/|$)/, home);
    if (!path.isAbsolute(expanded)) throw new Error(`not an absolute path: ${JSON.stringify(line)}`);
    // PLA-14679: entries are literal paths, never globs. A `foo-*` line would
    // be matched as the literal name `foo-*` and protect nothing, so reject it
    // (loadDenylist then reports "unavailable" and the category deletes nothing).
    if (/[*?[\]]/.test(expanded)) throw new Error(`glob characters are not supported (literal paths only): ${JSON.stringify(line)}`);
    out.push(path.resolve(expanded));
  }
  return out;
}

/** Paths named by adapter-plugins.json (`localPath`, and an absolute `packageName`). Throws on a malformed file. */
export function parseAdapterPluginsJson(text, home = HOME) {
  const data = JSON.parse(text);
  if (!Array.isArray(data)) throw new Error("adapter-plugins.json is not a JSON array");
  const out = [];
  for (const entry of data) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error("adapter-plugins.json entry is not an object");
    }
    for (const key of ["localPath", "packageName"]) {
      const v = entry[key];
      if (typeof v !== "string" || v.trim() === "") continue;
      const expanded = v.trim().replace(/^(~|\$HOME|%h)(?=\/|$)/, home);
      if (path.isAbsolute(expanded)) out.push(path.resolve(expanded));
      else if (key === "localPath") throw new Error(`adapter-plugins.json localPath is not absolute: ${JSON.stringify(v)}`);
      // a non-absolute packageName is an npm package name, not a path
    }
  }
  return out;
}

/**
 * Live-runtime denylist. Never throws. status "unavailable" when ANY source
 * could not be read or parsed (including a MISSING file): the caller must then
 * delete nothing in the worktree category (fail closed).
 */
export function loadDenylist({ config = CONFIG, home = HOME } = {}) {
  const entries = [];
  const errors = [];
  for (const p of config.BUILTIN_DENYLIST || []) entries.push({ path: path.resolve(p), source: "builtin" });
  try {
    const text = readFileSync(config.DENYLIST_FILE, "utf8");
    for (const p of parseDenylistText(text, home)) entries.push({ path: p, source: `denylist-file ${config.DENYLIST_FILE}` });
  } catch (err) {
    errors.push(`denylist file ${config.DENYLIST_FILE}: ${err.message}`);
  }
  try {
    const text = readFileSync(config.ADAPTER_PLUGINS_FILE, "utf8");
    for (const p of parseAdapterPluginsJson(text, home)) {
      entries.push({ path: p, source: `adapter-plugins ${config.ADAPTER_PLUGINS_FILE}` });
    }
  } catch (err) {
    errors.push(`adapter-plugins file ${config.ADAPTER_PLUGINS_FILE}: ${err.message}`);
  }
  return { status: errors.length ? "unavailable" : "ok", entries, errors };
}

/** Optional explicit allowlist. Missing file = empty. Any other read error = empty + error (still default-deny). */
export function loadAllowlist({ config = CONFIG, home = HOME } = {}) {
  try {
    const text = readFileSync(config.ALLOWLIST_FILE, "utf8");
    return { status: "ok", paths: parseKeepList(text, home), errors: [] };
  } catch (err) {
    if (err && err.code === "ENOENT") return { status: "ok", paths: [], errors: [] };
    return { status: "error", paths: [], errors: [`allowlist ${config.ALLOWLIST_FILE}: ${err.message}`] };
  }
}

/**
 * Registered `git worktree`s of the known object stores. The main worktree of
 * a store (first `git worktree list` entry) is NOT included: it is not a
 * deletable worktree. A store that cannot be listed adds an error and no
 * entries (so fewer dirs are eligible, never more). Never throws.
 */
export function parseWorktreeListPorcelain(text) {
  const blocks = String(text).split(/\n\s*\n/).map((b) => b.split("\n"));
  const out = [];
  blocks.forEach((lines, idx) => {
    const wt = lines.find((l) => l.startsWith("worktree "));
    if (!wt || idx === 0) return; // idx 0 = the main worktree
    // PLA-14679: `locked` / `locked <reason>` (git worktree lock) and
    // `prunable <reason>` are attributes of the entry. A locked worktree is
    // someone's explicit "do not remove" and must never be deleted here.
    const locked = lines.some((l) => l === "locked" || l.startsWith("locked "));
    const prunable = lines.some((l) => l === "prunable" || l.startsWith("prunable "));
    out.push({ path: path.resolve(wt.slice("worktree ".length)), locked, prunable });
  });
  return out;
}

export function loadWorktreeRegistry({ config = CONFIG, git = runGit } = {}) {
  const stores = [config.WORKTREE_OBJECT_STORE_DIR, ...(config.WORKTREE_EXTRA_STORES || [])].filter(Boolean);
  const worktrees = [];
  const errors = [];
  for (const store of stores) {
    const out = existsSync(store) ? git(["worktree", "list", "--porcelain"], store) : null;
    if (out === null) {
      errors.push(`git worktree list failed for store ${store}`);
      continue;
    }
    for (const w of parseWorktreeListPorcelain(out)) worktrees.push({ path: w.path, store, locked: w.locked, prunable: w.prunable });
  }
  return { status: errors.length ? "partial" : "ok", worktrees, errors };
}

/**
 * Default-deny: a dir is eligible only when ALL of
 *   - classification is "safe" (a clean, pushed git checkout; `not-a-repo` is NEVER eligible),
 *   - old enough, not self, not DB-registered, not referenced, no keep marker,
 *   - not on the denylist,
 *   - a registered git worktree of a known store, or on the allowlist.
 * `guards` = { denylist: [{path,source}], gitWorktrees: [{path,store}], allowlist: [path] }.
 * Missing guards => nothing eligible. `allowRule` names the rule that allowed it;
 * `skipReason` is the first reason a dir is NOT eligible (null when eligible).
 */
export function evaluateWorktree(dirPath, nowMs, config = CONFIG, registeredPaths = [], referencedPaths = [], guards = {}) {
  // PLA-14947: `<work>/wt` and `<work>/pa-ci` are containers with their own rules
  // (wt-closed, pa-ci-jobs). This 30-day rule must never delete one as a whole.
  const protectedRoot = isProtectedWorkContainer(dirPath, config);
  const classification = classifyWorktree(dirPath);
  const wtChild = isWtChild(dirPath, config);
  const cutoffMs = nowMs - (wtChild ? config.WT_CHILD_MAX_AGE_DAYS : config.WORKTREE_MAX_AGE_DAYS) * DAY_MS;
  const isOldEnough = !directoryHasFileNewerThan(dirPath, cutoffMs, [".git"]);
  // wt children only: any untracked (not ignored) file keeps the dir. classifyWorktree ignores
  // untracked files; for a worktree they would be lost on delete. A git failure = keep.
  let hasUntracked = false;
  if (wtChild && classification === "safe") {
    const st = runGit(["status", "--porcelain"], dirPath);
    hasUntracked = st === null || st.trim().length > 0;
  }
  const isSelf = isPathAncestorOf(dirPath, config.SELF_SCRIPT_PATH);
  const registeredRoot = findRegisteredOverlap(dirPath, registeredPaths);
  const reference = findReferenceOverlap(dirPath, referencedPaths, worktreeScanRoots(config));
  const keepMarker = hasKeepMarker(dirPath, config);
  const denied = findDenylistOverlap(dirPath, guards.denylist || []);
  const gitWorktree = (guards.gitWorktrees || []).find((w) => samePathOrReal(w.path, dirPath)) || null;
  const allowlisted = (guards.allowlist || []).some((p) => samePathOrReal(p, dirPath));
  // A locked git worktree is treated as NOT registered, and the lock also
  // beats an allowlist line (PLA-14679): the lock is an explicit keep.
  const lockedWorktree = Boolean(gitWorktree && gitWorktree.locked);
  let allowRule = null;
  if (classification === "safe" && !lockedWorktree) {
    if (gitWorktree) allowRule = `registered-git-worktree (store ${gitWorktree.store})`;
    else if (allowlisted) allowRule = "allowlist";
  }
  let skipReason = null;
  if (protectedRoot) skipReason = "protected-root";
  else if (classification === "not-a-repo") skipReason = "not-a-repo";
  else if (classification !== "safe") skipReason = classification;
  else if (hasUntracked) skipReason = "untracked-files";
  else if (denied) skipReason = `denylist (${denied.source}: ${denied.path})`;
  else if (isSelf) skipReason = "self";
  else if (registeredRoot !== null) skipReason = "db-registered";
  else if (reference !== null) skipReason = "referenced";
  else if (keepMarker) skipReason = "keep-marker";
  else if (!isOldEnough) skipReason = "too-new";
  else if (lockedWorktree) skipReason = "locked-worktree";
  else if (allowRule === null) skipReason = "unregistered-clone";
  const eligible = skipReason === null;
  return {
    path: dirPath,
    classification,
    protectedRoot,
    wtChild,
    hasUntracked,
    isOldEnough,
    isSelf,
    registeredRoot,
    reference,
    keepMarker,
    denied,
    lockedWorktree,
    allowRule,
    skipReason,
    eligible,
  };
}

/**
 * Counts `git worktree list` registrations under `storeDir`, or `null` if
 * `storeDir` isn't a usable git directory (e.g. not present in a sandbox).
 */
function countWorktreeRegistrations(storeDir) {
  const out = runGit(["worktree", "list", "--porcelain"], storeDir);
  if (out === null) return null;
  return out.split("\n").filter((line) => line.startsWith("worktree ")).length;
}

/**
 * Runs `git worktree prune` against the shared object store so directories
 * this janitor just deleted don't leave dangling worktree registrations
 * behind. Best-effort: returns `null` (not an error) if `storeDir` doesn't
 * exist or isn't a git directory, which is expected in isolated test
 * sandboxes that don't model the real shared store.
 */
function pruneWorktreeRegistrations(storeDir) {
  if (!existsSync(storeDir)) return null;
  const before = countWorktreeRegistrations(storeDir);
  if (before === null) return null;
  runGit(["worktree", "prune"], storeDir);
  const after = countWorktreeRegistrations(storeDir);
  if (after === null) return null;
  return { before, after, pruned: before - after };
}

// ---------------------------------------------------------------------------
// DB-registered plugin package paths (the 2026-09-09 live-deploy reap fix)
// ---------------------------------------------------------------------------

/**
 * Extract the embedded-Postgres data directory from a `ps ax -o command`
 * snapshot. Unlike the messenger drift-check (which takes the first
 * `postgres -D` line and can be fooled by an unrelated staging cluster),
 * this prefers the data dir under the Paperclip instance directory and only
 * falls back to the first match when no instance dir is present.
 */
export function parseEmbeddedPostgresDataDir(psText) {
  const matches = [];
  for (const line of String(psText).split("\n")) {
    const m = line.match(/(?:^|\/)postgres\b.*?\s-D\s+(\S+)/);
    if (m) matches.push(m[1]);
  }
  if (matches.length === 0) return null;
  return (
    matches.find((d) => d.includes(`${path.sep}.paperclip${path.sep}instances${path.sep}default${path.sep}db`)) ||
    matches[0]
  );
}

/**
 * Parse `-p <port>` and `unix_socket_directories=<dir>` out of a
 * postmaster.opts file. The file quotes each argument (`"-p" "54329"`), so
 * both patterns tolerate quote characters in either position. The live
 * cluster on this host is UNIX-socket-only (listen_addresses is empty), so
 * the socket dir -- not a TCP host -- is the connection path.
 */
export function parsePostmasterOpts(optsText) {
  const port = optsText.match(/-p"?\s*"?(\d+)/);
  const sock = optsText.match(/unix_socket_directories="?([^"\s]+)/);
  return {
    port: port ? Number(port[1]) : null,
    socketDir: sock ? sock[1] : null,
  };
}

/**
 * Resolve the embedded-Postgres password without ever logging it:
 *   (a) PGPASSWORD from the environment, when set and non-empty;
 *   (b) the host credential file `<dataDir>.pg-credential`, read only when it
 *       is mode 0600 (any looser mode is refused, not silently trusted -- same
 *       policy as the messenger drift check).
 * The value must never appear in logs, output, or error messages.
 */
export function resolveDbCredential({ env = {}, dataDir, io } = {}) {
  const _io = io ?? {
    exists: (p) => existsSync(p),
    mode: (p) => statSync(p).mode & 0o777,
    read: (p) => readFileSync(p, "utf8"),
  };
  if (env.PGPASSWORD) return { password: env.PGPASSWORD, source: "env" };
  if (!dataDir) throw new Error("no embedded-postgres data dir; cannot locate credential file");
  const credPath = `${dataDir}${CONFIG.PG_CREDENTIAL_SUFFIX}`;
  if (!_io.exists(credPath)) throw new Error(`credential file ${credPath} not found`);
  const mode = _io.mode(credPath);
  if (mode !== 0o600) {
    throw new Error(`credential file ${credPath} has mode ${mode.toString(8)}, expected 600 -- refusing`);
  }
  const password = _io.read(credPath).trim();
  if (!password) throw new Error(`credential file ${credPath} is empty`);
  return { password, source: "credfile" };
}

function importPgModule(config) {
  // `pg` is a CommonJS package; ES-module import() cannot resolve a package
  // by directory path, so load it through createRequire, which can.
  const errors = [];
  const require = createRequire(import.meta.url);
  for (const candidate of config.PG_MODULE_PATHS) {
    try {
      const mod = require(candidate);
      return { mod: mod.default ?? mod, via: candidate };
    } catch (err) {
      errors.push(`${candidate}: ${err.message.split("\n")[0]}`);
    }
  }
  throw new Error(
    `no usable pg module (tried ${config.PG_MODULE_PATHS.length} location(s)): ${errors.join("; ")}`,
  );
}

/**
 * Open a short-lived client to the embedded Postgres over its UNIX socket,
 * run `fn(client)`, close. Throws on any failure -- callers fail closed.
 * The credential is read in-process and never logged.
 */
async function withDbClient(config, fn) {
  let psText = "";
  try {
    psText = execFileSync("ps", ["ax", "-o", "command"], { encoding: "utf8" });
  } catch (err) {
    throw new Error(`ps failed: ${err.message}`);
  }
  const dataDir = config.PG_DATA_DIR || parseEmbeddedPostgresDataDir(psText);
  if (!dataDir) throw new Error("no embedded-postgres `postgres -D <dataDir>` process found");
  let optsText = "";
  try {
    optsText = readFileSync(path.join(dataDir, "postmaster.opts"), "utf8");
  } catch {
    // postmaster.opts missing: socket/port must come from somewhere else
  }
  const { port, socketDir } = parsePostmasterOpts(optsText);
  if (!socketDir) throw new Error(`could not read unix_socket_directories from ${path.join(dataDir, "postmaster.opts")}`);
  const { password, source: credSource } = resolveDbCredential({ env: process.env, dataDir });
  const { mod: pg, via: pgVia } = importPgModule(config);
  const client = new pg.Client({
    host: socketDir,
    port: port || config.PG_PORT,
    user: config.PG_USER,
    password,
    database: config.PG_DATABASE,
  });
  try {
    await client.connect();
  } catch (err) {
    throw new Error(
      `connect to embedded Postgres over socket ${socketDir} port ${port || config.PG_PORT} ` +
        `(credential from ${credSource}, pg from ${pgVia}) failed: ${err.message}`,
    );
  }
  try {
    const rows = await fn(client);
    return { rows, meta: { socketDir, port: port || config.PG_PORT } };
  } finally {
    try {
      await client.end();
    } catch {
      // already closed
    }
  }
}

/**
 * Load the set of registered plugin install roots (`plugins.package_path`)
 * from the embedded Postgres over its UNIX socket. Never throws: any failure
 * returns { status: "unavailable", error } and every caller must fail CLOSED
 * (treat every scanned directory as potentially registered -- delete nothing
 * in the directory categories) until the lookup works again. Under-deleting
 * is recoverable; deleting a live install is not.
 */
export async function loadRegisteredPackagePaths({ config = CONFIG } = {}) {
  if (config.REGISTERED_PATHS_JSON_OVERRIDE) {
    try {
      const parsed = JSON.parse(config.REGISTERED_PATHS_JSON_OVERRIDE);
      if (!Array.isArray(parsed)) throw new Error("override is not a JSON array");
      return {
        status: "ok",
        paths: [...new Set(parsed.map((p) => path.resolve(String(p))))].sort(),
        source: "json-override",
      };
    } catch (err) {
      return {
        status: "unavailable",
        paths: [],
        source: "json-override",
        error: `bad PLA_JANITOR_REGISTERED_PATHS_JSON: ${err.message}`,
      };
    }
  }
  try {
    const { rows, meta } = await withDbClient(config, async (client) =>
      (await client.query("SELECT package_path FROM plugins WHERE package_path IS NOT NULL")).rows,
    );
    const paths = [...new Set(rows.map((r) => path.resolve(String(r.package_path))))].sort();
    return { status: "ok", paths, source: "db", socketDir: meta.socketDir, port: meta.port, rowCount: rows.length };
  } catch (err) {
    return { status: "unavailable", paths: [], source: "db", error: err.message };
  }
}

/**
 * Return the registered path that overlaps `dirPath`, or null. Overlap means
 * either side is equal to or an ancestor of the other: a candidate AT or
 * INSIDE a registered root must never be deleted, and a candidate that
 * CONTAINS a registered root must never be deleted either (deleting the
 * parent would destroy the registered install inside it).
 */
export function findRegisteredOverlap(dirPath, registeredPaths) {
  if (!registeredPaths || registeredPaths.length === 0) return null;
  const resolved = path.resolve(dirPath);
  for (const registered of registeredPaths) {
    const regResolved = path.resolve(registered);
    if (regResolved === resolved) return regResolved;
    if (isPathAncestorOf(regResolved, resolved)) return regResolved; // candidate inside registered root
    if (isPathAncestorOf(resolved, regResolved)) return regResolved; // registered root inside candidate
  }
  return null;
}

// ---------------------------------------------------------------------------
// Live-reference guard (the 2026-10-03 inbox-watchdog reap fix)
// ---------------------------------------------------------------------------

const ABS_PATH_RE = /(?:%h|\$\{HOME\}|\$HOME|~)?\/[A-Za-z0-9._\-+@%/]+/g;

/**
 * Extract absolute paths from free text (a cron line, a unit directive, a
 * routine description, an adapter_config string). `~`, `$HOME`, `${HOME}`
 * and systemd `%h` are expanded to `home`. Pure.
 */
export function extractPathsFromText(text, home = HOME) {
  if (typeof text !== "string" || !text) return [];
  const out = new Set();
  for (const m of text.matchAll(ABS_PATH_RE)) {
    let p = m[0];
    // a bare "/x" fragment inside a URL or word (e.g. "http://h/x", "a/b") is not a path
    const before = m.index > 0 ? text[m.index - 1] : "";
    if (!/^(%h|\$|~)/.test(p) && before && !/[\s"'=:(`,;|&<>\[{]/.test(before)) continue;
    if (/^[^/]*\/\//.test(p) || p.startsWith("//")) continue;
    p = p.replace(/^(%h|\$\{HOME\}|\$HOME|~)(?=\/)/, home);
    p = p.replace(/[.,:;]+$/, "");
    if (p.length < 2) continue;
    out.add(path.resolve(p));
  }
  return [...out];
}

/** Parse a systemd unit: paths from ExecStart*, WorkingDirectory, EnvironmentFile. Pure. */
export function extractPathsFromUnit(unitText, home = HOME) {
  const out = new Set();
  for (const raw of String(unitText).split("\n")) {
    const m = raw.match(/^\s*(ExecStart\w*|ExecStop\w*|WorkingDirectory|EnvironmentFile)\s*=\s*(.*)$/);
    if (!m) continue;
    const value = m[2].replace(/^[-@:+!]+/, "");
    for (const p of extractPathsFromText(value, home)) out.add(p);
  }
  return [...out];
}

function collectJsonStrings(value, out = []) {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const v of value) collectJsonStrings(v, out);
  else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      out.push(k);
      collectJsonStrings(v, out);
    }
  }
  return out;
}

/** Paths referenced anywhere in an agent adapter_config (command, cwd, args, env values...). Pure. */
export function extractPathsFromAdapterConfig(adapterConfig, home = HOME) {
  let cfg = adapterConfig;
  if (typeof cfg === "string") {
    try {
      cfg = JSON.parse(cfg);
    } catch {
      return extractPathsFromText(cfg, home);
    }
  }
  const out = new Set();
  for (const s of collectJsonStrings(cfg)) for (const p of extractPathsFromText(s, home)) out.add(p);
  return [...out];
}

/** Parse keep.txt: one absolute (or ~/) path per line; `#` comments. Pure. */
export function parseKeepList(text, home = HOME) {
  const out = [];
  for (const raw of String(text).split("\n")) {
    const line = raw.replace(/#.*$/, "").trim();
    if (!line) continue;
    const expanded = line.replace(/^(~|\$HOME|%h)(?=\/|$)/, home);
    if (!path.isAbsolute(expanded)) continue;
    out.push(path.resolve(expanded));
  }
  return out;
}

async function loadDbReferenceRows(config) {
  if (config.DB_REFS_JSON_OVERRIDE) {
    const parsed = JSON.parse(config.DB_REFS_JSON_OVERRIDE);
    if (parsed && parsed.fail) throw new Error(String(parsed.fail));
    return { routines: parsed.routines || [], agents: parsed.agents || [] };
  }
  const { rows } = await withDbClient(config, async (client) => {
    const routines = (
      await client.query("SELECT id, title, description FROM routines WHERE status <> 'archived'")
    ).rows;
    const agents = (
      await client.query("SELECT id, name, adapter_config FROM agents WHERE status <> 'terminated'")
    ).rows;
    return { routines, agents };
  });
  return rows;
}

/**
 * Build the set of live-referenced paths. Never throws. Returns
 * { status: "ok"|"unavailable", refs: [{ path, source }], errors: [...] }.
 * status is "unavailable" if ANY source failed; the caller must then delete
 * nothing in the worktree category (fail closed). `refs` still carries what
 * the readable sources found, so the report stays informative.
 */
export async function loadReferencedPaths({ config = CONFIG, home = HOME } = {}) {
  const refs = [];
  const errors = [];
  const add = (paths, source) => {
    for (const p of paths) refs.push({ path: p, source });
  };

  // (a) crontab
  try {
    let text;
    if (config.CRONTAB_FILE_OVERRIDE) {
      text = readFileSync(config.CRONTAB_FILE_OVERRIDE, "utf8");
    } else {
      try {
        text = execFileSync("crontab", ["-l"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30000 });
      } catch (err) {
        const stderr = String(err.stderr || "");
        if (/no crontab for/i.test(stderr)) text = "";
        else throw new Error(`crontab -l failed: ${stderr.trim() || err.message}`);
      }
    }
    for (const line of text.split("\n")) {
      if (/^\s*#/.test(line)) continue;
      add(extractPathsFromText(line, home), "crontab");
    }
  } catch (err) {
    errors.push(`crontab: ${err.message}`);
  }

  // (b) systemd user units
  try {
    const dir = config.SYSTEMD_USER_DIR;
    if (existsSync(dir)) {
      for (const name of readdirSync(dir).sort()) {
        if (!/\.(service|timer)$/.test(name)) continue;
        const full = path.join(dir, name);
        let st;
        try {
          st = statSync(full); // follows symlinks into *.wants/
        } catch {
          continue; // dangling symlink: unit cannot run
        }
        if (!st.isFile()) continue;
        add(extractPathsFromUnit(readFileSync(full, "utf8"), home), `systemd ${name}`);
      }
    }
  } catch (err) {
    errors.push(`systemd user units: ${err.message}`);
  }

  // (c) routines + (d) agents
  try {
    const { routines, agents } = await loadDbReferenceRows(config);
    for (const r of routines) {
      const label = `routine ${r.id ?? r.title ?? "?"}`;
      add(extractPathsFromText(`${r.title ?? ""}\n${r.description ?? ""}`, home), label);
    }
    for (const a of agents) {
      add(extractPathsFromAdapterConfig(a.adapter_config, home), `agent ${a.name ?? a.id ?? "?"}`);
    }
  } catch (err) {
    errors.push(`db routines/agents: ${err.message}`);
  }

  // explicit keep-list file
  try {
    if (existsSync(config.KEEP_LIST_FILE)) {
      add(parseKeepList(readFileSync(config.KEEP_LIST_FILE, "utf8"), home), `keep-list ${config.KEEP_LIST_FILE}`);
    }
  } catch (err) {
    errors.push(`keep-list: ${err.message}`);
  }

  return { status: errors.length ? "unavailable" : "ok", refs, errors };
}

/**
 * First reference overlapping `dirPath` (at, inside, or containing), or null.
 * References at or above a scan root (e.g. an agent cwd of `$HOME`, or a cron
 * line naming `~/work`) are ignored: they would shield every candidate and
 * say nothing about which subdirectory is live.
 */
export function findReferenceOverlap(dirPath, refs, scanRoots = []) {
  const resolved = path.resolve(dirPath);
  const roots = scanRoots.map((r) => path.resolve(r));
  for (const ref of refs || []) {
    const p = path.resolve(ref.path);
    if (roots.some((root) => p === root || isPathAncestorOf(p, root))) continue;
    if (p === resolved || isPathAncestorOf(resolved, p) || isPathAncestorOf(p, resolved)) return ref;
  }
  return null;
}

export function hasKeepMarker(dirPath, config = CONFIG) {
  return existsSync(path.join(dirPath, config.KEEP_MARKER_NAME));
}

// ---------------------------------------------------------------------------
// /tmp agent scratch
// ---------------------------------------------------------------------------

export function scanTmpCandidates(config = CONFIG) {
  if (!existsSync(config.TMP_DIR)) return [];
  return readdirSync(config.TMP_DIR, { withFileTypes: true })
    .filter((e) => config.TMP_SCRATCH_PATTERNS.some((pattern) => pattern.test(e.name)))
    .map((e) => path.join(config.TMP_DIR, e.name));
}

/** Per-pattern retention/in-use override for a scratch entry name, or null. */
export function tmpScratchRuleFor(name, config = CONFIG) {
  return (config.TMP_SCRATCH_RULE_OVERRIDES || []).find((r) => r.pattern.test(name)) || null;
}

/**
 * `live` is the result of collectLivePaths(). It is only consulted for rules
 * with `skipInUse`; when it is missing or `!live.ok` such an entry is NOT
 * eligible (fail closed: under-deleting is recoverable, deleting a dir a
 * running test uses is not).
 */
export function evaluateTmpEntry(entryPath, nowMs, config = CONFIG, registeredPaths = [], live = null) {
  const rule = tmpScratchRuleFor(path.basename(entryPath), config);
  const maxAgeMs = rule?.maxAgeHours !== undefined ? rule.maxAgeHours * 60 * 60 * 1000 : config.TMP_MAX_AGE_DAYS * DAY_MS;
  const cutoffMs = nowMs - maxAgeMs;
  const registeredRoot = findRegisteredOverlap(entryPath, registeredPaths);
  let inUse = false;
  let liveScanFailed = false;
  if (rule?.skipInUse) {
    if (live && live.ok) inUse = isEntryInUse(entryPath, live.paths);
    else liveScanFailed = true;
  }
  const eligible =
    !directoryHasFileNewerThan(entryPath, cutoffMs) && registeredRoot === null && !inUse && !liveScanFailed;
  return { path: entryPath, eligible, registeredRoot, inUse, liveScanFailed, skipInUse: Boolean(rule?.skipInUse) };
}

// ---------------------------------------------------------------------------
// /tmp unmatched agent scratch (any name, owned by the agent uid)
// ---------------------------------------------------------------------------

/**
 * Pure structural filter for one top-level /tmp entry. Returns the exclusion
 * reason, or null when the entry may be age-checked. `entry` is
 * `{ name, uid, kind }` with kind one of dir|file|symlink|socket|fifo|other.
 * Anything that is not a plain dir/file is excluded (sockets/FIFOs are live
 * IPC endpoints; symlinks are not ours to judge).
 */
export function tmpUnmatchedExclusionReason(entry, config = CONFIG) {
  if (config.TMP_SCRATCH_PATTERNS.some((p) => p.test(entry.name))) return "pattern-category";
  if (config.TMP_UNMATCHED_EXCLUDE_PATTERNS.some((p) => p.test(entry.name))) return "protected-name";
  if (entry.kind !== "dir" && entry.kind !== "file") return `special-file:${entry.kind}`;
  if (entry.uid !== config.TMP_OWNER_UID) return "foreign-owner";
  return null;
}

function statKind(st) {
  if (st.isDirectory()) return "dir";
  if (st.isFile()) return "file";
  if (st.isSymbolicLink()) return "symlink";
  if (st.isSocket()) return "socket";
  if (st.isFIFO()) return "fifo";
  return "other";
}

/**
 * Collect every path that is the cwd, root, or an open fd target of a live
 * process. Returns { ok: false } when /proc cannot be read at all, and also
 * when not a single cwd link was readable (a hardened /proc would otherwise
 * look like "no live users" -- the unsafe answer). Per-process races
 * (process exits mid-scan) are skipped.
 */
export function collectLiveProcessPaths(procDir = CONFIG.PROC_DIR) {
  let pids;
  try {
    pids = readdirSync(procDir).filter((n) => /^\d+$/.test(n));
  } catch (err) {
    return { ok: false, error: `cannot read ${procDir}: ${err.message}`, paths: new Set() };
  }
  const paths = new Set();
  let cwdReads = 0;
  for (const pid of pids) {
    const base = path.join(procDir, pid);
    for (const link of ["cwd", "root"]) {
      try {
        paths.add(readlinkSync(path.join(base, link)).replace(/ \(deleted\)$/, ""));
        if (link === "cwd") cwdReads += 1;
      } catch {
        // exited or not ours
      }
    }
    // mmap'd files (shared libs, node addons, sqlite -shm) of a live process.
    try {
      for (const line of readFileSync(path.join(base, "maps"), "utf8").split("\n")) {
        const i = line.indexOf("/");
        if (i >= 0) paths.add(line.slice(i).replace(/ \(deleted\)$/, ""));
      }
    } catch {
      // exited or not ours
    }
    let fds = [];
    try {
      fds = readdirSync(path.join(base, "fd"));
    } catch {
      continue;
    }
    for (const fd of fds) {
      try {
        const target = readlinkSync(path.join(base, "fd", fd));
        if (target.startsWith("/")) paths.add(target.replace(/ \(deleted\)$/, ""));
      } catch {
        // fd closed mid-scan
      }
    }
  }
  if (cwdReads === 0) {
    return { ok: false, error: `no readable /proc/*/cwd among ${pids.length} pid(s)`, paths };
  }
  return { ok: true, paths };
}

/**
 * Host paths bind-mounted into running containers. Root-owned container
 * processes are invisible to the /proc scan (we run as the agent uid), so
 * every running container's mount Sources count as live. Any docker failure
 * => { ok: false } (caller fails the category closed). `exec` is injectable.
 */
export function collectDockerMountSources(exec = (bin, args) => execFileSync(bin, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 60000 })) {
  try {
    const ids = exec("docker", ["ps", "-q"]).split(/\s+/).filter(Boolean);
    const paths = new Set();
    if (ids.length === 0) return { ok: true, paths };
    const info = JSON.parse(exec("docker", ["inspect", ...ids]));
    for (const c of info) for (const m of c.Mounts || []) if (m.Source) paths.add(m.Source);
    return { ok: true, paths };
  } catch (err) {
    return { ok: false, error: `docker mount scan failed: ${err.message}`, paths: new Set() };
  }
}

/** /proc scan + docker mount sources, fail closed if either fails. */
export function collectLivePaths(config = CONFIG) {
  const proc = collectLiveProcessPaths(config.PROC_DIR);
  if (!proc.ok) return proc;
  const docker = (config.DOCKER_MOUNTS || collectDockerMountSources)();
  if (!docker.ok) return { ok: false, error: docker.error, paths: proc.paths };
  return { ok: true, paths: new Set([...proc.paths, ...docker.paths]), dockerMounts: docker.paths.size };
}

/** True when any live-process path is the entry itself or inside it. */
export function isEntryInUse(entryPath, livePaths) {
  const resolved = path.resolve(entryPath);
  for (const p of livePaths) {
    if (p === resolved || isPathAncestorOf(resolved, p)) return true;
  }
  return false;
}

/**
 * Scan and classify the unmatched category. Pure given its inputs except for
 * filesystem reads under config.TMP_DIR. `live` is the result of
 * collectLiveProcessPaths(); when !live.ok, nothing is eligible (fail closed).
 */
export function evaluateTmpUnmatched(nowMs, config = CONFIG, { live, registeredPaths = [] } = {}) {
  const out = { candidates: [], excluded: [] };
  if (!existsSync(config.TMP_DIR)) return out;
  const cutoffMs = nowMs - config.TMP_UNMATCHED_MAX_AGE_DAYS * DAY_MS;
  for (const name of readdirSync(config.TMP_DIR)) {
    const p = path.join(config.TMP_DIR, name);
    let st;
    try {
      st = lstatSync(p);
    } catch {
      continue;
    }
    const reason = tmpUnmatchedExclusionReason({ name, uid: st.uid, kind: statKind(st) }, config);
    if (reason === "pattern-category") continue; // handled by the pattern rule
    if (reason) {
      out.excluded.push({ path: p, reason });
      continue;
    }
    const registeredRoot = findRegisteredOverlap(p, registeredPaths);
    if (registeredRoot) {
      out.excluded.push({ path: p, reason: "registered-package-path" });
      continue;
    }
    const age = strictNewestLeafMtime(p, config.TMP_AGE_LSTAT || lstatSync);
    if (!age.ok) {
      out.excluded.push({ path: p, reason: "age-walk-error" });
      continue;
    }
    if (age.newestMtimeMs > cutoffMs) continue; // fresh -- not a candidate
    if (!live || !live.ok) {
      out.excluded.push({ path: p, reason: "live-process-scan-failed" });
      continue;
    }
    if (isEntryInUse(p, live.paths)) {
      out.excluded.push({ path: p, reason: "in-use-by-live-process" });
      continue;
    }
    out.candidates.push({ path: p, newestMtimeMs: age.newestMtimeMs });
  }
  return out;
}

/**
 * Fail-closed age signal for the unmatched /tmp category. newest = max of
 * every leaf mtime, every directory mtime (root included), and the top-level
 * entry's own ctime. Directory mtimes and the top-level ctime cannot be
 * carried over by `cp -a` / `tar x` / `npm pack` extracts (those preserve
 * leaf mtimes only), so a tree copied in yesterday reads as fresh. Inner
 * ctimes are deliberately NOT used: hardlink-count changes (store prune,
 * sibling deletes) bump them and would make every tree look fresh.
 * ANY readdir/lstat error => { ok: false } (caller keeps the entry).
 * `lstat` is injectable for tests (ctime cannot be set with utimes).
 */
export function strictNewestLeafMtime(rootPath, lstat = lstatSync) {
  let rootStat;
  try {
    rootStat = lstat(rootPath);
  } catch {
    return { ok: false };
  }
  let newest = Math.max(rootStat.mtimeMs, rootStat.ctimeMs);
  if (!rootStat.isDirectory()) return { ok: true, newestMtimeMs: newest };
  const stack = [rootPath];
  while (stack.length) {
    const dir = stack.pop();
    let children;
    try {
      children = readdirSync(dir, { withFileTypes: true });
    } catch {
      return { ok: false };
    }
    for (const c of children) {
      const cp = path.join(dir, c.name);
      let st;
      try {
        st = lstat(cp);
      } catch {
        return { ok: false };
      }
      newest = Math.max(newest, st.mtimeMs);
      if (st.isDirectory()) stack.push(cp);
    }
  }
  return { ok: true, newestMtimeMs: newest };
}

/** Newest leaf mtime under a path (for reporting age only). */
export function newestLeafMtimeMs(rootPath) {
  let newest = 0;
  let rootStat;
  try {
    rootStat = lstatSync(rootPath);
  } catch {
    return 0;
  }
  if (!rootStat.isDirectory()) return rootStat.mtimeMs;
  const stack = [rootPath];
  while (stack.length) {
    const dir = stack.pop();
    let children;
    try {
      children = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const c of children) {
      const cp = path.join(dir, c.name);
      if (c.isDirectory()) stack.push(cp);
      else {
        try {
          newest = Math.max(newest, lstatSync(cp).mtimeMs);
        } catch {
          // gone
        }
      }
    }
  }
  return newest || rootStat.ctimeMs;
}

/** Report-only list of big paths outside janitor roots. Never deletes. */
export function scanOwnerDecisionPaths(config = CONFIG) {
  const paths = [...config.OWNER_DECISION_PATHS];
  for (const g of config.OWNER_DECISION_GLOBS) {
    try {
      for (const n of readdirSync(g.dir)) if (g.pattern.test(n)) paths.push(path.join(g.dir, n));
    } catch {
      // dir missing
    }
  }
  return paths
    .filter((p) => existsSync(p))
    .sort()
    .map((p) => ({ path: p, sizeBytes: duBytes(p), newestMtimeMs: newestLeafMtimeMs(p) }));
}

function duBytes(p) {
  const r = linkAwareBytes(p, 10 * 60 * 1000);
  return r === null ? dirSizeBytes(p) : r.bytes; // dirSizeBytes is link-aware too
}

// ---------------------------------------------------------------------------
// Disk alarm
// ---------------------------------------------------------------------------

/** Parses the Use% column out of `df -kP <path>` output. */
export function parseDfUsePercent(dfOutput) {
  const lines = dfOutput.trim().split("\n");
  const dataLine = lines[lines.length - 1];
  const fields = dataLine.trim().split(/\s+/);
  const pctField = fields[fields.length - 2]; // ... Use% Mounted-on
  const match = /^(\d+)%$/.exec(pctField);
  if (!match) return null;
  return Number(match[1]);
}

export function checkDiskUsage(diskPath = CONFIG.DISK_ALARM_PATH) {
  const output = execFileSync("df", ["-kP", diskPath], { encoding: "utf8" });
  const usePercent = parseDfUsePercent(output);
  return { usePercent, raw: output.trim() };
}

/** Reads the bearer token from the scoped janitor key file
 * (~/.paperclip/keys/janitor.key, raw token). Fail-closed: a missing,
 * empty, or malformed file returns null; there is no fallback to auth.json.
 * Never embeds a credential in this script or any committed file. */
export function readApiCredential(config = CONFIG) {
  let raw;
  try {
    raw = readFileSync(config.PAPERCLIP_KEY_FILE_PATH, "utf8");
  } catch {
    return null;
  }
  const token = raw.trim();
  if (!token || /\s/.test(token) || token.startsWith("{")) return null;
  const apiBase = process.env.PAPERCLIP_RUNTIME_API_URL || config.PAPERCLIP_API_BASE_FALLBACK;
  return { apiBase, token };
}

// Statuses that count as "still open" for alarm dedup -- everything except
// terminal states. Combined with the `q` text search below (title matches
// rank first per the issues search endpoint), this keeps the dedup lookup
// on the marker's own issue even once the company has many open issues,
// instead of depending on it staying on an unfiltered first page.
const ALARM_OPEN_STATUSES = ["backlog", "todo", "in_progress", "in_review", "blocked"];

export function dailyBumpMarker(nowMs) {
  return `<!-- host-disk-janitor:daily-bump ${new Date(nowMs).toISOString().slice(0, 10)} -->`;
}

/**
 * File or bump the disk alarm so a named owner always wakes:
 *   - no open alarm  -> create it assigned to DISK_ALARM_ASSIGNEE_AGENT_ID, status todo.
 *   - open alarm     -> if unassigned or backlog, assign + todo; then post at
 *                       most ONE comment per UTC day (idempotent via a dated
 *                       marker in the comment body, so re-runs converge).
 * `fetchImpl` is injectable for tests. The token is only ever placed in the
 * Authorization header -- never logged or returned.
 */
export async function fileDiskAlarmIssue({
  usePercent,
  threshold,
  companyId,
  credential,
  nowMs = Date.now(),
  config = CONFIG,
  fetchImpl = fetch,
  // PLA-14720: the refill watch reuses this one filing path (dedup, assignee,
  // one comment per UTC day) with its own marker/title/body. Defaults keep the
  // disk-alarm behavior byte-for-byte.
  marker = config.DISK_ALARM_ISSUE_TITLE_MARKER,
  title: titleOverride = null,
  description: descriptionOverride = null,
  dailyBody: dailyBodyOverride = null,
  priority = "high",
  // PLA-14801: name of a state file (in config.STATE_DIR) that records the
  // UTC day of the last CREATE. The open-issue search cannot see an issue that
  // was closed the same day, so without the receipt a rerun would create a
  // second one. Default null keeps the disk-alarm behavior unchanged.
  receiptFile = null,
}) {
  const assignee = config.DISK_ALARM_ASSIGNEE_AGENT_ID;
  const createUrl = `${credential.apiBase}/api/companies/${companyId}/issues`;
  const searchUrl =
    `${createUrl}?q=${encodeURIComponent(marker)}&status=${encodeURIComponent(ALARM_OPEN_STATUSES.join(","))}`;
  const headers = { Authorization: `Bearer ${credential.token}`, "Content-Type": "application/json" };

  let existing = null;
  try {
    const listResp = await fetchImpl(searchUrl, { headers });
    if (listResp.ok) {
      const body = await listResp.json();
      const issues = Array.isArray(body) ? body : body.issues || body.data || [];
      existing =
        issues.find(
          (issue) =>
            typeof issue.title === "string" &&
            issue.title.includes(marker) &&
            !["done", "closed", "cancelled"].includes(String(issue.status).toLowerCase()),
        ) || null;
    }
  } catch {
    // Best-effort dedup only; fall through and attempt to create.
  }

  if (existing) {
    const ref = existing.identifier || existing.id;
    const result = { created: false, reason: "alarm issue already open", identifier: ref, reassigned: false, commented: false };
    const issueUrl = `${credential.apiBase}/api/issues/${existing.id}`;
    if (!existing.assigneeAgentId || String(existing.status).toLowerCase() === "backlog") {
      const patch = await fetchImpl(issueUrl, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ assigneeAgentId: existing.assigneeAgentId || assignee, status: "todo" }),
      });
      result.reassigned = patch.ok;
      if (!patch.ok) result.reassignError = `HTTP ${patch.status}`;
    }
    const dayMarker = dailyBumpMarker(nowMs);
    let alreadyToday = null;
    try {
      const cResp = await fetchImpl(`${issueUrl}/comments`, { headers });
      if (cResp.ok) {
        const cBody = await cResp.json();
        const comments = Array.isArray(cBody) ? cBody : cBody.comments || cBody.data || [];
        alreadyToday = comments.some((c) => typeof c.body === "string" && c.body.includes(dayMarker));
      }
    } catch {
      // unknown -> do not comment (never spam on a flaky read)
    }
    if (alreadyToday === false) {
      const body = dailyBodyOverride !== null
        ? `${dailyBodyOverride}\n${dayMarker}`
        : [
            `host-disk-janitor: root disk still at **${usePercent}%** (threshold ${threshold}%).`,
            ``,
            `See the janitor log and \`node scripts/host-disk-janitor.mjs --dry-run\` for reclaim candidates.`,
            dayMarker,
          ].join("\n");
      const post = await fetchImpl(`${issueUrl}/comments`, { method: "POST", headers, body: JSON.stringify({ body }) });
      result.commented = post.ok;
      if (!post.ok) result.commentError = `HTTP ${post.status}`;
    } else if (alreadyToday === null) {
      result.commentError = "could not read comments; skipped daily bump";
    }
    return result;
  }

  if (receiptFile) {
    const day = new Date(nowMs).toISOString().slice(0, 10);
    const receipt = readCreationReceipt(config, receiptFile);
    if (receipt && receipt.day === day) {
      return { created: false, reason: "already filed today (receipt)", identifier: receipt.identifier };
    }
  }

  const title = titleOverride !== null ? titleOverride : `${marker} host disk usage at ${usePercent}% (threshold ${threshold}%)`;
  const description = descriptionOverride !== null ? descriptionOverride : [
    `Automated alarm from scripts/host-disk-janitor.mjs.`,
    ``,
    `\`df -kP /\` reported ${usePercent}% used, at or above the ${threshold}% threshold.`,
    ``,
    `Run the janitor's dry-run to see current reclaim candidates: node scripts/host-disk-janitor.mjs --dry-run`,
  ].join("\n");

  const resp = await fetchImpl(createUrl, {
    method: "POST",
    headers,
    body: JSON.stringify({ title, description, priority, status: "todo", assigneeAgentId: assignee }),
  });
  if (!resp.ok) {
    return { created: false, reason: `issue creation failed: HTTP ${resp.status}` };
  }
  const created = await resp.json();
  const identifier = created.identifier || created.id;
  if (receiptFile) writeCreationReceipt(config, receiptFile, new Date(nowMs).toISOString().slice(0, 10), identifier);
  return { created: true, identifier, assigneeAgentId: assignee };
}

/** Last creation receipt from the state dir, or null. Never throws. */
export function readCreationReceipt(config, file) {
  try {
    const r = JSON.parse(readFileSync(path.join(config.STATE_DIR, file), "utf8"));
    return r && typeof r.day === "string" ? r : null;
  } catch {
    return null;
  }
}

/** Best effort: a failed write only means a later same-day rerun may file again. */
export function writeCreationReceipt(config, file, day, identifier) {
  try {
    mkdirSync(config.STATE_DIR, { recursive: true });
    writeFileSync(path.join(config.STATE_DIR, file), JSON.stringify({ day, identifier: identifier ?? null }));
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Refill watch (PLA-14720): REPORT-ONLY checks. They never delete anything and
// --apply does not change what they do; --apply only lets the run file/bump
// one deduped issue when a check has a finding.
// ---------------------------------------------------------------------------

/**
 * du for the refill watch: lowest CPU + IO priority and a time box, because the
 * ~/work tree (worktrees, node_modules) takes minutes to walk. Returns null when
 * the walk did not finish in time; the caller reports "size unknown".
 */
export function boundedDuBytes(p, timeoutMs = CONFIG.REFILL_DU_TIMEOUT_MS) {
  const r = linkAwareBytes(p, timeoutMs);
  return r === null ? null : r.bytes;
}

// ---------------------------------------------------------------------------
// Link-aware sizes (PLA-15134). `du` counts a hard-linked file (pnpm store links,
// link count 23-47) in every worktree, but deleting one worktree frees none of it.
// Every size the janitor reports or decides on goes through linkAwareBytes()/
// linkAwareTree()/dirSizeBytes(): a file counts only when ALL its links are inside the
// measured path (link count 1 = always; link count > 1 = only when the whole
// (dev, inode) group is inside). Other files are "shared" and left out.
// ---------------------------------------------------------------------------

/**
 * Pure: parses the output of `find ... -printf` (see FIND_LINK_ARGS). Plain lines are `<512-byte blocks>`
 * (link count 1, dirs, symlinks); `L <dev> <ino> <nlink> <blocks>` lines are files with link count > 1.
 * -> { bytes, sharedBytes }. An inode counts into `bytes` when every link of it is in the output.
 */
export function parseFindSizes(text) {
  let blocks = 0;
  const groups = new Map();
  for (const line of String(text).split("\n")) {
    if (!line) continue;
    if (line.charCodeAt(0) === 76 /* L */) {
      const f = line.split(" ");
      if (f.length !== 5) continue;
      const key = `${f[1]}:${f[2]}`;
      const g = groups.get(key) || { count: 0, nlink: Number(f[3]), blocks: Number(f[4]) };
      g.count += 1;
      groups.set(key, g);
    } else {
      const n = Number(line);
      if (Number.isFinite(n)) blocks += n;
    }
  }
  let shared = 0;
  for (const g of groups.values()) {
    if (g.count >= g.nlink) blocks += g.blocks;
    else shared += g.blocks;
  }
  return { bytes: blocks * 512, sharedBytes: shared * 512 };
}

const FIND_LINK_ARGS = ["-xdev", "(", "-type", "f", "-links", "+1", "-printf", "L %D %i %n %b\n", ")", "-o", "-printf", "%b\n"];

/** Runs `find` at lowest CPU + IO priority. -> { status: "ok"|"timeout"|"error", stdout, partial } */
function runNicedFind(p, timeoutMs) {
  const find = ["find", p, ...FIND_LINK_ARGS];
  const attempts = [["nice", ["-n", "19", "ionice", "-c3", ...find]], ["nice", ["-n", "19", ...find]]];
  for (const [cmd, args] of attempts) {
    try {
      const out = execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: timeoutMs, maxBuffer: 1024 * 1024 * 1024 });
      return { status: "ok", stdout: out, partial: false };
    } catch (err) {
      if (err && err.code === "ETIMEDOUT") return { status: "timeout", stdout: "", partial: false };
      const out = String((err && err.stdout) || ""); // find exits 1 on unreadable subdirs but prints the rest
      if (out) return { status: "ok", stdout: out, partial: true };
      // ionice or nice missing, or the path is gone: try the next form
    }
  }
  return { status: "error", stdout: "", partial: false };
}

/** Link-aware size of one path, niced and time-boxed. -> { bytes, sharedBytes, partial } or null (timeout / error / missing). */
export function linkAwareBytes(p, timeoutMs = CONFIG.REFILL_DU_TIMEOUT_MS) {
  const r = runNicedFind(p, timeoutMs);
  if (r.status !== "ok") return null;
  return { ...parseFindSizes(r.stdout), partial: r.partial };
}

/** 512-byte-block bytes of one lstat result. */
const statBytes = (st) => Number(st.blocks) * 512;

/**
 * Link-aware replacement for `du -x -B1 --max-depth=N root`: -> { status: ok|timeout|error, lines: [{bytes, path}],
 * partial, sharedBytes }. The tree is walked down to `depth` in JS; each depth-N dir is one niced `find`. A dir's size is
 * the bytes freed by deleting THAT dir (a parent is the sum of its children plus its own files), so links shared between
 * two sibling dirs count in neither child. `lstat`/`readdir`/`measure` are injectable for tests.
 */
export function linkAwareTree(root, depth, timeoutMs, { lstat = lstatSync, readdir = readdirSync, measure = linkAwareBytes, clock = Date.now } = {}) {
  const deadline = clock() + timeoutMs;
  const lines = [];
  const state = { partial: false, shared: 0, timedOut: false };
  let rootDev;
  try {
    rootDev = lstat(root).dev;
  } catch {
    return { status: "error", lines: [], partial: false, sharedBytes: 0 };
  }
  const walk = (dir, left) => {
    if (state.timedOut) return 0;
    if (left <= 0) {
      const remaining = deadline - clock();
      if (remaining <= 0) {
        state.timedOut = true;
        return 0;
      }
      const r = measure(dir, remaining);
      if (r === null) {
        if (deadline - clock() <= 0) state.timedOut = true;
        else state.partial = true; // this dir is left out of the snapshot
        return 0;
      }
      if (r.partial) state.partial = true;
      state.shared += r.sharedBytes;
      lines.push({ bytes: r.bytes, path: dir });
      return r.bytes;
    }
    let total = 0;
    try {
      total += statBytes(lstat(dir));
    } catch {
      state.partial = true;
    }
    let kids = [];
    try {
      kids = readdir(dir, { withFileTypes: true });
    } catch {
      state.partial = true;
    }
    const linked = [];
    for (const k of kids) {
      const cp = path.join(dir, k.name);
      let st;
      try {
        st = lstat(cp);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        if (st.dev === rootDev) total += walk(cp, left - 1); // du -x: stay on one filesystem
      } else if (st.isFile() && st.nlink > 1) {
        linked.push({ dev: st.dev, ino: st.ino, nlink: st.nlink, sizeBytes: statBytes(st) });
      } else {
        total += statBytes(st);
      }
    }
    const rel = releasableBytes(linked);
    total += rel;
    state.shared += linked.reduce((t, f) => t + f.sizeBytes, 0) - rel;
    lines.push({ bytes: total, path: dir });
    return total;
  };
  walk(root, depth);
  if (state.timedOut) return { status: "timeout", lines: [], partial: false, sharedBytes: 0 };
  return { status: lines.length ? "ok" : "error", lines, partial: state.partial, sharedBytes: state.shared };
}

/** Pure-ish: top-level dirs of the work dir that are big, unmarked and idle. */
export function checkWorkDirsOverBudget({
  workDir,
  nowMs = Date.now(),
  config = CONFIG,
  sizeFn = (p) => boundedDuBytes(p, config.REFILL_DU_TIMEOUT_MS),
  mtimeFn = newestLeafMtimeMs,
} = {}) {
  const dir = workDir || config.REFILL_WORK_DIR || config.WORKTREE_SCAN_DIRS[0];
  let names;
  try {
    names = readdirSync(dir, { withFileTypes: true });
  } catch {
    return { dir, scanned: 0, findings: [], unsized: [], error: "work dir not readable" };
  }
  const findings = [];
  const unsized = [];
  let scanned = 0;
  for (const e of names) {
    if (!e.isDirectory()) continue; // symlinks and files are not followed or reported
    const p = path.join(dir, e.name);
    scanned += 1;
    if (existsSync(path.join(p, config.KEEP_MARKER_NAME))) continue;
    // <work>/wt is sized child by child (PLA-15113); one du of the container timed out every night.
    if (path.resolve(p) === path.resolve(wtClosedRoot(config))) continue;
    const sizeBytes = sizeFn(p);
    if (sizeBytes === null) {
      unsized.push(e.name);
      continue;
    }
    if (!(sizeBytes > config.REFILL_WORK_MIN_BYTES)) continue;
    const newest = mtimeFn(p);
    const ageDays = Math.max(0, Math.floor((nowMs - newest) / DAY_MS));
    if (ageDays < config.REFILL_WORK_IDLE_DAYS) continue;
    findings.push({ name: e.name, path: p, sizeBytes, ageDays });
  }
  findings.sort((a, b) => b.sizeBytes - a.sizeBytes);
  return { dir, scanned, findings, unsized };
}

/** Backups dir holds more recognized dumps than the retention allows, or is too big. */
export function checkBackupsGrowth({ config = CONFIG, sizeFn = duBytes } = {}) {
  const maxCount = config.BACKUPS_KEEP_HOURLY + config.BACKUPS_KEEP_DAILY;
  let entries = [];
  try {
    entries = readdirSync(config.BACKUPS_DIR, { withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => ({ name: e.name, sizeBytes: statSize(path.join(config.BACKUPS_DIR, e.name)) }));
  } catch {
    return { dir: config.BACKUPS_DIR, recognizedCount: 0, maxCount, totalBytes: 0, maxBytes: config.REFILL_BACKUPS_MAX_BYTES, tooMany: false, tooBig: false, error: "backups dir not readable" };
  }
  // One predicate: "recognized" is exactly what classifyBackups parses as a dump.
  const c = classifyBackups(entries, config);
  const recognizedCount = c.keep.length + c.prune.length;
  const totalBytes = sizeFn(config.BACKUPS_DIR);
  return {
    dir: config.BACKUPS_DIR,
    recognizedCount,
    maxCount,
    totalBytes,
    maxBytes: config.REFILL_BACKUPS_MAX_BYTES,
    tooMany: recognizedCount > maxCount,
    tooBig: totalBytes > config.REFILL_BACKUPS_MAX_BYTES,
  };
}

/** Pure: root fs use rose by >= REFILL_DISK_RISE_PCT points since the oldest sample inside the window. */
export function checkRootDiskRise({ usePercent, nowMs = Date.now(), samples = [], config = CONFIG }) {
  if (usePercent === null || usePercent === undefined) return { flagged: false, reason: "current usage unknown" };
  const from = nowMs - config.REFILL_DISK_WINDOW_MS;
  const inWindow = samples
    .map((s) => ({ ms: Date.parse(s.ts), usePercent: s.usePercent }))
    .filter((s) => Number.isFinite(s.ms) && s.ms >= from && s.ms < nowMs && typeof s.usePercent === "number")
    .sort((a, b) => a.ms - b.ms);
  if (!inWindow.length) return { flagged: false, usePercent, reason: "no sample in the last 24 h" };
  const base = inWindow[0];
  const risePoints = usePercent - base.usePercent;
  return {
    flagged: risePoints >= config.REFILL_DISK_RISE_PCT,
    usePercent,
    baselinePercent: base.usePercent,
    baselineTs: new Date(base.ms).toISOString(),
    risePoints,
    thresholdPoints: config.REFILL_DISK_RISE_PCT,
  };
}

/**
 * Samples from the janitor state dir; last-run.json seeds a fresh file. Never throws.
 * The seed uses diskAlarm.measuredAt (when df was read). summary.timestamp is the
 * run START and can be far from the reading, so it is never used (PLA-14801).
 */
export function loadDiskSamples(config = CONFIG) {
  const out = [];
  try {
    const arr = JSON.parse(readFileSync(path.join(config.STATE_DIR, config.REFILL_SAMPLES_FILE), "utf8"));
    if (Array.isArray(arr)) for (const s of arr) if (s && typeof s.ts === "string" && typeof s.usePercent === "number") out.push({ ts: s.ts, usePercent: s.usePercent });
  } catch {
    // missing or malformed: start from the seed below
  }
  try {
    const last = JSON.parse(readFileSync(path.join(config.STATE_DIR, "last-run.json"), "utf8"));
    const d = last && last.diskAlarm;
    if (d && typeof d.measuredAt === "string" && Number.isFinite(Date.parse(d.measuredAt)) && typeof d.usePercent === "number") {
      out.push({ ts: d.measuredAt, usePercent: d.usePercent });
    }
  } catch {
    // no previous full run
  }
  return out;
}

/** Appends the current sample and trims old ones. State-file write only; best effort. */
export function recordDiskSample(config, nowMs, usePercent) {
  if (usePercent === null || usePercent === undefined) return false;
  try {
    const keepFrom = nowMs - config.REFILL_SAMPLES_KEEP_MS;
    const samples = loadDiskSamples(config)
      .filter((s) => Date.parse(s.ts) >= keepFrom && Date.parse(s.ts) < nowMs)
      .filter((s, i, a) => a.findIndex((x) => x.ts === s.ts) === i);
    samples.push({ ts: new Date(nowMs).toISOString(), usePercent });
    mkdirSync(config.STATE_DIR, { recursive: true });
    writeFileSync(path.join(config.STATE_DIR, config.REFILL_SAMPLES_FILE), JSON.stringify(samples));
    return true;
  } catch {
    return false;
  }
}

/** Runs the three report-only checks and stores the result in summary.refillWatch. */
export function runRefillWatch(summary, { nowMs = Date.now(), measuredAtMs = null, config = CONFIG, usePercent = null, samples = null, sizeFn = null, mtimeFn = newestLeafMtimeMs } = {}) {
  const work = checkWorkDirsOverBudget({ nowMs, config, mtimeFn, ...(sizeFn ? { sizeFn } : {}) });
  const backups = checkBackupsGrowth({ config, ...(sizeFn ? { sizeFn } : {}) });
  // The rise window ends at the time of the df reading, not at the run start (PLA-14801).
  const diskRise = checkRootDiskRise({ usePercent, nowMs: Number.isFinite(measuredAtMs) ? measuredAtMs : nowMs, samples: samples || loadDiskSamples(config), config });
  const findings = [];
  for (const w of work.findings) findings.push(`~/work/${w.name}: ${bytesToHuman(w.sizeBytes)}, untouched ${w.ageDays}d, no ${config.KEEP_MARKER_NAME}`);
  // PLA-15113: a wt child whose size stayed unknown on N runs on different days in a row is a finding, not a note.
  const wtc = summary.wtChildren;
  for (const name of (wtc && wtc.flagged) || []) {
    const c = wtc.children.find((x) => x.name === name);
    findings.push(`~/work/wt/${name}: size unknown on ${c ? c.unknownNights : config.WT_CHILD_UNKNOWN_NIGHTS} nights in a row (du over ${Math.round(config.WT_CHILD_DU_TIMEOUT_MS / 60000)} min)`);
  }
  if (backups.tooMany) findings.push(`backups dir holds ${backups.recognizedCount} recognized dumps (max ${backups.maxCount})`);
  if (backups.tooBig) findings.push(`backups dir is ${bytesToHuman(backups.totalBytes)} (max ${bytesToHuman(backups.maxBytes)})`);
  if (diskRise.flagged) findings.push(`root fs use rose ${diskRise.risePoints} points in 24 h (${diskRise.baselinePercent}% at ${diskRise.baselineTs} -> ${diskRise.usePercent}%)`);
  summary.refillWatch = { reportOnly: true, nothingDeleted: true, work, backups, diskRise, findings };
  return summary.refillWatch;
}

export function refillIssueBody(rw, { usePercent } = {}) {
  return [
    `host-disk-janitor refill watch: the disk can refill silently.`,
    ``,
    ...rw.findings.map((f) => `- ${f}`),
    ``,
    `These checks are REPORT-ONLY. Nothing was deleted by them. An owner must decide what to remove or mark with \`.janitor-keep\`.`,
    usePercent !== null && usePercent !== undefined ? `Root fs use now: ${usePercent}%.` : ``,
  ].filter((l, i, a) => !(l === "" && a[i - 1] === "")).join("\n");
}

// ---------------------------------------------------------------------------
// Real-freed accounting (df delta + link-count aware sizes)
// ---------------------------------------------------------------------------

/** Filesystem free bytes (available to unprivileged users) via statvfs, or null. */
export function fsFreeBytes(p, statfs = statfsSync) {
  try {
    const st = statfs(p);
    return Number(st.bavail) * Number(st.bsize);
  } catch {
    return null;
  }
}

/**
 * Bytes that deleting `files` would actually return to the filesystem.
 * `files` is `[{ ino, dev, nlink, sizeBytes }]` (lstat fields). An inode is
 * counted only when every one of its links is inside the deletion set, i.e.
 * its link count drops to 0. Hardlinks shared with surviving paths (pnpm
 * stores, cp -al trees) contribute nothing. Open-but-deleted files still pin
 * space; only the df delta can see that.
 */
export function releasableBytes(files) {
  const seen = new Map();
  for (const f of files) {
    const key = `${f.dev}:${f.ino}`;
    const cur = seen.get(key) || { count: 0, nlink: f.nlink, sizeBytes: f.sizeBytes };
    cur.count += 1;
    seen.set(key, cur);
  }
  let total = 0;
  for (const v of seen.values()) if (v.count >= v.nlink) total += v.sizeBytes;
  return total;
}

/** lstat-based inode records for releasableBytes(); missing paths skipped. */
export function inodeRecords(paths, lstat = lstatSync) {
  const out = [];
  for (const p of paths) {
    try {
      const st = lstat(p);
      out.push({ dev: st.dev, ino: st.ino, nlink: st.nlink, sizeBytes: st.size });
    } catch {
      // gone -- contributes nothing
    }
  }
  return out;
}

export function formatDfDelta(before, after) {
  if (before === null || after === null) return "df delta: unavailable (statvfs failed)";
  return `df delta: free ${bytesToHuman(before)} -> ${bytesToHuman(after)} (${after - before >= 0 ? "+" : "-"}${bytesToHuman(Math.abs(after - before))} real)`;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// PLA-14947: closed-issue dirs in <work>/wt  +  <work>/pa-ci/jobs age rule
//
// Both rules are default-deny and fail closed. Neither follows symlinks, and a
// candidate whose realpath is outside its own root (or overlaps a protected
// path) is never deleted. Output lists EVERY candidate with action + reason.
// ---------------------------------------------------------------------------

export const ONLY_MODES = ["backups", "wt-closed", "pa-ci-jobs", "snapshot"];

/** Parses `--only` (comma list). null = full run. Throws "unsupported ..." on an unknown mode. */
export function parseOnly(only) {
  if (only === null || only === undefined || only === "") return null;
  const set = new Set(String(only).split(",").map((m) => m.trim()).filter(Boolean));
  if (set.size === 0) return null;
  for (const m of set) {
    if (!ONLY_MODES.includes(m)) throw new Error(`unsupported --only=${only} (supported: ${ONLY_MODES.join(", ")})`);
  }
  return set;
}

/**
 * PLA-15134: parses `--enable-rules` (comma list of OPT_IN_RULES). Returns a Set (empty when not given).
 * Throws "unsupported ..." on a name that is not an opt-in rule, so a typo never silently leaves a rule off or on.
 */
export function parseEnableRules(value, config = CONFIG) {
  const out = new Set();
  if (value === null || value === undefined || value === "") return out;
  const list = Array.isArray(value) ? value : String(value).split(",");
  for (const raw of list) {
    const m = String(raw).trim();
    if (!m) continue;
    if (!config.OPT_IN_RULES.includes(m)) throw new Error(`unsupported --enable-rules=${value} (supported: ${config.OPT_IN_RULES.join(", ")})`);
    out.add(m);
  }
  return out;
}

function workDirOf(config) {
  return (config.WORKTREE_SCAN_DIRS && config.WORKTREE_SCAN_DIRS[0]) || path.join(HOME, "work");
}
export function wtClosedRoot(config = CONFIG) {
  return config.WT_CLOSED_DIR || path.join(workDirOf(config), "wt");
}
export function paCiJobsRoot(config = CONFIG) {
  return config.PA_CI_JOBS_DIR || path.join(workDirOf(config), "pa-ci", "jobs");
}
export function protectedPaths(config = CONFIG) {
  if (config.PROTECTED_PATHS) return config.PROTECTED_PATHS;
  const inst = path.join(HOME, ".paperclip/instances/default");
  return [
    path.join(inst, "workspaces"),
    path.join(inst, "db"),
    path.join(inst, "data"),
    path.join(inst, "backups"),
    path.join(inst, "projects"),
    path.join(workDirOf(config), "pa-ci", "repo"),
  ];
}

/** True when `dirPath` is, or contains, `<work>/wt` or `<work>/pa-ci` (the 30-day rule must skip it). */
export function isProtectedWorkContainer(dirPath, config = CONFIG) {
  const containers = [wtClosedRoot(config), path.dirname(paCiJobsRoot(config))];
  const forms = (p) => [...new Set([path.resolve(p), safeRealpath(p)])];
  for (const c of containers) {
    for (const cf of forms(c)) {
      for (const df of forms(dirPath)) {
        if (df === cf || isPathAncestorOf(df, cf)) return true;
      }
    }
  }
  return false;
}

/**
 * `PLA-12759-base` -> `PLA-12759`; anything else -> null. PLA-15149 (v4): the WHOLE name must match
 * `^PLA-\d+(-[A-Za-z0-9._-]+)?$` (a `PLA-<n>` key, then only an optional `-suffix`). `PLA-12726b`, `PLA-1.bak`,
 * `ABC-12-x` and `x-PLA-1` are not in scope (KEEP `no-issue-key`).
 */
export function issueKeyOfDirName(name) {
  const m = /^(PLA-\d+)(?:-[A-Za-z0-9._-]+)?$/.exec(String(name));
  return m ? m[1] : null;
}

/** Epoch ms from an ISO string or a number; null when missing or unparseable. */
export function parseClosedAtMs(v) {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) return v;
  if (typeof v === "string" && v) {
    const t = Date.parse(v);
    if (Number.isFinite(t)) return t;
  }
  return null;
}

/**
 * Issue status source for rule 1. Never reads auth.json. Returns
 * { ok, kind, source, error?, stats?, lookup(key) -> Promise<string|null>,
 *   detail(key, { fresh }) -> Promise<{ status, closedAtMs, http }> }.
 *  (a) config.ISSUE_STATUS_FILE: JSON map {"PLA-1":"done"} or {"PLA-1":{"status":"done","closedAt":"<ISO>"}};
 *      a missing key is unknown (null). A plain string has NO close date (PLA-15140: the 7-day rule then keeps the dir).
 *  (b) PAPERCLIP_API_URL + PAPERCLIP_API_KEY from `env` (live GET /api/issues/<KEY>).
 *  (c) PLA-15140: no env pair -> the scoped janitor key file (readApiCredential, same file the disk alarm uses).
 *  none: ok=false, error "no status source".
 * closedAtMs = completedAt (done) or cancelledAt (cancelled) of the issue; null when the API gives none.
 * Any lookup error resolves to null (fail closed). `stats` counts lookups, resolved, unknown and HTTP codes
 * (numbers only). The API key is never returned or logged. `fresh` bypasses the cache (delete-time re-check).
 */
export function createIssueStatusSource({ config = CONFIG, env = process.env, fetchImpl = globalThis.fetch } = {}) {
  if (config.ISSUE_STATUS_FILE) {
    let map;
    try {
      map = JSON.parse(readFileSync(config.ISSUE_STATUS_FILE, "utf8"));
      if (!map || typeof map !== "object" || Array.isArray(map)) throw new Error("not a JSON object");
    } catch (err) {
      return { ok: false, kind: "file", source: config.ISSUE_STATUS_FILE, error: `status file unreadable: ${err.message}`, lookup: async () => null, detail: async () => ({ status: null, closedAtMs: null }) };
    }
    const detail = async (key) => {
      const v = Object.prototype.hasOwnProperty.call(map, key) ? map[key] : null;
      const status = v && typeof v === "object" ? v.status : v;
      const closedAt = v && typeof v === "object" ? (v.closedAt ?? v.completedAt ?? v.cancelledAt) : null;
      return { status: typeof status === "string" && status ? status.toLowerCase() : null, closedAtMs: parseClosedAtMs(closedAt) };
    };
    return { ok: true, kind: "file", source: config.ISSUE_STATUS_FILE, lookup: async (key) => (await detail(key)).status, detail };
  }
  let base = env.PAPERCLIP_API_URL;
  let token = env.PAPERCLIP_API_KEY;
  let credSource = "env";
  if (!(base && token)) {
    const cred = readApiCredential(config);
    if (cred) {
      base = cred.apiBase;
      token = cred.token;
      credSource = "janitor key file";
    }
  }
  if (base && token && typeof fetchImpl === "function") {
    const apiBase = String(base).replace(/\/+$/, "").replace(/\/api$/, "");
    const cache = new Map();
    const stats = { lookups: 0, resolved: 0, unknown: 0, httpErrors: {} };
    const detail = async (key, { fresh = false } = {}) => {
      if (!fresh && cache.has(key)) return cache.get(key);
      let out = { status: null, closedAtMs: null };
      let http = null;
      try {
        const res = await fetchImpl(`${apiBase}/api/issues/${encodeURIComponent(key)}`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(config.ISSUE_LOOKUP_TIMEOUT_MS || 10000),
        });
        http = res.status;
        if (res.ok) {
          const body = await res.json();
          if (body && typeof body.status === "string") {
            const status = body.status.toLowerCase();
            const closedAt = status === "done" ? body.completedAt : status === "cancelled" ? body.cancelledAt : null;
            out = { status, closedAtMs: parseClosedAtMs(closedAt) };
          }
        }
      } catch {
        out = { status: null, closedAtMs: null }; // network/parse error: unknown, fail closed (message dropped: it could echo a URL)
      }
      if (!fresh) {
        stats.lookups += 1;
        if (out.status) stats.resolved += 1;
        else stats.unknown += 1;
        if (http !== null && http !== 200) stats.httpErrors[http] = (stats.httpErrors[http] || 0) + 1;
        cache.set(key, out);
      }
      return out;
    };
    return { ok: true, kind: "api", source: `${apiBase}/api/issues/<KEY> (${credSource})`, stats, lookup: async (key) => (await detail(key)).status, detail };
  }
  return { ok: false, kind: "none", source: null, error: "no status source", lookup: async () => null, detail: async () => ({ status: null, closedAtMs: null }) };
}

/** Read-only git query. null on ANY failure (caller keeps the dir). No optional locks, no fsmonitor hook. */
function gitReadOnly(args, cwd, config) {
  try {
    return execFileSync("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", ...args], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: (config && config.WT_GIT_TIMEOUT_MS) || 120000,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
    });
  } catch {
    return null;
  }
}

/**
 * PLA-15149 (v4): refresh the remote-tracking refs of ONE object store before the pushed check. Local refs can be
 * stale in both directions: a remote branch deleted after a squash merge still "contains" HEAD locally (false
 * pushed). `git fetch --all --prune` updates `refs/remotes/*` (a cache) and nothing else: no tags, no FETCH_HEAD,
 * no checkout, no local branch, no auto gc. Output is dropped (a remote URL can hold a credential).
 * { ok: true } | { ok: false }; any error or timeout = false (the caller keeps the dir).
 */
export function gitFetchStore(store, config = CONFIG) {
  try {
    execFileSync("git", ["-c", "gc.auto=0", "-c", "maintenance.auto=false", "-c", "fetch.writeCommitGraph=false", "fetch", "--all", "--prune", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", "--quiet"], {
      cwd: store,
      stdio: ["ignore", "ignore", "ignore"],
      timeout: (config && config.WT_FETCH_TIMEOUT_MS) || 300000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    return { ok: true };
  } catch {
    return { ok: false };
  }
}

/** Once per object store and phase (`fresh` = the delete-time re-check) per run; the cache lives on ctx. */
function fetchStoreOnce(ctx, store) {
  if (!ctx.fetchCache) ctx.fetchCache = new Map();
  const key = `${store}\0${ctx.fresh ? "fresh" : "scan"}`;
  if (!ctx.fetchCache.has(key)) {
    let res;
    try {
      res = (ctx.config.WT_FETCH_FN || gitFetchStore)(store, ctx.config);
    } catch {
      res = { ok: false };
    }
    ctx.fetchCache.set(key, res && res.ok === true ? { ok: true } : { ok: false });
  }
  return ctx.fetchCache.get(key);
}

/**
 * PLA-15149 (v4): text that a RECENT pa-job or pa-ci job holds, to find jobs that name a worktree dir.
 *  - pa-job: `<PA_JOBS_DIR|work/pa-jobs>/<name>.meta` (JSON `{issue, start, cmd}`) counts when max(start, log mtime)
 *    is newer than WT_JOB_REF_RECENT_MS (a running job has a growing log). Its `cmd` text is searched; so is every
 *    script file named in `cmd` by an absolute path (.sh .bash .mjs .cjs .js .py, up to WT_JOB_REF_READ_BYTES).
 *  - pa-ci: `<PA_CI_JOBS_DIR>/<name>/` counts when its newest file or dir mtime is that recent. Its small text files
 *    are searched, and its NAME is matched by issue number (`ab3-15088-pr` -> PLA-15088), because pa-ci logs seldom hold a path.
 * A missing dir = no jobs (ok). Any other read error = { ok: false } and the caller keeps every dir (default-deny).
 * -> { ok, texts: [{ source, text }], jobNames: [{ source, numbers: Set<string> }] }
 */
export function collectJobRefs(nowMs, config = CONFIG) {
  const recentMs = config.WT_JOB_REF_RECENT_MS || DAY_MS;
  const cutoff = nowMs - recentMs;
  const maxBytes = config.WT_JOB_REF_READ_BYTES || 64 * 1024;
  const texts = [];
  const jobNames = [];
  const readCapped = (p) => {
    const fd = openSync(p, "r");
    try {
      const buf = Buffer.alloc(maxBytes);
      const n = readSync(fd, buf, 0, maxBytes, 0);
      return buf.subarray(0, n).toString("utf8");
    } finally {
      closeSync(fd);
    }
  };
  const list = (dir) => {
    try {
      return readdirSync(dir);
    } catch (err) {
      if (err && err.code === "ENOENT") return [];
      throw err;
    }
  };
  const mtimeOrNull = (p) => {
    try {
      return statSync(p).mtimeMs;
    } catch (err) {
      if (err && err.code === "ENOENT") return null; // vanished between listing and stat
      throw err;
    }
  };
  try {
    const jobsDir = config.PA_JOBS_DIR || path.join(workDirOf(config), "pa-jobs");
    for (const n of list(jobsDir)) {
      if (!n.endsWith(".meta")) continue;
      const base = n.slice(0, -".meta".length);
      const metaPath = path.join(jobsDir, n);
      const metaMtime = mtimeOrNull(metaPath);
      if (metaMtime === null) continue;
      let raw;
      try {
        raw = readCapped(metaPath);
      } catch (err) {
        if (err && err.code === "ENOENT") continue;
        throw err;
      }
      let startMs = null;
      let cmd = [];
      try {
        const meta = JSON.parse(raw);
        if (typeof meta.start === "number" && Number.isFinite(meta.start)) startMs = meta.start * 1000;
        if (Array.isArray(meta.cmd)) cmd = meta.cmd.map(String);
      } catch {
        cmd = null; // unparseable: search the raw text (default-deny)
      }
      const logMtime = mtimeOrNull(path.join(jobsDir, `${base}.log`));
      const newest = Math.max(startMs ?? 0, metaMtime, logMtime ?? 0);
      if (newest < cutoff) continue;
      texts.push({ source: `pa-job ${base}`, text: cmd === null ? raw : cmd.join(" ") });
      for (const tok of cmd || []) {
        if (!path.isAbsolute(tok) || !/\.(sh|bash|mjs|cjs|js|py)$/.test(tok)) continue;
        try {
          if (statSync(tok).isFile()) texts.push({ source: `pa-job ${base} script`, text: readCapped(tok) });
        } catch (err) {
          if (!err || (err.code !== "ENOENT" && err.code !== "ENOTDIR")) throw err;
        }
      }
    }
    const ciDir = paCiJobsRoot(config);
    for (const n of list(ciDir)) {
      const dir = path.join(ciDir, n);
      let st;
      try {
        st = lstatSync(dir);
      } catch (err) {
        if (err && err.code === "ENOENT") continue;
        throw err;
      }
      if (!st.isDirectory()) continue;
      let newest = st.mtimeMs;
      const files = [];
      for (const f of list(dir)) {
        const fp = path.join(dir, f);
        let fst;
        try {
          fst = lstatSync(fp);
        } catch (err) {
          if (err && err.code === "ENOENT") continue;
          throw err;
        }
        newest = Math.max(newest, fst.mtimeMs);
        if (fst.isFile()) files.push(fp);
      }
      if (newest < cutoff) continue;
      jobNames.push({ source: `pa-ci job ${n}`, numbers: new Set(n.match(/\d+/g) || []) });
      for (const fp of files) {
        try {
          texts.push({ source: `pa-ci job ${n}`, text: readCapped(fp) });
        } catch (err) {
          if (!err || err.code !== "ENOENT") throw err;
        }
      }
    }
  } catch (err) {
    return { ok: false, error: `job scan failed: ${String((err && err.code) || (err && err.message) || err).slice(0, 80)}`, texts: [], jobNames: [] };
  }
  return { ok: true, texts, jobNames };
}

/** True when `text` holds `needle` and the next char is not a name char (`PLA-1` must not match `PLA-12`, `PLA-1-x`). */
function textHasPathToken(text, needle) {
  let i = text.indexOf(needle);
  while (i !== -1) {
    const next = text[i + needle.length];
    if (next === undefined || !/[A-Za-z0-9_-]/.test(next)) return true;
    i = text.indexOf(needle, i + 1);
  }
  return false;
}

/**
 * The first recent job that names this worktree dir, or null. A path match is the full path (as given and as
 * realpath) or `<root-name>/<dir-name>` (`wt/PLA-1-x`, which covers `~/work/wt/..` and `$HOME/work/wt/..`);
 * over-matching only keeps a dir. A pa-ci job also matches by issue number.
 */
export function findJobReference(entryPath, name, key, root, jobs) {
  const needles = [...new Set([path.resolve(entryPath), safeRealpath(entryPath), `${path.basename(root)}/${name}`])];
  for (const t of jobs.texts || []) {
    if (needles.some((nd) => textHasPathToken(t.text, nd))) return t.source;
  }
  const num = key ? key.replace(/^\D+/, "") : null;
  if (num) for (const j of jobs.jobNames || []) if (j.numbers.has(num)) return j.source;
  return null;
}

/**
 * PLA-15149 (v4): why a dir that is not a registered worktree is not one. A dir whose git link cannot be followed is
 * `unverifiable(...)` (nothing can be proven about it: KEEP), not just "not registered".
 *   unverifiable(no-git)               no `.git` at all (plain dir)
 *   unverifiable(git-unreadable)       `.git` cannot be read
 *   unverifiable(broken-git-pointer)   `.git` file without a `gitdir:` line, or its target is gone / not a git dir
 *   not-a-registered-worktree          a readable repo or a pointer that works, but the object store does not list it
 */
export function unregisteredReason(dirPath) {
  const g = path.join(dirPath, ".git");
  let st;
  try {
    st = lstatSync(g);
  } catch (err) {
    return err && err.code === "ENOENT" ? "unverifiable(no-git)" : "unverifiable(git-unreadable)";
  }
  if (st.isFile()) {
    let txt;
    try {
      txt = readFileSync(g, "utf8").slice(0, 4096);
    } catch {
      return "unverifiable(git-unreadable)";
    }
    const m = /^gitdir:\s*(.+?)\s*$/m.exec(txt);
    if (!m) return "unverifiable(broken-git-pointer)";
    return existsSync(path.join(path.resolve(dirPath, m[1]), "HEAD")) ? "not-a-registered-worktree" : "unverifiable(broken-git-pointer)";
  }
  return "not-a-registered-worktree";
}

/** Hard realpath guard: candidate must resolve strictly inside `root` and overlap no protected path. */
export function realpathGuard(candidate, root, config = CONFIG) {
  const rc = safeRealpath(candidate);
  const rr = safeRealpath(root);
  if (rc === rr || !isPathAncestorOf(rr, rc)) return { ok: false, reason: "outside-root" };
  const hit = findDenylistOverlap(candidate, protectedPaths(config).map((p) => ({ path: p, source: "protected" })));
  if (hit) return { ok: false, reason: `protected-path(${hit.path})` };
  return { ok: true };
}

function listRuleEntries(root) {
  let ents;
  try {
    ents = readdirSync(root, { withFileTypes: true });
  } catch {
    return null; // root missing/unreadable
  }
  return ents.sort((a, b) => (a.name < b.name ? -1 : 1)).map((e) => ({
    name: e.name,
    path: path.join(root, e.name),
    kind: e.isSymbolicLink() ? "symlink" : e.isDirectory() ? "dir" : "other",
  }));
}

function dayLabel(days) {
  return Number.isInteger(days) ? String(days) : String(Math.round(days * 100) / 100);
}

/**
 * PLA-15147 (F1): lists the IGNORED paths of a worktree (`git status --porcelain -z --ignored`, nested and top-level)
 * and returns the first one that is outside config.WT_CLOSED_IGNORED_ALLOW. Default-deny:
 *   { ok: true }                    every ignored path is regenerable build output (or there is none);
 *   { ok: false, first: "<path>" }  the first (sorted) path that is not;
 *   { ok: false, error: "..." }     git failed, or an unexpected status entry: the caller keeps the worktree.
 * Read-only. A path is allowed only if a component equals an allowed name or its file name matches an allowed glob.
 */
function globToRegExp(glob) {
  return new RegExp(`^${glob.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*")}$`);
}
export function isAllowedIgnoredPath(relPath, allow) {
  const names = new Set((allow && allow.NAMES) || []);
  const globs = ((allow && allow.GLOBS) || []).map(globToRegExp);
  const parts = String(relPath).split("/").filter(Boolean);
  if (parts.length === 0) return false;
  if (parts.some((p) => names.has(p))) return true;
  return globs.some((g) => g.test(parts[parts.length - 1]));
}
export function findDisallowedIgnoredPath(entryPath, config = CONFIG) {
  // --untracked-files=normal on the command line beats every git config: with status.showUntrackedFiles=no in any config
  // (system, global, store, worktree) `--ignored` would print NOTHING and the check would fail open (SecurityEngineer, PLA-15147 round 1).
  const out = gitReadOnly(["status", "--porcelain", "-z", "--ignored", "--untracked-files=normal"], entryPath, config);
  if (out === null) return { ok: false, error: "git-error(status-ignored)" };
  const disallowed = [];
  for (const rec of out.split("\0")) {
    if (!rec) continue;
    if (!rec.startsWith("!! ")) return { ok: false, error: "git-error(unexpected-status-entry)" }; // dirty state appeared between checks
    const p = rec.slice(3);
    if (!isAllowedIgnoredPath(p, config.WT_CLOSED_IGNORED_ALLOW)) disallowed.push(p);
  }
  if (disallowed.length === 0) return { ok: true };
  disallowed.sort();
  return { ok: false, first: disallowed[0] };
}

/**
 * PLA-15147 (F4): the dir's `.git` file must lead to the gitdir the object store registered for it:
 * `git rev-parse --absolute-git-dir` = `<store>/.git/worktrees/<name>`. Anything else (or a git error) = false.
 */
export function gitdirIsRegisteredWorktree(entryPath, store, config = CONFIG) {
  const gd = gitReadOnly(["rev-parse", "--absolute-git-dir"], entryPath, config);
  if (gd === null || !gd.trim()) return false;
  const gitDir = safeRealpath(gd.trim());
  const base = path.join(safeRealpath(store), ".git", "worktrees");
  return isPathAncestorOf(base, gitDir) && path.dirname(gitDir) === base;
}

/** Git state files that mean an operation is half done in a worktree. Returns the first one found, or null. */
const GIT_OP_MARKERS = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "REBASE_HEAD", "BISECT_LOG", "rebase-merge", "rebase-apply", "sequencer"];
export function gitOperationInProgress(entryPath, config = CONFIG) {
  const gitDir = gitReadOnly(["rev-parse", "--absolute-git-dir"], entryPath, config);
  if (gitDir === null || !gitDir.trim()) return "git-error(git-dir)";
  for (const m of GIT_OP_MARKERS) if (existsSync(path.join(gitDir.trim(), m))) return m;
  return null;
}

/**
 * Removes ONE registered worktree the way git intends: `git worktree remove <path>` from the object store,
 * WITHOUT --force (git itself refuses a dirty or locked worktree). Never falls back to rm. ok=false carries
 * a short reason (first line of git's message, max 160 chars).
 */
export function gitWorktreeRemove(store, dirPath, config = CONFIG) {
  try {
    execFileSync("git", ["worktree", "remove", dirPath], {
      cwd: store,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: (config && config.WT_GIT_TIMEOUT_MS) || 120000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    return { ok: true };
  } catch (err) {
    const msg = String((err && err.stderr) || (err && err.message) || "unknown").split("\n").find((l) => l.trim()) || "unknown";
    return { ok: false, error: msg.trim().slice(0, 160) };
  }
}

/**
 * Rule 1 decision for ONE direct entry of <work>/wt (PLA-15140: default-deny retention). Pure of side effects
 * (only reads). ctx = { nowMs, config, root, lookup, detail, live, guardsOk, guardError, denylist,
 * registered, refs, worktrees, jobs, fresh }. Order is cheap-first; the first failing check is the reason.
 * DELETE needs ALL of:
 *   - a directory named <KEY>... that is a registered, unlocked git worktree of a known object store;
 *   - the issue is done/cancelled and was closed >= WT_CLOSED_MIN_CLOSED_DAYS (7) ago (unknown = KEEP);
 *   - `git status --porcelain` empty (tracked, untracked), no merge/rebase/cherry-pick/revert/bisect in progress;
 *   - HEAD contained in a remote branch (`git branch -r --contains HEAD`) after `git fetch --all --prune` of the
 *     object store (PLA-15149; a failed fetch = KEEP);
 *   - no recent pa-job / pa-ci job names the dir (PLA-15149);
 *   - not on the denylist / DB-registered / referenced by crontab, systemd, routine or agent / keep marker /
 *     used by a live process (cwd, root, mmap, open fd, docker mount); idle for WT_CLOSED_MIN_AGE_DAYS.
 */
export async function evaluateWtClosedEntry(entry, ctx) {
  const { config, nowMs } = ctx;
  const key = issueKeyOfDirName(entry.name);
  const rec = { path: entry.path, name: entry.name, key, issueStatus: null, closedAt: null, action: "KEEP", reason: "" };
  const keep = (reason) => ((rec.reason = reason), rec);
  if (entry.kind === "symlink") return keep("symlink(not-followed)");
  if (entry.kind !== "dir") return keep("not-a-directory");
  if (!key) return keep("no-issue-key");
  const rp = realpathGuard(entry.path, ctx.root, config);
  if (!rp.ok) return keep(rp.reason);
  if (!ctx.guardsOk) return keep(`guard-unavailable(${ctx.guardError})`);
  const denied = findDenylistOverlap(entry.path, ctx.denylist || []);
  if (denied) return keep(`denylist(${denied.source})`);
  if (isPathAncestorOf(entry.path, config.SELF_SCRIPT_PATH)) return keep("self");
  if (hasKeepMarker(entry.path, config)) return keep("keep-marker");
  if (findRegisteredOverlap(entry.path, ctx.registered || []) !== null) return keep("db-registered");
  const ref = findReferenceOverlap(entry.path, ctx.refs || [], worktreeScanRoots(config));
  if (ref) return keep(`referenced(${ref.source})`);
  const wtReg = (ctx.worktrees || []).find((w) => samePathOrReal(w.path, entry.path));
  if (!wtReg) return keep(unregisteredReason(entry.path)); // PLA-15149: `unverifiable(...)` for a broken or missing .git
  if (wtReg.locked) return keep("locked-worktree");
  // PLA-15147 (F3): fail closed when the live-process scan is absent, not only when it failed.
  if (!ctx.live || !ctx.live.ok) return keep("live-process-scan-failed");
  if (isEntryInUse(entry.path, ctx.live.paths)) return keep("in-use(live process)");
  // PLA-15149 (v4): a recent pa-job / pa-ci job that names the dir keeps it; a missing or failed job scan keeps everything.
  if (!ctx.jobs || !ctx.jobs.ok) return keep("job-scan-failed");
  const jobHit = findJobReference(entry.path, entry.name, key, ctx.root, ctx.jobs);
  if (jobHit) return keep(`in-use(${jobHit})`);

  const d = ctx.detail ? await ctx.detail(key, { fresh: Boolean(ctx.fresh) }) : { status: await ctx.lookup(key), closedAtMs: null };
  const status = d.status;
  rec.issueStatus = status;
  if (status === null || status === undefined) return keep("status-unknown");
  if (!(config.WT_CLOSED_STATUSES || ["done", "cancelled"]).includes(status)) return keep(`open-issue(status=${status})`);
  rec.closedAt = d.closedAtMs ? new Date(d.closedAtMs).toISOString() : null;
  if (!d.closedAtMs) return keep("closed-date-unknown");
  const minClosed = config.WT_CLOSED_MIN_CLOSED_DAYS;
  if (nowMs - d.closedAtMs < minClosed * DAY_MS) return keep(`closed-recently(<${dayLabel(minClosed)}d)`);

  const minDays = config.WT_CLOSED_MIN_AGE_DAYS;
  if (directoryHasFileNewerThan(entry.path, nowMs - minDays * DAY_MS, [".git"])) return keep(`young(<${dayLabel(minDays)}d)`);

  if (!existsSync(path.join(entry.path, ".git"))) return keep("not-a-repo");
  // PLA-15147 (F4): `<dir>/.git` must point into the registered store's worktree admin dir.
  if (!gitdirIsRegisteredWorktree(entry.path, wtReg.store, config)) return keep("gitdir-not-registered");
  // --untracked-files=normal: the dirty check must not depend on status.showUntrackedFiles in ambient git config.
  const porcelain = gitReadOnly(["status", "--porcelain", "--untracked-files=normal"], entry.path, config);
  if (porcelain === null) return keep("git-error(status)");
  if (porcelain.trim().length > 0) return keep("dirty");
  const op = gitOperationInProgress(entry.path, config);
  if (op) return keep(op.startsWith("git-error") ? op : `operation-in-progress(${op})`);
  // PLA-14957: a LINKED worktree (.git is a FILE) shares refs/stash with the main repo. Deleting
  // the dir cannot delete a stash entry, so the repo-wide stash is ignored for it. A standalone
  // clone (.git is a DIRECTORY) owns its stash: deleting the dir would destroy it -> KEEP.
  // (A registered worktree is always linked; the check stays as a second guard.)
  let linked = false;
  try {
    linked = lstatSync(path.join(entry.path, ".git")).isFile();
  } catch {
    return keep("git-error(gitfile)");
  }
  if (!linked) return keep("not-a-linked-worktree");
  const head = gitReadOnly(["rev-parse", "HEAD"], entry.path, config);
  if (head === null || !head.trim()) return keep("git-error(head)");
  // PLA-15149 (v4): refresh the remote-tracking refs of the object store first (once per store and phase); a failed
  // fetch = KEEP, because the local refs may be stale (a deleted remote branch still "contains" HEAD).
  if (!fetchStoreOnce(ctx, wtReg.store).ok) return keep("fetch-failed");
  const remotes = gitReadOnly(["branch", "-r", "--contains", head.trim()], entry.path, config);
  if (remotes === null) return keep("git-error(branch)");
  if (remotes.trim().length === 0) return keep("unpushed");
  // PLA-15147 (F1): `git worktree remove` deletes ignored files without asking; keep any worktree that holds one
  // that is not regenerable build output.
  const ign = findDisallowedIgnoredPath(entry.path, config);
  if (!ign.ok) return keep(ign.error || `ignored-files(${String(ign.first).replace(/[^\x20-\x7e]/g, "?").slice(0, 120)})`);
  rec.action = "DELETE";
  rec.store = wtReg.store;
  rec.reason = `closed-issue(${status} ${rec.closedAt.slice(0, 10)})+clean+pushed+registered-worktree`;
  return rec;
}

/** True when a job dir looks live: a pid file with a live process, a status file saying running, or fresh activity. */
export function jobLooksRunning(dirPath, nowMs, config = CONFIG) {
  let names = [];
  try {
    names = readdirSync(dirPath);
  } catch {
    return "unreadable"; // cannot prove it is idle
  }
  for (const n of names) {
    if (n === "pid" || n.endsWith(".pid")) {
      const pid = Number.parseInt(String(safeRead(path.join(dirPath, n))).trim(), 10);
      if (Number.isInteger(pid) && pid > 0 && existsSync(path.join(config.PROC_DIR || "/proc", String(pid)))) return `pid-alive(${pid})`;
    }
    if (/^status(\.txt|\.json)?$/i.test(n) && /\brunning\b/i.test(String(safeRead(path.join(dirPath, n))).slice(0, 4096))) return "status-file";
  }
  if (directoryHasFileNewerThan(dirPath, nowMs - (config.PA_CI_JOBS_RUNNING_GRACE_MS || 3600000))) return "recent-activity";
  return null;
}

function safeRead(p) {
  try {
    return readFileSync(p, "utf8");
  } catch {
    return "";
  }
}

/** Rule 2 decision for ONE direct entry of <work>/pa-ci/jobs. */
export function evaluatePaCiJobEntry(entry, { nowMs, config, root }) {
  const rec = { path: entry.path, name: entry.name, action: "KEEP", reason: "" };
  const keep = (reason) => ((rec.reason = reason), rec);
  if (entry.kind === "symlink") return keep("symlink(not-followed)");
  if (entry.kind !== "dir") return keep("not-a-directory");
  const rp = realpathGuard(entry.path, root, config);
  if (!rp.ok) return keep(rp.reason);
  const running = jobLooksRunning(entry.path, nowMs, config);
  if (running) return keep(`running(${running})`);
  const days = config.PA_CI_JOBS_MAX_AGE_DAYS;
  if (directoryHasFileNewerThan(entry.path, nowMs - days * DAY_MS)) return keep(`young(<${dayLabel(days)}d)`);
  rec.action = "DELETE";
  rec.reason = `age>${dayLabel(days)}d`;
  return rec;
}

/** PLA-15149 (v4): sizes measured in this run, shared by `wt-closed` (KEEP rows) and the wt children block, so a full run runs `du` once per dir. Not part of the JSON summary. */
function wtSizeCache(summary) {
  if (!summary.wtSizeCache) Object.defineProperty(summary, "wtSizeCache", { value: new Map(), enumerable: false, writable: true, configurable: true });
  return summary.wtSizeCache;
}

function sizeEntry(rec, entry, config, sizeFn) {
  if (entry.kind !== "dir") {
    rec.sizeBytes = statSize(entry.path); // symlink: the link itself, never its target
  } else {
    const n = sizeFn(entry.path, config);
    rec.sizeBytes = n === null || n === undefined ? null : n;
  }
  rec.sizeHuman = rec.sizeBytes === null ? "unknown" : bytesToHuman(rec.sizeBytes);
}

const defaultSizeFn = (p, config) => boundedDuBytes(p, config.WT_SIZE_TIMEOUT_MS || 600000);

function ruleTotals(candidates, apply) {
  const del = candidates.filter((c) => c.action === "DELETE");
  const kept = candidates.filter((c) => c.action !== "DELETE");
  const sum = (xs) => xs.reduce((t, c) => t + (c.sizeBytes || 0), 0);
  const deleted = candidates.filter((c) => c.result === "deleted");
  return {
    scanned: candidates.length,
    delete: del.length,
    keep: candidates.length - del.length,
    wouldFreeBytes: sum(del),
    wouldFreeHuman: bytesToHuman(sum(del)),
    deleted: deleted.length,
    freedBytes: apply ? sum(deleted) : 0,
    freedHuman: bytesToHuman(apply ? sum(deleted) : 0),
    sizeUnknown: candidates.filter((c) => c.action === "DELETE" && c.sizeBytes === null).length,
    // PLA-15149 (v4): KEEP dirs are sized too (wt-closed only; pa-ci-jobs keeps its rows unsized).
    keptBytes: sum(kept),
    keptHuman: bytesToHuman(sum(kept)),
    keptSizeUnknown: kept.filter((c) => c.sizeBytes === null).length,
  };
}

/**
 * Rule 1: closed-issue worktrees in <work>/wt (PLA-14947, tightened by PLA-15140). `guards` = { ok, error,
 * denylist, registered, refs, worktrees, reload?: async () => { denylist, registered, refs, worktrees } | null }.
 * Every row is sized (PLA-15149 v4): a DELETE candidate with WT_SIZE_TIMEOUT_MS, a KEEP row with its own `du` and
 * WT_CHILD_DU_TIMEOUT_MS, all KEEP rows together within WT_CHILD_DU_BUDGET_MS (rows after that: size unknown).
 * `liveFn` = () => { ok, paths } (live-process scan); a failed scan keeps every dir.
 */
export async function runWtClosed(summary, { apply, nowMs, config, guards, source, sizeFn = defaultSizeFn, liveFn = collectLivePaths, jobsFn = collectJobRefs }) {
  const root = wtClosedRoot(config);
  const cat = { rule: "wt-closed", root, minClosedDays: config.WT_CLOSED_MIN_CLOSED_DAYS, minAgeDays: config.WT_CLOSED_MIN_AGE_DAYS, statusSource: source.ok ? source.kind : null, candidates: [] };
  summary.categories.wtClosed = cat;
  if (!source.ok) {
    cat.status = "skipped";
    cat.skipped = source.error === "no status source" ? "skipped: no status source" : `skipped: ${source.error}`;
    cat.totals = ruleTotals([], apply);
    return cat;
  }
  const entries = listRuleEntries(root);
  if (entries === null) {
    cat.status = "skipped";
    cat.skipped = `skipped: ${root} missing or unreadable`;
    cat.totals = ruleTotals([], apply);
    return cat;
  }
  cat.status = "ok";
  let live = null;
  try {
    live = liveFn(config);
  } catch (err) {
    live = { ok: false, error: String((err && err.message) || err).slice(0, 120) };
  }
  let jobs = null;
  try {
    jobs = jobsFn(nowMs, config);
  } catch (err) {
    jobs = { ok: false, error: String((err && err.message) || err).slice(0, 120) };
  }
  const ctx = { nowMs, config, root, lookup: source.lookup, detail: source.detail, live, jobs, fetchCache: new Map(), guardsOk: guards.ok, guardError: guards.error, denylist: guards.denylist, registered: guards.registered, refs: guards.refs, worktrees: guards.worktrees };
  const byPath = new Map();
  const keepSizeConfig = { ...config, WT_SIZE_TIMEOUT_MS: config.WT_CHILD_DU_TIMEOUT_MS };
  const keepDeadline = Date.now() + config.WT_CHILD_DU_BUDGET_MS;
  const sizeCache = wtSizeCache(summary);
  for (const entry of entries) {
    const rec = await evaluateWtClosedEntry(entry, ctx);
    if (rec.action === "DELETE") sizeEntry(rec, entry, config, sizeFn);
    else if (entry.kind === "dir" && sizeCache.has(entry.path)) {
      rec.sizeBytes = sizeCache.get(entry.path); // already measured in this run (wt children block): no second `du`
      rec.sizeHuman = bytesToHuman(rec.sizeBytes);
    } else if (Date.now() >= keepDeadline) {
      rec.sizeBytes = null; // sizing budget used up: shown as unknown, never as 0
      rec.sizeHuman = "unknown";
    } else {
      sizeEntry(rec, entry, keepSizeConfig, sizeFn);
      if (entry.kind === "dir" && rec.sizeBytes !== null) sizeCache.set(entry.path, rec.sizeBytes);
    }
    cat.candidates.push(rec);
    byPath.set(rec.path, entry);
  }
  if (source.stats) {
    cat.statusLookups = { ...source.stats, source: source.source };
    // Loud, not silent: an API key that cannot read issues (or a wrong URL) makes EVERY dir "status-unknown".
    if (source.stats.lookups > 0 && source.stats.resolved === 0) cat.warning = `WARN: 0 of ${source.stats.lookups} issue lookups returned a status (HTTP ${JSON.stringify(source.stats.httpErrors)}): every dir is kept; check the API key can read issues`;
  }
  if (apply) {
    const todo = cat.candidates.filter((c) => c.action === "DELETE");
    let fresh = null;
    if (todo.length && guards.reload) fresh = await guards.reload(); // denylist + registry: the start snapshot is stale after sizing
    // PLA-15149 (v4): the job scan is loaded again for the delete-time re-check; a failed scan keeps every dir.
    let jobsNow = null;
    try {
      jobsNow = jobsFn(Date.now(), config);
    } catch (err) {
      jobsNow = { ok: false };
    }
    const cap = config.WT_CLOSED_MAX_DELETE_PER_RUN;
    const stores = new Set();
    let removed = 0;
    for (const rec of todo) {
      if (!fresh) {
        rec.result = "skipped-at-delete(guard-reload-failed)";
        continue;
      }
      if (removed >= cap) {
        rec.result = `deferred(per-run cap ${cap}; next run)`;
        continue;
      }
      let liveNow = null;
      try {
        liveNow = liveFn(config);
      } catch (err) {
        liveNow = { ok: false };
      }
      const again = await evaluateWtClosedEntry(byPath.get(rec.path), { ...ctx, nowMs: Date.now(), denylist: fresh.denylist, registered: fresh.registered, refs: fresh.refs, worktrees: fresh.worktrees, live: liveNow, jobs: jobsNow, fresh: true });
      if (again.action !== "DELETE") {
        rec.result = `skipped-at-delete(${again.reason})`;
        continue;
      }
      const res = gitWorktreeRemove(again.store, rec.path, config);
      if (res.ok && !existsSync(rec.path)) {
        rec.result = "deleted";
        removed += 1;
        stores.add(again.store);
      } else {
        rec.result = `failed(${res.ok ? "path still present" : `git: ${res.error}`})`;
      }
    }
    if (removed > 0) {
      stores.add(config.WORKTREE_OBJECT_STORE_DIR);
      const prunes = [...stores].map((s) => pruneWorktreeRegistrations(s)).filter(Boolean);
      cat.registrationPrune = prunes.length ? { before: prunes.reduce((t, p) => t + p.before, 0), after: prunes.reduce((t, p) => t + p.after, 0), pruned: prunes.reduce((t, p) => t + p.pruned, 0) } : null;
    }
  }
  cat.totals = ruleTotals(cat.candidates, apply);
  return cat;
}

/** Rule 2: <work>/pa-ci/jobs age rule. Touches nothing else in <work>/pa-ci. */
export function runPaCiJobs(summary, { apply, nowMs, config, sizeFn = defaultSizeFn }) {
  const root = paCiJobsRoot(config);
  const cat = { rule: "pa-ci-jobs", root, maxAgeDays: config.PA_CI_JOBS_MAX_AGE_DAYS, candidates: [] };
  summary.categories.paCiJobs = cat;
  const entries = listRuleEntries(root);
  if (entries === null) {
    cat.status = "skipped";
    cat.skipped = `skipped: ${root} missing or unreadable`;
    cat.totals = ruleTotals([], apply);
    return cat;
  }
  cat.status = "ok";
  const byPath = new Map();
  for (const entry of entries) {
    const rec = evaluatePaCiJobEntry(entry, { nowMs, config, root });
    sizeEntry(rec, entry, config, sizeFn);
    cat.candidates.push(rec);
    byPath.set(rec.path, entry);
  }
  if (apply) {
    for (const rec of cat.candidates.filter((c) => c.action === "DELETE")) {
      const again = evaluatePaCiJobEntry(byPath.get(rec.path), { nowMs: Date.now(), config, root }); // a job may have started since the scan
      if (again.action !== "DELETE") {
        rec.result = `skipped-at-delete(${again.reason})`;
        continue;
      }
      try {
        rmSync(rec.path, { recursive: true, force: true });
      } catch {
        // checked below
      }
      rec.result = existsSync(rec.path) ? "failed" : "deleted";
    }
  }
  cat.totals = ruleTotals(cat.candidates, apply);
  return cat;
}

// ---------------------------------------------------------------------------
// ~/work/wt children: per-child size + "size unknown" streak (PLA-15113)
// ---------------------------------------------------------------------------

/** Per-child state file: { children: { <name>: { day, unknown, streak } } }. Missing or corrupt = empty. */
export function loadWtChildState(config = CONFIG) {
  try {
    const s = JSON.parse(readFileSync(path.join(config.STATE_DIR, config.WT_CHILD_STATE_FILE), "utf8"));
    if (s && typeof s.children === "object" && s.children && !Array.isArray(s.children)) return s;
  } catch {
    // first run or unreadable
  }
  return { children: {} };
}

/**
 * Pure: next streak record for one child. A size that is known resets it. "Unknown" counts once per UTC
 * day, so a second run on the same day (a manual re-run) is not a second night.
 */
export function nextUnknownStreak(prev, sizeKnown, day) {
  if (sizeKnown) return { day, unknown: false, streak: 0 };
  if (prev && prev.unknown && Number.isFinite(prev.streak)) return { day, unknown: true, streak: prev.day === day ? prev.streak : prev.streak + 1 };
  return { day, unknown: true, streak: 1 };
}

/**
 * Sizes every child dir of <work>/wt with its own time-boxed `du`, lists it with its worktree verdict
 * (`eligible` = the paths the worktree category may delete) and keeps the "size unknown" streak.
 * State is written by --apply runs only; a dry-run shows what the streak WOULD be. Never deletes anything.
 */
export function runWtChildSizes(summary, { apply = false, nowMs = Date.now(), config = CONFIG, evaluations = [], eligible = [], reportOnly = [], sizeFn = null, clock = Date.now } = {}) {
  const root = wtClosedRoot(config);
  const rawSize = sizeFn || ((p) => boundedDuBytes(p, config.WT_CHILD_DU_TIMEOUT_MS));
  const sizeCache = wtSizeCache(summary);
  const size = (p) => {
    if (sizeCache.has(p)) return sizeCache.get(p);
    const n = rawSize(p);
    if (n !== null && n !== undefined) sizeCache.set(p, n);
    return n;
  };
  const cat = { root, status: "ok", children: [], candidates: 0, totalBytes: 0, sizeUnknown: 0, flagged: [], stateWritten: false };
  summary.wtChildren = cat;
  const entries = listRuleEntries(root);
  if (entries === null) {
    cat.status = "skipped";
    cat.skipped = `skipped: ${root} missing or unreadable`;
    return cat;
  }
  const verdict = new Map(evaluations.map((e) => [e.path, e]));
  const canDelete = new Set(eligible);
  const reportOnlySet = new Set(reportOnly); // PLA-15134: would qualify, but wt-children is not enabled -> listed, never deleted
  const state = loadWtChildState(config);
  const next = { children: {} };
  const day = isoDateKey(new Date(nowMs));
  const deadline = clock() + config.WT_CHILD_DU_BUDGET_MS;
  for (const e of entries) {
    if (e.kind !== "dir") continue;
    const budgetOut = clock() > deadline;
    const sizeBytes = budgetOut ? null : size(e.path);
    const known = sizeBytes !== null && sizeBytes !== undefined;
    const rec = nextUnknownStreak(state.children[e.name], known, day);
    next.children[e.name] = rec;
    const ev = verdict.get(e.path);
    const child = {
      name: e.name,
      path: e.path,
      sizeBytes: known ? sizeBytes : null,
      sizeHuman: known ? bytesToHuman(sizeBytes) : "unknown",
      unknownNights: rec.unknown ? rec.streak : 0,
      action: canDelete.has(e.path) ? "CANDIDATE" : reportOnlySet.has(e.path) ? "REPORT" : "KEEP",
      reason: canDelete.has(e.path) ? ev.allowRule : reportOnlySet.has(e.path) ? `${ev.allowRule}; report-only: add --enable-rules wt-children to delete` : ev ? ev.skipReason || "guards-unavailable" : "not-evaluated",
    };
    if (budgetOut) child.note = "du budget used up";
    if (rec.unknown && rec.streak >= config.WT_CHILD_UNKNOWN_NIGHTS) cat.flagged.push(e.name);
    if (known) cat.totalBytes += sizeBytes;
    else cat.sizeUnknown += 1;
    if (child.action === "CANDIDATE") cat.candidates += 1;
    if (child.action === "REPORT") cat.reportOnly = (cat.reportOnly || 0) + 1;
    cat.children.push(child);
  }
  if (apply) {
    try {
      mkdirSync(config.STATE_DIR, { recursive: true });
      writeFileSync(path.join(config.STATE_DIR, config.WT_CHILD_STATE_FILE), JSON.stringify(next));
      cat.stateWritten = true;
    } catch {
      // state is best effort; the streak just does not advance
    }
  }
  return cat;
}

function printWtChildren(summary) {
  const w = summary.wtChildren;
  if (!w) return;
  console.log(`~/work/wt children (second worktree root, idle >= ${CONFIG.WT_CHILD_MAX_AGE_DAYS}d, same default-deny rule): root ${w.root}`);
  if (w.status !== "ok") return console.log(`  ${w.skipped}`);
  for (const c of w.children) {
    console.log(`  ${c.action.padEnd(9)} ${String(c.sizeHuman).padStart(9)}  ${c.path}  [${c.reason}]${c.unknownNights ? ` size unknown ${c.unknownNights} night(s)` : ""}${c.note ? ` (${c.note})` : ""}${c.result ? `  -> ${c.result}` : ""}`);
  }
  console.log(`  total: ${w.children.length} children, ${bytesToHuman(w.totalBytes)} sized, ${w.sizeUnknown} size unknown, candidates ${w.candidates}${w.reportOnly ? `, report-only ${w.reportOnly} (wt-children opt-in off, nothing deleted)` : ""}${w.flagged.length ? `, FLAGGED size unknown >= ${CONFIG.WT_CHILD_UNKNOWN_NIGHTS} nights: ${w.flagged.join(", ")}` : ""}`);
}

// ---------------------------------------------------------------------------
// Nightly top-dirs snapshot + diff (PLA-15113). Writes only into STATE_DIR/topdirs/.
// ---------------------------------------------------------------------------

/** Parses `du -B1` lines ("<bytes>\t<path>") into [{ bytes, path }]. Junk lines are dropped. */
export function parseDuLines(text) {
  const out = [];
  for (const line of String(text).split("\n")) {
    const m = /^(\d+)\t(.+)$/.exec(line);
    if (m) out.push({ bytes: Number(m[1]), path: m[2] });
  }
  return out;
}

/**
 * Link-aware size tree of `root` down to `depth` (PLA-15134; was `du -x -B1 --max-depth`, which counted hard-linked
 * pnpm store files in every worktree). -> { status: ok|timeout|error, lines, partial, sharedBytes }.
 */
export function duTree(root, depth, timeoutMs) {
  return linkAwareTree(root, depth, timeoutMs);
}

/** Pure: changes between two snapshots. Only roots that are "ok" in BOTH count (a timeout is not a deletion). */
export function diffTopdirs(prev, now, minBytes) {
  const okRoot = (snap, root) => snap.roots[root] && snap.roots[root].status === "ok";
  const changes = [];
  const seen = new Set();
  for (const [p, e] of Object.entries(now.entries)) {
    seen.add(p);
    if (!okRoot(now, e.root) || !okRoot(prev, e.root)) continue;
    const before = prev.entries[p] ? prev.entries[p].bytes : null;
    const delta = e.bytes - (before || 0);
    if (Math.abs(delta) >= minBytes) changes.push({ path: p, prevBytes: before, nowBytes: e.bytes, deltaBytes: delta, kind: before === null ? "new" : "changed" });
  }
  for (const [p, e] of Object.entries(prev.entries)) {
    if (seen.has(p) || !okRoot(now, e.root) || !okRoot(prev, e.root)) continue;
    if (e.bytes >= minBytes) changes.push({ path: p, prevBytes: e.bytes, nowBytes: null, deltaBytes: -e.bytes, kind: "gone" });
  }
  changes.sort((a, b) => Math.abs(b.deltaBytes) - Math.abs(a.deltaBytes));
  return changes;
}

/**
 * Takes the snapshot, diffs it against the newest EARLIER day and writes both files. A re-run on the same UTC
 * day overwrites that day's files (same result, no extra file). Files older than SNAPSHOT_KEEP_DAYS are removed.
 * `duFn` is injectable for tests.
 */
export function runTopdirsSnapshot(summary, { nowMs = Date.now(), config = CONFIG, duFn = duTree } = {}) {
  const day = isoDateKey(new Date(nowMs));
  const dir = path.join(config.STATE_DIR, "topdirs");
  const snap = { day, takenAt: new Date(nowMs).toISOString(), roots: {}, entries: {} };
  for (const r of config.SNAPSHOT_ROOTS) {
    if (!existsSync(r.path)) {
      snap.roots[r.path] = { depth: r.depth, status: "missing" };
      continue;
    }
    const t0 = Date.now();
    const res = duFn(r.path, r.depth, config.SNAPSHOT_DU_TIMEOUT_MS);
    // sharedBytes = hard-linked bytes left out of this root's sizes (info only; not part of the diff)
    snap.roots[r.path] = { depth: r.depth, status: res.status, partial: Boolean(res.partial), seconds: Math.round((Date.now() - t0) / 1000), sharedBytes: res.sharedBytes || 0 };
    for (const l of res.lines) snap.entries[l.path] = { bytes: l.bytes, root: r.path };
  }
  const cat = { dir, day, roots: snap.roots, entryCount: Object.keys(snap.entries).length, prevDay: null, changes: [], files: [] };
  summary.snapshot = cat;
  let prevDay = null;
  try {
    prevDay = readdirSync(dir).map((f) => /^topdirs-(\d{4}-\d{2}-\d{2})\.json$/.exec(f)).filter(Boolean).map((m) => m[1]).filter((d) => d < day).sort().pop() || null;
  } catch {
    // no snapshot dir yet
  }
  let prev = null;
  if (prevDay) {
    try {
      prev = JSON.parse(readFileSync(path.join(dir, `topdirs-${prevDay}.json`), "utf8"));
      if (!prev || typeof prev.roots !== "object" || typeof prev.entries !== "object") prev = null;
    } catch {
      prev = null;
    }
  }
  if (prev) {
    cat.prevDay = prevDay;
    cat.changes = diffTopdirs(prev, snap, config.SNAPSHOT_DIFF_MIN_BYTES);
  }
  try {
    mkdirSync(dir, { recursive: true });
    const snapFile = path.join(dir, `topdirs-${day}.json`);
    const diffFile = path.join(dir, `topdirs-diff-${day}.json`);
    writeFileSync(snapFile, JSON.stringify(snap));
    writeFileSync(diffFile, JSON.stringify({ day, prevDay: cat.prevDay, minBytes: config.SNAPSHOT_DIFF_MIN_BYTES, changes: cat.changes }, null, 1));
    cat.files = [snapFile, diffFile];
    const oldest = isoDateKey(new Date(nowMs - config.SNAPSHOT_KEEP_DAYS * DAY_MS));
    for (const f of readdirSync(dir)) {
      const m = /^topdirs-(?:diff-)?(\d{4}-\d{2}-\d{2})\.json$/.exec(f);
      if (m && m[1] < oldest) rmSync(path.join(dir, f), { force: true });
    }
  } catch (err) {
    cat.error = `snapshot files not written: ${String(err.message).slice(0, 200)}`;
  }
  return cat;
}

function printSnapshot(summary) {
  const s = summary.snapshot;
  if (!s) return;
  const bad = Object.entries(s.roots).filter(([, r]) => r.status !== "ok");
  console.log(`top-dirs snapshot ${s.day}: ${s.entryCount} paths in ${Object.keys(s.roots).length} roots${bad.length ? `; NOT ok: ${bad.map(([p, r]) => `${p}=${r.status}`).join(", ")}` : ""}`);
  console.log(s.prevDay ? `  diff vs ${s.prevDay}: ${s.changes.length} change(s) >= ${bytesToHuman(CONFIG.SNAPSHOT_DIFF_MIN_BYTES)}` : "  diff: no earlier snapshot yet");
  for (const c of s.changes.slice(0, CONFIG.SNAPSHOT_DIFF_PRINT)) {
    console.log(`  ${c.deltaBytes >= 0 ? "+" : "-"}${bytesToHuman(Math.abs(c.deltaBytes)).padStart(9)}  ${c.kind.padEnd(7)} ${c.path}`);
  }
  for (const f of s.files) console.log(`  wrote ${f}`);
  if (s.error) console.log(`  ${s.error}`);
}

/** Builds the guard bundle rule 1 needs (used by --only runs; the full run reuses its own loads). */
async function loadWtClosedGuards({ config, loadRegistered, loadReferences, loadDenylistFn, loadRegistryFn }) {
  const reg = await loadRegistered({ config });
  const refs = await loadReferences({ config });
  const deny = await loadDenylistFn({ config });
  const registry = await loadRegistryFn({ config });
  return guardBundle({ reg, refs, deny, registry, loadDenylistFn, loadRegistryFn, loadRegistered, loadReferences, config });
}

function guardBundle({ reg, refs, deny, registry, loadDenylistFn, loadRegistryFn, loadRegistered, loadReferences, config }) {
  const failed = [];
  if (reg.status !== "ok") failed.push("registered-paths");
  if (refs.status !== "ok") failed.push("live-references");
  if (deny.status !== "ok") failed.push("denylist");
  return {
    ok: failed.length === 0,
    error: failed.join("+"),
    denylist: deny.entries || [],
    registered: reg.status === "ok" ? reg.paths : [],
    refs: refs.refs || [],
    worktrees: registry.worktrees || [],
    // PLA-15147 (F2): denylist, DB-registered paths, live references and worktree registry are ALL reloaded right
    // before the delete loop (the scan + sizing can take minutes). Any reload that is not "ok" = null = delete nothing.
    reload: async () => {
      if (typeof loadRegistered !== "function" || typeof loadReferences !== "function") return null;
      const denyNow = await loadDenylistFn({ config });
      if (denyNow.status !== "ok") return null;
      const regNow = await loadRegistered({ config });
      if (!regNow || regNow.status !== "ok") return null;
      const refsNow = await loadReferences({ config });
      if (!refsNow || refsNow.status !== "ok") return null;
      const registryNow = await loadRegistryFn({ config });
      return { denylist: denyNow.entries || [], registered: regNow.paths || [], refs: refsNow.refs || [], worktrees: registryNow.worktrees || [] };
    },
  };
}

function printRuleCandidates(title, cat, mode) {
  console.log(`${title}: root ${cat.root}`);
  if (cat.status !== "ok") {
    console.log(`  ${cat.skipped}`);
    return;
  }
  if (cat.statusLookups) {
    const sl = cat.statusLookups;
    console.log(`  issue status source: ${sl.source}; lookups ${sl.lookups}, resolved ${sl.resolved}, unknown ${sl.unknown}${Object.keys(sl.httpErrors).length ? `, HTTP errors ${JSON.stringify(sl.httpErrors)}` : ""}`);
  }
  if (cat.warning) console.log(`  ${cat.warning}`);
  for (const c of cat.candidates) {
    const result = c.result ? `  -> ${c.result}` : "";
    console.log(`  ${c.action.padEnd(6)} ${String(c.sizeHuman).padStart(9)}  ${c.path}  [${c.reason}]${result}`);
  }
  const t = cat.totals;
  if (cat.reportOnly) mode = "dry-run";
  const verb = mode === "apply" ? `deleted ${t.deleted}, freed ${t.freedHuman}` : `would delete ${t.delete}, would free ${t.wouldFreeHuman}`;
  const keptSize = t.keptBytes !== undefined && t.keep ? ` (${t.keptHuman}${t.keptSizeUnknown ? `, ${t.keptSizeUnknown} size unknown` : ""})` : "";
  console.log(`  total ${title}: ${t.scanned} dirs scanned, ${verb}, kept ${t.keep}${keptSize}${t.sizeUnknown ? `, size unknown ${t.sizeUnknown}` : ""}`);
  if (cat.reportOnly) console.log(`  ${cat.reportOnly}`);
  console.log("  sizes: bytes a delete really frees (hard-linked files shared with paths outside the dir are not counted)");
  if (cat.registrationPrune) console.log(`  git worktree prune: ${cat.registrationPrune.pruned} stale registration(s) pruned`);
}

function parseArgs(argv) {
  const valueOf = (flag) => {
    const eq = argv.find((a) => a.startsWith(`${flag}=`));
    if (eq) return eq.slice(flag.length + 1);
    const i = argv.indexOf(flag);
    return i >= 0 && i + 1 < argv.length && !argv[i + 1].startsWith("--") ? argv[i + 1] : null;
  };
  const daysRaw = valueOf("--pa-ci-jobs-days");
  if (argv.some((a) => a === "--pa-ci-jobs-days" || a.startsWith("--pa-ci-jobs-days=")) && !(Number(daysRaw) > 0 && Number.isFinite(Number(daysRaw)))) {
    throw new Error(`--pa-ci-jobs-days needs a positive number (got ${JSON.stringify(daysRaw)})`);
  }
  if (argv.includes("--only") && valueOf("--only") === null) throw new Error("--only needs a value (supported: " + ONLY_MODES.join(", ") + ")");
  const enableRulesPresent = argv.some((a) => a === "--enable-rules" || a.startsWith("--enable-rules="));
  const enableRules = valueOf("--enable-rules");
  if (enableRulesPresent && enableRules === null) throw new Error("--enable-rules needs a value (supported: " + CONFIG.OPT_IN_RULES.join(", ") + ")");
  parseEnableRules(enableRules); // validate now: exit 2 on an unknown name, before anything runs
  return {
    apply: argv.includes("--apply"),
    json: argv.includes("--json"),
    only: valueOf("--only") || null,
    enableRules: enableRules || null,
    paCiJobsDays: daysRaw === null ? null : Number(daysRaw),
  };
}

function bytesToHuman(bytes) {
  if (!bytes || bytes <= 0) return "0B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const exp = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / 1024 ** exp).toFixed(2)}${units[exp]}`;
}

function statSize(p) {
  try {
    return lstatSync(p).size;
  } catch {
    return 0;
  }
}

/** Link-aware size (PLA-15134): files whose other links are outside `p` are not counted; see releasableBytes(). */
export function dirSizeBytes(p) {
  const files = collectFiles(p);
  const plain = files.filter((f) => !(f.isFile && f.nlink > 1));
  const linked = files.filter((f) => f.isFile && f.nlink > 1);
  return plain.reduce((sum, f) => sum + f.sizeBytes, 0) + releasableBytes(linked) + statSize(p);
}

/** Plain footprint (every link counted). Only for the package caches, where the size IS the cache's own footprint. */
function dirFootprintBytes(p) {
  return collectFiles(p).reduce((sum, f) => sum + f.sizeBytes, 0) + statSize(p);
}

/** Backup retention rule (shared by full runs and --only=backups). */
function runBackups(summary, { apply, config }) {
  {
    const dirExists = existsSync(config.BACKUPS_DIR);
    const rawEntries = dirExists
      ? readdirSync(config.BACKUPS_DIR, { withFileTypes: true })
          .filter((e) => e.isFile())
          .map((e) => {
            const fullPath = path.join(config.BACKUPS_DIR, e.name);
            return { name: e.name, sizeBytes: statSize(fullPath), fullPath };
          })
      : [];
    // Populate `verified` from disk so classifyBackups stays pure. .sql.gz is
    // the only shape we treat as a backup candidate; only those need an ISIZE
    // probe (cheap: 4 bytes per file).
    const entries = rawEntries.map((e) =>
      e.name.endsWith(".sql.gz") && !e.name.endsWith(".partial")
        ? { ...e, verified: isArchiveVerified(e.fullPath) }
        : e,
    );
    const { keep, prune, unrecognized, unverified } = classifyBackups(entries, config);
    // Link-count aware: only inodes whose last link is in the delete set free space.
    const releasable = releasableBytes(
      inodeRecords([...unverified, ...prune].map((e) => e.fullPath || path.join(config.BACKUPS_DIR, e.name))),
    );
    if (apply) {
      // Delete unverified and pruned files
      for (const e of [...unverified, ...prune]) {
        try {
          unlinkSync(path.join(config.BACKUPS_DIR, e.name));
        } catch {
          // already gone -- idempotent
        }
      }
    }
    summary.categories.backups = {
      totalFiles: entries.length,
      keptFiles: keep.length,
      prunedFiles: prune.length,
      unrecognizedFiles: unrecognized.length,
      unverifiedFiles: unverified.length,
      reclaimedBytes: releasable,
      summedBytes: [...unverified, ...prune].reduce((sum, e) => sum + e.sizeBytes, 0),
      prunedNames: prune.map((e) => e.name),
      unverifiedNames: unverified.map((e) => e.name),
      // Full paths, so the log alone attributes every deletion (so the log alone attributes every deletion).
      prunedPaths: [...unverified, ...prune].map((e) => e.fullPath || path.join(config.BACKUPS_DIR, e.name)),
      unverifiedPaths: unverified.map((e) => e.fullPath || path.join(config.BACKUPS_DIR, e.name)),
    };
  }
}


// ---------------------------------------------------------------------------
// Package caches: npm _cacache + pnpm store (regenerable)
// ---------------------------------------------------------------------------

/** Pure: decide whether package caches should be pruned. */
export function shouldPrunePkgCaches({ usePercent, totalCacheBytes }, config = CONFIG) {
  const diskHit = usePercent !== null && usePercent !== undefined && usePercent >= config.PKG_CACHE_DISK_PCT;
  const sizeHit = totalCacheBytes > config.PKG_CACHE_MAX_BYTES;
  return { prune: diskHit || sizeHit, diskHit, sizeHit };
}

/** Pure: true if any listed process (same uid) is an npm/pnpm/npx run. */
export function isPkgManagerBusy(procs, uid) {
  const names = new Set(["npm", "pnpm", "npx", "pnpx"]);
  for (const p of procs) {
    if (p.uid !== uid) continue;
    const argv = p.args || [];
    const base = (x) => path.basename(String(x || "")).replace(/\.c?js$/, "");
    if (names.has(base(p.comm))) return true;
    // `node /usr/lib/node_modules/npm/bin/npm-cli.js ...` / pnpm.cjs
    if (argv.slice(0, 3).some((a) => /(^|\/)(npm-cli|npx-cli|pnpm)(\.c?js)?$/.test(String(a)) || names.has(base(a)))) return true;
  }
  return false;
}

export function listProcs(procDir = "/proc") {
  const out = [];
  for (const name of readdirSync(procDir)) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const st = statSync(path.join(procDir, name));
      const comm = readFileSync(path.join(procDir, name, "comm"), "utf8").trim();
      const args = readFileSync(path.join(procDir, name, "cmdline"), "utf8").split("\0").filter(Boolean);
      out.push({ uid: st.uid, comm, args });
    } catch {
      // process exited -- ignore
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Agent checkouts (PLA-10159)
// ---------------------------------------------------------------------------

export function scanAgentCheckouts(config = CONFIG) {
  const out = [];
  for (const root of config.AGENT_CHECKOUT_ROOTS) {
    const level1 = listSubdirs(root);
    // ~/.paperclip-worktrees/<name> is depth 1; workspaces/<uuid>/<name> is depth 2.
    for (const d1 of level1) {
      if (config.AGENT_CHECKOUT_PATTERNS.some((r) => r.test(path.basename(d1)))) out.push(d1);
      for (const d2 of listGlobDirs(d1, config.AGENT_CHECKOUT_PATTERNS)) out.push(d2);
    }
  }
  return [...new Set(out)];
}

/** Strict: clean incl. untracked, HEAD on a remote branch. Returns {state, dirtyCount}. */
export function classifyAgentCheckout(dirPath) {
  if (!existsSync(path.join(dirPath, ".git"))) return { state: "not-a-repo", dirtyCount: 0 };
  const status = runGit(["status", "--porcelain"], dirPath);
  if (status === null) return { state: "review", dirtyCount: -1 };
  const dirtyCount = status.split("\n").filter(Boolean).length;
  if (dirtyCount > 0) return { state: "dirty", dirtyCount };
  const head = runGit(["rev-parse", "HEAD"], dirPath);
  if (head === null) return { state: "review", dirtyCount: -1 };
  const containing = runGit(["branch", "-r", "--contains", head.trim()], dirPath);
  if (containing === null || containing.trim().length === 0) return { state: "unpushed", dirtyCount: 0 };
  // Full clones (.git is a directory) may hold other local branches or a stash.
  // Linked worktrees (.git is a file) share them with the main repo: removal is safe.
  if (statSync(path.join(dirPath, ".git")).isDirectory()) {
    const extra = runGit(["rev-list", "--branches", "--not", "--remotes", "-n", "1"], dirPath);
    if (extra === null) return { state: "review", dirtyCount: -1 };
    if (extra.trim().length > 0) return { state: "unpushed", dirtyCount: 0 };
    const stash = runGit(["rev-parse", "-q", "--verify", "refs/stash"], dirPath);
    if (stash !== null && stash.trim().length > 0) return { state: "unpushed", dirtyCount: 0 };
  }
  return { state: "safe", dirtyCount: 0 };
}

function newestMtimeMs(p, skip = [".git"]) {
  let newest = 0;
  const stack = [p];
  while (stack.length) {
    const d = stack.pop();
    let kids;
    try { kids = readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const k of kids) {
      if (skip.includes(k.name)) continue;
      const fp = path.join(d, k.name);
      try {
        const st = lstatSync(fp);
        if (st.mtimeMs > newest) newest = st.mtimeMs;
        if (k.isDirectory()) stack.push(fp);
      } catch { /* gone */ }
    }
  }
  return newest;
}

function removeAgentCheckout(dirPath) {
  const gitEntry = path.join(dirPath, ".git");
  let isWorktree = false;
  try { isWorktree = lstatSync(gitEntry).isFile(); } catch { /* none */ }
  if (isWorktree) {
    const common = runGit(["rev-parse", "--git-common-dir"], dirPath);
    if (common) {
      const commonAbs = path.resolve(dirPath, common.trim());
      const r = runGit(["worktree", "remove", "--force", dirPath], path.dirname(commonAbs));
      if (r !== null && !existsSync(dirPath)) {
        runGit(["worktree", "prune"], path.dirname(commonAbs));
        return;
      }
    }
  }
  rmSync(dirPath, { recursive: true, force: true });
}

export function runAgentCheckouts(summary, { apply, nowMs, config, registeredPaths, guardsActive, referencedPaths }) {
  const cutoffMs = nowMs - config.AGENT_CHECKOUT_MAX_AGE_DAYS * DAY_MS;
  const candidates = scanAgentCheckouts(config);
  const eligible = [];
  const review = [];
  let tooNew = 0;
  for (const dir of candidates) {
    const newest = newestMtimeMs(dir);
    if (newest > cutoffMs) { tooNew++; continue; }
    const cls = classifyAgentCheckout(dir);
    const ageDays = Math.floor((nowMs - newest) / DAY_MS);
    const registered = findRegisteredOverlap(dir, registeredPaths);
    const reference = findReferenceOverlap(dir, referencedPaths, config.AGENT_CHECKOUT_ROOTS);
    const guarded = registered !== null || reference !== null || hasKeepMarker(dir, config) || isPathAncestorOf(dir, config.SELF_SCRIPT_PATH);
    const sizeBytes = dirSizeBytes(dir);
    if (cls.state === "dirty" || cls.state === "unpushed" || cls.state === "review" || cls.state === "not-a-repo") {
      // not-a-repo => "not-git": kept, never deletable (may be sole copy of evidence).
      review.push({ path: dir, sizeBytes, ageDays, state: cls.state === "not-a-repo" ? "not-git" : cls.state, dirtyCount: cls.dirtyCount });
    } else if (!guarded) {
      eligible.push({ path: dir, sizeBytes, ageDays });
    }
  }
  eligible.sort((a, b) => b.ageDays - a.ageDays);
  const deleted = [];
  let budget = config.AGENT_CHECKOUT_MAX_DELETE_BYTES;
  const wouldDelete = [];
  for (const e of eligible) {
    if (e.sizeBytes > budget) continue;
    budget -= e.sizeBytes;
    wouldDelete.push(e);
  }
  // budget is shared with the gear-camera pass below.
  const enabled = existsSync(path.join(HOME, ".config/host-disk-janitor/agent-checkouts.enabled"));
  if (apply && guardsActive && enabled) {
    for (const e of wouldDelete) {
      try { removeAgentCheckout(e.path); deleted.push(e); console.log(`agent-checkout deleted: ${e.path} (${bytesToHuman(e.sizeBytes)}, ${e.ageDays}d idle)`); } catch { /* idempotent */ }
    }
  }
  const acted = apply && guardsActive && enabled ? deleted : guardsActive ? wouldDelete : [];
  summary.categories.agentCheckouts = {
    totalScanned: candidates.length,
    tooNew,
    eligible: acted.length,
    eligibleBeforeCap: eligible.length,
    eligibleBeforeCapBytes: eligible.reduce((a, e) => a + e.sizeBytes, 0),
    reviewBytes: review.reduce((a, e) => a + e.sizeBytes, 0),
    reclaimedBytes: acted.reduce((a, e) => a + e.sizeBytes, 0),
    eligiblePaths: acted.map((e) => e.path),
    review,
  };

  // gear-camera-app: stale children of test-builds/ and .cache/ only.
  const gear = [];
  for (const sub of ["test-builds", ".cache"]) {
    const base = path.join(config.GEAR_CAMERA_DIR, sub);
    let kids = [];
    try { kids = readdirSync(base, { withFileTypes: true }); } catch { /* absent */ }
    for (const k of kids) {
      if (k.name === "README.md" || k.name.startsWith(".")) continue;
      const fp = path.join(base, k.name);
      if (newestMtimeMs(fp, []) > cutoffMs) continue;
      const gReg = findRegisteredOverlap(fp, registeredPaths);
      const gRef = findReferenceOverlap(fp, referencedPaths, config.AGENT_CHECKOUT_ROOTS);
      if (gReg !== null || gRef !== null || hasKeepMarker(fp, config)) continue;
      gear.push({ path: fp, sizeBytes: dirSizeBytes(fp) });
    }
  }
  // Gear-camera shares the per-run byte budget with the checkout pass.
  const gearDel = [];
  for (const g of gear) { if (g.sizeBytes > budget) continue; budget -= g.sizeBytes; gearDel.push(g); }
  if (apply && guardsActive && enabled) for (const g of gearDel) { try { rmSync(g.path, { recursive: true, force: true }); console.log(`gear-camera deleted: ${g.path} (${bytesToHuman(g.sizeBytes)})`); } catch { /* idempotent */ } }
  const gearActed = guardsActive ? gearDel : [];
  summary.categories.gearCamera = { eligible: gearActed.length, reclaimedBytes: gearActed.reduce((a, g) => a + g.sizeBytes, 0), eligiblePaths: gearActed.map((g) => g.path) };
}

function resolvePnpmStore(config) {
  if (config.PNPM_STORE_DIR) return config.PNPM_STORE_DIR;
  try {
    return execFileSync("pnpm", ["store", "path"], { encoding: "utf8", timeout: 20000 }).trim();
  } catch {
    return path.join(HOME, ".local/share/pnpm/store");
  }
}

export async function run({
  apply = false,
  nowMs = Date.now(),
  config = CONFIG,
  loadRegistered = loadRegisteredPackagePaths,
  loadReferences = loadReferencedPaths,
  loadDenylistFn = loadDenylist,
  loadAllowlistFn = loadAllowlist,
  loadRegistryFn = loadWorktreeRegistry,
  only = null,
  enableRules = null,
  statfs = statfsSync,
  sizeFn = defaultSizeFn,
  issueStatusEnv = process.env,
  issueFetch = globalThis.fetch,
  liveFn = collectLivePaths, // PLA-15140: live-process scan used by wt-closed (injectable for tests)
} = {}) {
  const onlySet = parseOnly(only);
  const enabledRules = parseEnableRules(enableRules, config); // PLA-15134: opt-in delete for wt-closed / pa-ci-jobs on a FULL run
  const want = (mode) => onlySet === null || onlySet.has(mode);
  const summary = { mode: apply ? "apply" : "dry-run", only, timestamp: new Date(nowMs).toISOString(), categories: {} };
  const dfPath = config.DISK_ALARM_PATH || "/";
  summary.df = { path: dfPath, freeBefore: fsFreeBytes(dfPath, statfs) };
  const finishDf = () => {
    summary.df.freeAfter = fsFreeBytes(dfPath, statfs);
    summary.df.deltaBytes =
      summary.df.freeBefore === null || summary.df.freeAfter === null ? null : summary.df.freeAfter - summary.df.freeBefore;
  };
  if (onlySet !== null) {
    // --only: just the named rules. Guards are loaded only for the rule that needs them
    // (wt-closed); `--only=backups` loads nothing.
    if (want("backups")) runBackups(summary, { apply, config });
    if (want("wt-closed")) {
      const guards = await loadWtClosedGuards({ config, loadRegistered, loadReferences, loadDenylistFn, loadRegistryFn });
      await runWtClosed(summary, { apply, nowMs, config, guards, source: createIssueStatusSource({ config, env: issueStatusEnv, fetchImpl: issueFetch }), sizeFn, liveFn });
    }
    if (want("pa-ci-jobs")) runPaCiJobs(summary, { apply, nowMs, config, sizeFn });
    if (want("snapshot")) runTopdirsSnapshot(summary, { nowMs, config });
    finishDf();
    return summary;
  }

  // -- DB-registered plugin install roots (the 2026-09-09 live-deploy reap fix) --
  // Loaded once, up front: the worktree AND /tmp categories both consult it.
  // On lookup failure both categories fail closed for the whole run.
  const registeredLookup = await loadRegistered({ config });
  const registeredPaths = registeredLookup.status === "ok" ? registeredLookup.paths : [];
  const registeredGuardActive = registeredLookup.status === "ok";
  summary.registeredPackagePaths = {
    status: registeredLookup.status,
    source: registeredLookup.source || "unknown",
    count: registeredPaths.length,
    paths: registeredPaths,
  };
  if (registeredLookup.error) summary.registeredPackagePaths.error = registeredLookup.error;

  // -- live references: crontab, systemd user units, routines, agents, keep.txt --
  // (the 2026-10-03 inbox-watchdog reap fix). Any source failure => the
  // worktree category fails closed for the whole run.
  const refLookup = await loadReferences({ config });
  const referenceGuardActive = refLookup.status === "ok";
  summary.referencedPaths = {
    status: refLookup.status,
    count: refLookup.refs.length,
    errors: refLookup.errors,
  };

  // -- default-deny inputs for the worktree category (PLA-14633) --
  // Denylist: live runtime paths (builtin + denylist file + adapter-plugins.json).
  // Any read failure => the worktree category deletes nothing (fail closed).
  const denyLookup = await loadDenylistFn({ config });
  const denylistGuardActive = denyLookup.status === "ok";
  const allowLookup = await loadAllowlistFn({ config });
  const registryLookup = await loadRegistryFn({ config });
  summary.worktreeGuards = {
    denylist: { status: denyLookup.status, count: (denyLookup.entries || []).length, errors: denyLookup.errors || [] },
    allowlist: { status: allowLookup.status, count: (allowLookup.paths || []).length, errors: allowLookup.errors || [] },
    registry: { status: registryLookup.status, count: (registryLookup.worktrees || []).length, errors: registryLookup.errors || [] },
  };
  const worktreeGuards = {
    denylist: denyLookup.entries || [],
    allowlist: allowLookup.paths || [],
    gitWorktrees: registryLookup.worktrees || [],
  };

  // -- backups --
  runBackups(summary, { apply, config });

  // -- run-logs --
  {
    const files = collectFiles(config.RUN_LOGS_DIR);
    const { keep, prune } = classifyRunLogFiles(files, nowMs, config.RUN_LOGS_MAX_AGE_DAYS);
    if (apply) {
      for (const f of prune) {
        try {
          unlinkSync(f.path);
        } catch {
          // already gone -- idempotent
        }
      }
      pruneEmptyDirs(config.RUN_LOGS_DIR);
    }
    summary.categories.runLogs = {
      totalFiles: files.length,
      keptFiles: keep.length,
      prunedFiles: prune.length,
      reclaimedBytes: prune.reduce((sum, f) => sum + f.sizeBytes, 0),
      prunedPaths: prune.map((f) => f.path),
    };
  }

  // -- worktrees / clones --
  {
    const candidates = scanWorktreeCandidates(config);
    const evaluations = candidates.map((p) =>
      evaluateWorktree(p, nowMs, config, registeredPaths, refLookup.refs, worktreeGuards),
    );
    const ageEligible = evaluations.filter((e) => e.eligible);
    // Fail closed when the registered-path lookup OR any live-reference
    // source did not answer: any candidate could be a live install root or a
    // tool a scheduler runs, so nothing in this category is deleted until
    // every lookup works again.
    const worktreeGuardsActive = registeredGuardActive && referenceGuardActive && denylistGuardActive;
    let eligible = worktreeGuardsActive ? ageEligible : [];
    // PLA-15134: the <work>/wt children scan (PLA-15113, rule `registered-git-worktree`) is opt-in. Without
    // `--enable-rules wt-children` its candidates are REPORTED only: not counted as "would delete", never deleted
    // (dry-run and --apply alike). The old roots (~/work/*, ~/.paperclip-worktrees, ...) keep their behaviour.
    const wtChildOptIn = enabledRules.has("wt-children");
    const reportOnlyChildren = wtChildOptIn ? [] : eligible.filter((e) => isWtChild(e.path, config));
    if (reportOnlyChildren.length) {
      const ro = new Set(reportOnlyChildren.map((e) => e.path));
      eligible = eligible.filter((e) => !ro.has(e.path));
    }
    const skippedAtDelete = [];
    // PLA-15113: every <work>/wt child gets its own time-boxed `du`; the same sizes feed the
    // reclaim estimate below (a JS file walk of a node_modules tree is slow and memory hungry).
    const wtChildren = runWtChildSizes(summary, { apply, nowMs, config, evaluations, eligible: eligible.map((e) => e.path), reportOnly: reportOnlyChildren.map((e) => e.path), sizeFn: sizeFn === defaultSizeFn ? null : (p) => sizeFn(p, config) });
    const wtSizeOf = new Map(wtChildren.children.map((c) => [c.path, c.sizeBytes]));
    // Size is measured before deletion in both modes -- measuring only in
    // dry-run (the previous behavior) made every --apply run report
    // reclaimedBytes: 0, the only observability this job gets.
    const eligibleSizedBytes = eligible.reduce((sum, e) => sum + (wtSizeOf.get(e.path) ?? dirSizeBytes(e.path)), 0);
    let registrationPrune = null;
    if (apply) {
      const deleted = [];
      // PLA-14679: the guard snapshots from run start are stale after sizing
      // (minutes on a big tree). Reload the denylist, allowlist and worktree
      // registry ONCE right before the delete loop. An unreadable denylist
      // here means: delete nothing. A failed allowlist/registry read can only
      // shrink the eligible set (fewer allow rules), never grow it.
      let deleteGuards = null;
      if (eligible.length) {
        const denyNow = await loadDenylistFn({ config });
        const allowNow = await loadAllowlistFn({ config });
        const registryNow = await loadRegistryFn({ config });
        summary.worktreeGuards.atDelete = {
          denylist: { status: denyNow.status, count: (denyNow.entries || []).length, errors: denyNow.errors || [] },
          allowlist: { status: allowNow.status, count: (allowNow.paths || []).length },
          registry: { status: registryNow.status, count: (registryNow.worktrees || []).length },
        };
        if (denyNow.status === "ok") {
          deleteGuards = {
            denylist: denyNow.entries || [],
            allowlist: allowNow.paths || [],
            gitWorktrees: registryNow.worktrees || [],
          };
        }
      }
      for (const e of eligible) {
        if (!deleteGuards) {
          skippedAtDelete.push({ path: e.path, reason: "denylist-reload-failed" });
          continue;
        }
        // Re-check immediately before EVERY delete (denylist, not-a-repo,
        // dirty/unpushed state, age can change while sizing runs). An entry
        // that no longer passes with the same rule is skipped, never deleted.
        const again = evaluateWorktree(e.path, Date.now(), config, registeredPaths, refLookup.refs, deleteGuards);
        if (!again.eligible || again.allowRule !== e.allowRule) {
          skippedAtDelete.push({ path: e.path, reason: again.skipReason || "rule changed" });
          continue;
        }
        try {
          rmSync(e.path, { recursive: true, force: true });
        } catch {
          // already gone -- idempotent
        }
        deleted.push(e);
      }
      eligible = deleted;
      registrationPrune = pruneWorktreeRegistrations(config.WORKTREE_OBJECT_STORE_DIR);
      const gone = new Set(deleted.map((e) => e.path));
      for (const c of wtChildren.children) if (c.action === "CANDIDATE") c.result = gone.has(c.path) ? "deleted" : "not deleted";
    }
    summary.categories.worktrees = {
      totalScanned: candidates.length,
      eligible: eligible.length,
      eligibleBeforeRegisteredGuard: ageEligible.length,
      reclaimedBytes: eligibleSizedBytes,
      eligiblePaths: eligible.map((e) => e.path),
      // The rule that allowed each deletion (named in the log line).
      eligibleRules: eligible.map((e) => ({ path: e.path, rule: e.allowRule })),
      // PLA-15134: wt-children that pass every guard but are only reported (opt-in off).
      reportOnlyPaths: reportOnlyChildren.map((e) => e.path),
      reportOnlyRules: reportOnlyChildren.map((e) => ({ path: e.path, rule: e.allowRule, sizeBytes: wtSizeOf.get(e.path) ?? null })),
      skippedAtDelete,
      // Informational: why a dir was left alone. Only the reasons an operator
      // must see (the others already have their own excluded* lists).
      skipped: evaluations
        .filter((e) => e.skipReason === "protected-root" || e.skipReason === "not-a-repo" || e.skipReason === "unregistered-clone" || e.skipReason === "locked-worktree" || e.skipReason === "untracked-files" || String(e.skipReason).startsWith("denylist"))
        .map((e) => ({ path: e.path, reason: e.skipReason })),
      denylistGuardFailureExcludedPaths: denylistGuardActive ? [] : ageEligible.map((e) => e.path),
      excludedReview: evaluations.filter((e) => e.classification === "review").map((e) => e.path),
      excludedSelf: evaluations.filter((e) => e.isSelf).map((e) => e.path),
      excludedRegistered: evaluations
        .filter((e) => e.registeredRoot)
        .map((e) => ({ path: e.path, registeredRoot: e.registeredRoot })),
      excludedReferenced: evaluations
        .filter((e) => e.reference)
        .map((e) => ({ path: e.path, source: e.reference.source, referencedPath: e.reference.path })),
      excludedKeepMarker: evaluations.filter((e) => e.keepMarker).map((e) => e.path),
      guardFailureExcludedPaths: registeredGuardActive ? [] : ageEligible.map((e) => e.path),
      referenceGuardFailureExcludedPaths: referenceGuardActive ? [] : ageEligible.map((e) => e.path),
      registrationPrune,
    };
  }

  // -- closed-issue dirs in <work>/wt (PLA-14947) + <work>/pa-ci/jobs age rule --
  // PLA-15134: a full run only REPORTS these two rules unless --enable-rules names them (an --only run is already explicit).
  const wtClosedApply = apply && enabledRules.has("wt-closed");
  const paCiJobsApply = apply && enabledRules.has("pa-ci-jobs");
  await runWtClosed(summary, {
    apply: wtClosedApply,
    nowMs,
    config,
    guards: guardBundle({ reg: registeredLookup, refs: refLookup, deny: denyLookup, registry: registryLookup, loadDenylistFn, loadRegistryFn, loadRegistered, loadReferences, config }),
    source: createIssueStatusSource({ config, env: issueStatusEnv, fetchImpl: issueFetch }),
    sizeFn,
    liveFn,
  });
  runPaCiJobs(summary, { apply: paCiJobsApply, nowMs, config, sizeFn });
  if (apply) {
    if (!wtClosedApply && summary.categories.wtClosed) summary.categories.wtClosed.reportOnly = "report-only: full run deletes nothing here; add --enable-rules wt-closed or run --only wt-closed --apply";
    if (!paCiJobsApply && summary.categories.paCiJobs) summary.categories.paCiJobs.reportOnly = "report-only: full run deletes nothing here; add --enable-rules pa-ci-jobs or run --only pa-ci-jobs --apply";
  }

  // -- agent checkouts + gear-camera caches (PLA-10159) --
  runAgentCheckouts(summary, { apply, nowMs, config, registeredPaths, guardsActive: registeredGuardActive && referenceGuardActive, referencedPaths: refLookup.refs });

  // -- /tmp scratch --
  {
    const candidates = scanTmpCandidates(config);
    // Live-process scan only when a candidate's rule needs it (skipInUse).
    const needsLive = candidates.some((p) => tmpScratchRuleFor(path.basename(p), config)?.skipInUse);
    const live = needsLive ? collectLivePaths(config) : null;
    const evaluations = candidates.map((p) => evaluateTmpEntry(p, nowMs, config, registeredPaths, live));
    const ageEligible = evaluations.filter((e) => e.eligible);
    // Same fail-closed rule as the worktree category above.
    const eligible = registeredGuardActive ? ageEligible : [];
    const eligibleSizedBytes = eligible.reduce((sum, e) => sum + dirSizeBytes(e.path), 0);
    const skippedLate = [];
    if (apply) {
      // Sizing can take a while: re-scan live users right before deleting
      // and re-check in-use per entry that has the skipInUse rule.
      const liveNow = needsLive ? collectLivePaths(config) : null;
      for (const e of eligible) {
        if (e.skipInUse && (!liveNow || !liveNow.ok || isEntryInUse(e.path, liveNow.paths))) {
          skippedLate.push(e.path);
          continue;
        }
        try {
          rmSync(e.path, { recursive: true, force: true });
        } catch {
          // already gone -- idempotent
        }
      }
    }
    summary.categories.tmpScratch = {
      totalScanned: candidates.length,
      eligible: eligible.length,
      eligibleBeforeRegisteredGuard: ageEligible.length,
      reclaimedBytes: eligibleSizedBytes,
      eligiblePaths: eligible.map((e) => e.path),
      excludedRegistered: evaluations
        .filter((e) => e.registeredRoot)
        .map((e) => ({ path: e.path, registeredRoot: e.registeredRoot })),
      excludedInUse: evaluations.filter((e) => e.inUse).map((e) => e.path),
      excludedLiveScanFailed: evaluations.filter((e) => e.liveScanFailed).map((e) => e.path),
      skippedAtDeleteInUse: skippedLate,
      liveProcessScan: live ? (live.ok ? { ok: true, paths: live.paths.size } : { ok: false, error: live.error }) : null,
      guardFailureExcludedPaths: registeredGuardActive ? [] : ageEligible.map((e) => e.path),
    };
  }

  // -- /tmp unmatched agent scratch (any name, agent uid, >= N days idle) --
  {
    const live = collectLivePaths(config);
    const { candidates, excluded } = evaluateTmpUnmatched(nowMs, config, { live, registeredPaths });
    // Fail closed on registered-path lookup failure too (same rule as above).
    const eligible = registeredGuardActive ? candidates : [];
    const sized = eligible.map((c) => ({ ...c, sizeBytes: duBytes(c.path) }));
    const deleteEnabled = apply && config.TMP_UNMATCHED_DELETE;
    if (deleteEnabled && sized.length) {
      // Sizing takes minutes; re-scan live users right before deleting and
      // re-check age + in-use per entry immediately before rmSync.
      const liveNow = collectLivePaths(config);
      const cutoffMs = nowMs - config.TMP_UNMATCHED_MAX_AGE_DAYS * DAY_MS;
      for (const c of sized) {
        if (!liveNow.ok) {
          c.result = "skipped-at-delete (live-scan-failed)";
          continue;
        }
        const age = strictNewestLeafMtime(c.path, config.TMP_AGE_LSTAT || lstatSync);
        if (!age.ok || age.newestMtimeMs > cutoffMs) {
          c.result = `skipped-at-delete (${age.ok ? "fresh" : "age-walk-error"})`;
          continue;
        }
        if (isEntryInUse(c.path, liveNow.paths)) {
          c.result = "skipped-at-delete (in-use)";
          continue;
        }
        try {
          (config.TMP_RM || rmSync)(c.path, { recursive: true });
          c.result = "deleted";
        } catch (err) {
          c.result = `failed:${err.code || "ERR"}`;
        }
      }
    }
    summary.categories.tmpUnmatched = {
      maxAgeDays: config.TMP_UNMATCHED_MAX_AGE_DAYS,
      deleteEnabled: config.TMP_UNMATCHED_DELETE,
      deleted: deleteEnabled,
      liveProcessScan: live.ok ? { ok: true, paths: live.paths.size } : { ok: false, error: live.error },
      eligible: sized.length,
      deletedCount: sized.filter((c) => c.result === "deleted").length,
      reclaimedBytes: deleteEnabled
        ? sized.filter((c) => c.result === "deleted").reduce((s, c) => s + c.sizeBytes, 0)
        : sized.reduce((s, c) => s + c.sizeBytes, 0),
      candidates: sized.map((c) => ({
        path: c.path,
        sizeBytes: c.sizeBytes,
        result: c.result || null,
        ageDays: Math.max(0, Math.floor((nowMs - c.newestMtimeMs) / DAY_MS)),
      })),
      excluded,
      guardFailureExcludedPaths: registeredGuardActive ? [] : candidates.map((c) => c.path),
    };
  }

  // -- package caches (npm _cacache, pnpm store) --
  {
    const npmDir = config.NPM_CACHE_DIR;
    const pnpmDir = resolvePnpmStore(config);
    // Footprint, not "bytes freed": the trigger asks how big the caches are (unchanged). The pnpm store is hard-linked
    // into worktrees; pnpm.prunableBytes below is what `pnpm store prune` can free at most (link count 1 only).
    const npmBytes = existsSync(npmDir) ? dirFootprintBytes(npmDir) : 0;
    const pnpmBytes = existsSync(pnpmDir) ? dirFootprintBytes(pnpmDir) : 0;
    let usePercent = null;
    try {
      usePercent = checkDiskUsage(config.DISK_ALARM_PATH).usePercent;
    } catch {
      // df failure: fall back to size-only trigger
    }
    const decision = shouldPrunePkgCaches({ usePercent, totalCacheBytes: npmBytes + pnpmBytes }, config);
    const busy = isPkgManagerBusy(listProcs(), process.getuid());
    const pc = {
      npm: { path: npmDir, sizeBytes: npmBytes },
      pnpm: { path: pnpmDir, sizeBytes: pnpmBytes, prunableBytes: existsSync(pnpmDir) ? dirSizeBytes(pnpmDir) : 0 },
      usePercent,
      ...decision,
      busy,
      applied: false,
      dfFreedBytes: null,
      errors: [],
    };
    if (apply && decision.prune && !busy) {
      let before = null;
      before = fsFreeBytes(config.DISK_ALARM_PATH);
      for (const [cmd, args] of [["npm", ["cache", "clean", "--force"]], ["pnpm", ["store", "prune"]]]) {
        try {
          execFileSync(cmd, args, { stdio: "pipe", timeout: 15 * 60 * 1000 });
        } catch (err) {
          pc.errors.push(`${cmd} ${args.join(" ")}: ${err.message}`.slice(0, 300));
        }
      }
      pc.applied = true;
      { const after = fsFreeBytes(config.DISK_ALARM_PATH); if (before !== null && after !== null) pc.dfFreedBytes = after - before; }
    }
    summary.categories.pkgCaches = pc;
  }

  // -- report-only: owner decision needed (never deleted) --
  summary.ownerDecision = scanOwnerDecisionPaths(config).map((e) => ({
    path: e.path,
    sizeBytes: e.sizeBytes,
    ageDays: Math.max(0, Math.floor((nowMs - e.newestMtimeMs) / DAY_MS)),
  }));

  // -- disk alarm --
  {
    let disk;
    const measuredAt = new Date().toISOString(); // PLA-14801: time of the df reading, not the run start
    try {
      disk = checkDiskUsage(config.DISK_ALARM_PATH);
    } catch (err) {
      disk = { usePercent: null, raw: `df failed: ${err.message}` };
    }
    const alarmed = disk.usePercent !== null && disk.usePercent >= config.DISK_ALARM_THRESHOLD_PCT;
    let alarmResult = null;
    if (alarmed && apply) {
      const credential = readApiCredential(config);
      if (!credential) {
        alarmResult = { created: false, reason: "no API credential found in scoped key file" };
      } else {
        alarmResult = await fileDiskAlarmIssue({
          usePercent: disk.usePercent,
          threshold: config.DISK_ALARM_THRESHOLD_PCT,
          companyId: config.DISK_ALARM_COMPANY_ID,
          credential,
          nowMs,
          config,
        });
      }
    }
    summary.diskAlarm = {
      usePercent: disk.usePercent,
      measuredAt: disk.usePercent === null ? null : measuredAt,
      threshold: config.DISK_ALARM_THRESHOLD_PCT,
      alarmed,
      wouldFileIssue: alarmed && !apply,
      action: alarmResult,
    };
  }

  // -- refill watch (PLA-14720): REPORT-ONLY. Never deletes; --apply only files/bumps one issue. --
  {
    const rw = runRefillWatch(summary, { nowMs, measuredAtMs: Date.parse(summary.diskAlarm.measuredAt), config, usePercent: summary.diskAlarm.usePercent });
    rw.issue = null;
    if (rw.findings.length) {
      if (!apply) {
        rw.wouldFileIssue = true;
      } else {
        const credential = readApiCredential(config);
        if (!credential) {
          rw.issue = { created: false, reason: "no API credential found in scoped key file" };
        } else {
          try {
            rw.issue = await fileDiskAlarmIssue({
              usePercent: summary.diskAlarm.usePercent,
              threshold: config.DISK_ALARM_THRESHOLD_PCT,
              companyId: config.DISK_ALARM_COMPANY_ID,
              credential,
              // creation time, not the run start: the receipt day and the daily-bump day must be the day of the call (PLA-14801)
              nowMs: Date.now(),
              config,
              marker: config.REFILL_ISSUE_TITLE_MARKER,
              title: `${config.REFILL_ISSUE_TITLE_MARKER} disk can refill silently: ${rw.findings.length} finding(s) (report-only)`,
              description: refillIssueBody(rw, { usePercent: summary.diskAlarm.usePercent }),
              dailyBody: refillIssueBody(rw, { usePercent: summary.diskAlarm.usePercent }),
              priority: "medium",
              receiptFile: config.REFILL_ISSUE_RECEIPT_FILE,
            });
          } catch (err) {
            rw.issue = { created: false, reason: `issue filing failed: ${String(err.message).slice(0, 200)}` };
          }
        }
      }
    }
  }

  finishDf();
  return summary;
}

function printDf(summary) {
  if (!summary.df) return;
  console.log(formatDfDelta(summary.df.freeBefore, summary.df.freeAfter) + ` on ${summary.df.path}`);
}

function printBackups(summary) {
  const c = summary.categories;
  const verb = summary.mode === "apply" ? "deleted" : "would delete";
  console.log(
    `backups:     ${c.backups.prunedFiles}/${c.backups.totalFiles} files ${verb}, ` +
      `${bytesToHuman(c.backups.reclaimedBytes)} ${summary.mode === "apply" ? "freed" : "reclaimable"} ` +
      `(summed ${bytesToHuman(c.backups.summedBytes)}; kept ${c.backups.keptFiles}, unrecognized ${c.backups.unrecognizedFiles}, unverified ${c.backups.unverifiedFiles})`,
  );
  for (const p of c.backups.prunedPaths || []) console.log(`  ${verb}: ${p}`);
  for (const p of c.backups.unverifiedPaths || []) console.log(`  ${verb} (failed content verification): ${p}`);
}

function printRefillWatch(summary) {
  const rw = summary.refillWatch;
  if (!rw) return;
  console.log("");
  console.log("refill watch (REPORT-ONLY: nothing is deleted by these checks, with or without --apply):");
  const w = rw.work;
  console.log(
    `  ~/work dirs > ${bytesToHuman(CONFIG.REFILL_WORK_MIN_BYTES)}, idle >= ${CONFIG.REFILL_WORK_IDLE_DAYS}d, no ${CONFIG.KEEP_MARKER_NAME}: ${w.findings.length} of ${w.scanned} scanned` +
      (w.error ? ` (${w.error})` : ""),
  );
  for (const f of w.findings) console.log(`    ${f.name}  ${bytesToHuman(f.sizeBytes)}  ${f.ageDays}d idle  (${f.path})`);
  if ((w.unsized || []).length) console.log(`    size unknown (du over ${Math.round(CONFIG.REFILL_DU_TIMEOUT_MS / 60000)} min, not flagged): ${w.unsized.join(", ")}`);
  const b = rw.backups;
  console.log(
    `  backups dir: ${b.recognizedCount} recognized dumps (max ${b.maxCount}), ${bytesToHuman(b.totalBytes)} (max ${bytesToHuman(b.maxBytes)}): ` +
      (b.tooMany || b.tooBig ? "OVER" : "ok") +
      (b.error ? ` (${b.error})` : ""),
  );
  const d = rw.diskRise;
  console.log(
    d.baselinePercent === undefined
      ? `  root fs rise in 24 h: not evaluated (${d.reason})`
      : `  root fs rise in 24 h: ${d.risePoints >= 0 ? "+" : ""}${d.risePoints} points (${d.baselinePercent}% -> ${d.usePercent}%, flag at >= ${d.thresholdPoints}): ${d.flagged ? "FLAGGED" : "ok"}`,
  );
  if (rw.findings.length === 0) console.log("  no findings");
  else if (rw.wouldFileIssue) console.log(`  ${rw.findings.length} finding(s): would file/bump an issue titled "${CONFIG.REFILL_ISSUE_TITLE_MARKER} ..." (dry-run: no network call made)`);
  else if (rw.issue) {
    const a = rw.issue;
    if (a.created) console.log(`  ${rw.findings.length} finding(s): filed issue ${a.identifier} (assigned ${a.assigneeAgentId}, todo)`);
    else if (a.identifier) console.log(`  ${rw.findings.length} finding(s): open issue ${a.identifier}: reassigned=${a.reassigned} daily-comment=${a.commented}`);
    else console.log(`  ${rw.findings.length} finding(s): no issue filed: ${a.reason}`);
  }
}

export function printSummary(summary) {
  if (summary.only) {
    console.log(`host-disk-janitor: mode=${summary.mode} only=${summary.only} at ${summary.timestamp}`);
    if (summary.categories.backups) printBackups(summary);
    if (summary.categories.wtClosed) printRuleCandidates("wt-closed", summary.categories.wtClosed, summary.mode);
    if (summary.categories.paCiJobs) printRuleCandidates("pa-ci-jobs", summary.categories.paCiJobs, summary.mode);
    printSnapshot(summary);
    printDf(summary);
    if (summary.mode !== "apply") console.log("\nDry-run only. Re-run with --apply to delete/act.");
    return;
  }
  const c = summary.categories;
  const reg = summary.registeredPackagePaths || { status: "unknown", paths: [], count: 0 };
  const verb = summary.mode === "apply" ? "deleted" : "would delete";
  console.log(`host-disk-janitor: mode=${summary.mode} at ${summary.timestamp}`);
  console.log("");
  // Registered install roots first: they are the reason this run's exclusions
  // look the way they do, and the 2026-09-09 reap was invisible without them.
  if (reg.status === "ok") {
    console.log(`registered plugin package paths (DB): ${reg.count} -- never deletion-eligible`);
    for (const p of reg.paths) console.log(`  registered: ${p}`);
  } else if (reg.status === "unavailable") {
    console.log(`registered plugin package paths: LOOKUP FAILED -- worktree + /tmp pruning DISABLED this run (fail-closed)`);
    if (reg.error) console.log(`  reason: ${reg.error}`);
  } else {
    console.log(`registered plugin package paths: no data (status ${reg.status}) -- worktree + /tmp pruning DISABLED this run (fail-closed)`);
  }
  const refs = summary.referencedPaths;
  if (refs && refs.status === "ok") {
    console.log(`live references (crontab, systemd user units, routines, agents, keep-list): ${refs.count} path(s) -- never deletion-eligible`);
  } else if (refs) {
    console.log(`live references: LOOKUP FAILED -- worktree pruning DISABLED this run (fail-closed)`);
    for (const e of refs.errors || []) console.log(`  reason: ${e}`);
  }
  console.log("");
  printBackups(summary);
  console.log(
    `run-logs:    ${c.runLogs.prunedFiles}/${c.runLogs.totalFiles} files ${summary.mode === "apply" ? "deleted" : "would delete"}, ` +
      `${bytesToHuman(c.runLogs.reclaimedBytes)} ${summary.mode === "apply" ? "freed" : "reclaimable"} (kept ${c.runLogs.keptFiles})`,
  );
  for (const p of c.runLogs.prunedPaths || []) console.log(`  ${verb}: ${p}`);
  console.log(
    `worktrees:   ${c.worktrees.eligible}/${c.worktrees.totalScanned} dirs ${summary.mode === "apply" ? "deleted" : "would delete"}, ` +
      `${bytesToHuman(c.worktrees.reclaimedBytes)} ${summary.mode === "apply" ? "freed" : "reclaimable"} ` +
      `(excluded as review: ${c.worktrees.excludedReview.length}, excluded as self: ${c.worktrees.excludedSelf.length}, ` +
      `excluded as DB-registered: ${(c.worktrees.excludedRegistered || []).length}, ` +
      `excluded as referenced: ${(c.worktrees.excludedReferenced || []).length}, ` +
      `excluded by keep marker: ${(c.worktrees.excludedKeepMarker || []).length})`,
  );
  printWtChildren(summary);
  const ruleOf = new Map((c.worktrees.eligibleRules || []).map((r) => [r.path, r.rule]));
  for (const p of c.worktrees.eligiblePaths) console.log(`  ${verb}: ${p}  [rule: ${ruleOf.get(p) || "?"}]`);
  for (const r of c.worktrees.reportOnlyRules || []) console.log(`  report-only (NOT deleted; --enable-rules wt-children to delete): ${r.path}  [rule: ${r.rule}]`);
  for (const s of c.worktrees.skipped || []) console.log(`  skipped: ${s.reason}: ${s.path}`);
  for (const s of c.worktrees.skippedAtDelete || []) console.log(`  skipped at delete (${s.reason}): ${s.path}`);
  const wg = summary.worktreeGuards;
  if (wg) {
    if (wg.denylist.status !== "ok") {
      console.log(`worktree denylist: LOOKUP FAILED -- worktree pruning DISABLED this run (fail-closed)`);
      for (const e of wg.denylist.errors) console.log(`  reason: ${e}`);
    } else {
      console.log(`worktree denylist: ${wg.denylist.count} live-runtime path(s) -- never deletion-eligible; allowlist: ${wg.allowlist.count}; registered git worktrees: ${wg.registry.count}`);
    }
    for (const e of [...wg.registry.errors, ...wg.allowlist.errors]) console.log(`  note: ${e}`);
  }
  if (c.agentCheckouts) {
    const a = c.agentCheckouts;
    console.log(`agent-checkouts: ${a.eligible}/${a.totalScanned} ${summary.mode === "apply" ? "deleted" : "would delete"}, ${bytesToHuman(a.reclaimedBytes)} (eligible before cap: ${a.eligibleBeforeCap} = ${bytesToHuman(a.eligibleBeforeCapBytes)}, kept size ${bytesToHuman(a.reviewBytes)}, too new: ${a.tooNew}, kept dirty/unpushed: ${a.review.length})`);
    for (const p of a.eligiblePaths) console.log(`  ${verb}: ${p}`);
    for (const r of a.review) console.log(`  KEPT ${r.state} dirty=${r.dirtyCount} ${bytesToHuman(r.sizeBytes)} ${r.ageDays}d: ${r.path}`);
    const g = c.gearCamera;
    console.log(`gear-camera: ${g.eligible} stale entries, ${bytesToHuman(g.reclaimedBytes)}`);
    for (const p of g.eligiblePaths) console.log(`  ${verb}: ${p}`);
  }
  for (const e of c.worktrees.excludedRegistered || []) {
    console.log(`  excluded (registered package path root: ${e.registeredRoot}): ${e.path}`);
  }
  for (const e of c.worktrees.excludedReferenced || []) {
    console.log(`  excluded (referenced by ${e.source}): ${e.path}`);
  }
  for (const p of c.worktrees.excludedKeepMarker || []) {
    console.log(`  excluded (keep marker ${CONFIG.KEEP_MARKER_NAME}): ${p}`);
  }
  for (const p of c.worktrees.guardFailureExcludedPaths || []) {
    console.log(`  excluded (registered-path lookup failed): ${p}`);
  }
  for (const p of c.worktrees.referenceGuardFailureExcludedPaths || []) {
    console.log(`  excluded (live-reference lookup failed): ${p}`);
  }
  if (c.worktrees.registrationPrune) {
    const rp = c.worktrees.registrationPrune;
    console.log(`             git worktree prune: ${rp.pruned} stale registration(s) cleared (${rp.before} -> ${rp.after})`);
  }
  console.log(
    `tmp scratch: ${c.tmpScratch.eligible}/${c.tmpScratch.totalScanned} entries ${summary.mode === "apply" ? "deleted" : "would delete"}, ` +
      `${bytesToHuman(c.tmpScratch.reclaimedBytes)} ${summary.mode === "apply" ? "freed" : "reclaimable"}`,
  );
  for (const p of c.tmpScratch.eligiblePaths) console.log(`  ${verb}: ${p}`);
  for (const e of c.tmpScratch.excludedRegistered || []) {
    console.log(`  excluded (registered package path root: ${e.registeredRoot}): ${e.path}`);
  }
  for (const p of c.tmpScratch.excludedInUse || []) {
    console.log(`  excluded (in use by a live process): ${p}`);
  }
  for (const p of c.tmpScratch.excludedLiveScanFailed || []) {
    console.log(`  excluded (live-process scan failed): ${p}`);
  }
  for (const p of c.tmpScratch.skippedAtDeleteInUse || []) {
    console.log(`  skipped at delete (in use or live re-scan failed): ${p}`);
  }
  for (const p of c.tmpScratch.guardFailureExcludedPaths || []) {
    console.log(`  excluded (registered-path lookup failed): ${p}`);
  }
  {
    const u = c.tmpUnmatched;
    const act = u.deleted ? "deleted" : "candidates";
    const verbU = u.deleted ? "deleted" : "would delete";
    console.log(
      `tmp unmatched (>=${u.maxAgeDays}d idle, agent uid): ${u.deleted ? `${u.deletedCount}/${u.eligible}` : u.eligible} ${act}, ${bytesToHuman(u.reclaimedBytes)} ` +
        `${u.deleted ? "freed" : "reclaimable"}` +
        (u.deleteEnabled ? "" : " [REPORT-ONLY: deletion gate PLA_JANITOR_TMP_UNMATCHED_DELETE=1 is off]"),
    );
    if (!u.liveProcessScan.ok) console.log(`  live-process scan FAILED -- category fail-closed: ${u.liveProcessScan.error}`);
    for (const e of u.candidates) {
      console.log(`  ${u.deleted ? e.result : u.deleteEnabled ? verbU : "candidate"}: ${e.path}  ${bytesToHuman(e.sizeBytes)}  ${e.ageDays}d`);
    }
    const counts = {};
    for (const e of u.excluded) counts[e.reason] = (counts[e.reason] || 0) + 1;
    console.log(`  excluded: ${Object.entries(counts).map(([k, v]) => `${k}=${v}`).join(", ") || "none"}`);
    for (const e of u.excluded) {
      console.log(`  excluded (${e.reason}): ${e.path}`);
    }
  }
  if (summary.ownerDecision && summary.ownerDecision.length) {
    console.log(`owner decision needed (report-only, never deleted):`);
    for (const e of summary.ownerDecision) console.log(`  ${e.path}  ${bytesToHuman(e.sizeBytes)}  ${e.ageDays}d`);
  }
  {
    const k = c.pkgCaches;
    const verdict = !k.prune ? "below threshold" : k.busy ? "SKIPPED (npm/pnpm process running)" : summary.mode === "apply" ? "pruned" : "would prune";
    console.log(
      `pkg caches:  npm ${bytesToHuman(k.npm.sizeBytes)} (${k.npm.path}), pnpm ${bytesToHuman(k.pnpm.sizeBytes)} (${k.pnpm.path}) -- ${verdict} ` +
        `(disk ${k.usePercent ?? "?"}% >= ${CONFIG.PKG_CACHE_DISK_PCT}%: ${k.diskHit}, size > ${bytesToHuman(CONFIG.PKG_CACHE_MAX_BYTES)}: ${k.sizeHit})`,
    );
    if (k.applied) console.log(`             real df delta: ${k.dfFreedBytes === null ? "unknown" : bytesToHuman(k.dfFreedBytes)} freed${k.errors.length ? `; errors: ${k.errors.join(" | ")}` : ""}`);
  }
  if (c.wtClosed) printRuleCandidates("wt-closed", c.wtClosed, summary.mode);
  if (c.paCiJobs) printRuleCandidates("pa-ci-jobs", c.paCiJobs, summary.mode);
  console.log("");
  const d = summary.diskAlarm;
  if (d.usePercent === null) {
    console.log(`disk alarm:  could not read disk usage`);
  } else if (d.alarmed) {
    console.log(`disk alarm:  ALARM -- ${d.usePercent}% used (threshold ${d.threshold}%)`);
    if (d.wouldFileIssue) {
      console.log(`             would file an issue titled "${CONFIG.DISK_ALARM_ISSUE_TITLE_MARKER} host disk usage at ${d.usePercent}% (threshold ${d.threshold}%)" (dry-run: no network call made)`);
    } else if (d.action) {
      const a = d.action;
      if (a.created) console.log(`             filed issue ${a.identifier} (assigned ${a.assigneeAgentId}, todo)`);
      else if (a.identifier) {
        console.log(
          `             open alarm ${a.identifier}: reassigned=${a.reassigned} daily-comment=${a.commented}` +
            (a.reassignError ? ` reassignError=${a.reassignError}` : "") +
            (a.commentError ? ` commentError=${a.commentError}` : ""),
        );
      } else console.log(`             no issue filed: ${a.reason}`);
    }
  } else {
    console.log(`disk alarm:  OK -- ${d.usePercent}% used (threshold ${d.threshold}%)`);
  }
  printRefillWatch(summary);
  printDf(summary);
  if (summary.mode !== "apply") {
    console.log("");
    console.log("Dry-run only. Re-run with --apply to delete/act.");
  }
}

function isMainModule() {
  return process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
}

if (isMainModule()) {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`host-disk-janitor: ${err.message}`);
    process.exit(2);
  }
  const { apply, json, only, paCiJobsDays, enableRules } = args;
  const runConfig = paCiJobsDays ? { ...CONFIG, PA_CI_JOBS_MAX_AGE_DAYS: paCiJobsDays } : CONFIG;
  const summary = await run({ apply, only, enableRules, config: runConfig });
  if (json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    printSummary(summary);
  }
  // PLA-14720: one root-fs sample per run (hourly --only=backups runs included)
  // is the baseline of the 24 h rise check. State file only; best effort.
  try {
    recordDiskSample(CONFIG, Date.now(), checkDiskUsage(CONFIG.DISK_ALARM_PATH).usePercent);
  } catch {
    // df failed: no sample this run
  }
  try {
    mkdirSync(CONFIG.STATE_DIR, { recursive: true });
    // --only runs write their own state file so the liveness watchdog keeps
    // tracking the full daily run via last-run.json.
    writeFileSync(path.join(CONFIG.STATE_DIR, only ? `last-run-${only.replace(/[^A-Za-z0-9-]+/g, "_")}.json` : "last-run.json"), JSON.stringify(summary, null, 2));
  } catch {
    // Observability is best-effort; never fail the run over a state-file write.
  }
}
