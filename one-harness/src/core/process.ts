import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";

// Git\usr\bin\bash.exe, not Git\bin\bash.exe: the latter is a launcher that detaches the real
// bash from its parent, so descendants cannot be found for killTree.
const GIT_BASH = "C:/Program Files/Git/usr/bin/bash.exe";

const PS = "C:/Program Files/Git/usr/bin/ps.exe";

function bashPath(): string {
  if (process.platform !== "win32") return "bash";
  // Never fall back to PATH: C:\Windows\system32\bash.exe is the WSL launcher.
  if (!existsSync(GIT_BASH)) throw new Error(`Git Bash not found at ${GIT_BASH}`);
  return GIT_BASH;
}

/** UTF-8 decode; invalid bytes become U+FFFD. */
export function decodeOutput(buf: Buffer): string {
  return new TextDecoder("utf-8", { fatal: false }).decode(buf);
}

export function spawnShell(
  cmd: string,
  opts: { cwd: string; env?: Record<string, string>; login?: boolean },
): ChildProcess {
  const args = [...(opts.login ? ["-l"] : []), "-c", cmd];
  return spawn(bashPath(), args, {
    cwd: opts.cwd,
    env: { ...process.env, ...opts.env },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    detached: process.platform !== "win32",
  });
}

function run(file: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    const c = spawn(file, args, { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    const out: Buffer[] = [];
    c.stdout!.on("data", (d) => out.push(d));
    c.on("close", () => resolve(decodeOutput(Buffer.concat(out))));
    c.on("error", () => resolve(""));
  });
}

/**
 * Windows PIDs of all msys descendants of the process with the given Windows PID.
 * taskkill /T alone misses them: msys children (e.g. sleep.exe) are not linked to
 * their parent in the Windows process tree.
 */
async function msysDescendants(winPid: number): Promise<number[]> {
  const out = await run(PS, []);
  const rows = out.split("\n").slice(1).map((l) => l.trim().split(/\s+/)).filter((c) => c.length >= 4 && /^\d+$/.test(c[0]));
  const root = rows.find((c) => Number(c[3]) === winPid);
  if (!root) return [];
  const seen = new Set<string>([root[0]]);
  const wins: number[] = [];
  for (let grew = true; grew; ) {
    grew = false;
    for (const c of rows) {
      if (!seen.has(c[0]) && seen.has(c[1])) { seen.add(c[0]); wins.push(Number(c[3])); grew = true; }
    }
  }
  return wins;
}

export async function killTree(pid: number): Promise<void> {
  if (process.platform === "win32") {
    const all = [pid, ...(await msysDescendants(pid))];
    await run("taskkill", [...all.flatMap((p) => ["/PID", String(p)]), "/T", "/F"]);
    return;
  }
  try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ }
}

/** Long-lived Git Bash reading commands from stdin, with exactly the given environment (no inheritance). */
export function spawnBashSession(opts: { cwd: string; env: Record<string, string> }): ChildProcess {
  return spawn(bashPath(), [], {
    cwd: opts.cwd,
    env: opts.env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    detached: process.platform !== "win32",
  });
}
