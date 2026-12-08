import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Limits, ResolvedVariant } from "../variants/schema.js";

export type { Limits };

export interface RunConfig {
  runId: string;
  runDir: string;
  workspaceDir: string;
  artifactsDir: string;
  ctxDir: string;
  variant: ResolvedVariant;
  /** Empty strings mean "unset" (no runner). */
  model: { provider: string; id: string };
  thinking?: string;
  limits: Limits;
  taskName: string;
  piEntry: string;
}

/** Reads the run config from the file named by ONE_HARNESS_RUN_CONFIG, or returns defaults. */
export function loadRunConfig(): RunConfig {
  const file = process.env.ONE_HARNESS_RUN_CONFIG;
  if (file) return JSON.parse(readFileSync(file, "utf8")) as RunConfig;
  const cwd = process.cwd();
  const dir = join(cwd, ".one-harness");
  return {
    runId: "adhoc",
    runDir: dir,
    workspaceDir: cwd,
    artifactsDir: dir,
    ctxDir: dir,
    variant: { name: "adhoc", source: "", deviations: [], tools: [], prompt: "pi-default", context: { mode: "pi" }, settings: {}, limits: {} },
    model: { provider: "", id: "" },
    limits: {},
    taskName: "",
    piEntry: "",
  };
}
