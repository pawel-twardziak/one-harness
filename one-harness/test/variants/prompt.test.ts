import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadVariant, applyOverrides } from "../../src/variants/load.js";
import { assemblePrompt, renderUserMessage, readPrompt, PROMPTS_DIR } from "../../src/variants/prompt.js";

const values = { transcript_path: "/c/runs/a b/ctx/transcript.json", image_part: '{"type":"image"}', workdir: "/c/runs/a b/workspace" };

describe("assemblePrompt", () => {
  it("pi-default + self-managed appends the fragment with transcript_path substituted", () => {
    const v = applyOverrides(loadVariant("pi-default"), { context: { mode: "self-managed" } });
    const r = assemblePrompt(v, values);
    expect(r.kind).toBe("pi-default");
    if (r.kind !== "pi-default") throw new Error();
    expect(r.append).toContain("/c/runs/a b/ctx/transcript.json");
    expect(r.append).toContain('{"type":"image"}');
    expect(r.append).not.toMatch(/\{[a-z_]+\}/);
    expect(r.append).not.toMatch(/license:/);
  });

  it("pi-default + pi has no append", () => {
    expect(assemblePrompt(loadVariant("pi-default"), values)).toEqual({ kind: "pi-default" });
  });

  it("freehand replaces, with no fragment and no YAML header", () => {
    const r = assemblePrompt(loadVariant("freehand"), values);
    expect(r.kind).toBe("replace");
    if (r.kind !== "replace") throw new Error();
    expect(r.text).toMatch(/^You are a coding agent\./);
    expect(r.text).not.toContain("license:");
    expect(r.text).not.toContain("---");
    expect(r.text).not.toMatch(/\{[a-z_]+\}/);
    expect(r.text).toContain("/c/runs/a b/ctx/transcript.json");
    expect(r.text.split("Your editable context is stored in").length).toBe(2);
  });

  it("the fragment is exactly the two context paragraphs of freehand.md", () => {
    const fh = readPrompt("freehand.md").body;
    const frag = readPrompt("fragments/self-managed.md").body;
    expect(fh).toContain(frag.trim());
    expect(frag.trim().split(/\n\n/).length).toBe(2);
  });

  it("ms prompts replace Pi's prompt and carry no task_done wording", () => {
    for (const n of ["ms-bashonly", "ms-hypotrack", "ms-scratchpad", "ms-atomic", "ms-nlsearch", "ms-python"]) {
      const r = assemblePrompt(loadVariant(n), values);
      expect(r.kind).toBe("replace");
      if (r.kind === "replace") {
        expect(r.text).not.toMatch(/task_done|TASK_DONE/);
        expect(r.text).not.toMatch(/\{[a-z_]+\}/);
      }
    }
  });

  it("every prompt file has a source and license header", () => {
    for (const f of ["freehand.md", "fragments/self-managed.md", "ms-trae-bashonly.md", "ms-trae-hypotracking.md", "ms-trae-scratchpad.md", "ms-python.md", "ms-context-subagent.md"]) {
      const h = readPrompt(f).header;
      expect(h.source.length, f).toBeGreaterThan(0);
      expect(h.license, f).toBe("MIT");
    }
    expect(readPrompt("freehand.md").header.requires_context).toBe("self-managed");
    expect(readFileSync(join(PROMPTS_DIR, "ms-context-subagent.md"), "utf8")).toContain("{workdir}");
  });
});

describe("renderUserMessage", () => {
  it("ms-atomic uses the Trae template", () => {
    const m = renderUserMessage(loadVariant("ms-atomic"), { prompt: "Fix $1 {workdir} bug" }, "/c/w s");
    expect(m.startsWith("[Project root path]:\n/c/w s\n\n[Problem statement]: We're currently solving the following issue within our repository. Here's the issue text:\nFix $1 {workdir} bug\n")).toBe(true);
  });
  it("without a template returns the task as is", () => {
    expect(renderUserMessage(loadVariant("freehand"), { prompt: "do it" }, "/w")).toBe("do it");
  });
});
