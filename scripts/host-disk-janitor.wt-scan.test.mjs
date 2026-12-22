// PLA-15113: ~/work/wt children as a second worktree root, per-child sizing + "size unknown"
// streak, /tmp qa*/f8*/sync-* scratch, nightly top-dirs snapshot. Sandbox only: every path is under a
// temp HOME, nothing reads the real host.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync, existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  CONFIG,
  scanWorktreeCandidates,
  evaluateWorktree,
  isWtChild,
  loadWorktreeRegistry,
  scanTmpCandidates,
  evaluateTmpEntry,
  nextUnknownStreak,
  runWtChildSizes,
  runRefillWatch,
  checkWorkDirsOverBudget,
  parseDuLines,
  diffTopdirs,
  runTopdirsSnapshot,
  parseOnly,
  run as runRaw,
} from "./host-disk-janitor.mjs";

const DAY = 24 * 60 * 60 * 1000;
const git = (args, cwd) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const mk = (p) => mkdtempSync(path.join(os.tmpdir(), p));
const ago = (days) => new Date(Date.now() - days * DAY);
function ageTree(dir, days) {
  const t = ago(days);
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === ".git") continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) ageTree(p, days);
    else utimesSync(p, t, t);
  }
  utimesSync(dir, t, t);
}

/** Sandbox HOME: main repo + bare remote + <work>/wt with one child per case. */
function sandbox() {
  const home = mk("janitor-wt-");
  const remote = path.join(home, "remote.git");
  mkdirSync(remote);
  git(["init", "--bare", "-q"], remote);
  const main = path.join(home, "main-repo");
  mkdirSync(main);
  git(["init", "-q", "-b", "main"], main);
  git(["config", "user.email", "t@example.com"], main);
  git(["config", "user.name", "T"], main);
  writeFileSync(path.join(main, "f.txt"), "x");
  git(["add", "."], main);
  git(["commit", "-q", "-m", "c"], main);
  git(["remote", "add", "origin", remote], main);
  git(["push", "-q", "origin", "main"], main);
  const workDir = path.join(home, "work");
  const wtDir = path.join(workDir, "wt");
  mkdirSync(wtDir, { recursive: true });
  const config = {
    ...CONFIG,
    BACKUPS_DIR: path.join(home, "no-backups"),
    RUN_LOGS_DIR: path.join(home, "no-run-logs"),
    WORKTREE_SCAN_DIRS: [workDir],
    WORKTREE_HOME_GLOB_ROOT: home,
    WORKTREE_HOME_GLOB_PATTERNS: [],
    WORKTREE_OBJECT_STORE_DIR: main,
    TMP_DIR: path.join(home, "tmp"),
    STATE_DIR: path.join(home, "state"),
    SELF_SCRIPT_PATH: path.join(home, "__self__", "host-disk-janitor.mjs"),
    OWNER_DECISION_GLOBS: [],
    OWNER_DECISION_PATHS: [],
    BUILTIN_DENYLIST: [],
    DENYLIST_FILE: path.join(home, "no-denylist"),
    ADAPTER_PLUGINS_FILE: path.join(home, "no-adapters"),
    ALLOWLIST_FILE: path.join(home, "no-allowlist"),
    DISK_ALARM_THRESHOLD_PCT: 101,
    PAPERCLIP_KEY_FILE_PATH: path.join(home, "no-key"),
    PKG_CACHE_DISK_PCT: 101,
    PKG_CACHE_MAX_BYTES: Number.POSITIVE_INFINITY,
    NPM_CACHE_DIR: path.join(home, "no-npm"),
    PNPM_STORE_DIR: path.join(home, "no-pnpm"),
    AGENT_CHECKOUT_ROOTS: [],
    GEAR_CAMERA_DIR: path.join(home, "no-gear"),
    TMP_UNMATCHED_DELETE: false,
    DOCKER_MOUNTS: () => ({ ok: true, paths: new Set() }),
  };
  mkdirSync(config.TMP_DIR);
  let n = 0;
  /** A registered linked worktree of `main` named `name` under `parent`, idle `idleDays`, pushed. */
  const worktree = (parent, name, idleDays) => {
    const p = path.join(parent, name);
    git(["worktree", "add", "-q", "-b", `b${n++}`, p], main);
    git(["push", "-q", "origin", "HEAD"], p);
    ageTree(p, idleDays);
    return p;
  };
  return { home, main, remote, workDir, wtDir, config, worktree };
}

const stubRun = (sb, extra = {}) =>
  runRaw({
    config: sb.config,
    loadRegistered: async () => ({ status: "ok", paths: [], source: "test" }),
    loadReferences: async () => ({ status: "ok", refs: [], errors: [] }),
    loadDenylistFn: async () => ({ status: "ok", entries: [], errors: [] }),
    loadAllowlistFn: async () => ({ status: "ok", paths: [], errors: [] }),
    loadRegistryFn: loadWorktreeRegistry,
    ...extra,
  });

test("wt children: clean+pushed+idle>=14d is a candidate; dirty, unpushed, unregistered, referenced, untracked, idle<14d are not", () => {
  const sb = sandbox();
  const ok = sb.worktree(sb.wtDir, "PLA-1-ok", 20);
  const dirty = sb.worktree(sb.wtDir, "PLA-2-dirty", 20);
  writeFileSync(path.join(dirty, "f.txt"), "changed");
  ageTree(dirty, 20);
  const unpushed = sb.worktree(sb.wtDir, "PLA-3-unpushed", 20);
  writeFileSync(path.join(unpushed, "g.txt"), "g");
  git(["add", "."], unpushed);
  git(["commit", "-q", "-m", "local only"], unpushed);
  ageTree(unpushed, 20);
  const untracked = sb.worktree(sb.wtDir, "PLA-4-untracked", 20);
  writeFileSync(path.join(untracked, "notes.txt"), "not in any remote");
  ageTree(untracked, 20);
  const young = sb.worktree(sb.wtDir, "PLA-5-young", 10); // idle 10 d: over the 7 d mark, under the 14 d limit
  const referenced = sb.worktree(sb.wtDir, "PLA-6-referenced", 20);
  const unregistered = path.join(sb.wtDir, "PLA-7-clone");
  git(["clone", "-q", "-b", "main", sb.remote, unregistered], sb.home);
  ageTree(unregistered, 20);
  const plain = path.join(sb.wtDir, "PLA-8-plain");
  mkdirSync(plain);
  writeFileSync(path.join(plain, "a.log"), "x");
  ageTree(plain, 40);
  writeFileSync(path.join(sb.wtDir, "stray.sh"), "echo"); // a file, not a dir: never scanned

  const found = scanWorktreeCandidates(sb.config);
  assert.ok(found.includes(ok) && !found.some((p) => p.endsWith("stray.sh")));
  const guards = { gitWorktrees: loadWorktreeRegistry({ config: sb.config }).worktrees, denylist: [], allowlist: [] };
  const refs = [{ path: path.join(referenced, "src"), source: "cron" }];
  const ev = Object.fromEntries(found.map((p) => [path.basename(p), evaluateWorktree(p, Date.now(), sb.config, [], refs, guards)]));
  assert.equal(ev["PLA-1-ok"].eligible, true, JSON.stringify(ev["PLA-1-ok"]));
  assert.match(ev["PLA-1-ok"].allowRule, /^registered-git-worktree/);
  assert.equal(ev["PLA-2-dirty"].skipReason, "review");
  assert.equal(ev["PLA-3-unpushed"].skipReason, "review");
  assert.equal(ev["PLA-4-untracked"].skipReason, "untracked-files");
  assert.equal(ev["PLA-5-young"].skipReason, "too-new");
  assert.equal(ev["PLA-6-referenced"].skipReason, "referenced");
  assert.equal(ev["PLA-7-clone"].skipReason, "unregistered-clone");
  assert.equal(ev["PLA-8-plain"].skipReason, "not-a-repo");
  assert.deepEqual(Object.values(ev).filter((e) => e.eligible).map((e) => path.basename(e.path)), ["PLA-1-ok"]);
  for (const [name, e] of Object.entries(ev)) assert.equal(e.wtChild, name !== "wt", name); // "wt" itself comes from the ~/work/* scan: protected-root
  assert.equal(ev.wt.skipReason, "protected-root");
  rmSync(sb.home, { recursive: true, force: true });
});

test("the 14 d limit is for wt children only: a 20 d idle ~/work/<dir> keeps the 30 d limit; the wt container is protected", () => {
  const sb = sandbox();
  const top = sb.worktree(sb.workDir, "topdir", 20);
  const guards = { gitWorktrees: loadWorktreeRegistry({ config: sb.config }).worktrees };
  assert.equal(isWtChild(top, sb.config), false);
  assert.equal(evaluateWorktree(top, Date.now(), sb.config, [], [], guards).skipReason, "too-new");
  assert.equal(evaluateWorktree(sb.wtDir, Date.now(), sb.config, [], [], guards).skipReason, "protected-root");
  rmSync(sb.home, { recursive: true, force: true });
});

test("a reference AT ~/work/wt (agent cwd) does not shield every child; a reference inside one child does", () => {
  const sb = sandbox();
  const a = sb.worktree(sb.wtDir, "PLA-10-a", 20);
  const guards = { gitWorktrees: loadWorktreeRegistry({ config: sb.config }).worktrees };
  assert.equal(evaluateWorktree(a, Date.now(), sb.config, [], [{ path: sb.wtDir, source: "agent cwd" }], guards).eligible, true);
  assert.equal(evaluateWorktree(a, Date.now(), sb.config, [], [{ path: path.join(a, "x"), source: "agent cwd" }], guards).skipReason, "referenced");
  rmSync(sb.home, { recursive: true, force: true });
});

test("run(): dry-run lists every wt child with its own size and the candidate count; deletes nothing; writes no streak state", async () => {
  const sb = sandbox();
  const ok = sb.worktree(sb.wtDir, "PLA-20-ok", 20);
  const dirty = sb.worktree(sb.wtDir, "PLA-21-dirty", 20);
  writeFileSync(path.join(dirty, "f.txt"), "changed");
  ageTree(dirty, 20);
  const sizes = { [ok]: 3 * 1024 ** 3, [dirty]: 1024 ** 3 };
  const asked = [];
  const summary = await stubRun(sb, { enableRules: "wt-children", sizeFn: (p) => (asked.push(p), sizes[p] ?? 5) }); // PLA-15134: wt-children deletes only when opted in
  const w = summary.wtChildren;
  assert.equal(w.children.length, 2);
  assert.equal(w.candidates, 1);
  assert.deepEqual(w.children.map((c) => [c.name, c.sizeBytes, c.action]), [["PLA-20-ok", 3 * 1024 ** 3, "CANDIDATE"], ["PLA-21-dirty", 1024 ** 3, "KEEP"]]);
  assert.equal(w.children[1].reason, "review");
  assert.equal(w.totalBytes, 4 * 1024 ** 3);
  assert.equal(summary.categories.worktrees.reclaimedBytes, 3 * 1024 ** 3, "reclaim estimate uses the per-child du");
  assert.deepEqual(summary.categories.worktrees.eligiblePaths, [ok]);
  assert.ok(existsSync(ok) && existsSync(dirty), "dry-run deletes nothing");
  assert.equal(existsSync(path.join(sb.config.STATE_DIR, sb.config.WT_CHILD_STATE_FILE)), false, "dry-run writes no streak state");
  assert.ok(asked.includes(ok) && asked.includes(dirty));
  rmSync(sb.home, { recursive: true, force: true });
});

test("run(): --apply deletes only the candidate, prunes its registration, and a second run is a no-op", async () => {
  const sb = sandbox();
  const ok = sb.worktree(sb.wtDir, "PLA-30-ok", 20);
  const dirty = sb.worktree(sb.wtDir, "PLA-31-dirty", 20);
  writeFileSync(path.join(dirty, "f.txt"), "changed");
  ageTree(dirty, 20);
  const first = await stubRun(sb, { apply: true, enableRules: "wt-children", sizeFn: () => 100 });
  assert.equal(existsSync(ok), false);
  assert.equal(existsSync(dirty), true);
  assert.equal(first.wtChildren.children.find((c) => c.name === "PLA-30-ok").result, "deleted");
  assert.ok(!existsSync(path.join(sb.main, ".git", "worktrees", "PLA-30-ok")), "registration pruned");
  const second = await stubRun(sb, { apply: true, enableRules: "wt-children", sizeFn: () => 100 });
  assert.equal(second.categories.worktrees.eligible, 0);
  assert.equal(second.wtChildren.candidates, 0);
  assert.equal(existsSync(dirty), true);
  rmSync(sb.home, { recursive: true, force: true });
});

test("size unknown: counts once per UTC day, resets on a known size, 2 nights in a row = finding", async () => {
  assert.deepEqual(nextUnknownStreak(undefined, false, "2026-12-22"), { day: "2026-12-22", unknown: true, streak: 1 });
  assert.deepEqual(nextUnknownStreak({ day: "2026-12-22", unknown: true, streak: 1 }, false, "2026-12-22"), { day: "2026-12-22", unknown: true, streak: 1 });
  assert.deepEqual(nextUnknownStreak({ day: "2026-12-22", unknown: true, streak: 1 }, false, "2026-12-23"), { day: "2026-12-23", unknown: true, streak: 2 });
  assert.deepEqual(nextUnknownStreak({ day: "2026-12-22", unknown: true, streak: 3 }, true, "2026-12-23"), { day: "2026-12-23", unknown: false, streak: 0 });

  const sb = sandbox();
  const big = sb.worktree(sb.wtDir, "PLA-40-big", 1);
  const t1 = Date.parse("2026-12-22T02:00:00Z");
  const opts = (apply, nowMs) => ({ apply, nowMs, config: sb.config, sizeFn: () => null });
  const dry = runWtChildSizes({}, opts(false, t1));
  assert.deepEqual(dry.flagged, []);
  assert.equal(dry.children[0].unknownNights, 1);
  assert.equal(existsSync(path.join(sb.config.STATE_DIR, sb.config.WT_CHILD_STATE_FILE)), false);
  assert.deepEqual(runWtChildSizes({}, opts(true, t1)).flagged, [], "night 1");
  assert.deepEqual(runWtChildSizes({}, opts(true, t1 + 3600e3)).flagged, [], "same day again is not night 2");
  const t2 = t1 + DAY;
  const s2 = {};
  const night2 = runWtChildSizes(s2, opts(true, t2));
  assert.deepEqual(night2.flagged, ["PLA-40-big"], "night 2 flags it");
  // the refill watch turns the flag into a finding (not a note)
  const rw = runRefillWatch(s2, { nowMs: t2, config: sb.config, usePercent: 50, samples: [], sizeFn: () => 1 });
  assert.ok(rw.findings.some((f) => /PLA-40-big: size unknown on 2 nights in a row/.test(f)), rw.findings.join("\n"));
  // a known size clears it
  const night3 = runWtChildSizes({}, { ...opts(true, t2 + DAY), sizeFn: () => 7 });
  assert.deepEqual(night3.flagged, []);
  assert.equal(night3.children[0].unknownNights, 0);
  // budget used up = size unknown, du not called
  let calls = 0;
  let tick = 0;
  const budget = runWtChildSizes({}, { apply: false, nowMs: t1, config: { ...sb.config, WT_CHILD_DU_BUDGET_MS: 5 }, sizeFn: () => (calls++, 1), clock: () => (tick += 10) });
  assert.equal(calls, 0);
  assert.equal(budget.children[0].note, "du budget used up");
  rmSync(sb.home, { recursive: true, force: true });
  void big;
});

test("refill watch no longer runs one du over the whole ~/work/wt container", () => {
  const sb = sandbox();
  sb.worktree(sb.wtDir, "PLA-50-x", 1);
  mkdirSync(path.join(sb.workDir, "other"));
  const asked = [];
  const r = checkWorkDirsOverBudget({ workDir: sb.workDir, config: sb.config, sizeFn: (p) => (asked.push(path.basename(p)), 1) });
  assert.deepEqual(asked, ["other"]);
  assert.deepEqual(r.unsized, []);
  rmSync(sb.home, { recursive: true, force: true });
});

test("/tmp scratch: qa*, f8*, sync-* older than 3 d are candidates; younger, in-use and other names are not", () => {
  const sb = sandbox();
  const tmp = sb.config.TMP_DIR;
  const mkOld = (name, days) => {
    const d = path.join(tmp, name);
    mkdirSync(d);
    writeFileSync(path.join(d, "a"), "x");
    ageTree(d, days);
    return d;
  };
  const qa = mkOld("qa14027", 4);
  const f8 = mkOld("f8abc", 4);
  const sync = mkOld("sync-8241-staging", 4);
  const fresh = mkOld("qa-fresh", 2);
  const inUse = mkOld("qa-busy", 5);
  mkOld("sync8241", 4); // no dash: not matched
  mkOld("random-dir", 4);
  const names = scanTmpCandidates(sb.config).map((p) => path.basename(p)).sort();
  assert.deepEqual(names, ["f8abc", "qa-busy", "qa-fresh", "qa14027", "sync-8241-staging"]);
  const live = { ok: true, paths: new Set([inUse]) };
  const verdict = (p, l = live) => evaluateTmpEntry(p, Date.now(), sb.config, [], l);
  assert.equal(verdict(qa).eligible, true);
  assert.equal(verdict(f8).eligible, true);
  assert.equal(verdict(sync).eligible, true);
  assert.equal(verdict(fresh).eligible, false);
  assert.equal(verdict(inUse).eligible, false);
  assert.equal(verdict(inUse).inUse, true);
  assert.equal(verdict(qa, null).eligible, false, "live-process scan failed: fail closed");
  // the other rules are unchanged
  assert.equal(CONFIG.TMP_MAX_AGE_DAYS, 30);
  assert.deepEqual(CONFIG.TMP_SCRATCH_RULE_OVERRIDES[0].maxAgeHours, 24);
  rmSync(sb.home, { recursive: true, force: true });
});

test("snapshot: parse, diff vs the previous day, timeout roots are not 'gone', same-day rerun overwrites, old files pruned", () => {
  assert.deepEqual(parseDuLines("10\t/a\n20\t/a/b\njunk\n"), [{ bytes: 10, path: "/a" }, { bytes: 20, path: "/a/b" }]);
  assert.equal(parseOnly("snapshot").has("snapshot"), true);
  const sb = sandbox();
  const cfg = (extra = {}) => ({ ...sb.config, SNAPSHOT_ROOTS: [{ path: sb.workDir, depth: 2 }, { path: sb.home, depth: 1 }], SNAPSHOT_DIFF_MIN_BYTES: 100, ...extra });
  const MB = 1024 ** 2;
  const day1 = Date.parse("2026-12-21T03:10:00Z");
  const du1 = (p) => (p === sb.workDir ? { status: "ok", lines: [{ bytes: 100 * MB, path: p }, { bytes: 60 * MB, path: `${p}/wt` }, { bytes: 5 * MB, path: `${p}/gone` }] } : { status: "ok", lines: [{ bytes: 9 * MB, path: p }] });
  const s1 = runTopdirsSnapshot({}, { nowMs: day1, config: cfg(), duFn: du1 });
  assert.equal(s1.prevDay, null);
  assert.equal(s1.files.length, 2);
  const day2 = day1 + DAY;
  const du2 = (p) => (p === sb.workDir ? { status: "ok", lines: [{ bytes: 130 * MB, path: p }, { bytes: 90 * MB, path: `${p}/wt` }, { bytes: 1 * MB, path: `${p}/new` }] } : { status: "timeout", lines: [] });
  const s2 = runTopdirsSnapshot({}, { nowMs: day2, config: cfg(), duFn: du2 });
  assert.equal(s2.prevDay, "2026-12-21");
  const by = Object.fromEntries(s2.changes.map((c) => [c.path, c]));
  assert.equal(by[`${sb.workDir}/wt`].deltaBytes, 30 * MB);
  assert.equal(by[`${sb.workDir}/gone`].kind, "gone");
  assert.equal(by[sb.home], undefined, "a root that timed out is left out, not reported as deleted");
  assert.equal(s2.roots[sb.home].status, "timeout");
  for (let i = 1; i < s2.changes.length; i += 1) assert.ok(Math.abs(s2.changes[i - 1].deltaBytes) >= Math.abs(s2.changes[i].deltaBytes), "sorted by size of change");
  const diffFile = JSON.parse(readFileSync(path.join(s2.dir, "topdirs-diff-2026-12-22.json"), "utf8"));
  assert.equal(diffFile.prevDay, "2026-12-21");
  // same-day rerun: same files, same result
  const again = runTopdirsSnapshot({}, { nowMs: day2 + 3600e3, config: cfg(), duFn: du2 });
  assert.deepEqual(again.changes, s2.changes);
  assert.deepEqual(readdirSync(s2.dir).sort(), ["topdirs-2026-12-21.json", "topdirs-2026-12-22.json", "topdirs-diff-2026-12-21.json", "topdirs-diff-2026-12-22.json"]);
  // 14 day retention
  runTopdirsSnapshot({}, { nowMs: day2 + 20 * DAY, config: cfg(), duFn: du2 });
  assert.equal(existsSync(path.join(s2.dir, "topdirs-2026-12-21.json")), false);
  rmSync(sb.home, { recursive: true, force: true });
});

test("run({only:'snapshot'}) writes the snapshot + diff once in dry-run mode and deletes nothing", async () => {
  const sb = sandbox();
  const ok = sb.worktree(sb.wtDir, "PLA-60-ok", 20);
  sb.config.SNAPSHOT_ROOTS = [{ path: sb.workDir, depth: 2 }];
  const summary = await runRaw({ apply: false, only: "snapshot", config: sb.config, nowMs: Date.parse("2026-12-22T03:10:00Z") });
  assert.equal(summary.mode, "dry-run");
  assert.equal(summary.snapshot.roots[sb.workDir].status, "ok");
  assert.ok(summary.snapshot.entryCount >= 2, "real du ran on the sandbox");
  for (const f of summary.snapshot.files) assert.ok(existsSync(f));
  assert.ok(existsSync(ok));
  rmSync(sb.home, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// PLA-15134: the wt-children scan (rule `registered-git-worktree`) is opt-in, like wt-closed / pa-ci-jobs.
// ---------------------------------------------------------------------------
test("PLA-15134: full --apply on 8 idle registered worktrees under <work>/wt deletes none; they are report lines only", async () => {
  const sb = sandbox();
  const dirs = [];
  for (let i = 0; i < 8; i += 1) dirs.push(sb.worktree(sb.wtDir, `PLA-${700 + i}-old`, 20));
  const old = sb.worktree(sb.workDir, "oldroot", 40); // an OLD root (~/work/*): keeps its current behaviour
  const s = await stubRun(sb, { apply: true, sizeFn: () => 100 });
  assert.ok(dirs.every((d) => existsSync(d)), "all 8 wt children still there");
  const w = s.categories.worktrees;
  assert.ok(!existsSync(old), "old root rule is unchanged: still deleted");
  assert.deepEqual(w.eligiblePaths, [old], "wt children are not in the delete set");
  assert.equal(w.eligible, 1);
  assert.deepEqual(w.reportOnlyPaths.sort(), [...dirs].sort(), "the 8 are listed as report-only");
  assert.ok(w.reportOnlyRules.every((r) => /^registered-git-worktree/.test(r.rule)));
  const wc = s.wtChildren;
  assert.equal(wc.candidates, 0);
  assert.equal(wc.reportOnly, 8);
  assert.ok(wc.children.every((c) => c.action === "REPORT" && c.result === undefined));
  rmSync(sb.home, { recursive: true, force: true });
});

test("PLA-15134: the same 8 in a dry-run are not counted as 'would delete' either; reclaim estimate excludes them", async () => {
  const sb = sandbox();
  for (let i = 0; i < 8; i += 1) sb.worktree(sb.wtDir, `PLA-${710 + i}-old`, 20);
  const s = await stubRun(sb, { apply: false, sizeFn: () => 1000 });
  const w = s.categories.worktrees;
  assert.equal(w.eligible, 0);
  assert.equal(w.reclaimedBytes, 0);
  assert.equal(w.reportOnlyPaths.length, 8);
  rmSync(sb.home, { recursive: true, force: true });
});

test("PLA-15134: --enable-rules wt-children opts the scan in; other enabled rules do not", async () => {
  const sb = sandbox();
  const a = sb.worktree(sb.wtDir, "PLA-720-a", 20);
  const b = sb.worktree(sb.wtDir, "PLA-721-b", 20);
  await stubRun(sb, { apply: true, enableRules: "wt-closed,pa-ci-jobs", sizeFn: () => 100 });
  assert.ok(existsSync(a) && existsSync(b), "wt-closed + pa-ci-jobs enabled does NOT enable wt-children");
  const s = await stubRun(sb, { apply: true, enableRules: "wt-children", sizeFn: () => 100 });
  assert.ok(!existsSync(a) && !existsSync(b));
  assert.equal(s.categories.worktrees.eligible, 2);
  assert.deepEqual(s.categories.worktrees.reportOnlyPaths, []);
  rmSync(sb.home, { recursive: true, force: true });
});
