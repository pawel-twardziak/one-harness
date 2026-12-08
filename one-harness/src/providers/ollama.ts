// Pi extension: registers the Ollama providers from models/models.json with pi.registerProvider.
// ollama-local is always registered; ollama-cloud only when OLLAMA_API_KEY is set (and it lists models).
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const MODELS_FILE = join(dirname(fileURLToPath(import.meta.url)), "../../models/models.json");

type ProviderEntry = Parameters<ExtensionAPI["registerProvider"]>[1];
interface ModelsFile { providers: Record<string, ProviderEntry & { models?: unknown[] }> }

/** Names of the providers to register, given the environment. */
export function selectProviders(file: ModelsFile, env: Record<string, string | undefined>): string[] {
  return Object.entries(file.providers)
    .filter(([name, p]) => (p.models?.length ?? 0) > 0 && (name !== "ollama-cloud" || !!env.OLLAMA_API_KEY))
    .map(([name]) => name);
}

export default function (pi: ExtensionAPI) {
  const file = JSON.parse(readFileSync(MODELS_FILE, "utf8")) as ModelsFile;
  for (const name of selectProviders(file, process.env)) pi.registerProvider(name, file.providers[name]);
}
