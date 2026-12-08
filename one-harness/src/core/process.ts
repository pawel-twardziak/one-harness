import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { withoutProviderKeys } from "./provider-keys.js";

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
    // The run's process tag (killTagged) unless the caller sets one; the command variable is set last so the
    // caller's env cannot replace or drop it.
    // Provider API keys never reach the model's shell.
    env: { ...withoutProviderKeys({ ...process.env, ...(opts.env?.[PROC_TAG_VAR] ? {} : { [PROC_TAG_VAR]: procTag() }), ...opts.env }), [COMMAND_VAR]: cmd },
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

/**
 * Every process a run starts carries this environment variable (value: the run id plus `-p<runner pid>`; a
 * find_code_context subagent gets `<that>/sub-<n>`). Children inherit it, also after they are reparented (`cmd &`,
 * `nohup`), also those started by Pi's own bash tool, and native programs started from Git Bash. killTagged() finds
 * them by it.
 */
export const PROC_TAG_VAR = "ONE_HARNESS_PROC_TAG";

/**
 * The tag of this process's run: ONE_HARNESS_PROC_TAG from the environment (the runner sets it for Pi). Without a
 * runner (`pi -e ...`) a tag is made once and put into process.env, so Pi's built-in bash inherits it too.
 */
export function procTag(): string {
  let tag = process.env[PROC_TAG_VAR];
  if (!tag) {
    tag = `pi-${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
    process.env[PROC_TAG_VAR] = tag;
  }
  return tag;
}

// Prints "<pid> <winpid>" of every msys process (Git Bash, its programs, native programs it started) whose environment
// holds PROC_TAG_VAR=<tag> or PROC_TAG_VAR=<tag>/...; builtins only, so the scan starts no process of its own.
const SCAN_TAGGED =
  't="$1"; for d in /proc/[0-9]*; do p=${d#/proc/}; [ "$p" = "$$" ] && continue; [ -r "$d/environ" ] || continue; ' +
  'while IFS= read -r -d "" kv; do if [ "$kv" = "$t" ] || [ "${kv#"$t"/}" != "$kv" ]; then ' +
  'w=; [ -r "$d/winpid" ] && read -r w < "$d/winpid"; echo "$p ${w:-}"; break; fi; done 2>/dev/null < "$d/environ"; done';

/**
 * Kills every process carrying the run's tag (see PROC_TAG_VAR), including those of sub-tags `<tag>/...`: one bash
 * scan of /proc, then one `taskkill /T /F` by Windows PID (on other systems SIGKILL by pid). Used at run end by the
 * runner and in the shell tools' session_shutdown, so background and orphaned processes do not outlive the run.
 * Processes that dropped the variable (`env -i`) or native grandchildren of a native program are not found.
 */
export async function killTagged(tag: string): Promise<void> {
  if (!tag) return;
  const env: Record<string, string | undefined> = { ...process.env };
  delete env[PROC_TAG_VAR];
  const out = await new Promise<string>((resolve) => {
    let c: ChildProcess;
    try {
      c = spawn(bashPath(), ["-c", SCAN_TAGGED, "oh-scan", `${PROC_TAG_VAR}=${tag}`], { env, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    } catch { return resolve(""); }
    const buf: Buffer[] = [];
    const timer = setTimeout(() => { try { c.kill(); } catch { /* gone */ } }, killTreeHelpers.timeoutMs);
    c.stdout!.on("data", (d: Buffer) => buf.push(d));
    c.on("close", () => { clearTimeout(timer); resolve(decodeOutput(Buffer.concat(buf))); });
    c.on("error", () => { clearTimeout(timer); resolve(""); });
  });
  const rows = out.split("\n").map((l) => l.trim().split(/\s+/)).filter((r) => /^\d+$/.test(r[0] ?? ""));
  if (rows.length === 0) return;
  if (process.platform === "win32") {
    const wins = [...new Set(rows.map((r) => r[1]).filter((w): w is string => !!w && /^\d+$/.test(w) && Number(w) !== process.pid))];
    if (wins.length) await run("taskkill", [...wins.flatMap((w) => ["/PID", w]), "/T", "/F"]);
    return;
  }
  // The caller carries the tag too (Pi calls this from an extension's session_shutdown in a container run).
  for (const r of rows) if (Number(r[0]) !== process.pid) try { process.kill(Number(r[0]), "SIGKILL"); } catch { /* gone */ }
}
