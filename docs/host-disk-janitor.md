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
| Refill watch | REPORT-ONLY, in the full daily run. Never deletes, with or without `--apply`. Reports (1) `~/work` top-level dirs over 5 GB, idle 3+ days, with no `.janitor-keep`; (2) more than 9 recognized backup dumps, or more than 14 GB of backups; (3) root fs use up 5+ points in 24 h (samples in `~/.paperclip/host-disk-janitor/disk-samples.json`, written by every run). With `--apply` and at least one finding it files or bumps at most one `[host-disk-refill-watch]` issue per day (same path as `[host-disk-alarm]`). A receipt file `refill-issue-receipt.json` in the state dir records the UTC day of the last created issue, so closing the issue and rerunning `--apply` the same day does not create a second one. The first rise check after an install seeds its baseline from `last-run.json` only when that file has `diskAlarm.measuredAt` (the time of the df reading, not the run start). `du` runs at nice 19 / ionice idle, 20 min limit per dir. |
| `/tmp/pv-*` | Test roots of `run-vitest-stable.mjs`. Deleted after 24 hours, unless a live process uses the dir (cwd, root, mmap or open fd). If the live-process scan fails, nothing is deleted (PLA-13758). |
| Agent checkouts | `cop*_wt` and `pla*` checkouts under `instances/default/workspaces/*` and `~/.paperclip-worktrees/*`, idle 14+ days. Any dirty file or unpushed commit keeps the checkout. Deletes only if `~/.config/host-disk-janitor/agent-checkouts.enabled` exists. Cap: 5 GB per run (PLA-10159). |
| gear-camera-app | Stale children of `test-builds/` and `.cache/` only, same guards and byte cap. |
| Alarm credential | Scoped key file `~/.paperclip/keys/janitor.key` (raw token; override `PLA_JANITOR_KEY_FILE`). Missing, empty or malformed file: no alarm, no fallback to `auth.json` (PLA-11601). |
| Disk report | Every run prints `df delta: free A -> B (+C real)` (statvfs), so reported and real freed space can be compared. |

## Deploying

The repo copy is the source of truth. Nothing edits `/home/paperclip/scripts/host-disk-janitor*.mjs` by hand.
After a merge, ops copies the files from the merged commit and checks the digest:

```bash
git -C <checkout> show <merge-sha>:scripts/host-disk-janitor.mjs | sha256sum
sha256sum /home/paperclip/scripts/host-disk-janitor.mjs   # must match
```

The same applies to `host-disk-janitor-watch.mjs` (alarm key `PAPERCLIP_ALARM_KEY` or `alarm.env`, PLA-9666; no auto-close).
