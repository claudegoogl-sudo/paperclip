import { describe, expect, it } from "vitest";
import { unescapeEqualsSigns } from "./equals-markdown";

const unchanged = (value: string) => expect(unescapeEqualsSigns(value)).toBe(value);

describe("unescapeEqualsSigns", () => {
  it("restores `=` the person typed in commands, assignments and arrows", () => {
    expect(unescapeEqualsSigns("Run node -e 'const fs\\=require(\"fs\");x.map(a\\=>a)'"))
      .toBe("Run node -e 'const fs=require(\"fs\");x.map(a=>a)'");
    expect(unescapeEqualsSigns("Set KEY\\=value and a \\= b")).toBe("Set KEY=value and a = b");
    expect(unescapeEqualsSigns("strict x \\=\\=\\= y and x!\\=\\=\\=y")).toBe("strict x === y and x!===y");
    expect(unescapeEqualsSigns("compare a \\=\\= b")).toBe("compare a == b");
    expect(unescapeEqualsSigns("> quoted a\\=b\n\n- listed c\\=d")).toBe("> quoted a=b\n\n- listed c=d");
  });

  it("keeps `==` escaped wherever it could open or close a highlight", () => {
    for (const value of [
      "\\=\\=highlight\\=\\=",
      "a\\=\\=b",
      // `!==` before a letter can open a highlight, so it stays escaped.
      "x!\\=\\=y",
      // A line of `=` under text is a heading underline.
      "Title\n\\=\\=\\=",
      "Title\n\\=",
      "> Title\n> \\=\\=",
      "- item\n  \\=",
      // The exporter escapes a leading `>` too; it still starts the line.
      "\\> Title\n\\> \\=\\=\\=",
      "\\> Title\n\\> \\=\\=  ",
      "say \\=\\=this",
      "that\\=\\= now",
      "a\\\\=b",
    ]) unchanged(value);
  });

  it("keeps every code span and code block byte-identical", () => {
    for (const value of [
      "Use `a\\=b` literally",
      "```\nconst a\\=1\n```",
      "    indented a\\=b",
      "> ```\n> a\\=b\n> ```",
      "<span title=\"a\\=b\">x</span>",
    ]) unchanged(value);
    expect(unescapeEqualsSigns("prose a\\=b and `code a\\=b`")).toBe("prose a=b and `code a\\=b`");
    // Pairs cut off by a code span do not see whitespace at the chunk edge.
    unchanged("x \\=\\=`code`\\=\\= y");
  });

  it("keeps an escape after an escaped backslash and removes it after an odd run", () => {
    // `\\\=` is an escaped backslash followed by an escaped `=`; only the `=` escape goes.
    expect(unescapeEqualsSigns("a\\\\\\=b")).toBe("a\\\\=b");
    unchanged("a\\\\=b");
  });

  it("stays linear on one long line with many assignments", () => {
    // Compare how the time grows with the input instead of a fixed wall-clock limit:
    // a fixed limit fails when the CPU is starved (1140 ms vs 1000 ms in PLA-13728),
    // while a quadratic rewrite still shows a ~16x time for 4x the input. Take the
    // fastest of a few runs per size so one load spike cannot decide the result.
    const lineOf = (count: number) => Array.from({ length: count }, (_, index) => `k${index}\\=v`).join(" ");
    const bestOf = (line: string, runs = 3) => {
      let best = Number.POSITIVE_INFINITY;
      for (let run = 0; run < runs; run += 1) {
        const started = performance.now();
        const result = unescapeEqualsSigns(line);
        best = Math.min(best, performance.now() - started);
        expect(result).toBe(line.replaceAll("\\=", "="));
      }
      return best;
    };
    const small = lineOf(10_000);
    const large = lineOf(40_000);
    unescapeEqualsSigns(small); // warm up the JIT before timing
    const smallMs = bestOf(small);
    const largeMs = bestOf(large);
    // Linear is ~4x, quadratic ~16x; 8x plus a 25 ms floor for timer noise sits between.
    expect(largeMs).toBeLessThan(smallMs * 8 + 25);
  });

  it("leaves text without escaped equals untouched", () => {
    unchanged("plain a=b");
    unchanged("");
  });
});
