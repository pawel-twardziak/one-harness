// Pi extension: aborts the run when a turn, cost or time limit is reached and records why in
// <artifactsDir>/limit.json.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadRunConfig, type Limits } from "../core/run-config.js";
import { DEFAULT_LIMITS, effectiveLimits } from "../variants/schema.js";

export type LimitReason = "max_turns" | "max_cost" | "max_minutes";
export interface LimitHit { reason: LimitReason; value: number }
export interface LimitState { turns: number; costUsd: number; elapsedMin: number }

export { DEFAULT_LIMITS, effectiveLimits };

/** Pure check: the first exceeded limit (turns, then cost, then time), or null. A limit is hit when reached. */
export function checkLimits(state: LimitState, limits: Limits): LimitHit | null {
  if (limits.maxTurns !== undefined && state.turns >= limits.maxTurns) return { reason: "max_turns", value: limits.maxTurns };
  if (limits.maxCostUsd !== undefined && state.costUsd >= limits.maxCostUsd) return { reason: "max_cost", value: limits.maxCostUsd };
  if (limits.maxMinutes !== undefined && state.elapsedMin >= limits.maxMinutes) return { reason: "max_minutes", value: limits.maxMinutes };
  return null;
}

export default function (pi: ExtensionAPI) {
  const cfg = loadRunConfig();
  // cfg.limits is already the effective set (defaults < variant < task < overrides), computed by the runner.
  const limits = cfg.limits;
  const state: LimitState = { turns: 0, costUsd: 0, elapsedMin: 0 };
  let start = Date.now();
  let tripped = false;

  const trip = (hit: LimitHit, abort: () => void) => {
    tripped = true;
    mkdirSync(cfg.artifactsDir, { recursive: true });
    writeFileSync(join(cfg.artifactsDir, "limit.json"), JSON.stringify(hit));
    abort();
  };

  pi.on("session_start", (_event, ctx) => {
    start = Date.now();
    // A single long turn must not outlive the time limit, so time is also checked on a timer.
    const timer = setInterval(() => {
      state.elapsedMin = (Date.now() - start) / 60000;
      const hit = !tripped && checkLimits({ turns: 0, costUsd: 0, elapsedMin: state.elapsedMin }, { maxMinutes: limits.maxMinutes });
      if (hit) trip(hit, () => ctx.abort());
    }, 5000);
    timer.unref();
  });

  // Summaries are model requests too: Pi's compaction (session_compact) and a branch summary on tree
  // navigation (session_tree) carry their usage; their cost counts toward maxCostUsd at the next check.
  const addCost = (usage: unknown) => {
    const total = (usage as { cost?: { total?: unknown } } | undefined)?.cost?.total;
    if (typeof total === "number" && Number.isFinite(total)) state.costUsd += total;
  };
  pi.on("session_compact", (event) => { addCost(event.compactionEntry?.usage); });
  pi.on("session_tree", (event) => { addCost(event.summaryEntry?.usage); });

  pi.on("turn_end", (event, ctx) => {
    if (tripped) return;
    state.turns += 1;
    const message = event.message as { role?: string; usage?: { cost?: { total?: number } } };
    if (message.role === "assistant") state.costUsd += message.usage?.cost?.total ?? 0;
    state.elapsedMin = (Date.now() - start) / 60000;
    // Only a turn that produced tool results leads to another model call. The final reply (no tool call)
    // ends the run anyway, so a run that finishes exactly at a limit is completed, not cut off.
    if (!(event.toolResults?.length > 0)) return;
    const hit = checkLimits(state, limits);
    if (hit) trip(hit, () => ctx.abort());
  });
}
