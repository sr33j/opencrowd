- **A reply cut off with nothing kept still tells the model its tool calls did not run.**
  A hosted gateway drops a cut-off reply's tool calls before the runtime sees them, so the
  new "nothing kept" notes (fit-raised-output-cap) also follow a cut-off tool call. They now
  say that any tool calls in that response were discarded and did not execute, as the
  continuation note always did.
