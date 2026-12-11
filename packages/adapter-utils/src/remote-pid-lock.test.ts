import { spawn } from "node:child_process";
import { chmod, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildRemotePidLockAcquireScript, buildRemotePidLockCleanupScript } from "./remote-pid-lock.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

// Each holder waits for a start file, takes the lock, then claims a critical-section marker with
// an exclusive create. A second holder inside the section fails the claim and exits 9.
const holderScript = [
  "set -eu",
  'lock_dir="$1"; crit="$2"; go="$3"',
  'while [ ! -e "$go" ]; do :; done',
  ...buildRemotePidLockAcquireScript('"$lock_dir"', "Timed out acquiring test lock."),
  ...buildRemotePidLockCleanupScript('"$lock_dir"', ['rm -f "$crit"']),
  'if ! ( set -C; : > "$crit" ) 2>/dev/null; then echo OVERLAP >&2; exit 9; fi',
  "sleep 0.05",
].join("\n");

interface HolderResult { code: number | null; stderr: string }

async function runHolders(count: number, options: { shimMkdir?: boolean } = {}): Promise<HolderResult[]> {
  const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-pid-lock-"));
  roots.push(root);
  const env = { ...process.env };
  if (options.shimMkdir) {
    // A mkdir whose exit status says "success" for a directory that already exists. Some coreutils
    // builds behave like this under simultaneous calls, so a lock must not trust the status alone.
    const shimDir = path.join(root, "shim");
    await mkdir(shimDir);
    await writeFile(path.join(shimDir, "mkdir"), '#!/bin/sh\ncommand -p mkdir "$@" 2>/dev/null\nfor last; do :; done\n[ -d "$last" ]\n');
    await chmod(path.join(shimDir, "mkdir"), 0o755);
    env.PATH = `${shimDir}:${process.env.PATH ?? "/usr/bin:/bin"}`;
  }
  const args = ["-c", holderScript, "sh", path.join(root, "lock"), path.join(root, "crit"), path.join(root, "go")];
  const holders = Array.from({ length: count }, () => new Promise<HolderResult>((resolve) => {
    const child = spawn("sh", args, { env });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.on("close", (code) => resolve({ code, stderr }));
  }));
  await new Promise((resolve) => setTimeout(resolve, 60));
  await writeFile(path.join(root, "go"), "");
  return await Promise.all(holders);
}

describe("remote pid lock", () => {
  it("keeps holders exclusive when mkdir reports success for an existing directory", async () => {
    for (let trial = 0; trial < 10; trial += 1) {
      const results = await runHolders(4, { shimMkdir: true });
      expect(results.map((result) => result.stderr.trim()).filter(Boolean), `trial ${trial}`).toEqual([]);
      expect(results.map((result) => result.code), `trial ${trial}`).toEqual([0, 0, 0, 0]);
    }
  }, 60_000);

  it("keeps simultaneous holders exclusive with the host mkdir", async () => {
    for (let trial = 0; trial < 40; trial += 1) {
      const results = await runHolders(3);
      expect(results.map((result) => result.stderr.trim()).filter(Boolean), `trial ${trial}`).toEqual([]);
      expect(results.map((result) => result.code), `trial ${trial}`).toEqual([0, 0, 0]);
    }
  }, 120_000);

  it("reclaims a lock left by a holder that no longer runs", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-pid-lock-"));
    roots.push(root);
    const dead = await new Promise<string>((resolve) => {
      const child = spawn("sh", ["-c", "echo $$"]);
      let out = "";
      child.stdout.on("data", (chunk) => { out += String(chunk); });
      child.on("close", () => resolve(out.trim()));
    });
    await mkdir(path.join(root, "lock"));
    await writeFile(path.join(root, "lock", "pid"), `${dead}\n`);
    await writeFile(path.join(root, "go"), "");
    const result = await new Promise<HolderResult>((resolve) => {
      const child = spawn("sh", ["-c", holderScript, "sh", path.join(root, "lock"), path.join(root, "crit"), path.join(root, "go")]);
      let stderr = "";
      child.stderr.on("data", (chunk) => { stderr += String(chunk); });
      child.on("close", (code) => resolve({ code, stderr }));
    });
    expect(result).toEqual({ code: 0, stderr: "" });
  }, 20_000);
});
