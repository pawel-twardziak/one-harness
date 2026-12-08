import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { toShellPath } from "../../src/core/paths.js";
import type { RunConfig } from "../../src/core/run-config.js";
import {
  FIND_CODE_CONTEXT_DESCRIPTION, SUBAGENT_FAILED_TEXT, createFindCodeContextTool, subagentConfig,
} from "../../src/tools/find-code-context.js";
import { ContextSpans, createRecordTools, renderSnippets } from "../../src/tools/record-context.js";
import { computeMetrics } from "../../src/runner/events.js";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "ctx a b-")); mkdirSync(join(dir, "ws")); });
afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));

describe("ContextSpans", () => {
  it("formats a list as the original does", () => {
    const s = new ContextSpans();
    expect(s.formatList()).toBe("existing contexts list: <empty>");
    expect(s.add({ filename: "a.py", start_line: 3, end_line: 20, comment: "def foo" })).toBe("ctx-0001");
    expect(s.add({ filename: "b.py", start_line: 1, end_line: 9 })).toBe("ctx-0002");
    expect(s.formatList()).toBe("existing contexts list: ctx-0001, a.py:3:20, def foo, ctx-0002, b.py:1:9");
    expect(s.formatList("existing contexts list:", "ctx-0002")).toBe(
      "existing contexts list: ctx-0001, a.py:3:20, def foo, ctx-0002, b.py:1:9 (new added context)");
    expect(s.formatList("existing contexts list: (removed ctx-0009)")).toContain("(removed ctx-0009) ctx-0001,");
  });
  it("updates (keeping the id, swapping a reversed range) and removes; ids are never reused", () => {
    const s = new ContextSpans();
    s.add({ filename: "a.py", start_line: 3, end_line: 20 });
    s.update("ctx-0001", { start_line: 30, comment: "c" });
    expect(s.list()).toEqual([{ id: "ctx-0001", filename: "a.py", start_line: 20, end_line: 30, comment: "c" }]);
    s.remove("ctx-0001");
    expect(s.list()).toEqual([]);
    expect(s.add({ filename: "b.py", start_line: 1, end_line: 5 })).toBe("ctx-0002");
  });
});

describe("renderSnippets", () => {
  it("returns the file's lines in the range with cat -n numbers, in the original block format", () => {
    writeFileSync(join(dir, "a.py"), "l1\nl2\nl3\nl4\nl5\nl6\n");
    const out = renderSnippets([{ id: "ctx-0001", filename: "a.py", start_line: 2, end_line: 5, comment: "why" }], dir);
    expect(out).toBe(
      `<ContextID id=0>\nReasoning: why\nFile and Lines: ${toShellPath(dir)}/a.py:2-5\nContent:\n` +
      "     2\tl2\n     3\tl3\n     4\tl4\n     5\tl5\n\n</ContextID>\n");
  });
  it("merges overlapping and touching spans of one file, joins comments, numbers from 0, skips unreadable files", () => {
    writeFileSync(join(dir, "a.py"), Array.from({ length: 30 }, (_, i) => `x${i + 1}`).join("\n") + "\n");
    const out = renderSnippets([
      { id: "ctx-0002", filename: "a.py", start_line: 11, end_line: 15, comment: "two" },
      { id: "ctx-0001", filename: "a.py", start_line: 1, end_line: 10, comment: "one" },
      { id: "ctx-0003", filename: "a.py", start_line: 25, end_line: 29 },
      { id: "ctx-0004", filename: "missing.py", start_line: 1, end_line: 5 },
    ], dir);
    expect(out).toContain(`<ContextID id=0>\nReasoning: one | two\nFile and Lines: ${toShellPath(dir)}/a.py:1-15\n`);
    expect(out).toContain("<ContextID id=1>\nReasoning: None\n");
    expect(out).toContain("    29\tx29\n");
    expect(out).not.toContain("missing.py");
    expect((out.match(/<ContextID/g) ?? []).length).toBe(2);
  });
  it("returns an empty string for no spans", () => {
    expect(renderSnippets([], dir)).toBe("");
  });
  it("accepts drive-letter paths (C:/..., C:\\...) and Git Bash paths (/c/...) and shows them in /c/... form (Finding 12)", () => {
    writeFileSync(join(dir, "a.py"), "l1\nl2\nl3\n");
    writeFileSync(join(dir, "b.py"), "m1\nm2\n");
    writeFileSync(join(dir, "c.py"), "n1\nn2\n");
    const fwd = join(dir, "a.py").split("\\").join("/");
    const out = renderSnippets([
      { id: "ctx-0001", filename: fwd, start_line: 1, end_line: 2 },
      { id: "ctx-0002", filename: join(dir, "b.py"), start_line: 2, end_line: 2 },
      { id: "ctx-0003", filename: toShellPath(join(dir, "c.py")), start_line: 1, end_line: 1 },
    ], dir);
    expect((out.match(/<ContextID/g) ?? []).length).toBe(3);
    expect(out).toContain(`File and Lines: ${toShellPath(dir)}/a.py:1-2\nContent:\n     1\tl1\n     2\tl2\n`);
    expect(out).toContain(`File and Lines: ${toShellPath(dir)}/b.py:2-2\nContent:\n     2\tm2\n`);
    expect(out).toContain(`File and Lines: ${toShellPath(dir)}/c.py:1-1\n`);
  });
  it("merges spans of one file given once as C:/... and once as /c/...", () => {
    writeFileSync(join(dir, "a.py"), "l1\nl2\nl3\nl4\n");
    const out = renderSnippets([
      { id: "ctx-0001", filename: join(dir, "a.py").split("\\").join("/"), start_line: 1, end_line: 2 },
      { id: "ctx-0002", filename: toShellPath(join(dir, "a.py")), start_line: 3, end_line: 4 },
    ], dir);
    expect((out.match(/<ContextID/g) ?? []).length).toBe(1);
    expect(out).toContain(`${toShellPath(dir)}/a.py:1-4`);
  });
});

describe("record tools", () => {
  const mk = () => {
    const spans = new ContextSpans();
    const [rec, rem, upd] = createRecordTools(spans, () => {});
    const run = async (t: typeof rec, p: unknown) => (await t.execute("1", p)).content[0].text;
    return { spans, rec, rem, upd, run };
  };
  it("have the original names, descriptions and strict schemas", () => {
    const { rec, rem, upd } = mk();
    expect([rec.name, rem.name, upd.name]).toEqual(["record_relevant_context", "remove_relevant_context", "update_relevant_context"]);
    expect(rec.description).toBe("Adds a new span with an auto-generated id and returns ALL contexts as a string.");
    expect(rem.description).toBe("Removes a span by id and returns ALL contexts as a string.");
    expect(upd.description).toBe("Patches an existing span by id using only primitive args.\nAny arg left as None is not changed.\n\nReturns ALL contexts as a string.");
    const p = JSON.parse(JSON.stringify(upd.parameters));
    expect(p.required).toEqual(["id", "filename", "start_line", "end_line", "comment"]);
    expect(p.properties.start_line.anyOf).toEqual([{ type: "integer" }, { type: "null" }]);
  });
  it("return the full list with the original's prefixes", async () => {
    const { rec, rem, upd, run } = mk();
    expect(await run(rec, { filename: "a.py", start_line: 3, end_line: 20, comment: null })).toBe("existing contexts list: ctx-0001, a.py:3:20 (new added context)");
    expect(await run(upd, { id: "ctx-0001", filename: null, start_line: null, end_line: 25, comment: "c" })).toBe("existing contexts list: (updated ctx-0001) ctx-0001, a.py:3:25, c");
    expect(await run(upd, { id: "ctx-0007", filename: null, start_line: 1, end_line: null, comment: null })).toBe("existing contexts list: (no-op; id not found: ctx-0007) ctx-0001, a.py:3:25, c");
    expect(await run(rem, { id: "ctx-0009" })).toBe("existing contexts list: (no-op; id not found: ctx-0009) ctx-0001, a.py:3:25, c");
    expect(await run(rem, { id: "ctx-0001" })).toBe("existing contexts list: (removed ctx-0001) <empty>");
  });
  it("return an error for bad arguments and record nothing", async () => {
    const { spans, rec, run } = mk();
    expect(await run(rec, { filename: "a.py", start_line: 0, end_line: 5 })).toMatch(/^An error occurred while running the tool\. Please try again\. Error: start_line/);
    expect(await run(rec, { start_line: 1, end_line: 5 })).toMatch(/Error: Missing required argument: filename/);
    expect(await run(rec, { filename: "a", start_line: "1", end_line: 5 })).toMatch(/Error: Invalid argument start_line/);
    expect(await run(rec, null)).toMatch(/Missing required argument/);
    expect(spans.list()).toEqual([]);
  });
});

describe("find_code_context", () => {
  it("has the original name, description (code_context_tool.md) and schema", () => {
    const original = readFileSync(join(import.meta.dirname, "../fixtures/code_context_tool.md"), "utf8").replace(/\r/g, "").trim();
    expect(FIND_CODE_CONTEXT_DESCRIPTION).toBe(original);
    const t = createFindCodeContextTool(() => parent());
    expect(t.name).toBe("find_code_context");
    expect(JSON.parse(JSON.stringify(t.parameters))).toEqual({
      type: "object",
      properties: { query: { type: "string", description: "The query to search for code context." } },
      required: ["query"],
      additionalProperties: false,
    });
  });

  const parent = (): RunConfig => ({
    runId: "r", runDir: join(dir, "run"), workspaceDir: join(dir, "ws"), artifactsDir: join(dir, "run", "artifacts"), ctxDir: join(dir, "run", "ctx"),
    variant: { name: "ms-nlsearch", source: "", deviations: [], tools: ["trae-bash", "find-code-context"], prompt: "ms-trae-bashonly.md", context: { mode: "pi" }, settings: { thinking: "low" }, limits: { maxTurns: 7 } },
    model: { provider: "ollama-local", id: "gemma4:12b" }, thinking: "medium", limits: { maxTurns: 7 }, taskName: "t", piEntry: "pi-entry.js",
  });

  /** A Node child standing in for Pi: records spans.json, prints usage events, or hangs. */
  function fakeSpawn(o: { exitCode?: number; hang?: boolean; spans?: object[]; limit?: boolean; argsFile?: string; pidFile?: string }): typeof spawn {
    const script = `
      const fs = require("fs"), path = require("path");
      const o = ${JSON.stringify(o)};
      const cfg = JSON.parse(fs.readFileSync(process.env.ONE_HARNESS_RUN_CONFIG, "utf8"));
      if (o.pidFile) fs.writeFileSync(o.pidFile, String(process.pid));
      if (o.argsFile) fs.writeFileSync(o.argsFile, JSON.stringify({ args: process.argv.slice(1), cfg }));
      if (o.spans) fs.writeFileSync(path.join(cfg.runDir, "spans.json"), JSON.stringify(o.spans));
      if (o.limit) { fs.mkdirSync(cfg.artifactsDir, { recursive: true }); fs.writeFileSync(path.join(cfg.artifactsDir, "limit.json"), "{}"); }
      const end = (text, tokens, cost) => JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text }], usage: { input: tokens - 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: tokens, cost: { total: cost } } } }) + "\\n";
      process.stdout.write(end("calling", 100, 0.5) + end("DONE", 200, 0.25));
      if (o.hang) setInterval(() => {}, 1000); else process.exit(o.exitCode || 0);
    `;
    return ((_c: string, args: string[], opts: any) =>
      spawn(process.execPath, ["-e", script, "--", ...args], { ...opts, stdio: ["pipe", "pipe", "pipe"] })) as unknown as typeof spawn;
  }
  const textOf = (r: { content: { text: string }[] }) => r.content[0].text;

  it("returns final output plus rendered snippets and books the subagent's usage in the parent's jsonl", async () => {
    const cfg = parent();
    mkdirSync(cfg.workspaceDir, { recursive: true });
    writeFileSync(join(cfg.workspaceDir, "m.py"), "a\nb\nc\nd\ne\nf\n");
    const argsFile = join(dir, "args.json");
    const tool = createFindCodeContextTool(() => cfg, {
      spawn: fakeSpawn({ argsFile, spans: [{ id: "ctx-0001", filename: "m.py", start_line: 1, end_line: 5, comment: "m" }] }),
    });
    const out = textOf(await tool.execute("1", { query: "where is m" }));
    expect(out).toBe(`DONE\n\n<ContextID id=0>\nReasoning: m\nFile and Lines: ${toShellPath(cfg.workspaceDir)}/m.py:1-5\nContent:\n     1\ta\n     2\tb\n     3\tc\n     4\td\n     5\te\n\n</ContextID>`); // traeResultText strips, as the original agent does
    // Usage line for the call, summed by computeMetrics into the totals and into metrics.subagent.
    const lines = readFileSync(join(cfg.artifactsDir, "subagent-usage.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines).toEqual([{ tokens: 300, costUsd: 0.75 }]);
    const m = computeMetrics([], { artifactsDir: cfg.artifactsDir, ctxDir: cfg.ctxDir });
    expect(m.subagent).toEqual({ tokens: 300, costUsd: 0.75 });
    expect(m.totalTokens).toBe(300);
    // The child is a normal Pi run: own dir, same model and thinking, bash plus record tools, the query as the user message.
    const seen = JSON.parse(readFileSync(argsFile, "utf8"));
    expect(seen.cfg.runDir).toBe(join(cfg.artifactsDir, "subagent-1"));
    expect(seen.cfg.model).toEqual(cfg.model);
    expect(seen.cfg.thinking).toBe("medium");
    expect(seen.cfg.variant.tools).toEqual(["bash", "record-context"]);
    expect(seen.args).toContain("where is m");
    const a: string[] = seen.args;
    expect(a[a.indexOf("--tools") + 1]).toBe("bash,record_relevant_context,remove_relevant_context,update_relevant_context");
    expect(a[a.indexOf("--thinking") + 1]).toBe("medium");
    expect(readFileSync(join(cfg.artifactsDir, "subagent-1", "system-prompt.md"), "utf8")).toContain(`**\`${toShellPath(cfg.workspaceDir)}\`**`);
    // A second call gets its own directory and usage line.
    await tool.execute("2", { query: "again" });
    expect(existsSync(join(cfg.artifactsDir, "subagent-2", "events.jsonl"))).toBe(true);
    expect(readFileSync(join(cfg.artifactsDir, "subagent-usage.jsonl"), "utf8").trim().split("\n")).toHaveLength(2);
  });

  it("returns the final output alone when nothing was recorded", async () => {
    const cfg = parent();
    const tool = createFindCodeContextTool(() => cfg, { spawn: fakeSpawn({}) });
    expect(textOf(await tool.execute("1", { query: "q" }))).toBe("DONE");
  });

  it("returns the original's failure text for a Pi error or a limit, still booking usage", async () => {
    for (const o of [{ exitCode: 1 }, { limit: true }]) {
      const cfg = parent();
      rmSync(cfg.artifactsDir, { recursive: true, force: true });
      const tool = createFindCodeContextTool(() => cfg, { spawn: fakeSpawn(o) });
      expect(textOf(await tool.execute("1", { query: "q" }))).toBe(SUBAGENT_FAILED_TEXT);
      expect(readFileSync(join(cfg.artifactsDir, "subagent-usage.jsonl"), "utf8")).toContain('"tokens":300');
    }
    expect(SUBAGENT_FAILED_TEXT).toBe("Your query is too complex. Please try to be more specific.");
  });

  it("returns an error and runs nothing when the query is missing", async () => {
    const cfg = parent();
    const tool = createFindCodeContextTool(() => cfg, { spawn: (() => { throw new Error("must not spawn"); }) as any });
    expect(textOf(await tool.execute("1", {}))).toBe("Error: Error searching for code context: 'query'");
    expect(existsSync(join(cfg.artifactsDir, "subagent-usage.jsonl"))).toBe(false);
  });

  it("kills the child and returns promptly when the call is aborted", async () => {
    const cfg = parent();
    const pidFile = join(dir, "child.pid");
    const tool = createFindCodeContextTool(() => cfg, { spawn: fakeSpawn({ hang: true, pidFile }) });
    const ac = new AbortController();
    const started = Date.now();
    const p = tool.execute("1", { query: "q" }, ac.signal);
    // Wait until the child has started (its events show up), then abort.
    const events = join(cfg.artifactsDir, "subagent-1", "events.jsonl");
    for (let i = 0; i < 100 && !(existsSync(events) && readFileSync(events, "utf8").includes("DONE")); i++) await new Promise((r) => setTimeout(r, 50));
    ac.abort();
    expect(textOf(await p)).toBe(SUBAGENT_FAILED_TEXT);
    expect(Date.now() - started).toBeLessThan(15_000);
    const pid = Number(readFileSync(pidFile, "utf8"));
    const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
    for (let i = 0; i < 100 && alive(); i++) await new Promise((r) => setTimeout(r, 100));
    expect(alive()).toBe(false);
    expect(readFileSync(join(cfg.artifactsDir, "subagent-usage.jsonl"), "utf8")).toContain('"tokens":300');
  });

  it("subagentConfig: own dir under the parent's artifacts, step limit 50, parent settings", () => {
    const c = subagentConfig(parent(), 3);
    expect(c.runDir).toBe(join(dir, "run", "artifacts", "subagent-3"));
    expect(c.limits).toEqual({ maxTurns: 50, maxMinutes: 30 }); // the step limit plus the default time limit
    expect(c.variant.limits).toEqual({ maxTurns: 50 });
    expect(c.variant.settings).toEqual({ thinking: "low" });
    expect(c.workspaceDir).toBe(parent().workspaceDir);
  });
});
