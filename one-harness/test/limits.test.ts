import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import limitsExtension, { checkLimits } from "../src/limits/limits.js";

describe("checkLimits", () => {
  it("returns max_turns when turns reach the limit", () => {
    expect(checkLimits({ turns: 200, costUsd: 0, elapsedMin: 1 }, { maxTurns: 200 })).toEqual({ reason: "max_turns", value: 200 });
  });
  it("returns max_cost and max_minutes", () => {
    expect(checkLimits({ turns: 1, costUsd: 2.5, elapsedMin: 1 }, { maxCostUsd: 2 })).toEqual({ reason: "max_cost", value: 2 });
    expect(checkLimits({ turns: 1, costUsd: 0, elapsedMin: 31 }, { maxMinutes: 30 })).toEqual({ reason: "max_minutes", value: 30 });
  });
  it("returns null below limits or with none set", () => {
    expect(checkLimits({ turns: 199, costUsd: 1, elapsedMin: 1 }, { maxTurns: 200, maxCostUsd: 2, maxMinutes: 30 })).toBeNull();
    expect(checkLimits({ turns: 999, costUsd: 999, elapsedMin: 999 }, {})).toBeNull();
  });
});

/** Loads the extension against a fake pi with the given effective limits; returns its handlers and what it did. */
function load(limits: object, variantLimits: object = {}) {
  const dir = mkdtempSync(join(tmpdir(), "oh-limits-"));
  const cfgFile = join(dir, "run-config.json");
  writeFileSync(cfgFile, JSON.stringify({
    runId: "t", runDir: dir, workspaceDir: dir, artifactsDir: join(dir, "artifacts"), ctxDir: dir,
    variant: { name: "v", source: "", deviations: [], tools: ["bash"], prompt: "pi-default", context: { mode: "pi" }, settings: {}, limits: variantLimits },
    model: { provider: "", id: "" }, limits, taskName: "t", piEntry: "",
  }));
  process.env.ONE_HARNESS_RUN_CONFIG = cfgFile;
  const handlers = new Map<string, (e: unknown, ctx: unknown) => unknown>();
  limitsExtension({ on: (name: string, fn: (e: unknown, ctx: unknown) => unknown) => handlers.set(name, fn) } as never);
  let aborts = 0;
  const ctx = { abort: () => { aborts++; } };
  const assistant = (cost: number) => ({ role: "assistant", usage: { cost: { total: cost } } });
  return {
    turn: (cost: number, toolResults: number) =>
      handlers.get("turn_end")!({ type: "turn_end", message: assistant(cost), toolResults: Array.from({ length: toolResults }, () => ({ role: "toolResult" })) }, ctx),
    fire: (name: string, e: unknown) => handlers.get(name)?.(e, ctx),
    aborts: () => aborts,
    hit: () => (existsSync(join(dir, "artifacts", "limit.json")) ? JSON.parse(readFileSync(join(dir, "artifacts", "limit.json"), "utf8")) : null),
  };
}

describe("limits extension", () => {
  const saved = process.env.ONE_HARNESS_RUN_CONFIG;
  afterEach(() => { if (saved === undefined) delete process.env.ONE_HARNESS_RUN_CONFIG; else process.env.ONE_HARNESS_RUN_CONFIG = saved; });

  it("uses cfg.limits as given (the variant's own limits are already merged in by the runner)", () => {
    const x = load({ maxTurns: 200, maxMinutes: 30 }, { maxTurns: 200 });
    for (let i = 0; i < 160; i++) x.turn(0, 1);
    expect(x.hit()).toBeNull();
    expect(x.aborts()).toBe(0);
  });

  it("trips when the turn limit is reached on a turn that produced tool results", () => {
    const x = load({ maxTurns: 2 });
    x.turn(0, 1);
    expect(x.hit()).toBeNull();
    x.turn(0, 1);
    expect(x.hit()).toEqual({ reason: "max_turns", value: 2 });
    expect(x.aborts()).toBe(1);
  });

  it("does not trip on the final reply without tool calls: a run finishing exactly at the limit is completed", () => {
    const x = load({ maxTurns: 2, maxCostUsd: 1 });
    x.turn(0.4, 1);
    x.turn(0.7, 0); // second turn = limit, cost over the cap, but the run ends here anyway
    expect(x.hit()).toBeNull();
    expect(x.aborts()).toBe(0);
  });

  it("trips max_cost on a turn with tool results", () => {
    const x = load({ maxCostUsd: 1 });
    x.turn(0.6, 1);
    x.turn(0.6, 1);
    expect(x.hit()).toEqual({ reason: "max_cost", value: 1 });
  });
});

describe("limits extension: compaction cost", () => {
  const saved = process.env.ONE_HARNESS_RUN_CONFIG;
  afterEach(() => { if (saved === undefined) delete process.env.ONE_HARNESS_RUN_CONFIG; else process.env.ONE_HARNESS_RUN_CONFIG = saved; });
  it("counts the compaction summary's cost toward maxCostUsd", () => {
    const x = load({ maxCostUsd: 1 });
    x.turn(0.4, 1);
    x.fire("session_compact", { type: "session_compact", compactionEntry: { type: "compaction", usage: { cost: { total: 0.5 } } }, reason: "threshold", willRetry: false, fromExtension: false });
    x.turn(0.2, 1);
    expect(x.hit()).toEqual({ reason: "max_cost", value: 1 });
  });
  it("counts a branch summary's cost (session_tree) toward maxCostUsd", () => {
    const x = load({ maxCostUsd: 1 });
    x.fire("session_tree", { type: "session_tree", newLeafId: "a", oldLeafId: "b", summaryEntry: { type: "branch_summary", usage: { cost: { total: 0.9 } } } });
    x.turn(0.2, 1);
    expect(x.hit()).toEqual({ reason: "max_cost", value: 1 });
  });
});
