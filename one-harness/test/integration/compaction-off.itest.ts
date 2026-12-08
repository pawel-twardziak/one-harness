import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { resolvePiEntry } from "../../src/runner/invocation.js";

const root = resolve(import.meta.dirname, "../..");

/** Runs Pi in RPC mode: one prompt, then a manual /compact; returns the compact response and all events. */
async function runCompact(withExtension: boolean, manual = true, settings: object = { keepRecentTokens: 1 }): Promise<{ response: any; events: any[] }> {
  const dir = mkdtempSync(join(tmpdir(), "oh-compact-"));
  const sessionDir = join(dir, "session");
  mkdirSync(sessionDir);
  // Project settings (trusted via --approve) shrink the kept tail so a short session is compactable.
  mkdirSync(join(dir, ".pi"));
  writeFileSync(join(dir, ".pi", "settings.json"), JSON.stringify({ compaction: settings }));
  const args = [
    resolvePiEntry(), "--mode", "rpc", "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-mcp",
    "--no-builtin-tools", "--approve", "-e", join(root, "src/providers/ollama.ts"),
    ...(withExtension ? ["-e", join(root, "src/context/compaction-off.ts")] : []),
    "--session-dir", sessionDir, "--provider", "ollama-local", "--model", "gemma4:12b",
  ];
  const child = spawn(process.execPath, args, { cwd: dir, stdio: ["pipe", "pipe", "pipe"] });
  const events: any[] = [];
  let buf = "";
  let waiters: Array<() => void> = [];
  child.stdout.on("data", (d: Buffer) => {
    buf += d.toString("utf8");
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, "");
      buf = buf.slice(i + 1);
      if (line) events.push(JSON.parse(line));
    }
    waiters.forEach((w) => w());
  });
  const until = (pred: () => any, ms = 4 * 60 * 1000) =>
    new Promise<any>((res, rej) => {
      const t = setTimeout(() => rej(new Error("timeout; events: " + events.map((e) => e.type).join(","))), ms);
      const check = () => {
        const r = pred();
        if (r) { clearTimeout(t); res(r); }
      };
      waiters.push(check);
      check();
    });
  try {
    child.stdin.write(JSON.stringify({ id: "p", type: "prompt", message: "Reply with the word OK." }) + "\n");
    await until(() => events.find((e) => e.type === "agent_settled"));
    child.stdin.write(JSON.stringify({ id: "p2", type: "prompt", message: "Now reply with the word DONE." }) + "\n");
    await until(() => events.filter((e) => e.type === "agent_settled").length >= 2);
    child.stdin.write(JSON.stringify({ id: "c", type: "compact" }) + "\n");
    const response = await until(() => events.find((e) => e.type === "response" && e.id === "c"));
    return { response, events };
  } finally {
    waiters = [];
    child.kill();
    await new Promise((r) => setTimeout(r, 300));
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("compaction-off extension", () => {
  it("control: without the extension a manual compact succeeds", async () => {
    const { response } = await runCompact(false);
    expect(response.success, JSON.stringify(response)).toBe(true);
  });

  it("with the extension a manual compact is cancelled", async () => {
    const { response, events } = await runCompact(true);
    expect(response.success, JSON.stringify(response)).toBe(false);
    expect(JSON.stringify(response)).toMatch(/cancel/i);
    expect(events.some((e) => e.type === "compaction_end" && e.result)).toBe(false);
  });

  // reserveTokens close to the model's context window (models/models.json) makes the threshold trigger fire after the
  // first reply.
  const window = (JSON.parse(readFileSync(join(root, "models/models.json"), "utf8")) as {
    providers: Record<string, { models: { id: string; contextWindow: number }[] }>;
  }).providers["ollama-local"].models.find((m) => m.id === "gemma4:12b")!.contextWindow;
  const threshold = { keepRecentTokens: 1, reserveTokens: window - 268 };

  it("control: the threshold trigger starts a compaction without the extension", async () => {
    const { events } = await runCompact(false, false, threshold);
    expect(events.some((e) => e.type === "compaction_start")).toBe(true);
  });

  it("with the extension the threshold trigger produces no compaction result", async () => {
    const { events } = await runCompact(true, false, threshold);
    expect(events.some((e) => e.type === "compaction_end" && e.result)).toBe(false);
  });
});
