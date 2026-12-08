import { describe, expect, it } from "vitest";
import { parseRunArgs } from "../../src/runner/args.js";
import { applyOverrides, loadVariant } from "../../src/variants/load.js";

const base = ["--variant", "bash-only", "--model", "ollama-local/gemma4:12b", "--task", "smoke"];

describe("parseRunArgs (Finding 8)", () => {
  it("--compaction alone overrides only the variant's compaction, keeping its context mode", () => {
    const { spec } = parseRunArgs([...base, "--compaction", "false"]);
    expect(spec.overrides?.context).toEqual({ compaction: false });
    expect(applyOverrides(loadVariant("bash-only"), spec.overrides!).context).toEqual({ mode: "pi", compaction: false });
    expect(applyOverrides(loadVariant("freehand"), { context: { compaction: true } }).context).toEqual({ mode: "self-managed", compaction: true });
  });
  it("--context with --compaction sets both; --context alone takes the mode's default compaction", () => {
    expect(parseRunArgs([...base, "--context", "self-managed", "--compaction", "true"]).spec.overrides?.context).toEqual({ mode: "self-managed", compaction: true });
    expect(applyOverrides(loadVariant("bash-only"), parseRunArgs([...base, "--context", "self-managed"]).spec.overrides!).context)
      .toEqual({ mode: "self-managed", compaction: false });
  });
  it("parses numeric limits and repeats", () => {
    const { spec, repeats } = parseRunArgs([...base, "--max-turns", "40", "--max-cost", "1.5", "--max-minutes", "10", "--repeats", "3"]);
    expect(spec.overrides?.limits).toEqual({ maxTurns: 40, maxCostUsd: 1.5, maxMinutes: 10 });
    expect(repeats).toBe(3);
    expect(spec.repeat).toBe(3);
  });
  it.each([
    [["--max-turns", "abc"], "--max-turns must be a positive integer"],
    [["--max-turns", "2.5"], "--max-turns must be a positive integer"],
    [["--max-cost", "x"], "--max-cost must be a positive number"],
    [["--max-minutes=-1"], "--max-minutes must be a positive number"],
    [["--max-minutes", "0"], "--max-minutes must be a positive number"],
    [["--repeats", "0"], "--repeats must be a positive integer"],
    [["--compaction", "off"], "--compaction must be true or false"],
    [["--context", "freehand"], "--context must be pi or self-managed"],
  ])("rejects %j", (extra, msg) => {
    expect(() => parseRunArgs([...base, ...extra])).toThrow(msg);
  });
  it("requires variant, model and task", () => {
    expect(() => parseRunArgs(["--variant", "x"])).toThrow("--variant, --model and --task are required");
  });
});

describe("parseRunArgs --isolation", () => {
  it("sets the run's isolation", () => {
    expect(parseRunArgs([...base, "--isolation", "docker"]).spec.isolation).toBe("docker");
    expect(parseRunArgs(base).spec.isolation).toBeUndefined();
  });
  it("rejects other values", () => {
    expect(() => parseRunArgs([...base, "--isolation", "vm"])).toThrow("--isolation must be host or docker");
  });
});
