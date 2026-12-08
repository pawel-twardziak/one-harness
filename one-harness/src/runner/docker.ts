// Docker in WSL for runs in `docker` isolation: one container per run, removed after it.
import { spawn, spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { decodeOutput } from "../core/process.js";

export const WSL_DISTRO = "Ubuntu-24.04";
export const IMAGE = "one-harness-runner";

/** Paths inside the container. Not /run: that directory is taken on Linux. */
export const CONTAINER = { root: "/oh", runDir: "/oh-run", work: "/work", agentDir: "/root/.pi/agent" } as const;

/** C:\Users\a b\x -> /mnt/c/Users/a b/x, the path under which WSL (and Docker in it) sees a Windows path. */
export function toWslPath(winPath: string): string {
  const m = /^([A-Za-z]):[\\/]?(.*)$/.exec(winPath);
  if (!m) return winPath;
  const rest = m[2].replace(/\\/g, "/");
  return `/mnt/${m[1].toLowerCase()}${rest ? "/" + rest : ""}`;
}

/** `docker <args>` in the WSL distro. --exec runs docker without a shell, so arguments arrive unchanged. */
export function wslDocker(args: string[]): { command: string; args: string[] } {
  return { command: "wsl.exe", args: ["-d", WSL_DISTRO, "--exec", "docker", ...args] };
}

export interface Mount { host: string; container: string; readOnly?: boolean }

/**
 * The run directory, the one-harness code Pi's extensions load (read-only) and the whole Pi agent directory: the whole
 * directory, so the auth.json.lock that guards OAuth refreshes is shared by Pi on the host and Pi in the container.
 */
export function runMounts(hostRunDir: string, hostRoot: string, hostAgentDir: string): Mount[] {
  return [
    { host: hostRunDir, container: CONTAINER.runDir },
    ...["src", "models", "prompts"].map((d) => ({ host: join(hostRoot, d), container: `${CONTAINER.root}/${d}`, readOnly: true })),
    { host: hostAgentDir, container: CONTAINER.agentDir },
  ];
}

export interface DockerOps {
  /** The image id (sha256:...); throws when the image or Docker is not available. */
  imageId(): string;
  start(name: string, mounts: Mount[]): Promise<void>;
  copyIn(name: string, hostDir: string, containerDir: string): Promise<void>;
  /** Kills every process in the container except PID 1. */
  killAll(name: string): Promise<void>;
  check(name: string, cmd: string, timeoutMs: number): Promise<{ passed: boolean | null; exitCode: number | null; output: string }>;
  /** Replaces hostDir with a copy of containerDir. */
  copyOut(name: string, containerDir: string, hostDir: string): Promise<void>;
  /** Removes the container; throws when docker cannot. */
  remove(name: string): Promise<void>;
  /**
   * Removes the containers left by runners that are gone (killed, terminal closed): those labelled
   * one-harness.runner=<pid> whose pid no longer runs. Returns their names.
   */
  sweep(): Promise<string[]>;
}

/** Label with the runner's pid on every run container, for sweep. */
const RUNNER_LABEL = "one-harness.runner";

function running(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
}

/** `all` is stdout and stderr in arrival order. */
interface Result { code: number | null; out: Buffer; err: string; all: Buffer }

/** Default limit for one docker call; copies get COPY_TIMEOUT_MS. A stuck wsl.exe or dockerd must not hang a matrix. */
const DOCKER_TIMEOUT_MS = 2 * 60_000;
const COPY_TIMEOUT_MS = 10 * 60_000;

/**
 * Runs `docker <args>` in WSL. After timeoutMs (default DOCKER_TIMEOUT_MS) it calls onTimeout, stops the docker client and
 * resolves with code null and "timed out after <ms> ms" in err.
 */
export function runDocker(args: string[], opts: { timeoutMs?: number; onTimeout?: () => void } = {}): Promise<Result> {
  const { command, args: full } = wslDocker(args);
  return new Promise((res) => {
    const child = spawn(command, full, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const all: Buffer[] = [];
    child.stdout.on("data", (d: Buffer) => { out.push(d); all.push(d); });
    child.stderr.on("data", (d: Buffer) => { err.push(d); all.push(d); });
    const timeoutMs = opts.timeoutMs ?? DOCKER_TIMEOUT_MS;
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; opts.onTimeout?.(); child.kill(); }, timeoutMs);
    const done = (code: number | null, extra = "") => {
      clearTimeout(timer);
      if (timedOut) { code = null; extra += `docker ${args[0]} timed out after ${timeoutMs} ms`; }
      res({ code, out: Buffer.concat(out), err: decodeOutput(Buffer.concat(err)) + extra, all: Buffer.concat(all) });
    };
    child.on("error", (e) => done(null, e.message));
    child.on("close", (c) => done(c));
  });
}

async function mustDocker(args: string[], timeoutMs?: number): Promise<Result> {
  const r = await runDocker(args, { timeoutMs });
  if (r.code !== 0) throw new Error(`docker ${args[0]} failed (exit ${r.code}): ${r.err.trim()}`);
  return r;
}

export const dockerOps: DockerOps = {
  imageId() {
    const { command, args } = wslDocker(["image", "inspect", "-f", "{{.Id}}", IMAGE]);
    // Synchronous: called before a scenario starts and once per run.
    const r = spawnSync(command, args, { encoding: "utf8", windowsHide: true, timeout: 60_000 });
    const id = r.status === 0 ? r.stdout.trim() : "";
    if (!id.startsWith("sha256:")) {
      throw new Error(`Docker image ${IMAGE} not found (or Docker in WSL ${WSL_DISTRO} not reachable); run: npm run oh -- image build`);
    }
    return id;
  },
  async start(name, mounts) {
    const vols = mounts.flatMap((m) => ["-v", `${toWslPath(m.host)}:${m.container}${m.readOnly ? ":ro" : ""}`]);
    await mustDocker(["run", "-d", "--name", name, "--label", `${RUNNER_LABEL}=${process.pid}`, "--network", "host", ...vols, IMAGE, "sleep", "infinity"]);
  },
  async copyIn(name, hostDir, containerDir) {
    await mustDocker(["exec", name, "mkdir", "-p", containerDir]);
    await mustDocker(["cp", `${toWslPath(hostDir)}/.`, `${name}:${containerDir}`], COPY_TIMEOUT_MS);
    // docker cp keeps the WSL user's uid and drvfs's mode 0777, the Windows artefacts the copy is meant to drop (git
    // refuses a repository with another owner). Windows has no executable bit to keep, so files get 644.
    await mustDocker(["exec", name, "sh", "-c",
      'chown -R 0:0 "$1" && find "$1" -type d -exec chmod 755 {} + && find "$1" -type f -exec chmod 644 {} +', "sh", containerDir], COPY_TIMEOUT_MS);
  },
  async killAll(name) {
    await runDocker(["exec", name, "sh", "-c", "kill -9 -1"]);
  },
  async check(name, cmd, timeoutMs) {
    let timedOut = false;
    const r = await runDocker(["exec", "-w", CONTAINER.work, name, "bash", "-lc", cmd], {
      timeoutMs,
      onTimeout: () => { timedOut = true; void dockerOps.killAll(name); },
    });
    const output = decodeOutput(r.all) + (r.code === null ? r.err : "") + (timedOut ? "\n[check timed out after 5 minutes]" : "");
    return { passed: r.code === 0, exitCode: r.code, output };
  },
  async copyOut(name, containerDir, hostDir) {
    rmSync(hostDir, { recursive: true, force: true });
    await mustDocker(["cp", `${name}:${containerDir}`, toWslPath(hostDir)], COPY_TIMEOUT_MS);
  },
  async remove(name) {
    await mustDocker(["rm", "-f", name]);
  },
  async sweep() {
    const r = await mustDocker(["ps", "-a", "--filter", `label=${RUNNER_LABEL}`, "--format", `{{.Names}} {{.Label "${RUNNER_LABEL}"}}`]);
    const stale = decodeOutput(r.out).split("\n").map((l) => l.trim().split(" "))
      .filter(([n, pid]) => n && /^\d+$/.test(pid ?? "") && !running(Number(pid))).map(([n]) => n);
    for (const n of stale) await runDocker(["rm", "-f", n]);
    return stale;
  },
};
