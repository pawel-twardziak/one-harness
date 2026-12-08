import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { appendResultRow, CSV_COLUMNS } from "../../src/runner/results.js";
import { authType, executeRun, loadTask, safeId, validateRuns, type RunSpec } from "../../src/runner/run.js";
import { runMatrix } from "../../src/runner/matrix.js";
import type { DockerOps } from "../../src/runner/docker.js";
import { countProcs, uniqueSleep } from "../helpers/procs.js";

const FIXTURE = join(import.meta.dirname, "../fixtures/events-bash-x3.jsonl");
const fixtureLines = readFileSync(FIXTURE, "utf8").split("\n").filter(Boolean);

interface FakeOpts { lines?: string[]; exitCode?: number; hang?: boolean; limit?: { reason: string; value: number }; writeSum?: boolean; pidFile?: string; bgSleep?: number; exitAfterMs?: number }

/** A stand-in for spawn(): ignores Pi's command line and runs a Node child that prints recorded JSONL. */
function fakeSpawn(o: FakeOpts): typeof spawn {
  const linesFile = join(mkdtempSync(join(tmpdir(), "oh-fake-")), "lines.jsonl");
  writeFileSync(linesFile, (o.lines ?? []).join("\n") + "\n");
  const { lines: _l, ...rest } = o;
  const script = `
    const fs = require("fs"), path = require("path");
    const o = ${JSON.stringify(rest)};
    // In docker isolation the config path is a container path the fake cannot read.
    const cfg = process.env.ONE_HARNESS_RUN_CONFIG && fs.existsSync(process.env.ONE_HARNESS_RUN_CONFIG) ? JSON.parse(fs.readFileSync(process.env.ONE_HARNESS_RUN_CONFIG, "utf8")) : {};
    if (o.pidFile) fs.writeFileSync(o.pidFile, String(process.pid));
    if (o.writeSum) fs.writeFileSync(path.join(process.cwd(), "sum.txt"), "100\\n");
    if (o.bgSleep) require("child_process").spawnSync("C:/Program Files/Git/usr/bin/bash.exe", ["-c", "sleep " + o.bgSleep + " > /dev/null 2>&1 &"], { stdio: "ignore" });
    if (o.limit) { fs.mkdirSync(cfg.artifactsDir, { recursive: true }); fs.writeFileSync(path.join(cfg.artifactsDir, "limit.json"), JSON.stringify(o.limit)); }
    process.stdout.write(fs.readFileSync(${JSON.stringify(linesFile)}));
    if (o.hang) setInterval(() => {}, 1000); else if (o.exitAfterMs) setTimeout(() => process.exit(o.exitCode || 0), o.exitAfterMs); else process.exit(o.exitCode || 0);
  `;
  return ((_cmd: string, _args: string[], opts: any) =>
    spawn(process.execPath, ["-e", script], { ...opts, stdio: ["pipe", "pipe", "pipe"] })) as unknown as typeof spawn;
}

const tmp = () => mkdtempSync(join(tmpdir(), "oh-run-"));
const spec = (over: Partial<RunSpec> = {}): RunSpec => ({ variant: "bash-only", model: "ollama-local/gemma4:12b", task: "smoke", repeat: 1, ...over });

/** Minimal RFC 4180 parser for the CSV checks. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], cell = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') q = false; else cell += c;
    } else if (c === '"') q = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n") { row.push(cell); rows.push(row); row = []; cell = ""; }
    else if (c !== "\r") cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

describe("executeRun", () => {
  it("completed run: record.json and a CSV row exist, check follows the exit code", async () => {
    const runsDir = tmp();
    const r = await executeRun(spec(), { runsDir, spawn: fakeSpawn({ lines: fixtureLines, writeSum: true }) });
    expect(r.endReason).toBe("completed");
    expect(r.check.passed).toBe(true);
    expect(r.check.exitCode).toBe(0);
    expect(r.metrics.modelCalls).toBe(4);
    expect(r.piVersion).toBe("1.8.0");
    expect(r.runId).toMatch(/^\d{8}-\d{6}-bash-only-ollama-local_gemma4_12b-smoke-1$/);
    const rec = JSON.parse(readFileSync(join(runsDir, r.runId, "record.json"), "utf8"));
    expect(rec.runId).toBe(r.runId);
    const rows = parseCsv(readFileSync(join(runsDir, "results.csv"), "utf8"));
    expect(rows).toHaveLength(2);
    expect(rows[1][rows[0].indexOf("runId")]).toBe(r.runId);
    expect(existsSync(join(runsDir, r.runId, "events.jsonl"))).toBe(true);
  });

  it("failing check gives passed=false with the exit code", async () => {
    const r = await executeRun(spec(), { runsDir: tmp(), spawn: fakeSpawn({ lines: fixtureLines }) });
    expect(r.endReason).toBe("completed");
    expect(r.check.passed).toBe(false);
    expect(r.check.exitCode).not.toBe(0);
  });

  it("Pi exits 1 halfway: pi_error, metrics from the received part, check still runs (Review Focus 4)", async () => {
    const runsDir = tmp();
    const r = await executeRun(spec(), { runsDir, spawn: fakeSpawn({ lines: fixtureLines.slice(0, 60), exitCode: 1, writeSum: true }) });
    expect(r.endReason).toBe("pi_error");
    expect(r.metrics.modelCalls).toBeGreaterThanOrEqual(1);
    expect(r.metrics.modelCalls).toBeLessThan(4);
    expect(r.check.passed).toBe(true);
    expect(existsSync(join(runsDir, r.runId, "record.json"))).toBe(true);
    expect(parseCsv(readFileSync(join(runsDir, "results.csv"), "utf8"))).toHaveLength(2);
  });

  it("Pi exits 0 but its last request failed (stopReason error): pi_error", async () => {
    const err = JSON.stringify({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "400 bad request", usage: { input: 0, output: 0 } } });
    const r = await executeRun(spec(), { runsDir: tmp(), spawn: fakeSpawn({ lines: [...fixtureLines, err], writeSum: true }) });
    expect(r.endReason).toBe("pi_error");
    expect(r.check.passed).toBe(true);
  });

  it("a failed request followed by more calls (self-managed revert) that end normally is completed", async () => {
    const err = JSON.stringify({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "400 bad request", usage: { input: 0, output: 0 } } });
    const r = await executeRun(spec(), { runsDir: tmp(), spawn: fakeSpawn({ lines: [err, ...fixtureLines], writeSum: true }) });
    expect(r.endReason).toBe("completed");
  });

  it("limit.json with max_turns gives endReason max_turns and the check still runs", async () => {
    const r = await executeRun(spec(), { runsDir: tmp(), spawn: fakeSpawn({ lines: fixtureLines.slice(0, 60), limit: { reason: "max_turns", value: 1 } }) });
    expect(r.endReason).toBe("max_turns");
    expect(r.check.passed).toBe(false);
    expect(r.check.exitCode).not.toBeNull();
  });

  it("the run workspace is a copy; task source files stay unchanged", async () => {
    const src = join(import.meta.dirname, "../../tasks/smoke/workspace");
    const before = readFileSync(join(src, "input.txt"), "utf8");
    const runsDir = tmp();
    const r = await executeRun(spec(), { runsDir, spawn: fakeSpawn({ lines: fixtureLines, writeSum: true }) });
    expect(existsSync(join(runsDir, r.runId, "workspace/input.txt"))).toBe(true);
    expect(existsSync(join(runsDir, r.runId, "workspace/image.png"))).toBe(true);
    expect(existsSync(join(runsDir, r.runId, "workspace/sum.txt"))).toBe(true);
    expect(existsSync(join(src, "sum.txt"))).toBe(false);
    expect(readFileSync(join(src, "input.txt"), "utf8")).toBe(before);
  });

  it("overrides reach the recorded variant and limits", async () => {
    const r = await executeRun(spec({ overrides: { thinking: "low", limits: { maxTurns: 1 } } }), { runsDir: tmp(), spawn: fakeSpawn({ lines: [] }) });
    expect(r.variant.settings.thinking).toBe("low");
    expect(r.variant.limits.maxTurns).toBe(1);
  });

  describe("effective limits: defaults < variant < task < overrides", () => {
    const tasksDir = () => {
      const d = tmp();
      mkdirSync(join(d, "bare"), { recursive: true });
      writeFileSync(join(d, "bare", "task.yaml"), "prompt: do it\n");
      mkdirSync(join(d, "capped"), { recursive: true });
      writeFileSync(join(d, "capped", "task.yaml"), "prompt: do it\nlimits: {maxTurns: 30}\n");
      return d;
    };
    const cfgLimits = (runsDir: string, runId: string) =>
      JSON.parse(readFileSync(join(runsDir, runId, "run-config.json"), "utf8")).limits;

    it("an ms-* variant on a task without limits gets the variant's maxTurns 200 and the default time limit", async () => {
      const runsDir = tmp();
      const r = await executeRun(spec({ variant: "ms-bashonly", task: "bare" }), { runsDir, tasksDir: tasksDir(), spawn: fakeSpawn({ lines: [] }) });
      expect(r.limits).toEqual({ maxTurns: 200, maxMinutes: 30 });
      expect(cfgLimits(runsDir, r.runId)).toEqual({ maxTurns: 200, maxMinutes: 30 });
      expect(JSON.parse(readFileSync(join(runsDir, r.runId, "record.json"), "utf8")).limits).toEqual({ maxTurns: 200, maxMinutes: 30 });
    });
    it("task limits beat the variant's, overrides beat the task's", async () => {
      const d = tasksDir();
      const a = await executeRun(spec({ variant: "ms-bashonly", task: "capped" }), { runsDir: tmp(), tasksDir: d, spawn: fakeSpawn({ lines: [] }) });
      expect(a.limits).toEqual({ maxTurns: 30, maxMinutes: 30 });
      const b = await executeRun(spec({ variant: "ms-bashonly", task: "capped", overrides: { limits: { maxTurns: 7, maxCostUsd: 1 } } }),
        { runsDir: tmp(), tasksDir: d, spawn: fakeSpawn({ lines: [] }) });
      expect(b.limits).toEqual({ maxTurns: 7, maxMinutes: 30, maxCostUsd: 1 });
    });
    it("a variant without limits on a task without limits gets the defaults", async () => {
      const r = await executeRun(spec({ variant: "bash-only", task: "bare" }), { runsDir: tmp(), tasksDir: tasksDir(), spawn: fakeSpawn({ lines: [] }) });
      expect(r.limits).toEqual({ maxTurns: 150, maxMinutes: 30 });
    });
  });

  it("backstop: a Pi that ignores the time limit is killed at maxMinutes + grace and recorded as max_minutes (Finding 15)", async () => {
    const runsDir = tmp();
    const pidFile = join(runsDir, "pid.txt");
    const t0 = Date.now();
    const r = await executeRun(spec({ overrides: { limits: { maxMinutes: 0.01 } } }), {
      runsDir, backstopGraceMs: 300, spawn: fakeSpawn({ lines: fixtureLines.slice(0, 40), hang: true, pidFile }),
    });
    expect(r.endReason).toBe("max_minutes");
    expect(Date.now() - t0).toBeLessThan(20000);
    const pid = Number(readFileSync(pidFile, "utf8"));
    expect(() => process.kill(pid, 0)).toThrow(); // the fake Pi is gone
    expect(readFileSync(join(runsDir, r.runId, "stderr.log"), "utf8")).toContain("[runner] Pi did not stop");
    expect(r.check.exitCode).not.toBeNull(); // the check still runs
  }, 30000);

  it("backstop: a maxMinutes beyond the timer range (about 35 790 min) does not kill Pi at once", async () => {
    const r = await executeRun(spec({ overrides: { limits: { maxMinutes: 40_000 } } }), {
      runsDir: tmp(), backstopGraceMs: 0, spawn: fakeSpawn({ lines: fixtureLines, writeSum: true, exitAfterMs: 1500 }),
    });
    expect(r.endReason).toBe("completed");
  }, 30000);

  it("abort mid-run: the process is killed, endReason aborted, matrix stops, CSV stays valid (Review Focus 5)", async () => {
    const runsDir = tmp();
    const pidFile = join(runsDir, "pid.txt");
    const scenario = join(runsDir, "s.yaml");
    writeFileSync(scenario, "variants: [bash-only, pi-default]\nmodels: [ollama-local/gemma4:12b]\ntasks: [smoke]\nrepeats: 2\n");
    const ac = new AbortController();
    const poll = setInterval(() => { if (existsSync(pidFile)) { clearInterval(poll); setTimeout(() => ac.abort(), 300); } }, 50);
    const records = await runMatrix(scenario, { signal: ac.signal, runsDir, listModels: () => undefined, spawn: fakeSpawn({ lines: fixtureLines.slice(0, 40), hang: true, pidFile }) });
    clearInterval(poll);
    expect(records).toHaveLength(1);
    expect(records[0].endReason).toBe("aborted");
    expect(records[0].metrics.modelCalls).toBeGreaterThanOrEqual(0);
    const pid = Number(readFileSync(pidFile, "utf8"));
    expect(() => process.kill(pid, 0)).toThrow(); // child is gone
    const rows = parseCsv(readFileSync(join(runsDir, "results.csv"), "utf8"));
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(row).toHaveLength(CSV_COLUMNS.length);
  }, 30000);
});

describe("runMatrix", () => {
  it("runs variants x models x tasks x repeats in order", async () => {
    const runsDir = tmp();
    const scenario = join(runsDir, "s.yaml");
    writeFileSync(scenario, "variants: [bash-only, pi-default]\nmodels: [ollama-local/gemma4:12b, ollama-local/gemma4:26b]\ntasks: [smoke]\nrepeats: 2\n");
    const records = await runMatrix(scenario, { runsDir, listModels: () => undefined, spawn: fakeSpawn({ lines: [] }) });
    expect(records.map((r) => `${r.spec.variant}|${r.spec.model}|${r.runId.slice(-1)}`)).toEqual([
      "bash-only|ollama-local/gemma4:12b|1", "bash-only|ollama-local/gemma4:12b|2",
      "bash-only|ollama-local/gemma4:26b|1", "bash-only|ollama-local/gemma4:26b|2",
      "pi-default|ollama-local/gemma4:12b|1", "pi-default|ollama-local/gemma4:12b|2",
      "pi-default|ollama-local/gemma4:26b|1", "pi-default|ollama-local/gemma4:26b|2",
    ]);
  }, 60000);

  it("a model's thinking suffix wins over the scenario's thinking override", async () => {
    const runsDir = tmp();
    const scenario = join(runsDir, "s.yaml");
    writeFileSync(scenario, "variants: [bash-only]\nmodels: [ollama-local/gemma4:12b:high]\ntasks: [smoke]\noverrides: {thinking: low}\n");
    const records = await runMatrix(scenario, { runsDir, listModels: () => undefined, spawn: fakeSpawn({ lines: [] }) });
    expect(records[0].spec.model).toBe("ollama-local/gemma4:12b");
    expect(records[0].spec.overrides?.thinking).toBe("high");
    expect(records[0].variant.settings.thinking).toBe("high");
  }, 30000);

  it("skipUnavailable: models Pi does not list are skipped and named on stderr", async () => {
    const runsDir = tmp();
    const scenario = join(runsDir, "s.yaml");
    writeFileSync(scenario, "variants: [bash-only]\nmodels: [ollama-local/gemma4:12b, y/b]\ntasks: [smoke]\nskipUnavailable: true\n");
    const errors: string[] = [];
    const orig = console.error;
    console.error = (...a: unknown[]) => { errors.push(a.join(" ")); };
    try {
      const records = await runMatrix(scenario, { runsDir, listModels: () => new Set(["ollama-local/gemma4:12b"]), spawn: fakeSpawn({ lines: [] }) });
      expect(records.map((r) => r.spec.model)).toEqual(["ollama-local/gemma4:12b"]);
    } finally { console.error = orig; }
    expect(errors).toContain("Skipping models not available in Pi: y/b");
  }, 30000);
});

describe("process cleanup at run end (Finding 2)", () => {
  it("a background sleep started by Pi's shell (inheriting the run's tag) does not survive the run", async () => {
    const n = uniqueSleep();
    const r = await executeRun(spec(), { runsDir: tmp(), spawn: fakeSpawn({ lines: fixtureLines, writeSum: true, bgSleep: n }) });
    expect(r.endReason).toBe("completed");
    expect(await countProcs(`sleep ${n}`)).toBe(0);
  }, 30_000);
  it("a background sleep left by the check command does not survive the run", async () => {
    const d = tmp();
    const n = uniqueSleep();
    mkdirSync(join(d, "bg"), { recursive: true });
    writeFileSync(join(d, "bg", "task.yaml"), `prompt: do it\ncheck: sleep ${n} > /dev/null 2>&1 & true\n`);
    const r = await executeRun(spec({ task: "bg" }), { runsDir: tmp(), tasksDir: d, spawn: fakeSpawn({ lines: [] }) });
    expect(r.check.passed).toBe(true);
    expect(await countProcs(`sleep ${n}`)).toBe(0);
  }, 30_000);
});

describe("process tag", () => {
  it("the tag Pi and the check inherit is the run id plus this runner's pid, so two runners with the same run id do not share it", async () => {
    const d = tmp();
    mkdirSync(join(d, "tag"), { recursive: true });
    writeFileSync(join(d, "tag", "task.yaml"), 'prompt: do it\ncheck: printf %s "$ONE_HARNESS_PROC_TAG"\n');
    let seen: NodeJS.ProcessEnv | undefined;
    const capture = ((cmd: string, args: string[], o: any) => { seen = o.env; return fakeSpawn({ lines: [] })(cmd, args, o); }) as unknown as typeof spawn;
    const r = await executeRun(spec({ task: "tag" }), { runsDir: tmp(), tasksDir: d, spawn: capture });
    const tag = `${r.runId}-p${process.pid}`;
    expect(seen?.ONE_HARNESS_PROC_TAG).toBe(tag);
    expect(r.check.output).toBe(tag);
  }, 30_000);
});

describe("provider keys (Finding 11)", () => {
  it("the check command does not see provider keys, and the fake Pi of a local model gets none", async () => {
    const d = tmp();
    mkdirSync(join(d, "keys"), { recursive: true });
    writeFileSync(join(d, "keys", "task.yaml"), 'prompt: do it\ncheck: test -z "$OPENAI_API_KEY$ANTHROPIC_API_KEY"\n');
    process.env.OPENAI_API_KEY = "sk-test-openai";
    process.env.ANTHROPIC_API_KEY = "sk-test-anthropic";
    try {
      let seen: NodeJS.ProcessEnv | undefined;
      const capture = ((cmd: string, args: string[], o: any) => { seen = o.env; return fakeSpawn({ lines: [] })(cmd, args, o); }) as unknown as typeof spawn;
      const r = await executeRun(spec({ task: "keys" }), { runsDir: tmp(), tasksDir: d, spawn: capture });
      expect(r.check.passed).toBe(true);
      expect(seen?.OPENAI_API_KEY).toBeUndefined();
      expect(seen?.ANTHROPIC_API_KEY).toBeUndefined();
    } finally {
      delete process.env.OPENAI_API_KEY;
      delete process.env.ANTHROPIC_API_KEY;
    }
  }, 30_000);
});

describe("upfront validation (Finding 6)", () => {
  const models = () => new Set(["ollama-local/gemma4:12b", "ollama-local/gemma4:26b"]);
  const scenario = (body: string) => { const d = tmp(); const f = join(d, "s.yaml"); writeFileSync(f, body); return { dir: d, file: f }; };
  const neverSpawn = (() => { throw new Error("spawn must not be called"); }) as unknown as typeof spawn;

  it("a typo in any variant, task or model stops the matrix before the first run, naming every problem", async () => {
    const s = scenario("variants: [bash-only, bash-onyl]\nmodels: [ollama-local/gemma4:12b, gemma4:12b, ollama-local/gemma9]\ntasks: [smoke, smok]\n");
    const err = await runMatrix(s.file, { runsDir: s.dir, spawn: neverSpawn, listModels: models }).then(() => null, (e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err!.message).toContain('Unknown variant "bash-onyl"');
    expect(err!.message).toContain('Unknown task "smok"');
    expect(err!.message).toContain('Model "gemma4:12b" must be "provider/id"');
    expect(err!.message).toContain('Model "ollama-local/gemma9" is not available');
    expect(existsSync(join(s.dir, "results.csv"))).toBe(false);
    expect(readdirSync(s.dir)).toEqual(["s.yaml"]);
  });

  it("validates the variant together with the scenario overrides", async () => {
    const s = scenario("variants: [freehand]\nmodels: [ollama-local/gemma4:12b]\ntasks: [smoke]\noverrides: {context: {mode: pi}}\n");
    const err = await runMatrix(s.file, { runsDir: s.dir, spawn: neverSpawn, listModels: models }).then(() => null, (e: Error) => e);
    expect(err!.message).toContain("requires context self-managed");
  });

  it("validateRuns accepts a valid set; an unknown model list (Pi could not list) checks only the form", () => {
    expect(() => validateRuns([spec()], { listModels: models })).not.toThrow();
    expect(() => validateRuns([spec({ model: "anthropic/claude-x" })], { listModels: () => undefined })).not.toThrow();
  });

  it("skipUnavailable returns the unlisted models instead of throwing; without it they are a problem", () => {
    const two = [spec(), spec({ model: "y/b" })];
    expect(validateRuns(two, { listModels: models, skipUnavailable: true })).toEqual(["y/b"]);
    expect(() => validateRuns(two, { listModels: models })).toThrow('Model "y/b" is not available');
  });
});

describe("harness_error (Finding 6)", () => {
  it("a throw after the run directory exists still writes record.json and a CSV row with endReason harness_error", async () => {
    const runsDir = tmp();
    const boom = (() => { throw new Error("boom in spawn"); }) as unknown as typeof spawn;
    const r = await executeRun(spec(), { runsDir, spawn: boom });
    expect(r.endReason).toBe("harness_error");
    expect(r.check).toEqual({ passed: null, exitCode: null, output: "skipped: harness error: boom in spawn" });
    const rec = JSON.parse(readFileSync(join(runsDir, r.runId, "record.json"), "utf8"));
    expect(rec.endReason).toBe("harness_error");
    expect(readFileSync(join(runsDir, r.runId, "stderr.log"), "utf8")).toContain("boom in spawn");
    const rows = parseCsv(readFileSync(join(runsDir, "results.csv"), "utf8"));
    expect(rows).toHaveLength(2);
    expect(rows[1][rows[0].indexOf("endReason")]).toBe("harness_error");
  });
});

describe("shipped scenarios", () => {
  it("smoke-all lists the 11 variants", () => {
    const text = readFileSync(join(import.meta.dirname, "../../scenarios/smoke-all.yaml"), "utf8");
    expect(text).toContain("ollama-local/gemma4:12b");
    expect(text.match(/ms-|one-tool|pi-default|bash-only|freehand/g)!.length).toBeGreaterThanOrEqual(11);
  });
  it("loadTask reads the smoke task and resolves its workspace", () => {
    const t = loadTask("smoke");
    expect(t.prompt).toContain("sum.txt");
    expect(existsSync(join(t.workspace!, "input.txt"))).toBe(true);
    expect(t.check).toBeTruthy();
  });
});

describe("runId safety", () => {
  it("replaces every character that is unsafe in a Windows path", () => {
    const id = safeId("hf.co/Remek/basal-1.5-max-GGUF:Q8_0");
    expect(id).toBe("hf.co_Remek_basal-1.5-max-GGUF_Q8_0");
    expect(safeId('a<b>c:d"e/f\\g|h?i*j')).toBe("a_b_c_d_e_f_g_h_i_j");
  });
});

describe("authType", () => {
  const authFile = (content: object) => { const f = join(tmp(), "auth.json"); writeFileSync(f, JSON.stringify(content)); return f; };
  it("api_key when the provider key variable is set", () => {
    expect(authType("anthropic", { env: { ANTHROPIC_API_KEY: "x" }, authFile: authFile({}), envFile: "" })).toBe("api_key");
  });
  it("oauth when auth.json has an oauth entry for the provider", () => {
    expect(authType("anthropic", { env: {}, authFile: authFile({ anthropic: { type: "oauth", access: "SECRET" } }), envFile: "" })).toBe("oauth");
  });
  it("none for ollama-local and for a provider without any login", () => {
    expect(authType("ollama-local", { env: {}, authFile: authFile({ anthropic: { type: "oauth" } }), envFile: "" })).toBe("none");
    expect(authType("xai", { env: {}, authFile: authFile({}), envFile: "" })).toBe("none");
    expect(authType("xai", { env: {}, authFile: join(tmp(), "missing.json"), envFile: "" })).toBe("none");
  });
});

describe("appendResultRow CSV", () => {
  it("moves a results.csv with a different header (older column set) aside and starts a new file", async () => {
    const dir = tmp();
    const csv = join(dir, "results.csv");
    writeFileSync(csv, "runId,variant\nold,row\n");
    const r = await executeRun(spec(), { runsDir: dir, spawn: fakeSpawn({ lines: [] }) });
    const rows = parseCsv(readFileSync(csv, "utf8"));
    expect(rows[0]).toEqual([...CSV_COLUMNS]);
    expect(rows).toHaveLength(2);
    expect(rows[1][0]).toBe(r.runId);
    const old = readdirSync(dir).filter((f) => /^results-before-.*\.csv$/.test(f));
    expect(old).toHaveLength(1);
    expect(readFileSync(join(dir, old[0]), "utf8")).toBe("runId,variant\nold,row\n");
  });

  it("thinking holds the requested level, thinkingUsed the level Pi used", async () => {
    const dir = tmp();
    await executeRun(spec(), { runsDir: dir, spawn: fakeSpawn({ lines: fixtureLines, writeSum: true }) });
    const rows = parseCsv(readFileSync(join(dir, "results.csv"), "utf8"));
    expect(rows[1][rows[0].indexOf("thinking")]).toBe("");
    expect(rows[1][rows[0].indexOf("thinkingUsed")]).toBe("off");
  });

  it("writes the header once and quotes values with commas, quotes and newlines", async () => {
    const dir = tmp();
    const csv = join(dir, "results.csv");
    const r = await executeRun(spec(), { runsDir: dir, spawn: fakeSpawn({ lines: [] }) });
    r.variant = { ...r.variant, name: 'we,ird "name"\nx' };
    appendResultRow(csv, r);
    const rows = parseCsv(readFileSync(csv, "utf8"));
    expect(rows).toHaveLength(3);
    for (const row of rows) expect(row).toHaveLength(CSV_COLUMNS.length);
    expect(rows[2][rows[0].indexOf("variant")]).toBe('we,ird "name"\nx');
  });
});

describe("docker isolation (fake Docker)", () => {
  type Call = string;
  function fakeOps(over: Partial<Record<keyof DockerOps, () => unknown>> = {}): { ops: DockerOps; calls: Call[]; copies: { host: string; dir: string }[] } {
    const calls: Call[] = [];
    const copies: { host: string; dir: string }[] = [];
    const step = <T>(name: keyof DockerOps, value: T) => () => { calls.push(name); return over[name] ? (over[name]!() as T) : value; };
    const ops: DockerOps = {
      imageId: step("imageId", "sha256:fake"),
      start: async () => step("start", undefined)(),
      copyIn: async (_name, host, dir) => { copies.push({ host, dir }); return step("copyIn", undefined)(); },
      killAll: async () => step("killAll", undefined)(),
      check: async () => step("check", { passed: true, exitCode: 0, output: "ok" })(),
      copyOut: async () => step("copyOut", undefined)(),
      remove: async () => step("remove", undefined)(),
      sweep: async () => step("sweep", [] as string[])(),
    };
    return { ops, calls, copies };
  }
  const dspec = (over: Partial<RunSpec> = {}) => spec({ isolation: "docker", ...over });

  it("completed run: container steps in order, Pi through docker exec, isolation and image recorded", async () => {
    const runsDir = tmp();
    const { ops, calls, copies } = fakeOps();
    let cmd = "", args: string[] = [];
    const capture = ((c: string, a: string[], o: any) => { cmd = c; args = a; return fakeSpawn({ lines: fixtureLines })(c, a, o); }) as unknown as typeof spawn;
    const r = await executeRun(dspec(), { runsDir, spawn: capture, docker: ops });
    expect(calls).toEqual(["imageId", "start", "copyIn", "copyIn", "killAll", "check", "copyOut", "remove"]);
    // The container gets its own Pi agent dir; the host copy holding the login is gone after the run.
    expect(copies.map((c) => c.dir)).toEqual(["/work", "/root/.pi/agent"]);
    expect(existsSync(copies[1].host)).toBe(false);
    expect(cmd).toBe("wsl.exe");
    expect(args).toEqual(expect.arrayContaining(["docker", "exec", `${r.runId}-p${process.pid}`, "node"]));
    expect(r.endReason).toBe("completed");
    expect(r.check).toEqual({ passed: true, exitCode: 0, output: "ok" });
    expect(r.isolation).toBe("docker");
    expect(r.image).toBe("sha256:fake");
    const rows = parseCsv(readFileSync(join(runsDir, "results.csv"), "utf8"));
    expect(rows[1][rows[0].indexOf("isolation")]).toBe("docker");
    expect(rows[1][rows[0].indexOf("image")]).toBe("sha256:fake");
    expect(rows[0].indexOf("isolation")).toBe(rows[0].indexOf("repoCommit") + 1);
  }, 30_000);

  it("abort during Pi: processes killed, no check, workspace copied back, container removed", async () => {
    const runsDir = tmp();
    const { ops, calls } = fakeOps();
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 1500);
    const r = await executeRun(dspec(), { runsDir, signal: ac.signal, spawn: fakeSpawn({ lines: [], hang: true }), docker: ops });
    expect(r.endReason).toBe("aborted");
    expect(calls).toContain("killAll");
    expect(calls).not.toContain("check");
    expect(calls.slice(-2)).toEqual(["copyOut", "remove"]);
  }, 30_000);

  it("copyIn fails: harness_error with a record and a row, and the container is still removed", async () => {
    const runsDir = tmp();
    const { ops, calls } = fakeOps({ copyIn: () => { throw new Error("cp failed"); } });
    const r = await executeRun(dspec(), { runsDir, spawn: fakeSpawn({ lines: [] }), docker: ops });
    expect(r.endReason).toBe("harness_error");
    expect(calls).toContain("remove");
    expect(existsSync(join(runsDir, r.runId, "record.json"))).toBe(true);
    expect(readFileSync(join(runsDir, "results.csv"), "utf8")).toContain(r.runId);
  }, 30_000);

  it("copyOut fails: the end reason stays and stderr.log says so", async () => {
    const runsDir = tmp();
    const { ops, calls } = fakeOps({ copyOut: () => { throw new Error("no /work"); } });
    const r = await executeRun(dspec(), { runsDir, spawn: fakeSpawn({ lines: fixtureLines }), docker: ops });
    expect(r.endReason).toBe("completed");
    expect(calls).toContain("remove");
    expect(readFileSync(join(runsDir, r.runId, "stderr.log"), "utf8")).toContain("copy of /work back to the host failed: no /work");
  }, 30_000);

  it("remove fails: the record stands and stderr.log names the container left behind", async () => {
    const runsDir = tmp();
    const { ops } = fakeOps({ remove: () => { throw new Error("rm stuck"); } });
    const r = await executeRun(dspec(), { runsDir, spawn: fakeSpawn({ lines: fixtureLines }), docker: ops });
    expect(r.endReason).toBe("completed");
    expect(readFileSync(join(runsDir, r.runId, "stderr.log"), "utf8")).toContain(`removing container ${r.runId}-p${process.pid} failed: rm stuck`);
  }, 30_000);

  it("runMatrix with docker runs sweeps containers of dead runners once, before the first run", async () => {
    const runsDir = tmp();
    const scenario = join(runsDir, "s.yaml");
    writeFileSync(scenario, "variants: [bash-only, pi-default]\nmodels: [ollama-local/gemma4:12b]\ntasks: [smoke]\nisolation: docker\n");
    const { ops, calls } = fakeOps();
    await runMatrix(scenario, { runsDir, listModels: () => undefined, spawn: fakeSpawn({ lines: [] }), docker: ops });
    expect(calls.filter((c) => c === "sweep")).toHaveLength(1);
    expect(calls.indexOf("sweep")).toBeLessThan(calls.indexOf("start"));
  }, 30_000);

  it("host run: isolation host, no image, Docker never used", async () => {
    const { ops, calls } = fakeOps();
    const r = await executeRun(spec(), { runsDir: tmp(), spawn: fakeSpawn({ lines: fixtureLines, writeSum: true }), docker: ops });
    expect(r.isolation).toBe("host");
    expect(r.image).toBe("");
    expect(calls).toEqual([]);
  }, 30_000);

  it("validateRuns asks Docker for the image once when a run uses docker isolation", () => {
    let n = 0;
    const imageId = () => { n++; throw new Error("no image"); };
    expect(() => validateRuns([dspec(), dspec({ task: "smoke" })], { listModels: () => undefined, docker: { imageId } })).toThrow("no image");
    expect(n).toBe(1);
    expect(() => validateRuns([spec()], { listModels: () => undefined, docker: { imageId } })).not.toThrow();
  });

  it("runMatrix: the isolation option wins over the scenario's field", async () => {
    const runsDir = tmp();
    const scenario = join(runsDir, "s.yaml");
    writeFileSync(scenario, "variants: [bash-only]\nmodels: [ollama-local/gemma4:12b]\ntasks: [smoke]\nisolation: docker\n");
    const { ops } = fakeOps();
    const viaScenario = await runMatrix(scenario, { runsDir, listModels: () => undefined, spawn: fakeSpawn({ lines: [] }), docker: ops });
    expect(viaScenario[0].isolation).toBe("docker");
    const viaOption = await runMatrix(scenario, { runsDir, listModels: () => undefined, spawn: fakeSpawn({ lines: [] }), docker: ops, isolation: "host" });
    expect(viaOption[0].isolation).toBe("host");
  }, 30_000);
});
