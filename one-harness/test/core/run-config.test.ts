import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadRunConfig } from "../../src/core/run-config.js";

afterEach(() => { delete process.env.ONE_HARNESS_RUN_CONFIG; });

describe("loadRunConfig", () => {
  it("returns defaults without env", () => {
    delete process.env.ONE_HARNESS_RUN_CONFIG;
    const c = loadRunConfig();
    expect(c.workspaceDir).toBe(process.cwd());
    expect(c.artifactsDir).toBe(join(process.cwd(), ".one-harness"));
    expect(c.ctxDir).toBe(c.artifactsDir);
    expect(c.limits).toEqual({ maxTurns: 150, maxMinutes: 30 }); // the defaults, as the limits extension applied them before
    expect(c.variant).toEqual({ name: "adhoc", source: "", deviations: [], tools: [], prompt: "pi-default", context: { mode: "pi" }, settings: {}, limits: {} });
  });
  it("reads the file from env", () => {
    const f = join(mkdtempSync(join(tmpdir(), "oh-")), "rc.json");
    const cfg = { runId: "r1", runDir: "/r", workspaceDir: "/w", artifactsDir: "/a", ctxDir: "/c", model: { provider: "p", id: "m" }, limits: { maxTurns: 3 }, taskName: "t", piEntry: "/pi" };
    writeFileSync(f, JSON.stringify(cfg));
    process.env.ONE_HARNESS_RUN_CONFIG = f;
    expect(loadRunConfig()).toMatchObject(cfg);
  });
});
