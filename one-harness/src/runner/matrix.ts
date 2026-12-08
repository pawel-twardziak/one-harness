import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { executeRun, validateRuns, type ExecuteOpts, type RunRecord, type RunSpec } from "./run.js";

export interface Scenario {
  variants: string[];
  models: string[];
  tasks: string[];
  repeats?: number;
  overrides?: RunSpec["overrides"];
}

export function loadScenario(file: string): Scenario {
  const raw = (parse(readFileSync(file, "utf8")) ?? {}) as Partial<Scenario>;
  for (const k of ["variants", "models", "tasks"] as const) {
    if (!Array.isArray(raw[k]) || raw[k]!.length === 0) throw new Error(`Scenario ${file}: "${k}" must be a non-empty list`);
  }
  if (raw.repeats !== undefined && !(Number.isInteger(raw.repeats) && raw.repeats >= 1)) {
    throw new Error(`Scenario ${file}: "repeats" must be a positive integer`);
  }
  return raw as Scenario;
}

/**
 * variants x models x tasks x repeats, in that nesting order. Every variant, task and model is validated before the
 * first run starts. Stops starting new runs once the signal is aborted.
 */
export async function runMatrix(file: string, opts: Omit<ExecuteOpts, "index"> = {}): Promise<RunRecord[]> {
  const s = loadScenario(file);
  const runs: { spec: RunSpec; index: number }[] = [];
  for (const variant of s.variants)
    for (const model of s.models)
      for (const task of s.tasks)
        for (let n = 1; n <= (s.repeats ?? 1); n++) runs.push({ spec: { variant, model, task, repeat: s.repeats ?? 1, overrides: s.overrides }, index: n });
  validateRuns(runs.map((r) => r.spec), { tasksDir: opts.tasksDir, listModels: opts.listModels });
  const out: RunRecord[] = [];
  for (const r of runs) {
    if (opts.signal?.aborted) return out;
    out.push(await executeRun(r.spec, { ...opts, index: r.index }));
  }
  return out;
}
