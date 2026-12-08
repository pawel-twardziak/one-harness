// npm run oh -- run|matrix|list
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { dockerOps, IMAGE, toWslPath, wslDocker } from "./docker.js";
import { runMatrix, sweepStaleContainers } from "./matrix.js";
import { parseRunArgs } from "./args.js";
import { executeRun, TASKS_DIR, validateRuns, type RunRecord } from "./run.js";
import { VARIANTS_DIR } from "../variants/load.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const USAGE = `Usage: npm run oh -- <command>
  run --variant <v> --model <provider/id> --task <t> [--repeats N] [--context pi|self-managed] [--compaction true|false]
      [--thinking <level>] [--max-turns N] [--max-cost USD] [--max-minutes N] [--isolation host|docker]
  matrix <scenario file> [--isolation host|docker]
  list
  image build                 build the Docker image for runs in docker isolation (Docker in WSL)`;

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
  // A closed terminal (SIGHUP, SIGBREAK on Windows) or SIGTERM stops like Ctrl+C, so the run's container is removed.
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"] as const) {
    process.on(sig, () => { console.error("Interrupted: stopping the current run."); ac.abort(); });
  }

  if (cmd === "list") { list(); return 0; }
  if (cmd === "image" && rest[0] === "build") {
    const { command, args } = wslDocker(["build", "-t", IMAGE, "-f", toWslPath(join(ROOT, "docker", "Dockerfile")), toWslPath(ROOT)]);
    return spawnSync(command, args, { stdio: "inherit" }).status ?? 1;
  }
  if (cmd === "matrix") {
    const file = rest[0];
    const iso = rest[1] === "--isolation" ? rest[2] : undefined;
    if (!file || (rest.length > 1 && !(rest.length === 3 && (iso === "host" || iso === "docker")))) { console.error(USAGE); return 2; }
    const records = await runMatrix(resolve(file), { signal: ac.signal, isolation: iso as "host" | "docker" | undefined });
    for (const r of records) console.log(summary(r));
    return ac.signal.aborted ? 130 : 0;
  }
  if (cmd === "run") {
    let parsed: ReturnType<typeof parseRunArgs>;
    try { parsed = parseRunArgs(rest); } catch (e) { console.error(`${(e as Error).message}\n${USAGE}`); return 2; }
    const { spec: runSpec, repeats } = parsed;
    validateRuns([runSpec]);
    if (runSpec.isolation === "docker") await sweepStaleContainers(dockerOps);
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
