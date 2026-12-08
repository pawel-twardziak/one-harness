import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  TraeBashSession, createTraeBashTool, executeTraeBash, TRAE_BASH_DESCRIPTION, traeResultText,
} from "../../src/tools/trae-bash.js";
import { spawnShell, decodeOutput } from "../../src/core/process.js";
import { toShellPath } from "../../src/core/paths.js";
import { loadRunConfig, type RunConfig } from "../../src/core/run-config.js";

// Verbatim from XZ-X/tool-arch-study fd3fbbe, trae_agent/tools/bash_tool.py (get_description / get_parameters).
const DESC = `Run commands in a bash shell
* When invoking this tool, the contents of the "command" parameter does NOT need to be XML-escaped.
* You have access to a mirror of common linux and python packages via apt and pip.
* State is persistent across command calls and discussions with the user.
* To inspect a particular line range of a file, e.g. lines 10-25, try 'sed -n 10,25p /path/to/the/file'.
* Please avoid commands that may produce a very large amount of output.
* Please run long lived commands in the background, e.g. 'sleep 10 &' or start a server in the background.
`;
// agent/base.py, tool result limit (10 000 chars, last part kept)
const TOO_LONG = "\nThe tool output is too long. Only show the last 10000 characters here.";

let base: string;
let cfg: RunConfig;
let sessions: TraeBashSession[] = [];
const mk = (opts?: { timeoutMs?: number }) => { const s = new TraeBashSession(cfg, opts); sessions.push(s); return s; };
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "trae a b-"));
  cfg = { ...loadRunConfig(), workspaceDir: base, artifactsDir: join(base, "art") };
});
afterEach(async () => {
  await Promise.all(sessions.map((s) => s.close()));
  sessions = [];
  rmSync(base, { recursive: true, force: true });
});

async function psOut(): Promise<string> {
  const ps = spawnShell("ps -ef", { cwd: base });
  const chunks: Buffer[] = [];
  ps.stdout!.on("data", (c) => chunks.push(c));
  await new Promise((res) => ps.on("close", res));
  return decodeOutput(Buffer.concat(chunks));
}

describe("tool definition", () => {
  it("matches bash_tool.py", () => {
    expect(TRAE_BASH_DESCRIPTION).toBe(DESC);
    const tool = createTraeBashTool(() => mk());
    expect(tool.name).toBe("bash");
    expect(tool.description).toBe(DESC);
    const s = tool.parameters as any;
    expect(Object.keys(s.properties)).toEqual(["command", "restart"]);
    expect(s.properties.command).toEqual({ type: "string", description: "The bash command to run." });
    expect(s.properties.restart).toEqual({ type: ["null", "boolean"], description: "Set to true to restart the bash session." });
    expect(s.required).toEqual(["command", "restart"]);
    expect(s.additionalProperties).toBe(false);
  });
});

describe("TraeBashSession", () => {
  it("runs each command in a subshell: cd does not persist, a background process does", async () => {
    const s = mk();
    const cwd = await s.run("pwd");
    expect(cwd).toMatch(/trae a b-/); // the workspace, in Git Bash form (msys mounts the Windows temp dir at /tmp)
    expect(await s.run("cd /usr")).toBe("");
    expect(await s.run("pwd")).toBe(cwd);
    expect(await s.run("X=1; echo $X")).toBe("1");
    expect(await s.run("echo [$X]")).toBe("[]");
    const pid = (await s.run("sleep 41337 & echo $!")).trim();
    expect(pid).toMatch(/^\d+$/);
    expect(await s.run(`kill -0 ${pid} && echo alive`)).toBe("alive");
    expect(await psOut()).toContain("sleep 41337");
    await s.run(`kill ${pid}`); // a background process outlives its subshell, so close() cannot find it
  });

  it("returns stdout, and stderr after 'Error: '", async () => {
    const s = mk();
    expect(await s.run("echo out; echo err >&2")).toBe("out\nError: err");
    expect(await s.run("echo err >&2")).toBe("Error: err");
  });

  it("does not mix up output without a trailing newline or text that looks like a marker", async () => {
    const s = mk();
    expect(await s.run("printf abc")).toBe("abc");
    expect(await s.run("printf 'a\\nb'")).toBe("a\nb");
    expect(await s.run("echo '<<exit>>'; echo after")).toBe("<<exit>>\nafter");
    expect(await s.run("echo second")).toBe("second");
  });

  it("times out with the original message and the next call runs in a new session", async () => {
    const s = mk({ timeoutMs: 1000 });
    const r = await s.run("echo partial; sleep 3");
    expect(r).toBe("partial\nError: \nBash session timed out, please restart the tool.");
    expect(await s.run("echo again")).toBe("again");
  });

  it("restart returns the original message and drops background state", async () => {
    const s = mk();
    expect(await s.restart()).toBe("tool has been restarted.");
    expect(await s.run("echo ok")).toBe("ok");
  });

  it("restart wins over command (original execute)", async () => {
    const s = mk();
    expect(await executeTraeBash(s, { command: "echo nope", restart: true })).toBe("tool has been restarted.");
    expect(await executeTraeBash(s, { command: "", restart: true })).toBe("tool has been restarted.");
  });

  it("tells the model the session has exited until it is restarted", async () => {
    const s = mk();
    await s.run("echo hi");
    const r = await s.run("kill -9 $$");
    expect(r).toMatch(/^Error: bash has exited with returncode -?\d+\. tool must be restarted\.$/);
    expect(await s.run("echo hi")).toMatch(/^Error: bash has exited with returncode/);
    expect(await s.restart()).toBe("tool has been restarted.");
    expect(await s.run("echo hi")).toBe("hi");
  });

  it("kills the command's process tree on abort, resolves promptly and resets the session", async () => {
    const s = mk();
    const ac = new AbortController();
    const t0 = Date.now();
    const p = s.run("sleep 31338; echo never", ac.signal);
    setTimeout(() => ac.abort(), 500);
    await expect(p).rejects.toThrow(/abort/i);
    expect(Date.now() - t0).toBeLessThan(10000);
    expect(await psOut()).not.toContain("sleep 31338");
    expect(await s.run("echo fresh")).toBe("fresh");
  });

  it("an already aborted signal runs nothing", async () => {
    const s = mk();
    const ac = new AbortController();
    ac.abort();
    await expect(s.run(`touch '${toShellPath(join(base, "x"))}'`, ac.signal)).rejects.toThrow(/abort/i);
    expect(await s.run(`test -e '${toShellPath(join(base, "x"))}' && echo yes || echo no`)).toBe("no");
  });

  it("truncates to the last 10000 chars with the original suffix", async () => {
    const s = mk();
    const r = await s.run("i=0; while [ $i -lt 3000 ]; do echo line$i; i=$((i+1)); done");
    expect(r.endsWith("line2999" + TOO_LONG)).toBe(true);
    expect(r.length).toBe(10000 + TOO_LONG.length);
    const exact = await s.run("head -c 9999 /dev/zero | tr '\\0' x");
    expect(exact).toBe("x".repeat(9999));
  });

  it("binary output does not throw", async () => {
    const s = mk();
    const r = await s.run("head -c 5000 /dev/urandom; printf '\\377\\376'");
    expect(typeof r).toBe("string");
    expect(r).toContain("�");
    expect(await s.run("echo after")).toBe("after");
  });

  it("works in a workspace path with a space", async () => {
    const s = mk();
    expect(await s.run("pwd")).toContain("trae a b-");
  });
});

describe("traeResultText", () => {
  it("formats like _tool_call_result_to_string and limits result and error separately", () => {
    expect(traeResultText({ output: "o", error: "e" })).toBe("o\nError: e");
    expect(traeResultText({ output: null, error: "e" })).toBe("Error: e");
    expect(traeResultText({ output: "  x \n" })).toBe("x");
    expect(traeResultText({ output: "a".repeat(10001) })).toBe("a".repeat(10000) + TOO_LONG);
    expect(traeResultText({ error: "b".repeat(10001) })).toBe(
      "Error: " + "b".repeat(10000) + "\nThe tool error is too long. Only show the last 10000 characters here.",
    );
  });
});

describe("executeTraeBash argument handling", () => {
  it("missing command returns the original error and runs nothing", async () => {
    const s = mk();
    expect(await executeTraeBash(s, {})).toBe("Error: No command provided for the bash tool");
    expect(await executeTraeBash(s, null as any)).toBe("Error: No command provided for the bash tool");
    expect(await executeTraeBash(s, { command: "echo ok" })).toBe("ok");
  });
});

describe("environment", () => {
  it("the shell gets only a minimal environment", async () => {
    process.env.TRAE_TEST_LEAK = "leaked";
    try {
      const s = mk();
      expect(await s.run("echo [${TRAE_TEST_LEAK-unset}] [${HOME:+home}] [${PATH:+path}] [${TEMP:+temp}]")).toBe("[unset] [home] [path] [temp]");
    } finally { delete process.env.TRAE_TEST_LEAK; }
  });
});
