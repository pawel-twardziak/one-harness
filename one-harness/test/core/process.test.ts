import { describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { decodeOutput, spawnShell, killTree } from "../../src/core/process.js";

describe("decodeOutput", () => {
  it("replaces invalid bytes", () => {
    expect(decodeOutput(Buffer.from([0x68, 0xff, 0x69]))).toBe("h\uFFFDi");
  });
});

describe("spawnShell", () => {
  it("runs pwd in a cwd with a space and reports /c/ path", async () => {
    const base = mkdtempSync(join(process.cwd(), "runs-test-"));
    const cwd = join(base, "a b");
    mkdirSync(cwd);
    const child = spawnShell("pwd", { cwd });
    const chunks: Buffer[] = [];
    child.stdout!.on("data", (c) => chunks.push(c));
    await new Promise((r) => child.on("close", r));
    const out = decodeOutput(Buffer.concat(chunks)).trim();
    expect(out).toMatch(/^\/[a-z]\/.* .*$/i);
    expect(out.endsWith("/a b")).toBe(true);
    rmSync(base, { recursive: true, force: true });
  });

  it("killTree kills the shell and its descendants in under 5 s", async () => {
    const child = spawnShell("sleep 37 & sleep 37; wait", { cwd: process.cwd() });
    await new Promise((r) => setTimeout(r, 1500));
    const t0 = Date.now();
    const closed = new Promise((r) => child.on("exit", r));
    await killTree(child.pid!);
    await closed;
    expect(Date.now() - t0).toBeLessThan(5000);
    const ps = spawnShell("ps | grep -c 'sleep 37' || true", { cwd: process.cwd() });
    const chunks: Buffer[] = [];
    ps.stdout!.on("data", (c) => chunks.push(c));
    await new Promise((r) => ps.on("close", r));
    expect(decodeOutput(Buffer.concat(chunks)).trim()).toBe("0");
  });
});
