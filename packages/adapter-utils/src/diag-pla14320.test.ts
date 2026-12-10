import { execFileSync } from "node:child_process";
import { it, expect } from "vitest";
const sh = (c: string) => { try { return execFileSync("sh", ["-c", c], { encoding: "utf8", timeout: 5000 }).trim(); } catch (e) { return "ERR " + String(e).slice(0, 200); } };
it("diag-env", () => {
  const facts = [sh("command -v mkdir; ls -l $(command -v mkdir); (mkdir --version 2>&1 | head -2)"), sh("command -v mv; (mv --version 2>&1 | head -1)"), sh("command -v rm; (rm --version 2>&1 | head -1)"), sh("cat /etc/os-release | head -3")].join("\n");
  expect(facts).toBe("DIAG");
});
