import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runSchmidBash, DESCRIPTION, createSchmidBashTool } from "../../src/tools/schmid-bash.js";
import { spawnShell, decodeOutput } from "../../src/core/process.js";
import { loadRunConfig, type RunConfig } from "../../src/core/run-config.js";

// Verbatim from slide 11.
const SLIDE_DESCRIPTION =
  "Run a command in the current workspace. Each call is a clean subshell starting in the working directory. A command still running after 120 seconds moves to the background and keeps running: the call returns its pid and log path. Inspect the log with tail, stop it with kill. Output keeps 400 head and 400 tail lines, the full output is saved as a file.";

let base: string;
let cfg: RunConfig;
const fromShell = (p: string) => p.replace(/^\/([a-z])\//, (_, d) => `${d.toUpperCase()}:/`);

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "schmid a b-"));
  cfg = { ...loadRunConfig(), workspaceDir: base, artifactsDir: join(base, "art") };
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe("tool definition", () => {
  const tool = createSchmidBashTool();
  it("matches slide 11", () => {
    expect(DESCRIPTION).toBe(SLIDE_DESCRIPTION);
    expect(tool.name).toBe("bash");
    expect(tool.description).toBe(SLIDE_DESCRIPTION);
    const s = tool.parameters as any;
    expect(Object.keys(s.properties)).toEqual(["command", "description", "async_after_ms"]);
    expect(s.required).toEqual(["command", "description"]);
    expect(s.properties.async_after_ms.default).toBe(120000);
    expect(s.properties.command.description).toBe("the command to run");
    expect(s.properties.description.description).toBe("short summary");
  });
});

describe("runSchmidBash", () => {
  it("each call is a clean subshell in the workspace", async () => {
    await runSchmidBash({ command: "cd /tmp", description: "cd" }, cfg);
    const r = await runSchmidBash({ command: "pwd", description: "pwd" }, cfg);
    expect(r.text.trim()).toMatch(/\/schmid a b-[A-Za-z0-9]+$/);
  });

  it("moves a long command to the background, log has all output", async () => {
    const r = await runSchmidBash({ command: "echo early; sleep 3; echo done", description: "slow", async_after_ms: 500 }, cfg);
    expect(r.backgrounded).toBeDefined();
    expect(r.text).toContain(String(r.backgrounded!.pid));
    expect(r.text).toContain(r.backgrounded!.log);
    expect(r.backgrounded!.log).toMatch(/^\/[a-z]\/.*\/bg\//);
    const log = fromShell(r.backgrounded!.log);
    expect(readFileSync(log, "utf8")).toContain("early");
    await new Promise((res) => setTimeout(res, 4000));
    expect(readFileSync(log, "utf8")).toContain("done");
  }, 15000);

  it("truncates 1000 lines to 400 + marker + 400 and saves the full output", async () => {
    const r = await runSchmidBash({ command: "seq 1 1000", description: "seq" }, cfg);
    const lines = r.text.split("\n");
    expect(lines[0]).toBe("1");
    expect(lines[399]).toBe("400");
    expect(lines[400]).toContain("200 lines omitted");
    expect(lines[401]).toBe("601");
    const m = /full output: (.+?)\]\u2026/.exec(r.text)!;
    expect(m[1]).toMatch(/^\/[a-z]\/.*\/outputs\//);
    const full = readFileSync(fromShell(m[1]), "utf8");
    expect(full.trimEnd().split("\n")).toHaveLength(1000);
  });

  it("does not throw on binary output", async () => {
    const bin = join(base, "x.bin");
    writeFileSync(bin, Buffer.from([0x89, 0x50, 0xff, 0xfe, 0x00, 0x80, 0x0a, 0xc3]));
    const r = await runSchmidBash({ command: "cat x.bin", description: "cat" }, cfg);
    expect(r.text).toContain("\uFFFD");
  });

  it("rejects missing description and runs nothing", async () => {
    const r = await runSchmidBash({ command: "touch marker" } as any, cfg);
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/description/);
    expect(existsSync(join(base, "marker"))).toBe(false);
  });

  it("rejects a non-integer async_after_ms", async () => {
    const r = await runSchmidBash({ command: "touch marker", description: "d", async_after_ms: "5" } as any, cfg);
    expect(r.isError).toBe(true);
    expect(existsSync(join(base, "marker"))).toBe(false);
  });

  it("abort kills a foreground command and resolves promptly", async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 500);
    const t0 = Date.now();
    const r = await runSchmidBash({ command: "sleep 31", description: "long", async_after_ms: 600000 }, cfg, ac.signal);
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(r.isError).toBe(true);
    const ps = spawnShell("ps -ef", { cwd: base });
    const chunks: Buffer[] = [];
    ps.stdout!.on("data", (c) => chunks.push(c));
    await new Promise((res) => ps.on("close", res));
    expect(decodeOutput(Buffer.concat(chunks))).not.toMatch(/sleep 31/);
  }, 15000);

  it("reports a non-zero exit code", async () => {
    const r = await runSchmidBash({ command: "echo hi; exit 3", description: "x" }, cfg);
    expect(r.text).toContain("hi");
    expect(r.text).toContain("exit code: 3");
  });
});
