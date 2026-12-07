- **`read_file` reads every `context/` path a pointer gives, at the path `rg`
  uses.** On 2026-12-05 a scheduled run read "Earlier context archived at
  `context/<sha>/transcript.jsonl`" (a compaction note from an earlier run of
  the same conversation) with `read_file` and got ENOENT, because `read_file`
  looked for it under `artifacts/`; `rg` of the same path had worked. Paths
  under `context/` (transcripts, compaction archives, saved messages, tool
  outputs, job logs) are now read from the session directory, and a folder
  there lists its files. A `context/` path that does not exist answers with the
  run transcripts and archives that do exist and the `rg` command that searches
  them. The compaction note and system prompt say `read_file` takes these paths
  as written (w134).
