import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir, userInfo } from "node:os";
import {
  runFreehandBash, createFreehandBashTool, freehandBashDescription, FREEHAND_BASH_DESCRIPTION, FREEHAND_DESCRIPTION_PARAM,
} from "../../src/tools/freehand-bash.js";
import { spawnShell, decodeOutput } from "../../src/core/process.js";
import { loadRunConfig, type RunConfig } from "../../src/core/run-config.js";

// Verbatim from FreeHand 67dfee3, agent.py _tool_specs / tool_specs.
const DESC =
  "Run a bash command (bash -lc) as {user} in the workdir from config.json. Returns combined stdout+stderr and the exit code; the process group is killed after timeout_s seconds (default from config.json). For a job that should keep running, start it detached and log to a file: nohup CMD > LOG 2>&1 &  then read LOG later.";
const PARAM =
  "Required: a clear, concise description of what this command does, in active voice and in the person's language. Never use words like 'complex' or 'risk'; just describe what it does. Use plain words, not internal reasoning. Do not echo the command's text, flags or file paths: the person often reads this description without seeing the command. For simple commands (git, npm, standard CLI tools), keep it brief (about 5–10 English words, or similarly concise in the person's language): ls → 'List files in current directory'; git status → 'Show working tree status'; npm install → 'Install package dependencies'. For commands harder to parse at a glance (pipes, obscure flags, etc.), add enough context to clarify what they do: find . -name '*.tmp' -delete → 'Find and delete temporary files recursively'; git reset --hard origin/main → 'Discard all local changes and match remote main'; curl -s url | jq '.data[]' → 'Fetch JSON from URL and extract data array elements'.";

let base: string;
let cfg: RunConfig;
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "fh a b-"));
  cfg = { ...loadRunConfig(), workspaceDir: base, artifactsDir: join(base, "art") };
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

async function psOut(): Promise<string> {
  const ps = spawnShell("ps -ef", { cwd: base });
  const chunks: Buffer[] = [];
  ps.stdout!.on("data", (c) => chunks.push(c));
  await new Promise((res) => ps.on("close", res));
  return decodeOutput(Buffer.concat(chunks));
}

describe("tool definition", () => {
  it("matches FreeHand with {user} replaced", () => {
    const user = userInfo().username;
    expect(FREEHAND_BASH_DESCRIPTION).toBe(DESC);
    expect(FREEHAND_DESCRIPTION_PARAM).toBe(PARAM);
    const tool = createFreehandBashTool();
    expect(tool.name).toBe("bash");
    expect(tool.description).toBe(DESC.replace("{user}", user));
    expect(freehandBashDescription("root")).toBe(DESC.replace("{user}", "root"));
    const s = tool.parameters as any;
    expect(Object.keys(s.properties)).toEqual(["command", "timeout_s", "description"]);
    expect(s.properties.timeout_s.description).toBe("seconds before the command is killed");
    expect(s.properties.description.description).toBe(PARAM);
    expect(s.required).toEqual(["command", "description"]);
    expect(s.additionalProperties).toBe(false);
  });
});

describe("runFreehandBash", () => {
  it("returns combined output and the FreeHand exit tail", async () => {
    const r = await runFreehandBash({ command: "echo out; echo err >&2; exit 3", description: "x" }, cfg);
    expect(r).toMatch(/^out\nerr\n\[exit 3, \d+\.\ds\]$/);
  });

  it("empty output gives only the tail", async () => {
    const r = await runFreehandBash({ command: "true", description: "x" }, cfg);
    expect(r).toMatch(/^\[exit 0, \d+\.\ds\]$/);
  });

  it("kills on timeout, tail says so, child is gone", async () => {
    const t0 = Date.now();
    const r = await runFreehandBash({ command: "sleep 17; echo no", timeout_s: 1, description: "x" }, cfg);
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(r).toBe("[killed after 1s timeout]");
    expect(await psOut()).not.toMatch(/sleep 17/);
  }, 15000);

  it("aborts via signal: rejects promptly and kills the process", async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 500);
    const t0 = Date.now();
    await expect(runFreehandBash({ command: "sleep 19", description: "x" }, cfg, ac.signal)).rejects.toThrow(/aborted/);
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(await psOut()).not.toMatch(/sleep 19/);
  }, 15000);

  it.each([["5"], [0], [86401], [null], [{}]])("rejects invalid timeout_s %j without running", async (t) => {
    const r = await runFreehandBash({ command: "echo ran > ran.txt", timeout_s: t as any, description: "x" }, cfg);
    if (typeof t === "number") expect(r).toBe(`bash: timeout_s must be between 1 and 86400 seconds, got ${t}; the command was not run`);
    else expect(r).toBe("bash: timeout_s must be a number of seconds; nothing was run");
    expect(() => readFileSync(join(base, "ran.txt"))).toThrow();
  });

  it("rejects a non-string command", async () => {
    const r = await runFreehandBash({ command: 5 as any, description: "x" }, cfg);
    expect(r).toMatch(/^bash: missing or invalid argument\(s\) command; nothing was run\. Received: /);
  });

  it("truncates 50000 chars in the middle with FreeHand's marker and saves the full output", async () => {
    const r = await runFreehandBash({ command: "head -c 50000 /dev/zero | tr '\\0' a", description: "x" }, cfg);
    const m = r.match(/…\[(\d+) chars truncated; full output: ([^\]]+)\]…/);
    expect(m).not.toBeNull();
    expect(m![1]).toBe("10000");
    expect(m![2]).toMatch(/^(\/[a-z]\/|\/)/);
    expect(r.length).toBeLessThan(40200);
    expect(r).toMatch(/\n\[exit 0, \d+\.\ds\]$/);
  });

  it("binary output does not throw", async () => {
    const r = await runFreehandBash({ command: "printf '\\xff\\xfe\\x00abc'", description: "x" }, cfg);
    expect(r).toContain("abc");
    expect(r).toContain("\uFFFD");
  });

  it("runs in the workspace", async () => {
    const r = await runFreehandBash({ command: "pwd -W 2>/dev/null || pwd", description: "x" }, cfg);
    expect(r.toLowerCase()).toContain("fh a b-");
  });
});
