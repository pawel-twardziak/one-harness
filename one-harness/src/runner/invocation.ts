// Builds the command line, environment and working directory for one Pi run.
//
// Isolation mechanism: Pi's own flags. --no-extensions, --no-skills, --no-prompt-templates,
// --no-context-files and --no-mcp switch off global/project discovery; explicit -e paths still load.
// No --agent-dir: it would need a copy of auth.json (OAuth refresh in a copy can invalidate the
// original), so the user's agent dir stays in use for logins only.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { toShellPath } from "../core/paths.js";
import { PROC_TAG_VAR } from "../core/process.js";
import { PROVIDER_KEY_VARS, withoutProviderKeys } from "../core/provider-keys.js";
import type { RunConfig } from "../core/run-config.js";
import { BUILTIN_TOOLS, MODULES, type ModuleName } from "../variants/schema.js";
import { assemblePrompt } from "../variants/prompt.js";

/**
 * `env` is added to the inherited environment; `keepKey` is the one provider key variable Pi may see (the run's
 * provider's), all others are removed (piProcessEnv).
 */
export interface PiInvocation { command: string; args: string[]; env: Record<string, string>; cwd: string; keepKey?: string }

/**
 * The complete environment for Pi: the given base (default: this process's) and the invocation's variables, with only
 * the run's provider key. Pi reads provider keys from its environment at request time and its built-in bash tool
 * passes its whole environment to the model's commands, so a key Pi gets is visible to pi-default, bash-only and the
 * find_code_context subagent; the other keys are not passed at all.
 */
export function piProcessEnv(inv: PiInvocation, base: Record<string, string | undefined> = process.env): Record<string, string | undefined> {
  return withoutProviderKeys({ ...base, ...inv.env }, inv.keepKey);
}

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** Shape of an image content element in a Pi message (docs/pi-api-notes.md); shown to the model as {image_part}. */
export const IMAGE_PART = '{"type": "image", "data": "<base64 data, no data: prefix>", "mimeType": "image/png"}';

/** Pi's CLI entry from the pinned dependency in node_modules (never a global `pi`). */
export function resolvePiEntry(): string {
  const pkgDir = join(ROOT, "node_modules/@earendil-works/pi-coding-agent");
  const bin = (JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")) as { bin: Record<string, string> | string }).bin;
  return join(pkgDir, typeof bin === "string" ? bin : bin.pi);
}

export function writeRunConfig(cfg: RunConfig): string {
  mkdirSync(cfg.runDir, { recursive: true });
  const file = join(cfg.runDir, "run-config.json");
  writeFileSync(file, JSON.stringify(cfg, null, 2));
  return file;
}

/** Variables from a .env file; variables already set in the process environment win. */
export function loadEnv(envFile: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (existsSync(envFile)) {
    for (const [k, v] of Object.entries(parseEnv(readFileSync(envFile, "utf8")))) if (v) out[k] = v;
  }
  // Process variables take precedence over .env.
  for (const k of Object.keys(out)) if (process.env[k]) out[k] = process.env[k]!;
  return out;
}

/**
 * The workspace path as the model sees it ({workdir}). Git Bash form (/c/...) when the variant has a
 * bash tool; a variant without one (ms-python) runs a Windows program that cannot open /c/... paths,
 * so it gets the Windows path with forward slashes (C:/...).
 */
export function workdirFor(cfg: RunConfig): string {
  const v = cfg.variant;
  const names = [...v.tools, ...v.tools.flatMap((t) => (t in MODULES ? MODULES[t as ModuleName].registers : []))];
  return names.includes("bash") ? toShellPath(cfg.workspaceDir) : cfg.workspaceDir.split(String.fromCharCode(92)).join("/");
}

export function buildPiInvocation(
  cfg: RunConfig,
  userMessage: string,
  opts: { extraExtensions?: string[]; promptOverride?: string; envFile?: string; procTag?: string } = {},
): PiInvocation {
  const v = cfg.variant;
  const configFile = writeRunConfig(cfg);
  const src = (f: string) => join(ROOT, f);

  const builtin = v.tools.filter((t) => (BUILTIN_TOOLS as readonly string[]).includes(t));
  const modules = v.tools.filter((t): t is ModuleName => t in MODULES);
  const exts = [src("src/providers/ollama.ts"), src("src/limits/limits.ts")];
  if (v.context.mode === "self-managed") exts.push(src("src/context/self-managed.ts"));
  if (v.context.mode === "self-managed" || v.context.compaction === false) exts.push(src("src/context/compaction-off.ts"));
  for (const m of modules) exts.push(src(MODULES[m].file));
  exts.push(...(opts.extraExtensions ?? []));

  const args = [
    resolve(cfg.piEntry || resolvePiEntry()),
    "--mode", "json",
    "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-mcp",
  ];
  if (cfg.model.provider) args.push("--provider", cfg.model.provider);
  if (cfg.model.id) args.push("--model", cfg.model.id);
  args.push("--session-dir", join(cfg.runDir, "session"));
  for (const e of exts) args.push("-e", e);

  // Tools: the allowlist holds the built-ins plus the tool names the modules register.
  if (builtin.length === 0) args.push("--no-builtin-tools");
  const allowed = [...builtin, ...modules.flatMap((m) => MODULES[m].registers)];
  args.push("--tools", [...new Set(allowed)].join(","));

  const thinking = cfg.thinking ?? v.settings.thinking;
  if (thinking) args.push("--thinking", thinking);

  const prompt = assemblePrompt(v, {
    transcript_path: toShellPath(join(cfg.ctxDir, "transcript.json")),
    image_part: IMAGE_PART,
    workdir: workdirFor(cfg),
  });
  if (opts.promptOverride !== undefined || prompt.kind === "replace") {
    const file = join(cfg.runDir, "system-prompt.md");
    writeFileSync(file, opts.promptOverride ?? (prompt as { text: string }).text);
    args.push("--system-prompt", file);
  } else if (prompt.append) {
    const file = join(cfg.runDir, "system-prompt-append.md");
    writeFileSync(file, prompt.append);
    args.push("--append-system-prompt", file);
  }

  args.push(userMessage);
  const keepKey = PROVIDER_KEY_VARS[cfg.model.provider];
  return {
    command: process.execPath,
    args,
    keepKey,
    // The process tag (default: the run id) is inherited by everything Pi starts, so the run's processes can be found
    // and killed at its end (killTagged).
    env: { ...withoutProviderKeys(loadEnv(opts.envFile ?? join(ROOT, ".env")), keepKey), ONE_HARNESS_RUN_CONFIG: configFile, [PROC_TAG_VAR]: opts.procTag ?? cfg.runId },
    cwd: cfg.workspaceDir,
  };
}
