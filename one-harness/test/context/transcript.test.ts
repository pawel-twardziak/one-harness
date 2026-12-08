import { describe, expect, it } from "vitest";
import {
  adoptIfEdited, commitTurn, estimateTokens, initialState, meterInput, meterLine, projectContext, revertToLastGood,
  serializeTranscript, sha, type Msg, type TranscriptState,
} from "../../src/context/transcript.js";

const user = (text: string): Msg => ({ role: "user", content: [{ type: "text", text }], timestamp: 1 });
const assistant = (text: string, usage = { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, cost: { total: 0.01 } }, stopReason = "toolUse"): Msg => ({
  role: "assistant", content: [{ type: "toolCall", id: `c-${text}`, name: "bash", arguments: { command: text } }],
  usage, stopReason, timestamp: 2,
});
const result = (text: string): Msg => ({ role: "toolResult", toolCallId: `c-${text}`, toolName: "bash", content: [{ type: "text", text }], isError: false, timestamp: 3 });
const errorMsg = (msg: string): Msg => ({ role: "assistant", content: [], stopReason: "error", errorMessage: msg, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, timestamp: 4 });

const text = (m: Msg): string => ((m.content as { text: string }[])[0]).text;
const fileOf = (s: TranscriptState) => serializeTranscript(s.base);

/** A state committed after pi messages `pi` (no meter). */
function committed(pi: Msg[]): TranscriptState {
  return commitTurn(initialState(0), pi, null).state;
}

describe("meterLine (Freehand status_line format)", () => {
  const m = { turn: 3, contextTokens: 12345, inputTokens: 50000, cachedTokens: 40000, outputTokens: 2000, costUsd: 0.1234, elapsedMin: 1.26 };
  it("formats turn, context, totals, cost and elapsed minutes", () => {
    expect(meterLine(m)).toBe("[harness] turn 3 | context 12,345 tokens | total in 50,000 (cached 40,000) out 2,000 | $0.12 | 1.3 min elapsed");
  });
  it("shows the context window when known", () => {
    expect(meterLine({ ...m, contextWindow: 200000 })).toContain("context 12,345 / 200,000 tokens");
  });
  it("has no cost segment without costUsd", () => {
    const line = meterLine({ ...m, costUsd: undefined });
    expect(line).not.toContain("$");
    expect(line).toBe("[harness] turn 3 | context 12,345 tokens | total in 50,000 (cached 40,000) out 2,000 | 1.3 min elapsed");
  });
});

describe("meterInput (from Pi usage)", () => {
  it("sums input+cache as total in, cacheRead as cached, takes the last request's input as context", () => {
    const pi = [
      user("task"),
      assistant("a", { input: 100, output: 10, cacheRead: 0, cacheWrite: 50, cost: { total: 0.5 } }),
      result("a"),
      assistant("b", { input: 20, output: 5, cacheRead: 150, cacheWrite: 30, cost: { total: 0.25 } }),
      result("b"),
      errorMsg("400 bad"),
    ];
    expect(meterInput(pi, { t0: 0, now: 90_000, contextWindow: 1000 })).toEqual({
      turn: 3, contextTokens: 200, contextWindow: 1000, inputTokens: 350, cachedTokens: 150, outputTokens: 15, costUsd: 0.75, elapsedMin: 1.5,
    });
  });
});

describe("adoptIfEdited", () => {
  const six = [user("task"), assistant("1"), result("1"), assistant("2"), result("2"), user("meter")];
  it("an unchanged file changes nothing", () => {
    const s = committed(six);
    const r = adoptIfEdited(s, fileOf(s), six);
    expect(r.state).toBe(s);
    expect(r.note).toBeUndefined();
    expect(r.edit).toBeUndefined();
  });

  it("a missing file changes nothing", () => {
    const s = committed(six);
    expect(adoptIfEdited(s, null, six).state).toBe(s);
  });

  it("a valid edit (6 -> 4 items) is adopted and the 2 new Pi messages are appended after it", () => {
    const s = committed(six);
    const edited = [six[0], six[1], six[3], six[5]];
    const bytes = serializeTranscript(edited);
    const pi = [...six, assistant("3", { input: 1000, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } }), result("3")];
    const r = adoptIfEdited(s, bytes, pi);
    expect(projectContext(r.state, pi)).toEqual([...edited, pi[6], pi[7]]);
    expect(r.note).toBe("[harness] loaded your edited transcript.json (6 -> 4 items; the 2 items of the current turn were appended after them).");
    expect(r.edit).toMatchObject({ turn: 3, itemsBefore: 6, itemsAfter: 4, bytesBefore: fileOf(s).length, bytesAfter: bytes.length, tokensBefore: 1000 });
    expect(r.edit!.tokensAfterEst).toBe(estimateTokens(1000, six, edited));
    expect(r.edit!.tokensAfterEst).toBeLessThan(1000);
    expect(r.state.editPending).toBe(true);
    expect(r.state.fileSha).toBe(sha(bytes));
    expect(r.state.lastGood).toEqual(s.lastGood);
  });

  it("without new Pi messages the note has no current-turn part; a bare list is accepted too", () => {
    const s = committed(six);
    const r = adoptIfEdited(s, Buffer.from(JSON.stringify(six.slice(0, 3))), six);
    expect(r.note).toBe("[harness] loaded your edited transcript.json (6 -> 3 items).");
    expect(projectContext(r.state, six)).toEqual(six.slice(0, 3));
  });

  it("broken JSON keeps the previous transcript and reports the error", () => {
    const s = committed(six);
    const r = adoptIfEdited(s, Buffer.from('{"messages": [ {"role": '), six);
    expect(r.note).toMatch(/^\[harness\] transcript\.json was edited but could not be loaded \(.+\); the previous transcript is used\.$/);
    expect(r.edit).toBeUndefined();
    expect(r.state.base).toEqual(s.base);
    expect(r.state.piLenAtBase).toBe(s.piLenAtBase);
    expect(r.state.editPending).toBe(false);
    expect(projectContext(r.state, six)).toEqual(six);
  });

  it("valid JSON of the wrong shape is rejected with the expected shape", () => {
    const s = committed(six);
    const r = adoptIfEdited(s, Buffer.from('{"messages": [1, 2]}'), six);
    expect(r.note).toBe('[harness] transcript.json was edited but could not be loaded (expected {"messages": [ {...}, ... ]}); the previous transcript is used.');
    expect(r.state.base).toEqual(s.base);
  });
});

describe("revertToLastGood", () => {
  it("restores lastGood and returns a note with the error", () => {
    const pi = [user("task"), assistant("1"), result("1")];
    const s0 = committed(pi);
    const adopted = adoptIfEdited(s0, serializeTranscript([pi[0]]), pi).state;
    const sent = commitTurn(adopted, pi, null).state;
    const piErr = [...pi, errorMsg('400 {"type":"error","error":{"type":"invalid_request_error","message":"bad thinking"}}')];
    const r = revertToLastGood(sent, (piErr[3] as { errorMessage: string }).errorMessage, piErr.length);
    expect(r.state.base).toEqual(s0.lastGood.base);
    // Freehand restores last_good only: Pi's messages up to and including the failed request are skipped.
    expect(r.state.piLenAtBase).toBe(4);
    expect(r.state.editPending).toBe(false);
    expect(projectContext(r.state, piErr)).toEqual(s0.lastGood.base);
    expect(projectContext(r.state, [...piErr, user("note")])).toEqual([...s0.lastGood.base, user("note")]);
    expect(r.note).toBe('[harness] the API rejected your edited transcript (HTTP 400); the last accepted transcript was restored. Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"bad thinking"}}');
  });

  it("an error without an HTTP status is reported as stream validation, cut at 1500 characters", () => {
    const r = revertToLastGood(committed([user("t")]), "x".repeat(2000), 1);
    expect(r.note).toBe(`[harness] the API rejected your edited transcript (stream validation); the last accepted transcript was restored. Error: ${"x".repeat(1500)}`);
  });
});

describe("commitTurn", () => {
  const meter = { turn: 1, contextTokens: 100, inputTokens: 100, cachedTokens: 0, outputTokens: 10, costUsd: 0.01, elapsedMin: 0.1 };

  it('writes {"messages": [...]} with the meter line as the last user message, updates fileSha and piLenAtBase', () => {
    const pi = [user("task"), assistant("1"), result("1")];
    const r = commitTurn(committed(pi.slice(0, 1)), pi, meter);
    const data = JSON.parse(r.fileBytes.toString("utf8")) as { messages: Msg[] };
    expect(Object.keys(data)).toEqual(["messages"]);
    expect(data.messages.slice(0, 3)).toEqual(pi);
    const last = data.messages[3];
    expect(last.role).toBe("user");
    expect(text(last)).toBe(meterLine(meter));
    expect(r.state.fileSha).toBe(sha(r.fileBytes));
    expect(r.state.piLenAtBase).toBe(3);
    expect(r.state.turn).toBe(1);
    expect(projectContext(r.state, pi)).toEqual(data.messages);
  });

  it("puts notes (one message) before the meter line", () => {
    const pi = [user("task"), assistant("1"), result("1")];
    const r = commitTurn(committed(pi.slice(0, 1)), pi, meter, ["[harness] a", "[harness] b"]);
    const msgs = (JSON.parse(r.fileBytes.toString("utf8")) as { messages: Msg[] }).messages;
    expect(msgs.map(text).slice(-2)).toEqual(["[harness] a\n[harness] b", meterLine(meter)]);
  });

  it("without a meter (first call) writes just the projection", () => {
    const r = commitTurn(initialState(0), [user("task")], null);
    expect(r.fileBytes.toString("utf8")).toBe(JSON.stringify({ messages: [user("task")] }, null, 1) + "\n");
    expect(r.state.lastGood).toEqual({ base: [user("task")], piLenAtBase: 1 });
  });

  it("lastGood moves only at the next commit after the edit was sent without an API error", () => {
    const pi1 = [user("task"), assistant("1"), result("1")];
    const s1 = commitTurn(committed(pi1.slice(0, 1)), pi1, meter).state;
    expect(s1.lastGood.piLenAtBase).toBe(3);
    // The model edits the file during turn 2.
    const pi2 = [...pi1, assistant("2"), result("2")];
    const adopted = adoptIfEdited(s1, serializeTranscript([pi1[0]]), pi2).state;
    const s2 = commitTurn(adopted, pi2, meter).state;
    expect(s2.editPending).toBe(true);
    expect(s2.lastGood).toEqual(s1.lastGood);
    // The request with the edit failed: still not good.
    const pi3err = [...pi2, errorMsg("400 x")];
    expect(commitTurn(s2, pi3err, meter).state.lastGood).toEqual(s1.lastGood);
    // The request with the edit succeeded: the next commit makes it the last good one.
    const pi3 = [...pi2, assistant("3"), result("3")];
    const s3 = commitTurn(s2, pi3, meter).state;
    expect(s3.editPending).toBe(false);
    expect(s3.lastGood).toEqual({ base: s3.base, piLenAtBase: 7 });
    expect(s3.lastGood.base.slice(0, 1)).toEqual([pi1[0]]);
  });
});

describe("estimateTokens (Freehand estimate_tokens)", () => {
  it("scales the text part by JSON size and counts images at 1500 tokens", () => {
    const before = [user("a".repeat(1000))];
    const after = [user("a".repeat(100))];
    const est = estimateTokens(2000, before, after);
    const b = JSON.stringify(before).length, a = JSON.stringify(after).length;
    expect(est).toBe(Math.round((2000 * a) / b));
    const img = { role: "user", content: [{ type: "image", data: "x".repeat(100000), mimeType: "image/png" }] };
    // The text part of the context (2000 tokens, no images before) scaled by size, plus one image.
    expect(estimateTokens(2000, before, [img])).toBe(Math.round((2000 * JSON.stringify([{ role: "user", content: [{ type: "image" }] }]).length) / b + 1500));
    expect(estimateTokens(0, before, after)).toBeNull();
  });
});
