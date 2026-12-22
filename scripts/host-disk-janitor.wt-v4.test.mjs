// PLA-15149 (janitor v4): hardening of rule `wt-closed`. Sandbox only: every path is under a temp dir; nothing reads or
// deletes anything on the real host. Four deltas, each with a KEEP/changed-behaviour test and a control that is still DELETE:
//   1. `git fetch --all --prune` of the object store before the pushed check (stale remote-tracking refs, fetch failure);
//   2. a recent pa-job (`<work>/pa-jobs/*.meta`) or pa-ci job that names the dir keeps it;
//   3. KEEP rows are sized; `unverifiable(...)` reasons for a missing or broken `.git`;
//   4. scope: only `PLA-<n>` or `PLA-<n>-<suffix>` names.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync, existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  CONFIG,
  collectJobRefs,
  gitFetchStore,
  issueKeyOfDirName,
  loadWorktreeRegistry,
  printSummary,
  unregisteredReason,
  run as runRaw,
} from "./host-disk-janitor.mjs";

const DAY = 24 * 60 * 60 * 1000;
const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com" };
const git = (args, cwd) => execFileSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV, stdio: ["ignore", "pipe", "pipe"] });
const mk = (p) => mkdtempSync(path.join(os.tmpdir(), p));
function ageTree(dir, days) {
  const t = new Date(Date.now() - days * DAY);
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === ".git") continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) ageTree(p, days);
    else if (!e.isSymbolicLink()) utimesSync(p, t, t);
  }
  utimesSync(dir, t, t);
}
const closedAgo = (days, status = "done") => ({ status, closedAt: new Date(Date.now() - days * DAY).toISOString() });

function sandbox() {
  const home = mk("janitor-wtret-");
  const remote = path.join(home, "remote.git");
  mkdirSync(remote);
  git(["init", "--bare", "-q", "-b", "main"], remote);
  const seed = path.join(home, "seed");
  git(["clone", "-q", remote, seed], home);
  writeFileSync(path.join(seed, "f.txt"), "x");
  git(["add", "."], seed);
  git(["commit", "-q", "-m", "c"], seed);
  git(["push", "-q", "origin", "HEAD:main"], seed);
  const workDir = path.join(home, "work");
  const wt = path.join(workDir, "wt");
  mkdirSync(wt, { recursive: true });
  mkdirSync(path.join(workDir, "pa-ci", "jobs"), { recursive: true });
  const statusFile = path.join(home, "status.json");
  const statuses = {};
  const config = {
    ...CONFIG,
    WORKTREE_SCAN_DIRS: [workDir],
    WORKTREE_HOME_GLOB_ROOT: home,
    WORKTREE_HOME_GLOB_PATTERNS: [],
    WORKTREE_OBJECT_STORE_DIR: seed,
    ISSUE_STATUS_FILE: statusFile,
    PROTECTED_PATHS: [path.join(home, "instance", "data")],
    SELF_SCRIPT_PATH: path.join(home, "__self__", "host-disk-janitor.mjs"),
    STATE_DIR: path.join(home, "state"),
    AGENT_CHECKOUT_ROOTS: [],
    GEAR_CAMERA_DIR: "/nonexistent/gear-camera-app",
    BACKUPS_DIR: path.join(home, "backups-unused"),
    RUN_LOGS_DIR: path.join(home, "run-logs-unused"),
    TMP_DIR: path.join(home, "tmp-unused"),
    TMP_SCRATCH_PATTERNS: [],
    TMP_UNMATCHED_DELETE: false,
    DOCKER_MOUNTS: () => ({ ok: true, paths: new Set() }),
    DISK_ALARM_THRESHOLD_PCT: 101,
    PAPERCLIP_KEY_FILE_PATH: path.join(home, "no-such.key"),
    PKG_CACHE_DISK_PCT: 101,
    PKG_CACHE_MAX_BYTES: Number.POSITIVE_INFINITY,
    NPM_CACHE_DIR: path.join(home, "no-npm-cache"),
    PNPM_STORE_DIR: path.join(home, "no-pnpm-store"),
    OWNER_DECISION_GLOBS: [],
    OWNER_DECISION_PATHS: [],
    BUILTIN_DENYLIST: [],
    DENYLIST_FILE: path.join(home, "no-denylist"),
    ADAPTER_PLUGINS_FILE: path.join(home, "no-adapters"),
    ALLOWLIST_FILE: path.join(home, "no-allowlist"),
  };
  const sb = {
    home, seed, remote, wt, workDir, config, statuses,
    /** A plain string means done, closed 30 days ago; an object is stored as given. */
    setStatus(obj) {
      for (const [k, v] of Object.entries(obj)) statuses[k] = typeof v === "string" ? closedAgo(30, v) : v;
      writeFileSync(statusFile, JSON.stringify(statuses));
    },
    /** A clean, pushed, `ageDays`-old linked worktree of the seed repo at wt/<name>. */
    worktree(name, ageDays = 10) {
      const d = path.join(wt, name);
      git(["worktree", "add", "-q", "--detach", d, "origin/main"], seed);
      ageTree(d, ageDays);
      return d;
    },
    run: (opts = {}) =>
      runRaw({
        config,
        loadRegistered: async () => ({ status: "ok", paths: [], source: "test" }),
        loadReferences: async () => ({ status: "ok", refs: [], errors: [] }),
        loadDenylistFn: async () => ({ status: "ok", entries: [], errors: [] }),
        loadAllowlistFn: async () => ({ status: "ok", paths: [], errors: [] }),
        loadRegistryFn: loadWorktreeRegistry,
        liveFn: () => ({ ok: true, paths: new Set() }),
        issueStatusEnv: {},
        only: "wt-closed",
        ...opts,
      }),
    by: (s) => Object.fromEntries(s.categories.wtClosed.candidates.map((c) => [c.name, c])),
  };
  sb.setStatus({});
  return sb;
}

const cleanup = (sb) => rmSync(sb.home, { recursive: true, force: true });
const setAge = (p, days) => { const t = new Date(Date.now() - days * DAY); utimesSync(p, t, t); };
/** pa-job style meta (+ log) under <work>/pa-jobs; `ageDays` ages meta, log and the start time. */
function paJob(sb, name, cmd, ageDays = 0) {
  const dir = path.join(sb.workDir, "pa-jobs");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${name}.meta`), JSON.stringify({ issue: "PLA-1", start: (Date.now() - ageDays * DAY) / 1000, cmd }));
  writeFileSync(path.join(dir, `${name}.log`), "x");
  setAge(path.join(dir, `${name}.meta`), ageDays);
  setAge(path.join(dir, `${name}.log`), ageDays);
}
/** pa-ci style job dir with one log file; `ageDays` ages the file and the dir. */
function paCiJob(sb, name, text, ageDays = 0) {
  const dir = path.join(sb.workDir, "pa-ci", "jobs", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "run.log"), text);
  setAge(path.join(dir, "run.log"), ageDays);
  setAge(dir, ageDays);
}
/** A commit that only a remote branch `branch` holds; the seed has its remote-tracking ref. Returns the worktree dir. */
function pushedWorktree(sb, name, branch) {
  const d = sb.worktree(name);
  writeFileSync(path.join(d, `${branch}.txt`), "p");
  git(["add", "."], d);
  git(["commit", "-q", "-m", branch], d);
  git(["push", "-q", "origin", `HEAD:refs/heads/${branch}`], d);
  git(["fetch", "-q", "origin"], sb.seed);
  ageTree(d, 10);
  return d;
}

// ---------------------------------------------------------------------------
// Delta 1: git fetch before the pushed check
// ---------------------------------------------------------------------------

test("PLA-15149 d1: a remote branch deleted AFTER the last local fetch no longer makes the commit pushed (stale refs/remotes/*); a still-pushed one stays DELETE", async () => {
  const sb = sandbox();
  pushedWorktree(sb, "PLA-80-gone", "pla-80-gone");
  pushedWorktree(sb, "PLA-81-kept", "pla-81-kept");
  git(["branch", "-D", "pla-80-gone"], sb.remote); // squash-merge style branch cleanup on the remote; the seed does not know
  assert.match(git(["branch", "-r"], sb.seed), /origin\/pla-80-gone/, "precondition: the local ref is stale");
  sb.setStatus({ "PLA-80": "done", "PLA-81": "done" });
  const s = await sb.run();
  assert.deepEqual([sb.by(s)["PLA-80-gone"].action, sb.by(s)["PLA-80-gone"].reason], ["KEEP", "unpushed"]);
  assert.equal(sb.by(s)["PLA-81-kept"].action, "DELETE");
  assert.doesNotMatch(git(["branch", "-r"], sb.seed), /pla-80-gone/, "the stale remote-tracking ref was pruned");
  cleanup(sb);
});

test("PLA-15149 d1: a failed fetch = KEEP fetch-failed (the local refs say pushed, but they cannot be trusted); a working remote again = DELETE", async () => {
  const sb = sandbox();
  pushedWorktree(sb, "PLA-82-nofetch", "pla-82");
  sb.setStatus({ "PLA-82": "done" });
  git(["remote", "set-url", "origin", path.join(sb.home, "no-such-remote.git")], sb.seed);
  const s1 = await sb.run({ apply: true });
  assert.deepEqual([sb.by(s1)["PLA-82-nofetch"].action, sb.by(s1)["PLA-82-nofetch"].reason], ["KEEP", "fetch-failed"]);
  assert.ok(existsSync(path.join(sb.wt, "PLA-82-nofetch")));
  git(["remote", "set-url", "origin", sb.remote], sb.seed);
  const s2 = await sb.run();
  assert.equal(sb.by(s2)["PLA-82-nofetch"].action, "DELETE");
  cleanup(sb);
});

test("PLA-15149 d1: a fetch that throws, or reports not-ok, is KEEP fetch-failed", async () => {
  for (const fn of [() => { throw new Error("boom"); }, () => ({ ok: false }), () => undefined, () => ({ ok: "yes" })]) {
    const sb = sandbox();
    sb.worktree("PLA-83-x");
    sb.setStatus({ "PLA-83": "done" });
    const s = await sb.run({ config: { ...sb.config, WT_FETCH_FN: fn } });
    assert.deepEqual([sb.by(s)["PLA-83-x"].action, sb.by(s)["PLA-83-x"].reason], ["KEEP", "fetch-failed"]);
    cleanup(sb);
  }
});

test("PLA-15149 d1: one fetch per object store per phase: 3 worktrees = 1 fetch on a dry-run, 2 on --apply (scan + delete-time re-check); a KEEP dir before the pushed check fetches nothing", async () => {
  const sb = sandbox();
  for (const n of ["PLA-84-a", "PLA-84-b", "PLA-84-c"]) sb.worktree(n);
  sb.worktree("PLA-85-open");
  sb.setStatus({ "PLA-84": "done", "PLA-85": { status: "todo" } });
  const calls = [];
  const config = { ...sb.config, WT_FETCH_FN: (store, c) => { calls.push(store); return gitFetchStore(store, c); } };
  await sb.run({ config });
  assert.equal(calls.length, 1);
  assert.equal(calls[0], sb.seed);
  calls.length = 0;
  const s = await sb.run({ config, apply: true });
  assert.equal(calls.length, 2);
  assert.equal(["PLA-84-a", "PLA-84-b", "PLA-84-c"].filter((n) => sb.by(s)[n].result === "deleted").length, 3);
  const onlyOpen = sandbox();
  onlyOpen.worktree("PLA-86-open");
  onlyOpen.setStatus({ "PLA-86": { status: "todo" } });
  let n = 0;
  await onlyOpen.run({ config: { ...onlyOpen.config, WT_FETCH_FN: () => { n += 1; return { ok: true }; } } });
  assert.equal(n, 0, "no dir reached the pushed check");
  cleanup(sb);
  cleanup(onlyOpen);
});

test("PLA-15149 d1: the fetch only refreshes remote-tracking refs: no tag, no FETCH_HEAD, no local branch, HEAD and tree of the worktree unchanged", async () => {
  const sb = sandbox();
  const d = pushedWorktree(sb, "PLA-87-ro", "pla-87");
  git(["tag", "v-remote-only"], sb.seed);
  git(["push", "-q", "origin", "v-remote-only"], sb.seed);
  git(["tag", "-d", "v-remote-only"], sb.seed);
  sb.setStatus({ "PLA-87": "done" });
  const other = path.join(sb.home, "other-clone");
  git(["clone", "-q", sb.remote, other], sb.home);
  git(["push", "-q", "origin", "HEAD:refs/heads/new-on-remote"], other);
  assert.doesNotMatch(git(["branch", "-r"], sb.seed), /new-on-remote/);
  const heads = () => git(["for-each-ref", "--format=%(refname)", "refs/heads", "refs/tags"], sb.seed);
  const before = { heads: heads(), head: git(["rev-parse", "HEAD"], d), fetchHead: existsSync(path.join(sb.seed, ".git", "FETCH_HEAD")), st: git(["status", "--porcelain"], d) };
  const s = await sb.run();
  assert.equal(sb.by(s)["PLA-87-ro"].action, "DELETE");
  assert.match(git(["branch", "-r"], sb.seed), /origin\/new-on-remote/, "the fetch ran: the new remote branch is known now");
  assert.equal(heads(), before.heads, "no local branch or tag was created");
  assert.equal(git(["rev-parse", "HEAD"], d), before.head);
  assert.equal(existsSync(path.join(sb.seed, ".git", "FETCH_HEAD")), before.fetchHead);
  assert.equal(git(["status", "--porcelain"], d), before.st);
  assert.ok(existsSync(d), "dry-run deletes nothing");
  cleanup(sb);
});

// ---------------------------------------------------------------------------
// Delta 2: pa-job / pa-ci job references
// ---------------------------------------------------------------------------

test("PLA-15149 d2: a recent pa-job whose cmd names the dir keeps it; a longer name, an old job and an unrelated job do not", async () => {
  const sb = sandbox();
  for (const n of ["PLA-20-a", "PLA-20-ab", "PLA-21-old", "PLA-22-rel", "PLA-23-none"]) sb.worktree(n);
  sb.setStatus({ "PLA-20": "done", "PLA-21": "done", "PLA-22": "done", "PLA-23": "done" });
  paJob(sb, "job-a", ["bash", "-c", `cd ${path.join(sb.wt, "PLA-20-a")} && node --test`]);
  paJob(sb, "job-old", ["bash", "-c", `cd ${path.join(sb.wt, "PLA-21-old")} && node --test`], 3);
  paJob(sb, "job-rel", ["bash", "-c", "cd ~/work/wt/PLA-22-rel && node --test"]);
  paJob(sb, "job-other", ["node", "--test", "x.test.mjs"]);
  const s = await sb.run();
  const by = sb.by(s);
  assert.deepEqual([by["PLA-20-a"].action, by["PLA-20-a"].reason], ["KEEP", "in-use(pa-job job-a)"]);
  assert.equal(by["PLA-20-ab"].action, "DELETE", "PLA-20-a is a prefix of PLA-20-ab: a name boundary, not a substring");
  assert.equal(by["PLA-21-old"].action, "DELETE", "a job older than WT_JOB_REF_RECENT_MS is no reference");
  assert.deepEqual([by["PLA-22-rel"].action, by["PLA-22-rel"].reason], ["KEEP", "in-use(pa-job job-rel)"]);
  assert.equal(by["PLA-23-none"].action, "DELETE");
  cleanup(sb);
});

test("PLA-15149 d2: a pa-job whose script file names the dir keeps it; the log mtime counts (a long-running job with an old meta)", async () => {
  const sb = sandbox();
  sb.worktree("PLA-24-script");
  sb.worktree("PLA-25-longrun");
  sb.worktree("PLA-26-free");
  sb.setStatus({ "PLA-24": "done", "PLA-25": "done", "PLA-26": "done" });
  const script = path.join(sb.home, "run.sh");
  writeFileSync(script, `#!/bin/bash\ncd ${path.join(sb.wt, "PLA-24-script")}\nnode --test\n`);
  paJob(sb, "job-script", ["bash", script]);
  paJob(sb, "job-long", ["bash", "-c", `cd ${path.join(sb.wt, "PLA-25-longrun")} && sleep 99999`], 3);
  setAge(path.join(sb.workDir, "pa-jobs", "job-long.log"), 0); // the log still grows
  const s = await sb.run();
  assert.deepEqual([sb.by(s)["PLA-24-script"].action, sb.by(s)["PLA-24-script"].reason], ["KEEP", "in-use(pa-job job-script script)"]);
  assert.deepEqual([sb.by(s)["PLA-25-longrun"].action, sb.by(s)["PLA-25-longrun"].reason], ["KEEP", "in-use(pa-job job-long)"]);
  assert.equal(sb.by(s)["PLA-26-free"].action, "DELETE");
  cleanup(sb);
});

test("PLA-15149 d2: a recent pa-ci job keeps a dir by path in its files or by issue number in its name; an old one does not", async () => {
  const sb = sandbox();
  for (const n of ["PLA-30-path", "PLA-31-num", "PLA-32-old", "PLA-33-free", "PLA-3-short"]) sb.worktree(n);
  sb.setStatus({ "PLA-30": "done", "PLA-31": "done", "PLA-32": "done", "PLA-33": "done", "PLA-3": "done" });
  paCiJob(sb, "x-run", `worktree ${path.join(sb.wt, "PLA-30-path")} sha=abc\n`);
  paCiJob(sb, "ab2-31-pr", "start name=ab2-31-pr\n");
  paCiJob(sb, "ab2-32-pr", "start name=ab2-32-pr\n", 3);
  const s = await sb.run();
  const by = sb.by(s);
  assert.deepEqual([by["PLA-30-path"].action, by["PLA-30-path"].reason], ["KEEP", "in-use(pa-ci job x-run)"]);
  assert.deepEqual([by["PLA-31-num"].action, by["PLA-31-num"].reason], ["KEEP", "in-use(pa-ci job ab2-31-pr)"]);
  assert.equal(by["PLA-32-old"].action, "DELETE");
  assert.equal(by["PLA-33-free"].action, "DELETE");
  assert.equal(by["PLA-3-short"].action, "DELETE", "the number 3 is not the number 30 or 31: whole-number match only");
  cleanup(sb);
});

test("PLA-15149 d2: an unreadable job dir = job-scan-failed = every dir KEEP; a missing job dir = no jobs", async () => {
  const sb = sandbox();
  sb.worktree("PLA-34-a");
  sb.setStatus({ "PLA-34": "done" });
  const sMissing = await sb.run();
  assert.equal(sb.by(sMissing)["PLA-34-a"].action, "DELETE");
  writeFileSync(path.join(sb.home, "not-a-dir"), "x");
  const s = await sb.run({ config: { ...sb.config, PA_JOBS_DIR: path.join(sb.home, "not-a-dir") } });
  assert.deepEqual([sb.by(s)["PLA-34-a"].action, sb.by(s)["PLA-34-a"].reason], ["KEEP", "job-scan-failed"]);
  const s2 = await sb.run({ config: { ...sb.config, PA_JOBS_DIR: path.join(sb.home, "not-a-dir") }, apply: true });
  assert.ok(existsSync(path.join(sb.wt, "PLA-34-a")), "--apply deletes nothing when the job scan failed");
  assert.equal(s2.categories.wtClosed.totals.deleted, 0);
  cleanup(sb);
});

test("PLA-15149 d2: a job that starts between the scan and the delete loop stops the delete (delete-time re-check reloads the job scan)", async () => {
  const sb = sandbox();
  const d = sb.worktree("PLA-35-race");
  sb.setStatus({ "PLA-35": "done" });
  const s = await sb.run({
    apply: true,
    sizeFn: (p) => { if (p === d) paJob(sb, "late-job", ["bash", "-c", `cd ${d} && node --test`]); return 1; },
  });
  assert.equal(sb.by(s)["PLA-35-race"].result, "skipped-at-delete(in-use(pa-job late-job))");
  assert.ok(existsSync(d));
  cleanup(sb);
});

test("PLA-15149 d2: collectJobRefs unit: unparseable meta is searched raw; reads are capped; a job dir that is a file is ignored", () => {
  const sb = sandbox();
  const dir = path.join(sb.workDir, "pa-jobs");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "bad.meta"), `{not json ${path.join(sb.wt, "PLA-9-x")}`);
  writeFileSync(path.join(sb.workDir, "pa-ci", "jobs", "stray-file"), "x");
  const r = collectJobRefs(Date.now(), { ...sb.config, WT_JOB_REF_READ_BYTES: 8 });
  assert.equal(r.ok, true);
  assert.equal(r.texts.length, 1);
  assert.ok(r.texts[0].text.length <= 8, "capped");
  assert.deepEqual(r.jobNames, []);
  cleanup(sb);
});

// ---------------------------------------------------------------------------
// Delta 3: sizes for KEEP rows, unverifiable reasons
// ---------------------------------------------------------------------------

test("PLA-15149 d3: KEEP dirs get a size too (own timeout WT_CHILD_DU_TIMEOUT_MS); DELETE keeps WT_SIZE_TIMEOUT_MS; totals show the kept bytes; the text output prints them", async () => {
  const sb = sandbox();
  sb.worktree("PLA-40-gone");
  sb.worktree("PLA-41-open");
  writeFileSync(path.join(sb.wt, "PLA-41-open", "big.bin"), Buffer.alloc(300 * 1024, 1));
  ageTree(path.join(sb.wt, "PLA-41-open"), 10);
  sb.setStatus({ "PLA-40": "done", "PLA-41": { status: "todo" } });
  const s = await sb.run();
  const by = sb.by(s);
  assert.equal(by["PLA-41-open"].action, "KEEP");
  assert.ok(by["PLA-41-open"].sizeBytes >= 300 * 1024, `KEEP size ${by["PLA-41-open"].sizeBytes}`);
  assert.notEqual(by["PLA-41-open"].sizeHuman, "-");
  const t = s.categories.wtClosed.totals;
  assert.equal(t.keptBytes, by["PLA-41-open"].sizeBytes);
  assert.equal(t.keptSizeUnknown, 0);
  assert.equal(t.wouldFreeBytes, by["PLA-40-gone"].sizeBytes, "wouldFree counts DELETE rows only");
  const lines = [];
  const orig = console.log;
  console.log = (m = "") => lines.push(String(m));
  try { printSummary(JSON.parse(JSON.stringify(s))); } finally { console.log = orig; }
  const text = lines.join("\n");
  assert.match(text, /KEEP\s+\d\S*\s+\S*PLA-41-open\s+\[open-issue\(status=todo\)\]/);
  assert.match(text, /total wt-closed: 2 dirs scanned, would delete 1, would free \S+, kept 1 \(\S+\)/);
  const timeouts = {};
  await sb.run({ config: { ...sb.config, WT_SIZE_TIMEOUT_MS: 111, WT_CHILD_DU_TIMEOUT_MS: 222 }, sizeFn: (p, c) => { timeouts[path.basename(p)] = c.WT_SIZE_TIMEOUT_MS; return 5; } });
  assert.equal(timeouts["PLA-40-gone"], 111);
  assert.equal(timeouts["PLA-41-open"], 222);
  cleanup(sb);
});

test("PLA-15149 d3: KEEP sizing has a total budget: once used up the rest are `unknown` (null, counted), never 0; DELETE rows are still sized", async () => {
  const sb = sandbox();
  sb.worktree("PLA-42-gone");
  for (const n of ["PLA-43-a", "PLA-43-b", "PLA-43-c"]) sb.worktree(n);
  sb.setStatus({ "PLA-42": "done", "PLA-43": { status: "todo" } });
  const sized = [];
  const s = await sb.run({ config: { ...sb.config, WT_CHILD_DU_BUDGET_MS: 0 }, sizeFn: (p) => { sized.push(path.basename(p)); return 7; } });
  const by = sb.by(s);
  assert.deepEqual(sized, ["PLA-42-gone"]);
  for (const n of ["PLA-43-a", "PLA-43-b", "PLA-43-c"]) assert.deepEqual([by[n].sizeBytes, by[n].sizeHuman], [null, "unknown"]);
  assert.equal(s.categories.wtClosed.totals.keptSizeUnknown, 3);
  assert.equal(by["PLA-42-gone"].sizeBytes, 7);
  cleanup(sb);
});

test("PLA-15149 d3: unverifiable(...) reasons: no .git, broken .git pointer (missing target, no gitdir line, unreadable), while a clone and a foreign worktree stay not-a-registered-worktree", async () => {
  const sb = sandbox();
  const plain = path.join(sb.wt, "PLA-50-plain");
  mkdirSync(plain);
  writeFileSync(path.join(plain, "a.txt"), "a");
  const gone = path.join(sb.wt, "PLA-51-gone");
  mkdirSync(gone);
  writeFileSync(path.join(gone, ".git"), `gitdir: ${path.join(sb.home, "no", "such", "gitdir")}\n`);
  const junk = path.join(sb.wt, "PLA-52-junk");
  mkdirSync(junk);
  writeFileSync(path.join(junk, ".git"), "not a pointer\n");
  const rel = path.join(sb.wt, "PLA-53-relative");
  mkdirSync(rel);
  writeFileSync(path.join(rel, ".git"), "gitdir: ../../no-such-admin-dir\n");
  const clone = path.join(sb.wt, "PLA-54-clone");
  git(["clone", "-q", sb.remote, clone], sb.home);
  const other = path.join(sb.home, "other");
  git(["clone", "-q", sb.remote, other], sb.home);
  git(["worktree", "add", "-q", "--detach", path.join(sb.wt, "PLA-55-foreign"), "origin/main"], other);
  sb.setStatus({ "PLA-50": "done", "PLA-51": "done", "PLA-52": "done", "PLA-53": "done", "PLA-54": "done", "PLA-55": "done" });
  for (const n of readdirSync(sb.wt)) ageTree(path.join(sb.wt, n), 10);
  const s = await sb.run({ apply: true });
  const r = (n) => sb.by(s)[n].reason;
  assert.equal(r("PLA-50-plain"), "unverifiable(no-git)");
  assert.equal(r("PLA-51-gone"), "unverifiable(broken-git-pointer)");
  assert.equal(r("PLA-52-junk"), "unverifiable(broken-git-pointer)");
  assert.equal(r("PLA-53-relative"), "unverifiable(broken-git-pointer)");
  assert.equal(r("PLA-54-clone"), "not-a-registered-worktree");
  assert.equal(r("PLA-55-foreign"), "not-a-registered-worktree");
  assert.equal(s.categories.wtClosed.totals.deleted, 0);
  for (const n of readdirSync(sb.wt)) assert.ok(existsSync(path.join(sb.wt, n)), n);
  assert.equal(unregisteredReason(path.join(sb.home, "no-such-dir")), "unverifiable(no-git)");
  cleanup(sb);
});

// ---------------------------------------------------------------------------
// Delta 4: strict scope
// ---------------------------------------------------------------------------

test("PLA-15149 d4: issueKeyOfDirName accepts only ^PLA-<n>(-suffix)?$", () => {
  assert.equal(issueKeyOfDirName("PLA-12759"), "PLA-12759");
  assert.equal(issueKeyOfDirName("PLA-12759-base"), "PLA-12759");
  assert.equal(issueKeyOfDirName("PLA-1-a.b_c-D"), "PLA-1");
  for (const bad of ["PLA-12726b", "PLA-1.bak", "PLA-1_x", "PLA-1-", "PLA-", "PLA-x", "PLA--1", "ABC-12-x", "JUK-86", "pla-1", "x-PLA-1", "ab-13979-pr", " PLA-1", "PLA-1 x", "PLA-1-a/b", "PLA-1\nx", "PLA-1-é"]) {
    assert.equal(issueKeyOfDirName(bad), null, JSON.stringify(bad));
  }
});

test("PLA-15149 d4: a clean closed worktree outside the scope is KEEP no-issue-key and its issue is never looked up; in-scope names are DELETE", async () => {
  const sb = sandbox();
  for (const n of ["ABC-5-x", "PLA-6b", "PLA-7.old", "PLA-8-ok", "PLA-9-a.b_c"]) sb.worktree(n);
  sb.setStatus({ "ABC-5": "done", "PLA-6": "done", "PLA-7": "done", "PLA-8": "done", "PLA-9": "done" });
  const lookups = [];
  const s = await sb.run({
    config: { ...sb.config, ISSUE_STATUS_FILE: "" },
    issueStatusEnv: { PAPERCLIP_API_URL: "http://h", PAPERCLIP_API_KEY: "k" },
    issueFetch: async (url) => { lookups.push(url.split("/").pop()); return { ok: true, status: 200, json: async () => ({ status: "done", completedAt: closedAgo(30).closedAt }) }; },
  });
  const by = sb.by(s);
  for (const n of ["ABC-5-x", "PLA-6b", "PLA-7.old"]) assert.deepEqual([by[n].action, by[n].reason], ["KEEP", "no-issue-key"], n);
  assert.equal(by["PLA-8-ok"].action, "DELETE");
  assert.equal(by["PLA-9-a.b_c"].action, "DELETE");
  assert.deepEqual(lookups.sort(), ["PLA-8", "PLA-9"]);
  cleanup(sb);
});

test("PLA-15149 d3: a full run measures each KEEP dir once: wt-closed reuses the size of the wt children block (and the cache is not part of --json)", async () => {
  const sb = sandbox();
  const d = sb.worktree("PLA-44-open");
  sb.setStatus({ "PLA-44": { status: "todo" } });
  const calls = [];
  const s = await sb.run({ only: undefined, sizeFn: (p) => { calls.push(p); return 4096; } });
  assert.equal(calls.filter((p) => p === d).length, 1, `sized ${calls.filter((p) => p === d).length} times`);
  assert.ok(s.wtChildren && s.wtChildren.children.some((c) => c.path === d && c.sizeBytes === 4096), "the children block has the size");
  assert.equal(sb.by(s)["PLA-44-open"].sizeBytes, 4096);
  assert.ok(!JSON.stringify(s).includes("wtSizeCache"));
  cleanup(sb);
});
