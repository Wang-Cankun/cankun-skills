# Provider adapters

`scripts/confer.mjs` (single-file bun, zero deps) owns all provider mechanics.

**Harness-blind invariant**: the script contains no harness detection, no harness-specific env or
paths, plain-text IO only, and state independent of CWD. It serves Claude Code, Codex, pi, and any
future host from one deployment; harness differences are absorbed by SKILL.md (policy) and skl
(packaging). Any harness-conditional added to confer.mjs is a design regression.

## Session mechanics

| Provider | New thread | Resume | Session id source | Version verified |
|---|---|---|---|---|
| claude | `claude -p --output-format json --disallowedTools Edit,Write,NotebookEdit,Bash -- "<prompt>"` | `claude -p --resume <id> --output-format json --disallowedTools Edit,Write,NotebookEdit,Bash -- "<prompt>"` | `.session_id` in the JSON result (refreshed every round) | Claude Code 2.1.218 |
| codex | `codex exec --sandbox read-only --skip-git-repo-check --json --output-last-message <f> -- "<prompt>"` | `codex exec --sandbox read-only --skip-git-repo-check resume <id> --json --output-last-message <f> -- "<prompt>"` | `thread_id` of the `{"type":"thread.started"}` JSONL event | codex-cli 0.145.0 |
| pi | `pi --mode json --print --tools read,grep,find,ls --no-context-files --no-skills --no-extensions [--model <provider/model>] --session-dir <dir> --session-id <id> "<prompt>"` | same flags with `--session <id>` | Confer-generated UUID confirmed by Pi's `session` JSONL event | Pi 0.85.1 |
| omp | `omp -p --mode json --session-dir <dir> --no-skills --no-rules --no-context-files --no-extensions --no-title --no-lsp --tools read,grep,glob --model <provider/id> --thinking <level> -- "<prompt>"` | same flags plus `--resume <id>` | omp's `session` JSONL event (its own id, stable across rounds) | omp 18.14.1 |
| agy | `agy --mode plan --model <model> --output-format json -p "<prompt>"` | same flags plus `--conversation <id>` before `-p` | `conversation_id` in the JSON result (stable across rounds) | agy 1.4.9 |

Caveats (each verified against the real CLI, not assumed):

- **`--sandbox` is exec-level only** — `codex exec resume --help` has no `--sandbox`. There is one
  correct call form (above); the old two-position fallback was removed because a blind retry after a
  partial remote failure can double-send a prompt.
- **`--skip-git-repo-check` is required**: without it codex refuses to run from any non-git CWD
  ("Not inside a trusted directory") — harnesses invoke from arbitrary project dirs, and a read-only
  consultant must not depend on the caller's git state.
- **stdin must be ignored** when the prompt travels via argv — codex otherwise announces "Reading
  additional input from stdin..." and reads it. The runner spawns every CLI with `stdio: ignore` on stdin.
- **claude read-only by tool removal**: a permission mode in the user's settings (`auto`, bypass)
  approves writes even in print mode; a live `claude -p` under `auto` wrote a file. So the writing
  tools and Bash are disallowed outright, and Read, Grep and Glob remain. Do not add
  `--dangerously-skip-permissions`.
- **Every peer reads the caller's repository**: each CLI is spawned in the caller's
  working directory, so a peer opens the files it needs instead of receiving copies. Run confer
  from the repository or worktree the question is about.
- **Pi uses local model configuration without local agent behavior**: with no model chosen,
  `--model` is left out and Pi runs its own default. A chosen model is a full `provider/model`
  identifier (`CONFER_PI_MODEL`, then `config pi-model`); a bare id is refused, because Pi
  matches it as a pattern and can land on a route that bills elsewhere or is refused. Each Pi
  thread saves its model as `piModel` (the chosen one, else the `provider/model` Pi reports) and
  `reply` reuses it, falling back to the recorded model for older threads, so a thread stays on
  its model after Pi's default changes.
  Only the read tools are enabled (`read,grep,find,ls`); context files, skills and extensions stay
  disabled. With tools a round spans several assistant messages: the reply is the last one's text,
  and usage is summed over all of them.
- **omp is read-only by tool list**: omp is a fork of Pi's coding agent and
  prints Pi's JSON events. Its read tools are `read,grep,glob` (`find` is a semantic search that
  exists only where a judge model is configured, and omp refuses to start with a tool it lacks).
  omp names the session itself, so a new round reads the id from the `session` event and a reply
  passes `--resume <id>`. `CONFER_OMP_ARGS` passes `--model` and `--thinking`; the thread records
  both and `reply` reuses them, whatever the environment says later.
- **agy is read-only by plan mode**: print mode approves file writes unless
  `--mode plan`, where a write is auto-denied (the JSON lists it under `denied_actions`) and the
  round ends with an empty `response`; confer reports that as a denial, not a reply. `-p` must come
  last, directly before the prompt, or agy takes the next flag as the prompt. `CONFER_AGY_ARGS`
  passes `--model` and `--effort`; the thread records both and `reply` reuses them.
- **Built-in defaults** for each provider's model are constants at the top of `confer.mjs`;
  `confer.mjs --help` prints them. Which model to choose is the caller's decision (the SKILL.md
  step 1), not this file's.
- **Pi is the default consultant**: `ask` without a provider uses `CONFER_PROVIDER`, then
  `config provider`, then `pi`. Explicit `ask <provider>` and `open <provider>` win over defaults.
  Use `--` before a prompt beginning with a provider name or option-like text.
  `all` is Claude + Codex. Bare `doctor --live` is the Claude + Codex diagnostic; `doctor --live pi` tests the default consultant.
- Default overrides: `CONFER_PROVIDER`, `CONFER_PI_MODEL`; extra flags:
  `CONFER_CLAUDE_ARGS` / `CONFER_CODEX_ARGS` / `CONFER_OMP_ARGS` / `CONFER_AGY_ARGS`
  (whitespace-split; **no glob
  expansion**, unlike the old bash — args containing spaces remain unsupported).

## Runtime contract

- **Timeout**: every provider gets `CONFER_TIMEOUT` seconds (default 1200). On expiry
  the child's whole **process group** is SIGTERMed, then SIGKILLed after 2s — descendants included.
- **Exit codes**: `0` success; `1` error. `all` exits `0` if ≥1 provider succeeded (failures named on
  stderr), `1` only when every selected provider failed. The selected set is Claude + Codex.
- **Locks** (`~/.confer/locks/`, `O_EXCL` files with `{pid, nonce, ts}`; dead-owner locks stolen once):
  - *Per-thread operation lock* — held by `open`/`reply` across the whole provider call. Contention
    fails fast (`thread busy (pid N)`): retry when the other round finishes. This is what prevents two
    concurrent replies from forking the peer-side session.
  - *Registry transaction lock* — held only across read-modify-write; writes go to a same-directory
    temp file then atomic rename.
- **Failed rounds**: the outbound `→` transcript block is written before the call. Success appends `←`
  and commits the registry (rounds counts **completed** rounds; a retry reuses the number). Failure
  appends `✗` with the error and the provider's last stderr lines (or stdout, when stderr is
  empty). A `→` with neither `←` nor `✗` means the process died mid-call: the peer
  context may be one round ahead of the registry — a documented ambiguity, not silently repaired.
- **Provenance** (best-effort, audit-oriented): each `←` header carries ` · <model> · <cost/tokens> ·
  <duration>` where available, e.g. `(2026-07-24 09:00 · <claude model> · $0.36 · 12s)` or
  `(… · <provider/id>/<thinking> · 23.7k→5tok)`; the registry keeps the last round's `model` (additive key).
  Sources: claude = `modelUsage` (dominant entry) + `total_cost_usd` (API-equivalent — notional on a
  subscription) + `duration_ms`; codex = `$CODEX_HOME/config.toml` `model`/`model_reasoning_effort`
  (`-m` / `-c model_reasoning_effort=` in `CONFER_CODEX_ARGS` take precedence) + `turn.completed`
  usage tokens — the codex event stream itself names no model; Pi and omp = provider/model and usage
  from the assistant `message_end` events (omp adds the thinking level); agy = model, `--effort` when
  given, usage and duration from the JSON result.
  Missing fields degrade to a shorter header; rounds written before this feature keep the old format.

## State

- Preferences `~/.confer/config.json`: `{provider?, piModel?}`; written atomically under the registry transaction lock. `config` shows effective settings, including environment overrides.
- Registry `~/.confer/threads.json`: `{name: {provider, session, rounds, model?, piModel?, created, updated}}`
- Transcripts `~/.confer/threads/<name>.md`: every round, both directions, timestamped. Plaintext —
  the reason for the no-secrets guardrail.
- Pi and omp sessions `~/.confer/pi-sessions/`, `~/.confer/omp-sessions/`: provider-side JSONL
  context used by `reply`.
- Thread names: `[A-Za-z0-9_-]+`, enforced on `open`/`reply`/`show`.
- Override the state root with `CONFER_HOME` (tests always do; never point tests at the real registry).

## Adding a provider

1. Add an entry to the `providers` object in `confer.mjs`:
   `async ask(prompt, session) -> {reply, session}`. Use `runOrThrow` for spawning (it supplies the
   timeout/process-group contract). Throw `ProviderError` on any failure; **an exit-0 response with no
   session id is a protocol error, not a warning** — resumable threads are the core contract. Add a
   capability flag only when a genuinely non-resumable provider actually exists.
2. Verify: `bun scripts/confer-test.mjs` (extend the fakes if the CLI shape is new), then run the
   relevant best-effort live probe under a temporary `CONFER_HOME`; `doctor --live pi` tests
   Pi's default model, and `CONFER_PI_MODEL=<provider/model> doctor --live pi` another one. A live probe is diagnostic, not a merge gate.

## Tests

`bun scripts/confer-test.mjs` — deterministic, zero live calls: fake Claude, Codex, Pi, omp and agy CLIs
on a prepended PATH, fresh `CONFER_HOME` per case. Covers default Pi routing, saved provider/Pi preferences, model continuity, output/
session gates, stale-provider errors, fan-out isolation, total-failure
exit, process-tree timeout kill (heartbeat grandchild), malformed output, concurrent same-thread
reply, duplicate-name opens, name validation, doctor cleanup, and stale-lock stealing. Run it after
any edit; provider-specific `doctor --live` probes under a temp `CONFER_HOME` remain best-effort
diagnostics against real CLIs.
