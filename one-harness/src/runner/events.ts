// Parses Pi's `--mode json` event stream and derives run metrics from it.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { countShellCommands } from "./shell-count.js";

/**
 * Splits a JSONL buffer on LF only (U+2028/U+2029 are not separators), strips a preceding CR, skips
 * blank and unparseable lines, and drops a final record that has no terminating LF (incomplete write).
 */
export function parseJsonl(buf: Buffer): unknown[] {
  const out: unknown[] = [];
  let start = 0;
  for (;;) {
    const nl = buf.indexOf(0x0a, start);
    if (nl === -1) break; // remainder is an incomplete record
    let end = nl;
    if (end > start && buf[end - 1] === 0x0d) end--;
    const line = buf.toString("utf8", start, end);
    start = nl + 1;
    if (line.trim() === "") continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      /* skip malformed record */
    }
  }
  return out;
}

/**
 * Pi in --mode json exits 0 even when its last request failed. A run whose final assistant message has
 * stopReason "error" ended on that failure; an error followed by more model calls (e.g. the self-managed
 * revert continuing the run) does not count.
 */
export function lastRequestFailed(events: unknown[]): boolean {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i] as { type?: string; message?: { role?: string; stopReason?: string } } | null;
    if (e?.type === "message_end" && e.message?.role === "assistant") return e.message.stopReason === "error";
  }
  return false;
}

/**
 * totalTokens and costUsd include subagent usage (it is also reported separately in `subagent`).
 * The input/output/cache breakdown and maxContextTokens are parent-only: subagent-usage.jsonl holds
 * a single `tokens` figure per record. Token and cost figures include the summarisation requests of
 * Pi's compaction (`compaction_end.result.usage`); `compactions` counts them, `modelCalls` does not.
 */
export interface RunMetrics {
  modelCalls: number;
  toolCalls: number;
  toolCallsByName: Record<string, number>;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  costUsd: number;
  maxContextTokens: number;
  toolTimeMs: number;
  shellCommands: number;
  bashCalls: number;
  subagent: { tokens: number; costUsd: number };
  contextEdits: number;
  contextEditSizes: { before: number; after: number }[];
  compactions: number;
  /** Distinct thinking levels Pi recorded on the counted assistant messages, in order of first use. */
  thinkingLevels: string[];
}

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

function readJsonlFile(file: string): Rec[] {
  if (!existsSync(file)) return [];
  return parseJsonl(readFileSync(file)).filter(isRec);
}

/**
 * Metrics from the events of one run. Token and cost figures come from the assistant `message_end`
 * (authoritative); `message_update.usage` is cumulative and is used only for a message that never
 * reached `message_end` (interrupted run).
 */
export function computeMetrics(events: unknown[], dirs: { artifactsDir: string; ctxDir: string }): RunMetrics {
  const m: RunMetrics = {
    modelCalls: 0, toolCalls: 0, toolCallsByName: {}, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0,
    cacheWriteTokens: 0, totalTokens: 0, costUsd: 0, maxContextTokens: 0, toolTimeMs: 0, shellCommands: 0,
    bashCalls: 0, subagent: { tokens: 0, costUsd: 0 }, contextEdits: 0, contextEditSizes: [], compactions: 0, thinkingLevels: [],
  };
  const addUsage = (u: unknown, context = true) => {
    const usage = isRec(u) ? u : {};
    const input = num(usage.input), cacheRead = num(usage.cacheRead), cacheWrite = num(usage.cacheWrite);
    m.inputTokens += input;
    m.outputTokens += num(usage.output);
    m.cacheReadTokens += cacheRead;
    m.cacheWriteTokens += cacheWrite;
    m.totalTokens += num(usage.totalTokens);
    m.costUsd += num(isRec(usage.cost) ? usage.cost.total : 0);
    if (context) m.maxContextTokens = Math.max(m.maxContextTokens, input + cacheRead + cacheWrite);
  };

  const argsById = new Map<string, unknown>();
  let inFlight: { usage: unknown } | undefined;

  for (const e of events) {
    if (!isRec(e)) continue;
    const msg = isRec(e.message) ? e.message : undefined;
    switch (e.type) {
      case "message_start":
        if (msg?.role === "assistant") inFlight = { usage: undefined };
        break;
      case "message_update":
        if (inFlight && e.usage !== undefined) inFlight.usage = e.usage;
        break;
      case "message_end":
        if (msg?.role === "assistant") {
          inFlight = undefined;
          // Pi's synthetic message after ctx.abort() (stopReason "aborted", zero usage) is not a model call, and
          // neither is an error with zero usage (a request that never reached the provider: connection refused,
          // a rejected request without usage). An aborted or failed message with usage reached the provider and counts.
          const u = isRec(msg.usage) ? msg.usage : {};
          const noUsage = num(u.input) + num(u.output) + num(u.cacheRead) + num(u.cacheWrite) + num(u.totalTokens) === 0;
          if ((msg.stopReason === "aborted" || msg.stopReason === "error") && noUsage) break;
          m.modelCalls++;
          addUsage(msg.usage);
          if (typeof msg.thinkingLevel === "string" && !m.thinkingLevels.includes(msg.thinkingLevel)) m.thinkingLevels.push(msg.thinkingLevel);
        }
        break;
      case "compaction_end": {
        // A successful compaction carries the usage of its summarisation request(s) (docs/json.md);
        // an aborted or failed one has no result. Branch summaries are not emitted in --mode json.
        const result = isRec(e.result) ? e.result : undefined;
        if (result) {
          m.compactions++;
          addUsage(result.usage, false);
        }
        break;
      }
      case "tool_execution_start":
        if (typeof e.toolCallId === "string") argsById.set(e.toolCallId, e.args);
        break;
      case "tool_execution_end": {
        const name = typeof e.toolName === "string" ? e.toolName : "unknown";
        m.toolCalls++;
        m.toolCallsByName[name] = (m.toolCallsByName[name] ?? 0) + 1;
        m.toolTimeMs += num(e.durationMs);
        if (name === "bash") {
          m.bashCalls++;
          const args = argsById.get(typeof e.toolCallId === "string" ? e.toolCallId : "");
          const command = isRec(args) ? args.command : undefined;
          if (typeof command === "string") m.shellCommands += countShellCommands(command);
        }
        break;
      }
    }
  }
  if (inFlight) {
    m.modelCalls++;
    addUsage(inFlight.usage);
  }

  for (const r of readJsonlFile(join(dirs.artifactsDir, "subagent-usage.jsonl"))) {
    m.subagent.tokens += num(r.tokens);
    m.subagent.costUsd += num(r.costUsd);
  }
  m.totalTokens += m.subagent.tokens;
  m.costUsd += m.subagent.costUsd;
  for (const r of readJsonlFile(join(dirs.ctxDir, "edits.jsonl"))) {
    m.contextEdits++;
    m.contextEditSizes.push({ before: num(r.tokensBefore), after: num(r.tokensAfterEst) });
  }
  return m;
}
