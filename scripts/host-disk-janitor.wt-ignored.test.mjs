// PLA-15147 (janitor v3.1): wt-closed ignored-files check (F1 of PLA-15144) + F2 (reload registered/refs at delete time),
// F3 (live scan absent = KEEP), F4 (.git must point into the registered store's worktree admin dir).
// Sandbox only: every path is under a temp dir. These tests FAIL on the PLA-15140 v3 script and PASS on v3.1.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, utimesSync, existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import * as J from "./host-disk-janitor.mjs";

const { CONFIG, loadWorktreeRegistry, run: runRaw } = J;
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

/** Ignore rules live in the shared <store>/.git/info/exclude, so every linked worktree sees them. */
function ignore(sb, ...patterns) {
  appendFileSync(path.join(sb.seed, ".git", "info", "exclude"), patterns.join("\n") + "\n");
}
/** Adds a tracked packages/a/index.ts to origin/main so a nested ignored file is listed per file, not as a collapsed dir. */
function addTrackedNested(sb) {
  mkdirSync(path.join(sb.seed, "packages", "a"), { recursive: true });
  writeFileSync(path.join(sb.seed, "packages", "a", "index.ts"), "export {};\n");
  git(["add", "."], sb.seed);
  git(["commit", "-q", "-m", "nested"], sb.seed);
  git(["push", "-q", "origin", "HEAD:main"], sb.seed);
}
function put(d, rel, text = "data") {
  mkdirSync(path.dirname(path.join(d, rel)), { recursive: true });
  writeFileSync(path.join(d, rel), text);
}
const age = (d) => ageTree(d, 10);

test("PLA-15147 AC3(a): clean, pushed, registered worktree with an ignored notes.local is KEEP ignored-files(notes.local); --apply leaves the file", async () => {
  const sb = sandbox();
  ignore(sb, "*.local");
  const d = sb.worktree("PLA-1-notes");
  put(d, "notes.local", "private notes");
  age(d);
  sb.setStatus({ "PLA-1": "done" });
  assert.equal(git(["status", "--porcelain"], d).trim(), "", "fixture: git status is clean (the file is ignored)");
  const dry = await sb.run();
  assert.equal(sb.by(dry)["PLA-1-notes"].action, "KEEP");
  assert.equal(sb.by(dry)["PLA-1-notes"].reason, "ignored-files(notes.local)");
  const applied = await sb.run({ apply: true });
  assert.equal(sb.by(applied)["PLA-1-notes"].action, "KEEP");
  assert.equal(readFileSync(path.join(d, "notes.local"), "utf8"), "private notes", "the ignored file survives --apply");
  cleanup(sb);
});

test("PLA-15147 AC3(b): the same worktree with ONLY ignored node_modules/x and dist/y (and *.tsbuildinfo, nested node_modules) is still DELETE and --apply removes it", async () => {
  const sb = sandbox();
  ignore(sb, "*.local", "node_modules/", "dist/", "*.tsbuildinfo");
  addTrackedNested(sb);
  const d = sb.worktree("PLA-2-build");
  put(d, "node_modules/x", "x");
  put(d, "dist/y", "y");
  put(d, "tsconfig.tsbuildinfo", "{}");
  put(d, "packages/a/node_modules/z", "z");
  age(d);
  sb.setStatus({ "PLA-2": "done" });
  const dry = await sb.run();
  assert.equal(sb.by(dry)["PLA-2-build"].action, "DELETE", sb.by(dry)["PLA-2-build"].reason);
  assert.match(sb.by(dry)["PLA-2-build"].reason, /^closed-issue\(done /);
  const applied = await sb.run({ apply: true });
  assert.equal(sb.by(applied)["PLA-2-build"].result, "deleted");
  assert.ok(!existsSync(d));
  cleanup(sb);
});

test("PLA-15147 AC3(c): a NESTED ignored packages/a/preview.tsx is KEEP ignored-files(packages/a/preview.tsx), even next to allowed node_modules", async () => {
  const sb = sandbox();
  ignore(sb, "node_modules/", "packages/a/preview.tsx");
  addTrackedNested(sb);
  const d = sb.worktree("PLA-3-nested");
  put(d, "packages/a/preview.tsx", "export {}");
  put(d, "node_modules/x", "x");
  age(d);
  sb.setStatus({ "PLA-3": "done" });
  const s = await sb.run({ apply: true });
  assert.equal(sb.by(s)["PLA-3-nested"].action, "KEEP");
  assert.equal(sb.by(s)["PLA-3-nested"].reason, "ignored-files(packages/a/preview.tsx)");
  assert.ok(existsSync(path.join(d, "packages", "a", "preview.tsx")));
  cleanup(sb);
});

test("PLA-15147 F1 edges: allowed + disallowed mix names the disallowed one; a collapsed ignored dir, a name with space/newline, and a look-alike (distx, node_modules2) are KEEP", async () => {
  const sb = sandbox();
  ignore(sb, "node_modules/", "dist/", "*.local", "secret dir/", "distx/", "node_modules2/", "weird*");
  const mix = sb.worktree("PLA-4-mix");
  put(mix, "node_modules/x");
  put(mix, "b.local");
  put(mix, "a.local");
  const coll = sb.worktree("PLA-5-collapsed");
  put(coll, "secret dir/file.txt");
  const look = sb.worktree("PLA-6-lookalike");
  put(look, "distx/f");
  const look2 = sb.worktree("PLA-7-lookalike2");
  put(look2, "node_modules2/f");
  const nl = sb.worktree("PLA-8-newline");
  put(nl, "weird\nname");
  for (const d of [mix, coll, look, look2, nl]) age(d);
  sb.setStatus({ "PLA-4": "done", "PLA-5": "done", "PLA-6": "done", "PLA-7": "done", "PLA-8": "done" });
  const by = sb.by(await sb.run());
  assert.equal(by["PLA-4-mix"].reason, "ignored-files(a.local)");
  assert.equal(by["PLA-5-collapsed"].reason, "ignored-files(secret dir/)");
  assert.equal(by["PLA-6-lookalike"].reason, "ignored-files(distx/)");
  assert.equal(by["PLA-7-lookalike2"].reason, "ignored-files(node_modules2/)");
  assert.equal(by["PLA-8-newline"].action, "KEEP");
  assert.match(by["PLA-8-newline"].reason, /^ignored-files\(weird\?name\)$/, "control chars are not echoed");
  cleanup(sb);
});

test("PLA-15147 F1 unit: allowlist rule = a path COMPONENT equals an allowed name, or the FILE NAME matches an allowed glob; git failure = not ok", () => {
  const allow = CONFIG.WT_CLOSED_IGNORED_ALLOW;
  assert.deepEqual(allow.NAMES, ["node_modules", "dist", "build", "target", ".turbo", ".next", "coverage", ".cache", "ui-dist"]);
  assert.deepEqual(allow.GLOBS, ["*.tsbuildinfo"]);
  for (const ok of ["node_modules/", "node_modules/x", "a/b/node_modules/c/d", "dist/y", "build/", "target/debug/x", ".turbo/", ".next/cache/x", "coverage/lcov.info", ".cache/", "ui-dist/index.html", "tsconfig.tsbuildinfo", "pkg/a.tsbuildinfo"]) assert.equal(J.isAllowedIgnoredPath(ok, allow), true, ok);
  for (const bad of ["notes.local", "packages/a/preview.tsx", "distx/", "xdist", "node_modules2/x", "a.tsbuildinfo.bak", "tsbuildinfo", ".env", ".cache2/x", ""]) assert.equal(J.isAllowedIgnoredPath(bad, allow), false, bad);
  const notRepo = mk("janitor-notrepo-");
  const r = J.findDisallowedIgnoredPath(notRepo, { ...CONFIG, WT_GIT_TIMEOUT_MS: 20000 });
  assert.equal(r.ok, false);
  assert.match(r.error, /^git-error/);
  rmSync(notRepo, { recursive: true, force: true });
});

test("PLA-15147 F2: registered paths and references are reloaded right before delete; a path that became registered/referenced after the scan is skipped, an unreadable reload deletes nothing", async () => {
  for (const mode of ["registered", "referenced", "registered-fail", "referenced-fail"]) {
    const sb = sandbox();
    const d = sb.worktree("PLA-9-race");
    sb.setStatus({ "PLA-9": "done" });
    let regCalls = 0;
    let refCalls = 0;
    const loadRegistered = async () => {
      regCalls += 1;
      if (regCalls > 1 && mode === "registered") return { status: "ok", paths: [d], source: "test" };
      if (regCalls > 1 && mode === "registered-fail") return { status: "unavailable", paths: [], errors: ["db down"] };
      return { status: "ok", paths: [], source: "test" };
    };
    const loadReferences = async () => {
      refCalls += 1;
      if (refCalls > 1 && mode === "referenced") return { status: "ok", refs: [{ path: d, source: "crontab" }], errors: [] };
      if (refCalls > 1 && mode === "referenced-fail") return { status: "unavailable", refs: [], errors: ["scan failed"] };
      return { status: "ok", refs: [], errors: [] };
    };
    const s = await sb.run({ apply: true, loadRegistered, loadReferences });
    const rec = sb.by(s)["PLA-9-race"];
    assert.equal(rec.action, "DELETE", `${mode}: the scan itself said DELETE`);
    assert.ok(existsSync(d), `${mode}: survives`);
    if (mode === "registered") assert.equal(rec.result, "skipped-at-delete(db-registered)");
    else if (mode === "referenced") assert.equal(rec.result, "skipped-at-delete(referenced(crontab))");
    else assert.equal(rec.result, "skipped-at-delete(guard-reload-failed)");
    assert.equal(regCalls, 2, `${mode}: registered paths loaded twice`);
    cleanup(sb);
  }
});

test("PLA-15147 F3: a missing live-process scan result (undefined / null) is KEEP live-process-scan-failed, not DELETE", async () => {
  for (const liveFn of [() => undefined, () => null, () => ({ ok: false, error: "x" })]) {
    const sb = sandbox();
    const d = sb.worktree("PLA-10-live");
    sb.setStatus({ "PLA-10": "done" });
    const s = await sb.run({ apply: true, liveFn });
    assert.equal(sb.by(s)["PLA-10-live"].action, "KEEP");
    assert.equal(sb.by(s)["PLA-10-live"].reason, "live-process-scan-failed");
    assert.ok(existsSync(d));
    cleanup(sb);
  }
});

test("PLA-15147 F4: a dir whose .git points to a gitdir of ANOTHER store is KEEP gitdir-not-registered; the control (own gitdir) is DELETE", async () => {
  const sb = sandbox();
  const good = sb.worktree("PLA-11-good");
  const bad = sb.worktree("PLA-12-bad");
  // a second, unrelated repo with its own linked worktree
  const other = path.join(sb.home, "other");
  git(["clone", "-q", sb.remote, other], sb.home);
  const otherWt = path.join(sb.home, "otherwt");
  git(["worktree", "add", "-q", "--detach", otherWt, "origin/main"], other);
  const foreign = git(["rev-parse", "--absolute-git-dir"], otherWt).trim();
  writeFileSync(path.join(bad, ".git"), `gitdir: ${foreign}\n`);
  age(good);
  age(bad);
  sb.setStatus({ "PLA-11": "done", "PLA-12": "done" });
  const s = await sb.run();
  assert.equal(sb.by(s)["PLA-11-good"].action, "DELETE");
  assert.equal(sb.by(s)["PLA-12-bad"].action, "KEEP");
  assert.equal(sb.by(s)["PLA-12-bad"].reason, "gitdir-not-registered");
  assert.equal(J.gitdirIsRegisteredWorktree(good, sb.seed, sb.config), true);
  assert.equal(J.gitdirIsRegisteredWorktree(bad, sb.seed, sb.config), false);
  assert.equal(J.gitdirIsRegisteredWorktree(path.join(sb.home, "nope"), sb.seed, sb.config), false);
  cleanup(sb);
});

test("PLA-15147 F1 ambient git config: status.showUntrackedFiles=no (store config, or a GLOBAL config) does not blind the ignored-files check or the dirty check", async () => {
  // (1) store config: shared by every linked worktree of the seed repo.
  const sb = sandbox();
  ignore(sb, "*.local");
  const d = sb.worktree("PLA-21-notes");
  put(d, "notes.local", "private notes");
  const dirty = sb.worktree("PLA-22-untracked");
  put(dirty, "wip.txt", "not committed, not ignored");
  age(d);
  age(dirty);
  sb.setStatus({ "PLA-21": "done", "PLA-22": "done" });
  git(["config", "status.showUntrackedFiles", "no"], sb.seed);
  assert.equal(git(["status", "--porcelain", "--ignored"], d).trim(), "", "fixture: the ambient config really hides the ignored file from a plain status");
  assert.equal(git(["status", "--porcelain"], dirty).trim(), "", "fixture: ... and the untracked file");
  let by = sb.by(await sb.run());
  assert.equal(by["PLA-21-notes"].action, "KEEP");
  assert.equal(by["PLA-21-notes"].reason, "ignored-files(notes.local)");
  assert.equal(by["PLA-22-untracked"].action, "KEEP");
  assert.equal(by["PLA-22-untracked"].reason, "dirty");
  const applied = await sb.run({ apply: true });
  assert.equal(sb.by(applied)["PLA-21-notes"].action, "KEEP");
  assert.equal(readFileSync(path.join(d, "notes.local"), "utf8"), "private notes", "the ignored file survives --apply");
  assert.equal(existsSync(path.join(dirty, "wip.txt")), true, "the untracked file survives --apply");
  assert.deepEqual(J.findDisallowedIgnoredPath(d, sb.config), { ok: false, first: "notes.local" });
  cleanup(sb);

  // (2) global config: GIT_CONFIG_GLOBAL points at a temp file (test env only, restored in finally).
  const sb2 = sandbox();
  ignore(sb2, "*.local");
  const d2 = sb2.worktree("PLA-23-notes");
  put(d2, "notes.local", "private notes");
  age(d2);
  sb2.setStatus({ "PLA-23": "done" });
  const gcfg = path.join(sb2.home, "global-gitconfig");
  writeFileSync(gcfg, "[status]\n\tshowUntrackedFiles = no\n");
  const saved = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = gcfg;
  try {
    assert.equal(execFileSync("git", ["status", "--porcelain", "--ignored"], { cwd: d2, encoding: "utf8", env: { ...GIT_ENV, GIT_CONFIG_GLOBAL: gcfg } }).trim(), "", "fixture: the global config hides the ignored file from a plain status");
    by = sb2.by(await sb2.run());
    assert.equal(by["PLA-23-notes"].action, "KEEP");
    assert.equal(by["PLA-23-notes"].reason, "ignored-files(notes.local)");
  } finally {
    if (saved === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = saved;
  }
  cleanup(sb2);
});
