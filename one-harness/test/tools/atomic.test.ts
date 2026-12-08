import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  viewTool, searchTool, strReplaceTool, stringInsertTool, fileCreateTool, createAtomicTools, expandTabs,
} from "../../src/tools/atomic.js";
import { toShellPath } from "../../src/core/paths.js";
import { loadRunConfig, type RunConfig } from "../../src/core/run-config.js";

// Extracted with Python's ast from XZ-X/tool-arch-study fd3fbbe, trae_agent/tools/atomic_*.py
// (get_name, get_description, get_parameters; ToolParameter.required defaults to True).
const SPEC: Record<string, { get_name: string; get_description: string; params: { name: string; type: string; description: string; required?: boolean }[] }> = {
 "file_create_tool": {
  "get_name": "file_create_tool",
  "get_description": "Create a file at the specified path with the given content.\nThe `path` is the path to the file to create.\nThe `content` is the content of the file to create.\n",
  "params": [
   {
    "name": "content",
    "type": "string",
    "description": "Required parameter of `create` command, with the content of the file to be created."
   },
   {
    "name": "path",
    "type": "string",
    "description": "Absolute path to file or directory, e.g. `/repo/file.py` or `/repo`.",
    "required": true
   }
  ]
 },
 "str_replace_based_edit_tool": {
  "get_name": "str_replace_based_edit_tool",
  "get_description": "Edit a file specified by `path`. Replace the `old_string` with the `new_string`.\nThe `path` is the path to the file to edit.\nThe `old_string` is the string to replace.\nThe `new_string` is the string to replace with.\n",
  "params": [
   {
    "name": "new_str",
    "type": "string",
    "description": "Optional parameter of `str_replace` command containing the new string (if not given, no string will be added). Required parameter of `insert` command containing the string to insert."
   },
   {
    "name": "old_str",
    "type": "string",
    "description": "Required parameter of `str_replace` command containing the string in `path` to replace."
   },
   {
    "name": "path",
    "type": "string",
    "description": "Absolute path to file or directory, e.g. `/repo/file.py` or `/repo`.",
    "required": true
   }
  ]
 },
 "string_insert_tool": {
  "get_name": "string_insert_tool",
  "get_description": "Insert a string at the specified line in a file.\nThe `path` is the path to the file to insert the string into.\nThe `insert_line` is the line to insert the string after.\nThe `new_string` is the string to insert.\n",
  "params": [
   {
    "name": "insert_line",
    "type": "integer",
    "description": "Required parameter of `insert` command. The `new_str` will be inserted AFTER the line `insert_line` of `path`."
   },
   {
    "name": "new_str",
    "type": "string",
    "description": "Optional parameter of `str_replace` command containing the new string (if not given, no string will be added). Required parameter of `insert` command containing the string to insert."
   },
   {
    "name": "path",
    "type": "string",
    "description": "Absolute path to file or directory, e.g. `/repo/file.py` or `/repo`.",
    "required": true
   }
  ]
 },
 "search_tool": {
  "get_name": "search_tool",
  "get_description": "Search a string in a file or a directory.\nThe tool will search for the given string in all files under the specified directory.\nSyntax of python regular expression is supported.\nYou don't need to additionally escape the regular expression string.\nProvide them as you would use in the r string in Python.\nFor example, to search for a definition starting with 'def' and ending with '(', you can use the following:\npattern: \"def\\s+\\w+\\s*\\(\"\nfile_or_dir: \"/path/to/file/or/dir\"\nThe tool will interpret the pattern just like pattern = re.compile(r\"def\\s+\\w+\\s*\\(\") in Python.\n\nIf more than 20 matches are found, only the first 20 matches will be returned.\n",
  "params": [
   {
    "name": "pattern",
    "type": "string",
    "description": "The regular expression pattern to search for.",
    "required": true
   },
   {
    "name": "file_or_dir",
    "type": "string",
    "description": "The file or directory to search in.",
    "required": true
   }
  ]
 },
 "view_tool": {
  "get_name": "view_tool",
  "get_description": "View the content of a file.\nThe `file` parameter must be a valid path to a file.\nThe `add_line_numbers` parameter controls whether to add line numbers to the output.\nThe `start_line` and `end_line` parameters can be used to specify a range of lines to view.\nThe line numbers count starts from 1.\nThe exact range will be [start_line, end_line), meaning that the `start_line` is inclusive and the `end_line` is exclusive.\nIf `end_line` is larger than the number of lines in the file, it will be adjusted to the last line.\nThe `start_line` must be smaller than the `end_line` and must be smaller than the number of lines in the file.\n",
  "params": [
   {
    "name": "file",
    "type": "string",
    "description": "The file to view.",
    "required": true
   },
   {
    "name": "add_line_numbers",
    "type": "boolean",
    "description": "Whether to add line numbers to the output.",
    "required": true
   },
   {
    "name": "start_line",
    "type": "integer",
    "description": "The first line to view (inclusive).",
    "required": true
   },
   {
    "name": "end_line",
    "type": "integer",
    "description": "The last line to view (exclusive).",
    "required": true
   }
  ]
 }
};
const TOO_LONG = "\nThe tool output is too long. Only show the last 10000 characters here.";

let base: string;
let cfg: RunConfig;
let sh: (name: string) => string; // model-visible (Git Bash) path of a file in the workspace
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "atom a b-"));
  cfg = { ...loadRunConfig(), workspaceDir: base };
  sh = (n) => toShellPath(join(base, n));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));
const put = (n: string, c: string) => { writeFileSync(join(base, n), c); return sh(n); };
const get = (n: string) => readFileSync(join(base, n), "utf8");

describe("tool definitions", () => {
  it("names, descriptions and parameter schemas match the original files", () => {
    const tools = createAtomicTools();
    expect(tools.map((t) => t.name).sort()).toEqual(Object.keys(SPEC).sort());
    for (const t of tools) {
      const o = SPEC[t.name];
      expect(t.description).toBe(o.get_description);
      const s = t.parameters as any;
      expect(Object.keys(s.properties)).toEqual(o.params.map((p) => p.name));
      for (const p of o.params) expect(s.properties[p.name]).toEqual({ type: p.type, description: p.description });
      expect(s.required).toEqual(o.params.map((p) => p.name));
      expect(s.additionalProperties).toBe(false);
    }
  });
});

describe("file_create_tool", () => {
  it("creates a file and reports the path", async () => {
    const p = sh("new.txt");
    expect(await fileCreateTool({ path: p, content: "hi\n" }, cfg)).toBe(`File created successfully at: ${p}`);
    expect(get("new.txt")).toBe("hi\n");
  });
  it("refuses to overwrite, and relative paths", async () => {
    const p = put("a.txt", "x");
    expect(await fileCreateTool({ path: p, content: "y" }, cfg)).toBe(
      `Error: File already exists at: ${p}. Cannot overwrite files using command \`create\`.`,
    );
    expect(get("a.txt")).toBe("x");
    expect(await fileCreateTool({ path: "rel/x.txt", content: "y" }, cfg)).toBe(
      "Error: The path rel/x.txt is not an absolute path, it should start with `/`. Maybe you meant /rel/x.txt?",
    );
  });
  it("missing parameters give the original errors and write nothing", async () => {
    expect(await fileCreateTool({ content: "y" } as any, cfg)).toBe("Error: No path provided for the file_create_tool tool");
    const p = sh("n.txt");
    expect(await fileCreateTool({ path: p } as any, cfg)).toBe(
      "Error: Parameter `file_text` is required and must be a string for command: create",
    );
    expect(existsSync(join(base, "n.txt"))).toBe(false);
  });
  it("a missing parent directory is reported as a write error", async () => {
    const p = sh("nodir/f.txt");
    expect(await fileCreateTool({ path: p, content: "y" }, cfg)).toBe(
      `Error: Ran into [Errno 2] No such file or directory: '${p}' while trying to write to ${p}`,
    );
  });
});

describe("str_replace_based_edit_tool", () => {
  it("old_str 0 times: original error, file unchanged", async () => {
    const p = put("f.txt", "alpha\nbeta\n");
    expect(await strReplaceTool({ path: p, old_str: "gamma", new_str: "x" }, cfg)).toBe(
      `Error: No replacement was performed, old_str \`gamma\` did not appear verbatim in ${p}.`,
    );
    expect(get("f.txt")).toBe("alpha\nbeta\n");
  });
  it("old_str 2 times: original error with line numbers, file unchanged", async () => {
    const p = put("f.txt", "a\nb\na\n");
    expect(await strReplaceTool({ path: p, old_str: "a", new_str: "x" }, cfg)).toBe(
      "Error: No replacement was performed. Multiple occurrences of old_str `a` in lines [1, 3]. Please ensure it is unique",
    );
    expect(get("f.txt")).toBe("a\nb\na\n");
  });
  it("exactly once: file changed, result in the original format", async () => {
    const p = put("f.txt", "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\nl9\nl10\n");
    const r = await strReplaceTool({ path: p, old_str: "l5", new_str: "FIVE" }, cfg);
    expect(get("f.txt")).toBe("l1\nl2\nl3\nl4\nFIVE\nl6\nl7\nl8\nl9\nl10\n");
    expect(r).toBe(
      `The file ${p} has been edited. Here's the result of running \`cat -n\` on a snippet of ${p}:\n` +
      "     1\tl1\n     2\tl2\n     3\tl3\n     4\tl4\n     5\tFIVE\n     6\tl6\n     7\tl7\n     8\tl8\n     9\tl9\n" +
      "Review the changes and make sure they are as expected. Edit the file again if necessary.",
    );
  });
  it("null new_str deletes; tabs are expanded like Python's expandtabs", async () => {
    const p = put("f.txt", "a\tb\nc\n");
    await strReplaceTool({ path: p, old_str: "c", new_str: null }, cfg);
    expect(get("f.txt")).toBe("a       b\n\n");
  });
  it("parameter and path errors, nothing changed", async () => {
    const p = put("f.txt", "abc");
    expect(await strReplaceTool({ path: p } as any, cfg)).toBe(
      "Error: Parameter `old_str` is required and should be a string for command: str_replace",
    );
    expect(await strReplaceTool({ path: p, old_str: "a", new_str: 5 } as any, cfg)).toBe(
      "Error: Parameter `new_str` should be a string or null for command: str_replace",
    );
    expect(await strReplaceTool({ old_str: "a" } as any, cfg)).toBe("Error: No path provided for the str_replace_based_edit_tool tool");
    const missing = sh("zz.txt");
    expect(await strReplaceTool({ path: missing, old_str: "a", new_str: "b" }, cfg)).toBe(
      `Error: The path ${missing} does not exist. Please provide a valid path.`,
    );
    expect(get("f.txt")).toBe("abc");
  });
  it("shows at most 16000 chars of the snippet, then the tool result limit", async () => {
    const p = put("f.txt", "start\n" + "x".repeat(30000) + "\n");
    const r = await strReplaceTool({ path: p, old_str: "start", new_str: "S" }, cfg);
    expect(r.length).toBeLessThanOrEqual(10000 + TOO_LONG.length + 200);
    expect(r).toContain(TOO_LONG);
  });
});

describe("string_insert_tool", () => {
  it("inserts after the given line, original result", async () => {
    const p = put("f.txt", "a\nb\nc");
    const r = await stringInsertTool({ path: p, insert_line: 1, new_str: "NEW" }, cfg);
    expect(get("f.txt")).toBe("a\nNEW\nb\nc");
    expect(r).toBe(
      `The file ${p} has been edited. Here's the result of running \`cat -n\` on a snippet of the edited file:\n` +
      "     1\ta\n     2\tNEW\n     3\tb\n     4\tc\n" +
      "Review the changes and make sure they are as expected (correct indentation, no duplicate lines, etc). Edit the file again if necessary.",
    );
  });
  it("range and parameter errors, nothing changed", async () => {
    const p = put("f.txt", "a\nb");
    expect(await stringInsertTool({ path: p, insert_line: 9, new_str: "x" }, cfg)).toBe(
      "Error: Invalid `insert_line` parameter: 9. It should be within the range of lines of the file: [0, 2]",
    );
    expect(await stringInsertTool({ path: p, new_str: "x" } as any, cfg)).toBe(
      "Error: Parameter `insert_line` is required and should be integer for command: insert",
    );
    expect(await stringInsertTool({ path: p, insert_line: 1 } as any, cfg)).toBe(
      "Error: Parameter `new_str` is required for command: insert",
    );
    expect(await stringInsertTool({ insert_line: 1, new_str: "x" } as any, cfg)).toBe("Error: No path provided for the string_insert_tool tool");
    expect(get("f.txt")).toBe("a\nb");
  });
});

describe("view_tool", () => {
  const five = "one\ntwo\nthree\nfour\nfive\n";
  it("returns lines start..end with line numbers (the original loop includes end_line)", async () => {
    const p = put("v.txt", five);
    expect(await viewTool({ file: p, add_line_numbers: true, start_line: 2, end_line: 4 }, cfg)).toBe("2: two\n3: three\n4: four");
    expect(await viewTool({ file: p, add_line_numbers: false, start_line: 2, end_line: 3 }, cfg)).toBe("two\nthree");
  });
  it("end_line past the end is clamped", async () => {
    const p = put("v.txt", five);
    expect(await viewTool({ file: p, add_line_numbers: true, start_line: 4, end_line: 99 }, cfg)).toBe("4: four\n5: five");
  });
  it("errors from the original", async () => {
    const p = put("v.txt", five);
    expect(await viewTool({ file: p, add_line_numbers: true, start_line: 3, end_line: 3 }, cfg)).toBe(
      "Error: Invalid line range: start_line (3) must be less than end_line (3) and both must be positive.",
    );
    expect(await viewTool({ file: p, add_line_numbers: true, start_line: 9, end_line: 10 }, cfg)).toBe(
      "Error: start_line (9) is greater than the total number of lines in the file (5).",
    );
    expect(await viewTool({ file: sh("none.txt"), add_line_numbers: true, start_line: 1, end_line: 2 }, cfg)).toBe(
      `Error: Provided path '${sh("none.txt")}' is not a file.`,
    );
    expect(await viewTool({ add_line_numbers: true, start_line: 1, end_line: 2 } as any, cfg)).toBe("Error: No file provided for the view_tool tool");
    expect(await viewTool({ file: p, add_line_numbers: true, end_line: 2 } as any, cfg)).toBe("Error: No start_line provided for the view_tool tool");
    expect(await viewTool({ file: p, add_line_numbers: true, start_line: 1 } as any, cfg)).toBe("Error: No end_line provided for the view_tool tool");
  });
  it("limits long output to the last 10000 chars", async () => {
    const p = put("big.txt", Array.from({ length: 3000 }, (_, i) => "line" + i).join("\n") + "\n");
    const r = await viewTool({ file: p, add_line_numbers: false, start_line: 1, end_line: 3000 }, cfg);
    expect(r.endsWith("line2999" + TOO_LONG)).toBe(true);
  });
});

describe("search_tool", () => {
  it("finds a pattern in a directory, paths in the model's form", async () => {
    mkdirSync(join(base, "d/sub"), { recursive: true });
    writeFileSync(join(base, "d/a.py"), "x = 1\ndef foo(a):\n  pass\n");
    writeFileSync(join(base, "d/sub/b.py"), "def bar():\n");
    const dir = sh("d");
    const r = await searchTool({ pattern: String.raw`def\s+\w+\s*\(`, file_or_dir: dir }, cfg);
    expect(r).toBe(`${dir}/a.py:2: def foo(a):\n${dir}/sub/b.py:1: def bar():`);
  });
  it("searches a single file, reports no matches, caps at 20", async () => {
    const f = put("one.txt", Array.from({ length: 30 }, (_, i) => "hit" + i).join("\n") + "\n");
    expect((await searchTool({ pattern: "hit", file_or_dir: f }, cfg)).split("\n")).toHaveLength(20);
    expect(await searchTool({ pattern: "zzz", file_or_dir: f }, cfg)).toBe("No matches found.");
  });
  it("skips non-text files in a directory and errors from the original", async () => {
    mkdirSync(join(base, "e"));
    writeFileSync(join(base, "e/bin.dat"), Buffer.from([0xff, 0xfe, 0x00, 0x41]));
    writeFileSync(join(base, "e/t.txt"), "needle\n");
    const dir = sh("e");
    expect(await searchTool({ pattern: "needle", file_or_dir: dir }, cfg)).toBe(`${dir}/t.txt:1: needle`);
    expect(await searchTool({ pattern: "x", file_or_dir: sh("nope") }, cfg)).toBe(`Error: Provided path '${sh("nope")}' does not exist.`);
    expect(await searchTool({ pattern: "x" } as any, cfg)).toBe("Error: Pattern or file/directory not provided for the search_tool tool");
    expect(await searchTool({ file_or_dir: dir } as any, cfg)).toBe("Error: Pattern or file/directory not provided for the search_tool tool");
    const bin = sh("e/bin.dat");
    expect(await searchTool({ pattern: "A", file_or_dir: bin }, cfg)).toBe(
      `Error: File '${bin}' might not be a text file, it has type 'None'. Error reading file: 'utf-8' codec can't decode byte 0xff in position 0: invalid start byte`,
    );
  });
  it("an invalid pattern is reported", async () => {
    const f = put("one.txt", "a\n");
    expect(await searchTool({ pattern: "(", file_or_dir: f }, cfg)).toMatch(/^Error: Error searching for pattern: /);
  });
});

describe("expandTabs", () => {
  it("matches str.expandtabs()", () => {
    expect(expandTabs("a\tb")).toBe("a       b");
    expect(expandTabs("\tx\n\ty")).toBe("        x\n        y");
    expect(expandTabs("1234567\t8")).toBe("1234567 8");
  });
});
