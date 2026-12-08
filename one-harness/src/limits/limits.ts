// Pi extension: aborts the run when a turn, cost or time limit is reached and records why in
// <artifactsDir>/limit.json.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadRunConfig, type Limits } from "../core/run-config.js";

export type LimitReason = "max_turns" | "max_cost" | "max_minutes";
export interface LimitHit { reason: LimitReason; value: number }
export interface LimitState { turns: number; costUsd: number; elapsedMin: number }

/**
 * Defaults used when neither the variant nor the task/scenario sets a limit. Local models cost
 * nothing, so there is no cost cap; turns and wall time are the guard against runaway loops.
 */
export const DEFAULT_LIMITS: Required<Pick<Limits, "maxTurns" | "maxMinutes">> = { maxTurns: 150, maxMinutes: 30 };

/** Merges limit sources, later ones win; unset fields fall back to DEFAULT_LIMITS. */
export function effectiveLimits(...sources: Limits[]): Limits {
  const out: Limits = { ...DEFAULT_LIMITS };
  for (const s of sources) for (const k of ["maxTurns", "maxCostUsd", "maxMinutes"] as const) if (s[k] !== undefined) out[k] = s[k];
  return out;
}

/** Pure check: the first exceeded limit (turns, then cost, then time), or null. A limit is hit when reached. */
export function checkLimits(state: LimitState, limits: Limits): LimitHit | null {
  if (limits.maxTurns !== undefined && state.turns >= limits.maxTurns) return { reason: "max_turns", value: limits.maxTurns };
  if (limits.maxCostUsd !== undefined && state.costUsd >= limits.maxCostUsd) return { reason: "max_cost", value: limits.maxCostUsd };
  if (limits.maxMinutes !== undefined && state.elapsedMin >= limits.maxMinutes) return { reason: "max_minutes", value: limits.maxMinutes };
  return null;
}

export default function (pi: ExtensionAPI) {
  const cfg = loadRunConfig();
  // cfg.limits is the runner's merge of variant, task and scenario limits (Task 6); defaults fill the gaps.
  const limits = effectiveLimits(cfg.variant.limits, cfg.limits);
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

  pi.on("turn_end", (event, ctx) => {
    if (tripped) return;
    state.turns += 1;
    const message = event.message as { role?: string; usage?: { cost?: { total?: number } } };
    if (message.role === "assistant") state.costUsd += message.usage?.cost?.total ?? 0;
    state.elapsedMin = (Date.now() - start) / 60000;
    const hit = checkLimits(state, limits);
    if (hit) trip(hit, () => ctx.abort());
  });
}
