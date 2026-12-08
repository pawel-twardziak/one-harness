import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { prepareAgentDir } from "../../src/runner/container-auth.js";

function hostAgentDir(): string {
  const d = mkdtempSync(join(tmpdir(), "oh-agent-"));
  writeFileSync(join(d, "auth.json"), JSON.stringify({
    anthropic: { type: "oauth", access: "A1", refresh: "R1", expires: 1 },
    xai: { type: "oauth", access: "X1", refresh: "XR", expires: 1 },
    openai: { type: "api_key", key: "K1" },
  }));
  writeFileSync(join(d, "settings.json"), '{"defaultModel":"qwen4","packages":["npm:@ollama/pi-web-search"]}');
  writeFileSync(join(d, "models.json"), '{"providers":{}}');
  writeFileSync(join(d, "models-store.json"), "{}");
  mkdirSync(join(d, "bin"));
  writeFileSync(join(d, "bin", "pi.cmd"), "x");
  mkdirSync(join(d, "extensions"));
  return d;
}

describe("prepareAgentDir", () => {
  it("OAuth: refreshes on the host for the run's length, then writes only that provider's login without its refresh token", () => {
    const host = hostAgentDir();
    const out = mkdtempSync(join(tmpdir(), "oh-out-"));
    const asked: [string, number][] = [];
    prepareAgentDir("anthropic", out, {
      hostAgentDir: host,
      minValidityMinutes: 40,
      // Pi's refresh rewrites auth.json on the host; the copy must be taken after it.
      printBearer: (p, m) => {
        asked.push([p, m]);
        writeFileSync(join(host, "auth.json"), JSON.stringify({ anthropic: { type: "oauth", access: "A2", refresh: "R2", expires: 2 } }));
      },
    });
    expect(asked).toEqual([["anthropic", 40]]);
    expect(JSON.parse(readFileSync(join(out, "auth.json"), "utf8"))).toEqual({ anthropic: { type: "oauth", access: "A2", refresh: "", expires: 2 } });
  });

  it("copies settings.json (without packages), models.json and models-store.json, and nothing Pi on the host runs or loads", () => {
    const out = mkdtempSync(join(tmpdir(), "oh-out-"));
    prepareAgentDir("ollama-local", out, { hostAgentDir: hostAgentDir(), minValidityMinutes: 40, printBearer: () => { throw new Error("not OAuth"); } });
    // Runs load no extensions, so a package would only be installed by npm at every start.
    expect(JSON.parse(readFileSync(join(out, "settings.json"), "utf8"))).toEqual({ defaultModel: "qwen4" });
    expect(existsSync(join(out, "models.json"))).toBe(true);
    expect(existsSync(join(out, "models-store.json"))).toBe(true);
    expect(existsSync(join(out, "bin"))).toBe(false);
    expect(existsSync(join(out, "extensions"))).toBe(false);
    expect(JSON.parse(readFileSync(join(out, "auth.json"), "utf8"))).toEqual({});
  });

  it("an API key login is copied as it is, without a refresh", () => {
    const out = mkdtempSync(join(tmpdir(), "oh-out-"));
    prepareAgentDir("openai", out, { hostAgentDir: hostAgentDir(), minValidityMinutes: 40, printBearer: () => { throw new Error("not OAuth"); } });
    expect(JSON.parse(readFileSync(join(out, "auth.json"), "utf8"))).toEqual({ openai: { type: "api_key", key: "K1" } });
  });

  it("a failed host refresh stops the run with the reason", () => {
    const out = mkdtempSync(join(tmpdir(), "oh-out-"));
    expect(() => prepareAgentDir("xai", out, { hostAgentDir: hostAgentDir(), minValidityMinutes: 40, printBearer: () => { throw new Error("refresh failed"); } }))
      .toThrow("refresh failed");
  });

  it("a host without auth.json or settings gives an empty login file", () => {
    const out = mkdtempSync(join(tmpdir(), "oh-out-"));
    prepareAgentDir("anthropic", out, { hostAgentDir: mkdtempSync(join(tmpdir(), "oh-empty-")), minValidityMinutes: 40, printBearer: () => { throw new Error("no"); } });
    expect(JSON.parse(readFileSync(join(out, "auth.json"), "utf8"))).toEqual({});
  });
});
