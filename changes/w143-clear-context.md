- **A hosted run can start the conversation afresh when its host says so (CrowdCode's `/clear`).**
  The owner asked for a `/clear` in CrowdCode's chat that clears an agent's conversation
  context without starting anything (w143). The run's session directive now takes an optional
  `context` id. A run whose session last ran under another context sets the session's history
  aside exactly as the CLI's `/clear` does (`clearConversation`: archived to
  `context/cleared-<time>.jsonl`, `messages.jsonl` begun again) and starts with no earlier turns
  and no compaction summary. The session's files, ledger and settings stay, and so do the run's
  standing instructions, which arrive with every run.
  - `SessionState.context` records the context the session last ran under; the same id again
    carries on, and a run resumed from its own checkpoint changes nothing.
  - The run's `running` state event carries `context: {id, cleared, messages, archivePath?}` on
    the run that crossed the boundary, so a trace shows it.
  - The memory prompt says a `context/cleared-*.jsonl` file is an earlier conversation, read only
    when the owner asks about it.
