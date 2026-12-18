import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, existsSync, utimesSync, mkdtempSync, writeFileSync, readdirSync, rmSync, symlinkSync, readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import os from "node:os";
import path from "node:path";
import {
  CONFIG, classifyBackups, run, fileDiskAlarmIssue,
  checkWorkDirsOverBudget, boundedDuBytes, checkBackupsGrowth, checkRootDiskRise,
  loadDiskSamples, recordDiskSample, runRefillWatch, refillIssueBody,
} from "./host-disk-janitor.mjs";

// PLA-14720: backup retention = 6 hourly + 3 daily; report-only refill watch.

const dump = (stamp) => `paperclip-${stamp}.sql.gz`;
const ent = (name, extra = {}) => ({ name, sizeBytes: 1, ...extra });
const names = (list) => list.map((e) => e.name).sort();

const LIVE_STAMPS = [
  "20261213-233102", "20261214-233102", "20261215-231744",
  "20261216-091744", "20261216-101744", "20261216-111744",
  "20261216-132017", "20261216-142017", "20261216-152017",
  "20261216-162017", "20261216-172017", "20261216-182017",
];

test("config: 6 hourly + 3 daily, weekly off", () => {
  assert.equal(CONFIG.BACKUPS_KEEP_HOURLY, 6);
  assert.equal(CONFIG.BACKUPS_KEEP_DAILY, 3);
  assert.equal(CONFIG.BACKUPS_KEEP_WEEKLY, 0);
});

test("AC1: exact live file list -> keep 6 newest + Dec 15/14/13, prune 091744/101744/111744", () => {
  const r = classifyBackups(LIVE_STAMPS.map((s) => ent(dump(s))));
  assert.deepEqual(names(r.keep), [
    "20261213-233102", "20261214-233102", "20261215-231744",
    "20261216-132017", "20261216-142017", "20261216-152017",
    "20261216-162017", "20261216-172017", "20261216-182017",
  ].map(dump).sort());
  assert.deepEqual(names(r.prune), ["20261216-091744", "20261216-101744", "20261216-111744"].map(dump).sort());
  assert.equal(r.keep.length, 9);
  assert.equal(r.unrecognized.length + r.unverified.length, 0);
});

test("AC1: idempotent - a second pass over the kept set prunes nothing", () => {
  const first = classifyBackups(LIVE_STAMPS.map((s) => ent(dump(s))));
  const second = classifyBackups(first.keep);
  assert.equal(second.prune.length, 0);
  assert.deepEqual(names(second.keep), names(first.keep));
});

test("AC2: hourly window spans midnight - the straddled day is not kept twice, count <= 9", () => {
  const stamps = [
    // hourly window: 5 dumps on Dec 15 evening + 1 on Dec 16 early
    "20261215-190000", "20261215-200000", "20261215-210000", "20261215-220000", "20261215-230000", "20261216-000000",
    // older dumps of the straddled day Dec 15 -> covered by the window, must be pruned
    "20261215-100000", "20261215-050000",
    // earlier days
    "20261214-233102", "20261214-120000", "20261213-233102", "20261212-233102", "20261211-233102",
  ];
  const r = classifyBackups(stamps.map((s) => ent(dump(s))));
  assert.equal(r.keep.length, 9);
  assert.deepEqual(names(r.keep.slice(0)).filter((n) => /2026121(5|6)/.test(n)).length, 6, "only the 6 window dumps of Dec 15/16");
  assert.ok(!names(r.keep).includes(dump("20261215-100000")));
  assert.ok(!names(r.keep).includes(dump("20261215-050000")));
  assert.ok(names(r.keep).includes(dump("20261214-233102")), "newest of Dec 14");
  assert.ok(!names(r.keep).includes(dump("20261214-120000")));
  assert.ok(names(r.keep).includes(dump("20261213-233102")));
  assert.ok(names(r.keep).includes(dump("20261212-233102")));
  assert.ok(!names(r.keep).includes(dump("20261211-233102")), "only 3 daily slots");
});

test("AC2: property - no calendar day is kept by two daily slots, none in the window, count <= 9", () => {
  let seed = 12345;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  for (let round = 0; round < 300; round++) {
    const n = 1 + Math.floor(rnd() * 60);
    let t = Date.UTC(2026, 11, 1, Math.floor(rnd() * 24), 0, 0);
    const list = [];
    for (let i = 0; i < n; i++) {
      list.push(ent(dump(new Date(t).toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15))));
      t += Math.floor(1 + rnd() * 20) * 3600e3;
    }
    const r = classifyBackups(list);
    assert.ok(r.keep.length <= 9, `count ${r.keep.length}`);
    const sorted = [...r.keep].sort((a, b) => b.name.localeCompare(a.name));
    const hourly = sorted.slice(0, Math.min(6, sorted.length));
    const hourlyDays = new Set(hourly.map((e) => e.name.slice(10, 18)));
    const daily = sorted.slice(hourly.length);
    const days = daily.map((e) => e.name.slice(10, 18));
    assert.equal(new Set(days).size, days.length, "daily days unique");
    for (const d of days) assert.ok(!hourlyDays.has(d), "daily day not in hourly window");
    assert.equal(classifyBackups(r.keep).prune.length, 0, "stable second pass");
  }
});

test("AC3: unrecognized and .partial files are never pruned and never take a slot", () => {
  const extra = [
    ent("paperclip-20261216-190000.sql.gz.partial"),
    ent("notes.txt"),
    ent("paperclip-bad.sql.gz"),
    ent("paperclip-20261216-170000.sql"),
    ent("paperclip-20261210-010101.sql.gz", { verified: false }),
  ];
  const r = classifyBackups([...LIVE_STAMPS.map((s) => ent(dump(s))), ...extra]);
  assert.equal(r.keep.length, 9);
  assert.equal(r.prune.length, 3);
  assert.deepEqual(names(r.unrecognized), ["notes.txt", "paperclip-20261216-170000.sql", "paperclip-20261216-190000.sql.gz.partial", "paperclip-bad.sql.gz"].sort());
  for (const e of r.unrecognized) assert.ok(!r.prune.includes(e) && !r.keep.includes(e));
  assert.deepEqual(names(r.unverified), [dump("20261210-010101")], "AC7: unverified never takes a keep slot");
  assert.ok(!r.keep.some((e) => e.name === dump("20261210-010101")));
});

test("AC3 on disk: --only=backups --apply prunes 3, leaves partial + unknown files", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "janitor-ret-"));
  for (const s of LIVE_STAMPS) writeFileSync(path.join(dir, dump(s)), gzipSync(Buffer.from("x".repeat(100))));
  writeFileSync(path.join(dir, "paperclip-20261216-190000.sql.gz.partial"), "half");
  writeFileSync(path.join(dir, "notes.txt"), "keep me");
  const config = { ...CONFIG, BACKUPS_DIR: dir, DISK_ALARM_PATH: dir };
  const dry = await run({ apply: false, only: "backups", config });
  assert.equal(dry.categories.backups.keptFiles, 9);
  assert.equal(dry.categories.backups.prunedFiles, 3);
  assert.equal(readdirSync(dir).length, 14, "dry-run deletes nothing");
  const s = await run({ apply: true, only: "backups", config });
  assert.equal(s.categories.backups.prunedFiles, 3);
  const left = readdirSync(dir).sort();
  assert.equal(left.length, 11);
  assert.ok(left.includes("notes.txt") && left.includes("paperclip-20261216-190000.sql.gz.partial"));
  for (const gone of ["091744", "101744", "111744"]) assert.ok(!left.includes(dump(`20261216-${gone}`)));
  const again = await run({ apply: true, only: "backups", config });
  assert.equal(again.categories.backups.prunedFiles, 0, "second run is a no-op");
  rmSync(dir, { recursive: true });
});

// ---------------------------------------------------------------- refill watch

const GB = 1024 ** 3;
const DAY = 86400e3;

test("work dirs: >5 GB, no .janitor-keep, idle >= 3 d are reported with name/size/age; others are not", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "janitor-work-"));
  const mk = (n) => { mkdirSync(path.join(root, n)); return path.join(root, n); };
  mk("big-old"); mk("big-recent"); mk("big-old-kept"); mk("small-old"); mk("big-2d"); mk("big-3d");
  writeFileSync(path.join(root, "big-old-kept", CONFIG.KEEP_MARKER_NAME), "");
  writeFileSync(path.join(root, "a-file"), "x");
  symlinkSync(path.join(root, "big-old"), path.join(root, "a-link"));
  const now = Date.now();
  const size = { "big-old": 9 * GB, "big-recent": 8 * GB, "big-old-kept": 20 * GB, "small-old": 1 * GB, "big-2d": 7 * GB, "big-3d": 6 * GB };
  const age = { "big-old": 40, "big-recent": 0, "big-old-kept": 90, "small-old": 90, "big-2d": 2, "big-3d": 3 };
  const r = checkWorkDirsOverBudget({
    workDir: root, nowMs: now, config: CONFIG,
    sizeFn: (p) => size[path.basename(p)] ?? 0,
    mtimeFn: (p) => now - age[path.basename(p)] * DAY - 1000,
  });
  assert.deepEqual(r.findings.map((f) => [f.name, f.sizeBytes, f.ageDays]), [["big-old", 9 * GB, 40], ["big-3d", 6 * GB, 3]]);
  assert.equal(r.scanned, 6, "files and symlinks are not scanned");
  rmSync(root, { recursive: true });
});

test("work dirs: real du + leaf mtime with small thresholds; nothing is deleted", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "janitor-work2-"));
  const big = path.join(root, "big"); mkdirSync(big);
  const f = path.join(big, "blob"); writeFileSync(f, Buffer.alloc(300 * 1024));
  const old = new Date(Date.now() - 10 * DAY); utimesSync(f, old, old);
  const cfg = { ...CONFIG, REFILL_WORK_MIN_BYTES: 100 * 1024 };
  const r = checkWorkDirsOverBudget({ workDir: root, config: cfg });
  assert.equal(r.findings.length, 1);
  assert.equal(r.findings[0].name, "big");
  assert.ok(r.findings[0].ageDays >= 10);
  assert.ok(existsSync(f), "report-only");
  rmSync(root, { recursive: true });
});

test("work dir missing: reported as error, no throw", () => {
  const r = checkWorkDirsOverBudget({ workDir: "/nonexistent-pla14720" });
  assert.deepEqual(r.findings, []);
  assert.match(r.error, /not readable/);
});

test("work dir default follows a sandboxed WORKTREE_SCAN_DIRS (never walks the real ~/work)", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "janitor-wd-"));
  const seen = [];
  const cfg = { ...CONFIG, REFILL_WORK_DIR: null, WORKTREE_SCAN_DIRS: [root] };
  const r = checkWorkDirsOverBudget({ config: cfg, sizeFn: (p) => { seen.push(p); return 0; } });
  assert.equal(r.dir, root);
  assert.equal(CONFIG.REFILL_WORK_DIR, null);
  rmSync(root, { recursive: true });
});

function backupsFixture(n, extraFiles = []) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "janitor-bg-"));
  for (let i = 0; i < n; i++) writeFileSync(path.join(dir, dump(`202612${String(10 + i).padStart(2, "0")}-010101`)), "x");
  for (const f of extraFiles) writeFileSync(path.join(dir, f), "x");
  return dir;
}

test("backups growth: 9 recognized dumps ok; 10 flagged; unrecognized/.partial do not count", () => {
  const dir9 = backupsFixture(9, ["notes.txt", "paperclip-20261201-010101.sql.gz.partial"]);
  const ok = checkBackupsGrowth({ config: { ...CONFIG, BACKUPS_DIR: dir9 }, sizeFn: () => 1 });
  assert.equal(ok.recognizedCount, 9);
  assert.equal(ok.maxCount, 9);
  assert.equal(ok.tooMany, false);
  assert.equal(ok.tooBig, false);
  const dir10 = backupsFixture(10);
  const many = checkBackupsGrowth({ config: { ...CONFIG, BACKUPS_DIR: dir10 }, sizeFn: () => 1 });
  assert.equal(many.recognizedCount, 10);
  assert.equal(many.tooMany, true);
  rmSync(dir9, { recursive: true }); rmSync(dir10, { recursive: true });
});

test("backups growth: total size > 14 GB flagged, exactly 14 GB is not", () => {
  const dir = backupsFixture(3);
  const cfg = { ...CONFIG, BACKUPS_DIR: dir };
  assert.equal(checkBackupsGrowth({ config: cfg, sizeFn: () => 14 * GB }).tooBig, false);
  const big = checkBackupsGrowth({ config: cfg, sizeFn: () => 14 * GB + 1 });
  assert.equal(big.tooBig, true);
  assert.equal(big.tooMany, false);
  rmSync(dir, { recursive: true });
});

test("root fs rise: >= 5 points in 24 h flagged; 4 not; old samples ignored; no sample not flagged", () => {
  const now = Date.parse("2026-12-17T02:00:00Z");
  const h = (hoursAgo) => new Date(now - hoursAgo * 3600e3).toISOString();
  const s = (hoursAgo, usePercent) => ({ ts: h(hoursAgo), usePercent });
  assert.equal(checkRootDiskRise({ usePercent: 82, nowMs: now, samples: [s(23, 77), s(10, 80)] }).flagged, true);
  const r = checkRootDiskRise({ usePercent: 82, nowMs: now, samples: [s(23, 77), s(10, 80)] });
  assert.equal(r.risePoints, 5);
  assert.equal(r.baselinePercent, 77);
  assert.equal(checkRootDiskRise({ usePercent: 82, nowMs: now, samples: [s(23, 78)] }).flagged, false);
  assert.equal(checkRootDiskRise({ usePercent: 82, nowMs: now, samples: [s(30, 60)] }).flagged, false, "sample older than 24 h is outside the window");
  assert.equal(checkRootDiskRise({ usePercent: 82, nowMs: now, samples: [] }).flagged, false);
  assert.equal(checkRootDiskRise({ usePercent: null, nowMs: now, samples: [s(5, 10)] }).flagged, false);
  assert.equal(checkRootDiskRise({ usePercent: 70, nowMs: now, samples: [s(5, 80)] }).flagged, false, "a fall is not a rise");
});

test("disk samples: record, trim to 3 d, seed from last-run.json, survive a corrupt file", () => {
  const state = mkdtempSync(path.join(os.tmpdir(), "janitor-state-"));
  const cfg = { ...CONFIG, STATE_DIR: state };
  const now = Date.parse("2026-12-17T02:00:00Z");
  assert.deepEqual(loadDiskSamples(cfg), []);
  writeFileSync(path.join(state, "last-run.json"), JSON.stringify({ timestamp: "2026-12-16T02:00:05.000Z", diskAlarm: { usePercent: 80, measuredAt: "2026-12-16T02:00:05.000Z" } }));
  assert.deepEqual(loadDiskSamples(cfg), [{ ts: "2026-12-16T02:00:05.000Z", usePercent: 80 }]);
  assert.equal(checkRootDiskRise({ usePercent: 85, nowMs: now, samples: loadDiskSamples(cfg) }).flagged, true, "last-run.json seeds the baseline");
  writeFileSync(path.join(state, cfg.REFILL_SAMPLES_FILE), JSON.stringify([{ ts: "2026-12-10T00:00:00Z", usePercent: 50 }, { ts: "2026-12-16T20:00:00Z", usePercent: 81 }]));
  assert.equal(recordDiskSample(cfg, now, 82), true);
  const saved = JSON.parse(readFileSync(path.join(state, cfg.REFILL_SAMPLES_FILE), "utf8"));
  assert.ok(!saved.some((x) => x.ts.startsWith("2026-12-10")), "older than 3 d dropped");
  assert.equal(saved[saved.length - 1].usePercent, 82);
  assert.equal(recordDiskSample(cfg, now, null), false);
  writeFileSync(path.join(state, cfg.REFILL_SAMPLES_FILE), "{not json");
  assert.doesNotThrow(() => loadDiskSamples(cfg));
  assert.equal(recordDiskSample(cfg, now, 83), true);
  rmSync(state, { recursive: true });
});

test("runRefillWatch: combines all three checks, states nothing is deleted, deletes nothing", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "janitor-rw-"));
  const work = path.join(root, "work"); mkdirSync(path.join(work, "pgdata-scratch"), { recursive: true });
  const dir = backupsFixture(10);
  const cfg = { ...CONFIG, REFILL_WORK_DIR: work, BACKUPS_DIR: dir, STATE_DIR: path.join(root, "state") };
  const now = Date.now();
  const summary = {};
  const rw = runRefillWatch(summary, {
    nowMs: now, config: cfg, usePercent: 90,
    samples: [{ ts: new Date(now - 20 * 3600e3).toISOString(), usePercent: 80 }],
    sizeFn: (p) => (p.endsWith("pgdata-scratch") ? 6 * GB : 15 * GB),
    mtimeFn: () => now - 5 * DAY,
  });
  assert.equal(summary.refillWatch, rw);
  assert.equal(rw.reportOnly, true);
  assert.equal(rw.nothingDeleted, true);
  assert.equal(rw.findings.length, 4);
  assert.match(rw.findings[0], /~\/work\/pgdata-scratch: 6\.00GB, untouched 5d/);
  assert.ok(rw.findings.some((f) => /10 recognized dumps \(max 9\)/.test(f)));
  assert.ok(rw.findings.some((f) => /15\.00GB \(max 14\.00GB\)/.test(f)));
  assert.ok(rw.findings.some((f) => /rose 10 points/.test(f)));
  assert.equal(readdirSync(dir).length, 10, "no backup deleted");
  assert.ok(existsSync(path.join(work, "pgdata-scratch")), "no work dir deleted");
  assert.match(refillIssueBody(rw), /REPORT-ONLY\. Nothing was deleted/);
  const clean = runRefillWatch({}, { nowMs: now, config: { ...cfg, BACKUPS_DIR: backupsFixture(2) }, usePercent: 80, samples: [], sizeFn: () => 1, mtimeFn: () => now });
  assert.deepEqual(clean.findings, []);
  rmSync(root, { recursive: true }); rmSync(dir, { recursive: true });
});

function fakeFetch(existing) {
  const calls = [];
  const impl = async (url, opts = {}) => {
    calls.push({ url, method: opts.method || "GET", body: opts.body ? JSON.parse(opts.body) : null });
    const ok = (j) => ({ ok: true, status: 200, json: async () => j });
    if ((opts.method || "GET") === "GET" && url.includes("/comments")) return ok([]);
    if ((opts.method || "GET") === "GET") return ok(existing ? [existing] : []);
    return ok({ identifier: "PLA-1", id: "i1" });
  };
  return { impl, calls };
}

test("filing: refill watch reuses the alarm path with its own marker; the alarm itself is unchanged", async () => {
  const cred = { apiBase: "http://x", token: "t" };
  const f = fakeFetch(null);
  const r = await fileDiskAlarmIssue({ usePercent: 80, threshold: 85, companyId: "c", credential: cred, fetchImpl: f.impl, marker: CONFIG.REFILL_ISSUE_TITLE_MARKER, title: "[host-disk-refill-watch] t", description: "d", dailyBody: "b", priority: "medium" });
  assert.equal(r.created, true);
  const post = f.calls.find((c) => c.method === "POST");
  assert.equal(post.body.title, "[host-disk-refill-watch] t");
  assert.equal(post.body.priority, "medium");
  assert.ok(f.calls[0].url.includes(encodeURIComponent("[host-disk-refill-watch]")));
  // existing open refill issue: one daily comment with the findings body
  const f2 = fakeFetch({ id: "i9", identifier: "PLA-9", title: "[host-disk-refill-watch] x", status: "todo", assigneeAgentId: "a" });
  const r2 = await fileDiskAlarmIssue({ usePercent: 80, threshold: 85, companyId: "c", credential: cred, fetchImpl: f2.impl, marker: CONFIG.REFILL_ISSUE_TITLE_MARKER, dailyBody: "FINDINGS", nowMs: Date.UTC(2026, 11, 17) });
  assert.equal(r2.created, false);
  assert.equal(r2.commented, true);
  assert.match(f2.calls.find((c) => c.method === "POST").body.body, /^FINDINGS\n<!-- host-disk-janitor:daily-bump 2026-12-17 -->$/);
  // default (alarm) call shape
  const f3 = fakeFetch(null);
  await fileDiskAlarmIssue({ usePercent: 91, threshold: 85, companyId: "c", credential: cred, fetchImpl: f3.impl });
  const p3 = f3.calls.find((c) => c.method === "POST").body;
  assert.equal(p3.title, "[host-disk-alarm] host disk usage at 91% (threshold 85%)");
  assert.equal(p3.priority, "high");
});

test("work dirs: a du that times out (size null) is listed as unsized, not flagged", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "janitor-work3-"));
  mkdirSync(path.join(root, "huge-tree")); mkdirSync(path.join(root, "big"));
  const r = checkWorkDirsOverBudget({
    workDir: root, nowMs: Date.now(), config: CONFIG,
    sizeFn: (p) => (p.endsWith("huge-tree") ? null : 9 * GB),
    mtimeFn: () => 0,
  });
  assert.deepEqual(r.unsized, ["huge-tree"]);
  assert.deepEqual(r.findings.map((f) => f.name), ["big"]);
  rmSync(root, { recursive: true });
});

test("boundedDuBytes: niced du returns the tree size; missing dir gives null", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "janitor-du-"));
  writeFileSync(path.join(dir, "blob"), Buffer.alloc(200 * 1024));
  const n = boundedDuBytes(dir, 60000);
  assert.ok(n >= 200 * 1024 && n < 1024 * 1024, `size ${n}`);
  assert.equal(boundedDuBytes(path.join(dir, "missing"), 60000), null);
  rmSync(dir, { recursive: true });
});

test("PLA-14801: last-run.json seeds the baseline only from the measurement time, never from the run start", () => {
  const state = mkdtempSync(path.join(os.tmpdir(), "janitor-state-"));
  const cfg = { ...CONFIG, STATE_DIR: state };
  // run started 02:00, df was read 02:40: the seed must carry 02:40
  writeFileSync(path.join(state, "last-run.json"), JSON.stringify({ timestamp: "2026-12-16T02:00:00.000Z", diskAlarm: { usePercent: 80, measuredAt: "2026-12-16T02:40:00.000Z" } }));
  assert.deepEqual(loadDiskSamples(cfg), [{ ts: "2026-12-16T02:40:00.000Z", usePercent: 80 }]);
  // no recorded measurement time (older file, or df failed): no seed at all
  writeFileSync(path.join(state, "last-run.json"), JSON.stringify({ timestamp: "2026-12-16T02:00:00.000Z", diskAlarm: { usePercent: 80 } }));
  assert.deepEqual(loadDiskSamples(cfg), []);
  writeFileSync(path.join(state, "last-run.json"), JSON.stringify({ timestamp: "2026-12-16T02:00:00.000Z", diskAlarm: { usePercent: 80, measuredAt: "not a date" } }));
  assert.deepEqual(loadDiskSamples(cfg), []);
  writeFileSync(path.join(state, "last-run.json"), JSON.stringify({ timestamp: "2026-12-16T02:00:00.000Z", diskAlarm: { usePercent: null, measuredAt: null } }));
  assert.deepEqual(loadDiskSamples(cfg), []);
  rmSync(state, { recursive: true });
});

test("PLA-14801: one refill issue per UTC day even when it was closed; next day files again", async () => {
  const state = mkdtempSync(path.join(os.tmpdir(), "janitor-state-"));
  const cfg = { ...CONFIG, STATE_DIR: state };
  const cred = { apiBase: "http://x", token: "t" };
  const args = (f, nowMs) => ({ usePercent: 80, threshold: 85, companyId: "c", credential: cred, fetchImpl: f.impl, config: cfg, nowMs, marker: CONFIG.REFILL_ISSUE_TITLE_MARKER, title: "[host-disk-refill-watch] t", description: "d", dailyBody: "b", priority: "medium", receiptFile: CONFIG.REFILL_ISSUE_RECEIPT_FILE });
  const morning = Date.UTC(2026, 11, 17, 8);
  const f1 = fakeFetch(null);
  const r1 = await fileDiskAlarmIssue(args(f1, morning));
  assert.equal(r1.created, true);
  assert.equal(JSON.parse(readFileSync(path.join(state, CONFIG.REFILL_ISSUE_RECEIPT_FILE), "utf8")).day, "2026-12-17");
  // the issue is closed; the open-issue search returns nothing; same UTC day rerun
  const f2 = fakeFetch(null);
  const r2 = await fileDiskAlarmIssue(args(f2, Date.UTC(2026, 11, 17, 20)));
  assert.equal(r2.created, false);
  assert.match(r2.reason, /already filed today/);
  assert.equal(r2.identifier, "PLA-1");
  assert.equal(f2.calls.filter((c) => c.method === "POST").length, 0, "no second issue");
  // next UTC day: files again and the receipt moves
  const f3 = fakeFetch(null);
  const r3 = await fileDiskAlarmIssue(args(f3, Date.UTC(2026, 11, 18, 0, 1)));
  assert.equal(r3.created, true);
  assert.equal(JSON.parse(readFileSync(path.join(state, CONFIG.REFILL_ISSUE_RECEIPT_FILE), "utf8")).day, "2026-12-18");
  rmSync(state, { recursive: true });
});

test("PLA-14801: a failed create writes no receipt; a corrupt receipt does not block filing; the alarm path has no receipt", async () => {
  const state = mkdtempSync(path.join(os.tmpdir(), "janitor-state-"));
  const cfg = { ...CONFIG, STATE_DIR: state };
  const cred = { apiBase: "http://x", token: "t" };
  const now = Date.UTC(2026, 11, 17, 8);
  const failing = { impl: async (url, opts = {}) => ((opts.method || "GET") === "POST" ? { ok: false, status: 500, json: async () => ({}) } : { ok: true, status: 200, json: async () => [] }) };
  const rf = await fileDiskAlarmIssue({ usePercent: 80, threshold: 85, companyId: "c", credential: cred, fetchImpl: failing.impl, config: cfg, nowMs: now, marker: CONFIG.REFILL_ISSUE_TITLE_MARKER, receiptFile: CONFIG.REFILL_ISSUE_RECEIPT_FILE });
  assert.equal(rf.created, false);
  assert.equal(existsSync(path.join(state, CONFIG.REFILL_ISSUE_RECEIPT_FILE)), false, "no receipt after a failed create");
  writeFileSync(path.join(state, CONFIG.REFILL_ISSUE_RECEIPT_FILE), "{not json");
  const f = fakeFetch(null);
  const ok = await fileDiskAlarmIssue({ usePercent: 80, threshold: 85, companyId: "c", credential: cred, fetchImpl: f.impl, config: cfg, nowMs: now, marker: CONFIG.REFILL_ISSUE_TITLE_MARKER, receiptFile: CONFIG.REFILL_ISSUE_RECEIPT_FILE });
  assert.equal(ok.created, true);
  rmSync(path.join(state, CONFIG.REFILL_ISSUE_RECEIPT_FILE));
  const fa = fakeFetch(null);
  await fileDiskAlarmIssue({ usePercent: 91, threshold: 85, companyId: "c", credential: cred, fetchImpl: fa.impl, config: cfg, nowMs: now });
  assert.equal(existsSync(path.join(state, CONFIG.REFILL_ISSUE_RECEIPT_FILE)), false, "disk alarm path writes no receipt");
  rmSync(state, { recursive: true });
});

test("PLA-14801: the rise window ends at the measurement time, not at the run start", () => {
  const cfg = { ...CONFIG, STATE_DIR: mkdtempSync(path.join(os.tmpdir(), "janitor-state-")) };
  const runStart = Date.parse("2026-12-17T02:00:00Z");
  const measured = Date.parse("2026-12-17T02:40:00Z");
  // the one previous sample (Dec 16 02:30) is inside 24 h of the run start but older than 24 h at the later reading
  const samples = [{ ts: "2026-12-16T02:30:00Z", usePercent: 70 }];
  const bySummary = {};
  const viaRunStart = runRefillWatch(bySummary, { nowMs: runStart, usePercent: 80, samples, config: cfg, sizeFn: () => 0, mtimeFn: () => runStart });
  assert.equal(viaRunStart.diskRise.flagged, true, "sanity: inside the window from the run start");
  const late = runRefillWatch({}, { nowMs: runStart, measuredAtMs: measured + 60 * 60e3, usePercent: 80, samples, config: cfg, sizeFn: () => 0, mtimeFn: () => runStart });
  assert.equal(late.diskRise.flagged, false, "the window follows measuredAtMs: the 02:30 sample is older than 24 h at 03:40");
  rmSync(cfg.STATE_DIR, { recursive: true });
});

test("PLA-14801: the creation receipt carries the day of the call, so a run that crosses midnight is not mis-dated", async () => {
  const state = mkdtempSync(path.join(os.tmpdir(), "janitor-state-"));
  const cfg = { ...CONFIG, STATE_DIR: state };
  const cred = { apiBase: "http://x", token: "t" };
  const f = fakeFetch(null);
  // the caller passes the time of the filing call (the day after the run start)
  await fileDiskAlarmIssue({ usePercent: 80, threshold: 85, companyId: "c", credential: cred, fetchImpl: f.impl, config: cfg, nowMs: Date.UTC(2026, 11, 18, 0, 20), marker: CONFIG.REFILL_ISSUE_TITLE_MARKER, receiptFile: CONFIG.REFILL_ISSUE_RECEIPT_FILE });
  assert.equal(JSON.parse(readFileSync(path.join(state, CONFIG.REFILL_ISSUE_RECEIPT_FILE), "utf8")).day, "2026-12-18");
  const src = readFileSync(new URL("./host-disk-janitor.mjs", import.meta.url), "utf8");
  assert.match(src, /nowMs: Date\.now\(\),\n\s+config,\n\s+marker: config\.REFILL_ISSUE_TITLE_MARKER/, "run() passes the filing time, not the run start, to the refill filing");
  rmSync(state, { recursive: true });
});
