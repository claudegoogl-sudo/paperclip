// PLA-15134: (1) wt-closed and pa-ci-jobs delete only when opted in (a full --apply run only reports them);
// (2) every size counts only bytes that deleting the path really frees (hard-linked pnpm store files are left out).
// Sandbox only: every path is under a temp dir, nothing reads or deletes anything on the real host.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, linkSync, utimesSync, existsSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  CONFIG,
  parseEnableRules,
  parseFindSizes,
  linkAwareBytes,
  linkAwareTree,
  boundedDuBytes,
  dirSizeBytes,
  runWtChildSizes,
  runTopdirsSnapshot,
  loadWorktreeRegistry,
  run as runRaw,
} from "./host-disk-janitor.mjs";

const MB = 1024 ** 2;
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

/** Sandbox: bare remote + seed, <work>/wt, <work>/pa-ci/jobs, a status file, a hermetic config. */
function sandbox() {
  const home = mk("janitor-optin-");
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
  const jobs = path.join(workDir, "pa-ci", "jobs");
  const ciRepo = path.join(workDir, "pa-ci", "repo");
  for (const d of [wt, jobs, ciRepo]) mkdirSync(d, { recursive: true });
  const statusFile = path.join(home, "status.json");
  const statuses = {};
  const config = {
    ...CONFIG,
    WORKTREE_SCAN_DIRS: [workDir],
    WORKTREE_HOME_GLOB_ROOT: home,
    WORKTREE_HOME_GLOB_PATTERNS: [],
    WORKTREE_OBJECT_STORE_DIR: seed,
    ISSUE_STATUS_FILE: statusFile,
    PROTECTED_PATHS: [path.join(home, "instance", "workspaces"), path.join(home, "instance", "data"), ciRepo],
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
  appendFileSync(path.join(seed, ".git", "info", "exclude"), "node_modules\ndist\n"); // PLA-15147: own bytes live in dist/ (an allowed ignored dir); linked worktrees read the shared exclude file (a worktree must stay clean)
  const sb = {
    home, wt, jobs, workDir, config, statuses,
    // a plain string status gets a close date 30 days ago (PLA-15140: the 7-day rule needs one)
    setStatus(obj) {
      for (const [k, v] of Object.entries(obj)) statuses[k] = typeof v === "string" ? { status: v, closedAt: new Date(Date.now() - 30 * DAY).toISOString() } : v;
      writeFileSync(statusFile, JSON.stringify(statuses));
    },
    // PLA-15140: wt-closed deletes registered worktrees only, so the fixture is a linked worktree of the seed repo.
    clone(name, ageDays = 10) {
      const d = path.join(wt, name);
      git(["worktree", "add", "-q", "--detach", d, "origin/main"], seed);
      ageTree(d, ageDays);
      return d;
    },
    job(name, ageDays = 30) {
      const d = path.join(jobs, name);
      mkdirSync(d);
      writeFileSync(path.join(d, "run.log"), "log");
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
        issueStatusEnv: {},
        ...opts,
      }),
  };
  sb.setStatus({});
  return sb;
}

/** A pnpm-like tree: <dir>/node_modules/.pnpm/pkg<i> = hard links into `store` (outside), plus own files. */
function pnpmLike(dir, store, { files = 5, linksPerFile = 3 } = {}) {
  mkdirSync(store, { recursive: true });
  const nm = path.join(dir, "node_modules", ".pnpm");
  mkdirSync(nm, { recursive: true });
  for (let i = 0; i < files; i += 1) {
    const sf = path.join(store, `pkg${i}-${path.basename(dir)}`);
    writeFileSync(sf, Buffer.alloc(MB, i + 1));
    linkSync(sf, path.join(nm, `pkg${i}`));
    for (let k = 0; k < linksPerFile - 1; k += 1) linkSync(sf, path.join(store, `extra${i}-${k}-${path.basename(dir)}`)); // link count 3, all outside dir
  }
  mkdirSync(path.join(dir, "dist"), { recursive: true }); // PLA-15147 (v3.1): ignored files outside the allowlist keep the dir, so the dir's own bytes sit in dist/
  writeFileSync(path.join(dir, "dist", "own.bin"), Buffer.alloc(100 * 1024, 9));
  const exclude = path.join(dir, ".git", "info", "exclude");
  if (existsSync(path.dirname(exclude))) appendFileSync(exclude, "node_modules\ndist\n"); // a clone must stay clean (untracked = KEEP dirty)
}
const duBytes = (p) => Number(execFileSync("du", ["-sk", p], { encoding: "utf8" }).split(/\s/)[0]) * 1024;

// ---------------------------------------------------------------------------
// AC1: opt-in
// ---------------------------------------------------------------------------

test("parseEnableRules: empty -> none, known names -> set, unknown/typo throws", () => {
  assert.equal(parseEnableRules(null).size, 0);
  assert.equal(parseEnableRules("").size, 0);
  assert.deepEqual([...parseEnableRules("wt-closed, pa-ci-jobs")], ["wt-closed", "pa-ci-jobs"]);
  assert.deepEqual([...parseEnableRules("pa-ci-jobs")], ["pa-ci-jobs"]);
  assert.throws(() => parseEnableRules("wt-closed,backups"), /unsupported/);
  assert.throws(() => parseEnableRules("wt-closd"), /unsupported/);
});

test("AC1: full --apply on 8 closed worktrees + 349 old CI job folders deletes none of them (report only)", async () => {
  const sb = sandbox();
  const keys = {};
  const wts = [];
  for (let i = 0; i < 8; i += 1) {
    wts.push(sb.clone(`PLA-${900 + i}-closed`, 10));
    keys[`PLA-${900 + i}`] = "done";
  }
  sb.setStatus(keys);
  const jobs = [];
  for (let i = 0; i < 349; i += 1) jobs.push(sb.job(`job-${i}`, 30));
  const s = await sb.run({ apply: true });
  assert.equal(s.mode, "apply");
  assert.ok(wts.every((d) => existsSync(d)), "all 8 worktrees still there");
  assert.ok(jobs.every((d) => existsSync(d)), "all 349 job folders still there");
  const w = s.categories.wtClosed;
  const j = s.categories.paCiJobs;
  assert.equal(w.candidates.filter((c) => c.action === "DELETE").length, 8, "still REPORTED as delete candidates");
  assert.equal(j.candidates.filter((c) => c.action === "DELETE").length, 349);
  assert.equal(w.totals.deleted, 0);
  assert.equal(j.totals.deleted, 0);
  assert.ok(w.candidates.every((c) => c.result === undefined) && j.candidates.every((c) => c.result === undefined));
  assert.match(w.reportOnly, /report-only/);
  assert.match(j.reportOnly, /report-only/);
  rmSync(sb.home, { recursive: true, force: true });
});

test("AC1: --enable-rules opts a full --apply run in, one rule at a time; a dry-run never deletes", async () => {
  const sb = sandbox();
  const w1 = sb.clone("PLA-950-a", 10);
  sb.setStatus({ "PLA-950": "done" });
  const j1 = sb.job("job-x", 30);
  // dry-run + enable: still nothing
  await sb.run({ apply: false, enableRules: "wt-closed,pa-ci-jobs" });
  assert.ok(existsSync(w1) && existsSync(j1));
  // only the jobs rule enabled
  const a = await sb.run({ apply: true, enableRules: "pa-ci-jobs" });
  assert.ok(existsSync(w1), "wt-closed was not enabled");
  assert.ok(!existsSync(j1), "pa-ci-jobs was enabled");
  assert.equal(a.categories.paCiJobs.reportOnly, undefined);
  assert.match(a.categories.wtClosed.reportOnly, /report-only/);
  // both
  const b = await sb.run({ apply: true, enableRules: ["wt-closed", "pa-ci-jobs"] });
  assert.ok(!existsSync(w1));
  assert.equal(b.categories.wtClosed.totals.deleted, 1);
  rmSync(sb.home, { recursive: true, force: true });
});

test("AC1: --only wt-closed,pa-ci-jobs --apply is an explicit opt-in and still deletes; existing rules are unchanged", async () => {
  const sb = sandbox();
  const w1 = sb.clone("PLA-960-a", 10);
  sb.setStatus({ "PLA-960": "done" });
  const j1 = sb.job("job-y", 30);
  await sb.run({ apply: true, only: "wt-closed,pa-ci-jobs" });
  assert.ok(!existsSync(w1) && !existsSync(j1));
  rmSync(sb.home, { recursive: true, force: true });
});

test("AC1: CLI rejects --enable-rules with no value or an unknown rule (exit 2), before anything runs", () => {
  const script = path.join(path.dirname(new URL(import.meta.url).pathname), "host-disk-janitor.mjs");
  const home = mk("janitor-optin-cli-");
  const env = { ...process.env, HOME: home, PLA_JANITOR_STATE_DIR: path.join(home, "state") };
  for (const args of [["--enable-rules"], ["--enable-rules", "backups"], ["--enable-rules=nope"]]) {
    assert.throws(() => execFileSync("node", [script, ...args], { env, stdio: "pipe" }), (e) => e.status === 2 && /enable-rules/.test(String(e.stderr)));
  }
  rmSync(home, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// AC2: hard-link aware sizes
// ---------------------------------------------------------------------------

test("parseFindSizes: link count 1 counts; a link group counts only when every link is in the output", () => {
  // 8 + 2 plain blocks = 10 -> 5120 B. Group A: nlink 3, all 3 inside -> 4 blocks. Group B: nlink 3, 1 inside -> shared 6 blocks.
  const text = ["8", "2", "L 1 100 3 4", "L 1 100 3 4", "L 1 100 3 4", "L 1 200 3 6", ""].join("\n");
  assert.deepEqual(parseFindSizes(text), { bytes: (10 + 4) * 512, sharedBytes: 6 * 512 });
  assert.deepEqual(parseFindSizes(""), { bytes: 0, sharedBytes: 0 });
});

test("AC2: linkAwareBytes / boundedDuBytes leave out files hard-linked outside the dir; du still counts them", () => {
  const root = mk("janitor-links-");
  const wt = path.join(root, "wt1");
  mkdirSync(wt);
  pnpmLike(wt, path.join(root, "store"));
  const du = duBytes(wt);
  assert.ok(du >= 5 * MB, "plain du counts the linked files");
  const r = linkAwareBytes(wt, 60000);
  assert.ok(r.sharedBytes >= 5 * MB, "the linked files are reported as shared");
  assert.ok(r.bytes < 400 * 1024, `only own files + dirs counted (got ${r.bytes})`);
  assert.ok(r.bytes >= 100 * 1024);
  assert.equal(boundedDuBytes(wt, 60000), r.bytes);
  assert.ok(dirSizeBytes(wt) < 400 * 1024 && dirSizeBytes(wt) >= 100 * 1024, "JS walk agrees");
  assert.equal(boundedDuBytes(path.join(root, "missing"), 60000), null);
  rmSync(root, { recursive: true, force: true });
});

test("AC2: a file linked twice INSIDE the dir counts once; a file linked from outside does not count", () => {
  const root = mk("janitor-links2-");
  const d = path.join(root, "d");
  mkdirSync(path.join(d, "sub"), { recursive: true });
  writeFileSync(path.join(d, "a"), Buffer.alloc(MB, 1));
  linkSync(path.join(d, "a"), path.join(d, "sub", "a2"));
  writeFileSync(path.join(root, "outside"), Buffer.alloc(MB, 2));
  linkSync(path.join(root, "outside"), path.join(d, "o"));
  const find = linkAwareBytes(d, 60000);
  assert.ok(find.bytes >= MB && find.bytes < 1.5 * MB, `a counted once, o not counted (got ${find.bytes})`);
  assert.ok(find.sharedBytes >= MB);
  const js = dirSizeBytes(d);
  assert.ok(js >= MB && js < MB + 100 * 1024, `JS walk: a counted once (apparent), o not counted (got ${js})`);
  rmSync(root, { recursive: true, force: true });
});

test("AC2: wt-closed candidates and `would free` ignore hard-linked files (the 13.65 GB vs 2.7 GB case, scaled down)", async () => {
  const sb = sandbox();
  const store = path.join(sb.home, "pnpm-store");
  const keys = {};
  for (let i = 0; i < 4; i += 1) {
    const d = sb.clone(`PLA-97${i}-closed`, 10);
    keys[`PLA-97${i}`] = "done";
    pnpmLike(d, store, { files: 6, linksPerFile: 4 });
    ageTree(d, 10);
  }
  sb.setStatus(keys);
  const s = await sb.run({ only: "wt-closed" });
  const cat = s.categories.wtClosed;
  assert.equal(cat.candidates.length, 4);
  for (const c of cat.candidates) {
    assert.equal(c.action, "DELETE");
    assert.ok(duBytes(c.path) >= 6 * MB, "plain du would have said 6 MB+ per candidate");
    assert.ok(c.sizeBytes < 1 * MB, `candidate counts own bytes only (got ${c.sizeBytes})`);
  }
  assert.ok(cat.totals.wouldFreeBytes < 4 * MB, `would free ${cat.totals.wouldFreeBytes}`);
  rmSync(sb.home, { recursive: true, force: true });
});

test("AC2: the pa-ci-jobs rule sizes with the same link-aware count", async () => {
  const sb = sandbox();
  const store = path.join(sb.home, "store");
  const j = sb.job("job-linked", 30);
  pnpmLike(j, store, { files: 4, linksPerFile: 2 });
  ageTree(j, 30);
  const s = await sb.run({ only: "pa-ci-jobs" });
  const c = s.categories.paCiJobs.candidates.find((x) => x.name === "job-linked");
  assert.equal(c.action, "DELETE");
  assert.ok(c.sizeBytes < 1 * MB, `got ${c.sizeBytes}`);
  rmSync(sb.home, { recursive: true, force: true });
});

test("AC2: per-child wt sizes (runWtChildSizes, default size function) are link-aware", () => {
  const sb = sandbox();
  const d = path.join(sb.wt, "child1");
  mkdirSync(d);
  pnpmLike(d, path.join(sb.home, "store"));
  const summary = {};
  const cat = runWtChildSizes(summary, { config: sb.config, nowMs: Date.now() });
  const child = cat.children.find((c) => c.name === "child1");
  assert.ok(child.sizeBytes < 1 * MB && child.sizeBytes >= 100 * 1024, `got ${child.sizeBytes}`);
  assert.equal(cat.totalBytes, child.sizeBytes);
  rmSync(sb.home, { recursive: true, force: true });
});

test("AC2: the top-dirs snapshot (linkAwareTree) leaves out hard-linked files and reports them as sharedBytes", () => {
  const root = mk("janitor-snap-");
  const top = path.join(root, "top");
  const a = path.join(top, "a");
  const b = path.join(top, "b");
  mkdirSync(a, { recursive: true });
  mkdirSync(b, { recursive: true });
  pnpmLike(a, path.join(root, "store"), { files: 3, linksPerFile: 2 });
  writeFileSync(path.join(b, "plain.bin"), Buffer.alloc(2 * MB, 3));
  writeFileSync(path.join(top, "direct.bin"), Buffer.alloc(MB, 4));
  const res = linkAwareTree(top, 1, 60000);
  assert.equal(res.status, "ok");
  const by = Object.fromEntries(res.lines.map((l) => [l.path, l.bytes]));
  assert.ok(by[a] < 400 * 1024, `a: only own files (got ${by[a]})`);
  assert.ok(by[b] >= 2 * MB && by[b] < 2 * MB + 64 * 1024, `b: plain file counted (got ${by[b]})`);
  assert.ok(by[top] >= by[a] + by[b] + MB, "top = children + its own files");
  assert.ok(res.sharedBytes >= 3 * MB);
  // through the snapshot writer: entries use the link-aware sizes, the root records sharedBytes
  const cfg = { ...CONFIG, STATE_DIR: path.join(root, "state"), SNAPSHOT_ROOTS: [{ path: top, depth: 1 }] };
  const snap = runTopdirsSnapshot({}, { nowMs: Date.parse("2026-12-22T03:30:00Z"), config: cfg });
  assert.equal(snap.roots[top].status, "ok");
  assert.ok(snap.roots[top].sharedBytes >= 3 * MB);
  const written = JSON.parse(execFileSync("cat", [snap.files[0]], { encoding: "utf8" }));
  assert.ok(written.entries[a].bytes < 400 * 1024);
  // depth 0 = the root itself is one find; a missing root is an error, not a size
  assert.equal(linkAwareTree(top, 0, 60000).lines.length, 1);
  assert.equal(linkAwareTree(path.join(root, "nope"), 1, 60000).status, "error");
  rmSync(root, { recursive: true, force: true });
});

test("AC2: linkAwareTree reports a timeout when the time box is used up", () => {
  const root = mk("janitor-snap-to-");
  mkdirSync(path.join(root, "a"), { recursive: true });
  let t = 0;
  const res = linkAwareTree(root, 1, 1000, { clock: () => (t += 5000), measure: () => ({ bytes: 1, sharedBytes: 0, partial: false }) });
  assert.equal(res.status, "timeout");
  assert.deepEqual(res.lines, []);
  rmSync(root, { recursive: true, force: true });
});
