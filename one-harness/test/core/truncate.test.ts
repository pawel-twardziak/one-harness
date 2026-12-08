import { describe, it, expect } from "vitest";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { truncateMiddle, truncateHeadTailLines, saveFullOutput } from "../../src/core/truncate.js";

describe("truncateMiddle", () => {
  it("truncates with path", () => {
    expect(truncateMiddle("a".repeat(100), 10, "/x/out.txt")).toBe(
      "aaaaa\n…[90 chars truncated; full output: /x/out.txt]…\naaaaa",
    );
  });
  it("truncates without path", () => {
    expect(truncateMiddle("a".repeat(100), 10)).toBe("aaaaa\n…[90 chars truncated]…\naaaaa");
  });
  it("odd limit keeps floor(l/2) head and rest as tail", () => {
    expect(truncateMiddle("0123456789abcdefghij", 11)).toBe("01234\n…[9 chars truncated]…\nefghij");
  });
  it("leaves short text", () => {
    expect(truncateMiddle("abc", 10)).toBe("abc");
  });
});

describe("truncateHeadTailLines", () => {
  const lines = (n: number) => Array.from({ length: n }, (_, i) => `l${i + 1}`);
  it("cuts 1000 lines to 400+marker+400", () => {
    const out = truncateHeadTailLines(lines(1000).join("\n"), 400, 400, "/x/f.txt").split("\n");
    expect(out).toHaveLength(801);
    expect(out[0]).toBe("l1");
    expect(out[399]).toBe("l400");
    expect(out[400]).toContain("200");
    expect(out[400]).toContain("/x/f.txt");
    expect(out[401]).toBe("l601");
    expect(out[800]).toBe("l1000");
  });
  it("keeps 800 lines", () => {
    const t = lines(800).join("\n");
    expect(truncateHeadTailLines(t)).toBe(t);
  });
});

describe("saveFullOutput", () => {
  it("writes file and returns path", () => {
    const dir = mkdtempSync(join(tmpdir(), "oh-"));
    const p = saveFullOutput(dir, "bash", "hello");
    expect(readFileSync(p, "utf8")).toBe("hello");
  });
});
