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
| Refill watch | REPORT-ONLY, in the full daily run. Never deletes, with or without `--apply`. Reports (1) `~/work` top-level dirs over 5 GB, idle 3+ days, with no `.janitor-keep`; (2) more than 9 recognized backup dumps, or more than 14 GB of backups; (3) root fs use up 5+ points in 24 h (samples in `~/.paperclip/host-disk-janitor/disk-samples.json`, written by every run). With `--apply` and at least one finding it files or bumps at most one `[host-disk-refill-watch]` issue per day (same path as `[host-disk-alarm]`). A receipt file `refill-issue-receipt.json` in the state dir records the UTC day of the last created issue, so closing the issue and rerunning `--apply` the same day does not create a second one. The first rise check after an install seeds its baseline from `last-run.json` only when that file has `diskAlarm.measuredAt` (the time of the df reading, not the run start). Sizes are link-aware and run at nice 19 / ionice idle, 20 min limit per dir. `~/work/wt` is skipped here and sized child by child (PLA-15113, below). |
| `/tmp/pv-*` | Test roots of `run-vitest-stable.mjs`. Deleted after 24 hours, unless a live process uses the dir (cwd, root, mmap or open fd). If the live-process scan fails, nothing is deleted (PLA-13758). |
| Agent checkouts | `cop*_wt` and `pla*` checkouts under `instances/default/workspaces/*` and `~/.paperclip-worktrees/*`, idle 14+ days. Any dirty file or unpushed commit keeps the checkout. Deletes only if `~/.config/host-disk-janitor/agent-checkouts.enabled` exists. Cap: 5 GB per run (PLA-10159). |
| gear-camera-app | Stale children of `test-builds/` and `.cache/` only, same guards and byte cap. |
| Closed-issue worktrees (`wt-closed`, PLA-14947, tightened by PLA-15140) | Direct entries of `~/work/wt` named `PLA-<n>` or `PLA-<n>-<suffix>` (regex `^PLA-\d+(-[A-Za-z0-9._-]+)?$` on the whole name, PLA-15149; `PLA-12b`, `PLA-1.bak`, `ABC-5-x` are KEEP `no-issue-key`). A directory is deleted only when ALL hold: (1) it is a REGISTERED, unlocked git worktree of the object store (`git worktree list`); a standalone clone, a dir without `.git`, a loose file or a name without a key is KEEP and only reported (PLA-15149: reason `unverifiable(no-git)` for a dir without `.git`, `unverifiable(broken-git-pointer)` or `unverifiable(git-unreadable)` for a `.git` link that cannot be followed, `not-a-registered-worktree` for a readable repo the store does not list); (2) the issue is `done` or `cancelled` and was closed 7 days ago or more (`WT_CLOSED_MIN_CLOSED_DAYS`, from the API `completedAt` / `cancelledAt`; an unknown issue, an API error or a missing close date is KEEP); (3) `git status --porcelain` is empty (untracked files count) and no merge / rebase / cherry-pick / revert / bisect is in progress (`MERGE_HEAD`, `CHERRY_PICK_HEAD`, `REVERT_HEAD`, `REBASE_HEAD`, `BISECT_LOG`, `rebase-merge/`, `rebase-apply/`, `sequencer/`); (4) HEAD is contained in a remote branch (`git branch -r --contains HEAD`) AFTER `git fetch --all --prune --no-tags --no-write-fetch-head` of the object store (PLA-15149; once per store per phase, timeout `WT_FETCH_TIMEOUT_MS` = 5 min; any failure = KEEP `fetch-failed`). The fetch only updates `refs/remotes/*` (a cache): no tag, no local branch, no checkout, no auto gc. It is also done in a dry-run. Reason: a remote branch deleted after a squash merge still "contains" HEAD in a stale local ref; (4b, PLA-15147) the worktree holds no IGNORED file that is not regenerable build output: `git status --porcelain -z --ignored` is read (nested and top-level paths) and the first ignored path outside `CONFIG.WT_CLOSED_IGNORED_ALLOW` makes it KEEP with reason `ignored-files(<path>)` (default-deny, any git error is KEEP; the command passes `--untracked-files=normal`, so a `status.showUntrackedFiles=no` git config cannot hide files; `git worktree remove` would delete ignored files without asking). Allowed: a path component equal to `node_modules`, `dist`, `build`, `target`, `.turbo`, `.next`, `coverage`, `.cache`, `ui-dist`, or a file name matching `*.tsbuildinfo`. An ignored dir that git lists collapsed (`notes/`) is checked by its own name; (4c, PLA-15147) `<dir>/.git` leads to `<store>/.git/worktrees/<name>` of the registered store (`gitdir-not-registered` otherwise); (5) no denylist / DB-registered / live-reference (crontab, systemd unit, routine, agent) / `.janitor-keep` hit, no live process uses it (cwd, root, mmap, open fd, docker mount; a failed OR missing scan keeps everything), no RECENT job names it (PLA-15149: a `pa-job` meta `<work>/pa-jobs/*.meta` whose start or log is newer than `WT_JOB_REF_RECENT_MS` = 24 h, searched in its `cmd` text and in script files named there by absolute path; a pa-ci job dir `<work>/pa-ci/jobs/*` with a file newer than that, searched in its small files and matched by issue number in its NAME, `ab3-15088-pr` keeps `PLA-15088*`; a path match needs a name boundary, so `wt/PLA-1-a` does not keep `PLA-1-ab`; reason `in-use(pa-job <name>)` / `in-use(pa-ci job <name>)`; an unreadable job dir = `job-scan-failed` = every dir KEEP, a missing dir = no jobs), and its newest file (not `.git`) is older than 3 days (`WT_CLOSED_MIN_AGE_DAYS`). The shared stash of the object store does not keep a worktree (PLA-14957). Removal is `git worktree remove <dir>` WITHOUT `--force` (git refuses a dirty or locked tree; there is no `rm` fallback), then `git worktree prune`. At most 20 worktrees per run (`WT_CLOSED_MAX_DELETE_PER_RUN`); the rest wait for the next run. Right before the delete loop the denylist, DB-registered paths, live references and the worktree registry are loaded again (PLA-15147; a reload that fails deletes nothing), and each dir is re-evaluated with them and a fresh live scan. EVERY row is sized (PLA-15149): a DELETE row with `WT_SIZE_TIMEOUT_MS`, a KEEP row with its own `du` under `WT_CHILD_DU_TIMEOUT_MS`; the KEEP rows share `WT_CHILD_DU_BUDGET_MS` (45 min), rows after that are `unknown`. `would free` counts DELETE rows only; the total line and `--json` `totals.keptBytes` / `keptHuman` / `keptSizeUnknown` show the rest. |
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

**Opt-in delete (PLA-15134).** `wt-closed` and `pa-ci-jobs` delete only when named. A full run (cron, `--apply`, no `--only`) lists their candidates and deletes none of them: the text output says `report-only` and `--json` has `categories.<rule>.reportOnly`. Ways to opt in: `--only wt-closed,pa-ci-jobs --apply` (a named rule), or `--apply --enable-rules wt-closed,pa-ci-jobs` on a full run (one or both names; a typo or another rule name exits 2). `--enable-rules` without `--apply` is still a dry-run. Backups, worktrees, /tmp, agent checkouts and package caches keep their old behaviour. The `<work>/wt` children scan (category `worktrees`, rule `registered-git-worktree`, PLA-15113) is opt-in the same way, as `--enable-rules wt-children` (no `--only` mode): without it its candidates are report-only lines (`worktrees.reportOnlyPaths` in `--json`), not counted as `would delete`, in dry-run and `--apply` alike. The old worktree roots keep their behaviour. A cron line that adds `--enable-rules` is a board decision.

**Which rule to enable for `~/work/wt` (PLA-15140).** `wt-closed` is the retention rule for `~/work/wt`: it looks at the issue state, a 7-day closed age, untracked files, half-done git operations, live processes, and removes with `git worktree remove` (no `--force`). `wt-children` (PLA-15113) only looks at idle time (14 days) and tracked edits, so it is the weaker rule over the same directory. Enable at most `wt-closed`; leave `wt-children` off. The cron line that enables it is a board decision:

```
0 2 * * * /usr/bin/node /home/paperclip/scripts/host-disk-janitor.mjs --apply --enable-rules wt-closed >> ...host-disk-janitor.log 2>&1
```

Before the first enabled run, do the dry-run (`node scripts/host-disk-janitor.mjs --only wt-closed`) and check three things: the `issue status source` line shows `resolved` > 0 (else the janitor key cannot read issues), no dir you want to keep is a `DELETE` line, and a `.janitor-keep` file exists in any worktree you need. (v4, PLA-15149) The dry-run runs `git fetch --all --prune` in the object store of every dir that reaches the pushed check, so it needs network and may update `refs/remotes/*` there; it changes no tag, local branch or worktree. A KEEP line `fetch-failed` means the remote could not be read.

`--only` takes a comma list of `backups`, `wt-closed`, `pa-ci-jobs`, `snapshot` (`--only=a,b` also works). A run with `--only` writes `last-run-<modes>.json`, not `last-run.json`.

**Issue status source (rule `wt-closed`).** `auth.json` is never read. Order:

1. `PLA_JANITOR_ISSUE_STATUS_FILE` = a JSON map `{"PLA-123":{"status":"done","closedAt":"2026-12-01T10:00:00Z"},"PLA-124":{"status":"in_progress"}}`. A key that is not in the map is `status-unknown` (KEEP). A plain string (`"PLA-123":"done"`) has no close date, so the 7-day rule keeps the dir (`closed-date-unknown`). An unreadable file skips the rule.
2. No file, but `PAPERCLIP_API_URL` and `PAPERCLIP_API_KEY` are in the environment: one `GET <url>/api/issues/<KEY>` per distinct key (10 s timeout; any error = `status-unknown`). The close date is `completedAt` (done) or `cancelledAt` (cancelled). The key is read from the environment only and is never printed, logged or stored.
3. (PLA-15140) No file and no env pair, as in the cron line: the scoped janitor key file `~/.paperclip/keys/janitor.key` (the file the disk alarm uses; base URL `PAPERCLIP_RUNTIME_API_URL`, default `http://localhost:3100`). The key needs permission to read issues of the company.
4. None of these: the rule prints `skipped: no status source` and deletes nothing.

The text output prints `issue status source: ...; lookups N, resolved N, unknown N, HTTP errors {...}`. If lookups were made and NONE returned a status, a `WARN: 0 of N issue lookups returned a status` line is added (a key without issue read permission or a wrong URL makes every dir `status-unknown`). The rule then deletes nothing, but it says so.

**Output.** Every direct entry of each root is listed (text and `--json`) with `path`, `sizeBytes`, `sizeHuman`, `action` (`DELETE` or `KEEP`) and `reason`, then one totals line per rule (`would delete N, would free X`; with `--apply`: `deleted N, freed X`). Sizes are link-aware (PLA-15134): they count the bytes a delete really frees. A file with link count 1 counts. A file with more links counts only when ALL its links are inside the dir (then once). A file linked from outside (pnpm store hard links, link counts 23-47) counts nothing; `du` counted it in every worktree. Still check the `df delta` line (open-but-deleted files pin space).

| Reason | Meaning |
|---|---|
| `closed-issue(<status> <date>)+clean+pushed+registered-worktree` | DELETE (rule 1) |
| `age>7d` | DELETE (rule 2) |
| `no-issue-key`, `not-a-directory`, `symlink(not-followed)` | name or type not in scope |
| `status-unknown`, `open-issue(status=...)`, `closed-date-unknown`, `closed-recently(<7d)` | issue not known / not closed / not closed long enough |
| `not-a-registered-worktree`, `not-a-linked-worktree` | not a git worktree of the object store (standalone clone, plain dir) |
| `operation-in-progress(MERGE_HEAD ...)` | a merge, rebase, cherry-pick, revert or bisect is half done |
| `in-use(live process)`, `live-process-scan-failed` | a live process uses the dir / the scan failed |
| `young(<3d)`, `young(<7d)` | newest file too new |
| `dirty`, `unpushed`, `not-a-repo`, `git-error(...)` | checkout not provably safe |
| `denylist(...)`, `referenced(...)`, `keep-marker`, `db-registered`, `locked-worktree`, `self`, `guard-unavailable(...)` | same guards as the 30-day worktree rule |
| `running(pid-alive/status-file/recent-activity)` | pa-ci job looks live |
| `outside-root`, `protected-path(...)` | realpath guard |

**Hard guards (code, tested).** A candidate is refused unless its realpath is strictly inside `~/work/wt` (rule 1) or `~/work/pa-ci/jobs` (rule 2). Symlinks are listed and never followed; removing a directory that contains a symlink removes the link, not the target. A candidate that overlaps `instances/default/{workspaces,db,data,backups,projects}` or `~/work/pa-ci/repo` is refused. Each delete re-checks the whole decision (a fresh issue lookup, live-process scan, denylist and worktree registry) right before `git worktree remove`. The existing 30-day rule skips `~/work/wt` and `~/work/pa-ci` themselves (`protected-root`), even if they were clean, old and allowlisted git checkouts.

## wt children, size streak, /tmp scratch, nightly snapshot (PLA-15113)

Decision on the PLA-15107 disk audit: `~/work/wt` held 56-61 GiB (98 dirs, about 3-4 GB each, mostly `node_modules`) and the janitor never looked inside it.

**1. `~/work/wt` children are a second worktree root.** Every direct child dir of `~/work/wt` is judged by the same default-deny rule as `~/work/*` (section "What is never deleted"): registered git worktree (or allowlist), clean, HEAD pushed, not live-referenced, not denylisted, no `.janitor-keep`. Two differences, both stricter or explicit:

- The idle limit is 14 days (`WT_CHILD_MAX_AGE_DAYS`), not 30. "Idle" = no file newer than 14 days anywhere in the dir (`.git` excluded; `node_modules` counts).
- Any untracked, not ignored file keeps the dir (`skipped: untracked-files`). A deleted worktree loses untracked files; they are in no remote. The `~/work/*` rule ignores untracked files; this one does not.

A shared stash of the object store does not keep a worktree (same reasoning as PLA-14957). The container `~/work/wt` itself stays `protected-root`. A reference (agent cwd, cron line) AT `~/work/wt` does not shield every child; a reference inside one child shields that child. Non-repo dirs, dirty, unpushed, unregistered, referenced and young dirs are never deleted. The `wt-closed` rule (above) stays separate and can also delete a dir; both are default-deny and idempotent.

**2. Per-child size and the "size unknown" finding.** Each child is sized with its own niced link-aware `find` (PLA-15134: hard-linked files shared with other paths are not counted; `du` is no longer used for any decision) (`WT_CHILD_DU_TIMEOUT_MS`, 5 min; whole run `WT_CHILD_DU_BUDGET_MS`, 45 min; children not reached count as unknown). Text and `--json` (`wtChildren`) list every child with `sizeHuman`, `CANDIDATE`/`KEEP`, the reason, the total and the candidate count. The same sizes give the reclaim estimate of the worktree category (no JS file walk of `node_modules`). The refill watch no longer runs one `du` over the whole `~/work/wt`. A child whose size is unknown on 2 runs on different days in a row (`WT_CHILD_UNKNOWN_NIGHTS`) becomes a refill-watch finding: `~/work/wt/<name>: size unknown on 2 nights in a row`. The counter is in `~/.paperclip/host-disk-janitor/wt-child-sizes.json`. Only `--apply` runs write it; a dry-run shows the count it would have. A known size resets it; a second run on the same UTC day is not a second night.

**3. `/tmp` scratch.** `qa*`, `f8*` and `sync-*` dirs join the `tmpScratch` category with a 3 day idle limit (like `pv-*`, a dir that a live process uses is kept; no live-process scan = nothing deleted). Other `/tmp` rules are unchanged (30 d patterns, `pv-*` 24 h, unmatched 14 d).

**4. Nightly top-dirs snapshot.** Own mode, run after the 02:00 run (cron line in the install notes):

```bash
node scripts/host-disk-janitor.mjs --only=snapshot --apply   # nice/ionice are applied inside the script
node scripts/host-disk-janitor.mjs --only=snapshot           # dry-run: writes the same two files (state dir only)
```

It measures to depth N at nice 19 / ionice idle (PLA-15134: a link-aware walk, same one-filesystem rule as `du -x`; files hard-linked from outside the dir count nothing, so the pnpm store `~/.local/share/pnpm/store` itself shows only its unshared files, and each root records `sharedBytes` = hard-linked bytes left out; a parent is the sum of its children plus its own files, so a link shared by two sibling dirs counts in neither) on non-overlapping roots (`SNAPSHOT_ROOTS`: `~/work`, `~/.paperclip` (depth 3), `~/.paperclip-worktrees`, `~/.prime`, `~/.local`, `~/.cache`, `~/backups`, `~/jukebox`, `~/android-sdk`, `/tmp`; 40 min per root). Files in `~/.paperclip/host-disk-janitor/topdirs/`: `topdirs-YYYY-MM-DD.json` (every path with bytes and its root) and `topdirs-diff-YYYY-MM-DD.json` (changes of 10 MiB or more against the newest earlier day, biggest first, kinds `changed`/`new`/`gone`). A root that timed out or failed is marked in the snapshot and left out of the diff (it is not reported as deleted). A rerun on the same UTC day overwrites that day's files. Files older than 14 days are removed. The script prints the top 20 changes. The snapshot never deletes anything.

## Deploying

The repo copy is the source of truth. Nothing edits `/home/paperclip/scripts/host-disk-janitor*.mjs` by hand.
After a merge, ops copies the files from the merged commit and checks the digest:

```bash
git -C <checkout> show <merge-sha>:scripts/host-disk-janitor.mjs | sha256sum
sha256sum /home/paperclip/scripts/host-disk-janitor.mjs   # must match
```

The same applies to `host-disk-janitor-watch.mjs` (alarm key `PAPERCLIP_ALARM_KEY` or `alarm.env`, PLA-9666; no auto-close).
