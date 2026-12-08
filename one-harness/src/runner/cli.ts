// npm run oh -- run|matrix|list
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { runMatrix } from "./matrix.js";
import { executeRun, TASKS_DIR, validateRuns, type RunRecord, type RunSpec } from "./run.js";
import { VARIANTS_DIR } from "../variants/load.js";
import type { ContextSpec, Limits } from "../variants/schema.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const USAGE = `Usage: npm run oh -- <command>
  run --variant <v> --model <provider/id> --task <t> [--repeats N] [--context pi|self-managed] [--compaction true|false]
      [--thinking <level>] [--max-turns N] [--max-cost USD] [--max-minutes N]
  matrix <scenario file>
  list`;

function summary(r: RunRecord): string {
  const m = r.metrics;
  const check = r.check.passed === null ? "n/a" : r.check.passed ? "pass" : "fail";
  return `${r.runId}  ${r.endReason}  check=${check}  turns=${m.modelCalls} tools=${m.toolCalls} tokens=${m.totalTokens} cost=$${m.costUsd.toFixed(4)} (${r.authType})  ${(r.durationMs / 1000).toFixed(1)}s`;
}

function names(dir: string, ext: string): string[] {
  return readdirSync(dir).filter((f) => f.endsWith(ext)).map((f) => f.slice(0, -ext.length)).sort();
}

function list(): void {
  console.log("Variants:\n  " + names(VARIANTS_DIR, ".yaml").join("\n  "));
  const models = JSON.parse(readFileSync(join(ROOT, "models/models.json"), "utf8")) as { providers: Record<string, { models: { id: string }[] }> };
  console.log("Models (ours; Pi's built-in providers are addressed as provider/id, see `pi --list-models`):");
  for (const [p, v] of Object.entries(models.providers)) for (const m of v.models) console.log(`  ${p}/${m.id}`);
  console.log("Tasks:\n  " + readdirSync(TASKS_DIR).filter((d) => existsSync(join(TASKS_DIR, d, "task.yaml"))).sort().join("\n  "));
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  const ac = new AbortController();
  process.on("SIGINT", () => { console.error("Interrupted: stopping the current run."); ac.abort(); });

  if (cmd === "list") { list(); return 0; }
  if (cmd === "matrix") {
    const file = rest[0];
    if (!file) { console.error(USAGE); return 2; }
    const records = await runMatrix(resolve(file), { signal: ac.signal });
    for (const r of records) console.log(summary(r));
    return ac.signal.aborted ? 130 : 0;
  }
  if (cmd === "run") {
    const { values: v } = parseArgs({
      args: rest,
      options: {
        variant: { type: "string" }, model: { type: "string" }, task: { type: "string" }, repeats: { type: "string" },
        context: { type: "string" }, compaction: { type: "string" }, thinking: { type: "string" },
        "max-turns": { type: "string" }, "max-cost": { type: "string" }, "max-minutes": { type: "string" },
      },
    });
    if (!v.variant || !v.model || !v.task) { console.error(USAGE); return 2; }
    const limits: Limits = {};
    if (v["max-turns"]) limits.maxTurns = Number(v["max-turns"]);
    if (v["max-cost"]) limits.maxCostUsd = Number(v["max-cost"]);
    if (v["max-minutes"]) limits.maxMinutes = Number(v["max-minutes"]);
    const overrides: NonNullable<RunSpec["overrides"]> = {};
    if (v.context) overrides.context = { mode: v.context as ContextSpec["mode"], ...(v.compaction ? { compaction: v.compaction === "true" } : {}) };
    if (v.thinking) overrides.thinking = v.thinking;
    if (Object.keys(limits).length) overrides.limits = limits;
    const repeats = v.repeats ? Number(v.repeats) : 1;
    const runSpec: RunSpec = { variant: v.variant, model: v.model, task: v.task, repeat: repeats, overrides };
    validateRuns([runSpec]);
    for (let n = 1; n <= repeats; n++) {
      if (ac.signal.aborted) break;
      const r = await executeRun(runSpec, { signal: ac.signal, index: n });
      console.log(summary(r));
    }
    return ac.signal.aborted ? 130 : 0;
  }
  console.error(USAGE);
  return 2;
}

main(process.argv.slice(2)).then((c) => process.exit(c), (e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
