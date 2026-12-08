// Finding 2: background and orphaned processes must not outlive the run.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { killTagged, PROC_TAG_VAR, spawnShell } from "../../src/core/process.js";
import { loadRunConfig, type RunConfig } from "../../src/core/run-config.js";
import schmidExt, { runSchmidBash } from "../../src/tools/schmid-bash.js";
import freehandExt from "../../src/tools/freehand-bash.js";
import traeExt from "../../src/tools/trae-bash.js";
import pythonExt from "../../src/tools/python.js";
import { countProcs, fakePi, freshTag, uniqueSleep, waitFor } from "../helpers/procs.js";

let base: string;
let cfg: RunConfig;
const savedTag = process.env[PROC_TAG_VAR];
const savedCfg = process.env.ONE_HARNESS_RUN_CONFIG;
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "cleanup a b-"));
  cfg = { ...loadRunConfig(), workspaceDir: base, artifactsDir: join(base, "art") };
});
afterEach(() => {
  if (savedTag === undefined) delete process.env[PROC_TAG_VAR]; else process.env[PROC_TAG_VAR] = savedTag;
  if (savedCfg === undefined) delete process.env.ONE_HARNESS_RUN_CONFIG; else process.env.ONE_HARNESS_RUN_CONFIG = savedCfg;
  rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const gone = (needle: string) => waitFor(async () => (await countProcs(needle)) === 0);

describe("killTagged", () => {
  it("kills the processes carrying the tag (also reparented background ones) and leaves others alone", async () => {
    const tag = freshTag();
    const mine = uniqueSleep(), other = uniqueSleep();
    const a = spawnShell(`nohup sleep ${mine} >/dev/null 2>&1 &`, { cwd: base });
    const b = spawnShell(`sleep ${other} >/dev/null 2>&1 &`, { cwd: base, env: { [PROC_TAG_VAR]: `${tag}-not-mine` } });
    await Promise.all([new Promise((r) => a.on("close", r)), new Promise((r) => b.on("close", r))]);
    expect(await countProcs(`sleep ${mine}`)).toBe(1);
    expect(await countProcs(`sleep ${other}`)).toBe(1);
    await killTagged(tag);
    expect(await gone(`sleep ${mine}`)).toBe(true);
    expect(await countProcs(`sleep ${other}`)).toBe(1);
    await killTagged(`${tag}-not-mine`);
    expect(await gone(`sleep ${other}`)).toBe(true);
  }, 30_000);

  it("also kills processes of a sub-tag (<tag>/sub-1, the find_code_context subagent)", async () => {
    const tag = freshTag();
    const n = uniqueSleep();
    const a = spawnShell(`sleep ${n} >/dev/null 2>&1 &`, { cwd: base, env: { [PROC_TAG_VAR]: `${tag}/sub-1` } });
    await new Promise((r) => a.on("close", r));
    expect(await countProcs(`sleep ${n}`)).toBe(1);
    await killTagged(tag);
    expect(await gone(`sleep ${n}`)).toBe(true);
  }, 30_000);
});

/** Loads a tool extension against a fake pi with the test's run config. */
function load(ext: (pi: never) => void) {
  const f = join(base, "run-config.json");
  rmSync(f, { force: true });
  writeFileSync(f, JSON.stringify(cfg));
  process.env.ONE_HARNESS_RUN_CONFIG = f;
  const p = fakePi();
  ext(p.pi);
  return p;
}

describe("a backgrounded sleep does not survive session_shutdown of the tool extension", () => {
  it("schmid-bash", async () => {
    freshTag();
    const n = uniqueSleep();
    const p = load(schmidExt as never);
    await p.tools[0].execute("1", { command: `sleep ${n} &`, description: "start sleep" });
    expect(await countProcs(`sleep ${n}`)).toBe(1);
    await p.fire("session_shutdown");
    expect(await gone(`sleep ${n}`)).toBe(true);
  }, 30_000);

  it("schmid-bash: a command moved to the background by async_after_ms", async () => {
    freshTag();
    const n = uniqueSleep();
    const p = load(schmidExt as never);
    await p.tools[0].execute("1", { command: `sleep ${n}`, description: "long sleep", async_after_ms: 300 });
    expect(await countProcs(`sleep ${n}`)).toBe(1);
    await p.fire("session_shutdown");
    expect(await gone(`sleep ${n}`)).toBe(true);
  }, 30_000);

  it("freehand-bash (nohup ... &, as its description suggests)", async () => {
    freshTag();
    const n = uniqueSleep();
    const p = load(freehandExt as never);
    await p.tools[0].execute("1", { command: `nohup sleep ${n} > log.txt 2>&1 &`, description: "Start a sleep" });
    expect(await countProcs(`sleep ${n}`)).toBe(1);
    await p.fire("session_shutdown");
    expect(await gone(`sleep ${n}`)).toBe(true);
  }, 30_000);

  it("trae-bash (cmd & inside the session's subshell)", async () => {
    freshTag();
    const n = uniqueSleep();
    const p = load(traeExt as never);
    await p.tools[0].execute("1", { command: `sleep ${n} > /dev/null 2>&1 &`, restart: null });
    expect(await countProcs(`sleep ${n}`)).toBe(1);
    await p.fire("session_shutdown");
    expect(await gone(`sleep ${n}`)).toBe(true);
  }, 30_000);

  it("trae-bash: a sleep left by a restarted session", async () => {
    freshTag();
    const n = uniqueSleep();
    const p = load(traeExt as never);
    await p.tools[0].execute("1", { command: `sleep ${n} > /dev/null 2>&1 &`, restart: null });
    await p.tools[0].execute("2", { restart: true });
    expect(await countProcs(`sleep ${n}`)).toBe(1);
    await p.fire("session_shutdown");
    expect(await gone(`sleep ${n}`)).toBe(true);
  }, 30_000);

  it("python (an msys program started by the model's Python and left running)", async () => {
    freshTag();
    const n = uniqueSleep();
    const p = load(pythonExt as never);
    const code = `import subprocess\nsubprocess.Popen(["C:/Program Files/Git/usr/bin/sleep.exe", "${n}"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)\nprint("started")`;
    await p.tools[0].execute("1", { code });
    expect(await waitFor(async () => (await countProcs(`sleep ${n}`)) === 1)).toBe(true);
    await p.fire("session_shutdown");
    expect(await gone(`sleep ${n}`)).toBe(true);
  }, 30_000);
});

describe("schmid-bash: kill <pid> stops the command, as the description promises", () => {
  it("kill on the reported pid of a backgrounded command also stops its child", async () => {
    freshTag();
    const n = uniqueSleep();
    const r = await runSchmidBash({ command: `sleep ${n}`, description: "long sleep", async_after_ms: 500 }, cfg);
    expect(r.backgrounded).toBeDefined();
    expect(await countProcs(`sleep ${n}`)).toBe(1);
    const k = spawnShell(`kill ${r.backgrounded!.pid}`, { cwd: base });
    await new Promise((res) => k.on("close", res));
    expect(await gone(`sleep ${n}`)).toBe(true);
  }, 30_000);

  it("the exit code and output of an ordinary command are unchanged", async () => {
    freshTag();
    const r = await runSchmidBash({ command: "echo out; echo err >&2; exit 3", description: "x" }, cfg);
    expect(r.text).toBe("out\nerr\n[exit code: 3]");
    const s = await runSchmidBash({ command: "echo $$ > pid.txt; cat pid.txt", description: "x" }, cfg);
    expect(s.text.trim()).toMatch(/^\d+$/);
  }, 30_000);
});
