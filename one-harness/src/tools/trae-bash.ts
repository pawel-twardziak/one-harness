// Source: XZ-X/tool-arch-study (MIT) commit fd3fbbe, agent_src/trae-agent/trae_agent/tools/bash_tool.py
// (description, parameters, _BashSession, BashTool.execute), tools/base.py (get_input_schema, ToolExecResult),
// agent/base.py (10 000-char tool result limit) and utils/openai_compatible_client.py (_tool_call_result_to_string).
// bash_tool.py is itself derived from Anthropic's computer-use demo (MIT). The process handling is our implementation.
import { randomBytes } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { spawnBashSession, killTree, killTagged, decodeOutput, procTag, PROC_TAG_VAR } from "../core/process.js";
import { loadRunConfig, type RunConfig } from "../core/run-config.js";

/** BashTool.get_description */
export const TRAE_BASH_DESCRIPTION = `Run commands in a bash shell
* When invoking this tool, the contents of the "command" parameter does NOT need to be XML-escaped.
* You have access to a mirror of common linux and python packages via apt and pip.
* State is persistent across command calls and discussions with the user.
* To inspect a particular line range of a file, e.g. lines 10-25, try 'sed -n 10,25p /path/to/the/file'.
* Please avoid commands that may produce a very large amount of output.
* Please run long lived commands in the background, e.g. 'sleep 10 &' or start a server in the background.
`;

/** Tools' ToolExecResult as far as the model sees it. */
export interface TraeExecResult {
  output?: string | null;
  error?: string | null;
}

const RESULT_LIMIT = 10_000;
/** The last n code points (Python slicing counts code points, JS strings count UTF-16 units). */
function lastChars(s: string, n: number): string {
  const cps = Array.from(s);
  return cps.slice(cps.length - n).join("");
}
function limit(s: string, what: "output" | "error"): string {
  return Array.from(s).length > RESULT_LIMIT
    ? lastChars(s, RESULT_LIMIT) + `\nThe tool ${what} is too long. Only show the last 10000 characters here.`
    : s;
}

/**
 * agent/base.py (each of result and error cut to its last 10 000 chars, with a suffix) followed by
 * _tool_call_result_to_string (result, then "\nError: " + error, stripped).
 */
export function traeResultText(r: TraeExecResult): string {
  const out = r.output != null ? limit(r.output, "output") : null;
  const err = r.error ? limit(r.error, "error") : null;
  let text = "";
  if (out != null) text += out;
  if (err) text += `\nError: ${err}`;
  return text.trim();
}

const SENTINEL_GRACE_MS = 250; // how long stderr may lag behind stdout (the original polls every 0.2 s)
const DEFAULT_TIMEOUT_MS = 30_000; // _BashSession.__init__ timeout=30.0

function minimalEnv(): Record<string, string> {
  const e = process.env;
  const env: Record<string, string> = {};
  const set = (k: string, v: string | undefined) => { if (v) env[k] = v; };
  set("PATH", e.PATH ?? e.Path);
  set("HOME", e.HOME ?? e.USERPROFILE);
  set("SYSTEMROOT", e.SYSTEMROOT ?? e.SystemRoot);
  set("TEMP", e.TEMP);
  set("TMP", e.TMP);
  // Not in the original: the run's process tag, so processes left by the session can be killed at run end (killTagged).
  set(PROC_TAG_VAR, procTag());
  return env;
}

function stripOneNewline(s: string): string {
  return s.endsWith("\n") ? s.slice(0, -1) : s;
}

type Outcome = "done" | "timeout" | "exited" | "aborted";

/** _BashSession: one long-running bash, commands sent through stdin, end of output marked by a sentinel. */
class BashProc {
  timedOut = false;
  private proc: ChildProcess;
  private out = Buffer.alloc(0);
  private err = Buffer.alloc(0);
  private readonly sentinel = `<<exit-${randomBytes(12).toString("hex")}>>`; // random per session, never in command output
  private readonly sentinelBytes = Buffer.from(this.sentinel);
  private notify: (() => void) | undefined;
  returncode: number | null = null;
  private exited = false;

  constructor(cwd: string, private readonly timeoutMs: number) {
    this.proc = spawnBashSession({ cwd, env: minimalEnv() });
    this.proc.stdout!.on("data", (d: Buffer) => { this.out = Buffer.concat([this.out, d]); this.notify?.(); });
    this.proc.stderr!.on("data", (d: Buffer) => { this.err = Buffer.concat([this.err, d]); this.notify?.(); });
    this.proc.stdin!.on("error", () => { /* shell is gone; surfaced through the exit code */ });
    this.proc.once("exit", (code, sig) => { this.exited = true; this.returncode = code ?? (sig ? -1 : 0); this.notify?.(); });
    this.proc.once("error", () => { this.exited = true; this.returncode = -1; this.notify?.(); });
  }

  /** stop(): terminate() the shell only. */
  stop(): void {
    if (!this.exited) this.proc.kill();
  }

  async killTree(): Promise<void> {
    if (this.proc.pid && !this.exited) await killTree(this.proc.pid);
  }

  async run(command: string, signal?: AbortSignal): Promise<TraeExecResult & { errorCode: number }> {
    if (this.exited) {
      return { error: `bash has exited with returncode ${this.returncode}. tool must be restarted.`, errorCode: -1 };
    }
    const s = this.sentinel;
    // The command runs in a subshell: cd and variables do not persist, background processes and the shell do.
    this.proc.stdin!.write(`(\n${command}\n); echo '${s}'; echo '${s}' >&2\n`);

    const outcome = await new Promise<Outcome>((resolve) => {
      let timer: NodeJS.Timeout | undefined;
      let grace: NodeJS.Timeout | undefined;
      const finish = (o: Outcome) => {
        clearTimeout(timer); clearTimeout(grace);
        this.notify = undefined;
        signal?.removeEventListener("abort", onAbort);
        resolve(o);
      };
      const onAbort = () => finish("aborted");
      const check = () => {
        if (this.out.includes(this.sentinelBytes)) {
          if (this.err.includes(this.sentinelBytes)) return finish("done");
          grace ??= setTimeout(() => finish("done"), SENTINEL_GRACE_MS);
        } else if (this.exited) finish("exited");
      };
      timer = setTimeout(() => finish("timeout"), this.timeoutMs);
      if (signal?.aborted) return onAbort();
      signal?.addEventListener("abort", onAbort, { once: true });
      this.notify = check;
      check();
    });

    if (outcome === "aborted") throw new Error("bash: command aborted");

    const cut = (b: Buffer) => { const i = b.indexOf(this.sentinelBytes); return i < 0 ? b : b.subarray(0, i); };
    let output = stripOneNewline(decodeOutput(outcome === "done" ? cut(this.out) : this.out));
    let error = stripOneNewline(decodeOutput(outcome === "done" ? cut(this.err) : this.err));
    this.out = Buffer.alloc(0);
    this.err = Buffer.alloc(0);

    if (outcome === "exited") {
      return { output, error: error || `bash has exited with returncode ${this.returncode}. tool must be restarted.`, errorCode: -1 };
    }
    if (outcome === "timeout") {
      this.timedOut = true;
      error += "\n" + "Bash session timed out, please restart the tool.";
      return { output, error, errorCode: -10 };
    }
    return { output, error, errorCode: 0 };
  }
}

/** BashTool: the session plus the logic of BashTool.execute. */
export class TraeBashSession {
  private proc: BashProc | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly timeoutMs: number;

  constructor(private readonly cfg: RunConfig, opts: { timeoutMs?: number } = {}) {
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  private fresh(): BashProc {
    return (this.proc = new BashProc(this.cfg.workspaceDir, this.timeoutMs));
  }

  /** Calls are serialized: one shell, one command at a time. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.queue.then(fn, fn);
    this.queue = p.catch(() => undefined);
    return p;
  }

  /** `restart: true`: a new session; "tool has been restarted." */
  restart(): Promise<string> {
    return this.serial(async () => {
      this.proc?.stop();
      this.fresh();
      return traeResultText({ output: "tool has been restarted." });
    });
  }

  /** The command's text as the model sees it. Rejects (and resets the session) when `signal` aborts. */
  run(command: string, signal?: AbortSignal): Promise<string> {
    return this.serial(async () => {
      if (signal?.aborted) throw new Error("bash: command aborted");
      if (this.proc?.timedOut) { this.proc.stop(); this.fresh(); } // framework_reset
      if (!this.proc) {
        try { this.fresh(); } catch (e) {
          return traeResultText({ error: `Error starting bash session: ${(e as Error).message}` });
        }
      }
      const proc = this.proc!;
      try {
        return traeResultText(await proc.run(command, signal));
      } catch (e) {
        if (signal?.aborted) {
          // Kill the whole command tree and start from a clean session on the next call.
          this.proc = null;
          await proc.killTree();
          throw e;
        }
        return traeResultText({ error: `Error running bash command: ${(e as Error).message}` });
      }
    });
  }

  async close(): Promise<void> {
    const p = this.proc;
    this.proc = null;
    await p?.killTree();
  }
}

/** BashTool.execute: restart wins over command; a missing command is an error. */
export async function executeTraeBash(
  session: TraeBashSession,
  args: { command?: unknown; restart?: unknown } | null,
  signal?: AbortSignal,
): Promise<string> {
  const a: any = args ?? {};
  if (a.restart) return session.restart();
  if (a.command === undefined) return traeResultText({ error: "No command provided for the bash tool" });
  return session.run(String(a.command), signal);
}

/** Tool.get_input_schema: every parameter is listed as required; an optional one has type ["null", type]. */
export const TRAE_BASH_PARAMETERS = Type.Unsafe({
  type: "object",
  properties: {
    command: { type: "string", description: "The bash command to run." },
    restart: { type: ["null", "boolean"], description: "Set to true to restart the bash session." },
  },
  required: ["command", "restart"],
  additionalProperties: false,
});

export function createTraeBashTool(getSession: () => TraeBashSession) {
  return {
    name: "bash",
    label: "bash",
    description: TRAE_BASH_DESCRIPTION,
    parameters: TRAE_BASH_PARAMETERS,
    async execute(_id: string, params: any, signal?: AbortSignal) {
      const text = await executeTraeBash(getSession(), params, signal);
      return { content: [{ type: "text" as const, text }], details: {} };
    },
  };
}

export default function (pi: ExtensionAPI) {
  let session: TraeBashSession | undefined;
  const get = () => (session ??= new TraeBashSession(loadRunConfig()));
  procTag(); // before any command: Pi's own processes and ours carry the same tag
  pi.registerTool(createTraeBashTool(get) as any);
  // close() kills the shell's tree; background commands run in `( ... )` are reparented and outside it, and stop() on a
  // timeout or restart leaves the old shell's commands running (as in the original), so all tagged processes go too.
  pi.on("session_shutdown", async () => { await session?.close(); session = undefined; await killTagged(procTag()); });
}
