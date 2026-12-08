import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "../..");
const piPkg = join(root, "node_modules/@earendil-works/pi-coding-agent");
const piBin = join(piPkg, JSON.parse(readFileSync(join(piPkg, "package.json"), "utf8")).bin.pi);

function listFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name));
}

describe("Pi 1.8.0 extension API probe", () => {
  const dir = mkdtempSync(join(tmpdir(), "oh-probe-"));
  const sessionDir = join(dir, "sessions");
  mkdirSync(sessionDir);
  const promptFile = join(dir, "prompt.txt");
  writeFileSync(promptFile, "PROBE_PROMPT");

  const res = spawnSync(
    process.execPath,
    [
      piBin, "--mode", "json", "--no-extensions", "--no-skills", "--no-prompt-templates",
      "--no-context-files", "--no-mcp", "--no-builtin-tools",
      "-e", join(root, "test/fixtures/probe-extension.ts"),
      "--system-prompt", promptFile,
      "--session-dir", sessionDir,
      "--provider", "ollama-local", "--model", "gemma4:12b",
      "Call the bash tool once with command `echo hi`, then reply DONE.",
    ],
    { cwd: dir, env: { ...process.env, PROBE_DIR: dir }, encoding: "utf8", timeout: 9 * 60 * 1000 },
  );
  writeFileSync(join(dir, "stdout.jsonl"), res.stdout ?? "");
  const events = (res.stdout ?? "").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const logLines = readFileSync(join(dir, "probe.log"), "utf8").split("\n").filter(Boolean);

  it("loads -e despite --no-extensions and a registered bash tool is called and executed", () => {
    expect(res.status, res.stderr).toBe(0);
    const end = events.find((e) => e.type === "tool_execution_end" && e.toolName === "bash");
    expect(end, `probe dir: ${dir}`).toBeDefined();
    expect(JSON.stringify(end.result)).toContain("PROBE_BASH_OK");
  });

  it("fires context at least twice, and turn_end", () => {
    expect(logLines.filter((l) => l.startsWith("context")).length).toBeGreaterThanOrEqual(2);
    expect(logLines).toContain("turn_end");
  });

  it("does not persist the context-hook marker as a message in the session file", () => {
    const files = listFiles(sessionDir).filter((f) => f.endsWith(".jsonl"));
    expect(files.length).toBeGreaterThan(0);
    // The model may quote the marker in its own reasoning text, so inspect message entries, not raw text.
    for (const f of files) {
      const entries = readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
      const messages = entries.filter((e) => e.type === "message").map((e) => e.message);
      expect(messages.filter((m) => m.role === "user").length).toBe(1);
      for (const m of messages.filter((m) => m.role === "user" || m.role === "toolResult")) {
        expect(JSON.stringify(m)).not.toContain("[probe] marker");
      }
    }
  });
});
