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
