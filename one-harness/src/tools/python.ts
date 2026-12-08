// Source: XZ-X/tool-arch-study (MIT) commit fd3fbbe, agent_src/simple-agent/simple_agent/tools.py
// (DockerPythonExecutor.execute_code, _truncate) and agent.py (python-interface loop, lines ~579-630).
// Step 1 findings, which fix the semantics here:
//  - Interpreter state does NOT persist: each <python> block runs as a fresh process
//    (tools.py: `cat > /tmp/_agent_code.py && cd <repo> && python3 /tmp/_agent_code.py`, script deleted afterwards).
//    The filesystem persists. Our version writes the code to a temp script under <artifactsDir>/python/.
//  - Timeout: command_timeout_sec = 120 (agent.py:104). On timeout the result text is exactly
//    "stderr:\nPython execution timed out after 120s\nexit_code: 124" (tools.py, TimeoutExpired branch).
//  - Result format: "stdout:\n<stdout>" and "stderr:\n<stderr>" (each only when non-empty, each cut at
//    16384 characters + "\n\n... [truncated N characters]"), joined with "\n", then "exit_code: <n>".
//    A nonzero exit (traceback) is an ordinary result, not a tool error.
//  - agent.py:624-625 prefixes the output with "[Python execution result]\n" before it goes back to the
//    model as a user message (several blocks per turn get "[Python block i result]"; we have one call per
//    tool call), so the prefix is part of our tool result.
//  - The original has no tool description (the model writes blocks); the description below is ours.
//  - The shell is not restricted: subprocess works. text=True means universal newlines (\r\n -> \n).
// Ours: interpreter is `python` from PATH, UTF-8 forced via PYTHONIOENCODING/PYTHONUTF8, code is passed in a
// file (not -c: Windows command-line limit), abort kills the process tree.
import { spawn } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { killTree, killTagged, decodeOutput, procTag, PROC_TAG_VAR } from "../core/process.js";
import { loadRunConfig, type RunConfig } from "../core/run-config.js";
import { withoutProviderKeys } from "../core/provider-keys.js";

export const PYTHON_DESCRIPTION =
  "Execute Python code at the project root directory. Each call runs in a fresh Python process; variables and imports do not persist between calls, files do. Returns stdout, stderr and the exit code.";

const MAX_OUTPUT_CHARS = 16_384; // _MAX_OUTPUT_CHARS
const TIMEOUT_SEC = 120; // command_timeout_sec

/** _truncate: counts characters like Python's len() (code points). */
function truncate(text: string, limit = MAX_OUTPUT_CHARS): string {
  const chars = Array.from(text);
  if (chars.length <= limit) return text;
  return chars.slice(0, limit).join("") + `\n\n... [truncated ${chars.length - limit} characters]`;
}

const universal = (s: string) => s.replace(/\r\n?/g, "\n");

export async function runPython(code: string, cfg: RunConfig, signal?: AbortSignal, timeoutSec = TIMEOUT_SEC): Promise<string> {
  if (typeof code !== "string") {
    return `python: missing or invalid argument 'code'; nothing was run. Received: ${JSON.stringify({ code }).slice(0, 500)}`;
  }
  const dir = join(cfg.artifactsDir, "python");
  mkdirSync(dir, { recursive: true });
  const script = join(dir, `_agent_code-${randomUUID().slice(0, 8)}.py`);
  writeFileSync(script, code, "utf8");

  const out: Buffer[] = [];
  const err: Buffer[] = [];
  try {
    const child = spawn("python", [script], {
      cwd: cfg.workspaceDir,
      // Provider API keys never reach the model's code.
      env: { ...withoutProviderKeys(process.env), [PROC_TAG_VAR]: procTag(), PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32",
    });
    child.stdout!.on("data", (d) => out.push(d));
    child.stderr!.on("data", (d) => err.push(d));

    const outcome = await new Promise<{ code: number | null } | "timeout" | "aborted">((resolve) => {
      const timer = setTimeout(() => done("timeout"), timeoutSec * 1000);
      const done = (v: { code: number | null } | "timeout" | "aborted") => { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); resolve(v); };
      const onAbort = () => done("aborted");
      if (signal?.aborted) return onAbort();
      signal?.addEventListener("abort", onAbort, { once: true });
      child.once("close", (c) => done({ code: c }));
      child.once("error", (e) => { err.push(Buffer.from(String(e.message))); done({ code: -1 }); });
    });

    if (outcome === "aborted" || outcome === "timeout") {
      if (child.pid) await killTree(child.pid);
      if (outcome === "aborted") throw new Error("python: execution aborted");
      return `[Python execution result]\nstderr:\nPython execution timed out after ${timeoutSec}s\nexit_code: 124`;
    }

    const stdout = universal(decodeOutput(Buffer.concat(out)));
    const stderr = universal(decodeOutput(Buffer.concat(err)));
    const parts: string[] = [];
    if (stdout) parts.push(`stdout:\n${truncate(stdout)}`);
    if (stderr) parts.push(`stderr:\n${truncate(stderr)}`);
    parts.push(`exit_code: ${outcome.code}`);
    return `[Python execution result]\n${parts.join("\n")}`;
  } finally {
    try { rmSync(script, { force: true }); } catch { /* the killed process may still hold it */ }
  }
}

export function createPythonTool() {
  return {
    name: "python",
    label: "python",
    description: PYTHON_DESCRIPTION,
    parameters: Type.Object(
      { code: Type.String({ description: "The Python code to execute." }) },
      { additionalProperties: false },
    ),
    async execute(_id: string, params: any, signal?: AbortSignal) {
      const text = await runPython(params?.code, loadRunConfig(), signal);
      return { content: [{ type: "text" as const, text }], details: {} };
    },
  };
}

export default function (pi: ExtensionAPI) {
  procTag(); // before any command: Pi's own processes and ours carry the same tag
  pi.registerTool(createPythonTool() as any);
  // Background and orphaned processes (e.g. `nohup ... &`) must not outlive the session.
  pi.on("session_shutdown", async () => { await killTagged(procTag()); });
}
