import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { computeMetrics, parseJsonl } from "../../src/runner/events.js";

const fixture = (n: string) => parseJsonl(readFileSync(join(import.meta.dirname, "../fixtures", n)));
const emptyDirs = () => {
  const d = mkdtempSync(join(tmpdir(), "oh-metrics-"));
  return { artifactsDir: d, ctxDir: d };
};

describe("parseJsonl", () => {
  it("splits on LF only, strips CR, keeps U+2028 inside a string, drops an incomplete last record", () => {
    const buf = Buffer.from('{"a":1}\r\n{"s":"x\u2028y"}\n{"b":2', "utf8");
    expect(parseJsonl(buf)).toEqual([{ a: 1 }, { s: "x\u2028y" }]);
  });
  it("keeps a final record that has its terminating newline and skips blank lines", () => {
    expect(parseJsonl(Buffer.from('{"a":1}\n\n{"b":2}\n'))).toEqual([{ a: 1 }, { b: 2 }]);
  });
});

describe("computeMetrics on a recorded run with three bash calls (events-bash-x3.jsonl, Pi 1.8.0, gemma4:12b)", () => {
  const m = computeMetrics(fixture("events-bash-x3.jsonl"), emptyDirs());
  it("counts turns and tool calls", () => {
    // 4 assistant message_end events (3 with stopReason toolUse + 1 stop)
    expect(m.modelCalls).toBe(4);
    // 3 tool_execution_end events, all bash
    expect(m.toolCalls).toBe(3);
    expect(m.toolCallsByName).toEqual({ bash: 3 });
    expect(m.bashCalls).toBe(3);
    // commands: "echo one", "echo two", "echo three" = 1 each
    expect(m.shellCommands).toBe(3);
  });
  it("sums tokens from message_end usage", () => {
    // input 705+802+828+31; output 81+15+15+3; cacheRead 0+0+0+823; totalTokens 786+817+843+857
    expect(m.inputTokens).toBe(2366);
    expect(m.outputTokens).toBe(114);
    expect(m.cacheReadTokens).toBe(823);
    expect(m.cacheWriteTokens).toBe(0);
    expect(m.totalTokens).toBe(3303);
    expect(m.costUsd).toBe(0);
    // per call input+cacheRead+cacheWrite: 705, 802, 828, 31+823=854
    expect(m.maxContextTokens).toBe(854);
    // tool_execution_end durationMs 95 + 92 + 78
    expect(m.toolTimeMs).toBe(265);
  });
  it("has no subagent usage or context edits when the files are missing", () => {
    expect(m.subagent).toEqual({ tokens: 0, costUsd: 0 });
    expect(m.contextEdits).toBe(0);
    expect(m.contextEditSizes).toEqual([]);
  });
});

describe("computeMetrics on a run with one chained bash command (events-bash-chained.jsonl)", () => {
  const m = computeMetrics(fixture("events-bash-chained.jsonl"), emptyDirs());
  it("counts shell commands inside one bash call", () => {
    // command: cd /tmp && echo a | wc -c; echo 'x;y' || true  -> cd, echo a, wc -c, echo 'x;y', true = 5
    expect(m.bashCalls).toBe(1);
    expect(m.shellCommands).toBe(5);
    expect(m.modelCalls).toBe(2);
    expect(m.toolCalls).toBe(1);
    // input 707+816; output 89+3; totalTokens 796+819; max context 816; tool time 216
    expect(m.inputTokens).toBe(1523);
    expect(m.outputTokens).toBe(92);
    expect(m.totalTokens).toBe(1615);
    expect(m.maxContextTokens).toBe(816);
    expect(m.toolTimeMs).toBe(216);
  });
});

const usage = (input: number, output: number, cost: number, cacheRead = 0, cacheWrite = 0) => ({
  input, output, cacheRead, cacheWrite, totalTokens: input + output + cacheRead + cacheWrite, cost: { total: cost, totalFromProvider: false },
});
const asst = (u: object) => ({ role: "assistant", content: [], usage: u });

describe("computeMetrics synthetic cases", () => {
  it("takes cost from message_end, not from cumulative message_update", () => {
    const events = [
      { type: "message_start", message: { role: "assistant" } },
      { type: "message_update", usage: usage(10, 1, 0.01) },
      { type: "message_update", usage: usage(10, 5, 0.02) },
      { type: "message_end", message: asst(usage(10, 7, 0.03)) },
      { type: "message_start", message: { role: "assistant" } },
      { type: "message_update", usage: usage(20, 2, 0.04) },
      { type: "message_end", message: asst(usage(20, 3, 0.05, 5, 2)) },
    ];
    const m = computeMetrics(events, emptyDirs());
    expect(m.costUsd).toBeCloseTo(0.08, 10); // 0.03 + 0.05
    expect(m.modelCalls).toBe(2);
    expect(m.inputTokens).toBe(30);
    expect(m.outputTokens).toBe(10);
    expect(m.cacheReadTokens).toBe(5);
    expect(m.cacheWriteTokens).toBe(2);
    expect(m.maxContextTokens).toBe(27); // 20+5+2
  });

  it("counts an interrupted assistant message from its last message_update usage", () => {
    const events = [
      { type: "message_start", message: { role: "assistant" } },
      { type: "message_update", usage: usage(10, 4, 0.02) },
    ];
    const m = computeMetrics(events, emptyDirs());
    expect(m.modelCalls).toBe(1);
    expect(m.outputTokens).toBe(4);
    expect(m.costUsd).toBeCloseTo(0.02, 10);
  });

  it("counts shell commands and bashCalls only for bash tool calls", () => {
    const ev = (id: string, name: string, args: object) => [
      { type: "tool_execution_start", toolCallId: id, toolName: name, args },
      { type: "tool_execution_end", toolCallId: id, toolName: name, durationMs: 1, isError: false, result: {} },
    ];
    const events = [
      ...ev("1", "bash", { command: "a && b" }),
      ...ev("2", "view_media", { command: "x && y && z" }),
      ...ev("3", "bash", {}),
    ];
    const m = computeMetrics(events, emptyDirs());
    expect(m.toolCalls).toBe(3);
    expect(m.toolCallsByName).toEqual({ bash: 2, view_media: 1 });
    expect(m.bashCalls).toBe(2);
    expect(m.shellCommands).toBe(2);
  });

  it("reads subagent usage and context edits from the files, skipping bad lines", () => {
    const artifactsDir = mkdtempSync(join(tmpdir(), "oh-art-"));
    const ctxDir = mkdtempSync(join(tmpdir(), "oh-ctx-"));
    mkdirSync(artifactsDir, { recursive: true });
    writeFileSync(join(artifactsDir, "subagent-usage.jsonl"), '{"tokens":100,"costUsd":0.5}\nnot json\n{"tokens":50,"costUsd":0.25}\n');
    writeFileSync(
      join(ctxDir, "edits.jsonl"),
      '{"turn":3,"itemsBefore":10,"itemsAfter":4,"bytesBefore":9000,"bytesAfter":3000,"tokensBefore":2000,"tokensAfterEst":700}\n' +
        '{"turn":6,"itemsBefore":8,"itemsAfter":3,"bytesBefore":8000,"bytesAfter":2000,"tokensBefore":1800,"tokensAfterEst":500}\n',
    );
    const m = computeMetrics([], { artifactsDir, ctxDir });
    expect(m.subagent).toEqual({ tokens: 150, costUsd: 0.75 });
    expect(m.totalTokens).toBe(150); // no parent events: totals are the subagent usage alone
    expect(m.costUsd).toBeCloseTo(0.75, 10);
    expect(m.contextEdits).toBe(2);
    expect(m.contextEditSizes).toEqual([{ before: 2000, after: 700 }, { before: 1800, after: 500 }]);
  });

  it("adds subagent usage to totals but keeps the input/output breakdown parent-only", () => {
    const artifactsDir = mkdtempSync(join(tmpdir(), "oh-art-"));
    writeFileSync(join(artifactsDir, "subagent-usage.jsonl"), '{"tokens":1000,"costUsd":0.5}' + String.fromCharCode(10));
    const events = [{ type: "message_end", message: asst(usage(10, 5, 0.25)) }];
    const m = computeMetrics(events, { artifactsDir, ctxDir: artifactsDir });
    expect(m.totalTokens).toBe(1015); // parent 10+5, plus subagent 1000
    expect(m.costUsd).toBeCloseTo(0.75, 10); // 0.25 + 0.5
    expect(m.inputTokens).toBe(10);
    expect(m.outputTokens).toBe(5);
    expect(m.subagent).toEqual({ tokens: 1000, costUsd: 0.5 });
  });

  it("ignores non-object events", () => {
    expect(computeMetrics([null, 5, "x", {}], emptyDirs()).modelCalls).toBe(0);
  });
});

describe("computeMetrics: aborted assistant messages", () => {
  const end = (stopReason: string, usage: object) => ({ type: "message_end", message: { role: "assistant", stopReason, usage } });
  const used = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { total: 0 } };
  const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } };
  it("does not count an aborted message with zero usage (Pi's synthetic message after ctx.abort())", () => {
    const m = computeMetrics([end("toolUse", used), end("aborted", zero)], emptyDirs());
    expect(m.modelCalls).toBe(1);
    expect(m.totalTokens).toBe(15);
  });
  it("counts an aborted message that carries usage (the request reached the provider)", () => {
    const m = computeMetrics([end("toolUse", used), end("aborted", used)], emptyDirs());
    expect(m.modelCalls).toBe(2);
    expect(m.totalTokens).toBe(30);
  });
  it("does not count an error message with zero usage (the request never reached the provider)", () => {
    const m = computeMetrics([end("toolUse", used), end("error", zero), end("error", {})], emptyDirs());
    expect(m.modelCalls).toBe(1);
    expect(m.totalTokens).toBe(15);
  });
  it("counts an error message that carries usage", () => {
    const m = computeMetrics([end("toolUse", used), end("error", used)], emptyDirs());
    expect(m.modelCalls).toBe(2);
  });
});

describe("computeMetrics: thinking level used", () => {
  const end = (thinkingLevel: string | undefined, stopReason = "toolUse", usage: object = { input: 10, output: 5, totalTokens: 15 }) =>
    ({ type: "message_end", message: { role: "assistant", stopReason, usage, ...(thinkingLevel ? { thinkingLevel } : {}) } });
  it("reads the level Pi recorded on the assistant messages of a recorded run", () => {
    expect(computeMetrics(fixture("events-bash-x3.jsonl"), emptyDirs()).thinkingLevels).toEqual(["off"]);
  });
  it("lists each distinct level once, in order of first use, and skips messages without one", () => {
    const m = computeMetrics([end("medium"), end(undefined), end("medium"), end("high")], emptyDirs());
    expect(m.thinkingLevels).toEqual(["medium", "high"]);
  });
  it("ignores messages that are not model calls (zero-usage abort)", () => {
    const m = computeMetrics([end("medium"), end("off", "aborted", { input: 0, output: 0, totalTokens: 0 })], emptyDirs());
    expect(m.thinkingLevels).toEqual(["medium"]);
  });
});

describe("computeMetrics: compaction usage", () => {
  const compactionEnd = (u: object | undefined, extra: object = {}) => ({
    type: "compaction_end", reason: "threshold",
    ...(u ? { result: { summary: "s", firstKeptEntryId: "a", tokensBefore: 9000, estimatedTokensAfter: 1000, usage: u, details: {} } } : {}),
    aborted: false, willRetry: false, ...extra,
  });
  it("adds compaction_end.result.usage to the totals and counts the compaction, but not as a model call", () => {
    const events = [
      { type: "message_end", message: asst(usage(100, 10, 0.1)) },
      { type: "compaction_start", reason: "threshold" },
      compactionEnd(usage(5000, 300, 0.2, 40, 0)),
      { type: "message_end", message: asst(usage(200, 20, 0.3)) },
    ];
    const m = computeMetrics(events, emptyDirs());
    expect(m.compactions).toBe(1);
    expect(m.modelCalls).toBe(2);
    expect(m.inputTokens).toBe(5300);
    expect(m.outputTokens).toBe(330);
    expect(m.cacheReadTokens).toBe(40);
    expect(m.totalTokens).toBe(110 + 5340 + 220);
    expect(m.costUsd).toBeCloseTo(0.6, 10);
    expect(m.maxContextTokens).toBe(200); // the summarisation request is not the agent's context
  });
  it("does not count an aborted or failed compaction (no result)", () => {
    const m = computeMetrics([compactionEnd(undefined, { aborted: true }), compactionEnd(undefined, { errorMessage: "boom" })], emptyDirs());
    expect(m.compactions).toBe(0);
    expect(m.totalTokens).toBe(0);
  });
});
