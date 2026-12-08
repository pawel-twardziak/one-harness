import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { HypothesesTracker, createHypothesesTool, HYPOTHESES_DESCRIPTION } from "../../src/tools/hypotheses-tracking.js";
import { loadRunConfig } from "../../src/core/run-config.js";

// Verbatim from XZ-X/tool-arch-study fd3fbbe, trae_agent/tools/hypotheses_tracking_tool.py (get_description).
const DESC = `A structured tool for managing hypotheses during problem-solving.

Use this tool to keep an explicit, up-to-date set of hypotheses about the problem.
After each non-trivial observation, update the hypothesis set: add new hypotheses,
revise existing ones, adjust confidence, and mark hypotheses as confirmed or invalidated.

When to use this tool:
- Debugging or investigating root causes
- Exploratory coding / ambiguous requirements
- Planning experiments, tests, and validation steps
- Any task where you want explicit belief tracking

Hypothesis structure:
- hypothesis_id: stable identifier (keep stable across revisions)
- hypothesis: short, testable claim
- status: one of "active", "parked", "invalidated", "confirmed"
- confidence: optional number in [0.0, 1.0]
- rationale: optional short explanation
- evidence_for / evidence_against: optional concrete bullets (tests, logs, constraints, user statements)
- next_tests: optional actionable, discriminative tests (separate hypotheses)

Recommended lifecycle:
- active: plausible and being considered
- parked: plausible but not currently pursued
- invalidated: contradicted by evidence
- confirmed: strongly supported / effectively proven

Confidence guidance (optional):
- 0.2: weakly plausible
- 0.5: credible
- 0.8: strong
- 0.95+: near-certain

Update modes:
- Provide the full current hypothesis set in "hypotheses", OR
- Provide a delta update using "add", "update", and "remove_ids"

Guidelines:
1. Prefer frequent small updates.
2. Invalidate quickly; confirm only with strong evidence.
3. Keep evidence concrete; keep next_tests discriminative.
4. Preserve hypothesis_id stability when revising.
5. Use delta updates for small changes; send full state when many changes occur.`;

const json = (o: object) => JSON.stringify(o, null, 2);
const okText = (o: object) => "Hypothesis scaffolding update completed.\n\nStatus:\n" + json(o);
const failText = (m: string) => `Hypothesis scaffolding failed: ${m}\n\nDetails:\n` + json({ error: m, status: "failed" });
const h = (id: string, status = "active", extra: object = {}) => ({ hypothesis_id: id, hypothesis: `claim ${id}`, status, ...extra });

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "hyp a b-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("HypothesesTracker.execute", () => {
  it("add two, update one to confirmed, remove the other", () => {
    const t = new HypothesesTracker();
    expect(t.execute({ add: [h("H1"), h("H2")] }).output).toBe(
      okText({ hypotheses_total: 2, active: 2, parked: 0, invalidated: 0, confirmed: 0, history_length: 1 }));
    expect(t.execute({ update: [h("H1", "confirmed", { confidence: 0.9 })] }).output).toBe(
      okText({ hypotheses_total: 2, active: 1, parked: 0, invalidated: 0, confirmed: 1, history_length: 2 }));
    expect(t.execute({ remove_ids: ["H2", "nope"] }).output).toBe(
      okText({ hypotheses_total: 1, active: 0, parked: 0, invalidated: 0, confirmed: 1, history_length: 3 }));
    expect((t.snapshot() as any).hypotheses).toEqual([{ hypothesis_id: "H1", hypothesis: "claim H1", status: "confirmed", confidence: 0.9 }]);
  });
  it("full set replaces state, deltas apply on top; blanks are trimmed", () => {
    const t = new HypothesesTracker();
    t.execute({ add: [h("A")] });
    const r = t.execute({ hypotheses: [h(" B ", "parked"), h("C", "invalidated")], add: [h("D")], remove_ids: ["C"] });
    expect(r.output).toBe(okText({ hypotheses_total: 2, active: 1, parked: 1, invalidated: 0, confirmed: 0, history_length: 2 }));
    expect((t.snapshot() as any).hypotheses.map((x: any) => x.hypothesis_id)).toEqual(["B", "D"]);
  });
  it("accepts a note alone and treats null as absent", () => {
    const t = new HypothesesTracker();
    expect(t.execute({ note: "n", add: null, hypotheses: null }).output).toContain('"history_length": 1');
  });
  it("accepts booleans as confidence like Python (bool is an int)", () => {
    const t = new HypothesesTracker();
    expect(t.execute({ add: [h("A", "active", { confidence: true })] }).output).toContain("hypotheses_total");
    expect((t.snapshot() as any).hypotheses[0].confidence).toBe(1);
  });
  const bad: [string, any, string][] = [
    ["status outside the list", { add: [h("A", "done")] }, 'Invalid add item: status must be one of "active", "confirmed", "invalidated", "parked"'],
    ["missing status", { hypotheses: [{ hypothesis_id: "A", hypothesis: "x" }] }, 'Invalid hypotheses item: status must be one of "active", "confirmed", "invalidated", "parked"'],
    ["confidence 1.5", { update: [h("A", "active", { confidence: 1.5 })] }, "Invalid update item: confidence must be between 0.0 and 1.0"],
    ["confidence -0.1", { add: [h("A", "active", { confidence: -0.1 })] }, "Invalid add item: confidence must be between 0.0 and 1.0"],
    ["confidence string", { add: [h("A", "active", { confidence: "high" })] }, "Invalid add item: confidence must be a number"],
    ["empty hypothesis_id", { add: [h("")] }, "Invalid add item: hypothesis_id must be a non-empty string"],
    ["blank hypothesis_id", { add: [h("  ")] }, "Invalid add item: hypothesis_id must be a non-empty string"],
    ["missing hypothesis", { add: [{ hypothesis_id: "A", status: "active" }] }, "Invalid add item: hypothesis must be a non-empty string"],
    ["item not an object", { add: ["x"] }, "Invalid add item: must be an object"],
    ["array item null", { add: [null] }, "Invalid add item: must be an object"],
    ["list not an array", { add: "x" }, "Invalid add: must be an array of objects"],
    ["rationale number", { add: [h("A", "active", { rationale: 3 })] }, "Invalid add item: rationale must be a string"],
    ["evidence_for not strings", { add: [h("A", "active", { evidence_for: [1] })] }, "Invalid add item: evidence_for must be an array of strings"],
    ["next_tests not array", { add: [h("A", "active", { next_tests: "x" })] }, "Invalid add item: next_tests must be an array of strings"],
    ["note number", { note: 1 }, "Invalid note: must be a string"],
    ["change_summary number", { change_summary: 1 }, "Invalid change_summary: must be a string"],
    ["next_action number", { next_action: 1 }, "Invalid next_action: must be a string"],
    ["remove_ids bad", { remove_ids: [1] }, "Invalid remove_ids: must be an array of strings"],
    ["nothing", {}, "No update provided: include hypotheses and/or add/update/remove_ids and/or note"],
    ["all null", { note: null, add: null }, "No update provided: include hypotheses and/or add/update/remove_ids and/or note"],
  ];
  it.each(bad)("error: %s", (_n, args, msg) => {
    const t = new HypothesesTracker();
    expect(t.execute(args)).toEqual({ error: failText(msg) });
    expect((t.snapshot() as any).history_length).toBe(0); // a failed call changes nothing
  });
  it("a failing item leaves earlier valid state untouched", () => {
    const t = new HypothesesTracker();
    t.execute({ add: [h("A")] });
    t.execute({ add: [h("B"), h("C", "bogus")] });
    expect((t.snapshot() as any).hypotheses.map((x: any) => x.hypothesis_id)).toEqual(["A"]);
  });
});

describe("hypotheses_tracking tool", () => {
  it("has the original description and schema", () => {
    expect(HYPOTHESES_DESCRIPTION).toBe(DESC);
    const t = createHypothesesTool(() => new HypothesesTracker(), () => loadRunConfig());
    expect(t.name).toBe("hypotheses_tracking");
    expect(t.description).toBe(DESC);
    // tools/base.py get_input_schema: every parameter required (default), no `items`.
    expect(JSON.parse(JSON.stringify(t.parameters))).toEqual({
      type: "object",
      properties: {
        note: { type: "string", description: "Optional context note about why you're updating hypotheses." },
        hypotheses: {
          type: "array",
          description:
            "Full current hypothesis set. Each item is an object with fields: hypothesis_id (string), hypothesis (string), status (string), confidence (number, optional), rationale (string, optional), evidence_for (array of strings, optional), evidence_against (array of strings, optional), next_tests (array of strings, optional).",
        },
        add: { type: "array", description: "Hypotheses to add (same object schema as in hypotheses)." },
        update: { type: "array", description: "Hypotheses to update/replace by hypothesis_id (same object schema as in hypotheses)." },
        remove_ids: { type: "array", description: "Hypothesis IDs to remove from active tracking (array of strings)." },
        change_summary: { type: "string", description: "Concise summary of what changed." },
        next_action: { type: "string", description: "Optional: what you plan to do next, based on the current hypothesis set." },
      },
      required: ["note", "hypotheses", "add", "update", "remove_ids", "change_summary", "next_action"],
      additionalProperties: false,
    });
    expect(Object.keys((t.parameters as any).properties)).toEqual(["note", "hypotheses", "add", "update", "remove_ids", "change_summary", "next_action"]);
  });
  it("returns the original text, errors as 'Error: ...', and writes hypotheses.json after each call", async () => {
    const cfg = { ...loadRunConfig(), artifactsDir: join(dir, "art") };
    const tr = new HypothesesTracker();
    const t = createHypothesesTool(() => tr, () => cfg);
    const r1: any = await t.execute("1", { add: [h("A")] });
    expect(r1.content[0].text).toBe(okText({ hypotheses_total: 1, active: 1, parked: 0, invalidated: 0, confirmed: 0, history_length: 1 }));
    const file = join(dir, "art", "hypotheses.json");
    expect(JSON.parse(readFileSync(file, "utf8")).hypotheses.map((x: any) => x.hypothesis_id)).toEqual(["A"]);
    const r2: any = await t.execute("2", { add: [h("B", "bogus")] });
    expect(r2.content[0].text).toBe("Error: " + failText('Invalid add item: status must be one of "active", "confirmed", "invalidated", "parked"'));
    await t.execute("3", { remove_ids: ["A"] });
    expect(JSON.parse(readFileSync(file, "utf8")).hypotheses).toEqual([]);
  });
  it("returns the same result when the state file cannot be written", async () => {
    const blocker = join(dir, "blocker");
    writeFileSync(blocker, "x");
    const cfg = { ...loadRunConfig(), artifactsDir: join(blocker, "art") };
    const t = createHypothesesTool(() => new HypothesesTracker(), () => cfg);
    const r: any = await t.execute("1", { add: [h("A")] });
    expect(r.content[0].text).toBe(okText({ hypotheses_total: 1, active: 1, parked: 0, invalidated: 0, confirmed: 0, history_length: 1 }));
  });
});
