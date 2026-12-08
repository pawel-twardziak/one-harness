// Parses and checks the options of `npm run oh -- run`.
import { parseArgs } from "node:util";
import type { ContextOverride, Limits } from "../variants/schema.js";
import type { RunSpec } from "./run.js";

function positiveInt(name: string, v: string): number {
  const n = Number(v);
  if (!/^\d+$/.test(v.trim()) || !Number.isInteger(n) || n < 1) throw new Error(`--${name} must be a positive integer, got "${v}"`);
  return n;
}

function positiveNumber(name: string, v: string): number {
  const n = Number(v);
  if (v.trim() === "" || !Number.isFinite(n) || n <= 0) throw new Error(`--${name} must be a positive number, got "${v}"`);
  return n;
}

/**
 * The run spec and repeat count from the `run` options. `--compaction` without `--context` overrides only the
 * variant's compaction setting; `--context` without `--compaction` takes the mode's default (on for pi, off for
 * self-managed). Numeric options must be positive numbers (integers for turns and repeats).
 */
export function parseRunArgs(args: string[]): { spec: RunSpec; repeats: number } {
  const { values: v } = parseArgs({
    args,
    options: {
      variant: { type: "string" }, model: { type: "string" }, task: { type: "string" }, repeats: { type: "string" },
      context: { type: "string" }, compaction: { type: "string" }, thinking: { type: "string" }, isolation: { type: "string" },
      "max-turns": { type: "string" }, "max-cost": { type: "string" }, "max-minutes": { type: "string" },
    },
  });
  if (!v.variant || !v.model || !v.task) throw new Error("--variant, --model and --task are required");

  const limits: Limits = {};
  if (v["max-turns"] !== undefined) limits.maxTurns = positiveInt("max-turns", v["max-turns"]);
  if (v["max-cost"] !== undefined) limits.maxCostUsd = positiveNumber("max-cost", v["max-cost"]);
  if (v["max-minutes"] !== undefined) limits.maxMinutes = positiveNumber("max-minutes", v["max-minutes"]);
  const repeats = v.repeats !== undefined ? positiveInt("repeats", v.repeats) : 1;

  const context: ContextOverride = {};
  if (v.context !== undefined) {
    if (v.context !== "pi" && v.context !== "self-managed") throw new Error(`--context must be pi or self-managed, got "${v.context}"`);
    context.mode = v.context;
  }
  if (v.compaction !== undefined) {
    if (v.compaction !== "true" && v.compaction !== "false") throw new Error(`--compaction must be true or false, got "${v.compaction}"`);
    context.compaction = v.compaction === "true";
  }

  if (v.isolation !== undefined && v.isolation !== "host" && v.isolation !== "docker") {
    throw new Error(`--isolation must be host or docker, got "${v.isolation}"`);
  }

  const overrides: NonNullable<RunSpec["overrides"]> = {};
  if (Object.keys(context).length) overrides.context = context;
  if (v.thinking) overrides.thinking = v.thinking;
  if (Object.keys(limits).length) overrides.limits = limits;
  const spec: RunSpec = { variant: v.variant, model: v.model, task: v.task, repeat: repeats, overrides };
  if (v.isolation) spec.isolation = v.isolation as "host" | "docker";
  return { spec, repeats };
}
