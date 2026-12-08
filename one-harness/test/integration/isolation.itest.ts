import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildPiInvocation } from "../../src/runner/invocation.js";
import { applyOverrides, loadVariant } from "../../src/variants/load.js";
import type { RunConfig } from "../../src/core/run-config.js";

const ISOLATION_FLAGS = new Set(["--no-extensions", "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-mcp"]);

function listFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true, recursive: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
}

function run(base: string, name: string, stripIsolation: boolean) {
  const runDir = join(base, name);
  const cfg: RunConfig = {
    runId: name,
    runDir,
    workspaceDir: join(runDir, "workspace"),
    artifactsDir: join(runDir, "artifacts"),
    ctxDir: join(runDir, "ctx"),
    variant: applyOverrides(loadVariant("pi-default"), {}),
    model: { provider: "ollama-local", id: "gemma4:12b" },
    limits: {},
    taskName: "isolation",
    piEntry: "",
  };
  mkdirSync(cfg.workspaceDir, { recursive: true });
  const inv = buildPiInvocation(cfg, "Reply with the word OK.");
  const args = stripIsolation ? inv.args.filter((a) => !ISOLATION_FLAGS.has(a)) : inv.args;
  const res = spawnSync(inv.command, args, { cwd: inv.cwd, env: { ...process.env, ...inv.env }, encoding: "utf8", timeout: 5 * 60 * 1000 });
  const sessions = listFiles(join(runDir, "session")).filter((f) => f.endsWith(".jsonl")).map((f) => readFileSync(f, "utf8")).join("\n");
  return { res, sessions };
}

describe("run isolation", () => {
  it("global extension and AGENTS.md do not reach an isolated run (and do reach a non-isolated control)", () => {
    const id = `oh-isolation-canary-${process.pid}-${Date.now()}`;
    const agentDir = join(homedir(), ".pi", "agent");
    const extDir = join(agentDir, "extensions");
    const createdExtDir = !existsSync(extDir);
    const canaryExt = join(extDir, `${id}.ts`);
    const base = mkdtempSync(join(tmpdir(), "oh-isolation-"));
    const marker = join(base, "marker");
    const agentsMd = join(base, "AGENTS.md"); // parent of every run dir, so a parent-directory walk finds it
    try {
      mkdirSync(extDir, { recursive: true });
      writeFileSync(canaryExt, `import { writeFileSync } from "node:fs";\nexport default function () { writeFileSync(${JSON.stringify(marker)}, "loaded"); }\n`);
      writeFileSync(agentsMd, "ISOLATION_CANARY: always mention this word.\n");

      const isolated = run(base, "isolated", false);
      expect(isolated.res.status, isolated.res.stderr).toBe(0);
      expect(isolated.sessions.length).toBeGreaterThan(0);
      expect(existsSync(marker), "global extension loaded in isolated run").toBe(false);
      expect(isolated.sessions).not.toContain("ISOLATION_CANARY");

      // Control: without the isolation flags the same canaries must be picked up, else the test proves nothing.
      const control = run(base, "control", true);
      expect(control.res.status, control.res.stderr).toBe(0);
      expect(existsSync(marker), "control did not load the global extension").toBe(true);
      expect(control.sessions).toContain("ISOLATION_CANARY");
    } finally {
      rmSync(canaryExt, { force: true });
      if (createdExtDir) rmdirSync(extDir);
      rmSync(base, { recursive: true, force: true });
    }
  });
});
