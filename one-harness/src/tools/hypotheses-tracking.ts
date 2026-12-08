// Source: XZ-X/tool-arch-study (MIT) commit fd3fbbe, agent_src/trae-agent/trae_agent/tools/hypotheses_tracking_tool.py
// (name, description, parameters, validation, error texts, result formats), tools/base.py (get_input_schema, ToolExecResult),
// agent/base.py (10 000-char tool result limit, via traeResultText). The original is derived from Anthropic's computer-use demo (MIT).
// Extra (not in the original, invisible to the model): the state is written to <artifactsDir>/hypotheses.json after each call.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { loadRunConfig, type RunConfig } from "../core/run-config.js";
import { traeResultText, type TraeExecResult } from "./trae-bash.js";

/** get_description */
export const HYPOTHESES_DESCRIPTION = `A structured tool for managing hypotheses during problem-solving.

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

export interface HypothesisRecord {
  hypothesis_id: string;
  hypothesis: string;
  status: string;
  confidence?: number;
  rationale?: string;
  evidence_for?: string[];
  evidence_against?: string[];
  next_tests?: string[];
}

interface UpdateData {
  note?: string;
  hypotheses?: HypothesisRecord[];
  add?: HypothesisRecord[];
  update?: HypothesisRecord[];
  remove_ids?: string[];
  change_summary?: string;
  next_action?: string;
}

const PY_WS = /^[\t\n\v\f\r\x1c-\x1f \x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\t\n\v\f\r\x1c-\x1f \x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/g;
/** str.strip() (Python's whitespace set, not JS's). */
export const pyStrip = (s: string): string => s.replace(PY_WS, "");

/** JSON null and a missing key both read as Python's None. */
const get = (o: any, k: string): unknown => (o != null && Object.hasOwn(o, k) ? o[k] ?? undefined : undefined);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isStrList = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");

/** json.dumps(..., indent=2) for a dict whose values are plain ASCII text or integers. */
const dumps = (o: object): string => JSON.stringify(o, null, 2);

/** The original raises ValueError; its message goes into the error block. */
class ValueError extends Error {}

function validateRecord(obj: unknown, field: string): HypothesisRecord {
  if (!isObj(obj)) throw new ValueError(`Invalid ${field} item: must be an object`);
  const reqStr = (key: string): string => {
    const v = Object.hasOwn(obj, key) ? obj[key] : undefined;
    if (typeof v !== "string" || !pyStrip(v)) throw new ValueError(`Invalid ${field} item: ${key} must be a non-empty string`);
    return pyStrip(v);
  };
  const hypothesis_id = reqStr("hypothesis_id");
  const hypothesis = reqStr("hypothesis");

  const status = get(obj, "status");
  if (typeof status !== "string" || !["active", "confirmed", "invalidated", "parked"].includes(status)) {
    throw new ValueError(`Invalid ${field} item: status must be one of "active", "confirmed", "invalidated", "parked"`);
  }

  let confidence = get(obj, "confidence");
  if (confidence !== undefined) {
    // isinstance(x, (int, float)): a bool passes, float(True) == 1.0
    if (typeof confidence === "boolean") confidence = confidence ? 1 : 0;
    if (typeof confidence !== "number") throw new ValueError(`Invalid ${field} item: confidence must be a number`);
    if (confidence < 0 || confidence > 1) throw new ValueError(`Invalid ${field} item: confidence must be between 0.0 and 1.0`);
  }
  const optStr = (key: string): string | undefined => {
    const v = get(obj, key);
    if (v === undefined) return undefined;
    if (typeof v !== "string") throw new ValueError(`Invalid ${field} item: ${key} must be a string`);
    return v;
  };
  const optStrList = (key: string): string[] | undefined => {
    const v = get(obj, key);
    if (v === undefined) return undefined;
    if (!isStrList(v)) throw new ValueError(`Invalid ${field} item: ${key} must be an array of strings`);
    return [...v];
  };
  const rec: HypothesisRecord = { hypothesis_id, hypothesis, status };
  if (confidence !== undefined) rec.confidence = confidence as number;
  const rationale = optStr("rationale");
  if (rationale !== undefined) rec.rationale = rationale;
  for (const k of ["evidence_for", "evidence_against", "next_tests"] as const) {
    const v = optStrList(k);
    if (v !== undefined) rec[k] = v;
  }
  return rec;
}

function validateUpdate(args: unknown): UpdateData {
  const optString = (key: string): string | undefined => {
    const v = get(args, key);
    if (v !== undefined && typeof v !== "string") throw new ValueError(`Invalid ${key}: must be a string`);
    return v as string | undefined;
  };
  const note = optString("note");
  const change_summary = optString("change_summary");
  const next_action = optString("next_action");
  const optRecords = (key: string): HypothesisRecord[] | undefined => {
    const v = get(args, key);
    if (v === undefined) return undefined;
    if (!Array.isArray(v)) throw new ValueError(`Invalid ${key}: must be an array of objects`);
    return v.map((item) => validateRecord(item, key));
  };
  const hypotheses = optRecords("hypotheses");
  const add = optRecords("add");
  const update = optRecords("update");
  const remove_ids = get(args, "remove_ids");
  if (remove_ids !== undefined && !isStrList(remove_ids)) throw new ValueError("Invalid remove_ids: must be an array of strings");
  if ([hypotheses, add, update, remove_ids, note, change_summary, next_action].every((v) => v === undefined)) {
    throw new ValueError("No update provided: include hypotheses and/or add/update/remove_ids and/or note");
  }
  return { note, hypotheses, add, update, remove_ids: remove_ids as string[] | undefined, change_summary, next_action };
}

/** HypothesesTrackingTool: the state and execute(). */
export class HypothesesTracker {
  private history: UpdateData[] = [];
  private current = new Map<string, HypothesisRecord>();

  execute(args: unknown): TraeExecResult {
    try {
      const data = validateUpdate(args);
      if (data.hypotheses !== undefined) this.current = new Map(data.hypotheses.map((h) => [h.hypothesis_id, h]));
      for (const h of data.add ?? []) this.current.set(h.hypothesis_id, h);
      for (const h of data.update ?? []) this.current.set(h.hypothesis_id, h);
      for (const id of data.remove_ids ?? []) this.current.delete(id);
      this.history.push(data);

      const count = (s: string) => [...this.current.values()].filter((h) => h.status === s).length;
      const response = {
        hypotheses_total: this.current.size,
        active: count("active"),
        parked: count("parked"),
        invalidated: count("invalidated"),
        confirmed: count("confirmed"),
        history_length: this.history.length,
      };
      return { output: `Hypothesis scaffolding update completed.\n\nStatus:\n${dumps(response)}` };
    } catch (e) {
      if (!(e instanceof ValueError)) throw e;
      return { error: `Hypothesis scaffolding failed: ${e.message}\n\nDetails:\n${dumps({ error: e.message, status: "failed" })}` };
    }
  }

  /** Current hypotheses and the number of successful updates, for the analysis file. */
  snapshot(): { history_length: number; hypotheses: HypothesisRecord[] } {
    return { history_length: this.history.length, hypotheses: [...this.current.values()] };
  }
}

/** Tool.get_input_schema: every parameter is required (the ToolParameter default), none has `items`. */
export const HYPOTHESES_PARAMETERS = Type.Unsafe({
  type: "object",
  properties: {
    note: { type: "string", description: "Optional context note about why you're updating hypotheses." },
    hypotheses: {
      type: "array",
      description:
        "Full current hypothesis set. Each item is an object with fields: " +
        "hypothesis_id (string), hypothesis (string), status (string), " +
        "confidence (number, optional), rationale (string, optional), " +
        "evidence_for (array of strings, optional), evidence_against (array of strings, optional), " +
        "next_tests (array of strings, optional).",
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

/** Writing the analysis file must never change what the model sees. */
function persist(tracker: HypothesesTracker, cfg: RunConfig): void {
  try {
    mkdirSync(cfg.artifactsDir, { recursive: true });
    writeFileSync(join(cfg.artifactsDir, "hypotheses.json"), JSON.stringify(tracker.snapshot(), null, 2));
  } catch { /* analysis only */ }
}

export function createHypothesesTool(getTracker: () => HypothesesTracker, getConfig: () => RunConfig) {
  return {
    name: "hypotheses_tracking",
    label: "hypotheses_tracking",
    description: HYPOTHESES_DESCRIPTION,
    parameters: HYPOTHESES_PARAMETERS,
    async execute(_id: string, params: unknown) {
      const tracker = getTracker();
      const text = traeResultText(tracker.execute(params));
      try { persist(tracker, getConfig()); } catch { /* analysis only */ }
      return { content: [{ type: "text" as const, text }], details: {} };
    },
  };
}

export default function (pi: ExtensionAPI) {
  const tracker = new HypothesesTracker();
  pi.registerTool(createHypothesesTool(() => tracker, () => loadRunConfig()) as any);
}
