# Pi 1.8.0 API notes (verified by `test/integration/pi-api.itest.ts`)

Probe: Pi 1.8.0 from `node_modules`, run through `process.execPath` on the `bin.pi` path from its
`package.json` (`dist/bundle/cli.js`), against Ollama `gemma4:12b`, with the flags
`--mode json --no-extensions --no-skills --no-prompt-templates --no-context-files --no-mcp --no-builtin-tools -e <ext>`.
Facts below marked (observed) came from real JSONL output; (docs) from the 1.8.0 docs/types and were not exercised.

## Confirmed behaviour

- `-e <file>` loads an extension even with `--no-extensions` (observed). A `.ts` extension is loaded directly; it can import `typebox` and `@earendil-works/pi-coding-agent` types from the project's `node_modules`.
- `pi.registerProvider("ollama-local", { baseUrl: "http://localhost:11434/v1", apiKey: "ollama", api: "openai-completions", models: [...] })` called in the factory makes `--provider ollama-local --model gemma4:12b` resolvable (observed). Nothing is written to `~/.pi/agent/`.
- `pi.registerTool({ name: "bash", ... })` works with `--no-builtin-tools`; the model sees and calls it, and its `execute` result is what the model receives (observed). Whether it also replaces the built-in `bash` when built-in tools are enabled is documented but was not probed.
- `context` hook fires before every LLM call (2 calls for a one-tool-call run, 2 `turn_end`) (observed).
- The messages returned from `context` are sent to the model but are NOT persisted: the session JSONL contains one `user` message and no `[probe] marker` message (observed). The model did read the marker (it quoted it in its reasoning).
- `session_before_compact` did not fire (no compaction occurred in the short probe). Per docs: `event` carries `preparation, branchEntries, customInstructions, reason ("manual" | "threshold" | "overflow"), willRetry, signal`; returning `{ cancel: true }` cancels (docs, not exercised).
- Use `--session-dir <dir>` to keep session files out of `~/.pi/agent/sessions`.

## `event.messages` in `context`

Conversation without system messages, as a deep copy (observed): call 1 had 1 message (the user prompt); call 2 had 3
(user, assistant with toolCall, toolResult). The system prompt (`--system-prompt` text) and tool declarations are not in it; when the handler returns a
changed list Pi re-adds the head system message itself (docs). The marker appended by the handler in call 1 was not
present in call 2's `event.messages`.

## Message shapes (observed)

```jsonc
// user (content may also be a plain string per types)
{ "role": "user", "content": [{ "type": "text", "text": "..." }], "timestamp": 1796725452945 }

// assistant
{ "role": "assistant",
  "content": [ { "type": "thinking", "thinking": "...", "thinkingSignature": "reasoning" },
               { "type": "toolCall", "id": "call_x9ejyuch", "name": "bash", "arguments": { "command": "echo hi" } },
               { "type": "text", "text": "DONE" } ],
  "api": "openai-completions", "provider": "ollama-local", "model": "gemma4:12b",
  "usage": { "input": 123, "output": 90, "cacheRead": 0, "cacheWrite": 0, "reasoning": 0, "totalTokens": 213,
             "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "total": 0, "totalFromProvider": false } },
  "stopReason": "toolUse",            // "stop" for the final message; "pending" on message_start
  "rawStopReason": "tool_calls", "responseId": "...", "durationMs": 9005, "thinkingLevel": "off", "timestamp": 1796725452967 }

// toolResult
{ "role": "toolResult", "toolCallId": "call_x9ejyuch", "toolName": "bash",
  "content": [{ "type": "text", "text": "PROBE_BASH_OK" }], "details": {}, "isError": false, "durationMs": 0, "timestamp": 1796725461975 }

// system (appears in JSONL events and the session file, NOT in context event.messages)
{ "role": "system", "content": "", "sections": { "preamble": "<--system-prompt text>", "cwd": "<cwd>\n...\n</cwd>" },
  "toolsAdded": [{ "name": "bash", "description": "...", "parameters": { ...JSON schema } }], "timestamp": ... }
```

Note: the system message has `content: ""` and stores the prompt in `sections.preamble` (a `<cwd>` section is added by Pi
after the prompt). Thinking blocks appear even with `thinkingLevel: "off"` for this model.

## `message_end` usage and cost (observed)

`message_end.message.usage` on assistant messages: `input`, `output`, `cacheRead`, `cacheWrite`, `reasoning` (absent on
the `message_start` placeholder), `totalTokens`, and `cost: { input, output, cacheRead, cacheWrite, total, totalFromProvider }`.
Ollama reports cost 0. `message_start` carries zeroed usage and `stopReason: "pending"`; only `message_end` (and `turn_end`,
which has the same `message`) has the real numbers. Per-message `durationMs` is on the assistant and toolResult messages.

## JSON event stream (observed)

Order for one tool call: `session`, `agent_start`, `turn_start`, `message_start/end` (system), `message_start/end` (user),
`message_start`, `message_update`*, `message_end` (assistant), `tool_execution_start`, `tool_execution_end`,
`message_start/end` (toolResult), `turn_end`, `turn_start`, assistant message, `turn_end`, `agent_end`, `agent_settled`.

```jsonc
{ "type": "tool_execution_start", "toolCallId": "call_x9ejyuch", "toolName": "bash", "args": { "command": "echo hi" } }
{ "type": "tool_execution_end", "toolCallId": "call_x9ejyuch", "toolName": "bash",
  "result": { "content": [{ "type": "text", "text": "PROBE_BASH_OK" }], "details": {} }, "isError": false, "durationMs": 0 }
{ "type": "turn_end", "message": { /* the assistant message, with usage */ }, "toolResults": [...]? }  // toolResults not checked
{ "type": "agent_end", "messages": [ /* system, user, assistant, toolResult, assistant */ ] }
```

`tool_execution_end.result` is `{ content, details }` (the tool's return value), with `isError` and `durationMs` at the event level.

## Image content part in a Pi user message (types, `@earendil-works/pi-ai` types.d.ts; not exercised)

```ts
UserMessage { role: "user"; content: string | (TextContent | ImageContent)[]; timestamp: number }
ImageContent { type: "image"; data: string /* base64, no data: prefix */; mimeType: string /* e.g. "image/png" */ }
```

## Differences from the plan / things to know

- No assertion failed against Pi's behaviour. One test assertion was adapted: the original "marker string absent from the session file" is a false positive because the model's own reasoning text quotes `[probe] marker`; the test now checks that no `user` or `toolResult` message entry contains it and that there is exactly one `user` message.
- `npm run test:integration` uses a second config, `vitest.integration.config.ts` (10 min timeout, only `*.itest.ts`); `vitest.config.ts` excludes `*.itest.ts` so `npm test` never calls a model.

## Self-managed context mode (Task 9, observed 2026-12-08 with `anthropic/claude-sonnet-5`, OAuth)

- **What the `context` hook returns is what the provider gets.** `src/context/self-managed.ts` returns its own list
  (transcript.json contents + Pi messages added since the last write) on every call; the run continues normally,
  `usage` keeps coming, and Pi's own list (and the session JSONL) stays the unedited history.
- **Failed request detection.** A rejected request appears in Pi's messages as an assistant message with
  `stopReason: "error"` and the text in `errorMessage` (Anthropic: `"<status> {json body}"`). Retryable errors
  (`isRetryableAssistantError`: overloaded, 429, 5xx, network...) are retried by Pi, which omits the failed message
  from the projected context (`_omitRecoveryAttempt`), so the next `context` call sees the list as before the attempt.
  A non-retryable error (e.g. HTTP 400) is a hard exit: Pi does not call the model again, `agent_end` and then
  `agent_before_settle` fire with `outcome: "error"`. In `--mode json` Pi still exits with code 0 (only text mode sets
  exit 1), so the runner (`lastRequestFailed` in `run.ts`) classifies a run whose final assistant message has
  `stopReason: "error"` as `pi_error`; an error followed by more model calls (the self-managed revert) does not count.
- **Continuing after a rejected edit.** `agent_before_settle` may return
  `{ entries: [...event.entries, { type: "custom_message", customType, content, display }], continue: true }`.
  `continue: true` alone is refused there when the last LLM message is the (error) assistant message
  (`canContinue` needs a final non-assistant message); the custom message (sent as user text) satisfies it, and
  `session.prompt()` runs another agent run inside the same `pi --mode json` invocation. The self-managed extension
  uses this to deliver Freehand's revert note. (Code path read in `agent-session.js`; the live runs below never
  needed it.)
- **Pi's converter skips failed assistant messages** (`transformMessages`: `stopReason` `error`/`aborted` are dropped)
  and inserts `"No result provided"` results for tool calls whose results were deleted, so an edit that removes
  tool results does not by itself make the request invalid.
- **Thinking blocks and edits (spec risk "Edycja transcriptu a bloki thinking").** With `--thinking high` the model
  replaced the text of five earlier `toolResult` messages (19.7k chars each) with one-line placeholders, leaving
  every assistant message and its signed thinking block (`thinkingSignature`) unchanged. Anthropic accepted the
  edited transcript (the next request ended with `stopReason: "stop"`, no error). So a changed prefix before signed
  thinking blocks was not rejected. Not observed: an edit that removes or changes assistant messages carrying
  thinking blocks (Freehand issue #334); that case would go through the revert path above.
- **Image part.** A user message `{"role": "user", "content": [{"type": "image", "data": "<base64>", "mimeType": "image/png"}]}`
  (the `{image_part}` shape from the prompt) added by the model to transcript.json was adopted and the following
  three requests, which carried it, were accepted (no error). Pi's Anthropic converter sends it as an image block
  (`convertImageBlock`; the model lists `images: yes`; `images.blockImages` is not set). The model (16x16 red PNG)
  did not state the colour before the 12-turn limit: it doubted it had received the image, because the image sat
  before its own last call in the history (mid-turn edits are placed before the current turn's messages, as in
  Freehand). Acceptance by the API is confirmed; the model's perception of the image was not.
- **Paths.** The prompt's `/c/...` transcript path works in Git Bash (`cat`, `wc`, redirections), but Windows-native
  `python`/`node` launched from bash do not resolve `/c/...` inside their own code; the models needed 2-6 turns to
  switch to `C:/...` paths or pass the path as an argument.

## Model weaknesses seen in smoke runs (Task 14, 2026-12-08)

These are model behaviour, not harness bugs; the traced events show the harness did what the tool schema said.
Smoke task, `ollama-local/gemma4:12b`, one run per variant (`scenarios/smoke-all.yaml`).

| Variant | Model | Reason |
| --- | --- | --- |
| ms-bashonly (check fail, completed after 12 calls) | gemma4:12b | Sent `"restart": true` on every `bash` call. Trae's schema makes `restart` required and nullable and `restart` wins over `command`, so every call returned "tool has been restarted." and no command ran. The model then guessed the contents of the files and never wrote `sum.txt`. |
| ms-scratchpad (check fail, max_turns 30) | gemma4:12b | Same `restart: true` on every `bash` call. It never called `scratchpad`. |
| ms-atomic (check fail, max_turns 30) | gemma4:12b | Same `restart: true` on the `bash` calls (17 of 30 calls); the atomic tools it used (`view_tool`, `file_create_tool`) ran, but it kept trying to run a script it wrote through the restarting `bash`. |
| ms-hypotrack, ms-nlsearch (check pass) | gemma4:12b | Passed, but never called `hypotheses_tracking` or `find_code_context` (all calls were `bash`), so these runs exercise the prompt and bash only. Gemma rarely calls these optional tools. |

ms-python, one-tool, one-tool-media, bash-only, pi-default and freehand passed `check` with the same model. The two
Anthropic cells in `matrix-2x2.yaml` (`bash-only`, `freehand`) and a `one-tool` run with `context: self-managed`
(`scenarios/self-managed-cloud.yaml`) on `anthropic/claude-sonnet-5` all passed; the last made no transcript edit
(no `ctx/edits.jsonl`), the edit paths were exercised in Task 9.
