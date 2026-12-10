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
      const stdin = typeof input.stdin === "string" ? input.stdin.replaceAll("'sh' -c", "'sh' -x -c") : input.stdin;
      const t0 = Date.now();
      try {
        const ex = exec(input.command, input.args ?? [], { cwd: input.cwd ?? root, env: { HOME: root, PATH: remotePath, ...input.env }, timeout: 15000 });
        ex.child.stdin?.on("error", () => {});
        ex.child.stdin?.end(stdin ?? "");
        const r = await ex;
        iter.push(`#${i}/${me} ok ${Date.now() - t0}ms\n` + String(r.stderr).split("\n").filter((l: string) => /package.json|mv |kill|pid|rm -|mkdir/.test(l)).slice(0, 40).join("\n"));
        return { ...r, exitCode: 0, signal: null, timedOut: false, pid: null, startedAt: "" };
      } catch (error: any) {
        iter.push(`#${i}/${me} FAIL ${Date.now() - t0}ms\n` + String(error.stderr ?? "").split("\n").filter((l: string) => /package.json|mv |kill|pid|rm -|mkdir/.test(l)).slice(-40).join("\n"));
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
  const failTraces = traces.slice(0, 1).join("\n---\n");
  expect(`failures=${failures}/${N}\n${info}\n${failTraces}`).toBe("DIAG");
}, 120000);
