// Provider API-key variables (the names in .env.example) and keeping them away from the model's processes.

/** The API-key variable of each provider that can use one. */
export const PROVIDER_KEY_VARS: Record<string, string> = {
  anthropic: "ANTHROPIC_API_KEY", openai: "OPENAI_API_KEY", google: "GEMINI_API_KEY", xai: "XAI_API_KEY", "ollama-cloud": "OLLAMA_API_KEY",
};

const ALL = new Set(Object.values(PROVIDER_KEY_VARS));

/** True for a provider key variable name (case-insensitive, as Windows environment names are). */
export function isProviderKeyVar(name: string): boolean {
  return ALL.has(name.toUpperCase());
}

/** A copy of `env` without the provider key variables, except `keep` (the key the current provider needs). */
export function withoutProviderKeys<T extends Record<string, string | undefined>>(env: T, keep?: string): T {
  const out = { ...env };
  for (const k of Object.keys(out)) if (isProviderKeyVar(k) && k.toUpperCase() !== keep) delete out[k];
  return out;
}
