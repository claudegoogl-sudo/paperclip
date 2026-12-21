#!/usr/bin/env node
/**
 * upstream-sync.mjs
 *
 * Sync-tick entrypoint for the upstream-sync routine
 * (claudegoogl-sudo/paperclip ← paperclipai/paperclip). See
 * skills/upstream-sync/SKILL.md for the wider workflow.
 *
 * One tick:
 *   1. Load .paperclip/upstream-sync.json (state).
 *   2. GET https://api.github.com/repos/paperclipai/paperclip/releases/latest
 *      with If-None-Match: <state.etag>. On 304 → "no-op: still at <tag>".
 *   3. On 200: if tag_name === state.lastSyncedTag, refresh ETag and exit 0.
 *   3a. In-flight guard: no-op (exit 0, one line) while an open `sync/*` PR or an
 *      open sync escalation issue exists (PLA-14540).
 *   3b. Idempotency: before any branch/push/PR work, no-op if a sync
 *      PR for <tag> is already open on the fork. The state file only advances
 *      when a sync PR *merges* (board-gated), so every tick between "opened"
 *      and "merged" lands here again for the same tag — a re-run must converge,
 *      not crash on a non-fast-forward push or a 422 "already exists". A stale
 *      remote branch with no open PR is likewise left as-is for manual review.
 *   4. Otherwise: git fetch upstream, branch sync/upstream-<tag> off
 *      origin/master, merge upstream/<tag> --no-ff. On conflicts, invoke
 *      scripts/resolve-trivial-sync-conflicts.mjs; if anything is still
 *      unresolved, emit a JSON escalation report on stdout and exit non-zero.
 *   5. On clean merge: rewrite state file, commit, push, open a draft PR
 *      against claudegoogl-sudo/paperclip:master with the body produced by
 *      scripts/format-sync-pr-body.mjs.
 *
 * Side-effects (network, branch creation, push, PR create) only run when
 * --dry-run is absent. --dry-run still hits the GitHub API (read-only) and
 * is safe to run by hand at any time.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const UPSTREAM_OWNER = "paperclipai";
const UPSTREAM_REPO = "paperclip";
const FORK_OWNER = "claudegoogl-sudo";
const FORK_REPO = "paperclip";
const FORK_BASE_BRANCH = "master";
const UPSTREAM_REMOTE = "upstream";
const FORK_REMOTE = "origin";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const stateFile = path.join(repoRoot, ".paperclip", "upstream-sync.json");

const args = new Set(process.argv.slice(2));
const dryRun = args.has("--dry-run");

const STATE_PATH_IN_REPO = ".paperclip/upstream-sync.json";

const RELEASE_TAG_RE = /^v20\d{2}\.\d+\.\d+$/;

// Numeric compare of `v<year>.<MMDD>.<patch>`. A plain string sort puts
// v2026.831.1 after v2026.1023.0, so compare the segments as numbers.
function compareReleaseTags(a, b) {
  const pa = a.slice(1).split(".").map(Number);
  const pb = b.slice(1).split(".").map(Number);
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

/**
 * Newest upstream RELEASE tag whose commit is an ancestor of `ref`
 * (`git tag --merged`). Filter: the name must be `v20YY.N.N`, which drops fork
 * tags (`v2026.1112.1-fork.77`) and prerelease/beta tags (`-beta.1`, `-rc.1`).
 * Throws when none is found, so a sync never runs from a guessed cursor.
 *
 * Why not `git describe`, and why not merge-base(fork, upstream/master):
 * upstream cuts release tags on side branches that are not ancestors of
 * upstream/master. Fork master holds such a tag after a tag merge (PR #740,
 * v2026.1117.0), but merge-base(fork, upstream/master) is still an older
 * master commit, and `describe` from it answers v2026.1106.0. Asking "which
 * tags are merged into the fork" does not depend on upstream/master at all.
 */
function newestMergedReleaseTag(ref, gitFn = git) {
  let out = "";
  try {
    out = gitFn(["tag", "--merged", ref, "--list", "v20*"]);
  } catch {
    out = "";
  }
  const tags = out
    .split("\n")
    .map((t) => t.trim())
    .filter((t) => RELEASE_TAG_RE.test(t))
    .sort(compareReleaseTags);
  if (tags.length === 0) {
    throw new Error(`no upstream release tag merged into ${ref}; refusing to sync`);
  }
  return tags[tags.length - 1];
}

/**
 * Derive the sync baseline from git, not from the state file: the newest
 * upstream release tag merged into origin/master. A hand merge therefore moves
 * the cursor by itself. The state file only supplies the ETag / lastCheckedAt
 * cache. `gitFn` is injectable for tests.
 */
function loadBaseline(gitFn = git) {
  const ref = `${FORK_REMOTE}/${FORK_BASE_BRANCH}`;
  gitFn(["fetch", FORK_REMOTE, FORK_BASE_BRANCH]);
  gitFn(["fetch", UPSTREAM_REMOTE, FORK_BASE_BRANCH, "--tags"]);
  const sha = gitFn(["rev-parse", ref]);
  const tag = newestMergedReleaseTag(ref, gitFn);
  const tagSha = gitFn(["rev-parse", `${tag}^{commit}`]);
  const state = JSON.parse(gitFn(["show", `${ref}:${STATE_PATH_IN_REPO}`]));
  return {
    state: { ...state, lastSyncedTag: tag, lastSyncedSha: tagSha },
    baseline: { tag, sha: tagSha, sourceRef: ref, sourceRefSha: sha },
  };
}

function readState() {
  const { state, baseline } = loadBaseline();
  console.log(JSON.stringify({ baseline }));
  return state;
}

function writeState(next) {
  writeFileSync(stateFile, `${JSON.stringify(next, null, 2)}\n`);
}

function git(args, opts = {}) {
  return execFileSync("git", args, { cwd: repoRoot, encoding: "utf8", ...opts }).trim();
}

async function fetchLatestRelease(etag) {
  const headers = {
    "User-Agent": `${FORK_OWNER}-upstream-sync`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (etag) headers["If-None-Match"] = etag;
  if (process.env.GITHUB_TOKEN) headers["Authorization"] = `Bearer ${process.env.GITHUB_TOKEN}`;

  const res = await fetch(`https://api.github.com/repos/${UPSTREAM_OWNER}/${UPSTREAM_REPO}/releases/latest`, {
    headers,
  });

  if (res.status === 304) return { status: 304, etag, release: null };
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`upstream releases/latest ${res.status}: ${body.slice(0, 400)}`);
  }
  const release = await res.json();
  return { status: res.status, etag: res.headers.get("etag"), release };
}

function runConflictResolver() {
  try {
    execFileSync("node", [path.join("scripts", "resolve-trivial-sync-conflicts.mjs")], {
      cwd: repoRoot,
      stdio: "inherit",
    });
  } catch (err) {
    // resolver may legitimately exit non-zero when files remain unresolved;
    // we re-check via `git diff --name-only --diff-filter=U` below.
    if (err && typeof err.status === "number" && err.status !== 0) {
      // fall through; unresolved check is authoritative
    } else {
      throw err;
    }
  }
}

function unresolvedFiles() {
  const out = git(["diff", "--name-only", "--diff-filter=U"]);
  return out ? out.split("\n").filter(Boolean) : [];
}

// Stable key for one escalation per upstream tag. The calling agent puts this
// line into the escalation issue and, before it files a new one, looks for an
// open issue that already carries it (skills/upstream-sync/SKILL.md section 5).
function syncDedupeKey(tag) {
  return `upstream-sync:${tag}`;
}

function bucketFor(files) {
  // "reviewable" = small/scoped, e.g. up to 5 files and no infra/.github changes.
  if (files.length === 0) return "clean";
  const touchesInfra = files.some(
    (f) => f.startsWith(".github/") || f === "Dockerfile" || f.startsWith("docker/"),
  );
  if (touchesInfra || files.length > 5) return "escalation";
  return "reviewable";
}

// A merge between two lines with no shared commit aborts with this message and
// produces ZERO conflicted files, so the conflict-count path treats it as a
// "clean" merge and then crashes at `git commit`. Detect it explicitly.
function isUnrelatedHistoriesError(stderr) {
  return /unrelated histories/i.test(String(stderr ?? ""));
}

// The escalation report emitted when a tag cannot be merged for a structural
// reason (no common ancestor). Same shape as the conflict-escalation report,
// with an explicit reason so the board can distinguish it from a normal
// too-big-to-auto-resolve escalation. `unresolvedFiles` is "N/A" because the
// merge never produced a working tree to inspect.
function unrelatedHistoriesReport(tag) {
  return {
    tag,
    bucket: "escalation",
    reason: "unrelated-histories",
    dedupeKey: syncDedupeKey(tag),
    unresolvedFiles: "N/A (no common ancestor between fork master and upstream tag)",
  };
}

// `git merge-base <base> <ref>` exits non-zero (throwing through our `git`
// helper) when the two commits share no ancestor. Normalize that — and an empty
// stdout — to "" so callers can treat "no common ancestor" as one condition.
function mergeBaseOrEmpty(base, ref, gitImpl = git) {
  try {
    return gitImpl(["merge-base", base, ref]);
  } catch {
    return "";
  }
}

/**
 * Attempt the upstream merge, classifying the outcome so `main` can route a
 * structurally-impossible merge to a clean exit-2 escalation instead of
 * crashing at `git commit`.
 *
 * Two independent signals route to escalation (acceptance #1): an empty
 * merge-base *before* the merge, and a `merge --no-ff` that aborts with
 * "unrelated histories". Neither relies on the conflicted-file count, which is
 * zero in exactly this case. On the stderr path the started merge is aborted so
 * the working tree is left clean (acceptance #2).
 *
 * @returns {{ escalate: true, exitCode: 2, report: object }
 *          | { escalate: false, mergeFailed: boolean }}
 */
function classifyMerge({ tag, base, git: gitImpl = git }) {
  if (mergeBaseOrEmpty(base, `refs/tags/${tag}`, gitImpl) === "") {
    return { escalate: true, exitCode: 2, report: unrelatedHistoriesReport(tag) };
  }
  try {
    // `tag` is a release tag fetched into refs/tags/ by `git fetch upstream --tags`,
    // not a branch — `${UPSTREAM_REMOTE}/${tag}` would resolve to a non-existent
    // remote-tracking ref and abort the merge ("not something we can merge").
    gitImpl(["merge", "--no-ff", "-m", `sync(upstream): ${tag}`, `refs/tags/${tag}`]);
    return { escalate: false, mergeFailed: false };
  } catch (err) {
    if (isUnrelatedHistoriesError(err?.stderr)) {
      // Leave the working tree clean; there is no merge to keep.
      try {
        gitImpl(["merge", "--abort"]);
      } catch {
        // no merge in progress (e.g. git refused before touching the tree)
      }
      return { escalate: true, exitCode: 2, report: unrelatedHistoriesReport(tag) };
    }
    return { escalate: false, mergeFailed: true };
  }
}

// Pure selection: given the array returned by the pulls list endpoint, pick the
// open PR whose head is our sync branch on the fork. GitHub's `head` filter is
// already scoped, but we re-check defensively (state + ref + fork owner).
// Matches the base branch or a fold round `<branch>-r<digits>`.
function isSyncHeadRef(ref, branch) {
  if (typeof ref !== "string") return false;
  if (ref === branch) return true;
  if (!ref.startsWith(`${branch}-r`)) return false;
  return /^\d+$/.test(ref.slice(branch.length + 2));
}

function pickOpenSyncPr(prs, branch) {
  if (!Array.isArray(prs)) return null;
  return (
    prs.find(
      (pr) =>
        pr &&
        pr.state === "open" &&
        pr.head &&
        isSyncHeadRef(pr.head.ref, branch) &&
        (!pr.head.repo || !pr.head.repo.owner || pr.head.repo.owner.login === FORK_OWNER),
    ) ?? null
  );
}

// Fetch the open PRs against the fork base branch. Returns null without a
// token (we cannot query; the PR-create step is itself token-gated). `fetchImpl`
// is injectable for unit tests.
async function fetchOpenPulls({ token, fetchImpl }) {
  if (!token) return null;
  const url =
    `https://api.github.com/repos/${FORK_OWNER}/${FORK_REPO}/pulls` +
    `?base=${FORK_BASE_BRANCH}&state=open&per_page=100`;
  const res = await fetchImpl(url, {
    headers: {
      "User-Agent": `${FORK_OWNER}-upstream-sync`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      Authorization: `Bearer ${token}`,
    },
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`pulls query ${res.status}: ${body.slice(0, 400)}`);
  }
  return res.json();
}

// Query the fork for an already-open sync PR for this branch. Returns the PR
// object or null. Without a token we can't query, so we return null and let the
// caller proceed.
async function findOpenSyncPr(branch, { token = process.env.GITHUB_TOKEN, fetchImpl = fetch } = {}) {
  const prs = await fetchOpenPulls({ token, fetchImpl });
  return prs ? pickOpenSyncPr(prs, branch) : null;
}

// Pure selection: any open PR from a `sync/*` head on the fork, whatever the
// tag. A sync PR in flight (a slice, a staged branch, a cursor fix) means the
// tick must not start a second sync line on top of it.
function pickAnyOpenSyncPr(prs) {
  if (!Array.isArray(prs)) return null;
  return (
    prs.find(
      (pr) =>
        pr &&
        pr.state === "open" &&
        pr.head &&
        typeof pr.head.ref === "string" &&
        pr.head.ref.startsWith("sync/") &&
        (!pr.head.repo || !pr.head.repo.owner || pr.head.repo.owner.login === FORK_OWNER),
    ) ?? null
  );
}

async function findAnyOpenSyncPr({ token = process.env.GITHUB_TOKEN, fetchImpl = fetch } = {}) {
  const prs = await fetchOpenPulls({ token, fetchImpl });
  return prs ? pickAnyOpenSyncPr(prs) : null;
}

const OPEN_ISSUE_STATUSES = "todo,in_progress,in_review,blocked";
const SYNC_KEY_RE = /upstream-sync:v20\d{2}\.\d+\.\d+/;
const SYNC_ESCALATION_TITLE_RE = /^upstream sync\b/i;

// Pure selection: an open sync escalation issue. It carries the dedupe key
// `upstream-sync:<tag>` (title or description) or has a title that starts with
// "Upstream sync " (the shape of the tag and slice issues). The routine's own
// tick issue (originKind routine_execution) is never an escalation.
function pickOpenSyncEscalation(issues) {
  if (!Array.isArray(issues)) return null;
  const open = new Set(OPEN_ISSUE_STATUSES.split(","));
  return (
    issues.find((issue) => {
      if (!issue || !open.has(issue.status)) return false;
      if (issue.originKind === "routine_execution") return false;
      const title = String(issue.title ?? "");
      const description = String(issue.description ?? "");
      return (
        SYNC_ESCALATION_TITLE_RE.test(title) || SYNC_KEY_RE.test(title) || SYNC_KEY_RE.test(description)
      );
    }) ?? null
  );
}

// Ask the Paperclip board for an open sync escalation issue. The calling agent
// has PAPERCLIP_API_URL / PAPERCLIP_API_KEY / PAPERCLIP_COMPANY_ID in its env.
// Without them (a plain shell) we cannot query and return null.
async function findOpenSyncEscalation({ env = process.env, fetchImpl = fetch } = {}) {
  const apiUrl = env.PAPERCLIP_API_URL;
  const apiKey = env.PAPERCLIP_API_KEY;
  const companyId = env.PAPERCLIP_COMPANY_ID;
  if (!apiUrl || !apiKey || !companyId) return null;
  const url =
    `${paperclipApiBase(apiUrl)}/companies/${encodeURIComponent(companyId)}/issues` +
    `?q=${encodeURIComponent("upstream sync")}&status=${OPEN_ISSUE_STATUSES}&limit=100`;
  const res = await fetchImpl(url, { headers: { Authorization: `Bearer ${apiKey}` } });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`issues query ${res.status}: ${body.slice(0, 400)}`);
  }
  const contentType = String(res.headers?.get?.("content-type") ?? "application/json");
  if (!/json/i.test(contentType)) {
    // The board UI answers 200 text/html for a path outside /api (PLA-15047).
    throw new Error(`issues query returned ${contentType}, not JSON; check PAPERCLIP_API_URL (${url.split("?")[0]})`);
  }
  return pickOpenSyncEscalation(await res.json());
}

// PAPERCLIP_API_URL is the server root in the heartbeat env (http://127.0.0.1:3100)
// and the /api base in other callers. Accept both: the REST routes live under /api.
function paperclipApiBase(apiUrl) {
  const root = String(apiUrl).replace(/\/+$/, "");
  return /\/api$/.test(root) ? root : `${root}/api`;
}

// The tick no-ops while a sync is already in flight: an open `sync/*` PR or an
// open sync escalation issue. Returns the reason line, or null to proceed.
async function syncInFlightReason({ token, env, fetchImpl } = {}) {
  const pr = await findAnyOpenSyncPr({ token, fetchImpl });
  if (pr) return `open sync PR ${pr.html_url ?? `#${pr.number}`} (${pr.head.ref})`;
  const issue = await findOpenSyncEscalation({ env, fetchImpl });
  if (issue) return `open sync escalation ${issue.identifier ?? issue.id} (${issue.status})`;
  return null;
}

function remoteBranchExists(branch) {
  return git(["ls-remote", "--heads", FORK_REMOTE, branch]).length > 0;
}

// Default runner for the post-merge activation soak. Shells out to
// scripts/plugin-activation-soak.mjs and returns its exit code. Kept separate
// (and injectable) so the gate's pass/fail/skip logic can be unit-tested
// without booting a host.
function defaultSoakRunner() {
  const res = execFileSync("node", [path.join("scripts", "plugin-activation-soak.mjs")], {
    cwd: repoRoot,
    stdio: "inherit",
    env: process.env,
  });
  // execFileSync throws on non-zero; reaching here means exit 0.
  void res;
  return 0;
}

/**
 * Post-sync plugin-activation soak gate.
 *
 * An upstream-sync tick MUST NOT silently leave an installed plugin unable to
 * activate. After a clean merge, run the activation soak (install + register +
 * activate CAD/klipper against an isolated host, asserting `status: ready` and
 * a non-ephemeral packagePath). If the soak fails — or cannot run because its
 * prerequisites are missing — the tick is aborted (throws) rather than opening
 * a PR for a build that would leave a plugin dead on the next restart.
 *
 * Escape hatch: set PAPERCLIP_SYNC_SKIP_SOAK=1 to skip (e.g. environments that
 * intentionally run the soak elsewhere). Skipping is loud, never silent.
 *
 * @param {{ env?: NodeJS.ProcessEnv, runner?: () => number, log?: (msg: string) => void }} deps
 * @returns {{ ran: boolean, skipped: boolean }}
 */
function runActivationSoakGate({ env = process.env, runner = defaultSoakRunner, log = console.log } = {}) {
  const skip = env.PAPERCLIP_SYNC_SKIP_SOAK;
  if (skip === "1" || skip === "true") {
    log("soak: skipped via PAPERCLIP_SYNC_SKIP_SOAK (plugin-activation soak NOT run for this tick)");
    return { ran: false, skipped: true };
  }
  let code;
  try {
    code = runner();
  } catch (err) {
    const detail = err && typeof err.status === "number" ? `exit ${err.status}` : String(err?.message ?? err);
    throw new Error(
      `plugin-activation soak failed (${detail}); refusing to advance the sync tick`,
    );
  }
  if (code !== 0) {
    throw new Error(
      `plugin-activation soak failed (exit ${code}); refusing to advance the sync tick`,
    );
  }
  log("soak: passed (CAD/klipper installed + activated to ready with persistent packagePath)");
  return { ran: true, skipped: false };
}

async function main() {
  const state = readState();
  const { release, status, etag: newEtag } = await fetchLatestRelease(state.etag);

  if (status === 304) {
    console.log(`no-op: still at ${state.lastSyncedTag}`);
    return 0;
  }

  const tag = release.tag_name;
  if (tag === state.lastSyncedTag) {
    // ETag rotated but the release is the same — just refresh the cache key.
    if (!dryRun && newEtag && newEtag !== state.etag) {
      writeState({ ...state, etag: newEtag, lastCheckedAt: new Date().toISOString() });
    }
    console.log(`no-op: still at ${state.lastSyncedTag}`);
    return 0;
  }

  // No-op while a sync is already in flight (open sync/* PR or open sync
  // escalation issue): one line, exit 0, no new escalation (PLA-14540).
  const inFlight = await syncInFlightReason();

  if (dryRun) {
    console.log(
      `dry-run: upstream is at ${tag}, fork last synced ${state.lastSyncedTag}; ` +
        (inFlight ? `would no-op: ${inFlight}` : `would create sync/upstream-${tag}`),
    );
    return 0;
  }

  if (inFlight) {
    console.log(`no-op: ${inFlight}; upstream is at ${tag}, fork last synced ${state.lastSyncedTag}`);
    return 0;
  }

  const branch = `sync/upstream-${tag}`;

  // Idempotency: a sync PR for this tag may already be open from a
  // prior tick. The state file only advances on *merge* (board-gated), so until
  // then upstream stays ahead and we re-enter for the same tag. Re-running the
  // branch/push/PR steps would fail on a non-fast-forward push or a 422
  // "A pull request already exists" and crash the soak. A re-run must converge:
  // if the PR is already open, this tick is a no-op (no branch, push, or PR).
  const openPr = await findOpenSyncPr(branch);
  if (openPr) {
    console.log(`no-op: sync PR for ${tag} already open (${openPr.html_url})`);
    return 0;
  }

  // Remote branch exists but no open PR (e.g. PR closed unmerged, or a prior
  // tick pushed the branch but PR creation failed). Re-pushing a freshly merged
  // branch would either fast-forward-fail or clobber the remote branch.
  // Simplest convergent choice: do no harm — leave the branch and no-op so a
  // human/board decides (delete to re-sync, or reopen the PR). Exit 0 keeps the
  // soak alive rather than crashing.
  if (remoteBranchExists(branch)) {
    console.log(
      `no-op: remote branch ${branch} exists but no open PR; leaving as-is for manual review`,
    );
    return 0;
  }

  // Real sync path. Sibling B's cron will exercise this; the scaffold PR
  // intentionally does not run it.
  git(["fetch", UPSTREAM_REMOTE, "--tags"]);
  git(["fetch", FORK_REMOTE, FORK_BASE_BRANCH]);

  git(["checkout", "-B", branch, `${FORK_REMOTE}/${FORK_BASE_BRANCH}`]);

  // Classify the merge up front. A structurally-impossible merge (no common
  // ancestor — e.g. an orphan fork master with no upstream lineage) escalates
  // cleanly with exit 2 rather than crashing at `git commit`: it produces zero
  // conflicted files, so the conflict-count path below would wrongly treat it
  // as clean.
  const merge = classifyMerge({ tag, base: `${FORK_REMOTE}/${FORK_BASE_BRANCH}`, git });
  if (merge.escalate) {
    // No commit, no push, no cursor advance; working tree left clean.
    console.log(JSON.stringify(merge.report));
    return merge.exitCode;
  }

  const mergeFailed = merge.mergeFailed;

  if (mergeFailed) {
    runConflictResolver();
    const remaining = unresolvedFiles();
    if (remaining.length > 0) {
      const report = { tag, unresolvedFiles: remaining, bucket: bucketFor(remaining), dedupeKey: syncDedupeKey(tag) };
      console.log(JSON.stringify(report));
      return 2;
    }
    git(["commit", "--no-edit"]);
  }

  // Gate the tick on a plugin-activation soak BEFORE advancing state
  // or pushing. A failure here aborts the tick with no state mutation and no
  // PR — the merge commit stays local and a fixed re-run can redo it.
  runActivationSoakGate();

  const headSha = git(["rev-parse", "HEAD"]);
  const nextState = {
    ...state,
    lastSyncedTag: tag,
    lastSyncedSha: headSha,
    lastSyncedAt: new Date().toISOString(),
    etag: newEtag,
    pendingPrUrl: null,
  };
  writeState(nextState);
  git(["add", path.relative(repoRoot, stateFile)]);
  git(["commit", "-m", `chore(upstream-sync): record ${tag}`]);

  git(["push", "-u", FORK_REMOTE, branch]);

  // PR body is computed by a sibling script so it can be unit-tested in
  // isolation. We pass the tag and let it shell out for diff stats.
  const body = execFileSync(
    "node",
    [path.join("scripts", "format-sync-pr-body.mjs"), "--tag", tag, "--base", FORK_BASE_BRANCH],
    { cwd: repoRoot, encoding: "utf8" },
  );

  if (process.env.GITHUB_TOKEN) {
    const prRes = await fetch(`https://api.github.com/repos/${FORK_OWNER}/${FORK_REPO}/pulls`, {
      method: "POST",
      headers: {
        "User-Agent": `${FORK_OWNER}-upstream-sync`,
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
      },
      body: JSON.stringify({
        title: `sync(upstream): ${tag}`,
        head: branch,
        base: FORK_BASE_BRANCH,
        body,
        draft: true,
      }),
    });
    if (!prRes.ok) {
      const errBody = await prRes.text();
      throw new Error(`PR create ${prRes.status}: ${errBody.slice(0, 400)}`);
    }
    const pr = await prRes.json();
    writeState({ ...nextState, pendingPrUrl: pr.html_url });
    console.log(`opened draft PR: ${pr.html_url}`);
  } else {
    console.log(`branch ${branch} pushed; GITHUB_TOKEN missing, skipped PR create`);
  }
  return 0;
}

const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  main()
    .then((code) => process.exit(code ?? 0))
    .catch((err) => {
      console.error(err.stack || String(err));
      process.exit(1);
    });
}

export {
  loadBaseline,
  newestMergedReleaseTag,
  compareReleaseTags,
  findOpenSyncPr,
  findAnyOpenSyncPr,
  findOpenSyncEscalation,
  paperclipApiBase,
  pickAnyOpenSyncPr,
  pickOpenSyncEscalation,
  syncInFlightReason,
  pickOpenSyncPr,
  remoteBranchExists,
  runActivationSoakGate,
  classifyMerge,
  isUnrelatedHistoriesError,
  unrelatedHistoriesReport,
  syncDedupeKey,
  mergeBaseOrEmpty,
  main,
};
