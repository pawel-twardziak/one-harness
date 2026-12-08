import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import type { PromptHeader, ResolvedVariant } from "./schema.js";

export const PROMPTS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../../prompts");
const FRAGMENT = "fragments/self-managed.md";

export interface PromptValues {
  transcript_path: string;
  image_part: string;
  workdir: string;
}

/** Reads a prompt file and splits the YAML header from the body (the body is returned verbatim). */
export function readPrompt(file: string, dir: string = PROMPTS_DIR): { header: PromptHeader; body: string } {
  const text = readFileSync(join(dir, file), "utf8");
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
  if (!m) throw new Error(`Prompt ${file}: missing YAML header`);
  const header = parse(m[1]) as PromptHeader;
  if (!header?.source || !header?.license) throw new Error(`Prompt ${file}: header needs source and license`);
  return { header, body: text.slice(m[0].length) };
}

/** Replaces `{key}` for the given keys in a single pass; other braces are left alone. */
export function fillPlaceholders(text: string, values: Record<string, string>): string {
  return text.replace(/\{([a-z_]+)\}/g, (all, k: string) => (Object.hasOwn(values, k) ? values[k] : all));
}

export function assemblePrompt(
  v: ResolvedVariant,
  values: PromptValues,
): { kind: "pi-default"; append?: string } | { kind: "replace"; text: string } {
  const selfManaged = v.context.mode === "self-managed";
  const fragment = (): string => fillPlaceholders(readPrompt(FRAGMENT).body.trim(), { ...values });
  if (v.prompt === "pi-default") {
    return selfManaged ? { kind: "pi-default", append: fragment() } : { kind: "pi-default" };
  }
  const { header, body } = readPrompt(v.prompt);
  let text = fillPlaceholders(body, { ...values });
  // Prompts that already contain the context paragraphs declare requires_context and get no fragment.
  if (selfManaged && header.requires_context !== "self-managed") text = `${text.trimEnd()}\n\n${fragment()}\n`;
  return { kind: "replace", text };
}

export function renderUserMessage(v: ResolvedVariant, task: { prompt: string }, workdir: string): string {
  if (!v.userTemplate) return task.prompt;
  return fillPlaceholders(v.userTemplate, { task: task.prompt, workdir });
}
