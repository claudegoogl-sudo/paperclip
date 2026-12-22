# host-disk-janitor

Nightly retention for this host: backup dumps, run-logs, stale `~/work/*` and
`~/pla<N>*` worktrees, and `/tmp` agent scratch. Entry point:
`scripts/host-disk-janitor.mjs` (dry-run by default; `--apply` deletes).
Tests: `node --test scripts/host-disk-janitor.test.mjs` (sandbox only).

## What is never deleted (worktree category)

The worktree category is **default-deny**. A `~/work/*` / `~/pla<N>*` directory
is deletion-eligible only if ALL of these hold:

1. It is a clean git checkout whose HEAD is pushed (a `not-a-repo` directory is
   **never** eligible, however old: `skipped: not-a-repo`).
2. Its newest file is older than 30 days.
3. It is a **registered git worktree** (`git worktree list` of the object store,
   `WORKTREE_OBJECT_STORE_DIR`, plus `PLA_JANITOR_EXTRA_STORES`) or it is on the
   explicit allowlist `~/.config/host-disk-janitor/delete-allowlist.txt` (one
   absolute path per line; exact match; missing file = empty). A plain clone that
   is not a registered worktree is kept: `skipped: unregistered-clone`.
   A worktree locked with `git worktree lock` counts as NOT registered, and the
   lock also beats an allowlist line: `skipped: locked-worktree`. Unlock it
   (`git worktree unlock <dir>`) to let the janitor reclaim it.
4. It is not on the live-runtime denylist (below).

With `--apply` every deleted path is logged with the rule that allowed it:
`deleted: <dir>  [rule: registered-git-worktree (store <dir>)]` or `[rule: allowlist]`.
The rules are re-checked immediately before each delete, against guards
reloaded for the delete step (denylist, `adapter-plugins.json`, allowlist and
worktree registry; the run-start snapshot can be minutes old after sizing). If
the denylist cannot be reloaded then, nothing is deleted:
`skipped at delete (denylist-reload-failed)`.

Even then it is kept when any of these hold:

| Guard | Source | Log line |
|---|---|---|
| Live-runtime denylist | built-in `~/work/paperclip-adapter-prime-local`, `~/work/prime-agent-patched`; `~/.config/host-disk-janitor/denylist.txt`; every `localPath` (and absolute `packageName`) in `~/.paperclip/adapter-plugins.json` | `skipped: denylist (<source>: <path>)` |
| Registered plugin install | `plugins.package_path` (embedded Postgres) | `excluded (registered package path root: ...)` |
| Live reference | `crontab -l` | `excluded (referenced by crontab): <dir>` |
| Live reference | `~/.config/systemd/user/*.service`, `*.timer` (`ExecStart*`, `WorkingDirectory`, `EnvironmentFile`; `%h` = `$HOME`) | `excluded (referenced by systemd <unit>): <dir>` |
| Live reference | non-archived `routines` (title + description) | `excluded (referenced by routine <id>): <dir>` |
| Live reference | non-terminated `agents.adapter_config` (every string value) | `excluded (referenced by agent <name>): <dir>` |
| Keep-list file | `~/.config/host-disk-janitor/keep.txt` | `excluded (referenced by keep-list ...): <dir>` |
| Keep marker | a `.janitor-keep` file inside the dir | `excluded (keep marker .janitor-keep): <dir>` |

"Referenced" means the referenced path is at, inside, or contains the dir.
References at or above a scan root (for example an agent `cwd` of `$HOME`)
are ignored, because they would shield everything.

**Denylist file format:** one absolute path per line, `#` comments, `~/` allowed.
A relative path is an error (fail closed). So is any glob character
(`*`, `?`, `[`, `]`): entries are literal paths, a `foo-*` line would protect
nothing, so the whole denylist is reported unavailable and nothing is deleted.
A denylist entry at, inside, or
containing a candidate keeps the candidate (symlinks are resolved).

**Fail closed:** if the denylist file or `adapter-plugins.json` is missing,
unreadable or malformed (`worktree denylist: LOOKUP FAILED`), or the plugin
registry or ANY live-reference source cannot be read, the worktree category deletes nothing that run and prints
`live references: LOOKUP FAILED` with the reason.

## Keeping something the scan cannot see

```bash
# one dir
touch ~/work/my-tool/.janitor-keep
# or a central list: one absolute path per line, '#' comments, '~/' allowed
mkdir -p ~/.config/host-disk-janitor
echo "$HOME/work/my-tool" >> ~/.config/host-disk-janitor/keep.txt
```

To let the janitor delete a plain clone that is not a registered worktree, add
its absolute path to `~/.config/host-disk-janitor/delete-allowlist.txt`.
To protect a live runtime path, add it to `~/.config/host-disk-janitor/denylist.txt`.

Check the effect with a dry-run: `node scripts/host-disk-janitor.mjs`.

## Other rules (reconciled with the deployed copy, PLA-14639)

| Rule | Behavior |
|---|---|
| Backups | Keeps the newest 6 dumps ("hourly", `BACKUPS_KEEP_HOURLY`) plus the newest dump of each of the last 3 calendar days that have no dump in the hourly window (`BACKUPS_KEEP_DAILY`). Weekly is off (`BACKUPS_KEEP_WEEKLY` 0). At most 9 files; a day is never kept twice (PLA-14720). `.partial`, `.sql`, unrecognized names and unverified archives never take a slot. `--only=backups` runs only this rule (hourly cron) and writes `last-run-backups.json`, so the liveness watchdog keeps tracking `last-run.json`. Freed space = inodes whose last link is deleted (hardlinks count once). |
| Refill watch | REPORT-ONLY, in the full daily run. Never deletes, with or without `--apply`. Reports (1) `~/work` top-level dirs over 5 GB, idle 3+ days, with no `.janitor-keep`; (2) more than 9 recognized backup dumps, or more than 14 GB of backups; (3) root fs use up 5+ points in 24 h (samples in `~/.paperclip/host-disk-janitor/disk-samples.json`, written by every run). With `--apply` and at least one finding it files or bumps at most one `[host-disk-refill-watch]` issue per day (same path as `[host-disk-alarm]`). A receipt file `refill-issue-receipt.json` in the state dir records the UTC day of the last created issue, so closing the issue and rerunning `--apply` the same day does not create a second one. The first rise check after an install seeds its baseline from `last-run.json` only when that file has `diskAlarm.measuredAt` (the time of the df reading, not the run start). `du` runs at nice 19 / ionice idle, 20 min limit per dir. `~/work/wt` is skipped here and sized child by child (PLA-15113, below). |
| `/tmp/pv-*` | Test roots of `run-vitest-stable.mjs`. Deleted after 24 hours, unless a live process uses the dir (cwd, root, mmap or open fd). If the live-process scan fails, nothing is deleted (PLA-13758). |
| Agent checkouts | `cop*_wt` and `pla*` checkouts under `instances/default/workspaces/*` and `~/.paperclip-worktrees/*`, idle 14+ days. Any dirty file or unpushed commit keeps the checkout. Deletes only if `~/.config/host-disk-janitor/agent-checkouts.enabled` exists. Cap: 5 GB per run (PLA-10159). |
| gear-camera-app | Stale children of `test-builds/` and `.cache/` only, same guards and byte cap. |
| Closed-issue dirs (`wt-closed`, PLA-14947) | Direct subdirs of `~/work/wt` named `<ISSUE-KEY>...` (regex `^[A-Z]+-\d+`). Deleted only when ALL hold: the issue is `done` or `cancelled`; `git status --porcelain` is empty (untracked counts); `git stash list` is empty for a standalone clone (`.git` is a directory: the dir owns its stash, so a stash keeps it). A linked worktree (`.git` is a file) ignores the repo-wide stash of the shared object store, because deleting the dir cannot delete a stash entry (PLA-14957); HEAD is on a remote branch; the newest file (not `.git`) is older than 3 days (`WT_CLOSED_MIN_AGE_DAYS`); no denylist / live-reference / keep-marker / DB-registered / locked-worktree hit. Names without a key, non-directories and symlinks are kept. Unknown issue, lookup error, any other status or any failing git command keeps the dir (fail closed). After a delete the object store gets `git worktree prune`. |
| `pa-ci/jobs` age rule (`pa-ci-jobs`, PLA-14947) | Direct subdirs of `~/work/pa-ci/jobs` whose newest file is older than 7 days (`PA_CI_JOBS_MAX_AGE_DAYS`, or `--pa-ci-jobs-days N`). A job that looks running is kept: a `pid`/`*.pid` file with a live process, a `status` file that says `running`, or any file newer than 1 hour. `~/work/pa-ci/repo` and everything else in `~/work/pa-ci` is never touched. |
| Alarm credential | Scoped key file `~/.paperclip/keys/janitor.key` (raw token; override `PLA_JANITOR_KEY_FILE`). Missing, empty or malformed file: no alarm, no fallback to `auth.json` (PLA-11601). |
| Disk report | Every run prints `df delta: free A -> B (+C real)` (statvfs), so reported and real freed space can be compared. |

## Closed-issue dirs and pa-ci jobs (PLA-14947)

Two rules added for disk pressure (decision PLA-14944, option B). Both are part of the full run and can run alone:

```bash
node scripts/host-disk-janitor.mjs --only wt-closed,pa-ci-jobs            # dry-run (default)
node scripts/host-disk-janitor.mjs --only wt-closed,pa-ci-jobs --json     # machine-readable
node scripts/host-disk-janitor.mjs --only wt-closed,pa-ci-jobs --apply    # ops only, first live apply
node scripts/host-disk-janitor.mjs --only pa-ci-jobs --pa-ci-jobs-days 3  # tighter age for one run
```

`--only` takes a comma list of `backups`, `wt-closed`, `pa-ci-jobs`, `snapshot` (`--only=a,b` also works). A run with `--only` writes `last-run-<modes>.json`, not `last-run.json`.

**Issue status source (rule `wt-closed`).** `auth.json` is never read. Order:

1. `PLA_JANITOR_ISSUE_STATUS_FILE` = a JSON map `{"PLA-123":"done","PLA-124":"in_progress"}`. A key that is not in the map is `status-unknown` (KEEP). An unreadable file skips the rule.
2. No file, but `PAPERCLIP_API_URL` and `PAPERCLIP_API_KEY` are in the environment: one `GET <url>/api/issues/<KEY>` per distinct key (10 s timeout; any error = `status-unknown`). The key is read from the environment only and is never printed, logged or stored.
3. Neither: the rule prints `skipped: no status source` and deletes nothing.

Build the file from the API with a read-only key, for example one `GET /api/issues/<KEY>` per directory key found in `~/work/wt`.

**Output.** Every direct entry of each root is listed (text and `--json`) with `path`, `sizeBytes`, `sizeHuman`, `action` (`DELETE` or `KEEP`) and `reason`, then one totals line per rule (`would delete N, would free X`; with `--apply`: `deleted N, freed X`). Sizes come from `du` and can be higher than the real df gain when files are hardlinked (pnpm store). Check the `df delta` line.

| Reason | Meaning |
|---|---|
| `closed-issue+clean+pushed` | DELETE (rule 1, standalone clone) |
| `closed-issue+clean+pushed(shared-stash-ignored)` | DELETE (rule 1, linked worktree; the shared repo stash is not touched) |
| `age>7d` | DELETE (rule 2) |
| `no-issue-key`, `not-a-directory`, `symlink(not-followed)` | name or type not in scope |
| `status-unknown`, `open-issue(status=...)` | issue not known / not closed |
| `young(<3d)`, `young(<7d)` | newest file too new |
| `dirty`, `stash` (standalone clone with its own stash only), `unpushed`, `not-a-repo`, `git-error(...)` | checkout not provably safe |
| `denylist(...)`, `referenced(...)`, `keep-marker`, `db-registered`, `locked-worktree`, `self`, `guard-unavailable(...)` | same guards as the 30-day worktree rule |
| `running(pid-alive/status-file/recent-activity)` | pa-ci job looks live |
| `outside-root`, `protected-path(...)` | realpath guard |

**Hard guards (code, tested).** A candidate is refused unless its realpath is strictly inside `~/work/wt` (rule 1) or `~/work/pa-ci/jobs` (rule 2). Symlinks are listed and never followed; removing a directory that contains a symlink removes the link, not the target. A candidate that overlaps `instances/default/{workspaces,db,data,backups,projects}` or `~/work/pa-ci/repo` is refused. Each delete re-checks the whole decision (and reloads denylist and worktree registry) right before `rmSync`. The existing 30-day rule skips `~/work/wt` and `~/work/pa-ci` themselves (`protected-root`), even if they were clean, old and allowlisted git checkouts.

## wt children, size streak, /tmp scratch, nightly snapshot (PLA-15113)

Decision on the PLA-15107 disk audit: `~/work/wt` held 56-61 GiB (98 dirs, about 3-4 GB each, mostly `node_modules`) and the janitor never looked inside it.

**1. `~/work/wt` children are a second worktree root.** Every direct child dir of `~/work/wt` is judged by the same default-deny rule as `~/work/*` (section "What is never deleted"): registered git worktree (or allowlist), clean, HEAD pushed, not live-referenced, not denylisted, no `.janitor-keep`. Two differences, both stricter or explicit:

- The idle limit is 14 days (`WT_CHILD_MAX_AGE_DAYS`), not 30. "Idle" = no file newer than 14 days anywhere in the dir (`.git` excluded; `node_modules` counts).
- Any untracked, not ignored file keeps the dir (`skipped: untracked-files`). A deleted worktree loses untracked files; they are in no remote. The `~/work/*` rule ignores untracked files; this one does not.

A shared stash of the object store does not keep a worktree (same reasoning as PLA-14957). The container `~/work/wt` itself stays `protected-root`. A reference (agent cwd, cron line) AT `~/work/wt` does not shield every child; a reference inside one child shields that child. Non-repo dirs, dirty, unpushed, unregistered, referenced and young dirs are never deleted. The `wt-closed` rule (above) stays separate and can also delete a dir; both are default-deny and idempotent.

**2. Per-child size and the "size unknown" finding.** Each child is sized with its own niced `du` (`WT_CHILD_DU_TIMEOUT_MS`, 5 min; whole run `WT_CHILD_DU_BUDGET_MS`, 45 min; children not reached count as unknown). Text and `--json` (`wtChildren`) list every child with `sizeHuman`, `CANDIDATE`/`KEEP`, the reason, the total and the candidate count. The same sizes give the reclaim estimate of the worktree category (no JS file walk of `node_modules`). The refill watch no longer runs one `du` over the whole `~/work/wt`. A child whose size is unknown on 2 runs on different days in a row (`WT_CHILD_UNKNOWN_NIGHTS`) becomes a refill-watch finding: `~/work/wt/<name>: size unknown on 2 nights in a row`. The counter is in `~/.paperclip/host-disk-janitor/wt-child-sizes.json`. Only `--apply` runs write it; a dry-run shows the count it would have. A known size resets it; a second run on the same UTC day is not a second night.

**3. `/tmp` scratch.** `qa*`, `f8*` and `sync-*` dirs join the `tmpScratch` category with a 3 day idle limit (like `pv-*`, a dir that a live process uses is kept; no live-process scan = nothing deleted). Other `/tmp` rules are unchanged (30 d patterns, `pv-*` 24 h, unmatched 14 d).

**4. Nightly top-dirs snapshot.** Own mode, run after the 02:00 run (cron line in the install notes):

```bash
node scripts/host-disk-janitor.mjs --only=snapshot --apply   # nice/ionice are applied inside the script
node scripts/host-disk-janitor.mjs --only=snapshot           # dry-run: writes the same two files (state dir only)
```

It runs `du -x -B1 --max-depth=N` at nice 19 / ionice idle on non-overlapping roots (`SNAPSHOT_ROOTS`: `~/work`, `~/.paperclip` (depth 3), `~/.paperclip-worktrees`, `~/.prime`, `~/.local`, `~/.cache`, `~/backups`, `~/jukebox`, `~/android-sdk`, `/tmp`; 40 min per root). Files in `~/.paperclip/host-disk-janitor/topdirs/`: `topdirs-YYYY-MM-DD.json` (every path with bytes and its root) and `topdirs-diff-YYYY-MM-DD.json` (changes of 10 MiB or more against the newest earlier day, biggest first, kinds `changed`/`new`/`gone`). A root that timed out or failed is marked in the snapshot and left out of the diff (it is not reported as deleted). A rerun on the same UTC day overwrites that day's files. Files older than 14 days are removed. The script prints the top 20 changes. The snapshot never deletes anything.

## Deploying

The repo copy is the source of truth. Nothing edits `/home/paperclip/scripts/host-disk-janitor*.mjs` by hand.
After a merge, ops copies the files from the merged commit and checks the digest:

```bash
git -C <checkout> show <merge-sha>:scripts/host-disk-janitor.mjs | sha256sum
sha256sum /home/paperclip/scripts/host-disk-janitor.mjs   # must match
```

The same applies to `host-disk-janitor-watch.mjs` (alarm key `PAPERCLIP_ALARM_KEY` or `alarm.env`, PLA-9666; no auto-close).
