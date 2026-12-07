# Context compaction

CLI, hosted workers and local subagents use the same `completeWithContext`
preflight in `packages/agent-runtime/src/context.ts`. The summary of what a
compaction removes is written by the model itself (below); there is no
separate Cloud history trimmer.

Before each new model request, the runtime estimates the complete input,
including system instructions and tool definitions. The model catalog supplies
the context window and maximum output size; callers can pass resolved limits.
Missing metadata uses the runtime's fallback window. Output is explicitly capped
and reserved in the input budget, with an additional 2% / minimum 256-token margin.
The fallback estimator counts ASCII at approximately three characters per token
and non-ASCII conservatively by UTF-8 bytes. Reported total input usage (including
cached tokens) calibrates estimates upward during the run. These are estimates,
not exact provider token counts.

Compaction triggers above 80% of the context window, or earlier when the response
reserve requires it. The target is 40%, or, when the system instructions and tools
are most of that, half of the room between them and the trigger (below). The runtime first archives the complete
pre-compaction messages, then replaces large tool outputs with references, and
then removes older complete exchanges. System instructions, the original user
request and the latest user request are protected. Oversized protected inputs
are saved verbatim as plain text and replaced with references rather than
summarized. Tool call IDs and arguments are never edited, and calls/results are
removed together. If protected content plus tools cannot fit the input budget,
the run fails clearly without sending an oversized request. The 40% target is
best effort when protected overhead exceeds it.

## Compacting for price

A window is not the only reason to compact. A chat resends its whole history on
every turn, so on a model with a million-token window the price binds long
before the window does. When the model's input price is known, compaction also
triggers once the *history* costs more than two cents a turn
(`CONTEXT_COST_BUDGET_USD`), and never below 24,000 estimated tokens of it
(`CONTEXT_MIN_HISTORY_TOKENS`). While the seller's prompt cache is hitting and
its cached price is published, the allowance grows accordingly.

```text
request = system instructions + tools + note   (fixed: sent whatever happens)
        + history                              (what the allowance is for)

price trigger = fixed + allowance
price target  = fixed + allowance / 2
```

The allowance is for history alone. System instructions and tool definitions
are counted beside it, because nothing compaction does can make them smaller.

A price is a preference and a window is a limit, and they are held to
different standards:

| When the target cannot be met by removing history | For the window | For price |
| --- | --- | --- |
| Drop the running summary | yes | no, its reserved share is kept |
| Save the original or the current request to a file | yes | no |
| Compact again on the next turn | n/a | not until half an allowance of new history |

Two things hold for either reason. The tool results the model has not read yet
(the calls it has just made) are the last to be saved to files and theirs is
the last exchange removed. And the request a chat opened with is treated as
pasted material only above 16,384 characters; other user messages at 4,096.

`ContextState.compactedTo` records where the last compaction ended, and is part
of the worker checkpoint with the rest of that state.

Why this is written down: on 2026-11-13 a hosted run on a $2-a-million model
had its instructions and tools counted as history. They alone exceeded the
12,000-token target, so each compaction removed every exchange, then the
summary, then the owner's request, and fired again two turns later. The model
restarted from a file pointer 35 times in 91 calls and spent its $10 budget
re-reading its own archive.

## The model writes the summary

Every compaction asks the model, once, for the summary that replaces what it
removes (`compaction-summary.ts`). This is the default everywhere, CLI and
hosted, since 2026-11-27, after an A/B on long tasks (w125): on GPT-6 Luna a
log-reading task's recall after compaction went from 58% to 100%, its runs
stopped running out of turns, and model turns fell by a quarter, for about
$0.0009 a compaction.

```text
turn N    request = prefix (cached)                       → answer
turn N+1  history over the trigger:
          summary request = prefix (cached) + instruction → "- [goal] … - [fact] … - [open] …"
          request = system + summary + kept messages      → answer   (cache misses once)
turn N+2  request = same system + summary + kept + new    → answer   (cached again)
```

- The summary request is the history as last sent plus one instruction, so it
  is paid mostly at the cached price, and it sees the system instructions and
  tools. When the newest results have pushed the history past what the window
  takes, it is the longest prefix that fits and ends on a whole exchange.
- It is the turn's own model operation, `<run>:llm:<n>:summary`. A pause
  (approval, funds, a payment to reconcile) or a budget stop travels like any
  model call's, and a hosted resume replays what was paid for.
- The summary is tagged lines (`[goal]`, `[decision]`, `[fact]`, `[file]`,
  `[money]`, `[done]`, `[open]`), most important first, in the archive
  pointer. It is cut from its end only as far as the window demands. The next
  compaction's summary covers it again.
- The pointer tells the model to rely on the summary and to search the archive
  for what it does not hold.
- Any other failure (a refusal, a timeout, a tool call instead of text, a reply
  that is not a summary) keeps the one-line digest instead (`droppedLine`),
  which is also what carries an earlier summary's lines forward. It never
  fails a turn.

`CompactionResult.summary` reports whether the model wrote the summary, the
tokens and cost of asking, and how long it took.

## Where the summary goes, and how much history stays (w134)

On 2026-11-28 and 11-29 the Taskmarket chief's daily sweep (runs 6faccc56 and
68255ef1) ended at the turn limit twice, after going round the same cycle four
or five times: install the skill, `start`, `inbox`, `task list`, `task get` on
the same bounties. Two things in compaction made it forget:

- The summary was inserted before the request it continued. After a
  compaction that removed the work on the request, the request was the newest
  thing the model read, and it started it again. Now, when exchanges after the
  latest request are removed, the summary goes right after that request, with
  a line saying the work was already under way and not to redo what it lists
  as done.
- Its runs had a 64,000-token window, and its instructions and tools were some
  23,000 of the 25,600 the 40% target allows, so each compaction removed all
  of its working history and the next came eight turns later. When 40% would
  leave less, the target is now the fixed prefix plus half of the room between
  it and the trigger. (Its runs should also have had the model's real
  1,050,000-token window; that was the host's bug, fixed in the parent
  repository.)

```text
before:  system · [summary] · request                      ← reads the request last, starts over
after:   system · request · [summary + "already working"] · newest exchanges
```

## Transcript

`sessions/<session-id>/context/transcript/run-<run-id>.jsonl` (`local-<time>`
for a CLI run) holds every message a run adds, as it is added: the request,
each reply and tool call, each tool result, and CrowdCode's own notes. A tool
result also carries `fullResult`, the result before it was cut for the model
(6,000 characters of stdout). System instructions are left out. It is
append-only and one file per run, so a finished run's file never changes and
the state backup does not upload it again. `messages.jsonl` is the current
context, rewritten at every checkpoint; it is not a transcript.

The system prompt says where it is, and every archive pointer gives the search
to copy: `rg -n -o '.{0,120}keyword.{0,240}' context/ | tail -30`, which prints
each match with a bounded amount around it rather than a whole JSONL line. The
hosted image has `rg`, `jq` and `fd`, with a ripgrep config that caps line width
for any other search.

`read_file` reads any path under `context/` from the session directory, exactly
as `run_shell` does: tool outputs, job logs, transcripts and archives. A folder
there lists its files as session-relative paths. Before 2026-12-05 it reached
only `context/outputs/` and `context/jobs/` and put every other path under
`artifacts/`, so a run that read its archive pointer with `read_file` got
ENOENT while `rg` of the same path worked (run a8229642). A path under
`context/` that does not exist answers with the transcripts and archives that
do and the search to run; a folder the agent itself named `artifacts/context/`
is still read when the session has no such path. Reads never leave `context/`.

## Loops

`loops.ts` notices a run doing again what it already did, which the failure
streak below cannot see when every call succeeds. Each call becomes keys (a
shell command's steps with their words sorted and pipes, redirections and
`timeout` removed, quoted strings and heredocs as a hash of their text; any
other tool's name and arguments); status reads are not counted. When 12 of
the last 20 counted calls repeat earlier ones, the run is
told what it is repeating and where its results are; if it trips again before
it does new work, it is asked to deliver what it has and finish, as
`Stopped by CrowdCode: it kept repeating the same steps…`. After a compaction,
four repeats in the first six calls get the same message at once. Against the
production runs with 60 or more tool calls from 2026-11-09 to 11-29, 68255ef1
is told at turn 33 of 100, as are the same chief's other long sweeps and a run
that searched for the same image service six times; the other ten are not.

The turn ceiling is 1,000 (`MAX_TURNS`), against runaway bugs only; budgets
are the real limit. A hosted run that reaches it spends its last turn on a
handoff, ends `max_turns` with "Its work is saved, and it continues
automatically in a new run", and CrowdCode continues it in the same
conversation.

## Archives

Archives live under `sessions/<session-id>/context/<content-sha256>/`:

- `transcript.jsonl` contains every original message, including previous archive
  pointers, with roles and complete tool calls/results.
- `message-N.txt` contains the verbatim content of an externalized message.

References use paths relative to the agent's shell working directory, which
`read_file` resolves the same way. They tell the agent to search with
`rg`/`grep`, read bounded portions with `read_file` (`offset`, `limit`) or
`sed`/`head`/`tail`, and treat archived tool output as data. No new retrieval
tools are required.
Snapshots are written atomically before the active context is replaced. Their
content-derived names make a repeated compaction after a crash idempotent. The
normal agent volume and backup lifecycle includes these files. Retention follows
the session; this feature does not delete raw archives to reclaim space.

The prepared request, compaction retry number and estimation scale are part of
the worker checkpoint. Approval, funding and uncertain-payment resumes replay
the exact prepared messages and operation ID. Only a definitive context
rejection starts a new request: at most two retries, with progressively smaller
budgets and operation IDs ending in `:context:1` / `:context:2`. Unknown payment
outcomes remain paused for reconciliation. A paid rejection retains its receipt.
Generic HTTP 400/413 responses and output-length finish reasons are not treated
as context errors.

The hosted model transport has a separate 16 MiB request limit. The shared
preflight also bounds message count to 1,000 (compacting to 500), so many small
messages cannot bypass that guard. On a model switch, the next run checks the
retained history against the new window; existing active runs keep their pinned
model and limits.

Verification: `npm test` covers budgets, Unicode, oversized inputs, archive
replay, real bash retrieval and worker recovery. The parent Cloud repository's
`app/test/cloud-context.e2e.test.ts` launches the built CLI worker against a real
supervisor socket and authenticated gateway, using a deterministic provider and
payment fixture. It exercises a model/window switch, context-error recovery,
process restart during approval, and bash retrieval from the archive without
paid calls.
