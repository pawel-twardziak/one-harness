// Source: XZ-X/tool-arch-study (MIT) commit fd3fbbe: agent_src/trae-agent/trae_agent/tools/subagent_search_tool.py
// (tool name, parameter, execute), tools/descriptions/code_context_tool.md (description), tools/base.py (get_input_schema),
// analyze_tools/context_subagent/main_context_subagent.py (query_context_subagent: result = final_output + "\n\n" + snippets,
// failure text) and agent/base.py (10 000-char tool result limit, via traeResultText).
// The original asks an MCP server that runs an OpenAI Agents SDK loop in Docker; here the subagent is a child Pi process.
// Extra (not in the original, invisible to the model): the child's run directory <artifactsDir>/subagent-<n>/ and one line
// per call in <artifactsDir>/subagent-usage.jsonl, which computeMetrics adds to the run totals and reports separately.
import { spawn as nodeSpawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { killTagged, killTree, procTag } from "../core/process.js";
import { loadRunConfig, type RunConfig } from "../core/run-config.js";
import { effectiveLimits } from "../variants/schema.js";
import { computeMetrics, lastRequestFailed, parseJsonl } from "../runner/events.js";
import { buildPiInvocation, piProcessEnv, resolvePiEntry } from "../runner/invocation.js";
import { renderSnippets, type ContextSpan } from "./record-context.js";
import { traeResultText } from "./trae-bash.js";

/** code_context_tool.md, stripped as subagent_search_tool.py does (`.read().strip()`). */
export const FIND_CODE_CONTEXT_DESCRIPTION = `Searches the repository and returns **verbatim code snippets with line numbers** that are relevant to a natural-language query.

### Purpose
Use this tool to retrieve grounded, in-repo context before making coding decisions—e.g., to locate implementations, definitions, configuration wiring, entrypoints, or tests tied to a feature/bug.

### Input (protocol)
A single natural-language query describing what you want to find. Good queries:
- Describe the behavior or concept you’re investigating (“rate limiting”, “retry backoff”, “auth refresh”)
- Include any known identifiers (function/class names, config keys, error strings, endpoints)
- Add scope hints when helpful (“server”, “cli”, “typescript”, “grpc”, “payment flow”)

### Output (protocol)
A set of **snippets**. Each snippet contains:
- \`filename\` (repo-relative path)
- \`start_line\` / \`end_line\` (1-indexed, inclusive)
- the **exact file content** for that range (verbatim, with line numbers)
- an optional short \`comment\` explaining relevance

### Semantics / guarantees
- The tool searches the repo, opens files, and returns only **verified** snippet content it actually read.
- Results are intended to be directly used as context for downstream reasoning or edits.
- If no relevant context is found, the tool returns an empty result (or clearly indicates lack of matches).

### Usage tips
- If results are too broad, rerun with more specific identifiers or file/module hints.
- If you suspect configuration indirection, include terms like \`config\`, \`env\`, \`settings\`, \`flag\`, or the exact key name.`;

/** query_context_subagent: what the model gets when the subagent fails. */
export const SUBAGENT_FAILED_TEXT = "Your query is too complex. Please try to be more specific.";

/** Original run_agent max_turns=50 (main_context_subagent.py). */
export const SUBAGENT_MAX_TURNS = 50;

/** Tool.get_input_schema: the one parameter is required. */
export const FIND_CODE_CONTEXT_PARAMETERS = Type.Unsafe({
  type: "object",
  properties: { query: { type: "string", description: "The query to search for code context." } },
  required: ["query"],
  additionalProperties: false,
});

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);

/** The child's RunConfig: same model, thinking and workspace; bash plus the recording tools; own step limit. */
export function subagentConfig(parent: RunConfig, n: number): RunConfig {
  const runDir = join(parent.artifactsDir, `subagent-${n}`);
  const limits = { maxTurns: SUBAGENT_MAX_TURNS };
  // The child's limits extension uses cfg.limits as given: the step limit plus the default time limit.
  return {
    runId: `${parent.runId}-subagent-${n}`,
    runDir,
    workspaceDir: parent.workspaceDir,
    artifactsDir: join(runDir, "artifacts"),
    ctxDir: join(runDir, "ctx"),
    variant: {
      name: "ms-context-subagent", source: "ms-context-subagent.md", deviations: [],
      tools: ["bash", "record-context"], prompt: "ms-context-subagent.md",
      context: { mode: "pi", compaction: true }, settings: parent.variant.settings, limits,
    },
    model: parent.model,
    thinking: parent.thinking,
    limits: effectiveLimits(limits),
    taskName: parent.taskName,
    piEntry: parent.piEntry || resolvePiEntry(),
  };
}

/** The text of the last assistant message (the subagent's final_output). */
function finalText(events: unknown[]): string {
  for (let i = events.length - 1; i >= 0; i--) {
    const m = (events[i] as Rec | null)?.message;
    if ((events[i] as Rec | null)?.type === "message_end" && isRec(m) && m.role === "assistant") {
      const c = m.content;
      if (typeof c === "string") return c;
      if (Array.isArray(c)) return c.map((p) => (isRec(p) && p.type === "text" && typeof p.text === "string" ? p.text : "")).join("");
      return "";
    }
  }
  return "";
}

function readSpans(runDir: string): ContextSpan[] {
  try {
    const v = JSON.parse(readFileSync(join(runDir, "spans.json"), "utf8"));
    return Array.isArray(v) ? (v as ContextSpan[]) : [];
  } catch { return []; }
}

export interface SubagentOpts { signal?: AbortSignal; spawn?: typeof nodeSpawn }

/**
 * Runs one subagent to the end and builds the result for the main agent. Its usage (tokens, Pi's cost) goes to the
 * parent's subagent-usage.jsonl. `pi.appendUsage()` is not used: the usage is already reported through that file.
 * An aborted call kills the child and returns at once.
 */
export async function runSubagent(parent: RunConfig, n: number, query: string, opts: SubagentOpts = {}): Promise<string> {
  const cfg = subagentConfig(parent, n);
  mkdirSync(cfg.artifactsDir, { recursive: true });
  mkdirSync(cfg.ctxDir, { recursive: true });
  const eventsFile = join(cfg.runDir, "events.jsonl");
  const stderrFile = join(cfg.runDir, "stderr.log");
  writeFileSync(eventsFile, "");
  writeFileSync(stderrFile, "");

  const exit: { code: number | null } = { code: null };
  let failed = false;
  const signal = opts.signal;
  // The child's processes carry a sub-tag of the run's: killed when the subagent ends, and by the run-end sweep.
  const tag = `${procTag()}/sub-${n}`;
  if (!signal?.aborted) {
    const inv = buildPiInvocation(cfg, query, { procTag: tag });
    const child = (opts.spawn ?? nodeSpawn)(inv.command, inv.args, {
      cwd: inv.cwd, env: piProcessEnv(inv), stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end();
    child.stdout!.on("data", (d: Buffer) => appendFileSync(eventsFile, d));
    child.stderr!.on("data", (d: Buffer) => appendFileSync(stderrFile, d));
    let onAbort = () => {};
    const aborted = new Promise<"aborted">((res) => {
      onAbort = () => { if (child.pid) void killTree(child.pid); res("aborted"); };
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    const closed = new Promise<"closed">((res) => {
      child.on("error", (e) => { failed = true; appendFileSync(stderrFile, `spawn error: ${e.message}\n`); res("closed"); });
      child.on("close", (c) => { exit.code = c; res("closed"); });
    });
    const how = await Promise.race([closed, aborted]);
    signal?.removeEventListener("abort", onAbort);
    if (how === "aborted") failed = true;
    await killTagged(tag);
  } else failed = true;

  const events = parseJsonl(readFileSync(eventsFile));
  const m = computeMetrics(events, { artifactsDir: cfg.artifactsDir, ctxDir: cfg.ctxDir });
  mkdirSync(parent.artifactsDir, { recursive: true });
  appendFileSync(join(parent.artifactsDir, "subagent-usage.jsonl"), JSON.stringify({ tokens: m.totalTokens, costUsd: m.costUsd }) + "\n");

  // A Pi error, a limit hit or an abort is the original's exception path: the generic failure text.
  if (failed || exit.code !== 0 || lastRequestFailed(events) || existsSync(join(cfg.artifactsDir, "limit.json"))) return SUBAGENT_FAILED_TEXT;
  return finalText(events) + "\n\n" + renderSnippets(readSpans(cfg.runDir), parent.workspaceDir);
}

export function createFindCodeContextTool(getConfig: () => RunConfig, opts: { spawn?: typeof nodeSpawn } = {}) {
  let calls = 0;
  return {
    name: "find_code_context",
    label: "find_code_context",
    description: FIND_CODE_CONTEXT_DESCRIPTION,
    parameters: FIND_CODE_CONTEXT_PARAMETERS,
    async execute(_id: string, params: unknown, signal?: AbortSignal) {
      const query = isRec(params) ? params.query : undefined;
      if (typeof query !== "string") {
        const text = traeResultText({ error: "Error searching for code context: 'query'" });
        return { content: [{ type: "text" as const, text }], details: {} };
      }
      const cfg = getConfig();
      // Continue after existing subagent-<n> directories (a restarted session must not overwrite them).
      if (calls === 0 && existsSync(cfg.artifactsDir)) {
        calls = readdirSync(cfg.artifactsDir).filter((f) => /^subagent-\d+$/.test(f)).length;
      }
      const n = ++calls;
      const out = await runSubagent(cfg, n, query, { signal, spawn: opts.spawn });
      return { content: [{ type: "text" as const, text: traeResultText({ output: out }) }], details: {} };
    },
  };
}

export default function (pi: ExtensionAPI) {
  const cfg = loadRunConfig();
  pi.registerTool(createFindCodeContextTool(() => cfg) as any);
}
