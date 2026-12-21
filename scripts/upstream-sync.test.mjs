import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  classifyMerge,
  compareReleaseTags,
  loadBaseline,
  findOpenSyncPr,
  findAnyOpenSyncPr,
  findOpenSyncEscalation,
  paperclipApiBase,
  isUnrelatedHistoriesError,
  mergeBaseOrEmpty,
  newestMergedReleaseTag,
  pickAnyOpenSyncPr,
  pickOpenSyncEscalation,
  pickOpenSyncPr,
  runActivationSoakGate,
  syncDedupeKey,
  syncInFlightReason,
  unrelatedHistoriesReport,
} from "./upstream-sync.mjs";

const FORK_OWNER = "claudegoogl-sudo";
const TAG = "v2026.525.0";
const BRANCH = `sync/upstream-${TAG}`;

function openPr(ref, extra = {}) {
  return {
    state: "open",
    html_url: "https://github.com/claudegoogl-sudo/paperclip/pull/42",
    head: { ref, repo: { owner: { login: FORK_OWNER } } },
    ...extra,
  };
}

test("pickOpenSyncPr selects the open PR whose head matches the sync branch", () => {
  const pr = pickOpenSyncPr([openPr(BRANCH)], BRANCH);
  assert.ok(pr);
  assert.equal(pr.head.ref, BRANCH);
});

test("pickOpenSyncPr ignores empty results, other branches, and closed PRs", () => {
  assert.equal(pickOpenSyncPr([], BRANCH), null);
  assert.equal(pickOpenSyncPr(null, BRANCH), null);
  assert.equal(pickOpenSyncPr([openPr("sync/upstream-v2026.428.0")], BRANCH), null);
  assert.equal(pickOpenSyncPr([openPr(BRANCH, { state: "closed" })], BRANCH), null);
});

test("pickOpenSyncPr rejects a head from a different fork owner", () => {
  const foreign = openPr(BRANCH, { head: { ref: BRANCH, repo: { owner: { login: "someone-else" } } } });
  assert.equal(pickOpenSyncPr([foreign], BRANCH), null);
});

test("findOpenSyncPr returns the open PR for the tag (acceptance #1)", async () => {
  let requestedUrl = null;
  const fetchImpl = async (url) => {
    requestedUrl = url;
    return { ok: true, json: async () => [openPr(BRANCH)] };
  };
  const pr = await findOpenSyncPr(BRANCH, { token: "t", fetchImpl });
  assert.ok(pr);
  assert.equal(pr.html_url, "https://github.com/claudegoogl-sudo/paperclip/pull/42");
  assert.match(requestedUrl, /state=open/);
  assert.match(requestedUrl, /base=master/);
  assert.match(requestedUrl, /per_page=100/);
});

test("findOpenSyncPr returns null when no PR is open (acceptance #2 path → real sync proceeds)", async () => {
  const fetchImpl = async () => ({ ok: true, json: async () => [] });
  assert.equal(await findOpenSyncPr(BRANCH, { token: "t", fetchImpl }), null);
});

test("findOpenSyncPr no-ops without a token and makes no network call", async () => {
  let called = false;
  const fetchImpl = async () => {
    called = true;
    return { ok: true, json: async () => [] };
  };
  assert.equal(await findOpenSyncPr(BRANCH, { token: "", fetchImpl }), null);
  assert.equal(called, false);
});

test("findOpenSyncPr throws on a non-ok pulls response", async () => {
  const fetchImpl = async () => ({ ok: false, status: 403, text: async () => "rate limited" });
  await assert.rejects(() => findOpenSyncPr(BRANCH, { token: "t", fetchImpl }), /pulls query 403/);
});

// --- post-merge activation-soak gate ---------------------------------------

test("runActivationSoakGate runs the soak and passes when it exits 0", () => {
  let ran = false;
  const result = runActivationSoakGate({
    env: {},
    runner: () => { ran = true; return 0; },
    log: () => {},
  });
  assert.equal(ran, true);
  assert.deepEqual(result, { ran: true, skipped: false });
});

test("runActivationSoakGate aborts the tick when the soak exits non-zero", () => {
  assert.throws(
    () => runActivationSoakGate({ env: {}, runner: () => 1, log: () => {} }),
    /soak failed \(exit 1\); refusing to advance the sync tick/,
  );
});

test("runActivationSoakGate aborts when the runner throws (execFileSync non-zero)", () => {
  assert.throws(
    () => runActivationSoakGate({
      env: {},
      runner: () => { const e = new Error("Command failed"); e.status = 2; throw e; },
      log: () => {},
    }),
    /soak failed \(exit 2\); refusing to advance the sync tick/,
  );
});

test("runActivationSoakGate skips loudly when PAPERCLIP_SYNC_SKIP_SOAK is set", () => {
  const logs = [];
  let ran = false;
  const result = runActivationSoakGate({
    env: { PAPERCLIP_SYNC_SKIP_SOAK: "1" },
    runner: () => { ran = true; return 0; },
    log: (m) => logs.push(m),
  });
  assert.equal(ran, false, "runner must NOT be invoked when skipping");
  assert.deepEqual(result, { ran: false, skipped: true });
  assert.equal(logs.some((l) => /skipped/.test(l)), true, "skip must be logged, never silent");
});

// --- unrelated-histories escalation guardrail ------------------------------

const BASE = `origin/${"master"}`;

// A git error object as thrown by execFileSync/our `git` helper: non-zero exit
// with stderr captured (stdio defaults to pipe).
function gitError(stderr, status = 1) {
  const e = new Error("Command failed");
  e.status = status;
  e.stderr = stderr;
  return e;
}

test("isUnrelatedHistoriesError matches git's refusal message, case-insensitively", () => {
  assert.equal(isUnrelatedHistoriesError("fatal: refusing to merge unrelated histories"), true);
  assert.equal(isUnrelatedHistoriesError("Refusing to merge UNRELATED HISTORIES\n"), true);
  assert.equal(isUnrelatedHistoriesError("CONFLICT (content): Merge conflict in a.ts"), false);
  assert.equal(isUnrelatedHistoriesError(undefined), false);
  assert.equal(isUnrelatedHistoriesError(""), false);
});

test("unrelatedHistoriesReport is the escalation shape with the structural reason", () => {
  const report = unrelatedHistoriesReport(TAG);
  assert.equal(report.tag, TAG);
  assert.equal(report.bucket, "escalation");
  assert.equal(report.reason, "unrelated-histories");
  assert.match(report.unresolvedFiles, /N\/A/);
});

test("mergeBaseOrEmpty normalizes a throwing (no-common-ancestor) merge-base to ''", () => {
  const throwing = () => { throw gitError("", 1); };
  assert.equal(mergeBaseOrEmpty(BASE, "refs/tags/x", throwing), "");
  const ok = () => "abc123";
  assert.equal(mergeBaseOrEmpty(BASE, "refs/tags/x", ok), "abc123");
});

test("classifyMerge escalates (exit 2) when the merge-base is empty — no merge attempted", () => {
  const calls = [];
  const gitImpl = (a) => {
    calls.push(a[0]);
    if (a[0] === "merge-base") throw gitError("", 1); // no common ancestor
    throw new Error(`unexpected git ${a.join(" ")}`);
  };
  const res = classifyMerge({ tag: TAG, base: BASE, git: gitImpl });
  assert.equal(res.escalate, true);
  assert.equal(res.exitCode, 2);
  assert.deepEqual(res.report, unrelatedHistoriesReport(TAG));
  assert.deepEqual(calls, ["merge-base"], "must NOT run `git merge` once merge-base is empty");
});

test("classifyMerge escalates (exit 2) and aborts the merge on 'unrelated histories' stderr", () => {
  const calls = [];
  const gitImpl = (a) => {
    calls.push(a.join(" "));
    if (a[0] === "merge-base") return "deadbeef"; // merge-base non-empty...
    if (a[0] === "merge" && a[1] === "--no-ff") {
      throw gitError("fatal: refusing to merge unrelated histories\n"); // ...but merge aborts
    }
    return ""; // `merge --abort` succeeds
  };
  const res = classifyMerge({ tag: TAG, base: BASE, git: gitImpl });
  assert.equal(res.escalate, true);
  assert.equal(res.exitCode, 2);
  assert.deepEqual(res.report, unrelatedHistoriesReport(TAG));
  assert.ok(calls.includes("merge --abort"), "must abort the started merge to keep the tree clean");
});

test("classifyMerge tolerates `merge --abort` throwing (nothing to abort)", () => {
  const gitImpl = (a) => {
    if (a[0] === "merge-base") return "deadbeef";
    if (a[0] === "merge" && a[1] === "--no-ff") throw gitError("refusing to merge unrelated histories");
    if (a[0] === "merge" && a[1] === "--abort") throw gitError("fatal: There is no merge to abort", 128);
    return "";
  };
  const res = classifyMerge({ tag: TAG, base: BASE, git: gitImpl });
  assert.equal(res.escalate, true);
  assert.equal(res.exitCode, 2);
});

test("classifyMerge reports mergeFailed for an ordinary conflict (not escalation)", () => {
  const gitImpl = (a) => {
    if (a[0] === "merge-base") return "deadbeef";
    if (a[0] === "merge") throw gitError("CONFLICT (content): Merge conflict in a.ts");
    return "";
  };
  const res = classifyMerge({ tag: TAG, base: BASE, git: gitImpl });
  assert.equal(res.escalate, false);
  assert.equal(res.mergeFailed, true);
});

test("classifyMerge reports a clean merge when the merge succeeds", () => {
  const gitImpl = (a) => {
    if (a[0] === "merge-base") return "deadbeef";
    if (a[0] === "merge") return ""; // success
    return "";
  };
  const res = classifyMerge({ tag: TAG, base: BASE, git: gitImpl });
  assert.deepEqual(res, { escalate: false, mergeFailed: false });
});

test("pickOpenSyncPr matches open fold-round heads -rN (no-op) but not closed/unrelated", () => {
  assert.ok(pickOpenSyncPr([openPr(`${BRANCH}-r7`)], BRANCH));
  assert.equal(pickOpenSyncPr([openPr(`${BRANCH}-r7`, { state: "closed" })], BRANCH), null);
  assert.equal(pickOpenSyncPr([openPr("sync/upstream-v2026.1005.0-r7")], BRANCH), null);
  assert.equal(pickOpenSyncPr([openPr(`${BRANCH}-rx`), openPr(`${BRANCH}-r`), openPr(`${BRANCH}0-r1`)], BRANCH), null);
});

function fakeGit({ tags = ["v2026.1106.0"], state = { etag: "W/x", lastSyncedTag: "stale" } } = {}) {
  return (a) => {
    if (a[0] === "rev-parse") return a[1].endsWith("^{commit}") ? "tagsha" : "deadbeef";
    if (a[0] === "tag") {
      if (tags instanceof Error) throw tags;
      return Array.isArray(tags) ? tags.join("\n") : tags;
    }
    if (a[0] === "show") return JSON.stringify(state);
    return "";
  };
}

test("loadBaseline: newest merged release tag becomes the cursor, keeps etag, ignores stale state tag", () => {
  const r = loadBaseline(fakeGit({ tags: ["v2026.1023.0", "v2026.1106.0"] }));
  assert.equal(r.baseline.tag, "v2026.1106.0");
  assert.equal(r.state.etag, "W/x");
  assert.equal(r.state.lastSyncedTag, "v2026.1106.0");
});

test("loadBaseline: asks git which tags are merged into origin/master (not describe/merge-base)", () => {
  const calls = [];
  const g = fakeGit({ tags: ["v2026.1117.0"], state: { lastSyncedTag: "v2026.1106.0" } });
  const r = loadBaseline((a) => (calls.push(a), g(a)));
  assert.equal(r.baseline.tag, "v2026.1117.0");
  assert.equal(r.state.lastSyncedTag, "v2026.1117.0");
  const t = calls.find((a) => a[0] === "tag");
  assert.deepEqual(t, ["tag", "--merged", "origin/master", "--list", "v20*"]);
  assert.ok(!calls.some((a) => a[0] === "describe" || a[0] === "merge-base"));
});

test("loadBaseline: no release tag found fails loudly", () => {
  assert.throws(() => loadBaseline(fakeGit({ tags: new Error("fatal") })), /no upstream release tag/);
  assert.throws(() => loadBaseline(fakeGit({ tags: [] })), /no upstream release tag/);
});

test("newestMergedReleaseTag rejects fork and beta tag shapes", () => {
  assert.throws(
    () => newestMergedReleaseTag("r", () => "v2026.1112.1-fork.77\nv2026.1112.0-beta.1"),
    /no upstream release tag/,
  );
  assert.equal(
    newestMergedReleaseTag("r", () => "v2026.1112.1-fork.77\nv2026.1106.0\nv2026.1112.0-beta.1"),
    "v2026.1106.0",
  );
});

test("compareReleaseTags sorts numerically, not as strings (v2026.831.1 < v2026.1023.0)", () => {
  const sorted = ["v2026.1117.0", "v2026.831.1", "v2026.1023.0", "v2026.1023.1", "v2026.99.0"].sort(compareReleaseTags);
  assert.deepEqual(sorted, ["v2026.99.0", "v2026.831.1", "v2026.1023.0", "v2026.1023.1", "v2026.1117.0"]);
  assert.equal(newestMergedReleaseTag("r", () => "v2026.1117.0\nv2026.831.1\nv2026.1023.0"), "v2026.1117.0");
});

test("syncDedupeKey is one stable key per tag and sits in the escalation report", () => {
  assert.equal(syncDedupeKey("v2026.1202.0"), "upstream-sync:v2026.1202.0");
  assert.equal(unrelatedHistoriesReport("v2026.1202.0").dedupeKey, "upstream-sync:v2026.1202.0");
});

// Regression for PLA-14540. Upstream cuts the release tag on a side branch that
// never becomes an ancestor of upstream/master. The fork merges the tag. The old
// derive step (merge-base(fork, upstream/master) -> describe) answered the older
// tag; asking for tags merged into the fork gets the right one. Real git, temp repo.
test("regression: tag on an upstream side branch, merged into the fork, is found", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "upstream-sync-"));
  const g = (...a) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a], {
      cwd: dir,
      encoding: "utf8",
    }).trim();
  try {
    g("init", "-q", "-b", "master");
    g("commit", "-q", "--allow-empty", "-m", "c1");
    g("tag", "v2026.1106.0");
    g("commit", "-q", "--allow-empty", "-m", "c2 (upstream master)");
    const mid = g("rev-parse", "HEAD");
    g("branch", "upstream-master");
    // side-branch release commit, tagged, not merged back into upstream master
    g("checkout", "-q", "-b", "release", mid);
    g("commit", "-q", "--allow-empty", "-m", "release 1117");
    g("tag", "v2026.1117.0");
    g("tag", "v2026.1117.1-fork.80");
    // fork master merges the tag
    g("checkout", "-q", "-b", "fork-master", "master");
    g("merge", "-q", "--no-ff", "-m", "merge 1117", "v2026.1117.0");

    // The old method, to prove the test would have caught the bug:
    const mb = g("merge-base", "fork-master", "upstream-master");
    const old = g("describe", "--tags", "--abbrev=0", "--match", "v20*", "--exclude", "*-*", mb);
    assert.equal(old, "v2026.1106.0");

    const gitFn = (a) => g(...a);
    assert.equal(newestMergedReleaseTag("fork-master", gitFn), "v2026.1117.0");
    // a tag that is not merged into the fork does not count
    g("checkout", "-q", "-b", "release2", "release");
    g("commit", "-q", "--allow-empty", "-m", "release 1202");
    g("tag", "v2026.1202.0");
    assert.equal(newestMergedReleaseTag("fork-master", gitFn), "v2026.1117.0");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- in-flight guard (PLA-14540): no-op while a sync PR or escalation is open ---

const ENV = { PAPERCLIP_API_URL: "http://127.0.0.1:3100/api", PAPERCLIP_API_KEY: "k", PAPERCLIP_COMPANY_ID: "c1" };

function issue(extra = {}) {
  return { identifier: "PLA-1", status: "blocked", title: "Upstream sync v2026.1207.0: 133 unresolved conflicts", description: "", ...extra };
}

test("pickAnyOpenSyncPr matches any open sync/* head, not only the current tag", () => {
  assert.ok(pickAnyOpenSyncPr([openPr("sync/PLA-14540-cursor-fix")]));
  assert.ok(pickAnyOpenSyncPr([openPr("sync/staged-v2026.1012.0")]));
});

test("pickAnyOpenSyncPr ignores closed PRs, non-sync heads, other forks, bad input", () => {
  assert.equal(pickAnyOpenSyncPr([openPr("sync/x", { state: "closed" })]), null);
  assert.equal(pickAnyOpenSyncPr([openPr("feat/PLA-1-x")]), null);
  assert.equal(pickAnyOpenSyncPr([{ state: "open", head: { ref: "sync/x", repo: { owner: { login: "someone" } } } }]), null);
  assert.equal(pickAnyOpenSyncPr(null), null);
  assert.equal(pickAnyOpenSyncPr([]), null);
});

test("findAnyOpenSyncPr makes no network call without a token", async () => {
  let called = false;
  const fetchImpl = async () => { called = true; return { ok: true, json: async () => [] }; };
  assert.equal(await findAnyOpenSyncPr({ token: "", fetchImpl }), null);
  assert.equal(called, false);
});

test("pickOpenSyncEscalation finds open tag and slice issues, by title or dedupe key", () => {
  assert.ok(pickOpenSyncEscalation([issue()]));
  assert.ok(pickOpenSyncEscalation([issue({ title: "Upstream sync slice 1: merge v2026.1202.0", status: "in_progress" })]));
  assert.ok(pickOpenSyncEscalation([issue({ title: "Escalation", description: "dedupeKey: upstream-sync:v2026.1207.0" })]));
});

test("pickOpenSyncEscalation ignores closed issues, the routine tick issue, unrelated issues", () => {
  assert.equal(pickOpenSyncEscalation([issue({ status: "done" }), issue({ status: "cancelled" })]), null);
  assert.equal(
    pickOpenSyncEscalation([issue({ title: "Upstream sync tick (a -> b)", originKind: "routine_execution" })]),
    null,
  );
  assert.equal(pickOpenSyncEscalation([issue({ title: "Fix upstream-sync cursor", status: "in_progress" })]), null);
  assert.equal(pickOpenSyncEscalation(null), null);
});

test("findOpenSyncEscalation queries only open statuses and returns the match", async () => {
  let requestedUrl = null;
  let auth = null;
  const fetchImpl = async (url, init) => {
    requestedUrl = url;
    auth = init.headers.Authorization;
    return { ok: true, json: async () => [issue()] };
  };
  const found = await findOpenSyncEscalation({ env: ENV, fetchImpl });
  assert.equal(found.identifier, "PLA-1");
  assert.match(requestedUrl, /\/companies\/c1\/issues\?/);
  assert.match(requestedUrl, /status=todo,in_progress,in_review,blocked/);
  assert.equal(auth, "Bearer k");
});

test("findOpenSyncEscalation makes no call without Paperclip env, and throws on a non-ok answer", async () => {
  let called = false;
  const fetchImpl = async () => { called = true; return { ok: true, json: async () => [] }; };
  assert.equal(await findOpenSyncEscalation({ env: {}, fetchImpl }), null);
  assert.equal(called, false);
  const bad = async () => ({ ok: false, status: 500, text: async () => "boom" });
  await assert.rejects(() => findOpenSyncEscalation({ env: ENV, fetchImpl: bad }), /issues query 500/);
});

test("syncInFlightReason: open sync PR gives a no-op reason (and skips the issue query)", async () => {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    return { ok: true, json: async () => [openPr("sync/PLA-14540-cursor-fix", { number: 767 })] };
  };
  const reason = await syncInFlightReason({ token: "t", env: ENV, fetchImpl });
  assert.match(reason, /open sync PR .*sync\/PLA-14540-cursor-fix/);
  assert.equal(urls.length, 1);
});

test("syncInFlightReason: open sync escalation issue gives a no-op reason when no PR is open", async () => {
  const fetchImpl = async (url) =>
    String(url).includes("api.github.com")
      ? { ok: true, json: async () => [] }
      : { ok: true, json: async () => [issue({ identifier: "PLA-14537" })] };
  const reason = await syncInFlightReason({ token: "t", env: ENV, fetchImpl });
  assert.match(reason, /open sync escalation PLA-14537 \(blocked\)/);
});

test("syncInFlightReason: nothing in flight returns null (the tick proceeds)", async () => {
  const fetchImpl = async () => ({ ok: true, json: async () => [] });
  assert.equal(await syncInFlightReason({ token: "t", env: ENV, fetchImpl }), null);
});

test("paperclipApiBase accepts the server root and the /api base (PLA-15047)", () => {
  assert.equal(paperclipApiBase("http://127.0.0.1:3100"), "http://127.0.0.1:3100/api");
  assert.equal(paperclipApiBase("http://127.0.0.1:3100/"), "http://127.0.0.1:3100/api");
  assert.equal(paperclipApiBase("http://127.0.0.1:3100/api"), "http://127.0.0.1:3100/api");
  assert.equal(paperclipApiBase("http://127.0.0.1:3100/api/"), "http://127.0.0.1:3100/api");
});

test("findOpenSyncEscalation uses /api for a server-root URL and rejects an HTML answer", async () => {
  let requestedUrl = null;
  const ok = async (url) => { requestedUrl = url; return { ok: true, headers: new Headers({ "content-type": "application/json" }), json: async () => [] }; };
  await findOpenSyncEscalation({ env: { ...ENV, PAPERCLIP_API_URL: "http://127.0.0.1:3100" }, fetchImpl: ok });
  assert.match(requestedUrl, /^http:\/\/127\.0\.0\.1:3100\/api\/companies\/c1\/issues\?/);
  const html = async () => ({ ok: true, headers: new Headers({ "content-type": "text/html; charset=utf-8" }), json: async () => { throw new Error("x"); } });
  await assert.rejects(() => findOpenSyncEscalation({ env: ENV, fetchImpl: html }), /not JSON/);
});
