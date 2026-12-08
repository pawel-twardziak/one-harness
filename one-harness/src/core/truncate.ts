import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

/** Format of Freehand's truncate_middle. */
export function truncateMiddle(text: string, limit: number, fullPath?: string): string {
  if (text.length <= limit) return text;
  const head = Math.floor(limit / 2);
  const tail = limit - head;
  const omitted = text.length - limit;
  const note = fullPath
    ? `…[${omitted} chars truncated; full output: ${fullPath}]…`
    : `…[${omitted} chars truncated]…`;
  return `${text.slice(0, head)}\n${note}\n${text.slice(text.length - tail)}`;
}

export function truncateHeadTailLines(text: string, head = 400, tail = 400, fullPath?: string): string {
  const lines = text.split("\n");
  if (lines.length <= head + tail) return text;
  const omitted = lines.length - head - tail;
  const marker = `…[${omitted} lines omitted${fullPath ? `; full output: ${fullPath}` : ""}]…`;
  return [...lines.slice(0, head), marker, ...lines.slice(lines.length - tail)].join("\n");
}

export function saveFullOutput(dir: string, prefix: string, text: string): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${prefix}-${Date.now()}-${randomUUID().slice(0, 8)}.txt`);
  writeFileSync(file, text);
  return file;
}
