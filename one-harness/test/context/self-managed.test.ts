import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSelfManaged } from "../../src/context/self-managed.js";
import { meterLine, type Msg } from "../../src/context/transcript.js";
import { toShellPath } from "../../src/core/paths.js";
import { decodeOutput, spawnShell } from "../../src/core/process.js";

const user = (text: string): Msg => ({ role: "user", content: [{ type: "text", text }], timestamp: 1 });
const usage = { input: 1000, output: 50, cacheRead: 0, cacheWrite: 0, cost: { total: 0.02 } };
const call = (id: string): Msg => ({ role: "assistant", content: [{ type: "toolCall", id, name: "bash", arguments: { command: "cat f" } }], usage, stopReason: "toolUse", timestamp: 2 });
const res = (id: string, text: string): Msg => ({ role: "toolResult", toolCallId: id, toolName: "bash", content: [{ type: "text", text }], isError: false, timestamp: 3 });
const textOf = (m: Msg): string => (m.content as { text: string }[])[0].text;

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "oh sm a b-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function bash(cmd: string): Promise<{ code: number | null; out: string }> {
  const p = spawnShell(cmd, { cwd: dir });
  const chunks: Buffer[] = [];
  p.stdout!.on("data", (c) => chunks.push(c));
  p.stderr!.on("data", (c) => chunks.push(c));
  return new Promise((res) => p.on("close", (code) => res({ code, out: decodeOutput(Buffer.concat(chunks)) })));
}

describe("self-managed extension body", () => {
  it("writes transcript.json at the shell path given in the prompt; an edit made through Git Bash is adopted", async () => {
    let t = 0;
    const sm = createSelfManaged(join(dir, "ctx"), () => t);
    const file = join(dir, "ctx", "transcript.json");
    const shellPath = toShellPath(file);
    expect(shellPath).toMatch(/^\/[a-z]\/.* /);

    // Call 1: the prompt only, no meter.
    const p1 = [user("task")];
    expect(sm.onContext(p1, 200000)).toEqual(p1);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ messages: p1 });

    // Call 2: one tool round; the meter line is appended and persisted.
    t = 90_000;
    const p2 = [...p1, call("a"), res("a", "x".repeat(5000))];
    const sent2 = sm.onContext(p2, 200000);
    expect(sent2.slice(0, 3)).toEqual(p2);
    expect(textOf(sent2[3])).toBe(meterLine({ turn: 1, contextTokens: 1000, contextWindow: 200000, inputTokens: 1000, cachedTokens: 0, outputTokens: 50, costUsd: 0.02, elapsedMin: 1.5 }));

    // The model reads and edits the file with the path from the prompt, in Git Bash (path has spaces).
    const cat = await bash(`wc -c < "${shellPath}"`);
    expect(cat.code, cat.out).toBe(0);
    expect(Number(cat.out.trim())).toBe(readFileSync(file).length);
    const node = toShellPath(process.execPath);
    const edit = await bash(`"${node}" -e "const f=process.argv[1];const fs=require('fs');const d=JSON.parse(fs.readFileSync(f,'utf8'));d.messages=d.messages.filter(m=>m.role!=='toolResult');fs.writeFileSync(f,JSON.stringify(d))" "${file}"`);
    expect(edit.code, edit.out).toBe(0);

    // Call 3: the edit (4 -> 3 items) is adopted, this turn's 2 messages follow, then the note and meter.
    const p3 = [...p2, call("b"), res("b", "ok")];
    const sent3 = sm.onContext(p3, 200000);
    expect(sent3.slice(0, 5)).toEqual([p1[0], p2[1], sent2[3], p3[3], p3[4]]);
    expect(textOf(sent3[5])).toBe("[harness] loaded your edited transcript.json (4 -> 3 items; the 2 items of the current turn were appended after them).");
    expect(textOf(sent3[6])).toMatch(/^\[harness\] turn 2 \| context 1,000 \/ 200,000 tokens/);
    expect(sent3).toHaveLength(7);
    expect(JSON.parse(readFileSync(file, "utf8")).messages).toEqual(sent3);

    const edits = readFileSync(join(dir, "ctx", "edits.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(edits).toHaveLength(1);
    expect(edits[0]).toMatchObject({ turn: 2, itemsBefore: 4, itemsAfter: 3, tokensBefore: 1000 });
    expect(edits[0].tokensAfterEst).toBeLessThan(1000);
    expect(edits[0].bytesAfter).toBeLessThan(edits[0].bytesBefore);
    expect(sm.state.editPending).toBe(true);
  });

  it("a retried request (Pi drops the failed attempt, so nothing is new) gets no second meter line", () => {
    const sm = createSelfManaged(join(dir, "ctx"));
    const p = [user("task"), call("a"), res("a", "x")];
    sm.onContext([p[0]]);
    const first = sm.onContext(p);
    expect(sm.onContext(p)).toEqual(first);
  });

  it("a rejected request after an edit reverts to the last accepted list with a note (run-end path and hook path)", () => {
    const sm = createSelfManaged(join(dir, "ctx"));
    const file = join(dir, "ctx", "transcript.json");
    const p1 = [user("task"), call("a"), res("a", "big")];
    sm.onContext([p1[0]]);
    const sent1 = sm.onContext(p1); // last accepted: task, call, result, meter
    // The model drops everything but the prompt.
    writeFileSync(file, JSON.stringify({ messages: [p1[0]] }));
    const p2 = [...p1, call("b"), res("b", "ok")];
    sm.onContext(p2);
    expect(sm.state.editPending).toBe(true);

    // Pi's run ends with the rejected request: agent_before_settle reverts and gets the note.
    const err = '400 {"type":"error","error":{"type":"invalid_request_error","message":"messages.1: bad"}}';
    const note = sm.onFailedRun(err);
    expect(note).toBe(`[harness] the API rejected your edited transcript (HTTP 400); the last accepted transcript was restored. Error: ${err}`);
    expect(sm.state.editPending).toBe(false);
    expect(sm.onFailedRun(err)).toBeUndefined(); // nothing pending: no second continuation

    // The continuation call: last accepted list + everything Pi has since (the error is skipped by Pi's converter).
    const failed: Msg = { role: "assistant", content: [], stopReason: "error", errorMessage: err, usage: { input: 0, output: 0 }, timestamp: 5 };
    const noteMsg: Msg = { role: "custom", customType: "one-harness-context-note", content: note, display: true, timestamp: 6 };
    const p3 = [...p2, failed, noteMsg];
    const sent3 = sm.onContext(p3);
    expect(sent3.slice(0, sent1.length)).toEqual(sent1);
    expect(sent3.slice(sent1.length, sent1.length + 4)).toEqual([p2[3], p2[4], failed, noteMsg]);
    expect(edits()).toHaveLength(1);

    // Hook path: Pi calls the model again with the failed request as its last message.
    const sm2 = createSelfManaged(join(dir, "ctx2"));
    const file2 = join(dir, "ctx2", "transcript.json");
    sm2.onContext([p1[0]]);
    const good = sm2.onContext(p1);
    writeFileSync(file2, JSON.stringify({ messages: [p1[0]] }));
    sm2.onContext(p2);
    const sent = sm2.onContext([...p2, failed]);
    expect(sent.slice(0, good.length)).toEqual(good);
    expect(sent.map((m) => (m.role === "user" ? textOf(m) : "")).some((t) => t.startsWith("[harness] the API rejected your edited transcript (HTTP 400)"))).toBe(true);
    expect(existsSync(join(dir, "ctx2", "edits.jsonl"))).toBe(true);

    function edits(): unknown[] {
      return readFileSync(join(dir, "ctx", "edits.jsonl"), "utf8").trim().split("\n");
    }
  });
});
