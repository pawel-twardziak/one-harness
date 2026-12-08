// Pi extension: the self-managed context mode (Freehand's editable transcript.json).
//
// Source: microsoft/FreeHand (MIT) commit 67dfee3, src/freehand/runtime/agent.py (save_transcript,
// load_transcript_if_edited, status_line, the transcript_revert branch of run_turn). The pure logic is in
// transcript.ts; this file does Pi and file I/O.
//
// Before every model call (`context` hook), in this order:
//   1. if Pi's last message is a failed request (assistant, stopReason "error") and an edit is pending,
//      revert to the last accepted list;
//   2. adopt transcript.json if the model changed it (edits appended to <ctxDir>/edits.jsonl);
//   3. commit: write <ctxDir>/transcript.json with this turn's messages, the notes and the meter line;
//   4. return the binding list (Pi's own list is not changed, so the full history stays in the session file).
// A rejected request ends Pi's run (a non-retryable error is a hard exit), so the revert normally happens in
// `agent_before_settle`: it restores the last accepted list and appends the revert note as a custom message
// with a continuation request, which starts the next model call.
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadRunConfig } from "../core/run-config.js";
import {
  adoptIfEdited, commitTurn, initialState, isApiError, meterInput, modelCalls, projectContext, revertToLastGood,
  type Msg, type TranscriptState,
} from "./transcript.js";

export const NOTE_CUSTOM_TYPE = "one-harness-context-note";

export interface SelfManaged {
  /** The `context` hook body: returns the messages to send. */
  onContext(piMessages: Msg[], contextWindow?: number): Msg[];
  /** After a failed request with a pending edit: revert and return the note to deliver, else undefined. */
  onFailedRun(error: string): string | undefined;
  readonly state: TranscriptState;
}

function errorText(m: Msg | undefined): string {
  const e = m?.errorMessage;
  return typeof e === "string" && e ? e : "Unknown error";
}

export function createSelfManaged(ctxDir: string, now: () => number = Date.now): SelfManaged {
  const file = join(ctxDir, "transcript.json");
  const editsFile = join(ctxDir, "edits.jsonl");
  // Every harness note given to the model, for analysis (the model never sees this file).
  const notesFile = join(ctxDir, "notes.jsonl");
  let lastPi: Msg[] = [];
  const logNote = (note: string) => appendFileSync(notesFile, JSON.stringify({ calls: modelCalls(lastPi), note }) + "\n");
  mkdirSync(ctxDir, { recursive: true });
  let state = initialState(now());

  const write = (bytes: Buffer) => {
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, bytes);
    renameSync(tmp, file);
  };

  return {
    get state() {
      return state;
    },
    onContext(piMessages, contextWindow) {
      lastPi = piMessages;
      // A call with nothing new since the last commit (Pi retrying a failed request, which it drops from its
      // list) gets no second meter line for the same turn.
      const fresh = piMessages.length > state.piLenAtBase;
      const notes: string[] = [];
      if (state.editPending && isApiError(piMessages.at(-1))) {
        const r = revertToLastGood(state, errorText(piMessages.at(-1)));
        state = r.state;
        notes.push(r.note);
      }
      const a = adoptIfEdited(state, existsSync(file) ? readFileSync(file) : null, piMessages);
      state = a.state;
      if (a.note) notes.push(a.note);
      if (a.edit) appendFileSync(editsFile, JSON.stringify(a.edit) + "\n");
      const meter = fresh && modelCalls(piMessages) > 0 ? meterInput(piMessages, { t0: state.t0, now: now(), contextWindow }) : null;
      notes.forEach(logNote);
      const c = commitTurn(state, piMessages, meter, notes);
      write(c.fileBytes);
      state = c.state;
      return projectContext(state, piMessages);
    },
    onFailedRun(error) {
      if (!state.editPending) return undefined;
      const r = revertToLastGood(state, error);
      state = r.state;
      logNote(r.note);
      return r.note;
    },
  };
}

export default function (pi: ExtensionAPI) {
  const cfg = loadRunConfig();
  const sm = createSelfManaged(cfg.ctxDir);

  pi.on("context", (event, ctx) => {
    const messages = sm.onContext(event.messages as unknown as Msg[], ctx.model?.contextWindow || undefined);
    return { messages: messages as unknown as typeof event.messages };
  });

  pi.on("agent_before_settle", (event) => {
    if (event.outcome !== "error") return;
    const msgs = event.context.contextMessages as unknown as Msg[];
    const failed = [...msgs].reverse().find((m) => m.role === "assistant");
    if (!isApiError(failed)) return;
    const note = sm.onFailedRun(errorText(failed));
    if (note === undefined) return;
    return {
      entries: [...event.entries, { type: "custom_message", customType: NOTE_CUSTOM_TYPE, content: note, display: true }],
      continue: true,
    };
  });
}
