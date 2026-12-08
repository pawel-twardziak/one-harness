import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { executeRun } from "../../src/runner/run.js";

const MODEL = "ollama-local/gemma4:12b";
const runsDir = mkdtempSync(join(tmpdir(), "oh-nlsearch-itest-"));

/** A task whose workspace is a small Python project (fixture written here). */
function makeTasks(): string {
  const tasksDir = mkdtempSync(join(tmpdir(), "oh-nlsearch-tasks-"));
  const ws = join(tasksDir, "findfn", "workspace");
  mkdirSync(join(ws, "shop"), { recursive: true });
  writeFileSync(join(ws, "shop", "__init__.py"), "");
  writeFileSync(join(ws, "shop", "pricing.py"), [
    "\"\"\"Pricing helpers.\"\"\"", "", "TAX_RATE = 0.23", "", "",
    "def compute_discount(price, percent):", "    \"\"\"Return the price after taking percent off.\"\"\"",
    "    if percent < 0 or percent > 100:", "        raise ValueError(\"percent must be between 0 and 100\")",
    "    return price * (1 - percent / 100)", "", "",
    "def add_tax(price):", "    return price * (1 + TAX_RATE)", "",
  ].join("\n"));
  writeFileSync(join(ws, "shop", "cart.py"), [
    "from shop.pricing import add_tax", "", "", "class Cart:", "    def __init__(self):", "        self.items = []", "",
    "    def total(self):", "        return add_tax(sum(self.items))", "",
  ].join("\n"));
  writeFileSync(join(tasksDir, "findfn", "task.yaml"), [
    "prompt: |",
    "  Use the find_code_context tool to find where the function that applies a percentage discount to a price is defined, and report the file and the function name.",
    "workspace: workspace",
    "limits:", "  maxTurns: 12", "  maxMinutes: 15", "",
  ].join("\n"));
  return tasksDir;
}

describe("ms-nlsearch with a real local model", () => {
  it("the main agent calls find_code_context and the subagent's usage is booked separately", async () => {
    const r = await executeRun({ variant: "ms-nlsearch", model: MODEL, task: "findfn", repeat: 1 }, { runsDir, tasksDir: makeTasks() });
    const dir = join(runsDir, r.runId);
    console.log(`endReason=${r.endReason} calls=${r.metrics.modelCalls} tools=${JSON.stringify(r.metrics.toolCallsByName)} totalTokens=${r.metrics.totalTokens} subagent=${JSON.stringify(r.metrics.subagent)}`);
    const sub = join(dir, "artifacts", "subagent-1");
    if (existsSync(join(sub, "spans.json"))) console.log("spans.json:", readFileSync(join(sub, "spans.json"), "utf8"));
    expect(r.metrics.toolCallsByName.find_code_context ?? 0).toBeGreaterThanOrEqual(1);
    expect(existsSync(join(dir, "artifacts", "subagent-usage.jsonl"))).toBe(true);
    expect(r.metrics.subagent.tokens).toBeGreaterThan(0);
    // The subagent's tokens are part of the run total.
    expect(r.metrics.totalTokens).toBeGreaterThan(r.metrics.subagent.tokens);
  });
});
