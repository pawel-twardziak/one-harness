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

/**
 * The command travels in the OH_BASH_COMMAND environment variable, never as a `-c` argument:
 * Git Bash on Windows mangles long command-line arguments (about 8 KB and up: "unexpected EOF
 * while looking for matching"). The runner unsets the variable before eval, so the command
 * sees no trace of it. Same mechanism as Pi (#12340).
 */
const COMMAND_VAR = "OH_BASH_COMMAND";
const RUNNER =
  ': "${OH_BASH_COMMAND?one-harness: the command was not passed in OH_BASH_COMMAND}"; ' +
  'eval -- "unset OH_BASH_COMMAND; $OH_BASH_COMMAND"';

export function spawnShell(
  cmd: string,
  opts: { cwd: string; env?: Record<string, string>; login?: boolean },
): ChildProcess {
  const args = [...(opts.login ? ["-l"] : []), "-c", RUNNER];
  return spawn(bashPath(), args, {
    cwd: opts.cwd,
    // The command variable is set last so the caller's env cannot replace or drop it.
    env: { ...process.env, ...opts.env, [COMMAND_VAR]: cmd },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    detached: process.platform !== "win32",
  });
}

/** The helper programs killTree runs (replaceable in tests). */
export const killTreeHelpers: { powershell: { file: string; args: string[] }; ps: { file: string; args: string[] }; timeoutMs: number } = {
  powershell: {
    file: "powershell.exe",
    args: ["-NoProfile", "-NonInteractive", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId) $($_.ParentProcessId)\" }"],
  },
  ps: { file: PS, args: [] },
  timeoutMs: 15_000,
};

/**
 * Runs a helper and returns its stdout. A helper still running after killTreeHelpers.timeoutMs (a hung PowerShell or
 * ps) is killed and the output so far is returned, so killTree never waits forever and falls back to what it has.
 */
function run(file: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    const c = spawn(file, args, { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    const out: Buffer[] = [];
    const done = () => { clearTimeout(timer); resolve(decodeOutput(Buffer.concat(out))); };
    const timer = setTimeout(() => { c.removeAllListeners("close"); try { c.kill(); } catch { /* gone */ } done(); }, killTreeHelpers.timeoutMs);
    c.stdout!.on("data", (d) => out.push(d));
    c.on("close", done);
    c.on("error", done);
  });
}

/** Windows PIDs of the process and all its Windows-side descendants (parent links from Win32_Process). */
async function windowsSubtree(pid: number): Promise<number[]> {
  const out = await run(killTreeHelpers.powershell.file, killTreeHelpers.powershell.args);
  const children = new Map<number, number[]>();
  for (const l of out.split("\n")) {
    const m = /^(\d+) (\d+)/.exec(l.trim());
    if (m) children.set(Number(m[2]), [...(children.get(Number(m[2])) ?? []), Number(m[1])]);
  }
  const all = [pid];
  for (let i = 0; i < all.length; i++) for (const c of children.get(all[i]) ?? []) if (!all.includes(c)) all.push(c);
  return all;
}

/**
 * Windows PIDs of all msys descendants of the processes with the given Windows PIDs (one `ps` call).
 * taskkill /T alone misses them: msys children (e.g. sleep.exe) are not linked to
 * their parent in the Windows process tree.
 */
async function msysDescendants(winPids: number[]): Promise<number[]> {
  const out = await run(killTreeHelpers.ps.file, killTreeHelpers.ps.args);
  const rows = out.split("\n").slice(1).map((l) => l.trim().split(/\s+/)).filter((c) => c.length >= 4 && /^\d+$/.test(c[0]));
  const seen = new Set<string>(rows.filter((c) => winPids.includes(Number(c[3]))).map((c) => c[0]));
  const wins: number[] = [];
  for (let grew = true; grew; ) {
    grew = false;
    for (const c of rows) {
      if (!seen.has(c[0]) && seen.has(c[1])) { seen.add(c[0]); wins.push(Number(c[3])); grew = true; }
    }
  }
  return wins;
}

/**
 * Kills the process and everything below it. On Windows the Windows subtree is collected first (the root may be a
 * non-msys program such as node whose msys children, e.g. bash and its sleep, taskkill /T cannot see), then the msys
 * descendants of every process in it, and all of them are killed. If PowerShell or ps does not answer within
 * killTreeHelpers.timeoutMs, the list falls back to what was collected, which always holds the root, so at least
 * `taskkill /T /F /PID <root>` runs.
 */
export async function killTree(pid: number): Promise<void> {
  if (process.platform === "win32") {
    const sub = await windowsSubtree(pid);
    const all = [...new Set([...sub, ...(await msysDescendants(sub))])];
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
