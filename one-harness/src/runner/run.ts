// Runs one Pi session for a (variant, model, task) triple and records the outcome.
import { spawn as nodeSpawn, spawnSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { parse } from "yaml";
import { decodeOutput, killTagged, killTree, PROC_TAG_VAR, spawnShell } from "../core/process.js";
import type { RunConfig } from "../core/run-config.js";
import { PROVIDER_KEY_VARS } from "../core/provider-keys.js";
import { applyOverrides, loadVariant, validateVariant } from "../variants/load.js";
import { renderUserMessage } from "../variants/prompt.js";
import { DEFAULT_LIMITS, effectiveLimits, type ContextOverride, type Limits, type ResolvedVariant } from "../variants/schema.js";
import { computeMetrics, lastRequestFailed, parseJsonl, type RunMetrics } from "./events.js";
export { lastRequestFailed };
import { prepareAgentDir, type AgentDirOpts } from "./container-auth.js";
import { CONTAINER, dockerOps, runMounts, type DockerOps } from "./docker.js";
import { buildPiInvocation, containerRunConfig, dockerExecInvocation, loadEnv, piProcessEnv, resolvePiEntry, workdirFor } from "./invocation.js";
import { appendResultRow } from "./results.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const TASKS_DIR = join(ROOT, "tasks");
export const RUNS_DIR = join(ROOT, "runs");
const CHECK_TIMEOUT_MS = 5 * 60 * 1000;

export interface Task { name: string; prompt: string; workspace?: string; check?: string; limits?: Limits }
export interface RunSpec {
  variant: string;
  model: string;
  task: string;
  repeat: number;
  overrides?: { context?: ContextOverride; thinking?: string; limits?: Limits };
  /** Default host. docker: the run gets its own container (README "Docker isolation"). */
  isolation?: "host" | "docker";
}
export type EndReason = "completed" | "max_turns" | "max_cost" | "max_minutes" | "pi_error" | "aborted" | "harness_error";
export interface RunRecord {
  runId: string;
  /** 1-based repeat number (the `<nr>` of the runId). */
  index: number;
  spec: RunSpec;
  variant: ResolvedVariant;
  piVersion: string;
  repoCommit: string;
  isolation: "host" | "docker";
  /** The container image id (sha256:...) in docker isolation, "" in host isolation. */
  image: string;
  authType: "oauth" | "api_key" | "none";
  /** Effective limits of the run: defaults < variant < task < scenario/CLI overrides. */
  limits: Limits;
  endReason: EndReason;
  check: { passed: boolean | null; exitCode: number | null; output: string };
  durationMs: number;
  metrics: RunMetrics;
}
export interface ExecuteOpts {
  signal?: AbortSignal;
  spawn?: typeof nodeSpawn;
  runsDir?: string;
  index?: number;
  tasksDir?: string;
  /** Grace after maxMinutes before the runner kills a Pi that the limits extension did not stop (default 60 s). */
  backstopGraceMs?: number;
  /** Models available in Pi for the upfront check of runMatrix (default: listPiModels()). */
  listModels?: () => Set<string> | undefined;
  /** Docker operations for docker isolation (default: dockerOps, Docker in WSL). */
  docker?: DockerOps;
  /** Host-side OAuth refresh before a docker run (default: `pi auth print-bearer-token`). */
  printBearer?: AgentDirOpts["printBearer"];
}

/** How long after maxMinutes the runner waits for the limits extension before it kills Pi itself. */
export const BACKSTOP_GRACE_MS = 60_000;
// setTimeout fires at once for a longer delay (Node clamps it to 1 ms), so a longer backstop is not armed.
const MAX_TIMER_MS = 2 ** 31 - 1;

/** Task `workspace` is resolved relative to the task directory. */
export function loadTask(name: string, dir: string = TASKS_DIR): Task {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(name)) throw new Error(`Invalid task name "${name}"`);
  const file = join(dir, name, "task.yaml");
  if (!existsSync(file)) throw new Error(`Unknown task "${name}" (no ${file})`);
  const raw = (parse(readFileSync(file, "utf8")) ?? {}) as Omit<Task, "name">;
  if (typeof raw.prompt !== "string" || !raw.prompt.trim()) throw new Error(`Task "${name}": prompt is missing`);
  return { name, prompt: raw.prompt.trim(), workspace: raw.workspace ? resolve(dir, name, raw.workspace) : undefined, check: raw.check?.trim(), limits: raw.limits };
}

/** Everything outside [A-Za-z0-9._-] becomes "_" so the id is a valid file name on Windows. */
export function safeId(s: string): string {
  return s.replace(/[^A-Za-z0-9._-]/g, "_");
}


/** A key variable (process env or .env) means api_key; otherwise the `type` of the provider's auth.json entry (never its values). */
export function authType(
  provider: string,
  opts: { env?: Record<string, string | undefined>; authFile?: string; envFile?: string } = {},
): RunRecord["authType"] {
  if (provider === "ollama-local") return "none";
  const keyVar = PROVIDER_KEY_VARS[provider];
  const env = opts.env ?? process.env;
  const envFile = opts.envFile ?? join(ROOT, ".env");
  const fromFile = envFile && existsSync(envFile) ? parseEnv(readFileSync(envFile, "utf8")) : {};
  if (keyVar && (env[keyVar] || fromFile[keyVar])) return "api_key";
  const authFile = opts.authFile ?? join(homedir(), ".pi", "agent", "auth.json");
  try {
    const entry = (JSON.parse(readFileSync(authFile, "utf8")) as Record<string, { type?: unknown } | null>)[provider];
    if (entry?.type === "oauth") return "oauth";
    if (entry?.type === "api_key") return "api_key";
  } catch { /* no auth.json or unreadable: no login */ }
  return "none";
}

function timestamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function repoCommit(): string {
  const r = spawnSync("git", ["rev-parse", "--short", "HEAD"], { cwd: ROOT, encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : "unknown";
}

function piVersion(): string {
  const pkg = join(dirname(dirname(resolvePiEntry())), "..", "package.json");
  return (JSON.parse(readFileSync(existsSync(pkg) ? pkg : join(ROOT, "node_modules/@earendil-works/pi-coding-agent/package.json"), "utf8")) as { version: string }).version;
}

function splitModel(model: string): { provider: string; id: string } {
  const i = model.indexOf("/");
  if (i <= 0 || i === model.length - 1) throw new Error(`Model "${model}" must be "provider/id"`);
  return { provider: model.slice(0, i), id: model.slice(i + 1) };
}

/**
 * The models Pi can use with the current credentials, as "provider/id": `pi --list-models` with the same isolation
 * flags, the Ollama provider extension and the provider keys from .env that a run gets. Pi lists only providers it has
 * credentials for. Undefined when Pi could not list them (then only the "provider/id" form is checked).
 */
export function listPiModels(): Set<string> | undefined {
  const r = spawnSync(process.execPath, [
    resolvePiEntry(), "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-mcp",
    "-e", join(ROOT, "src/providers/ollama.ts"), "--list-models",
  ], { cwd: ROOT, env: { ...process.env, ...loadEnv(join(ROOT, ".env")) }, encoding: "utf8", timeout: 60_000, windowsHide: true });
  if (r.status !== 0 || typeof r.stdout !== "string") return undefined;
  const out = new Set<string>();
  for (const line of r.stdout.split("\n").slice(1)) {
    const [provider, id] = line.trim().split(/\s+/);
    if (provider && id) out.add(`${provider}/${id}`);
  }
  return out.size > 0 ? out : undefined;
}

export interface ValidateOpts {
  tasksDir?: string;
  listModels?: () => Set<string> | undefined;
  /** A well-formed model Pi does not list is returned instead of being a problem. */
  skipUnavailable?: boolean;
  /** Asked for the image once when a run uses docker isolation (default: dockerOps). */
  docker?: Pick<DockerOps, "imageId">;
}

/**
 * Checks every variant (with its overrides), task and model of the given runs before any of them starts, so a typo
 * cannot end a long matrix part-way. Throws one error that lists every problem. Returns the models skipped as not
 * available in Pi (only with skipUnavailable).
 */
export function validateRuns(specs: RunSpec[], opts: ValidateOpts = {}): string[] {
  const skipped: string[] = [];
  const problems = new Set<string>();
  const attempt = (f: () => void) => { try { f(); } catch (e) { problems.add(e instanceof Error ? e.message : String(e)); } };
  const seen = new Set<string>();
  for (const s of specs) {
    const key = JSON.stringify([s.variant, s.overrides ?? {}]);
    if (seen.has(key)) continue;
    seen.add(key);
    attempt(() => validateVariant(applyOverrides(loadVariant(s.variant), s.overrides ?? {})));
  }
  for (const t of new Set(specs.map((s) => s.task))) attempt(() => loadTask(t, opts.tasksDir));
  if (specs.some((s) => s.isolation === "docker")) attempt(() => (opts.docker ?? dockerOps).imageId());
  const wellFormed: string[] = [];
  for (const m of new Set(specs.map((s) => s.model))) attempt(() => { splitModel(m); wellFormed.push(m); });
  if (wellFormed.length > 0) {
    const available = (opts.listModels ?? listPiModels)();
    for (const m of wellFormed) {
      if (available && !available.has(m) && opts.skipUnavailable) skipped.push(m);
      else if (available && !available.has(m)) {
        problems.add(`Model "${m}" is not available in Pi (unknown id, or no credentials for the provider); see \`npx pi --list-models\``);
      }
    }
  }
  if (problems.size > 0) throw new Error(`Invalid run settings, nothing was started:\n  ${[...problems].join("\n  ")}`);
  return skipped;
}

/** Runs the task's check command in the run workspace (5 minute limit), with the run's process tag. */
async function runCheck(cmd: string | undefined, cwd: string, tag: string): Promise<RunRecord["check"]> {
  if (!cmd) return { passed: null, exitCode: null, output: "" };
  const child = spawnShell(cmd, { cwd, env: { [PROC_TAG_VAR]: tag } });
  const chunks: Buffer[] = [];
  child.stdout!.on("data", (d: Buffer) => chunks.push(d));
  child.stderr!.on("data", (d: Buffer) => chunks.push(d));
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; if (child.pid) void killTree(child.pid); }, CHECK_TIMEOUT_MS);
  const code = await new Promise<number | null>((res) => {
    child.on("close", (c) => res(c));
    child.on("error", () => res(null));
  });
  clearTimeout(timer);
  const output = decodeOutput(Buffer.concat(chunks)) + (timedOut ? "\n[check timed out after 5 minutes]" : "");
  return { passed: code === 0, exitCode: code, output };
}

function readLimitReason(artifactsDir: string): EndReason | undefined {
  try {
    const hit = JSON.parse(readFileSync(join(artifactsDir, "limit.json"), "utf8")) as { reason?: string };
    if (hit.reason === "max_turns" || hit.reason === "max_cost" || hit.reason === "max_minutes") return hit.reason;
  } catch { /* no limit hit */ }
  return undefined;
}

export async function executeRun(spec: RunSpec, opts: ExecuteOpts = {}): Promise<RunRecord> {
  const index = opts.index ?? 1;
  const runsDir = opts.runsDir ?? RUNS_DIR;
  const task = loadTask(spec.task, opts.tasksDir);
  const base = loadVariant(spec.variant);
  const variant = applyOverrides(base, spec.overrides ?? {});
  validateVariant(variant);
  const model = splitModel(spec.model);

  const runId = `${timestamp()}-${safeId(spec.variant)}-${safeId(spec.model)}-${safeId(spec.task)}-${index}`;
  const runDir = resolve(runsDir, runId);
  // Processes are killed by this tag at run end. The runner's pid keeps it apart from a run with the same id in
  // another runner process (same second, same variant, model, task and repeat).
  const tag = `${runId}-p${process.pid}`;
  const cfg: RunConfig = {
    runId, runDir,
    workspaceDir: join(runDir, "workspace"),
    artifactsDir: join(runDir, "artifacts"),
    ctxDir: join(runDir, "ctx"),
    variant, model,
    thinking: spec.overrides?.thinking,
    limits: effectiveLimits(base.limits, task.limits, spec.overrides?.limits),
    taskName: task.name,
    piEntry: resolvePiEntry(),
  };
  mkdirSync(cfg.artifactsDir, { recursive: true });
  mkdirSync(cfg.ctxDir, { recursive: true });
  const eventsFile = join(runDir, "events.jsonl");
  const stderrFile = join(runDir, "stderr.log");
  const started = Date.now();
  const isolation = spec.isolation ?? "host";
  const ops = opts.docker ?? dockerOps;
  let image = "";
  let containerUp = false;
  // From here on the run directory exists: whatever throws still leaves a record and a CSV row (harness_error).
  try {
    return await runInDir();
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (containerUp) await ops.killAll(tag); else await killTagged(tag);
    try { appendFileSync(stderrFile, `[runner] harness error: ${e instanceof Error && e.stack ? e.stack : msg}\n`); } catch { /* best effort */ }
    let events: unknown[] = [];
    try { events = existsSync(eventsFile) ? parseJsonl(readFileSync(eventsFile)) : []; } catch { /* no events */ }
    let version = "unknown";
    try { version = piVersion(); } catch { /* keep unknown */ }
    const record: RunRecord = {
      runId, index, spec, variant, piVersion: version, repoCommit: repoCommit(), isolation, image,
      authType: authType(model.provider), limits: cfg.limits, endReason: "harness_error",
      check: { passed: null, exitCode: null, output: `skipped: harness error: ${msg}` },
      durationMs: Date.now() - started,
      metrics: computeMetrics(events, { artifactsDir: cfg.artifactsDir, ctxDir: cfg.ctxDir }),
    };
    writeFileSync(join(runDir, "record.json"), JSON.stringify(record, null, 2));
    appendResultRow(join(runsDir, "results.csv"), record);
    return record;
  } finally {
    if (containerUp) {
      try { await ops.remove(tag); } catch (e) {
        try { appendFileSync(stderrFile, `[runner] removing container ${tag} failed: ${e instanceof Error ? e.message : String(e)}\n`); } catch { /* best effort */ }
      }
    }
  }

  async function runInDir(): Promise<RunRecord> {
    if (task.workspace) cpSync(task.workspace, cfg.workspaceDir, { recursive: true });
    else mkdirSync(cfg.workspaceDir, { recursive: true });
    writeFileSync(eventsFile, "");
    writeFileSync(stderrFile, "");
    const box = isolation === "docker";
    if (box) {
      image = ops.imageId();
      containerUp = true; // a failed start may still leave a container to remove
      await ops.start(tag, runMounts(runDir, ROOT));
      await ops.copyIn(tag, cfg.workspaceDir, CONTAINER.work);
      // Holds an access token: written outside the run dir and deleted once it is in the container.
      const agentCopy = mkdtempSync(join(tmpdir(), "oh-agent-"));
      try {
        prepareAgentDir(cfg.model.provider, agentCopy, {
          hostAgentDir: join(homedir(), ".pi", "agent"),
          // The run's limit, the one-minute backstop grace, Pi's own five-minute refresh window and a minute of margin.
          // No more: OpenAI's tokens last one hour.
          minValidityMinutes: (cfg.limits.maxMinutes ?? DEFAULT_LIMITS.maxMinutes) + 7,
          printBearer: opts.printBearer,
        });
        await ops.copyIn(tag, agentCopy, CONTAINER.agentDir);
      } finally {
        rmSync(agentCopy, { recursive: true, force: true });
      }
    }

    const signal = opts.signal;
    let exitCode: number | null = null;
    let spawnFailed = false;
    let backstopHit = false;
    const grace = opts.backstopGraceMs ?? BACKSTOP_GRACE_MS;
    if (!signal?.aborted) {
      const boxCfg = box ? containerRunConfig(cfg) : cfg;
      const piInv = buildPiInvocation(boxCfg, renderUserMessage(variant, task, workdirFor(boxCfg)), box ? { procTag: tag, container: { hostRunDir: runDir } } : { procTag: tag });
      const inv = box ? dockerExecInvocation(tag, piInv) : piInv;
      const child = (opts.spawn ?? nodeSpawn)(inv.command, inv.args, {
        cwd: inv.cwd, env: piProcessEnv(inv), stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
      });
      child.stdin?.on("error", () => {});
      child.stdin?.end();
      child.stdout!.on("data", (d: Buffer) => appendFileSync(eventsFile, d));
      child.stderr!.on("data", (d: Buffer) => appendFileSync(stderrFile, d));
      // In a container, killing the docker client (wsl.exe) does not stop Pi: killAll does.
      const stop = () => { if (box) void ops.killAll(tag); if (child.pid) void killTree(child.pid); };
      signal?.addEventListener("abort", stop, { once: true });
      // Backstop: the limits extension aborts Pi at maxMinutes; if Pi is still running after a grace period
      // (a hung extension, a blocking tool, Pi ignoring the abort), the runner kills it and records max_minutes.
      const maxMs = cfg.limits.maxMinutes !== undefined ? cfg.limits.maxMinutes * 60_000 : undefined;
      const backstop = maxMs === undefined || maxMs + grace > MAX_TIMER_MS ? undefined : setTimeout(() => {
        backstopHit = true;
        appendFileSync(stderrFile, `[runner] Pi did not stop at maxMinutes ${cfg.limits.maxMinutes}; killed after a grace of ${grace} ms\n`);
        stop();
      }, maxMs + grace);
      exitCode = await new Promise<number | null>((res) => {
        child.on("error", (e) => { spawnFailed = true; appendFileSync(stderrFile, `spawn error: ${e.message}\n`); res(null); });
        child.on("close", (c) => res(c));
      });
      clearTimeout(backstop);
      signal?.removeEventListener("abort", stop);
    }
    const durationMs = Date.now() - started;
    // Pi is gone; whatever it or the model started and left running (background jobs, orphans) goes too, before the
    // check looks at the workspace.
    if (box) await ops.killAll(tag); else await killTagged(tag);

    const events = parseJsonl(readFileSync(eventsFile));
    let endReason: EndReason;
    if (signal?.aborted) endReason = "aborted";
    else {
      endReason = readLimitReason(cfg.artifactsDir)
        ?? (backstopHit ? "max_minutes" : undefined)
        ?? (spawnFailed || exitCode !== 0 || lastRequestFailed(events) ? "pi_error" : "completed");
    }

    const metrics = computeMetrics(events, { artifactsDir: cfg.artifactsDir, ctxDir: cfg.ctxDir });
    // The check runs after a Pi error or a limit too (only an operator abort skips it).
    let check: RunRecord["check"];
    if (endReason === "aborted") check = { passed: null, exitCode: null, output: "skipped: run aborted" };
    else if (!box) check = await runCheck(task.check, cfg.workspaceDir, tag);
    else check = task.check ? await ops.check(tag, task.check, CHECK_TIMEOUT_MS) : { passed: null, exitCode: null, output: "" };
    if (box) {
      try { await ops.copyOut(tag, CONTAINER.work, cfg.workspaceDir); } catch (e) {
        appendFileSync(stderrFile, `[runner] copy of /work back to the host failed: ${e instanceof Error ? e.message : String(e)}\n`);
      }
    } else await killTagged(tag); // the check's own leftovers

    const record: RunRecord = {
      runId, index, spec, variant, piVersion: piVersion(), repoCommit: repoCommit(), isolation, image,
      authType: authType(model.provider), limits: cfg.limits, endReason, check, durationMs, metrics,
    };
    writeFileSync(join(runDir, "record.json"), JSON.stringify(record, null, 2));
    appendResultRow(join(runsDir, "results.csv"), record);
    return record;
  }
}
