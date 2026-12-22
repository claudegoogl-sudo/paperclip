import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  lstatSync,
  utimesSync,
  lutimesSync,
  existsSync,
  readdirSync,
  symlinkSync,
  chmodSync,
  linkSync,
  readFileSync,
} from "node:fs";
import { gzipSync } from "node:zlib";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { realpathSync as fs_realpath } from "node:fs";

import {
  shouldPrunePkgCaches,
  isPkgManagerBusy,
  CONFIG,
  parseBackupTimestamp,
  classifyBackups,
  directoryHasFileNewerThan,
  collectFiles,
  classifyRunLogFiles,
  classifyWorktree,
  scanWorktreeCandidates,
  evaluateWorktree,
  isPathAncestorOf,
  scanTmpCandidates,
  evaluateTmpEntry,
  parseDfUsePercent,
  parseEmbeddedPostgresDataDir,
  parsePostmasterOpts,
  resolveDbCredential,
  loadRegisteredPackagePaths,
  findRegisteredOverlap,
  tmpUnmatchedExclusionReason,
  collectLiveProcessPaths,
  collectDockerMountSources,
  strictNewestLeafMtime,
  isEntryInUse,
  evaluateTmpUnmatched,
  scanOwnerDecisionPaths,
  fileDiskAlarmIssue,
  dailyBumpMarker,
  run as runRaw,
  loadReferencedPaths,
  extractPathsFromText,
  extractPathsFromUnit,
  parseKeepList,
  findReferenceOverlap,
  runAgentCheckouts,
  classifyAgentCheckout,
  releasableBytes,
  inodeRecords,
  formatDfDelta,
  readApiCredential,
  findDenylistOverlap,
  parseDenylistText,
  parseAdapterPluginsJson,
  loadDenylist,
  loadAllowlist,
  loadWorktreeRegistry,
  parseWorktreeListPorcelain,
  printSummary,
  parseOnly,
  createIssueStatusSource,
  issueKeyOfDirName,
  realpathGuard,
  jobLooksRunning,
} from "./host-disk-janitor.mjs";

function tmpdir(prefix) {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

// 2026-09-09 reap fix: run() consults the embedded Postgres for registered plugin install
// roots and FAILS CLOSED (deletes nothing in the worktree/tmp categories) when
// that lookup does not answer. Tests must be hermetic -- and a CI runner has
// no Postgres at all -- so every run() call in this file injects this stub
// instead of letting the real DB lookup run.
function testRegistered(paths = []) {
  return async () => ({ status: "ok", paths, source: "test" });
}

// 2026-10-03 reap fix: run() also reads live references (crontab, systemd
// user units, routines, agents). Same hermeticity rule: default to an empty
// "ok" stub; reference tests below pass a real sandboxed loader explicitly.
function testReferences(refs = []) {
  return async () => ({ status: "ok", refs, errors: [] });
}
// PLA-14639: run() also walks the agent-checkout roots and gear-camera dir under the
// REAL $HOME (slow, and an --apply sandbox run could delete a real checkout when
// ~/.config/host-disk-janitor/agent-checkouts.enabled exists). Every run() in this
// file is therefore forced onto empty roots; agent-checkout rules are tested by
// calling runAgentCheckouts() directly with a sandbox config.
const NO_AGENT_ROOTS = { AGENT_CHECKOUT_ROOTS: [], GEAR_CAMERA_DIR: "/nonexistent/gear-camera-app" };
function hermeticRun(opts = {}) {
  return { ...opts, config: { ...(opts.config || CONFIG), ...NO_AGENT_ROOTS } };
}

// 2026-12-15 default-deny fix: run() also needs the live-runtime denylist, the
// explicit allowlist and the registered-git-worktree registry. Same
// hermeticity rule: default to empty "ok" stubs (empty allowlist + empty
// registry = nothing is deletable); tests that need a deletable dir pass one.
function testDenylist(paths = [], status = "ok") {
  return () => ({
    status,
    entries: paths.map((p) => ({ path: p, source: "test" })),
    errors: status === "ok" ? [] : ["injected denylist read failure"],
  });
}
function testAllowlist(paths = []) {
  return () => ({ status: "ok", paths, errors: [] });
}
function testRegistry(paths = []) {
  return () => ({ status: "ok", worktrees: paths.map((p) => ({ path: p, store: "test-store" })), errors: [] });
}
const GUARD_STUBS = () => ({
  loadDenylistFn: testDenylist(),
  loadAllowlistFn: testAllowlist(),
  loadRegistryFn: testRegistry(),
});
function run(opts = {}) {
  return runRaw({ loadReferences: testReferences(), ...GUARD_STUBS(), ...hermeticRun(opts) });
}

function touch(filePath, { mtime } = {}) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, "x");
  if (mtime) utimesSync(filePath, mtime, mtime);
}

function git(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

// ---------------------------------------------------------------------------
// Backups: filename parsing + GFS rotation math
// ---------------------------------------------------------------------------

test("parseBackupTimestamp parses the canonical filename shape", () => {
  const ts = parseBackupTimestamp("paperclip-20260731-210804.sql.gz");
  assert.ok(ts);
  assert.equal(ts.toISOString(), "2026-07-31T21:08:04.000Z");
});

test("parseBackupTimestamp accepts uncompressed .sql and rejects unrecognized names", () => {
  assert.ok(parseBackupTimestamp("paperclip-20260731-210804.sql"));
  assert.equal(parseBackupTimestamp("readme.txt"), null);
  assert.equal(parseBackupTimestamp("paperclip-bad-name.sql"), null);
});

// The live default is BACKUPS_KEEP_HOURLY 6 (a dump is about 1 GB). The retention
// math tests below pin 24 so they keep checking the tier logic, not the default.
// PLA-14720: the live default is now 6 hourly + 3 daily + weekly off; the tier tests pin the old 24/7/4 shape.
const RETENTION_24H = { ...CONFIG, BACKUPS_KEEP_HOURLY: 24, BACKUPS_KEEP_DAILY: 7, BACKUPS_KEEP_WEEKLY: 4 };

test("default config keeps 6 hourly backups (operator 2026-11-11)", () => {
  assert.equal(CONFIG.BACKUPS_KEEP_HOURLY, 6);
});

test("classifyBackups keeps at most 24 hourly + 7 daily + 4 weekly, prunes the rest", () => {
  // Build 74 hourly dumps counting back from now, matching the real
  // data/backups shape (74 files, no retention) described in the ticket.
  const entries = [];
  const start = Date.UTC(2026, 6, 31, 21, 8, 4); // 2026-07-31T21:08:04Z
  for (let i = 0; i < 74; i += 1) {
    const t = new Date(start - i * 60 * 60 * 1000);
    const name = `paperclip-${t.toISOString().slice(0, 10).replace(/-/g, "")}-${t
      .toISOString()
      .slice(11, 19)
      .replace(/:/g, "")}.sql.gz`;
    entries.push({ name, sizeBytes: 280_000_000 });
  }

  const { keep, prune, unrecognized } = classifyBackups(entries, RETENTION_24H);
  assert.equal(unrecognized.length, 0);
  // 24 hourly are always kept. Since the fixture is hourly for 74 hours
  // (~3 days), the daily bucket picks up at most a handful of additional
  // distinct calendar days, and there aren't 4 distinct weeks in ~3 days of
  // history, so the weekly bucket contributes nothing extra here.
  assert.ok(keep.length >= 24);
  assert.ok(keep.length < entries.length, "must prune something out of 74 unretained hourly dumps");
  assert.equal(keep.length + prune.length, entries.length);
  // The newest 24 are always in the keep set.
  const keptNames = new Set(keep.map((e) => e.name));
  for (let i = 0; i < 24; i += 1) assert.ok(keptNames.has(entries[i].name), `hour -${i} should be kept`);
});

test("classifyBackups spans hourly/daily/weekly across a long history", () => {
  const entries = [];
  const start = Date.UTC(2026, 6, 31, 0, 0, 0);
  // One dump per day for 200 days -> exercises daily AND weekly buckets.
  for (let i = 0; i < 200; i += 1) {
    const t = new Date(start - i * 24 * 60 * 60 * 1000);
    const name = `paperclip-${t.toISOString().slice(0, 10).replace(/-/g, "")}-000000.sql.gz`;
    entries.push({ name, sizeBytes: 1000 });
  }
  const { keep, prune } = classifyBackups(entries, RETENTION_24H);
  // 1/day means "hourly" bucket just grabs the newest 24 distinct days,
  // daily grabs the next 7 distinct days, weekly grabs up to 4 more distinct
  // ISO weeks beyond that -- so keep count is bounded well under the full
  // 200, proving real pruning happens over a long history.
  assert.ok(keep.length <= 24 + 7 + 4);
  assert.ok(prune.length > 0);
});

test("classifyBackups never drops unrecognized filenames (conservative default)", () => {
  const entries = [
    { name: "paperclip-20260731-210804.sql.gz", sizeBytes: 100 },
    { name: "some-other-file.txt", sizeBytes: 50 },
  ];
  const { prune, unrecognized } = classifyBackups(entries, RETENTION_24H);
  assert.equal(unrecognized.length, 1);
  assert.equal(unrecognized[0].name, "some-other-file.txt");
  assert.ok(!prune.some((e) => e.name === "some-other-file.txt"));
});

test("classifyBackups excludes unverified archives from keep slots (AC7)", () => {
  // 74 hourly dumps, newest 24 are normally always kept. Mark the newest one
  // as unverified (ISIZE=0 / truncated) -- it must NOT take a keep slot, so
  // the 25th-newest gets promoted into the hourly keep set instead.
  const entries = [];
  const start = Date.UTC(2026, 6, 31, 21, 8, 4);
  for (let i = 0; i < 74; i += 1) {
    const t = new Date(start - i * 60 * 60 * 1000);
    const name = `paperclip-${t.toISOString().slice(0, 10).replace(/-/g, "")}-${t
      .toISOString()
      .slice(11, 19)
      .replace(/:/g, "")}.sql.gz`;
    entries.push({ name, sizeBytes: 280_000_000, verified: i !== 0 });
  }
  const { keep, unverified } = classifyBackups(entries, RETENTION_24H);
  // The newest entry is unverified, so it must not occupy a keep slot.
  const newestName = entries[0].name;
  assert.ok(!keep.some((e) => e.name === newestName), "unverified archive must not be in keep");
  assert.ok(unverified.some((e) => e.name === newestName), "unverified archive must be surfaced");
  // run() deletes both `unverified` and `prune`, so unverified archives are
  // their own bucket (disjoint from prune) -- the keep-slot exclusion is the
  // load-bearing assertion for AC7.
  // Promoted: the 25th-newest would normally be pruned but here takes the
  // freed hourly slot, so keep still has the full complement.
  assert.ok(keep.length >= 24);
});

test("classifyBackups treats undefined `verified` as verified (purity default)", () => {
  // Synthetic test fixtures and callers that do not care about content checks
  // must keep working: omitting `verified` is the same as `verified: true`.
  const entries = [
    { name: "paperclip-20260731-210804.sql.gz", sizeBytes: 100 },
    { name: "paperclip-20260730-210804.sql.gz", sizeBytes: 100, verified: true },
    { name: "paperclip-20260729-210804.sql.gz", sizeBytes: 100, verified: false },
  ];
  const { keep, unverified } = classifyBackups(entries, RETENTION_24H);
  const keepNames = new Set(keep.map((e) => e.name));
  assert.ok(keepNames.has("paperclip-20260731-210804.sql.gz"), "undefined verified keeps slot");
  assert.ok(keepNames.has("paperclip-20260730-210804.sql.gz"), "verified:true keeps slot");
  assert.ok(
    !keepNames.has("paperclip-20260729-210804.sql.gz"),
    "verified:false excluded from keep",
  );
  assert.equal(unverified.length, 1);
});

// ---------------------------------------------------------------------------
// Age helper: newest-inner-file, not top-level mtime
// ---------------------------------------------------------------------------

test("directoryHasFileNewerThan ignores top-level mtime and looks inside the tree", () => {
  const dir = tmpdir("janitor-age-");
  const oldTime = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000);
  touch(path.join(dir, "nested", "old-file.txt"), { mtime: oldTime });
  // Simulate a host reboot resetting the top-level directory's own mtime to
  // "now" while the content inside remains old.
  utimesSync(dir, new Date(), new Date());

  const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
  assert.equal(directoryHasFileNewerThan(dir, cutoff), false);

  touch(path.join(dir, "nested", "fresh-file.txt"));
  assert.equal(directoryHasFileNewerThan(dir, cutoff), true);
  rmSync(dir, { recursive: true, force: true });
});

test("directoryHasFileNewerThan treats a brand-new empty tree as recent, not vacuously old (blocker 1 regression)", () => {
  const dir = tmpdir("janitor-empty-fresh-");
  // Zero leaf files anywhere -- the exact shape of a directory mid `mkdir &&
  // git worktree add`, or an empty run-log/tmp dir created moments ago. A
  // realistic 30-day cutoff must NOT read this as "no evidence of recent
  // activity" -> "old enough to delete".
  const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
  assert.equal(directoryHasFileNewerThan(dir, cutoff), true, "empty dir just created must count as recent");
  rmSync(dir, { recursive: true, force: true });
});

test("directoryHasFileNewerThan lets a genuinely old empty tree age out via ctime fallback", () => {
  const dir = tmpdir("janitor-empty-old-");
  // Can't backdate ctime directly (the OS manages it), so simulate the
  // passage of time by moving the cutoff into the future relative to this
  // directory's real (just-now) ctime instead.
  const cutoffInFuture = Date.now() + 5000;
  assert.equal(directoryHasFileNewerThan(dir, cutoffInFuture), false, "empty dir must still be prunable once its own ctime clears the cutoff");
  rmSync(dir, { recursive: true, force: true });
});

test("directoryHasFileNewerThan does not follow symlinked directories", () => {
  const dir = tmpdir("janitor-symlink-");
  const oldTime = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000);
  touch(path.join(dir, "old.txt"), { mtime: oldTime });

  const outside = tmpdir("janitor-symlink-target-");
  touch(path.join(outside, "fresh.txt")); // fresh mtime, outside the tree

  const linkPath = path.join(dir, "link-to-outside");
  symlinkSync(outside, linkPath);
  // The symlink's own creation timestamp is "now" and legitimately fresh;
  // age it explicitly (without following it) so this test isolates what it
  // means to check: that the fresh file *inside the linked-to directory*
  // must not be traversed into and does not count.
  lutimesSync(linkPath, oldTime, oldTime);

  const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
  assert.equal(directoryHasFileNewerThan(dir, cutoff), false, "must not traverse through the symlink");

  rmSync(dir, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// run-logs
// ---------------------------------------------------------------------------

test("classifyRunLogFiles splits on the age cutoff", () => {
  const now = Date.now();
  const files = [
    { path: "/a", mtimeMs: now - 40 * 24 * 60 * 60 * 1000 },
    { path: "/b", mtimeMs: now - 5 * 24 * 60 * 60 * 1000 },
  ];
  const { keep, prune } = classifyRunLogFiles(files, now, 30);
  assert.equal(prune.length, 1);
  assert.equal(prune[0].path, "/a");
  assert.equal(keep.length, 1);
  assert.equal(keep[0].path, "/b");
});

test("collectFiles recurses and skips nothing but directories themselves", () => {
  const dir = tmpdir("janitor-runlogs-");
  touch(path.join(dir, "company", "agent", "run.ndjson"));
  touch(path.join(dir, "company", "agent2", "run2.ndjson"));
  const files = collectFiles(dir);
  assert.equal(files.length, 2);
  rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Worktree classification
// ---------------------------------------------------------------------------

function makeBareRemote() {
  const remoteDir = tmpdir("janitor-remote-");
  git(["init", "--bare", "-q"], remoteDir);
  return remoteDir;
}

function makeWorktreeRepo(remoteDir, { dirty = false, pushed = true } = {}) {
  const dir = tmpdir("janitor-worktree-");
  git(["init", "-q", "-b", "main"], dir);
  git(["config", "user.email", "test@example.com"], dir);
  git(["config", "user.name", "Test"], dir);
  touch(path.join(dir, "file.txt"));
  git(["add", "."], dir);
  git(["commit", "-q", "-m", "initial"], dir);
  git(["remote", "add", "origin", remoteDir], dir);
  if (pushed) {
    git(["push", "-q", "origin", "main"], dir);
  }
  if (dirty) {
    writeFileSync(path.join(dir, "file.txt"), "changed");
  }
  return dir;
}

test("classifyWorktree: not-a-repo when there is no .git entry", () => {
  const dir = tmpdir("janitor-plain-");
  touch(path.join(dir, "some-extracted-file.txt"));
  assert.equal(classifyWorktree(dir), "not-a-repo");
  rmSync(dir, { recursive: true, force: true });
});

test("classifyWorktree: safe when clean and pushed to a remote", () => {
  const remote = makeBareRemote();
  const dir = makeWorktreeRepo(remote, { dirty: false, pushed: true });
  assert.equal(classifyWorktree(dir), "safe");
  rmSync(dir, { recursive: true, force: true });
  rmSync(remote, { recursive: true, force: true });
});

test("classifyWorktree: review when there are tracked modifications", () => {
  const remote = makeBareRemote();
  const dir = makeWorktreeRepo(remote, { dirty: true, pushed: true });
  assert.equal(classifyWorktree(dir), "review");
  rmSync(dir, { recursive: true, force: true });
  rmSync(remote, { recursive: true, force: true });
});

test("classifyWorktree: review when HEAD has stranded commits (never pushed)", () => {
  const remote = makeBareRemote();
  const dir = makeWorktreeRepo(remote, { dirty: false, pushed: false });
  assert.equal(classifyWorktree(dir), "review");
  rmSync(dir, { recursive: true, force: true });
  rmSync(remote, { recursive: true, force: true });
});

test("classifyWorktree: untracked-only files do not count as tracked edits (matches spec's chosen test)", () => {
  const remote = makeBareRemote();
  const dir = makeWorktreeRepo(remote, { dirty: false, pushed: true });
  touch(path.join(dir, "untracked-scratch.txt"));
  assert.equal(classifyWorktree(dir), "safe");
  rmSync(dir, { recursive: true, force: true });
  rmSync(remote, { recursive: true, force: true });
});

test("evaluateWorktree requires both safety AND age", () => {
  const remote = makeBareRemote();
  const dir = makeWorktreeRepo(remote, { dirty: false, pushed: true });
  const now = Date.now();

  // Freshly committed -> too young to be eligible even though it's "safe".
  const fresh = evaluateWorktree(dir, now, CONFIG);
  assert.equal(fresh.classification, "safe");
  assert.equal(fresh.isOldEnough, false);
  assert.equal(fresh.eligible, false);

  // Same repo, evaluated as if 40 days had passed -> now eligible.
  const future = now + 40 * 24 * 60 * 60 * 1000;
  // Old + clean + pushed is still NOT enough: default-deny needs a rule.
  const unruled = evaluateWorktree(dir, future, CONFIG);
  assert.equal(unruled.classification, "safe");
  assert.equal(unruled.isOldEnough, true);
  assert.equal(unruled.eligible, false);
  assert.equal(unruled.skipReason, "unregistered-clone");
  const aged = evaluateWorktree(dir, future, CONFIG, [], [], { allowlist: [dir] });
  assert.equal(aged.eligible, true);
  assert.equal(aged.allowRule, "allowlist");

  rmSync(dir, { recursive: true, force: true });
  rmSync(remote, { recursive: true, force: true });
});

test("evaluateWorktree excludes a directory created moments ago even with zero files (blocker 1 regression: mkdir-before-worktree-add race)", () => {
  const workDir = tmpdir("janitor-race-");
  const racingDir = path.join(workDir, "plaNNNN");
  mkdirSync(racingDir); // no .git yet, no files yet -- mid `mkdir && git worktree add`
  const config = { ...CONFIG, WORKTREE_MAX_AGE_DAYS: 30 };
  const result = evaluateWorktree(racingDir, Date.now(), config);
  assert.equal(result.classification, "not-a-repo");
  assert.equal(result.isOldEnough, false, "an empty dir created just now must not read as 30 days old");
  assert.equal(result.eligible, false);
  rmSync(workDir, { recursive: true, force: true });
});

test("evaluateWorktree hard-excludes the janitor's own resolved directory regardless of age/classification", () => {
  const remote = makeBareRemote();
  const dir = makeWorktreeRepo(remote, { dirty: false, pushed: true });
  const selfPath = path.join(dir, "scripts", "host-disk-janitor.mjs");
  const config = { ...CONFIG, SELF_SCRIPT_PATH: selfPath };
  const future = Date.now() + 40 * 24 * 60 * 60 * 1000; // otherwise-eligible by age
  const result = evaluateWorktree(dir, future, config);
  assert.equal(result.classification, "safe");
  assert.equal(result.isOldEnough, true);
  assert.equal(result.isSelf, true);
  assert.equal(result.eligible, false, "must never delete the checkout the running script lives under");
  rmSync(dir, { recursive: true, force: true });
  rmSync(remote, { recursive: true, force: true });
});

test("isPathAncestorOf", () => {
  assert.equal(isPathAncestorOf("/a/b", "/a/b/c.mjs"), true);
  assert.equal(isPathAncestorOf("/a/b", "/a/b/c/d.mjs"), true);
  assert.equal(isPathAncestorOf("/a/b", "/a/bc/d.mjs"), false);
  assert.equal(isPathAncestorOf("/a/b", "/a/b"), false);
  assert.equal(isPathAncestorOf("/a/b", "/a/other.mjs"), false);
});

test("scanWorktreeCandidates covers both ~/work/* and ~/pla*-style roots without duplicates", () => {
  const home = tmpdir("janitor-home-");
  const workDir = path.join(home, "work");
  mkdirSync(workDir, { recursive: true });
  mkdirSync(path.join(workDir, "fb13-publish"));
  mkdirSync(path.join(home, "pla2004"));
  mkdirSync(path.join(home, "not-in-scope"));
  writeFileSync(path.join(home, "pla-file-not-a-dir.tgz"), "x");

  const config = {
    ...CONFIG,
    WORKTREE_SCAN_DIRS: [workDir],
    WORKTREE_HOME_GLOB_ROOT: home,
    WORKTREE_HOME_GLOB_PATTERNS: [/^pla\d/],
  };
  const candidates = scanWorktreeCandidates(config).sort();
  assert.deepEqual(candidates, [path.join(home, "pla2004"), path.join(workDir, "fb13-publish")].sort());
  rmSync(home, { recursive: true, force: true });
});

test("scanWorktreeCandidates does not over-match 'platform-*' / 'playwright-*' names sharing the 'pla' prefix in $HOME", () => {
  const home = tmpdir("janitor-home-glob-");
  mkdirSync(path.join(home, "pla2012"));
  mkdirSync(path.join(home, "platform-something"));
  mkdirSync(path.join(home, "playwright-cache"));

  const config = {
    ...CONFIG,
    WORKTREE_SCAN_DIRS: [path.join(home, "work-does-not-exist")],
    WORKTREE_HOME_GLOB_ROOT: home,
    WORKTREE_HOME_GLOB_PATTERNS: CONFIG.WORKTREE_HOME_GLOB_PATTERNS,
  };
  const candidates = scanWorktreeCandidates(config).map((p) => path.basename(p)).sort();
  assert.deepEqual(candidates, ["pla2012"]);

  // Even old and not-a-git-repo, the excluded names must never become
  // eligible -- they aren't candidates at all, so evaluateWorktree is never
  // even called on them in the real run() pipeline.
  const oldTime = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
  utimesSync(path.join(home, "platform-something"), oldTime, oldTime);
  utimesSync(path.join(home, "playwright-cache"), oldTime, oldTime);
  const candidatesAfterAging = scanWorktreeCandidates(config).map((p) => path.basename(p)).sort();
  assert.deepEqual(candidatesAfterAging, ["pla2012"]);

  rmSync(home, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// /tmp scratch
// ---------------------------------------------------------------------------

test("scanTmpCandidates matches configured patterns only", () => {
  const dir = tmpdir("janitor-tmproot-");
  mkdirSync(path.join(dir, "pcvt-abc"));
  mkdirSync(path.join(dir, "pla1999"));
  mkdirSync(path.join(dir, "unrelated"));
  const config = { ...CONFIG, TMP_DIR: dir, TMP_SCRATCH_PATTERNS: [/^pcvt-/, /^pla\d/] };
  const candidates = scanTmpCandidates(config).map((p) => path.basename(p)).sort();
  assert.deepEqual(candidates, ["pcvt-abc", "pla1999"]);
  rmSync(dir, { recursive: true, force: true });
});

test("scanTmpCandidates does not over-match playwright scratch dirs sharing the 'pla' prefix (blocker 2 regression)", () => {
  const dir = tmpdir("janitor-tmproot-");
  mkdirSync(path.join(dir, "pla2008-runs"));
  mkdirSync(path.join(dir, "playwright-artifacts-x1y2"));
  mkdirSync(path.join(dir, "playwright_chromiumdev_profile-z9"));
  const config = { ...CONFIG, TMP_DIR: dir, TMP_SCRATCH_PATTERNS: CONFIG.TMP_SCRATCH_PATTERNS };
  const candidates = scanTmpCandidates(config).map((p) => path.basename(p)).sort();
  assert.deepEqual(candidates, ["pla2008-runs"]);
  rmSync(dir, { recursive: true, force: true });
});

test("evaluateTmpEntry respects the age cutoff", () => {
  const dir = tmpdir("janitor-tmpentry-");
  touch(path.join(dir, "old.txt"), { mtime: new Date(Date.now() - 40 * 24 * 60 * 60 * 1000) });
  const now = Date.now();
  assert.equal(evaluateTmpEntry(dir, now, CONFIG).eligible, true);
  touch(path.join(dir, "fresh.txt"));
  assert.equal(evaluateTmpEntry(dir, now, CONFIG).eligible, false);
  rmSync(dir, { recursive: true, force: true });
});

test("evaluateTmpEntry excludes an empty scratch dir created moments ago (blocker 1 regression)", () => {
  const dir = tmpdir("janitor-tmpentry-empty-");
  const emptyEntry = path.join(dir, "pla9003");
  mkdirSync(emptyEntry);
  const now = Date.now();
  assert.equal(evaluateTmpEntry(emptyEntry, now, CONFIG).eligible, false);
  rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// /tmp pv-* (test-runner scratch): 24h max age, skip when in use (PLA-13758)
// ---------------------------------------------------------------------------

const HOUR_MS = 60 * 60 * 1000;
const PV_NOW = Date.now();
const NO_LIVE = { ok: true, paths: new Set() };

function pvFixture(name, ageHours) {
  const root = tmpdir("janitor-pv-");
  const dir = path.join(root, name);
  touch(path.join(dir, "t", "scratch.txt"), { mtime: new Date(PV_NOW - ageHours * HOUR_MS) });
  return { root, dir };
}

test("default config scans pv-* and gives it a 24h rule that skips in-use dirs", () => {
  assert.ok(CONFIG.TMP_SCRATCH_PATTERNS.some((p) => p.test("pv-0VpkqF")));
  const rule = CONFIG.TMP_SCRATCH_RULE_OVERRIDES.find((r) => r.pattern.test("pv-0VpkqF"));
  assert.equal(rule.maxAgeHours, 24);
  assert.equal(rule.skipInUse, true);
  assert.ok(!CONFIG.TMP_SCRATCH_RULE_OVERRIDES.some((r) => r.pattern.test("pla9001") || r.pattern.test("pcvt-x")));
});

test("pv-* dir older than 24h is a candidate (30-day default does not apply)", () => {
  const { root, dir } = pvFixture("pv-AbC123", 25);
  const config = { ...CONFIG, TMP_DIR: root };
  assert.deepEqual(scanTmpCandidates(config), [dir]);
  const ev = evaluateTmpEntry(dir, PV_NOW, config, [], NO_LIVE);
  assert.equal(ev.eligible, true);
  assert.equal(ev.inUse, false);
  rmSync(root, { recursive: true, force: true });
});

test("pv-* dir younger than 24h is not a candidate", () => {
  const { root, dir } = pvFixture("pv-AbC123", 23);
  const ev = evaluateTmpEntry(dir, PV_NOW, { ...CONFIG, TMP_DIR: root }, [], NO_LIVE);
  assert.equal(ev.eligible, false);
  rmSync(root, { recursive: true, force: true });
});

test("pv-* dir held open by a live process is skipped (real /proc scan)", async () => {
  const { root, dir } = pvFixture("pv-AbC123", 48);
  const { spawn } = await import("node:child_process");
  const child = spawn("sleep", ["30"], { cwd: path.join(dir, "t"), stdio: "ignore" });
  try {
    await new Promise((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    const live = collectLiveProcessPaths();
    assert.equal(live.ok, true);
    const ev = evaluateTmpEntry(dir, PV_NOW, { ...CONFIG, TMP_DIR: root }, [], live);
    assert.equal(ev.inUse, true);
    assert.equal(ev.eligible, false);
    child.kill();
    await new Promise((resolve) => child.once("close", resolve));
    const after = evaluateTmpEntry(dir, PV_NOW, { ...CONFIG, TMP_DIR: root }, [], collectLiveProcessPaths());
    assert.equal(after.eligible, true, "dir is deletable again once the process is gone");
  } finally {
    child.kill();
    rmSync(root, { recursive: true, force: true });
  }
});

test("pv-* dir fails closed when the live-process scan failed or was not run", () => {
  const { root, dir } = pvFixture("pv-AbC123", 48);
  const config = { ...CONFIG, TMP_DIR: root };
  for (const live of [{ ok: false, error: "boom", paths: new Set() }, null]) {
    const ev = evaluateTmpEntry(dir, PV_NOW, config, [], live);
    assert.equal(ev.eligible, false);
    assert.equal(ev.liveScanFailed, true);
  }
  rmSync(root, { recursive: true, force: true });
});

test("non-pv- names are untouched by the pv rule (pva, xpv-, pv without dash)", () => {
  const root = tmpdir("janitor-pv-names-");
  for (const name of ["pv-AbC123", "pvAbC123", "xpv-AbC123", "pva-1", "playwright-artifacts-x"]) {
    touch(path.join(root, name, "f.txt"), { mtime: new Date(PV_NOW - 48 * HOUR_MS) });
  }
  const config = { ...CONFIG, TMP_DIR: root };
  assert.deepEqual(scanTmpCandidates(config).map((p) => path.basename(p)), ["pv-AbC123"]);
  // 48h-old entries of other patterns keep the 30-day default.
  const pla = path.join(root, "pla9001");
  touch(path.join(pla, "f.txt"), { mtime: new Date(PV_NOW - 48 * HOUR_MS) });
  assert.equal(evaluateTmpEntry(pla, PV_NOW, config, [], NO_LIVE).eligible, false);
  assert.equal(tmpUnmatchedExclusionReason({ name: "pv-AbC123", uid: config.TMP_OWNER_UID, kind: "dir" }, config), "pattern-category");
  rmSync(root, { recursive: true, force: true });
});

test("run() pv-* sandbox: dry-run lists old pv- under tmp scratch, apply deletes only it, second apply is a no-op", async () => {
  const { home, remotes, config } = buildSandbox();
  const old = new Date(Date.now() - 30 * HOUR_MS);
  touch(path.join(config.TMP_DIR, "pv-old001", "t", "a.txt"), { mtime: old });
  touch(path.join(config.TMP_DIR, "pv-new001", "t", "a.txt"));
  touch(path.join(config.TMP_DIR, "other-old", "a.txt"), { mtime: old });
  const cfg = { ...config, TMP_SCRATCH_PATTERNS: [/^pla/, /^pv-/] };

  const dry = await run({ apply: false, config: cfg, loadRegistered: testRegistered() });
  const dryNames = dry.categories.tmpScratch.eligiblePaths.map((p) => path.basename(p)).sort();
  assert.deepEqual(dryNames, ["pla9001", "pv-old001"]);
  assert.ok(existsSync(path.join(cfg.TMP_DIR, "pv-old001")), "dry-run deletes nothing");

  const applied = await run({ apply: true, config: cfg, loadRegistered: testRegistered() });
  assert.equal(applied.categories.tmpScratch.eligible, 2);
  assert.ok(!existsSync(path.join(cfg.TMP_DIR, "pv-old001")));
  assert.ok(existsSync(path.join(cfg.TMP_DIR, "pv-new001")));
  assert.ok(existsSync(path.join(cfg.TMP_DIR, "other-old")));

  const second = await run({ apply: true, config: cfg, loadRegistered: testRegistered() });
  assert.equal(second.categories.tmpScratch.eligible, 0);

  rmSync(home, { recursive: true, force: true });
  for (const remote of remotes) rmSync(remote, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Default-deny worktree deletion (2026-12-15: the janitor deleted the live
// prime_local adapter, a `not-a-repo` dir under ~/work, and every agent run
// was empty for ~75 minutes)
// ---------------------------------------------------------------------------

const OLD_40D = () => new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);

// A sandbox ~/work with: an old not-a-repo dir, an old clean plain clone
// (unregistered), an old registered worktree, and an old registered worktree
// that the denylist names (the live adapter).
function ddSandbox() {
  const home = tmpdir("janitor-dd-");
  const main = path.join(home, "main-repo");
  mkdirSync(main);
  git(["init", "-q", "-b", "main"], main);
  git(["config", "user.email", "test@example.com"], main);
  git(["config", "user.name", "Test"], main);
  writeFileSync(path.join(main, "f.txt"), "x");
  git(["add", "."], main);
  git(["commit", "-q", "-m", "c"], main);
  const remote = path.join(home, "remote.git");
  mkdirSync(remote);
  git(["init", "--bare", "-q", "-b", "main"], remote);
  git(["remote", "add", "origin", remote], main);
  git(["push", "-q", "origin", "main"], main);

  const workDir = path.join(home, "work");
  mkdirSync(workDir, { recursive: true });
  const old = OLD_40D();
  const age = (dir, file) => utimesSync(path.join(dir, file), old, old);

  // 1. old not-a-repo dir (the live adapter's shape: no .git, nothing new)
  touch(path.join(workDir, "paperclip-adapter-prime-local", "index.js"), { mtime: old });
  touch(path.join(workDir, "old-extract", "data.txt"), { mtime: old });
  // 2. old clean clone that is NOT a registered worktree
  git(["clone", "-q", remote, path.join(workDir, "plain-clone")]);
  age(path.join(workDir, "plain-clone"), "f.txt");
  // 3. old registered worktree
  const wt = path.join(workDir, "old-worktree");
  git(["worktree", "add", "-q", "-b", "old-branch", wt], main);
  git(["push", "-q", "origin", "old-branch"], wt);
  age(wt, "f.txt");
  // 4. old registered worktree on the denylist (live runtime that happens to be a worktree)
  const live = path.join(workDir, "prime-agent-patched");
  git(["worktree", "add", "-q", "-b", "live-branch", live], main);
  git(["push", "-q", "origin", "live-branch"], live);
  age(live, "f.txt");

  const denylistFile = path.join(home, "denylist.txt");
  writeFileSync(denylistFile, "# live runtime\n" + path.join(workDir, "extra-live") + "\n");
  const adapterFile = path.join(home, "adapter-plugins.json");
  writeFileSync(adapterFile, JSON.stringify([{ packageName: "x", localPath: path.join(workDir, "paperclip-adapter-prime-local"), type: "prime_local" }]));

  const config = {
    ...CONFIG,
    BACKUPS_DIR: path.join(home, "backups-unused"),
    RUN_LOGS_DIR: path.join(home, "run-logs-unused"),
    WORKTREE_SCAN_DIRS: [workDir],
    WORKTREE_HOME_GLOB_ROOT: home,
    WORKTREE_HOME_GLOB_PATTERNS: [],
    WORKTREE_OBJECT_STORE_DIR: main,
    TMP_DIR: path.join(home, "tmp-unused"),
    TMP_SCRATCH_PATTERNS: [],
    STATE_DIR: path.join(home, "state"),
    PAPERCLIP_KEY_FILE_PATH: path.join(home, "no-such.key"),
    SELF_SCRIPT_PATH: path.join(home, "__self_not_under_any_candidate__", "host-disk-janitor.mjs"),
    OWNER_DECISION_GLOBS: [],
    OWNER_DECISION_PATHS: [],
    BUILTIN_DENYLIST: [path.join(workDir, "prime-agent-patched"), path.join(workDir, "paperclip-adapter-prime-local")],
    DENYLIST_FILE: denylistFile,
    ADAPTER_PLUGINS_FILE: adapterFile,
    ALLOWLIST_FILE: path.join(home, "no-such-allowlist.txt"),
    // Hermetic: a sandbox --apply run must never reach real host state
    // (disk alarm credential, package caches, agent checkouts, tmp, docker).
    DISK_ALARM_THRESHOLD_PCT: 101,
    PAPERCLIP_KEY_FILE_PATH: path.join(home, "no-such-key"),
    PKG_CACHE_DISK_PCT: 101,
    PKG_CACHE_MAX_BYTES: Number.POSITIVE_INFINITY,
    NPM_CACHE_DIR: path.join(home, "no-npm-cache"),
    PNPM_STORE_DIR: path.join(home, "no-pnpm-store"),
    AGENT_CHECKOUT_ROOTS: [],
    GEAR_CAMERA_DIR: path.join(home, "no-gear-camera"),
    TMP_UNMATCHED_DELETE: false,
    TMP_AGE_LSTAT: leafOnlyLstat,
    DOCKER_MOUNTS: () => ({ ok: true, paths: new Set() }),
  };
  return { home, workDir, config, names: () => readdirSync(workDir).sort() };
}

// The real loaders (denylist file + adapter-plugins.json + `git worktree list`
// + allowlist file), nothing stubbed except the DB lookups.
function ddRun(sb, { apply = true, ...over } = {}) {
  return runRaw({
    apply,
    config: sb.config,
    loadRegistered: testRegistered(),
    loadReferences: testReferences(),
    loadDenylistFn: loadDenylist,
    loadAllowlistFn: loadAllowlist,
    loadRegistryFn: loadWorktreeRegistry,
    ...over,
  });
}

test("default-deny: only the registered, non-denylisted old worktree is deleted; the rest of ~/work survives --apply", async () => {
  const sb = ddSandbox();
  const s = await ddRun(sb);
  assert.deepEqual(sb.names(), ["old-extract", "paperclip-adapter-prime-local", "plain-clone", "prime-agent-patched"]);
  const w = s.categories.worktrees;
  assert.deepEqual(w.eligiblePaths.map((p) => path.basename(p)), ["old-worktree"]);
  assert.match(w.eligibleRules[0].rule, /^registered-git-worktree/);
  const reasons = Object.fromEntries(w.skipped.map((x) => [path.basename(x.path), x.reason]));
  assert.equal(reasons["old-extract"], "not-a-repo");
  assert.equal(reasons["paperclip-adapter-prime-local"], "not-a-repo");
  assert.equal(reasons["plain-clone"], "unregistered-clone");
  assert.match(reasons["prime-agent-patched"], /^denylist \(builtin: /);
  rmSync(sb.home, { recursive: true, force: true });
});

test("AC1: an old not-a-repo dir is never deletion-eligible, even if allowlisted, registered or unreferenced", async () => {
  const sb = ddSandbox();
  const dir = path.join(sb.workDir, "old-extract");
  const ev = evaluateWorktree(dir, Date.now(), sb.config, [], [], { allowlist: [dir], gitWorktrees: [{ path: dir, store: "s" }] });
  assert.equal(ev.classification, "not-a-repo");
  assert.equal(ev.isOldEnough, true);
  assert.equal(ev.eligible, false);
  assert.equal(ev.skipReason, "not-a-repo");
  await ddRun(sb, { loadAllowlistFn: testAllowlist([dir]) });
  assert.ok(existsSync(dir));
  rmSync(sb.home, { recursive: true, force: true });
});

test("AC2: an old clean clone that is not a registered worktree is kept; allowlisting it makes it deletable", async () => {
  const sb = ddSandbox();
  const dir = path.join(sb.workDir, "plain-clone");
  await ddRun(sb);
  assert.ok(existsSync(dir), "unregistered clean clone must be kept");
  const s = await ddRun(sb, { loadAllowlistFn: testAllowlist([dir]) });
  assert.ok(!existsSync(dir), "explicitly allowlisted clone is deleted");
  assert.deepEqual(s.categories.worktrees.eligibleRules.filter((r) => r.path === dir), [{ path: dir, rule: "allowlist" }]);
  rmSync(sb.home, { recursive: true, force: true });
});

test("AC3: an old live-runtime dir is kept (builtin denylist, denylist file, adapter-plugins.json localPath)", async () => {
  const sb = ddSandbox();
  // (a) builtin: prime-agent-patched is an otherwise-eligible registered worktree
  const live = path.join(sb.workDir, "prime-agent-patched");
  assert.equal(evaluateWorktree(live, Date.now(), sb.config, [], [], { gitWorktrees: loadWorktreeRegistry({ config: sb.config }).worktrees }).eligible, true, "sanity: only the denylist protects it");
  // (b) denylist file + (c) adapter-plugins.json localPath
  const dl = loadDenylist({ config: sb.config });
  assert.equal(dl.status, "ok");
  const srcs = dl.entries.map((e) => `${path.basename(e.path)}:${e.source.split(" ")[0]}`).sort();
  assert.deepEqual(srcs, [
    "extra-live:denylist-file",
    "paperclip-adapter-prime-local:adapter-plugins",
    "paperclip-adapter-prime-local:builtin",
    "prime-agent-patched:builtin",
  ]);
  // a denylist entry INSIDE a candidate (nested live path) protects the whole candidate
  const nested = findDenylistOverlap(path.join(sb.workDir, "x"), [{ path: path.join(sb.workDir, "x", "deep", "bin"), source: "t" }]);
  assert.equal(nested.source, "t");
  // symlink aliasing a denylisted path is still denied
  symlinkSync(live, path.join(sb.home, "alias"));
  assert.ok(findDenylistOverlap(path.join(sb.home, "alias"), [{ path: live, source: "t" }]));
  await ddRun(sb);
  assert.ok(existsSync(live));
  // the adapter dir named ONLY by adapter-plugins.json (builtin list emptied) is still kept
  const sb2 = ddSandbox();
  sb2.config.BUILTIN_DENYLIST = [];
  await ddRun(sb2);
  assert.ok(existsSync(path.join(sb2.workDir, "paperclip-adapter-prime-local")));
  rmSync(sb.home, { recursive: true, force: true });
  rmSync(sb2.home, { recursive: true, force: true });
});

test("AC3: denylist read failure => nothing is deleted (fail closed), for every failure shape", async () => {
  const shapes = {
    "injected lookup failure": (sb) => ({ loadDenylistFn: testDenylist([], "unavailable") }),
    "denylist file missing": (sb) => { rmSync(sb.config.DENYLIST_FILE); return {}; },
    "denylist file unreadable path (a directory)": (sb) => { rmSync(sb.config.DENYLIST_FILE); mkdirSync(sb.config.DENYLIST_FILE); return {}; },
    "denylist file has a relative path": (sb) => { writeFileSync(sb.config.DENYLIST_FILE, "work/relative\n"); return {}; },
    "adapter-plugins.json missing": (sb) => { rmSync(sb.config.ADAPTER_PLUGINS_FILE); return {}; },
    "adapter-plugins.json is not JSON": (sb) => { writeFileSync(sb.config.ADAPTER_PLUGINS_FILE, "{oops"); return {}; },
    "adapter-plugins.json is not an array": (sb) => { writeFileSync(sb.config.ADAPTER_PLUGINS_FILE, "{}"); return {}; },
    "adapter-plugins.json entry has a relative localPath": (sb) => { writeFileSync(sb.config.ADAPTER_PLUGINS_FILE, JSON.stringify([{ localPath: "work/x" }])); return {}; },
  };
  for (const [label, breakIt] of Object.entries(shapes)) {
    const sb = ddSandbox();
    const over = breakIt(sb);
    const before = sb.names();
    const s = await ddRun(sb, over);
    assert.equal(s.worktreeGuards.denylist.status, "unavailable", label);
    assert.equal(s.categories.worktrees.eligible, 0, label);
    assert.deepEqual(s.categories.worktrees.eligiblePaths, [], label);
    assert.ok(s.categories.worktrees.denylistGuardFailureExcludedPaths.length >= 1, `${label}: the would-be victim is reported`);
    assert.deepEqual(sb.names(), before, `${label}: nothing deleted`);
    rmSync(sb.home, { recursive: true, force: true });
  }
});

test("AC4: dry-run (the default) deletes nothing; --apply names the rule on every deleted-path log line", async () => {
  const sb = ddSandbox();
  const lines = [];
  const orig = console.log;
  const capture = (summary) => {
    console.log = (...a) => lines.push(a.join(" "));
    try {
      printSummary(summary);
    } finally {
      console.log = orig;
    }
  };
  const before = sb.names();
  const dry = await ddRun(sb, { apply: false });
  assert.deepEqual(sb.names(), before, "dry-run deletes nothing");
  capture(dry);
  assert.ok(lines.some((l) => /would delete: .*old-worktree {2}\[rule: registered-git-worktree \(store .*\)\]/.test(l)), lines.join("\n"));
  lines.length = 0;
  const applied = await ddRun(sb, { apply: true });
  capture(applied);
  const deletedLines = lines.filter((l) => /^ {2}deleted: /.test(l));
  assert.equal(deletedLines.length, 1);
  assert.match(deletedLines[0], /old-worktree {2}\[rule: registered-git-worktree/);
  assert.ok(lines.some((l) => /skipped: not-a-repo: .*old-extract$/.test(l)));
  assert.ok(lines.some((l) => /skipped: unregistered-clone: .*plain-clone$/.test(l)));
  assert.ok(lines.some((l) => /skipped: denylist \(builtin: .*prime-agent-patched$/.test(l)));
  rmSync(sb.home, { recursive: true, force: true });
});

test("AC4/idempotent: parseArgs default is dry-run; a second --apply deletes nothing more", async () => {
  const sb = ddSandbox();
  const first = await ddRun(sb);
  assert.equal(first.categories.worktrees.eligible, 1);
  const second = await ddRun(sb);
  assert.equal(second.categories.worktrees.eligible, 0);
  assert.deepEqual(sb.names(), ["old-extract", "paperclip-adapter-prime-local", "plain-clone", "prime-agent-patched"]);
  rmSync(sb.home, { recursive: true, force: true });
});

test("re-check right before delete: a dir that gains a keep marker after the scan is not deleted", async () => {
  const sb = ddSandbox();
  const wt = path.join(sb.workDir, "old-worktree");
  // evaluateWorktree reads WORKTREE_MAX_AGE_DAYS once per call: 4 candidates in
  // the scan pass, so read #5 is the re-check of the single eligible dir. Drop a
  // keep marker at that moment (stands in for "state changed while sizing ran").
  let reads = 0;
  const config = { ...sb.config };
  Object.defineProperty(config, "WORKTREE_MAX_AGE_DAYS", {
    get() {
      reads += 1;
      if (reads === 5) writeFileSync(path.join(wt, ".janitor-keep"), "");
      return 30;
    },
  });
  const s = await ddRun({ ...sb, config });
  assert.ok(existsSync(wt));
  assert.ok(reads >= 5, "the re-check pass ran");
  assert.deepEqual(s.categories.worktrees.skippedAtDelete.map((x) => [path.basename(x.path), x.reason]), [["old-worktree", "keep-marker"]]);
  assert.equal(s.categories.worktrees.eligible, 0);
  rmSync(sb.home, { recursive: true, force: true });
});

test("registry: main worktree of the store is never a registered (deletable) worktree; a missing store adds an error and no entries", () => {
  const sb = ddSandbox();
  const reg = loadWorktreeRegistry({ config: sb.config });
  assert.equal(reg.status, "ok");
  const names = reg.worktrees.map((w) => path.basename(w.path)).sort();
  assert.deepEqual(names, ["old-worktree", "prime-agent-patched"]);
  const missing = loadWorktreeRegistry({ config: { ...sb.config, WORKTREE_OBJECT_STORE_DIR: path.join(sb.home, "nope") } });
  assert.equal(missing.status, "partial");
  assert.deepEqual(missing.worktrees, []);
  assert.deepEqual(
    parseWorktreeListPorcelain("worktree /a\nHEAD x\nbranch y\n\nworktree /b\nHEAD z\ndetached\n\n"),
    [{ path: "/b", locked: false, prunable: false }],
  );
  rmSync(sb.home, { recursive: true, force: true });
});

// PLA-14679 hardening follow-ups (SecurityEngineer review of PLA-14633).

test("PLA-14679 locked: parseWorktreeListPorcelain reads `locked`, `locked <reason>` and `prunable`", () => {
  const text =
    "worktree /main\nHEAD a\nlocked main-is-ignored\n\n" + // idx 0 stays the main worktree
    "worktree /l1\nHEAD b\ndetached\nlocked\n\n" +
    "worktree /l2\nHEAD c\ndetached\nlocked reason with spaces\n\n" +
    "worktree /p\nHEAD d\ndetached\nprunable gitdir file points to non-existent location\n\n" +
    "worktree /plain\nHEAD e\nbranch refs/heads/x\n\n";
  assert.deepEqual(parseWorktreeListPorcelain(text), [
    { path: "/l1", locked: true, prunable: false },
    { path: "/l2", locked: true, prunable: false },
    { path: "/p", locked: false, prunable: true },
    { path: "/plain", locked: false, prunable: false },
  ]);
});

test("PLA-14679 locked: an old clean pushed LOCKED worktree is kept (even if allowlisted); the same worktree unlocked is deleted", async () => {
  const sb = ddSandbox();
  const dir = path.join(sb.workDir, "old-worktree");
  git(["worktree", "lock", "--reason", "operator keep", dir], sb.config.WORKTREE_OBJECT_STORE_DIR);
  const reg = loadWorktreeRegistry({ config: sb.config });
  assert.equal(reg.worktrees.find((w) => path.basename(w.path) === "old-worktree").locked, true);

  const ev = evaluateWorktree(dir, Date.now(), sb.config, [], [], { gitWorktrees: reg.worktrees, allowlist: [dir] });
  assert.equal(ev.eligible, false);
  assert.equal(ev.skipReason, "locked-worktree");
  assert.equal(ev.allowRule, null);

  const kept = await ddRun(sb, { loadAllowlistFn: testAllowlist([dir]) });
  assert.ok(existsSync(dir), "locked worktree must survive --apply");
  assert.ok(kept.categories.worktrees.skipped.some((x) => x.path === dir && x.reason === "locked-worktree"));
  assert.ok(!kept.categories.worktrees.eligiblePaths.includes(dir));

  git(["worktree", "unlock", dir], sb.config.WORKTREE_OBJECT_STORE_DIR);
  const gone = await ddRun(sb);
  assert.ok(!existsSync(dir), "same worktree unlocked is deleted");
  assert.deepEqual(gone.categories.worktrees.eligiblePaths.map((x) => path.basename(x)), ["old-worktree"]);
  rmSync(sb.home, { recursive: true, force: true });
});

test("PLA-14679 stale guards: a path added to adapter-plugins.json between scan and delete is kept", async () => {
  const sb = ddSandbox();
  const dir = path.join(sb.workDir, "old-worktree");
  let calls = 0;
  const loadDenylistFn = (args) => {
    const res = loadDenylist(args);
    if (++calls === 1) {
      // run-start snapshot is taken; THEN the live runtime registers this path
      writeFileSync(sb.config.ADAPTER_PLUGINS_FILE, JSON.stringify([{ packageName: "x", localPath: dir, type: "prime_local" }]));
    }
    return res;
  };
  const s = await ddRun(sb, { loadDenylistFn });
  assert.equal(calls, 2, "denylist is reloaded once right before the delete loop");
  assert.ok(existsSync(dir), "path denylisted after the scan must not be deleted");
  assert.equal(s.categories.worktrees.eligible, 0);
  assert.equal(s.categories.worktrees.skippedAtDelete.length, 1);
  assert.match(s.categories.worktrees.skippedAtDelete[0].reason, /^denylist \(adapter-plugins /);
  rmSync(sb.home, { recursive: true, force: true });
});

test("PLA-14679 stale guards: a denylist that cannot be reloaded at delete time deletes nothing", async () => {
  const sb = ddSandbox();
  const dir = path.join(sb.workDir, "old-worktree");
  let calls = 0;
  const loadDenylistFn = (args) => (++calls === 1 ? loadDenylist(args) : { status: "unavailable", entries: [], errors: ["injected reload failure"] });
  const s = await ddRun(sb, { loadDenylistFn });
  assert.ok(existsSync(dir));
  assert.equal(s.categories.worktrees.eligible, 0);
  assert.deepEqual(s.categories.worktrees.skippedAtDelete, [{ path: dir, reason: "denylist-reload-failed" }]);
  assert.equal(s.worktreeGuards.atDelete.denylist.status, "unavailable");
  // control: with a healthy reload the same sandbox deletes it
  const ok = await ddRun(sb);
  assert.ok(!existsSync(dir));
  assert.equal(ok.worktreeGuards.atDelete.denylist.status, "ok");
  rmSync(sb.home, { recursive: true, force: true });
});

test("PLA-14679 stale guards: a worktree locked between scan and delete is kept", async () => {
  const sb = ddSandbox();
  const dir = path.join(sb.workDir, "old-worktree");
  let calls = 0;
  const loadRegistryFn = (args) => {
    const res = loadWorktreeRegistry(args);
    if (++calls === 1) git(["worktree", "lock", dir], sb.config.WORKTREE_OBJECT_STORE_DIR);
    return res;
  };
  const s = await ddRun(sb, { loadRegistryFn });
  assert.ok(existsSync(dir));
  assert.deepEqual(s.categories.worktrees.skippedAtDelete, [{ path: dir, reason: "locked-worktree" }]);
  rmSync(sb.home, { recursive: true, force: true });
});

test("PLA-14679 glob lines: a denylist line with * ? [ ] fails closed (unavailable) instead of protecting a literal name", async () => {
  for (const line of ["/home/paperclip/work/foo-*", "/home/paperclip/work/foo-?", "/home/paperclip/work/[ab]", "~/work/x]"]) {
    assert.throws(() => parseDenylistText(`${line}\n`, "/home/paperclip"), /glob characters/, line);
  }
  const sb = ddSandbox();
  writeFileSync(sb.config.DENYLIST_FILE, "/home/paperclip/work/foo-*\n");
  const dl = loadDenylist({ config: sb.config });
  assert.equal(dl.status, "unavailable");
  assert.match(dl.errors.join("\n"), /glob characters/);
  const dir = path.join(sb.workDir, "old-worktree");
  const s = await ddRun(sb);
  assert.ok(existsSync(dir), "unreadable denylist => worktree category deletes nothing");
  assert.equal(s.categories.worktrees.eligible, 0);
  rmSync(sb.home, { recursive: true, force: true });
});

test("allowlist: missing file = empty (default-deny); entries match the candidate path exactly", () => {
  const sb = ddSandbox();
  assert.deepEqual(loadAllowlist({ config: sb.config }), { status: "ok", paths: [], errors: [] });
  writeFileSync(sb.config.ALLOWLIST_FILE, `# c\n${sb.workDir}/plain-clone\n`);
  assert.deepEqual(loadAllowlist({ config: sb.config }).paths, [path.join(sb.workDir, "plain-clone")]);
  const dir = path.join(sb.workDir, "plain-clone");
  // allowlisting a PARENT does not allow its children
  assert.equal(evaluateWorktree(dir, Date.now(), sb.config, [], [], { allowlist: [sb.workDir] }).eligible, false);
  rmSync(sb.home, { recursive: true, force: true });
});

test("parsers: denylist text is strict; adapter-plugins.json reads localPath and absolute packageName only", () => {
  assert.deepEqual(parseDenylistText("# c\n\n~/work/a # tail\n/abs/b\n", "/h"), ["/h/work/a", "/abs/b"]);
  assert.throws(() => parseDenylistText("relative/x\n"), /not an absolute path/);
  assert.deepEqual(
    parseAdapterPluginsJson(JSON.stringify([{ packageName: "/p/x", localPath: "/l/x" }, { packageName: "@scope/npm-adapter" }, { type: "t" }]), "/h").sort(),
    ["/l/x", "/p/x"],
  );
  assert.deepEqual(parseAdapterPluginsJson("[]"), []);
  assert.throws(() => parseAdapterPluginsJson('["x"]'), /not an object/);
});

// ---------------------------------------------------------------------------
// df parsing
// ---------------------------------------------------------------------------

test("parseDfUsePercent reads the Use% column from df -kP output", () => {
  const sample = "Filesystem     1024-blocks      Used Available Capacity Mounted on\n/dev/sda1      202080820 181677312   9977284       92% /\n";
  assert.equal(parseDfUsePercent(sample), 92);
});

// ---------------------------------------------------------------------------
// End-to-end: run() against an isolated sandbox, dry-run vs apply,
// and apply-twice idempotency (AC4).
// ---------------------------------------------------------------------------

// Test-only lstat: dirs contribute nothing and ctime reads as mtime, so
// fixtures aged with utimes behave as "old" under the real age signal.
function leafOnlyLstat(p) {
  const st = lstatSync(p);
  const out = Object.assign(Object.create(Object.getPrototypeOf(st)), st);
  if (st.isDirectory()) Object.assign(out, { mtimeMs: 0, ctimeMs: 0 });
  else out.ctimeMs = st.mtimeMs;
  return out;
}

function buildSandbox() {
  const home = tmpdir("janitor-sandbox-");
  const backupsDir = path.join(home, "backups");
  const runLogsDir = path.join(home, "run-logs");
  const workDir = path.join(home, "work");
  const tmpDir = path.join(home, "tmpscratch");
  mkdirSync(backupsDir, { recursive: true });
  mkdirSync(runLogsDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  mkdirSync(tmpDir, { recursive: true });

  // 30 hourly backups -- only the newest 24 should survive.
  const start = Date.UTC(2026, 6, 31, 12, 0, 0);
  for (let i = 0; i < 30; i += 1) {
    const t = new Date(start - i * 60 * 60 * 1000);
    const name = `paperclip-${t.toISOString().slice(0, 10).replace(/-/g, "")}-${t
      .toISOString()
      .slice(11, 19)
      .replace(/:/g, "")}.sql.gz`;
    writeFileSync(path.join(backupsDir, name), "x".repeat(10));
  }

  // run-logs: one old, one fresh.
  touch(path.join(runLogsDir, "company", "agent", "old-run.ndjson"), {
    mtime: new Date(Date.now() - 40 * 24 * 60 * 60 * 1000),
  });
  touch(path.join(runLogsDir, "company", "agent", "fresh-run.ndjson"));

  // worktrees: one stale+not-a-repo (deletable), one stale+safe git repo
  // (deletable), one fresh safe git repo (must survive -- regression guard
  // for the 17 live 2026-07-31 worktrees in the real audit).
  const oldTime = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
  touch(path.join(workDir, "derived-extract", "some-file.txt"), { mtime: oldTime });

  const staleRemote = makeBareRemote();
  const staleRepo = path.join(workDir, "stale-safe-repo");
  mkdirSync(staleRepo);
  git(["init", "-q", "-b", "main"], staleRepo);
  git(["config", "user.email", "test@example.com"], staleRepo);
  git(["config", "user.name", "Test"], staleRepo);
  writeFileSync(path.join(staleRepo, "f.txt"), "x");
  git(["add", "."], staleRepo);
  git(["commit", "-q", "-m", "c"], staleRepo);
  git(["remote", "add", "origin", staleRemote], staleRepo);
  git(["push", "-q", "origin", "main"], staleRepo);
  utimesSync(path.join(staleRepo, "f.txt"), oldTime, oldTime);

  const liveRemote = makeBareRemote();
  const liveRepo = path.join(workDir, "live-2026-07-31-repo");
  mkdirSync(liveRepo);
  git(["init", "-q", "-b", "main"], liveRepo);
  git(["config", "user.email", "test@example.com"], liveRepo);
  git(["config", "user.name", "Test"], liveRepo);
  writeFileSync(path.join(liveRepo, "f.txt"), "x");
  git(["add", "."], liveRepo);
  git(["commit", "-q", "-m", "c"], liveRepo);
  git(["remote", "add", "origin", liveRemote], liveRepo);
  git(["push", "-q", "origin", "main"], liveRepo);
  // Freshly touched -- must NOT be deleted.

  // tmp scratch: one old pla* dir, one fresh.
  touch(path.join(tmpDir, "pla9001", "scratch.txt"), { mtime: oldTime });
  touch(path.join(tmpDir, "pla9002", "scratch.txt"));

  const config = {
    ...CONFIG,
    BACKUPS_DIR: backupsDir,
    BACKUPS_KEEP_HOURLY: 24, // fixture math below assumes 24/7/4 (live default is 6/3/0, PLA-14720)
    BACKUPS_KEEP_DAILY: 7,
    BACKUPS_KEEP_WEEKLY: 4,
    RUN_LOGS_DIR: runLogsDir,
    WORKTREE_SCAN_DIRS: [workDir],
    WORKTREE_HOME_GLOB_ROOT: home,
    WORKTREE_HOME_GLOB_PATTERNS: [],
    // Points at a nonexistent dir so pruneWorktreeRegistrations() is a
    // no-op here -- these generic tests don't model a shared object store,
    // and must never touch the real one the janitor targets on the host.
    WORKTREE_OBJECT_STORE_DIR: path.join(home, "no-such-object-store"),
    TMP_DIR: tmpDir,
    TMP_SCRATCH_PATTERNS: [/^pla/],
    STATE_DIR: path.join(home, "state"),
    DISK_ALARM_PATH: "/",
    // Deliberately points at a nonexistent file so readApiCredential() can
    // never find a real credential. The real host this suite runs on can be
    // at or above the alarm threshold at any given time (it was at 92% when
    // this was written) -- without this, an --apply sandbox test would read
    // the scoped ~/.paperclip/keys/janitor.key and file a real
    // production issue purely as a side effect of the disk being full,
    // which is exactly the kind of blast radius this janitor must not have.
    PAPERCLIP_KEY_FILE_PATH: path.join(home, "no-such.key"),
    SELF_SCRIPT_PATH: path.join(home, "__self_not_under_any_candidate__", "host-disk-janitor.mjs"),
    // Report-only owner-decision scan must never walk the real $HOME in tests.
    OWNER_DECISION_GLOBS: [],
    OWNER_DECISION_PATHS: [],
    // Fixtures can only age leaf mtimes (ctime is not settable); never shell out to docker.
    TMP_AGE_LSTAT: leafOnlyLstat,
    DOCKER_MOUNTS: () => ({ ok: true, paths: new Set() }),
  };
  return { home, remotes: [staleRemote, liveRemote], config };
}

test("run() dry-run reports correct candidates without touching disk", async () => {
  const { home, remotes, config } = buildSandbox();
  const before = {
    backups: readdirSync(config.BACKUPS_DIR).length,
    worktrees: readdirSync(path.join(home, "work")).length,
  };

  const summary = await run({ apply: false, config, loadRegistered: testRegistered(), loadAllowlistFn: testAllowlist([path.join(home, "work", "stale-safe-repo")]) });

  assert.equal(summary.categories.backups.totalFiles, 30);
  // 24 kept by the hourly bucket. The single remaining calendar day already
  // has a dump in the hourly window, so it takes no daily slot (PLA-14720: a
  // day is never kept twice). +1 by weekly (newest of the single remaining
  // ISO week not already covered) = 25 kept, 5 pruned.
  assert.equal(summary.categories.backups.prunedFiles, 5);
  assert.equal(summary.categories.runLogs.prunedFiles, 1);
  // Only stale-safe-repo (allowlisted, clean, pushed, old). derived-extract is
  // an old not-a-repo dir: never eligible.
  assert.equal(summary.categories.worktrees.eligible, 1);
  assert.deepEqual(summary.categories.worktrees.eligiblePaths.map((p) => path.basename(p)), ["stale-safe-repo"]);
  assert.deepEqual(summary.categories.worktrees.skipped, [{ path: path.join(home, "work", "derived-extract"), reason: "not-a-repo" }]);
  assert.ok(!summary.categories.worktrees.eligiblePaths.some((p) => p.includes("live-2026-07-31-repo")));
  assert.equal(summary.categories.tmpScratch.eligible, 1);

  // Dry-run must not have deleted anything.
  assert.equal(readdirSync(config.BACKUPS_DIR).length, before.backups);
  assert.equal(readdirSync(path.join(home, "work")).length, before.worktrees);

  rmSync(home, { recursive: true, force: true });
  for (const remote of remotes) rmSync(remote, { recursive: true, force: true });
});

test("run() --apply deletes eligible items and excludes live/dirty ones (AC3 regression guard)", async () => {
  const { home, remotes, config } = buildSandbox();
  const summary = await run({ apply: true, config, loadRegistered: testRegistered(), loadAllowlistFn: testAllowlist([path.join(home, "work", "stale-safe-repo")]) });

  assert.equal(summary.categories.backups.prunedFiles, 5);
  assert.equal(readdirSync(config.BACKUPS_DIR).length, 25);

  const remainingWork = readdirSync(path.join(home, "work"));
  assert.ok(remainingWork.includes("derived-extract"), "an old not-a-repo dir is never deleted");
  assert.deepEqual(summary.categories.worktrees.eligibleRules, [{ path: path.join(home, "work", "stale-safe-repo"), rule: "allowlist" }]);
  assert.ok(!remainingWork.includes("stale-safe-repo"));
  assert.ok(remainingWork.includes("live-2026-07-31-repo"), "must not delete a fresh, live worktree");

  assert.ok(!existsSync(path.join(config.TMP_DIR, "pla9001")));
  assert.ok(existsSync(path.join(config.TMP_DIR, "pla9002")));

  rmSync(home, { recursive: true, force: true });
  for (const remote of remotes) rmSync(remote, { recursive: true, force: true });
});

test("run() --apply twice in a row is a no-op the second time (AC4 idempotency)", async () => {
  const { home, remotes, config } = buildSandbox();
  const allow = { loadAllowlistFn: testAllowlist([path.join(home, "work", "stale-safe-repo")]) };
  const first = await run({ apply: true, config, loadRegistered: testRegistered(), ...allow });
  assert.ok(first.categories.backups.prunedFiles > 0);

  const second = await run({ apply: true, config, loadRegistered: testRegistered(), ...allow });
  assert.equal(second.categories.backups.prunedFiles, 0);
  assert.equal(second.categories.runLogs.prunedFiles, 0);
  assert.equal(second.categories.worktrees.eligible, 0);
  assert.equal(second.categories.tmpScratch.eligible, 0);

  rmSync(home, { recursive: true, force: true });
  for (const remote of remotes) rmSync(remote, { recursive: true, force: true });
});

test("run() --apply prunes stale git-worktree registrations after deleting eligible worktree dirs (blocker 3 regression)", async () => {
  const home = tmpdir("janitor-wtprune-");
  const mainRepo = path.join(home, "main-repo");
  mkdirSync(mainRepo);
  git(["init", "-q", "-b", "main"], mainRepo);
  git(["config", "user.email", "test@example.com"], mainRepo);
  git(["config", "user.name", "Test"], mainRepo);
  writeFileSync(path.join(mainRepo, "f.txt"), "x");
  git(["add", "."], mainRepo);
  git(["commit", "-q", "-m", "c"], mainRepo);
  const remote = makeBareRemote();
  git(["remote", "add", "origin", remote], mainRepo);
  git(["push", "-q", "origin", "main"], mainRepo);

  const workDir = path.join(home, "work");
  mkdirSync(workDir, { recursive: true });
  const wtPath = path.join(workDir, "stale-worktree");
  git(["worktree", "add", "-q", "-b", "stale-branch", wtPath], mainRepo);
  git(["push", "-q", "origin", "stale-branch"], wtPath);
  const oldTime = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
  utimesSync(path.join(wtPath, "f.txt"), oldTime, oldTime);

  assert.ok(existsSync(path.join(mainRepo, ".git", "worktrees", "stale-worktree")), "sanity: worktree registered");

  const config = {
    ...CONFIG,
    BACKUPS_DIR: path.join(home, "backups-unused"),
    RUN_LOGS_DIR: path.join(home, "run-logs-unused"),
    WORKTREE_SCAN_DIRS: [workDir],
    WORKTREE_HOME_GLOB_ROOT: home,
    WORKTREE_HOME_GLOB_PATTERNS: [],
    WORKTREE_OBJECT_STORE_DIR: mainRepo,
    TMP_DIR: path.join(home, "tmp-unused"),
    TMP_SCRATCH_PATTERNS: [],
    STATE_DIR: path.join(home, "state"),
    PAPERCLIP_KEY_FILE_PATH: path.join(home, "no-such.key"),
    SELF_SCRIPT_PATH: path.join(home, "__self_not_under_any_candidate__", "host-disk-janitor.mjs"),
  };

  // Real `git worktree list` of the real (sandbox) object store: no stubs.
  const registry = loadWorktreeRegistry({ config });
  assert.equal(registry.status, "ok");
  assert.deepEqual(registry.worktrees.map((w) => w.path), [fs_realpath(wtPath)]);
  assert.equal(evaluateWorktree(wtPath, Date.now(), config).eligible, false, "without the registry the stale worktree is NOT eligible");
  const ev = evaluateWorktree(wtPath, Date.now(), config, [], [], { gitWorktrees: registry.worktrees });
  assert.equal(ev.eligible, true, "sanity: stale REGISTERED worktree is eligible");
  assert.match(ev.allowRule, /^registered-git-worktree/);

  const summary = await run({ apply: true, config, loadRegistered: testRegistered(), loadRegistryFn: loadWorktreeRegistry });

  assert.ok(!existsSync(wtPath), "stale worktree directory must be deleted");
  assert.ok(
    !existsSync(path.join(mainRepo, ".git", "worktrees", "stale-worktree")),
    "git worktree prune must clear the now-dangling registration",
  );
  assert.ok(summary.categories.worktrees.registrationPrune, "run() must report the registration-prune outcome");
  assert.equal(summary.categories.worktrees.registrationPrune.pruned, 1);

  rmSync(home, { recursive: true, force: true });
  rmSync(remote, { recursive: true, force: true });
});

test("run() dry-run alarm never makes a network call even when threshold is exceeded", async () => {
  const { home, remotes, config } = buildSandbox();
  const alarmConfig = { ...config, DISK_ALARM_THRESHOLD_PCT: 0 }; // guaranteed to alarm
  const summary = await run({ apply: false, config: alarmConfig, loadRegistered: testRegistered() });
  assert.equal(summary.diskAlarm.alarmed, true);
  assert.equal(summary.diskAlarm.wouldFileIssue, true);
  assert.equal(summary.diskAlarm.action, null);
  rmSync(home, { recursive: true, force: true });
  for (const remote of remotes) rmSync(remote, { recursive: true, force: true });
});

test("run() records diskAlarm.measuredAt at the df reading, not at the run start (PLA-14801)", async () => {
  const { home, remotes, config } = buildSandbox();
  const startMs = Date.now() - 3600 * 1000; // pretend the run started an hour ago
  const before = Date.now();
  const summary = await run({ apply: false, nowMs: startMs, config, loadRegistered: testRegistered() });
  const after = Date.now();
  assert.equal(summary.timestamp, new Date(startMs).toISOString());
  const m = Date.parse(summary.diskAlarm.measuredAt);
  assert.ok(m >= before && m <= after, "measuredAt is the real reading time, not summary.timestamp");
  rmSync(home, { recursive: true, force: true });
  for (const remote of remotes) rmSync(remote, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// 2026-09-09 reap fix: DB-registered plugin package paths are never deletion-eligible
// ---------------------------------------------------------------------------

test("parseEmbeddedPostgresDataDir prefers the instance data dir over unrelated postgres processes", () => {
  const psText = [
    "  123 /usr/lib/postgresql/15/bin/postgres -D /var/lib/postgresql/15/main -p 5432",
    "  456 /work/pg18-tools/bin/postgres -D /tmp/sync8241-staging/pgdata -p 55432 -c listen_addresses=127.0.0.1",
    "  789 @embedded-postgres/native/bin/postgres -D /home/op/.paperclip/instances/default/db -p 54329 -c listen_addresses=",
  ].join("\n");
  assert.equal(parseEmbeddedPostgresDataDir(psText), "/home/op/.paperclip/instances/default/db");
  assert.equal(parseEmbeddedPostgresDataDir("no postgres here"), null);
});

test("parsePostmasterOpts tolerates the per-argument quoting postmaster.opts uses", () => {
  const opts = '"-p" "54329" "-c" "unix_socket_directories=/tmp/paperclip-pg-abc" "-c" "listen_addresses="';
  const parsed = parsePostmasterOpts(opts);
  assert.equal(parsed.port, 54329);
  assert.equal(parsed.socketDir, "/tmp/paperclip-pg-abc");
});

test("resolveDbCredential reads a 0600 credential file and refuses looser modes (value never logged)", () => {
  const io = {
    exists: () => true,
    mode: (p) => (p.startsWith("/good") ? 0o600 : 0o644),
    read: () => "secret-value-must-never-be-printed",
  };
  assert.deepEqual(
    { source: resolveDbCredential({ env: {}, dataDir: "/good/db", io }).source },
    { source: "credfile" },
  );
  assert.throws(() => resolveDbCredential({ env: {}, dataDir: "/bad/db", io }), /expected 600/);
  assert.throws(() => resolveDbCredential({ env: {}, dataDir: null, io }), /data dir/);
});

test("findRegisteredOverlap matches equal, candidate-inside-root, and root-inside-candidate", () => {
  const roots = ["/live/tree", "/other/root"];
  assert.equal(findRegisteredOverlap("/live/tree", roots), "/live/tree"); // equal
  assert.equal(findRegisteredOverlap("/live/tree/sub/dir", roots), "/live/tree"); // candidate inside root
  assert.equal(findRegisteredOverlap("/live", roots), "/live/tree"); // root inside candidate
  assert.equal(findRegisteredOverlap("/unrelated/path", roots), null);
  assert.equal(findRegisteredOverlap("/unrelated/path", []), null);
  assert.equal(findRegisteredOverlap("/live/./tree", roots), "/live/tree"); // normalization
});

test("evaluateWorktree never makes a registered plain-copy install eligible (2026-09-09 reap regression)", () => {
  const home = tmpdir("janitor-registered-");
  const work = path.join(home, "work");
  const deployTree = path.join(work, "deploy-tree");
  mkdirSync(deployTree, { recursive: true });
  // A plain-copy install: no .git, every file 60 days old -> old not-a-repo,
  // which is exactly the shape the janitor reaped on 2026-09-09.
  writeFileSync(path.join(deployTree, "index.js"), "old");
  const oldTime = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000);
  utimesSync(path.join(deployTree, "index.js"), oldTime, oldTime);
  const config = {
    ...CONFIG,
    SELF_SCRIPT_PATH: path.join(home, "elsewhere", "host-disk-janitor.mjs"),
  };

  // Since 2026-12-15 a not-a-repo dir is never eligible, registered or not
  // (the registry guard is now defense in depth behind the default-deny rule).
  const withoutDb = evaluateWorktree(deployTree, Date.now(), config, [], [], { allowlist: [deployTree] });
  assert.equal(withoutDb.eligible, false, "not-a-repo is never eligible, even when allowlisted");
  assert.equal(withoutDb.skipReason, "not-a-repo");

  const withDb = evaluateWorktree(deployTree, Date.now(), config, [deployTree]);
  assert.equal(withDb.eligible, false, "registered root must never be eligible");
  assert.equal(withDb.registeredRoot, deployTree);
  assert.equal(withDb.classification, "not-a-repo");
  assert.equal(withDb.isOldEnough, true, "exclusion must not depend on age");

  rmSync(home, { recursive: true, force: true });
});

test("evaluateTmpEntry applies the same registered-path guard", () => {
  const home = tmpdir("janitor-tmpreg-");
  const scratch = path.join(home, "pla9001");
  mkdirSync(scratch, { recursive: true });
  writeFileSync(path.join(scratch, "f.txt"), "x");
  const oldTime = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000);
  utimesSync(path.join(scratch, "f.txt"), oldTime, oldTime);
  const config = { ...CONFIG };
  assert.equal(evaluateTmpEntry(scratch, Date.now(), config, [scratch]).eligible, false);
  assert.equal(evaluateTmpEntry(scratch, Date.now(), config, []).eligible, true);
  rmSync(home, { recursive: true, force: true });
});

test("loadRegisteredPackagePaths JSON override dedupes and resolves; malformed override fails unavailable", async () => {
  const ok = await loadRegisteredPackagePaths({
    config: { ...CONFIG, REGISTERED_PATHS_JSON_OVERRIDE: '["/a/b", "/a/b/"]' },
  });
  assert.equal(ok.status, "ok");
  assert.equal(ok.source, "json-override");
  assert.deepEqual(ok.paths, ["/a/b"]);

  const bad = await loadRegisteredPackagePaths({
    config: { ...CONFIG, REGISTERED_PATHS_JSON_OVERRIDE: '{"not":"an array"}' },
  });
  assert.equal(bad.status, "unavailable");
  assert.match(bad.error, /not a JSON array/);
});

test("run() fails CLOSED when the registered-path lookup is unavailable (registry-outage fail-safe)", async () => {
  const { home, remotes, config } = buildSandbox();
  const summary = await run({
    apply: false,
    config,
    loadRegistered: async () => ({ status: "unavailable", paths: [], source: "db", error: "injected outage" }),
    loadAllowlistFn: testAllowlist([path.join(home, "work", "stale-safe-repo")]),
  });
  assert.equal(summary.registeredPackagePaths.status, "unavailable");
  assert.equal(summary.categories.worktrees.eligible, 0, "no worktree may be deleted while the registry is unreachable");
  assert.equal(summary.categories.worktrees.eligibleBeforeRegisteredGuard, 1);
  assert.equal(summary.categories.worktrees.guardFailureExcludedPaths.length, 1);
  assert.equal(summary.categories.tmpScratch.eligible, 0);
  assert.equal(summary.categories.tmpScratch.guardFailureExcludedPaths.length, 1);
  rmSync(home, { recursive: true, force: true });
  for (const remote of remotes) rmSync(remote, { recursive: true, force: true });
});

test("run() excludes a registered candidate and reports the exclusion with its root", async () => {
  const { home, remotes, config } = buildSandbox();
  const registeredRoot = path.join(config.WORKTREE_SCAN_DIRS[0], "stale-safe-repo");
  const allow = { loadAllowlistFn: testAllowlist([registeredRoot]) };
  const control = await run({ apply: false, config, loadRegistered: testRegistered(), ...allow });
  assert.equal(control.categories.worktrees.eligible, 1, "sanity: allowlisted stale clone is eligible without the registry entry");
  const summary = await run({
    apply: false,
    config,
    loadRegistered: testRegistered([registeredRoot]),
    ...allow,
  });
  assert.equal(summary.registeredPackagePaths.count, 1);
  assert.equal(summary.categories.worktrees.eligible, 0); // the registered root is excluded
  assert.equal(summary.categories.worktrees.excludedRegistered.length, 1);
  assert.deepEqual(
    summary.categories.worktrees.excludedRegistered[0],
    { path: registeredRoot, registeredRoot },
  );
  assert.ok(
    !summary.categories.worktrees.eligiblePaths.includes(registeredRoot),
    "registered candidate must not appear among deletion candidates",
  );
  rmSync(home, { recursive: true, force: true });
  for (const remote of remotes) rmSync(remote, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// /tmp unmatched category (any name, agent uid, >= TMP_UNMATCHED_MAX_AGE_DAYS)
// ---------------------------------------------------------------------------

const UID = process.getuid();
const OLD = new Date(Date.now() - 40 * 24 * 3600 * 1000);

function unmatchedConfig(tmpDir, extra = {}) {
  return { ...CONFIG, TMP_DIR: tmpDir, TMP_OWNER_UID: UID, TMP_UNMATCHED_MAX_AGE_DAYS: 14, TMP_AGE_LSTAT: leafOnlyLstat, DOCKER_MOUNTS: () => ({ ok: true, paths: new Set() }), ...extra };
}

test("tmpUnmatchedExclusionReason: protected names, special files, foreign owner fail closed", () => {
  const cfg = { ...CONFIG, TMP_OWNER_UID: 1000 };
  const ok = (name, kind = "dir", uid = 1000) => tmpUnmatchedExclusionReason({ name, kind, uid }, cfg);
  assert.equal(ok("f53rb"), null);
  assert.equal(ok("sync8241-staging"), null);
  assert.equal(ok("notes.json", "file"), null);
  assert.equal(ok("paperclip-pg-abc"), "protected-name");
  assert.equal(ok("systemd-private-xyz-llama.service-1"), "protected-name");
  assert.equal(ok(".X11-unix"), "protected-name");
  assert.equal(ok(".ICE-unix"), "protected-name");
  assert.equal(ok(".hidden-anything"), "protected-name");
  assert.equal(ok("tmux-1000"), "protected-name");
  assert.equal(ok("some.sock", "socket"), "special-file:socket");
  assert.equal(ok("pipe", "fifo"), "special-file:fifo");
  assert.equal(ok("link", "symlink"), "special-file:symlink");
  assert.equal(ok("rootdir", "dir", 0), "foreign-owner");
  assert.equal(ok("pla7777"), "pattern-category"); // owned by the 30-day pattern rule
});

test("evaluateTmpUnmatched: old uid-owned any-name entries are candidates; fresh, protected, socket, registered are not", async () => {
  const dir = tmpdir("janitor-unmatched-");
  touch(path.join(dir, "f53rb", "deep", "a.bin"), { mtime: OLD });
  touch(path.join(dir, "old-file.json"), { mtime: OLD });
  touch(path.join(dir, "fresh-dir", "x"));
  touch(path.join(dir, "mixed", "old"), { mtime: OLD });
  touch(path.join(dir, "mixed", "new")); // one fresh leaf keeps the whole entry
  touch(path.join(dir, "paperclip-pg-1", "x"), { mtime: OLD });
  touch(path.join(dir, "tmux-1000", "x"), { mtime: OLD });
  touch(path.join(dir, ".X11-unix", "x"), { mtime: OLD });
  touch(path.join(dir, "registered-plugin", "x"), { mtime: OLD });
  const sockPath = path.join(dir, "live.sock");
  const server = net.createServer();
  await new Promise((r) => server.listen(sockPath, r));
  try {
    const live = { ok: true, paths: new Set() };
    const res = evaluateTmpUnmatched(Date.now(), unmatchedConfig(dir), {
      live,
      registeredPaths: [path.join(dir, "registered-plugin")],
    });
    const cands = res.candidates.map((c) => path.basename(c.path)).sort();
    assert.deepEqual(cands, ["f53rb", "old-file.json"]);
    const reasons = Object.fromEntries(res.excluded.map((e) => [path.basename(e.path), e.reason]));
    assert.equal(reasons["paperclip-pg-1"], "protected-name");
    assert.equal(reasons["tmux-1000"], "protected-name");
    assert.equal(reasons[".X11-unix"], "protected-name");
    assert.equal(reasons["live.sock"], "special-file:socket");
    assert.equal(reasons["registered-plugin"], "registered-package-path");
  } finally {
    server.close();
  }
});

test("evaluateTmpUnmatched: entry that is a live cwd or holds an open fd is excluded", () => {
  const dir = tmpdir("janitor-unmatched-live-");
  touch(path.join(dir, "cwd-of-proc", "x"), { mtime: OLD });
  touch(path.join(dir, "fd-holder", "sub", "db.sqlite"), { mtime: OLD });
  touch(path.join(dir, "idle", "x"), { mtime: OLD });
  const live = {
    ok: true,
    paths: new Set([path.join(dir, "cwd-of-proc"), path.join(dir, "fd-holder", "sub", "db.sqlite")]),
  };
  const res = evaluateTmpUnmatched(Date.now(), unmatchedConfig(dir), { live });
  assert.deepEqual(res.candidates.map((c) => path.basename(c.path)), ["idle"]);
  assert.equal(res.excluded.filter((e) => e.reason === "in-use-by-live-process").length, 2);
});

test("evaluateTmpUnmatched: failed /proc scan keeps everything (fail closed)", () => {
  const dir = tmpdir("janitor-unmatched-procfail-");
  touch(path.join(dir, "idle", "x"), { mtime: OLD });
  const res = evaluateTmpUnmatched(Date.now(), unmatchedConfig(dir), { live: { ok: false, paths: new Set() } });
  assert.equal(res.candidates.length, 0);
  assert.equal(res.excluded[0].reason, "live-process-scan-failed");
  // and collectLiveProcessPaths itself reports !ok on an unreadable proc dir
  assert.equal(collectLiveProcessPaths(path.join(dir, "no-such-proc")).ok, false);
  // an empty proc dir (no readable cwd at all) is also a failure, not "no users"
  const emptyProc = tmpdir("janitor-emptyproc-");
  assert.equal(collectLiveProcessPaths(emptyProc).ok, false);
});

test("collectLiveProcessPaths sees this test process's own cwd and open fds", () => {
  const live = collectLiveProcessPaths("/proc");
  assert.equal(live.ok, true);
  assert.ok(live.paths.has(process.cwd()));
  assert.equal(isEntryInUse(path.dirname(process.cwd()), live.paths), true);
});

test("run(): unmatched category is report-only unless TMP_UNMATCHED_DELETE is on; deletes when on; idempotent", async () => {
  const { config } = buildSandbox();
  touch(path.join(config.TMP_DIR, "free-form-scratch", "x"), { mtime: OLD });
  const cfg = { ...config, TMP_OWNER_UID: UID, TMP_SCRATCH_PATTERNS: [/^pla/] };
  const gated = await run({ apply: true, config: { ...cfg, TMP_UNMATCHED_DELETE: false }, loadRegistered: testRegistered() });
  assert.equal(gated.categories.tmpUnmatched.deleted, false);
  assert.ok(gated.categories.tmpUnmatched.candidates.some((c) => c.path.endsWith("free-form-scratch")));
  assert.ok(existsSync(path.join(config.TMP_DIR, "free-form-scratch")));
  const on = await run({ apply: true, config: { ...cfg, TMP_UNMATCHED_DELETE: true }, loadRegistered: testRegistered() });
  assert.equal(on.categories.tmpUnmatched.deleted, true);
  assert.ok(!existsSync(path.join(config.TMP_DIR, "free-form-scratch")));
  const again = await run({ apply: true, config: { ...cfg, TMP_UNMATCHED_DELETE: true }, loadRegistered: testRegistered() });
  assert.ok(!again.categories.tmpUnmatched.candidates.some((c) => c.path.endsWith("free-form-scratch")));
});

test("run(): unmatched category fails closed when the registered-path lookup is unavailable", async () => {
  const { config } = buildSandbox();
  touch(path.join(config.TMP_DIR, "free-form-scratch", "x"), { mtime: OLD });
  const summary = await run({
    apply: true,
    config: { ...config, TMP_OWNER_UID: UID, TMP_UNMATCHED_DELETE: true },
    loadRegistered: async () => ({ status: "unavailable", paths: [], source: "test", error: "down" }),
  });
  assert.equal(summary.categories.tmpUnmatched.eligible, 0);
  assert.ok(existsSync(path.join(config.TMP_DIR, "free-form-scratch")));
});

test("scanOwnerDecisionPaths lists but never deletes", () => {
  const home = tmpdir("janitor-owner-");
  touch(path.join(home, ".pap1886-build", "big"), { mtime: OLD });
  touch(path.join(home, "hist.sqlite"));
  const cfg = {
    ...CONFIG,
    OWNER_DECISION_GLOBS: [{ dir: home, pattern: /^\.pap18/ }],
    OWNER_DECISION_PATHS: [path.join(home, "hist.sqlite"), path.join(home, "missing")],
  };
  const out = scanOwnerDecisionPaths(cfg).map((e) => path.basename(e.path));
  assert.deepEqual(out, [".pap1886-build", "hist.sqlite"]);
  assert.ok(existsSync(path.join(home, ".pap1886-build", "big")));
});

// ---------------------------------------------------------------------------
// Disk alarm wakes an owner
// ---------------------------------------------------------------------------

function fakeFetch({ open = [], comments = [] } = {}) {
  const calls = [];
  const impl = async (url, init = {}) => {
    const method = init.method || "GET";
    calls.push({ url, method, body: init.body ? JSON.parse(init.body) : undefined });
    const json = (b, status = 200) => ({ ok: status < 400, status, json: async () => b });
    if (method === "GET" && url.includes("/companies/")) return json(open);
    if (method === "GET" && url.endsWith("/comments")) return json(comments);
    if (method === "POST" && url.includes("/companies/")) return json({ id: "new-id", identifier: "ALARM-2" }, 201);
    return json({}, 200);
  };
  return { impl, calls };
}

const CRED = { apiBase: "http://api.test", token: "t" };
const ALARM_CFG = { ...CONFIG, DISK_ALARM_ASSIGNEE_AGENT_ID: "cto-agent" };
const NOW = Date.parse("2026-09-28T02:00:00Z");

test("fileDiskAlarmIssue: create assigns the owner with status todo", async () => {
  const f = fakeFetch();
  const r = await fileDiskAlarmIssue({ usePercent: 91, threshold: 85, companyId: "c", credential: CRED, nowMs: NOW, config: ALARM_CFG, fetchImpl: f.impl });
  assert.equal(r.created, true);
  const post = f.calls.find((c) => c.method === "POST");
  assert.equal(post.body.assigneeAgentId, "cto-agent");
  assert.equal(post.body.status, "todo");
});

test("fileDiskAlarmIssue: dedup hit on unassigned backlog alarm reassigns to owner + todo and posts the daily bump", async () => {
  const f = fakeFetch({ open: [{ id: "a1", identifier: "ALARM-1", title: "[host-disk-alarm] x", status: "backlog", assigneeAgentId: null }] });
  const r = await fileDiskAlarmIssue({ usePercent: 91, threshold: 85, companyId: "c", credential: CRED, nowMs: NOW, config: ALARM_CFG, fetchImpl: f.impl });
  assert.equal(r.created, false);
  assert.equal(r.reassigned, true);
  assert.equal(r.commented, true);
  const patch = f.calls.find((c) => c.method === "PATCH");
  assert.deepEqual(patch.body, { assigneeAgentId: "cto-agent", status: "todo" });
  const post = f.calls.find((c) => c.method === "POST");
  assert.match(post.body.body, /91%/);
  assert.ok(post.body.body.includes(dailyBumpMarker(NOW)));
  assert.equal(f.calls.filter((c) => c.method === "POST" && c.url.includes("/companies/")).length, 0);
});

test("fileDiskAlarmIssue: keeps an existing assignee, bumps a backlog one to todo", async () => {
  const f = fakeFetch({ open: [{ id: "a1", title: "[host-disk-alarm] x", status: "backlog", assigneeAgentId: "someone" }] });
  await fileDiskAlarmIssue({ usePercent: 90, threshold: 85, companyId: "c", credential: CRED, nowMs: NOW, config: ALARM_CFG, fetchImpl: f.impl });
  assert.deepEqual(f.calls.find((c) => c.method === "PATCH").body, { assigneeAgentId: "someone", status: "todo" });
});

test("fileDiskAlarmIssue: at most one comment per UTC day; no reassign when already owned + active", async () => {
  const open = [{ id: "a1", title: "[host-disk-alarm] x", status: "todo", assigneeAgentId: "cto-agent" }];
  const same = fakeFetch({ open, comments: [{ body: `earlier\n${dailyBumpMarker(NOW - 3600 * 1000)}` }] });
  const r1 = await fileDiskAlarmIssue({ usePercent: 91, threshold: 85, companyId: "c", credential: CRED, nowMs: NOW, config: ALARM_CFG, fetchImpl: same.impl });
  assert.equal(r1.commented, false);
  assert.equal(r1.reassigned, false);
  assert.equal(same.calls.filter((c) => c.method !== "GET").length, 0);
  const nextDay = fakeFetch({ open, comments: [{ body: dailyBumpMarker(NOW - 86400 * 1000) }] });
  const r2 = await fileDiskAlarmIssue({ usePercent: 92, threshold: 85, companyId: "c", credential: CRED, nowMs: NOW, config: ALARM_CFG, fetchImpl: nextDay.impl });
  assert.equal(r2.commented, true);
});

test("fileDiskAlarmIssue: unreadable comments => no comment (never spam on a flaky read)", async () => {
  const open = [{ id: "a1", title: "[host-disk-alarm] x", status: "todo", assigneeAgentId: "cto-agent" }];
  const f = fakeFetch({ open });
  const impl = async (url, init = {}) =>
    url.endsWith("/comments") && !init.method ? { ok: false, status: 500, json: async () => ({}) } : f.impl(url, init);
  const r = await fileDiskAlarmIssue({ usePercent: 91, threshold: 85, companyId: "c", credential: CRED, nowMs: NOW, config: ALARM_CFG, fetchImpl: impl });
  assert.equal(r.commented, false);
  assert.match(r.commentError, /skipped/);
});

test("addendum: /proc/*/maps paths count as live-process use", () => {
  const proc = mkdtempSync(path.join(os.tmpdir(), "jan-proc-"));
  mkdirSync(path.join(proc, "42"));
  symlinkSync("/", path.join(proc, "42", "cwd"));
  writeFileSync(path.join(proc, "42", "maps"), "7f00-7f01 r-xp 0 08:01 9 /tmp/scratchX/lib/addon.node\n7f02-7f03 rw-p 0 0 0 [heap]\n");
  const live = collectLiveProcessPaths(proc);
  assert.equal(live.ok, true);
  assert.ok(live.paths.has("/tmp/scratchX/lib/addon.node"));
});

test("addendum: strict age walk fails closed on unreadable subdir and uses newest-inside mtime", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "jan-age-"));
  const f = path.join(root, "a.txt");
  writeFileSync(f, "x");
  const old = new Date(Date.now() - 40 * 86400000);
  utimesSync(f, old, old);
  const r = strictNewestLeafMtime(root, leafOnlyLstat);
  assert.equal(r.ok, true);
  assert.ok(Math.abs(r.newestMtimeMs - old.getTime()) < 2000);
  if (process.getuid() !== 0) {
    const locked = path.join(root, "locked");
    mkdirSync(locked);
    chmodSync(locked, 0o000);
    try { assert.equal(strictNewestLeafMtime(root, leafOnlyLstat).ok, false); } finally { chmodSync(locked, 0o755); }
  }
});

test("addendum: claude-*/prime-* session dirs are protected names", () => {
  const cfg = { TMP_UNMATCHED_EXCLUDE_PATTERNS: [/^\./, /^claude-/, /^prime-/], TMP_SCRATCH_PATTERNS: [], TMP_OWNER_UID: 1000 };
  for (const n of ["claude-abc", "prime-xyz"]) assert.equal(tmpUnmatchedExclusionReason({ name: n, kind: "dir", uid: 1000 }, { ...cfg }), "protected-name");
});

test("age signal: copied tree with old leaf mtimes but fresh root ctime/dir mtimes is kept", () => {
  const dir = tmpdir("janitor-copied-");
  touch(path.join(dir, "copied-yesterday", "deep", "x"), { mtime: OLD }); // cp -a / tar x shape
  const r = strictNewestLeafMtime(path.join(dir, "copied-yesterday"));
  assert.equal(r.ok, true);
  assert.ok(Date.now() - r.newestMtimeMs < 60000, "real lstat must see the fresh ctime/dir mtime");
  // real lstat in the category => fresh => not a candidate
  const res = evaluateTmpUnmatched(Date.now(), unmatchedConfig(dir, { TMP_AGE_LSTAT: lstatSync }), {
    live: { ok: true, paths: new Set() },
  });
  assert.equal(res.candidates.length, 0);
  // the leaf-only view (old behaviour) would have called it old
  const leaf = strictNewestLeafMtime(path.join(dir, "copied-yesterday"), leafOnlyLstat);
  assert.ok(Date.now() - leaf.newestMtimeMs > 20 * 86400000);
});

test("collectDockerMountSources: mount sources are live; docker failure fails closed", () => {
  const exec = (bin, args) => {
    if (args[0] === "ps") return "abc\ndef\n";
    return JSON.stringify([{ Mounts: [{ Source: "/tmp/juk-data" }] }, { Mounts: [{ Source: "/srv/x" }, {}] }]);
  };
  const ok = collectDockerMountSources(exec);
  assert.equal(ok.ok, true);
  assert.deepEqual([...ok.paths].sort(), ["/srv/x", "/tmp/juk-data"]);
  assert.equal(collectDockerMountSources(() => "").paths.size, 0);
  assert.equal(collectDockerMountSources(() => "").ok, true);
  const bad = collectDockerMountSources(() => { throw new Error("ENOENT docker"); });
  assert.equal(bad.ok, false);
});

test("run(): docker-mounted entry is kept; docker scan failure keeps the whole category", async () => {
  const { config } = buildSandbox();
  touch(path.join(config.TMP_DIR, "mounted", "x"), { mtime: OLD });
  touch(path.join(config.TMP_DIR, "idle", "x"), { mtime: OLD });
  const cfg = { ...config, TMP_OWNER_UID: UID, TMP_SCRATCH_PATTERNS: [/^pla/], TMP_UNMATCHED_DELETE: true };
  const mounted = path.join(config.TMP_DIR, "mounted");
  const s1 = await run({
    apply: true,
    config: { ...cfg, DOCKER_MOUNTS: () => ({ ok: true, paths: new Set([path.join(mounted, "x")]) }) },
    loadRegistered: testRegistered(),
  });
  assert.ok(existsSync(mounted));
  assert.ok(!existsSync(path.join(config.TMP_DIR, "idle")));
  assert.ok(s1.categories.tmpUnmatched.excluded.some((e) => e.path === mounted && e.reason === "in-use-by-live-process"));
  const s2 = await run({
    apply: true,
    config: { ...cfg, DOCKER_MOUNTS: () => ({ ok: false, error: "down", paths: new Set() }) },
    loadRegistered: testRegistered(),
  });
  assert.equal(s2.categories.tmpUnmatched.eligible, 0);
  assert.ok(existsSync(mounted));
});

test("run(): re-check at delete time skips entries that became live; rm failures are not counted as freed", async () => {
  const { config } = buildSandbox();
  touch(path.join(config.TMP_DIR, "turns-live", "x"), { mtime: OLD });
  touch(path.join(config.TMP_DIR, "rm-fails", "x"), { mtime: OLD });
  touch(path.join(config.TMP_DIR, "ok", "x"), { mtime: OLD });
  let calls = 0;
  const turnsLive = path.join(config.TMP_DIR, "turns-live");
  const summary = await run({
    apply: true,
    config: {
      ...config,
      TMP_OWNER_UID: UID,
      TMP_SCRATCH_PATTERNS: [/^pla/],
      TMP_UNMATCHED_DELETE: true,
      // first scan: nothing live; second (pre-delete) scan: turns-live is a docker mount
      DOCKER_MOUNTS: () => ({ ok: true, paths: calls++ === 0 ? new Set() : new Set([turnsLive]) }),
      TMP_RM: (p, opts) => {
        if (p.endsWith("rm-fails")) throw Object.assign(new Error("perm"), { code: "EACCES" });
        return rmSync(p, opts);
      },
    },
    loadRegistered: testRegistered(),
  });
  const u = summary.categories.tmpUnmatched;
  const by = Object.fromEntries(u.candidates.map((c) => [path.basename(c.path), c]));
  assert.equal(by["turns-live"].result, "skipped-at-delete (in-use)");
  assert.equal(by["rm-fails"].result, "failed:EACCES");
  assert.equal(by.ok.result, "deleted");
  assert.equal(u.deletedCount, 1);
  assert.equal(u.reclaimedBytes, by.ok.sizeBytes);
  assert.ok(existsSync(turnsLive));
});

// ---------------------------------------------------------------------------
// Live-reference guard (2026-10-03: a cron/routine-driven tool that nobody
// had edited in 30 days was reaped as an "abandoned worktree")
// ---------------------------------------------------------------------------

function refSandbox({ crontab = "", units = {}, db = { routines: [], agents: [] }, keepList = null } = {}) {
  const home = tmpdir("janitor-refs-");
  const workDir = path.join(home, "work");
  mkdirSync(workDir, { recursive: true });
  const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
  // Every dir is an old, clean, pushed git worktree that is REGISTERED (stub
  // registry), so the only thing that can keep one is the guard under test.
  // (Plain old non-git dirs are never deletable: that is covered separately.)
  const remote = path.join(home, "remote.git");
  mkdirSync(remote, { recursive: true });
  git(["init", "--bare", "-q"], remote);
  const names = ["inbox-watchdog", "fork-drift", "routine-tool", "kept-tool", "listed-tool", "abandoned"];
  for (const name of names) {
    const dir = path.join(workDir, name);
    mkdirSync(dir, { recursive: true });
    git(["init", "-q", "-b", "main"], dir);
    git(["config", "user.email", "test@example.com"], dir);
    git(["config", "user.name", "Test"], dir);
    touch(path.join(dir, "sweep.sh"));
    git(["add", "."], dir);
    git(["commit", "-q", "-m", "c"], dir);
    git(["remote", "add", "origin", remote], dir);
    git(["push", "-q", "origin", `main:refs/heads/${name}`], dir);
    utimesSync(path.join(dir, "sweep.sh"), old, old);
  }
  const crontabFile = path.join(home, "crontab.txt");
  writeFileSync(crontabFile, crontab.replaceAll("$SANDBOX", home));
  const unitDir = path.join(home, ".config/systemd/user");
  mkdirSync(unitDir, { recursive: true });
  for (const [name, text] of Object.entries(units)) writeFileSync(path.join(unitDir, name), text);
  const keepFile = path.join(home, ".config/host-disk-janitor/keep.txt");
  if (keepList !== null) {
    mkdirSync(path.dirname(keepFile), { recursive: true });
    writeFileSync(keepFile, keepList.replaceAll("$SANDBOX", home));
  }
  const config = {
    ...CONFIG,
    BACKUPS_DIR: path.join(home, "none-backups"),
    RUN_LOGS_DIR: path.join(home, "none-runlogs"),
    WORKTREE_SCAN_DIRS: [workDir],
    WORKTREE_HOME_GLOB_ROOT: home,
    WORKTREE_OBJECT_STORE_DIR: path.join(home, "no-store"),
    SELF_SCRIPT_PATH: path.join(home, "elsewhere/janitor.mjs"),
    TMP_DIR: path.join(home, "none-tmp"),
    TMP_UNMATCHED_DELETE: false,
    DISK_ALARM_PATH: home,
    DISK_ALARM_THRESHOLD_PERCENT: 101,
    CRONTAB_FILE_OVERRIDE: crontabFile,
    SYSTEMD_USER_DIR: unitDir,
    DB_REFS_JSON_OVERRIDE: JSON.stringify(db).replaceAll("$SANDBOX", home),
    KEEP_LIST_FILE: keepFile,
  };
  const loadReferences = ({ config: c }) => loadReferencedPaths({ config: c, home });
  const guards = { loadRegistryFn: testRegistry(names.map((n) => path.join(workDir, n))) };
  return { home, workDir, config, loadReferences, guards };
}

async function refRun(sb, apply = true) {
  return runRaw({ ...hermeticRun({ apply, config: sb.config }), loadRegistered: testRegistered(), loadReferences: sb.loadReferences, ...GUARD_STUBS(), ...(sb.guards || {}) });
}

test("extractPathsFromText expands ~ / $HOME / %h and ignores URL fragments", () => {
  const home = "/h";
  assert.deepEqual(
    extractPathsFromText("0 * * * * bash /h/work/a/sweep.sh --apply >> ~/logs/x.log 2>&1", home).sort(),
    ["/h/logs/x.log", "/h/work/a/sweep.sh"],
  );
  assert.deepEqual(extractPathsFromText("run $HOME/work/b/x and ${HOME}/work/c", home).sort(), ["/h/work/b/x", "/h/work/c"]);
  assert.deepEqual(extractPathsFromText("see http://127.0.0.1:3100/api/issues", home), []);
  assert.deepEqual(extractPathsFromUnit("[Service]\nExecStart=/usr/bin/bash %h/work/fork-drift/run.sh\nDescription=/nope\n", home).sort(), [
    "/h/work/fork-drift/run.sh",
    "/usr/bin/bash",
  ]);
  assert.deepEqual(parseKeepList("# c\n\n~/work/x\nrelative/ignored\n/abs/y # tail\n", home), ["/h/work/x", "/abs/y"]);
});

test("findReferenceOverlap ignores references at/above a scan root (agent cwd = $HOME)", () => {
  const refs = [{ path: "/h", source: "agent a" }, { path: "/h/work", source: "crontab" }];
  assert.equal(findReferenceOverlap("/h/work/x", refs, ["/h/work", "/h"]), null);
  assert.equal(findReferenceOverlap("/h/work/x", [{ path: "/h/work/x/a/b", source: "s" }], ["/h/work"]).source, "s");
  assert.equal(findReferenceOverlap("/h/work/x/sub", [{ path: "/h/work/x", source: "s" }], ["/h/work"]).source, "s");
});

test("(i) old registered worktree referenced by a crontab line is kept", async () => {
  const sb = refSandbox({ crontab: "# bash $SANDBOX/work/abandoned/sweep.sh (comment: ignored)\n*/5 * * * * bash $SANDBOX/work/inbox-watchdog/sweep.sh --apply\n" });
  const s = await refRun(sb);
  const wt = s.categories.worktrees;
  assert.ok(existsSync(path.join(sb.workDir, "inbox-watchdog")));
  assert.deepEqual(wt.excludedReferenced.map((e) => [path.basename(e.path), e.source]), [["inbox-watchdog", "crontab"]]);
  assert.ok(!existsSync(path.join(sb.workDir, "abandoned")), "commented-out cron line must not protect");
  rmSync(sb.home, { recursive: true, force: true });
});

test("(ii) old registered worktree referenced by a systemd user unit with %h is kept", async () => {
  const sb = refSandbox({
    units: {
      "paperclip-fork-drift.service": "[Service]\nType=oneshot\nWorkingDirectory=%h/work/fork-drift\nExecStart=/usr/bin/env bash %h/work/fork-drift/check.sh\n",
      "paperclip-fork-drift.timer": "[Timer]\nOnCalendar=daily\n",
    },
  });
  const s = await refRun(sb);
  assert.ok(existsSync(path.join(sb.workDir, "fork-drift")));
  const e = s.categories.worktrees.excludedReferenced.find((x) => path.basename(x.path) === "fork-drift");
  assert.equal(e.source, "systemd paperclip-fork-drift.service");
  rmSync(sb.home, { recursive: true, force: true });
});

test("(iii) exact 2026-10-03 case: inbox-watchdog/sweep.sh referenced only in a routine description is kept; agent adapter_config too", async () => {
  const sb = refSandbox({
    db: {
      routines: [{ id: "r1", title: "ScanBot", description: "CHECK7: run `bash $SANDBOX/work/inbox-watchdog/sweep.sh --apply` every tick" }],
      agents: [{ name: "bot", adapter_config: { cwd: "$SANDBOX", env: { TOOL: "$SANDBOX/work/routine-tool/bin" } } }],
    },
  });
  const s = await refRun(sb);
  assert.ok(existsSync(path.join(sb.workDir, "inbox-watchdog")));
  assert.ok(existsSync(path.join(sb.workDir, "routine-tool")));
  const bySource = Object.fromEntries(s.categories.worktrees.excludedReferenced.map((e) => [path.basename(e.path), e.source]));
  assert.equal(bySource["inbox-watchdog"], "routine r1");
  assert.equal(bySource["routine-tool"], "agent bot");
  assert.ok(!existsSync(path.join(sb.workDir, "abandoned")), "agent cwd = $HOME must not shield everything");
  rmSync(sb.home, { recursive: true, force: true });
});

test("(iv) .janitor-keep marker and keep.txt entries are kept", async () => {
  const sb = refSandbox({ keepList: "# operator keep-list\n$SANDBOX/work/listed-tool\n" });
  const marker = path.join(sb.workDir, "kept-tool", ".janitor-keep");
  writeFileSync(marker, "");
  utimesSync(marker, new Date(Date.now() - 400 * 86400000), new Date(Date.now() - 400 * 86400000)); // marker age is irrelevant
  const s = await refRun(sb);
  assert.ok(existsSync(path.join(sb.workDir, "kept-tool")));
  assert.ok(existsSync(path.join(sb.workDir, "listed-tool")));
  assert.deepEqual(s.categories.worktrees.excludedKeepMarker.map((p) => path.basename(p)), ["kept-tool"]);
  assert.match(s.categories.worktrees.excludedReferenced.find((e) => path.basename(e.path) === "listed-tool").source, /^keep-list /);
  rmSync(sb.home, { recursive: true, force: true });
});

test("(v) old unreferenced dir is still deleted, idempotently", async () => {
  const sb = refSandbox({ crontab: "0 2 * * * bash $SANDBOX/work/inbox-watchdog/sweep.sh\n" });
  const s = await refRun(sb);
  assert.ok(!existsSync(path.join(sb.workDir, "abandoned")));
  assert.ok(s.categories.worktrees.eligiblePaths.some((p) => path.basename(p) === "abandoned"));
  const again = await refRun(sb);
  assert.equal(again.categories.worktrees.eligible, 0);
  assert.ok(existsSync(path.join(sb.workDir, "inbox-watchdog")));
  rmSync(sb.home, { recursive: true, force: true });
});

test("(vi) any reference source read failure => worktree category deletes nothing", async () => {
  for (const breakIt of [
    (sb) => { sb.config.CRONTAB_FILE_OVERRIDE = path.join(sb.home, "missing-crontab"); },
    (sb) => { sb.config.DB_REFS_JSON_OVERRIDE = JSON.stringify({ fail: "injected DB outage" }); },
  ]) {
    const sb = refSandbox();
    breakIt(sb);
    const s = await refRun(sb);
    assert.equal(s.referencedPaths.status, "unavailable");
    assert.equal(s.categories.worktrees.eligible, 0);
    assert.ok(s.categories.worktrees.referenceGuardFailureExcludedPaths.length >= 6);
    for (const name of ["abandoned", "inbox-watchdog", "fork-drift"]) assert.ok(existsSync(path.join(sb.workDir, name)));
    rmSync(sb.home, { recursive: true, force: true });
  }
});

test("shouldPrunePkgCaches: disk threshold, size threshold, neither", () => {
  const cfg = { PKG_CACHE_DISK_PCT: 80, PKG_CACHE_MAX_BYTES: 10 * 1024 ** 3 };
  assert.equal(shouldPrunePkgCaches({ usePercent: 80, totalCacheBytes: 0 }, cfg).prune, true);
  assert.equal(shouldPrunePkgCaches({ usePercent: 79, totalCacheBytes: 10 * 1024 ** 3 }, cfg).prune, false);
  assert.equal(shouldPrunePkgCaches({ usePercent: 10, totalCacheBytes: 10 * 1024 ** 3 + 1 }, cfg).sizeHit, true);
  assert.equal(shouldPrunePkgCaches({ usePercent: null, totalCacheBytes: 1 }, cfg).prune, false);
});

test("isPkgManagerBusy: same-uid npm/pnpm/npx only", () => {
  assert.equal(isPkgManagerBusy([{ uid: 1, comm: "bash", args: ["bash"] }], 1), false);
  assert.equal(isPkgManagerBusy([{ uid: 1, comm: "npm", args: ["npm", "ci"] }], 1), true);
  assert.equal(isPkgManagerBusy([{ uid: 1, comm: "node", args: ["node", "/usr/lib/node_modules/npm/bin/npm-cli.js", "i"] }], 1), true);
  assert.equal(isPkgManagerBusy([{ uid: 1, comm: "node", args: ["node", "/usr/bin/pnpm", "store"] }], 1), true);
  assert.equal(isPkgManagerBusy([{ uid: 2, comm: "npm", args: ["npm"] }], 1), false);
});

// ---- Deployed-lineage features (PLA-14639: backfilled so the repo owns their tests) ----

function onlyBackupsFixture(n) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "janitor-only-"));
  for (let i = 0; i < n; i++) {
    const d = new Date(Date.UTC(2026, 0, 1, 0, 0, 0) + i * 3600e3);
    const stamp = d.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
    writeFileSync(path.join(dir, `paperclip-${stamp}.sql.gz`), gzipSync(Buffer.from("x".repeat(100))));
  }
  writeFileSync(path.join(dir, "notes.txt"), "keep me");
  return dir;
}

test("--only=backups runs only the backup rule, keeps newest 32 + unrecognized", async () => {
  const dir = onlyBackupsFixture(40);
  const names = readdirSync(dir).filter((n) => n.endsWith(".sql.gz"));
  let loads = 0;
  const config = { ...CONFIG, BACKUPS_DIR: dir, DISK_ALARM_PATH: dir };
  const s = await run({ apply: true, only: "backups", config, loadRegistered: async () => { loads++; return { status: "ok", paths: [] }; }, loadReferences: async () => { loads++; return { status: "ok", refs: [], errors: [] }; } });
  assert.deepEqual(Object.keys(s.categories), ["backups"]);
  assert.equal(loads, 0);
  // Retention logic unchanged: same keep set as the pure classifier (24h/7d/4w tiers, <= 32).
  const expected = classifyBackups(names.map((name) => ({ name, sizeBytes: 1, verified: true })), config);
  assert.equal(s.categories.backups.keptFiles, expected.keep.length);
  assert.equal(s.categories.backups.prunedFiles, 40 - expected.keep.length);
  const left = readdirSync(dir).sort();
  assert.equal(left.length, expected.keep.length + 1);
  assert.ok(left.length <= 33);
  assert.ok(left.includes("notes.txt"));
  assert.ok(left.includes("paperclip-20260102-150000.sql.gz"), "newest kept");
  assert.equal(typeof s.df.deltaBytes, "number");
  rmSync(dir, { recursive: true });
});

test("--only rejects unknown modes", async () => {
  await assert.rejects(run({ only: "tmp" }), /unsupported/);
});

test("releasableBytes counts an inode only when all its links are deleted", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "janitor-links-"));
  const a = path.join(dir, "a"), b = path.join(dir, "b"), c = path.join(dir, "c");
  writeFileSync(a, Buffer.alloc(1000)); linkSync(a, b); writeFileSync(c, Buffer.alloc(500));
  assert.equal(releasableBytes(inodeRecords([a, c])), 500);
  assert.equal(releasableBytes(inodeRecords([a, b, c])), 1500);
  assert.equal(releasableBytes(inodeRecords([path.join(dir, "missing")])), 0);
  rmSync(dir, { recursive: true });
});

test("formatDfDelta reports real freed space from statvfs", () => {
  assert.match(formatDfDelta(1024 ** 3, 3 * 1024 ** 3), /^df delta: free 1\.00GB -> 3\.00GB \(\+2\.00GB real\)/);
  assert.match(formatDfDelta(null, 1), /unavailable/);
});

function oldDir(p, bytes = 10) {
  mkdirSync(p, { recursive: true });
  const f = path.join(p, "f"); writeFileSync(f, Buffer.alloc(bytes));
  const old = new Date(Date.now() - 40 * 86400000); utimesSync(f, old, old); utimesSync(p, old, old);
}

test("agent checkouts: pla* dir without .git is kept (not-git), never deleted", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "janitor-ac-"));
  const evid = path.join(root, "pla4453-evidence"); oldDir(evid);
  const gear = path.join(root, "gear"); oldDir(path.join(gear, "test-builds", "x"));
  const cfg = { ...CONFIG, AGENT_CHECKOUT_ROOTS: [root], GEAR_CAMERA_DIR: gear };
  const summary = { categories: {} };
  runAgentCheckouts(summary, { apply: true, nowMs: Date.now(), config: cfg, registeredPaths: [], guardsActive: true, referencedPaths: [] });
  const c = summary.categories.agentCheckouts;
  assert.ok(existsSync(evid));
  assert.equal(c.eligible, 0);
  assert.ok(c.review.some((r) => r.path === evid && r.state === "not-git"));
  rmSync(root, { recursive: true });
});

test("gear-camera cleanup honors guardsActive, keep-marker and byte cap", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "janitor-gc-"));
  const gear = path.join(root, "gear");
  oldDir(path.join(gear, "test-builds", "big"), 100);
  const cfg = { ...CONFIG, AGENT_CHECKOUT_ROOTS: [root], GEAR_CAMERA_DIR: gear, AGENT_CHECKOUT_MAX_DELETE_BYTES: 10 };
  const mk = () => ({ categories: {} });
  let s = mk();
  runAgentCheckouts(s, { apply: true, nowMs: Date.now(), config: cfg, registeredPaths: [], guardsActive: false, referencedPaths: [] });
  assert.equal(s.categories.gearCamera.eligible, 0, "guards inactive");
  s = mk();
  runAgentCheckouts(s, { apply: true, nowMs: Date.now(), config: cfg, registeredPaths: [], guardsActive: true, referencedPaths: [] });
  assert.equal(s.categories.gearCamera.eligible, 0, "over cap");
  assert.ok(existsSync(path.join(gear, "test-builds", "big")));
  rmSync(root, { recursive: true });
});

test("classifyAgentCheckout keeps full clones with extra local branch or stash", async () => {
  const { execFileSync } = await import("node:child_process");
  const g = (cwd, ...a) => execFileSync("git", ["-c", "user.email=a@b", "-c", "user.name=t", ...a], { cwd, stdio: "ignore" });
  const root = mkdtempSync(path.join(os.tmpdir(), "janitor-cls-"));
  const origin = path.join(root, "o.git");
  g(root, "init", "-q", "--bare", origin);
  const mk = (n) => { const d = path.join(root, n); g(root, "clone", "-q", origin, d); return d; };
  const seed = mk("seed");
  writeFileSync(path.join(seed, "f"), "1");
  g(seed, "add", "."); g(seed, "commit", "-qm", "c1"); g(seed, "push", "-q", "origin", "HEAD:refs/heads/main");
  const c = mk("c"); g(c, "checkout", "-q", "main");
  assert.equal(classifyAgentCheckout(c).state, "safe");
  g(c, "checkout", "-qb", "side"); writeFileSync(path.join(c, "g"), "2"); g(c, "add", "."); g(c, "commit", "-qm", "c2"); g(c, "checkout", "-q", "main");
  assert.equal(classifyAgentCheckout(c).state, "unpushed");
  const d = mk("d"); g(d, "checkout", "-q", "main"); writeFileSync(path.join(d, "f"), "x"); g(d, "stash");
  assert.equal(classifyAgentCheckout(d).state, "unpushed");
  rmSync(root, { recursive: true, force: true });
});

test("readApiCredential: scoped key file, fail-closed, no auth.json fallback (PLA-11601)", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "janitor-key-"));
  const good = path.join(dir, "janitor.key");
  writeFileSync(good, "tok-abc123\n");
  assert.equal(readApiCredential({ ...CONFIG, PAPERCLIP_KEY_FILE_PATH: good }).token, "tok-abc123");
  assert.equal(readApiCredential({ ...CONFIG, PAPERCLIP_KEY_FILE_PATH: path.join(dir, "missing.key") }), null);
  const empty = path.join(dir, "empty.key"); writeFileSync(empty, "\n");
  assert.equal(readApiCredential({ ...CONFIG, PAPERCLIP_KEY_FILE_PATH: empty }), null);
  const json = path.join(dir, "j.key"); writeFileSync(json, '{"credentials":{}}');
  assert.equal(readApiCredential({ ...CONFIG, PAPERCLIP_KEY_FILE_PATH: json }), null);
  assert.equal(CONFIG.PAPERCLIP_KEY_FILE_PATH.endsWith("keys/janitor.key"), true);
  assert.equal(JSON.stringify(CONFIG).includes("auth.json"), false);
  rmSync(dir, { recursive: true });
});


// ---------------------------------------------------------------------------
// PLA-14947: closed-issue dirs in <work>/wt + <work>/pa-ci/jobs age rule
// Sandbox = real `git init` repos + a bare remote in a tmpdir. Nothing here
// touches the real host: every root is derived from the sandbox work dir.
// ---------------------------------------------------------------------------

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com" };
function g(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV, stdio: ["ignore", "pipe", "pipe"] });
}
/** Sets every file mtime (skipping .git) to `days` ago; also the top dir. */
function ageTree(dir, days) {
  const t = new Date(Date.now() - days * 86400000);
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.name === ".git") continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (!e.isSymbolicLink()) utimesSync(p, t, t);
    }
  };
  walk(dir);
  utimesSync(dir, t, t);
}

const wrun = (opts = {}) => run({ loadRegistered: testRegistered(), loadRegistryFn: loadWorktreeRegistry, ...opts });

function wtSandbox() {
  const home = tmpdir("janitor-wtc-");
  const remote = path.join(home, "remote.git");
  mkdirSync(remote);
  g(["init", "--bare", "-q", "-b", "main"], remote);
  const seed = path.join(home, "seed");
  g(["clone", "-q", remote, seed], home);
  writeFileSync(path.join(seed, "f.txt"), "x");
  g(["add", "."], seed);
  g(["commit", "-q", "-m", "c"], seed);
  g(["push", "-q", "origin", "HEAD:main"], seed);
  const workDir = path.join(home, "work");
  const wt = path.join(workDir, "wt");
  const jobs = path.join(workDir, "pa-ci", "jobs");
  const ciRepo = path.join(workDir, "pa-ci", "repo");
  mkdirSync(wt, { recursive: true });
  mkdirSync(jobs, { recursive: true });
  mkdirSync(ciRepo, { recursive: true });
  const statusFile = path.join(home, "status.json");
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
    ...NO_AGENT_ROOTS,
    // Hermetic: a sandbox --apply run must never reach real host state.
    BACKUPS_DIR: path.join(home, "backups-unused"),
    RUN_LOGS_DIR: path.join(home, "run-logs-unused"),
    TMP_DIR: path.join(home, "tmp-unused"),
    TMP_SCRATCH_PATTERNS: [],
    TMP_UNMATCHED_DELETE: false,
    TMP_AGE_LSTAT: leafOnlyLstat,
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
  };
  const statuses = {};
  const sb = {
    home, remote, seed, workDir, wt, jobs, ciRepo, config, statuses,
    // PLA-15140: a plain string status gets a close date 30 days ago (the 7-day rule needs one); an object is stored as given.
    setStatus: (obj) => {
      for (const [k, v] of Object.entries(obj)) statuses[k] = typeof v === "string" ? { status: v, closedAt: new Date(Date.now() - 30 * 86400000).toISOString() } : v;
      writeFileSync(statusFile, JSON.stringify(statuses));
    },
    /** A clean, pushed, `ageDays`-old LINKED worktree of the object store at wt/<name> (PLA-15140: the rule needs a registered worktree). */
    clone(name, ageDays = 10) {
      const d = path.join(wt, name);
      g(["worktree", "add", "-q", "--detach", d, "origin/main"], seed);
      ageTree(d, ageDays);
      return d;
    },
    /** A clean, pushed STANDALONE clone (its .git is a directory; not a registered worktree). */
    standalone(name, ageDays = 10) {
      const d = path.join(wt, name);
      g(["clone", "-q", remote, d], home);
      ageTree(d, ageDays);
      return d;
    },
    wtRun: (over = {}) => wrun({ only: "wt-closed", config, ...over }),
    byName: (summary) => Object.fromEntries(summary.categories.wtClosed.candidates.map((c) => [c.name, c])),
  };
  sb.setStatus({});
  return sb;
}
const done = (...keys) => Object.fromEntries(keys.map((k) => [k, "done"]));

test("wt-closed: key parsing maps a dir name to ONE issue key", () => {
  assert.equal(issueKeyOfDirName("PLA-12759-base"), "PLA-12759");
  assert.equal(issueKeyOfDirName("PLA-12726b"), null); // PLA-15149 (v4): strict ^PLA-\d+(-suffix)?$ (was "PLA-12726")
  assert.equal(issueKeyOfDirName("ab-13979-pr"), null);
  assert.equal(issueKeyOfDirName("x-PLA-1"), null);
  assert.deepEqual([...parseOnly("wt-closed,pa-ci-jobs")], ["wt-closed", "pa-ci-jobs"]);
  assert.equal(parseOnly(null), null);
  assert.throws(() => parseOnly("wt-closed,nope"), /unsupported/);
});

test("wt-closed AC1: modified tracked file -> KEEP dirty", async () => {
  const sb = wtSandbox();
  const d = sb.clone("PLA-1-dirty");
  const f = path.join(d, "f.txt");
  writeFileSync(f, "changed");
  ageTree(d, 10);
  sb.setStatus(done("PLA-1"));
  const s = await sb.wtRun({ apply: true });
  const c = sb.byName(s)["PLA-1-dirty"];
  assert.equal(c.action, "KEEP");
  assert.equal(c.reason, "dirty");
  assert.ok(existsSync(d));
  rmSync(sb.home, { recursive: true, force: true });
});

test("wt-closed AC2: untracked-only file -> KEEP dirty", async () => {
  const sb = wtSandbox();
  const d = sb.clone("PLA-2-untracked");
  writeFileSync(path.join(d, "new-file.txt"), "u");
  ageTree(d, 10);
  sb.setStatus(done("PLA-2"));
  const s = await sb.wtRun({ apply: true });
  const c = sb.byName(s)["PLA-2-untracked"];
  assert.deepEqual([c.action, c.reason], ["KEEP", "dirty"]);
  assert.ok(existsSync(path.join(d, "new-file.txt")));
  rmSync(sb.home, { recursive: true, force: true });
});

test("wt-closed AC3: HEAD not on any remote branch -> KEEP unpushed", async () => {
  const sb = wtSandbox();
  const d = sb.clone("PLA-3-unpushed");
  writeFileSync(path.join(d, "local.txt"), "l");
  g(["add", "."], d);
  g(["commit", "-q", "-m", "local only"], d);
  ageTree(d, 10);
  sb.setStatus(done("PLA-3"));
  const s = await sb.wtRun({ apply: true });
  const c = sb.byName(s)["PLA-3-unpushed"];
  assert.deepEqual([c.action, c.reason], ["KEEP", "unpushed"]);
  assert.ok(existsSync(d));
  rmSync(sb.home, { recursive: true, force: true });
});

test("wt-closed AC4 (PLA-14957, PLA-15140): a standalone clone (own stash) is never deleted: not a registered worktree", async () => {
  const sb = wtSandbox();
  const d = sb.standalone("PLA-4-stash");
  writeFileSync(path.join(d, "f.txt"), "to stash");
  g(["stash", "push", "-q"], d);
  ageTree(d, 10);
  sb.setStatus(done("PLA-4"));
  const s = await sb.wtRun({ apply: true });
  assert.deepEqual([sb.byName(s)["PLA-4-stash"].action, sb.byName(s)["PLA-4-stash"].reason], ["KEEP", "not-a-registered-worktree"]);
  assert.ok(existsSync(d));
  assert.match(g(["stash", "list"], d), /stash@\{0\}/, "own stash untouched");
  rmSync(sb.home, { recursive: true, force: true });
});

test("wt-closed AC4b (PLA-14957): a linked worktree ignores the shared repo stash -> DELETE, stash entry survives", async () => {
  const sb = wtSandbox();
  writeFileSync(path.join(sb.seed, "f.txt"), "seed edit");
  g(["stash", "push", "-q"], sb.seed);
  const stashBefore = g(["stash", "list"], sb.seed);
  assert.match(stashBefore, /stash@\{0\}/, "sanity: shared repo holds a stash");
  const linked = path.join(sb.wt, "PLA-5-linked");
  g(["worktree", "add", "-q", "--detach", linked, "origin/main"], sb.seed);
  ageTree(linked, 10);
  assert.ok(lstatSync(path.join(linked, ".git")).isFile(), "sanity: linked worktree has a .git FILE");
  sb.setStatus(done("PLA-5"));
  const dry = await sb.wtRun();
  assert.deepEqual([sb.byName(dry)["PLA-5-linked"].action, sb.byName(dry)["PLA-5-linked"].reason], ["DELETE", `closed-issue(done ${new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10)})+clean+pushed+registered-worktree`]);
  assert.ok(existsSync(linked), "dry-run deletes nothing");
  const s = await sb.wtRun({ apply: true });
  assert.equal(sb.byName(s)["PLA-5-linked"].result, "deleted");
  assert.ok(!existsSync(linked));
  assert.equal(g(["stash", "list"], sb.seed), stashBefore, "shared stash list unchanged after --apply");
  rmSync(sb.home, { recursive: true, force: true });
});

test("wt-closed AC4c (PLA-14957): linked worktree dirty / unpushed with a shared stash is still KEPT", async () => {
  const sb = wtSandbox();
  writeFileSync(path.join(sb.seed, "f.txt"), "seed edit");
  g(["stash", "push", "-q"], sb.seed);
  const dirty = path.join(sb.wt, "PLA-6-dirty");
  g(["worktree", "add", "-q", "--detach", dirty, "origin/main"], sb.seed);
  writeFileSync(path.join(dirty, "new.txt"), "u");
  ageTree(dirty, 10);
  const unpushed = path.join(sb.wt, "PLA-7-unpushed");
  g(["worktree", "add", "-q", "--detach", unpushed, "origin/main"], sb.seed);
  writeFileSync(path.join(unpushed, "local.txt"), "l");
  g(["add", "."], unpushed);
  g(["commit", "-q", "-m", "local only"], unpushed);
  ageTree(unpushed, 10);
  sb.setStatus(done("PLA-6", "PLA-7"));
  const s = await sb.wtRun({ apply: true });
  assert.deepEqual([sb.byName(s)["PLA-6-dirty"].action, sb.byName(s)["PLA-6-dirty"].reason], ["KEEP", "dirty"]);
  assert.deepEqual([sb.byName(s)["PLA-7-unpushed"].action, sb.byName(s)["PLA-7-unpushed"].reason], ["KEEP", "unpushed"]);
  assert.ok(existsSync(dirty) && existsSync(unpushed));
  rmSync(sb.home, { recursive: true, force: true });
});

test("wt-closed AC5: any open status keeps the dir (open-issue(status=...))", async () => {
  const sb = wtSandbox();
  const open = { "PLA-10": "in_progress", "PLA-11": "todo", "PLA-12": "in_review", "PLA-13": "blocked", "PLA-14": "backlog" };
  for (const k of Object.keys(open)) sb.clone(`${k}-x`);
  sb.setStatus(open);
  const s = await sb.wtRun({ apply: true });
  for (const [k, st] of Object.entries(open)) {
    const c = sb.byName(s)[`${k}-x`];
    assert.deepEqual([c.action, c.reason, c.issueStatus], ["KEEP", `open-issue(status=${st})`, st]);
    assert.ok(existsSync(path.join(sb.wt, `${k}-x`)));
  }
  rmSync(sb.home, { recursive: true, force: true });
});

test("wt-closed AC6: issue missing from the status map -> KEEP status-unknown", async () => {
  const sb = wtSandbox();
  sb.clone("PLA-20-unknown");
  sb.setStatus(done("PLA-999"));
  const s = await sb.wtRun({ apply: true });
  assert.deepEqual([sb.byName(s)["PLA-20-unknown"].action, sb.byName(s)["PLA-20-unknown"].reason], ["KEEP", "status-unknown"]);
  assert.ok(existsSync(path.join(sb.wt, "PLA-20-unknown")));
  rmSync(sb.home, { recursive: true, force: true });
});

test("wt-closed AC7: young dir (< 3 d) -> KEEP young(<3d); WT_CLOSED_MIN_AGE_DAYS is honoured", async () => {
  const sb = wtSandbox();
  sb.clone("PLA-30-young", 1);
  sb.clone("PLA-31-old", 4);
  sb.setStatus(done("PLA-30", "PLA-31"));
  const s = await sb.wtRun({ apply: true });
  assert.deepEqual([sb.byName(s)["PLA-30-young"].action, sb.byName(s)["PLA-30-young"].reason], ["KEEP", "young(<3d)"]);
  assert.equal(sb.byName(s)["PLA-31-old"].action, "DELETE");
  assert.ok(!existsSync(path.join(sb.wt, "PLA-31-old")));
  const s2 = await sb.wtRun({ config: { ...sb.config, WT_CLOSED_MIN_AGE_DAYS: 0.5 } });
  assert.equal(sb.byName(s2)["PLA-30-young"].action, "DELETE", "1 day old is older than a 0.5 d threshold");
  rmSync(sb.home, { recursive: true, force: true });
});

test("wt-closed AC8: clean + pushed + closed + old -> dry-run keeps it, --apply deletes it, second apply is a no-op", async () => {
  const sb = wtSandbox();
  const d = sb.clone("PLA-40-base");
  const cancelled = sb.clone("PLA-41-x");
  sb.setStatus({ "PLA-40": "done", "PLA-41": "cancelled" });
  const dry = await sb.wtRun();
  assert.equal(dry.mode, "dry-run");
  assert.equal(sb.byName(dry)["PLA-40-base"].action, "DELETE");
  assert.match(sb.byName(dry)["PLA-40-base"].reason, /^closed-issue\(done \d{4}-\d\d-\d\d\)\+clean\+pushed\+registered-worktree$/);
  assert.ok(existsSync(d) && existsSync(cancelled), "dry-run deletes nothing");
  assert.ok(dry.categories.wtClosed.totals.wouldFreeBytes > 0);
  const applied = await sb.wtRun({ apply: true });
  assert.ok(!existsSync(d) && !existsSync(cancelled));
  assert.equal(sb.byName(applied)["PLA-40-base"].result, "deleted");
  assert.equal(applied.categories.wtClosed.totals.deleted, 2);
  const again = await sb.wtRun({ apply: true });
  assert.equal(again.categories.wtClosed.totals.scanned, 0);
  rmSync(sb.home, { recursive: true, force: true });
});

test("wt-closed AC8b: a deleted linked worktree is pruned from the object store registry", async () => {
  const sb = wtSandbox();
  const linked = path.join(sb.wt, "PLA-42-linked");
  g(["worktree", "add", "-q", "--detach", linked, "origin/main"], sb.seed);
  ageTree(linked, 10);
  sb.setStatus(done("PLA-42"));
  assert.match(g(["worktree", "list"], sb.seed), /PLA-42-linked/);
  const s = await sb.wtRun({ apply: true });
  assert.ok(!existsSync(linked));
  assert.ok(s.categories.wtClosed.registrationPrune !== null, "prune ran after the removal");
  assert.doesNotMatch(g(["worktree", "list"], sb.seed), /PLA-42-linked/);
  rmSync(sb.home, { recursive: true, force: true });
});

test("wt-closed AC9: no-issue-key names and non-directory entries are KEEP and untouched", async () => {
  const sb = wtSandbox();
  const nokey = sb.clone("ab-13979-pr");
  for (const f of ["PLA-50.sh", "PLA-50.json", "PLA-50.log"]) writeFileSync(path.join(sb.wt, f), "x");
  sb.setStatus(done("PLA-50"));
  const s = await sb.wtRun({ apply: true });
  const by = sb.byName(s);
  assert.deepEqual([by["ab-13979-pr"].action, by["ab-13979-pr"].reason], ["KEEP", "no-issue-key"]);
  for (const f of ["PLA-50.sh", "PLA-50.json", "PLA-50.log"]) {
    assert.deepEqual([by[f].action, by[f].reason], ["KEEP", "not-a-directory"]);
    assert.ok(existsSync(path.join(sb.wt, f)));
  }
  assert.ok(existsSync(nokey));
  rmSync(sb.home, { recursive: true, force: true });
});

test("wt-closed AC10: pa-ci/jobs removes the 8-day job, keeps 2-day and running jobs, never touches pa-ci/repo", async () => {
  const sb = wtSandbox();
  const mk = (name, days, files = { "run.log": "x" }) => {
    const d = path.join(sb.jobs, name);
    mkdirSync(d);
    for (const [f, c] of Object.entries(files)) writeFileSync(path.join(d, f), c);
    ageTree(d, days);
    return d;
  };
  const old8 = mk("job-old8", 8, { DONE: "0", "run.log": "log" });
  const new2 = mk("job-new2", 2);
  const fresh = mk("job-fresh", 0.01); // < 1 h: looks running
  const pidJob = mk("job-pid", 30, { "job.pid": String(process.pid) }); // old, pid alive
  const stJob = mk("job-status", 30, { status: "running\n" });
  const deadPid = mk("job-deadpid", 30, { pid: "999999999" });
  writeFileSync(path.join(sb.ciRepo, "keep.txt"), "repo");
  ageTree(sb.ciRepo, 400);
  writeFileSync(path.join(sb.jobs, "loose.log"), "x");
  const dry = await wrun({ only: "pa-ci-jobs", config: sb.config });
  assert.ok(existsSync(old8), "dry-run deletes nothing");
  const by = Object.fromEntries(dry.categories.paCiJobs.candidates.map((c) => [c.name, c]));
  assert.deepEqual([by["job-old8"].action, by["job-old8"].reason], ["DELETE", "age>7d"]);
  assert.deepEqual([by["job-new2"].action, by["job-new2"].reason], ["KEEP", "young(<7d)"]);
  assert.match(by["job-fresh"].reason, /^running\(recent-activity\)/);
  assert.match(by["job-pid"].reason, /^running\(pid-alive/);
  assert.equal(by["job-status"].reason, "running(status-file)");
  assert.equal(by["job-deadpid"].action, "DELETE", "a dead pid does not keep an old job");
  assert.deepEqual([by["loose.log"].action, by["loose.log"].reason], ["KEEP", "not-a-directory"]);
  await wrun({ only: "pa-ci-jobs", apply: true, config: sb.config });
  assert.ok(!existsSync(old8) && !existsSync(deadPid));
  for (const d of [new2, fresh, pidJob, stJob]) assert.ok(existsSync(d), d);
  assert.equal(readFileSync(path.join(sb.ciRepo, "keep.txt"), "utf8"), "repo", "pa-ci/repo untouched even though 400 days old");
  assert.ok(existsSync(path.join(sb.jobs, "loose.log")));
  // CLI-style override: 1 day keeps nothing older than 1 day
  const tight = await wrun({ only: "pa-ci-jobs", config: { ...sb.config, PA_CI_JOBS_MAX_AGE_DAYS: 1 } });
  assert.equal(tight.categories.paCiJobs.candidates.find((c) => c.name === "job-new2").action, "DELETE");
  rmSync(sb.home, { recursive: true, force: true });
});

test("wt-closed AC11: a symlink in wt pointing outside is not followed; the target is untouched", async () => {
  const sb = wtSandbox();
  const outside = path.join(sb.home, "outside-target");
  mkdirSync(outside);
  writeFileSync(path.join(outside, "precious.txt"), "keep");
  ageTree(outside, 100);
  symlinkSync(outside, path.join(sb.wt, "PLA-60-link"));
  // a deletable dir that CONTAINS a symlink to the outside: removing it must not follow the link
  const d = sb.clone("PLA-61-has-link");
  symlinkSync(outside, path.join(d, "node_modules")); // PLA-15147 (v3.1): named like an allowed ignored dir; any other ignored name keeps the dir
  lutimesSync(path.join(d, "node_modules"), new Date(Date.now() - 10 * 86400000), new Date(Date.now() - 10 * 86400000)); // a fresh symlink mtime would count as activity
  writeFileSync(path.join(sb.seed, ".git", "info", "exclude"), "node_modules\n"); // keep the checkout clean (a linked worktree reads the shared exclude file)
  // a job-dir symlink to pa-ci/repo
  symlinkSync(sb.ciRepo, path.join(sb.jobs, "job-link"));
  sb.setStatus(done("PLA-60", "PLA-61"));
  const s = await sb.wtRun({ apply: true });
  assert.deepEqual([sb.byName(s)["PLA-60-link"].action, sb.byName(s)["PLA-60-link"].reason], ["KEEP", "symlink(not-followed)"]);
  assert.ok(lstatSync(path.join(sb.wt, "PLA-60-link")).isSymbolicLink());
  assert.ok(!existsSync(d), "the real dir is deleted");
  const j = await wrun({ only: "pa-ci-jobs", apply: true, config: sb.config });
  assert.equal(j.categories.paCiJobs.candidates.find((c) => c.name === "job-link").reason, "symlink(not-followed)");
  assert.equal(readFileSync(path.join(outside, "precious.txt"), "utf8"), "keep");
  assert.ok(existsSync(sb.ciRepo));
  rmSync(sb.home, { recursive: true, force: true });
});

test("wt-closed AC12: dry-run --json lists every dir with path, size (bytes + human), action and reason, plus per-rule totals", async () => {
  const sb = wtSandbox();
  sb.clone("PLA-70-del");
  sb.clone("PLA-71-open");
  sb.clone("zz-nokey");
  writeFileSync(path.join(sb.wt, "notes.txt"), "n");
  sb.setStatus({ "PLA-70": "done", "PLA-71": "todo" });
  const jd = path.join(sb.jobs, "job-a");
  mkdirSync(jd);
  writeFileSync(path.join(jd, "run.log"), "x".repeat(2048));
  ageTree(jd, 9);
  const s = JSON.parse(JSON.stringify(await wrun({ only: "wt-closed,pa-ci-jobs", config: sb.config })));
  const wc = s.categories.wtClosed;
  assert.equal(wc.candidates.length, 4);
  for (const c of [...wc.candidates, ...s.categories.paCiJobs.candidates]) {
    assert.equal(typeof c.path, "string");
    assert.ok(c.action === "DELETE" || c.action === "KEEP");
    assert.ok(c.reason.length > 0);
    assert.equal(typeof c.sizeBytes, "number");
    assert.equal(typeof c.sizeHuman, "string");
  }
  const by = Object.fromEntries(wc.candidates.map((c) => [c.name, c.reason]));
  assert.match(by["PLA-70-del"], /^closed-issue\(done \d{4}-\d\d-\d\d\)\+clean\+pushed\+registered-worktree$/);
  by["PLA-70-del"] = "DEL";
  assert.deepEqual(by, { "PLA-70-del": "DEL", "PLA-71-open": "open-issue(status=todo)", "zz-nokey": "no-issue-key", "notes.txt": "not-a-directory" });
  assert.equal(wc.totals.delete, 1);
  assert.equal(wc.totals.keep, 3);
  assert.ok(wc.totals.wouldFreeBytes > 0 && /B$/.test(wc.totals.wouldFreeHuman));
  assert.equal(s.categories.paCiJobs.totals.delete, 1);
  // text output carries the same lines + a totals line per rule
  const lines = [];
  const orig = console.log;
  console.log = (m = "") => lines.push(String(m));
  try { printSummary(await wrun({ only: "wt-closed,pa-ci-jobs", config: sb.config })); } finally { console.log = orig; }
  const text = lines.join("\n");
  assert.match(text, /DELETE\s+\S+\s+\S*PLA-70-del\s+\[closed-issue\(done \d{4}-\d\d-\d\d\)\+clean\+pushed\+registered-worktree\]/);
  assert.match(text, /KEEP\s+\S+\s+\S*PLA-71-open\s+\[open-issue\(status=todo\)\]/);
  assert.match(text, /total wt-closed: 4 dirs scanned, would delete 1, would free /);
  assert.match(text, /total pa-ci-jobs: 1 dirs scanned, would delete 1, would free /);
  rmSync(sb.home, { recursive: true, force: true });
});

test("wt-closed: no status source -> `skipped: no status source`, nothing deleted; a bad status file also skips", async () => {
  const sb = wtSandbox();
  const d = sb.clone("PLA-80-x");
  const noSrc = { ...sb.config, ISSUE_STATUS_FILE: "" };
  const s = await sb.wtRun({ apply: true, config: noSrc, issueStatusEnv: {} });
  assert.equal(s.categories.wtClosed.skipped, "skipped: no status source");
  assert.equal(s.categories.wtClosed.candidates.length, 0);
  assert.ok(existsSync(d));
  writeFileSync(sb.config.ISSUE_STATUS_FILE, "{not json");
  const bad = await sb.wtRun({ apply: true });
  assert.match(bad.categories.wtClosed.skipped, /^skipped: status file unreadable/);
  assert.ok(existsSync(d));
  rmSync(sb.home, { recursive: true, force: true });
});

test("wt-closed: live API lookup uses env only, keeps unknown/errored/other statuses, and never leaks the key", async () => {
  const sb = wtSandbox();
  sb.clone("PLA-90-done");
  sb.clone("PLA-91-err");
  sb.clone("PLA-92-open");
  const TOKEN = "tok-SECRET-for-test-0123";
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, auth: init.headers.Authorization });
    if (url.endsWith("/PLA-90")) return { ok: true, status: 200, json: async () => ({ status: "done", completedAt: new Date(Date.now() - 30 * 86400000).toISOString() }) };
    if (url.endsWith("/PLA-92")) return { ok: true, json: async () => ({ status: "in_progress" }) };
    if (url.endsWith("/PLA-91")) throw new Error(`boom ${TOKEN}`);
    return { ok: false, json: async () => ({}) };
  };
  const env = { PAPERCLIP_API_URL: "http://127.0.0.1:3100", PAPERCLIP_API_KEY: TOKEN };
  const s = await sb.wtRun({ apply: true, config: { ...sb.config, ISSUE_STATUS_FILE: "" }, issueStatusEnv: env, issueFetch: fetchImpl });
  const by = sb.byName(s);
  assert.equal(by["PLA-90-done"].action, "DELETE");
  assert.equal(by["PLA-91-err"].reason, "status-unknown");
  assert.equal(by["PLA-92-open"].reason, "open-issue(status=in_progress)");
  assert.ok(seen.every((r) => r.url.startsWith("http://127.0.0.1:3100/api/issues/PLA-") && r.auth === `Bearer ${TOKEN}`));
  assert.equal(JSON.stringify(s).includes(TOKEN), false, "the key is never in the summary");
  const src = createIssueStatusSource({ config: { ...CONFIG, ISSUE_STATUS_FILE: "" }, env: { PAPERCLIP_API_URL: "http://h/api", PAPERCLIP_API_KEY: "k" }, fetchImpl: async (u) => ({ ok: true, json: async () => ({ status: u }) }) });
  assert.equal(await src.lookup("PLA-1"), "http://h/api/issues/pla-1", "a base that already ends in /api is not doubled");
  rmSync(sb.home, { recursive: true, force: true });
});

test("wt-closed: guards keep a closed, clean, old dir (live reference, keep marker, protected path, failed guard lookup)", async () => {
  const sb = wtSandbox();
  const ref = sb.clone("PLA-100-ref");
  const marked = sb.clone("PLA-101-marked");
  writeFileSync(path.join(marked, ".janitor-keep"), "");
  ageTree(marked, 10);
  const prot = sb.clone("PLA-102-prot");
  const gone = sb.clone("PLA-103-gone");
  sb.setStatus(done("PLA-100", "PLA-101", "PLA-102", "PLA-103"));
  const config = { ...sb.config, PROTECTED_PATHS: [...sb.config.PROTECTED_PATHS, path.join(prot, "f.txt")] };
  const s = await sb.wtRun({ apply: true, config, loadReferences: testReferences([{ path: ref, source: "agent adapter_config" }]) });
  const by = sb.byName(s);
  assert.equal(by["PLA-100-ref"].reason, "referenced(agent adapter_config)");
  assert.equal(by["PLA-101-marked"].reason, "keep-marker");
  assert.match(by["PLA-102-prot"].reason, /^protected-path\(/);
  assert.equal(by["PLA-103-gone"].action, "DELETE");
  assert.ok(!existsSync(gone) && existsSync(ref) && existsSync(marked) && existsSync(prot));
  // a failing guard lookup fails closed: everything is KEEP guard-unavailable
  const again = sb.clone("PLA-104-x");
  sb.setStatus(done("PLA-104"));
  const failed = await sb.wtRun({ apply: true, loadRegistered: async () => ({ status: "unavailable", paths: [], error: "db down" }) });
  assert.match(sb.byName(failed)["PLA-104-x"].reason, /^guard-unavailable\(registered-paths\)/);
  assert.ok(existsSync(again));
  rmSync(sb.home, { recursive: true, force: true });
});

test("wt-closed: a candidate whose realpath is outside the root, or overlaps a protected path, is refused by the code guard", () => {
  const sb = wtSandbox();
  const inside = sb.clone("PLA-110-x");
  assert.equal(realpathGuard(inside, sb.wt, sb.config).ok, true);
  assert.equal(realpathGuard(sb.wt, sb.wt, sb.config).reason, "outside-root", "the root itself is never a candidate");
  assert.equal(realpathGuard(sb.workDir, sb.wt, sb.config).reason, "outside-root");
  assert.equal(realpathGuard(sb.ciRepo, sb.jobs, sb.config).reason, "outside-root");
  const link = path.join(sb.wt, "PLA-111-link");
  symlinkSync(sb.ciRepo, link);
  assert.equal(realpathGuard(link, sb.wt, sb.config).reason, "outside-root", "a symlink resolving outside the root is refused");
  const inst = path.join(sb.home, "instance", "workspaces");
  mkdirSync(inst, { recursive: true });
  const link2 = path.join(sb.wt, "PLA-112-link");
  symlinkSync(inst, link2);
  assert.equal(realpathGuard(link2, sb.wt, sb.config).reason, "outside-root");
  assert.match(realpathGuard(inside, sb.wt, { ...sb.config, PROTECTED_PATHS: [path.join(inside, "f.txt")] }).reason, /^protected-path/);
  rmSync(sb.home, { recursive: true, force: true });
});

test("wt-closed: the existing 30-day worktree rule can never delete <work>/wt or <work>/pa-ci as a whole", async () => {
  const sb = wtSandbox();
  // Worst case: `wt` and `pa-ci` are old, clean, pushed git checkouts AND allowlisted AND registered.
  rmSync(sb.wt, { recursive: true });
  rmSync(path.join(sb.workDir, "pa-ci"), { recursive: true });
  g(["clone", "-q", sb.remote, sb.wt], sb.home);
  g(["clone", "-q", sb.remote, path.join(sb.workDir, "pa-ci")], sb.home);
  mkdirSync(path.join(sb.workDir, "pa-ci", "jobs"));
  ageTree(sb.wt, 90);
  ageTree(path.join(sb.workDir, "pa-ci"), 90);
  const plain = path.join(sb.workDir, "plain-old");
  g(["clone", "-q", sb.remote, plain], sb.home);
  ageTree(plain, 90);
  const targets = [sb.wt, path.join(sb.workDir, "pa-ci")];
  const guards = { allowlist: [...targets, plain], gitWorktrees: [...targets, plain].map((p) => ({ path: p, store: "s" })) };
  for (const dir of targets) {
    const ev = evaluateWorktree(dir, Date.now(), sb.config, [], [], guards);
    assert.equal(ev.skipReason, "protected-root", dir);
    assert.equal(ev.eligible, false);
  }
  assert.equal(evaluateWorktree(plain, Date.now(), sb.config, [], [], guards).eligible, true, "sanity: a normal old dir is still eligible");
  const s = await wrun({
    apply: true,
    config: sb.config,
    loadAllowlistFn: testAllowlist(guards.allowlist),
    loadRegistryFn: testRegistry(guards.allowlist),
  });
  assert.ok(existsSync(sb.wt) && existsSync(path.join(sb.workDir, "pa-ci")), "wt and pa-ci survive a full --apply run");
  assert.ok(!existsSync(plain), "the unrelated old dir is deleted by the existing rule");
  assert.ok(s.categories.worktrees.skipped.some((x) => x.reason === "protected-root" && x.path === sb.wt));
  rmSync(sb.home, { recursive: true, force: true });
});

test("wt-closed: the full run includes both rules, and --only keeps its old backups-only behavior", async () => {
  const sb = wtSandbox();
  sb.clone("PLA-120-x");
  sb.setStatus(done("PLA-120"));
  const s = await wrun({ config: sb.config });
  assert.ok(s.categories.wtClosed && s.categories.paCiJobs);
  assert.equal(s.categories.wtClosed.candidates[0].action, "DELETE");
  const b = await wrun({ only: "backups", config: { ...sb.config, BACKUPS_DIR: path.join(sb.home, "none") } });
  assert.deepEqual(Object.keys(b.categories), ["backups"]);
  rmSync(sb.home, { recursive: true, force: true });
});

test("wt-closed: CLI `--only wt-closed,pa-ci-jobs --json` (space form) and `--pa-ci-jobs-days N`, against a sandbox", () => {
  const sb = wtSandbox();
  sb.clone("PLA-130-x");
  sb.setStatus(done("PLA-130"));
  const jd = path.join(sb.jobs, "job-3d");
  mkdirSync(jd);
  writeFileSync(path.join(jd, "run.log"), "x");
  ageTree(jd, 3);
  writeFileSync(path.join(sb.home, "empty"), "");
  writeFileSync(path.join(sb.home, "adapters.json"), "[]");
  const env = {
    ...process.env,
    PLA_JANITOR_HOME_DIR: sb.home,
    PLA_JANITOR_WORK_DIR: sb.workDir,
    PLA_JANITOR_STATE_DIR: path.join(sb.home, "state"),
    PLA_JANITOR_ISSUE_STATUS_FILE: sb.config.ISSUE_STATUS_FILE,
    PLA_JANITOR_OBJECT_STORE_DIR: sb.seed,
    PLA_JANITOR_REGISTERED_PATHS_JSON: "[]",
    PLA_JANITOR_DB_REFS_JSON: '{"routines":[],"agents":[]}',
    PLA_JANITOR_CRONTAB_FILE: path.join(sb.home, "empty"),
    PLA_JANITOR_SYSTEMD_USER_DIR: path.join(sb.home, "no-systemd"),
    PLA_JANITOR_KEEP_LIST_FILE: path.join(sb.home, "empty"),
    PLA_JANITOR_DENYLIST_FILE: path.join(sb.home, "empty"),
    PLA_JANITOR_ADAPTER_PLUGINS_FILE: path.join(sb.home, "adapters.json"),
    PLA_JANITOR_ALLOWLIST_FILE: path.join(sb.home, "empty"),
    PLA_JANITOR_EXTRA_STORES: "",
  };
  delete env.PAPERCLIP_API_KEY;
  const script = path.join(path.dirname(new URL(import.meta.url).pathname), "host-disk-janitor.mjs");
  const out = (args) => JSON.parse(execFileSync("node", [script, ...args], { encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"] }));
  const dry = out(["--json", "--only", "wt-closed,pa-ci-jobs"]);
  assert.equal(dry.mode, "dry-run");
  assert.equal(dry.only, "wt-closed,pa-ci-jobs");
  assert.deepEqual(Object.keys(dry.categories).sort(), ["paCiJobs", "wtClosed"]);
  assert.equal(dry.categories.wtClosed.candidates[0].action, "DELETE");
  assert.equal(dry.categories.paCiJobs.candidates[0].action, "KEEP", "3 days old < default 7");
  assert.ok(existsSync(path.join(sb.wt, "PLA-130-x")), "CLI default is dry-run");
  const tight = out(["--json", "--only=pa-ci-jobs", "--pa-ci-jobs-days", "2"]);
  assert.equal(tight.categories.paCiJobs.maxAgeDays, 2);
  assert.equal(tight.categories.paCiJobs.candidates[0].action, "DELETE");
  assert.ok(existsSync(jd), "still dry-run");
  assert.throws(() => execFileSync("node", [script, "--only", "bogus"], { env, stdio: "pipe" }), /unsupported/);
  assert.throws(() => execFileSync("node", [script, "--pa-ci-jobs-days", "zero"], { env, stdio: "pipe" }), /positive number/);
  rmSync(sb.home, { recursive: true, force: true });
});
