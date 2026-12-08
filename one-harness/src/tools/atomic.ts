// Source: XZ-X/tool-arch-study (MIT) commit fd3fbbe, agent_src/trae-agent/trae_agent/tools/
// atomic_view_tool.py, atomic_search_tool.py, atomic_edit_tool.py, atomic_insert_tool.py, atomic_create_tool.py
// (names, descriptions, parameters, checks, error texts, result formats), tools/run.py (maybe_truncate, 16 000 chars)
// and tools/base.py (get_input_schema). The originals are derived from Anthropic's computer-use demo (MIT).
// Paths come from the model in Git Bash form (/c/...) and are converted to Windows paths for file access.
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync, type Dirent } from "node:fs";
import { resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { loadRunConfig, type RunConfig } from "../core/run-config.js";
import { fromShellPath } from "../core/paths.js";
import { traeResultText, type TraeExecResult } from "./trae-bash.js";

// ---- descriptions (get_description) ----

export const VIEW_DESCRIPTION = `View the content of a file.
The \`file\` parameter must be a valid path to a file.
The \`add_line_numbers\` parameter controls whether to add line numbers to the output.
The \`start_line\` and \`end_line\` parameters can be used to specify a range of lines to view.
The line numbers count starts from 1.
The exact range will be [start_line, end_line), meaning that the \`start_line\` is inclusive and the \`end_line\` is exclusive.
If \`end_line\` is larger than the number of lines in the file, it will be adjusted to the last line.
The \`start_line\` must be smaller than the \`end_line\` and must be smaller than the number of lines in the file.
`;

// In the Python source this is a non-raw string, so "\\s" there is "\s" here.
export const SEARCH_DESCRIPTION = String.raw`Search a string in a file or a directory.
The tool will search for the given string in all files under the specified directory.
Syntax of python regular expression is supported.
You don't need to additionally escape the regular expression string.
Provide them as you would use in the r string in Python.
For example, to search for a definition starting with 'def' and ending with '(', you can use the following:
pattern: "def\s+\w+\s*\("
file_or_dir: "/path/to/file/or/dir"
The tool will interpret the pattern just like pattern = re.compile(r"def\s+\w+\s*\(") in Python.

If more than 20 matches are found, only the first 20 matches will be returned.
`;

export const EDIT_DESCRIPTION = `Edit a file specified by \`path\`. Replace the \`old_string\` with the \`new_string\`.
The \`path\` is the path to the file to edit.
The \`old_string\` is the string to replace.
The \`new_string\` is the string to replace with.
`;

export const INSERT_DESCRIPTION = `Insert a string at the specified line in a file.
The \`path\` is the path to the file to insert the string into.
The \`insert_line\` is the line to insert the string after.
The \`new_string\` is the string to insert.
`;

export const CREATE_DESCRIPTION = `Create a file at the specified path with the given content.
The \`path\` is the path to the file to create.
The \`content\` is the content of the file to create.
`;

// ---- Python behaviour the originals rely on ----

/** str.expandtabs() (tab size 8). */
export function expandTabs(s: string): string {
  let out = "";
  let col = 0;
  for (const ch of s) {
    if (ch === "\t") { const n = 8 - (col % 8); out += " ".repeat(n); col += n; }
    else if (ch === "\n" || ch === "\r") { out += ch; col = 0; }
    else { out += ch; col++; }
  }
  return out;
}

const TRUNCATED_MESSAGE =
  "<response clipped><NOTE>To save on context only part of this file has been shown to you. You should retry this tool after you have searched inside the file with `grep -n` in order to find the line numbers of what you are looking for.</NOTE>";
const MAX_RESPONSE_LEN = 16000;
/** run.py maybe_truncate */
function maybeTruncate(content: string): string {
  const cps = Array.from(content);
  return cps.length <= MAX_RESPONSE_LEN ? content : cps.slice(0, MAX_RESPONSE_LEN).join("") + TRUNCATED_MESSAGE;
}

/** str(pathlib.PurePosixPath(p)): drops empty and "." segments, "" becomes ".". */
function pyPath(p: string): string {
  const abs = p.startsWith("/");
  const parts = p.split("/").filter((x) => x !== "" && x !== ".");
  return (abs ? "/" : "") + parts.join("/") || ".";
}

/** Message of the UnicodeDecodeError Python raises for invalid UTF-8, or undefined if the bytes are valid. */
function utf8Error(buf: Buffer): string | undefined {
  try { new TextDecoder("utf-8", { fatal: true }).decode(buf); return undefined; } catch { /* find the byte */ }
  const need = (b: number) => (b >= 0xc2 && b <= 0xdf ? 1 : b >= 0xe0 && b <= 0xef ? 2 : b >= 0xf0 && b <= 0xf4 ? 3 : -1);
  const hex = (b: number) => "0x" + b.toString(16).padStart(2, "0");
  const fmt = (a: number, z: number, why: string) =>
    `'utf-8' codec can't decode ${a === z ? `byte ${hex(buf[a])} in position ${a}` : `bytes in position ${a}-${z}`}: ${why}`;
  for (let i = 0; i < buf.length; ) {
    const b = buf[i];
    if (b < 0x80) { i++; continue; }
    const n = need(b);
    if (n < 0) return fmt(i, i, "invalid start byte");
    let k = 0;
    while (k < n && i + 1 + k < buf.length && (buf[i + 1 + k] & 0xc0) === 0x80) k++;
    if (k < n) return fmt(i, i + k, i + 1 + k >= buf.length ? "unexpected end of data" : "invalid continuation byte");
    i += n + 1;
  }
  return fmt(0, 0, "invalid continuation byte"); // overlong forms and surrogates
}

/** str(OSError) for the cases that happen here; `shown` is the path as the model gave it. */
function osError(e: any, shown: string): string {
  const map: Record<string, [number, string]> = {
    ENOENT: [2, "No such file or directory"], EACCES: [13, "Permission denied"], EISDIR: [21, "Is a directory"],
    ENOTDIR: [20, "Not a directory"], EEXIST: [17, "File exists"], EPERM: [1, "Operation not permitted"],
  };
  const m = map[e?.code];
  return m ? `[Errno ${m[0]}] ${m[1]}: '${shown}'` : String(e?.message ?? e);
}

/** Path.read_text(): UTF-8 with universal newlines. Throws a message string like the original's ToolError text. */
function readText(real: string, shown: string): string {
  let buf: Buffer;
  try {
    buf = readFileSync(real);
  } catch (e) {
    throw new ToolError(`Ran into ${osError(e, shown)} while trying to read ${shown}`);
  }
  const bad = utf8Error(buf);
  if (bad) throw new ToolError(`Ran into ${bad} while trying to read ${shown}`);
  return buf.toString("utf8").replace(/^﻿?/, (m) => m).replace(/\r\n?/g, "\n");
}

function writeText(real: string, text: string, shown: string): void {
  try {
    writeFileSync(real, text);
  } catch (e) {
    throw new ToolError(`Ran into ${osError(e, shown)} while trying to write to ${shown}`);
  }
}

class ToolError extends Error {}

const fail = (error: string): TraeExecResult => ({ output: null, error });
const ok = (output: string): TraeExecResult => ({ output });

function realPath(p: string, cfg: RunConfig): string {
  return resolve(cfg.workspaceDir, fromShellPath(p));
}

/** _make_output */
function makeOutput(content: string, descriptor: string, initLine = 1): string {
  content = expandTabs(maybeTruncate(content));
  const body = content.split("\n").map((line, i) => `${String(i + initLine).padStart(6)}\t${line}`).join("\n");
  return `Here's the result of running \`cat -n\` on ${descriptor}:\n` + body + "\n";
}

const SNIPPET_LINES = 4;

function validatePath(path: string, mustExist: boolean, real: string): string {
  // pathlib.Path(path): is_absolute() is "starts with /"
  const shown = pyPath(path);
  if (!shown.startsWith("/")) {
    throw new ToolError(`The path ${shown} is not an absolute path, it should start with \`/\`. Maybe you meant ${pyPath("/" + shown)}?`);
  }
  if (mustExist) {
    if (!existsSync(real)) throw new ToolError(`The path ${shown} does not exist. Please provide a valid path.`);
  } else if (existsSync(real)) {
    throw new ToolError(`File already exists at: ${shown}. Cannot overwrite files using command \`create\`.`);
  }
  return shown;
}

const has = (a: any, k: string) => a != null && typeof a === "object" && a[k] !== undefined;
const textOf = (r: TraeExecResult) => traeResultText(r);

// ---- file_create_tool ----

export async function fileCreateTool(p: { path: string; content: string }, cfg: RunConfig = loadRunConfig()): Promise<string> {
  return textOf(runCreate(p, cfg));
}
function runCreate(a: any, cfg: RunConfig): TraeExecResult {
  if (!has(a, "path")) return fail("No path provided for the file_create_tool tool");
  try {
    const real = realPath(String(a.path), cfg);
    const shown = validatePath(String(a.path), false, real);
    const fileText = a.content;
    if (typeof fileText !== "string") return fail("Parameter `file_text` is required and must be a string for command: create");
    writeText(real, fileText, shown);
    return ok(`File created successfully at: ${shown}`);
  } catch (e) {
    if (e instanceof ToolError) return fail(e.message);
    throw e;
  }
}

// ---- str_replace_based_edit_tool ----

function count(hay: string, needle: string): number {
  if (needle === "") return Array.from(hay).length + 1;
  let n = 0;
  for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + needle.length)) n++;
  return n;
}

export async function strReplaceTool(
  p: { path: string; old_str: string; new_str?: string | null },
  cfg: RunConfig = loadRunConfig(),
): Promise<string> {
  return textOf(runStrReplace(p, cfg));
}
function runStrReplace(a: any, cfg: RunConfig): TraeExecResult {
  if (!has(a, "path")) return fail("No path provided for the str_replace_based_edit_tool tool");
  try {
    const real = realPath(String(a.path), cfg);
    const shown = validatePath(String(a.path), true, real);
    const oldIn = has(a, "old_str") ? a.old_str : null;
    if (typeof oldIn !== "string") return fail("Parameter `old_str` is required and should be a string for command: str_replace");
    const newIn = has(a, "new_str") ? a.new_str : null;
    if (!(newIn === null || typeof newIn === "string")) return fail("Parameter `new_str` should be a string or null for command: str_replace");

    const fileContent = expandTabs(readText(real, shown));
    const oldStr = expandTabs(oldIn);
    const newStr = newIn !== null ? expandTabs(newIn) : "";
    const occurrences = count(fileContent, oldStr);
    if (occurrences === 0) throw new ToolError(`No replacement was performed, old_str \`${oldStr}\` did not appear verbatim in ${shown}.`);
    if (occurrences > 1) {
      const lines = fileContent.split("\n").flatMap((l, i) => (l.includes(oldStr) ? [i + 1] : []));
      throw new ToolError(
        `No replacement was performed. Multiple occurrences of old_str \`${oldStr}\` in lines [${lines.join(", ")}]. Please ensure it is unique`,
      );
    }
    const at = fileContent.indexOf(oldStr);
    const newContent = fileContent.slice(0, at) + newStr + fileContent.slice(at + oldStr.length);
    writeText(real, newContent, shown);

    const replacementLine = fileContent.slice(0, at).split("\n").length - 1;
    const startLine = Math.max(0, replacementLine - SNIPPET_LINES);
    const endLine = replacementLine + SNIPPET_LINES + (newStr.split("\n").length - 1);
    const snippet = newContent.split("\n").slice(startLine, endLine + 1).join("\n");
    let msg = `The file ${shown} has been edited. `;
    msg += makeOutput(snippet, `a snippet of ${shown}`, startLine + 1);
    msg += "Review the changes and make sure they are as expected. Edit the file again if necessary.";
    return ok(msg);
  } catch (e) {
    if (e instanceof ToolError) return fail(e.message);
    throw e;
  }
}

// ---- string_insert_tool ----

export async function stringInsertTool(
  p: { path: string; insert_line: number; new_str: string },
  cfg: RunConfig = loadRunConfig(),
): Promise<string> {
  return textOf(runInsert(p, cfg));
}
function runInsert(a: any, cfg: RunConfig): TraeExecResult {
  if (!has(a, "path")) return fail("No path provided for the string_insert_tool tool");
  try {
    const real = realPath(String(a.path), cfg);
    const shown = validatePath(String(a.path), true, real);
    const insertLine = has(a, "insert_line") ? a.insert_line : null;
    if (typeof insertLine !== "number" || !Number.isInteger(insertLine)) {
      return fail("Parameter `insert_line` is required and should be integer for command: insert");
    }
    const newIn = has(a, "new_str") ? a.new_str : null;
    if (typeof newIn !== "string") return fail("Parameter `new_str` is required for command: insert");

    const fileTextLines = expandTabs(readText(real, shown)).split("\n");
    const newStrLines = expandTabs(newIn).split("\n");
    const n = fileTextLines.length;
    if (insertLine < 0 || insertLine > n) {
      throw new ToolError(`Invalid \`insert_line\` parameter: ${insertLine}. It should be within the range of lines of the file: [0, ${n}]`);
    }
    const newLines = [...fileTextLines.slice(0, insertLine), ...newStrLines, ...fileTextLines.slice(insertLine)];
    const snippet = [
      ...fileTextLines.slice(Math.max(0, insertLine - SNIPPET_LINES), insertLine),
      ...newStrLines,
      ...fileTextLines.slice(insertLine, insertLine + SNIPPET_LINES),
    ].join("\n");
    writeText(real, newLines.join("\n"), shown);

    let msg = `The file ${shown} has been edited. `;
    msg += makeOutput(snippet, "a snippet of the edited file", Math.max(1, insertLine - SNIPPET_LINES + 1));
    msg += "Review the changes and make sure they are as expected (correct indentation, no duplicate lines, etc). Edit the file again if necessary.";
    return ok(msg);
  } catch (e) {
    if (e instanceof ToolError) return fail(e.message);
    throw e;
  }
}

// ---- view_tool ----

export async function viewTool(
  p: { file: string; add_line_numbers: boolean; start_line: number; end_line: number },
  cfg: RunConfig = loadRunConfig(),
): Promise<string> {
  return textOf(runView(p, cfg));
}
function runView(a: any, cfg: RunConfig): TraeExecResult {
  if (!has(a, "file")) return fail("No file provided for the view_tool tool");
  const file = String(a.file);
  const real = realPath(file, cfg);
  let isFile = false;
  try { isFile = statSync(real).isFile(); } catch { /* not there */ }
  if (!isFile) return fail(`Provided path '${file}' is not a file.`);
  const addLineNumbers = has(a, "add_line_numbers") ? Boolean(a.add_line_numbers) : false;
  if (!has(a, "start_line")) return fail("No start_line provided for the view_tool tool");
  const startLine = Math.trunc(Number(a.start_line));
  if (!has(a, "end_line")) return fail("No end_line provided for the view_tool tool");
  let endLine = Math.trunc(Number(a.end_line));
  if (startLine < 1 || endLine <= startLine) {
    return fail(`Invalid line range: start_line (${startLine}) must be less than end_line (${endLine}) and both must be positive.`);
  }
  try {
    const lines = readLines(real).map((l) => l.replace(/\n$/, ""));
    const total = lines.length;
    if (startLine > total) return fail(`start_line (${startLine}) is greater than the total number of lines in the file (${total}).`);
    if (endLine > total) endLine = total;
    const out: string[] = [];
    // The original iterates range(start_line - 1, end_line), so end_line itself is included despite the description.
    for (let i = startLine - 1; i < endLine; i++) out.push(addLineNumbers ? `${i + 1}: ${lines[i]}` : lines[i]);
    if (out.length === 0) return ok("No lines to display in the specified range.");
    return ok(out.join("\n"));
  } catch (e) {
    return fail(`Error reading file '${file}': ${pyReadError(e, file)}`);
  }
}

// ---- search_tool ----

// Python's mimetypes (default table): extensions that map to text/*.
const TEXT_EXT = new Set(["txt", "py", "css", "csv", "tsv", "html", "htm", "js", "mjs", "md", "markdown", "rst", "c", "h", "ksh", "pl", "bat", "etx", "ics", "rtx", "sgml", "sgm", "vcf", "bas"]);
function mimeGuess(path: string): "text" | "other" | "none" {
  const ext = /\.([^./\\]+)$/.exec(path)?.[1]?.toLowerCase();
  if (!ext) return "none";
  return TEXT_EXT.has(ext) ? "text" : "other";
}
const mimeName = (path: string) => (mimeGuess(path) === "text" ? "text/plain" : "None");

function posixJoin(a: string, b: string): string {
  if (b.startsWith("/")) return b;
  if (a === "" || a.endsWith("/")) return a + b;
  return a + "/" + b;
}

export async function searchTool(p: { pattern: string; file_or_dir: string }, cfg: RunConfig = loadRunConfig()): Promise<string> {
  return textOf(runSearch(p, cfg));
}
function runSearch(a: any, cfg: RunConfig): TraeExecResult {
  const pattern = has(a, "pattern") ? String(a.pattern) : null;
  const fileOrDir = has(a, "file_or_dir") ? String(a.file_or_dir) : null;
  if (pattern === null || fileOrDir === null) return fail("Pattern or file/directory not provided for the search_tool tool");
  const real = realPath(fileOrDir, cfg);
  if (!existsSync(real)) return fail(`Provided path '${fileOrDir}' does not exist.`);
  const st = statSync(real);
  if (!st.isDirectory() && !st.isFile()) return fail(`Provided path '${fileOrDir}' is neither a file nor a directory.`);

  try {
    const matches: string[] = [];
    const errors: string[] = [];
    let re: RegExp | undefined; // compiled on first use, like re.search
    // re.search on a line that still has its "\n"; Python's `$` also matches before a final newline.
    const hit = (line: string) => (re ??= new RegExp(pattern)).test(line.replace(/\n$/, ""));
    if (st.isFile()) {
      const nonText = mimeGuess(real) !== "text";
      let lines: string[] | undefined;
      try { lines = readLines(real); } catch (e) {
        if (nonText) {
          return fail(`File '${fileOrDir}' might not be a text file, it has type '${mimeName(real)}'. Error reading file: ${pyReadError(e, fileOrDir)}`);
        }
      }
      // content_lines is unbound when the read failed on a text file: the original ends in its NameError.
      if (lines === undefined) throw new Error("cannot access local variable 'content_lines' where it is not associated with a value");
      for (let i = 0; i < lines.length; i++) {
        if (hit(lines[i])) matches.push(`${fileOrDir}:${i + 1}: ${lines[i].trim()}`);
        if (matches.length >= 20) break;
      }
    } else {
      const walk = (dispDir: string, realDir: string): boolean => {
        let entries: Dirent[];
        try { entries = readdirSync(realDir, { withFileTypes: true }); } catch { return false; }
        const files = entries.filter((e) => !e.isDirectory());
        const dirs = entries.filter((e) => e.isDirectory());
        for (const f of files) {
          const disp = posixJoin(dispDir, f.name);
          const rf = resolve(realDir, f.name);
          const nonText = mimeGuess(rf) !== "text";
          let lines: string[];
          try { lines = readLines(rf); } catch (e) {
            if (nonText) continue;
            errors.push(`Error reading ${disp}: ${pyReadError(e, disp)}`);
            continue;
          }
          for (let i = 0; i < lines.length; i++) {
            if (hit(lines[i])) matches.push(`${disp}:${i + 1}: ${lines[i].trim()}`);
            if (matches.length >= 20) break;
          }
          if (matches.length >= 20) return true;
        }
        for (const d of dirs) if (walk(posixJoin(dispDir, d.name), resolve(realDir, d.name))) return true;
        return false;
      };
      walk(fileOrDir, real);
    }
    if (matches.length === 0) return ok("No matches found.");
    let output = matches.join("\n");
    if (errors.length) output += `\n\nPotential errors encountered:\n${errors.join("\n")}`;
    return ok(output);
  } catch (e) {
    return fail(`Error searching for pattern: ${(e as Error).message}`);
  }
}

class ReadError extends Error {}
/** readlines() with newlines kept: throws ReadError (UnicodeDecodeError text) or the fs error. */
function readLines(real: string): string[] {
  const buf = readFileSync(real);
  const bad = utf8Error(buf);
  if (bad) throw new ReadError(bad);
  const text = buf.toString("utf8").replace(/\r\n?/g, "\n");
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}
function pyReadError(e: unknown, shown: string): string {
  return e instanceof ReadError ? e.message : osError(e, shown);
}

// ---- tool definitions ----

/** Tool.get_input_schema: all parameters required, in the original order. */
function schema(props: [string, string, string][]) {
  return Type.Unsafe({
    type: "object",
    properties: Object.fromEntries(props.map(([n, type, description]) => [n, { type, description }])),
    required: props.map(([n]) => n),
    additionalProperties: false,
  });
}

const PATH_DESC = "Absolute path to file or directory, e.g. `/repo/file.py` or `/repo`.";
const NEW_STR_DESC =
  "Optional parameter of `str_replace` command containing the new string (if not given, no string will be added). Required parameter of `insert` command containing the string to insert.";

export function createAtomicTools() {
  const mk = (name: string, description: string, parameters: any, run: (a: any, cfg: RunConfig) => TraeExecResult) => ({
    name,
    label: name,
    description,
    parameters,
    async execute(_id: string, params: any) {
      return { content: [{ type: "text" as const, text: textOf(run(params, loadRunConfig())) }], details: {} };
    },
  });
  return [
    mk("view_tool", VIEW_DESCRIPTION, schema([
      ["file", "string", "The file to view."],
      ["add_line_numbers", "boolean", "Whether to add line numbers to the output."],
      ["start_line", "integer", "The first line to view (inclusive)."],
      ["end_line", "integer", "The last line to view (exclusive)."],
    ]), runView),
    mk("search_tool", SEARCH_DESCRIPTION, schema([
      ["pattern", "string", "The regular expression pattern to search for."],
      ["file_or_dir", "string", "The file or directory to search in."],
    ]), runSearch),
    mk("str_replace_based_edit_tool", EDIT_DESCRIPTION, schema([
      ["new_str", "string", NEW_STR_DESC],
      ["old_str", "string", "Required parameter of `str_replace` command containing the string in `path` to replace."],
      ["path", "string", PATH_DESC],
    ]), runStrReplace),
    mk("string_insert_tool", INSERT_DESCRIPTION, schema([
      ["insert_line", "integer", "Required parameter of `insert` command. The `new_str` will be inserted AFTER the line `insert_line` of `path`."],
      ["new_str", "string", NEW_STR_DESC],
      ["path", "string", PATH_DESC],
    ]), runInsert),
    mk("file_create_tool", CREATE_DESCRIPTION, schema([
      ["content", "string", "Required parameter of `create` command, with the content of the file to be created."],
      ["path", "string", PATH_DESC],
    ]), runCreate),
  ];
}

export default function (pi: ExtensionAPI) {
  for (const t of createAtomicTools()) pi.registerTool(t as any);
}
