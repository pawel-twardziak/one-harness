import { describe, it, expect } from "vitest";
import { mkdtempSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadVariant, applyOverrides, validateVariant, VARIANTS_DIR } from "../../src/variants/load.js";
import { MODULES, BUILTIN_TOOLS } from "../../src/variants/schema.js";

function tmpVariants(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "oh-variants-"));
  for (const [n, c] of Object.entries(files)) writeFileSync(join(dir, n + ".yaml"), c);
  return dir;
}

describe("loadVariant", () => {
  it("loads freehand", () => {
    const v = loadVariant("freehand");
    expect(v.tools).toEqual(["freehand-bash"]);
    expect(v.context.mode).toBe("self-managed");
    expect(v.prompt).toBe("freehand.md");
  });

  it("defaults compaction on for pi context", () => {
    expect(loadVariant("pi-default").context).toEqual({ mode: "pi", compaction: true });
  });

  it("extends: inherits, overrides and concatenates deviations", () => {
    const dir = tmpVariants({
      base: "source: s1\ndeviations: [d1]\ntools: [bash]\nprompt: pi-default\nlimits: {maxTurns: 5, maxMinutes: 9}\nuser_template: 'T {task}'\n",
      child: "extends: base\nsource: s2\ndeviations: [d2]\nlimits: {maxTurns: 7}\n",
    });
    const v = loadVariant("child", dir);
    expect(v.name).toBe("child");
    expect(v.source).toBe("s2");
    expect(v.tools).toEqual(["bash"]);
    expect(v.prompt).toBe("pi-default");
    expect(v.deviations).toEqual(["d1", "d2"]);
    expect(v.limits).toEqual({ maxTurns: 7, maxMinutes: 9 });
    expect(v.userTemplate).toBe("T {task}");
  });

  it("rejects extends cycles and path-like names", () => {
    const dir = tmpVariants({ a: "extends: b\n", b: "extends: a\n" });
    expect(() => loadVariant("a", dir)).toThrow(/cycle/i);
    expect(() => loadVariant("../x", dir)).toThrow(/name/i);
  });
});

describe("applyOverrides", () => {
  it("replaces context, sets thinking, merges limits, does not mutate", () => {
    const v = loadVariant("ms-bashonly");
    const o = applyOverrides(v, { context: { mode: "self-managed" }, thinking: "high", limits: { maxCostUsd: 1 } });
    expect(o.context.mode).toBe("self-managed");
    expect(o.settings.thinking).toBe("high");
    expect(o.limits).toEqual({ maxTurns: 200, maxCostUsd: 1 });
    expect(v.context.mode).toBe("pi");
    expect(v.settings.thinking).toBeUndefined();
  });
});

describe("validateVariant", () => {
  const base = () => loadVariant("pi-default");
  it("accepts a valid variant", () => {
    expect(() => validateVariant(base())).not.toThrow();
  });
  it("throws on unknown tool, naming the variant", () => {
    expect(() => validateVariant({ ...base(), tools: ["nope"] })).toThrow(/pi-default.*nope/);
  });
  it("throws when two items register the same tool name", () => {
    expect(() => validateVariant({ ...base(), tools: ["bash", "freehand-bash"] })).toThrow(/pi-default.*bash/);
  });
  it("throws when requires_context self-managed prompt meets pi context", () => {
    const bad = applyOverrides(loadVariant("freehand"), { context: { mode: "pi" } });
    expect(() => validateVariant(bad)).toThrow(/freehand.*self-managed/);
  });
  it("throws on a missing prompt file", () => {
    expect(() => validateVariant({ ...base(), prompt: "missing.md" })).toThrow(/pi-default.*missing\.md/);
  });
});

describe("MODULES", () => {
  it("has the expected registrations", () => {
    expect(MODULES["schmid-bash"].registers).toEqual(["bash"]);
    expect(MODULES["view-media"].registers).toEqual(["view_media"]);
    expect(MODULES["atomic"].registers).toEqual(["view_tool", "search_tool", "str_replace_based_edit_tool", "string_insert_tool", "file_create_tool"]);
    expect(MODULES["record-context"].registers).toEqual(["record_relevant_context", "remove_relevant_context", "update_relevant_context"]);
    expect(BUILTIN_TOOLS).toContain("grep");
  });
});

describe("shipped variants", () => {
  const names = readdirSync(VARIANTS_DIR).filter((f) => f.endsWith(".yaml")).map((f) => f.replace(/\.yaml$/, ""));
  it("has the 11 starting variants", () => {
    expect(names.sort()).toEqual(["bash-only", "freehand", "ms-atomic", "ms-bashonly", "ms-hypotrack", "ms-nlsearch", "ms-python", "ms-scratchpad", "one-tool", "one-tool-media", "pi-default"]);
  });
  for (const n of names) {
    it(`${n} loads and validates`, () => {
      const v = loadVariant(n);
      validateVariant(v);
      expect(v.source.length).toBeGreaterThan(0);
      if (n.startsWith("ms-")) {
        expect(v.deviations.some((d) => /task_done/.test(d))).toBe(true);
        expect(v.deviations.some((d) => /default.*sampling/i.test(d))).toBe(true);
        expect(v.limits.maxTurns).toBe(200);
        expect(v.userTemplate).toMatch(/^\[Project root path\]:/);
      }
    });
  }
  it("one-tool variants document the Pi default prompt", () => {
    for (const n of ["one-tool", "one-tool-media"]) {
      const v = loadVariant(n);
      expect(v.prompt).toBe("pi-default");
      expect(v.deviations.some((d) => /Schmid.*(not|never) published/i.test(d))).toBe(true);
    }
  });
});
