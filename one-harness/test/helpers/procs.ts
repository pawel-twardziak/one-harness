// Test helpers for process cleanup: count live processes by their command line, wait, give a test its own tag.
import { randomUUID } from "node:crypto";
import { decodeOutput, PROC_TAG_VAR, spawnShell } from "../../src/core/process.js";

/** Number of msys processes whose command line contains `needle` (Git Bash `ps -ef`). */
export async function countProcs(needle: string): Promise<number> {
  const ps = spawnShell(`ps -ef | grep -F -- '${needle}' | grep -v grep | wc -l`, { cwd: process.cwd(), env: { [PROC_TAG_VAR]: "helper-untagged" } });
  const out: Buffer[] = [];
  ps.stdout!.on("data", (c: Buffer) => out.push(c));
  await new Promise((r) => ps.on("close", r));
  return Number(decodeOutput(Buffer.concat(out)).trim());
}

export async function waitFor(cond: () => Promise<boolean>, timeoutMs = 10_000): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    if (await cond()) return true;
    if (Date.now() > end) return false;
    await new Promise((r) => setTimeout(r, 200));
  }
}

/** A unique process tag for this test, set in process.env as the runner would set it for Pi. */
export function freshTag(): string {
  const tag = `test-${randomUUID().slice(0, 8)}`;
  process.env[PROC_TAG_VAR] = tag;
  return tag;
}

/** A unique number for `sleep N`, so a test can find exactly its own sleep. */
export const uniqueSleep = () => 7_000_000 + Math.floor(Math.random() * 1_000_000);

/** A fake pi that records registered tools and event handlers. */
export function fakePi() {
  const handlers = new Map<string, ((e: unknown, ctx: unknown) => unknown)[]>();
  const tools: { name: string; execute: (...a: unknown[]) => Promise<unknown> }[] = [];
  const pi = {
    registerTool: (t: never) => { tools.push(t); },
    on: (name: string, fn: (e: unknown, ctx: unknown) => unknown) => { handlers.set(name, [...(handlers.get(name) ?? []), fn]); },
  };
  const fire = async (name: string, e: unknown = { type: name, reason: "quit" }) => {
    for (const fn of handlers.get(name) ?? []) await fn(e, {});
  };
  return { pi: pi as never, tools, fire };
}
