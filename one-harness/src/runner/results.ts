// results.csv: one row per run. Values with commas, quotes or line breaks are quoted (RFC 4180).
import { appendFileSync, existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { RunRecord } from "./run.js";

export const CSV_COLUMNS = [
  "runId", "variant", "model", "task", "repeat", "context", "thinking", "thinkingUsed", "piVersion", "repoCommit", "isolation", "image", "authType",
  "endReason", "checkPassed", "checkExitCode", "durationMs", "modelCalls", "toolCalls", "toolCallsByName",
  "inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "totalTokens", "costUsd",
  "subagentTokens", "subagentCostUsd", "maxContextTokens", "toolTimeMs", "shellCommands", "bashCalls", "contextEdits",
  "compactions",
] as const;

export function csvCell(v: unknown): string {
  const s = v === null || v === undefined ? "" : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function recordToRow(r: RunRecord): Record<(typeof CSV_COLUMNS)[number], unknown> {
  const m = r.metrics;
  return {
    runId: r.runId, variant: r.variant.name, model: r.spec.model, task: r.spec.task, repeat: r.index,
    context: `${r.variant.context.mode}${r.variant.context.compaction === false ? "/no-compaction" : ""}`,
    thinking: r.variant.settings.thinking ?? "", thinkingUsed: m.thinkingLevels.join("/"), piVersion: r.piVersion, repoCommit: r.repoCommit, isolation: r.isolation, image: r.image, authType: r.authType,
    endReason: r.endReason, checkPassed: r.check.passed === null ? "" : r.check.passed, checkExitCode: r.check.exitCode ?? "",
    durationMs: r.durationMs, modelCalls: m.modelCalls, toolCalls: m.toolCalls, toolCallsByName: JSON.stringify(m.toolCallsByName),
    inputTokens: m.inputTokens, outputTokens: m.outputTokens, cacheReadTokens: m.cacheReadTokens, cacheWriteTokens: m.cacheWriteTokens,
    totalTokens: m.totalTokens, costUsd: m.costUsd, subagentTokens: m.subagent.tokens, subagentCostUsd: m.subagent.costUsd,
    maxContextTokens: m.maxContextTokens, toolTimeMs: m.toolTimeMs, shellCommands: m.shellCommands, bashCalls: m.bashCalls,
    contextEdits: m.contextEdits, compactions: m.compactions,
  };
}

/**
 * Appends one row (header first when the file is new or empty). One write per row keeps the file parseable after an abort.
 * A file whose header is not the current column set (written by an older version) is renamed to
 * results-before-<time>.csv and a new file is started, so no file mixes two column sets.
 */
export function appendResultRow(csvPath: string, r: RunRecord): void {
  const row = recordToRow(r);
  const header = CSV_COLUMNS.join(",");
  const line = CSV_COLUMNS.map((c) => csvCell(row[c])).join(",") + "\n";
  if (existsSync(csvPath) && statSync(csvPath).size > 0) {
    const first = readFileSync(csvPath, "utf8").split("\n", 1)[0].replace(/\r$/, "");
    if (first !== header) {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      renameSync(csvPath, join(dirname(csvPath), `results-before-${stamp}.csv`));
    }
  }
  if (!existsSync(csvPath) || statSync(csvPath).size === 0) writeFileSync(csvPath, header + "\n");
  appendFileSync(csvPath, line);
}
