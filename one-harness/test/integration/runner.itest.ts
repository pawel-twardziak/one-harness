import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { executeRun } from "../../src/runner/run.js";

const MODEL = "ollama-local/gemma4:12b";
const runsDir = mkdtempSync(join(tmpdir(), "oh-runner-itest-"));

describe("runner with a real local model", () => {
  for (const variant of ["pi-default", "bash-only"]) {
    it(`${variant}: smoke run has a CSV row, tokens and at least one model call`, async () => {
      const r = await executeRun({ variant, model: MODEL, task: "smoke", repeat: 1 }, { runsDir });
      console.log(`${variant}: endReason=${r.endReason} check=${JSON.stringify({ passed: r.check.passed, exitCode: r.check.exitCode })} calls=${r.metrics.modelCalls} tools=${r.metrics.toolCalls} tokens=${r.metrics.totalTokens}`);
      const csv = readFileSync(join(runsDir, "results.csv"), "utf8");
      expect(csv).toContain(r.runId);
      expect(r.metrics.totalTokens).toBeGreaterThan(0);
      expect(r.metrics.modelCalls).toBeGreaterThanOrEqual(1);
      expect(existsSync(join(runsDir, r.runId, "record.json"))).toBe(true);
      // The check result is only recorded: a weak model may not solve the task.
    });
  }

  it("limit hit: maxTurns 1 ends the run with max_turns, limit.json present and Pi stopped", async () => {
    const tasksDir = mkdtempSync(join(tmpdir(), "oh-tasks-"));
    mkdirSync(join(tasksDir, "twostep"));
    writeFileSync(join(tasksDir, "twostep", "task.yaml"), [
      "prompt: |",
      "  Use the bash tool to run `echo first > a.txt`. After you get the result, in a second separate bash call run `echo second > b.txt`. Then reply DONE.",
      "",
    ].join("\n"));
    const r = await executeRun(
      { variant: "bash-only", model: MODEL, task: "twostep", repeat: 1, overrides: { limits: { maxTurns: 1 } } },
      { runsDir, tasksDir },
    );
    const dir = join(runsDir, r.runId);
    expect(r.endReason).toBe("max_turns");
    expect(JSON.parse(readFileSync(join(dir, "artifacts/limit.json"), "utf8"))).toEqual({ reason: "max_turns", value: 1 });
    // executeRun returns only after Pi has closed. Turn 1 ran one tool; the next model call was aborted (it is
    // counted in modelCalls as an aborted assistant message), so no second tool ran.
    expect(r.metrics.toolCalls).toBe(1);
    expect(r.metrics.modelCalls).toBeLessThanOrEqual(2);
    expect(readFileSync(join(dir, "events.jsonl"), "utf8")).toContain('"stopReason":"aborted"');
    expect(existsSync(join(dir, "workspace/b.txt"))).toBe(false);
  });
});
