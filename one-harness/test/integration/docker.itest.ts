// Real Docker in WSL (Ubuntu-24.04) and the one-harness-runner image (npm run oh -- image build).
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { dockerOps, wslDocker } from "../../src/runner/docker.js";
import { resolvePiEntry } from "../../src/runner/invocation.js";
import { executeRun } from "../../src/runner/run.js";

const started: string[] = [];
afterEach(async () => {
  while (started.length) await dockerOps.remove(started.pop()!);
});

function docker(args: string[]): { status: number | null; stdout: string } {
  const { command, args: full } = wslDocker(args);
  const r = spawnSync(command, full, { encoding: "utf8", windowsHide: true });
  return { status: r.status, stdout: r.stdout };
}

/** A started container with an empty run dir mounted at /oh-run and a host workspace holding input.txt. */
async function container(): Promise<{ name: string; runDir: string; workspace: string }> {
  const runDir = mkdtempSync(join(tmpdir(), "oh-docker itest-"));
  const workspace = join(runDir, "workspace");
  mkdirSync(workspace);
  writeFileSync(join(workspace, "input.txt"), "hello\n");
  writeFileSync(join(workspace, "gone.txt"), "delete me\n");
  const name = `oh-itest-${process.pid}-${started.length}-${Date.now()}`;
  await dockerOps.start(name, [{ host: runDir, container: "/oh-run" }]);
  started.push(name);
  await dockerOps.copyIn(name, workspace, "/work");
  return { name, runDir, workspace };
}

describe("dockerOps with real Docker", () => {
  it("imageId is a sha256 id", () => {
    expect(dockerOps.imageId()).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it("an argument with quotes, $, spaces and a newline arrives unchanged", async () => {
    const { name } = await container();
    const ARG = "a \"b\" $HOME\nc 'd' ;|&";
    const r = docker(["exec", name, "printf", "%s", ARG]);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe(ARG);
  });

  it("check runs as root in /work with bash, quotes and $(...) intact", async () => {
    const { name } = await container();
    expect((await dockerOps.check(name, 'test "$(printf %s "$HOME")" = "/root" && test "$(pwd)" = /work', 60_000)).passed).toBe(true);
    expect((await dockerOps.check(name, "whoami", 60_000)).output.trim()).toBe("root");
    expect(await dockerOps.check(name, "exit 3", 60_000)).toMatchObject({ passed: false, exitCode: 3 });
  });

  it("copyIn and copyOut: the host workspace ends up equal to /work", async () => {
    const { name, workspace } = await container();
    expect((await dockerOps.check(name, "test -f input.txt && echo x > made.txt && rm gone.txt", 60_000)).passed).toBe(true);
    await dockerOps.copyOut(name, "/work", workspace);
    expect(readFileSync(join(workspace, "made.txt"), "utf8")).toBe("x\n");
    expect(readFileSync(join(workspace, "input.txt"), "utf8")).toBe("hello\n");
    expect(existsSync(join(workspace, "gone.txt"))).toBe(false);
  });

  it("killAll stops background processes and keeps the container", async () => {
    const { name } = await container();
    expect((await dockerOps.check(name, "nohup sleep 600 >/dev/null 2>&1 &", 60_000)).passed).toBe(true);
    expect((await dockerOps.check(name, "pgrep -f 'sleep 60[0]'", 60_000)).passed).toBe(true);
    await dockerOps.killAll(name);
    expect((await dockerOps.check(name, "! pgrep -f 'sleep 60[0]'", 60_000)).passed).toBe(true);
  });

  it("files outside /oh-run do not outlive the container or reach the host", async () => {
    const first = await container();
    expect((await dockerOps.check(first.name, "touch /tmp/leak /root/leak", 60_000)).passed).toBe(true);
    await dockerOps.remove(first.name);
    const second = await container();
    expect((await dockerOps.check(second.name, "test ! -e /tmp/leak && test ! -e /root/leak", 60_000)).passed).toBe(true);
    expect(existsSync(join(first.runDir, "leak"))).toBe(false);
  });

  it("python is on PATH (the ms-python tool runs `python`), as are python3, pip and git", async () => {
    const { name } = await container();
    expect((await dockerOps.check(name, "python --version && python3 --version && pip --version && git --version", 60_000)).passed).toBe(true);
  });

  it("the container reaches Ollama on the Windows host at localhost:11434", async () => {
    const { name } = await container();
    expect((await dockerOps.check(name, "curl -sf localhost:11434/api/tags >/dev/null", 60_000)).passed).toBe(true);
  });

  it("remove leaves no container behind", async () => {
    const { name } = await container();
    await dockerOps.remove(name);
    expect(docker(["ps", "-a", "--filter", `name=^${name}$`, "-q"]).stdout.trim()).toBe("");
  });
});

describe("runs in docker isolation", () => {
  const runsDir = mkdtempSync(join(tmpdir(), "oh-docker-runs-"));
  const gone = (name: string) => docker(["ps", "-a", "--filter", `name=^${name}$`, "-q"]).stdout.trim() === "";

  it("bash-only smoke on ollama-local/gemma4:12b passes its check, copies the workspace back and leaves no container", async () => {
    const r = await executeRun({ variant: "bash-only", model: "ollama-local/gemma4:12b", task: "smoke", repeat: 1, isolation: "docker" }, { runsDir });
    expect(r.endReason).toBe("completed");
    expect(r.check.passed).toBe(true);
    expect(r.image).toMatch(/^sha256:/);
    expect(existsSync(join(runsDir, r.runId, "workspace", "sum.txt"))).toBe(true);
    expect(gone(`${r.runId}-p${process.pid}`)).toBe(true);
  });

  it("freehand (its bash tool kills tagged processes at session end) completes without killing Pi itself", async () => {
    const r = await executeRun({ variant: "freehand", model: "ollama-local/gemma4:12b", task: "smoke", repeat: 1, isolation: "docker" }, { runsDir });
    expect(r.endReason).toBe("completed");
  });

  it("an OAuth model in a container, then Pi on the host still works with the same login", async () => {
    const r = await executeRun({ variant: "bash-only", model: "anthropic/claude-haiku-5-5", task: "smoke", repeat: 1, isolation: "docker" }, { runsDir });
    expect(r.authType).toBe("oauth");
    expect(r.endReason).toBe("completed");
    const host = spawnSync(process.execPath, [
      resolvePiEntry(), "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-mcp",
      "--provider", "anthropic", "--model", "claude-haiku-5-5", "-p", "Reply with the single word OK",
    ], { encoding: "utf8", windowsHide: true, timeout: 120_000 });
    expect(host.status).toBe(0);
    expect(host.stdout).toContain("OK");
  });
});
