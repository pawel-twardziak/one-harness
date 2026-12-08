import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { dockerOps, type DockerOps } from "./docker.js";
import { executeRun, validateRuns, type ExecuteOpts, type RunRecord, type RunSpec } from "./run.js";

/** Removes run containers of runners that are gone, and says so on stderr. */
export async function sweepStaleContainers(ops: DockerOps): Promise<void> {
  const removed = await ops.sweep();
  if (removed.length > 0) console.error(`Removed containers left by runners that are gone: ${removed.join(", ")}`);
}

export interface Scenario {
  variants: string[];
  /** "provider/id", optionally with Pi's ":<thinking level>" suffix, which wins over overrides.thinking. */
  models: string[];
  tasks: string[];
  repeats?: number;
  overrides?: RunSpec["overrides"];
  isolation?: "host" | "docker";
  /** Skip (and name on stderr) the models Pi does not list, instead of refusing to start. */
  skipUnavailable?: boolean;
}

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** Splits the ":<level>" suffix off a scenario model entry; a colon in the model id (gemma4:12b) is kept. */
export function parseModelEntry(entry: string): { model: string; thinking?: string } {
  const i = entry.lastIndexOf(":");
  const level = i < 0 ? "" : entry.slice(i + 1);
  return (THINKING_LEVELS as readonly string[]).includes(level) ? { model: entry.slice(0, i), thinking: level } : { model: entry };
}

export function loadScenario(file: string): Scenario {
  const raw = (parse(readFileSync(file, "utf8")) ?? {}) as Partial<Scenario>;
  for (const k of ["variants", "models", "tasks"] as const) {
    if (!Array.isArray(raw[k]) || raw[k]!.length === 0) throw new Error(`Scenario ${file}: "${k}" must be a non-empty list`);
  }
  if (raw.repeats !== undefined && !(Number.isInteger(raw.repeats) && raw.repeats >= 1)) {
    throw new Error(`Scenario ${file}: "repeats" must be a positive integer`);
  }
  if (raw.isolation !== undefined && raw.isolation !== "host" && raw.isolation !== "docker") {
    throw new Error(`Scenario ${file}: "isolation" must be host or docker`);
  }
  if (raw.skipUnavailable !== undefined && typeof raw.skipUnavailable !== "boolean") {
    throw new Error(`Scenario ${file}: "skipUnavailable" must be true or false`);
  }
  // A misspelt key would otherwise be ignored: `isolaton: docker` would run the matrix on the host.
  const known = ["variants", "models", "tasks", "repeats", "overrides", "isolation", "skipUnavailable"];
  for (const k of Object.keys(raw)) if (!known.includes(k)) throw new Error(`Scenario ${file}: unknown key "${k}"`);
  return raw as Scenario;
}

/**
 * variants x models x tasks x repeats, in that nesting order. Every variant, task and model is validated before the
 * first run starts. Stops starting new runs once the signal is aborted.
 */
export async function runMatrix(file: string, opts: Omit<ExecuteOpts, "index"> & { isolation?: "host" | "docker" } = {}): Promise<RunRecord[]> {
  const s = loadScenario(file);
  const isolation = opts.isolation ?? s.isolation;
  const runs: { spec: RunSpec; index: number }[] = [];
  for (const variant of s.variants)
    for (const entry of s.models) {
      const { model, thinking } = parseModelEntry(entry);
      const overrides = thinking === undefined ? s.overrides : { ...s.overrides, thinking };
      for (const task of s.tasks)
        for (let n = 1; n <= (s.repeats ?? 1); n++) runs.push({ spec: { variant, model, task, repeat: s.repeats ?? 1, overrides, ...(isolation ? { isolation } : {}) }, index: n });
    }
  const skipped = validateRuns(runs.map((r) => r.spec), { tasksDir: opts.tasksDir, listModels: opts.listModels, skipUnavailable: s.skipUnavailable, docker: opts.docker });
  if (skipped.length > 0) console.error(`Skipping models not available in Pi: ${skipped.join(", ")}`);
  if (runs.some((r) => r.spec.isolation === "docker")) await sweepStaleContainers(opts.docker ?? dockerOps);
  const out: RunRecord[] = [];
  for (const r of runs) {
    if (skipped.includes(r.spec.model)) continue;
    if (opts.signal?.aborted) return out;
    out.push(await executeRun(r.spec, { ...opts, index: r.index }));
  }
  return out;
}
