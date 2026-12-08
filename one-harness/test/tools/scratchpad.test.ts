import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, readFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Scratchpad, createScratchpadTool, SCRATCHPAD_DESCRIPTION } from "../../src/tools/scratchpad.js";
import { loadRunConfig } from "../../src/core/run-config.js";

// Verbatim from XZ-X/tool-arch-study fd3fbbe, trae_agent/tools/scratchpad_tool.py (get_description / get_parameters).
const DESC = `A scratchpad for intermediate notes.

Use this tool to write intermediate thoughts, partial results, or reminders.
Keep it focused. Do not put the final answer here.`;
const status = (o: object) => JSON.stringify(o, null, 2);

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "pad a b-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("Scratchpad.execute", () => {
  it("reports history and latest length", () => {
    const s = new Scratchpad();
    expect(s.execute({ scratchpad: "a" }).output).toBe("Scratchpad updated.\n\nStatus:\n" + status({ history_length: 1, latest_length: 1 }));
    expect(s.execute({ scratchpad: "a" }).output).toBe("Scratchpad updated.\n\nStatus:\n" + status({ history_length: 2, latest_length: 1 }));
  });
  it("counts code points like len()", () => {
    expect(new Scratchpad().execute({ scratchpad: "a😀" }).output).toContain('"latest_length": 2');
  });
  it("rejects blank and non-string notes with the original's error block", () => {
    const err = (m: string) => `Scratchpad failed: ${m}\n\nDetails:\n` + status({ error: m, status: "failed" });
    const s = new Scratchpad();
    expect(s.execute({ scratchpad: "  " })).toEqual({ error: err("Invalid scratchpad: must be a non-empty string") });
    expect(s.execute({ scratchpad: 3 })).toEqual({ error: err("Invalid scratchpad: must be a string") });
    expect(s.execute({})).toEqual({ error: err("Invalid scratchpad: must be a string") });
    expect(s.execute({ scratchpad: null })).toEqual({ error: err("Invalid scratchpad: must be a string") });
    expect(s.execute(null)).toEqual({ error: err("Invalid scratchpad: must be a string") });
    expect(s.execute({ scratchpad: "x" }).output).toContain('"history_length": 1'); // failures do not count
  });
});

describe("scratchpad tool", () => {
  it("has the original description and schema", () => {
    expect(SCRATCHPAD_DESCRIPTION).toBe(DESC);
    const t = createScratchpadTool(() => new Scratchpad(), () => loadRunConfig());
    expect(t.name).toBe("scratchpad");
    expect(t.description).toBe(DESC);
    expect(JSON.parse(JSON.stringify(t.parameters))).toEqual({
      type: "object",
      properties: { scratchpad: { type: "string", description: "Intermediate notes / scratchpad text." } },
      required: ["scratchpad"],
      additionalProperties: false,
    });
  });
  it("returns the original text, errors as 'Error: ...', and appends scratchpad.jsonl", async () => {
    const cfg = { ...loadRunConfig(), artifactsDir: join(dir, "art") };
    const pad = new Scratchpad();
    const t = createScratchpadTool(() => pad, () => cfg);
    const r1: any = await t.execute("1", { scratchpad: "hello" });
    expect(r1.content[0].text).toBe("Scratchpad updated.\n\nStatus:\n" + status({ history_length: 1, latest_length: 5 }));
    const r2: any = await t.execute("2", { scratchpad: " " });
    expect(r2.content[0].text.startsWith("Error: Scratchpad failed: Invalid scratchpad: must be a non-empty string")).toBe(true);
    await t.execute("3", { scratchpad: "world" });
    const lines = readFileSync(join(dir, "art", "scratchpad.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines.map((l) => l.scratchpad)).toEqual(["hello", "world"]);
    expect(lines.map((l) => l.history_length)).toEqual([1, 2]);
  });
  it("returns the same result when the state file cannot be written", async () => {
    const blocker = join(dir, "blocker");
    writeFileSync(blocker, "x"); // a file where the artifacts directory should be
    const cfg = { ...loadRunConfig(), artifactsDir: join(blocker, "art") };
    const t = createScratchpadTool(() => new Scratchpad(), () => cfg);
    const r: any = await t.execute("1", { scratchpad: "hello" });
    expect(r.content[0].text).toBe("Scratchpad updated.\n\nStatus:\n" + status({ history_length: 1, latest_length: 5 }));
    expect(existsSync(join(blocker, "art"))).toBe(false);
  });
});
