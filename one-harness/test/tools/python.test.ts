import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, readdirSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runPython, createPythonTool, PYTHON_DESCRIPTION } from "../../src/tools/python.js";
import { loadRunConfig } from "../../src/core/run-config.js";

const fwd = (s: string) => s.split(String.fromCharCode(92)).join("/");
let dir: string;
let cfg: ReturnType<typeof loadRunConfig>;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "py a b-"));
  cfg = { ...loadRunConfig(), workspaceDir: join(dir, "ws"), artifactsDir: join(dir, "art") };
  rmSync(cfg.workspaceDir, { recursive: true, force: true });
  mkdirSync(cfg.workspaceDir, { recursive: true });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const P = "[Python execution result]\n";

describe("runPython", () => {
  it("formats stdout and exit code like the original", async () => {
    expect(await runPython("print(1+1)", cfg)).toBe(`${P}stdout:\n2\n\nexit_code: 0`);
  });
  it("shows stderr and a nonzero exit code, and a traceback is a result, not an error", async () => {
    const r = await runPython("print('a')\nraise ValueError('boom')", cfg);
    expect(r.startsWith(`${P}stdout:\na\n\nstderr:\nTraceback`)).toBe(true);
    expect(r).toContain("ValueError: boom");
    expect(r.endsWith("exit_code: 1")).toBe(true);
  });
  it("omits empty streams", async () => {
    expect(await runPython("pass", cfg)).toBe(`${P}exit_code: 0`);
  });
  it("is a fresh process per call, filesystem persists", async () => {
    await runPython("x = 1\nopen('f.txt','w').write('hi')", cfg);
    const r = await runPython("print(open('f.txt').read())\nprint('x' in globals())", cfg);
    expect(r).toContain("stdout:\nhi\nFalse\n");
  });
  it("runs in the workspace (path with a space) and leaves no temp script", async () => {
    const r = await runPython("import os; print(os.getcwd())", cfg);
    expect(fwd(r)).toContain(fwd(cfg.workspaceDir));
    const leftovers = existsSync(join(cfg.artifactsDir, "python")) ? readdirSync(join(cfg.artifactsDir, "python")) : [];
    expect(leftovers).toEqual([]);
  });
  it("can run subprocesses", async () => {
    const r = await runPython("import subprocess,sys\nprint(subprocess.run([sys.executable,'-c','print(7)'],capture_output=True,text=True).stdout)", cfg);
    expect(r).toContain("stdout:\n7\n");
  });
  it("handles large code (no command-line limit)", async () => {
    const code = "s = '" + "a".repeat(200000) + "'\nprint(len(s))";
    expect(await runPython(code, cfg)).toContain("stdout:\n200000\n");
  });
  it("prints non-ASCII as UTF-8", async () => {
    expect(await runPython("print('zażółć 😀 日本')", cfg)).toContain("stdout:\nzażółć 😀 日本\n");
  });
  it("does not throw on binary output", async () => {
    const r = await runPython("import sys\nsys.stdout.buffer.write(bytes([0xff,0xfe,0x80,65]))", cfg);
    expect(r).toContain("\uFFFD");
    expect(r.endsWith("exit_code: 0")).toBe(true);
  });
  it("truncates each stream at 16384 characters with the original notice", async () => {
    const r = await runPython("print('a'*20000)", cfg); // 20001 chars with newline
    expect(r).toContain("a".repeat(16384) + "\n\n... [truncated 3617 characters]");
  });
  it("times out with the original message and exit code 124", async () => {
    const t0 = Date.now();
    const r = await runPython("import time; time.sleep(30)", cfg, undefined, 1);
    expect(r).toBe(`${P}stderr:\nPython execution timed out after 1s\nexit_code: 124`);
    expect(Date.now() - t0).toBeLessThan(10000);
  });
  it("abort kills the process tree and rejects promptly", async () => {
    const marker = join(dir, "child-alive.txt");
    const code = `import subprocess,sys,time\nsubprocess.Popen([sys.executable,'-c',"import time;time.sleep(3);open(r'${fwd(marker)}','w').write('x')"])\ntime.sleep(30)`;
    const ac = new AbortController();
    const t0 = Date.now();
    const p = runPython(code, cfg, ac.signal);
    setTimeout(() => ac.abort(), 1000);
    await expect(p).rejects.toThrow(/aborted/);
    expect(Date.now() - t0).toBeLessThan(8000);
    await new Promise((r) => setTimeout(r, 4000));
    expect(existsSync(marker)).toBe(false);
  }, 20000);
  it("rejects bad arguments without running anything", async () => {
    for (const bad of [undefined, 3, null, {}]) {
      expect(await runPython(bad as any, cfg)).toMatch(/^python: missing or invalid argument 'code'; nothing was run/);
    }
    expect(existsSync(join(cfg.artifactsDir, "python"))).toBe(false);
  });
});

describe("python tool", () => {
  it("has name, description and schema", async () => {
    const t = createPythonTool();
    expect(t.name).toBe("python");
    expect(t.description).toBe(PYTHON_DESCRIPTION);
    expect(JSON.parse(JSON.stringify(t.parameters)).required).toEqual(["code"]);
    process.env.ONE_HARNESS_RUN_CONFIG = join(dir, "rc.json");
    writeFileSync(process.env.ONE_HARNESS_RUN_CONFIG, JSON.stringify(cfg));
    try {
      const r: any = await t.execute("1", { code: "print(1+1)" });
      expect(r.content[0].text).toBe(`${P}stdout:\n2\n\nexit_code: 0`);
      const bad: any = await t.execute("2", { code: 5 });
      expect(bad.content[0].text).toMatch(/nothing was run/);
    } finally { delete process.env.ONE_HARNESS_RUN_CONFIG; }
  });
});

describe("provider keys (Finding 11)", () => {
  it("the model's Python does not see the provider key variables", async () => {
    process.env.OPENAI_API_KEY = "sk-test-openai";
    process.env.GEMINI_API_KEY = "sk-test-gemini";
    try {
      const out = await runPython("import os\nprint(sorted(k for k in os.environ if k.upper() in ('OPENAI_API_KEY','ANTHROPIC_API_KEY','GEMINI_API_KEY','XAI_API_KEY','OLLAMA_API_KEY')))", cfg);
      expect(out).toBe(`${P}stdout:\n[]\n\nexit_code: 0`);
    } finally {
      delete process.env.OPENAI_API_KEY;
      delete process.env.GEMINI_API_KEY;
    }
  });
});
