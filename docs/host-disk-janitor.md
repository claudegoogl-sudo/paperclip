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
4. It is not on the live-runtime denylist (below).

With `--apply` every deleted path is logged with the rule that allowed it:
`deleted: <dir>  [rule: registered-git-worktree (store <dir>)]` or `[rule: allowlist]`.
The rules are re-checked immediately before each delete.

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
A relative path is an error (fail closed). A denylist entry at, inside, or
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
