import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadScenario, parseModelEntry } from "../../src/runner/matrix.js";

describe("parseModelEntry", () => {
  it("splits a thinking level suffix off", () => {
    expect(parseModelEntry("anthropic/claude-opus-5-5:low")).toEqual({ model: "anthropic/claude-opus-5-5", thinking: "low" });
  });
  it("keeps a colon that is part of the model id", () => {
    expect(parseModelEntry("ollama-local/gemma4:12b")).toEqual({ model: "ollama-local/gemma4:12b" });
    expect(parseModelEntry("ollama-local/hf.co/Remek/basal-1.5-max-GGUF:Q8_0")).toEqual({ model: "ollama-local/hf.co/Remek/basal-1.5-max-GGUF:Q8_0" });
  });
  it("splits only the last colon when the id has one too", () => {
    expect(parseModelEntry("ollama-local/qwen4:latest:off")).toEqual({ model: "ollama-local/qwen4:latest", thinking: "off" });
  });
});

describe("loadScenario", () => {
  const file = (body: string) => { const f = join(mkdtempSync(join(tmpdir(), "oh-scn-")), "s.yaml"); writeFileSync(f, body); return f; };
  const base = "variants: [bash-only]\nmodels: [ollama-local/gemma4:12b]\ntasks: [smoke]\n";
  it("reads isolation and skipUnavailable", () => {
    expect(loadScenario(file(base + "isolation: docker\nskipUnavailable: true\n"))).toMatchObject({ isolation: "docker", skipUnavailable: true });
  });
  it("rejects an unknown isolation", () => {
    expect(() => loadScenario(file(base + "isolation: vm\n"))).toThrow('"isolation" must be host or docker');
  });
});
