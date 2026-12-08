import { describe, it, expect, beforeEach } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPiInvocation, containerRunConfig, dockerExecInvocation, piProcessEnv, writeRunConfig, workdirFor } from "../../src/runner/invocation.js";
import { renderUserMessage } from "../../src/variants/prompt.js";
import { applyOverrides, loadVariant } from "../../src/variants/load.js";
import { toShellPath } from "../../src/core/paths.js";
import type { RunConfig } from "../../src/core/run-config.js";

let base: string;
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "oh-inv a b-"));
});

function cfg(variantName: string, overrides: Parameters<typeof applyOverrides>[1] = {}): RunConfig {
  const runDir = join(base, "run");
  return {
    runId: "r1",
    runDir,
    workspaceDir: join(runDir, "workspace"),
    artifactsDir: join(runDir, "artifacts"),
    ctxDir: join(runDir, "ctx"),
    variant: applyOverrides(loadVariant(variantName), overrides),
    model: { provider: "ollama-local", id: "gemma4:12b" },
    limits: {},
    taskName: "t",
    piEntry: "",
  };
}
const norm = (s: string) => s.replace(/\\/g, "/");
const ext = (args: string[]) => args.flatMap((a, i) => (args[i - 1] === "-e" ? [norm(a)] : []));
const opt = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

describe("buildPiInvocation", () => {
  it("pi-default: isolation flags, tools, extensions, session dir, message last", () => {
    const c = cfg("pi-default");
    const inv = buildPiInvocation(c, "do it", { envFile: join(base, "none.env") });
    const a = inv.args;
    for (const f of ["--no-extensions", "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-mcp"]) expect(a).toContain(f);
    expect(opt(a, "--mode")).toBe("json");
    expect(opt(a, "--provider")).toBe("ollama-local");
    expect(opt(a, "--model")).toBe("gemma4:12b");
    expect(opt(a, "--session-dir")).toBe(join(c.runDir, "session"));
    expect(opt(a, "--tools")).toBe("read,bash,edit,write");
    expect(a).not.toContain("--system-prompt");
    expect(a).not.toContain("--no-builtin-tools");
    const e = ext(a);
    expect(e.some((p) => p.endsWith("src/providers/ollama.ts"))).toBe(true);
    expect(e.some((p) => p.endsWith("src/limits/limits.ts"))).toBe(true);
    expect(e.some((p) => p.endsWith("compaction-off.ts"))).toBe(false);
    expect(a[a.length - 1]).toBe("do it");
    expect(inv.command).toBe(process.execPath);
    expect(norm(a[0])).toMatch(/pi-coding-agent\/dist\/bundle\/cli\.js$/);
    expect(inv.cwd).toBe(c.workspaceDir);
    expect(inv.env.ONE_HARNESS_RUN_CONFIG).toBe(join(c.runDir, "run-config.json"));
    expect(JSON.parse(readFileSync(inv.env.ONE_HARNESS_RUN_CONFIG, "utf8")).runId).toBe("r1");
  });

  it("freehand: tool and self-managed extensions, replaced prompt with shell transcript path", () => {
    const c = cfg("freehand");
    const inv = buildPiInvocation(c, "go", { envFile: join(base, "none.env") });
    const a = inv.args;
    const e = ext(a);
    expect(e.some((p) => p.endsWith("src/tools/freehand-bash.ts"))).toBe(true);
    expect(e.some((p) => p.endsWith("src/context/self-managed.ts"))).toBe(true);
    expect(e.some((p) => p.endsWith("src/context/compaction-off.ts"))).toBe(true);
    expect(a).toContain("--no-builtin-tools");
    expect(opt(a, "--tools")).toBe("bash");
    const file = opt(a, "--system-prompt");
    expect(file).toBe(join(c.runDir, "system-prompt.md"));
    const text = readFileSync(file, "utf8");
    expect(text).toContain(toShellPath(join(c.ctxDir, "transcript.json")));
    expect(text).not.toMatch(/\{(transcript_path|image_part|workdir)\}/);
    expect(text).toContain('"type": "image"');
  });

  it("pi-default + self-managed passes the fragment with --append-system-prompt", () => {
    const c = cfg("pi-default", { context: { mode: "self-managed" } });
    const a = buildPiInvocation(c, "go", { envFile: join(base, "none.env") }).args;
    expect(a).not.toContain("--system-prompt");
    const file = opt(a, "--append-system-prompt");
    expect(file).toBe(join(c.runDir, "system-prompt-append.md"));
    expect(readFileSync(file, "utf8")).toContain(toShellPath(join(c.ctxDir, "transcript.json")));
  });

  it("compaction: false adds compaction-off", () => {
    const c = cfg("pi-default", { context: { mode: "pi", compaction: false } });
    const e = ext(buildPiInvocation(c, "x", { envFile: join(base, "none.env") }).args);
    expect(e.some((p) => p.endsWith("src/context/compaction-off.ts"))).toBe(true);
  });

  it("bash-only uses --tools bash; thinking from variant override or cfg", () => {
    const c = cfg("bash-only", { thinking: "high" });
    const a = buildPiInvocation(c, "x", { envFile: join(base, "none.env") }).args;
    expect(opt(a, "--tools")).toBe("bash");
    expect(opt(a, "--thinking")).toBe("high");
    const c2 = { ...cfg("bash-only"), thinking: "low" };
    expect(opt(buildPiInvocation(c2, "x", { envFile: join(base, "none.env") }).args, "--thinking")).toBe("low");
    expect(buildPiInvocation(cfg("bash-only"), "x", { envFile: join(base, "none.env") }).args).not.toContain("--thinking");
  });

  it("{workdir} is a Git Bash path with a bash tool, a Windows path with forward slashes without one (ms-python)", () => {
    const py = cfg("ms-python");
    expect(workdirFor(py)).toBe(norm(py.workspaceDir));
    expect(workdirFor(py)).not.toContain("\\");
    expect(workdirFor(py)).toMatch(/^[A-Za-z]:\//);
    for (const name of ["ms-bashonly", "ms-atomic", "freehand", "one-tool", "pi-default"]) {
      const c = cfg(name);
      expect(workdirFor(c)).toBe(toShellPath(c.workspaceDir));
    }
  });

  it("extraExtensions and promptOverride", () => {
    const c = cfg("pi-default");
    const inv = buildPiInvocation(c, "x", { extraExtensions: ["/x/extra.ts"], promptOverride: "CUSTOM", envFile: join(base, "none.env") });
    expect(ext(inv.args)).toContain("/x/extra.ts");
    expect(readFileSync(opt(inv.args, "--system-prompt"), "utf8")).toBe("CUSTOM");
  });

  it(".env variables reach env and process variables win", () => {
    const envFile = join(base, ".env");
    writeFileSync(envFile, "OH_T_A=fromfile\nOH_T_B=fromfile\nOH_T_EMPTY=\n# c\n");
    process.env.OH_T_B = "fromproc";
    try {
      const env = buildPiInvocation(cfg("pi-default"), "x", { envFile }).env;
      expect(env.OH_T_A).toBe("fromfile");
      expect(env.OH_T_B).toBe("fromproc");
      expect("OH_T_EMPTY" in env).toBe(false);
    } finally {
      delete process.env.OH_T_B;
    }
  });
});

describe("provider keys for Pi (Finding 11)", () => {
  const keys = ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "XAI_API_KEY", "OLLAMA_API_KEY"];
  const withModel = (provider: string) => ({ ...cfg("bash-only"), model: { provider, id: "m" } });
  it("Pi gets only the key of the run's provider (from .env or the process), nothing for a local model", () => {
    const envFile = join(base, ".env");
    writeFileSync(envFile, "OPENAI_API_KEY=from-file-openai\nANTHROPIC_API_KEY=from-file-anthropic\nOH_T_OTHER=kept\n");
    process.env.XAI_API_KEY = "from-proc-xai";
    try {
      const a = piProcessEnv(buildPiInvocation(withModel("anthropic"), "x", { envFile }));
      expect(keys.filter((k) => a[k])).toEqual(["ANTHROPIC_API_KEY"]);
      expect(a.ANTHROPIC_API_KEY).toBe("from-file-anthropic");
      expect(a.OH_T_OTHER).toBe("kept");
      const x = piProcessEnv(buildPiInvocation(withModel("xai"), "x", { envFile }));
      expect(keys.filter((k) => x[k])).toEqual(["XAI_API_KEY"]);
      const l = piProcessEnv(buildPiInvocation(withModel("ollama-local"), "x", { envFile }));
      expect(keys.filter((k) => l[k])).toEqual([]);
    } finally {
      delete process.env.XAI_API_KEY;
    }
  });
});

describe("writeRunConfig", () => {
  it("writes run-config.json in the run dir", () => {
    const c = cfg("pi-default");
    const p = writeRunConfig(c);
    expect(p).toBe(join(c.runDir, "run-config.json"));
    expect(existsSync(p)).toBe(true);
  });
});

describe("buildPiInvocation for a container run", () => {
  const inContainer = (name: string) => {
    const host = cfg(name);
    const c = containerRunConfig(host);
    const inv = buildPiInvocation(c, renderUserMessage(c.variant, { prompt: "Work in {workdir}." }, workdirFor(c)), {
      envFile: join(base, "none.env"), container: { hostRunDir: host.runDir },
    });
    return { host, c, inv };
  };

  it("containerRunConfig uses the container paths and Pi from the image", () => {
    const c = containerRunConfig(cfg("pi-default"));
    expect(c).toMatchObject({ runDir: "/oh-run", workspaceDir: "/work", artifactsDir: "/oh-run/artifacts", ctxDir: "/oh-run/ctx" });
    expect(c.piEntry).toMatch(/^\/oh\/node_modules\/@earendil-works\/pi-coding-agent\/dist\/bundle\/cli\.js$/);
  });

  for (const name of ["freehand", "pi-default", "ms-python", "ms-nlsearch"]) {
    it(`${name}: container paths only, files written to the host run dir`, () => {
      const { host, inv } = inContainer(name);
      const a = inv.args;
      for (const arg of a) expect(arg).not.toContain("\\");
      expect(inv.command).toBe("node");
      expect(a[0]).toMatch(/^\/oh\/node_modules\//);
      for (const e of ext(a)) expect(e).toMatch(/^\/oh\/src\//);
      expect(opt(a, "--session-dir")).toBe("/oh-run/session");
      expect(inv.env.ONE_HARNESS_RUN_CONFIG).toBe("/oh-run/run-config.json");
      const written = JSON.parse(readFileSync(join(host.runDir, "run-config.json"), "utf8"));
      expect(written).toMatchObject({ workspaceDir: "/work", ctxDir: "/oh-run/ctx" });
      for (const flag of ["--system-prompt", "--append-system-prompt"]) {
        if (!a.includes(flag)) continue;
        const p = opt(a, flag);
        expect(p.startsWith("/oh-run/")).toBe(true);
        expect(existsSync(join(host.runDir, p.slice("/oh-run/".length)))).toBe(true);
      }
      // Only variants with a user_template ({workdir}) name the workspace in the first message.
      if (name.startsWith("ms-")) expect(a[a.length - 1]).toContain("/work");
    });
  }

  it("freehand: the prompt names the transcript at its container path", () => {
    const { host, inv } = inContainer("freehand");
    expect(opt(inv.args, "--system-prompt")).toBe("/oh-run/system-prompt.md");
    expect(readFileSync(join(host.runDir, "system-prompt.md"), "utf8")).toContain("/oh-run/ctx/transcript.json");
  });
});

describe("dockerExecInvocation", () => {
  it("runs node in the container in /work with the invocation's variables and only the run's provider key", () => {
    const inv = { command: "node", args: ["/oh/pi.js", "--mode", "json", "msg"], env: { ONE_HARNESS_RUN_CONFIG: "/oh-run/run-config.json" }, cwd: "/work", keepKey: "ANTHROPIC_API_KEY" };
    const d = dockerExecInvocation("n", inv, { ANTHROPIC_API_KEY: "k", OPENAI_API_KEY: "o" });
    expect(d.command).toBe("wsl.exe");
    expect(d.args.slice(0, 9)).toEqual(["-d", "Ubuntu-24.04", "--exec", "docker", "exec", "-i", "-w", "/work", "-e"]);
    expect(d.args).toContain("ONE_HARNESS_RUN_CONFIG=/oh-run/run-config.json");
    expect(d.args).toContain("ANTHROPIC_API_KEY=k");
    expect(d.args.join(" ")).not.toContain("OPENAI_API_KEY");
    expect(d.args.slice(-6)).toEqual(["n", "node", "/oh/pi.js", "--mode", "json", "msg"]);
    expect(d.env).toEqual({});
  });
  it("passes no key when the run's provider has none set", () => {
    const inv = { command: "node", args: ["x"], env: {}, cwd: "/work", keepKey: "ANTHROPIC_API_KEY" };
    expect(dockerExecInvocation("n", inv, {}).args.join(" ")).not.toContain("ANTHROPIC_API_KEY");
  });
});
