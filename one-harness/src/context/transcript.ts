// Pure logic of the self-managed context mode: the binding message list, adoption of an edited
// transcript.json, the revert to the last accepted list and the per-turn meter line.
//
// Source: microsoft/FreeHand (MIT) commit 67dfee3, src/freehand/runtime/agent.py: write_json (340-345),
// text_size/estimate_tokens (390-406, 409-418, IMAGE_TOKENS_EST 387), flush_notes (957-960),
// save_transcript (995-1004), load_transcript_if_edited (1006-1047), status_line (1590-1596) and the
// transcript_revert branch of run_turn (1727-1737). Note and meter texts are Freehand's; the file holds
// Pi messages under "messages" instead of provider-native items under "items".
import { createHash } from "node:crypto";

/** A Pi message (user, assistant, toolResult, custom, ...), kept as the JSON object Pi gives us. */
export type Msg = Record<string, unknown>;

export interface TranscriptState {
  /** The binding list as of the last commit (or adoption/revert); equals transcript.json after a commit. */
  base: Msg[];
  /** How many of Pi's messages `base` already accounts for; later Pi messages are appended after it. */
  piLenAtBase: number;
  /** sha256 of the transcript.json bytes we last wrote (or last read, after a failed or done adoption). */
  fileSha: string;
  /** The last list that holds no edit still unconfirmed by the API (Freehand's transcript.last_good.json). */
  lastGood: { base: Msg[]; piLenAtBase: number };
  /** An adopted edit has not yet been accepted by the API. */
  editPending: boolean;
  /** Turn number of the last meter line. */
  turn: number;
  /** Start of the run (ms since epoch), for the elapsed time. */
  t0: number;
}

export interface MeterInput {
  turn: number;
  contextTokens: number;
  contextWindow?: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  costUsd?: number;
  elapsedMin: number;
}

export interface EditRecord {
  turn: number;
  itemsBefore: number;
  itemsAfter: number;
  bytesBefore: number;
  bytesAfter: number;
  tokensBefore: number;
  /** Freehand's estimate of the edited context; 0 when no request has reported its input yet. */
  tokensAfterEst: number;
}

/** agent.py IMAGE_TOKENS_EST: a rough per-image figure for the estimate. */
export const IMAGE_TOKENS_EST = 1500;
const IMAGE_TYPES = new Set(["input_image", "image", "image_url"]);

export function initialState(t0: number): TranscriptState {
  return { base: [], piLenAtBase: 0, fileSha: "", lastGood: { base: [], piLenAtBase: 0 }, editPending: false, turn: 0, t0 };
}

/** write_json: indent 1, non-ASCII kept, trailing newline. */
export function serializeTranscript(messages: Msg[]): Buffer {
  return Buffer.from(JSON.stringify({ messages }, null, 1) + "\n", "utf8");
}

export function sha(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

/** The list sent to the model: the binding list plus the Pi messages added since it was set. */
export function projectContext(s: TranscriptState, piMessages: Msg[]): Msg[] {
  return [...s.base, ...piMessages.slice(s.piLenAtBase)];
}

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const rec = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {});

export function isAssistant(m: Msg | undefined): boolean {
  return m?.role === "assistant";
}

/** Pi's record of a failed request: an assistant message with stopReason "error" (errorMessage holds the text). */
export function isApiError(m: Msg | undefined): boolean {
  return isAssistant(m) && m!.stopReason === "error";
}

function contextOf(m: Msg): number {
  const u = rec(m.usage);
  return num(u.input) + num(u.cacheRead) + num(u.cacheWrite);
}

/** Input size (incl. cache reads and writes) of the last request that reported usage; 0 if none did. */
export function lastContextTokens(piMessages: Msg[]): number {
  for (let i = piMessages.length - 1; i >= 0; i--) {
    const m = piMessages[i];
    if (isAssistant(m) && contextOf(m) > 0) return contextOf(m);
  }
  return 0;
}

/** Number of model calls so far (assistant messages in Pi's list). */
export function modelCalls(piMessages: Msg[]): number {
  return piMessages.filter(isAssistant).length;
}

/**
 * Meter values from the usage of Pi's assistant messages. Pi's `input` excludes cache reads and writes,
 * so "total in" (Freehand's input_tokens, which includes cached input) is input + cacheRead + cacheWrite.
 * The cost is shown when Pi reports one (usage.cost) on any message.
 */
export function meterInput(piMessages: Msg[], o: { t0: number; now: number; contextWindow?: number }): MeterInput {
  let inputTokens = 0, cachedTokens = 0, outputTokens = 0, cost = 0, costKnown = false;
  for (const m of piMessages) {
    if (!isAssistant(m)) continue;
    const u = rec(m.usage);
    inputTokens += contextOf(m);
    cachedTokens += num(u.cacheRead);
    outputTokens += num(u.output);
    if (typeof u.cost === "object" && u.cost !== null) {
      costKnown = true;
      cost += num(rec(u.cost).total);
    }
  }
  return {
    turn: modelCalls(piMessages),
    contextTokens: lastContextTokens(piMessages),
    ...(o.contextWindow ? { contextWindow: o.contextWindow } : {}),
    inputTokens, cachedTokens, outputTokens,
    ...(costKnown ? { costUsd: cost } : {}),
    elapsedMin: (o.now - o.t0) / 60000,
  };
}

const thousands = (n: number): string => String(Math.trunc(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");

/** status_line: `[harness] turn N | context X[ / W] tokens | total in Y (cached Z) out O[ | $C] | M min elapsed`. */
export function meterLine(m: MeterInput): string {
  const cost = m.costUsd !== undefined ? ` | $${m.costUsd.toFixed(2)}` : "";
  const window = m.contextWindow ? ` / ${thousands(m.contextWindow)}` : "";
  return `[harness] turn ${m.turn} | context ${thousands(m.contextTokens)}${window} tokens | total in ${thousands(m.inputTokens)} `
    + `(cached ${thousands(m.cachedTokens)}) out ${thousands(m.outputTokens)}${cost} | `
    + `${m.elapsedMin.toFixed(1)} min elapsed`;
}

/** text_size: (JSON characters with image parts reduced to their type, number of images). */
function textSize(value: unknown): [number, number] {
  let images = 0;
  const strip = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(strip);
    if (typeof v === "object" && v !== null) {
      const o = v as Record<string, unknown>;
      if (typeof o.type === "string" && IMAGE_TYPES.has(o.type)) {
        images++;
        return { type: o.type };
      }
      return Object.fromEntries(Object.entries(o).map(([k, x]) => [k, strip(x)]));
    }
    return v;
  };
  return [JSON.stringify(strip(value)).length, images];
}

/** estimate_tokens: the context after an edit from the context before it (t0 tokens); null when unknown. */
export function estimateTokens(t0: number, before: Msg[], after: Msg[]): number | null {
  const [b, bi] = textSize(before);
  const [a, ai] = textSize(after);
  if (!t0 || !b) return null;
  const text = Math.max(t0 - bi * IMAGE_TOKENS_EST, 0);
  return Math.round((text * a) / b + ai * IMAGE_TOKENS_EST);
}

const SHAPE_ERROR = 'expected {"messages": [ {...}, ... ]}';

function parseTranscript(bytes: Buffer): Msg[] {
  const data: unknown = JSON.parse(bytes.toString("utf8"));
  const items = Array.isArray(data) ? data : rec(data).messages;
  if (!Array.isArray(items) || !items.every((i) => typeof i === "object" && i !== null && !Array.isArray(i))) {
    throw new Error(SHAPE_ERROR);
  }
  return items as Msg[];
}

/**
 * load_transcript_if_edited: when transcript.json differs from what was last written and parses, it
 * becomes the binding list, with the Pi messages added since the last write (this turn's model output
 * and tool results) kept after it. Those messages are folded into `base`, so `piLenAtBase` moves to the
 * current end of Pi's list. A file that does not parse leaves the list as it was.
 */
export function adoptIfEdited(
  s: TranscriptState,
  fileBytes: Buffer | null,
  piMessages: Msg[],
): { state: TranscriptState; note?: string; edit?: EditRecord } {
  if (fileBytes === null) return { state: s };
  const fileSha = sha(fileBytes);
  if (fileSha === s.fileSha) return { state: s };
  let items: Msg[];
  try {
    items = parseTranscript(fileBytes);
  } catch (e) {
    const exc = e instanceof Error ? e.message : String(e);
    return {
      state: { ...s, fileSha },
      note: `[harness] transcript.json was edited but could not be loaded (${exc}); the previous transcript is used.`,
    };
  }
  const tail = piMessages.slice(s.piLenAtBase);
  const before = s.base.length;
  const kept = tail.length ? `; the ${tail.length} items of the current turn were appended after them` : "";
  const tokensBefore = lastContextTokens(piMessages);
  const edit: EditRecord = {
    turn: modelCalls(piMessages),
    itemsBefore: before,
    itemsAfter: items.length,
    bytesBefore: serializeTranscript(s.base).length,
    bytesAfter: fileBytes.length,
    tokensBefore,
    tokensAfterEst: estimateTokens(tokensBefore, s.base, items) ?? 0,
  };
  return {
    state: { ...s, base: [...items, ...tail], piLenAtBase: piMessages.length, fileSha, editPending: true },
    note: `[harness] loaded your edited transcript.json (${before} -> ${items.length} items${kept}).`,
    edit,
  };
}

const userText = (text: string): Msg => ({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });

/**
 * save_transcript after a turn: the projection, then the harness notes (one message, as flush_notes)
 * and the meter line, becomes the binding list and the file content. A pending edit counts as accepted
 * once Pi's list holds a successful model response made after the edit was committed; until then
 * lastGood stays where it was.
 */
export function commitTurn(
  s: TranscriptState,
  piMessages: Msg[],
  meter: MeterInput | null,
  notes: string[] = [],
): { state: TranscriptState; fileBytes: Buffer } {
  const accepted = piMessages.slice(s.piLenAtBase).some((m) => isAssistant(m) && m.stopReason !== "error" && m.stopReason !== "aborted");
  const editPending = s.editPending && !accepted;
  const base = projectContext(s, piMessages);
  if (notes.length) base.push(userText(notes.join("\n")));
  if (meter) base.push(userText(meterLine(meter)));
  const fileBytes = serializeTranscript(base);
  const piLenAtBase = piMessages.length;
  return {
    state: {
      ...s, base, piLenAtBase, fileSha: sha(fileBytes), editPending, turn: meter?.turn ?? s.turn,
      lastGood: editPending ? s.lastGood : { base, piLenAtBase },
    },
    fileBytes,
  };
}

/** HTTP status at the start of Pi's error text ("400 {...}") or after "HTTP"/"status". */
function httpStatus(error: string): number | undefined {
  const m = /^\s*(\d{3})\b/.exec(error) ?? /\b(?:HTTP|status(?: code)?)[:\s]+(\d{3})\b/i.exec(error);
  return m ? Number(m[1]) : undefined;
}

/**
 * The transcript_revert branch of run_turn (`items = last_good["items"]`): back to the last accepted list, with
 * the API's error. Pi's messages up to and including the failed request (`piLenThroughFailed` of them: the
 * edit turn's call and result, the failed attempt) are skipped, so the next call sends last_good and then
 * only what Pi adds after the failure (the note).
 */
export function revertToLastGood(s: TranscriptState, error: string, piLenThroughFailed: number): { state: TranscriptState; note: string } {
  const status = httpStatus(error);
  const reason = status !== undefined ? `HTTP ${status}` : "stream validation";
  return {
    state: { ...s, base: s.lastGood.base, piLenAtBase: piLenThroughFailed, editPending: false },
    note: `[harness] the API rejected your edited transcript (${reason}); the last accepted transcript was restored. Error: ${error.slice(0, 1500)}`,
  };
}
