// PLA-15140: default-deny retention rule for <work>/wt (rule `wt-closed`).
// Sandbox only: every path is under a temp dir; nothing reads or deletes anything on the real host.
// Each check of the rule has a KEEP test (dirty, untracked, merge in progress, unpushed, issue open, API error,
// closed too recently, no close date, keep marker, reference, live process, lock, unregistered, ...) and one
// positive control that proves the same fixture IS deleted when every check passes.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, utimesSync, existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  CONFIG,
  createIssueStatusSource,
  gitWorktreeRemove,
  gitOperationInProgress,
  loadWorktreeRegistry,
  checkWorkDirsOverBudget,
  printSummary,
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
const gitDirOf = (d) => git(["rev-parse", "--absolute-git-dir"], d).trim();

// ---------------------------------------------------------------------------
// Positive control + the four checks of the rule
// ---------------------------------------------------------------------------

test("PLA-15140 control: a clean, pushed, registered worktree of an issue closed 30 d ago is DELETE; dry-run keeps it, --apply removes it with git worktree remove, a 2nd apply is a no-op", async () => {
  const sb = sandbox();
  const d = sb.worktree("PLA-1-ok");
  sb.setStatus({ "PLA-1": "done" });
  const dry = await sb.run();
  assert.equal(sb.by(dry)["PLA-1-ok"].action, "DELETE");
  assert.match(sb.by(dry)["PLA-1-ok"].reason, /^closed-issue\(done \d{4}-\d\d-\d\d\)\+clean\+pushed\+registered-worktree$/);
  assert.ok(sb.by(dry)["PLA-1-ok"].sizeBytes > 0, "a candidate has a size");
  assert.ok(existsSync(d), "dry-run deletes nothing");
  const applied = await sb.run({ apply: true });
  assert.equal(sb.by(applied)["PLA-1-ok"].result, "deleted");
  assert.ok(!existsSync(d));
  assert.doesNotMatch(git(["worktree", "list"], sb.seed), /PLA-1-ok/, "git no longer lists the worktree");
  assert.ok(applied.categories.wtClosed.registrationPrune !== null, "git worktree prune ran");
  const again = await sb.run({ apply: true });
  assert.equal(again.categories.wtClosed.totals.scanned, 0);
  cleanup(sb);
});

test("check 1 (issue state): open, unknown, closed < 7 d, no close date, and an exact-boundary case", async () => {
  const sb = sandbox();
  for (const n of ["PLA-10-open", "PLA-11-unknown", "PLA-12-recent", "PLA-13-nodate", "PLA-14-edge-in", "PLA-15-edge-out", "PLA-16-cancelled"]) sb.worktree(n);
  sb.setStatus({
    "PLA-10": { status: "in_progress" },
    "PLA-12": closedAgo(6.9),
    "PLA-13": { status: "done" }, // closed, but the source has no date
    "PLA-14": closedAgo(7.1),
    "PLA-15": closedAgo(6.99),
    "PLA-16": closedAgo(20, "cancelled"),
  });
  const s = await sb.run();
  const by = sb.by(s);
  assert.equal(by["PLA-10-open"].reason, "open-issue(status=in_progress)");
  assert.equal(by["PLA-11-unknown"].reason, "status-unknown");
  assert.equal(by["PLA-12-recent"].reason, "closed-recently(<7d)");
  assert.equal(by["PLA-13-nodate"].reason, "closed-date-unknown");
  assert.equal(by["PLA-14-edge-in"].action, "DELETE");
  assert.equal(by["PLA-15-edge-out"].reason, "closed-recently(<7d)");
  assert.equal(by["PLA-16-cancelled"].action, "DELETE");
  assert.equal(s.categories.wtClosed.totals.delete, 2);
  cleanup(sb);
});

test("check 1 (API error = keep): HTTP 500, 403, 404, a thrown fetch and an unparseable body keep the dir, and every error is counted", async () => {
  const sb = sandbox();
  const names = { "PLA-20": "500", "PLA-21": "403", "PLA-22": "404", "PLA-23": "throw", "PLA-24": "badjson", "PLA-25": "ok" };
  for (const k of Object.keys(names)) sb.worktree(`${k}-x`);
  const fetchImpl = async (url) => {
    const k = decodeURIComponent(url.split("/").pop());
    const mode = names[k];
    if (mode === "500") return { ok: false, status: 500, json: async () => ({}) };
    if (mode === "403") return { ok: false, status: 403, json: async () => ({}) };
    if (mode === "404") return { ok: false, status: 404, json: async () => ({}) };
    if (mode === "throw") throw new Error("ECONNREFUSED");
    if (mode === "badjson") return { ok: true, status: 200, json: async () => { throw new SyntaxError("bad"); } };
    return { ok: true, status: 200, json: async () => ({ status: "done", completedAt: closedAgo(30).closedAt }) };
  };
  const s = await sb.run({ config: { ...sb.config, ISSUE_STATUS_FILE: "" }, issueStatusEnv: { PAPERCLIP_API_URL: "http://127.0.0.1:3100", PAPERCLIP_API_KEY: "tok-test" }, issueFetch: fetchImpl, apply: true });
  const by = sb.by(s);
  for (const k of ["PLA-20", "PLA-21", "PLA-22", "PLA-23", "PLA-24"]) {
    assert.equal(by[`${k}-x`].reason, "status-unknown", k);
    assert.ok(existsSync(path.join(sb.wt, `${k}-x`)), `${k} survives an API error`);
  }
  assert.equal(by["PLA-25-x"].action, "DELETE");
  const sl = s.categories.wtClosed.statusLookups;
  assert.deepEqual([sl.lookups, sl.resolved, sl.unknown], [6, 1, 5]);
  assert.deepEqual(sl.httpErrors, { 500: 1, 403: 1, 404: 1 });
  assert.equal(s.categories.wtClosed.warning, undefined, "one lookup resolved: no all-failed warning");
  cleanup(sb);
});

test("check 1 (API cannot read issues): every lookup fails -> every dir kept and a loud WARN line, not a silent no-op", async () => {
  const sb = sandbox();
  sb.worktree("PLA-30-x");
  sb.worktree("PLA-31-x");
  const s = await sb.run({ config: { ...sb.config, ISSUE_STATUS_FILE: "" }, issueStatusEnv: { PAPERCLIP_API_URL: "http://h", PAPERCLIP_API_KEY: "tok-test" }, issueFetch: async () => ({ ok: false, status: 403, json: async () => ({}) }) });
  assert.match(s.categories.wtClosed.warning, /^WARN: 0 of 2 issue lookups returned a status \(HTTP \{"403":2\}\)/);
  assert.equal(s.categories.wtClosed.totals.delete, 0);
  const lines = [];
  const orig = console.log;
  console.log = (m = "") => lines.push(String(m));
  try { printSummary(JSON.parse(JSON.stringify(s))); } finally { console.log = orig; }
  assert.match(lines.join("\n"), /WARN: 0 of 2 issue lookups/);
  assert.match(lines.join("\n"), /issue status source: http:\/\/h\/api\/issues\/<KEY> \(env\); lookups 2, resolved 0, unknown 2/);
  cleanup(sb);
});

test("status source: no env pair -> the scoped janitor key file; the key is only in the Authorization header", async () => {
  const sb = sandbox();
  sb.worktree("PLA-40-x");
  const keyFile = path.join(sb.home, "janitor.key");
  const TOKEN = "tok-JANITOR-0123456789";
  writeFileSync(keyFile, `${TOKEN}\n`);
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, auth: init.headers.Authorization });
    return { ok: true, status: 200, json: async () => ({ status: "cancelled", cancelledAt: closedAgo(9).closedAt }) };
  };
  const s = await sb.run({ config: { ...sb.config, ISSUE_STATUS_FILE: "", PAPERCLIP_KEY_FILE_PATH: keyFile }, issueStatusEnv: {}, issueFetch: fetchImpl });
  assert.equal(sb.by(s)["PLA-40-x"].action, "DELETE", "cancelledAt is the close date of a cancelled issue");
  assert.equal(seen.length, 1);
  assert.equal(seen[0].auth, `Bearer ${TOKEN}`);
  assert.match(seen[0].url, /\/api\/issues\/PLA-40$/);
  assert.match(s.categories.wtClosed.statusLookups.source, /\(janitor key file\)$/);
  assert.equal(JSON.stringify(s).includes(TOKEN), false, "the key is never in the summary");
  // env pair wins over the key file; neither = skipped
  const src = createIssueStatusSource({ config: { ...sb.config, ISSUE_STATUS_FILE: "", PAPERCLIP_KEY_FILE_PATH: keyFile }, env: { PAPERCLIP_API_URL: "http://e", PAPERCLIP_API_KEY: "k" }, fetchImpl });
  assert.match(src.source, /\(env\)$/);
  const none = createIssueStatusSource({ config: { ...sb.config, ISSUE_STATUS_FILE: "" }, env: {}, fetchImpl });
  assert.equal(none.ok, false);
  cleanup(sb);
});

test("check 2 (clean tree): modified tracked file, untracked file, staged file are all KEEP dirty (AC1: like PLA-12935 / PLA-13021)", async () => {
  const sb = sandbox();
  const a = sb.worktree("PLA-50-modified");
  writeFileSync(path.join(a, "f.txt"), "changed");
  const b = sb.worktree("PLA-51-untracked");
  writeFileSync(path.join(b, "new.txt"), "n");
  const c = sb.worktree("PLA-52-staged");
  writeFileSync(path.join(c, "s.txt"), "s");
  git(["add", "s.txt"], c);
  for (const d of [a, b, c]) ageTree(d, 10);
  sb.setStatus({ "PLA-50": "done", "PLA-51": "done", "PLA-52": "done" });
  const s = await sb.run({ apply: true });
  for (const n of ["PLA-50-modified", "PLA-51-untracked", "PLA-52-staged"]) {
    assert.deepEqual([sb.by(s)[n].action, sb.by(s)[n].reason], ["KEEP", "dirty"], n);
    assert.ok(existsSync(path.join(sb.wt, n)));
  }
  cleanup(sb);
});

test("check 2 (no operation in progress): a merge with conflicts (AC1: like PLA-13249) and a clean tree with MERGE_HEAD / rebase-merge are KEEP", async () => {
  const sb = sandbox();
  // a real conflicted merge
  const conflict = sb.worktree("PLA-60-conflict");
  git(["checkout", "-q", "-b", "side"], conflict);
  writeFileSync(path.join(conflict, "f.txt"), "side");
  git(["commit", "-q", "-am", "side"], conflict);
  git(["checkout", "-q", "--detach", "origin/main"], conflict);
  writeFileSync(path.join(conflict, "f.txt"), "main2");
  git(["commit", "-q", "-am", "main2"], conflict);
  try { git(["merge", "side"], conflict); } catch { /* conflict expected */ }
  assert.match(git(["status", "--porcelain"], conflict), /^UU f\.txt/m, "sanity: unresolved conflict");
  // clean porcelain, but a merge marker file / rebase dir exists (git status would be clean)
  const marker = sb.worktree("PLA-61-mergehead");
  writeFileSync(path.join(gitDirOf(marker), "MERGE_HEAD"), `${git(["rev-parse", "HEAD"], marker).trim()}\n`);
  const rebase = sb.worktree("PLA-62-rebase");
  mkdirSync(path.join(gitDirOf(rebase), "rebase-merge"));
  const cp = sb.worktree("PLA-63-cherry");
  writeFileSync(path.join(gitDirOf(cp), "CHERRY_PICK_HEAD"), `${git(["rev-parse", "HEAD"], cp).trim()}\n`);
  assert.equal(git(["status", "--porcelain"], marker), "", "sanity: porcelain is clean while MERGE_HEAD exists");
  assert.equal(gitOperationInProgress(marker), "MERGE_HEAD");
  const none = sb.worktree("PLA-64-none");
  assert.equal(gitOperationInProgress(none), null);
  for (const d of [conflict, marker, rebase, cp, none]) ageTree(d, 10);
  sb.setStatus({ "PLA-60": "done", "PLA-61": "done", "PLA-62": "done", "PLA-63": "done", "PLA-64": "done" });
  const s = await sb.run({ apply: true });
  const by = sb.by(s);
  assert.equal(by["PLA-60-conflict"].reason, "dirty");
  assert.equal(by["PLA-61-mergehead"].reason, "operation-in-progress(MERGE_HEAD)");
  assert.equal(by["PLA-62-rebase"].reason, "operation-in-progress(rebase-merge)");
  assert.equal(by["PLA-63-cherry"].reason, "operation-in-progress(CHERRY_PICK_HEAD)");
  assert.equal(by["PLA-64-none"].action, "DELETE");
  for (const n of ["PLA-60-conflict", "PLA-61-mergehead", "PLA-62-rebase", "PLA-63-cherry"]) assert.ok(existsSync(path.join(sb.wt, n)), n);
  cleanup(sb);
});

test("check 3 (pushed): a commit that is on no remote branch is KEEP unpushed; pushing it makes the same dir DELETE", async () => {
  const sb = sandbox();
  const d = sb.worktree("PLA-70-local");
  writeFileSync(path.join(d, "local.txt"), "l");
  git(["add", "."], d);
  git(["commit", "-q", "-m", "local only"], d);
  ageTree(d, 10);
  sb.setStatus({ "PLA-70": "done" });
  const s1 = await sb.run({ apply: true });
  assert.deepEqual([sb.by(s1)["PLA-70-local"].action, sb.by(s1)["PLA-70-local"].reason], ["KEEP", "unpushed"]);
  assert.ok(existsSync(d));
  git(["push", "-q", "origin", "HEAD:refs/heads/pla-70"], d);
  git(["fetch", "-q", "origin"], sb.seed);
  const s2 = await sb.run();
  assert.equal(sb.by(s2)["PLA-70-local"].action, "DELETE");
  cleanup(sb);
});

test("check 4 (guards): .janitor-keep marker, live reference, denylist, live process, failed process scan, lock, DB-registered -> KEEP", async () => {
  const sb = sandbox();
  appendFileSync(path.join(sb.seed, ".git", "info", "exclude"), ".janitor-keep\n"); // the marker must not make the checkout dirty
  const marked = sb.worktree("PLA-80-marked");
  writeFileSync(path.join(marked, ".janitor-keep"), "");
  const ref = sb.worktree("PLA-81-ref");
  const deny = sb.worktree("PLA-82-deny");
  const inuse = sb.worktree("PLA-83-inuse");
  const locked = sb.worktree("PLA-84-locked");
  git(["worktree", "lock", "--reason", "someone said keep", locked], sb.seed);
  const reg = sb.worktree("PLA-85-dbreg");
  const ok = sb.worktree("PLA-86-ok");
  for (const d of [marked, ref, deny, inuse, locked, reg, ok]) ageTree(d, 10);
  sb.setStatus({ "PLA-80": "done", "PLA-81": "done", "PLA-82": "done", "PLA-83": "done", "PLA-84": "done", "PLA-85": "done", "PLA-86": "done" });
  const s = await sb.run({
    apply: true,
    loadReferences: async () => ({ status: "ok", refs: [{ path: ref, source: "routine title" }], errors: [] }),
    loadDenylistFn: async () => ({ status: "ok", entries: [{ path: deny, source: "denylist-file" }], errors: [] }),
    loadRegistered: async () => ({ status: "ok", paths: [reg], source: "test" }),
    liveFn: () => ({ ok: true, paths: new Set([path.join(inuse, "packages", "x")]) }),
  });
  const by = sb.by(s);
  assert.equal(by["PLA-80-marked"].reason, "keep-marker");
  assert.equal(by["PLA-81-ref"].reason, "referenced(routine title)");
  assert.match(by["PLA-82-deny"].reason, /^denylist\(/);
  assert.equal(by["PLA-83-inuse"].reason, "in-use(live process)");
  assert.equal(by["PLA-84-locked"].reason, "locked-worktree");
  assert.equal(by["PLA-85-dbreg"].reason, "db-registered");
  assert.equal(by["PLA-86-ok"].result, "deleted");
  for (const d of [marked, ref, deny, inuse, locked, reg]) assert.ok(existsSync(d), d);
  // a failed live-process scan keeps everything
  const f = sb.worktree("PLA-87-scanfail");
  ageTree(f, 10);
  sb.setStatus({ "PLA-87": "done" });
  const s2 = await sb.run({ apply: true, liveFn: () => ({ ok: false, error: "proc unreadable" }) });
  assert.equal(sb.by(s2)["PLA-87-scanfail"].reason, "live-process-scan-failed");
  assert.ok(existsSync(f));
  // failed reference lookup = guard unavailable = nothing deleted
  const s3 = await sb.run({ apply: true, loadReferences: async () => ({ status: "error", refs: [], errors: ["crontab unreadable"] }) });
  assert.match(sb.by(s3)["PLA-87-scanfail"].reason, /^guard-unavailable\(/);
  assert.ok(existsSync(f));
  cleanup(sb);
});

test("scope: standalone clones, dirs without .git, loose files and names without an issue key are KEEP (report-only), never touched", async () => {
  const sb = sandbox();
  const clone = path.join(sb.wt, "PLA-90-clone");
  git(["clone", "-q", sb.remote, clone], sb.home);
  ageTree(clone, 10);
  const plain = path.join(sb.wt, "PLA-91-plain");
  mkdirSync(plain);
  writeFileSync(path.join(plain, "a.txt"), "a");
  ageTree(plain, 10);
  writeFileSync(path.join(sb.wt, "PLA-92.run.sh"), "#!/bin/sh\n");
  writeFileSync(path.join(sb.wt, "PLA-92.summary.json"), "{}");
  sb.worktree("sync-tag");
  sb.setStatus({ "PLA-90": "done", "PLA-91": "done", "PLA-92": "done" });
  const s = await sb.run({ apply: true });
  const by = sb.by(s);
  assert.equal(by["PLA-90-clone"].reason, "not-a-registered-worktree");
  assert.equal(by["PLA-91-plain"].reason, "unverifiable(no-git)"); // PLA-15149 (v4): was not-a-registered-worktree
  assert.equal(by["PLA-92.run.sh"].reason, "not-a-directory");
  assert.equal(by["PLA-92.summary.json"].reason, "not-a-directory");
  assert.equal(by["sync-tag"].reason, "no-issue-key");
  assert.equal(s.categories.wtClosed.totals.deleted, 0);
  for (const n of ["PLA-90-clone", "PLA-91-plain", "PLA-92.run.sh", "PLA-92.summary.json", "sync-tag"]) assert.ok(existsSync(path.join(sb.wt, n)), n);
  cleanup(sb);
});

// ---------------------------------------------------------------------------
// Removal method, delete-time re-check, per-run cap
// ---------------------------------------------------------------------------

test("removal: git worktree remove WITHOUT --force: a dirty worktree is refused by git and survives; a clean one is removed and unregistered", () => {
  const sb = sandbox();
  const dirty = sb.worktree("PLA-100-dirty");
  writeFileSync(path.join(dirty, "unsaved.txt"), "work");
  const r1 = gitWorktreeRemove(sb.seed, dirty, sb.config);
  assert.equal(r1.ok, false);
  assert.match(r1.error, /contains modified or untracked files|use --force/);
  assert.ok(existsSync(path.join(dirty, "unsaved.txt")), "the unsaved file is still there");
  const clean = sb.worktree("PLA-101-clean");
  assert.deepEqual(gitWorktreeRemove(sb.seed, clean, sb.config), { ok: true });
  assert.ok(!existsSync(clean));
  assert.doesNotMatch(git(["worktree", "list"], sb.seed), /PLA-101-clean/);
  // the source never passes --force or falls back to rm for this rule
  const body = readFileSync(new URL("./host-disk-janitor.mjs", import.meta.url), "utf8");
  const fn = body.slice(body.indexOf("export function gitWorktreeRemove"), body.indexOf("export async function evaluateWtClosedEntry"));
  assert.ok(fn.includes('["worktree", "remove", dirPath]'));
  assert.equal(/--force|rmSync/.test(fn), false);
  cleanup(sb);
});

test("delete-time re-check: a worktree that turns dirty (or whose issue reopens) after the scan is skipped, never removed", async () => {
  const sb = sandbox();
  const d = sb.worktree("PLA-110-race");
  const r = sb.worktree("PLA-111-reopen");
  sb.setStatus({ "PLA-110": "done", "PLA-111": "done" });
  let calls = 0;
  // sizeFn runs after the scan and before the delete loop: a user edits the tree in between
  const sizeFn = (p) => {
    if (p === d) {
      writeFileSync(path.join(d, "late.txt"), "late edit");
      ageTree(d, 10); // old mtimes: the delete-time check must catch it as DIRTY, not as young
    }
    return 1;
  };
  const stats = { reopened: false };
  const fetchImpl = async (url) => {
    calls += 1;
    const status = url.endsWith("/PLA-111") && stats.reopened ? "in_progress" : "done";
    return { ok: true, status: 200, json: async () => ({ status, completedAt: closedAgo(30).closedAt }) };
  };
  const s = await sb.run({
    apply: true,
    sizeFn: (p) => { if (p === r) stats.reopened = true; return sizeFn(p); },
    config: { ...sb.config, ISSUE_STATUS_FILE: "" },
    issueStatusEnv: { PAPERCLIP_API_URL: "http://h", PAPERCLIP_API_KEY: "k" },
    issueFetch: fetchImpl,
  });
  assert.equal(sb.by(s)["PLA-110-race"].result, "skipped-at-delete(dirty)");
  assert.equal(sb.by(s)["PLA-111-reopen"].result, "skipped-at-delete(open-issue(status=in_progress))");
  assert.ok(existsSync(path.join(d, "late.txt")) && existsSync(r));
  assert.ok(calls >= 4, "delete-time lookups are fresh (not served from the scan-time cache)");
  cleanup(sb);
});

test("per-run cap: at most WT_CLOSED_MAX_DELETE_PER_RUN worktrees are removed; the rest are deferred and go next run", async () => {
  const sb = sandbox();
  for (const n of [1, 2, 3, 4, 5]) sb.worktree(`PLA-12${n}-x`);
  sb.setStatus(Object.fromEntries([1, 2, 3, 4, 5].map((n) => [`PLA-12${n}`, "done"])));
  const cfg = { ...sb.config, WT_CLOSED_MAX_DELETE_PER_RUN: 2 };
  const s1 = await sb.run({ apply: true, config: cfg });
  assert.equal(s1.categories.wtClosed.totals.deleted, 2);
  assert.equal(s1.categories.wtClosed.candidates.filter((c) => /^deferred\(per-run cap 2/.test(c.result || "")).length, 3);
  assert.equal(readdirSync(sb.wt).length, 3);
  const s2 = await sb.run({ apply: true, config: cfg });
  assert.equal(s2.categories.wtClosed.totals.deleted, 2);
  const s3 = await sb.run({ apply: true, config: cfg });
  assert.equal(s3.categories.wtClosed.totals.deleted, 1);
  assert.equal(readdirSync(sb.wt).length, 0);
  assert.equal(CONFIG.WT_CLOSED_MAX_DELETE_PER_RUN, 20);
  assert.equal(CONFIG.WT_CLOSED_MIN_CLOSED_DAYS, 7);
  cleanup(sb);
});

// ---------------------------------------------------------------------------
// Opt-in, AC3 (refill watch), dry-run output
// ---------------------------------------------------------------------------

test("opt-in: a normal full --apply run only REPORTS the rule; --enable-rules wt-closed deletes (nothing is installed enabled)", async () => {
  const sb = sandbox();
  const d = sb.worktree("PLA-130-x");
  sb.setStatus({ "PLA-130": "done" });
  const full = { only: null, apply: true, sizeFn: () => 1 };
  const off = await sb.run(full);
  assert.equal(sb.by(off)["PLA-130-x"].action, "DELETE");
  assert.ok(existsSync(d), "report-only on a full --apply run");
  assert.match(off.categories.wtClosed.reportOnly, /--enable-rules wt-closed/);
  const on = await sb.run({ ...full, enableRules: "wt-closed" });
  assert.ok(!existsSync(d));
  assert.equal(on.categories.wtClosed.totals.deleted, 1);
  cleanup(sb);
});

test("AC3: the refill watch never sizes <work>/wt as one dir, so it is never `size unknown`; other work dirs still are", () => {
  const sb = sandbox();
  sb.worktree("PLA-140-x");
  mkdirSync(path.join(sb.workDir, "other"));
  const sized = [];
  const r = checkWorkDirsOverBudget({ workDir: sb.workDir, config: sb.config, sizeFn: (p) => { sized.push(path.basename(p)); return null; } });
  assert.ok(!sized.includes("wt"), "wt is not sized as a whole");
  assert.deepEqual(r.unsized.sort(), ["other", "pa-ci"].sort());
  assert.ok(!r.unsized.includes("wt") && !r.findings.some((f) => f.name === "wt"));
  cleanup(sb);
});

test("dry-run output: a candidate line has size + reason, a KEEP line has the reason; the text names the rule root and totals", async () => {
  const sb = sandbox();
  sb.worktree("PLA-150-gone");
  sb.worktree("PLA-151-open");
  sb.setStatus({ "PLA-150": "done", "PLA-151": { status: "todo" } });
  const s = await sb.run({ apply: false });
  const lines = [];
  const orig = console.log;
  console.log = (m = "") => lines.push(String(m));
  try { printSummary(JSON.parse(JSON.stringify(s))); } finally { console.log = orig; }
  const text = lines.join("\n");
  assert.match(text, /wt-closed: root .*\/work\/wt/);
  assert.match(text, /DELETE\s+\S+\s+\S*PLA-150-gone\s+\[closed-issue\(done \d{4}-\d\d-\d\d\)\+clean\+pushed\+registered-worktree\]/);
  assert.match(text, /KEEP\s+\d\S*\s+\S*PLA-151-open\s+\[open-issue\(status=todo\)\]/); // PLA-15149 (v4): KEEP rows have a size
  assert.match(text, /total wt-closed: 2 dirs scanned, would delete 1, would free /);
  cleanup(sb);
});
