- **Agents name their files by their real path, which opens the owner's Workspace.**
  The hosted owner now browses the agent's whole session directory in a
  Workspace tab, and every path a message names that exists is a link to it.
  The runtime used to tell the agent to drop the `artifacts/` prefix
  (`generated/report.pdf`); it now names files and folders exactly as
  run_shell sees them (`artifacts/generated/report.pdf`, `artifacts/emails/`).
  - "Files view" is "Workspace" in the tool descriptions and notes.
