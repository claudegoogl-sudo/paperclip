# host-disk-janitor

Nightly retention for this host: backup dumps, run-logs, stale `~/work/*` and
`~/pla<N>*` worktrees, and `/tmp` agent scratch. Entry point:
`scripts/host-disk-janitor.mjs` (dry-run by default; `--apply` deletes).
Tests: `node --test scripts/host-disk-janitor.test.mjs` (sandbox only).

## What is never deleted (worktree category)

A `~/work/*` / `~/pla<N>*` directory is deletion-eligible only if it is not a
git repo (or a clean, pushed repo) AND its newest file is older than 30 days.
Even then it is kept when any of these hold:

| Guard | Source | Log line |
|---|---|---|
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

**Fail closed:** if the plugin registry or ANY live-reference source cannot be
read, the worktree category deletes nothing that run and prints
`live references: LOOKUP FAILED` with the reason.

## Keeping something the scan cannot see

```bash
# one dir
touch ~/work/my-tool/.janitor-keep
# or a central list: one absolute path per line, '#' comments, '~/' allowed
mkdir -p ~/.config/host-disk-janitor
echo "$HOME/work/my-tool" >> ~/.config/host-disk-janitor/keep.txt
```

Check the effect with a dry-run: `node scripts/host-disk-janitor.mjs`.

## Other rules (reconciled with the deployed copy, PLA-14639)

| Rule | Behavior |
|---|---|
| Backups | Keeps the newest 6 hourly dumps (`BACKUPS_KEEP_HOURLY`; a dump is about 1 GB), then the daily and weekly tiers. `--only=backups` runs only this rule (hourly cron) and writes `last-run-backups.json`, so the liveness watchdog keeps tracking `last-run.json`. Freed space = inodes whose last link is deleted (hardlinks count once). |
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
