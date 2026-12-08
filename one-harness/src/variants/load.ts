import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { readPrompt, PROMPTS_DIR } from "./prompt.js";
import { BUILTIN_TOOLS, MODULES, type ContextOverride, type ContextSpec, type Limits, type ResolvedVariant } from "./schema.js";

export const VARIANTS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../../variants");

interface RawVariant {
  extends?: string;
  source?: string;
  deviations?: string[];
  tools?: string[];
  prompt?: string;
  context?: string | { mode?: string; compaction?: boolean };
  settings?: { thinking?: string };
  limits?: Limits;
  user_template?: string;
}

/** Fills the default `compaction` (on for `pi`, off for `self-managed`). */
export function normalizeContext(c: ContextSpec): ContextSpec {
  if (c.mode !== "pi" && c.mode !== "self-managed") throw new Error(`Unknown context mode "${String(c.mode)}"`);
  return { mode: c.mode, compaction: c.compaction ?? c.mode === "pi" };
}

function toContext(raw: RawVariant["context"], name: string): ContextSpec | undefined {
  if (raw === undefined) return undefined;
  const spec = typeof raw === "string" ? { mode: raw } : raw;
  try {
    return normalizeContext(spec as ContextSpec);
  } catch (e) {
    throw new Error(`Variant "${name}": ${(e as Error).message}`);
  }
}

function readRaw(name: string, dir: string): RawVariant {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(name)) throw new Error(`Invalid variant name "${name}"`);
  const file = join(dir, `${name}.yaml`);
  if (!existsSync(file)) throw new Error(`Unknown variant "${name}" (no ${file})`);
  return (parse(readFileSync(file, "utf8")) ?? {}) as RawVariant;
}

function resolveChain(name: string, dir: string, seen: string[]): ResolvedVariant {
  if (seen.includes(name)) throw new Error(`Variant extends cycle: ${[...seen, name].join(" -> ")}`);
  const raw = readRaw(name, dir);
  const parent: ResolvedVariant | undefined = raw.extends ? resolveChain(raw.extends, dir, [...seen, name]) : undefined;
  return {
    name,
    source: raw.source ?? parent?.source ?? "",
    deviations: [...(parent?.deviations ?? []), ...(raw.deviations ?? [])],
    tools: raw.tools ?? parent?.tools ?? [],
    prompt: raw.prompt ?? parent?.prompt ?? "pi-default",
    context: toContext(raw.context, name) ?? parent?.context ?? { mode: "pi", compaction: true },
    settings: { ...parent?.settings, ...raw.settings },
    limits: { ...parent?.limits, ...raw.limits },
    userTemplate: raw.user_template ?? parent?.userTemplate,
  };
}

/** Loads variants/<name>.yaml, resolving `extends` (child fields win; `deviations` are concatenated parent-first). */
export function loadVariant(name: string, dir: string = VARIANTS_DIR): ResolvedVariant {
  return resolveChain(name, dir, []);
}

/**
 * Scenario overrides: returns a new variant; `limits` are merged. A `context` with a `mode` replaces the variant's
 * context (compaction defaults to the mode's default); a `context` with only `compaction` keeps the variant's mode.
 */
export function applyOverrides(
  v: ResolvedVariant,
  o: { context?: ContextOverride; thinking?: string; limits?: Limits },
): ResolvedVariant {
  const context = !o.context ? { ...v.context }
    : o.context.mode !== undefined ? normalizeContext(o.context as ContextSpec)
    : o.context.compaction !== undefined ? { ...v.context, compaction: o.context.compaction }
    : { ...v.context };
  return {
    ...v,
    deviations: [...v.deviations],
    tools: [...v.tools],
    context,
    settings: { ...v.settings, ...(o.thinking !== undefined ? { thinking: o.thinking } : {}) },
    limits: { ...v.limits, ...o.limits },
  };
}

/** Throws an error naming the variant when its tools, prompt or context are inconsistent. */
export function validateVariant(v: ResolvedVariant, promptsDir: string = PROMPTS_DIR): void {
  const fail = (msg: string): never => {
    throw new Error(`Variant "${v.name}": ${msg}`);
  };
  if (v.tools.length === 0) fail("no tools");
  const owner = new Map<string, string>();
  for (const t of v.tools) {
    let registers: string[];
    if ((BUILTIN_TOOLS as readonly string[]).includes(t)) registers = [t];
    else if (Object.hasOwn(MODULES, t)) registers = MODULES[t as keyof typeof MODULES].registers;
    else return fail(`unknown tool "${t}"`);
    for (const r of registers) {
      const prev = owner.get(r);
      if (prev !== undefined) fail(`tool name "${r}" is registered by both "${prev}" and "${t}"`);
      owner.set(r, t);
    }
  }
  if (v.context.mode !== "pi" && v.context.mode !== "self-managed") fail(`unknown context mode "${String(v.context.mode)}"`);
  if (v.prompt !== "pi-default") {
    if (!existsSync(join(promptsDir, v.prompt))) fail(`prompt file "${v.prompt}" not found`);
    const { header } = readPrompt(v.prompt, promptsDir);
    if (header.requires_context && header.requires_context !== v.context.mode) {
      fail(`prompt "${v.prompt}" requires context ${header.requires_context}, but context is ${v.context.mode}`);
    }
  }
}
