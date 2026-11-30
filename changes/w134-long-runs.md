- **Long runs no longer forget their work at each compaction, loop, or stop at 100 turns.**
  A daily Taskmarket sweep ended at the 100-turn limit twice after redoing the same
  install / start / inbox / task get cycle four or five times.
  - After a compaction the summary follows the request it continues, with a line that the
    work is already under way, instead of preceding it (the request was the newest thing the
    model read, so it started over).
  - When system instructions and tools are most of the 40% target, compaction keeps half of
    the room between them and the trigger for history, instead of removing all of it.
  - Every run writes an append-only transcript, `context/transcript/run-<id>.jsonl`: every
    message and the full tool result. The system prompt and each archive pointer say where it
    is and give a bounded `rg -n -o` search to copy.
  - A run that keeps repeating calls it already made (`loops.ts`) is told what it repeats and
    where the results are, then ended with what it has if it continues.
  - The turn limit is a 1,000-turn safety ceiling (`MAX_TURNS`). A hosted run that reaches it
    writes a handoff and says it continues in a new run.
  - The loop check reads a quoted script or heredoc as one step (its text's hash), so two
    different `python3 -c '…; …'` one-liners no longer share fragments and count as repeats;
    it looks at the last 20 calls.
