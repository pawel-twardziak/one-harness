# one-harness

A thin experiment layer on top of the [Pi](https://github.com/earendil-works/pi) coding agent (pinned to 1.8.0 in
`node_modules`). It lets you compare how models behave under different harness variants: a different tool set, a
different system prompt and a different way of managing context. Variants reproduce harnesses from three sources
(Schmid's talk "I deleted 90 percent of my harness", the Microsoft "Devil Is in the Interface" study, and Freehand), as
far as Pi's loop allows. Every deviation from an original is listed in the variant's `deviations` field.

Pi is not forked or patched. Everything works through Pi's extension API, CLI flags and config files. The runner always
starts the Pi from `node_modules`, never a global `pi`.

## Requirements

- Windows (native) with Node >= 22.19.
- Git Bash at `C:/Program Files/Git`. Pi runs the model's `bash` tool through it, and so do the `bash` tools of this
  project.
- For local models: [Ollama](https://ollama.com) on `http://localhost:11434` with the models you want pulled.
- For cloud models: a provider key or a Pi login (see below).

## Install

```sh
cd one-harness
npm install
npm test                 # unit tests, never calls a model
npm run test:integration # real-model tests, see "Tests"
```

## Credentials

There are two ways to give a run access to a cloud provider. Both work, the runner reports which one was used in the
`authType` column.

1. **Keys in `.env`.** Copy `.env.example` to `.env` (git-ignored) and fill the keys you have: `OPENAI_API_KEY`,
   `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `XAI_API_KEY`, `OLLAMA_API_KEY`. Variables already set in the process
   environment take precedence. A key makes the provider `api_key`.
2. **Pi's own login.** Run `pi` once and use `/login` for the provider (OAuth for Anthropic and OpenAI). Pi stores it in
   `~/.pi/agent/auth.json`. Runs in host isolation read it from there: the harness does not copy it or read its values
   (the runner only looks at the `type` field of a provider's entry), and does not use a separate `--agent-dir`,
   because a refresh in a copy could invalidate the original token. Runs in docker isolation get a copy of the run's
   provider entry without its refresh token (see "Docker isolation").

Things to know about this:

- **Do not use the global `pi` with an OAuth provider while harness runs are in progress.** Both refresh the same token
  in `~/.pi/agent/auth.json`.
- **`~/.pi/agent/settings.json` is still read by Pi** (default provider and model and so on). Runs pass explicit
  provider, model, tool and prompt flags, and switch off extensions, skills, prompt templates, context files
  (`AGENTS.md`) and MCP, but other settings in that file can leak into a run.
- **Cost for OAuth providers is notional.** For an Anthropic or OpenAI login Pi still prices the tokens at list
  prices. Nothing is charged; the run uses the subscription's limits. `authType = oauth` in the CSV marks such rows.
  Only `authType = api_key` rows are real spend.
- **Provider keys and the model's commands.** Pi gets only the key variable of the run's provider (for example
  `ANTHROPIC_API_KEY` for `anthropic/...`, none for `ollama-local`); the other key variables from `.env` or the process
  environment are removed. The shells of this project's tools (`schmid-bash`, `freehand-bash`, `trae-bash`), the
  `python` tool and the task's `check` run without any of the five key variables. Pi's own built-in `bash` tool
  (`pi-default`, `bash-only`, the `find_code_context` subagent) passes Pi's whole environment to the model's commands,
  so in those variants the run's provider key, if it comes from a variable, is visible to the model (`env`). The runner
  cannot withhold it: Pi reads API keys from its environment when it sends a request (and `ollama-cloud` interpolates
  `$OLLAMA_API_KEY`), and Pi's `--api-key` flag would put the key on Pi's command line, which the model can read from
  the process list just as easily. Use a Pi login (`/login`, kept in `auth.json`) instead of a key variable if this
  matters.
- **In host isolation (the default) there is no sandbox.** The model runs commands on your machine, in a copy of the
  task workspace under `runs/<runId>/workspace`, but nothing stops a command from touching other paths. Use only
  models and tasks you would let run in your user account, or docker isolation (see "Docker isolation").

## Models

Pi's built-in providers (Anthropic, OpenAI, Google, xAI and so on) are addressed as `provider/id`; list them with
`npx pi --list-models <provider>` from this directory. The models Pi does not know are in `models/models.json`, in the
shape of Pi's own `models.json`:

- `ollama-local` (`http://localhost:11434/v1`): registered always. Add a model by appending an entry with `id`, `name`,
  `reasoning`, `input`, `contextWindow`, `maxTokens` and `cost` (zeros for local). Take the first two from what Ollama
  reports: `curl -s http://localhost:11434/api/show -d '{"model":"<id>"}'` lists `capabilities`; `vision` means
  `"input": ["text", "image"]` (with `["text"]` Pi replaces every image by a "(tool image omitted ...)" text, so
  `view_media` shows the model nothing), `thinking` means `"reasoning": true` plus `"thinkingLevelMap": {"off": "none"}`
  (Pi then sends `reasoning_effort`, by default `medium`, and `--thinking off` really switches thinking off), and a model
  without `tools` cannot use any tool variant. The gemma4 and qwen models here report vision, tools and thinking;
  basal-1.5-max reports none of them.
- **`contextWindow` must be the context Ollama serves, not the model's maximum.** Pi uses it for the compaction
  threshold and the status line; if it is larger than what Ollama serves, Ollama cuts the prompt silently before Pi
  compacts. Load the model and read the `CONTEXT` column of `ollama ps`. On this machine (Ollama 0.40,
  `OLLAMA_CONTEXT_LENGTH` unset, i.e. automatic) that is 262144 for gemma4:12b, gemma4:26b, qwen4 (whose native maximum
  is 1048576) and qwen3.8:27b, and 32768 for basal; the requests go through the OpenAI-compatible API, which cannot set
  `num_ctx`, so the server's setting decides. To serve a different context, set `OLLAMA_CONTEXT_LENGTH` for the Ollama
  server (or the context length in the Ollama app's settings), restart Ollama, check `ollama ps`, and set the same number
  as `contextWindow`. A smaller automatic context (less free VRAM) must be reflected the same way.
- `ollama-cloud` (`https://ollama.com/v1`): registered only when `OLLAMA_API_KEY` is set and the `models` array is not
  empty. It starts empty. List what your account offers with
  `curl -H "Authorization: Bearer $OLLAMA_API_KEY" https://ollama.com/v1/models` and add each model as an entry in the
  same shape.

`src/providers/ollama.ts` registers these through `pi.registerProvider`; nothing is written to `~/.pi/agent/`. Use the
result as `--model ollama-local/gemma4:12b` or `ollama-cloud/<id>`. `npm run oh -- list` prints variants, the models from
this file and tasks.

## Running

```sh
npm run oh -- list
npm run oh -- run --variant freehand --model ollama-local/gemma4:12b --task smoke
npm run oh -- run --variant one-tool --model anthropic/claude-sonnet-5 --task smoke --context self-managed --max-turns 40
npm run oh -- matrix scenarios/smoke-all.yaml
```

`run` options: `--variant`, `--model`, `--task` (required); `--repeats N`; `--context pi|self-managed`,
`--compaction true|false`; `--thinking <level>`; `--max-turns N`, `--max-cost USD`, `--max-minutes N`; `--isolation
host|docker` (default `host`; `matrix <file> --isolation ...` overrides the scenario's `isolation`). `--context` replaces
the variant's context (compaction then defaults to on for `pi`, off for `self-managed`); `--compaction` alone changes only
the variant's compaction. Numbers must be positive (`--max-turns` and `--repeats` integers); anything else is an error,
not "no limit". The same rules hold for `overrides.context` in a scenario. Each run prints a one-line summary: run id, end reason, check result, model calls, tool calls, tokens, cost, authType, duration.
Ctrl+C kills the running Pi, records that run as `aborted`, and starts nothing further.

`matrix <file>` runs variants x models x tasks x repeats, in that nesting order and one run at a time. Before the first
run, `matrix` and `run` check every variant (with the overrides), task and model; a model must be listed by
`npx pi --list-models` with the run's credentials (Pi lists only providers it has a login or key for). One error lists
every problem, and nothing is started. Scenarios in `scenarios/`:

- `smoke-all.yaml`: all 11 variants on the smoke task with `ollama-local/gemma4:12b`.
- `matrix-2x2.yaml`: `bash-only` and `freehand` on `ollama-local/gemma4:12b` and `anthropic/claude-sonnet-5`.
- `self-managed-cloud.yaml`: `one-tool` with the `self-managed` context override on Sonnet.

A scenario file:

```yaml
variants: [bash-only, freehand]
models: [ollama-local/gemma4:12b, anthropic/claude-sonnet-5]
tasks: [smoke]
repeats: 1
overrides:                      # optional, applied to every run
  context: { mode: self-managed, compaction: false }
  thinking: high
  limits: { maxTurns: 40, maxCostUsd: 1, maxMinutes: 10 }
skipUnavailable: false          # optional; true skips the models Pi does not list (named on stderr) and runs the rest
```

A model entry may end in a thinking level in Pi's syntax, `provider/id:<level>` with `<level>` one of `off`, `minimal`,
`low`, `medium`, `high`, `xhigh`, `max`, for example `anthropic/claude-opus-5-5:max` or `ollama-local/gemma4:12b:off`.
It wins over `overrides.thinking`, so one scenario can run each model at its own levels. A colon that is part of the id
(`gemma4:12b`) is kept.

### How a run goes

1. The task's `workspace` directory is copied to `runs/<runId>/workspace`, and Pi starts there with `--mode json`.
2. Pi's stdout (JSON events) goes to `events.jsonl`, stderr to `stderr.log`.
3. When Pi exits, the runner computes metrics from the events, runs the task's `check` command in the workspace
   (Git Bash, 5 minute timeout), writes `record.json` and appends a row to `runs/results.csv`.
4. A run that ends in a Pi error, a limit or a crash still gets a record, a row and a `check`. Only an operator abort
   (`aborted`) skips the `check`.
5. Nothing the run started outlives it. Pi and everything below it get the environment variable
   `ONE_HARNESS_PROC_TAG=<runId>-p<runner pid>` (a `find_code_context` subagent `<runId>-p<runner pid>/sub-<n>`; the pid
   keeps two runners apart that start the same run in the same second), which child processes inherit,
   also when they are put in the background or orphaned (`cmd &`, `nohup`), also those of Pi's own `bash` tool and
   native programs started from Git Bash. When Pi exits, and again after the `check`, the runner kills every process
   that carries the tag (one scan of `/proc/*/environ` in Git Bash, then `taskkill /T /F`); the shell tools and
   `python` do the same in Pi's `session_shutdown`. Not found: a process started with a cleared environment
   (`env -i`), and native Windows programs that were not started from Git Bash, e.g. a program that the `python`
   tool's code starts with `subprocess` (a Git Bash program started that way is found) once its parent has exited.

In docker isolation (`--isolation docker`, or `isolation: docker` in a scenario) the steps are the same, in a container
named after the process tag:

1. After the copy to `runs/<runId>/workspace` the runner starts the container from `one-harness-runner` (see "Docker
   isolation") and copies the workspace into it at `/work` and the container's own Pi agent directory (with an OAuth
   login refreshed on the host first) at `/root/.pi/agent`.
2. Pi runs there through `docker exec -i` in `/work`, as `node` from the image. The container gets only the run's own
   variables and the run's provider key (`-e`). Its JSON events reach `events.jsonl` as in host isolation.
3. When Pi exits, the runner kills every process in the container except its first one (`kill -9 -1`), so the `check`
   sees the files the model left but none of its processes, as in host isolation. Ctrl+C and the `maxMinutes` backstop
   do the same.
4. The `check` runs in the container in `/work` (`bash -lc`, 5 minute timeout).
5. `/work` is copied back over `runs/<runId>/workspace`, also after a Pi error or a limit; a failed copy is noted in
   `stderr.log` and does not change the end reason.
6. The container is removed, also after a harness error.

Before a scenario with docker runs starts, the runner checks that the image exists.

Other files in a run directory: `run-config.json` (what the extensions read), `system-prompt.md` (or
`system-prompt-append.md`), `session/` (Pi's session files), `artifacts/` (for example `limit.json` and saved full outputs) and `ctx/` (`transcript.json` and `edits.jsonl` in
self-managed mode). `runs/` is git-ignored.

End reasons: `completed`, `max_turns`, `max_cost`, `max_minutes` (the limits extension aborted Pi; `max_minutes` also
when Pi was still running 60 s after `maxMinutes` and the runner killed it, noted in `stderr.log`; the runner does not
arm this backstop for a `maxMinutes` above about 35 790, the longest delay a Node timer can wait),
`pi_error` (Pi failed, the final request was rejected, or the process could not start), `aborted` (Ctrl+C),
`harness_error` (the harness itself threw after the run directory was created, e.g. a prompt file could not be read;
the message is in `stderr.log` and the check output, the check is skipped and the matrix goes on).
The limits extension stops a run only after a turn that produced tool results, so a run whose final reply lands exactly
on a limit is `completed`.

Limits are merged once by the runner, later sources winning: defaults (150 turns and 30 minutes; no default cost cap)
< the variant's `limits` < the task's `limits` < scenario `overrides.limits` or the `--max-*` options. The result is in
`record.json` (`limits`) and `run-config.json`.

## Docker isolation

In docker isolation each run gets a fresh Linux container (Ubuntu 24.04) in WSL, removed when the run ends. Pi, the
extensions, the model's commands and the task's `check` all run in it, as `root`. Whatever the model installs or
changes outside the run directory is gone with the container.

What the container sees:

- the run directory `runs/<runId>` at `/oh-run` (session, `ctx`, `artifacts`, `run-config.json`);
- the workspace at `/work`, on the container's own file system: the runner copies it in before Pi starts and copies it
  back to `runs/<runId>/workspace` after the `check`;
- this project's `src/`, `models/` and `prompts/` read-only under `/oh` (so code changes need no image rebuild), next to
  the image's own `node_modules` with the Pi version from `package-lock.json`;
- its own Pi agent directory at `/root/.pi/agent`. The host's `%USERPROFILE%\.pi\agent` is never mounted: Pi on the
  host loads extensions, skills and prompts from it, so a model that could write there could run code on the host. The
  runner copies in `settings.json` (without `packages`), `models.json`, `models-store.json` and an `auth.json` with only
  the run's provider. An OAuth login is first refreshed on the host (`pi auth print-bearer-token --min-expiry`, under
  Pi's lock) so that it stays valid for the run's `maxMinutes` + 7 minutes, and is copied without its refresh token: a
  refresh spends the single-use refresh token, so a refresh in the container would log the host out. The model can read
  that one access token, but no refresh token and no other provider's login. OpenAI's tokens last one hour, so an OpenAI
  OAuth run with `maxMinutes` above about 50 ends in `harness_error`;
- the network of WSL (`--network host`), so Ollama on Windows is at `localhost:11434` as on the host.

One-time setup (needs `sudo` in Ubuntu):

1. `%USERPROFILE%\.wslconfig` with `[wsl2]` and `networkingMode=mirrored`, then `wsl --shutdown`. This changes the
   network mode of all of WSL.
2. Docker Engine in the `Ubuntu-24.04` distro from Docker's apt repository
   (https://docs.docker.com/engine/install/ubuntu/), `sudo usermod -aG docker $USER`, then `wsl --shutdown` again.
3. Check: `wsl.exe -d Ubuntu-24.04 --exec docker run --rm --network host curlimages/curl -s localhost:11434/api/tags`
   lists your Ollama models.
4. Build the image: `npm run oh -- image build` (`docker/Dockerfile`: Ubuntu 24.04, Node 24, Python 3 with `pip` and
   `venv`, `git`, `curl`, `procps`, and `npm ci --omit=dev`). Rebuild it after a change to the Dockerfile or the
   dependencies.

The image is part of the experiment's environment: which tools it has changes what the models do.

## Variants

A variant is a file in `variants/<name>.yaml`:

```yaml
extends: ms-bashonly          # optional: start from another variant; fields below replace the parent's
source: where the original comes from
deviations:                   # every difference from the original, listed (appended to the parent's)
  - "..."
tools: [trae-bash, atomic]    # Pi built-ins (read, bash, edit, write, grep, find, ls) and/or module names
prompt: ms-trae-bashonly.md   # a file in prompts/, or pi-default for Pi's own system prompt
context: {mode: pi, compaction: true}   # mode: pi | self-managed; the plain string `self-managed` also works
settings: {thinking: high}    # optional
limits: {maxTurns: 200}       # optional: maxTurns, maxCostUsd, maxMinutes
user_template: |              # optional first message, placeholders {task} and {workdir}
  ...
```

The `context.compaction` default is true for `pi` and false for `self-managed`. A variant with `tools` empty, an unknown
tool, a tool-name clash, or a prompt that needs a context mode the variant lacks fails validation, naming the variant.

The 11 starting variants:

| Variant | Tools | Context |
| --- | --- | --- |
| `pi-default` | Pi's `read`, `bash`, `edit`, `write` | pi |
| `bash-only` | Pi's built-in `bash` only | pi |
| `one-tool` | Schmid's one `bash` tool | pi |
| `one-tool-media` | Schmid's `bash` and `view_media` | pi |
| `freehand` | Freehand's `bash` and its prompt | self-managed, compaction off |
| `ms-bashonly` | Trae's `bash` | pi |
| `ms-atomic` | Trae's `bash` and the atomic file tools | pi |
| `ms-scratchpad` | Trae's `bash` and `scratchpad` | pi |
| `ms-hypotrack` | Trae's `bash` and `hypotheses_tracking` | pi |
| `ms-nlsearch` | Trae's `bash` and `find_code_context` (runs a subagent) | pi |
| `ms-python` | one `python` tool, no bash | pi |

The model-visible texts (prompts, tool names and descriptions, tool messages, `[harness]` notes) are taken verbatim
from the original sources where they exist; prompt files in `prompts/` carry a YAML header with `source` and `license`
(MIT), and the variant lists what had to differ.

Self-managed mode (`context.mode: self-managed`) gives the model a `transcript.json` it can edit to rewrite its own
history; `src/context/self-managed.ts` adopts valid edits through Pi's `context` hook and reverts a rejected one (the
revert path is verified by unit tests only: no live run so far had an edit rejected by a provider, see
`docs/pi-api-notes.md`). It appends a status line each turn and writes every adopted edit to `ctx/edits.jsonl` (the `contextEdits` metric).
Variants that do not carry the context paragraphs in their prompt get `prompts/fragments/self-managed.md` added.

### Windows specifics

- Variants with a bash tool show the model the workdir and file paths in Git Bash form (`/c/Users/...`).
  Python or Node started by the model are native Windows programs and do not understand `/c/...` paths; models lose
  turns on this (observed). `ms-python` has no bash, so it is given `C:/...` paths instead.
- The `ms-*` variants with a bash tool (all but `ms-python`) keep Trae's original `bash` interface: `restart` is required and nullable, and `restart` wins over
  `command`. Weak tool-callers misuse it (for example `restart: true` on every call, which restarts the shell and never
  runs the command), and those runs fail the `check` through no fault of the harness. This is left as in the original on
  purpose.
- The path of the runs directory must not contain a single quote (`'`). `schmid-bash` and `freehand-bash` put the paths
  of their pid, log and output files under `artifacts/` in single quotes inside the shell script, so such a path breaks
  every call.

## Tasks

A task is `tasks/<name>/task.yaml`:

```yaml
prompt: |
  What the model is told. Used as the first message (or {task} in a variant's user_template).
workspace: workspace      # directory (relative to the task) copied into the run; optional
check: test "$(tr -d ' \r\n' < sum.txt)" = "100"   # Git Bash command run in the workspace; exit 0 = pass; optional
limits: {maxTurns: 30, maxMinutes: 10}
```

`tasks/smoke` is the only task: sum the integers in `input.txt` into `sum.txt`. It is a smoke test of the variants,
not a benchmark.

## Adding a variant or a module

A new variant made of existing parts is a new YAML file in `variants/`, no code. Check it with
`npm run oh -- list` and a `run`.

A new tool is a new module:

1. Write `src/tools/<name>.ts`: a Pi extension (`export default function (pi: ExtensionAPI)`) that calls
   `pi.registerTool({ name, description, parameters, execute })`. Read run settings with `loadRunConfig()` from
   `src/core/run-config.ts` (it falls back to defaults when no runner started Pi). Helpers for Git Bash, output
   truncation and process control are in `src/core/`.
2. Register it in `MODULES` in `src/variants/schema.ts` with its file and the tool names it registers.
3. Put the file's source, license and any deviation from the original in a comment and in the variant's `deviations`.
4. Add a unit test in `test/tools/` and list the module in a variant's `tools`.

A new context mode or limit goes through a Pi extension in `src/context/` or `src/limits/`, wired in
`buildPiInvocation` (`src/runner/invocation.ts`).

## Using the extensions without the runner

The extensions are plain Pi extensions, so they work in an ordinary Pi session, for example:

```sh
npx pi -e src/tools/freehand-bash.ts -e src/context/self-managed.ts -e src/context/compaction-off.ts
```

Without `ONE_HARNESS_RUN_CONFIG` they use defaults: the current directory as workspace and `<cwd>/.one-harness/` for
artifacts, so the self-managed transcript is `<cwd>/.one-harness/transcript.json`; the limits are the defaults (150
turns, 30 minutes). You supply the system prompt yourself. `prompts/freehand.md` cannot be passed as it is: the runner
strips its YAML header and fills its placeholders, and without the runner you have to do that by hand in a copy:
delete the header, replace `{transcript_path}` with the transcript path in Git Bash form (`/c/.../.one-harness/transcript.json`),
`{image_part}` with `{"type": "image", "data": "<base64 data, no data: prefix>", "mimeType": "image/png"}` and
`{workdir}` with the working directory, then pass the copy with `--system-prompt`. The runner stays the reliable way to
get an exact variant. This usage is not covered by tests.

## Results

`runs/results.csv` has one row per run. Columns:

| Column | Meaning |
| --- | --- |
| `runId` | timestamp, variant, model, task, repeat index |
| `variant`, `model`, `task`, `repeat` | what ran; `repeat` is the index within the repeats |
| `context` | `pi`, `self-managed`, with `/no-compaction` when compaction is off |
| `thinking` | thinking level the variant or an override asks for; empty means Pi's default |
| `thinkingUsed` | thinking level Pi recorded on the model's responses (`off` for a model without reasoning); several levels are separated by `/` |
| `piVersion`, `repoCommit` | Pi version and the git commit of this repo |
| `isolation`, `image` | `host` or `docker`; in docker isolation the id (`sha256:...`) of the image the container ran from |
| `authType` | `oauth`, `api_key` or `none` (local models); decides whether `costUsd` is real |
| `endReason` | see "How a run goes" |
| `checkPassed`, `checkExitCode` | result of the task's `check`; empty if there was none or the run was aborted |
| `durationMs` | wall time of the Pi process |
| `modelCalls`, `toolCalls`, `toolCallsByName` | model requests of the agent (an aborted or failed request with zero usage never reached the provider and is not counted); tool calls in total and as JSON by tool name |
| `inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheWriteTokens`, `totalTokens` | from Pi's usage data, including compaction summaries |
| `costUsd` | Pi's total cost, including compaction summaries and the subagent; notional for OAuth, zero for local |
| `subagentTokens`, `subagentCostUsd` | the `find_code_context` subagent, reported separately; they are also included in `totalTokens` and `costUsd` (the input, output and cache columns and `maxContextTokens` are the main agent's only) |
| `maxContextTokens` | largest context seen in one request |
| `toolTimeMs` | total time spent executing tools |
| `shellCommands`, `bashCalls` | shell commands, approximated by splitting on `&&`, `||`, `;`, `|` and newlines outside quotes, and the bash calls they came from |
| `contextEdits` | adopted edits of `transcript.json` (self-managed) |
| `compactions` | successful Pi compactions; the tokens and cost of their summary requests are in the token and cost columns, not in `modelCalls` |

A cell with a comma, a quote or a line break is quoted as in RFC 4180; the file stays parseable after an abort. A
`results.csv` written with an older column set is renamed to `results-before-<time>.csv` and a new file is started.
`runs/<runId>/record.json` holds the same data plus the check output.

Compare runs by `thinkingUsed`, not by `thinking`. An empty `thinking` means Pi chose the level: `medium` for a model
declared with `"reasoning": true`, unless `defaultThinkingLevel` or `modelThinkingLevels` in `~/.pi/agent/settings.json`
says otherwise, and `off` for a model without reasoning. The local gemma4 and qwen models were declared without
reasoning before commit `edab11d`, so their earlier rows ran with thinking off and newer rows with an empty `thinking`
run with `medium`. Pass `--thinking off` (or `thinking: off` in a scenario's overrides) to compare with those rows.

## Tests

- `npm test`: unit tests, no model calls. `npx tsc --noEmit` type-checks.
- `npm run test:integration`: tests with real models, mostly local Ollama, with a long timeout. Some call
  `anthropic/claude-sonnet-5` through the Pi OAuth login (self-managed mode, `OH_SM_MODEL` overrides the model). They
  need Ollama running and the models pulled. `smoke-all.itest.ts` runs `scenarios/smoke-all.yaml` and prints each
  variant's check result without asserting it: a weak model may fail the task, which is not a harness bug.
  Observed model weaknesses are in `docs/pi-api-notes.md`.

Pi API facts verified against 1.8.0 (event shapes, the `context` hook, usage, error handling) are in
`docs/pi-api-notes.md`.
