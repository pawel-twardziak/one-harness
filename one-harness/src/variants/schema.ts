export interface Limits { maxTurns?: number; maxCostUsd?: number; maxMinutes?: number }
export interface ContextSpec { mode: "pi" | "self-managed"; compaction?: boolean }
export interface ResolvedVariant { name: string; source: string; deviations: string[]; tools: string[]; prompt: string; context: ContextSpec; settings: { thinking?: string }; limits: Limits; userTemplate?: string }

/** Pi's built-in tools; a variant may list these by name in `tools`. */
export const BUILTIN_TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls"] as const;

export type ModuleName =
  | "schmid-bash"
  | "view-media"
  | "freehand-bash"
  | "trae-bash"
  | "atomic"
  | "find-code-context"
  | "record-context"
  | "hypotheses-tracking"
  | "scratchpad"
  | "python";

/** Tool modules in src/tools/: the file and the tool names it registers with pi.registerTool(). */
export const MODULES: Record<ModuleName, { file: string; registers: string[] }> = {
  "schmid-bash": { file: "src/tools/schmid-bash.ts", registers: ["bash"] },
  "view-media": { file: "src/tools/view-media.ts", registers: ["view_media"] },
  "freehand-bash": { file: "src/tools/freehand-bash.ts", registers: ["bash"] },
  "trae-bash": { file: "src/tools/trae-bash.ts", registers: ["bash"] },
  atomic: {
    file: "src/tools/atomic.ts",
    registers: ["view_tool", "search_tool", "str_replace_based_edit_tool", "string_insert_tool", "file_create_tool"],
  },
  "find-code-context": { file: "src/tools/find-code-context.ts", registers: ["find_code_context"] },
  // The subagent's span-recording tools (names from the original context_subagent_tools.py).
  "record-context": {
    file: "src/tools/record-context.ts",
    registers: ["record_relevant_context", "remove_relevant_context", "update_relevant_context"],
  },
  "hypotheses-tracking": { file: "src/tools/hypotheses-tracking.ts", registers: ["hypotheses_tracking"] },
  scratchpad: { file: "src/tools/scratchpad.ts", registers: ["scratchpad"] },
  python: { file: "src/tools/python.ts", registers: ["python"] },
};

/** YAML header of a file in prompts/. */
export interface PromptHeader {
  source: string;
  license: string;
  requires_context?: "self-managed";
}
