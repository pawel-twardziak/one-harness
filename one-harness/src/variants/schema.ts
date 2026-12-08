export interface Limits { maxTurns?: number; maxCostUsd?: number; maxMinutes?: number }
export interface ContextSpec { mode: "pi" | "self-managed"; compaction?: boolean }
export interface ResolvedVariant { name: string; source: string; deviations: string[]; tools: string[]; prompt: string; context: ContextSpec; settings: { thinking?: string }; limits: Limits; userTemplate?: string }
