// Source: Philipp Schmid, talk "I deleted 90 percent of my harness" (YouTube AnUH-wLTizU), slide 11.
// Tool description and parameter names are verbatim from the slide; the rest is our implementation (MIT).
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { spawnShell, killTree, killTagged, decodeOutput, procTag } from "../core/process.js";
import { truncateHeadTailLines, saveFullOutput } from "../core/truncate.js";
import { loadRunConfig, type RunConfig } from "../core/run-config.js";
import { toShellPath } from "../core/paths.js";

export const DESCRIPTION =
  "Run a command in the current workspace. Each call is a clean subshell starting in the working directory. A command still running after 120 seconds moves to the background and keeps running: the call returns its pid and log path. Inspect the log with tail, stop it with kill. Output keeps 400 head and 400 tail lines, the full output is saved as a file.";

const DEFAULT_ASYNC_MS = 120000;

export interface SchmidResult {
  text: string;
  isError?: boolean;
  backgrounded?: { pid: number; log: string };
}

export async function runSchmidBash(
  p: { command: string; description: string; async_after_ms?: number },
  cfg: RunConfig,
  signal?: AbortSignal,
): Promise<SchmidResult> {
  const err = (m: string): SchmidResult => ({ text: `Error: ${m}`, isError: true });
  if (!p || typeof p.command !== "string" || !p.command) return err("missing required parameter 'command' (string).");
  if (typeof p.description !== "string" || !p.description) return err("missing required parameter 'description' (string). The command was not run.");
  const after = p.async_after_ms ?? DEFAULT_ASYNC_MS;
  if (typeof after !== "number" || !Number.isInteger(after) || after < 0) return err("'async_after_ms' must be a non-negative integer. The command was not run.");

  const bgDir = join(cfg.artifactsDir, "bg");
  mkdirSync(bgDir, { recursive: true });
  const id = `${Date.now()}-${randomUUID().slice(0, 8)}`;
  const logFile = join(bgDir, `${id}.log`);
  const pidFile = join(bgDir, `${id}.pid`);
  writeFileSync(logFile, "");

  // `$$` is the shell's own (msys) pid, the one `kill` inside Git Bash understands.
  // The shell itself redirects stdout and stderr to the log, so the log is complete independent
  // of Node and nothing accumulates in memory after the hand-off.
  // The command runs in a background subshell that the shell waits for: a TERM to the reported pid (`kill <pid>`, as
  // the description says) then reaches the trap, which stops the shell's whole process group, i.e. the command and its
  // children; a shell waiting on a foreground command would only run the trap after the command ended. The command
  // text travels in OH_SCHMID_COMMAND (unset before it runs), so it is not parsed as part of this script. `$$` in the
  // command is still the reported pid. As usual for `&` in a non-interactive shell, the command ignores SIGINT/SIGQUIT.
  const script =
    `echo $$ > '${toShellPath(pidFile)}'\nexec >> '${toShellPath(logFile)}' 2>&1\n` +
    `trap 'trap - TERM; kill -TERM -- -$$ 2>/dev/null; exit 143' TERM\n` +
    `( eval -- "unset OH_SCHMID_COMMAND; $OH_SCHMID_COMMAND" ) &\nwait $!`;
  const child = spawnShell(script, { cwd: cfg.workspaceDir, env: { OH_SCHMID_COMMAND: p.command } });

  const outcome = await new Promise<{ code: number | null } | "timeout" | "aborted">((resolve) => {
    const timer = setTimeout(() => resolve("timeout"), after);
    const done = (v: { code: number | null } | "aborted") => { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); resolve(v); };
    const onAbort = () => done("aborted");
    if (signal?.aborted) return onAbort();
    signal?.addEventListener("abort", onAbort, { once: true });
    child.once("close", (code) => done({ code }));
    child.once("error", () => done({ code: -1 }));
  });

  if (outcome === "aborted") {
    if (child.pid) await killTree(child.pid);
    return { text: "Error: command aborted.", isError: true };
  }

  if (outcome === "timeout") {
    let pid = child.pid ?? 0;
    try { const n = Number(readFileSync(pidFile, "utf8").trim()); if (n > 0) pid = n; } catch { /* keep the Windows pid */ }
    const log = toShellPath(logFile);
    return {
      text: `Command still running after ${after} ms; moved to the background. pid: ${pid}, log: ${log}`,
      backgrounded: { pid, log },
    };
  }

  const full = decodeOutput(readFileSync(logFile));
  const nl = full.endsWith("\n");
  const body = nl ? full.slice(0, -1) : full;
  let text = full;
  if (body.split("\n").length > 800) {
    const file = toShellPath(saveFullOutput(join(cfg.artifactsDir, "outputs"), "bash", full));
    text = truncateHeadTailLines(body, 400, 400, file) + (nl ? "\n" : "");
  }
  if (outcome.code !== 0) text += `${text && !text.endsWith("\n") ? "\n" : ""}[exit code: ${outcome.code}]`;
  return { text };
}

export function createSchmidBashTool() {
  return {
    name: "bash",
    label: "bash",
    description: DESCRIPTION,
    parameters: Type.Object({
      command: Type.String({ description: "the command to run" }),
      description: Type.String({ description: "short summary" }),
      async_after_ms: Type.Optional(Type.Integer({ description: "default 120000", default: DEFAULT_ASYNC_MS })),
    }),
    async execute(_id: string, params: any, signal?: AbortSignal) {
      const r = await runSchmidBash(params, loadRunConfig(), signal);
      if (r.isError) throw new Error(r.text);
      return { content: [{ type: "text" as const, text: r.text }], details: r.backgrounded ?? {} };
    },
  };
}

export default function (pi: ExtensionAPI) {
  procTag(); // before any command: Pi's own processes and ours carry the same tag
  pi.registerTool(createSchmidBashTool() as any);
  // Commands moved to the background, and anything started with `&`, must not outlive the session.
  pi.on("session_shutdown", async () => { await killTagged(procTag()); });
}
