// Probe extension for task 1: confirms the Pi hooks one-harness relies on.
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export default function (pi: ExtensionAPI) {
  const dir = process.env.PROBE_DIR!;
  const log = (line: string) => appendFileSync(join(dir, "probe.log"), line + "\n");

  pi.registerProvider("ollama-local", {
    baseUrl: "http://localhost:11434/v1",
    apiKey: "ollama",
    api: "openai-completions",
    models: [
      {
        id: "gemma4:12b",
        name: "gemma4:12b",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 32768,
        maxTokens: 4096,
      },
    ],
  });

  pi.registerTool({
    name: "bash",
    label: "bash",
    description: "Run a shell command.",
    parameters: Type.Object({ command: Type.String({ description: "Command to run" }) }),
    async execute() {
      return { content: [{ type: "text", text: "PROBE_BASH_OK" }], details: {} };
    },
  });

  pi.on("context", (event) => {
    log(`context messages=${event.messages.length}`);
    // Dump what the hook sees on every call (overwritten; last call wins) for pi-api-notes.md.
    writeFileSync(join(dir, "context-last.json"), JSON.stringify(event.messages, null, 2));
    return {
      messages: [
        ...event.messages,
        { role: "user", content: [{ type: "text", text: "[probe] marker" }], timestamp: Date.now() },
      ],
    };
  });
  pi.on("turn_end", () => {
    log("turn_end");
  });
  pi.on("session_before_compact", () => {
    log("session_before_compact");
  });
}
