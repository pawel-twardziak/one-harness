// Smoke task on all 11 variants with the local Ollama model (scenarios/smoke-all.yaml). The check result of each
// variant is printed, not asserted: a weak model may fail the task without a harness bug.
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { runMatrix } from "../../src/runner/matrix.js";

// Runs go to the default runs/ directory (git-ignored) so that events.jsonl can be inspected afterwards.
describe("smoke-all scenario", () => {
  it("runs 11 variants with tokens and no pi_error", async () => {
    const records = await runMatrix(resolve("scenarios/smoke-all.yaml"));
    for (const r of records) {
      const check = r.check.passed === null ? "n/a" : r.check.passed ? "pass" : "fail";
      console.log(`${r.variant.name}: endReason=${r.endReason} check=${check} calls=${r.metrics.modelCalls} tools=${r.metrics.toolCalls} tokens=${r.metrics.totalTokens} ${(r.durationMs / 1000).toFixed(1)}s`);
    }
    expect(records).toHaveLength(11);
    for (const r of records) {
      expect(r.metrics.totalTokens, r.variant.name).toBeGreaterThan(0);
      expect(r.endReason, r.variant.name).not.toBe("pi_error");
    }
  });
});
