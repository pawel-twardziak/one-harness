// Source: microsoft/FreeHand (MIT) commit 67dfee3, src/freehand/runtime/agent.py:
// tool_specs/_tool_specs (description, parameters), invalid_arguments and tool_bash (checks, result format).
// The process handling is our implementation.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { userInfo } from "node:os";
import { randomUUID } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { spawnShell, killTree, killTagged, decodeOutput, procTag } from "../core/process.js";
import { truncateMiddle } from "../core/truncate.js";
import { loadRunConfig, type RunConfig } from "../core/run-config.js";
import { toShellPath } from "../core/paths.js";

/** _tool_specs: "description" ({user} is filled in at registration). */
export const FREEHAND_BASH_DESCRIPTION =
  "Run a bash command (bash -lc) as {user} in the workdir from config.json. Returns combined stdout+stderr and the exit code; the process group is killed after timeout_s seconds (default from config.json). For a job that should keep running, start it detached and log to a file: nohup CMD > LOG 2>&1 &  then read LOG later.";

/** tool_specs: properties["description"]["description"]. */
export const FREEHAND_DESCRIPTION_PARAM =
  "Required: a clear, concise description of what this command does, in active voice and in the person's language. Never use words like 'complex' or 'risk'; just describe what it does. Use plain words, not internal reasoning. Do not echo the command's text, flags or file paths: the person often reads this description without seeing the command. For simple commands (git, npm, standard CLI tools), keep it brief (about 5–10 English words, or similarly concise in the person's language): ls → 'List files in current directory'; git status → 'Show working tree status'; npm install → 'Install package dependencies'. For commands harder to parse at a glance (pipes, obscure flags, etc.), add enough context to clarify what they do: find . -name '*.tmp' -delete → 'Find and delete temporary files recursively'; git reset --hard origin/main → 'Discard all local changes and match remote main'; curl -s url | jq '.data[]' → 'Fetch JSON from URL and extract data array elements'.";

export const freehandBashDescription = (user: string) => FREEHAND_BASH_DESCRIPTION.replace("{user}", user);

const DEFAULT_TIMEOUT_S = 120; // tool_bash: cfg bash_timeout_s or 120
const OUTPUT_MAX_CHARS = 40000; // tool_bash: cfg tool_output_max_chars or 40000

export async function runFreehandBash(
  p: { command: string; timeout_s?: number; description: string },
  cfg: RunConfig,
  signal?: AbortSignal,
): Promise<string> {
  // invalid_arguments
  const a: any = p;
  if (a === null || typeof a !== "object" || Array.isArray(a)) return "bash: arguments must be a JSON object; nothing was run";
  if (typeof a.command !== "string") {
    return `bash: missing or invalid argument(s) command; nothing was run. Received: ${JSON.stringify(a).slice(0, 500)}`;
  }
  // The brief rejects numeric strings too (Pi's schema says integer), stricter than FreeHand, which accepts digit strings.
  if (a.timeout_s !== undefined && (typeof a.timeout_s !== "number" || !Number.isFinite(a.timeout_s))) {
    return "bash: timeout_s must be a number of seconds; nothing was run";
  }
  // tool_bash
  const timeout = Math.trunc(a.timeout_s ?? DEFAULT_TIMEOUT_S);
  if (timeout < 1 || timeout > 86400) return `bash: timeout_s must be between 1 and 86400 seconds, got ${timeout}; the command was not run`;

  const outDir = join(cfg.artifactsDir, "outputs");
  mkdirSync(outDir, { recursive: true });
  const outFile = join(outDir, `bash-${Date.now()}-${randomUUID().slice(0, 8)}.txt`);
  writeFileSync(outFile, "");

  // The shell itself appends stdout and stderr (interleaved, as FreeHand's single file) to the output file.
  const script = `exec >> '${toShellPath(outFile)}' 2>&1\n${a.command}`;
  const t1 = Date.now();
  const child = spawnShell(script, { cwd: cfg.workspaceDir, login: true });

  const outcome = await new Promise<{ code: number | null } | "timeout" | "aborted">((resolve) => {
    const timer = setTimeout(() => done("timeout"), timeout * 1000);
    const done = (v: { code: number | null } | "timeout" | "aborted") => { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); resolve(v); };
    const onAbort = () => done("aborted");
    if (signal?.aborted) return onAbort();
    signal?.addEventListener("abort", onAbort, { once: true });
    child.once("close", (code) => done({ code }));
    child.once("error", () => done({ code: -1 }));
  });

  if (outcome === "aborted" || outcome === "timeout") {
    if (child.pid) await killTree(child.pid);
    if (outcome === "aborted") throw new Error("bash: command aborted");
  }

  const dur = (Date.now() - t1) / 1000;
  const text = decodeOutput(readFileSync(outFile));
  const shown = truncateMiddle(text, OUTPUT_MAX_CHARS, toShellPath(outFile));
  const tail = outcome === "timeout" ? `[killed after ${timeout}s timeout]` : `[exit ${outcome.code}, ${dur.toFixed(1)}s]`;
  return (shown.trim() ? shown.replace(/\n+$/, "") + "\n" : "") + tail;
}

export function createFreehandBashTool() {
  return {
    name: "bash",
    label: "bash",
    description: freehandBashDescription(userInfo().username),
    parameters: Type.Object(
      {
        command: Type.String(),
        timeout_s: Type.Optional(Type.Integer({ description: "seconds before the command is killed" })),
        description: Type.String({ description: FREEHAND_DESCRIPTION_PARAM }),
      },
      { additionalProperties: false },
    ),
    async execute(_id: string, params: any, signal?: AbortSignal) {
      const text = await runFreehandBash(params, loadRunConfig(), signal);
      return { content: [{ type: "text" as const, text }], details: {} };
    },
  };
}

export default function (pi: ExtensionAPI) {
  procTag(); // before any command: Pi's own processes and ours carry the same tag
  pi.registerTool(createFreehandBashTool() as any);
  // Background and orphaned processes (e.g. `nohup ... &`) must not outlive the session.
  pi.on("session_shutdown", async () => { await killTagged(procTag()); });
}
