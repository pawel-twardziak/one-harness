// Source: XZ-X/tool-arch-study (MIT) commit fd3fbbe, agent_src/trae-agent/analyze_tools/context_subagent/
// context_subagent_tools.py (ContextSpan, CodeSearchContext.new_id/format_list, merge_overlapping_context_spans,
// record_relevant_context / remove_relevant_context / update_relevant_context: names, descriptions, result texts) and
// main_context_subagent.py (_pretty_print_as_agent_results, _read_file_snippet_from_docker: snippet format).
// The original tools are OpenAI Agents SDK `function_tool`s; their schemas here follow the SDK's strict-mode output
// (every parameter required, an optional one is anyOf [type, null]).
// Extra (not in the original, invisible to the model): after each change the spans are written to <runDir>/spans.json,
// which find_code_context (the parent's tool) reads once the subagent has finished.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { fromShellPath, toShellPath } from "../core/paths.js";
import { loadRunConfig } from "../core/run-config.js";

/** ContextSpan (pydantic). */
export interface ContextSpan { id: string; filename: string; start_line: number; end_line: number; comment?: string }

/** CodeSearchContext: the spans, id generation and list formatting. */
export class ContextSpans {
  private spans = new Map<string, ContextSpan>();
  private nextId = 1;

  /** new_id(): ctx-0001, ctx-0002, ... */
  add(s: Omit<ContextSpan, "id">): string {
    const id = `ctx-${String(this.nextId++).padStart(4, "0")}`;
    this.spans.set(id, { id, ...s });
    return id;
  }

  has(id: string): boolean {
    return this.spans.has(id);
  }

  /** update_relevant_context: undefined fields stay unchanged; a reversed range is swapped; the id stays. No-op for an unknown id. */
  update(id: string, s: Partial<ContextSpan>): void {
    const cur = this.spans.get(id);
    if (!cur) return;
    const next: ContextSpan = { ...cur };
    if (s.filename !== undefined) next.filename = s.filename;
    if (s.start_line !== undefined) next.start_line = s.start_line;
    if (s.end_line !== undefined) next.end_line = s.end_line;
    if (s.comment !== undefined) next.comment = s.comment;
    if (next.start_line > next.end_line) [next.start_line, next.end_line] = [next.end_line, next.start_line];
    next.id = id;
    this.spans.set(id, next);
  }

  remove(id: string): void {
    this.spans.delete(id);
  }

  /** get_sorted_span_list(): by the numeric part of the id. */
  list(): ContextSpan[] {
    const key = (k: string) => { const n = Number.parseInt(k.split("-").pop() ?? "", 10); return Number.isNaN(n) ? 1e9 : n; };
    return [...this.spans.keys()].sort((a, b) => key(a) - key(b)).map((k) => this.spans.get(k)!);
  }

  /** format_list() */
  formatList(prefix = "existing contexts list:", highlightId?: string): string {
    const parts = this.list().map((s) => {
      let item = `${s.id}, ${s.filename}:${s.start_line}:${s.end_line}`;
      if (s.comment) item += `, ${s.comment}`;
      if (highlightId && s.id === highlightId) item += " (new added context)";
      return item;
    });
    return parts.length === 0 ? `${prefix} <empty>` : `${prefix} ${parts.join(", ")}`;
  }
}

/**
 * _normalize_fpath: an absolute path stays; a relative one goes under the repo root. On Windows a drive-letter path
 * (C:/... or C:\...) is absolute too: it is turned into the Git Bash form (/c/...) used for all file names here.
 */
function normalizePath(path: string, root: string): string {
  path = path.trim();
  if (!path) return root;
  if (/^[A-Za-z]:[\\/]/.test(path)) return toShellPath(path);
  if (path.startsWith("/")) return path;
  const r = root.replace(/\/+$/, "");
  path = path.replace(/^\/+/, "");
  if (path.startsWith(r.replace(/^\/+/, "") + "/")) return "/" + path;
  return `${r}/${path}`;
}

/**
 * merge_overlapping_context_spans: spans of one file that overlap or touch are merged (comments joined with " | ",
 * duplicates dropped) and the result is numbered "0", "1", ... The original calls _normalize_fpath without the repo root
 * for the spans after a gap in one file (so with the default /testbed); here the root is used throughout.
 */
function mergeSpans(spans: ContextSpan[], root: string): ContextSpan[] {
  const norm = spans.map((s) => ({ ...s, filename: normalizePath(s.filename, root) }));
  norm.sort((a, b) => (a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : a.start_line - b.start_line || a.end_line - b.end_line));
  const merged: ContextSpan[] = [];
  let cur: ContextSpan | undefined;
  for (const s of norm) {
    if (cur && s.filename === cur.filename && s.start_line <= cur.end_line + 1) {
      cur.end_line = Math.max(cur.end_line, s.end_line);
      const comments = [cur.comment, s.comment].filter((c): c is string => !!c);
      cur.comment = comments.length ? [...new Set(comments)].join(" | ") : undefined;
    } else {
      if (cur) merged.push(cur);
      cur = { ...s };
    }
  }
  if (cur) merged.push(cur);
  merged.forEach((s, i) => { s.id = String(i); });
  return merged;
}

/** `cat -n FILE | head -n END | tail -n (END-START+1)`: cat -n numbers are right-aligned to 6 and followed by a tab. */
function readSnippet(file: string, start: number, end: number): string | null {
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: false }).decode(readFileSync(file)); } catch { return null; }
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const numbered = lines.map((l, i) => `${String(i + 1).padStart(6, " ")}\t${l}`);
  const head = numbered.slice(0, Math.max(0, end));
  const count = end - start + 1;
  return (count > 0 ? head.slice(-count) : []).join("");
}

/**
 * _pretty_print_as_agent_results (the part after final_output): the merged spans, each as a ContextID block with
 * the file's lines as `cat -n` prints them. A span whose file cannot be read is left out (deviation: the original keeps it, its snippet being the `cat: ...: No such file` message). `workdir` is the task's
 * workspace; file names in the output are absolute Git Bash paths, as the original's are absolute container paths.
 */
export function renderSnippets(spans: ContextSpan[], workdir: string): string {
  const root = toShellPath(workdir);
  let out = "";
  for (const span of mergeSpans(spans, root)) {
    const content = readSnippet(fromShellPath(span.filename), span.start_line, span.end_line);
    if (content === null) continue;
    out += `<ContextID id=${span.id}>\n`;
    out += `Reasoning: ${span.comment ?? "None"}\n`;
    out += `File and Lines: ${span.filename}:${span.start_line}-${span.end_line}\n`;
    out += `Content:\n${content}\n`;
    out += `</ContextID>\n`;
  }
  return out;
}

const nullable = (type: string, title: string) => ({ anyOf: [{ type }, { type: "null" }], title });
const toolSchema = (properties: Record<string, unknown>) => Type.Unsafe({
  type: "object", properties, required: Object.keys(properties), additionalProperties: false,
});

export const RECORD_PARAMETERS = toolSchema({
  filename: { type: "string", title: "Filename" },
  start_line: { type: "integer", title: "Start Line" },
  end_line: { type: "integer", title: "End Line" },
  comment: nullable("string", "Comment"),
});
export const REMOVE_PARAMETERS = toolSchema({ id: { type: "string", title: "Id" } });
export const UPDATE_PARAMETERS = toolSchema({
  id: { type: "string", title: "Id" },
  filename: nullable("string", "Filename"),
  start_line: nullable("integer", "Start Line"),
  end_line: nullable("integer", "End Line"),
  comment: nullable("string", "Comment"),
});

export const RECORD_DESCRIPTION = "Adds a new span with an auto-generated id and returns ALL contexts as a string.";
export const REMOVE_DESCRIPTION = "Removes a span by id and returns ALL contexts as a string.";
export const UPDATE_DESCRIPTION = `Patches an existing span by id using only primitive args.
Any arg left as None is not changed.

Returns ALL contexts as a string.`;

/** The prefix the Agents SDK puts on a tool error (default_tool_error_function). Deviation: the original reports a pydantic ValidationError after the prefix and a failed record still consumes an id; here the message is ours and nothing is consumed. */
const toolError = (msg: string) => `An error occurred while running the tool. Please try again. Error: ${msg}`;
const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (t: string) => ({ content: [{ type: "text" as const, text: t }], details: {} });

/** `value` is absent or null (the model's None). */
const unset = (v: unknown) => v === undefined || v === null;
function check(p: Record<string, unknown>, key: string, type: "string" | "integer", required: boolean): string | null {
  const v = p[key];
  if (unset(v)) return required ? `Missing required argument: ${key}` : null;
  if (type === "string" ? typeof v !== "string" : !Number.isInteger(v)) return `Invalid argument ${key}: expected ${type === "string" ? "a string" : "an integer"}`;
  if (type === "integer" && (v as number) < 1) return `${key}: Input should be greater than or equal to 1`;
  return null;
}
const firstError = (...e: (string | null)[]) => e.find((x) => x !== null) ?? null;

export function createRecordTools(spans: ContextSpans, persist: () => void) {
  return [
    {
      name: "record_relevant_context", label: "record_relevant_context",
      description: RECORD_DESCRIPTION, parameters: RECORD_PARAMETERS,
      async execute(_id: string, params: unknown) {
        const p = isRec(params) ? params : {};
        const err = firstError(check(p, "filename", "string", true), check(p, "start_line", "integer", true),
          check(p, "end_line", "integer", true), check(p, "comment", "string", false));
        if (err) return text(toolError(err));
        const id = spans.add({
          filename: p.filename as string, start_line: p.start_line as number, end_line: p.end_line as number,
          comment: unset(p.comment) ? undefined : (p.comment as string),
        });
        persist();
        return text(spans.formatList(undefined, id));
      },
    },
    {
      name: "remove_relevant_context", label: "remove_relevant_context",
      description: REMOVE_DESCRIPTION, parameters: REMOVE_PARAMETERS,
      async execute(_id: string, params: unknown) {
        const p = isRec(params) ? params : {};
        const err = check(p, "id", "string", true);
        if (err) return text(toolError(err));
        const id = p.id as string;
        if (!spans.has(id)) return text(spans.formatList(`existing contexts list: (no-op; id not found: ${id})`));
        spans.remove(id);
        persist();
        return text(spans.formatList(`existing contexts list: (removed ${id})`));
      },
    },
    {
      name: "update_relevant_context", label: "update_relevant_context",
      description: UPDATE_DESCRIPTION, parameters: UPDATE_PARAMETERS,
      async execute(_id: string, params: unknown) {
        const p = isRec(params) ? params : {};
        const err = firstError(check(p, "id", "string", true), check(p, "filename", "string", false),
          check(p, "start_line", "integer", false), check(p, "end_line", "integer", false), check(p, "comment", "string", false));
        if (err) return text(toolError(err));
        const id = p.id as string;
        if (!spans.has(id)) return text(spans.formatList(`existing contexts list: (no-op; id not found: ${id})`));
        const patch: Partial<ContextSpan> = {};
        for (const k of ["filename", "comment"] as const) if (!unset(p[k])) patch[k] = p[k] as string;
        for (const k of ["start_line", "end_line"] as const) if (!unset(p[k])) patch[k] = p[k] as number;
        spans.update(id, patch);
        persist();
        return text(spans.formatList(`existing contexts list: (updated ${id})`));
      },
    },
  ];
}

export default function (pi: ExtensionAPI) {
  const spans = new ContextSpans();
  const persist = () => {
    // Writing the file must never change what the model sees.
    try {
      const cfg = loadRunConfig();
      mkdirSync(cfg.runDir, { recursive: true });
      writeFileSync(join(cfg.runDir, "spans.json"), JSON.stringify(spans.list(), null, 2));
    } catch { /* analysis and hand-off only */ }
  };
  for (const t of createRecordTools(spans, persist)) pi.registerTool(t as any);
}
