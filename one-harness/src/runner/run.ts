// Runs one Pi session for a (variant, model, task) triple and records the outcome.
import { spawn as nodeSpawn, spawnSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { parse } from "yaml";
import { toShellPath } from "../core/paths.js";
import { decodeOutput, killTree, spawnShell } from "../core/process.js";
import type { RunConfig } from "../core/run-config.js";
import { effectiveLimits } from "../limits/limits.js";
import { applyOverrides, loadVariant, validateVariant } from "../variants/load.js";
import { renderUserMessage } from "../variants/prompt.js";
import type { ContextSpec, Limits, ResolvedVariant } from "../variants/schema.js";
import { computeMetrics, parseJsonl, type RunMetrics } from "./events.js";
import { buildPiInvocation, resolvePiEntry } from "./invocation.js";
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
  overrides?: { context?: ContextSpec; thinking?: string; limits?: Limits };
}
export type EndReason = "completed" | "max_turns" | "max_cost" | "max_minutes" | "pi_error" | "aborted";
export interface RunRecord {
  runId: string;
  /** 1-based repeat number (the `<nr>` of the runId). */
  index: number;
  spec: RunSpec;
  variant: ResolvedVariant;
  piVersion: string;
  repoCommit: string;
  authType: "oauth" | "api_key" | "none";
  endReason: EndReason;
  check: { passed: boolean | null; exitCode: number | null; output: string };
  durationMs: number;
  metrics: RunMetrics;
}
export interface ExecuteOpts { signal?: AbortSignal; spawn?: typeof nodeSpawn; runsDir?: string; index?: number; tasksDir?: string }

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

const KEY_VARS: Record<string, string> = {
  anthropic: "ANTHROPIC_API_KEY", openai: "OPENAI_API_KEY", google: "GEMINI_API_KEY", xai: "XAI_API_KEY", "ollama-cloud": "OLLAMA_API_KEY",
};

/** A key variable (process env or .env) means api_key; otherwise the `type` of the provider's auth.json entry (never its values). */
export function authType(
  provider: string,
  opts: { env?: Record<string, string | undefined>; authFile?: string; envFile?: string } = {},
): RunRecord["authType"] {
  if (provider === "ollama-local") return "none";
  const keyVar = KEY_VARS[provider];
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

/** Runs the task's check command in the run workspace (5 minute limit). */
async function runCheck(cmd: string | undefined, cwd: string): Promise<RunRecord["check"]> {
  if (!cmd) return { passed: null, exitCode: null, output: "" };
  const child = spawnShell(cmd, { cwd });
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

/**
 * Pi in --mode json exits 0 even when its last request failed. A run whose final assistant message has
 * stopReason "error" ended on that failure; an error followed by more model calls (e.g. the self-managed
 * revert continuing the run) does not count.
 */
export function lastRequestFailed(events: unknown[]): boolean {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i] as { type?: string; message?: { role?: string; stopReason?: string } } | null;
    if (e?.type === "message_end" && e.message?.role === "assistant") return e.message.stopReason === "error";
  }
  return false;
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
  const variant = applyOverrides(loadVariant(spec.variant), spec.overrides ?? {});
  validateVariant(variant);
  const model = splitModel(spec.model);

  const runId = `${timestamp()}-${safeId(spec.variant)}-${safeId(spec.model)}-${safeId(spec.task)}-${index}`;
  const runDir = resolve(runsDir, runId);
  const cfg: RunConfig = {
    runId, runDir,
    workspaceDir: join(runDir, "workspace"),
    artifactsDir: join(runDir, "artifacts"),
    ctxDir: join(runDir, "ctx"),
    variant, model,
    thinking: spec.overrides?.thinking,
    limits: effectiveLimits(task.limits ?? {}, spec.overrides?.limits ?? {}),
    taskName: task.name,
    piEntry: resolvePiEntry(),
  };
  mkdirSync(cfg.artifactsDir, { recursive: true });
  mkdirSync(cfg.ctxDir, { recursive: true });
  if (task.workspace) cpSync(task.workspace, cfg.workspaceDir, { recursive: true });
  else mkdirSync(cfg.workspaceDir, { recursive: true });

  const eventsFile = join(runDir, "events.jsonl");
  const stderrFile = join(runDir, "stderr.log");
  writeFileSync(eventsFile, "");
  writeFileSync(stderrFile, "");

  const started = Date.now();
  const signal = opts.signal;
  let exitCode: number | null = null;
  let spawnFailed = false;
  if (!signal?.aborted) {
    const inv = buildPiInvocation(cfg, renderUserMessage(variant, task, toShellPath(cfg.workspaceDir)));
    const child = (opts.spawn ?? nodeSpawn)(inv.command, inv.args, {
      cwd: inv.cwd, env: { ...process.env, ...inv.env }, stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end();
    child.stdout!.on("data", (d: Buffer) => appendFileSync(eventsFile, d));
    child.stderr!.on("data", (d: Buffer) => appendFileSync(stderrFile, d));
    const onAbort = () => { if (child.pid) void killTree(child.pid); };
    signal?.addEventListener("abort", onAbort, { once: true });
    exitCode = await new Promise<number | null>((res) => {
      child.on("error", (e) => { spawnFailed = true; appendFileSync(stderrFile, `spawn error: ${e.message}\n`); res(null); });
      child.on("close", (c) => res(c));
    });
    signal?.removeEventListener("abort", onAbort);
  }
  const durationMs = Date.now() - started;

  const events = parseJsonl(readFileSync(eventsFile));
  let endReason: EndReason;
  if (signal?.aborted) endReason = "aborted";
  else {
    endReason = readLimitReason(cfg.artifactsDir)
      ?? (spawnFailed || exitCode !== 0 || lastRequestFailed(events) ? "pi_error" : "completed");
  }

  const metrics = computeMetrics(events, { artifactsDir: cfg.artifactsDir, ctxDir: cfg.ctxDir });
  // The check runs after a Pi error or a limit too (only an operator abort skips it).
  const check = endReason === "aborted" ? { passed: null, exitCode: null, output: "skipped: run aborted" } : await runCheck(task.check, cfg.workspaceDir);

  const record: RunRecord = {
    runId, index, spec, variant, piVersion: piVersion(), repoCommit: repoCommit(),
    authType: authType(model.provider), endReason, check, durationMs, metrics,
  };
  writeFileSync(join(runDir, "record.json"), JSON.stringify(record, null, 2));
  appendResultRow(join(runsDir, "results.csv"), record);
  return record;
}
