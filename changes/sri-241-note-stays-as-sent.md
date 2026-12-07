- **A hosted run's second model call is served from the prompt cache again: a message is never changed once it has been sent (SRI-241).**
  The money note ("[Automatic note from CrowdCode … Money: …]") was added to the latest
  user message in the request and left out of the history, so the call after a tool result
  sent that message without it. A seller caches what it was sent, so call 2 of every run
  missed the cache from the owner's message on and paid full price for all of it. On the
  harness cost benchmark (cloud replica, Opus 5.5, five hard tasks) that miss was a third of
  the Opus cost: $0.466 a task at a 50% cache hit before, $0.318 at 76% with the message
  kept as sent, every task still passing. The same happened on every model.
  - `attachNote` (`context.ts`) puts the note on the latest user message of the history as
    the request is prepared, before the checkpoint that freezes it, so later requests, the
    checkpoints and the saved history (`messages.jsonl`) carry it exactly as sent. The next
    run's first request starts with the last one's bytes too. `requestMessages` is gone.
  - The note still rides on a real user message, never as a message of its own (SRI-65),
    and no new note is added after a tool result. A checkpoint written by an older runtime,
    with the note beside a prepared request, is replayed byte for byte as before.
  - A compaction's digest line, a saved message's preview and the completion signals read
    the owner's words without the note (`withoutNote`).
