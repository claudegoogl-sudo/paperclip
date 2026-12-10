import { execFile, execFileSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { it, expect } from "vitest";
import { githubBrokerEnvironment } from "./github-launcher.js";
import { prepareGitHubOperationLaunchers } from "./execution-target.js";

const exec = promisify(execFile);
const sh = (c: string) => { try { return execFileSync("sh", ["-c", c], { encoding: "utf8", timeout: 5000 }).trim(); } catch (e) { return "ERR " + String(e).slice(0, 200); } };

it("diag", async () => {
  const info = [
    sh("uname -a"), sh("ls -l /bin/sh"), sh("cat /proc/sys/kernel/pid_max"), sh("nproc"),
    sh("sh -c 'printf %s $$ > /tmp/pidd.$$; sleep 1 & p=$!; kill -0 $p && echo kill0-ok; kill -0 $$ && echo kill0-self-ok'"),
    sh("readlink /proc/self/ns/pid"), sh("df -T /tmp | tail -1"),
  ].join("\n");
  const traces: string[] = [];
  let failures = 0;
  const N = 12;
  for (let i = 0; i < N; i++) {
    const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-diag-"));
    const bin = path.join(root, "usr/bin");
    await mkdir(bin, { recursive: true });
    for (const cli of ["claude", "codex", "git", "gh"]) await writeFile(path.join(bin, cli), `#!/bin/sh\nprintf '%s\\n' '${cli} started'\n`, { mode: 0o700 });
    const remotePath = `${bin}:${path.dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`;
    let tag = 0;
    const iter: string[] = [];
    const execute = async (input: any) => {
      const me = ++tag;
      const stdin = typeof input.stdin === "string" ? input.stdin.replaceAll("'sh' -c", "'sh' -x -c").replaceAll("trap cleanup EXIT INT TERM", "trap cleanup EXIT INT TERM\necho \"+T$(date +%s%N | cut -c8-16) $$ INODES $(ls -di \"$remote_dir\" \"$lock_dir\" | tr '\\n' ' ')\" >&2") : input.stdin;
      const t0 = Date.now();
      try {
        const ex = exec(input.command, input.args ?? [], { cwd: input.cwd ?? root, env: { HOME: root, PATH: remotePath, PS4: "+T$(date +%s%N | cut -c8-16) $$ ", ...input.env }, timeout: 15000 });
        ex.child.stdin?.on("error", () => {});
        ex.child.stdin?.end(stdin ?? "");
        const r = await ex;
        iter.push(`#${i}/${me} ok ${Date.now() - t0}ms\n` + String(r.stderr));
        return { ...r, exitCode: 0, signal: null, timedOut: false, pid: null, startedAt: "" };
      } catch (error: any) {
        iter.push(`#${i}/${me} FAIL ${Date.now() - t0}ms\n` + String(error.stderr ?? ""));
        return { exitCode: error.code ?? 1, signal: null, timedOut: false, pid: null, startedAt: "", stdout: error.stdout ?? "", stderr: String(error.stderr ?? "").slice(-3000) };
      }
    };
    const runner = { allowConcurrentSyncOperations: true, execute };
    const target = { kind: "remote" as const, transport: "sandbox" as const, providerKey: "fixture", remoteCwd: root, runner };
    const input = { runId: "same-directory", target, cwd: root, env: githubBrokerEnvironment({ PATH: remotePath }, { url: "", token: "" }) } as any;
    const res = await Promise.allSettled([prepareGitHubOperationLaunchers(input), prepareGitHubOperationLaunchers(input)]);
    if (res.some((r) => r.status === "rejected")) { failures += 1; traces.push(iter.join("\n~~\n")); }
    await rm(root, { recursive: true, force: true });
  }
  const merged = (traces[0] ?? "").split("\n").filter((l: string) => /^\+T\d+ /.test(l) && !/hash_file\(\)|remote_(dir|upload)=|expected_sha|command -v|sha256sum|awk|return 0/.test(l)).sort().filter((l: string) => !/\.(git|gh|zsh\w*|bash\w*|profile)\b/.test(l.replace(/.*same-directory\//, "")) || /package\.json/.test(l)).slice(0, 70).map((l: string) => l.replaceAll(/\/tmp\/paperclip-diag-\w+\/\.paperclip-runtime\/paperclip-runner\/github\/same-directory/g, "$D")).join("\n");
  const failTraces = (traces[0] ?? "").split("\n").filter((l: string) => /^#\d+\/\d+ /.test(l)).join("\n") + "\n" + merged;
  expect(`failures=${failures}/${N}\n${info}\n${failTraces}`).toBe("DIAG");
}, 120000);

import { spawn } from "node:child_process";
import { writeFileSync, existsSync } from "node:fs";

async function race(variant: "A" | "B" | "C" | "D", trials: number) {
  let both = 0;
  for (let i = 0; i < trials; i++) {
    const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-race-"));
    const D = `${root}/a/b/dir`;
    if (variant !== "A") await mkdir(D, { recursive: true });
    const body = variant === "A" ? `mkdir -p ${D}; mkdir ${D}/L && echo WON`
      : variant === "B" ? `mkdir ${D}/L && echo WON`
      : variant === "C" ? `set -C; ( : > ${D}/F ) 2>/dev/null && echo WON`
      : `ln ${root}/src ${D}/H 2>/dev/null && echo WON`;
    writeFileSync(`${root}/src`, "x");
    const script = `while [ ! -e ${root}/go ]; do :; done; ${body}`;
    const outs: Promise<string>[] = [0, 1].map(() => new Promise((resolve) => {
      const c = spawn("sh", ["-c", script]);
      let o = ""; c.stdout.on("data", (d) => { o += d; }); c.on("close", () => resolve(o));
    }));
    await new Promise((r) => setTimeout(r, 60));
    writeFileSync(`${root}/go`, "");
    const res = await Promise.all(outs);
    if (res.filter((o) => o.includes("WON")).length === 2) both += 1;
    await rm(root, { recursive: true, force: true });
  }
  return both;
}

it("diag-race", async () => {
  const out: string[] = [];
  for (const v of ["A", "B", "C", "D"] as const) out.push(`${v}: double-win ${await race(v, 150)}/150`);
  expect(out.join("\n")).toBe("DIAG");
}, 280000);
