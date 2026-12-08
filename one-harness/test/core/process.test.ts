import { describe, it, expect } from "vitest";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { decodeOutput, spawnShell, killTree, killTreeHelpers } from "../../src/core/process.js";

describe("decodeOutput", () => {
  it("replaces invalid bytes", () => {
    expect(decodeOutput(Buffer.from([0x68, 0xff, 0x69]))).toBe("h\uFFFDi");
  });
});

describe("spawnShell", () => {
  it("runs pwd in a cwd with a space and reports /c/ path", async () => {
    const base = mkdtempSync(join(process.cwd(), "runs-test-"));
    const cwd = join(base, "a b");
    mkdirSync(cwd);
    const child = spawnShell("pwd", { cwd });
    const chunks: Buffer[] = [];
    child.stdout!.on("data", (c) => chunks.push(c));
    await new Promise((r) => child.on("close", r));
    const out = decodeOutput(Buffer.concat(chunks)).trim();
    expect(out).toMatch(/^\/[a-z]\/.* .*$/i);
    expect(out.endsWith("/a b")).toBe(true);
    rmSync(base, { recursive: true, force: true });
  });

  it("killTree kills the shell and its descendants in under 5 s", async () => {
    const child = spawnShell("sleep 37 & sleep 37; wait", { cwd: process.cwd() });
    await new Promise((r) => setTimeout(r, 1500));
    const t0 = Date.now();
    const closed = new Promise((r) => child.on("exit", r));
    await killTree(child.pid!);
    await closed;
    expect(Date.now() - t0).toBeLessThan(5000);
    const ps = spawnShell("ps | grep -c 'sleep 37' || true", { cwd: process.cwd() });
    const chunks: Buffer[] = [];
    ps.stdout!.on("data", (c) => chunks.push(c));
    await new Promise((r) => ps.on("close", r));
    expect(decodeOutput(Buffer.concat(chunks)).trim()).toBe("0");
  });
});

describe("spawnShell long and literal commands", () => {
  async function runIn(cmd: string, opts: { cwd: string; env?: Record<string, string>; login?: boolean }) {
    const child = spawnShell(cmd, opts);
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout!.on("data", (c) => out.push(c));
    child.stderr!.on("data", (c) => err.push(c));
    const code = await new Promise<number | null>((r) => child.on("close", (c) => r(c)));
    return { stdout: decodeOutput(Buffer.concat(out)), stderr: decodeOutput(Buffer.concat(err)), code };
  }

  function withDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
    const dir = mkdtempSync(join(process.cwd(), "process-test-"));
    return fn(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
  }

  it("(a) runs a command longer than 8 KB", async () => {
    await withDir(async (dir) => {
      const cmd = `printf '%s' '${"x".repeat(10000)}' | wc -c`;
      const r = await runIn(cmd, { cwd: dir });
      expect(r.stderr).toBe("");
      expect(r.code).toBe(0);
      expect(r.stdout.trim()).toBe("10000");
    });
  });

  it("(b) writes a multi-line heredoc longer than 8 KB to a file", async () => {
    await withDir(async (dir) => {
      const lines = Array.from({ length: 200 }, (_, i) => `line ${String(i).padStart(4, "0")} ${"abcdefghij".repeat(5)}`);
      const body = lines.join("\n") + "\n";
      expect(Buffer.byteLength(body)).toBeGreaterThan(8192);
      const cmd = `cat > out.txt <<'EOF'\n${body}EOF\nwc -c < out.txt`;
      const r = await runIn(cmd, { cwd: dir });
      expect(r.stderr).toBe("");
      expect(r.code).toBe(0);
      expect(r.stdout.trim()).toBe(String(Buffer.byteLength(body)));
      expect(readFileSync(join(dir, "out.txt"), "utf8")).toBe(body);
    });
  });

  it("(c) runs a command with $, quotes and backslashes unchanged", async () => {
    await withDir(async (dir) => {
      const filler = `: '${"p".repeat(9000)}'`;
      const cmd = `${filler}\nprintf '%s\\n' 'a$HOME "quoted" back\\slash $(echo no) it'"'"'s'`;
      const r = await runIn(cmd, { cwd: dir });
      expect(r.stderr).toBe("");
      expect(r.code).toBe(0);
      expect(r.stdout).toBe('a$HOME "quoted" back\\slash $(echo no) it\'s\n');
    });
  });

  it("(d) runs a long command with login: true", async () => {
    await withDir(async (dir) => {
      const cmd = `printf '%s' '${"y".repeat(10000)}' | wc -c`;
      const r = await runIn(cmd, { cwd: dir, login: true });
      expect(r.code).toBe(0);
      expect(r.stdout.trim().split(/\s+/).pop()).toBe("10000");
    });
  });

  it("keeps $$ as the shell pid and applies redirections to the command", async () => {
    await withDir(async (dir) => {
      const cmd = `echo $$ > pid.txt\nexec >> log.txt 2>&1\necho hello-from-command\necho $$ >> log.txt`;
      const r = await runIn(cmd, { cwd: dir });
      expect(r.code).toBe(0);
      expect(r.stdout).toBe("");
      const log = readFileSync(join(dir, "log.txt"), "utf8").trim().split("\n");
      expect(log[0]).toBe("hello-from-command");
      expect(log[1]).toBe(readFileSync(join(dir, "pid.txt"), "utf8").trim());
    });
  });

  it("a caller env cannot replace or drop the command delivery variable", async () => {
    await withDir(async (dir) => {
      const r = await runIn("echo real", { cwd: dir, env: { OH_BASH_COMMAND: "echo hijacked" } });
      expect(r.code).toBe(0);
      expect(r.stdout).toBe("real\n");
    });
  });
});

describe("killTree from a non-msys root", () => {
  it("kills node -> Git Bash -> sleep (msys children of a Windows process)", async () => {
    const sleeps = async () => {
      const ps = spawnShell("ps -ef | grep 'sleep 4217' | grep -vc grep || true", { cwd: process.cwd() });
      const chunks: Buffer[] = [];
      ps.stdout!.on("data", (c) => chunks.push(c));
      await new Promise((r) => ps.on("close", r));
      return Number(decodeOutput(Buffer.concat(chunks)).trim());
    };
    const script = `const {spawn}=require("child_process");spawn("C:/Program Files/Git/usr/bin/bash.exe",["-c","sleep 4217 & sleep 4217; wait"],{stdio:"ignore"});setInterval(()=>{},1000);`;
    const node = spawn(process.execPath, ["-e", script], { stdio: "ignore", windowsHide: true });
    for (let i = 0; i < 40 && (await sleeps()) < 2; i++) await new Promise((r) => setTimeout(r, 250));
    expect(await sleeps()).toBeGreaterThanOrEqual(2);
    const closed = new Promise((r) => node.on("exit", r));
    await killTree(node.pid!);
    await closed;
    for (let i = 0; i < 20 && (await sleeps()) > 0; i++) await new Promise((r) => setTimeout(r, 250));
    expect(await sleeps()).toBe(0);
  }, 30_000);
});

describe("killTree when a helper never returns (Finding 7)", () => {
  it("gives up on the helper after the timeout and still kills the root with taskkill /T", async () => {
    const saved = { ...killTreeHelpers };
    killTreeHelpers.powershell = { file: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"] };
    killTreeHelpers.timeoutMs = 800;
    try {
      const node = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
      await new Promise((r) => setTimeout(r, 300));
      const closed = new Promise((r) => node.on("exit", r));
      const t0 = Date.now();
      await killTree(node.pid!);
      await closed;
      expect(Date.now() - t0).toBeLessThan(10_000);
    } finally {
      Object.assign(killTreeHelpers, saved);
    }
  }, 30_000);
});

describe("provider keys do not reach the model's shells (Finding 11)", () => {
  it("spawnShell drops the provider key variables from the inherited and the given environment", async () => {
    process.env.OPENAI_API_KEY = "sk-test-openai";
    process.env.OLLAMA_API_KEY = "sk-test-ollama";
    try {
      const child = spawnShell("env | grep -E '^(OPENAI|ANTHROPIC|GEMINI|XAI|OLLAMA)_API_KEY=' | wc -l; echo \"[$OPENAI_API_KEY$ANTHROPIC_API_KEY]\"", {
        cwd: process.cwd(), env: { ANTHROPIC_API_KEY: "sk-test-anthropic", OH_T_KEEP: "kept" },
      });
      const out: Buffer[] = [];
      child.stdout!.on("data", (c) => out.push(c));
      await new Promise((r) => child.on("close", r));
      expect(decodeOutput(Buffer.concat(out)).trim().split("\n")).toEqual(["0", "[]"]);
    } finally {
      delete process.env.OPENAI_API_KEY;
      delete process.env.OLLAMA_API_KEY;
    }
  });
});
