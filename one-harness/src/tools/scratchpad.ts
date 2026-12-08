// Source: XZ-X/tool-arch-study (MIT) commit fd3fbbe, agent_src/trae-agent/trae_agent/tools/scratchpad_tool.py
// (name, description, parameter, validation, error texts, result formats), tools/base.py (get_input_schema, ToolExecResult),
// agent/base.py (10 000-char tool result limit, via traeResultText). The original is derived from Anthropic's computer-use demo (MIT).
// Extra (not in the original, invisible to the model): each accepted note is appended to <artifactsDir>/scratchpad.jsonl.
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { loadRunConfig, type RunConfig } from "../core/run-config.js";
import { traeResultText, type TraeExecResult } from "./trae-bash.js";
import { pyStrip } from "./hypotheses-tracking.js";

/** get_description */
export const SCRATCHPAD_DESCRIPTION = `A scratchpad for intermediate notes.

Use this tool to write intermediate thoughts, partial results, or reminders.
Keep it focused. Do not put the final answer here.`;

/** ScratchpadTool: the state and execute(). */
export class Scratchpad {
  private history: string[] = [];
  private latest = "";

  execute(args: unknown): TraeExecResult {
    const v = args != null && typeof args === "object" && Object.hasOwn(args, "scratchpad") ? (args as any).scratchpad : undefined;
    const fail = (message: string): TraeExecResult => ({
      error: `Scratchpad failed: ${message}\n\nDetails:\n${JSON.stringify({ error: message, status: "failed" }, null, 2)}`,
    });
    if (typeof v !== "string") return fail("Invalid scratchpad: must be a string");
    if (!pyStrip(v)) return fail("Invalid scratchpad: must be a non-empty string");
    this.latest = v;
    this.history.push(v);
    const response = { history_length: this.history.length, latest_length: Array.from(this.latest).length };
    return { output: `Scratchpad updated.\n\nStatus:\n${JSON.stringify(response, null, 2)}` };
  }

  get historyLength(): number {
    return this.history.length;
  }
}

/** Tool.get_input_schema: the one parameter is required. */
export const SCRATCHPAD_PARAMETERS = Type.Unsafe({
  type: "object",
  properties: { scratchpad: { type: "string", description: "Intermediate notes / scratchpad text." } },
  required: ["scratchpad"],
  additionalProperties: false,
});

export function createScratchpadTool(getPad: () => Scratchpad, getConfig: () => RunConfig) {
  return {
    name: "scratchpad",
    label: "scratchpad",
    description: SCRATCHPAD_DESCRIPTION,
    parameters: SCRATCHPAD_PARAMETERS,
    async execute(_id: string, params: unknown) {
      const pad = getPad();
      const before = pad.historyLength;
      const result = pad.execute(params);
      const text = traeResultText(result);
      if (pad.historyLength > before) {
        // Writing the analysis file must never change what the model sees.
        try {
          const cfg = getConfig();
          mkdirSync(cfg.artifactsDir, { recursive: true });
          const line = { time: new Date().toISOString(), history_length: pad.historyLength, scratchpad: (params as any).scratchpad };
          appendFileSync(join(cfg.artifactsDir, "scratchpad.jsonl"), JSON.stringify(line) + "\n");
        } catch { /* analysis only */ }
      }
      return { content: [{ type: "text" as const, text }], details: {} };
    },
  };
}

export default function (pi: ExtensionAPI) {
  const pad = new Scratchpad();
  pi.registerTool(createScratchpadTool(() => pad, () => loadRunConfig()) as any);
}
