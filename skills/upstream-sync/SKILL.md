---
name: upstream-sync
description: >
  Keep claudegoogl-sudo/paperclip in sync with paperclipai/paperclip releases.
  Use when a scheduled routine wakes you to apply an upstream release, when a
  sync PR needs manual triage, or when bootstrapping/repairing the routine's
  state file.
---

# Upstream Sync

Pulls upstream `paperclipai/paperclip` releases into the
`claudegoogl-sudo/paperclip` fork. The cron registration (1st and 3rd Monday,
routine b6161951) lives outside this skill.

> **Direction matters.** This is the inverse of `release_via_fork_install_request`:
> we pull upstream changes inward, then merge them on the fork after Security
> review, and the install flows through the existing fork-install flow.

## 1. Where things live

| Artifact | Path |
|---|---|
| Sync-tick entrypoint | `scripts/upstream-sync.mjs` |
| Trivial conflict resolver | `scripts/resolve-trivial-sync-conflicts.mjs` |
| PR body formatter | `scripts/format-sync-pr-body.mjs` |
| Plugin-activation soak | `scripts/plugin-activation-soak.mjs` |
| Routine state (lastSyncedTag, ETag) | `.paperclip/upstream-sync.json` |
| CI gate | `.github/workflows/pr.yml` (must be green before merge) |

The fork has two remotes:

- `origin` → `claudegoogl-sudo/paperclip` (push destination)
- `upstream` → `paperclipai/paperclip` (read-only source)

If `upstream` is missing on a fresh checkout, add it:

```bash
git remote add upstream https://github.com/paperclipai/paperclip.git
```

**Run in a fresh worktree of `origin/master`, never the shared checkout.** The shared checkout can be dirty and stale (it once reported `v2026.707.0` while master had `v2026.1023.0`). The script reads the baseline from `origin/master`, prints `{"baseline":{tag,sha,sourceRef}}`, and refuses to run if the local state file disagrees.

```bash
git fetch origin master && git worktree add /tmp/upstream-sync-tick origin/master
cd /tmp/upstream-sync-tick && node scripts/upstream-sync.mjs ; cd - && git worktree remove --force /tmp/upstream-sync-tick
```

## 2. Waking the routine manually

```bash
# safe — read-only, no branch/PR side effects
node scripts/upstream-sync.mjs --dry-run

# full tick — fetches upstream, may create sync/upstream-<tag>, push, open draft PR
GITHUB_TOKEN=<fork-scoped-PAT> node scripts/upstream-sync.mjs
```

A successful dry-run against an unchanged upstream prints:

```
no-op: still at <tag>
```

The scheduled cron invokes the non-dry-run form on the 1st and 3rd Monday
(`17 5 1-7,15-21 * 1` UTC; Paperclip cron needs day-of-month AND day-of-week to
match). Upstream ships a stable tag about every 12 days, and a sync takes
several days, so a weekly tick often fired while a sync was still in flight.
A tick is a no-op while a sync PR (branch `sync/v*` or `sync/upstream-*`) is open on the fork or a sync
escalation issue is open. For an urgent upstream security fix, run the routine
by hand.

Upstream stable tags are snapshots of upstream master plus a few side commits
(release notes, test tweaks); a newer tag does not contain the older one. Use a
plain `git merge <tag>` (git's own merge base is correct). Count conflicts with
`git merge-tree --write-tree --name-only origin/master <tag>`. If more than one
tag is new, merge the newest one.

## 3. Conflict buckets

When `git merge upstream/<tag>` reports conflicts,
`resolve-trivial-sync-conflicts.mjs` runs first. It only touches an allow-list:

1. **`pnpm-lock.yaml`** — take theirs, then `pnpm install --no-frozen-lockfile`
   to regenerate a lockfile genuinely owned by the sync branch.
   The fork's `pr.yml` lockfile-block carves out only `chore/refresh-lockfile`,
   not sync branches, so the lockfile change must look authored by this branch.
   The regen is skipped (with a `LOCKFILE-REGEN-SKIPPED` line, resolver exit 2)
   when a manifest pnpm parses at install time (`package.json`,
   `pnpm-workspace.yaml`) is still conflicted — installing then would crash
   with `ERR_PNPM_JSON_PARSE` instead of escalating. The lockfile stays
   staged-as-theirs for the conflict train to re-resolve explicitly.
2. **`CHANGELOG*`** — concatenate upstream + fork sides with a divider; never
   prefer one.
3. **`docs/**.md`, `README*`** — take theirs when both sides only added prose
   (no deletions on either side). Upstream is canonical for prose docs.

### 3a. Protected fork deltas — `.github/workflows/release.yml`

`.github/workflows/` conflicts always route to the `escalation` bucket, so a
release.yml delta must be re-applied by hand. One delta is **load-bearing** and
must survive every sync:

- `verify_canary` stays **push-triggered** and calls the reusable
  `./.github/workflows/release-verify.yml` for `github.sha`.
- `publish_canary` keeps the upstream gate
  `github.repository == 'paperclipai/paperclip'` so the fork never publishes an
  npm canary.

Upstream `verify_canary` (#13233) instead gates on
`github.repository == 'paperclipai/paperclip'` and delegates to
`scripts/cloud-source-verification.mjs`, which has no verdict on the fork.
Merging that form leaves every push-to-master Release run with all jobs
skipped, so a fork master push gets no conclusive verification — this is
exactly what happened on the v2026.1005.0 sync and left master HEAD unverified.

`.github/workflows/fork-master-verify-guard.yml` runs
`scripts/fork-release/check-fork-master-verify.mjs` on every PR/push that
touches `release.yml` and **fails** when the delta is missing. A sync PR that
drops it cannot merge until the delta is restored; the guard is the durable
enforcement, not this prose.

Everything else stays with conflict markers and routes into one of three
buckets in the routine's escalation report:

| Bucket | When | Action |
|---|---|---|
| `clean` | No conflicts after resolver | Routine opens a draft PR. |
| `reviewable` | ≤ 5 files unresolved, no `.github/`/`Dockerfile`/`docker/` involved | Routine emits `{tag, unresolvedFiles, bucket: "reviewable"}` JSON on stdout and exits non-zero; the calling agent files a small follow-up issue with the JSON quoted. |
| `escalation` | Anything touching infra (`.github/`, `Dockerfile`, `docker/`) or > 5 unresolved files | Routine emits the same JSON with `bucket: "escalation"`; the calling agent escalates to CTO immediately and does not retry on the same tag. |

The routine never retries the same upstream tag silently — once a sync attempt
is escalated, only an explicit human-driven re-run (after the conflict is
addressed) should advance `.paperclip/upstream-sync.json`.

## 4. State file

`.paperclip/upstream-sync.json` is the durable cursor. Required shape:

```json
{
  "lastSyncedTag": "v2026.428.0",
  "lastSyncedSha": "<commit sha at or past upstream tag>",
  "lastSyncedAt": "ISO-8601",
  "etag": "W/\"...\"",
  "lastCheckedAt": "ISO-8601",
  "pendingPrUrl": null,
  "lastConflictBuckets": { "clean": 1, "reviewable": 0, "escalation": 0 }
}
```

- `etag` is the value the routine sends as `If-None-Match` to the upstream
  `releases/latest` endpoint. A 304 round-trips with the same ETag and the
  routine exits 0 with `no-op: still at <tag>`.
- `lastSyncedTag` is a defense-in-depth check: even if the ETag has rotated
  but `tag_name` is unchanged, the routine refreshes the ETag and exits 0.
- `pendingPrUrl` carries the draft PR URL between the merge commit and the
  Security review and merge, so a re-run can detect "PR already open for this tag" and
  skip re-creating it. (Sibling B will wire the dedup; the scaffold leaves
  the slot.)

## 5. Where escalations land

| Trigger | Destination |
|---|---|
| `escalation` bucket from the routine | New child issue under the sync routine's parent task, board-visible, includes JSON report verbatim and the upstream tag |
| `reviewable` bucket from the routine | Same parent task, labelled for the calling agent to handle inline |
| PR CI failure on `pr.yml` | Treated as P0 per `public_pr_ci_clean_gate`; fix or close before requesting Security review |
| Upstream API 5xx | Routine exits non-zero with the body; retry on next tick is fine |

**Dedupe (one open escalation per tag).** Every escalation report carries
`dedupeKey: "upstream-sync:<tag>"`. Put that line in the escalation issue
description. Before you file a new issue, search the open issues of the company
for the key (or for the tag in an open sync issue). If one is open, do not file
a second one and do not comment again unless the bucket or the file count
changed; the tick is then a no-op for the board. File a new issue only for a
new tag, or after the old one is closed.

**In-flight guard (no-op).** Before it does any branch, push or PR work, the
script checks two things. If either is true it prints one line
(`no-op: open sync PR ...` or `no-op: open sync escalation ...`), exits 0, and
files nothing:
1. An open PR on the fork whose head starts with `sync/` (any tag, slice, staged
   branch or fix). Needs `GITHUB_TOKEN`.
2. An open sync escalation issue (status `todo`, `in_progress`, `in_review` or
   `blocked`): the title starts with `Upstream sync `, or the title or description
   carries `upstream-sync:v20YY.N.N`. The routine's own tick issue does not count.
   Needs `PAPERCLIP_API_URL`, `PAPERCLIP_API_KEY`, `PAPERCLIP_COMPANY_ID` (set for
   an agent run). Without them the check is skipped. `--dry-run` prints
   `would no-op: <reason>` instead of acting.
So a sync line in progress is never started twice. Close the sync issue and the
PR (or merge them) to let the next tick run.

**Cursor.** The tick derives `lastSyncedTag` from git: the newest release tag
(`v20YY.N.N`, no `-fork`/`-beta`) that is merged into `origin/master`
(`git tag --merged`). Do not use merge-base with `upstream/master`: upstream
cuts release tags on side branches, so that merge-base is older than a tag the
fork already holds (PLA-14540: v2026.1106.0 reported while v2026.1117.0 was
merged by PR #740). For the conflict list of a later tag use an explicit base:
`git merge-tree --write-tree --name-only --merge-base=<last synced tag> origin/master <tag>`.
`git merge` picks the older merge-base and over-reports conflicts.


## 5b. Plugin-activation soak gate

After a clean merge, **before** advancing state or pushing, the tick runs a
plugin-activation soak (`scripts/plugin-activation-soak.mjs` via
`runActivationSoakGate`). Root cause: CAD went `error` on the v525
cut (`Package root not found for plugin "platform.cad"`) because it had been
installed from a `/tmp` source dir that the host recorded as `packagePath`
without copying; systemd-tmpfiles swept the dir and the next restart could not
re-resolve the package root. klipper has the same latent defect.

The soak boots an **isolated** host (`local_trusted`, loopback, embedded
PostgreSQL in a throwaway `--data-dir` — never `~/.paperclip`), installs CAD
and klipper from their release tarballs (extracted to a **persistent** staging
dir, never `/tmp`), and asserts each reaches `status: "ready"` with a
non-ephemeral `packagePath`. Any non-ready plugin, or a `packagePath` under a
swept location, fails the tick (no PR opened).

```bash
# stand-alone (what the gate shells out to):
SOAK_CAD_TARBALL=/path/to/platform-paperclip-plugin-cad-<v>.tgz \
SOAK_KLIPPER_TARBALL=/path/to/platform-paperclip-klipper-<v>.tgz \
  node scripts/plugin-activation-soak.mjs --json

# skip for a tick that runs the soak elsewhere (loud, never silent):
PAPERCLIP_SYNC_SKIP_SOAK=1 node scripts/upstream-sync.mjs
```

The soak prerequisites (a built `server/dist/index.js` and the release
tarballs) come from the surrounding build/release step. If they are missing the
soak exits non-zero and the gate aborts the tick — a missing soak is treated as
a failure, never a silent pass.

## 6. Security-gated landing

The routine never merges before both gates pass. The gates are green CI and
a SecurityEngineer review. No operator approval card is needed. The PR stays
fork-only; never open a PR against `paperclipai/*`.

1. Agent posts the PR URL on the sync routine's parent task, with the dry-run
   output as evidence.
2. SecurityEngineer reviews the PR. CI on `pr.yml` must be green.
   Before the PR is opened, bump `UPSTREAM_SYNC_BASE` in `.github/workflows/pr.yml`
   to the commit of the upstream tag the branch re-lands (`git ls-remote upstream
   refs/tags/<tag>`). A stale base makes `check-no-internal-ids.mjs` diff the
   whole old range (over 64 MB, so it crashes). Branch names `sync/upstream-<tag>`
   and `sync/<tag>` (for example `sync/v2026.1117.0`) both select sync mode in `pr.yml` and
   `check-pr-migration-order.mjs`.
3. When both gates pass, merge into `claudegoogl-sudo/paperclip:master`
   through the normal merge queue.
4. Verify the landing. The PR state must be `MERGED`, and
   `git merge-base --is-ancestor <sha> origin/master` must succeed. Do not
   report landed on the merge command's exit code alone.
5. Post one comment that starts with `[[operator-deliver]]` and ends with the
   footer `— <Agent> · <ISSUE-KEY>`. It holds three blocks: Install, Verify,
   and Rollback. Each block has one command, with no backslashes and no
   multi-line commands. These Telegram commands are the safety layer if the
   merge goes wrong.
6. Install on this instance still follows `release_via_fork_install_request`.
   This rule does not change the plugin-release or host-install gates.

## 7. Common failure modes

- **`upstream` remote missing** → add it (`git remote add upstream …`); the
  routine assumes it is already configured.
- **State file drift** (e.g. someone hand-edited a tag) → re-bootstrap by
  setting `lastSyncedTag` to the tag of `git merge-base origin/master upstream/master`
  and clearing `etag`/`pendingPrUrl`. The next tick will fetch fresh.
- **`pnpm install` fails during lockfile regen** → leave the resolver's
  output in place, mark the bucket `escalation`, and surface the install log
  in the escalation issue.
- **PR create returns 422** → almost always "branch already exists with an
  open PR". Re-use `pendingPrUrl` from state instead of force-creating.
